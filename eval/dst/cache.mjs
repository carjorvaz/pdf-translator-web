import {
  shrinkTrace, createRng, check, runPart, deepEqual, recordCoverage, createVirtualClock,
} from './shared.mjs';

const cacheMod = await import('../../cache.js').catch(() => null);

function createSimulatedIdb(clock, opts = {}) {
  const stores = new Map();
  let nextOpenFault = opts.initialOpenFault || null;
  let missingStoresOnNextOpen = Boolean(opts.missingStoresOnFirstOpen);
  let blockDeleteDatabase = Boolean(opts.blockDeleteDatabase);
  let nextTxFault = null;
  const txCounts = { readonly: 0, readwrite: 0, total: 0 };
  const openCounts = { opens: 0, deletes: 0 };

  const makeDomErr = (name, message, extra = {}) => {
    const e = new Error(message || name);
    e.name = name;
    Object.assign(e, extra);
    return e;
  };

  const IDBKeyRangeSim = {
    bound(lower, upper, lowerOpen = false, upperOpen = false) {
      return { lower, upper, lowerOpen, upperOpen };
    },
  };

  const matchesRange = (key, range) => {
    if (!range) return true;
    if (range.lower !== undefined) {
      if (range.lowerOpen ? !(key > range.lower) : !(key >= range.lower)) return false;
    }
    if (range.upper !== undefined) {
      if (range.upperOpen ? !(key < range.upper) : !(key <= range.upper)) return false;
    }
    return true;
  };

  const makeDb = (missingStores = false) => {
    const db = {
      closed: false,
      onversionchange: null,
      onclose: null,
      objectStoreNames: {
        contains: (name) => (missingStores ? name === 'translations' : stores.has(name)),
      },
      createObjectStore: (name) => {
        if (!stores.has(name)) stores.set(name, new Map());
      },
      close: () => {
        db.closed = true;
      },
      transaction: (storeName, mode = 'readonly') => {
        txCounts.total++;
        if (mode === 'readwrite') txCounts.readwrite++;
        else txCounts.readonly++;
        const fault = nextTxFault;
        nextTxFault = null;
        const map = stores.get(storeName);
        const staged = mode === 'readwrite' ? new Map(map || []) : null;
        const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
        let pending = 0;
        let finished = false;
        let failed = false;

        const finishTx = () => {
          if (finished || pending > 0) return;
          finished = true;
          queueMicrotask(() => {
            if (failed) return;
            if (mode === 'readwrite' && map && staged) {
              map.clear();
              for (const [k, v] of staged) map.set(k, v);
            }
            if (typeof tx.oncomplete === 'function') tx.oncomplete();
          });
        };

        const failTx = (err, abort = false) => {
          if (finished) return;
          finished = true;
          failed = true;
          tx.error = err;
          queueMicrotask(() => {
            if (abort && typeof tx.onabort === 'function') tx.onabort();
            else if (typeof tx.onerror === 'function') tx.onerror();
          });
        };

        tx.objectStore = (name) => {
          if (!stores.has(name)) {
            throw makeDomErr('NotFoundError', `Object store "${name}" not found`);
          }
          const activeMap = mode === 'readwrite' ? staged : stores.get(name);
          return {
            get: (k) => {
              pending++;
              const req = { result: undefined, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                if (fault && fault.op !== 'put') {
                  req.error = fault.err;
                  if (typeof req.onerror === 'function') req.onerror();
                  failTx(fault.err, fault.abort);
                  return;
                }
                req.result = activeMap.has(k) ? activeMap.get(k) : undefined;
                if (typeof req.onsuccess === 'function') req.onsuccess();
                pending--;
                finishTx();
              });
              return req;
            },
            put: (v, k) => {
              pending++;
              const req = { result: k, error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => {
                if (fault) {
                  req.error = fault.err;
                  if (typeof req.onerror === 'function') req.onerror();
                  failTx(fault.err, fault.abort);
                  return;
                }
                activeMap.set(k, v);
                if (typeof req.onsuccess === 'function') req.onsuccess();
                pending--;
                finishTx();
              });
              return req;
            },
            openCursor: (range) => {
              pending++;
              const req = { result: null, error: null, onsuccess: null, onerror: null };
              const matchingKeys = [...activeMap.keys()]
                .filter((k) => matchesRange(k, range))
                .sort((a, b) => (a < b ? -1 : (a > b ? 1 : 0)));
              let idx = 0;
              const emitNext = () => {
                queueMicrotask(() => {
                  if (fault) {
                    req.error = fault.err;
                    if (typeof req.onerror === 'function') req.onerror();
                    failTx(fault.err, fault.abort);
                    return;
                  }
                  if (idx >= matchingKeys.length) {
                    req.result = null;
                    if (typeof req.onsuccess === 'function') req.onsuccess();
                    pending--;
                    finishTx();
                    return;
                  }
                  const key = matchingKeys[idx++];
                  req.result = {
                    key,
                    value: activeMap.get(key),
                    continue: () => emitNext(),
                  };
                  if (typeof req.onsuccess === 'function') req.onsuccess();
                });
              };
              emitNext();
              return req;
            },
          };
        };
        return tx;
      },
    };
    return db;
  };

  const indexedDB = {
    IDBKeyRange: IDBKeyRangeSim,
    open: () => {
      openCounts.opens++;
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      const openFault = nextOpenFault;
      nextOpenFault = null;
      if (openFault === 'stall') {
        return req;
      }
      queueMicrotask(() => {
        if (openFault === 'version-error') {
          req.error = makeDomErr('VersionError', 'Simulated IDB VersionError');
          if (typeof req.onerror === 'function') req.onerror();
          return;
        }
        if (openFault === 'blocked') {
          if (typeof req.onblocked === 'function') req.onblocked();
          return;
        }
        const corruptSchema = missingStoresOnNextOpen;
        missingStoresOnNextOpen = false;
        const db = makeDb(corruptSchema);
        req.result = db;
        if (!corruptSchema && stores.size === 0 && typeof req.onupgradeneeded === 'function') {
          req.onupgradeneeded();
        }
        if (typeof req.onsuccess === 'function') req.onsuccess();
      });
      return req;
    },
    deleteDatabase: () => {
      openCounts.deletes++;
      const req = { onsuccess: null, onerror: null, onblocked: null };
      stores.clear();
      if (!blockDeleteDatabase) {
        queueMicrotask(() => {
          if (typeof req.onsuccess === 'function') req.onsuccess();
        });
      }
      return req;
    },
  };

  return {
    indexedDB,
    IDBKeyRange: IDBKeyRangeSim,
    stores,
    txCounts,
    openCounts,
    setNextOpenFault(kind) { nextOpenFault = kind; },
    setMissingStoresOnNextOpen(v) { missingStoresOnNextOpen = Boolean(v); },
    setBlockDeleteDatabase(v) { blockDeleteDatabase = Boolean(v); },
    setNextTxFault(err, { abort = false, op = 'any' } = {}) { nextTxFault = { err, abort, op }; },
    injectCorruptRecord(storeName, key, badVal) {
      if (!stores.has(storeName)) stores.set(storeName, new Map());
      stores.get(storeName).set(key, badVal);
    },
    makeDomErr,
  };
}

export async function runCacheSeed(seed, rng, violations) {
  await runPart(violations, async () => {
    const createCacheStore = cacheMod?.createCacheStore;
    const hashKeySync = cacheMod?.hashKeySync;
    const hashKey = cacheMod?.hashKey;
    check(
      typeof createCacheStore === 'function' && typeof hashKeySync === 'function' && typeof hashKey === 'function',
      'cache.exports',
      'cache.js must export createCacheStore, hashKeySync, and hashKey',
      { seed }
    );

    const r = createRng('cache:hash', seed);
    const samples = [
      '',
      `ascii-key-${seed}`,
      `Français élève naïve ${seed}`,
      `日本語テスト ${seed}`,
      `العربية النص ${seed}`,
      `emoji 🔥📄✨ ${r.int(1, 99999)}`,
      'a'.repeat(r.int(64, 512)),
    ];
    for (const s of samples) {
      const syncHex = hashKeySync(s);
      const asyncHex = await hashKey(s);
      check(
        syncHex === asyncHex && /^[0-9a-f]{32}$/.test(syncHex),
        'cache.hashKeySync-matches-hashKey',
        `hashKeySync(${JSON.stringify(s.slice(0, 24))})=${syncHex} != hashKey=${asyncHex}`,
        { seed, syncHex, asyncHex }
      );
    }
    recordCoverage('cache.hash-parity');

    const rSim = createRng('cache:sim-trace', seed);
    const keyPool = Array.from({ length: 12 }, (_, i) => hashKeySync(`dst-tr-s${seed}-k${i}`));
    const docIds = [`docA_${seed}`, `docB_${seed}`];
    const modes = ['auto-fr-tech1-dl0-v8', 'ocr-fr-tech0-dl1-v8'];
    const stepCount = rSim.int(24, 36);
    const trace = [];
    for (let i = 0; i < stepCount; i++) {
      const op = rSim.pick([
        'setTr', 'getTr', 'putBatch', 'getBatch', 'setPage', 'getPage', 'getAllPages',
        'setDoc', 'getDoc', 'faultQuota', 'faultAbort', 'faultCorrupt',
      ]);
      trace.push({
        op,
        keyIdx: rSim.int(0, keyPool.length - 1),
        batchSize: rSim.int(2, 8),
        docIdx: rSim.int(0, docIds.length - 1),
        pageNo: rSim.int(1, 5),
        modeIdx: rSim.int(0, modes.length - 1),
        val: `tr_${seed}_${i}_${rSim.int(1, 999)}`,
        useQuotaCode: rSim.bool(0.5),
      });
    }

    const executeTrace = async (steps, verifyCoverage = false) => {
      const clock = createVirtualClock();
      const sim = createSimulatedIdb(clock);
      const errLog = [];
      const store = createCacheStore({
        indexedDB: sim.indexedDB,
        IDBKeyRange: sim.IDBKeyRange,
        clock,
        onError: (ev) => errLog.push(ev),
        maxScan: 100,
        openTimeoutMs: 500,
        deleteTimeoutMs: 250,
      });

      const refTr = new Map();
      const refPages = new Map();
      const refDocs = new Map();

      try {
        for (let si = 0; si < steps.length; si++) {
          const st = steps[si];
          const k = keyPool[st.keyIdx % keyPool.length];
          const docId = docIds[st.docIdx % docIds.length];
          const mode = modes[st.modeIdx % modes.length];

          if (st.op === 'setTr') {
            const res = await store.setTranslation(k, st.val);
            if (!res.ok || res.quotaExceeded || res.error !== null) {
              return { failed: true, violation: { invariant: 'cache.setTranslation-ok', message: `setTranslation failed at step ${si}`, step: si } };
            }
            refTr.set(k, st.val);
          } else if (st.op === 'getTr') {
            const got = await store.getTranslation(k);
            const exp = refTr.has(k) ? refTr.get(k) : null;
            if (got !== exp) {
              return { failed: true, violation: { invariant: 'cache.getTranslation-oracle', message: `getTranslation mismatch at step ${si}: got=${JSON.stringify(got)} exp=${JSON.stringify(exp)}`, step: si } };
            }
          } else if (st.op === 'putBatch') {
            const entries = [];
            for (let b = 0; b < st.batchSize; b++) {
              const bk = keyPool[(st.keyIdx + b) % keyPool.length];
              entries.push([bk, `${st.val}_b${b}`]);
            }
            const txBefore = sim.txCounts.readwrite;
            const res = await store.putTranslationsBatch(entries);
            const txDelta = sim.txCounts.readwrite - txBefore;
            if (verifyCoverage) recordCoverage('cache.single-tx-put-batch');
            if (!res.ok || res.count !== entries.length || txDelta !== 1) {
              return { failed: true, violation: { invariant: 'cache.putTranslationsBatch-single-tx', message: `putTranslationsBatch txDelta=${txDelta} ok=${res.ok} count=${res.count}`, step: si } };
            }
            for (const [bk, bv] of entries) refTr.set(bk, bv);
          } else if (st.op === 'getBatch') {
            const reqKeys = [];
            for (let b = 0; b < st.batchSize; b++) {
              reqKeys.push(keyPool[(st.keyIdx + b) % keyPool.length]);
            }
            const txBefore = sim.txCounts.readonly;
            const gotMap = await store.getTranslationsBatch(reqKeys);
            const txDelta = sim.txCounts.readonly - txBefore;
            if (verifyCoverage) recordCoverage('cache.single-tx-get-batch');
            if (txDelta !== 1) {
              return { failed: true, violation: { invariant: 'cache.getTranslationsBatch-single-tx', message: `getTranslationsBatch txDelta=${txDelta}, expected 1`, step: si } };
            }
            const expMap = new Map();
            for (const rk of new Set(reqKeys)) {
              if (refTr.has(rk)) expMap.set(rk, refTr.get(rk));
            }
            if (!deepEqual(gotMap, expMap)) {
              return { failed: true, violation: { invariant: 'cache.getTranslationsBatch-oracle', message: `getTranslationsBatch diverged at step ${si}`, step: si } };
            }
          } else if (st.op === 'setPage') {
            const payload = { blocks: [{ id: 0, text: st.val }], pageNo: st.pageNo };
            const res = await store.setPageBlocks(docId, st.pageNo, mode, payload);
            if (!res.ok) {
              return { failed: true, violation: { invariant: 'cache.setPageBlocks-ok', message: `setPageBlocks failed at step ${si}`, step: si } };
            }
            refPages.set(`${docId}:${st.pageNo}:${mode}`, payload);
          } else if (st.op === 'getPage') {
            const got = await store.getPageBlocks(docId, st.pageNo, mode);
            const exp = refPages.get(`${docId}:${st.pageNo}:${mode}`) ?? null;
            if (!deepEqual(got, exp)) {
              return { failed: true, violation: { invariant: 'cache.getPageBlocks-oracle', message: `getPageBlocks diverged at step ${si}`, step: si } };
            }
          } else if (st.op === 'getAllPages') {
            const gotMap = await store.getAllPageBlocks(docId, mode);
            const expMap = new Map();
            const prefix = `${docId}:`;
            const suffix = `:${mode}`;
            for (const [pk, pv] of refPages) {
              if (pk.startsWith(prefix) && pk.endsWith(suffix)) {
                const pNum = Number(pk.slice(prefix.length, pk.length - suffix.length));
                if (Number.isInteger(pNum) && pNum >= 1) expMap.set(pNum, pv);
              }
            }
            if (!deepEqual(gotMap, expMap)) {
              return { failed: true, violation: { invariant: 'cache.getAllPageBlocks-oracle', message: `getAllPageBlocks diverged at step ${si}`, step: si } };
            }
          } else if (st.op === 'setDoc') {
            const meta = { lastPage: st.pageNo, tag: st.val };
            const res = await store.setDocMeta(docId, meta);
            if (!res.ok) {
              return { failed: true, violation: { invariant: 'cache.setDocMeta-ok', message: `setDocMeta failed at step ${si}`, step: si } };
            }
            refDocs.set(docId, meta);
          } else if (st.op === 'getDoc') {
            const got = await store.getDocMeta(docId);
            const exp = refDocs.get(docId) ?? null;
            if (!deepEqual(got, exp)) {
              return { failed: true, violation: { invariant: 'cache.getDocMeta-oracle', message: `getDocMeta diverged at step ${si}`, step: si } };
            }
          } else if (st.op === 'faultQuota') {
            const qErr = st.useQuotaCode
              ? sim.makeDomErr('DOMException', 'quota hit', { code: 22 })
              : sim.makeDomErr('QuotaExceededError', 'quota exceeded');
            const errBefore = errLog.length;
            sim.setNextTxFault(qErr, { abort: true, op: 'put' });
            const res = await store.putTranslationsBatch([[k, 'should-not-persist']]);
            if (verifyCoverage) recordCoverage('cache.fault.quota-exceeded');
            if (res.ok !== false || res.quotaExceeded !== true || errLog.length <= errBefore) {
              return { failed: true, violation: { invariant: 'cache.quota-exceeded-surfaced', message: `QuotaExceededError not surfaced at step ${si}`, step: si } };
            }
          } else if (st.op === 'faultAbort') {
            const errBefore = errLog.length;
            sim.setNextTxFault(sim.makeDomErr('AbortError', 'tx aborted'), { abort: true });
            const res = await store.setTranslation(k, 'aborted-write');
            if (verifyCoverage) recordCoverage('cache.fault.abort-error');
            if (res.ok !== false || res.quotaExceeded !== false || errLog.length <= errBefore) {
              return { failed: true, violation: { invariant: 'cache.abort-error-surfaced', message: `AbortError not surfaced cleanly at step ${si}`, step: si } };
            }
          } else if (st.op === 'faultCorrupt') {
            await store.getTranslation(k);
            sim.injectCorruptRecord('translations', k, { corrupt: true });
            const errBefore = errLog.length;
            const got = await store.getTranslation(k);
            if (verifyCoverage) recordCoverage('cache.fault.corrupt-record');
            if (got !== null || errLog.length <= errBefore) {
              return { failed: true, violation: { invariant: 'cache.corrupt-record-guarded', message: `corrupt translation record not rejected at step ${si}`, step: si } };
            }
            if (refTr.has(k)) {
              await store.setTranslation(k, refTr.get(k));
            } else {
              sim.stores.get('translations').delete(k);
            }
          }
        }
        return { failed: false, stats: store.stats() };
      } finally {
        store.close();
      }
    };

    const traceOutcome = await executeTrace(trace, true);
    if (traceOutcome.failed) {
      const shrunk = await shrinkTrace(trace, (cand) => executeTrace(cand, false), { maxAttempts: 120 });
      check(
        false,
        traceOutcome.violation.invariant,
        traceOutcome.violation.message,
        { seed, minimalTrace: shrunk.steps, shrunkFrom: trace.length, shrunkTo: shrunk.minimalLength }
      );
    }

    const healClock = createVirtualClock();
    const healSim = createSimulatedIdb(healClock, { missingStoresOnFirstOpen: true, blockDeleteDatabase: true });
    const healErrors = [];
    const healStore = createCacheStore({
      indexedDB: healSim.indexedDB,
      IDBKeyRange: healSim.IDBKeyRange,
      clock: healClock,
      onError: (ev) => healErrors.push(ev),
      deleteTimeoutMs: 120,
      openTimeoutMs: 500,
    });
    let healDone = false;
    const healP = healStore.setTranslation(keyPool[0], `healed_${seed}`).finally(() => { healDone = true; });
    for (let t = 0; t < 20 && !healDone; t++) {
      await Promise.resolve();
      await Promise.resolve();
      healClock.stepNext();
    }
    const healWriteRes = await healP;
    const healRead = await healStore.getTranslation(keyPool[0]);
    const healStats = healStore.stats();
    healStore.close();
    recordCoverage('cache.fault.missing-store-self-heal');
    check(
      healWriteRes.ok === true && healRead === `healed_${seed}` &&
      healStats.heals === 1 && healSim.openCounts.deletes === 1 &&
      healErrors.some((e) => e.op === 'open:heal'),
      'cache.missing-store-self-heal',
      `missing-store self-heal failed: write=${JSON.stringify(healWriteRes)} read=${JSON.stringify(healRead)} stats=${JSON.stringify(healStats)}`,
      { seed, healWriteRes, healRead, healStats }
    );

    const verClock = createVirtualClock();
    const verSim = createSimulatedIdb(verClock, { initialOpenFault: 'version-error' });
    const verErrors = [];
    const verStore = createCacheStore({
      indexedDB: verSim.indexedDB,
      IDBKeyRange: verSim.IDBKeyRange,
      clock: verClock,
      onError: (ev) => verErrors.push(ev),
    });
    const firstFail = await verStore.setTranslation(keyPool[0], 'v1');
    const secondOk = await verStore.setTranslation(keyPool[0], 'v2');
    const afterRecover = await verStore.getTranslation(keyPool[0]);
    verStore.close();
    recordCoverage('cache.fault.version-error-recovery');
    check(
      firstFail.ok === false && secondOk.ok === true && afterRecover === 'v2' &&
      verErrors.some((e) => e.error?.name === 'VersionError'),
      'cache.version-error-recovery',
      `VersionError recovery failed: first=${JSON.stringify(firstFail)} second=${JSON.stringify(secondOk)} read=${afterRecover}`,
      { seed, firstFail, secondOk, afterRecover }
    );

    const toClock = createVirtualClock();
    const toSim = createSimulatedIdb(toClock, { initialOpenFault: 'stall' });
    const toErrors = [];
    const toStore = createCacheStore({
      indexedDB: toSim.indexedDB,
      IDBKeyRange: toSim.IDBKeyRange,
      clock: toClock,
      onError: (ev) => toErrors.push(ev),
      openTimeoutMs: 200,
    });
    let toDone = false;
    const toP = toStore.getTranslation(keyPool[0]).finally(() => { toDone = true; });
    for (let t = 0; t < 12 && !toDone; t++) {
      await Promise.resolve();
      toClock.stepNext();
    }
    const toVal = await toP;
    const postToWrite = await toStore.setTranslation(keyPool[0], `after_timeout_${seed}`);
    toStore.close();
    recordCoverage('cache.fault.open-timeout');
    check(
      toVal === null && postToWrite.ok === true && toClock.now === 200 &&
      toErrors.some((e) => e.error?.name === 'TimeoutError'),
      'cache.open-timeout-virtual-clock',
      `IDB open timeout failed: toVal=${toVal} now=${toClock.now} postWrite=${JSON.stringify(postToWrite)}`,
      { seed, toVal, now: toClock.now, toErrors }
    );

    const scanClock = createVirtualClock();
    const scanSim = createSimulatedIdb(scanClock);
    const scanErrors = [];
    const scanStore = createCacheStore({
      indexedDB: scanSim.indexedDB,
      IDBKeyRange: scanSim.IDBKeyRange,
      clock: scanClock,
      onError: (ev) => scanErrors.push(ev),
      maxScan: 3,
    });
    for (let p = 1; p <= 5; p++) {
      await scanStore.setPageBlocks(`scanDoc_${seed}`, p, modes[0], { blocks: [], pageNo: p });
    }
    const scannedPages = await scanStore.getAllPageBlocks(`scanDoc_${seed}`, modes[0]);
    let batchCapErr = null;
    try {
      await scanStore.getTranslationsBatch(['k1', 'k2', 'k3', 'k4']);
    } catch (err) {
      batchCapErr = err;
    }
    scanStore.close();
    recordCoverage('cache.fault.max-scan-cap');
    check(
      scannedPages.size <= 3 && batchCapErr instanceof Error && batchCapErr.isInvariant === true,
      'cache.maxScan-cursor-and-batch-cap',
      `maxScan cap failed: scannedPages=${scannedPages.size} batchCapErr=${batchCapErr?.message}`,
      { seed, scannedSize: scannedPages.size, batchCapErr: batchCapErr?.message }
    );
  });
}
