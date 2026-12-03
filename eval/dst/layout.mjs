import * as layoutMod from '../../layout.js';
import {
  extractDigitalBlocks, groupOcrItems, measureTypography, harmonizeTiers,
  harmonizeBlockWeights, computeSafeSlack, coordinateTierSizes, dehyphenate, isNoiseText,
} from '../../layout.js';
import {
  createRng, check, runPart, isFiniteNum, deepEqual,
  LATIN_WORDS, PAGE_PRESETS, makeSentence, refMulCtm,
} from './shared.mjs';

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

export async function runLayoutSeed(seed, rng, violations) {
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
