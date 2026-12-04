# GitDiagram 真实失败分析

目标：`https://gitdiagram.com/zion999-cmd/forge-pulse`
现象（用户）：同一画面**横向与纵向重复**，大量真实内容**完全缺失**。

## 1. 页面机制（实测，非推断）

用 Puppeteer 在真实页面执行探测（`research/screenshot-poc/evidence/gitdiagram-failure/`）：

```
docH=3542 docW=1440  vw=1500 vh=950 dpr=1
body overflow=visible   html overflow=visible
svg: 1 个大图  <svg class="flowchart"> 1152×2625  viewBox="23.757 4 1440.417 3282.016"  795 个子元素
canvas: 0
带 transform 的容器: 仅导出菜单 matrix(0.97,0,0,0.97,0,-4)
真正的滚动容器: 只有 1 个 <p>（高度 126，溢出 50px）—— 代码块，不是布局容器
高度时间线: 900 → 2816 → 3542（4.1s 内完成）
```

结论：这是**普通文档滚动 + 一张大的 Mermaid SVG**，既没有 pan/zoom，也没有 canvas。

## 2. 复现与对照

| 条件 | 结果 |
| --- | --- |
| 1440×900 窗口 | **正确**：1440×3542，完整图，无重复（`v301-output-wide.png`） |
| 900×700 窗口 | **失败**：1110×2916，145 抽样行中 124 行重复（`v301-output.png` + `v301-diag.json`） |
| PoC A（CDP 一次整页） | 正确：1440×3542（等高度稳定后） |
| PoC B（visible-tab + 滚动拼接） | 正确：1440×3542，4 帧，0 重复帧 |
| PoC C（SVG 导出） | 最佳：独立 SVG 439KB / 795 元素，2x 栅格 2881×6565 |

## 3. 失败机理（窄窗口）

诊断 JSON 原文（节选）：

```json
"engine": "检测到 1 个滚动区域：采集整页基准 + 逐区域真实滚动",
"regions": [{ "index":0,
  "rect": {"left":390,"top":243,"width":720,"height":126},
  "contentHeight": 176, "covered": 176, "steps": 4, "horizontalPasses": 2 }],
"frames": [
  {"k":"region-frame","y":0,"clip":{"x":390,"y":243,"width":510,"height":126}},
  {"k":"region-frame","y":50,"clip":{"x":390,"y":243,"width":510,"height":126}},
  {"k":"region-frame","y":0,"clip":{"x":390,"y":243,"width":510,"height":126}},
  {"k":"region-frame","y":50,"clip":{"x":390,"y":243,"width":510,"height":126}}
]
```

四帧的 `clip` **完全相同**，只有摆放位置不同（y=0/50 与横向两趟），于是：

- 纵向：同一块被放在 y=0 与 y=50 → 纵向重复；
- 横向：同块被放在两趟 x → 横向重复；
- 其余 2800px 的真实图表：基准图只有一屏，**完全缺失**。

## 4. 根因排序（按影响）

1. **区域候选阈值**：`visW×visH ≥ 8% 视口` → 720×126 的代码块入选（占 14%）。
2. **引擎选择**：存在任何区域就优先 `page-regions`，**忽略「文档本身可滚」**。
3. **采集推进未校验**：垂直滚动 50px 内容不变，仅写日志，仍合成。
4. **横向多趟生成重复帧**：`scrollWidth > clipWidth` 时对同一内容截两次。
5. **嵌套去重失效**（`rect.right/bottom` undefined）使问题更易发生。

## 5. 正确的产品语义（供下一阶段）

- 文档可滚 + 最大区域 < 视口 50% → **文档引擎**（本例 1440 宽即如此，结果正确）。
- 区域模式仅当「主内容确实在容器里」：溢出 > 半屏、矩形 ≥ 视口 50%、且文档不可滚。
- 图形页（SVG 大图超出容器）→ **导出 SVG**（PoC C），而不是滚动截图。
- 任何「同一 clip + 不同 scroll 位置」的重复帧都必须被拦截。
