/**
 * geometry.test.mjs — compositor / 坐标体系的纯函数测试（Node，不需要浏览器）
 *
 * 跑法：node --test test/unit/geometry.test.mjs
 *
 * 覆盖 P0-01 / P0-02 / §5：
 *   - 输出倍率恒 ≤ 1，绝不放大
 *   - 单块与多块使用同一算法，输出尺寸一致
 *   - 不裁切源位图（src 覆盖整张位图；只有画布底部边界才收窄目标）
 *   - 覆盖范围、缺口、重叠可被检出
 *   - 超出画布预算时等比缩小且明确报告，而不是裁剪
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  planBlocks,
  resolveOutputScale,
  planComposition,
  verifyBitmap,
  LIMITS,
} from "../../src/geometry.js";

test("输出倍率永不放大，且受画布预算约束", () => {
  const normal = resolveOutputScale({ cssWidth: 1200, cssHeight: 8000 });
  assert.equal(normal.outScale, 1, "普通页面必须 1:1");

  const huge = resolveOutputScale({ cssWidth: 2000, cssHeight: 200000 });
  assert.ok(huge.outScale <= 1, "不得放大");
  assert.ok(huge.outScale < 1, "超出预算时缩小");
  assert.ok(["dimension", "area", "pixels"].includes(huge.boundedBy), "必须说明被哪条预算卡住");
});

test("分块计划：每块都不超过单块设备像素上限，且首尾对齐", () => {
  const blocks = planBlocks({ cssHeight: 8884, pixelScale: 1 });
  assert.ok(blocks.length > 1);
  assert.equal(blocks[0].cssY, 0);
  const last = blocks[blocks.length - 1];
  assert.equal(last.cssY + last.cssHeight, 8884, "末块必须抵到页底");
  for (const b of blocks) assert.ok(b.cssHeight * 1 <= LIMITS.cdpBlockDevicePx);
});

test("单块与多块输出尺寸一致（同一套归一化算法）", () => {
  const cssWidth = 1200;
  const cssHeight = 4000;

  const singlePlan = planComposition({
    frames: [{ cssY: 0, cssHeight, bitmapWidth: 1200, bitmapHeight: 4000 }],
    cssWidth,
    totalCssHeight: cssHeight,
    outScale: 1,
  });

  const multiPlan = planComposition({
    frames: [
      { cssY: 0, cssHeight: 2000, bitmapWidth: 1200, bitmapHeight: 2000 },
      { cssY: 2000, cssHeight: 2000, bitmapWidth: 1200, bitmapHeight: 2000 },
    ],
    cssWidth,
    totalCssHeight: cssHeight,
    outScale: 1,
  });

  assert.deepEqual(
    [singlePlan.canvasW, singlePlan.canvasH],
    [multiPlan.canvasW, multiPlan.canvasH],
    "两条路径输出尺寸必须一致",
  );
});

test("合成不裁切源位图：每个 op 的 src 覆盖整张帧", () => {
  const plan = planComposition({
    frames: [
      { cssY: 0, cssHeight: 1000, bitmapWidth: 1200, bitmapHeight: 1000 },
      { cssY: 1000, cssHeight: 700, bitmapWidth: 1200, bitmapHeight: 700 },
    ],
    cssWidth: 1200,
    totalCssHeight: 1700,
    outScale: 1,
  });

  for (const op of plan.ops) {
    assert.equal(op.src.x, 0, "源矩形必须从 0 开始");
    assert.equal(op.src.y, 0);
    assert.equal(op.src.w, op.bitmapWidth, "源宽度必须等于整张位图宽度");
    assert.equal(op.src.h, op.bitmapHeight, "源高度必须等于整张位图高度（未裁切）");
    assert.equal(op.dest.w, 1200, "目标宽度等于页面宽度");
  }
});

test("位图密度更高时按比例映射而不是裁切", () => {
  // 2x 位图（2400 宽）合成到 1200 CSS 宽的输出
  const plan = planComposition({
    frames: [{ cssY: 0, cssHeight: 500, bitmapWidth: 2400, bitmapHeight: 1000 }],
    cssWidth: 1200,
    totalCssHeight: 500,
    outScale: 1,
  });
  const op = plan.ops[0];
  assert.equal(op.src.w, 2400, "源位图全宽参与合成");
  assert.equal(op.dest.w, 1200, "目标宽度是 CSS 宽");
  assert.equal(op.measuredScaleX, 2, "实测像素比应为 2");
});

test("缺口与重叠可被检出", () => {
  const plan = planComposition({
    frames: [
      { cssY: 0, cssHeight: 500, bitmapWidth: 1000, bitmapHeight: 500 },
      { cssY: 700, cssHeight: 500, bitmapWidth: 1000, bitmapHeight: 500 }, // 缺口 500..700
    ],
    cssWidth: 1000,
    totalCssHeight: 1400,
    outScale: 1,
  });
  assert.equal(plan.gaps.length >= 1, true, "必须报告缺口");
  assert.ok(plan.gaps.some((g) => Math.abs(g.from - 500) < 1 && Math.abs(g.to - 700) < 1));

  const overlapPlan = planComposition({
    frames: [
      { cssY: 0, cssHeight: 600, bitmapWidth: 1000, bitmapHeight: 600 },
      { cssY: 400, cssHeight: 600, bitmapWidth: 1000, bitmapHeight: 600 },
    ],
    cssWidth: 1000,
    totalCssHeight: 1000,
    outScale: 1,
  });
  assert.ok(overlapPlan.overlaps.length >= 1, "必须报告重叠");
});

test("超出画布上限时抛错而不是静默裁剪", () => {
  assert.throws(() => {
    planComposition({
      frames: [{ cssY: 0, cssHeight: 100, bitmapWidth: 1000, bitmapHeight: 100 }],
      cssWidth: LIMITS.maxCanvasDim + 10,
      totalCssHeight: 100,
      outScale: 1,
    });
  }, /画布超限/);
});

test("横向多趟：画布宽度按最大右沿扩展", () => {
  const plan = planComposition({
    frames: [
      { cssX: 0, cssY: 0, cssWidth: 800, cssHeight: 400, bitmapWidth: 800, bitmapHeight: 400 },
      { cssX: 800, cssY: 0, cssWidth: 700, cssHeight: 400, bitmapWidth: 700, bitmapHeight: 400 },
    ],
    cssWidth: 800,
    totalCssHeight: 400,
    outScale: 1,
  });
  assert.equal(plan.canvasW, 1500, "画布宽度必须覆盖第二趟（800+700）");
  assert.equal(plan.canvasCssW, 1500);
  assert.equal(plan.horizontalPasses, 2);
});

test("verifyBitmap 检出比例异常", () => {
  const good = verifyBitmap({ bitmapWidth: 1200, bitmapHeight: 1000, cssWidth: 1200, cssHeight: 1000, pixelScale: 1 });
  assert.equal(good.ok, true);
  const bad = verifyBitmap({ bitmapWidth: 2400, bitmapHeight: 1000, cssWidth: 1200, cssHeight: 1000, pixelScale: 1 });
  assert.equal(bad.ok, false);
});

test("默认保留原生位图密度（不降采样）", () => {
  const r = resolveOutputScale({ cssWidth: 1200, cssHeight: 8000, nativePixelScale: 2 });
  assert.equal(r.outScale, 2, "Retina 上输出倍率应等于原生 2x");
  assert.equal(r.downsampled, false, "不得主动降采样");
  assert.equal(r.boundedBy, "none");
});

test("超预算时才降采样，并明确标记", () => {
  const r = resolveOutputScale({ cssWidth: 2000, cssHeight: 200000, nativePixelScale: 2 });
  assert.ok(r.outScale < 2, "超预算必须缩小");
  assert.equal(r.downsampled, true, "必须标记为降采样");
  assert.ok(["dimension", "area", "pixels"].includes(r.boundedBy));
});
