#!/usr/bin/env node

import { pathToFileURL } from 'node:url';
import { availableParallelism } from 'node:os';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  PDFDocument, StandardFonts, ParseSpeeds, rgb, degrees,
  PDFName, PDFArray, PDFDict, PDFRawStream,
} from '../vendor/pdf-lib.esm.min.js';
import * as layoutMod from '../layout.js';
import {
  extractDigitalBlocks, groupOcrItems, measureTypography, harmonizeTiers,
  harmonizeBlockWeights, computeSafeSlack, coordinateTierSizes, dehyphenate, isNoiseText,
} from '../layout.js';
import * as backgroundMod from '../background.js';
import {
  relLuminance, contrastRatio, pickInk, sampleInkAndWeight, sampleBlockColors, rgbCss,
} from '../background.js';
import * as promptMod from '../prompt.js';
import {
  LANGUAGES, isNonLatinLang, normText, parseGlossary, lookupGlossaryExact, glossaryNoteFor,
  buildSystemPrompt, estimateMaxTokens, buildTranslateGemmaMessages,
  isRefusal, cleanOutput, aggregateShardProgress,
} from '../prompt.js';
import * as translatorMod from '../translator.js';
import { runConcurrentPool, translateText, cancelActive, isLocalWorkerReady, resetWorker } from '../translator.js';
import * as exportMod from '../export.js';
import { exportPdf, winAnsi } from '../export.js';

const ocrMod = await import('../ocr.js').catch(() => null);
const stateMod = await import('../state.js').catch(() => null);
const truetypeMod = await import('../truetype.js').catch(() => null);
const cacheMod = await import('../cache.js').catch(() => null);
const ocrWorkerMod = await import('../workers/ocr.worker.js').catch(() => null);
const layoutWorkerMod = await import('../workers/layout.worker.js').catch(() => null);
const translateWorkerMod = await import('../workers/translate.worker.js').catch(() => null);

export const SUITES = ['layout', 'background', 'prompt', 'pool', 'export', 'ocr', 'state', 'cache'];

export const RETAINED_SEEDS = Object.freeze({
  layout: Object.freeze([1, 7, 42]),
  background: Object.freeze([1, 7, 42, 369]),
  prompt: Object.freeze([1, 7, 42]),
  pool: Object.freeze([1, 7, 42]),
  export: Object.freeze([1, 7, 42]),
  ocr: Object.freeze([1, 7, 42]),
  state: Object.freeze([1, 7, 42]),
  cache: Object.freeze([1, 7, 42]),
});

let activeCoverage = null;

function recordCoverage(tag, count = 1) {
  if (!activeCoverage || !tag) return;
  activeCoverage[tag] = (activeCoverage[tag] || 0) + count;
}

function mergeCoverage(target, source) {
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

class DstFailure extends Error {
  constructor(invariant, message, payload = null) {
    super(message);
    this.name = 'DstFailure';
    this.invariant = invariant;
    this.payload = payload;
  }
}

function check(cond, invariant, message, payload = null) {
  if (!cond) throw new DstFailure(invariant, message, payload);
}

async function runPart(violations, fn) {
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

function isFiniteNum(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

function isValidRgb(c) {
  return (
    Array.isArray(c) &&
    c.length === 3 &&
    c.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 255)
  );
}

function deepEqual(a, b) {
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

function compactPayload(payload) {
  if (payload === null || payload === undefined) return '';
  try {
    const s = JSON.stringify(payload);
    return s.length > 260 ? `${s.slice(0, 257)}...` : s;
  } catch {
    return String(payload).slice(0, 260);
  }
}

const LATIN_WORDS = [
  'bonjour', 'monde', 'exercice', 'mouvement', 'respiration', 'colonne', 'posture',
  'musculation', 'répétition', 'série', 'entraînement', 'progression', 'méthode',
  'équilibre', 'souplesse', 'résistance', 'contrôle', 'position', 'amplitude',
  'séance', 'repos', 'niveau', 'programme', 'technique', 'exécution', 'précision',
  'strength', 'training', 'chapter', 'paragraph', 'alignment', 'contrast', 'layout',
];

const HYPHEN_PAIRS = [
  ['entraîne-', 'ment'],
  ['demon-', 'strates'],
  ['compu-', 'tation'],
  ['progres-', 'sion'],
  ['équili-', 'brer'],
  ['avant-', 'bras'],
  ['auto-', 'nomie'],
];

const NON_JOIN_PAIRS = [
  ['Word-', 'Upper'],
  ['X-', 'ray'],
  ['3-', 'part'],
  ['a-', 'bc'],
];

const FONT_NAMES = [
  { name: 'Times-Roman', style: { fontFamily: 'serif' } },
  { name: 'Times-Bold', style: { fontFamily: 'serif' } },
  { name: 'Times-Italic', style: { fontFamily: 'serif' } },
  { name: 'Helvetica', style: { fontFamily: 'sans-serif' } },
  { name: 'Helvetica-Bold', style: { fontFamily: 'sans-serif' } },
  { name: 'Helvetica-BoldOblique', style: { fontFamily: 'sans-serif' } },
  { name: 'Courier-Bold', style: { fontFamily: 'monospace' } },
  { name: 'Garamond-Regular', style: { fontFamily: 'serif' } },
];

const PAGE_PRESETS = [
  [612, 792],
  [595, 842],
  [792, 612],
  [842, 595],
  [420, 620],
  [792, 1224],
];

function makeSentence(rng, wordCount, tag = '') {
  const words = [];
  if (tag) words.push(tag);
  for (let i = 0; i < wordCount; i++) words.push(rng.pick(LATIN_WORDS));
  let s = words.join(' ');
  s = s[0].toUpperCase() + s.slice(1);
  if (rng.bool(0.6)) s += rng.pick(['.', ',', ';', '!', '?']);
  return s;
}

function checkBlockInvariants(blocks, pageW, pageH, ctx) {
  const seenIds = new Set();
  const validAligns = new Set(['left', 'center', 'right', 'justify']);

  for (const b of blocks) {
    check(!seenIds.has(b.id), 'layout.unique-id', `duplicate block id ${b.id}`, { ...ctx, id: b.id });
    seenIds.add(b.id);

    check(b.kind === 'prose' || b.kind === 'label', 'layout.valid-kind', `invalid block kind ${b.kind}`, { ...ctx, b });
    check(typeof b.text === 'string' && b.text.trim().length > 0, 'layout.non-empty-text', 'block has empty text', { ...ctx, id: b.id });
    check(!isNoiseText(b.text), 'layout.no-noise-block', `noise block survived filtering: ${JSON.stringify(b.text)}`, { ...ctx, text: b.text });

    const { x, y, w, h } = b.box || {};
    check(
      isFiniteNum(x) && isFiniteNum(y) && isFiniteNum(w) && isFiniteNum(h),
      'layout.finite-box',
      `non-finite box ${JSON.stringify(b.box)}`,
      { ...ctx, id: b.id, box: b.box }
    );
    check(w > 0 && h > 0, 'layout.positive-box-dims', `box has non-positive dims w=${w}, h=${h}`, { ...ctx, id: b.id, box: b.box });
    check(
      x >= -1e-6 && y >= -1e-6 && x + w <= pageW + 1e-6 && y + h <= pageH + 1e-6,
      'layout.box-clamped-to-page',
      `box [${x}, ${y}, ${x + w}, ${y + h}] exceeds page [0, 0, ${pageW}, ${pageH}]`,
      { ...ctx, id: b.id, box: b.box, pageW, pageH, text: b.text.slice(0, 40) }
    );

    check(isFiniteNum(b.size) && b.size >= 6 && b.size <= 48, 'layout.valid-font-size', `invalid font size ${b.size}`, { ...ctx, id: b.id, size: b.size });
    check(isFiniteNum(b.lineHeight) && b.lineHeight >= 1.12 && b.lineHeight <= 1.38, 'layout.valid-line-height', `invalid lineHeight ${b.lineHeight}`, { ...ctx, id: b.id, lineHeight: b.lineHeight });
    check(isFiniteNum(b.pitch) && b.pitch > 0, 'layout.valid-pitch', `invalid pitch ${b.pitch}`, { ...ctx, id: b.id, pitch: b.pitch });
    check(validAligns.has(b.align), 'layout.valid-align', `invalid align ${b.align}`, { ...ctx, id: b.id, align: b.align });
    check(isFiniteNum(b.indent) && b.indent >= 0, 'layout.valid-indent', `invalid indent ${b.indent}`, { ...ctx, id: b.id, indent: b.indent });
    check(typeof b.bold === 'boolean' && typeof b.italic === 'boolean', 'layout.boolean-style', 'bold/italic must be boolean', { ...ctx, id: b.id });
  }

  const tierProps = new Map();
  for (const b of blocks) {
    if (b.kind === 'prose') {
      check(
        Number.isInteger(b.tier) && b.tier >= 0,
        'layout.prose-has-tier',
        `prose block missing valid tier: ${b.tier}`,
        { ...ctx, id: b.id, tier: b.tier }
      );
      check(
        Math.abs(b.pitch - b.size * b.lineHeight) <= 0.02,
        'layout.tier-pitch-consistency',
        `pitch ${b.pitch} != size*lineHeight (${b.size}*${b.lineHeight})`,
        { ...ctx, id: b.id, size: b.size, lineHeight: b.lineHeight, pitch: b.pitch }
      );
      const prev = tierProps.get(b.tier);
      if (prev) {
        check(
          prev.size === b.size && prev.lineHeight === b.lineHeight && prev.pitch === b.pitch,
          'layout.tier-uniformity',
          `blocks in tier ${b.tier} disagree: ${JSON.stringify(prev)} vs ${JSON.stringify({ size: b.size, lineHeight: b.lineHeight, pitch: b.pitch })}`,
          { ...ctx, tier: b.tier }
        );
      } else {
        tierProps.set(b.tier, { size: b.size, lineHeight: b.lineHeight, pitch: b.pitch });
      }
    } else {
      check(b.tier === undefined, 'layout.label-no-tier', `label block unexpectedly assigned tier ${b.tier}`, { ...ctx, id: b.id });
    }
  }
}

function checkSlackAndTierCoordination(blocks, pageH, rng, ctx) {
  const withBg = blocks.map((b) => ({
    ...b,
    bg: { confident: rng.bool(0.8), inkRatio: +rng.float(0.12, 0.58).toFixed(3) },
  }));

  const slack = computeSafeSlack(withBg, pageH);
  check(slack instanceof Map, 'layout.slack-is-map', 'computeSafeSlack must return a Map', ctx);
  for (const b of withBg) {
    check(slack.has(b.id), 'layout.slack-covers-all', `missing slack for block ${b.id}`, ctx);
    const s = slack.get(b.id);
    check(isFiniteNum(s) && s >= 0, 'layout.slack-non-negative', `invalid slack ${s} for block ${b.id}`, { ...ctx, id: b.id, s });
    if (b.kind !== 'prose' || b.bg.confident === false) {
      check(s === 0, 'layout.slack-zero-when-ineligible', `ineligible block ${b.id} got slack ${s}`, { ...ctx, id: b.id, kind: b.kind, confident: b.bg.confident, s });
    }
    if (s > 0) {
      const bottom = b.box.y + b.box.h;
      check(
        bottom + s <= pageH + 1e-6,
        'layout.slack-within-page',
        `slack pushes block ${b.id} past page bottom (${bottom} + ${s} > ${pageH})`,
        { ...ctx, id: b.id, bottom, s, pageH }
      );
      for (const o of withBg) {
        if (o.id === b.id) continue;
        const horizOverlap = o.box.x < b.box.x + b.box.w && o.box.x + o.box.w > b.box.x;
        if (horizOverlap && o.box.y >= bottom - 1) {
          check(
            bottom + s <= o.box.y + 1e-6,
            'layout.slack-no-collision',
            `slack collides with block ${o.id} (${bottom} + ${s} > ${o.box.y})`,
            { ...ctx, id: b.id, otherId: o.id, bottom, s, otherTop: o.box.y }
          );
        }
      }
    }
  }

  const minRatio = rng.pick([0.78, 0.82, 0.86]);
  const fittedById = new Map();
  for (const b of withBg) {
    if (b.kind !== 'prose') continue;
    const mode = rng.int(0, 3);
    const sz = mode === 0
      ? b.size
      : mode === 1
        ? +(b.size * rng.float(minRatio + 0.01, 0.99)).toFixed(2)
        : mode === 2
          ? +(b.size * rng.float(0.45, minRatio - 0.03)).toFixed(2)
          : b.size;
    fittedById.set(b.id, Math.max(5.5, sz));
  }
  const coordinated = coordinateTierSizes(withBg, fittedById, minRatio);
  for (const [id, own] of fittedById) {
    const out = coordinated.get(id);
    check(isFiniteNum(out) && out > 0, 'layout.coord-positive', `invalid coordinated size ${out}`, { ...ctx, id, own, out });
    check(out <= own + 1e-9, 'layout.coord-never-inflates', `coordinated size ${out} exceeded fitted size ${own}`, { ...ctx, id, own, out });
  }

  const byTier = new Map();
  for (const b of withBg) {
    if (b.kind !== 'prose' || typeof b.tier !== 'number' || !fittedById.has(b.id)) continue;
    if (!byTier.has(b.tier)) byTier.set(b.tier, []);
    byTier.get(b.tier).push(b);
  }
  for (const [tier, arr] of byTier) {
    if (arr.length < 2) continue;
    const canon = arr[0].size || 10.5;
    const floor = +(canon * minRatio).toFixed(2);
    const inBand = arr.filter((b) => fittedById.get(b.id) >= floor);
    const outliers = arr.filter((b) => fittedById.get(b.id) < floor);
    if (inBand.length > 0) {
      const expected = Math.min(...inBand.map((b) => fittedById.get(b.id)));
      for (const b of inBand) {
        check(
          coordinated.get(b.id) === expected,
          'layout.coord-inband-uniform',
          `in-band block ${b.id} in tier ${tier} got ${coordinated.get(b.id)}, expected ${expected}`,
          { ...ctx, tier, id: b.id, expected, got: coordinated.get(b.id) }
        );
      }
    }
    for (const b of outliers) {
      check(
        coordinated.get(b.id) === fittedById.get(b.id),
        'layout.coord-outlier-isolated',
        `cramped outlier ${b.id} in tier ${tier} changed from ${fittedById.get(b.id)} to ${coordinated.get(b.id)}`,
        { ...ctx, tier, id: b.id }
      );
    }
  }

  const prevDigitalBolds = new Map(withBg.filter((b) => b.source !== 'ocr').map((b) => [b.id, b.bold]));
  const copy1 = withBg.map((b) => ({ ...b, bg: { ...b.bg } }));
  const copy2 = withBg.map((b) => ({ ...b, bg: { ...b.bg } }));
  harmonizeBlockWeights(copy1);
  harmonizeBlockWeights(copy2);
  check(deepEqual(copy1, copy2), 'layout.weights-deterministic', 'harmonizeBlockWeights is non-deterministic', ctx);
  for (const b of copy1) {
    check(typeof b.bold === 'boolean', 'layout.weights-boolean', `non-boolean bold on block ${b.id}`, ctx);
    if (b.source !== 'ocr') {
      check(b.bold === prevDigitalBolds.get(b.id), 'layout.weights-preserves-digital', `digital block ${b.id} bold mutated`, ctx);
    }
  }
}

const DEFAULT_PDF_OPS = {
  save: 10,
  restore: 11,
  transform: 12,
  beginText: 31,
  endText: 32,
  setTextRenderingMode: 38,
  showText: 44,
  showSpacedText: 45,
  nextLineShowText: 46,
  nextLineSetSpacingShowText: 47,
  paintImageXObject: 85,
  paintInlineImageXObject: 86,
  paintImageMaskXObject: 83,
  paintImageXObjectRepeat: 88,
};

const BENIGN_PDF_OPS = [1, 13, 14, 15, 21, 31, 44, 59, 91];
const TEXT_BENIGN_PDF_OPS = [1, 13, 14, 15, 21, 59, 91];

function computePairwiseMaxOverlapArea(blocks) {
  let maxArea = 0;
  let worstPair = null;
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i]?.box;
    if (!a) continue;
    for (let j = i + 1; j < blocks.length; j++) {
      const b = blocks[j]?.box;
      if (!b) continue;
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox > 0 && oy > 0) {
        const area = ox * oy;
        if (area > maxArea) {
          maxArea = area;
          worstPair = {
            aId: blocks[i].id,
            bId: blocks[j].id,
            ox: +ox.toFixed(2),
            oy: +oy.toFixed(2),
            area: +area.toFixed(2),
            aText: String(blocks[i].text || '').slice(0, 32),
            bText: String(blocks[j].text || '').slice(0, 32),
          };
        }
      }
    }
  }
  return { maxArea: +maxArea.toFixed(3), worstPair };
}

function refEvalInvisibleOcrLayer(opList, ops = DEFAULT_PDF_OPS) {
  if (!opList || !Array.isArray(opList.fnArray) || !Array.isArray(opList.argsArray)) {
    return { isInvisible: false, totalTextOps: 0, invisibleTextOps: 0 };
  }
  const textOps = new Set([
    ops.showText,
    ops.showSpacedText,
    ops.nextLineShowText,
    ops.nextLineSetSpacingShowText,
  ]);
  const stack = [];
  let trMode = 0;
  let totalTextOps = 0;
  let invisibleTextOps = 0;

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    if (fn === ops.save) {
      stack.push(trMode);
    } else if (fn === ops.restore) {
      trMode = stack.length > 0 ? stack.pop() : 0;
    } else if (fn === ops.setTextRenderingMode) {
      const args = opList.argsArray[i];
      if (Array.isArray(args) && isFiniteNum(args[0])) trMode = args[0];
    } else if (textOps.has(fn)) {
      totalTextOps++;
      if (trMode === 3) invisibleTextOps++;
    }
  }
  return {
    isInvisible: totalTextOps > 0 && (invisibleTextOps / totalTextOps) >= 0.85,
    totalTextOps,
    invisibleTextOps,
  };
}

function generateRandomInvisibleOcrOpList(rng, ops, mode) {
  const fnArray = [];
  const argsArray = [];
  const textOpChoices = [
    ops.showText,
    ops.showSpacedText,
    ops.nextLineShowText,
    ops.nextLineSetSpacingShowText,
  ];
  const emit = (fn, args = []) => { fnArray.push(fn); argsArray.push(args); };
  const emitBenign = () => emit(rng.pick(TEXT_BENIGN_PDF_OPS), [rng.int(0, 50)]);
  const emitText = () => emit(rng.pick(textOpChoices), [['glyph']]);

  if (rng.bool(0.5)) {
    for (let k = 0; k < rng.int(1, 2); k++) emit(ops.restore, []);
  }

  if (mode === 'no-text') {
    emit(ops.save, []);
    emit(ops.setTextRenderingMode, [3]);
    emitBenign();
    emit(ops.restore, []);
    return { fnArray, argsArray };
  }

  const totalGroups = rng.int(10, 22);
  const targetInvis = mode === 'invisible'
    ? rng.int(Math.ceil(totalGroups * 0.90), totalGroups)
    : rng.int(0, Math.floor(totalGroups * 0.70));
  const flags = Array.from({ length: totalGroups }, (_, i) => i < targetInvis);
  const shuffledFlags = rng.shuffle(flags);

  for (const wantInvis of shuffledFlags) {
    if (rng.bool(0.35)) emitBenign();
    if (wantInvis) {
      const depth = rng.int(1, 3);
      for (let d = 0; d < depth; d++) emit(ops.save, []);
      emit(ops.setTextRenderingMode, [3]);
      if (rng.bool(0.35)) {
        emit(ops.save, []);
        emit(ops.setTextRenderingMode, [rng.pick([0, 1, 2])]);
        emitBenign();
        emit(ops.restore, []);
      }
      emitText();
      for (let d = 0; d < depth; d++) emit(ops.restore, []);
    } else {
      if (rng.bool(0.45)) {
        emit(ops.save, []);
        emit(ops.setTextRenderingMode, [3]);
        emitBenign();
        emit(ops.restore, []);
      }
      emit(ops.save, []);
      if (rng.bool(0.5)) emit(ops.setTextRenderingMode, [rng.pick([0, 1, 2, 4])]);
      emitText();
      emit(ops.restore, []);
    }
  }

  if (rng.bool(0.4)) emit(ops.restore, []);
  return { fnArray, argsArray };
}

function refMulCtm(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function refEvalFullPageImage(opList, pageW, pageH, ops = DEFAULT_PDF_OPS) {
  if (!opList || !Array.isArray(opList.fnArray) || !Array.isArray(opList.argsArray)) {
    return { hasFullPage: false, maxAreaRatio: 0 };
  }
  if (!isFiniteNum(pageW) || !isFiniteNum(pageH) || pageW <= 0 || pageH <= 0) {
    return { hasFullPage: false, maxAreaRatio: 0 };
  }
  const pageArea = pageW * pageH;
  const threshold = 0.65 * pageArea;
  const imageOps = new Set([
    ops.paintImageXObject,
    ops.paintInlineImageXObject,
    ops.paintImageMaskXObject,
    ops.paintImageXObjectRepeat,
  ]);
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let hasFullPage = false;
  let maxAreaRatio = 0;

  for (let i = 0; i < opList.fnArray.length; i++) {
    const fn = opList.fnArray[i];
    if (fn === ops.save) {
      stack.push(ctm.slice());
    } else if (fn === ops.restore) {
      ctm = stack.length > 0 ? stack.pop() : [1, 0, 0, 1, 0, 0];
    } else if (fn === ops.transform) {
      const a = opList.argsArray[i];
      if (Array.isArray(a) && a.length >= 6 && a.slice(0, 6).every(isFiniteNum)) {
        ctm = refMulCtm(ctm, a);
      }
    } else if (imageOps.has(fn)) {
      const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
      if (isFiniteNum(area)) {
        const ratio = area / pageArea;
        if (ratio > maxAreaRatio) maxAreaRatio = ratio;
        if (area >= threshold) hasFullPage = true;
      }
    }
  }
  return { hasFullPage, maxAreaRatio };
}

function makeChainedTransformsForArea(rng, targetArea, pageW, pageH) {
  const ar = rng.float(0.55, 1.85);
  let w = Math.sqrt(targetArea * ar);
  let h = Math.sqrt(targetArea / ar);
  const sxSign = rng.bool(0.25) ? -1 : 1;
  const sySign = rng.bool(0.35) ? -1 : 1;
  const mats = [];

  if (rng.bool(0.75)) {
    mats.push([1, 0, 0, 1, +rng.float(-30, pageW * 0.4).toFixed(2), +rng.float(-30, pageH * 0.4).toFixed(2)]);
  }

  const rotMode = rng.int(0, 4);
  if (rotMode === 1) {
    mats.push([0, 1, -1, 0, +rng.float(0, pageW).toFixed(2), +rng.float(0, pageH).toFixed(2)]);
  } else if (rotMode === 2) {
    mats.push([-1, 0, 0, -1, +rng.float(0, pageW).toFixed(2), +rng.float(0, pageH).toFixed(2)]);
  } else if (rotMode === 3) {
    mats.push([0, -1, 1, 0, +rng.float(0, pageW).toFixed(2), +rng.float(0, pageH).toFixed(2)]);
  } else if (rotMode === 4) {
    const theta = rng.float(0.15, 6.1);
    const c = Math.cos(theta);
    const s = Math.sin(theta);
    mats.push([c, s, -s, c, +rng.float(-20, 40).toFixed(2), +rng.float(-20, 40).toFixed(2)]);
  }

  const skewMode = rng.int(0, 2);
  if (skewMode === 1) {
    const k = rng.float(-0.55, 0.55);
    mats.push(rng.bool(0.5) ? [1, 0, k, 1, 0, 0] : [1, k, 0, 1, 0, 0]);
  } else if (skewMode === 2) {
    const shX = rng.float(-0.42, 0.42);
    const shY = rng.float(-0.42, 0.42);
    const skewDet = Math.abs(1 - shX * shY);
    w /= Math.sqrt(skewDet);
    h /= Math.sqrt(skewDet);
    mats.push([1, shY, shX, 1, 0, 0]);
  }

  if (rng.bool(0.55)) {
    const kX = rng.float(0.25, 3.5);
    const kY = rng.float(0.25, 3.5);
    mats.push([kX, 0, 0, kY, +rng.float(-10, 20).toFixed(2), +rng.float(-10, 20).toFixed(2)]);
    mats.push([(sxSign * w) / kX, 0, 0, (sySign * h) / kY, +rng.float(-10, 20).toFixed(2), +rng.float(-10, 20).toFixed(2)]);
  } else {
    mats.push([sxSign * w, 0, 0, sySign * h, +rng.float(-15, 30).toFixed(2), +rng.float(-15, 30).toFixed(2)]);
  }

  return rng.shuffle(mats);
}

function generateRandomOpList(rng, pageW, pageH, ops, wantFullPage) {
  const fnArray = [];
  const argsArray = [];
  const pageArea = pageW * pageH;
  const imageKinds = [
    { op: ops.paintImageXObject, mkArgs: (idx) => [`img_p0_${idx}`, 120, 120] },
    { op: ops.paintInlineImageXObject, mkArgs: () => [{ width: 120, height: 120 }] },
    { op: ops.paintImageMaskXObject, mkArgs: () => [{ width: 64, height: 64 }] },
    { op: ops.paintImageXObjectRepeat, mkArgs: (idx) => [`img_rep_${idx}`, 1, 1, [0, 0]] },
  ];
  let imgCounter = 0;

  const emit = (fn, args = []) => {
    fnArray.push(fn);
    argsArray.push(args);
  };
  const emitBenign = () => {
    emit(rng.pick(BENIGN_PDF_OPS), [rng.int(0, 100)]);
  };
  const emitImage = () => {
    const chosen = rng.pick(imageKinds);
    emit(chosen.op, chosen.mkArgs(++imgCounter));
  };
  const emitNestedTransformsAndPaint = (mats, depth, paint = true) => {
    const perLevel = Math.max(1, Math.ceil(mats.length / depth));
    let mIdx = 0;
    for (let d = 0; d < depth; d++) {
      emit(ops.save, []);
      if (rng.bool(0.35)) emitBenign();
      const end = d === depth - 1 ? mats.length : Math.min(mats.length, mIdx + perLevel);
      while (mIdx < end) emit(ops.transform, mats[mIdx++]);
    }
    if (paint) emitImage();
    if (rng.bool(0.35)) emitBenign();
    for (let d = 0; d < depth; d++) emit(ops.restore, []);
  };

  if (rng.bool(0.75)) {
    const extra = rng.int(1, 3);
    for (let i = 0; i < extra; i++) emit(ops.restore, []);
  }

  const numBlocks = rng.int(3, 7);
  const useRootFull = wantFullPage && rng.bool(0.2);
  const fullBlockIdx = wantFullPage && !useRootFull ? rng.int(0, numBlocks - 1) : -1;

  for (let bi = 0; bi < numBlocks; bi++) {
    if (rng.bool(0.45)) emitBenign();
    if (rng.bool(0.35)) emit(ops.restore, []);

    if (bi === fullBlockIdx) {
      const mats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.70, 1.15), pageW, pageH);
      const depth = rng.int(1, 3);
      emitNestedTransformsAndPaint(mats, depth, true);
    } else {
      const pattern = rng.int(0, 2);
      if (pattern === 0) {
        const mats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.01, 0.56), pageW, pageH);
        emitNestedTransformsAndPaint(mats, rng.int(1, 3), true);
      } else if (pattern === 1) {
        const decoyMats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.82, 1.28), pageW, pageH);
        emitNestedTransformsAndPaint(decoyMats, rng.int(1, 2), false);
        const smallMats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.03, 0.38), pageW, pageH);
        emitNestedTransformsAndPaint(smallMats, 1, true);
      } else {
        const outerMats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.85, 1.25), pageW, pageH);
        emit(ops.save, []);
        for (const m of outerMats) emit(ops.transform, m);
        emit(ops.save, []);
        const shrink = rng.float(0.15, 0.54);
        emit(ops.transform, [shrink, 0, 0, shrink, 0, 0]);
        emitImage();
        emit(ops.restore, []);
        emit(ops.restore, []);
      }
    }
  }

  if (rng.bool(0.55)) {
    const extra = rng.int(1, 2);
    for (let i = 0; i < extra; i++) emit(ops.restore, []);
  }

  if (useRootFull) {
    const mats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.72, 1.12), pageW, pageH);
    for (const m of mats) emit(ops.transform, m);
    emitImage();
  } else if (rng.bool(0.3)) {
    const mats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.02, 0.42), pageW, pageH);
    for (const m of mats) emit(ops.transform, m);
    emitImage();
  }

  return { fnArray, argsArray };
}

async function runLayoutSeed(seed, rng, violations) {
  const numCols = rng.int(1, 3);
  const validPresets = PAGE_PRESETS.filter(([w]) => (numCols === 3 ? w >= 595 : numCols === 2 ? w >= 480 : true));
  const [rawW, rawH] = rng.bool(0.75)
    ? rng.pick(validPresets)
    : [rng.int(numCols === 3 ? 600 : numCols === 2 ? 480 : 380, 900), rng.int(520, 1200)];
  const scale = rng.pick([1, 1.25, 1.5, 2]);
  const pageW = rawW * scale;
  const pageH = rawH * scale;
  const viewport = { width: pageW, height: pageH, scale, transform: [scale, 0, 0, -scale, 0, pageH] };

  const baseSize = numCols >= 2 ? rng.float(9.0, 11.5) : rng.float(9.5, 13.5);
  const marginX = Math.max(24, Math.floor(rawW * 0.05));
  const gutter = Math.max(30, Math.ceil(baseSize * 2.8));
  const colW = Math.floor((rawW - marginX * 2 - gutter * (numCols - 1)) / numCols);

  const styles = {};
  FONT_NAMES.forEach((f, idx) => { styles[`f${idx}`] = f.style; });

  const items = [];
  const rotatedSentinels = [];

  for (let col = 0; col < numCols; col++) {
    const colX = marginX + col * (colW + gutter);
    const numParas = rng.int(1, 3);
    let yTop = rng.float(50, 90);
    const colTag = `COLTAG${col}X`;

    for (let p = 0; p < numParas; p++) {
      const fIdx = rng.int(0, FONT_NAMES.length - 1);
      const fontName = FONT_NAMES[fIdx].name;
      const paraSize = (numCols === 1 && p === 0 && rng.bool(0.4))
        ? rng.float(16, 22)
        : baseSize * rng.float(0.96, 1.04);
      const paraPitch = paraSize * rng.float(1.22, 1.40);
      const lineCount = (p === 0 && paraSize > 15) ? 1 : rng.int(2, 5);
      const useHyphen = lineCount >= 2 && rng.bool(0.5);
      const hypPair = rng.pick(HYPHEN_PAIRS);

      for (let li = 0; li < lineCount; li++) {
        if (yTop + paraSize > rawH - 45) break;
        const yPdf = rawH - (yTop + paraSize * 0.85);
        let lineText;
        if (useHyphen && li === 0) {
          lineText = `${colTag} ${makeSentence(rng, rng.int(2, 4)).replace(/[.,;!?]$/, '')} ${hypPair[0]}`;
        } else if (useHyphen && li === 1) {
          lineText = `${hypPair[1]} ${makeSentence(rng, rng.int(2, 4))}`;
        } else {
          lineText = makeSentence(rng, rng.int(3, 5), li === 0 ? colTag : '');
        }

        const parts = lineText.split(' ');
        const spanCount = Math.min(parts.length, rng.int(1, 3));
        const chunkSize = Math.ceil(parts.length / spanCount);
        let cx = colX + (li === 0 && lineCount >= 3 && rng.bool(0.3) ? paraSize * 1.4 : 0);
        const maxRight = colX + colW - 2;

        for (let si = 0; si < spanCount; si++) {
          const slice = parts.slice(si * chunkSize, (si + 1) * chunkSize).join(' ');
          if (!slice) continue;
          const avail = maxRight - cx;
          if (avail < 12) break;
          const spanW = Math.min(avail, Math.max(10, slice.length * paraSize * 0.42));
          const byJitter = rng.float(-0.6, 0.6);
          items.push({
            str: slice,
            width: spanW,
            fontName,
            transform: [paraSize, 0, 0, paraSize, cx, yPdf + byJitter],
          });
          cx += spanW + paraSize * 0.35;
        }

        if (rng.bool(0.15) && cx + 10 < maxRight) {
          items.push({
            str: 'A',
            width: 8,
            fontName,
            transform: [paraSize, 0, 0, paraSize * 2.1, cx, yPdf],
          });
        }
        yTop += paraPitch;
      }
      yTop += paraPitch * rng.float(0.9, 1.5);
    }
  }

  const rotCount = rng.int(1, 3);
  for (let r = 0; r < rotCount; r++) {
    const sentinel = `ROTATEDSENTINEL${seed}R${r}`;
    rotatedSentinels.push(sentinel);
    const kind = rng.int(0, 2);
    const rx = rng.float(15, rawW - 30);
    const ry = rng.float(80, rawH - 80);
    const transform = kind === 0
      ? [0, 14, -14, 0, rx, ry]
      : kind === 1
        ? [0, -12, 12, 0, rx, ry]
        : [10, 10, -10, 10, rx, ry];
    items.push({ str: sentinel, width: 80, fontName: 'Helvetica', transform });
  }

  items.push({
    str: `https://scanner.example.test/page-${seed}`,
    width: 150,
    fontName: 'Helvetica',
    transform: [8, 0, 0, 8, rawW * 0.3, 14],
  });

  let injectedOutlier = false;
  if (rng.bool(0.25)) {
    injectedOutlier = true;
    const edge = rng.int(0, 3);
    const ox = edge === 0 ? rawW + rng.float(4, 25) : edge === 1 ? -rng.float(15, 40) : rng.float(30, rawW - 60);
    const oy = edge === 2 ? -rng.float(10, 30) : edge === 3 ? rawH + rng.float(10, 30) : rng.float(60, rawH - 60);
    items.push({
      str: 'Cropped margin running note',
      width: 110,
      fontName: 'Helvetica',
      transform: [10, 0, 0, 10, ox, oy],
    });
  }

  const tc = { items: rng.shuffle(items), styles };
  const digCtx = { stage: 'digital', rawW, rawH, scale, numCols, injectedOutlier };
  let digBlocks = [];
  let digAlphaChars = 0;

  await runPart(violations, () => {
    const dig1 = extractDigitalBlocks(tc, viewport);
    const dig2 = extractDigitalBlocks(structuredClone(tc), viewport);
    digBlocks = dig1.blocks;
    digAlphaChars = dig1.alphaChars;
    check(deepEqual(dig1, dig2), 'layout.digital-deterministic', 'extractDigitalBlocks is non-deterministic', digCtx);
    check(typeof dig1.isDigital === 'boolean' && isFiniteNum(dig1.alphaChars), 'layout.digital-shape', 'invalid return shape', digCtx);
    checkBlockInvariants(dig1.blocks, pageW, pageH, digCtx);
  });

  await runPart(violations, () => {
    for (const b of digBlocks) {
      for (const s of rotatedSentinels) {
        check(!b.text.includes(s), 'layout.rotated-filtered', `rotated sentinel ${s} leaked into block ${b.id}`, { ...digCtx, text: b.text });
      }
      check(!/^(?:https?:\/\/|www\.)\S+$/i.test(b.text.trim()), 'layout.url-filtered', `URL-only block survived: ${b.text}`, { ...digCtx, text: b.text });
      const colHits = [];
      for (let c = 0; c < numCols; c++) {
        if (b.text.includes(`COLTAG${c}X`)) colHits.push(c);
      }
      check(
        colHits.length <= 1,
        'layout.column-separation',
        `block ${b.id} merged distinct columns ${JSON.stringify(colHits)}`,
        { ...digCtx, colHits, text: b.text.slice(0, 80) }
      );
    }
    checkSlackAndTierCoordination(digBlocks, pageH, rng, digCtx);
  });

  await runPart(violations, () => {
    const scanTc = {
      items: [
        { str: 'www.scan-provider.invalid', width: 120, transform: [8, 0, 0, 8, 120, 14] },
        { str: String(rng.int(1, 999)), width: 16, transform: [9, 0, 0, 9, rawW - 40, 18] },
      ],
    };
    const scanRes = extractDigitalBlocks(scanTc, viewport);
    check(scanRes.isDigital === false && scanRes.blocks.length === 0, 'layout.url-scan-fallback', 'URL+page-number page should trigger OCR fallback', { seed, scanRes });
  });

  await runPart(violations, () => {
    const ocrPageW = rng.pick([595, 612, 792, 480]);
    const ocrPageH = rng.pick([842, 792, 612, 700]);
    const canvasW = Math.round(ocrPageW * rng.float(1.2, 2.2));
    const canvasH = Math.round(ocrPageH * rng.float(1.2, 2.2));

    const ocrRaw = [];
    const droppedSentinels = [];
    const darkBandY0 = Math.round(canvasH * 0.22);
    const darkBandY1 = darkBandY0 + 36;
    const darkSentinels = [];

    const darkCount = rng.int(1, 2);
    for (let d = 0; d < darkCount; d++) {
      const labelText = `DARKLABEL ${seed} ${d === 0 ? 'ALPHA' : 'BETA'}`;
      darkSentinels.push(labelText);
      const x0 = Math.round(canvasW * (0.1 + d * 0.44));
      ocrRaw.push({
        text: labelText,
        score: rng.float(0.88, 0.99),
        x0,
        y0: darkBandY0 + 4,
        x1: Math.min(canvasW - 10, x0 + Math.round(canvasW * 0.34)),
        y1: darkBandY1 - 4,
      });
    }

    let py = darkBandY1 + rng.int(40, 80);
    const ocrParas = rng.int(1, 4);
    for (let p = 0; p < ocrParas; p++) {
      const lineH = rng.int(16, 26);
      const lineGap = Math.round(lineH * rng.float(0.18, 0.36));
      const linesN = rng.int(2, 5);
      const leftBase = Math.round(canvasW * rng.float(0.08, 0.14));
      const rightBase = Math.round(canvasW * rng.float(0.78, 0.90));
      const indentPx = rng.bool(0.4) ? Math.round(lineH * 1.6) : 0;

      for (let li = 0; li < linesN; li++) {
        if (py + lineH > canvasH - 30) break;
        const jx0 = rng.int(-3, 3);
        const jy0 = rng.int(-2, 2);
        const jh = rng.int(-2, 2);
        const lx0 = Math.max(0, leftBase + (li === 0 ? indentPx : 0) + jx0);
        const lx1 = Math.min(canvasW, (li === linesN - 1 ? Math.round((leftBase + rightBase) * 0.65) : rightBase) + rng.int(-4, 4));
        if (lx1 - lx0 < 40) continue;
        ocrRaw.push({
          text: makeSentence(rng, rng.int(4, 7)),
          score: rng.float(0.82, 0.99),
          x0: lx0,
          y0: Math.max(0, py + jy0),
          x1: lx1,
          y1: Math.min(canvasH, py + jy0 + Math.max(8, lineH + jh)),
        });
        py += lineH + lineGap;
      }
      py += Math.round(lineH * rng.float(1.1, 1.8));
    }

    const lowSent = `LOWSCORESENTINEL${seed}`;
    droppedSentinels.push(lowSent);
    ocrRaw.push({ text: lowSent, score: rng.float(0.05, 0.64), x0: 40, y0: 40, x1: 220, y1: 60 });
    ocrRaw.push({ text: '=[8 |(| #$', score: 0.98, x0: 60, y0: 70, x1: 140, y1: 90 });
    ocrRaw.push({ text: '9876543', score: 0.99, x0: 150, y0: 70, x1: 210, y1: 90 });

    const vert1 = `VERTBANNERA${seed}`;
    const vert2 = `VERTBANNERB${seed}`;
    droppedSentinels.push(vert1, vert2);
    ocrRaw.push({ text: vert1, score: 0.99, x0: 8, y0: 120, x1: 28, y1: 360 });
    ocrRaw.push({
      text: vert2,
      score: 0.99,
      x0: canvasW - 60,
      y0: 120,
      x1: canvasW - 10,
      y1: 150,
      poly: [[canvasW - 50, 120], [canvasW - 50, 340], [canvasW - 20, 340], [canvasW - 20, 120]],
    });

    const isDarkFn = (px) => px.y >= darkBandY0 - 2 && px.y <= darkBandY1 + 2;
    const ocrInput = rng.shuffle(ocrRaw);
    const ocr1 = groupOcrItems(ocrInput, canvasW, canvasH, ocrPageW, ocrPageH, isDarkFn);
    const ocr2 = groupOcrItems(structuredClone(ocrInput), canvasW, canvasH, ocrPageW, ocrPageH, isDarkFn);

    const ocrCtx = { stage: 'ocr', canvasW, canvasH, ocrPageW, ocrPageH, itemCount: ocrRaw.length };
    check(deepEqual(ocr1, ocr2), 'layout.ocr-deterministic', 'groupOcrItems is non-deterministic', ocrCtx);
    checkBlockInvariants(ocr1, ocrPageW, ocrPageH, ocrCtx);

    for (const b of ocr1) {
      for (const s of droppedSentinels) {
        check(!b.text.includes(s), 'layout.ocr-noise-filtered', `filtered sentinel ${s} leaked into block ${b.id}`, { ...ocrCtx, text: b.text });
      }
    }
    for (const ds of darkSentinels) {
      const owner = ocr1.find((b) => b.text.includes(ds));
      check(owner !== undefined, 'layout.dark-label-preserved', `dark label ${ds} unexpectedly dropped`, ocrCtx);
      check(owner.kind === 'label', 'layout.dark-label-standalone', `dark label ${ds} merged into kind=${owner.kind}`, { ...ocrCtx, owner: { id: owner.id, kind: owner.kind, text: owner.text } });
    }

    checkSlackAndTierCoordination(ocr1, ocrPageH, rng, ocrCtx);
  });

  await runPart(violations, () => {
    const [hPre, hSuf] = rng.pick(HYPHEN_PAIRS);
    const joined = dehyphenate([`prefix ${hPre}`, `${hSuf} suffix`]);
    const expectedJoin = `prefix ${hPre.slice(0, -1)}${hSuf} suffix`;
    check(joined === expectedJoin, 'layout.dehyphenate-join', `expected "${expectedJoin}", got "${joined}"`, { hPre, hSuf, joined });

    const [sPre, sSuf] = rng.pick([['ni-', 'veau'], ['de-', 'puis'], ['re-', 'tour'], ['po-', 'sition']]);
    const shortJoined = dehyphenate([`marre de ce ${sPre}`, `${sSuf} entier.`]);
    const expectedShortJoin = `marre de ce ${sPre.slice(0, -1)}${sSuf} entier.`;
    check(shortJoined === expectedShortJoin, 'layout.dehyphenate-short-stem', `expected "${expectedShortJoin}", got "${shortJoined}"`, { sPre, sSuf, shortJoined });

    const [nPre, nSuf] = rng.pick(NON_JOIN_PAIRS);
    const kept = dehyphenate([nPre, nSuf]);
    check(kept === `${nPre} ${nSuf}`, 'layout.dehyphenate-preserve', `expected "${nPre} ${nSuf}", got "${kept}"`, { nPre, nSuf, kept });

    const noiseTrueCases = [
      ['=[8', 0.99],
      [String(rng.int(100, 99999)), 0.99],
      [`www.scanner-${seed}.example`, 0.99],
      [`https://scan-${seed}.invalid/p1`, 0.99],
      ['Low score prose text', rng.float(0.05, 0.52)],
    ];
    for (const [txt, sc] of noiseTrueCases) {
      check(isNoiseText(txt, sc) === true, 'layout.isNoiseText-true', `isNoiseText(${JSON.stringify(txt)}, ${sc}) returned false`, { seed, txt, sc });
    }
    const validProse = makeSentence(rng, rng.int(3, 6));
    check(isNoiseText(validProse, rng.float(0.80, 0.99)) === false, 'layout.isNoiseText-false', `isNoiseText falsely rejected "${validProse}"`, { seed, validProse });

    const optH = rng.int(14, 22);
    const optPitch = optH + 3;
    const optTypo = measureTypography([
      { y0: 100, y1: 100 + optH, h: optH },
      { y0: 100 + optPitch, y1: 100 + optPitch + optH, h: optH },
      { y0: 100 + optPitch * 2, y1: 100 + optPitch * 2 + optH, h: optH },
    ], 'ocr');
    check(optTypo.pitch === optPitch, 'layout.measure-ocr-pitch', `expected pitch=${optPitch}, got ${optTypo.pitch}`, { seed, optH, optPitch, optTypo });
    check(
      optTypo.fontSize >= Math.min(optPitch * 0.82, optH * 0.96) - 0.05 && optTypo.fontSize <= Math.min(optPitch * 0.90, optH * 1.08) + 0.05,
      'layout.measure-ocr-optical',
      `optical OCR fontSize ${optTypo.fontSize} outside calibrated band for h=${optH}, pitch=${optPitch}`,
      { seed, optH, optPitch, optTypo }
    );
    check(optTypo.lineHeight >= 1.12 && optTypo.lineHeight <= 1.35, 'layout.measure-ocr-lh', `expected lineHeight in [1.12, 1.35], got ${optTypo.lineHeight}`, { seed, optTypo });

    const looseH = rng.int(13, 20);
    const looseTypo = measureTypography([
      { y0: 100, y1: 100 + looseH, h: looseH },
      { y0: 100 + looseH * 2, y1: 100 + looseH * 3, h: looseH },
    ], 'ocr');
    check(looseTypo.fontSize <= looseH + 0.6, 'layout.loose-pitch-no-inflate', `double-spaced pitch inflated fontSize ${looseTypo.fontSize} above h=${looseH}`, { seed, looseH, looseTypo });

    const lineCount = rng.int(0, 6);
    const synthLines = [];
    let ly = rng.float(20, 100);
    const lhBase = rng.float(8, 28);
    for (let i = 0; i < lineCount; i++) {
      const h = lhBase * rng.float(0.85, 1.15);
      synthLines.push({ y0: ly, y1: ly + h, h });
      ly += h * rng.float(1.05, 1.9);
    }
    for (const src of ['pdf', 'ocr']) {
      const m = measureTypography(synthLines, src);
      check(isFiniteNum(m.fontSize) && m.fontSize >= 6 && m.fontSize <= 48, 'layout.measure-size', `invalid fontSize ${m.fontSize}`, { src, m });
      check(isFiniteNum(m.lineHeight) && m.lineHeight >= 1.12 && m.lineHeight <= 1.38, 'layout.measure-lh', `invalid lineHeight ${m.lineHeight}`, { src, m });
      check(isFiniteNum(m.pitch) && m.pitch > 0, 'layout.measure-pitch', `invalid pitch ${m.pitch}`, { src, m });
    }

    const emptyDig = extractDigitalBlocks({ items: [] }, viewport);
    check(emptyDig.isDigital === false && emptyDig.blocks.length === 0, 'layout.empty-digital', 'empty digital input failed', { emptyDig });
    check(groupOcrItems([], 800, 1000, 595, 842).length === 0, 'layout.empty-ocr', 'empty OCR input failed');
    check(harmonizeTiers([]).length === 0, 'layout.empty-tiers', 'empty harmonizeTiers failed');
    check(computeSafeSlack([], 842).size === 0, 'layout.empty-slack', 'empty computeSafeSlack failed');
    check(coordinateTierSizes([], new Map()).size === 0, 'layout.empty-coord', 'empty coordinateTierSizes failed');
    check(harmonizeBlockWeights([]).length === 0, 'layout.empty-weights', 'empty harmonizeBlockWeights failed');
  });

  const SPARSE_HEADINGS = [
    'Chapter 1', 'CHAPTER IV', 'Introduction', 'Prologue', 'Épilogue', 'Part Two',
    'Notes', 'Index', 'Preface', 'Première partie', 'Méthode rapide', 'Avant-propos',
    'Table of Contents', 'Résumé final', 'Core Balance',
  ];
  const SPARSE_SUBTITLES = [
    'First Steps', 'Basic Form', 'Overview', 'Principes clés', 'Key Drills', 'Warm-Up',
  ];
  const SCAN_STAMPS = [
    'Scanned by CamScanner',
    'Digitized by Google',
    'Library Copy 2024',
    'Archive Scan Header',
    'Proof Copy Only',
    'University Press Scan',
  ];

  const [sW, sH] = rng.pick(PAGE_PRESETS);
  const sScale = rng.pick([1, 1.25, 1.5, 2]);
  const sVp = {
    width: sW * sScale,
    height: sH * sScale,
    scale: sScale,
    transform: [sScale, 0, 0, -sScale, 0, sH * sScale],
  };

  const heading = rng.pick(SPARSE_HEADINGS);
  const addSubtitle = rng.bool(0.45);
  const subtitle = addSubtitle ? rng.pick(SPARSE_SUBTITLES) : null;
  const headingSize = rng.float(13, 28);
  const hYTop = rng.float(sH * 0.20, sH * 0.60);
  const hX = rng.float(sW * 0.12, sW * 0.34);
  const sparseItems = [{
    str: heading,
    width: Math.min(sW * 0.55, Math.max(40, heading.length * headingSize * 0.52)),
    fontName: rng.pick(['Helvetica-Bold', 'Times-Bold', 'Times-Roman']),
    transform: [headingSize, 0, 0, headingSize, hX, sH - (hYTop + headingSize * 0.85)],
  }];
  if (subtitle) {
    const subSize = rng.float(11, 16);
    const subYTop = hYTop + headingSize * 1.65;
    sparseItems.push({
      str: subtitle,
      width: Math.min(sW * 0.55, Math.max(36, subtitle.length * subSize * 0.50)),
      fontName: 'Times-Roman',
      transform: [subSize, 0, 0, subSize, hX, sH - (subYTop + subSize * 0.85)],
    });
  }
  if (rng.bool(0.4)) {
    sparseItems.push({
      str: String(rng.int(1, 250)),
      width: 14,
      fontName: 'Helvetica',
      transform: [9, 0, 0, 9, sW * 0.5, 18],
    });
  }
  const sparseTc = { items: sparseItems, styles };
  const sparseCtx = { stage: 'sparse-digital', sW, sH, sScale, heading, subtitle };

  await runPart(violations, () => {
    const res1 = extractDigitalBlocks(sparseTc, sVp);
    const res2 = extractDigitalBlocks(structuredClone(sparseTc), sVp, { hasFullPageImage: false });
    check(deepEqual(res1, res2), 'layout.sparse-digital-deterministic', 'extractDigitalBlocks sparse result not deterministic', sparseCtx);
    check(res1.alphaChars >= 4 && res1.alphaChars < 40, 'layout.sparse-digital-alpha-range', `expected 4..39 alphaChars, got ${res1.alphaChars}`, { ...sparseCtx, alphaChars: res1.alphaChars });
    check(res1.isDigital === true, 'layout.sparse-digital-detected', `sparse born-digital page (${res1.alphaChars} alpha chars: "${heading}") misclassified as scan`, { ...sparseCtx, alphaChars: res1.alphaChars });
    check(res1.blocks.length >= 1, 'layout.sparse-digital-has-blocks', 'sparse born-digital page returned 0 blocks', sparseCtx);
    checkBlockInvariants(res1.blocks, sVp.width, sVp.height, sparseCtx);
    const joinedText = res1.blocks.map((b) => b.text).join(' ');
    check(joinedText.includes(heading), 'layout.sparse-digital-text-preserved', `heading "${heading}" missing from blocks: ${JSON.stringify(joinedText)}`, { ...sparseCtx, joinedText });
  });

  await runPart(violations, () => {
    const stampText = rng.pick(SCAN_STAMPS);
    const stampSize = rng.float(6.0, 9.5);
    const topEdge = rng.bool(0.5);
    const syTop = topEdge ? rng.float(sH * 0.015, sH * 0.045) : rng.float(sH * 0.935, sH * 0.960);
    const stampItems = [{
      str: stampText,
      width: Math.min(sW * 0.5, stampText.length * stampSize * 0.48),
      fontName: 'Helvetica',
      transform: [stampSize, 0, 0, stampSize, rng.float(sW * 0.08, sW * 0.40), sH - (syTop + stampSize * 0.85)],
    }];
    if (rng.bool(0.75)) {
      const urlYTop = topEdge ? sH * 0.955 : sH * 0.025;
      stampItems.push({
        str: `https://archive.example.invalid/scan-${seed}`,
        width: 150,
        fontName: 'Helvetica',
        transform: [8, 0, 0, 8, sW * 0.25, sH - (urlYTop + 7)],
      });
    }
    if (rng.bool(0.75)) {
      stampItems.push({
        str: String(rng.int(1, 999)),
        width: 16,
        fontName: 'Helvetica',
        transform: [8.5, 0, 0, 8.5, sW - 42, 16],
      });
    }
    const stampRes = extractDigitalBlocks({ items: stampItems, styles }, sVp);
    check(
      stampRes.isDigital === false && stampRes.blocks.length === 0,
      'layout.scan-margin-stamp-rejected',
      `scan-only tiny edge stamp "${stampText}" (${stampSize.toFixed(1)}pt) falsely treated as digital`,
      { sW, sH, sScale, stampText, stampSize: +stampSize.toFixed(2), topEdge, res: stampRes }
    );

    const fullImgSparse = extractDigitalBlocks(sparseTc, sVp, { hasFullPageImage: true });
    check(
      fullImgSparse.isDigital === false && fullImgSparse.blocks.length === 0,
      'layout.full-page-image-sparse-rejected',
      `sparse page with hasFullPageImage:true must return isDigital=false, blocks=[]`,
      { ...sparseCtx, fullImgSparse }
    );

    if (digAlphaChars >= 40) {
      const fullImgDense = extractDigitalBlocks(tc, viewport, { hasFullPageImage: true });
      check(
        fullImgDense.isDigital === true && fullImgDense.blocks.length > 0,
        'layout.full-page-image-dense-preserved',
        `dense page (${digAlphaChars} alpha chars) with hasFullPageImage:true should stay digital`,
        { digAlphaChars, isDigital: fullImgDense.isDigital, blockCount: fullImgDense.blocks.length }
      );
    }
  });

  await runPart(violations, () => {
    const detectFullPageImage = layoutMod?.detectFullPageImage;
    check(
      typeof detectFullPageImage === 'function',
      'layout.detectFullPageImage-exported',
      'layout.js does not export detectFullPageImage(opList, pageW, pageH, OPS?)',
      { seed }
    );

    const opW = sW;
    const opH = sH;
    const fullOpList = generateRandomOpList(rng, opW, opH, DEFAULT_PDF_OPS, true);
    const smallOpList = generateRandomOpList(rng, opW, opH, DEFAULT_PDF_OPS, false);

    for (const [label, opList] of [['full-page', fullOpList], ['small-figures', smallOpList]]) {
      const snap = structuredClone(opList);
      const ref = refEvalFullPageImage(opList, opW, opH, DEFAULT_PDF_OPS);
      const got1 = detectFullPageImage(opList, opW, opH);
      const got2 = detectFullPageImage(opList, opW, opH);
      const ctx = { seed, label, opW, opH, opsLen: opList.fnArray.length, expected: ref.hasFullPage, maxAreaRatio: +ref.maxAreaRatio.toFixed(4), got: got1 };

      check(typeof got1 === 'boolean', 'layout.fullimg-boolean', `detectFullPageImage(${label}) returned non-boolean ${typeof got1}`, ctx);
      check(got1 === got2, 'layout.fullimg-deterministic', `detectFullPageImage(${label}) was non-deterministic`, ctx);
      check(deepEqual(opList, snap), 'layout.fullimg-no-mutate', `detectFullPageImage(${label}) mutated input opList`, ctx);
      check(
        got1 === ref.hasFullPage,
        'layout.fullimg-matches-oracle',
        `detectFullPageImage(${label}) returned ${got1}, expected ${ref.hasFullPage} (maxAreaRatio=${ctx.maxAreaRatio})`,
        ctx
      );
    }

    const customOps = {
      save: 201,
      restore: 202,
      transform: 203,
      paintImageXObject: 301,
      paintInlineImageXObject: 302,
      paintImageMaskXObject: 303,
      paintImageXObjectRepeat: 304,
      moveTo: 999,
    };
    const wantCustomFull = rng.bool(0.5);
    const customOpList = generateRandomOpList(rng, opW, opH, customOps, wantCustomFull);
    const customRef = refEvalFullPageImage(customOpList, opW, opH, customOps);
    const customGot = detectFullPageImage(customOpList, opW, opH, customOps);
    check(
      customGot === customRef.hasFullPage,
      'layout.fullimg-custom-ops',
      `detectFullPageImage with custom OPS returned ${customGot}, expected ${customRef.hasFullPage}`,
      { seed, wantCustomFull, customGot, expected: customRef.hasFullPage }
    );

    const imgOp = rng.pick([
      DEFAULT_PDF_OPS.paintImageXObject,
      DEFAULT_PDF_OPS.paintInlineImageXObject,
      DEFAULT_PDF_OPS.paintImageMaskXObject,
      DEFAULT_PDF_OPS.paintImageXObjectRepeat,
    ]);
    const rotIdx = rng.int(0, 3);
    const exactMats = [
      [130, 0, 0, 100, 10, 20],
      [0, 130, -100, 0, 10, 20],
      [-130, 0, 0, -100, 10, 20],
      [0, -130, 100, 0, 10, 20],
    ];
    const belowMats = [
      [129, 0, 0, 100, 10, 20],
      [0, 129, -100, 0, 10, 20],
      [-129, 0, 0, -100, 10, 20],
      [0, -129, 100, 0, 10, 20],
    ];
    const atThresh = { fnArray: [10, 12, imgOp, 11], argsArray: [[], exactMats[rotIdx], ['img_eq'], []] };
    const belowThresh = { fnArray: [10, 12, imgOp, 11], argsArray: [[], belowMats[rotIdx], ['img_lt'], []] };
    check(
      detectFullPageImage(atThresh, 200, 100) === true,
      'layout.fullimg-threshold-inclusive',
      'exact 0.65 * pageW * pageH area image must return true',
      { seed, imgOp, rotIdx }
    );
    check(
      detectFullPageImage(belowThresh, 200, 100) === false,
      'layout.fullimg-threshold-below',
      '0.645 * pageW * pageH area image must return false',
      { seed, imgOp, rotIdx }
    );

    const malformedCases = [
      ['null-oplist', null, opW, opH],
      ['undef-oplist', undefined, opW, opH],
      ['empty-obj', {}, opW, opH],
      ['empty-arrays', { fnArray: [], argsArray: [] }, opW, opH],
      ['null-arrays', { fnArray: null, argsArray: null }, opW, opH],
      ['null-transform-args', { fnArray: [12, 85], argsArray: [null, null] }, opW, opH],
      ['short-transform-args', { fnArray: [12, 85], argsArray: [[1, 2], ['img']] }, opW, opH],
      ['short-argsArray', { fnArray: [12, 85], argsArray: [] }, opW, opH],
      ['nan-transform', { fnArray: [12, 85], argsArray: [[NaN, 0, 0, 1000, 0, 0], ['img']] }, opW, opH],
      ['unmatched-restores-only', { fnArray: [11, 11, 11, 85], argsArray: [[], [], [], ['img']] }, opW, opH],
      ['zero-pageW', fullOpList, 0, opH],
      ['zero-pageH', fullOpList, opW, 0],
      ['neg-pageW', fullOpList, -opW, opH],
      ['neg-pageH', fullOpList, opW, -opH],
      ['nan-pageW', fullOpList, NaN, opH],
      ['inf-pageH', fullOpList, opW, Infinity],
    ];
    for (const [caseName, badOps, bw, bh] of malformedCases) {
      const res = detectFullPageImage(badOps, bw, bh);
      check(
        res === false,
        'layout.fullimg-malformed-safe',
        `malformed case "${caseName}" returned ${JSON.stringify(res)}, expected false`,
        { seed, caseName, res }
      );
    }

    const scanRouted = extractDigitalBlocks(sparseTc, sVp, {
      hasFullPageImage: detectFullPageImage(fullOpList, opW, opH),
    });
    const digitalRouted = extractDigitalBlocks(sparseTc, sVp, {
      hasFullPageImage: detectFullPageImage(smallOpList, opW, opH),
    });
    check(
      scanRouted.isDigital === false && scanRouted.blocks.length === 0,
      'layout.fullimg-extract-scan-route',
      'sparse page with full-page opList must route to OCR (isDigital=false)',
      { seed, scanRouted }
    );
    check(
      digitalRouted.isDigital === true && digitalRouted.blocks.length >= 1,
      'layout.fullimg-extract-digital-route',
      'sparse page with only small figures must remain born-digital (isDigital=true)',
      { seed, digitalRouted }
    );
  });

  await runPart(violations, () => {
    const r = createRng('layout:p5-table', seed);
    const rows = r.int(2, 5);
    const cols = r.int(2, 4);
    const [rawW, rawH] = r.pick([[612, 792], [595, 842], [792, 612]]);
    const tScale = r.pick([1, 1.25, 1.5, 2]);
    const tVp = {
      width: rawW * tScale,
      height: rawH * tScale,
      scale: tScale,
      transform: [tScale, 0, 0, -tScale, 0, rawH * tScale],
    };

    const cellSize = r.float(9.2, 10.8);
    const colGapPt = r.float(14, 28);
    const marginX = 36;
    const availW = rawW - marginX * 2;
    const colW = Math.floor((availW - colGapPt * (cols - 1)) / cols);
    const rowPitch = cellSize * r.float(1.60, 2.05);
    const hasIntro = r.bool(0.5);

    const cap = (w) => w[0].toUpperCase() + w.slice(1);
    const tableItems = [];
    let tableTopY = r.float(72, 118);

    if (hasIntro) {
      const introSize = 11;
      const introPitch = introSize * 1.28;
      for (let li = 0; li < 2; li++) {
        const yPdf = rawH - (tableTopY + introSize * 0.88);
        const introText = makeSentence(r, 7);
        tableItems.push({
          str: introText,
          width: availW * (li === 0 ? 0.94 : 0.72),
          fontName: 'Times-Roman',
          transform: [introSize, 0, 0, introSize, marginX, yPdf],
        });
        tableTopY += introPitch;
      }
      tableTopY += 32;
    }

    const cells = [];
    for (let row = 0; row < rows; row++) {
      const rowYTop = tableTopY + row * rowPitch;
      const rowBy = rowYTop + cellSize * 0.88;
      const yPdf = rawH - rowBy;
      const splitSpans = r.bool(0.35);

      for (let col = 0; col < cols; col++) {
        const cx = marginX + col * (colW + colGapPt);
        const tag = `tblr${row}c${col}x`;
        const w1 = cap(r.pick(LATIN_WORDS));
        const w2 = r.pick(LATIN_WORDS);
        const slackMax = Math.min(3, Math.max(0, 28 - colGapPt));
        const cellW = colW - r.float(0, slackMax);
        const byJitter = r.float(-0.35, 0.35);
        const fontName = row === 0 ? 'Helvetica-Bold' : 'Helvetica';

        if (splitSpans) {
          const s1 = `${w1} ${tag}`;
          const s2 = w2;
          const wordGap = cellSize * 0.35;
          const w1Pt = Math.max(24, cellW * 0.62);
          const w2Pt = Math.max(14, cellW - w1Pt - wordGap);
          tableItems.push({
            str: s1,
            width: w1Pt,
            fontName,
            transform: [cellSize, 0, 0, cellSize, cx, yPdf + byJitter],
          });
          tableItems.push({
            str: s2,
            width: w2Pt,
            fontName,
            transform: [cellSize, 0, 0, cellSize, cx + w1Pt + wordGap, yPdf + byJitter],
          });
        } else {
          tableItems.push({
            str: `${w1} ${tag} ${w2}`,
            width: cellW,
            fontName,
            transform: [cellSize, 0, 0, cellSize, cx, yPdf + byJitter],
          });
        }
        cells.push({ row, col, tag });
      }
    }

    const tableTc = { items: r.shuffle(tableItems), styles };
    const ctx = { stage: 'p5-table', seed, rows, cols, colGapPt: +colGapPt.toFixed(2), cellSize: +cellSize.toFixed(2), tScale, hasIntro };

    const dig1 = extractDigitalBlocks(tableTc, tVp);
    const dig2 = extractDigitalBlocks(structuredClone(tableTc), tVp);
    check(deepEqual(dig1, dig2), 'layout.table-deterministic', 'extractDigitalBlocks table output not deterministic', ctx);
    check(dig1.isDigital === true && dig1.blocks.length > 0, 'layout.table-detected-digital', 'digital table misclassified as non-digital', ctx);
    checkBlockInvariants(dig1.blocks, tVp.width, tVp.height, ctx);

    const ownerIdxByKey = new Map();
    for (let bi = 0; bi < dig1.blocks.length; bi++) {
      const b = dig1.blocks[bi];
      const hitCells = cells.filter((c) => b.text.includes(c.tag));
      if (hitCells.length === 0) continue;
      const distinctCols = new Set(hitCells.map((c) => c.col));
      const distinctRows = new Set(hitCells.map((c) => c.row));
      check(
        distinctCols.size === 1,
        'layout.table-no-horizontal-merge',
        `table block ${b.id} merged cells across columns ${JSON.stringify([...distinctCols])}: "${b.text.slice(0, 80)}"`,
        { ...ctx, blockId: b.id, cols: [...distinctCols], text: b.text.slice(0, 80) }
      );
      check(
        distinctRows.size === 1,
        'layout.table-no-vertical-merge',
        `table block ${b.id} merged cells across rows ${JSON.stringify([...distinctRows])}: "${b.text.slice(0, 80)}"`,
        { ...ctx, blockId: b.id, rows: [...distinctRows], text: b.text.slice(0, 80) }
      );
      for (const c of hitCells) {
        const key = `${c.row},${c.col}`;
        if (!ownerIdxByKey.has(key)) ownerIdxByKey.set(key, bi);
      }
    }

    for (const c of cells) {
      check(
        ownerIdxByKey.has(`${c.row},${c.col}`),
        'layout.table-cell-preserved',
        `table cell (${c.row},${c.col}) tag ${c.tag} dropped`,
        { ...ctx, cell: c }
      );
    }

    let prevIdx = -1;
    let prevCell = null;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const curIdx = ownerIdxByKey.get(`${row},${col}`);
        check(
          curIdx > prevIdx,
          'layout.table-row-major-order',
          `table cell (${row},${col}) at block index ${curIdx} appeared before/at previous row-major cell (${prevCell?.row},${prevCell?.col}) at index ${prevIdx}`,
          { ...ctx, row, col, curIdx, prevCell, prevIdx }
        );
        prevIdx = curIdx;
        prevCell = { row, col };
      }
    }
  });

  await runPart(violations, () => {
    const r = createRng('layout:p5-footnote', seed);
    const [rawW, rawH] = r.pick([[595, 842], [612, 792]]);
    const fScale = r.pick([1, 1.25, 1.5, 2]);
    const fVp = {
      width: rawW * fScale,
      height: rawH * fScale,
      scale: fScale,
      transform: [fScale, 0, 0, -fScale, 0, rawH * fScale],
    };

    const bodySize = r.float(11.0, 12.0);
    const footSize = r.float(7.5, 8.5);
    const bodyPitch = bodySize * r.float(1.22, 1.32);
    const footPitch = footSize * r.float(1.20, 1.30);
    const colX = r.float(48, 66);
    const colW = rawW - colX * 2;
    const bodyLines = r.int(3, 5);
    const footLines = r.int(1, 3);
    const gapPt = r.float(bodySize * 0.24, bodySize * 0.52);

    const bodyTag = `Bodyprose${seed}p`;
    const footTag = `Footref${seed}x`;
    const fnItems = [];

    let curTop = r.float(420, 540);
    let lastBodyBy = 0;
    for (let li = 0; li < bodyLines; li++) {
      const by = curTop + bodySize * 0.88;
      lastBodyBy = by;
      const rawSent = makeSentence(r, r.int(7, 9), li === bodyLines - 1 ? bodyTag : '');
      const text = li < bodyLines - 1 || r.bool(0.5) ? rawSent.replace(/[.,;!?]$/, '') : rawSent;
      const lineW = colW * (li === bodyLines - 1 ? r.float(0.80, 0.96) : r.float(0.90, 0.99));
      fnItems.push({
        str: text,
        width: lineW,
        fontName: 'Times-Roman',
        transform: [bodySize, 0, 0, bodySize, colX, rawH - by],
      });
      curTop += bodyPitch;
    }

    const lastBodyY1 = lastBodyBy + bodySize * 0.22;
    let footTop = lastBodyY1 + gapPt;
    const fnPrefix = r.bool(0.7) ? r.pick(['1. ', '1 ', '[1] ', '* ']) : '';
    for (let li = 0; li < footLines; li++) {
      const by = footTop + footSize * 0.88;
      const sent = makeSentence(r, r.int(7, 10), li === 0 ? footTag : '');
      const text = li === 0 ? `${fnPrefix}${sent}` : sent;
      const lineW = colW * (li === footLines - 1 ? r.float(0.65, 0.92) : r.float(0.88, 0.98));
      fnItems.push({
        str: text,
        width: lineW,
        fontName: 'Times-Roman',
        transform: [footSize, 0, 0, footSize, colX + r.float(0, 1.5), rawH - by],
      });
      footTop += footPitch;
    }

    const fnTc = { items: r.shuffle(fnItems), styles };
    const ctx = {
      stage: 'p5-footnote', seed, fScale,
      bodySize: +bodySize.toFixed(2), footSize: +footSize.toFixed(2),
      gapPt: +gapPt.toFixed(2), bodyLines, footLines,
    };

    const dig1 = extractDigitalBlocks(fnTc, fVp);
    const dig2 = extractDigitalBlocks(structuredClone(fnTc), fVp);
    check(deepEqual(dig1, dig2), 'layout.footnote-deterministic', 'extractDigitalBlocks footnote output not deterministic', ctx);
    check(dig1.isDigital === true && dig1.blocks.length >= 1, 'layout.footnote-detected-digital', `footnote page misclassified as non-digital`, { ...ctx, count: dig1.blocks.length });
    checkBlockInvariants(dig1.blocks, fVp.width, fVp.height, ctx);

    const bodyIdx = dig1.blocks.findIndex((b) => b.text.includes(bodyTag));
    const footIdx = dig1.blocks.findIndex((b) => b.text.includes(footTag));
    check(bodyIdx >= 0 && footIdx >= 0, 'layout.footnote-blocks-preserved', `missing body (${bodyIdx}) or footnote (${footIdx}) block`, { ...ctx, bodyIdx, footIdx });
    check(
      bodyIdx !== footIdx,
      'layout.footnote-separate-from-body',
      `dense ${ctx.footSize}pt footnote merged into ${ctx.bodySize}pt body block (gap=${ctx.gapPt}pt)`,
      { ...ctx, mergedText: dig1.blocks[bodyIdx]?.text?.slice(0, 120) }
    );
    check(bodyIdx < footIdx, 'layout.footnote-after-body', `footnote block (${footIdx}) appeared before body block (${bodyIdx})`, { ...ctx, bodyIdx, footIdx });
    const bodyBlk = dig1.blocks[bodyIdx];
    const footBlk = dig1.blocks[footIdx];
    check(
      footBlk.size < bodyBlk.size * 0.86,
      'layout.footnote-smaller-size',
      `footnote block size ${footBlk.size} not clearly smaller than body size ${bodyBlk.size}`,
      { ...ctx, bodyBlkSize: bodyBlk.size, footBlkSize: footBlk.size }
    );
  });

  await runPart(violations, () => {
    const r = createRng('layout:p5-dropcap', seed);
    const [rawW, rawH] = r.pick([[595, 842], [612, 792]]);
    const dScale = r.pick([1, 1.25, 1.5, 2]);
    const dVp = {
      width: rawW * dScale,
      height: rawH * dScale,
      scale: dScale,
      transform: [dScale, 0, 0, -dScale, 0, rawH * dScale],
    };

    const DROPCAP_WORDS = [
      'The', 'When', 'Long', 'Many', 'During', 'Before', 'After', 'Since',
      'Strong', 'Proper', 'Simple', 'Modern', 'Every', 'While', 'Under',
    ];
    const openWord = r.pick(DROPCAP_WORDS);
    const dropChar = openWord[0];
    const openTail = openWord.slice(1);
    const openFollow = r.pick(LATIN_WORDS);

    const bodySize = r.float(10.0, 12.2);
    const bodyPitch = bodySize * r.float(1.22, 1.34);
    const dropSize = bodySize * r.float(2.05, 2.75);
    const dropW = dropSize * r.float(0.58, 0.76);
    const kern = r.float(2.0, 5.5);
    const colX = r.float(52, 72);
    const colW = rawW - colX * 2;
    const totalLines = r.int(4, 6);
    const yTop0 = r.float(85, 135);
    const by0 = yTop0 + bodySize * 0.88;
    const by1 = by0 + bodyPitch;
    const dropBy = by1 + r.float(-0.12, 0.12) * bodySize;
    const addNextPara = r.bool(0.5);

    const dcItems = [{
      str: dropChar,
      width: dropW,
      fontName: r.pick(['Times-Bold', 'Times-Roman', 'Garamond-Regular']),
      transform: [dropSize, 0, 0, dropSize, colX, rawH - dropBy],
    }];

    let curTop = yTop0;
    for (let li = 0; li < totalLines; li++) {
      const by = curTop + bodySize * 0.88;
      const indented = li < 2;
      const lx = indented ? colX + dropW + kern : colX;
      const maxW = indented ? (colW - dropW - kern) : colW;
      const lineW = li === totalLines - 1 ? maxW * r.float(0.58, 0.72) : maxW * r.float(0.92, 0.99);

      let lineText;
      if (li === 0) {
        lineText = `${openTail} ${openFollow} drophead ${makeSentence(r, 4).toLowerCase().replace(/[.,;!?]$/, '')}`;
      } else if (li === 1) {
        lineText = `dropsecond ${makeSentence(r, 5).toLowerCase().replace(/[.,;!?]$/, '')}`;
      } else if (li === 2) {
        lineText = `dropthird ${makeSentence(r, 6).toLowerCase().replace(/[.,;!?]$/, '')}`;
      } else if (li === totalLines - 1) {
        lineText = `${makeSentence(r, 5).toLowerCase().replace(/[.,;!?]$/, '')}.`;
      } else {
        lineText = makeSentence(r, 6).toLowerCase().replace(/[.,;!?]$/, '');
      }

      dcItems.push({
        str: lineText,
        width: lineW,
        fontName: 'Times-Roman',
        transform: [bodySize, 0, 0, bodySize, lx, rawH - by],
      });
      curTop += bodyPitch;
    }

    if (addNextPara) {
      curTop += bodyPitch * 1.45;
      for (let li = 0; li < 3; li++) {
        const by = curTop + bodySize * 0.88;
        const text = li === 0 ? `Nextpara ${makeSentence(r, 6).toLowerCase()}` : makeSentence(r, 6);
        dcItems.push({
          str: text,
          width: colW * (li === 2 ? 0.65 : 0.95),
          fontName: 'Times-Roman',
          transform: [bodySize, 0, 0, bodySize, colX, rawH - by],
        });
        curTop += bodyPitch;
      }
    }

    const dcTc = { items: r.shuffle(dcItems), styles };
    const ctx = {
      stage: 'p5-dropcap', seed, dScale, openWord,
      bodySize: +bodySize.toFixed(2), dropSize: +dropSize.toFixed(2), kern: +kern.toFixed(2),
    };

    const dig1 = extractDigitalBlocks(dcTc, dVp);
    const dig2 = extractDigitalBlocks(structuredClone(dcTc), dVp);
    check(deepEqual(dig1, dig2), 'layout.dropcap-deterministic', 'extractDigitalBlocks drop-cap output not deterministic', ctx);
    check(dig1.isDigital === true && dig1.blocks.length >= 1, 'layout.dropcap-detected-digital', 'drop-cap page misclassified as non-digital', ctx);
    checkBlockInvariants(dig1.blocks, dVp.width, dVp.height, ctx);

    const orphan = dig1.blocks.find((b) => b.text.trim().length <= 1);
    check(!orphan, 'layout.dropcap-no-orphan', `orphan 1-char block survived: ${JSON.stringify(orphan?.text)}`, { ...ctx, orphan: orphan?.text });

    const blkIdx = dig1.blocks.findIndex((b) => b.text.includes('drophead'));
    check(blkIdx >= 0, 'layout.dropcap-block-present', 'opening paragraph containing drophead missing', ctx);
    const blk = dig1.blocks[blkIdx];
    const expectedPrefix = `${openWord} ${openFollow} drophead`;
    check(
      blk.text.includes(expectedPrefix),
      'layout.dropcap-merged-opening-word',
      `expected merged opening "${expectedPrefix}", got "${blk.text.slice(0, 72)}"`,
      { ...ctx, expectedPrefix, gotHead: blk.text.slice(0, 72) }
    );
    check(
      !blk.text.trimStart().startsWith(`${openTail} ${openFollow}`),
      'layout.dropcap-no-truncated-tail',
      `opening word remained truncated at "${openTail} ${openFollow}"`,
      { ...ctx, gotHead: blk.text.slice(0, 48) }
    );
    check(
      blk.text.includes('dropsecond') && blk.text.includes('dropthird'),
      'layout.dropcap-paragraph-intact',
      'drop-cap paragraph shattered across multiple blocks',
      { ...ctx, text: blk.text.slice(0, 120) }
    );
    check(
      !blk.text.includes(`${dropChar} dropsecond`) && !blk.text.includes(`${dropChar}dropsecond`),
      'layout.dropcap-line2-uncorrupted',
      `drop-cap "${dropChar}" leaked onto line 2 before dropsecond`,
      { ...ctx, text: blk.text.slice(0, 120) }
    );
    check(
      blk.size <= Math.min(48, bodySize * dScale * 1.25),
      'layout.dropcap-body-font-size',
      `drop-cap inflated paragraph font size to ${blk.size} (body=${+(bodySize * dScale).toFixed(2)})`,
      { ...ctx, blkSize: blk.size, expectedBody: +(bodySize * dScale).toFixed(2) }
    );
    if (addNextPara) {
      const nextIdx = dig1.blocks.findIndex((b) => b.text.includes('Nextpara'));
      check(nextIdx >= 0 && nextIdx !== blkIdx && nextIdx > blkIdx, 'layout.dropcap-next-para-separate', 'subsequent paragraph merged or misordered after drop-cap', { ...ctx, blkIdx, nextIdx });
    }
  });

  await runPart(violations, () => {
    const r = createRng('layout:p5-skew-ocr', seed);
    const [ocrPageW, ocrPageH] = r.pick([[595, 842], [612, 792]]);
    const scale = r.float(1.5, 2.0);
    const canvasW = Math.round(ocrPageW * scale);
    const canvasH = Math.round(ocrPageH * scale);

    const sign = r.bool(0.5) ? 1 : -1;
    const angleDeg = sign * r.float(2.0, 5.0);
    const rad = (angleDeg * Math.PI) / 180;
    const cosA = Math.cos(rad);
    const sinA = Math.sin(rad);
    const cx = canvasW / 2;
    const cy = canvasH / 2;
    const rotPt = (u, v) => {
      const du = u - cx;
      const dv = v - cy;
      return [+(cx + du * cosA - dv * sinA).toFixed(2), +(cy + du * sinA + dv * cosA).toFixed(2)];
    };

    const colU0 = canvasW * 0.14;
    const colU1 = canvasW * 0.86;
    const colW = colU1 - colU0;
    const lineH = Math.round(11.0 * scale * r.float(0.95, 1.12));
    const lineGap = Math.round(lineH * r.float(0.24, 0.34));
    const paraGap = Math.round(lineH * r.float(1.30, 1.65));
    const numParas = r.int(2, 3);

    const skewedItems = [];
    const paraTokens = [];
    let curV = canvasH * 0.15;

    for (let p = 0; p < numParas; p++) {
      const linesN = r.int(3, 4);
      const chunked = p === 0 ? true : p === 1 ? false : r.bool(0.5);
      const pLines = [];
      const pCh = String.fromCharCode(97 + p);

      for (let li = 0; li < linesN; li++) {
        const lCh = String.fromCharCode(97 + li);
        const isLast = li === linesN - 1;
        const lineW = colW * (isLast ? r.float(0.58, 0.72) : r.float(0.92, 0.99));
        const lineToks = [];

        if (chunked) {
          const nChunks = r.int(2, 3);
          const wordGap = Math.round(lineH * r.float(0.35, 0.56));
          const chunkW = (lineW - wordGap * (nChunks - 1)) / nChunks;
          for (let ki = 0; ki < nChunks; ki++) {
            const kCh = String.fromCharCode(97 + ki);
            const tok = `skw${pCh}${lCh}${kCh}`;
            lineToks.push(tok);
            const u0 = colU0 + ki * (chunkW + wordGap) + r.float(-1.2, 1.2);
            const u1 = u0 + chunkW + r.float(-1.2, 1.2);
            const v0 = curV + r.float(-1.2, 1.2);
            const v1 = v0 + lineH + r.float(-1.0, 1.0);
            const poly = [rotPt(u0, v0), rotPt(u1, v0), rotPt(u1, v1), rotPt(u0, v1)];
            const xs = poly.map((pt) => pt[0]);
            const ys = poly.map((pt) => pt[1]);
            const body = `${tok} ${r.pick(LATIN_WORDS)} ${r.pick(LATIN_WORDS)}`;
            const text = (isLast && ki === nChunks - 1) ? `${body}.` : (li === 0 && ki === 0 ? body[0].toUpperCase() + body.slice(1) : body);
            skewedItems.push({
              text,
              score: r.float(0.86, 0.99),
              poly,
              x0: Math.min(...xs),
              y0: Math.min(...ys),
              x1: Math.max(...xs),
              y1: Math.max(...ys),
            });
          }
        } else {
          const tok = `skw${pCh}${lCh}z`;
          lineToks.push(tok);
          const u0 = colU0 + r.float(-1.2, 1.2);
          const u1 = u0 + lineW + r.float(-1.2, 1.2);
          const v0 = curV + r.float(-1.2, 1.2);
          const v1 = v0 + lineH + r.float(-1.0, 1.0);
          const poly = [rotPt(u0, v0), rotPt(u1, v0), rotPt(u1, v1), rotPt(u0, v1)];
          const xs = poly.map((pt) => pt[0]);
          const ys = poly.map((pt) => pt[1]);
          const sent = makeSentence(r, r.int(5, 7), tok);
          const text = isLast ? `${sent.replace(/[.,;!?]$/, '')}.` : sent.replace(/[.,;!?]$/, '');
          skewedItems.push({
            text,
            score: r.float(0.86, 0.99),
            poly,
            x0: Math.min(...xs),
            y0: Math.min(...ys),
            x1: Math.max(...xs),
            y1: Math.max(...ys),
          });
        }
        pLines.push(lineToks);
        curV += lineH + lineGap;
      }
      paraTokens.push(pLines);
      curV += paraGap;
    }

    const input = r.shuffle(skewedItems);
    const truePt = lineH * (ocrPageH / canvasH);
    const ctx = {
      stage: 'p5-skew-ocr', seed, angleDeg: +angleDeg.toFixed(2),
      numParas, itemCount: input.length, truePt: +truePt.toFixed(2),
    };

    const res1 = groupOcrItems(input, canvasW, canvasH, ocrPageW, ocrPageH);
    const res2 = groupOcrItems(structuredClone(input), canvasW, canvasH, ocrPageW, ocrPageH);
    check(deepEqual(res1, res2), 'layout.skewed-ocr-deterministic', 'groupOcrItems skewed output not deterministic', ctx);
    checkBlockInvariants(res1, ocrPageW, ocrPageH, ctx);

    const paraBlockIndices = [];
    for (let p = 0; p < numParas; p++) {
      const flatToks = paraTokens[p].flat();
      const owners = new Set();
      for (const tok of flatToks) {
        const bi = res1.findIndex((b) => b.text.toLowerCase().includes(tok));
        check(bi >= 0, 'layout.skewed-ocr-no-dropped-text', `skewed OCR token "${tok}" (para ${p}) was dropped`, { ...ctx, p, tok, blockCount: res1.length });
        owners.add(bi);
      }
      check(
        owners.size === 1,
        'layout.skewed-ocr-paragraph-intact',
        `skewed OCR paragraph ${p} shattered across ${owners.size} blocks (expected 1)`,
        { ...ctx, p, blockIds: [...owners], totalBlocks: res1.length }
      );
      const bi = [...owners][0];
      paraBlockIndices.push(bi);

      const lowerText = res1[bi].text.toLowerCase();
      let prevPos = -1;
      for (const lineToks of paraTokens[p]) {
        for (const tok of lineToks) {
          const pos = lowerText.indexOf(tok);
          check(
            pos > prevPos,
            'layout.skewed-ocr-reading-order',
            `skewed OCR token "${tok}" out of reading order inside paragraph ${p}`,
            { ...ctx, p, tok, pos, prevPos }
          );
          prevPos = pos;
        }
      }

      check(
        res1[bi].size >= truePt * 0.55 && res1[bi].size <= truePt * 1.45,
        'layout.skewed-ocr-size-calibrated',
        `skewed OCR block font size ${res1[bi].size} distorted away from truePt=${ctx.truePt}`,
        { ...ctx, p, gotSize: res1[bi].size }
      );
    }

    check(
      new Set(paraBlockIndices).size === numParas,
      'layout.skewed-ocr-paragraphs-distinct',
      `distinct skewed paragraphs merged together: blockIndices=${JSON.stringify(paraBlockIndices)}`,
      { ...ctx, paraBlockIndices }
    );
    for (let p = 1; p < paraBlockIndices.length; p++) {
      check(
        paraBlockIndices[p] > paraBlockIndices[p - 1],
        'layout.skewed-ocr-para-order',
        `skewed paragraph ${p} (block ${paraBlockIndices[p]}) appeared before paragraph ${p - 1} (block ${paraBlockIndices[p - 1]})`,
        { ...ctx, paraBlockIndices }
      );
    }
  });

  await runPart(violations, () => {
    const detectInvisibleOcrLayer = layoutMod?.detectInvisibleOcrLayer;
    check(
      typeof detectInvisibleOcrLayer === 'function',
      'layout.detectInvisibleOcrLayer-exported',
      'layout.js does not export detectInvisibleOcrLayer(opList, OPS?)',
      { seed }
    );

    const r = createRng('layout:p6-invis-ocr', seed);
    for (const mode of ['invisible', 'visible', 'no-text']) {
      const opList = generateRandomInvisibleOcrOpList(r, DEFAULT_PDF_OPS, mode);
      const snap = structuredClone(opList);
      const ref = refEvalInvisibleOcrLayer(opList, DEFAULT_PDF_OPS);
      const got1 = detectInvisibleOcrLayer(opList);
      const got2 = detectInvisibleOcrLayer(opList, DEFAULT_PDF_OPS);
      const ctx = { seed, mode, opsLen: opList.fnArray.length, expected: ref.isInvisible, totalTextOps: ref.totalTextOps, invisibleTextOps: ref.invisibleTextOps, got: got1 };
      check(typeof got1 === 'boolean', 'layout.invis-ocr-boolean', `detectInvisibleOcrLayer(${mode}) returned non-boolean`, ctx);
      check(got1 === got2, 'layout.invis-ocr-deterministic', `detectInvisibleOcrLayer(${mode}) not deterministic`, ctx);
      check(deepEqual(opList, snap), 'layout.invis-ocr-no-mutate', `detectInvisibleOcrLayer(${mode}) mutated opList`, ctx);
      check(got1 === ref.isInvisible, 'layout.invis-ocr-matches-oracle', `detectInvisibleOcrLayer(${mode}) returned ${got1}, expected ${ref.isInvisible}`, ctx);
    }

    const customOps = {
      save: 210,
      restore: 211,
      setTextRenderingMode: 238,
      showText: 244,
      showSpacedText: 245,
      nextLineShowText: 246,
      nextLineSetSpacingShowText: 247,
    };
    const customMode = r.bool(0.5) ? 'invisible' : 'visible';
    const customOpList = generateRandomInvisibleOcrOpList(r, customOps, customMode);
    const customRef = refEvalInvisibleOcrLayer(customOpList, customOps);
    const customGot = detectInvisibleOcrLayer(customOpList, customOps);
    check(
      customGot === customRef.isInvisible,
      'layout.invis-ocr-custom-ops',
      `detectInvisibleOcrLayer(customOps) returned ${customGot}, expected ${customRef.isInvisible}`,
      { seed, customMode, customGot, expected: customRef.isInvisible }
    );

    const makeBoundaryOpList = (invisN, visN) => {
      const fnArray = [10, 38];
      const argsArray = [[], [3]];
      for (let i = 0; i < invisN; i++) { fnArray.push(44); argsArray.push([['a']]); }
      fnArray.push(11); argsArray.push([]);
      for (let i = 0; i < visN; i++) { fnArray.push(45); argsArray.push([['b']]); }
      return { fnArray, argsArray };
    };
    check(detectInvisibleOcrLayer(makeBoundaryOpList(17, 3)) === true, 'layout.invis-ocr-threshold-inclusive', '17/20 (0.85) invisible text ops must return true', { seed });
    check(detectInvisibleOcrLayer(makeBoundaryOpList(16, 4)) === false, 'layout.invis-ocr-threshold-below', '16/20 (0.80) invisible text ops must return false', { seed });

    for (const bad of [null, undefined, {}, { fnArray: [], argsArray: [] }, { fnArray: null, argsArray: null }, { fnArray: [38, 44], argsArray: [null, null] }, { fnArray: [11, 11, 44], argsArray: [[], [], [['x']]] }]) {
      check(detectInvisibleOcrLayer(bad) === false, 'layout.invis-ocr-malformed-safe', `malformed opList returned non-false`, { seed, bad });
    }

    if (digAlphaChars >= 40) {
      const routedOcr = extractDigitalBlocks(tc, viewport, { hasFullPageImage: true, hasInvisibleOcrLayer: true });
      check(
        routedOcr.isDigital === false && routedOcr.blocks.length === 0,
        'layout.invis-ocr-routes-to-ocr',
        'full-page image with invisible 3-Tr OCR layer must route to OCR (isDigital=false, blocks=[])',
        { seed, routedOcr }
      );
      const keepDigitalNoImg = extractDigitalBlocks(tc, viewport, { hasFullPageImage: false, hasInvisibleOcrLayer: true });
      check(
        keepDigitalNoImg.isDigital === true && keepDigitalNoImg.blocks.length > 0,
        'layout.invis-ocr-requires-full-image',
        'hasInvisibleOcrLayer without hasFullPageImage must not blank a digital page',
        { seed, isDigital: keepDigitalNoImg.isDigital, count: keepDigitalNoImg.blocks.length }
      );
      const keepDigitalVis = extractDigitalBlocks(tc, viewport, { hasFullPageImage: true, hasInvisibleOcrLayer: false });
      check(
        keepDigitalVis.isDigital === true && keepDigitalVis.blocks.length > 0,
        'layout.invis-ocr-visible-stays-digital',
        'visible text over full-page image must stay digital',
        { seed, isDigital: keepDigitalVis.isDigital, count: keepDigitalVis.blocks.length }
      );
    }
  });

  await runPart(violations, () => {
    const r = createRng('layout:p6-narrow-just', seed);
    const rawW = 595, rawH = 842;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const colX = r.float(38, 52);
    const colW = r.float(138, 176);
    const sz = r.float(9.6, 10.6);
    const pitch = sz * r.float(1.20, 1.32);
    const lineCount = r.int(6, 9);
    const njItems = [];
    const lineTags = [];
    let yTop = r.float(80, 130);

    for (let li = 0; li < lineCount; li++) {
      const tag = `njl${li}x`;
      lineTags.push(tag);
      const words = [
        li === 0 ? `Maintenez ${tag}` : tag,
        r.pick(LATIN_WORDS),
        r.pick(LATIN_WORDS),
        li === lineCount - 1 ? `${r.pick(LATIN_WORDS)}.` : r.pick(LATIN_WORDS),
      ];
      const yPdf = rawH - (yTop + sz * 0.88);
      const gapAlignX = colX + colW * 0.34;
      const gapW = (li === 1 || li === 2) ? sz * r.float(0.95, 1.22) : sz * r.float(0.45, 1.15);
      const w0 = Math.max(24, gapAlignX - colX);
      const remW = Math.max(40, colW - w0 - gapW);
      const innerGap = sz * r.float(0.50, 0.95);
      const w1 = Math.max(18, (remW - innerGap * 2) * 0.34);
      const w2 = Math.max(18, (remW - innerGap * 2) * 0.33);
      const w3 = Math.max(18, remW - w1 - w2 - innerGap * 2);
      const spans = [
        { str: words[0], x: colX, w: w0 },
        { str: words[1], x: colX + w0 + gapW, w: w1 },
        { str: words[2], x: colX + w0 + gapW + w1 + innerGap, w: w2 },
        { str: words[3], x: colX + w0 + gapW + w1 + w2 + innerGap * 2, w: w3 },
      ];
      for (const sp of spans) {
        njItems.push({
          str: sp.str,
          width: sp.w,
          fontName: 'Times-Roman',
          transform: [sz, 0, 0, sz, sp.x, yPdf],
        });
      }
      yTop += pitch;
    }

    const res = extractDigitalBlocks({ items: r.shuffle(njItems), styles }, vp);
    const ov = computePairwiseMaxOverlapArea(res.blocks);
    const ctx = { stage: 'p6-narrow-just', seed, colW: +colW.toFixed(1), sz: +sz.toFixed(2), blockCount: res.blocks.length, ov };
    check(res.isDigital === true && res.blocks.length >= 1, 'layout.narrow-just-digital', 'narrow justified column returned no blocks', ctx);
    checkBlockInvariants(res.blocks, vp.width, vp.height, ctx);
    check(ov.maxArea <= 0.5, 'layout.narrow-just-zero-overlap', `narrow justified column has pairwise overlap ${ov.maxArea} pt²`, ctx);
    check(res.blocks.length <= 2, 'layout.narrow-just-not-shredded', `narrow justified paragraph shredded into ${res.blocks.length} fragments`, { ...ctx, texts: res.blocks.map((b) => b.text.slice(0, 40)) });
    const joined = res.blocks.map((b) => b.text).join(' ');
    let prevPos = -1;
    for (const tag of lineTags) {
      const pos = joined.indexOf(tag);
      check(pos > prevPos, 'layout.narrow-just-reading-order', `line tag "${tag}" missing or out of order in narrow column`, { ...ctx, tag, pos, prevPos });
      prevPos = pos;
    }
  });

  await runPart(violations, () => {
    const r = createRng('layout:p6-realbook-ocr', seed);
    const canvasW = 900, canvasH = 1274, pW = 595, pH = 842;
    const raw = [];

    const h1Y0 = r.int(56, 84);
    const h1H = r.int(52, 66);
    const overlapY = r.int(18, 28);
    const h2Y0 = h1Y0 + h1H - overlapY;
    const h2H = r.int(48, 62);
    const hl1 = `METHODE RAPIDE ${seed}`;
    const hl2 = `GUIDE COMPLET ${seed}`;
    raw.push({ text: hl1, score: 0.97, x0: 255, y0: h1Y0, x1: 635, y1: h1Y0 + h1H });
    raw.push({ text: hl2, score: 0.96, x0: 270, y0: h2Y0, x1: 620, y1: h2Y0 + h2H });

    const qY0 = r.int(340, 420);
    const lineH = r.int(22, 26);
    const rowGap = r.int(8, 12);
    const qText = `Quelle posture choisissez vous pour ce mouvement numero ${seed} ?`;
    const cA = `a) Dos bien droit`;
    const cB = `b) Genoux flechis`;
    const cC = `c) Bras tendus haut`;
    raw.push({ text: qText, score: 0.96, x0: 66, y0: qY0, x1: 834, y1: qY0 + lineH });
    const cY0 = qY0 + lineH + rowGap;
    raw.push({ text: cA, score: 0.95, x0: 66, y0: cY0, x1: 274, y1: cY0 + lineH });
    raw.push({ text: cB, score: 0.95, x0: 332, y0: cY0, x1: 540, y1: cY0 + lineH });
    raw.push({ text: cC, score: 0.95, x0: 598, y0: cY0, x1: 816, y1: cY0 + lineH });

    raw.push({ text: '\\', score: 0.92, x0: 40, y0: qY0 + 10, x1: 50, y1: qY0 + 32 });
    raw.push({ text: '|', score: 0.91, x0: 42, y0: cY0 + 40, x1: 50, y1: cY0 + 62 });

    const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pW, pH);
    const ov = computePairwiseMaxOverlapArea(blocks);
    const ctx = { stage: 'p6-realbook-ocr', seed, overlapY, blockCount: blocks.length, ov };

    checkBlockInvariants(blocks, pW, pH, ctx);
    check(ov.maxArea <= 0.5, 'layout.realbook-ocr-zero-overlap', `stacked headlines / multi-choice row has pairwise overlap ${ov.maxArea} pt²`, ctx);

    const bH1 = blocks.find((b) => b.text.includes(hl1));
    const bH2 = blocks.find((b) => b.text.includes(hl2));
    check(bH1 && bH2 && bH1.id !== bH2.id, 'layout.stacked-headlines-preserved', 'stacked display headlines lost or collapsed during overlap resolution', { ...ctx, texts: blocks.map((b) => b.text) });

    const bA = blocks.find((b) => b.text.includes('Dos bien droit'));
    const bB = blocks.find((b) => b.text.includes('Genoux flechis'));
    const bC = blocks.find((b) => b.text.includes('Bras tendus haut'));
    check(bA && bB && bC, 'layout.multichoice-all-preserved', 'one or more multi-choice items dropped', { ...ctx, texts: blocks.map((b) => b.text) });
    check(
      bA.id !== bB.id && bB.id !== bC.id && bA.id !== bC.id,
      'layout.multichoice-distinct-blocks',
      'multi-choice items merged into same block',
      { ...ctx, ids: [bA?.id, bB?.id, bC?.id] }
    );
    check(
      !bA.text.includes('Quelle posture'),
      'layout.multichoice-no-question-swallow',
      'question prompt swallowed choice a) causing row bounding-box collision',
      { ...ctx, aText: bA?.text }
    );
  });

  await runPart(violations, () => {
    const r = createRng('layout:p6-generous-leading', seed);
    const rawW = 595, rawH = 842;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const sz = r.float(8.2, 9.2);
    const intraGap = sz * r.float(0.76, 0.92);
    const intraPitch = sz * 1.10 + intraGap;
    const paraBreakPitch = sz * 1.10 + sz * r.float(2.15, 2.65);
    const colX = 62, colW = 468;
    const glItems = [];
    const p1Tags = [];
    const p2Tags = [];

    let yTop = r.float(90, 140);
    const n1 = r.int(4, 5);
    for (let li = 0; li < n1; li++) {
      const tag = `Glp1l${li}x`;
      p1Tags.push(tag);
      const sent = makeSentence(r, 7, tag);
      const txt = li === n1 - 1 ? `${sent.replace(/[.,;!?]$/, '')}.` : sent.replace(/[.,;!?]$/, '');
      glItems.push({
        str: txt,
        width: colW * (li === n1 - 1 ? 0.62 : 0.95),
        fontName: 'Times-Roman',
        transform: [sz, 0, 0, sz, colX, rawH - (yTop + sz * 0.88)],
      });
      yTop += li === n1 - 1 ? paraBreakPitch : intraPitch;
    }
    const n2 = r.int(3, 5);
    for (let li = 0; li < n2; li++) {
      const tag = `Glp2l${li}x`;
      p2Tags.push(tag);
      const sent = makeSentence(r, 7, tag);
      const txt = li === n2 - 1 ? `${sent.replace(/[.,;!?]$/, '')}.` : sent.replace(/[.,;!?]$/, '');
      glItems.push({
        str: txt,
        width: colW * (li === n2 - 1 ? 0.58 : 0.94),
        fontName: 'Times-Roman',
        transform: [sz, 0, 0, sz, colX, rawH - (yTop + sz * 0.88)],
      });
      yTop += intraPitch;
    }

    const res = extractDigitalBlocks({ items: r.shuffle(glItems), styles }, vp);
    const ov = computePairwiseMaxOverlapArea(res.blocks);
    const ctx = { stage: 'p6-generous-leading', seed, sz: +sz.toFixed(2), gapRatio: +(intraGap / sz).toFixed(2), blockCount: res.blocks.length };
    check(res.isDigital === true, 'layout.generous-leading-digital', 'generous-leading page not digital', ctx);
    checkBlockInvariants(res.blocks, vp.width, vp.height, ctx);
    check(ov.maxArea <= 0.5, 'layout.generous-leading-zero-overlap', `overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    const owners1 = new Set(p1Tags.map((t) => res.blocks.findIndex((b) => b.text.includes(t))));
    const owners2 = new Set(p2Tags.map((t) => res.blocks.findIndex((b) => b.text.includes(t))));
    check(owners1.size === 1 && ![...owners1].includes(-1), 'layout.generous-leading-no-shatter', `generous-leading paragraph 1 shattered across ${owners1.size} blocks`, { ...ctx, owners1: [...owners1] });
    check(owners2.size === 1 && ![...owners2].includes(-1), 'layout.generous-leading-para2-intact', `generous-leading paragraph 2 shattered across ${owners2.size} blocks`, { ...ctx, owners2: [...owners2] });
    const idx1 = [...owners1][0], idx2 = [...owners2][0];
    check(idx1 !== idx2 && idx1 < idx2, 'layout.generous-leading-para-break', `distinct generous-leading paragraphs merged or misordered (${idx1}, ${idx2})`, { ...ctx, idx1, idx2 });
  });

  await runPart(violations, () => {
    const r = createRng('layout:p6-scanner-url', seed);
    const rawW = 595, rawH = 842;
    const vp = { width: rawW, height: rawH, scale: 1, transform: [1, 0, 0, -1, 0, rawH] };
    const footerText = r.pick([
      'www.scanpapyrus.com - Scan document to PDF',
      'https://scan-utility.example/app - Scanned PDF copy',
      'Created by www.pdfscanner.test - Evaluation version',
    ]);
    const isBottom = r.bool(0.75);
    const footSize = r.float(7.2, 8.8);
    const footYTop = isBottom ? rawH * r.float(0.972, 0.986) : rawH * r.float(0.010, 0.022);
    const footerItem = {
      str: footerText,
      width: 210,
      fontName: 'Helvetica',
      transform: [footSize, 0, 0, footSize, 180, rawH - (footYTop + footSize * 0.85)],
    };

    const bodyItems = [
      { str: `Corps principal page ${seed} avec texte authentique et complet.`, width: 390, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 65, rawH - 120] },
      { str: 'La respiration reste fluide pendant chaque mouvement naturel.', width: 375, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 65, rawH - 135] },
      footerItem,
    ];
    const bodyRes = extractDigitalBlocks({ items: r.shuffle(bodyItems), styles }, vp);
    check(bodyRes.isDigital === true && bodyRes.blocks.length >= 1, 'layout.scanner-url-body-kept', 'body text lost alongside scanner footer', { seed });
    const leaked = bodyRes.blocks.some((b) => /(?:scanpapyrus|scan-utility|pdfscanner)/i.test(b.text));
    check(!leaked, 'layout.scanner-url-footer-filtered', `edge scanner-URL footer leaked into blocks: "${footerText}"`, { seed, footerText, isBottom });

    const scanOnly = extractDigitalBlocks({
      items: [
        footerItem,
        { str: String(r.int(1, 500)), width: 16, fontName: 'Helvetica', transform: [9, 0, 0, 9, 540, 20] },
      ],
      styles,
    }, vp);
    check(
      scanOnly.isDigital === false && scanOnly.blocks.length === 0,
      'layout.scanner-url-only-triggers-ocr',
      `scanner-URL-only page falsely treated as digital (${scanOnly.blocks.length} blocks)`,
      { seed, footerText, scanOnly }
    );
  });

  await runPart(violations, () => {
    const r = createRng('layout:p6-ocr-table', seed);
    const canvasW = 900, canvasH = 1274, pW = 595, pH = 842;
    const rows = r.int(4, 6);
    const cols = 3;
    const colStarts = [64, 344, 624];
    const colW = 210;
    const rowH = r.int(22, 26);
    const rowGap = r.int(10, 14);
    const ocrItems = [];
    const cells = [];
    let cy = r.int(140, 220);

    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const tag = `otbl${row}c${col}x`;
        const w1 = r.pick(LATIN_WORDS);
        const text = `${w1[0].toUpperCase()}${w1.slice(1)} ${tag}`;
        const x0 = colStarts[col] + r.int(-2, 2);
        const x1 = x0 + Math.round(colW * r.float(0.68, 0.92));
        const y0 = cy + r.int(-1, 1);
        const y1 = y0 + rowH;
        ocrItems.push({ text, score: r.float(0.88, 0.99), x0, y0, x1, y1 });
        cells.push({ row, col, tag });
      }
      cy += rowH + rowGap;
    }

    const blocks = groupOcrItems(r.shuffle(ocrItems), canvasW, canvasH, pW, pH);
    const ov = computePairwiseMaxOverlapArea(blocks);
    const ctx = { stage: 'p6-ocr-table', seed, rows, cols, blockCount: blocks.length, ov };

    checkBlockInvariants(blocks, pW, pH, ctx);
    check(ov.maxArea <= 0.5, 'layout.ocr-table-zero-overlap', `OCR table has pairwise overlap ${ov.maxArea} pt²`, ctx);

    const ownerByKey = new Map();
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi];
      const hits = cells.filter((c) => b.text.includes(c.tag));
      if (!hits.length) continue;
      const dCols = new Set(hits.map((c) => c.col));
      const dRows = new Set(hits.map((c) => c.row));
      check(dCols.size === 1, 'layout.ocr-table-no-col-merge', `OCR table block merged columns ${JSON.stringify([...dCols])}`, { ...ctx, text: b.text.slice(0, 70) });
      check(dRows.size === 1, 'layout.ocr-table-no-row-flatten', `OCR table block flattened rows ${JSON.stringify([...dRows])} into run-on prose`, { ...ctx, text: b.text.slice(0, 70) });
      for (const c of hits) ownerByKey.set(`${c.row},${c.col}`, bi);
    }
    for (const c of cells) {
      check(ownerByKey.has(`${c.row},${c.col}`), 'layout.ocr-table-cell-preserved', `OCR table cell (${c.row},${c.col}) dropped`, { ...ctx, c });
    }
    let prevIdx = -1;
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < cols; col++) {
        const cur = ownerByKey.get(`${row},${col}`);
        check(cur > prevIdx, 'layout.ocr-table-row-major', `OCR table cell (${row},${col}) at index ${cur} out of row-major order after ${prevIdx}`, { ...ctx, row, col, cur, prevIdx });
        prevIdx = cur;
      }
    }

    if (seed === 1 || seed === 7546 || seed % 10 === 0) {
      const checkJitterTable = (tag, rowH, rowY0s, invPrefix) => {
        const jItems = [];
        const jCells = [];
        for (let row = 0; row < rowY0s.length; row++) {
          for (let col = 0; col < 3; col++) {
            const cTag = `${tag}r${row}c${col}z`;
            const x0 = colStarts[col];
            const x1 = x0 + 172;
            const y0 = rowY0s[row];
            jItems.push({ text: `Entry ${cTag}`, score: 0.96, x0, y0, x1, y1: y0 + rowH });
            jCells.push({ row, col, tag: cTag });
          }
        }
        const jBlocks = groupOcrItems(jItems, canvasW, canvasH, pW, pH);
        const jOv = computePairwiseMaxOverlapArea(jBlocks);
        const jCtx = { stage: tag, seed, rowH, rowY0s, blockCount: jBlocks.length, jOv };
        checkBlockInvariants(jBlocks, pW, pH, jCtx);
        check(
          jBlocks.length === 12 && jOv.maxArea <= 0.5,
          `${invPrefix}-cell-count`,
          `${tag} expected 12 separated table cells with zero overlap, got blocks=${jBlocks.length} ov=${jOv.maxArea}`,
          jCtx
        );
        const jOwner = new Map();
        for (let bi = 0; bi < jBlocks.length; bi++) {
          const hits = jCells.filter((c) => jBlocks[bi].text.includes(c.tag));
          const dCols = new Set(hits.map((c) => c.col));
          const dRows = new Set(hits.map((c) => c.row));
          check(
            dCols.size === 1 && dRows.size === 1 && hits.length === 1,
            `${invPrefix}-no-flatten`,
            `${tag} merged/flattened cells: cols=${JSON.stringify([...dCols])} rows=${JSON.stringify([...dRows])}`,
            { ...jCtx, text: jBlocks[bi].text }
          );
          if (hits.length === 1) jOwner.set(`${hits[0].row},${hits[0].col}`, bi);
        }
        let jPrev = -1;
        for (let row = 0; row < 4; row++) {
          for (let col = 0; col < 3; col++) {
            const cur = jOwner.get(`${row},${col}`);
            check(cur !== undefined && cur > jPrev, `${invPrefix}-row-major`, `${tag} cell (${row},${col}) missing or out of order`, { ...jCtx, row, col, cur, jPrev });
            jPrev = cur;
          }
        }
      };

      checkJitterTable('s7546', 25, [186, 219, 256, 289], 'layout.ocr-table-seed7546-regression');
      checkJitterTable('wj26', 26, [186, 220, 258, 292], 'layout.ocr-table-worst-jitter-regression');

      const proseColStarts = [54, 342, 630];
      const proseRowY0s = [160, 192, 224, 272, 304, 336];
      const proseItems = [];
      const proseTokens = [];
      const proseLines = [
        'Keep steady breathing through',
        'every smooth movement while',
        'holding balanced posture now.',
        'Maintain shoulder alignment on',
        'each controlled cycle before',
        'returning cleanly to neutral.',
      ];
      for (let col = 0; col < 3; col++) {
        for (let li = 0; li < proseRowY0s.length; li++) {
          const tok = `pc${col}l${li}q`;
          const para = li < 3 ? 0 : 1;
          const x0 = proseColStarts[col];
          const x1 = x0 + (li % 3 === 2 ? 196 : 220);
          const y0 = proseRowY0s[li];
          proseItems.push({ text: `${proseLines[li]} ${tok}`, score: 0.96, x0, y0, x1, y1: y0 + 25 });
          proseTokens.push({ col, para, li, tok });
        }
      }
      const proseBlocks = groupOcrItems(proseItems, canvasW, canvasH, pW, pH);
      const proseOv = computePairwiseMaxOverlapArea(proseBlocks);
      const proseCtx = { stage: 'p6-ocr-3col-prose-non-table', seed, blockCount: proseBlocks.length, proseOv };
      checkBlockInvariants(proseBlocks, pW, pH, proseCtx);
      check(
        proseBlocks.length === 6 && proseOv.maxArea <= 0.5,
        'layout.ocr-3col-prose-not-table',
        `tightly-leaded 3-col OCR prose with paragraph breaks misclassified as table (blocks=${proseBlocks.length}, expected 6)`,
        proseCtx
      );
      for (let bi = 0; bi < proseBlocks.length; bi++) {
        const hits = proseTokens.filter((t) => proseBlocks[bi].text.includes(t.tok));
        const dCols = new Set(hits.map((t) => t.col));
        const dParas = new Set(hits.map((t) => t.para));
        check(
          hits.length === 3 && dCols.size === 1 && dParas.size === 1,
          'layout.ocr-3col-prose-paragraph-grouping',
          `3-col OCR prose block #${bi} bad grouping: hits=${hits.length} cols=${JSON.stringify([...dCols])} paras=${JSON.stringify([...dParas])}`,
          { ...proseCtx, bi, text: proseBlocks[bi].text.slice(0, 80) }
        );
      }
    }
  });

  await runPart(violations, () => {
    const parseFontHints = layoutMod?.parseFontHints;
    const classifyTechnicalLine = layoutMod?.classifyTechnicalLine;
    const classifyTechnicalBlock = layoutMod?.classifyTechnicalBlock;
    check(
      typeof parseFontHints === 'function' &&
      typeof classifyTechnicalLine === 'function' &&
      typeof classifyTechnicalBlock === 'function',
      'layout.tech-exports',
      'layout.js must export parseFontHints, classifyTechnicalLine, and classifyTechnicalBlock',
      { seed }
    );

    const r = createRng('layout:p6-tech', seed);
    const prefix = () => Array.from({ length: 6 }, () => String.fromCharCode(65 + r.int(0, 25))).join('') + '+';

    const mathFontName = r.pick(['CMMI10', 'CMSY10', 'STIXTwoMath-Regular', 'CambriaMath', 'LatinModernMath-Regular', 'MSBM10']);
    const mh = parseFontHints(`${prefix()}${mathFontName}`, { fontFamily: 'serif' });
    check(mh && mh.isMathFont === true, 'layout.tech-parseFontHints-math', `math font ${mathFontName} not detected`, { seed, mathFontName, mh });

    const monoFontName = r.pick(['CMTT10', 'Courier-Bold', 'NimbusMonL-Regu', 'JetBrainsMono-Regular', 'Consolas']);
    const mo = parseFontHints(`${prefix()}${monoFontName}`, { fontFamily: 'monospace', isMonospace: true });
    check(mo && mo.family === 'mono' && mo.isMathFont === false, 'layout.tech-parseFontHints-mono', `mono font ${monoFontName} misclassified`, { seed, monoFontName, mo });

    const normFont = parseFontHints('Times-BoldItalic', { fontFamily: 'serif' });
    check(normFont && normFont.isMathFont === false && normFont.family !== 'mono' && normFont.bold === true && normFont.italic === true, 'layout.tech-parseFontHints-normal', 'normal serif bold-italic misclassified', { seed, normFont });

    const vertHint = parseFontHints('Ryumin-Light', { fontFamily: 'serif', vertical: true });
    check(vertHint && vertHint.vertical === true, 'layout.tech-parseFontHints-vertical', 'vertical style flag lost in parseFontHints', { seed, vertHint });

    const rawW = 595, rawH = 842;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const techStyles = {
      ...styles,
      fSerif: { fontFamily: 'serif', fontName: 'Times-Roman' },
      fMath: { fontFamily: 'serif', fontName: `${prefix()}${mathFontName}` },
      fMono: { fontFamily: 'monospace', fontName: `${prefix()}${monoFontName}`, isMonospace: true },
      fCourierProse: { fontFamily: 'monospace', fontName: 'Courier-Bold', isMonospace: true },
    };

    const mathExpr = r.pick([
      'Attention(Q, K, V) = softmax(QK^T / √d_k) V',
      '∑_{i=1}^n x_i ≥ ∫_0^∞ f(t) dt',
      '∇_θ L(θ) = E[||y - f_θ(x)||^2] ≤ ε',
    ]);
    const codeLines = r.pick([
      ['# compute scaled attention weights', 'def forward(q, k, v):', '    return softmax(q @ k.T) @ v'],
      ['// update model parameters', 'export function step(x, lr) {', '  return x - lr * grad(x);', '}'],
      ['// deterministic hash fold', 'const mix = (a, b) => (a ^ b) >>> 0;', 'return table[mix(idx, seed)];'],
    ]);
    const greekProse = 'Ελληνικά κείμενα για επιβεβαίωση της μετάφρασης χωρίς εξισώσεις.';
    const courierProse = `Maintenez le dos droit pendant chaque mouvement naturel de base.`;
    const inlineMathProse = `We set λ = 0.01 and train the model for 100 epochs with decay.`;

    const items = [];
    let y = 72;
    const pushLine = (str, fontName, sz = 10.5, x = 56, w = 440) => {
      items.push({ str, width: w, fontName, transform: [sz, 0, 0, sz, x, rawH - (y + sz * 0.88)] });
      y += sz * 1.30;
    };

    pushLine(`IntroTag${seed} ${inlineMathProse}`, 'fSerif', 10.5, 56, 460);
    pushLine('The convergence remains smooth across diverse evaluation benchmarks.', 'fSerif', 10.5, 56, 440);
    y += 4;

    pushLine(mathExpr, 'fMath', 11.0, 96, 360);
    y += 4;

    pushLine(`AfterMath${seed} Each layer applies residual normalization before projection.`, 'fSerif', 10.5, 56, 450);
    pushLine('This architecture scales efficiently to long multi-column manuscripts.', 'fSerif', 10.5, 56, 445);
    y += 14;

    for (const cl of codeLines) pushLine(cl, 'fMono', 9.5, 64, 380);
    y += 16;

    pushLine(greekProse, 'fSerif', 10.5, 56, 450);
    pushLine('Οι παράγραφοι διατηρούν τη φυσική ροή του κειμένου στη σελίδα.', 'fSerif', 10.5, 56, 445);
    y += 18;

    pushLine(`CourierProse${seed} ${courierProse}`, 'fCourierProse', 10.5, 56, 460);
    pushLine('La respiration reste lente et régulière durant toute la séance.', 'fCourierProse', 10.5, 56, 445);

    const techTc = { items: r.shuffle(items), styles: techStyles };
    const res1 = extractDigitalBlocks(techTc, vp, { preserveTechnical: true });
    const res2 = extractDigitalBlocks(structuredClone(techTc), vp, { preserveTechnical: true });
    const ov = computePairwiseMaxOverlapArea(res1.blocks);
    const ctx = { stage: 'p6-tech', seed, blockCount: res1.blocks.length };

    check(deepEqual(res1, res2), 'layout.tech-deterministic', 'extractDigitalBlocks(preserveTechnical) not deterministic', ctx);
    check(res1.isDigital === true, 'layout.tech-digital', 'technical page misclassified as scan', ctx);
    checkBlockInvariants(res1.blocks, vp.width, vp.height, ctx);
    check(ov.maxArea <= 0.5, 'layout.tech-zero-overlap', `technical page overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    const mathBlk = res1.blocks.find((b) => b.text.includes(mathExpr.slice(0, 12)));
    check(mathBlk && mathBlk.preserve === true && mathBlk.preserveReason === 'math', 'layout.tech-math-preserved', `display math block not preserved as math`, { ...ctx, mathBlk });
    check(!mathBlk.text.includes(`IntroTag${seed}`) && !mathBlk.text.includes(`AfterMath${seed}`), 'layout.tech-math-isolated', 'display math merged with adjacent prose', { ...ctx, text: mathBlk?.text });

    const codeBlk = res1.blocks.find((b) => b.text.includes(codeLines[1].trim()));
    check(codeBlk && codeBlk.preserve === true && codeBlk.preserveReason === 'code', 'layout.tech-code-preserved', `code listing not preserved as code`, { ...ctx, codeBlk });
    check(codeBlk.text.includes('\n'), 'layout.tech-code-newlines', 'code block lines were not joined with newline', { ...ctx, text: codeBlk?.text });

    const inlineBlk = res1.blocks.find((b) => b.text.includes(`IntroTag${seed}`));
    check(inlineBlk && !inlineBlk.preserve, 'layout.tech-inline-math-translatable', 'prose with inline math falsely marked preserve=true', { ...ctx, inlineBlk });

    const greekBlk = res1.blocks.find((b) => b.text.includes('Ελληνικά'));
    check(greekBlk && !greekBlk.preserve, 'layout.tech-greek-prose-not-math', 'Greek prose falsely flagged as math!', { ...ctx, greekBlk });

    const courBlk = res1.blocks.find((b) => b.text.includes(`CourierProse${seed}`));
    check(courBlk && !courBlk.preserve, 'layout.tech-courier-prose-not-code', 'Courier French/English prose falsely flagged as code!', { ...ctx, courBlk });

    const withBg = res1.blocks.map((b) => ({ ...b, bg: { confident: true, inkRatio: 0.25 } }));
    const slack = computeSafeSlack(withBg, vp.height);
    check(slack.get(mathBlk.id) === 0 && slack.get(codeBlk.id) === 0, 'layout.tech-preserve-zero-slack', 'preserved technical block received non-zero slack', { ...ctx, mathSlack: slack.get(mathBlk.id), codeSlack: slack.get(codeBlk.id) });
    const aboveBottom = inlineBlk.box.y + inlineBlk.box.h + (slack.get(inlineBlk.id) || 0);
    check(aboveBottom <= mathBlk.box.y + 1e-6, 'layout.tech-slack-respects-preserve-obstacle', 'prose above display math expanded into preserved equation', { ...ctx, aboveBottom, mathTop: mathBlk.box.y });

    const resOff = extractDigitalBlocks(techTc, vp, { preserveTechnical: false });
    check(resOff.blocks.every((b) => !b.preserve), 'layout.tech-toggle-off', 'preserveTechnical:false still marked blocks as preserve', { seed });
  });

  await runPart(violations, () => {
    const isCjkVerticalText = layoutMod?.isCjkVerticalText;
    const resolveOverlayWritingMode = layoutMod?.resolveOverlayWritingMode;
    check(
      typeof isCjkVerticalText === 'function' && typeof resolveOverlayWritingMode === 'function',
      'layout.frontier2-exports',
      'layout.js must export isCjkVerticalText and resolveOverlayWritingMode',
      { seed }
    );

    const r = createRng('layout:p6-frontier2', seed);

    check(isCjkVerticalText('吾輩は猫である。') === true && isCjkVerticalText('東京の春は美しい。') === true, 'layout.vcjk-helper-true', 'isCjkVerticalText missed CJK text', { seed });
    check(isCjkVerticalText('SIDEBAR') === false && isCjkVerticalText('12345') === false && isCjkVerticalText('مرحبا') === false, 'layout.vcjk-helper-false', 'isCjkVerticalText false positive on non-CJK', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 120, h: 200 }, size: 12 }, 'ja') === 'vertical-rl', 'layout.vcjk-resolve-ja', 'vertical-rl -> ja should stay vertical-rl', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 120, h: 200 }, size: 12 }, 'zh-CN') === 'vertical-rl', 'layout.vcjk-resolve-zh', 'vertical-rl -> zh-CN should stay vertical-rl', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 120, h: 200 }, size: 12 }, 'en') === 'horizontal-tb', 'layout.vcjk-resolve-en-wide', 'wide vertical-rl -> en should become horizontal-tb', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 22, h: 180 }, size: 12 }, 'en') === 'vertical-rl', 'layout.vcjk-resolve-en-strip', 'narrow vertical strip -> en should stay vertical-rl', { seed });
    check(resolveOverlayWritingMode({ box: { w: 22, h: 180 }, size: 12 }, 'ja') === 'horizontal-tb', 'layout.vcjk-resolve-horiz', 'horizontal block must stay horizontal-tb', { seed });

    const enc = (seed - 1) % 4;
    const rawW = 595, rawH = 842;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const colTexts = ['東風が静かに吹く朝。', '京の町に光が差す。', '春の花が穏やかに咲く。'];

    if (enc === 0) {
      const vStyles = { fVert: { fontFamily: 'serif', vertical: true, ascent: 0.85, descent: -0.15 }, fLat: { fontFamily: 'sans-serif' } };
      const colW = 14, colPitch = 22;
      const vItems = [
        { str: `VERTLATIN${seed}`, width: 90, fontName: 'fLat', transform: [0, 12, -12, 0, 20, 420] },
      ];
      for (let c = 0; c < 3; c++) {
        const x = 490 - c * colPitch;
        const txt = colTexts[c];
        vItems.push({ str: txt, width: colW, height: txt.length * colW, dir: 'ttb', fontName: 'fVert', transform: [colW, 0, 0, colW, x, rawH - 110] });
      }
      const res = extractDigitalBlocks({ items: r.shuffle(vItems), styles: vStyles }, vp);
      check(res.isDigital === true && res.blocks.length >= 1, 'layout.vcjk-enc1-extracted', 'WMode=1 vertical CJK extracted 0 blocks', { seed, res });
      checkBlockInvariants(res.blocks, vp.width, vp.height, { stage: 'p6-vcjk-enc1', seed });
      const vBlk = res.blocks.find((b) => b.writingMode === 'vertical-rl');
      check(Boolean(vBlk), 'layout.vcjk-enc1-writingMode', 'WMode=1 CJK missing writingMode=vertical-rl', { seed, blocks: res.blocks });
      const allTxt = res.blocks.map((b) => b.text).join('');
      check(allTxt.indexOf('東風') >= 0 && allTxt.indexOf('京の町') > allTxt.indexOf('東風') && allTxt.indexOf('春の花') > allTxt.indexOf('京の町'), 'layout.vcjk-enc1-rtl-order', 'WMode=1 vertical CJK not in right-to-left column order', { seed, allTxt });
      check(!allTxt.includes(`VERTLATIN${seed}`), 'layout.vcjk-rotated-latin-dropped', 'rotated Latin watermark leaked into vertical CJK page', { seed, allTxt });
    } else if (enc === 1) {
      const downward = r.bool(0.5);
      const colW = 14, colPitch = 22;
      const vItems = [
        { str: `ROTATEDSTAMP${seed}`, width: 90, fontName: 'Helvetica', transform: [0, 12, -12, 0, 24, 380] },
      ];
      for (let c = 0; c < 3; c++) {
        const x = 490 - c * colPitch;
        const txt = colTexts[c];
        const runH = txt.length * colW;
        const yTop = 110;
        const transform = downward
          ? [0, -colW, colW, 0, x, rawH - yTop]
          : [0, colW, -colW, 0, x, rawH - (yTop + runH)];
        vItems.push({ str: txt, width: runH, fontName: 'Times-Roman', transform });
      }
      const res = extractDigitalBlocks({ items: r.shuffle(vItems), styles }, vp);
      check(res.isDigital === true && res.blocks.length >= 1, 'layout.vcjk-enc2-extracted', '±90°-rotated vertical CJK extracted 0 blocks', { seed, downward });
      checkBlockInvariants(res.blocks, vp.width, vp.height, { stage: 'p6-vcjk-enc2', seed, downward });
      check(res.blocks.some((b) => b.writingMode === 'vertical-rl'), 'layout.vcjk-enc2-writingMode', '±90°-rotated CJK missing writingMode=vertical-rl', { seed, downward });
      const allTxt = res.blocks.map((b) => b.text).join('');
      check(allTxt.indexOf('東風') >= 0 && allTxt.indexOf('京の町') > allTxt.indexOf('東風') && allTxt.indexOf('春の花') > allTxt.indexOf('京の町'), 'layout.vcjk-enc2-rtl-order', '±90°-rotated vertical CJK not in right-to-left order', { seed, downward, allTxt });
      check(!allTxt.includes(`ROTATEDSTAMP${seed}`), 'layout.vcjk-rotated-latin-dropped', 'rotated Latin watermark leaked alongside rotated CJK', { seed, allTxt });
    } else if (enc === 2) {
      const colW = 14, colPitch = 26;
      const vItems = [];
      for (let c = 0; c < 2; c++) {
        const chars = [...colTexts[c]];
        const x = 490 - c * colPitch;
        for (let i = 0; i < chars.length; i++) {
          const yTop = 100 + i * (colW + 2.5);
          vItems.push({ str: chars[i], width: colW, fontName: 'Times-Roman', transform: [colW, 0, 0, colW, x, rawH - (yTop + colW * 0.88)] });
        }
      }
      const hChars = [...'水平日本語の文章です。'];
      for (let i = 0; i < hChars.length; i++) {
        vItems.push({ str: hChars[i], width: colW, fontName: 'Times-Roman', transform: [colW, 0, 0, colW, 70 + i * (colW + 0.5), rawH - 680] });
      }
      const res = extractDigitalBlocks({ items: r.shuffle(vItems), styles }, vp);
      check(res.isDigital === true && res.blocks.length >= 2, 'layout.vcjk-enc3-extracted', 'stacked vertical CJK + horizontal control failed', { seed, count: res.blocks.length });
      checkBlockInvariants(res.blocks, vp.width, vp.height, { stage: 'p6-vcjk-enc3', seed });
      const vBlk = res.blocks.find((b) => b.text.includes('東風'));
      const hBlk = res.blocks.find((b) => b.text.includes('水平日本'));
      check(vBlk && vBlk.writingMode === 'vertical-rl', 'layout.vcjk-enc3-stacked-vertical', 'stacked single-glyph CJK not tagged vertical-rl', { seed, vBlk });
      check(hBlk && hBlk.writingMode !== 'vertical-rl', 'layout.vcjk-enc3-horiz-control', 'horizontal CJK falsely tagged vertical-rl', { seed, hBlk });
    } else {
      const canvasW = 900, canvasH = 1274;
      const ocrRaw = [
        { text: colTexts[0], score: 0.96, x0: 740, y0: 120, x1: 768, y1: 440, poly: [[740, 120], [740, 440], [768, 440], [768, 120]] },
        { text: colTexts[1], score: 0.96, x0: 696, y0: 120, x1: 724, y1: 440, poly: [[696, 120], [696, 440], [724, 440], [724, 120]] },
        { text: `OCRLATINVERT${seed}`, score: 0.99, x0: 20, y0: 140, x1: 46, y1: 430, poly: [[20, 140], [20, 430], [46, 430], [46, 140]] },
      ];
      const blocks = groupOcrItems(r.shuffle(ocrRaw), canvasW, canvasH, rawW, rawH);
      checkBlockInvariants(blocks, rawW, rawH, { stage: 'p6-vcjk-enc4', seed });
      const vBlk = blocks.find((b) => b.writingMode === 'vertical-rl');
      check(Boolean(vBlk), 'layout.vcjk-enc4-ocr-vertical', 'OCR vertical CJK not preserved as vertical-rl', { seed, blocks });
      const allTxt = blocks.map((b) => b.text).join('');
      check(allTxt.indexOf('東風') >= 0 && allTxt.indexOf('京の町') > allTxt.indexOf('東風'), 'layout.vcjk-enc4-rtl-order', 'OCR vertical CJK not ordered right-to-left', { seed, allTxt });
      check(!allTxt.includes(`OCRLATINVERT${seed}`), 'layout.vcjk-rotated-latin-dropped', 'OCR vertical Latin stamp leaked alongside vertical CJK', { seed, allTxt });
    }

    const margLines = r.bool(0.5) ? 1 : r.int(2, 3);
    const margItems = [];
    let my = 120;
    for (let li = 0; li < 6; li++) {
      margItems.push({
        str: `${li === 0 ? `BODYMAIN${seed}` : 'Main'} ${makeSentence(r, 6)}`,
        width: 345,
        fontName: 'Times-Roman',
        transform: [11, 0, 0, 11, 195, rawH - (my + 11 * 0.88)],
      });
      my += 14.5;
    }
    let mNoteY = 148;
    for (let li = 0; li < margLines; li++) {
      margItems.push({
        str: `${li === 0 ? `MARGNOTE${seed}` : 'Note'} ${makeSentence(r, 2)}`,
        width: 108,
        fontName: 'Times-Italic',
        transform: [9.2, 0, 0, 9.2, 26, rawH - (mNoteY + 9.2 * 0.88)],
      });
      mNoteY += 12;
    }
    margItems.push({ str: `ARXIVSTAMP${seed}`, width: 95, fontName: 'Helvetica', transform: [0, 11, -11, 0, 10, 340] });
    margItems.push({ str: `DIAGWATERMARK${seed}`, width: 120, fontName: 'Helvetica', transform: [12, 12, -12, 12, 140, 360] });
    margItems.push({ str: `UPSIDEDOWN${seed}`, width: 100, fontName: 'Helvetica', transform: [-10, 0, 0, -10, 360, 790] });

    const margRes = extractDigitalBlocks({ items: r.shuffle(margItems), styles }, vp);
    const margOv = computePairwiseMaxOverlapArea(margRes.blocks);
    const margCtx = { stage: 'p6-marginalia', seed, margLines, blockCount: margRes.blocks.length };
    checkBlockInvariants(margRes.blocks, vp.width, vp.height, margCtx);
    check(margOv.maxArea <= 0.5, 'layout.marginalia-zero-overlap', `marginalia page overlap ${margOv.maxArea} pt²`, { ...margCtx, margOv });
    const bodyIdx = margRes.blocks.findIndex((b) => b.text.includes(`BODYMAIN${seed}`));
    const margIdx = margRes.blocks.findIndex((b) => b.text.includes(`MARGNOTE${seed}`));
    check(bodyIdx >= 0 && margIdx >= 0 && bodyIdx !== margIdx, 'layout.marginalia-separated', `marginalia (${margIdx}) not cleanly separated from main body (${bodyIdx})`, { ...margCtx, bodyIdx, margIdx });
    check(margRes.blocks[margIdx].role === 'marginalia', 'layout.marginalia-role-tagged', `outer margin note missing role="marginalia"`, { ...margCtx, block: margRes.blocks[margIdx] });
    check(bodyIdx < margIdx, 'layout.marginalia-after-body', `outer-left marginalia (${margIdx}) appeared before main body (${bodyIdx})`, { ...margCtx, bodyIdx, margIdx });
    const margJoined = margRes.blocks.map((b) => b.text).join(' ');
    check(
      !margJoined.includes(`ARXIVSTAMP${seed}`) && !margJoined.includes(`DIAGWATERMARK${seed}`) && !margJoined.includes(`UPSIDEDOWN${seed}`),
      'layout.marginalia-watermarks-dropped',
      'rotated/diagonal/180° Latin watermark leaked into marginalia page',
      { ...margCtx, margJoined: margJoined.slice(0, 120) }
    );

    const [spW, spH] = r.pick([[842, 595], [792, 612]]);
    const spVp = { width: spW, height: spH, scale: 1, transform: [1, 0, 0, -1, 0, spH] };
    const isRtlSpread = r.bool(0.5);
    const spItems = [];
    const leftX = 44, rightX = Math.round(spW * 0.56);
    const halfW = Math.round(spW * 0.37);

    const buildHalf = (baseX, prefixTxt, isArabic) => {
      let hy = 86;
      for (let p = 0; p < 2; p++) {
        for (let li = 0; li < 3; li++) {
          const text = isArabic
            ? (p === 0 && li === 0
              ? `${prefixTxt} مرحبا بكم في اختبار ترجمة المستندات العربية بالكامل.`
              : 'تتم ترجمة الفقرات بدقة مع الحفاظ على تنسيق الصفحة الكامل.')
            : `${li === 0 ? `${prefixTxt}P${p}` : 'Spread'} ${makeSentence(r, 5)}`;
          spItems.push({ str: text, width: halfW, fontName: 'Times-Roman', transform: [10.5, 0, 0, 10.5, baseX, spH - (hy + 9.2)] });
          hy += 14;
        }
        hy += 24;
      }
    };
    const leftMarker = isRtlSpread ? 'اليسار' : `SPREADL${seed}`;
    const rightMarker = isRtlSpread ? 'اليمين' : `SPREADR${seed}`;
    buildHalf(leftX, leftMarker, isRtlSpread);
    buildHalf(rightX, rightMarker, isRtlSpread);

    const spRes = extractDigitalBlocks({ items: r.shuffle(spItems), styles }, spVp);
    const spOv = computePairwiseMaxOverlapArea(spRes.blocks);
    const spCtx = { stage: 'p6-spread', seed, spW, spH, isRtlSpread, blockCount: spRes.blocks.length };
    checkBlockInvariants(spRes.blocks, spW, spH, spCtx);
    check(spOv.maxArea <= 0.5, 'layout.spread-zero-overlap', `spread page overlap ${spOv.maxArea} pt²`, { ...spCtx, spOv });
    const leftBlks = spRes.blocks.map((b, i) => ({ b, i })).filter(({ b }) => b.spreadHalf === 'left');
    const rightBlks = spRes.blocks.map((b, i) => ({ b, i })).filter(({ b }) => b.spreadHalf === 'right');
    check(leftBlks.length >= 2 && rightBlks.length >= 2, 'layout.spread-halves-tagged', `expected >=2 blocks per spreadHalf, got left=${leftBlks.length}, right=${rightBlks.length}`, spCtx);
    check(
      !spRes.blocks.some((b) => b.text.includes(leftMarker) && b.text.includes(rightMarker)),
      'layout.spread-no-spine-merge',
      'block merged across two-up spread spine',
      spCtx
    );
    const maxLeftIdx = Math.max(...leftBlks.map((x) => x.i));
    const minLeftIdx = Math.min(...leftBlks.map((x) => x.i));
    const maxRightIdx = Math.max(...rightBlks.map((x) => x.i));
    const minRightIdx = Math.min(...rightBlks.map((x) => x.i));
    if (isRtlSpread) {
      check(maxRightIdx < minLeftIdx, 'layout.spread-rtl-reading-order', `RTL two-up spread did not order right-half before left-half`, { ...spCtx, maxRightIdx, minLeftIdx });
    } else {
      check(maxLeftIdx < minRightIdx, 'layout.spread-ltr-reading-order', `LTR two-up spread did not order left-half before right-half`, { ...spCtx, maxLeftIdx, minRightIdx });
    }
  });

  await runPart(violations, () => {
    const r = createRng('layout:p8-realdoc:sup-sub', seed);
    const rawW = 612, rawH = 792;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const bodyH = +r.float(9.5, 10.0).toFixed(2);
    const supRatio = r.float(0.65, 0.75);
    const subRatio = r.float(0.65, 0.75);
    const supH = +(bodyH * supRatio).toFixed(2);
    const subH = +(bodyH * subRatio).toFixed(2);
    const supLift = +r.float(3.4, 4.2).toFixed(2);
    const subDrop = +r.float(1.8, 2.5).toFixed(2);
    const pitch = +(bodyH * r.float(1.24, 1.32)).toFixed(2);
    const colX = 72;

    const sup1 = r.pick(['2', '-9', 'Q', 'T']);
    const sub1 = r.pick(['k', 'model', 'pos', 'head']);
    const sup2 = r.pick(['dmodel', '2i/dk', 'k+1', 'n+1']);
    const sup1W = Math.max(5.5, sup1.length * supH * 0.62);
    const sub1W = Math.max(5.5, sub1.length * subH * 0.56);
    const sup2W = +r.float(27.0, 32.0).toFixed(1);

    const p8Styles = {
      fRom: { fontFamily: 'serif', fontName: 'Times-Roman' },
    };

    const items = [];
    let yTop = r.float(84, 132);
    const addSpan = (str, x, w, sz, byTop) => {
      items.push({ str, width: w, fontName: 'fRom', transform: [sz, 0, 0, sz, x, rawH - byTop] });
    };

    const by0 = yTop + bodyH * 0.88;
    addSpan(`LtxL0${seed} Standard residual layers project contextual representations across each encoder stage`, colX, 438, bodyH, by0);
    yTop += pitch;

    const by1 = yTop + bodyH * 0.88;
    let cx = colX;
    const p1a = `LtxL1${seed} Each projection maps states into space R`;
    const p1aW = 205;
    addSpan(p1a, cx, p1aW, bodyH, by1);
    cx += p1aW + 0.4;
    addSpan(sup1, cx, sup1W, supH, by1 - supLift);
    cx += sup1W + 2.2;
    const p1b = 'and weight tensor W';
    const p1bW = 92;
    addSpan(p1b, cx, p1bW, bodyH, by1);
    cx += p1bW + 0.3;
    addSpan(sub1, cx, sub1W, subH, by1 + subDrop);
    cx += sub1W + 2.2;
    addSpan('with stable gradients', cx, 102, bodyH, by1);
    yTop += pitch;

    const by2 = yTop + bodyH * 0.88;
    cx = colX;
    const p2a = `LtxL2${seed} Residual scaling over domain R`;
    const p2aW = 166;
    addSpan(p2a, cx, p2aW, bodyH, by2);
    cx += p2aW + 0.4;
    addSpan(sup2, cx, sup2W, supH, by2 - supLift);
    cx += sup2W + 2.4;
    addSpan('preserves numerical convergence throughout training', cx, 232, bodyH, by2);
    yTop += pitch;

    const by3 = yTop + bodyH * 0.88;
    addSpan(`LtxL3${seed} without fragmenting sentences across neighboring baselines.`, colX, 310, bodyH, by3);

    const res = extractDigitalBlocks({ items: r.shuffle(items), styles: p8Styles }, vp);
    const ov = computePairwiseMaxOverlapArea(res.blocks);
    const ctx = {
      stage: 'p8-realdoc:sup-sub', seed, sc, bodyH, supH, subH, supLift, subDrop,
      sup1, sub1, sup2, blockCount: res.blocks.length,
    };

    check(res.isDigital === true, 'layout.p8-sup-digital', 'LaTeX sup/sub page misclassified as scan', ctx);
    checkBlockInvariants(res.blocks, vp.width, vp.height, ctx);
    check(ov.maxArea <= 0.5, 'layout.p8-sup-zero-overlap', `LaTeX sup/sub overlap ${ov.maxArea} pt²`, { ...ctx, ov });
    check(
      res.blocks.length === 1,
      'layout.p8-sup-single-intact-block',
      `LaTeX prose with -${supLift}pt superscripts shattered or split into ${res.blocks.length} blocks`,
      { ...ctx, texts: res.blocks.map((b) => b.text.slice(0, 70)) }
    );
    const blk = res.blocks[0];
    check(!blk.preserve, 'layout.p8-sup-prose-translatable', 'LaTeX prose with inline sup/sub falsely marked preserve=true', { ...ctx, blk });
    const t = blk.text;
    const p0 = t.indexOf(`LtxL0${seed}`);
    const p1 = t.indexOf(`LtxL1${seed}`);
    const p2 = t.indexOf(`LtxL2${seed}`);
    const p3 = t.indexOf(`LtxL3${seed}`);
    check(p0 >= 0 && p1 > p0 && p2 > p1 && p3 > p2, 'layout.p8-sup-line-order', 'LaTeX sup/sub lines lost or out of reading order', { ...ctx, t });
    const tNoTags = t
      .replaceAll(`LtxL0${seed}`, '')
      .replaceAll(`LtxL1${seed}`, '')
      .replaceAll(`LtxL2${seed}`, '')
      .replaceAll(`LtxL3${seed}`, '');
    check(tNoTags.includes(sup1) && tNoTags.includes(sup2), 'layout.p8-sup-tokens-preserved', `superscript token(s) dropped from host baseline (sup1=${sup1}, sup2=${sup2})`, { ...ctx, t });
    check(tNoTags.includes(sub1), 'layout.p8-sub-token-preserved', `subscript token "${sub1}" dropped from host baseline`, { ...ctx, t });
  });

  await runPart(violations, () => {
    const r = createRng('layout:p8-realdoc:booktabs-table', seed);
    const rawW = 612, rawH = 792;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const numCols = r.pick([3, 4]);
    const numRows = r.int(4, 5);
    const cellSize = +r.float(8.6, 9.5).toFixed(2);
    const rowPitch = +(cellSize * r.float(1.10, 1.25)).toFixed(2);
    const boldHeader = r.bool(0.5);
    const supH = +(cellSize * 0.70).toFixed(2);
    const supLift = +r.float(3.4, 3.8).toFixed(2);

    const marginX = 52;
    const colGap = +r.float(16, 22).toFixed(1);
    const colW = Math.floor((rawW - marginX * 2 - colGap * (numCols - 1)) / numCols);
    const colStarts = Array.from({ length: numCols }, (_, c) => marginX + c * (colW + colGap));

    const btStyles = {
      fReg: { fontFamily: 'serif', fontName: 'Times-Roman' },
      fBold: { fontFamily: 'serif', fontName: 'Times-Bold' },
    };

    const hdrLabels = ['LAYER TYPE', 'COST RATE', 'PATH LEN', 'SEQ OPS'];
    const items = [];
    const expectedCells = [];
    let yTop = r.float(105, 165);

    for (let row = 0; row < numRows; row++) {
      const by = yTop + cellSize * 0.88;
      for (let col = 0; col < numCols; col++) {
        const x0 = colStarts[col];
        if (row === 0) {
          const hText = hdrLabels[col];
          const w = Math.min(colW - 6, Math.max(46, hText.length * cellSize * 0.56));
          items.push({
            str: hText,
            width: w,
            fontName: boldHeader ? 'fBold' : 'fReg',
            transform: [cellSize, 0, 0, cellSize, x0, rawH - by],
          });
          expectedCells.push({ row, col, marker: hText, supToken: null });
        } else if (row === 1 && col === 1) {
          const pre = 'Cost n';
          const preW = 28;
          const sW = 5;
          const post = ` Bkr1c1x`;
          const postW = 36;
          items.push({ str: pre, width: preW, fontName: 'fReg', transform: [cellSize, 0, 0, cellSize, x0, rawH - by] });
          items.push({ str: '2', width: sW, fontName: 'fReg', transform: [supH, 0, 0, supH, x0 + preW + 0.3, rawH - (by - supLift)] });
          items.push({ str: post, width: postW, fontName: 'fReg', transform: [cellSize, 0, 0, cellSize, x0 + preW + sW + 0.6, rawH - by] });
          expectedCells.push({ row, col, marker: 'Bkr1c1x', supToken: '2' });
        } else if (row === 2 && col === 2) {
          const pre = 'Ops 10';
          const preW = 29;
          const sW = 9;
          const post = ` Bkr2c2x`;
          const postW = 36;
          items.push({ str: pre, width: preW, fontName: 'fReg', transform: [cellSize, 0, 0, cellSize, x0, rawH - by] });
          items.push({ str: '20', width: sW, fontName: 'fReg', transform: [supH, 0, 0, supH, x0 + preW + 0.3, rawH - (by - supLift)] });
          items.push({ str: post, width: postW, fontName: 'fReg', transform: [cellSize, 0, 0, cellSize, x0 + preW + sW + 0.6, rawH - by] });
          expectedCells.push({ row, col, marker: 'Bkr2c2x', supToken: '20' });
        } else {
          const tag = `Bkr${row}c${col}x`;
          const w1 = r.pick(LATIN_WORDS);
          const txt = `${w1[0].toUpperCase()}${w1.slice(1, 5)} ${tag}`;
          const w = Math.min(colW - 6, Math.max(46, txt.length * cellSize * 0.52));
          items.push({
            str: txt,
            width: w,
            fontName: 'fReg',
            transform: [cellSize, 0, 0, cellSize, x0, rawH - by],
          });
          expectedCells.push({ row, col, marker: tag, supToken: null });
        }
      }
      yTop += rowPitch;
    }

    const afterHeadY = yTop + cellSize * 2.3;
    const afterHeading = `3.5 Positional Encoding ${seed}`;
    items.push({ str: afterHeading, width: 175, fontName: 'fBold', transform: [12, 0, 0, 12, marginX, rawH - (afterHeadY + 12 * 0.88)] });
    items.push({ str: 'Since our model contains no recurrence we inject positional signals cleanly.', width: 420, fontName: 'fReg', transform: [10, 0, 0, 10, marginX, rawH - (afterHeadY + 26 + 10 * 0.88)] });

    const res = extractDigitalBlocks({ items: r.shuffle(items), styles: btStyles }, vp);
    const ov = computePairwiseMaxOverlapArea(res.blocks);
    const ctx = {
      stage: 'p8-realdoc:booktabs-table', seed, sc, numCols, numRows, cellSize,
      pitchRatio: +(rowPitch / cellSize).toFixed(3), boldHeader, blockCount: res.blocks.length,
    };

    check(res.isDigital === true, 'layout.p8-booktabs-digital', 'booktabs table page misclassified as scan', ctx);
    checkBlockInvariants(res.blocks, vp.width, vp.height, ctx);
    check(ov.maxArea <= 0.5, 'layout.p8-booktabs-zero-overlap', `booktabs table overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    const ownerByCell = new Map();
    for (let bi = 0; bi < res.blocks.length; bi++) {
      const b = res.blocks[bi];
      const hits = expectedCells.filter((c) => b.text.includes(c.marker));
      if (!hits.length) continue;
      const dCols = new Set(hits.map((c) => c.col));
      const dRows = new Set(hits.map((c) => c.row));
      check(dCols.size === 1, 'layout.p8-booktabs-no-col-merge', `booktabs cell block merged columns ${JSON.stringify([...dCols])}`, { ...ctx, text: b.text.slice(0, 70) });
      check(dRows.size === 1, 'layout.p8-booktabs-no-row-merge', `booktabs cell block merged rows ${JSON.stringify([...dRows])}`, { ...ctx, text: b.text.slice(0, 70) });
      check(b.kind !== 'label', 'layout.p8-booktabs-not-label', `booktabs table cell "${b.text}" falsely promoted to label`, { ...ctx, id: b.id, kind: b.kind, text: b.text });
      for (const c of hits) {
        ownerByCell.set(`${c.row},${c.col}`, bi);
        if (c.supToken) {
          check(b.text.includes(c.supToken), 'layout.p8-booktabs-sup-preserved', `table cell (${c.row},${c.col}) dropped superscript "${c.supToken}"`, { ...ctx, text: b.text });
        }
      }
    }

    for (const c of expectedCells) {
      check(ownerByCell.has(`${c.row},${c.col}`), 'layout.p8-booktabs-cell-present', `booktabs table cell (${c.row},${c.col}) "${c.marker}" missing`, { ...ctx, c });
    }

    let prevIdx = -1;
    for (let row = 0; row < numRows; row++) {
      for (let col = 0; col < numCols; col++) {
        const cur = ownerByCell.get(`${row},${col}`);
        check(cur > prevIdx, 'layout.p8-booktabs-row-major', `booktabs cell (${row},${col}) at block ${cur} out of row-major order after ${prevIdx}`, { ...ctx, row, col, cur, prevIdx });
        prevIdx = cur;
      }
    }

    const headIdx = res.blocks.findIndex((b) => b.text.includes(afterHeading));
    check(headIdx > prevIdx, 'layout.p8-booktabs-before-next-section', `following heading (idx=${headIdx}) interleaved before booktabs table end (idx=${prevIdx})`, { ...ctx, headIdx, prevIdx });
  });

  await runPart(violations, async () => {
    const r = createRng('layout:p8-realdoc:display-vs-tail', seed);
    const rawW = 612, rawH = 792;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };

    const [fnA, fnB, fnC, varName] = r.pick([
      ['MultiHead', 'Concat', 'Attention', 'head'],
      ['BlockAttn', 'Combine', 'Project', 'slot'],
      ['ScaledMap', 'Aggregate', 'Transform', 'unit'],
      ['LayerFuse', 'Compose', 'Normalize', 'part'],
    ]);
    const tailText = r.pick([
      'warmup_steps = 4000.',
      'drop_rate = 0.1.',
      'beta_2 = 0.98.',
      'step_limit = 5000.',
    ]);

    const eqStyles = {
      fRom: { fontFamily: 'serif', fontName: 'Times-Roman' },
      fMath: { fontFamily: 'serif', fontName: 'ABCDEF+CMMI10' },
    };

    const sz = 10;
    const items = [];
    const pushLine = (str, fontName, x, w, yTop, s = sz) => {
      items.push({ str, width: w, fontName, transform: [s, 0, 0, s, x, rawH - (yTop + s * 0.88)] });
    };

    pushLine(`AboveEq${seed} Multi-head projections allow the model to attend jointly to information`, 'fRom', 72, 464, 78);
    pushLine('from different representation subspaces across positions in parallel layers:', 'fRom', 72, 442, 90.5);

    const eq1Y = 114;
    const eq1Parts = [
      { s: `${fnA}(`, f: 'fRom', w: 54 },
      { s: 'Q, K, V', f: 'fMath', w: 36 },
      { s: `) = ${fnB}(${varName}1, ..., ${varName}h)`, f: 'fRom', w: 148 },
      { s: 'WO', f: 'fMath', w: 18 },
    ];
    let ex = 178;
    for (const part of eq1Parts) {
      pushLine(part.s, part.f, ex, part.w, eq1Y);
      ex += part.w + 0.5;
    }

    const eq2Y = 128;
    const eq2Parts = [
      { s: `where ${varName}i = ${fnC}(`, f: 'fRom', w: 118 },
      { s: 'QWi, KWi, VWi', f: 'fMath', w: 74 },
      { s: ')', f: 'fRom', w: 5 },
    ];
    ex = 207;
    for (const part of eq2Parts) {
      pushLine(part.s, part.f, ex, part.w, eq2Y);
      ex += part.w + 0.5;
    }

    const p2Y = 156;
    const p2Pitch = 12.2;
    pushLine(`BelowEq${seed} We increase the learning rate linearly during early training steps and select`, 'fRom', 72, 466, p2Y);
    pushLine('the schedule threshold consistently across every experimental run using', 'fRom', 72, 452, p2Y + p2Pitch);
    pushLine(tailText, 'fRom', 72, 108, p2Y + p2Pitch * 2);

    const res = extractDigitalBlocks({ items: r.shuffle(items), styles: eqStyles }, vp, { preserveTechnical: true });
    const ov = computePairwiseMaxOverlapArea(res.blocks);
    const ctx = { stage: 'p8-realdoc:display-vs-tail', seed, sc, fnA, fnB, fnC, varName, tailText, blockCount: res.blocks.length };

    check(res.isDigital === true, 'layout.p8-eq-digital', 'display-vs-tail page misclassified as scan', ctx);
    checkBlockInvariants(res.blocks, vp.width, vp.height, ctx);
    check(ov.maxArea <= 0.5, 'layout.p8-eq-zero-overlap', `display-vs-tail overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    await runPart(violations, () => {
      const eqBlk = res.blocks.find((b) => b.text.includes(fnA) && b.text.includes(fnB));
      const whereBlk = res.blocks.find((b) => b.text.includes(`where ${varName}i`) && b.text.includes(fnC));
      check(
        eqBlk && eqBlk.preserve === true && eqBlk.preserveReason === 'math',
        'layout.p8-multifn-display-eq-preserved',
        `centered multi-function display equation "${fnA}(...)=${fnB}(...)" not preserved as math`,
        { ...ctx, eqBlk }
      );
      check(
        whereBlk && whereBlk.preserve === true && whereBlk.preserveReason === 'math',
        'layout.p8-where-display-eq-preserved',
        `centered display companion line "where ${varName}i = ${fnC}(...)" not preserved as math`,
        { ...ctx, whereBlk }
      );
      check(
        !eqBlk.text.includes(`AboveEq${seed}`) && !eqBlk.text.includes(`BelowEq${seed}`),
        'layout.p8-display-eq-isolated',
        'preserved display equation merged with surrounding prose',
        { ...ctx, eqText: eqBlk?.text }
      );
    });

    await runPart(violations, () => {
      const tailBlk = res.blocks.find((b) => b.text.includes(tailText));
      check(
        tailBlk && !tailBlk.preserve,
        'layout.p8-inline-tail-not-preserved',
        `flush-left inline math tail "${tailText}" below non-terminal prose falsely marked preserve=true`,
        { ...ctx, tailBlk }
      );
      check(
        tailBlk.text.includes(`BelowEq${seed}`),
        'layout.p8-inline-tail-attached-to-prose',
        `flush-left inline math tail "${tailText}" detached from its host prose paragraph`,
        { ...ctx, tailText: tailBlk?.text }
      );
    });
  });

  await runPart(violations, () => {
    const r = createRng('layout:p8-realdoc:dropped-obstacle', seed);
    const rawW = 612, rawH = 792;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const sz = 10;
    const dropText = r.pick(['O(1)', '28.4', '42.7', '(1)', '100', '9.8']);
    const gap = +r.float(6.0, 9.5).toFixed(2);
    const aboveY0 = r.float(110, 170);
    const aboveY1 = aboveY0 + 12.2;
    const dropYTop = +(aboveY1 + sz * 1.10 + gap).toFixed(2);

    const obsStyles = { fReg: { fontFamily: 'serif', fontName: 'Times-Roman' } };
    const items = [
      { str: `SlackTopTag${seed} Sequential`, width: 132, fontName: 'fReg', transform: [sz, 0, 0, sz, 180, rawH - (aboveY0 + sz * 0.88)] },
      { str: 'Operations Count', width: 118, fontName: 'fReg', transform: [sz, 0, 0, sz, 180, rawH - (aboveY1 + sz * 0.88)] },
      { str: dropText, width: 42, fontName: 'fReg', transform: [sz, 0, 0, sz, 206, rawH - (dropYTop + sz * 0.88)] },
      { str: 'Additional substantive prose paragraph ensuring the born-digital page crosses threshold cleanly.', width: 420, fontName: 'fReg', transform: [sz, 0, 0, sz, 72, rawH - (340 + sz * 0.88)] },
    ];

    const res = extractDigitalBlocks({ items: r.shuffle(items), styles: obsStyles }, vp);
    const ctx = { stage: 'p8-realdoc:dropped-obstacle', seed, sc, dropText, gap, dropYTopPx: +(dropYTop * sc).toFixed(2) };
    check(res.isDigital === true, 'layout.p8-obs-digital', 'dropped-obstacle page misclassified as scan', ctx);
    checkBlockInvariants(res.blocks, vp.width, vp.height, ctx);

    const topTag = `SlackTopTag${seed}`;
    const topBlk = res.blocks.find((b) => b.text.includes(topTag));
    check(Boolean(topBlk), 'layout.p8-obs-prose-present', 'prose block above dropped cell missing', ctx);
    check(
      !res.blocks.some((b) => b.text.replaceAll(topTag, '').includes(dropText)),
      'layout.p8-obs-noise-dropped',
      `noise cell "${dropText}" unexpectedly survived in blocks`,
      ctx
    );

    const withBg = res.blocks.map((b) => ({ ...b, bg: { confident: true, inkRatio: 0.25 } }));
    const slack = computeSafeSlack(withBg, vp.height);
    const expandedBottom = topBlk.box.y + topBlk.box.h + (slack.get(topBlk.id) || 0);
    check(
      expandedBottom <= dropYTop * sc + 1e-6,
      'layout.p8-slack-respects-dropped-noise-cell',
      `cover box expanded downward to ${expandedBottom.toFixed(2)} over dropped noise cell "${dropText}" at y=${(dropYTop * sc).toFixed(2)}`,
      { ...ctx, box: topBlk.box, slack: slack.get(topBlk.id), expandedBottom: +expandedBottom.toFixed(2) }
    );
  });

  await runPart(violations, async () => {
    const parseFontHints = layoutMod?.parseFontHints;
    check(typeof parseFontHints === 'function', 'layout.p8-parseFontHints-exported', 'parseFontHints not exported', { seed });
    const r = createRng('layout:p8-realdoc:font-hints', seed);
    const mkPrefix = () => Array.from({ length: 6 }, () => String.fromCharCode(65 + r.int(0, 25))).join('') + '+';
    const invoke = (rawName) => {
      const fullName = r.bool(0.75) ? `${mkPrefix()}${rawName}` : rawName;
      return r.bool(0.5)
        ? parseFontHints(`g_d0_f${r.int(1, 30)}`, { fontFamily: 'sans-serif', fontName: fullName })
        : parseFontHints(fullName, { fontFamily: 'sans-serif' });
    };

    const cases = [
      { name: 'NimbusRomNo9L-Regu', family: 'serif', bold: false, italic: false, isMathFont: false },
      { name: 'NimbusRomNo9L-Medi', family: 'serif', bold: true, italic: false, isMathFont: false },
      { name: 'NimbusRomNo9L-ReguItal', family: 'serif', bold: false, italic: true, isMathFont: false },
      { name: 'CMR10', family: 'serif', bold: false, italic: false, isMathFont: false },
      { name: 'CMBX10', family: 'serif', bold: true, italic: false, isMathFont: false },
      { name: 'CMTI10', family: 'serif', bold: false, italic: true, isMathFont: false },
      { name: 'CMBSY10', family: null, bold: null, italic: null, isMathFont: true },
    ];
    const results = cases.map((c) => ({ c, got: invoke(c.name) }));

    await runPart(violations, () => {
      for (const { c, got } of results) {
        if (c.family !== null) {
          check(got.family === c.family, 'layout.p8-font-serif-family', `${c.name} with style.fontFamily='sans-serif' got family=${got.family}, expected ${c.family}`, { seed, c, got });
        }
      }
    });
    await runPart(violations, () => {
      for (const { c, got } of results) {
        if (c.bold !== null) {
          check(got.bold === c.bold, 'layout.p8-font-bold', `${c.name} got bold=${got.bold}, expected ${c.bold}`, { seed, c, got });
        }
      }
    });
    await runPart(violations, () => {
      for (const { c, got } of results) {
        if (c.italic !== null) {
          check(got.italic === c.italic, 'layout.p8-font-italic', `${c.name} got italic=${got.italic}, expected ${c.italic}`, { seed, c, got });
        }
      }
    });
    await runPart(violations, () => {
      for (const { c, got } of results) {
        check(got.isMathFont === c.isMathFont, 'layout.p8-font-math', `${c.name} got isMathFont=${got.isMathFont}, expected ${c.isMathFont}`, { seed, c, got });
      }
    });
    await runPart(violations, () => {
      const sansGot = invoke(r.pick(['Helvetica', 'ArialMT', 'NimbusSanL-Regu']));
      check(sansGot.family === 'sans' && sansGot.isMathFont === false, 'layout.p8-font-sans-preserved', 'genuine sans-serif font misclassified', { seed, sansGot });
      const monoGot = parseFontHints(`${mkPrefix()}CMTT10`, { fontFamily: 'sans-serif' });
      check(monoGot.family === 'mono' && monoGot.isMathFont === false, 'layout.p8-font-mono-preserved', 'CMTT10 misclassified', { seed, monoGot });
    });
  });

  await runPart(violations, async () => {
    const r = createRng('layout:p8-realdoc:tiers-align', seed);
    const rawW = 612, rawH = 792;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const headSz = +r.float(11.85, 12.15).toFixed(2);
    const bodySz = +r.float(9.90, 10.10).toFixed(2);
    const footSz = +r.float(8.85, 9.10).toFixed(2);
    const overhang = +r.float(0.4, 1.8).toFixed(2);
    const tStyles = {
      fBold: { fontFamily: 'serif', fontName: 'Times-Bold' },
      fReg: { fontFamily: 'serif', fontName: 'Times-Roman' },
    };

    const items = [];
    const push = (str, fontName, sz, x, w, yTop) => {
      items.push({ str, width: w, fontName, transform: [sz, 0, 0, sz, x, rawH - (yTop + sz * 0.88)] });
    };

    push(`CenteredTitle${seed} Sequence Models`, 'fBold', 15, 176, 260, 56);
    push('Architecture Study', 'fBold', 15, 231, 150, 75);

    push(`1 Introduction Overview ${seed}`, 'fBold', headSz, 72, 185, 122);

    const p1Y = 152;
    push(`BodyOne${seed} Recurrent neural networks have been firmly established as state of the art`, 'fReg', bodySz, 72, 468, p1Y);
    push('approaches in sequence modeling and transduction problems such as language modeling', 'fReg', bodySz, 72 + overhang, 468 - 2 * overhang, p1Y + 12.2);
    push('and machine translation across standard benchmarks and multilingual evaluation sets.', 'fReg', bodySz, 72 + overhang * 0.5, 468 - overhang, p1Y + 24.4);

    const p2Y = 212;
    push(`BodyTwo${seed} Attention mechanisms allow modeling of dependencies without regard to`, 'fReg', bodySz, 72, 468, p2Y);
    push('their distance in the input or output sequences across every evaluation split today.', 'fReg', bodySz, 72 + overhang, 468 - 2 * overhang, p2Y + 12.2);

    const fnY = 690;
    push(`FootNote${seed} Equal contribution. Listing order is random and work performed while visiting.`, 'fReg', footSz, 72, 445, fnY);
    push('Supplementary ablation tables appear in the appendix with full training schedules.', 'fReg', footSz, 72, 410, fnY + 11.0);

    const res = extractDigitalBlocks({ items: r.shuffle(items), styles: tStyles }, vp);
    const ov = computePairwiseMaxOverlapArea(res.blocks);
    const ctx = { stage: 'p8-realdoc:tiers-align', seed, sc, headSz, bodySz, footSz, overhang };

    check(res.isDigital === true, 'layout.p8-tiers-digital', 'tiers/align page misclassified as scan', ctx);
    checkBlockInvariants(res.blocks, vp.width, vp.height, ctx);
    check(ov.maxArea <= 0.5, 'layout.p8-tiers-zero-overlap', `tiers/align overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    const titleBlk = res.blocks.find((b) => b.text.includes(`CenteredTitle${seed}`));
    const headBlk = res.blocks.find((b) => b.text.includes(`1 Introduction Overview ${seed}`));
    const body1Blk = res.blocks.find((b) => b.text.includes(`BodyOne${seed}`));
    const body2Blk = res.blocks.find((b) => b.text.includes(`BodyTwo${seed}`));
    const footBlk = res.blocks.find((b) => b.text.includes(`FootNote${seed}`));

    check(Boolean(titleBlk && headBlk && body1Blk && body2Blk && footBlk), 'layout.p8-tiers-blocks-present', 'one or more hierarchy blocks missing', { ...ctx, texts: res.blocks.map((b) => b.text.slice(0, 35)) });

    await runPart(violations, () => {
      check(
        headBlk.tier !== body1Blk.tier && body1Blk.tier !== footBlk.tier && headBlk.tier !== footBlk.tier && titleBlk.tier !== headBlk.tier,
        'layout.p8-digital-distinct-tiers',
        `born-digital 15pt/12pt/10pt/9pt tiers collapsed: title=${titleBlk.tier}(${titleBlk.size}), head=${headBlk.tier}(${headBlk.size}), body=${body1Blk.tier}(${body1Blk.size}), foot=${footBlk.tier}(${footBlk.size})`,
        { ...ctx, title: { tier: titleBlk.tier, size: titleBlk.size }, head: { tier: headBlk.tier, size: headBlk.size }, body: { tier: body1Blk.tier, size: body1Blk.size }, foot: { tier: footBlk.tier, size: footBlk.size } }
      );
      check(
        body1Blk.tier === body2Blk.tier,
        'layout.p8-digital-same-size-shared-tier',
        `equal-size born-digital body paragraphs split across tiers ${body1Blk.tier} vs ${body2Blk.tier}`,
        ctx
      );
      check(
        headBlk.size > body1Blk.size + 1.0 * sc && body1Blk.size > footBlk.size + 0.5 * sc,
        'layout.p8-digital-tier-sizes-preserved',
        `born-digital tier sizes crushed/inflated: head=${headBlk.size}, body=${body1Blk.size}, foot=${footBlk.size}`,
        { ...ctx, sizes: [headBlk.size, body1Blk.size, footBlk.size] }
      );
    });

    await runPart(violations, () => {
      check(
        body1Blk.align !== 'center' && body2Blk.align !== 'center',
        'layout.p8-inferAlign-no-overhang-center',
        `full-width lines with ${overhang}pt overhang falsely flagged as align="center" (body1=${body1Blk.align}, body2=${body2Blk.align})`,
        { ...ctx, align1: body1Blk.align, align2: body2Blk.align }
      );
    });

    await runPart(violations, () => {
      check(
        titleBlk.align === 'center',
        'layout.p8-inferAlign-true-center-preserved',
        `genuinely centered 2-line title lost center alignment (got ${titleBlk.align})`,
        { ...ctx, titleAlign: titleBlk.align }
      );
      const ocrHarm = harmonizeTiers([
        { id: 0, kind: 'prose', source: 'ocr', size: 10.8, lineHeight: 1.24, pitch: 13.39, hasPitch: true, lines: [{}, {}, {}] },
        { id: 1, kind: 'prose', source: 'ocr', size: 11.9, lineHeight: 1.24, pitch: 14.76, hasPitch: false, lines: [{}] },
      ]);
      check(ocrHarm[0].tier === ocrHarm[1].tier, 'layout.p8-ocr-tiers-still-harmonize', 'OCR tier harmonization regressed while tightening digital PDF tiers', { seed, ocrHarm });
    });
  });

  await runPart(violations, async () => {
    const r = createRng('layout:p8-realdoc:ocr-tight-prose', seed);
    const canvasW = 900, canvasH = 1274, pW = 595, pH = 842;
    const toCx = (pt) => pt * (canvasW / pW);
    const toCy = (pt) => pt * (canvasH / pH);

    const pitch = +r.float(14.5, 15.8).toFixed(2);
    const minH = Math.max(17.0, pitch + 2.2);
    const maxH = Math.min(19.0, pitch + 3.5);
    const lineH = +r.float(minH, maxH).toFixed(2);
    const rawOv = +(lineH - pitch).toFixed(2);

    const hyp1 = r.pick(HYPHEN_PAIRS);
    const hyp2 = r.pick(HYPHEN_PAIRS.filter((p) => p !== hyp1));
    const joined1 = hyp1[0].slice(0, -1) + hyp1[1];
    const joined2 = hyp2[0].slice(0, -1) + hyp2[1];

    const paraLines = [
      `TightOcrL0${seed} La progression naturelle permet un ${hyp1[0]}`,
      `${hyp1[1]} efficace sans contrainte inutile pour les articulations`,
      `TightOcrL2${seed} Chaque mouvement exige un controle et une ${hyp2[0]}`,
      `${hyp2[1]} reguliere pour developper la souplesse globale du corps`,
      `TightOcrL4${seed} La respiration demeure calme et constante durant toute`,
      `TightOcrL5${seed} la seance complete afin de garantir une posture stable.`,
    ];
    const raw = [];
    let yPt = r.float(86, 128);
    for (let i = 0; i < paraLines.length; i++) {
      const wPt = i === paraLines.length - 1 ? r.float(340, 410) : r.float(445, 472);
      raw.push({
        text: paraLines[i],
        score: r.float(0.91, 0.99),
        x0: toCx(60),
        y0: toCy(yPt),
        x1: toCx(60 + wPt),
        y1: toCy(yPt + lineH),
      });
      yPt += pitch;
    }

    const qY = yPt + 44;
    const mcH = 15.5;
    const mcGap = 6.5;
    raw.push({ text: `Quelle option choisissez vous pour ce bloc ${seed} ?`, score: 0.96, x0: toCx(60), y0: toCy(qY), x1: toCx(535), y1: toCy(qY + mcH) });
    const cY = qY + mcH + mcGap;
    raw.push({ text: 'a) Dos bien droit', score: 0.95, x0: toCx(60), y0: toCy(cY), x1: toCx(195), y1: toCy(cY + mcH) });
    raw.push({ text: 'b) Genoux flechis', score: 0.95, x0: toCx(232), y0: toCy(cY), x1: toCx(368), y1: toCy(cY + mcH) });
    raw.push({ text: 'c) Bras tendus haut', score: 0.95, x0: toCx(404), y0: toCy(cY), x1: toCx(535), y1: toCy(cY + mcH) });

    const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pW, pH);
    const ov = computePairwiseMaxOverlapArea(blocks);
    const ctx = { stage: 'p8-realdoc:ocr-tight-prose', seed, lineH, pitch, rawOv, blockCount: blocks.length };

    checkBlockInvariants(blocks, pW, pH, ctx);
    check(ov.maxArea <= 0.5, 'layout.p8-ocr-tight-zero-overlap', `tight OCR prose overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    await runPart(violations, () => {
      const paraTags = [`TightOcrL0${seed}`, `TightOcrL2${seed}`, `TightOcrL4${seed}`, `TightOcrL5${seed}`];
      const owners = new Set(paraTags.map((tag) => blocks.findIndex((b) => b.text.includes(tag))));
      check(
        owners.size === 1 && ![...owners].includes(-1),
        'layout.p8-ocr-tight-single-block',
        `tightly-leaded OCR prose (h=${lineH}, pitch=${pitch}, ov=${rawOv}pt) shattered across ${owners.size} blocks`,
        { ...ctx, owners: [...owners], texts: blocks.map((b) => b.text.slice(0, 50)) }
      );
      const pBlk = blocks[[...owners][0]];
      check(
        pBlk.text.includes(joined1) && pBlk.text.includes(joined2),
        'layout.p8-ocr-tight-dehyphenated',
        `mid-word hyphen shatter in tightly-leaded OCR prose: expected "${joined1}" & "${joined2}"`,
        { ...ctx, text: pBlk.text }
      );
    });

    await runPart(violations, () => {
      const bA = blocks.find((b) => b.text.includes('Dos bien droit'));
      const bB = blocks.find((b) => b.text.includes('Genoux flechis'));
      const bC = blocks.find((b) => b.text.includes('Bras tendus haut'));
      check(
        bA && bB && bC && bA.id !== bB.id && bB.id !== bC.id && bA.id !== bC.id && !bA.text.includes('Quelle option'),
        'layout.p8-ocr-tight-multichoice-guard',
        'tight-OCR fix broke wide-prompt multi-choice a)/b)/c) separation',
        { ...ctx, aText: bA?.text, ids: [bA?.id, bB?.id, bC?.id] }
      );
    });
  });

  await runPart(violations, () => {
    const r = createRng('layout:p8-realdoc:ocr-scanner-url', seed);
    const canvasW = 900, canvasH = 1274, pW = 595, pH = 842;
    const toCx = (pt) => pt * (canvasW / pW);
    const toCy = (pt) => pt * (canvasH / pH);

    const footerH = +r.float(12.0, 17.0).toFixed(2);
    const isBottom = r.bool(0.75);
    const cyPt = isBottom
      ? +r.float(pH * 0.967, Math.min(pH * 0.989, pH - footerH / 2 - 1)).toFixed(2)
      : +r.float(Math.max(pH * 0.012, footerH / 2 + 1), pH * 0.033).toFixed(2);
    const footerText = r.pick([
      'www.scanpapyrus.com - Scan document to PDF',
      'https://scan-utility.example/app - Scanned PDF copy',
      'Scanned with www.pdfscanner.test free edition',
    ]);

    const raw = [
      { text: `BodyKeep${seed} La methode progressive developpe force et mobilite.`, score: 0.96, x0: toCx(62), y0: toCy(140), x1: toCx(510), y1: toCy(155) },
      { text: 'Respirez calmement pendant toute la duree de chaque serie.', score: 0.95, x0: toCx(62), y0: toCy(159), x1: toCx(490), y1: toCy(174) },
      { text: `MidUrlKeep${seed} Consultez www.reference-guide.example pour les annexes.`, score: 0.95, x0: toCx(62), y0: toCy(412), x1: toCx(515), y1: toCy(426) },
      { text: footerText, score: 0.94, x0: toCx(155), y0: toCy(cyPt - footerH / 2), x1: toCx(445), y1: toCy(cyPt + footerH / 2) },
    ];

    const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pW, pH);
    const ctx = { stage: 'p8-realdoc:ocr-scanner-url', seed, footerH, isBottom, cyRatio: +(cyPt / pH).toFixed(4), footerText };

    checkBlockInvariants(blocks, pW, pH, ctx);
    check(blocks.some((b) => b.text.includes(`BodyKeep${seed}`)), 'layout.p8-ocr-url-body-kept', 'body text dropped alongside OCR scanner footer', ctx);
    check(blocks.some((b) => b.text.includes(`MidUrlKeep${seed}`)), 'layout.p8-ocr-url-midpage-kept', 'legitimate mid-page URL prose falsely dropped', ctx);
    check(
      !blocks.some((b) => /(?:scanpapyrus|scan-utility|pdfscanner)/i.test(b.text)),
      'layout.p8-ocr-edge-scanner-url-dropped',
      `OCR extreme-edge scanner-URL footer (h=${footerH}pt, cy=${(cyPt / pH).toFixed(3)}H) leaked into blocks`,
      { ...ctx, texts: blocks.map((b) => b.text) }
    );
  });

  await runPart(violations, async () => {
    const r = createRng('layout:p8-realdoc:ocr-dark-callout', seed);
    const canvasW = 900, canvasH = 1274, pW = 595, pH = 842;
    const toCx = (pt) => pt * (canvasW / pW);
    const toCy = (pt) => pt * (canvasH / pH);

    const badgeText = r.pick(['POSITION BASSE', 'POSITION HAUTE', 'VARIANTE 2', 'CONSEIL CLE']);
    const badgeW = +(pW * r.float(0.18, 0.30)).toFixed(1);
    const badgeH = +r.float(14.0, 17.5).toFixed(1);
    const badgeY = r.float(72, 104);

    const numCalloutLines = r.int(3, 4);
    const calloutW = +(pW * r.float(0.55, 0.76)).toFixed(1);
    const calloutX = +r.float(52, Math.min(96, pW - calloutW - 36)).toFixed(1);
    const calloutH = +r.float(13.0, 15.8).toFixed(1);
    const calloutPitch = +(calloutH * r.float(1.18, 1.32)).toFixed(2);
    const calloutY0 = r.float(540, 610);
    const calloutY1 = calloutY0 + (numCalloutLines - 1) * calloutPitch + calloutH;

    const raw = [
      { text: badgeText, score: 0.97, x0: toCx(62), y0: toCy(badgeY), x1: toCx(62 + badgeW), y1: toCy(badgeY + badgeH) },
      { text: `LightMid${seed} Gardez les epaules relachees pendant toute la phase de descente`, score: 0.96, x0: toCx(62), y0: toCy(240), x1: toCx(510), y1: toCy(255) },
      { text: 'puis poussez de maniere reguliere sans bloquer les coudes en haut.', score: 0.96, x0: toCx(62), y0: toCy(259), x1: toCx(470), y1: toCy(274) },
    ];

    const calloutTags = [];
    for (let i = 0; i < numCalloutLines; i++) {
      const tag = `DarkCallL${i}s${seed}`;
      calloutTags.push(tag);
      const y = calloutY0 + i * calloutPitch;
      const wFactor = i === numCalloutLines - 1 ? r.float(0.68, 0.84) : r.float(0.92, 1.0);
      const sent = makeSentence(r, 7, tag).replace(/[.,;!?]$/, '');
      const text = i === numCalloutLines - 1 ? `${sent}.` : sent;
      raw.push({
        text,
        score: r.float(0.92, 0.98),
        x0: toCx(calloutX),
        y0: toCy(y),
        x1: toCx(calloutX + calloutW * wFactor),
        y1: toCy(y + calloutH),
      });
    }

    const badgeBandCy0 = toCy(badgeY - 4);
    const badgeBandCy1 = toCy(badgeY + badgeH + 4);
    const calloutBandCy0 = toCy(calloutY0 - 4);
    const calloutBandCy1 = toCy(calloutY1 + 4);
    const isDarkFn = (b) => {
      const cy = b.y + b.h / 2;
      return (cy >= badgeBandCy0 && cy <= badgeBandCy1) || (cy >= calloutBandCy0 && cy <= calloutBandCy1);
    };

    const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pW, pH, isDarkFn);
    const ov = computePairwiseMaxOverlapArea(blocks);
    const ctx = {
      stage: 'p8-realdoc:ocr-dark-callout', seed, numCalloutLines, calloutW,
      badgeW, badgeText, blockCount: blocks.length,
    };

    checkBlockInvariants(blocks, pW, pH, ctx);
    check(ov.maxArea <= 0.5, 'layout.p8-dark-callout-zero-overlap', `dark callout overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    let calloutId = null;
    await runPart(violations, () => {
      const calloutOwners = new Set(calloutTags.map((tag) => blocks.findIndex((b) => b.text.includes(tag))));
      check(
        calloutOwners.size === 1 && ![...calloutOwners].includes(-1),
        'layout.p8-wide-dark-callout-clustered',
        `wide (${calloutW}pt) ${numCalloutLines}-line stacked dark OCR callout shattered into ${calloutOwners.size} blocks`,
        { ...ctx, owners: [...calloutOwners], kinds: blocks.map((b) => `${b.kind}:${b.text.slice(0, 22)}`) }
      );
      const calloutBlk = blocks[[...calloutOwners][0]];
      calloutId = calloutBlk.id;
      check(
        calloutBlk.kind === 'prose' && calloutBlk.lines.length === numCalloutLines,
        'layout.p8-wide-dark-callout-prose',
        `wide stacked dark OCR callout expected kind="prose" (${numCalloutLines} lines), got kind="${calloutBlk.kind}" (${calloutBlk.lines.length} lines)`,
        { ...ctx, kind: calloutBlk.kind, lines: calloutBlk.lines.length }
      );
    });

    await runPart(violations, () => {
      const badgeBlk = blocks.find((b) => b.text.includes(badgeText));
      check(
        badgeBlk && (calloutId === null || badgeBlk.id !== calloutId) && badgeBlk.kind === 'label',
        'layout.p8-narrow-dark-badge-stays-label',
        `narrow dark badge "${badgeText}" did not stay kind="label" (got ${badgeBlk?.kind})`,
        { ...ctx, badgeBlk }
      );
    });
  });

  await runPart(violations, async () => {
    const r = createRng('layout:p8-realdoc:ocr-narrow-oneletter', seed);
    const pW = 595, pH = 842;
    const sc = r.pick([1.5, 2.0]);
    const canvasW = Math.round(pW * sc);
    const canvasH = Math.round(pH * sc);
    const toCx = (pt) => pt * (canvasW / pW);
    const toCy = (pt) => pt * (canvasH / pH);

    const [leftWord, oneLetter, rightWord, line2Word] = r.pick([
      ['Tenez-vous', 'à', 'la', 'barre.'],
      ['Restez-bien', 'à', 'le', 'bord.'],
      ['Hold-tight', 'a', 'bar', 'now.'],
      ['Allez-vite', 'y', 'un', 'pas.'],
      ['Keep-calm', 'a', 'set', 'done.'],
      ['Appuyez-en', 'à', 'ma', 'main.'],
      ['Descendez', 'à', 'ce', 'point.'],
      ['Move-back', 'a', 'bit', 'more.'],
    ]);
    const ornament = r.pick(['C', 'A', 'B', 'D', 'E', 'M', 'S', 'P']);
    const pageNum = String(r.int(12, 580));

    const refH = +r.float(13.0, 16.5).toFixed(2);
    const hOne = +(refH * r.float(0.92, 1.0)).toFixed(2);
    const hRight = +(refH * r.float(0.92, 1.0)).toFixed(2);
    const gap1Factor = +r.float(1.15, 1.48).toFixed(3);
    const gap2Factor = +r.float(0.75, 1.42).toFixed(3);
    const gap1 = +(refH * gap1Factor).toFixed(2);
    const gap2 = +(Math.max(hOne, hRight) * gap2Factor).toFixed(2);

    const colX = +r.float(60, 110).toFixed(1);
    const w1 = +r.float(86, 108).toFixed(1);
    const wOne = +(refH * r.float(0.85, 1.08)).toFixed(1);
    const wRight = +r.float(16, 26).toFixed(1);
    const xOne = +(colX + w1 + gap1).toFixed(2);
    const xRight = +(xOne + wOne + gap2).toFixed(2);
    const colW = +(xRight + wRight - colX).toFixed(2);

    const line1Y = +r.float(128, 165).toFixed(1);
    const linePitch = +(refH * r.float(1.16, 1.28)).toFixed(2);
    const line1Mid = line1Y + refH / 2;
    const jOne = r.float(-0.9, 0.9);
    const jRight = r.float(-0.9, 0.9);

    const ornH = +r.float(28, 38).toFixed(1);
    const ornW = +(ornH * r.float(0.70, 0.90)).toFixed(1);
    const ornY = +r.float(56, 86).toFixed(1);
    const pgY = +r.float(772, 808).toFixed(1);

    const raw = [
      { text: ornament, score: r.float(0.95, 0.99), x0: toCx(colX), y0: toCy(ornY), x1: toCx(colX + ornW), y1: toCy(ornY + ornH) },
      { text: leftWord, score: r.float(0.96, 0.999), x0: toCx(colX), y0: toCy(line1Y), x1: toCx(colX + w1), y1: toCy(line1Y + refH) },
      { text: oneLetter, score: r.float(0.95, 0.999), x0: toCx(xOne), y0: toCy(line1Mid + jOne - hOne / 2), x1: toCx(xOne + wOne), y1: toCy(line1Mid + jOne + hOne / 2) },
      { text: rightWord, score: r.float(0.95, 0.999), x0: toCx(xRight), y0: toCy(line1Mid + jRight - hRight / 2), x1: toCx(xRight + wRight), y1: toCy(line1Mid + jRight + hRight / 2) },
      { text: line2Word, score: r.float(0.96, 0.999), x0: toCx(colX), y0: toCy(line1Y + linePitch), x1: toCx(colX + r.float(36, 54)), y1: toCy(line1Y + linePitch + refH) },
      { text: `Gardez bien les coudes`, score: r.float(0.95, 0.99), x0: toCx(colX), y0: toCy(line1Y + linePitch * 2), x1: toCx(colX + colW), y1: toCy(line1Y + linePitch * 2 + refH) },
      { text: `alignes sous vos epaules.`, score: r.float(0.95, 0.99), x0: toCx(colX), y0: toCy(line1Y + linePitch * 3), x1: toCx(colX + colW), y1: toCy(line1Y + linePitch * 3 + refH) },
      { text: pageNum, score: r.float(0.95, 0.99), x0: toCx(colX), y0: toCy(pgY), x1: toCx(colX + 26), y1: toCy(pgY + 14) },
      { text: 'x', score: r.float(0.35, 0.55), x0: toCx(520), y0: toCy(300), x1: toCx(534), y1: toCy(314) },
    ];

    const shuffled = r.shuffle(raw);
    const blocks = groupOcrItems(shuffled, canvasW, canvasH, pW, pH);
    const blocks2 = groupOcrItems(structuredClone(shuffled), canvasW, canvasH, pW, pH);
    const ov = computePairwiseMaxOverlapArea(blocks);
    const expectedLine = `${leftWord} ${oneLetter} ${rightWord}`;
    const ctx = {
      stage: 'p8-realdoc:ocr-narrow-oneletter', seed, sc, refH, gap1Factor, gap2Factor,
      colW, expectedLine, ornament, pageNum, blockCount: blocks.length,
    };

    check(deepEqual(blocks, blocks2), 'layout.p8-oneletter-deterministic', 'groupOcrItems narrow-justified 1-letter output not deterministic', ctx);
    checkBlockInvariants(blocks, pW, pH, ctx);
    check(ov.maxArea <= 0.5, 'layout.p8-oneletter-zero-overlap', `narrow-justified 1-letter OCR overlap ${ov.maxArea} pt²`, { ...ctx, ov });

    await runPart(violations, () => {
      const hostBlk = blocks.find((b) => b.text.includes(leftWord));
      check(Boolean(hostBlk), 'layout.p8-oneletter-host-present', `host block containing "${leftWord}" missing`, ctx);
      check(
        hostBlk.text.includes(expectedLine) && hostBlk.lines.length >= 2 && hostBlk.lines[0].w >= colW - 6,
        'layout.p8-oneletter-merged-on-line',
        `expected justified 1-letter line "${expectedLine}" spanning ~${colW}pt, got text="${hostBlk.text}" lines=${hostBlk.lines.length} w0=${hostBlk.lines[0]?.w}`,
        { ...ctx, text: hostBlk.text, lines: hostBlk.lines }
      );
      check(
        hostBlk.text.includes(line2Word),
        'layout.p8-oneletter-line2-attached',
        `closing word "${line2Word}" detached from justified line "${expectedLine}" (got "${hostBlk.text}")`,
        { ...ctx, text: hostBlk.text }
      );
      check(
        !blocks.some((b) => b.text.trim() === rightWord || b.text.trim() === oneLetter || b.text.trim().length <= 2),
        'layout.p8-oneletter-no-orphan-block',
        `trailing short word "${rightWord}" or 1-letter "${oneLetter}" split into orphan block`,
        { ...ctx, texts: blocks.map((b) => b.text) }
      );
    });

    await runPart(violations, () => {
      check(
        !blocks.some((b) => b.text.trim() === ornament),
        'layout.p8-oneletter-ornament-dropped',
        `standalone single-letter ornament "${ornament}" (${ornH}pt) leaked into blocks`,
        { ...ctx, texts: blocks.map((b) => b.text) }
      );
      check(
        !blocks.some((b) => b.text.includes(pageNum)),
        'layout.p8-oneletter-pagenum-dropped',
        `standalone numeric page number "${pageNum}" leaked into blocks`,
        { ...ctx, texts: blocks.map((b) => b.text) }
      );
    });

    await runPart(violations, () => {
      const tblH = +r.float(13.5, 16.0).toFixed(2);
      const tblGap = +(tblH * r.float(1.55, 2.20)).toFixed(2);
      const colW3 = 128;
      const tblX0 = 56;
      const tblRows = [
        [`ColAlpha`, `ColBeta`, `ColGamma`],
        [`ValA1s${seed}`, `ValB1s${seed}`, `ValC1s${seed}`],
        [`ValA2s${seed}`, `ValB2s${seed}`, `ValC2s${seed}`],
      ];
      const guardRaw = [];
      for (let ri = 0; ri < tblRows.length; ri++) {
        const y0 = 140 + ri * (tblH * 2.1);
        for (let ci = 0; ci < 3; ci++) {
          const x0 = tblX0 + ci * (colW3 + tblGap);
          guardRaw.push({
            text: tblRows[ri][ci],
            score: 0.97,
            x0: toCx(x0),
            y0: toCy(y0),
            x1: toCx(x0 + colW3),
            y1: toCy(y0 + tblH),
          });
        }
      }
      const mcGap = +(tblH * r.float(1.85, 2.10)).toFixed(2);
      const mcW = 132;
      const mcY = 380;
      guardRaw.push({ text: `Quelle reponse convient pour ${seed} ?`, score: 0.97, x0: toCx(56), y0: toCy(mcY - tblH * 1.5), x1: toCx(520), y1: toCy(mcY - tblH * 0.5) });
      guardRaw.push({ text: 'a) Option gauche', score: 0.97, x0: toCx(56), y0: toCy(mcY), x1: toCx(56 + mcW), y1: toCy(mcY + tblH) });
      guardRaw.push({ text: 'b) Option centre', score: 0.97, x0: toCx(56 + mcW + mcGap), y0: toCy(mcY), x1: toCx(56 + mcW * 2 + mcGap), y1: toCy(mcY + tblH) });
      guardRaw.push({ text: 'c) Option droite', score: 0.97, x0: toCx(56 + (mcW + mcGap) * 2), y0: toCy(mcY), x1: toCx(56 + mcW * 3 + mcGap * 2), y1: toCy(mcY + tblH) });

      const gBlocks = groupOcrItems(r.shuffle(guardRaw), canvasW, canvasH, pW, pH);
      const flatCells = tblRows.flat();
      const merged = gBlocks.filter((b) => flatCells.filter((c) => b.text.includes(c)).length > 1);
      check(merged.length === 0, 'layout.p8-oneletter-table-guard', `3-col OCR table cells merged under justified-stretch fix: "${merged[0]?.text}"`, { ...ctx, tblGap, tblH });
      const cellIdxs = flatCells.map((c) => gBlocks.findIndex((b) => b.text === c));
      check(cellIdxs.every((i) => i >= 0), 'layout.p8-oneletter-table-cells-present', `missing OCR table cell(s): ${JSON.stringify(cellIdxs)}`, { ...ctx, cellIdxs });
      for (let i = 1; i < cellIdxs.length; i++) {
        check(cellIdxs[i] > cellIdxs[i - 1], 'layout.p8-oneletter-table-row-major', `3-col OCR table lost row-major order: ${JSON.stringify(cellIdxs)}`, { ...ctx, cellIdxs });
      }
      const bA = gBlocks.find((b) => b.text.includes('Option gauche'));
      const bB = gBlocks.find((b) => b.text.includes('Option centre'));
      const bC = gBlocks.find((b) => b.text.includes('Option droite'));
      check(
        bA && bB && bC && new Set([bA.id, bB.id, bC.id]).size === 3 && !bA.text.includes('Quelle reponse'),
        'layout.p8-oneletter-multichoice-guard',
        'multi-choice a)/b)/c) row merged under justified-stretch fix',
        { ...ctx, ids: [bA?.id, bB?.id, bC?.id], aText: bA?.text }
      );
    });
  });

  await runPart(violations, async () => {
    const r = createRng('layout:p10-zerogap-ocr', seed);
    const pW = 595, pH = 842;
    const sc = r.pick([1.5, 2.0]);
    const canvasW = Math.round(pW * sc);
    const canvasH = Math.round(pH * sc);
    const toCx = (pt) => pt * (canvasW / pW);
    const toCy = (pt) => pt * (canvasH / pH);
    const mk = (text, x0, y0, x1, h) => ({
      text,
      score: r.float(0.94, 0.995),
      x0: toCx(x0),
      y0: toCy(y0),
      x1: toCx(x1),
      y1: toCy(y0 + h),
    });

    await runPart(violations, () => {
      const colX = +r.float(64, 110).toFixed(1);
      const colW = +r.float(164, 182).toFixed(1);
      const refH = +r.float(15.5, 17.4).toFixed(2);
      const lineGap = +(refH * r.float(0.14, 0.24)).toFixed(2);
      const pitch = +(refH + lineGap).toFixed(2);
      const shortStarts = ['Un', 'Le', 'La', 'En', 'Du', 'Au', 'Les', 'Des', 'Sur', 'Par'];
      const raw = [];
      const paraMeta = [];
      let curY = +r.float(96, 130).toFixed(1);

      for (let p = 0; p < 3; p++) {
        const nLines = r.int(2, 3);
        const startTag = `zp${p}a${seed}`;
        const endTag = `zp${p}b${seed}`;
        const term = r.pick(['.', '!', '?']);
        paraMeta.push({ p, startTag, endTag });
        for (let li = 0; li < nLines; li++) {
          const isFirst = li === 0;
          const isLast = li === nLines - 1;
          let text;
          let lineW;
          if (isLast) {
            const rightGap = +Math.max(refH * r.float(1.75, 2.35), colW * r.float(0.19, 0.24)).toFixed(1);
            lineW = +(colW - rightGap).toFixed(1);
            text = `fin ${endTag} ${r.pick(LATIN_WORDS)}${term}`;
          } else {
            const sw = isFirst ? r.pick(shortStarts) : r.pick(['sur', 'dans', 'pour', 'avec']);
            const body = `${sw} ${isFirst ? startTag : r.pick(LATIN_WORDS)} ${r.pick(LATIN_WORDS)} ${r.pick(LATIN_WORDS)} ${r.pick(LATIN_WORDS)}`;
            text = body.length >= 36 ? body : `${body} ${r.pick(LATIN_WORDS)}`.padEnd(37, 'x');
            lineW = +(colW * r.float(0.99, 1.0)).toFixed(1);
          }
          raw.push(mk(text, colX, curY, colX + lineW, refH));
          curY += pitch;
        }
      }

      const shuffled = r.shuffle(raw);
      const blocks = groupOcrItems(shuffled, canvasW, canvasH, pW, pH);
      const blocks2 = groupOcrItems(structuredClone(shuffled), canvasW, canvasH, pW, pH);
      const ov = computePairwiseMaxOverlapArea(blocks);
      const ctx = { stage: 'p10-narrow-zerogap', seed, colW, refH, ratio: +(colW / refH).toFixed(2), blockCount: blocks.length };

      check(deepEqual(blocks, blocks2), 'layout.p10-narrow-zerogap-deterministic', 'narrow zero-gap OCR output not deterministic', ctx);
      checkBlockInvariants(blocks, pW, pH, ctx);
      check(ov.maxArea <= 0.5, 'layout.p10-narrow-zerogap-zero-overlap', `narrow zero-gap OCR overlap ${ov.maxArea} pt²`, { ...ctx, ov });

      const indices = paraMeta.map(({ startTag, endTag }) => {
        const iStart = blocks.findIndex((b) => b.text.includes(startTag));
        const iEnd = blocks.findIndex((b) => b.text.includes(endTag));
        check(iStart >= 0 && iStart === iEnd, 'layout.p10-narrow-zerogap-para-cohesive', `paragraph tags ${startTag}/${endTag} split or missing (start=${iStart}, end=${iEnd})`, { ...ctx, startTag, endTag, texts: blocks.map((b) => b.text.slice(0, 32)) });
        return iStart;
      });
      check(
        new Set(indices).size === 3 && indices[0] < indices[1] && indices[1] < indices[2],
        'layout.p10-narrow-zerogap-split',
        `expected 3 distinct narrow-column zero-gap paragraphs in order, got indices ${JSON.stringify(indices)}`,
        { ...ctx, indices, texts: blocks.map((b) => b.text.slice(0, 36)) }
      );
    });

    await runPart(violations, () => {
      const colX = +r.float(68, 112).toFixed(1);
      const colW = +r.float(185, 240).toFixed(1);
      const refH = +r.float(13.5, 16.5).toFixed(2);
      const lineGap = +(refH * r.float(0.14, 0.24)).toFixed(2);
      const pitch = +(refH + lineGap).toFixed(2);
      const lowerStarts = ['en', 'de', 'le', 'la', 'un', 'du', 'sur', 'par', 'les', 'des'];
      const raw = [];
      const itemMeta = [];
      let curY = +r.float(100, 140).toFixed(1);

      for (let i = 0; i < 3; i++) {
        const aTag = `sb${i}a${seed}`;
        const bTag = `sb${i}b${seed}`;
        itemMeta.push({ i, aTag, bTag });
        const line0Base = `${r.pick(lowerStarts)} ${aTag} ${r.pick(LATIN_WORDS)} ${r.pick(LATIN_WORDS)} ${r.pick(LATIN_WORDS)}`;
        const line0 = line0Base.length >= 38 ? line0Base : `${line0Base} ${r.pick(LATIN_WORDS)}`.padEnd(39, 'e');
        const rightGap = +Math.max(refH * r.float(2.2, 3.3), colW * r.float(0.24, 0.36)).toFixed(1);
        const line1 = `${bTag} ${r.pick(LATIN_WORDS)}${i < 2 ? ' ;' : '.'}`;
        raw.push(mk(line0, colX, curY, colX + colW * r.float(0.97, 1.0), refH));
        curY += pitch;
        raw.push(mk(line1, colX, curY, colX + Math.max(colW * 0.45, colW - rightGap), refH));
        curY += pitch;
      }

      const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pW, pH);
      const ov = computePairwiseMaxOverlapArea(blocks);
      const ctx = { stage: 'p10-semicolon-bullets', seed, colW, refH, blockCount: blocks.length };

      checkBlockInvariants(blocks, pW, pH, ctx);
      check(ov.maxArea <= 0.5, 'layout.p10-semicolon-zero-overlap', `semicolon bullet overlap ${ov.maxArea} pt²`, { ...ctx, ov });

      const indices = itemMeta.map(({ aTag, bTag }) => {
        const ia = blocks.findIndex((b) => b.text.includes(aTag));
        const ib = blocks.findIndex((b) => b.text.includes(bTag));
        check(ia >= 0 && ia === ib, 'layout.p10-semicolon-item-cohesive', `semicolon bullet ${aTag}/${bTag} shattered or missing (ia=${ia}, ib=${ib})`, { ...ctx, aTag, bTag });
        return ia;
      });
      check(
        new Set(indices).size === 3 && indices[0] < indices[1] && indices[1] < indices[2],
        'layout.p10-semicolon-bullets-split',
        `expected 3 distinct semicolon bullet items in order, got indices ${JSON.stringify(indices)}`,
        { ...ctx, indices, texts: blocks.map((b) => b.text.slice(0, 36)) }
      );
    });

    await runPart(violations, () => {
      const colX = +r.float(68, 108).toFixed(1);
      const colW = +r.float(165, 210).toFixed(1);
      const refH = +r.float(14.0, 17.0).toFixed(2);
      const lineGap = +(refH * r.float(0.14, 0.24)).toFixed(2);
      const pitch = +(refH + lineGap).toFixed(2);
      const longWord = r.pick([
        'Progressivement', 'Systématiquement', 'Fondamentalement',
        'Particulièrement', 'Extraordinairement', 'Professionnellement',
      ]);
      const rightGap = +Math.min(refH * 2.15, Math.max(refH * r.float(1.40, 1.85), colW * r.float(0.13, 0.17))).toFixed(1);
      const y0 = +r.float(100, 150).toFixed(1);
      const raw = [
        mk(`Wrp0s${seed} maintenez toujours la posture`, colX, y0, colX + colW, refH),
        mk(`wrp1s${seed} avec technique fiable.`, colX, y0 + pitch, colX + colW - rightGap, refH),
        mk(`${longWord} wrp2s${seed} avance`, colX, y0 + pitch * 2, colX + colW, refH),
        mk(`wrp3s${seed} dans chaque serie.`, colX, y0 + pitch * 3, colX + colW * 0.72, refH),
      ];
      const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pW, pH);
      const ctx = { stage: 'p10-wrapped-anti-split', seed, colW, refH, rightGap, longWord, blockCount: blocks.length };
      checkBlockInvariants(blocks, pW, pH, ctx);
      check(
        blocks.length === 1 && blocks[0].lines.length === 4,
        'layout.p10-wrapped-stays-unified',
        `wrapped mid-paragraph line with un-fittable "${longWord}" falsely split into ${blocks.length} blocks`,
        { ...ctx, texts: blocks.map((b) => b.text.slice(0, 42)) }
      );
    });

    await runPart(violations, () => {
      const colX = +r.float(68, 108).toFixed(1);
      const colW = +r.float(180, 230).toFixed(1);
      const refH = +r.float(14.0, 16.5).toFixed(2);
      const lineGap = +(refH * r.float(0.14, 0.24)).toFixed(2);
      const pitch = +(refH + lineGap).toFixed(2);
      const [abbr, nextStart] = r.pick([
        ['p.', '42 pour consulter le tableau complet'],
        ['cf.', 'le guide complet en fin de chapitre'],
        ['Dr.', 'de la clinique sportive regionale'],
        ['M.', 'et son assistant technique principal'],
        ['pp.', '18 a 24 du manuel de reference'],
        ['Fig.', '3 montre clairement la trajectoire'],
      ]);
      const rightGap = +Math.min(refH * 2.15, Math.max(refH * r.float(1.50, 2.00), colW * r.float(0.14, 0.18))).toFixed(1);
      const y0 = +r.float(100, 150).toFixed(1);
      const raw = [
        mk(`Abr0s${seed} consultez les indications exactes`, colX, y0, colX + colW, refH),
        mk(`abr1s${seed} dans le manuel ${abbr}`, colX, y0 + pitch, colX + colW - rightGap, refH),
        mk(`${nextStart} abr2s${seed}`, colX, y0 + pitch * 2, colX + colW, refH),
        mk(`abr3s${seed} sans couper le paragraphe.`, colX, y0 + pitch * 3, colX + colW * 0.78, refH),
      ];
      const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pW, pH);
      const ctx = { stage: 'p10-abbrev-anti-split', seed, colW, refH, rightGap, abbr, blockCount: blocks.length };
      checkBlockInvariants(blocks, pW, pH, ctx);
      check(
        blocks.length === 1 && blocks[0].lines.length === 4,
        'layout.p10-abbrev-stays-unified',
        `abbreviation "${abbr}" followed by lowercase/digit falsely split into ${blocks.length} blocks`,
        { ...ctx, texts: blocks.map((b) => b.text.slice(0, 42)) }
      );
    });
  });

  await runPart(violations, async () => {
    const r = createRng('layout:core-migration', seed);

    await runPart(violations, () => {
      const w = 612, h = 792;
      const sc = r.pick([1, 1.25, 1.5]);
      const vp = { width: w * sc, height: h * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, h * sc] };
      const baseSz = +r.float(10.0, 12.5).toFixed(1);
      const y1 = 700;
      const y2 = y1 - +(baseSz * 1.45).toFixed(1);
      const ySub = 520;
      const tcOutlier = {
        styles: { f1: { fontFamily: 'sans-serif' } },
        items: [
          { str: 'SIDEBAR', width: 60, transform: [0, 14, -14, 0, 20, 400] },
          { str: 'First paragraph demon-', width: 185, transform: [baseSz, 0, 0, baseSz, 72, y1] },
          { str: 'strates proper width.', width: 170, transform: [baseSz, 0, 0, baseSz, 72, y2] },
          { str: 'A', width: 10, transform: [baseSz, 0, 0, baseSz * 2, 246, y2] },
          { str: 'Second column text line one.', width: 190, transform: [baseSz, 0, 0, baseSz, 340, y1] },
          { str: 'Second column text line two.', width: 190, transform: [baseSz, 0, 0, baseSz, 340, y2] },
          { str: 'Ceci est un sous-titre en gras italique sans empattement.', width: 380, fontName: 'Helvetica-BoldOblique', transform: [12, 0, 0, 12, 72, ySub] },
        ],
      };
      const res = extractDigitalBlocks(tcOutlier, vp);
      const ctx = { stage: 'outlier-and-oblique', seed, sc, baseSz, blockCount: res.blocks.length };
      check(res.isDigital === true && res.blocks.length === 3, 'layout.outlier-blocks-count', `expected 3 blocks, got ${res.blocks.length}`, ctx);
      check(!res.blocks.some((b) => b.text.includes('SIDEBAR')), 'layout.outlier-rotated-dropped', 'rotated SIDEBAR leaked', ctx);
      const col1 = res.blocks.find((b) => b.text.includes('demonstrates proper width'));
      const col2 = res.blocks.find((b) => b.text.includes('Second column'));
      const sub = res.blocks.find((b) => b.text.includes('gras italique'));
      check(Boolean(col1) && col1.box.w >= 168 * sc, 'layout.outlier-width-honored', `col1 missing or width too narrow: ${col1?.box?.w}`, { ...ctx, col1 });
      check(
        Boolean(col1) && col1.size <= baseSz * sc * 1.18,
        'layout.outlier-glyph-no-inflate',
        `2x tall outlier glyph inflated block size to ${col1?.size} (base=${baseSz * sc})`,
        { ...ctx, size: col1?.size, expectedMax: +(baseSz * sc * 1.18).toFixed(2) }
      );
      check(Boolean(col2) && col2.box.x >= 330 * sc, 'layout.outlier-col2-separated', `col2 box.x=${col2?.box?.x}`, { ...ctx, col2 });
      check(
        Boolean(sub) && sub.family === 'sans' && sub.bold === true && sub.italic === true,
        'layout.digital-bold-oblique-hints',
        `Helvetica-BoldOblique hints mismatch: ${JSON.stringify(sub && { family: sub.family, bold: sub.bold, italic: sub.italic })}`,
        { ...ctx, sub }
      );
    });

    await runPart(violations, () => {
      const canvasW = 900, canvasH = 1274, pageW = 595, pageH = 842;
      const lh = r.int(20, 24);
      const ind = Math.round(lh * r.float(1.50, 2.15));
      const step = lh + r.int(5, 7);
      const y0 = 100;
      const raw = [
        { text: 'Premier paragraphe avec un retrait initial clair', score: 0.98, x0: 100 + ind, y0, x1: 760, y1: y0 + lh },
        { text: 'qui continue sur toute la largeur de la colonne', score: 0.98, x0: 100, y0: y0 + step, x1: 762, y1: y0 + step + lh },
        { text: 'exactement alignée sur la marge droite du livre', score: 0.98, x0: 100, y0: y0 + step * 2, x1: 758, y1: y0 + step * 2 + lh },
        { text: 'et se termine par une ligne courte.', score: 0.98, x0: 100, y0: y0 + step * 3, x1: 420, y1: y0 + step * 3 + lh },
        { text: 'Deuxième paragraphe distinct qui ne doit jamais', score: 0.98, x0: 100 + ind, y0: y0 + step * 4 + 2, x1: 760, y1: y0 + step * 4 + 2 + lh },
        { text: 'être fusionné dans un seul bloc monolithique.', score: 0.98, x0: 100, y0: y0 + step * 5 + 2, x1: 520, y1: y0 + step * 5 + 2 + lh },
      ];
      const blocks = groupOcrItems(r.shuffle(raw), canvasW, canvasH, pageW, pageH);
      const ctx = { stage: 'justify-indent-split', seed, ind, lh, step, blockCount: blocks.length };
      check(blocks.length === 2, 'layout.ocr-justify-indent-split', `expected 2 indented justified paragraphs, got ${blocks.length}`, ctx);
      check(blocks[0].align === 'justify', 'layout.ocr-justify-align', `expected align="justify", got ${blocks[0]?.align}`, { ...ctx, align: blocks[0]?.align });
      check(blocks[0].indent > 12, 'layout.ocr-justify-indent', `expected positive indent > 12pt, got ${blocks[0]?.indent}`, { ...ctx, indent: blocks[0]?.indent });
      check(blocks[0].lines.length === 4, 'layout.ocr-justify-line-count', `expected 4 lines in first paragraph, got ${blocks[0]?.lines?.length}`, ctx);
    });

    await runPart(violations, () => {
      const headingSz = +r.float(19.8, 24.5).toFixed(1);
      const tierInput = [
        { id: 0, kind: 'prose', source: 'ocr', lines: [{ h: 15 }, { h: 14 }, { h: 15 }], size: 10.8, lineHeight: 1.42, pitch: 15.6, hasPitch: true },
        { id: 1, kind: 'prose', source: 'ocr', lines: [{ h: 13 }, { h: 13 }, { h: 14 }, { h: 13 }], size: 9.8, lineHeight: 1.48, pitch: 15.5, hasPitch: true },
        { id: 2, kind: 'prose', source: 'ocr', lines: [{ h: 16 }, { h: 13 }, { h: 17 }], size: 11.6, lineHeight: 1.38, pitch: 16.0, hasPitch: true },
        { id: 3, kind: 'prose', source: 'ocr', lines: [{ h: 14 }], size: 10.4, lineHeight: 1.24, pitch: 12.9, hasPitch: false },
        { id: 4, kind: 'prose', source: 'ocr', lines: [{ h: 28 }], size: headingSz, lineHeight: 1.24, pitch: +(headingSz * 1.24).toFixed(1), hasPitch: false },
      ];
      const tiers = harmonizeTiers(tierInput);
      check(
        tiers[0].tier === tiers[1].tier && tiers[0].tier === tiers[2].tier && tiers[0].tier === tiers[3].tier &&
        tiers[0].size === tiers[1].size && tiers[0].size === tiers[2].size && tiers[0].size === tiers[3].size &&
        tiers[0].lineHeight === tiers[3].lineHeight,
        'layout.ocr-body-tier-unified',
        'sibling OCR body paragraphs did not harmonize to identical tier/size/lineHeight',
        { seed, tiers: tiers.map((b) => ({ id: b.id, tier: b.tier, size: b.size, lh: b.lineHeight })) }
      );
      check(
        tiers[4].tier !== tiers[0].tier && tiers[4].size > 19,
        'layout.ocr-heading-tier-separation',
        `large OCR heading (${headingSz}pt) collapsed into body tier`,
        { seed, heading: tiers[4], body: tiers[0] }
      );

      const gap = r.int(12, 18);
      const slackBlocks = [
        { id: 1, kind: 'prose', size: 11, lineHeight: 1.35, box: { x: 50, y: 100, w: 450, h: 80 }, bg: { confident: true } },
        { id: 2, kind: 'prose', size: 11, lineHeight: 1.35, box: { x: 50, y: 180 + gap, w: 450, h: 80 }, bg: { confident: true } },
      ];
      const slack = computeSafeSlack(slackBlocks, 842);
      const s1 = slack.get(1);
      const expMax = Math.min(gap - 4, 11 * 1.35 * 0.95);
      check(
        s1 > 0 && s1 >= expMax - 0.5 && s1 <= expMax + 0.05,
        'layout.slack-positive-lower-bound',
        `expected positive safe slack ~${expMax.toFixed(2)}pt for gap=${gap}, got ${s1}`,
        { seed, gap, s1, expMax }
      );
    });

    await runPart(violations, () => {
      const nLines = r.int(18, 24);
      const lh = r.int(19, 21);
      const pitch = lh + r.int(3, 5);
      const longPara = Array.from({ length: nLines }, (_, i) => ({
        text: i === nLines - 1
          ? `ligne numéro ${String(i + 1).padStart(2, '0')} qui conclut ce long paragraphe continu dans le livre.`
          : `ligne numéro ${String(i + 1).padStart(2, '0')} d'un long paragraphe continu et bien justifié dans le livre,`,
        score: r.float(0.95, 0.99),
        x0: 100 + r.int(-1, 1),
        y0: 80 + i * pitch,
        x1: i === nLines - 1 ? r.int(460, 540) : 760 + r.int(-2, 2),
        y1: 80 + i * pitch + lh,
      }));
      const longBlocks = groupOcrItems(r.shuffle(longPara), 900, 1274, 595, 842);
      const longBlocks2 = groupOcrItems(structuredClone(longPara), 900, 1274, 595, 842);
      const ctx = { stage: 'long-para-cohesion', seed, nLines, blockCount: longBlocks.length };
      check(deepEqual(longBlocks, longBlocks2), 'layout.long-para-deterministic', 'long OCR paragraph grouping not deterministic', ctx);
      checkBlockInvariants(longBlocks, 595, 842, ctx);
      check(
        longBlocks.length === 1 && longBlocks[0].lines.length === nLines && longBlocks[0].text.length >= 1350,
        'layout.long-para-cohesion',
        `${nLines}-line (~1,400+ char) continuous OCR paragraph split into ${longBlocks.length} blocks`,
        { ...ctx, textLen: longBlocks[0]?.text?.length, lineCount: longBlocks[0]?.lines?.length }
      );
    });

    await runPart(violations, () => {
      const canvasW = 900, canvasH = 1274, pageW = 595, pageH = 842;
      const x1Wide = r.int(720, 760);
      const blankGap = r.int(24, 30);
      const progRaw = [
        { text: 'Fréquence : Quatre fois la première semaine. Trois fois par la suite.', score: 0.99, x0: 90, y0: 274, x1: x1Wide, y1: 294 },
        { text: 'Principe de progression : À chaque séance, essayez d’ajouter une', score: 0.99, x0: 88, y0: 294 + blankGap, x1: 752, y1: 294 + blankGap + 24 },
        { text: 'répétition à chaque série de chaque exercice.', score: 0.99, x0: 88, y0: 294 + blankGap + 27, x1: 520, y1: 294 + blankGap + 48 },
      ];
      const progBlocks = groupOcrItems(r.shuffle(progRaw), canvasW, canvasH, pageW, pageH);
      const ctx = { stage: 'wide-oneline-split', seed, x1Wide, blankGap, blockCount: progBlocks.length };
      checkBlockInvariants(progBlocks, pageW, pageH, ctx);
      check(progBlocks.length === 2, 'layout.wide-oneline-para-split', `wide 1-line OCR paragraph (>=62% W) merged across blank-line gap (got ${progBlocks.length})`, ctx);
      check(progBlocks[0].size === progBlocks[1].size, 'layout.wide-oneline-tier-parity', `sibling body paragraphs mismatched sizes ${progBlocks[0]?.size} vs ${progBlocks[1]?.size}`, ctx);

      const tocRaw = [
        { text: 'SOMMAIRE', score: 0.99, x0: 380, y0: 40, x1: 580, y1: 72 },
        { text: 'Introduction..', score: 0.99, x0: 170, y0: 300, x1: 360, y1: 325 },
        { text: 'Le B.A. BA...', score: 0.99, x0: 170, y0: 410, x1: 340, y1: 438 },
      ];
      const tocBlocks = groupOcrItems(r.shuffle(tocRaw), canvasW, canvasH, pageW, pageH);
      const tocHead = tocBlocks.find((b) => b.text === 'SOMMAIRE');
      const tocIntro = tocBlocks.find((b) => b.text.includes('Introduction'));
      const tocAcronym = tocBlocks.find((b) => b.text.includes('B.A. BA'));
      check(
        tocHead?.kind === 'label' && tocIntro?.kind === 'prose' && tocAcronym?.kind === 'prose' && tocIntro.size === tocAcronym.size,
        'layout.toc-acronym-prose',
        `TOC classification/harmonization mismatch: ${JSON.stringify(tocBlocks.map((b) => ({ text: b.text, kind: b.kind, size: b.size })))}`,
        { seed, tocBlocks: tocBlocks.map((b) => ({ text: b.text, kind: b.kind, size: b.size })) }
      );
    });

    await runPart(violations, () => {
      const assignOcrLayoutRegions = layoutMod.assignOcrLayoutRegions;
      check(
        typeof assignOcrLayoutRegions === 'function',
        'layout.heron-assign-exported',
        'layout.js does not export assignOcrLayoutRegions',
        { seed }
      );

      const hr = createRng('layout:heron-regions', seed);
      const pageW = 595;
      const pageH = 842;
      const scale = hr.pick([1.5, 2]);
      const canvasW = Math.round(pageW * scale);
      const canvasH = Math.round(pageH * scale);
      const jitter = () => hr.float(-1.2, 1.2);
      const mkItem = (text, x, y, w, h, score = 0.97) => ({
        text,
        score,
        x0: Math.round(x * scale),
        y0: Math.round(y * scale),
        x1: Math.round((x + w) * scale),
        y1: Math.round((y + h) * scale),
      });

      const directRegions = [
        { id: 0, label: 'Text', score: 0.92, x: 30, y: 30, w: 300, h: 160 },
        { id: 1, label: hr.bool(0.5) ? 'section_header' : 'Section-header', score: 0.90, x: 40, y: 40, w: 180, h: 24 },
        { id: 2, label: 'Picture', score: +hr.float(0.70, 0.98).toFixed(3), x: 40, y: 210, w: 220, h: 120 },
        { id: 3, label: 'Caption', score: 0.91, x: 44, y: 304, w: 212, h: 24 },
        { id: 4, label: 'Formula', score: 0.89, x: 40, y: 350, w: 220, h: 28 },
        { id: 5, label: 'Code', score: 0.88, x: 40, y: 392, w: 220, h: 28 },
        { id: 6, label: hr.bool(0.5) ? 'Checkbox-Selected' : 'checkbox_selected', score: 0.86, x: 320, y: 392, w: 28, h: 22 },
        { id: 7, label: 'Table', score: 0.93, x: 320, y: 440, w: 220, h: 80 },
        { id: 8, label: 'Picture', score: 0.25, x: 320, y: 550, w: 200, h: 60 },
        null,
        { label: 'Text', x: NaN, y: 10, w: 80, h: 20 },
        { label: 'Picture', x: 10, y: 10, w: 0, h: 30 },
        { label: 'Text', x: 10, y: 10, w: -25, h: 20 },
        { label: 'UnknownRegion', x: 320, y: 550, w: 200, h: 60 },
      ];
      const directLines = [
        { text: 'Nested Heading', x0: 44, y0: 44, x1: 200, y1: 60, h: 16, by: 52, dark: false },
        { text: 'Outer body line', x0: 44, y0: 90, x1: 260, y1: 104, h: 14, by: 97, dark: false },
        { text: 'Picture stray label', x0: 60, y0: 230, x1: 200, y1: 244, h: 14, by: 237, dark: false },
        { text: 'Dark badge inside', x0: 60, y0: 260, x1: 200, y1: 274, h: 14, by: 267, dark: true },
        { text: 'Caption overlapping pic', x0: 48, y0: 308, x1: 240, y1: 322, h: 14, by: 315, dark: false },
        { text: 'Formula region line', x0: 48, y0: 356, x1: 230, y1: 370, h: 14, by: 363, dark: false },
        { text: 'Code region line', x0: 48, y0: 398, x1: 230, y1: 412, h: 14, by: 405, dark: false },
        { text: 'Yes', x0: 324, y0: 396, x1: 344, y1: 410, h: 14, by: 403, dark: false },
        { text: 'Table cell one', x0: 330, y0: 452, x1: 410, y1: 466, h: 14, by: 459, dark: false },
        { text: 'Low pic score survivor', x0: 330, y0: 566, x1: 490, y1: 580, h: 14, by: 573, dark: false },
      ];
      const snapLines = structuredClone(directLines);
      const snapRegs = structuredClone(directRegions);
      const assignedOn = assignOcrLayoutRegions(directLines, hr.shuffle(directRegions), { pageW, pageH, preserveTechnical: true });
      const assignedOff = assignOcrLayoutRegions(directLines, hr.shuffle(directRegions), { pageW, pageH, preserveTechnical: false });
      check(
        deepEqual(directLines, snapLines) && deepEqual(directRegions, snapRegs),
        'layout.heron-assign-no-mutate',
        'assignOcrLayoutRegions mutated input lines or regions',
        { seed }
      );

      const byTxt = new Map(assignedOn.lines.map((l) => [l.text, l]));
      check(byTxt.get('Nested Heading')?.regionLabel === 'Section-header', 'layout.heron-smallest-area-containment', `nested heading got regionLabel=${byTxt.get('Nested Heading')?.regionLabel}`, { seed });
      check(byTxt.get('Outer body line')?.regionLabel === 'Text', 'layout.heron-outer-text-assigned', 'outer body line not assigned to Text', { seed });
      check(!byTxt.has('Picture stray label'), 'layout.heron-picture-drops-stray', 'non-dark line inside high-score Picture survived', { seed });
      check(byTxt.has('Dark badge inside'), 'layout.heron-picture-keeps-dark', 'dark callout inside Picture was dropped', { seed });
      check(byTxt.get('Caption overlapping pic')?.regionLabel === 'Caption', 'layout.heron-picture-keeps-caption', 'Caption overlapping Picture was dropped or misassigned', { seed });
      check(!byTxt.has('Yes'), 'layout.heron-checkbox-drops-mark', 'Checkbox-Selected short mark survived', { seed });
      check(byTxt.get('Formula region line')?.techKind === 'math', 'layout.heron-formula-techkind-on', 'Formula line missing techKind=math', { seed });
      check(byTxt.get('Code region line')?.techKind === 'code', 'layout.heron-code-techkind-on', 'Code line missing techKind=code', { seed });
      check(byTxt.get('Table cell one')?.tableRegionId != null, 'layout.heron-table-region-id', 'Table line missing tableRegionId', { seed });
      check(
        byTxt.get('Low pic score survivor')?.regionId === null && byTxt.get('Low pic score survivor')?.regionLabel === null,
        'layout.heron-unassigned-and-low-pic',
        'low-score Picture suppressed text or failed unassigned fallback',
        { seed, got: byTxt.get('Low pic score survivor') }
      );
      check(assignedOn.droppedObstacles.length >= 2, 'layout.heron-dropped-obstacles-emitted', `expected >=2 droppedObstacles (Picture + Checkbox), got ${assignedOn.droppedObstacles.length}`, { seed });

      const byTxtOff = new Map(assignedOff.lines.map((l) => [l.text, l]));
      check(
        byTxtOff.get('Formula region line')?.techKind == null && byTxtOff.get('Code region line')?.techKind == null,
        'layout.heron-preserve-technical-false-respected',
        'Formula/Code lines got techKind despite preserveTechnical=false',
        { seed }
      );

      const gapAB = hr.float(6, 9);
      const picGap = hr.float(10, 16);
      const textAY = 104 + jitter();
      const textBY = textAY + 34 + gapAB;
      const picY = textBY + 36 + picGap;
      const horizY = picY + 142;
      const formY = horizY + 42;
      const codeY = formY + 42;
      const tblY = codeY + 46;
      const unasY = tblY + 86;

      const darkX = 72;
      const darkY = picY + 46;
      const darkW = 132;
      const darkH = 15;
      const darkCanvasRect = {
        x0: Math.round(darkX * scale),
        y0: Math.round(darkY * scale),
        x1: Math.round((darkX + darkW) * scale),
        y1: Math.round((darkY + darkH) * scale),
      };
      const isDarkFn = (b) => {
        const cx = b.x + b.w * 0.5;
        const cy = b.y + b.h * 0.5;
        return cx >= darkCanvasRect.x0 && cx <= darkCanvasRect.x1 && cy >= darkCanvasRect.y0 && cy <= darkCanvasRect.y1;
      };

      const picRegion = { id: 4, label: 'Picture', score: +hr.float(0.75, 0.98).toFixed(3), x: 44, y: picY, w: 232, h: 124 };
      const layoutRegions = [
        { id: 0, label: 'Title', score: 0.96, x: 44, y: 32, w: 320, h: 30 },
        { id: 1, label: hr.bool(0.5) ? 'section_header' : 'Section-header', score: 0.93, x: 44, y: 70, w: 240, h: 24 },
        { id: 2, label: 'Text', score: 0.95, x: 44, y: textAY - 2, w: 232, h: 36 },
        { id: 3, label: 'Text', score: 0.94, x: 44, y: textBY - 2, w: 232, h: 36 },
        picRegion,
        { id: 5, label: 'Caption', score: 0.91, x: 48, y: picY + 96, w: 224, h: 26 },
        { id: 6, label: 'Text', score: 0.92, x: 44, y: horizY - 3, w: 128, h: 22 },
        { id: 7, label: 'Text', score: 0.92, x: 174, y: horizY - 3, w: 134, h: 22 },
        { id: 8, label: 'Formula', score: 0.90, x: 44, y: formY - 3, w: 240, h: 24 },
        { id: 9, label: 'Code', score: 0.89, x: 44, y: codeY - 3, w: 240, h: 24 },
        { id: 10, label: 'Checkbox-Selected', score: 0.88, x: 340, y: codeY - 3, w: 30, h: 24 },
        { id: 11, label: 'Table', score: 0.94, x: 330, y: tblY - 4, w: 220, h: 66 },
        { id: 12, label: 'Picture', score: 0.20, x: 324, y: unasY - 6, w: 232, h: 52 },
        null,
        { label: 'Text', x: NaN, y: 0, w: 100, h: 20 },
        { label: 'Picture', x: 20, y: 20, w: 0, h: 50 },
        { label: 'Code', x: 20, y: 20, w: -40, h: 20 },
      ];

      const rawItems = [
        mkItem('Chapter Overview Guide', 48, 36, 250, 20),
        mkItem('Method Summary', 48, 74, 175, 14),
        mkItem('Alpha first segment continues', 48, textAY, 218, 13),
        mkItem('alpha second segment continues', 48, textAY + 17, 212, 13),
        mkItem('beta third segment flows', 48, textBY, 214, 13),
        mkItem('beta fourth segment ends.', 48, textBY + 17, 204, 13),
        mkItem('Diagram stray arrow', 68, picY + 18, 148, 13),
        mkItem('DARK BADGE', darkX, darkY, darkW, darkH),
        mkItem('Figure caption description.', 54, picY + 101, 198, 13),
        mkItem('Westward column', 48, horizY, 120, 13),
        mkItem('eastward column', 176, horizY, 124, 13),
        mkItem('Delta energy balance', 48, formY, 190, 13),
        mkItem('Kernel loop body', 48, codeY, 180, 13),
        mkItem('Yes', 344, codeY, 22, 13),
        mkItem('Metric', 338, tblY + 4, 58, 13),
        mkItem('Value', 454, tblY + 4, 56, 13),
        mkItem('Gamma', 338, tblY + 28, 60, 13),
        mkItem('Omega', 454, tblY + 28, 58, 13),
        mkItem('Standalone fallback sentence', 332, unasY, 214, 13),
        mkItem('continues cleanly below.', 332, unasY + 17, 186, 13),
      ];

      const shuffledItems = hr.shuffle(rawItems);
      const shuffledRegions = hr.shuffle(layoutRegions);

      const legacyDefault = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, isDarkFn);
      const legacyNull = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, isDarkFn, { layoutRegions: null });
      const legacyEmpty = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, isDarkFn, { layoutRegions: [] });
      check(
        deepEqual(legacyDefault, legacyNull) && deepEqual(legacyDefault, legacyEmpty),
        'layout.heron-null-empty-bit-identical',
        'groupOcrItems with null/empty layoutRegions diverged from legacy output',
        { seed, defCount: legacyDefault.length, nullCount: legacyNull.length, emptyCount: legacyEmpty.length }
      );

      const blocks = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, isDarkFn, {
        layoutRegions: shuffledRegions,
        preserveTechnical: true,
      });
      const blocksRepeat = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, isDarkFn, {
        layoutRegions: shuffledRegions,
        preserveTechnical: true,
      });
      const hCtx = { stage: 'heron-groupOcr', seed, blockCount: blocks.length };

      check(deepEqual(blocks, blocksRepeat), 'layout.heron-groupOcr-deterministic', 'Heron-guided groupOcrItems not deterministic', hCtx);
      checkBlockInvariants(blocks, pageW, pageH, hCtx);

      const ov = computePairwiseMaxOverlapArea(blocks);
      check(
        ov.maxArea === 0,
        'layout.heron-zero-overlap',
        `Heron-guided blocks overlapped (maxArea=${ov.maxArea}, pair=${JSON.stringify(ov.worstPair)})`,
        { ...hCtx, ov }
      );

      const regionTokens = [
        ['title', ['Chapter Overview Guide']],
        ['section', ['Method Summary']],
        ['textA', ['Alpha first', 'alpha second']],
        ['textB', ['beta third', 'beta fourth']],
        ['darkCallout', ['DARK BADGE']],
        ['caption', ['Figure caption description']],
        ['horizL', ['Westward column']],
        ['horizR', ['eastward column']],
        ['formula', ['Delta energy balance']],
        ['code', ['Kernel loop body']],
        ['table', ['Metric', 'Value', 'Gamma', 'Omega']],
        ['unassigned', ['Standalone fallback', 'continues cleanly']],
      ];
      for (const b of blocks) {
        const hitRegions = [];
        for (const [rName, needles] of regionTokens) {
          if (needles.some((needle) => b.text.includes(needle))) hitRegions.push(rName);
        }
        check(
          hitRegions.length <= 1,
          'layout.heron-zero-cross-region-merge',
          `block ${b.id} merged tokens across distinct Heron regions ${JSON.stringify(hitRegions)}: ${JSON.stringify(b.text)}`,
          { ...hCtx, blockId: b.id, hitRegions, text: b.text }
        );
      }

      const allText = blocks.map((b) => b.text).join('\n');
      check(!allText.includes('Diagram stray arrow'), 'layout.heron-groupOcr-picture-suppresses-noise', 'Picture stray OCR text survived into blocks', hCtx);
      check(allText.includes('DARK BADGE'), 'layout.heron-groupOcr-picture-preserves-dark', 'dark callout inside Picture was lost', hCtx);
      check(allText.includes('Figure caption description'), 'layout.heron-groupOcr-picture-preserves-caption', 'Caption overlapping Picture was lost', hCtx);
      check(!blocks.some((b) => b.text.trim() === 'Yes'), 'layout.heron-groupOcr-checkbox-suppressed', 'Checkbox-Selected token survived into blocks', hCtx);
      check(
        allText.includes('Standalone fallback') && allText.includes('continues cleanly'),
        'layout.heron-unassigned-fallback-recall',
        'unassigned prose outside Heron regions was dropped',
        hCtx
      );

      const formBlk = blocks.find((b) => b.text.includes('Delta energy balance'));
      const codeBlk = blocks.find((b) => b.text.includes('Kernel loop body'));
      check(
        formBlk?.preserve === true && formBlk?.preserveReason === 'math',
        'layout.heron-formula-preserve-true',
        `Formula block missing preserve=true/math: ${JSON.stringify(formBlk)}`,
        { ...hCtx, formBlk }
      );
      check(
        codeBlk?.preserve === true && codeBlk?.preserveReason === 'code',
        'layout.heron-code-preserve-true',
        `Code block missing preserve=true/code: ${JSON.stringify(codeBlk)}`,
        { ...hCtx, codeBlk }
      );

      const blocksNoTech = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, isDarkFn, {
        layoutRegions: shuffledRegions,
        preserveTechnical: false,
      });
      const formBlkOff = blocksNoTech.find((b) => b.text.includes('Delta energy balance'));
      const codeBlkOff = blocksNoTech.find((b) => b.text.includes('Kernel loop body'));
      check(
        Boolean(formBlkOff) && formBlkOff.preserve !== true && Boolean(codeBlkOff) && codeBlkOff.preserve !== true,
        'layout.heron-preserve-technical-off',
        'Formula/Code blocks still marked preserve=true when preserveTechnical=false',
        { ...hCtx, formBlkOff, codeBlkOff }
      );

      const textBBlk = blocks.find((b) => b.text.includes('beta third'));
      check(Boolean(textBBlk), 'layout.heron-textB-present', 'Text B block above Picture missing', hCtx);
      if (textBBlk) {
        const blocksWithBg = blocks.map((b) => ({ ...b, bg: { confident: true } }));
        const slackMap = computeSafeSlack(blocksWithBg, pageH);
        const sB = slackMap.get(textBBlk.id) || 0;
        check(
          textBBlk.box.y + textBBlk.box.h + sB <= picRegion.y + 1e-4,
          'layout.heron-picture-obstacle-slack',
          `Text B slack (${sB}) allows expansion past Picture top ${picRegion.y} (bottom=${textBBlk.box.y + textBBlk.box.h})`,
          { ...hCtx, textBBox: textBBlk.box, obstacleY: textBBlk.obstacleY, slack: sB, picTop: picRegion.y }
        );
      }
    });

    await runPart(violations, () => {
      const assignOcrLayoutRegions = layoutMod.assignOcrLayoutRegions;
      const r = createRng('layout:heron-realbook', seed);
      const pageW = 595;
      const pageH = 842;
      const pageArea = pageW * pageH;
      const scale = r.pick([1.5, 2]);
      const canvasW = Math.round(pageW * scale);
      const canvasH = Math.round(pageH * scale);
      const mkItem = (text, x, y, w, h, score = 0.97) => ({
        text,
        score,
        x0: Math.round(x * scale),
        y0: Math.round(y * scale),
        x1: Math.round((x + w) * scale),
        y1: Math.round((y + h) * scale),
      });
      const mkLine = (text, x, y, w, h, dark = false) => ({
        text,
        x0: x,
        y0: y,
        x1: x + w,
        y1: y + h,
        h,
        by: y + h / 2,
        dark,
      });

      {
        const cov = seed % 5 === 0 ? 0.905 : (seed % 5 === 1 ? 0.811 : r.float(0.76, 0.97));
        const useOob = seed % 4 === 0;
        let px, py, pw, ph;
        if (useOob) {
          px = -r.float(4, 18);
          py = -r.float(4, 16);
          pw = pageW + r.float(16, 40);
          ph = pageH + r.float(14, 36);
        } else {
          const wFrac = r.float(Math.max(0.86, Math.min(0.99, cov + 0.01)), 0.995);
          const hFrac = Math.min(0.998, cov / wFrac);
          pw = +(pageW * wFrac).toFixed(2);
          ph = +(pageH * hFrac).toFixed(2);
          px = +((pageW - pw) * r.float(0, 1)).toFixed(2);
          py = +((pageH - ph) * r.float(0, 1)).toFixed(2);
        }
        const pageSpanPic = {
          id: 90,
          label: 'Picture',
          score: +r.float(0.60, 0.99).toFixed(3),
          x: px,
          y: py,
          w: pw,
          h: ph,
        };
        const smallPic = {
          id: 4,
          label: 'Picture',
          score: +r.float(0.72, 0.96).toFixed(3),
          x: 344,
          y: 262,
          w: 206,
          h: 118,
        };
        const baseRegions = [
          { id: 0, label: 'Page-header', score: 0.843, x: 40, y: 24, w: 196, h: 26 },
          { id: 1, label: 'Section-header', score: 0.618, x: 40, y: 62, w: 224, h: 24 },
          { id: 2, label: 'Text', score: 0.854, x: 40, y: 100, w: 264, h: 62 },
          { id: 3, label: 'Text', score: 0.869, x: 40, y: 262, w: 264, h: 62 },
          smallPic,
        ];
        const baseLines = [
          mkLine('EXERCICES PRATIQUES', 44, 29, 176, 15),
          mkLine('DESCRIPTIF TECHNIQUE', 44, 67, 192, 14),
          mkLine('Positionnez vos pieds fermement sur le sol', 44, 105, 248, 13),
          mkLine('puis alignez le bassin sans cambrure excessif', 44, 122, 244, 13),
          mkLine('avant de demarrer chaque repetition.', 44, 139, 198, 13),
          mkLine('Conservez un souffle regulier pendant la', 44, 267, 246, 13),
          mkLine('descente controlee de la barre et remontez', 44, 284, 248, 13),
          mkLine('avec une trajectoire parfaitement fluide.', 44, 301, 204, 13),
          mkLine('Diagram indicator alpha', 362, 296, 152, 13),
          mkLine('Observez bien votre alignement naturel', 44, 420, 242, 13),
          mkLine('pendant toute la phase ascendante.', 44, 437, 196, 13),
        ];
        const baseItems = baseLines.map((l) => mkItem(l.text, l.x0, l.y0, l.x1 - l.x0, l.h));

        const assignBase = assignOcrLayoutRegions(baseLines, baseRegions, { pageW, pageH });
        const assignWithSpan = assignOcrLayoutRegions(baseLines, [...baseRegions, pageSpanPic], { pageW, pageH });
        check(
          deepEqual(assignWithSpan, assignBase) && assignWithSpan.lines.length === baseLines.length - 1,
          'layout.heron-page-spanning-pic-assign-differential',
          `page-spanning Picture (${(cov * 100).toFixed(1)}%) altered assignOcrLayoutRegions output or wiped out text`,
          { seed, cov: +cov.toFixed(3), useOob, baseLen: assignBase.lines.length, spanLen: assignWithSpan.lines.length }
        );
        check(
          assignWithSpan.droppedObstacles.length === 1 &&
          assignWithSpan.droppedObstacles.every((obs) => obs.w * obs.h < 0.75 * pageArea),
          'layout.heron-page-spanning-pic-no-obstacle-poison',
          `page-spanning Picture poisoned droppedObstacles: ${JSON.stringify(assignWithSpan.droppedObstacles)}`,
          { seed, obsCount: assignWithSpan.droppedObstacles.length }
        );

        const shuffledItems = r.shuffle(baseItems);
        const blocksBase = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: baseRegions });
        const blocksSpan = groupOcrItems(shuffledItems, canvasW, canvasH, pageW, pageH, null, {
          layoutRegions: r.shuffle([...baseRegions, pageSpanPic]),
        });
        const spanOv = computePairwiseMaxOverlapArea(blocksSpan);
        checkBlockInvariants(blocksSpan, pageW, pageH, { stage: 'heron-page-spanning-pic', seed });
        const spanText = blocksSpan.map((b) => b.text).join('\n');
        check(
          deepEqual(blocksSpan, blocksBase) &&
          spanOv.maxArea === 0 &&
          spanText.includes('EXERCICES PRATIQUES') &&
          spanText.includes('DESCRIPTIF TECHNIQUE') &&
          spanText.includes('Positionnez vos pieds') &&
          spanText.includes('Conservez un souffle') &&
          spanText.includes('Observez bien votre') &&
          !spanText.includes('Diagram indicator alpha'),
          'layout.heron-page-spanning-pic-groupocr-differential',
          'page-spanning Picture diverged from clean groupOcrItems or wiped out prose/headers',
          { seed, baseCount: blocksBase.length, spanCount: blocksSpan.length, maxOv: spanOv.maxArea }
        );

        const slackBase = computeSafeSlack(blocksBase.map((b) => ({ ...b, bg: { confident: true } })), pageH);
        const slackSpan = computeSafeSlack(blocksSpan.map((b) => ({ ...b, bg: { confident: true } })), pageH);
        const p1Base = blocksBase.find((b) => b.text.includes('Positionnez vos pieds'));
        const p1Span = blocksSpan.find((b) => b.text.includes('Positionnez vos pieds'));
        check(
          Boolean(p1Base && p1Span) &&
          (slackBase.get(p1Base.id) || 0) > 0 &&
          slackSpan.get(p1Span.id) === slackBase.get(p1Base.id),
          'layout.heron-page-spanning-pic-slack-unpoisoned',
          `page-spanning Picture poisoned safe slack: base=${slackBase.get(p1Base?.id)} span=${slackSpan.get(p1Span?.id)}`,
          { seed, baseSlack: slackBase.get(p1Base?.id), spanSlack: slackSpan.get(p1Span?.id) }
        );

        const p50Cov = r.float(0.80, 0.96);
        const p50WFrac = r.float(Math.max(0.88, p50Cov), 0.99);
        const p50HFrac = Math.min(0.99, p50Cov / p50WFrac);
        const p50Pic = {
          id: 0,
          label: 'Picture',
          score: +r.float(0.85, 0.98).toFixed(3),
          x: 20,
          y: 30,
          w: +(pageW * p50WFrac).toFixed(2),
          h: +(pageH * p50HFrac).toFixed(2),
        };
        const p50Lines = [
          mkLine('A Le bas du corps', 64, 140, 210, 18),
          mkLine('CUISSES HANCHES FESSIERS', 64, 176, 268, 16),
        ];
        const p50Assign = assignOcrLayoutRegions(p50Lines, [p50Pic], { pageW, pageH });
        const p50Blocks = groupOcrItems(
          r.shuffle(p50Lines.map((l) => mkItem(l.text, l.x0, l.y0, l.x1 - l.x0, l.h))),
          canvasW,
          canvasH,
          pageW,
          pageH,
          null,
          { layoutRegions: [p50Pic] }
        );
        const p50AllText = p50Blocks.map((b) => b.text).join('\n');
        check(
          p50Assign.lines.length === 2 &&
          p50Assign.droppedObstacles.length === 0 &&
          p50AllText.includes('Le bas du corps') &&
          p50AllText.includes('CUISSES HANCHES FESSIERS'),
          'layout.heron-page-spanning-pic-unassigned-chapter',
          `fem-ocr p.50 full-page chapter photo wiped out unassigned chapter title (lines=${p50Assign.lines.length}, obs=${p50Assign.droppedObstacles.length})`,
          { seed, p50Cov: +p50Cov.toFixed(3), assignLines: p50Assign.lines.length, obs: p50Assign.droppedObstacles.length }
        );

        const belowPic = { id: 0, label: 'Picture', score: 0.90, x: 10, y: 10, w: pageW * 0.86, h: pageH * (0.74 / 0.86) };
        const abovePic = { id: 0, label: 'Picture', score: 0.90, x: 10, y: 10, w: pageW * 0.86, h: pageH * (0.755 / 0.86) };
        const probeLine = mkLine('Boundary probe text line', 80, 200, 190, 14);
        const belowRes = assignOcrLayoutRegions([probeLine], [belowPic], { pageW, pageH });
        const aboveRes = assignOcrLayoutRegions([probeLine], [abovePic], { pageW, pageH });
        check(
          belowRes.lines.length === 0 && belowRes.droppedObstacles.length === 1 &&
          aboveRes.lines.length === 1 && aboveRes.droppedObstacles.length === 0,
          'layout.heron-page-spanning-pic-threshold-boundary',
          `0.75 area threshold boundary failed: below=(${belowRes.lines.length},${belowRes.droppedObstacles.length}) above=(${aboveRes.lines.length},${aboveRes.droppedObstacles.length})`,
          { seed }
        );
      }

      {
        const picAScore = +r.float(0.55, 0.72).toFixed(3);
        const picA = { id: 1, label: 'Picture', score: picAScore, x: 50, y: 74, w: 460, h: 358 };
        const highLabel = r.pick(['Text', 'Text', 'Page-header', 'Section-header']);
        const testLargeHigh = seed % 2 === 0;
        const highBox = testLargeHigh
          ? { id: 2, label: highLabel, score: seed % 6 === 0 ? picAScore : +Math.min(0.99, picAScore + r.float(0.03, 0.24)).toFixed(3), x: 64, y: 86, w: 360, h: 296 }
          : { id: 2, label: highLabel, score: +Math.min(0.99, picAScore + r.float(0.04, 0.25)).toFixed(3), x: 68, y: 92, w: 248, h: 108 };

        const picBScore = +r.float(0.66, 0.92).toFixed(3);
        const picB = { id: 3, label: 'Picture', score: picBScore, x: 50, y: 452, w: 460, h: 110 };
        const subLabel = r.bool(0.5) ? 'Text' : 'Page-header';
        const subW = Math.round(460 * r.float(0.46, 0.60));
        const subH = Math.round(110 * r.float(0.24, 0.40));
        const subScore = +r.float(0.45, Math.min(0.60, picBScore - 0.05)).toFixed(3);
        const subBox = { id: 4, label: subLabel, score: subScore, x: 70, y: 470, w: subW, h: subH };

        const picCScore = +r.float(0.62, 0.90).toFixed(3);
        const picC = { id: 5, label: 'Picture', score: picCScore, x: 50, y: 582, w: 210, h: 100 };
        const lowLogoBox = { id: 6, label: 'Text', score: +r.float(0.25, 0.44).toFixed(3), x: 68, y: 604, w: 130, h: 32 };

        const picDScore = +r.float(0.66, 0.92).toFixed(3);
        const picD = { id: 7, label: 'Picture', score: picDScore, x: 290, y: 582, w: 220, h: 100 };
        const overLogoBox = { id: 8, label: 'Text', score: +r.float(0.46, picDScore - 0.05).toFixed(3), x: 298, y: 590, w: 200, h: 80 };

        const aboveTextReg = { id: 0, label: 'Text', score: 0.94, x: 56, y: 24, w: 284, h: 40 };

        const nonPicRegions = [aboveTextReg, highBox, subBox, lowLogoBox, overLogoBox];
        const allRegions = [...nonPicRegions, picA, picB, picC, picD];

        const nestedLines = [
          mkLine('Gardez la nuque longue et detendue', 60, 28, 250, 13),
          mkLine('avant de passer au visuel suivant.', 60, 45, 210, 13),
          mkLine('Vos mains ecartees de la largeur', 74, 98, 224, 13),
          mkLine('maintiennent un rythme stable', 74, 115, 216, 13),
          mkLine('tout au long de la serie.', 74, 132, 172, 13),
          mkLine('Diagram axis label alpha', 64, 398, 174, 13),
          mkLine('Taille fine et ventre plat', 76, 476, Math.min(subW - 14, 184), 14),
          mkLine('Calligraphy emblem artwork', 72, 612, 120, 14),
          mkLine('Oversized stamp motif', 310, 616, 152, 14),
        ];

        const withoutPics = assignOcrLayoutRegions(nestedLines, nonPicRegions, { pageW, pageH });
        const withPics = assignOcrLayoutRegions(nestedLines, r.shuffle(allRegions), { pageW, pageH });
        const byTxt = new Map(withPics.lines.map((l) => [l.text, l]));

        check(
          byTxt.get('Vos mains ecartees de la largeur')?.regionLabel === highLabel &&
          byTxt.get('maintiennent un rythme stable')?.regionLabel === highLabel &&
          byTxt.get('tout au long de la serie.')?.regionLabel === highLabel,
          'layout.heron-nested-in-pic-high-score-kept',
          `fem-ocr p.100 nested ${highLabel} (score=${highBox.score} >= pic=${picAScore}, large=${testLargeHigh}) was dropped or mislabeled`,
          { seed, highLabel, highScore: highBox.score, picAScore, testLargeHigh }
        );
        check(
          byTxt.get('Taille fine et ventre plat')?.regionLabel === subLabel,
          'layout.heron-nested-in-pic-tight-subtitle-kept',
          `fem-ocr p.75 tight subtitle ${subLabel} (score=${subScore}, areaRatio=${+((subW * subH) / (picB.w * picB.h)).toFixed(3)}) was dropped`,
          { seed, subLabel, subScore, picBScore }
        );
        check(
          withoutPics.lines.length === nestedLines.length &&
          !byTxt.has('Diagram axis label alpha') &&
          !byTxt.has('Calligraphy emblem artwork') &&
          !byTxt.has('Oversized stamp motif'),
          'layout.heron-nested-in-pic-diagram-and-logos-dropped',
          'diagram text or low-score/oversized non-prose logo inside medium Picture was not dropped',
          { seed, survived: [...byTxt.keys()] }
        );

        const nestedBlocks = groupOcrItems(
          r.shuffle(nestedLines.map((l) => mkItem(l.text, l.x0, l.y0, l.x1 - l.x0, l.h))),
          canvasW,
          canvasH,
          pageW,
          pageH,
          null,
          { layoutRegions: r.shuffle(allRegions) }
        );
        const nestedOv = computePairwiseMaxOverlapArea(nestedBlocks);
        checkBlockInvariants(nestedBlocks, pageW, pageH, { stage: 'heron-nested-in-pic', seed });
        const nestedText = nestedBlocks.map((b) => b.text).join('\n');
        const highBlk = nestedBlocks.find((b) => b.text.includes('Vos mains ecartees'));
        check(
          Boolean(highBlk) &&
          highBlk.text.includes('maintiennent un rythme stable') &&
          highBlk.text.includes('tout au long de la serie.') &&
          highBlk.regionLabel === highLabel,
          'layout.heron-nested-in-pic-high-score-kept',
          'groupOcrItems lost or split nested high-score prose inside medium Picture',
          { seed, highBlk }
        );
        check(
          nestedText.includes('Taille fine et ventre plat'),
          'layout.heron-nested-in-pic-tight-subtitle-kept',
          'groupOcrItems lost tight subtitle inside medium Picture',
          { seed }
        );
        check(
          !nestedText.includes('Diagram axis label alpha') &&
          !nestedText.includes('Calligraphy emblem artwork') &&
          !nestedText.includes('Oversized stamp motif'),
          'layout.heron-nested-in-pic-diagram-and-logos-dropped',
          'groupOcrItems leaked diagram text or low-score/oversized logo from medium Picture',
          { seed }
        );

        const aboveBlk = nestedBlocks.find((b) => b.text.includes('Gardez la nuque'));
        const nestedSlack = computeSafeSlack(nestedBlocks.map((b) => ({ ...b, bg: { confident: true } })), pageH);
        const aboveS = aboveBlk ? (nestedSlack.get(aboveBlk.id) || 0) : -1;
        check(
          withPics.droppedObstacles.length === 4 &&
          nestedOv.maxArea === 0 &&
          Boolean(aboveBlk) &&
          aboveBlk.box.y + aboveBlk.box.h + aboveS <= picA.y + 1e-4,
          'layout.heron-nested-in-pic-obstacle-preserved',
          `medium Picture failed to remain an obstacle (obs=${withPics.droppedObstacles.length}, slack=${aboveS}, bottom=${aboveBlk ? aboveBlk.box.y + aboveBlk.box.h : null}, picTop=${picA.y})`,
          { seed, obsCount: withPics.droppedObstacles.length, aboveS, picTop: picA.y, maxOv: nestedOv.maxArea }
        );
      }

      {
        const proseLabel = r.pick([
          'Text', 'Text', 'Text', 'List-item', 'Footnote', 'Caption',
          'Section-header', 'Page-header', 'Page-footer', 'Form', 'Key-Value Region',
        ]);
        const p1Score = +r.float(0.88, 0.99).toFixed(3);
        const p2Score = +r.float(0.86, 0.99).toFixed(3);
        const parent1 = { id: 0, label: proseLabel, score: p1Score, x: 84, y: 80, w: 224, h: 72 };
        const mid1Score = +(p1Score - r.float(0.12, 0.22)).toFixed(3);
        const mid1 = { id: 1, label: proseLabel, score: mid1Score, x: 85, y: 113, w: 218, h: 36 };
        const leaf1 = { id: 2, label: proseLabel, score: +(mid1Score - r.float(0.10, 0.22)).toFixed(3), x: 85, y: 130, w: 172, h: 17 };

        const parent2 = { id: 3, label: proseLabel, score: p2Score, x: 84, y: 196, w: 224, h: 56 };
        const protrude = +r.float(0, 18).toFixed(2);
        const child2 = { id: 4, label: proseLabel, score: +(p2Score - r.float(0.10, 0.42)).toFixed(3), x: 84 - protrude, y: 230, w: 174, h: 17 };

        const p1Lines = [
          mkLine('Gardez toujours les coudes bien alignes', 86, 84, 214, 13),
          mkLine('pendant que les epaules restent basses', 86, 100, 212, 13),
          mkLine('et controlez lentement la descente avant', 86, 116, 216, 13),
          mkLine('de remonter doucement en soufflant.', 86, 132, 164, 13),
        ];
        const p2Lines = [
          mkLine('Maintenez le bassin parfaitement stable', 86, 200, 214, 13),
          mkLine('sans cambrer la colonne lombaire puis', 86, 216, 210, 13),
          mkLine('expirez calmement sur le retour.', 86, 232, 158, 13),
        ];
        const allProseLines = [...p1Lines, ...p2Lines];
        const allProseItems = allProseLines.map((l) => mkItem(l.text, l.x0, l.y0, l.x1 - l.x0, l.h));

        const parentOnly = [parent1, parent2];
        const withNested = [parent1, mid1, leaf1, parent2, child2];
        const permRev = [...withNested].reverse();
        const permShufA = r.shuffle(withNested);
        const permShufB = r.shuffle(withNested);

        const partitionSig = (assignedLines) => {
          const idNorm = new Map();
          return assignedLines.map((l) => {
            if (!idNorm.has(l.regionId)) idNorm.set(l.regionId, idNorm.size);
            return `${idNorm.get(l.regionId)}:${l.regionLabel}`;
          });
        };

        const assignNested = assignOcrLayoutRegions(allProseLines, withNested, { pageW, pageH });
        const p1Ids = assignNested.lines.slice(0, 4).map((l) => l.regionId);
        const p2Ids = assignNested.lines.slice(4, 7).map((l) => l.regionId);
        check(
          new Set(p1Ids).size === 1 &&
          new Set(p2Ids).size === 1 &&
          p1Ids[0] !== null &&
          p2Ids[0] !== null &&
          p1Ids[0] !== p2Ids[0] &&
          assignNested.lines.every((l) => l.regionLabel === proseLabel),
          'layout.heron-nested-prose-same-label-suppressed',
          `nested lower-score same-label ${proseLabel} sub-boxes split regionIds: p1=${JSON.stringify(p1Ids)} p2=${JSON.stringify(p2Ids)}`,
          { seed, proseLabel, p1Ids, p2Ids, protrude }
        );

        const blocksClean = groupOcrItems(allProseItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: parentOnly });
        const blocksNested = groupOcrItems(allProseItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: withNested });
        const blocksRev = groupOcrItems(r.shuffle(allProseItems), canvasW, canvasH, pageW, pageH, null, { layoutRegions: permRev });
        const blocksShufA = groupOcrItems(r.shuffle(allProseItems), canvasW, canvasH, pageW, pageH, null, { layoutRegions: permShufA });
        const blocksShufB = groupOcrItems(r.shuffle(allProseItems), canvasW, canvasH, pageW, pageH, null, { layoutRegions: permShufB });

        const nestedProseOv = computePairwiseMaxOverlapArea(blocksNested);
        checkBlockInvariants(blocksNested, pageW, pageH, { stage: 'heron-nested-prose', seed, proseLabel });
        check(
          blocksNested.length === 2 &&
          blocksNested[0].lines.length === 4 &&
          blocksNested[1].lines.length === 3 &&
          blocksNested[0].text.includes('en soufflant.') &&
          blocksNested[1].text.includes('sur le retour.') &&
          nestedProseOv.maxArea === 0 &&
          deepEqual(blocksNested, blocksClean),
          'layout.heron-nested-prose-cohesive-no-split',
          `aa-orig p.455 nested ${proseLabel} sub-box caused false trailing-line split (blocks=${blocksNested.length}, clean=${blocksClean.length})`,
          { seed, proseLabel, counts: blocksNested.map((b) => b.lines.length), protrude }
        );

        const sigBase = partitionSig(assignNested.lines);
        const sigRev = partitionSig(assignOcrLayoutRegions(allProseLines, permRev, { pageW, pageH }).lines);
        const sigShufA = partitionSig(assignOcrLayoutRegions(allProseLines, permShufA, { pageW, pageH }).lines);
        const sigShufB = partitionSig(assignOcrLayoutRegions(allProseLines, permShufB, { pageW, pageH }).lines);
        check(
          deepEqual(blocksNested, blocksRev) &&
          deepEqual(blocksNested, blocksShufA) &&
          deepEqual(blocksNested, blocksShufB) &&
          deepEqual(sigBase, sigRev) &&
          deepEqual(sigBase, sigShufA) &&
          deepEqual(sigBase, sigShufB),
          'layout.heron-nested-prose-permutation-invariant',
          'nested prose suppression was not invariant under shuffled layoutRegions permutations',
          { seed, proseLabel }
        );

        const negRegions = [
          { id: 0, label: 'Text', score: 0.95, x: 60, y: 320, w: 260, h: 80 },
          { id: 1, label: 'Section-header', score: 0.58, x: 66, y: 326, w: 180, h: 20 },
          { id: 2, label: 'Text', score: 0.72, x: 60, y: 430, w: 260, h: 80 },
          { id: 3, label: 'Text', score: +r.float(0.72, 0.98).toFixed(3), x: 66, y: 436, w: 180, h: 20 },
          { id: 4, label: 'Text', score: 0.94, x: 60, y: 540, w: 200, h: 60 },
          { id: 5, label: 'Text', score: 0.55, x: 116, y: 550, w: 180, h: 22 },
        ];
        const negLines = [
          mkLine('Different label heading line', 70, 329, 160, 14),
          mkLine('Different label outer body', 70, 365, 220, 14),
          mkLine('Higher score child line', 70, 439, 160, 14),
          mkLine('Lower score outer parent', 70, 475, 220, 14),
          mkLine('Partial overlap peer line', 190, 554, 100, 14),
          mkLine('Partial overlap parent line', 70, 578, 170, 14),
        ];
        const negRes = assignOcrLayoutRegions(negLines, r.shuffle(negRegions), { pageW, pageH });
        const negByTxt = new Map(negRes.lines.map((l) => [l.text, l]));
        check(
          negByTxt.get('Different label heading line')?.regionLabel === 'Section-header' &&
          negByTxt.get('Different label outer body')?.regionLabel === 'Text' &&
          negByTxt.get('Higher score child line')?.regionId !== null &&
          negByTxt.get('Higher score child line')?.regionId !== negByTxt.get('Lower score outer parent')?.regionId &&
          negByTxt.get('Partial overlap peer line')?.regionId !== null &&
          negByTxt.get('Partial overlap peer line')?.regionId !== negByTxt.get('Partial overlap parent line')?.regionId,
          'layout.heron-nested-prose-negative-guards',
          'nested prose suppression over-suppressed different-label, higher-score, or <0.85 IoA peer region',
          { seed, neg: negRes.lines.map((l) => ({ t: l.text.slice(0, 20), id: l.regionId, lbl: l.regionLabel })) }
        );
      }
    });
  });
}

const RGBA_SCRATCH_U8 = new Uint8ClampedArray(4);
const RGBA_SCRATCH_U32 = new Uint32Array(RGBA_SCRATCH_U8.buffer);
const BG_LUM_HIST = new Uint32Array(256);

function packRgba32(r, g, b, a = 255) {
  RGBA_SCRATCH_U8[0] = r;
  RGBA_SCRATCH_U8[1] = g;
  RGBA_SCRATCH_U8[2] = b;
  RGBA_SCRATCH_U8[3] = a;
  return RGBA_SCRATCH_U32[0];
}

function makeSolidBuf(w, h, [r, g, b]) {
  const n = w * h;
  const buf = new Uint8ClampedArray(n * 4);
  if (n > 0) new Uint32Array(buf.buffer).fill(packRgba32(r, g, b, 255));
  return buf;
}

function makeCheckerboardBuf(w, h, tile, darkV, lightV, phase = 0) {
  const buf = new Uint8ClampedArray(w * h * 4);
  if (w <= 0 || h <= 0) return buf;
  const dark32 = packRgba32(darkV, darkV, darkV, 255);
  const light32 = packRgba32(lightV, lightV, lightV, 255);
  const row0 = new Uint32Array(w);
  const row1 = new Uint32Array(w);
  for (let x = 0; x < w; x++) {
    const isDark = (Math.floor(x / tile) & 1) === phase;
    row0[x] = isDark ? dark32 : light32;
    row1[x] = isDark ? light32 : dark32;
  }
  const u32 = new Uint32Array(buf.buffer);
  for (let y = 0; y < h; y++) {
    u32.set((Math.floor(y / tile) & 1) === 0 ? row0 : row1, y * w);
  }
  return buf;
}

function makeLinearGradientBuf(w, h, cA, cB, horizontal) {
  const buf = new Uint8ClampedArray(w * h * 4);
  if (w <= 0 || h <= 0) return buf;
  const u32 = new Uint32Array(buf.buffer);
  const dr = cB[0] - cA[0];
  const dg = cB[1] - cA[1];
  const db = cB[2] - cA[2];
  if (horizontal) {
    const denom = Math.max(1, w - 1);
    const row = new Uint32Array(w);
    for (let x = 0; x < w; x++) {
      const t = x / denom;
      row[x] = packRgba32(
        Math.round(cA[0] + dr * t),
        Math.round(cA[1] + dg * t),
        Math.round(cA[2] + db * t),
        255
      );
    }
    for (let y = 0; y < h; y++) u32.set(row, y * w);
  } else {
    const denom = Math.max(1, h - 1);
    for (let y = 0; y < h; y++) {
      const t = y / denom;
      const c32 = packRgba32(
        Math.round(cA[0] + dr * t),
        Math.round(cA[1] + dg * t),
        Math.round(cA[2] + db * t),
        255
      );
      u32.fill(c32, y * w, (y + 1) * w);
    }
  }
  return buf;
}

function histPercentile(hist, total, frac) {
  if (total <= 0) return 0;
  const target = Math.min(total - 1, Math.floor(total * frac));
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc > target) return v;
  }
  return 255;
}

const SEED369_W = 253;
const SEED369_H = 140;
const SEED369_BOX = Object.freeze({ x: 24, y: 20, w: 205, h: 100 });
const SEED369_LB = Object.freeze({ x: 34, y: 30, w: 185, h: 80 });
let cachedSeed369Checkerboard = null;
function getSeed369CheckerboardBuf() {
  if (!cachedSeed369Checkerboard) {
    cachedSeed369Checkerboard = makeCheckerboardBuf(SEED369_W, SEED369_H, 2, 16, 240, 0);
  }
  return cachedSeed369Checkerboard;
}

function randomColor(rng, mode = 'any') {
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

async function runBackgroundSeed(seed, rng, violations) {
  await runPart(violations, () => {
    const testColors = [
      [0, 0, 0],
      [255, 255, 255],
      randomColor(rng, 'midgray'),
      ...Array.from({ length: 12 }, () => randomColor(rng, 'any')),
    ];
    for (let i = 0; i < testColors.length; i++) {
      const c1 = testColors[i];
      const c2 = testColors[(i + 1) % testColors.length];
      const l1 = relLuminance(c1);
      check(isFiniteNum(l1) && l1 >= 0 && l1 <= 1, 'bg.luminance-range', `relLuminance(${JSON.stringify(c1)})=${l1}`, { c1, l1 });

      const cr12 = contrastRatio(c1, c2);
      const cr21 = contrastRatio(c2, c1);
      const crSelf = contrastRatio(c1, c1);
      check(isFiniteNum(cr12) && cr12 >= 1 && cr12 <= 21.0001, 'bg.contrast-range', `contrastRatio out of [1,21]: ${cr12}`, { c1, c2, cr12 });
      check(Math.abs(cr12 - cr21) < 1e-9, 'bg.contrast-symmetric', `contrastRatio asymmetric: ${cr12} vs ${cr21}`, { c1, c2 });
      check(Math.abs(crSelf - 1) < 1e-9, 'bg.contrast-identity', `contrastRatio(c,c)=${crSelf}`, { c1 });

      const ink = pickInk(c1);
      check(isValidRgb(ink), 'bg.pickInk-valid-rgb', `pickInk returned invalid RGB ${JSON.stringify(ink)}`, { bg: c1, ink });
      const maxAchievable = Math.max(contrastRatio(c1, [0, 0, 0]), contrastRatio(c1, [255, 255, 255]));
      const actualCr = contrastRatio(c1, ink);
      if (maxAchievable >= 4.5) {
        check(
          actualCr >= 4.5,
          'bg.pickInk-wcag-aa',
          `pickInk(${JSON.stringify(c1)})=${JSON.stringify(ink)} gives contrast ${actualCr.toFixed(3)} < 4.5 (achievable ${maxAchievable.toFixed(3)})`,
          { bg: c1, ink, actualCr: +actualCr.toFixed(3), maxAchievable: +maxAchievable.toFixed(3) }
        );
      }
    }
  });

  const imgW = rng.int(36, 150);
  const imgH = rng.int(36, 150);
  const archetype = rng.pick(['uniform', 'noisy', 'dualtone', 'splitbanner', 'gradient', 'extreme', 'inkstrokes']);

  let rgba;
  let uniformColor = null;
  if (archetype === 'uniform') {
    uniformColor = rng.bool(0.35) ? randomColor(rng, 'midgray') : randomColor(rng, 'any');
    rgba = makeSolidBuf(imgW, imgH, uniformColor);
  } else if (archetype === 'extreme') {
    uniformColor = rng.bool(0.5) ? [0, 0, 0] : [255, 255, 255];
    rgba = makeSolidBuf(imgW, imgH, uniformColor);
  } else if (archetype === 'noisy') {
    rgba = new Uint8ClampedArray(imgW * imgH * 4);
    for (let o = 0, end = imgW * imgH * 4; o < end; o += 4) {
      rgba[o] = rng.int(0, 255);
      rgba[o + 1] = rng.int(0, 255);
      rgba[o + 2] = rng.int(0, 255);
      rgba[o + 3] = 255;
    }
  } else if (archetype === 'dualtone') {
    const outer = randomColor(rng, 'light');
    const bar = randomColor(rng, rng.bool(0.5) ? 'dark' : 'midgray');
    rgba = makeSolidBuf(imgW, imgH, outer);
    const by0 = Math.floor(imgH * 0.3);
    const by1 = Math.floor(imgH * 0.65);
    new Uint32Array(rgba.buffer).fill(packRgba32(bar[0], bar[1], bar[2], 255), by0 * imgW, by1 * imgW);
  } else if (archetype === 'splitbanner') {
    const topCol = randomColor(rng, 'midgray');
    const botCol = randomColor(rng, 'light');
    rgba = makeSolidBuf(imgW, imgH, botCol);
    const seam = Math.floor(imgH * rng.float(0.3, 0.55));
    new Uint32Array(rgba.buffer).fill(packRgba32(topCol[0], topCol[1], topCol[2], 255), 0, seam * imgW);
  } else if (archetype === 'gradient') {
    const cA = randomColor(rng, 'any');
    const cB = randomColor(rng, 'any');
    const horizontal = rng.bool(0.5);
    rgba = makeLinearGradientBuf(imgW, imgH, cA, cB, horizontal);
  } else {
    const bgCol = rng.pick([randomColor(rng, 'light'), randomColor(rng, 'dark'), randomColor(rng, 'midgray')]);
    rgba = makeSolidBuf(imgW, imgH, bgCol);
  }

  const placement = rng.pick(['interior', 'touch-left', 'touch-top', 'touch-right', 'touch-bottom', 'full']);
  let bx, by, bw, bh;
  if (placement === 'full') {
    bx = 0; by = 0; bw = imgW; bh = imgH;
  } else if (placement === 'interior') {
    bx = rng.int(6, Math.max(6, Math.floor(imgW * 0.35)));
    by = rng.int(6, Math.max(6, Math.floor(imgH * 0.35)));
    bw = rng.int(10, Math.max(10, imgW - bx - 6));
    bh = rng.int(10, Math.max(10, imgH - by - 6));
  } else if (placement === 'touch-left') {
    bx = 0; by = rng.int(0, Math.floor(imgH * 0.4));
    bw = rng.int(12, Math.max(12, Math.floor(imgW * 0.7)));
    bh = rng.int(12, Math.max(12, imgH - by));
  } else if (placement === 'touch-top') {
    bx = rng.int(0, Math.floor(imgW * 0.4)); by = 0;
    bw = rng.int(12, Math.max(12, imgW - bx));
    bh = rng.int(12, Math.max(12, Math.floor(imgH * 0.7)));
  } else if (placement === 'touch-right') {
    bw = rng.int(12, Math.max(12, Math.floor(imgW * 0.6)));
    bx = imgW - bw;
    by = rng.int(0, Math.floor(imgH * 0.4));
    bh = rng.int(12, Math.max(12, imgH - by));
  } else {
    bh = rng.int(12, Math.max(12, Math.floor(imgH * 0.6)));
    by = imgH - bh;
    bx = rng.int(0, Math.floor(imgW * 0.4));
    bw = rng.int(12, Math.max(12, imgW - bx));
  }
  const boxPx = { x: bx, y: by, w: bw, h: bh };

  let lineBoxesPx = null;
  if (archetype === 'inkstrokes' || rng.bool(0.65)) {
    const nLines = rng.int(1, 3);
    const lh = Math.max(4, Math.floor(bh / nLines));
    lineBoxesPx = [];
    for (let li = 0; li < nLines; li++) {
      const ly = by + li * lh;
      const curH = Math.min(lh, by + bh - ly);
      if (curH < 3) break;
      lineBoxesPx.push({ x: bx + 1, y: ly, w: Math.max(2, bw - 2), h: curH });
    }
  }

  if (archetype === 'inkstrokes' && lineBoxesPx?.length) {
    const inkCol = rng.pick([randomColor(rng, 'dark'), randomColor(rng, 'light'), randomColor(rng, 'any')]);
    const densityMod = rng.int(2, 6);
    for (const lb of lineBoxesPx) {
      for (let y = Math.floor(lb.y); y < Math.min(imgH, Math.ceil(lb.y + lb.h)); y++) {
        for (let x = Math.floor(lb.x); x < Math.min(imgW, Math.ceil(lb.x + lb.w)); x++) {
          if (x % densityMod === 0) {
            const i = (y * imgW + x) * 4;
            rgba[i] = inkCol[0]; rgba[i + 1] = inkCol[1]; rgba[i + 2] = inkCol[2];
          }
        }
      }
    }
  }

  const preferSides = rng.bool(0.5);
  const ctx = { archetype, placement, imgW, imgH, boxPx, preferSides, lineCount: lineBoxesPx?.length || 0 };

  await runPart(violations, () => {
    const res1 = sampleBlockColors(rgba, imgW, imgH, boxPx, { preferSides, lineBoxesPx });
    const res2 = sampleBlockColors(rgba, imgW, imgH, boxPx, { preferSides, lineBoxesPx });

    check(deepEqual(res1, res2), 'bg.deterministic', 'sampleBlockColors is non-deterministic', ctx);
    check(isValidRgb(res1.bg), 'bg.valid-bg-rgb', `invalid bg RGB ${JSON.stringify(res1.bg)}`, { ...ctx, bg: res1.bg });
    check(isValidRgb(res1.fg), 'bg.valid-fg-rgb', `invalid fg RGB ${JSON.stringify(res1.fg)}`, { ...ctx, fg: res1.fg });
    check(typeof res1.dark === 'boolean' && typeof res1.confident === 'boolean', 'bg.boolean-flags', 'dark/confident must be boolean', ctx);
    check(typeof res1.bold === 'boolean' && typeof res1.inverted === 'boolean', 'bg.boolean-ink-flags', 'bold/inverted must be boolean', ctx);
    check(isFiniteNum(res1.inkRatio) && res1.inkRatio >= 0 && res1.inkRatio <= 1, 'bg.inkRatio-range', `inkRatio out of [0,1]: ${res1.inkRatio}`, { ...ctx, inkRatio: res1.inkRatio });
    check(/^rgb\(\d+,\d+,\d+\)$/.test(rgbCss(res1.bg)), 'bg.rgbCss-format', `invalid rgbCss ${rgbCss(res1.bg)}`, ctx);

    if (res1.splitBg) {
      check(isValidRgb(res1.splitBg.top) && isValidRgb(res1.splitBg.bottom), 'bg.splitBg-rgb', 'invalid splitBg colors', { ...ctx, splitBg: res1.splitBg });
      check(isFiniteNum(res1.splitBg.seamRatio) && res1.splitBg.seamRatio > 0 && res1.splitBg.seamRatio < 1, 'bg.splitBg-seam', `invalid seamRatio ${res1.splitBg.seamRatio}`, { ...ctx, splitBg: res1.splitBg });
    }

    if (uniformColor && placement === 'interior' && bw >= 10 && bh >= 10) {
      check(res1.confident === true, 'bg.uniform-confident', 'uniform interior box must be confident', { ...ctx, uniformColor, res: res1 });
      check(deepEqual(res1.bg, uniformColor), 'bg.uniform-exact-bg', `expected bg ${JSON.stringify(uniformColor)}, got ${JSON.stringify(res1.bg)}`, { ...ctx, uniformColor, got: res1.bg });
    }

    const cr = contrastRatio(res1.bg, res1.fg);
    if (res1.inverted) {
      const minInv = preferSides ? 3.4 : 3.0;
      check(cr >= minInv, 'bg.inverted-contrast', `inverted contrast ${cr.toFixed(3)} < ${minInv}`, { ...ctx, bg: res1.bg, fg: res1.fg, cr: +cr.toFixed(3) });
      check(relLuminance(res1.fg) > relLuminance(res1.bg), 'bg.inverted-polarity', 'inverted fg must be lighter than bg', { ...ctx, bg: res1.bg, fg: res1.fg });
    } else {
      check(
        cr >= 4.5,
        'bg.wcag-aa-contrast',
        `contrastRatio(${JSON.stringify(res1.bg)}, ${JSON.stringify(res1.fg)}) = ${cr.toFixed(3)} < 4.5`,
        { ...ctx, bg: res1.bg, fg: res1.fg, cr: +cr.toFixed(3) }
      );
    }
  });

  await runPart(violations, () => {
    const directBg = randomColor(rng, rng.bool(0.35) ? 'midgray' : 'any');
    const inkRes = sampleInkAndWeight(rgba, imgW, imgH, directBg, lineBoxesPx || [], { isLabel: preferSides });
    check(isValidRgb(inkRes.bg) && isValidRgb(inkRes.fg), 'bg.ink-valid-rgb', 'sampleInkAndWeight invalid RGB', { ...ctx, directBg, inkRes });
    check(isFiniteNum(inkRes.inkRatio) && inkRes.inkRatio >= 0 && inkRes.inkRatio <= 1, 'bg.ink-weight-range', `inkRatio out of [0,1]: ${inkRes.inkRatio}`, { ...ctx, inkRes });
    const inkCr = contrastRatio(inkRes.bg, inkRes.fg);
    if (inkRes.inverted) {
      const minInv = preferSides ? 3.4 : 3.0;
      check(inkCr >= minInv, 'bg.ink-inverted-contrast', `inverted ink contrast ${inkCr.toFixed(3)} < ${minInv}`, { ...ctx, directBg, inkRes, inkCr: +inkCr.toFixed(3) });
    } else {
      check(
        inkCr >= 4.5,
        'bg.ink-wcag-aa-contrast',
        `sampleInkAndWeight contrast ${inkCr.toFixed(3)} < 4.5 for bg=${JSON.stringify(inkRes.bg)} fg=${JSON.stringify(inkRes.fg)}`,
        { ...ctx, directBg, inkRes, inkCr: +inkCr.toFixed(3) }
      );
    }
  });

  await runPart(violations, () => {
    const r = createRng('background:p5-shadow', seed);
    const sImgW = r.int(160, 240);
    const sImgH = r.int(130, 200);
    const deltaL = r.int(50, 110);
    const brightL = r.int(228, 248);
    const darkL = brightL - deltaL;
    const tint = [r.int(-3, 3), r.int(-3, 2), r.int(-9, 0)];
    const dir = r.pick(['left-gutter', 'right-gutter', 'top-gutter', 'bottom-gutter', 'diag-tl', 'diag-br']);
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));

    const t0 = tint[0], t1 = tint[1], t2 = tint[2];
    const denX = Math.max(1, sImgW - 1);
    const denY = Math.max(1, sImgH - 1);
    const sRgba = new Uint8ClampedArray(sImgW * sImgH * 4);
    let colR = null, colG = null, colB = null;
    let rowR = null, rowG = null, rowB = null;
    if (dir === 'left-gutter' || dir === 'right-gutter') {
      colR = new Uint8Array(sImgW);
      colG = new Uint8Array(sImgW);
      colB = new Uint8Array(sImgW);
      const isLeft = dir === 'left-gutter';
      for (let x = 0; x < sImgW; x++) {
        const nx = x / denX;
        const l = darkL + deltaL * (isLeft ? nx : 1 - nx);
        colR[x] = clampByte(l + t0);
        colG[x] = clampByte(l + t1);
        colB[x] = clampByte(l + t2);
      }
      let idx = 0;
      for (let y = 0; y < sImgH; y++) {
        for (let x = 0; x < sImgW; x++) {
          const grain = r.int(-3, 3);
          sRgba[idx] = colR[x] + grain;
          sRgba[idx + 1] = colG[x] + grain;
          sRgba[idx + 2] = colB[x] + grain;
          sRgba[idx + 3] = 255;
          idx += 4;
        }
      }
    } else if (dir === 'top-gutter' || dir === 'bottom-gutter') {
      rowR = new Uint8Array(sImgH);
      rowG = new Uint8Array(sImgH);
      rowB = new Uint8Array(sImgH);
      const isTop = dir === 'top-gutter';
      let idx = 0;
      for (let y = 0; y < sImgH; y++) {
        const ny = y / denY;
        const l = darkL + deltaL * (isTop ? ny : 1 - ny);
        const pr = clampByte(l + t0);
        const pg = clampByte(l + t1);
        const pb = clampByte(l + t2);
        rowR[y] = pr;
        rowG[y] = pg;
        rowB[y] = pb;
        for (let x = 0; x < sImgW; x++) {
          const grain = r.int(-3, 3);
          sRgba[idx] = pr + grain;
          sRgba[idx + 1] = pg + grain;
          sRgba[idx + 2] = pb + grain;
          sRgba[idx + 3] = 255;
          idx += 4;
        }
      }
    } else {
      const isTl = dir === 'diag-tl';
      const nxTab = new Float64Array(sImgW);
      for (let x = 0; x < sImgW; x++) nxTab[x] = isTl ? (x / denX) : (1 - x / denX);
      let idx = 0;
      for (let y = 0; y < sImgH; y++) {
        const nyVal = isTl ? (y / denY) : (1 - y / denY);
        for (let x = 0; x < sImgW; x++) {
          const l = darkL + deltaL * ((nxTab[x] + nyVal) * 0.5);
          const pr = clampByte(l + t0);
          const pg = clampByte(l + t1);
          const pb = clampByte(l + t2);
          const grain = r.int(-3, 3);
          sRgba[idx] = pr + grain;
          sRgba[idx + 1] = pg + grain;
          sRgba[idx + 2] = pb + grain;
          sRgba[idx + 3] = 255;
          idx += 4;
        }
      }
    }

    const speckleRate = r.float(0.06, 0.13);
    const numSpeckles = Math.round((sImgW * sImgH * speckleRate) / 2.2);
    for (let k = 0; k < numSpeckles; k++) {
      const sx = r.int(0, sImgW - 1);
      const sy = r.int(0, sImgH - 1);
      const sw = r.bool(0.55) ? 2 : 1;
      const sh = r.bool(0.55) ? 2 : 1;
      const darken = r.int(30, 58);
      for (let dy = 0; dy < sh && sy + dy < sImgH; dy++) {
        for (let dx = 0; dx < sw && sx + dx < sImgW; dx++) {
          const idx = ((sy + dy) * sImgW + (sx + dx)) * 4;
          sRgba[idx] = Math.max(55, sRgba[idx] - darken);
          sRgba[idx + 1] = Math.max(55, sRgba[idx + 1] - darken);
          sRgba[idx + 2] = Math.max(55, sRgba[idx + 2] - darken);
        }
      }
    }

    const spanFracX = r.float(0.64, 0.78);
    const spanFracY = r.float(0.58, 0.74);
    const sbw = Math.min(sImgW - 22, Math.max(48, Math.round(sImgW * spanFracX)));
    const sbh = Math.min(sImgH - 22, Math.max(40, Math.round(sImgH * spanFracY)));
    let sbx, sby;
    if (dir === 'right-gutter' || dir === 'diag-br') {
      sbx = Math.max(10, sImgW - sbw - r.int(10, Math.max(10, Math.floor((sImgW - sbw) * 0.35))));
    } else {
      sbx = r.int(10, Math.max(10, Math.floor((sImgW - sbw) * 0.35)));
    }
    if (dir === 'bottom-gutter' || dir === 'diag-br') {
      sby = Math.max(10, sImgH - sbh - r.int(10, Math.max(10, Math.floor((sImgH - sbh) * 0.35))));
    } else {
      sby = r.int(10, Math.max(10, Math.floor((sImgH - sbh) * 0.35)));
    }
    const sBoxPx = { x: sbx, y: sby, w: sbw, h: sbh };

    let sumR = 0, sumG = 0, sumB = 0;
    const nPx = sbw * sbh;
    if (colR) {
      for (let x = sbx; x < sbx + sbw; x++) {
        sumR += colR[x]; sumG += colG[x]; sumB += colB[x];
      }
      sumR *= sbh; sumG *= sbh; sumB *= sbh;
    } else if (rowR) {
      for (let y = sby; y < sby + sbh; y++) {
        sumR += rowR[y]; sumG += rowG[y]; sumB += rowB[y];
      }
      sumR *= sbw; sumG *= sbw; sumB *= sbw;
    } else {
      const isTl = dir === 'diag-tl';
      for (let y = sby; y < sby + sbh; y++) {
        const nyVal = isTl ? (y / denY) : (1 - y / denY);
        for (let x = sbx; x < sbx + sbw; x++) {
          const nxVal = isTl ? (x / denX) : (1 - x / denX);
          const l = darkL + deltaL * ((nxVal + nyVal) * 0.5);
          sumR += clampByte(l + t0);
          sumG += clampByte(l + t1);
          sumB += clampByte(l + t2);
        }
      }
    }
    const trueBg = [Math.round(sumR / nPx), Math.round(sumG / nPx), Math.round(sumB / nPx)];

    const nLines = r.int(2, 4);
    const linePitch = Math.floor(sbh / nLines);
    const sLineBoxes = [];
    const inkCol = [r.int(18, 52), r.int(18, 52), r.int(20, 56)];
    for (let li = 0; li < nLines; li++) {
      const ly = sby + li * linePitch + 2;
      const lh = Math.max(8, linePitch - 4);
      if (ly + lh > sby + sbh) break;
      const lb = { x: sbx + 2, y: ly, w: Math.max(16, sbw - 4), h: lh };
      sLineBoxes.push(lb);
      const y0 = Math.floor(lb.y + lb.h * 0.18);
      const y1 = Math.ceil(lb.y + lb.h * 0.82);
      for (let y = y0; y < y1; y++) {
        for (let x = lb.x + 2; x < lb.x + lb.w - 2; x++) {
          if (((x + li * 3) % 4 === 0) || (y === Math.floor((y0 + y1) / 2) && x % 3 === 0)) {
            const idx = (y * sImgW + x) * 4;
            sRgba[idx] = inkCol[0];
            sRgba[idx + 1] = inkCol[1];
            sRgba[idx + 2] = inkCol[2];
          }
        }
      }
    }

    const sCtx = {
      stage: 'p5-shadow', seed, dir, deltaL, darkL, brightL,
      speckleRate: +speckleRate.toFixed(3), trueBg, sBoxPx,
    };

    const res1 = sampleBlockColors(sRgba, sImgW, sImgH, sBoxPx, { preferSides: false, lineBoxesPx: sLineBoxes });
    const res2 = sampleBlockColors(sRgba, sImgW, sImgH, sBoxPx, { preferSides: false, lineBoxesPx: sLineBoxes });
    check(deepEqual(res1, res2), 'bg.shadow-deterministic', 'sampleBlockColors non-deterministic on shadowed scan', sCtx);
    check(isValidRgb(res1.bg) && isValidRgb(res1.fg), 'bg.shadow-valid-rgb', 'invalid RGB on shadowed scan', { ...sCtx, res1 });

    const cr = contrastRatio(res1.bg, res1.fg);
    check(
      cr >= 4.5,
      'bg.shadow-wcag-aa',
      `shadowed scan contrast ${cr.toFixed(3)} < 4.5 (bg=${JSON.stringify(res1.bg)}, fg=${JSON.stringify(res1.fg)})`,
      { ...sCtx, bg: res1.bg, fg: res1.fg, cr: +cr.toFixed(3) }
    );
    check(
      res1.inverted === false && relLuminance(res1.fg) < relLuminance(res1.bg),
      'bg.shadow-polarity',
      `dark ink on shadowed paper inverted polarity (bg=${JSON.stringify(res1.bg)}, fg=${JSON.stringify(res1.fg)})`,
      { ...sCtx, bg: res1.bg, fg: res1.fg, inverted: res1.inverted }
    );

    const errR = Math.abs(res1.bg[0] - trueBg[0]);
    const errG = Math.abs(res1.bg[1] - trueBg[1]);
    const errB = Math.abs(res1.bg[2] - trueBg[2]);
    const mae = (errR + errG + errB) / 3;
    const maxErr = Math.max(errR, errG, errB);
    check(
      mae <= 20 && maxErr <= 26,
      'bg.shadow-local-bg-error',
      `shadowed scan local bg error too high: got ${JSON.stringify(res1.bg)} vs trueBg ${JSON.stringify(trueBg)} (MAE=${mae.toFixed(1)}, maxErr=${maxErr}, confident=${res1.confident})`,
      { ...sCtx, gotBg: res1.bg, mae: +mae.toFixed(2), maxErr, confident: res1.confident }
    );
  });

  await runPart(violations, () => {
    const preprocessForOcr = backgroundMod?.preprocessForOcr;
    check(
      typeof preprocessForOcr === 'function',
      'bg.preprocessForOcr-exported',
      'background.js does not export preprocessForOcr(rgba, w, h, opts?)',
      { seed }
    );

    const r = createRng('background:p6-preprocess', seed);
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const lumPercentiles = (buf, w, h) => {
      BG_LUM_HIST.fill(0);
      const n = w * h;
      for (let o = 0, end = n * 4; o < end; o += 4) {
        BG_LUM_HIST[(77 * buf[o] + 150 * buf[o + 1] + 29 * buf[o + 2] + 128) >> 8]++;
      }
      const p5 = histPercentile(BG_LUM_HIST, n, 0.05);
      const p95 = histPercentile(BG_LUM_HIST, n, 0.95);
      return { p5, p95, range: p95 - p5 };
    };
    const tileBgSpread = (buf, w, h) => {
      const cols = 4, rows = 4;
      let minP80 = 256;
      let maxP80 = -1;
      for (let ty = 0; ty < rows; ty++) {
        const y0 = Math.floor((ty * h) / rows), y1 = Math.floor(((ty + 1) * h) / rows);
        for (let tx = 0; tx < cols; tx++) {
          const x0 = Math.floor((tx * w) / cols), x1 = Math.floor(((tx + 1) * w) / cols);
          const count = (x1 - x0) * (y1 - y0);
          if (count <= 0) continue;
          BG_LUM_HIST.fill(0);
          for (let y = y0; y < y1; y++) {
            let o = (y * w + x0) * 4;
            const rowEnd = (y * w + x1) * 4;
            for (; o < rowEnd; o += 4) {
              BG_LUM_HIST[(77 * buf[o] + 150 * buf[o + 1] + 29 * buf[o + 2] + 128) >> 8]++;
            }
          }
          const p80 = histPercentile(BG_LUM_HIST, count, 0.80);
          if (p80 < minP80) minP80 = p80;
          if (p80 > maxP80) maxP80 = p80;
        }
      }
      return maxP80 >= 0 ? (maxP80 - minP80) : 0;
    };

    const pw = r.int(80, 120);
    const ph = r.int(64, 96);

    const paperL = r.int(168, 194);
    const fadedInkL = paperL - r.int(42, 66);
    const faded = new Uint8ClampedArray(pw * ph * 4);
    let fOff = 0;
    for (let y = 0; y < ph; y++) {
      const yMod = y % 9;
      const yStroke = yMod >= 2 && yMod <= 6;
      const yMid = yMod === 4;
      if (!yStroke) {
        for (let x = 0; x < pw; x++) {
          const v = paperL + r.int(-3, 3);
          faded[fOff] = v;
          faded[fOff + 1] = v - 2;
          faded[fOff + 2] = v - 6;
          faded[fOff + 3] = 255;
          fOff += 4;
        }
      } else {
        for (let x = 0; x < pw; x++) {
          const isStroke = x % 5 === 0 || (yMid && x % 3 === 0);
          const v = (isStroke ? fadedInkL : paperL) + r.int(-3, 3);
          faded[fOff] = v;
          faded[fOff + 1] = v - 2;
          faded[fOff + 2] = v - 6;
          faded[fOff + 3] = 255;
          fOff += 4;
        }
      }
    }
    const fadedSnap = new Uint8ClampedArray(faded);
    const fRes1 = preprocessForOcr(faded, pw, ph);
    const fRes2 = preprocessForOcr(faded, pw, ph);
    check(deepEqual(fRes1, fRes2), 'bg.preprocess-deterministic', 'preprocessForOcr not deterministic', { seed });
    check(deepEqual(faded, fadedSnap), 'bg.preprocess-no-mutate', 'preprocessForOcr mutated input buffer', { seed });
    check(
      fRes1 && fRes1.data instanceof Uint8ClampedArray && fRes1.data.length === faded.length &&
      fRes1.width === pw && fRes1.height === ph && typeof fRes1.applied === 'boolean' &&
      fRes1.metrics && isFiniteNum(fRes1.metrics.p5) && isFiniteNum(fRes1.metrics.p95) &&
      isFiniteNum(fRes1.metrics.dynamicRange) && isFiniteNum(fRes1.metrics.illumSpread),
      'bg.preprocess-shape',
      'preprocessForOcr returned invalid shape/metrics',
      { seed, metrics: fRes1?.metrics }
    );
    check(fRes1.applied === true, 'bg.preprocess-applied-faded', 'preprocessForOcr did not activate on faded low-contrast scan', { seed, paperL, fadedInkL, metrics: fRes1.metrics });
    const inPct = lumPercentiles(faded, pw, ph);
    const outPct = lumPercentiles(fRes1.data, pw, ph);
    check(
      outPct.range > inPct.range + 30,
      'bg.preprocess-boosts-contrast',
      `faded contrast barely changed: in=${inPct.range.toFixed(1)} -> out=${outPct.range.toFixed(1)}`,
      { seed, inRange: +inPct.range.toFixed(1), outRange: +outPct.range.toFixed(1) }
    );
    for (let i = 3; i < fRes1.data.length; i += 4) {
      check(fRes1.data[i] === 255, 'bg.preprocess-preserves-alpha', 'preprocessForOcr altered alpha channel', { seed, i, a: fRes1.data[i] });
    }

    const sDelta = r.int(72, 112);
    const sBright = r.int(232, 248);
    const horiz = r.bool(0.5);
    const shadowed = new Uint8ClampedArray(pw * ph * 4);
    const sU32 = new Uint32Array(shadowed.buffer);
    if (horiz) {
      const denom = Math.max(1, pw - 1);
      const rowPlain = new Uint32Array(pw);
      const rowStroke = new Uint32Array(pw);
      for (let x = 0; x < pw; x++) {
        const bgL = (sBright - sDelta) + sDelta * (x / denom);
        const bgLb = clampByte(bgL);
        const bgB = clampByte(bgL - 4);
        const cBg = packRgba32(bgLb, bgLb, bgB, 255);
        rowPlain[x] = cBg;
        if (x % 6 === 0) {
          const sl = Math.max(12, bgL - 95);
          const slb = clampByte(sl);
          rowStroke[x] = packRgba32(slb, slb, clampByte(sl - 4), 255);
        } else {
          rowStroke[x] = cBg;
        }
      }
      for (let y = 0; y < ph; y++) {
        const ym = y % 10;
        sU32.set(ym >= 2 && ym <= 6 ? rowStroke : rowPlain, y * pw);
      }
    } else {
      const denom = Math.max(1, ph - 1);
      for (let y = 0; y < ph; y++) {
        const bgL = (sBright - sDelta) + sDelta * (y / denom);
        const bgLb = clampByte(bgL);
        const cBg = packRgba32(bgLb, bgLb, clampByte(bgL - 4), 255);
        const rowStart = y * pw;
        sU32.fill(cBg, rowStart, rowStart + pw);
        const ym = y % 10;
        if (ym >= 2 && ym <= 6) {
          const sl = Math.max(12, bgL - 95);
          const slb = clampByte(sl);
          const cStroke = packRgba32(slb, slb, clampByte(sl - 4), 255);
          for (let x = 0; x < pw; x += 6) sU32[rowStart + x] = cStroke;
        }
      }
    }
    const sRes = preprocessForOcr(shadowed, pw, ph);
    const inSpread = tileBgSpread(shadowed, pw, ph);
    const outSpread = tileBgSpread(sRes.data, pw, ph);
    check(sRes.applied === true, 'bg.preprocess-applied-shadowed', 'preprocessForOcr did not activate on uneven gutter-shadowed scan', { seed, sDelta, inSpread: +inSpread.toFixed(1) });
    check(
      outSpread < inSpread * 0.75,
      'bg.preprocess-flattens-shadow',
      `shadow illumination spread not flattened: in=${inSpread.toFixed(1)} -> out=${outSpread.toFixed(1)}`,
      { seed, sDelta, inSpread: +inSpread.toFixed(1), outSpread: +outSpread.toFixed(1) }
    );

    const crisp = new Uint8ClampedArray(pw * ph * 4);
    let cOff = 0;
    for (let y = 0; y < ph; y++) {
      const ym = y % 9;
      const yStroke = ym >= 2 && ym <= 6;
      if (!yStroke) {
        for (let x = 0; x < pw; x++) {
          const v = r.int(248, 255);
          crisp[cOff] = v; crisp[cOff + 1] = v; crisp[cOff + 2] = v; crisp[cOff + 3] = 255;
          cOff += 4;
        }
      } else {
        for (let x = 0; x < pw; x++) {
          const v = x % 5 === 0 ? r.int(12, 24) : r.int(248, 255);
          crisp[cOff] = v; crisp[cOff + 1] = v; crisp[cOff + 2] = v; crisp[cOff + 3] = 255;
          cOff += 4;
        }
      }
    }
    const cRes = preprocessForOcr(crisp, pw, ph);
    check(cRes.applied === false, 'bg.preprocess-skips-crisp', `preprocessForOcr needlessly mutated crisp page`, { seed, metrics: cRes.metrics });
    check(deepEqual(cRes.data, crisp), 'bg.preprocess-crisp-passthrough', 'crisp page bytes altered when applied=false', { seed });

    const emptyRes = preprocessForOcr(new Uint8ClampedArray(0), 0, 0);
    check(emptyRes && emptyRes.applied === false, 'bg.preprocess-empty-safe', 'empty buffer preprocessForOcr failed', { seed });
  });

  await runPart(violations, () => {
    const r = createRng('background:p6-brushstroke', seed);
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const w = 148, h = 112;
    const outerPaper = [r.int(240, 252), r.int(238, 250), r.int(234, 248)];
    const darkPalette = r.pick([
      [r.int(16, 38), r.int(66, 94), r.int(80, 108)],
      [r.int(74, 102), r.int(18, 38), r.int(68, 98)],
      [r.int(24, 46), r.int(34, 58), r.int(72, 102)],
    ]);
    const buf = makeSolidBuf(w, h, outerPaper);

    const box = { x: 20, y: 26, w: 108, h: 60 };
    const topWaves = new Int16Array(w);
    const botWaves = new Int16Array(w);
    for (let x = 0; x < w; x++) {
      topWaves[x] = box.y - 2 + Math.round(6 * Math.sin(x * 0.21 + seed));
      botWaves[x] = box.y + box.h + 2 + Math.round(6 * Math.cos(x * 0.17 + seed));
    }
    const dp0 = darkPalette[0], dp1 = darkPalette[1], dp2 = darkPalette[2];
    for (let y = 0; y < h; y++) {
      const leftWave = Math.max(0, box.x - 2 + Math.round(6 * Math.sin(y * 0.28 + seed)));
      const rightWave = Math.min(w - 1, box.x + box.w + 2 + Math.round(6 * Math.cos(y * 0.24 + seed)));
      const rowOff = y * w;
      for (let x = leftWave; x <= rightWave; x++) {
        if (y >= topWaves[x] && y <= botWaves[x]) {
          const tex = r.int(-14, 14);
          const o = (rowOff + x) * 4;
          buf[o] = dp0 + tex;
          buf[o + 1] = dp1 + tex;
          buf[o + 2] = dp2 + tex;
        }
      }
    }

    const lb = { x: box.x + 8, y: box.y + 10, w: box.w - 16, h: box.h - 20 };
    for (let y = lb.y + 3; y < lb.y + lb.h - 3; y++) {
      for (let x = lb.x + 2; x < lb.x + lb.w - 2; x++) {
        if (x % 5 === 0 || (y === lb.y + Math.floor(lb.h / 2) && x % 4 === 0)) {
          const o = (y * w + x) * 4;
          buf[o] = 250; buf[o + 1] = 250; buf[o + 2] = 248;
        }
      }
    }

    const preferSides = r.bool(0.5);
    const res = sampleBlockColors(buf, w, h, box, { preferSides, lineBoxesPx: [lb] });
    const cr = contrastRatio(res.bg, res.fg);
    const ctx = { stage: 'p6-brushstroke', seed, darkPalette, preferSides, got: res, cr: +cr.toFixed(2) };
    check(res.confident === true, 'bg.brushstroke-confident', `textured dark brushstroke fell back to confident=false (bg=${JSON.stringify(res.bg)})`, ctx);
    check(res.dark === true && relLuminance(res.bg) < 0.22, 'bg.brushstroke-dark-bg', `textured dark brushstroke punched bright bg=${JSON.stringify(res.bg)} instead of recovering dark interior`, ctx);
    check(cr >= 4.5 && relLuminance(res.fg) > relLuminance(res.bg), 'bg.brushstroke-wcag-white-ink', `textured dark brushstroke failed WCAG >= 4.5 or white-ink polarity`, ctx);

    const tile = r.pick([2, 3, 4]);
    const cb = makeCheckerboardBuf(w, h, tile, 16, 240, 0);
    const cbRes = sampleBlockColors(cb, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
    check(cbRes.confident === false, 'bg.checkerboard-still-unconfident', `chaotic checkerboard falsely marked confident=true (bg=${JSON.stringify(cbRes.bg)})`, { seed, tile, cbRes });

    const cA = [25 + r.int(-5, 5), 55 + r.int(-5, 5), 175 + r.int(-5, 5)];
    const cB = [240 + r.int(-5, 5), 195 + r.int(-5, 5), 45 + r.int(-5, 5)];
    const horizGrad = r.bool(0.5);
    const pg = makeLinearGradientBuf(w, h, cA, cB, horizGrad);
    const pgRes = sampleBlockColors(pg, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
    check(pgRes.confident === false, 'bg.photogradient-still-unconfident', `high-chroma photo-gradient falsely marked confident=true (bg=${JSON.stringify(pgRes.bg)})`, { seed, horizGrad, pgRes });
  });

  await runPart(violations, () => {
    const r = createRng('background:p6-thin-ink', seed);
    const w = 130, h = 76;
    const paper = [r.int(242, 254), r.int(240, 252), r.int(236, 250)];
    const buf = makeSolidBuf(w, h, paper);
    const box = { x: 14, y: 14, w: 102, h: 48 };
    const lb = { x: 18, y: 20, w: 94, h: 36 };

    for (let y = lb.y + 4; y < lb.y + lb.h - 4; y++) {
      for (let x = lb.x + 2; x < lb.x + lb.w - 2; x++) {
        const mod = x % 6;
        if (mod === 0 || mod === 1) {
          const base = mod === 0 ? r.int(94, 108) : r.int(106, 118);
          const o = (y * w + x) * 4;
          buf[o] = base + r.int(-3, 3);
          buf[o + 1] = base + r.int(-3, 3);
          buf[o + 2] = base + r.int(-3, 3);
        }
      }
    }

    const res = sampleBlockColors(buf, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
    const fgLuma = 0.299 * res.fg[0] + 0.587 * res.fg[1] + 0.114 * res.fg[2];
    const cr = contrastRatio(res.bg, res.fg);
    const ctx = { stage: 'p6-thin-ink', seed, paper, got: res, fgLuma: +fgLuma.toFixed(1), cr: +cr.toFixed(2) };
    check(res.inverted === false && cr >= 4.5, 'bg.thin-ink-wcag', 'thin-stroke scan failed WCAG >= 4.5 or inverted', ctx);
    check(fgLuma <= 70, 'bg.thin-ink-crisp-dark', `thin-stroke neutral ink stayed washed-out gray fg=${JSON.stringify(res.fg)} (luma=${fgLuma.toFixed(1)} > 70)`, ctx);

    const colorBuf = makeSolidBuf(w, h, paper);
    const coloredInk = r.bool(0.5) ? [22, 54, 168] : [156, 22, 34];
    for (let y = lb.y + 4; y < lb.y + lb.h - 4; y++) {
      for (let x = lb.x + 2; x < lb.x + lb.w - 2; x++) {
        if (x % 4 === 0) {
          const o = (y * w + x) * 4;
          colorBuf[o] = coloredInk[0]; colorBuf[o + 1] = coloredInk[1]; colorBuf[o + 2] = coloredInk[2];
        }
      }
    }
    const cRes = sampleBlockColors(colorBuf, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
    const fgChroma = Math.max(...cRes.fg) - Math.min(...cRes.fg);
    check(fgChroma >= 45 && contrastRatio(cRes.bg, cRes.fg) >= 4.5, 'bg.thin-ink-preserves-chromatic-hue', `chromatic ink ${JSON.stringify(coloredInk)} lost hue -> fg=${JSON.stringify(cRes.fg)}`, { seed, coloredInk, gotFg: cRes.fg });
  });

  await runPart(violations, async () => {
    const r = createRng('bg:p8-tall-cover', seed);
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const rgbLumLocal = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2];
    const colDist = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

    const boxH = r.int(65, 100);
    const boxW = r.int(164, 212);
    const padX = 24;
    const padY = 20;
    const w = boxW + padX * 2;
    const h = boxH + padY * 2;
    const box = { x: padX, y: padY, w: boxW, h: boxH };
    const lb = { x: box.x + 10, y: box.y + 10, w: box.w - 20, h: box.h - 20 };

    const midToneCover = r.pick([
      [r.int(34, 58), r.int(126, 152), r.int(134, 160)],
      [r.int(84, 112), r.int(102, 128), r.int(122, 148)],
      [r.int(162, 190), r.int(68, 94), r.int(96, 122)],
      [r.int(44, 68), r.int(126, 152), r.int(86, 112)],
    ]);
    const deepToneCover = r.pick([
      [r.int(18, 36), r.int(76, 102), r.int(88, 114)],
      [r.int(114, 142), r.int(32, 52), r.int(58, 80)],
      [r.int(48, 70), r.int(58, 82), r.int(78, 104)],
    ]);

    const white32 = packRgba32(250, 250, 248, 255);
    const paintWhiteDisplayStrokes = (buf) => {
      const u32 = new Uint32Array(buf.buffer);
      const midY = lb.y + Math.floor(lb.h / 2);
      const xStart = lb.x + 4;
      const xEnd = lb.x + lb.w - 4;
      const firstX5 = xStart + ((5 - (xStart % 5)) % 5);
      for (let y = lb.y + 4; y < lb.y + lb.h - 4; y++) {
        const rowOff = y * w;
        if (Math.abs(y - midY) <= 2) {
          for (let x = xStart; x < xEnd; x++) {
            if (x % 5 === 0 || x % 3 === 0) u32[rowOff + x] = white32;
          }
        } else {
          for (let x = firstX5; x < xEnd; x += 5) u32[rowOff + x] = white32;
        }
      }
    };

    const bandBuf = new Uint8ClampedArray(w * h * 4);
    const topStrip = [r.int(232, 246), r.int(226, 240), r.int(214, 230)];
    const botStrip = [r.int(196, 218), r.int(142, 168), r.int(92, 118)];
    let bOff = 0;
    for (let y = 0; y < h; y++) {
      const c = y < box.y + 1 ? topStrip : (y >= box.y + box.h - 1 ? botStrip : midToneCover);
      const c0 = c[0], c1 = c[1], c2 = c[2];
      for (let x = 0; x < w; x++) {
        const tex = r.int(-8, 8);
        bandBuf[bOff] = c0 + tex;
        bandBuf[bOff + 1] = c1 + tex;
        bandBuf[bOff + 2] = c2 + tex;
        bandBuf[bOff + 3] = 255;
        bOff += 4;
      }
    }
    paintWhiteDisplayStrokes(bandBuf);

    await runPart(violations, () => {
      const bandRes = sampleBlockColors(bandBuf, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
      const bandCr = contrastRatio(bandRes.bg, bandRes.fg);
      const bandLum = +rgbLumLocal(bandRes.bg).toFixed(1);
      const bandCtx = {
        stage: 'p8-tall-cover:band', seed, boxH, boxW, midToneCover,
        coverLum: +rgbLumLocal(midToneCover).toFixed(1), got: bandRes, bandLum, cr: +bandCr.toFixed(2),
      };
      check(bandRes.confident === true, 'bg.p8-tall-cover-band-confident', `tall (${boxH}px) mid-tone cover headline fell back to confident=false (bg=${JSON.stringify(bandRes.bg)})`, bandCtx);
      check(colDist(bandRes.bg, [252, 251, 248]) > 40 && bandLum < 155, 'bg.p8-tall-cover-band-not-white-fallback', `tall mid-tone cover punched near-white fallback bg=${JSON.stringify(bandRes.bg)}`, bandCtx);
      check(bandCr >= 4.5 && relLuminance(bandRes.fg) > relLuminance(bandRes.bg), 'bg.p8-tall-cover-band-wcag-white-ink', `tall mid-tone cover failed WCAG >= 4.5 or light-ink polarity (cr=${bandCr.toFixed(2)})`, bandCtx);
    });

    const raggedCover = r.bool(0.7) ? midToneCover : deepToneCover;
    const ragBuf = makeSolidBuf(w, h, [r.int(240, 252), r.int(238, 250), r.int(234, 246)]);
    const ragTopWaves = new Int16Array(w);
    const ragBotWaves = new Int16Array(w);
    for (let x = 0; x < w; x++) {
      ragTopWaves[x] = box.y - 2 + Math.round(6 * Math.sin(x * 0.19 + seed));
      ragBotWaves[x] = box.y + box.h + 2 + Math.round(6 * Math.cos(x * 0.15 + seed));
    }
    const rc0 = raggedCover[0], rc1 = raggedCover[1], rc2 = raggedCover[2];
    for (let y = 0; y < h; y++) {
      const leftWave = Math.max(0, box.x - 2 + Math.round(6 * Math.sin(y * 0.23 + seed)));
      const rightWave = Math.min(w - 1, box.x + box.w + 2 + Math.round(6 * Math.cos(y * 0.21 + seed)));
      const rowOff = y * w;
      for (let x = leftWave; x <= rightWave; x++) {
        if (y >= ragTopWaves[x] && y <= ragBotWaves[x]) {
          const tex = r.int(-12, 12);
          const o = (rowOff + x) * 4;
          ragBuf[o] = rc0 + tex;
          ragBuf[o + 1] = rc1 + tex;
          ragBuf[o + 2] = rc2 + tex;
        }
      }
    }
    paintWhiteDisplayStrokes(ragBuf);

    await runPart(violations, () => {
      const ragRes = sampleBlockColors(ragBuf, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
      const ragCr = contrastRatio(ragRes.bg, ragRes.fg);
      const ragLum = +rgbLumLocal(ragRes.bg).toFixed(1);
      const ragCtx = {
        stage: 'p8-tall-cover:ragged', seed, boxH, boxW, raggedCover,
        coverLum: +rgbLumLocal(raggedCover).toFixed(1), got: ragRes, ragLum, cr: +ragCr.toFixed(2),
      };
      check(ragRes.confident === true, 'bg.p8-tall-cover-interior-confident', `tall (${boxH}px) textured cover headline (lum=${ragCtx.coverLum}) fell back to confident=false`, ragCtx);
      check(colDist(ragRes.bg, [252, 251, 248]) > 40 && ragLum < 155, 'bg.p8-tall-cover-interior-not-white-fallback', `tall textured cover punched near-white fallback bg=${JSON.stringify(ragRes.bg)}`, ragCtx);
      check(ragCr >= 4.5 && relLuminance(ragRes.fg) > relLuminance(ragRes.bg), 'bg.p8-tall-cover-interior-wcag-white-ink', `tall textured cover failed WCAG >= 4.5 or light-ink polarity (cr=${ragCr.toFixed(2)})`, ragCtx);
    });

    await runPart(violations, () => {
      const tile = r.pick([2, 3, 4]);
      const cb = makeCheckerboardBuf(w, h, tile, 16, 240, 0);
      const cbRes = sampleBlockColors(cb, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
      check(cbRes.confident === false, 'bg.p8-tall-checkerboard-unconfident', `tall (${boxH}px) chaotic checkerboard falsely marked confident=true (bg=${JSON.stringify(cbRes.bg)})`, { seed, boxH, tile, cbRes });

      const cA = [25 + r.int(-5, 5), 55 + r.int(-5, 5), 175 + r.int(-5, 5)];
      const cB = [240 + r.int(-5, 5), 195 + r.int(-5, 5), 45 + r.int(-5, 5)];
      const horizGrad = r.bool(0.5);
      const pg = makeLinearGradientBuf(w, h, cA, cB, horizGrad);
      const pgRes = sampleBlockColors(pg, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
      check(pgRes.confident === false, 'bg.p8-tall-photogradient-unconfident', `tall (${boxH}px) bright photo-gradient falsely marked confident=true (bg=${JSON.stringify(pgRes.bg)})`, { seed, boxH, horizGrad, pgRes });
    });
  });

  await runPart(violations, async () => {
    const r = createRng('bg:p8-split-overhang', seed);
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const colDist = (a, b) => Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));

    const w = r.int(156, 212);
    const h = r.int(36, 52);
    const boxW = r.int(92, w - 44);
    const boxX = Math.floor((w - boxW) / 2);
    const targetRatio = r.float(0.74, 0.86);
    const topRows = Math.min(h - 4, Math.max(Math.round(h * 0.72), Math.round(h * targetRatio)));
    const paperCol = [r.int(244, 255), r.int(242, 255), r.int(238, 254)];
    const topCol = r.pick([
      (() => { const g = r.int(136, 164); return [g, g + r.int(-2, 2), g + r.int(-2, 2)]; })(),
      (() => { const g = r.int(72, 118); return [g, g + r.int(-3, 3), g + r.int(-3, 3)]; })(),
      [r.int(116, 144), r.int(126, 152), r.int(142, 164)],
    ]);
    const aaAlpha = r.float(0.35, 0.65);
    const aaCol = [
      clampByte(topCol[0] * (1 - aaAlpha) + paperCol[0] * aaAlpha),
      clampByte(topCol[1] * (1 - aaAlpha) + paperCol[1] * aaAlpha),
      clampByte(topCol[2] * (1 - aaAlpha) + paperCol[2] * aaAlpha),
    ];

    const buf = makeSolidBuf(w, h, paperCol);
    const bufU32 = new Uint32Array(buf.buffer);
    bufU32.fill(packRgba32(topCol[0], topCol[1], topCol[2], 255), 0, topRows * w);
    bufU32.fill(packRgba32(aaCol[0], aaCol[1], aaCol[2], 255), topRows * w, (topRows + 1) * w);
    const inkY0 = 3;
    const inkY1 = Math.max(inkY0 + 6, topRows - 3);
    const inkMid = Math.floor((inkY0 + inkY1) / 2);
    for (let y = inkY0; y < inkY1; y++) {
      for (let x = boxX + 4; x < boxX + boxW - 4; x++) {
        if (x % 4 === 0 || (y === inkMid && x % 2 === 0)) {
          const o = (y * w + x) * 4;
          buf[o] = 250; buf[o + 1] = 250; buf[o + 2] = 248;
        }
      }
    }

    const box = { x: boxX, y: 0, w: boxW, h };
    const lb = { x: boxX + 2, y: 2, w: boxW - 4, h: h - 4 };
    const res1 = sampleBlockColors(buf, w, h, box, { preferSides: true, lineBoxesPx: [lb] });
    const res2 = sampleBlockColors(buf, w, h, box, { preferSides: true, lineBoxesPx: [lb] });
    const ctx = {
      stage: 'p8-split-overhang', seed, w, h, topRows,
      expectedRatio: +(topRows / h).toFixed(3), topCol, aaCol, paperCol, got: res1,
    };

    check(deepEqual(res1, res2), 'bg.p8-split-top-deterministic', 'sampleBlockColors top-text overhang banner not deterministic', ctx);
    check(Boolean(res1.splitBg), 'bg.p8-split-top-detected', `top-text overhang banner (ratio=${ctx.expectedRatio}, 1-px AA seam) failed to detect splitBg`, ctx);
    check(
      res1.splitBg.textRegion === 'top',
      'bg.p8-split-top-textRegion',
      `expected splitBg.textRegion="top", got ${JSON.stringify(res1.splitBg)}`,
      ctx
    );
    check(
      res1.splitBg.seamRatio >= 0.70 && res1.splitBg.seamRatio <= 0.90 && Math.abs(res1.splitBg.seamRatio - topRows / h) <= 0.06,
      'bg.p8-split-top-seamRatio',
      `seamRatio ${res1.splitBg.seamRatio} drifted from expected ${ctx.expectedRatio}`,
      ctx
    );
    check(
      colDist(res1.splitBg.bottom, paperCol) <= 12 && res1.splitBg.bottom.every((v) => v >= 235),
      'bg.p8-split-top-overhang-matches-paper',
      `overhang splitBg.bottom=${JSON.stringify(res1.splitBg.bottom)} drifted from paper ${JSON.stringify(paperCol)}`,
      ctx
    );
    const crTop = contrastRatio(res1.splitBg.top, res1.fg);
    check(
      crTop >= 3.4 && relLuminance(res1.fg) > relLuminance(res1.splitBg.top),
      'bg.p8-split-top-contrast',
      `top banner contrast ${crTop.toFixed(2)} < 3.4 or wrong ink polarity (top=${JSON.stringify(res1.splitBg.top)}, fg=${JSON.stringify(res1.fg)})`,
      { ...ctx, crTop: +crTop.toFixed(2) }
    );
    check(
      deepEqual(res1.bg, res1.splitBg.top),
      'bg.p8-split-top-bg-synced',
      `active res.bg=${JSON.stringify(res1.bg)} not synced with splitBg.top=${JSON.stringify(res1.splitBg.top)}`,
      ctx
    );

    await runPart(violations, () => {
      const bh = r.int(30, 44);
      const bTopRows = Math.max(5, Math.round(bh * r.float(0.24, 0.42)));
      const bBuf = makeSolidBuf(w, bh, paperCol);
      new Uint32Array(bBuf.buffer).fill(packRgba32(topCol[0], topCol[1], topCol[2], 255), 0, bTopRows * w);
      for (let y = bTopRows + 3; y < bh - 3; y++) {
        for (let x = boxX + 4; x < boxX + boxW - 4; x++) {
          if (x % 5 === 0) {
            const o = (y * w + x) * 4;
            bBuf[o] = 28; bBuf[o + 1] = 28; bBuf[o + 2] = 32;
          }
        }
      }
      const bRes = sampleBlockColors(bBuf, w, bh, { x: boxX, y: 0, w: boxW, h: bh }, {
        preferSides: true,
        lineBoxesPx: [{ x: boxX + 2, y: 2, w: boxW - 4, h: bh - 4 }],
      });
      const bCtx = { stage: 'p8-split-bottom-guard', seed, bh, bTopRows, got: bRes };
      check(Boolean(bRes.splitBg), 'bg.p8-split-bottom-detected', 'bottom-text split banner failed to detect splitBg', bCtx);
      check(bRes.splitBg.textRegion === 'bottom', 'bg.p8-split-bottom-textRegion', `expected textRegion="bottom", got ${JSON.stringify(bRes.splitBg)}`, bCtx);
      check(contrastRatio(bRes.splitBg.bottom, bRes.fg) >= 4.5, 'bg.p8-split-bottom-wcag', 'bottom-text split banner contrast < 4.5', bCtx);
    });

    await runPart(violations, () => {
      const gBuf = makeLinearGradientBuf(w, h, topCol, paperCol, false);
      const gRes = sampleBlockColors(gBuf, w, h, box, { preferSides: true, lineBoxesPx: [lb] });
      check(!gRes.splitBg, 'bg.p8-split-gradient-rejected', `smooth vertical gradient falsely triggered splitBg=${JSON.stringify(gRes.splitBg)}`, { seed, topCol, paperCol, splitBg: gRes.splitBg });
    });
  });

  await runPart(violations, async () => {
    const r = createRng('background:core-migration', seed);

    await runPart(violations, () => {
      const barCol = [r.int(22, 46), r.int(22, 46), r.int(24, 50)];
      const bar = makeSolidBuf(80, 50, [255, 255, 255]);
      new Uint32Array(bar.buffer).fill(packRgba32(barCol[0], barCol[1], barCol[2], 255), 16 * 80, 34 * 80);
      const barRes = sampleBlockColors(bar, 80, 50, { x: 20, y: 15, w: 40, h: 20 }, { preferSides: true });
      check(
        barRes.dark === true && barRes.confident === true && deepEqual(barRes.bg, barCol) && barRes.fg[0] > 220,
        'bg.thin-dark-bar-preferSides',
        `thin dark bar preferSides failed: got ${JSON.stringify(barRes)}, expected bg=${JSON.stringify(barCol)}`,
        { seed, barCol, barRes }
      );
    });

    await runPart(violations, () => {
      const w = 100, h = 60;
      const navyInk = [r.int(24, 38), r.int(48, 60), r.int(86, 108)];
      const img = makeSolidBuf(w, h, [248, 247, 244]);
      for (let y = 20; y < 38; y++) {
        for (let x = 14; x < 86; x++) {
          if (x % 5 < 2) {
            const i = (y * w + x) * 4;
            img[i] = navyInk[0]; img[i + 1] = navyInk[1]; img[i + 2] = navyInk[2];
          }
        }
      }
      const res = sampleBlockColors(img, w, h, { x: 10, y: 16, w: 80, h: 26 }, {
        lineBoxesPx: [{ x: 12, y: 18, w: 76, h: 22 }],
      });
      check(
        res.confident === true && res.bold === true && res.fg[2] > res.fg[0] + 25 && contrastRatio(res.bg, res.fg) >= 4.5,
        'bg.ink-40pct-bold-hue',
        `40% slate-navy ink check failed: ${JSON.stringify(res)}`,
        { seed, navyInk, res }
      );

      const lightImg = makeSolidBuf(w, h, [252, 252, 250]);
      for (let y = 20; y < 38; y++) {
        for (let x = 14; x < 86; x++) {
          if (x % 6 === 0) {
            const i = (y * w + x) * 4;
            lightImg[i] = 40; lightImg[i + 1] = 40; lightImg[i + 2] = 44;
          }
        }
      }
      const lightInk = sampleInkAndWeight(lightImg, w, h, [252, 252, 250], [{ x: 12, y: 18, w: 76, h: 22 }]);
      check(lightInk.bold === false, 'bg.ink-16pct-nonbold', `16% regular stroke misclassified as bold (inkRatio=${lightInk.inkRatio})`, { seed, lightInk });
    });

    await runPart(violations, () => {
      const gw = 120, gh = 60;
      const gVal = r.int(148, 158);
      const panelCol = [gVal, gVal + 2, gVal + 4];
      const grayPanel = makeSolidBuf(gw, gh, panelCol);
      for (let y = 20; y < 40; y++) {
        for (let x = 16; x < 104; x++) {
          if (x % 4 === 0) {
            const i = (y * gw + x) * 4;
            grayPanel[i] = 248; grayPanel[i + 1] = 249; grayPanel[i + 2] = 248;
          }
        }
      }
      const invRes = sampleBlockColors(grayPanel, gw, gh, { x: 12, y: 16, w: 96, h: 28 }, {
        preferSides: true,
        lineBoxesPx: [{ x: 14, y: 18, w: 92, h: 24 }],
      });
      check(
        invRes.inverted === true && invRes.fg[0] > 238 && invRes.bg[0] < panelCol[0] && contrastRatio(invRes.bg, invRes.fg) >= 3.4,
        'bg.midgray-inverted-darken',
        `white-on-mid-gray did not preserve white ink and darken bg: panel=${JSON.stringify(panelCol)} got=${JSON.stringify(invRes)}`,
        { seed, panelCol, invRes }
      );

      const w = 140, h = 60;
      const hiVal = r.int(162, 178);
      const hiImg = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const inBar = x >= 14 && x < 126 && y >= 22 && y < 38;
          const isInk = inBar && y >= 24 && y < 36 && (x % 5 === 0);
          const v = isInk ? 30 : (inBar ? hiVal : 255);
          hiImg[i] = v; hiImg[i + 1] = v; hiImg[i + 2] = v; hiImg[i + 3] = 255;
        }
      }
      const hiRes = sampleBlockColors(hiImg, w, h, { x: 12, y: 20, w: 116, h: 20 }, {
        lineBoxesPx: [{ x: 14, y: 21, w: 112, h: 18 }],
      });
      check(
        hiRes.bg[0] >= hiVal - 22 && hiRes.bg[0] <= hiVal + 22 && hiRes.fg[0] < 65,
        'bg.tight-highlight-bar-recovery',
        `tight gray highlight bar (v=${hiVal}) failed recovery: ${JSON.stringify(hiRes)}`,
        { seed, hiVal, hiRes }
      );
    });

    await runPart(violations, () => {
      const bodyInk = +r.float(0.28, 0.34).toFixed(3);
      const weighted = harmonizeBlockWeights([
        { id: 1, kind: 'prose', source: 'ocr', tier: 0, text: 'A'.repeat(240), lines: [{}, {}, {}, {}], bold: false, bg: { inkRatio: bodyInk } },
        { id: 2, kind: 'prose', source: 'ocr', tier: 0, text: 'B'.repeat(240), lines: [{}, {}, {}, {}], bold: false, bg: { inkRatio: +(bodyInk + 0.06).toFixed(3) } },
        { id: 3, kind: 'prose', source: 'ocr', tier: 0, text: 'Short bold subheading', lines: [{}], bold: false, bg: { inkRatio: +(bodyInk + 0.11).toFixed(3) } },
        { id: 4, kind: 'prose', source: 'ocr', tier: 0, text: 'Que faire quand vous stagnez ?', lines: [{}], bold: false, bg: { inkRatio: +Math.max(0.42, bodyInk * 1.28).toFixed(3) } },
        { id: 5, kind: 'prose', source: 'ocr', tier: 0, text: 'Regular single body line.', lines: [{}], bold: false, bg: { inkRatio: +(bodyInk + 0.01).toFixed(3) } },
      ]);
      check(
        weighted[0].bold === false && weighted[1].bold === false && weighted[2].bold === true && weighted[3].bold === true && weighted[4].bold === false,
        'bg.relative-boldness-harmonization',
        `relative boldness harmonization mismatch: ${JSON.stringify(weighted.map((b) => ({ id: b.id, bold: b.bold, ink: b.bg.inkRatio })))}`,
        { seed, bodyInk, bolds: weighted.map((b) => b.bold) }
      );
    });
  });

  await runPart(violations, () => {
    const buf369 = getSeed369CheckerboardBuf();
    const res369 = sampleBlockColors(buf369, SEED369_W, SEED369_H, SEED369_BOX, {
      preferSides: false,
      lineBoxesPx: [SEED369_LB],
    });
    check(
      res369.confident === false,
      'bg.seed369-checkerboard-regression',
      `exact seed-369 checkerboard (box=24,20,205x100, tile=2) falsely marked confident=true (bg=${JSON.stringify(res369.bg)})`,
      { seed, box: SEED369_BOX, tile: 2, res369 }
    );
    check(
      isValidRgb(res369.bg) && isValidRgb(res369.fg) && contrastRatio(res369.bg, res369.fg) >= 4.5,
      'bg.seed369-checkerboard-fallback-wcag',
      `exact seed-369 checkerboard fallback failed WCAG >= 4.5`,
      { seed, res369 }
    );

    const r = createRng('bg:p8-periodic-aliasing', seed);
    const tileConfigs = [
      { tile: 2, minH: 48, maxH: 120, minMult: 12, maxMult: 30 },
      { tile: 3, minH: 60, maxH: 156, minMult: 10, maxMult: 26 },
      { tile: 4, minH: 72, maxH: 192, minMult: 9, maxMult: 24 },
    ];
    for (const cfg of tileConfigs) {
      const period = cfg.tile * 2;
      const sumLo = 80 * period - 16;
      const sumHi = 80 * (period + 1) - 17;
      const boxH = r.bool(0.5) ? r.int(cfg.minMult, cfg.maxMult) * period : r.int(cfg.minH, cfg.maxH);
      const boxW = r.int(sumLo - boxH, sumHi - boxH);
      const padX = 4 + r.int(2, 4) * period;
      const padY = 4 + r.int(2, 3) * period;
      const imgW2 = padX + boxW + padX;
      const imgH2 = padY + boxH + padY;
      const box = { x: padX, y: padY, w: boxW, h: boxH };
      const lb = { x: box.x + 10, y: box.y + 10, w: box.w - 20, h: box.h - 20 };
      const x0 = box.x - 4;
      const y0 = box.y - 4;
      const perim = 2 * ((box.w + 8) + (box.h + 8));
      check(
        x0 % period === 0 && y0 % period === 0 && Math.floor(perim / 160) === period,
        'bg.p8-periodic-aliasing-geometry',
        `periodic aliasing geometry misconfigured for tile=${cfg.tile}: x0=${x0}, y0=${y0}, perim=${perim}`,
        { seed, tile: cfg.tile, period, x0, y0, perim, box }
      );
      const phase = r.int(0, 1);
      const darkV = r.int(12, 32);
      const lightV = r.int(224, 248);
      const preferSides = r.bool(0.25);
      const cbBuf = makeCheckerboardBuf(imgW2, imgH2, cfg.tile, darkV, lightV, phase);
      const cbRes = sampleBlockColors(cbBuf, imgW2, imgH2, box, { preferSides, lineBoxesPx: [lb] });
      check(
        cbRes.confident === false,
        'bg.p8-periodic-checkerboard-unconfident',
        `periodic aligned checkerboard (tile=${cfg.tile}, period=${period}, box=${box.x},${box.y},${box.w}x${box.h}, perim=${perim}) falsely marked confident=true (bg=${JSON.stringify(cbRes.bg)})`,
        { seed, tile: cfg.tile, period, phase, preferSides, x0, y0, perim, box, cbRes }
      );
      check(
        isValidRgb(cbRes.bg) && isValidRgb(cbRes.fg) && contrastRatio(cbRes.bg, cbRes.fg) >= 4.5,
        'bg.p8-periodic-checkerboard-fallback-wcag',
        `periodic aligned checkerboard (tile=${cfg.tile}) fallback failed WCAG >= 4.5`,
        { seed, tile: cfg.tile, cbRes }
      );
    }
  });

  await runPart(violations, () => {
    const preprocessForLayout = backgroundMod.preprocessForLayout;
    check(
      typeof preprocessForLayout === 'function',
      'bg.heron-preprocess-exported',
      'background.js does not export preprocessForLayout',
      { seed }
    );

    const refBilinearLayout = (rgba, imgW, imgH, opts) => {
      const sizeObj = opts?.size && typeof opts.size === 'object' ? opts.size : null;
      const targetW = opts?.targetW ?? sizeObj?.width ?? 640;
      const targetH = opts?.targetH ?? sizeObj?.height ?? 640;
      const dtype = opts?.dtype === 'uint8' ? 'uint8' : 'float32';
      const doRescale = opts?.doRescale !== undefined
        ? Boolean(opts.doRescale)
        : (opts?.do_rescale !== undefined ? Boolean(opts.do_rescale) : true);
      const rescaleFactor = opts?.rescaleFactor ?? opts?.rescale_factor ?? (1 / 255);
      const doNormalize = opts?.doNormalize !== undefined
        ? Boolean(opts.doNormalize)
        : Boolean(opts?.do_normalize);
      const mean = opts?.mean ?? opts?.image_mean ?? [0.485, 0.456, 0.406];
      const std = opts?.std ?? opts?.image_std ?? [0.229, 0.224, 0.225];
      const planeSize = targetW * targetH;
      const rawRgb = new Float64Array(planeSize * 3);
      const out = dtype === 'uint8' ? new Uint8Array(planeSize * 3) : new Float32Array(planeSize * 3);
      const scale = doRescale ? rescaleFactor : 1;
      for (let dy = 0; dy < targetH; dy++) {
        const syRaw = (dy + 0.5) * (imgH / targetH) - 0.5;
        const sy = Math.max(0, Math.min(imgH - 1, syRaw));
        const iy0 = Math.floor(sy);
        const iy1 = Math.min(imgH - 1, iy0 + 1);
        const fy = sy - iy0;
        for (let dx = 0; dx < targetW; dx++) {
          const sxRaw = (dx + 0.5) * (imgW / targetW) - 0.5;
          const sx = Math.max(0, Math.min(imgW - 1, sxRaw));
          const ix0 = Math.floor(sx);
          const ix1 = Math.min(imgW - 1, ix0 + 1);
          const fx = sx - ix0;
          const p00 = (iy0 * imgW + ix0) * 4;
          const p10 = (iy0 * imgW + ix1) * 4;
          const p01 = (iy1 * imgW + ix0) * 4;
          const p11 = (iy1 * imgW + ix1) * 4;
          const outPos = dy * targetW + dx;
          for (let c = 0; c < 3; c++) {
            const top = rgba[p00 + c] * (1 - fx) + rgba[p10 + c] * fx;
            const bot = rgba[p01 + c] * (1 - fx) + rgba[p11 + c] * fx;
            const interp = top * (1 - fy) + bot * fy;
            const idx = c * planeSize + outPos;
            rawRgb[idx] = interp;
            if (dtype === 'uint8') {
              out[idx] = Math.max(0, Math.min(255, Math.round(interp)));
            } else {
              const rescaled = interp * scale;
              out[idx] = doNormalize ? ((rescaled - mean[c]) / std[c]) : rescaled;
            }
          }
        }
      }
      return { tensor: out, rawRgb, targetW, targetH, dtype, doRescale, rescaleFactor, doNormalize, mean, std };
    };

    const r = createRng('bg:heron-preprocess', seed);
    const caseSpecs = [
      {
        tag: 'f32-rescale-norm',
        imgW: r.int(7, 65),
        imgH: r.int(9, 65),
        targetW: r.int(16, 32),
        targetH: r.int(16, 32),
        dtype: 'float32',
        doRescale: true,
        rescaleFactor: r.pick([1 / 255, 1 / 127.5]),
        doNormalize: true,
        mean: [+r.float(0.3, 0.6).toFixed(3), +r.float(0.3, 0.6).toFixed(3), +r.float(0.3, 0.6).toFixed(3)],
        std: [+r.float(0.15, 0.4).toFixed(3), +r.float(0.15, 0.4).toFixed(3), +r.float(0.15, 0.4).toFixed(3)],
        snakeCase: r.bool(0.5),
      },
      {
        tag: 'f32-raw-or-rescale',
        imgW: r.pick([1, 2, r.int(3, 15), r.int(33, 72)]),
        imgH: r.pick([1, 2, r.int(3, 15), r.int(33, 72)]),
        targetW: r.int(16, 32),
        targetH: r.int(16, 32),
        dtype: 'float32',
        doRescale: r.bool(0.5),
        rescaleFactor: 1 / 255,
        doNormalize: false,
        mean: [0, 0, 0],
        std: [1, 1, 1],
        snakeCase: r.bool(0.5),
      },
      {
        tag: 'u8-direct',
        imgW: r.int(5, 58),
        imgH: r.int(5, 58),
        targetW: r.int(16, 32),
        targetH: r.int(16, 32),
        dtype: 'uint8',
        doRescale: false,
        rescaleFactor: 1 / 255,
        doNormalize: false,
        mean: [0, 0, 0],
        std: [1, 1, 1],
        snakeCase: r.bool(0.5),
      },
    ];
    if (seed % 10 === 1) {
      caseSpecs.push({
        tag: 'periodic-64x64',
        imgW: r.int(40, 96),
        imgH: r.int(40, 96),
        targetW: 64,
        targetH: 64,
        dtype: r.bool(0.5) ? 'uint8' : 'float32',
        doRescale: true,
        rescaleFactor: 1 / 255,
        doNormalize: r.bool(0.5),
        mean: [0.485, 0.456, 0.406],
        std: [0.229, 0.224, 0.225],
        snakeCase: true,
      });
    }

    for (const spec of caseSpecs) {
      const nPx = spec.imgW * spec.imgH;
      const padFront = r.bool(0.35) ? r.int(4, 24) : 0;
      const backing = new Uint8Array(padFront + nPx * 4 + 8);
      for (let i = 0; i < nPx * 4; i++) backing[padFront + i] = r.int(0, 255);
      const rgba = padFront > 0
        ? backing.subarray(padFront, padFront + nPx * 4)
        : new Uint8ClampedArray(backing.buffer, 0, nPx * 4);
      const rgbaSnap = new rgba.constructor(rgba);

      const opts = spec.snakeCase
        ? {
          size: { width: spec.targetW, height: spec.targetH },
          dtype: spec.dtype,
          do_rescale: spec.doRescale,
          rescale_factor: spec.rescaleFactor,
          do_normalize: spec.doNormalize,
          image_mean: spec.mean,
          image_std: spec.std,
        }
        : {
          targetW: spec.targetW,
          targetH: spec.targetH,
          dtype: spec.dtype,
          doRescale: spec.doRescale,
          rescaleFactor: spec.rescaleFactor,
          doNormalize: spec.doNormalize,
          mean: spec.mean,
          std: spec.std,
        };

      const got = preprocessForLayout(rgba, spec.imgW, spec.imgH, opts);
      const got2 = preprocessForLayout(rgba, spec.imgW, spec.imgH, opts);
      const ref = refBilinearLayout(rgba, spec.imgW, spec.imgH, opts);
      const ctx = { seed, tag: spec.tag, imgW: spec.imgW, imgH: spec.imgH, targetW: spec.targetW, targetH: spec.targetH, dtype: spec.dtype };

      check(deepEqual(rgba, rgbaSnap), 'bg.heron-preprocess-no-mutate', 'preprocessForLayout mutated input RGBA buffer', ctx);
      check(deepEqual(got, got2), 'bg.heron-preprocess-deterministic', 'preprocessForLayout is non-deterministic', ctx);
      check(
        deepEqual(got.dims, [1, 3, spec.targetH, spec.targetW]) &&
        got.srcW === spec.imgW && got.srcH === spec.imgH &&
        got.targetW === spec.targetW && got.targetH === spec.targetH,
        'bg.heron-preprocess-dims',
        `dims/meta mismatch: got ${JSON.stringify(got.dims)} (${got.srcW}x${got.srcH}->${got.targetW}x${got.targetH})`,
        ctx
      );
      const expectCtor = spec.dtype === 'uint8' ? Uint8Array : Float32Array;
      const expectLen = 3 * spec.targetW * spec.targetH;
      check(
        got.tensor instanceof expectCtor && got.tensor.length === expectLen,
        'bg.heron-preprocess-tensor-type',
        `expected ${expectCtor.name}[${expectLen}], got ${got.tensor?.constructor?.name}[${got.tensor?.length}]`,
        ctx
      );

      const planeSize = spec.targetW * spec.targetH;
      const scale = spec.doRescale ? spec.rescaleFactor : 1;
      for (let c = 0; c < 3; c++) {
        const loBound = spec.dtype === 'uint8'
          ? 0
          : (spec.doNormalize ? (-spec.mean[c] / spec.std[c]) : 0) - 1e-4;
        const hiBound = spec.dtype === 'uint8'
          ? 255
          : (spec.doNormalize ? ((255 * scale - spec.mean[c]) / spec.std[c]) : (255 * scale)) + 1e-4;
        const base = c * planeSize;
        for (let i = 0; i < planeSize; i++) {
          const idx = base + i;
          const gv = got.tensor[idx];
          const rv = ref.tensor[idx];
          check(
            Number.isFinite(gv) && gv >= loBound && gv <= hiBound,
            'bg.heron-preprocess-finite-bounds',
            `tensor[${idx}] (ch=${c}) value ${gv} outside finite bounds [${loBound}, ${hiBound}]`,
            { ...ctx, idx, c, gv, loBound, hiBound }
          );
          if (spec.dtype === 'uint8') {
            const frac = ref.rawRgb[idx] - Math.floor(ref.rawRgb[idx]);
            const maxDiff = Math.abs(frac - 0.5) < 1e-6 ? 1 : 0;
            check(
              Math.abs(gv - rv) <= maxDiff,
              'bg.heron-preprocess-bilinear-oracle-u8',
              `uint8 pixel mismatch at idx=${idx}: got ${gv}, oracle ${rv} (raw=${ref.rawRgb[idx]})`,
              { ...ctx, idx, c, gv, rv }
            );
          } else {
            const tol = 1e-4 * Math.max(1, Math.abs(rv));
            check(
              Math.abs(gv - rv) <= tol,
              'bg.heron-preprocess-bilinear-oracle-f32',
              `float32 pixel mismatch at idx=${idx}: got ${gv}, oracle ${rv} (diff=${Math.abs(gv - rv)})`,
              { ...ctx, idx, c, gv, rv }
            );
          }
        }
      }
    }

    const solidRgb = [r.int(0, 255), r.int(0, 255), r.int(0, 255)];
    const solidBuf = makeSolidBuf(13, 19, solidRgb);
    const solidOut = preprocessForLayout(solidBuf, 13, 19, { targetW: 16, targetH: 16, dtype: 'uint8' });
    for (let c = 0; c < 3; c++) {
      for (let i = 0; i < 256; i++) {
        check(
          solidOut.tensor[c * 256 + i] === solidRgb[c],
          'bg.heron-preprocess-solid-exact',
          `solid RGB [${solidRgb}] distorted at ch=${c}, i=${i}: got ${solidOut.tensor[c * 256 + i]}`,
          { seed, solidRgb, c, i }
        );
      }
    }

    const badCalls = [
      () => preprocessForLayout(null, 8, 8, { targetW: 16, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(12), 4, 4, { targetW: 16, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(64), 0, 4, { targetW: 16, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(64), 4, 4, { targetW: 0, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(64), 4, 4, { targetW: 16, targetH: 16, rescaleFactor: 0 }),
      () => preprocessForLayout(new Uint8Array(64), 4, 4, { targetW: 16, targetH: 16, doNormalize: true, std: [0.2, 0, 0.2] }),
    ];
    for (let bi = 0; bi < badCalls.length; bi++) {
      let threw = false;
      try { badCalls[bi](); } catch { threw = true; }
      check(threw, 'bg.heron-preprocess-rejects-invalid', `preprocessForLayout failed to reject invalid case #${bi}`, { seed, bi });
    }
  });
}

const UNICODE_FRAGMENTS = [
  'café', 'répétitions', 'séries', 'avant-bras', 'œuvre', 'naïve', 'Łódź', 'über',
  'niño', 'pièce', '日本語', '简体中文', '한국어', 'Ελληνικά', 'Привет', 'مرحبا',
  'שלום', '🔥', '—', '…', '«guillemets»', '“quotes”', '12×3=36', '45°C',
];

const REFUSAL_PHRASES = [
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

const CLEAN_TRANSLATIONS = [
  'Keep your back straight during the movement.',
  'Perform three sets of twelve repetitions.',
  'Breathe out as you push upward.',
  'Rest ninety seconds between each exercise.',
  'Hold the bottom position for two seconds.',
  'Gradually increase the difficulty each week.',
];

const BOUNDARY_PAIRS = [
  { term: 'dips', superWord: 'adipose' },
  { term: 'bras', superWord: 'embrasser' },
  { term: 'arc', superWord: 'marcher' },
  { term: 'set', superWord: 'offsetting' },
  { term: 'bar', superWord: 'rebarring' },
  { term: 'rep', superWord: 'preparing' },
];

function randomUnicodeText(rng, minParts = 1, maxParts = 10) {
  const n = rng.int(minParts, maxParts);
  const parts = [];
  for (let i = 0; i < n; i++) {
    parts.push(rng.bool(0.5) ? rng.pick(UNICODE_FRAGMENTS) : rng.pick(LATIN_WORDS));
  }
  return parts.join(rng.pick([' ', '  ', ' - ', ', ', '\n']));
}

async function runPromptSeed(seed, rng, violations) {
  const validSourcePool = [
    ['position basse', 'bottom position'],
    ['séries', 'sets'],
    ['répétitions', 'reps'],
    ['avant-bras', 'forearms'],
    ['entraînement', 'workout'],
    ['café crème', 'cream coffee'],
    ['échauffement', 'warm-up'],
    ['pompes inclinées', 'incline push-ups'],
  ];
  const boundaryPair = rng.pick(BOUNDARY_PAIRS);
  const chosen = rng.shuffle(validSourcePool).slice(0, rng.int(3, 6));
  chosen.push([boundaryPair.term, `${boundaryPair.term}-tr`]);
  const pickEntry = chosen[0];
  if (rng.bool(0.35)) chosen.push(['日本語', 'Japanese language']);

  const rawLines = [];
  for (const [src, dst] of chosen) {
    if (rng.bool(0.3)) rawLines.push(`# comment ${rng.int(1, 999)}`);
    if (rng.bool(0.2)) rawLines.push('   ');
    rawLines.push(`  ${src} = ${dst}  `);
  }
  rawLines.push(`${chosen[0][0]} = duplicate override`);
  rawLines.push('malformed line without equals');
  rawLines.push('= missing left');
  rawLines.push('missing right =   ');
  rawLines.push('!!! ??? = punctuation only key');
  const glossaryRaw = rawLines.join(rng.bool(0.5) ? '\n' : '\r\n');

  await runPart(violations, () => {
    const entries1 = parseGlossary(glossaryRaw);
    const entries2 = parseGlossary(glossaryRaw);

    check(deepEqual(entries1, entries2), 'prompt.glossary-deterministic', 'parseGlossary is non-deterministic', { seed });
    check(entries1.length > 0, 'prompt.glossary-non-empty', 'expected non-empty parsed glossary', { seed });
    for (const e of entries1) {
      check(typeof e.src === 'string' && e.src.length > 0, 'prompt.glossary-src', 'empty src', { e });
      check(typeof e.dst === 'string' && e.dst.length > 0, 'prompt.glossary-dst', 'empty dst', { e });
      check(e.key === normText(e.src) && e.key.length > 0, 'prompt.glossary-key', `bad key ${JSON.stringify(e)}`, { e });
      check(!e.src.startsWith('#'), 'prompt.glossary-no-comments', `comment leaked into glossary: ${e.src}`, { e });
    }

    const boundaryEntries = parseGlossary(`${boundaryPair.term} = ${boundaryPair.term}-tr`);
    const superText = `Testing ${boundaryPair.superWord} and ${boundaryPair.superWord.toUpperCase()} without standalone word.`;
    const superNote = glossaryNoteFor(superText, boundaryEntries);
    check(
      superNote === null,
      'prompt.glossary-word-boundary',
      `term "${boundaryPair.term}" matched inside "${boundaryPair.superWord}" -> ${superNote}`,
      { term: boundaryPair.term, superText, superNote }
    );

    const unaccSrc = pickEntry[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const boundedText = `Faites (${unaccSrc}) puis encore ${pickEntry[0].toUpperCase()}!`;
    const note = glossaryNoteFor(boundedText, entries1);
    check(note !== null && note.includes(`${pickEntry[0]}=${pickEntry[1]}`), 'prompt.glossary-note-hit', `expected "${pickEntry[0]}=${pickEntry[1]}" in note`, { boundedText, note });
    const noteParts = note.split('; ').map((p) => normText(p.split('=')[0]));
    check(new Set(noteParts).size === noteParts.length, 'prompt.glossary-note-dedup', `duplicate keys in glossary note: ${note}`, { note });

    const firstByKey = new Map();
    for (const e of entries1) if (!firstByKey.has(e.key)) firstByKey.set(e.key, e);
    for (const e of firstByKey.values()) {
      if (e.key.length > 48) continue;
      const hit = lookupGlossaryExact(e.src, entries1);
      check(hit !== null, 'prompt.exact-hit', `exact lookup missed "${e.src}"`, { src: e.src, key: e.key });
      check(hit.toLowerCase() === e.dst.toLowerCase(), 'prompt.exact-value', `exact lookup returned "${hit}", expected "${e.dst}"`, { src: e.src, hit, dst: e.dst });

      const unaccented = e.src.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const hit2 = lookupGlossaryExact(unaccented, entries1);
      check(hit2 !== null, 'prompt.exact-nfd-hit', `unaccented lookup missed "${unaccented}" for "${e.src}"`, { src: e.src, unaccented });

      const letters = e.src.replace(/[^\p{L}]/gu, '');
      const isCaselessScript = letters.length >= 2 && letters.toUpperCase() === letters.toLowerCase();
      if (isCaselessScript && e.dst !== e.dst.toUpperCase()) {
        check(
          hit !== e.dst.toUpperCase(),
          'prompt.exact-caseless-no-shout',
          `caseless source "${e.src}" uppercased target "${e.dst}" to "${hit}"`,
          { src: e.src, dst: e.dst, hit }
        );
      } else if (!isCaselessScript && letters.length >= 2) {
        const hitUpper = lookupGlossaryExact(e.src.toUpperCase(), entries1);
        check(
          hitUpper === e.dst.toUpperCase(),
          'prompt.exact-allcaps-preserved',
          `ALL-CAPS lookup for "${e.src.toUpperCase()}" returned "${hitUpper}", expected "${e.dst.toUpperCase()}"`,
          { src: e.src, dst: e.dst, hitUpper }
        );
      }
    }

    const typoEntries = parseGlossary('position basse = bottom position\nentraînement = workout');
    const typoPair = rng.pick([
      ['POSTTION BASSE', 'BOTTOM POSITION'],
      ['POSITXON BASSE', 'BOTTOM POSITION'],
      ['POSITION BAZSE', 'BOTTOM POSITION'],
      ['ENTRAINEMXNT', 'WORKOUT'],
    ]);
    const typoHit = lookupGlossaryExact(typoPair[0], typoEntries);
    check(
      typoHit === typoPair[1],
      'prompt.exact-1edit-typo',
      `1-edit OCR typo lookup for "${typoPair[0]}" returned "${typoHit}", expected "${typoPair[1]}"`,
      { seed, typoPair, typoHit }
    );
    check(
      lookupGlossaryExact('unrelated sentence about posture', typoEntries) === null,
      'prompt.exact-unrelated-miss',
      'unrelated sentence matched glossary exact lookup',
      { seed }
    );
  });

  await runPart(violations, () => {
    const samples = [];
    for (let i = 0; i < 4; i++) samples.push({ kind: 'unicode', raw: randomUnicodeText(rng, 0, 12) });

    for (let i = 0; i < 6; i++) {
      const base = rng.pick(CLEAN_TRANSLATIONS);
      const words = base.split(' ');
      let s = base;
      const mdStyle = rng.int(0, 3);
      if (mdStyle === 1) s = `**${words[0]}** ${words.slice(1).join(' ')}`;
      else if (mdStyle === 2) s = `*${words[0]}* ${words.slice(1).join(' ')}`;
      else if (mdStyle === 3) s = `***${words[0]}*** ${words.slice(1).join(' ')}`;

      if (rng.bool(0.45)) s = `${rng.pick(['Translation: ', 'Translated text: '])}${s}`;
      if (rng.bool(0.2)) s = `Translation: ${s}`;
      if (rng.bool(0.45)) {
        const q = rng.pick(['"', "'"]);
        s = `${q}${s}${q}`;
      }
      if (rng.bool(0.2)) s = `"${s}"`;
      if (rng.bool(0.4)) s = `<think>step ${seed} reasoning\ncheck term</think>\n${s}`;
      if (rng.bool(0.35)) s = `${s}\n\nTerminology: ${pickEntry[0]}=${pickEntry[1]}`;
      if (rng.bool(0.3)) s = `This appears to be prose. The translation is: ${s}`;
      samples.push({ kind: 'wrapped', raw: s, base });
    }

    for (let i = 0; i < 3; i++) {
      const ref = rng.pick(REFUSAL_PHRASES);
      check(isRefusal(ref) === true, 'prompt.refusal-detected', `isRefusal missed: ${JSON.stringify(ref)}`, { ref });
      check(cleanOutput(ref) === '', 'prompt.refusal-suppressed', `cleanOutput did not suppress refusal: ${JSON.stringify(ref)}`, { ref, out: cleanOutput(ref) });
      let wrapped = ref;
      if (rng.bool(0.5)) wrapped = `Translation: ${wrapped}`;
      if (rng.bool(0.5)) wrapped = `"${wrapped}"`;
      if (rng.bool(0.5)) wrapped = `<think>hmm</think> ${wrapped}`;
      samples.push({ kind: 'wrapped-refusal', raw: wrapped, ref });
    }

    for (const sample of samples) {
      const out1 = cleanOutput(sample.raw);
      const out2 = cleanOutput(out1);
      check(typeof out1 === 'string', 'prompt.clean-string', 'cleanOutput must return string', { sample });
      check(
        out1 === out2,
        'prompt.clean-idempotent',
        `cleanOutput is not idempotent: pass1=${JSON.stringify(out1)} vs pass2=${JSON.stringify(out2)}`,
        { kind: sample.kind, raw: sample.raw, pass1: out1, pass2: out2 }
      );
      check(!/<\/?think>/i.test(out1), 'prompt.clean-no-think', `<think> tag leaked: ${JSON.stringify(out1)}`, { raw: sample.raw, out1 });
      if (out1.length > 0) {
        check(!isRefusal(out1), 'prompt.clean-no-refusal-leak', `cleanOutput returned a refusal string: ${JSON.stringify(out1)}`, { raw: sample.raw, out1 });
      }
    }

    const plainBase = rng.pick(CLEAN_TRANSLATIONS);
    const withTerm = `${plainBase}\n\nTerminology: ${pickEntry[0]}=${pickEntry[1]}`;
    check(cleanOutput(withTerm) === plainBase, 'prompt.clean-strip-terminology', `Terminology trailer not stripped: ${JSON.stringify(cleanOutput(withTerm))}`, { withTerm });

    check(cleanOutput(`<think>reasoning ${seed}</think> NONE`) === '', 'prompt.clean-think-none', '<think>NONE</think> was not suppressed to empty string', { seed });
    check(
      cleanOutput(`<think>ok</think> "${plainBase}"`) === plainBase &&
      cleanOutput('Does that make it *better* or **stronger**?') === 'Does that make it better or stronger?',
      'prompt.clean-exact-unwrap',
      'cleanOutput did not exactly strip think/quotes/markdown wrappers',
      { seed, plainBase }
    );
    const salvageInput = `This appears to be a typo. Assuming the intended French, the translation is: ${plainBase}`;
    check(
      cleanOutput(salvageInput) === plainBase,
      'prompt.clean-typo-preamble-salvage',
      `typo-preamble salvage returned ${JSON.stringify(cleanOutput(salvageInput))}, expected ${JSON.stringify(plainBase)}`,
      { seed, plainBase }
    );

    check(parseGlossary('').length === 0 && parseGlossary(null).length === 0, 'prompt.empty-glossary', 'empty glossary failed');
    check(lookupGlossaryExact('', []) === null && glossaryNoteFor('', []) === null, 'prompt.empty-lookup', 'empty lookup failed');
    check(cleanOutput(null) === '' && cleanOutput('') === '' && isRefusal(null) === true, 'prompt.empty-clean', 'empty cleanOutput/isRefusal failed');
  });

  await runPart(violations, () => {
    const fenceLang = rng.pick(['', 'text', 'markdown', 'fr']);
    const inner = rng.bool(0.3) ? rng.pick(REFUSAL_PHRASES) : rng.pick(CLEAN_TRANSLATIONS);
    const fenced = `\`\`\`${fenceLang}\n${inner}\n\`\`\``;
    const out1 = cleanOutput(fenced);
    const out2 = cleanOutput(out1);
    check(out1 === out2, 'prompt.clean-fence-idempotent', `fenced cleanOutput not idempotent`, { fenced, out1, out2 });
    check(!/^```|```$/.test(out1), 'prompt.clean-strip-code-fence', `outer code fence leaked: ${JSON.stringify(out1)}`, { raw: fenced, out1 });
    if (isRefusal(inner)) {
      check(out1 === '', 'prompt.clean-fenced-refusal', `fenced refusal not suppressed: ${JSON.stringify(out1)}`, { raw: fenced, out1 });
    }
  });

  await runPart(violations, () => {
    const sShort = randomUnicodeText(rng, 1, 2).slice(0, rng.int(1, 25));
    const sLong = sShort + ' ' + randomUnicodeText(rng, 6, 18);
    const tokShort = estimateMaxTokens(sShort);
    const tokLong = estimateMaxTokens(sLong);
    const tokHuge = estimateMaxTokens('x'.repeat(rng.int(2000, 10000)));
    for (const [label, tok] of [['short', tokShort], ['long', tokLong], ['huge', tokHuge], ['empty', estimateMaxTokens('')]]) {
      check(Number.isInteger(tok) && tok >= 48 && tok <= 768, 'prompt.token-budget-bounds', `${label} token budget invalid: ${tok}`, { label, tok });
    }
    check(tokShort <= tokLong && tokLong <= tokHuge, 'prompt.token-budget-monotonic', `token budget non-monotonic: ${tokShort}, ${tokLong}, ${tokHuge}`, { tokShort, tokLong, tokHuge });
    check(
      estimateMaxTokens('EXERCICES') <= 60 &&
      estimateMaxTokens('a'.repeat(1200)) >= 550 &&
      estimateMaxTokens('a'.repeat(5000)) === 768,
      'prompt.token-budget-checkpoints',
      'estimateMaxTokens failed scaling checkpoints',
      { seed, short: estimateMaxTokens('EXERCICES'), mid: estimateMaxTokens('a'.repeat(1200)), cap: estimateMaxTokens('a'.repeat(5000)) }
    );

    const NON_LATIN_CODES = ['ru', 'uk', 'el', 'ar', 'he', 'ja', 'zh-CN', 'ko'];
    const LATIN_CODES = ['en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'pl', 'auto', '', null, undefined];
    for (const c of NON_LATIN_CODES) {
      check(isNonLatinLang(c) === true, 'prompt.isNonLatinLang-true', `isNonLatinLang(${JSON.stringify(c)}) returned false`, { seed, c });
    }
    for (const c of LATIN_CODES) {
      check(isNonLatinLang(c) === false, 'prompt.isNonLatinLang-false', `isNonLatinLang(${JSON.stringify(c)}) returned true`, { seed, c });
    }

    const srcLang = rng.bool(0.2) ? 'auto' : rng.pick(LANGUAGES).code;
    const targetLang = rng.pick(LANGUAGES).code;
    const gNote = `${pickEntry[0]}=${pickEntry[1]}`;

    const sysWithNote = buildSystemPrompt({ sourceLang: srcLang, targetLang, glossaryNote: gNote });
    const sysNoNote = buildSystemPrompt({ sourceLang: srcLang, targetLang, glossaryNote: null });
    check(typeof sysWithNote === 'string' && sysWithNote.includes(gNote), 'prompt.system-includes-glossary', 'system prompt missing glossaryNote', { srcLang, targetLang });
    check(!sysNoNote.includes('Use this terminology:'), 'prompt.system-omits-null-glossary', 'system prompt included terminology without note', { srcLang, targetLang });

    const frEnMsg = buildTranslateGemmaMessages('Faites trois séries complètes de douze répétitions avec le dos droit.', { sourceLang: 'fr', targetLang: 'en', glossaryNote: 'séries=sets' });
    check(
      frEnMsg[0].content[0].source_lang_code === 'fr_FR' && frEnMsg[0].content[0].target_lang_code === 'en',
      'prompt.tg-fr-en-locale',
      `expected fr_FR->en, got ${frEnMsg[0].content[0].source_lang_code}->${frEnMsg[0].content[0].target_lang_code}`,
      { seed, frEnMsg }
    );

    const shortMsg = buildTranslateGemmaMessages(sShort, { sourceLang: srcLang, targetLang, glossaryNote: gNote });
    const longText = 'Faites trois séries complètes de douze répétitions avec le dos droit et lentement.';
    const longMsg = buildTranslateGemmaMessages(longText, { sourceLang: srcLang, targetLang, glossaryNote: gNote });
    for (const msg of [shortMsg, longMsg]) {
      check(Array.isArray(msg) && msg.length === 1 && msg[0].role === 'user', 'prompt.tg-message-shape', 'invalid TranslateGemma message array', { msg });
      const c = msg[0].content?.[0];
      check(c && c.type === 'text' && typeof c.source_lang_code === 'string' && c.source_lang_code !== 'auto' && c.source_lang_code.length > 0, 'prompt.tg-source-code', `bad source_lang_code: ${c?.source_lang_code}`, { srcLang, c });
      check(typeof c.target_lang_code === 'string' && c.target_lang_code.length > 0, 'prompt.tg-target-code', `bad target_lang_code: ${c?.target_lang_code}`, { targetLang, c });
    }
    if (sShort.trim().length < 36) {
      check(!shortMsg[0].content[0].text.includes('\n\nTerminology:'), 'prompt.tg-short-no-terminology', 'short message appended Terminology line', { sShort });
    }
    check(longMsg[0].content[0].text.endsWith(`\n\nTerminology: ${gNote}`), 'prompt.tg-long-has-terminology', 'long prose missing Terminology trailer', { longMsg });
  });

  await runPart(violations, () => {
    const shards = new Map();
    let prevPct = 0;

    for (const badEv of [null, undefined, {}, { status: 'initiate', file: 'x' }, { status: 'progress', total: 0 }]) {
      check(aggregateShardProgress(shards, badEv, prevPct) === null, 'prompt.shard-ignore-nonprogress', 'invalid shard event should return null', { badEv });
    }

    const metaCount = rng.int(1, 2);
    for (let i = 0; i < metaCount; i++) {
      const file = `meta_${i}.json`;
      const total = rng.int(500, 30000);
      const r = aggregateShardProgress(shards, { status: 'progress', file, loaded: total, total }, prevPct);
      check(r !== null && Number.isInteger(r.pct) && r.pct >= 0 && r.pct <= 100, 'prompt.shard-pct-bounds', `pct out of [0,100]: ${r?.pct}`, { r });
      check(r.loaded >= 0 && r.loaded <= r.total && r.total > 0, 'prompt.shard-ratio-bounds', `ratio out of [0,1]: ${r?.loaded}/${r?.total}`, { r });
      prevPct = r.pct;
    }

    const weightCount = rng.int(1, 5);
    const weightShards = [];
    for (let i = 0; i < weightCount; i++) {
      weightShards.push({ file: `model_${i}.onnx_data`, total: rng.int(5_000_000, 400_000_000), loaded: 0 });
    }

    const steps = rng.int(8, 30);
    for (let s = 0; s < steps; s++) {
      const sh = rng.pick(weightShards);
      let prevTotal = 0;
      for (const v of shards.values()) prevTotal += v.total;

      let ev;
      if (rng.bool(0.15) && sh.loaded > 0) {
        ev = { status: 'done', file: sh.file };
        sh.loaded = sh.total;
      } else {
        const inc = Math.max(1, Math.floor(sh.total * rng.float(0.05, 0.35)));
        sh.loaded = rng.bool(0.1) ? sh.total + 1024 : Math.min(sh.total, sh.loaded + inc);
        ev = { status: 'progress', file: sh.file, loaded: sh.loaded, total: sh.total };
      }

      const r = aggregateShardProgress(shards, ev, prevPct);
      if (r !== null) {
        const ratio = r.loaded / r.total;
        check(Number.isInteger(r.pct) && r.pct >= 0 && r.pct <= 100, 'prompt.shard-pct-range', `pct=${r.pct} outside [0,100]`, { seed, s, ev, r });
        check(isFiniteNum(ratio) && ratio >= 0 && ratio <= 1, 'prompt.shard-unit-interval', `loaded/total=${ratio} outside [0,1]`, { seed, s, ev, r });
        const isJumpReset = prevTotal > 0 && r.total >= prevTotal * 4;
        if (!isJumpReset) {
          check(r.pct >= prevPct, 'prompt.shard-monotonic', `progress went backwards: ${r.pct} < ${prevPct}`, { seed, s, prevTotal, r, prevPct });
        }
        prevPct = r.pct;
      }
    }

    for (const sh of weightShards) {
      if (!shards.has(sh.file)) {
        const r0 = aggregateShardProgress(shards, { status: 'progress', file: sh.file, loaded: sh.total, total: sh.total }, prevPct);
        if (r0) prevPct = r0.pct;
      }
      const r = aggregateShardProgress(shards, { status: 'done', file: sh.file }, prevPct);
      if (r) prevPct = r.pct;
    }
    check(prevPct === 100, 'prompt.shard-reaches-100', `expected 100% after all shards done, got ${prevPct}`, { seed, prevPct });

    const resetShards = new Map();
    const tokDone = aggregateShardProgress(resetShards, { status: 'progress', file: 'tokenizer.json', loaded: 30, total: 30 }, 0);
    const bigJoin = aggregateShardProgress(resetShards, { status: 'progress', file: 'model_q4.onnx_data', loaded: rng.int(40, 200), total: 2000 }, tokDone.pct);
    check(
      tokDone.pct === 100 && bigJoin !== null && bigJoin.pct < 20,
      'prompt.shard-huge-join-resets-floor',
      `expected huge shard join after 100% tokenizer to reset floor <20%, got ${bigJoin?.pct}%`,
      { seed, tokDone, bigJoin }
    );
  });

  await runPart(violations, () => {
    const isRtlLang = promptMod?.isRtlLang;
    const isRtlText = promptMod?.isRtlText;
    check(
      typeof isRtlLang === 'function' && typeof isRtlText === 'function',
      'prompt.rtl-exported',
      'prompt.js must export isRtlLang(lang) and isRtlText(text)',
      { seed, hasIsRtlLang: typeof isRtlLang === 'function', hasIsRtlText: typeof isRtlText === 'function' }
    );

    const r = createRng('prompt:p5-rtl', seed);
    const RTL_BASES = ['ar', 'he', 'fa', 'ur', 'yi', 'ps', 'sd'];
    const LOCALE_SUFFIXES = ['', '-SA', '_IL', '-IR', '_PK', '-001', '-Arab', '_EG', '-AF', '-IN'];
    const NON_RTL_CODES = [
      ...LANGUAGES.map((l) => l.code).filter((c) => c !== 'ar' && c !== 'he'),
      'auto', 'en-US', 'fr_FR', 'zh-Hant', 'de-DE',
      'art', 'far', 'urb', 'psi', 'sdk', '', null, undefined,
    ];

    for (const base of RTL_BASES) {
      const suf = r.pick(LOCALE_SUFFIXES);
      const raw = `${base}${suf}`;
      const variant = r.pick([raw.toLowerCase(), raw.toUpperCase(), base[0].toUpperCase() + base.slice(1) + suf]);
      const got = isRtlLang(variant);
      check(got === true, 'prompt.isRtlLang-true', `isRtlLang(${JSON.stringify(variant)}) returned ${JSON.stringify(got)}, expected true`, { seed, variant, got });
    }
    for (let i = 0; i < 8; i++) {
      const code = r.pick(NON_RTL_CODES);
      const got = isRtlLang(code);
      check(got === false, 'prompt.isRtlLang-false', `isRtlLang(${JSON.stringify(code)}) returned ${JSON.stringify(got)}, expected false`, { seed, code, got });
    }

    const RTL_SENTENCES = [
      'مرحبا بكم في اختبار ترجمة المستندات العربية بالكامل.',
      'تتم ترجمة الفقرات بدقة مع الحفاظ على تنسيق الصفحة.',
      'שלום עולם, בדיקת זיהוי טקסט בעברית למסמכים דיגיטליים.',
      'מערכת התרגום שומרת על כיוון הקריאה הנכון בכל פסקה.',
      'این یک متن نمونه به زبان فارسی برای بررسی جهت نوشتار است.',
      'یہ اردو عبارت متن کی سمت کی جانچ کے لیے استعمال ہوتی ہے۔',
    ];
    const LTR_SENTENCES = [
      'Keep your back straight during every repetition of the movement.',
      'Maintenez le dos droit pendant toute la durée de cet exercice.',
      'Привет мир, проверка распознавания направления кириллицы.',
      'Ελληνικά κείμενα για επιβεβαίωση κατεύθυνσης ανάγνωσης.',
      '日本語の翻訳テキストは左から右へ表示されます。',
      '한국어 번역 결과의 방향을 정확하게 판별합니다.',
    ];

    const pureRtl = r.pick(RTL_SENTENCES);
    const mixedRtl = `${r.pick(RTL_SENTENCES)} PDF 2026`;
    const pureLtr = r.pick(LTR_SENTENCES);
    const mixedLtr = `${r.pick(LTR_SENTENCES)} (مرحبا)`;
    const neutral = r.pick(['', '   ', '12345 — 678.90', '!@#$%^&*()', null, undefined]);

    check(isRtlText(pureRtl) === true, 'prompt.isRtlText-pure-rtl', `isRtlText missed pure RTL: ${pureRtl}`, { seed, pureRtl });
    check(isRtlText(mixedRtl) === true, 'prompt.isRtlText-mixed-rtl', `isRtlText missed RTL-dominant mixed text`, { seed, mixedRtl });
    check(isRtlText(pureLtr) === false, 'prompt.isRtlText-pure-ltr', `isRtlText falsely flagged LTR: ${pureLtr}`, { seed, pureLtr });
    check(isRtlText(mixedLtr) === false, 'prompt.isRtlText-mixed-ltr', `isRtlText falsely flagged LTR-dominant text`, { seed, mixedLtr });
    check(isRtlText(neutral) === false, 'prompt.isRtlText-neutral', `isRtlText falsely flagged neutral/empty: ${JSON.stringify(neutral)}`, { seed, neutral });
  });

  await runPart(violations, () => {
    const packTranslationBatches = promptMod?.packTranslationBatches;
    check(
      typeof packTranslationBatches === 'function',
      'prompt.packBatches-exported',
      'prompt.js must export packTranslationBatches(blocks, opts?)',
      { seed }
    );

    const r = createRng('prompt:p5-pack', seed);
    const emptyOut = packTranslationBatches([]);
    check(Array.isArray(emptyOut) && emptyOut.length === 0, 'prompt.pack-empty', 'packTranslationBatches([]) must return []', { seed, emptyOut });

    const n = r.int(3, 22);
    const maxBlocks = r.int(1, 8);
    const maxChars = r.int(100, 850);
    const oversizedIndices = new Set([r.int(0, n - 1)]);
    if (n >= 5 && r.bool(0.6)) oversizedIndices.add(r.int(0, n - 1));

    const blocks = [];
    for (let i = 0; i < n; i++) {
      let text;
      if (oversizedIndices.has(i)) {
        const targetLen = maxChars + r.int(15, 240);
        text = `OVER_${seed}_${i} ` + 'word '.repeat(Math.ceil(targetLen / 5)).slice(0, targetLen);
      } else {
        const len = r.bool(0.6) ? r.int(12, 48) : r.int(55, Math.min(260, Math.max(60, maxChars - 10)));
        text = `BLK_${seed}_${i} ` + 'alpha '.repeat(Math.ceil(len / 6)).slice(0, len);
      }
      blocks.push({ id: i, text: text.trim() });
    }

    const snap = blocks.map((b) => ({ ...b }));
    const batches1 = packTranslationBatches(blocks, { maxBlocks, maxChars });
    const batches2 = packTranslationBatches(blocks, { maxBlocks, maxChars });
    const pCtx = { seed, n, maxBlocks, maxChars, batchCount: batches1?.length };

    check(deepEqual(blocks, snap), 'prompt.pack-no-mutate', 'packTranslationBatches mutated input blocks', pCtx);
    check(deepEqual(batches1, batches2), 'prompt.pack-deterministic', 'packTranslationBatches not deterministic', pCtx);
    check(Array.isArray(batches1), 'prompt.pack-array', 'packTranslationBatches must return array', pCtx);

    const flat = [];
    for (let bi = 0; bi < batches1.length; bi++) {
      const batch = batches1[bi];
      check(Array.isArray(batch) && batch.length >= 1, 'prompt.pack-non-empty-batch', `batch ${bi} is empty or not an array`, { ...pCtx, bi });
      check(batch.length <= maxBlocks, 'prompt.pack-maxBlocks-bound', `batch ${bi} has ${batch.length} blocks > maxBlocks=${maxBlocks}`, { ...pCtx, bi, len: batch.length });
      const totalChars = batch.reduce((s, b) => s + String(b?.text || '').length, 0);
      const hasOversized = batch.some((b) => String(b?.text || '').length > maxChars);
      if (hasOversized) {
        check(batch.length === 1, 'prompt.pack-oversized-isolated', `oversized block (> ${maxChars} chars) was not isolated in its own 1-element batch (len=${batch.length})`, { ...pCtx, bi, len: batch.length, totalChars });
      } else if (batch.length > 1) {
        check(totalChars <= maxChars, 'prompt.pack-maxChars-bound', `multi-block batch ${bi} total chars ${totalChars} > maxChars=${maxChars}`, { ...pCtx, bi, totalChars });
      }
      for (const b of batch) flat.push(b);
    }

    check(flat.length === blocks.length, 'prompt.pack-exact-count', `flattened partition length ${flat.length} != ${blocks.length}`, { ...pCtx, flatLen: flat.length });
    for (let i = 0; i < blocks.length; i++) {
      check(flat[i] === blocks[i], 'prompt.pack-order-preserving', `partition mismatch at flat index ${i}`, { ...pCtx, i, gotId: flat[i]?.id });
    }

    const shortBlocks = Array.from({ length: 6 }, (_, i) => ({ id: i, text: `Short sentence ${i} ok.` }));
    const packedShort = packTranslationBatches(shortBlocks, { maxBlocks: 3, maxChars: 500 });
    check(packedShort.length <= 2 && packedShort.flat().length === 6, 'prompt.pack-actually-packs', `expected <=2 batches for 6 short blocks (maxBlocks=3, maxChars=500), got ${packedShort.length}`, { seed, gotBatches: packedShort.length });

    const defBlocks = Array.from({ length: 12 }, (_, i) => ({ id: i, text: `Default packing block number ${i}.` }));
    const packedDef = packTranslationBatches(defBlocks);
    check(
      packedDef.length >= 2 && packedDef.length <= 3 && packedDef.every((b) => b.length <= 6) && packedDef.flat().length === 12,
      'prompt.pack-defaults',
      `default packTranslationBatches(12 short blocks) produced ${packedDef.length} batches`,
      { seed, lens: packedDef.map((b) => b.length) }
    );

    for (const badOpts of [{ maxBlocks: 0, maxChars: 0 }, { maxBlocks: -3, maxChars: -50 }]) {
      const clamped = packTranslationBatches(shortBlocks.slice(0, 3), badOpts);
      check(
        clamped.length === 3 && clamped.every((b) => b.length === 1) && clamped.flat().length === 3,
        'prompt.pack-clamp-bounds',
        `packTranslationBatches with ${JSON.stringify(badOpts)} failed to clamp >= 1`,
        { seed, badOpts, len: clamped.length }
      );
    }
  });

  await runPart(violations, () => {
    const buildBatchPrompt = promptMod?.buildBatchPrompt;
    check(
      typeof buildBatchPrompt === 'function',
      'prompt.buildBatchPrompt-exported',
      'prompt.js must export buildBatchPrompt(blocks, opts?)',
      { seed }
    );

    const r = createRng('prompt:p5-batch-prompt', seed);
    const n = r.int(1, 7);
    const blocks = Array.from({ length: n }, (_, i) => ({
      id: i,
      text: `SEG_${seed}_${i} ${makeSentence(r, r.int(3, 6))}`,
    }));
    const srcLang = r.bool(0.25) ? 'auto' : r.pick(LANGUAGES).code;
    const dstLang = r.pick(LANGUAGES).code;
    const useGlossary = r.bool(0.65);
    const gNote = useGlossary ? `${pickEntry[0]}=${pickEntry[1]}` : null;
    const useCtx = r.bool(0.65);
    const pageContext = useCtx ? `PAGECTX_${seed} Chapter overview context` : null;

    const opts = { sourceLang: srcLang, targetLang: dstLang, glossaryNote: gNote, pageContext };
    const p1 = buildBatchPrompt(blocks, opts);
    const p2 = buildBatchPrompt(blocks, opts);
    const bCtx = { seed, n, srcLang, dstLang, useGlossary, useCtx };

    check(deepEqual(p1, p2), 'prompt.batchPrompt-deterministic', 'buildBatchPrompt not deterministic', bCtx);
    check(
      p1 && typeof p1.system === 'string' && p1.system.trim().length > 0 && typeof p1.user === 'string' && p1.user.trim().length > 0,
      'prompt.batchPrompt-shape',
      'buildBatchPrompt must return { system, user } non-empty strings',
      bCtx
    );

    const positions = [];
    for (let i = 1; i <= n; i++) {
      const marker = `<<<${i}>>>`;
      const pos = p1.user.indexOf(marker);
      check(pos >= 0, 'prompt.batchPrompt-has-marker', `user prompt missing marker ${marker}`, { ...bCtx, marker });
      if (positions.length > 0) {
        check(pos > positions.at(-1), 'prompt.batchPrompt-marker-order', `marker ${marker} out of order`, { ...bCtx, marker, pos, prev: positions.at(-1) });
      }
      positions.push(pos);
    }
    check(!p1.user.includes('<<<0>>>') && !p1.user.includes(`<<<${n + 1}>>>`), 'prompt.batchPrompt-no-extra-markers', 'user prompt contained out-of-range markers', bCtx);

    for (let i = 0; i < n; i++) {
      const segStart = positions[i] + `<<<${i + 1}>>>`.length;
      const segEnd = i + 1 < n ? positions[i + 1] : p1.user.length;
      const slice = p1.user.slice(segStart, segEnd);
      check(
        slice.includes(`SEG_${seed}_${i}`),
        'prompt.batchPrompt-block-in-slot',
        `block ${i} text missing from slot <<<${i + 1}>>>`,
        { ...bCtx, i, slice: slice.slice(0, 80) }
      );
      if (useCtx) {
        check(
          !slice.includes(`PAGECTX_${seed}`),
          'prompt.batchPrompt-context-not-numbered',
          `pageContext leaked inside numbered block slot <<<${i + 1}>>>`,
          { ...bCtx, i }
        );
      }
    }

    const combined = `${p1.system}\n${p1.user}`;
    if (useGlossary) {
      check(combined.includes(gNote), 'prompt.batchPrompt-glossary', 'glossaryNote missing from batch prompt', bCtx);
    }
    if (useCtx) {
      check(combined.includes(`PAGECTX_${seed}`), 'prompt.batchPrompt-pageContext', 'pageContext missing from batch prompt', bCtx);
    } else {
      check(!p1.system.includes('undefined') && !p1.user.includes('undefined'), 'prompt.batchPrompt-no-undefined', 'literal "undefined" leaked into batch prompt', bCtx);
    }
  });

  await runPart(violations, () => {
    const parseBatchOutput = promptMod?.parseBatchOutput;
    check(
      typeof parseBatchOutput === 'function',
      'prompt.parseBatchOutput-exported',
      'prompt.js must export parseBatchOutput(raw, expectedCount)',
      { seed }
    );

    const r = createRng('prompt:p5-batch-parse', seed);

    check(deepEqual(parseBatchOutput('<<<1>>> Hello', 0), []), 'prompt.batchParse-zero-expected', 'expectedCount=0 must return []', { seed });
    check(deepEqual(parseBatchOutput('<<<1>>> Hello', -r.int(1, 5)), []), 'prompt.batchParse-neg-expected', 'negative expectedCount must return []', { seed });

    const nFull = r.int(2, 8);
    const fullExpected = [];
    const fullParts = [];
    const literalSlot = r.int(0, nFull - 1);
    for (let i = 0; i < nFull; i++) {
      let base = `${r.pick(CLEAN_TRANSLATIONS)} [S${seed}-${i}]`;
      if (i === literalSlot) {
        base = `Check value <<< threshold and <<<tag>>> here [S${seed}-${i}].`;
      }
      fullExpected.push(base);
      let seg = base;
      if (i !== literalSlot && r.bool(0.3)) seg = `**${seg}**`;
      if (i !== literalSlot && r.bool(0.25)) seg = `"${seg}"`;
      fullParts.push(`<<<${i + 1}>>>\n${seg}`);
    }
    let rawFull = fullParts.join('\n');
    if (r.bool(0.45)) rawFull = `Here are the translations:\n${rawFull}`;
    if (r.bool(0.65)) {
      const fenceLang = r.pick(['', 'text', 'markdown']);
      rawFull = `\`\`\`${fenceLang}\n${rawFull}\n\`\`\``;
    }
    if (r.bool(0.7)) {
      const tag = r.pick(['think', 'thought', 'reasoning']);
      const decoy = r.bool(0.5) ? ' considering <<<1>>> and <<<2>>> first ' : ' checking glossary ';
      rawFull = `<${tag}>step ${seed}${decoy}</${tag}>\n${rawFull}`;
    }

    const parsedFull1 = parseBatchOutput(rawFull, nFull);
    const parsedFull2 = parseBatchOutput(rawFull, nFull);
    check(deepEqual(parsedFull1, parsedFull2), 'prompt.batchParse-deterministic', 'parseBatchOutput not deterministic', { seed, nFull });
    check(
      Array.isArray(parsedFull1) && parsedFull1.length === nFull,
      'prompt.batchParse-full-length',
      `expected length-${nFull} array on valid batch, got ${JSON.stringify(parsedFull1)}`,
      { seed, nFull, rawFull: rawFull.slice(0, 160) }
    );
    for (let i = 0; i < nFull; i++) {
      check(
        parsedFull1[i] === fullExpected[i],
        'prompt.batchParse-full-exact',
        `slot ${i + 1} mismatch: expected ${JSON.stringify(fullExpected[i])}, got ${JSON.stringify(parsedFull1[i])}`,
        { seed, i, literalSlot, expected: fullExpected[i], got: parsedFull1[i] }
      );
    }

    const unclosedTag = r.pick(['think', 'thought', 'reasoning']);
    const unclosedValid = `<<<1>>> First valid line ${seed}.\n<<<2>>> Second valid line ${seed}.<${unclosedTag}>truncated reasoning <<<3>>>`;
    const parsedUnclosed = parseBatchOutput(unclosedValid, 2);
    check(
      deepEqual(parsedUnclosed, [`First valid line ${seed}.`, `Second valid line ${seed}.`]),
      'prompt.batchParse-unclosed-think',
      `unclosed <${unclosedTag}> corrupted valid slots: ${JSON.stringify(parsedUnclosed)}`,
      { seed, unclosedTag, parsedUnclosed }
    );
    check(
      parseBatchOutput(`<${unclosedTag}>cut off before markers <<<1>>> hello`, 1) === null,
      'prompt.batchParse-only-unclosed-think',
      'unclosed reasoning-only output must return null',
      { seed, unclosedTag }
    );

    const nMiss = r.int(3, 8);
    const allIds = Array.from({ length: nMiss }, (_, i) => i + 1);
    const dropCount = r.int(1, nMiss - 2);
    const droppedSet = new Set(r.shuffle(allIds).slice(0, dropCount));
    const missSegs = [];
    const missExpected = [];
    for (let id = 1; id <= nMiss; id++) {
      if (droppedSet.has(id)) {
        missExpected.push(null);
      } else {
        const txt = `Kept slot ${id} seed ${seed}.`;
        missExpected.push(txt);
        missSegs.push(`<<<${id}>>>\n${txt}`);
      }
    }
    const parsedMiss = parseBatchOutput(missSegs.join('\n'), nMiss);
    check(
      Array.isArray(parsedMiss) && parsedMiss.length === nMiss,
      'prompt.batchParse-missing-length',
      `missing-slot batch returned wrong shape: ${JSON.stringify(parsedMiss)}`,
      { seed, nMiss, dropped: [...droppedSet] }
    );
    for (let i = 0; i < nMiss; i++) {
      check(
        parsedMiss[i] === missExpected[i],
        'prompt.batchParse-zero-block-shift',
        `silent block shift at slot ${i + 1}: expected ${JSON.stringify(missExpected[i])}, got ${JSON.stringify(parsedMiss[i])}`,
        { seed, nMiss, dropped: [...droppedSet], i, parsedMiss }
      );
    }

    const nRef = r.int(3, 7);
    const refOrder = r.shuffle(Array.from({ length: nRef }, (_, i) => i));
    const emptyIdx = refOrder[0];
    const refusalIdx = refOrder[1];
    const refSegs = [];
    const refExpected = [];
    const nonEmptyRefusals = REFUSAL_PHRASES.filter((s) => s.trim().length > 0);
    for (let i = 0; i < nRef; i++) {
      if (i === emptyIdx) {
        refSegs.push(`<<<${i + 1}>>>\n   `);
        refExpected.push(null);
      } else if (i === refusalIdx) {
        refSegs.push(`<<<${i + 1}>>>\n${r.pick(nonEmptyRefusals)}`);
        refExpected.push(null);
      } else {
        const txt = `Valid refusal-test slot ${i + 1} seed ${seed}.`;
        refSegs.push(`<<<${i + 1}>>>\n${txt}`);
        refExpected.push(txt);
      }
    }
    const parsedRef = parseBatchOutput(refSegs.join('\n'), nRef);
    check(
      deepEqual(parsedRef, refExpected),
      'prompt.batchParse-empty-and-refusal-null',
      `empty/refusal slots not nulled in-place: expected ${JSON.stringify(refExpected)}, got ${JSON.stringify(parsedRef)}`,
      { seed, nRef, emptyIdx, refusalIdx, parsedRef }
    );

    const nDup = r.int(2, 6);
    const dupId = r.int(1, nDup);
    const dupParts = [];
    for (let id = 1; id <= nDup; id++) {
      dupParts.push(`<<<${id}>>> Line ${id} alpha.`);
      if (id === dupId) dupParts.push(`<<<${id}>>> Duplicate line ${id} beta.`);
    }
    check(
      parseBatchOutput(dupParts.join('\n'), nDup) === null,
      'prompt.batchParse-reject-duplicate',
      `duplicate ID <<<${dupId}>>> was not rejected with null`,
      { seed, nDup, dupId }
    );

    const nOuo = r.int(2, 6);
    const swapPos = r.int(0, nOuo - 2);
    const ouoIds = Array.from({ length: nOuo }, (_, i) => i + 1);
    [ouoIds[swapPos], ouoIds[swapPos + 1]] = [ouoIds[swapPos + 1], ouoIds[swapPos]];
    const ouoRaw = ouoIds.map((id) => `<<<${id}>>> Text for ${id}.`).join('\n');
    check(
      parseBatchOutput(ouoRaw, nOuo) === null,
      'prompt.batchParse-reject-out-of-order',
      `out-of-order IDs ${JSON.stringify(ouoIds)} were not rejected with null`,
      { seed, nOuo, ouoIds }
    );

    const nOor = r.int(2, 5);
    const zeroRaw = `<<<0>>> Zero slot.\n<<<1>>> Valid one.`;
    const highId = nOor + r.int(1, 4);
    const highRaw = `<<<1>>> Valid one.\n<<<${highId}>>> Out of range.`;
    check(
      parseBatchOutput(zeroRaw, nOor) === null,
      'prompt.batchParse-reject-id-zero',
      'out-of-range ID <<<0>>> was not rejected with null',
      { seed, nOor }
    );
    check(
      parseBatchOutput(highRaw, nOor) === null,
      'prompt.batchParse-reject-id-high',
      `out-of-range ID <<<${highId}>>> (> ${nOor}) was not rejected with null`,
      { seed, nOor, highId }
    );

    for (const badRaw of ['Plain untagged translation without markers.', '', '   ', null, undefined, '<think>only thoughts</think>']) {
      check(
        parseBatchOutput(badRaw, 2) === null,
        'prompt.batchParse-reject-zero-markers',
        `zero-marker input ${JSON.stringify(badRaw)} did not return null`,
        { seed, badRaw }
      );
    }
  });

  await runPart(violations, () => {
    const extractGlossaryCandidates = promptMod?.extractGlossaryCandidates;
    check(
      typeof extractGlossaryCandidates === 'function',
      'prompt.extractGlossaryCandidates-exported',
      'prompt.js must export extractGlossaryCandidates(blocksOrPages, opts?)',
      { seed }
    );

    const r = createRng('prompt:p7-glossary-miner', seed);

    for (const badInput of [
      null,
      undefined,
      [],
      new Map(),
      new Set(),
      {},
      [null, undefined, {}, { text: '' }, { text: '   ' }, { text: 42 }],
      [{ blocks: null }, { blocks: [null, undefined, { text: '' }] }],
    ]) {
      const res = extractGlossaryCandidates(badInput);
      check(
        Array.isArray(res) && res.length === 0,
        'prompt.miner-empty-malformed-safe',
        `extractGlossaryCandidates did not return [] for empty/malformed input`,
        { seed, got: res }
      );
    }

    const DOMAIN_POOL = [
      ['Position basse', 'position basse'],
      ['Échauffement', 'echauffement'],
      ['Avant-bras', 'avant-bras'],
      ['Gainage lombaire', 'gainage lombaire'],
      ['Répétitions lentes', 'repetitions lentes'],
      ['Série complète', 'serie complete'],
      ['Amplitude maximale', 'amplitude maximale'],
      ['Tractions pronation', 'tractions pronation'],
      ['Pompes inclinées', 'pompes inclinees'],
      ['Développé couché', 'developpe couche'],
    ];
    const STOPWORD_POOL = [
      'the', 'and', 'for', 'with', 'from', 'that', 'this',
      'les', 'des', 'pour', 'avec', 'dans', 'une', 'sur',
      'der', 'die', 'das', 'und', 'mit', 'von', 'für',
      'los', 'las', 'para', 'con', 'por', 'una',
      'che', 'per', 'della', 'del',
    ];
    const NOISE_POOL = ['1234', '42.5%', '---', '•••', '1 / 12', '!!! ???', '98,76', '==='];
    const OVERSIZED_POOL = [
      'Superlongueexpressiontechniqueininterrompuedepassantcinquante',
      'une petite phrase de sept mots simples',
      'Pour proteger le bas du dos, gardez toujours le ventre gaine pendant toute la montee et respirez calmement.',
    ];

    const shuffledDomain = r.shuffle(DOMAIN_POOL);
    const existingPairs = shuffledDomain.slice(0, 2);
    const activeLabels = shuffledDomain.slice(2, 5);
    const activeHeadings = shuffledDomain.slice(5, 7);
    const activeTerms = shuffledDomain.slice(7, 9);

    const existingGlossaryRaw = [
      `${existingPairs[0][0]} = Existing Target One`,
      `${existingPairs[1][1].toUpperCase()} = Existing Target Two`,
    ].join('\n');
    const existingGlossary = parseGlossary(existingGlossaryRaw);
    const existingKeys = new Set(existingGlossary.map((e) => e.key));

    const numPages = r.int(3, 6);
    const pageBuckets = Array.from({ length: numPages }, (_, idx) => ({ page: idx + 1, blocks: [] }));
    let nextBlockId = 0;
    const pushBlock = (pageIdx, blk) => {
      pageBuckets[pageIdx].blocks.push({ id: nextBlockId++, ...blk });
    };

    const pickVariant = ([accented, unaccented], idx) => {
      const modes = [accented.toUpperCase(), accented, unaccented.toLowerCase(), unaccented.toUpperCase()];
      return modes[idx % modes.length];
    };

    for (const pair of existingPairs) {
      for (let k = 0; k < 4; k++) {
        pushBlock(k % numPages, { kind: 'label', text: pickVariant(pair, k), size: 12, bold: true });
      }
    }

    const expectedActiveCounts = new Map();
    for (const pair of activeLabels) {
      const cnt = r.int(3, 4);
      expectedActiveCounts.set(normText(pair[0]), cnt);
      for (let k = 0; k < cnt; k++) {
        pushBlock((k + r.int(0, numPages - 1)) % numPages, {
          kind: 'label',
          text: pickVariant(pair, k),
          size: 12,
          bold: true,
        });
      }
    }

    for (const pair of activeHeadings) {
      const cnt = r.int(2, 3);
      expectedActiveCounts.set(normText(pair[0]), cnt);
      for (let k = 0; k < cnt; k++) {
        pushBlock((k + 1) % numPages, {
          kind: 'prose',
          text: pickVariant(pair, k % 2),
          size: 16,
          bold: true,
        });
      }
    }

    for (const pair of activeTerms) {
      const cnt = r.int(3, 4);
      expectedActiveCounts.set(normText(pair[0]), cnt);
      for (let k = 0; k < cnt; k++) {
        pushBlock(k % numPages, {
          kind: 'prose',
          text: k % 2 === 0 ? pair[0] : pair[1],
          size: 10.5,
          bold: false,
        });
      }
    }

    for (let k = 0; k < 3; k++) {
      pushBlock(k % numPages, { kind: 'label', text: 'ZETA REPERE', size: 12, bold: true });
      pushBlock(k % numPages, { kind: 'label', text: 'ALPHA REPERE', size: 12, bold: true });
    }
    expectedActiveCounts.set(normText('ZETA REPERE'), 3);
    expectedActiveCounts.set(normText('ALPHA REPERE'), 3);

    pushBlock(0, { kind: 'label', text: 'ETIQUETTE UNIQUE', size: 12, bold: true });

    pushBlock(1 % numPages, { kind: 'prose', text: 'remarque isolee', size: 10.5, bold: false });
    const singletonProseKey = normText('remarque isolee');

    const preserveSentinels = [
      { kind: 'label', text: 'Formule Tensorielle', preserve: true, preserveReason: 'math', size: 12, bold: true },
      { kind: 'prose', text: 'matrice inverse', preserve: true, preserveReason: 'math', size: 11, bold: false },
      { kind: 'prose', text: 'const step = 1', preserve: true, preserveReason: 'code', size: 10, bold: false },
    ];
    const hiddenSentinels = [
      { kind: 'label', text: 'Repere Masque', hidden: true, size: 12, bold: true },
      { kind: 'prose', text: 'note cachee', hidden: true, size: 10.5, bold: false },
    ];
    for (let k = 0; k < 5; k++) {
      for (const ps of preserveSentinels) pushBlock(k % numPages, { ...ps });
      for (const hs of hiddenSentinels) pushBlock(k % numPages, { ...hs });
    }
    const preserveOnlyKeys = new Set(preserveSentinels.map((s) => normText(s.text)));
    const hiddenOnlyKeys = new Set(hiddenSentinels.map((s) => normText(s.text)));

    const pickedStopwords = r.shuffle(STOPWORD_POOL).slice(0, 8);
    const stopwordKeys = new Set(STOPWORD_POOL.map((w) => normText(w)));
    for (let k = 0; k < 5; k++) {
      for (const sw of pickedStopwords) {
        pushBlock(k % numPages, { kind: k % 2 === 0 ? 'prose' : 'label', text: sw, size: 10.5, bold: false });
      }
      for (const ns of NOISE_POOL) {
        pushBlock(k % numPages, { kind: k % 2 === 0 ? 'label' : 'prose', text: ns, size: 11, bold: false });
      }
      for (const ov of OVERSIZED_POOL) {
        pushBlock(k % numPages, { kind: 'prose', text: ov, size: 10.5, bold: false });
      }
    }
    const oversizedFullKeys = new Set(OVERSIZED_POOL.map((s) => normText(s)));

    const pagesArr = pageBuckets.map((pg) => ({ page: pg.page, blocks: r.shuffle(pg.blocks) }));
    const pagesMap = new Map(pagesArr.map((pg) => [pg.page, pg]));
    const pagesSet = new Set(pagesArr);
    const flatBlocks = pagesArr.flatMap((pg) => pg.blocks);

    const pagesSnap = structuredClone(pagesArr);
    const flatSnap = structuredClone(flatBlocks);
    const glossSnap = structuredClone(existingGlossary);

    const baseOpts = {
      existingGlossary,
      maxCandidates: 25,
      minCount: 2,
      minLabelCount: 1,
      sourceLang: r.pick(['auto', 'fr', 'en']),
    };

    const out1 = extractGlossaryCandidates(pagesArr, baseOpts);
    const out2 = extractGlossaryCandidates(pagesArr, baseOpts);
    const outMap = extractGlossaryCandidates(pagesMap, baseOpts);
    const outSet = extractGlossaryCandidates(pagesSet, baseOpts);
    const outFlat = extractGlossaryCandidates(flatBlocks, baseOpts);

    const mCtx = { seed, numPages, outLen: out1?.length, flatLen: outFlat?.length };

    check(deepEqual(pagesArr, pagesSnap), 'prompt.miner-no-mutate-pages', 'extractGlossaryCandidates mutated input pages array', mCtx);
    check(deepEqual(flatBlocks, flatSnap), 'prompt.miner-no-mutate-blocks', 'extractGlossaryCandidates mutated input flat blocks array', mCtx);
    check(deepEqual(existingGlossary, glossSnap), 'prompt.miner-no-mutate-glossary', 'extractGlossaryCandidates mutated existingGlossary array', mCtx);
    check(deepEqual(out1, out2), 'prompt.miner-deterministic', 'extractGlossaryCandidates not deterministic across identical calls', mCtx);
    check(deepEqual(outMap, out1), 'prompt.miner-map-equiv', 'Map<pageNum, {blocks}> output diverged from pages array output', mCtx);
    check(deepEqual(outSet, out1), 'prompt.miner-iterable-equiv', 'Set<{blocks}> iterable output diverged from pages array output', mCtx);

    const validateCandidates = (list, cap, label) => {
      check(Array.isArray(list), 'prompt.miner-returns-array', `${label}: did not return array`, { ...mCtx, label });
      check(list.length <= cap, 'prompt.miner-maxCandidates-bound', `${label}: length ${list.length} > maxCandidates ${cap}`, { ...mCtx, label, len: list.length, cap });

      const seenNorm = new Set();
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        check(
          c && typeof c === 'object' &&
          typeof c.term === 'string' && c.term.length > 0 && c.term === c.term.trim(),
          'prompt.miner-valid-term',
          `${label}: invalid candidate term at index ${i}: ${JSON.stringify(c)}`,
          { ...mCtx, label, i, c }
        );
        check(
          Number.isInteger(c.count) && c.count >= 1,
          'prompt.miner-valid-count',
          `${label}: invalid count at index ${i}: ${c.count}`,
          { ...mCtx, label, i, c }
        );
        check(
          c.kind === 'label' || c.kind === 'heading' || c.kind === 'term',
          'prompt.miner-valid-kind',
          `${label}: invalid kind "${c.kind}" at index ${i}`,
          { ...mCtx, label, i, c }
        );
        check(
          isFiniteNum(c.score) && c.score > 0,
          'prompt.miner-valid-score',
          `${label}: invalid score ${c.score} at index ${i}`,
          { ...mCtx, label, i, c }
        );

        const words = c.term.split(/\s+/).filter(Boolean);
        check(c.term.length <= 48, 'prompt.miner-max-chars-48', `${label}: oversized term (${c.term.length} chars): ${c.term}`, { ...mCtx, label, term: c.term });
        check(words.length <= 5, 'prompt.miner-max-words-5', `${label}: oversized term (${words.length} words): ${c.term}`, { ...mCtx, label, term: c.term });
        check(/\p{L}/u.test(c.term) && !isNoiseText(c.term), 'prompt.miner-no-noise', `${label}: noise/non-letter term emitted: ${JSON.stringify(c.term)}`, { ...mCtx, label, term: c.term });

        const nk = normText(c.term);
        check(nk.length > 0 && !seenNorm.has(nk), 'prompt.miner-nfd-dedup', `${label}: duplicate NFD key "${nk}" for "${c.term}"`, { ...mCtx, label, nk, term: c.term });
        seenNorm.add(nk);

        check(!existingKeys.has(nk), 'prompt.miner-excludes-existing-glossary', `${label}: emitted existing glossary term "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!preserveOnlyKeys.has(nk), 'prompt.miner-skips-preserve', `${label}: emitted preserve:true term "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!hiddenOnlyKeys.has(nk), 'prompt.miner-skips-hidden', `${label}: emitted hidden:true term "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!stopwordKeys.has(nk), 'prompt.miner-skips-stopwords', `${label}: emitted stopword "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!oversizedFullKeys.has(nk), 'prompt.miner-skips-oversized', `${label}: emitted oversized prose "${c.term}"`, { ...mCtx, label, term: c.term });
        check(nk !== singletonProseKey, 'prompt.miner-respects-minCount', `${label}: emitted count-1 prose block "${c.term}" with minCount=2`, { ...mCtx, label, term: c.term });

        if (i > 0) {
          const prev = list[i - 1];
          const ordered = prev.score > c.score || (prev.score === c.score && prev.term < c.term);
          check(
            ordered,
            'prompt.miner-sort-order',
            `${label}: invalid sort order at [${i - 1},${i}]: (${prev.score}, ${JSON.stringify(prev.term)}) before (${c.score}, ${JSON.stringify(c.term)})`,
            { ...mCtx, label, i, prev, cur: c }
          );
        }
      }
      return seenNorm;
    };

    const pagesNormSet = validateCandidates(out1, 25, 'pagesArr');
    const flatNormSet = validateCandidates(outFlat, 25, 'flatBlocks');

    const byKeyPages = new Map(out1.map((c) => [normText(c.term), c]));
    for (const [expKey, expCount] of expectedActiveCounts) {
      check(
        pagesNormSet.has(expKey) && flatNormSet.has(expKey),
        'prompt.miner-recalls-recurring',
        `expected recurring term "${expKey}" missing from candidates`,
        { ...mCtx, expKey, gotKeys: [...pagesNormSet] }
      );
      const got = byKeyPages.get(expKey);
      if (got) {
        check(
          got.count >= expCount,
          'prompt.miner-merges-nfd-counts',
          `term "${expKey}" count=${got.count} < expected merged count ${expCount}`,
          { ...mCtx, expKey, gotCount: got.count, expCount }
        );
      }
    }

    const singleLabelKey = normText('ETIQUETTE UNIQUE');
    check(
      pagesNormSet.has(singleLabelKey),
      'prompt.miner-minLabelCount-1-includes',
      'single-occurrence label excluded despite minLabelCount=1',
      mCtx
    );
    const stricterOut = extractGlossaryCandidates(pagesArr, { ...baseOpts, minLabelCount: 2 });
    const stricterKeys = new Set(stricterOut.map((c) => normText(c.term)));
    check(
      !stricterKeys.has(singleLabelKey),
      'prompt.miner-minLabelCount-2-excludes',
      'single-occurrence label emitted despite minLabelCount=2',
      { ...mCtx, stricterOut }
    );

    const maxCand = r.int(2, 6);
    const capped = extractGlossaryCandidates(pagesArr, { ...baseOpts, maxCandidates: maxCand });
    validateCandidates(capped, maxCand, 'capped');
    check(
      capped.length === Math.min(maxCand, out1.length) && deepEqual(capped, out1.slice(0, maxCand)),
      'prompt.miner-maxCandidates-slice',
      `maxCandidates=${maxCand} output did not equal top-${maxCand} slice`,
      { ...mCtx, maxCand, cappedLen: capped.length }
    );

    const defaultOut = extractGlossaryCandidates(pagesArr);
    check(
      Array.isArray(defaultOut) && defaultOut.length > 0 && defaultOut.length <= 20,
      'prompt.miner-default-opts',
      `default extractGlossaryCandidates(pagesArr) returned invalid length ${defaultOut?.length}`,
      { ...mCtx, defaultLen: defaultOut?.length }
    );
  });

  await runPart(violations, async () => {
    const extractGlossaryCandidates = promptMod?.extractGlossaryCandidates;
    check(
      typeof extractGlossaryCandidates === 'function',
      'prompt.p8-glossary-clean-exported',
      'prompt.js must export extractGlossaryCandidates',
      { seed }
    );

    const r = createRng('prompt:p8-glossary-clean', seed);
    const AT_NOISE_POOL = ['@mphora', '@dition', 'edit@ion', 'scan@pdf', '@lpha', 'm@thode'];
    const MIXED_TYPO_POOL = [
      '8O EXERCICES', '8O MOVEMENTS', 'PR0GRAMME', 'S3RIES LENTES',
      'N1VEAU FORT', 'M0UVEMENT CLE', '3XERCICE RAPIDE', 'F0RCE PURE',
    ];
    const QUIZ_FRAG_POOL = [
      'a) très dur ?', 'b) moyen ?', 'c) facile ?', 'd) assez simple',
      'e) impossible ?', 'A) trop lent ?', 'C) bien maitrise',
    ];
    const CLEAN_VALID_POOL = [
      'VARIANTE 1', 'NIVEAU 2', 'POSITION BASSE', 'POSITION HAUTE',
      'PHASE 3', 'CHAPITRE 2', 'SERIE 4', 'ETAPE 1',
    ];

    const pickedAt = r.shuffle(AT_NOISE_POOL).slice(0, 3);
    const pickedMixed = r.shuffle(MIXED_TYPO_POOL).slice(0, 3);
    const pickedQuiz = r.shuffle(QUIZ_FRAG_POOL).slice(0, 3);
    const pickedValid = r.shuffle(CLEAN_VALID_POOL).slice(0, 4);
    if (!pickedAt.includes('@mphora')) pickedAt[0] = '@mphora';
    if (!pickedMixed.includes('8O EXERCICES')) pickedMixed[0] = '8O EXERCICES';
    if (!pickedQuiz.includes('a) très dur ?')) pickedQuiz[0] = 'a) très dur ?';
    if (!pickedValid.includes('VARIANTE 1')) pickedValid[0] = 'VARIANTE 1';
    if (!pickedValid.includes('NIVEAU 2')) pickedValid[1] = 'NIVEAU 2';

    const numPages = r.int(3, 5);
    const pages = Array.from({ length: numPages }, (_, idx) => ({ page: idx + 1, blocks: [] }));
    let blkId = 0;
    const addBlk = (pIdx, text, kind, size = 11) => {
      pages[pIdx].blocks.push({ id: blkId++, text, kind, size, bold: kind === 'label' });
    };

    for (const term of pickedAt) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk(k % numPages, term, k === 0 ? 'label' : 'prose', 12);
    }
    for (const term of pickedMixed) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk((k + 1) % numPages, term, k % 2 === 0 ? 'label' : 'prose', 12);
    }
    for (const term of pickedQuiz) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk((k + 2) % numPages, term, 'prose', 11);
    }

    for (const term of pickedValid) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk((k + r.int(0, numPages - 1)) % numPages, term, k === 0 ? 'label' : 'prose', 12);
    }

    const shuffledPages = pages.map((pg) => ({ page: pg.page, blocks: r.shuffle(pg.blocks) }));
    const snap = structuredClone(shuffledPages);

    const atKeys = new Set(pickedAt.map((s) => normText(s)));
    const mixedKeys = new Set(pickedMixed.map((s) => normText(s)));
    const quizKeys = new Set(pickedQuiz.map((s) => normText(s)));
    const validKeys = new Set(pickedValid.map((s) => normText(s)));

    const configs = [
      { name: 'default', opts: undefined },
      { name: 'minLabel1', opts: { maxCandidates: 25, minCount: 2, minLabelCount: 1 } },
      { name: 'minLabel2', opts: { maxCandidates: 25, minCount: 2, minLabelCount: 2 } },
    ];
    const outputs = configs.map((cfg) => {
      const out = cfg.opts ? extractGlossaryCandidates(shuffledPages, cfg.opts) : extractGlossaryCandidates(shuffledPages);
      const out2 = cfg.opts ? extractGlossaryCandidates(shuffledPages, cfg.opts) : extractGlossaryCandidates(shuffledPages);
      check(deepEqual(out, out2), 'prompt.p8-glossary-deterministic', `non-deterministic output for ${cfg.name}`, { seed, cfg: cfg.name });
      return { name: cfg.name, out };
    });
    check(deepEqual(shuffledPages, snap), 'prompt.p8-glossary-no-mutate', 'extractGlossaryCandidates mutated input pages', { seed });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        for (const c of out) {
          const nk = normText(c.term);
          check(!c.term.includes('@') && !atKeys.has(nk), 'prompt.p8-glossary-excludes-at-noise', `${name} leaked "@" OCR noise term "${c.term}"`, { seed, cfg: name, term: c.term });
        }
      }
    });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        for (const c of out) {
          const nk = normText(c.term);
          check(!mixedKeys.has(nk), 'prompt.p8-glossary-excludes-mixed-digit-letter', `${name} leaked mixed digit-letter OCR typo "${c.term}"`, { seed, cfg: name, term: c.term });
        }
      }
    });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        for (const c of out) {
          const nk = normText(c.term);
          check(!/^[a-e]\)\s/i.test(c.term) && !quizKeys.has(nk), 'prompt.p8-glossary-excludes-quiz-fragment', `${name} leaked quiz fragment "${c.term}"`, { seed, cfg: name, term: c.term });
        }
      }
    });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        const emittedKeys = new Set(out.map((c) => normText(c.term)));
        for (const vk of validKeys) {
          check(
            emittedKeys.has(vk),
            'prompt.p8-glossary-keeps-valid-numbered-terms',
            `${name} dropped valid recurring term "${vk}" while filtering OCR noise`,
            { seed, cfg: name, vk, got: out.map((c) => c.term) }
          );
        }
      }
    });
  });

  await runPart(violations, () => {
    const extractGlossaryCandidates = promptMod?.extractGlossaryCandidates;
    check(typeof extractGlossaryCandidates === 'function', 'prompt.tiger-miner-exported', 'extractGlossaryCandidates not exported', { seed });
    const r = createRng('prompt:tiger-miner-bounds', seed);

    const cycSelf = [{ kind: 'label', text: `CycleAlpha ${seed}` }];
    cycSelf.push(cycSelf);

    const mutualA = [{ kind: 'label', text: `MutualBeta ${seed}` }];
    const mutualB = [mutualA, { kind: 'label', text: `MutualGamma ${seed}` }];
    mutualA.push(mutualB);

    const nestDepth = r.int(64, 128);
    let deepNested = [{ kind: 'label', text: `DeepLeaf ${seed}` }];
    for (let d = 0; d < nestDepth; d++) deepNested = [deepNested];
    const deepRoot = [{ kind: 'label', text: `ShallowRoot ${seed}` }, deepNested];

    const outSelf1 = extractGlossaryCandidates(cycSelf);
    const outSelf2 = extractGlossaryCandidates(cycSelf);
    const outMutual = extractGlossaryCandidates(mutualA);
    const outDeep = extractGlossaryCandidates(deepRoot);

    check(Array.isArray(outSelf1) && deepEqual(outSelf1, outSelf2), 'prompt.tiger-miner-cycle-deterministic', 'cyclic array extractGlossaryCandidates failed or non-deterministic', { seed });
    check(
      outSelf1.some((c) => normText(c.term) === normText(`CycleAlpha ${seed}`)),
      'prompt.tiger-miner-cycle-preserves-shallow',
      'cyclic array failed to collect shallow valid label',
      { seed, outSelf1 }
    );
    check(
      Array.isArray(outMutual) && outMutual.some((c) => normText(c.term) === normText(`MutualBeta ${seed}`)),
      'prompt.tiger-miner-mutual-cycle-bounded',
      'mutual cyclic arrays failed bounded termination or dropped shallow label',
      { seed, outMutual }
    );
    check(
      Array.isArray(outDeep) && outDeep.some((c) => normText(c.term) === normText(`ShallowRoot ${seed}`)),
      'prompt.tiger-miner-deep-nesting-bounded',
      `deeply nested array (depth=${nestDepth}) failed bounded termination or dropped shallow label`,
      { seed, nestDepth, outDeep }
    );
  });
}

function createVirtualClock() {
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

async function runPoolSeed(seed, rng, violations) {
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

let probeFontsPromise = null;
async function getProbeFonts() {
  if (!probeFontsPromise) {
    probeFontsPromise = (async () => {
      const doc = await PDFDocument.create();
      return {
        Helvetica: await doc.embedFont(StandardFonts.Helvetica),
        TimesRoman: await doc.embedFont(StandardFonts.TimesRoman),
        Courier: await doc.embedFont(StandardFonts.Courier),
      };
    })();
  }
  return probeFontsPromise;
}

const DST_PDF_LOAD_OPTS = { parseSpeed: ParseSpeeds.Fastest };
const DST_PDF_SAVE_OPTS = { useObjectStreams: false };

const staticSinglePdfCache = new Map();
async function getStaticSinglePagePdf(w, h, fontName = 'Helvetica', rotAngle = 0) {
  const key = `${w}x${h}@${rotAngle}:${fontName}`;
  const hit = staticSinglePdfCache.get(key);
  if (hit) return hit;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(fontName === 'TimesRoman' ? StandardFonts.TimesRoman : StandardFonts.Helvetica);
  const page = doc.addPage([w, h]);
  if (rotAngle !== 0) page.setRotation(degrees(rotAngle));
  page.drawText(`Static base ${w}x${h} r${rotAngle}`, { x: 24, y: h - 36, size: 11, font, color: rgb(0.1, 0.1, 0.1) });
  const bytes = await doc.save(DST_PDF_SAVE_OPTS);
  const loaded = await PDFDocument.load(bytes, DST_PDF_LOAD_OPTS);
  const baseOps = await inspectPdfPage(loaded, 0);
  const entry = { bytes, baseOps };
  staticSinglePdfCache.set(key, entry);
  return entry;
}

const staticMultiPdfCache = new Map();
async function getStaticMultiPagePdf(dims) {
  const key = dims.map(([w, h]) => `${w}x${h}`).join('|');
  const hit = staticMultiPdfCache.get(key);
  if (hit) return hit;
  const srcDoc = await PDFDocument.create();
  const baseFont = await srcDoc.embedFont(StandardFonts.Helvetica);
  for (let p = 0; p < dims.length; p++) {
    const [w, h] = dims[p];
    const page = srcDoc.addPage([w, h]);
    page.drawText(`Synthetic page ${p + 1}`, { x: 36, y: h - 48, size: 12, font: baseFont, color: rgb(0.1, 0.1, 0.1) });
  }
  const bytes = await srcDoc.save(DST_PDF_SAVE_OPTS);
  if (staticMultiPdfCache.size < 128) staticMultiPdfCache.set(key, bytes);
  return bytes;
}

const staticTigerTtfCache = new Map();
const TIGER_CMAP4_CPS = [0x20, 0x41, 0x42, 0x43, 0x44, 0x61, 0x62, 0xE9, 0x4E2D, 0x65E5];
function getStaticTigerCmapTtf(locaFormat) {
  let bytes = staticTigerTtfCache.get(locaFormat);
  if (!bytes) {
    bytes = buildDstSyntheticTtf(TIGER_CMAP4_CPS, { includeFormat12: false, locaFormat }).bytes;
    staticTigerTtfCache.set(locaFormat, bytes);
  }
  return bytes;
}

const dstSyntheticTtfCache = new Map();
function getCachedDstSyntheticTtf(ttfCjk, locaFormat, includeFormat12, baseCps) {
  const key = `${ttfCjk}|${locaFormat}|${includeFormat12 ? 1 : 0}`;
  let entry = dstSyntheticTtfCache.get(key);
  if (!entry) {
    entry = buildDstSyntheticTtf([...baseCps], {
      postscriptName: `DstSynthL${locaFormat}F${includeFormat12 ? 12 : 4}`,
      locaFormat,
      includeFormat12,
      compositeCp: 0x00E9,
    });
    dstSyntheticTtfCache.set(key, entry);
  }
  return entry;
}

const HB_EXT_WORDS_STR = (() => {
  const words = [];
  for (let i = 0; i < 11; i++) {
    let w = '';
    for (let j = 0; j < 10; j++) {
      const cp = 0x0100 + i * 10 + j;
      if (cp <= 0x0169) w += String.fromCodePoint(cp);
    }
    if (w) words.push(w);
  }
  return words.join(' ');
})();

const SINGLELINE_EXPORT_POOL = [
  'Hello world — simple English prose for layout verification.',
  'Café naïve résumé œuvre · Łódź · č ž š · ß ñ ü ø € £ § © ™',
  '“Smart quotes” and ‘apostrophes’ — with em–dashes… and bullets • item',
  'VARIANT≡1 · −5°C · 一二三四五六七八九十 · non\u00A0breaking',
  '日本語のテキストと English mixed together 🔥🎉🚀',
  'Ελληνικά κείμενα and Кириллица текст with ASCII fallback',
  '日本語だけ 🎉🔥',
  'BOTTOM POSITION',
  'Supercalifragilisticexpialidocious-1234567890-unbreakable-token',
];

const MULTILINE_EXPORT_POOL = [
  'SECTION 1\nOVERVIEW',
  'COL A\tCOL B',
  'Line one\r\nLine two with café',
];

async function runExportSeed(seed, rng, violations) {
  const probeFonts = await getProbeFonts();

  await runPart(violations, () => {
    const controlChars = ['', '\n', '\r\n', '\t', '\u00A0', '\u00AD', '\u200B', '\uFEFF'];
    const winSamples = Array.from({ length: 6 }, () => {
      const a = rng.pick(SINGLELINE_EXPORT_POOL);
      const b = rng.pick(UNICODE_FRAGMENTS);
      const c = rng.pick(controlChars);
      return `${a}${c}${b}`;
    });

    for (const raw of winSamples) {
      const safe = winAnsi(raw);
      check(typeof safe === 'string', 'export.winAnsi-string', 'winAnsi must return string', { raw });
      check(winAnsi(safe) === safe, 'export.winAnsi-idempotent', `winAnsi not idempotent on ${JSON.stringify(raw)}`, { raw, safe });
      for (const [fontName, font] of Object.entries(probeFonts)) {
        try {
          font.encodeText(safe);
          font.widthOfTextAtSize(safe, 12);
        } catch (err) {
          check(
            false,
            'export.winAnsi-standardfont-encodable',
            `winAnsi output failed ${fontName} encoding: ${err.message}`,
            { fontName, raw, safe }
          );
        }
      }
    }
    const exactWin = winAnsi('VARIANT≡三 café č');
    check(
      exactWin === 'VARIANTE3 café c',
      'export.winAnsi-exact-translit',
      `winAnsi("VARIANT≡三 café č") returned ${JSON.stringify(exactWin)}, expected "VARIANTE3 café c"`,
      { seed, exactWin }
    );
  });

  const pageCount = rng.int(1, 5);
  const dims = [];

  for (let p = 0; p < pageCount; p++) {
    const [w, h] = rng.bool(0.75) ? rng.pick(PAGE_PRESETS) : [rng.int(380, 860), rng.int(480, 960)];
    dims.push([w, h]);
  }
  const origBytes = await getStaticMultiPagePdf(dims);

  const useMap = rng.bool(0.5);
  const pageMap = useMap ? new Map() : {};
  const setPage = (n, arr) => { if (useMap) pageMap.set(n, arr); else pageMap[n] = arr; };

  let totalBlocks = 0;
  for (let p = 1; p <= pageCount; p++) {
    if (pageCount > 1 && rng.bool(0.28)) {
      if (rng.bool(0.5)) setPage(p, []);
      continue;
    }
    const [w, h] = dims[p - 1];
    const blockCount = rng.int(1, 8);
    const blocks = [];
    let cy = 32;

    for (let bi = 0; bi < blockCount; bi++) {
      if (cy > h - 40) break;
      const isLabel = rng.bool(0.32);
      const bw = Math.min(w - 48, rng.int(80, Math.max(90, Math.floor(w * 0.78))));
      const bx = rng.int(20, Math.max(20, Math.floor(w - bw - 20)));
      const bh = isLabel ? rng.int(16, 32) : rng.int(26, 72);
      const tier = isLabel ? undefined : rng.int(0, 1);

      const dark = rng.bool(0.3);
      const bgRgb = dark ? randomColor(rng, 'dark') : randomColor(rng, 'light');
      const fgRgb = dark ? [250, 250, 248] : [22, 22, 24];
      const hasSplit = isLabel && rng.bool(0.25);
      const bgObj = rng.bool(0.1)
        ? undefined
        : {
          bg: bgRgb,
          fg: fgRgb,
          confident: rng.bool(0.85),
          inverted: dark && rng.bool(0.5),
          splitBg: hasSplit
            ? { top: [156, 159, 161], bottom: [255, 255, 255], seamRatio: +rng.float(0.15, 0.55).toFixed(3) }
            : null,
        };

      const tr = rng.bool(0.1)
        ? rng.pick(['', '   ', undefined])
        : isLabel
          ? rng.pick(SINGLELINE_EXPORT_POOL)
          : rng.bool(0.8)
            ? rng.pick(SINGLELINE_EXPORT_POOL)
            : rng.pick(MULTILINE_EXPORT_POOL);
      blocks.push({
        id: bi,
        kind: isLabel ? 'label' : 'prose',
        tier,
        box: { x: bx, y: cy, w: bw, h: Math.min(bh, h - cy - 10) },
        size: isLabel ? rng.float(9, 16) : rng.float(9.5, 14),
        lineHeight: +rng.float(1.15, 1.38).toFixed(2),
        align: isLabel ? 'center' : rng.pick(['left', 'center', 'right', 'justify']),
        indent: !isLabel && rng.bool(0.3) ? rng.int(10, 24) : 0,
        family: rng.pick(['serif', 'sans', 'mono']),
        bold: rng.bool(0.3),
        italic: rng.bool(0.25),
        tr,
        bg: bgObj,
      });
      cy += bh + rng.int(8, 24);
    }
    totalBlocks += blocks.length;
    setPage(p, blocks);
  }

  const fontPref = rng.pick(['auto', 'serif', 'sans']);
  const title = rng.pick(['', `Doc ${seed} — café`, '日本語タイトル 🎉', 'Letter — Title']);

  await runPart(violations, async () => {
    const inplaceBytes = await exportPdf(origBytes, pageMap, { mode: 'overlay', title, fontPref });
    check(inplaceBytes instanceof Uint8Array && inplaceBytes.byteLength > 100, 'export.inplace-bytes', 'invalid inplace output bytes', { seed });

    const reloadedInplace = await PDFDocument.load(inplaceBytes, DST_PDF_LOAD_OPTS);
    check(reloadedInplace.getPageCount() === pageCount, 'export.inplace-page-count', `expected ${pageCount} pages, got ${reloadedInplace.getPageCount()}`, { seed, pageCount });
    for (let i = 0; i < pageCount; i++) {
      const sz = reloadedInplace.getPage(i).getSize();
      check(
        Math.abs(sz.width - dims[i][0]) < 0.01 && Math.abs(sz.height - dims[i][1]) < 0.01,
        'export.inplace-dimensions',
        `page ${i + 1} dims mismatch: got ${sz.width}x${sz.height}, expected ${dims[i][0]}x${dims[i][1]}`,
        { seed, page: i + 1, got: sz, expected: dims[i] }
      );
    }

    const spreadBytes = await exportPdf(origBytes, pageMap, { mode: 'spread', title, fontPref });
    check(spreadBytes instanceof Uint8Array && spreadBytes.byteLength > 100, 'export.spread-bytes', 'invalid spread output bytes', { seed });

    const reloadedSpread = await PDFDocument.load(spreadBytes, DST_PDF_LOAD_OPTS);
    check(reloadedSpread.getPageCount() === pageCount, 'export.spread-page-count', `expected ${pageCount} pages, got ${reloadedSpread.getPageCount()}`, { seed, pageCount });
    for (let i = 0; i < pageCount; i++) {
      const sz = reloadedSpread.getPage(i).getSize();
      check(
        Math.abs(sz.width - dims[i][0] * 2) < 0.01 && Math.abs(sz.height - dims[i][1]) < 0.01,
        'export.spread-dimensions',
        `spread page ${i + 1} dims mismatch: got ${sz.width}x${sz.height}, expected ${dims[i][0] * 2}x${dims[i][1]}`,
        { seed, page: i + 1, got: sz, expected: [dims[i][0] * 2, dims[i][1]] }
      );
    }

    if (seed === 1 || seed % 20 === 0) {
      const { bytes: tinyOrig } = await getStaticSinglePagePdf(612, 792, 'Helvetica', 0);
      const tinyMap = new Map([[1, [
        { kind: 'prose', box: { x: 70, y: 78, w: 240, h: 24 }, size: 13, align: 'left', tr: 'Hello world — VARIANT≡1 · Łódź · café', bg: { bg: [248, 246, 240], fg: [22, 22, 24] } },
        { kind: 'label', box: { x: 100, y: 200, w: 140, h: 22 }, size: 12, align: 'center', tr: 'BOTTOM POSITION', bg: { bg: [18, 18, 18], fg: [246, 246, 244] } },
      ]]]);
      const tinyOut = await exportPdf(tinyOrig, tinyMap, { mode: 'overlay', title: 'Letter Overhead Test' });
      const overhead = tinyOut.byteLength - tinyOrig.byteLength;
      check(
        overhead < 15000,
        'export.inplace-tiny-overhead',
        `vector overlay overhead ${overhead}B exceeded 15000B ceiling`,
        { seed, overhead, origLen: tinyOrig.byteLength, outLen: tinyOut.byteLength }
      );
    }
  });

  await runPart(violations, async () => {
    const labelText = rng.pick(MULTILINE_EXPORT_POOL);
    const labelMap = new Map([[1, [{
      id: 0,
      kind: 'label',
      box: { x: 40, y: 40, w: 180, h: 28 },
      size: 12,
      align: 'center',
      tr: labelText,
      bg: { bg: [24, 24, 26], fg: [250, 250, 248], confident: true },
    }]]]);
    try {
      const bytes = await exportPdf(origBytes, labelMap, { mode: 'overlay', title: 'Label multiline test', fontPref });
      const reloaded = await PDFDocument.load(bytes, DST_PDF_LOAD_OPTS);
      check(reloaded.getPageCount() === pageCount, 'export.multiline-label-pages', 'page count mismatch', { seed, labelText });
    } catch (err) {
      check(
        false,
        'export.multiline-label-no-crash',
        `exportPdf crashed on multiline/tabbed label ${JSON.stringify(labelText)}: ${err.message}`,
        { seed, labelText, totalBlocks }
      );
    }
  });

  const PURE_NONLATIN_POOL = [
    '日本語の翻訳出力を確認します。',
    '这是一段用于测试的中文翻译文本。',
    '한국어 번역 결과의 품질을 확인합니다.',
    'مرحبا بكم في اختبار تصدير المستندات العربية.',
    'Привет мир, проверка экспорта кириллицы.',
    'Ελληνικά κείμενα για επιβεβαίωση εξαγωγής.',
    'שלום עולם, בדיקת יצוא טקסט בעברית.',
    'नमस्ते दुनिया, देवनागरी निर्यात परीक्षण।',
  ];
  const MIXED_NONLATIN_POOL = [
    'Chapter 1: 日本語の見出し',
    'Section 2 — 简体中文说明',
    'Step 3: 한국어 요약',
    'Item 4: ترجمة عربية',
    'Figure 5: Кириллица текст',
    'Table 6: Ελληνικά δεδομένα',
  ];
  const PURE_WINANSI_POOL = [
    'Simple English body paragraph for WinAnsi check.',
    'Café naïve résumé œuvre — “l’été” … 10€ – Łódź',
    'efﬁcient ﬂow oﬀer · 10\u202F000 €\u2009! co\u2011worker −5',
    '',
    '   \t\n  ',
  ];

  await runPart(violations, () => {
    const needsUnicodePlate = exportMod.needsUnicodePlate;
    check(
      typeof needsUnicodePlate === 'function',
      'export.needsUnicodePlate-exported',
      'export.js does not export needsUnicodePlate(text)',
      { seed }
    );
    for (let i = 0; i < 3; i++) {
      const latin = rng.pick(PURE_WINANSI_POOL);
      check(
        needsUnicodePlate(latin) === false,
        'export.needsUnicodePlate-winansi-false',
        `needsUnicodePlate falsely returned true for WinAnsi text ${JSON.stringify(latin)}`,
        { seed, latin }
      );
    }
    for (let i = 0; i < 2; i++) {
      const pure = rng.pick(PURE_NONLATIN_POOL);
      const mixed = rng.pick(MIXED_NONLATIN_POOL);
      check(
        needsUnicodePlate(pure) === true,
        'export.needsUnicodePlate-nonlatin-true',
        `needsUnicodePlate missed pure non-Latin text ${JSON.stringify(pure)}`,
        { seed, pure }
      );
      check(
        needsUnicodePlate(mixed) === true,
        'export.needsUnicodePlate-mixed-true',
        `needsUnicodePlate missed mixed non-Latin text ${JSON.stringify(mixed)}`,
        { seed, mixed }
      );
    }
  });

  const [uW, uH] = rng.pick(PAGE_PRESETS);
  const rotAngle = rng.pick([0, 90, 180, 270]);
  const visW = (rotAngle === 90 || rotAngle === 270) ? uH : uW;
  const visH = (rotAngle === 90 || rotAngle === 270) ? uW : uH;
  const { bytes: uniBytes, baseOps: uniBaseOps } = await getStaticSinglePagePdf(uW, uH, 'Helvetica', rotAngle);

  const pureBlock = {
    id: 0,
    kind: rng.bool(0.35) ? 'label' : 'prose',
    tier: 0,
    box: { x: 24, y: 36, w: Math.min(260, visW - 48), h: 36 },
    size: 12,
    lineHeight: 1.25,
    align: 'left',
    family: 'sans',
    tr: rng.pick(PURE_NONLATIN_POOL),
    bg: { bg: [252, 250, 246], fg: [22, 22, 24], confident: true },
  };
  const mixedBlock = {
    id: 1,
    kind: rng.bool(0.35) ? 'label' : 'prose',
    tier: 0,
    box: { x: 24, y: 92, w: Math.min(260, visW - 48), h: 36 },
    size: 11.5,
    lineHeight: 1.25,
    align: 'left',
    family: 'serif',
    tr: rng.pick(MIXED_NONLATIN_POOL),
    bg: { bg: [24, 28, 36], fg: [248, 248, 246], confident: true },
  };
  const includeLatin = rng.bool(0.6);
  const uniBlocks = [pureBlock, mixedBlock];
  if (includeLatin) {
    uniBlocks.push({
      id: 2,
      kind: 'prose',
      tier: 0,
      box: { x: 24, y: 148, w: Math.min(260, visW - 48), h: 36 },
      size: 11,
      lineHeight: 1.25,
      align: 'left',
      family: 'serif',
      tr: rng.pick(PURE_WINANSI_POOL.slice(0, 3)),
      bg: { bg: [255, 255, 255], fg: [24, 24, 24], confident: true },
    });
  }
  const uniMap = new Map([[1, uniBlocks]]);
  const uniCtx = { seed, uW, uH, rotAngle, includeLatin };

  await runPart(violations, async () => {
    const baseRgb = [rng.int(20, 210), rng.int(20, 210), rng.int(20, 210)];
    const plateW = rng.int(4, 12);
    const plateH = rng.int(4, 10);
    const makeBlockPng = (block) => {
      const shift = (Number(block?.id) || 0) * 19;
      return makeMinimalPng(plateW, plateH, [
        (baseRgb[0] + shift) % 255,
        (baseRgb[1] + shift * 2) % 255,
        (baseRgb[2] + shift * 3) % 255,
      ]);
    };
    const p5Modes = seed === 1 ? ['overlay', 'spread'] : [seed % 2 === 0 ? 'overlay' : 'spread'];
    if (p5Modes.includes('overlay')) {
      const overlayCalled = [];
      const renderUnicodeBlock = (block, spec) => {
        overlayCalled.push(block?.id);
        if (spec !== undefined && spec !== null) {
          check(typeof spec === 'object', 'export.unicode-spec-object', 'renderUnicodeBlock spec must be an object when provided', { ...uniCtx, blockId: block?.id });
        }
        return makeBlockPng(block);
      };

      const overlayOut = await exportPdf(uniBytes, uniMap, { mode: 'overlay', fontPref, renderUnicodeBlock });
      check(
        overlayCalled.includes(0) && overlayCalled.includes(1),
        'export.unicode-callback-invoked',
        `renderUnicodeBlock not called for all non-Latin blocks: called=${JSON.stringify(overlayCalled)}`,
        { ...uniCtx, overlayCalled }
      );
      check(
        !overlayCalled.includes(2),
        'export.unicode-callback-skips-winansi',
        `renderUnicodeBlock unnecessarily called for pure WinAnsi block 2`,
        { ...uniCtx, overlayCalled }
      );
      const reloadedOv = await PDFDocument.load(overlayOut, DST_PDF_LOAD_OPTS);
      check(reloadedOv.getPageCount() === 1, 'export.unicode-overlay-reload', 'overlay Unicode PDF reload page count mismatch', uniCtx);
      const ovOps = await inspectPdfPage(reloadedOv, 0, null, false);
      check(
        ovOps.imageXObjectCount >= 2 && ovOps.imageDoOps >= 2,
        'export.unicode-overlay-image-embedded',
        `expected >=2 embedded Image XObjects & Do ops in overlay PDF, got images=${ovOps.imageXObjectCount}, imageDoOps=${ovOps.imageDoOps}`,
        { ...uniCtx, ovOps }
      );
    }

    if (p5Modes.includes('spread')) {
      const spreadCalled = [];
      const spreadOut = await exportPdf(uniBytes, uniMap, {
        mode: 'spread',
        fontPref,
        renderUnicodeBlock: (block) => { spreadCalled.push(block?.id); return makeBlockPng(block); },
      });
      const reloadedSp = await PDFDocument.load(spreadOut, DST_PDF_LOAD_OPTS);
      check(reloadedSp.getPageCount() === 1, 'export.unicode-spread-reload', 'spread Unicode PDF reload page count mismatch', uniCtx);
      const spSize = reloadedSp.getPage(0).getSize();
      check(
        Math.abs(spSize.width - visW * 2) < 0.5 && Math.abs(spSize.height - visH) < 0.5,
        'export.unicode-spread-dims',
        `spread dims mismatch: got ${spSize.width}x${spSize.height}, expected ${visW * 2}x${visH}`,
        { ...uniCtx, spSize, expected: [visW * 2, visH] }
      );
      const spOps = await inspectPdfPage(reloadedSp, 0, null, false);
      check(
        spreadCalled.includes(0) && spreadCalled.includes(1) && spOps.imageXObjectCount >= 2 && spOps.imageDoOps >= 2,
        'export.unicode-spread-image-embedded',
        `expected >=2 embedded Image XObjects & Do ops in spread PDF, got called=${JSON.stringify(spreadCalled)} images=${spOps.imageXObjectCount} imageDoOps=${spOps.imageDoOps}`,
        { ...uniCtx, spreadCalled, spOps }
      );
    }
  });

  await runPart(violations, async () => {
    const pureOnlyMap = new Map([[1, [pureBlock]]]);
    const baseOps = uniBaseOps;

    const allFbCases = [
      ['omitted', { mode: 'overlay', fontPref }],
      ['returns-null', { mode: 'overlay', fontPref, renderUnicodeBlock: () => null }],
    ];
    const fbCases = seed === 1 ? allFbCases : [allFbCases[seed % 2]];
    for (const [label, opts] of fbCases) {
      const out = await exportPdf(uniBytes, pureOnlyMap, opts);
      const reloaded = await PDFDocument.load(out, DST_PDF_LOAD_OPTS);
      check(reloaded.getPageCount() === 1, 'export.unicode-fallback-reload', `fallback (${label}) reload failed`, { ...uniCtx, label });
      const ops = await inspectPdfPage(reloaded, 0, null, false);
      check(
        ops.fillCount === baseOps.fillCount,
        'export.unicode-fallback-no-blank-cover',
        `fallback (${label}) painted ${ops.fillCount - baseOps.fillCount} blank cover rect(s) over unrenderable non-Latin block`,
        { ...uniCtx, label, baseFills: baseOps.fillCount, outFills: ops.fillCount }
      );
      check(
        ops.imageXObjectCount === baseOps.imageXObjectCount,
        'export.unicode-fallback-no-image',
        `fallback (${label}) unexpectedly embedded image XObjects`,
        { ...uniCtx, label, baseImages: baseOps.imageXObjectCount, outImages: ops.imageXObjectCount }
      );
    }
  });

  const rTtf = createRng('export:p6-ttf', seed);
  const ttfCjk = rTtf.pick(['日本語テスト検証', '中文矢量导出测试', '한국어벡터테스트']);
  const ttfCyr = 'Кириллица';
  const ttfGrk = 'Ελληνικά';
  const ttfComp = 'résumé';
  const extraLatin1 = Array.from({ length: 112 }, (_, i) => 0x0100 + i);
  const arabicSample = 'مرحبا بالعالم';
  const baseCps = new Set();
  for (const s of [' ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,:-!()', ttfCjk, ttfCyr, ttfGrk, ttfComp, arabicSample]) {
    for (const ch of s) baseCps.add(ch.codePointAt(0));
  }
  for (const cp of extraLatin1) baseCps.add(cp);
  for (let cp = 0x0200; cp < 0x0240; cp++) baseCps.add(cp);

  const locaFormat = rTtf.bool(0.5) ? 0 : 1;
  const includeFormat12 = rTtf.bool(0.6);
  const synthTtf = getCachedDstSyntheticTtf(ttfCjk, locaFormat, includeFormat12, baseCps);
  const padBefore = rTtf.int(11, 79);
  const padAfter = rTtf.int(7, 41);
  const paddedTtfBuf = makeNonZeroOffsetBufferView(synthTtf.bytes, padBefore, padAfter);

  await runPart(violations, async () => {
    const isSupportedTrueType = truetypeMod?.isSupportedTrueType;
    const parseTrueType = truetypeMod?.parseTrueType;
    const createMiniFontkit = truetypeMod?.createMiniFontkit;
    const needsComplexShaping = truetypeMod?.needsComplexShaping;
    const canUseVectorUnicodeFont = truetypeMod?.canUseVectorUnicodeFont;
    const embedSubsetTrueType = truetypeMod?.embedSubsetTrueType;
    check(
      typeof isSupportedTrueType === 'function' &&
      typeof parseTrueType === 'function' &&
      typeof createMiniFontkit === 'function' &&
      typeof needsComplexShaping === 'function' &&
      typeof canUseVectorUnicodeFont === 'function' &&
      typeof embedSubsetTrueType === 'function',
      'export.truetype-exported',
      'truetype.js missing one or more required exports (isSupportedTrueType, parseTrueType, createMiniFontkit, needsComplexShaping, canUseVectorUnicodeFont, embedSubsetTrueType)',
      { seed }
    );

    const tCtx = { seed, locaFormat, includeFormat12, padBefore, fullNumGlyphs: synthTtf.numGlyphs };

    check(isSupportedTrueType(synthTtf.bytes) === true, 'export.ttf-accepts-valid', 'isSupportedTrueType rejected valid synthetic TTF', tCtx);
    check(isSupportedTrueType(paddedTtfBuf) === true, 'export.ttf-accepts-byteoffset', 'isSupportedTrueType failed on non-zero byteOffset Buffer view', tCtx);

    const cffBytes = new Uint8Array(synthTtf.bytes);
    cffBytes[0] = 0x4F; cffBytes[1] = 0x54; cffBytes[2] = 0x54; cffBytes[3] = 0x4F;
    const woffBytes = Uint8Array.from([0x77, 0x4F, 0x46, 0x46, 0, 1, 0, 0, 0, 0, 0, 20, 0, 0, 0, 0]);
    const woff2Bytes = Uint8Array.from([0x77, 0x4F, 0x46, 0x32, 0, 1, 0, 0, 0, 0, 0, 20, 0, 0, 0, 0]);
    const corruptBytes = new Uint8Array(32).fill(0xDE);
    for (const [label, bad] of [
      ['CFF-OTTO', cffBytes],
      ['WOFF', woffBytes],
      ['WOFF2', woff2Bytes],
      ['truncated', synthTtf.bytes.subarray(0, 24)],
      ['empty', new Uint8Array(0)],
      ['corrupt', corruptBytes],
      ['null', null],
    ]) {
      check(isSupportedTrueType(bad) === false, 'export.ttf-rejects-unsupported', `isSupportedTrueType falsely accepted ${label}`, { ...tCtx, label });
    }

    for (const complex of ['مرحبا بكم', 'שלום עולם', 'नमस्ते दुनिया', 'สวัสดีครับ', 'Hello مرحبا']) {
      check(needsComplexShaping(complex) === true, 'export.ttf-complex-true', `needsComplexShaping missed "${complex}"`, { ...tCtx, complex });
    }
    for (const simple of ['Hello résumé', ttfCjk, ttfCyr, ttfGrk, 'Chapter 1: 日本語']) {
      check(needsComplexShaping(simple) === false, 'export.ttf-complex-false', `needsComplexShaping falsely flagged "${simple}"`, { ...tCtx, simple });
    }

    const parsedRaw = parseTrueType(synthTtf.bytes);
    const parsedOff = parseTrueType(paddedTtfBuf);
    check(parsedRaw && parsedOff && parsedRaw.unitsPerEm === parsedOff.unitsPerEm && parsedRaw.postscriptName === parsedOff.postscriptName, 'export.ttf-parse-byteoffset', 'parseTrueType diverged on non-zero byteOffset Buffer view', tCtx);
    check(canUseVectorUnicodeFont(parsedOff, `${ttfComp} ${ttfCjk} ${ttfCyr} ${ttfGrk}`) === true, 'export.ttf-can-use-covered', 'canUseVectorUnicodeFont rejected covered text', tCtx);
    check(canUseVectorUnicodeFont(parsedOff, '未登録龍文字') === false, 'export.ttf-rejects-missing-glyph', 'canUseVectorUnicodeFont accepted unmapped Kanji glyph', tCtx);
    check(canUseVectorUnicodeFont(parsedOff, arabicSample) === false, 'export.ttf-rejects-complex-arabic', 'canUseVectorUnicodeFont allowed Arabic despite needsComplexShaping', tCtx);

    const embedDoc = await PDFDocument.create();
    const pdfFont = await embedSubsetTrueType(embedDoc, paddedTtfBuf);
    const page = embedDoc.addPage([595, 842]);
    const chunkLine = extraLatin1.slice(0, 106).map((cp) => String.fromCodePoint(cp)).join('');
    const sampleLine = `${ttfComp} ${ttfCjk} ${ttfCyr} ${ttfGrk}`;
    page.drawText(sampleLine, { x: 36, y: 760, size: 12, font: pdfFont, color: rgb(0.1, 0.1, 0.1) });
    page.drawText(chunkLine, { x: 36, y: 720, size: 10, font: pdfFont, color: rgb(0.1, 0.1, 0.1) });
    const outBytes = await embedDoc.save(DST_PDF_SAVE_OPTS);

    const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
    check(reloaded.getPageCount() === 1, 'export.ttf-embed-reload', 'embedded Type0 PDF reload failed', tCtx);

    const info = await inspectPdfType0Fonts(reloaded, 0);
    check(info.type0Fonts.length >= 1, 'export.ttf-type0-present', 'embedded PDF missing /Type0 font resource', { ...tCtx, info });
    const tf = info.type0Fonts[0];
    check(tf.isIdentityH && tf.isCIDFontType2, 'export.ttf-type0-structure', 'Type0 font missing Identity-H or CIDFontType2 descendant', { ...tCtx, tf });
    check(tf.maxBfcharChunk > 0 && tf.maxBfcharChunk <= 100, 'export.ttf-tounicode-chunk-100', `ToUnicode beginbfchar chunk size ${tf.maxBfcharChunk} exceeds ISO 32000-1 limit of 100`, { ...tCtx, maxBfcharChunk: tf.maxBfcharChunk });
    check(tf.fontFile2Valid === true, 'export.ttf-fontfile2-valid', `subsetted FontFile2 binary invalid: ${tf.fontFile2Error}`, { ...tCtx, err: tf.fontFile2Error });
    check(tf.subsetNumGlyphs > 0 && tf.subsetNumGlyphs < synthTtf.numGlyphs, 'export.ttf-actually-subsetted', `FontFile2 was not subsetted (${tf.subsetNumGlyphs} vs ${synthTtf.numGlyphs})`, { ...tCtx, subsetNumGlyphs: tf.subsetNumGlyphs });
    check(tf.compositeGlyphsChecked >= 1 && tf.compositeValid === true, 'export.ttf-composite-remapped', `composite glyph components invalid in subsetted FontFile2: ${tf.fontFile2Error}`, { ...tCtx, tf });

    const rec = info.recoveredText;
    for (const needle of [ttfComp, ttfCjk, ttfCyr, ttfGrk]) {
      check(rec.includes(needle), 'export.ttf-unicode-recovery', `selectable Unicode recovery missing "${needle}" (got "${rec.slice(0, 80)}")`, { ...tCtx, needle, gotHead: rec.slice(0, 80) });
    }
  });

  await runPart(violations, async () => {
    check(truetypeMod !== null && typeof truetypeMod.embedSubsetTrueType === 'function', 'export.vector-export-requires-truetype', 'truetype.js not available for exportPdf vector test', { seed });

    const vecBlocks = [
      {
        id: 0,
        kind: 'prose',
        tier: 0,
        box: { x: 24, y: 36, w: Math.min(280, visW - 48), h: 42 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'sans',
        tr: `${ttfComp} ${ttfCjk} ${ttfCyr} ${ttfGrk}`,
        bg: { bg: [252, 250, 246], fg: [22, 22, 24], confident: true },
      },
      {
        id: 1,
        kind: 'prose',
        tier: 0,
        box: { x: 24, y: 96, w: Math.min(280, visW - 48), h: 36 },
        size: 11,
        lineHeight: 1.25,
        align: 'right',
        family: 'sans',
        tr: arabicSample,
        bg: { bg: [252, 250, 246], fg: [22, 22, 24], confident: true },
      },
      {
        id: 2,
        kind: 'label',
        box: { x: 24, y: 150, w: Math.min(220, visW - 48), h: 28 },
        size: 11,
        lineHeight: 1.2,
        align: 'center',
        family: 'sans',
        tr: '未登録龍文字',
        bg: { bg: [32, 36, 48], fg: [248, 248, 248], confident: true },
      },
    ];
    const vecMap = new Map([[1, vecBlocks]]);

    const p8Modes = seed === 1 ? ['overlay', 'spread'] : [seed % 2 === 0 ? 'overlay' : 'spread'];
    for (const mode of p8Modes) {
      const pngCalls = [];
      const outBytes = await exportPdf(uniBytes, vecMap, {
        mode,
        fontPref,
        customFontBytes: paddedTtfBuf,
        targetLang: 'ja',
        renderUnicodeBlock: (blk) => {
          pngCalls.push(blk.id);
          return makeMinimalPng(8, 6, [120, 140, 160]);
        },
      });
      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      check(reloaded.getPageCount() === 1, 'export.vector-pdf-reload', `${mode} vector Unicode export reload failed`, { ...uniCtx, mode });

      check(!pngCalls.includes(0), 'export.vector-nonlatin-skips-png', `${mode} covered CJK/Cyrillic/Greek block 0 fell back to PNG instead of vector Type0`, { ...uniCtx, mode, pngCalls });
      check(pngCalls.includes(1), 'export.vector-arabic-uses-png-plate', `${mode} Arabic complex-shaping block 1 did not route to PNG plate`, { ...uniCtx, mode, pngCalls });
      check(pngCalls.includes(2), 'export.vector-missing-glyph-uses-png', `${mode} unmapped glyph block 2 did not fall back to PNG plate`, { ...uniCtx, mode, pngCalls });

      const raw = getPageRawContent(reloaded, 0);
      const ops = await inspectPdfPage(reloaded, 0, raw, false);
      check(ops.imageXObjectCount >= 2 && ops.imageDoOps >= 2, 'export.vector-fallback-images-embedded', `${mode} expected >=2 PNG fallback Image XObjects, got ${ops.imageXObjectCount}`, { ...uniCtx, mode, ops });

      const t0Info = await inspectPdfType0Fonts(reloaded, 0, raw);
      check(t0Info.type0Fonts.length >= 1, 'export.vector-type0-embedded', `${mode} exportPdf missing embedded Type0 font`, { ...uniCtx, mode });
      const normRec = t0Info.recoveredText.replace(/\s+/g, '');
      for (const needle of [ttfComp, ttfCjk, ttfCyr, ttfGrk]) {
        check(normRec.includes(needle), 'export.vector-nonlatin-roundtrip', `${mode} exportPdf selectable text missing "${needle}"`, { ...uniCtx, mode, needle, gotHead: normRec.slice(0, 80) });
      }
    }
  });

  await runPart(violations, async () => {
    const baseOps = uniBaseOps;
    const preserveMap = new Map([[1, [
      {
        id: 0,
        kind: 'prose',
        tier: 0,
        preserve: true,
        preserveReason: 'math',
        box: { x: 24, y: 40, w: Math.min(240, visW - 48), h: 32 },
        size: 11,
        lineHeight: 1.25,
        align: 'center',
        family: 'serif',
        tr: 'Should never be drawn over math',
        bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
      },
      {
        id: 1,
        kind: 'prose',
        tier: 1,
        preserve: true,
        preserveReason: 'code',
        box: { x: 24, y: 88, w: Math.min(240, visW - 48), h: 36 },
        size: 10,
        lineHeight: 1.25,
        align: 'left',
        family: 'mono',
        tr: 'def untouched(): return 0',
        bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
      },
    ]]]);

    if (seed === 1 || seed % 2 === 0) {
      const ovPresBytes = await exportPdf(uniBytes, preserveMap, { mode: 'overlay', fontPref });
      const ovPresOps = await inspectPdfPage(ovPresBytes, 0, null, false);
      check(
        ovPresOps.fillCount === baseOps.fillCount && ovPresOps.imageXObjectCount === baseOps.imageXObjectCount,
        'export.preserve-zero-cover-rects',
        `preserve:true blocks painted ${ovPresOps.fillCount - baseOps.fillCount} cover rect(s) over math/code`,
        { ...uniCtx, baseFills: baseOps.fillCount, outFills: ovPresOps.fillCount }
      );
    }

    if (seed === 1 || seed % 2 === 1) {
      const spPresBytes = await exportPdf(uniBytes, preserveMap, { mode: 'spread', fontPref });
      const spPresOps = await inspectPdfPage(spPresBytes, 0, null, false);
      check(
        spPresOps.fillCount === 0 && spPresOps.imageXObjectCount === 0,
        'export.preserve-spread-zero-cover-rects',
        `spread preserve:true blocks painted ${spPresOps.fillCount} cover rect(s)`,
        { ...uniCtx, spPresOps }
      );
    }

    const vertJaBlock = {
      id: 0,
      kind: 'prose',
      tier: 0,
      writingMode: 'vertical-rl',
      box: { x: 24, y: 36, w: Math.min(120, visW - 48), h: Math.min(200, visH - 72) },
      size: 12,
      lineHeight: 1.25,
      align: 'left',
      family: 'serif',
      tr: '日本語の縦書きテストです。',
      bg: { bg: [252, 250, 246], fg: [22, 22, 24], confident: true },
    };
    if (seed === 1 || seed % 2 === 0) {
      const capturedSpecs = [];
      const vertJaBytes = await exportPdf(uniBytes, new Map([[1, [vertJaBlock]]]), {
        mode: 'overlay',
        fontPref,
        customFontBytes: paddedTtfBuf,
        targetLang: 'ja',
        renderUnicodeBlock: (blk, spec) => {
          capturedSpecs.push({ id: blk.id, spec });
          return makeMinimalPng(8, 12, [240, 238, 232]);
        },
      });
      const vertJaOps = await inspectPdfPage(vertJaBytes, 0, null, false);
      check(
        capturedSpecs.length === 1 && capturedSpecs[0].spec?.writingMode === 'vertical-rl' && vertJaOps.imageXObjectCount >= 1,
        'export.vertical-rl-ja-plate',
        `vertical-rl ja block did not route to renderUnicodeBlock with writingMode="vertical-rl"`,
        { ...uniCtx, capturedSpecs, vertJaOps }
      );
    }

    if (seed === 1 || seed % 2 === 1) {
      const vertEnWideBlock = {
        ...vertJaBlock,
        tr: 'Horizontal English translation inside wide vertical box.',
      };
      let enPngCalls = 0;
      const vertEnBytes = await exportPdf(uniBytes, new Map([[1, [vertEnWideBlock]]]), {
        mode: 'overlay',
        fontPref,
        targetLang: 'en',
        renderUnicodeBlock: () => { enPngCalls++; return makeMinimalPng(8, 8, [255, 255, 255]); },
      });
      const reloadedEn = await PDFDocument.load(vertEnBytes, DST_PDF_LOAD_OPTS);
      check(reloadedEn.getPageCount() === 1 && enPngCalls === 0, 'export.vertical-rl-en-wide-horizontal', `wide vertical-rl -> en unexpectedly invoked PNG plate (${enPngCalls})`, { ...uniCtx, enPngCalls });
    }
  });

  await runPart(violations, async () => {
    const r = createRng('export:p7-hidden-skip', seed);
    const baseOps = uniBaseOps;

    const hiddenOnlyBlocks = [
      {
        id: 0,
        kind: r.bool(0.4) ? 'label' : 'prose',
        tier: 0,
        hidden: true,
        userEdited: r.bool(0.5),
        box: { x: 24, y: 36, w: Math.min(240, visW - 48), h: 32 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'serif',
        tr: `Hidden Latin text seed ${seed} must never paint.`,
        bg: {
          bg: [250, 248, 244],
          fg: [20, 20, 22],
          confident: true,
          splitBg: r.bool(0.35) ? { top: [150, 154, 158], bottom: [255, 255, 255], seamRatio: 0.4 } : null,
        },
      },
      {
        id: 1,
        kind: 'prose',
        tier: 0,
        hidden: true,
        box: { x: 24, y: 82, w: Math.min(240, visW - 48), h: 34 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'sans',
        tr: `${ttfComp} ${ttfCjk}`,
        bg: { bg: [252, 250, 246], fg: [22, 22, 24], confident: true },
      },
      {
        id: 2,
        kind: 'prose',
        tier: 0,
        hidden: true,
        box: { x: 24, y: 130, w: Math.min(240, visW - 48), h: 34 },
        size: 11,
        lineHeight: 1.25,
        align: 'right',
        family: 'sans',
        tr: arabicSample,
        bg: { bg: [252, 250, 246], fg: [22, 22, 24], confident: true },
      },
      {
        id: 3,
        kind: 'prose',
        tier: 0,
        hidden: true,
        writingMode: 'vertical-rl',
        box: { x: 24, y: 176, w: Math.min(100, visW - 48), h: Math.min(140, Math.max(40, visH - 220)) },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'serif',
        tr: '日本語の縦書き非表示テスト。',
        bg: { bg: [252, 250, 246], fg: [22, 22, 24], confident: true },
      },
      {
        id: 4,
        kind: 'prose',
        tier: 1,
        preserve: true,
        preserveReason: 'math',
        hidden: r.bool(0.5),
        box: { x: Math.min(140, Math.max(24, visW - 180)), y: 176, w: Math.min(160, visW - 48), h: 30 },
        size: 11,
        lineHeight: 1.25,
        align: 'center',
        family: 'serif',
        tr: 'E = mc^2 preserved',
        bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
      },
    ];
    const hiddenOnlyMap = new Map([[1, hiddenOnlyBlocks]]);

    const p10HiddenModes = seed === 1 ? ['overlay', 'spread'] : [seed % 2 === 0 ? 'overlay' : 'spread'];
    for (const mode of p10HiddenModes) {
      const pngCalls = [];
      const outBytes = await exportPdf(uniBytes, hiddenOnlyMap, {
        mode,
        fontPref,
        customFontBytes: paddedTtfBuf,
        targetLang: r.pick(['en', 'ja', 'ar']),
        renderUnicodeBlock: (blk) => {
          pngCalls.push(blk?.id);
          return makeMinimalPng(6, 6, [180, 180, 180]);
        },
      });
      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      check(reloaded.getPageCount() === 1, 'export.hidden-only-reload', `${mode} all-hidden PDF reload failed`, { ...uniCtx, mode });
      const sz = reloaded.getPage(0).getSize();
      const expW = mode === 'spread' ? visW * 2 : uW;
      const expH = mode === 'spread' ? visH : uH;
      check(
        Math.abs(sz.width - expW) < 0.5 && Math.abs(sz.height - expH) < 0.5,
        'export.hidden-only-dims',
        `${mode} all-hidden PDF dims mismatch: got ${sz.width}x${sz.height}, expected ${expW}x${expH}`,
        { ...uniCtx, mode, sz, expW, expH }
      );

      const raw = getPageRawContent(reloaded, 0);
      const ops = await inspectPdfPage(reloaded, 0, raw, false);
      const t0 = await inspectPdfType0Fonts(reloaded, 0, raw);
      const expFills = mode === 'overlay' ? baseOps.fillCount : 0;
      const expBt = mode === 'overlay' ? baseOps.btOps : 0;
      const expShow = mode === 'overlay' ? baseOps.textShowOps : 0;
      const expImgs = mode === 'overlay' ? baseOps.imageXObjectCount : 0;

      check(
        ops.fillCount === expFills,
        'export.hidden-zero-cover-rects',
        `${mode} hidden:true blocks painted ${ops.fillCount - expFills} cover rect(s)`,
        { ...uniCtx, mode, expFills, gotFills: ops.fillCount }
      );
      check(
        ops.btOps === expBt && ops.textShowOps === expShow,
        'export.hidden-zero-text-ops',
        `${mode} hidden:true blocks emitted text ops (bt=${ops.btOps} vs ${expBt}, show=${ops.textShowOps} vs ${expShow})`,
        { ...uniCtx, mode, expBt, gotBt: ops.btOps, expShow, gotShow: ops.textShowOps }
      );
      check(
        pngCalls.length === 0 && ops.imageXObjectCount === expImgs && ops.imageDoOps === 0 && t0.type0Fonts.length === 0,
        'export.hidden-zero-plates-and-type0',
        `${mode} hidden:true blocks invoked plates/Type0 (pngCalls=${JSON.stringify(pngCalls)}, imgs=${ops.imageXObjectCount}, type0=${t0.type0Fonts.length})`,
        { ...uniCtx, mode, pngCalls, ops, type0Count: t0.type0Fonts.length }
      );
    }

    const mixedBlocks = [
      {
        id: 10,
        kind: 'prose',
        tier: 0,
        ...(r.bool(0.5) ? { hidden: false } : {}),
        box: { x: 24, y: 32, w: Math.min(260, visW - 48), h: 30 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'serif',
        tr: `Visible prose block seed ${seed}.`,
        bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
      },
      {
        id: 11,
        kind: 'prose',
        tier: 0,
        box: { x: 24, y: 74, w: Math.min(260, visW - 48), h: 30 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'sans',
        tr: ttfCjk,
        bg: { bg: [252, 250, 246], fg: [20, 20, 22], confident: true },
      },
      {
        id: 12,
        kind: 'prose',
        tier: 0,
        box: { x: 24, y: 116, w: Math.min(260, visW - 48), h: 30 },
        size: 11,
        lineHeight: 1.25,
        align: 'right',
        family: 'sans',
        tr: arabicSample,
        bg: { bg: [252, 250, 246], fg: [20, 20, 22], confident: true },
      },
      {
        id: 13,
        kind: 'prose',
        tier: 0,
        hidden: true,
        box: { x: 24, y: 158, w: Math.min(260, visW - 48), h: 30 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'serif',
        tr: `Hidden Latin mixed seed ${seed}.`,
        bg: { bg: [240, 240, 236], fg: [18, 18, 20], confident: true },
      },
      {
        id: 14,
        kind: 'prose',
        tier: 0,
        hidden: true,
        box: { x: 24, y: 200, w: Math.min(260, visW - 48), h: 30 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'sans',
        tr: ttfCyr,
        bg: { bg: [252, 250, 246], fg: [20, 20, 22], confident: true },
      },
      {
        id: 15,
        kind: 'prose',
        tier: 0,
        hidden: true,
        box: { x: 24, y: 242, w: Math.min(260, visW - 48), h: 30 },
        size: 11,
        lineHeight: 1.25,
        align: 'right',
        family: 'sans',
        tr: arabicSample,
        bg: { bg: [252, 250, 246], fg: [20, 20, 22], confident: true },
      },
      {
        id: 16,
        kind: 'prose',
        tier: 1,
        preserve: true,
        preserveReason: 'code',
        box: { x: 24, y: 284, w: Math.min(260, visW - 48), h: 30 },
        size: 10,
        lineHeight: 1.25,
        align: 'left',
        family: 'mono',
        tr: 'def kept(): return 1',
        bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
      },
    ];
    const presEquivBlocks = mixedBlocks.map((b) => (
      b.hidden ? { ...b, hidden: undefined, preserve: true, preserveReason: 'math' } : b
    ));

    const p10MixedModes = seed === 1
      ? ['overlay', 'spread']
      : (seed % 3 === 0 ? ['overlay'] : (seed % 3 === 1 ? ['spread'] : []));
    for (const mode of p10MixedModes) {
      const mixedPngCalls = [];
      const presPngCalls = [];
      const mixedBytes = await exportPdf(uniBytes, new Map([[1, mixedBlocks]]), {
        mode,
        fontPref,
        customFontBytes: paddedTtfBuf,
        targetLang: 'ja',
        renderUnicodeBlock: (blk) => {
          mixedPngCalls.push(blk.id);
          return makeMinimalPng(8, 6, [100, 120, 140]);
        },
      });
      const presBytes = await exportPdf(uniBytes, new Map([[1, presEquivBlocks]]), {
        mode,
        fontPref,
        customFontBytes: paddedTtfBuf,
        targetLang: 'ja',
        renderUnicodeBlock: (blk) => {
          presPngCalls.push(blk.id);
          return makeMinimalPng(8, 6, [100, 120, 140]);
        },
      });

      const reloadedMixed = await PDFDocument.load(mixedBytes, DST_PDF_LOAD_OPTS);
      check(reloadedMixed.getPageCount() === 1, 'export.hidden-mixed-reload', `${mode} mixed hidden/preserve PDF reload failed`, { ...uniCtx, mode });

      const rawMixed = getPageRawContent(reloadedMixed, 0);
      const mixedOps = await inspectPdfPage(reloadedMixed, 0, rawMixed, false);
      const presOps = await inspectPdfPage(presBytes, 0, null, false);
      check(
        mixedOps.fillCount === presOps.fillCount &&
        mixedOps.btOps === presOps.btOps &&
        mixedOps.textShowOps === presOps.textShowOps &&
        mixedOps.imageXObjectCount === presOps.imageXObjectCount &&
        mixedOps.imageDoOps === presOps.imageDoOps,
        'export.hidden-mixed-matches-preserve-parity',
        `${mode} mixed hidden:true ops diverged from preserve:true parity`,
        { ...uniCtx, mode, mixedOps, presOps }
      );
      check(
        deepEqual(mixedPngCalls, [12]) && deepEqual(presPngCalls, [12]),
        'export.hidden-mixed-plate-only-visible',
        `${mode} unexpected PNG plate calls: got ${JSON.stringify(mixedPngCalls)}, expected [12]`,
        { ...uniCtx, mode, mixedPngCalls }
      );

      const t0 = await inspectPdfType0Fonts(reloadedMixed, 0, rawMixed);
      const normRec = t0.recoveredText.replace(/\s+/g, '');
      check(
        normRec.includes(ttfCjk) && !normRec.includes(ttfCyr),
        'export.hidden-mixed-type0-clean',
        `${mode} Type0 text leaked hidden Cyrillic or dropped visible CJK (got "${normRec.slice(0, 80)}")`,
        { ...uniCtx, mode, normRec: normRec.slice(0, 80) }
      );
    }

    const obsPageW = 595;
    const obsPageH = 842;
    const { bytes: obsBaseBytes } = await getStaticSinglePagePdf(obsPageW, obsPageH, 'Helvetica', 0);

    const gap = r.int(4, 10);
    const visTop = {
      id: 0,
      kind: 'prose',
      tier: 0,
      box: { x: 40, y: 50, w: 220, h: 24 },
      size: 11,
      lineHeight: 1.25,
      align: 'left',
      family: 'serif',
      tr: 'This deliberately verbose translated paragraph requires several wrapped lines and would expand downward significantly if no obstacle existed beneath it.',
      bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
    };
    const hidBelow = {
      id: 1,
      kind: 'prose',
      tier: 0,
      hidden: true,
      box: { x: 40, y: visTop.box.y + visTop.box.h + gap, w: 220, h: 36 },
      size: 11,
      lineHeight: 1.25,
      align: 'left',
      family: 'serif',
      tr: 'Hidden obstacle text must never paint.',
      bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
    };
    const presBelow = { ...hidBelow, hidden: undefined, preserve: true, preserveReason: 'math' };

    const p10ObsModes = seed === 1
      ? ['overlay', 'spread']
      : (seed % 3 === 1 ? ['overlay'] : (seed % 3 === 2 ? ['spread'] : []));
    for (const mode of p10ObsModes) {
      const hidOut = await exportPdf(obsBaseBytes, new Map([[1, [visTop, hidBelow]]]), { mode, fontPref });
      const presOut = await exportPdf(obsBaseBytes, new Map([[1, [visTop, presBelow]]]), { mode, fontPref });
      const hidOps = await inspectPdfPage(hidOut, 0);
      const presOps = await inspectPdfPage(presOut, 0);
      const hidTopPdfY = obsPageH - hidBelow.box.y;

      check(
        hidOps.fillCount === 1 && hidOps.fillRects.length === 1,
        'export.hidden-obstacle-single-cover',
        `${mode} expected exactly 1 cover rect (for visTop only), got fillCount=${hidOps.fillCount}`,
        { seed, mode, gap, fillCount: hidOps.fillCount, fillRects: hidOps.fillRects }
      );
      check(
        deepEqual(hidOps.fillRects, presOps.fillRects),
        'export.hidden-obstacle-slack-matches-preserve',
        `${mode} visTop cover rect with hidden obstacle diverged from preserve obstacle`,
        { seed, mode, gap, hidRects: hidOps.fillRects, presRects: presOps.fillRects }
      );
      if (hidOps.fillRects.length === 1) {
        const coverRect = hidOps.fillRects[0];
        check(
          coverRect.y >= hidTopPdfY - 0.5,
          'export.hidden-obstacle-no-overlap',
          `${mode} visTop cover rect bottom y=${coverRect.y} crossed into hidden block top y=${hidTopPdfY}`,
          { seed, mode, gap, coverRect, hidTopPdfY }
        );
      }
    }
  });

  await runPart(violations, async () => {
    const r = createRng('export:p8-label-fit:wide', seed);
    const helvBold = await getRefHelvBold();
    const pageW = 595, pageH = 842;
    const { bytes: baseBytes } = await getStaticSinglePagePdf(pageW, pageH, 'TimesRoman', 0);

    const WIDE_WORDS = [
      'keep', 'your', 'shoulders', 'relaxed', 'maintain', 'steady', 'spine', 'alignment',
      'during', 'every', 'controlled', 'repetition', 'breathe', 'smoothly', 'through',
      'neutral', 'posture', 'balance', 'strength', 'movement', 'routine', 'sequence',
    ];
    const targetLen = r.int(60, 110);
    const words = [`Banner${seed}`];
    let curLen = words[0].length;
    while (curLen < targetLen) {
      const w = r.pick(WIDE_WORDS);
      if (curLen + 1 + w.length > 110) {
        if (curLen >= 60) break;
        const pad = 'keep'.slice(0, Math.max(1, 60 - curLen - 1));
        words.push(pad);
        curLen += 1 + pad.length;
        break;
      }
      words.push(w);
      curLen += 1 + w.length;
    }
    const wideRaw = words.join(' ');
    const sanitized = winAnsi(wideRaw).replace(/\s+/g, ' ').trim();

    const wAt10 = helvBold.widthOfTextAtSize(sanitized, 10);
    const capW = r.float(340, 490);
    const fitSz = +(Math.min(11.0, Math.max(6.8, ((capW - 4) * 0.98 * 10) / wAt10))).toFixed(2);
    const boxW = +(helvBold.widthOfTextAtSize(sanitized, fitSz) / r.float(0.97, 0.992) + 4).toFixed(1);
    const boxH = Math.max(18, Math.ceil((fitSz + 1.6) / 0.84));
    const boxX = +r.float(32, Math.max(36, pageW - boxW - 32)).toFixed(1);
    const boxY = +r.float(120, 480).toFixed(1);
    const lblFontPref = r.pick(['auto', 'serif', 'sans']);

    const wideBlock = {
      id: 0,
      kind: 'label',
      box: { x: boxX, y: boxY, w: boxW, h: boxH },
      size: +((fitSz + 1.6) / 1.05).toFixed(2),
      family: 'sans',
      bold: true,
      italic: false,
      tr: wideRaw,
      bg: { bg: [24, 28, 32], fg: [252, 252, 250], confident: true, inverted: true },
    };

    const p11Modes = seed === 1 ? ['overlay', 'spread'] : [seed % 2 === 0 ? 'overlay' : 'spread'];
    for (const mode of p11Modes) {
      const outBytes = await exportPdf(baseBytes, new Map([[1, [wideBlock]]]), { mode, fontPref: lblFontPref });
      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      check(reloaded.getPageCount() === 1, 'export.p8-wide-label-reload', `${mode} wide-label PDF reload failed`, { seed, mode });

      const ops = await extractPdfTextDrawOps(reloaded, 0);
      const match = ops.find((op) => op.text === sanitized);
      check(Boolean(match), 'export.p8-wide-label-drawn', `${mode} wide label text missing from exported PDF content stream`, { seed, mode, len: sanitized.length, opCount: ops.length });
      check(isFiniteNum(match.size) && match.size > 0, 'export.p8-wide-label-valid-size', `${mode} invalid wide label font size ${match.size}`, { seed, mode, match });

      const effW = helvBold.widthOfTextAtSize(sanitized, match.size) * match.effScaleX;
      const maxAllowedW = (boxW - 4) * 0.94;
      const ox = mode === 'spread' ? pageW : 0;
      const rightEdge = match.x + effW;
      const boxRight = ox + boxX + boxW;
      const ctx = {
        stage: 'p8-label-fit:wide', seed, mode, chars: sanitized.length, boxX, boxW,
        drawnSize: match.size, effScaleX: +match.effScaleX.toFixed(3),
        effW: +effW.toFixed(2), maxAllowedW: +maxAllowedW.toFixed(2),
        drawX: +match.x.toFixed(2), rightEdge: +rightEdge.toFixed(2), boxRight: +boxRight.toFixed(2),
      };
      check(
        effW <= maxAllowedW + 0.05,
        'export.p8-wide-label-substitution-slack',
        `${mode} wide Helvetica-Bold label width ${effW.toFixed(2)}pt exceeds 6% substitution-safe limit ${maxAllowedW.toFixed(2)}pt (boxW=${boxW})`,
        ctx
      );
      check(
        match.x >= ox + boxX - 0.05 && rightEdge <= boxRight + 0.05,
        'export.p8-wide-label-no-overflow',
        `${mode} wide label [${match.x.toFixed(2)}, ${rightEdge.toFixed(2)}] overflows box [${(ox + boxX).toFixed(2)}, ${boxRight.toFixed(2)}]`,
        ctx
      );
    }
  });

  await runPart(violations, async () => {
    const r = createRng('export:p8-label-fit:narrow', seed);
    const helvBold = await getRefHelvBold();
    const pageW = 595, pageH = 842;
    const { bytes: baseBytes } = await getStaticSinglePagePdf(pageW, pageH, 'TimesRoman', 0);

    const NARROW_LABELS = [
      'SDUPLISSE GUIDE', 'POSTURE CONTROL', 'STRETCH ROUTINE', 'WARMUP SEQUENCE',
      'BREATHING PHASE', 'BACK ALIGNMENT', 'ACTIVE RECOVERY', 'MOBILITY DRILL',
      'CORE STABILITY', 'SIMPLE VARIANT', 'STATIC HOLD SET', 'UPPER BODY SET',
      'LOWER BODY SET', 'DAILY PROGRESS', 'ENDURANCE LEVEL',
    ];
    const narrowRaw = r.pick(NARROW_LABELS);
    const sanitized = winAnsi(narrowRaw).replace(/\s+/g, ' ').trim();
    const wAt5 = helvBold.widthOfTextAtSize(sanitized, 5.0);
    const loW = Math.max(40, +(wAt5 * 0.78).toFixed(1));
    const hiW = Math.min(55, +(wAt5 - 1.5).toFixed(1));
    const boxW = hiW >= loW ? +r.float(loW, hiW).toFixed(1) : 45.0;
    const boxH = +r.float(14, 22).toFixed(1);
    const boxX = +r.float(40, pageW - boxW - 40).toFixed(1);
    const boxY = +r.float(120, 620).toFixed(1);
    const lblFontPref = r.pick(['auto', 'serif', 'sans']);

    const narrowBlock = {
      id: 0,
      kind: 'label',
      box: { x: boxX, y: boxY, w: boxW, h: boxH },
      size: +r.float(9, 12).toFixed(1),
      family: 'sans',
      bold: true,
      italic: false,
      tr: narrowRaw,
      bg: { bg: [132, 136, 138], fg: [255, 255, 255], confident: true, inverted: true },
    };

    const narrowResults = [];
    const p12Modes = seed === 1 ? ['overlay', 'spread'] : [seed % 2 === 1 ? 'overlay' : 'spread'];
    for (const mode of p12Modes) {
      const outBytes = await exportPdf(baseBytes, new Map([[1, [narrowBlock]]]), { mode, fontPref: lblFontPref });
      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      check(reloaded.getPageCount() === 1, 'export.p8-narrow-label-reload', `${mode} narrow-label PDF reload failed`, { seed, mode });

      const ops = await extractPdfTextDrawOps(reloaded, 0);
      const match = ops.find((op) => op.text === sanitized);
      check(Boolean(match), 'export.p8-narrow-label-drawn', `${mode} narrow label "${sanitized}" missing from exported PDF content stream`, { seed, mode, opCount: ops.length });
      check(isFiniteNum(match.size) && match.size > 0, 'export.p8-narrow-label-valid-size', `${mode} invalid narrow label font size ${match.size}`, { seed, mode, match });

      const effW = helvBold.widthOfTextAtSize(sanitized, match.size) * match.effScaleX;
      const maxAllowedW = (boxW - 4) * 0.94;
      const ox = mode === 'spread' ? pageW : 0;
      const rightEdge = match.x + effW;
      const boxRight = ox + boxX + boxW;
      narrowResults.push({
        mode, ox, match, effW, maxAllowedW, rightEdge, boxRight,
        ctx: {
          stage: 'p8-label-fit:narrow', seed, mode, text: sanitized, boxX, boxW, wAt5: +wAt5.toFixed(2),
          drawnSize: match.size, effScaleX: +match.effScaleX.toFixed(3),
          effW: +effW.toFixed(2), maxAllowedW: +maxAllowedW.toFixed(2),
          drawX: +match.x.toFixed(2), rightEdge: +rightEdge.toFixed(2), boxRight: +boxRight.toFixed(2),
        },
      });
    }

    await runPart(violations, () => {
      for (const nr of narrowResults) {
        check(
          nr.effW <= nr.maxAllowedW + 0.05,
          'export.p8-narrow-label-substitution-slack',
          `${nr.mode} narrow label "${sanitized}" width ${nr.effW.toFixed(2)}pt exceeds 6% substitution-safe limit ${nr.maxAllowedW.toFixed(2)}pt (boxW=${boxW})`,
          nr.ctx
        );
      }
    });

    await runPart(violations, () => {
      for (const nr of narrowResults) {
        check(
          nr.match.x >= nr.ox + boxX - 0.05 && nr.rightEdge <= nr.boxRight + 0.05,
          'export.p8-narrow-label-no-overflow',
          `${nr.mode} narrow label "${sanitized}" [${nr.match.x.toFixed(2)}, ${nr.rightEdge.toFixed(2)}] overflows box [${(nr.ox + boxX).toFixed(2)}, ${nr.boxRight.toFixed(2)}]`,
          nr.ctx
        );
      }
    });
  });

  await runPart(violations, async () => {
    const r = createRng('export:p8-split-overhang', seed);
    const pageW = 595, pageH = 842;
    const { bytes: baseBytes } = await getStaticSinglePagePdf(pageW, pageH, 'Helvetica', 0);

    const topSeam = +r.float(0.72, 0.88).toFixed(3);
    const botSeam = +r.float(0.25, 0.42).toFixed(3);
    const topBox = {
      x: r.int(40, 260),
      y: r.int(26, 96),
      w: r.int(120, 240),
      h: r.int(22, 34),
    };
    const botBox = {
      x: r.int(40, 260),
      y: topBox.y + 110,
      w: r.int(120, 240),
      h: r.int(24, 34),
    };
    const topLabel = r.pick(['EXERCISES', 'WARMUP PHASE', 'CHAPTER GUIDE', 'UPPER BODY', 'TRAINING PLAN']);
    const botLabel = r.pick(['SECTION NOTE', 'FIGURE CAPTION', 'DETAIL VIEW', 'VARIANT ONE']);
    const lblFontPref = r.pick(['auto', 'serif', 'sans']);

    const splitBlocks = [
      {
        id: 0,
        kind: 'label',
        box: topBox,
        size: +r.float(10, 14).toFixed(1),
        align: 'center',
        family: 'sans',
        bold: true,
        italic: false,
        tr: topLabel,
        bg: {
          bg: [128, 130, 132],
          fg: [255, 255, 255],
          confident: true,
          inverted: true,
          splitBg: { top: [128, 130, 132], bottom: [252, 252, 252], seamRatio: topSeam, textRegion: 'top' },
        },
      },
      {
        id: 1,
        kind: 'label',
        box: botBox,
        size: +r.float(10, 13).toFixed(1),
        align: 'center',
        family: 'sans',
        bold: true,
        italic: false,
        tr: botLabel,
        bg: {
          bg: [255, 255, 255],
          fg: [22, 22, 24],
          confident: true,
          inverted: false,
          splitBg: { top: [156, 159, 161], bottom: [255, 255, 255], seamRatio: botSeam, textRegion: 'bottom' },
        },
      },
    ];

    const p13Modes = seed === 1 ? ['overlay', 'spread'] : [seed % 2 === 0 ? 'overlay' : 'spread'];
    for (const mode of p13Modes) {
      const outBytes = await exportPdf(baseBytes, new Map([[1, splitBlocks]]), { mode, title: `Split Overhang ${seed}`, fontPref: lblFontPref });
      check(outBytes instanceof Uint8Array && outBytes.byteLength > 100, 'export.p8-split-overhang-bytes', `${mode} splitBg export emitted invalid bytes`, { seed, mode });

      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      check(reloaded.getPageCount() === 1, 'export.p8-split-overhang-reload', `${mode} splitBg PDF reload failed`, { seed, mode });
      const sz = reloaded.getPage(0).getSize();
      const expW = mode === 'spread' ? pageW * 2 : pageW;
      check(Math.abs(sz.width - expW) < 0.01 && Math.abs(sz.height - pageH) < 0.01, 'export.p8-split-overhang-dims', `${mode} dims mismatch`, { seed, mode, sz, expW, pageH });

      const raw = getPageRawContent(reloaded, 0);
      const pageOps = await inspectPdfPage(reloaded, 0, raw, false);
      check(pageOps.fillCount >= 4, 'export.p8-split-overhang-cover-rects', `${mode} expected >=4 cover rects (2 per splitBg block), got ${pageOps.fillCount}`, { seed, mode, fillCount: pageOps.fillCount });

      const textOps = await extractPdfTextDrawOps(reloaded, 0, raw);
      const topMatch = textOps.find((op) => op.text === topLabel);
      const botMatch = textOps.find((op) => op.text === botLabel);
      const yTop0 = pageH - topBox.y;
      const topSeamY0 = yTop0 - topBox.h * topSeam;
      const yTop1 = pageH - botBox.y;
      const botSeamY1 = yTop1 - botBox.h * botSeam;
      const botFloorY1 = yTop1 - botBox.h;

      check(Boolean(topMatch) && isFiniteNum(topMatch.y), 'export.p8-split-top-drawn', `${mode} top-text splitBg label "${topLabel}" missing from exported PDF`, { seed, mode, topLabel });
      check(
        topMatch.y > topSeamY0 && topMatch.y < yTop0,
        'export.p8-split-top-band-placement',
        `${mode} top-text splitBg label "${topLabel}" baseline y=${topMatch.y.toFixed(2)} fell outside top banner band (${topSeamY0.toFixed(2)}, ${yTop0.toFixed(2)})`,
        { seed, mode, topSeam, topBox, drawY: +topMatch.y.toFixed(2), topSeamY0: +topSeamY0.toFixed(2), yTop0 }
      );
      check(Boolean(botMatch) && isFiniteNum(botMatch.y), 'export.p8-split-bottom-drawn', `${mode} bottom-text splitBg label "${botLabel}" missing from exported PDF`, { seed, mode, botLabel });
      check(
        botMatch.y > botFloorY1 && botMatch.y < botSeamY1,
        'export.p8-split-bottom-band-placement',
        `${mode} bottom-text splitBg label "${botLabel}" baseline y=${botMatch.y.toFixed(2)} fell outside bottom band (${botFloorY1.toFixed(2)}, ${botSeamY1.toFixed(2)})`,
        { seed, mode, botSeam, botBox, drawY: +botMatch.y.toFixed(2), botFloorY1: +botFloorY1.toFixed(2), botSeamY1: +botSeamY1.toFixed(2) }
      );
    }
  });

  await runPart(violations, () => {
    const parseTrueType = truetypeMod?.parseTrueType;
    const isSupportedTrueType = truetypeMod?.isSupportedTrueType;
    check(
      typeof parseTrueType === 'function' && typeof isSupportedTrueType === 'function',
      'export.tiger-ttf-exports',
      'truetype.js missing parseTrueType or isSupportedTrueType',
      { seed }
    );
    const r = createRng('export:tiger-ttf-cmap4', seed);
    const baseTtf = getStaticTigerCmapTtf(r.pick([0, 1]));

    const findTable = (buf, wantedTag) => {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const numTables = dv.getUint16(4, false);
      for (let i = 0; i < numTables; i++) {
        const off = 12 + i * 16;
        const tag = String.fromCharCode(buf[off], buf[off + 1], buf[off + 2], buf[off + 3]);
        if (tag === wantedTag) {
          return { recOff: off, offset: dv.getUint32(off + 8, false), length: dv.getUint32(off + 12, false) };
        }
      }
      return null;
    };

    const cmapTbl = findTable(baseTtf, 'cmap');
    const headTbl = findTable(baseTtf, 'head');
    const hheaTbl = findTable(baseTtf, 'hhea');
    const hmtxTbl = findTable(baseTtf, 'hmtx');
    check(Boolean(cmapTbl && headTbl && hheaTbl && hmtxTbl), 'export.tiger-ttf-synth-tables', 'synthetic TTF missing core tables', { seed });

    const baseDv = new DataView(baseTtf.buffer, baseTtf.byteOffset, baseTtf.byteLength);
    const fmt4RelOff = baseDv.getUint32(cmapTbl.offset + 8, false);
    const fmt4AbsOff = cmapTbl.offset + fmt4RelOff;

    const inflatedSeg = baseTtf.slice();
    new DataView(inflatedSeg.buffer).setUint16(fmt4AbsOff + 6, r.int(2048, 8192) & ~1, false);

    const truncatedMidCmap = baseTtf.slice();
    const truncCmapLen = Math.min(cmapTbl.length, fmt4RelOff + r.int(16, 26));
    const truncEnd = Math.min(baseTtf.length, cmapTbl.offset + truncCmapLen);
    const truncBuf = truncatedMidCmap.slice(0, truncEnd);
    new DataView(truncBuf.buffer).setUint32(cmapTbl.recOff + 12, truncCmapLen, false);

    const badRangeOff = baseTtf.slice();
    const segCount = baseDv.getUint16(fmt4AbsOff + 6, false) >>> 1;
    const rangeBase = fmt4AbsOff + 14 + segCount * 6 + 2;
    if (rangeBase + 2 <= badRangeOff.length) {
      new DataView(badRangeOff.buffer).setUint16(rangeBase, 0xFFFE, false);
    }

    const zeroUpm = baseTtf.slice();
    new DataView(zeroUpm.buffer).setUint16(headTbl.offset + 18, 0, false);

    const zeroHMetrics = baseTtf.slice();
    new DataView(zeroHMetrics.buffer).setUint16(hheaTbl.offset + 34, 0, false);

    const truncHmtx = baseTtf.slice();
    new DataView(truncHmtx.buffer).setUint32(hmtxTbl.recOff + 12, 2, false);

    const probeCps = [0x20, 0x41, 0x42, 0x61, 0xE9, 0x4E2D, 0x65E5, r.int(0x30, 0x7E), r.int(0x4E00, 0x9FFF)];

    for (const [label, badBytes] of [
      ['inflated-segCount', inflatedSeg],
      ['truncated-cmap4', truncBuf],
      ['oob-idRangeOffset', badRangeOff],
    ]) {
      const sup = isSupportedTrueType(badBytes);
      check(typeof sup === 'boolean', 'export.tiger-ttf-supported-bool', `isSupportedTrueType threw or non-boolean on ${label}`, { seed, label });
      let rangeErr = null;
      let font = null;
      try {
        font = parseTrueType(badBytes);
        for (const cp of probeCps) {
          const gid = font.gidForCodePoint(cp);
          check(
            Number.isInteger(gid) && gid >= 0 && gid < font.numGlyphs,
            'export.tiger-ttf-cmap4-gid-bounds',
            `truncated cmap4 (${label}) returned out-of-range gid=${gid} for cp=0x${cp.toString(16)}`,
            { seed, label, cp, gid, numGlyphs: font.numGlyphs }
          );
        }
      } catch (err) {
        if (err instanceof RangeError) rangeErr = err;
      }
      check(
        rangeErr === null,
        'export.tiger-ttf-truncated-cmap4-safe',
        `truncated cmap format-4 (${label}) triggered out-of-bounds RangeError: ${rangeErr?.message}`,
        { seed, label, err: rangeErr?.message }
      );
    }

    for (const [label, badBytes] of [
      ['zero-unitsPerEm', zeroUpm],
      ['zero-numberOfHMetrics', zeroHMetrics],
      ['truncated-hmtx', truncHmtx],
    ]) {
      check(isSupportedTrueType(badBytes) === false, 'export.tiger-ttf-invalid-unsupported', `isSupportedTrueType accepted ${label}`, { seed, label });
      let threw = false;
      let isRange = false;
      try {
        parseTrueType(badBytes);
      } catch (err) {
        threw = true;
        isRange = err instanceof RangeError;
      }
      check(threw && !isRange, 'export.tiger-ttf-parse-contract-error', `parseTrueType did not throw clean contract Error on ${label} (threw=${threw}, isRange=${isRange})`, { seed, label, threw, isRange });
    }
  });

  await runPart(violations, () => {
    const resolveBaseDirection = truetypeMod?.resolveBaseDirection;
    const splitBidiRuns = truetypeMod?.splitBidiRuns;
    const reorderBidiVisualRuns = truetypeMod?.reorderBidiVisualRuns;
    const encodeActualTextHex = truetypeMod?.encodeActualTextHex;
    const canUseVectorUnicodeFont = truetypeMod?.canUseVectorUnicodeFont;
    const includeShapedGlyph = truetypeMod?.includeShapedGlyph;
    const registerShapedGlyphs = truetypeMod?.registerShapedGlyphs;
    const sanitizeUnicodeForPdf = exportMod?.sanitizeUnicodeForPdf;
    check(
      typeof resolveBaseDirection === 'function' &&
      typeof splitBidiRuns === 'function' &&
      typeof reorderBidiVisualRuns === 'function' &&
      typeof encodeActualTextHex === 'function' &&
      typeof canUseVectorUnicodeFont === 'function' &&
      typeof includeShapedGlyph === 'function' &&
      typeof registerShapedGlyphs === 'function' &&
      typeof sanitizeUnicodeForPdf === 'function',
      'export.hb-exports-present',
      'truetype.js or export.js missing HarfBuzz complex-script exports',
      { seed }
    );

    const r = createRng('export:hb-bidi-actualtext', seed);
    const MIRROR_PAIRS = new Map([
      [0x0028, 0x0029], [0x0029, 0x0028],
      [0x005B, 0x005D], [0x005D, 0x005B],
      [0x007B, 0x007D], [0x007D, 0x007B],
      [0x003C, 0x003E], [0x003E, 0x003C],
      [0x00AB, 0x00BB], [0x00BB, 0x00AB],
    ]);
    const BRACKET_PAIRS = [['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'], ['«', '»']];
    const ARAB_WORDS = ['مرحبا', 'الصفحة', 'الكتاب', 'ألا', 'كَتَبَ', 'می\u200Cخواهم', 'ب\u200Dر'];
    const HEBR_WORDS = ['שלום', 'עולם', 'שָׁלוֹם', 'בדיקה'];
    const DEVA_WORDS = ['नमस्ते', 'किताब', 'हिंदी'];
    const LATN_WORDS = ['PDF', 'Hello', 'v2', 'Test'];
    const DIGITS = ['42', '2026', '3.14', '100%', '٠١٢'];
    const SURROGATES = ['\u{1F600}', '\u{10437}', '\u{1D400}'];

    const refBaseDir = (text, baseDir) => {
      if (baseDir === 'rtl' || baseDir === 'ltr') return baseDir;
      for (const ch of String(text || '')) {
        const cp = ch.codePointAt(0);
        if (
          cp === 0x200F || cp === 0x061C ||
          (cp >= 0x0590 && cp <= 0x05FF) || (cp >= 0x0600 && cp <= 0x06FF) ||
          (cp >= 0x0750 && cp <= 0x077F) || (cp >= 0x08A0 && cp <= 0x08FF) ||
          (cp >= 0xFB1D && cp <= 0xFDFF) || (cp >= 0xFE70 && cp <= 0xFEFE)
        ) {
          if ((cp >= 0x0660 && cp <= 0x0669) || (cp >= 0x06F0 && cp <= 0x06F9) || cp === 0x060C || cp === 0x066A || cp === 0x066B || cp === 0x066C || (cp >= 0x064B && cp <= 0x065F) || (cp >= 0x0591 && cp <= 0x05BD)) continue;
          return 'rtl';
        }
        if (cp === 0x200E || (cp >= 0x0041 && cp <= 0x005A) || (cp >= 0x0061 && cp <= 0x007A) || (cp >= 0x0900 && cp <= 0x097F) || cp > 0xFFFF) {
          return 'ltr';
        }
      }
      return 'ltr';
    };

    const refReorderL2 = (runs, baseDir) => {
      const arr = runs.slice();
      const lvls = arr.map((run) => {
        const raw = Number.isInteger(run?.level)
          ? run.level
          : (run?.direction === 'rtl' ? 1 : (run?.direction === 'ltr' ? 0 : (baseDir === 'rtl' ? 1 : 0)));
        return Math.max(0, Math.min(125, raw));
      });
      let maxL = 0;
      let minOdd = 126;
      for (const l of lvls) {
        if (l > maxL) maxL = l;
        if ((l & 1) === 1 && l < minOdd) minOdd = l;
      }
      for (let lvl = maxL; lvl >= minOdd; lvl--) {
        let i = 0;
        while (i < arr.length) {
          if (lvls[i] < lvl) { i++; continue; }
          let j = i + 1;
          while (j < arr.length && lvls[j] >= lvl) j++;
          for (let lo = i, hi = j - 1; lo < hi; lo++, hi--) {
            [arr[lo], arr[hi]] = [arr[hi], arr[lo]];
            [lvls[lo], lvls[hi]] = [lvls[hi], lvls[lo]];
          }
          i = j;
        }
      }
      return arr;
    };

    const fixedSamples = [
      '',
      'الصفحة 42 من PDF',
      'مرحبا (PDF) عالم',
      'Hello (مرحبا) world',
      'می\u200Cخواهم ب\u200Dر (سلام) [123] «PDF» \u{1F600}',
      'שלום [42] {PDF} <עולם> ',
    ];
    const samples = (seed === 1 || seed % 4 === 0) ? fixedSamples.slice() : [fixedSamples[seed % fixedSamples.length]];
    const randSampleCount = seed === 1 ? 8 : 4;
    for (let sIdx = 0; sIdx < randSampleCount; sIdx++) {
      const parts = [];
      const tokCount = r.int(3, 8);
      for (let t = 0; t < tokCount; t++) {
        const kind = r.int(0, 6);
        let tok;
        if (kind === 0) tok = r.pick(ARAB_WORDS);
        else if (kind === 1) tok = r.pick(HEBR_WORDS);
        else if (kind === 2) tok = r.pick(LATN_WORDS);
        else if (kind === 3) tok = r.pick(DIGITS);
        else if (kind === 4) tok = r.pick(DEVA_WORDS);
        else if (kind === 5) tok = r.pick(SURROGATES);
        else {
          const [op, cl] = r.pick(BRACKET_PAIRS);
          const inner = r.pick([r.pick(ARAB_WORDS), r.pick(LATN_WORDS), r.pick(HEBR_WORDS), r.pick(DIGITS)]);
          tok = `${op}${inner}${cl}`;
        }
        parts.push(tok);
      }
      let built = parts.join(' ');
      if (r.bool(0.3)) built = `  ${built}  `;
      samples.push(built);
    }

    for (const text of samples) {
      const hex = encodeActualTextHex(text);
      check(
        hex.startsWith('FEFF') && /^[0-9A-F]+$/.test(hex) && hex.length === 4 + text.length * 4,
        'export.hb-actualtext-hex-format',
        `encodeActualTextHex format invalid for len=${text.length}: ${hex.slice(0, 24)}`,
        { seed, textLen: text.length, hexLen: hex.length }
      );
      const roundtrip = decodeHexUtf16Be(hex.slice(4));
      check(
        roundtrip === text,
        'export.hb-actualtext-utf16be-roundtrip',
        `encodeActualTextHex roundtrip mismatch for ${JSON.stringify(text)}`,
        { seed, text, roundtrip }
      );

      for (const baseDir of ['auto', 'rtl', 'ltr']) {
        if (text.length > 0 && !/[\u200E\u200F\u061C]/.test(text)) {
          const gotDir = resolveBaseDirection(text, baseDir);
          const expDir = refBaseDir(text, baseDir);
          check(
            gotDir === expDir,
            'export.hb-resolve-base-dir-oracle',
            `resolveBaseDirection(${JSON.stringify(text)}, ${baseDir})=${gotDir}, expected ${expDir}`,
            { seed, baseDir, gotDir, expDir }
          );
        }

        const runs = splitBidiRuns(text, baseDir);
        if (text.length === 0) {
          check(Array.isArray(runs) && runs.length === 0, 'export.hb-bidi-empty', 'splitBidiRuns("") must return []', { seed });
          continue;
        }

        let joined = '';
        let prevEnd = 0;
        let zwnjOut = 0;
        let zwjOut = 0;
        for (let i = 0; i < runs.length; i++) {
          const run = runs[i];
          check(
            run.start === prevEnd && run.end > run.start && run.text === text.slice(run.start, run.end),
            'export.hb-bidi-contiguous-spans',
            `run ${i} span [${run.start},${run.end}] broken (prevEnd=${prevEnd})`,
            { seed, baseDir, i, run }
          );
          check(
            Number.isInteger(run.level) && run.level >= 0 && run.level <= 125 &&
            run.direction === ((run.level & 1) ? 'rtl' : 'ltr') &&
            typeof run.script === 'string' && run.script.length === 4,
            'export.hb-bidi-run-metadata',
            `invalid run metadata: ${JSON.stringify(run)}`,
            { seed, baseDir, run }
          );
          const lastCu = run.text.charCodeAt(run.text.length - 1);
          const firstCu = run.text.charCodeAt(0);
          check(
            !(lastCu >= 0xD800 && lastCu <= 0xDBFF) && !(firstCu >= 0xDC00 && firstCu <= 0xDFFF),
            'export.hb-bidi-no-split-surrogate',
            `BiDi run split a UTF-16 surrogate pair at run ${i}`,
            { seed, baseDir, i }
          );
          let expMirror = '';
          for (const ch of run.text) {
            const cp = ch.codePointAt(0);
            if (cp === 0x200C) zwnjOut++;
            if (cp === 0x200D) zwjOut++;
            if (run.direction === 'rtl' && MIRROR_PAIRS.has(cp)) {
              expMirror += String.fromCodePoint(MIRROR_PAIRS.get(cp));
            } else {
              expMirror += ch;
            }
          }
          check(
            run.mirroredText === expMirror && run.mirroredText.length === run.text.length,
            'export.hb-bidi-bracket-mirroring',
            `mirroredText mismatch in ${run.direction} run: got ${JSON.stringify(run.mirroredText)}, expected ${JSON.stringify(expMirror)}`,
            { seed, baseDir, run }
          );
          joined += run.text;
          prevEnd = run.end;
        }
        const zwnjIn = (text.match(/\u200C/g) || []).length;
        const zwjIn = (text.match(/\u200D/g) || []).length;
        check(
          joined === text && prevEnd === text.length && zwnjOut === zwnjIn && zwjOut === zwjIn,
          'export.hb-bidi-char-conservation',
          'splitBidiRuns failed character/joiner conservation',
          { seed, baseDir, textLen: text.length, joinedLen: joined.length, zwnjIn, zwnjOut, zwjIn, zwjOut }
        );

        const runsSnap = runs.slice();
        const visual = reorderBidiVisualRuns(runs, baseDir);
        const refVis = refReorderL2(runs, baseDir);
        check(
          runs.length === runsSnap.length && runs.every((x, idx) => x === runsSnap[idx]),
          'export.hb-bidi-reorder-no-mutate',
          'reorderBidiVisualRuns mutated input array',
          { seed, baseDir }
        );
        check(
          visual.length === refVis.length && visual.every((x, idx) => x === refVis[idx]),
          'export.hb-bidi-l2-oracle',
          'reorderBidiVisualRuns diverged from UAX #9 L2 reference oracle',
          { seed, baseDir, got: visual.map((x) => x.text), exp: refVis.map((x) => x.text) }
        );
      }
    }

    const arVis = reorderBidiVisualRuns(splitBidiRuns('الصفحة 42 من PDF', 'rtl'), 'rtl').map((x) => x.text.trim()).filter(Boolean);
    check(
      arVis[0] === 'PDF' && arVis[arVis.length - 1] === 'الصفحة',
      'export.hb-bidi-mixed-rtl-visual-order',
      `unexpected visual order for "الصفحة 42 من PDF": ${JSON.stringify(arVis)}`,
      { seed, arVis }
    );
    const rtlBracketRuns = splitBidiRuns('مرحبا (PDF) عالم', 'rtl');
    const openParenRun = rtlBracketRuns.find((x) => x.text.includes('('));
    const closeParenRun = rtlBracketRuns.find((x) => x.text.includes(')'));
    check(
      openParenRun?.direction === 'rtl' && openParenRun?.mirroredText.includes(')') &&
      closeParenRun?.direction === 'rtl' && closeParenRun?.mirroredText.includes('('),
      'export.hb-bidi-bd16-rtl-bracket-mirror',
      'BD16/L4 RTL paired brackets around LTR run did not resolve to RTL + mirror',
      { seed, rtlBracketRuns }
    );

    const joinerRaw = 'می\u200Cخواهم\u200B ب\u200Dر\u00AD\uFEFF  test';
    const legacySan = sanitizeUnicodeForPdf(joinerRaw);
    const shapedSan = sanitizeUnicodeForPdf(joinerRaw, { preserveJoiners: true });
    check(
      !legacySan.includes('\u200C') && !legacySan.includes('\u200D') &&
      shapedSan.includes('\u200C') && shapedSan.includes('\u200D') &&
      !shapedSan.includes('\u200B') && !shapedSan.includes('\u00AD') && !shapedSan.includes('\uFEFF'),
      'export.hb-sanitize-preserve-joiners',
      `sanitizeUnicodeForPdf joiner behavior wrong: legacy=${JSON.stringify(legacySan)} shaped=${JSON.stringify(shapedSan)}`,
      { seed, legacySan, shapedSan }
    );

    const complexTtf = getStaticComplexScriptTtf(r.pick([0, 1]));
    for (const cSample of ['الصفحة 42 من PDF', 'می\u200Cخواهم ب\u200Dر', 'שָׁלוֹם 123', 'नमस्ते किताब']) {
      check(
        canUseVectorUnicodeFont(complexTtf.parsed, cSample) === false &&
        canUseVectorUnicodeFont(complexTtf.parsed, cSample, { hasShaper: false }) === false &&
        canUseVectorUnicodeFont(complexTtf.parsed, cSample, { hasShaper: true }) === true,
        'export.hb-canUseVectorUnicodeFont-gated',
        `canUseVectorUnicodeFont gating failed on "${cSample}"`,
        { seed, cSample }
      );
    }
    check(
      canUseVectorUnicodeFont(complexTtf.parsed, 'مرحبا 龍', { hasShaper: true }) === false &&
      canUseVectorUnicodeFont(complexTtf.parsed, '  \u200C\u200D  ', { hasShaper: true }) === false &&
      canUseVectorUnicodeFont(complexTtf.parsed, 'Hello PDF 42') === true,
      'export.hb-canUseVectorUnicodeFont-coverage',
      'canUseVectorUnicodeFont coverage check failed on missing glyph / empty / Latin',
      { seed }
    );
  });

  await runPart(violations, async () => {
    const r = createRng('export:hb-shaped-vector-pdf', seed);
    const locaFmt = r.pick([0, 1]);
    const ttfInfo = getStaticComplexScriptTtf(locaFmt);
    const zeroGidSpace = r.bool(0.35);
    const shaper = createMockComplexShaper(ttfInfo, { zeroGidSpace });
    const sanitizeUnicodeForPdf = exportMod.sanitizeUnicodeForPdf;

    const arabicBaseTr = 'الصفحة 42 من PDF (ألا) كَتَبَ می‌خواهم';
    const arabicFullTr = `${arabicBaseTr} ${HB_EXT_WORDS_STR}`;
    const hebrewTextRegion = r.bool(0.5) ? 'top' : 'bottom';
    const hebrewSeam = hebrewTextRegion === 'top' ? +r.float(0.68, 0.84).toFixed(3) : +r.float(0.24, 0.40).toFixed(3);
    const hebrewTr = 'שָׁלוֹם 123';
    const devaTr = 'नमस्ते किताब हिंदी 2026';

    const makeBlocks = (visW, useExtWords) => [
      {
        id: 0,
        kind: 'prose',
        tier: 0,
        box: { x: 32, y: 36, w: Math.min(420, visW - 64), h: 150 },
        size: 11,
        lineHeight: 1.25,
        align: 'right',
        family: 'sans',
        tr: useExtWords ? arabicFullTr : arabicBaseTr,
        bg: { bg: [252, 250, 246], fg: [20, 20, 24], confident: true },
      },
      {
        id: 1,
        kind: 'label',
        box: { x: 32, y: 210, w: Math.min(220, visW - 64), h: 30 },
        size: 11,
        align: 'center',
        family: 'sans',
        tr: hebrewTr,
        bg: {
          bg: hebrewTextRegion === 'top' ? [128, 132, 136] : [255, 255, 255],
          fg: hebrewTextRegion === 'top' ? [255, 255, 255] : [20, 20, 24],
          confident: true,
          splitBg: {
            top: [128, 132, 136],
            bottom: [255, 255, 255],
            seamRatio: hebrewSeam,
            textRegion: hebrewTextRegion,
          },
        },
      },
      {
        id: 2,
        kind: 'prose',
        tier: 1,
        box: { x: 32, y: 266, w: Math.min(340, visW - 64), h: 52 },
        size: 11,
        lineHeight: 1.25,
        align: 'left',
        family: 'sans',
        tr: devaTr,
        bg: { bg: [248, 250, 252], fg: [18, 20, 24], confident: true },
      },
    ];

    const allModes = [
      { tag: 'overlay', mode: 'overlay', rot: 0, pw: 595, ph: 842 },
      { tag: 'spread', mode: 'spread', rot: 0, pw: 595, ph: 842 },
      { tag: 'rot90', mode: 'overlay', rot: 90, pw: 595, ph: 842 },
    ];
    const modes = seed === 1
      ? allModes.map((cfg) => ({ ...cfg, useExtWords: true }))
      : [{ ...allModes[seed % 3], useExtWords: true }];

    for (const cfg of modes) {
      const visW = cfg.rot === 90 ? cfg.ph : cfg.pw;
      const { bytes: baseBytes, baseOps } = await getStaticSinglePagePdf(cfg.pw, cfg.ph, 'Helvetica', cfg.rot);
      const blocks = makeBlocks(visW, cfg.useExtWords);
      const pngCalls = [];
      const outBytes = await exportPdf(baseBytes, new Map([[1, blocks]]), {
        mode: cfg.mode,
        customFontBytes: ttfInfo.bytes,
        shaper,
        targetLang: 'ar',
        renderUnicodeBlock: (blk) => {
          pngCalls.push(blk.id);
          return makeMinimalPng(6, 6, [140, 140, 140]);
        },
      });
      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      const raw = getPageRawContent(reloaded, 0);
      const pageOps = await inspectPdfPage(reloaded, 0, raw, false);
      const t0 = await inspectPdfType0Fonts(reloaded, 0, raw);
      const shapedInfo = await inspectShapedPdfStream(reloaded, 0, raw, t0);
      const sCtx = { seed, tag: cfg.tag, useExtWords: cfg.useExtWords, locaFmt, zeroGidSpace, pngCalls };

      check(
        pngCalls.length === 0 && pageOps.imageXObjectCount === (cfg.mode === 'spread' ? 0 : baseOps.imageXObjectCount),
        'export.hb-shaped-no-png-fallback',
        `${cfg.tag} shaped vector export unexpectedly fell back to PNG (calls=${JSON.stringify(pngCalls)})`,
        sCtx
      );
      check(t0.type0Fonts.length >= 1, 'export.hb-shaped-type0-embedded', `${cfg.tag} missing Type0 font`, sCtx);
      const tf = t0.type0Fonts[0];
      check(
        tf.isIdentityH && tf.isCIDFontType2 && tf.fontFile2Valid === true &&
        tf.compositeGlyphsChecked >= 2 && tf.compositeValid === true &&
        tf.subsetNumGlyphs > 0 && tf.subsetNumGlyphs < ttfInfo.numGlyphs,
        'export.hb-shaped-subset-fontfile2-valid',
        `${cfg.tag} subset FontFile2 invalid or missing composites: ${JSON.stringify({ err: tf.fontFile2Error, comp: tf.compositeGlyphsChecked, sub: tf.subsetNumGlyphs, full: ttfInfo.numGlyphs })}`,
        { ...sCtx, tfErr: tf.fontFile2Error, comp: tf.compositeGlyphsChecked }
      );
      check(
        tf.maxBfcharChunk > 0 && tf.maxBfcharChunk <= 100 && (cfg.useExtWords ? tf.gidToStr.size > 100 : tf.gidToStr.size > 0),
        'export.hb-shaped-tounicode-chunk-100',
        `${cfg.tag} ToUnicode chunking invalid: maxBfcharChunk=${tf.maxBfcharChunk}, entries=${tf.gidToStr.size}`,
        { ...sCtx, maxBfcharChunk: tf.maxBfcharChunk, entries: tf.gidToStr.size }
      );
      const hasLigatureMapping = [...tf.gidToStr.values()].some((v) => v.includes('\u0644\u0627'));
      check(
        hasLigatureMapping,
        'export.hb-shaped-ligature-tounicode',
        `${cfg.tag} ToUnicode missing multi-codepoint Arabic Lam-Alef ligature mapping`,
        sCtx
      );
      check(
        shapedInfo.bdcCount === shapedInfo.emcCount && shapedInfo.spans.length >= 3,
        'export.hb-shaped-actualtext-bdc-emc-balanced',
        `${cfg.tag} BDC/EMC mismatch: bdc=${shapedInfo.bdcCount}, emc=${shapedInfo.emcCount}, spans=${shapedInfo.spans.length}`,
        { ...sCtx, bdc: shapedInfo.bdcCount, emc: shapedInfo.emcCount, spans: shapedInfo.spans.length }
      );
      check(
        shapedInfo.rawZeroGidHexCount === 0,
        'export.hb-shaped-zero-notdef-tofu',
        `${cfg.tag} emitted ${shapedInfo.rawZeroGidHexCount} <0000> .notdef tofu token(s)`,
        { ...sCtx, rawZeroGidHexCount: shapedInfo.rawZeroGidHexCount }
      );

      let sawTjAdjust = false;
      let sawNonZeroTs = false;
      const cleanBlockTexts = blocks.map((b) => ({ block: b, clean: sanitizeUnicodeForPdf(b.tr, { preserveJoiners: true }) }));
      for (const sp of shapedInfo.spans) {
        if (sp.tjNumbersCount > 0) sawTjAdjust = true;
        if (sp.sawNonZeroTs) sawNonZeroTs = true;
        check(
          sp.actualTextHex.startsWith('FEFF') && !sp.hasZeroGid && sp.tjCount >= 1,
          'export.hb-shaped-span-valid-tj',
          `${cfg.tag} invalid shaped span: hex=${sp.actualTextHex.slice(0, 16)}, zeroGid=${sp.hasZeroGid}, tjCount=${sp.tjCount}`,
          { ...sCtx, sp }
        );
        check(
          Math.abs(sp.finalRise) <= 1e-4,
          'export.hb-shaped-ts-reset-to-zero',
          `${cfg.tag} GPOS Ts not reset to 0 before EMC (finalRise=${sp.finalRise})`,
          { ...sCtx, finalRise: sp.finalRise, text: sp.actualText }
        );
        const owner = cleanBlockTexts.find((entry) => entry.clean.includes(sp.actualText))?.block;
        check(Boolean(owner), 'export.hb-shaped-actualtext-matches-source', `${cfg.tag} decoded ActualText "${sp.actualText}" did not match any source block`, { ...sCtx, actualText: sp.actualText });
        if (owner) {
          check(
            isFiniteNum(sp.emittedAdvPt) && sp.emittedAdvPt <= owner.box.w + 0.1,
            'export.hb-shaped-tj-advance-within-box',
            `${cfg.tag} total TJ advance ${sp.emittedAdvPt.toFixed(2)}pt exceeded block ${owner.id} box.w=${owner.box.w}`,
            { ...sCtx, blockId: owner.id, advPt: +sp.emittedAdvPt.toFixed(3), boxW: owner.box.w }
          );
        }
      }
      check(sawTjAdjust, 'export.hb-shaped-tj-has-adjustments', `${cfg.tag} TJ arrays lacked numeric kerning/offset adjustments`, sCtx);
      check(sawNonZeroTs, 'export.hb-shaped-gpos-ts-emitted', `${cfg.tag} non-zero GPOS yOffset Ts was not emitted`, sCtx);

      const allActual = shapedInfo.spans.map((sp) => sp.actualText).join(' ');
      for (const needle of ['ألا', 'می\u200Cخواهم', '42', 'PDF', 'שָׁלוֹם', 'किताब']) {
        check(
          allActual.includes(needle),
          'export.hb-shaped-actualtext-recovery',
          `${cfg.tag} ActualText missing "${needle}"`,
          { ...sCtx, needle }
        );
      }

      if (cfg.rot === 0) {
        const hebSpan = shapedInfo.spans.find((sp) => sp.actualText.includes('שָׁלוֹם'));
        const hebBox = blocks[1].box;
        const yTop = cfg.ph - hebBox.y;
        const seamY = yTop - hebBox.h * hebrewSeam;
        const botY = yTop - hebBox.h;
        check(
          Boolean(hebSpan) && (
            hebrewTextRegion === 'top'
              ? (hebSpan.y > seamY && hebSpan.y < yTop)
              : (hebSpan.y > botY && hebSpan.y < seamY)
          ),
          'export.hb-shaped-splitbg-band-placement',
          `${cfg.tag} Hebrew splitBg (${hebrewTextRegion}) baseline y=${hebSpan?.y} outside active band`,
          { ...sCtx, hebrewTextRegion, hebrewSeam, y: hebSpan?.y, seamY, yTop, botY }
        );
      }
    }
  });

  await runPart(violations, async () => {
    const r = createRng('export:hb-fallback-modes', seed);
    const ttfInfo = getStaticComplexScriptTtf(0);
    const { bytes: baseBytes, baseOps } = await getStaticSinglePagePdf(595, 842, 'Helvetica', 0);
    const complexBlock = {
      id: 0,
      kind: r.bool(0.4) ? 'label' : 'prose',
      tier: 0,
      box: { x: 40, y: 48, w: 260, h: 36 },
      size: 11,
      lineHeight: 1.25,
      align: 'right',
      family: 'sans',
      tr: r.pick(['الصفحة 42 من PDF', 'שָׁלוֹם עולם', 'नमस्ते किताब']),
      bg: { bg: [252, 250, 246], fg: [20, 20, 24], confident: true },
    };
    const fbMap = new Map([[1, [complexBlock]]]);

    const allFailModes = [
      ['absent', null],
      ['throws', createMockComplexShaper(ttfInfo, { failMode: 'throws' })],
      ['empty', createMockComplexShaper(ttfInfo, { failMode: 'empty' })],
      ['notdef', createMockComplexShaper(ttfInfo, { failMode: 'notdef' })],
      ['corrupt', createMockComplexShaper(ttfInfo, { failMode: 'corrupt' })],
    ];
    const fmBase = ((seed * 2) % allFailModes.length + allFailModes.length) % allFailModes.length;
    const failModes = seed === 1
      ? allFailModes
      : [allFailModes[fmBase], allFailModes[(fmBase + 1) % allFailModes.length]];

    for (const [label, badShaper] of failModes) {
      const pngCalls = [];
      const outBytes = await exportPdf(baseBytes, fbMap, {
        mode: 'overlay',
        customFontBytes: ttfInfo.bytes,
        shaper: badShaper,
        targetLang: 'ar',
        renderUnicodeBlock: (blk) => {
          pngCalls.push(blk.id);
          return makeMinimalPng(8, 6, [180, 180, 180]);
        },
      });
      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      const raw = getPageRawContent(reloaded, 0);
      const ops = await inspectPdfPage(reloaded, 0, raw, false);
      const t0 = await inspectPdfType0Fonts(reloaded, 0, raw);
      const shapedInfo = await inspectShapedPdfStream(reloaded, 0, raw, t0);
      const fCtx = { seed, failMode: label, pngCalls, ops, t0Count: t0.type0Fonts.length };

      check(
        pngCalls.length === 1 && pngCalls[0] === 0 &&
        ops.imageXObjectCount >= baseOps.imageXObjectCount + 1 &&
        ops.imageDoOps >= baseOps.imageDoOps + 1,
        'export.hb-fallback-routes-to-png',
        `shaper fallback (${label}) did not seamlessly route to PNG Image XObject`,
        fCtx
      );
      check(
        shapedInfo.rawZeroGidHexCount === 0 && t0.type0Fonts.length === 0,
        'export.hb-fallback-zero-tofu',
        `shaper fallback (${label}) leaked <0000> tofu or Type0 font (zeroGids=${shapedInfo.rawZeroGidHexCount}, type0=${t0.type0Fonts.length})`,
        fCtx
      );
    }

    const allNoPlateModes = [
      ['throws-no-plate', createMockComplexShaper(ttfInfo, { failMode: 'throws' })],
      ['notdef-no-plate', createMockComplexShaper(ttfInfo, { failMode: 'notdef' })],
    ];
    const noPlateModes = seed === 1 ? allNoPlateModes : [allNoPlateModes[seed % 2]];
    for (const [label, badShaper] of noPlateModes) {
      const outBytes = await exportPdf(baseBytes, fbMap, {
        mode: 'overlay',
        customFontBytes: ttfInfo.bytes,
        shaper: badShaper,
        targetLang: 'ar',
      });
      const reloaded = await PDFDocument.load(outBytes, DST_PDF_LOAD_OPTS);
      const raw = getPageRawContent(reloaded, 0);
      const ops = await inspectPdfPage(reloaded, 0, raw, false);
      const shapedInfo = await inspectShapedPdfStream(reloaded, 0, raw);
      check(
        ops.fillCount === baseOps.fillCount && shapedInfo.rawZeroGidHexCount === 0,
        'export.hb-fallback-no-orphan-cover',
        `shaper fallback (${label}) painted orphan cover rect or tofu (fills=${ops.fillCount} vs base=${baseOps.fillCount})`,
        { seed, label, ops, baseOps }
      );
    }
  });

  await runPart(violations, async () => {
    const r = createRng('export:failfast', seed);
    const { bytes: validBytes } = await getStaticSinglePagePdf(595, 842);
    const minimalJpeg = new Uint8Array([
      0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01,
      0x00, 0x01, 0x00, 0x00, 0xFF, 0xDB, 0x00, 0x43, 0x00, 0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08,
      0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0A, 0x0C, 0x14, 0x0D, 0x0C, 0x0B, 0x0B, 0x0C, 0x19, 0x12,
      0x13, 0x0F, 0x14, 0x1D, 0x1A, 0x1F, 0x1E, 0x1D, 0x1A, 0x1C, 0x1C, 0x20, 0x24, 0x2E, 0x27, 0x20,
      0x22, 0x2C, 0x23, 0x1C, 0x1C, 0x28, 0x37, 0x29, 0x2C, 0x30, 0x31, 0x34, 0x34, 0x34, 0x1F, 0x27,
      0x39, 0x3D, 0x38, 0x32, 0x3C, 0x2E, 0x33, 0x34, 0x32, 0xFF, 0xC0, 0x00, 0x0B, 0x08, 0x00, 0x01,
      0x00, 0x01, 0x01, 0x01, 0x11, 0x00, 0xFF, 0xC4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08, 0xFF, 0xC4, 0x00, 0x14,
      0x10, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0xFF, 0xDA, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3F, 0x00, 0x7F, 0xFF, 0xD9,
    ]);
    const pageMapWithNonLatin = new Map([[1, [{
      id: 0,
      kind: 'prose',
      box: { x: 40, y: 80, w: 300, h: 36 },
      size: 11,
      bold: false,
      family: 'sans',
      align: 'left',
      tr: `日本語テスト ${seed}`,
      bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true },
    }]]]);

    let fbInvCalls = 0;
    let invErr = null;
    try {
      await exportPdf(validBytes, pageMapWithNonLatin, {
        mode: 'overlay',
        pageCount: 1,
        renderUnicodeBlock: async () => {
          const e = new Error(`[invariant] dst injected invariant failure ${seed}`);
          e.isInvariant = true;
          throw e;
        },
        renderFallbackPage: async () => {
          fbInvCalls++;
          return { jpegBytes: minimalJpeg, width: 595, height: 842 };
        },
      });
    } catch (err) {
      invErr = err;
    }
    recordCoverage('export.failfast.invariant-rethrow');
    check(
      invErr instanceof Error && invErr.isInvariant === true && fbInvCalls === 0,
      'export.failfast-rethrows-invariant',
      `exportPdf swallowed isInvariant error into JPEG fallback (fbCalls=${fbInvCalls}, err=${invErr?.message})`,
      { seed, fbInvCalls, err: invErr?.message }
    );

    let fbTypeCalls = 0;
    let typeErr = null;
    try {
      await exportPdf(validBytes, pageMapWithNonLatin, {
        mode: 'overlay',
        pageCount: 1,
        renderUnicodeBlock: async () => {
          throw new TypeError(`dst injected TypeError ${seed}`);
        },
        renderFallbackPage: async () => {
          fbTypeCalls++;
          return { jpegBytes: minimalJpeg, width: 595, height: 842 };
        },
      });
    } catch (err) {
      typeErr = err;
    }
    recordCoverage('export.failfast.typeerror-rethrow');
    check(
      typeErr instanceof TypeError && fbTypeCalls === 0,
      'export.failfast-rethrows-typeerror',
      `exportPdf swallowed TypeError into JPEG fallback (fbCalls=${fbTypeCalls}, err=${typeErr?.message})`,
      { seed, fbTypeCalls, err: typeErr?.message }
    );

    const corruptBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, r.int(1, 250), 0xFF, 0x00]);
    let fbCorruptCalls = 0;
    const fbOut = await exportPdf(corruptBytes, new Map(), {
      mode: 'overlay',
      pageCount: 1,
      renderFallbackPage: async () => {
        fbCorruptCalls++;
        return { jpegBytes: minimalJpeg, width: 595, height: 842 };
      },
    });
    const fbReloaded = await PDFDocument.load(fbOut, DST_PDF_LOAD_OPTS);
    recordCoverage('export.failfast.corrupt-pdf-fallback');
    check(
      fbCorruptCalls === 1 && fbReloaded.getPageCount() === 1,
      'export.corrupt-pdf-still-falls-back',
      `corrupt source PDF did not fall back to renderFallbackPage cleanly (fbCalls=${fbCorruptCalls}, pages=${fbReloaded.getPageCount()})`,
      { seed, fbCorruptCalls }
    );
  });
}

function calcTtfChecksum(bytes) {
  let sum = 0;
  const len = bytes.length;
  for (let i = 0; i < len; i += 4) {
    const b0 = bytes[i] || 0;
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const b3 = i + 3 < len ? bytes[i + 3] : 0;
    const val = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
    sum = (sum + val) >>> 0;
  }
  return sum >>> 0;
}

function pad4(u8) {
  const rem = u8.length % 4;
  if (rem === 0) return u8;
  const out = new Uint8Array(u8.length + (4 - rem));
  out.set(u8, 0);
  return out;
}

function makeSimpleGlyfRect(xMin, yMin, xMax, yMax) {
  const out = new Uint8Array(36);
  const dv = new DataView(out.buffer);
  dv.setInt16(0, 1, false);
  dv.setInt16(2, xMin, false);
  dv.setInt16(4, yMin, false);
  dv.setInt16(6, xMax, false);
  dv.setInt16(8, yMax, false);
  dv.setUint16(10, 3, false);
  dv.setUint16(12, 0, false);
  out[14] = 0x01; out[15] = 0x01; out[16] = 0x01; out[17] = 0x01;
  const dx = xMax - xMin;
  const dy = yMax - yMin;
  dv.setInt16(18, xMin, false);
  dv.setInt16(20, dx, false);
  dv.setInt16(22, 0, false);
  dv.setInt16(24, -dx, false);
  dv.setInt16(26, yMin, false);
  dv.setInt16(28, 0, false);
  dv.setInt16(30, dy, false);
  dv.setInt16(32, 0, false);
  return out;
}

function makeCompositeGlyf(baseGid, accentGid) {
  const out = new Uint8Array(28);
  const dv = new DataView(out.buffer);
  dv.setInt16(0, -1, false);
  dv.setInt16(2, 50, false);
  dv.setInt16(4, 0, false);
  dv.setInt16(6, 550, false);
  dv.setInt16(8, 820, false);
  dv.setUint16(10, 0x0023, false);
  dv.setUint16(12, baseGid, false);
  dv.setInt16(14, 0, false);
  dv.setInt16(16, 0, false);
  dv.setUint16(18, 0x0003, false);
  dv.setUint16(20, accentGid, false);
  dv.setInt16(22, 80, false);
  dv.setInt16(24, 720, false);
  return out;
}

function buildCmapSubtableFmt4(bmpPairs) {
  const runs = [];
  for (const [cp, gid] of bmpPairs) {
    const prev = runs.at(-1);
    if (prev && cp === prev.end + 1 && gid === prev.startGid + (cp - prev.start)) {
      prev.end = cp;
    } else {
      runs.push({ start: cp, end: cp, startGid: gid });
    }
  }
  runs.push({ start: 0xFFFF, end: 0xFFFF, startGid: 0, isSentinel: true });

  const segCount = runs.length;
  const segCountX2 = segCount * 2;
  const entrySelector = Math.floor(Math.log2(segCount));
  const searchRange = (1 << entrySelector) * 2;
  const rangeShift = segCountX2 - searchRange;
  const length = 16 + segCount * 8;
  const buf = new Uint8Array(length);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 4, false);
  dv.setUint16(2, length, false);
  dv.setUint16(4, 0, false);
  dv.setUint16(6, segCountX2, false);
  dv.setUint16(8, searchRange, false);
  dv.setUint16(10, entrySelector, false);
  dv.setUint16(12, rangeShift, false);

  let off = 14;
  for (const r of runs) { dv.setUint16(off, r.end, false); off += 2; }
  dv.setUint16(off, 0, false); off += 2;
  for (const r of runs) { dv.setUint16(off, r.start, false); off += 2; }
  for (const r of runs) {
    const delta = r.isSentinel ? 1 : ((r.startGid - r.start) & 0xFFFF);
    dv.setUint16(off, delta, false);
    off += 2;
  }
  for (let i = 0; i < segCount; i++) { dv.setUint16(off, 0, false); off += 2; }
  return buf;
}

function buildCmapSubtableFmt12(allPairs) {
  const runs = [];
  for (const [cp, gid] of allPairs) {
    const prev = runs.at(-1);
    if (prev && cp === prev.end + 1 && gid === prev.startGid + (cp - prev.start)) {
      prev.end = cp;
    } else {
      runs.push({ start: cp, end: cp, startGid: gid });
    }
  }
  const length = 16 + runs.length * 12;
  const buf = new Uint8Array(length);
  const dv = new DataView(buf.buffer);
  dv.setUint16(0, 12, false);
  dv.setUint16(2, 0, false);
  dv.setUint32(4, length, false);
  dv.setUint32(8, 0, false);
  dv.setUint32(12, runs.length, false);
  let off = 16;
  for (const r of runs) {
    dv.setUint32(off, r.start, false);
    dv.setUint32(off + 4, r.end, false);
    dv.setUint32(off + 8, r.startGid, false);
    off += 12;
  }
  return buf;
}

function buildNameTable(psName) {
  const entries = [
    [1, psName],
    [2, 'Regular'],
    [4, psName],
    [6, psName],
  ];
  const encoded = entries.map(([id, str]) => {
    const b = new Uint8Array(str.length * 2);
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      b[i * 2] = (c >>> 8) & 0xFF;
      b[i * 2 + 1] = c & 0xFF;
    }
    return { id, b };
  });
  const count = encoded.length;
  const strOff = 6 + count * 12;
  const strLen = encoded.reduce((s, e) => s + e.b.length, 0);
  const out = new Uint8Array(strOff + strLen);
  const dv = new DataView(out.buffer);
  dv.setUint16(0, 0, false);
  dv.setUint16(2, count, false);
  dv.setUint16(4, strOff, false);
  let curRec = 6;
  let curStr = 0;
  for (const e of encoded) {
    dv.setUint16(curRec, 3, false);
    dv.setUint16(curRec + 2, 1, false);
    dv.setUint16(curRec + 4, 0x0409, false);
    dv.setUint16(curRec + 6, e.id, false);
    dv.setUint16(curRec + 8, e.b.length, false);
    dv.setUint16(curRec + 10, curStr, false);
    out.set(e.b, strOff + curStr);
    curRec += 12;
    curStr += e.b.length;
  }
  return out;
}

function buildDstSyntheticTtf(codePoints, {
  postscriptName = 'DstSynthSans',
  locaFormat = 1,
  includeFormat12 = true,
  compositeCp = 0x00E9,
} = {}) {
  const sortedCps = [...new Set(codePoints.filter((cp) => Number.isInteger(cp) && cp >= 0x20 && cp <= 0x10FFFF && (includeFormat12 || cp <= 0xFFFF)))].sort((a, b) => a - b);
  const hasComp = compositeCp != null && sortedCps.includes(compositeCp);
  const k = sortedCps.length;
  const baseCompGid = k + 1;
  const accentCompGid = k + 2;
  const numGlyphs = hasComp ? (k + 3) : (k + 1);

  const pairs = sortedCps.map((cp, idx) => [cp, idx + 1]);
  const bmpPairs = pairs.filter(([cp]) => cp <= 0xFFFF);

  const glyphBufs = [];
  const advWidths = [];
  glyphBufs.push(makeSimpleGlyfRect(50, 0, 550, 700));
  advWidths.push(600);
  for (let i = 0; i < sortedCps.length; i++) {
    const cp = sortedCps[i];
    if (hasComp && cp === compositeCp) {
      glyphBufs.push(makeCompositeGlyf(baseCompGid, accentCompGid));
      advWidths.push(560);
    } else if (cp === 0x20) {
      glyphBufs.push(new Uint8Array(0));
      advWidths.push(280);
    } else {
      const isWide = cp >= 0x3000;
      glyphBufs.push(makeSimpleGlyfRect(40, 0, isWide ? 900 : 520, 700));
      advWidths.push(isWide ? 960 : 580);
    }
  }
  if (hasComp) {
    glyphBufs.push(makeSimpleGlyfRect(50, 0, 480, 620));
    advWidths.push(540);
    glyphBufs.push(makeSimpleGlyfRect(0, 0, 140, 90));
    advWidths.push(240);
  }

  let glyfTotal = 0;
  for (const g of glyphBufs) glyfTotal += g.length;
  const glyf = new Uint8Array(glyfTotal);
  const loca = new Uint8Array((numGlyphs + 1) * (locaFormat === 0 ? 2 : 4));
  const locaDv = new DataView(loca.buffer);
  let gOff = 0;
  for (let gid = 0; gid < numGlyphs; gid++) {
    if (locaFormat === 0) locaDv.setUint16(gid * 2, gOff >>> 1, false);
    else locaDv.setUint32(gid * 4, gOff, false);
    glyf.set(glyphBufs[gid], gOff);
    gOff += glyphBufs[gid].length;
  }
  if (locaFormat === 0) locaDv.setUint16(numGlyphs * 2, gOff >>> 1, false);
  else locaDv.setUint32(numGlyphs * 4, gOff, false);

  const hmtx = new Uint8Array(numGlyphs * 4);
  const hmtxDv = new DataView(hmtx.buffer);
  for (let gid = 0; gid < numGlyphs; gid++) {
    hmtxDv.setUint16(gid * 4, advWidths[gid], false);
    hmtxDv.setInt16(gid * 4 + 2, 40, false);
  }

  const head = new Uint8Array(54);
  const headDv = new DataView(head.buffer);
  headDv.setUint32(0, 0x00010000, false);
  headDv.setUint32(4, 0x00010000, false);
  headDv.setUint32(8, 0, false);
  headDv.setUint32(12, 0x5F0F3CF5, false);
  headDv.setUint16(16, 0x000B, false);
  headDv.setUint16(18, 1000, false);
  headDv.setInt16(36, 0, false);
  headDv.setInt16(38, -200, false);
  headDv.setInt16(40, 1000, false);
  headDv.setInt16(42, 900, false);
  headDv.setUint16(44, 0, false);
  headDv.setUint16(46, 8, false);
  headDv.setInt16(48, 2, false);
  headDv.setInt16(50, locaFormat, false);
  headDv.setInt16(52, 0, false);

  const hhea = new Uint8Array(36);
  const hheaDv = new DataView(hhea.buffer);
  hheaDv.setUint32(0, 0x00010000, false);
  hheaDv.setInt16(4, 800, false);
  hheaDv.setInt16(6, -200, false);
  hheaDv.setInt16(8, 0, false);
  hheaDv.setUint16(10, 1000, false);
  hheaDv.setInt16(16, 940, false);
  hheaDv.setInt16(18, 1, false);
  hheaDv.setUint16(34, numGlyphs, false);

  const maxp = new Uint8Array(32);
  const maxpDv = new DataView(maxp.buffer);
  maxpDv.setUint32(0, 0x00010000, false);
  maxpDv.setUint16(4, numGlyphs, false);
  maxpDv.setUint16(6, 8, false);
  maxpDv.setUint16(8, 2, false);
  maxpDv.setUint16(10, 16, false);
  maxpDv.setUint16(12, 4, false);
  maxpDv.setUint16(14, 1, false);
  maxpDv.setUint16(28, 2, false);
  maxpDv.setUint16(30, 1, false);

  const os2 = new Uint8Array(78);
  const os2Dv = new DataView(os2.buffer);
  os2Dv.setUint16(0, 1, false);
  os2Dv.setUint16(4, 400, false);
  os2Dv.setUint16(6, 5, false);
  os2Dv.setInt16(68, 800, false);
  os2Dv.setInt16(70, -200, false);
  os2Dv.setUint16(74, 800, false);
  os2Dv.setUint16(76, 200, false);

  const post = new Uint8Array(32);
  const postDv = new DataView(post.buffer);
  postDv.setUint32(0, 0x00030000, false);

  const name = buildNameTable(postscriptName);

  const fmt4 = buildCmapSubtableFmt4(bmpPairs);
  const fmt12 = includeFormat12 ? buildCmapSubtableFmt12(pairs) : null;
  const numCmapRecs = fmt12 ? 2 : 1;
  const cmapHeaderLen = 4 + numCmapRecs * 8;
  const cmap = new Uint8Array(cmapHeaderLen + fmt4.length + (fmt12 ? fmt12.length : 0));
  const cmapDv = new DataView(cmap.buffer);
  cmapDv.setUint16(0, 0, false);
  cmapDv.setUint16(2, numCmapRecs, false);
  cmapDv.setUint16(4, 3, false);
  cmapDv.setUint16(6, 1, false);
  cmapDv.setUint32(8, cmapHeaderLen, false);
  cmap.set(fmt4, cmapHeaderLen);
  if (fmt12) {
    cmapDv.setUint16(12, 3, false);
    cmapDv.setUint16(14, 10, false);
    cmapDv.setUint32(16, cmapHeaderLen + fmt4.length, false);
    cmap.set(fmt12, cmapHeaderLen + fmt4.length);
  }

  const tables = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', name],
    ['post', post],
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const numTables = tables.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const dirEnd = 12 + numTables * 16;

  const padded = tables.map(([tag, data]) => ({ tag, rawLen: data.length, padded: pad4(data) }));
  const totalLen = dirEnd + padded.reduce((s, t) => s + t.padded.length, 0);
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, searchRange, false);
  dv.setUint16(8, entrySelector, false);
  dv.setUint16(10, rangeShift, false);

  let dataOff = dirEnd;
  let headOff = -1;
  for (let i = 0; i < numTables; i++) {
    const t = padded[i];
    const recOff = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[recOff + c] = t.tag.charCodeAt(c);
    dv.setUint32(recOff + 4, calcTtfChecksum(t.padded), false);
    dv.setUint32(recOff + 8, dataOff, false);
    dv.setUint32(recOff + 12, t.rawLen, false);
    out.set(t.padded, dataOff);
    if (t.tag === 'head') headOff = dataOff;
    dataOff += t.padded.length;
  }
  const adj = (0xB1B0AFBA - calcTtfChecksum(out)) >>> 0;
  dv.setUint32(headOff + 8, adj, false);

  return { bytes: out, numGlyphs, hasComp, compositeCp };
}

const staticComplexScriptTtfCache = new Map();
function getStaticComplexScriptTtf(locaFormat = 1) {
  const key = locaFormat === 0 ? 0 : 1;
  if (staticComplexScriptTtfCache.has(key)) return staticComplexScriptTtfCache.get(key);

  const cpSet = new Set();
  for (let cp = 0x20; cp <= 0x7E; cp++) cpSet.add(cp);
  cpSet.add(0x00AB);
  cpSet.add(0x00BB);
  cpSet.add(0x00E9);
  for (let cp = 0x0100; cp <= 0x016F; cp++) cpSet.add(cp);
  for (let cp = 0x05B0; cp <= 0x05C7; cp++) cpSet.add(cp);
  for (let cp = 0x05D0; cp <= 0x05EA; cp++) cpSet.add(cp);
  cpSet.add(0x060C);
  cpSet.add(0x061F);
  for (let cp = 0x0621; cp <= 0x064A; cp++) cpSet.add(cp);
  for (let cp = 0x064B; cp <= 0x0652; cp++) cpSet.add(cp);
  for (let cp = 0x0660; cp <= 0x0669; cp++) cpSet.add(cp);
  for (const cp of [0x067E, 0x0686, 0x0698, 0x06A9, 0x06AF, 0x06CC]) cpSet.add(cp);
  for (let cp = 0x0900; cp <= 0x0939; cp++) cpSet.add(cp);
  for (let cp = 0x093E; cp <= 0x094D; cp++) cpSet.add(cp);
  cpSet.add(0x0964);

  const sortedCps = [...cpSet].sort((a, b) => a - b);
  const compositeCp = 0x0623;
  const k = sortedCps.length;
  const baseCompGid = k + 1;
  const accentCompGid = k + 2;
  const ligComp1Gid = k + 3;
  const ligComp2Gid = k + 4;
  const ligLamAlefGid = k + 5;
  const numGlyphs = k + 6;
  const pairs = sortedCps.map((cp, idx) => [cp, idx + 1]);

  const isCombiningMark = (cp) => (
    (cp >= 0x05B0 && cp <= 0x05C7) ||
    (cp >= 0x064B && cp <= 0x0652) ||
    (cp >= 0x0900 && cp <= 0x0903) ||
    (cp >= 0x093E && cp <= 0x094D)
  );

  const glyphBufs = [];
  const advWidths = [];
  glyphBufs.push(makeSimpleGlyfRect(50, 0, 550, 700));
  advWidths.push(600);
  for (let i = 0; i < sortedCps.length; i++) {
    const cp = sortedCps[i];
    if (cp === compositeCp) {
      glyphBufs.push(makeCompositeGlyf(baseCompGid, accentCompGid));
      advWidths.push(560);
    } else if (cp === 0x20) {
      glyphBufs.push(new Uint8Array(0));
      advWidths.push(280);
    } else if (isCombiningMark(cp)) {
      glyphBufs.push(makeSimpleGlyfRect(20, 560, 180, 680));
      advWidths.push(200);
    } else {
      glyphBufs.push(makeSimpleGlyfRect(40, 0, 520, 700));
      advWidths.push(cp >= 0x0900 ? 600 : (cp >= 0x0590 ? 540 : 580));
    }
  }
  glyphBufs.push(makeSimpleGlyfRect(50, 0, 480, 620));
  advWidths.push(540);
  glyphBufs.push(makeSimpleGlyfRect(0, 0, 140, 90));
  advWidths.push(240);
  glyphBufs.push(makeSimpleGlyfRect(30, 0, 380, 660));
  advWidths.push(420);
  glyphBufs.push(makeSimpleGlyfRect(30, 0, 340, 660));
  advWidths.push(380);
  glyphBufs.push(makeCompositeGlyf(ligComp1Gid, ligComp2Gid));
  advWidths.push(740);

  let glyfTotal = 0;
  for (const g of glyphBufs) glyfTotal += g.length;
  const glyf = new Uint8Array(glyfTotal);
  const loca = new Uint8Array((numGlyphs + 1) * (key === 0 ? 2 : 4));
  const locaDv = new DataView(loca.buffer);
  let gOff = 0;
  for (let gid = 0; gid < numGlyphs; gid++) {
    if (key === 0) locaDv.setUint16(gid * 2, gOff >>> 1, false);
    else locaDv.setUint32(gid * 4, gOff, false);
    glyf.set(glyphBufs[gid], gOff);
    gOff += glyphBufs[gid].length;
  }
  if (key === 0) locaDv.setUint16(numGlyphs * 2, gOff >>> 1, false);
  else locaDv.setUint32(numGlyphs * 4, gOff, false);

  const hmtx = new Uint8Array(numGlyphs * 4);
  const hmtxDv = new DataView(hmtx.buffer);
  for (let gid = 0; gid < numGlyphs; gid++) {
    hmtxDv.setUint16(gid * 4, advWidths[gid], false);
    hmtxDv.setInt16(gid * 4 + 2, 30, false);
  }

  const head = new Uint8Array(54);
  const headDv = new DataView(head.buffer);
  headDv.setUint32(0, 0x00010000, false);
  headDv.setUint32(4, 0x00010000, false);
  headDv.setUint32(8, 0, false);
  headDv.setUint32(12, 0x5F0F3CF5, false);
  headDv.setUint16(16, 0x000B, false);
  headDv.setUint16(18, 1000, false);
  headDv.setInt16(36, 0, false);
  headDv.setInt16(38, -200, false);
  headDv.setInt16(40, 1000, false);
  headDv.setInt16(42, 900, false);
  headDv.setUint16(46, 8, false);
  headDv.setInt16(48, 2, false);
  headDv.setInt16(50, key, false);

  const hhea = new Uint8Array(36);
  const hheaDv = new DataView(hhea.buffer);
  hheaDv.setUint32(0, 0x00010000, false);
  hheaDv.setInt16(4, 800, false);
  hheaDv.setInt16(6, -200, false);
  hheaDv.setUint16(10, 1000, false);
  hheaDv.setInt16(16, 940, false);
  hheaDv.setInt16(18, 1, false);
  hheaDv.setUint16(34, numGlyphs, false);

  const maxp = new Uint8Array(32);
  const maxpDv = new DataView(maxp.buffer);
  maxpDv.setUint32(0, 0x00010000, false);
  maxpDv.setUint16(4, numGlyphs, false);
  maxpDv.setUint16(6, 8, false);
  maxpDv.setUint16(8, 2, false);
  maxpDv.setUint16(10, 16, false);
  maxpDv.setUint16(12, 4, false);
  maxpDv.setUint16(14, 1, false);
  maxpDv.setUint16(28, 2, false);
  maxpDv.setUint16(30, 1, false);

  const os2 = new Uint8Array(78);
  const os2Dv = new DataView(os2.buffer);
  os2Dv.setUint16(0, 1, false);
  os2Dv.setUint16(4, 400, false);
  os2Dv.setUint16(6, 5, false);
  os2Dv.setInt16(68, 800, false);
  os2Dv.setInt16(70, -200, false);
  os2Dv.setUint16(74, 800, false);
  os2Dv.setUint16(76, 200, false);

  const post = new Uint8Array(32);
  new DataView(post.buffer).setUint32(0, 0x00030000, false);
  const name = buildNameTable(`DstComplexSans${key}`);

  const fmt4 = buildCmapSubtableFmt4(pairs);
  const fmt12 = buildCmapSubtableFmt12(pairs);
  const cmapHeaderLen = 20;
  const cmap = new Uint8Array(cmapHeaderLen + fmt4.length + fmt12.length);
  const cmapDv = new DataView(cmap.buffer);
  cmapDv.setUint16(0, 0, false);
  cmapDv.setUint16(2, 2, false);
  cmapDv.setUint16(4, 3, false);
  cmapDv.setUint16(6, 1, false);
  cmapDv.setUint32(8, cmapHeaderLen, false);
  cmap.set(fmt4, cmapHeaderLen);
  cmapDv.setUint16(12, 3, false);
  cmapDv.setUint16(14, 10, false);
  cmapDv.setUint32(16, cmapHeaderLen + fmt4.length, false);
  cmap.set(fmt12, cmapHeaderLen + fmt4.length);

  const tables = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', name],
    ['post', post],
  ].sort((a, b) => (a[0] < b[0] ? -1 : 1));

  const numTables = tables.length;
  const entrySelector = Math.floor(Math.log2(numTables));
  const searchRange = (1 << entrySelector) * 16;
  const rangeShift = numTables * 16 - searchRange;
  const dirEnd = 12 + numTables * 16;
  const padded = tables.map(([tag, data]) => ({ tag, rawLen: data.length, padded: pad4(data) }));
  const totalLen = dirEnd + padded.reduce((s, t) => s + t.padded.length, 0);
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, searchRange, false);
  dv.setUint16(8, entrySelector, false);
  dv.setUint16(10, rangeShift, false);

  let dataOff = dirEnd;
  let headOff = -1;
  for (let i = 0; i < numTables; i++) {
    const t = padded[i];
    const recOff = 12 + i * 16;
    for (let c = 0; c < 4; c++) out[recOff + c] = t.tag.charCodeAt(c);
    dv.setUint32(recOff + 4, calcTtfChecksum(t.padded), false);
    dv.setUint32(recOff + 8, dataOff, false);
    dv.setUint32(recOff + 12, t.rawLen, false);
    out.set(t.padded, dataOff);
    if (t.tag === 'head') headOff = dataOff;
    dataOff += t.padded.length;
  }
  dv.setUint32(headOff + 8, (0xB1B0AFBA - calcTtfChecksum(out)) >>> 0, false);

  const parsed = truetypeMod.parseTrueType(out);
  const info = { bytes: out, parsed, numGlyphs, ligLamAlefGid, compositeCp };
  staticComplexScriptTtfCache.set(key, info);
  return info;
}

function createMockComplexShaper(ttfInfo, { zeroGidSpace = false, failMode = null } = {}) {
  const parsed = ttfInfo.parsed;
  const spaceGid = parsed.glyphForCodePoint(0x20).id;
  const mirrorMap = new Map([
    [0x28, 0x29], [0x29, 0x28], [0x5B, 0x5D], [0x5D, 0x5B],
    [0x7B, 0x7D], [0x7D, 0x7B], [0x3C, 0x3E], [0x3E, 0x3C],
    [0xAB, 0xBB], [0xBB, 0xAB],
  ]);
  const isMark = (cp) => (
    (cp >= 0x05B0 && cp <= 0x05C7) ||
    (cp >= 0x064B && cp <= 0x0652) ||
    (cp >= 0x0900 && cp <= 0x0903) ||
    (cp >= 0x093E && cp <= 0x094D)
  );
  const isIgnorable = (cp) => cp === 0x200C || cp === 0x200D || cp === 0x200E || cp === 0x200F || cp === 0x061C;

  return {
    shapeRun(_fontBytes, text, { direction = 'ltr' } = {}) {
      if (failMode === 'throws') throw new Error('mock-shaper-trap');
      if (failMode === 'empty') return [];
      if (failMode === 'notdef') return [{ gid: 0, cluster: 0, xAdvance: 520, yAdvance: 0, xOffset: 0, yOffset: 0 }];
      if (failMode === 'corrupt') return [{ gid: ttfInfo.numGlyphs + 99, cluster: 0, xAdvance: NaN, yAdvance: 0, xOffset: 0, yOffset: 0 }];

      const s = String(text || '');
      const clusters = [];
      for (let pos = 0; pos < s.length;) {
        const cp = s.codePointAt(pos);
        const step = cp > 0xFFFF ? 2 : 1;
        if (isIgnorable(cp)) {
          pos += step;
          continue;
        }
        if (cp === 0x0644 && pos + 1 < s.length && s.codePointAt(pos + 1) === 0x0627) {
          clusters.push({
            cluster: pos,
            glyphs: [{ gid: ttfInfo.ligLamAlefGid, xAdvance: 740, yAdvance: 0, xOffset: 0, yOffset: 0 }],
          });
          pos += 2;
          continue;
        }
        if (cp === 0x0915 && pos + 1 < s.length && s.codePointAt(pos + 1) === 0x093F) {
          const matraGid = parsed.glyphForCodePoint(0x093F).id;
          const kaGid = parsed.glyphForCodePoint(0x0915).id;
          clusters.push({
            cluster: pos,
            glyphs: [
              { gid: matraGid, xAdvance: 260, yAdvance: 0, xOffset: 0, yOffset: 60 },
              { gid: kaGid, xAdvance: 580, yAdvance: 0, xOffset: 0, yOffset: 0 },
            ],
          });
          pos += 2;
          continue;
        }
        if (isMark(cp)) {
          const mGid = parsed.glyphForCodePoint(cp).id;
          const mItem = { gid: mGid, xAdvance: 0, yAdvance: 0, xOffset: -120, yOffset: 180 };
          if (clusters.length > 0) clusters[clusters.length - 1].glyphs.push(mItem);
          else clusters.push({ cluster: pos, glyphs: [mItem] });
          pos += step;
          continue;
        }
        if (cp === 0x20) {
          clusters.push({
            cluster: pos,
            glyphs: [{ gid: zeroGidSpace ? 0 : spaceGid, xAdvance: 280, yAdvance: 0, xOffset: 0, yOffset: 0 }],
          });
          pos += step;
          continue;
        }
        const effCp = direction === 'rtl' && mirrorMap.has(cp) ? mirrorMap.get(cp) : cp;
        const gid = parsed.glyphForCodePoint(effCp).id;
        const baseAdv = parsed.advanceWidthOfGid(gid) || 540;
        clusters.push({
          cluster: pos,
          glyphs: [{ gid, xAdvance: Math.max(120, baseAdv - 30), yAdvance: 0, xOffset: 0, yOffset: 0 }],
        });
        pos += step;
      }

      if (direction === 'rtl') clusters.reverse();
      const out = [];
      for (const cl of clusters) {
        for (const g of cl.glyphs) {
          out.push({
            gid: g.gid,
            cluster: cl.cluster,
            xAdvance: g.xAdvance,
            yAdvance: g.yAdvance,
            xOffset: g.xOffset,
            yOffset: g.yOffset,
          });
        }
      }
      return out;
    },
  };
}

function readSubsetFontMetrics(ff2Bytes) {
  if (!(ff2Bytes instanceof Uint8Array) || ff2Bytes.length < 12) return null;
  const dv = new DataView(ff2Bytes.buffer, ff2Bytes.byteOffset, ff2Bytes.byteLength);
  const numTables = dv.getUint16(4, false);
  const tbls = new Map();
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    const tag = String.fromCharCode(ff2Bytes[off], ff2Bytes[off + 1], ff2Bytes[off + 2], ff2Bytes[off + 3]);
    tbls.set(tag, { offset: dv.getUint32(off + 8, false), length: dv.getUint32(off + 12, false) });
  }
  const head = tbls.get('head');
  const hhea = tbls.get('hhea');
  const maxp = tbls.get('maxp');
  const hmtx = tbls.get('hmtx');
  if (!head || !hhea || !maxp || !hmtx) return null;
  const upem = dv.getUint16(head.offset + 18, false) || 1000;
  const numGlyphs = dv.getUint16(maxp.offset + 4, false);
  const numHMetrics = dv.getUint16(hhea.offset + 34, false);
  const advWidths = new Uint16Array(numGlyphs);
  let last = 0;
  for (let g = 0; g < numGlyphs; g++) {
    if (g < numHMetrics) {
      last = dv.getUint16(hmtx.offset + g * 4, false);
    }
    advWidths[g] = last;
  }
  return { upem, advWidths };
}

async function inspectShapedPdfStream(pdfBytesOrDoc, pageIndex = 0, rawContentArg = null, preloadedType0 = null) {
  const doc = await resolvePdfDoc(pdfBytesOrDoc);
  const raw = rawContentArg !== null ? rawContentArg : getPageRawContent(doc, pageIndex);
  const metricsByFont = new Map();
  if (preloadedType0 && Array.isArray(preloadedType0.type0Fonts)) {
    for (const tf of preloadedType0.type0Fonts) {
      if (tf.fontMetrics) metricsByFont.set(tf.resName, tf.fontMetrics);
    }
  } else {
    const page = doc.getPage(pageIndex);
    const res = page.node.Resources();
    const fontRaw = res?.lookup ? res.lookup(PDFName.of('Font')) : null;
    const fontDict = fontRaw ? doc.context.lookup(fontRaw) : null;
    if (fontDict instanceof PDFDict) {
      for (const [k, v] of fontDict.entries()) {
        const fObj = doc.context.lookup(v);
        if (!(fObj instanceof PDFDict) || fObj.lookup(PDFName.of('Subtype')) !== PDFName.of('Type0')) continue;
        const resName = typeof k.decodeText === 'function' ? k.decodeText() : String(k).replace(/^\//, '');
        const descRaw = fObj.lookup(PDFName.of('DescendantFonts'));
        const descArr = descRaw ? doc.context.lookup(descRaw) : null;
        if (descArr instanceof PDFArray && descArr.size() > 0) {
          const cidFont = doc.context.lookup(descArr.get(0));
          const fd = cidFont instanceof PDFDict ? doc.context.lookup(cidFont.lookup(PDFName.of('FontDescriptor'))) : null;
          const ff2 = fd instanceof PDFDict ? readPdfStreamBytes(doc.context.lookup(fd.lookup(PDFName.of('FontFile2')))) : null;
          const m = ff2 ? readSubsetFontMetrics(ff2) : null;
          if (m) metricsByFont.set(resName, m);
        }
      }
    }
  }

  let rawZeroGidHexCount = 0;
  const tjOrTjRe = /<([0-9A-Fa-f]+)>\s*Tj\b|\[([^\]]*)\]\s*TJ\b/g;
  for (const m of raw.matchAll(tjOrTjRe)) {
    const checkHex = (hex) => {
      for (let i = 0; i + 4 <= hex.length; i += 4) {
        if (hex.slice(i, i + 4) === '0000') rawZeroGidHexCount++;
      }
    };
    if (m[1]) checkHex(m[1]);
    else if (m[2]) {
      for (const h of m[2].matchAll(/<([0-9A-Fa-f]+)>/g)) checkHex(h[1]);
    }
  }

  const bdcCount = (raw.match(/\/Span\s*<<[\s\S]*?\/ActualText\s*<[0-9A-Fa-f]+>[\s\S]*?>>\s*BDC\b/g) || []).length;
  const emcCount = (raw.match(/\bEMC\b/g) || []).length;

  const spans = [];
  const tokenRe = /\/([^\s/\[\]()<>]+)\s+([-+]?\d+(?:\.\d+)?)\s+Tf\b|([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+Tm\b|\/Span\s*<<[\s\S]*?\/ActualText\s*<([0-9A-Fa-f]+)>[\s\S]*?>>\s*BDC\b([\s\S]*?)\bEMC\b/g;
  let curFont = null;
  let curSize = 0;
  let curX = 0;
  let curY = 0;
  for (const m of raw.matchAll(tokenRe)) {
    if (m[1]) {
      curFont = m[1];
      curSize = Number(m[2]);
    } else if (m[3] !== undefined) {
      curX = Number(m[7]);
      curY = Number(m[8]);
    } else if (m[9] !== undefined) {
      const hex = m[9].toUpperCase();
      const body = m[10] || '';
      const actualText = hex.startsWith('FEFF') ? decodeHexUtf16Be(hex.slice(4)) : decodeHexUtf16Be(hex);
      const metrics = metricsByFont.get(curFont) || null;
      let curRise = 0;
      let sawNonZeroTs = false;
      let tjCount = 0;
      let tjNumbersCount = 0;
      let hasZeroGid = false;
      let adv1000 = 0;

      const bodyRe = /([-+]?\d+(?:\.\d+)?)\s+Ts\b|\[([^\]]*)\]\s*TJ\b/g;
      for (const bm of body.matchAll(bodyRe)) {
        if (bm[1] !== undefined) {
          curRise = Number(bm[1]);
          if (Math.abs(curRise) > 1e-4) sawNonZeroTs = true;
        } else if (bm[2] !== undefined) {
          tjCount++;
          const arrBody = bm[2];
          const itemRe = /<([0-9A-Fa-f]+)>|([-+]?\d+(?:\.\d+)?)/g;
          for (const im of arrBody.matchAll(itemRe)) {
            if (im[1] !== undefined) {
              const gHex = im[1];
              for (let i = 0; i + 4 <= gHex.length; i += 4) {
                const subGid = parseInt(gHex.slice(i, i + 4), 16);
                if (subGid === 0) hasZeroGid = true;
                if (metrics && subGid < metrics.advWidths.length) {
                  adv1000 += (metrics.advWidths[subGid] * 1000) / metrics.upem;
                }
              }
            } else if (im[2] !== undefined) {
              tjNumbersCount++;
              adv1000 -= Number(im[2]);
            }
          }
        }
      }
      spans.push({
        actualTextHex: hex,
        actualText,
        fontSize: curSize,
        x: curX,
        y: curY,
        tjCount,
        tjNumbersCount,
        sawNonZeroTs,
        finalRise: curRise,
        hasZeroGid,
        emittedAdvPt: adv1000 * (curSize / 1000),
      });
    }
  }
  return { bdcCount, emcCount, spans, rawZeroGidHexCount };
}

function makeNonZeroOffsetBufferView(bytes, padBefore, padAfter) {
  const backing = Buffer.alloc(padBefore + bytes.length + padAfter, 0xA5);
  backing.set(bytes, padBefore);
  return backing.subarray(padBefore, padBefore + bytes.length);
}

function decodeHexUtf16Be(hex) {
  let out = '';
  for (let i = 0; i + 4 <= hex.length; i += 4) {
    out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
  }
  return out;
}

function parseToUnicodeCmap(cmapText) {
  const gidToStr = new Map();
  let maxBfcharChunk = 0;
  const bfcharRe = /(\d+)\s+beginbfchar([\s\S]*?)endbfchar/g;
  for (const m of cmapText.matchAll(bfcharRe)) {
    const declared = Number(m[1]);
    const body = m[2];
    const pairs = [...body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)];
    maxBfcharChunk = Math.max(maxBfcharChunk, declared, pairs.length);
    for (const p of pairs) {
      gidToStr.set(p[1].toUpperCase().padStart(4, '0'), decodeHexUtf16Be(p[2]));
    }
  }
  const bfrangeRe = /(\d+)\s+beginbfrange([\s\S]*?)endbfrange/g;
  for (const m of cmapText.matchAll(bfrangeRe)) {
    const body = m[2];
    for (const p of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const start = parseInt(p[1], 16);
      const end = parseInt(p[2], 16);
      let dst = parseInt(p[3], 16);
      for (let g = start; g <= end; g++, dst++) {
        gidToStr.set(g.toString(16).toUpperCase().padStart(4, '0'), String.fromCodePoint(dst));
      }
    }
  }
  return { gidToStr, maxBfcharChunk };
}

function validateSubsetFontFile2(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12) {
    return { valid: false, error: 'FontFile2 too short', subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfnt = dv.getUint32(0, false);
  if (sfnt !== 0x00010000 && sfnt !== 0x74727565) {
    return { valid: false, error: `bad sfntVersion 0x${sfnt.toString(16)}`, subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
  }
  const numTables = dv.getUint16(4, false);
  if (12 + numTables * 16 > bytes.length) {
    return { valid: false, error: 'truncated table directory', subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
  }
  const tbls = new Map();
  for (let i = 0; i < numTables; i++) {
    const off = 12 + i * 16;
    const tag = String.fromCharCode(bytes[off], bytes[off + 1], bytes[off + 2], bytes[off + 3]);
    const offset = dv.getUint32(off + 8, false);
    const length = dv.getUint32(off + 12, false);
    if (offset + length > bytes.length) {
      return { valid: false, error: `table ${tag} out of bounds`, subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
    }
    tbls.set(tag, { offset, length });
  }
  for (const req of ['head', 'hhea', 'maxp', 'hmtx', 'loca', 'glyf']) {
    if (!tbls.has(req)) {
      return { valid: false, error: `missing required table ${req}`, subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
    }
  }
  const wholeSum = calcTtfChecksum(bytes);
  if (wholeSum !== 0xB1B0AFBA) {
    return { valid: false, error: `head checkSumAdjustment mismatch (got 0x${wholeSum.toString(16)})`, subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
  }
  const head = tbls.get('head');
  const maxp = tbls.get('maxp');
  const loca = tbls.get('loca');
  const glyf = tbls.get('glyf');
  const indexToLocFormat = dv.getInt16(head.offset + 50, false);
  const numGlyphs = dv.getUint16(maxp.offset + 4, false);
  const expectedLocaLen = (numGlyphs + 1) * (indexToLocFormat === 0 ? 2 : 4);
  if (loca.length < expectedLocaLen) {
    return { valid: false, error: `loca length ${loca.length} < expected ${expectedLocaLen}`, subsetNumGlyphs: numGlyphs, compositeGlyphsChecked: 0, compositeValid: false };
  }
  const offsets = [];
  for (let g = 0; g <= numGlyphs; g++) {
    const o = indexToLocFormat === 0
      ? dv.getUint16(loca.offset + g * 2, false) * 2
      : dv.getUint32(loca.offset + g * 4, false);
    if (o > glyf.length || (offsets.length > 0 && o < offsets.at(-1))) {
      return { valid: false, error: `invalid loca offset ${o} for gid ${g}`, subsetNumGlyphs: numGlyphs, compositeGlyphsChecked: 0, compositeValid: false };
    }
    offsets.push(o);
  }
  let compositeGlyphsChecked = 0;
  let compositeValid = true;
  for (let g = 0; g < numGlyphs; g++) {
    const start = offsets[g];
    const end = offsets[g + 1];
    if (end - start < 10) continue;
    const nContours = dv.getInt16(glyf.offset + start, false);
    if (nContours < 0) {
      compositeGlyphsChecked++;
      let pos = glyf.offset + start + 10;
      const limit = glyf.offset + end;
      while (pos + 4 <= limit) {
        const flags = dv.getUint16(pos, false);
        const compGid = dv.getUint16(pos + 2, false);
        pos += 4;
        if (compGid >= numGlyphs || offsets[compGid + 1] <= offsets[compGid]) {
          compositeValid = false;
          return { valid: false, error: `composite gid ${g} references invalid/empty component gid ${compGid} (numGlyphs=${numGlyphs})`, subsetNumGlyphs: numGlyphs, compositeGlyphsChecked, compositeValid };
        }
        pos += (flags & 0x0001) ? 4 : 2;
        if (flags & 0x0008) pos += 2;
        else if (flags & 0x0040) pos += 4;
        else if (flags & 0x0080) pos += 8;
        if (!(flags & 0x0020)) break;
      }
    }
  }
  return { valid: true, error: null, subsetNumGlyphs: numGlyphs, compositeGlyphsChecked, compositeValid };
}

const PDF_FILL_RE = /(?:^|\s)(?:h\s+f\*?|re\s+f\*?)(?=\s|$)/gm;
const PDF_BT_RE = /(?:^|\s)BT(?=\s|$)/gm;
const PDF_TEXT_SHOW_RE = /(?:>|(?<!\\)\))\s*Tj\b|\]\s*TJ\b/g;
const PDF_DO_RE = /\/([^\s/\[\]()<>]+)\s+Do\b/g;
const PDF_HAS_RE_FILL_RE = /(?:^|\s)re\s+f/;
const PDF_LIB_RECT_RE = /1\s+0\s+0\s+1\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+cm(?:\s+1\s+0\s+0\s+1\s+0\s+0\s+cm)*\s+0\s+0\s+m\s+0\s+([-+]?\d+(?:\.\d+)?)\s+l\s+([-+]?\d+(?:\.\d+)?)\s+[-+]?\d+(?:\.\d+)?\s+l\s+[-+]?\d+(?:\.\d+)?\s+0\s+l\s+h\s+f\*?/g;
const PDF_RE_RECT_RE = /([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+re\s+f\*?/g;
const PDF_TYPE0_TOKEN_RE = /\/([^\s/\[\]()<>]+)\s+[\d.+-]+\s+Tf|<([0-9A-Fa-f]+)>\s*Tj|\[([^\]]*)\]\s*TJ/g;
const PDF_HEX_ITEM_RE = /<([0-9A-Fa-f]+)>/g;
const PDF_TJ_PART_RE = /<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^\\)])*)\)/g;

async function resolvePdfDoc(pdfBytesOrDoc) {
  return pdfBytesOrDoc instanceof PDFDocument ? pdfBytesOrDoc : await PDFDocument.load(pdfBytesOrDoc, DST_PDF_LOAD_OPTS);
}

function readPdfStreamBytes(stream) {
  if (!(stream instanceof PDFRawStream)) return null;
  const hasFilter = !!stream.dict.lookup(PDFName.of('Filter'));
  const raw = hasFilter ? inflateSync(stream.contents) : stream.contents;
  return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
}

function getPageRawContent(doc, pageIndex = 0) {
  const page = doc.getPage(pageIndex);
  const contents = page.node.Contents();
  const chunks = [];
  if (contents) {
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
    for (const ref of refs) {
      const b = readPdfStreamBytes(doc.context.lookup(ref));
      if (b) chunks.push(Buffer.from(b.buffer, b.byteOffset, b.byteLength).toString('latin1'));
    }
  }
  return chunks.join('\n');
}

async function inspectPdfType0Fonts(pdfBytesOrDoc, pageIndex = 0, rawContentArg = null) {
  const doc = await resolvePdfDoc(pdfBytesOrDoc);
  const page = doc.getPage(pageIndex);

  const type0Fonts = [];
  const type0ByRes = new Map();
  const res = page.node.Resources();
  const fontRaw = res?.lookup ? res.lookup(PDFName.of('Font')) : null;
  const fontDict = fontRaw ? doc.context.lookup(fontRaw) : null;
  if (fontDict instanceof PDFDict) {
    for (const [k, v] of fontDict.entries()) {
      const fObj = doc.context.lookup(v);
      if (!(fObj instanceof PDFDict)) continue;
      if (fObj.lookup(PDFName.of('Subtype')) !== PDFName.of('Type0')) continue;
      const resName = typeof k.decodeText === 'function' ? k.decodeText() : String(k).replace(/^\//, '');
      const isIdentityH = fObj.lookup(PDFName.of('Encoding')) === PDFName.of('Identity-H');

      const tuStream = doc.context.lookup(fObj.lookup(PDFName.of('ToUnicode')));
      const tuBytes = readPdfStreamBytes(tuStream);
      const tuText = tuBytes ? Buffer.from(tuBytes.buffer, tuBytes.byteOffset, tuBytes.byteLength).toString('latin1') : '';
      const { gidToStr, maxBfcharChunk } = parseToUnicodeCmap(tuText);

      let isCIDFontType2 = false;
      let ff2Res = { valid: false, error: 'missing FontFile2', subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
      let fontMetrics = null;
      const descRaw = fObj.lookup(PDFName.of('DescendantFonts'));
      const descArr = descRaw ? doc.context.lookup(descRaw) : null;
      if (descArr instanceof PDFArray && descArr.size() > 0) {
        const cidFont = doc.context.lookup(descArr.get(0));
        if (cidFont instanceof PDFDict) {
          isCIDFontType2 = cidFont.lookup(PDFName.of('Subtype')) === PDFName.of('CIDFontType2');
          const fd = doc.context.lookup(cidFont.lookup(PDFName.of('FontDescriptor')));
          if (fd instanceof PDFDict) {
            const ff2Stream = doc.context.lookup(fd.lookup(PDFName.of('FontFile2')));
            const ff2Bytes = readPdfStreamBytes(ff2Stream);
            if (ff2Bytes) {
              ff2Res = validateSubsetFontFile2(ff2Bytes);
              fontMetrics = readSubsetFontMetrics(ff2Bytes);
            }
          }
        }
      }

      const entry = {
        resName,
        isIdentityH,
        isCIDFontType2,
        maxBfcharChunk,
        gidToStr,
        fontFile2Valid: ff2Res.valid,
        fontFile2Error: ff2Res.error,
        subsetNumGlyphs: ff2Res.subsetNumGlyphs,
        compositeGlyphsChecked: ff2Res.compositeGlyphsChecked,
        compositeValid: ff2Res.compositeValid,
        fontMetrics,
      };
      type0Fonts.push(entry);
      type0ByRes.set(resName, entry);
    }
  }

  if (type0Fonts.length === 0) {
    return { type0Fonts, recoveredText: '' };
  }

  const rawContent = rawContentArg !== null ? rawContentArg : getPageRawContent(doc, pageIndex);
  let curFont = null;
  let recoveredText = '';
  PDF_TYPE0_TOKEN_RE.lastIndex = 0;
  for (const m of rawContent.matchAll(PDF_TYPE0_TOKEN_RE)) {
    if (m[1]) {
      curFont = m[1];
    } else if (curFont && type0ByRes.has(curFont)) {
      const map = type0ByRes.get(curFont).gidToStr;
      if (m[2]) {
        const hex = m[2];
        for (let i = 0; i + 4 <= hex.length; i += 4) {
          const k = hex.slice(i, i + 4).toUpperCase();
          if (map.has(k)) recoveredText += map.get(k);
        }
      } else if (m[3]) {
        PDF_HEX_ITEM_RE.lastIndex = 0;
        for (const h of m[3].matchAll(PDF_HEX_ITEM_RE)) {
          const hex = h[1];
          for (let i = 0; i + 4 <= hex.length; i += 4) {
            const k = hex.slice(i, i + 4).toUpperCase();
            if (map.has(k)) recoveredText += map.get(k);
          }
        }
      }
    }
  }

  return { type0Fonts, recoveredText };
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32Bytes(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32Bytes(out.subarray(4, 8 + data.length)), false);
  return out;
}

const minimalPngCache = new Map();
function makeMinimalPng(w, h, [r, g, b]) {
  const key = `${w}x${h}:${r},${g},${b}`;
  const hit = minimalPngCache.get(key);
  if (hit) return hit;
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, w, false);
  idv.setUint32(4, h, false);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowBytes = 1 + w * 3;
  const raw = new Uint8Array(h * rowBytes);
  for (let y = 0; y < h; y++) {
    const off = y * rowBytes;
    raw[off] = 0;
    for (let x = 0; x < w; x++) {
      const p = off + 1 + x * 3;
      raw[p] = r; raw[p + 1] = g; raw[p + 2] = b;
    }
  }
  const cIHDR = makePngChunk('IHDR', ihdr);
  const cIDAT = makePngChunk('IDAT', new Uint8Array(deflateSync(raw)));
  const cIEND = makePngChunk('IEND', new Uint8Array(0));
  const out = new Uint8Array(sig.length + cIHDR.length + cIDAT.length + cIEND.length);
  let pos = 0;
  for (const part of [sig, cIHDR, cIDAT, cIEND]) { out.set(part, pos); pos += part.length; }
  if (minimalPngCache.size < 64) minimalPngCache.set(key, out);
  return out;
}

async function inspectPdfPage(pdfBytesOrDoc, pageIndex = 0, rawContentArg = null, needRects = true) {
  const doc = await resolvePdfDoc(pdfBytesOrDoc);
  const page = doc.getPage(pageIndex);

  const raw = rawContentArg !== null ? rawContentArg : getPageRawContent(doc, pageIndex);
  const fillCount = (raw.match(PDF_FILL_RE) || []).length;
  const btOps = (raw.match(PDF_BT_RE) || []).length;
  const textShowOps = btOps > 0 ? (raw.match(PDF_TEXT_SHOW_RE) || []).length : 0;
  const doMatches = [];
  if (raw.includes('Do')) {
    PDF_DO_RE.lastIndex = 0;
    for (const m of raw.matchAll(PDF_DO_RE)) doMatches.push(m[1]);
  }

  const fillRects = [];
  if (needRects && fillCount > 0) {
    PDF_LIB_RECT_RE.lastIndex = 0;
    for (const m of raw.matchAll(PDF_LIB_RECT_RE)) {
      fillRects.push({
        x: +Number(m[1]).toFixed(3),
        y: +Number(m[2]).toFixed(3),
        w: +Number(m[4]).toFixed(3),
        h: +Number(m[3]).toFixed(3),
      });
    }
    if (PDF_HAS_RE_FILL_RE.test(raw)) {
      PDF_RE_RECT_RE.lastIndex = 0;
      for (const m of raw.matchAll(PDF_RE_RECT_RE)) {
        fillRects.push({
          x: +Number(m[1]).toFixed(3),
          y: +Number(m[2]).toFixed(3),
          w: +Number(m[3]).toFixed(3),
          h: +Number(m[4]).toFixed(3),
        });
      }
    }
  }

  const imageNames = new Set();
  const res = page.node.Resources();
  const xobjRaw = res?.lookup ? res.lookup(PDFName.of('XObject')) : null;
  const xobjDict = xobjRaw ? doc.context.lookup(xobjRaw) : null;
  if (xobjDict instanceof PDFDict) {
    for (const [k, v] of xobjDict.entries()) {
      const obj = doc.context.lookup(v);
      const subtype = obj?.dict?.lookup?.(PDFName.of('Subtype'));
      if (subtype === PDFName.of('Image')) {
        const nameStr = typeof k.decodeText === 'function' ? k.decodeText() : String(k).replace(/^\//, '');
        imageNames.add(nameStr);
      }
    }
  }
  let imageDoOps = 0;
  for (let i = 0; i < doMatches.length; i++) {
    if (imageNames.has(doMatches[i])) imageDoOps++;
  }

  return {
    fillCount,
    btOps,
    textShowOps,
    fillRects,
    doOps: doMatches.length,
    imageXObjectCount: imageNames.size,
    imageDoOps,
  };
}

let cachedRefHelvBoldPromise = null;
function getRefHelvBold() {
  if (!cachedRefHelvBoldPromise) {
    cachedRefHelvBoldPromise = (async () => {
      const doc = await PDFDocument.create();
      return await doc.embedFont(StandardFonts.HelveticaBold);
    })();
  }
  return cachedRefHelvBoldPromise;
}

const WINANSI_80_9F = {
  0x80: '\u20AC', 0x82: '\u201A', 0x83: '\u0192', 0x84: '\u201E', 0x85: '\u2026',
  0x86: '\u2020', 0x87: '\u2021', 0x88: '\u02C6', 0x89: '\u2030', 0x8A: '\u0160',
  0x8B: '\u2039', 0x8C: '\u0152', 0x8E: '\u017D', 0x91: '\u2018', 0x92: '\u2019',
  0x93: '\u201C', 0x94: '\u201D', 0x95: '\u2022', 0x96: '\u2013', 0x97: '\u2014',
  0x98: '\u02DC', 0x99: '\u2122', 0x9A: '\u0161', 0x9B: '\u203A', 0x9C: '\u0153',
  0x9E: '\u017E', 0x9F: '\u0178',
};

function decodeWinAnsiByte(b) {
  if (b >= 0x80 && b <= 0x9F) return WINANSI_80_9F[b] || '';
  return String.fromCharCode(b);
}

function decodePdfHexWinAnsi(hex) {
  let out = '';
  const clean = hex.replace(/\s+/g, '');
  for (let i = 0; i + 2 <= clean.length; i += 2) {
    out += decodeWinAnsiByte(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

function decodePdfLiteralWinAnsi(lit) {
  let out = '';
  for (let i = 0; i < lit.length; i++) {
    const ch = lit[i];
    if (ch === '\\' && i + 1 < lit.length) {
      const nxt = lit[++i];
      if (nxt === 'n') out += '\n';
      else if (nxt === 'r') out += '\r';
      else if (nxt === 't') out += '\t';
      else if (nxt === 'b') out += '\b';
      else if (nxt === 'f') out += '\f';
      else if (nxt >= '0' && nxt <= '7') {
        let oct = nxt;
        while (oct.length < 3 && i + 1 < lit.length && lit[i + 1] >= '0' && lit[i + 1] <= '7') {
          oct += lit[++i];
        }
        out += decodeWinAnsiByte(parseInt(oct, 8) & 0xFF);
      } else {
        out += nxt;
      }
    } else {
      out += decodeWinAnsiByte(ch.charCodeAt(0) & 0xFF);
    }
  }
  return out;
}

function isPdfDelimOrWs(c) {
  return c <= 32 || c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
}

async function extractPdfTextDrawOps(pdfBytesOrDoc, pageIndex = 0, rawContentArg = null) {
  const doc = await resolvePdfDoc(pdfBytesOrDoc);
  const raw = rawContentArg !== null ? rawContentArg : getPageRawContent(doc, pageIndex);

  const ops = [];
  const stateStack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let inText = false;
  let fontRes = null;
  let fontSize = 0;
  let tz = 100;
  let tm = [1, 0, 0, 1, 0, 0];

  const args = [];
  const len = raw.length;
  let i = 0;
  while (i < len) {
    const ch = raw.charCodeAt(i);
    if (ch <= 32) {
      i++;
      continue;
    }
    if (ch === 37) {
      while (i < len && raw.charCodeAt(i) !== 10 && raw.charCodeAt(i) !== 13) i++;
      continue;
    }
    if (ch === 40) {
      const start = ++i;
      let depth = 1;
      while (i < len && depth > 0) {
        const c = raw.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        if (c === 40) depth++;
        else if (c === 41) { depth--; if (depth === 0) break; }
        i++;
      }
      args.push({ t: 3, v: raw.slice(start, i) });
      if (i < len) i++;
      continue;
    }
    if (ch === 60) {
      if (i + 1 < len && raw.charCodeAt(i + 1) === 60) {
        i += 2;
        let depth = 1;
        while (i + 1 < len && depth > 0) {
          if (raw.charCodeAt(i) === 60 && raw.charCodeAt(i + 1) === 60) { depth++; i += 2; }
          else if (raw.charCodeAt(i) === 62 && raw.charCodeAt(i + 1) === 62) { depth--; i += 2; }
          else i++;
        }
        args.push({ t: 0, v: '' });
        continue;
      }
      const start = ++i;
      while (i < len && raw.charCodeAt(i) !== 62) i++;
      args.push({ t: 2, v: raw.slice(start, i) });
      if (i < len) i++;
      continue;
    }
    if (ch === 91) {
      const start = ++i;
      let depth = 1;
      while (i < len && depth > 0) {
        const c = raw.charCodeAt(i);
        if (c === 40) {
          i++;
          let pDepth = 1;
          while (i < len && pDepth > 0) {
            const pc = raw.charCodeAt(i);
            if (pc === 92) { i += 2; continue; }
            if (pc === 40) pDepth++;
            else if (pc === 41) pDepth--;
            i++;
          }
          continue;
        }
        if (c === 91) depth++;
        else if (c === 93) { depth--; if (depth === 0) break; }
        i++;
      }
      args.push({ t: 4, v: raw.slice(start, i) });
      if (i < len) i++;
      continue;
    }
    if (ch === 47) {
      const start = ++i;
      while (i < len && !isPdfDelimOrWs(raw.charCodeAt(i))) i++;
      args.push({ t: 1, v: raw.slice(start, i) });
      continue;
    }
    const start = i;
    while (i < len && !isPdfDelimOrWs(raw.charCodeAt(i))) i++;
    if (i === start) { i++; continue; }
    if ((ch >= 48 && ch <= 57) || ch === 45 || ch === 43 || ch === 46) {
      args.push(Number(raw.slice(start, i)));
      continue;
    }
    const op = raw.slice(start, i);
    const n = args.length;
    if (op === 'q') {
      stateStack.push({ ctm: ctm.slice(), tz });
    } else if (op === 'Q') {
      const prev = stateStack.pop();
      ctm = prev ? prev.ctm : [1, 0, 0, 1, 0, 0];
      tz = prev ? prev.tz : 100;
    } else if (op === 'BT') {
      inText = true;
      tm = [1, 0, 0, 1, 0, 0];
    } else if (op === 'ET') {
      inText = false;
    } else if (op === 'cm' && n >= 6) {
      ctm = refMulCtm(ctm, [args[n - 6], args[n - 5], args[n - 4], args[n - 3], args[n - 2], args[n - 1]]);
    } else if (op === 'Tm' && n >= 6) {
      tm = [args[n - 6], args[n - 5], args[n - 4], args[n - 3], args[n - 2], args[n - 1]];
    } else if (op === 'Tf' && n >= 2) {
      const fArg = args[n - 2];
      fontRes = typeof fArg === 'object' && fArg !== null ? fArg.v : String(fArg);
      fontSize = Number(args[n - 1]);
    } else if (op === 'Tz' && n >= 1) {
      tz = Number(args[n - 1]);
    } else if ((op === 'Td' || op === 'TD') && n >= 2) {
      tm = refMulCtm(tm, [1, 0, 0, 1, args[n - 2], args[n - 1]]);
    } else if (inText && (op === 'Tj' || op === 'TJ') && n >= 1) {
      const last = args[n - 1];
      let text = '';
      if (last && typeof last === 'object') {
        if (last.t === 2) {
          text = decodePdfHexWinAnsi(last.v);
        } else if (last.t === 3) {
          text = decodePdfLiteralWinAnsi(last.v);
        } else if (last.t === 4) {
          PDF_TJ_PART_RE.lastIndex = 0;
          for (const p of last.v.matchAll(PDF_TJ_PART_RE)) {
            if (p[1] !== undefined) text += decodePdfHexWinAnsi(p[1]);
            else if (p[2] !== undefined) text += decodePdfLiteralWinAnsi(p[2]);
          }
        }
      }
      const combined = refMulCtm(ctm, tm);
      const effScaleX = Math.hypot(combined[0], combined[1]) * (tz / 100);
      ops.push({
        fontRes,
        size: fontSize,
        tz,
        x: combined[4],
        y: combined[5],
        effScaleX,
        text,
      });
    }
    args.length = 0;
  }
  return ops;
}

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

async function runOcrSeed(seed, rng, violations) {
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
}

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

function makeRandomBytes(rng, len) {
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

function pickEventNavSeq(state, rng) {
  const roll = rng.next();
  if (roll < 0.48) return state.navSeq;
  if (roll < 0.82) return Math.max(0, state.navSeq - rng.int(1, 3));
  return state.navSeq + rng.int(1, 2);
}

async function runStateSeed(seed, rng, violations) {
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
}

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

async function runCacheSeed(seed, rng, violations) {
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

const SUITE_RUNNERS = {
  layout: runLayoutSeed,
  background: runBackgroundSeed,
  prompt: runPromptSeed,
  pool: runPoolSeed,
  export: runExportSeed,
  ocr: runOcrSeed,
  state: runStateSeed,
  cache: runCacheSeed,
};

function buildSeedPlan(suite, startSeed, count, includeRetained = true) {
  const out = [];
  const seen = new Set();
  if (includeRetained && startSeed <= 1 && Array.isArray(RETAINED_SEEDS[suite])) {
    for (const s of RETAINED_SEEDS[suite]) {
      if (out.length >= count) break;
      if (!seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  let cur = startSeed;
  while (out.length < count) {
    if (!seen.has(cur)) {
      seen.add(cur);
      out.push(cur);
    }
    cur++;
  }
  return out;
}

export async function runSeed(suite, seed) {
  const fn = SUITE_RUNNERS[suite];
  if (!fn) throw new Error(`Unknown DST suite "${suite}". Valid suites: ${SUITES.join(', ')}`);
  const rng = createRng(suite, seed);
  const violations = [];
  const prevCov = activeCoverage;
  const cov = {};
  activeCoverage = cov;
  try {
    recordCoverage(`suite.${suite}`);
    await runPart(violations, () => fn(seed, rng, violations));
  } finally {
    activeCoverage = prevCov;
  }
  if (violations.length === 0) {
    return { suite, seed, ok: true, violations: [], coverage: cov };
  }
  const primary = violations[0];
  return {
    suite,
    seed,
    ok: false,
    invariant: primary.invariant,
    message: primary.message,
    repro: `node eval/dst.mjs --seed ${seed} --only ${suite}`,
    payload: primary.payload,
    coverage: cov,
    violations: violations.map((v) => ({
      ...v,
      repro: `node eval/dst.mjs --seed ${seed} --only ${suite}`,
    })),
  };
}

export async function runSuite(suite, seedList, { failFast = false } = {}) {
  const t0 = performance.now();
  const failures = [];
  const coverage = {};
  let passed = 0;
  let ran = 0;
  for (const seed of seedList) {
    const res = await runSeed(suite, seed);
    ran++;
    mergeCoverage(coverage, res.coverage);
    if (res.ok) {
      passed++;
    } else {
      failures.push(res);
      if (failFast) break;
    }
  }
  return {
    suite,
    total: ran,
    passed,
    failed: failures.length,
    durationMs: +(performance.now() - t0).toFixed(1),
    coverage,
    failures,
  };
}

function makeSuiteAccumulator(suite) {
  return {
    suite,
    total: 0,
    passed: 0,
    failed: 0,
    durationMs: 0,
    coverage: {},
    failures: [],
  };
}

async function runWithWorkers({
  targetSuites,
  startSeed,
  maxSeedsPerSuite,
  durationMs,
  failFast,
  workerCount,
}) {
  const suitesAcc = Object.fromEntries(targetSuites.map((s) => [s, makeSuiteAccumulator(s)]));
  const deadline = durationMs !== null ? performance.now() + durationMs : null;
  const perSuitePlans = Number.isFinite(maxSeedsPerSuite)
    ? Object.fromEntries(targetSuites.map((s) => [s, buildSeedPlan(s, startSeed, maxSeedsPerSuite, startSeed <= 1)]))
    : null;
  const perSuiteIdx = Object.fromEntries(targetSuites.map((s) => [s, 0]));
  let curSeed = startSeed;
  let curSuiteIdx = 0;
  let halted = false;
  let workerErr = null;

  const nextTask = () => {
    if (halted) return null;
    if (deadline !== null && performance.now() >= deadline) return null;
    if (perSuitePlans) {
      for (let tries = 0; tries < targetSuites.length; tries++) {
        const s = targetSuites[curSuiteIdx];
        curSuiteIdx = (curSuiteIdx + 1) % targetSuites.length;
        const plan = perSuitePlans[s];
        if (perSuiteIdx[s] < plan.length) {
          return { suite: s, seed: plan[perSuiteIdx[s]++] };
        }
      }
      return null;
    }
    const task = { suite: targetSuites[curSuiteIdx], seed: curSeed };
    curSuiteIdx++;
    if (curSuiteIdx >= targetSuites.length) {
      curSuiteIdx = 0;
      curSeed++;
    }
    return task;
  };

  const scriptUrl = new URL(import.meta.url);
  const workers = [];
  let activeWorkers = workerCount;
  let resolved = false;

  await new Promise((resolve, reject) => {
    const finishOk = () => {
      if (resolved) return;
      resolved = true;
      resolve();
    };
    const finishErr = (err) => {
      if (resolved) return;
      resolved = true;
      reject(err);
    };

    const dispatch = (w) => {
      const task = nextTask();
      if (task) {
        w.postMessage({ type: 'run', suite: task.suite, seed: task.seed });
      } else {
        w.postMessage({ type: 'stop' });
      }
    };

    for (let i = 0; i < workerCount; i++) {
      const w = new Worker(scriptUrl, { workerData: { dstWorker: true } });
      workers.push(w);

      w.on('message', (msg) => {
        if (resolved || !msg || msg.type !== 'result') return;
        const { res, elapsedMs } = msg;
        const acc = suitesAcc[res.suite];
        if (acc) {
          acc.total++;
          acc.durationMs += elapsedMs || 0;
          mergeCoverage(acc.coverage, res.coverage);
          if (res.ok) {
            acc.passed++;
          } else {
            acc.failed++;
            acc.failures.push(res);
            if (failFast) {
              halted = true;
              finishOk();
              return;
            }
          }
        }
        dispatch(w);
      });

      w.on('error', (err) => {
        if (!halted && !workerErr) {
          workerErr = err;
          finishErr(err);
        }
      });

      w.on('exit', (code) => {
        activeWorkers--;
        if (!halted && !resolved && code !== 0) {
          finishErr(new Error(`DST worker exited unexpectedly with code ${code}`));
          return;
        }
        if (activeWorkers <= 0) {
          finishOk();
        }
      });

      dispatch(w);
    }
  }).finally(async () => {
    await Promise.allSettled(workers.map((w) => w.terminate()));
  });

  for (const s of targetSuites) {
    suitesAcc[s].durationMs = +suitesAcc[s].durationMs.toFixed(1);
    suitesAcc[s].failures.sort((a, b) => a.seed - b.seed);
  }
  return suitesAcc;
}

export async function runAll({
  seeds = 100,
  seedsSpecified = false,
  seed = null,
  only = null,
  startSeed = 1,
  duration = null,
  failFast = false,
  workers = 1,
} = {}) {
  const targetSuites = only ? [only] : SUITES;
  for (const s of targetSuites) {
    if (!SUITE_RUNNERS[s]) {
      throw new Error(`Unknown suite "${s}". Valid suites: ${SUITES.join(', ')}`);
    }
  }

  const isSingle = seed !== null && seed !== undefined;
  const isDuration = !isSingle && typeof duration === 'number' && Number.isFinite(duration) && duration > 0;
  const effStartSeed = isSingle ? seed : Math.max(0, Math.floor(Number(startSeed) || 0));
  const maxSeedsPerSuite = isSingle
    ? 1
    : (isDuration && !seedsSpecified ? Infinity : Math.max(1, Math.floor(Number(seeds) || 100)));
  const durationMs = isDuration ? duration * 1000 : null;
  const reqWorkers = Math.max(1, Math.floor(Number(workers) || 1));
  const maxTasks = Number.isFinite(maxSeedsPerSuite) ? targetSuites.length * maxSeedsPerSuite : Infinity;
  const effWorkers = isSingle ? 1 : Math.min(reqWorkers, maxTasks);

  const t0 = performance.now();
  let suitesOut;

  if (effWorkers > 1) {
    suitesOut = await runWithWorkers({
      targetSuites,
      startSeed: effStartSeed,
      maxSeedsPerSuite,
      durationMs,
      failFast,
      workerCount: effWorkers,
    });
  } else if (isDuration || failFast) {
    suitesOut = Object.fromEntries(targetSuites.map((s) => [s, makeSuiteAccumulator(s)]));
    const deadline = durationMs !== null ? t0 + durationMs : null;
    const plans = Number.isFinite(maxSeedsPerSuite)
      ? Object.fromEntries(targetSuites.map((s) => [s, buildSeedPlan(s, effStartSeed, maxSeedsPerSuite, effStartSeed <= 1)]))
      : null;
    let stepIdx = 0;
    let curSeed = effStartSeed;
    let stop = false;
    while (!stop) {
      if (plans && stepIdx >= maxSeedsPerSuite) break;
      for (const s of targetSuites) {
        if (deadline !== null && performance.now() >= deadline) { stop = true; break; }
        const seedToRun = plans ? plans[s][stepIdx] : curSeed;
        const st0 = performance.now();
        const res = await runSeed(s, seedToRun);
        const acc = suitesOut[s];
        acc.total++;
        acc.durationMs += performance.now() - st0;
        mergeCoverage(acc.coverage, res.coverage);
        if (res.ok) {
          acc.passed++;
        } else {
          acc.failed++;
          acc.failures.push(res);
          if (failFast) { stop = true; break; }
        }
      }
      stepIdx++;
      curSeed++;
    }
    for (const s of targetSuites) {
      suitesOut[s].durationMs = +suitesOut[s].durationMs.toFixed(1);
    }
  } else {
    suitesOut = {};
    for (const s of targetSuites) {
      const seedList = isSingle
        ? [seed]
        : buildSeedPlan(s, effStartSeed, maxSeedsPerSuite, effStartSeed <= 1);
      suitesOut[s] = await runSuite(s, seedList);
    }
  }

  const allFailures = [];
  const totalCoverage = {};
  let totalRuns = 0;
  let totalPassed = 0;
  for (const s of targetSuites) {
    const res = suitesOut[s];
    totalRuns += res.total;
    totalPassed += res.passed;
    mergeCoverage(totalCoverage, res.coverage);
    for (const f of res.failures) allFailures.push(f);
  }

  const invariantSummary = {};
  for (const f of allFailures) {
    for (const v of f.violations) {
      const key = `${f.suite}:${v.invariant}`;
      if (!invariantSummary[key]) {
        invariantSummary[key] = {
          suite: f.suite,
          invariant: v.invariant,
          count: 0,
          firstSeed: f.seed,
          repro: f.repro,
          sampleMessage: v.message,
        };
      }
      invariantSummary[key].count++;
    }
  }

  const totalDurationMs = +(performance.now() - t0).toFixed(1);
  const seedsPerSec = +(totalRuns / Math.max(0.001, totalDurationMs / 1000)).toFixed(1);
  const maxRanPerSuite = targetSuites.reduce((m, s) => Math.max(m, suitesOut[s]?.total || 0), 0);

  return {
    mode: isSingle ? 'single' : (isDuration ? 'duration' : 'multi'),
    seedsPerSuite: Number.isFinite(maxSeedsPerSuite) && !failFast ? maxSeedsPerSuite : maxRanPerSuite,
    startSeed: effStartSeed,
    workers: effWorkers,
    failFast: Boolean(failFast),
    durationLimitSec: isDuration ? duration : null,
    durationMs: totalDurationMs,
    seedsPerSec,
    coverage: totalCoverage,
    suites: suitesOut,
    summary: {
      totalRuns,
      passed: totalPassed,
      failed: allFailures.length,
      invariantsViolated: Object.values(invariantSummary),
      failingSeeds: allFailures.map((f) => ({
        suite: f.suite,
        seed: f.seed,
        invariants: f.violations.map((v) => v.invariant),
        repro: f.repro,
      })),
    },
  };
}

function parseArgs(argv) {
  const opts = {
    seeds: 100,
    seedsSpecified: false,
    seed: null,
    startSeed: 1,
    only: null,
    duration: null,
    failFast: false,
    workers: 1,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--seeds') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1) throw new Error('--seeds must be a positive integer');
      opts.seeds = val;
      opts.seedsSpecified = true;
    } else if (arg === '--seed') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0) throw new Error('--seed must be a non-negative integer');
      opts.seed = val;
    } else if (arg === '--start-seed') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0) throw new Error('--start-seed must be a non-negative integer');
      opts.startSeed = val;
    } else if (arg === '--duration') {
      const val = Number(argv[++i]);
      if (!Number.isFinite(val) || val <= 0) throw new Error('--duration must be a positive number of seconds');
      opts.duration = val;
    } else if (arg === '--until-fail' || arg === '--fail-fast') {
      opts.failFast = true;
    } else if (arg === '--workers') {
      const raw = argv[++i];
      if (raw === 'auto') {
        opts.workers = Math.max(1, availableParallelism());
      } else {
        const val = Number(raw);
        if (!Number.isInteger(val) || val < 1) throw new Error('--workers must be a positive integer or "auto"');
        opts.workers = val;
      }
    } else if (arg === '--only') {
      opts.only = argv[++i];
      if (!opts.only || !SUITE_RUNNERS[opts.only]) {
        throw new Error(`--only must be one of: ${SUITES.join(', ')}`);
      }
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node eval/dst.mjs [--seeds <N>] [--seed <S>] [--start-seed <S>] [--duration <sec>] [--until-fail|--fail-fast] [--workers <N|auto>] [--only <suite>] [--json]');
      console.log(`Suites: ${SUITES.join(', ')}`);
      process.exit(0);
    } else {
      throw new Error(`Unknown flag: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  const report = await runAll(opts);

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const modeDesc = report.mode === 'single'
      ? `seed ${opts.seed}`
      : report.mode === 'duration'
        ? `hunt ${report.durationLimitSec}s, start=${report.startSeed}`
        : `${report.seedsPerSuite} seeds/suite, start=${report.startSeed}`;
    const workerDesc = report.workers > 1 ? `, workers=${report.workers}` : '';
    const ffDesc = report.failFast ? ', fail-fast' : '';
    console.log(`DST Report (${modeDesc}${workerDesc}${ffDesc}, ${report.durationMs}ms, ${report.seedsPerSec} runs/s)`);
    console.log('─'.repeat(76));
    for (const [name, st] of Object.entries(report.suites)) {
      const badge = st.failed === 0 ? 'PASS' : 'FAIL';
      console.log(`  [${badge}] ${name.padEnd(11)} ${String(st.passed).padStart(4)}/${String(st.total).padEnd(4)} passed  (${st.durationMs}ms)`);
      if (st.failed > 0) {
        const byInv = new Map();
        for (const f of st.failures) {
          for (const v of f.violations) {
            if (!byInv.has(v.invariant)) byInv.set(v.invariant, []);
            byInv.get(v.invariant).push({ seed: f.seed, repro: f.repro, ...v });
          }
        }
        for (const [inv, list] of byInv) {
          const first = list[0];
          console.log(`         invariant : ${inv} (${list.length} seed${list.length === 1 ? '' : 's'})`);
          console.log(`         message   : ${first.message}`);
          console.log(`         repro     : ${first.repro}`);
          if (first.payload?.minimalTrace) {
            console.log(`         minimal   : ${JSON.stringify(first.payload.minimalTrace)}`);
          } else if (first.payload !== null && first.payload !== undefined) {
            console.log(`         payload   : ${compactPayload(first.payload)}`);
          }
          if (list.length > 1) {
            const sampleSeeds = list.slice(0, 8).map((x) => x.seed).join(', ');
            console.log(`         seeds     : ${sampleSeeds}${list.length > 8 ? `, ... (+${list.length - 8} more)` : ''}`);
          }
        }
      }
    }
    console.log('─'.repeat(76));
    const covCount = Object.keys(report.coverage || {}).length;
    console.log(`Total: ${report.summary.passed}/${report.summary.totalRuns} passed, ${report.summary.failed} failed (${report.seedsPerSec} runs/s, ${covCount} coverage tags)`);
  }

  process.exitCode = report.summary.failed === 0 ? 0 : 1;
}

function runWorkerLoop() {
  parentPort.on('message', async (msg) => {
    if (!msg || msg.type === 'stop') {
      parentPort.close();
      return;
    }
    if (msg.type === 'run') {
      const t0 = performance.now();
      const res = await runSeed(msg.suite, msg.seed);
      parentPort.postMessage({
        type: 'result',
        res,
        elapsedMs: +(performance.now() - t0).toFixed(2),
      });
    }
  });
}

if (!isMainThread && workerData?.dstWorker) {
  runWorkerLoop();
} else {
  const isEntrypoint = isMainThread && process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
  if (isEntrypoint) {
    main();
  }
}
