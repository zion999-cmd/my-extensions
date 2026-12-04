/**
 * background.js — 薄路由层
 *
 * 真正的截屏引擎在 src/ 下：
 *   layout-probe.js       页面结构与滚动容器探测（只读）
 *   geometry.js           坐标体系与合成几何（纯函数，可在 Node 跑）
 *   cdp.js                CDP 生命周期、限速、超时、位图实测
 *   native-document.js    普通文档原生整页（阶段一主线）
 *   scroll-2d.js          内部滚动容器二维真实滚动（阶段二主线）
 *   capture-controller.js 引擎选择、生命周期、归一化合成
 *   diagnostics.js        结构化诊断（可导出 JSON）
 *
 * 本文件只负责：消息路由、PDF、可见区域 / 框选、角标与提示。
 */

import {
  captureFullPage,
  serveSession,
  getSession,
} from "./src/capture-controller.js";
import {
  CdpSession,
  runInPage,
  activateTab,
  ensureForeground,
  bufferToBase64,
  measureImage,
  withTimeout,
} from "./src/cdp.js";
import { resolveOutputScale } from "./src/geometry.js";
import { exportDiagnostics, getDiagnostics } from "./src/diagnostics.js";
import { putSession } from "./src/session-store.js";
import { showPill, setPillVisible } from "./src/scroll-2d.js";

/* ───────────────────────────── PDF 导出 ───────────────────────────── */

const PDF_SINGLE_MAX_CSS_H = 28000;

async function capturePdf(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  const visible = await ensureForeground(tabId, tab.windowId);
  if (!visible) {
    throw new Error("页面被切到后台（或最小化），浏览器停止绘制。请保持该标签页在前台后重试。");
  }

  const cdp = new CdpSession(tabId);
  await cdp.attach();
  try {
    await runInPage(tabId, showPill, ["生成整页 PDF…"]);
    await runInPage(tabId, setPillVisible, [false]);

    const metrics = await cdp.layoutMetrics();
    const css = metrics.cssContentSize || metrics.contentSize;
    const cssW = Math.max(1, Math.ceil(css.width));
    const cssH = Math.max(1, Math.ceil(css.height));
    const PX_PER_IN = 96;

    const base = {
      printBackground: true,
      marginTop: 0,
      marginBottom: 0,
      marginLeft: 0,
      marginRight: 0,
      displayHeaderFooter: false,
      preferCSSPageSize: false,
    };

    const t0 = Date.now();
    let single = true;
    let pdf;
    try {
      // 一整页：纸张尺寸 = 内容尺寸（不做 A4 分页）
      pdf = await withTimeout(
        cdp.send("Page.printToPDF", {
          ...base,
          paperWidth: cssW / PX_PER_IN,
          paperHeight: cssH / PX_PER_IN,
          scale: 1,
        }),
        30000,
        "PDF 生成超时（页面可能被切到后台）",
      );
    } catch {
      single = false;
      pdf = await cdp.send("Page.printToPDF", { ...base, scale: 1 });
    }
    const ms = Date.now() - t0;

    return {
      id: `p${Date.now().toString(36)}`,
      base64: pdf.data,
      mime: "application/pdf",
      width: cssW,
      height: cssH,
      bytes: Math.round((pdf.data.length * 3) / 4),
      frames: 1,
      quality: 1,
      pdf: { single, pages: single ? 1 : Math.max(1, Math.ceil(cssH / 1123)), ms },
      format: options.format === "jpeg" ? "jpeg" : "png",
      jpegQuality: 0.92,
      title: tab.title || "",
      url: tab.url || "",
      mode: "pdf",
      createdAt: new Date().toISOString(),
    };
  } finally {
    await cdp.detach();
    await runInPage(tabId, (t) => {
      document.querySelectorAll("[data-fps-pill]").forEach((n) => n.remove());
      void t;
      return true;
    }).catch(() => {});
  }
}

/* ───────────────────────── 可见区域 / 框选 ───────────────────────── */

async function captureRegionOfPage(tabId, rect, label) {
  // 统一成 {x, y, width, height}
  const clipCss = {
    x: Number.isFinite(rect.x) ? rect.x : Math.round(rect.left || 0),
    y: Number.isFinite(rect.y) ? rect.y : Math.round(rect.top || 0),
    width: Math.max(1, Math.round(rect.width)),
    height: Math.max(1, Math.round(rect.height)),
  };
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);
  const visible = await ensureForeground(tabId, tab.windowId);
  if (!visible) throw new Error("页面在后台，浏览器停止绘制；请保持标签页在前台后重试");

  const cdp = new CdpSession(tabId);
  await cdp.attach();
  try {
    const shot = await cdp.captureBlock({
      x: clipCss.x,
      y: clipCss.y,
      width: clipCss.width,
      height: clipCss.height,
      scale: 1, // 恒 1:1
    });
    return {
      id: `r${Date.now().toString(36)}`,
      base64: shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1),
      mime: "image/png",
      width: shot.bitmapWidth,
      height: shot.bitmapHeight,
      bytes: Math.round((shot.dataUrl.length * 3) / 4),
      frames: 1,
      quality: 1,
      cssWidth: clipCss.width,
      cssHeight: clipCss.height,
      format: "png",
      jpegQuality: 0.92,
      title: (tab && tab.title) || "",
      url: (tab && tab.url) || "",
      mode: label,
      createdAt: new Date().toISOString(),
    };
  } finally {
    await cdp.detach();
  }
}

async function captureViewport(tabId) {
  const metrics = await runInPage(tabId, () => ({
    left: 0,
    top: 0,
    width: Math.ceil((window.visualViewport ? visualViewport.width : innerWidth)),
    height: Math.ceil((window.visualViewport ? visualViewport.height : innerHeight)),
  }));
  return captureRegionOfPage(tabId, metrics, "viewport");
}

/* ───────────────────────────── 预览页 / 提示 ───────────────────────────── */

/** PDF / 区域截图也写进 IndexedDB，预览页按 id 读取（不依赖 SW 生命周期） */
async function persistSession(session) {
  if (!session || !session.base64) return session;
  const blob = await (await fetch(`data:${session.mime};base64,${session.base64}`)).blob();
  const { base64, ...meta } = session;
  await putSession({ id: session.id, meta: { ...meta, bytes: blob.size }, blob });
  return meta;
}

async function openViewer(session) {
  await persistSession(session);
  await chrome.tabs.create({
    url: chrome.runtime.getURL(`viewer.html?s=${encodeURIComponent(session.id)}`),
    active: true,
  });
}

/** 除整页外，PDF / 区域会话也要能服务给预览页 */
const EXTRA_SESSIONS = new Map();
function stashSession(session) {
  EXTRA_SESSIONS.set(session.id, session);
  while (EXTRA_SESSIONS.size > 3) EXTRA_SESSIONS.delete(EXTRA_SESSIONS.keys().next().value);
}

async function notifyPage(tabId, message, kind) {
  const color = kind === "error" ? "#dc2626" : "#111827";
  await runInPage(
    tabId,
    (text, background) => {
      const pill = document.createElement("div");
      pill.setAttribute("data-fps-pill", "1");
      pill.style.cssText = [
        "position:fixed",
        "left:50%",
        "top:16px",
        "transform:translateX(-50%)",
        "z-index:2147483647",
        "padding:9px 15px",
        "border-radius:999px",
        `background:${background}`,
        "color:#fff",
        "font:13px/1.4 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif",
        "box-shadow:0 6px 20px rgba(0,0,0,.3)",
        "max-width:80vw",
      ].join(";");
      pill.textContent = text;
      document.documentElement.appendChild(pill);
      setTimeout(() => pill.remove(), 5200);
      return true;
    },
    [message, color],
  ).catch(() => {});
}

/* ───────────────────────────── 消息路由 ───────────────────────────── */

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "viewer") return;
  // 先查引擎会话，再查 PDF / 区域会话
  const original = port.onMessage;
  void original;
  serveSessionWithFallback(port);
});

/** 预览页取图：优先引擎会话，其次 PDF / 区域会话 */
function serveSessionWithFallback(port) {
  let streaming = false;
  let closed = false;
  port.onDisconnect.addListener(() => {
    closed = true;
  });
  port.onMessage.addListener(async (message) => {
    if (!message || message.type !== "load" || streaming) return;
    const session = getSession(message.sessionId) || EXTRA_SESSIONS.get(message.sessionId);
    if (!session) {
      port.postMessage({ type: "missing" });
      return;
    }
    streaming = true;
    port.postMessage({
      type: "meta",
      mime: session.mime,
      width: session.width,
      height: session.height,
      bytes: session.bytes,
      quality: session.quality,
      format: session.format,
      jpegQuality: session.jpegQuality,
      frames: session.frames,
      pdf: session.pdf || null,
      cssWidth: session.cssWidth,
      cssHeight: session.cssHeight,
      coverage: session.coverage || null,
      noContentRegions: session.noContentRegions || [],
      incomplete: session.incomplete || null,
      limitation: session.limitation || null,
      regions: session.regions || [],
      fixedRegions: session.fixedRegions || null,
      nativeScale: session.nativeScale || 1,
      downsampled: Boolean(session.downsampled),
      diag: session.diag || null,
      title: session.title,
      url: session.url,
      mode: session.mode,
    });
    const CHUNK = 512 * 1024;
    for (let i = 0; i < session.base64.length; i += CHUNK) {
      if (closed) return;
      port.postMessage({ type: "chunk", data: session.base64.slice(i, i + CHUNK) });
      await new Promise((r) => setTimeout(r, 0));
    }
    port.postMessage({ type: "done" });
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return undefined;

  if (message.type === "PREFLIGHT") {
    (async () => {
      try {
        const probe = await runInPage(message.tabId, probeForPopup);
        sendResponse({ ok: true, probe: probe || null });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === "START_CAPTURE") {
    (async () => {
      const tabId = message.tabId;
      try {
        const granted = await chrome.permissions.contains({ permissions: ["debugger"] });
        if (!granted) {
          sendResponse({ ok: false, error: "需要先在扩展详情里授予调试权限" });
          return;
        }
        sendResponse({ ok: true, started: true });

        let session;
        if (message.mode === "pdf") session = await capturePdf(tabId, message);
        else if (message.mode === "viewport") session = await captureViewport(tabId);
        else session = await captureFullPage(tabId, message);

        await openViewer(session);
        await setBadge(tabId, "✓", "#16a34a");
      } catch (error) {
        const text = String((error && error.message) || error);
        await notifyPage(tabId, `截图失败：${text}`, "error");
        await setBadge(tabId, "!", "#dc2626");
      }
    })();
    return true;
  }

  if (message.type === "START_REGION") {
    (async () => {
      REGION_OPTIONS.set(message.tabId, {
        format: message.format,
        jpegQuality: message.jpegQuality,
      });
      try {
        await chrome.scripting.executeScript({
          target: { tabId: message.tabId },
          files: ["inject/region.js"],
        });
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === "REGION_DONE") {
    (async () => {
      const tabId = sender.tab && sender.tab.id;
      if (!tabId) {
        sendResponse({ ok: false, error: "找不到来源标签页" });
        return;
      }
      try {
        const rect = message.rect;
        const session = await captureRegionOfPage(
          tabId,
          { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
          "region",
        );
        await openViewer(session);
        sendResponse({ ok: true });
      } catch (error) {
        sendResponse({ ok: false, error: String((error && error.message) || error) });
      }
    })();
    return true;
  }

  if (message.type === "EXPORT_DIAGNOSTICS") {
    (async () => {
      const report = exportDiagnostics(message.sessionId, {
        includeBitmaps: Boolean(message.includeBitmaps),
      });
      sendResponse({ ok: Boolean(report), report });
    })();
    return true;
  }

  return undefined;
});

const REGION_OPTIONS = new Map();

async function setBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeText({ tabId, text });
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    setTimeout(() => chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {}), 4000);
  } catch {
    /* ignore */
  }
}

/** 弹窗预检用（只读，自包含） */
function probeForPopup() {
  const de = document.documentElement;
  const body = document.body || {};
  const docScrollH = Math.max(de.scrollHeight, body.scrollHeight || 0);
  const scrollable = docScrollH - de.clientHeight > 40;

  let primary = null;
  if (!scrollable) {
    let scanned = 0;
    let bestArea = 0;
    for (const node of document.querySelectorAll("body *")) {
      if (scanned++ > 4000) break;
      const cs = getComputedStyle(node);
      if (!/(auto|scroll|overlay)/.test(cs.overflowY)) continue;
      if (node.scrollHeight - node.clientHeight < 40) continue;
      const r = node.getBoundingClientRect();
      const area =
        Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) *
        Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
      if (area < innerWidth * innerHeight * 0.15) continue;
      if (area > bestArea) {
        bestArea = area;
        primary = { scrollHeight: node.scrollHeight, clientHeight: node.clientHeight };
      }
    }
  }

  return {
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    documentScrollable: scrollable,
    contentH: scrollable ? docScrollH : primary ? primary.scrollHeight : Math.max(docScrollH, innerHeight),
    hasElementScroller: Boolean(primary),
    scrollerClientHeight: primary ? primary.clientHeight : innerHeight,
    contentW: Math.max(de.scrollWidth, body.scrollWidth || 0, innerWidth),
  };
}

/* 自测入口 */
globalThis.__fps = {
  getDiagnostics: (sessionId) => exportDiagnostics(sessionId, {}),
  rawDiagnostics: (sessionId) => getDiagnostics(sessionId),
  captureFullPage,
  captureViewport,
  capturePdf,
  resolveOutputScale,
  bufferToBase64,
  measureImage,
};
