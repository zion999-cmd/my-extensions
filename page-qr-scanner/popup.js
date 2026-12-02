"use strict";

const $ = (id) => document.getElementById(id);
const ALL_URLS = { origins: ["<all_urls>"] };

const KIND_LABELS = {
  url: "网址",
  email: "邮箱",
  tel: "电话",
  wifi: "WiFi",
  vcard: "名片",
  text: "文本",
};
const PLAIN_KINDS = new Set(["text", "url-or-text"]);

let tab = null;
let results = [];
let busy = false;
let permGranted = false;

/* ------------------------------------------------------------------ helpers */

function setStatus(text, mode) {
  const el = $("status");
  el.className = `status${mode ? ` ${mode}` : ""}`;
  el.textContent = "";
  if (mode === "spin") {
    el.classList.add("spin");
    const dot = document.createElement("span");
    dot.className = "dot";
    el.appendChild(dot);
  }
  el.append(text);
}

function setBusy(value) {
  busy = value;
  for (const id of ["scanBtn", "deepBtn", "regionBtn"]) {
    $(id).disabled = value;
  }
}

function friendlyError(error) {
  const text = String((error && error.message) || error || "");
  if (/chrome:\/\/|edge:\/\/|Cannot access|host permission|Cannot access contents/i.test(text)) {
    return "此页面不允许注入脚本（浏览器内部页面 / 扩展商店 / 未授权）。";
  }
  if (/file:\/\//i.test(text) || /Cannot access a file/i.test(text)) {
    return "本地文件页面需要在扩展详情里开启「允许访问文件网址」。";
  }
  return text || "未知错误";
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;top:-1000px;opacity:0;";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch {
      ok = false;
    }
    area.remove();
    return ok;
  }
}

function isBlockedPage(url) {
  if (!url) return false;
  return /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension):/.test(url) ||
    /^https:\/\/(chromewebstore\.google\.com|chrome\.google\.com\/webstore)/.test(url);
}

/* ---------------------------------------------------------------- permission */

async function refreshPermission() {
  const btn = $("permBtn");
  let granted = false;
  try {
    granted = await chrome.permissions.contains(ALL_URLS);
  } catch {
    granted = false;
  }
  btn.disabled = false;
  btn.classList.toggle("on", granted);
  permGranted = granted;
  btn.textContent = granted ? "跨域已开" : "跨域图片";
  btn.title = granted
    ? "已允许读取跨域图片，点击可收回权限"
    : "跨域图片（CDN 上的二维码）需要此权限才能识别";
  return granted;
}

async function onPermClick() {
  const granted = await refreshPermission();
  if (granted) {
    await chrome.permissions.remove(ALL_URLS);
    setStatus("已收回跨域图片权限。", "");
  } else {
    const ok = await chrome.permissions.request(ALL_URLS);
    if (ok) {
      setStatus("已获得跨域图片权限，重新扫描…", "ok");
      await refreshPermission();
      setTimeout(() => scan(false), 250);
      return;
    }
    setStatus("未授权：跨域（CDN）图片无法识别，仅同源图片可读。", "warn");
  }
  await refreshPermission();
}

/* --------------------------------------------------------------------- scan */

async function scan(deep) {
  if (!tab || busy) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许注入脚本（浏览器内部页面 / 扩展商店）。", "err");
    return;
  }

  setBusy(true);
  results = [];
  render();
  setStatus(deep ? "深度扫描中，遍历全部图片…" : "扫描中…", "spin");

  try {
    const report = await chrome.runtime.sendMessage({
      type: "SCAN_TAB",
      tabId: tab.id,
      deep,
    });
    if (!report) throw new Error("后台没有响应，请重新打开扩展");
    if (report.error) throw new Error(report.error);

    results = report.results || [];
    render();
    summarize(report);
  } catch (error) {
    setStatus(friendlyError(error), "err");
  } finally {
    setBusy(false);
  }
}

function summarize(report) {
  const count = results.length;
  if (count > 0) {
    const extra = [];
    if (report.unreachable) extra.push(`${report.unreachable} 张跨域图片读不到`);
    if (report.skipped) extra.push(`${report.skipped} 个元素未扫（可深度扫描）`);
    setStatus(
      `找到 ${count} 个二维码${extra.length ? `（${extra.join("，")}）` : ""}`,
      "ok",
    );
    return;
  }
  if (report && report.unreachable) {
    const scanned = Math.max(0, (report.total || 0) - (report.skipped || 0));
    setStatus(
      permGranted
        ? `未识别到二维码：有 ${report.unreachable} 张跨域图片读取失败（可能需登录或防盗链），可试试「框选区域」。`
        : `未识别到二维码：已扫描 ${scanned} 张同源图片，另有 ${report.unreachable} 张跨域图片需授权后才能读取（点右上角「跨域图片」）。`,
      "warn",
    );
    return;
  }
  if (report && report.skipped) {
    const scanned = Math.max(0, (report.total || 0) - (report.skipped || 0));
    setStatus(
      `已扫描 ${scanned} 张图片，还有 ${report.skipped} 张未扫，试试「深度扫描」。`,
      "warn",
    );
    return;
  }
  if (report && report.errors && report.errors.length) {
    setStatus(`未发现二维码（部分区域扫描失败：${report.errors[0]}）`, "warn");
    return;
  }
  setStatus("没有发现二维码。可试试「深度扫描」或「框选区域」。", "warn");
}

/* ------------------------------------------------------------------- render */

function render() {
  const list = $("list");
  list.textContent = "";
  for (const item of results) list.appendChild(createCard(item));
}

function createCard(item) {
  const li = document.createElement("li");
  li.className = "item";

  const meta = document.createElement("div");
  meta.className = "meta";
  const kind = document.createElement("span");
  const plain = PLAIN_KINDS.has(item.kind);
  kind.className = plain ? "kind plain" : "kind";
  kind.textContent = KIND_LABELS[item.kind] || "内容";
  meta.appendChild(kind);

  if ((item.count || 1) > 1) {
    const dup = document.createElement("span");
    dup.textContent = `×${item.count}`;
    meta.appendChild(dup);
  }

  const from = document.createElement("span");
  from.className = "from";
  from.textContent =
    item.from === "canvas"
      ? "画布"
      : item.from === "background"
        ? "背景图"
        : item.from === "image"
          ? "图片"
          : "图片";
  meta.appendChild(from);
  li.appendChild(meta);

  const text = document.createElement("div");
  text.className = "text";
  text.textContent = item.text;
  li.appendChild(text);

  if (item.text.length > 90) {
    const more = document.createElement("button");
    more.className = "more";
    more.type = "button";
    more.textContent = "展开全部";
    more.addEventListener("click", () => {
      const open = text.classList.toggle("open");
      more.textContent = open ? "收起" : "展开全部";
    });
    li.appendChild(more);
  }

  const row = document.createElement("div");
  row.className = "row";

  const copyBtn = document.createElement("button");
  copyBtn.className = "lead";
  copyBtn.type = "button";
  copyBtn.textContent = "复制";
  copyBtn.addEventListener("click", async () => {
    const ok = await copyText(item.text);
    copyBtn.textContent = ok ? "已复制" : "复制失败";
    setTimeout(() => {
      copyBtn.textContent = "复制";
    }, 1200);
  });
  row.appendChild(copyBtn);

  if (/^(https?|chrome):\/\//i.test(item.text)) {
    const open = document.createElement("button");
    open.type = "button";
    open.textContent = "打开链接";
    open.addEventListener("click", () => {
      chrome.tabs.create({ url: item.text });
    });
    row.appendChild(open);
  }

  if (item.id && tab) {
    const locate = document.createElement("button");
    locate.type = "button";
    locate.textContent = "定位";
    locate.addEventListener("click", async () => {
      const response = await chrome.runtime.sendMessage({
        type: "HIGHLIGHT",
        tabId: tab.id,
        frameId: item.frameId ?? 0,
        id: item.id,
      });
      setStatus(
        response && response.ok
          ? "已在页面上高亮该二维码。"
          : "无法定位：页面可能已刷新，请重新扫描。",
        response && response.ok ? "" : "warn",
      );
    });
    row.appendChild(locate);
  }

  li.appendChild(row);
  return li;
}

/* ------------------------------------------------------------------- region */

async function startRegion() {
  if (!tab || busy) return;
  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许注入脚本（浏览器内部页面 / 扩展商店）。", "err");
    return;
  }
  setBusy(true);
  try {
    const response = await chrome.runtime.sendMessage({
      type: "START_REGION",
      tabId: tab.id,
    });
    if (!response || !response.ok) throw new Error(response && response.error);
    // The popup must close, otherwise it keeps stealing focus from the page.
    window.close();
  } catch (error) {
    setStatus(friendlyError(error), "err");
  } finally {
    setBusy(false);
  }
}

/* --------------------------------------------------------------------- init */

function bindEvents() {
  $("scanBtn").addEventListener("click", () => scan(false));
  $("deepBtn").addEventListener("click", () => scan(true));
  $("regionBtn").addEventListener("click", startRegion);
  $("permBtn").addEventListener("click", onPermClick);
}

(async () => {
  bindEvents();
  try {
    [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch {
    tab = null;
  }

  if (!tab) {
    setStatus("找不到当前标签页。", "err");
    return;
  }

  if (tab.title) $("sub").textContent = tab.title;

  await refreshPermission();

  if (isBlockedPage(tab.url)) {
    setStatus("此页面不允许注入脚本（浏览器内部页面 / 扩展商店）。", "err");
    return;
  }

  scan(false);
})();
