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

import { settleProbe } from "./layout-probe.js";
import { captureNativeDocument, engineName as nativeEngine } from "./native-document.js";
import { captureScroll2D, probe2D, engineName as regionEngine } from "./scroll-2d.js";
import { planComposition, renderComposition, resolveOutputScale, verifyBitmap, LIMITS } from "./geometry.js";
import { activateTab, ensureForeground, runInPage, measureImage, blobToBase64 } from "./cdp.js";
import { putSession, getSession as readSession, listSessions } from "./session-store.js";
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

/** 对 base64 PNG 载荷计算 SHA-256（取前 16 位十六进制），供图像 Replay 校验 */
async function sha256Hex(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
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
/**
 * 引擎选择（Native First）
 *
 *   1. 文档本身可滚 → 原生文档引擎（PoC A 路径）。**小容器不得劫持整页截图。**
 *   2. 文档不可滚，且存在「主内容容器」（评分达标）→ 区域引擎（实验性，会给出限制提示）
 *   3. 其余 → 原生文档引擎（单块），并标注限制
 *
 * 评分（不是绝对规则，只用于排序/候选）：
 *   score = 可见面积比 × 2 + min(溢出 / 视口高, 1)
 */
/**
 * 区域评分（R06）：多信号加权，任何单一阈值都不作为绝对条件。
 *   area     可见面积占视口比
 *   overflow 溢出量 / 视口尺寸（取横纵较大者）
 *   ink      容器内文本/媒体元素数（说明承载内容）
 *   centered 是否贴近视口中心（主内容通常在中间）
 * qualifies 需要**至少 2 个**信号达标，而不是"面积必须 ≥40%"。
 */
export function scoreRegion(region, vw, vh) {
  const r = region.rect || {};
  const visW = Math.max(0, Math.min((r.left || 0) + (r.width || 0), vw) - Math.max(r.left || 0, 0));
  const visH = Math.max(0, Math.min((r.top || 0) + (r.height || 0), vh) - Math.max(r.top || 0, 0));
  const areaRatio = (visW * visH) / Math.max(1, vw * vh);
  const overflowRatio = Math.min(
    1,
    Math.max((region.scrollHeight - region.clientHeight) / Math.max(1, vh), (region.scrollWidth - region.clientWidth) / Math.max(1, vw)),
  );
  const ink = region.ink || 0;
  const centerX = (r.left || 0) + (r.width || 0) / 2;
  const centerY = (r.top || 0) + (r.height || 0) / 2;
  const centered = Math.abs(centerX - vw / 2) < vw * 0.35 && Math.abs(centerY - vh / 2) < vh * 0.35;

  const signals = {
    area: areaRatio >= 0.35,
    overflow: overflowRatio >= 0.35,
    ink: ink >= 3,
    centered,
  };
  const hit = Object.values(signals).filter(Boolean).length;

  return {
    areaRatio,
    overflowRatio,
    ink,
    signals,
    score: areaRatio * 1.5 + overflowRatio * 1.2 + Math.min(1, ink / 20) * 0.6 + (centered ? 0.4 : 0),
    // 至少两个信号成立才算「主内容容器」
    qualifies: hit >= 2 && overflowRatio >= 0.2,
  };
}

export function chooseEngine(probe) {
  const vw = probe.vw || 1;
  const vh = probe.vh || 1;
  const scored = (probe.regions || []).map((r) => ({ region: r, ...scoreRegion(r, vw, vh) }));
  scored.sort((a, b) => b.score - a.score);
  const best = scored[0] || null;

  // 横向溢出的容器：本阶段不处理（下一阶段），但必须显式提示，不能静默裁切
  const horizontalOnly = (probe.regions || []).find(
    (r) => r.scrollWidth - r.clientWidth > 40 && scoreRegion(r, vw, vh).areaRatio >= 0.4,
  );

  const docScrollable = Boolean(probe.document.scrollableY || probe.document.scrollableX);
  if (docScrollable) {
    const note =
      best && best.areaRatio >= 0.08
        ? `；另有 ${scored.length} 个局部滚动容器（最大占视口 ${(best.areaRatio * 100).toFixed(0)}%），不劫持整页截图`
        : "";
    return {
      engine: nativeEngine,
      reason: `文档可滚动 → 原生整页截图（Page.captureScreenshot）${note}`,
      mode: "document",
      limitation: horizontalOnly
        ? `页面存在横向溢出的容器（内容宽 ${horizontalOnly.scrollWidth}px > 可见 ${horizontalOnly.clientWidth}px）：` +
          "本阶段不处理横向滚动，右侧可能被裁切（下一阶段范围）"
        : null,
    };
  }

  if (best && best.qualifies) {
    return {
      engine: regionEngine,
      reason:
        `文档不可滚，主内容在容器内（占视口 ${(best.areaRatio * 100).toFixed(0)}%、` +
        `溢出 ${best.region.scrollHeight - best.region.clientHeight}px）→ 区域引擎（实验性）`,
      mode: "region",
      limitation: "内部滚动容器路径尚未通过验收：跨容器/固定元素等复杂组合可能不完整",
    };
  }

  const docFitsViewport = probe.document.height <= probe.vh + 4;
  if (docFitsViewport) {
    return {
      engine: nativeEngine,
      reason: "页面内容在视口内 → 原生单块截图",
      mode: "document",
    };
  }
  const hiddenOverflow = (probe.regions || []).some((r) => r.scrollHeight - r.clientHeight > 40);
  return {
    engine: nativeEngine,
    reason: "文档不可滚且没有达标的主内容容器 → 原生单块截图（可能只包含首屏）",
    mode: "document",
    limitation: hiddenOverflow
      ? "检测到未达标的溢出容器，结果可能只包含首屏；该路径属下一阶段范围"
      : "文档不可滚且内容超出一屏，可能只包含首屏",
  };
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
    let probe = await runInPage(tabId, probe2D);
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

    /* R04：先做一次稳定等待，再重新探测 —— 异步渲染（mermaid、图表、懒加载）
     * 会改变高度与容器结构，用首帧结构选引擎会选错。 */
    const before = { h: probe.document.height, regions: (probe.regions || []).length };
    await runInPage(tabId, settleProbe, [1200]).catch(() => {});
    const reprobed = await runInPage(tabId, probe2D).catch(() => null);
    if (reprobed) {
      const changed =
        Math.abs(reprobed.document.height - before.h) > 4 ||
        reprobed.regions.length !== before.regions;
      probe = reprobed;
      if (diag) diag.reprobe = { changed, before, after: { h: probe.document.height, regions: (probe.regions || []).length } };
    }

    const selection = chooseEngine(probe);
    const { engine, reason } = selection;
    diag.engine = engine;
    diag.engineReason = reason;
    diag.mode = selection.mode;
    markTiming(diag, "probe", Date.now() - startedAt);

    if (!(await ensureForeground(tabId, tab.windowId))) {
      throw new Error("页面被切到后台（或最小化），浏览器停止绘制。请保持该标签页在前台后重试。");
    }

    ctx.startedAt = Date.now();
    const captured =
      engine === nativeEngine
        ? await captureNativeDocument(tabId, probe, ctx)
        : await captureScroll2D(tabId, probe, ctx);

    if (selection.limitation) {
      noteDegradation(diag, selection.limitation, { engine: selection.mode });
      captured.limitation = selection.limitation;
    }

    const t2 = Date.now();
    const session = await composeSession({ tabId, captured, diag, options });

    /* 诊断模式（默认关闭）：把原始帧与合成计划一起挂到会话上，
     * 供图像级 Replay 做像素复算。不写入正式导出。 */
    /* 会话持久化到 IndexedDB：SW 重启也不会丢（此前超长页会报「数据已过期」）。
     * 存 Blob（图片/PDF 字节）+ meta，不再把 base64 留在内存与消息里。 */
    const { base64: rawBase64, ...metaOnly } = session;
    const blob =
      session._blob ||
      (rawBase64 ? await (await fetch(`data:${session.mime};base64,${rawBase64}`)).blob() : null);
    if (blob) {
      await putSession({ id: session.id, meta: { ...metaOnly, bytes: blob.size, mime: session.mime }, blob });
    }
    delete session._blob;

    if (options.debugBundle) {
      const bundleFrames = [];
      for (const f of captured.frames || []) {
        const png = String(f.dataUrl).slice(String(f.dataUrl).indexOf(",") + 1);
        bundleFrames.push({
          id: f.id,
          cssX: f.cssX || 0,
          cssY: f.cssY || 0,
          cssWidth: f.cssWidth,
          cssHeight: f.cssHeight,
          bitmapWidth: f.bitmapWidth,
          bitmapHeight: f.bitmapHeight,
          // 真实 SHA-256（解码后的 PNG 字节），与图像 Replay 工具一致
          sha: await sha256Hex(png),
          png,
        });
      }
      session.bundle = {
        engine: diag.engine,
        frames: bundleFrames,
        plan: session.composition
          ? { canvasW: session.composition.canvasW, canvasH: session.composition.canvasH, ops: session.composition.ops || [] }
          : { canvasW: session.width, canvasH: session.height, ops: [] },
      };
    }
    markTiming(diag, "compose", Date.now() - t2);
    markTiming(diag, "total", Date.now() - startedAt);

    finishDiagnostics(diag, {
      output: { width: session.width, height: session.height, bytes: session.bytes, mime: session.mime },
      coverage: session.coverage,
      composition: session.composition,
    });

    if (!options.returnBase64) {
      delete session.base64;
    }

    session.diag = {
      sessionId: diag.sessionId,
      engineReason: diag.engineReason,
      mode: diag.mode || null,
      engine: diag.engine,
      coordinateSystem: diag.coordinateSystem || null,
      structure: diag.structure || null,
      stability: diag.stability || null,
      regions: diag.regions || [],
      frames: diag.frames || [],
      plan: diag.plan || [],
      composition: diag.composition || null,
      coverage: diag.coverage || session.coverage || null,
      gaps: session.composition ? session.composition.gaps : [],
      overlaps: session.composition ? session.composition.overlaps : [],
      notes: session.composition ? session.composition.notes : [],
      degradation: diag.degradation,
      errors: diag.errors,
      timings: diag.timings,
      limitation: session.limitation || null,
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

  /* 单块原生截图：直接返回浏览器给的 PNG 字节，零二次编码（Native First 要求）。 */
  if (captured.single && captured.rawBase64) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const base64 = captured.rawBase64;
    return {
      id: `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
      base64,
      mime: "image/png",
      width: frames[0].bitmapWidth,
      height: frames[0].bitmapHeight,
      bytes: Math.round((captured.rawBase64.length * 3) / 4),
      quality: captured.pixelScale,
      qualityRequested: 1,
      qualityReduced: false,
      frames: 1,
      cssWidth,
      cssHeight,
      coverage: { covered: cssHeight, contentHeight: cssHeight, gaps: 0, regions: [] },
      composition: { canvasW: frames[0].bitmapWidth, canvasH: frames[0].bitmapHeight, single: true, gaps: [], overlaps: [], notes: [] },
      regions: [],
      noContentRegions: [],
      incomplete: captured.stability && captured.stability.stable === false ? {
        reason: "页面未在预算内达到稳定状态（可能仍在渲染）",
        covered: cssHeight,
        contentHeight: cssHeight,
      } : null,
      limitation: captured.limitation || null,
      stability: captured.stability || null,
      nativeScale: captured.pixelScale,
      downsampled: false,
      format: options.format === "jpeg" ? "jpeg" : "png",
      jpegQuality: Math.min(1, Math.max(0.3, Number(options.jpegQuality) || 0.92)),
      title: (tab && tab.title) || "",
      url: (tab && tab.url) || "",
      mode: "full",
      createdAt: new Date().toISOString(),
    };
  }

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
      sourceCss: f.sourceCss || null,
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
    // 禁止「缺 id 就回退第一帧」：那会把别的帧内容画到错误坐标（历史缺陷）
    const frame = byId.get(op.frameId);
    if (!frame) throw new Error(`合成失败：找不到 frameId=${op.frameId} 的帧（拒绝回退到第一帧）`);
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
    stability: captured.stability || null,
    limitation: captured.limitation || null,
    incomplete: captured.incomplete || null,
    composition: {
      canvasW: plan.canvasW,
      canvasH: plan.canvasH,
      outScale: plan.outScale,
      gaps: plan.gaps,
      overlaps: plan.overlaps,
      notes: plan.notes,
      coveredCssHeight: plan.coveredCssHeight,
      // 供诊断/Replay 使用的合成操作（紧凑格式）
      ops: plan.ops.map((o) => ({ frameId: o.frameId, src: o.src, dest: o.dest, cssY: o.cssY, cssX: o.cssX })),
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
