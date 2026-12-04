/**
 * layout-probe.js — 页面结构与滚动容器探测
 *
 * 铁律（P0-04）：本模块**只读**，绝不修改页面的 position / height / overflow。
 * 只允许写入一个用途明确的标记属性（data-fps-pill 等 UI 元素），且必须可还原。
 *
 * 注入函数必须自包含：不能被 chrome.scripting.executeScript 序列化后依赖模块作用域。
 */

/* ─────────────────────────── 注入到页面执行的函数 ─────────────────────────── */

/** 探测页面结构与「主滚动容器」。只读。 */
export function probePage() {
  const de = document.documentElement;
  const body = document.body || {};
  const vw = window.innerWidth;
  const vh = window.innerHeight;

  const docScrollH = Math.max(de.scrollHeight, body.scrollHeight || 0);
  const docScrollW = Math.max(de.scrollWidth, body.scrollWidth || 0);
  const docScrollable = docScrollH - de.clientHeight > 40;

  /** 候选滚动容器：可滚动、内容高于自身、可见面积占视口一定比例 */
  const candidates = [];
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
    const userScrollable = /(auto|scroll|overlay)/.test(cs.overflowY);
    const clipped = cs.overflowY === "hidden";
    if (!userScrollable && !clipped) continue;
    const delta = node.scrollHeight - node.clientHeight;
    if (delta < 40) continue;
    // overflow:hidden 也能用脚本 scrollTop/scrollLeft 滚动（app shell、聊天区常见），
    // 所以同样算作「可滚容器」，只是引擎会用程序化滚动而不是用户滚动。
    const scrollableY = userScrollable || (clipped && delta >= 40);
    const rect = node.getBoundingClientRect();
    const visibleW = Math.max(0, Math.min(rect.right, vw) - Math.max(rect.left, 0));
    const visibleH = Math.max(0, Math.min(rect.bottom, vh) - Math.max(rect.top, 0));
    const visibleArea = visibleW * visibleH;
    if (visibleArea < vw * vh * 0.15) continue; // 侧边小面板不当作主内容
    candidates.push({
      node,
      scrollable: scrollableY,
      delta,
      visibleArea,
      rect: {
        top: rect.top + window.scrollY,
        left: rect.left + window.scrollX,
        width: rect.width,
        height: rect.height,
      },
      clientHeight: node.clientHeight,
      scrollHeight: node.scrollHeight,
      scrollWidth: node.scrollWidth,
    });
  }

  // 主滚动容器：可见面积最大、且内容确实更长；同类里取可见面积最大而不是 delta 最大
  candidates.sort((a, b) => b.visibleArea - a.visibleArea);
  const primary = candidates.find((c) => c.scrollable) || candidates[0] || null;

  // 记住引用，后续滚动用它（不写 DOM 标记，避免污染页面）
  window.__fpsProbe = {
    primary: primary ? primary.node : null,
    candidates: candidates.map((c) => c.node),
  };

  const describe = (c) =>
    c
      ? {
          scrollable: c.scrollable,
          delta: c.delta,
          rect: c.rect,
          clientHeight: c.clientHeight,
          scrollHeight: c.scrollHeight,
          scrollWidth: c.scrollWidth,
        }
      : null;

  return {
    vw,
    vh,
    dpr: window.devicePixelRatio || 1,
    zoom: window.outerWidth ? window.outerWidth / window.innerWidth : 1,
    document: {
      scrollHeight: docScrollH,
      scrollWidth: docScrollW,
      clientWidth: de.clientWidth,
      clientHeight: de.clientHeight,
      scrollable: docScrollable,
      scrollTop: window.scrollY,
      scrollLeft: window.scrollX,
      title: document.title,
    },
    primary: describe(primary),
    candidateCount: candidates.length,
  };
}

/** 真实滚动主容器到目标位置，返回实际位置（只读 + 滚动，不改样式） */
export function scrollPrimary(targetY) {
  const state = window.__fpsProbe;
  const el = state && state.primary ? state.primary : null;
  if (el) {
    el.scrollTop = targetY;
    return { actual: el.scrollTop, max: el.scrollHeight - el.clientHeight, kind: "element" };
  }
  window.scrollTo(0, targetY);
  return {
    actual: window.scrollY,
    max: document.documentElement.scrollHeight - window.innerHeight,
    kind: "document",
  };
}

/** 等待渲染稳定：两帧 rAF（后台标签不触发 rAF，用超时兜底）+ 一次微任务 */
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

/** 取当前可见区域的「内容指纹」，用于判断这一屏是否真的有新内容 */
export function frameFingerprint() {
  const state = window.__fpsProbe;
  const el = state && state.primary ? state.primary : null;
  const rect = el
    ? el.getBoundingClientRect()
    : { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight };

  // 不截图，用 DOM 统计做轻量指纹：可见区域内带文本/媒体的元素数量 + 文本长度
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  let items = 0;
  let chars = 0;
  let scanned = 0;
  for (const node of document.querySelectorAll("body *")) {
    if (scanned++ > 6000) break;
    const r = node.getBoundingClientRect();
    if (r.bottom < Math.max(0, rect.top) || r.top > Math.min(vh, rect.top + rect.height)) continue;
    if (r.right < 0 || r.left > vw) continue;
    if (r.width < 2 || r.height < 2) continue;
    const isLeaf = node.childElementCount === 0;
    if (isLeaf && (node.textContent || "").trim().length > 0) {
      items += 1;
      chars += node.textContent.trim().length;
    } else if (["IMG", "CANVAS", "VIDEO", "SVG"].includes(node.tagName)) {
      items += 1;
    }
  }
  return { items, chars, scrollTop: el ? el.scrollTop : window.scrollY };
}

/** 当前主容器的实际滚动位置与上限 */
export function readScroll() {
  const state = window.__fpsProbe;
  const el = state && state.primary ? state.primary : null;
  if (el) {
    return {
      scrollTop: el.scrollTop,
      scrollLeft: el.scrollLeft,
      max: Math.max(0, el.scrollHeight - el.clientHeight),
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      scrollWidth: el.scrollWidth,
      kind: "element",
      rect: (() => {
        const r = el.getBoundingClientRect();
        return { top: r.top, left: r.left, width: r.width, height: r.height };
      })(),
    };
  }
  return {
    scrollTop: window.scrollY,
    scrollLeft: window.scrollX,
    max: Math.max(0, document.documentElement.scrollHeight - window.innerHeight),
    clientHeight: window.innerHeight,
    scrollHeight: document.documentElement.scrollHeight,
    kind: "document",
    rect: { top: 0, left: 0, width: window.innerWidth, height: window.innerHeight },
  };
}

/** 还原滚动位置（成功 / 失败 / 取消都必须调用） */
export function restoreScroll(positions) {
  const state = window.__fpsProbe;
  const el = state && state.primary ? state.primary : null;
  if (el && positions && typeof positions.element === "number") el.scrollTop = positions.element;
  if (positions && typeof positions.document === "number") window.scrollTo(0, positions.document);
  return true;
}

/** 页内进度提示（截图期间弹窗已关闭，用户只能看到页面） */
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

export function removePill() {
  document.querySelectorAll("[data-fps-pill]").forEach((n) => n.remove());
  return true;
}

/**
 * 为「文档滚动」策略做的准备：只做**可逆**的最小改动。
 * - 隐藏滚动条（截图里不该出现滚动条）
 * - 关闭平滑滚动
 * - 可选：隐藏 fixed/sticky 浮层（app shell 永不隐藏）
 * 不改任何祖先的 height / overflow / position。
 */
export function prepareDocument(options) {
  const state = {
    prevBehavior: document.documentElement.style.scrollBehavior,
    scrollX: window.scrollX,
    scrollY: window.scrollY,
    hidden: [],
  };

  const style = document.createElement("style");
  style.setAttribute("data-fps-style", "base");
  style.textContent =
    "html,body{scrollbar-width:none !important}" +
    "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}" +
    "*,*::before,*::after{animation-play-state:paused !important;transition:none !important}";
  document.documentElement.appendChild(style);
  document.documentElement.style.scrollBehavior = "auto";

  if (options && options.hideFixed !== false) {
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    for (const el of document.querySelectorAll("body *")) {
      if (state.hidden.length >= 200) break;
      const cs = getComputedStyle(el);
      if (cs.position !== "fixed" && cs.position !== "sticky") continue;
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      // app shell（占满视口）不是浮层，绝不隐藏
      const bigArea = Math.min(r.width, vw) * Math.min(r.height, vh) >= vw * vh * 0.5;
      if (bigArea) continue;
      el.setAttribute("data-fps-hidden", "1");
      state.hidden.push(el);
    }
    if (state.hidden.length) {
      const hide = document.createElement("style");
      hide.setAttribute("data-fps-style", "hide");
      hide.textContent = "[data-fps-hidden]{opacity:0 !important;pointer-events:none !important}";
      document.documentElement.appendChild(hide);
    }
  }

  window.__fpsDocState = state;
  return { hidden: state.hidden.length, scrollX: state.scrollX, scrollY: state.scrollY };
}

/** 还原 prepareDocument 所做的全部改动 */
export function restoreDocument() {
  const state = window.__fpsDocState;
  document.querySelectorAll("[data-fps-style]").forEach((n) => n.remove());
  document.querySelectorAll("[data-fps-hidden]").forEach((n) => n.removeAttribute("data-fps-hidden"));
  if (state) {
    document.documentElement.style.scrollBehavior = state.prevBehavior || "";
    window.scrollTo(state.scrollX || 0, state.scrollY || 0);
  }
  window.__fpsDocState = null;
  document.querySelectorAll("[data-fps-pill]").forEach((n) => n.remove());
  return true;
}

/**
 * 让懒加载内容进入加载状态并等待完成（只在文档滚动策略里用）。
 * 不改布局，只把 loading="lazy" 变 eager + 滚动一遍触发 IntersectionObserver。
 */
export function warmLazyContent(budgetMs) {
  const frame = () =>
    new Promise((resolve) => {
      requestAnimationFrame(() => resolve());
      setTimeout(resolve, 60);
    });

  const markEager = () => {
    let n = 0;
    for (const img of document.images) {
      if (img.complete) continue;
      if (!img.getAttribute("src") && !img.getAttribute("srcset")) continue;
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
    const marked = markEager();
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
    return { marked, remaining: pending().length, scrollSteps: steps };
  })();
}
