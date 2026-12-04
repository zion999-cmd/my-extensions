/**
 * cdp.js — CDP 底层：调试器生命周期、限速截图、超时保护
 *
 * 所有 CDP 调用都必须经过这里，保证：
 *   - 页面被切到后台时不会挂死（超时 + 前台校验）
 *   - 截图速率受控（Chrome 限制 2 次/秒）
 *   - 返回的位图尺寸被实测，而不是假设
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CdpSession {
  constructor(tabId) {
    this.tabId = tabId;
    this.attached = false;
    this.lastCaptureAt = 0;
  }

  async attach() {
    if (this.attached) return;
    await chrome.debugger.attach({ tabId: this.tabId }, "1.2");
    this.attached = true;
  }

  async detach() {
    if (!this.attached) return;
    this.attached = false;
    await chrome.debugger.detach({ tabId: this.tabId }).catch(() => {});
  }

  send(method, params, timeoutMs = 30000) {
    return withTimeout(
      chrome.debugger.sendCommand({ tabId: this.tabId }, method, params),
      timeoutMs,
      `${method} 超时（页面可能被切到后台或最小化）`,
    );
  }

  /** 限速：Chrome 每秒最多 2 次 captureScreenshot/captureVisibleTab */
  async throttle(minIntervalMs = 560) {
    const wait = minIntervalMs - (Date.now() - this.lastCaptureAt);
    if (wait > 0) await sleep(wait);
    this.lastCaptureAt = Date.now();
  }

  /**
   * 截取一块（CSS 像素坐标）。
   * @returns {{ dataUrl, bitmapWidth, bitmapHeight, clip, ms }}
   */
  async captureBlock({ x, y, width, height, scale, beyondViewport = true }) {
    await this.throttle();
    const clip = { x, y, width, height, scale };
    const started = Date.now();
    const shot = await this.send(
      "Page.captureScreenshot",
      {
        format: "png",
        fromSurface: true,
        // beyondViewport=true 时 Chrome 会**临时把布局视口改成 clip 尺寸**，
        // position:fixed 的 app shell 会跟着重排（实测 clientHeight 800→857），
        // 所以「滚动截取」必须用 false：只截当前可见区域，不改变视口。
        captureBeyondViewport: beyondViewport,
        clip,
        // 实测：不加 optimizeForSpeed 同一块要 12.9s，加了 0.5s
        optimizeForSpeed: true,
      },
      30000,
    );
    const dataUrl = `data:image/png;base64,${shot.data}`;
    const size = await measureImage(dataUrl);
    return {
      dataUrl,
      bitmapWidth: size.width,
      bitmapHeight: size.height,
      clip,
      ms: Date.now() - started,
    };
  }

  /** 截取当前可见区域（用于可见区域截图 / 元素策略） */
  async captureVisible({ scale = 1 } = {}) {
    await this.throttle();
    const shot = await this.send("Page.captureScreenshot", {
      format: "png",
      fromSurface: true,
      captureBeyondViewport: false,
      ...(scale !== 1 ? { clip: { x: 0, y: 0, width: 0, height: 0, scale } } : {}),
    });
    const dataUrl = `data:image/png;base64,${shot.data}`;
    const size = await measureImage(dataUrl);
    return { dataUrl, bitmapWidth: size.width, bitmapHeight: size.height };
  }

  async layoutMetrics() {
    return this.send("Page.getLayoutMetrics");
  }

  async version() {
    const v = await this.send("Browser.getVersion").catch(() => null);
    return v ? v.product : "unknown";
  }
}

/** 实测位图尺寸（不假设 = cssPx × dpr） */
export async function measureImage(dataUrl) {
  const blob = await (await fetch(dataUrl)).blob();
  const bitmap = await createImageBitmap(blob);
  const size = { width: bitmap.width, height: bitmap.height };
  bitmap.close?.();
  return size;
}

export function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]);
}

/** 确保标签页在前台（后台标签 Chrome 停止绘制，截出来是空白） */
export async function ensureForeground(tabId, windowId) {
  const check = async () => {
    try {
      const [res] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => document.visibilityState === "visible",
      });
      return Boolean(res && res.result);
    } catch {
      return false;
    }
  };
  if (await check()) return true;
  try {
    await chrome.tabs.update(tabId, { active: true });
    if (windowId) await chrome.windows.update(windowId, { focused: true });
  } catch {
    /* ignore */
  }
  for (let i = 0; i < 10; i++) {
    await sleep(60);
    if (await check()) return true;
  }
  return false;
}

export async function activateTab(tab) {
  try {
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId) await chrome.windows.update(tab.windowId, { focused: true });
    await sleep(60);
  } catch {
    /* 窗口最小化等场景忽略 */
  }
}

export function bufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

export async function blobToBase64(blob) {
  return bufferToBase64(await blob.arrayBuffer());
}

/** 在页面里执行一个自包含函数（带超时） */
export async function runInPage(tabId, func, args = [], timeoutMs = 10000) {
  const [injection] = await withTimeout(
    chrome.scripting.executeScript({ target: { tabId }, func, args }),
    timeoutMs,
    "页面脚本执行超时（页面可能被切到后台或卡死）",
  );
  return injection ? injection.result : undefined;
}
