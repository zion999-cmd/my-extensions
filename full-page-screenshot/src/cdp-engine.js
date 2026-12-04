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
import {
  showPill,
  setPillVisible,
  prepareCapture,
  restoreAll,
  warmLazyContent,
  resetScrolls,
  hideFixedElements,
  showFixedElements,
} from "./layout-probe.js";

export const engineName = "cdp-blocks";

/**
 * @returns {{ frames, cssWidth, cssHeight, pixelScale, outScale, notes }}
 */
export async function captureDocument(tabId, probe, ctx) {
  const { diag, session, options } = ctx;

  // 只做可逆的最小改动（隐藏滚动条、暂停动画、可选隐藏固定元素）
  const origin = await runInPage(tabId, resetScrolls);
  ctx.rememberScroll(origin);
  // 块 0 保留固定元素（它们只应出现一次），后续块再隐藏
  const prep = await runInPage(tabId, prepareCapture, [{ hideFixed: false }]);
  ctx.markPrepared(async () => {
    runInPage(tabId, restoreAll).catch(() => {});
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
    // clip.scale = dpr → 位图即原生像素密度（scale=1 在 Retina 上会丢掉一半像素）
    const captureScale = Math.max(1, probe.dpr || 1);
    const nativeScale = captureScale;

    const { outScale, downsampled, boundedBy } = resolveOutputScale({
      cssWidth,
      cssHeight,
      nativePixelScale: nativeScale,
    });
    if (downsampled) {
      noteDegradation(diag, `容量降级（${boundedBy}）：${nativeScale} → ${outScale}`, {
        cssWidth,
        cssHeight,
      });
    }

    const blocks = planBlocks({
      cssHeight,
      cssWidth,
      pixelScale: nativeScale, // 单块上限按**设备像素**规划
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

      // 第一块保留固定元素（它们只该出现一次），其余块隐藏固定元素后采集
      if (i === 1 && prep && prep.hiddenFixed > 0) {
        await runInPage(tabId, hideFixedElements);
      }
      const shot = await cdp.captureBlock({
        x: 0,
        y: block.cssY,
        width: cssWidth,
        height: block.cssHeight,
        scale: captureScale,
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
      diag.coordinateSystem.nativeScale = nativeScale;
      diag.coordinateSystem.downsampled = downsampled;
    }

    /* 固定元素去重：块 0 保留了它们，后面的块隐藏了。
     * 若块 0 被后续块覆盖（页面顶部有固定头/底栏），在合成时从块 0 位图补画一次。 */
    const overlays = [];
    if (frames.length > 1 && probe.fixed && probe.fixed.length) {
      const base = frames[0];
      const vh = probe.vh || 0;
      const header = probe.fixed.filter((f) => f.rect.top < vh * 0.5).sort((a, b) => a.rect.top - b.rect.top)[0];
      const footer = probe.fixed.filter((f) => f.rect.top >= vh * 0.5).sort((a, b) => b.rect.top - a.rect.top)[0];

      if (header) {
        overlays.push({
          regionId: "fixed-header",
          layer: 2,
          cssX: header.rect.left,
          cssY: Math.max(0, header.rect.top + (base.cssY || 0)),
          cssWidth: header.rect.width,
          cssHeight: header.rect.height,
          bitmapWidth: base.bitmapWidth,
          bitmapHeight: base.bitmapHeight,
          dataUrl: base.dataUrl,
          extractCss: {
            x: header.rect.left,
            y: Math.max(0, header.rect.top),
            width: header.rect.width,
            height: header.rect.height,
          },
        });
      }
      if (footer) {
        overlays.push({
          regionId: "fixed-footer",
          layer: 2,
          cssX: footer.rect.left,
          cssY: Math.max(0, cssHeight - footer.rect.height),
          cssWidth: footer.rect.width,
          cssHeight: footer.rect.height,
          bitmapWidth: base.bitmapWidth,
          bitmapHeight: base.bitmapHeight,
          dataUrl: base.dataUrl,
          extractCss: {
            x: footer.rect.left,
            y: Math.max(0, footer.rect.top),
            width: footer.rect.width,
            height: footer.rect.height,
          },
        });
      }
    }
    if (diag) diag.fixedOverlays = overlays.length;

    return {
      frames: [...frames, ...overlays],
      cssWidth,
      cssHeight,
      pixelScale: pixelScaleMeasured || captureScale,
      outScale,
      notes: diag ? diag.degradation.map((d) => d.reason) : [],
    };
  } finally {
    await cdp.detach();
    await runInPage(tabId, restoreAll).catch(() => {});
  }
}
