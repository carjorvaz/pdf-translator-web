import { VirtualClock } from '../corpus.mjs';
import {
  shrinkTrace, createRng, check, runPart, deepEqual, recordCoverage, LATIN_WORDS, makeRandomBytes,
} from './shared.mjs';

const stateMod = await import('../../state.js').catch(() => null);

function createReferencePageCache(maxEntries = 24, { onEvict } = {}) {
  const num = Number(maxEntries);
  const cap = Math.max(1, Number.isFinite(num) ? Math.floor(num) : 24);
  const entries = [];
  const pinned = new Set();
  let hits = 0;
  let misses = 0;
  let evictions = 0;

  return {
    get(key) {
      const idx = entries.findIndex((e) => e.key === key);
      if (idx === -1) {
        misses++;
        return undefined;
      }
      const [item] = entries.splice(idx, 1);
      entries.push(item);
      hits++;
      return item.value;
    },
    set(key, value) {
      const idx = entries.findIndex((e) => e.key === key);
      if (idx !== -1) {
        entries.splice(idx, 1);
        entries.push({ key, value });
        return;
      }
      entries.push({ key, value });
      while (entries.length > cap) {
        let victimIdx = -1;
        for (let i = 0; i < entries.length; i++) {
          if (entries[i].key !== key && !pinned.has(entries[i].key)) {
            victimIdx = i;
            break;
          }
        }
        if (victimIdx === -1) {
          for (let i = 0; i < entries.length; i++) {
            if (entries[i].key !== key) {
              victimIdx = i;
              break;
            }
          }
        }
        if (victimIdx === -1) break;
        const [victim] = entries.splice(victimIdx, 1);
        pinned.delete(victim.key);
        evictions++;
        if (typeof onEvict === 'function') onEvict(victim.key, victim.value);
      }
    },
    has(key) {
      return entries.some((e) => e.key === key);
    },
    delete(key) {
      pinned.delete(key);
      const idx = entries.findIndex((e) => e.key === key);
      if (idx === -1) return false;
      entries.splice(idx, 1);
      return true;
    },
    clear() {
      entries.length = 0;
      pinned.clear();
    },
    pin(key) {
      pinned.add(key);
    },
    unpin(key) {
      pinned.delete(key);
    },
    setPinned(key) {
      pinned.clear();
      if (key !== null && key !== undefined) pinned.add(key);
    },
    size() {
      return entries.length;
    },
    keys() {
      return entries.map((e) => e.key);
    },
    stats() {
      return { size: entries.length, maxEntries: cap, hits, misses, evictions };
    },
    _pinnedInCache() {
      const out = new Set();
      for (const e of entries) if (pinned.has(e.key)) out.add(e.key);
      return out;
    },
  };
}

function pickEventNavSeq(state, rng) {
  const roll = rng.next();
  if (roll < 0.48) return state.navSeq;
  if (roll < 0.82) return Math.max(0, state.navSeq - rng.int(1, 3));
  return state.navSeq + rng.int(1, 2);
}

export async function runStateSeed(seed, rng, violations) {
  await runPart(violations, () => {
    const computeDocId = stateMod?.computeDocId;
    check(
      typeof computeDocId === 'function',
      'state.computeDocId-exported',
      'state.js does not export computeDocId(bytes)',
      { seed }
    );

    const HEX64_RE = /^[0-9a-f]{64}$/;

    const emptyId1 = computeDocId(new Uint8Array(0));
    const emptyId2 = computeDocId(new ArrayBuffer(0));
    const oneByteId = computeDocId(new Uint8Array([0]));
    check(typeof emptyId1 === 'string' && HEX64_RE.test(emptyId1), 'state.docId-hex-sha256', `invalid empty docId format: ${JSON.stringify(emptyId1)}`, { seed });
    check(emptyId1 === emptyId2, 'state.docId-empty-arraybuffer', 'empty Uint8Array and ArrayBuffer produced different docIds', { seed });
    check(emptyId1 !== oneByteId, 'state.docId-empty-distinct', 'empty bytes collided with 1-byte buffer', { seed });

    const smallLen = rng.int(32, 4096);
    const smallBytes = makeRandomBytes(rng, smallLen);
    const smallSnapshot = smallBytes.slice();
    const idSmall1 = computeDocId(smallBytes);
    const idSmall2 = computeDocId(smallSnapshot);
    const idSmallAb = computeDocId(smallSnapshot.buffer);
    check(typeof idSmall1 === 'string' && HEX64_RE.test(idSmall1), 'state.docId-hex-sha256', `invalid small docId format: ${JSON.stringify(idSmall1)}`, { seed, smallLen });
    check(idSmall1 === idSmall2, 'state.docId-deterministic', 'computeDocId not deterministic across identical byte copies', { seed, smallLen });
    check(idSmall1 === idSmallAb, 'state.docId-arraybuffer-equiv', 'ArrayBuffer and Uint8Array produced different docIds', { seed, smallLen });
    let mutated = false;
    for (let i = 0; i < smallLen; i++) if (smallBytes[i] !== smallSnapshot[i]) { mutated = true; break; }
    check(!mutated, 'state.docId-no-mutate', 'computeDocId mutated input Uint8Array', { seed });

    const padPrefix = rng.int(7, 63);
    const padded = new Uint8Array(padPrefix + smallLen + 19);
    padded.set(smallSnapshot, padPrefix);
    const subView = padded.subarray(padPrefix, padPrefix + smallLen);
    check(computeDocId(subView) === idSmall1, 'state.docId-subarray-equiv', 'Uint8Array subarray with non-zero byteOffset produced wrong docId', { seed, padPrefix, smallLen });

    const bigLen = rng.int(65536, 130000);
    const big = makeRandomBytes(rng, bigLen);
    const idOrig = computeDocId(big);
    check(typeof idOrig === 'string' && HEX64_RE.test(idOrig), 'state.docId-hex-sha256', `invalid big docId format: ${JSON.stringify(idOrig)}`, { seed, bigLen });
    check(computeDocId(big.slice()) === idOrig, 'state.docId-rename-invariant', 'identical bytes copy produced different docId', { seed, bigLen });

    const headPos = rng.int(0, 16383);
    const midPos = Math.floor(bigLen / 2) + rng.int(-4000, 4000);
    const tailPos = bigLen - 1 - rng.int(0, 16383);

    const flipAt = (pos) => {
      const copy = big.slice();
      copy[pos] ^= 0xff;
      return computeDocId(copy);
    };
    const idHead = flipAt(headPos);
    const idMid = flipAt(midPos);
    const idTail = flipAt(tailPos);

    check(idHead !== idOrig, 'state.docId-head-sensitive', `1-byte flip at head offset ${headPos} did not change docId`, { seed, bigLen, headPos });
    check(idMid !== idOrig, 'state.docId-mid-sensitive', `1-byte flip at middle offset ${midPos} did not change docId`, { seed, bigLen, midPos });
    check(idTail !== idOrig, 'state.docId-tail-sensitive', `1-byte flip at tail offset ${tailPos} did not change docId`, { seed, bigLen, tailPos });
    check(new Set([idOrig, idHead, idMid, idTail]).size === 4, 'state.docId-edits-distinct', 'head/mid/tail edits collided with each other', { seed, bigLen, headPos, midPos, tailPos });

    const longer = new Uint8Array(bigLen + 1);
    longer.set(big, 0);
    longer[bigLen] = rng.int(0, 255);
    check(computeDocId(longer) !== idOrig, 'state.docId-length-sensitive', 'appending 1 byte did not change docId', { seed, bigLen });
  });

  await runPart(violations, () => {
    const createReaderState = stateMod?.createReaderState;
    const transition = stateMod?.transition;
    const canLoadDoc = stateMod?.canLoadDoc;
    const canStartExport = stateMod?.canStartExport;
    const canStartBatch = stateMod?.canStartBatch;
    const isNavCurrent = stateMod?.isNavCurrent;

    check(
      typeof createReaderState === 'function' &&
      typeof transition === 'function' &&
      typeof canLoadDoc === 'function' &&
      typeof canStartExport === 'function' &&
      typeof canStartBatch === 'function' &&
      typeof isNavCurrent === 'function',
      'state.machine-exported',
      'state.js missing one or more required state-machine exports (createReaderState, transition, canLoadDoc, canStartExport, canStartBatch, isNavCurrent)',
      { seed }
    );

    const init1 = createReaderState();
    const init2 = createReaderState();
    const expectedInit = {
      docId: null,
      totalPages: 0,
      currentPage: 1,
      navSeq: 0,
      translating: false,
      activeTranslateNavSeq: null,
      batchRunning: false,
      exporting: false,
      prefetchingPage: null,
      pageVersion: 0,
    };
    check(deepEqual(init1, expectedInit), 'state.initial-shape', `createReaderState() mismatch: ${JSON.stringify(init1)}`, { seed, init1 });
    check(init1 !== init2, 'state.initial-fresh-object', 'createReaderState() must return a fresh object each call', { seed });

    let state = init1;
    let docCounter = 0;

    const nextDocEvent = () => ({
      type: 'LOAD_DOC',
      docId: `doc-${seed}-${++docCounter}`,
      totalPages: rng.int(2, 40),
      startPage: rng.bool(0.5) ? rng.int(-1, 45) : undefined,
    });

    const EVENTS_COUNT = 60;
    for (let step = 0; step < EVENTS_COUNT; step++) {
      let ev;
      if (step === 0) {
        ev = rng.bool(0.5) ? { type: 'START_BATCH' } : { type: 'START_EXPORT' };
      } else if (step === 1) {
        ev = nextDocEvent();
      } else if (step === 2) {
        ev = { type: 'START_TRANSLATE', navSeq: state.navSeq };
      } else if (step === 3) {
        ev = { type: 'CANCEL_ACTIVE' };
      } else if (step === 4) {
        ev = { type: 'START_TRANSLATE', navSeq: Math.max(0, state.navSeq - 1) };
      } else if (step === 5) {
        ev = { type: 'START_PREFETCH', page: Math.min(state.totalPages || 1, state.currentPage + 1), navSeq: state.navSeq };
      } else if (step === 6) {
        ev = { type: 'INVALIDATE_TRANSLATIONS' };
      } else if (step === 7) {
        ev = { type: 'START_PREFETCH', page: 1, navSeq: Math.max(0, state.navSeq - 1) };
      } else if (step === 8) {
        ev = { type: 'START_BATCH' };
      } else if (step === 9) {
        ev = rng.bool(0.5) ? { type: 'START_EXPORT' } : nextDocEvent();
      } else if (step === 10) {
        ev = rng.bool(0.5) ? { type: 'CANCEL_BATCH' } : { type: 'FINISH_BATCH' };
      } else if (step === 11) {
        ev = { type: 'START_EXPORT' };
      } else if (step === 12) {
        ev = rng.bool(0.5) ? { type: 'START_BATCH' } : nextDocEvent();
      } else if (step === 13) {
        ev = { type: 'FINISH_EXPORT' };
      } else {
        const kind = rng.pick([
          'LOAD_DOC', 'NAVIGATE', 'NAVIGATE',
          'START_TRANSLATE', 'FINISH_TRANSLATE',
          'CANCEL_ACTIVE', 'INVALIDATE_TRANSLATIONS',
          'START_BATCH', 'FINISH_BATCH', 'CANCEL_BATCH',
          'START_EXPORT', 'FINISH_EXPORT',
          'START_PREFETCH', 'FINISH_PREFETCH',
          'UNKNOWN_NOOP',
        ]);
        if (kind === 'LOAD_DOC') ev = nextDocEvent();
        else if (kind === 'NAVIGATE') ev = { type: 'NAVIGATE', page: rng.int(-2, Math.max(6, state.totalPages + 4)) };
        else if (kind === 'START_TRANSLATE') ev = { type: 'START_TRANSLATE', navSeq: pickEventNavSeq(state, rng) };
        else if (kind === 'FINISH_TRANSLATE') ev = { type: 'FINISH_TRANSLATE', navSeq: pickEventNavSeq(state, rng) };
        else if (kind === 'START_PREFETCH') ev = { type: 'START_PREFETCH', page: rng.int(1, Math.max(2, state.totalPages + 2)), navSeq: pickEventNavSeq(state, rng) };
        else if (kind === 'FINISH_PREFETCH') {
          ev = {
            type: 'FINISH_PREFETCH',
            page: rng.bool(0.6) ? (state.prefetchingPage ?? 1) : rng.int(1, Math.max(2, state.totalPages)),
            navSeq: rng.bool(0.75) ? pickEventNavSeq(state, rng) : undefined,
          };
        } else ev = { type: kind };
      }

      const before = structuredClone(state);
      const next = transition(state, ev);
      const nextReplay = transition(structuredClone(before), ev);
      const stepCtx = { seed, step, ev, before, next };

      check(deepEqual(state, before), 'state.input-immutable', `transition mutated input state on ${ev.type}`, stepCtx);
      check(deepEqual(next, nextReplay), 'state.transition-deterministic', `transition non-deterministic on ${ev.type}`, stepCtx);
      check(!(next.batchRunning && next.exporting), 'state.mutual-exclusion-batch-export', 'batchRunning and exporting both true simultaneously', stepCtx);
      check(Number.isInteger(next.navSeq) && next.navSeq >= before.navSeq, 'state.navSeq-monotonic', `navSeq regressed from ${before.navSeq} to ${next.navSeq}`, stepCtx);
      check(Number.isInteger(next.pageVersion) && next.pageVersion >= before.pageVersion, 'state.pageVersion-monotonic', `pageVersion regressed from ${before.pageVersion} to ${next.pageVersion}`, stepCtx);
      check(typeof next.translating === 'boolean' && typeof next.batchRunning === 'boolean' && typeof next.exporting === 'boolean', 'state.boolean-flags', 'non-boolean flag in state', stepCtx);

      if (next.docId !== null && next.totalPages >= 1) {
        check(
          Number.isInteger(next.currentPage) && next.currentPage >= 1 && next.currentPage <= next.totalPages,
          'state.currentPage-in-bounds',
          `currentPage=${next.currentPage} out of [1, ${next.totalPages}]`,
          stepCtx
        );
      }
      if (next.translating) {
        check(next.activeTranslateNavSeq === next.navSeq, 'state.activeTranslateNavSeq-consistent', `translating=true but activeTranslateNavSeq=${next.activeTranslateNavSeq} != navSeq=${next.navSeq}`, stepCtx);
      } else {
        check(next.activeTranslateNavSeq === null, 'state.inactiveTranslateNavSeq-null', `translating=false but activeTranslateNavSeq=${next.activeTranslateNavSeq}`, stepCtx);
      }

      check(canLoadDoc(next) === (!next.batchRunning && !next.exporting), 'state.guard-canLoadDoc', `canLoadDoc disagree: got ${canLoadDoc(next)}`, stepCtx);
      check(canStartBatch(next) === (Boolean(next.docId) && !next.batchRunning && !next.exporting), 'state.guard-canStartBatch', `canStartBatch disagree: got ${canStartBatch(next)}`, stepCtx);
      check(canStartExport(next) === (Boolean(next.docId) && !next.batchRunning && !next.exporting), 'state.guard-canStartExport', `canStartExport disagree: got ${canStartExport(next)}`, stepCtx);
      check(isNavCurrent(next, next.navSeq) === true && isNavCurrent(next, next.navSeq - 1) === false, 'state.guard-isNavCurrent', 'isNavCurrent failed exact navSeq check', stepCtx);

      if (ev.type === 'LOAD_DOC') {
        if (!canLoadDoc(before)) {
          check(
            next.docId === before.docId && next.totalPages === before.totalPages && next.currentPage === before.currentPage,
            'state.load-blocked-while-busy',
            'LOAD_DOC mutated doc while batchRunning or exporting',
            stepCtx
          );
        } else {
          const expStart = Math.max(1, Math.min(ev.totalPages, Number.isInteger(ev.startPage) ? ev.startPage : 1));
          check(
            next.docId === ev.docId &&
            next.totalPages === ev.totalPages &&
            next.currentPage === expStart &&
            next.navSeq > before.navSeq &&
            !next.translating &&
            next.activeTranslateNavSeq === null &&
            next.prefetchingPage === null,
            'state.load-doc-applied',
            'LOAD_DOC did not initialize doc, clamp startPage, bump navSeq, and clear active work',
            stepCtx
          );
        }
      } else if (ev.type === 'NAVIGATE') {
        if (!before.docId) {
          check(next.docId === null && next.currentPage === before.currentPage, 'state.navigate-ignored-without-doc', 'NAVIGATE mutated state without loaded doc', stepCtx);
        } else {
          const clamped = Math.max(1, Math.min(before.totalPages, ev.page));
          check(next.currentPage === clamped, 'state.navigate-clamps-page', `expected clamped page ${clamped}, got ${next.currentPage}`, stepCtx);
          if (clamped !== before.currentPage) {
            check(
              next.navSeq > before.navSeq && !next.translating && next.activeTranslateNavSeq === null && next.prefetchingPage === null,
              'state.navigate-bumps-navSeq-clears-active',
              'NAVIGATE to new page did not bump navSeq & clear active translate/prefetch',
              stepCtx
            );
          }
        }
      } else if (ev.type === 'CANCEL_ACTIVE') {
        check(
          next.navSeq > before.navSeq && !next.translating && next.activeTranslateNavSeq === null && next.prefetchingPage === null,
          'state.cancel-active-bumps-and-clears',
          'CANCEL_ACTIVE must bump navSeq and clear translating/activeTranslateNavSeq/prefetchingPage',
          stepCtx
        );
      } else if (ev.type === 'INVALIDATE_TRANSLATIONS') {
        check(
          next.navSeq > before.navSeq &&
          next.pageVersion > before.pageVersion &&
          !next.translating &&
          next.activeTranslateNavSeq === null &&
          next.prefetchingPage === null,
          'state.invalidate-bumps-and-clears',
          'INVALIDATE_TRANSLATIONS must bump navSeq & pageVersion and clear translating/prefetchingPage',
          stepCtx
        );
      } else if (ev.type === 'START_TRANSLATE') {
        if (!before.docId || ev.navSeq !== before.navSeq) {
          check(
            next.translating === before.translating && next.activeTranslateNavSeq === before.activeTranslateNavSeq && next.prefetchingPage === before.prefetchingPage,
            'state.stale-start-translate-ignored',
            'stale or doc-less START_TRANSLATE mutated translating/prefetchingPage',
            stepCtx
          );
        } else if (!before.batchRunning && !before.exporting) {
          check(next.translating === true && next.activeTranslateNavSeq === before.navSeq, 'state.start-translate-applied', 'valid START_TRANSLATE did not activate translating', stepCtx);
        }
      } else if (ev.type === 'FINISH_TRANSLATE') {
        if (ev.navSeq !== before.navSeq) {
          check(
            next.translating === before.translating && next.activeTranslateNavSeq === before.activeTranslateNavSeq,
            'state.stale-finish-translate-ignored',
            'stale FINISH_TRANSLATE mutated translating/activeTranslateNavSeq',
            stepCtx
          );
        } else {
          check(!next.translating && next.activeTranslateNavSeq === null, 'state.finish-translate-applied', 'current FINISH_TRANSLATE did not clear translating', stepCtx);
        }
      } else if (ev.type === 'START_BATCH') {
        if (!canStartBatch(before)) {
          check(next.batchRunning === before.batchRunning && next.exporting === before.exporting, 'state.start-batch-blocked', 'START_BATCH bypassed guard', stepCtx);
        } else {
          check(next.batchRunning === true && next.exporting === false, 'state.start-batch-applied', 'valid START_BATCH did not set batchRunning=true', stepCtx);
        }
      } else if (ev.type === 'FINISH_BATCH') {
        check(next.batchRunning === false, 'state.finish-batch-clears', 'FINISH_BATCH did not clear batchRunning', stepCtx);
      } else if (ev.type === 'CANCEL_BATCH') {
        check(next.batchRunning === false, 'state.cancel-batch-clears', 'CANCEL_BATCH did not clear batchRunning', stepCtx);
      } else if (ev.type === 'START_EXPORT') {
        if (!canStartExport(before)) {
          check(next.exporting === before.exporting && next.batchRunning === before.batchRunning, 'state.start-export-blocked', 'START_EXPORT bypassed guard', stepCtx);
        } else {
          check(next.exporting === true && next.batchRunning === false, 'state.start-export-applied', 'valid START_EXPORT did not set exporting=true', stepCtx);
        }
      } else if (ev.type === 'FINISH_EXPORT') {
        check(next.exporting === false, 'state.finish-export-clears', 'FINISH_EXPORT did not clear exporting', stepCtx);
      } else if (ev.type === 'START_PREFETCH') {
        if (!before.docId || ev.navSeq !== before.navSeq) {
          check(next.prefetchingPage === before.prefetchingPage, 'state.stale-start-prefetch-ignored', 'stale or doc-less START_PREFETCH mutated prefetchingPage', stepCtx);
        } else if (!before.batchRunning && !before.exporting && ev.page >= 1 && ev.page <= before.totalPages) {
          check(next.prefetchingPage === ev.page, 'state.start-prefetch-applied', `valid START_PREFETCH did not set prefetchingPage=${ev.page}`, stepCtx);
        }
      } else if (ev.type === 'FINISH_PREFETCH') {
        if (ev.navSeq !== undefined && ev.navSeq !== before.navSeq) {
          check(next.prefetchingPage === before.prefetchingPage, 'state.stale-finish-prefetch-ignored', 'stale FINISH_PREFETCH mutated prefetchingPage', stepCtx);
        } else if ((ev.navSeq === undefined || ev.navSeq === before.navSeq) && (ev.page === undefined || ev.page === before.prefetchingPage)) {
          check(next.prefetchingPage === null, 'state.finish-prefetch-clears', 'matching FINISH_PREFETCH did not clear prefetchingPage', stepCtx);
        }
      }

      state = next;
    }
  });

  await runPart(violations, () => {
    const createPageCache = stateMod?.createPageCache;
    check(
      typeof createPageCache === 'function',
      'state.createPageCache-exported',
      'state.js does not export createPageCache(maxEntries = 24, { onEvict } = {})',
      { seed }
    );

    const defCache = createPageCache();
    const requiredMethods = ['get', 'set', 'has', 'delete', 'clear', 'pin', 'unpin', 'setPinned', 'size', 'keys', 'stats'];
    for (const m of requiredMethods) {
      check(
        typeof defCache?.[m] === 'function',
        'state.pageCache-api-shape',
        `createPageCache() missing method "${m}"`,
        { seed, method: m }
      );
    }
    check(
      deepEqual(defCache.stats(), { size: 0, maxEntries: 24, hits: 0, misses: 0, evictions: 0 }),
      'state.pageCache-default-stats',
      `unexpected default stats: ${JSON.stringify(defCache.stats())}`,
      { seed, stats: defCache.stats() }
    );
    check(defCache.size() === 0 && Array.from(defCache.keys()).length === 0, 'state.pageCache-initial-empty', 'fresh cache must be empty', { seed });
    check(defCache.has(999) === false && defCache.get(999) === undefined, 'state.pageCache-empty-ops-safe', 'empty cache get/has failed', { seed });
    defCache.pin(999);
    defCache.unpin(999);
    defCache.setPinned(999);
    defCache.setPinned(null);
    defCache.setPinned(undefined);
    defCache.delete(999);
    defCache.clear();
    check(defCache.size() === 0, 'state.pageCache-empty-ops-safe', 'empty cache ops left non-zero size', { seed });

    for (const badMax of [0, -1, -25]) {
      const clamped = createPageCache(badMax);
      check(clamped.stats().maxEntries === 1, 'state.pageCache-clamp-min', `maxEntries=${badMax} should clamp to 1, got ${clamped.stats().maxEntries}`, { seed, badMax, got: clamped.stats().maxEntries });
      clamped.set(1, { p: 1 });
      clamped.set(2, { p: 2 });
      check(clamped.size() === 1 && clamped.has(2) && !clamped.has(1), 'state.pageCache-clamp-min', `clamped(1) cache failed cap enforcement`, { seed, badMax, size: clamped.size() });
    }
    const fracCache = createPageCache(3.8, {});
    check(fracCache.stats().maxEntries === 3, 'state.pageCache-clamp-int', `maxEntries=3.8 should clamp to 3, got ${fracCache.stats().maxEntries}`, { seed, got: fracCache.stats().maxEntries });

    {
      const cap = rng.int(2, 8);
      const ev = [];
      const c = createPageCache(cap, { onEvict: (k, v) => ev.push([k, v]) });
      for (let k = 1; k <= cap; k++) c.set(k, { p: k, tag: 'init' });
      const hitVal = c.get(1);
      check(deepEqual(hitVal, { p: 1, tag: 'init' }), 'state.pageCache-get-promotes-mru', 'get(1) returned wrong value', { seed, cap, hitVal });
      c.set(cap + 1, { p: cap + 1, tag: 'new' });
      check(
        c.size() === cap && c.has(1) && !c.has(2) && c.has(cap + 1) && deepEqual(ev, [[2, { p: 2, tag: 'init' }]]),
        'state.pageCache-get-promotes-mru',
        `get(1) did not protect key 1 / evict key 2 (evicted=${JSON.stringify(ev)})`,
        { seed, cap, ev }
      );
    }

    {
      const cap = rng.int(2, 8);
      const ev = [];
      const c = createPageCache(cap, { onEvict: (k, v) => ev.push([k, v]) });
      for (let k = 1; k <= cap; k++) c.set(k, { p: k, v: 1 });
      c.set(1, { p: 1, v: 2 });
      check(ev.length === 0 && c.stats().evictions === 0, 'state.pageCache-set-updates-mru', 'updating existing key must not evict', { seed, cap, ev });
      c.set(cap + 1, { p: cap + 1, v: 1 });
      check(
        c.size() === cap && c.has(1) && !c.has(2) && deepEqual(c.get(1), { p: 1, v: 2 }) && deepEqual(ev, [[2, { p: 2, v: 1 }]]),
        'state.pageCache-set-updates-mru',
        'updating existing key did not promote it to MRU',
        { seed, cap, ev }
      );
    }

    {
      const cap = rng.int(3, 10);
      const ev = [];
      const c = createPageCache(cap, { onEvict: (k, v) => ev.push([k, v]) });
      for (let k = 1; k <= cap; k++) c.set(k, { p: k });
      c.pin(1);
      c.set(1, { p: 1, rev: 2 });
      for (let k = 100; k < 100 + cap * 2; k++) c.set(k, { p: k });
      check(
        c.size() === cap && c.has(1) && deepEqual(c.get(1), { p: 1, rev: 2 }) && !ev.some(([k]) => k === 1),
        'state.pageCache-pinned-survives-churn',
        'pinned key 1 was evicted while unpinned entries existed',
        { seed, cap, evCount: ev.length }
      );
      c.unpin(1);
      for (let k = 300; k < 300 + cap; k++) c.set(k, { p: k });
      check(
        !c.has(1) && ev.some(([k]) => k === 1),
        'state.pageCache-unpin-allows-eviction',
        'unpinned key 1 was not evicted after churning capacity',
        { seed, cap }
      );
    }

    {
      const cap = rng.int(3, 8);
      const ev = [];
      const c = createPageCache(cap, { onEvict: (k, v) => ev.push([k, v]) });
      const preKey = 77;
      c.setPinned(preKey);
      c.set(preKey, { p: preKey, pre: true });
      for (let k = 1; k <= cap * 2; k++) c.set(k, { p: k });
      check(
        c.size() === cap && c.has(preKey) && !ev.some(([k]) => k === preKey),
        'state.pageCache-setPinned-pre-insertion',
        'pre-inserted setPinned key was evicted under churn',
        { seed, cap, preKey }
      );
      const keepKey = cap * 2;
      c.pin(cap * 2 - 1);
      c.setPinned(keepKey);
      for (let k = 200; k < 200 + cap * 2; k++) c.set(k, { p: k });
      check(
        c.size() === cap && c.has(keepKey) && !c.has(preKey) && !c.has(cap * 2 - 1),
        'state.pageCache-setPinned-replaces-prior-pins',
        'setPinned did not atomically replace previous pinned keys',
        { seed, cap, keepKey, preKey }
      );
      c.setPinned(rng.bool(0.5) ? null : undefined);
      for (let k = 400; k < 400 + cap; k++) c.set(k, { p: k });
      check(
        !c.has(keepKey) && ev.some(([k]) => k === keepKey),
        'state.pageCache-setPinned-null-clears',
        'setPinned(null/undefined) did not clear pinned key for eviction',
        { seed, cap, keepKey }
      );
    }

    {
      const cap = rng.int(1, 5);
      const ev = [];
      const c = createPageCache(cap, { onEvict: (k, v) => ev.push([k, v]) });
      for (let k = 1; k <= cap; k++) {
        c.set(k, { p: k, pinned: true });
        c.pin(k);
      }
      c.set(999, { p: 999, fresh: true });
      check(
        c.size() === cap &&
        c.has(999) &&
        !c.has(1) &&
        deepEqual(ev, [[1, { p: 1, pinned: true }]]) &&
        c.stats().evictions === 1,
        'state.pageCache-all-pinned-fallback',
        `all-pinned fallback failed for cap=${cap}: size=${c.size()}, has999=${c.has(999)}, has1=${c.has(1)}, ev=${JSON.stringify(ev)}`,
        { seed, cap, ev, stats: c.stats() }
      );
    }

    {
      const ev = [];
      const c = createPageCache(5, { onEvict: (k, v) => ev.push([k, v]) });
      c.set(1, { p: 1 });
      c.set(2, { p: 2 });
      c.set(3, { p: 3 });
      c.delete(1);
      check(c.size() === 2 && !c.has(1) && ev.length === 0 && c.stats().evictions === 0, 'state.pageCache-delete-clear-no-evict', 'delete() must not fire onEvict or increment evictions', { seed, ev, stats: c.stats() });
      c.clear();
      check(c.size() === 0 && Array.from(c.keys()).length === 0 && ev.length === 0 && c.stats().evictions === 0, 'state.pageCache-delete-clear-no-evict', 'clear() must not fire onEvict or increment evictions', { seed, ev, stats: c.stats() });
    }

    const TOTAL_BOOK_PAGES = 500;
    const WORKLOAD_STEPS = 200;
    const cap = rng.int(1, 32);
    const actualEvicts = [];
    const oracleEvicts = [];
    const cache = createPageCache(cap, { onEvict: (k, v) => actualEvicts.push([k, v]) });
    const oracle = createReferencePageCache(cap, { onEvict: (k, v) => oracleEvicts.push([k, v]) });

    let cursor = rng.int(1, TOTAL_BOOK_PAGES);
    const hotSpan = Math.min(TOTAL_BOOK_PAGES, Math.max(4, cap * 2));
    const pickPage = () => {
      if (rng.bool(0.22)) cursor = ((cursor + rng.int(1, 17) - 1) % TOTAL_BOOK_PAGES) + 1;
      if (rng.bool(0.62)) {
        return ((cursor + rng.int(0, hotSpan - 1) - 1) % TOTAL_BOOK_PAGES) + 1;
      }
      return rng.int(1, TOTAL_BOOK_PAGES);
    };

    const trace = [];
    for (let step = 0; step < WORKLOAD_STEPS; step++) {
      const existing = oracle.keys();
      const pinnedSet = oracle._pinnedInCache();
      const pinnedList = Array.from(pinnedSet);
      const unpinnedExisting = existing.filter((k) => !pinnedSet.has(k));

      const roll = rng.next();
      let op;
      if (roll < 0.42 || existing.length === 0) {
        const key = existing.length > 0 && rng.bool(0.28) ? rng.pick(existing) : pickPage();
        op = { type: 'set', key, value: { page: key, step, seed } };
      } else if (roll < 0.66) {
        const key = rng.bool(0.65) ? rng.pick(existing) : pickPage();
        op = { type: 'get', key };
      } else if (roll < 0.74) {
        const key = rng.bool(0.55) ? rng.pick(existing) : pickPage();
        op = { type: 'has', key };
      } else if (roll < 0.80) {
        const key = unpinnedExisting.length > 0 && rng.bool(0.8)
          ? rng.pick(unpinnedExisting)
          : rng.pick(existing);
        op = { type: 'pin', key };
      } else if (roll < 0.86) {
        const key = pinnedList.length > 0 && rng.bool(0.75) ? rng.pick(pinnedList) : pickPage();
        op = { type: 'unpin', key };
      } else if (roll < 0.92) {
        const spMode = rng.int(0, 3);
        const key = spMode === 0 ? rng.pick(existing) : (spMode === 1 ? pickPage() : (spMode === 2 ? null : undefined));
        op = { type: 'setPinned', key };
      } else if (roll < 0.97) {
        const key = rng.bool(0.7) ? rng.pick(existing) : pickPage();
        op = { type: 'delete', key };
      } else {
        op = { type: 'clear' };
      }
      trace.push(op);

      const wasPresent = op.type === 'set' ? oracle.has(op.key) : false;
      const hadUnpinnedOther = op.type === 'set' && !wasPresent && existing.some((k) => k !== op.key && !pinnedSet.has(k));
      const evBefore = actualEvicts.length;
      const orEvBefore = oracleEvicts.length;

      let gotActual, gotOracle;
      let hasActual, hasOracle;
      if (op.type === 'set') {
        cache.set(op.key, op.value);
        oracle.set(op.key, op.value);
      } else if (op.type === 'get') {
        gotActual = cache.get(op.key);
        gotOracle = oracle.get(op.key);
      } else if (op.type === 'has') {
        hasActual = cache.has(op.key);
        hasOracle = oracle.has(op.key);
      } else if (op.type === 'pin') {
        cache.pin(op.key);
        oracle.pin(op.key);
      } else if (op.type === 'unpin') {
        cache.unpin(op.key);
        oracle.unpin(op.key);
      } else if (op.type === 'setPinned') {
        cache.setPinned(op.key);
        oracle.setPinned(op.key);
      } else if (op.type === 'delete') {
        cache.delete(op.key);
        oracle.delete(op.key);
      } else if (op.type === 'clear') {
        cache.clear();
        oracle.clear();
      }

      const stepCtx = { seed, cap, step, op };
      const sz = cache.size();
      const orSz = oracle.size();
      check(sz <= cap, 'state.pageCache-cap-enforced', `size()=${sz} exceeded maxEntries=${cap} at step ${step}`, { ...stepCtx, sz });
      check(sz === orSz, 'state.pageCache-size-matches-oracle', `size()=${sz} != oracle=${orSz} at step ${step}`, { ...stepCtx, sz, orSz });

      if (op.type === 'get') {
        check(deepEqual(gotActual, gotOracle), 'state.pageCache-get-matches-oracle', `get(${op.key}) mismatch at step ${step}`, { ...stepCtx, gotActual, gotOracle });
      }
      if (op.type === 'has') {
        check(hasActual === hasOracle, 'state.pageCache-has-matches-oracle', `has(${op.key})=${hasActual} != oracle=${hasOracle}`, { ...stepCtx, hasActual, hasOracle });
      }

      const stepEvActual = actualEvicts.slice(evBefore);
      const stepEvOracle = oracleEvicts.slice(orEvBefore);
      check(
        deepEqual(stepEvActual, stepEvOracle),
        'state.pageCache-evict-matches-oracle',
        `onEvict mismatch at step ${step}: got ${JSON.stringify(stepEvActual)}, expected ${JSON.stringify(stepEvOracle)}`,
        { ...stepCtx, stepEvActual, stepEvOracle }
      );

      if (op.type === 'set') {
        check(cache.has(op.key) === true, 'state.pageCache-current-key-retained', `newly set key ${op.key} missing right after set`, stepCtx);
        if (hadUnpinnedOther) {
          for (const pk of pinnedSet) {
            check(
              cache.has(pk) === true,
              'state.pageCache-pinned-protected',
              `pinned key ${pk} was evicted at step ${step} while unpinned keys existed`,
              { ...stepCtx, pk }
            );
          }
        }
      }

      const stActual = cache.stats();
      const stOracle = oracle.stats();
      check(
        deepEqual(stActual, stOracle),
        'state.pageCache-stats-matches-oracle',
        `stats() mismatch at step ${step}: got ${JSON.stringify(stActual)}, expected ${JSON.stringify(stOracle)}`,
        { ...stepCtx, stActual, stOracle }
      );
      check(
        actualEvicts.length === stActual.evictions,
        'state.pageCache-evict-count-matches-stats',
        `onEvict call count (${actualEvicts.length}) != stats().evictions (${stActual.evictions})`,
        { ...stepCtx, evCount: actualEvicts.length, statsEvictions: stActual.evictions }
      );

      const actualKeys = Array.from(cache.keys());
      const oracleKeys = oracle.keys();
      const actualKeySet = new Set(actualKeys);
      let keysMatch = actualKeys.length === oracleKeys.length && actualKeySet.size === oracleKeys.length;
      if (keysMatch) {
        for (const k of oracleKeys) {
          if (!actualKeySet.has(k)) { keysMatch = false; break; }
        }
      }
      check(
        keysMatch,
        'state.pageCache-keys-match-oracle',
        `keys() set mismatch at step ${step}: got ${JSON.stringify(actualKeys)}, expected ${JSON.stringify(oracleKeys)}`,
        { ...stepCtx, actualKeys, oracleKeys }
      );
    }

    const endStatsSnap = cache.stats();
    const endKeysSorted = Array.from(cache.keys()).sort((a, b) => a - b);

    for (const k of oracle.keys()) {
      check(
        deepEqual(cache.get(k), oracle.get(k)),
        'state.pageCache-final-values-exact',
        `final value mismatch for surviving key ${k}`,
        { seed, cap, k }
      );
    }
    check(deepEqual(cache.stats(), oracle.stats()), 'state.pageCache-final-stats-exact', 'final stats mismatch after full readout', { seed, cap });

    const replayEvicts = [];
    const replayCache = createPageCache(cap, { onEvict: (k, v) => replayEvicts.push([k, v]) });
    for (const op of trace) {
      if (op.type === 'set') replayCache.set(op.key, op.value);
      else if (op.type === 'get') replayCache.get(op.key);
      else if (op.type === 'has') replayCache.has(op.key);
      else if (op.type === 'pin') replayCache.pin(op.key);
      else if (op.type === 'unpin') replayCache.unpin(op.key);
      else if (op.type === 'setPinned') replayCache.setPinned(op.key);
      else if (op.type === 'delete') replayCache.delete(op.key);
      else if (op.type === 'clear') replayCache.clear();
    }
    check(
      deepEqual(replayEvicts, actualEvicts) &&
      deepEqual(replayCache.stats(), endStatsSnap) &&
      deepEqual(Array.from(replayCache.keys()).sort((a, b) => a - b), endKeysSorted),
      'state.pageCache-deterministic-replay',
      'replaying identical 200-step workload produced different cache state or evictions',
      { seed, cap, origStats: endStatsSnap, replayStats: replayCache.stats() }
    );

    {
      const rRe = createRng('state:tiger-reentrant-evict', seed);
      const reCap = rRe.int(2, 6);
      let reCalls = 0;
      let nextSyntheticKey = 10000;
      let hitBreaker = false;
      let reCache;
      reCache = createPageCache(reCap, {
        onEvict: () => {
          reCalls++;
          if (reCalls >= 2000) {
            hitBreaker = true;
            return;
          }
          const nk = nextSyntheticKey++;
          reCache.set(nk, { page: nk, seed });
        },
      });
      for (let k = 1; k <= reCap; k++) reCache.set(k, { page: k, seed });
      let threw = null;
      try {
        const triggerCount = rRe.int(1, 4);
        for (let t = 0; t < triggerCount; t++) {
          reCache.set(500 + t, { page: 500 + t, seed });
        }
      } catch (err) {
        threw = err;
      }
      check(
        threw === null && !hitBreaker && reCalls > 0 && reCalls < 1000,
        'state.tiger-pageCache-reentrant-evict-bounded',
        `re-entrant onEvict did not terminate boundedly (reCalls=${reCalls}, hitBreaker=${hitBreaker}, err=${threw?.message || null})`,
        { seed, reCap, reCalls, hitBreaker, err: threw?.message || null }
      );
      check(
        Number.isInteger(reCache.size()) && reCache.size() >= 1 && reCache.size() <= reCap,
        'state.tiger-pageCache-reentrant-valid-state',
        `cache left in invalid state after re-entrant eviction: size=${reCache.size()}, cap=${reCap}`,
        { seed, reCap, size: reCache.size() }
      );
      reCache.clear();
      check(reCache.size() === 0, 'state.tiger-pageCache-reentrant-recoverable', 'cache failed to clear after re-entrant eviction', { seed });
    }
  });

  await runPart(violations, () => {
    const createBlockOverrides = stateMod?.createBlockOverrides;
    const overrideKey = stateMod?.overrideKey;
    const applyBlockOverride = stateMod?.applyBlockOverride;
    const applyOverridesToBlocks = stateMod?.applyOverridesToBlocks;
    const countOverrides = stateMod?.countOverrides;

    check(
      typeof createBlockOverrides === 'function' &&
      typeof overrideKey === 'function' &&
      typeof applyBlockOverride === 'function' &&
      typeof applyOverridesToBlocks === 'function' &&
      typeof countOverrides === 'function',
      'state.block-overrides-exported',
      'state.js missing one or more Phase 7 block override exports (createBlockOverrides, overrideKey, applyBlockOverride, applyOverridesToBlocks, countOverrides)',
      { seed }
    );

    const r = createRng('state:p7-overrides', seed);

    const initA = createBlockOverrides();
    const initB = createBlockOverrides();
    check(deepEqual(initA, { edited: {}, hidden: {} }), 'state.overrides-initial-shape', `unexpected createBlockOverrides() shape: ${JSON.stringify(initA)}`, { seed, initA });
    check(
      initA !== initB && initA.edited !== initB.edited && initA.hidden !== initB.hidden,
      'state.overrides-initial-fresh',
      'createBlockOverrides() must return fresh object & inner maps each call',
      { seed }
    );
    check(
      deepEqual(JSON.parse(JSON.stringify(initA)), initA),
      'state.overrides-initial-json',
      'createBlockOverrides() is not cleanly JSON-serializable',
      { seed }
    );

    const pagePool = [1, 2, 10, 11, 12, r.int(13, 30)];
    const blockIds = Array.from({ length: r.int(5, 8) }, (_, i) => i);
    for (const p of pagePool) {
      for (const bId of [0, 1, blockIds.at(-1)]) {
        const k = overrideKey(p, bId);
        check(k === `${p}:${bId}`, 'state.overrides-key-format', `overrideKey(${p}, ${bId}) returned ${JSON.stringify(k)}, expected "${p}:${bId}"`, { seed, p, bId, k });
      }
    }

    check(
      deepEqual(countOverrides(initA), { editedCount: 0, hiddenCount: 0 }) &&
      deepEqual(countOverrides(initA, null), { editedCount: 0, hiddenCount: 0 }) &&
      deepEqual(countOverrides(initA, 1), { editedCount: 0, hiddenCount: 0 }),
      'state.overrides-empty-counts',
      'countOverrides on empty overrides did not return { editedCount: 0, hiddenCount: 0 }',
      { seed }
    );
    const emptyApplied = applyOverridesToBlocks([], 1, initA);
    check(Array.isArray(emptyApplied) && emptyApplied.length === 0, 'state.overrides-apply-empty', 'applyOverridesToBlocks([], 1, init) must return []', { seed });

    const oracleEdited = new Map();
    const oracleHidden = new Map();
    const oracleCount = (pageNum = null) => {
      if (pageNum == null) {
        return { editedCount: oracleEdited.size, hiddenCount: oracleHidden.size };
      }
      const prefix = `${pageNum}:`;
      let editedCount = 0;
      let hiddenCount = 0;
      for (const k of oracleEdited.keys()) if (k.startsWith(prefix)) editedCount++;
      for (const k of oracleHidden.keys()) if (k.startsWith(prefix)) hiddenCount++;
      return { editedCount, hiddenCount };
    };

    const verifyApplyForPage = (curOverrides, pageNum, step) => {
      const baseBlocks = blockIds.map((id, idx) => {
        const blk = {
          id,
          kind: idx % 2 === 0 ? 'label' : 'prose',
          text: `Source p${pageNum} b${id} seed ${seed}`,
          box: { x: 24, y: 24 + idx * 36, w: 220, h: 26 },
          size: idx % 2 === 0 ? 12 : 10.5,
        };
        if (idx < blockIds.length - 1) blk.tr = `AutoTR p${pageNum} b${id}`;
        return blk;
      });
      const baseSnap = structuredClone(baseBlocks);
      const out = applyOverridesToBlocks(baseBlocks, pageNum, curOverrides);
      const ctx = { seed, step, pageNum };

      check(deepEqual(baseBlocks, baseSnap), 'state.overrides-apply-no-mutate', `applyOverridesToBlocks mutated input blocks on page ${pageNum}`, ctx);
      check(Array.isArray(out) && out !== baseBlocks && out.length === baseBlocks.length, 'state.overrides-apply-new-array', `applyOverridesToBlocks returned wrong array shape on page ${pageNum}`, ctx);

      for (let i = 0; i < baseBlocks.length; i++) {
        const srcBlk = baseBlocks[i];
        const dstBlk = out[i];
        const key = `${pageNum}:${srcBlk.id}`;
        check(dstBlk && typeof dstBlk === 'object' && dstBlk !== srcBlk, 'state.overrides-apply-shallow-clone', `block ${srcBlk.id} on page ${pageNum} was not shallow-cloned`, { ...ctx, id: srcBlk.id });
        check(
          dstBlk.id === srcBlk.id && dstBlk.kind === srcBlk.kind && dstBlk.text === srcBlk.text && dstBlk.size === srcBlk.size,
          'state.overrides-apply-preserves-fields',
          `block ${srcBlk.id} base metadata mutated by applyOverridesToBlocks`,
          { ...ctx, id: srcBlk.id }
        );

        const hasEdit = oracleEdited.has(key);
        const hasHidden = oracleHidden.has(key);
        if (hasEdit) {
          check(
            dstBlk.tr === oracleEdited.get(key) && dstBlk.userEdited === true,
            'state.overrides-apply-edited',
            `edited block ${key} expected tr=${JSON.stringify(oracleEdited.get(key))} & userEdited=true, got tr=${JSON.stringify(dstBlk.tr)} userEdited=${JSON.stringify(dstBlk.userEdited)}`,
            { ...ctx, key }
          );
        } else {
          check(
            dstBlk.tr === srcBlk.tr && !Object.prototype.hasOwnProperty.call(dstBlk, 'userEdited'),
            'state.overrides-apply-unedited-omits-flag',
            `unedited block ${key} unexpectedly modified tr or set userEdited property`,
            { ...ctx, key, gotTr: dstBlk.tr, hasFlag: Object.prototype.hasOwnProperty.call(dstBlk, 'userEdited') }
          );
        }

        if (hasHidden) {
          check(
            dstBlk.hidden === true,
            'state.overrides-apply-hidden',
            `hidden block ${key} did not receive hidden=true`,
            { ...ctx, key, gotHidden: dstBlk.hidden }
          );
        } else {
          check(
            !Object.prototype.hasOwnProperty.call(dstBlk, 'hidden'),
            'state.overrides-apply-visible-omits-flag',
            `visible block ${key} unexpectedly kept own "hidden" property (${JSON.stringify(dstBlk.hidden)})`,
            { ...ctx, key, gotHidden: dstBlk.hidden }
          );
        }
      }
    };

    const EDIT_TEXTS = [
      'Custom user edited translation',
      'Position basse révisée — étape 2',
      '日本語ユーザー編集テキスト',
      'Edited with punctuation: 100% ok!',
      'Line one\nLine two trimmed',
    ];
    const WS_CLEARS = ['', ' ', '   ', '\t\n  '];

    let overrides = initA;
    const trace = [];
    const historySnapshots = [];
    const STEPS = 100;

    for (let step = 0; step < STEPS; step++) {
      let pageNum;
      let blockId;
      let patch;

      if (step === 0) {
        pageNum = 1; blockId = 0; patch = { text: `  ${r.pick(EDIT_TEXTS)}  ` };
      } else if (step === 1) {
        pageNum = 10; blockId = 0; patch = { text: 'Page ten must not bleed into page one', hidden: true };
      } else if (step === 2) {
        pageNum = 11; blockId = 1; patch = { hidden: true };
      } else if (step === 3) {
        pageNum = 1; blockId = 0; patch = { text: '   \t  ' };
      } else if (step === 4) {
        pageNum = 1; blockId = 1; patch = { text: 'Edited before null clear', hidden: true };
      } else if (step === 5) {
        pageNum = 1; blockId = 1; patch = { text: null };
      } else if (step === 6) {
        pageNum = 1; blockId = 1; patch = { hidden: false };
      } else if (step === 7) {
        pageNum = 10; blockId = 0; patch = { hidden: false };
      } else {
        pageNum = r.pick(pagePool);
        blockId = r.pick(blockIds);
        const mode = r.int(0, 9);
        if (mode <= 2) {
          const padL = r.pick(['', ' ', '  \t']);
          const padR = r.pick(['', ' ', '\n  ']);
          patch = { text: `${padL}${r.pick(EDIT_TEXTS)} [${seed}:${step}]${padR}` };
        } else if (mode === 3) {
          patch = { text: r.pick(WS_CLEARS) };
        } else if (mode === 4) {
          patch = { text: null };
        } else if (mode === 5) {
          patch = { hidden: true };
        } else if (mode === 6) {
          patch = { hidden: false };
        } else if (mode === 7) {
          patch = { text: `  Both ${seed}-${step}  `, hidden: r.bool(0.6) };
        } else if (mode === 8) {
          patch = { text: r.bool(0.5) ? null : r.pick(WS_CLEARS), hidden: r.bool(0.5) };
        } else {
          patch = {};
        }
      }

      trace.push({ pageNum, blockId, patch });
      const key = `${pageNum}:${blockId}`;

      if (patch.text === null) {
        oracleEdited.delete(key);
      } else if (typeof patch.text === 'string') {
        const trimmed = patch.text.trim();
        if (trimmed.length > 0) oracleEdited.set(key, trimmed);
        else oracleEdited.delete(key);
      }
      if (patch.hidden === true) oracleHidden.set(key, true);
      else if (patch.hidden === false) oracleHidden.delete(key);

      const beforeSnap = { edited: { ...overrides.edited }, hidden: { ...overrides.hidden } };
      if (step % 10 === 0) historySnapshots.push({ step, ref: overrides, snap: beforeSnap });

      const next = applyBlockOverride(overrides, pageNum, blockId, patch);
      const stepCtx = { seed, step, pageNum, blockId, patch };

      check(deepEqual(overrides, beforeSnap), 'state.overrides-input-immutable', `applyBlockOverride mutated input overrides at step ${step}`, stepCtx);

      check(
        next && typeof next === 'object' &&
        next.edited && typeof next.edited === 'object' && !Array.isArray(next.edited) &&
        next.hidden && typeof next.hidden === 'object' && !Array.isArray(next.hidden),
        'state.overrides-valid-structure',
        `invalid overrides structure at step ${step}`,
        stepCtx
      );
      let editedKeysCount = 0;
      let editedMatchesOracle = true;
      for (const ek in next.edited) {
        if (!Object.prototype.hasOwnProperty.call(next.edited, ek)) continue;
        editedKeysCount++;
        const ev = next.edited[ek];
        check(typeof ev === 'string' && ev.length > 0 && ev === ev.trim(), 'state.overrides-edited-clean-strings', `dirty edited entry "${ek}": ${JSON.stringify(ev)}`, { ...stepCtx, ek, ev });
        if (oracleEdited.get(ek) !== ev) editedMatchesOracle = false;
      }
      if (editedKeysCount !== oracleEdited.size) editedMatchesOracle = false;

      let hiddenKeysCount = 0;
      let hiddenMatchesOracle = true;
      for (const hk in next.hidden) {
        if (!Object.prototype.hasOwnProperty.call(next.hidden, hk)) continue;
        hiddenKeysCount++;
        const hv = next.hidden[hk];
        check(hv === true, 'state.overrides-hidden-strict-true', `dirty hidden entry "${hk}": ${JSON.stringify(hv)}`, { ...stepCtx, hk, hv });
        if (oracleHidden.get(hk) !== true) hiddenMatchesOracle = false;
      }
      if (hiddenKeysCount !== oracleHidden.size) hiddenMatchesOracle = false;

      const jsonRoundtrip = JSON.parse(JSON.stringify(next));
      check(deepEqual(jsonRoundtrip, next), 'state.overrides-json-roundtrip', `overrides failed clean JSON roundtrip at step ${step}`, stepCtx);

      if (!editedMatchesOracle || !hiddenMatchesOracle) {
        check(
          false,
          'state.overrides-oracle-parity',
          `overrides map diverged from oracle at step ${step}`,
          { ...stepCtx, got: next, expected: { edited: Object.fromEntries(oracleEdited), hidden: Object.fromEntries(oracleHidden) } }
        );
      }

      const expDoc = oracleCount(null);
      const gotDocDefault = countOverrides(next);
      const gotDocNull = countOverrides(next, null);
      check(
        gotDocDefault.editedCount === expDoc.editedCount &&
        gotDocDefault.hiddenCount === expDoc.hiddenCount &&
        gotDocNull.editedCount === expDoc.editedCount &&
        gotDocNull.hiddenCount === expDoc.hiddenCount,
        'state.overrides-count-doc',
        `doc-wide countOverrides mismatch at step ${step}: got ${JSON.stringify(gotDocDefault)} / ${JSON.stringify(gotDocNull)}, expected ${JSON.stringify(expDoc)}`,
        stepCtx
      );
      for (let pi = 0; pi <= pagePool.length; pi++) {
        const p = pi < pagePool.length ? pagePool[pi] : 999;
        const expP = oracleCount(p);
        const gotP = countOverrides(next, p);
        if (gotP.editedCount !== expP.editedCount || gotP.hiddenCount !== expP.hiddenCount) {
          check(
            false,
            'state.overrides-count-page',
            `per-page countOverrides(page=${p}) mismatch at step ${step}: got ${JSON.stringify(gotP)}, expected ${JSON.stringify(expP)}`,
            { ...stepCtx, checkPage: p, gotP, expP }
          );
        }
      }

      if (step % 20 === 0 || step === STEPS - 1) {
        for (const p of pagePool) verifyApplyForPage(next, p, step);
      }

      overrides = next;
    }

    for (const h of historySnapshots) {
      check(
        deepEqual(h.ref, h.snap),
        'state.overrides-history-immutable',
        `historical overrides snapshot from step ${h.step} was retroactively mutated`,
        { seed, snapshotStep: h.step }
      );
    }

    const fromJson = JSON.parse(JSON.stringify(overrides));
    const afterJson1 = applyBlockOverride(fromJson, 2, 0, { text: `  PostJSON ${seed}  `, hidden: true });
    const afterJson2 = applyBlockOverride(overrides, 2, 0, { text: `  PostJSON ${seed}  `, hidden: true });
    check(deepEqual(afterJson1, afterJson2), 'state.overrides-post-json-equiv', 'applyBlockOverride diverged after JSON roundtrip', { seed });

    let replayed = createBlockOverrides();
    for (const t of trace) {
      replayed = applyBlockOverride(replayed, t.pageNum, t.blockId, t.patch);
    }
    check(deepEqual(replayed, overrides), 'state.overrides-deterministic-replay', 'replaying 100-step override sequence produced different state', { seed });
  });

  await runPart(violations, () => {
    const ALLOWED_ZOOM_MODES = stateMod?.ALLOWED_ZOOM_MODES;
    const resolveInitialPage = stateMod?.resolveInitialPage;
    const resolveInitialView = stateMod?.resolveInitialView;
    const searchDocumentPages = stateMod?.searchDocumentPages;

    check(
      Array.isArray(ALLOWED_ZOOM_MODES) &&
      typeof resolveInitialPage === 'function' &&
      typeof resolveInitialView === 'function' &&
      typeof searchDocumentPages === 'function',
      'state.p10-exports',
      'state.js missing one or more Phase 10 exports (ALLOWED_ZOOM_MODES, resolveInitialPage, resolveInitialView, searchDocumentPages)',
      { seed }
    );

    const EXPECTED_ZOOMS = ['fit-width', 'fit-page', '0.75', '1', '1.25', '1.5', '2'];
    check(
      deepEqual([...ALLOWED_ZOOM_MODES], EXPECTED_ZOOMS) && Object.isFrozen(ALLOWED_ZOOM_MODES),
      'state.p10-allowed-zoom-modes',
      `ALLOWED_ZOOM_MODES mismatch or unfrozen: ${JSON.stringify(ALLOWED_ZOOM_MODES)}`,
      { seed }
    );

    const r = createRng('state:p10-resume-search', seed);
    const refFold = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

    const refResolvePage = (explicitPage, savedPage, totalPages) => {
      if (!(Number.isFinite(Number(totalPages)) && Math.trunc(Number(totalPages)) > 0)) return 1;
      const maxP = Math.trunc(Number(totalPages));
      const validPos = (v) => v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) && Math.trunc(Number(v)) >= 1;
      if (validPos(explicitPage)) return Math.max(1, Math.min(maxP, Math.trunc(Number(explicitPage))));
      if (validPos(savedPage)) return Math.max(1, Math.min(maxP, Math.trunc(Number(savedPage))));
      return 1;
    };
    const pickPageArg = (maxP) => r.pick([
      null, undefined, '', 0, -1, -r.int(2, 20), NaN, Infinity, 'abc',
      r.int(1, Math.max(2, maxP + 15)),
      String(r.int(1, Math.max(2, maxP + 10))),
      +(r.float(1, Math.max(2, maxP + 5))).toFixed(2),
    ]);
    for (let i = 0; i < 30; i++) {
      const totalPages = i < 4 ? r.pick([0, -5, NaN, null, undefined, 'bad']) : r.int(1, 200);
      const explicitPage = pickPageArg(typeof totalPages === 'number' && totalPages > 0 ? totalPages : 10);
      const savedPage = pickPageArg(typeof totalPages === 'number' && totalPages > 0 ? totalPages : 10);
      const got = resolveInitialPage(explicitPage, savedPage, totalPages);
      const exp = refResolvePage(explicitPage, savedPage, totalPages);
      check(
        got === exp && Number.isInteger(got) && got >= 1,
        'state.p10-resolveInitialPage-oracle',
        `resolveInitialPage(${JSON.stringify(explicitPage)}, ${JSON.stringify(savedPage)}, ${JSON.stringify(totalPages)}) = ${got}, expected ${exp}`,
        { seed, i, explicitPage, savedPage, totalPages, got, exp }
      );
    }

    const zoomCandidates = [...EXPECTED_ZOOMS, 1, 1.25, 1.5, 2, '0.5', '3', 'auto', '', null, undefined];
    const sideCandidates = [true, false, 1, 0, 'yes', '', null, undefined];
    for (let i = 0; i < 24; i++) {
      const meta = i < 3
        ? r.pick([null, undefined, {}])
        : { zoomMode: r.pick(zoomCandidates), sideBySide: r.pick(sideCandidates) };
      const got = resolveInitialView(meta);
      const expZoom = EXPECTED_ZOOMS.includes(String(meta?.zoomMode)) ? String(meta.zoomMode) : 'fit-width';
      const expSide = Boolean(meta?.sideBySide);
      check(
        got && got.zoomMode === expZoom && got.sideBySide === expSide && EXPECTED_ZOOMS.includes(got.zoomMode) && typeof got.sideBySide === 'boolean',
        'state.p10-resolveInitialView-oracle',
        `resolveInitialView(${JSON.stringify(meta)}) = ${JSON.stringify(got)}, expected ${JSON.stringify({ zoomMode: expZoom, sideBySide: expSide })}`,
        { seed, i, meta, got }
      );
    }

    const ACCENT_PAIRS = [
      { query: 'epaule', accented: 'épaule', forms: ['épaules', 'Épaule', 'e\u0301paules', 'epaule'] },
      { query: 'repetition', accented: 'répétition', forms: ['répétitions', 'Répétition', 're\u0301pe\u0301titions', 'repetition'] },
      { query: 'seance', accented: 'séance', forms: ['séance', 'Séances', 'se\u0301ance', 'seance'] },
      { query: 'facade', accented: 'façade', forms: ['façade', 'Façades', 'fac\u0327ade', 'facade'] },
      { query: 'naive', accented: 'naïve', forms: ['naïve', 'Naïve', 'nai\u0308ve', 'naive'] },
    ];
    const targetPair = r.pick(ACCENT_PAIRS);
    const numPages = r.int(3, 8);
    const distinctPages = r.shuffle([...new Set(Array.from({ length: numPages }, (_, idx) => (idx + 1) * r.int(1, 3)))]);
    const pageEntriesArr = [];
    const pageEntriesMap = new Map();
    const expectedHits = [];

    const filler = (n) => Array.from({ length: n }, () => r.pick(LATIN_WORDS)).join(' ');
    for (const pg of distinctPages) {
      const nBlocks = r.int(2, 5);
      const blocks = [];
      for (let bi = 0; bi < nBlocks; bi++) {
        const hidden = r.bool(0.22);
        const matchMode = r.int(0, 3);
        const pre = r.bool(0.5) ? `${filler(r.int(4, 10))} ` : '';
        const post = r.bool(0.5) ? ` ${filler(r.int(4, 10))}` : '';
        const formSrc = r.pick(targetPair.forms);
        const formTr = r.pick(targetPair.forms);
        const text = (matchMode === 1 || matchMode === 2)
          ? `${pre}${formSrc}${post}`
          : `${filler(r.int(3, 6))} p${pg}b${bi}`;
        const tr = (matchMode === 1 || matchMode === 3)
          ? `${pre}${formTr}${post}`
          : (r.bool(0.7) ? `${filler(r.int(3, 6))} tr${pg}b${bi}` : '');
        const blk = { id: bi, text };
        if (tr) blk.tr = tr;
        if (hidden) blk.hidden = true;
        blocks.push(blk);

        if (!hidden) {
          const qFold = refFold(targetPair.query).trim();
          const trMatches = typeof blk.tr === 'string' && blk.tr.length > 0 && refFold(blk.tr).includes(qFold);
          const srcMatches = typeof blk.text === 'string' && refFold(blk.text).includes(qFold);
          if (trMatches) expectedHits.push({ page: pg, blockId: bi, field: 'tr', fullText: blk.tr });
          else if (srcMatches) expectedHits.push({ page: pg, blockId: bi, field: 'src', fullText: blk.text });
        }
      }
      pageEntriesArr.push({ page: pg, blocks });
      pageEntriesMap.set(pg, { blocks });
    }
    expectedHits.sort((a, b) => a.page - b.page || a.blockId - b.blockId);

    const arrSnap = structuredClone(pageEntriesArr);
    const contextChars = r.int(16, 40);
    const queryVariant = r.pick([
      targetPair.query,
      targetPair.query.toUpperCase(),
      `  ${targetPair.query}  `,
      targetPair.accented,
      targetPair.accented.toUpperCase(),
      targetPair.accented.normalize('NFD'),
    ]);
    const qFolded = refFold(queryVariant).trim();

    const hitsMap = searchDocumentPages(pageEntriesMap, queryVariant, { contextChars });
    const hitsArr = searchDocumentPages(pageEntriesArr, queryVariant, { contextChars });
    const hitsArrReplay = searchDocumentPages(pageEntriesArr, queryVariant, { contextChars });

    const sCtx = { seed, queryVariant, expectedCount: expectedHits.length, gotCount: hitsMap.length };
    check(deepEqual(pageEntriesArr, arrSnap), 'state.p10-search-no-mutate', 'searchDocumentPages mutated input pages array', sCtx);
    check(deepEqual(hitsMap, hitsArr), 'state.p10-search-map-array-equiv', 'searchDocumentPages diverged between Map and Array inputs', { ...sCtx, mapLen: hitsMap.length, arrLen: hitsArr.length });
    check(deepEqual(hitsArr, hitsArrReplay), 'state.p10-search-deterministic', 'searchDocumentPages is non-deterministic', sCtx);

    check(deepEqual(searchDocumentPages(pageEntriesMap, ''), []) && deepEqual(searchDocumentPages(pageEntriesArr, '  \t '), []), 'state.p10-search-empty-query', 'empty/whitespace query did not return []', sCtx);

    const expCapped = expectedHits.slice(0, 60);
    check(hitsMap.length === expCapped.length, 'state.p10-search-hit-count', `hit count=${hitsMap.length} != expected=${expCapped.length}`, sCtx);

    const seenPairs = new Set();
    for (let i = 0; i < hitsMap.length; i++) {
      const h = hitsMap[i];
      const exp = expCapped[i];
      const pairKey = `${h.page}:${h.blockId}`;
      check(!seenPairs.has(pairKey), 'state.p10-search-at-most-one-per-block', `duplicate hit for ${pairKey}`, { ...sCtx, i, h });
      seenPairs.add(pairKey);
      if (i > 0) {
        check(h.page >= hitsMap[i - 1].page, 'state.p10-search-ascending-page', `pages not sorted ascending: ${hitsMap[i - 1].page} -> ${h.page}`, { ...sCtx, i });
      }
      check(
        h.page === exp.page && h.blockId === exp.blockId && h.field === exp.field && h.fullText === exp.fullText,
        'state.p10-search-oracle-parity',
        `hit[${i}] mismatch: got (${h.page},${h.blockId},${h.field}), expected (${exp.page},${exp.blockId},${exp.field})`,
        { ...sCtx, i, h, exp }
      );
      check(
        typeof h.snippet === 'string' &&
        Number.isInteger(h.matchStart) && Number.isInteger(h.matchEnd) &&
        h.matchStart >= 0 && h.matchEnd > h.matchStart && h.matchEnd <= h.snippet.length,
        'state.p10-search-slice-bounds',
        `invalid match bounds [${h.matchStart}, ${h.matchEnd}) in snippet len=${h.snippet?.length}`,
        { ...sCtx, i, h }
      );
      const sliced = h.snippet.slice(h.matchStart, h.matchEnd);
      check(
        refFold(sliced) === qFolded,
        'state.p10-search-exact-highlight-slice',
        `snippet slice "${sliced}" folded to "${refFold(sliced)}" != "${qFolded}" (snippet="${h.snippet}")`,
        { ...sCtx, i, sliced, qFolded, snippet: h.snippet }
      );
    }

    const cap = r.int(1, 4);
    const capped = searchDocumentPages([...pageEntriesArr, null, {}, { page: -1, blocks: null }], queryVariant, { maxResults: cap, contextChars });
    check(
      capped.length === Math.min(cap, expCapped.length) && deepEqual(capped, hitsMap.slice(0, cap)),
      'state.p10-search-maxResults-and-malformed',
      `maxResults=${cap} or malformed entry handling failed (got len=${capped.length})`,
      { ...sCtx, cap, gotLen: capped.length }
    );
  });

  await runPart(violations, async () => {
    const createReaderState = stateMod?.createReaderState;
    const transition = stateMod?.transition;
    const createAppLifecycleState = stateMod?.createAppLifecycleState;
    const assertAppLifecycleInvariants = stateMod?.assertAppLifecycleInvariants;
    const appTransition = stateMod?.appTransition;
    const canCommitOutline = stateMod?.canCommitOutline;
    const canCommitExtract = stateMod?.canCommitExtract;
    const shouldAbortPageOp = stateMod?.shouldAbortPageOp;
    const shouldKeepWorkerOnCancel = stateMod?.shouldKeepWorkerOnCancel;
    const canMutateConfig = stateMod?.canMutateConfig;
    const activeCancelAction = stateMod?.activeCancelAction;

    check(
      typeof createAppLifecycleState === 'function' &&
      typeof assertAppLifecycleInvariants === 'function' &&
      typeof appTransition === 'function' &&
      typeof canCommitOutline === 'function' &&
      typeof canCommitExtract === 'function' &&
      typeof shouldAbortPageOp === 'function' &&
      typeof shouldKeepWorkerOnCancel === 'function' &&
      typeof canMutateConfig === 'function' &&
      typeof activeCancelAction === 'function',
      'state.app-lifecycle-exports',
      'state.js missing one or more appLifecycle exports or derived guards',
      { seed }
    );

    const r = createRng('state:wave4-app-lifecycle', seed);
    const SUB_KEYS = ['docLoad', 'pageOp', 'prefetch', 'confirmGate', 'search', 'glossaryMine', 'worker'];
    const VALID_PAGE_PHASES = new Set(['idle', 'rendering', 'extracting', 'confirming', 'translating']);

    const checkDeepFrozen = (s, ctx) => {
      check(s !== null && typeof s === 'object' && Object.isFrozen(s), 'state.app-root-frozen', 'appLifecycle root is not Object.freeze-d', ctx);
      for (const k of SUB_KEYS) {
        check(s[k] !== null && typeof s[k] === 'object' && Object.isFrozen(s[k]), 'state.app-sub-frozen', `appLifecycle.${k} is not Object.freeze-d`, { ...ctx, sub: k });
      }
    };

    const refInit = () => ({
      docLoad: { phase: 'idle', loadToken: 0, docId: null, outlineDocId: null },
      pageOp: { phase: 'idle', opToken: 0, navSeq: 0, page: null, docId: null, modeKey: null, pageVersion: 0, cancelScope: 'none' },
      prefetch: { phase: 'idle', token: 0, page: null, navSeq: 0 },
      confirmGate: { kind: 'none', token: 0, navSeq: 0, localConfirmed: false, heronConfirmed: false },
      search: { open: false, phase: 'idle', docId: null, pageVersion: 0, buildToken: 0, dirty: false },
      glossaryMine: { running: false, docId: null, token: 0 },
      worker: { phase: 'idle', fromNetwork: false, maxPct: 0 },
    });

    const isStr = (v) => typeof v === 'string' && v.length > 0;
    const refHasDoc = (dl) => Boolean(dl) && dl.phase !== 'loading' && isStr(dl.docId);
    const refMono = (v, prev) => (Number.isInteger(v) && v >= prev ? v : prev);
    const refIdleOp = (op, { bump = false, scope = 'none', navSeq = op.navSeq, pv = op.pageVersion } = {}) => ({
      phase: 'idle',
      opToken: bump ? op.opToken + 1 : op.opToken,
      navSeq,
      page: null,
      docId: null,
      modeKey: null,
      pageVersion: pv,
      cancelScope: scope,
    });
    const refClrPf = (pf) => (pf.phase === 'idle' ? { ...pf } : { phase: 'idle', token: pf.token + 1, page: null, navSeq: pf.navSeq });
    const refClrCg = (cg) => (cg.kind === 'none' ? { ...cg } : { ...cg, kind: 'none', token: cg.token + 1 });
    const refClrGm = (gm) => (!gm.running ? { ...gm } : { running: false, docId: null, token: gm.token + 1 });

    const refCanCommitOutline = (s, st) => Boolean(
      s && st && typeof st === 'object' &&
      s.docLoad.phase === 'ready' &&
      Number.isInteger(st.loadToken) && s.docLoad.loadToken === st.loadToken &&
      isStr(st.docId) && s.docLoad.docId === st.docId
    );
    const refCanCommitExtract = (s, st, curMode) => Boolean(
      s && st && typeof st === 'object' &&
      refHasDoc(s.docLoad) &&
      isStr(st.docId) && s.docLoad.docId === st.docId &&
      isStr(st.modeKey) && isStr(curMode) && st.modeKey === curMode &&
      s.pageOp.phase !== 'idle' && s.pageOp.cancelScope === 'none' &&
      Number.isInteger(st.opToken) && s.pageOp.opToken === st.opToken &&
      s.pageOp.docId === st.docId && s.pageOp.modeKey === st.modeKey &&
      Number.isInteger(st.pageVersion) && s.pageOp.pageVersion === st.pageVersion
    );
    const refShouldAbortPageOp = (rd, s, st) => {
      if (!rd || !s || !st || typeof st !== 'object') return true;
      if (s.docLoad.phase === 'loading') return true;
      if (s.pageOp.phase === 'idle' || s.pageOp.cancelScope !== 'none') return true;
      if (!Number.isInteger(st.opToken) || s.pageOp.opToken !== st.opToken) return true;
      if (st.navSeq !== undefined && st.navSeq !== null && rd.navSeq !== st.navSeq) return true;
      if (isStr(st.docId) && (s.docLoad.docId !== st.docId || rd.docId !== st.docId)) return true;
      return false;
    };
    const refShouldKeepWorker = (s) => Boolean(s?.worker?.phase === 'ready');
    const refCanMutateConfig = (rd, s) => Boolean(rd && s && !rd.batchRunning && !rd.exporting && s.docLoad.phase !== 'loading');
    const refActiveCancelAction = (rd, s) => {
      if (!rd || !s) return 'none';
      if (rd.exporting) return 'none';
      if (rd.batchRunning) return 'batch';
      if (rd.translating || s.pageOp.phase !== 'idle' || s.confirmGate.kind !== 'none') return 'page';
      return 'none';
    };

    const refStep = (s, ev) => {
      if (!s || !ev || typeof ev.type !== 'string') return s;
      const clone = (p) => ({
        docLoad: p.docLoad ? { ...p.docLoad } : { ...s.docLoad },
        pageOp: p.pageOp ? { ...p.pageOp } : { ...s.pageOp },
        prefetch: p.prefetch ? { ...p.prefetch } : { ...s.prefetch },
        confirmGate: p.confirmGate ? { ...p.confirmGate } : { ...s.confirmGate },
        search: p.search ? { ...p.search } : { ...s.search },
        glossaryMine: p.glossaryMine ? { ...p.glossaryMine } : { ...s.glossaryMine },
        worker: p.worker ? { ...p.worker } : { ...s.worker },
      });
      switch (ev.type) {
        case 'BEGIN_DOC_LOAD': {
          if (s.docLoad.phase === 'loading') return s;
          const indexing = s.search.phase === 'indexing';
          return clone({
            docLoad: { phase: 'loading', loadToken: s.docLoad.loadToken + 1, docId: s.docLoad.docId, outlineDocId: s.docLoad.outlineDocId },
            pageOp: refIdleOp(s.pageOp, { bump: s.pageOp.phase !== 'idle', scope: 'none', navSeq: refMono(ev.navSeq, s.pageOp.navSeq) }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
            search: {
              ...s.search,
              open: false,
              phase: indexing ? 'idle' : s.search.phase,
              docId: indexing ? null : s.search.docId,
              buildToken: indexing ? s.search.buildToken + 1 : s.search.buildToken,
              dirty: indexing ? true : s.search.dirty,
            },
            glossaryMine: refClrGm(s.glossaryMine),
          });
        }
        case 'COMMIT_DOC_LOAD':
        case 'LOAD_DOC': {
          if (!isStr(ev.docId)) return s;
          if (ev.type === 'COMMIT_DOC_LOAD') {
            if (s.docLoad.phase !== 'loading') return s;
            if (ev.loadToken !== undefined && ev.loadToken !== s.docLoad.loadToken) return s;
          } else if (s.docLoad.phase === 'loading' && ev.loadToken !== undefined && ev.loadToken !== s.docLoad.loadToken) {
            return s;
          }
          const tok = s.docLoad.phase === 'loading' ? s.docLoad.loadToken : s.docLoad.loadToken + 1;
          return clone({
            docLoad: { phase: 'ready', loadToken: tok, docId: ev.docId, outlineDocId: null },
            pageOp: refIdleOp(s.pageOp, { bump: true, scope: 'none', navSeq: refMono(ev.navSeq, s.pageOp.navSeq), pv: refMono(ev.pageVersion, s.pageOp.pageVersion) }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
            search: { open: false, phase: 'idle', docId: null, pageVersion: refMono(ev.pageVersion, s.search.pageVersion), buildToken: s.search.buildToken + 1, dirty: false },
            glossaryMine: refClrGm(s.glossaryMine),
          });
        }
        case 'FAIL_DOC_LOAD': {
          if (s.docLoad.phase !== 'loading') return s;
          if (ev.loadToken !== undefined && ev.loadToken !== s.docLoad.loadToken) return s;
          return clone({ docLoad: { ...s.docLoad, phase: 'error' } });
        }
        case 'COMMIT_OUTLINE': {
          if (!refCanCommitOutline(s, { loadToken: ev.loadToken, docId: ev.docId })) return s;
          return clone({ docLoad: { ...s.docLoad, outlineDocId: ev.docId } });
        }
        case 'NAVIGATE': {
          if (!refHasDoc(s.docLoad)) return s;
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: s.pageOp.phase !== 'idle', scope: 'none', navSeq: refMono(ev.navSeq, s.pageOp.navSeq) }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
          });
        }
        case 'START_PAGE_OP': {
          if (!refHasDoc(s.docLoad)) return s;
          const ph = ev.phase || 'extracting';
          if (!VALID_PAGE_PHASES.has(ph) || ph === 'idle') return s;
          if (!Number.isInteger(ev.page) || ev.page < 1) return s;
          if (!isStr(ev.docId) || ev.docId !== s.docLoad.docId) return s;
          if (!isStr(ev.modeKey)) return s;
          if (ev.navSeq !== undefined && (!Number.isInteger(ev.navSeq) || ev.navSeq < s.pageOp.navSeq)) return s;
          if (ev.pageVersion !== undefined && (!Number.isInteger(ev.pageVersion) || ev.pageVersion < s.pageOp.pageVersion)) return s;
          return clone({
            pageOp: {
              phase: ph,
              opToken: s.pageOp.opToken + 1,
              navSeq: ev.navSeq !== undefined ? ev.navSeq : s.pageOp.navSeq,
              page: ev.page,
              docId: ev.docId,
              modeKey: ev.modeKey,
              pageVersion: ev.pageVersion !== undefined ? ev.pageVersion : s.pageOp.pageVersion,
              cancelScope: 'none',
            },
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
          });
        }
        case 'SET_PAGE_OP_PHASE': {
          if (s.pageOp.phase === 'idle' || ev.opToken !== s.pageOp.opToken) return s;
          if (!VALID_PAGE_PHASES.has(ev.phase) || ev.phase === 'idle') return s;
          const mk = isStr(ev.modeKey) ? ev.modeKey : s.pageOp.modeKey;
          if (ev.phase === s.pageOp.phase && mk === s.pageOp.modeKey) return s;
          return clone({ pageOp: { ...s.pageOp, phase: ev.phase, modeKey: mk } });
        }
        case 'FINISH_PAGE_OP': {
          if (s.pageOp.phase === 'idle') return s;
          if (ev.opToken !== undefined && ev.opToken !== s.pageOp.opToken) return s;
          return clone({ pageOp: refIdleOp(s.pageOp, { bump: false, scope: 'none' }) });
        }
        case 'CANCEL_PAGE_OP': {
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: true, scope: 'page', navSeq: refMono(ev.navSeq, s.pageOp.navSeq) }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
          });
        }
        case 'CANCEL_BATCH_OP': {
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: true, scope: 'batch' }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
          });
        }
        case 'CANCEL_ACTIVE': {
          const scope = s.pageOp.phase !== 'idle' ? 'page' : (s.pageOp.cancelScope === 'batch' ? 'batch' : 'none');
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: true, scope, navSeq: refMono(ev.navSeq, s.pageOp.navSeq) }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
          });
        }
        case 'TOGGLE_MODE':
        case 'INVALIDATE_TRANSLATIONS':
        case 'INVALIDATE': {
          const basePv = Math.max(s.pageOp.pageVersion, s.search.pageVersion);
          const nextPv = ev.pageVersion !== undefined ? refMono(ev.pageVersion, basePv) : basePv + 1;
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: true, scope: 'none', navSeq: refMono(ev.navSeq, s.pageOp.navSeq), pv: nextPv }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
            search: { ...s.search, phase: 'idle', docId: null, pageVersion: nextPv, buildToken: s.search.buildToken + 1, dirty: true },
          });
        }
        case 'START_BATCH': {
          if (!refHasDoc(s.docLoad)) return s;
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: true, scope: 'none', navSeq: refMono(ev.navSeq, s.pageOp.navSeq) }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
            glossaryMine: refClrGm(s.glossaryMine),
          });
        }
        case 'FINISH_BATCH':
        case 'CANCEL_BATCH': {
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: s.pageOp.phase !== 'idle', scope: 'none' }),
            confirmGate: refClrCg(s.confirmGate),
          });
        }
        case 'START_EXPORT': {
          if (!refHasDoc(s.docLoad)) return s;
          return clone({
            pageOp: refIdleOp(s.pageOp, { bump: s.pageOp.phase !== 'idle', scope: 'none' }),
            prefetch: refClrPf(s.prefetch),
            confirmGate: refClrCg(s.confirmGate),
            glossaryMine: refClrGm(s.glossaryMine),
          });
        }
        case 'FINISH_EXPORT': {
          if (s.pageOp.cancelScope === 'none') return s;
          return clone({ pageOp: refIdleOp(s.pageOp, { bump: false, scope: 'none' }) });
        }
        case 'START_PREFETCH_TIMER': {
          if (!refHasDoc(s.docLoad) || s.pageOp.phase !== 'idle') return s;
          if (!Number.isInteger(ev.page) || ev.page < 1) return s;
          if (!Number.isInteger(ev.navSeq) || ev.navSeq < 0) return s;
          return clone({ prefetch: { phase: 'scheduled', token: s.prefetch.token + 1, page: ev.page, navSeq: ev.navSeq } });
        }
        case 'FIRE_PREFETCH': {
          if (!refHasDoc(s.docLoad) || s.pageOp.phase !== 'idle' || s.prefetch.phase !== 'scheduled') return s;
          if (ev.token !== s.prefetch.token) return s;
          if (ev.navSeq !== undefined && ev.navSeq !== s.prefetch.navSeq) return s;
          return clone({ prefetch: { ...s.prefetch, phase: 'running' } });
        }
        case 'FINISH_PREFETCH': {
          if (s.prefetch.phase === 'idle') return s;
          if (ev.token !== undefined && ev.token !== s.prefetch.token) return s;
          return clone({ prefetch: { phase: 'idle', token: s.prefetch.token, page: null, navSeq: s.prefetch.navSeq } });
        }
        case 'CANCEL_PREFETCH': {
          if (s.prefetch.phase === 'idle') return s;
          return clone({ prefetch: refClrPf(s.prefetch) });
        }
        case 'OPEN_CONFIRM': {
          if (!refHasDoc(s.docLoad)) return s;
          if (ev.kind !== 'local' && ev.kind !== 'heron') return s;
          if (ev.navSeq !== undefined && (!Number.isInteger(ev.navSeq) || ev.navSeq < 0)) return s;
          const nav = ev.navSeq !== undefined ? ev.navSeq : s.pageOp.navSeq;
          return clone({
            confirmGate: { ...s.confirmGate, kind: ev.kind, token: s.confirmGate.token + 1, navSeq: nav },
            pageOp: s.pageOp.phase !== 'idle' ? { ...s.pageOp, phase: 'confirming' } : { ...s.pageOp },
          });
        }
        case 'RESOLVE_CONFIRM': {
          if (s.confirmGate.kind === 'none' || ev.token !== s.confirmGate.token) return s;
          const acc = Boolean(ev.accepted);
          const k = s.confirmGate.kind;
          const nextCg = {
            kind: 'none',
            token: s.confirmGate.token,
            navSeq: s.confirmGate.navSeq,
            localConfirmed: k === 'local' ? (acc || s.confirmGate.localConfirmed) : s.confirmGate.localConfirmed,
            heronConfirmed: k === 'heron' ? (acc || s.confirmGate.heronConfirmed) : s.confirmGate.heronConfirmed,
          };
          let nextOp = { ...s.pageOp };
          if (s.pageOp.phase === 'confirming') {
            if (ev.nextPhase === 'idle') {
              nextOp = refIdleOp(s.pageOp, { bump: false, scope: 'none' });
            } else {
              const fb = k === 'heron' ? 'extracting' : 'translating';
              const rp = VALID_PAGE_PHASES.has(ev.nextPhase) && ev.nextPhase !== 'idle' ? ev.nextPhase : fb;
              nextOp = { ...s.pageOp, phase: rp, modeKey: isStr(ev.nextModeKey) ? ev.nextModeKey : s.pageOp.modeKey };
            }
          }
          return clone({ confirmGate: nextCg, pageOp: nextOp });
        }
        case 'CANCEL_CONFIRM': {
          if (s.confirmGate.kind === 'none') return s;
          if (ev.token !== undefined && ev.token !== s.confirmGate.token) return s;
          return clone({
            confirmGate: refClrCg(s.confirmGate),
            pageOp: s.pageOp.phase === 'confirming' ? refIdleOp(s.pageOp, { bump: true, scope: 'page' }) : { ...s.pageOp },
          });
        }
        case 'MARK_CONFIRMED': {
          if (ev.kind !== 'local' && ev.kind !== 'heron') return s;
          if (ev.kind === 'local' && s.confirmGate.localConfirmed) return s;
          if (ev.kind === 'heron' && s.confirmGate.heronConfirmed) return s;
          return clone({
            confirmGate: {
              ...s.confirmGate,
              localConfirmed: ev.kind === 'local' ? true : s.confirmGate.localConfirmed,
              heronConfirmed: ev.kind === 'heron' ? true : s.confirmGate.heronConfirmed,
            },
          });
        }
        case 'OPEN_SEARCH': {
          if (!refHasDoc(s.docLoad) || s.search.open) return s;
          return clone({ search: { ...s.search, open: true } });
        }
        case 'CLOSE_SEARCH': {
          if (!s.search.open) return s;
          return clone({ search: { ...s.search, open: false } });
        }
        case 'START_SEARCH_INDEX': {
          if (!refHasDoc(s.docLoad) || !isStr(ev.docId) || ev.docId !== s.docLoad.docId) return s;
          return clone({
            search: { ...s.search, phase: 'indexing', docId: ev.docId, pageVersion: refMono(ev.pageVersion, s.search.pageVersion), buildToken: s.search.buildToken + 1, dirty: false },
          });
        }
        case 'COMMIT_SEARCH_INDEX': {
          if (s.search.phase !== 'indexing' || ev.buildToken !== s.search.buildToken) return s;
          if (!isStr(ev.docId) || ev.docId !== s.search.docId || ev.docId !== s.docLoad.docId) return s;
          if (ev.pageVersion !== undefined && ev.pageVersion !== s.search.pageVersion) return s;
          return clone({ search: { ...s.search, phase: 'ready' } });
        }
        case 'FAIL_SEARCH_INDEX': {
          if (s.search.phase !== 'indexing' || ev.buildToken !== s.search.buildToken) return s;
          return clone({ search: { ...s.search, phase: 'idle', docId: null, dirty: true } });
        }
        case 'MARK_PAGE_DIRTY': {
          const pv = refMono(ev.pageVersion, s.search.pageVersion);
          if (s.search.dirty && pv === s.search.pageVersion) return s;
          return clone({ search: { ...s.search, dirty: true, pageVersion: pv } });
        }
        case 'START_GLOSSARY_MINE': {
          if (s.glossaryMine.running || !refHasDoc(s.docLoad) || !isStr(ev.docId) || ev.docId !== s.docLoad.docId) return s;
          return clone({ glossaryMine: { running: true, docId: ev.docId, token: s.glossaryMine.token + 1 } });
        }
        case 'FINISH_GLOSSARY_MINE': {
          if (!s.glossaryMine.running || ev.token !== s.glossaryMine.token) return s;
          if (ev.docId !== undefined && ev.docId !== s.glossaryMine.docId) return s;
          return clone({ glossaryMine: { running: false, docId: null, token: s.glossaryMine.token } });
        }
        case 'WORKER_INIT':
          return clone({ worker: { phase: 'loading', fromNetwork: false, maxPct: 0 } });
        case 'WORKER_PROGRESS': {
          if (s.worker.phase === 'ready') return s;
          const raw = Number(ev.pct);
          const clamped = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : s.worker.maxPct;
          return clone({
            worker: {
              phase: 'loading',
              fromNetwork: Boolean(s.worker.fromNetwork || ev.fromNetwork),
              maxPct: Math.max(s.worker.maxPct, clamped),
            },
          });
        }
        case 'WORKER_READY':
          return clone({ worker: { phase: 'ready', fromNetwork: false, maxPct: 0 } });
        case 'WORKER_RESET':
          return clone({
            worker: { phase: 'idle', fromNetwork: false, maxPct: 0 },
            confirmGate: ev.resetLocalConfirm === true ? { ...s.confirmGate, localConfirmed: false } : { ...s.confirmGate },
          });
        default:
          return s;
      }
    };

    const app0 = createAppLifecycleState();
    const app0b = createAppLifecycleState();
    check(app0 !== app0b && deepEqual(app0, refInit()), 'state.app-initial-shape', 'createAppLifecycleState() shape mismatch or reused ref', { seed });
    checkDeepFrozen(app0, { seed, phase: 'init' });

    {
      let rd = createReaderState();
      let ap = createAppLifecycleState();
      const docA = `docA-${seed}`;
      const docB = `docB-${seed}`;
      const mode0 = `dl0:fr:en:${seed}`;
      const mode1 = `dl1:fr:en:${seed}`;

      ap = appTransition(ap, { type: 'BEGIN_DOC_LOAD', navSeq: rd.navSeq });
      const tokA = ap.docLoad.loadToken;
      const overlap = appTransition(ap, { type: 'BEGIN_DOC_LOAD', navSeq: rd.navSeq });
      check(
        overlap === ap && ap.docLoad.phase === 'loading' && !canMutateConfig(rd, ap) && activeCancelAction(rd, ap) === 'none',
        'state.app-race1a-loading-blocks-overlap-and-config',
        'loading phase failed to block overlapping load or config mutation',
        { seed }
      );

      rd = transition(rd, { type: 'LOAD_DOC', docId: docA, totalPages: 12 });
      ap = appTransition(ap, { type: 'COMMIT_DOC_LOAD', docId: docA, loadToken: tokA, navSeq: rd.navSeq, pageVersion: rd.pageVersion });
      check(
        canCommitOutline(ap, { loadToken: tokA, docId: docA }) === true && canMutateConfig(rd, ap) === true,
        'state.app-race1-ready-state',
        'ready state failed outline/config guard',
        { seed }
      );

      rd = transition(rd, { type: 'START_TRANSLATE', navSeq: rd.navSeq });
      ap = appTransition(ap, { type: 'START_PAGE_OP', phase: 'translating', page: 1, docId: docA, modeKey: mode0, navSeq: rd.navSeq, pageVersion: rd.pageVersion });
      const stamp1 = { opToken: ap.pageOp.opToken, navSeq: rd.navSeq, docId: docA };
      check(
        shouldAbortPageOp(rd, ap, stamp1) === false && activeCancelAction(rd, ap) === 'page',
        'state.app-bug2a-active-translate',
        'active translate op unexpectedly aborted or wrong cancel action',
        { seed, stamp1 }
      );
      rd = transition(rd, { type: 'CANCEL_ACTIVE' });
      ap = appTransition(ap, { type: 'CANCEL_PAGE_OP', navSeq: rd.navSeq });
      check(
        ap.pageOp.phase === 'idle' && ap.pageOp.cancelScope === 'page' && shouldAbortPageOp(rd, ap, stamp1) === true,
        'state.app-bug2a-cancel-sets-page-scope',
        'CANCEL_PAGE_OP did not idle pageOp with cancelScope=page and abort old stamp',
        { seed, pageOp: ap.pageOp }
      );
      rd = transition(rd, { type: 'START_TRANSLATE', navSeq: rd.navSeq });
      ap = appTransition(ap, { type: 'START_PAGE_OP', phase: 'translating', page: 1, docId: docA, modeKey: mode0, navSeq: rd.navSeq, pageVersion: rd.pageVersion });
      const stamp2 = { opToken: ap.pageOp.opToken, navSeq: rd.navSeq, docId: docA };
      check(
        ap.pageOp.cancelScope === 'none' &&
        shouldAbortPageOp(rd, ap, stamp2) === false &&
        shouldAbortPageOp(rd, ap, stamp1) === true,
        'state.app-bug2a-no-permanent-lockout',
        'Bug 2A regression: next START_PAGE_OP after CANCEL_PAGE_OP stayed locked out',
        { seed, pageOp: ap.pageOp, stamp1, stamp2 }
      );
      ap = appTransition(ap, { type: 'CANCEL_BATCH_OP' });
      ap = appTransition(ap, { type: 'START_PAGE_OP', phase: 'translating', page: 1, docId: docA, modeKey: mode0, navSeq: rd.navSeq, pageVersion: rd.pageVersion });
      const stamp3 = { opToken: ap.pageOp.opToken, navSeq: rd.navSeq, docId: docA };
      check(
        ap.pageOp.cancelScope === 'none' && shouldAbortPageOp(rd, ap, stamp3) === false,
        'state.app-bug2a-batch-cancel-no-lockout',
        'Bug 2A regression: START_PAGE_OP after CANCEL_BATCH_OP stayed locked out',
        { seed, pageOp: ap.pageOp }
      );

      for (const invKind of ['TOGGLE_MODE', 'INVALIDATE_TRANSLATIONS', 'DOC_SWITCH']) {
        const opAp = appTransition(ap, { type: 'START_PAGE_OP', phase: 'extracting', page: 2, docId: docA, modeKey: mode0, navSeq: rd.navSeq, pageVersion: rd.pageVersion });
        const exStamp = { opToken: opAp.pageOp.opToken, docId: docA, modeKey: mode0, pageVersion: opAp.pageOp.pageVersion };
        check(
          canCommitExtract(opAp, exStamp, mode0) === true && canCommitExtract(opAp, exStamp, mode1) === false,
          'state.app-bug3a-extract-pre-check',
          'canCommitExtract failed matching vs mismatched modeKey check',
          { seed, invKind, exStamp }
        );
        let afterInv;
        if (invKind === 'TOGGLE_MODE') {
          afterInv = appTransition(opAp, { type: 'TOGGLE_MODE', navSeq: rd.navSeq + 1 });
        } else if (invKind === 'INVALIDATE_TRANSLATIONS') {
          afterInv = appTransition(opAp, { type: 'INVALIDATE_TRANSLATIONS', navSeq: rd.navSeq + 1 });
        } else {
          const b = appTransition(opAp, { type: 'BEGIN_DOC_LOAD', navSeq: rd.navSeq + 1 });
          afterInv = appTransition(b, { type: 'COMMIT_DOC_LOAD', docId: docB, loadToken: b.docLoad.loadToken, navSeq: rd.navSeq + 1 });
        }
        check(
          canCommitExtract(afterInv, exStamp, mode0) === false && canCommitExtract(afterInv, exStamp, mode1) === false,
          'state.app-bug3a-no-cache-poisoning',
          `Bug 3A regression: stale extract stamp allowed to commit after ${invKind}`,
          { seed, invKind, exStamp, afterPageOp: afterInv.pageOp }
        );
      }

      const failStart = appTransition(ap, { type: 'BEGIN_DOC_LOAD', navSeq: rd.navSeq });
      const failEnd = appTransition(failStart, { type: 'FAIL_DOC_LOAD', loadToken: failStart.docLoad.loadToken });
      check(
        failEnd.docLoad.phase === 'error' && failEnd.docLoad.docId === docA && canMutateConfig(rd, failEnd) === true,
        'state.app-race1c-fail-load-rollback',
        'FAIL_DOC_LOAD did not preserve prior docId cleanly',
        { seed, docLoad: failEnd.docLoad }
      );

      let gmAp = appTransition(ap, { type: 'START_GLOSSARY_MINE', docId: docA });
      const gmTok = gmAp.glossaryMine.token;
      check(gmAp.glossaryMine.running === true && gmAp.glossaryMine.docId === docA, 'state.app-race7-glossary-start', 'START_GLOSSARY_MINE failed', { seed });
      let swAp = appTransition(gmAp, { type: 'BEGIN_DOC_LOAD', navSeq: rd.navSeq + 1 });
      swAp = appTransition(swAp, { type: 'COMMIT_DOC_LOAD', docId: docB, loadToken: swAp.docLoad.loadToken, navSeq: rd.navSeq + 1 });
      const tokB = swAp.docLoad.loadToken;
      check(
        swAp.glossaryMine.running === false && swAp.glossaryMine.docId === null && swAp.glossaryMine.token > gmTok,
        'state.app-race7-glossary-clears-on-doc-switch',
        'glossaryMine did not clear and bump token on doc switch',
        { seed, gm: swAp.glossaryMine }
      );
      check(
        appTransition(swAp, { type: 'FINISH_GLOSSARY_MINE', token: gmTok, docId: docA }) === swAp,
        'state.app-race7-glossary-rejects-stale-finish',
        'stale FINISH_GLOSSARY_MINE mutated state after doc switch',
        { seed }
      );
      check(
        canCommitOutline(swAp, { loadToken: tokA, docId: docA }) === false &&
        canCommitOutline(swAp, { loadToken: tokB, docId: docA }) === false &&
        appTransition(swAp, { type: 'COMMIT_OUTLINE', loadToken: tokA, docId: docA }) === swAp &&
        appTransition(swAp, { type: 'COMMIT_OUTLINE', loadToken: tokB, docId: docB }).docLoad.outlineDocId === docB,
        'state.app-race1b-outline-rejects-stale',
        'canCommitOutline/COMMIT_OUTLINE failed stale outline rejection',
        { seed }
      );

      for (const interruptType of ['NAVIGATE', 'BEGIN_DOC_LOAD', 'TOGGLE_MODE', 'CANCEL_PAGE_OP', 'CANCEL_BATCH_OP', 'CANCEL_ACTIVE']) {
        const cgKind = r.pick(['local', 'heron']);
        const opened = appTransition(ap, { type: 'OPEN_CONFIRM', kind: cgKind, navSeq: rd.navSeq });
        const cgTok = opened.confirmGate.token;
        const cleared = appTransition(opened, { type: interruptType, navSeq: rd.navSeq + 1 });
        const staleResolve = appTransition(cleared, { type: 'RESOLVE_CONFIRM', token: cgTok, accepted: true });
        check(
          cleared.confirmGate.kind === 'none' &&
          cleared.confirmGate.token > cgTok &&
          staleResolve === cleared &&
          !staleResolve.confirmGate.localConfirmed &&
          !staleResolve.confirmGate.heronConfirmed,
          'state.app-race3-confirmgate-autoclear',
          `confirmGate failed auto-clear or stale resolve rejection on ${interruptType}`,
          { seed, interruptType, cgKind }
        );
      }

      const rdExp = transition(transition(createReaderState(), { type: 'LOAD_DOC', docId: docA, totalPages: 5 }), { type: 'START_EXPORT' });
      const rdBat = transition(transition(createReaderState(), { type: 'LOAD_DOC', docId: docA, totalPages: 5 }), { type: 'START_BATCH' });
      const apWithOp = appTransition(ap, { type: 'START_PAGE_OP', phase: 'extracting', page: 1, docId: docA, modeKey: mode0, navSeq: rd.navSeq });
      check(
        activeCancelAction(rdExp, apWithOp) === 'none' &&
        canMutateConfig(rdExp, apWithOp) === false &&
        activeCancelAction(rdBat, apWithOp) === 'batch' &&
        canMutateConfig(rdBat, apWithOp) === false,
        'state.app-race2b-race9-busy-guards',
        'activeCancelAction or canMutateConfig violated exporting/batchRunning policy',
        { seed }
      );

      let srAp = appTransition(ap, { type: 'START_SEARCH_INDEX', docId: docA, pageVersion: rd.pageVersion });
      const bTok = srAp.search.buildToken;
      srAp = appTransition(srAp, { type: 'COMMIT_SEARCH_INDEX', docId: docA, buildToken: bTok, pageVersion: srAp.search.pageVersion });
      check(srAp.search.phase === 'ready' && srAp.search.dirty === false, 'state.app-race6-search-ready', 'COMMIT_SEARCH_INDEX failed', { seed });
      srAp = appTransition(srAp, { type: 'MARK_PAGE_DIRTY', pageVersion: srAp.search.pageVersion + 1 });
      check(srAp.search.dirty === true, 'state.app-race6-search-dirty', 'MARK_PAGE_DIRTY did not set search.dirty=true', { seed });

      let wkAp = createAppLifecycleState();
      check(shouldKeepWorkerOnCancel(wkAp) === false, 'state.app-race8-worker-idle', 'idle worker must not be kept on cancel', { seed });
      wkAp = appTransition(wkAp, { type: 'WORKER_INIT' });
      wkAp = appTransition(wkAp, { type: 'WORKER_PROGRESS', pct: 45, fromNetwork: true });
      wkAp = appTransition(wkAp, { type: 'WORKER_PROGRESS', pct: 20, fromNetwork: false });
      check(
        wkAp.worker.phase === 'loading' && wkAp.worker.maxPct === 45 && wkAp.worker.fromNetwork === true && shouldKeepWorkerOnCancel(wkAp) === false,
        'state.app-race8-worker-loading',
        'loading worker telemetry/keep policy wrong',
        { seed, worker: wkAp.worker }
      );
      wkAp = appTransition(wkAp, { type: 'WORKER_READY' });
      check(shouldKeepWorkerOnCancel(wkAp) === true && wkAp.worker.fromNetwork === false, 'state.app-race8-worker-ready', 'ready worker must be kept on cancel', { seed });
      wkAp = appTransition(wkAp, { type: 'MARK_CONFIRMED', kind: 'local' });
      wkAp = appTransition(wkAp, { type: 'WORKER_RESET', resetLocalConfirm: true });
      check(
        shouldKeepWorkerOnCancel(wkAp) === false && wkAp.worker.phase === 'idle' && wkAp.confirmGate.localConfirmed === false,
        'state.app-race8-worker-reset',
        'WORKER_RESET did not reset worker and localConfirmed',
        { seed }
      );

      let unfrozenThrew = false;
      try { assertAppLifecycleInvariants(app0, refInit()); } catch { unfrozenThrew = true; }
      check(unfrozenThrew, 'state.app-invariants-reject-unfrozen', 'assertAppLifecycleInvariants accepted unfrozen state', { seed });
    }

    let reader = createReaderState();
    let actual = createAppLifecycleState();
    let ref = refInit();
    let docSeq = 0;
    let currentModeKey = `dl0:fr:en`;
    const MODE_KEYS = ['dl0:fr:en', 'dl1:fr:en', 'dl0:ja:en', 'dl1:ar:en'];
    const docIds = [];
    const loadStamps = [];
    const opStamps = [];
    const pfTokens = [];
    const cgTokens = [];
    const searchStamps = [];
    const gmStamps = [];
    const trace = [];

    const pickDocId = () => {
      if (docIds.length > 0 && r.bool(0.7)) return r.pick(docIds);
      return `ghost-doc-${seed}-${r.int(1, 5)}`;
    };
    const pickToken = (pool, cur) => {
      const roll = r.next();
      if (roll < 0.55) return cur;
      if (roll < 0.85 && pool.length > 0) return r.pick(pool);
      return Math.max(0, cur - r.int(1, 3));
    };

    const FUZZ_STEPS = 84;
    for (let step = 0; step < FUZZ_STEPS; step++) {
      let ev;
      let rdEv = null;
      if (step === 0) {
        ev = { type: 'BEGIN_DOC_LOAD', navSeq: reader.navSeq };
      } else if (step === 1) {
        const d = `fdoc-${seed}-${++docSeq}`;
        docIds.push(d);
        rdEv = { type: 'LOAD_DOC', docId: d, totalPages: r.int(4, 24) };
        const nextRd = transition(reader, rdEv);
        ev = { type: 'COMMIT_DOC_LOAD', docId: d, loadToken: actual.docLoad.loadToken, navSeq: nextRd.navSeq, pageVersion: nextRd.pageVersion };
      } else {
        const kind = r.pick([
          'BEGIN_DOC_LOAD', 'COMMIT_DOC_LOAD', 'LOAD_DOC', 'FAIL_DOC_LOAD', 'COMMIT_OUTLINE',
          'NAVIGATE', 'START_PAGE_OP', 'START_PAGE_OP', 'SET_PAGE_OP_PHASE', 'FINISH_PAGE_OP',
          'CANCEL_PAGE_OP', 'CANCEL_BATCH_OP', 'CANCEL_ACTIVE', 'TOGGLE_MODE', 'INVALIDATE_TRANSLATIONS',
          'START_BATCH', 'FINISH_BATCH', 'CANCEL_BATCH', 'START_EXPORT', 'FINISH_EXPORT',
          'START_PREFETCH_TIMER', 'FIRE_PREFETCH', 'FINISH_PREFETCH', 'CANCEL_PREFETCH',
          'OPEN_CONFIRM', 'RESOLVE_CONFIRM', 'CANCEL_CONFIRM', 'MARK_CONFIRMED',
          'OPEN_SEARCH', 'CLOSE_SEARCH', 'START_SEARCH_INDEX', 'COMMIT_SEARCH_INDEX', 'FAIL_SEARCH_INDEX', 'MARK_PAGE_DIRTY',
          'START_GLOSSARY_MINE', 'FINISH_GLOSSARY_MINE',
          'WORKER_INIT', 'WORKER_PROGRESS', 'WORKER_READY', 'WORKER_RESET', 'UNKNOWN_EVENT',
        ]);
        if (kind === 'BEGIN_DOC_LOAD') {
          if (reader.translating) rdEv = { type: 'CANCEL_ACTIVE' };
          const nSeq = rdEv ? transition(reader, rdEv).navSeq : reader.navSeq;
          ev = { type: 'BEGIN_DOC_LOAD', navSeq: nSeq };
        } else if (kind === 'COMMIT_DOC_LOAD' || kind === 'LOAD_DOC') {
          const d = r.bool(0.65) ? `fdoc-${seed}-${++docSeq}` : (docIds.length > 0 ? r.pick(docIds) : `fdoc-${seed}-${++docSeq}`);
          if (!docIds.includes(d)) docIds.push(d);
          const tok = pickToken(loadStamps.map((x) => x.loadToken), actual.docLoad.loadToken);
          const willCommit = (kind === 'COMMIT_DOC_LOAD'
            ? (actual.docLoad.phase === 'loading' && tok === actual.docLoad.loadToken)
            : (actual.docLoad.phase !== 'loading' || tok === actual.docLoad.loadToken)) && !reader.batchRunning && !reader.exporting;
          if (willCommit) {
            rdEv = { type: 'LOAD_DOC', docId: d, totalPages: r.int(3, 30) };
            const nextRd = transition(reader, rdEv);
            ev = { type: kind, docId: d, loadToken: tok, navSeq: nextRd.navSeq, pageVersion: nextRd.pageVersion };
          } else {
            ev = { type: kind, docId: r.bool(0.9) ? d : '', loadToken: tok, navSeq: reader.navSeq, pageVersion: reader.pageVersion };
          }
        } else if (kind === 'FAIL_DOC_LOAD') {
          ev = { type: 'FAIL_DOC_LOAD', loadToken: pickToken(loadStamps.map((x) => x.loadToken), actual.docLoad.loadToken) };
        } else if (kind === 'COMMIT_OUTLINE') {
          const useCur = r.bool(0.5) && actual.docLoad.docId !== null;
          ev = {
            type: 'COMMIT_OUTLINE',
            loadToken: useCur ? actual.docLoad.loadToken : pickToken(loadStamps.map((x) => x.loadToken), actual.docLoad.loadToken),
            docId: useCur ? actual.docLoad.docId : pickDocId(),
          };
        } else if (kind === 'NAVIGATE') {
          if (reader.docId) {
            rdEv = { type: 'NAVIGATE', page: r.int(1, Math.max(2, reader.totalPages)) };
            ev = { type: 'NAVIGATE', navSeq: transition(reader, rdEv).navSeq };
          } else {
            ev = { type: 'NAVIGATE', navSeq: reader.navSeq };
          }
        } else if (kind === 'START_PAGE_OP') {
          const ph = r.pick(['rendering', 'extracting', 'translating', 'confirming', 'idle', 'bogus']);
          const dId = r.bool(0.75) ? actual.docLoad.docId : pickDocId();
          const mk = r.bool(0.8) ? currentModeKey : r.pick(MODE_KEYS);
          if (ph === 'translating' && reader.docId && !reader.batchRunning && !reader.exporting && actual.docLoad.phase !== 'loading' && dId === actual.docLoad.docId) {
            rdEv = { type: 'START_TRANSLATE', navSeq: reader.navSeq };
          }
          ev = {
            type: 'START_PAGE_OP',
            phase: ph,
            page: r.bool(0.9) ? r.int(1, Math.max(2, reader.totalPages || 4)) : 0,
            docId: dId,
            modeKey: mk,
            navSeq: r.bool(0.85) ? Math.max(reader.navSeq, actual.pageOp.navSeq) : Math.max(0, actual.pageOp.navSeq - 1),
            pageVersion: r.bool(0.85) ? Math.max(reader.pageVersion, actual.pageOp.pageVersion) : Math.max(0, actual.pageOp.pageVersion - 1),
          };
        } else if (kind === 'SET_PAGE_OP_PHASE') {
          ev = {
            type: 'SET_PAGE_OP_PHASE',
            opToken: pickToken(opStamps.map((x) => x.opToken), actual.pageOp.opToken),
            phase: r.pick(['rendering', 'extracting', 'translating', 'confirming', 'idle']),
            modeKey: r.bool(0.5) ? currentModeKey : undefined,
          };
        } else if (kind === 'FINISH_PAGE_OP') {
          if (reader.translating && actual.pageOp.phase === 'translating') {
            rdEv = { type: 'FINISH_TRANSLATE', navSeq: reader.navSeq };
          }
          ev = { type: 'FINISH_PAGE_OP', opToken: r.bool(0.75) ? pickToken(opStamps.map((x) => x.opToken), actual.pageOp.opToken) : undefined };
        } else if (kind === 'CANCEL_PAGE_OP' || kind === 'CANCEL_ACTIVE') {
          rdEv = { type: 'CANCEL_ACTIVE' };
          ev = { type: kind, navSeq: transition(reader, rdEv).navSeq };
        } else if (kind === 'CANCEL_BATCH_OP') {
          if (reader.batchRunning) rdEv = { type: 'CANCEL_BATCH' };
          ev = { type: 'CANCEL_BATCH_OP' };
        } else if (kind === 'TOGGLE_MODE' || kind === 'INVALIDATE_TRANSLATIONS') {
          currentModeKey = r.pick(MODE_KEYS);
          rdEv = { type: 'INVALIDATE_TRANSLATIONS' };
          const nRd = transition(reader, rdEv);
          ev = { type: kind, navSeq: nRd.navSeq, pageVersion: r.bool(0.5) ? nRd.pageVersion : undefined };
        } else if (kind === 'START_BATCH') {
          if (reader.docId && !reader.batchRunning && !reader.exporting && actual.docLoad.phase !== 'loading') {
            rdEv = { type: 'START_BATCH' };
          }
          ev = { type: 'START_BATCH', navSeq: reader.navSeq };
        } else if (kind === 'FINISH_BATCH' || kind === 'CANCEL_BATCH') {
          rdEv = { type: kind };
          ev = { type: kind };
        } else if (kind === 'START_EXPORT') {
          if (reader.docId && !reader.batchRunning && !reader.exporting && actual.docLoad.phase !== 'loading') {
            rdEv = { type: 'START_EXPORT' };
          }
          ev = { type: 'START_EXPORT' };
        } else if (kind === 'FINISH_EXPORT') {
          rdEv = { type: 'FINISH_EXPORT' };
          ev = { type: 'FINISH_EXPORT' };
        } else if (kind === 'START_PREFETCH_TIMER') {
          ev = { type: 'START_PREFETCH_TIMER', page: r.bool(0.9) ? r.int(1, 20) : 0, navSeq: r.bool(0.9) ? reader.navSeq : -1 };
        } else if (kind === 'FIRE_PREFETCH') {
          ev = { type: 'FIRE_PREFETCH', token: pickToken(pfTokens, actual.prefetch.token), navSeq: r.bool(0.6) ? actual.prefetch.navSeq : reader.navSeq };
        } else if (kind === 'FINISH_PREFETCH') {
          ev = { type: 'FINISH_PREFETCH', token: r.bool(0.75) ? pickToken(pfTokens, actual.prefetch.token) : undefined };
        } else if (kind === 'CANCEL_PREFETCH') {
          ev = { type: 'CANCEL_PREFETCH' };
        } else if (kind === 'OPEN_CONFIRM') {
          ev = { type: 'OPEN_CONFIRM', kind: r.pick(['local', 'heron', 'invalid']), navSeq: r.bool(0.8) ? reader.navSeq : undefined };
        } else if (kind === 'RESOLVE_CONFIRM') {
          ev = {
            type: 'RESOLVE_CONFIRM',
            token: pickToken(cgTokens, actual.confirmGate.token),
            accepted: r.bool(0.6),
            nextPhase: r.pick([undefined, 'idle', 'extracting', 'translating', 'bogus']),
            nextModeKey: r.bool(0.4) ? currentModeKey : undefined,
          };
        } else if (kind === 'CANCEL_CONFIRM') {
          ev = { type: 'CANCEL_CONFIRM', token: r.bool(0.7) ? pickToken(cgTokens, actual.confirmGate.token) : undefined };
        } else if (kind === 'MARK_CONFIRMED') {
          ev = { type: 'MARK_CONFIRMED', kind: r.pick(['local', 'heron', 'bogus']) };
        } else if (kind === 'OPEN_SEARCH' || kind === 'CLOSE_SEARCH') {
          ev = { type: kind };
        } else if (kind === 'START_SEARCH_INDEX') {
          ev = { type: 'START_SEARCH_INDEX', docId: r.bool(0.75) ? actual.docLoad.docId : pickDocId(), pageVersion: Math.max(reader.pageVersion, actual.search.pageVersion) };
        } else if (kind === 'COMMIT_SEARCH_INDEX') {
          const st = searchStamps.length > 0 && r.bool(0.45) ? r.pick(searchStamps) : { buildToken: actual.search.buildToken, docId: actual.search.docId, pageVersion: actual.search.pageVersion };
          ev = { type: 'COMMIT_SEARCH_INDEX', buildToken: st.buildToken, docId: st.docId, pageVersion: r.bool(0.7) ? st.pageVersion : undefined };
        } else if (kind === 'FAIL_SEARCH_INDEX') {
          ev = { type: 'FAIL_SEARCH_INDEX', buildToken: pickToken(searchStamps.map((x) => x.buildToken), actual.search.buildToken) };
        } else if (kind === 'MARK_PAGE_DIRTY') {
          ev = { type: 'MARK_PAGE_DIRTY', pageVersion: actual.search.pageVersion + r.pick([0, 1]) };
        } else if (kind === 'START_GLOSSARY_MINE') {
          ev = { type: 'START_GLOSSARY_MINE', docId: r.bool(0.75) ? actual.docLoad.docId : pickDocId() };
        } else if (kind === 'FINISH_GLOSSARY_MINE') {
          const st = gmStamps.length > 0 && r.bool(0.45) ? r.pick(gmStamps) : { token: actual.glossaryMine.token, docId: actual.glossaryMine.docId };
          ev = { type: 'FINISH_GLOSSARY_MINE', token: st.token, docId: r.bool(0.7) ? st.docId : undefined };
        } else if (kind === 'WORKER_INIT' || kind === 'WORKER_READY') {
          ev = { type: kind };
        } else if (kind === 'WORKER_PROGRESS') {
          ev = { type: 'WORKER_PROGRESS', pct: r.pick([-10, 0, 15, 42.5, 88, 100, 140, NaN]), fromNetwork: r.bool(0.5) };
        } else if (kind === 'WORKER_RESET') {
          ev = { type: 'WORKER_RESET', resetLocalConfirm: r.bool(0.5) };
        } else {
          ev = { type: 'UNKNOWN_EVENT', payload: step };
        }
      }

      if (rdEv) reader = transition(reader, rdEv);
      trace.push(ev);

      const beforeSnap = {
        docLoad: { ...actual.docLoad },
        pageOp: { ...actual.pageOp },
        prefetch: { ...actual.prefetch },
        confirmGate: { ...actual.confirmGate },
        search: { ...actual.search },
        glossaryMine: { ...actual.glossaryMine },
        worker: { ...actual.worker },
      };
      const next = appTransition(actual, ev);
      const nextReplay = appTransition(actual, ev);
      const refNext = refStep(ref, ev);
      const stepCtx = { seed, step, ev };

      check(deepEqual(actual, beforeSnap), 'state.app-input-immutable', `appTransition mutated input on ${ev.type}`, stepCtx);
      checkDeepFrozen(next, stepCtx);
      check(deepEqual(next, nextReplay), 'state.app-deterministic', `appTransition non-deterministic on ${ev.type}`, stepCtx);
      check(deepEqual(next, refNext), 'state.app-oracle-parity', `appTransition diverged from reference oracle on ${ev.type}`, { ...stepCtx, got: next, exp: refNext });

      check(
        next.docLoad.loadToken >= actual.docLoad.loadToken &&
        next.pageOp.opToken >= actual.pageOp.opToken &&
        next.pageOp.navSeq >= actual.pageOp.navSeq &&
        next.pageOp.pageVersion >= actual.pageOp.pageVersion &&
        next.prefetch.token >= actual.prefetch.token &&
        next.confirmGate.token >= actual.confirmGate.token &&
        next.search.buildToken >= actual.search.buildToken &&
        next.search.pageVersion >= actual.search.pageVersion &&
        next.glossaryMine.token >= actual.glossaryMine.token,
        'state.app-monotonic-tokens',
        `token or sequence regressed on ${ev.type}`,
        stepCtx
      );

      if (next.docLoad.loadToken !== actual.docLoad.loadToken && next.docLoad.docId) {
        loadStamps.push({ loadToken: next.docLoad.loadToken, docId: next.docLoad.docId });
      }
      if (next.docLoad.phase === 'ready' && (next.docLoad.loadToken !== actual.docLoad.loadToken || next.docLoad.docId !== actual.docLoad.docId)) {
        loadStamps.push({ loadToken: next.docLoad.loadToken, docId: next.docLoad.docId });
      }
      if (next.pageOp.phase !== 'idle' && next.pageOp.opToken !== actual.pageOp.opToken) {
        opStamps.push({
          opToken: next.pageOp.opToken,
          docId: next.pageOp.docId,
          modeKey: next.pageOp.modeKey,
          pageVersion: next.pageOp.pageVersion,
          navSeq: next.pageOp.navSeq,
        });
      }
      if (next.prefetch.token !== actual.prefetch.token) pfTokens.push(next.prefetch.token);
      if (next.confirmGate.token !== actual.confirmGate.token) cgTokens.push(next.confirmGate.token);
      if (next.search.buildToken !== actual.search.buildToken && next.search.docId) {
        searchStamps.push({ buildToken: next.search.buildToken, docId: next.search.docId, pageVersion: next.search.pageVersion });
      }
      if (next.glossaryMine.token !== actual.glossaryMine.token && next.glossaryMine.docId) {
        gmStamps.push({ token: next.glossaryMine.token, docId: next.glossaryMine.docId });
      }

      check(
        shouldKeepWorkerOnCancel(next) === refShouldKeepWorker(next) &&
        canMutateConfig(reader, next) === refCanMutateConfig(reader, next) &&
        activeCancelAction(reader, next) === refActiveCancelAction(reader, next),
        'state.app-guards-oracle-parity',
        `derived guard diverged from reference model at step ${step}`,
        stepCtx
      );

      if (reader.exporting) {
        check(
          activeCancelAction(reader, next) === 'none' && canMutateConfig(reader, next) === false,
          'state.app-export-guard-invariant',
          'exporting must force activeCancelAction=none and canMutateConfig=false',
          stepCtx
        );
      }
      if (next.docLoad.phase === 'loading') {
        check(
          next.pageOp.phase === 'idle' && next.prefetch.phase === 'idle' && next.confirmGate.kind === 'none' &&
          !next.glossaryMine.running && canMutateConfig(reader, next) === false,
          'state.app-loading-clears-work-and-locks-config',
          'loading docLoad failed to clear concurrent sub-machines or lock config',
          stepCtx
        );
      }

      const probeOutlineStamps = [
        { loadToken: next.docLoad.loadToken, docId: next.docLoad.docId },
        ...(loadStamps.length > 0 ? [r.pick(loadStamps)] : []),
      ];
      for (const ls of probeOutlineStamps) {
        check(
          canCommitOutline(next, ls) === refCanCommitOutline(next, ls),
          'state.app-canCommitOutline-oracle',
          `canCommitOutline mismatch at step ${step}`,
          { ...stepCtx, ls }
        );
      }

      const probeOpStamps = [
        { opToken: next.pageOp.opToken, docId: next.pageOp.docId, modeKey: next.pageOp.modeKey, pageVersion: next.pageOp.pageVersion, navSeq: next.pageOp.navSeq },
        ...(opStamps.length > 0 ? [r.pick(opStamps)] : []),
      ];
      for (const os of probeOpStamps) {
        const probeMode = r.bool(0.5) ? currentModeKey : r.pick(MODE_KEYS);
        check(
          canCommitExtract(next, os, probeMode) === refCanCommitExtract(next, os, probeMode),
          'state.app-canCommitExtract-oracle',
          `canCommitExtract mismatch at step ${step}`,
          { ...stepCtx, os, probeMode }
        );
        check(
          shouldAbortPageOp(reader, next, os) === refShouldAbortPageOp(reader, next, os),
          'state.app-shouldAbortPageOp-oracle',
          `shouldAbortPageOp mismatch at step ${step}`,
          { ...stepCtx, os }
        );
      }

      actual = next;
      ref = refNext;
    }

    let replayed = createAppLifecycleState();
    for (const ev of trace) replayed = appTransition(replayed, ev);
    if (!deepEqual(replayed, actual)) {
      const shrunk = await shrinkTrace(trace, (cand) => {
        let s1 = createAppLifecycleState();
        let s2 = createAppLifecycleState();
        for (const ev of cand) {
          s1 = appTransition(s1, ev);
          s2 = refAppTransition(s2, ev);
          if (!deepEqual(s1, s2)) return { failed: true };
        }
        return { failed: false };
      }, { maxAttempts: 120 });
      check(false, 'state.app-full-trace-replay', 'replaying 84-step appTransition trace produced different final state', { seed, minimalTrace: shrunk.steps });
    }
  });

  await runPart(violations, async () => {
    const createTelemetryTracker = stateMod?.createTelemetryTracker;
    const modeCacheKey = stateMod?.modeCacheKey;
    const sanitizeOverrides = stateMod?.sanitizeOverrides;
    const hasVisibleTranslation = stateMod?.hasVisibleTranslation;
    const createPageCache = stateMod?.createPageCache;
    const createReaderState = stateMod?.createReaderState;
    const transition = stateMod?.transition;
    const createAppLifecycleState = stateMod?.createAppLifecycleState;
    const appTransition = stateMod?.appTransition;

    check(
      typeof createTelemetryTracker === 'function' &&
      typeof modeCacheKey === 'function' &&
      typeof sanitizeOverrides === 'function' &&
      typeof hasVisibleTranslation === 'function',
      'state.wave-a-exports',
      'state.js missing createTelemetryTracker, modeCacheKey, sanitizeOverrides, or hasVisibleTranslation',
      { seed }
    );

    const r = createRng('state:wave-a-oracles', seed);

    let tNow = 100;
    const maxSamples = r.int(4, 16);
    const maxStages = r.int(2, 5);
    const maxCounters = r.int(2, 5);
    const maxGauges = r.int(2, 5);
    const tracker = createTelemetryTracker({
      maxSamples,
      maxStages,
      maxCounters,
      maxGauges,
      now: () => tNow,
    });
    const refStages = new Map();
    const refCounters = new Map();
    const refGauges = new Map();
    const refRecent = [];
    const stagePool = Array.from({ length: maxStages + 3 }, (_, i) => `stage_${i}`);
    const counterPool = Array.from({ length: maxCounters + 3 }, (_, i) => `ctr_${i}`);
    const gaugePool = Array.from({ length: maxGauges + 3 }, (_, i) => `g_${i}`);

    const opsCount = r.int(24, 48);
    for (let i = 0; i < opsCount; i++) {
      const kind = r.pick(['record', 'span', 'counter', 'gauge', 'reset']);
      if (kind === 'reset' && i === Math.floor(opsCount / 2)) {
        tracker.reset();
        refStages.clear();
        refCounters.clear();
        refGauges.clear();
        refRecent.length = 0;
        recordCoverage('state.telemetry.reset');
        continue;
      }
      if (kind === 'record' || kind === 'span') {
        const name = r.pick(stagePool);
        let dur;
        if (kind === 'record') {
          dur = +r.float(0.1, 250).toFixed(2);
          tNow += r.int(1, 25);
          tracker.recordStage(name, dur, { idx: i });
        } else {
          const sp = tracker.startSpan(name, { idx: i });
          const adv = r.int(0, 120);
          tNow += adv;
          dur = adv;
          const ended1 = sp.end({ ok: true });
          const ended2 = sp.end({ ok: false });
          check(
            deepEqual(ended1, ended2),
            'state.telemetry-span-end-idempotent',
            'startSpan().end() must be idempotent on repeat calls',
            { seed, i, ended1, ended2 }
          );
        }
        if (!refStages.has(name)) {
          if (refStages.size >= maxStages) {
            refStages.delete(refStages.keys().next().value);
          }
          refStages.set(name, { count: 0, totalMs: 0, minMs: Infinity, maxMs: 0, lastMs: 0, ring: [] });
        }
        const b = refStages.get(name);
        b.count++;
        b.totalMs += dur;
        if (dur < b.minMs) b.minMs = dur;
        if (dur > b.maxMs) b.maxMs = dur;
        b.lastMs = dur;
        b.ring.push(dur);
        if (b.ring.length > maxSamples) b.ring.shift();
        refRecent.push({ stage: name, durationMs: dur });
        if (refRecent.length > maxSamples) refRecent.shift();
      } else if (kind === 'counter') {
        const cName = r.pick(counterPool);
        const delta = r.int(1, 5);
        tracker.incCounter(cName, delta);
        if (!refCounters.has(cName) && refCounters.size >= maxCounters) {
          refCounters.delete(refCounters.keys().next().value);
        }
        refCounters.set(cName, (refCounters.get(cName) || 0) + delta);
      } else if (kind === 'gauge') {
        const gName = r.pick(gaugePool);
        const val = r.int(0, 100);
        tracker.setGauge(gName, val);
        if (!refGauges.has(gName) && refGauges.size >= maxGauges) {
          refGauges.delete(refGauges.keys().next().value);
        }
        refGauges.set(gName, val);
      }
    }
    const snap = tracker.snapshot();
    recordCoverage('state.telemetry.snapshot');
    check(
      Object.keys(snap.stages).length === refStages.size &&
      Object.keys(snap.stages).length <= maxStages &&
      Object.keys(snap.counters).length === refCounters.size &&
      Object.keys(snap.counters).length <= maxCounters &&
      Object.keys(snap.gauges).length === refGauges.size &&
      Object.keys(snap.gauges).length <= maxGauges &&
      snap.recentSpans.length === refRecent.length &&
      snap.recentSpans.length <= maxSamples,
      'state.telemetry-bounds',
      `telemetry snapshot bounds diverged from oracle`,
      { seed, snapCounts: { s: Object.keys(snap.stages).length, c: Object.keys(snap.counters).length, g: Object.keys(snap.gauges).length, r: snap.recentSpans.length } }
    );
    for (const [name, b] of refStages) {
      const got = snap.stages[name];
      const sorted = [...b.ring].sort((a, c) => a - c);
      const p95Idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * 0.95) - 1));
      const expP95 = sorted[p95Idx];
      const expAvg = b.totalMs / b.count;
      check(
        Boolean(got) &&
        got.count === b.count &&
        Math.abs(got.totalMs - b.totalMs) <= 1e-6 &&
        Math.abs(got.minMs - b.minMs) <= 1e-9 &&
        Math.abs(got.maxMs - b.maxMs) <= 1e-9 &&
        Math.abs(got.lastMs - b.lastMs) <= 1e-9 &&
        Math.abs(got.p95Ms - expP95) <= 1e-9 &&
        Math.abs(got.avgMs - expAvg) <= 1e-6,
        'state.telemetry-p95-oracle',
        `telemetry stage "${name}" diverged from oracle`,
        { seed, name, got, exp: { count: b.count, totalMs: b.totalMs, minMs: b.minMs, maxMs: b.maxMs, p95Ms: expP95, avgMs: expAvg } }
      );
    }

    const forceOcr = r.bool(0.5);
    const preserveTechnical = r.bool(0.5);
    const deepLayout = r.bool(0.5);
    const ocrLang = r.pick(['fr', 'en', 'de', 'ja', 'zh', 'ar']);
    const rev = r.pick(['v8', 'v9']);
    const mk1 = modeCacheKey({ ocrLang, forceOcr, preserveTechnical, deepLayout, rev });
    const mk2 = modeCacheKey({ ocrLang, forceOcr, preserveTechnical, deepLayout, rev });
    const expMk = `${forceOcr ? 'ocr' : 'auto'}-${ocrLang}-${preserveTechnical ? 'tech1' : 'tech0'}-${deepLayout ? 'dl1' : 'dl0'}-${rev}`;
    recordCoverage('state.modeCacheKey');
    check(
      mk1 === expMk && mk1 === mk2,
      'state.modeCacheKey-exact',
      `modeCacheKey returned ${JSON.stringify(mk1)}, expected ${JSON.stringify(expMk)}`,
      { seed, mk1, expMk }
    );

    const rawOverrides = JSON.parse(`{"edited":{"1:0":"ok text","__proto__":"evil","constructor":"evil","prototype":"evil","2:1":"${'x'.repeat(80)}"},"hidden":{"1:2":true,"__proto__":true,"constructor":true,"3:0":false}}`);
    const cleanOv = sanitizeOverrides(rawOverrides, { maxEntries: 10, maxTextLength: 32 });
    recordCoverage('state.sanitizeOverrides-proto-safe');
    check(
      cleanOv.edited['1:0'] === 'ok text' &&
      !Object.prototype.hasOwnProperty.call(cleanOv.edited, '__proto__') &&
      !Object.prototype.hasOwnProperty.call(cleanOv.edited, 'constructor') &&
      !Object.prototype.hasOwnProperty.call(cleanOv.edited, 'prototype') &&
      cleanOv.edited['2:1'].length <= 32 &&
      cleanOv.hidden['1:2'] === true &&
      !Object.prototype.hasOwnProperty.call(cleanOv.hidden, '__proto__') &&
      !Object.prototype.hasOwnProperty.call(cleanOv.hidden, 'constructor') &&
      cleanOv.hidden['3:0'] === undefined &&
      Object.prototype.evil === undefined,
      'state.sanitizeOverrides-proto-and-bounds',
      `sanitizeOverrides failed prototype-pollution or length bound checks`,
      { seed, cleanOv }
    );

    const visBlocks = [
      { id: 0, tr: '   ', preserve: false, hidden: false },
      { id: 1, tr: 'Hidden text', preserve: false, hidden: true },
      { id: 2, tr: 'Preserved eq', preserve: true, hidden: false },
    ];
    const hasVisFalse = hasVisibleTranslation(visBlocks);
    const hasVisTrue = hasVisibleTranslation([...visBlocks, { id: 3, tr: 'Visible', preserve: false, hidden: false }]);
    recordCoverage('state.hasVisibleTranslation');
    check(
      hasVisFalse === false && hasVisTrue === true && hasVisibleTranslation([]) === false,
      'state.hasVisibleTranslation-oracle',
      `hasVisibleTranslation returned false=${hasVisFalse} true=${hasVisTrue}`,
      { seed, hasVisFalse, hasVisTrue }
    );

    const pc = createPageCache(4);
    pc.set('p1', 'v1');
    pc.set('p2', 'v2');
    pc.set('p3', 'v3');
    const statsBefore = pc.stats();
    const peeked = pc.peek('p1');
    const peekMiss = pc.peek('missing');
    const entsBefore = pc.entries();
    const statsAfter = pc.stats();
    pc.set('p4', 'v4');
    pc.set('p5', 'v5');
    recordCoverage('state.pageCache.peek-and-entries');
    check(
      peeked === 'v1' && peekMiss === undefined &&
      deepEqual(statsBefore, statsAfter) &&
      deepEqual(entsBefore, [['p1', 'v1'], ['p2', 'v2'], ['p3', 'v3']]) &&
      pc.has('p1') === false && pc.has('p2') === true,
      'state.pageCache-peek-entries-non-mutating',
      'pageCache.peek() or entries() mutated LRU order or stats',
      { seed, peeked, peekMiss, entsBefore, statsBefore, statsAfter }
    );

    const rInit = createReaderState();
    const aInit = createAppLifecycleState();
    const rNoop = transition(rInit, { type: 'BOGUS_UNKNOWN_EVENT' });
    const aNoop = appTransition(aInit, { type: 'BOGUS_UNKNOWN_EVENT' });
    let rStrictErr = null;
    try { transition(rInit, { type: 'BOGUS_UNKNOWN_EVENT' }, { strict: true }); } catch (e) { rStrictErr = e; }
    let aStrictErr = null;
    try { appTransition(aInit, { type: 'BOGUS_UNKNOWN_EVENT' }, { strict: true }); } catch (e) { aStrictErr = e; }
    recordCoverage('state.strict-transition-throw');
    check(
      rNoop === rInit && aNoop === aInit &&
      rStrictErr instanceof Error && rStrictErr.isInvariant === true &&
      aStrictErr instanceof Error && aStrictErr.isInvariant === true,
      'state.strict-unknown-event-fail-fast',
      'strict:true transition/appTransition did not fail-fast with isInvariant=true',
      { seed, rStrict: rStrictErr?.message, aStrict: aStrictErr?.message }
    );
  });

  await runPart(violations, async () => {
    const {
      VALID_APP_EVENTS,
      createUnifiedAppState,
      isUnifiedAppState,
      deriveReaderState,
      assertAppLifecycleInvariants,
      appTransition,
      canLoadDoc,
      canStartBatch,
      canStartExport,
      canCancelExport,
      isExportActive,
      isExportCurrent,
      isNavCurrent,
      canMutateConfig,
      shouldAbortPageOp,
      activeCancelAction,
      deriveTransitionEffects,
      planNextAppAction,
      createOrchestrationReducer,
    } = stateMod || {};

    check(
      VALID_APP_EVENTS instanceof Set && VALID_APP_EVENTS.size === 52 &&
      typeof createUnifiedAppState === 'function' &&
      typeof isUnifiedAppState === 'function' &&
      typeof deriveReaderState === 'function' &&
      typeof assertAppLifecycleInvariants === 'function' &&
      typeof canCancelExport === 'function' &&
      typeof isExportActive === 'function' &&
      typeof isExportCurrent === 'function' &&
      typeof deriveTransitionEffects === 'function' &&
      typeof planNextAppAction === 'function' &&
      typeof createOrchestrationReducer === 'function',
      'state.unified-orchestration-exports',
      `missing unified orchestration exports or VALID_APP_EVENTS.size=${VALID_APP_EVENTS?.size} (expected 52)`,
      { seed, eventCount: VALID_APP_EVENTS?.size }
    );

    const ALLOWED_PLAN_KINDS = new Set([
      'load_doc', 'abort_export', 'run_export', 'await_confirm', 'abort_batch',
      'open_confirm', 'extract_page', 'translate_page', 'start_batch_page',
      'finish_batch', 'render_page', 'probe_cached_pages', 'build_outline',
      'start_translate', 'run_prefetch', 'fire_prefetch', 'schedule_prefetch', 'idle',
    ]);
    const ALLOWED_EFFECT_TYPES = new Set([
      'ABORT_CONFIRM', 'CLEANUP_PREFETCH', 'ABORT_PAGE_OP', 'ABORT_EXPORT',
      'ABORT_SEARCH_INDEX', 'ABORT_GLOSSARY_MINE',
    ]);

    const r = createRng('state:unified-orchestration', seed);
    const maxHistory = r.int(8, 32);
    const docPool = [`doc-a-${seed}`, `doc-b-${seed}`, `doc-c-${seed}`];
    const modePool = ['overlay|fr|en|dl0', 'overlay|fr|ja|dl1', 'side|de|en|dl0'];
    const allEventsArr = [...VALID_APP_EVENTS];

    const verifyStep = (prev, next, reader, effects, nextAction, ev, ctx, reducer, stepIdx) => {
      if (!isUnifiedAppState(next)) {
        return { failed: true, violation: { invariant: 'state.unified-shape', message: `non-unified state at step ${stepIdx} (${ev.type})` } };
      }
      assertAppLifecycleInvariants(prev, next);
      const derived = deriveReaderState(next);
      if (!deepEqual(derived, reader)) {
        return { failed: true, violation: { invariant: 'state.deriveReaderState-parity', message: `deriveReaderState mismatch at step ${stepIdx}` } };
      }
      const ex = next.exportOp;
      const se = next.session;
      const expActive = ex.phase !== 'idle';
      if (
        isExportActive(next) !== expActive ||
        canCancelExport(next) !== (ex.phase === 'running') ||
        reader.exporting !== expActive ||
        reader.exportCancelRequested !== (ex.phase === 'cancelling') ||
        reader.exportPhase !== ex.phase ||
        reader.exportSeq !== ex.exportSeq ||
        reader.hasTranslatedPages !== (se.translatedPages.length > 0)
      ) {
        return { failed: true, violation: { invariant: 'state.unified-export-guards', message: `export guard mismatch at step ${stepIdx} (phase=${ex.phase})` } };
      }
      if (expActive) {
        if (
          canLoadDoc(next) !== false ||
          canStartBatch(next) !== false ||
          canStartExport(next) !== false ||
          canMutateConfig(next) !== false ||
          se.batchRunning !== false ||
          se.translating !== false ||
          next.pageOp.phase !== 'idle' ||
          next.prefetch.phase !== 'idle' ||
          next.confirmGate.kind !== 'none' ||
          next.glossaryMine.running !== false
        ) {
          return { failed: true, violation: { invariant: 'state.unified-export-mutex', message: `export mutual exclusion broken at step ${stepIdx} (${ev.type})` } };
        }
      }
      const cancelAct = activeCancelAction(next);
      const expectedCancel = ex.phase === 'running'
        ? 'export'
        : (ex.phase === 'cancelling'
          ? 'none'
          : (se.batchRunning
            ? 'batch'
            : ((se.translating || next.pageOp.phase !== 'idle' || next.confirmGate.kind !== 'none') ? 'page' : 'none')));
      if (cancelAct !== expectedCancel) {
        return { failed: true, violation: { invariant: 'state.unified-activeCancelAction', message: `activeCancelAction got "${cancelAct}", expected "${expectedCancel}" at step ${stepIdx}` } };
      }
      const pureEffects = deriveTransitionEffects(prev, next, ev);
      if (!deepEqual(pureEffects, effects) || !effects.every((e) => ALLOWED_EFFECT_TYPES.has(e.type))) {
        return { failed: true, violation: { invariant: 'state.deriveTransitionEffects-valid', message: `deriveTransitionEffects mismatch at step ${stepIdx}` } };
      }
      if (prev.exportOp.phase === 'running' && next.exportOp.phase === 'cancelling') {
        if (!effects.some((e) => e.type === 'ABORT_EXPORT' && e.exportSeq === next.exportOp.exportSeq)) {
          return { failed: true, violation: { invariant: 'state.export-cancel-emits-abort-effect', message: `missing ABORT_EXPORT effect at step ${stepIdx}` } };
        }
      }
      const purePlan = planNextAppAction(next, ctx);
      if (!deepEqual(purePlan, nextAction) || !ALLOWED_PLAN_KINDS.has(nextAction.kind)) {
        return { failed: true, violation: { invariant: 'state.planNextAppAction-valid', message: `invalid planNextAppAction "${nextAction?.kind}" at step ${stepIdx}` } };
      }
      if (next.docLoad.phase === 'loading' && nextAction.kind !== 'load_doc') {
        return { failed: true, violation: { invariant: 'state.plan-priority-doc-load', message: `expected load_doc priority, got ${nextAction.kind}` } };
      }
      if (next.docLoad.phase === 'ready' && ex.phase === 'cancelling' && nextAction.kind !== 'abort_export') {
        return { failed: true, violation: { invariant: 'state.plan-priority-abort-export', message: `expected abort_export priority, got ${nextAction.kind}` } };
      }
      if (next.docLoad.phase === 'ready' && ex.phase === 'running' && nextAction.kind !== 'run_export') {
        return { failed: true, violation: { invariant: 'state.plan-priority-run-export', message: `expected run_export priority, got ${nextAction.kind}` } };
      }
      if (isNavCurrent(next, next.pageOp.navSeq) !== true || isNavCurrent(next, next.pageOp.navSeq + 1) !== false) {
        return { failed: true, violation: { invariant: 'state.unified-isNavCurrent', message: `isNavCurrent mismatch at step ${stepIdx}` } };
      }
      if (ex.phase === 'running') {
        if (
          !isExportCurrent(next, ex.exportSeq) ||
          isExportCurrent(next, ex.exportSeq - 1) ||
          !reducer.canCommit('export', { exportSeq: ex.exportSeq, exportId: ex.exportId, docId: ex.docId }) ||
          reducer.canCommit('export', { exportSeq: ex.exportSeq - 1, exportId: 'stale-id' })
        ) {
          return { failed: true, violation: { invariant: 'state.canCommit-export', message: `canCommit('export') failed at step ${stepIdx}` } };
        }
      } else if (ex.phase === 'cancelling') {
        if (reducer.canCommit('export', { exportSeq: ex.exportSeq, exportId: ex.exportId })) {
          return { failed: true, violation: { invariant: 'state.canCommit-export-cancelling', message: `canCommit('export') allowed commit during cancelling at step ${stepIdx}` } };
        }
      }
      if (next.pageOp.phase !== 'idle') {
        const liveStamp = {
          opToken: next.pageOp.opToken,
          docId: next.pageOp.docId,
          modeKey: next.pageOp.modeKey,
          pageVersion: next.pageOp.pageVersion,
          navSeq: next.pageOp.navSeq,
        };
        const staleStamp = { ...liveStamp, opToken: next.pageOp.opToken + 99 };
        if (shouldAbortPageOp(next, liveStamp) !== false || shouldAbortPageOp(next, staleStamp) !== true) {
          return { failed: true, violation: { invariant: 'state.unified-shouldAbortPageOp', message: `shouldAbortPageOp failed at step ${stepIdx}` } };
        }
        if (reducer.canCommit('pageOp', liveStamp) !== true || reducer.canCommit('pageOp', staleStamp) !== false) {
          return { failed: true, violation: { invariant: 'state.canCommit-pageOp', message: `canCommit('pageOp') failed at step ${stepIdx}` } };
        }
      }
      if (next.docLoad.phase === 'ready') {
        const outLive = { docId: next.docLoad.docId, loadToken: next.docLoad.loadToken };
        const outStale = { docId: next.docLoad.docId, loadToken: next.docLoad.loadToken + 5 };
        if (reducer.canCommit('outline', outLive) !== true || reducer.canCommit('outline', outStale) !== false) {
          return { failed: true, violation: { invariant: 'state.canCommit-outline', message: `canCommit('outline') failed at step ${stepIdx}` } };
        }
      }
      if (next.prefetch.phase === 'running') {
        const pfLive = { token: next.prefetch.token, docId: next.docLoad.docId, pageVersion: next.pageOp.pageVersion, navSeq: next.pageOp.navSeq };
        const pfStale = { ...pfLive, token: next.prefetch.token + 7 };
        if (reducer.canCommit('prefetch', pfLive) !== true || reducer.canCommit('prefetch', pfStale) !== false) {
          return { failed: true, violation: { invariant: 'state.canCommit-prefetch', message: `canCommit('prefetch') failed at step ${stepIdx}` } };
        }
      }
      if (next.search.phase === 'indexing') {
        const srLive = { buildToken: next.search.buildToken, docId: next.search.docId, pageVersion: next.search.pageVersion };
        const srStale = { ...srLive, buildToken: next.search.buildToken + 3 };
        if (reducer.canCommit('search', srLive) !== true || reducer.canCommit('search', srStale) !== false) {
          return { failed: true, violation: { invariant: 'state.canCommit-search', message: `canCommit('search') failed at step ${stepIdx}` } };
        }
      }
      if (next.glossaryMine.running) {
        const gmLive = { token: next.glossaryMine.token, docId: next.glossaryMine.docId };
        const gmStale = { ...gmLive, token: next.glossaryMine.token + 3 };
        if (reducer.canCommit('glossaryMine', gmLive) !== true || reducer.canCommit('glossaryMine', gmStale) !== false) {
          return { failed: true, violation: { invariant: 'state.canCommit-glossaryMine', message: `canCommit('glossaryMine') failed at step ${stepIdx}` } };
        }
      }
      if (reducer.snapshot().history.length > maxHistory) {
        return { failed: true, violation: { invariant: 'state.orchestration-history-cap', message: `history exceeded maxHistory=${maxHistory}` } };
      }
      return { failed: false };
    };

    const makeEventForType = (type, st, seqTracker) => {
      const dl = st.docLoad;
      const po = st.pageOp;
      const pf = st.prefetch;
      const cg = st.confirmGate;
      const sr = st.search;
      const gm = st.glossaryMine;
      const ex = st.exportOp;
      const se = st.session;
      const docId = dl.docId || r.pick(docPool);
      const totalPages = se.totalPages || r.int(3, 12);
      const page = r.int(1, Math.max(1, totalPages));
      const modeKey = r.pick(modePool);

      switch (type) {
        case 'BEGIN_DOC_LOAD': return { type, loadToken: dl.loadToken + 1 };
        case 'COMMIT_DOC_LOAD': return { type, loadToken: r.bool(0.8) ? dl.loadToken : dl.loadToken + 1, docId: r.pick(docPool), totalPages: r.int(3, 12), initialPage: r.int(1, 3) };
        case 'LOAD_DOC': return { type, docId: r.pick(docPool), totalPages: r.int(3, 12), initialPage: 1 };
        case 'FAIL_DOC_LOAD': return { type, loadToken: r.bool(0.8) ? dl.loadToken : dl.loadToken + 1, error: 'load-err' };
        case 'COMMIT_OUTLINE': return { type, docId, loadToken: r.bool(0.8) ? dl.loadToken : dl.loadToken + 1 };
        case 'NAVIGATE': return { type, page };
        case 'START_PAGE_OP': return { type, page, modeKey, phase: r.pick(['rendering', 'extracting', 'translating']), translating: r.bool(0.5) };
        case 'SET_PAGE_OP_PHASE': return { type, opToken: r.bool(0.8) ? po.opToken : po.opToken + 1, phase: r.pick(['extracting', 'translating']) };
        case 'FINISH_PAGE_OP': return { type, opToken: r.bool(0.8) ? po.opToken : po.opToken + 1, advanceBatch: r.bool(0.5) };
        case 'CANCEL_PAGE_OP': return { type };
        case 'CANCEL_BATCH_OP': return { type };
        case 'CANCEL_ACTIVE': return { type };
        case 'TOGGLE_MODE': return { type, clearEdits: r.bool(0.3) };
        case 'INVALIDATE_TRANSLATIONS': return { type, clearEdits: r.bool(0.3) };
        case 'INVALIDATE': return { type };
        case 'START_BATCH': return { type, from: 1, to: Math.min(totalPages, 3) };
        case 'FINISH_BATCH': return { type };
        case 'CANCEL_BATCH': return { type };
        case 'START_EXPORT': return { type, mode: r.pick(['overlay', 'spread']) };
        case 'FINISH_EXPORT': return { type };
        case 'START_TRANSLATE': return { type, navSeq: r.bool(0.8) ? po.navSeq : po.navSeq + 1, modeKey: r.bool(0.5) ? modeKey : undefined, page };
        case 'FINISH_TRANSLATE': return { type, navSeq: r.bool(0.8) ? po.navSeq : po.navSeq + 1 };
        case 'EXPORT_START': {
          const stale = r.bool(0.25) && ex.exportSeq > 0;
          const nextSeq = stale ? ex.exportSeq : Math.max(ex.exportSeq + 1, ++seqTracker.exportSeq);
          return { type, mode: r.pick(['overlay', 'spread']), exportSeq: nextSeq, exportId: `exp-${nextSeq}`, totalPages };
        }
        case 'EXPORT_PROGRESS': {
          const stale = r.bool(0.25);
          const seq = stale ? Math.max(0, ex.exportSeq - 1) : ex.exportSeq;
          return { type, exportSeq: seq, exportId: stale ? 'exp-stale' : ex.exportId, completedPages: Math.min(ex.totalPages, ex.completedPages + 1), totalPages: ex.totalPages };
        }
        case 'EXPORT_CANCEL': {
          const stale = r.bool(0.2);
          return stale ? { type, exportSeq: Math.max(0, ex.exportSeq - 1), exportId: 'exp-stale' } : { type, exportSeq: ex.exportSeq, exportId: ex.exportId };
        }
        case 'EXPORT_DONE': {
          const stale = r.bool(0.25);
          return { type, exportSeq: stale ? Math.max(0, ex.exportSeq - 1) : ex.exportSeq, exportId: stale ? 'exp-stale' : ex.exportId };
        }
        case 'EXPORT_ERROR': {
          const stale = r.bool(0.25);
          return { type, exportSeq: stale ? Math.max(0, ex.exportSeq - 1) : ex.exportSeq, exportId: stale ? 'exp-stale' : ex.exportId, error: `exp-fail-${seed}` };
        }
        case 'EXPORT_CANCELLED': {
          const stale = r.bool(0.25);
          return { type, exportSeq: stale ? Math.max(0, ex.exportSeq - 1) : ex.exportSeq, exportId: stale ? 'exp-stale' : ex.exportId };
        }
        case 'SET_BLOCK_OVERRIDE': return { type, page, blockId: r.int(1, 5), patch: r.bool(0.5) ? { text: `ed-${seed}-${page}` } : { hidden: r.bool(0.5) } };
        case 'SET_OVERRIDES': return { type, overrides: { edited: { [`${page}:1`]: `ov-${seed}` }, hidden: { [`${page}:2`]: true } } };
        case 'SET_PAGE_TRANSLATED': return { type, page, translated: r.bool(0.75), docId: r.bool(0.8) ? docId : 'stale-doc', pageVersion: r.bool(0.8) ? po.pageVersion : po.pageVersion + 1 };
        case 'CLEAR_TRANSLATED_PAGES': return { type };
        case 'START_PREFETCH_TIMER': return { type, page: Math.min(totalPages, se.currentPage + 1), navSeq: po.navSeq };
        case 'FIRE_PREFETCH': return { type, token: r.bool(0.8) ? pf.token : pf.token + 1, navSeq: po.navSeq };
        case 'FINISH_PREFETCH': return { type, token: r.bool(0.8) ? pf.token : pf.token + 1 };
        case 'CANCEL_PREFETCH': return { type };
        case 'OPEN_CONFIRM': return { type, kind: r.pick(['local', 'heron']), navSeq: po.navSeq };
        case 'RESOLVE_CONFIRM': return { type, token: r.bool(0.8) ? cg.token : cg.token + 1, accepted: r.bool(0.5) };
        case 'CANCEL_CONFIRM': return { type };
        case 'MARK_CONFIRMED': return { type, kind: r.pick(['local', 'heron']), confirmed: true };
        case 'OPEN_SEARCH': return { type };
        case 'CLOSE_SEARCH': return { type };
        case 'START_SEARCH_INDEX': return { type, docId, pageVersion: po.pageVersion };
        case 'COMMIT_SEARCH_INDEX': return { type, buildToken: r.bool(0.8) ? sr.buildToken : sr.buildToken + 1, docId, pageVersion: po.pageVersion };
        case 'FAIL_SEARCH_INDEX': return { type, buildToken: r.bool(0.8) ? sr.buildToken : sr.buildToken + 1 };
        case 'MARK_PAGE_DIRTY': return { type };
        case 'START_GLOSSARY_MINE': return { type, docId };
        case 'FINISH_GLOSSARY_MINE': return { type, token: r.bool(0.8) ? gm.token : gm.token + 1 };
        case 'WORKER_INIT': return { type };
        case 'WORKER_PROGRESS': return { type, pct: r.int(1, 99) };
        case 'WORKER_READY': return { type };
        case 'WORKER_RESET': return { type };
        default: return { type };
      }
    };

    const executeUnifiedSteps = (steps) => {
      const red = createOrchestrationReducer({ maxHistory });
      for (let i = 0; i < steps.length; i++) {
        const { event, ctx } = steps[i];
        const res = red.dispatch(event, ctx);
        const v = verifyStep(res.prev, res.state, res.reader, res.effects, res.nextAction, event, ctx, red, i);
        if (v.failed) return v;
      }
      return { failed: false, finalState: red.getState(), snapshot: red.snapshot() };
    };

    const red = createOrchestrationReducer({ maxHistory });
    const traceSteps = [];
    const seqTracker = { exportSeq: 0 };
    const scriptedPrefix = [
      'LOAD_DOC',
      'SET_BLOCK_OVERRIDE',
      'SET_PAGE_TRANSLATED',
      'START_PAGE_OP',
      'EXPORT_START',
      'NAVIGATE',
      'START_BATCH',
      'SET_BLOCK_OVERRIDE',
      'EXPORT_PROGRESS',
      'EXPORT_CANCEL',
      'EXPORT_DONE',
      'EXPORT_CANCELLED',
      'EXPORT_START',
      'EXPORT_PROGRESS',
      'EXPORT_DONE',
      'EXPORT_START',
      'EXPORT_ERROR',
    ];
    const remainingTypes = r.shuffle(allEventsArr);
    const planTypes = [...scriptedPrefix, ...remainingTypes];

    for (let i = 0; i < planTypes.length; i++) {
      const type = planTypes[i];
      const st = red.getState();
      let event;
      if (i === 4) {
        seqTracker.exportSeq = st.exportOp.exportSeq + 1;
        event = { type: 'EXPORT_START', mode: 'overlay', exportSeq: seqTracker.exportSeq, exportId: `exp-${seqTracker.exportSeq}`, totalPages: st.session.totalPages };
      } else if (i === 8) {
        event = { type: 'EXPORT_PROGRESS', exportSeq: st.exportOp.exportSeq, exportId: st.exportOp.exportId, completedPages: 1, totalPages: st.exportOp.totalPages };
      } else if (i === 9) {
        event = { type: 'EXPORT_CANCEL', exportSeq: st.exportOp.exportSeq, exportId: st.exportOp.exportId };
      } else if (i === 10) {
        event = { type: 'EXPORT_DONE', exportSeq: st.exportOp.exportSeq, exportId: st.exportOp.exportId };
      } else if (i === 11) {
        event = { type: 'EXPORT_CANCELLED', exportSeq: st.exportOp.exportSeq, exportId: st.exportOp.exportId };
      } else if (i === 12) {
        seqTracker.exportSeq = st.exportOp.exportSeq + 1;
        event = { type: 'EXPORT_START', mode: 'spread', exportSeq: seqTracker.exportSeq, exportId: `exp-${seqTracker.exportSeq}`, totalPages: st.session.totalPages };
      } else if (i === 13) {
        event = { type: 'EXPORT_PROGRESS', exportSeq: st.exportOp.exportSeq, exportId: st.exportOp.exportId, completedPages: 1, totalPages: st.exportOp.totalPages };
      } else if (i === 14) {
        event = { type: 'EXPORT_DONE', exportSeq: st.exportOp.exportSeq, exportId: st.exportOp.exportId };
      } else if (i === 15) {
        seqTracker.exportSeq = st.exportOp.exportSeq + 1;
        event = { type: 'EXPORT_START', mode: 'overlay', exportSeq: seqTracker.exportSeq, exportId: `exp-${seqTracker.exportSeq}`, totalPages: st.session.totalPages };
      } else if (i === 16) {
        event = { type: 'EXPORT_ERROR', exportSeq: st.exportOp.exportSeq, exportId: st.exportOp.exportId, error: `io-err-${seed}` };
      } else {
        event = makeEventForType(type, st, seqTracker);
      }
      const ctx = {
        modeKey: modePool[i % modePool.length],
        needsCacheProbe: r.bool(0.25),
        cacheProbed: r.bool(0.5),
        needsOutline: r.bool(0.3),
        autoTranslate: r.bool(0.4),
        autoTranslateTried: r.bool(0.5),
        prefetchEnabled: r.bool(0.5),
        needsHeronConfirm: r.bool(0.2),
        needsLocalConfirm: r.bool(0.2),
      };
      traceSteps.push({ event, ctx });
      const res = red.dispatch(event, ctx);
      const checkRes = verifyStep(res.prev, res.state, res.reader, res.effects, res.nextAction, event, ctx, red, i);
      if (checkRes.failed) {
        const shrunk = await shrinkTrace(traceSteps, (cand) => executeUnifiedSteps(cand), { maxAttempts: 120 });
        check(
          false,
          checkRes.violation.invariant,
          checkRes.violation.message,
          { seed, step: i, minimalSteps: shrunk.steps.map((s) => s.event) }
        );
      }
      if (i === 5 || i === 6 || i === 7) {
        check(
          res.changed === false && res.state.exportOp.phase === 'running',
          'state.unified-export-blocks-mutations',
          `${event.type} mutated state while exportOp was running`,
          { seed, event }
        );
        recordCoverage('state.unified-export-mutex');
      }
      if (i === 10) {
        check(
          res.changed === false && res.state.exportOp.phase === 'cancelling',
          'state.unified-export-done-blocked-while-cancelling',
          'EXPORT_DONE succeeded while exportOp was cancelling',
          { seed }
        );
      }
      if (i === 11) {
        check(
          res.state.exportOp.phase === 'idle' && res.state.exportOp.lastOutcome === 'cancelled',
          'state.unified-export-cancelled-outcome',
          `EXPORT_CANCELLED failed to settle idle/cancelled: ${JSON.stringify(res.state.exportOp)}`,
          { seed }
        );
        recordCoverage('state.unified-export-cancel');
      }
      if (i === 14) {
        check(
          res.state.exportOp.phase === 'idle' && res.state.exportOp.lastOutcome === 'done',
          'state.unified-export-done-outcome',
          `EXPORT_DONE failed to settle idle/done: ${JSON.stringify(res.state.exportOp)}`,
          { seed }
        );
        recordCoverage('state.unified-export-done');
      }
      if (i === 16) {
        check(
          res.state.exportOp.phase === 'idle' && res.state.exportOp.lastOutcome === 'error' && res.state.exportOp.lastError === `io-err-${seed}`,
          'state.unified-export-error-outcome',
          `EXPORT_ERROR failed to settle idle/error: ${JSON.stringify(res.state.exportOp)}`,
          { seed }
        );
        recordCoverage('state.unified-export-error');
      }
    }

    const replay = executeUnifiedSteps(traceSteps);
    check(
      !replay.failed && deepEqual(replay.finalState, red.getState()),
      'state.unified-trace-deterministic-replay',
      'replaying unified orchestration trace diverged',
      { seed }
    );

    const staleRed = createOrchestrationReducer();
    staleRed.dispatch({ type: 'LOAD_DOC', docId: `doc-stale-${seed}`, totalPages: 5, initialPage: 1 });
    const sStart1 = staleRed.dispatch({ type: 'EXPORT_START', exportSeq: 3, exportId: 'exp-3', mode: 'overlay', totalPages: 5 });
    const sBadStart = staleRed.dispatch({ type: 'EXPORT_START', exportSeq: 2, exportId: 'exp-2', mode: 'overlay', totalPages: 5 });
    const sBadProg = staleRed.dispatch({ type: 'EXPORT_PROGRESS', exportSeq: 2, exportId: 'exp-2', completedPages: 1, totalPages: 5 });
    const sBadDone = staleRed.dispatch({ type: 'EXPORT_DONE', exportSeq: 2, exportId: 'exp-2' });
    const sGoodDone = staleRed.dispatch({ type: 'EXPORT_DONE', exportSeq: 3, exportId: 'exp-3' });
    const sNonMonoStart = staleRed.dispatch({ type: 'EXPORT_START', exportSeq: 3, exportId: 'exp-3-dup', mode: 'overlay', totalPages: 5 });
    const sOv = staleRed.dispatch({ type: 'SET_BLOCK_OVERRIDE', page: 2, blockId: 7, patch: { text: `ov-${seed}` } });
    const sTrGood = staleRed.dispatch({ type: 'SET_PAGE_TRANSLATED', pages: [4, 2, 2, 1], translated: true, docId: `doc-stale-${seed}`, pageVersion: sOv.state.pageOp.pageVersion });
    const sTrStale = staleRed.dispatch({ type: 'SET_PAGE_TRANSLATED', page: 5, translated: true, docId: 'wrong-doc', pageVersion: sOv.state.pageOp.pageVersion });
    check(
      sStart1.changed === true &&
      sBadStart.changed === false &&
      sBadProg.changed === false &&
      sBadDone.changed === false &&
      sGoodDone.state.exportOp.phase === 'idle' &&
      sGoodDone.state.exportOp.lastOutcome === 'done' &&
      sNonMonoStart.changed === false &&
      sOv.state.search.dirty === true &&
      deepEqual(sTrGood.state.session.translatedPages, [1, 2, 4]) &&
      sTrStale.changed === false,
      'state.unified-stale-exportSeq-and-overrides',
      'stale exportSeq or override/translatedPages invariant failed',
      { seed }
    );
    recordCoverage('state.unified-app-lifecycle');
    recordCoverage('state.unified-export-stale-reject');
    recordCoverage('state.unified-overrides-and-translated');
    recordCoverage('state.orchestration-reducer-effects');
    recordCoverage('state.orchestration-plan-actions');
    recordCoverage('state.orchestration-can-commit');

    const asyncClock = new VirtualClock();
    const asyncRed = createOrchestrationReducer({ maxHistory: 64 });
    asyncRed.dispatch({ type: 'LOAD_DOC', docId: `async-doc-${seed}`, totalPages: 4, initialPage: 1 });
    const opRes = asyncRed.dispatch({ type: 'START_PAGE_OP', page: 1, modeKey: modePool[0], phase: 'translating', translating: true });
    const opStamp = {
      opToken: opRes.state.pageOp.opToken,
      docId: opRes.state.pageOp.docId,
      modeKey: opRes.state.pageOp.modeKey,
      pageVersion: opRes.state.pageOp.pageVersion,
      navSeq: opRes.state.pageOp.navSeq,
    };
    const cancelDuringExport = r.bool(0.5);
    const delayOp = r.int(1, 5);
    const delayExpStart = r.int(1, 4);
    const delayExpEnd = delayExpStart + r.int(2, 6);
    const fiberLog = [];
    let activeExportStamp = null;

    const fiberPageOp = (async () => {
      await asyncClock.delay(delayOp);
      if (asyncRed.canCommit('pageOp', opStamp)) {
        asyncRed.dispatch({ type: 'FINISH_PAGE_OP', opToken: opStamp.opToken });
        asyncRed.dispatch({ type: 'SET_PAGE_TRANSLATED', page: 1, translated: true, docId: opStamp.docId, pageVersion: opStamp.pageVersion });
        fiberLog.push('page-committed');
      } else {
        fiberLog.push('page-aborted');
      }
    })();

    const fiberExport = (async () => {
      await asyncClock.delay(delayExpStart);
      const start = asyncRed.dispatch({ type: 'EXPORT_START', mode: 'overlay', totalPages: 4 });
      if (start.changed) {
        activeExportStamp = { exportSeq: start.state.exportOp.exportSeq, exportId: start.state.exportOp.exportId, docId: start.state.exportOp.docId };
        fiberLog.push('export-started');
      }
      await asyncClock.delay(Math.max(1, delayExpEnd - delayExpStart));
      if (activeExportStamp) {
        if (asyncRed.canCommit('export', activeExportStamp)) {
          asyncRed.dispatch({ type: 'EXPORT_DONE', exportSeq: activeExportStamp.exportSeq, exportId: activeExportStamp.exportId });
          fiberLog.push('export-done');
        } else {
          asyncRed.dispatch({ type: 'EXPORT_CANCELLED', exportSeq: activeExportStamp.exportSeq, exportId: activeExportStamp.exportId });
          fiberLog.push('export-cancelled');
        }
      }
    })();

    const fiberCancel = (async () => {
      if (!cancelDuringExport) return;
      await asyncClock.delay(delayExpStart + 1);
      if (canCancelExport(asyncRed.getState())) {
        const cRes = asyncRed.dispatch({ type: 'EXPORT_CANCEL' });
        if (cRes.effects.some((e) => e.type === 'ABORT_EXPORT')) fiberLog.push('export-cancel-req');
      }
    })();

    await Promise.all([fiberPageOp, fiberExport, fiberCancel]);
    const finalAsync = asyncRed.getState();
    assertAppLifecycleInvariants(null, finalAsync);
    recordCoverage('state.orchestration-async-interleaving');
    check(
      finalAsync.exportOp.phase === 'idle' &&
      finalAsync.pageOp.phase === 'idle' &&
      (cancelDuringExport ? finalAsync.exportOp.lastOutcome === 'cancelled' : finalAsync.exportOp.lastOutcome === 'done') &&
      fiberLog.includes('export-started'),
      'state.orchestration-concurrent-async-interleaving',
      `concurrent async orchestration ended in unexpected state: outcome=${finalAsync.exportOp.lastOutcome} log=${JSON.stringify(fiberLog)}`,
      { seed, cancelDuringExport, fiberLog, exportOp: finalAsync.exportOp }
    );
  });

  await runPart(violations, () => {
    const computeDisplayWidth = stateMod?.computeDisplayWidth;
    const wrapLinesToWidth = stateMod?.wrapLinesToWidth;
    const planVerticalCanvasColumns = stateMod?.planVerticalCanvasColumns;
    check(
      typeof computeDisplayWidth === 'function' &&
      typeof wrapLinesToWidth === 'function' &&
      typeof planVerticalCanvasColumns === 'function',
      'state.geometry-exports',
      'state.js missing computeDisplayWidth, wrapLinesToWidth, or planVerticalCanvasColumns',
      { seed }
    );

    const r = createRng('state:geometry', seed);
    const zoomModes = ['fit-width', 'fit-page', '0.5', '0.75', '1', '1.25', '1.5', '2', '', null, 'bogus'];
    for (let i = 0; i < 16; i++) {
      const pageW = r.float(120, 1200);
      const pageH = r.float(150, 1400);
      const containerW = r.int(0, 2400);
      const containerH = r.int(200, 1600);
      const zoom = zoomModes[i % zoomModes.length];
      const sideBySide = r.bool(0.5);
      const opts = { containerH, sideBySide, padW: r.int(0, 80), padH: r.int(0, 100), splitGap: r.int(0, 40) };

      const wPos = computeDisplayWidth(pageW, pageH, containerW, zoom, opts);
      const wObj = computeDisplayWidth(pageW, pageH, { containerW, zoom, ...opts });
      const wPos2 = computeDisplayWidth(pageW, pageH, containerW, zoom, opts);
      check(
        Number.isInteger(wPos) && Number.isFinite(wPos) && wPos >= 1 &&
        wPos === wObj && wPos === wPos2,
        'state.geometry-computeDisplayWidth-valid',
        `computeDisplayWidth invalid/non-deterministic: pos=${wPos} obj=${wObj}`,
        { seed, i, pageW, pageH, containerW, zoom, sideBySide, wPos, wObj }
      );
      if (zoom === 'fit-width') {
        const cap = sideBySide ? 680 : 880;
        check(
          wPos <= cap,
          'state.geometry-computeDisplayWidth-fit-width-cap',
          `fit-width ${wPos} exceeded cap ${cap}`,
          { seed, wPos, cap, sideBySide }
        );
      }
    }
    let badDispErr = null;
    try { computeDisplayWidth(0, 792, 1000, 'fit-width'); } catch (e) { badDispErr = e; }
    check(
      badDispErr?.isInvariant === true,
      'state.geometry-computeDisplayWidth-invariant',
      'computeDisplayWidth did not throw invariant on pageW=0',
      { seed }
    );
    recordCoverage('state.geometry-display-width');

    const measureFn = (str) => {
      let w = 0;
      for (const ch of String(str)) {
        const cp = ch.codePointAt(0);
        w += cp === 0x20 ? 3.5 : (cp >= 0x2E80 ? 12 : 7);
      }
      return w;
    };
    const wordPool = [
      'alpha', 'beta', 'synchronization', 'supercalifragilisticexpialidocious',
      'café', 'résumé', '日本語テスト', '漢字列', '🚀✨', '42px',
    ];
    for (let i = 0; i < 12; i++) {
      const nWords = r.int(2, 18);
      const parts = [];
      for (let k = 0; k < nWords; k++) {
        parts.push(r.pick(wordPool));
        if (r.bool(0.15)) parts.push('\n');
      }
      const text = parts.join(' ').replace(/ \n /g, '\n');
      const maxWidth = r.float(28, 220);
      const firstIndent = r.bool(0.5) ? r.float(0, Math.min(40, maxWidth * 0.4)) : 0;
      const minFirstLineWidth = Math.min(maxWidth, 16);
      const maxLines = r.int(2, 40);

      const lines1 = wrapLinesToWidth(text, maxWidth, measureFn, { firstIndent, minFirstLineWidth, maxLines });
      const lines2 = wrapLinesToWidth(text, maxWidth, measureFn, { firstIndent, minFirstLineWidth, maxLines });
      check(
        Array.isArray(lines1) && deepEqual(lines1, lines2) && lines1.length <= maxLines,
        'state.geometry-wrapLinesToWidth-deterministic-and-bounded',
        `wrapLinesToWidth non-deterministic or exceeded maxLines=${maxLines}`,
        { seed, i, len: lines1?.length, maxLines }
      );
      for (let li = 0; li < lines1.length; li++) {
        const line = lines1[li];
        const avail = li === 0 ? Math.max(minFirstLineWidth, maxWidth - firstIndent) : maxWidth;
        const charLen = Array.from(line).length;
        const measured = measureFn(line);
        check(
          line.length > 0 && (charLen <= 1 || measured <= avail + 1e-9),
          'state.geometry-wrapLinesToWidth-no-overflow',
          `wrapped line #${li} "${line}" width=${measured} exceeded avail=${avail}`,
          { seed, i, li, line, measured, avail }
        );
      }
      if (lines1.length < maxLines) {
        const expectedCompact = text.replace(/\s+/g, '');
        const actualCompact = lines1.join('').replace(/\s+/g, '');
        check(
          actualCompact === expectedCompact,
          'state.geometry-wrapLinesToWidth-text-preserved',
          'wrapLinesToWidth dropped or altered characters when uncapped',
          { seed, i, expectedLen: expectedCompact.length, actualLen: actualCompact.length }
        );
      }
    }
    let badWrapErr = null;
    try { wrapLinesToWidth('hello', -5, measureFn); } catch (e) { badWrapErr = e; }
    check(
      badWrapErr?.isInvariant === true,
      'state.geometry-wrapLinesToWidth-invariant',
      'wrapLinesToWidth did not throw invariant on negative maxWidth',
      { seed }
    );
    recordCoverage('state.geometry-wrap-lines');

    const vertSamples = [
      '日本語縦書本文の検証です\n第二列も正しく配置されます',
      '第一章\nHello 123 縦書混在テキスト確認用サンプル文字列',
      '縦書長文'.repeat(18),
      'ABC-42',
      '',
    ];
    for (let i = 0; i < 10; i++) {
      const text = vertSamples[i % vertSamples.length];
      const boxW = r.float(24, 240);
      const boxH = r.float(30, 320);
      const fontSize = r.float(8, 28);
      const topOffset = r.float(0, boxH * 0.2);
      const lineHeight = r.float(1.05, 1.8);
      const pad = r.float(0, 6);
      const opts = { topOffset, lineHeight, pad };

      const plan1 = planVerticalCanvasColumns(text, boxW, boxH, fontSize, opts);
      const plan2 = planVerticalCanvasColumns(text, boxW, boxH, fontSize, opts);
      check(
        deepEqual(plan1, plan2) &&
        Number.isFinite(plan1.fontSize) && plan1.fontSize > 0 &&
        Number.isFinite(plan1.stepY) && plan1.stepY > 0 &&
        Number.isFinite(plan1.colStep) && plan1.colStep > 0,
        'state.geometry-vertical-deterministic',
        'planVerticalCanvasColumns non-deterministic or invalid metrics',
        { seed, i, boxW, boxH, fontSize }
      );

      const half = plan1.fontSize * 0.5;
      for (let gi = 0; gi < plan1.glyphs.length; gi++) {
        const g = plan1.glyphs[gi];
        check(
          Number.isFinite(g.x) && Number.isFinite(g.y) &&
          g.x - half >= -1e-4 && g.x + half <= boxW + 1e-4 &&
          g.y - half >= topOffset - 1e-4 && g.y + half <= boxH + 1e-4,
          'state.geometry-vertical-no-overflow',
          `vertical glyph "${g.ch}" at (${g.x},${g.y}) overflowed box ${boxW}x${boxH} (topOffset=${topOffset})`,
          { seed, i, g, boxW, boxH, topOffset, sz: plan1.fontSize }
        );
      }
      for (let a = 0; a < plan1.glyphs.length; a++) {
        const ga = plan1.glyphs[a];
        for (let b = a + 1; b < plan1.glyphs.length; b++) {
          const gb = plan1.glyphs[b];
          const sepX = Math.abs(ga.x - gb.x);
          const sepY = Math.abs(ga.y - gb.y);
          check(
            sepX >= plan1.fontSize - 1e-4 || sepY >= plan1.fontSize - 1e-4,
            'state.geometry-vertical-no-glyph-overlap',
            `vertical glyphs #${a} and #${b} overlap (sepX=${sepX}, sepY=${sepY}, fontSize=${plan1.fontSize})`,
            { seed, i, a, b, ga, gb, sz: plan1.fontSize }
          );
        }
      }
    }
    let badVertErr = null;
    try { planVerticalCanvasColumns('テスト', 100, 100, 12, { topOffset: 100 }); } catch (e) { badVertErr = e; }
    check(
      badVertErr?.isInvariant === true,
      'state.geometry-vertical-invariant',
      'planVerticalCanvasColumns did not throw invariant when topOffset >= boxH',
      { seed }
    );
    recordCoverage('state.geometry-vertical-columns');
  });
}
