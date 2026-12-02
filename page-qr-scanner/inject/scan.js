/* Injected into the page (isolated world) together with lib/jsQR.js.
 * Returns a JSON-serialisable report:
 *   { results: [...], pending: [...], skipped: number, total: number }
 * "pending" holds cross-origin images the page cannot read (tainted canvas);
 * the service worker fetches and decodes those. */
(() => {
  "use strict";

  const jsQR = globalThis.jsQR;
  if (typeof jsQR !== "function") return { error: "jsQR 未能加载" };

  const DEEP = globalThis.__QRSCAN_DEEP === true;
  globalThis.__QRSCAN_DEEP = false;

  const MAX_CANDIDATES = DEEP ? 260 : 100;
  const BG_MAX = DEEP ? 80 : 0;
  const TIME_BUDGET = DEEP ? 9000 : 3200;
  const FIRST_MAX = 1200; // fast pass
  const RETRY_MAX = 2600; // harder images

  let state = globalThis.__qrscanState;
  if (!state || !(state.els instanceof Map)) state = { seq: 0, els: new Map() };
  globalThis.__qrscanState = state;
  if (state.els.size > 600) state.els.clear();

  const results = [];
  const pending = [];
  const byText = new Map();
  let skipped = 0;

  const startedAt = performance.now();
  const outOfTime = () => performance.now() - startedAt > TIME_BUDGET;

  /* ------------------------------------------------------------ element id */

  function idOf(el) {
    let id = el.getAttribute("data-qrscan-id");
    if (!id) {
      id = `q${++state.seq}`;
      try {
        el.setAttribute("data-qrscan-id", id);
      } catch {
        /* read-only element, the Map lookup still works */
      }
    }
    try {
      state.els.set(id, new WeakRef(el));
    } catch {
      state.els.set(id, { deref: () => el });
    }
    return id;
  }

  function kindOf(text) {
    if (/^(https?|chrome):\/\//i.test(text)) return "url";
    if (/^mailto:/i.test(text)) return "email";
    if (/^(tel|sms|smsto):/i.test(text)) return "tel";
    if (/^WIFI:/i.test(text)) return "wifi";
    if (/BEGIN:VCARD/i.test(text)) return "vcard";
    return "text";
  }

  function record(el, res, src, from) {
    if (res.tainted) {
      if (src) pending.push({ id: idOf(el), url: src, from });
      return;
    }
    if (!res.text) return;

    const text = res.text;
    const existing = byText.get(text);
    if (existing) {
      existing.count += 1;
      return;
    }
    const item = {
      id: idOf(el),
      text,
      kind: kindOf(text),
      from,
      src: src && src.length < 300 ? src : "",
      count: 1,
    };
    byText.set(text, item);
    results.push(item);
  }

  /* ---------------------------------------------------------------- decoding */

  function decodeDrawable(source, natW, natH) {
    const native = Math.max(natW, natH);
    const sides = [Math.min(native, FIRST_MAX)];
    if (native > FIRST_MAX && native <= RETRY_MAX) sides.push(native);

    for (const side of sides) {
      const scale = Math.min(1, side / native);
      const w = Math.max(1, Math.round(natW * scale));
      const h = Math.max(1, Math.round(natH * scale));

      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return {};

      // White backdrop so transparent PNGs are not read as black-on-black.
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, w, h);
      try {
        ctx.drawImage(source, 0, 0, w, h);
      } catch {
        return {};
      }

      let imageData;
      try {
        imageData = ctx.getImageData(0, 0, w, h);
      } catch {
        return { tainted: true }; // cross-origin without CORS
      }

      const code = jsQR(imageData.data, w, h, { inversionAttempts: "attemptBoth" });
      if (code && code.data) return { text: code.data };
    }
    return {};
  }

  /* -------------------------------------------------------------- candidates */

  function tiers(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 1 || rect.height <= 1) return -1;
    const iw = Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0);
    const ih = Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0);
    if (iw > 0 && ih > 0) return 0; // on screen
    return 1; // rendered but off screen
  }

  function collect() {
    const list = [];
    const push = (el, kind) => {
      const tier = tiers(el);
      if (tier < 0) return;
      if (tier === 1 && !DEEP) return;
      list.push({ el, kind, tier });
    };

    const nodes = document.querySelectorAll("img, canvas");
    for (const el of nodes) {
      if (el.tagName === "CANVAS") {
        if (el.width >= 16 && el.height >= 16) push(el, "canvas");
      } else {
        if (!el.complete) continue;
        if (!el.naturalWidth || !el.naturalHeight) continue;
        if (Math.min(el.naturalWidth, el.naturalHeight) < 12) continue;
        push(el, "image");
      }
    }

    list.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      const ra = a.el.getBoundingClientRect();
      const rb = b.el.getBoundingClientRect();
      if (Math.abs(ra.top - rb.top) > 8) return ra.top - rb.top;
      return ra.left - rb.left;
    });
    return list;
  }

  function collectBackgrounds(limit) {
    if (!limit) return [];
    const found = [];
    let checked = 0;
    const nodes = document.querySelectorAll("*");
    for (const el of nodes) {
      if (found.length >= limit) break;
      if (checked++ > 3000) break;
      const rect = el.getBoundingClientRect();
      if (rect.width < 60 || rect.height < 60) continue;
      if (tiers(el) !== 0) continue;
      let bg;
      try {
        bg = getComputedStyle(el).backgroundImage;
      } catch {
        continue;
      }
      if (!bg || !bg.startsWith("url(")) continue;
      const match = /url\((['"]?)(.*?)\1\)/.exec(bg);
      if (!match) continue;
      const url = match[2];
      if (!url || url.startsWith("data:")) continue;
      found.push({ el, url });
    }
    return found;
  }

  /* ------------------------------------------------------------------- main */

  const candidates = collect();
  let index = 0;

  for (const candidate of candidates) {
    if (index >= MAX_CANDIDATES || outOfTime()) {
      skipped = candidates.length - index;
      break;
    }
    index += 1;
    const { el, kind } = candidate;
    try {
      if (kind === "canvas") {
        record(el, decodeDrawable(el, el.width, el.height), "", "canvas");
      } else {
        record(el, decodeDrawable(el, el.naturalWidth, el.naturalHeight), el.currentSrc || el.src, "image");
      }
    } catch {
      /* a single hostile element must not abort the scan */
    }
  }

  for (const { el, url } of collectBackgrounds(BG_MAX)) {
    pending.push({ id: idOf(el), url, from: "background" });
  }

  return {
    ok: true,
    results,
    pending,
    skipped,
    total: candidates.length,
    deep: DEEP,
  };
})();
