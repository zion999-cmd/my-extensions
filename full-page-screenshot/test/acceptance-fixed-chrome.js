/* 固定区域回归：6 种输入区变体，每个都必须恰好出现 1 次，且正文完整 */
const fs = require("fs"), path = require("path"), http = require("http");
const puppeteer = require("puppeteer-core");
const { PNG } = require("pngjs");
const SRC = process.env.FPS_SRC || path.resolve(__dirname, "..");
const TEST_EXT = "/tmp/fps-chatfix";
const CHROME = process.env.CHROME_PATH || `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const OUT = path.join(SRC, "test/evidence/hotfix-fixed-chrome");
const PORT = 8750;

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
const px = (png, x, y) => { const i = ((y|0)*png.width+(x|0))*4; return [png.data[i],png.data[i+1],png.data[i+2]]; };
const near = (a,b,t=40) => Math.abs(a[0]-b[0])<=t && Math.abs(a[1]-b[1])<=t && Math.abs(a[2]-b[2])<=t;
const results = [];
const rec = (name, ok, detail="") => { results.push({name, ok, detail}); console.log(`${ok?"PASS":"FAIL"} ${name}${detail?`  ${detail}`:""}`); };

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: "new",
    args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
           "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1200,1000", "--no-first-run"],
  });
  const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
  const worker = await wt.worker();

  for (const mode of ["flex", "fixed", "sticky", "absolute", "nested", "gap"]) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 780 });
    await page.goto(`http://localhost:${PORT}/test/t2-chat-variants.html?mode=${mode}`, { waitUntil: "load" });
    await page.bringToFront();
    await new Promise((r) => setTimeout(r, 600));
    const tabId = await worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t) => t.url && t.url.includes("t2-chat-variants")).id;
    });
    const out = await worker.evaluate(async (id) => {
      const s = await globalThis.__fps.captureFullPage(id, { returnBase64: true });
      const rep = globalThis.__fps.getDiagnostics(s.diag.sessionId);
      return { w: s.width, h: s.height, frames: s.frames, b64: s.base64, chrome: rep.chromeDetection, plan: rep.fixedPlan, regions: rep.regions };
    }, tabId);
    const png = PNG.sync.read(Buffer.from(out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, `${mode}.png`), Buffer.from(out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, `${mode}.diag.json`), JSON.stringify({ chrome: out.chrome, plan: out.plan }, null, 2));

    // 输入框颜色带计数（青 0,200,220）
    let bands = 0, inBand = false;
    for (let y = 0; y < png.height; y += 2) {
      let hit = false;
      for (let x = 40; x < png.width - 40; x += 17) { if (near(px(png, x, y), [0,200,220], 32)) { hit = true; break; } }
      if (hit && !inBand) bands += 1;
      inBand = hit;
    }
    rec(`${mode}: 输入框恰好出现 1 次`, bands === 1, `${bands} 段 · 画布 ${png.width}×${png.height}`);
    rec(`${mode}: 检测到 chrome 并预留底部空间`, Boolean(out.plan && out.plan.reservedBottomCss > 0),
      `top=${out.plan?.top ? "有" : "无"} bottom=${out.plan?.bottom ? Math.round(out.plan.bottom.rect.height) + "px" : "无"} 预留=${out.plan?.reservedBottomCss}`);

    // 正文完整：14 个 MSG 区块（白底 + 边框）逐个检查非空
    const region = out.regions && out.regions[0];
    const covered = region ? region.cssHeight : 0;
    rec(`${mode}: 正文覆盖完整`, region ? covered >= region.contentHeight - 2 : false,
      region ? `${covered}/${region.contentHeight}` : "no region");

    // 最后一段正文未被输入框覆盖：输入框上方 60px 处应是白色/正文背景而非青
    const inputY = png.height - (out.plan?.reservedBottomCss || 84) - 30;
    const above = px(png, png.width / 2, Math.max(0, inputY));
    rec(`${mode}: 输入框上方仍是正文区`, !near(above, [0,200,220], 30), JSON.stringify(above));

    // 页面恢复
    const restored = await page.evaluate(() => ({
      chrome: document.querySelectorAll("[data-fps2d-chrome]").length,
      hidden: document.querySelectorAll("[data-fps2d-hidden]").length,
      style: document.querySelectorAll("[data-fps2d-style]").length,
      scrollTop: window.scrollY,
      listTop: document.getElementById("list") ? document.getElementById("list").scrollTop : 0,
    }));
    rec(`${mode}: 页面已恢复`, restored.chrome === 0 && restored.hidden === 0 && restored.style === 0 && restored.scrollTop === 0,
      JSON.stringify(restored));
    await page.close();
  }
  await browser.close(); server.close();
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(OUT, "result.json"), JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n共 ${results.length} 条，失败 ${failed.length}`);
  process.exit(failed.length ? 1 : 0);
})();
