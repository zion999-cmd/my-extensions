# PoC 结果与技术选型建议

三个独立 PoC 位于 `research/screenshot-poc/`（**不改动生产引擎**），
证据（PNG / SVG / JSON / replay 报告）在 `research/screenshot-poc/evidence/`。

## PoC A：CDP 原生全页截图

脚本：`poc-a-cdp/poc.js <url>`；一次 `Page.captureScreenshot({captureBeyondViewport:true, clip:整页})`。

| 用例 | 输出 | 位图 | 耗时 | 结论 |
| --- | --- | --- | --- | --- |
| GitDiagram（等高度稳定 4.1s 后） | 1440×3542 | 1440×3542（SHA `98c449d2bd6275ec`） | 349ms | ✅ 完整、无重复 |

关键发现：**必须等文档高度稳定**。高度时间线 `900 → 2816 → 3542`；
过早截图只能拿到一屏（第一次实验即为此，`record.json` 有原始记录）。

限制：
- 超过 16384 设备像素需分块（v3.0.x 已实测：超出会从第 0 行重复）。
- `captureBeyondViewport` 会临时改变布局视口，`position:fixed` 外壳可能重排（实测 clientHeight 800→857）。

## PoC B：captureVisibleTab + 真实滚动 + 拼接

扩展：`poc-b-stitch/`（MV3，最小实现，仅暴露 `__pocB.run`）；harness：`pocb-harness.js`。

| 用例 | 输出 | 帧数 | 重复帧(SHA) | 缺口 | 说明 |
| --- | --- | --- | --- | --- | --- |
| long-page（8884px） | 1440×8884 | 10 | 0 | 0 | ✅ |
| GitDiagram | 1440×3542 | 4 | 0 | 0 | ✅（等渲染完成后） |
| two-pane（app shell） | 1440×900 | 1 | 0 | 0 | ⚠️ 只截到首屏 —— 文档不可滚，PoC B 的纯文档滚动无法覆盖内部容器 |

每帧证据：`requestedY` / `actualY` / 位图 `w×h` / `bytes` / `sha`；合成记录 `ops[]` 含 `src/dest/scrollY/sha`。

**Replay（脱离浏览器）**：`poc-b-stitch/replay.js <evidence.json>`

```
long-page  : ok=true  frames=10  covered=8884/8884  gaps=0  reused=0
gitdiagram : ok=true  frames=4   covered=3542/3542  gaps=0  reused=0
two-pane   : ok=true  frames=1   covered=900/900    gaps=0  reused=0
```

Replay 规则（重要）：当**同一 SHA 的位图被用于多个不同 `scrollY`** 时判为失败
（像素相同但滚动位置不同 = 该处内容没有随滚动变化）。这条规则能直接抓住
v3.0.1 在 GitDiagram 窄窗口下的重复合成。

## PoC C：SVG 图形边界识别与整图导出

脚本：`poc-c-svg/poc.js <url>`。流程：选最大且子节点最多的 `<svg>` → `getBBox()` 取**未裁剪**内容边界
→ 克隆并内联计算样式 → 用内容 bbox 改写 `viewBox/width/height` → 序列化为独立 SVG → 2x 栅格化。

| 指标 | 值 |
| --- | --- |
| 元素数 | 795 |
| 原 viewBox | `23.757 4 1440.417 3282.016` |
| 内容 bbox | `31.757 12 1424.417 3266.016` |
| 导出 SVG | 439,635 B（SHA `ab111187a168db49`） |
| 导出 PNG（2x） | 2881×6565，972,935 B（SHA `d7421bc64beaca11`） |
| 结果 | ✅ 整图完整、矢量、可缩放、无裁剪 |

限制：
- 只对 **SVG** 有效；Canvas 图形无法通用导出（需站点自身提供导出接口）。
- 内联计算样式是近似（字体需系统可用，否则文字换字体）。
- 依赖 `getBBox()`，不支持跨 document 的 `<use>` 外链。

## 4. 技术选型建议

| 场景 | 建议方案 | 依据 |
| --- | --- | --- |
| 普通长文档 | **CDP 分块**（PoC A）+ 原生像素密度 | 349ms/3542px，零接缝；实测无重复 |
| 内部滚动 / SPA | **visible-tab 真实滚动**（PoC B）**或** CDP + 区域滚动，但**必须先修区域选择规则** | PoC B 在 two-pane 只拿到 1 屏，说明必须识别容器 |
| 图表页（SVG） | **导出 SVG**（PoC C）为第一优先；截图作为降级 | 795 元素整图导出成功，截图在窄窗口下失败 |
| 虚拟滚动 | 真实滚动 + 显式 `incomplete` 标注 | 内容不在 DOM，无法一次成型 |
| ChatGPT 长对话 | **仍待人工验收** | 本环境不可登录 |

### 具体到本仓库的三步走

1. **P0（必须）**：修 Proposal §4 的 7 个缺陷，尤其是
   ① 区域选择规则（文档可滚时优先文档引擎；区域需 ≥50% 视口且溢出 > 半屏）、
   ② 每帧校验「滚动位置推进 + 内容变化」，阻止「同一 clip 多坐标」合成、
   ③ 诊断全量落盘。
2. **P1**：把 PoC A/B 的采集路径产品化（保留我们自己已有的 `frameId` 稳定映射与 `incomplete` 语义）。
3. **P2**：为「单一大 SVG」页面提供「导出 SVG」入口（PoC C），并在 UI 说明它优于截图。

不建议整体替换为 OpenScreenShot 代码：其区域规则值得移植（MIT，可复用），
但其编辑/存储体系与本扩展目标不同，引入成本高于收益。

## 5. 复跑方式

```bash
# PoC A（需要 puppeteer-core）
NODE_PATH=/path/to/node_modules node research/screenshot-poc/poc-a-cdp/poc.js https://gitdiagram.com/zion999-cmd/forge-pulse
# PoC B（扩展 + harness）
POC_DIR=research/screenshot-poc FPS_SRC=. NODE_PATH=/path/to/node_modules node pocb-harness.js
# Replay（不需要浏览器）
node research/screenshot-poc/poc-b-stitch/replay.js research/screenshot-poc/evidence/poc-b/gitdiagram/evidence.json
# PoC C
NODE_PATH=/path/to/node_modules node research/screenshot-poc/poc-c-svg/poc.js https://gitdiagram.com/zion999-cmd/forge-pulse
```
