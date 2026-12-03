/* Service worker —— 整页截图的核心：找滚动容器 → 逐屏截图 → 拼接 → 交给查看页
 *
 * 为什么必须滚动拼接：chrome.tabs.captureVisibleTab 只能截「当前可见区域」，
 * MV3 没有整页截图 API。
 *
 * 关键难点：不少站点的内容不在 window 上滚动，而是放在一个内部滚动容器里
 * （body{overflow:hidden} + 内层 div{overflow:auto}）。这时
 * documentElement.scrollHeight === 视口高度，直接按 window 高度规划就只会截到 1 屏。
 * 所以先探测「真正在滚动的元素」，再按它的内容高度规划。
 */

const MAX_FRAMES = 120; // 超过就报错，避免把浏览器拖死
const CAPTURE_INTERVAL = 560; // ms；Chrome 对 captureVisibleTab 限速 2 次/秒
const MAX_CANVAS_DIM = 30000; // 单边上限（Chrome 约 32767）
const MAX_CANVAS_AREA = 268000000; // 面积上限（Chrome 约 2.68 亿像素）
const CHUNK_SIZE = 512 * 1024; // 传给查看页时每块的 base64 长度
const KEEP_SESSIONS = 3;

/** sessionId → { id, base64, mime, width, height, frames, title, url, mode, ... } */
const SESSIONS = new Map();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let lastCaptureAt = 0;

/* ───────────────────────── 页面侧注入函数（必须自包含） ───────────────────────── */

/** 页面尺寸与滚动位置（window 基准）。vw/vh 用 innerWidth/Height —— 含滚动条区域，
 *  与实际被 captureVisibleTab 拍到的内容区一致。 */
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

/** 找出真正承载滚动的容器：window 能滚就用 window；否则找「可滚动高度最大」的元素。
 *  结果缓存在 window.__fpsState.scroller（null 表示用 window）。 */
function pagePrep() {
  const state = (window.__fpsState = window.__fpsState || {});
  state.scrollX = window.scrollX;
  state.scrollY = window.scrollY;
  state.prevBehavior = document.documentElement.style.scrollBehavior;
  state.hidden = [];

  // 隐藏滚动条 + 关掉平滑滚动（平滑滚动会让「滚到某位置再等」变得不可控）
  const style = document.createElement("style");
  style.setAttribute("data-fps-style", "scrollbar");
  style.textContent =
    "html,body{scrollbar-width:none !important}" +
    "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}";
  document.documentElement.appendChild(style);
  document.documentElement.style.scrollBehavior = "auto";

  const de = document.documentElement;
  const winDelta = de.scrollHeight - de.clientHeight;
  let scroller = null;

  if (winDelta <= 40) {
    // window 滚不动 → 找内部滚动容器
    let best = null;
    let checked = 0;
    for (const node of document.querySelectorAll("*")) {
      if (checked++ > 4000) break;
      if (node === de || node === document.body) continue;
      let cs;
      try {
        cs = getComputedStyle(node);
      } catch {
        continue;
      }
      if (!/(auto|scroll|overlay|hidden)/.test(cs.overflowY)) continue;
      const delta = node.scrollHeight - node.clientHeight;
      if (delta < 80) continue;
      if (!best || delta > best.delta) best = { node, delta };
    }
    scroller = best ? best.node : null;
  }

  state.scroller = scroller;
  if (scroller) {
    // 记住原始 scrollTop，结束时还原
    state.prevScrollerTop = scroller.scrollTop;
    scroller.setAttribute("data-fps-scroller", "1");
  }
  state.prevScrollTop = document.scrollingElement ? document.scrollingElement.scrollTop : window.scrollY;

  // 注意：注入函数不能调用 SW 作用域里的其它函数（会被单独序列化执行），
  // 所以这里把测量逻辑内联一份。
  const measure = () => {
  if (scroller) {
    const rect = scroller.getBoundingClientRect();
    return {
      mode: "element",
      contentH: scroller.scrollHeight,
      viewH: scroller.clientHeight,
      viewW: scroller.clientWidth,
      scrollTop: scroller.scrollTop,
      rect: {
        top: Math.max(0, rect.top),
        left: Math.max(0, rect.left),
        width: rect.width,
        height: rect.height,
      },
    };
  }
  const bodyEl = document.body || {};
  const contentH = Math.max(de.scrollHeight, bodyEl.scrollHeight || 0, window.innerHeight);
  return {
    mode: "window",
    contentH,
    viewH: window.innerHeight,
    viewW: window.innerWidth,
    scrollTop: window.scrollY,
    rect: { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight },
  };
  };

  // 隐藏滚动条会让布局重排（innerWidth 从 756 变 800），等两帧后再量
  return new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(measure())));
  });
}

/** 量当前滚动容器（内容高度 / 可见高度 / 在视口中的位置 / 当前位置） */
function measureScroller() {
  const state = window.__fpsState || {};
  const el = state.scroller;
  const de = document.documentElement;

  if (el) {
    const rect = el.getBoundingClientRect();
    return {
      mode: "element",
      contentH: el.scrollHeight,
      viewH: el.clientHeight,
      viewW: el.clientWidth,
      scrollTop: el.scrollTop,
      rect: {
        top: Math.max(0, rect.top),
        left: Math.max(0, rect.left),
        width: rect.width,
        height: rect.height,
      },
      pageH: el.scrollHeight,
      vh: el.clientHeight,
      vw: el.clientWidth,
      title: document.title,
    };
  }

  const body = document.body || {};
  const contentH = Math.max(de.scrollHeight, body.scrollHeight || 0, window.innerHeight);
  return {
    mode: "window",
    contentH,
    viewH: window.innerHeight,
    viewW: window.innerWidth,
    scrollTop: window.scrollY,
    rect: { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight },
    pageH: contentH,
    vh: window.innerHeight,
    vw: window.innerWidth,
    title: document.title,
  };
}

function scrollScroller(y) {
  const state = window.__fpsState || {};
  const el = state.scroller;
  if (el) {
    el.scrollTop = y;
    return el.scrollTop;
  }
  window.scrollTo(0, y);
  return window.scrollY;
}

/** 等滚动落定并让合成器画出新的一帧 */
function waitSettled(targetY) {
  return new Promise((resolve) => {
    const state = window.__fpsState || {};
    const el = state.scroller;
    const started = performance.now();
    const position = () => (el ? el.scrollTop : window.scrollY);
    const check = () => {
      const arrived = Math.abs(position() - targetY) < 2;
      if (arrived || performance.now() - started > 600) {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve(position())));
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

/** 隐藏 fixed/sticky 顶栏 —— 只在截完第一屏后调用，
 *  这样首屏保留真实导航栏，后续屏又不会每屏重复出现。 */
function hideFixedElements() {
  const state = (window.__fpsState = window.__fpsState || {});
  state.hidden = state.hidden || [];
  if (state.hidden.length) return state.hidden.length;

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

/** 只读探测滚动能力（供弹窗预检），不注入任何样式、不改变滚动位置 */
function probeScrollable() {
  const de = document.documentElement;
  const body = document.body || {};
  const winContentH = Math.max(de.scrollHeight, body.scrollHeight || 0, window.innerHeight);

  if (winContentH - window.innerHeight > 40) {
    return {
      mode: "window",
      contentH: winContentH,
      viewH: window.innerHeight,
      viewW: window.innerWidth,
      dpr: window.devicePixelRatio || 1,
      rect: { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight },
      tight: false,
    };
  }

  let best = null;
  let checked = 0;
  for (const node of document.querySelectorAll("*")) {
    if (checked++ > 4000) break;
    if (node === de || node === document.body) continue;
    let cs;
    try {
      cs = getComputedStyle(node);
    } catch {
      continue;
    }
    if (!/(auto|scroll|overlay|hidden)/.test(cs.overflowY)) continue;
    const delta = node.scrollHeight - node.clientHeight;
    if (delta < 80) continue;
    if (!best || delta > best.delta) best = { delta, node };
  }

  if (best) {
    const rect = best.node.getBoundingClientRect();
    return {
      mode: "element",
      contentH: best.node.scrollHeight,
      viewH: best.node.clientHeight,
      viewW: best.node.clientWidth,
      dpr: window.devicePixelRatio || 1,
      rect: {
        top: Math.max(0, rect.top),
        left: Math.max(0, rect.left),
        width: rect.width,
        height: rect.height,
      },
      tight: best.node.scrollHeight - best.node.clientHeight <= 40,
    };
  }

  return {
    mode: "none",
    contentH: winContentH,
    viewH: window.innerHeight,
    viewW: window.innerWidth,
    dpr: window.devicePixelRatio || 1,
    rect: { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight },
    tight: true,
  };
}

function pageRestore() {
  const state = window.__fpsState;
  document.querySelectorAll("[data-fps-style]").forEach((node) => node.remove());
  document.querySelectorAll("[data-fps-hidden]").forEach((el) => el.removeAttribute("data-fps-hidden"));

  if (state) {
    document.documentElement.style.scrollBehavior = state.prevBehavior || "";
    if (state.scroller && typeof state.prevScrollerTop === "number") {
      state.scroller.scrollTop = state.prevScrollerTop;
      state.scroller.removeAttribute("data-fps-scroller");
    }
    if (typeof state.prevScrollTop === "number") {
      // 用 instant 恢复，避免动效
      document.documentElement.style.scrollBehavior = "auto";
      window.scrollTo(0, state.prevScrollTop);
      document.documentElement.style.scrollBehavior = state.prevBehavior || "";
    }
  }
  window.__fpsState = null;
  document.querySelectorAll("[data-fps-pill]").forEach((node) => node.remove());
  return true;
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

/** 按可见高度规划每次滚动的 y，最后一屏贴底，避免留白 */
function planPositions(contentH, viewH) {
  if (contentH <= viewH) return [0];
  const out = [];
  let y = 0;
  while (y + viewH < contentH) {
    out.push(y);
    y += viewH;
  }
  const last = contentH - viewH;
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

/** 把逐屏截图拼成一整张；超长/超面积时自动降低采样比例。
 *  frames[i] = { y, dataUrl }；metrics 来自 measureScroller()（含可见区矩形）。 */
async function stitch(frames, metrics) {
  const viewW = metrics.viewW;
  const viewH = metrics.viewH;
  const contentH = Math.max(metrics.contentH, viewH);
  const rect = metrics.rect || { top: 0, left: 0, width: viewW, height: viewH };

  let scale = 1;
  // 先按第一帧求「位图像素 / CSS 像素」的真实比例，不假设等于 DPR（SW 里也没有 window）
  if (frames.length) {
    const first = await dataUrlToBitmap(frames[0].dataUrl);
    if (first.width && metrics.viewW) scale = first.width / metrics.viewW;
    first.close?.();
  }
  scale = Math.min(scale, MAX_CANVAS_DIM / contentH, Math.sqrt(MAX_CANVAS_AREA / (viewW * contentH)));
  scale = Math.max(scale, 0.05);

  const width = Math.max(1, Math.round(viewW * scale));
  const height = Math.max(1, Math.round(contentH * scale));

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  for (const frame of frames) {
    const bitmap = await dataUrlToBitmap(frame.dataUrl);
    const frameScale = bitmap.width / viewW; // 实际截图比例
    const k = scale / frameScale;

    // 只取滚动容器实际可见的那块（内部滚动容器可能不占满视口）
    const sx = Math.round(rect.left * frameScale);
    const sy = Math.round(rect.top * frameScale);
    const sw = Math.round(Math.min(rect.width, viewW - rect.left) * frameScale);
    const sh = Math.round(Math.min(rect.height, viewH - rect.top) * frameScale);

    const dy = Math.round(frame.y * scale);
    const dw = Math.round(sw * k);
    const dh = Math.round(sh * k);
    const visibleDh = Math.min(dh, height - dy);

    if (sw > 0 && sh > 0 && visibleDh > 0) {
      const sourceDh = Math.round(visibleDh / k);
      ctx.drawImage(bitmap, sx, sy, sw, Math.min(sh, sourceDh), 0, dy, dw, visibleDh);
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

/** 快速预滚动：整个循环在页面内一次执行完，每步只等两个 rAF（约 33ms），
 *  比「每次 executeScript 往返 + 132ms 固定 sleep」快 4~5 倍。
 *  滚完后再等未完成的图片/字体（有上限），确保懒加载内容真的画出来。 */
/** 是否值得预滚动：有未加载的图片 / 懒加载 img 才需要。
 *  普通文字页面滚一遍纯属浪费（实测占掉一半耗时）。 */
function needsLazyPrep() {
  const imgs = Array.from(document.images || []);
  const lazyAttr = imgs.filter((img) => img.loading === "lazy" && !img.complete).length;
  const pending = imgs.filter((img) => img.src && !img.complete).length;
  // 也照顾一下「滚动才出现」的常见实现：body 上有 scroll 监听
  return { lazyAttr, pending, worth: lazyAttr + pending > 0 };
}

function preScrollFast(imageWaitMs) {
  const state = window.__fpsState || {};
  const el = state.scroller;
  const viewH = el ? el.clientHeight : window.innerHeight;
  const contentH = el ? el.scrollHeight : Math.max(
    document.documentElement.scrollHeight,
    document.body ? document.body.scrollHeight : 0,
  );
  const step = Math.max(120, viewH);
  const raf = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

  const scrollTo = (y) => {
    if (el) el.scrollTop = y;
    else window.scrollTo(0, y);
  };

  return (async () => {
    const steps = Math.min(60, Math.ceil(contentH / step));
    for (let i = 1; i <= steps; i++) {
      scrollTo(Math.min(contentH, i * step));
      await raf();
    }
    scrollTo(0);
    await raf();

    // 等懒加载图片 / 字体落地（网络慢时不要无限等）
    const pending = [];
    for (const img of document.images) {
      if (img.complete || !img.src) continue;
      pending.push(new Promise((resolve) => {
        img.addEventListener("load", resolve, { once: true });
        img.addEventListener("error", resolve, { once: true });
      }));
    }
    const cap = imageWaitMs || 1200;
    await Promise.race([Promise.all(pending), new Promise((r) => setTimeout(r, cap))]);
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 600))]);
    }
    return { pendingImages: pending.length, steps };
  })();
}




/* ──────────────────────────── 内核渲染整页（CDP） ──────────────────────────── */

/* 通过 chrome.debugger 调 CDP 的 Page.captureScreenshot({captureBeyondViewport:true})，
 * 让浏览器内核直接把整页画出来，一次成型 —— 无缝、无重复顶栏、比逐屏拼接快一个量级。
 *
 * 两条硬约束（都是实测出来的）：
 *   1. 内核渲染不会触发懒加载 → 仍要先滚动一遍。
 *   2. 单张 surface 上限 16384 **设备像素**，超出后内容会从第 0 行开始重复（不报错！）
 *      → 按 16384/dpr 的高度分块截取，再按顺序拼接。
 *
 * 需要 `debugger` 权限（可选权限，用户主动开启），Chrome 会显示「正在调试此浏览器」黄条。
 */

const CDP_BLOCK_LIMIT = 16384; // 设备像素
const KERNEL_MAX_CSS_HEIGHT = 120000; // 再高就太慢/太吃内存，回退拼接

async function debuggerSend(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

/** 用 CDP 截整页。失败抛错，由调用方回退到滚动拼接。 */
async function captureKernel(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  const probe = await run(tabId, probeScrollable);
  if (!probe) throw new Error("无法探测页面尺寸");
  if (probe.mode !== "window") {
    // 内部滚动容器在 captureBeyondViewport 下的布局会变（视口被放大），结果不可控 → 交给拼接
    throw new Error("该页面内容在内部滚动容器里，内核渲染不适用");
  }
  if (probe.contentH > KERNEL_MAX_CSS_HEIGHT) {
    throw new Error(`页面过高（${Math.round(probe.contentH)}px），内核渲染不适用`);
  }

  await run(tabId, showPill, ["准备内核渲染…"]);
  await run(tabId, pagePrep); // 隐藏滚动条、关平滑滚动

  let attached = false;
  try {
    if (options.lazyPrep !== false) {
      const need = await run(tabId, needsLazyPrep);
      if (need && need.worth) {
        await run(tabId, showPill, [`滚动加载 ${need.lazyAttr + need.pending} 张未加载图片…`]);
        await run(tabId, preScrollFast, [1200]);
      }
    }

    await run(tabId, showPill, ["内核渲染中…"]);
    // 截图前隐藏气泡
    await run(tabId, setPillVisible, [false]);

    await chrome.debugger.attach({ tabId }, "1.2");
    attached = true;

    const metrics = await debuggerSend(tabId, "Page.getLayoutMetrics");
    const css = metrics.cssContentSize || metrics.contentSize;
    const cssW = Math.ceil(css.width);
    const cssH = Math.max(Math.ceil(css.height), Math.ceil(probe.viewH));

    // 输出比例：先按 DPR，超高时按画布上限收缩
    const dpr = Math.max(1, probe.dpr || 1);

    // 输出比例提示（真正取值在下面按实际绘制宽度重算）
    const outScaleHint = Math.min(dpr, MAX_CANVAS_DIM / cssH, Math.sqrt(MAX_CANVAS_AREA / (cssW * cssH)));

    // 按设备像素上限分块
    const blockCssH = Math.max(1, Math.floor(CDP_BLOCK_LIMIT / dpr));
    const blocks = [];
    for (let y = 0; y < cssH; y += blockCssH) {
      blocks.push({ y, height: Math.min(blockCssH, cssH - y) });
    }

    const shots = [];
    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (blocks.length > 1) {
        await run(tabId, showPill, [`内核渲染 ${i + 1}/${blocks.length}…`]);
        await run(tabId, setPillVisible, [false]);
      }
      const shot = await debuggerSend(tabId, "Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: block.y, width: cssW, height: block.height, scale: dpr },
        // 多块时这些 PNG 会被解码再拼接，压缩没意义 → 用速度优先的编码
        ...(blocks.length > 1 ? { optimizeForSpeed: true } : {}),
      });
      shots.push({ y: block.y, base64: shot.data });
    }

    // 只有一块、且不需要缩放时直接透传内核给的 PNG —— 省掉「解码 + 重新编码」约 250ms
    const needResize = Math.abs(outScaleHint - dpr) > 0.001 ||
      Math.round(cssH * dpr) > MAX_CANVAS_DIM ||
      cssW * dpr * cssH * dpr > MAX_CANVAS_AREA;
    if (shots.length === 1 && !needResize) {
      const bitmap = await dataUrlToBitmap(`data:image/png;base64,${shots[0].base64}`);
      const w = bitmap.width;
      const h = bitmap.height;
      bitmap.close?.();
      return rememberSession({
        id: newSessionId(),
        base64: shots[0].base64,
        mime: "image/png",
        width: w,
        height: h,
        bytes: Math.round((shots[0].base64.length * 3) / 4),
        frames: 1,
        cssWidth: Math.round(w / dpr),
        cssHeight: cssH,
        scrollMode: "kernel",
        title: tab.title || "",
        url: tab.url || "",
        mode: "full",
        createdAt: new Date().toISOString(),
      });
    }

    // 真正被画出来的宽度可能小于 cssContentSize（浏览器缩放 / 窗口与布局视口不一致时
    // 右侧会多出白边），以第一块的位图宽度为准，必要时裁掉
    let paintedCssW = cssW;
    if (shots.length) {
      const probeBitmap = await dataUrlToBitmap(`data:image/png;base64,${shots[0].base64}`);
      if (probeBitmap.width) {
        paintedCssW = Math.max(1, Math.min(cssW, Math.round(probeBitmap.width / dpr)));
      }
      probeBitmap.close?.();
    }

    let outScale = Math.min(dpr, MAX_CANVAS_DIM / cssH, Math.sqrt(MAX_CANVAS_AREA / (paintedCssW * cssH)));
    outScale = Math.max(outScale, 0.05);

    const width = Math.max(1, Math.round(paintedCssW * outScale));
    const height = Math.max(1, Math.round(cssH * outScale));
    const canvas = new OffscreenCanvas(width, height);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);

    for (const shot of shots) {
      const bitmap = await dataUrlToBitmap(`data:image/png;base64,${shot.base64}`);
      const k = outScale / dpr;
      const dy = Math.round(shot.y * outScale);
      const dh = Math.round(bitmap.height * k);
      const visible = Math.min(dh, height - dy);
      if (visible > 0) {
        const sourceH = Math.round(visible / k);
        const sourceW = Math.min(bitmap.width, Math.round(paintedCssW * dpr));
        ctx.drawImage(bitmap, 0, 0, sourceW, sourceH, 0, dy, width, visible);
      }
      bitmap.close?.();
    }

    const blob = await canvas.convertToBlob({ type: "image/png" });
    const base64 = bufferToBase64(await blob.arrayBuffer());

    return rememberSession({
      id: newSessionId(),
      base64,
      mime: "image/png",
      width,
      height,
      bytes: blob.size,
      frames: shots.length,
      cssWidth: paintedCssW,
      cssHeight: cssH,
      scrollMode: "kernel",
      title: tab.title || "",
      url: tab.url || "",
      mode: "full",
      createdAt: new Date().toISOString(),
    });
  } finally {
    if (attached) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
    await run(tabId, pageRestore).catch(() => {});
  }
}


/* ──────────────────────────── PDF 导出（打印管线） ──────────────────────────── */

/* Chrome 的「打印成 PDF / 全部页面」走的是 printToPDF：它把整页一次性喂给
 * Blink 的打印布局 + Skia PDF 后端，**完全不栅格化**，所以 8884px 的页面
 * 只要 200~330ms，而且文字仍是矢量、可选中可搜索 —— 这是任何「截图」方案
 * 都做不到的。我们把它做成第三种输出。
 *
 * 限制：单张「超长纸」在极高页面下不可靠（栅格化工具与阅读器都会吃力），
 * 超过 PDF_SINGLE_MAX_CSS_H 就回退成「按 A4 分页的全部页面」，也就是
 * 用户手动打印时看到的那个结果。
 */

const PDF_SINGLE_MAX_CSS_H = 28000; // ≈ 292 英寸，实测安全

async function capturePdf(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  const probe = await run(tabId, probeScrollable);
  if (!probe) throw new Error("无法探测页面尺寸");

  await run(tabId, showPill, ["准备导出 PDF…"]);
  await run(tabId, pagePrep);

  let attached = false;
  try {
    if (options.lazyPrep !== false) {
      const need = await run(tabId, needsLazyPrep);
      if (need && need.worth) {
        await run(tabId, showPill, [`滚动加载 ${need.lazyAttr + need.pending} 张未加载图片…`]);
        await run(tabId, preScrollFast, [1200]);
      }
    }

    await run(tabId, showPill, ["生成 PDF…"]);
    await run(tabId, setPillVisible, [false]);

    await chrome.debugger.attach({ tabId }, "1.2");
    attached = true;

    const metrics = await debuggerSend(tabId, "Page.getLayoutMetrics");
    const css = metrics.cssContentSize || metrics.contentSize;
    const cssW = Math.ceil(css.width);
    const cssH = Math.ceil(css.height);
    const PX_PER_IN = 96;

    const single = cssH <= PDF_SINGLE_MAX_CSS_H;
    const params = single
      ? {
          // 一张纸等于整页：宽高按 CSS 像素 → 英寸换算（96 CSS px = 1in）
          printBackground: true,
          paperWidth: cssW / PX_PER_IN,
          paperHeight: cssH / PX_PER_IN,
          marginTop: 0,
          marginBottom: 0,
          marginLeft: 0,
          marginRight: 0,
          preferCSSPageSize: false,
          scale: 1,
          displayHeaderFooter: false,
        }
      : {
          // 超过安全高度：用标准 A4 全部页面（等同手动「打印 → 全部」）
          printBackground: true,
          displayHeaderFooter: false,
          preferCSSPageSize: false,
          scale: 1,
        };

    const t0 = Date.now();
    const pdf = await debuggerSend(tabId, "Page.printToPDF", params);
    const ms = Date.now() - t0;

    const base64 = pdf.data;
    const bytes = Math.round((base64.length * 3) / 4);

    return rememberSession({
      id: newSessionId(),
      base64,
      mime: "application/pdf",
      width: single ? cssW : 794, // A4 96dpi 宽
      height: single ? cssH : 1123,
      bytes,
      frames: 1,
      cssWidth: cssW,
      cssHeight: cssH,
      pdf: {
        single,
        pages: single ? 1 : Math.max(1, Math.ceil(cssH / 1123)),
        ms,
      },
      scrollMode: "pdf",
      title: tab.title || "",
      url: tab.url || "",
      mode: "pdf",
      createdAt: new Date().toISOString(),
    });
  } finally {
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
    await run(tabId, pageRestore).catch(() => {});
  }
}

/** 是否具备内核渲染能力（权限已授予） */
async function hasDebuggerPermission() {
  try {
    return await chrome.permissions.contains({ permissions: ["debugger"] });
  } catch {
    return false;
  }
}

/* ────────────────────────────────── 主流程 ────────────────────────────────── */

async function captureFullPage(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);
  const metrics = await run(tabId, pageMetrics);
  if (!metrics || !metrics.pageH) throw new Error("无法读取页面尺寸");

  await run(tabId, showPill, ["准备截屏…"]);
  const scrollerInfo = await run(tabId, pagePrep);
  if (!scrollerInfo) throw new Error("页面准备失败");

  try {
    if (options.lazyPrep !== false) {
      const need = await run(tabId, needsLazyPrep);
      if (need && need.worth) {
        await run(tabId, showPill, [`滚动加载 ${need.lazyAttr + need.pending} 张未加载图片…`]);
        await run(tabId, preScrollFast, [1200]);
      }
    }

    const fresh = await run(tabId, measureScroller);
    if (!fresh || !fresh.contentH) throw new Error("无法测量滚动区域");

    const hideFixed = options.hideFixed !== false;
    const positions = planPositions(fresh.contentH, fresh.viewH);
    if (positions.length > MAX_FRAMES) {
      throw new Error(`页面太长（约 ${positions.length} 屏，上限 ${MAX_FRAMES} 屏），建议改用框选截图`);
    }

    const frames = [];
    let contentH = fresh.contentH;

    for (let i = 0; i < positions.length; i++) {
      const y = positions[i];
      await run(tabId, showPill, [
        `截取中 ${i + 1}/${positions.length}${hideFixed && i > 0 ? " · 固定顶栏已隐藏" : ""}`,
      ]);

      const before = (await run(tabId, measureScroller)).scrollTop;
      const actualY = await run(tabId, scrollScroller, [y]);
      await run(tabId, waitSettled, [actualY]);

      if (i > 0 && typeof before === "number" && Math.abs(actualY - before) < 2) {
        // 滚不动了：内部虚拟滚动 / 内容被完全覆盖，继续截只会得到重复画面
        throw new Error("页面无法继续滚动（可能是内部虚拟滚动容器），建议改用「框选区域」分段截取");
      }

      await run(tabId, setPillVisible, [false]);
      frames.push({ y: actualY, dataUrl: await captureVisible(tab.windowId) });
      await run(tabId, setPillVisible, [true]);

      // 首屏截完再隐藏顶栏：既保留真实导航栏，又避免后续每屏重复
      if (hideFixed && i === 0 && positions.length > 1) {
        await run(tabId, hideFixedElements);
      }

      // 滚动过程中内容变长（无限加载 / 图片撑开）→ 追加新的截取位置
      if (i === positions.length - 1) {
        const now = await run(tabId, measureScroller);
        if (now && now.contentH > contentH + 40) {
          contentH = now.contentH;
          const lastY = positions[positions.length - 1];
          const oldLength = positions.length;
          for (let ny = lastY + fresh.viewH; ny + fresh.viewH <= contentH; ny += fresh.viewH) {
            if (positions.length >= MAX_FRAMES) break;
            positions.push(ny);
          }
          if (positions.length > oldLength) {
            const tail = contentH - fresh.viewH;
            if (positions[positions.length - 1] !== tail && positions.length < MAX_FRAMES) positions.push(tail);
          }
        }
      }
    }

    await run(tabId, showPill, ["正在拼接…"]);
    const stitched = await stitch(frames, { ...fresh, contentH });

    return rememberSession({
      id: newSessionId(),
      base64: stitched.base64,
      mime: stitched.mime,
      width: stitched.width,
      height: stitched.height,
      bytes: stitched.bytes,
      frames: frames.length,
      cssWidth: fresh.viewW,
      cssHeight: contentH,
      scrollMode: fresh.mode,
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
    cssWidth: Math.round(metrics.vw) || bitmap.width,
    cssHeight: Math.round(metrics.vh) || bitmap.height,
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
      scrollMode: session.scrollMode,
      fallbackReason: session.fallbackReason || "",
      pdf: session.pdf || null,
    });

    for (let i = 0; i < session.base64.length; i += CHUNK_SIZE) {
      if (closed) return;
      port.postMessage({ type: "chunk", data: session.base64.slice(i, i + CHUNK_SIZE) });
      // 让出事件循环，避免一次灌满消息队列
      await new Promise((resolve) => setTimeout(resolve, 0));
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
        let session = null;
        let fallbackReason = "";

        if (message.mode === "pdf") {
          if (!(await hasDebuggerPermission())) throw new Error("导出 PDF 需要「高保真模式」的 debugger 权限");
          session = await capturePdf(tabId);
        } else if (message.mode === "viewport") {
          session = await captureViewport(tabId);
        } else if (message.kernel && (await hasDebuggerPermission())) {
          try {
            session = await captureKernel(tabId);
          } catch (error) {
            // 内核不可用（DevTools 占用 / 内部滚动容器 / 页面过高）→ 静默回退拼接
            fallbackReason = String((error && error.message) || error);
          }
        }

        if (!session) {
          session = await captureFullPage(tabId, { hideFixed: message.hideFixed });
          session.fallbackReason = fallbackReason;
        }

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

  if (message.type === "PREFLIGHT") {
    (async () => {
      try {
        const probe = await run(message.tabId, probeScrollable);
        sendResponse({ ok: true, probe: probe || null });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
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
globalThis.planPositions = planPositions;
globalThis.captureKernel = captureKernel;
globalThis.capturePdf = capturePdf;
globalThis.hasDebuggerPermission = hasDebuggerPermission;
