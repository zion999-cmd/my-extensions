/* 模拟真实站点的虚拟滚动：容器 scrollHeight 很大（60000px），
 * 但只有视口附近的条目才会被插入 DOM，其余位置是空白。 */
(() => {
  "use strict";
  const TOTAL = 500;        // 500 条消息
  const ROW = 120;
  const TOTAL_H = TOTAL * ROW; // 60000px —— 和用户那张图的高度吻合
  const chat = document.getElementById("chat");
  const spacer = document.getElementById("spacer");
  spacer.style.height = `${TOTAL_H}px`;

  const rendered = new Map();

  function render() {
    const viewTop = chat.scrollTop;
    const viewH = chat.clientHeight || 800;
    const first = Math.max(0, Math.floor(viewTop / ROW) - 1);
    const last = Math.min(TOTAL - 1, Math.ceil((viewTop + viewH) / ROW) + 1);

    for (const [index, node] of rendered) {
      if (index < first || index > last) {
        node.remove();
        rendered.delete(index);
      }
    }
    for (let i = first; i <= last; i++) {
      if (rendered.has(i)) continue;
      const node = document.createElement("div");
      node.className = "msg";
      node.style.top = `${i * ROW}px`;
      // 交替底色，方便肉眼/像素判断哪些位置有内容
      node.style.background = i % 2 ? "rgb(235, 245, 255)" : "rgb(255, 244, 235)";
      node.textContent = `消息 ${i + 1}`;
      spacer.appendChild(node);
      rendered.set(i, node);
    }
  }

  chat.addEventListener("scroll", render, { passive: true });
  render();
  window.__virtual = { total: TOTAL, totalHeight: TOTAL_H, renderedCount: () => rendered.size };
})();
