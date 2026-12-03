/* 自测页脚本：懒加载区块只有在滚动进入视口后才变色。
 * 数据不放进 HTML 属性里，避免和真实页面混淆。 */
(() => {
  "use strict";

  const lazy = document.getElementById("lazy");
  if (!lazy) return;

  // 记录初始状态，自测脚本可以据此断言「预滚动确实起作用了」
  window.__lazyLoadedAt = null;

  const observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        lazy.classList.add("loaded");
        window.__lazyLoadedAt = Date.now();
        observer.disconnect();
      }
    },
    { rootMargin: "0px", threshold: 0.05 },
  );

  observer.observe(lazy);
})();
