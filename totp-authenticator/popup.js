"use strict";

/* popup.js — 列表 / 编辑两个视图 + 每 250ms 的实时刷新。
 * 所有密钥只在本地：读取 → 生成 → 展示，没有任何网络请求。 */

const $ = (id) => document.getElementById(id);

const TICK_MS = 250;

const state = {
  accounts: [],
  mode: "persist",
  view: "list", // list | edit
  editingId: null,
  codes: new Map(), // id → { code, counter, digits, period, error }
  cards: new Map(), // id → { code, secs, fill, bar, li }
  inflight: new Set(),
  timer: null,
  revealed: false,
  lastDeleted: null,
};

/* ───────────────────────────────────────── 小工具 ───────────────────────────────────────── */

const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text != null) node.textContent = text;
  return node;
};

function groupCode(code) {
  const half = Math.ceil(code.length / 2);
  return `${code.slice(0, half)} ${code.slice(half)}`;
}

function nameOf(account) {
  return account.issuer || account.label || "未命名";
}

function sublineOf(account) {
  if (account.issuer && account.label) return account.label;
  if (account.label) return account.label;
  return `${account.type.toUpperCase()} · ${account.digits} 位`;
}

let toastTimer = null;

function showToast(message, options = {}) {
  const toast = $("toast");
  toast.textContent = "";
  toast.appendChild(el("span", "", message));
  if (options.actionLabel && options.onAction) {
    const button = el("button", "", options.actionLabel);
    button.type = "button";
    button.addEventListener("click", () => {
      hideToast();
      options.onAction();
    });
    toast.appendChild(button);
  }
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(hideToast, options.duration || 2600);
}

function hideToast() {
  $("toast").hidden = true;
}

function updateSubtitle() {
  const count = state.accounts.length;
  const mode = state.mode === "session" ? "仅本次会话" : "本地保存";
  $("subtitle").textContent = count ? `${count} 个账号 · ${mode}` : "本地保存 · 不上传";
}

/* ─────────────────────────────────────── 视图切换 ──────────────────────────────────────── */

function render() {
  const editing = state.view === "edit";
  $("listView").hidden = editing;
  $("editView").hidden = !editing;
  $("addBtn").hidden = editing;
  if (editing) {
    updateSubtitle();
    return;
  }
  renderList();
  updateSubtitle();
}

function renderList() {
  const list = $("list");
  list.textContent = "";
  state.cards.clear();
  $("empty").hidden = state.accounts.length > 0;

  for (const account of state.accounts) {
    list.appendChild(buildCard(account));
    paintCode(account.id);
    if (account.type === "hotp") {
      paintHotp(account.id);
      // HOTP 不参与时钟循环，首次渲染时主动生成一次
      if (!state.codes.has(account.id)) generateOne(account);
    } else {
      paintTiming(account.id, Date.now());
    }
  }
}

function buildCard(account) {
  const li = el("li", account.type === "hotp" ? "card plain" : "card");
  li.dataset.id = account.id;

  const top = el("div", "card-top");
  const names = el("div", "names");
  names.appendChild(el("div", "issuer", nameOf(account)));
  names.appendChild(el("div", "label", sublineOf(account)));

  const tools = el("div", "tools");
  const editBtn = el("button", "icon", "✎");
  editBtn.type = "button";
  editBtn.title = "编辑";
  editBtn.addEventListener("click", () => openEditor(account));
  const delBtn = el("button", "icon", "🗑");
  delBtn.type = "button";
  delBtn.title = "删除";
  delBtn.addEventListener("click", () => deleteAccount(account.id));
  tools.append(editBtn, delBtn);

  top.append(names, tools);

  const main = el("div", "card-main");
  const code = el("span", "code", "······");
  code.title = "点击复制";
  code.addEventListener("click", () => copyCode(account.id));

  let secs;
  if (account.type === "hotp") {
    secs = el("span", "secs", "");
    const step = el("button", "step", "下一个");
    step.type = "button";
    step.title = "计数器 +1 并重新生成";
    step.addEventListener("click", () => bumpHotp(account.id));
    main.append(code, secs, step);
  } else {
    secs = el("span", "secs", "");
    main.append(code, secs);
  }

  const bar = el("div", "bar");
  const fill = el("div", "bar-fill");
  bar.appendChild(fill);
  if (account.type === "hotp") bar.hidden = true;

  li.append(top, main, bar);
  state.cards.set(account.id, { code, secs, fill, bar, li });
  return li;
}

/* ───────────────────────────────────────── 绘制 ────────────────────────────────────────── */

function accountById(id) {
  return state.accounts.find((a) => a.id === id) || null;
}

function paintCode(id) {
  const ref = state.cards.get(id);
  if (!ref) return;
  const entry = state.codes.get(id);
  if (!entry) {
    ref.code.textContent = "······";
    ref.code.classList.remove("error");
    return;
  }
  if (entry.error) {
    ref.code.textContent = entry.error;
    ref.code.classList.add("error");
    return;
  }
  ref.code.classList.remove("error");
  ref.code.textContent = groupCode(entry.code);
}

function paintTiming(id, now) {
  const ref = state.cards.get(id);
  const account = accountById(id);
  if (!ref || !account || account.type === "hotp") return;
  const period = account.period || 30;
  const secondsLeft = period - (Math.floor(now / 1000) % period);
  const urgent = secondsLeft <= 5;
  ref.secs.textContent = `${secondsLeft}s`;
  ref.secs.classList.toggle("urgent", urgent);
  ref.fill.style.width = `${(secondsLeft / period) * 100}%`;
  ref.fill.classList.toggle("urgent", urgent);
}

function paintHotp(id) {
  const ref = state.cards.get(id);
  const account = accountById(id);
  if (!ref || !account) return;
  ref.secs.textContent = `#${account.counter || 0}`;
  ref.secs.classList.remove("urgent");
}

/* ──────────────────────────────────────── 时钟循环 ──────────────────────────────────────── */

function startClock() {
  stopClock();
  state.timer = setInterval(tick, TICK_MS);
  tick();
}

function stopClock() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
}

function tick() {
  const now = Date.now();
  for (const account of state.accounts) {
    if (account.type === "hotp") continue;
    paintTiming(account.id, now);

    const period = account.period || 30;
    const counter = TOTP.totpCounter(period, now);
    const cached = state.codes.get(account.id);
    if (cached && cached.counter === counter && !cached.error) continue;
    if (state.inflight.has(account.id)) continue;

    state.inflight.add(account.id);
    TOTP.generate(account, { timestamp: now })
      .then((result) => {
        state.codes.set(account.id, result);
        paintCode(account.id);
      })
      .catch((error) => {
        state.codes.set(account.id, { error: String(error.message || error) });
        paintCode(account.id);
      })
      .finally(() => state.inflight.delete(account.id));
  }
}

async function generateOne(account) {
  try {
    const result = await TOTP.generate(account);
    state.codes.set(account.id, result);
    paintCode(account.id);
    if (account.type === "hotp") paintHotp(account.id);
    else paintTiming(account.id, Date.now());
  } catch (error) {
    state.codes.set(account.id, { error: String(error.message || error) });
    paintCode(account.id);
  }
}

/* ──────────────────────────────────────── 账号操作 ─────────────────────────────────────── */

async function persist() {
  try {
    await Vault.save(state.accounts, state.mode);
  } catch (error) {
    showToast(`保存失败：${error.message || error}`);
  }
}

async function copyCode(id) {
  const entry = state.codes.get(id);
  if (!entry || !entry.code) {
    showToast("验证码还没生成，稍后再试");
    return;
  }
  try {
    await navigator.clipboard.writeText(entry.code);
    showToast(`已复制 ${groupCode(entry.code)}`);
  } catch (error) {
    showToast(`复制失败：${error.message || error}`);
  }
}

async function bumpHotp(id) {
  const account = accountById(id);
  if (!account) return;
  account.counter = Math.max(0, parseInt(account.counter || 0, 10) || 0) + 1;
  await persist();
  await generateOne(account);
}

async function deleteAccount(id) {
  const index = state.accounts.findIndex((a) => a.id === id);
  if (index < 0) return;
  const [account] = state.accounts.splice(index, 1);
  state.lastDeleted = { account, index };
  state.codes.delete(id);
  await persist();
  renderList();
  updateSubtitle();
  showToast(`已删除 ${nameOf(account)}`, {
    actionLabel: "撤销",
    duration: 5000,
    onAction: undoDelete,
  });
}

async function undoDelete() {
  const saved = state.lastDeleted;
  if (!saved) return;
  state.lastDeleted = null;
  state.accounts.splice(Math.min(saved.index, state.accounts.length), 0, saved.account);
  await persist();
  renderList();
  updateSubtitle();
  tick();
  showToast(`已恢复 ${nameOf(saved.account)}`);
}

/* ───────────────────────────────────────── 编辑器 ──────────────────────────────────────── */

function setEditStatus(message, kind = "") {
  const node = $("editStatus");
  node.textContent = message || "";
  node.className = `status${kind ? ` ${kind}` : ""}`;
}

function setRevealed(revealed) {
  state.revealed = revealed;
  $("secretInput").type = revealed ? "text" : "password";
  $("revealBtn").textContent = revealed ? "隐藏" : "显示";
}

function ensurePeriodOption(period) {
  const select = $("periodInput");
  const value = String(period);
  if (![...select.options].some((option) => option.value === value)) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = value;
    select.appendChild(option);
  }
  select.value = value;
}

function syncTypeUI() {
  const isHotp = $("typeInput").value === "hotp";
  $("counterField").hidden = !isHotp;
}

function hintSecret() {
  const input = $("secretInput").value.trim();
  const node = $("secretHint");
  if (!input) {
    node.textContent = "";
    node.classList.remove("warn");
    return;
  }
  const info = TOTP.inspectSecret(input);
  node.classList.toggle("warn", !info.valid);
  node.classList.toggle("note", info.valid && !!info.warning);
  if (!info.valid) {
    node.textContent = info.warning;
    return;
  }
  node.textContent = info.warning || `有效密钥 · ${info.bytes} 字节`;
}

function openEditor(account = null) {
  state.view = "edit";
  state.editingId = account ? account.id : null;

  $("editTitle").textContent = account ? "编辑账号" : "添加账号";
  $("delBtn").hidden = !account;
  $("uriInput").value = "";
  $("issuerInput").value = account ? account.issuer : "";
  $("labelInput").value = account ? account.label : "";
  $("secretInput").value = account ? account.secret : "";
  $("typeInput").value = account ? account.type : "totp";
  $("digitsInput").value = String(account ? account.digits : 6);
  ensurePeriodOption(account ? account.period : 30);
  $("algoInput").value = account ? account.algorithm : "SHA-1";
  $("counterInput").value = account ? account.counter || 0 : 0;
  $("advanced").open = !!account && (
    account.type === "hotp" ||
    account.digits !== 6 ||
    account.period !== 30 ||
    account.algorithm !== "SHA-1"
  );
  setRevealed(false);
  hintSecret();
  syncTypeUI();
  setEditStatus("");
  render();
  $("issuerInput").focus();
}

function closeEditor() {
  state.view = "list";
  state.editingId = null;
  render();
  tick();
}

/** otpauth 解析结果 / 二维码结果 → 填表 */
function applyParsedAccount(parsed) {
  $("issuerInput").value = parsed.issuer || $("issuerInput").value;
  $("labelInput").value = parsed.label || $("labelInput").value;
  $("secretInput").value = parsed.secret;
  $("typeInput").value = parsed.type;
  $("digitsInput").value = String(parsed.digits);
  ensurePeriodOption(parsed.period);
  $("algoInput").value = parsed.algorithm;
  $("counterInput").value = parsed.counter || 0;
  syncTypeUI();
  hintSecret();
}

function parseUriField() {
  const raw = $("uriInput").value.trim();
  if (!raw) return;
  try {
    const parsed = TOTP.parseOtpAuth(raw);
    if (!parsed) return;
    applyParsedAccount(parsed);
    $("advanced").open = true;
    setEditStatus("已从 otpauth 链接填充，确认后保存", "ok");
  } catch (error) {
    setEditStatus(String(error.message || error), "error");
  }
}

async function saveAccount() {
  const inspected = TOTP.inspectSecret($("secretInput").value);
  if (!inspected.valid) {
    setEditStatus(inspected.warning, "error");
    $("secretInput").focus();
    return;
  }

  let digits;
  let period;
  let algorithm;
  try {
    digits = TOTP.normalizeDigits($("digitsInput").value);
    period = TOTP.normalizePeriod($("periodInput").value);
    algorithm = TOTP.normalizeAlgorithm($("algoInput").value);
  } catch (error) {
    setEditStatus(String(error.message || error), "error");
    return;
  }

  const type = $("typeInput").value === "hotp" ? "hotp" : "totp";
  const existing = state.editingId ? accountById(state.editingId) : null;
  const account = {
    id: existing ? existing.id : Vault.newId(),
    issuer: $("issuerInput").value.trim().slice(0, 80),
    label: $("labelInput").value.trim().slice(0, 120),
    secret: inspected.secret,
    type,
    digits,
    period,
    algorithm,
    counter: type === "hotp" ? Math.max(0, parseInt($("counterInput").value, 10) || 0) : 0,
    createdAt: existing ? existing.createdAt : new Date().toISOString(),
  };

  if (!account.issuer && !account.label) {
    account.issuer = account.type === "hotp" ? "HOTP" : "未命名";
  }

  if (existing) {
    const index = state.accounts.findIndex((a) => a.id === existing.id);
    state.accounts[index] = account;
    state.codes.delete(account.id);
  } else {
    state.accounts.push(account);
  }

  await persist();
  closeEditor();
  showToast(existing ? "已更新" : "已添加");
}

async function deleteFromEditor() {
  const id = state.editingId;
  if (!id) return;
  state.view = "list";
  state.editingId = null;
  render();
  await deleteAccount(id);
}

/* ───────────────────────────────────── 二维码 / 粘贴导入 ───────────────────────────────── */

function openQrFile() {
  $("qrFile").value = "";
  $("qrFile").click();
}

async function handleQrFile(file) {
  if (!file) return;
  setEditStatus("正在识别二维码…");
  try {
    const result = await QrImport.fromFile(file);
    if (result.kind === "otpauth") {
      applyParsedAccount(result.account);
      $("issuerInput").value = result.account.issuer || $("issuerInput").value;
      $("labelInput").value = result.account.label || $("labelInput").value;
      $("advanced").open = true;
      setEditStatus("已识别 otpauth，确认后保存", "ok");
    } else {
      $("secretInput").value = result.secret;
      hintSecret();
      setEditStatus("已识别密钥，填个名称就能保存", "ok");
    }
  } catch (error) {
    setEditStatus(String(error.message || error), "error");
  }
}

/** 从列表直接扫码：先切到编辑器再选图 */
function scanFromList() {
  openEditor();
  setEditStatus("选择包含 otpauth 二维码的图片…");
}

function handlePaste(event) {
  const data = event.clipboardData;
  if (!data) return;

  const imageItem = [...data.items].find((item) => item.type.startsWith("image/"));
  if (imageItem) {
    const file = imageItem.getAsFile();
    if (!file) return;
    event.preventDefault();
    if (state.view !== "edit") openEditor();
    handleQrFile(file);
    return;
  }

  const text = (data.getData("text/plain") || "").trim();
  if (!/^otpauth:\/\//i.test(text)) return;
  event.preventDefault();
  if (state.view !== "edit") openEditor();
  $("uriInput").value = text;
  parseUriField();
}

/* ─────────────────────────────────────── 导入 / 导出 ────────────────────────────────────── */

function stamp() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
}

function exportVault() {
  if (!state.accounts.length) {
    showToast("还没有可导出的账号");
    return;
  }
  const blob = new Blob([Vault.toExport(state.accounts)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `totp-backup-${stamp()}.json`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  showToast(`已导出 ${state.accounts.length} 个账号（含明文密钥，妥善保管）`, { duration: 3600 });
}

async function importVault(file) {
  if (!file) return;
  try {
    const { accounts, skipped } = Vault.fromExport(await file.text());
    if (!accounts.length) throw new Error("备份里没有有效账号");
    const merged = Vault.merge(state.accounts, accounts);
    state.accounts = merged.accounts;
    await persist();
    render();
    tick();
    const bits = [`导入 ${merged.added} 个`];
    if (merged.duplicates) bits.push(`跳过重复 ${merged.duplicates}`);
    if (skipped) bits.push(`丢弃无效 ${skipped}`);
    showToast(bits.join("，"));
  } catch (error) {
    showToast(`导入失败：${error.message || error}`, { duration: 3600 });
  }
}

async function toggleSessionMode(enabled) {
  const target = enabled ? "session" : "persist";
  try {
    const result = await Vault.setMode(target, state.accounts);
    state.mode = result.mode;
    updateSubtitle();
    showToast(
      target === "session"
        ? "已切换：验证码只留在内存，浏览器退出即清空"
        : "已切换：账号已保存到本机",
      { duration: 3200 },
    );
  } catch (error) {
    $("sessionToggle").checked = state.mode === "session";
    showToast(`切换失败：${error.message || error}`);
  }
}

/* ────────────────────────────────────────── 绑定 ──────────────────────────────────────── */

function bindEvents() {
  $("addBtn").addEventListener("click", () => openEditor());
  $("emptyAdd").addEventListener("click", () => openEditor());
  $("emptyQr").addEventListener("click", scanFromList);

  $("backBtn").addEventListener("click", closeEditor);
  $("saveBtn").addEventListener("click", saveAccount);
  $("delBtn").addEventListener("click", deleteFromEditor);
  $("qrBtn").addEventListener("click", openQrFile);
  $("qrPickBtn").addEventListener("click", openQrFile);

  $("revealBtn").addEventListener("click", () => setRevealed(!state.revealed));
  $("secretInput").addEventListener("input", hintSecret);
  $("typeInput").addEventListener("change", syncTypeUI);
  $("uriInput").addEventListener("input", parseUriField);

  $("qrFile").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) handleQrFile(file);
  });

  const zone = $("qrzone");
  zone.addEventListener("dragover", (event) => {
    event.preventDefault();
    zone.classList.add("drag");
  });
  zone.addEventListener("dragleave", () => zone.classList.remove("drag"));
  zone.addEventListener("drop", (event) => {
    event.preventDefault();
    zone.classList.remove("drag");
    const file = event.dataTransfer && event.dataTransfer.files[0];
    if (file) handleQrFile(file);
  });

  document.addEventListener("paste", handlePaste);

  $("exportBtn").addEventListener("click", exportVault);
  $("importBtn").addEventListener("click", () => {
    $("importFile").value = "";
    $("importFile").click();
  });
  $("importFile").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    if (file) importVault(file);
  });
  $("sessionToggle").addEventListener("change", (event) => toggleSessionMode(event.target.checked));

  // Enter 在编辑器里直接保存（textarea 除外）
  $("editView").addEventListener("keydown", (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    if (event.target.tagName === "TEXTAREA") return;
    event.preventDefault();
    saveAccount();
  });
}

/* ────────────────────────────────────────── 启动 ──────────────────────────────────────── */

(async function init() {
  bindEvents();
  try {
    const loaded = await Vault.load();
    state.mode = loaded.mode;
    state.accounts = loaded.accounts;
    $("sessionToggle").checked = state.mode === "session";
  } catch (error) {
    showToast(`读取本地数据失败：${error.message || error}`, { duration: 4000 });
  }
  render();
  startClock();
})();
