import { LOCAL_MODEL, buildTranslateGemmaMessages, cleanOutput, estimateMaxTokens } from '../prompt.js';

const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm';
export const DEFAULT_LOCAL_MODEL_REVISION = 'f7874a1ac60758872a4f78aac0df95b17b776994';
const MAX_CANCELLED_IDS = 2048;
const MAX_CACHE_KEYS = 8192;
const DEFAULT_TOKEN_EMIT_INTERVAL_MS = 90;

function invariant(cond, msg) {
  if (!cond) {
    const err = new Error(msg);
    err.isInvariant = true;
    throw err;
  }
}

invariant(typeof TRANSFORMERS_CDN === 'string' && TRANSFORMERS_CDN.length > 0, 'Translate worker TRANSFORMERS_CDN missing');
invariant(typeof LOCAL_MODEL?.hf === 'string' && LOCAL_MODEL.hf.length > 0, 'Translate worker LOCAL_MODEL.hf missing');
invariant(/^[0-9a-f]{40}$/i.test(DEFAULT_LOCAL_MODEL_REVISION), 'Translate worker DEFAULT_LOCAL_MODEL_REVISION must be a 40-char commit SHA');

export function resolveLocalModelRevision() {
  const rev = typeof LOCAL_MODEL?.revision === 'string' && LOCAL_MODEL.revision.trim()
    ? LOCAL_MODEL.revision.trim()
    : DEFAULT_LOCAL_MODEL_REVISION;
  invariant(/^[0-9a-f]{40}$/i.test(rev), `Translate worker invalid LOCAL_MODEL revision: ${rev}`);
  return rev;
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

async function defaultSnapshotCachedModelUrls() {
  const urls = new Set();
  try {
    const cacheStorage = typeof globalThis !== 'undefined' ? globalThis.caches : null;
    if (!cacheStorage || typeof cacheStorage.keys !== 'function' || typeof cacheStorage.open !== 'function') {
      return urls;
    }
    const names = await cacheStorage.keys();
    if (!Array.isArray(names) || !names.includes('transformers-cache')) return urls;
    const cache = await cacheStorage.open('transformers-cache');
    const keys = await cache.keys();
    if (!Array.isArray(keys)) return urls;
    const cap = Math.min(keys.length, MAX_CACHE_KEYS);
    for (let i = 0; i < cap; i++) {
      const req = keys[i];
      if (req?.url) urls.add(req.url);
    }
  } catch {}
  return urls;
}

export function isFileCached(cachedUrls, file, revision = resolveLocalModelRevision()) {
  if (!file || !cachedUrls || cachedUrls.size === 0) return false;
  const modelLower = LOCAL_MODEL.hf.toLowerCase();
  const revLower = String(revision || '').trim().toLowerCase();
  if (!revLower) return false;
  const revSegment = `/resolve/${revLower}/`;
  const cleanFile = String(file).replace(/^\/+/, '');
  const encodedFile = encodeURI(cleanFile);
  const suffixRaw = `/${cleanFile}`.toLowerCase();
  const suffixEnc = `/${encodedFile}`.toLowerCase();
  let scanned = 0;
  for (const url of cachedUrls) {
    if (scanned >= MAX_CACHE_KEYS) break;
    scanned++;
    const lower = String(url).toLowerCase();
    if (!lower.includes(modelLower)) continue;
    const pathOnly = lower.split(/[?#]/, 1)[0];
    if (!pathOnly.includes(revSegment)) continue;
    if (pathOnly.endsWith(suffixRaw) || pathOnly.endsWith(suffixEnc)) {
      return true;
    }
  }
  return false;
}

export function createTranslateWorkerHandler({
  postMessage = null,
  importTransformers = null,
  getPipe = null,
  TextStreamer = null,
  snapshotCachedUrls = defaultSnapshotCachedModelUrls,
  gpu = undefined,
  now = null,
  tokenEmitIntervalMs = DEFAULT_TOKEN_EMIT_INTERVAL_MS,
  maxCancelledIds = MAX_CANCELLED_IDS,
} = {}) {
  invariant(
    Number.isInteger(maxCancelledIds) && maxCancelledIds >= 1 && maxCancelledIds <= MAX_CANCELLED_IDS,
    `Translate worker invalid maxCancelledIds: ${maxCancelledIds}`
  );
  invariant(
    Number.isFinite(tokenEmitIntervalMs) && tokenEmitIntervalMs >= 0,
    `Translate worker invalid tokenEmitIntervalMs: ${tokenEmitIntervalMs}`
  );
  invariant(typeof snapshotCachedUrls === 'function', 'Translate worker requires snapshotCachedUrls function');

  const emit = typeof postMessage === 'function'
    ? postMessage
    : (payload) => {
      if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
        self.postMessage(payload);
      }
    };
  const doImportTransformers = typeof importTransformers === 'function'
    ? importTransformers
    : () => import(TRANSFORMERS_CDN);
  const readNow = typeof now === 'function'
    ? now
    : () => (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now());

  let pipePromise = null;
  let TextStreamerCtor = typeof TextStreamer === 'function' ? TextStreamer : null;
  let activeId = null;
  let queue = Promise.resolve();
  const cancelledIds = new Set();

  function recordCancelledId(id) {
    if (!isValidJobId(id)) return;
    cancelledIds.delete(id);
    cancelledIds.add(id);
    if (cancelledIds.size > maxCancelledIds) {
      const oldest = cancelledIds.values().next().value;
      cancelledIds.delete(oldest);
    }
    invariant(cancelledIds.size <= maxCancelledIds, 'Translate worker cancelledIds exceeded cap');
  }

  function postPhase(phase, text, extra = null) {
    emit({ type: 'phase', phase, text, ...(extra || {}) });
  }

  async function loadPipeline(pipeline) {
    invariant(typeof pipeline === 'function', 'Translate worker failed to load pipeline factory');
    const revision = resolveLocalModelRevision();
    const shards = new Map();
    let announcedCompile = false;
    const cachedUrls = await snapshotCachedUrls();
    const hasMainShards =
      isFileCached(cachedUrls, 'onnx/model_q4.onnx_data', revision) &&
      isFileCached(cachedUrls, 'onnx/model_q4.onnx_data_1', revision);
    let anyNetworkDownload = false;
    postPhase(
      'download',
      hasMainShards
        ? `Loading cached TranslateGemma-4B (${LOCAL_MODEL.dtype})…`
        : `Preparing TranslateGemma-4B (${LOCAL_MODEL.dtype})…`,
      { fromCache: hasMainShards }
    );
    return pipeline('text-generation', LOCAL_MODEL.hf, {
      revision,
      device: 'webgpu',
      dtype: LOCAL_MODEL.dtype,
      progress_callback: (p) => {
        const fromCache = p?.file ? isFileCached(cachedUrls, p.file, revision) : false;
        if (p?.file && !fromCache && (p.status === 'download' || p.status === 'progress')) {
          anyNetworkDownload = true;
        }
        emit({ type: 'progress', p: { ...p, fromCache } });
        if (p?.status === 'progress' && p.file && p.total > 0) {
          shards.set(p.file, p.loaded >= p.total);
        } else if (p?.status === 'done' && p.file) {
          shards.set(p.file, true);
          if (!announcedCompile && (p.file.endsWith('.onnx_data') || p.file.includes('onnx_data_1'))) {
            const allDone = shards.size > 0 && [...shards.values()].every(Boolean);
            if (allDone) {
              announcedCompile = true;
              postPhase(
                'compile',
                anyNetworkDownload
                  ? 'Caching weights & compiling WebGPU shaders (first run ~15–40 s)…'
                  : 'Loaded cached weights — compiling WebGPU shaders…',
                { fromCache: !anyNetworkDownload }
              );
            }
          }
        }
      },
    });
  }

  async function resolvePipe() {
    if (!pipePromise) {
      pipePromise = (async () => {
        if (typeof getPipe === 'function') {
          const pipe = await getPipe();
          invariant(typeof pipe === 'function', 'Translate worker getPipe did not return callable pipeline');
          return pipe;
        }
        const activeGpu = gpu !== undefined
          ? gpu
          : (typeof navigator !== 'undefined' ? navigator.gpu : null);
        if (!activeGpu || typeof activeGpu.requestAdapter !== 'function') {
          throw new Error('WebGPU is not available in this browser');
        }
        const adapter = await activeGpu.requestAdapter();
        if (!adapter) throw new Error('No WebGPU adapter available');
        postPhase('init', 'Loading Transformers.js WebGPU runtime…');
        const mod = await doImportTransformers();
        TextStreamerCtor = TextStreamerCtor || (typeof mod?.TextStreamer === 'function' ? mod.TextStreamer : null);
        const pipe = await loadPipeline(mod?.pipeline);
        postPhase('ready', 'Model ready on WebGPU');
        return pipe;
      })().catch((err) => {
        pipePromise = null;
        throw err;
      });
    }
    return pipePromise;
  }

  async function handleMessage(data) {
    let id = null;
    try {
      if (!data || typeof data !== 'object') return;
      const { id: msgId, text, sourceLang, targetLang, glossaryNote } = data;
      if (!isValidJobId(msgId)) return;
      id = msgId;
      if (cancelledIds.delete(id)) return;
      invariant(typeof text === 'string', 'Translate worker requires string text');

      activeId = id;
      const gen = await resolvePipe();
      if (cancelledIds.delete(id)) return;

      postPhase('generate', 'Generating translation…');
      const messages = buildTranslateGemmaMessages(text, { sourceLang, targetLang, glossaryNote });
      const opts = { max_new_tokens: estimateMaxTokens(text), do_sample: false };

      if (TextStreamerCtor && gen.tokenizer) {
        let acc = '';
        let lastEmit = 0;
        opts.streamer = new TextStreamerCtor(gen.tokenizer, {
          skip_prompt: true,
          skip_special_tokens: true,
          callback_function: (chunk) => {
            if (!chunk || cancelledIds.has(id)) return;
            acc += chunk;
            if (/<think>/i.test(acc) && !/<\/think>/i.test(acc)) return;
            const tNow = Number(readNow());
            invariant(Number.isFinite(tNow), 'Translate worker clock returned non-finite timestamp');
            if (tNow - lastEmit >= tokenEmitIntervalMs) {
              lastEmit = tNow;
              const cleaned = cleanOutput(acc);
              if (cleaned) emit({ type: 'token', id, text: cleaned });
            }
          },
        });
      }

      const out = await gen(messages, opts);
      if (cancelledIds.delete(id)) return;

      const raw = out?.[0]?.generated_text?.at(-1)?.content || '';
      emit({ id, text: cleanOutput(raw) });
    } catch (err) {
      const wasCancelled = isValidJobId(id) && cancelledIds.delete(id);
      if (!wasCancelled && isValidJobId(id)) {
        emit({ id, error: err?.message || String(err) });
      }
    } finally {
      if (activeId === id) activeId = null;
      if (isValidJobId(id)) cancelledIds.delete(id);
    }
  }

  function handleUnhandledRejection(ev) {
    const msg = ev?.reason?.message || String(ev?.reason || 'Unhandled worker rejection');
    if (activeId !== null) {
      const id = activeId;
      activeId = null;
      emit({ id, error: msg });
    } else {
      emit({ type: 'fatal', error: msg });
    }
  }

  function handleError(ev) {
    const msg = ev?.message || 'Worker runtime error';
    if (activeId !== null) {
      const id = activeId;
      activeId = null;
      emit({ id, error: msg });
    } else {
      emit({ type: 'fatal', error: msg });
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
    const run = () => Promise.resolve().then(() => handleMessage(d)).catch(() => {});
    queue = queue.then(run, run);
  }

  return {
    onMessage,
    handleError,
    handleUnhandledRejection,
    flushQueue: () => queue,
    getState: () => ({
      activeId,
      revision: resolveLocalModelRevision(),
      cancelledCount: cancelledIds.size,
      hasPipe: Boolean(pipePromise),
    }),
  };
}

if (typeof self !== 'undefined' && typeof self.postMessage === 'function') {
  const workerHandler = createTranslateWorkerHandler();
  if (typeof self.addEventListener === 'function') {
    self.addEventListener('unhandledrejection', (ev) => workerHandler.handleUnhandledRejection(ev));
    self.addEventListener('error', (ev) => workerHandler.handleError(ev));
  }
  self.onmessage = (e) => workerHandler.onMessage(e);
}
