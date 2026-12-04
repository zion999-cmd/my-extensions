/* 基准页生成器：
 * - 每个内容行有独立的 swatch 颜色（由行号推导），用于逐行验证「无缺失 / 无重复」
 * - 左右各有固定颜色的边界条（0,200,0）与（255,0,255），验证左右边界完整
 * - 底部有唯一 END 图案，验证页面底部没有丢
 * - 顶部/左侧标尺用于人工读图
 *
 * 行数与总高可通过 ?rows= 与 ?w= 调整。
 */
(() => {
  "use strict";
  const params = new URLSearchParams(location.search);
  const ROWS = Math.max(4, Math.min(400, parseInt(params.get("rows") || "30", 10)));
  const WIDTH = Math.max(400, Math.min(4000, parseInt(params.get("w") || "1200", 10)));
  const ROW_H = 200;

  document.getElementById("doc").style.width = `${WIDTH}px`;

  // 行号 → 颜色（确定性，测试端可复算）
  const colorFor = (index, channel) => {
    const h = (index * 47 + channel * 131) % 256;
    return h;
  };
  window.__benchColor = (index) => [colorFor(index, 1), colorFor(index, 2), colorFor(index, 3)];

  const rows = document.getElementById("rows");
  const frag = document.createDocumentFragment();
  for (let i = 0; i < ROWS; i++) {
    const row = document.createElement("div");
    row.className = "row";
    row.dataset.index = String(i);

    const left = document.createElement("div");
    left.className = "left";

    const right = document.createElement("div");
    right.className = "right";

    const swatch = document.createElement("div");
    swatch.className = "swatch";
    const c = window.__benchColor(i);
    swatch.style.background = `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
    swatch.dataset.index = String(i);

    const label = document.createElement("div");
    label.className = "label";
    label.textContent = `ROW ${String(i).padStart(3, "0")} · y=${40 + i * ROW_H}`;

    row.append(left, right, swatch, label);
    frag.appendChild(row);
  }
  rows.appendChild(frag);

  // 顶部横向标尺
  const xruler = document.getElementById("xruler");
  for (let x = 0; x < WIDTH; x += 100) {
    const tick = document.createElement("div");
    tick.className = "tick";
    tick.style.left = `${x}px`;
    tick.style.background = x % 200 === 0 ? "#ffd400" : "#666";
    xruler.appendChild(tick);
  }

  // 左侧纵向标尺
  const yruler = document.getElementById("yruler");
  yruler.style.height = `${ROWS * ROW_H}px`;

  window.__bench = {
    rows: ROWS,
    rowHeight: ROW_H,
    width: WIDTH,
    totalHeight: 40 + ROWS * ROW_H + 220, // 顶部 padding 40 + 行 + END
    swatchTop: (i) => 40 + i * ROW_H + 40,
    swatchLeft: 60,
    swatchSize: 120,
    endTop: 40 + ROWS * ROW_H,
  };
})();
