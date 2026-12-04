/**
 * PoC B：captureVisibleTab + 真实滚动 + 位图拼接（最小实现）
 *
 * 与生产引擎的区别（也是本 PoC 要验证的点）：
 *   1. 只用 captureVisibleTab（就是用户看到的那一帧），不越界、不 resize 布局；
 *   2. 每帧记录「实际 scrollY」与位图 sha，按实际位置摆放（不按计划位置）；
 *   3. 拼接尺寸 = 视口宽 × 文档高，按 devicePixelRatio 换算设备像素；
 *   4. 所有证据写回调用方，便于离线 replay。
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = async (buf) => {
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 16);
};

function measure() {
  const de = document.documentElement;
  return {
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    docW: Math.max(de.scrollWidth, (document.body && document.body.scrollWidth) || 0, window.innerWidth),
    docH: Math.max(de.scrollHeight, (document.body && document.body.scrollHeight) || 0, window.innerHeight),
    scrollY: window.scrollY,
  };
}

function scrollToY(y) {
  window.scrollTo(0, y);
  return { requested: y, actual: window.scrollY };
}

function waitFrame() {
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
    setTimeout(() => resolve(true), 200); // 后台标签不触发 rAF
  });
}

function resetScroll(y) {
  window.scrollTo(0, y);
  return window.scrollY;
}

async function run(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await chrome.tabs.update(tabId, { active: true });
  if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
  await sleep(120);

  const [first] = await chrome.scripting.executeScript({ target: { tabId }, func: measure });
  const m = first.result;
  const startY = m.scrollY;

  const step = Math.max(100, m.vh);
  const positions = [];
  for (let y = 0; y < m.docH; y += step) positions.push(Math.min(y, Math.max(0, m.docH - m.vh)));
  if (!positions.length || positions[positions.length - 1] !== Math.max(0, m.docH - m.vh)) {
    positions.push(Math.max(0, m.docH - m.vh));
  }
  const unique = [...new Set(positions)].sort((a, b) => a - b);

  const frames = [];
  let lastCapture = 0;
  for (let i = 0; i < unique.length; i++) {
    const [s] = await chrome.scripting.executeScript({ target: { tabId }, func: scrollToY, args: [unique[i]] });
    await chrome.scripting.executeScript({ target: { tabId }, func: waitFrame });

    // Chrome 限速：每秒最多 2 次 captureVisibleTab
    const wait = 560 - (Date.now() - lastCapture);
    if (wait > 0) await sleep(wait);
    lastCapture = Date.now();

    const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    const blob = await (await fetch(dataUrl)).blob();
    const buf = await blob.arrayBuffer();
    const bitmap = await createImageBitmap(blob);
    frames.push({
      index: i,
      requestedY: unique[i],
      actualY: s.result.actual,
      bitmap: { w: bitmap.width, h: bitmap.height },
      bytes: blob.size,
      sha: await sha(buf),
      dataUrl,
    });
    bitmap.close?.();
  }

  // 拼接（按实际 scrollY × 每帧实测像素比）
  const firstBitmapScale = frames.length ? frames[0].bitmap.w / m.vw : 1;
  const canvasW = Math.round(m.vw * firstBitmapScale);
  const canvasH = Math.round(m.docH * firstBitmapScale);
  const canvas = new OffscreenCanvas(canvasW, canvasH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvasW, canvasH);

  const ops = [];
  for (const f of frames) {
    const bitmap = await createImageBitmap(await (await fetch(f.dataUrl)).blob());
    const scale = f.bitmap.w / m.vw;
    const dy = Math.round(f.actualY * scale);
    const dh = Math.min(bitmap.height, canvasH - dy);
    if (dh > 0) ctx.drawImage(bitmap, 0, 0, bitmap.width, dh, 0, dy, canvasW, dh);
    ops.push({ frame: f.index, src: { x: 0, y: 0, w: bitmap.width, h: bitmap.height }, dest: { x: 0, y: dy, w: canvasW, h: dh }, scrollY: f.actualY, sha: f.sha });
    bitmap.close?.();
  }

  const outBlob = await canvas.convertToBlob({ type: "image/png" });
  const outBuf = new Uint8Array(await outBlob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < outBuf.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, outBuf.subarray(i, i + 0x8000));
  }

  await chrome.scripting.executeScript({ target: { tabId }, func: resetScroll, args: [startY] });

  return {
    metrics: m,
    frameCount: frames.length,
    frames: frames.map(({ dataUrl, ...rest }) => ({ ...rest, dataUrl: undefined })),
    ops,
    output: { width: canvasW, height: canvasH, bytes: outBlob.size, sha: await sha(outBuf.buffer) },
    base64: btoa(binary),
  };
}

globalThis.__pocB = { run };
