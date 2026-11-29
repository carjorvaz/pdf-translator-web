// IndexedDB cache for translations, extracted page blocks, and per-document state.
// Replaces localStorage OCR caching (no 5 MB origin limit).
const DB_NAME = 'pdf-translator-v2';
const STORES = ['translations', 'pages', 'docs'];

let dbPromise = null;

function openDb() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const d = req.result;
        for (const name of STORES) {
          if (!d.objectStoreNames.contains(name)) d.createObjectStore(name);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function idbGet(store, key) {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    const req = d.transaction(store, 'readonly').objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(store, key, value) {
  const d = await openDb();
  return new Promise((resolve, reject) => {
    const tx = d.transaction(store, 'readwrite');
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function hashKey(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s)));
  return [...new Uint8Array(buf)].slice(0, 16).map((b) => b.toString(16).padStart(2, '0')).join('');
}

export const getTranslation = (key) => idbGet('translations', key);
export const setTranslation = (key, val) => idbSet('translations', key, val);

export const getPageBlocks = (docId, pageNo, mode) => idbGet('pages', `${docId}:${pageNo}:${mode}`);
export const setPageBlocks = (docId, pageNo, mode, data) => idbSet('pages', `${docId}:${pageNo}:${mode}`, data);

export async function getAllPageBlocks(docId, mode) {
  const d = await openDb();
  const prefix = `${docId}:`;
  const suffix = `:${mode}`;
  return new Promise((resolve, reject) => {
    const out = new Map();
    const tx = d.transaction('pages', 'readonly');
    const req = tx.objectStore('pages').openCursor(IDBKeyRange.bound(prefix, `${prefix}\uffff`));
    req.onsuccess = () => {
      const cur = req.result;
      if (!cur) { resolve(out); return; }
      const k = String(cur.key);
      if (k.endsWith(suffix)) {
        const n = parseInt(k.slice(prefix.length, k.length - suffix.length), 10);
        if (n > 0) out.set(n, cur.value);
      }
      cur.continue();
    };
    req.onerror = () => reject(req.error);
  });
}

export const getDocMeta = (docId) => idbGet('docs', docId);
export const setDocMeta = (docId, meta) => idbSet('docs', docId, meta);
