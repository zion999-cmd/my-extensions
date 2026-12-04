/* Service worker —— 一次成型的整页输出
 *
 * 设计原则（都是被实际使用问题逼出来的）：
 *   1. 不做拼接。拼接必然产生接缝、把固定层（对话框/顶栏）重复拍进每一屏，
 *      而且受屏幕像素密度限制。这里改为让浏览器内核一次性渲染整页。
 *   2. 一页就是一整页。PDF 也一样，不用 A4 分页。
 *   3. 输出分辨率按需放大（default 2x），文字放大后依然清晰。
 *   4. 内部滚动容器（body{overflow:hidden} + 内层 div{overflow:auto}）先把容器
 *      展开成整页高度，再渲染 —— 这样这类页面也能一次成型。
 */

const SESSION_LIMIT = 3;
const CHUNK_SIZE = 512 * 1024; // 传给预览页时每块的 base64 长度
/* 单个 surface 的设备像素上限是 16384，但**贴近上限会极慢**
 * （实测 h 设备像素 16384 → 12.9s，8192 → 0.5s），所以留一半余量。 */
const CDP_BLOCK_LIMIT = 8192;
const MAX_CANVAS_DIM = 65000; // 画布单边上限（Chrome 约 65535）
const MAX_CANVAS_AREA = 260000000; // 画布面积上限（Chrome 约 2.68 亿像素）
const PDF_SINGLE_MAX_CSS_H = 28000; // 单张纸超过这个高度在阅读器端会被截断
/* 输出总像素上限。清晰度优先：只在高到「编码/内存会出问题」时才降级。
 * 4000 万像素 ≈ 1440×27000@1x 或 1440×14000@2x。 */
const MAX_OUTPUT_PIXELS = 120000000;

const SESSIONS = new Map();
/** 框选截图：页内脚本发起 REGION_DONE 时拿不到弹窗选项，先用 START_REGION 记住 */
const REGION_OPTIONS = new Map();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ═══════════════════════════ 页面侧注入函数（必须自包含） ═══════════════════════════ */

/** 只读探测：window 能不能滚、有没有内部滚动容器、内容多高 */
function probeLayout() {
  const de = document.documentElement;
  const body = document.body || {};
  const winContentH = Math.max(de.scrollHeight, body.scrollHeight || 0, window.innerHeight);

  const result = {
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    contentH: winContentH,
    mode: "window",
    hasScroller: false,
    fixedCount: 0,
  };

  // 统计 fixed/sticky（对话框、顶栏、悬浮按钮）
  let fixed = 0;
  let checked = 0;
  for (const el of document.querySelectorAll("*")) {
    if (checked++ > 4000) break;
    const cs = getComputedStyle(el);
    if (cs.position === "fixed" || cs.position === "sticky") {
      if (cs.display !== "none" && cs.visibility !== "hidden") fixed += 1;
    }
  }
  result.fixedCount = fixed;

  if (winContentH - window.innerHeight <= 40) {
    // window 滚不动 → 找内部滚动容器
    let best = null;
    let scanned = 0;
    for (const node of document.querySelectorAll("*")) {
      if (scanned++ > 4000) break;
      if (node === de || node === document.body) continue;
      let cs;
      try {
        cs = getComputedStyle(node);
      } catch {
        continue;
      }
      if (!/(auto|scroll|overlay)/.test(cs.overflowY)) continue;
      const delta = node.scrollHeight - node.clientHeight;
      if (delta < 40) continue;
      if (!best || delta > best.delta) best = { node, delta };
    }
    if (best) {
      result.mode = "element";
      result.hasScroller = true;
      result.contentH = best.node.scrollHeight;
      result.scrollerTag = best.node.tagName;
    } else {
      result.mode = "none";
    }
  }

  return result;
}

/** 准备页面：隐藏滚动条、关平滑滚动、展开内部滚动容器、隐藏固定层。
 *  返回的状态交给 pageRestore 还原。 */
function pagePrepare(options) {
  const state = (window.__fpsState = window.__fpsState || {});
  const opts = options || {};
  state.scrollX = window.scrollX;
  state.scrollY = window.scrollY;
  state.prevBehavior = document.documentElement.style.scrollBehavior;
  state.touched = [];

  const remember = (el, props) => {
    const prev = {};
    for (const p of props) prev[p] = el.style[p];
    state.touched.push({ el, prev, hadStyle: el.getAttribute("style") });
  };

  const style = document.createElement("style");
  style.setAttribute("data-fps-style", "base");
  style.textContent =
    "html,body{scrollbar-width:none !important}" +
    "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}" +
    "*,*::before,*::after{animation-play-state:paused !important;transition:none !important}" +
    "html{scroll-behavior:auto !important}";
  document.documentElement.appendChild(style);
  document.documentElement.style.scrollBehavior = "auto";

  // ── 展开所有内部滚动容器 ──
  // 左右分栏各自滚动的布局（编辑器 / 后台）里，只展开最大的那个是不够的：
  // 页面高度仍然取决于外层 shell，结果只能截到一屏。
  const de2 = document.documentElement;
  const scrollers = [];
  {
    let scanned = 0;
    for (const node of document.querySelectorAll("*")) {
      if (scanned++ > 4000) break;
      if (node === de2 || node === document.body) continue;
      let cs;
      try {
        cs = getComputedStyle(node);
      } catch {
        continue;
      }
      // auto/scroll/overlay 会真的滚动；hidden 则是「内容被裁掉」，
      // app shell 常把长内容塞进 overflow:hidden 的容器里，同样需要展开。
      if (!/(auto|scroll|overlay|hidden)/.test(cs.overflowY)) continue;
      if (node.scrollHeight - node.clientHeight < 40) continue;
      scrollers.push(node);
    }
  }

  state.scrollers = scrollers;
  const relaxed = new Set();

  /** 逐级放开祖先：定高、限高、裁剪、以及 position:fixed/absolute 的外壳 */
  const relaxAncestors = (node) => {
    let parent = node.parentElement;
    let depth = 0;
    while (parent && parent !== de2 && depth++ < 20) {
      if (!relaxed.has(parent)) {
        const cs = getComputedStyle(parent);
        const needsHeight = cs.height !== "auto" || cs.maxHeight !== "none";
        const needsOverflow = cs.overflowY !== "visible" || cs.overflowX !== "visible";
        const outOfFlow = cs.position === "fixed" || cs.position === "absolute";
        if (needsHeight || needsOverflow || outOfFlow) {
          remember(parent, [
            "height",
            "maxHeight",
            "overflow",
            "overflowX",
            "overflowY",
            "position",
            "top",
            "left",
            "right",
            "bottom",
          ]);
          parent.style.height = "auto";
          parent.style.maxHeight = "none";
          parent.style.overflow = "visible";
          if (outOfFlow) {
            // fixed/absolute 的外壳不参与文档流，页面高度永远是视口 → 临时改为静态
            parent.style.position = "static";
            parent.style.top = "auto";
            parent.style.left = "auto";
            parent.style.right = "auto";
            parent.style.bottom = "auto";
          }
          relaxed.add(parent);
        }
      }
      parent = parent.parentElement;
    }
  };

  for (const el of scrollers) {
    remember(el, ["height", "maxHeight", "overflow", "overflowY"]);
    el.style.height = `${el.scrollHeight}px`;
    el.style.maxHeight = "none";
    el.style.overflow = "visible";
    relaxAncestors(el);
  }

  // 有滚动容器时，html/body 的定高与 overflow:hidden 必然要放开，否则文档高度仍是视口
  if (scrollers.length) {
    for (const node of [document.body, de2]) {
      if (!node) continue;
      const cs = getComputedStyle(node);
      if (cs.height !== "auto" || cs.maxHeight !== "none" || cs.overflowY !== "visible") {
        remember(node, ["height", "maxHeight", "overflow", "overflowY"]);
        node.style.height = "auto";
        node.style.maxHeight = "none";
        node.style.overflow = "visible";
      }
    }
  }

  state.scroller = scrollers[0] || null;
  if (scrollers[0]) state.prevScrollerTop = scrollers[0].scrollTop;

  // ── 隐藏固定层：对话框、吸顶导航、悬浮按钮。整页只有一次渲染，
  //    隐藏它们才不会遮挡内容（默认开启）。 ──
  let hidden = 0;
  if (opts.hideFixed !== false) {
    const hideStyle = document.createElement("style");
    hideStyle.setAttribute("data-fps-style", "hide");
    state.hiddenStyle = hideStyle;
    document.documentElement.appendChild(hideStyle);
    const hideRules = [];
    for (const el of document.querySelectorAll("*")) {
      if (hidden > 200) break;
      if (el === de2 || el === document.body) continue;
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 4 || rect.height < 4) continue;

      /* 关键防误伤：app shell（position:fixed; inset:0）不是「浮层」，它是页面本体。
       * 早期版本把它一起隐藏了，结果截出来是一张全白的图。 */
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const coversWidth = Math.min(rect.width, vw) >= vw * 0.9;
      const coversHeight = Math.min(rect.height, vh) >= vh * 0.55;
      const bigArea = Math.min(rect.width, vw) * Math.min(rect.height, vh) >= vw * vh * 0.5;
      if (bigArea || (coversWidth && coversHeight)) continue;

      el.setAttribute("data-fps-hidden", "1");
      hidden += 1;
      if (hidden <= 200) hideRules.push(el);
    }
    // 用 visibility 会继承到子树，用 display 又会改布局；这里用 opacity+pointer-events，
    // 保持布局不变的同时彻底不可见（对话框常嵌在复杂定位结构里）。
    hideStyle.textContent =
      "[data-fps-hidden]{opacity:0 !important;pointer-events:none !important}";
  }

  // 等两帧让重排生效（隐藏滚动条、展开容器都会改变布局）。
  // 注意：标签页在后台时 requestAnimationFrame 不会触发，必须带兜底超时，
  // 否则整个截图流程会挂死在这里。
  const frameOrTimeout = (cb) => {
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      cb();
    };
    requestAnimationFrame(() => requestAnimationFrame(run));
    setTimeout(run, 120);
  };
  return new Promise((resolve) => {
    frameOrTimeout(() => {
      {
        resolve({
          hidden,
          expanded: scrollers.length > 0,
          expandedCount: scrollers.length,
          contentH: Math.max(
            document.documentElement.scrollHeight,
            document.body ? document.body.scrollHeight : 0,
          ),
          // 横向溢出（宽表格、固定宽布局）也要算进来，否则右侧内容被切掉
          contentW: Math.max(
            document.documentElement.scrollWidth,
            document.body ? document.body.scrollWidth : 0,
            window.innerWidth,
          ),
          vw: window.innerWidth,
          vh: window.innerHeight,
        });
      }
    });
  });
}

function pageRestore() {
  const state = window.__fpsState;
  document.querySelectorAll("[data-fps-style]").forEach((node) => node.remove());
  document
    .querySelectorAll("[data-fps-hidden]")
    .forEach((el) => el.removeAttribute("data-fps-hidden"));

  if (state) {
    if (Array.isArray(state.touched)) {
      // 逆序还原，避免父子先后顺序影响
      for (let i = state.touched.length - 1; i >= 0; i--) {
        const item = state.touched[i];
        for (const [prop, value] of Object.entries(item.prev || {})) {
          item.el.style[prop] = value || "";
        }
        if (!item.hadStyle && item.el.getAttribute("style") === "") {
          item.el.removeAttribute("style");
        }
      }
    }
    document.documentElement.style.scrollBehavior = state.prevBehavior || "";
    if (state.scroller && typeof state.prevScrollerTop === "number") {
      state.scroller.scrollTop = state.prevScrollerTop;
    }
    if (typeof state.scrollY === "number") {
      window.scrollTo(state.scrollX || 0, state.scrollY || 0);
    }
  }
  window.__fpsState = null;
  document.querySelectorAll("[data-fps-pill]").forEach((node) => node.remove());
  return true;
}

/** 页面里「真实内容」的下沿（文档坐标）。
 *  虚拟滚动容器会把 scrollHeight 撑到几万像素，但实际渲染的条目只到某个位置；
 *  用它把截取高度收敛到内容真实存在的地方，避免产出一张 99% 空白的图。
 *  注意：只看叶子文本节点与媒体元素，避免被撑高的空容器干扰。 */
function contentExtent() {
  const top = window.scrollY;
  let max = 0;
  const nodes = document.querySelectorAll("body *");
  let checked = 0;
  for (const el of nodes) {
    if (checked++ > 6000) break;
    const tag = el.tagName;
    const isLeafText = el.childElementCount === 0 && (el.textContent || "").trim().length > 0;
    const isMedia =
      tag === "IMG" || tag === "VIDEO" || tag === "CANVAS" || tag === "SVG" || tag === "PICTURE" || tag === "IFRAME";
    if (!isLeafText && !isMedia) continue;

    let cs;
    try {
      cs = getComputedStyle(el);
    } catch {
      continue;
    }
    if (cs.display === "none" || cs.visibility === "hidden") continue;

    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    if (rect.bottom + top > max) max = rect.bottom + top;
  }
  return Math.ceil(max);
}

/** 页面里「真实内容」的右沿（文档坐标）。
 *  app shell 用 overflow:hidden 裁剪时，`cssContentSize.width` / `scrollWidth`
 *  都可能只等于视口宽，横向溢出的内容会被误裁 → 用它兜底。 */
function contentRight() {
  const left = window.scrollX;
  let max = 0;
  const nodes = document.querySelectorAll("body *");
  let checked = 0;
  for (const el of nodes) {
    if (checked++ > 6000) break;
    const tag = el.tagName;
    const isLeafText = el.childElementCount === 0 && (el.textContent || "").trim().length > 0;
    const isMedia =
      tag === "IMG" || tag === "VIDEO" || tag === "CANVAS" || tag === "SVG" || tag === "PICTURE";
    if (!isLeafText && !isMedia) continue;
    let cs;
    try {
      cs = getComputedStyle(el);
    } catch {
      continue;
    }
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) continue;
    const right = rect.right + left;
    if (right > max) max = right;
  }
  return Math.ceil(max);
}

/** 有没有需要等待的懒加载图片：没有就不必滚动一遍（省时间） */
function needsLazyPrep() {
  const imgs = Array.from(document.images || []);
  const lazy = imgs.filter((img) => img.loading === "lazy" && !img.complete).length;
  const pending = imgs.filter((img) => img.src && !img.complete).length;
  return { lazy, pending, worth: lazy + pending > 0 };
}

/** 触发并等待所有图片。
 *  为什么必须做：`Page.captureScreenshot` 会等被截区域里的图片就绪，
 *  懒加载图片没加载完时，**每次截图都要卡十几秒**（实测维基百科每块 12.7s）。
 *  把等待集中做一次，之后每块只要 1~2 秒。 */
function preScrollFast(imageWaitMs) {
  const state = window.__fpsState || {};
  const el = state.scroller;
  const frame = () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
      setTimeout(resolve, 60); // 后台标签不触发 rAF
    });
  const total = () =>
    Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);

  // 注意：很多站点用 <img srcset> 而不写 src，此时 img.src 是空字符串。
  // 判断「有没有在加载」必须看 currentSrc/src，否则会漏等一大片图片，
  // 而 captureScreenshot 会为每张未完成的图片各等一次（实测单块 12 秒）。
  const imgUrl = (img) => img.currentSrc || img.src || "";
  const isPending = (img) => {
    if (img.complete) return false;
    const url = imgUrl(img);
    if (!url && !img.getAttribute("srcset")) return false;
    return true;
  };

  const forceEager = () => {
    let count = 0;
    for (const img of document.images) {
      if (img.complete) continue;
      if (!img.getAttribute("src") && !img.getAttribute("srcset")) continue;
      count += 1;
      img.loading = "eager";
      img.decoding = "sync";
      img.setAttribute("loading", "eager");
    }
    return count;
  };

  const waitImages = (capMs) => {
    const imgs = Array.from(document.images).filter(isPending);
    if (!imgs.length) return Promise.resolve(0);
    return Promise.race([
      Promise.all(
        imgs.map((img) =>
          new Promise((resolve) => {
            img.addEventListener("load", resolve, { once: true });
            img.addEventListener("error", resolve, { once: true });
          }),
        ),
      ).then(() => imgs.length),
      new Promise((r) => setTimeout(() => r(imgs.length), capMs)),
    ]);
  };

  return (async () => {
    // 1) 先让所有图片开始加载（此时还不知道真实高度，先不滚）
    const forced = forceEager();

    // 2) 滚一遍：触发 IntersectionObserver / 滚动加载的区块
    const step = Math.max(200, window.innerHeight);
    const steps = Math.min(80, Math.ceil(total() / step));
    for (let i = 1; i <= steps; i++) {
      const y = Math.min(total(), i * step);
      if (el) el.scrollTop = y;
      else window.scrollTo(0, y);
      await frame();
    }
    if (el) el.scrollTop = 0;
    else window.scrollTo(0, 0);
    await frame();

    // 3) 滚动过程中可能又插入新图片，再强制一次
    forceEager();

    // 4) 集中等待
    const waited = await waitImages(imageWaitMs || 20000);
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))]);
    }

    const remaining = Array.from(document.images).filter(isPending).length;
    return { steps, forced, waited, remaining };
  })();
}

/** 页内进度提示（弹窗已关闭，用户只能看到页面） */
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

function setPillVisible(visible) {
  const pill = document.querySelector("[data-fps-pill]");
  if (pill) pill.style.visibility = visible ? "visible" : "hidden";
  // 后台标签不触发 rAF → 用超时兜底，避免挂死
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(true);
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 150);
  });
}

/* ═════════════════════════════ SW 侧：截图编排 ═════════════════════════════ */

/** 给 CDP 调用加超时：页面被切到后台时 captureScreenshot 会**一直不返回**，
 *  没有超时就会让整个截图挂死（用户看到的是"卡住"）。 */
function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

/** 确保标签页在前台且可见（后台标签 Chrome 会停止绘制，截出来是空白） */
async function ensureForeground(tabId, windowId) {
  const visibleCheck = () => run(tabId, () => document.visibilityState === "visible").catch(() => false);
  if (await visibleCheck()) return true;

  try {
    await chrome.tabs.update(tabId, { active: true });
    if (windowId) await chrome.windows.update(windowId, { focused: true });
  } catch {
    /* 忽略 */
  }
  for (let i = 0; i < 10; i++) {
    await sleep(60);
    if (await visibleCheck()) return true;
  }
  return false;
}

async function run(tabId, func, args = [], timeoutMs = 10000) {
  const [injection] = await withTimeout(
    chrome.scripting.executeScript({ target: { tabId }, func, args }),
    timeoutMs,
    "页面脚本执行超时（页面可能被切到后台或正在卡死）",
  );
  return injection ? injection.result : undefined;
}

async function activateTab(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
    await sleep(50);
  } catch {
    /* 窗口最小化等场景忽略 */
  }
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

async function dataUrlToBitmap(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  return createImageBitmap(blob);
}

function newSessionId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function rememberSession(session) {
  SESSIONS.set(session.id, session);
  while (SESSIONS.size > SESSION_LIMIT) SESSIONS.delete(SESSIONS.keys().next().value);
  return session;
}

async function debuggerSend(tabId, method, params) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function hasDebuggerPermission() {
  try {
    return await chrome.permissions.contains({ permissions: ["debugger"] });
  } catch {
    return false;
  }
}

/** 把多块截图按顺序摆到一张画布上。
 *  关键：每块位图已经是 outScale 尺寸，必须 1:1 摆放 —— 若再按倍率缩一次，
 *  内容会被放大且整体错位（曾经的真实 bug）。 */
async function composeBlocks(blocks, outScale) {
  const cssWidth = blocks[0].cssWidth;
  const last = blocks[blocks.length - 1];
  const cssHeight = last.cssY + last.cssHeight;
  const width = Math.max(1, Math.round(cssWidth * outScale));
  const height = Math.max(1, Math.round(cssHeight * outScale));

  if (width > MAX_CANVAS_DIM || height > MAX_CANVAS_DIM || width * height > MAX_CANVAS_AREA) {
    throw new Error(
      `页面过大（${width}×${height}）超出画布上限，请把清晰度降到 1x，或改用「导出 PDF」。`,
    );
  }

  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, width, height);

  for (const block of blocks) {
    const bitmap = await dataUrlToBitmap(`data:image/png;base64,${block.base64}`);
    const dy = Math.round(block.cssY * outScale);
    const h = Math.min(bitmap.height, height - dy);
    const w = Math.min(bitmap.width, width);
    if (h > 0 && w > 0) ctx.drawImage(bitmap, 0, 0, w, h, 0, dy, w, h);
    bitmap.close?.();
  }

  const blob = await canvas.convertToBlob({ type: "image/png" });
  return { blob, width, height, base64: bufferToBase64(await blob.arrayBuffer()) };
}

/**
 * 一次成型截取整页。
 * options: { hideFixed, lazyPrep, format: 'png'|'jpeg', jpegQuality }
 */
async function captureFullPage(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  const probe = await run(tabId, probeLayout);
  if (!probe) throw new Error("无法读取页面");

  await run(tabId, showPill, ["准备渲染…"]);
  const prep = await run(tabId, pagePrepare, [{ hideFixed: options.hideFixed !== false }]);
  if (!prep) throw new Error("页面准备失败");

  let attached = false;
  try {
    if (options.lazyPrep !== false) {
      await run(tabId, showPill, ["加载页面图片…"]);
      const scrolled = await run(tabId, preScrollFast, [20000]);
      if (scrolled && scrolled.remaining) {
        await run(tabId, showPill, [`${scrolled.remaining} 张图片未完成，继续渲染…`]);
      }
    }

    await chrome.debugger.attach({ tabId }, "1.2");
    attached = true;

    const metrics = await debuggerSend(tabId, "Page.getLayoutMetrics");
    const css = metrics.cssContentSize || metrics.contentSize;
    /* 宽度取三者最大：layoutMetrics、scrollWidth、DOM 里真实内容的右沿。
     * 第三项是必要的：app shell（overflow:hidden 的 fixed 外壳）会把横向溢出
     * 从 scrollWidth 里裁掉，前两项都只等于视口宽，结果就是「只截到一半」。 */
    const domRight = await run(tabId, contentRight).catch(() => 0);
    const cssW = Math.max(
      1,
      Math.ceil(css.width),
      Math.ceil(prep.contentW || 0),
      Math.ceil(domRight || 0),
    );
    const cssH = Math.max(1, Math.ceil(css.height));

    /* 输出像素 = 页面 CSS 像素，**永远 1:1，绝不放**。
     * 放大不会增加任何信息，只会让文件变大、在查看器里「看起来被放大了只剩左半边」。
     * 唯一会偏离 1:1 的情况是页面像素量超过画布上限，此时只能缩小（并如实告知）。 */
    const requested = 1;
    let outScale = 1;
    outScale = Math.min(outScale, MAX_CANVAS_DIM / cssH, Math.sqrt(MAX_CANVAS_AREA / (cssW * cssH)));
    outScale = Math.min(outScale, Math.sqrt(MAX_OUTPUT_PIXELS / (cssW * cssH)));
    outScale = Math.max(0.2, Math.floor(outScale * 100) / 100);
    const qualityReduced = outScale < 1 - 0.001;

    /* 用 DOM 的「真实内容下沿」收敛高度：虚拟滚动页面（聊天窗口/信息流）
     * 的容器 scrollHeight 常是几万像素，但只有视口附近的条目有 DOM，
     * 多截的部分必然是空白。收敛掉它，并如实告知用户差了多少。 */
    const extent = await run(tabId, contentExtent).catch(() => 0);
    let captureH = cssH;
    let skipped = 0;
    if (extent > 0 && cssH - extent > 1000) {
      captureH = Math.min(cssH, extent + 24);
      skipped = cssH - captureH;
    }

    // 单块渲染的上限是 16384 设备像素，按需分块（同一帧内的切片，拼起来无接缝）
    const blockCssH = Math.max(1, Math.floor(CDP_BLOCK_LIMIT / outScale));
    const plans = [];
    for (let y = 0; y < captureH; y += blockCssH) {
      plans.push({ y, height: Math.min(blockCssH, captureH - y) });
    }

    await run(tabId, setPillVisible, [false]);
    const blocks = [];
    for (let i = 0; i < plans.length; i++) {
      // 后台标签 Chrome 不绘制 → 截出来全白。每块之前把它拉回前台。
      const visible = await ensureForeground(tabId, tab.windowId);
      if (!visible) {
        throw new Error("页面被切到后台（或最小化），浏览器会停止绘制。请保持该标签页在前台后重试。");
      }
      if (plans.length > 1) {
        await run(tabId, showPill, [`渲染 ${i + 1}/${plans.length} · 请勿切换标签页…`]);
        await run(tabId, setPillVisible, [false]);
      }
      const blockStart = Date.now();
      const shot = await withTimeout(debuggerSend(tabId, "Page.captureScreenshot", {
        format: "png",
        fromSurface: true,
        captureBeyondViewport: true,
        clip: { x: 0, y: plans[i].y, width: cssW, height: plans[i].height, scale: outScale },
        // optimizeForSpeed 影响的不只是压缩：实测同一页同一区域
        // 不加它 12.9s，加上 0.5s。所以恒定开启，必要时再用 canvas 重新压缩。
        optimizeForSpeed: true,
      }), 25000, "渲染超时：页面可能被切到后台或最小化，请保持标签页在前台后重试");
      const blockMs = Date.now() - blockStart;
      if (blockMs > 6000) {
        // 图片过多 / 纯软光栅的页面会明显变慢，如实告诉用户别以为卡死
        await run(tabId, showPill, [
          `渲染较慢（第 ${i + 1}/${plans.length} 块用了 ${(blockMs / 1000).toFixed(1)}s）…`,
        ]);
        await run(tabId, setPillVisible, [false]);
      }
      blocks.push({
        base64: shot.data,
        cssY: plans[i].y,
        cssHeight: plans[i].height,
        cssWidth: cssW,
      });
    }

    let base64;
    let width;
    let height;
    if (blocks.length === 1) {
      base64 = blocks[0].base64;
      const bitmap = await dataUrlToBitmap(`data:image/png;base64,${base64}`);
      width = bitmap.width;
      height = bitmap.height;
      bitmap.close?.();
    } else {
      const composed = await composeBlocks(blocks, outScale);
      base64 = composed.base64;
      width = composed.width;
      height = composed.height;
    }

    const trimmed = skipped;

    return rememberSession({
      id: newSessionId(),
      base64,
      mime: "image/png",
      width,
      height,
      bytes: Math.round((base64.length * 3) / 4),
      blocks: blocks.length,
      quality: outScale,
      qualityRequested: requested,
      qualityReduced,
      trimmed,
      diag: {
        version: chrome.runtime.getManifest().version,
        innerWidth: prep.vw || 0,
        innerHeight: prep.vh || 0,
        dpr: probe.dpr || 1,
        layoutWidth: Math.ceil(css.width),
        scrollWidth: Math.ceil(prep.contentW || 0),
        domRight: Math.ceil(domRight || 0),
        cssW,
        cssH,
        outputW: width,
      },
      format: options.format === "jpeg" ? "jpeg" : "png",
      jpegQuality: Math.min(1, Math.max(0.3, Number(options.jpegQuality) || 0.92)),
      cssWidth: cssW,
      cssHeight: captureH,
      pageCssHeight: cssH,
      hiddenFixed: prep.hidden,
      expanded: prep.expanded,
      expandedCount: prep.expandedCount,
      title: tab.title || probe.title || "",
      url: tab.url || "",
      mode: "full",
      createdAt: new Date().toISOString(),
    });
  } finally {
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
    await run(tabId, pageRestore).catch(() => {});
  }
}

/** 导出 PDF：一整页，不 A4 分页 */
async function capturePdf(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  const probe = await run(tabId, probeLayout);
  if (!probe) throw new Error("无法读取页面");

  await run(tabId, showPill, ["准备导出 PDF…"]);
  const prep = await run(tabId, pagePrepare, [{ hideFixed: options.hideFixed !== false }]);

  let attached = false;
  try {
    if (options.lazyPrep !== false) {
      await run(tabId, showPill, ["加载页面图片…"]);
      const scrolled = await run(tabId, preScrollFast, [20000]);
      if (scrolled && scrolled.remaining) {
        await run(tabId, showPill, [`${scrolled.remaining} 张图片未完成，继续渲染…`]);
      }
    }

    await run(tabId, showPill, ["生成 PDF…"]);
    await run(tabId, setPillVisible, [false]);
    await chrome.debugger.attach({ tabId }, "1.2");
    attached = true;

    const metrics = await debuggerSend(tabId, "Page.getLayoutMetrics");
    const css = metrics.cssContentSize || metrics.contentSize;
    /* 宽度取三者最大：layoutMetrics、scrollWidth、DOM 里真实内容的右沿。
     * 第三项是必要的：app shell（overflow:hidden 的 fixed 外壳）会把横向溢出
     * 从 scrollWidth 里裁掉，前两项都只等于视口宽，结果就是「只截到一半」。 */
    const domRight = await run(tabId, contentRight).catch(() => 0);
    const cssW = Math.max(
      1,
      Math.ceil(css.width),
      Math.ceil(prep.contentW || 0),
      Math.ceil(domRight || 0),
    );
    const cssH = Math.max(1, Math.ceil(css.height));
    const PX_PER_IN = 96;

    const base = {
      printBackground: true,
      marginTop: 0,
      marginBottom: 0,
      marginLeft: 0,
      marginRight: 0,
      displayHeaderFooter: false,
      preferCSSPageSize: false,
    };

    const visible = await ensureForeground(tabId, tab.windowId);
    if (!visible) {
      throw new Error("页面被切到后台（或最小化），浏览器会停止绘制。请保持该标签页在前台后重试。");
    }

    const t0 = Date.now();
    let single = true;
    let pdf;
    try {
      // 一整页：纸张尺寸 = 内容尺寸
      pdf = await withTimeout(
        debuggerSend(tabId, "Page.printToPDF", {
          ...base,
          paperWidth: cssW / PX_PER_IN,
          paperHeight: cssH / PX_PER_IN,
          scale: 1,
        }),
        30000,
        "PDF 生成超时：页面可能被切到后台，请保持标签页在前台后重试",
      );
    } catch {
      // 太高时纸张尺寸会溢出 → 退回 A4 分页（仅极端情况）
      single = false;
      pdf = await debuggerSend(tabId, "Page.printToPDF", { ...base, scale: 1 });
    }
    const ms = Date.now() - t0;

    const base64 = pdf.data;
    const pages = single ? 1 : Math.max(1, Math.ceil(cssH / 1123));

    return rememberSession({
      id: newSessionId(),
      base64,
      mime: "application/pdf",
      width: cssW,
      height: cssH,
      bytes: Math.round((base64.length * 3) / 4),
      blocks: 1,
      quality: 1,
      format: options.format === "jpeg" ? "jpeg" : "png",
      jpegQuality: Math.min(1, Math.max(0.3, Number(options.jpegQuality) || 0.92)),
      cssWidth: cssW,
      cssHeight: cssH,
      hiddenFixed: prep ? prep.hidden : 0,
      expanded: prep ? prep.expanded : false,
      pdf: { single, pages, ms },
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

/* ───────────────────────────── 可见区域 / 框选 ───────────────────────────── */

async function captureViewport(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  let attached = false;
  try {
    await chrome.debugger.attach({ tabId }, "1.2");
    attached = true;
    const metrics = await debuggerSend(tabId, "Page.getLayoutMetrics");
    const vv = metrics.cssVisualViewport || metrics.visualViewport;
    const clip = {
      x: Math.round(vv.pageX - (metrics.cssLayoutViewport?.pageX ?? 0)),
      y: Math.round(vv.pageY - (metrics.cssLayoutViewport?.pageY ?? 0)),
      width: Math.ceil(vv.clientWidth),
      height: Math.ceil(vv.clientHeight),
      scale: 1, // 恒 1:1，不做任何放大
    };
    const shot = await debuggerSend(tabId, "Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip,
    });
    const bitmap = await dataUrlToBitmap(`data:image/png;base64,${shot.data}`);
    return rememberSession({
      id: newSessionId(),
      base64: shot.data,
      mime: "image/png",
      width: bitmap.width,
      height: bitmap.height,
      bytes: Math.round((shot.data.length * 3) / 4),
      blocks: 1,
      quality: 1,
      cssWidth: clip.width,
      cssHeight: clip.height,
      title: tab.title || "",
      url: tab.url || "",
      mode: "viewport",
      createdAt: new Date().toISOString(),
    });
  } finally {
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
  }
}

async function captureRegion(tabId, rect, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  let attached = false;
  try {
    await chrome.debugger.attach({ tabId }, "1.2");
    attached = true;
    const metrics = await debuggerSend(tabId, "Page.getLayoutMetrics");
    const layout = metrics.cssLayoutViewport || metrics.layoutViewport;
    const shot = await debuggerSend(tabId, "Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: {
        x: Math.round((layout.pageX || 0) + rect.x),
        y: Math.round((layout.pageY || 0) + rect.y),
        width: Math.max(1, Math.round(rect.width)),
        height: Math.max(1, Math.round(rect.height)),
        scale: 1, // 恒 1:1，不做任何放大
      },
    });
    const bitmap = await dataUrlToBitmap(`data:image/png;base64,${shot.data}`);
    return rememberSession({
      id: newSessionId(),
      base64: shot.data,
      mime: "image/png",
      width: bitmap.width,
      height: bitmap.height,
      bytes: Math.round((shot.data.length * 3) / 4),
      blocks: 1,
      quality: 1,
      cssWidth: rect.width,
      cssHeight: rect.height,
      title: tab.title || "",
      url: tab.url || "",
      mode: "region",
      createdAt: new Date().toISOString(),
    });
  } finally {
    if (attached) await chrome.debugger.detach({ tabId }).catch(() => {});
  }
}

/* ═══════════════════════════ 预览页 / 消息路由 ═══════════════════════════ */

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
      setTimeout(() => pill.remove(), 5200);
      return true;
    },
    [message, color],
  ).catch(() => {});
}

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
      mime: session.mime,
      width: session.width,
      height: session.height,
      bytes: session.bytes,
      quality: session.quality,
      qualityRequested: session.qualityRequested || 0,
      format: session.format || "png",
      jpegQuality: session.jpegQuality || 0.92,
      blocks: session.blocks,
      hiddenFixed: session.hiddenFixed,
      expanded: session.expanded,
      trimmed: session.trimmed || 0,
      diag: session.diag || null,
      cssHeight: session.cssHeight,
      pdf: session.pdf || null,
      title: session.title,
      url: session.url,
      mode: session.mode,
    });

    for (let i = 0; i < session.base64.length; i += CHUNK_SIZE) {
      if (closed) return;
      port.postMessage({ type: "chunk", data: session.base64.slice(i, i + CHUNK_SIZE) });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    port.postMessage({ type: "done" });
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return undefined;

  if (message.type === "PREFLIGHT") {
    (async () => {
      try {
        const probe = await run(message.tabId, probeLayout);
        sendResponse({ ok: true, probe: probe || null });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === "START_CAPTURE") {
    (async () => {
      const tabId = message.tabId;
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) {
        sendResponse({ ok: false, error: "找不到当前标签页" });
        return;
      }
      const granted = await hasDebuggerPermission();
      if (!granted) {
        sendResponse({ ok: false, error: "需要先开启「高保真渲染」并授权" });
        return;
      }
      sendResponse({ ok: true, started: true });

      try {
        const options = {
          hideFixed: message.hideFixed,
          format: message.format,
          jpegQuality: message.jpegQuality,
        };
        let session;
        if (message.mode === "pdf") session = await capturePdf(tabId, options);
        else if (message.mode === "viewport") session = await captureViewport(tabId, options);
        else session = await captureFullPage(tabId, options);
        await openViewer(session);
      } catch (error) {
        const text = String((error && error.message) || error);
        await notifyPage(tabId, `失败：${text}`, "error");
        try {
          await chrome.action.setBadgeText({ tabId, text: "!" });
          await chrome.action.setBadgeBackgroundColor({ tabId, color: "#dc2626" });
        } catch {
          /* tab 可能已关 */
        }
      }
    })();
    return true;
  }

  if (message.type === "START_REGION") {
    (async () => {
      REGION_OPTIONS.set(message.tabId, {
        format: message.format,
        jpegQuality: message.jpegQuality,
      });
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
        if (!(await hasDebuggerPermission())) throw new Error("需要先授权高保真渲染");
        const remembered = REGION_OPTIONS.get(tabId) || {};
        const session = await captureRegion(tabId, message.rect, {
          format: remembered.format,
          jpegQuality: remembered.jpegQuality,
        });
        REGION_OPTIONS.delete(tabId);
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

/* 自测用 */
globalThis.captureFullPage = captureFullPage;
globalThis.capturePdf = capturePdf;
globalThis.captureViewport = captureViewport;
globalThis.captureRegion = captureRegion;
globalThis.hasDebuggerPermission = hasDebuggerPermission;
globalThis.SESSIONS = SESSIONS;
