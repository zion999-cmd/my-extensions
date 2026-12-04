# 证据

- `acceptance-result.json`：**v3.0.1 全量端到端验收**结果。
  由 `test/acceptance-e2e.js` 生成，含每条断言的名称、结果与实测数值。
- 关键数值摘录见 `docs/test-report.md`。

复跑（需要 puppeteer-core / pngjs 与 Chrome for Testing）：

```bash
export FPS_SRC=/path/to/my-extensions/full-page-screenshot
node "$FPS_SRC/test/acceptance-e2e.js"
```
