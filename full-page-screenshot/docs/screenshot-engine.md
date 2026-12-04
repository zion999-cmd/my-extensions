# 截屏引擎设计（v3.0.0）

本文记录 `full-page-screenshot` 从「靠参数试错」重写为分引擎架构的过程、根因与设计决策。

## 1. 为什么要重写

v2.x 的失败模式不是「参数不对」，而是架构上把两件不同的事混成了一件：

| 现象（用户实际反馈） | 真实根因 |
| --- | --- |
| 内容被放大、右侧被切 | 像素倍率与 `devicePixelRatio` 绑死，Retina 屏默认放大；同时横向溢出被 `overflow:hidden` 从 `scrollWidth` 里裁掉 |
| 超长页面底部缺失 | 主动用 DOM 扫描结果「收敛」截取高度，静默丢弃页面区域 |
| 全白图 | 把 `position:fixed; inset:0` 的 app shell 当成浮层隐藏了 |
| ChatGPT 之类 SPA 无法截取 | 用「展开容器 + 改祖先样式」的 hack 伪造长页，虚拟列表内容根本不在 DOM 里 |

结论：需要把「坐标」「探测」「截取」「合成」拆开，各自有明确契约。

## 2. 模块划分

```
src/layout-probe.js       只读探测：视口、文档滚动性、主滚动容器、渲染稳定、内容指纹
src/geometry.js           纯函数：分块计划、输出倍率、合成计划（可在 Node 跑）
src/cdp.js                CDP 生命周期、限速、超时、位图尺寸实测
src/cdp-engine.js         引擎 A：文档滚动 → clip 分块一次成型
src/scroll-engine.js      引擎 B：内部滚动容器 → 真实滚动逐屏截取
src/compositor → geometry.renderComposition  统一合成（单块/多块同一算法）
src/diagnostics.js        结构化诊断（可导出 JSON）
src/capture-controller.js 引擎选择、生命周期、异常与还原
background.js             薄路由：消息、PDF、可见区域、框选、角标
```

## 3. 引擎选择

```
probePage()  ──┬─ document.scrollable ────────────► cdp-blocks（不滚动页面，无接缝）
               ├─ primary 容器可滚（含 overflow:hidden） ► scroll-element（真实滚动）
               └─ 都不满足 ────────────────────────► cdp-blocks 单块
```

**关键决策：不再修改页面布局。** v2 会展开所有滚动容器、把 `position:fixed` 改成 `static`、
放开祖先的 `height/overflow`——这既破坏原页面，也永远处理不好虚拟列表。v3 改为：

- `cdp-blocks`：只做三件可逆小事（隐藏滚动条、暂停动画、可选隐藏浮层），不碰布局尺寸。
- `scroll-element`：**真实滚动**容器（`overflow:hidden` 的容器同样可以用脚本 `scrollTop` 滚动），
  每帧只截容器的可见矩形，按**实际** `scrollTop` 定位。

## 4. 滚动截取的时序

```
for 每个横向趟（容器内容比可见区宽时）:
  covered = 0; target = 0
  while true:
     scrollPrimary(target)            // 设置目标位置
     waitStable(180ms)                // 两帧 rAF + 超时兜底（后台标签不触发 rAF）
     state = readScroll()             // 读回实际 scrollTop / max / clientHeight
     clip  = 容器矩形 ∩ 当前视口       // 每帧重测，视口变化也能自愈
     fp    = frameFingerprint()        // 可见区内的文本/媒体统计
     若 actual > covered + 1  → 目标回退到 covered 重试（补缺口）
     若 连续 3 帧指纹不变      → 判定内容不再生成，中止并标记 incomplete
     capture(clip)                    // captureBeyondViewport:false，避免改变视口
     frames.push({ cssY: actual, cssHeight: clip.height, bitmap实测尺寸 })
     covered = max(covered, actual + clip.height)
     若 actual >= max 或 covered >= scrollHeight → break
     target = covered                  // 下一帧紧接上一帧，零重叠
```

**为什么必须按实际 `scrollTop` 定位**：容器可能因 `scroll-snap`、虚拟列表高度变化、
滚动被浏览器钳制而到不了计划位置。按计划位置拼接会产生错位/重复。

**为什么必须每帧重测尺寸**：实测发现截图过程中容器的 `clientHeight` 会变
（800 → 857，窗口被改大小 / 设备模拟掉线）。按旧尺寸取可见区会漏掉一段内容。

**为什么 `captureBeyondViewport:false`**：`true` 时 Chrome 会临时把布局视口改成 clip 尺寸，
`position:fixed` 的 app shell 会跟着重排，导致可见高度变化和内容错位。

## 5. 虚拟滚动 / 无限加载

虚拟列表只把视口附近的条目放进 DOM，滚过去的条目会被移除。v3 的处理：

1. 每帧计算「可见区内容指纹」（叶子文本数 + 字符数）。
2. 连续 3 帧指纹完全不变 → 判定「内容不再随滚动生成」，**中止**。
3. 中止时写入 `incomplete: { reason, atCssY, covered, contentHeight }`。
4. 预览页显示红色告警条：「本次截图不完整：… 已覆盖 8199 / 60000 px，这不是完整截图」。

这条是硬要求：**不允许把部分截图伪装成完整截图**。

## 6. 与旧版的对照

| 维度 | v2.3.3 | v3.0.0 |
| --- | --- | --- |
| 坐标 | 假定位图 = CSS×dpr | 每帧实测位图尺寸，反推像素比并写诊断 |
| 合成 | `Math.min(bitmap.width, width)` 裁源位图 | 完整源位图 → 目标矩形；单块/多块同一算法 |
| 高度 | DOM 扫描后静默缩短 | 不缩短；由引擎覆盖范围决定，缺口/不完整显式报告 |
| 页面改动 | 展开容器、改祖先 position/height/overflow | 只做可逆美化（滚动条/动画/浮层），不碰布局 |
| SPA | 展开容器，虚拟内容仍是空白 | 真实滚动 + 内容指纹判定 + incomplete 标注 |
| 诊断 | 一行尺寸文本 | 结构化 JSON（引擎、每块 clip/位图/滚动位置、缺口、降级原因），可导出 |

## 7. 仍存在的限制

- **横向 + 纵向同时超长**的面板：横向按容器可见宽度分趟，趟数多时较慢（每帧仍有 560ms 限速）。
- **会话过期**：诊断与图像只保留最近 3 个会话。
- **不可见区域**：标签页被切到后台时 Chrome 停止绘制，引擎会尝试拉回前台，失败则明确报错。
- 框选截图只在当前视口内有效。

---

# v3.0.1：保真与完整性整改

## 1. 真实反馈（v3.0.0 上线后）

1. **图像清晰度严重下降**
2. **左右分栏页面的左侧完全丢失**
3. **固定输入框在每个拼接区段重复出现**

同时确认：v3.0.0 的 71/71 自动化测试**不能**作为功能验收通过的依据 —— 测试断言的是
「输出宽 = 页面 CSS 宽（1:1）」，而这条断言本身就是错的。

## 2. 根因

### 2.1 清晰度：把「不放大」做成了「降到 1:1」

`Page.captureScreenshot` 的 `clip.scale` 决定**出图像素密度**：

| clip.scale | 位图宽（1000 CSS px 页面，Retina 2x） | 结果 |
| --- | --- | --- |
| 1 | 1000 px | 只有屏幕像素的一半 → **糊** |
| dpr (=2) | 2000 px | 原生密度 → 清晰 |

v3.0.0 为了「绝不放大」把 scale 恒定为 1，在 Retina 上等于主动丢掉一半像素。
`devicePixelRatio` **已经包含**浏览器页面缩放，因此 `captureScale = dpr` 即可，
不得再乘 `browserZoom`。

### 2.2 左侧丢失：合成时位图错配

`planComposition` 的 `frameIndex` 是它在**自己排序后**数组里的下标，而渲染端用
「按 cssY 排序」的另一份数组去取位图 —— 两份顺序不同（左栏 cssX=0、右栏 cssX=420，
按 cssY 排序时次序会变），于是左右栏的位图被互换/覆盖。

修复：每帧带稳定 `id`，`planComposition` 原样透传 `frameId`，渲染端按 id 取位图。
**这是「左侧内容完全消失」的直接原因**。

### 2.3 固定元素重复：滚动引擎没有执行 hideFixed

v3.0.0 的区域引擎（当时的 scroll-engine）根本没有调用 `prepareCapture({hideFixed})`，
所以每一帧都把固定顶栏/底栏拍了进去；而 cdp-blocks 又在**第一块就把固定元素隐藏了**，
导致固定元素一次都不出现（T03 实测 0 次）。

修复：统一策略 ——
1. 基准图（块 0）**保留**固定元素；
2. 采集滚动帧/后续块时隐藏固定元素；
3. 合成最后按 `extractCss` 从基准图**补画一次**固定顶部与固定底部。

### 2.4 页面区域模型（左侧、静态栏）

v3.0.0 只截 `primary scroller` 的矩形，输出宽度退化成容器宽度。v3.0.1 改为：

```
PageViewport   页面尺寸（宽度 = max(scrollWidth, DOM 内容右沿)）
ScrollRegion   所有可滚/被裁容器（左右分栏各一个，去重嵌套）
FixedRegion    固定元素（顶部/底部各补画一次）
StaticRegion   其余静态内容（由整页基准图承载，只出现一次）
```

合成画布高度 = `max(区域顶部 + 该区域展开高度) + 底部固定区`，
每个区域按**自己的 x 偏移**摆放，纵向按**实际 scrollTop** 摆放。

### 2.5 虚拟滚动误判

v3.0.0 用「可见区元素数 + 字符数」相等就判定内容不再生成 → 节点复用场景误判。
v3.0.1：**不再因此中止**。只有滚动到上限或达到 MAX_STEPS（资源保护）才停，
未覆盖完则 `incomplete`。

### 2.6 末帧越界

区域底部可能超出视口（容器比可视区高）。v3.0.0 只用视口内的 clip，最后一条
永远缺 `clientHeight - clipHeight`（实测 T04 差 43px、T05 差 257px）。
v3.0.1：末帧在必要时用 `beyondViewport: true` 越界采集一次，并记入诊断。

## 3. 与 v3.0.0 的差异清单

| 项 | v3.0.0 | v3.0.1 |
| --- | --- | --- |
| 输出密度 | 恒 1:1（Retina 上糊） | = 实测原生位图比（Retina 2x / 3x），只在超预算时降采样并披露 |
| clip.scale | 1 | `dpr`（不乘 zoom） |
| 合成帧映射 | 按下标（会错配） | 按稳定 `id` |
| 布局 | 只截 primary 容器 | 整页基准 + 多区域，宽度不退化 |
| 固定元素 | 区域引擎完全不处理 | 基准保留一次 + 帧内隐藏 + 合成补画 |
| 虚拟列表 | 摘要相同即中止 | 不中止；达到上限才停并标 incomplete |
| 末帧 | 视口内截取（差一条） | 必要时越界采集 |
