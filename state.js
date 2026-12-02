const DOC_SAMPLE_BYTES = 16384;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const READER_MODES = new Set(['idle', 'ready', 'translating', 'batch', 'exporting']);
const MAX_EVICT_BASE = 64;

function invariant(cond, msg) {
  if (!cond) throw new Error(`state invariant failed: ${msg}`);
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

function sha256Hex(bytes) {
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

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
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

export function transition(state, event) {
  if (!state || !event || typeof event.type !== 'string') return state;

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

    size() {
      return map.size;
    },

    keys() {
      return Array.from(map.keys());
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
