(() => {
  "use strict";
  const make = (host, prefix, count) => {
    let html = "";
    for (let i = 0; i < count; i++) {
      html += `<div class="row"><span class="tag"></span>${prefix}-${String(i + 1).padStart(2, "0")}</div>`;
    }
    html += `<div class="end">END-${prefix}</div>`;
    host.innerHTML = html;
  };
  make(document.getElementById("left"), "LEFT", 8);   // 8*300 + 160 = 2560
  make(document.getElementById("right"), "RIGHT", 5); // 5*300 + 160 = 1660
  window.__t02 = { leftRows: 8, rightRows: 5, rowH: 300, endH: 160 };
})();
