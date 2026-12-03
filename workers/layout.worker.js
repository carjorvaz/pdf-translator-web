import {
  HERON_MODEL_CACHE_NAME,
  HERON_MODEL_REVISION,
  HERON_MODEL_BASE_URL,
  HERON_MODEL_SHA256,
  HERON_MODEL_SIZES,
  ORT_CDN_URL,
  ORT_WASM_PATHS,
  createHeronEngineController,
  runHeronSession,
} from '../ocr.js';

const WORKER_ORT_CDN_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.webgpu.min.mjs';
const WORKER_ORT_WASM_PATHS = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const MAX_CANCELLED_IDS = 2048;

function invariant(cond, msg) {
  if (!cond) {
    const err = new Error(msg);
    err.isInvariant = true;
    throw err;
  }
}

invariant(WORKER_ORT_CDN_URL === ORT_CDN_URL, 'Layout worker ORT_CDN_URL mismatch');
invariant(WORKER_ORT_WASM_PATHS === ORT_WASM_PATHS, 'Layout worker ORT_WASM_PATHS mismatch');
invariant(typeof HERON_MODEL_CACHE_NAME === 'string' && HERON_MODEL_CACHE_NAME.length > 0, 'Layout worker HERON_MODEL_CACHE_NAME missing');
invariant(/^[0-9a-f]{40}$/.test(HERON_MODEL_REVISION), 'Layout worker HERON_MODEL_REVISION must be a 40-char commit SHA');
invariant(
  typeof HERON_MODEL_BASE_URL === 'string' &&
  HERON_MODEL_BASE_URL.includes(`/resolve/${HERON_MODEL_REVISION}`) &&
  !HERON_MODEL_BASE_URL.includes('/resolve/main'),
  'Layout worker HERON_MODEL_BASE_URL must pin HERON_MODEL_REVISION'
);
invariant(
  typeof HERON_MODEL_SHA256?.['model.onnx'] === 'string' &&
  Number.isInteger(HERON_MODEL_SIZES?.['model.onnx']) &&
  HERON_MODEL_SIZES['model.onnx'] > 0,
  'Layout worker HERON_MODEL_SHA256/HERON_MODEL_SIZES missing model.onnx'
);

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

export function createLayoutWorkerHandler({
  postMessage = null,
  importOrt = null,
  loadEngine = null,
  fallbackEngine = null,
  runSession = runHeronSession,
  onCacheError = null,
  maxCancelledIds = MAX_CANCELLED_IDS,
} = {}) {
  invariant(
    Number.isInteger(maxCancelledIds) && maxCancelledIds >= 1 && maxCancelledIds <= MAX_CANCELLED_IDS,
    `Layout worker invalid maxCancelledIds: ${maxCancelledIds}`
  );
  invariant(typeof runSession === 'function', 'Layout worker requires runSession function');

  const emit = typeof postMessage === 'function'
    ? postMessage
    : (payload) => {
      if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
        self.postMessage(payload);
      }
    };
  const doImportOrt = typeof importOrt === 'function'
    ? importOrt
    : () => import(WORKER_ORT_CDN_URL);

  const engineCtrl = createHeronEngineController({
    importOrt: doImportOrt,
    wasmPaths: WORKER_ORT_WASM_PATHS,
    cacheName: HERON_MODEL_CACHE_NAME,
    onReady: (backend) => emit({ type: 'ready', backend }),
  });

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
    invariant(cancelledIds.size <= maxCancelledIds, 'Layout worker cancelledIds exceeded cap');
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

  function emitProgress(id, info) {
    if (cancelledIds.has(id)) return;
    const loaded = Math.max(0, Number(info?.loaded) || 0);
    const total = Math.max(0, Number(info?.total) || 0);
    const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((loaded / total) * 100))) : null;
    emit({ type: 'progress', id, loaded, total, pct });
  }

  async function handleDetect(msg) {
    if (!msg || typeof msg !== 'object') return;
    let id = null;
    let jobCtrl = null;
    try {
      const { id: msgId, rgbaBuffer, imgW, imgH, pageW, pageH, opts } = msg;
      if (!isValidJobId(msgId)) return;
      id = msgId;
      if (cancelledIds.delete(id)) return;

      jobCtrl = new AbortController();
      const signal = jobCtrl.signal;
      activeJobCtrls.set(id, jobCtrl);
      activeId = id;

      invariant(
        Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0,
        `Layout worker invalid page dimensions: ${pageW}x${pageH}`
      );
      invariant(
        Number.isInteger(imgW) && imgW >= 1 && Number.isInteger(imgH) && imgH >= 1,
        `Layout worker invalid image dimensions: ${imgW}x${imgH}`
      );

      const byteLen = imgW * imgH * 4;
      let rgba = rgbaBuffer instanceof ArrayBuffer
        ? (rgbaBuffer.byteLength >= byteLen ? new Uint8ClampedArray(rgbaBuffer) : null)
        : (ArrayBuffer.isView(rgbaBuffer)
          ? (rgbaBuffer.byteLength >= byteLen
            ? new Uint8ClampedArray(rgbaBuffer.buffer, rgbaBuffer.byteOffset, rgbaBuffer.byteLength)
            : null)
          : null);
      invariant(Boolean(rgba) && rgba.length >= byteLen, 'Layout worker received invalid or truncated RGBA buffer');

      const options = opts && typeof opts === 'object' ? opts : {};
      const scoreThreshold = Number.isFinite(options.scoreThreshold) ? options.scoreThreshold : 0.35;
      const iouThreshold = Number.isFinite(options.iouThreshold) ? options.iouThreshold : 0.55;
      const crossClassIouThreshold = options.crossClassIouThreshold === false || options.crossClassIouThreshold === null
        ? options.crossClassIouThreshold
        : (Number.isFinite(options.crossClassIouThreshold) ? options.crossClassIouThreshold : undefined);
      const classAware = Boolean(options.classAware);
      const maxDetections = options.maxDetections;
      const isCancelled = () => cancelledIds.has(id);
      const onStatus = (text) => emitStatus(id, text);
      const onProgress = (info) => emitProgress(id, info);

      const activeEngine = typeof loadEngine === 'function'
        ? await loadEngine(options, { id, signal, onStatus, onProgress, isCancelled })
        : await engineCtrl.getEngine({ ...options, signal, onStatus, onProgress, onCacheError, isCancelled });
      if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();

      let res;
      try {
        res = await runSession(activeEngine, rgba, imgW, imgH, pageW, pageH, {
          signal,
          scoreThreshold,
          iouThreshold,
          crossClassIouThreshold,
          classAware,
          maxDetections,
          onWebgpuFallback: (broken) => (
            typeof fallbackEngine === 'function'
              ? fallbackEngine(broken, options, { id, signal, onStatus, onProgress, isCancelled })
              : engineCtrl.fallbackToWasm(broken, { ...options, signal, onStatus, onProgress, onCacheError, isCancelled })
          ),
        });
      } finally {
        rgba = null;
      }

      if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();

      if (!cancelledIds.delete(id) && !signal.aborted) {
        emit({
          type: 'result',
          id,
          regions: Array.isArray(res?.regions) ? res.regions : [],
          backend: res?.backend || activeEngine?.backend || 'wasm',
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
    const message = reason?.message || String(reason || 'Unhandled layout worker rejection');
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
    const message = ev?.message || 'Layout worker runtime error';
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
    if (d.type === 'detect') {
      const run = () => Promise.resolve().then(() => handleDetect(d)).catch(() => {});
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
      backend: engineCtrl.getState()?.backend || null,
      revision: HERON_MODEL_REVISION,
      cancelledCount: cancelledIds.size,
      activeJobCount: activeJobCtrls.size,
      hasEngine: engineCtrl.hasEngine(),
    }),
  };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  const workerHandler = createLayoutWorkerHandler();
  if (typeof self.addEventListener === 'function') {
    self.addEventListener('unhandledrejection', (ev) => workerHandler.handleUnhandledRejection(ev));
    self.addEventListener('error', (ev) => workerHandler.handleError(ev));
  }
  self.onmessage = (e) => workerHandler.onMessage(e);
}
