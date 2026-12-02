/* TOTP / HOTP 核心 —— 纯 Web Crypto，零依赖。
 * RFC 4226 (HOTP) + RFC 6238 (TOTP)
 *
 *   TOTP.parseOtpAuth(uri)                 → account 对象
 *   TOTP.buildOtpAuth(account)             → otpauth:// URI
 *   TOTP.normalizeSecret(input)            → 干净的 Base32（非法则抛错）
 *   TOTP.inspectSecret(input)              → { valid, bytes, warning }
 *   TOTP.generate(account, { timestamp })  → { code, counter, secondsLeft, period }
 */
const TOTP = (() => {
  "use strict";

  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const ALGORITHMS = {
    SHA1: "SHA-1",
    SHA256: "SHA-256",
    SHA512: "SHA-512",
  };

  const keyCache = new Map(); // `${algo}|${secret}` → Promise<CryptoKey>

  /* ----------------------------------------------------------- 基础工具 */

  function normalizeAlgorithm(value) {
    const key = String(value || "SHA1")
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "");
    const algo = ALGORITHMS[key];
    if (!algo) throw new Error(`不支持的算法：${value}`);
    return algo;
  }

  /** 只清洗分隔符（空格/连字符）；其余非法字符必须报错 —— 否则粘错密钥
   *  会静默生成“看起来正常”的错误验证码。 */
  function normalizeSecret(input) {
    const clean = String(input || "")
      .replace(/[\s\-_.]/g, "")
      .toUpperCase();
    if (!clean) throw new Error("密钥为空");
    const illegal = clean.replace(/[A-Z2-7]/g, "");
    if (illegal) {
      throw new Error(`密钥含非法字符：${[...new Set(illegal)].join(" ")}（Base32 只允许 A–Z 与 2–7）`);
    }
    // 5*len bits 中剩余不足 5 bit 才可能由合法编码产生；
    // 余 5~7 bit 说明长度本身不合法（如 1/3/6/9 位）
    if ((clean.length * 5) % 8 >= 5) {
      throw new Error(`密钥长度非法（${clean.length} 位 Base32，无法按 5 bit 分组对齐）`);
    }
    return clean;
  }

  function base32Decode(secret) {
    let bits = 0;
    let value = 0;
    const out = [];
    for (const ch of secret) {
      const idx = ALPHABET.indexOf(ch);
      if (idx < 0) throw new Error(`密钥含非法字符：${ch}`);
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        out.push((value >> bits) & 0xff);
      }
    }
    return new Uint8Array(out);
  }

  /** 校验密钥强度，返回给 UI 的提示（不抛错，允许使用但提示） */
  function inspectSecret(input) {
    try {
      const secret = normalizeSecret(input);
      const bytes = base32Decode(secret).length;
      const weak = bytes < 16; // RFC 4226 §4 建议至少 128-bit
      return {
        valid: true,
        secret,
        bytes,
        warning: weak ? `密钥偏短（${bytes} 字节），建议 16 字节以上` : "",
      };
    } catch (error) {
      return { valid: false, secret: "", bytes: 0, warning: String(error.message || error) };
    }
  }

  /** 只有「未提供」才用默认值；0 这类显式非法值必须报错，不能被悄悄替换 */
  const pick = (value, fallback) =>
    value === undefined || value === null || value === "" ? fallback : value;

  function normalizeDigits(value) {
    const digits = parseInt(pick(value, "6"), 10);
    if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
      throw new Error(`位数只支持 6–8（收到 ${value}）`);
    }
    return digits;
  }

  function normalizePeriod(value) {
    const period = parseInt(pick(value, "30"), 10);
    if (!Number.isInteger(period) || period < 1 || period > 3600) {
      throw new Error(`周期需在 1–3600 秒之间（收到 ${value}）`);
    }
    return period;
  }

  /* ------------------------------------------------------- HMAC 与截断 */

  function getKey(secret, algo) {
    const id = `${algo}|${secret}`;
    let cached = keyCache.get(id);
    if (!cached) {
      if (keyCache.size > 64) keyCache.clear();
      cached = crypto.subtle.importKey(
        "raw",
        base32Decode(secret),
        { name: "HMAC", hash: algo },
        false,
        ["sign"],
      );
      keyCache.set(id, cached);
    }
    return cached;
  }

  function counterToBytes(counter) {
    const view = new DataView(new ArrayBuffer(8));
    const value = Math.max(0, Math.floor(counter));
    view.setUint32(0, Math.floor(value / 0x100000000));
    view.setUint32(4, value >>> 0);
    return view.buffer;
  }

  /** RFC 4226 §5.3 动态截断 → 取模 */
  async function hotp(secret, counter, digits, algorithm) {
    const algo = normalizeAlgorithm(algorithm);
    const key = await getKey(secret, algo);
    const signature = await crypto.subtle.sign("HMAC", key, counterToBytes(counter));
    const bytes = new Uint8Array(signature);

    const offset = bytes[bytes.length - 1] & 0x0f;
    const binary =
      (bytes[offset] & 0x7f) * 0x1000000 +
      ((bytes[offset + 1] & 0xff) << 16) +
      ((bytes[offset + 2] & 0xff) << 8) +
      (bytes[offset + 3] & 0xff);

    return String(binary % 10 ** digits).padStart(digits, "0");
  }

  /* ------------------------------------------------------------ 对外 API */

  function totpCounter(period, timestamp) {
    return Math.floor(timestamp / 1000 / period);
  }

  /**
   * 按账号生成验证码。account 字段：
   *   secret, type: 'totp'|'hotp', digits, period, algorithm, counter
   */
  async function generate(account, options = {}) {
    const timestamp = options.timestamp ?? Date.now();
    const secret = normalizeSecret(account.secret);
    const digits = normalizeDigits(account.digits);
    const algo = normalizeAlgorithm(account.algorithm);
    const type = account.type === "hotp" ? "hotp" : "totp";
    const period = normalizePeriod(account.period);

    if (type === "hotp") {
      const counter = Math.max(0, parseInt(account.counter || 0, 10) || 0);
      const code = await hotp(secret, counter, digits, algo);
      return { code, counter, secondsLeft: null, period: null, digits };
    }

    const now = Math.floor(timestamp / 1000);
    const counter = Math.floor(now / period);
    const code = await hotp(secret, counter, digits, algo);
    return {
      code,
      counter,
      period,
      digits,
      secondsLeft: period - (now % period),
    };
  }

  /* ------------------------------------------------------------- otpauth */

  function safeDecode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  /** 解析 otpauth:// URI（返回 null 表示不像 otpauth） */
  function parseOtpAuth(uri) {
    const raw = String(uri || "").trim();
    if (!/^otpauth:\/\//i.test(raw)) return null;

    const url = new URL(raw.replace(/otpauth:\/\//i, "otpauth://"));
    const type = (url.host || "").toLowerCase();
    if (type !== "totp" && type !== "hotp") throw new Error(`不支持的 otpauth 类型：${type}`);

    const params = url.searchParams;
    const secret = normalizeSecret(params.get("secret") || "");
    const digits = params.get("digits") || "6";
    const period = params.get("period") || "30";
    const algorithm = params.get("algorithm") || "SHA1";
    const counter = params.get("counter") || "0";

    // label 形如 "Issuer:account"，issuer 也可能来自独立参数
    let label = safeDecode(url.pathname.replace(/^\/+/, ""));
    let issuer = (params.get("issuer") || "").trim();
    if (label.includes(":")) {
      const [prefix, ...rest] = label.split(":");
      const tail = rest.join(":").trim();
      if (!issuer) issuer = prefix.trim();
      if (issuer && prefix.trim() === issuer) label = tail;
    }

    return {
      type,
      issuer: issuer.trim(),
      label: label.trim(),
      secret,
      digits: normalizeDigits(digits),
      period: normalizePeriod(period),
      algorithm: normalizeAlgorithm(algorithm),
      counter: Math.max(0, parseInt(counter, 10) || 0),
    };
  }

  /** 生成 otpauth:// URI（导出/分享用） */
  function buildOtpAuth(account) {
    const type = account.type === "hotp" ? "hotp" : "totp";
    const label = [account.issuer, account.label].filter(Boolean).join(":");
    const params = new URLSearchParams();
    params.set("secret", normalizeSecret(account.secret));
    if (account.issuer) params.set("issuer", account.issuer);
    if (type === "totp") {
      if (account.period && account.period !== 30) params.set("period", String(account.period));
      if (account.digits && account.digits !== 6) params.set("digits", String(account.digits));
      const algo = normalizeAlgorithm(account.algorithm);
      if (algo !== "SHA-1") params.set("algorithm", algo.replace("-", ""));
    } else {
      params.set("counter", String(account.counter || 0));
      if (account.digits && account.digits !== 6) params.set("digits", String(account.digits));
    }
    return `otpauth://${type}/${encodeURIComponent(label)}?${params.toString()}`;
  }

  return {
    base32Decode,
    normalizeSecret,
    normalizeAlgorithm,
    normalizeDigits,
    normalizePeriod,
    inspectSecret,
    hotp,
    generate,
    parseOtpAuth,
    buildOtpAuth,
    totpCounter,
  };
})();

if (typeof module !== "undefined") module.exports = TOTP;
