import { parseGlossary } from '../../prompt.js';
import * as translatorMod from '../../translator.js';
import { runConcurrentPool, translateText, cancelActive, isLocalWorkerReady, resetWorker } from '../../translator.js';
import {
  createRng, check, runPart, deepEqual, recordCoverage, REFUSAL_PHRASES, createVirtualClock,
} from './shared.mjs';

function withVirtualTimers(clock, fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const handles = new Map();
  let nextHandle = 1;

  globalThis.setTimeout = (cb, delay = 0, ...args) => {
    const id = nextHandle++;
    const ev = clock.schedule(Number(delay) || 0, () => {
      handles.delete(id);
      if (typeof cb === 'function') cb(...args);
    });
    handles.set(id, ev);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const ev = handles.get(id);
    if (ev) {
      handles.delete(id);
      clock.cancel(ev);
    }
  };

  const restore = () => {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  };

  let out;
  try {
    out = fn();
  } catch (err) {
    restore();
    throw err;
  }
  return Promise.resolve(out).finally(restore);
}

async function driveClockUntilSettled(clock, isSettled, { maxSteps = 5000 } = {}) {
  let steps = 0;
  while (!isSettled()) {
    await new Promise((r) => setImmediate(r));
    if (isSettled()) break;
    const stepped = clock.stepNext();
    if (!stepped) return { ok: false, reason: 'deadlock', steps };
    steps++;
    if (steps >= maxSteps) return { ok: false, reason: 'livelock', steps };
  }
  await new Promise((r) => setImmediate(r));
  return { ok: true, reason: null, steps };
}

async function simulatePoolOnce(spec) {
  const clock = createVirtualClock();
  const ac = new AbortController();
  const { items, concurrency, delays, mode, failIndices, abortAt } = spec;

  let active = 0;
  let peakActive = 0;
  const startCounts = new Map();
  const startedOrder = [];
  const results = new Array(items.length);
  let firstErrorTime = null;
  let startedAfterError = 0;
  let startedAfterAbort = 0;
  let abortTriggeredAt = null;
  const unhandled = [];

  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);

  if (mode === 'abort-coop' || mode === 'abort-throw') {
    clock.schedule(abortAt, () => {
      abortTriggeredAt = clock.now;
      ac.abort();
    });
  }

  const shouldStop = () => ac.signal.aborted;

  let settled = false;
  let thrownErr = null;
  const poolPromise = runConcurrentPool(
    items,
    concurrency,
    async (item, idx) => {
      if (firstErrorTime !== null) startedAfterError++;
      if (ac.signal.aborted) startedAfterAbort++;

      active++;
      if (active > peakActive) peakActive = active;
      startCounts.set(idx, (startCounts.get(idx) || 0) + 1);
      startedOrder.push(idx);

      check(
        idx >= 0 && idx < items.length && item === items[idx],
        'pool.item-index-alignment',
        `worker received mismatched (item, idx): idx=${idx}`,
        { idx, item, expected: items[idx] }
      );

      try {
        if (mode === 'abort-throw') {
          await clock.sleep(delays[idx], ac.signal);
        } else if (mode === 'abort-coop') {
          try {
            await clock.sleep(delays[idx], ac.signal);
          } catch (e) {
            if (e?.name === 'AbortError') return;
            throw e;
          }
        } else {
          await clock.sleep(delays[idx]);
        }

        if (mode === 'error' && failIndices.has(idx)) {
          if (firstErrorTime === null) firstErrorTime = clock.now;
          throw new Error(`injected-fail-${idx}`);
        }
        results[idx] = `ok:${item.id}:${idx}`;
      } finally {
        active--;
      }
    },
    shouldStop
  ).then(
    () => { settled = true; },
    (err) => { settled = true; thrownErr = err; }
  );

  let guard = 0;
  try {
    while (!settled) {
      await new Promise((r) => setImmediate(r));
      if (settled) break;
      const stepped = clock.stepNext();
      check(stepped, 'pool.no-deadlock', 'pool did not settle with empty virtual clock queue', { batchSize: items.length, concurrency, mode });
      guard++;
      check(guard < 10000, 'pool.no-livelock', 'virtual clock exceeded 10000 steps', { batchSize: items.length, concurrency, mode });
    }
    await poolPromise;
    await new Promise((r) => setImmediate(r));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  return {
    peakActive,
    activeAtEnd: active,
    startCounts,
    startedOrder,
    results,
    thrownErr,
    startedAfterError,
    startedAfterAbort,
    abortTriggeredAt,
    finishTime: clock.now,
    unhandled,
  };
}

export async function runPoolSeed(seed, rng, violations) {
  await runPart(violations, async () => {
    const batchSize = seed === 1 ? 0 : rng.bool(0.08) ? 0 : rng.int(1, 40);
    const concurrency = rng.int(1, 12);
    const items = Array.from({ length: batchSize }, (_, i) => ({ id: `item-${seed}-${i}`, v: i }));
    const delays = Array.from({ length: batchSize }, () => (rng.bool(0.15) ? 0 : rng.int(1, 120)));

    const roll = rng.next();
    const mode = batchSize === 0
      ? 'normal'
      : roll < 0.35
        ? 'normal'
        : roll < 0.65
          ? 'error'
          : roll < 0.85
            ? 'abort-coop'
            : 'abort-throw';

    const failIndices = new Set();
    if (mode === 'error') {
      const nFail = rng.int(1, Math.min(3, batchSize));
      for (let k = 0; k < nFail; k++) failIndices.add(rng.int(0, batchSize - 1));
      if (failIndices.size >= 2 && rng.bool(0.3)) {
        const [a, b] = [...failIndices];
        delays[b] = delays[a];
      }
    }

    const maxDelay = delays.length ? Math.max(...delays) : 0;
    const abortAt = rng.int(0, Math.max(1, Math.min(180, maxDelay + 40)));

    const spec = { items, concurrency, delays, mode, failIndices, abortAt };
    const run1 = await simulatePoolOnce(spec);
    const run2 = await simulatePoolOnce(spec);

    const ctx = { batchSize, concurrency, mode, failIndices: [...failIndices], abortAt };

    check(
      deepEqual(run1.startedOrder, run2.startedOrder) &&
      run1.peakActive === run2.peakActive &&
      (run1.thrownErr?.message || null) === (run2.thrownErr?.message || null),
      'pool.deterministic-schedule',
      'pool simulation produced different traces for identical seed',
      ctx
    );
    check(run1.unhandled.length === 0, 'pool.no-unhandled-rejections', `observed ${run1.unhandled.length} unhandled rejections`, { ...ctx, first: String(run1.unhandled[0]) });
    check(run1.activeAtEnd === 0, 'pool.zero-active-at-end', `active count leaked: ${run1.activeAtEnd}`, ctx);
    check(run1.peakActive <= concurrency, 'pool.concurrency-bound', `peakActive ${run1.peakActive} > concurrency ${concurrency}`, { ...ctx, peakActive: run1.peakActive });
    check(run1.peakActive <= batchSize, 'pool.peak-le-batch', `peakActive ${run1.peakActive} > batchSize ${batchSize}`, { ...ctx, peakActive: run1.peakActive });

    for (const [idx, count] of run1.startCounts) {
      check(count === 1, 'pool.at-most-once', `item ${idx} executed ${count} times`, { ...ctx, idx, count });
    }

    if (mode === 'normal') {
      check(run1.thrownErr === null, 'pool.normal-no-error', `unexpected error: ${run1.thrownErr?.message}`, ctx);
      check(run1.startCounts.size === batchSize, 'pool.normal-complete', `ran ${run1.startCounts.size}/${batchSize} items`, ctx);
      for (let i = 0; i < batchSize; i++) {
        check(run1.results[i] === `ok:${items[i].id}:${i}`, 'pool.result-alignment', `result[${i}] mismatch: ${run1.results[i]}`, { ...ctx, i });
      }
    } else if (mode === 'error') {
      check(run1.thrownErr !== null, 'pool.error-propagated', 'expected injected error to reject pool', ctx);
      check(/^injected-fail-\d+$/.test(run1.thrownErr.message), 'pool.error-identity', `unexpected error message: ${run1.thrownErr.message}`, ctx);
      check(run1.startedAfterError === 0, 'pool.no-starts-after-error', `${run1.startedAfterError} items started after error`, { ...ctx, startedAfterError: run1.startedAfterError });
    } else if (mode === 'abort-coop') {
      check(run1.thrownErr === null, 'pool.abort-coop-resolves', `cooperative abort threw: ${run1.thrownErr?.message}`, ctx);
      check(run1.startedAfterAbort === 0, 'pool.no-starts-after-abort', `${run1.startedAfterAbort} items started after abort`, { ...ctx, startedAfterAbort: run1.startedAfterAbort });
      if (run1.abortTriggeredAt !== null) {
        check(run1.finishTime <= run1.abortTriggeredAt, 'pool.abort-prompt-termination', `cooperative abort took until t=${run1.finishTime} after abortAt=${run1.abortTriggeredAt}`, { ...ctx, finishTime: run1.finishTime });
      }
    } else if (mode === 'abort-throw') {
      check(run1.startedAfterAbort === 0, 'pool.no-starts-after-abort', `${run1.startedAfterAbort} items started after abort`, { ...ctx, startedAfterAbort: run1.startedAfterAbort });
      if (run1.abortTriggeredAt !== null && run1.startCounts.size < batchSize) {
        check(run1.finishTime <= run1.abortTriggeredAt, 'pool.abort-prompt-termination', `abort-throw took until t=${run1.finishTime} after abortAt=${run1.abortTriggeredAt}`, { ...ctx, finishTime: run1.finishTime });
      }
    }
  });

  await runPart(violations, async () => {
    const concurrency = rng.int(2, 7);
    const batchSize = rng.int(concurrency + 2, concurrency + 16);
    const items = Array.from({ length: batchSize }, (_, i) => ({ id: `ff-${seed}-${i}` }));
    const failIdx = rng.int(0, concurrency - 1);
    const failDelay = rng.int(1, 15);
    const delays = Array.from({ length: batchSize }, (_, i) =>
      i === failIdx ? failDelay : rng.int(failDelay + 50, failDelay + 180)
    );
    const ffCtx = { stage: 'fail-fast', batchSize, concurrency, failIdx, failDelay };

    const clock = createVirtualClock();
    const receivedSignals = [];
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    let missingSignal = false;
    let errTime = null;
    let startedAfterError = 0;
    let abortedSiblings = 0;
    let settled = false;
    let thrownErr = null;

    const p = runConcurrentPool(items, concurrency, async (item, idx, poolSignal) => {
      if (errTime !== null) startedAfterError++;
      if (!poolSignal || typeof poolSignal.aborted !== 'boolean' || typeof poolSignal.addEventListener !== 'function') {
        missingSignal = true;
      } else {
        receivedSignals.push(poolSignal);
      }

      if (idx === failIdx) {
        await clock.sleep(delays[idx], missingSignal ? null : poolSignal);
        errTime = clock.now;
        throw new Error(`fail-fast-${seed}-${idx}`);
      }

      try {
        await clock.sleep(delays[idx], missingSignal ? null : poolSignal);
      } catch (e) {
        if (e?.name === 'AbortError') {
          abortedSiblings++;
          return;
        }
        throw e;
      }
    }).then(
      () => { settled = true; },
      (err) => { settled = true; thrownErr = err; }
    );

    let guard = 0;
    try {
      while (!settled) {
        await new Promise((r) => setImmediate(r));
        if (settled) break;
        const stepped = clock.stepNext();
        check(stepped, 'pool.failfast-no-deadlock', 'fail-fast pool deadlocked', ffCtx);
        guard++;
        check(guard < 5000, 'pool.failfast-no-livelock', 'fail-fast pool livelocked', ffCtx);
      }
      await p;
      await new Promise((r) => setImmediate(r));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    check(unhandled.length === 0, 'pool.failfast-no-unhandled', `observed ${unhandled.length} unhandled rejections`, ffCtx);
    check(!missingSignal && receivedSignals.length > 0, 'pool.signal-passed-to-worker', 'runConcurrentPool did not pass AbortSignal as 3rd arg fn(item, idx, poolSignal)', ffCtx);
    check(thrownErr?.message === `fail-fast-${seed}-${failIdx}`, 'pool.failfast-error-identity', `expected fail-fast-${seed}-${failIdx}, got ${thrownErr?.message}`, ffCtx);
    check(receivedSignals.every((s) => s.aborted === true), 'pool.failfast-signal-aborted', 'poolSignal was not aborted after firstErr', ffCtx);
    check(abortedSiblings >= concurrency - 1, 'pool.failfast-aborts-siblings', `only ${abortedSiblings}/${concurrency - 1} in-flight siblings aborted on firstErr`, { ...ffCtx, abortedSiblings });
    check(errTime !== null && clock.now <= errTime, 'pool.failfast-immediate-termination', `pool waited until t=${clock.now} after firstErr at t=${errTime}`, { ...ffCtx, errTime, finishTime: clock.now });
    check(startedAfterError === 0, 'pool.failfast-no-starts-after-error', `${startedAfterError} items started after firstErr`, { ...ffCtx, startedAfterError });
  });

  await runPart(violations, async () => {
    const concurrency = rng.int(2, 6);
    const batchSize = rng.int(concurrency + 2, concurrency + 12);
    const items = Array.from({ length: batchSize }, (_, i) => i);
    const abortAt = rng.int(2, 18);
    const delays = Array.from({ length: batchSize }, () => rng.int(abortAt + 40, abortAt + 140));
    const sigCtx = { stage: 'ext-signal', batchSize, concurrency, abortAt };

    const preAc = new AbortController();
    preAc.abort();
    let preRan = 0;
    try {
      await runConcurrentPool(items, concurrency, async () => { preRan++; }, preAc.signal);
    } catch (err) {
      check(false, 'pool.ext-signal-accepted', `runConcurrentPool rejected AbortSignal 4th arg: ${err.message}`, sigCtx);
    }
    check(preRan === 0, 'pool.ext-signal-pre-aborted', `pre-aborted AbortSignal dispatched ${preRan} items`, { ...sigCtx, preRan });

    const clock = createVirtualClock();
    const extAc = new AbortController();
    const unhandled = [];
    const onUnhandled = (reason) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);

    let missingSignal = false;
    let startedAfterAbort = 0;
    let abortedWorkers = 0;
    let settled = false;
    let thrownErr = null;
    const receivedSignals = [];

    clock.schedule(abortAt, () => { extAc.abort(); });

    const p = runConcurrentPool(items, concurrency, async (_item, idx, poolSignal) => {
      if (extAc.signal.aborted) startedAfterAbort++;
      if (!poolSignal || typeof poolSignal.aborted !== 'boolean' || typeof poolSignal.addEventListener !== 'function') {
        missingSignal = true;
      } else {
        receivedSignals.push(poolSignal);
      }
      try {
        await clock.sleep(delays[idx], missingSignal ? null : poolSignal);
      } catch (e) {
        if (e?.name === 'AbortError') {
          abortedWorkers++;
          return;
        }
        throw e;
      }
    }, extAc.signal).then(
      () => { settled = true; },
      (err) => { settled = true; thrownErr = err; }
    );

    let guard = 0;
    try {
      while (!settled) {
        await new Promise((r) => setImmediate(r));
        if (settled) break;
        const stepped = clock.stepNext();
        check(stepped, 'pool.ext-signal-no-deadlock', 'external signal pool deadlocked', sigCtx);
        guard++;
        check(guard < 5000, 'pool.ext-signal-no-livelock', 'external signal pool livelocked', sigCtx);
      }
      await p;
      await new Promise((r) => setImmediate(r));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    check(unhandled.length === 0, 'pool.ext-signal-no-unhandled', `observed ${unhandled.length} unhandled rejections`, sigCtx);
    check(thrownErr === null, 'pool.ext-signal-clean-settle', `cooperative AbortSignal cancel threw: ${thrownErr?.message}`, sigCtx);
    check(!missingSignal && receivedSignals.length > 0, 'pool.ext-signal-passed', 'missing poolSignal when external AbortSignal passed', sigCtx);
    check(receivedSignals.every((s) => s.aborted === true), 'pool.ext-signal-propagated', 'poolSignal not aborted when external AbortSignal fired', sigCtx);
    check(abortedWorkers >= concurrency, 'pool.ext-signal-aborts-workers', `only ${abortedWorkers}/${concurrency} workers observed abort`, { ...sigCtx, abortedWorkers });
    check(clock.now <= abortAt, 'pool.ext-signal-prompt-termination', `external abort took until t=${clock.now} after abortAt=${abortAt}`, { ...sigCtx, finishTime: clock.now });
    check(startedAfterAbort === 0, 'pool.ext-signal-no-starts-after-abort', `${startedAfterAbort} items started after external abort`, { ...sigCtx, startedAfterAbort });
  });

  await runPart(violations, async () => {
    const origFetch = globalThis.fetch;
    const timeoutMs = rng.int(4, 500);
    const subMode = rng.pick(['fast-ok', 'disabled-zero', 'disabled-infinity', 'pre-aborted']);
    const baseCfg = {
      provider: 'api',
      preset: 'openai',
      endpoint: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-dst-test',
      sourceLang: 'fr',
      targetLang: 'en',
    };

    try {
      const c1Clock = createVirtualClock();
      let observedSignal = null;
      let fetchSignalAborted = false;
      let hitWatchdog = false;
      let caughtErr = null;
      let c1Settled = false;

      await withVirtualTimers(c1Clock, async () => {
        globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
          observedSignal = opts?.signal || null;
          if (observedSignal) {
            const onAbort = () => {
              fetchSignalAborted = true;
              if (observedSignal.reason instanceof Error) {
                rej(observedSignal.reason);
              } else {
                const ae = new Error('The operation was aborted');
                ae.name = 'AbortError';
                rej(ae);
              }
            };
            if (observedSignal.aborted) onAbort();
            else observedSignal.addEventListener('abort', onAbort, { once: true });
          }
        });

        const safetyAc = new AbortController();
        const watchdogEv = c1Clock.schedule(timeoutMs + 50, () => {
          hitWatchdog = true;
          safetyAc.abort();
        });

        const reqPromise = translateText(`Phrase bloquée ${seed}`, { ...baseCfg, timeoutMs }, [], {
          signal: safetyAc.signal,
          timeoutMs,
        }).then(
          () => { c1Settled = true; },
          (err) => { c1Settled = true; caughtErr = err; }
        );

        const drive = await driveClockUntilSettled(c1Clock, () => c1Settled);
        c1Clock.cancel(watchdogEv);
        await reqPromise;
        check(drive.ok, 'pool.api-timeout-no-deadlock', `virtual clock ${drive.reason} waiting for API timeout`, { seed, timeoutMs, drive });
      });

      check(
        !hitWatchdog && c1Clock.now === timeoutMs,
        'pool.api-timeout-triggered',
        `translateText API did not abort stalled fetch at virtual t=${timeoutMs}ms (got t=${c1Clock.now}, watchdog=${hitWatchdog})`,
        { seed, timeoutMs, now: c1Clock.now, hitWatchdog }
      );
      check(
        fetchSignalAborted && observedSignal?.aborted === true,
        'pool.api-timeout-aborts-fetch',
        'stalled fetch AbortSignal was not aborted on timeout',
        { seed, timeoutMs, fetchSignalAborted }
      );
      check(
        caughtErr !== null && caughtErr.name === 'TimeoutError',
        'pool.api-timeout-error-name',
        `expected TimeoutError on stalled fetch, got ${caughtErr ? `${caughtErr.name}: ${caughtErr.message}` : 'resolved'}`,
        { seed, timeoutMs, gotName: caughtErr?.name || null }
      );

      if (subMode === 'pre-aborted') {
        let calls = 0;
        globalThis.fetch = async () => { calls++; throw new Error('unexpected fetch'); };
        const preAc = new AbortController();
        preAc.abort();
        let preErr = null;
        try {
          await translateText(`Annulé ${seed}`, { ...baseCfg, timeoutMs }, [], {
            signal: preAc.signal,
            timeoutMs,
          });
        } catch (err) {
          preErr = err;
        }
        check(calls === 0 && preErr !== null && preErr.name !== 'TimeoutError', 'pool.api-pre-abort-not-timeout', 'pre-aborted signal should cancel without fetch or TimeoutError', { seed, calls, errName: preErr?.name || null });
      } else {
        const c2Clock = createVirtualClock();
        const effTimeout = subMode === 'fast-ok' ? 120 : subMode === 'disabled-zero' ? 0 : Infinity;
        const virtualFetchDelay = subMode === 'fast-ok' ? rng.int(1, 30) : 90000;
        const expectedOut = `Translated output ${seed}`;
        let c2Settled = false;
        let c2Out = null;
        let c2Err = null;

        await withVirtualTimers(c2Clock, async () => {
          globalThis.fetch = async () => {
            await c2Clock.sleep(virtualFetchDelay);
            return new Response(JSON.stringify({ choices: [{ message: { content: expectedOut } }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          };
          const reqPromise = translateText(`Texte valide ${seed}`, { ...baseCfg, timeoutMs: effTimeout }, [], {
            timeoutMs: effTimeout,
          }).then(
            (v) => { c2Settled = true; c2Out = v; },
            (e) => { c2Settled = true; c2Err = e; }
          );
          const drive = await driveClockUntilSettled(c2Clock, () => c2Settled);
          await reqPromise;
          check(drive.ok, 'pool.api-nonstalled-no-deadlock', `virtual clock ${drive.reason} in ${subMode}`, { seed, subMode, drive });
        });

        check(c2Err === null && c2Out === expectedOut, 'pool.api-timeout-nonstalled-ok', `expected "${expectedOut}" in ${subMode}, got "${c2Out}" (err=${c2Err?.message || null})`, { seed, subMode, effTimeout, virtualFetchDelay });
        check(c2Clock.pendingCount() === 0, 'pool.api-timeout-timer-cleaned', `leaked ${c2Clock.pendingCount()} pending timer(s) after ${subMode}`, { seed, subMode, pending: c2Clock.pendingCount() });
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runPart(violations, async () => {
    const translateBatch = translatorMod?.translateBatch;
    check(
      typeof translateBatch === 'function',
      'pool.translateBatch-exported',
      'translator.js must export translateBatch(blocks, cfg, glossary?, opts?)',
      { seed }
    );

    const r = createRng('pool:p5-translate-batch', seed);
    const origFetch = globalThis.fetch;
    const baseCfg = {
      provider: 'api',
      preset: 'openai',
      endpoint: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-dst-batch',
      sourceLang: 'fr',
      targetLang: 'en',
      timeoutMs: 2000,
    };

    const parseMockReq = (opts) => {
      const body = JSON.parse(opts?.body || '{}');
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const sysMsg = messages.find((m) => m.role === 'system')?.content || '';
      const userMsg = messages.find((m) => m.role === 'user')?.content || '';
      const markerMatches = [...userMsg.matchAll(/<<<(\d+)>>>/g)];
      const tokRe = new RegExp(`BLK_${seed}_(\\d+)`);
      if (markerMatches.length >= 1) {
        const slots = markerMatches.map((m, k) => {
          const start = m.index + m[0].length;
          const end = k + 1 < markerMatches.length ? markerMatches[k + 1].index : userMsg.length;
          const seg = userMsg.slice(start, end).trim();
          const tm = seg.match(tokRe);
          return { num: Number(m[1]), origIdx: tm ? Number(tm[1]) : -1, seg };
        });
        return { sysMsg, userMsg, isBatch: slots.length >= 2, hasMarker: true, slots };
      }
      const tm = userMsg.match(tokRe);
      return {
        sysMsg,
        userMsg,
        isBatch: false,
        hasMarker: false,
        slots: [{ num: 1, origIdx: tm ? Number(tm[1]) : -1, seg: userMsg }],
      };
    };

    const jsonOk = (content) => new Response(
      JSON.stringify({ choices: [{ message: { content } }] }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );

    try {
      let d0Calls = 0;
      globalThis.fetch = async () => { d0Calls++; return jsonOk(''); };
      const emptyRes = await translateBatch([], baseCfg, []);
      check(Array.isArray(emptyRes) && emptyRes.length === 0 && d0Calls === 0, 'pool.batch-empty', 'translateBatch([]) must return [] with 0 fetch calls', { seed, emptyRes, d0Calls });

      const nHealthy = r.int(6, 12);
      const useStrings = r.bool(0.5);
      const gCount = r.int(1, Math.min(3, nHealthy - 4));
      const allIdxs = Array.from({ length: nHealthy }, (_, i) => i);
      const glossIdxSet = new Set(r.shuffle(allIdxs).slice(0, gCount));

      const glossLines = [];
      const healthyBlocks = [];
      const healthyExpected = [];
      const glossSources = [];
      const glossWords = ['alpha', 'bravo', 'charlie', 'delta'];
      let gSeq = 0;
      for (let i = 0; i < nHealthy; i++) {
        if (glossIdxSet.has(i)) {
          const src = `terme ${glossWords[gSeq++]} exact ${seed}`;
          const dst = `GLOSS_${seed}_${i}`;
          glossLines.push(`${src} = ${dst}`);
          glossSources.push(src);
          healthyBlocks.push(useStrings ? src : { id: i, text: src });
          healthyExpected.push(dst);
        } else {
          const src = `Phrase source BLK_${seed}_${i} pour bloc numero ${i}.`;
          healthyBlocks.push(useStrings ? src : { id: i, text: src });
          healthyExpected.push(`TR_${seed}_${i}`);
        }
      }
      const glossary = parseGlossary(glossLines.join('\n'));
      const pageContext = `PAGECTX_${seed} chapter context`;

      let d1FetchCalls = 0;
      let sawPageContext = false;
      let glossaryLeakedToApi = false;
      globalThis.fetch = async (_url, opts) => {
        d1FetchCalls++;
        const req = parseMockReq(opts);
        if (`${req.sysMsg}\n${req.userMsg}`.includes(`PAGECTX_${seed}`)) sawPageContext = true;
        for (const gs of glossSources) {
          if (req.userMsg.includes(gs)) glossaryLeakedToApi = true;
        }
        if (req.hasMarker) {
          const out = req.slots.map((s) => `<<<${s.num}>>>\nTR_${seed}_${s.origIdx}`).join('\n');
          return jsonOk(out);
        }
        return jsonOk(`TR_${seed}_${req.slots[0].origIdx}`);
      };

      const doneEvents = new Map();
      let badDoneEvent = null;
      const d1Out = await translateBatch(healthyBlocks, baseCfg, glossary, {
        pageContext,
        timeoutMs: 2000,
        onBlockDone: (idx, tr) => {
          if (!Number.isInteger(idx) || idx < 0 || idx >= nHealthy || tr !== healthyExpected[idx]) {
            badDoneEvent = { idx, tr, expected: healthyExpected[idx] };
          }
          doneEvents.set(idx, tr);
        },
      });

      const apiBlockCount = nHealthy - gCount;
      const d1Ctx = { seed, nHealthy, gCount, apiBlockCount, useStrings, d1FetchCalls };
      check(
        Array.isArray(d1Out) && d1Out.length === nHealthy && deepEqual(d1Out, healthyExpected),
        'pool.batch-healthy-aligned',
        `healthy translateBatch output mismatch or index shift`,
        { ...d1Ctx, got: d1Out, expected: healthyExpected }
      );
      check(
        d1FetchCalls > 0 && d1FetchCalls < apiBlockCount,
        'pool.batch-fewer-api-calls',
        `expected strictly fewer API calls than ${apiBlockCount} non-glossary blocks, got ${d1FetchCalls}`,
        d1Ctx
      );
      check(!glossaryLeakedToApi, 'pool.batch-glossary-fastpath', 'exact glossary hit leaked to API fetch', d1Ctx);
      check(sawPageContext, 'pool.batch-pageContext-forwarded', 'pageContext was not forwarded to API payload', d1Ctx);
      check(badDoneEvent === null, 'pool.batch-onBlockDone-aligned', `onBlockDone received misaligned (idx, tr): ${JSON.stringify(badDoneEvent)}`, { ...d1Ctx, badDoneEvent });
      for (let i = 0; i < nHealthy; i++) {
        if (!glossIdxSet.has(i)) {
          check(doneEvents.get(i) === healthyExpected[i], 'pool.batch-onBlockDone-complete', `onBlockDone missing API block index ${i}`, { ...d1Ctx, i });
        }
      }

      let allGlossCalls = 0;
      globalThis.fetch = async () => { allGlossCalls++; return jsonOk(''); };
      const allGlossInput = glossSources.map((s, idx) => (useStrings ? s : { id: idx, text: s }));
      const allGlossOut = await translateBatch(allGlossInput, baseCfg, glossary);
      check(
        allGlossCalls === 0 && allGlossOut.length === glossSources.length,
        'pool.batch-all-glossary-zero-fetch',
        `all-glossary translateBatch made ${allGlossCalls} API calls`,
        { seed, allGlossCalls }
      );

      const badMode = r.pick(['untagged', 'partial-missing', 'duplicate-id', 'out-of-order', 'refusal-slot', 'mixed']);
      const nBad = r.int(5, 10);
      const glossIdxBad = r.int(0, nBad - 1);
      const badGlossSrc = `gloss fallback ${seed}`;
      const badGlossDst = `GLOSS_FB_${seed}`;
      const badGlossary = parseGlossary(`${badGlossSrc} = ${badGlossDst}`);
      const badBlocks = [];
      const badExpected = [];
      for (let i = 0; i < nBad; i++) {
        if (i === glossIdxBad) {
          badBlocks.push({ id: i, text: badGlossSrc });
          badExpected.push(badGlossDst);
        } else {
          badBlocks.push({ id: i, text: `Fallback block BLK_${seed}_${i} content.` });
          badExpected.push(`TR_${seed}_${i}`);
        }
      }

      const runBadOnce = async () => {
        const subRng = createRng(`pool:p5-bad:${badMode}`, seed);
        let batchCallNum = 0;
        let glossFetched = false;
        const batchSucceeded = new Set();
        const batchFailed = new Set();
        const singleFallbackFetched = [];

        globalThis.fetch = async (_url, opts) => {
          const req = parseMockReq(opts);
          if (req.userMsg.includes(badGlossSrc)) glossFetched = true;

          if (req.isBatch) {
            batchCallNum++;
            const effectiveMode = badMode === 'mixed'
              ? (batchCallNum === 1 ? 'partial-missing' : 'untagged')
              : badMode;

            if (effectiveMode === 'untagged') {
              for (const s of req.slots) batchFailed.add(s.origIdx);
              return jsonOk('Untagged merged translation blob with no markers at all.');
            }
            if (effectiveMode === 'duplicate-id') {
              for (const s of req.slots) batchFailed.add(s.origIdx);
              const dup = req.slots.map((s) => `<<<${s.num}>>>\nTR_${seed}_${s.origIdx}`);
              dup.splice(1, 0, `<<<1>>>\nTR_${seed}_${req.slots[0].origIdx}`);
              return jsonOk(dup.join('\n'));
            }
            if (effectiveMode === 'out-of-order') {
              for (const s of req.slots) batchFailed.add(s.origIdx);
              const swapped = [...req.slots];
              [swapped[0], swapped[1]] = [swapped[1], swapped[0]];
              return jsonOk(swapped.map((s) => `<<<${s.num}>>>\nTR_${seed}_${s.origIdx}`).join('\n'));
            }
            if (effectiveMode === 'partial-missing') {
              const dropCount = subRng.int(1, Math.max(1, req.slots.length - 2));
              const dropNums = new Set(subRng.shuffle(req.slots.map((s) => s.num)).slice(0, dropCount));
              const kept = [];
              for (const s of req.slots) {
                if (dropNums.has(s.num)) {
                  batchFailed.add(s.origIdx);
                } else {
                  batchSucceeded.add(s.origIdx);
                  kept.push(`<<<${s.num}>>>\nTR_${seed}_${s.origIdx}`);
                }
              }
              return jsonOk(kept.join('\n'));
            }
            const refSlot = subRng.pick(req.slots).num;
            const refusal = subRng.pick(REFUSAL_PHRASES.filter((p) => p.trim().length > 0));
            const parts = [];
            for (const s of req.slots) {
              if (s.num === refSlot) {
                batchFailed.add(s.origIdx);
                parts.push(`<<<${s.num}>>>\n${refusal}`);
              } else {
                batchSucceeded.add(s.origIdx);
                parts.push(`<<<${s.num}>>>\nTR_${seed}_${s.origIdx}`);
              }
            }
            return jsonOk(parts.join('\n'));
          }

          const origIdx = req.slots[0].origIdx;
          singleFallbackFetched.push(origIdx);
          return jsonOk(req.hasMarker ? `<<<1>>>\nTR_${seed}_${origIdx}` : `TR_${seed}_${origIdx}`);
        };

        const out = await translateBatch(badBlocks, baseCfg, badGlossary, { timeoutMs: 2000 });
        return { out, glossFetched, batchSucceeded, batchFailed, singleFallbackFetched };
      };

      const bad1 = await runBadOnce();
      const bad2 = await runBadOnce();
      const d2Ctx = { seed, badMode, nBad, glossIdxBad, singleFallbackCount: bad1.singleFallbackFetched.length };

      check(deepEqual(bad1.out, bad2.out), 'pool.batch-fallback-deterministic', 'malformed-batch fallback not deterministic', d2Ctx);
      check(
        Array.isArray(bad1.out) && bad1.out.length === nBad && deepEqual(bad1.out, badExpected),
        'pool.batch-fallback-exact-alignment',
        `fallback under mode="${badMode}" misaligned or incomplete`,
        { ...d2Ctx, got: bad1.out, expected: badExpected }
      );
      check(!bad1.glossFetched, 'pool.batch-fallback-glossary-never-fetched', 'glossary hit fetched during fallback', d2Ctx);
      if (badMode === 'partial-missing' || badMode === 'refusal-slot') {
        const redundant = bad1.singleFallbackFetched.filter((idx) => bad1.batchSucceeded.has(idx));
        check(
          redundant.length === 0,
          'pool.batch-partial-fallback-selective',
          `fallback redundantly re-fetched already-succeeded batch slots ${JSON.stringify(redundant)}`,
          { ...d2Ctx, redundant, batchSucceeded: [...bad1.batchSucceeded] }
        );
      }

      const unhandled = [];
      const onUnhandled = (reason) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        let preCalls = 0;
        globalThis.fetch = async () => { preCalls++; return jsonOk(''); };
        const preAc = new AbortController();
        preAc.abort();
        let preErr = null;
        try {
          await translateBatch(badBlocks, baseCfg, [], { signal: preAc.signal, timeoutMs: 2000 });
        } catch (err) {
          preErr = err;
        }
        check(preCalls === 0 && preErr !== null, 'pool.batch-pre-abort', `pre-aborted translateBatch called fetch ${preCalls} times or did not reject`, { seed, preCalls, preErr: preErr?.message || null });

        const midBlocks = Array.from({ length: 14 }, (_, i) => ({ id: i, text: `Abort block BLK_${seed}_${i} prose.` }));
        const midAc = new AbortController();
        const d3Clock = createVirtualClock();
        const abortDelay = r.int(1, 25);
        let abortScheduled = false;
        let startedAfterAbort = 0;
        let sawAbortedSignal = false;
        let midErr = null;
        let hitWatchdog = false;
        let midSettled = false;

        await withVirtualTimers(d3Clock, async () => {
          globalThis.fetch = (_url, opts) => new Promise((_resolve, reject) => {
            if (midAc.signal.aborted) startedAfterAbort++;
            const sig = opts?.signal;
            const failAbort = () => {
              sawAbortedSignal = true;
              const ae = new Error('The operation was aborted');
              ae.name = 'AbortError';
              reject(ae);
            };
            if (sig?.aborted) { failAbort(); return; }
            if (sig) sig.addEventListener('abort', failAbort, { once: true });
            if (!abortScheduled) {
              abortScheduled = true;
              d3Clock.schedule(abortDelay, () => { midAc.abort(); });
            }
          });

          const safetyEv = d3Clock.schedule(250, () => {
            hitWatchdog = true;
            if (!midAc.signal.aborted) midAc.abort();
          });

          const batchPromise = translateBatch(midBlocks, baseCfg, [], { signal: midAc.signal, timeoutMs: 2000 }).then(
            () => { midSettled = true; },
            (err) => { midSettled = true; midErr = err; }
          );
          const drive = await driveClockUntilSettled(d3Clock, () => midSettled);
          d3Clock.cancel(safetyEv);
          await batchPromise;
          check(drive.ok, 'pool.batch-mid-abort-no-deadlock', `virtual clock ${drive.reason} on mid-flight batch abort`, { seed, abortDelay, drive });
        });

        check(!hitWatchdog && midErr !== null && d3Clock.now <= abortDelay, 'pool.batch-mid-abort-rejects', `mid-flight abort did not reject promptly at t=${abortDelay} (got t=${d3Clock.now}, watchdog=${hitWatchdog})`, { seed, abortDelay, now: d3Clock.now, hitWatchdog, midErr: midErr?.message || null });
        check(sawAbortedSignal, 'pool.batch-mid-abort-signal', 'in-flight batch fetch did not receive aborted AbortSignal', { seed });
        check(startedAfterAbort === 0, 'pool.batch-mid-abort-no-fallback', `${startedAfterAbort} fetch(es) started after AbortSignal fired`, { seed, startedAfterAbort });
        check(d3Clock.pendingCount() === 0, 'pool.batch-mid-abort-timers-cleaned', `leaked ${d3Clock.pendingCount()} pending timer(s) after mid-flight abort`, { seed, pending: d3Clock.pendingCount() });
        check(unhandled.length === 0, 'pool.batch-abort-no-unhandled', `observed ${unhandled.length} unhandled rejection(s)`, { seed, count: unhandled.length });
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runPart(violations, async () => {
    const translateBatch = translatorMod?.translateBatch;
    check(
      typeof translateBatch === 'function',
      'pool.batch-preserve-exported',
      'translator.js must export translateBatch(blocks, cfg, glossary?, opts?)',
      { seed }
    );

    const r = createRng('pool:p6-preserve', seed);
    const origFetch = globalThis.fetch;
    const baseCfg = {
      provider: 'api',
      preset: 'openai',
      endpoint: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-dst-preserve',
      sourceLang: 'fr',
      targetLang: 'en',
      timeoutMs: 2000,
    };

    const n = r.int(6, 12);
    const idxs = r.shuffle(Array.from({ length: n }, (_, i) => i));
    const nPreserve = r.int(2, Math.max(2, Math.floor(n / 3)));
    const nGloss = r.int(1, Math.min(2, n - nPreserve - 2));
    const preserveSet = new Set(idxs.slice(0, nPreserve));
    const glossSet = new Set(idxs.slice(nPreserve, nPreserve + nGloss));
    const preserveGlossIdx = [...preserveSet][0];

    const glossLines = [];
    const blocks = [];
    const expected = [];
    const preservedTokens = [];

    for (let i = 0; i < n; i++) {
      if (preserveSet.has(i)) {
        const reason = i % 2 === 0 ? 'math' : 'code';
        const tok = `PRESERVE_${seed}_${i}`;
        preservedTokens.push(tok);
        const text = i === preserveGlossIdx
          ? `softmax(${tok})`
          : (reason === 'math' ? `∑ ${tok} = ∫ f(x) dx` : `def fn_${tok}(x): return x + 1`);
        if (i === preserveGlossIdx) {
          glossLines.push(`${text} = MUST_NOT_MATCH_PRESERVED`);
        }
        blocks.push({ id: i, text, preserve: true, preserveReason: reason });
        expected.push('');
      } else if (glossSet.has(i)) {
        const src = `terme exact ${seed} ${i}`;
        const dst = `GLOSS_${seed}_${i}`;
        glossLines.push(`${src} = ${dst}`);
        blocks.push({ id: i, text: src });
        expected.push(dst);
      } else {
        blocks.push({ id: i, text: `Prose block PBLK_${seed}_${i} to translate cleanly.` });
        expected.push(`PTR_${seed}_${i}`);
      }
    }
    const glossary = parseGlossary(glossLines.join('\n'));
    const tokRe = new RegExp(`PBLK_${seed}_(\\d+)`);

    const runOnce = async () => {
      let fetchCalls = 0;
      let leakedPreserved = null;
      const doneCalls = new Map();
      globalThis.fetch = async (_url, opts) => {
        fetchCalls++;
        const body = JSON.parse(opts?.body || '{}');
        const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
        for (const pt of preservedTokens) {
          if (userMsg.includes(pt)) leakedPreserved = pt;
        }
        const markers = [...userMsg.matchAll(/<<<(\d+)>>>/g)];
        let content;
        if (markers.length >= 1) {
          content = markers.map((m, k) => {
            const start = m.index + m[0].length;
            const end = k + 1 < markers.length ? markers[k + 1].index : userMsg.length;
            const seg = userMsg.slice(start, end);
            const tm = seg.match(tokRe);
            return `<<<${m[1]}>>>\nPTR_${seed}_${tm ? tm[1] : 'ERR'}`;
          }).join('\n');
        } else {
          const tm = userMsg.match(tokRe);
          content = `PTR_${seed}_${tm ? tm[1] : 'ERR'}`;
        }
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const out = await translateBatch(blocks, baseCfg, glossary, {
        timeoutMs: 2000,
        onBlockDone: (idx, tr) => { doneCalls.set(idx, tr); },
      });
      return { out, fetchCalls, leakedPreserved, doneCalls };
    };

    try {
      const r1 = await runOnce();
      const r2 = await runOnce();
      const ctx = { seed, n, nPreserve, nGloss, fetchCalls: r1.fetchCalls };

      check(deepEqual(r1.out, r2.out), 'pool.batch-preserve-deterministic', 'translateBatch with preserve blocks not deterministic', ctx);
      check(r1.leakedPreserved === null, 'pool.batch-preserve-zero-fetch', `preserve:true token "${r1.leakedPreserved}" leaked to API fetch`, { ...ctx, leaked: r1.leakedPreserved });
      check(
        Array.isArray(r1.out) && r1.out.length === n && deepEqual(r1.out, expected),
        'pool.batch-preserve-aligned',
        'translateBatch with preserve:true blocks returned wrong value or shifted indices',
        { ...ctx, got: r1.out, expected }
      );
      for (const pi of preserveSet) {
        check(r1.out[pi] === '', 'pool.batch-preserve-empty', `preserve:true block ${pi} returned ${JSON.stringify(r1.out[pi])}, expected ""`, { ...ctx, pi });
        check(!r1.doneCalls.has(pi) || r1.doneCalls.get(pi) === '', 'pool.batch-preserve-onBlockDone', `onBlockDone emitted non-empty text for preserved block ${pi}`, { ...ctx, pi, val: r1.doneCalls.get(pi) });
      }

      let allPresFetches = 0;
      globalThis.fetch = async () => { allPresFetches++; throw new Error('unexpected fetch on all-preserve page'); };
      const onlyPres = [...preserveSet].map((i) => blocks[i]);
      const onlyOut = await translateBatch(onlyPres, baseCfg, glossary, { timeoutMs: 2000 });
      check(
        allPresFetches === 0 && deepEqual(onlyOut, onlyPres.map(() => '')),
        'pool.batch-all-preserve-zero-fetch',
        `all-preserve translateBatch made ${allPresFetches} fetches or returned ${JSON.stringify(onlyOut)}`,
        { seed, allPresFetches, onlyOut }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runPart(violations, async () => {
    const translateBatch = translatorMod?.translateBatch;
    check(
      typeof translateBatch === 'function',
      'pool.batch-hidden-exported',
      'translator.js must export translateBatch(blocks, cfg, glossary?, opts?)',
      { seed }
    );

    const r = createRng('pool:p7-hidden-skip', seed);
    const origFetch = globalThis.fetch;
    const baseCfg = {
      provider: 'api',
      preset: 'openai',
      endpoint: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      apiKey: 'sk-dst-hidden',
      sourceLang: 'fr',
      targetLang: 'en',
      timeoutMs: 2000,
    };

    const n = r.int(8, 14);
    const idxs = r.shuffle(Array.from({ length: n }, (_, i) => i));
    const nHidden = r.int(3, Math.max(3, Math.floor(n / 3)));
    const nPreserve = r.int(1, Math.max(1, Math.floor((n - nHidden - 3) / 2)));
    const nGloss = r.int(1, Math.min(2, n - nHidden - nPreserve - 2));

    const hiddenIdxs = idxs.slice(0, nHidden);
    const preserveIdxs = idxs.slice(nHidden, nHidden + nPreserve);
    const glossIdxs = idxs.slice(nHidden + nPreserve, nHidden + nPreserve + nGloss);
    const hiddenSet = new Set(hiddenIdxs);
    const preserveSet = new Set(preserveIdxs);
    const glossSet = new Set(glossIdxs);

    const hiddenGlossIdx = hiddenIdxs[0];
    const bothFlagsIdx = hiddenIdxs[1];
    const preserveGlossIdx = preserveIdxs[0];

    const glossLines = [];
    const blocks = [];
    const expected = [];
    const hiddenTokens = [];
    const preservedTokens = [];

    for (let i = 0; i < n; i++) {
      if (hiddenSet.has(i)) {
        const tok = `HIDBLK_${seed}_${i}`;
        hiddenTokens.push(tok);
        const text = i === hiddenGlossIdx
          ? `label masque ${tok}`
          : `Hidden block ${tok} should never translate.`;
        if (i === hiddenGlossIdx) {
          glossLines.push(`${text} = MUST_NOT_MATCH_HIDDEN`);
        }
        const blk = { id: i, text, hidden: true };
        if (i === bothFlagsIdx) {
          blk.preserve = true;
          blk.preserveReason = 'math';
          preservedTokens.push(tok);
        }
        blocks.push(blk);
        expected.push('');
      } else if (preserveSet.has(i)) {
        const tok = `PRSBLK_${seed}_${i}`;
        preservedTokens.push(tok);
        const text = i === preserveGlossIdx
          ? `softmax(${tok})`
          : `∑ ${tok} = ∫ f(x) dx`;
        if (i === preserveGlossIdx) {
          glossLines.push(`${text} = MUST_NOT_MATCH_PRESERVED`);
        }
        blocks.push({ id: i, text, preserve: true, preserveReason: 'math', hidden: false });
        expected.push('');
      } else if (glossSet.has(i)) {
        const src = `terme visible ${seed} ${i}`;
        const dst = `VGLOSS_${seed}_${i}`;
        glossLines.push(`${src} = ${dst}`);
        blocks.push({ id: i, text: src, hidden: false });
        expected.push(dst);
      } else {
        const blk = { id: i, text: `Visible prose VBLK_${seed}_${i} for translation.` };
        if (r.bool(0.5)) blk.hidden = false;
        blocks.push(blk);
        expected.push(`VTR_${seed}_${i}`);
      }
    }

    const glossary = parseGlossary(glossLines.join('\n'));
    const vTokRe = new RegExp(`VBLK_${seed}_(\\d+)`);
    const injectPartialFallback = r.bool(0.5);

    const runOnce = async () => {
      let fetchCalls = 0;
      let leakedHidden = null;
      let leakedPreserved = null;
      let didPartialDrop = false;
      const doneCalls = new Map();

      globalThis.fetch = async (_url, opts) => {
        fetchCalls++;
        const body = JSON.parse(opts?.body || '{}');
        const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
        const sysMsg = (body.messages || []).find((m) => m.role === 'system')?.content || '';
        const combined = `${sysMsg}\n${userMsg}`;
        for (const ht of hiddenTokens) {
          if (combined.includes(ht)) leakedHidden = ht;
        }
        for (const pt of preservedTokens) {
          if (combined.includes(pt)) leakedPreserved = pt;
        }

        const markers = [...userMsg.matchAll(/<<<(\d+)>>>/g)];
        let content;
        if (markers.length >= 1) {
          const slots = markers.map((m, k) => {
            const start = m.index + m[0].length;
            const end = k + 1 < markers.length ? markers[k + 1].index : userMsg.length;
            const seg = userMsg.slice(start, end);
            const tm = seg.match(vTokRe);
            return { num: m[1], tr: tm ? `VTR_${seed}_${tm[1]}` : `LEAKED_${m[1]}` };
          });
          const emitSlots = injectPartialFallback && !didPartialDrop && slots.length >= 2
            ? ((didPartialDrop = true), slots.slice(0, -1))
            : slots;
          content = emitSlots.map((s) => `<<<${s.num}>>>\n${s.tr}`).join('\n');
        } else {
          const tm = userMsg.match(vTokRe);
          content = tm ? `VTR_${seed}_${tm[1]}` : 'LEAKED_SINGLE';
        }
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };

      const out = await translateBatch(blocks, baseCfg, glossary, {
        timeoutMs: 2000,
        onBlockDone: (idx, tr) => { doneCalls.set(idx, tr); },
      });
      return { out, fetchCalls, leakedHidden, leakedPreserved, doneCalls };
    };

    try {
      const r1 = await runOnce();
      const r2 = await runOnce();
      const ctx = { seed, n, nHidden, nPreserve, nGloss, injectPartialFallback, fetchCalls: r1.fetchCalls };

      check(deepEqual(r1.out, r2.out), 'pool.batch-hidden-deterministic', 'translateBatch with hidden blocks not deterministic', ctx);
      check(r1.leakedHidden === null, 'pool.batch-hidden-zero-fetch', `hidden:true token "${r1.leakedHidden}" leaked to API fetch`, { ...ctx, leaked: r1.leakedHidden });
      check(r1.leakedPreserved === null, 'pool.batch-hidden-preserve-zero-fetch', `preserve:true token "${r1.leakedPreserved}" leaked to API fetch`, { ...ctx, leaked: r1.leakedPreserved });
      check(
        Array.isArray(r1.out) && r1.out.length === n && deepEqual(r1.out, expected),
        'pool.batch-hidden-aligned',
        'translateBatch mixing hidden:true & preserve:true returned wrong output or shifted indices',
        { ...ctx, got: r1.out, expected }
      );
      for (const hi of hiddenSet) {
        check(r1.out[hi] === '', 'pool.batch-hidden-empty', `hidden:true block ${hi} returned ${JSON.stringify(r1.out[hi])}, expected ""`, { ...ctx, hi });
        check(!r1.doneCalls.has(hi) || r1.doneCalls.get(hi) === '', 'pool.batch-hidden-onBlockDone', `onBlockDone emitted non-empty text for hidden block ${hi}`, { ...ctx, hi, val: r1.doneCalls.get(hi) });
      }
      for (const pi of preserveSet) {
        check(r1.out[pi] === '', 'pool.batch-hidden-preserve-empty', `preserve:true block ${pi} returned ${JSON.stringify(r1.out[pi])}, expected ""`, { ...ctx, pi });
        check(!r1.doneCalls.has(pi) || r1.doneCalls.get(pi) === '', 'pool.batch-hidden-preserve-onBlockDone', `onBlockDone emitted non-empty text for preserve block ${pi}`, { ...ctx, pi, val: r1.doneCalls.get(pi) });
      }

      let allSkippedFetches = 0;
      let glossaryReads = 0;
      const trackedGlossary = glossary.map((entry) => ({
        src: entry.src,
        dst: entry.dst,
        get key() {
          glossaryReads++;
          return entry.key;
        },
      }));
      globalThis.fetch = async () => {
        allSkippedFetches++;
        return new Response(JSON.stringify({ choices: [{ message: { content: 'LEAKED_SKIPPED' } }] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      };
      const onlySkipped = [...hiddenIdxs, ...preserveIdxs].map((i) => blocks[i]);
      const onlyOut = await translateBatch(onlySkipped, baseCfg, trackedGlossary, { timeoutMs: 2000 });
      check(
        allSkippedFetches === 0,
        'pool.batch-all-hidden-zero-fetch',
        `all-hidden/preserve translateBatch made ${allSkippedFetches} API fetch(es)`,
        { seed, allSkippedFetches }
      );
      check(
        glossaryReads === 0,
        'pool.batch-all-hidden-zero-glossary',
        `all-hidden/preserve translateBatch performed ${glossaryReads} glossary key lookup(s)`,
        { seed, glossaryReads }
      );
      check(
        deepEqual(onlyOut, onlySkipped.map(() => '')),
        'pool.batch-all-hidden-empty',
        `all-hidden/preserve translateBatch returned ${JSON.stringify(onlyOut)}, expected all ""`,
        { seed, onlyOut }
      );

      let localErr = null;
      let localOut = null;
      try {
        localOut = await translateBatch(onlySkipped, { provider: 'local', sourceLang: 'auto', targetLang: 'en' }, trackedGlossary);
      } catch (err) {
        localErr = err;
      }
      check(
        localErr === null && deepEqual(localOut, onlySkipped.map(() => '')),
        'pool.batch-hidden-local-skip',
        `local-provider all-hidden/preserve translateBatch failed: ${localErr?.message || JSON.stringify(localOut)}`,
        { seed, localErr: localErr?.message || null }
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  await runPart(violations, async () => {
    const r = createRng('pool:local-worker-cancel', seed);
    const localCfg = { provider: 'local', sourceLang: 'fr', targetLang: 'en' };
    const stepOps = Array.from({ length: r.int(16, 26) }, (_, k) => ({
      op: r.pick([
        'enqueue', 'enqueue', 'enqueue',
        'phase-ready', 'token', 'resolve', 'reject',
        'cancel-cold', 'cancel-warm', 'cancel-dynamic',
        'abort-one', 'fatal', 'onerror', 'stale-reply',
      ]),
      withSignal: r.bool(0.45),
      tag: `S${seed}K${k}`,
    }));

    const runWarmCancelSim = async () => {
      const prevWorker = globalThis.Worker;
      const hasPrevWorker = Object.prototype.hasOwnProperty.call(globalThis, 'Worker');
      const workers = [];
      const unhandled = [];
      const onUnhandled = (reason) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      const wClock = createVirtualClock();

      class FakeWorker {
        constructor(url, opts) {
          this.url = url;
          this.opts = opts;
          this.posted = [];
          this.terminated = false;
          this.onmessage = null;
          this.onerror = null;
          workers.push(this);
        }
        postMessage(msg) { this.posted.push(msg); }
        terminate() { this.terminated = true; }
      }

      const traceDigest = [];
      globalThis.Worker = FakeWorker;
      try {
        await withVirtualTimers(wClock, async () => {
          resetWorker();
          let oracleWorker = null;
          let oracleReady = false;
          let oracleSpawns = 0;
          const oraclePending = new Map();
          const cancelledIds = [];

          const assertOracleSync = (phaseTag) => {
            check(
              workers.length === oracleSpawns,
              'pool.local-worker-spawn-count',
              `[${phaseTag}] workers.length=${workers.length} != oracleSpawns=${oracleSpawns}`,
              { seed, phaseTag, workersLen: workers.length, oracleSpawns }
            );
            check(
              isLocalWorkerReady() === oracleReady,
              'pool.local-worker-ready-oracle',
              `[${phaseTag}] isLocalWorkerReady()=${isLocalWorkerReady()} != oracleReady=${oracleReady}`,
              { seed, phaseTag, got: isLocalWorkerReady(), expected: oracleReady }
            );
            for (let i = 0; i < workers.length; i++) {
              const shouldBeAlive = oracleWorker === workers[i];
              check(
                workers[i].terminated === !shouldBeAlive,
                'pool.local-worker-termination-oracle',
                `[${phaseTag}] worker[${i}].terminated=${workers[i].terminated}, expected ${!shouldBeAlive}`,
                { seed, phaseTag, idx: i, shouldBeAlive }
              );
            }
          };

          const launchReq = (text, withSignal = false) => {
            if (!oracleWorker) {
              oracleSpawns++;
            }
            const ac = withSignal ? new AbortController() : null;
            const rec = { id: null, settled: false, value: undefined, err: null, tokens: [], ac };
            rec.promise = translateText(text, localCfg, [], {
              signal: ac?.signal || null,
              onToken: (tok) => rec.tokens.push(tok),
            }).then(
              (v) => { rec.settled = true; rec.value = v; },
              (e) => { rec.settled = true; rec.err = e; }
            );
            oracleWorker = workers[workers.length - 1];
            const postedMsg = oracleWorker.posted.at(-1);
            rec.id = postedMsg.id;
            oraclePending.set(rec.id, rec);
            return rec;
          };

          const pCold = launchReq(`Bonjour ${seed}`);
          assertOracleSync('opening-cold-launch');
          cancelActive('Cancelled', { keepWorker: isLocalWorkerReady() });
          await pCold.promise;
          oracleWorker = null;
          oracleReady = false;
          oraclePending.clear();
          check(
            pCold.err instanceof Error && /Cancelled/.test(pCold.err.message) && workers[0].terminated === true && isLocalWorkerReady() === false,
            'pool.local-worker-cold-cancel',
            `cold Cancel did not terminate unready worker or reject pending promise`,
            { seed, err: pCold.err?.message || null, terminated: workers[0]?.terminated, ready: isLocalWorkerReady() }
          );
          assertOracleSync('opening-cold-cancelled');

          const pWarm = launchReq(`Bonsoir ${seed}`);
          assertOracleSync('opening-warm-launch');
          oracleWorker.onmessage({ data: { type: 'phase', phase: 'ready' } });
          oracleReady = true;
          assertOracleSync('opening-warm-ready');

          const warmId = pWarm.id;
          cancelActive('Cancelled', { keepWorker: isLocalWorkerReady() });
          await pWarm.promise;
          oraclePending.clear();
          cancelledIds.push(warmId);
          check(
            pWarm.err instanceof Error && /Cancelled/.test(pWarm.err.message) &&
            oracleWorker.terminated === false && isLocalWorkerReady() === true,
            'pool.local-worker-warm-cancel-preserves',
            'warm Cancel terminated ready worker or cleared ready flag',
            { seed, err: pWarm.err?.message || null, terminated: oracleWorker.terminated, ready: isLocalWorkerReady() }
          );
          check(
            oracleWorker.posted.some((m) => m.type === 'cancel' && Array.isArray(m.ids) && m.ids.includes(warmId)),
            'pool.local-worker-warm-cancel-msg',
            'warm Cancel did not post cancel message with pending request id',
            { seed, warmId, posted: oracleWorker.posted }
          );
          assertOracleSync('opening-warm-cancelled');

          oracleWorker.onmessage({ data: { id: warmId, text: 'Late stale reply' } });

          const pReuse = launchReq(`Merci ${seed}`);
          check(workers.length === 2, 'pool.local-worker-warm-reuse', `expected warm worker reuse (workers=2), got ${workers.length}`, { seed, workersLen: workers.length });
          oracleWorker.onmessage({ data: { id: pReuse.id, text: `Thanks ${seed}` } });
          await pReuse.promise;
          oraclePending.delete(pReuse.id);
          check(pReuse.err === null && pReuse.value === `Thanks ${seed}`, 'pool.local-worker-reuse-resolves', `warm reused worker resolved "${pReuse.value}" err="${pReuse.err?.message}"`, { seed, val: pReuse.value });
          assertOracleSync('opening-warm-reused');
          traceDigest.push(`open:${workers.length}:${isLocalWorkerReady()}`);

          for (let si = 0; si < stepOps.length; si++) {
            const { op, withSignal, tag } = stepOps[si];
            if (op === 'enqueue') {
              launchReq(`Phrase ${tag}`, withSignal);
            } else if (op === 'phase-ready' && oracleWorker && !oracleReady) {
              oracleWorker.onmessage({ data: { type: 'phase', phase: 'ready' } });
              oracleReady = true;
            } else if (op === 'token' && oraclePending.size > 0) {
              const first = oraclePending.values().next().value;
              const tok = `tok_${tag}`;
              oracleWorker.onmessage({ data: { type: 'token', id: first.id, text: tok } });
              check(first.tokens.at(-1) === tok, 'pool.local-worker-token-stream', 'onToken did not receive streamed token', { seed, si, tok });
            } else if (op === 'resolve' && oraclePending.size > 0) {
              const first = oraclePending.values().next().value;
              const out = `TR_${tag}`;
              oracleWorker.onmessage({ data: { id: first.id, text: out } });
              await first.promise;
              oraclePending.delete(first.id);
              check(first.err === null && first.value === out, 'pool.local-worker-resolve', `resolve mismatch: got ${first.value}, err=${first.err?.message}`, { seed, si, out });
            } else if (op === 'reject' && oraclePending.size > 0) {
              const first = oraclePending.values().next().value;
              const msg = `Err_${tag}`;
              oracleWorker.onmessage({ data: { id: first.id, error: msg } });
              await first.promise;
              oraclePending.delete(first.id);
              check(first.err instanceof Error && first.err.message === msg, 'pool.local-worker-reject', `reject mismatch: ${first.err?.message}`, { seed, si, msg });
            } else if (op === 'cancel-cold' || op === 'cancel-warm' || op === 'cancel-dynamic') {
              const keep = op === 'cancel-warm' ? true : (op === 'cancel-cold' ? false : isLocalWorkerReady());
              const hadPending = oraclePending.size > 0;
              const expectedIds = [...oraclePending.keys()];
              const activeBefore = oracleWorker;
              const postedBefore = activeBefore ? activeBefore.posted.length : 0;
              const pendingSnapshot = [...oraclePending.values()];
              cancelActive(`Cancelled_${tag}`, { keepWorker: keep });
              for (const rec of pendingSnapshot) await rec.promise;
              if (hadPending) {
                for (const rec of pendingSnapshot) {
                  check(
                    rec.err instanceof Error && rec.err.message === `Cancelled_${tag}`,
                    'pool.local-worker-cancel-rejects-all',
                    `cancelled req ${rec.id} did not reject cleanly`,
                    { seed, si, op, keep, err: rec.err?.message || null }
                  );
                  cancelledIds.push(rec.id);
                }
                oraclePending.clear();
                if (!keep) {
                  oracleWorker = null;
                  oracleReady = false;
                } else if (activeBefore) {
                  const newPosts = activeBefore.posted.slice(postedBefore);
                  const cancelMsg = newPosts.find((m) => m.type === 'cancel' && Array.isArray(m.ids));
                  check(
                    Boolean(cancelMsg) && deepEqual(cancelMsg.ids, expectedIds),
                    'pool.local-worker-warm-cancel-ids',
                    `warm cancel ids mismatch: got ${JSON.stringify(cancelMsg?.ids)}, expected ${JSON.stringify(expectedIds)}`,
                    { seed, si, expectedIds, newPosts }
                  );
                }
              }
            } else if (op === 'abort-one') {
              const target = [...oraclePending.values()].find((rec) => rec.ac && !rec.ac.signal.aborted);
              if (target) {
                const postedBefore = oracleWorker.posted.length;
                target.ac.abort();
                await target.promise;
                oraclePending.delete(target.id);
                cancelledIds.push(target.id);
                const newPosts = oracleWorker.posted.slice(postedBefore);
                check(
                  target.err instanceof Error && /Cancelled/.test(target.err.message) &&
                  newPosts.some((m) => m.type === 'cancel' && m.id === target.id),
                  'pool.local-worker-signal-abort-one',
                  'per-request AbortSignal did not cancel single local worker request cleanly',
                  { seed, si, targetId: target.id, newPosts }
                );
              }
            } else if ((op === 'fatal' || op === 'onerror') && oracleWorker) {
              const pendingSnapshot = [...oraclePending.values()];
              if (op === 'fatal') oracleWorker.onmessage({ data: { type: 'fatal', error: `Fatal_${tag}` } });
              else oracleWorker.onerror({ message: `OnErr_${tag}` });
              for (const rec of pendingSnapshot) await rec.promise;
              for (const rec of pendingSnapshot) {
                check(rec.err instanceof Error, 'pool.local-worker-fatal-rejects', `pending req ${rec.id} did not reject on ${op}`, { seed, si, op });
              }
              oraclePending.clear();
              oracleWorker = null;
              oracleReady = false;
            } else if (op === 'stale-reply' && oracleWorker && cancelledIds.length > 0) {
              const staleId = cancelledIds[cancelledIds.length - 1];
              oracleWorker.onmessage({ data: { id: staleId, text: `STALE_${tag}` } });
            }

            assertOracleSync(`step-${si}-${op}`);
            traceDigest.push(`${si}:${op}:${workers.length}:${oracleReady}:${oraclePending.size}`);
          }

          for (const rec of [...oraclePending.values()]) {
            oracleWorker.onmessage({ data: { id: rec.id, text: `DRAIN_${rec.id}` } });
            await rec.promise;
            oraclePending.delete(rec.id);
            check(rec.err === null && rec.value === `DRAIN_${rec.id}`, 'pool.local-worker-final-drain', 'failed draining remaining local worker req', { seed, id: rec.id });
          }
          check(wClock.pendingCount() === 0, 'pool.local-worker-stall-timer-cleared', `leaked ${wClock.pendingCount()} stall timer(s) after drain`, { seed, pending: wClock.pendingCount() });
          resetWorker();
          await new Promise((res) => setImmediate(res));
        });
      } finally {
        resetWorker();
        process.off('unhandledRejection', onUnhandled);
        if (hasPrevWorker) globalThis.Worker = prevWorker;
        else delete globalThis.Worker;
      }
      check(unhandled.length === 0, 'pool.local-worker-no-unhandled', `observed ${unhandled.length} unhandled rejection(s)`, { seed, count: unhandled.length });
      return traceDigest;
    };

    const d1 = await runWarmCancelSim();
    const d2 = await runWarmCancelSim();
    check(deepEqual(d1, d2), 'pool.local-worker-deterministic', 'local worker warm/cold cancel differential trace not deterministic', { seed });
  });

  await runPart(violations, async () => {
    const fetchChat = translatorMod?.fetchChat;
    const parseRetryAfterMs = translatorMod?.parseRetryAfterMs;
    const translateBatch = translatorMod?.translateBatch;
    check(
      typeof fetchChat === 'function' && typeof parseRetryAfterMs === 'function' && typeof translateBatch === 'function',
      'pool.http-exports',
      'translator.js must export fetchChat, parseRetryAfterMs, and translateBatch',
      { seed }
    );

    const r = createRng('pool:http-fault-matrix', seed);
    const baseNowMs = 1760000000000 + r.int(0, 100000) * 1000;
    const deltaSec = r.int(1, 9);
    const deltaMs = parseRetryAfterMs(String(deltaSec), 0, () => baseNowMs);
    recordCoverage('pool.http.retry-after-delta');
    check(
      deltaMs === deltaSec * 1000,
      'pool.http-retry-after-delta',
      `parseRetryAfterMs("${deltaSec}") returned ${deltaMs}, expected ${deltaSec * 1000}`,
      { seed, deltaSec, deltaMs }
    );

    const zeroDelta = parseRetryAfterMs('0', 0, baseNowMs);
    const hugeDelta = parseRetryAfterMs('999999', 0, baseNowMs);
    const negDelta = parseRetryAfterMs('-5', 1, baseNowMs);
    const badHeader = parseRetryAfterMs('not-a-date-or-number', 1, baseNowMs);
    recordCoverage('pool.http.retry-after-malformed');
    check(
      zeroDelta === 0 && hugeDelta === 10000 &&
      negDelta >= 0 && negDelta <= 10000 &&
      badHeader >= 0 && badHeader <= 10000,
      'pool.http-retry-after-bounds',
      `parseRetryAfterMs bounds failed: zero=${zeroDelta} huge=${hugeDelta} neg=${negDelta} bad=${badHeader}`,
      { seed, zeroDelta, hugeDelta, negDelta, badHeader }
    );

    const futureSec = r.int(1, 8);
    const futureDateHdr = new Date(baseNowMs + futureSec * 1000).toUTCString();
    const pastDateHdr = new Date(baseNowMs - 5000).toUTCString();
    const futureMsFn = parseRetryAfterMs(futureDateHdr, 0, () => baseNowMs);
    const futureMsNum = parseRetryAfterMs(futureDateHdr, 0, baseNowMs);
    const pastMs = parseRetryAfterMs(pastDateHdr, 0, baseNowMs);
    recordCoverage('pool.http.retry-after-date');
    check(
      futureMsFn === futureSec * 1000 && futureMsNum === futureSec * 1000 && pastMs === 0,
      'pool.http-retry-after-http-date',
      `HTTP-date Retry-After mismatch: futureFn=${futureMsFn} futureNum=${futureMsNum} past=${pastMs} expected=${futureSec * 1000}`,
      { seed, futureDateHdr, futureMsFn, futureMsNum, pastMs }
    );

    const origFetch = globalThis.fetch;
    const baseCfg = {
      provider: 'api',
      preset: 'openai',
      endpoint: 'https://api.openai.com/v1',
      model: 'mock-http-model',
      apiKey: 'sk-dst',
      sourceLang: 'fr',
      targetLang: 'en',
      timeoutMs: 0,
    };

    try {
      const retryStatuses = [429, 500, 502, 503];
      for (const st of retryStatuses) {
        recordCoverage(`pool.http.status-${st}`);
        let calls = 0;
        const sleepDelays = [];
        const useDateHdr = (seed + st) % 2 === 0;
        const waitSec = r.int(1, 4);
        const hdrVal = useDateHdr
          ? new Date(baseNowMs + waitSec * 1000).toUTCString()
          : String(waitSec);
        globalThis.fetch = async () => {
          calls++;
          if (calls <= 2) {
            return new Response(`transient ${st}`, {
              status: st,
              headers: { 'retry-after': hdrVal },
            });
          }
          return new Response(
            JSON.stringify({ choices: [{ message: { content: `OK_${st}_${seed}` } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        };
        const out = await fetchChat('sys', 'user', baseCfg, {
          maxRetries: 3,
          now: () => baseNowMs,
          sleep: async (ms) => { sleepDelays.push(ms); },
        });
        check(
          out === `OK_${st}_${seed}` && calls === 3 && sleepDelays.length === 2 &&
          sleepDelays.every((d) => d === waitSec * 1000),
          'pool.http-retryable-recovery',
          `status ${st} recovery failed: out=${JSON.stringify(out)} calls=${calls} sleeps=${JSON.stringify(sleepDelays)}`,
          { seed, st, calls, sleepDelays, waitSec }
        );
      }

      const failStatus = r.pick(retryStatuses);
      let exhaustedCalls = 0;
      globalThis.fetch = async () => {
        exhaustedCalls++;
        return new Response('still failing', { status: failStatus, headers: { 'retry-after': '1' } });
      };
      let exhaustedErr = null;
      try {
        await fetchChat('sys', 'user', baseCfg, {
          maxRetries: 0,
          now: () => baseNowMs,
          sleep: async () => {},
        });
      } catch (err) {
        exhaustedErr = err;
      }
      recordCoverage('pool.http.max-retries-zero');
      check(
        exhaustedCalls === 1 && exhaustedErr instanceof Error && exhaustedErr.message.includes(`HTTP ${failStatus}`),
        'pool.http-max-retries-zero',
        `maxRetries:0 failed: calls=${exhaustedCalls} err=${exhaustedErr?.message}`,
        { seed, failStatus, exhaustedCalls }
      );

      const badBodies = [
        {},
        { choices: [] },
        { choices: [{}] },
        { choices: [{ message: {} }] },
        { choices: [{ message: { content: null } }] },
      ];
      for (let bi = 0; bi < badBodies.length; bi++) {
        globalThis.fetch = async () => new Response(JSON.stringify(badBodies[bi]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
        let schemaErr = null;
        try {
          await fetchChat('sys', 'user', baseCfg, { maxRetries: 0, sleep: async () => {} });
        } catch (err) {
          schemaErr = err;
        }
        recordCoverage('pool.http.invalid-200-schema');
        check(
          schemaErr instanceof Error,
          'pool.http-invalid-200-rejected',
          `HTTP 200 invalid body #${bi} was silently accepted instead of throwing`,
          { seed, bi, body: badBodies[bi] }
        );
      }

      const abortAc = new AbortController();
      let sleepAbortCalls = 0;
      globalThis.fetch = async () => {
        sleepAbortCalls++;
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '5' } });
      };
      let sleepAbortErr = null;
      try {
        await fetchChat('sys', 'user', baseCfg, {
          signal: abortAc.signal,
          maxRetries: 4,
          now: () => baseNowMs,
          sleep: (_ms, sig) => new Promise((_resolve, reject) => {
            queueMicrotask(() => abortAc.abort());
            if (sig) {
              sig.addEventListener('abort', () => reject(new Error('sleep-aborted')), { once: true });
            }
          }),
        });
      } catch (err) {
        sleepAbortErr = err;
      }
      recordCoverage('pool.http.abort-during-sleep');
      check(
        sleepAbortCalls === 1 && sleepAbortErr instanceof Error && /Cancelled/.test(sleepAbortErr.message),
        'pool.http-abort-during-sleep',
        `abort during retry sleep did not halt before retry: calls=${sleepAbortCalls} err=${sleepAbortErr?.message}`,
        { seed, sleepAbortCalls, err: sleepAbortErr?.message }
      );

      const poolConc = r.int(1, 5);
      const blockCount = r.int(8, 16);
      const blocks = Array.from({ length: blockCount }, (_, i) => `Phrase source numero ${i + 1} seed ${seed}.`);
      const clock = createVirtualClock();
      let activeFetches = 0;
      let peakActiveFetches = 0;
      let totalFetches = 0;
      let batchCalls = 0;
      let fallbackCalls = 0;

      globalThis.fetch = async (_url, reqOpts) => {
        totalFetches++;
        activeFetches++;
        if (activeFetches > peakActiveFetches) peakActiveFetches = activeFetches;
        const parsed = JSON.parse(reqOpts.body);
        const userText = parsed.messages?.[1]?.content || '';
        const isBatched = userText.includes('<<<1>>>') && userText.includes('<<<2>>>');
        if (isBatched) batchCalls++;
        else fallbackCalls++;
        const delayTicks = r.int(2, 12);
        try {
          await clock.sleep(delayTicks, reqOpts.signal);
          const content = isBatched
            ? 'UNPARSEABLE_MALFORMED_BATCH_RESPONSE_FORCING_FALLBACK'
            : `TR_${userText.slice(0, 24)}`;
          return new Response(
            JSON.stringify({ choices: [{ message: { content } }] }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        } finally {
          activeFetches--;
        }
      };

      let stormDone = false;
      const stormP = translateBatch(blocks, baseCfg, [], {
        concurrency: poolConc,
        maxBlocks: 4,
        maxRetries: 0,
        now: () => baseNowMs,
        sleep: async () => {},
      }).finally(() => { stormDone = true; });

      for (let ticks = 0; ticks < 400 && !stormDone; ticks++) {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
        if (!clock.stepNext() && !stormDone) {
          await new Promise((res) => setImmediate(res));
        }
      }
      const stormOut = await stormP;
      recordCoverage('pool.http.fallback-storm-gate');
      check(
        peakActiveFetches <= poolConc && activeFetches === 0 &&
        stormOut.length === blockCount && batchCalls >= 2 && fallbackCalls === blockCount,
        'pool.http-fallback-storm-concurrency-cap',
        `fallback storm violated concurrency cap: peak=${peakActiveFetches} limit=${poolConc} active=${activeFetches} batches=${batchCalls} fallbacks=${fallbackCalls}`,
        { seed, poolConc, blockCount, peakActiveFetches, activeFetches, totalFetches, batchCalls, fallbackCalls }
      );
    } finally {
      cancelActive('dst-http-cleanup', { keepWorker: true });
      globalThis.fetch = origFetch;
    }
  });
}
