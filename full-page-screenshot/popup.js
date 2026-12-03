"use strict";

const $ = (id) => document.getElementById(id);
const OPTIONS_KEY = "options";

let tab = null;
let busy = false;
let options = { quality: 2, hideFixed: true };

function setStatus(text, kind = "") {
  const node = $("status");
  node.textContent = text;
  node.className = `status${kind ? ` ${kind}` : ""}`;
}

function setBusy(value) {
  busy = value;
  for (const id of ["fullBtn", "viewportBtn", "regionBtn", "pdfBtn"]) $(id).disabled = value;
}

function isBlockedPage(url) {
  if (!url) return true;
  return (
    /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension):/.test(url) ||
    /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(url)
  );
}

async function loadOptions() {
  try {
    const stored = await chrome.storage.local.get(OPTIONS_KEY);
    if (stored && stored.options) options = { ...options, ...stored.options };
  } catch {
    /* 默认值 */
  }
  $("quality").value = String(options.quality || 2);
  $("hideFixed").checked = options.hideFixed !== false;
}

async function saveOptions() {
  options.quality = Number($("quality").value) || 2;
  options.hideFixed = $("hideFixed").checked;
  try {
    await chrome.storage.local.set({ [OPTIONS_KEY]: options });
  } catch {
    /* 忽略 */
  }
}

async function startCapture(mode) {
  if (busy || !tab) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许截取（浏览器内部页面 / 扩展商店）。", "error");
    return;
  }

  setBusy(true);
  setStatus(mode === "pdf" ? "生成整页 PDF…" : "整页渲染中…");

  try {
    const response = await chrome.runtime.sendMessage({
      type: "START_CAPTURE",
      tabId: tab.id,
      mode,
      quality: options.quality,
      hideFixed: options.hideFixed,
    });
    if (!response || !response.ok) throw new Error((response && response.error) || "启动失败");
    window.close(); // 面板必须关掉，让页面获得焦点
  } catch (error) {
    setStatus(String((error && error.message) || error), "error");
    setBusy(false);
  }
}

async function startRegion() {
  if (busy || !tab) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许截取（浏览器内部页面 / 扩展商店）。", "error");
    return;
  }
  setBusy(true);
  try {
    const response = await chrome.runtime.sendMessage({ type: "START_REGION", tabId: tab.id });
    if (!response || !response.ok) throw new Error((response && response.error) || "启动失败");
    window.close();
  } catch (error) {
    setStatus(String((error && error.message) || error), "error");
    setBusy(false);
  }
}

/** 预检：告诉用户将输出多大的图，避免「点了只有一屏」的困惑 */
async function preflight() {
  if (!tab) return;
  try {
    const response = await chrome.runtime.sendMessage({ type: "PREFLIGHT", tabId: tab.id });
    if (!response || !response.ok || !response.probe) return;
    const probe = response.probe;
    const scale = options.quality || 2;
    const w = Math.round(probe.vw * scale);
    const h = Math.round(probe.contentH * scale);

    $("fullSub").textContent = `一次成型 · ${w}×${h}px`;
    const notes = [];
    if (probe.hasScroller) notes.push("内部滚动容器将展开为整页");
    if (probe.fixedCount) notes.push(`会隐藏 ${probe.fixedCount} 个固定浮层`);
    setStatus(
      `输出 ${w}×${h}px（${scale}x）${notes.length ? `；${notes.join("；")}` : ""}。`,
    );
  } catch {
    /* 预检失败不阻塞 */
  }
}

function bindEvents() {
  $("fullBtn").addEventListener("click", () => startCapture("full"));
  $("pdfBtn").addEventListener("click", () => startCapture("pdf"));
  $("viewportBtn").addEventListener("click", () => startCapture("viewport"));
  $("regionBtn").addEventListener("click", startRegion);
  $("quality").addEventListener("change", async () => {
    await saveOptions();
    await preflight();
  });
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
    setStatus("此页面不允许截取（浏览器内部页面 / 扩展商店）。", "error");
    setBusy(true);
    return;
  }

  setStatus("点击「截取整页」后本面板会自动关闭。");
  await preflight();
})();
