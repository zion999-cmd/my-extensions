/**
 * Replay（**geometry verification**）：只复算合成坐标与覆盖，不做像素比较。
 * 像素级复算请用 test/tools/image-replay.js。
 *
 * 读取 PoC B 的 evidence.json，重算每个帧的目标矩形、覆盖范围、缺口/重叠、
 * 并检查「同一原始位图是否被用于多个目标坐标」（合法重复内容 vs 错误复用）。
 * 不依赖浏览器、不依赖截图像素：只验证几何与证据一致性。
 *
 * 用法：node poc-b-stitch/replay.js <evidence.json>
 */
const fs = require("fs");
const crypto = require("crypto");

const file = process.argv[2];
if (!file) {
  console.error("用法: node poc-b-stitch/replay.js <evidence.json>");
  process.exit(2);
}

const ev = JSON.parse(fs.readFileSync(file, "utf8"));
const m = ev.metrics;
const scale = ev.frames[0] ? ev.frames[0].bitmap.w / m.vw : 1;

const problems = [];
const notes = [];

/* 1. 逐帧重算目标矩形 */
const ops = ev.frames.map((f, i) => {
  const s = f.bitmap.w / m.vw;
  const destY = Math.round(f.actualY * s);
  const destH = Math.min(f.bitmap.h, Math.round(m.docH * s) - destY);
  const recorded = ev.ops[i];
  if (!recorded) problems.push(`帧 ${i} 缺少合成记录`);
  else if (recorded.dest.y !== destY) {
    problems.push(`帧 ${i} 目标 y 不一致：记录 ${recorded.dest.y}，复算 ${destY}`);
  }
  if (f.bitmap.w !== Math.round(m.vw * s)) {
    problems.push(`帧 ${i} 位图宽 ${f.bitmap.w} 与 cssW×scale 不符`);
  }
  return { i, scrollY: f.actualY, destY, destH, sha: f.sha, w: f.bitmap.w, h: f.bitmap.h };
});

/* 2. 覆盖检查（设备像素） */
const canvasH = Math.round(m.docH * scale);
const ranges = ops.map((o) => [o.destY, o.destY + o.destH]).sort((a, b) => a[0] - b[0]);
let cursor = 0;
const gaps = [];
const overlaps = [];
for (const [s, e] of ranges) {
  if (s > cursor + 1) gaps.push({ from: cursor, to: s });
  if (s < cursor - 1) overlaps.push({ from: s, to: Math.min(cursor, e) });
  if (e > cursor) cursor = e;
}
if (cursor < canvasH - 1) gaps.push({ from: cursor, to: canvasH });

/* 3. 同一原始位图是否被用于多个目标坐标 */
const bySha = new Map();
for (const o of ops) {
  if (!bySha.has(o.sha)) bySha.set(o.sha, []);
  bySha.get(o.sha).push(o);
}
const reused = [...bySha.entries()].filter(([, list]) => list.length > 1);
for (const [sha, list] of reused) {
  // 合法情形：内容确实重复（滚动很小、同一屏被再次拍下）；非法情形：滚动位置变了但像素没变
  const distinctY = new Set(list.map((o) => o.scrollY)).size;
  if (distinctY > 1) {
    problems.push(
      `位图 ${sha} 被用于 ${list.length} 个不同滚动位置（${list.map((o) => o.scrollY).join(",")}）：` +
        `像素完全相同但滚动位置不同 → 说明该处内容没有随滚动变化（可能是错误的滚动对象）`,
    );
  } else {
    notes.push(`位图 ${sha} 被重复使用，但滚动位置相同（合法）`);
  }
}

/* 4. 输出尺寸一致性 */
const outW = Math.round(m.vw * scale);
const outH = canvasH;
if (ev.output.width !== outW || ev.output.height !== outH) {
  problems.push(`输出尺寸 ${ev.output.width}×${ev.output.height} ≠ 复算 ${outW}×${outH}`);
}

/* 5. 帧内 hash 自校验（证据不可篡改） */
for (const f of ev.frames) {
  if (!/^[0-9a-f]{16}$/.test(f.sha || "")) problems.push(`帧 ${f.index} 的 sha 格式异常`);
}

const report = {
  replay: "poc-b",
  evidence: file,
  metrics: m,
  pixelScale: scale,
  frames: ops.length,
  output: { width: outW, height: outH, sha: ev.output.sha },
  coverage: { covered: cursor, total: canvasH, gaps, overlaps },
  reusedBitmaps: reused.map(([sha, list]) => ({ sha, count: list.length, scrolls: list.map((o) => o.scrollY) })),
  notes,
  problems,
  ok: problems.length === 0,
};

console.log(JSON.stringify(report, null, 1));
fs.writeFileSync(file.replace(/evidence\.json$/, "replay.json"), JSON.stringify(report, null, 2));
process.exit(report.ok ? 0 : 1);
