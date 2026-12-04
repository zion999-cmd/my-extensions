/**
 * layout-probe.js — 页面区域模型（v3.0.1）
 *
 * 模型：
 *   PageViewport  视口与文档尺寸（CSS px）
 *   ScrollRegion  可滚动/被裁剪的内容区域（可以有多个，左右分栏各自一个）
 *   FixedRegion   固定元素（fixed/sticky），顶部/底部各只应出现一次
 *   StaticRegion  其余静态布局（侧栏、外框），只出现一次
 *
 * 铁律：
 *   - 探测只读。
 *   - 采集期间的隐藏/滚动都必须可逆，并在 finally 里恢复。
 *   - 固定元素识别不能只看 position，还要验证「滚动后 viewport rect 是否变化」。
 */

/* ══════════════════════════ 注入函数（必须自包含） ══════════════════════════ */

/** 探测页面区域模型（只读） */
export function probeRegions() {
  const de = document.documentElement;
  const body = document.body || {};
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const docH = Math.max(de.scrollHeight, body.scrollHeight || 0);
  const docW = Math.max(de.scrollWidth, body.scrollWidth || 0);
  const documentScrollable = docH - de.clientHeight > 40;

  /* ── 1. 滚动区域候选 ── */
  const regions = [];
  let scanned = 0;
  for (const node of document.querySelectorAll("body *")) {
    if (scanned++ > 6000) break;
    if (node === body) continue;
    let cs;
    try {
      cs = getComputedStyle(node);
    } catch {
      continue;
    }
    const canScroll = /(auto|scroll|overlay)/.test(cs.overflowY);
    const clipped = cs.overflowY === "hidden";
    if (!canScroll && !clipped) continue;

    const deltaY = node.scrollHeight - node.clientHeight;
    const deltaX = node.scrollWidth - node.clientWidth;
    if (deltaY < 40 && deltaX < 40) continue;

    const rect = node.getBoundingClientRect();
    const visW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const visH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    if (visW * visH < vw * vh * 0.08) continue; // 侧边小面板不算

    // 是否被另一个候选容器包含（嵌套时取外层，避免重复采集）
    regions.push({
      node,
      rect: {
        left: rect.left + window.scrollX,
        top: rect.top + window.scrollY,
        width: rect.width,
        height: rect.height,
        // right/bottom 必须显式给出：嵌套去重要比较它们（曾经缺失 → 去重恒失效）
        right: rect.right + window.scrollX,
        bottom: rect.bottom + window.scrollY,
      },
      clientWidth: node.clientWidth,
      clientHeight: node.clientHeight,
      scrollWidth: node.scrollWidth,
      scrollHeight: node.scrollHeight,
      userScrollable: canScroll,
      visibleArea: visW * visH,
    });
  }

  // 去掉被其它候选包含的（外层优先）
  const filtered = regions.filter(
    (r, i) =>
      !regions.some(
        (o, j) =>
          j !== i &&
          o.visibleArea > r.visibleArea &&
          o.rect.left <= r.rect.left + 1 &&
          o.rect.top <= r.rect.top + 1 &&
          o.rect.right >= r.rect.right - 1 &&
          o.rect.bottom >= r.rect.bottom - 1,
      ),
  );

  filtered.sort((a, b) => b.visibleArea - a.visibleArea);

  /* ── 2. 固定元素候选（position fixed/sticky，且不占满视口） ── */
  const fixedCandidates = [];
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
    if (r.width < 4 || r.height < 4) continue;
    const bigArea = Math.min(r.width, vw) * Math.min(r.height, vh) >= vw * vh * 0.5;
    if (bigArea) continue; // app shell 不是浮层
    fixedCandidates.push({ node: el, rect: { left: r.left, top: r.top, width: r.width, height: r.height } });
  }

  window.__fpsRegions = {
    regions: filtered.map((r) => r.node),
    fixed: fixedCandidates.map((f) => f.node),
  };

  const rectOf = (node) => {
    const r = node.getBoundingClientRect();
    return {
      left: r.left + window.scrollX,
      top: r.top + window.scrollY,
      width: r.width,
      height: r.height,
      right: r.right + window.scrollX,
      bottom: r.bottom + window.scrollY,
    };
  };

  return {
    vw,
    vh,
    dpr: window.devicePixelRatio || 1,
    document: {
      width: docW,
      height: docH,
      clientWidth: de.clientWidth,
      clientHeight: de.clientHeight,
      scrollable: documentScrollable,
      scrollTop: window.scrollY,
      scrollLeft: window.scrollX,
      title: document.title,
    },
    regions: filtered.map((r) => ({
      rect: r.rect,
      clientWidth: r.clientWidth,
      clientHeight: r.clientHeight,
      scrollWidth: r.scrollWidth,
      scrollHeight: r.scrollHeight,
      userScrollable: r.userScrollable,
      visibleArea: r.visibleArea,
    })),
    fixed: fixedCandidates.map((f) => ({
      rect: rectOf(f.node),
      position: getComputedStyle(f.node).position,
      tag: f.node.tagName,
    })),
  };
}

/** 验证固定元素：滚动主区域后，viewport rect 是否变化 */
export function verifyFixedBehavior(primaryIndex) {
  const state = window.__fpsRegions;
  if (!state) return { ok: false, reason: "未探测" };
  const el = state.regions[primaryIndex] || state.regions[0] || null;

  const rects = () =>
    state.fixed.map((node) => {
      const r = node.getBoundingClientRect();
      return [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)];
    });

  const before = rects();
  const prev = el ? el.scrollTop : window.scrollY;
  if (el) el.scrollTop = Math.min(prev + 120, el.scrollHeight);
  else window.scrollTo(0, window.scrollY + 120);
  const after = rects();
  if (el) el.scrollTop = prev;
  else window.scrollTo(0, window.scrollY - 120);

  const unchanged = before.map(
    (b, i) => b[0] === after[i][0] && b[1] === after[i][1] && b[2] === after[i][2] && b[3] === after[i][3],
  );
  return { ok: true, unchanged, before, after };
}

/** 记录并设置所有滚动区域的初始位置 */
export function resetScrolls() {
  const state = window.__fpsRegions || { regions: [], fixed: [] };
  const positions = [];
  for (const node of state.regions) {
    positions.push({ top: node.scrollTop, left: node.scrollLeft });
    node.scrollTop = 0;
    node.scrollLeft = 0;
  }
  const docScroll = { top: window.scrollY, left: window.scrollX };
  window.scrollTo(0, 0);
  window.__fpsScrollOrigin = { regions: positions, document: docScroll };
  return {
    regions: positions.map((p) => ({ top: p.top, left: p.left })),
    document: docScroll,
  };
}

/**
 * 准备采集：隐藏滚动条、暂停动画；可选隐藏固定元素（**采集帧期间**）。
 * app shell / 主内容容器永不隐藏。
 */
export function prepareCapture(options) {
  const opts = options || {};
  if (!document.querySelector("[data-fps-style='base']")) {
    const style = document.createElement("style");
    style.setAttribute("data-fps-style", "base");
    style.textContent =
      "html,body{scrollbar-width:none !important}" +
      "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}" +
      "*,*::before,*::after{animation-play-state:paused !important;transition:none !important}";
    document.documentElement.appendChild(style);
  }

  const state = window.__fpsRegions || { regions: [], fixed: [] };
  if (opts.hideFixed !== false) {
    for (const node of state.fixed) node.setAttribute("data-fps-fixed-hidden", "1");
    if (!document.querySelector("[data-fps-style='hide']")) {
      const hide = document.createElement("style");
      hide.setAttribute("data-fps-style", "hide");
      // 用 opacity 而不是 display：保持布局不变，避免内容位移
      hide.textContent = "[data-fps-fixed-hidden]{opacity:0 !important;pointer-events:none !important}";
      document.documentElement.appendChild(hide);
    }
  }

  return {
    hiddenFixed: opts.hideFixed !== false ? state.fixed.length : 0,
    regionCount: state.regions.length,
  };
}

/** 显示固定元素（用于补拍它们出现的唯一一次） */
export function showFixedElements() {
  document.querySelectorAll("[data-fps-fixed-hidden]").forEach((n) => n.removeAttribute("data-fps-fixed-hidden"));
  const hide = document.querySelector("[data-fps-style='hide']");
  if (hide) hide.remove();
  return true;
}

/** 隐藏固定元素（采集滚动帧期间） */
export function hideFixedElements() {
  const state = window.__fpsRegions || { fixed: [] };
  for (const node of state.fixed) node.setAttribute("data-fps-fixed-hidden", "1");
  if (!document.querySelector("[data-fps-style='hide']")) {
    const hide = document.createElement("style");
    hide.setAttribute("data-fps-style", "hide");
    hide.textContent = "[data-fps-fixed-hidden]{opacity:0 !important;pointer-events:none !important}";
    document.documentElement.appendChild(hide);
  }
  return state.fixed.length;
}

/** 完整还原：滚动位置、注入样式、标记、气泡、懒加载属性 */
export function restoreAll() {
  const origin = window.__fpsScrollOrigin;
  const state = window.__fpsRegions || { regions: [], fixed: [] };

  document.querySelectorAll("[data-fps-style]").forEach((n) => n.remove());
  document.querySelectorAll("[data-fps-fixed-hidden]").forEach((n) => n.removeAttribute("data-fps-fixed-hidden"));
  document.querySelectorAll("[data-fps-pill]").forEach((n) => n.remove());

  // 还原懒加载属性（warmLazyContent 会改 loading="lazy" → eager）
  if (Array.isArray(window.__fpsLazyRestore)) {
    for (const { node, loading } of window.__fpsLazyRestore) {
      try {
        if (loading) node.setAttribute("loading", loading);
        else node.removeAttribute("loading");
      } catch {
        /* ignore */
      }
    }
  }
  window.__fpsLazyRestore = null;

  if (origin) {
    state.regions.forEach((node, i) => {
      const pos = origin.regions[i];
      if (pos) {
        node.scrollTop = pos.top;
        node.scrollLeft = pos.left;
      }
    });
    window.scrollTo(origin.document.left || 0, origin.document.top || 0);
  }
  window.__fpsScrollOrigin = null;
  window.__fpsRegions = null;
  return true;
}

/** 滚动第 index 个区域到 (top,left)，返回实际值 */
export function scrollRegion(payload) {
  const { index, top, left } = payload;
  const state = window.__fpsRegions;
  const node = state && state.regions[index];
  if (node) {
    if (typeof top === "number") node.scrollTop = top;
    if (typeof left === "number") node.scrollLeft = left;
    return {
      kind: "element",
      scrollTop: node.scrollTop,
      scrollLeft: node.scrollLeft,
      maxTop: Math.max(0, node.scrollHeight - node.clientHeight),
      maxLeft: Math.max(0, node.scrollWidth - node.clientWidth),
      clientHeight: node.clientHeight,
      clientWidth: node.clientWidth,
      scrollHeight: node.scrollHeight,
      scrollWidth: node.scrollWidth,
    };
  }
  // 文档滚动
  if (typeof top === "number") window.scrollTo(window.scrollX, top);
  if (typeof left === "number") window.scrollTo(left, window.scrollY);
  return {
    kind: "document",
    scrollTop: window.scrollY,
    scrollLeft: window.scrollX,
    maxTop: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
    maxLeft: Math.max(0, document.documentElement.scrollWidth - window.innerWidth),
    clientHeight: window.innerHeight,
    clientWidth: window.innerWidth,
    scrollHeight: document.documentElement.scrollHeight,
    scrollWidth: document.documentElement.scrollWidth,
  };
}

/** 读取第 index 个区域的矩形与滚动状态 */
export function readRegion(index) {
  const state = window.__fpsRegions;
  const node = state && state.regions[index];
  if (node) {
    const r = node.getBoundingClientRect();
    return {
      kind: "element",
      rect: {
        left: r.left + window.scrollX,
        top: r.top + window.scrollY,
        width: r.width,
        height: r.height,
        right: r.right + window.scrollX,
        bottom: r.bottom + window.scrollY,
      },
      viewportRect: { left: r.left, top: r.top, width: r.width, height: r.height },
      scrollTop: node.scrollTop,
      scrollLeft: node.scrollLeft,
      maxTop: Math.max(0, node.scrollHeight - node.clientHeight),
      maxLeft: Math.max(0, node.scrollWidth - node.clientWidth),
      clientHeight: node.clientHeight,
      clientWidth: node.clientWidth,
      scrollHeight: node.scrollHeight,
      scrollWidth: node.scrollWidth,
    };
  }
  const de = document.documentElement;
  return {
    kind: "document",
    rect: { left: 0, top: 0, width: window.innerWidth, height: de.scrollHeight, right: window.innerWidth, bottom: de.scrollHeight },
    viewportRect: { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight },
    scrollTop: window.scrollY,
    scrollLeft: window.scrollX,
    maxTop: Math.max(0, de.scrollHeight - window.innerHeight),
    maxLeft: Math.max(0, de.scrollWidth - window.innerWidth),
    clientHeight: window.innerHeight,
    clientWidth: window.innerWidth,
    scrollHeight: de.scrollHeight,
    scrollWidth: de.scrollWidth,
  };
}

/** 等待渲染稳定（后台标签不触发 rAF，用超时兜底） */
export function waitStable(budgetMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(true);
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, budgetMs || 120);
  });
}

/**
 * 可见区域内容摘要：元素身份（tag+class+文本前 40 字）与相对位置。
 * 不只用 items/chars —— 数量相同不代表内容相同。
 */
export function contentDigest(index) {
  const state = window.__fpsRegions;
  const node = state && state.regions[index];
  const r = node ? node.getBoundingClientRect() : { top: 0, left: 0, width: innerWidth, height: innerHeight };
  const vh = window.innerHeight;
  const parts = [];
  let scanned = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (scanned++ > 2500) break;
    const rect = el.getBoundingClientRect();
    if (rect.bottom < Math.max(0, r.top) || rect.top > Math.min(vh, r.top + r.height)) continue;
    if (rect.right < Math.max(0, r.left) || rect.left > Math.min(innerWidth, r.left + r.width)) continue;
    if (rect.width < 4 || rect.height < 4) continue;
    const label = el.childElementCount === 0 ? (el.textContent || "").trim().slice(0, 40) : "";
    parts.push(`${el.tagName}.${(el.className || "").toString().slice(0, 20)}|${label}|${Math.round(rect.left)},${Math.round(rect.top)}`);
    if (parts.length >= 120) break;
  }
  parts.sort();
  return { count: parts.length, signature: parts.join(";") };
}

/** 页内进度气泡 */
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

/** 让懒加载图片进入加载并等待（记录原 loading 属性以便还原） */
export function warmLazyContent(budgetMs) {
  const frame = () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
      setTimeout(resolve, 60);
    });

  const restoreList = (window.__fpsLazyRestore = window.__fpsLazyRestore || []);
  const markEager = () => {
    let n = 0;
    for (const img of document.images) {
      if (img.complete) continue;
      if (!img.getAttribute("src") && !img.getAttribute("srcset")) continue;
      if (!img.dataset.fpsLazyMarked) {
        restoreList.push({ node: img, loading: img.getAttribute("loading") });
        img.dataset.fpsLazyMarked = "1";
      }
      img.loading = "eager";
      n += 1;
    }
    return n;
  };

  const pending = () =>
    Array.from(document.images).filter((img) => {
      if (img.complete) return false;
      return Boolean(img.currentSrc || img.src || img.getAttribute("srcset"));
    });

  return (async () => {
    markEager();
    const total = Math.max(
      document.documentElement.scrollHeight,
      document.body ? document.body.scrollHeight : 0,
    );
    const step = Math.max(200, window.innerHeight);
    const steps = Math.min(80, Math.ceil(total / step));
    for (let i = 1; i <= steps; i++) {
      window.scrollTo(0, Math.min(total, i * step));
      await frame();
    }
    window.scrollTo(0, 0);
    await frame();
    markEager();

    const imgs = pending();
    if (imgs.length) {
      await Promise.race([
        Promise.all(
          imgs.map(
            (img) =>
              new Promise((resolve) => {
                img.addEventListener("load", resolve, { once: true });
                img.addEventListener("error", resolve, { once: true });
              }),
          ),
        ),
        new Promise((r) => setTimeout(r, budgetMs || 8000)),
      ]);
    }
    if (document.fonts && document.fonts.ready) {
      await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 800))]);
    }
    // 清理标记属性（loading 本身在 restoreAll 里还原）
    for (const img of document.images) {
      if (img.dataset && img.dataset.fpsLazyMarked) delete img.dataset.fpsLazyMarked;
    }
    return { remaining: pending().length, steps };
  })();
}
