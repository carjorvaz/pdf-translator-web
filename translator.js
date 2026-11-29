// Two clean translation providers with live token streaming, concurrent API cancellation,
// explicit phase events, and stall recovery:
// 1. 'local': Browser WebGPU TranslateGemma-4B (Transformers.js v4 in a dedicated worker).
// 2. 'api':   Generic OpenAI-compatible HTTP client (DeepSeek, OpenAI, OpenRouter, Ollama, Custom).
import {
  LOCAL_MODEL, API_PRESETS, PROMPT_VERSION,
  lookupGlossaryExact, glossaryNoteFor, buildSystemPrompt, cleanOutput, estimateMaxTokens,
} from './prompt.js';

export { PROMPT_VERSION };

const STALL_TIMEOUT_MS = 120000;

let worker = null;
let workerReady = false;
let seq = 0;
let progressCb = null;
let phaseCb = null;
const activeFetchCtrls = new Set();
let stallTimer = null;
const pending = new Map();

export function onProgress(fn) { progressCb = fn; }
export function onPhase(fn) { phaseCb = fn; }
export function isLocalWorkerReady() { return workerReady && !!worker; }

function clearStallWatch() {
  if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
}

function bumpStallWatch() {
  clearStallWatch();
  if (!pending.size) return;
  stallTimer = setTimeout(() => {
    resetWorker(
      'Local model stalled for 120 s (low disk space can evict browser cache, or WebGPU shader compile timed out). Retry or switch to an API provider in Settings (0 GB disk).'
    );
  }, STALL_TIMEOUT_MS);
}

export function resetWorker(reason = 'worker reset') {
  clearStallWatch();
  workerReady = false;
  if (worker) { worker.terminate(); worker = null; }
  for (const p of pending.values()) p.reject(new Error(reason));
  pending.clear();
}

export function cancelActive(reason = 'Cancelled', { keepWorker = false } = {}) {
  for (const ctrl of activeFetchCtrls) ctrl.abort();
  activeFetchCtrls.clear();
  if (!keepWorker && pending.size) resetWorker(reason);
}

// Bounded concurrent worker pool (used for 5x API concurrency, 1x local WebGPU).
export async function runConcurrentPool(items, concurrency, workerFn, shouldStop = () => false) {
  const limit = Math.max(1, Math.min(concurrency || 1, items.length || 1));
  let cursor = 0;
  let firstErr = null;
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < items.length) {
      if (firstErr || shouldStop()) return;
      const idx = cursor++;
      try {
        await workerFn(items[idx], idx);
      } catch (err) {
        if (!firstErr) firstErr = err;
        return;
      }
    }
  });
  await Promise.all(runners);
  if (firstErr) throw firstErr;
}

function getWorker() {
  if (!worker) {
    workerReady = false;
    worker = new Worker(new URL('./workers/translate.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === 'progress') {
        bumpStallWatch();
        if (progressCb) progressCb(d.p);
        return;
      }
      if (d.type === 'phase') {
        if (d.phase === 'ready') workerReady = true;
        bumpStallWatch();
        if (phaseCb) phaseCb(d);
        return;
      }
      if (d.type === 'token') {
        bumpStallWatch();
        const p = pending.get(d.id);
        if (p?.onToken) p.onToken(d.text);
        return;
      }
      if (d.type === 'fatal') {
        resetWorker(d.error || 'WebGPU translation worker failed');
        return;
      }
      const p = pending.get(d.id);
      if (!p) return;
      pending.delete(d.id);
      if (!pending.size) clearStallWatch();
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

async function translateApi(text, cfg, glossaryNote, signal = null) {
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
    max_tokens: estimateMaxTokens(text),
  };
  const mode = cfg.thinkingMode || preset.thinkingMode;
  if (mode === 'deepseek') body.thinking = { type: 'disabled' };
  else if (mode === 'chat_template') body.chat_template_kwargs = { enable_thinking: false };

  const ctrl = new AbortController();
  const onExtAbort = () => ctrl.abort();
  if (signal) {
    if (signal.aborted) throw new Error('Cancelled');
    signal.addEventListener('abort', onExtAbort, { once: true });
  }
  activeFetchCtrls.add(ctrl);
  let res;
  try {
    res = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    if (e.name === 'AbortError') throw new Error('Cancelled');
    throw new Error(`API network/CORS error (${e.message})`);
  } finally {
    activeFetchCtrls.delete(ctrl);
    if (signal) signal.removeEventListener('abort', onExtAbort);
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`API HTTP ${res.status}: ${errText.slice(0, 160)}`);
  }
  const j = await res.json();
  return cleanOutput(j?.choices?.[0]?.message?.content || '');
}

export async function translateText(text, cfg, glossary = [], { onToken = null, signal = null } = {}) {
  const exact = lookupGlossaryExact(text, glossary);
  if (exact !== null) return exact;

  const glossaryNote = glossaryNoteFor(text, glossary);
  if (cfg.provider === 'api') return translateApi(text, cfg, glossaryNote, signal);

  if (cfg.sourceLang === 'auto') {
    throw new Error('Select a specific Source language in Settings for local TranslateGemma');
  }
  const w = getWorker();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject, onToken });
    bumpStallWatch();
    w.postMessage({
      id,
      text,
      sourceLang: cfg.sourceLang,
      targetLang: cfg.targetLang,
      glossaryNote,
    });
  });
}
