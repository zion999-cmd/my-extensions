/* PoC B 证据采集：真实浏览器 + 真实滚动 + 拼接，输出证据 JSON 与最终图 */
const fs = require("fs"), path = require("path"), http = require("http");
const puppeteer = require("puppeteer-core");
const { PNG } = require("pngjs");
const POC = process.env.POC_DIR || __dirname;
const TEST_EXT = "/tmp/pocb-ext";
const CHROME = `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const OUT = path.join(POC, "evidence", "poc-b");
const PORT = 8600;

fs.rmSync(TEST_EXT, { recursive: true, force: true });
fs.cpSync(path.join(POC, "poc-b-stitch"), TEST_EXT, { recursive: true });

const EXT_ROOT = process.env.FPS_SRC || path.resolve(__dirname, "..", "..");
const server = http.createServer((req, res) => {
  const f = path.join(EXT_ROOT, decodeURIComponent(req.url.split("?")[0]));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) return res.writeHead(404).end("nf");
  res.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript" }).end(fs.readFileSync(f));
});

const CASES = [
  { name: "long-page", url: "http://localhost:8600/test/long-page.html", wait: 800 },
  { name: "two-pane", url: "http://localhost:8600/test/two-pane.html", wait: 800 },
  { name: "gitdiagram", url: "https://gitdiagram.com/zion999-cmd/forge-pulse", wait: 12000, proxy: true },
];

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  fs.mkdirSync(OUT, { recursive: true });

  for (const c of CASES) {
    const browser = await puppeteer.launch({
      executablePath: CHROME, headless: "new",
      args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
             "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1500,1000", "--hide-scrollbars", "--no-first-run"],
      ...(c.proxy ? { proxy: "http://127.0.0.1:7890" } : {}),
    });
    const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
    const worker = await wt.worker();
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 1 });
    await page.goto(c.url, { waitUntil: c.proxy ? "networkidle2" : "load", timeout: 90000 });
    await new Promise((r) => setTimeout(r, c.wait));
    await page.bringToFront();

    const tabId = await worker.evaluate(async (needle) => {
      const tabs = await chrome.tabs.query({});
      const t = tabs.find((x) => x.url && x.url.includes(needle));
      return t ? t.id : null;
    }, c.proxy ? "gitdiagram.com" : c.name);
    if (!tabId) { console.log(`\n${c.name}: 找不到标签页`); await browser.close(); continue; }

    const t0 = Date.now();
    const res = await worker.evaluate(async (id) => globalThis.__pocB.run(id, {}), tabId);
    const ms = Date.now() - t0;

    const dir = path.join(OUT, c.name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "stitched.png"), Buffer.from(res.base64, "base64"));
    fs.writeFileSync(path.join(dir, "evidence.json"), JSON.stringify({ case: c.name, at: new Date().toISOString(), ms, ...res, base64: undefined }, null, 2));

    const png = PNG.sync.read(Buffer.from(res.base64, "base64"));
    console.log(`\n${c.name}: ${png.width}×${png.height}，${res.frameCount} 帧，${ms}ms`);
    console.log(`  视口 ${res.metrics.vw}×${res.metrics.vh} dpr=${res.metrics.dpr} 文档 ${res.metrics.docW}×${res.metrics.docH}`);
    console.log(`  每帧 scrollY: ${res.frames.map((f) => f.actualY).join(", ")}`);
    console.log(`  位图尺寸: ${res.frames.map((f) => `${f.bitmap.w}x${f.bitmap.h}`).slice(0, 4).join(" ")}…`);
    const dupShas = res.frames.length - new Set(res.frames.map((f) => f.sha)).size;
    console.log(`  重复帧(same sha): ${dupShas}`);

    await browser.close();
  }
  await new Promise((r) => server.close(r));
})().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(1); });
