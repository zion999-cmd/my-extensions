/**
 * geometry.js — 坐标体系与合成几何（纯函数，可在 Node 里跑）
 *
 * 概念（严格区分，任何地方不得混用）：
 *
 *   cssPx            CSS 像素（布局单位；clip 参数、getBoundingClientRect 用它）
 *   devicePx         物理像素 = cssPx × devicePixelRatio
 *   bitmapPx         实际截到的位图尺寸（解码头得到的值，必须实测）
 *   devicePixelRatio 浏览器已把页面缩放计入 DPR，**不得再乘 browserZoom**
 *   browserZoom      chrome.tabs.getZoom()（仅诊断用，禁止参与几何计算）
 *   captureScale     传给 CDP clip.scale 的值。默认 1：让 Chrome 按原生密度出图
 *   measuredBitmapScale  实测 = bitmapPx / cssPx（Retina 上通常是 2）
 *   outputPixelScale 输出画布相对 CSS 的像素倍率 = measuredBitmapScale（**不降采样**）
 *
 * 铁律（v3.0.1）：
 *   1. 输出像素密度 = 实测的原生位图密度；不主动降采样、不做无损以外的中间编码。
 *   2. 源位图与目标矩形比例一致时**不做缩放重采样**（1:1 摆放）。
 *   3. 只有超出画布/内存预算时才等比缩小，并且必须显式告知（degradation）。
 *   4. 合成禁止裁切源位图；单块与多块共用同一算法。
 *   5. 覆盖验证必须是**二维**的（横向 + 纵向）。
 */

export const LIMITS = {
  maxCanvasDim: 65000,
  maxCanvasArea: 260000000,
  maxOutputPixels: 260000000,
  cdpBlockDevicePx: 8192, // 单个 CDP 表面安全高度（设备像素）
};

/** 计划「整页文档」的分块：按设备像素规划（同时受宽度约束） */
export function planBlocks({ cssHeight, cssWidth, pixelScale, maxDevicePx = LIMITS.cdpBlockDevicePx }) {
  const h = Math.max(1, cssHeight);
  const w = Math.max(1, cssWidth || 1);
  const scale = Math.max(0.1, pixelScale || 1);

  // 宽或高都不能超过单块上限
  if (w * scale > LIMITS.maxCanvasDim) {
    throw new Error(`页面宽度 ${w}px × ${scale} 超过单块上限，需要横向分趟`);
  }
  const blockCssH = Math.max(1, Math.floor(maxDevicePx / scale));
  const blocks = [];
  for (let y = 0; y < h; y += blockCssH) {
    blocks.push({ cssY: y, cssHeight: Math.min(blockCssH, h - y) });
  }
  return blocks;
}

/**
 * 决定输出像素倍率。**默认保留原生位图密度**（不降采样）。
 * @param nativePixelScale 实测位图比例（bitmapPx / cssPx），来自真实截图
 */
export function resolveOutputScale({ cssWidth, cssHeight, nativePixelScale = 1, limits = LIMITS }) {
  const w = Math.max(1, cssWidth);
  const h = Math.max(1, cssHeight);
  const native = Math.max(0.1, nativePixelScale || 1);

  const byDimH = limits.maxCanvasDim / h;
  const byDimW = limits.maxCanvasDim / w;
  const byArea = Math.sqrt(limits.maxCanvasArea / (w * h));
  const byPixels = Math.sqrt(limits.maxOutputPixels / (w * h));

  const cap = Math.min(byDimH, byDimW, byArea, byPixels);
  const wanted = Math.min(native, cap); // 只可能与原生相同，或被容量压小
  const outScale = Math.max(0.05, Math.floor(wanted * 1000) / 1000);

  return {
    outScale,
    nativePixelScale: native,
    // 是否为了容量而降采样（true 时必须向用户披露）
    downsampled: outScale < native - 1e-6,
    boundedBy:
      cap >= native ? "none" : cap === byPixels ? "pixels" : cap === byArea ? "area" : "dimension",
    requested: native,
  };
}

/**
 * 合成计划。
 *
 * @param frames [{ cssX, cssY, cssWidth, cssHeight, bitmapWidth, bitmapHeight, regionId? }]
 * @param cssWidth  输出画布的 CSS 宽
 * @param totalCssHeight 输出画布的 CSS 高
 * @param outScale  输出像素倍率（来自 resolveOutputScale）
 */
export function planComposition({ frames, cssWidth, totalCssHeight, outScale = 1, limits = LIMITS }) {
  const notes = [];
  // 画布宽度要覆盖所有帧的右沿（横向多趟/超宽内容）
  const maxCssRight = frames.reduce(
    (m, f) => Math.max(m, (f.cssX || 0) + (f.cssWidth || cssWidth)),
    cssWidth,
  );
  const canvasCssW = Math.max(cssWidth, maxCssRight);
  const canvasW = Math.max(1, Math.round(canvasCssW * outScale));
  const canvasH = Math.max(1, Math.round(totalCssHeight * outScale));

  if (canvasW > limits.maxCanvasDim || canvasH > limits.maxCanvasDim) {
    throw new Error(`画布超限（${canvasW}×${canvasH} > ${limits.maxCanvasDim}），拒绝裁剪`);
  }
  if (canvasW * canvasH > limits.maxCanvasArea) {
    throw new Error(`画布面积超限（${canvasW * canvasH}），拒绝裁剪`);
  }

  // 排序：先按图层（0 基准 → 1 区域帧 → 2 固定元素补画），同层再按位置
  const ordered = [...frames].sort(
    (a, b) =>
      (a.layer || 0) - (b.layer || 0) ||
      (a.cssY || 0) - (b.cssY || 0) ||
      (a.cssX || 0) - (b.cssX || 0),
  );

  const ops = [];
  for (let i = 0; i < ordered.length; i++) {
    const f = ordered[i];
    const bw = f.bitmapWidth;
    const bh = f.bitmapHeight;
    if (!(bw > 0) || !(bh > 0)) {
      notes.push(`跳过空帧：cssX=${f.cssX} cssY=${f.cssY}`);
      continue;
    }

    const frameCssW = f.cssWidth || cssWidth;
    const frameCssH = f.cssHeight || 1;

    /* 实测位图比例（用于诊断与 extractCss 的源矩形换算）。
     * 注意：extractCss 帧的位图是**整张基准图**，其比例必须按基准图的 CSS 尺寸算，
     * 不能按覆盖层自身的高度算（否则源矩形会越界，画出来是空白）。 */
    const sourceCssW = (f.sourceCss && f.sourceCss.width) || frameCssW;
    const sourceCssH = (f.sourceCss && f.sourceCss.height) || frameCssH;
    const measuredX = bw / Math.max(1, sourceCssW);
    const measuredY = bh / Math.max(1, sourceCssH);

    // 目标矩形：按绝对 CSS 坐标 × outScale 摆放
    const destX = Math.round((f.cssX || 0) * outScale);
    const destY = Math.round((f.cssY || 0) * outScale);
    let destW = Math.round(frameCssW * outScale);
    let destH = Math.round(frameCssH * outScale);

    // 画布边界：只收窄目标（并等比收窄源），不裁内容主体
    let srcX = 0;
    let srcY = 0;
    let srcW = bw;
    let srcH = bh;
    if (destX + destW > canvasW) {
      const ratioW = (canvasW - destX) / destW;
      destW = Math.max(0, canvasW - destX);
      srcW = Math.max(0, Math.round(bw * ratioW));
      notes.push(`帧 cssX=${f.cssX} 触到画布右边界，目标宽度收窄到 ${destW}`);
    }
    if (destY + destH > canvasH) {
      const ratioH = (canvasH - destY) / destH;
      destH = Math.max(0, canvasH - destY);
      srcH = Math.max(0, Math.round(bh * ratioH));
      notes.push(`帧 cssY=${f.cssY} 触到画布底边，目标高度收窄到 ${destH}`);
    }
    if (destW <= 0 || destH <= 0) {
      notes.push(`帧 cssX=${f.cssX} cssY=${f.cssY} 完全在画布外，跳过`);
      continue;
    }

    /* extractCss：从这张（通常是整页基准）位图里取一块 CSS 区域补画到别处。
     * 用于「固定头部/底栏只保留一次」——它们已经在基准图里，滚动帧遮掉后需要补回来。 */
    if (f.extractCss) {
      const e = f.extractCss;
      srcX = Math.round(e.x * measuredX);
      srcY = Math.round(e.y * measuredY);
      srcW = Math.round(e.width * measuredX);
      srcH = Math.round(e.height * measuredY);
      destW = Math.round(e.width * outScale);
      destH = Math.round(e.height * outScale);
    }

    // 比例一致时 1:1 摆放（不重采样）
    const needsResample =
      Math.abs(srcW - destW) > 1 || Math.abs(srcH - destH) > 1;

    ops.push({
      frameIndex: i,
      frameId: f.id != null ? f.id : i,
      layer: f.layer || 0,
      regionId: f.regionId || "main",
      src: { x: srcX, y: srcY, w: srcW, h: srcH },
      dest: { x: destX, y: destY, w: destW, h: destH },
      cssX: f.cssX || 0,
      cssY: f.cssY || 0,
      cssWidth: frameCssW,
      cssHeight: frameCssH,
      bitmapWidth: bw,
      bitmapHeight: bh,
      measuredScaleX: measuredX,
      measuredScaleY: measuredY,
      needsResample,
    });
  }

  // ── 二维覆盖验证 ──
  const coverage = computeCoverage(ordered, { cssWidth, totalCssHeight });

  const horizontalPasses = new Set(ordered.map((f) => Math.round(f.cssX || 0))).size;

  return {
    canvasW,
    canvasH,
    canvasCssW,
    horizontalPasses,
    outScale,
    ops,
    ...coverage,
    notes,
  };
}

/** 二维覆盖：纵向区间 + 横向区间，并给出缺口 */
export function computeCoverage(frames, { cssWidth, totalCssHeight }) {
  const byY = [];
  const columnRanges = new Map(); // regionId → {x0,x1,y:[ranges]}
  const gaps = [];
  const overlaps = [];

  for (const f of frames) {
    if (f.extractCss) continue; // 补画帧不参与覆盖统计
    const y0 = f.cssY || 0;
    const y1 = y0 + (f.cssHeight || 0);
    const x0 = f.cssX || 0;
    const x1 = x0 + (f.cssWidth || cssWidth);
    byY.push([y0, y1]);

    const id = f.regionId || "main";
    if (!columnRanges.has(id)) columnRanges.set(id, { x0, x1, ranges: [] });
    const col = columnRanges.get(id);
    col.x0 = Math.min(col.x0, x0);
    col.x1 = Math.max(col.x1, x1);
    col.ranges.push([y0, y1]);
  }

  byY.sort((a, b) => a[0] - b[0]);
  let cursor = 0;
  for (const [start, end] of byY) {
    if (start > cursor + 0.5) gaps.push({ from: cursor, to: start });
    if (start < cursor - 0.5) overlaps.push({ from: start, to: Math.min(cursor, end) });
    if (end > cursor) cursor = end;
  }
  if (cursor < totalCssHeight - 0.5) gaps.push({ from: cursor, to: totalCssHeight });

  // 每个区域自己的纵向覆盖
  const regions = [];
  for (const [id, col] of columnRanges) {
    const ranges = [...col.ranges].sort((a, b) => a[0] - b[0]);
    let c = ranges[0][0];
    const regionGaps = [];
    for (const [s, e] of ranges) {
      if (s > c + 0.5) regionGaps.push({ from: c, to: s });
      if (e > c) c = e;
    }
    regions.push({
      regionId: id,
      x: { from: col.x0, to: col.x1 },
      yCovered: c,
      height: col.ranges.reduce((m, r) => Math.max(m, r[1]), 0),
      gaps: regionGaps,
    });
  }

  // 横向：是否覆盖到画布全宽（任一区域外仍可能有静态内容，由调用方补充说明）
  const xCovered = frames.reduce(
    (acc, f) => {
      const x0 = f.cssX || 0;
      const x1 = x0 + (f.cssWidth || cssWidth);
      return { from: Math.min(acc.from, x0), to: Math.max(acc.to, x1) };
    },
    { from: Infinity, to: -Infinity },
  );

  return {
    coverage: { y: cursor, x: Number.isFinite(xCovered.from) ? xCovered : { from: 0, to: cssWidth } },
    gaps,
    overlaps,
    regions,
  };
}

/** 把合成计划渲染成 Blob（需要 OffscreenCanvas） */
export async function renderComposition(plan, getBitmap) {
  const canvas = new OffscreenCanvas(plan.canvasW, plan.canvasH);
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, plan.canvasW, plan.canvasH);

  for (const op of plan.ops) {
    const bitmap = await getBitmap(op);
    ctx.drawImage(
      bitmap,
      op.src.x,
      op.src.y,
      op.src.w,
      op.src.h,
      op.dest.x,
      op.dest.y,
      op.dest.w,
      op.dest.h,
    );
    if (typeof bitmap.close === "function") bitmap.close();
  }

  return canvas.convertToBlob({ type: "image/png" });
}

/** 校验位图比例（诊断用，不抛错） */
export function verifyBitmap({ bitmapWidth, bitmapHeight, cssWidth, cssHeight, pixelScale }) {
  const sx = bitmapWidth / Math.max(1, cssWidth);
  const sy = bitmapHeight / Math.max(1, cssHeight);
  const tol = 0.02;
  return {
    ok: Math.abs(sx - pixelScale) / pixelScale < tol && Math.abs(sy - pixelScale) / pixelScale < tol,
    sx,
    sy,
    expected: pixelScale,
  };
}
