/**
 * image-replay.js — **图像级** Replay（Proposal §7）
 *
 * 输入（一个 JSON）：
 *   {
 *     frames: [{ id, cssX, cssY, cssWidth, cssHeight, bitmapWidth, bitmapHeight, sha, png }],
 *     plan:   { canvasW, canvasH, ops: [{ frameId, src, dest }] },
 *     output: { width, height, sha, png? }
 *   }
 * 执行：
 *   1. 校验每个原始 PNG 的 sha 与声明的 sha 一致（证据未被篡改）
 *   2. 用 plan 重放合成（与生产 compositor 相同的 drawImage 语义）
 *   3. 重新生成 PNG
 *   4. 与实际输出逐像素比较
 *
 * 说明：几何坐标的复算在 `replay-geometry.js`（研究阶段脚本），
 * 本工具是**像素级**验证，两者不可互相替代。
 *
 * 依赖：pngjs（仅测试工具使用，不进入扩展运行时）
 * 用法：node test/tools/image-replay.js <bundle.json>
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { PNG } = require("pngjs");

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);

/** 把 RGBA buffer 的一矩形区域拷贝到目标位置（等价于 canvas.drawImage 的 src→dest 映射） */
function blit(src, dst, srcRect, destRect) {
  const sx = Math.max(0, Math.round(srcRect.x));
  const sy = Math.max(0, Math.round(srcRect.y));
  const sw = Math.max(1, Math.round(srcRect.w));
  const sh = Math.max(1, Math.round(srcRect.h));
  const dx0 = Math.round(destRect.x);
  const dy0 = Math.round(destRect.y);
  const dw = Math.max(1, Math.round(destRect.w));
  const dh = Math.max(1, Math.round(destRect.h));

  for (let y = 0; y < dh; y++) {
    const dy = dy0 + y;
    if (dy < 0 || dy >= dst.height) continue;
    const ty = sy + Math.min(sh - 1, Math.floor((y * sh) / dh));
    for (let x = 0; x < dw; x++) {
      const dx = dx0 + x;
      if (dx < 0 || dx >= dst.width) continue;
      const tx = sx + Math.min(sw - 1, Math.floor((x * sw) / dw));
      const si = (ty * src.width + tx) * 4;
      const di = (dy * dst.width + dx) * 4;
      dst.data[di] = src.data[si];
      dst.data[di + 1] = src.data[si + 1];
      dst.data[di + 2] = src.data[si + 2];
      dst.data[di + 3] = 255;
    }
  }
}

function decode(b64) {
  return PNG.sync.read(Buffer.from(b64, "base64"));
}

function comparePixel(a, b) {
  if (a.width !== b.width || a.height !== b.height) {
    return { equal: false, reason: `尺寸不同 ${a.width}×${a.height} vs ${b.width}×${b.height}` };
  }
  let diff = 0;
  let maxDelta = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      const d = Math.abs(a.data[i + c] - b.data[i + c]);
      if (d > 0) diff += 1;
      if (d > maxDelta) maxDelta = d;
    }
  }
  return { equal: diff === 0, diffBytes: diff, maxDelta };
}

function main() {
  const file = process.argv[2];
  if (!file) {
    console.error("用法: node test/tools/image-replay.js <bundle.json>");
    process.exit(2);
  }
  const bundle = JSON.parse(fs.readFileSync(file, "utf8"));
  const problems = [];
  const notes = [];

  /* 1. 校验原始帧 */
  const decoded = new Map();
  for (const frame of bundle.frames || []) {
    if (!frame.png) {
      problems.push(`帧 ${frame.id} 缺少原始 PNG`);
      continue;
    }
    const buf = Buffer.from(frame.png, "base64");
    const actual = sha(buf);
    if (frame.sha && frame.sha !== actual) {
      problems.push(`帧 ${frame.id} 的 sha 不符：声明 ${frame.sha}，实际 ${actual}`);
    }
    const png = decode(frame.png);
    if (frame.bitmapWidth && png.width !== frame.bitmapWidth) {
      problems.push(`帧 ${frame.id} 位图宽与声明不符：${png.width} vs ${frame.bitmapWidth}`);
    }
    if (frame.bitmapHeight && png.height !== frame.bitmapHeight) {
      problems.push(`帧 ${frame.id} 位图高与声明不符：${png.height} vs ${frame.bitmapHeight}`);
    }
    decoded.set(frame.id, png);
  }

  /* 2. 重放合成 */
  const plan = bundle.plan || {};
  const out = new PNG({ width: Math.max(1, plan.canvasW), height: Math.max(1, plan.canvasH) });
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = 255;
    out.data[i + 1] = 255;
    out.data[i + 2] = 255;
    out.data[i + 3] = 255;
  }
  for (const op of plan.ops || []) {
    const src = decoded.get(op.frameId);
    if (!src) {
      problems.push(`合成操作引用了不存在的帧 ${op.frameId}`);
      continue;
    }
    blit(src, out, op.src, op.dest);
  }

  /* 3. 与真实输出比较 */
  let pixelResult = { equal: null, reason: "bundle 未包含 output.png，跳过像素比较" };
  if (bundle.output && bundle.output.png) {
    const actualOut = decode(bundle.output.png);
    if (bundle.output.sha && sha(Buffer.from(bundle.output.png, "base64")) !== bundle.output.sha) {
      problems.push("输出 PNG 的 sha 与声明不符");
    }
    pixelResult = comparePixel(out, actualOut);
    if (!pixelResult.equal) {
      problems.push(`重放结果与实际输出不一致：差异字节 ${pixelResult.diffBytes}，最大通道差 ${pixelResult.maxDelta}`);
    }
  } else {
    notes.push("未提供 output.png：只验证了帧完整性与合成几何，未做像素比较");
  }

  const report = {
    tool: "image-replay",
    bundle: file,
    frames: (bundle.frames || []).length,
    ops: (plan.ops || []).length,
    canvas: { w: plan.canvasW, h: plan.canvasH },
    replaySha: sha(PNG.sync.write(out)),
    pixelComparison: pixelResult,
    problems,
    notes,
    ok: problems.length === 0,
  };
  console.log(JSON.stringify(report, null, 1));
  const outPath = file.replace(/\.json$/, "") + ".replay.png";
  fs.writeFileSync(outPath, PNG.sync.write(out));
  console.log(`重放输出: ${outPath}`);
  process.exit(report.ok ? 0 : 1);
}

main();
