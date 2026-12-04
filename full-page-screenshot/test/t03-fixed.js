(() => {
  "use strict";
  const params = new URLSearchParams(location.search);
  const mode = params.get("mode") || "header";
  if (mode === "sticky") document.body.classList.add("sticky-mode");
  if (mode === "flexfooter") {
    document.getElementById("ftr").style.display = "none";
  }
  if (mode === "float") {
    document.getElementById("hdr").style.display = "none";
    document.getElementById("ftr").style.display = "none";
  }
  const rows = document.getElementById("rows");
  let html = "";
  for (let i = 0; i < 12; i++) {
    html += `<div class="row"><span class="dot"></span>ROW-${String(i + 1).padStart(2, "0")}</div>`;
  }
  rows.innerHTML = html;
  window.__t03 = { mode, rows: 12, rowH: 240 };
})();
