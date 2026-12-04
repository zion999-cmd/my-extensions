/**
 * 阶段二验收：真实 MV3 扩展 + 真实网站优先
 *  T1 GitDiagram 窄/宽/Retina
 *  T2 横向滚动（左右边界标记）
 *  T3 二维滚动（网格坐标标记）
 *  T4 左右独立滚动（两侧内容）
 *  T5 静态侧栏 + 滚动正文
 *  T6 聊天布局（固定头/底各一次）
 *  T7 虚拟列表（等长文本节点复用）
 *  T8 Retina 原生像素
 *  T9 超长容量
 *  T10 原始帧 + 图像 Replay
 */
const fs = require("fs"), path = require("path"), http = require("http");
const puppeteer = require("puppeteer-core");
const { PNG } = require("pngjs");
const { execFileSync } = require("child_process");

const SRC = process.env.FPS_SRC || path.resolve(__dirname, "..");
const TEST_EXT = "/tmp/fps-v5acc";
const CHROME = `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const OUT = path.join(SRC, "test/evidence/phase2");
const PORT = 8720;

const results = [];
const rec = (t, name, ok, detail = "") => {
  results.push({ t, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${t}] ${name}${detail ? `  ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const px = (png, x, y) => {
  const xi = Math.max(0, Math.min(png.width - 1, Math.round(x)));
  const yi = Math.max(0, Math.min(png.height - 1, Math.round(y)));
  const i = (yi * png.width + xi) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2]];
};
const near = (a, b, t = 40) => Math.abs(a[0] - b[0]) <= t && Math.abs(a[1] - b[1]) <= t && Math.abs(a[2] - b[2]) <= t;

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

async function launch() {
  return puppeteer.launch({
    executablePath: CHROME, headless: "new",
    args: [`--disable-extensions-except=${TEST_EXT}`, `--load-extension=${TEST_EXT}`,
           "--disable-features=DisableLoadExtensionCommandLineSwitch", "--window-size=1500,1000", "--no-first-run"],
  });
}

async function runCase({ name, url, viewport, wait = 800, proxy = false, debugBundle = false }) {
  const browser = await launch();
  const wt = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
  const worker = await wt.worker();
  const page = await browser.newPage();
  if (viewport) await page.setViewport(viewport);
  await page.goto(url, { waitUntil: proxy ? "networkidle2" : "load", timeout: 90000 }).catch(() => {});
  await sleep(wait);
  await page.bringToFront();
  const dom = await page.evaluate(() => ({
    iw: innerWidth, ih: innerHeight, dpr: devicePixelRatio,
    docH: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
    docW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
  }));
  const tabId = await worker.evaluate(async (needle) => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => x.url && x.url.includes(needle));
    return t ? t.id : null;
  }, new URL(url).hostname.split(".")[0] === "localhost" ? url.split("/").pop().split("?")[0] : "gitdiagram");
  if (!tabId) { await browser.close(); return { ok: false, error: "tab not found" }; }

  const t0 = Date.now();
  const out = await worker.evaluate(async (id, dbg) => {
    try {
      const s = await globalThis.__fps.captureFullPage(id, { debugBundle: dbg, returnBase64: true });
      const rep = globalThis.__fps.getDiagnostics(s.diag.sessionId);
      return { ok: true, w: s.width, h: s.height, frames: s.frames, b64: s.base64, diag: rep,
               incomplete: s.incomplete, limitation: s.limitation, bundle: s.bundle || null,
               regions: rep.regions || [], fixedPlan: rep.fixedPlan || null };
    } catch (e) { return { ok: false, error: String(e.message || e) }; }
  }, tabId, debugBundle);
  const ms = Date.now() - t0;
  await browser.close();
  return { ok: true, dom, out, ms };
}

function save(dir, name, out) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.png`), Buffer.from(out.b64, "base64"));
  fs.writeFileSync(path.join(dir, `${name}.diag.json`), JSON.stringify(out.diag, null, 2));
  return PNG.sync.read(Buffer.from(out.b64, "base64"));
}

(async () => {
  await new Promise((r) => server.listen(PORT, r));
  fs.mkdirSync(OUT, { recursive: true });

  /* ── T1 GitDiagram ── */
  for (const [w, h, dpr, label] of [[900, 700, 1, "900x700"], [1440, 900, 1, "1440x900"], [1440, 900, 2, "1440x900@2x"]]) {
    const r = await runCase({ name: label, url: "https://gitdiagram.com/zion999-cmd/forge-pulse",
      viewport: { width: w, height: h, deviceScaleFactor: dpr }, wait: 9000, proxy: true });
    if (!r.ok || !r.out.ok) { rec("T1", `${label}`, false, r.error || r.out.error); continue; }
    const png = save(OUT, `gitdiagram-${label}`, r.out);
    const expectW = Math.round(r.dom.iw * r.dom.dpr);
    rec("T1", `${label} 原生像素宽`, Math.abs(png.width - expectW) <= Math.ceil(r.dom.dpr), `${png.width} vs ${expectW}`);
    rec("T1", `${label} 完整高度`, Math.abs(png.height - r.dom.docH * r.dom.dpr) <= Math.ceil(r.dom.dpr) * 2, `${png.height} vs ${r.dom.docH * r.dom.dpr}`);
    rec("T1", `${label} 非 incomplete`, !r.out.incomplete, r.out.incomplete ? r.out.incomplete.reason : "完整");
  }

  /* ── T2 横向滚动 ── */
  {
    const r = await runCase({ name: "horizontal", url: `http://localhost:${PORT}/test/t2-horizontal.html`,
      viewport: { width: 800, height: 600, deviceScaleFactor: 1 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "horizontal", r.out);
      const meta = await (async () => ({}))();
      void meta;
      rec("T2", "输出宽度覆盖 8 列（≥3200）", png.width >= 3200, `${png.width}`);
      rec("T2", "左边界标记存在", near(px(png, 10, 100), [0, 200, 0]), JSON.stringify(px(png, 10, 100)));
      // 右边界标记在内容右沿前 20px（页面内容宽 3224，标记 3180..3200）
      const rightMarker = (() => {
        for (let x = png.width - 1; x > png.width - 200; x -= 2) {
          if (near(px(png, x, 100), [255, 0, 255], 30)) return x;
        }
        return -1;
      })();
      rec("T2", "右边界标记存在（横向完整采集）", rightMarker > 0, `x=${rightMarker}`);
      rec("T2", "内容宽度完整（≥3224）", png.width >= 3224, `${png.width}`);
      let cols = 0;
      for (let c = 0; c < 8; c++) {
        const x = c * 400 + 200;
        const p = px(png, x, 120);
        if (!(p[0] > 250 && p[1] > 250 && p[2] > 250)) cols += 1;
      }
      rec("T2", "8 列颜色带全部存在", cols === 8, `${cols}/8`);
      rec("T2", "非 incomplete", !r.out.incomplete, r.out.incomplete ? r.out.incomplete.reason : "完整");
    } else rec("T2", "采集", false, r.out?.error || r.error);
  }

  /* ── T3 二维滚动 ── */
  {
    const r = await runCase({ name: "2d", url: `http://localhost:${PORT}/test/t2-2d.html`,
      viewport: { width: 800, height: 600, deviceScaleFactor: 1 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "2d", r.out);
      rec("T3", "宽度覆盖 6 列（≥2400）", png.width >= 2400, `${png.width}`);
      rec("T3", "高度覆盖 5 行（≥1500）", png.height >= 1500, `${png.height}`);
      let cells = 0;
      for (let row = 0; row < 5; row++) for (let col = 0; col < 6; col++) {
        const p = px(png, col * 400 + 200, row * 300 + 150);
        if (!(p[0] > 250 && p[1] > 250 && p[2] > 250)) cells += 1;
      }
      rec("T3", "30 个网格单元全部有内容", cells === 30, `${cells}/30`);
      rec("T3", "非 incomplete", !r.out.incomplete, r.out.incomplete ? r.out.incomplete.reason : "完整");
    } else rec("T3", "采集", false, r.out?.error || r.error);
  }

  /* ── T4 左右独立滚动 ── */
  {
    const r = await runCase({ name: "split", url: `http://localhost:${PORT}/test/t02-split.html`,
      viewport: { width: 1200, height: 800, deviceScaleFactor: 1 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "split", r.out);
      rec("T4", "两个区域被采集", (r.out.regions || []).length >= 2, `${(r.out.regions || []).length}`);
      rec("T4", "画布高度覆盖左栏（3000px 内容）", png.height >= 2400, `${png.height}`);
      const leftHits = (() => { let n = 0; for (let i = 0; i < 8; i++) { const y = i * 300 + 150; if (y < png.height && near(px(png, 30, y), [80, 60, 220], 45)) n += 1; } return n; })();
      const rightHits = (() => { let n = 0; for (let i = 0; i < 5; i++) { const y = i * 300 + 150; if (y < png.height) { for (let x = 330; x < 520; x += 3) { if (near(px(png, x, y), [240, 130, 20], 45)) { n += 1; break; } } } } return n; })();
      rec("T4", "左栏 8 行内容", leftHits === 8, `${leftHits}/8`);
      rec("T4", "右栏 5 行内容", rightHits === 5, `${rightHits}/5`);
    } else rec("T4", "采集", false, r.out?.error || r.error);
  }

  /* ── T5 静态侧栏 + 滚动正文 ── */
  {
    const r = await runCase({ name: "sidebar", url: `http://localhost:${PORT}/test/t2-static-sidebar.html`,
      viewport: { width: 1200, height: 800, deviceScaleFactor: 1 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "sidebar", r.out);
      const sideBands = (() => { let b = 0, inBand = false; for (let y = 0; y < png.height; y += 4) { const p = px(png, 150, y); const hit = near(p, [30, 60, 120], 40); if (hit && !inBand) b += 1; inBand = hit; } return b; })();
      rec("T5", "静态侧栏存在且只出现 1 块", sideBands === 1, `${sideBands} 段`);
      const rows = (() => { let n = 0; for (let i = 0; i < 10; i++) { const y = i * 280 + 140; if (y < png.height && near(px(png, 350, y), [0, 180, 90], 45)) n += 1; } return n; })();
      rec("T5", "正文 10 行完整", rows === 10, `${rows}/10`);
    } else rec("T5", "采集", false, r.out?.error || r.error);
  }

  /* ── T6 聊天布局（固定头/底各一次） ── */
  if (process.env.ONLY_CHAT !== "1") {
  /* 跳过其它用例以加速调试 */
  }
  {
    const r = await runCase({ name: "chat", url: `http://localhost:${PORT}/test/t2-chat.html`,
      viewport: { width: 1000, height: 800, deviceScaleFactor: 1 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "chat", r.out);
      const countBands = (color) => { let b = 0, inB = false; for (let y = 0; y < png.height; y += 3) { let hit = false; for (let x = 40; x < png.width - 40; x += 23) { if (near(px(png, x, y), color, 35)) { hit = true; break; } } if (hit && !inB) b += 1; inB = hit; } return b; };
      const hdr = countBands([255, 0, 120]);
      const inp = countBands([0, 200, 220]);
      rec("T6", "固定头部只出现 1 次", hdr === 1, `${hdr} 段`);
      rec("T6", "固定输入框只出现 1 次", inp === 1, `${inp} 段`);
      const msgs = (() => { let n = 0; for (let y = 60; y < png.height - 100; y += 40) { const p = px(png, png.width / 2, y); if (p[0] > 250 && p[1] > 250 && p[2] > 250) { n += 1; y += 120; } } return n; })();
      rec("T6", "消息区有内容", msgs >= 1, `${msgs}`);
      rec("T6", "非 incomplete", !r.out.incomplete, r.out.incomplete ? r.out.incomplete.reason : "完整");
    } else rec("T6", "采集", false, r.out?.error || r.error);
  }

  /* ── T7 虚拟列表 ── */
  {
    const r = await runCase({ name: "virtual", url: `http://localhost:${PORT}/test/t04-virtual.html`,
      viewport: { width: 1000, height: 700, deviceScaleFactor: 1 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "virtual", r.out);
      const covered = r.out.diag.regions && r.out.diag.regions[0];
      rec("T7", "虚拟列表被识别为区域", (r.out.regions || []).length >= 1, `${(r.out.regions || []).length}`);
      rec(
        "T7",
        "未因节点数/字数相同误判失败",
        !r.out.incomplete || !/同一画面|重复/.test(r.out.incomplete.reason || ""),
        r.out.incomplete ? r.out.incomplete.reason : "完整",
      );
      rec("T7", "覆盖高度接近容器内容高", covered ? covered.cssHeight >= covered.contentHeight - 2 : false,
        covered ? `${covered.cssHeight}/${covered.contentHeight}` : "no region");
    } else rec("T7", "采集", false, r.out?.error || r.error);
  }

  /* ── T8 Retina ── */
  {
    const r = await runCase({ name: "retina", url: `http://localhost:${PORT}/test/t01-clarity.html`,
      viewport: { width: 1000, height: 800, deviceScaleFactor: 2 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "retina@2x", r.out);
      rec("T8", "原生 2x 像素宽度", Math.abs(png.width - 2000) <= 2, `${png.width} vs 2000`);
      rec("T8", "未降采样", !r.out.diag.coordinateSystem?.downsampled, `scale=${r.out.diag.coordinateSystem?.captureScale}`);
    } else rec("T8", "采集", false, r.out?.error || r.error);
  }

  /* ── T9 超长容量 ── */
  {
    const r = await runCase({ name: "tall", url: `http://localhost:${PORT}/test/tall-page.html?h=40000`,
      viewport: { width: 1200, height: 800, deviceScaleFactor: 1 } });
    if (r.ok && r.out.ok) {
      const png = save(OUT, "tall-40000", r.out);
      rec("T9", "高度完整 40000", Math.abs(png.height - 40000) <= 2, `${png.height}`);
      rec("T9", "分块采集", r.out.frames > 1, `${r.out.frames} 帧`);
      rec("T9", "无缺口", (r.out.diag.composition?.gaps || []).length === 0, `${(r.out.diag.composition?.gaps || []).length}`);
    } else rec("T9", "采集", false, r.out?.error || r.error);
  }

  /* ── T10 原始帧 + 图像 Replay ── */
  {
    const r = await runCase({ name: "replay", url: `http://localhost:${PORT}/test/bench.html?rows=24&w=600`,
      viewport: { width: 600, height: 700, deviceScaleFactor: 2 }, debugBundle: true });
    if (r.ok && r.out.ok && r.out.bundle) {
      const dir = path.join(OUT, "replay");
      fs.mkdirSync(dir, { recursive: true });
      const bundle = { ...r.out.bundle, output: { width: r.out.w, height: r.out.h, png: r.out.b64 } };
      const bundlePath = path.join(dir, "bundle.json");
      fs.writeFileSync(bundlePath, JSON.stringify(bundle));
      fs.writeFileSync(path.join(dir, "output.png"), Buffer.from(r.out.b64, "base64"));
      const out = execFileSync("node", [path.join(SRC, "test/tools/image-replay.js"), bundlePath], {
        env: { ...process.env, NODE_PATH: process.env.NODE_PATH || "" }, encoding: "utf8",
      });
      const report = JSON.parse(out.slice(0, out.lastIndexOf("}") + 1));
      fs.writeFileSync(path.join(dir, "replay-report.json"), JSON.stringify(report, null, 2));
      rec("T10", `图像 Replay 逐像素一致（${report.frames} 帧 / ${report.ops} ops）`, report.ok && report.pixelComparison.equal,
        `diffBytes=${report.pixelComparison.diffBytes}`);
      rec("T10", "原始帧 SHA 校验通过", report.problems.every((p) => !/sha/.test(p)), `${report.problems.length} problems`);
    } else rec("T10", "采集", false, r.out?.error || r.error);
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
