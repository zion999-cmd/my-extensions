"use strict";

const $ = (id) => document.getElementById(id);
const OPTIONS_KEY = "options";

let tab = null;
let busy = false;

function setStatus(text, kind = "") {
  const node = $("status");
  node.textContent = text;
  node.className = `status${kind ? ` ${kind}` : ""}`;
}

function setBusy(value) {
  busy = value;
  for (const id of ["fullBtn", "pdfBtn", "viewportBtn", "regionBtn"]) $(id).disabled = value;
}

function isBlockedPage(url) {
  if (!url) return true;
  return /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension):/.test(url) ||
    /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(url);
}

function friendlyError(error) {
  const text = String((error && error.message) || error || "");
  if (/Cannot access|host permission/i.test(text)) {
    return "此页面不允许注入脚本（浏览器内部页面 / 扩展商店）。";
  }
  return text || "未知错误";
}

async function startFull() {
  if (busy || !tab) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许截图（浏览器内部页面 / 扩展商店）。", "error");
    return;
  }

  setBusy(true);
  setStatus("截取中…页面会自动滚动，完成后在新标签页打开预览。");

  try {
    const response = await chrome.runtime.sendMessage({
      type: "START_CAPTURE",
      tabId: tab.id,
      mode: "full",
      hideFixed: $("hideFixed").checked,
      kernel: options.kernel !== false && (await chrome.permissions.contains({ permissions: ["debugger"] }).catch(() => false)),
    });
    if (!response || !response.ok) throw new Error((response && response.error) || "启动失败");
    // 弹窗必须关闭：否则用户看到的页面焦点仍在弹窗上，也容易被误操作打断
    window.close();
  } catch (error) {
    setStatus(friendlyError(error), "error");
    setBusy(false);
  }
}

async function startPdf() {
  if (busy || !tab) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许导出（浏览器内部页面 / 扩展商店）。", "error");
    return;
  }

  const granted = await chrome.permissions.contains({ permissions: ["debugger"] }).catch(() => false);
  if (!granted) {
    setStatus("导出 PDF 需要先在「高保真模式」里授权。", "error");
    $("kernelToggle").focus();
    return;
  }

  setBusy(true);
  setStatus("生成 PDF 中…（打印管线，通常 0.3–1 秒）");

  try {
    const response = await chrome.runtime.sendMessage({
      type: "START_CAPTURE",
      tabId: tab.id,
      mode: "pdf",
    });
    if (!response || !response.ok) throw new Error((response && response.error) || "启动失败");
    window.close();
  } catch (error) {
    setStatus(friendlyError(error), "error");
    setBusy(false);
  }
}

async function startViewport() {
  if (busy || !tab) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许截图（浏览器内部页面 / 扩展商店）。", "error");
    return;
  }

  setBusy(true);
  setStatus("正在截取可见区域…");
  try {
    const response = await chrome.runtime.sendMessage({
      type: "START_CAPTURE",
      tabId: tab.id,
      mode: "viewport",
    });
    if (!response || !response.ok) throw new Error((response && response.error) || "启动失败");
    window.close();
  } catch (error) {
    setStatus(friendlyError(error), "error");
    setBusy(false);
  }
}

async function startRegion() {
  if (busy || !tab) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许截图（浏览器内部页面 / 扩展商店）。", "error");
    return;
  }

  setBusy(true);
  try {
    const response = await chrome.runtime.sendMessage({ type: "START_REGION", tabId: tab.id });
    if (!response || !response.ok) throw new Error((response && response.error) || "启动失败");
    window.close();
  } catch (error) {
    setStatus(friendlyError(error), "error");
    setBusy(false);
  }
}

let options = { hideFixed: true, kernel: true };

async function loadOptions() {
  try {
    const stored = await chrome.storage.local.get(OPTIONS_KEY);
    if (stored && stored.options) options = { ...options, ...stored.options };
    if (typeof options.hideFixed === "boolean") $("hideFixed").checked = options.hideFixed;
  } catch {
    /* 用默认值 */
  }
}

async function saveOptions() {
  try {
    await chrome.storage.local.set({
      [OPTIONS_KEY]: { hideFixed: $("hideFixed").checked, kernel: options.kernel },
    });
  } catch {
    /* 忽略 */
  }
}

/* ── 高保真（内核渲染）权限 ── */
async function refreshKernelState() {
  const toggle = $("kernelToggle");
  const label = $("kernelState");
  let granted = false;
  try {
    granted = await chrome.permissions.contains({ permissions: ["debugger"] });
  } catch {
    granted = false;
  }
  toggle.checked = granted && options.kernel !== false;
  label.textContent = granted ? "已授权" : "需授权";
  label.className = `state${granted ? " on" : ""}`;
  return granted;
}

async function onKernelToggle() {
  const toggle = $("kernelToggle");
  if (!toggle.checked) {
    options.kernel = false;
    await saveOptions();
    await refreshKernelState();
    return;
  }
  const granted = await chrome.permissions.request({ permissions: ["debugger"] });
  options.kernel = !!granted;
  await saveOptions();
  await refreshKernelState();
  if (!granted) {
    setStatus("未授权：将使用滚动拼接模式（效果稍差但兼容性最好）。", "error");
    return;
  }
  setStatus("已启用高保真模式：截图时 Chrome 会显示「正在调试此浏览器」提示条。");
}

function bindEvents() {
  $("fullBtn").addEventListener("click", startFull);
  $("pdfBtn").addEventListener("click", startPdf);
  $("viewportBtn").addEventListener("click", startViewport);
  $("regionBtn").addEventListener("click", startRegion);
  $("hideFixed").addEventListener("change", saveOptions);
  $("kernelToggle").addEventListener("change", onKernelToggle);
}

(async () => {
  bindEvents();
  await loadOptions();
  await refreshKernelState();

  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    tab = null;
  }

  if (!tab) {
    setStatus("找不到当前标签页。", "error");
    setBusy(true);
    return;
  }

  $("pageTitle").textContent = tab.title || tab.url || "";

  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许截图（浏览器内部页面 / 扩展商店）。", "error");
    setBusy(true);
    return;
  }

  const badgeError = await chrome.action.getBadgeText({ tabId: tab.id }).catch(() => "");
  if (badgeError === "!") {
    setStatus("上次截图失败，可重试；仍失败时试试「框选区域」。", "error");
    chrome.action.setBadgeText({ tabId: tab.id, text: "" }).catch(() => {});
  }

  setStatus("点击「整页截取」后本面板会自动关闭。");
  await preflight();
})();

/** 预检：提前算出会截几屏，避免「点了整页却只得到当前页」的困惑。
 *  页面本身不滚动（内容在内部滚动容器里）时如实说明。 */
async function preflight() {
  if (!tab) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: "PREFLIGHT", tabId: tab.id });
    if (!response || !response.ok || !response.probe) return;
    const probe = response.probe;
    const frames = probe.contentH <= probe.viewH ? 1 : Math.ceil((probe.contentH - probe.viewH) / probe.viewH) + 1;

    if (frames <= 1) {
      $("fullSub").textContent = `内容已在视口内（${Math.round(probe.contentH)}px，1 屏）`;
      setStatus("该页面内容不足一屏；若是内部滚动区域，试试「框选区域」。");
      return;
    }

    const where = probe.mode === "element" ? "内部滚动区域" : "页面";
    $("fullSub").textContent = `预计 ${frames} 屏 · ${where} ${Math.round(probe.contentH)}px`;

    const kernelReady = await chrome.permissions.contains({ permissions: ["debugger"] }).catch(() => false);
    if (kernelReady) {
      const blocks = Math.ceil((probe.contentH * (probe.dpr || 1)) / 16384);
      setStatus(
        `截图约 1 秒${blocks > 1 ? `（${blocks} 块）` : ""}；「导出 PDF」更快（打印管线，约 0.3 秒，文字可选中）。`,
      );
    } else {
      setStatus(`滚动拼接：将截取 ${frames} 屏，约需 ${Math.ceil(frames * 0.6)} 秒（Chrome 限速 2 张/秒）。`);
    }
  } catch {
    /* 预检失败不阻塞使用 */
  }
}
