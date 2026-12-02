import { preprocessForLayout } from '../background.js';
import {
  HERON_MODEL_CACHE_NAME,
  HERON_MODEL_BASE_URL,
  ORT_CDN_URL,
  ORT_WASM_PATHS,
  createCachedLayoutFetch,
  hasCachedLayoutModels,
  decodeHeronDetections,
  decodeHeronPostprocessedDetections,
  selectHeronOutputs,
  detectSessionInputSpec,
  isInputDtypeError,
  shouldReuseLayoutEngine,
  canReuseCachedLayoutEngine,
} from '../ocr.js';

const WORKER_ORT_CDN_URL = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/ort.webgpu.min.mjs';
const WORKER_ORT_WASM_PATHS = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/';
const MAX_CANCELLED_IDS = 2048;

function invariant(cond, msg) {
  if (!cond) throw new Error(msg);
}

invariant(WORKER_ORT_CDN_URL === ORT_CDN_URL, 'Layout worker ORT_CDN_URL mismatch');
invariant(WORKER_ORT_WASM_PATHS === ORT_WASM_PATHS, 'Layout worker ORT_WASM_PATHS mismatch');

function makeAbortError() {
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

let enginePromise = null;
let engineState = null;
let activeId = null;
let queue = Promise.resolve();
const cancelledIds = new Set();
const activeJobCtrls = new Map();

function isValidJobId(id) {
  return (typeof id === 'number' && Number.isFinite(id)) || (typeof id === 'string' && id.length > 0);
}

function postWorkerMessage(payload) {
  if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    self.postMessage(payload);
  }
}

function recordCancelledId(id) {
  if (!isValidJobId(id)) return;
  cancelledIds.delete(id);
  cancelledIds.add(id);
  if (cancelledIds.size > MAX_CANCELLED_IDS) {
    const oldest = cancelledIds.values().next().value;
    cancelledIds.delete(oldest);
  }
  invariant(cancelledIds.size <= MAX_CANCELLED_IDS, 'Layout worker cancelledIds exceeded cap');
  const ctrl = activeJobCtrls.get(id);
  if (ctrl && !ctrl.signal.aborted) {
    try { ctrl.abort(); } catch {}
  }
}

function emitStatus(id, text) {
  if (typeof text !== 'string' || !text) return;
  if (cancelledIds.has(id)) return;
  postWorkerMessage({ type: 'status', id, text });
}

function emitProgress(id, info) {
  if (cancelledIds.has(id)) return;
  const loaded = Math.max(0, Number(info?.loaded) || 0);
  const total = Math.max(0, Number(info?.total) || 0);
  const pct = total > 0 ? Math.max(0, Math.min(100, Math.round((loaded / total) * 100))) : null;
  postWorkerMessage({ type: 'progress', id, loaded, total, pct });
}

async function getWorkerLayoutEngine(opts = {}, { id, signal } = {}) {
  const modelBaseUrl = String(opts.modelBaseUrl || HERON_MODEL_BASE_URL).replace(/\/+$/, '');
  const backend = opts.backend || 'auto';
  const forceReload = Boolean(opts.forceReload);

  if (
    shouldReuseLayoutEngine(engineState, { modelBaseUrl, backend, forceReload }) ||
    canReuseCachedLayoutEngine(engineState, { modelBaseUrl, backend, forceReload })
  ) {
    return engineState;
  }

  if (!enginePromise || forceReload || Boolean(engineState)) {
    const prevPromise = enginePromise;
    engineState = null;
    const nextPromise = (async () => {
      if (prevPromise) {
        try {
          const prev = await prevPromise.catch(() => null);
          if (prev) prev.modelBytes = null;
          if (typeof prev?.session?.release === 'function') await prev.session.release();
        } catch {}
      }
      if (signal?.aborted) throw makeAbortError();

      const cached = await hasCachedLayoutModels(null, HERON_MODEL_CACHE_NAME);
      emitStatus(id, cached ? 'Layout: loading cached Docling Heron…' : 'Layout: downloading Docling Heron (~171 MB, cached)…');

      const ortMod = await import(WORKER_ORT_CDN_URL);
      const ort = ortMod?.default && ortMod.default.InferenceSession ? ortMod.default : ortMod;
      if (signal?.aborted) throw makeAbortError();

      if (ort?.env) {
        ort.env.logLevel = 'error';
      }
      if (ort?.env?.wasm) {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.wasmPaths = WORKER_ORT_WASM_PATHS;
        ort.env.wasm.proxy = false;
      }

      const cachedFetch = createCachedLayoutFetch({
        cacheName: HERON_MODEL_CACHE_NAME,
        onCacheMiss: (url) => {
          if (/model\.onnx(?:$|\?)/i.test(url)) {
            emitStatus(id, 'Layout: downloading Docling Heron (~171 MB, cached)…');
          }
        },
        onProgress: (info) => {
          if (/model\.onnx(?:$|\?)/i.test(String(info?.url || ''))) {
            emitProgress(id, info);
          }
        },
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

      if (signal?.aborted) {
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
        modelBytes: resolvedBackend === 'webgpu' ? modelBytes : null,
      };
      engineState = state;
      postWorkerMessage({ type: 'ready', backend: resolvedBackend });
      return state;
    })().catch((err) => {
      if (enginePromise === nextPromise) {
        enginePromise = null;
        engineState = null;
      }
      throw err;
    });
    enginePromise = nextPromise;
  }
  return enginePromise;
}

async function fallbackWorkerEngineToWasm(brokenEngine, opts = {}, { id, signal } = {}) {
  if (engineState === brokenEngine) {
    engineState = null;
    enginePromise = null;
  }
  try {
    if (typeof brokenEngine?.session?.release === 'function') {
      await brokenEngine.session.release();
    }
  } catch {}
  if (signal?.aborted) throw makeAbortError();
  emitStatus(id, 'Layout: switching Docling Heron to WASM…');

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
    engineState = nextState;
    enginePromise = Promise.resolve(nextState);
    postWorkerMessage({ type: 'ready', backend: 'wasm' });
    return nextState;
  }

  const reloaded = await getWorkerLayoutEngine({ ...opts, backend: 'wasm', forceReload: true }, { id, signal });
  reloaded.webgpuFallback = true;
  return reloaded;
}

async function handleDetect(msg) {
  const { id, rgbaBuffer, imgW, imgH, pageW, pageH, opts } = msg || {};
  if (cancelledIds.delete(id)) return;

  const jobCtrl = new AbortController();
  const signal = jobCtrl.signal;
  activeJobCtrls.set(id, jobCtrl);
  activeId = id;

  let runRes = null;
  try {
    invariant(
      Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0,
      `Layout worker invalid page dimensions: ${pageW}x${pageH}`
    );
    invariant(
      Number.isInteger(imgW) && imgW >= 1 && Number.isInteger(imgH) && imgH >= 1,
      `Layout worker invalid image dimensions: ${imgW}x${imgH}`
    );

    const rgba = rgbaBuffer instanceof ArrayBuffer
      ? new Uint8ClampedArray(rgbaBuffer)
      : (ArrayBuffer.isView(rgbaBuffer)
        ? new Uint8ClampedArray(rgbaBuffer.buffer, rgbaBuffer.byteOffset, rgbaBuffer.byteLength)
        : null);
    invariant(Boolean(rgba) && rgba.length >= imgW * imgH * 4, 'Layout worker received invalid or truncated RGBA buffer');

    const options = opts && typeof opts === 'object' ? opts : {};
    const scoreThreshold = Number.isFinite(options.scoreThreshold) ? options.scoreThreshold : 0.35;
    const iouThreshold = Number.isFinite(options.iouThreshold) ? options.iouThreshold : 0.55;
    const crossClassIouThreshold = options.crossClassIouThreshold === false || options.crossClassIouThreshold === null
      ? options.crossClassIouThreshold
      : (Number.isFinite(options.crossClassIouThreshold) ? options.crossClassIouThreshold : undefined);
    const classAware = Boolean(options.classAware);
    const maxDetections = options.maxDetections;

    let activeEngine = await getWorkerLayoutEngine(options, { id, signal });
    if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();

    const origTargetW = Math.max(1, Math.round(imgW));
    const origTargetH = Math.max(1, Math.round(imgH));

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
        if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();
        const err = wrapped?.__heronRunErr ? wrapped.err : wrapped;
        if (wrapped?.__heronRunErr && isInputDtypeError(err)) {
          return await runOnce(altDtype);
        }
        throw wrapped;
      }
    };

    try {
      runRes = await runWithEngine(activeEngine);
      if (activeEngine.modelBytes) activeEngine.modelBytes = null;
    } catch (wrapped) {
      if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();
      const err = wrapped?.__heronRunErr ? wrapped.err : wrapped;
      if (activeEngine.backend === 'webgpu' && wrapped?.__heronRunErr) {
        activeEngine = await fallbackWorkerEngineToWasm(activeEngine, options, { id, signal });
        if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();
        try {
          runRes = await runWithEngine(activeEngine);
        } catch (retryWrapped) {
          throw retryWrapped?.__heronRunErr ? retryWrapped.err : retryWrapped;
        }
      } else {
        throw err;
      }
    }

    if (signal.aborted || cancelledIds.has(id)) throw makeAbortError();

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

    if (!cancelledIds.delete(id) && !signal.aborted) {
      postWorkerMessage({
        type: 'result',
        id,
        regions,
        backend: activeEngine.backend || 'wasm',
      });
    }
  } catch (err) {
    const wasCancelled = cancelledIds.delete(id) || signal.aborted;
    if (!wasCancelled) {
      postWorkerMessage({
        type: 'error',
        id,
        message: err?.message || String(err),
        name: typeof err?.name === 'string' && err.name ? err.name : 'Error',
      });
    }
  } finally {
    const outputs = runRes?.out;
    if (outputs && typeof outputs === 'object') {
      for (const key of Object.keys(outputs)) {
        try { outputs[key]?.dispose?.(); } catch {}
      }
    }
    activeJobCtrls.delete(id);
    if (activeId === id) activeId = null;
    cancelledIds.delete(id);
  }
}

if (typeof self !== 'undefined') {
  if (typeof self.addEventListener === 'function') {
    self.addEventListener('unhandledrejection', (ev) => {
      const reason = ev?.reason;
      const message = reason?.message || String(reason || 'Unhandled layout worker rejection');
      const name = typeof reason?.name === 'string' && reason.name ? reason.name : 'Error';
      if (activeId !== null) {
        const id = activeId;
        activeId = null;
        postWorkerMessage({ type: 'error', id, message, name });
      } else {
        postWorkerMessage({ type: 'fatal', message, name });
      }
    });

    self.addEventListener('error', (ev) => {
      const message = ev?.message || 'Layout worker runtime error';
      const name = typeof ev?.error?.name === 'string' && ev.error.name ? ev.error.name : 'Error';
      if (activeId !== null) {
        const id = activeId;
        activeId = null;
        postWorkerMessage({ type: 'error', id, message, name });
      } else {
        postWorkerMessage({ type: 'fatal', message, name });
      }
    });
  }

  self.onmessage = (e) => {
    const d = e?.data;
    if (!d || typeof d !== 'object') return;
    if (d.type === 'ping') {
      postWorkerMessage({ type: 'pong', id: d.id });
      return;
    }
    if (d.type === 'cancel') {
      if (isValidJobId(d.id)) recordCancelledId(d.id);
      if (Array.isArray(d.ids)) {
        const cap = Math.min(d.ids.length, MAX_CANCELLED_IDS);
        for (let i = 0; i < cap; i++) {
          if (isValidJobId(d.ids[i])) recordCancelledId(d.ids[i]);
        }
      }
      return;
    }
    if (d.type === 'detect') {
      queue = queue.then(() => handleDetect(d));
    }
  };
}
