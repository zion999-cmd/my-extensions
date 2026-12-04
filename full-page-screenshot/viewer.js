"use strict";

/* 查看页：通过 port 分块接收 PNG → 拼成 dataURL 显示 → 保存 / 复制。
 * 之所以不在 SW 里直接开 blob URL：Service Worker 里没有 URL.createObjectURL。 */

const $ = (id) => document.getElementById(id);

const state = {
  parts: [], // 每个 base64 分块解出来的二进制片段
  received: 0,
  meta: null,
  blob: null,
  objectUrl: null,
  assembled: false,
  actualSize: false,
};

let toastTimer = null;

function showToast(text, kind = "") {
  const node = $("toast");
  node.textContent = text;
  node.className = `toast${kind ? ` ${kind}` : ""}`;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    node.hidden = true;
  }, 2600);
}

function formatBytes(bytes) {
  if (!bytes && bytes !== 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function setProgress(ratio) {
  $("progressBar").style.width = `${Math.max(0, Math.min(1, ratio)) * 100}%`;
}

function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function safeName(title, ext) {
  const base = String(title || "screenshot")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60) || "screenshot";
  return `${base}-${stamp()}.${ext}`;
}

/** 分块 base64 → Uint8Array。整块 atob 一次也行，但分块更省内存也更稳。 */
function base64ToBytes(b64) {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 组装成 Blob 并取 objectURL。
 *  注意：不能用 `data:image/png;base64,...` 直接给 img.src —— 实测 500KB 以上的
 *  data URL 在扩展页会被判成 ERR_INVALID_URL，整张图显示不出来。 */
function assembleBlob() {
  if (state.blob) return state.blob;
  state.blob = new Blob(state.parts, { type: (state.meta && state.meta.mime) || "image/png" });
  state.objectUrl = URL.createObjectURL(state.blob);
  return state.blob;
}

function finish() {
  assembleBlob();

  if (state.meta && state.meta.mime === "application/pdf") {
    finishPdf();
    return;
  }

  const image = $("shot");
  image.onload = () => {
    state.assembled = true;
    $("loading").hidden = true;
    image.hidden = false;
    for (const id of ["saveBtn", "saveJpgBtn", "copyBtn", "zoomBtn", "diagBtn"]) $(id).disabled = false;
  applyFormatLabels();
    const meta = state.meta;
    const how =
      meta.mode === "full" ? (meta.frames > 1 ? `${meta.frames} 帧合成` : "单帧") : meta.scrollMode === "kernel"
        ? "内核渲染"
        : meta.mode === "region"
          ? "框选"
          : meta.mode === "viewport"
            ? "可见区域"
            : meta.frames > 1
              ? `${meta.frames} 屏拼接`
              : "单屏";
    $("meta").textContent = [
      `${meta.width} × ${meta.height} px`,
      meta.nativeScale
        ? `${meta.nativeScale.toFixed(2).replace(/\.?0+$/, "")}x 原生${meta.downsampled ? "（已按容量降采样）" : ""}`
        : "",
      meta.format === "jpeg" ? `保存为 JPEG ${Math.round((meta.jpegQuality || 0.92) * 100)}` : "保存为 PNG",
      how,
      formatBytes(meta.bytes),
    ]
      .filter(Boolean)
      .join(" · ");

    if (meta.qualityRequested && meta.quality && meta.quality < meta.qualityRequested - 0.001) {
      showToast(
        `页面很长，清晰度已从 ${meta.qualityRequested}x 自动降到 ${meta.quality}x（控制体积）。需要矢量清晰可用「导出 PDF」。`,
        "error",
      );
    }

    if (meta.fallbackReason) {
      showToast(`已回退到滚动拼接：${meta.fallbackReason}`, "error");
    }

    if (meta.diag) {
      const d = meta.diag;
      const box = $("diag");
      if (box) {
        box.hidden = false;
        box.textContent =
          `v${d.version} · 视口 ${d.innerWidth}×${d.innerHeight} dpr=${d.dpr} · ` +
          `页面 ${d.cssW}×${d.cssH}（layout ${d.layoutWidth} / scroll ${d.scrollWidth} / 内容右沿 ${d.domRight}）· ` +
          `输出 ${d.outputW}px 宽`;
        if (d.outputW !== d.cssW) {
          box.textContent += " ⚠ 输出宽度 ≠ 页面宽度";
        }
      }
    }

    if (meta.limitation) {
      const box = document.getElementById("note");
      if (box) {
        box.hidden = false;
        box.textContent = `注意：${meta.limitation}`;
      }
    }

    if (meta.incomplete) {
      const box = document.getElementById("warn");
      if (box) {
        box.hidden = false;
        box.textContent =
          `⚠ 本次截图不完整：${meta.incomplete.reason}。` +
          (meta.coverage
            ? `已覆盖 ${Math.round(meta.coverage.covered)} / ${Math.round(meta.coverage.contentHeight)} px。`
            : "") +
          ` 这不是完整截图，请勿当作完整留档。`;
      }
    }

    if (meta.trimmed > 300) {
      // 虚拟滚动（聊天窗口 / 信息流）只渲染视口附近的条目，展开容器后底部是大片空白。
      // 我们裁掉了它，但必须说清楚「内容本身就不在页面里」。
      const note = document.getElementById("note");
      if (note) {
        note.hidden = false;
        note.textContent =
          `已裁掉底部 ${meta.trimmed}px 空白：该页面是虚拟滚动（只渲染视口附近内容），` +
          `未渲染的部分无法一次成型截取。需要完整内容请用「框选区域」分段截取。`;
      }
    }
    $("title").textContent = meta.title || "截图预览";
    document.title = `${meta.title || "截图"} · ${meta.width}×${meta.height}`;
    setProgress(1);
  };
  image.onerror = () => showToast("图片解码失败", "error");
  image.src = state.objectUrl;
}

function triggerDownload(href, filename) {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  showToast(`已保存 ${filename}`);
}

/** 按用户选的输出格式决定主按钮文案与默认保存格式 */
function applyFormatLabels() {
  const fmt = state.meta && state.meta.format === "jpeg" ? "jpeg" : "png";
  const labels = { png: ["保存 PNG", "另存 JPEG"], jpeg: ["保存 JPEG", "另存 PNG"] };
  $("saveBtn").textContent = labels[fmt][0];
  $("saveJpgBtn").textContent = labels[fmt][1];
}

function currentJpegQuality() {
  return (state.meta && state.meta.jpegQuality) || 0.92;
}

function finishPdf() {
  const meta = state.meta;
  $("loading").hidden = true;
  $("pdfView").data = state.objectUrl;
  $("pdfView").hidden = false;

  // PDF 模式：保存按钮改成「保存 PDF」，隐藏 JPG / 复制 / 缩放，额外给「打印」
  for (const id of ["saveJpgBtn", "copyBtn", "zoomBtn"]) $(id).hidden = true;
  $("saveBtn").textContent = "保存 PDF";
  $("saveBtn").disabled = false;
  $("printBtn").hidden = false;
  $("printBtn").disabled = false;

  const pdf = meta.pdf || {};
  $("meta").textContent = [
    pdf.single ? `单页 ${meta.width} × ${meta.height} px` : `${pdf.pages || "多"} 页 · A4 分页`,
    "矢量 PDF（文字可选中）",
    formatBytes(meta.bytes),
    pdf.ms ? `${pdf.ms}ms` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  $("title").textContent = meta.title || "整页 PDF";
  document.title = `${meta.title || "整页"} · PDF`;
  setProgress(1);
  state.assembled = true;
}

/** PDF 的保存：直接存 blob（printToPDF 给的是 PDF 字节流） */
function downloadPdf() {
  triggerDownload(state.objectUrl, safeName(state.meta.title, "pdf"));
}

function printPdf() {
  const frame = window.open(state.objectUrl, "_blank");
  if (frame) setTimeout(() => frame.print?.(), 800);
  else showToast("请允许弹窗后重试，或直接打开 PDF 打印", "error");
}

async function download(kind) {
  if (!state.assembled) return;

  if (kind === "jpeg") {
    // JPEG 要重新编码：用 canvas 转一次，顺便铺白底（否则透明区会变黑）
    const image = $("shot");
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0);
    const blob = await new Promise((resolve) =>
      canvas.toBlob(resolve, "image/jpeg", currentJpegQuality()),
    );
    if (!blob) {
      showToast("JPG 编码失败", "error");
      return;
    }
    const url = URL.createObjectURL(blob);
    triggerDownload(url, safeName(state.meta.title, "jpg"));
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    return;
  }

  triggerDownload(state.objectUrl, safeName(state.meta.title, "png"));
}

async function copyImage() {
  if (!state.assembled) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ [state.blob.type]: state.blob })]);
    showToast("图片已复制到剪贴板");
  } catch (error) {
    showToast(`复制失败：${(error && error.message) || error}`, "error");
  }
}

function toggleZoom() {
  state.actualSize = !state.actualSize;
  $("stage").classList.toggle("actual", state.actualSize);
  $("zoomBtn").textContent = state.actualSize ? "适应窗口" : "原始尺寸";
}

/* ──────────────────────────────── 接收数据 ──────────────────────────────── */

/* Port 消息在页面不可见时可能被丢弃（后台标签被冻结），表现为永远卡在
 * 「正在接收截图…」。所以：只在页面可见时才连接，并在可见性变化 / 断线时重连。 */
const MAX_RETRIES = 4;

let retries = 0;
let port = null;
let started = false;

function startStreaming() {
  if (state.assembled || port) return;

  const sessionId = new URLSearchParams(location.search).get("s");
  if (!sessionId) {
    $("loadingText").textContent = "缺少截图会话 ID。";
    return;
  }

  started = true;
  retries += 1;
  state.parts = [];
  state.received = 0;
  state.blob = null;
  if (state.objectUrl) {
    URL.revokeObjectURL(state.objectUrl);
    state.objectUrl = null;
  }

  port = chrome.runtime.connect({ name: "viewer" });
  port.onMessage.addListener((message) => {
    if (message.type === "missing") {
      $("loadingText").textContent = "截图数据已过期（仅保留最近 3 张），请重新截取。";
      return;
    }
    if (message.type === "meta") {
      state.meta = message;
      $("loadingText").textContent = "正在接收截图…";
      setProgress(0.05);
      return;
    }
    if (message.type === "chunk") {
      try {
        state.parts.push(base64ToBytes(message.data));
      } catch {
        showToast("截图数据损坏", "error");
        return;
      }
      state.received += message.data.length;
      const expected = state.meta && state.meta.bytes ? Math.ceil((state.meta.bytes * 4) / 3) : 0;
      if (expected) setProgress(Math.min(0.97, state.received / expected));
      return;
    }
    if (message.type === "done") {
      finish();
    }
  });

  port.onDisconnect.addListener(() => {
    port = null;
    if (state.assembled) return;
    // 常用场景：数据还没收完页面就被隐藏，消息被丢弃 → 回到可见时重连重取
    if (retries < MAX_RETRIES) {
      $("loadingText").textContent = "连接中断，正在重试…";
      setTimeout(() => {
        if (document.visibilityState === "visible") startStreaming();
      }, 300);
    } else {
      showRetry("与扩展的连接中断，请重新截取。");
    }
  });

  port.postMessage({ type: "load", sessionId });
}

/** 连接迟迟没有进展时（页面不可见导致消息丢失），给用户一个重试入口 */
function showRetry(text) {
  $("loadingText").textContent = text;
  const box = $("loading");
  if (box.querySelector("button")) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn";
  button.textContent = "重新加载图片";
  button.addEventListener("click", () => {
    port = null;
    retries = 0;
    button.remove();
    $("loadingText").textContent = "正在接收截图…";
    startStreaming();
  });
  box.appendChild(button);
}

/** 页面前台后才开始接收，避免后台标签丢消息 */
function bootStreaming() {
  if (document.visibilityState === "visible") {
    startStreaming();
    return;
  }
  // 极端情况下一直是 hidden（例如在后台标签打开），2 秒后硬试一次
  setTimeout(() => {
    if (!started) startStreaming();
  }, 2000);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (state.assembled) return;
  if (!started || retries === 0) startStreaming();
  else if (!port) startStreaming();
});

bootStreaming();

/* ─────────────────────────────────── 交互 ─────────────────────────────────── */

function savePrimary() {
  if (state.meta && state.meta.mime === "application/pdf") return downloadPdf();
  return download(state.meta && state.meta.format === "jpeg" ? "jpeg" : "png");
}

function saveSecondary() {
  return download(state.meta && state.meta.format === "jpeg" ? "png" : "jpeg");
}

$("saveBtn").addEventListener("click", savePrimary);
$("saveJpgBtn").addEventListener("click", saveSecondary);
$("printBtn").addEventListener("click", printPdf);

$("diagBtn").addEventListener("click", async () => {
  const sessionId = new URLSearchParams(location.search).get("s");
  try {
    const res = await chrome.runtime.sendMessage({ type: "EXPORT_DIAGNOSTICS", sessionId });
    if (!res || !res.ok || !res.report) {
      showToast("诊断报告不可用（会话已过期）", "error");
      return;
    }
    const blob = new Blob([JSON.stringify(res.report, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    triggerDownload(url, safeName(res.report.tab && res.report.tab.title, "diag.json"));
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  } catch (error) {
    showToast(`导出失败：${(error && error.message) || error}`, "error");
  }
});
$("copyBtn").addEventListener("click", copyImage);
$("zoomBtn").addEventListener("click", toggleZoom);

document.addEventListener("keydown", (event) => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
    event.preventDefault();
    savePrimary();
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "c" && state.assembled) {
    // 不拦截选中文本的复制，只在没选中内容时复制图片
    if (!String(window.getSelection() || "").trim()) {
      event.preventDefault();
      copyImage();
    }
  }
});
