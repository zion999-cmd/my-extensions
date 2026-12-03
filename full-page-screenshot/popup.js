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
  for (const id of ["fullBtn", "viewportBtn", "regionBtn"]) $(id).disabled = value;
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
    });
    if (!response || !response.ok) throw new Error((response && response.error) || "启动失败");
    // 弹窗必须关闭：否则用户看到的页面焦点仍在弹窗上，也容易被误操作打断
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

async function loadOptions() {
  try {
    const { options } = await chrome.storage.local.get(OPTIONS_KEY);
    if (options && typeof options.hideFixed === "boolean") {
      $("hideFixed").checked = options.hideFixed;
    }
  } catch {
    /* 默认值即可 */
  }
}

async function saveOptions() {
  try {
    await chrome.storage.local.set({ [OPTIONS_KEY]: { hideFixed: $("hideFixed").checked } });
  } catch {
    /* 忽略 */
  }
}

function bindEvents() {
  $("fullBtn").addEventListener("click", startFull);
  $("viewportBtn").addEventListener("click", startViewport);
  $("regionBtn").addEventListener("click", startRegion);
  $("hideFixed").addEventListener("change", saveOptions);
}

(async () => {
  bindEvents();
  await loadOptions();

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
    setStatus(`将截取 ${frames} 屏，约需 ${Math.ceil(frames * 0.6)} 秒（Chrome 限速 2 张/秒）。`);
  } catch {
    /* 预检失败不阻塞使用 */
  }
}
