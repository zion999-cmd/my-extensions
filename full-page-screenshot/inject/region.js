/* 框选区域截图：页内拖拽选框 → 把 CSS 像素矩形交给 SW 裁剪当前可见区域。
 * 与整页截图不同，这里不需要滚动，所以结果页由 SW 打开。 */
(() => {
  "use strict";

  const G = globalThis;
  if (G.__fpsRegionTeardown) G.__fpsRegionTeardown();

  const FONT =
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;';
  const Z = 2147483600;
  const ACCENT = "#0ea5e9";

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  const layer = document.createElement("div");
  layer.setAttribute("data-fps-region-overlay", "1");
  layer.style.cssText = `position:fixed;inset:0;z-index:${Z};cursor:crosshair;background:transparent;margin:0;padding:0;border:0;`;

  const box = document.createElement("div");
  box.setAttribute("data-fps-region-box", "1");
  box.style.cssText = `position:fixed;z-index:${Z + 1};display:none;pointer-events:none;border:2px solid ${ACCENT};border-radius:3px;box-shadow:0 0 0 100vmax rgba(0,0,0,.35);`;

  const size = document.createElement("div");
  size.setAttribute("data-fps-region-size", "1");
  size.style.cssText = `position:fixed;z-index:${Z + 2};display:none;pointer-events:none;padding:3px 8px;border-radius:6px;background:rgba(17,24,39,.92);color:#f9fafb;font:11px/1.4 ${FONT};font-variant-numeric:tabular-nums;`;

  const hint = document.createElement("div");
  hint.setAttribute("data-fps-region-hint", "1");
  hint.style.cssText = `position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:${Z + 2};pointer-events:none;padding:8px 14px;border-radius:999px;background:rgba(17,24,39,.92);color:#f9fafb;font:13px/1.4 ${FONT};box-shadow:0 6px 20px rgba(0,0,0,.28);white-space:nowrap;`;
  hint.textContent = "拖拽框选要截取的区域 · Esc 取消";

  layer.appendChild(box);
  document.documentElement.append(layer, size, hint);

  let startX = 0;
  let startY = 0;
  let dragging = false;
  let current = null;

  function teardown() {
    layer.remove();
    size.remove();
    hint.remove();
    window.removeEventListener("mousedown", onDown, true);
    window.removeEventListener("mousemove", onMove, true);
    window.removeEventListener("mouseup", onUp, true);
    window.removeEventListener("keydown", onKey, true);
    if (G.__fpsRegionTeardown === teardown) G.__fpsRegionTeardown = null;
  }

  function onDown(event) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = true;
    startX = clamp(event.clientX, 0, window.innerWidth);
    startY = clamp(event.clientY, 0, window.innerHeight);
    box.style.display = "block";
    box.style.left = `${startX}px`;
    box.style.top = `${startY}px`;
    box.style.width = "0px";
    box.style.height = "0px";
  }

  function onMove(event) {
    if (!dragging) return;
    event.preventDefault();
    event.stopPropagation();
    const x = clamp(event.clientX, 0, window.innerWidth);
    const y = clamp(event.clientY, 0, window.innerHeight);
    const left = Math.min(x, startX);
    const top = Math.min(y, startY);
    const width = Math.abs(x - startX);
    const height = Math.abs(y - startY);

    box.style.left = `${left}px`;
    box.style.top = `${top}px`;
    box.style.width = `${width}px`;
    box.style.height = `${height}px`;

    size.style.display = "block";
    size.textContent = `${Math.round(width)} × ${Math.round(height)}`;
    size.style.left = `${left}px`;
    size.style.top = `${Math.max(0, top - 24)}px`;
    current = { x: left, y: top, width, height };
  }

  function onUp(event) {
    if (!dragging) return;
    event.preventDefault();
    event.stopPropagation();
    dragging = false;

    const x = clamp(event.clientX, 0, window.innerWidth);
    const y = clamp(event.clientY, 0, window.innerHeight);
    const rect = {
      x: Math.min(x, startX),
      y: Math.min(y, startY),
      width: Math.abs(x - startX),
      height: Math.abs(y - startY),
    };

    teardown();

    if (rect.width < 8 || rect.height < 8) {
      showError("框选区域太小，请重新框选");
      return;
    }

    chrome.runtime.sendMessage({ type: "REGION_DONE", rect }, (response) => {
      if (!response || !response.ok) {
        showError((response && response.error) || "截图失败，请重试");
      }
    });
  }

  function onKey(event) {
    if (event.key !== "Escape") return;
    event.preventDefault();
    teardown();
  }

  function showError(text) {
    const pill = document.createElement("div");
    pill.setAttribute("data-fps-pill", "1");
    pill.style.cssText = `position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:${Z + 5};padding:9px 15px;border-radius:999px;background:#dc2626;color:#fff;font:13px/1.4 ${FONT};box-shadow:0 6px 20px rgba(0,0,0,.3);`;
    pill.textContent = text;
    document.documentElement.appendChild(pill);
    setTimeout(() => pill.remove(), 3600);
  }

  window.addEventListener("mousedown", onDown, true);
  window.addEventListener("mousemove", onMove, true);
  window.addEventListener("mouseup", onUp, true);
  window.addEventListener("keydown", onKey, true);

  G.__fpsRegionTeardown = teardown;
})();
