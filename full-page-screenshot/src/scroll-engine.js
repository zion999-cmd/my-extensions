/**
 * scroll-engine.js — 内部滚动容器（SPA / app shell）的真实滚动截取
 *
 * 原则（P0-04 / §4）：
 *   - 不展开容器、不改任何祖先的 position/height/overflow
 *   - 真的滚动 + 读回实际 scrollTop + 等待渲染稳定 + 只截容器可见区域
 *   - 按「实际滚动位置」拼接，重叠区由位置自然消除，缺口会被检测并补
 *   - 虚拟列表：滚动后若可见内容指纹不变，判定该段没有真实内容，记入诊断
 */

import { resolveOutputScale, LIMITS } from "./geometry.js";
import { CdpSession, runInPage } from "./cdp.js";
import { markTiming, noteDegradation } from "./diagnostics.js";
import {
  scrollPrimary,
  readScroll,
  waitStable,
  frameFingerprint,
  showPill,
  setPillVisible,
} from "./layout-probe.js";

export const engineName = "scroll-element";

const MAX_STEPS = 200;
const STABLE_BUDGET_MS = 180; // 固定等待预算，不靠无限加时长解决渲染问题
const BLANK_RETRY = 1;

/** 只隐藏滚动条（不影响布局语义），元素策略不需要展开容器 */
const HIDE_SCROLLBAR = () => {
  if (document.querySelector("[data-fps-style='scrollbar']")) return true;
  const style = document.createElement("style");
  style.setAttribute("data-fps-style", "scrollbar");
  style.textContent =
    "html,body{scrollbar-width:none !important}" +
    "html::-webkit-scrollbar,body::-webkit-scrollbar{width:0 !important;height:0 !important}" +
    "*,*::before,*::after{animation-play-state:paused !important;transition:none !important}";
  document.documentElement.appendChild(style);
  return true;
};

const CLEANUP = () => {
  document.querySelectorAll("[data-fps-style]").forEach((n) => n.remove());
  document.querySelectorAll("[data-fps-pill]").forEach((n) => n.remove());
  return true;
};

/**
 * @returns {{ frames, cssWidth, cssHeight, pixelScale, outScale, coverage }}
 */
export async function captureScrolled(tabId, probe, ctx) {
  const { diag, options } = ctx;

  await runInPage(tabId, HIDE_SCROLLBAR);
  ctx.markPrepared(async () => {
    await runInPage(tabId, CLEANUP).catch(() => {});
  });

  const origin = await runInPage(tabId, readScroll);
  const startPositions = {
    element: origin.kind === "element" ? origin.scrollTop : undefined,
    document: origin.kind === "document" ? origin.scrollTop : undefined,
  };
  ctx.rememberScroll(startPositions);

  const cdp = new CdpSession(tabId);
  await cdp.attach();
  try {
    // 容器在页面坐标里的可见矩形（与视口求交，避免截到视口外的空白）
    const metrics = await cdp.layoutMetrics();
    const viewportW = Math.ceil((metrics.cssLayoutViewport || metrics.layoutViewport).clientWidth);
    const viewportH = Math.ceil((metrics.cssLayoutViewport || metrics.layoutViewport).clientHeight);

    const clipRect = computeClipRect(origin.rect, viewportW, viewportH);
    if (!clipRect) throw new Error("主滚动容器不在视口内，无法截取");

    const contentHeight = origin.scrollHeight;
    const { outScale, boundedBy } = resolveOutputScale({
      cssWidth: Math.max(clipRect.width, origin.rect.width),
      cssHeight: Math.max(contentHeight, origin.clientHeight),
    });
    if (boundedBy !== "none") {
      noteDegradation(diag, `画布预算限制（${boundedBy}）`, { outScale });
    }

    if (diag) {
      diag.coordinateSystem = {
        note: "滚动策略：clip 为容器在视口中的可见矩形（CSS px），位图由实际 scrollTop 定位",
        container: origin.rect,
        clipRect,
        scrollHeight: origin.scrollHeight,
        clientHeight: origin.clientHeight,
        dpr: probe.dpr,
        zoom: probe.zoom,
        outScale,
        boundedBy,
      };
    }

    const frames = [];
    let pixelScaleMeasured = null;
    const skippedRegions = [];
    const started = Date.now();

    // 纵向步进用「实际截取的可见高度」（clipRect.height），保证帧与帧严丝合缝；
    // 横向若容器内容比可见区更宽，则再开横向多趟。
    let stepY = clipRect.height;
    const needHorizontal = origin.scrollWidth > origin.rect.width + 4;
    const xTargets = needHorizontal
      ? Array.from({ length: Math.ceil(origin.scrollWidth / Math.max(1, origin.rect.width)) }, (_, i) => i * origin.rect.width)
      : [0];

    let incomplete = null;

    for (const xTarget of xTargets) {
      if (needHorizontal) {
        await runInPage(tabId, scrollPrimaryX, [xTarget]);
        await runInPage(tabId, waitStable, [STABLE_BUDGET_MS]);
      }

      let covered = 0;
      let target = 0;
      let steps = 0;
      let lastFingerprint = null;
      let identicalRun = 0;

      while (steps < MAX_STEPS) {
        steps += 1;
        // 视口/容器尺寸可能在截图过程中变化（窗口被改大小、emulation 掉线等），
        // 每帧重新测量，避免按旧尺寸取到偏小的可见区而漏掉内容。
        const view = await runInPage(tabId, viewportSize);
        const fresh = computeClipRect((await runInPage(tabId, readScroll)).rect, view.width, view.height);
        if (fresh && (fresh.width !== clipRect.width || fresh.height !== clipRect.height)) {
          if (diag) {
            diag.degradation.push({
              reason: "截图过程中容器可见尺寸变化，已按新尺寸续截",
              detail: { from: { w: clipRect.width, h: clipRect.height }, to: { w: fresh.width, h: fresh.height } },
            });
          }
          clipRect.width = fresh.width;
          clipRect.height = fresh.height;
          clipRect.x = fresh.x;
          clipRect.y = fresh.y;
        }
        await runInPage(tabId, showPill, [
          `滚动截取 ${frames.length + 1}/${Math.max(1, Math.ceil(contentHeight / stepY))}` +
            `${xTargets.length > 1 ? `（第 ${xTargets.indexOf(xTarget) + 1}/${xTargets.length} 列）` : ""} · 请勿切换标签页…`,
        ]);

        const moved = await runInPage(tabId, scrollPrimary, [target]);
        await runInPage(tabId, waitStable, [STABLE_BUDGET_MS]);

        const state = await runInPage(tabId, readScroll);
        const fingerprint = await runInPage(tabId, frameFingerprint);
        const actualY = state.scrollTop;
        stepY = clipRect.height;

        // 缺口：实际位置比已覆盖位置更靠后 → 先跳回去补一次
        if (actualY > covered + 1 && steps < MAX_STEPS - 1) {
          if (diag) diag.degradation.push({ reason: "滚动位置跳变，补截缺口", detail: { covered, actualY } });
          target = covered;
          continue;
        }

        // 虚拟列表 / 懒加载没有跟上：等一拍再判；连续多屏都没内容就中止
        const identical =
          lastFingerprint &&
          lastFingerprint.items === fingerprint.items &&
          lastFingerprint.chars === fingerprint.chars;
        if (identical && Math.abs(actualY - lastFingerprint.scrollTop) > 1) {
          identicalRun += 1;
          if (identicalRun <= BLANK_RETRY) {
            await runInPage(tabId, waitStable, [STABLE_BUDGET_MS * 2]);
            const fp2 = await runInPage(tabId, frameFingerprint);
            if (fp2.items !== fingerprint.items || fp2.chars !== fingerprint.chars) identicalRun = 0;
          }
          if (identicalRun > BLANK_RETRY) {
            skippedRegions.push({ from: actualY, to: actualY + state.clientHeight });
          }
          if (identicalRun >= 3) {
            // 连续 3 屏没有新内容：判定为「内容不再随滚动生成」，明确中止并标注
            incomplete = {
              reason: "滚动过程中内容没有继续生成（虚拟列表/无限加载未就绪）",
              atCssY: actualY,
              covered,
              contentHeight,
            };
            if (diag) diag.degradation.push({ reason: incomplete.reason, detail: incomplete });
            break;
          }
        } else {
          identicalRun = 0;
        }
        lastFingerprint = fingerprint;

        await runInPage(tabId, setPillVisible, [false]);
        const shot = await cdp.captureBlock({
          x: clipRect.x,
          y: clipRect.y,
          width: clipRect.width,
          height: clipRect.height,
          scale: outScale,
          beyondViewport: false, // 不改视口，避免 app shell 重排
        });
        await runInPage(tabId, setPillVisible, [true]);

        const ps = shot.bitmapWidth / clipRect.width;
        if (pixelScaleMeasured === null) pixelScaleMeasured = ps;

        frames.push({
          cssX: state.scrollLeft || 0,
          cssY: actualY,
          cssWidth: clipRect.width,
          cssHeight: stepY,
          bitmapWidth: shot.bitmapWidth,
          bitmapHeight: shot.bitmapHeight,
          dataUrl: shot.dataUrl,
          pixelScale: ps,
          scrollTop: actualY,
        });

        if (diag) {
          diag.frames.push({
            index: frames.length - 1,
            kind: "scroll-frame",
            plannedScrollTop: target,
            actualScrollTop: actualY,
            actualScrollLeft: state.scrollLeft || 0,
            state: {
              scrollHeight: state.scrollHeight,
              clientHeight: state.clientHeight,
              max: state.max,
              clipHeight: clipRect.height,
            },
            requestedAt: moved,
            clip: shot.clip,
            bitmap: { w: shot.bitmapWidth, h: shot.bitmapHeight },
            fingerprint,
            contentChanged: !identical,
            ms: shot.ms,
          });
        }

        covered = Math.max(covered, actualY + stepY);
        if (actualY >= state.max - 0.5 || covered >= contentHeight - 0.5) break;
        target = Math.min(state.max, covered);
      }

      if (!incomplete && covered < contentHeight - 1) {
        incomplete = {
          reason: "滚动到上限仍未覆盖全部内容",
          covered,
          contentHeight,
        };
      }
    }

    const coveredTotal = frames.reduce((m, f) => Math.max(m, f.cssY + f.cssHeight), 0);

    if (diag) {
      markTiming(diag, "scrollCapture", Date.now() - started);
      diag.coordinateSystem.measuredPixelScale = pixelScaleMeasured;
      if (skippedRegions.length) {
        diag.coordinateSystem.noContentRegions = skippedRegions;
      }
    }

    return {
      frames,
      cssWidth: clipRect.width * (needHorizontal ? xTargets.length : 1),
      cssHeight: Math.min(contentHeight, coveredTotal),
      pixelScale: pixelScaleMeasured || outScale,
      outScale,
      coverage: { covered: coveredTotal, contentHeight },
      noContentRegions: skippedRegions,
      incomplete,
      horizontalPasses: xTargets.length,
      container: origin.rect,
    };
  } finally {
    // 无论成功/失败/取消都还原滚动位置与注入样式
    await runInPage(tabId, scrollPrimary, [startPositions.element ?? startPositions.document ?? 0]).catch(
      () => {},
    );
    await cdp.detach();
    await runInPage(tabId, CLEANUP).catch(() => {});
  }
}

/** 当前视口尺寸（CSS px） */
export function viewportSize() {
  const vv = window.visualViewport;
  return {
    width: Math.ceil(vv ? vv.width : window.innerWidth),
    height: Math.ceil(vv ? vv.height : window.innerHeight),
  };
}

/** 横向滚动主容器（容器内容比可见区更宽时用） */
export function scrollPrimaryX(targetX) {
  const state = window.__fpsProbe;
  const el = state && state.primary ? state.primary : null;
  if (el) {
    el.scrollLeft = targetX;
    return { actual: el.scrollLeft, max: el.scrollWidth - el.clientWidth };
  }
  window.scrollTo(targetX, window.scrollY);
  return { actual: window.scrollX, max: document.documentElement.scrollWidth - window.innerWidth };
}

/** 容器矩形 ∩ 视口矩形（CSS 坐标） */
export function computeClipRect(rect, viewportW, viewportH) {
  const left = Math.max(0, Math.floor(rect.left));
  const top = Math.max(0, Math.floor(rect.top));
  const right = Math.min(viewportW, Math.ceil(rect.left + rect.width));
  const bottom = Math.min(viewportH, Math.ceil(rect.top + rect.height));
  const width = Math.max(1, right - left);
  const height = Math.max(1, bottom - top);
  if (width < 8 || height < 8) return null;
  return { x: left, y: top, width, height };
}
