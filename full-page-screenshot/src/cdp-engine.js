/**
 * cdp-engine.js — 普通文档（window / document 滚动）的分块截取
 *
 * 特点：
 *   - 用 clip 直接按 CSS 像素取块，不滚页面，不存在接缝
 *   - 每块位图尺寸实测，写入诊断
 *   - 超出画布限制时等比缩小（不裁剪），并在诊断里标注
 */

import { planBlocks, resolveOutputScale, LIMITS } from "./geometry.js";
import { CdpSession, runInPage } from "./cdp.js";
import { markTiming, noteDegradation } from "./diagnostics.js";
import { showPill, setPillVisible, prepareDocument, restoreDocument, warmLazyContent } from "./layout-probe.js";

export const engineName = "cdp-blocks";

/**
 * @returns {{ frames, cssWidth, cssHeight, pixelScale, outScale, notes }}
 */
export async function captureDocument(tabId, probe, ctx) {
  const { diag, session, options } = ctx;

  // 只做可逆的最小改动（隐藏滚动条、暂停动画、可选隐藏浮层）
  const prep = await runInPage(tabId, prepareDocument, [{ hideFixed: options.hideFixed !== false }]);
  ctx.markPrepared(async () => {
    await runInPage(tabId, restoreDocument).catch(() => {});
  });

  const started = Date.now();
  if (options.lazyPrep !== false) {
    await runInPage(tabId, showPill, ["加载页面内容…"]);
    const warm = await runInPage(tabId, warmLazyContent, [8000], 30000).catch(() => null);
    if (diag) diag.lazyWarm = warm;
  }

  const cdp = new CdpSession(tabId);
  await cdp.attach();
  try {
    const metrics = await cdp.layoutMetrics();
    const css = metrics.cssContentSize || metrics.contentSize;

    // 页面内容尺寸：取 layoutMetrics（CSS px）；不做 DOM 猜测
    const cssWidth = Math.max(1, Math.ceil(css.width));
    const cssHeight = Math.max(1, Math.ceil(css.height));

    // 测量「CSS 像素 → 位图像素」的真实比例：先截 1×1 探针是不划算的，
    // 改为截第一块后实测，再决定后续块的 pixelScale（写进诊断）
    const { outScale, boundedBy } = resolveOutputScale({ cssWidth, cssHeight });
    if (boundedBy !== "none") {
      noteDegradation(diag, `画布预算限制（${boundedBy}）`, {
        cssWidth,
        cssHeight,
        outScale,
      });
    }

    const blocks = planBlocks({
      cssHeight,
      pixelScale: 1, // clip 的单位是 CSS 像素，scale 由 outScale 决定
      maxDevicePx: LIMITS.cdpBlockDevicePx,
    });

    if (diag) {
      diag.coordinateSystem = {
        note: "clip 单位为 CSS 像素；scale = outScale（恒为 1，仅在预算超限时 <1）",
        cssWidth,
        cssHeight,
        outScale,
        dpr: probe.dpr,
        zoom: probe.zoom,
        boundedBy,
        blockCount: blocks.length,
      };
      diag.plan = blocks.map((b) => ({ cssY: b.cssY, cssHeight: b.cssHeight, scale: outScale }));
    }

    const frames = [];
    let pixelScaleMeasured = null;

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      await runInPage(tabId, showPill, [
        `截取中 ${i + 1}/${blocks.length}${blocks.length > 1 ? " · 请勿切换标签页" : ""}`,
      ]);
      await runInPage(tabId, setPillVisible, [false]);

      const shot = await cdp.captureBlock({
        x: 0,
        y: block.cssY,
        width: cssWidth,
        height: block.cssHeight,
        scale: outScale,
      });
      await runInPage(tabId, setPillVisible, [true]);

      // 实测位图尺寸 → 反推 pixelScale
      const ps = shot.bitmapWidth / cssWidth;
      if (pixelScaleMeasured === null) pixelScaleMeasured = ps;

      frames.push({
        cssY: block.cssY,
        cssHeight: block.cssHeight,
        bitmapWidth: shot.bitmapWidth,
        bitmapHeight: shot.bitmapHeight,
        dataUrl: shot.dataUrl,
        pixelScale: ps,
      });

      if (diag) {
        diag.frames.push({
          index: i,
          kind: "clip-block",
          clip: shot.clip,
          bitmap: { w: shot.bitmapWidth, h: shot.bitmapHeight },
          expectedPixelScale: outScale,
          measuredPixelScale: Number(ps.toFixed(4)),
          ms: shot.ms,
        });
      }
    }

    if (diag) {
      markTiming(diag, "captureBlocks", Date.now() - started);
      diag.coordinateSystem.measuredPixelScale = pixelScaleMeasured;
    }

    return {
      frames,
      cssWidth,
      cssHeight,
      pixelScale: pixelScaleMeasured || outScale,
      outScale,
      notes: diag ? diag.degradation.map((d) => d.reason) : [],
    };
  } finally {
    await cdp.detach();
    await runInPage(tabId, restoreDocument).catch(() => {});
  }
}
