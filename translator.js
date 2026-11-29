// Two clean translation providers:
// 1. 'local': Browser WebGPU TranslateGemma-4B (Transformers.js v4 in a dedicated worker).
// 2. 'api':   Generic OpenAI-compatible HTTP client (DeepSeek, OpenAI, OpenRouter, Ollama, Custom).
import {
  LOCAL_MODEL, API_PRESETS, PROMPT_VERSION,
  lookupGlossaryExact, glossaryNoteFor, buildSystemPrompt, cleanOutput,
} from './prompt.js';

export { PROMPT_VERSION };

let worker = null;
let seq = 0;
let progressCb = null;
const pending = new Map();

export function onProgress(fn) { progressCb = fn; }

export function resetWorker(reason = 'worker reset') {
  if (worker) { worker.terminate(); worker = null; }
  for (const p of pending.values()) p.reject(new Error(reason));
  pending.clear();
}

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./workers/translate.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') { if (progressCb) progressCb(d.p); return; }
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (d.error) p.reject(new Error(d.error));
      else p.resolve(d.text);
    };
    worker.onerror = (e) => {
      resetWorker(e?.message || 'WebGPU translation worker failed');
    };
  }
  return worker;
}

export function providerCacheId(cfg) {
  if (cfg.provider === 'local') return LOCAL_MODEL.id;
  return `api:${(cfg.endpoint || '').replace(/\/+$/, '')}:${cfg.model || ''}`;
}

async function translateApi(text, cfg, glossaryNote) {
  const endpoint = String(cfg.endpoint || '').trim().replace(/\/+$/, '');
  const model = String(cfg.model || '').trim();
  if (!endpoint || !model) throw new Error('Set API endpoint and model in Settings');
  const preset = API_PRESETS[cfg.preset] || API_PRESETS.custom;
  const headers = { 'Content-Type': 'application/json' };
  const key = String(cfg.apiKey || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  else if (preset.needsKey) throw new Error(`Enter an API key for ${preset.label} in Settings`);

  const sys = buildSystemPrompt({ sourceLang: cfg.sourceLang, targetLang: cfg.targetLang, glossaryNote });
  const body = {
    model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: text }],
    temperature: 0,
    max_tokens: 600,
  };
  const mode = cfg.thinkingMode || preset.thinkingMode;
  if (mode === 'deepseek') body.thinking = { type: 'disabled' };
  else if (mode === 'chat_template') body.chat_template_kwargs = { enable_thinking: false };

  let res;
  try {
    res = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch (e) {
    throw new Error(`API network/CORS error (${e.message})`);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`API HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }
  const j = await res.json();
  return cleanOutput(j?.choices?.[0]?.message?.content || '');
}

export async function translateText(text, cfg, glossary = []) {
  const exact = lookupGlossaryExact(text, glossary);
  if (exact !== null) return exact;

  const glossaryNote = glossaryNoteFor(text, glossary);
  if (cfg.provider === 'api') return translateApi(text, cfg, glossaryNote);

  if (cfg.sourceLang === 'auto') {
    throw new Error('Select a specific Source language for local TranslateGemma');
  }
  const w = getWorker();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    w.postMessage({
      id,
      text,
      sourceLang: cfg.sourceLang,
      targetLang: cfg.targetLang,
      glossaryNote,
    });
  });
}
