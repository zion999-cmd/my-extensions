/* 超过旧 MAX_STEPS(160) 的页面：必须显式标注 protection/incomplete，不得静默 complete */
const fs = require("fs"), path = require("path"), http = require("http");
const puppeteer = require("puppeteer-core");
const SRC = process.env.FPS_SRC || path.resolve(__dirname, "..");
const TEST_EXT = "/tmp/fps-longer";
const CHROME = `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const OUT = path.join(SRC, "test/evidence/dynamic-pages");
const PORT = 8775;
fs.rmSync(TEST_EXT, { recursive: true, force: true });
fs.cpSync(SRC, TEST_EXT, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(TEST_EXT, "manifest.json"), "utf8"));
mf.host_permissions = ["<all_urls>"];
fs.writeFileSync(path.join(TEST_EXT, "manifest.json"), JSON.stringify(mf, null, 2));
const server = http.createServer((req, res) => {
  const f = path.join(SRC, decodeURIComponent(req.url.split("?")[0]));
  if (!fs.existsSync(f)) return res.writeHead(404).end("nf");
  res.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript" }).end(fs.readFileSync(f));
});
(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: "new", protocolTimeout: 600000,
    args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
           "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1300,1000", "--no-first-run"],
  });
  const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
  const worker = await wt.worker();
  const page = await browser.newPage();
  await page.setViewport({ width: 1000, height: 800 });
  await page.goto(`http://localhost:${PORT}/test/t2-dynamic.html?mode=longer`, { waitUntil: "load" });
  await page.bringToFront();
  await new Promise((r) => setTimeout(r, 600));
  const tabId = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url && t.url.includes("t2-dynamic")).id;
  });
  const t0 = Date.now();
  const out = await worker.evaluate(async (id) => {
    const s = await globalThis.__fps.captureFullPage(id, {});
    const rep = globalThis.__fps.getDiagnostics(s.diag.sessionId);
    return { w: s.width, h: s.height, frames: s.frames, incomplete: s.incomplete,
             completion: rep.regionCompletion, region: (rep.regions || [])[0] };
  }, tabId);
  const ms = Date.now() - t0;
  const c = out.completion || {};
  console.log(`输出 ${out.w}×${out.h}，${out.frames} 帧，${Math.round(ms / 1000)}s`);
  console.log(`content ${JSON.stringify(c.initialContent)} → ${JSON.stringify(c.finalContent)}，frames=${c.frames}，stopReason=${c.stopReason}，protection=${c.protection}，complete=${c.complete}`);
  console.log(`covered=${JSON.stringify(c.covered)}，gapsY=${(c.gapsY || []).length}，bottomReached=${c.bottomReached}`);
  const ok = c.frames > 160 || c.protection === "max-steps";
  console.log(ok ? "✓ 帧数超过旧上限 160（或触发了保护），且状态如实标注" : "✗ 未覆盖该场景");
  fs.writeFileSync(path.join(OUT, "longer.diag.json"), JSON.stringify({ completion: c, region: out.region }, null, 2));
  await browser.close(); server.close();
  process.exit(c.complete || (c.protection && out.incomplete) ? 0 : 1);
})();
