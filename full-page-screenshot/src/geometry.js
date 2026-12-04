/**
 * geometry.js — 坐标体系与合成几何（纯函数，无浏览器依赖，可在 Node 里跑）
 *
 * 本文件明确区分下列概念，任何地方都不得混用：
 *
 *   cssPx         CSS 像素（页面布局单位，getBoundingClientRect / clip 参数用）
 *   devicePx      物理设备像素（= cssPx × DPR × zoom）
 *   bitmapPx      实际截到的位图尺寸（可能等于 devicePx，也可能被浏览器取舍）
 *   dpr           devicePixelRatio（含浏览器 zoom 的影响）
 *   browserZoom   页面缩放（80% / 100% / 125% ...）
 *   outputScale   输出倍率：本引擎恒为 1（输出 = CSS 像素 1:1）。
 *                 仅在超出画布预算时整体 < 1（等比缩小），绝不做放大。
 *
 * 关键原则（P0-01 / P0-02）：
 *   1. 位图尺寸必须实测，不能假设 = cssPx × dpr。
 *   2. 合成时把「完整源位图」映射到「目标矩形」，绝不裁切源位图来代替缩放。
 *   3. 单块与多块共用同一套归一化算法。
 */

export const LIMITS = {
  maxCanvasDim: 65000, // 单边上限（Chrome 实际约 65535）
  maxCanvasArea: 260000000, // 面积上限
  maxOutputPixels: 120000000, // 输出像素预算（内存/编码时间）
  cdpBlockDevicePx: 8192, // 单个 CDP 表面安全高度（16384 会显著变慢）
};

/** 计划「整页文档」的分块（每个块 ≤ cdpBlockDevicePx 设备像素高） */
export function planBlocks({ cssHeight, pixelScale, maxDevicePx = LIMITS.cdpBlockDevicePx }) {
  const cssHeightSafe = Math.max(1, cssHeight);
  const scale = Math.max(0.05, pixelScale || 1);
  const blockCssH = Math.max(1, Math.floor(maxDevicePx / scale));
  const blocks = [];
  for (let y = 0; y < cssHeightSafe; y += blockCssH) {
    blocks.push({ cssY: y, cssHeight: Math.min(blockCssH, cssHeightSafe - y) });
  }
  return blocks;
}

/**
 * 依据画布限制决定最终 outputScale。
 * 只允许 ≤ 1（等比缩小），绝不放大。
 */
export function resolveOutputScale({ cssWidth, cssHeight, limits = LIMITS }) {
  const w = Math.max(1, cssWidth);
  const h = Math.max(1, cssHeight);
  const byDimH = limits.maxCanvasDim / h;
  const byDimW = limits.maxCanvasDim / w;
  const byArea = Math.sqrt(limits.maxCanvasArea / (w * h));
  const byPixels = Math.sqrt(limits.maxOutputPixels / (w * h));
  const scale = Math.min(1, byDimH, byDimW, byArea, byPixels);
  return {
    outScale: Math.max(0.05, Math.floor(scale * 1000) / 1000),
    // 用哪个约束卡住的一目了然，写进诊断
    boundedBy:
      scale >= 1
        ? "none"
        : scale === byPixels
          ? "pixels"
          : scale === byArea
            ? "area"
            : scale === byDimH || scale === byDimW
              ? "dimension"
              : "unknown",
    requested: 1,
  };
}

/**
 * 合成计划：把若干帧（scrolled / 分块）映射到一张画布上。
 *
 * @param frames  [{ cssY, cssHeight, bitmapWidth, bitmapHeight, kind }]
 *                cssY 必须是「实际」位置（滚动模式用真实 scrollTop，分块模式用 clip.y）
 * @param cssWidth 页面内容宽度（CSS px）
 * @param totalCssHeight 需要覆盖的总高度（CSS px，由帧覆盖范围或文档高度决定）
 * @param outScale 输出倍率（来自 resolveOutputScale）
 * @returns { canvasW, canvasH, ops[], coverage, gaps, overlaps, notes[] }
 */
export function planComposition({ frames, cssWidth, cssHeight: cssHeightArg, totalCssHeight, outScale = 1, limits = LIMITS }) {
  const notes = [];
  // 水平方向可能有多趟（容器横向溢出），画布宽取所有帧的右沿最大值
  const maxCssRight = frames.reduce(
    (m, f) => Math.max(m, (f.cssX || 0) + Math.max(f.cssWidth || cssWidth, 0)),
    0,
  );
  const canvasCssW = Math.max(cssWidth, maxCssRight);
  const canvasW = Math.max(1, Math.round(canvasCssW * outScale));
  const canvasH = Math.max(1, Math.round((totalCssHeight || cssHeightArg || 1) * outScale));

  if (canvasW > limits.maxCanvasDim || canvasH > limits.maxCanvasDim) {
    throw new Error(
      `画布超限（${canvasW}×${canvasH} > ${limits.maxCanvasDim}），拒绝裁剪；应降低 outputScale 或分卷`,
    );
  }
  if (canvasW * canvasH > limits.maxCanvasArea) {
    throw new Error(`画布面积超限（${canvasW * canvasH}），拒绝裁剪；应降低 outputScale 或分卷`);
  }

  const ordered = [...frames].sort((a, b) => a.cssY - b.cssY || (a.cssX || 0) - (b.cssX || 0));
  const ops = [];

  for (const frame of ordered) {
    const bw = frame.bitmapWidth;
    const bh = frame.bitmapHeight;
    if (!(bw > 0) || !(bh > 0)) {
      notes.push(`跳过空帧：cssY=${frame.cssY}`);
      continue;
    }

    // 实测的「位图 / CSS」比例；不做任何假设
    const frameCssW = frame.cssWidth || cssWidth;
    const pixelScaleY = bh / Math.max(1, frame.cssHeight);
    const pixelScaleX = bw / Math.max(1, frameCssW);
    if (frame.pixelScale && Math.abs(pixelScaleY - frame.pixelScale) / frame.pixelScale > 0.02) {
      notes.push(
        `第 ${frame.cssY}px 帧的纵向像素比异常：期望 ${frame.pixelScale.toFixed(3)}，实测 ${pixelScaleY.toFixed(3)}`,
      );
    }

    const dest = {
      x: Math.round((frame.cssX || 0) * outScale),
      y: Math.round(frame.cssY * outScale),
      w: Math.round(frameCssW * outScale),
      h: Math.round(frame.cssHeight * outScale),
    };

    // 只有「目标矩形超出画布底部」时才收窄目标高度（这是画布边界，不是裁内容）
    let destH = dest.h;
    let srcH = bh;
    if (dest.y + destH > canvasH) {
      const overflowRatio = (canvasH - dest.y) / destH;
      destH = Math.max(0, canvasH - dest.y);
      srcH = Math.max(0, Math.round(bh * overflowRatio));
      notes.push(`帧 cssY=${frame.cssY} 触及画布底部，目标高度由 ${dest.h} 收窄到 ${destH}`);
    }

    if (destH <= 0) {
      notes.push(`帧 cssY=${frame.cssY} 完全落在画布之外，已跳过`);
      continue;
    }

    ops.push({
      frameIndex: ordered.indexOf(frame),
      // 完整源位图（不裁切）→ 目标矩形；宽度维度按比例映射
      src: { x: 0, y: 0, w: bw, h: srcH },
      dest: { x: dest.x, y: dest.y, w: dest.w, h: destH },
      cssY: frame.cssY,
      cssHeight: frame.cssHeight,
      bitmapWidth: bw,
      bitmapHeight: bh,
      pixelScaleX,
      pixelScaleY,
    });
  }

  // 覆盖范围 / 缺口 / 重叠（按 CSS 纵向坐标统计；横向多趟用 cssX 区分）
  const ranges = ordered.map((f) => [f.cssY, f.cssY + f.cssHeight]).sort((a, b) => a[0] - b[0]);
  const coverage = [];
  const gaps = [];
  const overlaps = [];
  let cursor = 0;
  const horizontalPasses = new Set(ordered.map((f) => Math.round(f.cssX || 0)));
  for (const [start, end] of ranges) {
    if (start > cursor + 0.5) gaps.push({ from: cursor, to: start });
    if (start < cursor - 0.5) overlaps.push({ from: start, to: Math.min(cursor, end) });
    if (end > cursor) cursor = end;
    coverage.push([start, end]);
  }
  if (cursor < totalCssHeight - 0.5) gaps.push({ from: cursor, to: totalCssHeight });

  return {
    canvasW,
    canvasH,
    canvasCssW,
    horizontalPasses: horizontalPasses.size,
    outScale,
    ops,
    coverage,
    coveredCssHeight: cursor,
    gaps,
    overlaps,
    notes,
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
    // 把完整源位图映射到目标矩形（面积外由 canvas 自然截断，但不裁源）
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

/** 校验：位图尺寸是否符合给定的像素比（用于诊断，不抛错） */
export function verifyBitmap({ bitmapWidth, bitmapHeight, cssWidth, cssHeight, pixelScale }) {
  const sx = bitmapWidth / Math.max(1, cssWidth);
  const sy = bitmapHeight / Math.max(1, cssHeight);
  const ok = Math.abs(sx - pixelScale) / pixelScale < 0.02 && Math.abs(sy - pixelScale) / pixelScale < 0.02;
  return { ok, sx, sy, expected: pixelScale };
}
