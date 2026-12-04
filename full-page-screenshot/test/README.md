# 测试与验收

## 1. 纯函数（无需浏览器）

```bash
node --test test/unit/geometry.test.mjs
```

9 条断言：输出倍率不放大、分块计划、单块/多块输出一致、不裁切源位图、
高密度位图按比例映射、缺口/重叠检出、超限抛错、横向多趟、位图比例校验。

## 2. 端到端（真实 Chromium）

需要 `puppeteer-core` 与 `pngjs`，以及一个 Chrome / Chrome for Testing 可执行文件：

```bash
# 在一个临时目录装依赖（仓库本身不带 node_modules）
mkdir -p /tmp/fps-run && cd /tmp/fps-run && npm i puppeteer-core pngjs

# 指向本仓库扩展目录
export FPS_SRC=/path/to/my-extensions/full-page-screenshot
export CHROME_PATH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"   # 可选

node "$FPS_SRC/test/acceptance-e2e.js"          # 完整矩阵（DPR 1/1.5/2 × zoom 80/100/125/150%），约 6 分钟
node "$FPS_SRC/test/acceptance-e2e.js" --quick   # 仅 dpr 1/2 × zoom 100%
node "$FPS_SRC/test/functional-regression.js"    # 可见区域 / PDF / 预览页 / 诊断按钮
```

结果写入 `/tmp/fps-run/../acceptance-result.json`（脚本内为固定路径 `/tmp/qr-test/acceptance-result.json`，
可按需修改）。仓库内的 `test/evidence/acceptance-result.json` 是最近一次全量运行的结果。

脚本会把扩展复制到 `/tmp/fps-accept` 并追加 `host_permissions`（仅测试副本），
**不改动仓库内的 manifest**。

## 3. 基准页

`test/bench.html?rows=N&w=W`：

- 顶部横向标尺（每 100px）、左侧纵向标尺
- 每行 200px：左边界绿条 `rgb(0,200,0)`、右边界品红条 `rgb(255,0,255)`、
  120×120 的 swatch（颜色由行号确定性推导，测试端可复算）、行号文本
- 底部唯一的 `END-OF-PAGE-9182` 斜纹标记

断言方式：逐行采样 swatch 颜色（检缺失/重复/错序）、swatch 高度（检拉伸）、
左右边界条（检裁切）、END 图案（检底部丢失）、输出宽 = 页面 CSS 宽（检放大）。

## 4. 其他页面

| 文件 | 用途 |
| --- | --- |
| `long-page.html` | 超长文档滚动页（8884px，含吸顶栏与懒加载块） |
| `inner-scroll.html` | 页面本身不滚、内容在内层容器 |
| `two-pane.html` | 左右两栏各自独立滚动 |
| `app-shell-wide.html` | app shell + 横向溢出被 `overflow:hidden` 藏起来 |
| `virtual-list.html` | 虚拟列表（容器 60000px，仅渲染视口附近） |
| `lazy-images.html` | `loading="lazy"` 图片 |
| `tall-page.html?h=40000` | 超出单块限制 |
| `text-sample.html` | 文字尺寸基准（用于证明「无放大」） |
