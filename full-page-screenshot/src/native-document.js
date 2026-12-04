/**
 * native-document.js — 原生文档截屏（Native First，第一阶段主线）
 *
 * 由 PoC A（research/screenshot-poc/poc-a-cdp）产品化而来，原则：
 *   1. 只用 CDP 原生能力：Page.getLayoutMetrics + Page.captureScreenshot
 *   2. 单块能装下时**直接返回原始 PNG**，不做 Canvas 二次编码
 *   3. 只有超过安全尺寸才分块，分块才需要合成
 *   4. 不改页面 zoom / viewport / 布局
 *   5. 稳定判定需要多次采样（≥3 次一致 + 时间跨度），不是一次测量
 */

import { planBlocks, resolveOutputScale, planComposition, renderComposition, LIMITS } from "./geometry.js";
import { CdpSession, runInPage, ensureForeground } from "./cdp.js";
import { markTiming, noteDegradation, noteError } from "./diagnostics.js";

export const engineName = "native-document";

/** 单块安全上限（设备像素）：超过就分块。16384 是实测的重复阈值，留一半余量。 */
const SAFE_SINGLE_DEVICE_PX = 8192;
/** 稳定判定：连续一致采样次数与最小时间跨度 */
const STABLE_SAMPLES = 3;
const STABLE_SPAN_MS = 600;
const STABLE_BUDGET_MS = 9000;

/* ─────────────────────── 页面侧（自包含） ─────────────────────── */

/** 一次测量：文档尺寸 + 字体/图片就绪情况 */
export function sampleLayout() {
  const de = document.documentElement;
  const body = document.body || {};
  const images = Array.from(document.images || []);
  const pendingImages = images.filter((img) => {
    if (img.complete) return false;
    return Boolean(img.currentSrc || img.src || img.getAttribute("srcset"));
  }).length;
  return {
    width: Math.max(de.scrollWidth, body.scrollWidth || 0, window.innerWidth),
    height: Math.max(de.scrollHeight, body.scrollHeight || 0, window.innerHeight),
    vw: window.innerWidth,
    vh: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
    pendingImages,
    fontsReady: !document.fonts || document.fonts.status === "loaded",
    scrollY: window.scrollY,
  };
}

/** 复位滚动位置（截图前必须回到顶部，否则 clip 的 y=0 与可见内容不一致） */
export function scrollToTop() {
  const prev = { x: window.scrollX, y: window.scrollY };
  window.scrollTo(0, 0);
  return prev;
}

export function restoreScrollPos(prev) {
  if (!prev) return true;
  window.scrollTo(prev.x || 0, prev.y || 0);
  return true;
}

/** 隐藏滚动条（像素级美化，可逆；不改布局尺寸） */
export function hideScrollbars() {
  if (document.querySelector("[data-fps-style='scrollbar']")) return true;
  const style = document.createElement("style");
  style.setAttribute("data-fps-style", "scrollbar");
  style.textContent =
    "html,body{scrollbar-width:none !important}" +
    "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}";
  document.documentElement.appendChild(style);
  return true;
}

export function removeInjected() {
  document.querySelectorAll("[data-fps-style]").forEach((n) => n.remove());
  document.querySelectorAll("[data-fps-pill]").forEach((n) => n.remove());
  return true;
}

export function showPill(message) {
  let pill = document.querySelector("[data-fps-pill]");
  if (!pill) {
    pill = document.createElement("div");
    pill.setAttribute("data-fps-pill", "1");
    pill.style.cssText = [
      "position:fixed",
      "left:50%",
      "top:16px",
      "transform:translateX(-50%)",
      "z-index:2147483647",
      "pointer-events:none",
      "padding:8px 14px",
      "border-radius:999px",
      "background:rgba(17,24,39,.92)",
      "color:#f9fafb",
      "font:13px/1.4 -apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif",
      "box-shadow:0 6px 20px rgba(0,0,0,.3)",
      "white-space:nowrap",
    ].join(";");
    document.documentElement.appendChild(pill);
  }
  pill.textContent = message;
  return true;
}

export function setPillVisible(visible) {
  const pill = document.querySelector("[data-fps-pill]");
  if (pill) pill.style.visibility = visible ? "visible" : "hidden";
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(true);
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, 150);
  });
}

/* ─────────────────────── 主流程 ─────────────────────── */

/**
 * 等待渲染稳定：多次采样一致 + 字体就绪 + 无待加载图片。
 * 超时也必须返回**真实状态**，不能假装完整。
 */
async function waitForStable(tabId, diag) {
  const started = Date.now();
  const samples = [];
  let last = null;
  let consistent = 0;

  while (Date.now() - started < STABLE_BUDGET_MS) {
    const s = await runInPage(tabId, sampleLayout);
    if (!s) break;
    samples.push({ t: Date.now(), h: s.height, w: s.width, pending: s.pendingImages, fonts: s.fontsReady });

    const same = last && last.height === s.height && last.width === s.width;
    const idle = s.pendingImages === 0 && s.fontsReady;
    if (same && idle) {
      consistent += 1;
      if (consistent >= STABLE_SAMPLES && Date.now() - started >= STABLE_SPAN_MS) {
        if (diag) diag.stability = { stable: true, samples: samples.length, ms: Date.now() - started, timeline: samples };
        return { stable: true, sample: s, timeline: samples };
      }
    } else {
      consistent = 0;
    }
    last = s;
    await new Promise((r) => setTimeout(r, 160));
  }

  if (diag) {
    diag.stability = {
      stable: false,
      reason: "等待稳定超时（页面可能仍在渲染或持续变化）",
      ms: Date.now() - started,
      timeline: samples,
    };
    noteDegradation(diag, "页面未在预算内达到稳定状态，结果可能不完整", { samples: samples.length });
  }
  return { stable: false, sample: last, timeline: samples };
}

/** 用一次小面积截图校准 clip.scale（不假设 scale 与 dpr 的关系） */
async function calibrateScale(cdp, cssW, cssH, dpr) {
  const probeW = Math.max(32, Math.min(320, cssW));
  const probeH = Math.max(32, Math.min(240, cssH));
  const shot = await cdp.captureBlock({ x: 0, y: 0, width: probeW, height: probeH, scale: 1 });
  const measuredAtScale1 = shot.bitmapWidth / probeW;
  return {
    probe: { cssW: probeW, cssH: probeH, bitmap: shot.bitmapWidth },
    measuredAtScale1,
    // 目标倍率：原生密度。若平台返回的位图已含 dpr，则 scale=1 时 measured≈dpr。
    // 实测比例与 dpr 若有偏差（<2% 视为一致），以实测为准。
    chosenScale: Math.max(1, Number((dpr / (measuredAtScale1 || 1)).toFixed(3))),
    // 预测的「位图/css」倍率：由实测校准得出，后续所有设备像素推算都用它（R01）
    predictedBitmapScale: Number(((measuredAtScale1 || 1) * Math.max(1, dpr / (measuredAtScale1 || 1))).toFixed(3)),
    note:
      Math.abs(measuredAtScale1 - dpr) / dpr < 0.02
        ? "scale=1 时位图已等于原生密度，clip.scale 取 1"
        : `scale=1 时位图比 dpr 小 ${(dpr / measuredAtScale1).toFixed(2)} 倍，clip.scale 用实测值`,
  };
}

/**
 * 原生文档截屏。
 * @returns {{ frames, cssWidth, cssHeight, pixelScale, outScale, single, notes }}
 */
export async function captureNativeDocument(tabId, probe, ctx) {
  const { diag } = ctx;
  const tab = await chrome.tabs.get(tabId);
  const ensure = await ensureForeground(tabId, tab.windowId);
  if (!ensure) throw new Error("页面在后台或已最小化，浏览器停止绘制；请保持标签页在前台后重试");

  const scrollStart = await runInPage(tabId, scrollToTop).catch(() => null);
  ctx.markPrepared(async () => {
    runInPage(tabId, restoreScrollPos, [scrollStart]).catch(() => {});
    runInPage(tabId, removeInjected).catch(() => {});
  });
  await runInPage(tabId, hideScrollbars);

  const t0 = Date.now();
  const stability = await waitForStable(tabId, diag);
  markTiming(diag, "stabilize", Date.now() - t0);

  const cdp = new CdpSession(tabId);
  await cdp.attach();
  try {
    const metrics = await cdp.layoutMetrics();
    const css = metrics.cssContentSize || metrics.contentSize;
    const cssWidth = Math.max(1, Math.ceil(css.width));
    const cssHeight = Math.max(1, Math.ceil(css.height));
    const dpr = Math.max(1, (stability.sample && stability.sample.dpr) || probe.dpr || 1);

    const calibrated = await calibrateScale(cdp, cssWidth, cssHeight, dpr);
    if (diag) {
      diag.coordinateSystem = {
        note: "Native First：clip.scale 由实测位图校准，输出保留原生像素",
        cssWidth,
        cssHeight,
        dpr,
        probeScale1: calibrated.measuredAtScale1,
        captureScale: calibrated.chosenScale,
        calibration: calibrated.note,
      };
    }

    // 用预测位图倍率（而不是 clip.scale）推算设备像素（R01）
    const predicted = calibrated.predictedBitmapScale;
    const deviceH = cssHeight * predicted;
    const deviceW = cssWidth * predicted;
    const singleFits = deviceH <= SAFE_SINGLE_DEVICE_PX && deviceW <= LIMITS.maxCanvasDim;

    await runInPage(tabId, showPill, [
      singleFits ? "整页截取中…" : `整页较长，分块截取（约 ${Math.ceil(deviceH / SAFE_SINGLE_DEVICE_PX)} 块）…`,
    ]);
    await runInPage(tabId, setPillVisible, [false]);

    /* ── 单块：直接返回原始 PNG（零二次编码） ── */
    if (singleFits) {
      const shot = await cdp.captureBlock({
        x: 0,
        y: 0,
        width: cssWidth,
        height: cssHeight,
        scale: calibrated.chosenScale,
      });
      const expectedW = Math.round(cssWidth * predicted);
      const expectedH = Math.round(cssHeight * predicted);
      /* R02：位图尺寸异常时不能只记日志就当成功。
       * 用「实际位图 / 预测倍率」反推真实覆盖的 CSS 高度，验证是否覆盖整页；
       * 覆盖不足则明确记为 incomplete，而不是返回完整状态。 */
      const coveredCssH = shot.bitmapHeight / predicted;
      const coveredCssW = shot.bitmapWidth / predicted;
      const sizeMismatch = Math.abs(shot.bitmapWidth - expectedW) > 1 || Math.abs(shot.bitmapHeight - expectedH) > 1;
      const coverageShort = cssHeight - coveredCssH > 2 || cssWidth - coveredCssW > 2;
      if (sizeMismatch || coverageShort) {
        if (diag) {
          noteDegradation(diag, "单块位图与预期尺寸不符", {
            expected: { w: expectedW, h: expectedH },
            actual: { w: shot.bitmapWidth, h: shot.bitmapHeight },
            coveredCss: { w: Math.round(coveredCssW), h: Math.round(coveredCssH) },
            requestedCss: { w: cssWidth, h: cssHeight },
          });
        }
      }
      if (coverageShort && diag) {
        diag.incomplete = {
          reason: "单块截图未覆盖请求的页面范围（位图小于预期）",
          coveredCss: { w: Math.round(coveredCssW), h: Math.round(coveredCssH) },
          requestedCss: { w: cssWidth, h: cssHeight },
        };
      }
      if (diag) {
        diag.frames.push({
          kind: "native-single",
          clip: shot.clip,
          bitmap: { w: shot.bitmapWidth, h: shot.bitmapHeight },
          ms: shot.ms,
        });
        markTiming(diag, "captureSingle", shot.ms);
      }
      return {
        frames: [
          {
            id: 0,
            cssX: 0,
            cssY: 0,
            cssWidth,
            cssHeight,
            bitmapWidth: shot.bitmapWidth,
            bitmapHeight: shot.bitmapHeight,
            dataUrl: shot.dataUrl,
            pixelScale: shot.bitmapWidth / cssWidth,
          },
        ],
        cssWidth,
        cssHeight,
        pixelScale: shot.bitmapWidth / cssWidth,
        outScale: shot.bitmapWidth / cssWidth,
        single: true,
        rawBase64: shot.dataUrl.slice(shot.dataUrl.indexOf(",") + 1),
        stability: { stable: stability.stable },
        incomplete: diag ? diag.incomplete || null : null,
        calibrated,
        notes: diag ? diag.degradation.map((d) => d.reason) : [],
      };
    }

    /* ── 超长：分块（按设备像素规划） ── */
    const { outScale, downsampled, boundedBy } = resolveOutputScale({
      cssWidth,
      cssHeight,
      nativePixelScale: predicted,
      limits: LIMITS,
    });
    if (downsampled) {
      noteDegradation(diag, `容量降级（${boundedBy}）`, { from: predicted, to: outScale });
    }
    const blocks = planBlocks({
      cssHeight,
      cssWidth,
      pixelScale: predicted,
      maxDevicePx: SAFE_SINGLE_DEVICE_PX,
    });
    if (diag) diag.plan = blocks.map((b) => ({ cssY: b.cssY, cssHeight: b.cssHeight, scale: calibrated.chosenScale }));

    const frames = [];
    for (let i = 0; i < blocks.length; i++) {
      await runInPage(tabId, showPill, [`分块截取 ${i + 1}/${blocks.length}…`]);
      await runInPage(tabId, setPillVisible, [false]);
      const shot = await cdp.captureBlock({
        x: 0,
        y: blocks[i].cssY,
        width: cssWidth,
        height: blocks[i].cssHeight,
        scale: calibrated.chosenScale,
      });
      await runInPage(tabId, setPillVisible, [true]);
      frames.push({
        id: i,
        cssX: 0,
        cssY: blocks[i].cssY,
        cssWidth,
        cssHeight: blocks[i].cssHeight,
        bitmapWidth: shot.bitmapWidth,
        bitmapHeight: shot.bitmapHeight,
        dataUrl: shot.dataUrl,
        pixelScale: shot.bitmapWidth / cssWidth,
      });
      if (diag) {
        diag.frames.push({
          kind: "native-block",
          clip: shot.clip,
          bitmap: { w: shot.bitmapWidth, h: shot.bitmapHeight },
          ms: shot.ms,
        });
      }
    }

    return {
      frames,
      cssWidth,
      cssHeight,
      pixelScale: frames[0].bitmapWidth / cssWidth,
      outScale,
      single: false,
      stability: { stable: stability.stable },
      calibrated,
      notes: diag ? diag.degradation.map((d) => d.reason) : [],
    };
  } catch (error) {
    noteError(diag, error);
    throw error;
  } finally {
    await cdp.detach();
    await runInPage(tabId, removeInjected).catch(() => {});
  }
}
