/**
 * region-engine.js — 页面区域模型采集（v3.0.1）
 *
 * 与 v3.0.0 的差别：
 *   - 采集**整页基准图**（全宽 × 初始状态），作为合成基准（静态侧栏、外框只出现一次）
 *   - 识别**所有**滚动区域（左右分栏各一个），逐个真实滚动采集，横向同时支持多趟
 *   - 采集帧期间隐藏固定元素；固定顶部/底部在合成时各补画一次
 *   - 输出画布高度 = max(区域顶部 + 该区域展开高度) + 底部静态/固定区
 *   - 不因「内容摘要相同」提前中止；只有到达滚动上限或资源上限（MAX_STEPS）才停，
 *     未覆盖完则标记 incomplete
 */

import { resolveOutputScale, LIMITS } from "./geometry.js";
import { CdpSession, runInPage } from "./cdp.js";
import { markTiming, noteDegradation, noteError } from "./diagnostics.js";
import {
  probeRegions,
  resetScrolls,
  prepareCapture,
  hideFixedElements,
  showFixedElements,
  restoreAll,
  scrollRegion,
  readRegion,
  waitStable,
  contentDigest,
  showPill,
  setPillVisible,
  warmLazyContent,
} from "./layout-probe.js";

export const engineName = "page-regions";

const MAX_STEPS_PER_REGION = 120;
const STABLE_BUDGET_MS = 180;

/**
 * @returns {{ frames, cssWidth, cssHeight, pixelScale, outScale, regions, fixed, base }}
 */
export async function captureRegions(tabId, probe, ctx) {
  const { diag, options } = ctx;

  const origin = await runInPage(tabId, resetScrolls);
  ctx.rememberScroll(origin);
  ctx.markPrepared(async () => {
    runInPage(tabId, restoreAll).catch(() => {});
  });

  await runInPage(tabId, prepareCapture, [{ hideFixed: false }]); // 基准图要保留固定元素

  if (options.lazyPrep !== false) {
    await runInPage(tabId, showPill, ["加载页面内容…"]);
    await runInPage(tabId, warmLazyContent, [8000], 30000).catch(() => {});
    await runInPage(tabId, resetScrolls); // 预热滚动了文档，回到初始位置
  }

  const cdp = new CdpSession(tabId);
  await cdp.attach();
  try {
    const metrics = await cdp.layoutMetrics();
    const layout = metrics.cssLayoutViewport || metrics.layoutViewport;
    const viewportW = Math.ceil(layout.clientWidth);
    const viewportH = Math.ceil(layout.clientHeight);

    const page = await runInPage(tabId, readPageBox);
    const pageCssW = Math.max(1, page.width);
    const pageCssH = Math.max(1, page.height);

    /* ── 1. 基准图：整页宽 × 初始可见高度（含固定元素与静态侧栏） ──
     * 注意 clip.scale：它决定 Chrome 出图的像素密度。
     *   scale=1 → 位图宽 = CSS 宽（Retina 上等于丢掉一半像素 → 糊）
     *   scale=dpr → 位图宽 = CSS 宽 × dpr（原生密度）
     * devicePixelRatio 已包含页面缩放，**不再乘 browserZoom**。 */
    const captureScale = Math.max(1, probe.dpr || 1);
    await runInPage(tabId, showPill, ["采集页面基准…"]);
    await runInPage(tabId, setPillVisible, [false]);
    const baseCssH = Math.min(pageCssH, viewportH);
    const baseShot = await cdp.captureBlock({
      x: 0,
      y: 0,
      width: pageCssW,
      height: baseCssH,
      scale: captureScale,
      // 基准图必须是「用户看到的这一屏」：不越界、不改布局视口
      beyondViewport: false,
    });
    await runInPage(tabId, setPillVisible, [true]);

    // 实测原生像素比（Retina 上通常为 2）；后续几何一律用实测值。
    const nativeScale = baseShot.bitmapWidth / pageCssW;
    if (diag) {
      diag.coordinateSystem = {
        note: "clip.scale=1；输出像素密度 = 实测原生位图比例（不降采样）",
        pageCssW,
        pageCssH,
        viewportW,
        viewportH,
        dpr: probe.dpr,
        nativeScale,
        measuredFrom: { bitmap: [baseShot.bitmapWidth, baseShot.bitmapHeight], css: [pageCssW, baseCssH] },
      };
      diag.structure = {
        regions: probe.regions.map((r) => ({
          rect: r.rect,
          clientHeight: r.clientHeight,
          scrollHeight: r.scrollHeight,
          scrollWidth: r.scrollWidth,
          userScrollable: r.userScrollable,
        })),
        fixed: probe.fixed,
      };
    }

    /* ── 2. 逐个滚动区域采集（采集帧期间隐藏固定元素） ── */
    await runInPage(tabId, hideFixedElements);

    const regionFrames = [];
    const regionReports = [];
    let incomplete = null;

    for (let index = 0; index < Math.max(1, probe.regions.length); index++) {
      const hasRegion = probe.regions.length > 0;
      const regionInfo = hasRegion ? probe.regions[index] : null;

      const state0 = await runInPage(tabId, readRegion, [index]);
      const regionRect = state0.rect;

      // 可见裁剪矩形：区域矩形 ∩ 视口（CSS 坐标，页面坐标系）
      const clip = intersectRect(
        { left: regionRect.left, top: regionRect.top, right: regionRect.right, bottom: regionRect.bottom },
        { left: 0, top: 0, right: viewportW, bottom: viewportH },
      );
      if (!clip) {
        regionReports.push({ index, skipped: "区域不在视口内" });
        continue;
      }

      const contentHeight = state0.scrollHeight;
      const stepY = clip.height;
      const needHorizontal = state0.scrollWidth > clip.width + 4;
      const xTargets = needHorizontal
        ? Array.from(
            { length: Math.ceil(state0.scrollWidth / Math.max(1, clip.width)) },
            (_, i) => i * clip.width,
          )
        : [0];

      let covered = 0;
      let steps = 0;
      let lastDigest = null;
      let lastDigestAtY = null;
      let regionIncomplete = null;

      for (const xTarget of xTargets) {
        if (needHorizontal) {
          await runInPage(tabId, scrollRegion, [{ index, left: xTarget, top: 0 }]);
          await runInPage(tabId, waitStable, [STABLE_BUDGET_MS]);
        }
        covered = 0;
        let target = 0;

        while (steps < MAX_STEPS_PER_REGION) {
          steps += 1;
          await runInPage(tabId, showPill, [
            `采集区域 ${index + 1}/${Math.max(1, probe.regions.length)} · ` +
              `${Math.min(steps, Math.ceil(contentHeight / Math.max(1, stepY)))}/${Math.ceil(contentHeight / Math.max(1, stepY))}` +
              `${needHorizontal ? `（第 ${xTargets.indexOf(xTarget) + 1}/${xTargets.length} 列）` : ""} · 请勿切换标签页…`,
          ]);

          const moved = await runInPage(tabId, scrollRegion, [{ index, top: target }]);
          await runInPage(tabId, waitStable, [STABLE_BUDGET_MS]);
          const state = await runInPage(tabId, readRegion, [index]);
          const digest = await runInPage(tabId, contentDigest, [index]);
          const actualY = state.scrollTop;

          // 缺口：实际位置比已覆盖位置更靠后 → 回退补截
          if (actualY > covered + 1 && steps < MAX_STEPS_PER_REGION - 1) {
            if (diag) {
              diag.degradation.push({ reason: "滚动位置跳变，补截缺口", detail: { covered, actualY } });
            }
            target = covered;
            continue;
          }

          /* 内容摘要相同：可能是真的重复内容，也可能是「滚动没生效」。
           * 判定方式：摘要相同 **且** 滚动位置确实推进了 → 记为重复内容（允许）；
           * 摘要相同 **且** 滚动位置几乎没动 → 说明该区域没被真正滚动，必须中止。 */
          if (lastDigest && lastDigest.signature === digest.signature) {
            const advanced = Math.abs(actualY - (lastDigestAtY == null ? -1e9 : lastDigestAtY)) > 4;
            if (!advanced) {
              if (diag) {
                diag.degradation.push({
                  reason: "区域未能推进（同一画面重复出现），中止该区域采集",
                  detail: { actualY, lastY: lastDigestAtY },
                });
              }
              regionIncomplete = regionIncomplete || {
                reason: "该滚动区域无法继续推进（同一画面重复出现）",
                regionIndex: index,
                atCssY: actualY,
                covered,
                contentHeight,
              };
              break;
            }
            if (diag) {
              diag.degradation.push({ reason: "内容与上一屏相同但滚动已推进（判定为真实重复内容）", detail: { actualY } });
            }
          }
          lastDigest = digest;
          lastDigestAtY = actualY;

          /* 采集模式全程一致：不越界（beyondViewport:false）。
           * 越界会让 Chrome 临时改布局视口，帧间内容可能位移（历史缺陷 4/5）。
           * 区域比视口高时，末段差的一条由「滚动到 maxTop 后多滚一次」
           * 无法解决，明确记为 incomplete，而不是切换渲染模式。 */
          const captureHeight = clip.height;
          const tailGap = contentHeight - (actualY + captureHeight);

          await runInPage(tabId, setPillVisible, [false]);
          const shot = await cdp.captureBlock({
            x: clip.x,
            y: clip.y,
            width: clip.width,
            height: captureHeight,
            scale: captureScale, // 原生像素密度
            beyondViewport: false,
          });
          await runInPage(tabId, setPillVisible, [true]);
          if (tailGap > 1 && diag && !diag.degradation.some((d) => d.reason === "区域底部超出视口，末段未能采集")) {
            diag.degradation.push({
              reason: "区域底部超出视口，末段未能采集",
              detail: { actualY, captureHeight, contentHeight, tailGap },
            });
          }
          void tailGap;

          regionFrames.push({
            regionId: `r${index}`,
            layer: 1,
            // 区域内容坐标 → 画布坐标（相对页面）
            cssX: state.rect.left + (state.scrollLeft || 0),
            cssY: state.rect.top + actualY,
            cssWidth: clip.width,
            cssHeight: captureHeight,
            bitmapWidth: shot.bitmapWidth,
            bitmapHeight: shot.bitmapHeight,
            dataUrl: shot.dataUrl,
            pixelScale: shot.bitmapWidth / clip.width,
          });

          if (diag) {
            diag.frames.push({
              kind: "region-frame",
              regionIndex: index,
              plannedScrollTop: target,
              actualScrollTop: actualY,
              actualScrollLeft: state.scrollLeft || 0,
              clip: shot.clip,
              bitmap: { w: shot.bitmapWidth, h: shot.bitmapHeight },
              digestCount: digest.count,
              ms: shot.ms,
            });
          }

          covered = Math.max(covered, actualY + captureHeight);
          if (actualY >= state.maxTop - 0.5 || covered >= contentHeight - 0.5) break;
          target = Math.min(state.maxTop, covered);
        }

        if (!regionIncomplete && covered < contentHeight - 1) {
          regionIncomplete = {
            reason:
              steps >= MAX_STEPS_PER_REGION
                ? "达到单区域采集上限（资源保护），未覆盖全部内容"
                : "滚动到上限仍未覆盖全部内容",
            regionIndex: index,
            covered,
            contentHeight,
          };
        }
      }

      regionReports.push({
        index,
        rect: regionRect,
        contentHeight,
        covered,
        steps,
        horizontalPasses: xTargets.length,
        incomplete: regionIncomplete,
      });
      if (regionIncomplete && !incomplete) incomplete = regionIncomplete;
    }

    /* ── 3. 固定元素：恢复显示后补拍它们所在的条带（各一次） ── */
    await runInPage(tabId, showFixedElements);
    const overlays = [];
    const fixedList = probe.fixed || [];
    const header = fixedList
      .filter((f) => f.rect.top < viewportH * 0.5)
      .sort((a, b) => a.rect.top - b.rect.top)[0];
    const footer = fixedList
      .filter((f) => f.rect.top >= viewportH * 0.5)
      .sort((a, b) => b.rect.top - a.rect.top)[0];

    if (diag) diag.fixedPlan = { header: header || null, footer: footer || null, total: fixedList.length };

    const regionBottom = regionReports
      .filter((r) => r.rect)
      .reduce((m, r) => Math.max(m, r.rect.top + (r.covered || 0)), 0);
    const regionTop = regionReports
      .filter((r) => r.rect)
      .reduce((m, r) => Math.min(m, r.rect.top), Number.POSITIVE_INFINITY);
    const staticTop = Number.isFinite(regionTop) ? regionTop : 0;

    const footerH = footer ? Math.round(footer.rect.height) : 0;
    const cssHeight = Math.max(
      baseCssH,
      staticTop + (regionBottom - staticTop) + Math.max(0, pageCssH - (regionBottom || 0)) + footerH,
      regionBottom + footerH,
    );

    /* ── 4. 组装合成帧 ── */
    const frames = [
      // 基准图：整页宽 × 初始高度（含固定元素、静态侧栏）
      {
        regionId: "base",
        layer: 0,
        cssX: 0,
        cssY: 0,
        cssWidth: pageCssW,
        cssHeight: baseCssH,
        bitmapWidth: baseShot.bitmapWidth,
        bitmapHeight: baseShot.bitmapHeight,
        dataUrl: baseShot.dataUrl,
        pixelScale: nativeScale,
      },
      ...regionFrames,
    ];

    // 固定顶部：从基准图里补画到顶部（区域帧可能盖住它）
    if (header) {
      frames.push({
        regionId: "fixed-header",
        layer: 2,
        cssX: header.rect.left,
        cssY: Math.max(0, header.rect.top),
        cssWidth: header.rect.width,
        cssHeight: header.rect.height,
        bitmapWidth: baseShot.bitmapWidth,
        bitmapHeight: baseShot.bitmapHeight,
        dataUrl: baseShot.dataUrl,
        pixelScale: nativeScale,
        extractCss: { x: header.rect.left, y: Math.max(0, header.rect.top), width: header.rect.width, height: header.rect.height },
      });
    }

    // 固定底部：补画到画布底部（只一次）
    if (footer) {
      const destTop = cssHeight - footerH;
      frames.push({
        regionId: "fixed-footer",
        layer: 2,
        cssX: footer.rect.left,
        cssY: destTop,
        cssWidth: footer.rect.width,
        cssHeight: footer.rect.height,
        bitmapWidth: baseShot.bitmapWidth,
        bitmapHeight: baseShot.bitmapHeight,
        dataUrl: baseShot.dataUrl,
        pixelScale: nativeScale,
        extractCss: {
          x: footer.rect.left,
          y: Math.min(baseCssH - footerH, Math.max(0, footer.rect.top)),
          width: footer.rect.width,
          height: footer.rect.height,
        },
      });
    }

    const { outScale, downsampled, boundedBy } = resolveOutputScale({
      cssWidth: Math.max(pageCssW, regionReports.reduce((m, r) => Math.max(m, r.rect ? r.rect.right : 0), 0)),
      cssHeight,
      nativePixelScale: nativeScale,
      limits: LIMITS,
    });
    if (downsampled) {
      noteDegradation(diag, `容量降级：${boundedBy}，倍率 ${nativeScale} → ${outScale}`, {
        cssWidth: pageCssW,
        cssHeight,
      });
    }

    if (diag) {
      markTiming(diag, "captureRegions", Date.now() - (ctx.startedAt || Date.now()));
      diag.coordinateSystem.outputScale = outScale;
      diag.coordinateSystem.downsampled = downsampled;
      diag.regions = regionReports;
    }

    return {
      frames,
      cssWidth: Math.max(pageCssW, ...regionReports.map((r) => (r.rect ? r.rect.right : 0))),
      cssHeight,
      pixelScale: nativeScale,
      outScale,
      coverage: null,
      incomplete,
      regions: regionReports,
      fixed: { header, footer },
      base: { bitmapWidth: baseShot.bitmapWidth, bitmapHeight: baseShot.bitmapHeight, cssWidth: pageCssW, cssHeight: baseCssH },
    };
  } catch (error) {
    noteError(diag, error);
    throw error;
  } finally {
    await cdp.detach();
    await runInPage(tabId, restoreAll).catch(() => {});
  }
}

/* ─────────────────── 注入 + 小工具 ─────────────────── */

/** 页面整体尺寸（CSS px）：宽度取 文档 scrollWidth / DOM 内容右沿 的最大值 */
export function readPageBox() {
  const de = document.documentElement;
  const body = document.body || {};
  let maxRight = Math.max(de.scrollWidth, body.scrollWidth || 0, window.innerWidth);
  let scanned = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (scanned++ > 6000) break;
    const isLeaf = el.childElementCount === 0 && (el.textContent || "").trim().length > 0;
    const isMedia = ["IMG", "VIDEO", "CANVAS", "SVG", "PICTURE"].includes(el.tagName);
    if (!isLeaf && !isMedia) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    maxRight = Math.max(maxRight, r.right + window.scrollX);
  }
  return {
    width: Math.ceil(maxRight),
    height: Math.ceil(Math.max(de.scrollHeight, body.scrollHeight || 0, window.innerHeight)),
  };
}

export function intersectRect(rect, viewport) {
  const left = Math.max(rect.left, viewport.left);
  const top = Math.max(rect.top, viewport.top);
  const right = Math.min(rect.right, viewport.right);
  const bottom = Math.min(rect.bottom, viewport.bottom);
  if (right - left < 8 || bottom - top < 8) return null;
  return { x: Math.floor(left), y: Math.floor(top), width: Math.ceil(right - left), height: Math.ceil(bottom - top) };
}

/* 兼容导出：控制器按引擎名选择 */
export const engineLabel = "page-regions";
export { probeRegions };
