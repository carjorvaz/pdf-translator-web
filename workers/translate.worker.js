// Local WebGPU translation worker (TranslateGemma-4B q4 via Transformers.js v4).
// Streams partial tokens via TextStreamer (~90 ms throttle) for <1-2s perceived latency,
// uses dynamic max_new_tokens, and forwards unhandled rejections cleanly.
import { LOCAL_MODEL, buildTranslateGemmaMessages, cleanOutput, estimateMaxTokens } from '../prompt.js';

const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm';

let pipePromise = null;
let TextStreamerCtor = null;
let activeId = null;
let queue = Promise.resolve();
const cancelledIds = new Set();

function postPhase(phase, text, extra = null) {
  self.postMessage({ type: 'phase', phase, text, ...(extra || {}) });
}

async function snapshotCachedModelUrls() {
  const urls = new Set();
  try {
    if (!('caches' in self)) return urls;
    const names = await caches.keys();
    if (!names.includes('transformers-cache')) return urls;
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    for (const req of keys) {
      if (req?.url) urls.add(req.url);
    }
  } catch {}
  return urls;
}

function isFileCached(cachedUrls, file) {
  if (!file || !cachedUrls || cachedUrls.size === 0) return false;
  const modelLower = LOCAL_MODEL.hf.toLowerCase();
  const cleanFile = String(file).replace(/^\/+/, '');
  const encodedFile = encodeURI(cleanFile);
  const suffixRaw = `/${cleanFile}`.toLowerCase();
  const suffixEnc = `/${encodedFile}`.toLowerCase();
  for (const url of cachedUrls) {
    const lower = url.toLowerCase();
    if (!lower.includes(modelLower)) continue;
    const pathOnly = lower.split(/[?#]/, 1)[0];
    if (pathOnly.endsWith(suffixRaw) || pathOnly.endsWith(suffixEnc)) {
      return true;
    }
  }
  return false;
}

self.addEventListener('unhandledrejection', (ev) => {
  const msg = ev?.reason?.message || String(ev?.reason || 'Unhandled worker rejection');
  if (activeId !== null) {
    const id = activeId;
    activeId = null;
    self.postMessage({ id, error: msg });
  } else {
    self.postMessage({ type: 'fatal', error: msg });
  }
});

self.addEventListener('error', (ev) => {
  const msg = ev?.message || 'Worker runtime error';
  if (activeId !== null) {
    const id = activeId;
    activeId = null;
    self.postMessage({ id, error: msg });
  } else {
    self.postMessage({ type: 'fatal', error: msg });
  }
});

// Always use q4 (4-bit weights, FP32 activations): Gemma 3 / TranslateGemma overflows FP16
// activations to NaN -> <pad> -> "" under q4f16 on Apple Metal WebGPU.
async function loadPipeline(pipeline) {
  const shards = new Map();
  let announcedCompile = false;
  const cachedUrls = await snapshotCachedModelUrls();
  const hasMainShards =
    isFileCached(cachedUrls, 'onnx/model_q4.onnx_data') &&
    isFileCached(cachedUrls, 'onnx/model_q4.onnx_data_1');
  let anyNetworkDownload = false;
  postPhase(
    'download',
    hasMainShards
      ? `Loading cached TranslateGemma-4B (${LOCAL_MODEL.dtype})…`
      : `Preparing TranslateGemma-4B (${LOCAL_MODEL.dtype})…`,
    { fromCache: hasMainShards }
  );
  return pipeline('text-generation', LOCAL_MODEL.hf, {
    device: 'webgpu',
    dtype: LOCAL_MODEL.dtype,
    progress_callback: (p) => {
      const fromCache = p?.file ? isFileCached(cachedUrls, p.file) : false;
      if (p?.file && !fromCache && (p.status === 'download' || p.status === 'progress')) {
        anyNetworkDownload = true;
      }
      self.postMessage({ type: 'progress', p: { ...p, fromCache } });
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

async function getPipe() {
  if (!pipePromise) {
    pipePromise = (async () => {
      if (!navigator.gpu) throw new Error('WebGPU is not available in this browser');
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) throw new Error('No WebGPU adapter available');
      postPhase('init', 'Loading Transformers.js WebGPU runtime…');
      const mod = await import(TRANSFORMERS_CDN);
      TextStreamerCtor = mod.TextStreamer || null;
      const pipe = await loadPipeline(mod.pipeline);
      postPhase('ready', 'Model ready on WebGPU');
      return pipe;
    })().catch((err) => {
      pipePromise = null;
      throw err;
    });
  }
  return pipePromise;
}

// Strictly serialize inference calls so overlapping prefetch / rapid page-flip requests
// never invoke ORT WebGPU gen() concurrently on the same session or clobber activeId.
async function handleMessage(data) {
  const { id, text, sourceLang, targetLang, glossaryNote } = data;
  if (cancelledIds.delete(id)) return;
  activeId = id;
  try {
    const gen = await getPipe();
    if (cancelledIds.delete(id)) {
      activeId = null;
      return;
    }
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
          const now = performance.now();
          if (now - lastEmit >= 90) {
            lastEmit = now;
            const cleaned = cleanOutput(acc);
            if (cleaned) self.postMessage({ type: 'token', id, text: cleaned });
          }
        },
      });
    }

    const out = await gen(messages, opts);
    if (cancelledIds.delete(id)) {
      activeId = null;
      return;
    }
    const raw = out?.[0]?.generated_text?.at(-1)?.content || '';
    activeId = null;
    self.postMessage({ id, text: cleanOutput(raw) });
  } catch (err) {
    const wasCancelled = cancelledIds.delete(id);
    activeId = null;
    if (!wasCancelled) {
      self.postMessage({ id, error: err?.message || String(err) });
    }
  }
}

self.onmessage = (e) => {
  const d = e.data;
  if (d?.type === 'cancel') {
    if (typeof d.id === 'number') cancelledIds.add(d.id);
    if (Array.isArray(d.ids)) {
      for (const cid of d.ids) {
        if (typeof cid === 'number') cancelledIds.add(cid);
      }
    }
    return;
  }
  queue = queue.then(() => handleMessage(d));
};
