/**
 * Phase 1 验收（Native First）：真实安装的 MV3 扩展
 *  T1 GitDiagram 900×700 / 1440×900 / dpr=2
 *  T2 普通长网页（固定元素只出现一次）
 *  T3 超长分块（40000px）
 *  T4 原生像素密度（dpr 2/3）
 */
const fs = require("fs"), path = require("path"), http = require("http");
const puppeteer = require("puppeteer-core");
const { PNG } = require("pngjs");

const SRC = process.env.FPS_SRC || path.resolve(__dirname, "..");
const TEST_EXT = "/tmp/fps-v4acc";
const CHROME = process.env.CHROME_PATH || `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const OUT = path.join(SRC, "test/evidence/phase1");
const PORT = 8701;

const results = [];
const rec = (t, name, ok, detail = "") => {
  results.push({ t, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${t}] ${name}${detail ? `  ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

fs.rmSync(TEST_EXT, { recursive: true, force: true });
fs.cpSync(SRC, TEST_EXT, { recursive: true });
const mf = JSON.parse(fs.readFileSync(path.join(TEST_EXT, "manifest.json"), "utf8"));
mf.host_permissions = ["<all_urls>"];
fs.writeFileSync(path.join(TEST_EXT, "manifest.json"), JSON.stringify(mf, null, 2));

const server = http.createServer((req, res) => {
  const f = path.join(SRC, decodeURIComponent(req.url.split("?")[0]));
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) return res.writeHead(404).end("nf");
  res.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript" }).end(fs.readFileSync(f));
});

/**
 * 内容块重复检测（这才是「同一画面重复」的判据）：
 * 把图切成 width×(256*dpr) 的块，只对「有内容」的块（非白像素 > 2%）取哈希，
 * 统计出现在不同 y 的重复块数量。纯色背景块不参与，避免误报。
 */
function contentBlockDup(png, blockH = 256) {
  const sig = (y0, h) => {
    let h1 = 0;
    let ink = 0;
    let n = 0;
    for (let y = y0; y < Math.min(png.height, y0 + h); y += 2) {
      for (let x = 0; x < png.width; x += 4) {
        const i = (y * png.width + x) * 4;
        const v = png.data[i] + png.data[i + 1] + png.data[i + 2];
        if (v < 720) ink += 1;
        h1 = (h1 * 31 + png.data[i] + png.data[i + 1] * 3 + png.data[i + 2] * 7) | 0;
        n += 1;
      }
    }
    return { h: h1, inkRatio: ink / Math.max(1, n) };
  };
  const seen = new Map();
  let dupBlocks = 0;
  let contentBlocks = 0;
  const dupAt = [];
  for (let y = 0; y + blockH <= png.height; y += blockH) {
    const { h, inkRatio } = sig(y, blockH);
    if (inkRatio < 0.02) continue;
    contentBlocks += 1;
    if (seen.has(h)) {
      dupBlocks += 1;
      if (dupAt.length < 4) dupAt.push({ y, first: seen.get(h) });
    } else seen.set(h, y);
  }
  return { dupBlocks, contentBlocks, dupAt };
}

/** 逐行哈希找重复：返回 {dupRate, maxRun} */
function rowDupStats(png) {
  const rowHash = (y) => {
    let h = 0;
    for (let x = 0; x < png.width; x += 5) {
      const i = (y * png.width + x) * 4;
      h = (h * 31 + png.data[i] + png.data[i + 1] * 3 + png.data[i + 2] * 7) | 0;
    }
    return h;
  };
  const seen = new Map();
  let dup = 0;
  let total = 0;
  let run = 1;
  let maxRun = 1;
  let prev = null;
  for (let y = 0; y < png.height; y += 4) {
    const h = rowHash(y);
    total += 1;
    if (seen.has(h)) dup += 1; else seen.set(h, y);
    if (prev !== null && h === prev) {
      run += 1;
      if (run > maxRun) maxRun = run;
    } else run = 1;
    prev = h;
  }
  return { dupRate: dup / total, maxRun: maxRun * 4, rows: total };
}

function bandBlank(png, y0, y1) {
  let blank = 0;
  let total = 0;
  for (let y = y0; y < Math.min(png.height, y1); y += 6) {
    let nonWhite = 0;
    for (let x = 0; x < png.width; x += 11) {
      const i = (y * png.width + x) * 4;
      if (!(png.data[i] > 250 && png.data[i + 1] > 250 && png.data[i + 2] > 250)) nonWhite += 1;
    }
    total += 1;
    if (nonWhite < 2) blank += 1;
  }
  return blank / Math.max(1, total);
}

async function captureOn(browser, worker, url, viewport, waitMs) {
  const page = await browser.newPage();
  if (viewport) await page.setViewport(viewport);
  await page.goto(url, { waitUntil: "load", timeout: 90000 }).catch(() => {});
  await sleep(waitMs);
  await page.bringToFront();
  const dom = await page.evaluate(() => ({
    iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio,
    docH: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
  }));
  const tabId = await worker.evaluate(async (needle) => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => x.url && x.url.includes(needle));
    return t ? t.id : null;
  }, new URL(url).hostname.replace("www.", "").split(".")[0] || "localhost");
  if (!tabId) { await page.close(); return null; }
  const t0 = Date.now();
  const out = await worker.evaluate(async (id) => {
    try {
      const s = await globalThis.__fps.captureFullPage(id, {});
      const rep = globalThis.__fps.getDiagnostics(s.diag.sessionId);
      return { ok: true, w: s.width, h: s.height, frames: s.frames, b64: s.base64,
               engine: s.diag.engineReason, mode: rep.mode, stability: rep.stability,
               incomplete: s.incomplete, limitation: s.limitation, diag: rep };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }, tabId);
  const ms = Date.now() - t0;
  await page.close();
  return { dom, out, ms, page };
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  fs.mkdirSync(OUT, { recursive: true });

  /* ── T1 GitDiagram ── */
  for (const [w, h, dpr, label] of [[900, 700, 1, "900x700"], [1440, 900, 1, "1440x900"], [1440, 900, 2, "1440x900@2x"]]) {
    const browser = await puppeteer.launch({
      executablePath: CHROME, headless: "new",
      args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
             "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1500,1000", "--no-first-run"],
      proxy: "http://127.0.0.1:7890",
    });
    const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
    const worker = await wt.worker();
    const r = await captureOn(browser, worker, "https://gitdiagram.com/zion999-cmd/forge-pulse",
      { width: w, height: h, deviceScaleFactor: dpr }, 9000);
    if (!r || !r.out.ok) {
      rec("T1", `${label} 采集`, false, (r && r.out.error) || "no tab");
      await browser.close();
      continue;
    }
    const png = PNG.sync.read(Buffer.from(r.out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, `gitdiagram-${label}.png`), Buffer.from(r.out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, `gitdiagram-${label}.diag.json`), JSON.stringify(r.out.diag, null, 2));

    const expectW = Math.round(r.dom.iw * r.dom.dpr);
    const stats = rowDupStats(png);
    const bottomBlank = bandBlank(png, png.height - 300, png.height);
    const lowerHalf = bandBlank(png, Math.floor(png.height * 0.55), png.height - 300);

    console.log(`\n[T1 ${label}] 页面 ${r.dom.iw}×${r.dom.docH} dpr=${r.dom.dpr} → 输出 ${png.width}×${png.height}，${r.out.frames} 帧，${r.ms}ms`);
    console.log(`  引擎=${r.out.mode} 稳定=${r.out.stability && r.out.stability.stable} 重复行=${(stats.dupRate * 100).toFixed(0)}% 最长同色段=${stats.maxRun}px 下部空白=${(lowerHalf * 100).toFixed(0)}% 底部空白=${(bottomBlank * 100).toFixed(0)}%`);

    rec("T1", `${label} 引擎=document（不被小容器劫持）`, r.out.mode === "document", r.out.mode);
    rec("T1", `${label} 原生像素宽度`, Math.abs(png.width - expectW) <= Math.ceil(r.dom.dpr), `${png.width} vs ${expectW}`);
    const contentDup = contentBlockDup(png);
    rec(
      "T1",
      `${label} 无内容块重复（同一画面重复出现）`,
      contentDup.dupBlocks === 0,
      `${contentDup.dupBlocks}/${contentDup.contentBlocks} 个内容块重复${contentDup.dupAt.length ? ` @${contentDup.dupAt.map((d) => d.y).join(",")}` : ""}`,
    );
    rec("T1", `${label} 无非内容性长重复（< 900px）`, stats.maxRun < 900, `最长同色段 ${stats.maxRun}px`);
    rec("T1", `${label} 底部内容完整`, bottomBlank < 0.5, `底部空白 ${(bottomBlank * 100).toFixed(0)}%`);
    rec("T1", `${label} 图形下半部分存在内容`, lowerHalf < 0.6, `下部空白 ${(lowerHalf * 100).toFixed(0)}%`);
    rec("T1", `${label} 页面高度覆盖`, Math.abs(png.height - r.dom.docH * r.dom.dpr) <= Math.ceil(r.dom.dpr) * 2, `${png.height} vs ${r.dom.docH * r.dom.dpr}`);
    await browser.close();
  }

  /* ── T2 普通长网页 + 固定元素 ── */
  {
    const browser = await puppeteer.launch({
      executablePath: CHROME, headless: "new",
      args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
             "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1500,1000", "--no-first-run"],
    });
    const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
    const worker = await wt.worker();
    const r = await captureOn(browser, worker, `http://localhost:${PORT}/test/t03-fixed.html?mode=header`,
      { width: 1200, height: 800, deviceScaleFactor: 1 }, 800);
    const png = PNG.sync.read(Buffer.from(r.out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, "long-fixed.png"), Buffer.from(r.out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, "long-fixed.diag.json"), JSON.stringify(r.out.diag, null, 2));

    // 固定头（品红 255,0,120）只出现 1 条带；固定底（0,200,220）1 条带
    const countBands = (color, tol = 30) => {
      let bands = 0, inBand = false;
      for (let y = 0; y < png.height; y += 2) {
        let hit = false;
        for (let x = 40; x < png.width - 40; x += 23) {
          const i = (y * png.width + x) * 4;
          if (Math.abs(png.data[i] - color[0]) <= tol && Math.abs(png.data[i+1] - color[1]) <= tol && Math.abs(png.data[i+2] - color[2]) <= tol) { hit = true; break; }
        }
        if (hit && !inBand) bands += 1;
        inBand = hit;
      }
      return bands;
    };
    const headerBands = countBands([255, 0, 120]);
    const footerBands = countBands([0, 200, 220]);
    console.log(`\n[T2 长网页+固定元素] ${png.width}×${png.height}，${r.out.frames} 帧`);
    rec("T2", "普通长网页完整高度", png.height >= r.dom.docH - 2, `${png.height} vs ${r.dom.docH}`);
    rec("T2", "固定顶栏只出现 1 次", headerBands === 1, `${headerBands} 条带`);
    rec("T2", "固定底栏只出现 1 次", footerBands === 1, `${footerBands} 条带`);
    await browser.close();
  }

  /* ── T3 超长分块 ── */
  {
    const browser = await puppeteer.launch({
      executablePath: CHROME, headless: "new",
      args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
             "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1500,1000", "--no-first-run"],
    });
    const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
    const worker = await wt.worker();
    const r = await captureOn(browser, worker, `http://localhost:${PORT}/test/tall-page.html?h=40000`,
      { width: 1200, height: 800, deviceScaleFactor: 1 }, 800);
    const png = PNG.sync.read(Buffer.from(r.out.b64, "base64"));
    fs.writeFileSync(path.join(OUT, "tall-40000.png"), Buffer.from(r.out.b64, "base64"));
    console.log(`\n[T3 超长 40000px] ${png.width}×${png.height}，${r.out.frames} 帧`);
    rec("T3", "分块采集（>1 帧）", r.out.frames > 1, `${r.out.frames} 帧`);
    rec("T3", "高度完整", Math.abs(png.height - 40000) <= 2, `${png.height}`);
    rec("T3", "无缺口", (r.out.diag.composition?.gaps || []).length === 0, `${(r.out.diag.composition?.gaps || []).length}`);
    // 渐变页：抽查 5 个高度点没有「回到顶部」（重复症状）
    const sample = (y) => { const i = (Math.min(png.height - 1, y) * png.width + Math.floor(png.width / 2)) * 4; return [png.data[i], png.data[i+1], png.data[i+2]]; };
    const devs = [];
    for (const y of [0, 10000, 20000, 30000, 39995]) {
      const t = y / 39999;
      const exp = [Math.round(255 * (1 - t)), 0, Math.round(255 * t)];
      const got = sample(y);
      devs.push(Math.max(Math.abs(got[0] - exp[0]), Math.abs(got[2] - exp[2])));
    }
    rec("T3", "无分块重复/错位（渐变连续）", Math.max(...devs) <= 6, `最大偏差 ${Math.max(...devs)}`);
    await browser.close();
  }

  /* ── T4 原生像素密度（dpr 2/3） ── */
  for (const dpr of [2, 3]) {
    const browser = await puppeteer.launch({
      executablePath: CHROME, headless: "new",
      args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
             "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1500,1000", "--no-first-run"],
    });
    const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
    const worker = await wt.worker();
    const r = await captureOn(browser, worker, `http://localhost:${PORT}/test/t01-clarity.html`,
      { width: 1000, height: 800, deviceScaleFactor: dpr }, 800);
    const png = PNG.sync.read(Buffer.from(r.out.b64, "base64"));
    const expect = Math.round(r.dom.iw * dpr);
    console.log(`\n[T4 dpr=${dpr}] ${png.width}×${png.height}（期望宽 ${expect}）`);
    rec("T4", `dpr=${dpr} 原生像素宽度`, Math.abs(png.width - expect) <= dpr, `${png.width} vs ${expect}`);
    rec("T4", `dpr=${dpr} 未降采样`, !r.out.diag.coordinateSystem?.downsampled, `scale=${r.out.diag.coordinateSystem?.captureScale}`);
    await browser.close();
  }

  await new Promise((r) => server.close(r));
  const failed = results.filter((x) => !x.ok);
  fs.writeFileSync(path.join(OUT, "acceptance-result.json"),
    JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 2));
  console.log(`\n共 ${results.length} 条断言，失败 ${failed.length}`);
  for (const f of failed) console.log(`  - [${f.t}] ${f.name} :: ${f.detail}`);
  console.log(failed.length ? "\nFAILED" : "\nALL PASS");
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(1); });
