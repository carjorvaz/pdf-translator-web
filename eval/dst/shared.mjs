export const SUITES = ['layout', 'background', 'prompt', 'pool', 'export', 'ocr', 'state', 'cache'];

export const RETAINED_SEEDS = Object.freeze({
  layout: Object.freeze([1, 7, 42]),
  background: Object.freeze([1, 2, 7, 42, 369]),
  prompt: Object.freeze([1, 7, 42]),
  pool: Object.freeze([1, 7, 42]),
  export: Object.freeze([1, 7, 42]),
  ocr: Object.freeze([1, 7, 42]),
  state: Object.freeze([1, 7, 42]),
  cache: Object.freeze([1, 7, 42]),
});

let activeCoverage = null;

export function getActiveCoverage() {
  return activeCoverage;
}

export function setActiveCoverage(cov) {
  const prev = activeCoverage;
  activeCoverage = cov;
  return prev;
}

export async function withCoverage(cov, fn) {
  const prev = activeCoverage;
  activeCoverage = cov;
  try {
    return await fn();
  } finally {
    activeCoverage = prev;
  }
}

export function recordCoverage(tag, count = 1) {
  if (!activeCoverage || !tag) return;
  activeCoverage[tag] = (activeCoverage[tag] || 0) + count;
}

export function mergeCoverage(target, source) {
  if (!source || typeof source !== 'object') return target;
  for (const [k, v] of Object.entries(source)) {
    target[k] = (target[k] || 0) + v;
  }
  return target;
}

export async function shrinkTrace(steps, runSteps, { maxAttempts = 200 } = {}) {
  const input = Array.isArray(steps) ? [...steps] : [];
  const cap = Math.max(1, Math.floor(Number(maxAttempts) || 200));
  let attempts = 0;

  const evalCandidate = async (cand) => {
    attempts++;
    try {
      const res = await runSteps(cand);
      if (typeof res === 'boolean') return { failed: res, violation: null };
      if (res && typeof res === 'object') return { failed: Boolean(res.failed), violation: res.violation ?? null };
      return { failed: false, violation: null };
    } catch (err) {
      return { failed: true, violation: err instanceof DstFailure ? { invariant: err.invariant, message: err.message } : { invariant: 'throw', message: err?.message || String(err) } };
    }
  };

  const initial = await evalCandidate(input);
  if (!initial.failed || input.length <= 1) {
    return {
      shrunk: false,
      originalLength: input.length,
      minimalLength: input.length,
      attempts,
      steps: input,
      violation: initial.violation,
    };
  }

  let best = input;
  let bestViolation = initial.violation;

  let lo = 1;
  let hi = best.length;
  while (lo < hi && attempts < cap) {
    const mid = (lo + hi) >>> 1;
    const prefix = best.slice(0, mid);
    const probe = await evalCandidate(prefix);
    if (probe.failed) {
      best = prefix;
      bestViolation = probe.violation;
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }

  let gran = 2;
  while (best.length > 1 && gran <= best.length && attempts < cap) {
    let reduced = false;
    const chunkSize = Math.max(1, Math.ceil(best.length / gran));
    for (let start = 0; start < best.length && attempts < cap; start += chunkSize) {
      const end = Math.min(best.length, start + chunkSize);
      if (end - start >= best.length) continue;
      const cand = best.slice(0, start).concat(best.slice(end));
      if (cand.length === 0) continue;
      const probe = await evalCandidate(cand);
      if (probe.failed) {
        best = cand;
        bestViolation = probe.violation;
        reduced = true;
        gran = Math.max(2, gran - 1);
        break;
      }
    }
    if (!reduced) {
      if (gran >= best.length) break;
      gran = Math.min(best.length, gran * 2);
    }
  }

  let passImproved = true;
  let singlePasses = 0;
  const maxSinglePasses = Math.min(best.length + 1, 64);
  while (passImproved && best.length > 1 && attempts < cap && singlePasses < maxSinglePasses) {
    passImproved = false;
    singlePasses++;
    for (let i = best.length - 1; i >= 0 && attempts < cap; i--) {
      if (best.length <= 1) break;
      const cand = best.slice(0, i).concat(best.slice(i + 1));
      const probe = await evalCandidate(cand);
      if (probe.failed) {
        best = cand;
        bestViolation = probe.violation;
        passImproved = true;
      }
    }
  }

  return {
    shrunk: best.length < input.length,
    originalLength: input.length,
    minimalLength: best.length,
    attempts,
    steps: best,
    violation: bestViolation,
  };
}

function hashString32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function splitmix32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x9e3779b9) >>> 0;
    let t = a ^ (a >>> 16);
    t = Math.imul(t, 0x21f0aaad);
    t = t ^ (t >>> 15);
    t = Math.imul(t, 0x735a2d97);
    return (t ^ (t >>> 15)) >>> 0;
  };
}

export function createRng(suiteName, seed) {
  const mixed = (hashString32(suiteName) ^ Math.imul((seed >>> 0) + 1, 0x9e3779b1)) >>> 0;
  const sm = splitmix32(mixed);
  let s0 = sm(), s1 = sm(), s2 = sm(), s3 = sm();
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1;

  function nextU32() {
    const x = Math.imul(s1, 5);
    const result = Math.imul((x << 7) | (x >>> 25), 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = (s3 << 11) | (s3 >>> 21);
    return result;
  }

  const next = () => nextU32() / 4294967296;
  const int = (lo, hi) => lo + Math.floor((nextU32() / 4294967296) * (hi - lo + 1));
  const float = (lo, hi) => lo + (nextU32() / 4294967296) * (hi - lo);
  const bool = (p = 0.5) => (nextU32() / 4294967296) < p;
  const pick = (arr) => arr[int(0, arr.length - 1)];
  const shuffle = (arr) => {
    const out = [...arr];
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(0, i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };

  return { nextU32, next, int, float, bool, pick, shuffle };
}

export class DstFailure extends Error {
  constructor(invariant, message, payload = null) {
    super(message);
    this.name = 'DstFailure';
    this.invariant = invariant;
    this.payload = payload;
  }
}

export function check(cond, invariant, message, payload = null) {
  if (!cond) throw new DstFailure(invariant, message, payload);
}

export async function runPart(violations, fn) {
  try {
    await fn();
  } catch (err) {
    if (err instanceof DstFailure) {
      violations.push({
        invariant: err.invariant,
        message: err.message,
        payload: err.payload,
      });
    } else {
      violations.push({
        invariant: 'no-throw',
        message: err?.message || String(err),
        payload: err?.stack ? err.stack.split('\n').slice(0, 3).join(' | ') : null,
      });
    }
  }
}

export function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

export function isValidRgb(c) {
  return (
    Array.isArray(c) &&
    c.length === 3 &&
    c.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255)
  );
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b)) return false;
    if (a.constructor !== b.constructor || a.byteLength !== b.byteLength) return false;
    if (a instanceof DataView) {
      const ua = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
      const ub = new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
      for (let i = 0; i < ua.length; i++) if (ua[i] !== ub[i]) return false;
      return true;
    }
    if (a.length !== b.length) return false;
    if (a instanceof Float32Array || a instanceof Float64Array) {
      for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
      return true;
    }
    if (a instanceof Uint8Array || a instanceof Uint8ClampedArray) {
      const len = a.length;
      if ((a.byteOffset & 3) === 0 && (b.byteOffset & 3) === 0 && len >= 16) {
        const n32 = len >>> 2;
        const a32 = new Uint32Array(a.buffer, a.byteOffset, n32);
        const b32 = new Uint32Array(b.buffer, b.byteOffset, n32);
        for (let i = 0; i < n32; i++) if (a32[i] !== b32[i]) return false;
        for (let i = n32 << 2; i < len; i++) if (a[i] !== b[i]) return false;
        return true;
      }
      for (let i = 0; i < len; i++) if (a[i] !== b[i]) return false;
      return true;
    }
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false;
    for (const [k, v] of a) if (!b.has(k) || !deepEqual(v, b.get(k))) return false;
    return true;
  }
  if (typeof a === 'object') {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (const k of ka) {
      if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

export function compactPayload(payload) {
  if (payload === null || payload === undefined) return '';
  try {
    const s = JSON.stringify(payload);
    return s.length > 260 ? `${s.slice(0, 257)}...` : s;
  } catch {
    return String(payload).slice(0, 260);
  }
}

export const LATIN_WORDS = [
  'bonjour', 'monde', 'exercice', 'mouvement', 'respiration', 'colonne', 'posture',
  'musculation', 'répétition', 'série', 'entraînement', 'progression', 'méthode',
  'équilibre', 'souplesse', 'résistance', 'contrôle', 'position', 'amplitude',
  'séance', 'repos', 'niveau', 'programme', 'technique', 'exécution', 'précision',
  'strength', 'training', 'chapter', 'paragraph', 'alignment', 'contrast', 'layout',
];

export const PAGE_PRESETS = [
  [612, 792],
  [595, 842],
  [792, 612],
  [842, 595],
  [420, 620],
  [792, 1224],
];

export function makeSentence(rng, wordCount, tag = '') {
  const words = [];
  if (tag) words.push(tag);
  for (let i = 0; i < wordCount; i++) words.push(rng.pick(LATIN_WORDS));
  let s = words.join(' ');
  s = s[0].toUpperCase() + s.slice(1);
  if (rng.bool(0.6)) s += rng.pick(['.', ',', ';', '!', '?']);
  return s;
}

export function refMulCtm(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export function randomColor(rng, mode = 'any') {
  if (mode === 'black') return [0, 0, 0];
  if (mode === 'white') return [255, 255, 255];
  if (mode === 'midgray') {
    const v = rng.int(112, 134);
    return [v, Math.max(0, Math.min(255, v + rng.int(-4, 4))), Math.max(0, Math.min(255, v + rng.int(-4, 4)))];
  }
  if (mode === 'dark') return [rng.int(0, 60), rng.int(0, 60), rng.int(0, 60)];
  if (mode === 'light') return [rng.int(200, 255), rng.int(200, 255), rng.int(200, 255)];
  return [rng.int(0, 255), rng.int(0, 255), rng.int(0, 255)];
}

export const UNICODE_FRAGMENTS = [
  'café', 'répétitions', 'séries', 'avant-bras', 'œuvre', 'naïve', 'Łódź', 'über',
  'niño', 'pièce', '日本語', '简体中文', '한국어', 'Ελληνικά', 'Привет', 'مرحبا',
  'שלום', '🔥', '—', '…', '«guillemets»', '“quotes”', '12×3=36', '45°C',
];

export const REFUSAL_PHRASES = [
  "I'm sorry, I cannot translate this.",
  'I cannot provide a translation for garbled text.',
  "I can't translate unreadable symbols.",
  'Sorry, there is no translatable text here.',
  'Unfortunately, the provided text appears to be meaningless.',
  'Please provide the text you would like translated.',
  'This appears to be a nonsensical sequence of characters.',
  'It seems to be garbled OCR noise.',
  'NONE',
  'none.',
  'N/A',
  '   ',
];

export function createVirtualClock() {
  let now = 0;
  let seq = 0;
  const queue = [];

  function schedule(delayMs, fn) {
    const ev = { at: now + Math.max(0, delayMs), seq: ++seq, fn, cancelled: false };
    queue.push(ev);
    return ev;
  }

  function cancel(ev) {
    if (ev) ev.cancelled = true;
  }

  function sleep(delayMs, signal = null) {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      let ev = null;
      const onAbort = () => {
        cancel(ev);
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      ev = schedule(delayMs, () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  function stepNext() {
    let bestIdx = -1;
    for (let i = 0; i < queue.length; i++) {
      const e = queue[i];
      if (e.cancelled) continue;
      if (
        bestIdx === -1 ||
        e.at < queue[bestIdx].at ||
        (e.at === queue[bestIdx].at && e.seq < queue[bestIdx].seq)
      ) {
        bestIdx = i;
      }
    }
    if (bestIdx === -1) return false;
    const [ev] = queue.splice(bestIdx, 1);
    now = ev.at;
    ev.fn();
    return true;
  }

  function pendingCount() {
    let count = 0;
    for (let i = 0; i < queue.length; i++) {
      if (!queue[i].cancelled) count++;
    }
    return count;
  }

  return {
    get now() { return now; },
    schedule,
    cancel,
    sleep,
    stepNext,
    pendingCount,
  };
}

export function makeRandomBytes(rng, len) {
  const buf = new Uint8Array(len);
  let i = 0;
  while (i + 4 <= len) {
    const u = rng.nextU32();
    buf[i] = u & 0xff;
    buf[i + 1] = (u >>> 8) & 0xff;
    buf[i + 2] = (u >>> 16) & 0xff;
    buf[i + 3] = (u >>> 24) & 0xff;
    i += 4;
  }
  while (i < len) buf[i++] = rng.int(0, 255);
  return buf;
}
