# 截屏引擎技术路线审计（基线 7ea63ac / v3.0.1）

本阶段是**研究与验证**，不是功能开发。结论：v3.0.1 不具备真实网页截屏能力，
必须先确定技术路线（复用成熟实现 / 部分复用 / 继续自研），不得直接进入 v3.0.2。

## 1. 真实失败复现（GitDiagram）

页面：`https://gitdiagram.com/zion999-cmd/forge-pulse`

页面实际机制（实测，非猜测）：

| 项 | 实测值 |
| --- | --- |
| 图形 | **Mermaid SVG**（`<svg class="flowchart">`），795 个子元素 |
| viewBox | `23.757291793823242 4 1440.417236328125 3282.015625` |
| 渲染尺寸 | 1152 × 2625 CSS px（随窗口宽度缩放） |
| Canvas | 0 个 |
| CSS transform / pan-zoom | 无（只有导出菜单的 0.97 缩放） |
| 文档尺寸 | 1440 × 3542（正常文档滚动，`body overflow: visible`） |
| 高度时间线 | 900 → 2816 → 3542（mermaid 异步渲染，约 4.1s 后才稳定） |

**在 1440×900 窗口下，v3.0.1 输出正确**（1440×3542，完整图，无重复）。
失败在**窄窗口**触发 —— 实测 900×700：

```
引擎选择：检测到 1 个滚动区域 → page-regions
区域：rect{left:390, top:243, width:720, height:126} contentHeight=176（仅 50px 溢出）
帧：clip 全部相同 (390,243,510×126) × 4 帧，y 依次 0 / 50 / 0 / 50
     其中 2 帧来自「横向多趟」（scrollWidth 720 > clip 510）
输出：1110×2916，145 个抽样行中 124 行与前面完全相同
```

失败机理（三个缺陷叠加）：

1. **区域候选阈值太低**：`visW×visH ≥ 视口 8%` → 一个 720×126 的**代码块**（占 14%）被当成主滚动区域。
2. **引擎选择偏向区域引擎**：只要存在任何区域就走 `page-regions`，即使文档本身可滚
   （docH 2916 > vh 700）→ 原本正确的文档引擎被跳过。
3. **区域滚动后不校验是否推进**：垂直滚动 50px 后内容不变（该块只有横向溢出），
   四帧像素完全相同，仍被合成到不同坐标 → **同一画面横向 + 纵向重复**；
   同时整页基准只有一屏 → **大量真实内容完全缺失**。

证据：`research/screenshot-poc/evidence/gitdiagram-failure/`
（`v301-output.png`、`v301-diag.json`、`v301-output-wide.png` 为 1440 宽的正确对照）。

## 2. 代码缺陷逐项核对（Proposal §4）

| # | 位置 | 结论 | 复现/依据 |
| --- | --- | --- | --- |
| 1 | `capture-controller.js:222` | **确认**：`byId.get(op.frameId) \|\| identified[0]` 缺 id 时回退到第一帧 | 缺 id 的帧会被画成第 0 帧的内容；正是「重复画面」的一类来源。v3.0.1 已给帧分配 id，但**回退分支仍在**，属潜在缺陷 |
| 2 | `layout-probe.js:55–84` | **确认**：`rect` 只写 `left/top/width/height`，嵌套过滤却比较 `o.rect.right/bottom`（undefined） | 比较恒为 false → 嵌套去重完全失效；GitDiagram 的 `horizontalPasses: 2` 与多区域重复采集都受它影响 |
| 3 | `region-engine.js:182–187` | **确认**：摘要相同只 `degradation.push`，不校验采集是否推进 | GitDiagram 4 帧内容相同仍全部合成 |
| 4 | `region-engine.js:78–84` | **确认**：基准截图 `cdp.captureBlock({...})` 未显式 `beyondViewport:false`（默认 true） | 基准图会触发「临时改变布局视口」，`position:fixed` 外壳可能重排（实测 clientHeight 800→857） |
| 5 | `region-engine.js:197–204` | **确认**：末帧用 `beyondViewport: needsBeyond` 动态切换 | 同一区域采集过程中两种渲染模式混用，帧间内容可能位移 |
| 6 | 滚动期间 clip 未完整重测 | **确认（部分）**：每帧重算了 `rect`（`computeClipRect`），但 `clip.x/y` 仍取自初始值，`beyondViewport` 分支又用 `state.rect.top` | 视口宽度变化时横向裁剪会错位 |
| 7 | `session.diag` 字段不全 | **确认**：`session.diag` 只带 `engineReason/coverage/gaps/overlaps/notes/degradation`，`coordinateSystem`、`regions`、`frames`、`composition` 未传给预览页 | 用户侧无法导出完整诊断，只能拿到部分字段；诊断 JSON 导出因此不完整 |

## 3. 与「真实能力」的差距

| 能力 | v3.0.1 现状 | 证据 |
| --- | --- | --- |
| 普通长文档 | 可用 | 1440×8884（2 帧），无缺口 |
| 图形页（SVG 图表） | **不可用**（窄窗口下重复+缺失） | 见 §1 |
| 多栏/内部滚动 | 有条件可用 | T02 通过，但依赖 region 选择规则正确 |
| 虚拟滚动 | 标注 `incomplete`，不伪造完整 | T04 |
| 固定元素 | 基准保留 + 帧内隐藏 + 补画 | T03 五变体各 1 次 |

## 4. 结论与建议

v3.0.1 的问题不是「参数」，而是**区域选择规则**与**采集推进校验**缺失：

1. 区域候选必须要求「可见面积 ≥ 50% 视口」且「溢出量 ≥ 半屏」，并且**文档可滚时优先文档引擎**。
2. 每帧必须校验「滚动位置推进 + 内容确实变化」，否则不得重复合成同一帧。
3. 图形页（SVG/Canvas）应走专门路径（PoC C 已验证可行）。
4. 诊断必须完整落盘（Proposal §6），否则无法定位真实页面问题。

技术路线建议见 `docs/research/screenshot-poc-results.md` §4。
