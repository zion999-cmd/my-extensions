# 诊断与 Replay（P0-06）

## 1. 记录内容

每次截图生成独立 `sessionId`，`src/diagnostics.js` 采集：

| 分类 | 字段 |
| --- | --- |
| 环境 | `extensionVersion`、`chromeVersion`(UA)、`startedAt/finishedAt` |
| 页面 | `tab.url`（已剥离 query/hash）、`tab.title`（截断 120 字） |
| 坐标 | `coordinateSystem`：cssWidth/Height、outScale、dpr、zoom、boundedBy、measuredPixelScale |
| 结构 | `structure`：视口、document 是否可滚、主容器 rect/scrollHeight/clientHeight、候选容器数 |
| 引擎 | `engine`、`engineReason`（为什么选它） |
| 计划 | `plan[]`：每块的 cssY / cssHeight / scale |
| 实际 | `frames[]`：`clip`、实测 `bitmap`、`actualScrollTop/Left`、`plannedScrollTop`、内容指纹、耗时 |
| 合成 | `composition`：canvas 尺寸、op 数、gaps、overlaps、notes、覆盖高度 |
| 结果 | `output`：宽高/字节；`coverage`：covered vs contentHeight |
| 降级 | `degradation[]`：原因 + 上下文（画布预算、视口变化、比例异常…） |
| 异常 | `errors[]`：message + 前 6 行堆栈 |
| 计时 | `timings`：probe / captureBlocks / scrollCapture / compose / total |

**隐私**：不记录正文文本、Cookie、请求头。URL 只保留 origin+pathname。
位图默认不写入 JSON（可选 `includeBitmaps`）。

## 2. 导出

预览页右上角「诊断 JSON」按钮 → `chrome.runtime.sendMessage({type:"EXPORT_DIAGNOSTICS"})`
→ 下载 `<页面标题>-<时间戳>.diag.json`。

测试内可直接取：`globalThis.__fps.getDiagnostics(sessionId)`。

## 3. Replay（脱离浏览器）

`src/geometry.js` 的所有函数是纯函数，不依赖 DOM / Canvas：

```bash
node --test test/unit/geometry.test.mjs     # 9 条断言
```

Replay 语义：把诊断里的 `frames[]`（cssY/cssX/cssHeight/cssWidth/bitmap 尺寸）喂回
`planComposition()`，应当复算出与 `composition` 完全一致的
`canvasW/canvasH/ops/gaps/overlaps`。`renderComposition` 才需要 Canvas，
因此「几何/合成决策」可以在 Node 里脱离浏览器验证，「像素结果」在浏览器里验证。

## 4. 常见诊断模式

| 诊断现象 | 含义 | 处理 |
| --- | --- | --- |
| `gaps` 非空 | 帧之间缺一段 | 引擎会先尝试补跳，仍失败则记入 `degradation` |
| `overlaps` 非空 | 两帧覆盖重叠 | 正常（滚动被钳制时），按实际位置摆放，重叠区一致 |
| `measuredPixelScale ≠ 1` | 位图密度高于 CSS | 正常（Retina/zoom），合成按比例映射，不裁切 |
| `boundedBy: pixels/area` | 超预算已等比缩小 | 预览页标注实际倍率 |
| `incomplete` 非空 | 内容未覆盖完（虚拟列表/无限加载） | 预览页红条告警，禁止当作完整截图 |
| `degradation: 视口变化` | 截图过程中窗口尺寸变了 | 引擎按新尺寸续截 |
