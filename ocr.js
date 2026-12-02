import { langInfo } from './prompt.js';
import { preprocessForLayout } from './background.js';

const PADDLE_CDN = 'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm';
export const OCR_MODEL_CACHE_NAME = 'paddleocr-cache-v1';
export const HERON_MODEL_CACHE_NAME = 'layout-model-cache-v1';
export const HERON_MODEL_BASE_URL = 'https://huggingface.co/docling-project/docling-layout-heron-onnx/resolve/main';
export const ORT_CDN_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.webgpu.min.mjs';
const ORT_WASM_PATHS = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const MAX_OCR_QUEUE = 4096;
const MAX_HERON_QUERIES = 4096;
const MAX_HERON_CLASSES = 256;
const MAX_STREAM_CHUNKS = 1048576;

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
  if (!cond) throw new Error(msg);
}

let enginePromise = null;
let engineLang = null;
let activeStatusCb = null;
let layoutEnginePromise = null;
let layoutEngineState = null;
let activeLayoutStatusCb = null;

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
  candidates.sort((a, b) => (b.score - a.score) || (a.y - b.y) || (a.x - b.x) || a.label.localeCompare(b.label));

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

async function resolveLayoutCache(cacheOrOpen = null, cacheName = HERON_MODEL_CACHE_NAME) {
  try {
    if (typeof cacheOrOpen === 'function') {
      return (await cacheOrOpen(cacheName)) || null;
    }
    if (cacheOrOpen && typeof cacheOrOpen.open === 'function') {
      return (await cacheOrOpen.open(cacheName)) || null;
    }
    if (cacheOrOpen && typeof cacheOrOpen.match === 'function') {
      return cacheOrOpen;
    }
    if (!cacheOrOpen && typeof globalThis !== 'undefined' && globalThis.caches && typeof globalThis.caches.open === 'function') {
      return await globalThis.caches.open(cacheName);
    }
  } catch {
    return null;
  }
  return null;
}

export async function hasCachedLayoutModels(cacheStorage = null, cacheName = HERON_MODEL_CACHE_NAME) {
  try {
    const cache = await resolveLayoutCache(cacheStorage, cacheName);
    if (!cache || typeof cache.keys !== 'function') return false;
    const keys = await cache.keys();
    if (!keys || typeof keys[Symbol.iterator] !== 'function') return false;
    for (const entry of keys) {
      const url = typeof entry === 'string' ? entry : String(entry?.url || '');
      if (url && /model\.onnx(?:$|\?)/i.test(url)) return true;
    }
    return false;
  } catch {
    return false;
  }
}

async function readResponseBytesWithProgress(res, url, onProgress, signal) {
  if (typeof onProgress !== 'function' || !res.body || typeof res.body.getReader !== 'function') {
    const buf = await res.arrayBuffer();
    if (signal?.aborted) throw makeAbortError();
    if (typeof onProgress === 'function') {
      onProgress({ url, loaded: buf.byteLength, total: buf.byteLength });
    }
    return buf;
  }
  const totalHeader = Number(res.headers?.get?.('content-length'));
  const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : 0;
  const reader = res.body.getReader();
  const chunks = [];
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
        chunks.push(bytes);
        loaded += bytes.byteLength;
        onProgress({ url, loaded, total });
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.byteLength;
  }
  return merged.buffer;
}

export function createCachedLayoutFetch({
  fetchImpl = globalThis.fetch,
  openCache = null,
  cacheStorage = null,
  cacheName = HERON_MODEL_CACHE_NAME,
  onCacheHit = null,
  onCacheMiss = null,
  onProgress = null,
} = {}) {
  const cacheHandle = openCache ?? cacheStorage;
  const runFetch = (req, opts) => {
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch is not available');
    }
    if (fetchImpl === globalThis.fetch) {
      return opts === undefined ? globalThis.fetch(req) : globalThis.fetch(req, opts);
    }
    return opts === undefined ? fetchImpl(req) : fetchImpl(req, opts);
  };

  return async function cachedLayoutFetch(input, init) {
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

    const cache = await resolveLayoutCache(cacheHandle, cacheName);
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
    if (res && res.ok && res.status === 200 && res.type !== 'opaque' && (cache || typeof onProgress === 'function')) {
      const buf = await readResponseBytesWithProgress(res, url, onProgress, init?.signal);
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
      if (cache && typeof cache.put === 'function') {
        try {
          await cache.put(url, new Response(buf, { status: 200, statusText, headers }));
        } catch {
        }
      }
      return new Response(buf, { status: 200, statusText, headers });
    }
    return res;
  };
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
  out.sort((a, b) => (b.score - a.score) || (a.y - b.y) || (a.x - b.x) || a.label.localeCompare(b.label));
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

function detectSessionInputSpec(session) {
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

function isInputDtypeError(err) {
  const msg = String(err?.message || err || '');
  return /unexpected input data type|input data type|expected.*(?:uint8|float32|float)|invalid.*data\s*type|tensor.*(?:uint8|float32)/i.test(msg);
}

function selectHeronOutputs(outputs, session) {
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

  for (const name of names) {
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

function canReuseCachedLayoutEngine(state, { modelBaseUrl, backend, forceReload }) {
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

async function getLayoutEngine(opts = {}) {
  const modelBaseUrl = String(opts.modelBaseUrl || HERON_MODEL_BASE_URL).replace(/\/+$/, '');
  const backend = opts.backend || 'auto';
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const signal = opts.signal;
  if (onStatus) activeLayoutStatusCb = onStatus;

  if (canReuseCachedLayoutEngine(layoutEngineState, { modelBaseUrl, backend, forceReload: opts.forceReload })) {
    return layoutEngineState;
  }
  if (!layoutEnginePromise || opts.forceReload || Boolean(layoutEngineState)) {
    const prevPromise = layoutEnginePromise;
    layoutEngineState = null;
    const notify = (msg) => {
      const cb = activeLayoutStatusCb || onStatus;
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
      if (signal?.aborted) throw makeAbortError();
      const cacheHandle = opts.openCache ?? opts.cacheStorage ?? null;
      const cached = await hasCachedLayoutModels(cacheHandle);
      notify(cached ? 'Layout: loading cached Docling Heron…' : 'Layout: downloading Docling Heron (~171 MB, cached)…');

      const ortMod = await import(ORT_CDN_URL);
      const ort = ortMod?.default && ortMod.default.InferenceSession ? ortMod.default : ortMod;
      if (signal?.aborted) throw makeAbortError();

      if (ort?.env) {
        ort.env.logLevel = 'error';
      }
      if (ort?.env?.wasm) {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.wasmPaths = ORT_WASM_PATHS;
        ort.env.wasm.proxy = false;
      }

      const cachedFetch = createCachedLayoutFetch({
        fetchImpl: opts.fetchImpl || globalThis.fetch,
        openCache: opts.openCache || null,
        cacheStorage: opts.cacheStorage || null,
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
      const [cfgRes, preRes] = await Promise.all([
        cachedFetch(`${modelBaseUrl}/config.json`, fetchInit).catch(() => null),
        cachedFetch(`${modelBaseUrl}/preprocessor_config.json`, fetchInit).catch(() => null),
      ]);
      if (signal?.aborted) throw makeAbortError();

      const config = cfgRes && cfgRes.ok ? await cfgRes.json().catch(() => null) : null;
      const preproc = preRes && preRes.ok ? await preRes.json().catch(() => null) : null;

      const modelRes = await cachedFetch(`${modelBaseUrl}/model.onnx`, fetchInit);
      if (signal?.aborted) throw makeAbortError();
      if (!modelRes || !modelRes.ok) {
        throw new Error(`Failed to fetch Heron ONNX model (${modelRes?.status || 'network error'})`);
      }
      const modelBuf = await modelRes.arrayBuffer();
      if (signal?.aborted) throw makeAbortError();

      const modelBytes = new Uint8Array(modelBuf);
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
          if (signal?.aborted) throw makeAbortError();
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

      const state = {
        ort,
        session,
        config,
        preproc,
        modelBaseUrl,
        backend: resolvedBackend,
        webgpuFallback,
        modelBytes: resolvedBackend === 'webgpu' ? modelBytes : null,
      };
      layoutEngineState = state;
      return state;
    })().catch((err) => {
      if (layoutEnginePromise === nextPromise) {
        layoutEnginePromise = null;
        layoutEngineState = null;
      }
      throw err;
    }).finally(() => {
      if (layoutEnginePromise === nextPromise) activeLayoutStatusCb = null;
    });
    layoutEnginePromise = nextPromise;
  }
  return layoutEnginePromise;
}

async function fallbackLayoutEngineToWasm(brokenEngine, opts = {}) {
  const signal = opts.signal;
  const onStatus = typeof opts.onStatus === 'function' ? opts.onStatus : null;
  if (layoutEngineState === brokenEngine) {
    layoutEngineState = null;
    layoutEnginePromise = null;
  }
  try {
    if (typeof brokenEngine?.session?.release === 'function') {
      await brokenEngine.session.release();
    }
  } catch {}
  if (signal?.aborted) throw makeAbortError();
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
    if (signal?.aborted) {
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
    layoutEngineState = nextState;
    layoutEnginePromise = Promise.resolve(nextState);
    return nextState;
  }

  const reloaded = await getLayoutEngine({ ...opts, backend: 'wasm', forceReload: true });
  reloaded.webgpuFallback = true;
  return reloaded;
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

  return defaultOcrQueue.enqueue(async () => {
    if (signal?.aborted) throw makeAbortError();
    const pixels = getCanvasPixels(canvas);

    if (typeof options.detector === 'function') {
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

    invariant(Boolean(pixels), 'detectLayoutRegions requires a canvas or RGBA image buffer');
    let activeEngine = await getLayoutEngine(options);
    if (signal?.aborted) throw makeAbortError();

    const origTargetW = Math.max(1, Math.round(pixels.width));
    const origTargetH = Math.max(1, Math.round(pixels.height));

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
        const prep = preprocessForLayout(pixels.data, pixels.width, pixels.height, prepOpts);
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
        if (activeEngine.backend === 'webgpu' && wrapped?.__heronRunErr) {
          activeEngine = await fallbackLayoutEngineToWasm(activeEngine, options);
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
      if (selected.kind === 'postprocessed') {
        const srcW = runRes.hasOrigTargetSizes ? origTargetW : runRes.prep.targetW;
        const srcH = runRes.hasOrigTargetSizes ? origTargetH : runRes.prep.targetH;
        return decodeHeronPostprocessedDetections(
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
      }
      if (selected.kind === 'raw') {
        return decodeHeronDetections(selected.logits, selected.predBoxes, pageW, pageH, {
          id2label: activeEngine.config?.id2label,
          scoreThreshold,
          iouThreshold,
          crossClassIouThreshold,
          classAware,
          maxDetections,
        });
      }
      return [];
    } finally {
      const outputs = runRes?.out;
      if (outputs && typeof outputs === 'object') {
        for (const key of Object.keys(outputs)) {
          try { outputs[key]?.dispose?.(); } catch {}
        }
      }
    }
  }, { priority, signal });
}
