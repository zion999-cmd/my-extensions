/* 二维码导入：按需加载 jsQR（256KB 只在真正扫码时才解析），
 * 支持 File / 拖入 / 粘贴截图。 */
const QrImport = (() => {
  "use strict";

  let loader = null;

  function ensureJsQR() {
    if (typeof globalThis.jsQR === "function") return Promise.resolve(globalThis.jsQR);
    if (!loader) {
      loader = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "lib/jsQR.js";
        script.onload = () =>
          typeof globalThis.jsQR === "function"
            ? resolve(globalThis.jsQR)
            : reject(new Error("jsQR 未能挂载"));
        script.onerror = () => reject(new Error("本地 jsQR 加载失败"));
        document.head.appendChild(script);
      });
      loader.catch(() => {
        loader = null; // 允许重试
      });
    }
    return loader;
  }

  async function decodeBlob(blob) {
    const jsQR = await ensureJsQR();
    let bitmap;
    try {
      bitmap = await createImageBitmap(blob);
    } catch {
      throw new Error("无法解析这张图片");
    }

    const MAX = 1200;
    const scale = Math.min(1, MAX / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#ffffff"; // 透明 PNG 铺白底
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();

    const imageData = ctx.getImageData(0, 0, w, h);
    const code = jsQR(imageData.data, w, h, { inversionAttempts: "attemptBoth" });
    if (!code || !code.data) throw new Error("图片里没有识别到二维码");
    return code.data;
  }

  /** 识别二维码内容 → { kind: 'otpauth', account } | { kind: 'secret', secret } */
  function parsePayload(text) {
    const raw = String(text || "").trim();
    if (/^otpauth:\/\//i.test(raw)) {
      return { kind: "otpauth", uri: raw, account: TOTP.parseOtpAuth(raw) };
    }

    // 少数工具会把裸密钥直接编码成二维码
    const candidate = raw.toUpperCase().replace(/[\s-]/g, "");
    if (/^[A-Z2-7]{10,}$/.test(candidate)) {
      return { kind: "secret", secret: candidate };
    }

    throw new Error("二维码内容既不是 otpauth 链接，也不是 Base32 密钥");
  }

  async function fromFile(file) {
    if (!file) throw new Error("没有选择文件");
    if (!/^image\//.test(file.type || "")) throw new Error("请选择图片文件");
    const text = await decodeBlob(file);
    return { ...parsePayload(text), raw: text };
  }

  return { fromFile, decodeBlob, parsePayload };
})();
