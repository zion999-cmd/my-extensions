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
