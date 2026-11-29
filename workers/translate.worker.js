// Local WebGPU translation worker (TranslateGemma-4B via Transformers.js v4).
import { LOCAL_MODEL, buildTranslateGemmaMessages, cleanOutput } from '../prompt.js';

const TRANSFORMERS_CDN = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm';

let pipePromise = null;

async function getPipe() {
  if (!pipePromise) {
    pipePromise = (async () => {
      if (!navigator.gpu) throw new Error('WebGPU is not available in this browser');
      const { pipeline } = await import(TRANSFORMERS_CDN);
      return pipeline('text-generation', LOCAL_MODEL.hf, {
        device: 'webgpu',
        dtype: LOCAL_MODEL.dtype,
        progress_callback: (p) => self.postMessage({ type: 'progress', p }),
      });
    })().catch((err) => {
      pipePromise = null;
      throw err;
    });
  }
  return pipePromise;
}

self.onmessage = async (e) => {
  const { id, text, sourceLang, targetLang, glossaryNote } = e.data;
  try {
    const gen = await getPipe();
    const messages = buildTranslateGemmaMessages(text, { sourceLang, targetLang, glossaryNote });
    const out = await gen(messages, { max_new_tokens: 400, do_sample: false });
    const raw = out?.[0]?.generated_text?.at(-1)?.content || '';
    self.postMessage({ id, text: cleanOutput(raw) });
  } catch (err) {
    self.postMessage({ id, error: err?.message || String(err) });
  }
};
