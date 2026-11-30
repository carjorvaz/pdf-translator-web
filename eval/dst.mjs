#!/usr/bin/env node
// Deterministic Simulation Testing (DST) harness for pdf-translator-web.
// Zero npm dependencies — pure Node.js ESM.
//
// Usage:
//   node eval/dst.mjs [--seeds 100] [--seed <S>] [--only <suite>] [--json]
//   Suites: layout, background, prompt, pool, export, ocr, state

import { pathToFileURL } from 'node:url';
import { deflateSync, inflateSync } from 'node:zlib';
import {
  PDFDocument, StandardFonts, rgb, degrees,
  PDFName, PDFArray, PDFDict, PDFRawStream,
} from '../vendor/pdf-lib.esm.min.js';
import * as layoutMod from '../layout.js';
import {
  extractDigitalBlocks, groupOcrItems, measureTypography, harmonizeTiers,
  harmonizeBlockWeights, computeSafeSlack, coordinateTierSizes, dehyphenate, isNoiseText,
} from '../layout.js';
import {
  relLuminance, contrastRatio, pickInk, sampleInkAndWeight, sampleBlockColors, rgbCss,
} from '../background.js';
import {
  LANGUAGES, normText, parseGlossary, lookupGlossaryExact, glossaryNoteFor,
  buildSystemPrompt, estimateMaxTokens, buildTranslateGemmaMessages,
  isRefusal, cleanOutput, aggregateShardProgress,
} from '../prompt.js';
import { runConcurrentPool, translateText } from '../translator.js';
import * as exportMod from '../export.js';
import { exportPdf, winAnsi } from '../export.js';

// Defensively load optional frontier modules so DST runs cleanly before implementation.
const ocrMod = await import('../ocr.js').catch(() => null);
const stateMod = await import('../state.js').catch(() => null);

export const SUITES = ['layout', 'background', 'prompt', 'pool', 'export', 'ocr', 'state'];

// ---------------------------------------------------------------------------
// Deterministic PRNG: FNV-1a suite hash + SplitMix32 seeding -> xoshiro128**
// Each (suite, seed) pair produces an independent, 100% reproducible stream.
// ---------------------------------------------------------------------------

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

  const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;

  function nextU32() {
    const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = (s1 << 9) >>> 0;
    s2 ^= s0;
    s3 ^= s1;
    s1 ^= s2;
    s0 ^= s3;
    s2 ^= t;
    s3 = rotl(s3, 11);
    return result;
  }

  const next = () => nextU32() / 4294967296;
  const int = (lo, hi) => lo + Math.floor(next() * (hi - lo + 1));
  const float = (lo, hi) => lo + next() * (hi - lo);
  const bool = (p = 0.5) => next() < p;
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

// ---------------------------------------------------------------------------
// Structured invariant checking (collects violations per independent sub-part
// so one known bug never shadows other invariants on the same seed)
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Shared text pools
// ---------------------------------------------------------------------------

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
  [612, 792], // US Letter
  [595, 842], // A4
  [792, 612], // Landscape Letter
  [842, 595], // Landscape A4
  [420, 620], // Trade paperback
  [792, 1224], // Tabloid
];

// ---------------------------------------------------------------------------
// Suite 1: layout
// ---------------------------------------------------------------------------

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
  paintImageXObject: 85,
  paintInlineImageXObject: 86,
  paintImageMaskXObject: 83,
  paintImageXObjectRepeat: 88,
};

const BENIGN_PDF_OPS = [1, 13, 14, 15, 21, 31, 44, 59, 91];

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

  // Optional translation (det = 1)
  if (rng.bool(0.75)) {
    mats.push([1, 0, 0, 1, +rng.float(-30, pageW * 0.4).toFixed(2), +rng.float(-30, pageH * 0.4).toFixed(2)]);
  }

  // Optional rotation (90 / 180 / 270 / arbitrary angle; det = 1)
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

  // Optional skew / shear (pure or 2-axis area-compensated)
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

  // Scale (single or split into 2 factors so chained CTMs are always exercised)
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

  // Extra unmatched restore ops at start (depth 0, CTM = identity)
  if (rng.bool(0.75)) {
    const extra = rng.int(1, 3);
    for (let i = 0; i < extra; i++) emit(ops.restore, []);
  }

  const numBlocks = rng.int(3, 7);
  const useRootFull = wantFullPage && rng.bool(0.2);
  const fullBlockIdx = wantFullPage && !useRootFull ? rng.int(0, numBlocks - 1) : -1;

  for (let bi = 0; bi < numBlocks; bi++) {
    if (rng.bool(0.45)) emitBenign();
    // Occasional unmatched restore between balanced top-level blocks (CTM is identity)
    if (rng.bool(0.35)) emit(ops.restore, []);

    if (bi === fullBlockIdx) {
      const mats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.70, 1.15), pageW, pageH);
      const depth = rng.int(1, 3);
      emitNestedTransformsAndPaint(mats, depth, true);
    } else {
      const pattern = rng.int(0, 2);
      if (pattern === 0) {
        // Small figure (well below 0.65 threshold)
        const mats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.01, 0.56), pageW, pageH);
        emitNestedTransformsAndPaint(mats, rng.int(1, 3), true);
      } else if (pattern === 1) {
        // Decoy: full-page CTM restored BEFORE any image is painted, followed by a small figure
        const decoyMats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.82, 1.28), pageW, pageH);
        emitNestedTransformsAndPaint(decoyMats, rng.int(1, 2), false);
        const smallMats = makeChainedTransformsForArea(rng, pageArea * rng.float(0.03, 0.38), pageW, pageH);
        emitNestedTransformsAndPaint(smallMats, 1, true);
      } else {
        // Nested shrink inside full-page CTM: outer >= 0.85, inner scales down so painted area <= 0.38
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

  // Extra unmatched restore ops at end of balanced section
  if (rng.bool(0.55)) {
    const extra = rng.int(1, 2);
    for (let i = 0; i < extra; i++) emit(ops.restore, []);
  }

  // Optional root-level (depth 0, unwrapped) transform block with no subsequent unmatched restore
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
  // --- Part A: Synthetic born-digital PDF page ---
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
  // Ensure realistic multi-column gutter strictly exceeds 2.6em so distinct columns are unambiguous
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
      // Keep multi-column sizes realistic for the gutter; single-column pages can use large headings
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

  // Realistic CropBox off-margin outlier span on 25% of seeds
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

  // --- Part B: URL-only + digits scan trigger check ---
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

  // --- Part C: Synthetic OCR item cloud ---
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

  // --- Part D: dehyphenate & measureTypography invariants ---
  await runPart(violations, () => {
    const [hPre, hSuf] = rng.pick(HYPHEN_PAIRS);
    const joined = dehyphenate([`prefix ${hPre}`, `${hSuf} suffix`]);
    const expectedJoin = `prefix ${hPre.slice(0, -1)}${hSuf} suffix`;
    check(joined === expectedJoin, 'layout.dehyphenate-join', `expected "${expectedJoin}", got "${joined}"`, { hPre, hSuf, joined });

    const [nPre, nSuf] = rng.pick(NON_JOIN_PAIRS);
    const kept = dehyphenate([nPre, nSuf]);
    check(kept === `${nPre} ${nSuf}`, 'layout.dehyphenate-preserve', `expected "${nPre} ${nSuf}", got "${kept}"`, { nPre, nSuf, kept });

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

    // Empty-input resilience across all layout exports
    const emptyDig = extractDigitalBlocks({ items: [] }, viewport);
    check(emptyDig.isDigital === false && emptyDig.blocks.length === 0, 'layout.empty-digital', 'empty digital input failed', { emptyDig });
    check(groupOcrItems([], 800, 1000, 595, 842).length === 0, 'layout.empty-ocr', 'empty OCR input failed');
    check(harmonizeTiers([]).length === 0, 'layout.empty-tiers', 'empty harmonizeTiers failed');
    check(computeSafeSlack([], 842).size === 0, 'layout.empty-slack', 'empty computeSafeSlack failed');
    check(coordinateTierSizes([], new Map()).size === 0, 'layout.empty-coord', 'empty coordinateTierSizes failed');
    check(harmonizeBlockWeights([]).length === 0, 'layout.empty-weights', 'empty harmonizeBlockWeights failed');
  });

  // --- Part E: Frontier sparse born-digital cover/chapter pages vs scan-only stamps ---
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
    // E2a: Scan-only page with tiny (<=10pt) top/bottom 8% edge margin stamp + URL + page num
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

    // E2b: Same sparse interior heading with hasFullPageImage: true (<40 alpha chars) must trigger OCR
    const fullImgSparse = extractDigitalBlocks(sparseTc, sVp, { hasFullPageImage: true });
    check(
      fullImgSparse.isDigital === false && fullImgSparse.blocks.length === 0,
      'layout.full-page-image-sparse-rejected',
      `sparse page with hasFullPageImage:true must return isDigital=false, blocks=[]`,
      { ...sparseCtx, fullImgSparse }
    );

    // E2c: Dense born-digital page (>=40 alpha chars) remains digital even with hasFullPageImage: true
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

  // --- Part F: Phase 4 detectFullPageImage CTM stack & operator-list invariants ---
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

    // Verify both full-page and small-figure opLists against independent ground-truth CTM evaluator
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

    // Custom OPS mapping (4th argument)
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

    // Exact integer threshold boundary (200x100 => 20000; 0.65 * 20000 === 13000 exact in IEEE-754)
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

    // Malformed, empty, unmatched-restore-only, and non-positive inputs must never throw and must return false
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

    // End-to-end integration with extractDigitalBlocks on sparse chapter page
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
}

// ---------------------------------------------------------------------------
// Suite 2: background
// ---------------------------------------------------------------------------

function makeSolidBuf(w, h, [r, g, b]) {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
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
  // --- Part A: Pure color math & pickInk WCAG AA contrast ---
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

  // --- Part B & C: Synthetic RGBA buffer + random block rect + sampleInkAndWeight ---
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
    for (let i = 0; i < imgW * imgH; i++) {
      rgba[i * 4] = rng.int(0, 255);
      rgba[i * 4 + 1] = rng.int(0, 255);
      rgba[i * 4 + 2] = rng.int(0, 255);
      rgba[i * 4 + 3] = 255;
    }
  } else if (archetype === 'dualtone') {
    const outer = randomColor(rng, 'light');
    const bar = randomColor(rng, rng.bool(0.5) ? 'dark' : 'midgray');
    rgba = makeSolidBuf(imgW, imgH, outer);
    const by0 = Math.floor(imgH * 0.3);
    const by1 = Math.floor(imgH * 0.65);
    for (let y = by0; y < by1; y++) {
      for (let x = 0; x < imgW; x++) {
        const i = (y * imgW + x) * 4;
        rgba[i] = bar[0]; rgba[i + 1] = bar[1]; rgba[i + 2] = bar[2];
      }
    }
  } else if (archetype === 'splitbanner') {
    const topCol = randomColor(rng, 'midgray');
    const botCol = randomColor(rng, 'light');
    rgba = makeSolidBuf(imgW, imgH, botCol);
    const seam = Math.floor(imgH * rng.float(0.3, 0.55));
    for (let y = 0; y < seam; y++) {
      for (let x = 0; x < imgW; x++) {
        const i = (y * imgW + x) * 4;
        rgba[i] = topCol[0]; rgba[i + 1] = topCol[1]; rgba[i + 2] = topCol[2];
      }
    }
  } else if (archetype === 'gradient') {
    const cA = randomColor(rng, 'any');
    const cB = randomColor(rng, 'any');
    const horizontal = rng.bool(0.5);
    rgba = new Uint8ClampedArray(imgW * imgH * 4);
    for (let y = 0; y < imgH; y++) {
      for (let x = 0; x < imgW; x++) {
        const t = horizontal ? x / Math.max(1, imgW - 1) : y / Math.max(1, imgH - 1);
        const i = (y * imgW + x) * 4;
        rgba[i] = Math.round(cA[0] + (cB[0] - cA[0]) * t);
        rgba[i + 1] = Math.round(cA[1] + (cB[1] - cA[1]) * t);
        rgba[i + 2] = Math.round(cA[2] + (cB[2] - cA[2]) * t);
        rgba[i + 3] = 255;
      }
    }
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
}

// ---------------------------------------------------------------------------
// Suite 3: prompt
// ---------------------------------------------------------------------------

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

  // --- Part A: Glossary parsing, exact lookup, and whole-word matching ---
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
      }
    }
  });

  // --- Part B1: Adversarial LLM outputs -> cleanOutput idempotency & refusal guards ---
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

    // Null/empty boundary resilience
    check(parseGlossary('').length === 0 && parseGlossary(null).length === 0, 'prompt.empty-glossary', 'empty glossary failed');
    check(lookupGlossaryExact('', []) === null && glossaryNoteFor('', []) === null, 'prompt.empty-lookup', 'empty lookup failed');
    check(cleanOutput(null) === '' && cleanOutput('') === '' && isRefusal(null) === true, 'prompt.empty-clean', 'empty cleanOutput/isRefusal failed');
  });

  // --- Part B2: Adversarial markdown code-fenced LLM output ---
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

  // --- Part C: Token budget & prompt builders ---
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

    const srcLang = rng.bool(0.2) ? 'auto' : rng.pick(LANGUAGES).code;
    const targetLang = rng.pick(LANGUAGES).code;
    const gNote = `${pickEntry[0]}=${pickEntry[1]}`;

    const sysWithNote = buildSystemPrompt({ sourceLang: srcLang, targetLang, glossaryNote: gNote });
    const sysNoNote = buildSystemPrompt({ sourceLang: srcLang, targetLang, glossaryNote: null });
    check(typeof sysWithNote === 'string' && sysWithNote.includes(gNote), 'prompt.system-includes-glossary', 'system prompt missing glossaryNote', { srcLang, targetLang });
    check(!sysNoNote.includes('Use this terminology:'), 'prompt.system-omits-null-glossary', 'system prompt included terminology without note', { srcLang, targetLang });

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

  // --- Part D: aggregateShardProgress ---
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
  });
}

// ---------------------------------------------------------------------------
// Suite 4: pool (Deterministic Virtual Clock + AbortSignal simulation)
// ---------------------------------------------------------------------------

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

  return {
    get now() { return now; },
    schedule,
    cancel,
    sleep,
    stepNext,
  };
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

  // --- Part B1: Frontier fail-fast sibling abort via per-run poolSignal ---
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

  // --- Part B2: Frontier external AbortSignal as 4th arg to runConcurrentPool ---
  await runPart(violations, async () => {
    const concurrency = rng.int(2, 6);
    const batchSize = rng.int(concurrency + 2, concurrency + 12);
    const items = Array.from({ length: batchSize }, (_, i) => i);
    const abortAt = rng.int(2, 18);
    const delays = Array.from({ length: batchSize }, () => rng.int(abortAt + 40, abortAt + 140));
    const sigCtx = { stage: 'ext-signal', batchSize, concurrency, abortAt };

    // Pre-aborted AbortSignal -> 0 dispatches
    const preAc = new AbortController();
    preAc.abort();
    let preRan = 0;
    try {
      await runConcurrentPool(items, concurrency, async () => { preRan++; }, preAc.signal);
    } catch (err) {
      check(false, 'pool.ext-signal-accepted', `runConcurrentPool rejected AbortSignal 4th arg: ${err.message}`, sigCtx);
    }
    check(preRan === 0, 'pool.ext-signal-pre-aborted', `pre-aborted AbortSignal dispatched ${preRan} items`, { ...sigCtx, preRan });

    // Mid-flight external AbortSignal abort propagates immediately to poolSignal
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

  // --- Part C: Frontier translateText (API) timeoutMs enforcement ---
  await runPart(violations, async () => {
    const origFetch = globalThis.fetch;
    const timeoutMs = rng.int(4, 10);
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
      // C1: Stalled fetch must time out within timeoutMs and reject with TimeoutError
      let observedSignal = null;
      let fetchSignalAborted = false;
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
      let hitWatchdog = false;
      const watchdog = setTimeout(() => {
        hitWatchdog = true;
        safetyAc.abort();
      }, 55);

      let caughtErr = null;
      try {
        await translateText(`Phrase bloquée ${seed}`, { ...baseCfg, timeoutMs }, [], {
          signal: safetyAc.signal,
          timeoutMs,
        });
      } catch (err) {
        caughtErr = err;
      } finally {
        clearTimeout(watchdog);
      }

      check(
        !hitWatchdog,
        'pool.api-timeout-triggered',
        `translateText API did not abort stalled fetch within timeoutMs=${timeoutMs}ms`,
        { seed, timeoutMs }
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

      // C2: Non-stalled / disabled timeout (0 or Infinity) / pre-aborted external signal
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
        const effTimeout = subMode === 'fast-ok' ? 120 : subMode === 'disabled-zero' ? 0 : Infinity;
        const expectedOut = `Translated output ${seed}`;
        globalThis.fetch = async () => {
          if (subMode !== 'fast-ok') await new Promise((r) => setTimeout(r, 2));
          return new Response(JSON.stringify({ choices: [{ message: { content: expectedOut } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        };
        const out = await translateText(`Texte valide ${seed}`, { ...baseCfg, timeoutMs: effTimeout }, [], {
          timeoutMs: effTimeout,
        });
        check(out === expectedOut, 'pool.api-timeout-nonstalled-ok', `expected "${expectedOut}" in ${subMode}, got "${out}"`, { seed, subMode, effTimeout });
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });
}

// ---------------------------------------------------------------------------
// Suite 5: export
// ---------------------------------------------------------------------------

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

  // --- Part A: Direct winAnsi StandardFonts safety & idempotency ---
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
  });

  // --- Build synthetic multi-page PDF once for Parts B & C ---
  const pageCount = rng.int(1, 5);
  const srcDoc = await PDFDocument.create();
  const baseFont = await srcDoc.embedFont(StandardFonts.Helvetica);
  const dims = [];

  for (let p = 0; p < pageCount; p++) {
    const [w, h] = rng.bool(0.75) ? rng.pick(PAGE_PRESETS) : [rng.int(380, 860), rng.int(480, 960)];
    dims.push([w, h]);
    const page = srcDoc.addPage([w, h]);
    page.drawText(`Synthetic page ${p + 1} seed ${seed}`, { x: 36, y: h - 48, size: 12, font: baseFont, color: rgb(0.1, 0.1, 0.1) });
  }
  const origBytes = await srcDoc.save();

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

      // Include occasional untranslated/whitespace blocks alongside translated ones (realistic partial page)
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

  // --- Part B: Full inplace (overlay) & spread multi-page PDF export + reload ---
  await runPart(violations, async () => {
    const inplaceBytes = await exportPdf(origBytes, pageMap, { mode: 'overlay', title, fontPref });
    check(inplaceBytes instanceof Uint8Array && inplaceBytes.byteLength > 100, 'export.inplace-bytes', 'invalid inplace output bytes', { seed });

    const reloadedInplace = await PDFDocument.load(inplaceBytes);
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

    const reloadedSpread = await PDFDocument.load(spreadBytes);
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
  });

  // --- Part C: Multiline / tabbed label block export safety ---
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
      const reloaded = await PDFDocument.load(bytes);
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

  // --- Part D: Frontier non-Latin Unicode plates (needsUnicodePlate + renderUnicodeBlock) ---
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

  // D1: needsUnicodePlate accuracy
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

  // Build 1-page PDF with randomized geometry & /Rotate for D2 & D3
  const [uW, uH] = rng.pick(PAGE_PRESETS);
  const rotAngle = rng.pick([0, 90, 180, 270]);
  const visW = (rotAngle === 90 || rotAngle === 270) ? uH : uW;
  const visH = (rotAngle === 90 || rotAngle === 270) ? uW : uH;
  const uniDoc = await PDFDocument.create();
  const uniFont = await uniDoc.embedFont(StandardFonts.Helvetica);
  const uniPage = uniDoc.addPage([uW, uH]);
  if (rotAngle !== 0) uniPage.setRotation(degrees(rotAngle));
  uniPage.drawText(`Unicode plate base seed ${seed}`, { x: 24, y: uH - 36, size: 11, font: uniFont, color: rgb(0.1, 0.1, 0.1) });
  const uniBytes = await uniDoc.save();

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

  // D2: renderUnicodeBlock embeds PNG image XObjects in overlay & spread (including /Rotate)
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
    const reloadedOv = await PDFDocument.load(overlayOut);
    check(reloadedOv.getPageCount() === 1, 'export.unicode-overlay-reload', 'overlay Unicode PDF reload page count mismatch', uniCtx);
    const ovOps = await inspectPdfPage(overlayOut, 0);
    check(
      ovOps.imageXObjectCount >= 2 && ovOps.imageDoOps >= 2,
      'export.unicode-overlay-image-embedded',
      `expected >=2 embedded Image XObjects & Do ops in overlay PDF, got images=${ovOps.imageXObjectCount}, imageDoOps=${ovOps.imageDoOps}`,
      { ...uniCtx, ovOps }
    );

    const spreadCalled = [];
    const spreadOut = await exportPdf(uniBytes, uniMap, {
      mode: 'spread',
      fontPref,
      renderUnicodeBlock: (block) => { spreadCalled.push(block?.id); return makeBlockPng(block); },
    });
    const reloadedSp = await PDFDocument.load(spreadOut);
    check(reloadedSp.getPageCount() === 1, 'export.unicode-spread-reload', 'spread Unicode PDF reload page count mismatch', uniCtx);
    const spSize = reloadedSp.getPage(0).getSize();
    check(
      Math.abs(spSize.width - visW * 2) < 0.5 && Math.abs(spSize.height - visH) < 0.5,
      'export.unicode-spread-dims',
      `spread dims mismatch: got ${spSize.width}x${spSize.height}, expected ${visW * 2}x${visH}`,
      { ...uniCtx, spSize, expected: [visW * 2, visH] }
    );
    const spOps = await inspectPdfPage(spreadOut, 0);
    check(
      spreadCalled.includes(0) && spreadCalled.includes(1) && spOps.imageXObjectCount >= 2 && spOps.imageDoOps >= 2,
      'export.unicode-spread-image-embedded',
      `expected >=2 embedded Image XObjects & Do ops in spread PDF, got called=${JSON.stringify(spreadCalled)} images=${spOps.imageXObjectCount} imageDoOps=${spOps.imageDoOps}`,
      { ...uniCtx, spreadCalled, spOps }
    );
  });

  // D3: Omitting renderUnicodeBlock (or returning null) never paints blank cover rect over originals
  await runPart(violations, async () => {
    const pureOnlyMap = new Map([[1, [pureBlock]]]);
    const baseOps = await inspectPdfPage(uniBytes, 0);

    for (const [label, opts] of [
      ['omitted', { mode: 'overlay', fontPref }],
      ['returns-null', { mode: 'overlay', fontPref, renderUnicodeBlock: () => null }],
    ]) {
      const out = await exportPdf(uniBytes, pureOnlyMap, opts);
      const reloaded = await PDFDocument.load(out);
      check(reloaded.getPageCount() === 1, 'export.unicode-fallback-reload', `fallback (${label}) reload failed`, { ...uniCtx, label });
      const ops = await inspectPdfPage(out, 0);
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
}

// ---------------------------------------------------------------------------
// Minimal PNG generator & PDF content/XObject inspector (for export Unicode plates)
// ---------------------------------------------------------------------------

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

function makeMinimalPng(w, h, [r, g, b]) {
  const sig = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const idv = new DataView(ihdr.buffer);
  idv.setUint32(0, w, false);
  idv.setUint32(4, h, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowBytes = 1 + w * 3;
  const raw = new Uint8Array(h * rowBytes);
  for (let y = 0; y < h; y++) {
    const off = y * rowBytes;
    raw[off] = 0; // filter None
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
  return out;
}

async function inspectPdfPage(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);

  // Collect page content stream text
  const contents = page.node.Contents();
  const chunks = [];
  if (contents) {
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
    for (const ref of refs) {
      const stream = doc.context.lookup(ref);
      if (stream instanceof PDFRawStream) {
        const hasFilter = !!stream.dict.lookup(PDFName.of('Filter'));
        const data = hasFilter ? inflateSync(stream.contents) : stream.contents;
        chunks.push(Buffer.from(data).toString('latin1'));
      }
    }
  }
  const raw = chunks.join('\n');
  const fillCount = (raw.match(/(?:^|\s)(?:h\s+f\*?|re\s+f\*?)(?=\s|$)/gm) || []).length;
  const doMatches = [...raw.matchAll(/\/([^\s/\[\]()<>]+)\s+Do\b/g)].map((m) => m[1]);

  // Inspect /Resources /XObject dictionary for /Subtype /Image entries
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
  const imageDoOps = doMatches.filter((name) => imageNames.has(name)).length;

  return {
    fillCount,
    doOps: doMatches.length,
    imageXObjectCount: imageNames.size,
    imageDoOps,
  };
}

// ---------------------------------------------------------------------------
// Suite 6: ocr (Prioritized & Cancellable Serial OCR Queue)
// ---------------------------------------------------------------------------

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

  const waitingHigh = new Map(); // id -> enqueueSeq
  const waitingLow = new Map();  // id -> enqueueSeq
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

    // Sentinel task after all errors & cancellations proves queue is never wedged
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

    // Construct deterministic schedule guaranteeing preemption, mid-queue abort, pre-abort,
    // async error, and sync throw alongside randomized background/foreground waves.
    const scheduleSpec = [
      // 0: Initial blocker running [0..22]
      { id: 0, enqueueAt: 0, priority: 'high', duration: 22, shouldFail: false, syncThrow: false, abortMode: 'none', abortAt: 0 },
      // 1: Low-priority task queued at t=1 (must be preempted by high task #3!)
      { id: 1, enqueueAt: 1, priority: 'low', duration: rng.int(4, 10), shouldFail: false, syncThrow: false, abortMode: 'none', abortAt: 0 },
      // 2: Low-priority task queued at t=2 and aborted mid-queue at t=6 (must never run, reject immediately)
      { id: 2, enqueueAt: 2, priority: 'low', duration: 8, shouldFail: false, syncThrow: false, abortMode: 'mid', abortAt: 6 },
      // 3: High-priority task queued at t=3 (must run before #1!)
      { id: 3, enqueueAt: 3, priority: 'high', duration: rng.int(3, 9), shouldFail: false, syncThrow: false, abortMode: 'none', abortAt: 0 },
      // 4: Pre-aborted task at t=4 (must reject immediately without running)
      { id: 4, enqueueAt: 4, priority: rng.pick(['high', 'low']), duration: 5, shouldFail: false, syncThrow: false, abortMode: 'pre', abortAt: 4 },
      // 5: Guaranteed async failure task (must not wedge subsequent tasks)
      { id: 5, enqueueAt: 5, priority: 'high', duration: rng.int(2, 6), shouldFail: true, syncThrow: false, abortMode: 'none', abortAt: 0 },
      // 6: Guaranteed sync throw task (must not wedge subsequent tasks)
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

    // Verify guaranteed preemption: task #3 (high) MUST start before task #1 (low)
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
        // Task already started before its signal aborted: may either complete cleanly or reject AbortError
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
}

// ---------------------------------------------------------------------------
// Suite 7: state (Content-Addressed computeDocId + UI State Machine + LRU Cache)
// ---------------------------------------------------------------------------

function createReferencePageCache(maxEntries = 24, { onEvict } = {}) {
  const num = Number(maxEntries);
  const cap = Math.max(1, Number.isFinite(num) ? Math.floor(num) : 24);
  const entries = []; // oldest (LRU) at index 0 -> newest (MRU) at end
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
  // --- Part A: Content-addressed computeDocId invariants ---
  await runPart(violations, () => {
    const computeDocId = stateMod?.computeDocId;
    check(
      typeof computeDocId === 'function',
      'state.computeDocId-exported',
      'state.js does not export computeDocId(bytes)',
      { seed }
    );

    const HEX64_RE = /^[0-9a-f]{64}$/;

    // Empty bytes & 1-byte buffer
    const emptyId1 = computeDocId(new Uint8Array(0));
    const emptyId2 = computeDocId(new ArrayBuffer(0));
    const oneByteId = computeDocId(new Uint8Array([0]));
    check(typeof emptyId1 === 'string' && HEX64_RE.test(emptyId1), 'state.docId-hex-sha256', `invalid empty docId format: ${JSON.stringify(emptyId1)}`, { seed });
    check(emptyId1 === emptyId2, 'state.docId-empty-arraybuffer', 'empty Uint8Array and ArrayBuffer produced different docIds', { seed });
    check(emptyId1 !== oneByteId, 'state.docId-empty-distinct', 'empty bytes collided with 1-byte buffer', { seed });

    // Small random buffer + ArrayBuffer + non-zero byteOffset subarray equivalence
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

    // Large (>64KB) buffer: sensitivity to single-byte edits in head, centered middle, tail, and length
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

    // Length sensitivity: appending 1 byte changes docId
    const longer = new Uint8Array(bigLen + 1);
    longer.set(big, 0);
    longer[bigLen] = rng.int(0, 255);
    check(computeDocId(longer) !== idOrig, 'state.docId-length-sensitive', 'appending 1 byte did not change docId', { seed, bigLen });
  });

  // --- Part B: 60-event randomized UI state machine interleavings ---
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

    // Scripted opening steps guarantee every seed exercises all critical race boundaries,
    // followed by fully randomized interleavings up to 60 total events.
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
        // Attempt batch/export before any doc is loaded
        ev = rng.bool(0.5) ? { type: 'START_BATCH' } : { type: 'START_EXPORT' };
      } else if (step === 1) {
        ev = nextDocEvent();
      } else if (step === 2) {
        ev = { type: 'START_TRANSLATE', navSeq: state.navSeq };
      } else if (step === 3) {
        ev = { type: 'CANCEL_ACTIVE' };
      } else if (step === 4) {
        // Stale START_TRANSLATE with previous navSeq must be ignored
        ev = { type: 'START_TRANSLATE', navSeq: Math.max(0, state.navSeq - 1) };
      } else if (step === 5) {
        ev = { type: 'START_PREFETCH', page: Math.min(state.totalPages || 1, state.currentPage + 1), navSeq: state.navSeq };
      } else if (step === 6) {
        ev = { type: 'INVALIDATE_TRANSLATIONS' };
      } else if (step === 7) {
        // Stale FINISH_PREFETCH / START_PREFETCH after invalidate
        ev = { type: 'START_PREFETCH', page: 1, navSeq: Math.max(0, state.navSeq - 1) };
      } else if (step === 8) {
        ev = { type: 'START_BATCH' };
      } else if (step === 9) {
        // Must be blocked while batchRunning
        ev = rng.bool(0.5) ? { type: 'START_EXPORT' } : nextDocEvent();
      } else if (step === 10) {
        ev = rng.bool(0.5) ? { type: 'CANCEL_BATCH' } : { type: 'FINISH_BATCH' };
      } else if (step === 11) {
        ev = { type: 'START_EXPORT' };
      } else if (step === 12) {
        // Must be blocked while exporting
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

      // Universal invariants at every step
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

      // Guard consistency invariants
      check(canLoadDoc(next) === (!next.batchRunning && !next.exporting), 'state.guard-canLoadDoc', `canLoadDoc disagree: got ${canLoadDoc(next)}`, stepCtx);
      check(canStartBatch(next) === (Boolean(next.docId) && !next.batchRunning && !next.exporting), 'state.guard-canStartBatch', `canStartBatch disagree: got ${canStartBatch(next)}`, stepCtx);
      check(canStartExport(next) === (Boolean(next.docId) && !next.batchRunning && !next.exporting), 'state.guard-canStartExport', `canStartExport disagree: got ${canStartExport(next)}`, stepCtx);
      check(isNavCurrent(next, next.navSeq) === true && isNavCurrent(next, next.navSeq - 1) === false, 'state.guard-isNavCurrent', 'isNavCurrent failed exact navSeq check', stepCtx);

      // Event-specific invariants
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

  // --- Part C: Phase 4 Bounded LRU Page Cache (createPageCache) invariants ---
  await runPart(violations, () => {
    const createPageCache = stateMod?.createPageCache;
    check(
      typeof createPageCache === 'function',
      'state.createPageCache-exported',
      'state.js does not export createPageCache(maxEntries = 24, { onEvict } = {})',
      { seed }
    );

    // C1: API surface, default maxEntries=24, clamping, and no-opts safety
    const defCache = createPageCache();
    const requiredMethods = ['get', 'set', 'has', 'delete', 'clear', 'pin', 'unpin', 'size', 'keys', 'stats'];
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
    // Empty/missing operations must never throw
    check(defCache.has(999) === false && defCache.get(999) === undefined, 'state.pageCache-empty-ops-safe', 'empty cache get/has failed', { seed });
    defCache.pin(999);
    defCache.unpin(999);
    defCache.delete(999);
    defCache.clear();
    check(defCache.size() === 0, 'state.pageCache-empty-ops-safe', 'empty cache ops left non-zero size', { seed });

    // Clamping maxEntries <= 0 to 1, fractional to integer, and optional-options safety
    for (const badMax of [0, -1, -25]) {
      const clamped = createPageCache(badMax);
      check(clamped.stats().maxEntries === 1, 'state.pageCache-clamp-min', `maxEntries=${badMax} should clamp to 1, got ${clamped.stats().maxEntries}`, { seed, badMax, got: clamped.stats().maxEntries });
      clamped.set(1, { p: 1 });
      clamped.set(2, { p: 2 });
      check(clamped.size() === 1 && clamped.has(2) && !clamped.has(1), 'state.pageCache-clamp-min', `clamped(1) cache failed cap enforcement`, { seed, badMax, size: clamped.size() });
    }
    const fracCache = createPageCache(3.8, {});
    check(fracCache.stats().maxEntries === 3, 'state.pageCache-clamp-int', `maxEntries=3.8 should clamp to 3, got ${fracCache.stats().maxEntries}`, { seed, got: fracCache.stats().maxEntries });

    // C2: Targeted property checks (get MRU promotion, set update MRU, pin protection, all-pinned fallback, non-capacity delete/clear)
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
      // Updating pinned key 1 must preserve its pin status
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

    // C3: 200-step 500-page randomized workload against independent reference LRU oracle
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
      } else if (roll < 0.83) {
        const key = unpinnedExisting.length > 0 && rng.bool(0.8)
          ? rng.pick(unpinnedExisting)
          : rng.pick(existing);
        op = { type: 'pin', key };
      } else if (roll < 0.90) {
        const key = pinnedList.length > 0 && rng.bool(0.75) ? rng.pick(pinnedList) : pickPage();
        op = { type: 'unpin', key };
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

    // Final contents verification for every surviving key
    for (const k of oracle.keys()) {
      check(
        deepEqual(cache.get(k), oracle.get(k)),
        'state.pageCache-final-values-exact',
        `final value mismatch for surviving key ${k}`,
        { seed, cap, k }
      );
    }
    check(deepEqual(cache.stats(), oracle.stats()), 'state.pageCache-final-stats-exact', 'final stats mismatch after full readout', { seed, cap });

    // C4: Deterministic replay check on fresh cache with identical 200-step trace
    const replayEvicts = [];
    const replayCache = createPageCache(cap, { onEvict: (k, v) => replayEvicts.push([k, v]) });
    for (const op of trace) {
      if (op.type === 'set') replayCache.set(op.key, op.value);
      else if (op.type === 'get') replayCache.get(op.key);
      else if (op.type === 'has') replayCache.has(op.key);
      else if (op.type === 'pin') replayCache.pin(op.key);
      else if (op.type === 'unpin') replayCache.unpin(op.key);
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
  });
}

// ---------------------------------------------------------------------------
// Runner API (exported for CLI and test/dst.test.mjs)
// ---------------------------------------------------------------------------

const SUITE_RUNNERS = {
  layout: runLayoutSeed,
  background: runBackgroundSeed,
  prompt: runPromptSeed,
  pool: runPoolSeed,
  export: runExportSeed,
  ocr: runOcrSeed,
  state: runStateSeed,
};

export async function runSeed(suite, seed) {
  const fn = SUITE_RUNNERS[suite];
  if (!fn) throw new Error(`Unknown DST suite "${suite}". Valid suites: ${SUITES.join(', ')}`);
  const rng = createRng(suite, seed);
  const violations = [];
  await runPart(violations, () => fn(seed, rng, violations));
  if (violations.length === 0) {
    return { suite, seed, ok: true, violations: [] };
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
    violations: violations.map((v) => ({
      ...v,
      repro: `node eval/dst.mjs --seed ${seed} --only ${suite}`,
    })),
  };
}

export async function runSuite(suite, seedList) {
  const t0 = performance.now();
  const failures = [];
  let passed = 0;
  for (const seed of seedList) {
    const res = await runSeed(suite, seed);
    if (res.ok) passed++;
    else failures.push(res);
  }
  return {
    suite,
    total: seedList.length,
    passed,
    failed: failures.length,
    durationMs: +(performance.now() - t0).toFixed(1),
    failures,
  };
}

export async function runAll({ seeds = 100, seed = null, only = null } = {}) {
  const targetSuites = only ? [only] : SUITES;
  for (const s of targetSuites) {
    if (!SUITE_RUNNERS[s]) {
      throw new Error(`Unknown suite "${s}". Valid suites: ${SUITES.join(', ')}`);
    }
  }
  const seedList = seed !== null
    ? [seed]
    : Array.from({ length: seeds }, (_, i) => i + 1);

  const t0 = performance.now();
  const suitesOut = {};
  const allFailures = [];
  let totalRuns = 0;
  let totalPassed = 0;

  for (const s of targetSuites) {
    const res = await runSuite(s, seedList);
    suitesOut[s] = res;
    totalRuns += res.total;
    totalPassed += res.passed;
    for (const f of res.failures) allFailures.push(f);
  }

  // Also summarize every distinct violated invariant across all sub-parts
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

  return {
    mode: seed !== null ? 'single' : 'multi',
    seedsPerSuite: seedList.length,
    durationMs: +(performance.now() - t0).toFixed(1),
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

// ---------------------------------------------------------------------------
// CLI entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { seeds: 100, seed: null, only: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--seeds') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1) throw new Error('--seeds must be a positive integer');
      opts.seeds = val;
    } else if (arg === '--seed') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 0) throw new Error('--seed must be a non-negative integer');
      opts.seed = val;
    } else if (arg === '--only') {
      opts.only = argv[++i];
      if (!opts.only || !SUITE_RUNNERS[opts.only]) {
        throw new Error(`--only must be one of: ${SUITES.join(', ')}`);
      }
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node eval/dst.mjs [--seeds <N>] [--seed <S>] [--only <suite>] [--json]');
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
    console.log(`DST Report (${report.mode === 'single' ? `seed ${opts.seed}` : `${report.seedsPerSuite} seeds/suite`}, ${report.durationMs}ms)`);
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
          if (first.payload !== null && first.payload !== undefined) {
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
    console.log(`Total: ${report.summary.passed}/${report.summary.totalRuns} passed, ${report.summary.failed} failed`);
  }

  process.exitCode = report.summary.failed === 0 ? 0 : 1;
}

const isEntrypoint = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntrypoint) {
  main();
}
