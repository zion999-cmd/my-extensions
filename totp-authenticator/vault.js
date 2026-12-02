/* 本地保险库：账号增删改查 + 两种存储模式
 *
 *   persist（默认）→ chrome.storage.local，明文落盘，关掉浏览器仍在
 *   session        → chrome.storage.session，仅内存，浏览器退出即清空
 *
 * 只做数据存取与校验，不碰 UI。密钥永不出本机。
 */
const Vault = (() => {
  "use strict";

  const KEY = "vault";
  const PREFS_KEY = "prefs";
  const SCHEMA = 2;

  const store = (mode) =>
    mode === "session" ? chrome.storage.session : chrome.storage.local;

  async function readMode() {
    try {
      const { prefs } = await chrome.storage.local.get(PREFS_KEY);
      return prefs && prefs.mode === "session" ? "session" : "persist";
    } catch {
      return "persist";
    }
  }

  function newId() {
    if (globalThis.crypto && crypto.randomUUID) return crypto.randomUUID();
    return `a${Date.now()}${Math.random().toString(16).slice(2, 8)}`;
  }

  /** 逐条校验，坏数据丢弃而不是让整个列表失效 */
  function sanitize(raw) {
    if (!raw || !Array.isArray(raw.accounts)) return [];
    const out = [];
    for (const item of raw.accounts) {
      if (!item || typeof item !== "object") continue;
      let secret;
      try {
        secret = TOTP.normalizeSecret(item.secret);
      } catch {
        continue;
      }
      const type = item.type === "hotp" ? "hotp" : "totp";
      out.push({
        id: typeof item.id === "string" && item.id ? item.id : newId(),
        issuer: String(item.issuer || "").slice(0, 80),
        label: String(item.label || "").slice(0, 120),
        secret,
        type,
        digits: clampDigits(item.digits),
        period: clampPeriod(item.period),
        algorithm: safeAlgorithm(item.algorithm),
        counter: type === "hotp" ? Math.max(0, parseInt(item.counter || 0, 10) || 0) : 0,
        createdAt: item.createdAt || new Date().toISOString(),
      });
    }
    return out;
  }

  const clampDigits = (value) => {
    const n = parseInt(value, 10);
    return Number.isInteger(n) && n >= 6 && n <= 8 ? n : 6;
  };

  const clampPeriod = (value) => {
    const n = parseInt(value, 10);
    return Number.isInteger(n) && n >= 1 && n <= 3600 ? n : 30;
  };

  const safeAlgorithm = (value) => {
    try {
      return TOTP.normalizeAlgorithm(value);
    } catch {
      return "SHA-1";
    }
  };

  async function load() {
    const mode = await readMode();
    try {
      const raw = (await store(mode).get(KEY))[KEY];
      return { mode, accounts: sanitize(raw) };
    } catch {
      return { mode, accounts: [] };
    }
  }

  async function save(accounts, mode) {
    await store(mode).set({
      [KEY]: { version: SCHEMA, updatedAt: new Date().toISOString(), accounts },
    });
  }

  /** 切换存储模式：先写新区域，再清旧区域，避免中途崩溃丢数据 */
  async function setMode(nextMode, accounts) {
    const current = await readMode();
    const target = nextMode === "session" ? "session" : "persist";
    if (current === target) return { mode: current, accounts };
    await store(target).set({
      [KEY]: { version: SCHEMA, updatedAt: new Date().toISOString(), accounts },
    });
    await chrome.storage.local.set({ [PREFS_KEY]: { mode: target } });
    await store(current).remove(KEY);
    return { mode: target, accounts };
  }

  /* -------------------------------------------------------------- 导入导出 */

  function toExport(accounts) {
    return JSON.stringify(
      {
        app: "totp-authenticator",
        schema: SCHEMA,
        exportedAt: new Date().toISOString(),
        accounts: accounts.map((a) => ({
          issuer: a.issuer,
          label: a.label,
          secret: a.secret,
          type: a.type,
          digits: a.digits,
          period: a.period,
          algorithm: a.algorithm,
          counter: a.counter,
        })),
      },
      null,
      2,
    );
  }

  /** 解析备份；兼容纯数组格式。返回 { accounts, skipped } */
  function fromExport(text) {
    let data;
    try {
      data = JSON.parse(String(text));
    } catch {
      throw new Error("不是合法的 JSON 备份文件");
    }
    const list = Array.isArray(data) ? data : data && Array.isArray(data.accounts) ? data.accounts : null;
    if (!list) throw new Error("备份里找不到 accounts 列表");
    const accounts = sanitize({ accounts: list });
    return { accounts, skipped: list.length - accounts.length };
  }

  /** 去重合并（同 secret + 同 issuer + 同 label 视为同一账号） */
  function merge(existing, incoming) {
    const keyOf = (a) => `${a.secret}|${a.issuer}|${a.label}`;
    const seen = new Set(existing.map(keyOf));
    const added = [];
    for (const account of incoming) {
      const key = keyOf(account);
      if (seen.has(key)) continue;
      seen.add(key);
      added.push({ ...account, id: newId() });
    }
    return { accounts: [...existing, ...added], added: added.length, duplicates: incoming.length - added.length };
  }

  return { load, save, setMode, toExport, fromExport, merge, sanitize, newId, readMode };
})();
