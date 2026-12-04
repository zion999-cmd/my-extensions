# my-extensions

我写过的 Chrome 扩展集合。**一个仓库，多个扩展**，每个扩展一个独立目录、可单独加载运行，
互不依赖（各自的 `manifest.json` 就在子目录根部）。

## 扩展列表

| 扩展 | 目录 | 功能 | 权限 |
| --- | --- | --- | --- |
| 页面二维码识别 | [`page-qr-scanner/`](page-qr-scanner/) | 扫描网页上的二维码：页面图片 / 画布 / 跨域 CDN 图 / 深度扫描 iframe 与背景图 / 页面内框选区域识别 | `activeTab`、`scripting`（跨域解码需可选授权 `<all_urls>`） |
| TOTP 验证码生成器 | [`totp-authenticator/`](totp-authenticator/) | 本地多账号两步验证码：otpauth 链接 / 手输密钥 / 二维码截图导入，常驻倒计时刷新，TOTP 与 HOTP，备份导入导出 | `storage`、`clipboardWrite` |
| 整页截屏 | [`full-page-screenshot/`](full-page-screenshot/) | 超长网页输出**一整张** 1:1 长图：双引擎（文档分块 / 容器真实滚动）、不放大、不静默裁剪、结构化诊断；支持可见区域 / 框选 / 整页 PDF | `activeTab`、`scripting`、`storage`、`clipboardWrite`、`debugger` |

> 新扩展请追加到上表，并在目录内自带一份 `README.md`（安装、用法、权限、限制）。

## 安装（开发者模式）

任选一个子目录加载即可：

1. 打开 `chrome://extensions/`（Edge 为 `edge://extensions/`）
2. 右上角开启「开发者模式」
3. 点「加载已解压的扩展程序」，选择对应的**子目录**（例如 `page-qr-scanner/`），
   ⚠️ 不是仓库根目录 —— 根目录没有 `manifest.json`
4. 建议固定到工具栏

## 目录约定

```
<extension-name>/
├── manifest.json      # MV3 清单，扩展名即目录名（kebab-case）
├── README.md          # 安装 / 用法 / 权限 / 限制
├── background.js      # service worker（如需要）
├── popup.html|css|js  # 弹窗 UI（如需要）
├── inject/            # 注入到页面的脚本（如需要）
├── lib/               # 本地打包的第三方库，不引用远程代码
├── icons/             # 16 / 32 / 48 / 128 png
└── test/              # 自测页面与素材（可选，便于回归验证）
```

约定：

- 第三方库一律**本地打包**，不使用远程脚本（MV3 硬性要求，也不利于隐私）。
- 不要内联 `<script>` / `onclick`，MV3 的 CSP 会直接拦掉——逻辑一律放进外部 js 文件
  （开发时用 `test/*.html` 直接打开更容易踩到这条坑）。
- 提交前 `node --check` 一遍所有 js，并保证 `manifest.json` 是合法 JSON。
- 构建产物（`dist/`、`*.zip`）不入库，见 `.gitignore`。

## 打包（用于分发 / 商店上传）

```bash
cd my-extensions
mkdir -p dist
zip -qr "dist/page-qr-scanner-$(date +%Y%m%d).zip" page-qr-scanner -x "*.DS_Store"
```

## 许可

[MIT](LICENSE) © 2026 ZionClark —— 随便用、改、发、卖，保留版权声明即可。

仓库里的**每个扩展**都按这份 MIT 协议授权（除非某个子目录里另有 `LICENSE` 覆盖）。

这意味着你可以：

- 自己加载使用、分发给别人（免费或收费都行）
- 改代码、二次开发、打包上架
- 不用提前问我

唯一要求：分发时带上 `LICENSE` 里的版权声明与许可声明。

免责：这些扩展按「原样」提供，不附带任何担保；用到密钥类功能（如 `totp-authenticator`）时，
数据安全请自行负责。
