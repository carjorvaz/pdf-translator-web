import {
  LOCAL_MODEL, API_PRESETS, PROMPT_VERSION,
  lookupGlossaryExact, glossaryNoteFor, buildSystemPrompt, cleanOutput, estimateMaxTokens,
  packTranslationBatches, buildBatchPrompt, parseBatchOutput,
} from './prompt.js';

export { PROMPT_VERSION };

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] translator: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

const STALL_TIMEOUT_MS = 120000;
const DEFAULT_API_TIMEOUT_MS = 45000;
const API_MAX_RETRIES = 2;
const MAX_CONFIGURABLE_RETRIES = 8;
const RETRYABLE_STATUSES = new Set([429, 500, 502, 503]);
const MAX_RETRY_DELAY_MS = 10000;
const NUMERIC_RETRY_AFTER_RE = /^[+-]?\d+(?:\.\d+)?$/;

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
  const toReject = [...pending.values()];
  pending.clear();
  invariant(worker === null && !workerReady && pending.size === 0, 'resetWorker failed to clear worker state');
  for (const p of toReject) p.reject(new Error(reason));
}

export function cancelActive(reason = 'Cancelled', { keepWorker = false } = {}) {
  for (const ctrl of activeFetchCtrls) ctrl.abort();
  activeFetchCtrls.clear();
  if (!pending.size) return;
  if (!keepWorker) {
    resetWorker(reason);
    return;
  }
  const ids = [...pending.keys()];
  if (worker) {
    try { worker.postMessage({ type: 'cancel', ids }); } catch {}
  }
  const toReject = [...pending.values()];
  pending.clear();
  clearStallWatch();
  invariant(pending.size === 0, 'cancelActive failed to drain pending requests');
  for (const p of toReject) p.reject(new Error(reason));
}

export async function runConcurrentPool(items, concurrency, workerFn, signalOrShouldStop = null) {
  invariant(typeof workerFn === 'function', 'runConcurrentPool requires a worker function');
  const list = items || [];
  const isSignal = Boolean(
    signalOrShouldStop &&
    typeof signalOrShouldStop === 'object' &&
    'aborted' in signalOrShouldStop
  );
  const extSignal = isSignal ? signalOrShouldStop : null;
  const shouldStop = typeof signalOrShouldStop === 'function'
    ? signalOrShouldStop
    : () => Boolean(extSignal?.aborted);

  if (!list.length || extSignal?.aborted || shouldStop()) return;

  const poolCtrl = new AbortController();
  const poolSignal = poolCtrl.signal;
  const onExtAbort = () => {
    if (!poolCtrl.signal.aborted) poolCtrl.abort(extSignal.reason);
  };
  if (extSignal) {
    extSignal.addEventListener('abort', onExtAbort, { once: true });
  }

  const requested = Number(concurrency);
  const maxConcurrency = Math.max(1, Math.min(requested > 0 ? Math.floor(requested) : 1, list.length));
  invariant(Number.isInteger(maxConcurrency) && maxConcurrency >= 1 && maxConcurrency <= list.length, 'Invalid pool maxConcurrency');
  let cursor = 0;
  let active = 0;
  let dispatched = 0;
  let settled = 0;
  let stoppedEarly = false;
  let firstErr = null;
  const runners = Array.from({ length: maxConcurrency }, async () => {
    while (cursor < list.length) {
      if (firstErr || poolSignal.aborted || shouldStop()) {
        stoppedEarly = true;
        return;
      }
      const idx = cursor++;
      invariant(idx >= 0 && idx < list.length, 'Pool item index out of bounds');
      active++;
      dispatched++;
      invariant(active <= maxConcurrency, 'Pool active count exceeded maxConcurrency');
      try {
        await workerFn(list[idx], idx, poolSignal);
      } catch (err) {
        if (!firstErr) {
          firstErr = err;
          if (!poolCtrl.signal.aborted) poolCtrl.abort(err);
        }
        return;
      } finally {
        active--;
        settled++;
        invariant(active >= 0, 'Pool active count underflow');
        invariant(settled <= dispatched && settled <= list.length, 'Pool settled count out of bounds');
      }
    }
  });
  try {
    await Promise.all(runners);
  } finally {
    if (extSignal) extSignal.removeEventListener('abort', onExtAbort);
  }
  invariant(active === 0, 'Pool exited with active workers');
  invariant(settled === dispatched && settled <= list.length, 'Pool settled count mismatch');
  if (!firstErr && !stoppedEarly) {
    invariant(settled === list.length, 'Pool finished without processing all items');
  }
  if (firstErr) throw firstErr;
}

function getWorker() {
  if (!worker) {
    workerReady = false;
    worker = new Worker(new URL('./workers/translate.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const d = e?.data;
      if (!d || typeof d !== 'object') return;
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

export function parseRetryAfterMs(headerVal, attempt = 0, now = Date.now) {
  const safeAttempt = Number.isFinite(attempt) && attempt >= 0 ? Math.min(10, Math.floor(attempt)) : 0;
  if (headerVal !== null && headerVal !== undefined) {
    const raw = String(headerVal).trim();
    if (raw) {
      if (NUMERIC_RETRY_AFTER_RE.test(raw)) {
        const secs = Number(raw);
        if (Number.isFinite(secs) && secs >= 0) {
          return Math.min(MAX_RETRY_DELAY_MS, Math.round(secs * 1000));
        }
      } else {
        const dateMs = Date.parse(raw);
        if (Number.isFinite(dateMs)) {
          const currentMs = typeof now === 'function' ? Number(now()) : Number(now);
          const baseNow = Number.isFinite(currentMs) ? currentMs : Date.now();
          return Math.max(0, Math.min(MAX_RETRY_DELAY_MS, dateMs - baseNow));
        }
      }
    }
  }
  return Math.min(MAX_RETRY_DELAY_MS, 250 * Math.pow(2, safeAttempt));
}

function abortableDelay(ms, signal, sleepFn = null) {
  if (signal?.aborted) return Promise.reject(new Error('Cancelled'));
  const delayMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  if (typeof sleepFn === 'function') {
    if (!signal) return Promise.resolve(sleepFn(delayMs, null)).then(() => {});
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(new Error('Cancelled'));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve().then(() => sleepFn(delayMs, signal)).then(
        () => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) reject(new Error('Cancelled'));
          else resolve();
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          if (signal.aborted) reject(new Error('Cancelled'));
          else reject(err);
        }
      );
    });
  }
  if (delayMs <= 0) {
    return Promise.resolve().then(() => {
      if (signal?.aborted) throw new Error('Cancelled');
    });
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Cancelled'));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function makeTimeoutError(ms) {
  const err = new Error(`API request timed out after ${ms}ms`);
  err.name = 'TimeoutError';
  return err;
}

function createConcurrencyGate(limit) {
  invariant(Number.isInteger(limit) && limit >= 1, `Invalid concurrency gate limit: ${limit}`);
  let active = 0;
  const waiters = [];
  const acquire = (sig) => {
    if (sig?.aborted) return Promise.reject(new Error('Cancelled'));
    if (active < limit) {
      active++;
      invariant(active <= limit, 'Concurrency gate active count exceeded limit');
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const entry = {
        done: false,
        onAbort: null,
        grant() {
          if (this.done) return false;
          this.done = true;
          if (sig && this.onAbort) sig.removeEventListener('abort', this.onAbort);
          active++;
          invariant(active <= limit, 'Concurrency gate active count exceeded limit');
          resolve();
          return true;
        },
      };
      if (sig) {
        entry.onAbort = () => {
          if (entry.done) return;
          entry.done = true;
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          reject(new Error('Cancelled'));
        };
        sig.addEventListener('abort', entry.onAbort, { once: true });
      }
      waiters.push(entry);
    });
  };
  const release = () => {
    active--;
    invariant(active >= 0, 'Concurrency gate active count underflow');
    while (active < limit && waiters.length > 0) {
      const next = waiters.shift();
      if (next.grant()) break;
    }
  };
  return {
    async run(sig, fn) {
      await acquire(sig);
      try {
        return await fn();
      } finally {
        release();
      }
    },
    assertDrained() {
      invariant(active === 0 && waiters.length === 0, `Concurrency gate leaked state: active=${active} waiters=${waiters.length}`);
    },
  };
}

export async function fetchChat(sys, user, cfg, {
  signal = null,
  timeoutMs,
  maxTokens = 256,
  maxRetries,
  now = Date.now,
  sleep = null,
} = {}) {
  const endpoint = String(cfg?.endpoint || '').trim().replace(/\/+$/, '');
  const model = String(cfg?.model || '').trim();
  if (!endpoint || !model) throw new Error('Set API endpoint and model in Settings');
  const preset = API_PRESETS[cfg.preset] || API_PRESETS.custom;
  const headers = { 'Content-Type': 'application/json' };
  const key = String(cfg.apiKey || '').trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  else if (preset.needsKey) throw new Error(`Enter an API key for ${preset.label} in Settings`);

  const body = {
    model,
    messages: [{ role: 'system', content: sys }, { role: 'user', content: user }],
    temperature: 0,
    max_tokens: maxTokens,
  };
  const mode = cfg.thinkingMode || preset.thinkingMode;
  if (mode === 'deepseek') body.thinking = { type: 'disabled' };
  else if (mode === 'chat_template') body.chat_template_kwargs = { enable_thinking: false };

  const resolvedTimeoutMs = timeoutMs !== undefined ? timeoutMs : (cfg?.timeoutMs ?? DEFAULT_API_TIMEOUT_MS);
  const hasTimeout = typeof resolvedTimeoutMs === 'number' && Number.isFinite(resolvedTimeoutMs) && resolvedTimeoutMs > 0;
  const rawRetries = maxRetries !== undefined ? maxRetries : (cfg?.maxRetries ?? API_MAX_RETRIES);
  const resolvedMaxRetries = Number.isFinite(Number(rawRetries))
    ? Math.max(0, Math.min(MAX_CONFIGURABLE_RETRIES, Math.floor(Number(rawRetries))))
    : API_MAX_RETRIES;
  invariant(
    Number.isInteger(resolvedMaxRetries) && resolvedMaxRetries >= 0 && resolvedMaxRetries <= MAX_CONFIGURABLE_RETRIES,
    `Invalid resolvedMaxRetries: ${resolvedMaxRetries}`
  );

  const ctrl = new AbortController();
  let timedOut = false;
  let timeoutTimer = null;
  const clearRequestTimeout = () => {
    if (timeoutTimer !== null) {
      clearTimeout(timeoutTimer);
      timeoutTimer = null;
    }
  };
  const armRequestTimeout = () => {
    clearRequestTimeout();
    if (!hasTimeout) return;
    timeoutTimer = setTimeout(() => {
      timeoutTimer = null;
      if (!ctrl.signal.aborted) {
        timedOut = true;
        ctrl.abort();
      }
    }, resolvedTimeoutMs);
  };
  const onExtAbort = () => {
    clearRequestTimeout();
    ctrl.abort();
  };
  if (signal) {
    if (signal.aborted) throw new Error('Cancelled');
    signal.addEventListener('abort', onExtAbort, { once: true });
  }
  activeFetchCtrls.add(ctrl);
  const payload = JSON.stringify(body);
  try {
    let res;
    for (let attempt = 0; attempt <= resolvedMaxRetries; attempt++) {
      if (ctrl.signal.aborted) {
        throw timedOut ? makeTimeoutError(resolvedTimeoutMs) : new Error('Cancelled');
      }
      armRequestTimeout();
      try {
        res = await fetch(`${endpoint}/chat/completions`, {
          method: 'POST',
          headers,
          body: payload,
          signal: ctrl.signal,
        });
      } catch (e) {
        clearRequestTimeout();
        if (timedOut) throw makeTimeoutError(resolvedTimeoutMs);
        if (e?.name === 'AbortError' || ctrl.signal.aborted) throw new Error('Cancelled');
        throw new Error(`API network/CORS error (${e.message})`);
      }

      if (RETRYABLE_STATUSES.has(res.status) && attempt < resolvedMaxRetries) {
        const retryAfter = res.headers?.get?.('retry-after');
        await res.text().catch(() => '');
        clearRequestTimeout();
        if (timedOut) throw makeTimeoutError(resolvedTimeoutMs);
        const delayMs = parseRetryAfterMs(retryAfter, attempt, now);
        await abortableDelay(delayMs, ctrl.signal, sleep);
        continue;
      }
      break;
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      clearRequestTimeout();
      if (timedOut) throw makeTimeoutError(resolvedTimeoutMs);
      throw new Error(`API HTTP ${res.status}: ${errText.slice(0, 160)}`);
    }

    let rawBody;
    try {
      rawBody = await res.text();
    } catch (e) {
      clearRequestTimeout();
      if (timedOut) throw makeTimeoutError(resolvedTimeoutMs);
      if (e?.name === 'AbortError' || ctrl.signal.aborted) throw new Error('Cancelled');
      throw new Error(`API response read failed (${e.message})`);
    }
    clearRequestTimeout();
    if (timedOut) throw makeTimeoutError(resolvedTimeoutMs);
    let j;
    try {
      j = JSON.parse(rawBody);
    } catch {
      const snippet = rawBody.replace(/\s+/g, ' ').trim().slice(0, 120);
      throw new Error(`API returned invalid JSON response${snippet ? `: ${snippet}` : ''}`);
    }
    if (!j || typeof j !== 'object') {
      throw new Error('API returned invalid JSON response');
    }
    const choices = j.choices;
    const content = Array.isArray(choices) && choices.length > 0 ? choices[0]?.message?.content : undefined;
    if (typeof content !== 'string') {
      const errMsg = typeof j.error?.message === 'string' ? `: ${j.error.message.slice(0, 120)}` : '';
      throw new Error(`API returned invalid response: missing choices[0].message.content${errMsg}`);
    }
    return content;
  } finally {
    clearRequestTimeout();
    activeFetchCtrls.delete(ctrl);
    if (signal) signal.removeEventListener('abort', onExtAbort);
  }
}

async function translateApi(text, cfg, glossaryNote, opts = {}) {
  const sys = buildSystemPrompt({ sourceLang: cfg.sourceLang, targetLang: cfg.targetLang, glossaryNote });
  const raw = await fetchChat(sys, text, cfg, {
    signal: opts.signal ?? null,
    timeoutMs: opts.timeoutMs,
    maxTokens: estimateMaxTokens(text),
    maxRetries: opts.maxRetries,
    now: opts.now,
    sleep: opts.sleep,
  });
  return cleanOutput(raw);
}

export async function translateText(text, cfg, glossary = [], {
  onToken = null,
  signal = null,
  timeoutMs,
  maxRetries,
  now,
  sleep,
} = {}) {
  const exact = lookupGlossaryExact(text, glossary);
  if (exact !== null) return exact;

  const glossaryNote = glossaryNoteFor(text, glossary);
  if (cfg.provider === 'api') {
    const resolvedTimeoutMs = timeoutMs ?? cfg?.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
    return translateApi(text, cfg, glossaryNote, {
      signal,
      timeoutMs: resolvedTimeoutMs,
      maxRetries,
      now,
      sleep,
    });
  }

  if (cfg.sourceLang === 'auto') {
    throw new Error('Select a specific Source language in Settings for local TranslateGemma');
  }
  if (signal?.aborted) throw new Error('Cancelled');
  const w = getWorker();
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (!pending.has(id)) return;
      pending.delete(id);
      cleanup();
      if (!pending.size) clearStallWatch();
      try { w.postMessage({ type: 'cancel', id }); } catch {}
      reject(new Error('Cancelled'));
    };
    if (signal) {
      if (signal.aborted) { reject(new Error('Cancelled')); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    pending.set(id, {
      resolve: (v) => { cleanup(); resolve(v); },
      reject: (e) => { cleanup(); reject(e); },
      onToken,
    });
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

export async function translateBatch(blocks, cfg, glossary = [], opts = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  if (!list.length) return [];

  const {
    signal = null,
    timeoutMs,
    pageContext = null,
    onBlockDone = null,
    concurrency = 5,
    maxBlocks = 6,
    maxChars = 1400,
    maxRetries,
    now,
    sleep,
  } = opts || {};

  if (signal?.aborted) throw new Error('Cancelled');

  const results = new Array(list.length).fill('');
  const remaining = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (item && typeof item === 'object' && (item.preserve === true || item.hidden === true)) {
      results[i] = '';
      continue;
    }
    const text = typeof item === 'string' ? item : String(item?.text || '');
    const exact = lookupGlossaryExact(text, glossary);
    if (exact !== null) {
      results[i] = exact;
      if (onBlockDone) onBlockDone(i, exact);
    } else {
      remaining.push({ idx: i, text });
    }
  }
  if (!remaining.length) return results;

  const resolvedTimeoutMs = timeoutMs ?? cfg?.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;

  if (cfg?.provider !== 'api') {
    for (const entry of remaining) {
      if (signal?.aborted) throw new Error('Cancelled');
      const tr = await translateText(entry.text, cfg, glossary, { signal, timeoutMs: resolvedTimeoutMs });
      results[entry.idx] = tr;
      if (onBlockDone) onBlockDone(entry.idx, tr);
    }
    return results;
  }

  const batches = packTranslationBatches(remaining, { maxBlocks, maxChars });
  const rawConc = Number(concurrency);
  const poolConc = Math.max(1, Math.floor(Number.isFinite(rawConc) && rawConc !== 0 ? rawConc : 5));
  const gate = createConcurrencyGate(poolConc);

  try {
    await runConcurrentPool(batches, poolConc, async (batch, _batchIdx, poolSignal) => {
      if (poolSignal?.aborted || signal?.aborted) throw new Error('Cancelled');

      if (batch.length === 1) {
        const entry = batch[0];
        const tr = await gate.run(poolSignal, () => translateText(entry.text, cfg, glossary, {
          signal: poolSignal,
          timeoutMs: resolvedTimeoutMs,
          maxRetries,
          now,
          sleep,
        }));
        results[entry.idx] = tr;
        if (onBlockDone) onBlockDone(entry.idx, tr);
        return;
      }

      const combinedText = batch.map((b) => b.text).join('\n');
      const glossaryNote = glossaryNoteFor(combinedText, glossary);
      const { system, user } = buildBatchPrompt(batch, {
        sourceLang: cfg.sourceLang,
        targetLang: cfg.targetLang,
        glossaryNote,
        pageContext,
      });
      const maxTokens = Math.min(
        4096,
        batch.reduce((sum, b) => sum + estimateMaxTokens(b.text), 0) + batch.length * 16
      );
      const raw = await gate.run(poolSignal, () => fetchChat(system, user, cfg, {
        signal: poolSignal,
        timeoutMs: resolvedTimeoutMs,
        maxTokens,
        maxRetries,
        now,
        sleep,
      }));

      const parsed = parseBatchOutput(raw, batch.length);
      const failed = [];
      if (Array.isArray(parsed) && parsed.length === batch.length) {
        for (let k = 0; k < batch.length; k++) {
          const slot = parsed[k];
          if (slot !== null && slot !== undefined) {
            results[batch[k].idx] = slot;
            if (onBlockDone) onBlockDone(batch[k].idx, slot);
          } else {
            failed.push(batch[k]);
          }
        }
      } else {
        failed.push(...batch);
      }

      if (failed.length > 0) {
        if (poolSignal?.aborted || signal?.aborted) throw new Error('Cancelled');
        await runConcurrentPool(failed, poolConc, async (entry, _fi, fbSignal) => {
          if (fbSignal?.aborted || poolSignal?.aborted || signal?.aborted) throw new Error('Cancelled');
          const tr = await gate.run(fbSignal, () => translateText(entry.text, cfg, glossary, {
            signal: fbSignal,
            timeoutMs: resolvedTimeoutMs,
            maxRetries,
            now,
            sleep,
          }));
          results[entry.idx] = tr;
          if (onBlockDone) onBlockDone(entry.idx, tr);
        }, poolSignal);
        if (poolSignal?.aborted || signal?.aborted) throw new Error('Cancelled');
      }
    }, signal);
  } finally {
    gate.assertDrained();
  }

  if (signal?.aborted) throw new Error('Cancelled');
  return results;
}
