/**
 * PoC A：Chrome DevTools 协议原生全页截图
 *
 * 目的：确认「一次 CDP captureScreenshot(clip=整页)」能否得到正确整页，
 * 以及在没有扩展、没有合成分歧的情况下记录原始位图与几何。
 *
 * 用法：node poc-a-cdp/poc.js <url> [outDir]
 * 输出：evidence/poc-a/<slug>/ 下的 PNG、JSON（含位图尺寸/hash/几何）、原生对照图
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const puppeteer = require("puppeteer-core");

const CHROME =
  process.env.CHROME_PATH ||
  `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;

const OUT_ROOT = path.resolve(__dirname, "..", "evidence", "poc-a");

const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
const slug = (u) => u.replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-").slice(0, 60);

async function main() {
  const url = process.argv[2];
  if (!url) {
    console.error("用法: node poc-a-cdp/poc.js <url> [outDir]");
    process.exit(2);
  }
  const outDir = process.argv[3] ? path.resolve(process.argv[3]) : path.join(OUT_ROOT, slug(url));
  fs.mkdirSync(outDir, { recursive: true });

  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    args: ["--window-size=1500,1000", "--hide-scrollbars", "--no-first-run"],
    ...(process.env.HTTPS_PROXY ? { proxy: process.env.HTTPS_PROXY } : {}),
  });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
  await page.goto(url, { waitUntil: "networkidle2", timeout: 90000 });

  /* 等文档高度稳定：SPA / mermaid 等图形是异步渲染的，
   * 高度会在几百毫秒内从「一屏」长到最终高度；过早截图必然缺内容。
   * 这里记录高度时间线作为证据。 */
  const timeline = [];
  let lastH = -1;
  let stableSince = Date.now();
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const h = await page.evaluate(() => Math.max(document.documentElement.scrollHeight, document.body.scrollHeight));
    if (h !== lastH) {
      timeline.push({ t: Date.now(), height: h });
      lastH = h;
      stableSince = Date.now();
    } else if (Date.now() - stableSince > 1500) {
      break;
    }
    await new Promise((r) => setTimeout(r, 120));
  }

  const client = await page.createCDPSession();
  const metrics = await client.send("Page.getLayoutMetrics");
  const css = metrics.cssContentSize;

  // 原生对照：普通 viewport 截图（不越界、不裁剪）
  const native = await page.screenshot({ encoding: "binary" });
  fs.writeFileSync(path.join(outDir, "native-viewport.png"), native);

  const started = Date.now();
  let shot;
  let error = null;
  try {
    shot = await client.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: true,
      clip: { x: 0, y: 0, width: Math.ceil(css.width), height: Math.ceil(css.height), scale: 1 },
    });
  } catch (e) {
    error = String(e.message || e);
  }
  const ms = Date.now() - started;

  const record = {
    poc: "A-cdp-native-fullpage",
    url,
    at: new Date().toISOString(),
    viewport: await page.evaluate(() => ({ innerWidth, innerHeight, dpr: devicePixelRatio })),
    cssContentSize: css,
    native: { bytes: native.length, sha: sha(Buffer.from(native)) },
    heightTimeline: timeline,
    capture: null,
    error,
    ms,
  };

  if (shot) {
    const buf = Buffer.from(shot.data, "base64");
    fs.writeFileSync(path.join(outDir, "fullpage.png"), buf);
    record.capture = {
      bytes: buf.length,
      sha: sha(buf),
      clip: { x: 0, y: 0, width: Math.ceil(css.width), height: Math.ceil(css.height), scale: 1 },
    };
    // 尺寸从 PNG 头直接读（不依赖解码库）
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    record.capture.bitmap = { width: w, height: h };
    record.capture.expectedCss = { width: Math.ceil(css.width), height: Math.ceil(css.height) };
  }

  fs.writeFileSync(path.join(outDir, "record.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record, null, 1));
  await browser.close();
}

main().catch((e) => {
  console.error("PoC A 失败:", e);
  process.exit(1);
});
