/**
 * scroll-2d.js — 内部滚动容器的二维真实滚动采集（阶段二主线）
 *
 * 与阶段一的 native-document 分工：
 *   native-document  文档本身可滚 → CDP 原生整页（一次渲染）
 *   scroll-2d        主内容在容器里 → captureVisibleTab 逐帧 + 按真实滚动位置映射
 *
 * 约束（Proposal §3）：
 *   - 不改 zoom / viewport；不默认展开 DOM 容器
 *   - **不用 CDP clip 截内部滚动帧**（clip 会改变布局视口），改为完整视口截图后按实际像素比裁切
 *   - 每帧必须读取**实际** scrollLeft/scrollTop，按实际位置计算重叠与有效覆盖
 *   - 二维：横向、纵向、两者同时
 */

import { resolveOutputScale, LIMITS } from "./geometry.js";
import { runInPage, ensureForeground } from "./cdp.js";
import { markTiming, noteDegradation, noteError } from "./diagnostics.js";

export const engineName = "scroll-2d";

const STABLE_BUDGET_MS = 200;
const MAX_STEPS = 160;
const CAPTURE_INTERVAL_MS = 620; // captureVisibleTab 限速 2 次/秒；留足余量避免配额错误
const CAPTURE_RETRIES = 3;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────────────────── 注入函数（自包含） ───────────────────────── */

/** 建立二维滚动模型（只读）：候选区域 + 固定元素分类 */
export function probe2D() {
  const de = document.documentElement;
  const body = document.body || {};
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const documentScrollableY = de.scrollHeight - de.clientHeight > 40;
  const documentScrollableX = de.scrollWidth - de.clientWidth > 40;

  const candidates = [];
  let scanned = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (scanned++ > 6000) break;
    if (el === document.body) continue;
    let cs;
    try {
      cs = getComputedStyle(el);
    } catch {
      continue;
    }
    const oy = /(auto|scroll|overlay)/.test(cs.overflowY);
    const ox = /(auto|scroll|overlay)/.test(cs.overflowX);
    const clippedY = cs.overflowY === "hidden";
    const clippedX = cs.overflowX === "hidden";
    if (!oy && !ox && !clippedY && !clippedX) continue;

    const dy = el.scrollHeight - el.clientHeight;
    const dx = el.scrollWidth - el.clientWidth;
    if (dy < 40 && dx < 40) continue;

    const r = el.getBoundingClientRect();
    const visW = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    const visH = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    if (visW * visH < 40000) continue;

    // 是否包含文本/媒体（避免把纯装饰容器当主区域）
    let inkNodes = 0;
    let ink = 0;
    for (const child of el.querySelectorAll("*")) {
      if (inkNodes > 40) break;
      inkNodes += 1;
      if (child.childElementCount === 0 && (child.textContent || "").trim().length > 0) ink += 1;
      else if (["IMG", "CANVAS", "SVG", "VIDEO"].includes(child.tagName)) ink += 1;
    }

    candidates.push({
      node: el,
      rect: {
        left: r.left + window.scrollX,
        top: r.top + window.scrollY,
        width: r.width,
        height: r.height,
        right: r.right + window.scrollX,
        bottom: r.bottom + window.scrollY,
      },
      viewportRect: { left: r.left, top: r.top, width: r.width, height: r.height },
      clientWidth: el.clientWidth,
      clientHeight: el.clientHeight,
      scrollWidth: el.scrollWidth,
      scrollHeight: el.scrollHeight,
      overflowX: dx,
      overflowY: dy,
      visibleX: Math.min(vw, r.right) - Math.max(0, r.left),
      visibleY: Math.min(vh, r.bottom) - Math.max(0, r.top),
      scrollableX: el.scrollWidth - el.clientWidth > 8 && getComputedStyle(el).overflowX !== "visible",
      scrollableY: el.scrollHeight - el.clientHeight > 8 && getComputedStyle(el).overflowY !== "visible",
      ink,
    });
  }

  // 固定元素分类：true-fixed / sticky / overlay（覆盖正文）
  const fixed = [];
  let fs = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (fs++ > 6000) break;
    let cs;
    try {
      cs = getComputedStyle(el);
    } catch {
      continue;
    }
    if (cs.position !== "fixed" && cs.position !== "sticky") continue;
    if (cs.display === "none" || cs.visibility === "hidden") continue;
    const r = el.getBoundingClientRect();
    if (r.width < 8 || r.height < 8) continue;
    const area = Math.min(r.width, vw) * Math.min(r.height, vh);
    const coversViewport = area >= vw * vh * 0.5;
    if (coversViewport) continue; // app shell 不是浮层

    // 是否覆盖候选区域（overlay 判定用）
    const overlapsRegion = candidates.some((c) => {
      const o = c.viewportRect;
      return !(r.right <= o.left || r.left >= o.left + o.width || r.bottom <= o.top || r.top >= o.top + o.height);
    });

    fixed.push({
      rect: { left: r.left + window.scrollX, top: r.top + window.scrollY, width: r.width, height: r.height },
      viewportRect: { left: r.left, top: r.top, width: r.width, height: r.height },
      kind: cs.position === "sticky" ? "sticky" : r.top < vh * 0.4 ? "fixed-top" : r.top + r.height > vh * 0.6 ? "fixed-bottom" : "fixed-mid",
      overlay: overlapsRegion,
      areaRatio: area / (vw * vh),
    });
  }

  /* 固定/浮动区域不在这里靠 position 猜测：
   * 由 detectChrome() 用「滚动前后 viewport rect 是否变化」动态识别（见下方）。 */

  window.__fps2d = { candidates: candidates.map((c) => c.node), fixed: [] };

  return {
    vw,
    vh,
    dpr: window.devicePixelRatio || 1,
    document: {
      width: Math.max(de.scrollWidth, body.scrollWidth || 0),
      height: Math.max(de.scrollHeight, body.scrollHeight || 0),
      clientWidth: de.clientWidth,
      clientHeight: de.clientHeight,
      scrollableX: documentScrollableX,
      scrollableY: documentScrollableY,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
    },
    regions: candidates.map((c) => ({
      rect: c.rect,
      viewportRect: c.viewportRect,
      clientWidth: c.clientWidth,
      clientHeight: c.clientHeight,
      scrollWidth: c.scrollWidth,
      scrollHeight: c.scrollHeight,
      overflowX: c.overflowX,
      overflowY: c.overflowY,
      scrollableX: c.scrollableX,
      scrollableY: c.scrollableY,
      visibleX: c.visibleX,
      visibleY: c.visibleY,
      ink: c.ink,
    })),
    fixed,
  };
}

/** 设置某个候选区域的滚动位置，返回实际值 */
export function setRegionScroll(payload) {
  const { index, left, top } = payload;
  const state = window.__fps2d;
  const el = state && state.candidates[index];
  if (!el) {
    if (typeof left === "number" || typeof top === "number") {
      window.scrollTo(typeof left === "number" ? left : window.scrollX, typeof top === "number" ? top : window.scrollY);
    }
    return {
      kind: "document",
      scrollLeft: window.scrollX,
      scrollTop: window.scrollY,
      maxLeft: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
      maxTop: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
      clientWidth: window.innerWidth,
      clientHeight: window.innerHeight,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
    };
  }
  if (typeof left === "number") el.scrollLeft = left;
  if (typeof top === "number") el.scrollTop = top;
  return {
    kind: "element",
    scrollLeft: el.scrollLeft,
    scrollTop: el.scrollTop,
    maxLeft: Math.max(0, el.scrollWidth - el.clientWidth),
    maxTop: Math.max(0, el.scrollHeight - el.clientHeight),
    clientWidth: el.clientWidth,
    clientHeight: el.clientHeight,
    scrollWidth: el.scrollWidth,
    scrollHeight: el.scrollHeight,
  };
}

/** 读取区域当前的矩形与滚动状态（每帧重测，用于 clip 修正） */
export function readRegion2D(index) {
  const state = window.__fps2d;
  const el = state && state.candidates[index];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (!el) {
    return {
      kind: "document",
      viewportRect: { left: 0, top: 0, width: vw, height: vh },
      rect: { left: 0, top: 0, width: vw, height: vh },
      scrollLeft: window.scrollX,
      scrollTop: window.scrollY,
      maxLeft: Math.max(0, document.documentElement.scrollWidth - vw),
      maxTop: Math.max(0, document.documentElement.scrollHeight - vh),
      clientWidth: vw,
      clientHeight: vh,
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      visibleLeft: 0,
      visibleTop: 0,
      visibleWidth: vw,
      visibleHeight: vh,
    };
  }
  const r = el.getBoundingClientRect();
  const vLeft = Math.max(0, Math.floor(r.left));
  const vTop = Math.max(0, Math.floor(r.top));
  const vRight = Math.min(vw, Math.ceil(r.right));
  const vBottom = Math.min(vh, Math.ceil(r.bottom));
  return {
    kind: "element",
    viewportRect: { left: r.left, top: r.top, width: r.width, height: r.height },
    rect: { left: r.left + window.scrollX, top: r.top + window.scrollY, width: r.width, height: r.height },
    scrollLeft: el.scrollLeft,
    scrollTop: el.scrollTop,
    maxLeft: Math.max(0, el.scrollWidth - el.clientWidth),
    maxTop: Math.max(0, el.scrollHeight - el.clientHeight),
    clientWidth: el.clientWidth,
    clientHeight: el.clientHeight,
    scrollWidth: el.scrollWidth,
    scrollHeight: el.scrollHeight,
    visibleLeft: vLeft,
    visibleTop: vTop,
    visibleWidth: Math.max(0, vRight - vLeft),
    visibleHeight: Math.max(0, vBottom - vTop),
  };
}

/** 记录所有候选区域 + 文档的滚动位置，并归零（返回快照） */
export function snapshotScrolls2D() {
  const state = window.__fps2d || { candidates: [] };
  const regions = state.candidates.map((el) => ({ left: el.scrollLeft, top: el.scrollTop }));
  const doc = { x: window.scrollX, y: window.scrollY };
  for (const el of state.candidates) {
    el.scrollLeft = 0;
    el.scrollTop = 0;
  }
  window.scrollTo(0, 0);
  return { regions, doc };
}

/** 还原区域与文档的滚动位置 */
export function restoreScrolls2D(snapshot) {
  const state = window.__fps2d || { candidates: [] };
  if (!snapshot) return true;
  state.candidates.forEach((el, i) => {
    const pos = snapshot.regions && snapshot.regions[i];
    if (pos) {
      el.scrollLeft = pos.left || 0;
      el.scrollTop = pos.top || 0;
    }
  });
  const doc = snapshot.doc || {};
  window.scrollTo(doc.x || 0, doc.y || 0);
  return true;
}

/** 等待渲染稳定（两帧 rAF + 超时兜底） */
export function waitStable(budgetMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(true);
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, budgetMs || STABLE_BUDGET_MS);
  });
}

/** 可见内容指纹：元素身份 + 文本前 32 字 + 相对位置（不用数量/字数判定） */
export function digest2D(index) {
  const state = window.__fps2d;
  const el = state && state.candidates[index];
  const rect = el ? el.getBoundingClientRect() : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
  const vh = window.innerHeight;
  const vw = window.innerWidth;
  const parts = [];
  let scanned = 0;
  for (const node of document.querySelectorAll("body *")) {
    if (scanned++ > 2000) break;
    const r = node.getBoundingClientRect();
    if (r.bottom < Math.max(0, rect.top) || r.top > Math.min(vh, rect.top + rect.height)) continue;
    if (r.right < Math.max(0, rect.left) || r.left > Math.min(vw, rect.left + rect.width)) continue;
    if (r.width < 4 || r.height < 4) continue;
    const label = node.childElementCount === 0 ? (node.textContent || "").trim().slice(0, 32) : "";
    parts.push(`${node.tagName}|${label}|${Math.round(r.left)},${Math.round(r.top)}`);
    if (parts.length >= 80) break;
  }
  parts.sort();
  return { signature: parts.join(";"), count: parts.length };
}

/**
 * 动态识别「不随滚动移动的区域」（chrome）：不依赖 CSS position。
 *
 * 做法：记录候选元素 rect → 真的滚动一次 → 再测 → rect 不变的即为 chrome。
 * 这样能覆盖 fixed / sticky / absolute 覆盖层 / flex 静态底栏 / 嵌套输入区。
 *
 * @returns {{ chrome: Array, top: object|null, bottom: object|null, scrolled: number }}
 */
export async function detectChrome(payload) {
  const { index } = payload || {};
  const state = window.__fps2d;
  const el = state && state.candidates[index];
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const regionNodes = new Set(state ? state.candidates : []);
  const mainRegion = state && state.candidates ? state.candidates[index] : null;

  /** 是否是「可滚动容器」（内容比可视区大且 overflow 允许滚动） */
  const isScrollableNode = (node) => {
    let cs;
    try {
      cs = getComputedStyle(node);
    } catch {
      return false;
    }
    const scrollY = /auto|scroll|overlay/.test(cs.overflowY) && node.scrollHeight - node.clientHeight > 4;
    const scrollX = /auto|scroll|overlay/.test(cs.overflowX) && node.scrollWidth - node.clientWidth > 4;
    return scrollY || scrollX;
  };

  /** 是否包含可滚动后代（内容容器不是 chrome）。扫描有预算，避免长页面卡死。 */
  const containsScrollable = (node) => {
    let budget = 200;
    for (const child of node.querySelectorAll("*")) {
      if (--budget <= 0) return false;
      if (isScrollableNode(child)) return true;
    }
    return false;
  };

  const isCandidate = (node) => {
    let cs;
    try {
      cs = getComputedStyle(node);
    } catch {
      return false;
    }
    if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) < 0.05) return false;
    const r = node.getBoundingClientRect();
    if (r.width < 24 || r.height < 16) return false;
    if (r.bottom <= 0 || r.top >= vh) return false;
    // 面积过大的就是 app shell / 主体容器，不是 chrome
    if (Math.min(r.width, vw) * Math.min(r.height, vh) >= vw * vh * 0.6) return false;

    /* 护栏 0：属于「其它滚动区域」的后代不是 chrome ——
     * 左右分栏时，我们滚动主区域，另一栏的内容不会移动，但它是内容不是 chrome；
     * 若隐藏它，那一栏的内容就永久丢失了。 */
    let ancestor = node.parentElement;
    let depth = 0;
    while (ancestor && depth++ < 15) {
      if (regionNodes.has(ancestor) && ancestor !== mainRegion) return false;
      ancestor = ancestor.parentElement;
    }

    /* 护栏 1：滚动区域「本身」不是 chrome。
     * 只排除区域节点自己，**不排除它的后代** —— ChatGPT 的输入区就在滚动容器内部，
     * 之前用 region.contains(node) 一律排除，导致真实输入区漏判（v5.0.2 回归）。 */
    if (regionNodes.has(node)) return false;

    /* 护栏 2：可滚动节点、以及包含可滚动后代的容器，都是内容容器，不是 chrome。
     * 这条替代了原来粗暴的「区域内一律排除」，同时不会把左栏（另一个滚动区域）当底栏。 */
    if (isScrollableNode(node)) return false;
    if (containsScrollable(node)) return false;

    /* 护栏 3：chrome 是"条状"，高度不可能接近整屏 */
    if (r.height > vh * 0.45) return false;

    /* 护栏 4：要么贴边，要么在主区域内部（sticky/fixed 于滚动容器内，滚动时不动）。
     * 后者是 ChatGPT 的真实形态，不能只靠"贴边"判断。 */
    const flushTop = r.top <= 48;
    const flushBottom = r.bottom >= vh - 48;
    if (!flushTop && !flushBottom) {
      const inMain =
        mainRegion &&
        (() => {
          const mr = mainRegion.getBoundingClientRect();
          return r.left >= mr.left - 2 && r.right <= mr.right + 2 && r.top >= mr.top - 2 && r.bottom <= mr.bottom + 2;
        })();
      if (!inMain) return false;
      // 区域内部只有落在上下 40% 的才当作 chrome（中间的不动的通常是内容）
      const centerY = r.top + r.height / 2;
      if (centerY > vh * 0.4 && centerY < vh * 0.62) return false;
    }
    return true;
  };

  /* 长对话页 DOM 很大，输入区通常在文档后部：上限提到 3000，且从后往前补足底部候选。 */
  const allNodes = Array.from(document.querySelectorAll("body *"));
  const candidatesList = [];
  for (const node of allNodes) {
    if (candidatesList.length >= 3000) break;
    if (isCandidate(node)) candidatesList.push(node);
  }
  const nodes = candidatesList;
  const before = nodes.map((n) => n.getBoundingClientRect());

  const delta = 120;
  const prevTop = el ? el.scrollTop : window.scrollY;
  const maxTop = el ? el.scrollHeight - el.clientHeight : document.documentElement.scrollHeight - vh;
  const target = Math.min(prevTop + delta, Math.max(0, maxTop));
  const targetLeft = el ? el.scrollLeft : window.scrollX;
  if (el) el.scrollTop = target;
  else window.scrollTo(targetLeft, target);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  const after = nodes.map((n) => n.getBoundingClientRect());
  // 用**实际**滚动位置判断本次滚动是否真的发生了（可能被 clamp / snap 拦住）
  const actualAfter = el ? el.scrollTop : window.scrollY;
  if (el) el.scrollTop = prevTop;
  else window.scrollTo(targetLeft, prevTop);
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));

  const moved = Math.abs(actualAfter - prevTop);
  const chrome = [];
  for (let i = 0; i < nodes.length; i++) {
    const b = before[i];
    const a = after[i];
    const stable =
      Math.abs(b.left - a.left) < 2 && Math.abs(b.top - a.top) < 2 && Math.abs(b.width - a.width) < 2;
    if (!stable) continue;
    // 贴边的按贴边分；区域内部不动的按中心位置分上下
    const nearTop = b.top <= 48;
    const nearBottom = b.bottom >= vh - 48;
    const centerY = b.top + b.height / 2;
    let zone;
    if (nearTop && !nearBottom) zone = "top";
    else if (nearBottom) zone = "bottom";
    else zone = centerY < vh / 2 ? "top" : "bottom";

    chrome.push({
      id: chrome.length,
      node: nodes[i],
      rect: { left: b.left, top: b.top, width: b.width, height: b.height },
      zone,
    });
  }

  // 同一区域只保留最外层（嵌套时取面积最大者）避免重复隐藏
  chrome.sort((x, y) => y.rect.width * y.rect.height - x.rect.width * x.rect.height);
  const kept = [];
  for (const c of chrome) {
    const contained = kept.some(
      (k) =>
        k.zone === c.zone &&
        c.rect.left >= k.rect.left - 1 &&
        c.rect.top >= k.rect.top - 1 &&
        c.rect.left + c.rect.width <= k.rect.left + k.rect.width + 1 &&
        c.rect.top + c.rect.height <= k.rect.top + k.rect.height + 1,
    );
    if (!contained) kept.push(c);
  }

  for (const c of kept) c.node.setAttribute("data-fps2d-chrome", String(c.id));

  const bottom = kept.filter((c) => c.zone === "bottom").sort((a, b) => b.rect.height - a.rect.height)[0] || null;
  const top = kept.filter((c) => c.zone === "top").sort((a, b) => b.rect.height - a.rect.height)[0] || null;

  return {
    chrome: kept.map((c) => ({ id: c.id, zone: c.zone, rect: c.rect })),
    top: top ? { id: top.id, rect: top.rect } : null,
    bottom: bottom ? { id: bottom.id, rect: bottom.rect } : null,
    scrolled: moved,
  };
}

/** 隐藏已识别的 chrome（可逆） */
export function hideChrome() {
  const nodes = document.querySelectorAll("[data-fps2d-chrome]");
  if (!nodes.length) return 0;
  for (const node of nodes) node.setAttribute("data-fps2d-hidden", "1");
  if (!document.querySelector("[data-fps2d-style]")) {
    const style = document.createElement("style");
    style.setAttribute("data-fps2d-style", "1");
    style.textContent = "[data-fps2d-hidden]{opacity:0 !important;pointer-events:none !important}";
    document.documentElement.appendChild(style);
  }
  return nodes.length;
}

export function showFixed2D() {
  document.querySelectorAll("[data-fps2d-hidden]").forEach((n) => n.removeAttribute("data-fps2d-hidden"));
  const style = document.querySelector("[data-fps2d-style]");
  if (style) style.remove();
  return true;
}

/** 准备：隐藏滚动条、暂停动画（可逆） */
export function prepare2D() {
  if (!document.querySelector("[data-fps2d-base]")) {
    const style = document.createElement("style");
    style.setAttribute("data-fps2d-base", "1");
    style.textContent =
      "html,body{scrollbar-width:none !important}" +
      "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}" +
      "*,*::before,*::after{animation-play-state:paused !important;transition:none !important}";
    document.documentElement.appendChild(style);
  }
  return true;
}

export function cleanup2D() {
  document.querySelectorAll("[data-fps2d-base],[data-fps2d-style]").forEach((n) => n.remove());
  document.querySelectorAll("[data-fps2d-hidden]").forEach((n) => n.removeAttribute("data-fps2d-hidden"));
  document.querySelectorAll("[data-fps2d-chrome]").forEach((n) => n.removeAttribute("data-fps2d-chrome"));
  document.querySelectorAll("[data-fps-pill]").forEach((n) => n.remove());
  window.__fps2d = null;
  return true;
}

export function showPill(message) {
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

export function setPillVisible(visible) {
  const pill = document.querySelector("[data-fps-pill]");
  if (pill) pill.style.visibility = visible ? "visible" : "hidden";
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

/* ───────────────────────── 采集流程（SW 侧） ───────────────────────── */

/** 用 captureVisibleTab 取当前视口原生 PNG，并按实际像素比裁出有效区域 */
async function captureVisibleWithRetry(windowId, state) {
  let lastError = null;
  for (let attempt = 0; attempt <= CAPTURE_RETRIES; attempt++) {
    const wait = CAPTURE_INTERVAL_MS - (Date.now() - state.lastCapture);
    if (wait > 0) await sleep(wait);
    state.lastCapture = Date.now();
    try {
      return await chrome.tabs.captureVisibleTab(windowId, { format: "png" });
    } catch (error) {
      lastError = error;
      const message = String((error && error.message) || error);
      if (!/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND|quota/i.test(message)) throw error;
      // 配额被拒：退避后重试（Chrome 的窗口是滑动 1s，退避 500ms×n）
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastError;
}

async function captureFrame(tabId, windowId, clip, diag, state) {
  const dataUrl = await captureVisibleWithRetry(windowId, state);
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const bitmapScale = bitmap.width / state.viewportWidth;

  // 按实际像素比裁切有效区域（不假设 DPR）
  const sx = Math.round(clip.x * bitmapScale);
  const sy = Math.round(clip.y * bitmapScale);
  const sw = Math.max(1, Math.min(bitmap.width - sx, Math.round(clip.width * bitmapScale)));
  const sh = Math.max(1, Math.min(bitmap.height - sy, Math.round(clip.height * bitmapScale)));

  const crop = new OffscreenCanvas(sw, sh);
  const ctx = crop.getContext("2d");
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  bitmap.close?.();

  const outBlob = await crop.convertToBlob({ type: "image/png" });
  const buf = new Uint8Array(await outBlob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < buf.length; i += 0x8000) binary += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));

  if (diag) diag.captureMeta = { bitmapScale, sx, sy, sw, sh, viewportWidth: state.viewportWidth };
  return { dataUrl: `data:image/png;base64,${btoa(binary)}`, bitmapWidth: sw, bitmapHeight: sh, bitmapScale };
}

/**
 * 采集一个二维滚动区域。
 * @returns {{ frames, cssWidth, cssHeight, pixelScale, regions, full, coverage }}
 */
async function captureRegion2D(tabId, windowId, probe, index, state, diag) {
  const info = await runInPage(tabId, readRegion2D, [index]);
  const maxLeft = info.maxLeft;
  const maxTop = info.maxTop;
  const stepX = Math.max(1, Math.floor(info.visibleWidth));
  const stepY = Math.max(1, Math.floor(info.visibleHeight));

  const xTargets = [];
  for (let x = 0; x < maxLeft; x += stepX) xTargets.push(Math.min(x, maxLeft));
  if (!xTargets.length || xTargets[xTargets.length - 1] !== maxLeft) xTargets.push(maxLeft);

  const yTargets = [];
  for (let y = 0; y < maxTop; y += stepY) yTargets.push(Math.min(y, maxTop));
  if (!yTargets.length || yTargets[yTargets.length - 1] !== maxTop) yTargets.push(maxTop);

  const frames = [];
  const covered = new Set();
  let lastDigest = null;
  let sameCount = 0;
  let steps = 0;
  let incomplete = null;

  for (const xTarget of xTargets) {
    for (const yTarget of yTargets) {
      if (steps++ >= MAX_STEPS) {
        incomplete = incomplete || { reason: "达到单区域采集上限（资源保护）", at: { x: xTarget, y: yTarget } };
        break;
      }

      await runInPage(tabId, showPill, [
        `采集区域 ${index + 1}/${probe.regions.length} · x=${xTarget} y=${yTarget} · 请勿切换标签页…`,
      ]);
      const moved = await runInPage(tabId, setRegionScroll, [{ index, left: xTarget, top: yTarget }]);
      await runInPage(tabId, waitStable, [STABLE_BUDGET_MS]);

      // 每帧重测矩形与滚动位置（视口/容器变化自愈）
      const live = await runInPage(tabId, readRegion2D, [index]);
      const digest = await runInPage(tabId, digest2D, [index]);

      const advanced = moved.scrollTop !== yTarget - stepY ? true : true; // 位置以 live 为准
      const key = `${live.scrollLeft}:${live.scrollTop}`;
      covered.add(key);

      const clip = {
        x: live.visibleLeft,
        y: live.visibleTop,
        width: live.visibleWidth,
        height: live.visibleHeight,
      };
      if (clip.width < 4 || clip.height < 4) continue;

      await runInPage(tabId, setPillVisible, [false]);
      const shot = await captureFrame(tabId, windowId, clip, diag, state);
      await runInPage(tabId, setPillVisible, [true]);

      // 帧的 CSS 尺寸裁到容器内容范围内（越界部分不参与画布尺寸计算）
      const maxW = Math.max(1, live.scrollWidth - live.scrollLeft);
      const maxH = Math.max(1, live.scrollHeight - live.scrollTop);
      const frameW = Math.min(clip.width, maxW);
      const frameH = Math.min(clip.height, maxH);
      if (frameW < 4 || frameH < 4) continue;

      frames.push({
        id: frames.length,
        cssX: live.rect.left + live.scrollLeft,
        cssY: live.rect.top + live.scrollTop,
        cssWidth: frameW,
        cssHeight: frameH,
        bitmapWidth: Math.min(shot.bitmapWidth, Math.round(frameW * shot.bitmapScale)),
        bitmapHeight: Math.min(shot.bitmapHeight, Math.round(frameH * shot.bitmapScale)),
        bitmapScale: shot.bitmapScale,
        dataUrl: shot.dataUrl,
        scrollLeft: live.scrollLeft,
        scrollTop: live.scrollTop,
        advanced,
      });

      if (diag) {
        diag.frames.push({
          kind: "scroll2d-frame",
          regionIndex: index,
          requested: { x: xTarget, y: yTarget },
          actual: { x: live.scrollLeft, y: live.scrollTop },
          clip,
          bitmap: { w: shot.bitmapWidth, h: shot.bitmapHeight },
          bitmapScale: Number(shot.bitmapScale.toFixed(3)),
          digestCount: digest.count,
        });
      }

      // 未推进保护：滚动位置没变且内容没变 → 不重复拼接
      const sameContent = lastDigest && lastDigest.signature === digest.signature;
      const notAdvanced = live.scrollTop === (lastDigest ? lastDigest.y : -1) && live.scrollLeft === (lastDigest ? lastDigest.x : -1);
      if (sameContent && notAdvanced) {
        sameCount += 1;
        if (sameCount >= 2) {
          incomplete = incomplete || { reason: "该区域无法继续推进（同一画面重复）", at: { x: live.scrollLeft, y: live.scrollTop } };
          break;
        }
      } else sameCount = 0;
      lastDigest = { signature: digest.signature, x: live.scrollLeft, y: live.scrollTop };
    }
  }

  const contentWidth = info.scrollWidth;
  const contentHeight = info.scrollHeight;
  const coveredY = new Set(frames.map((f) => f.scrollTop));
  const coveredX = new Set(frames.map((f) => f.scrollLeft));
  const coveredHeight = frames.length
    ? Math.max(...frames.map((f) => f.scrollTop + f.cssHeight))
    : 0;
  const coveredWidth = frames.length
    ? Math.max(...frames.map((f) => f.scrollLeft + f.cssWidth))
    : 0;

  if (!incomplete && (coveredHeight < contentHeight - 2 || coveredWidth < contentWidth - 2)) {
    incomplete = {
      reason: "区域未完全覆盖（横向或纵向）",
      covered: { w: coveredWidth, h: coveredHeight },
      content: { w: contentWidth, h: contentHeight },
    };
  }

  return {
    index,
    frames,
    cssWidth: coveredWidth,
    cssHeight: coveredHeight,
    contentWidth,
    contentHeight,
    scrollWidth: contentWidth,
    scrollHeight: contentHeight,
    rect: info.rect,
    viewportRect: info.viewportRect,
    steps: steps - 1,
    xTargets: xTargets.length,
    yTargets: yTargets.length,
    incomplete,
  };
}

/**
 * 主入口：建立二维模型 → 采集主区域（含基准与固定元素补画）。
 */
export async function captureScroll2D(tabId, probe, ctx) {
  const { diag } = ctx;
  const tab = await chrome.tabs.get(tabId);
  const ok = await ensureForeground(tabId, tab.windowId);
  if (!ok) throw new Error("页面在后台或已最小化，浏览器停止绘制；请保持标签页在前台后重试");

  // 记录并复位滚动
  /* 快照所有区域与文档的滚动位置，并归零；结束时（成功/失败/取消）原样还原 */
  const origin = await runInPage(tabId, snapshotScrolls2D).catch(() => null);
  ctx.rememberScroll(origin);
  ctx.markPrepared(async () => {
    await runInPage(tabId, restoreScrolls2D, [origin]).catch(() => {});
    await runInPage(tabId, cleanup2D).catch(() => {});
  });

  await runInPage(tabId, prepare2D);

  // 基准帧：完整视口（含固定元素与静态侧栏），作为合成底图
  const viewport = await runInPage(tabId, () => ({
    w: window.innerWidth,
    h: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
  }));
  const state = { viewportWidth: viewport.w, lastCapture: 0 };

  /* 选择区域（评分）——先选，因为动态识别 chrome 需要主区域的滚动对象 */
  const scored = probe.regions.map((r, i) => {
    const areaRatio = (r.visibleX * r.visibleY) / (viewport.w * viewport.h);
    const overflowRatio = Math.min(
      1,
      Math.max(r.overflowY / Math.max(1, viewport.h), r.overflowX / Math.max(1, viewport.w)),
    );
    return { index: i, region: r, score: areaRatio * 1.5 + overflowRatio * 1.2 + Math.min(1, (r.ink || 0) / 20) * 0.6, areaRatio, overflowRatio };
  });
  scored.sort((a, b) => b.score - a.score);
  const selected = scored
    .filter((s2) => s2.overflowRatio >= 0.05 && s2.areaRatio >= 0.05)
    .slice(0, 4)
    .map((s2) => s2.index);
  const mainIndex = selected[0];

  if (diag) {
    diag.regionScoring = scored.map((s2) => ({
      index: s2.index,
      score: Number(s2.score.toFixed(3)),
      areaRatio: Number(s2.areaRatio.toFixed(3)),
      overflowRatio: Number(s2.overflowRatio.toFixed(3)),
      selected: selected.includes(s2.index),
    }));
  }

  /* ① 带 chrome 的基准图：作为「补画一次」的素材来源（不直接进画布） */
  await runInPage(tabId, showPill, ["采集页面基准…"]);
  await runInPage(tabId, setPillVisible, [false]);
  const baseWithChrome = await captureFrame(tabId, tab.windowId, { x: 0, y: 0, width: viewport.w, height: viewport.h }, diag, state);
  await runInPage(tabId, setPillVisible, [true]);

  /* ② 动态识别 chrome（滚动前后 viewport rect 不变者），并隐藏 */
  let chromeInfo = null;
  let chromeError = null;
  try {
    chromeInfo = await runInPage(tabId, detectChrome, [{ index: mainIndex }]);
  } catch (error) {
    chromeError = String((error && error.message) || error);
    noteDegradation(diag, "固定区域动态识别失败（将退回不做 chrome 去重）", { error: chromeError });
  }
  const hidden = await runInPage(tabId, hideChrome);
  if (diag) {
    diag.chromeDetection = chromeInfo
      ? { scrolled: chromeInfo.scrolled, count: chromeInfo.chrome.length, top: chromeInfo.top, bottom: chromeInfo.bottom, hidden }
      : { error: chromeError || "detectChrome 返回空", hidden };
  }

  /* ③ 干净的基准图（chrome 已隐藏）：作为画布底层，避免输入框残留在首屏 */
  const base = await captureFrame(tabId, tab.windowId, { x: 0, y: 0, width: viewport.w, height: viewport.h }, diag, state);

  const bitmapScale = base.bitmapScale;
  if (diag) {
    diag.probe2D = {
      regions: probe.regions.length,
      regionRects: probe.regions.map((r) => r.rect),
      fixed: probe.fixed,

    };
  }
  if (diag) {
    diag.coordinateSystem = {
      note: "2D 滚动：captureVisibleTab 全屏位图 → 按实测 bitmapScale 裁切 → 按真实 scrollLeft/Top 映射",
      viewport,
      bitmapScale,
      predictedBitmapScale: bitmapScale,
    };
  }

  const results = [];
  for (const index of selected) {
    results.push(await captureRegion2D(tabId, tab.windowId, probe, index, state, diag));
  }

  // 恢复固定元素（补画需要基准图）
  await runInPage(tabId, showFixed2D);

  const regionFrames = [];
  for (const result of results) {
    for (const f of result.frames) {
      regionFrames.push({
        id: `r${result.index}-${f.id}`,
        cssX: f.cssX,
        cssY: f.cssY,
        cssWidth: f.cssWidth,
        cssHeight: f.cssHeight,
        bitmapWidth: f.bitmapWidth,
        bitmapHeight: f.bitmapHeight,
        dataUrl: f.dataUrl,
        pixelScale: f.bitmapScale || bitmapScale,
        layer: 1,
        regionId: `r${result.index}`,
      });
    }
  }

  const frames = [
    {
      id: "base",
      cssX: 0,
      cssY: 0,
      cssWidth: viewport.w,
      cssHeight: viewport.h,
      bitmapWidth: base.bitmapWidth,
      bitmapHeight: base.bitmapHeight,
      dataUrl: base.dataUrl,
      pixelScale: bitmapScale,
      layer: 0,
    },
    ...regionFrames,
  ];

  /* 固定元素补画：顶部与底部分别一次（从基准图取） */
  /* ── 合成布局 ──
   * 正文高度 = 各区域展开后的下沿；
   * 底部 chrome（输入框等）**独立预留**高度，放在正文之后，不覆盖最后一段正文。 */
  const bodyBottom = Math.max(
    viewport.h,
    ...results.map((r) => (r.rect ? r.rect.top + r.cssHeight : 0)),
  );
  const dynTop = chromeInfo && chromeInfo.top ? chromeInfo.top : null;
  const dynBottom = chromeInfo && chromeInfo.bottom ? chromeInfo.bottom : null;
  const bottomChromeH = dynBottom ? Math.round(dynBottom.rect.height) : 0;
  const topChromeH = dynTop ? Math.round(dynTop.rect.height) : 0;

  const cssHeight = bodyBottom + bottomChromeH;
  const cssWidth = Math.max(
    viewport.w,
    ...results.map((r) => (r.rect ? r.rect.left + r.cssWidth : 0)),
  );

  /* 顶部 chrome：只在画布顶部画一次（从「带 chrome 的基准图」取） */
  if (dynTop) {
    frames.push({
      id: "chrome-top",
      cssX: dynTop.rect.left,
      cssY: Math.max(0, dynTop.rect.top),
      cssWidth: dynTop.rect.width,
      cssHeight: dynTop.rect.height,
      bitmapWidth: baseWithChrome.bitmapWidth,
      bitmapHeight: baseWithChrome.bitmapHeight,
      dataUrl: baseWithChrome.dataUrl,
      pixelScale: bitmapScale,
      layer: 2,
      sourceCss: { width: viewport.w, height: viewport.h },
      extractCss: {
        x: dynTop.rect.left,
        y: dynTop.rect.top,
        width: dynTop.rect.width,
        height: dynTop.rect.height,
      },
    });
  }

  /* 底部 chrome：只画一次，位于**完整正文之后**（独立预留空间，不覆盖最后一段正文） */
  if (dynBottom) {
    frames.push({
      id: "chrome-bottom",
      cssX: dynBottom.rect.left,
      cssY: cssHeight - bottomChromeH,
      cssWidth: dynBottom.rect.width,
      cssHeight: bottomChromeH,
      bitmapWidth: baseWithChrome.bitmapWidth,
      bitmapHeight: baseWithChrome.bitmapHeight,
      dataUrl: baseWithChrome.dataUrl,
      pixelScale: bitmapScale,
      layer: 2,
      sourceCss: { width: viewport.w, height: viewport.h },
      extractCss: {
        x: dynBottom.rect.left,
        y: dynBottom.rect.top,
        width: dynBottom.rect.width,
        height: dynBottom.rect.height,
      },
    });
  }

  const { outScale, downsampled, boundedBy } = resolveOutputScale({
    cssWidth,
    cssHeight,
    nativePixelScale: bitmapScale,
  });
  if (downsampled) noteDegradation(diag, `容量降级（${boundedBy}）`, { from: bitmapScale, to: outScale });

  if (diag) {
    markTiming(diag, "capture2D", Date.now());
    diag.regions = results;
    diag.fixedPlan = {
      source: "dynamic-chrome-detection",
      top: dynTop,
      bottom: dynBottom,
      reservedBottomCss: bottomChromeH,
      bodyBottomCss: bodyBottom,
      finalCssHeight: cssHeight,
    };
  }

  const incomplete = results.find((r) => r.incomplete) || null;

  return {
    frames,
    cssWidth,
    cssHeight,
    pixelScale: bitmapScale,
    outScale,
    regions: results,
    fixed: { top: dynTop, bottom: dynBottom },
    incomplete: incomplete ? incomplete.incomplete : null,
    horizontalPasses: Math.max(1, ...results.map((r) => r.xTargets || 1)),
    verticalPasses: Math.max(1, ...results.map((r) => r.yTargets || 1)),
  };
}
