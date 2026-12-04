/**
 * session-store.js — 截图会话的持久化存储（IndexedDB）
 *
 * 为什么不再放在 Service Worker 内存里：
 *   MV3 的 SW 会被浏览器随时终止（空闲、内存压力、超过生命周期）。
 *   以往超长页截完后 SW 一旦重启，会话表清空 → 预览页报「截图数据已过期」。
 *   IndexedDB 属于扩展自身 origin，SW 与扩展页面共用，天然免疫重启。
 *
 * 只保留最近 N 个会话；默认不在诊断里带正文内容。
 */

const DB_NAME = "fps-sessions";
const DB_VERSION = 1;
const STORE = "sessions";
const KEEP = 3;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: "id" });
        store.createIndex("createdAt", "createdAt");
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB 打开失败"));
  });
}

function tx(db, mode) {
  return db.transaction(STORE, mode).objectStore(STORE);
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("IndexedDB 操作失败"));
  });
}

/** 写入/更新一个会话（meta 里不含正文；blob 是图片或 PDF 字节） */
export async function putSession({ id, meta, blob }) {
  const db = await openDb();
  try {
    await reqToPromise(
      tx(db, "readwrite").put({
        id,
        meta: { ...meta, id },
        blob,
        createdAt: Date.now(),
      }),
    );
    await prune(KEEP);
    return id;
  } finally {
    db.close();
  }
}

export async function getSession(id) {
  const db = await openDb();
  try {
    const record = await reqToPromise(tx(db, "readonly").get(id));
    return record || null;
  } finally {
    db.close();
  }
}

/** 只保留最近 keep 个会话 */
export async function prune(keep = KEEP) {
  const db = await openDb();
  try {
    const store = tx(db, "readwrite");
    const all = await reqToPromise(store.getAll());
    if (all.length <= keep) return 0;
    const sorted = all.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    let removed = 0;
    for (const record of sorted.slice(keep)) {
      await reqToPromise(store.delete(record.id));
      removed += 1;
    }
    return removed;
  } finally {
    db.close();
  }
}

export async function listSessions() {
  const db = await openDb();
  try {
    const all = await reqToPromise(tx(db, "readonly").getAll());
    return all
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((r) => ({ id: r.id, createdAt: r.createdAt, ...r.meta }));
  } finally {
    db.close();
  }
}

export async function deleteSession(id) {
  const db = await openDb();
  try {
    await reqToPromise(tx(db, "readwrite").delete(id));
  } finally {
    db.close();
  }
}
