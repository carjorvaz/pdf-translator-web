// WebLLM backend: Qwen3.5-2B in MLC form, running in its own worker.
import { MODELS, SYS, cleanOutput } from './prompt.js';

const LIB = 'https://esm.sh/@mlc-ai/web-llm@0.2.88';
let enginePromise = null;
let worker = null;
let progressCb = null;

export function onProgress(fn) { progressCb = fn; }

export function reset() {
  if (worker) { worker.terminate(); worker = null; }
  enginePromise = null;
}

async function getEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const webllm = await import(LIB);
      const spec = MODELS.fast;
      worker = new Worker(new URL('./workers/webllm.worker.js', import.meta.url), { type: 'module' });
      return webllm.CreateWebWorkerMLCEngine(worker, spec.hf, {
        initProgressCallback: (p) => {
          if (progressCb) progressCb({ status: 'progress', text: p.text, progress: p.progress });
        },
      });
    })();
  }
  return enginePromise;
}

export async function translateWebLLM(text) {
  const engine = await getEngine();
  const sys = SYS + (MODELS.fast.noThink ? ' /no_think' : '');
  const r = await engine.chat.completions.create({
    messages: [{ role: 'system', content: sys }, { role: 'user', content: text }],
    temperature: 0,
    max_tokens: 340,
  });
  return cleanOutput(r.choices[0].message.content);
}
