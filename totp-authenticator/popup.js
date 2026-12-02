// Popup UI 逻辑 — 不直接调用 downloads API,所有副作用走 background service worker
// (Service worker 拿到的 user gesture 更可靠,且遵循 MV3 分层最佳实践)

const $ = (id) => document.getElementById(id);

const elSecret = $("secret");
const elDigits = $("digits");
const elPeriod = $("period");
const elAlgo   = $("algo");
const elCode   = $("code");
const elInfo   = $("meta-info");
const elBar    = $("progress-bar");
const elGen    = $("btn-generate");
const elCopy   = $("btn-copy");
const elSave   = $("btn-save");
const elStatus = $("status");

let currentCode = null;
let currentMeta = null;
let refreshTimer = null;

function setStatus(msg, kind = "") {
  elStatus.textContent = msg || "";
  elStatus.className = "status" + (kind ? " " + kind : "");
}

// 解析输入:支持纯密钥或 otpauth:// 整段
function parseInput() {
  const raw = elSecret.value.trim();
  if (!raw) return null;

  if (/^otpauth:\/\//i.test(raw)) {
    const parsed = TOTP.parseOtpAuth(raw);
    if (!parsed || !parsed.secret) {
      throw new Error("otpauth 解析失败,确认 secret 字段存在");
    }
    return {
      secret: parsed.secret,
      digits: parsed.digits,
      period: parsed.period,
      algo: parsed.algorithm,
      source: "otpauth"
    };
  }

  // 纯密钥 — 去掉空格和常见分隔符
  const secret = raw.toUpperCase().replace(/[\s-]/g, "");
  if (!/^[A-Z2-7]+$/.test(secret)) {
    throw new Error("密钥含非法字符(应仅为 A-Z 和 2-7)");
  }
  return {
    secret,
    digits: parseInt(elDigits.value, 10),
    period: parseInt(elPeriod.value, 10),
    algo:   elAlgo.value,
    source: "manual"
  };
}

async function generate() {
  try {
    const meta = parseInput();
    if (!meta) {
      setStatus("请输入密钥", "error");
      return;
    }
    // 把 otpauth 解析出的参数回填到 UI
    if (meta.source === "otpauth") {
      elDigits.value = String(meta.digits);
      elPeriod.value = String(meta.period);
      elAlgo.value   = meta.algo;
    }
    const r = await TOTP.totp(meta.secret, {
      digits: meta.digits,
      period: meta.period,
      algo:   meta.algo
    });
    currentCode = r.code;
    currentMeta = { ...meta, period: r.period };
    elCode.textContent = r.code;
    elCopy.disabled = false;
    elSave.disabled = false;
    setStatus("已生成", "ok");
    scheduleRefresh();
  } catch (e) {
    setStatus(e.message || String(e), "error");
    elCode.textContent = "------";
    elCopy.disabled = true;
    elSave.disabled = true;
    currentCode = null;
  }
}

function scheduleRefresh() {
  if (refreshTimer) clearTimeout(refreshTimer);
  if (!currentMeta) return;
  const tick = () => {
    if (!currentMeta) return;
    const now = Date.now();
    const secLeft = currentMeta.period - Math.floor(now / 1000) % currentMeta.period;
    elInfo.textContent = `剩余 ${secLeft}s`;
    const pct = (secLeft / currentMeta.period) * 100;
    elBar.style.width = pct + "%";
    if (secLeft <= 1) {
      // 周期到点自动重算
      generate();
      return;
    }
    refreshTimer = setTimeout(tick, 1000);
  };
  tick();
}

async function copy() {
  if (!currentCode) return;
  try {
    await navigator.clipboard.writeText(currentCode);
    setStatus(`已拷贝 ${currentCode}`, "ok");
  } catch (e) {
    setStatus("拷贝失败:" + e.message, "error");
  }
}

async function save() {
  if (!currentCode || !currentMeta) return;
  // MV3 下 popup 直接调 chrome.downloads 也能用,但走 background 更稳。
  // 注意:chrome.downloads 下载位置由用户在浏览器设置中决定,
  // 扩展只能"建议"子目录/文件名,不能强行写死到某个绝对路径。
  const filename = buildSaveFilename();
  const content = buildSaveContent();
  try {
    const resp = await chrome.runtime.sendMessage({
      type: "download",
      filename,
      content
    });
    if (resp && resp.ok) {
      setStatus(`已保存到下载目录: ${filename}`, "ok");
    } else {
      setStatus("保存失败:" + (resp && resp.error || "未知错误"), "error");
    }
  } catch (e) {
    setStatus("保存失败:" + e.message, "error");
  }
}

function buildSaveFilename() {
  const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `2fa-code-${ts}.txt`;
}

function buildSaveContent() {
  const ts = new Date().toISOString();
  const lines = [
    `# 2FA TOTP Code`,
    `# 生成时间: ${ts}`,
    `# 算法: ${currentMeta.algo}, 位数: ${currentMeta.digits}, 周期: ${currentMeta.period}s`,
    `# 密钥(掩码): ${maskSecret(currentMeta.secret)}`,
    ``,
    `当前验证码: ${currentCode}`,
    ``
  ];
  return lines.join("\n");
}

function maskSecret(s) {
  if (s.length <= 4) return "*".repeat(s.length);
  return s.slice(0, 2) + "*".repeat(s.length - 4) + s.slice(-2);
}

elGen.addEventListener("click", generate);
elCopy.addEventListener("click", copy);
elSave.addEventListener("click", save);

// Enter 键直接生成
elSecret.addEventListener("keydown", (e) => {
  if (e.key === "Enter") generate();
});

// 打开时若已有输入,自动尝试一次生成
if (elSecret.value.trim()) {
  generate();
}
