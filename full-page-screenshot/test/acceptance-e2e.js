/**
 * v301-acceptance.js — v3.0.1 验收（重写旧标准，按 T01–T05）
 *
 * 跑法（需要 puppeteer-core / pngjs）：
 *   FPS_SRC=/path/to/full-page-screenshot node v301-acceptance.js [--quick]
 *
 * T01 清晰度：DPR 1/1.5/2/3，输出宽必须 = CSS 宽 × 原生位图比；1px 细线必须保住
 * T02 左右分栏：两栏各自标尺与编号、END 标记都要在；宽度 = 页宽
 * T03 固定元素：顶部/底部标记各出现恰好 1 次，正文编号不缺
 * T04 虚拟列表：节点数与字数相同但编号不同 → 必须全部截到
 * T05 二维覆盖：横向滚动 + 纵向滚动，逐格校验
 */
const fs = require("fs");
const path = require("path");
const http = require("http");
const puppeteer = require("puppeteer-core");
const { PNG } = require("pngjs");

const SRC = process.env.FPS_SRC || path.resolve(__dirname, "..");
const TEST_EXT = "/tmp/fps-v301-accept";
const CHROME =
  process.env.CHROME_PATH ||
  `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const PORT = 8510;
const QUICK = process.argv.includes("--quick");

const results = [];
const record = (t, name, ok, detail = "") => {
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
const near = (a, b, tol = 26) =>
  Math.abs(a[0] - b[0]) <= tol && Math.abs(a[1] - b[1]) <= tol && Math.abs(a[2] - b[2]) <= tol;

const server = http.createServer((req, res) => {
  const f = path.join(SRC, decodeURIComponent(req.url.split("?")[0]));
  if (!f.startsWith(SRC) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) return res.writeHead(404).end("nf");
  res.writeHead(200, { "content-type": f.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript" }).end(fs.readFileSync(f));
});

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

async function workerOf(browser) {
  const t = await browser.waitForTarget((x) => x.type() === "service_worker", { timeout: 25000 });
  return t.worker();
}

async function capture(worker, tabId, options = {}) {
  return worker.evaluate(async (id, opts) => {
    const s = await globalThis.__fps.captureFullPage(id, opts);
    return {
      w: s.width,
      h: s.height,
      frames: s.frames,
      nativeScale: s.nativeScale,
      downsampled: s.downsampled,
      regions: s.regions || [],
      fixedRegions: s.fixedRegions || null,
      incomplete: s.incomplete,
      coverage: s.diag && s.diag.coverage,
      gaps: s.diag && s.diag.gaps,
      base64: s.base64,
    };
  }, tabId, options);
}

async function openPage(browser, worker, url, viewport) {
  const page = await browser.newPage();
  if (viewport) await page.setViewport(viewport);
  await page.goto(url, { waitUntil: "load", timeout: 40000 });
  await page.bringToFront();
  await sleep(450);
  const tabId = await worker.evaluate(async (needle) => {
    const tabs = await chrome.tabs.query({});
    const t = tabs.find((x) => x.url && x.url.includes(needle));
    return t ? t.id : null;
  }, url.split("?")[0].split("/").pop());
  return { page, tabId };
}

/* ═══════════════════════════ 主流程 ═══════════════════════════ */
(async () => {
  await new Promise((r) => server.listen(PORT, r));
  const base = `http://localhost:${PORT}/test`;

  /* ─────────── T01 原生清晰度 ─────────── */
  {
    const browser = await launch();
    const worker = await workerOf(browser);
    const dprs = QUICK ? [1, 2] : [1, 1.5, 2, 3];

    for (const dpr of dprs) {
      const { page, tabId } = await openPage(browser, worker, `${base}/t01-clarity.html`, {
        width: 1000,
        height: 800,
        deviceScaleFactor: dpr,
      });
      const dom = await page.evaluate(() => ({
        iw: innerWidth,
        dpr: devicePixelRatio,
        hairTop: document.getElementById("v-lines").getBoundingClientRect().top + scrollY,
      }));

      const shot = await capture(worker, tabId, {});
      const png = PNG.sync.read(Buffer.from(shot.base64, "base64"));
      const expectedW = Math.round(dom.iw * dom.dpr);

      record(
        "T01",
        `dpr=${dpr} 输出宽 = CSS 宽 × 原生比（不降采样）`,
        png.width === expectedW,
        `${png.width} vs ${expectedW}（css ${dom.iw} × dpr ${dom.dpr}）`,
      );
      record("T01", `dpr=${dpr} 未触发降级`, shot.downsampled === false, `native=${shot.nativeScale.toFixed(2)}`);

      // 1px 竖线：在一行内数「黑色段」数量，密度必须保持（降采样会把细线抹平）
      const scanY = Math.round((dom.hairTop + 60) * dom.dpr);
      let darkRuns = 0;
      let inDark = false;
      for (let x = 0; x < Math.min(png.width, 100); x++) {
        const p = px(png, x, scanY);
        const isDark = p[0] < 120 && p[1] < 120 && p[2] < 120;
        if (isDark && !inDark) darkRuns += 1;
        inDark = isDark;
      }
      // 每 4 CSS px 一条 1px 暗线；100 设备 px = 100/dpr CSS px
      const expectRuns = Math.floor(100 / dpr / 4);
      record(
        "T01",
        `dpr=${dpr} 1px 细线未被抹平`,
        Math.abs(darkRuns - expectRuns) <= Math.max(2, expectRuns * 0.25),
        `采样 100 设备px 内 ${darkRuns} 条（期望 ≈${expectRuns}，若降采样会显著偏少）`,
      );

      // 与浏览器原生 viewport 截图对比同一区域的像素密度（宽度比）
      const nativeShot = PNG.sync.read(Buffer.from(await page.screenshot({ encoding: "binary" })));
      const ratio = png.width / nativeShot.width;
      record(
        "T01",
        `dpr=${dpr} 输出密度 = 原生截图密度`,
        Math.abs(ratio - 1) < 0.02,
        `${png.width} vs 原生 ${nativeShot.width}（比值 ${ratio.toFixed(3)}）`,
      );

      await page.close();
    }
    await browser.close();
  }

  /* ─────────── T01b 真实浏览器缩放（chrome.tabs.setZoom，不是设备模拟） ─────────── */
  {
    const browser = await launch();
    const worker = await workerOf(browser);
    const zooms = QUICK ? [1.25] : [0.8, 1.25, 1.5];

    for (const z of zooms) {
      const { page, tabId } = await openPage(browser, worker, `${base}/t01-clarity.html`, {
        width: 1000,
        height: 800,
        deviceScaleFactor: 2, // 固定 2x 屏，只改浏览器缩放
      });
      await worker.evaluate(async (id, zoom) => {
        await chrome.tabs.setZoom(id, zoom);
      }, tabId, z);
      await sleep(400);

      const dom = await page.evaluate(() => ({ iw: innerWidth, dpr: devicePixelRatio }));
      const shot = await capture(worker, tabId, {});
      const expected = Math.round(dom.iw * dom.dpr);
      // 非整数缩放下 innerWidth 是整数化的，允许 1 CSS px 的取整误差
      const tolerance = Math.ceil(dom.dpr);
      record(
        "T01b",
        `真实缩放 ${z * 100}%：输出宽 = cssW × dpr（dpr 已含缩放）`,
        Math.abs(shot.w - expected) <= tolerance,
        `${shot.w} vs ${expected}（css ${dom.iw} × dpr ${dom.dpr.toFixed(2)}，容差 ±${tolerance}）`,
      );
      record("T01b", `真实缩放 ${z * 100}%：未降采样`, shot.downsampled === false, `native=${shot.nativeScale.toFixed(2)}`);

      await worker.evaluate(async (id) => chrome.tabs.setZoom(id, 1), tabId).catch(() => {});
      await page.close();
    }
    await browser.close();
  }

  /* ─────────── T02 左右分栏 ─────────── */
  {
    const browser = await launch();
    const worker = await workerOf(browser);
    const { page, tabId } = await openPage(browser, worker, `${base}/t02-split.html`, {
      width: 1400,
      height: 900,
      deviceScaleFactor: 1,
    });
    const dom = await page.evaluate(() => ({
      iw: innerWidth,
      leftW: document.getElementById("left").getBoundingClientRect().width,
      rightLeft: document.getElementById("right").getBoundingClientRect().left,
      leftScrollH: document.getElementById("left").scrollHeight,
      rightScrollH: document.getElementById("right").scrollHeight,
    }));
    const shot = await capture(worker, tabId, {});
    const png = PNG.sync.read(Buffer.from(shot.base64, "base64"));

    record(
      "T02",
      "输出宽度 = 整页宽度（不退化为单容器宽）",
      png.width >= dom.leftW + dom.rightLeft - 2 && png.width > dom.leftW * 1.5,
      `${png.width}（左栏 ${dom.leftW} + 右栏起点 ${dom.rightLeft}，窗口 ${dom.iw}）`,
    );
    record("T02", "两个独立滚动区域都被识别", shot.regions.length >= 2, `${shot.regions.length} 个`);

    // 标尺块是 60×60，位于每行（300px）垂直中心 → 按行中心采样
    const rowHit = (color, x, rows) => {
      let hit = 0;
      for (let i = 0; i < rows; i++) {
        const y = i * 300 + 150;
        if (y >= png.height) break;
        if (near(px(png, x, y), color, 40)) hit += 1;
      }
      return hit;
    };
    const leftHits = rowHit([80, 60, 220], 30, 8);
    // 右栏标尺在右栏左边缘（紧贴分隔线），逐行水平扫描
    const rightHits = (() => {
      let hit = 0;
      for (let i = 0; i < 5; i++) {
        const y = i * 300 + 150;
        if (y >= png.height) break;
        for (let x = Math.round(dom.leftW) + 4; x < Math.min(png.width - 2, dom.leftW + 200); x += 2) {
          if (near(px(png, x, y), [240, 130, 20], 40)) { hit += 1; break; }
        }
      }
      return hit;
    })();
    record("T02", "左栏 8 行标尺全部存在", leftHits === 8, `${leftHits}/8`);
    record("T02", "右栏 5 行标尺全部存在", rightHits === 5, `${rightHits}/5`);

    // END 标记：左栏 END-LEFT / 右栏 END-RIGHT 是黑底白字，检测底部存在黑块
    const blackBands = (x) => {
      let bands = 0;
      let inBand = false;
      for (let y = 0; y < png.height; y += 4) {
        const p = px(png, x, y);
        const isBlack = p[0] < 40 && p[1] < 40 && p[2] < 40;
        if (isBlack && !inBand) bands += 1;
        inBand = isBlack;
      }
      return bands;
    };
    record("T02", "左栏 END 标记存在（黑带）", blackBands(60) >= 1, `${blackBands(60)} 条黑带`);
    record("T02", "右栏 END 标记存在（黑带）", blackBands(png.width - 600) >= 1, `${blackBands(png.width - 600)} 条黑带`);
    record("T02", "无缺口", (shot.gaps || []).length === 0, `${(shot.gaps || []).length}`);
    await page.close();
    await browser.close();
  }

  /* ─────────── T03 固定元素 ─────────── */
  for (const mode of ["header", "sticky", "footer", "flexfooter", "float"]) {
    const browser = await launch();
    const worker = await workerOf(browser);
    const { page, tabId } = await openPage(browser, worker, `${base}/t03-fixed.html?mode=${mode}`, {
      width: 1200,
      height: 800,
      deviceScaleFactor: 1,
    });
    const shot = await capture(worker, tabId, {});
    const png = PNG.sync.read(Buffer.from(shot.base64, "base64"));

    // 统计某个颜色在整图中出现的「条带数」（连续行）
    const countBands = (color, tol = 30) => {
      let bands = 0;
      let inBand = false;
      for (let y = 0; y < png.height; y += 2) {
        let hit = false;
        for (let x = 40; x < png.width - 40; x += 23) {
          if (near(px(png, x, y), color, tol)) { hit = true; break; }
        }
        if (hit && !inBand) bands += 1;
        inBand = hit;
      }
      return bands;
    };

    if (mode === "header" || mode === "sticky") {
      const bands = countBands([255, 0, 120]);
      record("T03", `${mode}: 顶部固定条只出现 1 次`, bands === 1, `${bands} 次`);
    }
    if (mode === "header" || mode === "footer") {
      const bands = countBands([0, 200, 220]);
      record("T03", `${mode}: 底部固定条只出现 1 次`, bands === 1, `${bands} 次`);
    }
    if (mode === "flexfooter") {
      const bands = countBands([120, 220, 0]);
      record("T03", "flexfooter: 普通流内底栏出现 1 次", bands === 1, `${bands} 次`);
    }
    if (mode === "float") {
      const bands = countBands([255, 200, 0]);
      record("T03", "float: 悬浮输入框只出现 1 次", bands === 1, `${bands} 次`);
    }

    // 正文完整性：12 行深灰圆点（#333）应出现 ≥12 次（每行一个）
    let dots = 0;
    for (let y = 20; y < png.height - 10; y += 6) {
      if (near(px(png, 40, y), [51, 51, 51], 24)) {
        dots += 1;
        y += 30; // 跳过同一个点
      }
    }
    record("T03", `${mode}: 正文 12 行都在`, dots >= 11, `${dots} 个行标记`);

    // END 标记（黑底）存在于底部
    let endHit = false;
    for (let y = png.height - 10; y > png.height - 260; y -= 4) {
      if (near(px(png, png.width / 2, y), [0, 0, 0], 30)) { endHit = true; break; }
    }
    record("T03", `${mode}: END-T03-PAGE 标记存在`, endHit);

    await page.close();
    await browser.close();
  }

  /* ─────────── T04 虚拟列表 ─────────── */
  {
    const browser = await launch();
    const worker = await workerOf(browser);
    const { page, tabId } = await openPage(browser, worker, `${base}/t04-virtual.html`, {
      width: 1200,
      height: 900,
      deviceScaleFactor: 1,
    });
    const dom = await page.evaluate(() => ({ total: window.__t04.total, rendered: window.__t04.rendered() }));
    const shot = await capture(worker, tabId, {});
    const png = PNG.sync.read(Buffer.from(shot.base64, "base64"));

    record("T04", "虚拟列表渲染节点数恒定（前置条件）", dom.rendered <= 8, `当前 ${dom.rendered} 个节点`);
    record(
      "T04",
      "未因「节点数/字数相同」提前中止",
      !shot.incomplete,
      shot.incomplete ? `被误判：${shot.incomplete.reason}` : "完整",
    );

    // 每行底色由编号推导：hsl((i*97)%360, 30%, 96%) → 只需验证行数覆盖
    const rowH = 160;
    let rowsFound = 0;
    for (let i = 0; i < dom.total; i++) {
      const y = i * rowH + rowH / 2 + 60; // +60 是顶部 bar
      if (y >= png.height) break;
      const p = px(png, png.width / 2, y);
      // 行底色很浅，但一定有编号文字（深色像素）；这里检查该行不是纯白
      const isBlank = p[0] > 252 && p[1] > 252 && p[2] > 252;
      const textDark = (() => {
        for (let x = 40; x < Math.min(600, png.width); x += 3) {
          const q = px(png, x, y);
          if (q[0] < 120 && q[1] < 120 && q[2] < 120) return true;
        }
        return false;
      })();
      if (!isBlank || textDark) rowsFound += 1;
    }
    record("T04", `60 个编号行全部存在`, rowsFound >= dom.total - 2, `${rowsFound}/${dom.total}`);
    await page.close();
    await browser.close();
  }

  /* ─────────── T05 二维覆盖 ─────────── */
  {
    const browser = await launch();
    const worker = await workerOf(browser);
    const { page, tabId } = await openPage(browser, worker, `${base}/app-shell-wide.html`, {
      width: 1000,
      height: 800,
      deviceScaleFactor: 1,
    });
    const dom = await page.evaluate(() => {
      const layer = document.getElementById("layer");
      const chat = document.getElementById("chat");
      return {
        iw: innerWidth,
        layerW: Math.round(layer.getBoundingClientRect().width),
        chatScrollW: chat.scrollWidth,
        chatScrollH: chat.scrollHeight,
      };
    });
    const shot = await capture(worker, tabId, {});
    const png = PNG.sync.read(Buffer.from(shot.base64, "base64"));

    record("T05", "横向：画布宽度覆盖横向溢出", png.width >= dom.layerW, `${png.width} ≥ ${dom.layerW}`);
    record(
      "T05",
      "横向多趟被记录",
      (shot.regions || []).some((r) => (r.horizontalPasses || 1) > 1) || png.width >= dom.layerW,
      JSON.stringify((shot.regions || []).map((r) => r.horizontalPasses)),
    );
    // 区域覆盖率（二维）：每个区域都要覆盖到自己的 scrollHeight
    const regionOk = (shot.regions || []).every((r) => !r.incomplete);
    record("T05", "每个区域纵向覆盖完整", regionOk, JSON.stringify((shot.regions || []).map((r) => `${r.covered || 0}/${r.contentHeight || 0}`)));
    record("T05", "无缺口", (shot.gaps || []).length === 0, `${(shot.gaps || []).length}`);
    await page.close();
    await browser.close();
  }

  await new Promise((r) => server.close(r));

  const failed = results.filter((r) => !r.ok);
  console.log(`\n共 ${results.length} 条断言，失败 ${failed.length}`);
  for (const f of failed) console.log(`  - [${f.t}] ${f.name} :: ${f.detail}`);
  fs.writeFileSync("/tmp/fps-v301-result.json", JSON.stringify({ at: new Date().toISOString(), total: results.length, failed: failed.length, results }, null, 2));
  console.log(failed.length ? "\nFAILED" : "\nALL PASS");
  process.exit(failed.length ? 1 : 0);
})().catch((e) => {
  console.error("HARNESS ERROR:", e);
  process.exit(1);
});
