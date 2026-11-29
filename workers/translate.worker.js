// Translation worker. The model is chosen by ?model=fast|quality on the worker URL.
import { MODELS, SYS, glossaryNoteFor, cleanOutput } from '../prompt.js';

const key = new URL(self.location.href).searchParams.get('model') || 'fast';
const spec = MODELS[key] || MODELS.fast;
const SYS_TEXT = spec.noThink ? SYS + ' /no_think' : SYS;

let pipePromise = null;
async function getPipe() {
  if (!pipePromise) {
    pipePromise = (async () => {
      if (!navigator.gpu) throw new Error('WebGPU not available in worker');
      const { pipeline } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm');
      return pipeline('text-generation', spec.hf, {
        device: 'webgpu',
        dtype: spec.dtype || 'q4f16',
        progress_callback: (p) => self.postMessage({ type: 'progress', p }),
      });
    })();
  }
  return pipePromise;
}

self.onmessage = async (e) => {
  const { id, text } = e.data;
  try {
    const gen = await getPipe();
    let messages;
    if (spec.tg) {
      const note = glossaryNoteFor(text);
      const body = note ? `${text}\n\nTerminology: ${note}` : text;
      messages = [{ role: 'user', content: [{ type: 'text', source_lang_code: 'fr_FR', target_lang_code: 'en', text: body }] }];
    } else {
      messages = [{ role: 'system', content: SYS_TEXT }, { role: 'user', content: text }];
    }
    const out = await gen(messages, { max_new_tokens: 340, do_sample: false });
    self.postMessage({ id, en: cleanOutput(out[0].generated_text.at(-1).content) });
  } catch (err) {
    self.postMessage({ id, error: String(err) });
  }
};
