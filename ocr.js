import { langInfo } from './prompt.js';

const PADDLE_CDN = 'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm';
export const OCR_MODEL_CACHE_NAME = 'paddleocr-cache-v1';
const MAX_OCR_QUEUE = 4096;

function invariant(cond, msg) {
  if (!cond) throw new Error(msg);
}

let enginePromise = null;
let engineLang = null;
let activeStatusCb = null;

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

const defaultOcrQueue = createOcrQueue();

export function shouldReuseOcrEngine(prevLang, nextLang, ocrVersion = 'PP-OCRv6') {
  return Boolean(prevLang && nextLang && (prevLang === nextLang || ocrVersion === 'PP-OCRv6'));
}

async function resolveOcrCache(openCache = null) {
  try {
    if (typeof openCache === 'function') {
      return (await openCache(OCR_MODEL_CACHE_NAME)) || null;
    }
    if (typeof globalThis !== 'undefined' && globalThis.caches && typeof globalThis.caches.open === 'function') {
      return await globalThis.caches.open(OCR_MODEL_CACHE_NAME);
    }
  } catch {
    return null;
  }
  return null;
}

export async function hasCachedOcrModels(openCache = null) {
  try {
    const cache = await resolveOcrCache(openCache);
    if (!cache || typeof cache.keys !== 'function') return false;
    const keys = await cache.keys();
    if (!keys || typeof keys[Symbol.iterator] !== 'function') return false;
    let hasDet = false;
    let hasRec = false;
    for (const entry of keys) {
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
  onCacheHit = null,
  onCacheMiss = null,
} = {}) {
  const runFetch = (req, opts) => {
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch is not available');
    }
    if (fetchImpl === globalThis.fetch) {
      return opts === undefined ? globalThis.fetch(req) : globalThis.fetch(req, opts);
    }
    return opts === undefined ? fetchImpl(req) : fetchImpl(req, opts);
  };

  return async function cachedFetch(input, init) {
    const rawMethod = init?.method ?? (input && typeof input === 'object' && 'method' in input ? input.method : null);
    const isGet = !rawMethod || String(rawMethod).toUpperCase() === 'GET';
    if (!isGet) {
      return runFetch(input, init);
    }

    const url = typeof input === 'string'
      ? input
      : (input instanceof URL ? input.href : String(input?.url || ''));
    if (!url) {
      return runFetch(input, init);
    }

    const cache = await resolveOcrCache(openCache);
    if (cache && typeof cache.match === 'function') {
      let hit = null;
      try {
        hit = await cache.match(url);
      } catch {
        hit = null;
      }
      if (hit) {
        if (onCacheHit) onCacheHit(url);
        return hit;
      }
    }

    if (onCacheMiss) onCacheMiss(url);
    const res = await runFetch(input, init);
    if (cache && typeof cache.put === 'function' && res && res.ok && res.status === 200 && res.type !== 'opaque') {
      const buf = await res.arrayBuffer();
      const headers = new Headers();
      if (res.headers && typeof res.headers.get === 'function') {
        for (const name of ['content-type', 'content-length', 'etag', 'last-modified']) {
          const val = res.headers.get(name);
          if (val !== null) headers.set(name, val);
        }
      }
      if (!headers.has('content-length')) {
        headers.set('content-length', String(buf.byteLength));
      }
      const statusText = res.statusText || 'OK';
      try {
        await cache.put(url, new Response(buf, { status: 200, statusText, headers }));
      } catch {
      }
      return new Response(buf, { status: 200, statusText, headers });
    }
    return res;
  };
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
      const mod = await import(PADDLE_CDN);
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

function extractOcrBox(item) {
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
    const xs = [];
    const ys = [];
    for (const p of raw) {
      const x = Array.isArray(p) ? p[0] : p?.x;
      const y = Array.isArray(p) ? p[1] : p?.y;
      if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y)) {
        xs.push(x);
        ys.push(y);
      }
    }
    if (xs.length > 0 && ys.length > 0) {
      return {
        poly: raw,
        x0: Math.min(...xs),
        y0: Math.min(...ys),
        x1: Math.max(...xs),
        y1: Math.max(...ys),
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

export function ocrCanvas(canvas, sourceLang = 'fr', opts = {}, extraOpts = null) {
  const isFn = typeof opts === 'function';
  const options = !isFn && opts && typeof opts === 'object'
    ? opts
    : (extraOpts && typeof extraOpts === 'object' ? extraOpts : {});
  const onStatus = isFn ? opts : (typeof options.onStatus === 'function' ? options.onStatus : null);
  const priority = options.priority || 'high';
  const signal = options.signal;
  const rawParams = (options.predictParams && typeof options.predictParams === 'object')
    ? options.predictParams
    : (options.params && typeof options.params === 'object' ? options.params : options);
  const predictParams = sanitizeOcrPredictParams(rawParams);
  const hasPredictParams = Object.keys(predictParams).length > 0;

  return defaultOcrQueue.enqueue(async () => {
    const ocr = await getEngine(sourceLang, onStatus);
    if (signal?.aborted) throw makeAbortError();
    let result;
    try {
      [result] = hasPredictParams
        ? await ocr.predict(canvas, predictParams)
        : await ocr.predict(canvas);
    } catch {
      if (signal?.aborted) throw makeAbortError();
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      if (!blob) throw new Error('OCR canvas snapshot failed');
      [result] = hasPredictParams
        ? await ocr.predict(blob, predictParams)
        : await ocr.predict(blob);
    }
    const out = [];
    for (const i of result?.items || []) {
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
  }, { priority, signal });
}
