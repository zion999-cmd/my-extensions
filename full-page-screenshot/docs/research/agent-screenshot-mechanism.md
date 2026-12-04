# 我（Pi）自身的截图机制调查

Proposal §2 要求：如实回答我此前开发 Web Demo 时实际使用的截图能力，不得推测。
以下内容**全部来自本机可核验的记录**（会话日志、仓库源码）。

## 1. 实际使用的工具与来源

| 用途 | 工具 | 来源 / 路径 | 证据 |
| --- | --- | --- | --- |
| 本仓库的全部截图验证 | **puppeteer-core** + Chrome for Testing | `~/.cache/puppeteer/chrome/mac-148.0.7778.97/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing` | 本会话执行记录（`page.screenshot()`、`Page.captureScreenshot`） |
| oee 项目的验收截图 | **Playwright** `chromium.launch({executablePath})` + `page.screenshot({fullPage:true})` | `/Users/bx/Workspace/oee/server/src/verify/p011/demo.ts`（第 296–297、322、366 行） | 源码原文 |
| 交互式浏览器驱动（技能） | `opencli-browser` skill：`opencli browser <session> screenshot [path]` / `--annotate` | `/Users/bx/.pi/agent/skills/opencli-browser/SKILL.md`（133–134 行） | 技能文件原文 |
| 渲染/抓取（仅文本） | `scrapling-official`、`anysearch`、`fetch_content` | 技能目录 | 不产出像素 |

## 2. 实际调用方式（原文摘录）

`oee/server/src/verify/p011/demo.ts`：

```ts
const { chromium } = await import('playwright')
const browser = await chromium.launch({ executablePath: chromePath, headless: true })
// 整页
await page.screenshot({ path: shotPath, fullPage: true })
// 屏内/面板特写
await page.screenshot({ path, fullPage: false })
```

chromePath 的解析方式（同上文件）：

```ts
join(cacheRoot, name, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing')
// 环境变量 FORGEPULSE_CHROME_PATH 可覆盖
```

## 3. 截图前后的页面处理

来自 `demo.ts` 的实际顺序：

1. 启动本地 Vite / API 服务（`spawn`），等待端口就绪；
2. `browser.newPage()`（**未调用 `setViewport`**，Playwright 默认 1280×720、DPR=1）；
3. 打开页面，用 `page.getByText(...).waitFor()` 等目标面板出现；
4. 面板特写前：`locator.evaluate(el => el.closest('section').scrollIntoView({ block: 'center' }))`，然后 `waitForTimeout(1800)`；
5. 断言「截图字节数 ≥ minBytes（15KB）」以识别空白图；
6. `page.screenshot(...)` 落盘到 `docs/screenshots/`；
7. 关闭浏览器。

## 4. viewport / DPR / fullPage 设置

| 项 | 值 | 依据 |
| --- | --- | --- |
| viewport | 未显式设置 → Playwright 默认 1280×720 | `demo.ts` 无 `setViewport` |
| DPR | 未设置 → 1 | 同上 |
| fullPage | 整页图用 `true`；面板特写用 `false` | `demo.ts:366` / `demo.ts:322` |
| 等稳定 | 固定 `waitForTimeout`（1800ms）+ locator 等待 | `demo.ts` |
| 断言 | 文件字节数阈值 | `demo.ts` |

本仓库（`full-page-screenshot` 测试脚本）则用 `puppeteer-core`：

```js
page.setViewport({ width, height, deviceScaleFactor })
await page.screenshot({ encoding: "binary" })          // viewport 截图作为原生对照
client.send("Page.captureScreenshot", { captureBeyondViewport: true, clip, scale })
```

## 5. 是否使用滚动拼接

**没有。** 两处都是让浏览器内核一次渲染整页：

- Playwright `fullPage: true` 内部走 CDP `Page.captureScreenshot({captureBeyondViewport:true, clip: 整页})`；
- 本仓库 PoC A / phase-1 原生引擎同样直接调用该 CDP 方法。

我在研究阶段另做过 PoC B（`captureVisibleTab` + 滚动拼接）作为对照，
但那不是「我平时截图的方式」。

## 6. 该机制能否用 chrome.debugger 复现

**能，且是等价能力**。扩展可以 `chrome.debugger.attach({tabId}, "1.2")` 后直接调用：

```js
await chrome.debugger.sendCommand({ tabId }, "Page.getLayoutMetrics");
await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", {
  format: "png", fromSurface: true, captureBeyondViewport: true,
  clip: { x: 0, y: 0, width: cssWidth, height: cssHeight, scale },
});
```

差异只有三点（都已在本仓库 stage-1 引擎里处理）：

1. **黄条提示**：attach 期间 Chrome 显示「正在调试此浏览器」（Playwright 也一样，只是 headless 看不到）。
2. **限速**：`captureVisibleTab` 有 2 次/秒限制；`Page.captureScreenshot` 无该限制（本仓库实测 5 块 40000px 约 5.2s）。
3. **越界渲染会改布局视口**：`captureBeyondViewport:true` 会临时调整布局视口（实测 `position:fixed` 外壳 clientHeight 800→857），
   所以滚动类路径必须用 `beyondViewport:false`。

## 7. 无法核验的部分（如实说明）

- 我在**其它会话**里是否用过别的截图工具，只能从 `~/.pi/agent/sessions/*.jsonl` 检索到上述记录（命中 395 条命令、
  41 个会话文件）。更早的、未落盘的对话不在可检索范围内，**不做推测**。
- `opencli-browser` 的截图能力有技能文档，但本机未找到我在本仓库使用它的调用记录。

## 8. 对阶段 1 的直接结论

我平时截图用的就是「内核一次渲染整页」——这与 Proposal 选定的 Native First 路线一致，
因此 `research/screenshot-poc/poc-a-cdp` 产品化后的 `src/native-document.js` 是最贴近真实使用习惯的路径。
