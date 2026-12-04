# 整页截屏

把超长网页输出成**一整张**长图：**保留原生像素密度**（不放大、不降采样）、无接缝；
文档类页面走 CDP 原生一次渲染，内部滚动容器为实验性路径。另可导出**一整页**矢量 PDF。

![icon](icons/icon128.png)

> **阶段 2 已实现：普通文档走 CDP 原生整页；内部滚动容器走二维真实滚动
> （横向 / 纵向 / 横纵组合、多区域独立采集、固定元素各一次）。**
> 虚拟列表只采集已渲染内容（未覆盖完会明确标注）；ChatGPT 待人工验收。
>
> **v3.0.0：截屏引擎重写为分模块架构。**
> 设计与根因 → [docs/screenshot-engine.md](docs/screenshot-engine.md) ·
> 坐标约定 → [docs/coordinate-system.md](docs/coordinate-system.md) ·
> 诊断字段 → [docs/capture-diagnostics.md](docs/capture-diagnostics.md) ·
> 测试证据 → [docs/test-report.md](docs/test-report.md)

## 引擎与架构

```
探测（只读，页面区域模型）  →  选引擎  →  截取  →  归一化合成  →  诊断
                                ├─ cdp-blocks：文档可滚且无独立容器 → clip 分块一次成型
                                └─ page-regions：整页基准 + 每个滚动区域真实滚动 + 固定元素补画
```

页面区域模型：`PageViewport / ScrollRegion（可多个，左右分栏各一个）/ FixedRegion（顶部·底部各一次）/ StaticRegion（只出现一次）`。

- **原生清晰度**：输出像素密度 = 屏幕实测原生位图密度（Retina 就是 2x/3x），既不放大也不主动降采样；
  仅在超出画布/内存预算时等比缩小，并在预览页标注。
- **不改页面布局**：不展开滚动容器、不改祖先 `position/height/overflow`；只做可逆的滚动条 / 动画 / 浮层处理。
- **不静默裁剪**：覆盖不全时输出 `incomplete`，预览页红条告警，禁止当作完整截图。
- **可诊断**：每次截图生成结构化 JSON（引擎选择原因、稳定采样时间线、clip 与实测位图尺寸、缺口、降级原因）。
- **可复算**：`test/tools/image-replay.js` 能读取原始帧 + 合成计划，重放并**逐像素**比对输出。

## 安装

1. `chrome://extensions/` → 开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选本目录（`full-page-screenshot/`）
3. 固定到工具栏，点图标使用

> 首次安装会提示「读取您的调试信息」——整页渲染走的是 Chrome DevTools 协议
> （`Page.captureScreenshot` / `Page.printToPDF`）。截图时顶部会出现「正在调试此浏览器」提示条，
> 这是 Chrome 的规定，属正常现象。

## 使用

| 按钮 | 说明 |
| --- | --- |
| **截取整页** | 输出整张长图，原生像素密度。文档滚动页面分块一次成型；SPA / app shell 走「整页基准 + 区域真实滚动」 |
| **导出 PDF** | **一整页**矢量 PDF，文字可选中 / 可搜索 |
| **可见区域** | 只截当前视口（1:1） |
| **框选区域** | 页内拖拽选框截取 |

选项：

- **输出格式**：PNG（无损，默认）/ JPEG 95 / JPEG 85 / JPEG 75 —— 压缩质量，与尺寸无关。
- **隐藏固定浮层**：对话框 / 吸顶导航 / 悬浮按钮。**占满视口的 app shell 永不隐藏**。

预览页：保存 PNG / 另存 JPEG / 复制图片 / 原始尺寸 / **诊断 JSON**；PDF 则为保存 PDF / 打印。

## 什么时候会看到告警

| 告警 | 含义 | 怎么处理 |
| --- | --- | --- |
| 红色「本次截图不完整」 | 页面是虚拟滚动（聊天窗口 / 信息流），滚过去的内容不在 DOM 里 | 用「框选区域」分段截，或接受部分内容 |
| 黄色「已裁掉底部 N px」 | 页面底部是空白填充（懒加载占位） | 正常，无需处理 |
| 「已按画布上限缩小」 | 页面上亿像素，超出画布预算 | 需要矢量清晰度请用「导出 PDF」 |
| 黄色「注意：页面内容可能位于未识别的滚动容器中」 | 文档不可滚且无达标主容器 | 用「框选区域」指定范围 |
| 红色「本次截图不完整」 | 虚拟列表只渲染视口附近内容 | 用「框选区域」分段截 |

## 权限

| 权限 | 用途 |
| --- | --- |
| `activeTab` | 点击图标时临时获得当前标签页的注入 / 截图权限 |
| `scripting` | 注入探测、滚动、进度气泡、框选覆盖层 |
| `storage` | 记住输出格式与浮层开关 |
| `clipboardWrite` | 预览页「复制图片」 |
| `debugger` | CDP 截图 / PDF（就是 DevTools 那条通道） |

## 自测

```bash
# 纯函数（坐标体系 / 合成几何，Node 可跑，无需浏览器）
node --test test/unit/geometry.test.mjs

# 浏览器里看效果
open test/bench.html          # 基准页：标尺 + 连续编号 + 左右边界 + END 标记
open test/long-page.html      # 超长页面
open test/inner-scroll.html   # 内部滚动容器
open test/two-pane.html       # 左右独立滚动
open test/app-shell-wide.html # app shell + 横向溢出被 hidden 藏住
open test/virtual-list.html   # 虚拟列表（60000px 容器，仅渲染视口附近）
```

## 已知限制

- **虚拟滚动的内容在 DOM 里不存在**，一次成型最多截到已渲染部分；扩展会中止并标注不完整。
- 框选只在当前视口内有效。
- 截图期间切走标签页：Chrome 会停止绘制；扩展会尝试拉回前台，失败则明确报错而不是白图。
- 会话（图像 + 诊断）只保留最近 3 次。

## 许可

MIT —— 随便转发、修改、商用，保留版权声明即可。详见仓库根目录 [../LICENSE](../LICENSE)。
