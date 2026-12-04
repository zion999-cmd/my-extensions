/**
 * ChatGPT 输入区结构诊断（只读 / 可逆）
 *
 * 用法：在 ChatGPT 页面打开 DevTools Console，整段粘贴执行。
 * 结果会自动复制到剪贴板，并打印在控制台；把 JSON 贴回来即可。
 *
 * 采集内容（**不包含**聊天正文、输入框文字、Cookie、Token）：
 *   - 主滚动容器及其祖先链
 *   - 底部输入区候选元素及其 6 层祖先：tag / id / class / role / data-testid /
 *     position / overflow / display / z-index / rect
 *   - 滚动前后真实 scrollTop 与输入区 rect，用于判断「是否随滚动移动」
 *   - 逐条模拟 scroll-2d.js 中 detectChrome() 的过滤规则，给出通过/失败原因
 *
 * 诊断过程会滚动页面，结束后恢复原位置。
 */
(() => {
  "use strict";

  const R = Math.round;
  const rectOf = (el) => {
    const r = el.getBoundingClientRect();
    return { x: R(r.left), y: R(r.top), w: R(r.width), h: R(r.height) };
  };
  const clip = (s, n = 80) => String(s || "").slice(0, n);
  const describe = (el) => {
    const cs = getComputedStyle(el);
    return {
      tag: el.tagName,
      id: clip(el.id, 40),
      cls: clip(typeof el.className === "string" ? el.className : "", 80),
      role: el.getAttribute("role"),
      testid: clip(el.getAttribute("data-testid"), 40),
      contenteditable: el.getAttribute("contenteditable"),
      position: cs.position,
      overflow: `${cs.overflowX}/${cs.overflowY}`,
      display: cs.display,
      zIndex: cs.zIndex,
      rect: rectOf(el),
      scroll: {
        clientH: el.clientHeight,
        scrollH: el.scrollHeight,
        clientW: el.clientWidth,
        scrollW: el.scrollWidth,
        scrollTop: R(el.scrollTop),
      },
    };
  };

  /* ── 1. 找主滚动容器：可见面积最大、内容溢出的可滚动元素 ── */
  const vw = innerWidth;
  const vh = innerHeight;
  const scrollables = [];
  for (const el of document.querySelectorAll("body *")) {
    const cs = getComputedStyle(el);
    const canY = /auto|scroll|overlay/.test(cs.overflowY);
    const canX = /auto|scroll|overlay/.test(cs.overflowX);
    if (!canY && !canX) continue;
    const dy = el.scrollHeight - el.clientHeight;
    const dx = el.scrollWidth - el.clientWidth;
    if (dy < 40 && dx < 40) continue;
    const r = el.getBoundingClientRect();
    const vis =
      Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0)) *
      Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    if (vis < vw * vh * 0.05) continue;
    scrollables.push({ el, vis, dy, dx, desc: describe(el) });
  }
  scrollables.sort((a, b) => b.vis - a.vis);
  const main = scrollables[0] || null;

  /* ── 2. 找输入区候选：textarea / contenteditable / role=textbox / 其容器 ── */
  /* 输入类节点（真实元素引用，后续用同一批引用做滚动前后对比） */
  const inputNodes = [
    ...document.querySelectorAll(
      'textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"], input[type="text"], input:not([type])',
    ),
  ];

  const inputs = [];
  const seen = new Set();
  const pushInput = (el, why) => {
    if (!el || seen.has(el)) return;
    seen.add(el);
    inputs.push({ why, ...describe(el) });
  };
  for (const el of document.querySelectorAll('textarea, [contenteditable="true"], [contenteditable=""], [role="textbox"], input[type="text"]')) {
    pushInput(el, "input-node");
  }
  // 「发送」按钮的常见祖先（输入区外壳）
  for (const el of document.querySelectorAll('button[data-testid], [aria-label], button[type="submit"]')) {
    const label = (el.getAttribute("aria-label") || el.getAttribute("data-testid") || "").toLowerCase();
    if (!/send|发送|submit/.test(label)) continue;
    let p = el.parentElement;
    for (let i = 0; i < 4 && p; i++, p = p.parentElement) pushInput(p, `send-button-ancestor-${i}`);
  }

  /* 补充候选：视口底部 40% 内、宽度 ≥ 25% 视口的元素（覆盖非 textarea 的自绘输入区）
   * 这里不做取舍，全部纳入，滚动后按「是否移动」筛出 chrome 候选。 */
  const extraCandidates = [];
  for (const el of document.querySelectorAll("body *")) {
    if (extraCandidates.length >= 200) break;
    if (el === document.body || el === document.documentElement) continue;
    const r = el.getBoundingClientRect();
    if (r.width < vw * 0.25 || r.height < 24) continue;
    if (r.top < vh * 0.6) continue;
    if (seen.has(el)) continue;
    extraCandidates.push(el);
  }

  /* ── 3. 滚动一次，比较 rect（判断是否随滚动移动） ── */
  const scroller = main ? main.el : document.scrollingElement;
  const prev = scroller.scrollTop;
  const delta = 160;

  const allCandidates = [...inputNodes, ...extraCandidates];
  const rectsBefore = allCandidates.map((el) => rectOf(el));
  scroller.scrollTop = Math.min(prev + delta, scroller.scrollHeight);
  const scrolledActual = R(scroller.scrollTop) - R(prev);
  const rectsAfter = allCandidates.map((el) => rectOf(el));
  scroller.scrollTop = prev;

  const dynamics = allCandidates.map((el, i) => {
    const b = rectsBefore[i];
    const a = rectsAfter[i];
    const stable = Math.abs(a.y - b.y) < 2 && Math.abs(a.x - b.x) < 2;
    return {
      kind: inputNodes.includes(el) ? "input-like" : "bottom-area",
      tag: el.tagName,
      id: clip(el.id, 40),
      cls: clip(typeof el.className === "string" ? el.className : "", 80),
      testid: clip(el.getAttribute("data-testid"), 40),
      role: el.getAttribute("role"),
      position: getComputedStyle(el).position,
      rectBefore: b,
      rectAfter: a,
      movedBy: { x: a.x - b.x, y: a.y - b.y },
      stable,
      insideMainScroller: main ? main.el.contains(el) : false,
      ancestors: (() => {
        const out = [];
        let pp = el.parentElement;
        for (let i = 0; i < 6 && pp; i++, pp = pp.parentElement) {
          const cs = getComputedStyle(pp);
          out.push({ tag: pp.tagName, id: clip(pp.id, 30), cls: clip(typeof pp.className === "string" ? pp.className : "", 40), position: cs.position, overflow: `${cs.overflowX}/${cs.overflowY}` });
        }
        return out;
      })(),
    };
  });

  const stableBottom = dynamics.filter((d) => d.stable && d.kind === "bottom-area");

  /* ── 4. 逐条模拟 detectChrome 过滤规则（对 input-like 与 stable-bottom 两类都跑） ── */
  const regionNodes = new Set(scrollables.map((s2) => s2.el));
  const mainRegion = scroller;
  const isScrollableNode = (node) => {
    const cs = getComputedStyle(node);
    const sy = /auto|scroll|overlay/.test(cs.overflowY) && node.scrollHeight - node.clientHeight > 4;
    const sx = /auto|scroll|overlay/.test(cs.overflowX) && node.scrollWidth - node.clientWidth > 4;
    return sy || sx;
  };
  const containsScrollable = (node) => {
    let budget = 200;
    for (const child of node.querySelectorAll("*")) {
      if (--budget <= 0) return false;
      if (isScrollableNode(child)) return true;
    }
    return false;
  };

  const ruleCheck = (el) => {
    const rules = [];
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const push = (name, pass, note) => rules.push({ rule: name, pass, note });

    push("visible", cs.display !== "none" && cs.visibility !== "hidden" && Number(cs.opacity) >= 0.05, `${cs.display}/${cs.visibility}/${cs.opacity}`);
    push("size>=24x16", r.width >= 24 && r.height >= 16, `${R(r.width)}x${R(r.height)}`);
    push("inViewport", r.bottom > 0 && r.top < vh, `top=${R(r.top)} bottom=${R(r.bottom)}`);
    push("notAppShell", Math.min(r.width, vw) * Math.min(r.height, vh) < vw * vh * 0.6, "");
    let other = null;
    let pp = el.parentElement;
    for (let d = 0; d < 15 && pp; d++, pp = pp.parentElement) {
      if (regionNodes.has(pp) && pp !== mainRegion) { other = pp; break; }
    }
    push("notInOtherRegion", !other, other ? `ancestor=${other.tagName}` : "");
    push("notRegionItself", !regionNodes.has(el), "");
    push("notScrollable", !isScrollableNode(el), "");
    push("noScrollableDescendant", !containsScrollable(el), "");
    push("height<=45%vh", r.height <= vh * 0.45, `${R(r.height)} <= ${R(vh * 0.45)}`);
    const flushTop = r.top <= 48;
    const flushBottom = r.bottom >= vh - 48;
    let inMain = false;
    if (mainRegion) {
      const mr = mainRegion.getBoundingClientRect();
      inMain = r.left >= mr.left - 2 && r.right <= mr.right + 2 && r.top >= mr.top - 2 && r.bottom <= mr.bottom + 2;
    }
    push("flushOrInsideMain", flushTop || flushBottom || inMain, `flushTop=${flushTop} flushBottom=${flushBottom} inMain=${inMain}`);
    const centerY = r.top + r.height / 2;
    push(
      "notMiddleBand",
      flushTop || flushBottom || !inMain || !(centerY > vh * 0.4 && centerY < vh * 0.62),
      `centerY=${R(centerY)}`,
    );
    return { pass: rules.every((x) => x.pass), rules };
  };

  const ruleTargets = [
    ...inputNodes.map((el) => ({ el, kind: "input-like" })),
    ...stableBottom.map((d) => ({ el: allCandidates[dynamics.indexOf(d)], kind: "stable-bottom" })),
  ];

  const ruleResults = ruleTargets.map(({ el, kind }) => ({
    kind,
    tag: el.tagName,
    id: clip(el.id, 40),
    testid: clip(el.getAttribute("data-testid"), 40),
    ...ruleCheck(el),
  }));

  const report = {
    probe: "chatgpt-chrome-probe",
    at: new Date().toISOString(),
    viewport: { w: vw, h: vh, dpr: devicePixelRatio },
    scrollDeltaRequested: delta,
    scrollDeltaActual: scrolledActual,
    documentScrollable: document.documentElement.scrollHeight - vh > 40,
    mainScroller: main ? main.desc : null,
    scrollerAncestors: main
      ? (() => {
          const out = [];
          let p = main.el.parentElement;
          for (let i = 0; i < 6 && p; i++, p = p.parentElement) out.push(describe(p));
          return out;
        })()
      : [],
    otherScrollables: scrollables.slice(1, 5).map((s) => s.desc),
    inputLike: dynamics.filter((d) => d.kind === "input-like"),
    stableBottomNodes: stableBottom,
    candidateCount: dynamics.length,
    ruleResults,
    failedRules: ruleResults
      .filter((r) => !r.pass)
      .map((r) => ({ tag: r.tag, testid: r.testid, failed: r.rules.filter((x) => !x.pass).map((x) => `${x.rule}(${x.note})`) })),
  };

  const json = JSON.stringify(report, null, 2);
  try {
    copy(json);
    console.log("%c已复制诊断 JSON 到剪贴板", "color:#16a34a;font-weight:700");
  } catch {
    console.log("（浏览器禁止 copy()，请手动复制下面的 JSON）");
  }
  console.log(json);
  return report;
})();
