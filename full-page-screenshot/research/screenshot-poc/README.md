# screenshot-poc（研究目录，不参与生产构建）

本目录是 v3.0.1 失败后的**技术验证**成果，不加载进扩展、不被 `manifest.json` 引用。

```
poc-a-cdp/       CDP 原生全页截图（一次 captureScreenshot + 等高度稳定）
poc-b-stitch/    captureVisibleTab + 真实滚动 + 拼接（MV3 最小扩展）
                 └ replay.js  脱离浏览器复算合成过程
poc-c-svg/       SVG 内容边界识别 + 整图导出（矢量）
pocb-harness.js  PoC B 的证据采集脚本
evidence/        全部原始产物（PNG / SVG / evidence.json / replay.json）
```

运行方式与实测结果见 `docs/research/screenshot-poc-results.md`。

依赖（不随仓库分发）：`puppeteer-core`、`pngjs`，以及一个 Chrome / Chrome for Testing 可执行文件。
证据默认只落在本地（`evidence/`），不包含网页正文文本。
