import { langInfo } from '../prompt.js';
import {
  PADDLEOCR_CDN_URL,
  OCR_MODEL_CACHE_NAME,
  createCachedOcrFetch,
  hasCachedOcrModels,
  shouldReuseOcrEngine,
  sanitizeOcrPredictParams,
  extractOcrBox,
} from '../ocr.js';

const WORKER_PADDLEOCR_CDN_URL = 'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm';
const MAX_CANCELLED_IDS = 2048;
const MAX_OCR_ITEMS = 65536;

function invariant(cond, msg) {
  if (!cond) {
    const err = new Error(msg);
    err.isInvariant = true;
    throw err;
  }
}

invariant(WORKER_PADDLEOCR_CDN_URL === PADDLEOCR_CDN_URL, 'OCR worker PADDLEOCR_CDN_URL mismatch');
invariant(typeof OCR_MODEL_CACHE_NAME === 'string' && OCR_MODEL_CACHE_NAME.length > 0, 'OCR worker OCR_MODEL_CACHE_NAME missing');

function makeAbortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

function isValidJobId(id) {
  return (typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id.length > 0);
}

function unwrapEventData(evOrData) {
  if (!evOrData || typeof evOrData !== 'object') return null;
  if ('data' in evOrData && (evOrData.type === undefined || evOrData.type === 'message')) {
    return evOrData.data;
  }
  return evOrData;
}

export function createOcrWorkerHandler({
  postMessage = null,
  loadEngine = null,
  importPaddleOcr = null,
  hasCachedModels = hasCachedOcrModels,
  createCachedFetch = createCachedOcrFetch,
  onCacheError = null,
  maxCancelledIds = MAX_CANCELLED_IDS,
} = {}) {
  invariant(
    Number.isInteger(maxCancelledIds) && maxCancelledIds >= 1 && maxCancelledIds <= MAX_CANCELLED_IDS,
    `OCR worker invalid maxCancelledIds: ${maxCancelledIds}`
  );
  invariant(typeof hasCachedModels === 'function', 'OCR worker requires hasCachedModels function');
  invariant(typeof createCachedFetch === 'function', 'OCR worker requires createCachedFetch function');

  const emit = typeof postMessage === 'function'
    ? postMessage
    : (payload) => {
      if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
        self.postMessage(payload);
      }
    };
  const doImportPaddleOcr = typeof importPaddleOcr === 'function'
    ? importPaddleOcr
    : () => import(WORKER_PADDLEOCR_CDN_URL);

  let enginePromise = null;
  let engineLang = null;
  let activeId = null;
  let queue = Promise.resolve();
  const cancelledIds = new Set();
  const activeJobCtrls = new Map();

  function recordCancelledId(id) {
    if (!isValidJobId(id)) return;
    cancelledIds.delete(id);
    cancelledIds.add(id);
    if (cancelledIds.size > maxCancelledIds) {
      const oldest = cancelledIds.values().next().value;
      cancelledIds.delete(oldest);
    }
    invariant(cancelledIds.size <= maxCancelledIds, 'OCR worker cancelledIds exceeded cap');
    const ctrl = activeJobCtrls.get(id);
    if (ctrl && !ctrl.signal.aborted) {
      try { ctrl.abort(); } catch {}
    }
  }

  function emitStatus(id, text) {
    if (typeof text !== 'string' || !text) return;
    if (cancelledIds.has(id)) return;
    emit({ type: 'status', id, text });
  }

  async function getWorkerOcrEngine(sourceLang, { id, signal } = {}) {
    const lang = langInfo(sourceLang === 'auto' ? 'fr' : sourceLang).ocr || 'fr';
    if (enginePromise && shouldReuseOcrEngine(engineLang, lang, 'PP-OCRv6')) {
      return enginePromise;
    }
    const prevPromise = enginePromise;
    engineLang = lang;
    const nextPromise = (async () => {
      if (prevPromise) {
        try {
          const prev = await prevPromise.catch(() => null);
          if (typeof prev?.destroy === 'function') await prev.destroy();
          else if (typeof prev?.dispose === 'function') await prev.dispose();
        } catch {}
      }
      if (signal?.aborted || cancelledIds.has(id)) throw makeAbortError();

      let ocr;
      if (typeof loadEngine === 'function') {
        ocr = await loadEngine(lang, {
          id,
          signal,
          emitStatus: (text) => emitStatus(id, text),
          postMessage: emit,
        });
      } else {
        const cached = await hasCachedModels();
        emitStatus(id, cached ? 'OCR: loading cached PP-OCRv6…' : 'OCR: downloading PP-OCRv6 (~30 MB, cached)…');

        const mod = await doImportPaddleOcr();
        if (signal?.aborted || cancelledIds.has(id)) throw makeAbortError();

        const PaddleOCR = mod?.PaddleOCR || mod?.default?.PaddleOCR || mod?.default;
        invariant(typeof PaddleOCR?.create === 'function', 'OCR worker failed to load PaddleOCR.create');

        const cachedFetch = createCachedFetch({
          onCacheError,
          onCacheMiss: (url) => {
            if (/PP-OCRv6/i.test(url)) {
              emitStatus(id, 'OCR: downloading PP-OCRv6 (~30 MB, cached)…');
            }
          },
        });

        ocr = await PaddleOCR.create({
          lang,
          ocrVersion: 'PP-OCRv6',
          ortOptions: { backend: 'auto', proxy: false, numThreads: 1 },
          fetch: cachedFetch,
        });
      }

      if (signal?.aborted || cancelledIds.has(id)) {
        try {
          if (typeof ocr?.destroy === 'function') await ocr.destroy();
          else if (typeof ocr?.dispose === 'function') await ocr.dispose();
        } catch {}
        throw makeAbortError();
      }

      emit({ type: 'ready', lang });
      return ocr;
    })().catch((err) => {
      if (enginePromise === nextPromise) {
        enginePromise = null;
        engineLang = null;
      }
      throw err;
    });
    enginePromise = nextPromise;
    return enginePromise;
  }

  async function handleOcr(msg) {
    if (!msg || typeof msg !== 'object') return;
    let id = null;
    let jobCtrl = null;
    try {
      const { id: msgId, rgbaBuffer, width, height, sourceLang, opts } = msg;
      if (!isValidJobId(msgId)) return;
      id = msgId;
      if (cancelledIds.delete(id)) return;

      jobCtrl = new AbortController();
      const signal = jobCtrl.signal;
      activeJobCtrls.set(id, jobCtrl);
      activeId = id;

      invariant(
        Number.isInteger(width) && width >= 1 && Number.isInteger(height) && height >= 1,
        `OCR worker invalid image dimensions: ${width}x${height}`
      );

      const byteLen = width * height * 4;
      const rgba = rgbaBuffer instanceof ArrayBuffer
        ? (rgbaBuffer.byteLength >= byteLen
          ? (rgbaBuffer.byteLength === byteLen
            ? new Uint8ClampedArray(rgbaBuffer)
            : new Uint8ClampedArray(rgbaBuffer, 0, byteLen))
          : null)
        : (ArrayBuffer.isView(rgbaBuffer)
          ? (rgbaBuffer.byteLength >= byteLen
            ? new Uint8ClampedArray(rgbaBuffer.buffer, rgbaBuffer.byteOffset, byteLen)
            : null)
          : null);
      invariant(Boolean(rgba) && rgba.length === byteLen, 'OCR worker received invalid or truncated RGBA buffer');

      const options = opts && typeof opts === 'object' ? opts : {};
      const rawParams = (options.predictParams && typeof options.predictParams === 'object')
        ? options.predictParams
        : (options.params && typeof options.params === 'object' ? options.params : options);
      const predictParams = sanitizeOcrPredictParams(rawParams);
      const hasPredictParams = Object.keys(predictParams).length > 0;

      const effSourceLang = typeof sourceLang === 'string' && sourceLang ? sourceLang : 'fr';
      const ocr = await getWorkerOcrEngine(effSourceLang, { id, signal });
      if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();

      invariant(
        typeof ocr?.cv?.matFromImageData === 'function' && typeof ocr?.cv?.Mat === 'function',
        'OCR worker requires OpenCV cv.matFromImageData and cv.Mat'
      );

      let result;
      const mat = ocr.cv.matFromImageData({ data: rgba, width, height });
      try {
        invariant(Boolean(mat) && mat instanceof ocr.cv.Mat, 'OCR worker failed to allocate cv.Mat');
        const predicted = hasPredictParams
          ? await ocr.predict(mat, predictParams)
          : await ocr.predict(mat);
        result = Array.isArray(predicted) ? predicted[0] : predicted;
      } finally {
        if (mat && typeof mat.delete === 'function') {
          try { mat.delete(); } catch {}
        }
      }

      if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();

      const items = [];
      const rawItems = Array.isArray(result?.items) ? result.items : [];
      const itemCap = Math.min(rawItems.length, MAX_OCR_ITEMS);
      for (let idx = 0; idx < itemCap; idx++) {
        const i = rawItems[idx];
        const b = extractOcrBox(i);
        if (!b) continue;
        items.push({
          text: i.text || '',
          score: i.score ?? 1,
          poly: b.poly,
          x0: b.x0,
          y0: b.y0,
          x1: b.x1,
          y1: b.y1,
        });
      }

      if (!cancelledIds.delete(id) && !signal.aborted) {
        emit({
          type: 'result',
          id,
          items,
          lang: engineLang || langInfo(effSourceLang === 'auto' ? 'fr' : effSourceLang).ocr || 'fr',
        });
      }
    } catch (err) {
      const wasCancelled = (isValidJobId(id) && cancelledIds.delete(id)) || Boolean(jobCtrl?.signal?.aborted);
      if (!wasCancelled && isValidJobId(id)) {
        emit({
          type: 'error',
          id,
          message: err?.message || String(err),
          name: typeof err?.name === 'string' && err.name ? err.name : 'Error',
          ...(typeof err?.code === 'string' && err.code ? { code: err.code } : {}),
        });
      }
    } finally {
      if (isValidJobId(id)) {
        activeJobCtrls.delete(id);
        if (activeId === id) activeId = null;
        cancelledIds.delete(id);
      }
    }
  }

  function handleUnhandledRejection(ev) {
    const reason = ev?.reason;
    const message = reason?.message || String(reason || 'Unhandled OCR worker rejection');
    const name = typeof reason?.name === 'string' && reason.name ? reason.name : 'Error';
    if (activeId !== null) {
      const id = activeId;
      activeId = null;
      emit({ type: 'error', id, message, name });
    } else {
      emit({ type: 'fatal', message, name });
    }
  }

  function handleError(ev) {
    const message = ev?.message || 'OCR worker runtime error';
    const name = typeof ev?.error?.name === 'string' && ev.error.name ? ev.error.name : 'Error';
    if (activeId !== null) {
      const id = activeId;
      activeId = null;
      emit({ type: 'error', id, message, name });
    } else {
      emit({ type: 'fatal', message, name });
    }
  }

  function onMessage(evOrData) {
    const d = unwrapEventData(evOrData);
    if (!d || typeof d !== 'object') return;
    if (d.type === 'ping') {
      emit({ type: 'pong', id: d.id });
      return;
    }
    if (d.type === 'cancel') {
      if (isValidJobId(d.id)) recordCancelledId(d.id);
      if (Array.isArray(d.ids)) {
        const cap = Math.min(d.ids.length, maxCancelledIds);
        for (let i = 0; i < cap; i++) {
          if (isValidJobId(d.ids[i])) recordCancelledId(d.ids[i]);
        }
      }
      return;
    }
    if (d.type === 'ocr') {
      const run = () => Promise.resolve().then(() => handleOcr(d)).catch(() => {});
      queue = queue.then(run, run);
    }
  }

  return {
    onMessage,
    handleError,
    handleUnhandledRejection,
    flushQueue: () => queue,
    getState: () => ({
      activeId,
      engineLang,
      cancelledCount: cancelledIds.size,
      activeJobCount: activeJobCtrls.size,
      hasEngine: Boolean(enginePromise),
    }),
  };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  const workerHandler = createOcrWorkerHandler();
  if (typeof self.addEventListener === 'function') {
    self.addEventListener('unhandledrejection', (ev) => workerHandler.handleUnhandledRejection(ev));
    self.addEventListener('error', (ev) => workerHandler.handleError(ev));
  }
  self.onmessage = (e) => workerHandler.onMessage(e);
}
