# 交接说明（v3.0.0）

## 1. 本次改了什么

**新增（引擎）**

```
src/layout-probe.js       只读探测 + 可逆的页面美化（滚动条/动画/浮层）
src/geometry.js           坐标体系与合成几何（纯函数，Node 可跑）
src/cdp.js                CDP 生命周期、限速、超时、位图尺寸实测
src/cdp-engine.js         引擎 A：文档滚动 → clip 分块
src/scroll-engine.js      引擎 B：内部滚动容器 → 真实滚动逐帧
src/capture-controller.js 引擎选择、生命周期、异常与还原
src/diagnostics.js        结构化诊断 + JSON 导出
background.js（重写）     薄路由：消息 / PDF / 可见区域 / 框选 / 角标
manifest.json             background.type = "module"，版本 3.0.0
```

**删除**

- `contentExtent()` / `contentRight()` 作为「截取高度/宽度裁决者」的角色（现在只用于诊断）。
  引擎不再静默丢弃页面区域。
- 全局展开滚动容器、把祖先 `fixed→static`、改 `html/body` 高度——**这些布局篡改全部移除**。

**保留**：弹窗 UI、预览页（保存 PNG/JPEG、复制、缩放）、框选、整页 PDF、诊断导出。

## 2. 关键不变量（改代码时别破坏）

1. `outputScale ≤ 1`（不放大）。见 `geometry.resolveOutputScale`。
2. 合成必须「完整源位图 → 目标矩形」，禁止用 `Math.min(bitmap.w, w)` 之类裁源位图。
3. 单块与多块必须走同一个 `planComposition`。
4. 引擎不得修改页面 `position/height/overflow`。
5. 滚动截取必须按**实际** `scrollTop` 摆放，且每帧重测容器矩形。
6. 未覆盖完必须 `incomplete`，预览页红条告警。
7. `finally` 里必须还原滚动位置与注入样式。

## 3. 调试入口

| 需求 | 做法 |
| --- | --- |
| 看引擎为何被选中 | 诊断 JSON 的 `engineReason` |
| 看每帧实际参数 | 诊断 JSON 的 `frames[]`（clip / bitmap / actualScrollTop） |
| 看缺口与重叠 | `composition.gaps` / `composition.overlaps` |
| 复现用户问题 | 用 `test/bench.html?rows=N&w=W` 造同尺寸页面 |
| 验证不放大 | 同一坐标对比浏览器视口截图与产出的文字 bbox |

## 4. 已知限制 / 后续工作

- 横向多趟 + 纵向滚动同时存在时较慢（每帧 560ms 限速是 Chrome 的硬限制）。
- 虚拟列表无法「补齐」未渲染内容（DOM 里不存在）。产品层可选择：
  ① 保持 `incomplete` 标注（当前）；② 增加「分段框选」引导。
- 预览页把整张图交给 `<img>`，超大图（>1.2 亿像素）会先被等比缩小。
- `zoom` 诊断字段用 `outerWidth/innerWidth` 估算，**在设备模拟下不可靠**，仅作参考。

## 5. 待人工验收项

- ChatGPT 长对话（需登录）：本环境不可达，未执行。见 `docs/test-report.md` §6。

## 6. 提交证据

- 纯函数测试：9/9（`node --test test/unit/geometry.test.mjs`）
- 端到端：71/71（`acceptance-e2e.js`，结果见 `docs/test-report.md`）
- 功能回归：5/5（可见区域 1:1、PDF 一整页、预览页图像尺寸、诊断按钮、告警条）

---

# v3.0.1 交接补充

## 改了什么

- `src/geometry.js`：`resolveOutputScale` 改为**保留原生位图密度**（`outputScale = measuredBitmapScale`，
  仅在超预算时降采样并标记）；`planComposition` 增加 `layer`（合成顺序）与 `extractCss`
  （从基准图补画固定元素）+ `frameId` 稳定映射。
- `src/layout-probe.js`：重写为**页面区域模型**（regions / fixed / static），提供
  `resetScrolls / prepareCapture / hideFixedElements / showFixedElements / restoreAll`
  与 `contentDigest`（元素身份 + 相对位置，取代「数量+字数」）。
- `src/region-engine.js`：**新增**，采集「整页基准 + 多个滚动区域 + 固定元素补画」。
- `src/cdp-engine.js`：`clip.scale = dpr`；块 0 保留固定元素、后续块隐藏、合成补画。
- `src/capture-controller.js`：引擎选择偏向区域引擎；帧信息**不再丢弃 cssX/cssWidth**；
  按 `frameId` 取位图；`chrome.tabs.getZoom` 只写诊断。
- 删除 `src/scroll-engine.js`（被 region-engine 取代）。

## 关键不变量（新增）

1. `captureScale = devicePixelRatio`，**不得**再乘 browserZoom。
2. 输出像素密度 = 实测原生密度，默认不降采样；降采样必须记录 `downsampled` 并在 UI 披露。
3. 合成按 `frameId` 取位图，禁止用排序后的下标。
4. 固定顶部/底部各只出现一次（基准保留 + 帧内隐藏 + 合成补画）。
5. 输出画布宽度 ≥ 所有区域右沿，不得退化为主容器宽度。
6. 内容摘要相同**不得**作为中止依据；只有滚动上限 / MAX_STEPS 才停，且标 `incomplete`。
7. 区域底部超出视口时，末帧允许 `beyondViewport` 越界一次并记诊断。

## 仍需人工验收

- T06 ChatGPT 长对话：本环境不可达，未执行。

---

# v3.0.1 之后的审计结论（2026-12-04）

**v3.0.1 未通过真实页面验收**（GitDiagram 窄窗口下同一画面横向+纵向重复、大量内容缺失）。
按 Proposal 要求，本阶段只做研究与 PoC，**不发布 v3.0.2**：

- 审计与代码缺陷核对：`docs/research/screenshot-engine-audit.md`
- 开源实现对比（已读源码）：`docs/research/screenshot-open-source-comparison.md`
- GitDiagram 失败分析：`docs/research/gitdiagram-failure-analysis.md`
- PoC 结果与选型建议：`docs/research/screenshot-poc-results.md`
- 独立 PoC 与证据：`research/screenshot-poc/`

下一步由架构审查决定：移植 OpenScreenShot（MIT）的区域选择规则 + 部分复用 / 继续自研。
不论选哪条，`docs/research/screenshot-engine-audit.md` §2 的 7 个缺陷与
「同一 clip 多坐标」拦截规则都是必须项。

---

# 阶段 1（Native First）交接

## 改了什么

| 文件 | 变更 |
| --- | --- |
| `src/native-document.js` | **新增**：默认文档截屏引擎。`getLayoutMetrics` → `captureScreenshot`；单块直接返回原始 PNG；超长才分块；稳定判定为「≥3 次采样一致 + ≥600ms + 字体/图片就绪」，超时如实标记 |
| `src/capture-controller.js` | 引擎选择改为 Native First（文档可滚优先文档引擎；区域需评分达标）；单块原生 PNG 透传；**删除 frameId 缺失回退第一帧**；完整诊断落盘；横向溢出/未识别容器给出限制提示 |
| `src/region-engine.js` | 基准图显式 `beyondViewport:false`；全程不切换渲染模式；「摘要相同」只有在滚动未推进时才中止 |
| `src/layout-probe.js` | 修复 rect 缺少 `right/bottom`（嵌套去重此前恒失效） |
| `src/cdp-engine.js` | 保留但不再作为默认路径 |
| `test/tools/image-replay.js` | **新增**：图像级 Replay（SHA 校验 + 像素级比对） |
| `research/screenshot-poc/poc-b-stitch/replay.js` | 更名 `replay-geometry.js`（只做几何复算） |

## 关键不变量

1. 普通文档 → 只用 `Page.captureScreenshot` 原生路径；**单块不做 Canvas 二次编码**。
2. `captureScale` 由实测位图校准（不假设与 DPR 固定关系）；输出保留原生像素。
3. 不得为截图修改页面 zoom / viewport / 布局。
4. 稳定判定必须多次采样；超时如实标记，不得假装完整。
5. 引擎不得因局部小容器劫持整页截图。
6. 不允许「缺帧 id 回退第一帧」这类静默兜底。
7. 诊断必须完整（引擎、坐标、稳定时间线、帧、合成、降级、异常）。

## 下一步（阶段 2，需架构审查后启动）

- 内部滚动容器 / 左右分栏 / 横向滚动的可靠采集（`page-regions` 产品化）。
- 虚拟列表的推进校验与 `incomplete` 语义收紧。
- ChatGPT 人工验收。

---

# 阶段二交接（完整滚动空间采集）

## 变更

| 文件 | 说明 |
| --- | --- |
| `src/scroll-2d.js` | **新增**：二维滚动引擎。`captureVisibleTab` → 按实测 `bitmapScale` 裁 `effectiveClipRect` → 按**实际** `scrollLeft/Top` 映射；多区域独立采集并在原始布局位置合成；固定顶部/底部/底部静态条各补画一次 |
| `src/native-document.js` | R01/R02：`predictedBitmapScale` 统一推算；单块尺寸异常反推覆盖范围并标 `incomplete` |
| `src/capture-controller.js` | R03/R04/R06：状态全透传、稳定后重新探测、多信号评分；区域引擎切到 `scroll-2d` |
| `src/geometry.js` | `extractCss` 帧支持 `sourceCss`（修复覆盖层源矩形越界） |
| `src/layout-probe.js` | 精简为只保留 `settleProbe`（旧区域/固定探测删除，避免两套语义） |
| 删除 | `src/cdp-engine.js`、`src/region-engine.js` |
| `test/acceptance-phase2.js` | 阶段二验收（10 组用例） |
| `docs/screenshot-engine.md` | 重写为**唯一有效规范** |

## 不变量（阶段二新增）

1. 内部滚动帧**不得**用 CDP clip 采集（会改布局视口），必须 `captureVisibleTab` + 裁切。
2. 帧坐标一律按**实际** `scrollLeft/Top` 计算，不用计划位置。
3. 同一区域「未推进 + 内容未变」必须中止并标 `incomplete`；「推进了但内容相同」视为真实重复。
4. 每个滚动区域独立采集，画布宽高取所有区域右沿/下沿的最大值。
5. `extractCss` 覆盖层必须带 `sourceCss`，否则源矩形越界（已复现过）。
6. 底部静态条（非 fixed）与固定底部一样，只保留一次。
7. `captureVisibleTab` 限速 2 次/秒：620ms 间隔 + 配额退避重试。

## 下一步

- ChatGPT 人工验收（唯一未完成项）。
- 虚拟列表的 `incomplete` 文案与「分段框选」引导可继续打磨。

## v5.0.1（会话持久化）

- 新增 `src/session-store.js`（IndexedDB）：会话 Blob + meta 落库，`prune(3)`。
- `capture-full` / PDF / 区域截图统一写库；预览页以 ES module 导入并直接读取。
- 预览页不再通过 SW 端口接收图像数据 → SW 重启不再导致「数据已过期」。
- 采集 API 默认不再返回 base64（避免 7MB 消息）；测试用 `returnBase64: true`。

## v5.0.2（固定区域去重回归修复）

- `scroll-2d`：新增 `detectChrome()`（滚动前后 rect 对比）+ `hideChrome()`；删除基于
  `position` 的 `hideFixed2D()` 与静态 `bottomBars` 启发式。
- 基准图拆两张：`baseWithChrome`（仅用于补画 overlay）与 `baseClean`（画布底层）。
- 画布高度 = 正文下沿 + 独立预留的底部 chrome 高度（不覆盖最后一段正文）。
- 新增 `snapshotScrolls2D()/restoreScrolls2D()`：所有区域滚动位置 + chrome 标记全量还原。
- 永久回归用例：`test/acceptance-fixed-chrome.js`（6 种固定输入区变体，30 条断言）。

## v5.0.3（真实输入区域漏判修复）

- 根因：v5.0.2 用 `region.contains(node)` 排除了主滚动容器的全部后代，而 ChatGPT 输入区
  在滚动容器内部 → 永远不被识别 → 每段重复。
- 修复：新增护栏 0（只排除**其它**区域的后代）；只排除区域节点本身；
  排除可滚动容器；允许「主区域内 + 中心在上/下 40%」；`moved` 用实际 scrollTop；
  识别异常写入诊断；候选上限 600→3000。
- 新增 fixture `t2-chat-variants.html?mode=sticky-inside`（滚动容器内部 sticky 输入框），
  修复前 3 次 / 修复后 1 次。
- 新增诊断脚本 `research/diagnostics/chatgpt-chrome-probe.js`：
  在真实页面 Console 执行，输出滚动容器链、输入区矩形变化、逐条规则判定（无敏感数据）。

## v5.0.4（动态长页面采集完整性）

- `captureRegion2D` 改为**动态覆盖驱动**：不再预计算 `maxTop/stepY/yTargets`；
  每帧重读真实滚动位置与当前内容尺寸；覆盖用区间记录（可证明中间无缺口）；
  从缺口推算下一个目标；页面长高自动延长。
- 完成判定：到底 + 高度连续一致 + 无缺口；`MAX_STEPS`(400) 仅保护，触发即 `incomplete`。
- 采集中检测到重排（高度/宽度明显变化）→ 记 `relayout` 并**整体重采一次**。
- 删除死代码 `advanced = … ? true : true`。
- 诊断新增 `regionCompletion`（初始/最终内容尺寸、每帧内容尺寸与滚动上限、高度时间线、
  覆盖/缺口、帧数、stopReason、protection、bottomReached、relayout）。
- 新增 `test/acceptance-dynamic.js`（7 种动态形态）与 `test/acceptance-dynamic-limit.js`
  （>160 帧上限场景）。
