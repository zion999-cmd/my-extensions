/**
 * PoC C：SVG 图形边界识别 + 完整图形导出
 *
 * 为什么：图表页（GitDiagram / mermaid / d3 静态 SVG）的「整页截图」有两个问题：
 *   1. SVG 可能被容器裁剪（只显示视口内那部分），截图拿不到图外内容；
 *   2. 图会随窗口宽度缩放，截图得到的是一份裁决过的栅格。
 * 正确做法是直接导出 SVG 本体（矢量、完整、可缩放）。
 *
 * 用法：node poc-c-svg/poc.js <url>
 * 输出：evidence/poc-c/<slug>/{graph.svg, graph.png, record.json}
 */
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const puppeteer = require("puppeteer-core");

const CHROME =
  process.env.CHROME_PATH ||
  `${process.env.HOME}/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing`;
const OUT_ROOT = path.resolve(__dirname, "..", "evidence", "poc-c");
const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex").slice(0, 16);
const slug = (u) => u.replace(/^https?:\/\//, "").replace(/[^a-z0-9]+/gi, "-").slice(0, 60);

/** 页面内执行：找出图并导出为独立 SVG 字符串 */
function extractSvg(options) {
  const minArea = (options && options.minArea) || 40000;

  /* 1. 选择候选：面积最大、带 viewBox、子节点最多的 <svg> */
  const candidates = [...document.querySelectorAll("svg")].map((svg) => {
    const r = svg.getBoundingClientRect();
    return { svg, area: r.width * r.height, viewBox: svg.getAttribute("viewBox"), children: svg.querySelectorAll("*").length };
  }).filter((c) => c.area >= minArea && c.children > 5);
  if (!candidates.length) return { ok: false, reason: "no-svg" };
  candidates.sort((a, b) => b.area * Math.log(b.children + 1) - a.area * Math.log(a.children + 1));
  const target = candidates[0].svg;

  /* 2. 内容边界：getBBox 给出未裁剪的几何范围（含视口外的部分） */
  let bbox;
  try {
    bbox = target.getBBox();
  } catch {
    bbox = null;
  }
  const rect = target.getBoundingClientRect();

  /* 3. 克隆并把「计算样式」内联（独立文件需要，否则依赖页面 CSS） */
  const clone = target.cloneNode(true);
  const src = [target, ...target.querySelectorAll("*")];
  const dst = [clone, ...clone.querySelectorAll("*")];
  const PROPS = [
    "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity",
    "stroke-dasharray", "stroke-linecap", "stroke-linejoin", "opacity", "visibility",
    "display", "font-family", "font-size", "font-weight", "font-style",
    "text-anchor", "dominant-baseline", "letter-spacing", "shape-rendering",
  ];
  for (let i = 0; i < src.length; i++) {
    const cs = getComputedStyle(src[i]);
    const style = PROPS.map((p) => `${p}:${cs.getPropertyValue(p)}`).join(";");
    dst[i].setAttribute("style", style);
  }

  /* 4. 用内容 bbox 设定 viewBox / 宽高（去掉页面容器的裁剪） */
  const pad = 8;
  const vbX = bbox ? bbox.x - pad : 0;
  const vbY = bbox ? bbox.y - pad : 0;
  const vbW = bbox ? bbox.width + pad * 2 : rect.width;
  const vbH = bbox ? bbox.height + pad * 2 : rect.height;
  clone.setAttribute("viewBox", `${vbX} ${vbY} ${vbW} ${vbH}`);
  clone.setAttribute("width", String(Math.ceil(vbW)));
  clone.setAttribute("height", String(Math.ceil(vbH)));
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.removeAttribute("class");

  const svgText = '<?xml version="1.0" encoding="UTF-8"?>\n' + new XMLSerializer().serializeToString(clone);

  return {
    ok: true,
    svgText,
    originalViewBox: target.getAttribute("viewBox"),
    originalRect: { width: Math.round(rect.width), height: Math.round(rect.height) },
    contentBBox: bbox ? { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height } : null,
    exportedViewBox: { x: vbX, y: vbY, width: vbW, height: vbH },
    elements: target.querySelectorAll("*").length,
    candidateCount: candidates.length,
  };
}

async function main() {
  const url = process.argv[2];
  if (!url) {
    console.error("用法: node poc-c-svg/poc.js <url>");
    process.exit(2);
  }
  const outDir = path.join(OUT_ROOT, slug(url));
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

  // 等图形渲染 + 高度稳定（mermaid 等是异步的）
  /* 图形是渐进渲染的：SVG 节点会先以骨架出现，再逐步填充。
   * 判据必须同时看「文档高度稳定」和「大 SVG 已有足够多子节点」。 */
  const deadline = Date.now() + 30000;
  let lastH = -1;
  let lastChildren = -1;
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    const info = await page.evaluate(() => {
      const svgs = [...document.querySelectorAll("svg")];
      const scored = svgs
        .map((s) => {
          const r = s.getBoundingClientRect();
          return { area: r.width * r.height, children: s.querySelectorAll("*").length };
        })
        .sort((a, b) => b.area - a.area);
      return {
        h: Math.max(document.documentElement.scrollHeight, document.body.scrollHeight),
        maxArea: scored[0] ? scored[0].area : 0,
        maxChildren: scored[0] ? scored[0].children : 0,
      };
    });
    if (info.h !== lastH || info.maxChildren !== lastChildren) {
      lastH = info.h;
      lastChildren = info.maxChildren;
      stableSince = Date.now();
    }
    const rich = info.maxArea > 40000 && info.maxChildren >= 50;
    if (rich && Date.now() - stableSince > 1200) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  const result = await page.evaluate(extractSvg, { minArea: 40000 });
  if (!result.ok) {
    console.log(JSON.stringify({ ok: false, reason: result.reason }, null, 1));
    await browser.close();
    process.exit(1);
  }

  fs.writeFileSync(path.join(outDir, "graph.svg"), result.svgText);

  // 栅格化（2x），用于和截图对比
  const png = await page.evaluate(async (svgText, w, h) => {
    const img = new Image();
    const url = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgText);
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(w * 2);
    canvas.height = Math.ceil(h * 2);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/png");
  }, result.svgText, result.exportedViewBox.width, result.exportedViewBox.height);

  const buf = Buffer.from(png.split(",")[1], "base64");
  fs.writeFileSync(path.join(outDir, "graph.png"), buf);

  const record = {
    poc: "C-svg-export",
    url,
    at: new Date().toISOString(),
    viewport: await page.evaluate(() => ({ innerWidth, innerHeight, dpr: devicePixelRatio })),
    candidates: result.candidateCount,
    elements: result.elements,
    originalViewBox: result.originalViewBox,
    originalRect: result.originalRect,
    contentBBox: result.contentBBox,
    exportedViewBox: result.exportedViewBox,
    svgBytes: Buffer.byteLength(result.svgText),
    svgSha: sha(Buffer.from(result.svgText)),
    pngBytes: buf.length,
    pngSha: sha(buf),
    pngSize: { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) },
  };
  fs.writeFileSync(path.join(outDir, "record.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record, null, 1));
  await browser.close();
}

main().catch((e) => {
  console.error("PoC C 失败:", e);
  process.exit(1);
});
