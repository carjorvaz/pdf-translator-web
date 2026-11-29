// Local WebGPU translation worker (TranslateGemma-4B via Transformers.js v4).
// Emits explicit lifecycle phases (init -> download -> compile -> ready -> generate)
// and forwards unhandled rejections so the main thread never hangs silently.
import { LOCAL_MODEL, buildTranslateGemmaMessages, cleanOutput } from '../prompt.js';

const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm';

let pipePromise = null;
let activeId = null;

function postPhase(phase, text) {
  self.postMessage({ type: 'phase', phase, text });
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
  postPhase('download', `Preparing ${LOCAL_MODEL.label} (${LOCAL_MODEL.dtype})…`);
  return pipeline('text-generation', LOCAL_MODEL.hf, {
    device: 'webgpu',
    dtype: LOCAL_MODEL.dtype,
    progress_callback: (p) => {
      self.postMessage({ type: 'progress', p });
      if (p?.status === 'progress' && p.file && p.total > 0) {
        shards.set(p.file, p.loaded >= p.total);
      } else if (p?.status === 'done' && p.file) {
        shards.set(p.file, true);
        if (!announcedCompile && (p.file.endsWith('.onnx_data') || p.file.includes('onnx_data_1'))) {
          const allDone = shards.size > 0 && [...shards.values()].every(Boolean);
          if (allDone) {
            announcedCompile = true;
            postPhase('compile', 'Caching weights & compiling WebGPU shaders (first run ~15–40 s)…');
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
      const { pipeline } = await import(TRANSFORMERS_CDN);
      const pipe = await loadPipeline(pipeline);
      postPhase('ready', 'Model ready on WebGPU');
      return pipe;
    })().catch((err) => {
      pipePromise = null;
      throw err;
    });
  }
  return pipePromise;
}

self.onmessage = async (e) => {
  const { id, text, sourceLang, targetLang, glossaryNote } = e.data;
  activeId = id;
  try {
    const gen = await getPipe();
    postPhase('generate', 'Generating translation…');
    const messages = buildTranslateGemmaMessages(text, { sourceLang, targetLang, glossaryNote });
    const out = await gen(messages, { max_new_tokens: 400, do_sample: false });
    const raw = out?.[0]?.generated_text?.at(-1)?.content || '';
    activeId = null;
    self.postMessage({ id, text: cleanOutput(raw) });
  } catch (err) {
    activeId = null;
    self.postMessage({ id, error: err?.message || String(err) });
  }
};
