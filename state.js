import { langInfo } from './prompt.js';

const DOC_SAMPLE_BYTES = 16384;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const READER_MODES = new Set(['idle', 'ready', 'translating', 'batch', 'exporting']);
const MAX_EVICT_BASE = 64;
const DOC_LOAD_PHASES = new Set(['idle', 'loading', 'ready', 'error']);
const PAGE_OP_PHASES = new Set(['idle', 'rendering', 'extracting', 'confirming', 'translating']);
const CANCEL_SCOPES = new Set(['none', 'page', 'batch']);
const PREFETCH_PHASES = new Set(['idle', 'scheduled', 'running']);
const CONFIRM_KINDS = new Set(['none', 'local', 'heron']);
const SEARCH_PHASES = new Set(['idle', 'indexing', 'ready']);
const WORKER_PHASES = new Set(['idle', 'loading', 'ready']);
const TEXT_ENCODER = new TextEncoder();
const MAX_OVERRIDE_ENTRIES_DEFAULT = 10000;
const MAX_OVERRIDE_ENTRIES_CAP = 100000;
const MAX_OVERRIDE_TEXT_DEFAULT = 32768;
const MAX_OVERRIDE_TEXT_CAP = 262144;
const FORBIDDEN_OVERRIDE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_TELEMETRY_SAMPLES_CAP = 4096;
const MAX_TELEMETRY_STAGES_CAP = 256;
const MAX_TELEMETRY_COUNTERS_CAP = 512;
const MAX_TELEMETRY_GAUGES_CAP = 512;
const MAX_TELEMETRY_META_KEYS = 16;

export const LAYOUT_CACHE_REV = 'v8';

export const VALID_READER_EVENTS = new Set([
  'LOAD_DOC',
  'NAVIGATE',
  'START_TRANSLATE',
  'FINISH_TRANSLATE',
  'CANCEL_ACTIVE',
  'INVALIDATE_TRANSLATIONS',
  'START_BATCH',
  'FINISH_BATCH',
  'CANCEL_BATCH',
  'START_EXPORT',
  'FINISH_EXPORT',
  'START_PREFETCH',
  'FINISH_PREFETCH',
]);

export const VALID_APP_EVENTS = new Set([
  'BEGIN_DOC_LOAD',
  'COMMIT_DOC_LOAD',
  'LOAD_DOC',
  'FAIL_DOC_LOAD',
  'COMMIT_OUTLINE',
  'NAVIGATE',
  'START_PAGE_OP',
  'SET_PAGE_OP_PHASE',
  'FINISH_PAGE_OP',
  'CANCEL_PAGE_OP',
  'CANCEL_BATCH_OP',
  'CANCEL_ACTIVE',
  'TOGGLE_MODE',
  'INVALIDATE_TRANSLATIONS',
  'INVALIDATE',
  'START_BATCH',
  'FINISH_BATCH',
  'CANCEL_BATCH',
  'START_EXPORT',
  'FINISH_EXPORT',
  'START_PREFETCH_TIMER',
  'FIRE_PREFETCH',
  'FINISH_PREFETCH',
  'CANCEL_PREFETCH',
  'OPEN_CONFIRM',
  'RESOLVE_CONFIRM',
  'CANCEL_CONFIRM',
  'MARK_CONFIRMED',
  'OPEN_SEARCH',
  'CLOSE_SEARCH',
  'START_SEARCH_INDEX',
  'COMMIT_SEARCH_INDEX',
  'FAIL_SEARCH_INDEX',
  'MARK_PAGE_DIRTY',
  'START_GLOSSARY_MINE',
  'FINISH_GLOSSARY_MINE',
  'WORKER_INIT',
  'WORKER_PROGRESS',
  'WORKER_READY',
  'WORKER_RESET',
]);

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] state invariant failed: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function toSha256Bytes(input) {
  if (typeof input === 'string') return TEXT_ENCODER.encode(input);
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  invariant(false, 'sha256Hex input must be string, Uint8Array, ArrayBuffer, or ArrayBufferView');
  return new Uint8Array(0);
}

export function sha256Hex(input) {
  const bytes = toSha256Bytes(input);
  const len = bytes.length;
  const bitLenHi = Math.floor((len * 8) / 0x100000000);
  const bitLenLo = (len * 8) >>> 0;
  const paddedLen = (len + 9 + 63) & ~63;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(paddedLen - 8, bitLenHi, false);
  dv.setUint32(paddedLen - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15];
      const w2 = w[i - 2];
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const hex = [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
  invariant(SHA256_HEX_RE.test(hex), 'sha256Hex must emit 64-char lowercase hex');
  return hex;
}

function toByteView(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return new Uint8Array(0);
}

export function computeDocId(bytes) {
  const view = toByteView(bytes);
  const len = view.byteLength;
  let digest;

  if (len <= DOC_SAMPLE_BYTES * 3) {
    const sample = new Uint8Array(8 + len);
    const dv = new DataView(sample.buffer);
    dv.setUint32(0, Math.floor(len / 0x100000000), false);
    dv.setUint32(4, len >>> 0, false);
    if (len > 0) sample.set(view, 8);
    digest = sha256Hex(sample);
  } else {
    const midStart = Math.floor(len / 2) - (DOC_SAMPLE_BYTES >>> 1);
    const tailStart = len - DOC_SAMPLE_BYTES;
    const sample = new Uint8Array(8 + DOC_SAMPLE_BYTES * 3);
    const dv = new DataView(sample.buffer);
    dv.setUint32(0, Math.floor(len / 0x100000000), false);
    dv.setUint32(4, len >>> 0, false);
    sample.set(view.subarray(0, DOC_SAMPLE_BYTES), 8);
    sample.set(view.subarray(midStart, midStart + DOC_SAMPLE_BYTES), 8 + DOC_SAMPLE_BYTES);
    sample.set(view.subarray(tailStart, len), 8 + DOC_SAMPLE_BYTES * 2);
    digest = sha256Hex(sample);
  }

  invariant(typeof digest === 'string' && SHA256_HEX_RE.test(digest), 'computeDocId must emit 64-char lowercase hex');
  return digest;
}

export function createReaderState() {
  return {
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
}

export function canLoadDoc(state) {
  return Boolean(state) && !state.batchRunning && !state.exporting;
}

export function canStartBatch(state) {
  return Boolean(state && state.docId) && !state.batchRunning && !state.exporting;
}

export function canStartExport(state) {
  return Boolean(state && state.docId) && !state.batchRunning && !state.exporting;
}

export function isNavCurrent(state, navSeq) {
  return Boolean(state) && state.navSeq === navSeq;
}

function clampPage(page, totalPages, fallback = 1) {
  if (!(totalPages > 0)) return 1;
  const n = Number(page);
  const v = Number.isFinite(n) ? Math.trunc(n) : fallback;
  return Math.max(1, Math.min(totalPages, v));
}

function deriveReaderMode(s) {
  if (s.batchRunning && s.exporting) return 'invalid';
  if (s.batchRunning) return 'batch';
  if (s.exporting) return 'exporting';
  if (s.translating) return 'translating';
  return s.docId ? 'ready' : 'idle';
}

function assertTransitionResult(prev, next) {
  invariant(next !== null && typeof next === 'object', 'transition must return a state object');
  invariant(next !== prev, 'transition must return a new immutable state object');
  invariant(!(next.batchRunning && next.exporting), 'batchRunning and exporting are mutually exclusive');
  invariant(
    typeof next.translating === 'boolean' &&
    typeof next.batchRunning === 'boolean' &&
    typeof next.exporting === 'boolean',
    'reader flags must be booleans'
  );
  invariant(Number.isInteger(next.navSeq) && next.navSeq >= prev.navSeq, 'navSeq must be monotonic');
  invariant(Number.isInteger(next.pageVersion) && next.pageVersion >= prev.pageVersion, 'pageVersion must be monotonic');
  invariant(
    next.translating ? next.activeTranslateNavSeq === next.navSeq : next.activeTranslateNavSeq === null,
    'activeTranslateNavSeq must match translating state'
  );
  if (next.docId !== null && next.totalPages >= 1) {
    invariant(
      Number.isInteger(next.currentPage) && next.currentPage >= 1 && next.currentPage <= next.totalPages,
      'currentPage out of bounds'
    );
  }
  const mode = deriveReaderMode(next);
  invariant(READER_MODES.has(mode), `invalid reader mode: ${mode}`);
  return next;
}

export function transition(state, event, opts = null) {
  const strict = Boolean(opts && opts.strict === true);
  if (!state) {
    if (strict) invariant(false, 'transition requires a state object');
    return state;
  }
  if (!event || typeof event.type !== 'string') {
    if (strict) invariant(false, 'transition requires an event object with string type');
    return state;
  }
  if (!VALID_READER_EVENTS.has(event.type)) {
    if (strict) invariant(false, `unknown reader event type: ${event.type}`);
    return state;
  }

  switch (event.type) {
    case 'LOAD_DOC': {
      if (!canLoadDoc(state)) return state;
      const rawTotal = Number(event.totalPages);
      const totalPages = Number.isFinite(rawTotal) && rawTotal > 0 ? Math.trunc(rawTotal) : 0;
      const startPage = Number.isInteger(event.startPage) ? event.startPage : 1;
      const currentPage = clampPage(startPage, totalPages, 1);
      return assertTransitionResult(state, {
        ...state,
        docId: event.docId ?? null,
        totalPages,
        currentPage,
        navSeq: state.navSeq + 1,
        translating: false,
        activeTranslateNavSeq: null,
        prefetchingPage: null,
      });
    }

    case 'NAVIGATE': {
      if (!state.docId || state.totalPages < 1) return state;
      const currentPage = clampPage(event.page, state.totalPages, state.currentPage);
      return assertTransitionResult(state, {
        ...state,
        currentPage,
        navSeq: state.navSeq + 1,
        translating: false,
        activeTranslateNavSeq: null,
        prefetchingPage: null,
      });
    }

    case 'START_TRANSLATE': {
      if (!state.docId || state.batchRunning || state.exporting) return state;
      if (!isNavCurrent(state, event.navSeq)) return state;
      return assertTransitionResult(state, {
        ...state,
        translating: true,
        activeTranslateNavSeq: state.navSeq,
      });
    }

    case 'FINISH_TRANSLATE': {
      if (!isNavCurrent(state, event.navSeq)) return state;
      if (!state.translating && state.activeTranslateNavSeq === null) return state;
      return assertTransitionResult(state, {
        ...state,
        translating: false,
        activeTranslateNavSeq: null,
      });
    }

    case 'CANCEL_ACTIVE': {
      return assertTransitionResult(state, {
        ...state,
        navSeq: state.navSeq + 1,
        translating: false,
        activeTranslateNavSeq: null,
        prefetchingPage: null,
      });
    }

    case 'INVALIDATE_TRANSLATIONS': {
      return assertTransitionResult(state, {
        ...state,
        navSeq: state.navSeq + 1,
        pageVersion: state.pageVersion + 1,
        translating: false,
        activeTranslateNavSeq: null,
        prefetchingPage: null,
      });
    }

    case 'START_BATCH': {
      if (!canStartBatch(state)) return state;
      return assertTransitionResult(state, {
        ...state,
        batchRunning: true,
        translating: false,
        activeTranslateNavSeq: null,
        prefetchingPage: null,
      });
    }

    case 'FINISH_BATCH':
    case 'CANCEL_BATCH': {
      if (!state.batchRunning) return state;
      return assertTransitionResult(state, {
        ...state,
        batchRunning: false,
      });
    }

    case 'START_EXPORT': {
      if (!canStartExport(state)) return state;
      return assertTransitionResult(state, {
        ...state,
        exporting: true,
        translating: false,
        activeTranslateNavSeq: null,
        prefetchingPage: null,
      });
    }

    case 'FINISH_EXPORT': {
      if (!state.exporting) return state;
      return assertTransitionResult(state, {
        ...state,
        exporting: false,
      });
    }

    case 'START_PREFETCH': {
      if (!state.docId || state.batchRunning || state.exporting) return state;
      if (!isNavCurrent(state, event.navSeq)) return state;
      const p = event.page;
      if (!Number.isInteger(p) || p < 1 || p > state.totalPages) return state;
      return assertTransitionResult(state, {
        ...state,
        prefetchingPage: p,
      });
    }

    case 'FINISH_PREFETCH': {
      if (event.navSeq !== undefined && !isNavCurrent(state, event.navSeq)) return state;
      if (event.page !== undefined && event.page !== state.prefetchingPage) return state;
      if (state.prefetchingPage === null) return state;
      return assertTransitionResult(state, {
        ...state,
        prefetchingPage: null,
      });
    }

    default:
      invariant(false, `unhandled reader event type: ${event.type}`);
      return state;
  }
}

export function createPageCache(maxEntries = 24, opts = {}) {
  const rawCap = Number(maxEntries);
  const cap = Math.max(1, Number.isFinite(rawCap) ? Math.floor(rawCap) : 24);
  const onEvict = typeof opts?.onEvict === 'function' ? opts.onEvict : null;
  const map = new Map();
  const pinned = new Set();
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let evicting = false;

  const pickVictim = (excludeKey) => {
    for (const k of map.keys()) {
      if (k !== excludeKey && !pinned.has(k)) return { found: true, key: k };
    }
    for (const k of map.keys()) {
      if (k !== excludeKey) return { found: true, key: k };
    }
    return { found: false, key: undefined };
  };

  return {
    get(key) {
      if (!map.has(key)) {
        misses++;
        return undefined;
      }
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      hits++;
      return value;
    },

    peek(key) {
      invariant(map.size <= cap, 'pageCache size exceeded maxEntries');
      return map.get(key);
    },

    set(key, value) {
      if (map.has(key)) {
        map.delete(key);
        map.set(key, value);
        return value;
      }
      map.set(key, value);
      if (evicting) return value;
      evicting = true;
      try {
        const maxEvictIters = Math.max(MAX_EVICT_BASE, cap * 2);
        let evictIters = 0;
        while (map.size > cap && evictIters < maxEvictIters) {
          evictIters++;
          const victim = pickVictim(key);
          if (!victim.found) break;
          const evictedVal = map.get(victim.key);
          map.delete(victim.key);
          pinned.delete(victim.key);
          evictions++;
          if (onEvict) onEvict(victim.key, evictedVal);
        }
        const maxTrimIters = map.size;
        for (let trim = 0; map.size > cap && trim < maxTrimIters; trim++) {
          const victim = pickVictim(key);
          if (!victim.found) break;
          map.delete(victim.key);
          pinned.delete(victim.key);
          evictions++;
        }
      } finally {
        evicting = false;
      }
      invariant(map.size <= cap, 'pageCache size exceeded maxEntries');
      return value;
    },

    has(key) {
      return map.has(key);
    },

    delete(key) {
      pinned.delete(key);
      return map.delete(key);
    },

    clear() {
      map.clear();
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
      if (key !== null && key !== undefined) {
        pinned.add(key);
      }
    },

    size() {
      return map.size;
    },

    keys() {
      return Array.from(map.keys());
    },

    entries() {
      const out = Array.from(map.entries());
      invariant(out.length === map.size && out.length <= cap, 'pageCache entries length invariant violated');
      return out;
    },

    stats() {
      return {
        size: map.size,
        maxEntries: cap,
        hits,
        misses,
        evictions,
      };
    },
  };
}

export function createBlockOverrides() {
  return { edited: {}, hidden: {} };
}

export function overrideKey(pageNum, blockId) {
  return `${pageNum}:${blockId}`;
}

export function applyBlockOverride(overrides, pageNum, blockId, patch) {
  const edited = overrides && typeof overrides.edited === 'object' && overrides.edited !== null
    ? { ...overrides.edited }
    : {};
  const hidden = overrides && typeof overrides.hidden === 'object' && overrides.hidden !== null
    ? { ...overrides.hidden }
    : {};

  if (!patch || typeof patch !== 'object') {
    return { edited, hidden };
  }

  const key = overrideKey(pageNum, blockId);
  if (patch.text === null) {
    delete edited[key];
  } else if (typeof patch.text === 'string') {
    const trimmed = patch.text.trim();
    if (trimmed.length > 0) edited[key] = trimmed;
    else delete edited[key];
  }

  if (patch.hidden === true) {
    hidden[key] = true;
  } else if (patch.hidden === false) {
    delete hidden[key];
  }

  return { edited, hidden };
}

export function applyOverridesToBlocks(blocks, pageNum, overrides) {
  if (!Array.isArray(blocks) || blocks.length === 0) return [];
  const edited = overrides && typeof overrides.edited === 'object' && overrides.edited !== null
    ? overrides.edited
    : null;
  const hidden = overrides && typeof overrides.hidden === 'object' && overrides.hidden !== null
    ? overrides.hidden
    : null;

  return blocks.map((b) => {
    if (!b || typeof b !== 'object') return b;
    const out = { ...b };
    const key = overrideKey(pageNum, b.id);
    const hasEdit = Boolean(
      edited &&
      Object.prototype.hasOwnProperty.call(edited, key) &&
      typeof edited[key] === 'string' &&
      edited[key].trim().length > 0
    );
    const isHidden = Boolean(
      hidden &&
      Object.prototype.hasOwnProperty.call(hidden, key) &&
      hidden[key] === true
    );

    if (hasEdit) {
      out.tr = edited[key];
      out.userEdited = true;
    } else {
      delete out.userEdited;
    }

    if (isHidden) {
      out.hidden = true;
    } else {
      delete out.hidden;
    }
    return out;
  });
}

export function countOverrides(overrides, pageNum = null) {
  if (!overrides || typeof overrides !== 'object') {
    return { editedCount: 0, hiddenCount: 0 };
  }
  const edited = overrides.edited && typeof overrides.edited === 'object' ? overrides.edited : null;
  const hidden = overrides.hidden && typeof overrides.hidden === 'object' ? overrides.hidden : null;

  const filterPrefix = pageNum == null ? null : `${pageNum}:`;
  let editedCount = 0;
  let hiddenCount = 0;

  if (edited) {
    for (const k of Object.keys(edited)) {
      if (filterPrefix === null || k.startsWith(filterPrefix)) editedCount++;
    }
  }
  if (hidden) {
    for (const k of Object.keys(hidden)) {
      if (hidden[k] === true && (filterPrefix === null || k.startsWith(filterPrefix))) hiddenCount++;
    }
  }
  return { editedCount, hiddenCount };
}

export const ALLOWED_ZOOM_MODES = Object.freeze(['fit-width', 'fit-page', '0.75', '1', '1.25', '1.5', '2']);

export function resolveInitialPage(explicitPage, savedPage, totalPages) {
  if (!(Number.isFinite(Number(totalPages)) && Math.trunc(Number(totalPages)) > 0)) {
    return 1;
  }
  const maxP = Math.trunc(Number(totalPages));
  if (
    explicitPage !== null &&
    explicitPage !== undefined &&
    explicitPage !== '' &&
    typeof explicitPage !== 'boolean' &&
    Number.isFinite(Number(explicitPage)) &&
    Math.trunc(Number(explicitPage)) >= 1
  ) {
    return Math.max(1, Math.min(maxP, Math.trunc(Number(explicitPage))));
  }
  if (
    savedPage !== null &&
    savedPage !== undefined &&
    savedPage !== '' &&
    typeof savedPage !== 'boolean' &&
    Number.isFinite(Number(savedPage)) &&
    Math.trunc(Number(savedPage)) >= 1
  ) {
    return Math.max(1, Math.min(maxP, Math.trunc(Number(savedPage))));
  }
  return 1;
}

export function resolveInitialView(savedMeta) {
  const rawZoom = savedMeta && typeof savedMeta === 'object' ? savedMeta.zoomMode : undefined;
  const zoomStr = rawZoom !== undefined && rawZoom !== null ? String(rawZoom) : '';
  const zoomMode = ALLOWED_ZOOM_MODES.includes(zoomStr) ? zoomStr : 'fit-width';
  const sideBySide = Boolean(savedMeta?.sideBySide);
  return { zoomMode, sideBySide };
}

function foldForSearch(str) {
  return String(str).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function buildFoldedWithMap(raw) {
  const src = String(raw);
  let folded = '';
  const starts = [];
  const ends = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const clusterStart = i;
    const cp = src.codePointAt(i);
    i += cp > 0xffff ? 2 : 1;
    while (i < len) {
      const nextCode = src.charCodeAt(i);
      if (nextCode >= 0x0300 && nextCode <= 0x036f) {
        i++;
      } else {
        break;
      }
    }
    const clusterEnd = i;
    const piece = foldForSearch(src.slice(clusterStart, clusterEnd));
    for (let j = 0; j < piece.length; j++) {
      folded += piece[j];
      starts.push(clusterStart);
      ends.push(clusterEnd);
    }
  }

  return { folded, starts, ends };
}

function matchFoldedText(raw, foldedQuery, contextChars) {
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const { folded, starts, ends } = buildFoldedWithMap(raw);
  const idx = folded.indexOf(foldedQuery);
  if (idx < 0) return null;

  const origStart = starts[idx];
  const origEnd = ends[idx + foldedQuery.length - 1];

  let winStart = Math.max(0, origStart - contextChars);
  let winEnd = Math.min(raw.length, origEnd + contextChars);

  if (winStart > 0) {
    while (winStart > 0 && raw.charCodeAt(winStart) >= 0x0300 && raw.charCodeAt(winStart) <= 0x036f) {
      winStart--;
    }
    if (winStart > 0) {
      const c = raw.charCodeAt(winStart);
      if (c >= 0xdc00 && c <= 0xdfff) winStart--;
    }
  }
  if (winEnd < raw.length && winEnd > 0) {
    const prev = raw.charCodeAt(winEnd - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) winEnd++;
    while (winEnd < raw.length && raw.charCodeAt(winEnd) >= 0x0300 && raw.charCodeAt(winEnd) <= 0x036f) {
      winEnd++;
    }
  }

  const prefix = winStart > 0 ? '…' : '';
  const suffix = winEnd < raw.length ? '…' : '';
  const snippet = prefix + raw.slice(winStart, winEnd) + suffix;
  const matchStart = origStart - winStart + prefix.length;
  const matchEnd = origEnd - winStart + prefix.length;

  return { snippet, matchStart, matchEnd, fullText: raw };
}

function parseValidPageNum(rawPage) {
  if (rawPage === null || rawPage === undefined || rawPage === '' || typeof rawPage === 'boolean') return null;
  const pageNum = Number(rawPage);
  return Number.isInteger(pageNum) && pageNum >= 1 ? pageNum : null;
}

export function searchDocumentPages(pagesInput, query, opts = {}) {
  if (typeof query !== 'string') return [];
  const foldedQuery = foldForSearch(query).trim();
  if (!foldedQuery) return [];

  const maxResults = opts?.maxResults !== undefined && Number.isFinite(Number(opts.maxResults))
    ? Math.max(0, Math.trunc(Number(opts.maxResults)))
    : 60;
  if (maxResults === 0) return [];

  const contextChars = opts?.contextChars !== undefined && Number.isFinite(Number(opts.contextChars))
    ? Math.max(0, Math.trunc(Number(opts.contextChars)))
    : 36;

  const entries = [];
  if (pagesInput instanceof Map) {
    for (const [rawPage, val] of pagesInput.entries()) {
      const pageNum = parseValidPageNum(rawPage);
      if (pageNum === null) continue;
      const blocks = Array.isArray(val) ? val : val?.blocks;
      if (!Array.isArray(blocks) || blocks.length === 0) continue;
      entries.push({ page: pageNum, blocks });
    }
  } else if (Array.isArray(pagesInput)) {
    for (const item of pagesInput) {
      if (!item || typeof item !== 'object') continue;
      const pageNum = parseValidPageNum(item.page);
      if (pageNum === null) continue;
      if (!Array.isArray(item.blocks) || item.blocks.length === 0) continue;
      entries.push({ page: pageNum, blocks: item.blocks });
    }
  } else {
    return [];
  }

  entries.sort((a, b) => a.page - b.page);

  const hits = [];
  for (const entry of entries) {
    for (const block of entry.blocks) {
      if (!block || typeof block !== 'object' || block.hidden === true) continue;

      let match = null;
      let field = null;
      if (typeof block.tr === 'string' && block.tr.length > 0) {
        match = matchFoldedText(block.tr, foldedQuery, contextChars);
        if (match) field = 'tr';
      }
      if (!match && typeof block.text === 'string' && block.text.length > 0) {
        match = matchFoldedText(block.text, foldedQuery, contextChars);
        if (match) field = 'src';
      }

      if (match) {
        hits.push({
          page: entry.page,
          blockId: block.id,
          field,
          snippet: match.snippet,
          matchStart: match.matchStart,
          matchEnd: match.matchEnd,
          fullText: match.fullText,
        });
        if (hits.length >= maxResults) return hits;
      }
    }
  }

  return hits;
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.length > 0;
}

function hasActiveDoc(docLoad) {
  return Boolean(docLoad) && docLoad.phase !== 'loading' && isNonEmptyString(docLoad.docId);
}

function monoInt(v, prevVal) {
  return Number.isInteger(v) && v >= prevVal ? v : prevVal;
}

function freezeLifecycle(s) {
  Object.freeze(s.docLoad);
  Object.freeze(s.pageOp);
  Object.freeze(s.prefetch);
  Object.freeze(s.confirmGate);
  Object.freeze(s.search);
  Object.freeze(s.glossaryMine);
  Object.freeze(s.worker);
  return Object.freeze(s);
}

function idlePageOp(prevOp, { bumpToken = false, cancelScope = 'none', navSeq = prevOp.navSeq, pageVersion = prevOp.pageVersion } = {}) {
  return {
    phase: 'idle',
    opToken: bumpToken ? prevOp.opToken + 1 : prevOp.opToken,
    navSeq,
    page: null,
    docId: null,
    modeKey: null,
    pageVersion,
    cancelScope,
  };
}

function clearPrefetchState(prevPf) {
  if (prevPf.phase === 'idle') return { ...prevPf };
  return {
    phase: 'idle',
    token: prevPf.token + 1,
    page: null,
    navSeq: prevPf.navSeq,
  };
}

function clearConfirmGateState(prevCg) {
  if (prevCg.kind === 'none') return { ...prevCg };
  return {
    ...prevCg,
    kind: 'none',
    token: prevCg.token + 1,
  };
}

function clearGlossaryMineState(prevGm) {
  if (!prevGm.running) return { ...prevGm };
  return {
    running: false,
    docId: null,
    token: prevGm.token + 1,
  };
}

function cloneLifecycle(state, patch = {}) {
  return freezeLifecycle({
    docLoad: patch.docLoad ? { ...patch.docLoad } : { ...state.docLoad },
    pageOp: patch.pageOp ? { ...patch.pageOp } : { ...state.pageOp },
    prefetch: patch.prefetch ? { ...patch.prefetch } : { ...state.prefetch },
    confirmGate: patch.confirmGate ? { ...patch.confirmGate } : { ...state.confirmGate },
    search: patch.search ? { ...patch.search } : { ...state.search },
    glossaryMine: patch.glossaryMine ? { ...patch.glossaryMine } : { ...state.glossaryMine },
    worker: patch.worker ? { ...patch.worker } : { ...state.worker },
  });
}

export function createAppLifecycleState() {
  return freezeLifecycle({
    docLoad: {
      phase: 'idle',
      loadToken: 0,
      docId: null,
      outlineDocId: null,
    },
    pageOp: {
      phase: 'idle',
      opToken: 0,
      navSeq: 0,
      page: null,
      docId: null,
      modeKey: null,
      pageVersion: 0,
      cancelScope: 'none',
    },
    prefetch: {
      phase: 'idle',
      token: 0,
      page: null,
      navSeq: 0,
    },
    confirmGate: {
      kind: 'none',
      token: 0,
      navSeq: 0,
      localConfirmed: false,
      heronConfirmed: false,
    },
    search: {
      open: false,
      phase: 'idle',
      docId: null,
      pageVersion: 0,
      buildToken: 0,
      dirty: false,
    },
    glossaryMine: {
      running: false,
      docId: null,
      token: 0,
    },
    worker: {
      phase: 'idle',
      fromNetwork: false,
      maxPct: 0,
    },
  });
}

export function assertAppLifecycleInvariants(prev, next) {
  invariant(next !== null && typeof next === 'object', 'appLifecycle must be a non-null object');
  invariant(Object.isFrozen(next), 'appLifecycle root must be frozen');

  const dl = next.docLoad;
  const po = next.pageOp;
  const pf = next.prefetch;
  const cg = next.confirmGate;
  const sr = next.search;
  const gm = next.glossaryMine;
  const wk = next.worker;

  invariant(dl && typeof dl === 'object' && Object.isFrozen(dl), 'docLoad must be frozen');
  invariant(po && typeof po === 'object' && Object.isFrozen(po), 'pageOp must be frozen');
  invariant(pf && typeof pf === 'object' && Object.isFrozen(pf), 'prefetch must be frozen');
  invariant(cg && typeof cg === 'object' && Object.isFrozen(cg), 'confirmGate must be frozen');
  invariant(sr && typeof sr === 'object' && Object.isFrozen(sr), 'search must be frozen');
  invariant(gm && typeof gm === 'object' && Object.isFrozen(gm), 'glossaryMine must be frozen');
  invariant(wk && typeof wk === 'object' && Object.isFrozen(wk), 'worker must be frozen');

  invariant(DOC_LOAD_PHASES.has(dl.phase), `invalid docLoad.phase: ${dl.phase}`);
  invariant(Number.isInteger(dl.loadToken) && dl.loadToken >= 0, 'docLoad.loadToken must be non-negative int');
  invariant(dl.docId === null || isNonEmptyString(dl.docId), 'docLoad.docId must be null or non-empty string');
  invariant(dl.outlineDocId === null || isNonEmptyString(dl.outlineDocId), 'docLoad.outlineDocId must be null or non-empty string');
  if (dl.phase === 'idle') {
    invariant(dl.docId === null && dl.outlineDocId === null, 'idle docLoad must have null docId and outlineDocId');
  }
  if (dl.phase === 'ready') {
    invariant(dl.docId !== null, 'ready docLoad must have non-null docId');
  }
  if (dl.outlineDocId !== null) {
    invariant(dl.outlineDocId === dl.docId, 'docLoad.outlineDocId must match docLoad.docId');
  }

  invariant(PAGE_OP_PHASES.has(po.phase), `invalid pageOp.phase: ${po.phase}`);
  invariant(CANCEL_SCOPES.has(po.cancelScope), `invalid pageOp.cancelScope: ${po.cancelScope}`);
  invariant(Number.isInteger(po.opToken) && po.opToken >= 0, 'pageOp.opToken must be non-negative int');
  invariant(Number.isInteger(po.navSeq) && po.navSeq >= 0, 'pageOp.navSeq must be non-negative int');
  invariant(Number.isInteger(po.pageVersion) && po.pageVersion >= 0, 'pageOp.pageVersion must be non-negative int');
  if (po.phase === 'idle') {
    invariant(po.page === null && po.docId === null && po.modeKey === null, 'idle pageOp must clear page/docId/modeKey');
  } else {
    invariant(
      Number.isInteger(po.page) && po.page >= 1 && isNonEmptyString(po.docId) && isNonEmptyString(po.modeKey),
      'active pageOp must carry valid page, docId, modeKey'
    );
    invariant(po.cancelScope === 'none', 'active pageOp must have cancelScope=none');
  }

  invariant(PREFETCH_PHASES.has(pf.phase), `invalid prefetch.phase: ${pf.phase}`);
  invariant(Number.isInteger(pf.token) && pf.token >= 0, 'prefetch.token must be non-negative int');
  invariant(Number.isInteger(pf.navSeq) && pf.navSeq >= 0, 'prefetch.navSeq must be non-negative int');
  if (pf.phase === 'idle') {
    invariant(pf.page === null, 'idle prefetch must have null page');
  } else {
    invariant(Number.isInteger(pf.page) && pf.page >= 1, 'active prefetch must have valid page');
  }

  invariant(CONFIRM_KINDS.has(cg.kind), `invalid confirmGate.kind: ${cg.kind}`);
  invariant(Number.isInteger(cg.token) && cg.token >= 0, 'confirmGate.token must be non-negative int');
  invariant(Number.isInteger(cg.navSeq) && cg.navSeq >= 0, 'confirmGate.navSeq must be non-negative int');
  invariant(typeof cg.localConfirmed === 'boolean' && typeof cg.heronConfirmed === 'boolean', 'confirm flags must be booleans');

  invariant(typeof sr.open === 'boolean' && typeof sr.dirty === 'boolean', 'search flags must be booleans');
  invariant(SEARCH_PHASES.has(sr.phase), `invalid search.phase: ${sr.phase}`);
  invariant(sr.docId === null || isNonEmptyString(sr.docId), 'search.docId must be null or non-empty string');
  invariant(Number.isInteger(sr.pageVersion) && sr.pageVersion >= 0, 'search.pageVersion must be non-negative int');
  invariant(Number.isInteger(sr.buildToken) && sr.buildToken >= 0, 'search.buildToken must be non-negative int');
  if (sr.phase !== 'idle') {
    invariant(sr.docId !== null, 'active search must have non-null docId');
  }

  invariant(typeof gm.running === 'boolean', 'glossaryMine.running must be boolean');
  invariant(Number.isInteger(gm.token) && gm.token >= 0, 'glossaryMine.token must be non-negative int');
  if (gm.running) {
    invariant(isNonEmptyString(gm.docId), 'running glossaryMine must have docId');
    invariant(gm.docId === dl.docId, 'running glossaryMine.docId must match docLoad.docId');
  } else {
    invariant(gm.docId === null, 'idle glossaryMine must have null docId');
  }

  invariant(WORKER_PHASES.has(wk.phase), `invalid worker.phase: ${wk.phase}`);
  invariant(typeof wk.fromNetwork === 'boolean', 'worker.fromNetwork must be boolean');
  invariant(typeof wk.maxPct === 'number' && Number.isFinite(wk.maxPct) && wk.maxPct >= 0 && wk.maxPct <= 100, 'worker.maxPct out of [0, 100]');
  if (wk.phase === 'idle') {
    invariant(wk.fromNetwork === false && wk.maxPct === 0, 'idle worker must reset telemetry');
  }
  if (wk.phase === 'ready') {
    invariant(wk.fromNetwork === false, 'ready worker must clear fromNetwork');
  }

  if (dl.phase === 'loading') {
    invariant(
      po.phase === 'idle' && pf.phase === 'idle' && cg.kind === 'none' && !gm.running,
      'loading docLoad must clear pageOp, prefetch, confirmGate, and glossaryMine'
    );
  }
  if (sr.phase !== 'idle' && dl.phase === 'ready') {
    invariant(sr.docId === dl.docId, 'search.docId must match ready docLoad.docId');
  }

  if (prev !== null && prev !== undefined) {
    invariant(dl.loadToken >= prev.docLoad.loadToken, 'docLoad.loadToken must be monotonic');
    invariant(po.opToken >= prev.pageOp.opToken, 'pageOp.opToken must be monotonic');
    invariant(po.navSeq >= prev.pageOp.navSeq, 'pageOp.navSeq must be monotonic');
    invariant(po.pageVersion >= prev.pageOp.pageVersion, 'pageOp.pageVersion must be monotonic');
    invariant(pf.token >= prev.prefetch.token, 'prefetch.token must be monotonic');
    invariant(cg.token >= prev.confirmGate.token, 'confirmGate.token must be monotonic');
    invariant(sr.buildToken >= prev.search.buildToken, 'search.buildToken must be monotonic');
    invariant(sr.pageVersion >= prev.search.pageVersion, 'search.pageVersion must be monotonic');
    invariant(gm.token >= prev.glossaryMine.token, 'glossaryMine.token must be monotonic');
  }

  return next;
}

export function canCommitOutline(appState, stamp) {
  if (!appState || !stamp || typeof stamp !== 'object') return false;
  const dl = appState.docLoad;
  if (!dl || dl.phase !== 'ready') return false;
  if (!Number.isInteger(stamp.loadToken) || dl.loadToken !== stamp.loadToken) return false;
  if (!isNonEmptyString(stamp.docId) || dl.docId !== stamp.docId) return false;
  return true;
}

export function canCommitExtract(appState, stamp, currentModeKey) {
  if (!appState || !stamp || typeof stamp !== 'object') return false;
  const dl = appState.docLoad;
  const po = appState.pageOp;
  if (!dl || !po) return false;
  if (!hasActiveDoc(dl)) return false;
  if (!isNonEmptyString(stamp.docId) || dl.docId !== stamp.docId) return false;
  if (!isNonEmptyString(stamp.modeKey) || !isNonEmptyString(currentModeKey)) return false;
  if (stamp.modeKey !== currentModeKey) return false;
  if (po.phase === 'idle' || po.cancelScope !== 'none') return false;
  if (!Number.isInteger(stamp.opToken) || po.opToken !== stamp.opToken) return false;
  if (po.docId !== stamp.docId || po.modeKey !== stamp.modeKey) return false;
  if (!Number.isInteger(stamp.pageVersion) || po.pageVersion !== stamp.pageVersion) return false;
  return true;
}

export function shouldAbortPageOp(readerState, appState, stamp) {
  if (!readerState || !appState || !stamp || typeof stamp !== 'object') return true;
  const po = appState.pageOp;
  const dl = appState.docLoad;
  if (!po || !dl) return true;
  if (dl.phase === 'loading') return true;
  if (po.phase === 'idle') return true;
  if (po.cancelScope !== 'none') return true;
  if (!Number.isInteger(stamp.opToken) || po.opToken !== stamp.opToken) return true;
  if (stamp.navSeq !== undefined && stamp.navSeq !== null && !isNavCurrent(readerState, stamp.navSeq)) return true;
  if (isNonEmptyString(stamp.docId) && (dl.docId !== stamp.docId || readerState.docId !== stamp.docId)) return true;
  return false;
}

export function shouldKeepWorkerOnCancel(appState) {
  return Boolean(appState && appState.worker && appState.worker.phase === 'ready');
}

export function canMutateConfig(readerState, appState) {
  return Boolean(readerState && appState && appState.docLoad) &&
    !readerState.batchRunning &&
    !readerState.exporting &&
    appState.docLoad.phase !== 'loading';
}

export function activeCancelAction(readerState, appState) {
  if (!readerState || !appState) return 'none';
  if (readerState.exporting) return 'none';
  if (readerState.batchRunning) return 'batch';
  if (
    readerState.translating ||
    (appState.pageOp && appState.pageOp.phase !== 'idle') ||
    (appState.confirmGate && appState.confirmGate.kind !== 'none')
  ) {
    return 'page';
  }
  return 'none';
}

export function appTransition(state, event, opts = null) {
  const strict = Boolean(opts && opts.strict === true);
  if (!state) {
    if (strict) invariant(false, 'appTransition requires a state object');
    return state;
  }
  if (!event || typeof event.type !== 'string') {
    if (strict) invariant(false, 'appTransition requires an event object with string type');
    return state;
  }
  if (!VALID_APP_EVENTS.has(event.type)) {
    if (strict) invariant(false, `unknown app event type: ${event.type}`);
    return state;
  }

  switch (event.type) {
    case 'BEGIN_DOC_LOAD': {
      if (state.docLoad.phase === 'loading') return state;
      const nextNavSeq = monoInt(event.navSeq, state.pageOp.navSeq);
      const searchWasIndexing = state.search.phase === 'indexing';
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        docLoad: {
          phase: 'loading',
          loadToken: state.docLoad.loadToken + 1,
          docId: state.docLoad.docId,
          outlineDocId: state.docLoad.outlineDocId,
        },
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: state.pageOp.phase !== 'idle',
          cancelScope: 'none',
          navSeq: nextNavSeq,
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
        search: {
          ...state.search,
          open: false,
          phase: searchWasIndexing ? 'idle' : state.search.phase,
          docId: searchWasIndexing ? null : state.search.docId,
          buildToken: searchWasIndexing ? state.search.buildToken + 1 : state.search.buildToken,
          dirty: searchWasIndexing ? true : state.search.dirty,
        },
        glossaryMine: clearGlossaryMineState(state.glossaryMine),
      }));
    }

    case 'COMMIT_DOC_LOAD':
    case 'LOAD_DOC': {
      if (!isNonEmptyString(event.docId)) return state;
      if (event.type === 'COMMIT_DOC_LOAD') {
        if (state.docLoad.phase !== 'loading') return state;
        if (event.loadToken !== undefined && event.loadToken !== state.docLoad.loadToken) return state;
      } else if (state.docLoad.phase === 'loading' && event.loadToken !== undefined && event.loadToken !== state.docLoad.loadToken) {
        return state;
      }
      const nextLoadToken = state.docLoad.phase === 'loading'
        ? state.docLoad.loadToken
        : state.docLoad.loadToken + 1;
      const nextNavSeq = monoInt(event.navSeq, state.pageOp.navSeq);
      const nextOpPv = monoInt(event.pageVersion, state.pageOp.pageVersion);
      const nextSrPv = monoInt(event.pageVersion, state.search.pageVersion);
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        docLoad: {
          phase: 'ready',
          loadToken: nextLoadToken,
          docId: event.docId,
          outlineDocId: null,
        },
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: true,
          cancelScope: 'none',
          navSeq: nextNavSeq,
          pageVersion: nextOpPv,
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
        search: {
          open: false,
          phase: 'idle',
          docId: null,
          pageVersion: nextSrPv,
          buildToken: state.search.buildToken + 1,
          dirty: false,
        },
        glossaryMine: clearGlossaryMineState(state.glossaryMine),
      }));
    }

    case 'FAIL_DOC_LOAD': {
      if (state.docLoad.phase !== 'loading') return state;
      if (event.loadToken !== undefined && event.loadToken !== state.docLoad.loadToken) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        docLoad: {
          phase: 'error',
          loadToken: state.docLoad.loadToken,
          docId: state.docLoad.docId,
          outlineDocId: state.docLoad.outlineDocId,
        },
      }));
    }

    case 'COMMIT_OUTLINE': {
      if (!canCommitOutline(state, { loadToken: event.loadToken, docId: event.docId })) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        docLoad: {
          ...state.docLoad,
          outlineDocId: event.docId,
        },
      }));
    }

    case 'NAVIGATE': {
      if (!hasActiveDoc(state.docLoad)) return state;
      const nextNavSeq = monoInt(event.navSeq, state.pageOp.navSeq);
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: state.pageOp.phase !== 'idle',
          cancelScope: 'none',
          navSeq: nextNavSeq,
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
      }));
    }

    case 'START_PAGE_OP': {
      if (!hasActiveDoc(state.docLoad)) return state;
      const nextPhase = event.phase || 'extracting';
      if (!PAGE_OP_PHASES.has(nextPhase) || nextPhase === 'idle') return state;
      if (!Number.isInteger(event.page) || event.page < 1) return state;
      if (!isNonEmptyString(event.docId) || event.docId !== state.docLoad.docId) return state;
      if (!isNonEmptyString(event.modeKey)) return state;
      if (event.navSeq !== undefined && (!Number.isInteger(event.navSeq) || event.navSeq < state.pageOp.navSeq)) return state;
      if (event.pageVersion !== undefined && (!Number.isInteger(event.pageVersion) || event.pageVersion < state.pageOp.pageVersion)) return state;
      const nextNavSeq = event.navSeq !== undefined ? event.navSeq : state.pageOp.navSeq;
      const nextPv = event.pageVersion !== undefined ? event.pageVersion : state.pageOp.pageVersion;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: {
          phase: nextPhase,
          opToken: state.pageOp.opToken + 1,
          navSeq: nextNavSeq,
          page: event.page,
          docId: event.docId,
          modeKey: event.modeKey,
          pageVersion: nextPv,
          cancelScope: 'none',
        },
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
      }));
    }

    case 'SET_PAGE_OP_PHASE': {
      if (state.pageOp.phase === 'idle') return state;
      if (event.opToken !== state.pageOp.opToken) return state;
      if (!PAGE_OP_PHASES.has(event.phase) || event.phase === 'idle') return state;
      const nextModeKey = isNonEmptyString(event.modeKey) ? event.modeKey : state.pageOp.modeKey;
      if (event.phase === state.pageOp.phase && nextModeKey === state.pageOp.modeKey) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: {
          ...state.pageOp,
          phase: event.phase,
          modeKey: nextModeKey,
        },
      }));
    }

    case 'FINISH_PAGE_OP': {
      if (state.pageOp.phase === 'idle') return state;
      if (event.opToken !== undefined && event.opToken !== state.pageOp.opToken) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: false,
          cancelScope: 'none',
        }),
      }));
    }

    case 'CANCEL_PAGE_OP': {
      const nextNavSeq = monoInt(event.navSeq, state.pageOp.navSeq);
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: true,
          cancelScope: 'page',
          navSeq: nextNavSeq,
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
      }));
    }

    case 'CANCEL_BATCH_OP': {
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: true,
          cancelScope: 'batch',
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
      }));
    }

    case 'CANCEL_ACTIVE': {
      const nextNavSeq = monoInt(event.navSeq, state.pageOp.navSeq);
      const nextScope = state.pageOp.phase !== 'idle'
        ? 'page'
        : (state.pageOp.cancelScope === 'batch' ? 'batch' : 'none');
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: true,
          cancelScope: nextScope,
          navSeq: nextNavSeq,
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
      }));
    }

    case 'TOGGLE_MODE':
    case 'INVALIDATE_TRANSLATIONS':
    case 'INVALIDATE': {
      const nextNavSeq = monoInt(event.navSeq, state.pageOp.navSeq);
      const basePv = Math.max(state.pageOp.pageVersion, state.search.pageVersion);
      const nextPv = event.pageVersion !== undefined
        ? monoInt(event.pageVersion, basePv)
        : basePv + 1;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: true,
          cancelScope: 'none',
          navSeq: nextNavSeq,
          pageVersion: nextPv,
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
        search: {
          ...state.search,
          phase: 'idle',
          docId: null,
          pageVersion: nextPv,
          buildToken: state.search.buildToken + 1,
          dirty: true,
        },
      }));
    }

    case 'START_BATCH': {
      if (!hasActiveDoc(state.docLoad)) return state;
      const nextNavSeq = monoInt(event.navSeq, state.pageOp.navSeq);
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: true,
          cancelScope: 'none',
          navSeq: nextNavSeq,
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
        glossaryMine: clearGlossaryMineState(state.glossaryMine),
      }));
    }

    case 'FINISH_BATCH':
    case 'CANCEL_BATCH': {
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: state.pageOp.phase !== 'idle',
          cancelScope: 'none',
        }),
        confirmGate: clearConfirmGateState(state.confirmGate),
      }));
    }

    case 'START_EXPORT': {
      if (!hasActiveDoc(state.docLoad)) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: state.pageOp.phase !== 'idle',
          cancelScope: 'none',
        }),
        prefetch: clearPrefetchState(state.prefetch),
        confirmGate: clearConfirmGateState(state.confirmGate),
        glossaryMine: clearGlossaryMineState(state.glossaryMine),
      }));
    }

    case 'FINISH_EXPORT': {
      if (state.pageOp.cancelScope === 'none') return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        pageOp: idlePageOp(state.pageOp, {
          bumpToken: false,
          cancelScope: 'none',
        }),
      }));
    }

    case 'START_PREFETCH_TIMER': {
      if (!hasActiveDoc(state.docLoad)) return state;
      if (state.pageOp.phase !== 'idle') return state;
      if (!Number.isInteger(event.page) || event.page < 1) return state;
      if (!Number.isInteger(event.navSeq) || event.navSeq < 0) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        prefetch: {
          phase: 'scheduled',
          token: state.prefetch.token + 1,
          page: event.page,
          navSeq: event.navSeq,
        },
      }));
    }

    case 'FIRE_PREFETCH': {
      if (!hasActiveDoc(state.docLoad)) return state;
      if (state.pageOp.phase !== 'idle') return state;
      if (state.prefetch.phase !== 'scheduled') return state;
      if (event.token !== state.prefetch.token) return state;
      if (event.navSeq !== undefined && event.navSeq !== state.prefetch.navSeq) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        prefetch: {
          ...state.prefetch,
          phase: 'running',
        },
      }));
    }

    case 'FINISH_PREFETCH': {
      if (state.prefetch.phase === 'idle') return state;
      if (event.token !== undefined && event.token !== state.prefetch.token) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        prefetch: {
          phase: 'idle',
          token: state.prefetch.token,
          page: null,
          navSeq: state.prefetch.navSeq,
        },
      }));
    }

    case 'CANCEL_PREFETCH': {
      if (state.prefetch.phase === 'idle') return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        prefetch: clearPrefetchState(state.prefetch),
      }));
    }

    case 'OPEN_CONFIRM': {
      if (!hasActiveDoc(state.docLoad)) return state;
      if (event.kind !== 'local' && event.kind !== 'heron') return state;
      if (event.navSeq !== undefined && (!Number.isInteger(event.navSeq) || event.navSeq < 0)) return state;
      const nextNav = event.navSeq !== undefined ? event.navSeq : state.pageOp.navSeq;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        confirmGate: {
          ...state.confirmGate,
          kind: event.kind,
          token: state.confirmGate.token + 1,
          navSeq: nextNav,
        },
        pageOp: state.pageOp.phase !== 'idle'
          ? { ...state.pageOp, phase: 'confirming' }
          : { ...state.pageOp },
      }));
    }

    case 'RESOLVE_CONFIRM': {
      if (state.confirmGate.kind === 'none') return state;
      if (event.token !== state.confirmGate.token) return state;
      const accepted = Boolean(event.accepted);
      const kind = state.confirmGate.kind;
      const nextConfirm = {
        kind: 'none',
        token: state.confirmGate.token,
        navSeq: state.confirmGate.navSeq,
        localConfirmed: kind === 'local' ? (accepted || state.confirmGate.localConfirmed) : state.confirmGate.localConfirmed,
        heronConfirmed: kind === 'heron' ? (accepted || state.confirmGate.heronConfirmed) : state.confirmGate.heronConfirmed,
      };
      let nextPageOp = { ...state.pageOp };
      if (state.pageOp.phase === 'confirming') {
        if (event.nextPhase === 'idle') {
          nextPageOp = idlePageOp(state.pageOp, { bumpToken: false, cancelScope: 'none' });
        } else {
          const fallbackPhase = kind === 'heron' ? 'extracting' : 'translating';
          const resumedPhase = PAGE_OP_PHASES.has(event.nextPhase) && event.nextPhase !== 'idle'
            ? event.nextPhase
            : fallbackPhase;
          nextPageOp = {
            ...state.pageOp,
            phase: resumedPhase,
            modeKey: isNonEmptyString(event.nextModeKey) ? event.nextModeKey : state.pageOp.modeKey,
          };
        }
      }
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        confirmGate: nextConfirm,
        pageOp: nextPageOp,
      }));
    }

    case 'CANCEL_CONFIRM': {
      if (state.confirmGate.kind === 'none') return state;
      if (event.token !== undefined && event.token !== state.confirmGate.token) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        confirmGate: clearConfirmGateState(state.confirmGate),
        pageOp: state.pageOp.phase === 'confirming'
          ? idlePageOp(state.pageOp, { bumpToken: true, cancelScope: 'page' })
          : { ...state.pageOp },
      }));
    }

    case 'MARK_CONFIRMED': {
      if (event.kind !== 'local' && event.kind !== 'heron') return state;
      if (event.kind === 'local' && state.confirmGate.localConfirmed) return state;
      if (event.kind === 'heron' && state.confirmGate.heronConfirmed) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        confirmGate: {
          ...state.confirmGate,
          localConfirmed: event.kind === 'local' ? true : state.confirmGate.localConfirmed,
          heronConfirmed: event.kind === 'heron' ? true : state.confirmGate.heronConfirmed,
        },
      }));
    }

    case 'OPEN_SEARCH': {
      if (!hasActiveDoc(state.docLoad)) return state;
      if (state.search.open) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        search: {
          ...state.search,
          open: true,
        },
      }));
    }

    case 'CLOSE_SEARCH': {
      if (!state.search.open) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        search: {
          ...state.search,
          open: false,
        },
      }));
    }

    case 'START_SEARCH_INDEX': {
      if (!hasActiveDoc(state.docLoad)) return state;
      if (!isNonEmptyString(event.docId) || event.docId !== state.docLoad.docId) return state;
      const nextPv = monoInt(event.pageVersion, state.search.pageVersion);
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        search: {
          ...state.search,
          phase: 'indexing',
          docId: event.docId,
          pageVersion: nextPv,
          buildToken: state.search.buildToken + 1,
          dirty: false,
        },
      }));
    }

    case 'COMMIT_SEARCH_INDEX': {
      if (state.search.phase !== 'indexing') return state;
      if (event.buildToken !== state.search.buildToken) return state;
      if (!isNonEmptyString(event.docId) || event.docId !== state.search.docId || event.docId !== state.docLoad.docId) return state;
      if (event.pageVersion !== undefined && event.pageVersion !== state.search.pageVersion) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        search: {
          ...state.search,
          phase: 'ready',
        },
      }));
    }

    case 'FAIL_SEARCH_INDEX': {
      if (state.search.phase !== 'indexing') return state;
      if (event.buildToken !== state.search.buildToken) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        search: {
          ...state.search,
          phase: 'idle',
          docId: null,
          dirty: true,
        },
      }));
    }

    case 'MARK_PAGE_DIRTY': {
      const nextPv = monoInt(event.pageVersion, state.search.pageVersion);
      if (state.search.dirty && nextPv === state.search.pageVersion) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        search: {
          ...state.search,
          dirty: true,
          pageVersion: nextPv,
        },
      }));
    }

    case 'START_GLOSSARY_MINE': {
      if (state.glossaryMine.running) return state;
      if (!hasActiveDoc(state.docLoad)) return state;
      if (!isNonEmptyString(event.docId) || event.docId !== state.docLoad.docId) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        glossaryMine: {
          running: true,
          docId: event.docId,
          token: state.glossaryMine.token + 1,
        },
      }));
    }

    case 'FINISH_GLOSSARY_MINE': {
      if (!state.glossaryMine.running) return state;
      if (event.token !== state.glossaryMine.token) return state;
      if (event.docId !== undefined && event.docId !== state.glossaryMine.docId) return state;
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        glossaryMine: {
          running: false,
          docId: null,
          token: state.glossaryMine.token,
        },
      }));
    }

    case 'WORKER_INIT': {
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        worker: {
          phase: 'loading',
          fromNetwork: false,
          maxPct: 0,
        },
      }));
    }

    case 'WORKER_PROGRESS': {
      if (state.worker.phase === 'ready') return state;
      const rawPct = Number(event.pct);
      const clampedPct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : state.worker.maxPct;
      const nextPct = Math.max(state.worker.maxPct, clampedPct);
      const nextFromNet = Boolean(state.worker.fromNetwork || event.fromNetwork);
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        worker: {
          phase: 'loading',
          fromNetwork: nextFromNet,
          maxPct: nextPct,
        },
      }));
    }

    case 'WORKER_READY': {
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        worker: {
          phase: 'ready',
          fromNetwork: false,
          maxPct: 0,
        },
      }));
    }

    case 'WORKER_RESET': {
      return assertAppLifecycleInvariants(state, cloneLifecycle(state, {
        worker: {
          phase: 'idle',
          fromNetwork: false,
          maxPct: 0,
        },
        confirmGate: event.resetLocalConfirm === true
          ? { ...state.confirmGate, localConfirmed: false }
          : { ...state.confirmGate },
      }));
    }

    default:
      invariant(false, `unhandled app event type: ${event.type}`);
      return state;
  }
}

export function modeCacheKey(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const rawOcr = typeof o.ocrLang === 'string' && o.ocrLang.trim()
    ? o.ocrLang.trim()
    : (langInfo(!o.sourceLang || o.sourceLang === 'auto' ? 'fr' : o.sourceLang).ocr || 'fr');
  const ocrLang = String(rawOcr).replace(/[^a-zA-Z0-9_-]/g, '') || 'fr';
  const prefix = o.forceOcr ? 'ocr' : 'auto';
  const tech = o.preserveTechnical ? 'tech1' : 'tech0';
  const dl = o.deepLayout ? 'dl1' : 'dl0';
  const rawRev = typeof o.rev === 'string' && o.rev.trim() ? o.rev.trim() : LAYOUT_CACHE_REV;
  const rev = rawRev.replace(/[^a-zA-Z0-9._-]/g, '') || LAYOUT_CACHE_REV;
  const key = `${prefix}-${ocrLang}-${tech}-${dl}-${rev}`;
  invariant(key.length > 0 && !key.includes(':'), 'modeCacheKey must be a non-empty colon-free string');
  return key;
}

export function sanitizeOverrides(raw, opts = {}) {
  const rawMaxEntries = opts?.maxEntries === undefined ? MAX_OVERRIDE_ENTRIES_DEFAULT : Number(opts.maxEntries);
  invariant(
    Number.isFinite(rawMaxEntries) && rawMaxEntries >= 1 && rawMaxEntries <= MAX_OVERRIDE_ENTRIES_CAP,
    'sanitizeOverrides maxEntries must be in [1, 100000]'
  );
  const maxEntries = Math.trunc(rawMaxEntries);
  const rawMaxText = opts?.maxTextLength === undefined ? MAX_OVERRIDE_TEXT_DEFAULT : Number(opts.maxTextLength);
  invariant(
    Number.isFinite(rawMaxText) && rawMaxText >= 1 && rawMaxText <= MAX_OVERRIDE_TEXT_CAP,
    'sanitizeOverrides maxTextLength must be in [1, 262144]'
  );
  const maxTextLen = Math.trunc(rawMaxText);
  const maxScan = Math.min(MAX_OVERRIDE_ENTRIES_CAP * 2, Math.max(maxEntries * 4, 4096));

  const base = createBlockOverrides();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;

  let editedCount = 0;
  if (raw.edited && typeof raw.edited === 'object' && !Array.isArray(raw.edited)) {
    const editedKeys = Object.keys(raw.edited);
    const limit = Math.min(editedKeys.length, maxScan);
    for (let i = 0; i < limit && editedCount < maxEntries; i++) {
      const k = editedKeys[i];
      if (!k || FORBIDDEN_OVERRIDE_KEYS.has(k)) continue;
      const v = raw.edited[k];
      if (typeof v !== 'string') continue;
      const trimmed = v.trim();
      if (!trimmed) continue;
      base.edited[k] = trimmed.length > maxTextLen ? trimmed.slice(0, maxTextLen) : trimmed;
      editedCount++;
    }
  }

  let hiddenCount = 0;
  if (raw.hidden && typeof raw.hidden === 'object' && !Array.isArray(raw.hidden)) {
    const hiddenKeys = Object.keys(raw.hidden);
    const limit = Math.min(hiddenKeys.length, maxScan);
    for (let i = 0; i < limit && hiddenCount < maxEntries; i++) {
      const k = hiddenKeys[i];
      if (!k || FORBIDDEN_OVERRIDE_KEYS.has(k)) continue;
      if (raw.hidden[k] === true) {
        base.hidden[k] = true;
        hiddenCount++;
      }
    }
  }

  invariant(editedCount <= maxEntries && hiddenCount <= maxEntries, 'sanitizeOverrides exceeded maxEntries bound');
  return base;
}

export function hasVisibleTranslation(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) return false;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b || typeof b !== 'object') continue;
    if (!b.preserve && !b.hidden && typeof b.tr === 'string' && b.tr.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function cmpCodeUnit(a, b) {
  return a < b ? -1 : (a > b ? 1 : 0);
}

function sanitizeTelemetryMeta(meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null;
  const keys = Object.keys(meta);
  const out = {};
  const limit = Math.min(keys.length, MAX_TELEMETRY_META_KEYS);
  let count = 0;
  for (let i = 0; i < limit; i++) {
    const k = keys[i];
    if (!k || FORBIDDEN_OVERRIDE_KEYS.has(k)) continue;
    const v = meta[k];
    if (v === null || typeof v === 'boolean' || typeof v === 'string') {
      out[k] = v;
      count++;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
      count++;
    }
  }
  return count > 0 ? out : null;
}

export function createTelemetryTracker(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const rawSamples = o.maxSamples === undefined ? 256 : Number(o.maxSamples);
  invariant(
    Number.isFinite(rawSamples) && rawSamples >= 1 && rawSamples <= MAX_TELEMETRY_SAMPLES_CAP,
    'telemetry maxSamples must be in [1, 4096]'
  );
  const sampleCap = Math.trunc(rawSamples);

  const rawStages = o.maxStages === undefined ? 64 : Number(o.maxStages);
  invariant(
    Number.isFinite(rawStages) && rawStages >= 1 && rawStages <= MAX_TELEMETRY_STAGES_CAP,
    'telemetry maxStages must be in [1, 256]'
  );
  const stageCap = Math.trunc(rawStages);

  const rawCounters = o.maxCounters === undefined ? 128 : Number(o.maxCounters);
  invariant(
    Number.isFinite(rawCounters) && rawCounters >= 1 && rawCounters <= MAX_TELEMETRY_COUNTERS_CAP,
    'telemetry maxCounters must be in [1, 512]'
  );
  const counterCap = Math.trunc(rawCounters);

  const rawGauges = o.maxGauges === undefined ? 128 : Number(o.maxGauges);
  invariant(
    Number.isFinite(rawGauges) && rawGauges >= 1 && rawGauges <= MAX_TELEMETRY_GAUGES_CAP,
    'telemetry maxGauges must be in [1, 512]'
  );
  const gaugeCap = Math.trunc(rawGauges);

  let clockNow;
  if (o.now !== undefined) {
    invariant(typeof o.now === 'function', 'telemetry now must be a function');
    clockNow = o.now;
  } else if (o.clock && typeof o.clock === 'object') {
    if (typeof o.clock.now === 'function') {
      clockNow = () => o.clock.now();
    } else if (typeof o.clock.now === 'number') {
      clockNow = () => o.clock.now;
    } else {
      invariant(false, 'telemetry clock must provide numeric or function now');
    }
  } else {
    clockNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now());
  }

  const readNow = () => {
    const t = Number(clockNow());
    invariant(Number.isFinite(t), 'telemetry clock returned non-finite timestamp');
    return t;
  };

  const stages = new Map();
  const counters = new Map();
  const gauges = new Map();
  const recentBuf = new Array(sampleCap);
  let recentCount = 0;
  let recentCursor = 0;
  let spanSeq = 0;

  function recordStage(stage, durationMs, meta = null) {
    invariant(typeof stage === 'string' && stage.trim().length > 0, 'telemetry stage must be a non-empty string');
    const name = stage.trim();
    invariant(!FORBIDDEN_OVERRIDE_KEYS.has(name), `telemetry stage name forbidden: ${name}`);
    const dur = Number(durationMs);
    invariant(Number.isFinite(dur) && dur >= 0, 'telemetry durationMs must be a finite non-negative number');

    let bucket = stages.get(name);
    if (!bucket) {
      if (stages.size >= stageCap) {
        const oldest = stages.keys().next().value;
        if (oldest !== undefined) stages.delete(oldest);
      }
      bucket = {
        count: 0,
        totalMs: 0,
        minMs: Infinity,
        maxMs: 0,
        lastMs: 0,
        samples: new Float64Array(sampleCap),
        sampleCount: 0,
        sampleCursor: 0,
      };
      stages.set(name, bucket);
    }

    bucket.count += 1;
    bucket.totalMs += dur;
    if (dur < bucket.minMs) bucket.minMs = dur;
    if (dur > bucket.maxMs) bucket.maxMs = dur;
    bucket.lastMs = dur;
    bucket.samples[bucket.sampleCursor] = dur;
    bucket.sampleCursor = (bucket.sampleCursor + 1) % sampleCap;
    if (bucket.sampleCount < sampleCap) bucket.sampleCount += 1;

    const cleanMeta = sanitizeTelemetryMeta(meta);
    const span = {
      seq: ++spanSeq,
      stage: name,
      durationMs: dur,
      atMs: readNow(),
      meta: cleanMeta,
    };
    recentBuf[recentCursor] = span;
    recentCursor = (recentCursor + 1) % sampleCap;
    if (recentCount < sampleCap) recentCount += 1;

    invariant(stages.size <= stageCap, 'telemetry stages exceeded maxStages');
    invariant(
      bucket.sampleCount <= sampleCap && bucket.minMs <= bucket.maxMs && Number.isFinite(bucket.totalMs),
      'telemetry stage stats invariant violated'
    );
    invariant(recentCount <= sampleCap, 'telemetry recentSpans exceeded maxSamples');

    return {
      seq: span.seq,
      stage: span.stage,
      durationMs: span.durationMs,
      atMs: span.atMs,
      meta: span.meta ? { ...span.meta } : null,
    };
  }

  function startSpan(stage, meta = null) {
    invariant(typeof stage === 'string' && stage.trim().length > 0, 'telemetry stage must be a non-empty string');
    const name = stage.trim();
    invariant(!FORBIDDEN_OVERRIDE_KEYS.has(name), `telemetry stage name forbidden: ${name}`);
    const baseMeta = sanitizeTelemetryMeta(meta);
    const startedAt = readNow();
    let ended = false;
    let settledSpan = null;

    return {
      stage: name,
      startedAt,
      end(extra = null) {
        if (ended) return settledSpan;
        ended = true;
        const endedAt = readNow();
        const dur = Math.max(0, endedAt - startedAt);
        const extraMeta = sanitizeTelemetryMeta(extra);
        let merged = baseMeta;
        if (baseMeta && extraMeta) merged = { ...baseMeta, ...extraMeta };
        else if (extraMeta) merged = extraMeta;
        settledSpan = recordStage(name, dur, merged);
        return settledSpan;
      },
    };
  }

  function incCounter(name, delta = 1) {
    invariant(typeof name === 'string' && name.trim().length > 0, 'telemetry counter name must be a non-empty string');
    const key = name.trim();
    invariant(!FORBIDDEN_OVERRIDE_KEYS.has(key), `telemetry counter name forbidden: ${key}`);
    const d = Number(delta);
    invariant(Number.isFinite(d), 'telemetry counter delta must be finite');
    if (!counters.has(key) && counters.size >= counterCap) {
      const oldest = counters.keys().next().value;
      if (oldest !== undefined) counters.delete(oldest);
    }
    const nextVal = (counters.get(key) || 0) + d;
    invariant(Number.isFinite(nextVal), 'telemetry counter value must remain finite');
    counters.set(key, nextVal);
    invariant(counters.size <= counterCap, 'telemetry counters exceeded maxCounters');
    return nextVal;
  }

  function setGauge(name, value) {
    invariant(typeof name === 'string' && name.trim().length > 0, 'telemetry gauge name must be a non-empty string');
    const key = name.trim();
    invariant(!FORBIDDEN_OVERRIDE_KEYS.has(key), `telemetry gauge name forbidden: ${key}`);
    const v = Number(value);
    invariant(Number.isFinite(v), 'telemetry gauge value must be finite');
    if (!gauges.has(key) && gauges.size >= gaugeCap) {
      const oldest = gauges.keys().next().value;
      if (oldest !== undefined) gauges.delete(oldest);
    }
    gauges.set(key, v);
    invariant(gauges.size <= gaugeCap, 'telemetry gauges exceeded maxGauges');
    return v;
  }

  function reset() {
    stages.clear();
    counters.clear();
    gauges.clear();
    recentBuf.fill(undefined);
    recentCount = 0;
    recentCursor = 0;
    spanSeq = 0;
  }

  function snapshot() {
    const stagesOut = {};
    const stageNames = Array.from(stages.keys()).sort(cmpCodeUnit);
    for (let i = 0; i < stageNames.length; i++) {
      const name = stageNames[i];
      const b = stages.get(name);
      const n = b.sampleCount;
      invariant(n >= 1 && n <= sampleCap && b.count >= n, 'telemetry bucket sampleCount invariant violated');
      const sorted = new Float64Array(n);
      for (let j = 0; j < n; j++) sorted[j] = b.samples[j];
      sorted.sort();
      const p95Idx = Math.min(n - 1, Math.max(0, Math.ceil(n * 0.95) - 1));
      const p95Ms = sorted[p95Idx];
      const avgMs = b.totalMs / b.count;
      invariant(
        Number.isFinite(avgMs) && Number.isFinite(p95Ms) && b.minMs <= p95Ms && p95Ms <= b.maxMs,
        'telemetry snapshot metrics invariant violated'
      );
      stagesOut[name] = {
        count: b.count,
        totalMs: b.totalMs,
        minMs: b.minMs,
        maxMs: b.maxMs,
        avgMs,
        p95Ms,
        lastMs: b.lastMs,
      };
    }

    const countersOut = {};
    const counterNames = Array.from(counters.keys()).sort(cmpCodeUnit);
    for (let i = 0; i < counterNames.length; i++) {
      const k = counterNames[i];
      countersOut[k] = counters.get(k);
    }

    const gaugesOut = {};
    const gaugeNames = Array.from(gauges.keys()).sort(cmpCodeUnit);
    for (let i = 0; i < gaugeNames.length; i++) {
      const k = gaugeNames[i];
      gaugesOut[k] = gauges.get(k);
    }

    const recentSpans = [];
    const startIdx = recentCount < sampleCap ? 0 : recentCursor;
    for (let i = 0; i < recentCount; i++) {
      const sp = recentBuf[(startIdx + i) % sampleCap];
      if (!sp) continue;
      recentSpans.push({
        seq: sp.seq,
        stage: sp.stage,
        durationMs: sp.durationMs,
        atMs: sp.atMs,
        meta: sp.meta ? { ...sp.meta } : null,
      });
    }
    invariant(recentSpans.length <= sampleCap, 'telemetry snapshot recentSpans exceeded maxSamples');

    return {
      stages: stagesOut,
      counters: countersOut,
      gauges: gaugesOut,
      recentSpans,
    };
  }

  return {
    recordStage,
    startSpan,
    incCounter,
    setGauge,
    reset,
    snapshot,
  };
}
