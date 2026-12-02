# 页面二维码识别 · Chrome 扩展

识别当前网页上的二维码：扫描页面图片与画布，支持跨域（CDN）图片、深层扫描所有帧、
以及直接在页面上框选一块区域识别。纯本地离线解码，不联网、不上传任何内容。

![icon](icons/icon128.png)

## 安装（开发者模式加载）

1. 打开 `chrome://extensions/`（Edge 为 `edge://extensions/`）
2. 右上角打开「开发者模式」
3. 点「加载已解压的扩展程序」，选择本目录（`page-qr-scanner`）
4. 建议把扩展固定到工具栏，点图标即用

> 本地 `file://` 页面需在扩展详情页里打开「允许访问文件网址」。

## 使用

| 操作 | 说明 |
| --- | --- |
| **扫描本页** | 打开弹窗即自动扫描：当前视口内的 `<img>`、`<canvas>`。约 3 秒内完成。 |
| **深度扫描** | 扫全部图片（含视口外）、子 iframe、CSS 背景图，上限约 260 个元素。 |
| **框选区域** | 在页面上拖拽框选任意一块区域（含视频画面、截图、SVG 渲染结果），Esc 取消。 |
| **跨域图片** | 右上角开关。CDN 上的图片受同源策略限制，页面里读不出像素，需授权后由扩展后台代理下载解码。 |

识别结果按内容去重，每条可「复制」「打开链接」「定位」（在页面上高亮对应二维码位置）。
工具栏图标会显示本次识别到的二维码数量。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `activeTab` | 点击图标时临时获得当前标签页的注入/截图权限，不常驻。 |
| `scripting` | 注入扫描脚本与框选覆盖层。 |
| `<all_urls>`（**可选**） | 仅在用户主动开启「跨域图片」后才申请，用于下载并解码 CDN 上的图片。 |

不申请 `tabs`、`storage` 等多余权限；解码全部在本地完成。

## 工作原理

```
popup ──SCAN_TAB──▶ service worker
                      │ 1. chrome.scripting.executeScript(files: lib/jsQR.js + inject/scan.js)
                      │    → 页面侧：枚举图片/画布、可见性排序、canvas 取像素、jsQR 解码
                      │    → 跨域图片读不出像素时返回 pending 列表
                      │ 2. pending：SW 用 fetch 取图 → OffscreenCanvas → jsQR 解码
                      ▼
                   results（去重、按位置排序）──▶ popup 渲染；action 角标

框选：popup ──START_REGION──▶ 注入 inject/region.js（页内拖拽选框）
      region.js ──REGION_SHOT──▶ SW：captureVisibleTab → 按 DPR 换算裁剪 → 解码 → 页内面板展示
```

要点：

- **降采样**：大图先缩到 1200px 长边解码，失败再按原尺寸（≤2600px）重试 —— 兼顾速度与
  「大图里的小码」。
- **白底铺底**：透明 PNG 先铺白底，避免 alpha 被当成黑色导致解码失败。
- **反色兼容**：`inversionAttempts: "attemptBoth"`，深色主题下白码黑底也能识别。
- **零远程代码**：`lib/jsQR.js` 是随扩展打包的 jsQR 1.4.0，无网络依赖。

## 已知限制

- 仅识别**像素可读**的位图：内联 `<svg>` 矢量二维码、视频流中的码（除非用「框选区域」）、
  未加载的懒加载图片（先滚动使其加载再扫描）不在覆盖范围内。
- 跨域图片未授权时会被跳过（弹窗会提示数量）。
- 受浏览器保护的页面（`chrome://`、扩展商店、部分需登录的 `file://` 页面）无法注入脚本。

## 自测页面

```bash
open test/test-page.html
```

页面里有 9 个场景（普通图、中文、90px 小码、反色、2560×1440 大图里的小码、canvas、
背景图、跨域 CDN 图、iframe 内的码），可用于验证各条链路。

## 目录结构

```
manifest.json          MV3 清单
background.js          Service worker：注入调度、跨域取图解码、截图裁剪、高亮、角标
popup.html/.css/.js    弹窗 UI
inject/scan.js         页面侧扫描器（注入到隔离世界，返回可序列化报告）
inject/region.js       页内框选覆盖层 + 结果面板
lib/jsQR.js            jsQR 1.4.0（本地打包）
icons/                 16/32/48/128 图标
test/                  自测页面与二维码素材
```

## 许可

MIT —— 随便转发、修改、商用，保留版权声明即可。详见仓库根目录 [../LICENSE](../LICENSE)。
