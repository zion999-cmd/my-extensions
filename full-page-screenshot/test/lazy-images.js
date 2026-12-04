/* 生成 loading="lazy" 的图片：数据 URI 的 SVG，每张颜色不同，
 * 便于验证「懒加载内容是否真的被加载进截图」。 */
(() => {
  const holder = document.getElementById("holder");
  const color = (i) => `hsl(${(i * 53) % 360} 70% 55%)`;
  let html = "";
  for (let i = 0; i < 8; i++) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="320" height="240">
      <rect width="320" height="240" fill="${color(i)}"/></svg>`;
    const src = `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
    html += `<div class="block"><h3>BLOCK ${i + 1}</h3><img loading="lazy" src="${src}" alt=""></div>`;
  }
  holder.innerHTML = html;
  window.__lazyCount = holder.querySelectorAll("img").length;
})();
