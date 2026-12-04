"use strict";

const $ = (id) => document.getElementById(id);
const OPTIONS_KEY = "options";

let tab = null;
let busy = false;
let options = { format: "png", jpegQuality: 0.92, scale: 1, hideFixed: true };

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
  $("scale").value = String(options.scale === 2 ? 2 : 1);
  const value =
    options.format === "jpeg" ? `jpeg:${options.jpegQuality || 0.92}` : "png";
  $("format").value = value;
  if (!$("format").value) $("format").value = "png";
  $("hideFixed").checked = options.hideFixed !== false;
}

async function saveOptions() {
  const raw = $("format").value || "png";
  if (raw.startsWith("jpeg:")) {
    options.format = "jpeg";
    options.jpegQuality = Number(raw.split(":")[1]) || 0.92;
  } else {
    options.format = "png";
    options.jpegQuality = 0.92;
  }
  options.scale = $("scale").value === "2" ? 2 : 1;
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
      format: options.format,
      jpegQuality: options.jpegQuality,
      scale: options.scale,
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
    const response = await chrome.runtime.sendMessage({
      type: "START_REGION",
      tabId: tab.id,
      format: options.format,
      jpegQuality: options.jpegQuality,
      scale: options.scale,
    });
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
    const scale = options.scale === 2 ? 2 : 1;
    const w = Math.round(probe.vw * scale);
    const h = Math.round(probe.contentH * scale);

    $("fullSub").textContent = `一次成型 · ${w}×${h}px`;
    const notes = [];
    if (probe.hasScroller) notes.push("分栏/内部滚动容器将展开为整页");
    if (probe.fixedCount) notes.push(`隐藏 ${probe.fixedCount} 个固定浮层`);
    const fmt = options.format === "jpeg" ? `JPEG ${Math.round((options.jpegQuality || 0.92) * 100)}` : "PNG 无损";
    setStatus(
      `输出 ${w}×${h}px（${scale === 2 ? "2x" : "1:1"}）· ${fmt}${notes.length ? `；${notes.join("；")}` : ""}。`,
      "ok",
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
  $("scale").addEventListener("change", async () => {
    await saveOptions();
    await preflight();
  });
  $("format").addEventListener("change", async () => {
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
