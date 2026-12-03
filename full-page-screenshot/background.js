/* Service worker —— 整页截图的核心：滚动 → 逐屏截图 → 拼接 → 交给查看页
 *
 * 为什么必须滚动拼接：chrome.tabs.captureVisibleTab 只能截「当前可见区域」，
 * 没有整页截图的 API（MV3 也没有）。所以策略是：
 *   1. 注入样式：隐藏 fixed/sticky 元素（否则每屏都会重复出现顶栏）、隐藏滚动条
 *   2. 先快速滚一遍触发懒加载，再重新测量页面高度
 *   3. 按视口高度逐屏滚动 + 截图（Chrome 限制 2 次/秒，必须限速）
 *   4. OffscreenCanvas 按同一次截图比例拼接，超长时自动降采样（canvas 尺寸/面积上限）
 *   5. 打开查看页，通过 port 分块把 PNG 传过去（避免超大单条消息）
 */

const MAX_FRAMES = 120; // 超过就报错，避免把浏览器拖死
const CAPTURE_INTERVAL = 560; // ms；Chrome 对 captureVisibleTab 限速 2 次/秒
const MAX_CANVAS_DIM = 30000; // 单边上限（Chrome 约 32767）
const MAX_CANVAS_AREA = 268000000; // 面积上限（Chrome 约 2.68 亿像素）
const CHUNK_SIZE = 512 * 1024; // 传给查看页时每块的 base64 长度
const KEEP_SESSIONS = 3;

/** sessionId → { id, dataUrl, width, height, frames, title, url, createdAt } */
const SESSIONS = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let lastCaptureAt = 0;

/* ───────────────────────── 页面侧注入函数（必须自包含） ───────────────────────── */

/** 页面尺寸与滚动位置。vw/vh 用 innerWidth/Height —— 它们包含滚动条区域，
 *  与实际被 captureVisibleTab 拍到的内容区一致，因此可以直接当比例基准。 */
function pageMetrics() {
  const de = document.documentElement;
  const body = document.body || {};
  return {
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    pageW: Math.max(de.scrollWidth, de.clientWidth, body.scrollWidth || 0),
    pageH: Math.max(
      de.scrollHeight,
      de.clientHeight,
      body.scrollHeight || 0,
      body.offsetHeight || 0,
    ),
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    title: document.title,
  };
}

/** 隐藏 fixed/sticky 顶栏、隐藏滚动条、关掉平滑滚动；返回需要还原的状态 */
function pagePrep() {
  const state = (window.__fpsState = window.__fpsState || {});
  state.scrollX = window.scrollX;
  state.scrollY = window.scrollY;
  state.prevBehavior = document.documentElement.style.scrollBehavior;
  state.hidden = [];

  const style = document.createElement("style");
  style.setAttribute("data-fps-style", "scrollbar");
  style.textContent =
    "html,body{scrollbar-width:none !important}" +
    "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}";
  document.documentElement.appendChild(style);

  document.documentElement.style.scrollBehavior = "auto";
  state.hidden = [];

  return { prepared: true };
}

/** 隐藏 fixed/sticky 顶栏 —— 只在截完第一屏后调用，
 *  这样首屏保留真实导航栏，后续屏又不会每屏重复出现。 */
function hideFixedElements() {
  const state = (window.__fpsState = window.__fpsState || { hidden: [] });
  if (state.hidden && state.hidden.length) return state.hidden.length;
  state.hidden = [];

  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const candidates = document.body ? document.body.querySelectorAll("*") : [];
  for (const el of candidates) {
    if (state.hidden.length >= 24) break;
    if (el === document.documentElement || el === document.body) continue;
    const cs = getComputedStyle(el);
    if (cs.position !== "fixed" && cs.position !== "sticky") continue;
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 8 || rect.height < 8) continue;
    if (rect.bottom <= 0 || rect.top >= vh || rect.right <= 0 || rect.left >= vw) continue;
    // 只处理「像顶栏/工具条」的：满宽，或较矮的悬浮条
    const wide = rect.width >= vw * 0.7;
    const barLike = rect.height <= 160;
    if (!wide && !barLike) continue;
    el.setAttribute("data-fps-hidden", "1");
    state.hidden.push(el);
  }

  if (state.hidden.length) {
    const hideStyle = document.createElement("style");
    hideStyle.setAttribute("data-fps-style", "hide");
    hideStyle.textContent = "[data-fps-hidden]{visibility:hidden !important}";
    document.documentElement.appendChild(hideStyle);
  }
  return state.hidden.length;
}

function pageRestore() {
  const state = window.__fpsState;
  document.querySelectorAll("[data-fps-style]").forEach((node) => node.remove());
  document.querySelectorAll("[data-fps-hidden]").forEach((el) => el.removeAttribute("data-fps-hidden"));
  if (state) {
    document.documentElement.style.scrollBehavior = state.prevBehavior || "";
    window.scrollTo(state.scrollX || 0, state.scrollY || 0);
  }
  window.__fpsState = null;
  document.querySelectorAll("[data-fps-pill]").forEach((node) => node.remove());
  return true;
}

function scrollToY(y) {
  window.scrollTo({ top: y, left: 0, behavior: "instant" });
  return window.scrollY;
}

/** 等滚动落定并让合成器画出新的一帧 */
function waitSettled(targetY) {
  return new Promise((resolve) => {
    const started = performance.now();
    const check = () => {
      const arrived = Math.abs(window.scrollY - targetY) < 1;
      if (arrived || performance.now() - started > 600) {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(window.scrollY)));
        return;
      }
      requestAnimationFrame(check);
    };
    check();
  });
}

/** 页内进度提示（截图时弹窗已关闭，用户只能看到页面） */
function showPill(message) {
  let pill = document.querySelector("[data-fps-pill]");
  if (!pill) {
    pill = document.createElement("div");
    pill.setAttribute("data-fps-pill", "1");
    pill.style.cssText = [
      "position:fixed",
      "left:50%",
      "top:16px",
      "transform:translateX(-50%)",
      "z-index:2147483647",
      "pointer-events:none",
      "padding:8px 14px",
      "border-radius:999px",
      "background:rgba(17,24,39,.92)",
      "color:#f9fafb",
      "font:13px/1.4 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif",
      "box-shadow:0 6px 20px rgba(0,0,0,.3)",
      "white-space:nowrap",
    ].join(";");
    document.documentElement.appendChild(pill);
  }
  pill.textContent = message;
  return true;
}

/** 显示/隐藏页内进度气泡。截图前必须隐藏，否则会把自己拍进图里。
 *  返回值在绘制两帧之后才 resolve，保证 captureVisibleTab 拿到的是新画面。 */
function setPillVisible(visible) {
  const pill = document.querySelector("[data-fps-pill]");
  if (pill) pill.style.visibility = visible ? "visible" : "hidden";
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
  });
}

function regionRect() {
  return window.__fpsRegionResult || null;
}

/* ──────────────────────────── 截图与拼接（SW 侧） ──────────────────────────── */

async function run(tabId, func, args = []) {
  const [injection] = await chrome.scripting.executeScript({ target: { tabId }, func, args });
  return injection ? injection.result : undefined;
}

/** 确保目标标签页是当前活动页：只有活动页的表面尺寸才和页面报告的视口一致，
 *  否则 captureVisibleTab 拿到的位图和 window.innerWidth 会对不上（比例算错）。 */
async function activateTab(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
    await sleep(60); // 等一帧，让新尺寸生效
  } catch {
    /* 窗口最小化等场景忽略 */
  }
}

/** 限速截图：Chrome 每秒最多 2 次 captureVisibleTab */
async function captureVisible(windowId) {
  const wait = CAPTURE_INTERVAL - (Date.now() - lastCaptureAt);
  if (wait > 0) await sleep(wait);
  lastCaptureAt = Date.now();
  return chrome.tabs.captureVisibleTab(windowId, { format: "png" });
}

/** 按视口高度规划每次滚动的 y，最后一屏贴底，避免留白 */
function planPositions(pageH, vh) {
  if (pageH <= vh) return [0];
  const out = [];
  let y = 0;
  while (y + vh < pageH) {
    out.push(y);
    y += vh;
  }
  const last = pageH - vh;
  if (out[out.length - 1] !== last) out.push(last);
  return out;
}

async function dataUrlToBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

/** 把逐屏截图拼成一整张；超长/超面积时自动降低采样比例 */
async function stitch(frames, metrics) {
  const cssW = metrics.vw;
  const cssH = Math.max(metrics.pageH, metrics.vh);

  let scale = metrics.dpr || 1;
  scale = Math.min(scale, MAX_CANVAS_DIM / cssH, Math.sqrt(MAX_CANVAS_AREA / (cssW * cssH)));
  scale = Math.max(scale, 0.05);

  const width = Math.max(1, Math.round(cssW * scale));
  const height = Math.max(1, Math.round(cssH * scale));

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  for (const frame of frames) {
    const bitmap = await dataUrlToBitmap(frame.dataUrl);
    const frameScale = bitmap.width / cssW; // 实际截图比例（通常等于 dpr）
    const k = scale / frameScale;
    const dy = Math.round(frame.y * scale);
    const dw = Math.round(bitmap.width * k);
    const dh = Math.round(bitmap.height * k);

    // 最后一屏可能超出画布底部，按需裁掉
    const visibleDh = Math.min(dh, height - dy);
    if (visibleDh > 0) {
      const sourceDh = Math.round(visibleDh / k);
      ctx.drawImage(bitmap, 0, 0, bitmap.width, sourceDh, 0, dy, dw, visibleDh);
    }
    bitmap.close?.();
  }

  const blob = await canvas.convertToBlob({ type: "image/png" });
  // 只保留 base64 载荷（不含 `data:image/png;base64,` 前缀）：
  // 分块传输时若把前缀也切进去，接收端 atob 会因 ':' 报 InvalidCharacterError。
  const base64 = bufferToBase64(await blob.arrayBuffer());
  return { width, height, base64, mime: "image/png", bytes: blob.size };
}

function rememberSession(session) {
  SESSIONS.set(session.id, session);
  while (SESSIONS.size > KEEP_SESSIONS) {
    SESSIONS.delete(SESSIONS.keys().next().value);
  }
  return session;
}

function newSessionId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

/** 懒加载：先快速滚到底再回顶部，让 IntersectionObserver 有機會触发 */
async function preScroll(tabId, metrics) {
  const step = Math.max(200, Math.round(metrics.vh * 1.2));
  const steps = Math.min(40, Math.ceil(metrics.pageH / step));
  for (let i = 1; i <= steps; i++) {
    await run(tabId, scrollToY, [Math.min(metrics.pageH, i * step)]);
    await sleep(120);
  }
  await run(tabId, scrollToY, [0]);
  await sleep(240);
}

/* ────────────────────────────────── 主流程 ────────────────────────────────── */

async function captureFullPage(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);
  const metrics = await run(tabId, pageMetrics);
  if (!metrics || !metrics.pageH) throw new Error("无法读取页面尺寸");

  await run(tabId, showPill, ["准备截屏…"]);
  await run(tabId, pagePrep);

  try {
    if (options.lazyPrep !== false) {
      await run(tabId, showPill, ["滚动加载懒加载内容…"]);
      await preScroll(tabId, metrics);
    }

    const fresh = await run(tabId, pageMetrics);
    const positions = planPositions(fresh.pageH, fresh.vh);
    if (positions.length > MAX_FRAMES) {
      throw new Error(`页面太长（约 ${positions.length} 屏，上限 ${MAX_FRAMES} 屏），建议改用框选截图`);
    }

    const hideFixed = options.hideFixed !== false;
    const frames = [];
    for (let i = 0; i < positions.length; i++) {
      const y = positions[i];
      await run(tabId, showPill, [
        `截取中 ${i + 1}/${positions.length}${hideFixed && i > 0 ? " · 固定顶栏已隐藏" : ""}`,
      ]);
      await run(tabId, scrollToY, [y]);
      await run(tabId, waitSettled, [y]);
      await run(tabId, setPillVisible, [false]);
      frames.push({ y, dataUrl: await captureVisible(tab.windowId) });
      await run(tabId, setPillVisible, [true]);

      // 首屏截完再隐藏顶栏：既保留真实导航栏，又避免后续每屏重复
      if (hideFixed && i === 0 && positions.length > 1) {
        await run(tabId, hideFixedElements);
      }
    }

    await run(tabId, showPill, ["正在拼接…"]);
    const stitched = await stitch(frames, fresh);

    return rememberSession({
      id: newSessionId(),
      base64: stitched.base64,
      mime: stitched.mime,
      width: stitched.width,
      height: stitched.height,
      bytes: stitched.bytes,
      frames: frames.length,
      cssWidth: fresh.vw,
      cssHeight: fresh.pageH,
      title: tab.title || fresh.title || "",
      url: tab.url || "",
      mode: "full",
      createdAt: new Date().toISOString(),
    });
  } finally {
    await run(tabId, pageRestore).catch(() => {});
  }
}

async function captureViewport(tabId) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);
  const metrics = (await run(tabId, pageMetrics)) || {};
  const dataUrl = await captureVisible(tab.windowId);
  const bitmap = await dataUrlToBitmap(dataUrl);
  const bytes = Math.round((dataUrl.length * 3) / 4);

  const result = rememberSession({
    id: newSessionId(),
    base64: dataUrl.slice(dataUrl.indexOf(",") + 1),
    mime: "image/png",
    width: bitmap.width,
    height: bitmap.height,
    bytes,
    frames: 1,
    cssWidth: metrics ? metrics.vw : bitmap.width,
    cssHeight: metrics ? metrics.vh : bitmap.height,
    title: tab.title || "",
    url: tab.url || "",
    mode: "viewport",
    createdAt: new Date().toISOString(),
  });
  bitmap.close?.();
  return result;
}

async function captureRegion(tabId, rect) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);
  const metrics = (await run(tabId, pageMetrics)) || {};
  const dataUrl = await captureVisible(tab.windowId);
  const bitmap = await dataUrlToBitmap(dataUrl);

  // 比例以「位图实际尺寸 / 页面报告的视口尺寸」为准，不假设等于 devicePixelRatio：
  // 浏览器缩放、系统级缩放都会改变这个比值。
  const dprX = bitmap.width / (metrics.vw || bitmap.width);
  const dprY = bitmap.height / (metrics.vh || bitmap.height);

  const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(rect.x * dprX)));
  const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(rect.y * dprY)));
  const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(rect.width * dprX)));
  const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(rect.height * dprY)));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  bitmap.close?.();

  const blob = await canvas.convertToBlob({ type: "image/png" });
  const base64 = bufferToBase64(await blob.arrayBuffer());

  return rememberSession({
    id: newSessionId(),
    base64,
    mime: "image/png",
    width: sw,
    height: sh,
    bytes: blob.size,
    frames: 1,
    cssWidth: rect.width,
    cssHeight: rect.height,
    title: tab.title || "",
    url: tab.url || "",
    mode: "region",
    createdAt: new Date().toISOString(),
  });
}

/* ────────────────────────────── 查看页 / 通信 ────────────────────────────── */

async function openViewer(session) {
  await chrome.tabs.create({
    url: chrome.runtime.getURL(`viewer.html?s=${encodeURIComponent(session.id)}`),
    active: true,
  });
}

async function notifyPage(tabId, message, kind) {
  const color = kind === "error" ? "#dc2626" : "#111827";
  await run(
    tabId,
    (text, background) => {
      const pill = document.createElement("div");
      pill.setAttribute("data-fps-pill", "1");
      pill.style.cssText = [
        "position:fixed",
        "left:50%",
        "top:16px",
        "transform:translateX(-50%)",
        "z-index:2147483647",
        "padding:9px 15px",
        "border-radius:999px",
        `background:${background}`,
        "color:#fff",
        "font:13px/1.4 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif",
        "box-shadow:0 6px 20px rgba(0,0,0,.3)",
        "max-width:80vw",
      ].join(";");
      pill.textContent = text;
      document.documentElement.appendChild(pill);
      setTimeout(() => pill.remove(), 4200);
      return true;
    },
    [message, color],
  ).catch(() => {});
}

/** 查看页通过 port 取图：先发元信息，再分块发送 base64，最后 done */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "viewer") return;

  let streaming = false;
  let closed = false;
  port.onDisconnect.addListener(() => {
    closed = true;
  });

  port.onMessage.addListener(async (message) => {
    if (!message || message.type !== "load" || streaming) return;
    const session = SESSIONS.get(message.sessionId);
    if (!session) {
      port.postMessage({ type: "missing" });
      return;
    }

    streaming = true;
    port.postMessage({
      type: "meta",
      mime: session.mime || "image/png",
      width: session.width,
      height: session.height,
      frames: session.frames,
      bytes: session.bytes,
      title: session.title,
      url: session.url,
      mode: session.mode,
    });

    for (let i = 0; i < session.base64.length; i += CHUNK_SIZE) {
      const slice = session.base64.slice(i, i + CHUNK_SIZE);
      await new Promise((resolve) => {
        port.postMessage({ type: "chunk", data: slice });
        // 用 microtask 让出事件循环，避免一次灌满消息队列
        setTimeout(resolve, 0);
      });
      if (closed) return;
    }
    port.postMessage({ type: "done" });
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return undefined;

  if (message.type === "START_CAPTURE") {
    (async () => {
      const tabId = message.tabId;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        sendResponse({ ok: false, error: "找不到当前标签页" });
        return;
      }
      sendResponse({ ok: true, started: true });

      try {
        const session =
          message.mode === "viewport"
            ? await captureViewport(tabId)
            : await captureFullPage(tabId, { hideFixed: message.hideFixed });
        await openViewer(session);
      } catch (error) {
        const text = String((error && error.message) || error);
        await notifyPage(tabId, `截图失败：${text}`, "error");
        try {
          await chrome.action.setBadgeText({ tabId, text: "!" });
          await chrome.action.setBadgeBackgroundColor({ tabId, color: "#dc2626" });
        } catch {
          /* tab 可能已关闭 */
        }
      }
    })();
    return true;
  }

  if (message.type === "START_REGION") {
    (async () => {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: message.tabId },
          files: ["inject/region.js"],
        });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === "REGION_DONE") {
    (async () => {
      const tabId = sender.tab && sender.tab.id;
      if (!tabId) {
        sendResponse({ ok: false, error: "找不到来源标签页" });
        return;
      }
      try {
        const session = await captureRegion(tabId, message.rect);
        await openViewer(session);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  return undefined;
});

/* 便于自测脚本直接驱动 */
globalThis.captureFullPage = captureFullPage;
globalThis.captureViewport = captureViewport;
globalThis.captureRegion = captureRegion;
globalThis.SESSIONS = SESSIONS;
