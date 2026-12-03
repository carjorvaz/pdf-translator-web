import { langInfo } from './prompt.js';
import { preprocessForLayout } from './background.js';
import { sha256Hex } from './state.js';

export const PADDLEOCR_CDN_URL = 'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm';
export const OCR_MODEL_CACHE_NAME = 'paddleocr-cache-v1';
export const HERON_MODEL_CACHE_NAME = 'layout-model-cache-v1';
export const HERON_MODEL_REVISION = '40bde044036bb181c130ddf6c51792187268748f';
export const HERON_MODEL_BASE_URL = 'https://huggingface.co/docling-project/docling-layout-heron-onnx/resolve/40bde044036bb181c130ddf6c51792187268748f';
export const HERON_MODEL_SHA256 = Object.freeze({
  'model.onnx': '59c81a3a2923042d85034ffc487f8f47e4854117e879aef89b2b9f728fb4922a',
  'config.json': 'c6e67b6cdf64fa245779d0409bb994aa96e8c1790e15ec07a65843628e232180',
  'preprocessor_config.json': '54d086cf0d7d371f7fac36e5d3a0dae31e211298affc816106cc376506799d58',
});
export const HERON_MODEL_SIZES = Object.freeze({
  'model.onnx': 171220471,
  'config.json': 878,
  'preprocessor_config.json': 445,
});
export const ORT_CDN_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.webgpu.min.mjs';
export const ORT_WASM_PATHS = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const MAX_OCR_QUEUE = 4096;
const MAX_HERON_QUERIES = 4096;
const MAX_HERON_CLASSES = 256;
const MAX_STREAM_CHUNKS = 1048576;
const MAX_PREALLOC_STREAM_BYTES = 512 * 1024 * 1024;
const MAX_LAYOUT_WORKER_PENDING = 4096;
const MAX_OCR_WORKER_PENDING = 4096;
const MAX_CACHE_KEYS = 8192;
const MAX_POLY_POINTS = 1024;
const MAX_OCR_ITEMS = 65536;
const MAX_HERON_OUTPUTS = 256;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const TEXT_DECODER = new TextDecoder();

export const HERON_LABELS = Object.freeze([
  'Caption',
  'Footnote',
  'Formula',
  'List-item',
  'Page-footer',
  'Page-header',
  'Picture',
  'Section-header',
  'Table',
  'Text',
  'Title',
  'Document Index',
  'Code',
  'Checkbox-Selected',
  'Checkbox-Unselected',
  'Form',
  'Key-Value Region',
]);

const HERON_LABEL_MAP = new Map();
for (const label of HERON_LABELS) {
  HERON_LABEL_MAP.set(label.toLowerCase().replace(/[\s_-]+/g, ' ').trim(), label);
}

export function normalizeHeronLabel(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  return HERON_LABEL_MAP.get(key) || null;
}

function invariant(cond, msg) {
  if (!cond) {
    const err = new Error(msg);
    err.isInvariant = true;
    throw err;
  }
}

invariant(
  /^[0-9a-f]{40}$/.test(HERON_MODEL_REVISION) &&
  HERON_MODEL_BASE_URL === `https://huggingface.co/docling-project/docling-layout-heron-onnx/resolve/${HERON_MODEL_REVISION}`,
  'HERON_MODEL_BASE_URL must pin HERON_MODEL_REVISION'
);

function compareCodeUnits(a, b) {
  const sa = String(a);
  const sb = String(b);
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

function toVerifyByteView(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  invariant(false, 'verifySha256Bytes requires Uint8Array, ArrayBuffer, or ArrayBufferView');
  return new Uint8Array(0);
}

function bytesToLowerHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export async function verifySha256Bytes(bytes, expectedHex, opts = {}) {
  const view = toVerifyByteView(bytes);
  const expected = typeof expectedHex === 'string' ? expectedHex.trim().toLowerCase() : '';
  invariant(SHA256_HEX_RE.test(expected), `verifySha256Bytes invalid expected SHA-256 hex: ${expectedHex}`);
  const signal = opts?.signal || null;
  if (signal?.aborted) throw makeAbortError();

  const label = typeof opts?.label === 'string' && opts.label
    ? opts.label
    : (typeof opts?.url === 'string' && opts.url ? opts.url : 'artifact');

  if (Number.isInteger(opts?.expectedSize) && opts.expectedSize >= 0 && view.byteLength !== opts.expectedSize) {
    const err = new Error(
      `Integrity size mismatch for ${label}: expected ${opts.expectedSize} bytes, got ${view.byteLength} bytes`
    );
    err.code = 'INTEGRITY_MISMATCH';
    err.expected = expected;
    err.actual = null;
    err.expectedSize = opts.expectedSize;
    err.actualSize = view.byteLength;
    err.label = label;
    throw err;
  }

  let actual = null;
  const allowSubtle = opts?.forceFallback !== true && opts?.subtle !== false && opts?.subtle !== null;
  const subtle = allowSubtle
    ? (opts?.subtle && typeof opts.subtle.digest === 'function'
      ? opts.subtle
      : (typeof globalThis !== 'undefined' && typeof globalThis.crypto?.subtle?.digest === 'function'
        ? globalThis.crypto.subtle
        : null))
    : null;

  if (subtle && view.buffer instanceof ArrayBuffer) {
    try {
      const digestBuf = await subtle.digest('SHA-256', view);
      if (signal?.aborted) throw makeAbortError();
      const digestView = digestBuf instanceof Uint8Array
        ? digestBuf
        : (digestBuf instanceof ArrayBuffer
          ? new Uint8Array(digestBuf)
          : (ArrayBuffer.isView(digestBuf)
            ? new Uint8Array(digestBuf.buffer, digestBuf.byteOffset, digestBuf.byteLength)
            : null));
      if (digestView && digestView.length === 32) {
        actual = bytesToLowerHex(digestView);
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      actual = null;
    }
  }

  if (actual === null) {
    actual = sha256Hex(view);
  }

  invariant(SHA256_HEX_RE.test(actual), 'verifySha256Bytes computed invalid SHA-256 digest');
  if (signal?.aborted) throw makeAbortError();

  if (actual !== expected) {
    const err = new Error(`SHA-256 integrity mismatch for ${label}: expected ${expected}, got ${actual}`);
    err.code = 'INTEGRITY_MISMATCH';
    err.expected = expected;
    err.actual = actual;
    err.byteLength = view.byteLength;
    err.label = label;
    throw err;
  }

  return { ok: true, sha256: actual, byteLength: view.byteLength };
}

let enginePromise = null;
let engineLang = null;
let activeStatusCb = null;
let modelCacheErrorCount = 0;
let modelCachePutErrorCount = 0;

export function getModelCacheErrorStats() {
  return {
    total: modelCacheErrorCount,
    put: modelCachePutErrorCount,
  };
}

function makeAbortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

const OCR_PREDICT_PARAM_LIMITS = Object.freeze({
  textDetLimitSideLen: Object.freeze({ min: 320, max: 4096, minInclusive: true }),
  textDetBoxThresh: Object.freeze({ min: 0, max: 1, minInclusive: false }),
  textDetThresh: Object.freeze({ min: 0, max: 1, minInclusive: false }),
  textDetUnclipRatio: Object.freeze({ min: 1, max: 4, minInclusive: true }),
  textRecScoreThresh: Object.freeze({ min: 0, max: 1, minInclusive: true }),
});

export function sanitizeOcrPredictParams(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  const allowedKeys = Object.keys(OCR_PREDICT_PARAM_LIMITS);
  for (const key of allowedKeys) {
    const spec = OCR_PREDICT_PARAM_LIMITS[key];
    invariant(
      spec && Number.isFinite(spec.min) && Number.isFinite(spec.max) && spec.min <= spec.max,
      `Invalid OCR param limit spec for ${key}`
    );
    if (!Object.prototype.hasOwnProperty.call(raw, key)) continue;
    const val = raw[key];
    if (typeof val !== 'number' || !Number.isFinite(val)) continue;
    const { min, max, minInclusive } = spec;
    if ((minInclusive ? val >= min : val > min) && val <= max) {
      out[key] = val;
      invariant(
        Number.isFinite(out[key]) && out[key] <= max && (minInclusive ? out[key] >= min : out[key] > min),
        `Sanitized OCR param ${key} out of bounds`
      );
    }
  }
  invariant(Object.keys(out).length <= allowedKeys.length, 'Sanitized OCR params exceeded whitelist');
  return out;
}

export function createOcrQueue() {
  const highQueue = [];
  const lowQueue = [];
  let active = 0;
  let pumping = false;

  function cleanupEntry(entry) {
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
      entry.onAbort = null;
    }
  }

  function removeFromQueue(entry) {
    const q = entry.priority === 'low' ? lowQueue : highQueue;
    const idx = q.indexOf(entry);
    if (idx !== -1) q.splice(idx, 1);
  }

  function pump() {
    if (pumping) return;
    pumping = true;
    try {
      let drained = 0;
      while (active === 0 && drained <= MAX_OCR_QUEUE) {
        drained++;
        const entry = highQueue.length > 0 ? highQueue.shift() : lowQueue.shift();
        if (!entry) break;
        if (entry.cancelled) continue;
        if (entry.signal?.aborted) {
          cleanupEntry(entry);
          entry.cancelled = true;
          entry.reject(makeAbortError());
          continue;
        }
        cleanupEntry(entry);
        entry.started = true;
        active = 1;
        invariant(active === 1, 'OCR queue active count must be 1');
        let result;
        let threw = false;
        let syncErr;
        try {
          result = entry.fn();
        } catch (err) {
          threw = true;
          syncErr = err;
        }
        if (threw) {
          active = 0;
          entry.reject(syncErr);
          continue;
        }
        Promise.resolve(result).then(
          (val) => {
            invariant(active === 1, 'OCR queue settled while inactive');
            active = 0;
            entry.resolve(val);
            pump();
          },
          (err) => {
            invariant(active === 1, 'OCR queue settled while inactive');
            active = 0;
            entry.reject(err);
            pump();
          }
        );
        break;
      }
    } finally {
      pumping = false;
    }
  }

  function enqueue(fn, opts) {
    invariant(typeof fn === 'function', 'OCR queue task must be a function');
    const priority = opts?.priority === 'low' ? 'low' : 'high';
    const signal = opts?.signal;
    if (signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    if (highQueue.length + lowQueue.length >= MAX_OCR_QUEUE) {
      return Promise.reject(new Error(`OCR queue capacity exceeded (${MAX_OCR_QUEUE})`));
    }
    return new Promise((resolve, reject) => {
      const entry = {
        fn,
        priority,
        signal,
        resolve,
        reject,
        started: false,
        cancelled: false,
        onAbort: null,
      };
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          if (entry.started || entry.cancelled) return;
          entry.cancelled = true;
          removeFromQueue(entry);
          cleanupEntry(entry);
          entry.reject(makeAbortError());
        };
        entry.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (priority === 'low') lowQueue.push(entry);
      else highQueue.push(entry);
      invariant(highQueue.length + lowQueue.length <= MAX_OCR_QUEUE, 'OCR queue exceeded capacity');
      pump();
    });
  }

  return {
    enqueue,
    pendingCount: () => highQueue.length + lowQueue.length,
    activeCount: () => active,
  };
}

export const defaultOcrQueue = createOcrQueue();
export const defaultLayoutQueue = createOcrQueue();

export function shouldReuseOcrEngine(prevLang, nextLang, ocrVersion = 'PP-OCRv6') {
  return Boolean(prevLang && nextLang && (prevLang === nextLang || ocrVersion === 'PP-OCRv6'));
}

async function resolveNamedCache(cacheOrOpen = null, cacheName = OCR_MODEL_CACHE_NAME, onError = null, url = '') {
  try {
    if (typeof cacheOrOpen === 'function') {
      return (await cacheOrOpen(cacheName)) || null;
    }
    if (cacheOrOpen && typeof cacheOrOpen.open === 'function') {
      return (await cacheOrOpen.open(cacheName)) || null;
    }
    if (cacheOrOpen && (typeof cacheOrOpen.match === 'function' || typeof cacheOrOpen.keys === 'function')) {
      return cacheOrOpen;
    }
    if (!cacheOrOpen && typeof globalThis !== 'undefined' && globalThis.caches && typeof globalThis.caches.open === 'function') {
      return await globalThis.caches.open(cacheName);
    }
  } catch (err) {
    modelCacheErrorCount++;
    if (typeof onError === 'function') {
      try { onError(err, { op: 'open', cacheName, url }); } catch {}
    }
    return null;
  }
  return null;
}

function extractUrlFileName(url) {
  const pathOnly = String(url || '').split(/[?#]/, 1)[0];
  const slash = pathOnly.lastIndexOf('/');
  return slash >= 0 ? pathOnly.slice(slash + 1) : pathOnly;
}

function resolveExpectedSha256(expectedSha256, url) {
  if (!expectedSha256) return null;
  const fileName = extractUrlFileName(url);
  if (typeof expectedSha256 === 'function') {
    const val = expectedSha256(url, fileName);
    return typeof val === 'string' && val.trim() ? val.trim().toLowerCase() : null;
  }
  if (typeof expectedSha256 === 'object') {
    if (Object.prototype.hasOwnProperty.call(expectedSha256, url)) {
      const v = expectedSha256[url];
      return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null;
    }
    const cleanUrl = String(url || '').split(/[?#]/, 1)[0];
    if (Object.prototype.hasOwnProperty.call(expectedSha256, cleanUrl)) {
      const v = expectedSha256[cleanUrl];
      return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null;
    }
    if (fileName && Object.prototype.hasOwnProperty.call(expectedSha256, fileName)) {
      const v = expectedSha256[fileName];
      return typeof v === 'string' && v.trim() ? v.trim().toLowerCase() : null;
    }
  }
  return null;
}

function extractSafeResponseHeaders(res, byteLength) {
  const headers = new Headers();
  if (res?.headers && typeof res.headers.get === 'function') {
    for (const name of ['content-type', 'content-length', 'etag', 'last-modified']) {
      const val = res.headers.get(name);
      if (val !== null) headers.set(name, val);
    }
  }
  if (!headers.has('content-length') && Number.isInteger(byteLength) && byteLength >= 0) {
    headers.set('content-length', String(byteLength));
  }
  return headers;
}

async function readResponseBytesWithProgress(res, url, onProgress, signal) {
  if (typeof onProgress !== 'function' || !res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    if (signal?.aborted) throw makeAbortError();
    const bytes = new Uint8Array(buf);
    if (typeof onProgress === 'function') {
      onProgress({ url, loaded: bytes.byteLength, total: bytes.byteLength });
    }
    return bytes;
  }
  const totalHeader = Number(res.headers?.get?.('content-length'));
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? Math.floor(totalHeader) : 0;
  const reader = res.body.getReader();
  let prealloc = total > 0 && total <= MAX_PREALLOC_STREAM_BYTES ? new Uint8Array(total) : null;
  let chunks = prealloc ? null : [];
  let loaded = 0;
  try {
    for (let iter = 0; iter < MAX_STREAM_CHUNKS; iter++) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch {}
        throw makeAbortError();
      }
      const step = await reader.read();
      if (step.done) break;
      const chunk = step.value;
      if (chunk && chunk.byteLength > 0) {
        const bytes = chunk instanceof Uint8Array
          ? chunk
          : new Uint8Array(chunk.buffer, chunk.byteOffset || 0, chunk.byteLength);
        if (prealloc) {
          if (loaded + bytes.byteLength <= prealloc.byteLength) {
            prealloc.set(bytes, loaded);
            loaded += bytes.byteLength;
          } else {
            chunks = [];
            if (loaded > 0) chunks.push(prealloc.slice(0, loaded));
            prealloc = null;
            chunks.push(bytes);
            loaded += bytes.byteLength;
          }
        } else {
          chunks.push(bytes);
          loaded += bytes.byteLength;
        }
        onProgress({ url, loaded, total });
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (signal?.aborted) throw makeAbortError();
  if (prealloc) {
    return loaded === prealloc.byteLength ? prealloc : prealloc.slice(0, loaded);
  }
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    merged.set(c, offset);
    offset += c.byteLength;
    chunks[i] = null;
  }
  chunks.length = 0;
  return merged;
}

function createCachedModelFetch({
  fetchImpl = globalThis.fetch,
  openCache = null,
  cacheStorage = null,
  cacheName = OCR_MODEL_CACHE_NAME,
  onCacheHit = null,
  onCacheMiss = null,
  onProgress = null,
  onCacheError = null,
  expectedSha256 = null,
  subtle = undefined,
} = {}) {
  invariant(typeof cacheName === 'string' && cacheName.length > 0, 'createCachedModelFetch requires non-empty cacheName');
  const cacheHandle = openCache ?? cacheStorage;
  let cacheErrorCount = 0;
  let cachePutErrorCount = 0;

  const reportCacheError = (err, info) => {
    cacheErrorCount++;
    if (info.op === 'put') cachePutErrorCount++;
    if (typeof onCacheError === 'function') {
      try { onCacheError(err, info); } catch {}
    }
  };

  const evictCacheEntry = async (cache, url) => {
    if (!cache || typeof cache.delete !== 'function') return false;
    try {
      return Boolean(await cache.delete(url));
    } catch (err) {
      modelCacheErrorCount++;
      reportCacheError(err, { op: 'delete', cacheName, url });
      return false;
    }
  };

  const verifyBytesIfExpected = async (bytes, url, signal, cache, evictOnMismatch) => {
    const expectedHex = resolveExpectedSha256(expectedSha256, url);
    if (!expectedHex) return null;
    try {
      return await verifySha256Bytes(bytes, expectedHex, {
        label: extractUrlFileName(url) || url,
        url,
        signal,
        subtle,
      });
    } catch (err) {
      if (err?.code === 'INTEGRITY_MISMATCH' && evictOnMismatch) {
        await evictCacheEntry(cache, url);
      }
      throw err;
    }
  };

  const makeOpaqueIntegrityError = (url, expectedHex) => {
    const label = extractUrlFileName(url) || url;
    const err = new Error(`Cannot verify SHA-256 integrity of opaque response for ${label}`);
    err.code = 'INTEGRITY_MISMATCH';
    err.expected = expectedHex;
    err.actual = null;
    err.label = label;
    return err;
  };

  const runFetch = (req, opts) => {
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch is not available');
    }
    if (fetchImpl === globalThis.fetch) {
      return opts === undefined ? globalThis.fetch(req) : globalThis.fetch(req, opts);
    }
    return opts === undefined ? fetchImpl(req) : fetchImpl(req, opts);
  };

  async function fetchArtifact(input, init, asResponse) {
    const rawMethod = init?.method ?? (input && typeof input === 'object' && 'method' in input ? input.method : null);
    const isGet = !rawMethod || String(rawMethod).toUpperCase() === 'GET';
    const url = typeof input === 'string'
      ? input
      : (input instanceof URL ? input.href : String(input?.url || ''));

    if (!isGet || !url) {
      let res = await runFetch(input, init);
      if (asResponse) return res;
      if (!res || !res.ok) {
        return { ok: false, status: res?.status || 0, statusText: res?.statusText || '', bytes: null, fromCache: false };
      }
      const status = res.status;
      const statusText = res.statusText || 'OK';
      const bytes = await readResponseBytesWithProgress(res, url, onProgress, init?.signal);
      res = null;
      return { ok: true, status, statusText, bytes, fromCache: false };
    }

    const expectedHex = resolveExpectedSha256(expectedSha256, url);
    const cache = await resolveNamedCache(cacheHandle, cacheName, reportCacheError, url);
    if (cache && typeof cache.match === 'function') {
      let hit = null;
      try {
        hit = await cache.match(url);
      } catch (err) {
        modelCacheErrorCount++;
        reportCacheError(err, { op: 'match', cacheName, url });
        hit = null;
      }
      if (hit) {
        if (onCacheHit) onCacheHit(url);
        if (asResponse && !expectedHex) return hit;
        const status = hit.status || 200;
        const statusText = hit.statusText || 'OK';
        const ok = Boolean(hit.ok);
        if (expectedHex && hit.type === 'opaque') {
          hit = null;
          await evictCacheEntry(cache, url);
          throw makeOpaqueIntegrityError(url, expectedHex);
        }
        let buf = await hit.arrayBuffer();
        const headers = asResponse ? extractSafeResponseHeaders(hit, buf.byteLength) : null;
        hit = null;
        if (init?.signal?.aborted) {
          buf = null;
          throw makeAbortError();
        }
        let bytes = new Uint8Array(buf);
        buf = null;
        if (expectedHex) {
          try {
            await verifyBytesIfExpected(bytes, url, init?.signal, cache, true);
          } catch (err) {
            bytes = null;
            throw err;
          }
        }
        if (asResponse) return new Response(bytes, { status, statusText, headers });
        return { ok, status, statusText, bytes, fromCache: true };
      }
    }

    if (onCacheMiss) onCacheMiss(url);
    let res = await runFetch(input, init);
    if (expectedHex && res && res.ok && res.type === 'opaque') {
      res = null;
      throw makeOpaqueIntegrityError(url, expectedHex);
    }
    if (!res || !res.ok) {
      return asResponse
        ? res
        : { ok: false, status: res?.status || 0, statusText: res?.statusText || '', bytes: null, fromCache: false };
    }

    const status = res.status;
    const statusText = res.statusText || 'OK';
    const resType = res.type;
    const canCachePut = Boolean(cache && typeof cache.put === 'function' && status === 200 && resType !== 'opaque');
    const shouldReadBytes = !asResponse || (status === 200 && resType !== 'opaque' && (canCachePut || typeof onProgress === 'function' || Boolean(expectedHex)));
    if (!shouldReadBytes) return res;

    let bytes = await readResponseBytesWithProgress(res, url, onProgress, init?.signal);
    const headers = (canCachePut || asResponse) ? extractSafeResponseHeaders(res, bytes.byteLength) : null;
    res = null;
    if (expectedHex) {
      try {
        await verifyBytesIfExpected(bytes, url, init?.signal, cache, false);
      } catch (err) {
        bytes = null;
        throw err;
      }
    }
    if (canCachePut) {
      try {
        await cache.put(url, new Response(bytes, { status: 200, statusText, headers }));
      } catch (err) {
        modelCacheErrorCount++;
        modelCachePutErrorCount++;
        reportCacheError(err, { op: 'put', cacheName, url });
      }
    }
    if (asResponse) return new Response(bytes, { status: 200, statusText, headers });
    return { ok: true, status, statusText, bytes, fromCache: false };
  }

  function cachedFetch(input, init) {
    return fetchArtifact(input, init, true);
  }

  cachedFetch.fetchBytes = (input, init) => fetchArtifact(input, init, false);
  cachedFetch.getCacheErrorCount = () => cacheErrorCount;
  cachedFetch.getCachePutErrorCount = () => cachePutErrorCount;
  return cachedFetch;
}

export async function hasCachedOcrModels(openCache = null) {
  try {
    const cache = await resolveNamedCache(openCache, OCR_MODEL_CACHE_NAME);
    if (!cache || typeof cache.keys !== 'function') return false;
    const keys = await cache.keys();
    if (!keys || typeof keys[Symbol.iterator] !== 'function') return false;
    let hasDet = false;
    let hasRec = false;
    let scanned = 0;
    for (const entry of keys) {
      if (scanned >= MAX_CACHE_KEYS) break;
      scanned++;
      const url = typeof entry === 'string' ? entry : String(entry?.url || '');
      if (!url || !url.includes('PP-OCRv6')) continue;
      if (/_det_/i.test(url)) hasDet = true;
      if (/_rec_/i.test(url)) hasRec = true;
      if (hasDet && hasRec) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function createCachedOcrFetch({
  fetchImpl = globalThis.fetch,
  openCache = null,
  cacheStorage = null,
  cacheName = OCR_MODEL_CACHE_NAME,
  onCacheHit = null,
  onCacheMiss = null,
  onCacheError = null,
} = {}) {
  return createCachedModelFetch({
    fetchImpl,
    openCache,
    cacheStorage,
    cacheName,
    onCacheHit,
    onCacheMiss,
    onProgress: null,
    onCacheError,
  });
}

async function getEngine(sourceLang, onStatus) {
  const lang = langInfo(sourceLang === 'auto' ? 'fr' : sourceLang).ocr || 'fr';
  if (onStatus) activeStatusCb = onStatus;
  if (!enginePromise || !shouldReuseOcrEngine(engineLang, lang, 'PP-OCRv6')) {
    const prevPromise = enginePromise;
    engineLang = lang;
    const notify = (msg) => {
      const cb = activeStatusCb || onStatus;
      if (cb) cb(msg);
    };
    const nextPromise = (async () => {
      if (prevPromise) {
        try {
          const prev = await prevPromise.catch(() => null);
          if (typeof prev?.destroy === 'function') await prev.destroy();
          else if (typeof prev?.dispose === 'function') await prev.dispose();
        } catch {}
      }
      const cached = await hasCachedOcrModels();
      notify(cached ? 'OCR: loading cached PP-OCRv6…' : 'OCR: downloading PP-OCRv6 (~30 MB, cached)…');
      const mod = await import(PADDLEOCR_CDN_URL);
      const cachedFetch = createCachedOcrFetch({
        onCacheMiss: (url) => {
          if (/PP-OCRv6/i.test(url)) {
            notify('OCR: downloading PP-OCRv6 (~30 MB, cached)…');
          }
        },
      });
      return mod.PaddleOCR.create({
        lang,
        ocrVersion: 'PP-OCRv6',
        ortOptions: { backend: 'auto' },
        fetch: cachedFetch,
      });
    })().catch((err) => {
      if (enginePromise === nextPromise) {
        enginePromise = null;
        engineLang = null;
      }
      throw err;
    }).finally(() => {
      if (enginePromise === nextPromise) activeStatusCb = null;
    });
    enginePromise = nextPromise;
  }
  return enginePromise;
}

export function extractOcrBox(item) {
  const raw = item?.poly || item?.box || item?.bbox;
  if (Array.isArray(raw) && raw.length === 4 && raw.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    const [a, b, c, d] = raw;
    const x0 = Math.min(a, c);
    const x1 = Math.max(a, c);
    const y0 = Math.min(b, d);
    const y1 = Math.max(b, d);
    return { poly: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], x0, y0, x1, y1 };
  }
  if (Array.isArray(raw) && raw.length > 0) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let validPts = 0;
    const ptCap = Math.min(raw.length, MAX_POLY_POINTS);
    for (let idx = 0; idx < ptCap; idx++) {
      const p = raw[idx];
      const x = Array.isArray(p) ? p[0] : p?.x;
      const y = Array.isArray(p) ? p[1] : p?.y;
      if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        validPts++;
      }
    }
    if (validPts > 0) {
      return {
        poly: raw,
        x0: minX,
        y0: minY,
        x1: maxX,
        y1: maxY,
      };
    }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const x0 = raw.x0 ?? raw.left ?? raw.x;
    const y0 = raw.y0 ?? raw.top ?? raw.y;
    const x1 = raw.x1 ?? raw.right ?? (typeof x0 === 'number' && typeof raw.width === 'number' ? x0 + raw.width : undefined);
    const y1 = raw.y1 ?? raw.bottom ?? (typeof y0 === 'number' && typeof raw.height === 'number' ? y0 + raw.height : undefined);
    if ([x0, y0, x1, y1].every((n) => typeof n === 'number' && Number.isFinite(n))) {
      const nx0 = Math.min(x0, x1);
      const nx1 = Math.max(x0, x1);
      const ny0 = Math.min(y0, y1);
      const ny1 = Math.max(y0, y1);
      return { poly: [[nx0, ny0], [nx1, ny0], [nx1, ny1], [nx0, ny1]], x0: nx0, y0: ny0, x1: nx1, y1: ny1 };
    }
  }
  return null;
}

function normalizeOcrItems(result) {
  const out = [];
  const rawItems = Array.isArray(result?.items) ? result.items : [];
  const cap = Math.min(rawItems.length, MAX_OCR_ITEMS);
  for (let idx = 0; idx < cap; idx++) {
    const i = rawItems[idx];
    const b = extractOcrBox(i);
    if (!b) continue;
    out.push({
      text: i.text || '',
      score: i.score ?? 1,
      poly: b.poly,
      x0: b.x0,
      y0: b.y0,
      x1: b.x1,
      y1: b.y1,
    });
  }
  return out;
}

function extractOcrPixels(input) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.getContext === 'function') {
    return getCanvasPixels(input);
  }
  const raw = input.data ?? input.rgba;
  if (
    raw &&
    (Array.isArray(raw) || ArrayBuffer.isView(raw)) &&
    Number.isInteger(input.width) &&
    Number.isInteger(input.height) &&
    input.width > 0 &&
    input.height > 0
  ) {
    return { data: raw, width: input.width, height: input.height };
  }
  return null;
}

function serializeOcrWorkerOpts(opts) {
  if (!opts || typeof opts !== 'object') return {};
  const rawParams = (opts.predictParams && typeof opts.predictParams === 'object')
    ? opts.predictParams
    : (opts.params && typeof opts.params === 'object' ? opts.params : opts);
  const predictParams = sanitizeOcrPredictParams(rawParams);
  if (Object.keys(predictParams).length === 0) return {};
  return { predictParams };
}

function parseOcrWorkerCall(arg0, arg1, arg2, arg3, arg4) {
  if (ArrayBuffer.isView(arg0) || Array.isArray(arg0)) {
    const isArg3Obj = Boolean(arg3 && typeof arg3 === 'object');
    const sourceLang = isArg3Obj
      ? (typeof arg3.sourceLang === 'string' && arg3.sourceLang ? arg3.sourceLang : 'fr')
      : (typeof arg3 === 'string' && arg3 ? arg3 : 'fr');
    const options = isArg3Obj ? arg3 : (arg4 && typeof arg4 === 'object' ? arg4 : {});
    const onStatus = typeof options.onStatus === 'function' ? options.onStatus : null;
    return {
      sourceCanvas: null,
      rawPixels: { data: arg0, width: arg1, height: arg2 },
      sourceLang,
      options,
      onStatus,
      canTransferZeroCopy: options.transferBuffer === true && options.copyBuffer !== true,
    };
  }
  const isArg1Obj = Boolean(arg1 && typeof arg1 === 'object');
  const sourceLang = isArg1Obj
    ? (typeof arg1.sourceLang === 'string' && arg1.sourceLang
      ? arg1.sourceLang
      : (typeof arg0?.sourceLang === 'string' && arg0.sourceLang ? arg0.sourceLang : 'fr'))
    : (typeof arg1 === 'string' && arg1
      ? arg1
      : (typeof arg0?.sourceLang === 'string' && arg0.sourceLang ? arg0.sourceLang : 'fr'));
  const rawOpts = isArg1Obj ? arg1 : arg2;
  const isFn = typeof rawOpts === 'function';
  const options = !isFn && rawOpts && typeof rawOpts === 'object'
    ? rawOpts
    : (arg3 && typeof arg3 === 'object' ? arg3 : {});
  const onStatus = isFn ? rawOpts : (typeof options.onStatus === 'function' ? options.onStatus : null);
  const isCanvas = Boolean(arg0 && typeof arg0 === 'object' && typeof arg0.getContext === 'function');
  if (isCanvas) {
    return {
      sourceCanvas: arg0,
      rawPixels: null,
      sourceLang,
      options,
      onStatus,
      canTransferZeroCopy: options.copyBuffer !== true,
    };
  }
  const rawData = arg0 && typeof arg0 === 'object' ? (arg0.data ?? arg0.rgba ?? null) : null;
  const hasDescriptor = Boolean(
    rawData &&
    (Array.isArray(rawData) || ArrayBuffer.isView(rawData)) &&
    Number.isInteger(arg0.width) &&
    Number.isInteger(arg0.height) &&
    arg0.width > 0 &&
    arg0.height > 0
  );
  const wantTransfer = arg0 && typeof arg0 === 'object' && arg0.transferBuffer !== undefined
    ? arg0.transferBuffer === true
    : options.transferBuffer === true;
  return {
    sourceCanvas: null,
    rawPixels: hasDescriptor ? { data: rawData, width: arg0.width, height: arg0.height } : null,
    sourceLang,
    options,
    onStatus,
    canTransferZeroCopy: wantTransfer && options.copyBuffer !== true,
  };
}

async function ocrCanvasInThread(canvasOrPixels, sourceLang = 'fr', options = {}) {
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : null;
  const signal = options.signal || null;
  const rawParams = (options.predictParams && typeof options.predictParams === 'object')
    ? options.predictParams
    : (options.params && typeof options.params === 'object' ? options.params : options);
  const predictParams = sanitizeOcrPredictParams(rawParams);
  const hasPredictParams = Object.keys(predictParams).length > 0;

  if (signal?.aborted) throw makeAbortError();
  const ocr = await getEngine(sourceLang, onStatus);
  if (signal?.aborted) throw makeAbortError();

  const isCanvasTarget = Boolean(
    canvasOrPixels &&
    typeof canvasOrPixels === 'object' &&
    (typeof canvasOrPixels.getContext === 'function' || typeof canvasOrPixels.toBlob === 'function')
  );

  if (isCanvasTarget) {
    let result;
    try {
      const predicted = hasPredictParams
        ? await ocr.predict(canvasOrPixels, predictParams)
        : await ocr.predict(canvasOrPixels);
      result = Array.isArray(predicted) ? predicted[0] : predicted;
    } catch {
      if (signal?.aborted) throw makeAbortError();
      if (typeof canvasOrPixels.toBlob !== 'function') {
        throw new Error('OCR canvas snapshot failed');
      }
      const blob = await new Promise((res) => canvasOrPixels.toBlob(res, 'image/png'));
      if (!blob) throw new Error('OCR canvas snapshot failed');
      const predicted = hasPredictParams
        ? await ocr.predict(blob, predictParams)
        : await ocr.predict(blob);
      result = Array.isArray(predicted) ? predicted[0] : predicted;
    }
    return normalizeOcrItems(result);
  }

  const pixels = extractOcrPixels(canvasOrPixels);
  invariant(Boolean(pixels), 'ocrCanvas requires a canvas or RGBA pixel descriptor');
  const byteLen = pixels.width * pixels.height * 4;
  invariant(
    pixels.data && typeof pixels.data.length === 'number' && pixels.data.length >= byteLen,
    `OCR pixel buffer too short or detached: ${pixels.data?.length} < ${byteLen}`
  );

  let clamped;
  if (
    pixels.data instanceof Uint8ClampedArray &&
    pixels.data.length === byteLen &&
    pixels.data.buffer instanceof ArrayBuffer
  ) {
    clamped = pixels.data;
  } else if (pixels.data instanceof Uint8ClampedArray || pixels.data instanceof Uint8Array) {
    clamped = new Uint8ClampedArray(byteLen);
    clamped.set(new Uint8ClampedArray(pixels.data.buffer, pixels.data.byteOffset, byteLen));
  } else {
    clamped = new Uint8ClampedArray(byteLen);
    for (let i = 0; i < byteLen; i++) clamped[i] = pixels.data[i];
  }

  if (
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function' &&
    typeof ImageData === 'function'
  ) {
    const tmpCanvas = document.createElement('canvas');
    tmpCanvas.width = pixels.width;
    tmpCanvas.height = pixels.height;
    try {
      const ctx = tmpCanvas.getContext('2d');
      if (ctx && typeof ctx.putImageData === 'function') {
        ctx.putImageData(new ImageData(clamped, pixels.width, pixels.height), 0, 0);
        let result;
        try {
          const predicted = hasPredictParams
            ? await ocr.predict(tmpCanvas, predictParams)
            : await ocr.predict(tmpCanvas);
          result = Array.isArray(predicted) ? predicted[0] : predicted;
        } catch {
          if (signal?.aborted) throw makeAbortError();
          const blob = await new Promise((res) => tmpCanvas.toBlob(res, 'image/png'));
          if (!blob) throw new Error('OCR canvas snapshot failed');
          const predicted = hasPredictParams
            ? await ocr.predict(blob, predictParams)
            : await ocr.predict(blob);
          result = Array.isArray(predicted) ? predicted[0] : predicted;
        }
        return normalizeOcrItems(result);
      }
    } finally {
      tmpCanvas.width = 0;
      tmpCanvas.height = 0;
    }
  }

  invariant(
    typeof ocr?.cv?.matFromImageData === 'function' && typeof ocr?.cv?.Mat === 'function',
    'In-thread pixel OCR requires DOM canvas or OpenCV cv.Mat'
  );
  const mat = ocr.cv.matFromImageData({ data: clamped, width: pixels.width, height: pixels.height });
  try {
    invariant(Boolean(mat) && mat instanceof ocr.cv.Mat, 'In-thread pixel OCR failed to allocate cv.Mat');
    const predicted = hasPredictParams
      ? await ocr.predict(mat, predictParams)
      : await ocr.predict(mat);
    const result = Array.isArray(predicted) ? predicted[0] : predicted;
    return normalizeOcrItems(result);
  } finally {
    if (mat && typeof mat.delete === 'function') {
      try { mat.delete(); } catch {}
    }
  }
}

function createManagedWorkerClient({
  label,
  defaultWorkerRelUrl,
  taskKind,
  metaField,
  resultField,
  handleProgress = false,
  WorkerCtor = null,
  workerUrl = null,
  maxPending = 256,
  maxPendingCap = MAX_OCR_WORKER_PENDING,
}) {
  invariant(typeof label === 'string' && label.length > 0, 'Managed worker client requires label');
  invariant(typeof defaultWorkerRelUrl === 'string' && defaultWorkerRelUrl.length > 0, 'Managed worker client requires defaultWorkerRelUrl');
  invariant(typeof taskKind === 'string' && taskKind.length > 0, 'Managed worker client requires taskKind');
  const pendingCap = Number.isInteger(maxPending) && maxPending >= 1
    ? Math.min(maxPendingCap, maxPending)
    : 256;
  invariant(
    Number.isInteger(pendingCap) && pendingCap >= 1 && pendingCap <= maxPendingCap,
    `Invalid ${label} maxPending: ${maxPending}`
  );

  let worker = null;
  let workerReady = false;
  let lastMeta = null;
  let seq = 0;
  let activeWorkerGen = 0;
  const pending = new Map();

  function resolveWorkerCtor() {
    if (typeof WorkerCtor === 'function') return WorkerCtor;
    if (typeof globalThis !== 'undefined' && typeof globalThis.Worker === 'function') {
      return globalThis.Worker;
    }
    return null;
  }

  function detachAndKillWorker(w) {
    if (!w) return;
    try { w.onmessage = null; } catch {}
    try { w.onerror = null; } catch {}
    try { w.onmessageerror = null; } catch {}
    try { if (typeof w.terminate === 'function') w.terminate(); } catch {}
  }

  function terminate(reason = `${label} terminated`, terminateOpts = null) {
    activeWorkerGen++;
    workerReady = false;
    lastMeta = null;
    const oldWorker = worker;
    worker = null;
    detachAndKillWorker(oldWorker);
    const toReject = [...pending.values()];
    pending.clear();
    invariant(worker === null && !workerReady && pending.size === 0, `${label} terminate failed to clear state`);
    const errName = typeof terminateOpts?.errorName === 'string' && terminateOpts.errorName ? terminateOpts.errorName : null;
    for (const entry of toReject) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.cleanup();
      const err = new Error(reason);
      if (errName) err.name = errName;
      entry.reject(err);
    }
  }

  function handleWorkerCrash(gen, w, errMsg) {
    if (gen !== activeWorkerGen || w !== worker) return;
    const wasReady = workerReady;
    const inflight = [...pending.values()];
    activeWorkerGen++;
    workerReady = false;
    lastMeta = null;
    worker = null;
    pending.clear();
    detachAndKillWorker(w);
    invariant(worker === null && !workerReady && pending.size === 0, `${label} crash handler failed to clear state`);

    const msg = typeof errMsg === 'string' && errMsg ? errMsg : `${label} failed`;
    for (const entry of inflight) {
      if (entry.settled) continue;
      entry.settled = true;
      entry.cleanup();
      if (entry.kind === taskKind && !wasReady && typeof entry.fallback === 'function') {
        if (entry.signal?.aborted) {
          entry.reject(makeAbortError());
        } else {
          Promise.resolve().then(() => entry.fallback(entry.fallbackArgs)).then(entry.resolve, entry.reject);
        }
      } else {
        entry.reject(new Error(msg));
      }
    }
  }

  function attachWorkerHandlers(w, gen) {
    w.onmessage = (e) => {
      if (gen !== activeWorkerGen || w !== worker) return;
      const d = e?.data;
      if (!d || typeof d !== 'object') return;

      if (d.type === 'ready') {
        workerReady = true;
        if (metaField && typeof d[metaField] === 'string' && d[metaField]) lastMeta = d[metaField];
        return;
      }

      if (d.type === 'fatal') {
        handleWorkerCrash(gen, w, d.message || d.error || `${label} fatal error`);
        return;
      }

      const entry = pending.get(d.id);
      if (!entry || entry.settled) return;

      if (d.type === 'pong') {
        if (entry.kind !== 'ping') return;
        workerReady = true;
        pending.delete(d.id);
        entry.settled = true;
        entry.cleanup();
        entry.resolve({ ok: true, id: d.id });
        return;
      }

      if (d.type === 'status') {
        if (entry.onStatus && typeof d.text === 'string') {
          try { entry.onStatus(d.text); } catch {}
        }
        return;
      }

      if (handleProgress && d.type === 'progress') {
        if (entry.onProgress) {
          const loaded = Number(d.loaded) || 0;
          const total = Number(d.total) || 0;
          const pct = d.pct !== undefined && d.pct !== null
            ? Number(d.pct)
            : (total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : null);
          try { entry.onProgress({ loaded, total, pct }); } catch {}
        }
        return;
      }

      if (d.type === 'result') {
        if (entry.kind !== taskKind) return;
        workerReady = true;
        if (metaField && typeof d[metaField] === 'string' && d[metaField]) lastMeta = d[metaField];
        pending.delete(d.id);
        entry.settled = true;
        entry.cleanup();
        entry.resolve(Array.isArray(d[resultField]) ? d[resultField] : []);
        return;
      }

      if (d.type === 'error') {
        pending.delete(d.id);
        entry.settled = true;
        entry.cleanup();
        const err = new Error(typeof d.message === 'string' && d.message ? d.message : `${label} error`);
        if (typeof d.name === 'string' && d.name) err.name = d.name;
        if (typeof d.code === 'string' && d.code) err.code = d.code;
        entry.reject(err);
      }
    };

    w.onerror = (ev) => {
      handleWorkerCrash(gen, w, ev?.message || `${label} error`);
    };

    w.onmessageerror = () => {
      handleWorkerCrash(gen, w, `${label} message deserialization error`);
    };
  }

  function ensureWorker() {
    if (worker) return { worker, gen: activeWorkerGen, error: null };
    const Ctor = resolveWorkerCtor();
    if (typeof Ctor !== 'function') {
      return { worker: null, gen: activeWorkerGen, error: new Error('Worker API is not available') };
    }
    const url = workerUrl ?? new URL(defaultWorkerRelUrl, import.meta.url);
    let created;
    try {
      created = new Ctor(url, { type: 'module' });
    } catch (err) {
      return {
        worker: null,
        gen: activeWorkerGen,
        error: err instanceof Error ? err : new Error(String(err)),
      };
    }
    activeWorkerGen++;
    const gen = activeWorkerGen;
    worker = created;
    workerReady = false;
    lastMeta = null;
    attachWorkerHandlers(created, gen);
    return { worker: created, gen, error: null };
  }

  function registerPending({
    kind,
    signal,
    timeoutMs = 0,
    onStatus = null,
    onProgress = null,
    fallback = null,
    fallbackArgs = null,
    onAbortCancel = null,
    send,
    onSendError = null,
  }) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      let timer = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal && onAbort) {
          signal.removeEventListener('abort', onAbort);
        }
      };
      const entry = {
        id,
        kind,
        resolve,
        reject,
        onStatus,
        onProgress,
        signal,
        cleanup,
        fallback,
        fallbackArgs,
        settled: false,
      };
      const onAbort = () => {
        if (entry.settled) return;
        pending.delete(id);
        entry.settled = true;
        cleanup();
        if (typeof onAbortCancel === 'function') onAbortCancel(id);
        reject(makeAbortError());
      };
      if (signal && typeof signal.addEventListener === 'function') {
        if (signal.aborted) {
          entry.settled = true;
          reject(makeAbortError());
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (entry.settled) return;
          pending.delete(id);
          entry.settled = true;
          cleanup();
          const err = new Error(`${label} ${kind} timed out after ${timeoutMs}ms`);
          err.name = 'TimeoutError';
          reject(err);
        }, timeoutMs);
      }
      pending.set(id, entry);
      invariant(pending.size <= pendingCap, `${label} pending map exceeded capacity`);
      try {
        send(id);
      } catch (err) {
        if (!entry.settled) {
          pending.delete(id);
          entry.settled = true;
          cleanup();
          if (typeof onSendError === 'function') onSendError(err, resolve, reject);
          else reject(err);
        }
      }
    });
  }

  function ping(opts = {}) {
    const signal = opts?.signal || null;
    const timeoutMs = Number(opts?.timeoutMs) || 0;
    if (signal?.aborted) return Promise.reject(makeAbortError());
    if (pending.size >= pendingCap) {
      return Promise.reject(new Error(`${label} pending capacity exceeded (${pendingCap})`));
    }
    const { worker: w, error: spawnErr } = ensureWorker();
    if (spawnErr || !w) {
      return Promise.reject(spawnErr || new Error(`${label} is unavailable`));
    }
    return registerPending({
      kind: 'ping',
      signal,
      timeoutMs,
      send: (id) => w.postMessage({ type: 'ping', id }),
    });
  }

  function dispatchTask({
    pixels,
    copyBuffer,
    signal,
    onStatus,
    onProgress = null,
    useWorker = true,
    disabledFallbackMsg,
    fallback,
    fallbackArgs,
    onPreReadyBackup = null,
    buildMessage,
  }) {
    const runFallback = (errIfUnavailable) => {
      if (signal?.aborted) return Promise.reject(makeAbortError());
      if (typeof fallback === 'function') {
        return Promise.resolve().then(() => fallback(fallbackArgs));
      }
      return Promise.reject(errIfUnavailable);
    };

    if (useWorker === false) {
      return runFallback(new Error(disabledFallbackMsg));
    }
    if (pending.size >= pendingCap) {
      return Promise.reject(new Error(`${label} pending capacity exceeded (${pendingCap})`));
    }
    const { worker: w, gen, error: spawnErr } = ensureWorker();
    if (spawnErr || !w) {
      return runFallback(spawnErr || new Error(`${label} is unavailable`));
    }

    const { buffer: transferBuf, copied: transferCopied } = prepareTransferableRgba(pixels.data, pixels.width, pixels.height, {
      copyBuffer,
    });
    if (!workerReady && !transferCopied && typeof fallback === 'function') {
      const minBytes = pixels.width * pixels.height * 4;
      const backup = new Uint8ClampedArray(pixels.data.length);
      backup.set(pixels.data);
      invariant(
        backup.buffer.byteLength >= minBytes && backup.length >= minBytes,
        `${label} pre-ready fallback RGBA backup allocation failed`
      );
      fallbackArgs.rgba = backup;
      if (typeof onPreReadyBackup === 'function') onPreReadyBackup(backup);
    }

    return registerPending({
      kind: taskKind,
      signal,
      onStatus,
      onProgress,
      fallback,
      fallbackArgs,
      onAbortCancel: (id) => {
        if (worker === w && activeWorkerGen === gen) {
          try { w.postMessage({ type: 'cancel', id }); } catch {}
          terminate(`${label} restarted after cancellation`, { errorName: 'AbortError' });
        }
      },
      send: (id) => w.postMessage(buildMessage(id, transferBuf), [transferBuf]),
      onSendError: (err, resolve, reject) => {
        if (!workerReady && typeof fallback === 'function') {
          if (worker === w && activeWorkerGen === gen) {
            terminate(`${label} postMessage failed before readiness`);
          }
          runFallback(err).then(resolve, reject);
        } else {
          reject(err);
        }
      },
    });
  }

  return {
    ping,
    terminate,
    dispatchTask,
    isReady: () => workerReady && Boolean(worker),
    pendingCount: () => pending.size,
    lastMeta: () => lastMeta,
  };
}

function createWorkerClientRegistry({ label, createClient }) {
  let defaultClient = null;
  let customEntry = null;

  function getDefault() {
    if (!defaultClient) {
      defaultClient = createClient({});
    }
    return defaultClient;
  }

  function getCustom(WorkerCtor, workerUrl) {
    const urlKey = workerUrl ? String(workerUrl) : '';
    if (
      customEntry &&
      customEntry.WorkerCtor === WorkerCtor &&
      customEntry.urlKey === urlKey
    ) {
      return customEntry.client;
    }
    if (customEntry) {
      customEntry.client.terminate(`Replaced custom ${label}`);
      customEntry = null;
    }
    const client = createClient({ WorkerCtor, workerUrl });
    customEntry = { WorkerCtor, urlKey, client };
    return client;
  }

  function isReady() {
    return Boolean(
      (defaultClient && defaultClient.isReady()) ||
      (customEntry && customEntry.client.isReady())
    );
  }

  function terminate(reason = `${label} terminated`) {
    if (defaultClient) {
      defaultClient.terminate(reason);
    }
    if (customEntry) {
      customEntry.client.terminate(reason);
      customEntry = null;
    }
    invariant(!isReady(), `terminate ${label} left worker ready`);
  }

  function ping(opts = {}) {
    if (typeof opts?.WorkerCtor === 'function' || typeof opts?.workerUrl === 'string' || opts?.workerUrl instanceof URL) {
      return getCustom(opts.WorkerCtor || null, opts.workerUrl || null).ping(opts);
    }
    return getDefault().ping(opts);
  }

  return { getDefault, getCustom, isReady, terminate, ping };
}

export function createOcrWorkerClient({
  WorkerCtor = null,
  workerUrl = null,
  maxPending = 256,
  fallbackOcr = null,
} = {}) {
  const managed = createManagedWorkerClient({
    label: 'OCR worker',
    defaultWorkerRelUrl: './workers/ocr.worker.js',
    taskKind: 'ocr',
    metaField: 'lang',
    resultField: 'items',
    handleProgress: false,
    WorkerCtor,
    workerUrl,
    maxPending,
    maxPendingCap: MAX_OCR_WORKER_PENDING,
  });

  function ocr(arg0, arg1, arg2, arg3, arg4) {
    const parsed = parseOcrWorkerCall(arg0, arg1, arg2, arg3, arg4);
    const { sourceCanvas, rawPixels, sourceLang, options, onStatus, canTransferZeroCopy } = parsed;
    const signal = options.signal || null;
    if (signal?.aborted) return Promise.reject(makeAbortError());

    const pixels = rawPixels || (sourceCanvas ? getCanvasPixels(sourceCanvas) : null);
    invariant(Boolean(pixels), 'OCR worker requires a canvas or RGBA image buffer');
    invariant(
      Number.isInteger(pixels.width) && pixels.width >= 1 && Number.isInteger(pixels.height) && pixels.height >= 1,
      `OCR worker invalid image dimensions: ${pixels.width}x${pixels.height}`
    );
    const minBytes = pixels.width * pixels.height * 4;
    invariant(
      pixels.data && typeof pixels.data.length === 'number' && pixels.data.length >= minBytes,
      `OCR worker RGBA buffer too short: ${pixels.data?.length} < ${minBytes}`
    );

    const effFallback = typeof options.fallbackOcr === 'function' ? options.fallbackOcr : fallbackOcr;
    const fallbackArgs = {
      canvas: sourceCanvas,
      input: sourceCanvas || { data: pixels.data, width: pixels.width, height: pixels.height },
      rgba: pixels.data,
      width: pixels.width,
      height: pixels.height,
      sourceLang,
      opts: options,
      signal,
      onStatus,
    };
    const wireOpts = serializeOcrWorkerOpts(options);

    return managed.dispatchTask({
      pixels,
      copyBuffer: !canTransferZeroCopy,
      signal,
      onStatus,
      useWorker: options.useWorker,
      disabledFallbackMsg: 'OCR worker disabled and no fallback provided',
      fallback: effFallback,
      fallbackArgs,
      onPreReadyBackup: (backup) => {
        if (!sourceCanvas) {
          fallbackArgs.input = { data: backup, width: pixels.width, height: pixels.height };
        }
      },
      buildMessage: (id, transferBuf) => ({
        type: 'ocr',
        id,
        rgbaBuffer: transferBuf,
        width: pixels.width,
        height: pixels.height,
        sourceLang,
        opts: wireOpts,
      }),
    });
  }

  return {
    ocr,
    ping: managed.ping,
    terminate: managed.terminate,
    isReady: managed.isReady,
    pendingCount: managed.pendingCount,
    lastLang: managed.lastMeta,
  };
}

function runOcrInThreadFallbackFromArgs(args) {
  const hasDomCanvas = Boolean(args.canvas && typeof args.canvas.getContext === 'function');
  const target = hasDomCanvas ? args.canvas : { data: args.rgba, width: args.width, height: args.height };
  return ocrCanvasInThread(target, args.sourceLang || 'fr', args.opts || {});
}

const ocrWorkerRegistry = createWorkerClientRegistry({
  label: 'OCR worker',
  createClient: ({ WorkerCtor = null, workerUrl = null }) => createOcrWorkerClient({
    WorkerCtor,
    workerUrl,
    fallbackOcr: runOcrInThreadFallbackFromArgs,
  }),
});

export function isOcrWorkerReady() {
  return ocrWorkerRegistry.isReady();
}

export function terminateOcrWorker(reason = 'OCR worker terminated') {
  ocrWorkerRegistry.terminate(reason);
}

export function pingOcrWorker(opts = {}) {
  return ocrWorkerRegistry.ping(opts);
}

export function ocrCanvas(canvasOrPixels, sourceLang = 'fr', opts = {}, extraOpts = null) {
  const isFn = typeof opts === 'function';
  const options = !isFn && opts && typeof opts === 'object'
    ? opts
    : (extraOpts && typeof extraOpts === 'object' ? extraOpts : {});
  const onStatus = isFn ? opts : (typeof options.onStatus === 'function' ? options.onStatus : null);
  const priority = options.priority || 'high';
  const signal = options.signal;
  const normalizedOpts = onStatus && options.onStatus !== onStatus
    ? { ...options, onStatus }
    : options;

  return defaultOcrQueue.enqueue(async () => {
    if (signal?.aborted) throw makeAbortError();

    if (normalizedOpts.workerClient && typeof normalizedOpts.workerClient.ocr === 'function') {
      return await normalizedOpts.workerClient.ocr(canvasOrPixels, sourceLang, normalizedOpts);
    }

    const hasExplicitWorkerCtor = typeof normalizedOpts.WorkerCtor === 'function';
    const hasExplicitWorkerUrl = typeof normalizedOpts.workerUrl === 'string' || normalizedOpts.workerUrl instanceof URL;
    const shouldUseWorker = normalizedOpts.useWorker !== false && (
      hasExplicitWorkerCtor ||
      typeof Worker === 'function'
    );

    if (shouldUseWorker) {
      const client = (hasExplicitWorkerCtor || hasExplicitWorkerUrl)
        ? ocrWorkerRegistry.getCustom(normalizedOpts.WorkerCtor || null, normalizedOpts.workerUrl || null)
        : ocrWorkerRegistry.getDefault();
      return await client.ocr(canvasOrPixels, sourceLang, normalizedOpts);
    }

    return await ocrCanvasInThread(canvasOrPixels, sourceLang, normalizedOpts);
  }, { priority, signal });
}

function unwrapTensor(val) {
  if (!val) return { data: null, dims: null };
  if (Array.isArray(val) || ArrayBuffer.isView(val)) {
    return { data: val, dims: null };
  }
  if (typeof val === 'object' && val.data && (Array.isArray(val.data) || ArrayBuffer.isView(val.data))) {
    return { data: val.data, dims: Array.isArray(val.dims) ? val.dims : null };
  }
  return { data: null, dims: null };
}

function resolveHeronLabels(opts) {
  const rawArr = Array.isArray(opts?.classLabels) && opts.classLabels.length > 0
    ? opts.classLabels
    : (Array.isArray(opts?.labels) && opts.labels.length > 0 && typeof opts.labels[0] === 'string'
      ? opts.labels
      : null);
  if (rawArr) {
    return rawArr.map((raw, idx) => normalizeHeronLabel(String(raw || '')) || String(raw || HERON_LABELS[idx] || `Class-${idx}`));
  }
  if (opts?.id2label && typeof opts.id2label === 'object') {
    const keys = Object.keys(opts.id2label)
      .map((k) => Number(k))
      .filter((n) => Number.isInteger(n) && n >= 0 && n < MAX_HERON_CLASSES);
    if (keys.length > 0) {
      const maxId = Math.max(...keys);
      const out = new Array(maxId + 1);
      for (let i = 0; i <= maxId; i++) {
        const raw = opts.id2label[String(i)] ?? opts.id2label[i];
        out[i] = normalizeHeronLabel(String(raw || '')) || String(raw || HERON_LABELS[i] || `Class-${i}`);
      }
      return out;
    }
  }
  return HERON_LABELS;
}

function stableSigmoid(z) {
  if (z >= 0) {
    const ez = Math.exp(-z);
    return 1 / (1 + ez);
  }
  const ez = Math.exp(z);
  return ez / (1 + ez);
}

function boxIou(a, b) {
  const ox = Math.min(a.x1, b.x1) - Math.max(a.x, b.x);
  if (ox <= 0) return 0;
  const oy = Math.min(a.y1, b.y1) - Math.max(a.y, b.y);
  if (oy <= 0) return 0;
  const inter = ox * oy;
  const union = a.area + b.area - inter;
  return union > 0 ? inter / union : 0;
}

function finalizeHeronCandidates(candidates, pageW, pageH, {
  iouThreshold,
  crossClassIouThreshold,
  classAware,
  maxDetections,
  candCap,
  fnName,
}) {
  candidates.sort((a, b) => (b.score - a.score) || (a.y - b.y) || (a.x - b.x) || compareCodeUnits(a.label, b.label));

  const kept = [];
  const candLimit = Math.min(candidates.length, candCap);
  for (let i = 0; i < candLimit && kept.length < maxDetections; i++) {
    const cand = candidates[i];
    let suppressed = false;
    for (let j = 0; j < kept.length; j++) {
      const prev = kept[j];
      if (classAware && prev.label !== cand.label) continue;
      const thresh = prev.label === cand.label ? iouThreshold : crossClassIouThreshold;
      if (thresh <= 1 && boxIou(prev, cand) >= thresh) {
        suppressed = true;
        break;
      }
    }
    if (!suppressed) kept.push(cand);
  }

  const out = new Array(kept.length);
  for (let i = 0; i < kept.length; i++) {
    const r = kept[i];
    const item = {
      id: i,
      label: r.label,
      score: r.score,
      x: r.x,
      y: r.y,
      w: r.w,
      h: r.h,
    };
    invariant(
      Number.isInteger(item.id) && item.id >= 0 &&
      typeof item.label === 'string' && item.label.length > 0 &&
      Number.isFinite(item.score) && item.score >= 0 && item.score <= 1 &&
      Number.isFinite(item.x) && Number.isFinite(item.y) &&
      Number.isFinite(item.w) && Number.isFinite(item.h) &&
      item.w > 0 && item.h > 0 &&
      item.x >= 0 && item.y >= 0 &&
      item.x + item.w <= pageW + 1e-6 && item.y + item.h <= pageH + 1e-6,
      `${fnName} produced invalid region`
    );
    out[i] = item;
  }
  return out;
}

export function decodeHeronDetections(logits, predBoxes, pageW, pageH, opts = {}) {
  invariant(
    Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0,
    `decodeHeronDetections invalid page dimensions: ${pageW}x${pageH}`
  );

  const lWrap = unwrapTensor(logits);
  const bWrap = unwrapTensor(predBoxes);
  if (!lWrap.data || !bWrap.data || lWrap.data.length === 0 || bWrap.data.length === 0) {
    return [];
  }

  const labels = resolveHeronLabels(opts);
  const inferredClasses = (lWrap.dims && lWrap.dims.length >= 2 && Number.isInteger(lWrap.dims[lWrap.dims.length - 1]))
    ? lWrap.dims[lWrap.dims.length - 1]
    : labels.length;
  const numClasses = opts?.numClasses ?? inferredClasses;
  invariant(
    Number.isInteger(numClasses) && numClasses >= 1 && numClasses <= MAX_HERON_CLASSES,
    `decodeHeronDetections invalid numClasses: ${numClasses}`
  );

  const maxQueriesFromLogits = Math.floor(lWrap.data.length / numClasses);
  const maxQueriesFromBoxes = Math.floor(bWrap.data.length / 4);
  const availQueries = Math.min(maxQueriesFromLogits, maxQueriesFromBoxes);
  if (availQueries <= 0) return [];

  const reqQueries = opts?.numQueries ?? (
    bWrap.dims && bWrap.dims.length >= 2 && Number.isInteger(bWrap.dims[bWrap.dims.length - 2])
      ? bWrap.dims[bWrap.dims.length - 2]
      : availQueries
  );
  const numQueries = Math.min(availQueries, Math.max(0, Math.min(MAX_HERON_QUERIES, Math.floor(reqQueries))));
  if (numQueries <= 0) return [];

  const scoreThreshold = Number.isFinite(opts?.scoreThreshold)
    ? Math.max(0, Math.min(1, opts.scoreThreshold))
    : 0.35;
  const iouThreshold = Number.isFinite(opts?.iouThreshold)
    ? Math.max(0, Math.min(1, opts.iouThreshold))
    : 0.55;
  const crossClassIouThreshold = Number.isFinite(opts?.crossClassIouThreshold)
    ? Math.max(0, Math.min(1, opts.crossClassIouThreshold))
    : iouThreshold;
  const classAware = Boolean(opts?.classAware);
  const maxDetections = Number.isInteger(opts?.maxDetections) && opts.maxDetections > 0
    ? Math.min(MAX_HERON_QUERIES, opts.maxDetections)
    : 300;

  const logitsData = lWrap.data;
  const boxesData = bWrap.data;
  const candidates = [];
  const maxCandidates = MAX_HERON_QUERIES * 4;

  for (let q = 0; q < numQueries; q++) {
    const bOff = q * 4;
    const cx = boxesData[bOff];
    const cy = boxesData[bOff + 1];
    const bw = boxesData[bOff + 2];
    const bh = boxesData[bOff + 3];
    if (
      !Number.isFinite(cx) || !Number.isFinite(cy) ||
      !Number.isFinite(bw) || !Number.isFinite(bh) ||
      bw <= 0 || bh <= 0
    ) {
      continue;
    }

    const x0 = Math.max(0, Math.min(pageW, (cx - bw * 0.5) * pageW));
    const y0 = Math.max(0, Math.min(pageH, (cy - bh * 0.5) * pageH));
    const x1 = Math.max(0, Math.min(pageW, (cx + bw * 0.5) * pageW));
    const y1 = Math.max(0, Math.min(pageH, (cy + bh * 0.5) * pageH));
    const w = x1 - x0;
    const h = y1 - y0;
    if (!(w > 1e-4 && h > 1e-4)) continue;

    const lOff = q * numClasses;
    if (!classAware) {
      let bestC = -1;
      let bestScore = -1;
      for (let c = 0; c < numClasses; c++) {
        const z = logitsData[lOff + c];
        if (!Number.isFinite(z)) continue;
        const p = stableSigmoid(z);
        if (p > bestScore) {
          bestScore = p;
          bestC = c;
        }
      }
      if (bestC >= 0 && bestScore >= scoreThreshold && candidates.length < maxCandidates) {
        const label = labels[bestC] || HERON_LABELS[bestC] || `Class-${bestC}`;
        candidates.push({ label, score: bestScore, x: x0, y: y0, w, h, x1, y1, area: w * h });
      }
    } else {
      for (let c = 0; c < numClasses; c++) {
        const z = logitsData[lOff + c];
        if (!Number.isFinite(z)) continue;
        const p = stableSigmoid(z);
        if (p >= scoreThreshold && candidates.length < maxCandidates) {
          const label = labels[c] || HERON_LABELS[c] || `Class-${c}`;
          candidates.push({ label, score: p, x: x0, y: y0, w, h, x1, y1, area: w * h });
        }
      }
    }
  }

  return finalizeHeronCandidates(candidates, pageW, pageH, {
    iouThreshold,
    crossClassIouThreshold,
    classAware,
    maxDetections,
    candCap: maxCandidates,
    fnName: 'decodeHeronDetections',
  });
}

export function decodeHeronPostprocessedDetections(labels, boxes, scores, pageW, pageH, opts = {}) {
  invariant(
    Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0,
    `decodeHeronPostprocessedDetections invalid page dimensions: ${pageW}x${pageH}`
  );

  const origSizes = opts?.origTargetSizes ?? opts?.orig_target_sizes;
  const srcW = opts?.srcW !== undefined && opts?.srcW !== null
    ? Number(opts.srcW)
    : (origSizes && origSizes.length >= 2 ? Number(origSizes[0]) : pageW);
  const srcH = opts?.srcH !== undefined && opts?.srcH !== null
    ? Number(opts.srcH)
    : (origSizes && origSizes.length >= 2 ? Number(origSizes[1]) : pageH);
  invariant(
    Number.isFinite(srcW) && Number.isFinite(srcH) && srcW > 0 && srcH > 0,
    `decodeHeronPostprocessedDetections invalid source dimensions: ${srcW}x${srcH}`
  );

  const lWrap = unwrapTensor(labels);
  const bWrap = unwrapTensor(boxes);
  const sWrap = unwrapTensor(scores);
  if (
    !lWrap.data || !bWrap.data || !sWrap.data ||
    lWrap.data.length === 0 || bWrap.data.length === 0 || sWrap.data.length === 0
  ) {
    return [];
  }

  const availQueries = Math.min(
    lWrap.data.length,
    sWrap.data.length,
    Math.floor(bWrap.data.length / 4)
  );
  if (availQueries <= 0) return [];

  const reqQueries = opts?.numQueries ?? (
    bWrap.dims && bWrap.dims.length >= 2 && Number.isInteger(bWrap.dims[bWrap.dims.length - 2])
      ? bWrap.dims[bWrap.dims.length - 2]
      : availQueries
  );
  const numQueries = Math.min(availQueries, Math.max(0, Math.min(MAX_HERON_QUERIES, Math.floor(reqQueries))));
  if (numQueries <= 0) return [];

  const labelTable = resolveHeronLabels(opts);
  const scoreThreshold = Number.isFinite(opts?.scoreThreshold)
    ? Math.max(0, Math.min(1, opts.scoreThreshold))
    : 0.35;
  const iouThreshold = Number.isFinite(opts?.iouThreshold)
    ? Math.max(0, Math.min(1, opts.iouThreshold))
    : 0.55;
  const crossClassIouThreshold = opts?.crossClassIouThreshold === false || opts?.crossClassIouThreshold === null
    ? Infinity
    : (Number.isFinite(opts?.crossClassIouThreshold)
      ? Math.max(0, Math.min(1, opts.crossClassIouThreshold))
      : 0.70);
  const classAware = Boolean(opts?.classAware);
  const maxDetections = Number.isInteger(opts?.maxDetections) && opts.maxDetections > 0
    ? Math.min(MAX_HERON_QUERIES, opts.maxDetections)
    : 300;

  const scaleX = pageW / srcW;
  const scaleY = pageH / srcH;
  const labelsData = lWrap.data;
  const boxesData = bWrap.data;
  const scoresData = sWrap.data;
  const candidates = [];

  for (let q = 0; q < numQueries; q++) {
    const score = Number(scoresData[q]);
    if (!Number.isFinite(score) || score < 0 || score > 1 || score < scoreThreshold) {
      continue;
    }

    const rawLabel = labelsData[q];
    let classId = -1;
    if (typeof rawLabel === 'bigint') {
      if (rawLabel >= 0n && rawLabel < BigInt(MAX_HERON_CLASSES)) {
        classId = Number(rawLabel);
      }
    } else if (typeof rawLabel === 'number' && Number.isInteger(rawLabel) && rawLabel >= 0 && rawLabel < MAX_HERON_CLASSES) {
      classId = rawLabel;
    }
    if (classId < 0) continue;

    const bOff = q * 4;
    const rx0 = Number(boxesData[bOff]);
    const ry0 = Number(boxesData[bOff + 1]);
    const rx1 = Number(boxesData[bOff + 2]);
    const ry1 = Number(boxesData[bOff + 3]);
    if (
      !Number.isFinite(rx0) || !Number.isFinite(ry0) ||
      !Number.isFinite(rx1) || !Number.isFinite(ry1) ||
      !(rx1 > rx0 && ry1 > ry0)
    ) {
      continue;
    }

    const x0 = Math.max(0, Math.min(pageW, rx0 * scaleX));
    const y0 = Math.max(0, Math.min(pageH, ry0 * scaleY));
    const x1 = Math.max(0, Math.min(pageW, rx1 * scaleX));
    const y1 = Math.max(0, Math.min(pageH, ry1 * scaleY));
    const w = x1 - x0;
    const h = y1 - y0;
    if (!(w > 1e-4 && h > 1e-4)) continue;

    const label = labelTable[classId] || HERON_LABELS[classId] || `Class-${classId}`;
    candidates.push({ label, score, x: x0, y: y0, w, h, x1, y1, area: w * h });
  }

  return finalizeHeronCandidates(candidates, pageW, pageH, {
    iouThreshold,
    crossClassIouThreshold,
    classAware,
    maxDetections,
    candCap: MAX_HERON_QUERIES,
    fnName: 'decodeHeronPostprocessedDetections',
  });
}

export function shouldReuseLayoutEngine(state, opts = {}) {
  if (!state || !state.session) return false;
  if (opts?.forceReload) return false;
  const wantBase = String(opts?.modelBaseUrl || HERON_MODEL_BASE_URL);
  const haveBase = String(state.modelBaseUrl || HERON_MODEL_BASE_URL);
  if (wantBase !== haveBase) return false;
  const wantBackend = opts?.backend;
  if (wantBackend && wantBackend !== 'auto' && state.backend !== wantBackend) return false;
  return true;
}

function matchesCachedLayoutModelUrl(rawUrl, opts = null) {
  const url = typeof rawUrl === 'string' ? rawUrl : '';
  if (!url) return false;
  const pathOnly = url.split(/[?#]/, 1)[0];
  if (!/(?:^|\/)model\.onnx$/i.test(pathOnly)) return false;

  const optBase = typeof opts === 'string'
    ? opts
    : (typeof opts?.modelBaseUrl === 'string' ? opts.modelBaseUrl : '');
  const optRev = typeof opts?.revision === 'string' ? opts.revision.trim() : '';
  const strict = Boolean(opts && typeof opts === 'object' && opts.strict === true);

  if (optBase) {
    const cleanBase = optBase.replace(/\/+$/, '');
    return pathOnly === `${cleanBase}/model.onnx`;
  }
  if (optRev) {
    return pathOnly.toLowerCase().includes(`/resolve/${optRev.toLowerCase()}/`);
  }

  const pinnedUrl = `${HERON_MODEL_BASE_URL}/model.onnx`;
  if (pathOnly === pinnedUrl) return true;

  const lower = pathOnly.toLowerCase();
  const pinnedRevSegment = `/resolve/${HERON_MODEL_REVISION.toLowerCase()}/`;
  if (lower.includes(pinnedRevSegment)) return true;

  if (strict) return false;

  if (lower.includes('/resolve/') || lower.includes('docling-layout-heron-onnx')) {
    return false;
  }
  return true;
}

export async function hasCachedLayoutModels(cacheStorage = null, cacheName = HERON_MODEL_CACHE_NAME, opts = null) {
  try {
    const cache = await resolveNamedCache(cacheStorage, cacheName);
    if (!cache || typeof cache.keys !== 'function') return false;
    const keys = await cache.keys();
    if (!keys || typeof keys[Symbol.iterator] !== 'function') return false;
    let scanned = 0;
    for (const entry of keys) {
      if (scanned >= MAX_CACHE_KEYS) break;
      scanned++;
      const url = typeof entry === 'string' ? entry : String(entry?.url || '');
      if (matchesCachedLayoutModelUrl(url, opts)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export function createCachedLayoutFetch({
  fetchImpl = globalThis.fetch,
  openCache = null,
  cacheStorage = null,
  cacheName = HERON_MODEL_CACHE_NAME,
  onCacheHit = null,
  onCacheMiss = null,
  onProgress = null,
  onCacheError = null,
  expectedSha256 = null,
  subtle = undefined,
} = {}) {
  return createCachedModelFetch({
    fetchImpl,
    openCache,
    cacheStorage,
    cacheName,
    onCacheHit,
    onCacheMiss,
    onProgress,
    onCacheError,
    expectedSha256,
    subtle,
  });
}

function getCanvasPixels(canvas) {
  if (!canvas || typeof canvas !== 'object') return null;
  if (canvas.data && (Array.isArray(canvas.data) || ArrayBuffer.isView(canvas.data)) && Number.isInteger(canvas.width) && Number.isInteger(canvas.height) && canvas.width > 0 && canvas.height > 0) {
    return { data: canvas.data, width: canvas.width, height: canvas.height };
  }
  if (typeof canvas.getContext === 'function') {
    const w = Math.floor(Number(canvas.width) || 0);
    const h = Math.floor(Number(canvas.height) || 0);
    if (w > 0 && h > 0) {
      const ctx = canvas.getContext('2d', { willReadFrequently: true }) || canvas.getContext('2d');
      if (ctx && typeof ctx.getImageData === 'function') {
        const img = ctx.getImageData(0, 0, w, h);
        return { data: img.data, width: w, height: h };
      }
    }
  }
  return null;
}

function sanitizeDetectedRegions(rawRegions, pageW, pageH, scoreThreshold) {
  const out = [];
  const cap = Math.min(rawRegions.length, MAX_HERON_QUERIES);
  for (let i = 0; i < cap; i++) {
    const r = rawRegions[i];
    if (!r || typeof r !== 'object') continue;
    const label = normalizeHeronLabel(String(r.label || '')) || (typeof r.label === 'string' && r.label.trim() ? r.label.trim() : null);
    if (!label) continue;
    const score = r.score === undefined ? 1 : Number(r.score);
    if (!Number.isFinite(score) || score < scoreThreshold || score > 1) continue;
    const rx = Number(r.x);
    const ry = Number(r.y);
    const rw = Number(r.w);
    const rh = Number(r.h);
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) continue;
    if (rw <= 0 || rh <= 0) continue;
    const x0 = Math.max(0, Math.min(pageW, rx));
    const y0 = Math.max(0, Math.min(pageH, ry));
    const x1 = Math.max(0, Math.min(pageW, rx + rw));
    const y1 = Math.max(0, Math.min(pageH, ry + rh));
    const w = x1 - x0;
    const h = y1 - y0;
    if (!(w > 1e-4 && h > 1e-4)) continue;
    out.push({ id: out.length, label, score, x: x0, y: y0, w, h });
  }
  out.sort((a, b) => (b.score - a.score) || (a.y - b.y) || (a.x - b.x) || compareCodeUnits(a.label, b.label));
  for (let i = 0; i < out.length; i++) out[i].id = i;
  return out;
}

function normalizeOrtType(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.toLowerCase().trim();
  if (!s) return null;
  if (s === 'uint8' || s === 'tensor(uint8)') return 'uint8';
  if (s === 'float32' || s === 'float' || s === 'tensor(float)' || s === 'tensor(float32)') return 'float32';
  return s;
}

export function detectSessionInputSpec(session) {
  const inputNames = Array.isArray(session?.inputNames) ? session.inputNames : [];
  const inputName = inputNames.includes('pixel_values')
    ? 'pixel_values'
    : (inputNames.includes('images') ? 'images' : (inputNames[0] || 'pixel_values'));
  const inputIdx = inputNames.indexOf(inputName);
  let rawType = null;
  const meta = session?.inputMetadata;
  if (Array.isArray(meta)) {
    const entry = meta.find((m) => m && m.name === inputName) || (inputIdx >= 0 ? meta[inputIdx] : meta[0]);
    const t = typeof entry?.type === 'string'
      ? entry.type
      : (typeof entry?.dataType === 'string' ? entry.dataType : null);
    if (t) rawType = t;
  } else if (meta && typeof meta === 'object') {
    const entry = meta[inputName];
    const t = typeof entry?.type === 'string'
      ? entry.type
      : (typeof entry?.dataType === 'string' ? entry.dataType : null);
    if (t) rawType = t;
  }
  return { inputName, inputType: normalizeOrtType(rawType), inputNames };
}

export function isInputDtypeError(err) {
  const msg = String(err?.message || err || '');
  return /unexpected input data type|input data type|expected.*(?:uint8|float32|float)|invalid.*data\s*type|tensor.*(?:uint8|float32)/i.test(msg);
}

export function selectHeronOutputs(outputs, session) {
  if (!outputs || typeof outputs !== 'object') {
    return { kind: 'none' };
  }
  if (outputs.labels != null && outputs.boxes != null && outputs.scores != null) {
    return {
      kind: 'postprocessed',
      labels: outputs.labels,
      boxes: outputs.boxes,
      scores: outputs.scores,
    };
  }
  if (outputs.logits != null && (outputs.pred_boxes != null || outputs.predBoxes != null)) {
    return {
      kind: 'raw',
      logits: outputs.logits,
      predBoxes: outputs.pred_boxes ?? outputs.predBoxes,
    };
  }
  const names = Array.isArray(session?.outputNames) && session.outputNames.length
    ? session.outputNames
    : Object.keys(outputs);
  let logits = outputs.logits || null;
  let predBoxes = outputs.pred_boxes || outputs.predBoxes || null;
  let boxes = outputs.boxes || null;
  let labels = outputs.labels || null;
  let scores = outputs.scores || null;

  const nameCap = Math.min(names.length, MAX_HERON_OUTPUTS);
  for (let idx = 0; idx < nameCap; idx++) {
    const name = names[idx];
    const t = outputs[name];
    if (!t || !Array.isArray(t.dims)) continue;
    const dims = t.dims;
    const rank = dims.length;
    const lastDim = dims[rank - 1];
    const lowName = String(name).toLowerCase();
    if (rank >= 2 && lastDim === 4) {
      if (!boxes && lowName.includes('box')) boxes = t;
      if (!predBoxes) predBoxes = t;
    } else if (rank >= 3 && lastDim >= 1 && lastDim <= MAX_HERON_CLASSES && lastDim !== 4) {
      if (!logits) logits = t;
    } else if (rank <= 2) {
      const tType = typeof t.type === 'string' ? t.type.toLowerCase() : '';
      const isIntTensor = tType.includes('int') || Boolean(
        t.data && (
          t.data instanceof BigInt64Array ||
          t.data instanceof BigUint64Array ||
          t.data instanceof Int32Array ||
          t.data instanceof Uint32Array
        )
      );
      if (!labels && (lowName.includes('label') || lowName.includes('class') || isIntTensor)) {
        labels = t;
      } else if (!scores && (lowName.includes('score') || lowName.includes('conf') || lowName.includes('prob') || tType.includes('float') || Boolean(t.data && t.data instanceof Float32Array))) {
        scores = t;
      }
    }
  }
  const postBoxes = boxes || predBoxes;
  if (labels && postBoxes && scores) {
    return { kind: 'postprocessed', labels, boxes: postBoxes, scores };
  }
  if (logits && predBoxes) {
    return { kind: 'raw', logits, predBoxes };
  }
  return { kind: 'none' };
}

export function canReuseCachedLayoutEngine(state, { modelBaseUrl, backend, forceReload } = {}) {
  if (shouldReuseLayoutEngine(state, { modelBaseUrl, backend, forceReload })) {
    return true;
  }
  if (
    !forceReload &&
    backend === 'webgpu' &&
    state &&
    state.session &&
    state.backend === 'wasm' &&
    state.webgpuFallback === true &&
    String(state.modelBaseUrl || HERON_MODEL_BASE_URL) === String(modelBaseUrl || HERON_MODEL_BASE_URL)
  ) {
    return true;
  }
  return false;
}

export async function runHeronSession(engine, rgba, imgW, imgH, pageW, pageH, opts = {}) {
  invariant(Boolean(engine && engine.session && engine.ort), 'runHeronSession requires initialized engine');
  invariant(
    Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0,
    `runHeronSession invalid page dimensions: ${pageW}x${pageH}`
  );
  invariant(
    Number.isInteger(imgW) && imgW >= 1 && Number.isInteger(imgH) && imgH >= 1,
    `runHeronSession invalid image dimensions: ${imgW}x${imgH}`
  );
  invariant(Boolean(rgba && typeof rgba.length === 'number') && rgba.length >= imgW * imgH * 4, 'runHeronSession invalid RGBA buffer');

  const signal = opts.signal || null;
  const scoreThreshold = Number.isFinite(opts.scoreThreshold) ? opts.scoreThreshold : 0.35;
  const iouThreshold = Number.isFinite(opts.iouThreshold) ? opts.iouThreshold : 0.55;
  const crossClassIouThreshold = opts.crossClassIouThreshold === false || opts.crossClassIouThreshold === null
    ? opts.crossClassIouThreshold
    : (Number.isFinite(opts.crossClassIouThreshold) ? opts.crossClassIouThreshold : undefined);
  const classAware = Boolean(opts.classAware);
  const maxDetections = opts.maxDetections;
  const onWebgpuFallback = typeof opts.onWebgpuFallback === 'function' ? opts.onWebgpuFallback : null;

  const origTargetW = Math.max(1, Math.round(imgW));
  const origTargetH = Math.max(1, Math.round(imgH));
  let activeEngine = engine;

  const runWithEngine = async (eng) => {
    const spec = detectSessionInputSpec(eng.session);
    const wantsUint8 = spec.inputType === 'uint8' || (
      spec.inputType === null && (
        eng.preproc?.do_rescale === false ||
        (spec.inputName === 'images' && spec.inputNames.includes('orig_target_sizes') && eng.preproc?.do_rescale !== true)
      )
    );
    const primaryDtype = wantsUint8 ? 'uint8' : 'float32';
    const altDtype = wantsUint8 ? 'float32' : 'uint8';
    const hasOrigTargetSizes = spec.inputNames.includes('orig_target_sizes') && typeof BigInt64Array === 'function';

    const runOnce = async (dtype) => {
      const prepOpts = {
        size: eng.preproc?.size,
        dtype,
        doRescale: dtype === 'uint8' ? false : (eng.preproc?.do_rescale !== false),
        rescaleFactor: eng.preproc?.rescale_factor,
        doNormalize: dtype === 'uint8' ? false : Boolean(eng.preproc?.do_normalize),
        mean: eng.preproc?.image_mean,
        std: eng.preproc?.image_std,
      };
      const prep = preprocessForLayout(rgba, imgW, imgH, prepOpts);
      const feeds = {
        [spec.inputName]: new eng.ort.Tensor(dtype, prep.tensor, prep.dims),
      };
      if (hasOrigTargetSizes) {
        feeds.orig_target_sizes = new eng.ort.Tensor(
          'int64',
          BigInt64Array.from([BigInt(origTargetW), BigInt(origTargetH)]),
          [1, 2]
        );
      }
      let inSessionRun = false;
      try {
        inSessionRun = true;
        const out = await eng.session.run(feeds);
        inSessionRun = false;
        return { out, prep, hasOrigTargetSizes };
      } catch (err) {
        if (inSessionRun) throw { __heronRunErr: true, err };
        throw err;
      }
    };

    try {
      return await runOnce(primaryDtype);
    } catch (wrapped) {
      if (signal?.aborted) throw makeAbortError();
      const err = wrapped?.__heronRunErr ? wrapped.err : wrapped;
      if (wrapped?.__heronRunErr && isInputDtypeError(err)) {
        return await runOnce(altDtype);
      }
      throw wrapped;
    }
  };

  let runRes = null;
  try {
    try {
      runRes = await runWithEngine(activeEngine);
      if (activeEngine.modelBytes) activeEngine.modelBytes = null;
    } catch (wrapped) {
      if (signal?.aborted) throw makeAbortError();
      const err = wrapped?.__heronRunErr ? wrapped.err : wrapped;
      if (activeEngine.backend === 'webgpu' && wrapped?.__heronRunErr && onWebgpuFallback) {
        activeEngine = await onWebgpuFallback(activeEngine);
        if (signal?.aborted) throw makeAbortError();
        try {
          runRes = await runWithEngine(activeEngine);
        } catch (retryWrapped) {
          throw retryWrapped?.__heronRunErr ? retryWrapped.err : retryWrapped;
        }
      } else {
        throw err;
      }
    }
    if (signal?.aborted) throw makeAbortError();

    const outputs = runRes.out;
    const selected = selectHeronOutputs(outputs, activeEngine.session);
    let regions = [];
    if (selected.kind === 'postprocessed') {
      const srcW = runRes.hasOrigTargetSizes ? origTargetW : runRes.prep.targetW;
      const srcH = runRes.hasOrigTargetSizes ? origTargetH : runRes.prep.targetH;
      regions = decodeHeronPostprocessedDetections(
        selected.labels,
        selected.boxes,
        selected.scores,
        pageW,
        pageH,
        {
          id2label: activeEngine.config?.id2label,
          srcW,
          srcH,
          scoreThreshold,
          iouThreshold,
          crossClassIouThreshold,
          classAware,
          maxDetections,
        }
      );
    } else if (selected.kind === 'raw') {
      regions = decodeHeronDetections(selected.logits, selected.predBoxes, pageW, pageH, {
        id2label: activeEngine.config?.id2label,
        scoreThreshold,
        iouThreshold,
        crossClassIouThreshold,
        classAware,
        maxDetections,
      });
    }
    return { regions, backend: activeEngine.backend || 'wasm' };
  } finally {
    const outputs = runRes?.out;
    if (outputs && typeof outputs === 'object') {
      const keys = Object.keys(outputs);
      const kCap = Math.min(keys.length, MAX_HERON_OUTPUTS);
      for (let i = 0; i < kCap; i++) {
        try { outputs[keys[i]]?.dispose?.(); } catch {}
      }
    }
  }
}

function parseJsonBytes(bytes) {
  if (!bytes || bytes.byteLength === 0) return null;
  try {
    return JSON.parse(TEXT_DECODER.decode(bytes));
  } catch {
    return null;
  }
}

export function createHeronEngineController({
  importOrt = () => import(ORT_CDN_URL),
  wasmPaths = ORT_WASM_PATHS,
  cacheName = HERON_MODEL_CACHE_NAME,
  onReady = null,
  expectedSha256: defaultExpectedSha256 = undefined,
} = {}) {
  invariant(typeof importOrt === 'function', 'createHeronEngineController requires importOrt function');
  invariant(typeof cacheName === 'string' && cacheName.length > 0, 'createHeronEngineController requires cacheName');

  let engPromise = null;
  let engState = null;
  let activeStatus = null;

  async function getEngine(opts = {}) {
    const modelBaseUrl = String(opts.modelBaseUrl || HERON_MODEL_BASE_URL).replace(/\/+$/, '');
    const backend = opts.backend || 'auto';
    const forceReload = Boolean(opts.forceReload);
    const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
    const onCacheError = typeof opts.onCacheError === 'function' ? opts.onCacheError : null;
    const signal = opts.signal || null;
    const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : null;
    const aborted = () => Boolean(signal?.aborted || (isCancelled && isCancelled()));
    const expectedSha256 = opts.expectedSha256 !== undefined
      ? opts.expectedSha256
      : (defaultExpectedSha256 !== undefined
        ? defaultExpectedSha256
        : (modelBaseUrl === HERON_MODEL_BASE_URL ? HERON_MODEL_SHA256 : null));
    if (onStatus) activeStatus = onStatus;

    if (canReuseCachedLayoutEngine(engState, { modelBaseUrl, backend, forceReload })) {
      return engState;
    }
    if (!engPromise || forceReload || Boolean(engState)) {
      const prevPromise = engPromise;
      engState = null;
      const notify = (msg) => {
        const cb = activeStatus || onStatus;
        if (cb) cb(msg);
      };
      const nextPromise = (async () => {
        if (prevPromise) {
          try {
            const prev = await prevPromise.catch(() => null);
            if (prev) prev.modelBytes = null;
            if (typeof prev?.session?.release === 'function') await prev.session.release();
          } catch {}
        }
        if (aborted()) throw makeAbortError();
        const cacheHandle = opts.openCache ?? opts.cacheStorage ?? null;
        const cached = await hasCachedLayoutModels(cacheHandle, cacheName, { modelBaseUrl });
        notify(cached ? 'Layout: loading cached Docling Heron…' : 'Layout: downloading Docling Heron (~171 MB, cached)…');

        const ortMod = await importOrt();
        const ort = ortMod?.default && ortMod.default.InferenceSession ? ortMod.default : ortMod;
        invariant(Boolean(ort?.InferenceSession?.create), 'Failed to load ONNX Runtime InferenceSession');
        if (aborted()) throw makeAbortError();

        if (ort?.env) {
          ort.env.logLevel = 'error';
        }
        if (ort?.env?.wasm) {
          ort.env.wasm.numThreads = 1;
          ort.env.wasm.wasmPaths = wasmPaths;
          ort.env.wasm.proxy = false;
        }

        const cachedFetch = createCachedLayoutFetch({
          fetchImpl: opts.fetchImpl || globalThis.fetch,
          openCache: opts.openCache || null,
          cacheStorage: opts.cacheStorage || null,
          cacheName,
          onCacheError,
          expectedSha256,
          subtle: opts.subtle,
          onCacheMiss: (url) => {
            if (/model\.onnx(?:$|\?)/i.test(url)) {
              notify('Layout: downloading Docling Heron (~171 MB, cached)…');
            }
          },
          onProgress: onProgress
            ? (info) => {
              if (/model\.onnx(?:$|\?)/i.test(String(info?.url || ''))) onProgress(info);
            }
            : null,
        });

        const fetchInit = signal ? { signal } : undefined;
        const fetchSidecar = async (fileName) => {
          try {
            let sidecarRes = await cachedFetch.fetchBytes(`${modelBaseUrl}/${fileName}`, fetchInit);
            const parsed = sidecarRes && sidecarRes.ok && sidecarRes.bytes ? parseJsonBytes(sidecarRes.bytes) : null;
            sidecarRes = null;
            return parsed;
          } catch (err) {
            if (err?.code === 'INTEGRITY_MISMATCH' || err?.name === 'AbortError' || err?.isInvariant) {
              throw err;
            }
            return null;
          }
        };
        const [config, preproc] = await Promise.all([
          fetchSidecar('config.json'),
          fetchSidecar('preprocessor_config.json'),
        ]);
        if (aborted()) throw makeAbortError();

        let modelResult = await cachedFetch.fetchBytes(`${modelBaseUrl}/model.onnx`, fetchInit);
        if (aborted()) {
          modelResult = null;
          throw makeAbortError();
        }
        if (!modelResult || !modelResult.ok || !modelResult.bytes) {
          const status = modelResult?.status || 'network error';
          modelResult = null;
          throw new Error(`Failed to fetch Heron ONNX model (${status})`);
        }
        let modelBytes = modelResult.bytes;
        modelResult = null;

        let session = null;
        let resolvedBackend = 'wasm';
        let webgpuFallback = false;
        if (backend === 'webgpu') {
          try {
            session = await ort.InferenceSession.create(modelBytes, {
              executionProviders: ['webgpu', 'wasm'],
              logSeverityLevel: 3,
            });
            resolvedBackend = 'webgpu';
          } catch {
            if (aborted()) {
              modelBytes = null;
              throw makeAbortError();
            }
            session = await ort.InferenceSession.create(modelBytes, {
              executionProviders: ['wasm'],
              logSeverityLevel: 3,
            });
            resolvedBackend = 'wasm';
            webgpuFallback = true;
          }
        } else {
          session = await ort.InferenceSession.create(modelBytes, {
            executionProviders: ['wasm'],
            logSeverityLevel: 3,
          });
          resolvedBackend = 'wasm';
        }

        const retainedModelBytes = resolvedBackend === 'webgpu' ? modelBytes : null;
        modelBytes = null;

        if (aborted()) {
          try { await session?.release?.(); } catch {}
          throw makeAbortError();
        }

        const state = {
          ort,
          session,
          config,
          preproc,
          modelBaseUrl,
          backend: resolvedBackend,
          webgpuFallback,
          modelBytes: retainedModelBytes,
        };
        engState = state;
        if (typeof onReady === 'function') {
          try { onReady(resolvedBackend, state); } catch {}
        }
        return state;
      })().catch((err) => {
        if (engPromise === nextPromise) {
          engPromise = null;
          engState = null;
        }
        throw err;
      }).finally(() => {
        if (engPromise === nextPromise) activeStatus = null;
      });
      engPromise = nextPromise;
    }
    return engPromise;
  }

  async function fallbackToWasm(brokenEngine, opts = {}) {
    const signal = opts.signal || null;
    const isCancelled = typeof opts.isCancelled === 'function' ? opts.isCancelled : null;
    const aborted = () => Boolean(signal?.aborted || (isCancelled && isCancelled()));
    const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
    if (engState === brokenEngine) {
      engState = null;
      engPromise = null;
    }
    try {
      if (typeof brokenEngine?.session?.release === 'function') {
        await brokenEngine.session.release();
      }
    } catch {}
    if (aborted()) throw makeAbortError();
    if (onStatus) onStatus('Layout: switching Docling Heron to WASM…');

    const bytes = brokenEngine?.modelBytes;
    if (bytes && bytes.byteLength > 0 && brokenEngine?.ort?.InferenceSession) {
      let wasmSession = null;
      try {
        wasmSession = await brokenEngine.ort.InferenceSession.create(bytes, {
          executionProviders: ['wasm'],
          logSeverityLevel: 3,
        });
      } finally {
        brokenEngine.modelBytes = null;
      }
      if (aborted()) {
        try { await wasmSession?.release?.(); } catch {}
        throw makeAbortError();
      }
      const nextState = {
        ort: brokenEngine.ort,
        session: wasmSession,
        config: brokenEngine.config,
        preproc: brokenEngine.preproc,
        modelBaseUrl: brokenEngine.modelBaseUrl,
        backend: 'wasm',
        webgpuFallback: true,
        modelBytes: null,
      };
      engState = nextState;
      engPromise = Promise.resolve(nextState);
      if (typeof onReady === 'function') {
        try { onReady('wasm', nextState); } catch {}
      }
      return nextState;
    }

    const reloaded = await getEngine({ ...opts, backend: 'wasm', forceReload: true });
    reloaded.webgpuFallback = true;
    return reloaded;
  }

  return {
    getEngine,
    fallbackToWasm,
    getState: () => engState,
    hasEngine: () => Boolean(engPromise || engState),
  };
}

const defaultLayoutEngineController = createHeronEngineController();

function getLayoutEngine(opts = {}) {
  return defaultLayoutEngineController.getEngine(opts);
}

function fallbackLayoutEngineToWasm(brokenEngine, opts = {}) {
  return defaultLayoutEngineController.fallbackToWasm(brokenEngine, opts);
}

function prepareTransferableRgba(rgba, imgW, imgH, { copyBuffer = false } = {}) {
  invariant(Boolean(rgba && typeof rgba.length === 'number'), 'Layout worker requires RGBA pixel buffer');
  invariant(
    Number.isInteger(imgW) && imgW >= 1 && Number.isInteger(imgH) && imgH >= 1,
    `Layout worker invalid image dimensions: ${imgW}x${imgH}`
  );
  const minBytes = imgW * imgH * 4;
  invariant(rgba.length >= minBytes, `Layout worker RGBA buffer too short: ${rgba.length} < ${minBytes}`);

  const isByteView = rgba instanceof Uint8ClampedArray || rgba instanceof Uint8Array;
  const isRegularArrayBuffer = isByteView && rgba.buffer instanceof ArrayBuffer;
  const isFullUnsharedSlice = isRegularArrayBuffer &&
    rgba.byteOffset === 0 &&
    rgba.byteLength === rgba.buffer.byteLength;

  if (!copyBuffer && isFullUnsharedSlice) {
    return { buffer: rgba.buffer, copied: false };
  }

  let copy;
  if (isByteView) {
    copy = new Uint8ClampedArray(rgba.byteLength);
    copy.set(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength));
  } else {
    copy = new Uint8ClampedArray(rgba.length);
    for (let i = 0; i < rgba.length; i++) copy[i] = rgba[i];
  }
  return { buffer: copy.buffer, copied: true };
}

function serializeLayoutWorkerOpts(opts) {
  if (!opts || typeof opts !== 'object') return {};
  const out = {};
  if (typeof opts.modelBaseUrl === 'string' && opts.modelBaseUrl) out.modelBaseUrl = opts.modelBaseUrl;
  if (typeof opts.backend === 'string' && opts.backend) out.backend = opts.backend;
  if (opts.forceReload === true) out.forceReload = true;
  if (Number.isFinite(opts.scoreThreshold)) out.scoreThreshold = opts.scoreThreshold;
  if (Number.isFinite(opts.iouThreshold)) out.iouThreshold = opts.iouThreshold;
  if (opts.crossClassIouThreshold === false || opts.crossClassIouThreshold === null || Number.isFinite(opts.crossClassIouThreshold)) {
    out.crossClassIouThreshold = opts.crossClassIouThreshold;
  }
  if (opts.classAware !== undefined) out.classAware = Boolean(opts.classAware);
  if (Number.isInteger(opts.maxDetections) && opts.maxDetections > 0) out.maxDetections = opts.maxDetections;
  if (opts.expectedSha256 && typeof opts.expectedSha256 === 'object' && !Array.isArray(opts.expectedSha256)) {
    const cleanMap = {};
    const keys = Object.keys(opts.expectedSha256);
    const cap = Math.min(keys.length, 32);
    for (let i = 0; i < cap; i++) {
      const k = keys[i];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      const v = opts.expectedSha256[k];
      if (typeof v === 'string' && v.trim()) cleanMap[k] = v.trim().toLowerCase();
    }
    if (Object.keys(cleanMap).length > 0) out.expectedSha256 = cleanMap;
  }
  return out;
}

function parseLayoutDetectArgs(arg0, arg1, arg2, arg3, arg4, arg5) {
  if (ArrayBuffer.isView(arg0) || Array.isArray(arg0)) {
    return {
      sourceCanvas: null,
      pixels: { data: arg0, width: arg1, height: arg2 },
      pageW: arg3,
      pageH: arg4,
      options: arg5 && typeof arg5 === 'object' ? arg5 : {},
    };
  }
  if (arg0 && typeof arg0 === 'object' && typeof arg1 === 'number' && typeof arg2 === 'number') {
    const isDomCanvas = typeof arg0.getContext === 'function';
    return {
      sourceCanvas: isDomCanvas ? arg0 : null,
      pixels: getCanvasPixels(arg0),
      pageW: arg1,
      pageH: arg2,
      options: arg3 && typeof arg3 === 'object' ? arg3 : {},
    };
  }
  if (arg0 && typeof arg0 === 'object') {
    const rawCanvas = arg0.canvas || null;
    const srcCanvas = rawCanvas && typeof rawCanvas.getContext === 'function' ? rawCanvas : null;
    const rawData = arg0.rgba ?? arg0.data ?? null;
    const w = arg0.imgW ?? arg0.width;
    const h = arg0.imgH ?? arg0.height;
    const pixels = rawData
      ? { data: rawData, width: w, height: h }
      : (rawCanvas ? getCanvasPixels(rawCanvas) : null);
    const mergedOpts = arg0.opts && typeof arg0.opts === 'object'
      ? { ...arg0, ...arg0.opts }
      : arg0;
    return {
      sourceCanvas: srcCanvas,
      pixels,
      pageW: arg0.pageW,
      pageH: arg0.pageH,
      options: mergedOpts,
    };
  }
  return {
    sourceCanvas: null,
    pixels: null,
    pageW: arg1,
    pageH: arg2,
    options: arg3 && typeof arg3 === 'object' ? arg3 : {},
  };
}

export function createLayoutWorkerClient({
  WorkerCtor = null,
  workerUrl = null,
  maxPending = 256,
  fallbackDetect = null,
} = {}) {
  const managed = createManagedWorkerClient({
    label: 'Layout worker',
    defaultWorkerRelUrl: './workers/layout.worker.js',
    taskKind: 'detect',
    metaField: 'backend',
    resultField: 'regions',
    handleProgress: true,
    WorkerCtor,
    workerUrl,
    maxPending,
    maxPendingCap: MAX_LAYOUT_WORKER_PENDING,
  });

  function detect(arg0, arg1, arg2, arg3, arg4, arg5) {
    const parsed = parseLayoutDetectArgs(arg0, arg1, arg2, arg3, arg4, arg5);
    const { sourceCanvas, pixels, pageW, pageH, options } = parsed;
    invariant(
      Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0,
      `Layout worker detect invalid page dimensions: ${pageW}x${pageH}`
    );

    const signal = options.signal || null;
    if (signal?.aborted) return Promise.reject(makeAbortError());

    const onStatus = typeof options.onStatus === 'function' ? options.onStatus : null;
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
    const effFallback = typeof options.fallbackDetect === 'function' ? options.fallbackDetect : fallbackDetect;

    invariant(Boolean(pixels), 'Layout worker detect requires a canvas or RGBA image buffer');

    const fallbackArgs = {
      canvas: sourceCanvas,
      rgba: pixels.data,
      imgW: pixels.width,
      imgH: pixels.height,
      pageW,
      pageH,
      opts: options,
      signal,
      onStatus,
      onProgress,
    };
    const wireOpts = serializeLayoutWorkerOpts(options);

    return managed.dispatchTask({
      pixels,
      copyBuffer: Boolean(options.copyBuffer),
      signal,
      onStatus,
      onProgress,
      useWorker: options.useWorker,
      disabledFallbackMsg: 'Layout worker disabled and no fallback detector provided',
      fallback: effFallback,
      fallbackArgs,
      buildMessage: (id, transferBuf) => ({
        type: 'detect',
        id,
        rgbaBuffer: transferBuf,
        imgW: pixels.width,
        imgH: pixels.height,
        pageW,
        pageH,
        opts: wireOpts,
      }),
    });
  }

  return {
    detect,
    ping: managed.ping,
    terminate: managed.terminate,
    isReady: managed.isReady,
    pendingCount: managed.pendingCount,
    lastBackend: managed.lastMeta,
  };
}

async function detectLayoutRegionsInThread(canvas, pageW, pageH, options) {
  const signal = options.signal;
  if (signal?.aborted) throw makeAbortError();
  const pixels = getCanvasPixels(canvas);
  invariant(Boolean(pixels), 'detectLayoutRegions requires a canvas or RGBA image buffer');
  const activeEngine = await getLayoutEngine(options);
  if (signal?.aborted) throw makeAbortError();
  const res = await runHeronSession(activeEngine, pixels.data, pixels.width, pixels.height, pageW, pageH, {
    signal,
    scoreThreshold: options.scoreThreshold,
    iouThreshold: options.iouThreshold,
    crossClassIouThreshold: options.crossClassIouThreshold,
    classAware: options.classAware,
    maxDetections: options.maxDetections,
    onWebgpuFallback: (broken) => fallbackLayoutEngineToWasm(broken, options),
  });
  return res.regions;
}

function runInThreadFallbackFromArgs(args) {
  const hasDomCanvas = Boolean(args.canvas && typeof args.canvas.getContext === 'function');
  const target = hasDomCanvas ? args.canvas : { data: args.rgba, width: args.imgW, height: args.imgH };
  return detectLayoutRegionsInThread(target, args.pageW, args.pageH, args.opts || {});
}

const layoutWorkerRegistry = createWorkerClientRegistry({
  label: 'Layout worker',
  createClient: ({ WorkerCtor = null, workerUrl = null }) => createLayoutWorkerClient({
    WorkerCtor,
    workerUrl,
    fallbackDetect: runInThreadFallbackFromArgs,
  }),
});

export function isLayoutWorkerReady() {
  return layoutWorkerRegistry.isReady();
}

export function terminateLayoutWorker(reason = 'Layout worker terminated') {
  layoutWorkerRegistry.terminate(reason);
}

export function pingLayoutWorker(opts = {}) {
  return layoutWorkerRegistry.ping(opts);
}

export function detectLayoutRegions(canvas, pageW, pageH, opts = {}) {
  invariant(
    Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0,
    `detectLayoutRegions invalid page dimensions: ${pageW}x${pageH}`
  );
  const options = opts && typeof opts === 'object' ? opts : {};
  const priority = options.priority || 'high';
  const signal = options.signal;
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : null;
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  const scoreThreshold = Number.isFinite(options.scoreThreshold) ? options.scoreThreshold : 0.35;
  const iouThreshold = Number.isFinite(options.iouThreshold) ? options.iouThreshold : 0.55;
  const crossClassIouThreshold = options.crossClassIouThreshold === false || options.crossClassIouThreshold === null
    ? options.crossClassIouThreshold
    : (Number.isFinite(options.crossClassIouThreshold) ? options.crossClassIouThreshold : undefined);
  const classAware = Boolean(options.classAware);
  const maxDetections = options.maxDetections;

  return defaultLayoutQueue.enqueue(async () => {
    if (signal?.aborted) throw makeAbortError();

    if (typeof options.detector === 'function') {
      const pixels = getCanvasPixels(canvas);
      const prep = pixels && options.skipPreprocess !== true
        ? preprocessForLayout(pixels.data, pixels.width, pixels.height, options.preprocessOpts || {})
        : null;
      const raw = await options.detector({
        canvas,
        rgba: pixels?.data || null,
        imgW: pixels?.width || 0,
        imgH: pixels?.height || 0,
        pageW,
        pageH,
        tensor: prep?.tensor || null,
        dims: prep?.dims || null,
        signal,
        onStatus,
        onProgress,
      });
      if (signal?.aborted) throw makeAbortError();
      if (Array.isArray(raw)) {
        return sanitizeDetectedRegions(raw, pageW, pageH, scoreThreshold);
      }
      if (raw && typeof raw === 'object') {
        if (raw.labels != null && raw.boxes != null && raw.scores != null) {
          return decodeHeronPostprocessedDetections(raw.labels, raw.boxes, raw.scores, pageW, pageH, {
            classLabels: raw.classLabels,
            id2label: raw.id2label,
            srcW: raw.srcW,
            srcH: raw.srcH,
            origTargetSizes: raw.origTargetSizes ?? raw.orig_target_sizes,
            scoreThreshold,
            iouThreshold,
            crossClassIouThreshold,
            classAware,
            maxDetections,
          });
        }
        if (raw.logits != null && (raw.predBoxes != null || raw.pred_boxes != null)) {
          return decodeHeronDetections(raw.logits, raw.predBoxes ?? raw.pred_boxes, pageW, pageH, {
            labels: raw.labels,
            classLabels: raw.classLabels,
            id2label: raw.id2label,
            scoreThreshold,
            iouThreshold,
            crossClassIouThreshold,
            classAware,
            maxDetections,
          });
        }
      }
      return [];
    }

    if (options.workerClient && typeof options.workerClient.detect === 'function') {
      return await options.workerClient.detect(canvas, pageW, pageH, options);
    }

    const hasExplicitWorkerCtor = typeof options.WorkerCtor === 'function';
    const hasExplicitWorkerUrl = typeof options.workerUrl === 'string' || options.workerUrl instanceof URL;
    const hasCustomInThreadHooks = Boolean(options.fetchImpl || options.openCache || options.cacheStorage);
    const shouldUseWorker = options.useWorker !== false && (
      hasExplicitWorkerCtor ||
      (typeof Worker === 'function' && !hasCustomInThreadHooks)
    );

    if (shouldUseWorker) {
      const client = (hasExplicitWorkerCtor || hasExplicitWorkerUrl)
        ? layoutWorkerRegistry.getCustom(options.WorkerCtor || null, options.workerUrl || null)
        : layoutWorkerRegistry.getDefault();
      return await client.detect(canvas, pageW, pageH, options);
    }

    return await detectLayoutRegionsInThread(canvas, pageW, pageH, options);
  }, { priority, signal });
}
