/* 虚拟列表：始终只渲染 6 个节点，文本长度固定（ITEM-000 等宽），
 * 但每个位置的编号不同 —— 用来验证「不能用数量/字数相同判定内容相同」。 */
(() => {
  "use strict";
  const TOTAL = 60;
  const ROW = 160;
  const totalH = TOTAL * ROW;
  const list = document.getElementById("list");
  const spacer = document.getElementById("spacer");
  spacer.style.height = `${totalH}px`;

  const rendered = new Map();
  const render = () => {
    const top = list.scrollTop;
    const viewH = list.clientHeight || 700;
    const first = Math.max(0, Math.floor(top / ROW) - 1);
    const last = Math.min(TOTAL - 1, Math.ceil((top + viewH) / ROW) + 1);

    for (const [i, node] of rendered) {
      if (i < first || i > last) { node.remove(); rendered.delete(i); }
    }
    for (let i = first; i <= last; i++) {
      if (rendered.has(i)) continue;
      const node = document.createElement("div");
      node.className = "item";
      node.style.top = `${i * ROW}px`;
      node.style.background = `hsl(${(i * 97) % 360} 30% 96%)`;
      node.textContent = `ITEM-${String(i).padStart(3, "0")}`;
      spacer.appendChild(node);
      rendered.set(i, node);
    }
  };
  list.addEventListener("scroll", render, { passive: true });
  render();
  window.__t04 = { total: TOTAL, rowH: ROW, totalHeight: totalH, rendered: () => rendered.size };
})();
