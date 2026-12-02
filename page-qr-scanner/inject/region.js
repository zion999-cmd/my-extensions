/* Injected on demand: drag-to-select region, then ask the service worker to
 * screenshot + decode that area. Results are shown in an in-page panel,
 * because the popup closes as soon as the user interacts with the page. */
(() => {
  "use strict";

  const G = globalThis;
  if (G.__qrRegionTeardown) G.__qrRegionTeardown();

  const FONT =
    'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;';
  const Z = 2147483600;
  const GREEN = "#16a34a";

  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  /* ------------------------------------------------------------- selection */

  function start() {
    if (G.__qrRegionTeardown) G.__qrRegionTeardown();

    const layer = document.createElement("div");
    layer.setAttribute("data-qrscan-overlay", "1");
    layer.style.cssText = `position:fixed;inset:0;z-index:${Z};cursor:crosshair;background:transparent;margin:0;padding:0;border:0;`;

    const box = document.createElement("div");
    box.setAttribute("data-qrscan-box", "1");
    box.style.cssText = `position:fixed;z-index:${Z + 1};display:none;pointer-events:none;border:2px solid ${GREEN};border-radius:3px;box-shadow:0 0 0 100vmax rgba(0,0,0,.35);`;

    const hint = document.createElement("div");
    hint.setAttribute("data-qrscan-hint", "1");
    hint.style.cssText = `position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:${Z + 2};pointer-events:none;padding:8px 14px;border-radius:999px;background:rgba(17,24,39,.92);color:#f9fafb;font-size:13px;line-height:1.4;${FONT}box-shadow:0 6px 20px rgba(0,0,0,.28);white-space:nowrap;`;
    hint.textContent = "拖拽框选二维码区域 · Esc 取消";

    layer.appendChild(box);
    document.documentElement.appendChild(layer);
    document.documentElement.appendChild(hint);

    let startX = 0;
    let startY = 0;
    let dragging = false;

    function teardown() {
      layer.remove();
      hint.remove();
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("mousemove", onMove, true);
      window.removeEventListener("mouseup", onUp, true);
      window.removeEventListener("keydown", onKey, true);
      if (G.__qrRegionTeardown === teardown) G.__qrRegionTeardown = null;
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
      box.style.left = `${Math.min(x, startX)}px`;
      box.style.top = `${Math.min(y, startY)}px`;
      box.style.width = `${Math.abs(x - startX)}px`;
      box.style.height = `${Math.abs(y - startY)}px`;
    }

    function onUp(event) {
      if (!dragging) return;
      event.preventDefault();
      event.stopPropagation();
      dragging = false;

      const x = clamp(event.clientX, 0, window.innerWidth);
      const y = clamp(event.clientY, 0, window.innerHeight);
      const left = Math.min(x, startX);
      const top = Math.min(y, startY);
      const width = Math.abs(x - startX);
      const height = Math.abs(y - startY);

      teardown();

      if (width < 12 || height < 12) {
        showPanel({ ok: false, error: "框选区域太小，请重新框选" });
        return;
      }

      const busy = document.createElement("div");
      busy.setAttribute("data-qrscan-hint", "1");
      busy.style.cssText = `position:fixed;left:50%;top:16px;transform:translateX(-50%);z-index:${Z + 2};pointer-events:none;padding:8px 14px;border-radius:999px;background:rgba(17,24,39,.92);color:#f9fafb;font-size:13px;line-height:1.4;${FONT}`;
      busy.textContent = "识别中…";
      document.documentElement.appendChild(busy);

      // Slight padding helps when the drag is a bit tight around the code.
      const pad = 10;
      const rect = {
        x: clamp(left - pad, 0, window.innerWidth),
        y: clamp(top - pad, 0, window.innerHeight),
        width: Math.min(width + pad * 2, window.innerWidth),
        height: Math.min(height + pad * 2, window.innerHeight),
      };

      chrome.runtime.sendMessage(
        {
          type: "REGION_SHOT",
          rect,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        },
        (response) => {
          busy.remove();
          showPanel(
            response || { ok: false, error: "识别请求失败，请刷新页面后重试" },
          );
        },
      );
    }

    function onKey(event) {
      if (event.key !== "Escape") return;
      event.preventDefault();
      teardown();
    }

    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("mousemove", onMove, true);
    window.addEventListener("mouseup", onUp, true);
    window.addEventListener("keydown", onKey, true);
    G.__qrRegionTeardown = teardown;
  }

  /* ------------------------------------------------------------ result panel */

  function button(label, background, color, onClick, outlined) {
    const el = document.createElement("button");
    el.type = "button";
    el.textContent = label;
    el.style.cssText = `appearance:none;cursor:pointer;font-size:13px;font-weight:500;padding:8px 14px;border-radius:999px;${FONT}background:${background};color:${color};border:1px solid ${
      outlined ? "#d1d5db" : background
    };`;
    el.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick(el);
    });
    return el;
  }

  function flash(el, label) {
    const previous = el.textContent;
    el.textContent = label;
    setTimeout(() => {
      el.textContent = previous;
    }, 1200);
  }

  function copyText(text) {
    const fallback = () => {
      const area = document.createElement("textarea");
      area.value = text;
      area.style.cssText = "position:fixed;top:-1000px;opacity:0;";
      document.documentElement.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } catch {
        /* ignore */
      }
      area.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(fallback);
    } else {
      fallback();
    }
  }

  function showPanel(result) {
    const text = (result && result.text) || "";
    const isUrl = /^(https?|chrome):\/\//i.test(text);

    const panel = document.createElement("div");
    panel.setAttribute("data-qrscan-panel", "1");
    panel.style.cssText = `position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);z-index:${Z + 10};width:min(420px,calc(100vw - 32px));padding:16px;border-radius:14px;background:#ffffff;color:#111827;box-shadow:0 24px 60px rgba(0,0,0,.35);${FONT}`;

    const title = document.createElement("div");
    title.style.cssText = `font-size:14px;font-weight:600;margin:0 0 10px;color:${
      text ? "#111827" : "#b91c1c"
    };`;
    title.textContent = text ? "识别成功" : "未识别到二维码";
    panel.appendChild(title);

    const body = document.createElement("div");
    if (text) {
      body.style.cssText =
        "max-height:160px;overflow:auto;white-space:pre-wrap;word-break:break-all;font-size:13px;line-height:1.5;background:#f3f4f6;border-radius:8px;padding:10px;user-select:text;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;";
      body.textContent = text;
    } else {
      body.style.cssText = "font-size:13px;line-height:1.6;color:#4b5563;";
      body.textContent =
        (result && result.error) || "这块区域里没有可解析的二维码，换个范围再试试。";
    }
    panel.appendChild(body);

    const row = document.createElement("div");
    row.style.cssText = "display:flex;gap:8px;margin-top:14px;flex-wrap:wrap;";

    if (text) {
      row.appendChild(
        button("复制内容", GREEN, "#ffffff", (el) => {
          copyText(text);
          flash(el, "已复制");
        }),
      );
      if (isUrl) {
        row.appendChild(
          button(
            "打开链接",
            "#ffffff",
            GREEN,
            () => window.open(text, "_blank", "noopener,noreferrer"),
            true,
          ),
        );
      }
    }
    row.appendChild(
      button(
        "重新框选",
        "#ffffff",
        "#374151",
        () => {
          panel.remove();
          start();
        },
        true,
      ),
    );
    row.appendChild(
      button("关闭", "#ffffff", "#374151", () => panel.remove(), true),
    );
    panel.appendChild(row);

    document.documentElement.appendChild(panel);
    return panel;
  }

  G.__qrRegionRestart = start;
  start();
})();
