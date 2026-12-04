# 坐标体系（P0-01）

## 1. 概念定义

| 名称 | 定义 | 出现在哪 |
| --- | --- | --- |
| **CSS px** | 页面布局单位。`getBoundingClientRect()`、`window.innerWidth`、CDP `clip` 参数都是这个单位 | 探测、clip、合成目标 |
| **DIP** | 设备无关像素，等同于 CSS px（1:1 映射），本文不单独使用 | — |
| **device px** | 物理像素 = CSS px × DPR × zoom | 显示器、surface 上限 |
| **bitmap px** | **实际截到的位图尺寸**。Chrome 可能给得比 cssPx×dpr 更大/更小 | 合成时的源尺寸 |
| **DPR** | `window.devicePixelRatio`，已包含浏览器 zoom 的影响 | 诊断字段 |
| **zoom** | 浏览器页面缩放。注意 `outerWidth/innerWidth` 在设备模拟下不可靠，只能作参考 | 诊断字段 `zoom` |
| **outputScale** | 输出倍率。**本引擎恒为 1**（输出 = CSS px），仅在超出画布预算时 < 1（等比缩小） | `geometry.resolveOutputScale` |

## 2. 三条铁律

1. **不假设位图尺寸**。每块截图后立刻用 `createImageBitmap` 解码，得到真实
   `bitmapWidth/bitmapHeight`，并用 `bitmapWidth / cssWidth` 反推实测像素比，
   与期望值的偏差 > 2% 时写入诊断 `degradation`。
2. **clip 单位是 CSS px**。`clip.scale` 恒为 1（或预算缩小时 < 1）。
   `clip.width = 页面 CSS 宽`，不是设备像素宽。
3. **不放大**。`outputScale ≤ 1` 是代码层面的硬约束（`resolveOutputScale` 里 `Math.min(1, ...)`）。

## 3. 换算关系（实测确认）

```
bitmapPx ≈ cssPx × clip.scale × (devicePxPerCssPx / 1)      // Chrome 内部取舍，必须实测
outputPx  = cssPx × outputScale                              // outputScale ≤ 1
```

实测数据（`test/unit` + 验收矩阵）：

| 环境 | 页面 CSS 宽 | clip.scale | 输出宽 |
| --- | --- | --- | --- |
| dpr=1, zoom=100% | 1500 | 1 | 1500 |
| dpr=2, zoom=100% | 1500 | 1 | 1500（**不放大**） |
| dpr=1, zoom=80% | 1875 | 1 | 1875 |
| dpr=1.5, zoom=150% | 1200 | 1 | 1200 |

> 注意：dpr=2 时位图可以是 3000px 宽，但合成阶段会按比例映射回 1500px 输出，
> 源位图**不裁切**（见 `planComposition` 的 `src` 全宽约束）。

## 4. 横向溢出

`overflow:hidden` 的 app shell 会把横向溢出从 `documentElement.scrollWidth` 和
`Page.getLayoutMetrics().cssContentSize` 中一起裁掉 —— 这两者都只等于视口宽，
用它截取就是「只截到一半」。

v3 的处理：

- 文档引擎：宽度 = `max(cssContentSize.width, scrollWidth, DOM 内容右沿)`。
- 容器引擎：若 `el.scrollWidth > el.clientWidth`，按容器可见宽度开**横向多趟**，
  每趟用 `scrollLeft`，合成时按 `cssX` 摆放，画布宽按最大右沿扩展。

## 5. 画布与内存预算

`geometry.LIMITS`：

| 限制 | 值 | 依据 |
| --- | --- | --- |
| 单边 | 65000 px | Chrome canvas 上限约 65535 |
| 面积 | 2.6 亿 px | Chrome 上限约 2.68 亿 |
| 输出像素 | 1.2 亿 px | 编码耗时与内存 |
| CDP 单块设备像素高 | 8192 | 实测 16384 附近会慢到 12s/块 |

超限时 `resolveOutputScale` **等比缩小**并记录 `boundedBy`（dimension / area / pixels），
`planComposition` 在仍超限时**抛错**而不是裁剪。
