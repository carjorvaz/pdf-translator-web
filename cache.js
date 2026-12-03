import { sha256Hex } from './state.js';

const DB_NAME = 'pdf-translator-v2';
const DB_VERSION = 2;
const STORES = Object.freeze(['translations', 'pages', 'docs']);
const STORE_SET = new Set(STORES);
const HEX32_RE = /^[0-9a-f]{32}$/;
const PAGE_NUM_RE = /^[1-9]\d*$/;
const DEFAULT_MAX_SCAN = 50000;
const MAX_SCAN_CAP = 500000;
const DEFAULT_DELETE_TIMEOUT_MS = 2000;
const DEFAULT_OPEN_TIMEOUT_MS = 5000;
const MAX_ERR_CAUSE_DEPTH = 8;
const TEXT_ENCODER = new TextEncoder();

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] cache invariant failed: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

function isQuotaError(err) {
  let cur = err;
  for (let depth = 0; depth < MAX_ERR_CAUSE_DEPTH && cur && typeof cur === 'object'; depth++) {
    if (cur.name === 'QuotaExceededError' || cur.name === 'NS_ERROR_DOM_QUOTA_REACHED') return true;
    if (cur.code === 22 || cur.code === 1014) return true;
    if (!cur.cause || cur.cause === cur) break;
    cur = cur.cause;
  }
  return false;
}

function isConnectionResetError(err) {
  const name = err && typeof err === 'object' ? err.name : '';
  return (
    name === 'NotFoundError' ||
    name === 'InvalidStateError' ||
    name === 'VersionError' ||
    name === 'TimeoutError'
  );
}

function closeQuietly(db) {
  if (db && typeof db.close === 'function') {
    try {
      db.close();
    } catch {}
  }
}

function hasAllStores(db) {
  const names = db && db.objectStoreNames;
  if (!names || typeof names.contains !== 'function') return false;
  for (let i = 0; i < STORES.length; i++) {
    if (!names.contains(STORES[i])) return false;
  }
  return true;
}

function resolveTimerClock(clock) {
  if (clock === undefined || clock === null) {
    return {
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (handle) => globalThis.clearTimeout(handle),
    };
  }
  if (typeof clock.setTimeout === 'function' && typeof clock.clearTimeout === 'function') {
    return {
      setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
      clearTimeout: (handle) => clock.clearTimeout(handle),
    };
  }
  if (typeof clock.schedule === 'function' && typeof clock.cancel === 'function') {
    return {
      setTimeout: (fn, ms) => clock.schedule(ms, fn),
      clearTimeout: (handle) => clock.cancel(handle),
    };
  }
  invariant(false, 'cache clock must provide setTimeout/clearTimeout or schedule/cancel');
  return null;
}

export function hashKeySync(s) {
  const digest = sha256Hex(String(s)).slice(0, 32);
  invariant(HEX32_RE.test(digest), 'hashKeySync must emit 32-char lowercase hex');
  return digest;
}

export async function hashKey(s) {
  const str = String(s);
  const cryptoObj = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (cryptoObj && typeof cryptoObj.subtle?.digest === 'function') {
    try {
      const bytes = TEXT_ENCODER.encode(str);
      const buf = await cryptoObj.subtle.digest('SHA-256', bytes);
      const view = new Uint8Array(buf);
      let hex = '';
      for (let i = 0; i < 16; i++) hex += view[i].toString(16).padStart(2, '0');
      invariant(HEX32_RE.test(hex), 'hashKey subtle digest must emit 32-char lowercase hex');
      return hex;
    } catch {
    }
  }
  return hashKeySync(str);
}

export function createCacheStore(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const dbName = o.dbName === undefined ? DB_NAME : o.dbName;
  invariant(typeof dbName === 'string' && dbName.length > 0, 'dbName must be a non-empty string');

  const dbVersion = o.dbVersion === undefined ? DB_VERSION : Number(o.dbVersion);
  invariant(Number.isInteger(dbVersion) && dbVersion >= 1, 'dbVersion must be a positive integer');

  const rawMaxScan = o.maxScan === undefined ? DEFAULT_MAX_SCAN : Number(o.maxScan);
  invariant(
    Number.isInteger(rawMaxScan) && rawMaxScan >= 1 && rawMaxScan <= MAX_SCAN_CAP,
    'maxScan must be an integer in [1, 500000]'
  );
  const scanLimit = rawMaxScan;

  const deleteTimeoutMs = o.deleteTimeoutMs === undefined ? DEFAULT_DELETE_TIMEOUT_MS : Number(o.deleteTimeoutMs);
  invariant(Number.isFinite(deleteTimeoutMs) && deleteTimeoutMs >= 0, 'deleteTimeoutMs must be finite and >= 0');

  const openTimeoutMs = o.openTimeoutMs === undefined ? DEFAULT_OPEN_TIMEOUT_MS : Number(o.openTimeoutMs);
  invariant(Number.isFinite(openTimeoutMs) && openTimeoutMs >= 0, 'openTimeoutMs must be finite and >= 0');

  const onError = o.onError === undefined || o.onError === null ? null : o.onError;
  if (onError !== null) {
    invariant(typeof onError === 'function', 'onError must be a function');
  }

  const timerClock = resolveTimerClock(o.clock);

  let dbPromise = null;
  let lastOpenError = null;
  let opens = 0;
  let heals = 0;
  let errors = 0;
  let quotaErrors = 0;
  let batchReads = 0;
  let batchWrites = 0;

  function getIdb() {
    if (o.indexedDB === null) return null;
    if (o.indexedDB !== undefined) return o.indexedDB;
    return typeof globalThis !== 'undefined' && typeof globalThis.indexedDB !== 'undefined'
      ? globalThis.indexedDB
      : null;
  }

  function getKeyRange() {
    if (o.IDBKeyRange !== undefined) return o.IDBKeyRange;
    if (o.keyRange !== undefined) return o.keyRange;
    if (o.indexedDB && typeof o.indexedDB === 'object' && o.indexedDB.IDBKeyRange) {
      return o.indexedDB.IDBKeyRange;
    }
    return typeof globalThis !== 'undefined' && typeof globalThis.IDBKeyRange !== 'undefined'
      ? globalThis.IDBKeyRange
      : null;
  }

  function reportError(op, store, err) {
    const quotaExceeded = isQuotaError(err);
    errors++;
    if (quotaExceeded) quotaErrors++;
    if (isConnectionResetError(err)) dbPromise = null;
    if (onError) {
      try {
        onError({ op, store, error: err, quotaExceeded });
      } catch {}
    } else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[cache] ${op} failed:`, err?.message || err);
    }
    return quotaExceeded;
  }

  function openOnce(idb) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const clearTimer = () => {
        if (timer !== null) {
          timerClock.clearTimeout(timer);
          timer = null;
        }
      };
      const finishOk = (db) => {
        if (settled) {
          closeQuietly(db);
          return;
        }
        settled = true;
        clearTimer();
        resolve(db);
      };
      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        clearTimer();
        reject(err);
      };

      if (openTimeoutMs > 0) {
        timer = timerClock.setTimeout(() => {
          const err = new Error('IndexedDB open timed out');
          err.name = 'TimeoutError';
          finishErr(err);
        }, openTimeoutMs);
      }

      let req;
      try {
        req = idb.open(dbName, dbVersion);
      } catch (err) {
        finishErr(err);
        return;
      }
      if (!req || typeof req !== 'object') {
        finishErr(new Error('IndexedDB open returned invalid request'));
        return;
      }

      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d || !d.objectStoreNames || typeof d.createObjectStore !== 'function') return;
        for (let i = 0; i < STORES.length; i++) {
          const name = STORES[i];
          if (!d.objectStoreNames.contains(name)) d.createObjectStore(name);
        }
      };
      req.onsuccess = () => finishOk(req.result);
      req.onerror = () => finishErr(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => {
        const err = new Error('IndexedDB open blocked by another tab');
        err.name = 'BlockedError';
        finishErr(err);
      };
    });
  }

  function deleteDb(idb) {
    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (timer !== null) {
          timerClock.clearTimeout(timer);
          timer = null;
        }
        resolve();
      };
      timer = timerClock.setTimeout(done, deleteTimeoutMs);
      try {
        const req = idb.deleteDatabase(dbName);
        if (!req || typeof req !== 'object') {
          done();
          return;
        }
        req.onsuccess = done;
        req.onerror = done;
        req.onblocked = done;
      } catch {
        done();
      }
    });
  }

  function openDb() {
    const idb = getIdb();
    if (!idb) {
      lastOpenError = null;
      return Promise.resolve(null);
    }
    if (!dbPromise) {
      lastOpenError = null;
      dbPromise = (async () => {
        try {
          opens++;
          let d = await openOnce(idb);
          if (!hasAllStores(d)) {
            heals++;
            if (onError) {
              try {
                onError({
                  op: 'open:heal',
                  store: null,
                  error: new Error('IndexedDB missing required stores; recreating database'),
                  quotaExceeded: false,
                });
              } catch {}
            } else if (typeof console !== 'undefined' && typeof console.warn === 'function') {
              console.warn('[cache] IndexedDB missing required stores; recreating database cleanly.');
            }
            closeQuietly(d);
            await deleteDb(idb);
            d = await openOnce(idb);
            if (!hasAllStores(d)) {
              closeQuietly(d);
              const err = new Error('IndexedDB missing required stores after recreate');
              lastOpenError = err;
              reportError('open:verify', null, err);
              dbPromise = null;
              return null;
            }
          }
          d.onversionchange = () => {
            closeQuietly(d);
            dbPromise = null;
          };
          d.onclose = () => {
            dbPromise = null;
          };
          return d;
        } catch (err) {
          lastOpenError = err;
          reportError('open', null, err);
          dbPromise = null;
          return null;
        }
      })();
    }
    return dbPromise;
  }

  async function idbGet(store, key) {
    invariant(STORE_SET.has(store), `invalid store: ${store}`);
    invariant(typeof key === 'string' && key.length > 0, 'cache key must be a non-empty string');
    const d = await openDb();
    if (!d) return null;
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        const ok = (val) => {
          if (!settled) {
            settled = true;
            resolve(val ?? null);
          }
        };
        const fail = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
        const tx = d.transaction(store, 'readonly');
        tx.onerror = () => fail(tx.error || new Error(`IndexedDB get(${store}) failed`));
        tx.onabort = () => fail(tx.error || new Error(`IndexedDB get(${store}) aborted`));
        const req = tx.objectStore(store).get(key);
        req.onsuccess = () => ok(req.result);
        req.onerror = () => fail(req.error || tx.error || new Error(`IndexedDB get(${store}) failed`));
      });
    } catch (err) {
      reportError(`get(${store})`, store, err);
      return null;
    }
  }

  async function idbSet(store, key, value) {
    invariant(STORE_SET.has(store), `invalid store: ${store}`);
    invariant(typeof key === 'string' && key.length > 0, 'cache key must be a non-empty string');
    const d = await openDb();
    if (!d) {
      return { ok: false, quotaExceeded: isQuotaError(lastOpenError), error: lastOpenError };
    }
    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const ok = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        const fail = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
        const tx = d.transaction(store, 'readwrite');
        tx.oncomplete = ok;
        tx.onerror = () => fail(tx.error || new Error(`IndexedDB set(${store}) failed`));
        tx.onabort = () => fail(tx.error || new Error(`IndexedDB set(${store}) aborted`));
        const req = tx.objectStore(store).put(value, key);
        if (req && typeof req === 'object') {
          req.onerror = () => fail(req.error || tx.error || new Error(`IndexedDB set(${store}) failed`));
        }
      });
      return { ok: true, quotaExceeded: false, error: null };
    } catch (err) {
      const quotaExceeded = reportError(`set(${store})`, store, err);
      return { ok: false, quotaExceeded, error: err };
    }
  }

  async function getTranslation(key) {
    const raw = await idbGet('translations', key);
    if (raw === null) return null;
    if (typeof raw !== 'string') {
      reportError('get(translations):corrupt', 'translations', new Error('Corrupt translation record'));
      return null;
    }
    return raw;
  }

  async function setTranslation(key, val) {
    invariant(typeof val === 'string', 'translation value must be a string');
    return idbSet('translations', key, val);
  }

  async function getTranslationsBatch(keys) {
    const uniqueKeys = [];
    const seen = new Set();
    if (keys !== null && keys !== undefined) {
      invariant(typeof keys[Symbol.iterator] === 'function', 'getTranslationsBatch keys must be iterable');
      let scanned = 0;
      for (const rawKey of keys) {
        scanned++;
        invariant(scanned <= scanLimit, `getTranslationsBatch exceeded maxScan=${scanLimit}`);
        if (typeof rawKey !== 'string' || rawKey.length === 0) continue;
        if (seen.has(rawKey)) continue;
        seen.add(rawKey);
        uniqueKeys.push(rawKey);
      }
    }
    const out = new Map();
    if (uniqueKeys.length === 0) return out;

    const d = await openDb();
    if (!d) return out;
    batchReads++;

    try {
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        let remaining = uniqueKeys.length;
        const finishOk = () => {
          if (!settled) {
            settled = true;
            resolve(out);
          }
        };
        const finishErr = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
        const tx = d.transaction('translations', 'readonly');
        tx.onerror = () => finishErr(tx.error || new Error('IndexedDB getTranslationsBatch failed'));
        tx.onabort = () => finishErr(tx.error || new Error('IndexedDB getTranslationsBatch aborted'));
        const os = tx.objectStore('translations');

        for (let i = 0; i < uniqueKeys.length; i++) {
          const k = uniqueKeys[i];
          const req = os.get(k);
          req.onsuccess = () => {
            if (settled) return;
            const val = req.result;
            if (val !== undefined && val !== null) {
              if (typeof val === 'string') {
                out.set(k, val);
              } else {
                reportError('getTranslationsBatch:corrupt', 'translations', new Error('Corrupt translation record'));
              }
            }
            remaining--;
            if (remaining === 0) finishOk();
          };
          req.onerror = () => finishErr(req.error || tx.error || new Error('IndexedDB batch get failed'));
        }
      });
      invariant(result.size <= uniqueKeys.length, 'getTranslationsBatch returned more entries than requested');
      return result;
    } catch (err) {
      reportError('getTranslationsBatch(translations)', 'translations', err);
      return new Map();
    }
  }

  async function putTranslationsBatch(entries) {
    const normalized = [];
    if (entries !== null && entries !== undefined) {
      invariant(typeof entries[Symbol.iterator] === 'function', 'putTranslationsBatch entries must be iterable');
      let scanned = 0;
      for (const entry of entries) {
        scanned++;
        invariant(scanned <= scanLimit, `putTranslationsBatch exceeded maxScan=${scanLimit}`);
        let k;
        let v;
        if (Array.isArray(entry)) {
          invariant(entry.length >= 2, 'putTranslationsBatch tuple must have [key, value]');
          k = entry[0];
          v = entry[1];
        } else if (entry && typeof entry === 'object') {
          k = entry.key;
          v = entry.value;
        } else {
          invariant(false, 'putTranslationsBatch entry must be [key, value] or { key, value }');
        }
        invariant(typeof k === 'string' && k.length > 0, 'putTranslationsBatch key must be a non-empty string');
        invariant(typeof v === 'string', 'putTranslationsBatch value must be a string');
        normalized.push([k, v]);
      }
    }

    if (normalized.length === 0) {
      return { ok: true, count: 0, quotaExceeded: false, error: null };
    }

    const d = await openDb();
    if (!d) {
      return { ok: false, count: 0, quotaExceeded: isQuotaError(lastOpenError), error: lastOpenError };
    }
    batchWrites++;

    try {
      await new Promise((resolve, reject) => {
        let settled = false;
        const ok = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
        };
        const fail = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
        const tx = d.transaction('translations', 'readwrite');
        tx.oncomplete = ok;
        tx.onerror = () => fail(tx.error || new Error('IndexedDB putTranslationsBatch failed'));
        tx.onabort = () => fail(tx.error || new Error('IndexedDB putTranslationsBatch aborted'));
        const os = tx.objectStore('translations');
        for (let i = 0; i < normalized.length; i++) {
          const [k, v] = normalized[i];
          const req = os.put(v, k);
          if (req && typeof req === 'object') {
            req.onerror = () => fail(req.error || tx.error || new Error('IndexedDB batch put failed'));
          }
        }
      });
      return { ok: true, count: normalized.length, quotaExceeded: false, error: null };
    } catch (err) {
      const quotaExceeded = reportError('putTranslationsBatch(translations)', 'translations', err);
      return { ok: false, count: 0, quotaExceeded, error: err };
    }
  }

  async function getPageBlocks(docId, pageNo, mode) {
    invariant(typeof docId === 'string' && docId.length > 0, 'docId must be a non-empty string');
    invariant(Number.isInteger(pageNo) && pageNo >= 1, 'pageNo must be a positive integer');
    invariant(typeof mode === 'string' && mode.length > 0, 'mode must be a non-empty string');
    const raw = await idbGet('pages', `${docId}:${pageNo}:${mode}`);
    if (raw === null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      reportError('getPageBlocks:corrupt', 'pages', new Error('Corrupt page blocks record'));
      return null;
    }
    return raw;
  }

  async function setPageBlocks(docId, pageNo, mode, data) {
    invariant(typeof docId === 'string' && docId.length > 0, 'docId must be a non-empty string');
    invariant(Number.isInteger(pageNo) && pageNo >= 1, 'pageNo must be a positive integer');
    invariant(typeof mode === 'string' && mode.length > 0, 'mode must be a non-empty string');
    return idbSet('pages', `${docId}:${pageNo}:${mode}`, data);
  }

  async function getAllPageBlocks(docId, mode) {
    invariant(typeof docId === 'string' && docId.length > 0, 'docId must be a non-empty string');
    invariant(typeof mode === 'string' && mode.length > 0, 'mode must be a non-empty string');
    const d = await openDb();
    if (!d) return new Map();
    const prefix = `${docId}:`;
    const suffix = `:${mode}`;
    const kr = getKeyRange();
    const range = kr && typeof kr.bound === 'function'
      ? kr.bound(prefix, `${prefix}\uffff`)
      : { lower: prefix, upper: `${prefix}\uffff`, lowerOpen: false, upperOpen: false };

    try {
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        let scanned = 0;
        const out = new Map();
        const ok = () => {
          if (!settled) {
            settled = true;
            resolve(out);
          }
        };
        const fail = (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          }
        };
        const tx = d.transaction('pages', 'readonly');
        tx.onerror = () => fail(tx.error || new Error('IndexedDB getAllPageBlocks failed'));
        tx.onabort = () => fail(tx.error || new Error('IndexedDB getAllPageBlocks aborted'));
        const req = tx.objectStore('pages').openCursor(range);
        req.onsuccess = () => {
          if (settled) return;
          const cur = req.result;
          if (!cur) {
            ok();
            return;
          }
          scanned++;
          if (scanned > scanLimit) {
            const err = new RangeError(`getAllPageBlocks cursor exceeded maxScan=${scanLimit}`);
            reportError('getAllPageBlocks:maxScan', 'pages', err);
            ok();
            return;
          }
          const k = String(cur.key);
          if (k.startsWith(prefix) && k.endsWith(suffix)) {
            const pagePart = k.slice(prefix.length, k.length - suffix.length);
            if (PAGE_NUM_RE.test(pagePart)) {
              const n = Number(pagePart);
              const v = cur.value;
              if (Number.isSafeInteger(n) && n > 0) {
                if (v !== null && v !== undefined && typeof v === 'object' && !Array.isArray(v)) {
                  out.set(n, v);
                } else {
                  reportError('getAllPageBlocks:corrupt', 'pages', new Error('Corrupt page blocks record'));
                }
              }
            }
          }
          cur.continue();
        };
        req.onerror = () => fail(req.error || tx.error || new Error('IndexedDB getAllPageBlocks cursor failed'));
      });
      invariant(result.size <= scanLimit, 'getAllPageBlocks exceeded maxScan bound');
      return result;
    } catch (err) {
      reportError('getAllPageBlocks', 'pages', err);
      return new Map();
    }
  }

  async function getDocMeta(docId) {
    const raw = await idbGet('docs', docId);
    if (raw === null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      reportError('getDocMeta:corrupt', 'docs', new Error('Corrupt doc meta record'));
      return null;
    }
    return raw;
  }

  async function setDocMeta(docId, meta) {
    return idbSet('docs', docId, meta);
  }

  async function close() {
    const p = dbPromise;
    dbPromise = null;
    if (!p) return;
    try {
      const d = await p;
      closeQuietly(d);
    } catch {}
  }

  function stats() {
    return {
      opens,
      heals,
      errors,
      quotaErrors,
      batchReads,
      batchWrites,
    };
  }

  return {
    getTranslation,
    setTranslation,
    getTranslationsBatch,
    putTranslationsBatch,
    getPageBlocks,
    setPageBlocks,
    getAllPageBlocks,
    getDocMeta,
    setDocMeta,
    close,
    stats,
  };
}

let defaultStore = null;

function getDefaultStore() {
  if (!defaultStore) {
    defaultStore = createCacheStore();
  }
  return defaultStore;
}

export const getTranslation = (key) => getDefaultStore().getTranslation(key);
export const setTranslation = (key, val) => getDefaultStore().setTranslation(key, val);
export const getTranslationsBatch = (keys) => getDefaultStore().getTranslationsBatch(keys);
export const putTranslationsBatch = (entries) => getDefaultStore().putTranslationsBatch(entries);
export const getPageBlocks = (docId, pageNo, mode) => getDefaultStore().getPageBlocks(docId, pageNo, mode);
export const setPageBlocks = (docId, pageNo, mode, data) => getDefaultStore().setPageBlocks(docId, pageNo, mode, data);
export const getAllPageBlocks = (docId, mode) => getDefaultStore().getAllPageBlocks(docId, mode);
export const getDocMeta = (docId) => getDefaultStore().getDocMeta(docId);
export const setDocMeta = (docId, meta) => getDefaultStore().setDocMeta(docId, meta);
