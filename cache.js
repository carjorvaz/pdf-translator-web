// Self-healing IndexedDB cache for translations, extracted page blocks, and per-document state.
// Replaces localStorage OCR caching (no 5 MB origin limit) and degrades gracefully if browser
// storage is evicted, corrupted, or blocked so PDF viewing/translation never aborts.
const DB_NAME = 'pdf-translator-v2';
const DB_VERSION = 2;
const STORES = ['translations', 'pages', 'docs'];

let dbPromise = null;

function hasAllStores(db) {
  return STORES.every((name) => db.objectStoreNames.contains(name));
}

function openOnce() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const name of STORES) {
        if (!d.objectStoreNames.contains(name)) d.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
    req.onblocked = () => reject(new Error('IndexedDB open blocked by another tab'));
  });
}

function deleteDb() {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    const done = () => { clearTimeout(timer); resolve(); };
    try {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = done;
      req.onerror = done;
      req.onblocked = done;
    } catch {
      done();
    }
  });
}

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = (async () => {
      try {
        let d = await openOnce();
        if (!hasAllStores(d)) {
          console.warn('[cache] IndexedDB missing required stores; recreating database cleanly.');
          d.close();
          await deleteDb();
          d = await openOnce();
          if (!hasAllStores(d)) {
            d.close();
            dbPromise = null;
            return null;
          }
        }
        d.onversionchange = () => { d.close(); dbPromise = null; };
        d.onclose = () => { dbPromise = null; };
        return d;
      } catch (err) {
        console.warn('[cache] IndexedDB unavailable; continuing without persistent cache:', err?.message || err);
        dbPromise = null;
        return null;
      }
    })();
  }
  return dbPromise;
}

function handleIdbError(op, err) {
  if (err?.name === 'NotFoundError' || err?.name === 'InvalidStateError') dbPromise = null;
  console.warn(`[cache] ${op} failed:`, err?.message || err);
}

async function idbGet(store, key) {
  const d = await openDb();
  if (!d) return null;
  try {
    return await new Promise((resolve, reject) => {
      const req = d.transaction(store, 'readonly').objectStore(store).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch (err) {
    handleIdbError(`get(${store})`, err);
    return null;
  }
}

async function idbSet(store, key, value) {
  const d = await openDb();
  if (!d) return;
  try {
    await new Promise((resolve, reject) => {
      const tx = d.transaction(store, 'readwrite');
      tx.objectStore(store).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  } catch (err) {
    handleIdbError(`set(${store})`, err);
  }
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
  if (!d) return new Map();
  const prefix = `${docId}:`;
  const suffix = `:${mode}`;
  try {
    return await new Promise((resolve, reject) => {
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
  } catch (err) {
    handleIdbError('getAllPageBlocks', err);
    return new Map();
  }
}

export const getDocMeta = (docId) => idbGet('docs', docId);
export const setDocMeta = (docId, meta) => idbSet('docs', docId, meta);
