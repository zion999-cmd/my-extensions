# 截屏引擎（当前有效规范 · v5.0.0 / 阶段二）

> 本文是**唯一有效**的引擎规范。历史方案（v3.x 的 region-engine / cdp-engine、
> 研究阶段的 PoC）已归档或删除，不再作为实现依据。

## 1. 两条主线

| 场景 | 引擎 | 采集方式 | 文件 |
| --- | --- | --- | --- |
| 文档本身可滚 | `native-document` | CDP `Page.getLayoutMetrics` + `Page.captureScreenshot`（单块直接返回原始 PNG） | `src/native-document.js` |
| 主内容在内部容器 | `scroll-2d` | `chrome.tabs.captureVisibleTab` 逐帧 + 按真实 `scrollLeft/scrollTop` 映射 | `src/scroll-2d.js` |

引擎选择（`capture-controller.js::chooseEngine`）：

1. **稳定后**重新探测结构（异步渲染会改变高度/容器）；
2. `document.scrollableY/X` → `native-document`（局部小容器**不得**劫持整页）；
3. 否则按多信号评分（面积比、溢出比、内容元素数、是否居中）选候选，≥2 个信号成立才用 `scroll-2d`；
4. 都不满足 → `native-document` 单块，并给出限制提示。

## 2. 坐标与像素（唯一口径）

| 名称 | 取值 | 用途 |
| --- | --- | --- |
| `cssPx` | 布局单位 | 几何、clip、目标矩形 |
| `captureScale` | 由实测校准（`dpr / bitmapAtScale1`） | 传给 `clip.scale` |
| `predictedBitmapScale` | `bitmapAtScale1 × captureScale`（实测） | 分块规划、容量预算、输出预算（**R01**） |
| `bitmapScale` | `bitmapWidth / cssWidth`（2D 引擎用 `captureVisibleTab` 实测） | 裁切与映射 |
| `outputScale` | = 实测原生倍率；仅超预算时 < 1 并标记 `downsampled` | 画布像素 |

- 输出像素密度 = 原生位图密度，**不放大、不默认降采样**。
- `browserZoom` 只写诊断（`chrome.tabs.getZoom`），**不参与几何计算**。

## 3. 二维滚动模型（scroll-2d）

每帧流程：

```
1. setRegionScroll(target)      设置目标位置
2. waitStable(200ms)            两帧 rAF + 超时兜底（后台标签不触发 rAF）
3. readRegion2D(index)          读回实际 scrollLeft/scrollTop、容器矩形、可见矩形
4. captureVisibleTab            完整视口原生 PNG（不裁剪、不改布局视口）
5. 按 bitmapScale 裁出 effectiveClipRect
6. 帧的 cssX/cssY = 容器 rect.left/top + **实际** scrollLeft/Top
7. 帧的 cssWidth/Height 裁到容器内容范围内（越界不撑大画布）
```

- 支持纵向、横向、横纵同时；每个区域**独立采集**并在原始布局位置合成。
- 滚动位置未推进且内容指纹未变 → 中止该区域并标 `incomplete`（不重复拼接）。
- 内容指纹相同但位置确实推进 → 判定为真实重复内容（允许）。
- `captureVisibleTab` 限速 2 次/秒：固定 620ms 间隔 + 配额错误退避重试。

## 4.0 固定/浮动区域：动态识别（v5.0.2）

**不得**依据 `position: fixed/sticky` 判断。做法是「滚动前后 viewport rect 是否变化」：

```
调用前记录候选 rect → 真实滚动主区域 120px → 再测 → rect 不变者 = chrome
```

护栏（每一条都对应一次真实回归）：

0. **排除其它滚动区域的后代**：左右分栏时只滚主区域，另一栏不动 → 若不排除，
   整栏内容会被当成 chrome 隐藏，那一栏就永久丢失（v5.0.2 修左栏、v5.0.3 又踩到）。
1. 排除**滚动区域节点本身**；但**不排除主区域的后代** —— ChatGPT 的输入区就在
   滚动容器内部（v5.0.2 用 `region.contains()` 一律排除，导致真实输入区漏判）。
2. 排除可滚动节点、以及包含可滚动后代的容器（它们是内容容器）。
3. chrome 是"条状"：高度 > 视口 45% 的不算。
4. 贴边（`top ≤ 48` / `bottom ≥ vh − 48`）**或**位于主区域内部且中心落在上下 40%
   （后者覆盖滚动容器内部的 sticky/fixed 输入区）。
5. 滚动是否真的发生，用**实际** `scrollTop` 差值判断（计划位置可能被 clamp/snap 拦住）。
6. `detectChrome` 抛错必须写入诊断，不得静默吞掉。

采集期间：所有识别出的 chrome 用 `opacity:0` 隐藏（可逆），
并额外采集一张「带 chrome 的基准图」仅用于**补画一次**。

## 4. 页面语义（合成顺序）

```
layer 0  baseClean    初始视口整屏（chrome 已隐藏，无残留）
layer 1  regions      各滚动区域按真实滚动位置展开
layer 2  overlays     顶部 chrome 一次 + 底部 chrome 一次（从 baseWithChrome 取）
```

- 画布高度 = `正文下沿 + 底部 chrome 高度`（**独立预留**，不覆盖最后一段正文）。
- 底部 chrome 位于完整正文之后；基准帧里的输入框已被隐藏，不会残留。

- 静态区域只出现一次（由 base 承载）。
- 固定元素在采集帧期间用 `opacity:0` 隐藏（可逆），合成时从 base 按 `extractCss` 补画。
- `extractCss` 帧必须带 `sourceCss`（base 的 CSS 尺寸），否则源矩形会越界（已验证缺陷）。
- 不得为了去除固定元素而丢失正文。

## 4.1 采集调度：动态覆盖驱动（v5.0.4）

旧实现一次性预计算 `maxTop / stepY / yTargets`，页面在滚动中长高、容器变高、虚拟列表重排时
就会漏采（ChatGPT 长页「少截几屏」的直接原因）。现在每帧都重新测量：

```
循环（动态）：
  1. 设置目标滚动位置
  2. 读回真实 scrollTop / scrollLeft、当前 scrollHeight / scrollWidth、当前可见矩形
  3. 等内容真正渲染（指纹相同且位置未推进 → 再等一拍，有预算）
  4. 采集这一帧
  5. 用区间记录覆盖（x 区间 / y 区间），而不是只记最大坐标
  6. 从**未覆盖区域**决定下一个目标；页面长高则自动延长任务
  7. 完成判定：到底 + 高度连续两次一致 + 无缺口
```

- 覆盖用**区间合并**，能证明中间没有缺口；`gapsX / gapsY` 写入诊断。
- 采集中检测到内容高度/宽度明显变化（虚拟列表重排、行高重算）→ 记 `relayout`，
  并在本轮结束后**整体重采一次**（有预算，不无限重试）。
- `MAX_STEPS`（400）只作资源保护：触发时写 `protection` / `stopReason` 并标 `incomplete`，
  绝不当作正常完成。
- 完成状态只看**采集结束时**的真实页面状态，不看初始快照。

诊断新增 `regionCompletion`：初始/最终内容尺寸、每帧内容尺寸与滚动上限、高度时间线、
覆盖与缺口、计划/实际帧数、`stopReason`、`protection`、`bottomReached`、`relayout`。

## 5. 容量与分块

| 限制 | 值 | 依据 |
| --- | --- | --- |
| 单块设备像素高 | 8192 | 16384 附近会显著变慢/重复 |
| 画布单边 | 65000 | Chrome ~65535 |
| 画布面积 | 2.6 亿 px | Chrome ~2.68 亿 |
| 输出像素 | 2.6 亿 px | 编码与内存 |

超限 → 等比缩小（`downsampled: true`，预览页标注），**禁止裁剪**。

## 5.1 会话持久化（v5.0.1）

会话（图片 / PDF 字节 + meta）写在扩展 IndexedDB（`src/session-store.js`），**不再放在
Service Worker 内存里**，查看页按 `?s=<id>` 直接读取：

- 背景：超长页截完后 SW 可能被浏览器终止（空闲/内存压力），内存会话表清空 →
  预览页报「截图数据已过期（仅保留最近 3 张）」。
- 现在：SW 重启不影响；只保留最近 3 个会话（`prune(3)`），过期语义真实成立。
- 附带收益：不再通过端口传输 5–8MB base64，预览页更快、内存更低。

## 6. 状态与诊断

- `incomplete`：未覆盖完（虚拟列表 / 推进失败 / 容量上限），预览页红色告警，禁止当作完整。
- `limitation`：路径限制（横向溢出、未识别容器），预览页黄色注意。
- `stability`：稳定采样时间线（≥3 次一致 + ≥600ms + 字体/图片就绪）。
- 诊断 JSON 完整落盘：`coordinateSystem / structure / stability / regions / frames / plan / composition / degradation / errors / timings`。
- 默认不采集原始帧；`debugBundle` 显式开启才保存（用于图像 Replay）。

## 7. 缺陷记录（已关闭）

| 编号 | 内容 | 处理 |
| --- | --- | --- |
| R01 | 用 `chosenScale` 代替实际位图倍率 | 统一 `predictedBitmapScale` 用于分块/容量/输出 |
| R02 | 单块尺寸异常只记日志就当成功 | 反推实际覆盖范围，不足则 `incomplete` |
| R03 | 多块路径丢 stability/limitation/incomplete | 两条路径都透传 |
| R04 | 用首帧结构选引擎 | 稳定后重新探测，变化记 `reprobe` |
| R05 | cleanup 未 await | 全部 `await`，成功/失败/取消都执行 |
| R06 | 单一面积阈值 | 多信号评分，≥2 信号成立 |
| R07 | 文档冲突、多套实现并存 | 删除 `cdp-engine.js` / `region-engine.js`，本文为唯一规范 |

## 8. 已知限制（阶段二范围外）

- 虚拟列表：仅采集渲染出来的内容，未覆盖完标 `incomplete`。
- 网站响应式主动隐藏（不可滚动）的内容：明确提示，不修改页面布局。
- ChatGPT 长对话：待人工验收。
- 不做 SVG 专用导出（研究阶段已验证可行，未产品化）。
