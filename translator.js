// Translation client: one worker per model, inline fallback if workers are unavailable.
import { MODELS, DEFAULT_MODEL, PROMPT_VERSION, SYS, glossaryNoteFor, cleanOutput } from './prompt.js';
import { translateWebLLM, onProgress as onWebLLMProgress, reset as resetWebLLM } from './webllm.js';
export { PROMPT_VERSION };

let current = DEFAULT_MODEL;
let worker = null;
let seq = 0;
let broken = false;
let progressCb = null;
let inlinePipe = null;
const pending = new Map();

export const currentModelId = () => MODELS[current].id;
export const currentNeedsKey = () => !!MODELS[current].needsKey;

let apiKey = '';
export function setApiKey(k) { apiKey = String(k || '').trim(); }
export const currentModelLabel = () => MODELS[current].label;
export function onProgress(fn) { progressCb = fn; onWebLLMProgress(fn); }

export function setModel(key) {
  if (!MODELS[key] || key === current) return false;
  current = key;
  if (worker) { worker.terminate(); worker = null; }
  for (const p of pending.values()) p.reject(new Error('model switched'));
  pending.clear();
  broken = false;
  inlinePipe = null;
  resetWebLLM();
  return true;
}

function getWorker() {
  if (!worker) {
    worker = new Worker(`./workers/translate.worker.js?model=${encodeURIComponent(current)}`, { type: 'module' });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') { if (progressCb) progressCb(d.p); return; }
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error)); else p.resolve(d.en);
    };
    worker.onerror = () => {
      broken = true;
      for (const p of pending.values()) p.reject(new Error('translate worker failed'));
      pending.clear();
    };
  }
  return worker;
}

async function translateInline(text) {
  if (!inlinePipe) {
    inlinePipe = (async () => {
      if (!navigator.gpu) throw new Error('WebGPU not available in this browser');
      const { pipeline } = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/+esm');
      const spec = MODELS[current];
      return pipeline('text-generation', spec.hf, {
        device: 'webgpu', dtype: 'q4f16',
        progress_callback: (p) => { if (progressCb) progressCb(p); },
      });
    })();
  }
  const gen = await inlinePipe;
  const spec = MODELS[current];
  let messages;
  if (spec.tg) {
    const note = glossaryNoteFor(text);
    const body = note ? `${text}\n\nTerminology: ${note}` : text;
    messages = [{ role: 'user', content: [{ type: 'text', source_lang_code: 'fr_FR', target_lang_code: 'en', text: body }] }];
  } else {
    const sys = spec.noThink ? SYS + ' /no_think' : SYS;
    messages = [{ role: 'system', content: sys }, { role: 'user', content: text }];
  }
  const out = await gen(messages, { max_new_tokens: 340, do_sample: false });
  return cleanOutput(out[0].generated_text.at(-1).content);
}

async function translateRemote(text, spec) {
  const headers = { 'Content-Type': 'application/json' };
  if (spec.needsKey) {
    if (!apiKey) throw new Error(`${spec.label}: enter an API key in the Model row`);
    headers.Authorization = 'Bearer ' + apiKey;
  }
  const body = {
    model: spec.model,
    messages: [{ role: 'system', content: SYS }, { role: 'user', content: text }],
    temperature: 0,
    max_tokens: 400,
  };
  if (spec.thinkingMode === 'chat_template') body.chat_template_kwargs = { enable_thinking: false };
  if (spec.thinkingMode === 'deepseek') body.thinking = { type: 'disabled' };
  let res;
  try {
    res = await fetch(`${spec.endpoint}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
  } catch (e) {
    throw new Error(`${spec.label}: network/CORS blocked (${e.message})`);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`${spec.label}: HTTP ${res.status} ${t.slice(0, 160)}`);
  }
  const j = await res.json();
  return cleanOutput(j?.choices?.[0]?.message?.content || '');
}

export async function translateText(text) {
  if (MODELS[current].backend === 'remote') return translateRemote(text, MODELS[current]);
  if (MODELS[current].backend === 'webllm') return translateWebLLM(text);
  if (!broken) {
    try {
      const w = getWorker();
      return await new Promise((resolve, reject) => {
        const id = ++seq;
        pending.set(id, { resolve, reject });
        w.postMessage({ id, text });
      });
    } catch (e) {
      console.warn('Translation worker unavailable, falling back inline:', e.message);
      broken = true;
    }
  }
  return translateInline(text);
}
