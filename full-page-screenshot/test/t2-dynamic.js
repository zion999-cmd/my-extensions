/* 动态长页面 fixture：
 *   grow      滚动到接近底部时追加 6 行（高度增长）
 *   late      最后 3 行延迟 900ms 才渲染（延迟加载末尾数屏）
 *   resize    滚动过程中容器可见高度变化
 *   virtual   虚拟列表：复用节点 + 高度随内容重算
 *   jump      滚动中途跳到中部（制造缺口）
 *   long      超长（超过旧 MAX_STEPS=160 的帧数）
 *   combo     动态增长 + 固定输入框
 */
(() => {
  "use strict";
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") || "grow";
  const ROW = 300;
  const list = document.getElementById("list");
  const spacer = document.getElementById("spacer");
  document.getElementById("bar").textContent = `DYNAMIC-${mode.toUpperCase()}`;

  const TOTAL = { long: 300, longer: 500, virtual: 80 }[mode] || 24;
  let rows = TOTAL;
  let rowH = ROW;
  const rendered = new Map();
  let appended = 0;
  let resized = 0;
  let pending = null;

  const color = (i) => `hsl(${(i * 37) % 360} 30% 96%)`;
  const ensureHeight = () => {
    spacer.style.height = `${rows * rowH + 140}px`; // +140 给 END 标记
  };
  ensureHeight();

  // END 标记（唯一）
  const end = document.createElement("div");
  end.className = "tail";
  end.textContent = `END-${mode.toUpperCase()}-FINISH`;
  end.style.position = "absolute";
  end.style.left = "0";
  end.style.right = "0";
  spacer.appendChild(end);
  const placeEnd = () => {
    end.style.top = `${rows * rowH}px`;
  };
  placeEnd();

  const render = () => {
    const top = list.scrollTop;
    const viewH = list.clientHeight || 700;
    const first = Math.max(0, Math.floor(top / rowH) - 1);
    const last = Math.min(rows - 1, Math.ceil((top + viewH) / rowH) + 1);
    for (const [i, node] of rendered) {
      if (i < first || i > last) { node.remove(); rendered.delete(i); }
    }
    for (let i = first; i <= last; i++) {
      if (rendered.has(i)) continue;
      const node = document.createElement("div");
      node.className = "row";
      node.style.top = `${i * rowH}px`;
      node.style.height = `${rowH}px`;
      node.style.background = color(i);
      node.textContent = `IDX-${String(i).padStart(3, "0")}`;
      spacer.appendChild(node);
      rendered.set(i, node);
    }
    // 延迟加载模式下最后 3 行（END 之前）延迟出现
    if (mode === "late" && !pending && !window.__lateDone && top + viewH > rows * rowH - 4 * rowH) {
      window.__lateDone = true;
      pending = setTimeout(() => {
        pending = null;
        rows += 3;
        ensureHeight();
        placeEnd();
        render();
      }, 900);
    }
  };

  list.addEventListener("scroll", () => {
    render();
    // 高度增长：接近底部时追加
    if ((mode === "grow" || mode === "combo") && appended < 3) {
      const nearBottom = list.scrollTop + list.clientHeight > rows * rowH - 2 * rowH;
      if (nearBottom) {
        appended += 1;
        rows += 6;
        ensureHeight();
        placeEnd();
        render();
      }
    }
    // 容器可见高度变化
    if (mode === "resize" && resized < 2) {
      const near = list.scrollTop + list.clientHeight > rows * rowH - 3 * rowH;
      if (near) {
        resized += 1;
        list.style.height = `${list.clientHeight - 90}px`;
        list.style.flex = "none";
        render();
      }
    }
    // 虚拟列表：滚动超过一半时行高重算（模拟测量后重排）
    if (mode === "virtual" && list.scrollTop > rows * rowH * 0.4 && rowH === ROW) {
      rowH = 260;
      for (const [i, node] of rendered) {
        node.style.top = `${i * rowH}px`;
        node.style.height = `${rowH}px`;
      }
      ensureHeight();
      placeEnd();
      render();
    }
    // 制造跳变：中途直接跳到中部（被测引擎必须能补缺口）
    if (mode === "jump" && !window.__jumped && list.scrollTop > list.scrollHeight * 0.3) {
      window.__jumped = true;
      list.scrollTop = Math.floor(list.scrollHeight * 0.55);
    }
  }, { passive: true });

  // combo 模式：底部固定输入框
  if (mode === "combo") {
    const input = document.createElement("div");
    input.style.cssText =
      "position:fixed;left:0;right:0;bottom:0;height:88px;background:rgb(0,200,220);display:flex;align-items:center;justify-content:center;font:700 18px monospace;z-index:9";
    input.textContent = "INPUT-COMBO";
    document.body.appendChild(input);
    list.style.marginBottom = "88px";
  }

  render();
  window.__t7 = {
    mode,
    rows: () => rows,
    rowH: () => rowH,
    rendered: () => rendered.size,
  };
})();
