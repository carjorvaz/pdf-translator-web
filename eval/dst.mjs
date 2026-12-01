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
import * as backgroundMod from '../background.js';
import {
  relLuminance, contrastRatio, pickInk, sampleInkAndWeight, sampleBlockColors, rgbCss,
} from '../background.js';
import * as promptMod from '../prompt.js';
import {
  LANGUAGES, normText, parseGlossary, lookupGlossaryExact, glossaryNoteFor,
  buildSystemPrompt, estimateMaxTokens, buildTranslateGemmaMessages,
  isRefusal, cleanOutput, aggregateShardProgress,
} from '../prompt.js';
import * as translatorMod from '../translator.js';
import { runConcurrentPool, translateText } from '../translator.js';
import * as exportMod from '../export.js';
import { exportPdf, winAnsi } from '../export.js';

// Defensively load optional frontier modules so DST runs cleanly before implementation.
const ocrMod = await import('../ocr.js').catch(() => null);
const stateMod = await import('../state.js').catch(() => null);
const truetypeMod = await import('../truetype.js').catch(() => null);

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
  // mode === 'invisible' -> >= 90% invisible; mode === 'visible' -> <= 70% invisible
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
        // Nested visible override that restores back to 3 before text
        emit(ops.save, []);
        emit(ops.setTextRenderingMode, [rng.pick([0, 1, 2])]);
        emitBenign();
        emit(ops.restore, []);
      }
      emitText();
      for (let d = 0; d < depth; d++) emit(ops.restore, []);
    } else {
      // Visible text, sometimes preceded by a decoy save(3 Tr) -> restore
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

  // --- Part G1: Phase 5 Real-World R×C Digital Tables (narrow 14-28pt gaps, row-major order) ---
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

    // Every cell tag must be preserved in a block, and no block may merge across columns or rows.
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

    // Strict row-major reading order: (0,0), (0,1), ..., (0,C-1), (1,0), ..., (R-1,C-1)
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

  // --- Part G2: Phase 5 Dense Footnotes (7.5-8.5pt below 11-12pt body -> separate block) ---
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

  // --- Part G3: Phase 5 Drop-Caps (>= 2x body size beside top 2 lines -> merged into opening word) ---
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

  // --- Part G4: Phase 5 Skewed (2-5 deg) OCR Prose Clouds ---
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
    const paraTokens = []; // per paragraph: array of lines, each line is array of tokens left-to-right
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

      // Verify left-to-right chunk ordering within every line and top-to-bottom line order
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

  // --- Part H1: Phase 6 Invisible OCR Layer Detection (detectInvisibleOcrLayer) ---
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

    // Custom OPS mapping as 2nd argument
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

    // Exact 0.85 boundary: 17/20 === 0.85 -> true, 16/20 === 0.80 -> false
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

    // Malformed / empty safety
    for (const bad of [null, undefined, {}, { fnArray: [], argsArray: [] }, { fnArray: null, argsArray: null }, { fnArray: [38, 44], argsArray: [null, null] }, { fnArray: [11, 11, 44], argsArray: [[], [], [['x']]] }]) {
      check(detectInvisibleOcrLayer(bad) === false, 'layout.invis-ocr-malformed-safe', `malformed opList returned non-false`, { seed, bad });
    }

    // End-to-end routing with extractDigitalBlocks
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

  // --- Part H2a: Phase 6 Real-Book Narrow Justified Column (0 overlap, no word-salad shred) ---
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
      // Deliberately distribute justified inter-word gaps (0.90..1.25 * sz) across the narrow column,
      // aligning gap #1 on lines 1 and 2 to replicate the 1-neighbor false column-split defect.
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

  // --- Part H2b: Phase 6 Real-Book OCR Multi-Choice Row + Stacked Display Headlines (HN Stage 3) ---
  await runPart(violations, () => {
    const r = createRng('layout:p6-realbook-ocr', seed);
    const canvasW = 900, canvasH = 1274, pW = 595, pH = 842;
    const raw = [];

    // 1. Stacked overlapping display cover headlines (raw polygons overlap by > 8pt on both X and Y!)
    const h1Y0 = r.int(56, 84);
    const h1H = r.int(52, 66);
    const overlapY = r.int(18, 28); // ~11.9..18.5 pt (> 8pt!)
    const h2Y0 = h1Y0 + h1H - overlapY;
    const h2H = r.int(48, 62);
    const hl1 = `METHODE RAPIDE ${seed}`;
    const hl2 = `GUIDE COMPLET ${seed}`;
    raw.push({ text: hl1, score: 0.97, x0: 255, y0: h1Y0, x1: 635, y1: h1Y0 + h1H });
    raw.push({ text: hl2, score: 0.96, x0: 270, y0: h2Y0, x1: 620, y1: h2Y0 + h2H });

    // 2. Full-width question prompt directly above a 3-choice inline row a) / b) / c)
    const qY0 = r.int(340, 420);
    const lineH = r.int(22, 26);
    const rowGap = r.int(8, 12); // ~5.3..7.9 pt (< 0.50*h)
    const qText = `Quelle posture choisissez vous pour ce mouvement numero ${seed} ?`;
    const cA = `a) Dos bien droit`;
    const cB = `b) Genoux flechis`;
    const cC = `c) Bras tendus haut`;
    raw.push({ text: qText, score: 0.96, x0: 66, y0: qY0, x1: 834, y1: qY0 + lineH });
    const cY0 = qY0 + lineH + rowGap;
    raw.push({ text: cA, score: 0.95, x0: 66, y0: cY0, x1: 274, y1: cY0 + lineH });
    raw.push({ text: cB, score: 0.95, x0: 332, y0: cY0, x1: 540, y1: cY0 + lineH });
    raw.push({ text: cC, score: 0.95, x0: 598, y0: cY0, x1: 816, y1: cY0 + lineH });

    // 3. Single-punctuation gutter noise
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

  // --- Part H2c: Phase 6 Real-Book Generous Leading (No 1-Line Shatter) ---
  await runPart(violations, () => {
    const r = createRng('layout:p6-generous-leading', seed);
    const rawW = 595, rawH = 842;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const sz = r.float(8.2, 9.2);
    // Intra-paragraph visual gap = 0.76..0.92 * sz (above legacy 0.68 threshold!)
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

  // --- Part H2d: Phase 6 Real-Book Edge Scanner-URL Footer Stripped ---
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

    // 1. Body page with edge scanner-URL footer -> body preserved, footer stripped
    const bodyItems = [
      { str: `Corps principal page ${seed} avec texte authentique et complet.`, width: 390, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 65, rawH - 120] },
      { str: 'La respiration reste fluide pendant chaque mouvement naturel.', width: 375, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 65, rawH - 135] },
      footerItem,
    ];
    const bodyRes = extractDigitalBlocks({ items: r.shuffle(bodyItems), styles }, vp);
    check(bodyRes.isDigital === true && bodyRes.blocks.length >= 1, 'layout.scanner-url-body-kept', 'body text lost alongside scanner footer', { seed });
    const leaked = bodyRes.blocks.some((b) => /(?:scanpapyrus|scan-utility|pdfscanner)/i.test(b.text));
    check(!leaked, 'layout.scanner-url-footer-filtered', `edge scanner-URL footer leaked into blocks: "${footerText}"`, { seed, footerText, isBottom });

    // 2. Figure-only page whose ONLY text is edge scanner-URL footer + page number -> triggers OCR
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

  // --- Part H2e: Phase 6 Real-Book OCR 3-Column Table Kept Tabular ---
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
  });

  // --- Part H3: Phase 6 Frontier 1 — arXiv Technical Paper Mode (Math & Code Preservation) ---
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

    // 1. parseFontHints contract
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

    // 2. End-to-end arXiv technical page with math, code, inline math, Greek prose, and Courier prose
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

    // Prose with inline math (MUST remain translatable)
    pushLine(`IntroTag${seed} ${inlineMathProse}`, 'fSerif', 10.5, 56, 460);
    pushLine('The convergence remains smooth across diverse evaluation benchmarks.', 'fSerif', 10.5, 56, 440);
    y += 4; // Tight display skip — pre-clustering barrier must still isolate math!

    // Display math equation (MUST be preserved as 'math')
    pushLine(mathExpr, 'fMath', 11.0, 96, 360);
    y += 4;

    // Following prose (MUST stay separate & translatable)
    pushLine(`AfterMath${seed} Each layer applies residual normalization before projection.`, 'fSerif', 10.5, 56, 450);
    pushLine('This architecture scales efficiently to long multi-column manuscripts.', 'fSerif', 10.5, 56, 445);
    y += 14;

    // Code block (MUST be preserved as 'code', joined with '\n')
    for (const cl of codeLines) pushLine(cl, 'fMono', 9.5, 64, 380);
    y += 16;

    // Greek prose (anti-false-positive guard: NEVER math!)
    pushLine(greekProse, 'fSerif', 10.5, 56, 450);
    pushLine('Οι παράγραφοι διατηρούν τη φυσική ροή του κειμένου στη σελίδα.', 'fSerif', 10.5, 56, 445);
    y += 18;

    // Courier prose (anti-false-positive guard: NEVER code!)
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

    // Slack isolation: preserve blocks get slack=0 and block prose above from expanding onto them
    const withBg = res1.blocks.map((b) => ({ ...b, bg: { confident: true, inkRatio: 0.25 } }));
    const slack = computeSafeSlack(withBg, vp.height);
    check(slack.get(mathBlk.id) === 0 && slack.get(codeBlk.id) === 0, 'layout.tech-preserve-zero-slack', 'preserved technical block received non-zero slack', { ...ctx, mathSlack: slack.get(mathBlk.id), codeSlack: slack.get(codeBlk.id) });
    const aboveBottom = inlineBlk.box.y + inlineBlk.box.h + (slack.get(inlineBlk.id) || 0);
    check(aboveBottom <= mathBlk.box.y + 1e-6, 'layout.tech-slack-respects-preserve-obstacle', 'prose above display math expanded into preserved equation', { ...ctx, aboveBottom, mathTop: mathBlk.box.y });

    // preserveTechnical: false disables preservation
    const resOff = extractDigitalBlocks(techTc, vp, { preserveTechnical: false });
    check(resOff.blocks.every((b) => !b.preserve), 'layout.tech-toggle-off', 'preserveTechnical:false still marked blocks as preserve', { seed });
  });

  // --- Part H4: Phase 6 Frontier 2 — Vertical CJK (4 Encodings), Marginalia & Two-Up Spreads ---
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

    // H4a: Direct helper invariants
    check(isCjkVerticalText('吾輩は猫である。') === true && isCjkVerticalText('東京の春は美しい。') === true, 'layout.vcjk-helper-true', 'isCjkVerticalText missed CJK text', { seed });
    check(isCjkVerticalText('SIDEBAR') === false && isCjkVerticalText('12345') === false && isCjkVerticalText('مرحبا') === false, 'layout.vcjk-helper-false', 'isCjkVerticalText false positive on non-CJK', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 120, h: 200 }, size: 12 }, 'ja') === 'vertical-rl', 'layout.vcjk-resolve-ja', 'vertical-rl -> ja should stay vertical-rl', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 120, h: 200 }, size: 12 }, 'zh-CN') === 'vertical-rl', 'layout.vcjk-resolve-zh', 'vertical-rl -> zh-CN should stay vertical-rl', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 120, h: 200 }, size: 12 }, 'en') === 'horizontal-tb', 'layout.vcjk-resolve-en-wide', 'wide vertical-rl -> en should become horizontal-tb', { seed });
    check(resolveOverlayWritingMode({ writingMode: 'vertical-rl', box: { w: 22, h: 180 }, size: 12 }, 'en') === 'vertical-rl', 'layout.vcjk-resolve-en-strip', 'narrow vertical strip -> en should stay vertical-rl', { seed });
    check(resolveOverlayWritingMode({ box: { w: 22, h: 180 }, size: 12 }, 'ja') === 'horizontal-tb', 'layout.vcjk-resolve-horiz', 'horizontal block must stay horizontal-tb', { seed });

    // H4b: Rotate across all 4 vertical CJK encodings deterministically every seed
    const enc = (seed - 1) % 4;
    const rawW = 595, rawH = 842;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const colTexts = ['東風が静かに吹く朝。', '京の町に光が差す。', '春の花が穏やかに咲く。'];

    if (enc === 0) {
      // Encoding 1: Native PDF WMode = 1 (style.vertical = true, dir = 'ttb')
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
      // Encoding 2: ±90°-rotated CJK spans alongside rotated Latin watermark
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
      // Encoding 3: Upright single-glyph stacked CJK columns + horizontal CJK control block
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
      // Horizontal CJK control at bottom (adjacent chars with 0.5pt gap -> MUST stay horizontal-tb!)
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
      // Encoding 4: OCR vertical CJK boxes + vertical Latin noise stamp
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

    // H4c: Upright outer-left marginalia (incl. 1-line singleton) vs rotated/diagonal/180° Latin watermarks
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
    // Rotated 90° / 45° / 180° Latin watermarks (MUST all be dropped!)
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

    // H4d: Landscape two-up spread (LTR left->right vs RTL right->left)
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

  // --- Part H (Phase 8): Real-Document arXiv + Exported-Book DST Invariants (layout:p8-realdoc) ---

  // H-P8.1: LaTeX prose with -3.4..-4.2pt lifted 0.65-0.75x superscripts & +1.8..+2.5pt subscripts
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
    // Wide superscript (>= 27pt) whose detachment leaves a >= hardColGap (25pt) hole on host line
    const sup2W = +r.float(27.0, 32.0).toFixed(1);

    const p8Styles = {
      fRom: { fontFamily: 'serif', fontName: 'Times-Roman' },
    };

    const items = [];
    let yTop = r.float(84, 132);
    const addSpan = (str, x, w, sz, byTop) => {
      items.push({ str, width: w, fontName: 'fRom', transform: [sz, 0, 0, sz, x, rawH - byTop] });
    };

    // Line 0: host prose opening line
    const by0 = yTop + bodyH * 0.88;
    addSpan(`LtxL0${seed} Standard residual layers project contextual representations across each encoder stage`, colX, 438, bodyH, by0);
    yTop += pitch;

    // Line 1: host prose with lifted superscript (sup1) and lowered subscript (sub1)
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

    // Line 2: host prose with wide lifted superscript (sup2 >= 27pt) testing no fake column split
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

    // Line 3: closing line of the same paragraph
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
    check(t.includes(sup1) && t.includes(sup2), 'layout.p8-sup-tokens-preserved', `superscript token(s) dropped from host baseline (sup1=${sup1}, sup2=${sup2})`, { ...ctx, t });
    check(t.includes(sub1), 'layout.p8-sub-token-preserved', `subscript token "${sub1}" dropped from host baseline`, { ...ctx, t });
  });

  // H-P8.2: 3-4 col LaTeX booktabs tables at tight 1.10-1.25x row pitch (with superscript cells)
  await runPart(violations, () => {
    const r = createRng('layout:p8-realdoc:booktabs-table', seed);
    const rawW = 612, rawH = 792;
    const sc = r.pick([1, 1.5]);
    const vp = { width: rawW * sc, height: rawH * sc, scale: sc, transform: [sc, 0, 0, -sc, 0, rawH * sc] };
    const numCols = r.pick([3, 4]);
    const numRows = r.int(4, 5); // row 0 header + 3..4 data rows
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

    // Following section heading + prose below the booktabs table (must appear AFTER all table cells)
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

  // H-P8.3: Multi-function centered display equations (preserve:true) vs flush-left inline math tails (preserve:false)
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

    // Prose above centered display equation
    pushLine(`AboveEq${seed} Multi-head projections allow the model to attend jointly to information`, 'fRom', 72, 464, 78);
    pushLine('from different representation subspaces across positions in parallel layers:', 'fRom', 72, 442, 90.5);

    // Centered 2-line multi-function display equation (real arXiv p.5 geometry & mixed roman/math spans)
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

    // Prose paragraph below display equation ending in a flush-left inline math tail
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

  // H-P8.4: Dropped isNoiseText cells (O(1), numeric cells) respected as computeSafeSlack obstacles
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

    const topBlk = res.blocks.find((b) => b.text.includes(`SlackTopTag${seed}`));
    check(Boolean(topBlk), 'layout.p8-obs-prose-present', 'prose block above dropped cell missing', ctx);
    check(!res.blocks.some((b) => b.text.includes(dropText)), 'layout.p8-obs-noise-dropped', `noise cell "${dropText}" unexpectedly survived in blocks`, ctx);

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

  // H-P8.5: parseFontHints on LaTeX Type1 fonts with pdf.js fallback style.fontFamily === 'sans-serif'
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
      // Anti-regression: genuine sans-serif and monospace fonts retain sans/mono
      const sansGot = invoke(r.pick(['Helvetica', 'ArialMT', 'NimbusSanL-Regu']));
      check(sansGot.family === 'sans' && sansGot.isMathFont === false, 'layout.p8-font-sans-preserved', 'genuine sans-serif font misclassified', { seed, sansGot });
      const monoGot = parseFontHints(`${mkPrefix()}CMTT10`, { fontFamily: 'sans-serif' });
      check(monoGot.family === 'mono' && monoGot.isMathFont === false, 'layout.p8-font-mono-preserved', 'CMTT10 misclassified', { seed, monoGot });
    });
  });

  // H-P8.6: Born-digital harmonizeTiers (12pt heading / 10pt body / 9pt footnote) + inferAlign sub-point overhang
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

    // Centered 2-line title control (genuine center: lSpread/rSpread >= 50pt)
    push(`CenteredTitle${seed} Sequence Models`, 'fBold', 15, 176, 260, 56);
    push('Architecture Study', 'fBold', 15, 231, 150, 75);

    // 12pt section heading
    push(`1 Introduction Overview ${seed}`, 'fBold', headSz, 72, 185, 122);

    // 10pt body paragraph 1 (3 full-width lines with tiny symmetric sub-point overhang)
    const p1Y = 152;
    push(`BodyOne${seed} Recurrent neural networks have been firmly established as state of the art`, 'fReg', bodySz, 72, 468, p1Y);
    push('approaches in sequence modeling and transduction problems such as language modeling', 'fReg', bodySz, 72 + overhang, 468 - 2 * overhang, p1Y + 12.2);
    push('and machine translation across standard benchmarks and multilingual evaluation sets.', 'fReg', bodySz, 72 + overhang * 0.5, 468 - overhang, p1Y + 24.4);

    // 10pt body paragraph 2 (2 full-width reference lines with tiny symmetric sub-point overhang)
    const p2Y = 212;
    push(`BodyTwo${seed} Attention mechanisms allow modeling of dependencies without regard to`, 'fReg', bodySz, 72, 468, p2Y);
    push('their distance in the input or output sequences across every evaluation split today.', 'fReg', bodySz, 72 + overhang, 468 - 2 * overhang, p2Y + 12.2);

    // 9pt footnote at bottom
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
      // Anti-regression: OCR blocks with modest jitter (10.8pt vs 11.9pt) still harmonize to one tier
      const ocrHarm = harmonizeTiers([
        { id: 0, kind: 'prose', source: 'ocr', size: 10.8, lineHeight: 1.24, pitch: 13.39, hasPitch: true, lines: [{}, {}, {}] },
        { id: 1, kind: 'prose', source: 'ocr', size: 11.9, lineHeight: 1.24, pitch: 14.76, hasPitch: false, lines: [{}] },
      ]);
      check(ocrHarm[0].tier === ocrHarm[1].tier, 'layout.p8-ocr-tiers-still-harmonize', 'OCR tier harmonization regressed while tightening digital PDF tiers', { seed, ocrHarm });
    });
  });

  // H-P8.7: Tightly-leaded OCR prose (h=17..19pt, pitch=14.5..15.8pt, raw overlap 2.2..3.5pt) + a)/b)/c) guard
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

    // Anti-regression multi-choice row below (prompt must NOT swallow a)/b)/c))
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

  // H-P8.8: OCR extreme-edge (cy >= 0.965*H or <= 0.035*H, h=12..17pt) scanner-URL footers dropped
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

  // H-P8.9: Wide (w > 0.45*pageW) 3-4 line stacked dark OCR callouts -> 1 prose block (narrow badges stay label)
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
      // Narrow dark badge at top (must remain kind:'label')
      { text: badgeText, score: 0.97, x0: toCx(62), y0: toCy(badgeY), x1: toCx(62 + badgeW), y1: toCy(badgeY + badgeH) },
      // Light-paper body prose in middle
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

  // H-P8.10: Narrow-justified OCR with inline 1-letter words (1.15x–1.48x refH gaps) vs standalone ornaments & tables/choices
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
    const wOne = +(refH * r.float(0.85, 1.08)).toFixed(1); // realistic DBNet unclipped width so h/w <= 1.35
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
      // Low-confidence single-letter ghost at far right margin must still drop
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

    // Anti-regression guard: 3-column OCR table (aligned gutters in 1.55x–2.20x refH band) & a)/b)/c) row stay separated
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

  // H-P10: Narrow-column zero-gap OCR paragraphs + semicolon bullets + wrapped-line & abbreviation anti-split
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

    // 1. Narrow-column (w=164..182pt, refH=15.5..17.4pt) zero-gap OCR paragraphs split cleanly when next first word fits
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

    // 2. Semicolon-terminated OCR bullet items (omitted bullet glyph, lowercase starts, zero gap) split cleanly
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

    // 3. Anti-false-split guard 1: wrapped mid-paragraph line whose first word does NOT fit in rightGap stays unified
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

    // 4. Anti-false-split guard 2: common abbreviations (p., cf., Dr., M., pp., Fig.) + lowercase/digit continuation stay unified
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

  // --- Part D: Phase 5 Directional Book-Gutter Shadows (deltaL 50..110) + Bleed-Through Speckles ---
  await runPart(violations, () => {
    const r = createRng('background:p5-shadow', seed);
    const sImgW = r.int(160, 240);
    const sImgH = r.int(130, 200);
    const deltaL = r.int(50, 110);
    const brightL = r.int(228, 248);
    const darkL = brightL - deltaL; // guaranteed >= 118
    const tint = [r.int(-3, 3), r.int(-3, 2), r.int(-9, 0)];
    const dir = r.pick(['left-gutter', 'right-gutter', 'top-gutter', 'bottom-gutter', 'diag-tl', 'diag-br']);
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));

    const gradT = (x, y) => {
      const nx = x / Math.max(1, sImgW - 1);
      const ny = y / Math.max(1, sImgH - 1);
      if (dir === 'left-gutter') return nx;
      if (dir === 'right-gutter') return 1 - nx;
      if (dir === 'top-gutter') return ny;
      if (dir === 'bottom-gutter') return 1 - ny;
      if (dir === 'diag-tl') return (nx + ny) * 0.5;
      return ((1 - nx) + (1 - ny)) * 0.5;
    };

    const basePaperAt = (x, y) => {
      const l = darkL + deltaL * gradT(x, y);
      return [clampByte(l + tint[0]), clampByte(l + tint[1]), clampByte(l + tint[2])];
    };

    const sRgba = new Uint8ClampedArray(sImgW * sImgH * 4);
    for (let y = 0; y < sImgH; y++) {
      for (let x = 0; x < sImgW; x++) {
        const [pr, pg, pb] = basePaperAt(x, y);
        const grain = r.int(-3, 3);
        const idx = (y * sImgW + x) * 4;
        sRgba[idx] = clampByte(pr + grain);
        sRgba[idx + 1] = clampByte(pg + grain);
        sRgba[idx + 2] = clampByte(pb + grain);
        sRgba[idx + 3] = 255;
      }
    }

    // Bleed-through reverse-side ghost-ink speckle blobs across the scanned page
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

    // Place interior block spanning 64..78% along gradient axis, biased toward the shadowed gutter side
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

    // Ground-truth local patch background (exact noiseless underlying paper mean over the block)
    let sumR = 0, sumG = 0, sumB = 0, nPx = 0;
    for (let y = sby; y < sby + sbh; y++) {
      for (let x = sbx; x < sbx + sbw; x++) {
        const [pr, pg, pb] = basePaperAt(x, y);
        sumR += pr; sumG += pg; sumB += pb; nPx++;
      }
    }
    const trueBg = [Math.round(sumR / nPx), Math.round(sumG / nPx), Math.round(sumB / nPx)];

    // Paint realistic dark text strokes inside tight lineBoxesPx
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

  // --- Part E1: Phase 6 HN Stage 0 Adaptive OCR Scan Preprocessing (preprocessForOcr) ---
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
      const lums = [];
      for (let i = 0; i < w * h; i++) {
        const o = i * 4;
        lums.push(0.299 * buf[o] + 0.587 * buf[o + 1] + 0.114 * buf[o + 2]);
      }
      lums.sort((a, b) => a - b);
      const p5 = lums[Math.floor(lums.length * 0.05)] ?? 0;
      const p95 = lums[Math.min(lums.length - 1, Math.floor(lums.length * 0.95))] ?? 0;
      return { p5, p95, range: p95 - p5 };
    };
    const tileBgSpread = (buf, w, h) => {
      const cols = 4, rows = 4;
      const tileP80 = [];
      for (let ty = 0; ty < rows; ty++) {
        for (let tx = 0; tx < cols; tx++) {
          const x0 = Math.floor((tx * w) / cols), x1 = Math.floor(((tx + 1) * w) / cols);
          const y0 = Math.floor((ty * h) / rows), y1 = Math.floor(((ty + 1) * h) / rows);
          const vals = [];
          for (let y = y0; y < y1; y++) {
            for (let x = x0; x < x1; x++) {
              const o = (y * w + x) * 4;
              vals.push(0.299 * buf[o] + 0.587 * buf[o + 1] + 0.114 * buf[o + 2]);
            }
          }
          if (vals.length) {
            vals.sort((a, b) => a - b);
            tileP80.push(vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.80))]);
          }
        }
      }
      return tileP80.length ? (Math.max(...tileP80) - Math.min(...tileP80)) : 0;
    };

    const pw = r.int(80, 120);
    const ph = r.int(64, 96);

    // 1. Faded low-contrast scan
    const paperL = r.int(168, 194);
    const fadedInkL = paperL - r.int(42, 66);
    const faded = new Uint8ClampedArray(pw * ph * 4);
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const isStroke = (y % 9 >= 2 && y % 9 <= 6) && (x % 5 === 0 || (y % 9 === 4 && x % 3 === 0));
        const base = isStroke ? fadedInkL : paperL;
        const j = r.int(-3, 3);
        const o = (y * pw + x) * 4;
        faded[o] = clampByte(base + j);
        faded[o + 1] = clampByte(base + j - 2);
        faded[o + 2] = clampByte(base + j - 6);
        faded[o + 3] = 255;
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

    // 2. Uneven directional gutter-shadowed scan
    const sDelta = r.int(72, 112);
    const sBright = r.int(232, 248);
    const horiz = r.bool(0.5);
    const shadowed = new Uint8ClampedArray(pw * ph * 4);
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const t = horiz ? x / Math.max(1, pw - 1) : y / Math.max(1, ph - 1);
        const bgL = (sBright - sDelta) + sDelta * t;
        const isStroke = (y % 10 >= 2 && y % 10 <= 6) && (x % 6 === 0);
        const l = isStroke ? Math.max(12, bgL - 95) : bgL;
        const o = (y * pw + x) * 4;
        shadowed[o] = clampByte(l);
        shadowed[o + 1] = clampByte(l);
        shadowed[o + 2] = clampByte(l - 4);
        shadowed[o + 3] = 255;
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

    // 3. Crisp high-contrast clean page -> pass-through (applied: false)
    const crisp = new Uint8ClampedArray(pw * ph * 4);
    for (let y = 0; y < ph; y++) {
      for (let x = 0; x < pw; x++) {
        const isStroke = (y % 9 >= 2 && y % 9 <= 6) && (x % 5 === 0);
        const v = isStroke ? r.int(12, 24) : r.int(248, 255);
        const o = (y * pw + x) * 4;
        crisp[o] = v; crisp[o + 1] = v; crisp[o + 2] = v; crisp[o + 3] = 255;
      }
    }
    const cRes = preprocessForOcr(crisp, pw, ph);
    check(cRes.applied === false, 'bg.preprocess-skips-crisp', `preprocessForOcr needlessly mutated crisp page`, { seed, metrics: cRes.metrics });
    check(deepEqual(cRes.data, crisp), 'bg.preprocess-crisp-passthrough', 'crisp page bytes altered when applied=false', { seed });

    // 4. Empty / zero-dim resilience
    const emptyRes = preprocessForOcr(new Uint8ClampedArray(0), 0, 0);
    check(emptyRes && emptyRes.applied === false, 'bg.preprocess-empty-safe', 'empty buffer preprocessForOcr failed', { seed });
  });

  // --- Part E2: Phase 6 Real-Book Textured Dark Brushstroke Recovery + Checkerboard/Photo-Gradient Guards ---
  await runPart(violations, () => {
    const r = createRng('background:p6-brushstroke', seed);
    const clampByte = (v) => Math.max(0, Math.min(255, Math.round(v)));
    const w = 148, h = 112;
    const outerPaper = [r.int(240, 252), r.int(238, 250), r.int(234, 248)];
    const darkPalette = r.pick([
      [r.int(16, 38), r.int(66, 94), r.int(80, 108)],  // dark teal cover
      [r.int(74, 102), r.int(18, 38), r.int(68, 98)],  // dark purple/magenta brushstroke
      [r.int(24, 46), r.int(34, 58), r.int(72, 102)],  // deep navy cover
    ]);
    const buf = makeSolidBuf(w, h, outerPaper);

    // Paint textured dark brushstroke with ragged edges straddling ALL 4 perimeter sides (h=60 > 46px)
    // so both outer ring and side strips mix white paper & textured dark brush (reproducing fem-clean p.1/p.21).
    const box = { x: 20, y: 26, w: 108, h: 60 };
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const topWave = box.y - 2 + Math.round(6 * Math.sin(x * 0.21 + seed));
        const botWave = box.y + box.h + 2 + Math.round(6 * Math.cos(x * 0.17 + seed));
        const leftWave = box.x - 2 + Math.round(6 * Math.sin(y * 0.28 + seed));
        const rightWave = box.x + box.w + 2 + Math.round(6 * Math.cos(y * 0.24 + seed));
        if (y >= topWave && y <= botWave && x >= leftWave && x <= rightWave) {
          const tex = r.int(-14, 14);
          const o = (y * w + x) * 4;
          buf[o] = clampByte(darkPalette[0] + tex);
          buf[o + 1] = clampByte(darkPalette[1] + tex);
          buf[o + 2] = clampByte(darkPalette[2] + tex);
        }
      }
    }

    // Paint white text strokes (~18% density) inside lineBoxesPx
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

    // Anti-regression guard 1: Chaotic checkerboard MUST stay confident: false
    const cb = new Uint8ClampedArray(w * h * 4);
    const tile = r.pick([2, 3, 4]);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const darkCell = ((Math.floor(x / tile) + Math.floor(y / tile)) & 1) === 0;
        const v = darkCell ? 16 : 240;
        const o = (y * w + x) * 4;
        cb[o] = v; cb[o + 1] = v; cb[o + 2] = v; cb[o + 3] = 255;
      }
    }
    const cbRes = sampleBlockColors(cb, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
    check(cbRes.confident === false, 'bg.checkerboard-still-unconfident', `chaotic checkerboard falsely marked confident=true (bg=${JSON.stringify(cbRes.bg)})`, { seed, tile, cbRes });

    // Anti-regression guard 2: High-chroma bright photo-gradient [25,55,175]->[240,195,45] MUST stay confident: false
    const pg = new Uint8ClampedArray(w * h * 4);
    const cA = [25 + r.int(-5, 5), 55 + r.int(-5, 5), 175 + r.int(-5, 5)];
    const cB = [240 + r.int(-5, 5), 195 + r.int(-5, 5), 45 + r.int(-5, 5)];
    const horizGrad = r.bool(0.5);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = horizGrad ? x / (w - 1) : y / (h - 1);
        const o = (y * w + x) * 4;
        pg[o] = clampByte(cA[0] + (cB[0] - cA[0]) * t);
        pg[o + 1] = clampByte(cA[1] + (cB[1] - cA[1]) * t);
        pg[o + 2] = clampByte(cA[2] + (cB[2] - cA[2]) * t);
        pg[o + 3] = 255;
      }
    }
    const pgRes = sampleBlockColors(pg, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
    check(pgRes.confident === false, 'bg.photogradient-still-unconfident', `high-chroma photo-gradient falsely marked confident=true (bg=${JSON.stringify(pgRes.bg)})`, { seed, horizGrad, pgRes });
  });

  // --- Part E3: Phase 6 Real-Book Thin-Stroke Dark-Ink Saturation on Neutral Light Scans ---
  await runPart(violations, () => {
    const r = createRng('background:p6-thin-ink', seed);
    const w = 130, h = 76;
    const paper = [r.int(242, 254), r.int(240, 252), r.int(236, 250)];
    const buf = makeSolidBuf(w, h, paper);
    const box = { x: 14, y: 14, w: 102, h: 48 };
    const lb = { x: 18, y: 20, w: 94, h: 36 };

    // Paint anti-aliased thin neutral strokes: ~80% washed gray [102..118] + ~20% slightly darker core [92..108]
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

    // Chromatic colored ink (e.g. blue/crimson heading) must preserve its hue (not snap to black!)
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

  // --- Part G: Phase 8 Tall White-Ink Display Headlines on Mid-Tone Non-White Colored Covers (bg:p8-tall-cover) ---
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

    // Mid-tone colored cover palette strictly in lum 97..134 (teal, slate, burgundy, emerald)
    const midToneCover = r.pick([
      [r.int(34, 58), r.int(126, 152), r.int(134, 160)], // mid-teal (lum ~100..125)
      [r.int(84, 112), r.int(102, 128), r.int(122, 148)], // mid-slate (lum ~99..126)
      [r.int(162, 190), r.int(68, 94), r.int(96, 122)],   // mid-burgundy (lum ~99..126)
      [r.int(44, 68), r.int(126, 152), r.int(86, 112)],   // mid-emerald (lum ~97..122)
    ]);
    // Deep-tone colored cover palette in lum 58..90 so full lum 55..135 band is covered
    const deepToneCover = r.pick([
      [r.int(18, 36), r.int(76, 102), r.int(88, 114)],    // deep-teal (lum ~60..84)
      [r.int(114, 142), r.int(32, 52), r.int(58, 80)],    // deep-burgundy (lum ~60..82)
      [r.int(48, 70), r.int(58, 82), r.int(78, 104)],     // deep-slate (lum ~58..81)
    ]);

    const paintWhiteDisplayStrokes = (buf) => {
      for (let y = lb.y + 4; y < lb.y + lb.h - 4; y++) {
        for (let x = lb.x + 4; x < lb.x + lb.w - 4; x++) {
          if (x % 5 === 0 || (Math.abs(y - (lb.y + Math.floor(lb.h / 2))) <= 2 && x % 3 === 0)) {
            const o = (y * w + x) * 4;
            buf[o] = 250; buf[o + 1] = 250; buf[o + 2] = 248;
          }
        }
      }
    };

    // Case 1: Tall mid-tone cover band whose top/bottom perimeter borders contrasting cover art/paper,
    // while left/right sides & interior are mid-tone colored cover (lum 97..134) + white headline ink.
    const bandBuf = new Uint8ClampedArray(w * h * 4);
    const topStrip = [r.int(232, 246), r.int(226, 240), r.int(214, 230)];
    const botStrip = [r.int(196, 218), r.int(142, 168), r.int(92, 118)];
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const tex = r.int(-8, 8);
        let c;
        if (y < box.y + 1) c = topStrip;
        else if (y >= box.y + box.h - 1) c = botStrip;
        else c = midToneCover;
        bandBuf[o] = clampByte(c[0] + tex);
        bandBuf[o + 1] = clampByte(c[1] + tex);
        bandBuf[o + 2] = clampByte(c[2] + tex);
        bandBuf[o + 3] = 255;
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

    // Case 2: Tall mid-tone & deep-tone textured ragged cover straddling all 4 perimeter sides (no clean sides)
    const raggedCover = r.bool(0.7) ? midToneCover : deepToneCover;
    const ragBuf = makeSolidBuf(w, h, [r.int(240, 252), r.int(238, 250), r.int(234, 246)]);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const topWave = box.y - 2 + Math.round(6 * Math.sin(x * 0.19 + seed));
        const botWave = box.y + box.h + 2 + Math.round(6 * Math.cos(x * 0.15 + seed));
        const leftWave = box.x - 2 + Math.round(6 * Math.sin(y * 0.23 + seed));
        const rightWave = box.x + box.w + 2 + Math.round(6 * Math.cos(y * 0.21 + seed));
        if (y >= topWave && y <= botWave && x >= leftWave && x <= rightWave) {
          const tex = r.int(-12, 12);
          const o = (y * w + x) * 4;
          ragBuf[o] = clampByte(raggedCover[0] + tex);
          ragBuf[o + 1] = clampByte(raggedCover[1] + tex);
          ragBuf[o + 2] = clampByte(raggedCover[2] + tex);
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

    // Anti-regression guards at tall height (65..100px): checkerboard & bright photo-gradient stay confident: false
    await runPart(violations, () => {
      const cb = new Uint8ClampedArray(w * h * 4);
      const tile = r.pick([2, 3, 4]);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const darkCell = ((Math.floor(x / tile) + Math.floor(y / tile)) & 1) === 0;
          const v = darkCell ? 16 : 240;
          const o = (y * w + x) * 4;
          cb[o] = v; cb[o + 1] = v; cb[o + 2] = v; cb[o + 3] = 255;
        }
      }
      const cbRes = sampleBlockColors(cb, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
      check(cbRes.confident === false, 'bg.p8-tall-checkerboard-unconfident', `tall (${boxH}px) chaotic checkerboard falsely marked confident=true (bg=${JSON.stringify(cbRes.bg)})`, { seed, boxH, tile, cbRes });

      const pg = new Uint8ClampedArray(w * h * 4);
      const cA = [25 + r.int(-5, 5), 55 + r.int(-5, 5), 175 + r.int(-5, 5)];
      const cB = [240 + r.int(-5, 5), 195 + r.int(-5, 5), 45 + r.int(-5, 5)];
      const horizGrad = r.bool(0.5);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const t = horizGrad ? x / (w - 1) : y / (h - 1);
          const o = (y * w + x) * 4;
          pg[o] = clampByte(cA[0] + (cB[0] - cA[0]) * t);
          pg[o + 1] = clampByte(cA[1] + (cB[1] - cA[1]) * t);
          pg[o + 2] = clampByte(cA[2] + (cB[2] - cA[2]) * t);
          pg[o + 3] = 255;
        }
      }
      const pgRes = sampleBlockColors(pg, w, h, box, { preferSides: false, lineBoxesPx: [lb] });
      check(pgRes.confident === false, 'bg.p8-tall-photogradient-unconfident', `tall (${boxH}px) bright photo-gradient falsely marked confident=true (bg=${JSON.stringify(pgRes.bg)})`, { seed, boxH, horizGrad, pgRes });
    });
  });

  // --- Part H: Bidirectional splitBg top-text overhang banners (ratio ~0.72–0.88, 1-px AA seam) ---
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
    for (let y = 0; y < topRows; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        buf[o] = topCol[0]; buf[o + 1] = topCol[1]; buf[o + 2] = topCol[2];
      }
    }
    for (let x = 0; x < w; x++) {
      const o = (topRows * w + x) * 4;
      buf[o] = aaCol[0]; buf[o + 1] = aaCol[1]; buf[o + 2] = aaCol[2];
    }
    // Paint white uppercase label ink strokes inside top banner band only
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

    // Bottom-text split banner regression check (ratio ~0.22–0.44 -> textRegion === 'bottom')
    await runPart(violations, () => {
      const bh = r.int(30, 44);
      const bTopRows = Math.max(5, Math.round(bh * r.float(0.24, 0.42)));
      const bBuf = makeSolidBuf(w, bh, paperCol);
      for (let y = 0; y < bTopRows; y++) {
        for (let x = 0; x < w; x++) {
          const o = (y * w + x) * 4;
          bBuf[o] = topCol[0]; bBuf[o + 1] = topCol[1]; bBuf[o + 2] = topCol[2];
        }
      }
      // Dark ink in bottom paper region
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

    // Smooth vertical gradient guardrail: must NOT falsely trigger splitBg
    await runPart(violations, () => {
      const gBuf = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y++) {
        const t = y / Math.max(1, h - 1);
        const rv = clampByte(topCol[0] + (paperCol[0] - topCol[0]) * t);
        const gv = clampByte(topCol[1] + (paperCol[1] - topCol[1]) * t);
        const bv = clampByte(topCol[2] + (paperCol[2] - topCol[2]) * t);
        for (let x = 0; x < w; x++) {
          const o = (y * w + x) * 4;
          gBuf[o] = rv; gBuf[o + 1] = gv; gBuf[o + 2] = bv; gBuf[o + 3] = 255;
        }
      }
      const gRes = sampleBlockColors(gBuf, w, h, box, { preferSides: true, lineBoxesPx: [lb] });
      check(!gRes.splitBg, 'bg.p8-split-gradient-rejected', `smooth vertical gradient falsely triggered splitBg=${JSON.stringify(gRes.splitBg)}`, { seed, topCol, paperCol, splitBg: gRes.splitBg });
    });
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

  // --- Part E1: Phase 5 RTL Language & Text Detection (isRtlLang / isRtlText) ---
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

  // --- Part E2: Phase 5 Batch Packing (packTranslationBatches) ---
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

    // Packing efficiency: short blocks must actually pack together (not degenerate 1-per-batch)
    const shortBlocks = Array.from({ length: 6 }, (_, i) => ({ id: i, text: `Short sentence ${i} ok.` }));
    const packedShort = packTranslationBatches(shortBlocks, { maxBlocks: 3, maxChars: 500 });
    check(packedShort.length <= 2 && packedShort.flat().length === 6, 'prompt.pack-actually-packs', `expected <=2 batches for 6 short blocks (maxBlocks=3, maxChars=500), got ${packedShort.length}`, { seed, gotBatches: packedShort.length });

    // Default options (maxBlocks=6, maxChars=1400)
    const defBlocks = Array.from({ length: 12 }, (_, i) => ({ id: i, text: `Default packing block number ${i}.` }));
    const packedDef = packTranslationBatches(defBlocks);
    check(
      packedDef.length >= 2 && packedDef.length <= 3 && packedDef.every((b) => b.length <= 6) && packedDef.flat().length === 12,
      'prompt.pack-defaults',
      `default packTranslationBatches(12 short blocks) produced ${packedDef.length} batches`,
      { seed, lens: packedDef.map((b) => b.length) }
    );

    // Clamping maxBlocks/maxChars <= 0 to >= 1 without crashing/looping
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

  // --- Part E3: Phase 5 Batch Prompt Builder (buildBatchPrompt) ---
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

    // Markers <<<1>>> .. <<<N>>> must appear in strict ascending order, each wrapping its block text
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

  // --- Part E4: Phase 5 Adversarial Batch Output Parser Fuzzing (parseBatchOutput) ---
  await runPart(violations, () => {
    const parseBatchOutput = promptMod?.parseBatchOutput;
    check(
      typeof parseBatchOutput === 'function',
      'prompt.parseBatchOutput-exported',
      'prompt.js must export parseBatchOutput(raw, expectedCount)',
      { seed }
    );

    const r = createRng('prompt:p5-batch-parse', seed);

    // 1. expectedCount <= 0 -> []
    check(deepEqual(parseBatchOutput('<<<1>>> Hello', 0), []), 'prompt.batchParse-zero-expected', 'expectedCount=0 must return []', { seed });
    check(deepEqual(parseBatchOutput('<<<1>>> Hello', -r.int(1, 5)), []), 'prompt.batchParse-neg-expected', 'negative expectedCount must return []', { seed });

    // 2. Clean complete batch with randomized wrappers (code fences, <think>/<thought>/<reasoning>, literal <<< in prose)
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

    // 3. Unclosed <think>/<thought>/<reasoning> tag stripping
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

    // 4. Missing slots -> ZERO silent block shift!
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

    // 5. Empty & refusal slots -> null in-place, other slots intact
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

    // 6. Duplicate IDs -> MUST return null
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

    // 7. Out-of-order IDs -> MUST return null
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

    // 8. Out-of-range IDs (0 or > expectedCount) -> MUST return null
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

    // 9. Zero valid markers / untagged / empty / null -> MUST return null
    for (const badRaw of ['Plain untagged translation without markers.', '', '   ', null, undefined, '<think>only thoughts</think>']) {
      check(
        parseBatchOutput(badRaw, 2) === null,
        'prompt.batchParse-reject-zero-markers',
        `zero-marker input ${JSON.stringify(badRaw)} did not return null`,
        { seed, badRaw }
      );
    }
  });

  // --- Part F: Phase 7 Recurring-Term Auto-Glossary Miner (extractGlossaryCandidates) ---
  await runPart(violations, () => {
    const extractGlossaryCandidates = promptMod?.extractGlossaryCandidates;
    check(
      typeof extractGlossaryCandidates === 'function',
      'prompt.extractGlossaryCandidates-exported',
      'prompt.js must export extractGlossaryCandidates(blocksOrPages, opts?)',
      { seed }
    );

    const r = createRng('prompt:p7-glossary-miner', seed);

    // 1. Safe on empty, null, and malformed inputs (never throws)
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

    // 2. Randomized multi-page stream with accents, labels, headings, repeated terms,
    //    stopwords, noise, preserve/hidden blocks, oversized prose, and existing glossaries.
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

    // Existing-glossary terms repeated 4 times in mixed casing/accents (MUST be excluded)
    for (const pair of existingPairs) {
      for (let k = 0; k < 4; k++) {
        pushBlock(k % numPages, { kind: 'label', text: pickVariant(pair, k), size: 12, bold: true });
      }
    }

    // Active recurring labels (3-4 occurrences across pages with accent/case variation -> NFD dedup!)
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

    // Active recurring headings (2-3 occurrences)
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

    // Active recurring short prose terms (3-4 occurrences)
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

    // Equal-frequency tie-break pair
    for (let k = 0; k < 3; k++) {
      pushBlock(k % numPages, { kind: 'label', text: 'ZETA REPERE', size: 12, bold: true });
      pushBlock(k % numPages, { kind: 'label', text: 'ALPHA REPERE', size: 12, bold: true });
    }
    expectedActiveCounts.set(normText('ZETA REPERE'), 3);
    expectedActiveCounts.set(normText('ALPHA REPERE'), 3);

    // Single-occurrence uppercase label (included for minLabelCount=1, excluded for minLabelCount=2)
    pushBlock(0, { kind: 'label', text: 'ETIQUETTE UNIQUE', size: 12, bold: true });

    // Single-occurrence short prose block (excluded for minCount=2)
    pushBlock(1 % numPages, { kind: 'prose', text: 'remarque isolee', size: 10.5, bold: false });
    const singletonProseKey = normText('remarque isolee');

    // preserve:true & hidden:true high-frequency sentinels (MUST be skipped)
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

    // Repeated stopwords, noise, and oversized prose (5 occurrences each -> MUST be skipped)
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

    // Shuffle blocks inside each page deterministically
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

    // Positive recall + NFD accent merge verification on both pagesArr and flatBlocks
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

    // minLabelCount=1 vs minLabelCount=2 behavior on single-occurrence label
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

    // Randomized tight maxCandidates slicing check
    const maxCand = r.int(2, 6);
    const capped = extractGlossaryCandidates(pagesArr, { ...baseOpts, maxCandidates: maxCand });
    validateCandidates(capped, maxCand, 'capped');
    check(
      capped.length === Math.min(maxCand, out1.length) && deepEqual(capped, out1.slice(0, maxCand)),
      'prompt.miner-maxCandidates-slice',
      `maxCandidates=${maxCand} output did not equal top-${maxCand} slice`,
      { ...mCtx, maxCand, cappedLen: capped.length }
    );

    // Default options call (opts omitted)
    const defaultOut = extractGlossaryCandidates(pagesArr);
    check(
      Array.isArray(defaultOut) && defaultOut.length > 0 && defaultOut.length <= 20,
      'prompt.miner-default-opts',
      `default extractGlossaryCandidates(pagesArr) returned invalid length ${defaultOut?.length}`,
      { ...mCtx, defaultLen: defaultOut?.length }
    );
  });

  // --- Part G: Phase 8 OCR-Noise & Quiz-Fragment Auto-Glossary Filter (prompt:p8-glossary-clean) ---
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
    // Guarantee canonical Phase 8A sentinels are always exercised across seeds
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

    // Inject OCR noise terms repeatedly (both label and prose) so they exceed frequency thresholds
    // and can ONLY be excluded by genuine OCR-noise / quiz-fragment filtering.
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

    // Inject clean recurring valid numbered/domain terms (must be preserved!)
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

  // --- Part D: Phase 5 Context-Aware Batched Translation (translateBatch) ---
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
      // D0: Empty input -> [] with 0 fetch calls
      let d0Calls = 0;
      globalThis.fetch = async () => { d0Calls++; return jsonOk(''); };
      const emptyRes = await translateBatch([], baseCfg, []);
      check(Array.isArray(emptyRes) && emptyRes.length === 0 && d0Calls === 0, 'pool.batch-empty', 'translateBatch([]) must return [] with 0 fetch calls', { seed, emptyRes, d0Calls });

      // D1: Healthy multi-block batching + mixed exact glossary hits + { text } vs strings + pageContext + onBlockDone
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

      // All-glossary page -> 0 API calls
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

      // D2: Adversarial malformed/untagged/partial-missing/duplicate/out-of-order/refusal batch responses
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
            // refusal-slot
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

          // Single-block fallback (or 1-block tail batch)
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

      // D3: AbortSignal cancellation (pre-aborted and mid-flight)
      const unhandled = [];
      const onUnhandled = (reason) => { unhandled.push(reason); };
      process.on('unhandledRejection', onUnhandled);
      try {
        // Pre-aborted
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

        // Mid-flight abort (must abort in-flight fetch and never launch fallback fetches after abort)
        const midBlocks = Array.from({ length: 14 }, (_, i) => ({ id: i, text: `Abort block BLK_${seed}_${i} prose.` }));
        const midAc = new AbortController();
        let abortScheduled = false;
        let startedAfterAbort = 0;
        let sawAbortedSignal = false;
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
            setImmediate(() => { midAc.abort(); });
          }
        });

        let midErr = null;
        let hitWatchdog = false;
        const safetyTimer = setTimeout(() => {
          hitWatchdog = true;
          if (!midAc.signal.aborted) midAc.abort();
        }, 250);
        try {
          await translateBatch(midBlocks, baseCfg, [], { signal: midAc.signal, timeoutMs: 2000 });
        } catch (err) {
          midErr = err;
        } finally {
          clearTimeout(safetyTimer);
        }
        await new Promise((res) => setImmediate(res));

        check(!hitWatchdog && midErr !== null, 'pool.batch-mid-abort-rejects', 'mid-flight abort did not reject promptly', { seed, hitWatchdog, midErr: midErr?.message || null });
        check(sawAbortedSignal, 'pool.batch-mid-abort-signal', 'in-flight batch fetch did not receive aborted AbortSignal', { seed });
        check(startedAfterAbort === 0, 'pool.batch-mid-abort-no-fallback', `${startedAfterAbort} fetch(es) started after AbortSignal fired`, { seed, startedAfterAbort });
        check(unhandled.length === 0, 'pool.batch-abort-no-unhandled', `observed ${unhandled.length} unhandled rejection(s)`, { seed, count: unhandled.length });
      } finally {
        process.off('unhandledRejection', onUnhandled);
      }
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  // --- Part E: Phase 6 Technical Preserve Skip in translateBatch (0 fetches, 0 glossary lookups) ---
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
    const preserveGlossIdx = [...preserveSet][0]; // Preserved block whose text ALSO matches a glossary key!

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

      // All-preserve page -> 0 fetches, all ''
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

  // --- Part F: Phase 7 Hidden-Block & Preserve Skip in translateBatch ---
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

    const hiddenGlossIdx = hiddenIdxs[0]; // hidden:true whose text ALSO matches an exact glossary entry
    const bothFlagsIdx = hiddenIdxs[1];   // both hidden:true AND preserve:true
    const preserveGlossIdx = preserveIdxs[0]; // preserve:true whose text ALSO matches an exact glossary entry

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
          // Optionally drop the last slot on the first multi-block batch to exercise selective fallback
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

      // All-hidden + preserve-only page -> strictly 0 fetches AND strictly 0 glossary lookups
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

      // Local provider with all-hidden/preserve blocks -> resolves all '' without spawning Worker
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

  // --- Part E1: Phase 6 Frontier 3 Pure-JS TrueType Subsetter (truetype.js) ---
  const rTtf = createRng('export:p6-ttf', seed);
  const ttfCjk = rTtf.pick(['日本語テスト検証', '中文矢量导出测试', '한국어벡터테스트']);
  const ttfCyr = 'Кириллица';
  const ttfGrk = 'Ελληνικά';
  const ttfComp = 'résumé'; // contains composite 'é' (U+00E9)
  const extraLatin1 = Array.from({ length: 112 }, (_, i) => 0x0100 + i); // ensures >100 distinct CPs for beginbfchar <= 100 chunking!
  const arabicSample = 'مرحبا بالعالم';
  const baseCps = new Set();
  for (const s of [' ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,:-!()', ttfCjk, ttfCyr, ttfGrk, ttfComp, arabicSample]) {
    for (const ch of s) baseCps.add(ch.codePointAt(0));
  }
  for (const cp of extraLatin1) baseCps.add(cp);
  // Add unused filler code points so subsetting demonstrably shrinks numGlyphs
  for (let cp = 0x0200; cp < 0x0240; cp++) baseCps.add(cp);

  const locaFormat = rTtf.bool(0.5) ? 0 : 1;
  const includeFormat12 = rTtf.bool(0.6);
  const synthTtf = buildDstSyntheticTtf([...baseCps], {
    postscriptName: `DstSynth${seed}`,
    locaFormat,
    includeFormat12,
    compositeCp: 0x00E9,
  });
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

    // 1. Format validation (valid TTF + non-zero byteOffset vs CFF/WOFF/WOFF2/corrupt)
    check(isSupportedTrueType(synthTtf.bytes) === true, 'export.ttf-accepts-valid', 'isSupportedTrueType rejected valid synthetic TTF', tCtx);
    check(isSupportedTrueType(paddedTtfBuf) === true, 'export.ttf-accepts-byteoffset', 'isSupportedTrueType failed on non-zero byteOffset Buffer view', tCtx);

    const cffBytes = new Uint8Array(synthTtf.bytes);
    cffBytes[0] = 0x4F; cffBytes[1] = 0x54; cffBytes[2] = 0x54; cffBytes[3] = 0x4F; // 'OTTO'
    const woffBytes = Uint8Array.from([0x77, 0x4F, 0x46, 0x46, 0, 1, 0, 0, 0, 0, 0, 20, 0, 0, 0, 0]); // 'wOFF'
    const woff2Bytes = Uint8Array.from([0x77, 0x4F, 0x46, 0x32, 0, 1, 0, 0, 0, 0, 0, 20, 0, 0, 0, 0]); // 'wOF2'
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

    // 2. Complex shaping detection
    for (const complex of ['مرحبا بكم', 'שלום עולם', 'नमस्ते दुनिया', 'สวัสดีครับ', 'Hello مرحبا']) {
      check(needsComplexShaping(complex) === true, 'export.ttf-complex-true', `needsComplexShaping missed "${complex}"`, { ...tCtx, complex });
    }
    for (const simple of ['Hello résumé', ttfCjk, ttfCyr, ttfGrk, 'Chapter 1: 日本語']) {
      check(needsComplexShaping(simple) === false, 'export.ttf-complex-false', `needsComplexShaping falsely flagged "${simple}"`, { ...tCtx, simple });
    }

    // 3. Parse + byteOffset equivalence + vector eligibility
    const parsedRaw = parseTrueType(synthTtf.bytes);
    const parsedOff = parseTrueType(paddedTtfBuf);
    check(parsedRaw && parsedOff && parsedRaw.unitsPerEm === parsedOff.unitsPerEm && parsedRaw.postscriptName === parsedOff.postscriptName, 'export.ttf-parse-byteoffset', 'parseTrueType diverged on non-zero byteOffset Buffer view', tCtx);
    check(canUseVectorUnicodeFont(parsedOff, `${ttfComp} ${ttfCjk} ${ttfCyr} ${ttfGrk}`) === true, 'export.ttf-can-use-covered', 'canUseVectorUnicodeFont rejected covered text', tCtx);
    check(canUseVectorUnicodeFont(parsedOff, '未登録龍文字') === false, 'export.ttf-rejects-missing-glyph', 'canUseVectorUnicodeFont accepted unmapped Kanji glyph', tCtx);
    check(canUseVectorUnicodeFont(parsedOff, arabicSample) === false, 'export.ttf-rejects-complex-arabic', 'canUseVectorUnicodeFont allowed Arabic despite needsComplexShaping', tCtx);

    // 4. Direct embedSubsetTrueType roundtrip (including composite glyph & >100 ToUnicode entries)
    const embedDoc = await PDFDocument.create();
    const pdfFont = await embedSubsetTrueType(embedDoc, paddedTtfBuf);
    const page = embedDoc.addPage([595, 842]);
    const chunkLine = extraLatin1.slice(0, 106).map((cp) => String.fromCodePoint(cp)).join('');
    const sampleLine = `${ttfComp} ${ttfCjk} ${ttfCyr} ${ttfGrk}`;
    page.drawText(sampleLine, { x: 36, y: 760, size: 12, font: pdfFont, color: rgb(0.1, 0.1, 0.1) });
    page.drawText(chunkLine, { x: 36, y: 720, size: 10, font: pdfFont, color: rgb(0.1, 0.1, 0.1) });
    const outBytes = await embedDoc.save();

    const reloaded = await PDFDocument.load(outBytes);
    check(reloaded.getPageCount() === 1, 'export.ttf-embed-reload', 'embedded Type0 PDF reload failed', tCtx);

    const info = await inspectPdfType0Fonts(outBytes, 0);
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

  // --- Part E2: Phase 6 exportPdf(..., { customFontBytes }) Vector Non-Latin + Complex/Missing Fallback ---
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
        tr: '未登録龍文字', // missing from synthetic TTF -> must fall back to PNG plate!
        bg: { bg: [32, 36, 48], fg: [248, 248, 248], confident: true },
      },
    ];
    const vecMap = new Map([[1, vecBlocks]]);

    for (const mode of ['overlay', 'spread']) {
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
      const reloaded = await PDFDocument.load(outBytes);
      check(reloaded.getPageCount() === 1, 'export.vector-pdf-reload', `${mode} vector Unicode export reload failed`, { ...uniCtx, mode });

      check(!pngCalls.includes(0), 'export.vector-nonlatin-skips-png', `${mode} covered CJK/Cyrillic/Greek block 0 fell back to PNG instead of vector Type0`, { ...uniCtx, mode, pngCalls });
      check(pngCalls.includes(1), 'export.vector-arabic-uses-png-plate', `${mode} Arabic complex-shaping block 1 did not route to PNG plate`, { ...uniCtx, mode, pngCalls });
      check(pngCalls.includes(2), 'export.vector-missing-glyph-uses-png', `${mode} unmapped glyph block 2 did not fall back to PNG plate`, { ...uniCtx, mode, pngCalls });

      const ops = await inspectPdfPage(outBytes, 0);
      check(ops.imageXObjectCount >= 2 && ops.imageDoOps >= 2, 'export.vector-fallback-images-embedded', `${mode} expected >=2 PNG fallback Image XObjects, got ${ops.imageXObjectCount}`, { ...uniCtx, mode, ops });

      const t0Info = await inspectPdfType0Fonts(outBytes, 0);
      check(t0Info.type0Fonts.length >= 1, 'export.vector-type0-embedded', `${mode} exportPdf missing embedded Type0 font`, { ...uniCtx, mode });
      const normRec = t0Info.recoveredText.replace(/\s+/g, '');
      for (const needle of [ttfComp, ttfCjk, ttfCyr, ttfGrk]) {
        check(normRec.includes(needle), 'export.vector-nonlatin-roundtrip', `${mode} exportPdf selectable text missing "${needle}"`, { ...uniCtx, mode, needle, gotHead: normRec.slice(0, 80) });
      }
    }
  });

  // --- Part E3: Phase 6 exportPdf preserve:true (0 Cover Rects) & vertical-rl Routing ---
  await runPart(violations, async () => {
    const baseOps = await inspectPdfPage(uniBytes, 0);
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

    const ovPresBytes = await exportPdf(uniBytes, preserveMap, { mode: 'overlay', fontPref });
    const ovPresOps = await inspectPdfPage(ovPresBytes, 0);
    check(
      ovPresOps.fillCount === baseOps.fillCount && ovPresOps.imageXObjectCount === baseOps.imageXObjectCount,
      'export.preserve-zero-cover-rects',
      `preserve:true blocks painted ${ovPresOps.fillCount - baseOps.fillCount} cover rect(s) over math/code`,
      { ...uniCtx, baseFills: baseOps.fillCount, outFills: ovPresOps.fillCount }
    );

    const spPresBytes = await exportPdf(uniBytes, preserveMap, { mode: 'spread', fontPref });
    const spPresOps = await inspectPdfPage(spPresBytes, 0);
    check(
      spPresOps.fillCount === 0 && spPresOps.imageXObjectCount === 0,
      'export.preserve-spread-zero-cover-rects',
      `spread preserve:true blocks painted ${spPresOps.fillCount} cover rect(s)`,
      { ...uniCtx, spPresOps }
    );

    // Vertical CJK routing: vertical-rl + targetLang='ja' -> renderUnicodeBlock with writingMode='vertical-rl'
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
    const vertJaOps = await inspectPdfPage(vertJaBytes, 0);
    check(
      capturedSpecs.length === 1 && capturedSpecs[0].spec?.writingMode === 'vertical-rl' && vertJaOps.imageXObjectCount >= 1,
      'export.vertical-rl-ja-plate',
      `vertical-rl ja block did not route to renderUnicodeBlock with writingMode="vertical-rl"`,
      { ...uniCtx, capturedSpecs, vertJaOps }
    );

    // Wide vertical-rl block translated to English -> resolves horizontal-tb WinAnsi vector (no PNG plate!)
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
    const reloadedEn = await PDFDocument.load(vertEnBytes);
    check(reloadedEn.getPageCount() === 1 && enPngCalls === 0, 'export.vertical-rl-en-wide-horizontal', `wide vertical-rl -> en unexpectedly invoked PNG plate (${enPngCalls})`, { ...uniCtx, enPngCalls });
  });

  // --- Part F: Phase 7 Hidden-Block Non-Destructive Skip & Obstacle Preservation in exportPdf ---
  await runPart(violations, async () => {
    const r = createRng('export:p7-hidden-skip', seed);
    const baseOps = await inspectPdfPage(uniBytes, 0);

    // F1: All-hidden (+ preserve) page mixing Latin, CJK (Type0), Arabic (PNG plate), and vertical-rl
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

    for (const mode of ['overlay', 'spread']) {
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
      const reloaded = await PDFDocument.load(outBytes);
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

      const ops = await inspectPdfPage(outBytes, 0);
      const t0 = await inspectPdfType0Fonts(outBytes, 0);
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

    // F2: Mixed visible + hidden:true + preserve:true parity across overlay & spread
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
        tr: ttfCyr, // distinct covered Cyrillic sentinel: must NOT appear in Type0 recovered text!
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

    for (const mode of ['overlay', 'spread']) {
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

      const reloadedMixed = await PDFDocument.load(mixedBytes);
      check(reloadedMixed.getPageCount() === 1, 'export.hidden-mixed-reload', `${mode} mixed hidden/preserve PDF reload failed`, { ...uniCtx, mode });

      const mixedOps = await inspectPdfPage(mixedBytes, 0);
      const presOps = await inspectPdfPage(presBytes, 0);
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

      const t0 = await inspectPdfType0Fonts(mixedBytes, 0);
      const normRec = t0.recoveredText.replace(/\s+/g, '');
      check(
        normRec.includes(ttfCjk) && !normRec.includes(ttfCyr),
        'export.hidden-mixed-type0-clean',
        `${mode} Type0 text leaked hidden Cyrillic or dropped visible CJK (got "${normRec.slice(0, 80)}")`,
        { ...uniCtx, mode, normRec: normRec.slice(0, 80) }
      );
    }

    // F3: Hidden block remains an obstacle in computeSafeSlack so visible prose above stops cleanly before it
    const obsDoc = await PDFDocument.create();
    const obsFont = await obsDoc.embedFont(StandardFonts.Helvetica);
    const obsPageW = 595;
    const obsPageH = 842;
    const obsPage = obsDoc.addPage([obsPageW, obsPageH]);
    obsPage.drawText(`Obstacle base seed ${seed}`, { x: 36, y: obsPageH - 24, size: 10, font: obsFont, color: rgb(0.1, 0.1, 0.1) });
    const obsBaseBytes = await obsDoc.save();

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

    for (const mode of ['overlay', 'spread']) {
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

  // --- Part G: Phase 8 Exported Label Substitution Slack & Narrow-Label Right-Edge Safety (export:p8-label-fit) ---
  await runPart(violations, async () => {
    const r = createRng('export:p8-label-fit:wide', seed);
    const helvBold = await getRefHelvBold();
    const pageW = 595, pageH = 842;
    const baseDoc = await PDFDocument.create();
    const baseFont = await baseDoc.embedFont(StandardFonts.TimesRoman);
    const basePage = baseDoc.addPage([pageW, pageH]);
    basePage.drawText(`LabelFitWideBase ${seed}`, { x: 36, y: pageH - 22, size: 9, font: baseFont, color: rgb(0.1, 0.1, 0.1) });
    const baseBytes = await baseDoc.save();

    // Generate deterministic 60..110 char ASCII wide label text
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

    // Calibrate box width so exact StandardFonts fit lands tightly at 97-99.2% of (w - 4)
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

    for (const mode of ['overlay', 'spread']) {
      const outBytes = await exportPdf(baseBytes, new Map([[1, [wideBlock]]]), { mode, fontPref: lblFontPref });
      const reloaded = await PDFDocument.load(outBytes);
      check(reloaded.getPageCount() === 1, 'export.p8-wide-label-reload', `${mode} wide-label PDF reload failed`, { seed, mode });

      const ops = await extractPdfTextDrawOps(outBytes, 0);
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
    const baseDoc = await PDFDocument.create();
    const baseFont = await baseDoc.embedFont(StandardFonts.TimesRoman);
    const basePage = baseDoc.addPage([pageW, pageH]);
    basePage.drawText(`LabelFitNarrowBase ${seed}`, { x: 36, y: pageH - 22, size: 9, font: baseFont, color: rgb(0.1, 0.1, 0.1) });
    const baseBytes = await baseDoc.save();

    const NARROW_LABELS = [
      'SDUPLISSE GUIDE', 'POSTURE CONTROL', 'STRETCH ROUTINE', 'WARMUP SEQUENCE',
      'BREATHING PHASE', 'BACK ALIGNMENT', 'ACTIVE RECOVERY', 'MOBILITY DRILL',
      'CORE STABILITY', 'SIMPLE VARIANT', 'STATIC HOLD SET', 'UPPER BODY SET',
      'LOWER BODY SET', 'DAILY PROGRESS', 'ENDURANCE LEVEL',
    ];
    const narrowRaw = r.pick(NARROW_LABELS);
    const sanitized = winAnsi(narrowRaw).replace(/\s+/g, ' ').trim();
    const wAt5 = helvBold.widthOfTextAtSize(sanitized, 5.0);
    // Keep narrow boxW strictly in 40..55pt and below wAt5 so legacy 5pt floor overflows box.x + box.w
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
    for (const mode of ['overlay', 'spread']) {
      const outBytes = await exportPdf(baseBytes, new Map([[1, [narrowBlock]]]), { mode, fontPref: lblFontPref });
      const reloaded = await PDFDocument.load(outBytes);
      check(reloaded.getPageCount() === 1, 'export.p8-narrow-label-reload', `${mode} narrow-label PDF reload failed`, { seed, mode });

      const ops = await extractPdfTextDrawOps(outBytes, 0);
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

  // --- Part H: Bidirectional splitBg (textRegion: 'top' overhang & 'bottom') exportPdf roundtrip & band placement ---
  await runPart(violations, async () => {
    const r = createRng('export:p8-split-overhang', seed);
    const pageW = 595, pageH = 842;
    const baseDoc = await PDFDocument.create();
    const baseFont = await baseDoc.embedFont(StandardFonts.Helvetica);
    const basePage = baseDoc.addPage([pageW, pageH]);
    basePage.drawText(`SplitBannerBase ${seed}`, { x: 36, y: pageH - 20, size: 9, font: baseFont, color: rgb(0.1, 0.1, 0.1) });
    const baseBytes = await baseDoc.save();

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

    for (const mode of ['overlay', 'spread']) {
      const outBytes = await exportPdf(baseBytes, new Map([[1, splitBlocks]]), { mode, title: `Split Overhang ${seed}`, fontPref: lblFontPref });
      check(outBytes instanceof Uint8Array && outBytes.byteLength > 100, 'export.p8-split-overhang-bytes', `${mode} splitBg export emitted invalid bytes`, { seed, mode });

      const reloaded = await PDFDocument.load(outBytes);
      check(reloaded.getPageCount() === 1, 'export.p8-split-overhang-reload', `${mode} splitBg PDF reload failed`, { seed, mode });
      const sz = reloaded.getPage(0).getSize();
      const expW = mode === 'spread' ? pageW * 2 : pageW;
      check(Math.abs(sz.width - expW) < 0.01 && Math.abs(sz.height - pageH) < 0.01, 'export.p8-split-overhang-dims', `${mode} dims mismatch`, { seed, mode, sz, expW, pageH });

      const pageOps = await inspectPdfPage(outBytes, 0);
      check(pageOps.fillCount >= 4, 'export.p8-split-overhang-cover-rects', `${mode} expected >=4 cover rects (2 per splitBg block), got ${pageOps.fillCount}`, { seed, mode, fillCount: pageOps.fillCount });

      const textOps = await extractPdfTextDrawOps(outBytes, 0);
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
}

// ---------------------------------------------------------------------------
// Self-contained synthetic TrueType (.ttf) generator & Type0 PDF inspector
// (Zero external font dependencies; exercises loca fmt 0/1, cmap fmt 4/12,
// composite glyph remapping, non-zero byteOffset Buffer traps, and ToUnicode)
// ---------------------------------------------------------------------------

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
  dv.setInt16(0, 1, false); // numberOfContours = 1
  dv.setInt16(2, xMin, false);
  dv.setInt16(4, yMin, false);
  dv.setInt16(6, xMax, false);
  dv.setInt16(8, yMax, false);
  dv.setUint16(10, 3, false); // endPtsOfContours[0] = 3
  dv.setUint16(12, 0, false); // instructionLength = 0
  // 4 on-curve flags with 16-bit signed relative deltas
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
  return out; // 36 bytes (4-byte aligned)
}

function makeCompositeGlyf(baseGid, accentGid) {
  const out = new Uint8Array(28);
  const dv = new DataView(out.buffer);
  dv.setInt16(0, -1, false); // numberOfContours = -1 (composite)
  dv.setInt16(2, 50, false);
  dv.setInt16(4, 0, false);
  dv.setInt16(6, 550, false);
  dv.setInt16(8, 820, false);
  // Component 1: ARG_1_AND_2_ARE_WORDS (0x01) | ARGS_ARE_XY_VALUES (0x02) | MORE_COMPONENTS (0x20)
  dv.setUint16(10, 0x0023, false);
  dv.setUint16(12, baseGid, false);
  dv.setInt16(14, 0, false);
  dv.setInt16(16, 0, false);
  // Component 2: ARG_1_AND_2_ARE_WORDS (0x01) | ARGS_ARE_XY_VALUES (0x02)
  dv.setUint16(18, 0x0003, false);
  dv.setUint16(20, accentGid, false);
  dv.setInt16(22, 80, false);
  dv.setInt16(24, 720, false);
  return out; // 28 bytes (4-byte aligned)
}

function buildCmapSubtableFmt4(bmpPairs) {
  // Group sorted [cp, gid] into contiguous runs where gid increments by 1 with cp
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
  dv.setUint16(off, 0, false); off += 2; // reservedPad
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
    dv.setUint16(curRec, 3, false);      // platformID = Windows
    dv.setUint16(curRec + 2, 1, false);  // encodingID = Unicode BMP
    dv.setUint16(curRec + 4, 0x0409, false); // languageID = en-US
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

  // glyf + loca + hmtx
  const glyphBufs = [];
  const advWidths = [];
  // GID 0: .notdef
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
    glyphBufs.push(makeSimpleGlyfRect(50, 0, 480, 620)); // baseCompGid (unmapped!)
    advWidths.push(540);
    glyphBufs.push(makeSimpleGlyfRect(0, 0, 140, 90));   // accentCompGid (unmapped!)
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
  headDv.setUint32(0, 0x00010000, false); // version
  headDv.setUint32(4, 0x00010000, false); // fontRevision
  headDv.setUint32(8, 0, false);          // checkSumAdjustment (patched below)
  headDv.setUint32(12, 0x5F0F3CF5, false); // magicNumber
  headDv.setUint16(16, 0x000B, false);    // flags
  headDv.setUint16(18, 1000, false);      // unitsPerEm
  headDv.setInt16(36, 0, false);          // xMin
  headDv.setInt16(38, -200, false);       // yMin
  headDv.setInt16(40, 1000, false);       // xMax
  headDv.setInt16(42, 900, false);        // yMax
  headDv.setUint16(44, 0, false);         // macStyle
  headDv.setUint16(46, 8, false);         // lowestRecPPEM
  headDv.setInt16(48, 2, false);          // fontDirectionHint
  headDv.setInt16(50, locaFormat, false); // indexToLocFormat
  headDv.setInt16(52, 0, false);          // glyphDataFormat

  const hhea = new Uint8Array(36);
  const hheaDv = new DataView(hhea.buffer);
  hheaDv.setUint32(0, 0x00010000, false);
  hheaDv.setInt16(4, 800, false);         // ascent
  hheaDv.setInt16(6, -200, false);        // descent
  hheaDv.setInt16(8, 0, false);           // lineGap
  hheaDv.setUint16(10, 1000, false);      // advanceWidthMax
  hheaDv.setInt16(16, 940, false);        // xMaxExtent
  hheaDv.setInt16(18, 1, false);          // caretSlopeRise
  hheaDv.setUint16(34, numGlyphs, false); // numberOfHMetrics

  const maxp = new Uint8Array(32);
  const maxpDv = new DataView(maxp.buffer);
  maxpDv.setUint32(0, 0x00010000, false);
  maxpDv.setUint16(4, numGlyphs, false);
  maxpDv.setUint16(6, 8, false);          // maxPoints
  maxpDv.setUint16(8, 2, false);          // maxContours
  maxpDv.setUint16(10, 16, false);        // maxCompositePoints
  maxpDv.setUint16(12, 4, false);         // maxCompositeContours
  maxpDv.setUint16(14, 1, false);         // maxZones
  maxpDv.setUint16(28, 2, false);         // maxComponentElements
  maxpDv.setUint16(30, 1, false);         // maxComponentDepth

  const os2 = new Uint8Array(78);
  const os2Dv = new DataView(os2.buffer);
  os2Dv.setUint16(0, 1, false);           // version 1
  os2Dv.setUint16(4, 400, false);         // usWeightClass
  os2Dv.setUint16(6, 5, false);           // usWidthClass
  os2Dv.setInt16(68, 800, false);         // sTypoAscender
  os2Dv.setInt16(70, -200, false);        // sTypoDescender
  os2Dv.setUint16(74, 800, false);        // usWinAscent
  os2Dv.setUint16(76, 200, false);        // usWinDescent

  const post = new Uint8Array(32);
  const postDv = new DataView(post.buffer);
  postDv.setUint32(0, 0x00030000, false); // version 3.0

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
        pos += (flags & 0x0001) ? 4 : 2; // ARG_1_AND_2_ARE_WORDS
        if (flags & 0x0008) pos += 2;    // WE_HAVE_A_SCALE
        else if (flags & 0x0040) pos += 4; // WE_HAVE_AN_X_AND_Y_SCALE
        else if (flags & 0x0080) pos += 8; // WE_HAVE_A_TWO_BY_TWO
        if (!(flags & 0x0020)) break;    // MORE_COMPONENTS
      }
    }
  }
  return { valid: true, error: null, subsetNumGlyphs: numGlyphs, compositeGlyphsChecked, compositeValid };
}

async function inspectPdfType0Fonts(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);

  const readStreamBytes = (stream) => {
    if (!(stream instanceof PDFRawStream)) return null;
    const hasFilter = !!stream.dict.lookup(PDFName.of('Filter'));
    const raw = hasFilter ? inflateSync(stream.contents) : stream.contents;
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  };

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
      const tuBytes = readStreamBytes(tuStream);
      const tuText = tuBytes ? Buffer.from(tuBytes).toString('latin1') : '';
      const { gidToStr, maxBfcharChunk } = parseToUnicodeCmap(tuText);

      let isCIDFontType2 = false;
      let ff2Res = { valid: false, error: 'missing FontFile2', subsetNumGlyphs: 0, compositeGlyphsChecked: 0, compositeValid: false };
      const descRaw = fObj.lookup(PDFName.of('DescendantFonts'));
      const descArr = descRaw ? doc.context.lookup(descRaw) : null;
      if (descArr instanceof PDFArray && descArr.size() > 0) {
        const cidFont = doc.context.lookup(descArr.get(0));
        if (cidFont instanceof PDFDict) {
          isCIDFontType2 = cidFont.lookup(PDFName.of('Subtype')) === PDFName.of('CIDFontType2');
          const fd = doc.context.lookup(cidFont.lookup(PDFName.of('FontDescriptor')));
          if (fd instanceof PDFDict) {
            const ff2Stream = doc.context.lookup(fd.lookup(PDFName.of('FontFile2')));
            const ff2Bytes = readStreamBytes(ff2Stream);
            if (ff2Bytes) ff2Res = validateSubsetFontFile2(ff2Bytes);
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
      };
      type0Fonts.push(entry);
      type0ByRes.set(resName, entry);
    }
  }

  // Decode Type0 <hex> Tj / TJ strings from page content streams
  const contents = page.node.Contents();
  const chunks = [];
  if (contents) {
    const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
    for (const ref of refs) {
      const b = readStreamBytes(doc.context.lookup(ref));
      if (b) chunks.push(Buffer.from(b).toString('latin1'));
    }
  }
  const rawContent = chunks.join('\n');
  let curFont = null;
  let recoveredText = '';
  const tokenRe = /\/([^\s/\[\]()<>]+)\s+[\d.+-]+\s+Tf|<([0-9A-Fa-f]+)>\s*Tj|\[([^\]]*)\]\s*TJ/g;
  for (const m of rawContent.matchAll(tokenRe)) {
    if (m[1]) {
      curFont = m[1];
    } else if (curFont && type0ByRes.has(curFont)) {
      const map = type0ByRes.get(curFont).gidToStr;
      const hexParts = m[2] ? [m[2]] : [...(m[3] || '').matchAll(/<([0-9A-Fa-f]+)>/g)].map((h) => h[1]);
      for (const hex of hexParts) {
        for (let i = 0; i + 4 <= hex.length; i += 4) {
          const k = hex.slice(i, i + 4).toUpperCase();
          if (map.has(k)) recoveredText += map.get(k);
        }
      }
    }
  }

  return { type0Fonts, recoveredText };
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
  const btOps = (raw.match(/(?:^|\s)BT(?=\s|$)/gm) || []).length;
  const textShowOps = (raw.match(/(?:>|(?<!\\)\))\s*Tj\b|\]\s*TJ\b/g) || []).length;
  const doMatches = [...raw.matchAll(/\/([^\s/\[\]()<>]+)\s+Do\b/g)].map((m) => m[1]);

  // Parse filled rectangles emitted by pdf-lib drawRectangle (cm + m/l/l/l/h/f) or standard re f
  const fillRects = [];
  const pdfLibRectRe = /1\s+0\s+0\s+1\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+cm(?:\s+1\s+0\s+0\s+1\s+0\s+0\s+cm)*\s+0\s+0\s+m\s+0\s+([-+]?\d+(?:\.\d+)?)\s+l\s+([-+]?\d+(?:\.\d+)?)\s+[-+]?\d+(?:\.\d+)?\s+l\s+[-+]?\d+(?:\.\d+)?\s+0\s+l\s+h\s+f\*?/g;
  for (const m of raw.matchAll(pdfLibRectRe)) {
    fillRects.push({
      x: +Number(m[1]).toFixed(3),
      y: +Number(m[2]).toFixed(3),
      w: +Number(m[4]).toFixed(3),
      h: +Number(m[3]).toFixed(3),
    });
  }
  const reRectRe = /([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+([-+]?\d+(?:\.\d+)?)\s+re\s+f\*?/g;
  for (const m of raw.matchAll(reRectRe)) {
    fillRects.push({
      x: +Number(m[1]).toFixed(3),
      y: +Number(m[2]).toFixed(3),
      w: +Number(m[3]).toFixed(3),
      h: +Number(m[4]).toFixed(3),
    });
  }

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

async function extractPdfTextDrawOps(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);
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

  const ops = [];
  const stateStack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let inText = false;
  let fontRes = null;
  let fontSize = 0;
  let tz = 100;
  let tm = [1, 0, 0, 1, 0, 0];

  const opRe = /(?:^|\s)(q|Q|BT|ET)(?=\s|$)|([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+(cm|Tm)\b|\/([^\s/\[\]()<>]+)\s+([-+]?\d*\.?\d+)\s+Tf\b|([-+]?\d*\.?\d+)\s+Tz\b|([-+]?\d*\.?\d+)\s+([-+]?\d*\.?\d+)\s+(Td|TD)\b|<([0-9A-Fa-f\s]*)>\s*Tj\b|\(((?:\\.|[^\\)])*)\)\s*Tj\b|\[([^\]]*)\]\s*TJ\b/g;

  for (const m of raw.matchAll(opRe)) {
    if (m[1]) {
      const tok = m[1];
      if (tok === 'q') stateStack.push({ ctm: ctm.slice(), tz });
      else if (tok === 'Q') {
        const prev = stateStack.pop();
        ctm = prev ? prev.ctm : [1, 0, 0, 1, 0, 0];
        tz = prev ? prev.tz : 100;
      } else if (tok === 'BT') { inText = true; tm = [1, 0, 0, 1, 0, 0]; }
      else if (tok === 'ET') { inText = false; }
    } else if (m[8] === 'cm') {
      const mat = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])];
      ctm = refMulCtm(ctm, mat);
    } else if (m[8] === 'Tm') {
      tm = [Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])];
    } else if (m[9]) {
      fontRes = m[9];
      fontSize = Number(m[10]);
    } else if (m[11] !== undefined) {
      tz = Number(m[11]);
    } else if (m[14] === 'Td' || m[14] === 'TD') {
      const dx = Number(m[12]), dy = Number(m[13]);
      tm = refMulCtm(tm, [1, 0, 0, 1, dx, dy]);
    } else if (inText) {
      let text = '';
      if (m[15] !== undefined) {
        text = decodePdfHexWinAnsi(m[15]);
      } else if (m[16] !== undefined) {
        text = decodePdfLiteralWinAnsi(m[16]);
      } else if (m[17] !== undefined) {
        for (const p of m[17].matchAll(/<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^\\)])*)\)/g)) {
          if (p[1] !== undefined) text += decodePdfHexWinAnsi(p[1]);
          else if (p[2] !== undefined) text += decodePdfLiteralWinAnsi(p[2]);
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
  }
  return ops;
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

  // --- Part B: Phase 6 Native PaddleOCR Predict Param Sanitization (sanitizeOcrPredictParams) ---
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

    // Empty / non-object inputs -> {}
    for (const nonObj of [null, undefined, 0, 42, 'bad', true, []]) {
      const out = sanitizeOcrPredictParams(nonObj);
      check(out && typeof out === 'object' && !Array.isArray(out) && Object.keys(out).length === 0, 'ocr.params-non-object-safe', `non-object ${JSON.stringify(nonObj)} did not return {}`, { seed, nonObj, out });
    }

    // Mixed valid / invalid / unknown keys fuzzing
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
    raw.text_det_thresh = 0.3; // snake_case / non-whitelisted must not pass through unvalidated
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

  // --- Part C: Persistent PP-OCRv6 CacheStorage Fetch Wrapper & Engine Reuse ---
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

    // C1: Randomized shouldReuseOcrEngine invariants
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

    // C2: Randomized hasCachedOcrModels invariants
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
    }

    // C3: Randomized createCachedOcrFetch simulation across URLs, bytes, statuses, methods, and QuotaExceededError
    const urlCount = r.int(5, 7);
    const endpoints = [];
    for (let k = 0; k < urlCount; k++) {
      // Guarantee at least: k=0,1 -> 200 ok; k=2 -> 200 with QuotaExceededError; k=3 -> 404; k=4 -> 503
      let status;
      let forceQuota = false;
      if (k === 0 || k === 1) {
        status = 200;
      } else if (k === 2) {
        status = 200;
        forceQuota = true;
      } else if (k === 3) {
        status = 404;
      } else if (k === 4) {
        status = 503;
      } else {
        status = r.pick([200, 200, 404, 503]);
        forceQuota = status === 200 && r.bool(0.35);
      }
      const tag = k === 0 ? 'det' : k === 1 ? 'rec' : `shard${k}`;
      const url = `https://paddle-model-ecology.bj.bcebos.com/paddlex/PP-OCRv6_small_${tag}_s${seed}_${k}.tar`;
      const payload = makeRandomBytes(r, r.int(24, 1536));
      const contentType = status === 200 ? r.pick(['application/x-tar', 'application/octet-stream']) : 'text/plain';
      const etag = `"etag-s${seed}-${k}"`;
      endpoints.push({ url, status, payload, contentType, etag, forceQuota });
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

    // Scripted opening wave guarantees every critical edge case, followed by randomized workload
    const ops = [
      { ep: endpoints[0], method: 'GET', asUrlObj: false },
      { ep: endpoints[0], method: 'GET', asUrlObj: true },  // repeat GET 200 -> cache hit, 0 dup fetch
      { ep: endpoints[0], method: 'POST', asUrlObj: false }, // POST on cached URL -> bypass cache
      { ep: endpoints[1], method: 'POST', asUrlObj: false }, // POST on uncached 200 -> must NOT cache
      { ep: endpoints[1], method: 'GET', asUrlObj: false },  // first GET after POST -> miss & populate
      { ep: endpoints[1], method: 'GET', asUrlObj: false },  // second GET -> hit
      { ep: endpoints[2], method: 'GET', asUrlObj: false },  // GET 200 with QuotaExceededError -> must not crash
      { ep: endpoints[3], method: 'GET', asUrlObj: false },  // GET 404 -> never cached
      { ep: endpoints[3], method: 'GET', asUrlObj: false },  // repeat GET 404 -> must re-fetch
      { ep: endpoints[4], method: 'GET', asUrlObj: false },  // GET 503 -> never cached
      { ep: endpoints[4], method: 'GET', asUrlObj: false },  // repeat GET 503 -> must re-fetch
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
      const willQuotaFail = method === 'GET' && !oracleCached.has(ep.url) && ep.status === 200 && (ep.forceQuota || r.bool(0.2));
      injectQuotaNow = willQuotaFail;

      const res = await cachedFetch(input, init);
      injectQuotaNow = false;

      const gotBytes = new Uint8Array(await res.arrayBuffer());
      const ctx = { seed, step, url: ep.url, method, status: ep.status, willQuotaFail };

      check(res.status === ep.status, 'ocr.cache-status-exact', `status mismatch: got ${res.status}, expected ${ep.status}`, ctx);
      check(
        gotBytes.length === ep.payload.length && gotBytes.every((b, idx) => b === ep.payload[idx]),
        'ocr.cache-byte-exact',
        `payload bytes diverged (got ${gotBytes.length}B vs expected ${ep.payload.length}B)`,
        ctx
      );
      if (ep.status === 200) {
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
        if (ep.status === 200 && !willQuotaFail) {
          oracleCached.add(ep.url);
          check(mockStore.has(ep.url), 'ocr.cache-stores-200', `GET 200 was not persisted into Cache`, ctx);
        } else if (ep.status !== 200) {
          check(!mockStore.has(ep.url), 'ocr.cache-never-cache-non200', `non-200 status ${ep.status} was erroneously cached`, ctx);
        } else {
          check(!mockStore.has(ep.url), 'ocr.cache-quota-resilient', `QuotaExceededError put should leave key uncached while returning valid Response`, ctx);
        }
      }
    }

    // Verify openCache throwing or returning null falls back cleanly with byte-exact roundtrip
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

  // --- Part D: Phase 7 Immutable Block Overrides (edit / clear / hide / unhide) ---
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

    // D1: Initial shape, fresh instances, overrideKey format, and empty count/apply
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

    // D2: 100-step randomized sequence against exact reference oracle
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

      // Scripted opening steps guarantee every critical edge case on every seed
      if (step === 0) {
        pageNum = 1; blockId = 0; patch = { text: `  ${r.pick(EDIT_TEXTS)}  ` };
      } else if (step === 1) {
        pageNum = 10; blockId = 0; patch = { text: 'Page ten must not bleed into page one', hidden: true };
      } else if (step === 2) {
        pageNum = 11; blockId = 1; patch = { hidden: true };
      } else if (step === 3) {
        pageNum = 1; blockId = 0; patch = { text: '   \t  ' }; // whitespace-clear
      } else if (step === 4) {
        pageNum = 1; blockId = 1; patch = { text: 'Edited before null clear', hidden: true };
      } else if (step === 5) {
        pageNum = 1; blockId = 1; patch = { text: null }; // null-clear keeps hidden=true
      } else if (step === 6) {
        pageNum = 1; blockId = 1; patch = { hidden: false }; // unhide deletes key
      } else if (step === 7) {
        pageNum = 10; blockId = 0; patch = { hidden: false }; // unhide preserves edited text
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

      // Advance reference oracle according to frozen Phase 7 contract
      if (patch.text === null) {
        oracleEdited.delete(key);
      } else if (typeof patch.text === 'string') {
        const trimmed = patch.text.trim();
        if (trimmed.length > 0) oracleEdited.set(key, trimmed);
        else oracleEdited.delete(key);
      }
      if (patch.hidden === true) oracleHidden.set(key, true);
      else if (patch.hidden === false) oracleHidden.delete(key);

      const beforeSnap = structuredClone(overrides);
      if (step % 10 === 0) historySnapshots.push({ step, ref: overrides, snap: beforeSnap });

      const next = applyBlockOverride(overrides, pageNum, blockId, patch);
      const stepCtx = { seed, step, pageNum, blockId, patch };

      // 1. Strict input immutability
      check(deepEqual(overrides, beforeSnap), 'state.overrides-input-immutable', `applyBlockOverride mutated input overrides at step ${step}`, stepCtx);

      // 2. Clean plain-object structure & JSON roundtrip cleanliness
      check(
        next && typeof next === 'object' &&
        next.edited && typeof next.edited === 'object' && !Array.isArray(next.edited) &&
        next.hidden && typeof next.hidden === 'object' && !Array.isArray(next.hidden),
        'state.overrides-valid-structure',
        `invalid overrides structure at step ${step}`,
        stepCtx
      );
      for (const [ek, ev] of Object.entries(next.edited)) {
        check(typeof ev === 'string' && ev.length > 0 && ev === ev.trim(), 'state.overrides-edited-clean-strings', `dirty edited entry "${ek}": ${JSON.stringify(ev)}`, { ...stepCtx, ek, ev });
      }
      for (const [hk, hv] of Object.entries(next.hidden)) {
        check(hv === true, 'state.overrides-hidden-strict-true', `dirty hidden entry "${hk}": ${JSON.stringify(hv)}`, { ...stepCtx, hk, hv });
      }
      const jsonRoundtrip = JSON.parse(JSON.stringify(next));
      check(deepEqual(jsonRoundtrip, next), 'state.overrides-json-roundtrip', `overrides failed clean JSON roundtrip at step ${step}`, stepCtx);

      // 3. Exact oracle parity on edited & hidden maps
      check(
        deepEqual(next.edited, Object.fromEntries(oracleEdited)) &&
        deepEqual(next.hidden, Object.fromEntries(oracleHidden)),
        'state.overrides-oracle-parity',
        `overrides map diverged from oracle at step ${step}`,
        { ...stepCtx, got: next, expected: { edited: Object.fromEntries(oracleEdited), hidden: Object.fromEntries(oracleHidden) } }
      );

      // 4. Exact doc-wide and per-page countOverrides parity (including 1: vs 10:/11:/12: prefix isolation)
      const expDoc = oracleCount(null);
      const gotDocDefault = countOverrides(next);
      const gotDocNull = countOverrides(next, null);
      check(
        deepEqual(gotDocDefault, expDoc) && deepEqual(gotDocNull, expDoc),
        'state.overrides-count-doc',
        `doc-wide countOverrides mismatch at step ${step}: got ${JSON.stringify(gotDocDefault)} / ${JSON.stringify(gotDocNull)}, expected ${JSON.stringify(expDoc)}`,
        stepCtx
      );
      for (const p of [...pagePool, 999]) {
        const expP = oracleCount(p);
        const gotP = countOverrides(next, p);
        check(
          deepEqual(gotP, expP),
          'state.overrides-count-page',
          `per-page countOverrides(page=${p}) mismatch at step ${step}: got ${JSON.stringify(gotP)}, expected ${JSON.stringify(expP)}`,
          { ...stepCtx, checkPage: p, gotP, expP }
        );
      }

      if (step % 20 === 0 || step === STEPS - 1) {
        for (const p of pagePool) verifyApplyForPage(next, p, step);
      }

      overrides = next;
    }

    // 5. Verify no prior historical override reference was retroactively mutated
    for (const h of historySnapshots) {
      check(
        deepEqual(h.ref, h.snap),
        'state.overrides-history-immutable',
        `historical overrides snapshot from step ${h.step} was retroactively mutated`,
        { seed, snapshotStep: h.step }
      );
    }

    // 6. Verify applying override on JSON-deserialized state & full 100-step deterministic replay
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

  // --- Part E: Phase 10 Session Resume (resolveInitialPage, resolveInitialView) & Local Search (searchDocumentPages) ---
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

    // E1: Randomized resolveInitialPage oracle verification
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

    // E2: Randomized resolveInitialView oracle verification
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

    // E3: Randomized searchDocumentPages invariants (accents NFC/NFD, tr-over-src, hidden skip, Map vs Array, sorting, exact snippet slice)
    const ACCENT_PAIRS = [
      { query: 'epaule', accented: 'épaule', forms: ['épaules', 'Épaule', 'e\u0301paules', 'epaule'] },
      { query: 'repetition', accented: 'répétition', forms: ['répétitions', 'Répétition', 're\u0301pe\u0301titions', 'repetition'] },
      { query: 'seance', accented: 'séance', forms: ['séance', 'Séances', 'se\u0301ance', 'seance'] },
      { query: 'facade', accented: 'façade', forms: ['façade', 'Façades', 'fac\u0327ade', 'facade'] },
      { query: 'naive', accented: 'naïve', forms: ['naïve', 'Naïve', 'nai\u0308ve', 'naive'] },
    ];
    const targetPair = r.pick(ACCENT_PAIRS);
    const numPages = r.int(3, 8);
    // Distinct unsorted page numbers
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
        const matchMode = r.int(0, 3); // 0=none, 1=tr+src, 2=src-only, 3=tr-only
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

    // Empty & whitespace query must return []
    check(deepEqual(searchDocumentPages(pageEntriesMap, ''), []) && deepEqual(searchDocumentPages(pageEntriesArr, '  \t '), []), 'state.p10-search-empty-query', 'empty/whitespace query did not return []', sCtx);

    // Exact oracle match (respecting default maxResults=60)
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

    // maxResults cap + malformed entries resilience
    const cap = r.int(1, 4);
    const capped = searchDocumentPages([...pageEntriesArr, null, {}, { page: -1, blocks: null }], queryVariant, { maxResults: cap, contextChars });
    check(
      capped.length === Math.min(cap, expCapped.length) && deepEqual(capped, hitsMap.slice(0, cap)),
      'state.p10-search-maxResults-and-malformed',
      `maxResults=${cap} or malformed entry handling failed (got len=${capped.length})`,
      { ...sCtx, cap, gotLen: capped.length }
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
