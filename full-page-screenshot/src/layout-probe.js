/**
 * layout-probe.js — 结构探测辅助（当前只保留 settleProbe）
 *
 * 历史版本的区域/固定元素探测已由 src/scroll-2d.js 的 probe2D 统一承担，
 * 旧实现已删除，避免两套语义并存（R07）。
 */

/**
 * 等待布局稳定（R04）：连续两次高度/容器数一致，或到达预算。
 * 用于「探测 → 稳定 → 重新探测」，避免用异步渲染中的结构选引擎。
 */
export function settleProbe(budgetMs) {
  const snap = () => {
    const de = document.documentElement;
    const body = document.body || {};
    let scrollables = 0;
    let scanned = 0;
    for (const el of document.querySelectorAll("body *")) {
      if (scanned++ > 4000) break;
      const cs = getComputedStyle(el);
      if (!/(auto|scroll|overlay|hidden)/.test(cs.overflowY)) continue;
      if (el.scrollHeight - el.clientHeight < 40 && el.scrollWidth - el.clientWidth < 40) continue;
      scrollables += 1;
    }
    return {
      h: Math.max(de.scrollHeight, body.scrollHeight || 0),
      w: Math.max(de.scrollWidth, body.scrollWidth || 0),
      scrollables,
      pending: Array.from(document.images || []).filter((i) => !i.complete && (i.currentSrc || i.src)).length,
    };
  };

  const budget = budgetMs || 1500;
  return new Promise((resolve) => {
    const started = Date.now();
    let last = null;
    let same = 0;
    const tick = () => {
      const s = snap();
      if (last && s.h === last.h && s.w === last.w && s.scrollables === last.scrollables && s.pending === 0) {
        same += 1;
        if (same >= 2 || Date.now() - started > budget) {
          resolve({ stable: true, snapshot: s, ms: Date.now() - started });
          return;
        }
      } else {
        same = 0;
      }
      last = s;
      if (Date.now() - started > budget) {
        resolve({ stable: false, snapshot: s, ms: Date.now() - started });
        return;
      }
      setTimeout(tick, 150);
    };
    tick();
  });
}

