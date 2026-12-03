import { createHash } from 'node:crypto';
import * as backgroundMod from '../../background.js';
import * as promptMod from '../../prompt.js';
import {
  createRng, check, runPart, deepEqual, recordCoverage, createVirtualClock, makeRandomBytes,
} from './shared.mjs';

const ocrMod = await import('../../ocr.js').catch(() => null);
const stateMod = await import('../../state.js').catch(() => null);
const ocrWorkerMod = await import('../../workers/ocr.worker.js').catch(() => null);
const layoutWorkerMod = await import('../../workers/layout.worker.js').catch(() => null);
const translateWorkerMod = await import('../../workers/translate.worker.js').catch(() => null);

async function simulateOcrQueueOnce(createOcrQueue, scheduleSpec, seed) {
  const clock = createVirtualClock();
  const q = createOcrQueue();
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  check(
    q.activeCount() === 0 && q.pendingCount() === 0,
    'ocr.initial-counts-zero',
    `new queue must start idle, got active=${q.activeCount()} pending=${q.pendingCount()}`,
    { seed }
  );

  const waitingHigh = new Map();
  const waitingLow = new Map();
  const inFnViolations = [];
  const recordCheck = (cond, invariant, message, payload) => {
    if (!cond) inFnViolations.push({ invariant, message, payload });
  };
  let enqueueSeqCounter = 0;
  let activeNow = 0;
  let maxActive = 0;
  let maxReportedActive = 0;
  const startOrder = [];
  const records = scheduleSpec.map((t) => ({
    ...t,
    ac: t.abortMode !== 'none' ? new AbortController() : null,
    started: false,
    abortedWhileQueued: false,
    settled: false,
    settledAt: null,
    value: undefined,
    err: null,
    enqueueSeq: null,
  }));

  const taskPromises = [];
  let enqueuedCount = 0;

  for (const rec of records) {
    if (rec.abortMode === 'pre') rec.ac.abort();

    clock.schedule(rec.enqueueAt, () => {
      enqueuedCount++;
      const seq = ++enqueueSeqCounter;
      rec.enqueueSeq = seq;
      const isPreAborted = rec.abortMode === 'pre';
      if (!isPreAborted) {
        if (rec.priority === 'low') waitingLow.set(rec.id, seq);
        else waitingHigh.set(rec.id, seq);
      }

      const validateOnStart = () => {
        rec.started = true;
        waitingHigh.delete(rec.id);
        waitingLow.delete(rec.id);
        startOrder.push({ id: rec.id, priority: rec.priority, at: clock.now });
        activeNow++;
        if (activeNow > maxActive) maxActive = activeNow;
        const repAct = q.activeCount();
        if (repAct > maxReportedActive) maxReportedActive = repAct;
        recordCheck(!rec.abortedWhileQueued, 'ocr.aborted-queued-never-runs', `aborted queued task ${rec.id} executed`, { seed, id: rec.id });
        if (rec.priority === 'low') {
          recordCheck(waitingHigh.size === 0, 'ocr.high-preempts-low', `low task ${rec.id} started while ${waitingHigh.size} high task(s) waited`, { seed, id: rec.id, waitingHigh: [...waitingHigh.keys()] });
        }
        const peerMap = rec.priority === 'low' ? waitingLow : waitingHigh;
        for (const [otherId, otherSeq] of peerMap) {
          recordCheck(otherSeq > rec.enqueueSeq, 'ocr.fifo-within-priority', `task ${rec.id} (seq ${rec.enqueueSeq}) jumped ahead of ${otherId} (seq ${otherSeq})`, { seed, id: rec.id, otherId });
        }
        recordCheck(repAct === 1, 'ocr.serial-active-bound', `activeCount=${repAct} while task ${rec.id} running`, { seed, id: rec.id, repAct });
        recordCheck(q.pendingCount() === waitingHigh.size + waitingLow.size, 'ocr.pending-count-accurate', `pendingCount=${q.pendingCount()} != expected ${waitingHigh.size + waitingLow.size}`, { seed, id: rec.id });
      };

      const fn = rec.syncThrow
        ? () => {
          validateOnStart();
          try {
            throw new Error(`ocr-sync-err-${seed}-${rec.id}`);
          } finally {
            activeNow--;
          }
        }
        : async () => {
          validateOnStart();
          try {
            await clock.sleep(rec.duration);
            if (rec.shouldFail) throw new Error(`ocr-async-err-${seed}-${rec.id}`);
            return `ocr-ok-${seed}-${rec.id}`;
          } finally {
            activeNow--;
          }
        };

      const p = q.enqueue(fn, { priority: rec.priority, signal: rec.ac?.signal }).then(
        (v) => { rec.settled = true; rec.settledAt = clock.now; rec.value = v; },
        (e) => { rec.settled = true; rec.settledAt = clock.now; rec.err = e; }
      );
      taskPromises.push(p);
    });

    if (rec.abortMode === 'mid') {
      clock.schedule(rec.abortAt, () => {
        if (!rec.started && !rec.settled) {
          rec.abortedWhileQueued = true;
          waitingHigh.delete(rec.id);
          waitingLow.delete(rec.id);
        }
        rec.ac.abort();
      });
    }
  }

  let guard = 0;
  try {
    while (enqueuedCount < records.length || records.some((r) => !r.settled)) {
      await new Promise((r) => setImmediate(r));
      if (enqueuedCount === records.length && records.every((r) => r.settled)) break;
      const stepped = clock.stepNext();
      check(stepped, 'ocr.no-deadlock', 'OCR queue wedged with unsettled tasks', {
        seed,
        enqueuedCount,
        total: records.length,
        unsettledIds: records.filter((r) => !r.settled).map((r) => r.id),
      });
      guard++;
      check(guard < 5000, 'ocr.no-livelock', 'OCR queue simulation exceeded 5000 steps', { seed });
    }
    await Promise.all(taskPromises);
    await new Promise((r) => setImmediate(r));

    let sentinelRan = false;
    const sentinelVal = await q.enqueue(async () => {
      sentinelRan = true;
      return `sentinel-${seed}`;
    }, { priority: 'high' });
    check(sentinelRan && sentinelVal === `sentinel-${seed}`, 'ocr.unwedged-after-errors', 'post-wave sentinel task failed to execute', { seed, sentinelRan, sentinelVal });
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  return {
    records,
    startOrder,
    maxActive,
    maxReportedActive,
    finalActive: q.activeCount(),
    finalPending: q.pendingCount(),
    unhandled,
    inFnViolations,
  };
}

export async function runOcrSeed(seed, rng, violations) {
  await runPart(violations, async () => {
    const createOcrQueue = ocrMod?.createOcrQueue;
    check(
      typeof createOcrQueue === 'function',
      'ocr.queue-exported',
      'ocr.js does not export createOcrQueue()',
      { seed }
    );

    const scheduleSpec = [
      { id: 0, enqueueAt: 0, priority: 'high', duration: 22, shouldFail: false, syncThrow: false, abortMode: 'none', abortAt: 0 },
      { id: 1, enqueueAt: 1, priority: 'low', duration: rng.int(4, 10), shouldFail: false, syncThrow: false, abortMode: 'none', abortAt: 0 },
      { id: 2, enqueueAt: 2, priority: 'low', duration: 8, shouldFail: false, syncThrow: false, abortMode: 'mid', abortAt: 6 },
      { id: 3, enqueueAt: 3, priority: 'high', duration: rng.int(3, 9), shouldFail: false, syncThrow: false, abortMode: 'none', abortAt: 0 },
      { id: 4, enqueueAt: 4, priority: rng.pick(['high', 'low']), duration: 5, shouldFail: false, syncThrow: false, abortMode: 'pre', abortAt: 4 },
      { id: 5, enqueueAt: 5, priority: 'high', duration: rng.int(2, 6), shouldFail: true, syncThrow: false, abortMode: 'none', abortAt: 0 },
      { id: 6, enqueueAt: 7, priority: 'low', duration: 3, shouldFail: true, syncThrow: true, abortMode: 'none', abortAt: 0 },
    ];

    const extraCount = rng.int(8, 16);
    for (let k = 0; k < extraCount; k++) {
      const id = scheduleSpec.length;
      const enqueueAt = rng.int(0, 75);
      const priority = rng.pick(['high', 'low']);
      const duration = rng.int(2, 18);
      const roll = rng.next();
      const abortMode = roll < 0.14 ? 'pre' : roll < 0.32 ? 'mid' : 'none';
      const abortAt = abortMode === 'mid' ? enqueueAt + rng.int(1, 14) : enqueueAt;
      const shouldFail = abortMode === 'none' && rng.bool(0.20);
      const syncThrow = shouldFail && rng.bool(0.25);
      scheduleSpec.push({ id, enqueueAt, priority, duration, shouldFail, syncThrow, abortMode, abortAt });
    }

    const sim1 = await simulateOcrQueueOnce(createOcrQueue, scheduleSpec, seed);
    const sim2 = await simulateOcrQueueOnce(createOcrQueue, scheduleSpec, seed);

    if (sim1.inFnViolations.length > 0) {
      const first = sim1.inFnViolations[0];
      check(false, first.invariant, first.message, first.payload);
    }

    check(
      deepEqual(sim1.startOrder, sim2.startOrder),
      'ocr.deterministic-trace',
      'OCR queue produced non-deterministic execution order on identical seed',
      { seed, order1: sim1.startOrder.slice(0, 6), order2: sim2.startOrder.slice(0, 6) }
    );
    check(sim1.unhandled.length === 0, 'ocr.no-unhandled-rejections', `observed ${sim1.unhandled.length} unhandled rejections`, { seed });
    check(sim1.maxActive <= 1 && sim1.maxReportedActive <= 1, 'ocr.max-active-le-one', `observed maxActive=${sim1.maxActive}, maxReportedActive=${sim1.maxReportedActive}`, { seed });
    check(sim1.finalActive === 0 && sim1.finalPending === 0, 'ocr.final-counts-zero', `leaked queue counts: active=${sim1.finalActive} pending=${sim1.finalPending}`, { seed });

    const idx1 = sim1.startOrder.findIndex((x) => x.id === 1);
    const idx3 = sim1.startOrder.findIndex((x) => x.id === 3);
    check(
      idx3 >= 0 && idx1 >= 0 && idx3 < idx1,
      'ocr.high-preempts-low-order',
      `high task #3 (pos ${idx3}) did not preempt low task #1 (pos ${idx1})`,
      { seed, idx3, idx1 }
    );

    for (const r of sim1.records) {
      if (r.abortMode === 'pre') {
        check(!r.started, 'ocr.pre-abort-never-runs', `pre-aborted task ${r.id} executed`, { seed, id: r.id });
        check(r.err !== null && r.err.name === 'AbortError', 'ocr.abort-error-name', `pre-aborted task ${r.id} rejected with ${r.err?.name || 'resolved'}`, { seed, id: r.id, errName: r.err?.name || null });
        check(r.settledAt === r.enqueueAt, 'ocr.pre-abort-immediate-reject', `pre-aborted task ${r.id} settled at t=${r.settledAt}, expected ${r.enqueueAt}`, { seed, id: r.id });
      } else if (r.abortedWhileQueued) {
        check(!r.started, 'ocr.aborted-queued-never-runs', `mid-aborted queued task ${r.id} executed`, { seed, id: r.id });
        check(r.err !== null && r.err.name === 'AbortError', 'ocr.abort-error-name', `mid-aborted queued task ${r.id} rejected with ${r.err?.name || 'resolved'}`, { seed, id: r.id, errName: r.err?.name || null });
        check(r.settledAt === r.abortAt, 'ocr.abort-immediate-reject', `mid-aborted queued task ${r.id} rejected at t=${r.settledAt} instead of abortAt=${r.abortAt}`, { seed, id: r.id, abortAt: r.abortAt, settledAt: r.settledAt });
      } else if (r.abortMode === 'mid') {
        const okAlreadyStarted = r.started && ((r.err === null && r.value === `ocr-ok-${seed}-${r.id}`) || r.err?.name === 'AbortError');
        check(okAlreadyStarted, 'ocr.started-task-abort-clean', `already-started task ${r.id} settled unexpectedly: val=${JSON.stringify(r.value)} err=${r.err?.name}:${r.err?.message}`, { seed, id: r.id });
      } else if (r.shouldFail) {
        const expMsg = r.syncThrow ? `ocr-sync-err-${seed}-${r.id}` : `ocr-async-err-${seed}-${r.id}`;
        check(r.err?.message === expMsg, 'ocr.error-propagated', `task ${r.id} expected "${expMsg}", got "${r.err?.message || 'resolved'}"`, { seed, id: r.id });
      } else {
        check(r.started && r.err === null && r.value === `ocr-ok-${seed}-${r.id}`, 'ocr.result-integrity', `task ${r.id} failed or returned wrong value: ${JSON.stringify(r.value)} err=${r.err?.message}`, { seed, id: r.id });
      }
    }
  });

  await runPart(violations, () => {
    const sanitizeOcrPredictParams = ocrMod?.sanitizeOcrPredictParams;
    check(
      typeof sanitizeOcrPredictParams === 'function',
      'ocr.sanitizeOcrPredictParams-exported',
      'ocr.js does not export sanitizeOcrPredictParams(raw)',
      { seed }
    );

    const r = createRng('ocr:p6-params', seed);
    const SPECS = [
      { key: 'textDetLimitSideLen', valid: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 320 && v <= 4096, genGood: () => r.pick([320, 4096, r.int(480, 2560)]), genBad: () => r.pick([0, -100, 319, 4097, NaN, Infinity, -Infinity, '960', null, undefined, true]) },
      { key: 'textDetBoxThresh', valid: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1, genGood: () => r.pick([1, 0.001, +r.float(0.1, 0.95).toFixed(3)]), genBad: () => r.pick([0, -0.1, 1.01, NaN, Infinity, '0.5', null, false]) },
      { key: 'textDetThresh', valid: (v) => typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1, genGood: () => r.pick([1, 0.01, +r.float(0.1, 0.9).toFixed(3)]), genBad: () => r.pick([0, -0.2, 1.5, NaN, -Infinity, '0.3', {}]) },
      { key: 'textDetUnclipRatio', valid: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 4, genGood: () => r.pick([1, 4, +r.float(1.1, 3.8).toFixed(2)]), genBad: () => r.pick([0.99, 0, -1, 4.01, NaN, Infinity, '1.6', []]) },
      { key: 'textRecScoreThresh', valid: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1, genGood: () => r.pick([0, 1, +r.float(0.1, 0.9).toFixed(3)]), genBad: () => r.pick([-0.01, 1.01, NaN, Infinity, '0.5', null]) },
    ];
    const ALLOWED = new Set(SPECS.map((s) => s.key));

    for (const nonObj of [null, undefined, 0, 42, 'bad', true, []]) {
      const out = sanitizeOcrPredictParams(nonObj);
      check(out && typeof out === 'object' && !Array.isArray(out) && Object.keys(out).length === 0, 'ocr.params-non-object-safe', `non-object ${JSON.stringify(nonObj)} did not return {}`, { seed, nonObj, out });
    }

    const raw = {};
    const expected = {};
    for (const spec of SPECS) {
      const mode = r.int(0, 2);
      if (mode === 0) {
        const v = spec.genGood();
        raw[spec.key] = v;
        expected[spec.key] = v;
      } else if (mode === 1) {
        raw[spec.key] = spec.genBad();
      }
    }
    raw.unknownExtra = 123;
    raw.text_det_thresh = 0.3;
    raw.evilFlag = true;

    const snap = { ...raw };
    const out1 = sanitizeOcrPredictParams(raw);
    const out2 = sanitizeOcrPredictParams(raw);
    const ctx = { seed, raw, expected, out1 };

    check(deepEqual(raw, snap), 'ocr.params-no-mutate', 'sanitizeOcrPredictParams mutated input object', ctx);
    check(deepEqual(out1, out2), 'ocr.params-deterministic', 'sanitizeOcrPredictParams not deterministic', ctx);
    check(out1 && typeof out1 === 'object' && !Array.isArray(out1), 'ocr.params-plain-object', 'sanitizeOcrPredictParams did not return plain object', ctx);
    for (const k of Object.keys(out1)) {
      check(ALLOWED.has(k), 'ocr.params-whitelist-only', `unknown key "${k}" leaked through sanitizeOcrPredictParams`, { ...ctx, leakedKey: k });
    }
    check(deepEqual(out1, expected), 'ocr.params-exact-filtering', `sanitized params mismatch: got ${JSON.stringify(out1)}, expected ${JSON.stringify(expected)}`, ctx);
  });

  await runPart(violations, async () => {
    const OCR_MODEL_CACHE_NAME = ocrMod?.OCR_MODEL_CACHE_NAME;
    const shouldReuseOcrEngine = ocrMod?.shouldReuseOcrEngine;
    const hasCachedOcrModels = ocrMod?.hasCachedOcrModels;
    const createCachedOcrFetch = ocrMod?.createCachedOcrFetch;

    check(
      OCR_MODEL_CACHE_NAME === 'paddleocr-cache-v1' &&
      typeof shouldReuseOcrEngine === 'function' &&
      typeof hasCachedOcrModels === 'function' &&
      typeof createCachedOcrFetch === 'function',
      'ocr.cache-exports-present',
      'ocr.js missing one or more required CacheStorage exports (OCR_MODEL_CACHE_NAME, shouldReuseOcrEngine, hasCachedOcrModels, createCachedOcrFetch)',
      { seed, OCR_MODEL_CACHE_NAME }
    );

    const r = createRng('ocr:cache-fetch', seed);

    const LANG_POOL = ['fr', 'en', 'de', 'es', 'it', 'pt', 'ja', 'zh-CN', 'ko', 'ru', 'ar'];
    for (let i = 0; i < 12; i++) {
      const prev = r.bool(0.18) ? r.pick([null, '', undefined]) : r.pick(LANG_POOL);
      const next = r.bool(0.18) ? r.pick([null, '', undefined]) : r.pick(LANG_POOL);
      const ver = r.pick(['PP-OCRv6', 'PP-OCRv5', 'PP-OCRv4']);
      const got = shouldReuseOcrEngine(prev, next, ver);
      const exp = Boolean(prev && next && (prev === next || ver === 'PP-OCRv6'));
      check(
        got === exp,
        'ocr.engine-reuse-exact',
        `shouldReuseOcrEngine(${JSON.stringify(prev)}, ${JSON.stringify(next)}, ${JSON.stringify(ver)}) returned ${got}, expected ${exp}`,
        { seed, prev, next, ver, got, exp }
      );
    }

    {
      const hasDet = r.bool(0.6);
      const hasRec = r.bool(0.6);
      const urls = [];
      if (hasDet) urls.push(`https://paddle-model-ecology.bj.bcebos.com/paddlex/PP-OCRv6_small_det_${seed}.tar`);
      if (hasRec) urls.push(`https://paddle-model-ecology.bj.bcebos.com/paddlex/PP-OCRv6_small_rec_${seed}.tar`);
      if (r.bool(0.5)) urls.push(`https://cdn.jsdelivr.net/npm/decoy_${seed}.wasm`);
      if (r.bool(0.5)) urls.push(`https://paddle-model-ecology.bj.bcebos.com/paddlex/PP-OCRv5_mobile_det_${seed}.tar`);
      const shuffled = r.shuffle(urls);
      let seenCacheName = null;
      const got = await hasCachedOcrModels(async (name) => {
        seenCacheName = name;
        return { async keys() { return shuffled.map((u) => new Request(u)); } };
      });
      check(
        seenCacheName === OCR_MODEL_CACHE_NAME && got === (hasDet && hasRec),
        'ocr.hasCachedOcrModels-exact',
        `hasCachedOcrModels returned ${got} (cacheName=${seenCacheName}), expected ${hasDet && hasRec}`,
        { seed, hasDet, hasRec, urls: shuffled, got }
      );
      const onThrow = await hasCachedOcrModels(async () => { throw new Error(`cache-err-${seed}`); });
      check(onThrow === false, 'ocr.hasCachedOcrModels-throw-safe', 'hasCachedOcrModels must return false when openCache throws', { seed });

      const hadCaches = Object.prototype.hasOwnProperty.call(globalThis, 'caches');
      const prevCaches = globalThis.caches;
      try {
        if (hadCaches) delete globalThis.caches;
        const noGlobal = await hasCachedOcrModels();
        check(noGlobal === false, 'ocr.hasCachedOcrModels-no-global-caches', 'hasCachedOcrModels() with absent global caches must safely return false', { seed, noGlobal });
      } finally {
        if (hadCaches) globalThis.caches = prevCaches;
      }
    }

    const urlCount = r.int(6, 8);
    const endpoints = [];
    for (let k = 0; k < urlCount; k++) {
      let status;
      let forceQuota = false;
      let isOpaque = false;
      if (k === 0 || k === 1) {
        status = 200;
      } else if (k === 2) {
        status = 200;
        forceQuota = true;
      } else if (k === 3) {
        status = 404;
      } else if (k === 4) {
        status = 503;
      } else if (k === 5) {
        status = 200;
        isOpaque = true;
      } else {
        status = r.pick([200, 200, 404, 503]);
        forceQuota = status === 200 && r.bool(0.35);
      }
      const tag = k === 0 ? 'det' : k === 1 ? 'rec' : k === 5 ? 'opaque' : `shard${k}`;
      const url = `https://paddle-model-ecology.bj.bcebos.com/paddlex/PP-OCRv6_small_${tag}_s${seed}_${k}.tar`;
      const payload = makeRandomBytes(r, r.int(24, 1536));
      const contentType = status === 200 ? r.pick(['application/x-tar', 'application/octet-stream']) : 'text/plain';
      const etag = `"etag-s${seed}-${k}"`;
      endpoints.push({ url, status, payload, contentType, etag, forceQuota, isOpaque });
    }
    const endpointByUrl = new Map(endpoints.map((e) => [e.url, e]));

    const mockStore = new Map();
    const normKey = (req) => (typeof req === 'string' ? req : (req instanceof URL ? req.href : req?.url || ''));
    let injectQuotaNow = false;
    const mockCache = {
      async match(req) {
        const entry = mockStore.get(normKey(req));
        if (!entry) return null;
        return new Response(entry.bytes.slice(), {
          status: entry.status,
          statusText: entry.statusText,
          headers: new Headers(entry.headers),
        });
      },
      async put(req, res) {
        const key = normKey(req);
        if (injectQuotaNow) {
          const err = new Error(`QuotaExceeded for ${key}`);
          err.name = 'QuotaExceededError';
          throw err;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        mockStore.set(key, {
          bytes,
          status: res.status,
          statusText: res.statusText || 'OK',
          headers: [...res.headers.entries()],
        });
      },
      async keys() {
        return [...mockStore.keys()].map((u) => new Request(u));
      },
    };

    let fetchCalls = 0;
    const fetchCountByUrl = new Map();
    const hitLog = [];
    const missLog = [];

    const fetchImpl = async (input, init = {}) => {
      fetchCalls++;
      const url = normKey(input);
      fetchCountByUrl.set(url, (fetchCountByUrl.get(url) || 0) + 1);
      const ep = endpointByUrl.get(url);
      check(Boolean(ep), 'ocr.cache-valid-url', `fetchImpl received unknown URL ${url}`, { seed, url, method: init?.method });
      if (ep.isOpaque) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          type: 'opaque',
          headers: new Headers(),
          async arrayBuffer() {
            return ep.payload.buffer.slice(ep.payload.byteOffset, ep.payload.byteOffset + ep.payload.byteLength);
          },
        };
      }
      return new Response(ep.payload.slice(), {
        status: ep.status,
        statusText: ep.status === 200 ? 'OK' : (ep.status === 404 ? 'Not Found' : 'Service Unavailable'),
        headers: {
          'content-type': ep.contentType,
          'content-length': String(ep.payload.byteLength),
          etag: ep.etag,
        },
      });
    };

    const cachedFetch = createCachedOcrFetch({
      fetchImpl,
      openCache: async (name) => {
        check(name === OCR_MODEL_CACHE_NAME, 'ocr.cache-open-name', `openCache called with "${name}", expected "${OCR_MODEL_CACHE_NAME}"`, { seed, name });
        return mockCache;
      },
      onCacheHit: (u) => hitLog.push(u),
      onCacheMiss: (u) => missLog.push(u),
    });

    const oracleCached = new Set();

    const ops = [
      { ep: endpoints[0], method: 'GET', asUrlObj: false },
      { ep: endpoints[0], method: 'GET', asUrlObj: true },
      { ep: endpoints[0], method: 'POST', asUrlObj: false },
      { ep: endpoints[1], method: 'POST', asUrlObj: false },
      { ep: endpoints[1], method: 'GET', asUrlObj: false },
      { ep: endpoints[1], method: 'GET', asUrlObj: false },
      { ep: endpoints[2], method: 'GET', asUrlObj: false },
      { ep: endpoints[3], method: 'GET', asUrlObj: false },
      { ep: endpoints[3], method: 'GET', asUrlObj: false },
      { ep: endpoints[4], method: 'GET', asUrlObj: false },
      { ep: endpoints[4], method: 'GET', asUrlObj: false },
      { ep: endpoints[5], method: 'GET', asUrlObj: false },
      { ep: endpoints[5], method: 'GET', asUrlObj: false },
    ];
    const extraOps = r.int(12, 20);
    for (let i = 0; i < extraOps; i++) {
      ops.push({
        ep: r.pick(endpoints),
        method: r.bool(0.75) ? 'GET' : 'POST',
        asUrlObj: r.bool(0.25),
      });
    }

    for (let step = 0; step < ops.length; step++) {
      const { ep, method, asUrlObj } = ops[step];
      const input = asUrlObj ? new URL(ep.url) : ep.url;
      const init = method === 'GET' ? (r.bool(0.5) ? undefined : { method: 'GET' }) : { method: 'POST', body: 'x' };
      const fetchBefore = fetchCalls;
      const hitsBefore = hitLog.length;
      const missesBefore = missLog.length;
      const storeKeysBefore = new Set(mockStore.keys());
      const willQuotaFail = method === 'GET' && !oracleCached.has(ep.url) && ep.status === 200 && !ep.isOpaque && (ep.forceQuota || r.bool(0.2));
      injectQuotaNow = willQuotaFail;

      const res = await cachedFetch(input, init);
      injectQuotaNow = false;

      const gotBytes = new Uint8Array(await res.arrayBuffer());
      const ctx = { seed, step, url: ep.url, method, status: ep.status, isOpaque: ep.isOpaque, willQuotaFail };

      check(res.status === ep.status, 'ocr.cache-status-exact', `status mismatch: got ${res.status}, expected ${ep.status}`, ctx);
      check(
        gotBytes.length === ep.payload.length && gotBytes.every((b, idx) => b === ep.payload[idx]),
        'ocr.cache-byte-exact',
        `payload bytes diverged (got ${gotBytes.length}B vs expected ${ep.payload.length}B)`,
        ctx
      );
      if (ep.status === 200 && !ep.isOpaque) {
        check(
          res.headers.get('content-type') === ep.contentType && res.headers.get('etag') === ep.etag,
          'ocr.cache-headers-preserved',
          `headers mismatch: ct=${res.headers.get('content-type')} etag=${res.headers.get('etag')}`,
          ctx
        );
      }

      if (method !== 'GET') {
        check(fetchCalls === fetchBefore + 1, 'ocr.cache-post-bypass', `POST did not invoke fetchImpl (before=${fetchBefore}, after=${fetchCalls})`, ctx);
        check(hitLog.length === hitsBefore && missLog.length === missesBefore, 'ocr.cache-post-no-callbacks', 'POST unexpectedly triggered cache hit/miss callbacks', ctx);
        check(mockStore.size === storeKeysBefore.size && [...mockStore.keys()].every((k) => storeKeysBefore.has(k)), 'ocr.cache-post-never-stores', 'POST mutated CacheStorage entries', ctx);
      } else if (oracleCached.has(ep.url)) {
        check(fetchCalls === fetchBefore, 'ocr.cache-no-dup-fetch', `repeat GET 200 invoked fetchImpl instead of Cache hit (before=${fetchBefore}, after=${fetchCalls})`, ctx);
        check(hitLog.length === hitsBefore + 1 && hitLog.at(-1) === ep.url && missLog.length === missesBefore, 'ocr.cache-hit-callback', 'cache hit did not invoke onCacheHit cleanly', ctx);
      } else {
        check(fetchCalls === fetchBefore + 1, 'ocr.cache-miss-fetches', `cold GET miss did not invoke fetchImpl once`, ctx);
        check(missLog.length === missesBefore + 1 && missLog.at(-1) === ep.url && hitLog.length === hitsBefore, 'ocr.cache-miss-callback', 'cache miss did not invoke onCacheMiss cleanly', ctx);
        if (ep.isOpaque) {
          check(res.type === 'opaque' && !mockStore.has(ep.url), 'ocr.cache-never-cache-opaque', 'opaque response was erroneously cached', ctx);
        } else if (ep.status === 200 && !willQuotaFail) {
          oracleCached.add(ep.url);
          check(mockStore.has(ep.url), 'ocr.cache-stores-200', `GET 200 was not persisted into Cache`, ctx);
        } else if (ep.status !== 200) {
          check(!mockStore.has(ep.url), 'ocr.cache-never-cache-non200', `non-200 status ${ep.status} was erroneously cached`, ctx);
        } else {
          check(!mockStore.has(ep.url), 'ocr.cache-quota-resilient', `QuotaExceededError put should leave key uncached while returning valid Response`, ctx);
        }
      }
    }

    for (const brokenOpen of [async () => null, async () => { throw new Error(`open-fail-${seed}`); }]) {
      const fb = createCachedOcrFetch({ fetchImpl, openCache: brokenOpen });
      const ep = endpoints[0];
      const res = await fb(ep.url);
      const gotBytes = new Uint8Array(await res.arrayBuffer());
      check(
        res.status === 200 && gotBytes.length === ep.payload.length && gotBytes.every((b, idx) => b === ep.payload[idx]),
        'ocr.cache-open-fallback',
        'createCachedOcrFetch did not fall back cleanly when openCache failed/returned null',
        { seed, url: ep.url }
      );
    }
  });

  await runPart(violations, () => {
    const HERON_LABELS = ocrMod?.HERON_LABELS;
    const normalizeHeronLabel = ocrMod?.normalizeHeronLabel;
    const decodeHeronDetections = ocrMod?.decodeHeronDetections;
    check(
      Array.isArray(HERON_LABELS) && HERON_LABELS.length === 17 &&
      typeof normalizeHeronLabel === 'function' &&
      typeof decodeHeronDetections === 'function',
      'ocr.heron-decode-exports',
      'ocr.js missing HERON_LABELS (17), normalizeHeronLabel, or decodeHeronDetections',
      { seed, labelCount: HERON_LABELS?.length }
    );

    const r = createRng('ocr:heron-decode', seed);
    const seps = [' ', '-', '_', '  ', '__', ' - '];
    for (const canon of HERON_LABELS) {
      const sep = r.pick(seps);
      const mutated = canon
        .split(/[\s_-]+/)
        .map((tok, i) => ((i + seed) % 2 === 0 ? tok.toLowerCase() : tok.toUpperCase()))
        .join(sep);
      const padded = r.bool(0.5) ? `  ${mutated} ` : mutated;
      const norm = normalizeHeronLabel(padded);
      check(
        norm === canon,
        'ocr.heron-normalize-label',
        `normalizeHeronLabel(${JSON.stringify(padded)}) returned ${JSON.stringify(norm)}, expected ${JSON.stringify(canon)}`,
        { seed, canon, padded, norm }
      );
    }
    for (const bad of ['', '   ', 'unknown_block', 'Paragraph', null, undefined, 123, {}]) {
      check(
        normalizeHeronLabel(bad) === null,
        'ocr.heron-normalize-label-rejects-unknown',
        `normalizeHeronLabel(${JSON.stringify(bad)}) did not return null`,
        { seed, bad }
      );
    }

    const refSigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
    const refIou = (a, b) => {
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      if (ox <= 0) return 0;
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (oy <= 0) return 0;
      const inter = ox * oy;
      const union = a.w * a.h + b.w * b.h - inter;
      return union > 0 ? inter / union : 0;
    };
    const refDecode = (lData, bData, Q, C, pageW, pageH, opts) => {
      const labels = opts.labels || HERON_LABELS;
      const scoreThresh = opts.scoreThreshold ?? 0.35;
      const iouThresh = opts.iouThreshold ?? 0.55;
      const crossIouThresh = opts.crossClassIouThreshold ?? iouThresh;
      const classAware = Boolean(opts.classAware);
      const maxDet = opts.maxDetections ?? 300;
      const cands = [];
      for (let q = 0; q < Q; q++) {
        const cx = bData[q * 4];
        const cy = bData[q * 4 + 1];
        const bw = bData[q * 4 + 2];
        const bh = bData[q * 4 + 3];
        if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(bw) || !Number.isFinite(bh) || bw <= 0 || bh <= 0) continue;
        const x0 = Math.max(0, Math.min(pageW, (cx - bw * 0.5) * pageW));
        const y0 = Math.max(0, Math.min(pageH, (cy - bh * 0.5) * pageH));
        const x1 = Math.max(0, Math.min(pageW, (cx + bw * 0.5) * pageW));
        const y1 = Math.max(0, Math.min(pageH, (cy + bh * 0.5) * pageH));
        const w = x1 - x0;
        const h = y1 - y0;
        if (!(w > 1e-4 && h > 1e-4)) continue;
        if (!classAware) {
          let bestC = -1;
          let bestP = -1;
          for (let c = 0; c < C; c++) {
            const z = lData[q * C + c];
            if (!Number.isFinite(z)) continue;
            const p = refSigmoid(z);
            if (p > bestP) { bestP = p; bestC = c; }
          }
          if (bestC >= 0 && bestP >= scoreThresh) {
            cands.push({ label: labels[bestC], score: bestP, x: x0, y: y0, w, h });
          }
        } else {
          for (let c = 0; c < C; c++) {
            const z = lData[q * C + c];
            if (!Number.isFinite(z)) continue;
            const p = refSigmoid(z);
            if (p >= scoreThresh) {
              cands.push({ label: labels[c], score: p, x: x0, y: y0, w, h });
            }
          }
        }
      }
      cands.sort((a, b) => (b.score - a.score) || (a.y - b.y) || (a.x - b.x) || a.label.localeCompare(b.label));
      const kept = [];
      for (const cand of cands) {
        if (kept.length >= maxDet) break;
        let dup = false;
        for (const prev of kept) {
          if (classAware && prev.label !== cand.label) continue;
          const th = prev.label === cand.label ? iouThresh : crossIouThresh;
          if (refIou(prev, cand) >= th) { dup = true; break; }
        }
        if (!dup) kept.push(cand);
      }
      return kept.map((k, idx) => ({ id: idx, ...k }));
    };

    const pageW = r.pick([595, 612, 792]);
    const pageH = r.pick([842, 792, 612]);
    const C = 17;
    const Q = r.int(22, 34);
    const logits = new Float32Array(Q * C);
    const boxes = new Float32Array(Q * 4);
    logits.fill(-6);

    const setBox = (q, cx, cy, bw, bh) => {
      boxes[q * 4] = cx;
      boxes[q * 4 + 1] = cy;
      boxes[q * 4 + 2] = bw;
      boxes[q * 4 + 3] = bh;
    };

    setBox(0, 0.22, 0.18, 0.18, 0.12);
    logits[0 * C + 0] = 4.0;
    logits[0 * C + 1] = 3.8;
    logits[0 * C + 2] = 3.7;

    setBox(1, 0.78, 0.18, 0.18, 0.12);
    for (let c = 0; c < C; c++) logits[1 * C + c] = 0.0;

    setBox(2, 0.22, 0.82, 0.18, 0.12);
    logits[2 * C + 6] = 50;
    logits[2 * C + 7] = -50;
    logits[2 * C + 8] = NaN;
    logits[2 * C + 9] = Infinity;
    logits[2 * C + 10] = -Infinity;

    setBox(3, 0.78, 0.82, 0.18, 0.12);
    for (let c = 0; c < C; c++) logits[3 * C + c] = c % 3 === 0 ? -50 : (c % 3 === 1 ? NaN : Infinity);

    setBox(4, -0.05, 0.50, 0.24, 0.14);
    logits[4 * C + 9] = 2.6;
    setBox(5, 1.06, 0.50, 0.24, 0.14);
    logits[5 * C + 10] = 2.4;
    setBox(6, -0.5, -0.5, 0.2, 0.2);
    logits[6 * C + 9] = 5.0;
    setBox(7, 0.5, 0.5, 0, 0.2);
    logits[7 * C + 9] = 5.0;
    setBox(8, 0.5, 0.5, 0.2, -0.1);
    logits[8 * C + 9] = 5.0;
    setBox(9, NaN, 0.5, 0.2, 0.2);
    logits[9 * C + 9] = 5.0;

    for (let q = 10; q < Q; q++) {
      const cluster = q % 3 === 0;
      const cx = cluster ? 0.50 + r.float(-0.02, 0.02) : r.float(-0.15, 1.15);
      const cy = cluster ? 0.50 + r.float(-0.02, 0.02) : r.float(-0.15, 1.15);
      const bw = r.bool(0.08) ? r.pick([0, -0.05, NaN]) : r.float(0.04, 0.35);
      const bh = r.bool(0.08) ? r.pick([0, -0.05, Infinity]) : r.float(0.04, 0.28);
      setBox(q, cx, cy, bw, bh);
      for (let c = 0; c < C; c++) {
        const roll = r.next();
        if (roll < 0.04) logits[q * C + c] = r.pick([50, -50, NaN, Infinity, -Infinity]);
        else if (roll < 0.22) logits[q * C + c] = r.float(-1.5, 4.5);
        else logits[q * C + c] = r.float(-8, -1);
      }
    }

    const snakeId2Label = {};
    for (let i = 0; i < HERON_LABELS.length; i++) {
      snakeId2Label[String(i)] = HERON_LABELS[i].toLowerCase().replace(/[\s-]+/g, '_');
    }

    for (const classAware of [false, true]) {
      const scoreThreshold = 0.35;
      const iouThreshold = +r.float(0.45, 0.65).toFixed(2);
      const crossClassIouThreshold = +r.float(0.50, 0.75).toFixed(2);
      const maxDetections = r.int(8, 25);
      const useTensorWrap = r.bool(0.5);
      const lIn = useTensorWrap ? { data: logits, dims: [1, Q, C] } : logits;
      const bIn = useTensorWrap ? { data: boxes, dims: [1, Q, 4] } : boxes;
      const opts = {
        id2label: r.bool(0.5) ? snakeId2Label : undefined,
        scoreThreshold,
        iouThreshold,
        crossClassIouThreshold,
        classAware,
        maxDetections,
      };
      const got = decodeHeronDetections(lIn, bIn, pageW, pageH, opts);
      const got2 = decodeHeronDetections(lIn, bIn, pageW, pageH, opts);
      const ref = refDecode(logits, boxes, Q, C, pageW, pageH, {
        labels: HERON_LABELS,
        scoreThreshold,
        iouThreshold,
        crossClassIouThreshold,
        classAware,
        maxDetections,
      });
      const ctx = { seed, classAware, scoreThreshold, iouThreshold, crossClassIouThreshold, maxDetections, gotLen: got.length, refLen: ref.length };

      check(deepEqual(got, got2), 'ocr.heron-decode-deterministic', 'decodeHeronDetections not deterministic', ctx);
      check(got.length === ref.length && got.length <= maxDetections, 'ocr.heron-decode-oracle-count', `decoded count ${got.length} != oracle ${ref.length}`, ctx);

      for (let i = 0; i < got.length; i++) {
        const g = got[i];
        const e = ref[i];
        check(
          g.id === i && g.label === e.label &&
          Math.abs(g.score - e.score) <= 1e-9 &&
          Math.abs(g.x - e.x) <= 1e-6 && Math.abs(g.y - e.y) <= 1e-6 &&
          Math.abs(g.w - e.w) <= 1e-6 && Math.abs(g.h - e.h) <= 1e-6,
          'ocr.heron-decode-oracle-exact',
          `detection #${i} diverged from sigmoid+NMS reference oracle: got=${JSON.stringify(g)} ref=${JSON.stringify(e)}`,
          { ...ctx, i, g, e }
        );
        check(
          Number.isFinite(g.score) && g.score >= scoreThreshold && g.score <= 1 &&
          g.x >= 0 && g.y >= 0 && g.w > 0 && g.h > 0 &&
          g.x + g.w <= pageW + 1e-6 && g.y + g.h <= pageH + 1e-6,
          'ocr.heron-decode-clamped-bounds',
          `detection #${i} violated [0,${pageW}]x[0,${pageH}] or score bounds`,
          { ...ctx, i, g }
        );
        if (i > 0) {
          check(
            got[i - 1].score >= g.score - 1e-12,
            'ocr.heron-decode-descending-score',
            `scores not descending at ${i}: ${got[i - 1].score} < ${g.score}`,
            { ...ctx, i }
          );
        }
        for (let j = i + 1; j < got.length; j++) {
          const h = got[j];
          if (classAware && g.label !== h.label) continue;
          const lim = g.label === h.label ? iouThreshold : crossClassIouThreshold;
          const iou = refIou(g, h);
          check(
            iou < lim + 1e-9,
            'ocr.heron-decode-nms-iou-bound',
            `kept pair (${i},${j}) IoU ${iou.toFixed(4)} >= threshold ${lim}`,
            { ...ctx, i, j, iou, lim }
          );
        }
      }
    }

    const sigOnly = decodeHeronDetections(logits.subarray(0, 4 * C), boxes.subarray(0, 4 * 4), pageW, pageH, {
      scoreThreshold: 0.35,
      iouThreshold: 0.55,
      maxDetections: 10,
    });
    const q0Det = sigOnly.find((d) => d.label === 'Caption');
    const q1Det = sigOnly.find((d) => Math.abs(d.score - 0.5) < 1e-9);
    const q2Det = sigOnly.find((d) => d.label === 'Picture');
    check(
      Boolean(q0Det) && Math.abs(q0Det.score - refSigmoid(4.0)) < 1e-7 &&
      Boolean(q1Det) &&
      Boolean(q2Det) && q2Det.score === 1 &&
      sigOnly.length === 3,
      'ocr.heron-decode-sigmoid-not-softmax',
      `sigmoid-vs-softmax or extreme ±50/NaN check failed: ${JSON.stringify(sigOnly)}`,
      { seed, sigOnly }
    );

    check(
      decodeHeronDetections(null, boxes, pageW, pageH).length === 0 &&
      decodeHeronDetections(new Float32Array(0), new Float32Array(0), pageW, pageH).length === 0,
      'ocr.heron-decode-empty-safe',
      'decodeHeronDetections did not return [] on empty/null tensors',
      { seed }
    );
    let badDimsThrew = false;
    try { decodeHeronDetections(logits, boxes, 0, pageH); } catch { badDimsThrew = true; }
    check(badDimsThrew, 'ocr.heron-decode-invalid-page-throws', 'decodeHeronDetections accepted pageW=0', { seed });
  });

  await runPart(violations, async () => {
    const HERON_MODEL_CACHE_NAME = ocrMod?.HERON_MODEL_CACHE_NAME;
    const HERON_MODEL_BASE_URL = ocrMod?.HERON_MODEL_BASE_URL;
    const shouldReuseLayoutEngine = ocrMod?.shouldReuseLayoutEngine;
    const hasCachedLayoutModels = ocrMod?.hasCachedLayoutModels;
    const createCachedLayoutFetch = ocrMod?.createCachedLayoutFetch;
    const detectLayoutRegions = ocrMod?.detectLayoutRegions;
    check(
      HERON_MODEL_CACHE_NAME === 'layout-model-cache-v1' &&
      typeof HERON_MODEL_BASE_URL === 'string' &&
      typeof shouldReuseLayoutEngine === 'function' &&
      typeof hasCachedLayoutModels === 'function' &&
      typeof createCachedLayoutFetch === 'function' &&
      typeof detectLayoutRegions === 'function',
      'ocr.heron-cache-exports',
      'ocr.js missing Heron layout cache or detectLayoutRegions exports',
      { seed, HERON_MODEL_CACHE_NAME }
    );

    const r = createRng('ocr:heron-cache-detect', seed);
    const baseUrls = [HERON_MODEL_BASE_URL, 'https://example.invalid/heron-alt'];
    const backends = ['auto', 'webgpu', 'wasm', undefined];
    for (let i = 0; i < 16; i++) {
      const hasSession = r.bool(0.75);
      const st = r.bool(0.15)
        ? null
        : {
          session: hasSession ? {} : null,
          modelBaseUrl: r.pick(baseUrls),
          backend: r.pick(['webgpu', 'wasm']),
        };
      const opts = {
        forceReload: r.bool(0.2),
        modelBaseUrl: r.bool(0.5) ? r.pick(baseUrls) : undefined,
        backend: r.pick(backends),
      };
      const got = shouldReuseLayoutEngine(st, opts);
      const wantBase = String(opts.modelBaseUrl || HERON_MODEL_BASE_URL);
      const haveBase = String(st?.modelBaseUrl || HERON_MODEL_BASE_URL);
      const exp = Boolean(
        st && st.session && !opts.forceReload &&
        wantBase === haveBase &&
        !(opts.backend && opts.backend !== 'auto' && st.backend !== opts.backend)
      );
      check(
        got === exp,
        'ocr.heron-reuse-engine-exact',
        `shouldReuseLayoutEngine mismatch: got ${got}, expected ${exp}`,
        { seed, st, opts, got, exp }
      );
    }

    {
      const hasOnnx = r.bool(0.6);
      const keysList = ['https://huggingface.co/docling/config.json', 'https://huggingface.co/docling/model.onnx.bak'];
      if (hasOnnx) {
        keysList.push(r.bool(0.5)
          ? `https://huggingface.co/docling/model.onnx?rev=${seed}`
          : 'https://huggingface.co/docling/model.onnx');
      }
      const fakeCache = {
        async match() { return null; },
        async keys() { return keysList.map((u) => new Request(u)); },
      };
      let seenName = null;
      const viaStorage = await hasCachedLayoutModels({
        async open(name) { seenName = name; return fakeCache; },
      });
      const viaDirect = await hasCachedLayoutModels(fakeCache);
      const viaThrow = await hasCachedLayoutModels(async () => { throw new Error('cache-down'); });
      check(
        seenName === HERON_MODEL_CACHE_NAME && viaStorage === hasOnnx && viaDirect === hasOnnx && viaThrow === false,
        'ocr.heron-hasCachedLayoutModels-exact',
        `hasCachedLayoutModels mismatch: storage=${viaStorage} direct=${viaDirect} throw=${viaThrow} exp=${hasOnnx}`,
        { seed, seenName, hasOnnx }
      );
    }

    const layoutStore = new Map();
    const normUrl = (req) => (typeof req === 'string' ? req : (req instanceof URL ? req.href : req?.url || ''));
    let forceLayoutQuota = false;
    const layoutCache = {
      async match(req) {
        const e = layoutStore.get(normUrl(req));
        if (!e) return null;
        return new Response(e.bytes.slice(), { status: 200, statusText: 'OK', headers: new Headers(e.headers) });
      },
      async put(req, res) {
        if (forceLayoutQuota) {
          const err = new Error('QuotaExceeded');
          err.name = 'QuotaExceededError';
          throw err;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        layoutStore.set(normUrl(req), { bytes, headers: [...res.headers.entries()] });
      },
      async keys() { return [...layoutStore.keys()].map((u) => new Request(u)); },
    };

    const modelUrl = `${HERON_MODEL_BASE_URL}/model.onnx?seed=${seed}`;
    const opaqueUrl = `${HERON_MODEL_BASE_URL}/opaque_${seed}.bin`;
    const errUrl = `${HERON_MODEL_BASE_URL}/missing_${seed}.json`;
    const abortUrl = `${HERON_MODEL_BASE_URL}/abort_${seed}.onnx`;
    const quotaUrl = `${HERON_MODEL_BASE_URL}/quota_${seed}.onnx`;
    const modelBytes = makeRandomBytes(r, r.int(90, 240));
    const opaqueBytes = makeRandomBytes(r, 48);
    const abortBytes = makeRandomBytes(r, 96);

    let netCalls = 0;
    const hits = [];
    const misses = [];
    const progressEvents = [];
    const abortCtrl = new AbortController();

    const makeStreamedResponse = (bytes) => {
      const c1 = Math.floor(bytes.length / 3);
      const c2 = Math.floor((bytes.length * 2) / 3);
      const parts = [bytes.subarray(0, c1), bytes.subarray(c1, c2), bytes.subarray(c2)];
      let idx = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (idx < parts.length) controller.enqueue(parts[idx++].slice());
          else controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) },
      });
    };

    const layoutFetch = createCachedLayoutFetch({
      cacheStorage: {
        async open(name) {
          check(name === HERON_MODEL_CACHE_NAME, 'ocr.heron-cache-name', `unexpected cache name ${name}`, { seed, name });
          return layoutCache;
        },
      },
      onCacheHit: (u) => hits.push(u),
      onCacheMiss: (u) => misses.push(u),
      onProgress: (info) => {
        progressEvents.push(info);
        if (info.url === abortUrl && info.loaded > 0 && !abortCtrl.signal.aborted) {
          abortCtrl.abort();
        }
      },
      fetchImpl: async (input) => {
        netCalls++;
        const u = normUrl(input);
        if (u === modelUrl || u === quotaUrl) return makeStreamedResponse(modelBytes);
        if (u === abortUrl) return makeStreamedResponse(abortBytes);
        if (u === opaqueUrl) {
          return {
            ok: true,
            status: 200,
            statusText: 'OK',
            type: 'opaque',
            headers: new Headers(),
            async arrayBuffer() { return opaqueBytes.slice().buffer; },
          };
        }
        return new Response('missing', { status: 404, statusText: 'Not Found' });
      },
    });

    const r1 = await layoutFetch(modelUrl);
    const b1 = new Uint8Array(await r1.arrayBuffer());
    const r2 = await layoutFetch(modelUrl);
    const b2 = new Uint8Array(await r2.arrayBuffer());
    const modelProg = progressEvents.filter((p) => p.url === modelUrl);
    check(
      netCalls === 1 && hits.length === 1 && misses.length === 1 &&
      deepEqual(b1, modelBytes) && deepEqual(b2, modelBytes) &&
      modelProg.length >= 2 && modelProg.at(-1).loaded === modelBytes.length && modelProg.at(-1).total === modelBytes.length,
      'ocr.heron-cached-fetch-stream-and-hit',
      `cached layout fetch stream/hit check failed (netCalls=${netCalls}, hits=${hits.length}, prog=${modelProg.length})`,
      { seed, netCalls, hits: hits.length, misses: misses.length, progLen: modelProg.length }
    );
    check(await hasCachedLayoutModels(layoutCache) === true, 'ocr.heron-cache-populated-detected', 'hasCachedLayoutModels false after caching model.onnx', { seed });

    const opq1 = await layoutFetch(opaqueUrl);
    const opq2 = await layoutFetch(opaqueUrl);
    check(
      opq1.type === 'opaque' && opq2.type === 'opaque' && !layoutStore.has(opaqueUrl) && netCalls === 3,
      'ocr.heron-cached-fetch-opaque-uncached',
      `opaque response was cached or skipped network (netCalls=${netCalls}, stored=${layoutStore.has(opaqueUrl)})`,
      { seed, netCalls }
    );

    const r404 = await layoutFetch(errUrl);
    check(r404.status === 404 && !layoutStore.has(errUrl), 'ocr.heron-cached-fetch-non200-uncached', '404 response was cached', { seed });

    forceLayoutQuota = true;
    const rQuota = await layoutFetch(quotaUrl);
    forceLayoutQuota = false;
    const bQuota = new Uint8Array(await rQuota.arrayBuffer());
    check(
      rQuota.status === 200 && deepEqual(bQuota, modelBytes) && !layoutStore.has(quotaUrl),
      'ocr.heron-cached-fetch-quota-resilient',
      'QuotaExceededError broke createCachedLayoutFetch',
      { seed }
    );

    const rPost = await layoutFetch(modelUrl, { method: 'POST', body: 'x' });
    check(rPost.status === 200 && netCalls === 6, 'ocr.heron-cached-fetch-post-bypass', 'POST did not bypass layout cache', { seed, netCalls });

    let streamAbortedName = null;
    try {
      await layoutFetch(abortUrl, { signal: abortCtrl.signal });
    } catch (err) {
      streamAbortedName = err?.name || 'Error';
    }
    check(
      streamAbortedName === 'AbortError' && !layoutStore.has(abortUrl),
      'ocr.heron-cached-fetch-stream-abort',
      `mid-stream abort failed: errName=${streamAbortedName}, cached=${layoutStore.has(abortUrl)}`,
      { seed, streamAbortedName }
    );

    const imgW = 24;
    const imgH = 18;
    const imgData = makeRandomBytes(r, imgW * imgH * 4);
    const mockCanvas = r.bool(0.5)
      ? { data: imgData, width: imgW, height: imgH }
      : { width: imgW, height: imgH, getContext: () => ({ getImageData: () => ({ data: imgData }) }) };
    const pageW = 595;
    const pageH = 842;

    let sawPrep = null;
    const arrRegions = await detectLayoutRegions(mockCanvas, pageW, pageH, {
      scoreThreshold: 0.40,
      preprocessOpts: { targetW: 16, targetH: 16, dtype: 'float32' },
      detector: async (payload) => {
        sawPrep = payload;
        return [
          { label: 'section_header', score: 0.91, x: -12, y: 40, w: 220, h: 24 },
          { label: 'Picture', score: 0.96, x: 500, y: 780, w: 150, h: 100 },
          { label: 'Text', score: 0.25, x: 40, y: 100, w: 200, h: 40 },
          { label: 'Table', score: 0.85, x: 10, y: 10, w: 0, h: 50 },
          { label: 'Code', score: 0.85, x: NaN, y: 10, w: 80, h: 20 },
        ];
      },
    });
    const expPrep = backgroundMod.preprocessForLayout(imgData, imgW, imgH, { targetW: 16, targetH: 16, dtype: 'float32' });
    check(
      sawPrep && deepEqual(sawPrep.dims, [1, 3, 16, 16]) && deepEqual(sawPrep.tensor, expPrep.tensor) &&
      sawPrep.imgW === imgW && sawPrep.imgH === imgH && sawPrep.pageW === pageW && sawPrep.pageH === pageH,
      'ocr.heron-detect-passes-preprocessed-tensor',
      'detectLayoutRegions did not pass exact preprocessForLayout tensor/dims to detector',
      { seed, dims: sawPrep?.dims }
    );
    check(
      arrRegions.length === 2 &&
      arrRegions[0].id === 0 && arrRegions[0].label === 'Picture' && arrRegions[0].x === 500 && arrRegions[0].w === 95 && arrRegions[0].h === 62 &&
      arrRegions[1].id === 1 && arrRegions[1].label === 'Section-header' && arrRegions[1].x === 0 && arrRegions[1].w === 208,
      'ocr.heron-detect-array-sanitized-clamped',
      `detectLayoutRegions array sanitization mismatch: ${JSON.stringify(arrRegions)}`,
      { seed, arrRegions }
    );

    const rawLogits = new Float32Array(2 * 17).fill(-5);
    rawLogits[0 * 17 + 9] = 3.2;
    rawLogits[1 * 17 + 2] = 2.5;
    const rawBoxes = new Float32Array([0.3, 0.3, 0.4, 0.2, 0.7, 0.7, 0.3, 0.15]);
    const useSnakeBoxes = r.bool(0.5);
    const decodedViaDetector = await detectLayoutRegions(mockCanvas, pageW, pageH, {
      scoreThreshold: 0.35,
      iouThreshold: 0.55,
      skipPreprocess: true,
      detector: (payload) => {
        check(payload.tensor === null && payload.dims === null, 'ocr.heron-detect-skip-preprocess', 'skipPreprocess did not skip tensor prep', { seed });
        return useSnakeBoxes
          ? { logits: { data: rawLogits, dims: [1, 2, 17] }, pred_boxes: { data: rawBoxes, dims: [1, 2, 4] } }
          : { logits: rawLogits, predBoxes: rawBoxes };
      },
    });
    const decodedDirect = ocrMod.decodeHeronDetections(rawLogits, rawBoxes, pageW, pageH, { scoreThreshold: 0.35, iouThreshold: 0.55 });
    check(
      deepEqual(decodedViaDetector, decodedDirect) && decodedViaDetector.length === 2,
      'ocr.heron-detect-raw-logits-parity',
      'detectLayoutRegions raw { logits, predBoxes } diverged from decodeHeronDetections',
      { seed, decodedViaDetector, decodedDirect }
    );

    const preAborted = new AbortController();
    preAborted.abort();
    let preAbortRan = false;
    let preAbortErr = null;
    try {
      await detectLayoutRegions(mockCanvas, pageW, pageH, {
        signal: preAborted.signal,
        skipPreprocess: true,
        detector: () => { preAbortRan = true; return []; },
      });
    } catch (err) {
      preAbortErr = err?.name || 'Error';
    }
    check(
      !preAbortRan && preAbortErr === 'AbortError',
      'ocr.heron-detect-pre-abort',
      `pre-aborted detectLayoutRegions ran=${preAbortRan} err=${preAbortErr}`,
      { seed, preAbortRan, preAbortErr }
    );

    const midAborted = new AbortController();
    let midAbortErr = null;
    try {
      await detectLayoutRegions(mockCanvas, pageW, pageH, {
        signal: midAborted.signal,
        skipPreprocess: true,
        detector: async () => {
          midAborted.abort();
          return [{ label: 'Text', score: 0.9, x: 10, y: 10, w: 100, h: 20 }];
        },
      });
    } catch (err) {
      midAbortErr = err?.name || 'Error';
    }
    check(
      midAbortErr === 'AbortError',
      'ocr.heron-detect-mid-abort',
      `mid-aborted detectLayoutRegions resolved or threw ${midAbortErr} instead of AbortError`,
      { seed, midAbortErr }
    );
  });

  await runPart(violations, async () => {
    const HERON_LABELS = ocrMod?.HERON_LABELS;
    const decodeHeronPostprocessedDetections = ocrMod?.decodeHeronPostprocessedDetections;
    const decodeHeronDetections = ocrMod?.decodeHeronDetections;
    const detectLayoutRegions = ocrMod?.detectLayoutRegions;
    check(
      Array.isArray(HERON_LABELS) && HERON_LABELS.length === 17 &&
      typeof decodeHeronPostprocessedDetections === 'function' &&
      typeof decodeHeronDetections === 'function' &&
      typeof detectLayoutRegions === 'function',
      'ocr.heron-postprocessed-exports',
      'ocr.js missing decodeHeronPostprocessedDetections, decodeHeronDetections, or detectLayoutRegions',
      { seed }
    );

    const r = createRng('ocr:heron-postprocessed', seed);
    const refIou = (a, b) => {
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      if (ox <= 0) return 0;
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (oy <= 0) return 0;
      const inter = ox * oy;
      const union = a.w * a.h + b.w * b.h - inter;
      return union > 0 ? inter / union : 0;
    };

    const refDecodePost = (lData, bData, sData, Q, srcW, srcH, pageW, pageH, opts) => {
      const scoreThresh = opts.scoreThreshold ?? 0.35;
      const iouThresh = opts.iouThreshold ?? 0.55;
      const crossIouThresh = opts.crossClassIouThreshold === false || opts.crossClassIouThreshold === null
        ? Infinity
        : (opts.crossClassIouThreshold ?? 0.70);
      const classAware = Boolean(opts.classAware);
      const maxDet = opts.maxDetections ?? 300;
      const sx = pageW / srcW;
      const sy = pageH / srcH;
      const cands = [];

      for (let q = 0; q < Q; q++) {
        const sc = Number(sData[q]);
        if (!Number.isFinite(sc) || sc < 0 || sc > 1 || sc < scoreThresh) continue;
        const rl = lData[q];
        let cid = -1;
        if (typeof rl === 'bigint') {
          if (rl >= 0n && rl < 256n) cid = Number(rl);
        } else if (typeof rl === 'number' && Number.isInteger(rl) && rl >= 0 && rl < 256) {
          cid = rl;
        }
        if (cid < 0) continue;
        const rx0 = Number(bData[q * 4]);
        const ry0 = Number(bData[q * 4 + 1]);
        const rx1 = Number(bData[q * 4 + 2]);
        const ry1 = Number(bData[q * 4 + 3]);
        if (!Number.isFinite(rx0) || !Number.isFinite(ry0) || !Number.isFinite(rx1) || !Number.isFinite(ry1)) continue;
        if (!(rx1 > rx0 && ry1 > ry0)) continue;
        const x0 = Math.max(0, Math.min(pageW, rx0 * sx));
        const y0 = Math.max(0, Math.min(pageH, ry0 * sy));
        const x1 = Math.max(0, Math.min(pageW, rx1 * sx));
        const y1 = Math.max(0, Math.min(pageH, ry1 * sy));
        const w = x1 - x0;
        const h = y1 - y0;
        if (!(w > 1e-4 && h > 1e-4)) continue;
        const label = HERON_LABELS[cid] || `Class-${cid}`;
        cands.push({ label, score: sc, x: x0, y: y0, w, h });
      }

      cands.sort((a, b) => (b.score - a.score) || (a.y - b.y) || (a.x - b.x) || a.label.localeCompare(b.label));
      const kept = [];
      for (const cand of cands) {
        if (kept.length >= maxDet) break;
        let dup = false;
        for (const prev of kept) {
          if (classAware && prev.label !== cand.label) continue;
          const lim = prev.label === cand.label ? iouThresh : crossIouThresh;
          if (lim <= 1 && refIou(prev, cand) >= lim) { dup = true; break; }
        }
        if (!dup) kept.push(cand);
      }
      return kept.map((k, idx) => ({ id: idx, ...k }));
    };

    const [srcW, srcH] = r.pick([[900, 1274], [1274, 900], [640, 640], [1080, 1520], [800, 1040]]);
    const [pageW, pageH] = r.pick([[595.28, 841.89], [612, 792], [792, 612], [841.89, 595.28]]);
    const Q = r.int(28, 40);
    const labelsBig = new BigInt64Array(Q);
    const labelsInt = new Int32Array(Q);
    const boxes = new Float32Array(Q * 4);
    const scores = new Float32Array(Q);

    const setEntry = (q, cid, x0, y0, x1, y1, sc) => {
      labelsBig[q] = BigInt(cid);
      labelsInt[q] = cid;
      boxes[q * 4] = x0;
      boxes[q * 4 + 1] = y0;
      boxes[q * 4 + 2] = x1;
      boxes[q * 4 + 3] = y1;
      scores[q] = sc;
    };

    const hdrX0 = srcW * 0.10;
    const hdrY0 = srcH * 0.05;
    const hdrX1 = srcW * 0.62;
    const hdrY1 = srcH * 0.095;
    setEntry(0, 7, hdrX0, hdrY0, hdrX1, hdrY1, 0.91);
    setEntry(1, 10, hdrX0 + 1.2, hdrY0 + 0.8, hdrX1 - 1.5, hdrY1 - 0.6, 0.42);
    setEntry(2, 9, srcW * 0.12, srcH * 0.44, srcW * 0.56, srcH * 0.56, 0.94);
    setEntry(3, 9, srcW * 0.125, srcH * 0.445, srcW * 0.555, srcH * 0.558, 0.71);
    setEntry(4, 6, -8.5, -4.2, srcW * 0.30, srcH * 0.16, 0.86);
    setEntry(5, 0, srcW * 0.72, srcH * 0.84, srcW + 14.3, srcH + 11.7, 0.82);
    setEntry(6, 9, -90, -60, -5, -2, 0.95);
    setEntry(7, 9, srcW * 0.60, srcH * 0.20, srcW * 0.40, srcH * 0.30, 0.95);
    setEntry(8, 9, srcW * 0.40, srcH * 0.35, srcW * 0.60, srcH * 0.25, 0.95);
    setEntry(9, 8, srcW * 0.20, srcH * 0.20, srcW * 0.20, srcH * 0.35, 0.95);
    setEntry(10, 12, NaN, srcH * 0.20, srcW * 0.45, srcH * 0.30, 0.95);
    setEntry(11, 9, -12, -8, srcW + 15, srcH + 12, 0.12);
    setEntry(12, 9, srcW * 0.20, srcH * 0.60, srcW * 0.40, srcH * 0.68, r.pick([1.25, -0.05, NaN]));
    setEntry(13, r.pick([-1, 300]), srcW * 0.20, srcH * 0.70, srcW * 0.40, srcH * 0.76, 0.92);

    for (let q = 14; q < Q; q++) {
      const cid = r.bool(0.08) ? r.pick([-2, 260]) : r.int(0, 16);
      const cluster = q % 4 === 0;
      const x0 = cluster ? srcW * 0.42 + r.float(-6, 6) : r.float(-20, srcW * 0.95);
      const y0 = cluster ? srcH * 0.28 + r.float(-6, 6) : r.float(-20, srcH * 0.95);
      const bw = r.bool(0.08) ? r.pick([0, -15, NaN]) : r.float(srcW * 0.04, srcW * 0.36);
      const bh = r.bool(0.08) ? r.pick([0, -10, Infinity]) : r.float(srcH * 0.03, srcH * 0.26);
      const sc = r.bool(0.06) ? r.pick([-0.2, 1.3, NaN]) : r.float(0.05, 0.99);
      setEntry(q, cid, x0, y0, x0 + bw, y0 + bh, sc);
    }

    const snakeId2Label = {};
    for (let i = 0; i < HERON_LABELS.length; i++) {
      snakeId2Label[String(i)] = HERON_LABELS[i].toLowerCase().replace(/[\s-]+/g, '_');
    }

    const configs = [
      { tag: 'big-default-nms', useBig: true, classAware: false, crossClassIouThreshold: undefined, useOrigSizes: true },
      { tag: 'int-cross-off', useBig: false, classAware: false, crossClassIouThreshold: false, useOrigSizes: false },
      { tag: 'big-class-aware', useBig: true, classAware: true, crossClassIouThreshold: 0.70, useOrigSizes: r.bool(0.5) },
    ];

    for (const cfg of configs) {
      const scoreThreshold = 0.35;
      const iouThreshold = +r.float(0.45, 0.62).toFixed(2);
      const maxDetections = r.int(10, 28);
      const lRaw = cfg.useBig ? labelsBig : labelsInt;
      const wrap = r.bool(0.5);
      const lIn = wrap ? { data: lRaw, dims: [1, Q] } : lRaw;
      const bIn = wrap ? { data: boxes, dims: [1, Q, 4] } : boxes;
      const sIn = wrap ? { data: scores, dims: [1, Q] } : scores;
      const opts = {
        id2label: r.bool(0.5) ? snakeId2Label : undefined,
        scoreThreshold,
        iouThreshold,
        crossClassIouThreshold: cfg.crossClassIouThreshold,
        classAware: cfg.classAware,
        maxDetections,
      };
      if (cfg.useOrigSizes) {
        if (r.bool(0.5)) opts.origTargetSizes = BigInt64Array.from([BigInt(srcW), BigInt(srcH)]);
        else opts.orig_target_sizes = [srcW, srcH];
      } else {
        opts.srcW = srcW;
        opts.srcH = srcH;
      }

      const got = decodeHeronPostprocessedDetections(lIn, bIn, sIn, pageW, pageH, opts);
      const got2 = decodeHeronPostprocessedDetections(lIn, bIn, sIn, pageW, pageH, opts);
      const ref = refDecodePost(lRaw, boxes, scores, Q, srcW, srcH, pageW, pageH, {
        scoreThreshold,
        iouThreshold,
        crossClassIouThreshold: cfg.crossClassIouThreshold,
        classAware: cfg.classAware,
        maxDetections,
      });
      const ctx = { seed, tag: cfg.tag, srcW, srcH, pageW, pageH, gotLen: got.length, refLen: ref.length };

      check(deepEqual(got, got2), 'ocr.heron-post-deterministic', 'decodeHeronPostprocessedDetections not deterministic', ctx);
      check(got.length === ref.length && got.length <= maxDetections, 'ocr.heron-post-oracle-count', `postprocessed count ${got.length} != oracle ${ref.length}`, ctx);

      const effCross = cfg.crossClassIouThreshold === false ? Infinity : (cfg.crossClassIouThreshold ?? 0.70);
      for (let i = 0; i < got.length; i++) {
        const g = got[i];
        const e = ref[i];
        check(
          g.id === i && g.label === e.label &&
          Math.abs(g.score - e.score) <= 1e-9 &&
          Math.abs(g.x - e.x) <= 1e-6 && Math.abs(g.y - e.y) <= 1e-6 &&
          Math.abs(g.w - e.w) <= 1e-6 && Math.abs(g.h - e.h) <= 1e-6,
          'ocr.heron-post-oracle-exact',
          `postprocessed detection #${i} diverged from reference oracle: got=${JSON.stringify(g)} ref=${JSON.stringify(e)}`,
          { ...ctx, i, g, e }
        );
        check(
          Number.isFinite(g.score) && g.score >= scoreThreshold && g.score <= 1 &&
          g.x >= 0 && g.y >= 0 && g.w > 0 && g.h > 0 &&
          g.x + g.w <= pageW + 1e-6 && g.y + g.h <= pageH + 1e-6,
          'ocr.heron-post-clamped-bounds',
          `postprocessed detection #${i} out of [0,${pageW}]x[0,${pageH}] bounds`,
          { ...ctx, i, g }
        );
        if (i > 0) {
          check(
            got[i - 1].score >= g.score - 1e-12,
            'ocr.heron-post-descending-score',
            `postprocessed scores not descending at ${i}`,
            { ...ctx, i }
          );
        }
        for (let j = i + 1; j < got.length; j++) {
          const h = got[j];
          if (cfg.classAware && g.label !== h.label) continue;
          const lim = g.label === h.label ? iouThreshold : effCross;
          if (lim <= 1) {
            const iou = refIou(g, h);
            check(
              iou < lim + 1e-9,
              'ocr.heron-post-nms-iou-bound',
              `kept postprocessed pair (${i},${j}) IoU ${iou.toFixed(4)} >= ${lim}`,
              { ...ctx, i, j, iou, lim }
            );
          }
        }
      }
    }

    const dedupLabels = BigInt64Array.from([7n, 10n, 6n]);
    const dedupBoxes = new Float32Array([
      88, 70, 520, 112,
      89, 71, 518, 111,
      -6, 188, 912, 510,
    ]);
    const dedupScores = new Float32Array([0.908, 0.375, 0.988]);
    const dedupDefault = decodeHeronPostprocessedDetections(dedupLabels, dedupBoxes, dedupScores, 595.28, 841.89, {
      orig_target_sizes: BigInt64Array.from([900n, 1274n]),
      id2label: snakeId2Label,
    });
    const dedupAware = decodeHeronPostprocessedDetections(dedupLabels, dedupBoxes, dedupScores, 595.28, 841.89, {
      srcW: 900,
      srcH: 1274,
      classAware: true,
      id2label: snakeId2Label,
    });
    const picReg = dedupDefault.find((d) => d.label === 'Picture');
    const hdrReg = dedupDefault.find((d) => d.label === 'Section-header');
    check(
      dedupDefault.length === 2 &&
      !dedupDefault.some((d) => d.label === 'Title') &&
      dedupAware.length === 3 &&
      dedupAware.some((d) => d.label === 'Title') &&
      Boolean(picReg) && picReg.x === 0 && Math.abs((picReg.x + picReg.w) - 595.28) < 1e-5 &&
      Boolean(hdrReg) && Math.abs(hdrReg.x - (88 * 595.28) / 900) < 1e-4 && Math.abs(hdrReg.y - (70 * 841.89) / 1274) < 1e-4,
      'ocr.heron-post-cross-class-dedup-and-scale',
      `Section-header+Title cross-class NMS or [900,1274]->[595.28,841.89] scaling failed: default=${JSON.stringify(dedupDefault)} awareLen=${dedupAware.length}`,
      { seed, dedupDefault, awareLen: dedupAware.length }
    );

    check(
      decodeHeronPostprocessedDetections(null, boxes, scores, pageW, pageH).length === 0 &&
      decodeHeronPostprocessedDetections(new BigInt64Array(0), new Float32Array(0), new Float32Array(0), pageW, pageH).length === 0,
      'ocr.heron-post-empty-safe',
      'decodeHeronPostprocessedDetections did not return [] on empty/null inputs',
      { seed }
    );
    let badPageThrew = false;
    let badSrcThrew = false;
    try { decodeHeronPostprocessedDetections(labelsBig, boxes, scores, 0, pageH); } catch { badPageThrew = true; }
    try { decodeHeronPostprocessedDetections(labelsBig, boxes, scores, pageW, pageH, { srcW: -10, srcH }); } catch { badSrcThrew = true; }
    check(
      badPageThrew && badSrcThrew,
      'ocr.heron-post-invalid-dims-throws',
      `invalid dims did not fail fast (badPageThrew=${badPageThrew}, badSrcThrew=${badSrcThrew})`,
      { seed, badPageThrew, badSrcThrew }
    );

    const mockCanvas = { data: makeRandomBytes(r, 16 * 12 * 4), width: 16, height: 12 };
    const useBigForDetect = r.bool(0.5);
    const detPostLabels = useBigForDetect ? dedupLabels : new Int32Array([7, 10, 6]);
    const autoPost = await detectLayoutRegions(mockCanvas, 595.28, 841.89, {
      skipPreprocess: true,
      scoreThreshold: 0.35,
      iouThreshold: 0.55,
      detector: () => (useBigForDetect
        ? {
          labels: { data: detPostLabels, dims: [1, 3] },
          boxes: { data: dedupBoxes, dims: [1, 3, 4] },
          scores: { data: dedupScores, dims: [1, 3] },
          orig_target_sizes: BigInt64Array.from([900n, 1274n]),
          id2label: snakeId2Label,
        }
        : {
          labels: detPostLabels,
          boxes: dedupBoxes,
          scores: dedupScores,
          srcW: 900,
          srcH: 1274,
          id2label: snakeId2Label,
        }),
    });
    check(
      deepEqual(autoPost, dedupDefault),
      'ocr.heron-detect-autodetect-postprocessed',
      'detectLayoutRegions failed to auto-detect and decode post-processed { labels, boxes, scores }',
      { seed, autoPost, dedupDefault }
    );

    const autoRawLogits = new Float32Array(2 * 17).fill(-5);
    autoRawLogits[0 * 17 + 7] = 3.5;
    autoRawLogits[1 * 17 + 6] = 4.0;
    const autoRawBoxes = new Float32Array([0.34, 0.08, 0.48, 0.05, 0.50, 0.30, 0.80, 0.25]);
    const autoRaw = await detectLayoutRegions(mockCanvas, 595.28, 841.89, {
      skipPreprocess: true,
      scoreThreshold: 0.35,
      iouThreshold: 0.55,
      detector: () => ({
        logits: { data: autoRawLogits, dims: [1, 2, 17] },
        predBoxes: { data: autoRawBoxes, dims: [1, 2, 4] },
      }),
    });
    const expRaw = decodeHeronDetections(autoRawLogits, autoRawBoxes, 595.28, 841.89, { scoreThreshold: 0.35, iouThreshold: 0.55 });
    check(
      deepEqual(autoRaw, expRaw) && autoRaw.length === 2,
      'ocr.heron-detect-autodetect-raw-and-postprocessed',
      'detectLayoutRegions failed raw { logits, predBoxes } auto-detection alongside post-processed',
      { seed, autoRaw, expRaw }
    );
  });

  await runPart(violations, async () => {
    const createLayoutWorkerClient = ocrMod?.createLayoutWorkerClient;
    const isLayoutWorkerReady = ocrMod?.isLayoutWorkerReady;
    const terminateLayoutWorker = ocrMod?.terminateLayoutWorker;
    const pingLayoutWorker = ocrMod?.pingLayoutWorker;
    const detectLayoutRegions = ocrMod?.detectLayoutRegions;

    check(
      typeof createLayoutWorkerClient === 'function' &&
      typeof isLayoutWorkerReady === 'function' &&
      typeof terminateLayoutWorker === 'function' &&
      typeof pingLayoutWorker === 'function' &&
      typeof detectLayoutRegions === 'function',
      'ocr.layout-worker-exports',
      'ocr.js missing one or more layout worker bridge exports',
      { seed }
    );

    const r = createRng('ocr:layout-worker-bridge', seed);
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const flushMicrotasks = async (ticks = 4) => {
      for (let i = 0; i < ticks; i++) await Promise.resolve();
    };

    const makeRegionList = (rngLocal, tag, count = 2) => {
      const labels = ['Text', 'Section-header', 'Table', 'Picture', 'Formula', 'List-item', 'Caption'];
      const out = [];
      for (let i = 0; i < count; i++) {
        out.push({
          id: i,
          label: rngLocal.pick(labels),
          score: +rngLocal.float(0.55, 0.99).toFixed(3),
          x: rngLocal.int(10, 220),
          y: rngLocal.int(20, 620),
          w: rngLocal.int(60, 280),
          h: rngLocal.int(18, 120),
          tag,
        });
      }
      return out;
    };

    const makeRgbaFixture = (rngLocal, mode, imgW, imgH) => {
      const len = imgW * imgH * 4;
      const raw = makeRandomBytes(rngLocal, len);
      const expected = new Uint8ClampedArray(raw);
      if (mode === 'full-clamped') {
        const arr = new Uint8ClampedArray(raw);
        return { input: arr, backing: arr.buffer, expected, zeroCopy: true, copyBuffer: false, asCanvas: false };
      }
      if (mode === 'full-u8') {
        const arr = new Uint8Array(raw);
        return { input: arr, backing: arr.buffer, expected, zeroCopy: true, copyBuffer: false, asCanvas: false };
      }
      if (mode === 'canvas-obj') {
        const arr = new Uint8ClampedArray(raw);
        return { input: { data: arr, width: imgW, height: imgH }, backing: arr.buffer, expected, zeroCopy: true, copyBuffer: false, asCanvas: true };
      }
      if (mode === 'sub-offset') {
        const lead = rngLocal.int(4, 24);
        const tail = rngLocal.int(0, 16);
        const backingArr = new Uint8ClampedArray(lead + len + tail);
        backingArr.fill(0xa5);
        backingArr.set(raw, lead);
        const sub = backingArr.subarray(lead, lead + len);
        return { input: sub, backing: backingArr.buffer, expected, zeroCopy: false, copyBuffer: false, asCanvas: false };
      }
      if (mode === 'sub-tail') {
        const tail = rngLocal.int(4, 28);
        const backingArr = new Uint8ClampedArray(len + tail);
        backingArr.fill(0x5a);
        backingArr.set(raw, 0);
        const sub = backingArr.subarray(0, len);
        return { input: sub, backing: backingArr.buffer, expected, zeroCopy: false, copyBuffer: false, asCanvas: false };
      }
      if (mode === 'copy-opt') {
        const arr = new Uint8ClampedArray(raw);
        return { input: arr, backing: arr.buffer, expected, zeroCopy: false, copyBuffer: true, asCanvas: false };
      }
      const plain = Array.from(raw);
      return { input: plain, backing: null, expected, zeroCopy: false, copyBuffer: false, asCanvas: false };
    };

    const makeMockHarness = () => {
      const instances = [];
      let throwNextSpawn = null;
      let throwNextPost = null;

      class MockLayoutWorker {
        constructor(url, opts) {
          check(
            Boolean(opts && opts.type === 'module'),
            'ocr.layout-worker-module-type',
            `WorkerCtor invoked without { type: 'module' }: ${JSON.stringify(opts)}`,
            { seed, url: String(url), opts }
          );
          if (throwNextSpawn !== null) {
            const msg = throwNextSpawn;
            throwNextSpawn = null;
            throw new Error(msg);
          }
          this.genIndex = instances.length + 1;
          this.url = String(url);
          this.opts = opts;
          this.messages = [];
          this.terminated = false;
          this.terminateCount = 0;
          this._onmessage = null;
          this._onerror = null;
          this._onmessageerror = null;
          this._capturedOnMessage = null;
          this._capturedOnError = null;
          this._capturedOnMessageError = null;
          instances.push(this);
        }

        get onmessage() { return this._onmessage; }
        set onmessage(fn) {
          this._onmessage = fn;
          if (typeof fn === 'function') this._capturedOnMessage = fn;
        }

        get onerror() { return this._onerror; }
        set onerror(fn) {
          this._onerror = fn;
          if (typeof fn === 'function') this._capturedOnError = fn;
        }

        get onmessageerror() { return this._onmessageerror; }
        set onmessageerror(fn) {
          this._onmessageerror = fn;
          if (typeof fn === 'function') this._capturedOnMessageError = fn;
        }

        postMessage(data, transfer) {
          const rec = {
            data,
            transfer: Array.isArray(transfer) ? transfer.slice() : null,
            rgbaCopy: data && data.rgbaBuffer instanceof ArrayBuffer
              ? new Uint8ClampedArray(data.rgbaBuffer).slice()
              : null,
          };
          this.messages.push(rec);
          if (throwNextPost !== null) {
            const msg = throwNextPost;
            throwNextPost = null;
            throw new Error(msg);
          }
        }

        terminate() {
          this.terminated = true;
          this.terminateCount++;
        }

        emitMessage(data) {
          if (typeof this._onmessage === 'function') this._onmessage({ data });
        }

        emitStaleMessage(data) {
          if (typeof this._capturedOnMessage === 'function') this._capturedOnMessage({ data });
        }

        emitError(message) {
          if (typeof this._onerror === 'function') this._onerror({ message });
        }

        emitStaleError(message) {
          if (typeof this._capturedOnError === 'function') this._capturedOnError({ message });
        }

        emitMessageError() {
          if (typeof this._onmessageerror === 'function') this._onmessageerror({});
        }
      }

      return {
        WorkerCtor: MockLayoutWorker,
        instances,
        latest: () => (instances.length > 0 ? instances[instances.length - 1] : null),
        armSpawnThrow: (msg) => { throwNextSpawn = msg; },
        armPostThrow: (msg) => { throwNextPost = msg; },
        clearArmed: () => { throwNextSpawn = null; throwNextPost = null; },
      };
    };

    const pageW = r.pick([595, 612, 792]);
    const pageH = r.pick([842, 792, 612]);
    const imgW = r.int(4, 12);
    const imgH = r.int(4, 10);

    try {
      {
        const h = makeMockHarness();
        const client = createLayoutWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: 16 });
        check(
          client.isReady() === false && client.pendingCount() === 0 && client.lastBackend() === null,
          'ocr.layout-worker-initial-state',
          `unexpected initial client state: ready=${client.isReady()} pending=${client.pendingCount()} backend=${client.lastBackend()}`,
          { seed }
        );

        const wireCross = r.pick([false, null, 0.72]);
        const fClamped = makeRgbaFixture(r, 'full-clamped', imgW, imgH);
        const pClamped = client.detect(fClamped.input, imgW, imgH, pageW, pageH, {
          modelBaseUrl: `https://example.invalid/heron-s${seed}`,
          backend: 'wasm',
          forceReload: true,
          scoreThreshold: 0.41,
          iouThreshold: 0.52,
          crossClassIouThreshold: wireCross,
          classAware: true,
          maxDetections: 42,
          onStatus: () => {},
          onProgress: () => {},
          fallbackDetect: () => [],
        });
        const w = h.latest();
        const recClamped = w.messages.at(-1);
        check(
          recClamped.data.type === 'detect' &&
          recClamped.transfer?.length === 1 &&
          recClamped.transfer[0] === recClamped.data.rgbaBuffer &&
          recClamped.data.rgbaBuffer === fClamped.backing &&
          deepEqual(recClamped.rgbaCopy, fClamped.expected),
          'ocr.layout-worker-zerocopy-transfer',
          'full unshared Uint8ClampedArray was not transferred zero-copy with exact transferList match',
          { seed, imgW, imgH }
        );
        const wireOpts = recClamped.data.opts;
        check(
          wireOpts &&
          wireOpts.modelBaseUrl === `https://example.invalid/heron-s${seed}` &&
          wireOpts.backend === 'wasm' &&
          wireOpts.forceReload === true &&
          wireOpts.scoreThreshold === 0.41 &&
          wireOpts.iouThreshold === 0.52 &&
          wireOpts.crossClassIouThreshold === wireCross &&
          wireOpts.classAware === true &&
          wireOpts.maxDetections === 42 &&
          !('onStatus' in wireOpts) &&
          !('onProgress' in wireOpts) &&
          !('fallbackDetect' in wireOpts) &&
          !('signal' in wireOpts),
          'ocr.layout-worker-wire-opts-clean',
          `wire opts mismatch or leaked non-serializable field: ${JSON.stringify(wireOpts)}`,
          { seed, wireOpts }
        );
        const movedZero = structuredClone(recClamped.data.rgbaBuffer, { transfer: [recClamped.data.rgbaBuffer] });
        check(
          fClamped.backing.byteLength === 0 && deepEqual(new Uint8ClampedArray(movedZero), fClamped.expected),
          'ocr.layout-worker-zerocopy-transfer',
          'zero-copy buffer transfer did not alias caller ArrayBuffer',
          { seed }
        );
        const rClampedExp = makeRegionList(r, 'clamped', 2);
        w.emitMessage({ type: 'result', id: recClamped.data.id, regions: rClampedExp, backend: 'wasm' });
        check(deepEqual(await pClamped, rClampedExp), 'ocr.layout-worker-zerocopy-transfer', 'clamped detect result mismatch', { seed });

        const fU8 = makeRgbaFixture(r, 'full-u8', imgW, imgH);
        const pU8 = client.detect(fU8.input, imgW, imgH, pageW, pageH);
        const recU8 = w.messages.at(-1);
        check(
          recU8.transfer?.length === 1 &&
          recU8.transfer[0] === recU8.data.rgbaBuffer &&
          recU8.data.rgbaBuffer === fU8.backing &&
          deepEqual(recU8.rgbaCopy, fU8.expected),
          'ocr.layout-worker-zerocopy-u8',
          'full unshared Uint8Array was not transferred zero-copy',
          { seed }
        );
        w.emitMessage({ type: 'result', id: recU8.data.id, regions: [], backend: 'wasm' });
        await pU8;

        const fOff = makeRgbaFixture(r, 'sub-offset', imgW, imgH);
        const offBackingLen = fOff.backing.byteLength;
        const pOff = client.detect(fOff.input, imgW, imgH, pageW, pageH);
        const recOff = w.messages.at(-1);
        const offMoved = structuredClone(recOff.data.rgbaBuffer, { transfer: [recOff.data.rgbaBuffer] });
        check(
          recOff.transfer?.length === 1 &&
          recOff.transfer[0] === recOff.data.rgbaBuffer &&
          recOff.data.rgbaBuffer !== fOff.backing &&
          recOff.data.rgbaBuffer.byteLength === 0 &&
          fOff.backing.byteLength === offBackingLen &&
          deepEqual(fOff.input, fOff.expected) &&
          deepEqual(new Uint8ClampedArray(offMoved), fOff.expected),
          'ocr.layout-worker-subslice-offset-copy',
          'byteOffset>0 sub-slice did not safely copy without detaching caller backing buffer',
          { seed, offBackingLen, afterLen: fOff.backing.byteLength }
        );
        w.emitMessage({ type: 'result', id: recOff.data.id, regions: [], backend: 'wasm' });
        await pOff;

        const fTail = makeRgbaFixture(r, 'sub-tail', imgW, imgH);
        const tailBackingLen = fTail.backing.byteLength;
        const pTail = client.detect(fTail.input, imgW, imgH, pageW, pageH);
        const recTail = w.messages.at(-1);
        const tailMoved = structuredClone(recTail.data.rgbaBuffer, { transfer: [recTail.data.rgbaBuffer] });
        check(
          recTail.transfer?.length === 1 &&
          recTail.transfer[0] === recTail.data.rgbaBuffer &&
          recTail.data.rgbaBuffer !== fTail.backing &&
          recTail.data.rgbaBuffer.byteLength === 0 &&
          fTail.backing.byteLength === tailBackingLen &&
          deepEqual(fTail.input, fTail.expected) &&
          deepEqual(new Uint8ClampedArray(tailMoved), fTail.expected),
          'ocr.layout-worker-subslice-tail-copy',
          'byteLength<buffer.byteLength sub-slice did not safely copy without detaching caller backing buffer',
          { seed, tailBackingLen, afterLen: fTail.backing.byteLength }
        );
        w.emitMessage({ type: 'result', id: recTail.data.id, regions: [], backend: 'wasm' });
        await pTail;

        const fCopy = makeRgbaFixture(r, 'copy-opt', imgW, imgH);
        const copyBackingLen = fCopy.backing.byteLength;
        const pCopy = client.detect(fCopy.input, imgW, imgH, pageW, pageH, { copyBuffer: true });
        const recCopy = w.messages.at(-1);
        const copyMoved = structuredClone(recCopy.data.rgbaBuffer, { transfer: [recCopy.data.rgbaBuffer] });
        check(
          recCopy.transfer?.length === 1 &&
          recCopy.transfer[0] === recCopy.data.rgbaBuffer &&
          recCopy.data.rgbaBuffer !== fCopy.backing &&
          recCopy.data.rgbaBuffer.byteLength === 0 &&
          fCopy.backing.byteLength === copyBackingLen &&
          deepEqual(fCopy.input, fCopy.expected) &&
          deepEqual(new Uint8ClampedArray(copyMoved), fCopy.expected),
          'ocr.layout-worker-copybuffer-opt',
          '{ copyBuffer: true } detached or aliased caller buffer',
          { seed }
        );
        w.emitMessage({ type: 'result', id: recCopy.data.id, regions: [], backend: 'wasm' });
        await pCopy;

        const fPlain = makeRgbaFixture(r, 'plain-array', imgW, imgH);
        const pPlain = client.detect(fPlain.input, imgW, imgH, pageW, pageH);
        const recPlain = w.messages.at(-1);
        check(
          recPlain.transfer?.length === 1 &&
          recPlain.transfer[0] === recPlain.data.rgbaBuffer &&
          recPlain.data.rgbaBuffer instanceof ArrayBuffer &&
          deepEqual(recPlain.rgbaCopy, fPlain.expected),
          'ocr.layout-worker-plain-array-copy',
          'plain Array RGBA did not copy cleanly into transferable ArrayBuffer',
          { seed }
        );
        w.emitMessage({ type: 'result', id: recPlain.data.id, regions: [], backend: 'wasm' });
        await pPlain;

        client.terminate('done-transfer-check');
      }

      {
        const h = makeMockHarness();
        const client = createLayoutWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: 8 });
        const stA = [];
        const prA = [];
        const stB = [];
        const prB = [];
        const fA = makeRgbaFixture(r, 'full-clamped', imgW, imgH);
        const fB = makeRgbaFixture(r, 'sub-offset', imgW, imgH);
        const expA = makeRegionList(r, 'jobA', 2);
        const expB = makeRegionList(r, 'jobB', 3);

        const pPing = client.ping();
        const w = h.latest();
        const pingMsg = w.messages.at(-1);
        check(pingMsg.data.type === 'ping' && Number.isInteger(pingMsg.data.id), 'ocr.layout-worker-ping-pong', 'ping() did not post valid ping message', { seed, pingMsg: pingMsg.data });

        const pA = client.detect(fA.input, imgW, imgH, pageW, pageH, {
          onStatus: (t) => {
            stA.push(t);
            if (seed % 3 === 0 && t === 'throw-cb') throw new Error('user-status-cb-boom');
          },
          onProgress: (info) => {
            prA.push(info);
            if (seed % 3 === 1 && info.loaded === 50) throw new Error('user-progress-cb-boom');
          },
        });
        const idA = w.messages.at(-1).data.id;

        const pB = client.detect(fB.input, imgW, imgH, pageW, pageH, {
          onStatus: (t) => stB.push(t),
          onProgress: (info) => prB.push(info),
        });
        const idB = w.messages.at(-1).data.id;

        const acPingAbort = new AbortController();
        const pPingAbort = client.ping({ signal: acPingAbort.signal });
        const idPingAbort = w.messages.at(-1).data.id;
        acPingAbort.abort();
        let pingAbortErr = null;
        try { await pPingAbort; } catch (e) { pingAbortErr = e; }
        check(
          pingAbortErr?.name === 'AbortError' && !w.terminated && client.pendingCount() === 3,
          'ocr.layout-worker-ping-pong',
          `mid-flight ping abort corrupted worker or pendingCount=${client.pendingCount()}`,
          { seed, errName: pingAbortErr?.name, terminated: w.terminated }
        );

        w.emitMessage({ type: 'pong', id: idA });
        w.emitMessage({ type: 'result', id: pingMsg.data.id, regions: [{ id: 0, label: 'Text', score: 0.9, x: 1, y: 1, w: 5, h: 5 }] });
        check(
          client.pendingCount() === 3 && client.isReady() === false,
          'ocr.layout-worker-cross-type-reply-ignored',
          'mismatched pong-for-detect or result-for-ping mutated state',
          { seed, pending: client.pendingCount(), ready: client.isReady() }
        );

        w.emitMessage({ type: 'pong', id: pingMsg.data.id });
        const pongVal = await pPing;
        check(
          deepEqual(pongVal, { ok: true, id: pingMsg.data.id }) && client.isReady() === true,
          'ocr.layout-worker-ping-pong',
          `ping/pong handshake failed: ${JSON.stringify(pongVal)} ready=${client.isReady()}`,
          { seed, pongVal }
        );

        w.emitMessage({ type: 'status', id: idA, text: 'loading-a' });
        w.emitMessage({ type: 'status', id: idA, text: 'throw-cb' });
        w.emitMessage({ type: 'status', id: 999999, text: 'ghost-status' });
        w.emitMessage({ type: 'status', id: idPingAbort, text: 'cancelled-ping-status' });
        w.emitMessage({ type: 'progress', id: idA, loaded: 50, total: 200 });
        w.emitMessage({ type: 'progress', id: idA, loaded: 150, total: 200, pct: 77 });
        w.emitMessage({ type: 'progress', id: idB, loaded: 10, total: 0 });
        w.emitMessage({ type: 'status', id: idB, text: 'running-b' });
        w.emitMessage({ type: 'progress', id: 999999, loaded: 1, total: 1 });

        w.emitMessage({ type: 'result', id: idA, regions: expA, backend: 'wasm' });
        const gotA = await pA;

        w.emitMessage({ type: 'status', id: idA, text: 'late-after-settle-a' });
        w.emitMessage({ type: 'progress', id: idA, loaded: 200, total: 200 });

        w.emitMessage({ type: 'result', id: idB, regions: expB, backend: 'webgpu' });
        const gotB = await pB;

        const expPrA = [{ loaded: 50, total: 200, pct: 25 }, { loaded: 150, total: 200, pct: 77 }];
        const expPrB = [{ loaded: 10, total: 0, pct: null }];
        check(
          deepEqual(gotA, expA) && deepEqual(gotB, expB) &&
          deepEqual(stA, ['loading-a', 'throw-cb']) &&
          deepEqual(prA, expPrA) &&
          deepEqual(stB, ['running-b']) &&
          deepEqual(prB, expPrB) &&
          client.lastBackend() === 'webgpu' &&
          client.pendingCount() === 0,
          'ocr.layout-worker-stream-routing-exact',
          'streamed status/progress routing or callback isolation diverged',
          { seed, stA, prA, stB, prB }
        );
        check(
          !stA.includes('running-b') && !stA.includes('late-after-settle-a') && !stA.includes('ghost-status') &&
          !stB.includes('loading-a') && !stB.includes('ghost-status') && prA.length === 2 && prB.length === 1,
          'ocr.layout-worker-stream-no-cross-leak',
          'status or progress leaked across jobs or after settlement',
          { seed, stA, stB, prA, prB }
        );

        client.terminate('done-stream-check');
      }

      {
        const h = makeMockHarness();
        const client = createLayoutWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: 6 });

        const preAc = new AbortController();
        preAc.abort();
        let preDetErr = null;
        let prePingErr = null;
        try { await client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH, { signal: preAc.signal }); } catch (e) { preDetErr = e; }
        try { await client.ping({ signal: preAc.signal }); } catch (e) { prePingErr = e; }
        check(
          preDetErr?.name === 'AbortError' && prePingErr?.name === 'AbortError' &&
          h.instances.length === 0 && client.pendingCount() === 0 && client.isReady() === false,
          'ocr.layout-worker-pre-abort-noop',
          'pre-aborted detect/ping spawned worker or failed to reject with AbortError',
          { seed, spawns: h.instances.length, preDetErr: preDetErr?.name, prePingErr: prePingErr?.name }
        );

        const pWarm = client.ping();
        const w1 = h.latest();
        w1.emitMessage({ type: 'pong', id: w1.messages.at(-1).data.id });
        await pWarm;
        w1.emitMessage({ type: 'ready', backend: 'wasm' });
        check(client.isReady() === true && client.lastBackend() === 'wasm', 'ocr.layout-worker-abort-cancel-and-terminate', 'worker failed to reach ready state before abort test', { seed });

        const acMid = new AbortController();
        const abStatus = [];
        const abProg = [];
        const pMid = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH, {
          signal: acMid.signal,
          onStatus: (t) => abStatus.push(t),
          onProgress: (info) => abProg.push(info),
        });
        const midId = w1.messages.at(-1).data.id;
        const pSibling = client.detect(makeRgbaFixture(r, 'sub-offset', imgW, imgH).input, imgW, imgH, pageW, pageH);
        w1.emitMessage({ type: 'status', id: midId, text: 'before-abort' });

        acMid.abort();
        const cancelMsg = w1.messages.find((m) => m.data?.type === 'cancel' && m.data?.id === midId);
        check(
          Boolean(cancelMsg) &&
          w1.terminated === true &&
          w1.onmessage === null && w1.onerror === null && w1.onmessageerror === null &&
          client.isReady() === false && client.pendingCount() === 0 && client.lastBackend() === null,
          'ocr.layout-worker-abort-cancel-and-terminate',
          'mid-flight AbortSignal did not immediately post cancel, terminate worker, detach handlers, and clear state',
          { seed, hasCancel: Boolean(cancelMsg), terminated: w1.terminated, ready: client.isReady(), pending: client.pendingCount() }
        );

        let midErr = null;
        let sibErr = null;
        try { await pMid; } catch (e) { midErr = e; }
        try { await pSibling; } catch (e) { sibErr = e; }
        check(
          midErr?.name === 'AbortError' && sibErr instanceof Error && /restarted after cancellation/i.test(sibErr.message),
          'ocr.layout-worker-abort-cancel-and-terminate',
          `unexpected abort settlement: mid=${midErr?.name} sib=${sibErr?.message}`,
          { seed, midErr: midErr?.name, sibErr: sibErr?.message }
        );

        w1.emitStaleMessage({ type: 'status', id: midId, text: 'stale-status-dead-gen' });
        w1.emitStaleMessage({ type: 'progress', id: midId, loaded: 99, total: 100 });
        w1.emitStaleMessage({ type: 'ready', backend: 'webgpu' });
        w1.emitStaleMessage({ type: 'result', id: midId, regions: makeRegionList(r, 'stale', 1), backend: 'webgpu' });
        w1.emitStaleError('stale-dead-error');
        check(
          deepEqual(abStatus, ['before-abort']) && abProg.length === 0 &&
          client.isReady() === false && client.lastBackend() === null && client.pendingCount() === 0,
          'ocr.layout-worker-stale-gen-ignored',
          'stale message from dead worker generation mutated client or leaked to callbacks',
          { seed, abStatus, abProg, ready: client.isReady(), backend: client.lastBackend() }
        );

        const expRespawn = makeRegionList(r, 'respawn', 2);
        const pRespawn = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH);
        const w2 = h.latest();
        const respawnId = w2.messages.at(-1).data.id;
        w1.emitStaleMessage({ type: 'result', id: respawnId, regions: makeRegionList(r, 'hijack', 1), backend: 'hijack' });
        w1.emitStaleMessage({ type: 'fatal', message: 'dead-gen-fatal' });
        check(
          w2 !== w1 && h.instances.length === 2 && client.pendingCount() === 1 && !w2.terminated,
          'ocr.layout-worker-stale-gen-ignored',
          'stale dead worker interfered with active respawned worker generation',
          { seed, spawns: h.instances.length, pending: client.pendingCount() }
        );
        w2.emitMessage({ type: 'result', id: respawnId, regions: expRespawn, backend: 'wasm' });
        const gotRespawn = await pRespawn;
        check(
          deepEqual(gotRespawn, expRespawn) && client.isReady() === true && client.lastBackend() === 'wasm' && client.pendingCount() === 0,
          'ocr.layout-worker-abort-clean-respawn',
          'respawned worker after abort did not return exact regions cleanly',
          { seed, gotRespawn, expRespawn }
        );

        client.terminate('done-abort-check');
      }

      {
        const h1 = makeMockHarness();
        const expCtorFb = makeRegionList(r, 'ctor-fb', 2);
        let fbSeenArgs = null;
        const cWithFb = createLayoutWorkerClient({
          WorkerCtor: h1.WorkerCtor,
          fallbackDetect: async (args) => {
            fbSeenArgs = args;
            return expCtorFb;
          },
        });
        h1.armSpawnThrow(`ctor-boom-${seed}`);
        const fCtor = makeRgbaFixture(r, 'full-clamped', imgW, imgH);
        const gotCtorFb = await cWithFb.detect(fCtor.input, imgW, imgH, pageW, pageH);
        check(
          deepEqual(gotCtorFb, expCtorFb) &&
          fbSeenArgs && fbSeenArgs.imgW === imgW && fbSeenArgs.imgH === imgH &&
          fbSeenArgs.pageW === pageW && fbSeenArgs.pageH === pageH &&
          cWithFb.isReady() === false && cWithFb.pendingCount() === 0 && h1.instances.length === 0,
          'ocr.layout-worker-ctor-throw-fallback',
          'constructor throw did not seamlessly invoke fallbackDetect with exact args',
          { seed, gotCtorFb }
        );

        const hNoFb = makeMockHarness();
        const cNoFb = createLayoutWorkerClient({ WorkerCtor: hNoFb.WorkerCtor, fallbackDetect: null });
        hNoFb.armSpawnThrow(`ctor-nofb-${seed}`);
        let noFbErr = null;
        try { await cNoFb.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH); } catch (e) { noFbErr = e; }
        check(
          noFbErr instanceof Error && noFbErr.message === `ctor-nofb-${seed}` && cNoFb.pendingCount() === 0,
          'ocr.layout-worker-ctor-throw-fallback',
          `constructor throw without fallback did not propagate cleanly: ${noFbErr?.message}`,
          { seed, noFbErr: noFbErr?.message }
        );

        const preCrashModes = ['onerror', 'onmessageerror', 'fatal', 'post-throw'];
        for (const mode of preCrashModes) {
          const hPre = makeMockHarness();
          const expPreFb = makeRegionList(r, `pre-${mode}`, 2);
          let preFbCount = 0;
          const cPre = createLayoutWorkerClient({
            WorkerCtor: hPre.WorkerCtor,
            fallbackDetect: async () => {
              preFbCount++;
              return expPreFb;
            },
          });
          if (mode === 'post-throw') {
            hPre.armPostThrow(`post-pre-${seed}`);
            const gotPostFb = await cPre.detect(makeRgbaFixture(r, 'copy-opt', imgW, imgH).input, imgW, imgH, pageW, pageH, { copyBuffer: true });
            check(
              deepEqual(gotPostFb, expPreFb) && preFbCount === 1 && cPre.isReady() === false && cPre.pendingCount() === 0 && hPre.latest().terminated === true,
              'ocr.layout-worker-preready-crash-fallback',
              'pre-ready postMessage throw did not fall back and terminate cleanly',
              { seed, mode, preFbCount }
            );
            continue;
          }
          const pDet = cPre.detect(makeRgbaFixture(r, 'copy-opt', imgW, imgH).input, imgW, imgH, pageW, pageH, { copyBuffer: true });
          const pPng = cPre.ping();
          const wPre = hPre.latest();
          if (mode === 'onerror') wPre.emitError(`pre-err-${seed}`);
          else if (mode === 'onmessageerror') wPre.emitMessageError();
          else wPre.emitMessage({ type: 'fatal', message: `pre-fatal-${seed}` });

          const gotDet = await pDet;
          let pingErr = null;
          try { await pPng; } catch (e) { pingErr = e; }
          check(
            deepEqual(gotDet, expPreFb) && preFbCount === 1 &&
            pingErr instanceof Error &&
            wPre.terminated === true && cPre.isReady() === false && cPre.pendingCount() === 0,
            'ocr.layout-worker-preready-crash-fallback',
            `pre-ready ${mode} failed fallback or ping error propagation`,
            { seed, mode, preFbCount, pingErr: pingErr?.message }
          );
        }
      }

      {
        const h = makeMockHarness();
        let postFbCalls = 0;
        const client = createLayoutWorkerClient({
          WorkerCtor: h.WorkerCtor,
          maxPending: 6,
          fallbackDetect: async () => {
            postFbCalls++;
            return makeRegionList(r, 'unexpected-fb', 1);
          },
        });

        const pReadyPing = client.ping();
        const w1 = h.latest();
        w1.emitMessage({ type: 'pong', id: w1.messages.at(-1).data.id });
        await pReadyPing;

        const pBadJob = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH);
        const badId = w1.messages.at(-1).data.id;
        const pGoodJob = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH);
        const goodId = w1.messages.at(-1).data.id;
        const expGood = makeRegionList(r, 'good-sib', 2);

        w1.emitMessage({ type: 'error', id: badId, message: `job-fail-${seed}`, name: 'HeronDecodeError' });
        let jobErr = null;
        try { await pBadJob; } catch (e) { jobErr = e; }
        check(
          jobErr instanceof Error && jobErr.name === 'HeronDecodeError' && jobErr.message === `job-fail-${seed}` &&
          !w1.terminated && client.isReady() === true && client.pendingCount() === 1,
          'ocr.layout-worker-job-error-isolated',
          'per-job error did not preserve name/message or unexpectedly killed worker',
          { seed, jobErrName: jobErr?.name, jobErrMsg: jobErr?.message, ready: client.isReady() }
        );
        w1.emitMessage({ type: 'result', id: goodId, regions: expGood, backend: 'wasm' });
        check(deepEqual(await pGoodJob, expGood), 'ocr.layout-worker-job-error-isolated', 'sibling job corrupted after per-job error', { seed });

        const pPost1 = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH);
        const pPost2 = client.ping();
        const crashMode = r.pick(['onerror', 'onmessageerror', 'fatal']);
        if (crashMode === 'onerror') w1.emitError(`post-crash-${seed}`);
        else if (crashMode === 'onmessageerror') w1.emitMessageError();
        else w1.emitMessage({ type: 'fatal', message: `post-fatal-${seed}` });

        let postErr1 = null;
        let postErr2 = null;
        try { await pPost1; } catch (e) { postErr1 = e; }
        try { await pPost2; } catch (e) { postErr2 = e; }
        check(
          postErr1 instanceof Error && postErr2 instanceof Error &&
          postFbCalls === 0 && w1.terminated === true &&
          client.isReady() === false && client.pendingCount() === 0 && client.lastBackend() === null,
          'ocr.layout-worker-postready-crash-propagates',
          `post-ready ${crashMode} did not propagate errors cleanly or called fallback (${postFbCalls})`,
          { seed, crashMode, postFbCalls, pending: client.pendingCount() }
        );

        const expAfterCrash = makeRegionList(r, 'after-crash', 2);
        const pAfterCrash = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH);
        const w2 = h.latest();
        w2.emitMessage({ type: 'result', id: w2.messages.at(-1).data.id, regions: expAfterCrash, backend: 'wasm' });
        check(
          w2 !== w1 && deepEqual(await pAfterCrash, expAfterCrash) && client.isReady() === true,
          'ocr.layout-worker-postready-crash-propagates',
          'respawn after post-ready crash failed',
          { seed }
        );

        const pTerm1 = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH);
        const pTerm2 = client.ping();
        const termReason = `explicit-stop-${seed}`;
        client.terminate(termReason);
        client.terminate('idempotent-idle-stop');

        let tErr1 = null;
        let tErr2 = null;
        try { await pTerm1; } catch (e) { tErr1 = e; }
        try { await pTerm2; } catch (e) { tErr2 = e; }
        check(
          tErr1?.message === termReason && tErr2?.message === termReason &&
          postFbCalls === 0 && w2.terminated === true &&
          client.isReady() === false && client.pendingCount() === 0 && client.lastBackend() === null,
          'ocr.layout-worker-terminate-drains-cleanly',
          'client.terminate() did not cleanly drain pending promises or reset state',
          { seed, tErr1: tErr1?.message, tErr2: tErr2?.message, postFbCalls, pending: client.pendingCount() }
        );
      }

      {
        const h = makeMockHarness();
        const cap = r.int(2, 4);
        const client = createLayoutWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: cap });
        const activeJobs = [];
        for (let i = 0; i < cap; i++) {
          const isPing = i === cap - 1 && r.bool(0.5);
          if (isPing) {
            const p = client.ping();
            const id = h.latest().messages.at(-1).data.id;
            activeJobs.push({ kind: 'ping', id, p });
          } else {
            const exp = makeRegionList(r, `cap-${i}`, 2);
            const p = client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH);
            const id = h.latest().messages.at(-1).data.id;
            activeJobs.push({ kind: 'detect', id, p, exp });
          }
        }
        const w = h.latest();
        const msgCountAtCap = w.messages.length;

        let overDetErr = null;
        let overPingErr = null;
        try { await client.detect(makeRgbaFixture(r, 'full-clamped', imgW, imgH).input, imgW, imgH, pageW, pageH); } catch (e) { overDetErr = e; }
        try { await client.ping(); } catch (e) { overPingErr = e; }
        check(
          overDetErr instanceof Error && /pending capacity exceeded/i.test(overDetErr.message) &&
          overPingErr instanceof Error && /pending capacity exceeded/i.test(overPingErr.message) &&
          w.messages.length === msgCountAtCap &&
          client.pendingCount() === cap,
          'ocr.layout-worker-max-pending-reject',
          `maxPending=${cap} bound failed to reject overflow cleanly`,
          { seed, cap, pending: client.pendingCount(), msgsBefore: msgCountAtCap, msgsAfter: w.messages.length }
        );

        const firstJob = activeJobs.shift();
        if (firstJob.kind === 'ping') {
          w.emitMessage({ type: 'pong', id: firstJob.id });
          check(deepEqual(await firstJob.p, { ok: true, id: firstJob.id }), 'ocr.layout-worker-max-pending-no-corrupt', 'active ping corrupted after overflow', { seed });
        } else {
          w.emitMessage({ type: 'result', id: firstJob.id, regions: firstJob.exp, backend: 'wasm' });
          check(deepEqual(await firstJob.p, firstJob.exp), 'ocr.layout-worker-max-pending-no-corrupt', 'active detect corrupted after overflow', { seed });
        }
        check(client.pendingCount() === cap - 1, 'ocr.layout-worker-max-pending-no-corrupt', 'pendingCount did not drop after slot freed', { seed });

        const expRefill = makeRegionList(r, 'cap-refill', 2);
        const pRefill = client.detect(makeRgbaFixture(r, 'sub-tail', imgW, imgH).input, imgW, imgH, pageW, pageH);
        const refillId = w.messages.at(-1).data.id;
        activeJobs.push({ kind: 'detect', id: refillId, p: pRefill, exp: expRefill });

        for (const j of activeJobs) {
          if (j.kind === 'ping') {
            w.emitMessage({ type: 'pong', id: j.id });
            check(deepEqual(await j.p, { ok: true, id: j.id }), 'ocr.layout-worker-max-pending-no-corrupt', 'remaining ping corrupted after refill', { seed });
          } else {
            w.emitMessage({ type: 'result', id: j.id, regions: j.exp, backend: 'wasm' });
            check(deepEqual(await j.p, j.exp), 'ocr.layout-worker-max-pending-no-corrupt', 'remaining detect corrupted after refill', { seed });
          }
        }
        check(client.pendingCount() === 0, 'ocr.layout-worker-max-pending-no-corrupt', `pendingCount=${client.pendingCount()} after draining cap test`, { seed });
        client.terminate('done-cap-check');
      }

      const fuzzCap = r.int(2, 4);
      const fuzzSteps = 36;
      const rgbaModes = ['full-clamped', 'full-u8', 'canvas-obj', 'sub-offset', 'sub-tail', 'copy-opt', 'plain-array'];
      const fuzzActions = [];
      for (let s = 0; s < fuzzSteps; s++) {
        let kind;
        if (s === 0) kind = 'detect';
        else if (s === 1) kind = 'crash-worker';
        else if (s === 2) kind = 'ping';
        else if (s === 3) kind = 'emit-pong';
        else if (s === 4) kind = 'detect';
        else if (s === 5) kind = 'abort-job';
        else if (s === 6) kind = 'detect';
        else if (s === 7) kind = 'emit-result';
        else {
          kind = r.pick([
            'detect', 'detect', 'detect', 'ping',
            'emit-ready', 'emit-status', 'emit-progress',
            'emit-result', 'emit-result', 'emit-pong',
            'emit-job-error', 'abort-job', 'crash-worker',
            'terminate-client', 'stale-dead-flood',
          ]);
        }
        if (kind === 'detect') {
          fuzzActions.push({
            kind,
            step: s,
            rgbaMode: r.pick(rgbaModes),
            preAborted: s > 7 && r.bool(0.10),
            useWorkerFalse: s > 7 && r.bool(0.08),
            spawnThrow: s > 7 && r.bool(0.16) ? `fuzz-spawn-err-${seed}-${s}` : null,
            postThrow: s > 7 && r.bool(0.12) ? `fuzz-post-err-${seed}-${s}` : null,
            expRegions: makeRegionList(r, `w-${s}`, r.int(1, 3)),
            fbRegions: makeRegionList(r, `fb-${s}`, r.int(1, 2)),
          });
        } else if (kind === 'ping') {
          fuzzActions.push({
            kind,
            step: s,
            preAborted: s > 7 && r.bool(0.12),
            spawnThrow: s > 7 && r.bool(0.15) ? `fuzz-ping-spawn-${seed}-${s}` : null,
            postThrow: s > 7 && r.bool(0.12) ? `fuzz-ping-post-${seed}-${s}` : null,
          });
        } else if (kind === 'emit-ready') {
          fuzzActions.push({ kind, step: s, backend: r.pick(['wasm', 'webgpu']) });
        } else if (kind === 'emit-status') {
          fuzzActions.push({ kind, step: s, target: r.pick(['pending', 'pending', 'settled', 'unknown']), idx: r.int(0, 15), text: `st-${seed}-${s}` });
        } else if (kind === 'emit-progress') {
          const total = r.pick([0, 100, 250, 1000]);
          const loaded = total > 0 ? r.int(0, total + 10) : r.int(0, 40);
          fuzzActions.push({ kind, step: s, target: r.pick(['pending', 'pending', 'settled', 'unknown']), idx: r.int(0, 15), loaded, total, explicitPct: r.bool(0.4) ? r.int(0, 100) : undefined });
        } else if (kind === 'emit-result') {
          fuzzActions.push({ kind, step: s, mismatch: r.bool(0.15), idx: r.int(0, 15), backend: r.pick(['wasm', 'webgpu']) });
        } else if (kind === 'emit-pong') {
          fuzzActions.push({ kind, step: s, mismatch: r.bool(0.15), idx: r.int(0, 15) });
        } else if (kind === 'emit-job-error') {
          fuzzActions.push({ kind, step: s, idx: r.int(0, 15), errName: r.pick(['Error', 'HeronRuntimeError', 'TypeError']), errMsg: `jerr-${seed}-${s}` });
        } else if (kind === 'abort-job') {
          fuzzActions.push({ kind, step: s, preferDetect: s === 5 || r.bool(0.65), idx: r.int(0, 15) });
        } else if (kind === 'crash-worker') {
          fuzzActions.push({ kind, step: s, mode: r.pick(['onerror', 'onmessageerror', 'fatal']), msg: `crash-${seed}-${s}` });
        } else if (kind === 'terminate-client') {
          fuzzActions.push({ kind, step: s, reason: `term-${seed}-${s}` });
        } else {
          fuzzActions.push({ kind: 'stale-dead-flood', step: s, idx: r.int(0, 15) });
        }
      }

      const runStatefulBridgeTrace = async (actions, cap, verifyAssertions) => {
        const h = makeMockHarness();
        const fRng = createRng('ocr:layout-worker-bridge-payloads', seed);
        let actualFallbackCalls = 0;
        const client = createLayoutWorkerClient({
          WorkerCtor: h.WorkerCtor,
          maxPending: cap,
          fallbackDetect: async (args) => {
            actualFallbackCalls++;
            return args.opts._fbRegions;
          },
        });

        const oracle = {
          activeWorker: null,
          deadWorkers: [],
          ready: false,
          lastBackend: null,
          seq: 0,
          pending: new Map(),
          settledIds: [],
          allJobs: [],
          fallbackCalls: 0,
        };
        const transcript = [];

        const trackJob = (job, promise) => {
          oracle.allJobs.push(job);
          promise.then(
            (val) => { job.settled = true; job.actualOutcome = { ok: true, value: val }; },
            (err) => { job.settled = true; job.actualOutcome = { ok: false, name: err?.name || 'Error', message: err?.message || String(err) }; }
          );
        };

        for (let stepIdx = 0; stepIdx < actions.length; stepIdx++) {
          const act = actions[stepIdx];
          if (act.kind === 'detect') {
            const fx = makeRgbaFixture(fRng, act.rgbaMode, imgW, imgH);
            const ac = new AbortController();
            if (act.preAborted) ac.abort();
            const job = {
              id: null,
              kind: 'detect',
              step: act.step,
              ac,
              expRegions: act.expRegions,
              fbRegions: act.fbRegions,
              statusLog: [],
              progressLog: [],
              oracleStatus: [],
              oracleProgress: [],
              settled: false,
              actualOutcome: null,
              oracleOutcome: null,
            };
            const detOpts = {
              signal: ac.signal,
              copyBuffer: fx.copyBuffer,
              useWorker: act.useWorkerFalse ? false : undefined,
              onStatus: (t) => job.statusLog.push(t),
              onProgress: (info) => job.progressLog.push(info),
              _fbRegions: act.fbRegions,
            };

            const willHitWorker = !act.preAborted && !act.useWorkerFalse && oracle.pending.size < cap;
            const willSpawnThrow = willHitWorker && oracle.activeWorker === null && Boolean(act.spawnThrow);
            const willPostThrow = willHitWorker && !willSpawnThrow && Boolean(act.postThrow);
            if (willSpawnThrow) h.armSpawnThrow(act.spawnThrow);
            if (willPostThrow) h.armPostThrow(act.postThrow);

            const p = fx.asCanvas
              ? client.detect(fx.input, pageW, pageH, detOpts)
              : client.detect(fx.input, imgW, imgH, pageW, pageH, detOpts);
            h.clearArmed();
            trackJob(job, p);

            if (act.preAborted) {
              job.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'Aborted' };
            } else if (act.useWorkerFalse) {
              oracle.fallbackCalls++;
              job.oracleOutcome = { ok: true, value: act.fbRegions };
            } else if (oracle.pending.size >= cap) {
              job.oracleOutcome = { ok: false, name: 'Error', msgSub: 'pending capacity exceeded' };
            } else if (willSpawnThrow) {
              oracle.fallbackCalls++;
              job.oracleOutcome = { ok: true, value: act.fbRegions };
            } else {
              if (oracle.activeWorker === null) {
                oracle.activeWorker = h.latest();
                oracle.ready = false;
                oracle.lastBackend = null;
              }
              job.id = ++oracle.seq;
              const lastRec = oracle.activeWorker.messages.at(-1);
              if (verifyAssertions) {
                const transferOk = lastRec &&
                  lastRec.data.type === 'detect' &&
                  lastRec.data.id === job.id &&
                  lastRec.data.opts._fbRegions === undefined &&
                  lastRec.transfer?.length === 1 &&
                  lastRec.transfer[0] === lastRec.data.rgbaBuffer &&
                  (fx.zeroCopy
                    ? lastRec.data.rgbaBuffer === fx.backing
                    : lastRec.data.rgbaBuffer !== fx.backing) &&
                  deepEqual(lastRec.rgbaCopy, fx.expected);
                check(
                  transferOk,
                  'ocr.layout-worker-oracle-state',
                  `fuzz detect transfer mismatch at step ${stepIdx} (${act.rgbaMode})`,
                  { seed, stepIdx, rgbaMode: act.rgbaMode, zeroCopy: fx.zeroCopy }
                );
              }
              if (willPostThrow) {
                if (!oracle.ready) {
                  oracle.deadWorkers.push(oracle.activeWorker);
                  oracle.activeWorker = null;
                  oracle.ready = false;
                  oracle.lastBackend = null;
                  for (const other of oracle.pending.values()) {
                    oracle.settledIds.push(other.id);
                    other.oracleOutcome = { ok: false, name: 'Error', msgSub: 'postMessage failed before readiness' };
                  }
                  oracle.pending.clear();
                  oracle.fallbackCalls++;
                  oracle.settledIds.push(job.id);
                  job.oracleOutcome = { ok: true, value: act.fbRegions };
                } else {
                  oracle.settledIds.push(job.id);
                  job.oracleOutcome = { ok: false, name: 'Error', msgSub: act.postThrow };
                }
              } else {
                oracle.pending.set(job.id, job);
              }
            }
          } else if (act.kind === 'ping') {
            const ac = new AbortController();
            if (act.preAborted) ac.abort();
            const job = {
              id: null,
              kind: 'ping',
              step: act.step,
              ac,
              statusLog: [],
              progressLog: [],
              oracleStatus: [],
              oracleProgress: [],
              settled: false,
              actualOutcome: null,
              oracleOutcome: null,
            };
            const willHitWorker = !act.preAborted && oracle.pending.size < cap;
            const willSpawnThrow = willHitWorker && oracle.activeWorker === null && Boolean(act.spawnThrow);
            const willPostThrow = willHitWorker && !willSpawnThrow && Boolean(act.postThrow);
            if (willSpawnThrow) h.armSpawnThrow(act.spawnThrow);
            if (willPostThrow) h.armPostThrow(act.postThrow);

            const p = client.ping({ signal: ac.signal });
            h.clearArmed();
            trackJob(job, p);

            if (act.preAborted) {
              job.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'Aborted' };
            } else if (oracle.pending.size >= cap) {
              job.oracleOutcome = { ok: false, name: 'Error', msgSub: 'pending capacity exceeded' };
            } else if (willSpawnThrow) {
              job.oracleOutcome = { ok: false, name: 'Error', msgSub: act.spawnThrow };
            } else {
              if (oracle.activeWorker === null) {
                oracle.activeWorker = h.latest();
                oracle.ready = false;
                oracle.lastBackend = null;
              }
              job.id = ++oracle.seq;
              if (willPostThrow) {
                oracle.settledIds.push(job.id);
                job.oracleOutcome = { ok: false, name: 'Error', msgSub: act.postThrow };
              } else {
                oracle.pending.set(job.id, job);
              }
            }
          } else if (act.kind === 'emit-ready' && oracle.activeWorker) {
            oracle.activeWorker.emitMessage({ type: 'ready', backend: act.backend });
            oracle.ready = true;
            if (act.backend) oracle.lastBackend = act.backend;
          } else if (act.kind === 'emit-status' && oracle.activeWorker) {
            let targetId = 999000 + act.idx;
            if (act.target === 'pending' && oracle.pending.size > 0) {
              const arr = [...oracle.pending.values()];
              const target = arr[act.idx % arr.length];
              targetId = target.id;
              if (target.kind === 'detect') target.oracleStatus.push(act.text);
            } else if (act.target === 'settled' && oracle.settledIds.length > 0) {
              targetId = oracle.settledIds[act.idx % oracle.settledIds.length];
            }
            oracle.activeWorker.emitMessage({ type: 'status', id: targetId, text: act.text });
          } else if (act.kind === 'emit-progress' && oracle.activeWorker) {
            let targetId = 999000 + act.idx;
            if (act.target === 'pending' && oracle.pending.size > 0) {
              const arr = [...oracle.pending.values()];
              const target = arr[act.idx % arr.length];
              targetId = target.id;
              if (target.kind === 'detect') {
                const expPct = act.explicitPct !== undefined
                  ? act.explicitPct
                  : (act.total > 0 ? Math.min(100, Math.round((act.loaded / act.total) * 100)) : null);
                target.oracleProgress.push({ loaded: act.loaded, total: act.total, pct: expPct });
              }
            } else if (act.target === 'settled' && oracle.settledIds.length > 0) {
              targetId = oracle.settledIds[act.idx % oracle.settledIds.length];
            }
            const payload = { type: 'progress', id: targetId, loaded: act.loaded, total: act.total };
            if (act.explicitPct !== undefined) payload.pct = act.explicitPct;
            oracle.activeWorker.emitMessage(payload);
          } else if (act.kind === 'emit-result' && oracle.activeWorker) {
            const pendArr = [...oracle.pending.values()];
            if (act.mismatch) {
              const pings = pendArr.filter((j) => j.kind === 'ping');
              if (pings.length > 0) {
                oracle.activeWorker.emitMessage({ type: 'result', id: pings[act.idx % pings.length].id, regions: [] });
              }
            } else {
              const dets = pendArr.filter((j) => j.kind === 'detect');
              if (dets.length > 0) {
                const target = dets[act.idx % dets.length];
                oracle.activeWorker.emitMessage({ type: 'result', id: target.id, regions: target.expRegions, backend: act.backend });
                oracle.ready = true;
                if (act.backend) oracle.lastBackend = act.backend;
                oracle.pending.delete(target.id);
                oracle.settledIds.push(target.id);
                target.oracleOutcome = { ok: true, value: target.expRegions };
              }
            }
          } else if (act.kind === 'emit-pong' && oracle.activeWorker) {
            const pendArr = [...oracle.pending.values()];
            if (act.mismatch) {
              const dets = pendArr.filter((j) => j.kind === 'detect');
              if (dets.length > 0) {
                oracle.activeWorker.emitMessage({ type: 'pong', id: dets[act.idx % dets.length].id });
              }
            } else {
              const pings = pendArr.filter((j) => j.kind === 'ping');
              if (pings.length > 0) {
                const target = pings[act.idx % pings.length];
                oracle.activeWorker.emitMessage({ type: 'pong', id: target.id });
                oracle.ready = true;
                oracle.pending.delete(target.id);
                oracle.settledIds.push(target.id);
                target.oracleOutcome = { ok: true, value: { ok: true, id: target.id } };
              }
            }
          } else if (act.kind === 'emit-job-error' && oracle.activeWorker && oracle.pending.size > 0) {
            const arr = [...oracle.pending.values()];
            const target = arr[act.idx % arr.length];
            oracle.activeWorker.emitMessage({ type: 'error', id: target.id, message: act.errMsg, name: act.errName });
            oracle.pending.delete(target.id);
            oracle.settledIds.push(target.id);
            target.oracleOutcome = { ok: false, name: act.errName, msgSub: act.errMsg };
          } else if (act.kind === 'abort-job' && oracle.pending.size > 0) {
            const arr = [...oracle.pending.values()];
            const dets = arr.filter((j) => j.kind === 'detect');
            const pool = act.preferDetect && dets.length > 0 ? dets : arr;
            const target = pool[act.idx % pool.length];
            const prevW = oracle.activeWorker;
            target.ac.abort();
            oracle.pending.delete(target.id);
            oracle.settledIds.push(target.id);
            target.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'Aborted' };
            if (target.kind === 'detect') {
              if (verifyAssertions && prevW) {
                const hasCancel = prevW.messages.some((m) => m.data?.type === 'cancel' && m.data?.id === target.id);
                check(hasCancel && prevW.terminated, 'ocr.layout-worker-oracle-state', `fuzz abort detect did not cancel+terminate at step ${stepIdx}`, { seed, stepIdx, id: target.id });
              }
              if (prevW) oracle.deadWorkers.push(prevW);
              oracle.activeWorker = null;
              oracle.ready = false;
              oracle.lastBackend = null;
              for (const other of oracle.pending.values()) {
                oracle.settledIds.push(other.id);
                other.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'restarted after cancellation' };
              }
              oracle.pending.clear();
            }
          } else if (act.kind === 'crash-worker' && oracle.activeWorker) {
            const wasReady = oracle.ready;
            const w = oracle.activeWorker;
            let expErr = act.msg;
            if (act.mode === 'onerror') w.emitError(act.msg);
            else if (act.mode === 'onmessageerror') {
              expErr = 'message deserialization error';
              w.emitMessageError();
            } else {
              w.emitMessage({ type: 'fatal', message: act.msg });
            }
            oracle.deadWorkers.push(w);
            oracle.activeWorker = null;
            oracle.ready = false;
            oracle.lastBackend = null;
            for (const entry of oracle.pending.values()) {
              oracle.settledIds.push(entry.id);
              if (entry.kind === 'detect' && !wasReady) {
                oracle.fallbackCalls++;
                entry.oracleOutcome = { ok: true, value: entry.fbRegions };
              } else {
                entry.oracleOutcome = { ok: false, name: 'Error', msgSub: expErr };
              }
            }
            oracle.pending.clear();
          } else if (act.kind === 'terminate-client') {
            client.terminate(act.reason);
            if (oracle.activeWorker) {
              oracle.deadWorkers.push(oracle.activeWorker);
              oracle.activeWorker = null;
            }
            oracle.ready = false;
            oracle.lastBackend = null;
            for (const entry of oracle.pending.values()) {
              oracle.settledIds.push(entry.id);
              entry.oracleOutcome = { ok: false, name: 'Error', msgSub: act.reason };
            }
            oracle.pending.clear();
          } else if (act.kind === 'stale-dead-flood' && oracle.deadWorkers.length > 0) {
            const dw = oracle.deadWorkers[act.idx % oracle.deadWorkers.length];
            const activeIds = [...oracle.pending.keys()];
            const targetId = activeIds.length > 0
              ? activeIds[act.idx % activeIds.length]
              : (oracle.settledIds.length > 0 ? oracle.settledIds[act.idx % oracle.settledIds.length] : 1);
            dw.emitStaleMessage({ type: 'status', id: targetId, text: 'dead-flood-status' });
            dw.emitStaleMessage({ type: 'progress', id: targetId, loaded: 77, total: 100 });
            dw.emitStaleMessage({ type: 'ready', backend: 'dead-backend' });
            dw.emitStaleMessage({ type: 'result', id: targetId, regions: [], backend: 'dead-backend' });
            dw.emitStaleMessage({ type: 'pong', id: targetId });
            dw.emitStaleError('dead-flood-error');
          }

          await flushMicrotasks(4);

          if (verifyAssertions) {
            check(
              client.isReady() === oracle.ready &&
              client.pendingCount() === oracle.pending.size &&
              client.lastBackend() === oracle.lastBackend &&
              client.pendingCount() <= cap &&
              actualFallbackCalls === oracle.fallbackCalls,
              'ocr.layout-worker-oracle-state',
              `state diverged from reference oracle at step ${stepIdx} (${act.kind}): got(ready=${client.isReady()},pending=${client.pendingCount()},backend=${client.lastBackend()},fb=${actualFallbackCalls}) exp(ready=${oracle.ready},pending=${oracle.pending.size},backend=${oracle.lastBackend},fb=${oracle.fallbackCalls})`,
              { seed, stepIdx, kind: act.kind }
            );
          }
          transcript.push({
            step: stepIdx,
            kind: act.kind,
            ready: client.isReady(),
            pending: client.pendingCount(),
            backend: client.lastBackend(),
            spawns: h.instances.length,
            fbCalls: actualFallbackCalls,
          });
        }

        const drainReason = `fuzz-end-drain-${seed}`;
        client.terminate(drainReason);
        for (const entry of oracle.pending.values()) {
          entry.oracleOutcome = { ok: false, name: 'Error', msgSub: drainReason };
        }
        oracle.pending.clear();
        oracle.ready = false;
        oracle.lastBackend = null;
        await flushMicrotasks(4);

        for (const j of oracle.allJobs) {
          j.ac.abort();
        }
        await flushMicrotasks(2);

        if (verifyAssertions) {
          check(
            client.pendingCount() === 0 && client.isReady() === false,
            'ocr.layout-worker-oracle-state',
            `fuzz drain left residual state: pending=${client.pendingCount()} ready=${client.isReady()}`,
            { seed }
          );
          for (const j of oracle.allJobs) {
            const o = j.oracleOutcome;
            const a = j.actualOutcome;
            const outcomeOk = j.settled && a !== null && o !== null && (
              o.ok
                ? (a.ok === true && deepEqual(a.value, o.value))
                : (a.ok === false && a.name === o.name && String(a.message).includes(o.msgSub))
            );
            check(
              outcomeOk && deepEqual(j.statusLog, j.oracleStatus) && deepEqual(j.progressLog, j.oracleProgress),
              'ocr.layout-worker-oracle-settlement-and-callbacks',
              `fuzz job (step ${j.step}, ${j.kind}, id=${j.id}) diverged from oracle: actual=${JSON.stringify(a)} exp=${JSON.stringify(o)}`,
              { seed, step: j.step, kind: j.kind, id: j.id, st: j.statusLog, expSt: j.oracleStatus, pr: j.progressLog, expPr: j.oracleProgress }
            );
          }
        }

        return {
          transcript,
          outcomes: oracle.allJobs.map((j) => ({
            step: j.step,
            kind: j.kind,
            id: j.id,
            out: j.actualOutcome,
            st: j.statusLog,
            pr: j.progressLog,
          })),
        };
      };

      const run1 = await runStatefulBridgeTrace(fuzzActions, fuzzCap, true);
      const run2 = await runStatefulBridgeTrace(fuzzActions, fuzzCap, false);
      check(
        deepEqual(run1, run2),
        'ocr.layout-worker-deterministic-replay',
        'replaying identical stateful layout-worker-bridge trace produced divergent outcomes',
        { seed, fuzzCap }
      );

      {
        terminateLayoutWorker('pre-bridge-reset');
        check(isLayoutWorkerReady() === false, 'ocr.layout-worker-detectLayoutRegions-bridge', 'isLayoutWorkerReady not false after terminateLayoutWorker', { seed });

        const dlH = makeMockHarness();
        const useCtxCanvas = seed % 2 === 1;
        const fx1 = makeRgbaFixture(r, useCtxCanvas ? 'sub-offset' : 'full-clamped', imgW, imgH);
        const canvas1 = useCtxCanvas
          ? { width: imgW, height: imgH, getContext: () => ({ getImageData: () => ({ data: fx1.input }) }) }
          : { data: fx1.input, width: imgW, height: imgH };
        const st1 = [];
        const pr1 = [];
        const expR1 = makeRegionList(r, 'dlr-1', 2);

        const p1 = detectLayoutRegions(canvas1, pageW, pageH, {
          WorkerCtor: dlH.WorkerCtor,
          scoreThreshold: 0.42,
          onStatus: (t) => st1.push(t),
          onProgress: (info) => pr1.push(info),
        });
        await flushMicrotasks(2);
        const w1 = dlH.latest();
        const m1 = w1.messages.at(-1);
        check(
          dlH.instances.length === 1 &&
          m1.data.type === 'detect' &&
          m1.data.opts.scoreThreshold === 0.42 &&
          m1.transfer?.length === 1 &&
          m1.transfer[0] === m1.data.rgbaBuffer &&
          (fx1.zeroCopy ? m1.data.rgbaBuffer === fx1.backing : m1.data.rgbaBuffer !== fx1.backing) &&
          deepEqual(m1.rgbaCopy, fx1.expected),
          'ocr.layout-worker-detectLayoutRegions-bridge',
          'detectLayoutRegions({ WorkerCtor }) transfer or wire message mismatch',
          { seed, useCtxCanvas }
        );
        w1.emitMessage({ type: 'status', id: m1.data.id, text: 'dlr-status' });
        w1.emitMessage({ type: 'progress', id: m1.data.id, loaded: 40, total: 80 });
        w1.emitMessage({ type: 'result', id: m1.data.id, regions: expR1, backend: 'wasm' });
        const gotR1 = await p1;
        check(
          deepEqual(gotR1, expR1) &&
          deepEqual(st1, ['dlr-status']) &&
          deepEqual(pr1, [{ loaded: 40, total: 80, pct: 50 }]) &&
          isLayoutWorkerReady() === true,
          'ocr.layout-worker-detectLayoutRegions-bridge',
          'detectLayoutRegions({ WorkerCtor }) did not resolve exact regions, callbacks, or readiness',
          { seed, gotR1, st1, pr1, ready: isLayoutWorkerReady() }
        );

        const ac2 = new AbortController();
        const fx2 = makeRgbaFixture(r, 'full-clamped', imgW, imgH);
        const p2 = detectLayoutRegions({ data: fx2.input, width: imgW, height: imgH }, pageW, pageH, {
          WorkerCtor: dlH.WorkerCtor,
          signal: ac2.signal,
        });
        await flushMicrotasks(2);
        check(dlH.instances.length === 1, 'ocr.layout-worker-detectLayoutRegions-bridge', 'consecutive detectLayoutRegions did not reuse ready worker', { seed });
        const id2 = w1.messages.at(-1).data.id;
        ac2.abort();
        let err2 = null;
        try { await p2; } catch (e) { err2 = e; }
        w1.emitStaleMessage({ type: 'result', id: id2, regions: makeRegionList(r, 'stale-dlr', 1), backend: 'wasm' });
        check(
          err2?.name === 'AbortError' &&
          w1.terminated === true &&
          w1.messages.some((m) => m.data?.type === 'cancel' && m.data?.id === id2) &&
          isLayoutWorkerReady() === false,
          'ocr.layout-worker-detectLayoutRegions-bridge',
          'detectLayoutRegions mid-flight abort failed cancel/terminate/readiness reset',
          { seed, err2: err2?.name, terminated: w1.terminated, ready: isLayoutWorkerReady() }
        );

        const expR3 = makeRegionList(r, 'dlr-respawn', 2);
        const fx3 = makeRgbaFixture(r, 'full-clamped', imgW, imgH);
        const p3 = detectLayoutRegions({ data: fx3.input, width: imgW, height: imgH }, pageW, pageH, {
          WorkerCtor: dlH.WorkerCtor,
        });
        await flushMicrotasks(2);
        const w2 = dlH.latest();
        w2.emitMessage({ type: 'result', id: w2.messages.at(-1).data.id, regions: expR3, backend: 'wasm' });
        const gotR3 = await p3;
        check(
          dlH.instances.length === 2 && w2 !== w1 && deepEqual(gotR3, expR3) && isLayoutWorkerReady() === true,
          'ocr.layout-worker-detectLayoutRegions-bridge',
          'detectLayoutRegions failed clean respawn after abort',
          { seed, spawns: dlH.instances.length }
        );

        const dlThrowH = makeMockHarness();
        dlThrowH.armSpawnThrow(`dlr-ctor-fail-${seed}`);
        const expDlrFb = makeRegionList(r, 'dlr-fb', 2);
        const fx4 = makeRgbaFixture(r, 'copy-opt', imgW, imgH);
        const gotDlrFb = await detectLayoutRegions({ data: fx4.input, width: imgW, height: imgH }, pageW, pageH, {
          WorkerCtor: dlThrowH.WorkerCtor,
          fallbackDetect: async () => expDlrFb,
        });
        check(
          deepEqual(gotDlrFb, expDlrFb) && w2.terminated === true && isLayoutWorkerReady() === false,
          'ocr.layout-worker-detectLayoutRegions-bridge',
          'detectLayoutRegions constructor throw fallback or WorkerCtor replacement failed',
          { seed, gotDlrFb }
        );

        const hadGlobalWorker = Object.prototype.hasOwnProperty.call(globalThis, 'Worker');
        const prevGlobalWorker = globalThis.Worker;
        const gH = makeMockHarness();
        try {
          globalThis.Worker = gH.WorkerCtor;
          const pGlobalPing = pingLayoutWorker();
          await flushMicrotasks(2);
          const gw = gH.latest();
          const pingId = gw.messages.at(-1).data.id;
          gw.emitMessage({ type: 'pong', id: pingId });
          const pongRes = await pGlobalPing;
          check(
            deepEqual(pongRes, { ok: true, id: pingId }) && isLayoutWorkerReady() === true,
            'ocr.layout-worker-global-lifecycle-helpers',
            `pingLayoutWorker() handshake failed: ${JSON.stringify(pongRes)} ready=${isLayoutWorkerReady()}`,
            { seed, pongRes }
          );
          terminateLayoutWorker('global-teardown');
          check(
            gw.terminated === true && isLayoutWorkerReady() === false,
            'ocr.layout-worker-global-lifecycle-helpers',
            'terminateLayoutWorker() did not terminate global worker or clear readiness',
            { seed, terminated: gw.terminated, ready: isLayoutWorkerReady() }
          );
        } finally {
          terminateLayoutWorker('global-finally');
          if (hadGlobalWorker) globalThis.Worker = prevGlobalWorker;
          else delete globalThis.Worker;
        }
      }

      await new Promise((res) => setImmediate(res));
      check(
        unhandled.length === 0,
        'ocr.layout-worker-zero-unhandled',
        `observed ${unhandled.length} unhandled rejection(s) in layout-worker-bridge DST`,
        { seed, count: unhandled.length, first: unhandled[0]?.message || String(unhandled[0] || '') }
      );
    } finally {
      terminateLayoutWorker('dst-finally-cleanup');
      process.off('unhandledRejection', onUnhandled);
    }
  });

  await runPart(violations, async () => {
    const createOcrWorkerClient = ocrMod?.createOcrWorkerClient;
    const isOcrWorkerReady = ocrMod?.isOcrWorkerReady;
    const terminateOcrWorker = ocrMod?.terminateOcrWorker;
    const pingOcrWorker = ocrMod?.pingOcrWorker;
    const ocrCanvas = ocrMod?.ocrCanvas;
    const PADDLEOCR_CDN_URL = ocrMod?.PADDLEOCR_CDN_URL;
    const extractOcrBox = ocrMod?.extractOcrBox;

    check(
      typeof createOcrWorkerClient === 'function' &&
      typeof isOcrWorkerReady === 'function' &&
      typeof terminateOcrWorker === 'function' &&
      typeof pingOcrWorker === 'function' &&
      typeof ocrCanvas === 'function' &&
      PADDLEOCR_CDN_URL === 'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm' &&
      typeof extractOcrBox === 'function',
      'ocr.ppocr-worker-exports',
      'ocr.js missing one or more PP-OCRv6 worker bridge exports',
      { seed, cdn: PADDLEOCR_CDN_URL }
    );

    const r = createRng('ocr:ppocr-worker-bridge', seed);
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    const flushMicrotasks = async (ticks = 4) => {
      for (let i = 0; i < ticks; i++) await Promise.resolve();
    };

    const langPool = ['fr', 'en', 'de', 'es', 'ja', 'zh', 'ar'];

    const makeOcrItemList = (rngLocal, tag, count = 2) => {
      const out = [];
      for (let i = 0; i < count; i++) {
        const x0 = rngLocal.int(8, 220);
        const y0 = rngLocal.int(12, 600);
        const x1 = x0 + rngLocal.int(40, 200);
        const y1 = y0 + rngLocal.int(12, 28);
        out.push({
          text: `${tag} line ${i}`,
          score: +rngLocal.float(0.75, 0.99).toFixed(3),
          poly: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]],
          x0,
          y0,
          x1,
          y1,
        });
      }
      return out;
    };

    const makeOcrRgbaFixture = (rngLocal, mode, imgW, imgH) => {
      const len = imgW * imgH * 4;
      const raw = makeRandomBytes(rngLocal, len);
      const expected = new Uint8ClampedArray(raw);
      if (mode === 'canvas-zero') {
        const arr = new Uint8ClampedArray(raw);
        const canvas = { width: imgW, height: imgH, getContext: () => ({ getImageData: () => ({ data: arr }) }) };
        return { input: canvas, view: arr, backing: arr.buffer, expected, zeroCopy: true, asRaw: false, callOpts: {} };
      }
      if (mode === 'canvas-copy') {
        const arr = new Uint8ClampedArray(raw);
        const canvas = { width: imgW, height: imgH, getContext: () => ({ getImageData: () => ({ data: arr }) }) };
        return { input: canvas, view: arr, backing: arr.buffer, expected, zeroCopy: false, asRaw: false, callOpts: { copyBuffer: true } };
      }
      if (mode === 'desc-transfer') {
        const arr = new Uint8ClampedArray(raw);
        return { input: { data: arr, width: imgW, height: imgH, transferBuffer: true }, view: arr, backing: arr.buffer, expected, zeroCopy: true, asRaw: false, callOpts: {} };
      }
      if (mode === 'desc-transfer-u8') {
        const arr = new Uint8Array(raw);
        return { input: { data: arr, width: imgW, height: imgH, transferBuffer: true }, view: arr, backing: arr.buffer, expected, zeroCopy: true, asRaw: false, callOpts: {} };
      }
      if (mode === 'desc-default-copy') {
        const arr = new Uint8ClampedArray(raw);
        return { input: { data: arr, width: imgW, height: imgH }, view: arr, backing: arr.buffer, expected, zeroCopy: false, asRaw: false, callOpts: {} };
      }
      if (mode === 'desc-false-copy') {
        const arr = new Uint8ClampedArray(raw);
        return { input: { data: arr, width: imgW, height: imgH, transferBuffer: false }, view: arr, backing: arr.buffer, expected, zeroCopy: false, asRaw: false, callOpts: {} };
      }
      if (mode === 'desc-copy-override') {
        const arr = new Uint8ClampedArray(raw);
        return { input: { data: arr, width: imgW, height: imgH, transferBuffer: true }, view: arr, backing: arr.buffer, expected, zeroCopy: false, asRaw: false, callOpts: { copyBuffer: true } };
      }
      if (mode === 'desc-sub-offset') {
        const lead = rngLocal.int(4, 24);
        const tail = rngLocal.int(0, 16);
        const backingArr = new Uint8ClampedArray(lead + len + tail);
        backingArr.fill(0xa5);
        backingArr.set(raw, lead);
        const sub = backingArr.subarray(lead, lead + len);
        return { input: { data: sub, width: imgW, height: imgH, transferBuffer: true }, view: sub, backing: backingArr.buffer, expected, zeroCopy: false, asRaw: false, callOpts: {} };
      }
      if (mode === 'desc-sub-tail') {
        const tail = rngLocal.int(4, 28);
        const backingArr = new Uint8ClampedArray(len + tail);
        backingArr.fill(0x5a);
        backingArr.set(raw, 0);
        const sub = backingArr.subarray(0, len);
        return { input: { data: sub, width: imgW, height: imgH, transferBuffer: true }, view: sub, backing: backingArr.buffer, expected, zeroCopy: false, asRaw: false, callOpts: {} };
      }
      if (mode === 'raw-default-copy') {
        const arr = new Uint8ClampedArray(raw);
        return { input: arr, view: arr, backing: arr.buffer, expected, zeroCopy: false, asRaw: true, callOpts: {} };
      }
      if (mode === 'raw-transfer') {
        const arr = new Uint8ClampedArray(raw);
        return { input: arr, view: arr, backing: arr.buffer, expected, zeroCopy: true, asRaw: true, callOpts: { transferBuffer: true } };
      }
      const plain = Array.from(raw);
      return { input: { data: plain, width: imgW, height: imgH, transferBuffer: true }, view: null, backing: null, expected, zeroCopy: false, asRaw: false, callOpts: {} };
    };

    const makeMockHarness = () => {
      const instances = [];
      let throwNextSpawn = null;
      let throwNextPost = null;

      class MockOcrWorker {
        constructor(url, opts) {
          check(
            Boolean(opts && opts.type === 'module'),
            'ocr.ppocr-worker-module-type',
            `WorkerCtor invoked without { type: 'module' }: ${JSON.stringify(opts)}`,
            { seed, url: String(url), opts }
          );
          if (throwNextSpawn !== null) {
            const msg = throwNextSpawn;
            throwNextSpawn = null;
            throw new Error(msg);
          }
          this.genIndex = instances.length + 1;
          this.url = String(url);
          this.opts = opts;
          this.messages = [];
          this.terminated = false;
          this.terminateCount = 0;
          this._onmessage = null;
          this._onerror = null;
          this._onmessageerror = null;
          this._capturedOnMessage = null;
          this._capturedOnError = null;
          this._capturedOnMessageError = null;
          instances.push(this);
        }

        get onmessage() { return this._onmessage; }
        set onmessage(fn) {
          this._onmessage = fn;
          if (typeof fn === 'function') this._capturedOnMessage = fn;
        }

        get onerror() { return this._onerror; }
        set onerror(fn) {
          this._onerror = fn;
          if (typeof fn === 'function') this._capturedOnError = fn;
        }

        get onmessageerror() { return this._onmessageerror; }
        set onmessageerror(fn) {
          this._onmessageerror = fn;
          if (typeof fn === 'function') this._capturedOnMessageError = fn;
        }

        postMessage(data, transfer) {
          const rec = {
            data,
            transfer: Array.isArray(transfer) ? transfer.slice() : null,
            rgbaCopy: data && data.rgbaBuffer instanceof ArrayBuffer
              ? new Uint8ClampedArray(data.rgbaBuffer).slice()
              : null,
          };
          this.messages.push(rec);
          if (throwNextPost !== null) {
            const msg = throwNextPost;
            throwNextPost = null;
            throw new Error(msg);
          }
        }

        terminate() {
          this.terminated = true;
          this.terminateCount++;
        }

        emitMessage(data) {
          if (typeof this._onmessage === 'function') this._onmessage({ data });
        }

        emitStaleMessage(data) {
          if (typeof this._capturedOnMessage === 'function') this._capturedOnMessage({ data });
        }

        emitError(message) {
          if (typeof this._onerror === 'function') this._onerror({ message });
        }

        emitStaleError(message) {
          if (typeof this._capturedOnError === 'function') this._capturedOnError({ message });
        }

        emitMessageError() {
          if (typeof this._onmessageerror === 'function') this._onmessageerror({});
        }
      }

      return {
        WorkerCtor: MockOcrWorker,
        instances,
        latest: () => (instances.length > 0 ? instances[instances.length - 1] : null),
        armSpawnThrow: (msg) => { throwNextSpawn = msg; },
        armPostThrow: (msg) => { throwNextPost = msg; },
        clearArmed: () => { throwNextSpawn = null; throwNextPost = null; },
      };
    };

    const imgW = r.int(4, 12);
    const imgH = r.int(4, 10);

    try {
      {
        const bPoly = extractOcrBox({ poly: [[12, 20], [112, 20], [112, 42], [12, 42]] });
        const bArr = extractOcrBox({ box: [112, 42, 12, 20] });
        const bObj = extractOcrBox({ bbox: { left: 12, top: 20, width: 100, height: 22 } });
        check(
          bPoly?.x0 === 12 && bPoly?.y0 === 20 && bPoly?.x1 === 112 && bPoly?.y1 === 42 &&
          bArr?.x0 === 12 && bArr?.y0 === 20 && bArr?.x1 === 112 && bArr?.y1 === 42 &&
          bObj?.x0 === 12 && bObj?.y0 === 20 && bObj?.x1 === 112 && bObj?.y1 === 42 &&
          extractOcrBox(null) === null &&
          extractOcrBox({ box: [1, NaN, 3, 4] }) === null,
          'ocr.ppocr-worker-exports',
          'extractOcrBox normalization failed on poly/bbox/malformed inputs',
          { seed, bPoly, bArr, bObj }
        );

        const h = makeMockHarness();
        const client = createOcrWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: 16 });
        check(
          client.isReady() === false && client.pendingCount() === 0 && client.lastLang() === null,
          'ocr.ppocr-worker-initial-state',
          `unexpected initial client state: ready=${client.isReady()} pending=${client.pendingCount()} lang=${client.lastLang()}`,
          { seed }
        );

        const fCanvas = makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH);
        const pCanvas = client.ocr(fCanvas.input, 'fr', {
          textDetLimitSideLen: 1280,
          textDetBoxThresh: 0.55,
          textDetThresh: 0,
          textDetUnclipRatio: 1.8,
          unknownWireLeak: 'bad',
          onStatus: () => {},
          fallbackOcr: () => [],
        });
        const w = h.latest();
        const recCanvas = w.messages.at(-1);
        check(
          w.url.endsWith('/workers/ocr.worker.js') &&
          recCanvas.data.type === 'ocr' &&
          recCanvas.data.width === imgW &&
          recCanvas.data.height === imgH &&
          recCanvas.data.sourceLang === 'fr' &&
          recCanvas.transfer?.length === 1 &&
          recCanvas.transfer[0] === recCanvas.data.rgbaBuffer &&
          recCanvas.data.rgbaBuffer === fCanvas.backing &&
          deepEqual(recCanvas.rgbaCopy, fCanvas.expected),
          'ocr.ppocr-worker-canvas-zerocopy-transfer',
          'canvas getImageData pixels were not transferred zero-copy with exact transferList match',
          { seed, imgW, imgH, url: w.url }
        );
        const wireOpts = recCanvas.data.opts;
        check(
          deepEqual(wireOpts, { predictParams: { textDetLimitSideLen: 1280, textDetBoxThresh: 0.55, textDetUnclipRatio: 1.8 } }) &&
          !('onStatus' in wireOpts) &&
          !('fallbackOcr' in wireOpts) &&
          !('signal' in wireOpts) &&
          !('unknownWireLeak' in wireOpts),
          'ocr.ppocr-worker-wire-opts-clean',
          `wire opts mismatch or leaked non-serializable/invalid fields: ${JSON.stringify(wireOpts)}`,
          { seed, wireOpts }
        );
        const movedCanvas = structuredClone(recCanvas.data.rgbaBuffer, { transfer: [recCanvas.data.rgbaBuffer] });
        check(
          fCanvas.backing.byteLength === 0 && deepEqual(new Uint8ClampedArray(movedCanvas), fCanvas.expected),
          'ocr.ppocr-worker-canvas-zerocopy-transfer',
          'canvas zero-copy transfer did not alias pixel ArrayBuffer',
          { seed }
        );
        const expCanvasItems = makeOcrItemList(r, 'canvas', 2);
        w.emitMessage({ type: 'result', id: recCanvas.data.id, items: expCanvasItems, lang: 'fr' });
        check(
          deepEqual(await pCanvas, expCanvasItems) && client.lastLang() === 'fr',
          'ocr.ppocr-worker-canvas-zerocopy-transfer',
          'canvas OCR result or lastLang mismatch',
          { seed, lang: client.lastLang() }
        );

        const fCanvasCopy = makeOcrRgbaFixture(r, 'canvas-copy', imgW, imgH);
        const canvasCopyLen = fCanvasCopy.backing.byteLength;
        const pCanvasCopy = client.ocr(fCanvasCopy.input, 'en', fCanvasCopy.callOpts);
        const recCanvasCopy = w.messages.at(-1);
        const movedCanvasCopy = structuredClone(recCanvasCopy.data.rgbaBuffer, { transfer: [recCanvasCopy.data.rgbaBuffer] });
        check(
          recCanvasCopy.transfer?.length === 1 &&
          recCanvasCopy.transfer[0] === recCanvasCopy.data.rgbaBuffer &&
          recCanvasCopy.data.rgbaBuffer !== fCanvasCopy.backing &&
          recCanvasCopy.data.rgbaBuffer.byteLength === 0 &&
          fCanvasCopy.backing.byteLength === canvasCopyLen &&
          deepEqual(fCanvasCopy.view, fCanvasCopy.expected) &&
          deepEqual(new Uint8ClampedArray(movedCanvasCopy), fCanvasCopy.expected),
          'ocr.ppocr-worker-canvas-copybuffer-opt',
          'canvas { copyBuffer: true } aliased or detached original pixel buffer',
          { seed }
        );
        w.emitMessage({ type: 'result', id: recCanvasCopy.data.id, items: [], lang: 'en' });
        await pCanvasCopy;

        for (const zMode of ['desc-transfer', 'desc-transfer-u8', 'raw-transfer']) {
          const fx = makeOcrRgbaFixture(r, zMode, imgW, imgH);
          const p = fx.asRaw
            ? client.ocr(fx.input, imgW, imgH, 'fr', fx.callOpts)
            : client.ocr(fx.input, 'fr', fx.callOpts);
          const rec = w.messages.at(-1);
          const moved = structuredClone(rec.data.rgbaBuffer, { transfer: [rec.data.rgbaBuffer] });
          check(
            rec.transfer?.length === 1 &&
            rec.transfer[0] === rec.data.rgbaBuffer &&
            rec.data.rgbaBuffer === fx.backing &&
            fx.backing.byteLength === 0 &&
            deepEqual(new Uint8ClampedArray(moved), fx.expected) &&
            deepEqual(rec.data.opts, {}),
            'ocr.ppocr-worker-descriptor-transfer-true-zerocopy',
            `mode ${zMode} with transferBuffer:true did not transfer zero-copy`,
            { seed, zMode }
          );
          w.emitMessage({ type: 'result', id: rec.data.id, items: [], lang: 'fr' });
          await p;
        }

        for (const cMode of ['desc-default-copy', 'desc-false-copy', 'desc-copy-override', 'raw-default-copy']) {
          const fx = makeOcrRgbaFixture(r, cMode, imgW, imgH);
          const origLen = fx.backing.byteLength;
          const p = fx.asRaw
            ? client.ocr(fx.input, imgW, imgH, 'fr', fx.callOpts)
            : client.ocr(fx.input, 'fr', fx.callOpts);
          const rec = w.messages.at(-1);
          const moved = structuredClone(rec.data.rgbaBuffer, { transfer: [rec.data.rgbaBuffer] });
          check(
            rec.transfer?.length === 1 &&
            rec.transfer[0] === rec.data.rgbaBuffer &&
            rec.data.rgbaBuffer !== fx.backing &&
            rec.data.rgbaBuffer.byteLength === 0 &&
            fx.backing.byteLength === origLen &&
            deepEqual(fx.view, fx.expected) &&
            deepEqual(new Uint8ClampedArray(moved), fx.expected),
            'ocr.ppocr-worker-descriptor-default-and-false-copy',
            `mode ${cMode} unexpectedly aliased or detached caller ArrayBuffer`,
            { seed, cMode, origLen, afterLen: fx.backing.byteLength }
          );
          w.emitMessage({ type: 'result', id: rec.data.id, items: [], lang: 'fr' });
          await p;
        }

        const fOff = makeOcrRgbaFixture(r, 'desc-sub-offset', imgW, imgH);
        const offBackingLen = fOff.backing.byteLength;
        const pOff = client.ocr(fOff.input, 'fr');
        const recOff = w.messages.at(-1);
        const offMoved = structuredClone(recOff.data.rgbaBuffer, { transfer: [recOff.data.rgbaBuffer] });
        check(
          recOff.transfer?.length === 1 &&
          recOff.transfer[0] === recOff.data.rgbaBuffer &&
          recOff.data.rgbaBuffer !== fOff.backing &&
          recOff.data.rgbaBuffer.byteLength === 0 &&
          fOff.backing.byteLength === offBackingLen &&
          deepEqual(fOff.view, fOff.expected) &&
          deepEqual(new Uint8ClampedArray(offMoved), fOff.expected),
          'ocr.ppocr-worker-subslice-offset-copy',
          'byteOffset>0 sub-slice with transferBuffer:true did not safely copy without detaching caller backing buffer',
          { seed, offBackingLen, afterLen: fOff.backing.byteLength }
        );
        w.emitMessage({ type: 'result', id: recOff.data.id, items: [], lang: 'fr' });
        await pOff;

        const fTail = makeOcrRgbaFixture(r, 'desc-sub-tail', imgW, imgH);
        const tailBackingLen = fTail.backing.byteLength;
        const pTail = client.ocr(fTail.input, 'fr');
        const recTail = w.messages.at(-1);
        const tailMoved = structuredClone(recTail.data.rgbaBuffer, { transfer: [recTail.data.rgbaBuffer] });
        check(
          recTail.transfer?.length === 1 &&
          recTail.transfer[0] === recTail.data.rgbaBuffer &&
          recTail.data.rgbaBuffer !== fTail.backing &&
          recTail.data.rgbaBuffer.byteLength === 0 &&
          fTail.backing.byteLength === tailBackingLen &&
          deepEqual(fTail.view, fTail.expected) &&
          deepEqual(new Uint8ClampedArray(tailMoved), fTail.expected),
          'ocr.ppocr-worker-subslice-tail-copy',
          'byteLength<buffer.byteLength sub-slice with transferBuffer:true did not safely copy without detaching caller backing buffer',
          { seed, tailBackingLen, afterLen: fTail.backing.byteLength }
        );
        w.emitMessage({ type: 'result', id: recTail.data.id, items: [], lang: 'fr' });
        await pTail;

        const fPlain = makeOcrRgbaFixture(r, 'desc-plain-array', imgW, imgH);
        const pPlain = client.ocr(fPlain.input, 'fr');
        const recPlain = w.messages.at(-1);
        check(
          recPlain.transfer?.length === 1 &&
          recPlain.transfer[0] === recPlain.data.rgbaBuffer &&
          recPlain.data.rgbaBuffer instanceof ArrayBuffer &&
          deepEqual(recPlain.rgbaCopy, fPlain.expected),
          'ocr.ppocr-worker-plain-array-copy',
          'plain Array RGBA did not copy cleanly into transferable ArrayBuffer',
          { seed }
        );
        w.emitMessage({ type: 'result', id: recPlain.data.id, items: [], lang: 'fr' });
        await pPlain;

        client.terminate('done-ppocr-transfer-check');
      }

      {
        const h = makeMockHarness();
        const client = createOcrWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: 8 });
        const stA = [];
        const stB = [];
        const fA = makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH);
        const fB = makeOcrRgbaFixture(r, 'desc-default-copy', imgW, imgH);
        const expA = makeOcrItemList(r, 'ocrA', 2);
        const expB = makeOcrItemList(r, 'ocrB', 3);

        const pPing = client.ping();
        const w = h.latest();
        const pingMsg = w.messages.at(-1);
        check(
          pingMsg.data.type === 'ping' && Number.isInteger(pingMsg.data.id),
          'ocr.ppocr-worker-ping-pong',
          'ping() did not post valid ping message',
          { seed, pingMsg: pingMsg.data }
        );

        const pA = client.ocr(fA.input, 'fr', {
          onStatus: (t) => {
            stA.push(t);
            if (seed % 3 === 0 && t === 'throw-cb') throw new Error('user-ocr-status-cb-boom');
          },
        });
        const idA = w.messages.at(-1).data.id;

        const pB = client.ocr(fB.input, 'ja', {
          onStatus: (t) => stB.push(t),
        });
        const idB = w.messages.at(-1).data.id;

        const acPingAbort = new AbortController();
        const pPingAbort = client.ping({ signal: acPingAbort.signal });
        const idPingAbort = w.messages.at(-1).data.id;
        acPingAbort.abort();
        let pingAbortErr = null;
        try { await pPingAbort; } catch (e) { pingAbortErr = e; }
        check(
          pingAbortErr?.name === 'AbortError' && !w.terminated && client.pendingCount() === 3,
          'ocr.ppocr-worker-ping-pong',
          `mid-flight ping abort corrupted worker or pendingCount=${client.pendingCount()}`,
          { seed, errName: pingAbortErr?.name, terminated: w.terminated }
        );

        w.emitMessage({ type: 'pong', id: idA });
        w.emitMessage({ type: 'result', id: pingMsg.data.id, items: expA, lang: 'fr' });
        check(
          client.pendingCount() === 3 && client.isReady() === false && client.lastLang() === null,
          'ocr.ppocr-worker-cross-type-reply-ignored',
          'mismatched pong-for-ocr or result-for-ping mutated state',
          { seed, pending: client.pendingCount(), ready: client.isReady(), lang: client.lastLang() }
        );

        w.emitMessage({ type: 'pong', id: pingMsg.data.id });
        const pongVal = await pPing;
        check(
          deepEqual(pongVal, { ok: true, id: pingMsg.data.id }) && client.isReady() === true,
          'ocr.ppocr-worker-ping-pong',
          `ping/pong handshake failed: ${JSON.stringify(pongVal)} ready=${client.isReady()}`,
          { seed, pongVal }
        );

        w.emitMessage({ type: 'ready', lang: 'fr' });
        check(client.lastLang() === 'fr', 'ocr.ppocr-worker-status-routing-and-lastlang', `ready message failed to update lastLang: ${client.lastLang()}`, { seed });

        w.emitMessage({ type: 'status', id: idA, text: 'loading-ppocr-a' });
        w.emitMessage({ type: 'status', id: idA, text: 'throw-cb' });
        w.emitMessage({ type: 'status', id: 999999, text: 'ghost-status' });
        w.emitMessage({ type: 'status', id: idPingAbort, text: 'cancelled-ping-status' });
        w.emitMessage({ type: 'status', id: idB, text: 'running-ppocr-b' });

        w.emitMessage({ type: 'result', id: idA, items: expA, lang: 'fr' });
        const gotA = await pA;

        w.emitMessage({ type: 'status', id: idA, text: 'late-after-settle-a' });

        w.emitMessage({ type: 'result', id: idB, items: expB, lang: 'ja' });
        const gotB = await pB;

        check(
          deepEqual(gotA, expA) && deepEqual(gotB, expB) &&
          deepEqual(stA, ['loading-ppocr-a', 'throw-cb']) &&
          deepEqual(stB, ['running-ppocr-b']) &&
          !stA.includes('running-ppocr-b') &&
          !stA.includes('late-after-settle-a') &&
          !stA.includes('ghost-status') &&
          !stB.includes('loading-ppocr-a') &&
          client.lastLang() === 'ja' &&
          client.pendingCount() === 0,
          'ocr.ppocr-worker-status-routing-and-lastlang',
          'streamed status routing, callback isolation, or lastLang update diverged',
          { seed, stA, stB, lastLang: client.lastLang() }
        );

        client.terminate('done-ppocr-stream-check');
      }

      {
        const h = makeMockHarness();
        const client = createOcrWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: 6 });

        const preAc = new AbortController();
        preAc.abort();
        let preOcrErr = null;
        let prePingErr = null;
        try { await client.ocr(makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH).input, 'fr', { signal: preAc.signal }); } catch (e) { preOcrErr = e; }
        try { await client.ping({ signal: preAc.signal }); } catch (e) { prePingErr = e; }
        check(
          preOcrErr?.name === 'AbortError' && prePingErr?.name === 'AbortError' &&
          h.instances.length === 0 && client.pendingCount() === 0 && client.isReady() === false,
          'ocr.ppocr-worker-pre-abort-noop',
          'pre-aborted ocr/ping spawned worker or failed to reject with AbortError',
          { seed, spawns: h.instances.length, preOcrErr: preOcrErr?.name, prePingErr: prePingErr?.name }
        );

        const pWarm = client.ping();
        const w1 = h.latest();
        w1.emitMessage({ type: 'pong', id: w1.messages.at(-1).data.id });
        await pWarm;
        w1.emitMessage({ type: 'ready', lang: 'fr' });
        check(client.isReady() === true && client.lastLang() === 'fr', 'ocr.ppocr-worker-abort-cancel-and-terminate', 'worker failed to reach ready state before abort test', { seed });

        const acMid = new AbortController();
        const abStatus = [];
        const pMid = client.ocr(makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH).input, 'fr', {
          signal: acMid.signal,
          onStatus: (t) => abStatus.push(t),
        });
        const midId = w1.messages.at(-1).data.id;
        const pSibling = client.ocr(makeOcrRgbaFixture(r, 'desc-default-copy', imgW, imgH).input, 'en');
        w1.emitMessage({ type: 'status', id: midId, text: 'before-abort' });

        acMid.abort();
        const cancelMsg = w1.messages.find((m) => m.data?.type === 'cancel' && m.data?.id === midId);
        check(
          Boolean(cancelMsg) &&
          w1.terminated === true &&
          w1.onmessage === null && w1.onerror === null && w1.onmessageerror === null &&
          client.isReady() === false && client.pendingCount() === 0 && client.lastLang() === null,
          'ocr.ppocr-worker-abort-cancel-and-terminate',
          'mid-flight AbortSignal did not immediately post cancel, terminate worker, detach handlers, and clear state',
          { seed, hasCancel: Boolean(cancelMsg), terminated: w1.terminated, ready: client.isReady(), pending: client.pendingCount(), lang: client.lastLang() }
        );

        let midErr = null;
        let sibErr = null;
        try { await pMid; } catch (e) { midErr = e; }
        try { await pSibling; } catch (e) { sibErr = e; }
        check(
          midErr?.name === 'AbortError' && sibErr instanceof Error && /restarted after cancellation/i.test(sibErr.message),
          'ocr.ppocr-worker-abort-cancel-and-terminate',
          `unexpected abort settlement: mid=${midErr?.name} sib=${sibErr?.message}`,
          { seed, midErr: midErr?.name, sibErr: sibErr?.message }
        );

        w1.emitStaleMessage({ type: 'status', id: midId, text: 'stale-status-dead-gen' });
        w1.emitStaleMessage({ type: 'ready', lang: 'zh' });
        w1.emitStaleMessage({ type: 'result', id: midId, items: makeOcrItemList(r, 'stale', 1), lang: 'zh' });
        w1.emitStaleError('stale-dead-error');
        check(
          deepEqual(abStatus, ['before-abort']) &&
          client.isReady() === false && client.lastLang() === null && client.pendingCount() === 0,
          'ocr.ppocr-worker-stale-gen-ignored',
          'stale message from dead worker generation mutated client or leaked to callbacks',
          { seed, abStatus, ready: client.isReady(), lang: client.lastLang() }
        );

        const expRespawn = makeOcrItemList(r, 'respawn', 2);
        const pRespawn = client.ocr(makeOcrRgbaFixture(r, 'desc-transfer', imgW, imgH).input, 'de');
        const w2 = h.latest();
        const respawnId = w2.messages.at(-1).data.id;
        w1.emitStaleMessage({ type: 'result', id: respawnId, items: makeOcrItemList(r, 'hijack', 1), lang: 'hijack' });
        w1.emitStaleMessage({ type: 'fatal', message: 'dead-gen-fatal' });
        check(
          w2 !== w1 && h.instances.length === 2 && client.pendingCount() === 1 && !w2.terminated,
          'ocr.ppocr-worker-stale-gen-ignored',
          'stale dead worker interfered with active respawned worker generation',
          { seed, spawns: h.instances.length, pending: client.pendingCount() }
        );
        w2.emitMessage({ type: 'result', id: respawnId, items: expRespawn, lang: 'de' });
        const gotRespawn = await pRespawn;
        check(
          deepEqual(gotRespawn, expRespawn) && client.isReady() === true && client.lastLang() === 'de' && client.pendingCount() === 0,
          'ocr.ppocr-worker-abort-clean-respawn',
          'respawned worker after abort did not return exact OCR items cleanly',
          { seed, gotRespawn, expRespawn, lang: client.lastLang() }
        );

        client.terminate('done-ppocr-abort-check');
      }

      {
        const h1 = makeMockHarness();
        const expCtorFb = makeOcrItemList(r, 'ctor-fb', 2);
        let fbSeenArgs = null;
        const cWithFb = createOcrWorkerClient({
          WorkerCtor: h1.WorkerCtor,
          fallbackOcr: async (args) => {
            fbSeenArgs = args;
            return expCtorFb;
          },
        });
        h1.armSpawnThrow(`ppocr-ctor-boom-${seed}`);
        const fCtor = makeOcrRgbaFixture(r, 'desc-default-copy', imgW, imgH);
        const gotCtorFb = await cWithFb.ocr(fCtor.input, 'de');
        check(
          deepEqual(gotCtorFb, expCtorFb) &&
          fbSeenArgs && fbSeenArgs.width === imgW && fbSeenArgs.height === imgH &&
          fbSeenArgs.sourceLang === 'de' &&
          deepEqual(fbSeenArgs.rgba, fCtor.expected) &&
          cWithFb.isReady() === false && cWithFb.pendingCount() === 0 && h1.instances.length === 0,
          'ocr.ppocr-worker-ctor-throw-fallback',
          'constructor throw did not seamlessly invoke fallbackOcr with exact args',
          { seed, gotCtorFb }
        );

        const hNoFb = makeMockHarness();
        const cNoFb = createOcrWorkerClient({ WorkerCtor: hNoFb.WorkerCtor, fallbackOcr: null });
        hNoFb.armSpawnThrow(`ppocr-ctor-nofb-${seed}`);
        let noFbErr = null;
        try { await cNoFb.ocr(makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH).input, 'fr'); } catch (e) { noFbErr = e; }
        check(
          noFbErr instanceof Error && noFbErr.message === `ppocr-ctor-nofb-${seed}` && cNoFb.pendingCount() === 0,
          'ocr.ppocr-worker-ctor-throw-fallback',
          `constructor throw without fallback did not propagate cleanly: ${noFbErr?.message}`,
          { seed, noFbErr: noFbErr?.message }
        );

        const preCrashModes = ['onerror', 'onmessageerror', 'fatal', 'post-throw'];
        for (const mode of preCrashModes) {
          const hPre = makeMockHarness();
          const expPreFb = makeOcrItemList(r, `pre-${mode}`, 2);
          let preFbCount = 0;
          const cPre = createOcrWorkerClient({
            WorkerCtor: hPre.WorkerCtor,
            fallbackOcr: async () => {
              preFbCount++;
              return expPreFb;
            },
          });
          if (mode === 'post-throw') {
            hPre.armPostThrow(`ppocr-post-pre-${seed}`);
            const gotPostFb = await cPre.ocr(makeOcrRgbaFixture(r, 'desc-false-copy', imgW, imgH).input, 'fr');
            check(
              deepEqual(gotPostFb, expPreFb) && preFbCount === 1 && cPre.isReady() === false && cPre.pendingCount() === 0 && hPre.latest().terminated === true,
              'ocr.ppocr-worker-preready-crash-fallback',
              'pre-ready postMessage throw did not fall back and terminate cleanly',
              { seed, mode, preFbCount }
            );
            continue;
          }
          const pOcr = cPre.ocr(makeOcrRgbaFixture(r, 'desc-false-copy', imgW, imgH).input, 'fr');
          const pPng = cPre.ping();
          const wPre = hPre.latest();
          if (mode === 'onerror') wPre.emitError(`ppocr-pre-err-${seed}`);
          else if (mode === 'onmessageerror') wPre.emitMessageError();
          else wPre.emitMessage({ type: 'fatal', message: `ppocr-pre-fatal-${seed}` });

          const gotOcr = await pOcr;
          let pingErr = null;
          try { await pPng; } catch (e) { pingErr = e; }
          check(
            deepEqual(gotOcr, expPreFb) && preFbCount === 1 &&
            pingErr instanceof Error &&
            wPre.terminated === true && cPre.isReady() === false && cPre.pendingCount() === 0 && cPre.lastLang() === null,
            'ocr.ppocr-worker-preready-crash-fallback',
            `pre-ready ${mode} failed fallback or ping error propagation`,
            { seed, mode, preFbCount, pingErr: pingErr?.message }
          );
        }
      }

      {
        const h = makeMockHarness();
        let postFbCalls = 0;
        const client = createOcrWorkerClient({
          WorkerCtor: h.WorkerCtor,
          maxPending: 6,
          fallbackOcr: async () => {
            postFbCalls++;
            return makeOcrItemList(r, 'unexpected-fb', 1);
          },
        });

        const pReadyPing = client.ping();
        const w1 = h.latest();
        w1.emitMessage({ type: 'pong', id: w1.messages.at(-1).data.id });
        await pReadyPing;

        const pBadJob = client.ocr(makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH).input, 'fr');
        const badId = w1.messages.at(-1).data.id;
        const pGoodJob = client.ocr(makeOcrRgbaFixture(r, 'desc-default-copy', imgW, imgH).input, 'fr');
        const goodId = w1.messages.at(-1).data.id;
        const expGood = makeOcrItemList(r, 'good-sib', 2);

        w1.emitMessage({ type: 'error', id: badId, message: `ppocr-job-fail-${seed}`, name: 'PaddleOcrInferError' });
        let jobErr = null;
        try { await pBadJob; } catch (e) { jobErr = e; }
        check(
          jobErr instanceof Error && jobErr.name === 'PaddleOcrInferError' && jobErr.message === `ppocr-job-fail-${seed}` &&
          !w1.terminated && client.isReady() === true && client.pendingCount() === 1,
          'ocr.ppocr-worker-job-error-isolated',
          'per-job error did not preserve name/message or unexpectedly killed worker',
          { seed, jobErrName: jobErr?.name, jobErrMsg: jobErr?.message, ready: client.isReady() }
        );
        w1.emitMessage({ type: 'result', id: goodId, items: expGood, lang: 'fr' });
        check(deepEqual(await pGoodJob, expGood), 'ocr.ppocr-worker-job-error-isolated', 'sibling job corrupted after per-job error', { seed });

        const pPost1 = client.ocr(makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH).input, 'fr');
        const pPost2 = client.ping();
        const crashMode = r.pick(['onerror', 'onmessageerror', 'fatal']);
        if (crashMode === 'onerror') w1.emitError(`ppocr-post-crash-${seed}`);
        else if (crashMode === 'onmessageerror') w1.emitMessageError();
        else w1.emitMessage({ type: 'fatal', message: `ppocr-post-fatal-${seed}` });

        let postErr1 = null;
        let postErr2 = null;
        try { await pPost1; } catch (e) { postErr1 = e; }
        try { await pPost2; } catch (e) { postErr2 = e; }
        check(
          postErr1 instanceof Error && postErr2 instanceof Error &&
          postFbCalls === 0 && w1.terminated === true &&
          client.isReady() === false && client.pendingCount() === 0 && client.lastLang() === null,
          'ocr.ppocr-worker-postready-crash-propagates',
          `post-ready ${crashMode} did not propagate errors cleanly or called fallback (${postFbCalls})`,
          { seed, crashMode, postFbCalls, pending: client.pendingCount() }
        );

        const expAfterCrash = makeOcrItemList(r, 'after-crash', 2);
        const pAfterCrash = client.ocr(makeOcrRgbaFixture(r, 'desc-transfer', imgW, imgH).input, 'es');
        const w2 = h.latest();
        w2.emitMessage({ type: 'result', id: w2.messages.at(-1).data.id, items: expAfterCrash, lang: 'es' });
        check(
          w2 !== w1 && deepEqual(await pAfterCrash, expAfterCrash) && client.isReady() === true && client.lastLang() === 'es',
          'ocr.ppocr-worker-postready-crash-propagates',
          'respawn after post-ready crash failed',
          { seed }
        );

        const pTerm1 = client.ocr(makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH).input, 'fr');
        const pTerm2 = client.ping();
        const termReason = `ppocr-explicit-stop-${seed}`;
        client.terminate(termReason);
        client.terminate('ppocr-idempotent-idle-stop');

        let tErr1 = null;
        let tErr2 = null;
        try { await pTerm1; } catch (e) { tErr1 = e; }
        try { await pTerm2; } catch (e) { tErr2 = e; }
        check(
          tErr1?.message === termReason && tErr2?.message === termReason &&
          postFbCalls === 0 && w2.terminated === true &&
          client.isReady() === false && client.pendingCount() === 0 && client.lastLang() === null,
          'ocr.ppocr-worker-terminate-drains-cleanly',
          'client.terminate() did not cleanly drain pending promises or reset state',
          { seed, tErr1: tErr1?.message, tErr2: tErr2?.message, postFbCalls, pending: client.pendingCount() }
        );
      }

      {
        const h = makeMockHarness();
        const cap = r.int(2, 4);
        const client = createOcrWorkerClient({ WorkerCtor: h.WorkerCtor, maxPending: cap });
        const activeJobs = [];
        for (let i = 0; i < cap; i++) {
          const isPing = i === cap - 1 && r.bool(0.5);
          if (isPing) {
            const p = client.ping();
            const id = h.latest().messages.at(-1).data.id;
            activeJobs.push({ kind: 'ping', id, p });
          } else {
            const exp = makeOcrItemList(r, `cap-${i}`, 2);
            const p = client.ocr(makeOcrRgbaFixture(r, 'desc-default-copy', imgW, imgH).input, 'fr');
            const id = h.latest().messages.at(-1).data.id;
            activeJobs.push({ kind: 'ocr', id, p, exp });
          }
        }
        const w = h.latest();
        const msgCountAtCap = w.messages.length;

        let overOcrErr = null;
        let overPingErr = null;
        try { await client.ocr(makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH).input, 'fr'); } catch (e) { overOcrErr = e; }
        try { await client.ping(); } catch (e) { overPingErr = e; }
        check(
          overOcrErr instanceof Error && /pending capacity exceeded/i.test(overOcrErr.message) &&
          overPingErr instanceof Error && /pending capacity exceeded/i.test(overPingErr.message) &&
          w.messages.length === msgCountAtCap &&
          client.pendingCount() === cap,
          'ocr.ppocr-worker-max-pending-reject',
          `maxPending=${cap} bound failed to reject overflow cleanly`,
          { seed, cap, pending: client.pendingCount(), msgsBefore: msgCountAtCap, msgsAfter: w.messages.length }
        );

        const firstJob = activeJobs.shift();
        if (firstJob.kind === 'ping') {
          w.emitMessage({ type: 'pong', id: firstJob.id });
          check(deepEqual(await firstJob.p, { ok: true, id: firstJob.id }), 'ocr.ppocr-worker-max-pending-no-corrupt', 'active ping corrupted after overflow', { seed });
        } else {
          w.emitMessage({ type: 'result', id: firstJob.id, items: firstJob.exp, lang: 'fr' });
          check(deepEqual(await firstJob.p, firstJob.exp), 'ocr.ppocr-worker-max-pending-no-corrupt', 'active ocr corrupted after overflow', { seed });
        }
        check(client.pendingCount() === cap - 1, 'ocr.ppocr-worker-max-pending-no-corrupt', 'pendingCount did not drop after slot freed', { seed });

        const expRefill = makeOcrItemList(r, 'cap-refill', 2);
        const pRefill = client.ocr(makeOcrRgbaFixture(r, 'desc-sub-tail', imgW, imgH).input, 'en');
        const refillId = w.messages.at(-1).data.id;
        activeJobs.push({ kind: 'ocr', id: refillId, p: pRefill, exp: expRefill });

        for (const j of activeJobs) {
          if (j.kind === 'ping') {
            w.emitMessage({ type: 'pong', id: j.id });
            check(deepEqual(await j.p, { ok: true, id: j.id }), 'ocr.ppocr-worker-max-pending-no-corrupt', 'remaining ping corrupted after refill', { seed });
          } else {
            w.emitMessage({ type: 'result', id: j.id, items: j.exp, lang: 'en' });
            check(deepEqual(await j.p, j.exp), 'ocr.ppocr-worker-max-pending-no-corrupt', 'remaining ocr corrupted after refill', { seed });
          }
        }
        check(client.pendingCount() === 0, 'ocr.ppocr-worker-max-pending-no-corrupt', `pendingCount=${client.pendingCount()} after draining cap test`, { seed });
        client.terminate('done-ppocr-cap-check');
      }

      const fuzzCap = r.int(2, 4);
      const fuzzSteps = 36;
      const rgbaModes = [
        'canvas-zero', 'canvas-copy', 'desc-transfer', 'desc-transfer-u8',
        'desc-default-copy', 'desc-false-copy', 'desc-copy-override',
        'desc-sub-offset', 'desc-sub-tail', 'raw-default-copy',
        'raw-transfer', 'desc-plain-array',
      ];
      const fuzzActions = [];
      for (let s = 0; s < fuzzSteps; s++) {
        let kind;
        if (s === 0) kind = 'ocr';
        else if (s === 1) kind = 'crash-worker';
        else if (s === 2) kind = 'ping';
        else if (s === 3) kind = 'emit-pong';
        else if (s === 4) kind = 'ocr';
        else if (s === 5) kind = 'abort-job';
        else if (s === 6) kind = 'ocr';
        else if (s === 7) kind = 'emit-result';
        else {
          kind = r.pick([
            'ocr', 'ocr', 'ocr', 'ping',
            'emit-ready', 'emit-status',
            'emit-result', 'emit-result', 'emit-pong',
            'emit-job-error', 'abort-job', 'crash-worker',
            'terminate-client', 'stale-dead-flood',
          ]);
        }
        if (kind === 'ocr') {
          fuzzActions.push({
            kind,
            step: s,
            rgbaMode: r.pick(rgbaModes),
            sourceLang: r.pick(langPool),
            preAborted: s > 7 && r.bool(0.10),
            useWorkerFalse: s > 7 && r.bool(0.08),
            spawnThrow: s > 7 && r.bool(0.16) ? `ppocr-fuzz-spawn-${seed}-${s}` : null,
            postThrow: s > 7 && r.bool(0.12) ? `ppocr-fuzz-post-${seed}-${s}` : null,
            expItems: makeOcrItemList(r, `w-${s}`, r.int(1, 3)),
            fbItems: makeOcrItemList(r, `fb-${s}`, r.int(1, 2)),
          });
        } else if (kind === 'ping') {
          fuzzActions.push({
            kind,
            step: s,
            preAborted: s > 7 && r.bool(0.12),
            spawnThrow: s > 7 && r.bool(0.15) ? `ppocr-fuzz-ping-spawn-${seed}-${s}` : null,
            postThrow: s > 7 && r.bool(0.12) ? `ppocr-fuzz-ping-post-${seed}-${s}` : null,
          });
        } else if (kind === 'emit-ready') {
          fuzzActions.push({ kind, step: s, lang: r.pick(langPool) });
        } else if (kind === 'emit-status') {
          fuzzActions.push({ kind, step: s, target: r.pick(['pending', 'pending', 'settled', 'unknown']), idx: r.int(0, 15), text: `ocr-st-${seed}-${s}` });
        } else if (kind === 'emit-result') {
          fuzzActions.push({ kind, step: s, mismatch: r.bool(0.15), idx: r.int(0, 15), lang: r.pick(langPool) });
        } else if (kind === 'emit-pong') {
          fuzzActions.push({ kind, step: s, mismatch: r.bool(0.15), idx: r.int(0, 15) });
        } else if (kind === 'emit-job-error') {
          fuzzActions.push({ kind, step: s, idx: r.int(0, 15), errName: r.pick(['Error', 'PaddleOcrInferError', 'TypeError']), errMsg: `ocr-jerr-${seed}-${s}` });
        } else if (kind === 'abort-job') {
          fuzzActions.push({ kind, step: s, preferOcr: s === 5 || r.bool(0.65), idx: r.int(0, 15) });
        } else if (kind === 'crash-worker') {
          fuzzActions.push({ kind, step: s, mode: r.pick(['onerror', 'onmessageerror', 'fatal']), msg: `ocr-crash-${seed}-${s}` });
        } else if (kind === 'terminate-client') {
          fuzzActions.push({ kind, step: s, reason: `ocr-term-${seed}-${s}` });
        } else {
          fuzzActions.push({ kind: 'stale-dead-flood', step: s, idx: r.int(0, 15) });
        }
      }

      const runStatefulOcrBridgeTrace = async (actions, cap, verifyAssertions) => {
        const h = makeMockHarness();
        const fRng = createRng('ocr:ppocr-worker-bridge-payloads', seed);
        let actualFallbackCalls = 0;
        const client = createOcrWorkerClient({
          WorkerCtor: h.WorkerCtor,
          maxPending: cap,
          fallbackOcr: async (args) => {
            actualFallbackCalls++;
            return args.opts._fbItems;
          },
        });

        const oracle = {
          activeWorker: null,
          deadWorkers: [],
          ready: false,
          lastLang: null,
          seq: 0,
          pending: new Map(),
          settledIds: [],
          allJobs: [],
          fallbackCalls: 0,
        };
        const transcript = [];

        const trackJob = (job, promise) => {
          oracle.allJobs.push(job);
          promise.then(
            (val) => { job.settled = true; job.actualOutcome = { ok: true, value: val }; },
            (err) => { job.settled = true; job.actualOutcome = { ok: false, name: err?.name || 'Error', message: err?.message || String(err) }; }
          );
        };

        for (let stepIdx = 0; stepIdx < actions.length; stepIdx++) {
          const act = actions[stepIdx];
          if (act.kind === 'ocr') {
            const fx = makeOcrRgbaFixture(fRng, act.rgbaMode, imgW, imgH);
            const ac = new AbortController();
            if (act.preAborted) ac.abort();
            const job = {
              id: null,
              kind: 'ocr',
              step: act.step,
              ac,
              expItems: act.expItems,
              fbItems: act.fbItems,
              statusLog: [],
              oracleStatus: [],
              settled: false,
              actualOutcome: null,
              oracleOutcome: null,
            };
            const ocrOpts = {
              ...fx.callOpts,
              signal: ac.signal,
              useWorker: act.useWorkerFalse ? false : undefined,
              onStatus: (t) => job.statusLog.push(t),
              textDetLimitSideLen: 960,
              _fbItems: act.fbItems,
            };

            const willHitWorker = !act.preAborted && !act.useWorkerFalse && oracle.pending.size < cap;
            const willSpawnThrow = willHitWorker && oracle.activeWorker === null && Boolean(act.spawnThrow);
            const willPostThrow = willHitWorker && !willSpawnThrow && Boolean(act.postThrow);
            if (willSpawnThrow) h.armSpawnThrow(act.spawnThrow);
            if (willPostThrow) h.armPostThrow(act.postThrow);

            const p = fx.asRaw
              ? client.ocr(fx.input, imgW, imgH, act.sourceLang, ocrOpts)
              : client.ocr(fx.input, act.sourceLang, ocrOpts);
            h.clearArmed();
            trackJob(job, p);

            if (act.preAborted) {
              job.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'Aborted' };
            } else if (act.useWorkerFalse) {
              oracle.fallbackCalls++;
              job.oracleOutcome = { ok: true, value: act.fbItems };
            } else if (oracle.pending.size >= cap) {
              job.oracleOutcome = { ok: false, name: 'Error', msgSub: 'pending capacity exceeded' };
            } else if (willSpawnThrow) {
              oracle.fallbackCalls++;
              job.oracleOutcome = { ok: true, value: act.fbItems };
            } else {
              if (oracle.activeWorker === null) {
                oracle.activeWorker = h.latest();
                oracle.ready = false;
                oracle.lastLang = null;
              }
              job.id = ++oracle.seq;
              const lastRec = oracle.activeWorker.messages.at(-1);
              if (verifyAssertions) {
                const transferOk = lastRec &&
                  lastRec.data.type === 'ocr' &&
                  lastRec.data.id === job.id &&
                  lastRec.data.sourceLang === act.sourceLang &&
                  lastRec.data.width === imgW &&
                  lastRec.data.height === imgH &&
                  deepEqual(lastRec.data.opts, { predictParams: { textDetLimitSideLen: 960 } }) &&
                  lastRec.data.opts._fbItems === undefined &&
                  lastRec.transfer?.length === 1 &&
                  lastRec.transfer[0] === lastRec.data.rgbaBuffer &&
                  (fx.zeroCopy
                    ? lastRec.data.rgbaBuffer === fx.backing
                    : lastRec.data.rgbaBuffer !== fx.backing) &&
                  deepEqual(lastRec.rgbaCopy, fx.expected);
                check(
                  transferOk,
                  'ocr.ppocr-worker-oracle-state',
                  `fuzz ocr transfer mismatch at step ${stepIdx} (${act.rgbaMode})`,
                  { seed, stepIdx, rgbaMode: act.rgbaMode, zeroCopy: fx.zeroCopy }
                );
              }
              if (willPostThrow) {
                if (!oracle.ready) {
                  oracle.deadWorkers.push(oracle.activeWorker);
                  oracle.activeWorker = null;
                  oracle.ready = false;
                  oracle.lastLang = null;
                  for (const other of oracle.pending.values()) {
                    oracle.settledIds.push(other.id);
                    other.oracleOutcome = { ok: false, name: 'Error', msgSub: 'postMessage failed before readiness' };
                  }
                  oracle.pending.clear();
                  oracle.fallbackCalls++;
                  oracle.settledIds.push(job.id);
                  job.oracleOutcome = { ok: true, value: act.fbItems };
                } else {
                  oracle.settledIds.push(job.id);
                  job.oracleOutcome = { ok: false, name: 'Error', msgSub: act.postThrow };
                }
              } else {
                oracle.pending.set(job.id, job);
              }
            }
          } else if (act.kind === 'ping') {
            const ac = new AbortController();
            if (act.preAborted) ac.abort();
            const job = {
              id: null,
              kind: 'ping',
              step: act.step,
              ac,
              statusLog: [],
              oracleStatus: [],
              settled: false,
              actualOutcome: null,
              oracleOutcome: null,
            };
            const willHitWorker = !act.preAborted && oracle.pending.size < cap;
            const willSpawnThrow = willHitWorker && oracle.activeWorker === null && Boolean(act.spawnThrow);
            const willPostThrow = willHitWorker && !willSpawnThrow && Boolean(act.postThrow);
            if (willSpawnThrow) h.armSpawnThrow(act.spawnThrow);
            if (willPostThrow) h.armPostThrow(act.postThrow);

            const p = client.ping({ signal: ac.signal });
            h.clearArmed();
            trackJob(job, p);

            if (act.preAborted) {
              job.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'Aborted' };
            } else if (oracle.pending.size >= cap) {
              job.oracleOutcome = { ok: false, name: 'Error', msgSub: 'pending capacity exceeded' };
            } else if (willSpawnThrow) {
              job.oracleOutcome = { ok: false, name: 'Error', msgSub: act.spawnThrow };
            } else {
              if (oracle.activeWorker === null) {
                oracle.activeWorker = h.latest();
                oracle.ready = false;
                oracle.lastLang = null;
              }
              job.id = ++oracle.seq;
              if (willPostThrow) {
                oracle.settledIds.push(job.id);
                job.oracleOutcome = { ok: false, name: 'Error', msgSub: act.postThrow };
              } else {
                oracle.pending.set(job.id, job);
              }
            }
          } else if (act.kind === 'emit-ready' && oracle.activeWorker) {
            oracle.activeWorker.emitMessage({ type: 'ready', lang: act.lang });
            oracle.ready = true;
            if (act.lang) oracle.lastLang = act.lang;
          } else if (act.kind === 'emit-status' && oracle.activeWorker) {
            let targetId = 999000 + act.idx;
            if (act.target === 'pending' && oracle.pending.size > 0) {
              const arr = [...oracle.pending.values()];
              const target = arr[act.idx % arr.length];
              targetId = target.id;
              if (target.kind === 'ocr') target.oracleStatus.push(act.text);
            } else if (act.target === 'settled' && oracle.settledIds.length > 0) {
              targetId = oracle.settledIds[act.idx % oracle.settledIds.length];
            }
            oracle.activeWorker.emitMessage({ type: 'status', id: targetId, text: act.text });
          } else if (act.kind === 'emit-result' && oracle.activeWorker) {
            const pendArr = [...oracle.pending.values()];
            if (act.mismatch) {
              const pings = pendArr.filter((j) => j.kind === 'ping');
              if (pings.length > 0) {
                oracle.activeWorker.emitMessage({ type: 'result', id: pings[act.idx % pings.length].id, items: [], lang: act.lang });
              }
            } else {
              const ocrs = pendArr.filter((j) => j.kind === 'ocr');
              if (ocrs.length > 0) {
                const target = ocrs[act.idx % ocrs.length];
                oracle.activeWorker.emitMessage({ type: 'result', id: target.id, items: target.expItems, lang: act.lang });
                oracle.ready = true;
                if (act.lang) oracle.lastLang = act.lang;
                oracle.pending.delete(target.id);
                oracle.settledIds.push(target.id);
                target.oracleOutcome = { ok: true, value: target.expItems };
              }
            }
          } else if (act.kind === 'emit-pong' && oracle.activeWorker) {
            const pendArr = [...oracle.pending.values()];
            if (act.mismatch) {
              const ocrs = pendArr.filter((j) => j.kind === 'ocr');
              if (ocrs.length > 0) {
                oracle.activeWorker.emitMessage({ type: 'pong', id: ocrs[act.idx % ocrs.length].id });
              }
            } else {
              const pings = pendArr.filter((j) => j.kind === 'ping');
              if (pings.length > 0) {
                const target = pings[act.idx % pings.length];
                oracle.activeWorker.emitMessage({ type: 'pong', id: target.id });
                oracle.ready = true;
                oracle.pending.delete(target.id);
                oracle.settledIds.push(target.id);
                target.oracleOutcome = { ok: true, value: { ok: true, id: target.id } };
              }
            }
          } else if (act.kind === 'emit-job-error' && oracle.activeWorker && oracle.pending.size > 0) {
            const arr = [...oracle.pending.values()];
            const target = arr[act.idx % arr.length];
            oracle.activeWorker.emitMessage({ type: 'error', id: target.id, message: act.errMsg, name: act.errName });
            oracle.pending.delete(target.id);
            oracle.settledIds.push(target.id);
            target.oracleOutcome = { ok: false, name: act.errName, msgSub: act.errMsg };
          } else if (act.kind === 'abort-job' && oracle.pending.size > 0) {
            const arr = [...oracle.pending.values()];
            const ocrs = arr.filter((j) => j.kind === 'ocr');
            const pool = act.preferOcr && ocrs.length > 0 ? ocrs : arr;
            const target = pool[act.idx % pool.length];
            const prevW = oracle.activeWorker;
            target.ac.abort();
            oracle.pending.delete(target.id);
            oracle.settledIds.push(target.id);
            target.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'Aborted' };
            if (target.kind === 'ocr') {
              if (verifyAssertions && prevW) {
                const hasCancel = prevW.messages.some((m) => m.data?.type === 'cancel' && m.data?.id === target.id);
                check(hasCancel && prevW.terminated, 'ocr.ppocr-worker-oracle-state', `fuzz abort ocr did not cancel+terminate at step ${stepIdx}`, { seed, stepIdx, id: target.id });
              }
              if (prevW) oracle.deadWorkers.push(prevW);
              oracle.activeWorker = null;
              oracle.ready = false;
              oracle.lastLang = null;
              for (const other of oracle.pending.values()) {
                oracle.settledIds.push(other.id);
                other.oracleOutcome = { ok: false, name: 'AbortError', msgSub: 'restarted after cancellation' };
              }
              oracle.pending.clear();
            }
          } else if (act.kind === 'crash-worker' && oracle.activeWorker) {
            const wasReady = oracle.ready;
            const w = oracle.activeWorker;
            let expErr = act.msg;
            if (act.mode === 'onerror') w.emitError(act.msg);
            else if (act.mode === 'onmessageerror') {
              expErr = 'message deserialization error';
              w.emitMessageError();
            } else {
              w.emitMessage({ type: 'fatal', message: act.msg });
            }
            oracle.deadWorkers.push(w);
            oracle.activeWorker = null;
            oracle.ready = false;
            oracle.lastLang = null;
            for (const entry of oracle.pending.values()) {
              oracle.settledIds.push(entry.id);
              if (entry.kind === 'ocr' && !wasReady) {
                oracle.fallbackCalls++;
                entry.oracleOutcome = { ok: true, value: entry.fbItems };
              } else {
                entry.oracleOutcome = { ok: false, name: 'Error', msgSub: expErr };
              }
            }
            oracle.pending.clear();
          } else if (act.kind === 'terminate-client') {
            client.terminate(act.reason);
            if (oracle.activeWorker) {
              oracle.deadWorkers.push(oracle.activeWorker);
              oracle.activeWorker = null;
            }
            oracle.ready = false;
            oracle.lastLang = null;
            for (const entry of oracle.pending.values()) {
              oracle.settledIds.push(entry.id);
              entry.oracleOutcome = { ok: false, name: 'Error', msgSub: act.reason };
            }
            oracle.pending.clear();
          } else if (act.kind === 'stale-dead-flood' && oracle.deadWorkers.length > 0) {
            const dw = oracle.deadWorkers[act.idx % oracle.deadWorkers.length];
            const activeIds = [...oracle.pending.keys()];
            const targetId = activeIds.length > 0
              ? activeIds[act.idx % activeIds.length]
              : (oracle.settledIds.length > 0 ? oracle.settledIds[act.idx % oracle.settledIds.length] : 1);
            dw.emitStaleMessage({ type: 'status', id: targetId, text: 'dead-flood-status' });
            dw.emitStaleMessage({ type: 'ready', lang: 'dead-lang' });
            dw.emitStaleMessage({ type: 'result', id: targetId, items: [], lang: 'dead-lang' });
            dw.emitStaleMessage({ type: 'pong', id: targetId });
            dw.emitStaleError('dead-flood-error');
          }

          await flushMicrotasks(4);

          if (verifyAssertions) {
            check(
              client.isReady() === oracle.ready &&
              client.pendingCount() === oracle.pending.size &&
              client.lastLang() === oracle.lastLang &&
              client.pendingCount() <= cap &&
              actualFallbackCalls === oracle.fallbackCalls,
              'ocr.ppocr-worker-oracle-state',
              `state diverged from reference oracle at step ${stepIdx} (${act.kind}): got(ready=${client.isReady()},pending=${client.pendingCount()},lang=${client.lastLang()},fb=${actualFallbackCalls}) exp(ready=${oracle.ready},pending=${oracle.pending.size},lang=${oracle.lastLang},fb=${oracle.fallbackCalls})`,
              { seed, stepIdx, kind: act.kind }
            );
          }
          transcript.push({
            step: stepIdx,
            kind: act.kind,
            ready: client.isReady(),
            pending: client.pendingCount(),
            lang: client.lastLang(),
            spawns: h.instances.length,
            fbCalls: actualFallbackCalls,
          });
        }

        const drainReason = `ppocr-fuzz-end-drain-${seed}`;
        client.terminate(drainReason);
        for (const entry of oracle.pending.values()) {
          entry.oracleOutcome = { ok: false, name: 'Error', msgSub: drainReason };
        }
        oracle.pending.clear();
        oracle.ready = false;
        oracle.lastLang = null;
        await flushMicrotasks(4);

        for (const j of oracle.allJobs) {
          j.ac.abort();
        }
        await flushMicrotasks(2);

        if (verifyAssertions) {
          check(
            client.pendingCount() === 0 && client.isReady() === false && client.lastLang() === null,
            'ocr.ppocr-worker-oracle-state',
            `fuzz drain left residual state: pending=${client.pendingCount()} ready=${client.isReady()} lang=${client.lastLang()}`,
            { seed }
          );
          for (const j of oracle.allJobs) {
            const o = j.oracleOutcome;
            const a = j.actualOutcome;
            const outcomeOk = j.settled && a !== null && o !== null && (
              o.ok
                ? (a.ok === true && deepEqual(a.value, o.value))
                : (a.ok === false && a.name === o.name && String(a.message).includes(o.msgSub))
            );
            check(
              outcomeOk && deepEqual(j.statusLog, j.oracleStatus),
              'ocr.ppocr-worker-oracle-settlement-and-callbacks',
              `fuzz job (step ${j.step}, ${j.kind}, id=${j.id}) diverged from oracle: actual=${JSON.stringify(a)} exp=${JSON.stringify(o)}`,
              { seed, step: j.step, kind: j.kind, id: j.id, st: j.statusLog, expSt: j.oracleStatus }
            );
          }
        }

        return {
          transcript,
          outcomes: oracle.allJobs.map((j) => ({
            step: j.step,
            kind: j.kind,
            id: j.id,
            out: j.actualOutcome,
            st: j.statusLog,
          })),
        };
      };

      const run1 = await runStatefulOcrBridgeTrace(fuzzActions, fuzzCap, true);
      const run2 = await runStatefulOcrBridgeTrace(fuzzActions, fuzzCap, false);
      check(
        deepEqual(run1, run2),
        'ocr.ppocr-worker-deterministic-replay',
        'replaying identical stateful ppocr-worker-bridge trace produced divergent outcomes',
        { seed, fuzzCap }
      );

      {
        terminateOcrWorker('pre-ppocr-bridge-reset');
        check(isOcrWorkerReady() === false, 'ocr.ppocr-worker-ocrCanvas-bridge', 'isOcrWorkerReady not false after terminateOcrWorker', { seed });

        const ocH = makeMockHarness();
        const modeCycle = ['canvas-zero', 'desc-transfer', 'desc-false-copy', 'desc-sub-offset'];
        const chosenMode = modeCycle[seed % modeCycle.length];
        const fx1 = makeOcrRgbaFixture(r, chosenMode, imgW, imgH);
        const origBackingLen = fx1.backing.byteLength;
        const st1 = [];
        const expI1 = makeOcrItemList(r, 'oc-1', 2);
        const useFnShorthand = seed % 2 === 1;

        const p1 = useFnShorthand
          ? ocrCanvas(fx1.input, 'fr', (t) => st1.push(t), {
            WorkerCtor: ocH.WorkerCtor,
            textDetLimitSideLen: 1280,
          })
          : ocrCanvas(fx1.input, 'fr', {
            WorkerCtor: ocH.WorkerCtor,
            textDetLimitSideLen: 1280,
            onStatus: (t) => st1.push(t),
          });
        await flushMicrotasks(2);
        const w1 = ocH.latest();
        const m1 = w1.messages.at(-1);
        const moved1 = structuredClone(m1.data.rgbaBuffer, { transfer: [m1.data.rgbaBuffer] });
        check(
          ocH.instances.length === 1 &&
          m1.data.type === 'ocr' &&
          m1.data.sourceLang === 'fr' &&
          deepEqual(m1.data.opts, { predictParams: { textDetLimitSideLen: 1280 } }) &&
          m1.transfer?.length === 1 &&
          m1.transfer[0] === m1.data.rgbaBuffer &&
          (fx1.zeroCopy
            ? (m1.data.rgbaBuffer === fx1.backing && fx1.backing.byteLength === 0)
            : (m1.data.rgbaBuffer !== fx1.backing && fx1.backing.byteLength === origBackingLen && deepEqual(fx1.view, fx1.expected))) &&
          deepEqual(new Uint8ClampedArray(moved1), fx1.expected),
          'ocr.ppocr-worker-ocrCanvas-bridge',
          `ocrCanvas({ WorkerCtor }) transfer or wire message mismatch (${chosenMode})`,
          { seed, chosenMode, useFnShorthand }
        );
        w1.emitMessage({ type: 'status', id: m1.data.id, text: 'oc-status' });
        w1.emitMessage({ type: 'result', id: m1.data.id, items: expI1, lang: 'fr' });
        const gotI1 = await p1;
        check(
          deepEqual(gotI1, expI1) &&
          deepEqual(st1, ['oc-status']) &&
          isOcrWorkerReady() === true,
          'ocr.ppocr-worker-ocrCanvas-bridge',
          'ocrCanvas({ WorkerCtor }) did not resolve exact items, callbacks, or readiness',
          { seed, gotI1, st1, ready: isOcrWorkerReady() }
        );

        const ac2 = new AbortController();
        const fx2 = makeOcrRgbaFixture(r, 'desc-default-copy', imgW, imgH);
        const p2 = ocrCanvas(fx2.input, 'fr', {
          WorkerCtor: ocH.WorkerCtor,
          signal: ac2.signal,
        });
        await flushMicrotasks(2);
        check(ocH.instances.length === 1, 'ocr.ppocr-worker-ocrCanvas-bridge', 'consecutive ocrCanvas did not reuse ready worker', { seed });
        const id2 = w1.messages.at(-1).data.id;
        ac2.abort();
        let err2 = null;
        try { await p2; } catch (e) { err2 = e; }
        w1.emitStaleMessage({ type: 'result', id: id2, items: makeOcrItemList(r, 'stale-oc', 1), lang: 'fr' });
        check(
          err2?.name === 'AbortError' &&
          w1.terminated === true &&
          w1.messages.some((m) => m.data?.type === 'cancel' && m.data?.id === id2) &&
          isOcrWorkerReady() === false,
          'ocr.ppocr-worker-ocrCanvas-bridge',
          'ocrCanvas mid-flight abort failed cancel/terminate/readiness reset',
          { seed, err2: err2?.name, terminated: w1.terminated, ready: isOcrWorkerReady() }
        );

        const expI3 = makeOcrItemList(r, 'oc-respawn', 2);
        const fx3 = makeOcrRgbaFixture(r, 'canvas-zero', imgW, imgH);
        const p3 = ocrCanvas(fx3.input, 'ja', {
          WorkerCtor: ocH.WorkerCtor,
        });
        await flushMicrotasks(2);
        const w2 = ocH.latest();
        w2.emitMessage({ type: 'result', id: w2.messages.at(-1).data.id, items: expI3, lang: 'ja' });
        const gotI3 = await p3;
        check(
          ocH.instances.length === 2 && w2 !== w1 && deepEqual(gotI3, expI3) && isOcrWorkerReady() === true,
          'ocr.ppocr-worker-ocrCanvas-bridge',
          'ocrCanvas failed clean respawn after abort',
          { seed, spawns: ocH.instances.length }
        );

        const ocThrowH = makeMockHarness();
        ocThrowH.armSpawnThrow(`oc-ctor-fail-${seed}`);
        const expOcFb = makeOcrItemList(r, 'oc-fb', 2);
        const fx4 = makeOcrRgbaFixture(r, 'desc-false-copy', imgW, imgH);
        const gotOcFb = await ocrCanvas(fx4.input, 'fr', {
          WorkerCtor: ocThrowH.WorkerCtor,
          fallbackOcr: async () => expOcFb,
        });
        check(
          deepEqual(gotOcFb, expOcFb) && w2.terminated === true && isOcrWorkerReady() === false,
          'ocr.ppocr-worker-ocrCanvas-bridge',
          'ocrCanvas constructor throw fallback or WorkerCtor replacement failed',
          { seed, gotOcFb }
        );

        const customPingH = makeMockHarness();
        const pCustomPing = pingOcrWorker({ WorkerCtor: customPingH.WorkerCtor });
        await flushMicrotasks(2);
        const cpw = customPingH.latest();
        const cpId = cpw.messages.at(-1).data.id;
        cpw.emitMessage({ type: 'pong', id: cpId });
        const cpRes = await pCustomPing;
        check(
          deepEqual(cpRes, { ok: true, id: cpId }) && isOcrWorkerReady() === true,
          'ocr.ppocr-worker-global-lifecycle-helpers',
          `pingOcrWorker({ WorkerCtor }) handshake failed: ${JSON.stringify(cpRes)} ready=${isOcrWorkerReady()}`,
          { seed, cpRes }
        );
        terminateOcrWorker('custom-ping-teardown');
        check(
          cpw.terminated === true && isOcrWorkerReady() === false,
          'ocr.ppocr-worker-global-lifecycle-helpers',
          'terminateOcrWorker() did not terminate custom worker or clear readiness',
          { seed }
        );

        const hadGlobalWorker = Object.prototype.hasOwnProperty.call(globalThis, 'Worker');
        const prevGlobalWorker = globalThis.Worker;
        const gH = makeMockHarness();
        try {
          globalThis.Worker = gH.WorkerCtor;
          const pGlobalPing = pingOcrWorker();
          await flushMicrotasks(2);
          const gw = gH.latest();
          const pingId = gw.messages.at(-1).data.id;
          gw.emitMessage({ type: 'pong', id: pingId });
          const pongRes = await pGlobalPing;
          check(
            deepEqual(pongRes, { ok: true, id: pingId }) && isOcrWorkerReady() === true,
            'ocr.ppocr-worker-global-lifecycle-helpers',
            `pingOcrWorker() handshake failed: ${JSON.stringify(pongRes)} ready=${isOcrWorkerReady()}`,
            { seed, pongRes }
          );
          terminateOcrWorker('global-ppocr-teardown');
          check(
            gw.terminated === true && isOcrWorkerReady() === false,
            'ocr.ppocr-worker-global-lifecycle-helpers',
            'terminateOcrWorker() did not terminate global worker or clear readiness',
            { seed, terminated: gw.terminated, ready: isOcrWorkerReady() }
          );
        } finally {
          terminateOcrWorker('global-ppocr-finally');
          if (hadGlobalWorker) globalThis.Worker = prevGlobalWorker;
          else delete globalThis.Worker;
        }
      }

      await new Promise((res) => setImmediate(res));
      check(
        unhandled.length === 0,
        'ocr.ppocr-worker-zero-unhandled',
        `observed ${unhandled.length} unhandled rejection(s) in ppocr-worker-bridge DST`,
        { seed, count: unhandled.length, first: unhandled[0]?.message || String(unhandled[0] || '') }
      );
    } finally {
      terminateOcrWorker('dst-ppocr-finally-cleanup');
      process.off('unhandledRejection', onUnhandled);
    }
  });

  await runPart(violations, async () => {
    const createOcrWorkerHandler = ocrWorkerMod?.createOcrWorkerHandler;
    const createLayoutWorkerHandler = layoutWorkerMod?.createLayoutWorkerHandler;
    const createTranslateWorkerHandler = translateWorkerMod?.createTranslateWorkerHandler;
    check(
      typeof createOcrWorkerHandler === 'function' &&
      typeof createLayoutWorkerHandler === 'function' &&
      typeof createTranslateWorkerHandler === 'function',
      'ocr.real-worker-handler-exports',
      'workers/*.worker.js must export createOcrWorkerHandler, createLayoutWorkerHandler, and createTranslateWorkerHandler',
      { seed }
    );

    const r = createRng('ocr:real-workers-and-wave-a', seed);
    const malformedInputs = [null, undefined, 0, 42, 'bad-msg', true, [], { type: 'unknown' }];

    const ocrPosted = [];
    let ocrAttempt = 0;
    class FakeCvMat {
      constructor(img) {
        this.img = img;
        this.deleted = false;
      }
      delete() {
        this.deleted = true;
      }
    }
    const createdMats = [];
    const ocrHandler = createOcrWorkerHandler({
      postMessage: (m) => ocrPosted.push(m),
      maxCancelledIds: 2048,
      loadEngine: async () => ({
        cv: {
          Mat: FakeCvMat,
          matFromImageData: (img) => {
            const mat = new FakeCvMat(img);
            createdMats.push(mat);
            return mat;
          },
        },
        predict: async () => {
          ocrAttempt++;
          if (ocrAttempt === 1) throw new Error(`ocr-engine-transient-${seed}`);
          return [{
            items: [{ text: `OCR_OK_${seed}_${ocrAttempt}`, score: 0.96, box: [[0, 0], [12, 0], [12, 8], [0, 8]] }],
          }];
        },
      }),
    });

    for (const bad of malformedInputs) ocrHandler.onMessage(bad);
    ocrHandler.onMessage({ data: { type: 'ping', id: 101 } });
    const hugeCancelIds = Array.from({ length: 2400 }, (_, i) => 50000 + i);
    ocrHandler.onMessage({ data: { type: 'cancel', ids: hugeCancelIds } });
    const ocrCapState = ocrHandler.getState();
    recordCoverage('ocr.real-worker.ocr-handler');
    check(
      ocrPosted.some((m) => m.type === 'pong' && m.id === 101) &&
      ocrCapState.cancelledCount <= 2048 && ocrCapState.cancelledCount === 2048,
      'ocr.real-ocr-worker-ping-and-cancel-cap',
      `OCR worker ping/cancel-cap failed: count=${ocrCapState.cancelledCount}`,
      { seed, ocrCapState }
    );

    const rgbaBuf1 = new Uint8ClampedArray(4 * 4 * 4).buffer;
    const rgbaBuf2 = new Uint8ClampedArray(4 * 4 * 4).buffer;
    ocrHandler.onMessage({ data: { type: 'ocr', id: 1, rgbaBuffer: rgbaBuf1, width: 4, height: 4, sourceLang: 'fr' } });
    ocrHandler.onMessage({ data: { type: 'ocr', id: 2, rgbaBuffer: rgbaBuf2, width: 4, height: 4, sourceLang: 'fr' } });
    await ocrHandler.flushQueue();
    const ocrErr1 = ocrPosted.find((m) => m.type === 'error' && m.id === 1);
    const ocrRes2 = ocrPosted.find((m) => m.type === 'result' && m.id === 2);
    check(
      Boolean(ocrErr1) && Boolean(ocrRes2) && ocrRes2.items.length === 1 &&
      ocrRes2.items[0].text === `OCR_OK_${seed}_2` &&
      createdMats.length === 2 && createdMats.every((m) => m.deleted === true),
      'ocr.real-ocr-worker-queue-recovery',
      'OCR worker serial queue did not recover cleanly after rejection or leaked cv.Mat',
      { seed, ocrErr1, ocrRes2, mats: createdMats.length }
    );

    const layPosted = [];
    let layRunCount = 0;
    const layHandler = createLayoutWorkerHandler({
      postMessage: (m) => layPosted.push(m),
      maxCancelledIds: 2048,
      loadEngine: async () => ({ backend: 'webgpu', session: { id: 1 } }),
      fallbackEngine: async () => ({ backend: 'wasm', session: { id: 2 } }),
      runSession: async (eng) => {
        layRunCount++;
        if (layRunCount === 1) throw new Error(`layout-session-fail-${seed}`);
        return {
          regions: [{ id: 0, label: 'Text', score: 0.91, x: 10, y: 20, w: 100, h: 40 }],
          backend: eng?.backend || 'wasm',
        };
      },
    });
    for (const bad of malformedInputs) layHandler.onMessage(bad);
    layHandler.onMessage({ data: { type: 'ping', id: 202 } });
    layHandler.onMessage({ data: { type: 'cancel', ids: hugeCancelIds } });
    const layCapState = layHandler.getState();
    recordCoverage('ocr.real-worker.layout-handler');
    check(
      layPosted.some((m) => m.type === 'pong' && m.id === 202) &&
      layCapState.cancelledCount <= 2048 && layCapState.cancelledCount === 2048,
      'ocr.real-layout-worker-ping-and-cancel-cap',
      `Layout worker ping/cancel-cap failed: count=${layCapState.cancelledCount}`,
      { seed, layCapState }
    );
    layHandler.onMessage({
      data: {
        type: 'detect',
        id: 11,
        rgbaBuffer: new Uint8ClampedArray(4 * 4 * 4).buffer,
        imgW: 4,
        imgH: 4,
        pageW: 595,
        pageH: 842,
      },
    });
    layHandler.onMessage({
      data: {
        type: 'detect',
        id: 12,
        rgbaBuffer: new Uint8ClampedArray(4 * 4 * 4).buffer,
        imgW: 4,
        imgH: 4,
        pageW: 595,
        pageH: 842,
      },
    });
    await layHandler.flushQueue();
    const layRes11 = layPosted.find((m) => m.type === 'result' && m.id === 11);
    const layRes12 = layPosted.find((m) => m.type === 'result' && m.id === 12);
    check(
      Boolean(layRes11 || layPosted.some((m) => m.type === 'error' && m.id === 11)) &&
      Boolean(layRes12) && layRes12.regions.length === 1,
      'ocr.real-layout-worker-queue-recovery',
      'Layout worker serial queue failed recovery after rejection',
      { seed, layPosted }
    );

    const trPosted = [];
    let trClockMs = 1000;
    let trPipeCalls = 0;
    class FakeTextStreamer {
      constructor(_tok, cfg) {
        this.cb = cfg.callback_function;
      }
      push(chunk) {
        this.cb(chunk);
      }
    }
    const trHandler = createTranslateWorkerHandler({
      postMessage: (m) => trPosted.push(m),
      now: () => trClockMs,
      tokenEmitIntervalMs: 90,
      maxCancelledIds: 2048,
      TextStreamer: FakeTextStreamer,
      getPipe: async () => {
        const fn = async (_messages, opts) => {
          trPipeCalls++;
          if (trPipeCalls === 1) throw new Error(`translate-pipe-fail-${seed}`);
          if (opts?.streamer) {
            trClockMs += 100;
            opts.streamer.push('Hello');
            trClockMs += 20;
            opts.streamer.push(' mid');
            trClockMs += 95;
            opts.streamer.push(' world');
          }
          return [{ generated_text: [{ role: 'assistant', content: `Hello mid world ${seed}` }] }];
        };
        fn.tokenizer = {};
        return fn;
      },
    });
    for (const bad of malformedInputs) trHandler.onMessage(bad);
    trHandler.onMessage({ data: { type: 'ping', id: 303 } });
    trHandler.onMessage({ data: { type: 'cancel', ids: hugeCancelIds } });
    const trCapState = trHandler.getState();
    recordCoverage('ocr.real-worker.translate-handler');
    check(
      trPosted.some((m) => m.type === 'pong' && m.id === 303) &&
      trCapState.cancelledCount <= 2048 && trCapState.cancelledCount === 2048,
      'ocr.real-translate-worker-ping-and-cancel-cap',
      `Translate worker ping/cancel-cap failed: count=${trCapState.cancelledCount}`,
      { seed, trCapState }
    );
    trHandler.onMessage({ data: { id: 21, text: 'Bonjour un', sourceLang: 'fr', targetLang: 'en' } });
    trHandler.onMessage({ data: { id: 22, text: 'Bonjour deux', sourceLang: 'fr', targetLang: 'en' } });
    await trHandler.flushQueue();
    const trErr21 = trPosted.find((m) => m.id === 21 && m.error);
    const trRes22 = trPosted.find((m) => m.id === 22 && typeof m.text === 'string' && !m.type);
    const trToks22 = trPosted.filter((m) => m.type === 'token' && m.id === 22);
    check(
      Boolean(trErr21) && trRes22?.text === `Hello mid world ${seed}` && trToks22.length === 2,
      'ocr.real-translate-worker-queue-and-clock',
      `Translate worker recovery/clock failed: err21=${JSON.stringify(trErr21)} res22=${JSON.stringify(trRes22)} toks=${trToks22.length}`,
      { seed, trErr21, trRes22, trToks22 }
    );

    const makeDetachingCrashWorker = (fatalMsg) => class DetachingCrashWorker {
      constructor() {
        this.onmessage = null;
        this.onerror = null;
        this.terminated = false;
      }
      postMessage(msg, transfer = []) {
        structuredClone(msg, { transfer });
        queueMicrotask(() => {
          if (!this.terminated && typeof this.onmessage === 'function') {
            this.onmessage({ data: { type: 'fatal', message: fatalMsg } });
          }
        });
      }
      terminate() {
        this.terminated = true;
      }
    };

    const rawW = 8;
    const rawH = 6;
    const rawByteLen = rawW * rawH * 4;
    const ocrOrigPx = new Uint8ClampedArray(rawByteLen);
    for (let i = 0; i < rawByteLen; i++) ocrOrigPx[i] = (i * 17 + seed) & 255;
    const ocrExpectedSnap = new Uint8ClampedArray(ocrOrigPx);
    let ocrFbSawIntact = false;
    const ocrDetachClient = ocrMod.createOcrWorkerClient({
      WorkerCtor: makeDetachingCrashWorker(`ocr-pre-ready-detach-${seed}`),
      fallbackOcr: async (args) => {
        const px = args?.rgba || args?.input?.data;
        ocrFbSawIntact = Boolean(
          px && px.length === rawByteLen &&
          px[0] === ocrExpectedSnap[0] && px[rawByteLen - 1] === ocrExpectedSnap[rawByteLen - 1]
        );
        return [{ text: 'INTACT_OCR_FB', score: 0.99, x0: 0, y0: 0, x1: 8, y1: 6 }];
      },
    });
    const ocrDetachRes = await ocrDetachClient.ocr({ data: ocrOrigPx, width: rawW, height: rawH, transferBuffer: true }, 'fr');
    recordCoverage('ocr.pre-ready-detached-buffer-fallback');
    check(
      ocrOrigPx.buffer.byteLength === 0 && ocrFbSawIntact && ocrDetachRes[0]?.text === 'INTACT_OCR_FB',
      'ocr.pre-ready-ocr-detached-buffer-fallback',
      `OCR pre-ready detached-buffer fallback failed: origLen=${ocrOrigPx.buffer.byteLength} intact=${ocrFbSawIntact}`,
      { seed, origLen: ocrOrigPx.buffer.byteLength, ocrFbSawIntact }
    );

    const layOrigPx = new Uint8ClampedArray(rawByteLen);
    for (let i = 0; i < rawByteLen; i++) layOrigPx[i] = (i * 23 + seed) & 255;
    const layExpectedSnap = new Uint8ClampedArray(layOrigPx);
    let layFbSawIntact = false;
    const layDetachClient = ocrMod.createLayoutWorkerClient({
      WorkerCtor: makeDetachingCrashWorker(`lay-pre-ready-detach-${seed}`),
      fallbackDetect: async (args) => {
        const px = args?.rgba;
        layFbSawIntact = Boolean(
          px && px.length === rawByteLen &&
          px[0] === layExpectedSnap[0] && px[rawByteLen - 1] === layExpectedSnap[rawByteLen - 1]
        );
        return [{ id: 0, label: 'Text', score: 0.95, x: 0, y: 0, w: 50, h: 20 }];
      },
    });
    const layDetachRes = await layDetachClient.detect({ data: layOrigPx, width: rawW, height: rawH, transferBuffer: true }, 595, 842);
    check(
      layOrigPx.buffer.byteLength === 0 && layFbSawIntact && layDetachRes[0]?.label === 'Text',
      'ocr.pre-ready-layout-detached-buffer-fallback',
      `Layout pre-ready detached-buffer fallback failed: origLen=${layOrigPx.buffer.byteLength} intact=${layFbSawIntact}`,
      { seed, origLen: layOrigPx.buffer.byteLength, layFbSawIntact }
    );

    check(
      ocrMod.defaultOcrQueue && ocrMod.defaultLayoutQueue && ocrMod.defaultOcrQueue !== ocrMod.defaultLayoutQueue,
      'ocr.decoupled-default-queues',
      'defaultOcrQueue and defaultLayoutQueue must be distinct independent queues',
      { seed }
    );
    let bothRunning = 0;
    let peakParallel = 0;
    let releaseOcr;
    let releaseLay;
    const pQ1 = ocrMod.defaultOcrQueue.enqueue(async () => {
      bothRunning++;
      if (bothRunning > peakParallel) peakParallel = bothRunning;
      await new Promise((res) => { releaseOcr = res; });
      bothRunning--;
      return 'ocr-done';
    });
    const pQ2 = ocrMod.defaultLayoutQueue.enqueue(async () => {
      bothRunning++;
      if (bothRunning > peakParallel) peakParallel = bothRunning;
      await new Promise((res) => { releaseLay = res; });
      bothRunning--;
      return 'lay-done';
    });
    await Promise.resolve();
    await Promise.resolve();
    if (releaseOcr) releaseOcr();
    if (releaseLay) releaseLay();
    const [q1Out, q2Out] = await Promise.all([pQ1, pQ2]);
    recordCoverage('ocr.parallel-default-queues');
    check(
      peakParallel === 2 && q1Out === 'ocr-done' && q2Out === 'lay-done',
      'ocr.parallel-default-queues-concurrent',
      `defaultOcrQueue and defaultLayoutQueue did not run in parallel (peak=${peakParallel})`,
      { seed, peakParallel }
    );

    let capturedLayoutUrl = null;
    class CustomPingLayoutWorker {
      constructor(url) {
        capturedLayoutUrl = String(url);
        this.onmessage = null;
        this.terminated = false;
      }
      postMessage(msg) {
        if (msg?.type === 'ping') {
          queueMicrotask(() => {
            if (!this.terminated && typeof this.onmessage === 'function') {
              this.onmessage({ data: { type: 'pong', id: msg.id } });
            }
          });
        }
      }
      terminate() {
        this.terminated = true;
      }
    }
    const customUrl = `blob:dst-layout-ping-${seed}`;
    const lp = await ocrMod.pingLayoutWorker({ WorkerCtor: CustomPingLayoutWorker, workerUrl: customUrl });
    ocrMod.terminateLayoutWorker('dst-custom-ping-done');
    recordCoverage('ocr.ping-layout-worker-custom');
    check(
      lp?.ok === true && capturedLayoutUrl === customUrl && ocrMod.isLayoutWorkerReady() === false,
      'ocr.pingLayoutWorker-custom-url',
      `pingLayoutWorker({ WorkerCtor, workerUrl }) failed: res=${JSON.stringify(lp)} url=${capturedLayoutUrl}`,
      { seed, lp, capturedLayoutUrl }
    );

    const errEvents = [];
    const statsBefore = ocrMod.getModelCacheErrorStats();
    const quotaCache = {
      async match() { return null; },
      async put() {
        const e = new Error(`quota-exceeded-${seed}`);
        e.name = 'QuotaExceededError';
        throw e;
      },
    };
    const qFetch = ocrMod.createCachedOcrFetch({
      fetchImpl: async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }),
      openCache: async () => quotaCache,
      onCacheError: (err, meta) => errEvents.push({ name: err?.name, op: meta?.op, cacheName: meta?.cacheName }),
    });
    const qRes = await qFetch(`https://cdn.jsdelivr.net/npm/dst-quota-${seed}.bin`);
    const statsAfter = ocrMod.getModelCacheErrorStats();
    recordCoverage('ocr.model-cache-error-counters');
    check(
      qRes.status === 200 &&
      errEvents.length === 1 && errEvents[0].op === 'put' &&
      qFetch.getCacheErrorCount() === 1 && qFetch.getCachePutErrorCount() === 1 &&
      statsAfter.total >= statsBefore.total + 1 && statsAfter.put >= statsBefore.put + 1,
      'ocr.onCacheError-and-quota-counters',
      `onCacheError/quota counters failed: events=${JSON.stringify(errEvents)} count=${qFetch.getCacheErrorCount()}/${qFetch.getCachePutErrorCount()}`,
      { seed, errEvents, statsBefore, statsAfter }
    );
  });

  await runPart(violations, async () => {
    const verifySha256Bytes = ocrMod?.verifySha256Bytes;
    const createHeronEngineController = ocrMod?.createHeronEngineController;
    const hasCachedLayoutModels = ocrMod?.hasCachedLayoutModels;
    const HERON_MODEL_REVISION = ocrMod?.HERON_MODEL_REVISION;
    const HERON_MODEL_BASE_URL = ocrMod?.HERON_MODEL_BASE_URL;
    const HERON_MODEL_SHA256 = ocrMod?.HERON_MODEL_SHA256;
    const HERON_MODEL_SIZES = ocrMod?.HERON_MODEL_SIZES;
    const isFileCached = translateWorkerMod?.isFileCached;
    const resolveLocalModelRevision = translateWorkerMod?.resolveLocalModelRevision;
    const sha256Hex = stateMod?.sha256Hex;

    check(
      typeof verifySha256Bytes === 'function' &&
      typeof createHeronEngineController === 'function' &&
      typeof hasCachedLayoutModels === 'function' &&
      typeof isFileCached === 'function' &&
      typeof resolveLocalModelRevision === 'function' &&
      typeof sha256Hex === 'function',
      'ocr.supply-chain-exports',
      'missing supply-chain verification exports (verifySha256Bytes, createHeronEngineController, hasCachedLayoutModels, isFileCached, resolveLocalModelRevision)',
      { seed }
    );

    const sha40Re = /^[0-9a-f]{40}$/;
    const sha64Re = /^[0-9a-f]{64}$/;
    check(
      typeof HERON_MODEL_REVISION === 'string' && sha40Re.test(HERON_MODEL_REVISION) &&
      typeof HERON_MODEL_BASE_URL === 'string' &&
      !HERON_MODEL_BASE_URL.includes('/resolve/main') &&
      HERON_MODEL_BASE_URL.endsWith(`/resolve/${HERON_MODEL_REVISION}`) &&
      HERON_MODEL_SHA256 &&
      Object.entries(HERON_MODEL_SHA256).length >= 3 &&
      Object.entries(HERON_MODEL_SHA256).every(([, h]) => typeof h === 'string' && sha64Re.test(h)) &&
      HERON_MODEL_SIZES && Number.isInteger(HERON_MODEL_SIZES['model.onnx']) && HERON_MODEL_SIZES['model.onnx'] > 0,
      'ocr.heron-immutable-pinning',
      'HERON_MODEL_REVISION/BASE_URL/SHA256/SIZES pinning contract violated',
      { seed, HERON_MODEL_REVISION, HERON_MODEL_BASE_URL }
    );

    const r = createRng('ocr:supply-chain-integrity', seed);
    const lengths = [0, 1, 55, 56, 63, 64, 65, 128, r.int(2, 511), r.int(512, 2048)];
    for (let li = 0; li < lengths.length; li++) {
      const len = lengths[li];
      const padBefore = r.int(0, 17);
      const padAfter = r.int(0, 13);
      const backing = new Uint8Array(padBefore + len + padAfter);
      for (let i = 0; i < backing.length; i++) backing[i] = r.int(0, 255);
      const slice = backing.subarray(padBefore, padBefore + len);
      const refHex = createHash('sha256').update(slice).digest('hex');
      const pureHex = sha256Hex(slice);
      check(
        refHex === pureHex,
        'ocr.sha256-pure-vs-openssl-parity',
        `state.sha256Hex diverged from OpenSSL on len=${len}, pad=${padBefore}`,
        { seed, len, padBefore, refHex, pureHex }
      );

      const inputView = li === 1 ? slice.slice().buffer : (li === 3 && len % 2 === 0 && padBefore % 2 === 0 ? new Uint16Array(backing.buffer, padBefore, len / 2) : slice);
      const okSubtle = await verifySha256Bytes(inputView, li % 2 === 0 ? refHex : refHex.toUpperCase(), {
        label: `fuzz-${li}`,
        expectedSize: len,
      });
      const okFallback = await verifySha256Bytes(slice, refHex, {
        label: `fuzz-fb-${li}`,
        forceFallback: true,
        expectedSize: len,
      });
      check(
        okSubtle?.ok === true && okSubtle.sha256 === refHex && okSubtle.byteLength === len &&
        okFallback?.ok === true && okFallback.sha256 === refHex && okFallback.byteLength === len,
        'ocr.verifySha256Bytes-valid-pass',
        `verifySha256Bytes failed on valid buffer len=${len}`,
        { seed, len, okSubtle, okFallback }
      );

      if (len > 0) {
        const tampered = new Uint8Array(slice);
        const flipIdx = r.int(0, len - 1);
        const flipBit = r.int(0, 7);
        tampered[flipIdx] ^= (1 << flipBit);

        let errSubtle = null;
        try {
          await verifySha256Bytes(tampered, refHex, { label: `tamper-${li}` });
        } catch (e) {
          errSubtle = e;
        }
        let errFallback = null;
        try {
          await verifySha256Bytes(tampered, refHex, { label: `tamper-fb-${li}`, forceFallback: true });
        } catch (e) {
          errFallback = e;
        }
        check(
          errSubtle?.code === 'INTEGRITY_MISMATCH' && errSubtle.expected === refHex && errSubtle.actual !== refHex &&
          errFallback?.code === 'INTEGRITY_MISMATCH' && errFallback.expected === refHex && errFallback.actual !== refHex &&
          errSubtle.actual === errFallback.actual,
          'ocr.verifySha256Bytes-single-bit-tamper',
          `single-bit tamper at idx=${flipIdx} bit=${flipBit} did not throw INTEGRITY_MISMATCH in both WebCrypto and fallback`,
          { seed, len, flipIdx, flipBit, sCode: errSubtle?.code, fCode: errFallback?.code }
        );
      }
    }
    recordCoverage('ocr.sha256-webcrypto-and-fallback-parity');
    recordCoverage('ocr.sha256-single-bit-tamper-mismatch');

    let sizeMismatchErr = null;
    try {
      const sample = new Uint8Array([1, 2, 3, 4]);
      const h = createHash('sha256').update(sample).digest('hex');
      await verifySha256Bytes(sample, h, { expectedSize: 5 });
    } catch (e) {
      sizeMismatchErr = e;
    }
    let badHexErr = null;
    try {
      await verifySha256Bytes(new Uint8Array([1, 2]), 'not-a-valid-sha256');
    } catch (e) {
      badHexErr = e;
    }
    let abortErr = null;
    try {
      const ac = new AbortController();
      ac.abort();
      await verifySha256Bytes(new Uint8Array([1]), createHash('sha256').update(new Uint8Array([1])).digest('hex'), { signal: ac.signal });
    } catch (e) {
      abortErr = e;
    }
    check(
      sizeMismatchErr?.code === 'INTEGRITY_MISMATCH' &&
      badHexErr?.isInvariant === true &&
      abortErr?.name === 'AbortError',
      'ocr.verifySha256Bytes-negative-space',
      `negative-space check failed: size=${sizeMismatchErr?.code} badHex=${badHexErr?.isInvariant} abort=${abortErr?.name}`,
      { seed }
    );

    const makeMockCache = () => {
      const entries = new Map();
      const putUrls = [];
      const deletedUrls = [];
      const cache = {
        async match(req) {
          const u = typeof req === 'string' ? req : String(req?.url || '');
          const bytes = entries.get(u);
          if (!bytes) return null;
          return new Response(new Uint8Array(bytes), { status: 200, headers: { 'content-length': String(bytes.byteLength) } });
        },
        async put(req, res) {
          const u = typeof req === 'string' ? req : String(req?.url || '');
          putUrls.push(u);
          const ab = await res.arrayBuffer();
          entries.set(u, new Uint8Array(ab));
        },
        async delete(req) {
          const u = typeof req === 'string' ? req : String(req?.url || '');
          deletedUrls.push(u);
          return entries.delete(u);
        },
        async keys() {
          return [...entries.keys()].map((url) => ({ url }));
        },
      };
      return { cache, entries, putUrls, deletedUrls };
    };

    const modelLen = r.int(64, 512);
    const modelBytes = new Uint8Array(modelLen);
    for (let i = 0; i < modelLen; i++) modelBytes[i] = r.int(0, 255);
    const cfgBytes = new TextEncoder().encode(JSON.stringify({ id2label: { 0: 'Text', 1: 'Picture' } }));
    const prepBytes = new TextEncoder().encode(JSON.stringify({ size: { width: 64, height: 64 } }));
    const shaMap = Object.freeze({
      'model.onnx': createHash('sha256').update(modelBytes).digest('hex'),
      'config.json': createHash('sha256').update(cfgBytes).digest('hex'),
      'preprocessor_config.json': createHash('sha256').update(prepBytes).digest('hex'),
    });
    const fakeRev = createHash('sha256').update(`rev-${seed}`).digest('hex').slice(0, 40);
    const fakeBase = `https://huggingface.co/docling-project/docling-layout-heron-onnx/resolve/${fakeRev}`;
    const modelUrl = `${fakeBase}/model.onnx`;
    const cfgUrl = `${fakeBase}/config.json`;
    const prepUrl = `${fakeBase}/preprocessor_config.json`;

    let sessionCreates = 0;
    const mockImportOrt = async () => ({
      env: { logLevel: 'warning', wasm: {} },
      InferenceSession: {
        async create(bytes) {
          sessionCreates++;
          return {
            inputNames: ['pixel_values'],
            outputNames: ['logits', 'pred_boxes'],
            bytesLen: bytes?.byteLength || 0,
            async release() {},
          };
        },
      },
    });

    const flipOneBit = (src) => {
      const copy = new Uint8Array(src);
      const pos = r.int(0, copy.length - 1);
      copy[pos] ^= (1 << r.int(0, 7));
      return copy;
    };

    const mc1 = makeMockCache();
    mc1.entries.set(cfgUrl, new Uint8Array(cfgBytes));
    mc1.entries.set(prepUrl, new Uint8Array(prepBytes));
    mc1.entries.set(modelUrl, flipOneBit(modelBytes));
    const ctrl1 = createHeronEngineController({ importOrt: mockImportOrt });
    let errCachedModel = null;
    try {
      await ctrl1.getEngine({
        modelBaseUrl: fakeBase,
        openCache: async () => mc1.cache,
        fetchImpl: async () => { throw new Error('network should not run on cached mismatch'); },
        expectedSha256: shaMap,
      });
    } catch (e) {
      errCachedModel = e;
    }
    recordCoverage('ocr.heron-tampered-cache-evict-model');
    check(
      errCachedModel?.code === 'INTEGRITY_MISMATCH' &&
      mc1.deletedUrls.includes(modelUrl) &&
      !mc1.entries.has(modelUrl) &&
      sessionCreates === 0,
      'ocr.heron-tampered-cached-model-evicted',
      `tampered cached model.onnx was not rejected/evicted: code=${errCachedModel?.code} del=${JSON.stringify(mc1.deletedUrls)} sessions=${sessionCreates}`,
      { seed, code: errCachedModel?.code, deletedUrls: mc1.deletedUrls, sessionCreates }
    );

    const mc2 = makeMockCache();
    mc2.entries.set(cfgUrl, flipOneBit(cfgBytes));
    mc2.entries.set(prepUrl, new Uint8Array(prepBytes));
    mc2.entries.set(modelUrl, new Uint8Array(modelBytes));
    const ctrl2 = createHeronEngineController({ importOrt: mockImportOrt });
    let errCachedCfg = null;
    try {
      await ctrl2.getEngine({
        modelBaseUrl: fakeBase,
        openCache: async () => mc2.cache,
        fetchImpl: async () => { throw new Error('network should not run on cached config mismatch'); },
        expectedSha256: shaMap,
      });
    } catch (e) {
      errCachedCfg = e;
    }
    recordCoverage('ocr.heron-tampered-cache-evict-config');
    check(
      errCachedCfg?.code === 'INTEGRITY_MISMATCH' &&
      mc2.deletedUrls.includes(cfgUrl) &&
      !mc2.entries.has(cfgUrl) &&
      sessionCreates === 0,
      'ocr.heron-tampered-cached-config-evicted',
      `tampered cached config.json was swallowed or not evicted: code=${errCachedCfg?.code} del=${JSON.stringify(mc2.deletedUrls)}`,
      { seed, code: errCachedCfg?.code, deletedUrls: mc2.deletedUrls }
    );

    const mc3 = makeMockCache();
    const tamperConfigOverNet = r.bool(0.5);
    const ctrl3 = createHeronEngineController({ importOrt: mockImportOrt });
    let errNetTamper = null;
    try {
      await ctrl3.getEngine({
        modelBaseUrl: fakeBase,
        openCache: async () => mc3.cache,
        expectedSha256: shaMap,
        fetchImpl: async (url) => {
          const u = String(url);
          if (u === cfgUrl) return new Response(tamperConfigOverNet ? flipOneBit(cfgBytes) : new Uint8Array(cfgBytes), { status: 200 });
          if (u === prepUrl) return new Response(new Uint8Array(prepBytes), { status: 200 });
          if (u === modelUrl) return new Response(tamperConfigOverNet ? new Uint8Array(modelBytes) : flipOneBit(modelBytes), { status: 200 });
          return new Response(null, { status: 404 });
        },
      });
    } catch (e) {
      errNetTamper = e;
    }
    const tamperedNetUrl = tamperConfigOverNet ? cfgUrl : modelUrl;
    recordCoverage('ocr.heron-tampered-network-no-cache-put');
    check(
      errNetTamper?.code === 'INTEGRITY_MISMATCH' &&
      !mc3.putUrls.includes(tamperedNetUrl) &&
      !mc3.entries.has(tamperedNetUrl) &&
      sessionCreates === 0,
      'ocr.heron-tampered-network-rejected-before-cache-put',
      `tampered network artifact (${tamperConfigOverNet ? 'config.json' : 'model.onnx'}) was cached or not rejected: code=${errNetTamper?.code} puts=${JSON.stringify(mc3.putUrls)}`,
      { seed, tamperConfigOverNet, code: errNetTamper?.code, putUrls: mc3.putUrls }
    );

    const mc4 = makeMockCache();
    let netCalls4 = 0;
    const ctrl4 = createHeronEngineController({ importOrt: mockImportOrt });
    const eng4 = await ctrl4.getEngine({
      modelBaseUrl: fakeBase,
      openCache: async () => mc4.cache,
      expectedSha256: shaMap,
      fetchImpl: async (url) => {
        netCalls4++;
        const u = String(url);
        if (u === cfgUrl) return new Response(new Uint8Array(cfgBytes), { status: 200 });
        if (u === prepUrl) return new Response(new Uint8Array(prepBytes), { status: 200 });
        if (u === modelUrl) return new Response(new Uint8Array(modelBytes), { status: 200 });
        return new Response(null, { status: 404 });
      },
    });
    let netCalls4Reload = 0;
    const ctrl4Reload = createHeronEngineController({ importOrt: mockImportOrt });
    const eng4Reload = await ctrl4Reload.getEngine({
      modelBaseUrl: fakeBase,
      openCache: async () => mc4.cache,
      expectedSha256: shaMap,
      fetchImpl: async () => {
        netCalls4Reload++;
        throw new Error('should load verified artifacts from cache');
      },
    });
    recordCoverage('ocr.heron-verified-cache-roundtrip');
    check(
      Boolean(eng4?.session && eng4Reload?.session) &&
      netCalls4 === 3 && netCalls4Reload === 0 &&
      mc4.entries.has(modelUrl) && mc4.entries.has(cfgUrl) && mc4.entries.has(prepUrl) &&
      eng4.modelBytes === null && eng4Reload.modelBytes === null,
      'ocr.heron-verified-cache-roundtrip-ok',
      `verified Heron cache roundtrip failed: net4=${netCalls4} reloadNet=${netCalls4Reload} cachedKeys=${mc4.entries.size}`,
      { seed, netCalls4, netCalls4Reload }
    );

    const makeCacheStorageWithUrls = (urls) => ({
      async open() {
        return { async keys() { return urls.map((url) => ({ url })); } };
      },
    });
    const staleMainHeron = 'https://huggingface.co/docling-project/docling-layout-heron-onnx/resolve/main/model.onnx';
    const wrongRevHeron = `https://huggingface.co/docling-project/docling-layout-heron-onnx/resolve/${'a'.repeat(40)}/model.onnx`;
    const pinnedHeron = `${HERON_MODEL_BASE_URL}/model.onnx`;
    const unpinnedCustom = 'https://example.invalid/custom/model.onnx';

    const hitMainHeron = await hasCachedLayoutModels(makeCacheStorageWithUrls([staleMainHeron]));
    const hitWrongHeron = await hasCachedLayoutModels(makeCacheStorageWithUrls([wrongRevHeron]));
    const hitPinnedHeron = await hasCachedLayoutModels(makeCacheStorageWithUrls([pinnedHeron]));
    const hitStrictCustom = await hasCachedLayoutModels(makeCacheStorageWithUrls([unpinnedCustom]), undefined, { strict: true });
    const hitStrictPinned = await hasCachedLayoutModels(makeCacheStorageWithUrls([pinnedHeron]), undefined, { strict: true });
    recordCoverage('ocr.reject-stale-main-heron-cache');
    check(
      hitMainHeron === false && hitWrongHeron === false && hitPinnedHeron === true &&
      hitStrictCustom === false && hitStrictPinned === true,
      'ocr.hasCachedLayoutModels-rejects-stale-main',
      `hasCachedLayoutModels pin check failed: main=${hitMainHeron} wrong=${hitWrongHeron} pinned=${hitPinnedHeron} strictCustom=${hitStrictCustom} strictPinned=${hitStrictPinned}`,
      { seed, hitMainHeron, hitWrongHeron, hitPinnedHeron, hitStrictCustom, hitStrictPinned }
    );

    const localRev = resolveLocalModelRevision();
    const localModelHf = promptMod.LOCAL_MODEL.hf;
    const shardFile = 'onnx/model_q4.onnx_data';
    const staleMainLocal = new Set([`https://huggingface.co/${localModelHf}/resolve/main/${shardFile}`]);
    const wrongRevLocal = new Set([`https://huggingface.co/${localModelHf}/resolve/${'b'.repeat(40)}/${shardFile}`]);
    const pinnedLocal = new Set([`https://huggingface.co/${localModelHf}/resolve/${localRev}/${shardFile}`]);
    recordCoverage('ocr.reject-stale-main-translate-cache');
    check(
      sha40Re.test(localRev) &&
      localRev === promptMod.LOCAL_MODEL.revision &&
      isFileCached(staleMainLocal, shardFile) === false &&
      isFileCached(wrongRevLocal, shardFile) === false &&
      isFileCached(pinnedLocal, shardFile) === true,
      'ocr.translate-worker-isFileCached-rejects-stale-main',
      `translate.worker isFileCached failed pin check for revision ${localRev}`,
      { seed, localRev }
    );
  });
}
