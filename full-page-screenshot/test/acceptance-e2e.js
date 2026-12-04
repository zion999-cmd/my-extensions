/**
 * acceptance-e2e.js — 真实 Chromium 端到端验收（§7）
 *
 * 跑法：node /tmp/qr-test/acceptance-e2e.js [--quick]
 *
 * 矩阵：
 *   DPR        1 / 1.5 / 2
 *   Zoom       100% / 80% / 125% / 150%（用 Emulation 的 width 收缩 + deviceScaleFactor 模拟）
 *   页面       基准页（标尺+编号+END）、超长、超宽、内部滚动、左右分栏、虚拟列表、
 *              固定导航、懒加载、6000+ DOM、超出单块/画布限制
 *
 * 断言（基准页）：
 *   - 左右边界条完整（每行 x=8 绿、x=W-8 品红）
 *   - 每行 swatch 颜色命中（无缺失 / 无重复 / 顺序正确）
 *   - swatch 高度 = 预期（无错误拉伸）
 *   - 底部 END 图案存在
 *   - 输出宽度 = 页面 CSS 宽度（1:1，无放大）
 *   - 截图后页面完全还原
 */
const fs = require("fs");
const path = require("path");
const http = require("http");
const puppeteer = require("puppeteer-core");
const { PNG } = require("pngjs");

const SRC = process.env.FPS_SRC || path.resolve(__dirname, "..");
const TEST_EXT = "/tmp/fps-accept";
/** 需要本机已安装 Chrome for Testing（puppeteer 缓存或系统 Chrome） */
const CHROME =
  process.env.CHROME_PATH ||
  `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const PORT = 8400;

const QUICK = process.argv.includes("--quick");

const results = [];
const record = (group, name, ok, detail = "") => {
  results.push({ group, name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} [${group}] ${name}${detail ? `  ${detail}` : ""}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ───────────────────────── 基准页几何（与 bench.js 保持一致） ───────────────────────── */
const ROW_H = 200;
const TOP = 40;
const colorFor = (index, channel) => (index * 47 + channel * 131) % 256;
const benchColor = (index) => [colorFor(index, 1), colorFor(index, 2), colorFor(index, 3)];
const LEFT_COLOR = [0, 200, 0];
const RIGHT_COLOR = [255, 0, 255];
const near = (a, b, tol = 24) => Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;
const px = (png, x, y) => {
  const xi = Math.max(0, Math.min(png.width - 1, Math.round(x)));
  const yi = Math.max(0, Math.min(png.height - 1, Math.round(y)));
  const i = (yi * png.width + xi) * 4;
  return [png.data[i], png.data[i + 1], png.data[i + 2]];
};

/* ───────────────────────── 静态服务器 ───────────────────────── */
const server = http.createServer((req, res) => {
  const f = path.join(SRC, decodeURIComponent(req.url.split("?")[0]));
  if (!f.startsWith(SRC) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    res.writeHead(404).end("nf");
    return;
  }
  const type = f.endsWith(".html")
    ? "text/html; charset=utf-8"
    : f.endsWith(".png")
      ? "image/png"
      : "text/javascript; charset=utf-8";
  res.writeHead(200, { "content-type": type }).end(fs.readFileSync(f));
});

/* ───────────────────────── 扩展副本（测试用 host 权限） ───────────────────────── */
if (path.resolve(SRC) !== path.resolve(TEST_EXT)) {
  fs.rmSync(TEST_EXT, { recursive: true, force: true });
  fs.cpSync(SRC, TEST_EXT, { recursive: true });
}
const mf = JSON.parse(fs.readFileSync(path.join(TEST_EXT, "manifest.json"), "utf8"));
mf.host_permissions = ["<all_urls>"];
fs.writeFileSync(path.join(TEST_EXT, "manifest.json"), JSON.stringify(mf, null, 2));

async function launch() {
  return puppeteer.launch({
    executablePath: CHROME,
    headless: "new",
    args: [
      `--disable-extensions-except=${TEST_EXT}`,
      `--load-extension=${TEST_EXT}`,
      "--disable-features=DisableLoadExtensionCommandLineSwitch",
      "--window-size=1700,1200",
      "--no-first-run",
    ],
  });
}

async function getWorker(browser) {
  const target = await browser.waitForTarget((t) => t.type() === "service_worker", { timeout: 25000 });
  return target.worker();
}

/** 在页面里执行扩展的整页截图，返回会话摘要 */
async function capture(worker, tabId, options = {}) {
  return worker.evaluate(async (id, opts) => {
    const t0 = performance.now();
    const s = await globalThis.__fps.captureFullPage(id, opts);
    return {
      w: s.width,
      h: s.height,
      frames: s.frames,
      quality: s.quality,
      cssWidth: s.cssWidth,
      cssHeight: s.cssHeight,
      coverage: s.coverage,
      incomplete: s.incomplete,
      composition: s.composition,
      engine: s.diag && s.diag.engineReason,
      diagSession: s.diag && s.diag.sessionId,
      ms: Math.round(performance.now() - t0),
      base64: s.base64,
    };
  }, tabId, options);
}

/* ───────────────────────── 基准页校验 ───────────────────────── */
function verifyBench(shot, { rows, width, expectOutputWidth }) {
  const png = PNG.sync.read(Buffer.from(shot.base64, "base64"));
  const problems = [];

  if (expectOutputWidth && png.width !== expectOutputWidth) {
    problems.push(`输出宽 ${png.width} ≠ 页面 CSS 宽 ${expectOutputWidth}（疑似放大/缩小）`);
  }

  // 每行：左右边界 + swatch 颜色 + swatch 高度
  let rowOk = 0;
  for (let i = 0; i < rows; i++) {
    const rowTop = TOP + i * ROW_H;
    const midY = rowTop + ROW_H / 2;
    if (midY >= png.height) {
      problems.push(`第 ${i} 行缺失（图像高度 ${png.height} 不足）`);
      continue;
    }
    const leftPx = px(png, 8, midY);
    const rightPx = px(png, Math.min(png.width - 1, width - 8), midY);
    const swatchPx = px(png, 60 + 60, rowTop + 40 + 60);
    const expect = benchColor(i);

    const okLeft = near(leftPx, LEFT_COLOR, 30);
    const okRight = near(rightPx, RIGHT_COLOR, 30);
    const okSwatch = near(swatchPx, expect, 20);
    if (!okLeft) problems.push(`第 ${i} 行左侧边界异常 ${leftPx}`);
    if (!okRight) problems.push(`第 ${i} 行右侧边界异常 ${rightPx}`);
    if (!okSwatch) problems.push(`第 ${i} 行 swatch ${swatchPx} ≠ ${expect}`);
    if (okLeft && okRight && okSwatch) rowOk += 1;
  }

  // swatch 高度（检测拉伸/压缩）：取中间一行的 swatch 垂直跨度
  const probeRow = Math.floor(rows / 2);
  const swatchX = 120;
  const baseY = TOP + probeRow * ROW_H + 40;
  const expectColor = benchColor(probeRow);
  let best = 0;
  let run = 0;
  for (let y = Math.max(0, baseY - 30); y < Math.min(png.height, baseY + 160); y++) {
    if (near(px(png, swatchX, y), expectColor, 16)) {
      run += 1;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  const swatchH = best;
  if (Math.abs(swatchH - 120) > 4) {
    problems.push(`swatch 高度 ${swatchH} ≠ 120（拉伸/压缩，抽样行 ${probeRow}）`);
  }

  // END 标记：底部 220px 的斜纹（黑色 + 黄色交替）
  const endTop = TOP + rows * ROW_H;
  let endHit = false;
  for (let y = endTop; y < Math.min(png.height, endTop + 220); y += 6) {
    for (let x = 20; x < png.width; x += 13) {
      const p = px(png, x, y);
      if (near(p, [0, 0, 0], 40) || near(p, [255, 212, 0], 40)) {
        endHit = true;
        break;
      }
    }
    if (endHit) break;
  }
  if (!endHit) problems.push("底部 END 标记缺失");

  return { rowOk, problems, swatchH, png };
}

/* ───────────────────────── 主流程 ───────────────────────── */
(async () => {
  await new Promise((r) => server.listen(PORT, r));

  /* A. 坐标矩阵：DPR × Zoom（基准页） */
  const dprs = QUICK ? [1, 2] : [1, 1.5, 2];
  const zooms = QUICK ? [1] : [1, 0.8, 1.25, 1.5];

  for (const dpr of dprs) {
    for (const zoom of zooms) {
      const browser = await launch();
      const worker = await getWorker(browser);
      const page = await browser.newPage();
      // 模拟浏览器 zoom：CSS 视口变小、dpr 变大
      const cssW = Math.round(1500 / zoom);
      const cssH = Math.round(950 / zoom);
      await page.setViewport({ width: cssW, height: cssH, deviceScaleFactor: dpr * zoom });
      await page.goto(`http://localhost:${PORT}/test/bench.html?rows=30&w=1200`, { waitUntil: "load" });
      await page.bringToFront();
      await sleep(400);

      const dom = await page.evaluate(() => ({
        iw: innerWidth,
        dpr: devicePixelRatio,
        docW: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
        bench: window.__bench,
      }));
      const tabId = await worker.evaluate(async () => {
        const tabs = await chrome.tabs.query({});
        return tabs.find((t) => t.url && t.url.includes("bench.html")).id;
      });

      const shot = await capture(worker, tabId, { hideFixed: true });
      const v = verifyBench(shot, {
        rows: dom.bench.rows,
        width: dom.bench.width,
        expectOutputWidth: dom.docW,
      });

      const label = `dpr=${dpr} zoom=${zoom * 100}%`;
      record(
        "矩阵",
        `${label} 输出宽度=页面 CSS 宽（1:1，无放大）`,
        shot.w === dom.docW,
        `${shot.w} vs ${dom.docW}（内容区 ${dom.bench.width}）`,
      );
      record(
        "矩阵",
        `${label} 30 行全部命中（无缺失/无重复/无错序）`,
        v.rowOk === dom.bench.rows,
        `${v.rowOk}/${dom.bench.rows}${v.problems.length ? ` · ${v.problems.slice(0, 3).join(" | ")}` : ""}`,
      );
      record("矩阵", `${label} 无拉伸/无裁切`, v.problems.length === 0, v.problems.slice(0, 2).join(" | "));

      const restored = await page.evaluate(() => ({
        styles: document.querySelectorAll("[data-fps-style]").length,
        pills: document.querySelectorAll("[data-fps-pill]").length,
        hidden: document.querySelectorAll("[data-fps-hidden]").length,
        scrollY,
      }));
      record(
        "矩阵",
        `${label} 页面已还原`,
        restored.styles === 0 && restored.pills === 0 && restored.hidden === 0 && restored.scrollY === 0,
        JSON.stringify(restored),
      );

      await browser.close();
    }
  }

  /* B. 各类边界页面（默认 DPR / zoom） */
  const browser = await launch();
  const worker = await getWorker(browser);

  const cases = [
    { name: "普通短页面", url: "test/short-page.html", minH: 300 },
    { name: "超长页面", url: "test/long-page.html", minH: 5000 },
    { name: "超宽页面", url: "test/app-shell-wide.html", minW: 1500 },
    { name: "内部滚动页面", url: "test/inner-scroll.html", minH: 3000 },
    { name: "左右独立滚动", url: "test/two-pane.html", minH: 1500 },
    { name: "虚拟列表", url: "test/virtual-list.html", expectIncomplete: false },
    { name: "固定导航栏", url: "test/long-page.html?fixed=1", minH: 5000 },
    { name: "图片懒加载", url: "test/lazy-images.html", minH: 1000 },
    { name: "6000+ DOM", url: "test/bench.html?rows=300&w=1200", minH: 20000 },
    { name: "超出单块限制", url: "test/tall-page.html?h=40000", minH: 20000 },
  ];

  for (const c of cases) {
    const page = await browser.newPage();
    await page.setViewport({ width: 1200, height: 800, deviceScaleFactor: 1 });
    let ok = true;
    try {
      await page.goto(`http://localhost:${PORT}/${c.url}`, { waitUntil: "load", timeout: 30000 });
    } catch (e) {
      ok = false;
    }
    await page.bringToFront();
    await sleep(400);

    const tabId = ok
      ? await worker.evaluate(async (needle) => {
          const tabs = await chrome.tabs.query({});
          const t = tabs.find((x) => x.url && x.url.includes(needle));
          return t ? t.id : null;
        }, c.url.split("?")[0].split("/").pop())
      : null;

    if (!tabId) {
      record("边界页面", c.name, false, "页面未就绪");
      await page.close();
      continue;
    }

    let shot = null;
    let error = "";
    try {
      shot = await capture(worker, tabId, { hideFixed: true });
    } catch (e) {
      error = String(e.message || e);
    }

    if (!shot) {
      record("边界页面", c.name, false, error.slice(0, 120));
      await page.close();
      continue;
    }

    const heightOk = c.minH ? shot.h >= c.minH : true;
    const widthOk = c.minW ? shot.w >= c.minW : true;
    const noGaps = (shot.composition && shot.composition.gaps.length) === 0;
    record(
      "边界页面",
      c.name,
      heightOk && widthOk && noGaps,
      `${shot.w}×${shot.h} · 引擎=${shot.engine.slice(0, 18)} · 帧=${shot.frames} · 缺口=${shot.composition ? shot.composition.gaps.length : "?"}` +
        (shot.incomplete ? ` · 不完整(${shot.incomplete.reason.slice(0, 20)})` : ""),
    );

    const restored = await page.evaluate(() => ({
      styles: document.querySelectorAll("[data-fps-style]").length,
      pills: document.querySelectorAll("[data-fps-pill]").length,
      scrollY,
    }));
    record(
      "边界页面",
      `${c.name} 页面已还原`,
      restored.styles === 0 && restored.pills === 0 && restored.scrollY === 0,
      JSON.stringify(restored),
    );
    await page.close();
  }

  /* C. 单块 vs 多块尺寸一致（同一页面，两种高度） */
  const pageA = await browser.newPage();
  await pageA.setViewport({ width: 1200, height: 800 });
  await pageA.goto(`http://localhost:${PORT}/test/bench.html?rows=8&w=1200`, { waitUntil: "load" });
  await pageA.bringToFront();
  await sleep(300);
  const tabA = await worker.evaluate(async () => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url && t.url.includes("bench.html")).id;
  });
  const single = await capture(worker, tabA, { hideFixed: true });
  record("一致性", "短基准页单块输出宽度=页面宽", single.w === 1200, `${single.w}×${single.h} · ${single.frames} 帧`);

  await pageA.goto(`http://localhost:${PORT}/test/bench.html?rows=40&w=1200`, { waitUntil: "load" });
  await sleep(300);
  const multi = await capture(worker, tabA, { hideFixed: true });
  record("一致性", "长基准页多块输出宽度=页面宽", multi.w === 1200, `${multi.w}×${multi.h} · ${multi.frames} 帧`);
  record("一致性", "单块与多块宽度一致", single.w === multi.w, `${single.w} vs ${multi.w}`);
  await pageA.close();
  await browser.close();

  await new Promise((r) => server.close(r));

  /* 汇总 */
  const failed = results.filter((r) => !r.ok);
  console.log(`\n共 ${results.length} 条断言，失败 ${failed.length}`);
  if (failed.length) {
    console.log("失败项：");
    for (const f of failed) console.log(`  - [${f.group}] ${f.name} :: ${f.detail}`);
  }
  fs.writeFileSync(
    "/tmp/qr-test/acceptance-result.json",
    JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 2),
  );
  console.log(`\n${failed.length ? "FAILED" : "ALL PASS"}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error("HARNESS ERROR:", e);
  process.exit(1);
});
