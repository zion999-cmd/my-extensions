/**
 * capture-controller.js — 引擎选择、生命周期与异常处理（P0-05）
 *
 * 职责：
 *   1. 探测页面结构（只读）
 *   2. 选择引擎：document 可滚 → cdp-blocks；主内容在内部容器 → scroll-element
 *   3. 执行截取 → 统一走 compositor 归一化合成
 *   4. 无论成功/失败/取消，都还原页面（滚动位置、注入样式、滚动条）
 *   5. 产出会话对象（给预览页）与结构化诊断
 */

import { probeRegions } from "./layout-probe.js";
import { captureDocument, engineName as cdpEngine } from "./cdp-engine.js";
import { captureRegions, engineName as regionEngine } from "./region-engine.js";
import { planComposition, renderComposition, resolveOutputScale, verifyBitmap, LIMITS } from "./geometry.js";
import { activateTab, ensureForeground, runInPage, measureImage, blobToBase64 } from "./cdp.js";
import {
  createDiagnostics,
  finishDiagnostics,
  markTiming,
  noteDegradation,
  noteError,
} from "./diagnostics.js";

/** 会话（给预览页用） */
const SESSIONS = new Map();
const SESSION_LIMIT = 3;
const CHUNK_SIZE = 512 * 1024;

export function getSession(sessionId) {
  return SESSIONS.get(sessionId) || null;
}

function rememberSession(session) {
  SESSIONS.set(session.id, session);
  while (SESSIONS.size > SESSION_LIMIT) SESSIONS.delete(SESSIONS.keys().next().value);
  return session;
}

/**
 * 选择引擎。返回 { engine, reason }
 *   - document.scrollable           → cdp-blocks（一次成型，无接缝）
 *   - 主内容在内部滚动容器里         → scroll-element（真实滚动）
 *   - 都不满足（内容在视口内）       → cdp-blocks（单块）
 */
export function chooseEngine(probe) {
  // 页面上存在「内容被裁/可滚的容器」→ 区域引擎（能保住左右分栏、固定元素只出现一次）
  if (probe.regions && probe.regions.length > 0) {
    return {
      engine: regionEngine,
      reason: `检测到 ${probe.regions.length} 个滚动区域：采集整页基准 + 逐区域真实滚动（保留完整横向布局）`,
    };
  }
  if (probe.document.scrollable) {
    return { engine: cdpEngine, reason: "document 可滚动且无独立滚动容器：clip 分块一次成型" };
  }
  return { engine: cdpEngine, reason: "页面内容在视口内：单块截取" };
}

/**
 * 整页截图主流程。
 * @returns 会话对象 { id, base64, mime, width, height, ... , diag }
 */
export async function captureFullPage(tabId, options = {}) {
  const tab = await chrome.tabs.get(tabId);
  await activateTab(tab);

  const version = chrome.runtime.getManifest().version;
  const diag = createDiagnostics({
    tabId,
    url: tab.url,
    title: tab.title,
    engine: "pending",
    version,
    chromeVersion: navigator.userAgent,
  });

  const cleanups = [];
  const ctx = {
    diag,
    options,
    markPrepared: (fn) => cleanups.push(fn),
    rememberScroll: (pos) => {
      diag.initialScroll = pos;
    },
  };

  const startedAt = Date.now();
  try {
    const probe = await runInPage(tabId, probeRegions);
    if (!probe) throw new Error("无法探测页面结构");
    const zoom = await chrome.tabs.getZoom(tabId).catch(() => null);
    diag.structure = {
      viewport: { w: probe.vw, h: probe.vh },
      dpr: probe.dpr,
      browserZoom: zoom, // 只作诊断，禁止参与几何计算
      document: probe.document,
      regions: probe.regions,
      fixed: probe.fixed,
    };

    const { engine, reason } = chooseEngine(probe);
    diag.engine = engine;
    diag.engineReason = reason;
    markTiming(diag, "probe", Date.now() - startedAt);

    if (!(await ensureForeground(tabId, tab.windowId))) {
      throw new Error("页面被切到后台（或最小化），浏览器停止绘制。请保持该标签页在前台后重试。");
    }

    ctx.startedAt = Date.now();
    const captured =
      engine === cdpEngine
        ? await captureDocument(tabId, probe, ctx)
        : await captureRegions(tabId, probe, ctx);

    const t2 = Date.now();
    const session = await composeSession({ tabId, captured, diag, options });
    markTiming(diag, "compose", Date.now() - t2);
    markTiming(diag, "total", Date.now() - startedAt);

    finishDiagnostics(diag, {
      output: { width: session.width, height: session.height, bytes: session.bytes, mime: session.mime },
      coverage: session.coverage,
      composition: session.composition,
    });

    session.diag = {
      sessionId: diag.sessionId,
      engineReason: diag.engineReason,
      coverage: diag.coverage,
      gaps: session.composition ? session.composition.gaps : [],
      overlaps: session.composition ? session.composition.overlaps : [],
      notes: session.composition ? session.composition.notes : [],
      degradation: diag.degradation,
    };

    return rememberSession(session);
  } catch (error) {
    noteError(diag, error);
    finishDiagnostics(diag, {});
    throw error;
  } finally {
    // 逆序还原所有注入/位置改动
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {
        /* 还原失败不应覆盖原始异常 */
      }
    }
    try {
      await runInPage(tabId, readScroll);
    } catch {
      /* 页面可能已关闭 */
    }
  }
}

/** 合成：统一走 geometry.planComposition + renderComposition（单块/多块同一算法） */
async function composeSession({ tabId, captured, diag, options }) {
  const { frames, cssWidth, cssHeight, outScale } = captured;
  if (!frames.length) throw new Error("没有截到任何画面");

  // 给每帧一个稳定 id：合成时按 id 取位图，绝不依赖数组下标（下标会被排序打乱）
  const identified = frames.map((f, i) => ({ ...f, id: f.id != null ? f.id : i }));

  const plan = planComposition({
    frames: identified.map((f) => ({
      id: f.id,
      // 不能丢 cssX / cssWidth：横向分栏、多趟都靠它们定位
      cssX: f.cssX || 0,
      cssY: f.cssY || 0,
      cssWidth: f.cssWidth || cssWidth,
      cssHeight: f.cssHeight,
      bitmapWidth: f.bitmapWidth,
      bitmapHeight: f.bitmapHeight,
      pixelScale: f.pixelScale,
      regionId: f.regionId || "main",
      layer: f.layer || 0,
      extractCss: f.extractCss || null,
    })),
    cssWidth,
    totalCssHeight: cssHeight,
    outScale,
    limits: LIMITS,
  });

  if (diag) {
    diag.composition = {
      canvas: { w: plan.canvasW, h: plan.canvasH },
      outScale: plan.outScale,
      opCount: plan.ops.length,
      gaps: plan.gaps,
      overlaps: plan.overlaps,
      notes: plan.notes,
      coveredCssHeight: plan.coveredCssHeight,
      requestedCssHeight: cssHeight,
    };
    for (const frame of frames) {
      const v = verifyBitmap({
        bitmapWidth: frame.bitmapWidth,
        bitmapHeight: frame.bitmapHeight,
        cssWidth,
        cssHeight: frame.cssHeight,
        pixelScale: frame.pixelScale,
      });
      if (!v.ok) {
        noteDegradation(diag, "位图与 CSS 尺寸比例不一致", {
          cssY: frame.cssY,
          measuredX: Number(v.sx.toFixed(3)),
          measuredY: Number(v.sy.toFixed(3)),
          expected: v.expected,
        });
      }
    }
  }

  // 按 frameId 取位图（稳定映射）
  const byId = new Map(identified.map((f) => [f.id, f]));
  const blob = await renderComposition(plan, async (op) => {
    const frame = byId.get(op.frameId) || identified[0];
    const res = await fetch(frame.dataUrl);
    return createImageBitmap(await res.blob());
  });

  const base64 = await blobToBase64(blob);
  const size = await measureImage(`data:image/png;base64,${base64}`);
  const tab = await chrome.tabs.get(tabId).catch(() => null);

  return {
    id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    base64,
    mime: "image/png",
    width: size.width,
    height: size.height,
    bytes: blob.size,
    quality: plan.outScale,
    qualityRequested: 1,
    qualityReduced: plan.outScale < 0.999,
    frames: frames.length,
    cssWidth,
    cssHeight,
    coverage: {
      y: plan.coverage ? plan.coverage.y : cssHeight,
      regions: plan.regions || [],
      gaps: plan.gaps.length,
    },
    composition: {
      canvasW: plan.canvasW,
      canvasH: plan.canvasH,
      outScale: plan.outScale,
      gaps: plan.gaps,
      overlaps: plan.overlaps,
      notes: plan.notes,
      coveredCssHeight: plan.coveredCssHeight,
    },
    noContentRegions: captured.noContentRegions || [],
    incomplete: captured.incomplete || null,
    regions: captured.regions || [],
    fixedRegions: captured.fixed || null,
    nativeScale: captured.pixelScale || 1,
    downsampled: plan.outScale < (captured.pixelScale || 1) - 1e-6,
    container: captured.container || null,
    format: options.format === "jpeg" ? "jpeg" : "png",
    jpegQuality: Math.min(1, Math.max(0.3, Number(options.jpegQuality) || 0.92)),
    title: (tab && tab.title) || "",
    url: (tab && tab.url) || "",
    mode: "full",
    createdAt: new Date().toISOString(),
  };
}

/** 预览页通过 port 分块拉取图像 */
export function serveSession(port) {
  let streaming = false;
  let closed = false;
  port.onDisconnect.addListener(() => {
    closed = true;
  });
  port.onMessage.addListener(async (message) => {
    if (!message || message.type !== "load" || streaming) return;
    const session = SESSIONS.get(message.sessionId);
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
      cssWidth: session.cssWidth,
      cssHeight: session.cssHeight,
      coverage: session.coverage,
      noContentRegions: session.noContentRegions,
      incomplete: session.incomplete,
      diag: session.diag,
      title: session.title,
      url: session.url,
      mode: session.mode,
    });
    for (let i = 0; i < session.base64.length; i += CHUNK_SIZE) {
      if (closed) return;
      port.postMessage({ type: "chunk", data: session.base64.slice(i, i + CHUNK_SIZE) });
      await new Promise((r) => setTimeout(r, 0));
    }
    port.postMessage({ type: "done" });
  });
}
