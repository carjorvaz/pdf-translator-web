import { harmonizeBlockWeights } from '../../layout.js';
import * as backgroundMod from '../../background.js';
import {
  relLuminance, contrastRatio, pickInk, sampleInkAndWeight, sampleBlockColors, rgbCss,
} from '../../background.js';
import { paintStripes } from '../corpus.mjs';
import {
  createRng, check, runPart, isFiniteNum, isValidRgb, deepEqual, recordCoverage, randomColor,
} from './shared.mjs';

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

export async function runBackgroundSeed(seed, rng, violations) {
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
    const PRIME_DIMS = [1, 3, 5, 7, 11, 13, 17, 19, 23, 29, 31, 37, 41, 43, 47, 53, 59, 61, 67, 71, 73, 79];
    const primeTargetW = r.pick([5, 7, 11, 13, 17, 19, 23, 29, 31, 37]);
    const primeTargetH = r.pick([3, 5, 7, 11, 13, 17, 19, 23, 29]);
    const oneToOneW = r.pick([1, 3, 7, 13, 17, 24, 31]);
    const oneToOneH = r.pick([1, 3, 5, 11, 16, 23, 29]);
    const caseSpecs = [
      {
        tag: 'f32-rescale-norm',
        imgW: r.pick(PRIME_DIMS),
        imgH: r.pick(PRIME_DIMS),
        targetW: primeTargetW,
        targetH: primeTargetH,
        dtype: 'float32',
        doRescale: true,
        rescaleFactor: r.pick([1 / 255, 1 / 127.5]),
        doNormalize: true,
        mean: [+r.float(0.3, 0.6).toFixed(3), +r.float(0.3, 0.6).toFixed(3), +r.float(0.3, 0.6).toFixed(3)],
        std: [+r.float(0.15, 0.4).toFixed(3), +r.float(0.15, 0.4).toFixed(3), +r.float(0.15, 0.4).toFixed(3)],
        snakeCase: r.bool(0.5),
        padFront: r.pick([0, 1, 2, 3, 4, 7]),
        pattern: 'random',
      },
      {
        tag: 'f32-scaled-prime-unaligned',
        imgW: r.pick([1, 2, 3, 7, 13, 29, 53, 71]),
        imgH: r.pick([1, 2, 5, 11, 19, 37, 61]),
        targetW: r.pick([1, 3, 5, 7, 11, 17, 25, 31]),
        targetH: r.pick([1, 3, 5, 9, 13, 19, 27]),
        dtype: 'float32',
        doRescale: r.bool(0.65),
        rescaleFactor: r.pick([1 / 255, 1 / 128, 2 / 255]),
        doNormalize: false,
        mean: [0, 0, 0],
        std: [1, 1, 1],
        snakeCase: r.bool(0.5),
        padFront: r.pick([1, 2, 3, 5, 7, 11]),
        pattern: 'extreme-corners',
      },
      {
        tag: 'u8-direct-prime',
        imgW: r.pick(PRIME_DIMS),
        imgH: r.pick(PRIME_DIMS),
        targetW: r.pick([3, 7, 11, 15, 19, 23, 29]),
        targetH: r.pick([3, 7, 11, 15, 19, 23]),
        dtype: 'uint8',
        doRescale: false,
        rescaleFactor: 1 / 255,
        doNormalize: false,
        mean: [0, 0, 0],
        std: [1, 1, 1],
        snakeCase: r.bool(0.5),
        padFront: r.pick([0, 1, 3, 8]),
        pattern: 'extreme-corners',
      },
      {
        tag: 'one-to-one-u8',
        imgW: oneToOneW,
        imgH: oneToOneH,
        targetW: oneToOneW,
        targetH: oneToOneH,
        dtype: 'uint8',
        doRescale: false,
        rescaleFactor: 1 / 255,
        doNormalize: false,
        mean: [0, 0, 0],
        std: [1, 1, 1],
        snakeCase: false,
        padFront: r.pick([0, 2, 5]),
        pattern: 'extreme-corners',
      },
      {
        tag: 'one-to-one-f32-scaled',
        imgW: oneToOneW,
        imgH: oneToOneH,
        targetW: oneToOneW,
        targetH: oneToOneH,
        dtype: 'float32',
        doRescale: true,
        rescaleFactor: 1 / 255,
        doNormalize: false,
        mean: [0, 0, 0],
        std: [1, 1, 1],
        snakeCase: false,
        padFront: 0,
        pattern: 'random',
      },
      {
        tag: 'one-to-one-f32-norm',
        imgW: oneToOneW,
        imgH: oneToOneH,
        targetW: oneToOneW,
        targetH: oneToOneH,
        dtype: 'float32',
        doRescale: true,
        rescaleFactor: 1 / 255,
        doNormalize: true,
        mean: [0.485, 0.456, 0.406],
        std: [0.229, 0.224, 0.225],
        snakeCase: true,
        padFront: 0,
        pattern: 'extreme-corners',
      },
      {
        tag: 'nonbyte-f64-resize',
        imgW: r.pick([5, 11, 17]),
        imgH: r.pick([5, 13, 19]),
        targetW: r.pick([7, 13, 21]),
        targetH: r.pick([7, 11, 17]),
        dtype: r.bool(0.5) ? 'uint8' : 'float32',
        doRescale: true,
        rescaleFactor: 1 / 255,
        doNormalize: r.bool(0.5),
        mean: [0.485, 0.456, 0.406],
        std: [0.229, 0.224, 0.225],
        snakeCase: false,
        padFront: 0,
        pattern: 'random',
        nonByteInput: true,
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
        padFront: 0,
        pattern: 'random',
      });
    }

    const EXTREME_CORNERS = [
      [0, 0, 0], [255, 255, 255], [255, 0, 0], [0, 255, 0],
      [0, 0, 255], [255, 255, 0], [0, 255, 255], [255, 0, 255],
    ];

    for (const spec of caseSpecs) {
      const nPx = spec.imgW * spec.imgH;
      const padFront = spec.padFront ?? 0;
      let rgba;
      if (spec.nonByteInput) {
        rgba = new Float64Array(nPx * 4);
        for (let i = 0; i < nPx * 4; i++) rgba[i] = r.int(0, 255);
        recordCoverage('bg.layout-bilinear-nonbyte-input');
      } else {
        const backing = new Uint8Array(padFront + nPx * 4 + 8);
        if (spec.pattern === 'extreme-corners') {
          for (let p = 0; p < nPx; p++) {
            const c = p < 4 || p >= nPx - 4 || r.bool(0.65)
              ? EXTREME_CORNERS[(p + seed) % EXTREME_CORNERS.length]
              : [r.int(0, 255), r.int(0, 255), r.int(0, 255)];
            const o = padFront + p * 4;
            backing[o] = c[0];
            backing[o + 1] = c[1];
            backing[o + 2] = c[2];
            backing[o + 3] = 255;
          }
          recordCoverage('bg.layout-bilinear-extreme-rgb');
        } else {
          for (let i = 0; i < nPx * 4; i++) backing[padFront + i] = r.int(0, 255);
        }
        rgba = padFront > 0
          ? backing.subarray(padFront, padFront + nPx * 4)
          : new Uint8ClampedArray(backing.buffer, 0, nPx * 4);
        if (padFront % 4 !== 0) recordCoverage('bg.layout-bilinear-unaligned-subarray');
      }
      if (spec.imgW === spec.targetW && spec.imgH === spec.targetH) {
        recordCoverage('bg.layout-bilinear-1to1-fastpath');
      } else {
        recordCoverage('bg.layout-bilinear-prime-dims');
      }
      if (spec.dtype === 'uint8') recordCoverage('bg.layout-bilinear-u8');
      else if (spec.doNormalize) recordCoverage('bg.layout-bilinear-f32-norm');
      else recordCoverage('bg.layout-bilinear-f32-scaled');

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
      const ctx = { seed, tag: spec.tag, imgW: spec.imgW, imgH: spec.imgH, targetW: spec.targetW, targetH: spec.targetH, dtype: spec.dtype, padFront };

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

      const isOneToOne = spec.imgW === spec.targetW && spec.imgH === spec.targetH;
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
            const maxDiff = (!isOneToOne && Math.abs(frac - 0.5) < 1e-6) ? 1 : 0;
            check(
              Math.abs(gv - rv) <= maxDiff,
              'bg.heron-preprocess-bilinear-oracle-u8',
              `uint8 pixel mismatch at idx=${idx}: got ${gv}, oracle ${rv} (raw=${ref.rawRgb[idx]})`,
              { ...ctx, idx, c, gv, rv }
            );
          } else {
            const tol = 1e-5 * Math.max(1, Math.abs(rv));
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

    const badNonByte = new Float64Array(4 * 4 * 4).fill(128);
    badNonByte[5] = Number.NaN;
    const badCalls = [
      () => preprocessForLayout(null, 8, 8, { targetW: 16, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(12), 4, 4, { targetW: 16, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(64), 0, 4, { targetW: 16, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(64), 4, 4, { targetW: 0, targetH: 16 }),
      () => preprocessForLayout(new Uint8Array(64), 4, 4, { targetW: 16, targetH: 16, rescaleFactor: 0 }),
      () => preprocessForLayout(new Uint8Array(64), 4, 4, { targetW: 16, targetH: 16, doNormalize: true, std: [0.2, 0, 0.2] }),
      () => preprocessForLayout(badNonByte, 4, 4, { targetW: 4, targetH: 4, dtype: 'float32' }),
    ];
    for (let bi = 0; bi < badCalls.length; bi++) {
      let caught = null;
      try { badCalls[bi](); } catch (e) { caught = e; }
      check(
        Boolean(caught && caught.isInvariant === true),
        'bg.heron-preprocess-rejects-invalid',
        `preprocessForLayout failed to fail-fast invariant on invalid case #${bi}`,
        { seed, bi, err: caught?.message }
      );
    }

    const trimW = 64;
    const trimH = 64;
    const trimBg = [244, 240, 232];
    const trimInk = [24, 26, 30];
    const trimBuf = makeSolidBuf(trimW, trimH, trimBg);
    paintStripes(trimBuf, trimW, trimH, { x: 4, y: 4, w: 56, h: 56 }, trimInk, 2, 1);
    const smallProbeBox = { x: 8, y: 8, w: 48, h: 48 };
    const smallProbeLine = [{ x: 10, y: 10, w: 44, h: 44 }];
    const preTrimInk = sampleInkAndWeight(trimBuf, trimW, trimH, trimBg, smallProbeLine);
    const preTrimBlock = sampleBlockColors(trimBuf, trimW, trimH, smallProbeBox, { lineBoxesPx: smallProbeLine });
    const hugeLineBoxes = Array.from({ length: 24 }, () => ({ x: 8, y: 8, w: 48, h: 48 }));
    const bigInk = sampleInkAndWeight(trimBuf, trimW, trimH, trimBg, hugeLineBoxes);
    const postTrimInk = sampleInkAndWeight(trimBuf, trimW, trimH, trimBg, smallProbeLine);
    const postTrimBlock = sampleBlockColors(trimBuf, trimW, trimH, smallProbeBox, { lineBoxesPx: smallProbeLine });
    recordCoverage('bg.scratch-retention-trim');
    check(
      isValidRgb(bigInk.bg) && isValidRgb(bigInk.fg) && contrastRatio(bigInk.bg, bigInk.fg) >= 4.5 &&
      deepEqual(postTrimInk, preTrimInk) && deepEqual(postTrimBlock, preTrimBlock),
      'bg.scratch-retention-trim-parity',
      'post-trimScratchBuffers sampleInkAndWeight/sampleBlockColors diverged from pre-trim baseline',
      { seed, preTrimInk, postTrimInk, preTrimBlock, postTrimBlock }
    );
  });
}
