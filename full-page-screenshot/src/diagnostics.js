/**
 * diagnostics.js — 结构化诊断记录（P0-06）
 *
 * 每次截图一个 sessionId，记录坐标体系、引擎选择、每块的实际参数与实测位图尺寸、
 * 覆盖/缺口/重叠、最终输出与降级原因。可导出 JSON。
 *
 * 隐私：不记录网页正文、Cookie。只记录尺寸、位置、结构统计。
 */

const MAX_SESSIONS = 5;
const sessions = new Map();

export function createDiagnostics({ tabId, url, title, engine, version, chromeVersion }) {
  const sessionId = `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  const diag = {
    sessionId,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    extensionVersion: version,
    chromeVersion,
    tab: { id: tabId, url: sanitizeUrl(url), title: (title || "").slice(0, 120) },
    engine,
    engineReason: "",
    coordinateSystem: {},
    structure: null,
    plan: [],
    frames: [],
    composition: null,
    output: null,
    coverage: null,
    degradation: [],
    errors: [],
    timings: {},
  };
  sessions.set(sessionId, diag);
  while (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  return diag;
}

function sanitizeUrl(url) {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`; // 丢掉 query/hash，避免带敏感参数
  } catch {
    return "";
  }
}

export function getDiagnostics(sessionId) {
  return sessions.get(sessionId) || null;
}

export function markTiming(diag, key, ms) {
  if (!diag) return;
  diag.timings[key] = Math.round(ms);
}

export function noteDegradation(diag, reason, detail) {
  if (!diag) return;
  diag.degradation.push({ reason, detail: detail || null, at: new Date().toISOString() });
}

export function noteError(diag, error) {
  if (!diag) return;
  diag.errors.push({
    message: String((error && error.message) || error),
    stack: (error && error.stack ? String(error.stack) : "").split("\n").slice(0, 6).join("\n"),
    at: new Date().toISOString(),
  });
}

export function finishDiagnostics(diag, { output, coverage, composition }) {
  if (!diag) return;
  diag.finishedAt = new Date().toISOString();
  if (output) diag.output = output;
  if (coverage) diag.coverage = coverage;
  if (composition) diag.composition = composition;
}

/** 可导出的 JSON（已剔除敏感信息；位图只保留尺寸与可选 base64） */
export function exportDiagnostics(sessionId, { includeBitmaps = false, bitmaps = null } = {}) {
  const diag = sessions.get(sessionId);
  if (!diag) return null;
  const copy = JSON.parse(JSON.stringify(diag));
  if (includeBitmaps && bitmaps) {
    copy.frames = copy.frames.map((f, i) => ({ ...f, bitmapBase64: bitmaps[i] || null }));
  }
  return copy;
}
