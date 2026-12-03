(() => {
  "use strict";
  const h = Math.max(1000, Math.min(120000, parseInt(new URLSearchParams(location.search).get("h") || "40000", 10)));
  document.body.style.height = `${h}px`;
  // 渐变按整页高度铺满（不依赖 body 高度推断）
  document.body.style.background = `linear-gradient(rgb(255,0,0), rgb(0,0,255))`;
})();
