# 整页截屏

截取超长网页的**完整长度**截图：自动滚动逐屏拍照，在内存里拼成一整张图，再在预览页保存 PNG/JPG
或直接复制到剪贴板。另外也支持「可见区域」「框选区域」两种快捷方式。

> Chrome 只提供 `captureVisibleTab`（截当前可见区域），没有整页截图 API。所以这里用
> **滚动 + 拼接**：不依赖物理屏幕大小。

![icon](icons/icon128.png)

## 安装

1. `chrome://extensions/` → 开启「开发者模式」
2. 「加载已解压的扩展程序」→ 选本目录（`full-page-screenshot/`）
3. 建议固定到工具栏

## 使用

| 操作 | 说明 |
| --- | --- |
| **整页截取** | 从页面顶部滚到底，逐屏截图后拼接。15 屏的页面约 10 秒（Chrome 限制每秒最多 2 次截图）。 |
| **可见区域** | 只截当前视口，秒出。 |
| **框选区域** | 在页面上拖拽选框，松手即截；Esc 取消；选框会实时显示尺寸。 |

预览页（新标签页打开）里：**保存 PNG / 保存 JPG / 复制图片 / 原始尺寸切换**，
文件名自动取自页面标题（已清洗非法字符），快捷键 `⌘/Ctrl+S` 保存、`⌘/Ctrl+C` 复制图片。

### 选项

- **隐藏固定/吸顶元素**（默认开）：截图时先保留首屏的真实导航栏，**第一屏截完后**再把 `fixed`/`sticky`
  元素隐藏——这样既保留真实观感，又不会让顶栏在每一屏重复出现一次。
- 截完后页面滚动位置、scroll-behavior、临时样式全部还原。

## 实现要点

```
popup ──START_CAPTURE──▶ service worker
                          │ 1. activateTab（确保是活动页，否则位图与视口尺寸对不上）
                          │ 2. 注入 pageMetrics → pagePrep（隐藏滚动条、关平滑滚动）
                          │ 3. 预滚动到底再回顶：触发懒加载 / IntersectionObserver
                          │ 4. 按视口高度逐屏 scrollTo → 等两帧 → captureVisibleTab（限速 560ms）
                          │    第 1 屏截完后再注入 hideFixedElements（避免顶栏重复）
                          │ 5. OffscreenCanvas 拼接（大图自动降采样）
                          ▼
                        viewer.html?s=<id>  ← 新标签页，通过 port 分块接收 PNG
```

踩过的坑（都已在代码里处理，测试里钉住）：

| 坑 | 现象 | 处理 |
| --- | --- | --- |
| `captureVisibleTab` 限速 | 太快的截图返回旧帧 | 每屏间隔 ≥560ms |
| 固定顶栏 | 每屏都出现一次顶栏 | 首屏后隐藏，测试断言「后续屏 0 处出现顶栏」 |
| 懒加载 | 未进入视口的图片是空白 | 预滚动一遍触发，再正式截 |
| 进度气泡 | 气泡被拍进截图 | 拍照前隐藏，两帧后再拍 |
| 超长页面 | canvas 尺寸/面积超限 | 自动降采样到 30000px / 2.68 亿像素以内，屏数上限 120 |
| 后台标签的比例 | 位图 756px 而视口报告 800px | 截图前激活标签页；比例以「位图/视口」实测值为准 |
| port 传图 | 500KB+ 的 `data:` URL 赋给 `img.src` 报 `ERR_INVALID_URL` | 改传 base64 载荷 → Blob → `URL.createObjectURL` |
| 分块切在 `data:` 前缀 | `atob` 报 InvalidCharacterError | SW 只发 base64 载荷，mime 单独放 meta |
| 后台标签丢 port 消息 | 预览页永远「正在接收…」 | 可见才连接 + 掉线重连 + 手动「重新加载图片」 |

## 自测

```bash
open test/long-page.html   # 也可以 index.html 打开，但扩展功能需在扩展页里
```

`test/long-page.html` 是给自动化用的：13 条已知色带（可按坐标逐像素校验拼接无错位/无重复）、
一条吸顶红栏（验证隐藏策略）、一个懒加载块（验证预滚动）、以及 `test/short-page.html`（单屏场景）。

## 限制

- `chrome://`、扩展商店等页面无法注入脚本，也就无法截图。
- 逐屏拼接对**正在播放动画/视频**的区域会留下横向错缝——拼接本质上是不同时刻的画面。
- 页面上高度依赖 `position: fixed` 的浮层（弹窗、悬浮按钮）首屏会被保留，后续屏被隐藏，
  这是有意的取舍。
- Chrome 每次截图哑光 2 次/秒，越长的页面越慢（这是 Chrome 的硬限制，不是实现缺陷）。

## 目录结构

```
manifest.json      MV3（activeTab + scripting + storage + clipboardWrite）
background.js      截图编排：激活标签、预滚动、逐屏拍照、拼接、会话管理
popup.html|css|js  弹窗：整页 / 可见区域 / 框选 + 选项
inject/region.js   页内框选覆盖层（实时显示选区尺寸）
viewer.html|css|js 预览页：分块接收 → Blob → 保存/复制/原始尺寸
test/              自测长页面与短页面
```

## 许可

MIT —— 随便转发、修改、商用，保留版权声明即可。详见仓库根目录 [../LICENSE](../LICENSE)。
