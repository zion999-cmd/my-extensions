/* Service worker: orchestrates scans, decodes images that the page cannot
 * read (cross-origin / CSP-protected), and handles region screenshots. */

importScripts("lib/jsQR.js");

const MAX_SIDE = 1200; // first decode attempt (fast)
const NATIVE_MAX = 2600; // retry at higher resolution
const FETCH_CONCURRENCY = 3;

/* ------------------------------------------------------------------ decode */

function decodeImageData(imageData) {
  if (!imageData) return null;
  const code = self.jsQR(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: "attemptBoth",
  });
  return code && code.data ? code.data : null;
}

function drawToImageData(source, sourceW, sourceH, maxSide) {
  const scale = Math.min(1, maxSide / Math.max(sourceW, sourceH));
  const w = Math.max(1, Math.round(sourceW * scale));
  const h = Math.max(1, Math.round(sourceH * scale));
  const canvas = new OffscreenCanvas(w, h);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  // White backdrop: QRs are designed for light backgrounds, and transparent
  // PNGs would otherwise decode as transparent-black.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

async function decodeBlob(blob) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob);
  } catch {
    return { text: null, failed: true };
  }
  try {
    for (const maxSide of [MAX_SIDE, NATIVE_MAX]) {
      if (maxSide !== MAX_SIDE && Math.max(bitmap.width, bitmap.height) <= MAX_SIDE) break;
      let imageData;
      try {
        imageData = drawToImageData(bitmap, bitmap.width, bitmap.height, maxSide);
      } catch {
        return { text: null, failed: true };
      }
      const text = decodeImageData(imageData);
      if (text) return { text, failed: false };
    }
    return { text: null, failed: false }; // readable, but holds no QR code
  } finally {
    bitmap.close?.();
  }
}

async function decodeFromUrl(url) {
  try {
    // credentials: page-scoped images are often behind session cookies.
    const res = await fetch(url, { credentials: "include", cache: "force-cache" });
    if (!res.ok) return { text: null, failed: true };
    const blob = await res.blob();
    if (!blob.size) return { text: null, failed: true };
    return await decodeBlob(blob);
  } catch {
    return { text: null, failed: true };
  }
}

async function decodeUrls(items) {
  const found = [];
  let failed = 0;
  let readable = 0;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(FETCH_CONCURRENCY, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      const outcome = await decodeFromUrl(item.url);
      if (outcome.text) found.push({ ...item, text: outcome.text });
      else if (outcome.failed) failed += 1;
      else readable += 1;
    }
  });
  await Promise.all(workers);
  return { found, failed, readable, total: items.length };
}

/* --------------------------------------------------------------- tab scan */

async function scanTab(tabId, deep) {
  // Flags are handed to the injected script through the shared isolated-world
  // global, because scripting.executeScript({files}) cannot take arguments.
  const flagInjection = (allFrames) =>
    chrome.scripting.executeScript({
      target: { tabId, allFrames },
      func: (flag) => {
        globalThis.__QRSCAN_DEEP = flag;
      },
      args: [!!deep],
    });

  const fileInjection = (allFrames) =>
    chrome.scripting.executeScript({
      target: { tabId, allFrames },
      files: ["lib/jsQR.js", "inject/scan.js"],
    });

  // Some pages contain iframes Chrome will not let us script (e.g. sandboxed
  // or chrome:// frames); in that case retry with the top frame only.
  let injections;
  try {
    await flagInjection(deep);
    injections = await fileInjection(deep);
  } catch (firstError) {
    if (!deep) throw firstError;
    await flagInjection(false);
    injections = await fileInjection(false);
  }

  const merged = { results: [], pending: [], skipped: 0, frames: 0, errors: [] };

  for (const injection of injections) {
    const report = injection?.result;
    if (!report || typeof report !== "object") continue;
    if (report.error) {
      merged.errors.push(report.error);
      continue;
    }
    merged.frames++;
    merged.skipped += report.skipped || 0;
    merged.total += report.total || 0;
    for (const item of report.pending || []) {
      merged.pending.push({ ...item, frameId: injection.frameId });
    }
    for (const item of report.results || []) {
      merged.results.push({ ...item, frameId: injection.frameId });
    }
  }

  if (merged.pending.length) {
    const { found, failed, readable } = await decodeUrls(merged.pending);
    for (const item of found) {
      merged.results.push({
        id: item.id,
        frameId: item.frameId,
        text: item.text,
        kind: kindOf(item.text),
        from: item.from || "image",
        src: item.url && item.url.length < 300 ? item.url : "",
        count: 1,
      });
    }
    merged.unreachable = failed; // could not be fetched/decoded at all
    merged.crossChecked = readable; // fetched fine, simply no QR inside
  }

  merged.results = sortAndMerge(merged.results);
  return merged;
}

function kindOf(text) {
  if (/^(https?|chrome):\/\//i.test(text)) return "url";
  if (/^mailto:/i.test(text)) return "email";
  if (/^(tel|sms|smsto):/i.test(text)) return "tel";
  if (/^WIFI:/i.test(text)) return "wifi";
  if (/BEGIN:VCARD/i.test(text)) return "vcard";
  if (/^url-or-text/i.test(text)) return "text";
  return "text";
}

function sortAndMerge(results) {
  const byText = new Map();
  for (const item of results) {
    if (!item.text) continue;
    const existing = byText.get(item.text);
    if (existing) {
      existing.count += 1;
      continue;
    }
    byText.set(item.text, { ...item, count: item.count || 1 });
  }
  return [...byText.values()];
}

/* ------------------------------------------------------------- region shot */

async function captureRegion(tab, { rect, viewport }) {
  if (!tab) throw new Error("未找到当前标签页");

  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);

  const scaleX = bitmap.width / (viewport.width || bitmap.width);
  const scaleY = bitmap.height / (viewport.height || bitmap.height);

  let sx = Math.round(rect.x * scaleX);
  let sy = Math.round(rect.y * scaleY);
  let sw = Math.round(rect.width * scaleX);
  let sh = Math.round(rect.height * scaleY);
  sx = Math.max(0, Math.min(sx, bitmap.width - 1));
  sy = Math.max(0, Math.min(sy, bitmap.height - 1));
  sw = Math.max(1, Math.min(sw, bitmap.width - sx));
  sh = Math.max(1, Math.min(sh, bitmap.height - sy));

  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, sw, sh);
  ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
  bitmap.close?.();

  const imageData = ctx.getImageData(0, 0, sw, sh);
  let text = decodeImageData(imageData);

  if (!text) {
    // Small regions decode better upscaled to a workable size.
    const target = 480;
    if (Math.max(sw, sh) < target) {
      const k = target / Math.max(sw, sh);
      const up = new OffscreenCanvas(Math.round(sw * k), Math.round(sh * k));
      const uctx = up.getContext("2d", { willReadFrequently: true });
      uctx.imageSmoothingEnabled = true;
      uctx.drawImage(canvas, 0, 0, up.width, up.height);
      text = decodeImageData(uctx.getImageData(0, 0, up.width, up.height));
    }
  }

  return { text };
}

/* ------------------------------------------------------------------ badge */

async function setBadge(tabId, count) {
  try {
    await chrome.action.setBadgeText({ tabId, text: count > 0 ? String(count) : "" });
    await chrome.action.setBadgeBackgroundColor({ tabId, color: "#16a34a" });
  } catch {
    /* tab may be gone */
  }
}

/* ---------------------------------------------------------------- messages */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return;

  if (message.type === "SCAN_TAB") {
    (async () => {
      try {
        const report = await scanTab(message.tabId, message.deep);
        await setBadge(message.tabId, report.results.length);
        sendResponse(report);
      } catch (error) {
        sendResponse({ error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === "HIGHLIGHT") {
    (async () => {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: message.tabId, frameIds: [message.frameId ?? 0] },
          func: highlightElement,
          args: [message.id],
        });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error?.message || error) });
      }
    })();
    return true;
  }

  if (message.type === "START_REGION") {
    (async () => {
      try {
        await chrome.scripting.executeScript({
          target: { tabId: message.tabId },
          files: ["inject/region.js"],
        });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String(error?.message || error) });
      }
    })();
    return true;
  }

  if (message.type === "REGION_SHOT") {
    (async () => {
      try {
        const result = await captureRegion(sender.tab, {
          rect: message.rect,
          viewport: message.viewport,
        });
        sendResponse({ ok: true, text: result.text });
      } catch (error) {
        sendResponse({ ok: false, error: String(error?.message || error) });
      }
    })();
    return true;
  }

  return undefined;
});

/* Injected function (runs in the page's isolated world). Must be
 * self-contained — it is stringified and evaluated in the page. */
function highlightElement(id) {
  const state = globalThis.__qrscanState;
  const find = () => {
    const ref = state && state.els instanceof Map ? state.els.get(id) : null;
    const fromMap = ref && ref.deref ? ref.deref() : null;
    if (fromMap && fromMap.isConnected) return fromMap;
    return document.querySelector(`[data-qrscan-id="${CSS.escape(id)}"]`);
  };

  const el = find();
  if (!el) return false;

  try {
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  } catch {
    el.scrollIntoView({ block: "center" });
  }

  document.querySelectorAll("[data-qrscan-ring]").forEach((node) => node.remove());

  const ring = document.createElement("div");
  ring.setAttribute("data-qrscan-ring", "1");
  ring.style.cssText = [
    "position:fixed",
    "pointer-events:none",
    "z-index:2147483647",
    "border:3px solid #16a34a",
    "box-sizing:border-box",
    "border-radius:6px",
    "box-shadow:0 0 0 9999px rgba(0,0,0,.28)",
    "transition:none",
  ].join(";");
  document.documentElement.appendChild(ring);

  const start = performance.now();
  const paint = () => {
    if (!ring.isConnected) return;
    const r = el.getBoundingClientRect();
    ring.style.left = `${r.left - 6}px`;
    ring.style.top = `${r.top - 6}px`;
    ring.style.width = `${r.width + 12}px`;
    ring.style.height = `${r.height + 12}px`;
    if (performance.now() - start > 2600) {
      ring.remove();
      return;
    }
    requestAnimationFrame(paint);
  };
  paint();
  return true;
}
