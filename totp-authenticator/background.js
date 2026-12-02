// MV3 Service Worker — 处理下载请求
// 注意:chrome.downloads API 不能强制下载到扩展所在目录,只能下载到
// 浏览器配置的"默认下载位置"。这是 Chrome 的安全限制,无法绕过。
// 想要下载到特定目录,请在 chrome://settings/downloads 里修改默认位置。

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.type !== "download") return false;

  (async () => {
    try {
      const dataUrl = "data:text/plain;charset=utf-8," + encodeURIComponent(msg.content || "");
      const downloadId = await chrome.downloads.download({
        url: dataUrl,
        filename: msg.filename || "2fa-code.txt",
        saveAs: false,        // 不弹"另存为"对话框,直接走默认下载目录
        conflictAction: "uniquify"
      });
      sendResponse({ ok: true, downloadId });
    } catch (e) {
      sendResponse({ ok: false, error: e.message || String(e) });
    }
  })();

  return true; // 异步 sendResponse
});
