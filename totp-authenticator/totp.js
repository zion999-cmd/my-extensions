// TOTP / HOTP 实现 — 纯 Web Crypto API,零依赖
// 遵循 RFC 6238 (TOTP) + RFC 4226 (HOTP)

const TOTP = (() => {

  // Base32 解码 (RFC 4648)
  const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

  function base32Decode(input) {
    if (!input) return new Uint8Array();
    const clean = input.toUpperCase().replace(/[^A-Z2-7]/g, "");
    if (clean.length === 0) throw new Error("密钥为空");

    let bits = 0, value = 0;
    const out = [];
    for (const ch of clean) {
      const idx = B32.indexOf(ch);
      if (idx < 0) throw new Error("密钥含非法字符: " + ch);
      value = (value << 5) | idx;
      bits += 5;
      if (bits >= 8) {
        bits -= 8;
        out.push((value >> bits) & 0xff);
      }
    }
    return new Uint8Array(out);
  }

  // 把字符串/字节数组编码为 Web Crypto 可用的 ArrayBuffer
  function toBuf(arr) {
    return arr.buffer.slice(arr.byteOffset, arr.byteOffset + arr.byteLength);
  }

  // HOTP 核心 — HMAC 截断 + 模 10^digits
  async function hotp(secretBytes, counter, digits, algo) {
    // counter 8 字节大端
    const buf = new ArrayBuffer(8);
    const view = new DataView(buf);
    // JavaScript 位运算是 32 位有符号,需要分高低位
    const hi = Math.floor(counter / 0x100000000);
    const lo = counter >>> 0;
    view.setUint32(0, hi);
    view.setUint32(4, lo);

    const key = await crypto.subtle.importKey(
      "raw",
      toBuf(secretBytes),
      { name: "HMAC", hash: algo },
      false,
      ["sign"]
    );
    const sig = await crypto.subtle.sign("HMAC", key, buf);
    const hmac = new Uint8Array(sig);

    // 动态截断 (RFC 4226 §5.3)
    const offset = hmac[hmac.length - 1] & 0x0f;
    const bin = ((hmac[offset] & 0x7f) << 24) |
                ((hmac[offset + 1] & 0xff) << 16) |
                ((hmac[offset + 2] & 0xff) << 8) |
                (hmac[offset + 3] & 0xff);

    const mod = Math.pow(10, digits);
    return String(bin % mod).padStart(digits, "0");
  }

  // TOTP — counter = floor(now / period)
  async function totp(secretB32, { period = 30, digits = 6, algo = "SHA-1", timestamp = Date.now() } = {}) {
    const secret = base32Decode(secretB32);
    const counter = Math.floor(timestamp / 1000 / period);
    const code = await hotp(secret, counter, digits, algo);
    const secondsLeft = period - Math.floor(timestamp / 1000) % period;
    return { code, secondsLeft, period };
  }

  // 解析 otpauth:// URI
  function parseOtpAuth(uri) {
    if (!uri || !uri.toLowerCase().startsWith("otpauth://")) return null;
    try {
      const u = new URL(uri);
      if (u.protocol !== "otpauth:") return null;
      const type = u.host.toLowerCase(); // totp | hotp
      const label = decodeURIComponent(u.pathname.replace(/^\//, ""));
      const params = u.searchParams;
      return {
        type,
        secret: (params.get("secret") || "").toUpperCase(),
        digits: parseInt(params.get("digits") || "6", 10),
        period: parseInt(params.get("period") || "30", 10),
        algorithm: (params.get("algorithm") || "SHA1").replace("-", "").toUpperCase()
                       .replace("SHA1", "SHA-1").replace("SHA256", "SHA-256").replace("SHA512", "SHA-512"),
        issuer: params.get("issuer") || "",
        label
      };
    } catch (e) {
      return null;
    }
  }

  return { base32Decode, hotp, totp, parseOtpAuth };
})();
