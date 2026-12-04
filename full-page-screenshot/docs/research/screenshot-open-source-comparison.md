# 开源截屏实现对比（已读源码，非 README）

克隆与阅读时间：2026-12-04。仓库位于 `/tmp/oss-research/`（不入库）。

| 项目 | License | 可复用性（本仓库 MIT） |
| --- | --- | --- |
| [mrcoles/full-page-screen-capture-chrome-extension](https://github.com/mrcoles/full-page-screen-capture-chrome-extension) | MIT (2012-2013) | ✅ 可复用代码（需注明来源） |
| [pghqdev/OpenScreenShot](https://github.com/pghqdev/OpenScreenShot) | MIT (2026) | ✅ 可复用代码（需注明来源） |
| [Open-Capture/OpenCapture](https://github.com/Open-Capture/OpenCapture) | **AGPL-3.0** | ❌ **不可复用代码**，仅可作设计参考 |

## 1. mrcoles/full-page-screen-capture（584 行，MV2）

读的是 `page.js`(154) + `api.js`(308) + `popup.js`(122)。

| 维度 | 实现 |
| --- | --- |
| 截屏 API | `chrome.tabs.captureVisibleTab(null,{format:'png'})`，逐帧后 canvas 拼接 |
| 滚动对象 | **不识别容器**，只滚 `window`；为修「`body{overflow-y:scroll}` 导致 `scrollTo` 失效」临时把 `body.style.overflowY='visible'`，结束还原 |
| 嵌套容器 | 不处理 |
| 视口/重叠 | `yDelta = innerHeight - 200`（故意重叠 200px 以缓解 sticky 头），`xDelta = innerWidth`，先算全部 `arrangements` 再逐帧执行 |
| DPR / zoom | **从位图反推**：`scale = image.width / data.windowWidth`，然后把 x/y/totalWidth/totalHeight 一起乘 scale ← 关键思路 |
| 固定元素 | 不处理（靠 200px 重叠缓解） |
| 拼接 | `ctx.drawImage(image, data.x - screenshot.left, data.y - screenshot.top)`，按**实际 `window.scrollX/Y`** 摆放 |
| 超长图 | 按 `MAX_PRIMARY_DIMENSION / MAX_SECONDARY_DIMENSION / MAX_AREA` **切成多张 canvas**，逐张下载（不裁剪） |
| SVG / Canvas | 无特殊处理（依赖渲染结果） |
| MV3 | ❌ MV2 + `browser_action`，需迁移 |
| 可复用点 | ① 位图反推 scale；② 多 canvas 分卷；③ 临时修 overflow 的思路 |
| 已知限制 | 固定头会重复；不处理内部滚动容器；每帧固定 150ms 延迟 |

## 2. pghqdev/OpenScreenShot（MV3，1078 文件，现代实现）

读的是 `src/content/scroll-capture.ts`(390) + `src/shared/geometry.ts`(73) + `src/background/index.ts` 采集段。

| 维度 | 实现 |
| --- | --- |
| 截屏 API | `captureVisibleTab`（PNG）；**不使用** `captureBeyondViewport` |
| 滚动对象 | `getMetrics`：在 `overflow-y:auto/scroll` 中找「溢出量 > max(半屏, 文档溢出)」且「矩形 ≥ 视口 50%」且「完全位于视口内」的元素，打 `data-oss-scroller`。区分「文档被固定（body overflow hidden）」的情况 |
| 嵌套容器 | **就地展开**内部的 auto/scroll 盒子到全高（`data-oss-expanded`）：跳过父链上有 fixed/sticky 的、跳过疑似虚拟列表（内容底边 < scrollHeight − clientHeight/2）、验证祖先能否吸收增长，不合格则回滚。**文档可滚时优先它** |
| DPR / zoom | 每帧 `y = Math.round(scrollY * dpr)`，画布按设备像素建 |
| 固定元素 | **第 0 帧保留**（固定头只在顶部出现一次），其余帧 `hideFixedElements()` |
| 拼接 | `stitchTiles`：每帧按设备像素 y 摆放；重叠部分内容相同、覆盖无害；内部容器模式按 crop 取切片 |
| 超长图 | `splitHeight` 均分成 ≤32000 设备像素的多段，最多 6 段 |
| SVG / Canvas | 无特殊处理 |
| MV3 | ✅ 原生 MV3 + offscreen |
| 可复用点 | ① **区域选择规则**（本仓库缺的正是这条）；② 内部盒子展开的启发式与回滚；③ 末段分卷 |
| 已知限制 | 不出特殊图形页（SVG 图也得靠滚动）；内部盒子展开有风险，需回滚 |

## 3. Open-Capture/OpenCapture

| 维度 | 实现 |
| --- | --- |
| 形态 | Rust + Tauri 桌面应用（非浏览器扩展），`crates/` + `apps/` |
| License | **AGPL-3.0** → 与 MIT 仓库不兼容，**禁止复制代码** |
| 价值 | 仅作架构参考（截图任务队列、区域 OCR、存储） |

## 4. 对我们的三条直接结论

1. **必须补「区域选择规则」**：`OpenScreenShot` 的判据（溢出 > 半屏 + 矩形 ≥ 视口 50% + 文档可滚时优先文档）
   能直接避免 GitDiagram 那种「把代码块当主区域」的失败。
2. **固定元素处理我们已有等价做法**（第 0 帧保留 + 其余隐藏 + 补画），但**区域引擎未执行**，需统一。
3. **图形页不该用滚动截图**：两个成熟实现都没有解决 SVG 图表超出视口的问题；
   我们验证了「直接导出 SVG」（PoC C）才是正解。
