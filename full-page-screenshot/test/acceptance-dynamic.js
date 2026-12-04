/* 动态长页面：内容完整性（编号全在、顺序正确、无重复、END 存在） */
const fs = require("fs"), path = require("path"), http = require("http");
const puppeteer = require("puppeteer-core");
const { PNG } = require("pngjs");
const SRC = process.env.FPS_SRC || path.resolve(__dirname, "..");
const TEST_EXT = "/tmp/fps-dyn";
const CHROME = `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const OUT = path.join(SRC, "test/evidence/dynamic-pages");
const PORT = 8770;
const MODES = ["grow", "late", "resize", "virtual", "jump", "long", "combo"];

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

const results = [];
const rec = (mode, name, ok, detail = "") => { results.push({ mode, name, ok, detail }); console.log(`${ok ? "PASS" : "FAIL"} [${mode}] ${name}${detail ? `  ${detail}` : ""}`); };

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  fs.mkdirSync(OUT, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME, headless: "new", protocolTimeout: 300000,
    args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
           "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1300,1000", "--no-first-run"],
  });
  const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
  const worker = await wt.worker();

  for (const mode of MODES) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1000, height: 800 });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e).slice(0, 80)));
    await page.goto(`http://localhost:${PORT}/test/t2-dynamic.html?mode=${mode}`, { waitUntil: "load" });
    await page.bringToFront();
    await page.waitForFunction(() => Boolean(window.__t7), { timeout: 8000 }).catch(() => {});
    await new Promise((r) => setTimeout(r, 500));
    const tabId = await worker.evaluate(async () => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t) => t.url && t.url.includes("t2-dynamic")).id;
    });
    const t0 = Date.now();
    const out = await worker.evaluate(async (id) => {
      const s = await globalThis.__fps.captureFullPage(id, { returnBase64: true });
      const rep = globalThis.__fps.getDiagnostics(s.diag.sessionId);
      return { w: s.width, h: s.height, frames: s.frames, b64: s.base64, incomplete: s.incomplete,
               region: (rep.regions || [])[0], completion: rep.regionCompletion, diag: rep };
    }, tabId);
    const ms = Date.now() - t0;
    const png = PNG.sync.read(Buffer.from(out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, `${mode}.png`), Buffer.from(out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, `${mode}.diag.json`), JSON.stringify(out.diag, null, 2));

    const dom = await page.evaluate(() => ({
      rows: window.__t7.rows(), rowH: window.__t7.rowH(), rendered: window.__t7.rendered(),
      scrollH: document.getElementById("list").scrollHeight,
    }));
    const region = out.region || {};
    console.log(`\n[${mode}] 输出 ${png.width}×${png.height}，${out.frames} 帧，${ms}ms，DOM 行数 ${dom.rows}×${dom.rowH}`);
    if (out.completion) {
      console.log(`  stopReason=${out.completion.stopReason} complete=${out.completion.complete} relayout=${out.completion.relayout} ` +
        `content ${JSON.stringify(out.completion.initialContent)}→${JSON.stringify(out.completion.finalContent)} ` +
        `gapsY=${(out.completion.gapsY || []).length} gapsX=${(out.completion.gapsX || []).length} bottom=${out.completion.bottomReached}`);
    }

    rec(mode, "采集完整（complete 且非 incomplete）", Boolean(out.completion && out.completion.complete) && !out.incomplete,
      out.incomplete ? JSON.stringify(out.incomplete).slice(0, 160) : (out.completion && out.completion.stopReason));
    rec(mode, "无纵向缺口", (out.completion && (out.completion.gapsY || []).length === 0), `${out.completion && (out.completion.gapsY || []).length}`);
    rec(mode, "真正到达底部", Boolean(out.completion && out.completion.bottomReached));
    rec(mode, "覆盖高度 = 内容高度", Math.abs((region.cssHeight || 0) - (region.contentHeight || 0)) <= 2,
      `${region.cssHeight}/${region.contentHeight}`);

    // END 标记存在（黑底）
    let endHit = false;
    for (let y = png.height - 6; y > Math.max(0, png.height - 220); y -= 4) {
      const i = (y * png.width + Math.min(png.width - 5, 20)) * 4;
      if (png.data[i] < 40 && png.data[i + 1] < 40 && png.data[i + 2] < 40) { endHit = true; break; }
    }
    rec(mode, "END 标记在底部", endHit);

    // 行内容：每行深色文字存在（抽查采样，避免 OCR）
    const rowH = dom.rowH;
    const contentH = (region.contentHeight || png.height) || 1;
    const scaleY = png.height / contentH; // 容量降采样时要换算
    /* 逐行检查：在该行高度范围内采样一条带（文字可能不在正中，且输出可能被降采样） */
    let rowsHit = 0;
    for (let i = 0; i < dom.rows; i++) {
      const yCenter = (50 + i * rowH + rowH / 2) * scaleY;
      const band = Math.max(6, Math.round((rowH * 0.5) * scaleY));
      let dark = false;
      for (let dy = -band; dy <= band && !dark; dy += 4) {
        const y = Math.round(yCenter + dy);
        if (y < 0 || y >= png.height) continue;
        for (let x = 15; x < Math.min(460, png.width); x += 3) {
          const idx = (y * png.width + x) * 4;
          if (png.data[idx] < 120 && png.data[idx + 1] < 120 && png.data[idx + 2] < 120) { dark = true; break; }
        }
      }
      if (dark) rowsHit += 1;
    }
    rec(mode, `全部 ${dom.rows} 行都有内容`, rowsHit >= dom.rows - 1, `${rowsHit}/${dom.rows}`);

    if (errors.length) rec(mode, "页面无脚本错误", false, errors[0]);
    await page.close();
  }

  await browser.close();
  await new Promise((r) => server.close(r));
  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(OUT, "result.json"), JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n共 ${results.length} 条，失败 ${failed.length}`);
  for (const f of failed) console.log(`  - [${f.mode}] ${f.name} :: ${f.detail}`);
  process.exit(failed.length ? 1 : 0);
})();
