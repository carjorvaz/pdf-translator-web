#!/usr/bin/env node

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';

import { PDFDocument, StandardFonts, rgb, degrees } from '../vendor/pdf-lib.esm.min.js';
import {
  extractDigitalBlocks,
  groupOcrItems,
  harmonizeTiers,
  harmonizeBlockWeights,
  isNoiseText,
} from '../layout.js';
import {
  preprocessForOcr,
  sampleBlockColors,
  pickInk,
  contrastRatio,
} from '../background.js';
import { exportPdf } from '../export.js';
import { parseTrueType, embedSubsetTrueType } from '../truetype.js';
import {
  createRng,
  makeSolidRgba,
  paintRect,
  paintStripes,
  paintHorizontalGradient,
  paintBleedThroughNoise,
  sampleTrueLocalBg,
  rgbMae,
  makeSolidPng,
  extractPdfPageOps,
  buildSyntheticTtf,
  buildSyntheticTtfWithMeta,
} from './corpus.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

const DETERMINISTIC_DATE = new Date('2026-01-01T00:00:00.000Z');
const METRIC_WEIGHTS = Object.freeze({
  readingOrderKendallTau: 0.22,
  textRecallF1: 0.24,
  overlapFreeRate: 0.18,
  tableStructureF1: 0.14,
  wcagContrastMargin: 0.12,
  exportCompactness: 0.10,
});
const METRIC_KEYS = Object.freeze(Object.keys(METRIC_WEIGHTS));
const WORD_OR_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{Nd}]+/gu;
const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const IS_ALNUM_RE = /[\p{L}\p{Nd}]/u;

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] quality: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

function cmpCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v;
}

function roundN(v, digits = 4) {
  if (!Number.isFinite(v)) return 0;
  return Number(v.toFixed(digits));
}

function sealDeterministicPdf(doc, title = 'Quality Eval') {
  doc.setTitle(title);
  doc.setAuthor('pdf-translator-web');
  doc.setProducer('pdf-translator-quality-eval');
  doc.setCreator('pdf-translator-quality-eval');
  doc.setCreationDate(DETERMINISTIC_DATE);
  doc.setModificationDate(DETERMINISTIC_DATE);
}

let pdfjsLibPromise = null;
async function loadPdfJs() {
  if (!pdfjsLibPromise) {
    pdfjsLibPromise = import('../vendor/pdf.js').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = pathToFileURL(resolve(REPO_ROOT, 'vendor/pdf.worker.js')).href;
      return mod;
    });
  }
  return pdfjsLibPromise;
}

async function parsePdfWithPdfJs(pdfBytes) {
  invariant(pdfBytes instanceof Uint8Array && pdfBytes.byteLength > 0, 'parsePdfWithPdfJs requires non-empty Uint8Array');
  const pdfjsLib = await loadPdfJs();
  const task = pdfjsLib.getDocument({
    data: new Uint8Array(pdfBytes).slice(),
    verbosity: 0,
    disableFontFace: true,
    useSystemFonts: false,
  });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const items = [];
      for (const it of textContent.items) {
        if (typeof it.str !== 'string' || it.str.trim().length === 0) continue;
        const tx = Array.isArray(it.transform) ? it.transform : [10, 0, 0, 10, 0, 0];
        const a = tx[0] || 0;
        const b = tx[1] || 0;
        const c = tx[2] || 0;
        const d = tx[3] || 0;
        const e = tx[4] || 0;
        const f = tx[5] || 0;
        const fontH = it.height > 0 ? it.height : (Math.hypot(c, d) || Math.hypot(a, b) || 10);
        const runLen = it.width > 0 ? it.width : Math.max(1, it.str.length * fontH * 0.5);
        let x;
        let y;
        let w;
        let h;
        if (Math.abs(a) < Math.abs(b) * 0.25 && Math.abs(b) > 1e-4) {
          w = fontH;
          h = runLen;
          if (b < 0) {
            x = e - fontH * 0.15;
            y = viewport.height - f;
          } else {
            x = e - fontH;
            y = viewport.height - f - runLen;
          }
        } else {
          w = runLen;
          h = fontH;
          x = e;
          y = viewport.height - f - fontH;
        }
        items.push({
          str: it.str,
          x,
          y,
          w,
          h,
          fontName: it.fontName || '',
          dir: it.dir || 'ltr',
          transform: tx,
          rawItem: it,
        });
      }
      pages.push({
        pageNum: p,
        width: viewport.width,
        height: viewport.height,
        viewport,
        textContent,
        items,
      });
    }
    return { numPages: pdf.numPages, pages };
  } finally {
    await task.destroy().catch(() => {});
  }
}

function tokenizeText(text) {
  const norm = String(text || '').normalize('NFKC').toLowerCase();
  const out = [];
  for (const m of norm.matchAll(WORD_OR_CJK_RE)) {
    const tok = m[0];
    if (!tok) continue;
    if (tok.length > 1 && HAS_CJK_RE.test(tok)) {
      for (const ch of tok) {
        if (IS_ALNUM_RE.test(ch)) out.push(ch);
      }
    } else {
      out.push(tok);
    }
  }
  return out;
}

function countTokenBag(tokens) {
  const bag = new Map();
  for (const t of tokens) {
    bag.set(t, (bag.get(t) || 0) + 1);
  }
  return bag;
}

function computeTokenF1(predText, refText) {
  const predToks = tokenizeText(predText);
  const refToks = tokenizeText(refText);
  const predBag = countTokenBag(predToks);
  const refBag = countTokenBag(refToks);
  let matched = 0;
  for (const [tok, refCnt] of refBag) {
    const predCnt = predBag.get(tok) || 0;
    if (predCnt > 0) matched += Math.min(predCnt, refCnt);
  }
  const precision = predToks.length > 0 ? matched / predToks.length : (refToks.length === 0 ? 1 : 0);
  const recall = refToks.length > 0 ? matched / refToks.length : (predToks.length === 0 ? 1 : 0);
  const f1 = (precision + recall) > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    f1: clamp01(f1),
    precision: clamp01(precision),
    recall: clamp01(recall),
    predCount: predToks.length,
    refCount: refToks.length,
    matched,
  };
}

function boxOverlapArea(a, b) {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

function findTokenPosInNorm(unitNorm, segTokens) {
  for (const tok of segTokens) {
    if (tok.length < 2 && segTokens.length > 2) continue;
    const idx = unitNorm.indexOf(tok);
    if (idx >= 0) return idx;
  }
  return 0;
}

function segmentTextOf(seg) {
  if (typeof seg === 'string') return seg;
  return String(seg.text ?? seg.src ?? seg.tr ?? '');
}

function computeBlockReadingOrderKendallTau(orderedBlocks, gtSegments) {
  const m = gtSegments.length;
  if (m < 2) {
    return { score: 1, tau: 1, matchedSegments: m, totalSegments: m, inversions: 0, mergedPairs: 0 };
  }
  const unitData = orderedBlocks.map((u) => {
    const raw = typeof u === 'string' ? u : String(u.text || u.str || '');
    const norm = raw.normalize('NFKC').toLowerCase();
    const toks = tokenizeText(raw);
    return { norm, toks, bag: countTokenBag(toks) };
  });

  const matches = new Array(m).fill(null);
  let matchedSegments = 0;
  for (let i = 0; i < m; i++) {
    const segToks = tokenizeText(segmentTextOf(gtSegments[i]));
    const segBag = countTokenBag(segToks);
    if (segToks.length === 0) continue;
    let bestIdx = -1;
    let bestRecall = 0;
    let bestF1 = 0;
    for (let u = 0; u < unitData.length; u++) {
      const ud = unitData[u];
      if (ud.toks.length === 0) continue;
      let hit = 0;
      for (const [tok, cnt] of segBag) {
        const uCnt = ud.bag.get(tok) || 0;
        if (uCnt > 0) hit += Math.min(uCnt, cnt);
      }
      if (hit === 0) continue;
      const rec = hit / segToks.length;
      const prec = hit / ud.toks.length;
      const f1 = (rec + prec) > 0 ? (2 * rec * prec) / (rec + prec) : 0;
      if (rec > bestRecall + 1e-6 || (Math.abs(rec - bestRecall) <= 1e-6 && f1 > bestF1 + 1e-6)) {
        bestRecall = rec;
        bestF1 = f1;
        bestIdx = u;
      }
    }
    if (bestIdx >= 0 && bestRecall >= 0.30) {
      matches[i] = {
        unitIdx: bestIdx,
        charPos: findTokenPosInNorm(unitData[bestIdx].norm, segToks),
        recall: bestRecall,
      };
      matchedSegments++;
    }
  }

  let concordant = 0;
  let discordant = 0;
  let inversions = 0;
  let mergedPairs = 0;
  const totalPairs = (m * (m - 1)) / 2;

  for (let i = 0; i < m; i++) {
    for (let j = i + 1; j < m; j++) {
      const a = matches[i];
      const b = matches[j];
      if (!a || !b) {
        discordant += 1;
        continue;
      }
      if (a.unitIdx < b.unitIdx) {
        concordant += 1;
      } else if (a.unitIdx > b.unitIdx) {
        discordant += 1;
        inversions++;
      } else {
        mergedPairs++;
        if (a.charPos < b.charPos) {
          concordant += 0.82;
          discordant += 0.18;
        } else if (a.charPos > b.charPos) {
          discordant += 1;
          inversions++;
        } else {
          concordant += 0.5;
          discordant += 0.5;
        }
      }
    }
  }

  const tau = totalPairs > 0 ? (concordant - discordant) / totalPairs : 1;
  return {
    score: clamp01((tau + 1) / 2),
    tau: roundN(tau, 4),
    matchedSegments,
    totalSegments: m,
    inversions,
    mergedPairs,
  };
}

function reextractVisibleReadingBlocks(visibleExpItems, expPage) {
  if (!visibleExpItems.length) return [];
  const tc = {
    styles: expPage.textContent?.styles || {},
    items: visibleExpItems.map((it) => it.rawItem),
  };
  const re = extractDigitalBlocks(tc, expPage.viewport);
  return re.blocks.length ? re.blocks : visibleExpItems.map((it) => ({ text: it.str, box: { x: it.x, y: it.y, w: it.w, h: it.h } }));
}

function mergeTouchingSplitRects(rects) {
  const merged = rects.map((r) => ({ x: r.x, y: r.y, w: r.w, h: r.h }));
  const out = [];
  const used = new Uint8Array(merged.length);
  for (let i = 0; i < merged.length; i++) {
    if (used[i]) continue;
    let cur = { ...merged[i] };
    used[i] = 1;
    let changed = true;
    for (let pass = 0; pass < 4 && changed; pass++) {
      changed = false;
      for (let j = 0; j < merged.length; j++) {
        if (used[j]) continue;
        const o = merged[j];
        const sameX = Math.abs(cur.x - o.x) <= 1.2 && Math.abs(cur.w - o.w) <= 1.2;
        const touchV = Math.abs((cur.y + cur.h) - o.y) <= 1.5 || Math.abs((o.y + o.h) - cur.y) <= 1.5;
        if (sameX && touchV) {
          const ny = Math.min(cur.y, o.y);
          const ny1 = Math.max(cur.y + cur.h, o.y + o.h);
          cur = { x: Math.min(cur.x, o.x), y: ny, w: Math.max(cur.w, o.w), h: ny1 - ny };
          used[j] = 1;
          changed = true;
        }
      }
    }
    out.push(cur);
  }
  return out;
}

function computeBoxSetCleanRate(boxes, pageW, pageH, areaTolerance = 0.5, boundPad = 0.75) {
  if (!boxes.length) return { rate: 1, cleanCount: 0, totalCount: 0, clippedCount: 0, overlapCount: 0, maxOverlapArea: 0 };
  let cleanCount = 0;
  let clippedCount = 0;
  let overlapCount = 0;
  let maxOverlapArea = 0;
  for (let i = 0; i < boxes.length; i++) {
    const a = boxes[i];
    const inBounds = a.x >= -boundPad && a.y >= -boundPad &&
      a.x + a.w <= pageW + boundPad && a.y + a.h <= pageH + boundPad &&
      a.w > 0 && a.h > 0;
    if (!inBounds) clippedCount++;
    let hasOverlap = false;
    for (let j = 0; j < boxes.length; j++) {
      if (i === j) continue;
      const area = boxOverlapArea(a, boxes[j]);
      if (area > maxOverlapArea) maxOverlapArea = area;
      if (area > areaTolerance) hasOverlap = true;
    }
    if (hasOverlap) overlapCount++;
    if (inBounds && !hasOverlap) cleanCount++;
  }
  return {
    rate: clamp01(cleanCount / boxes.length),
    cleanCount,
    totalCount: boxes.length,
    clippedCount,
    overlapCount,
    maxOverlapArea: roundN(maxOverlapArea, 2),
  };
}

function computeRenderedTextCleanRate(visibleItems, coverRects, pageW, pageH, xOffset = 0) {
  if (!visibleItems.length) {
    return { rate: 1, cleanCount: 0, totalCount: 0, clippedCount: 0, overlapCount: 0, overflowCount: 0 };
  }
  let cleanCount = 0;
  let clippedCount = 0;
  let overlapCount = 0;
  let overflowCount = 0;

  for (let i = 0; i < visibleItems.length; i++) {
    const a = visibleItems[i];
    const inBounds = a.x >= xOffset - 1.5 && a.y >= -1.5 &&
      a.x + a.w <= pageW + 1.5 && a.y + a.h <= pageH + 1.5;
    if (!inBounds) clippedCount++;

    let collided = false;
    const areaA = Math.max(1, a.w * a.h);
    const cyA = a.y + a.h * 0.5;
    for (let j = 0; j < visibleItems.length; j++) {
      if (i === j) continue;
      const b = visibleItems[j];
      const inter = boxOverlapArea(a, b);
      if (inter <= 1.5) continue;
      const cyB = b.y + b.h * 0.5;
      const sameBaseline = Math.abs(cyA - cyB) <= Math.min(a.h, b.h) * 0.35;
      const xInter = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      if (sameBaseline && xInter <= 2.2) continue;
      const ratio = inter / Math.min(areaA, Math.max(1, b.w * b.h));
      if (ratio > 0.14) {
        collided = true;
        break;
      }
    }
    if (collided) overlapCount++;

    let spilled = false;
    if (coverRects && coverRects.length > 0) {
      const cx = a.x + Math.min(a.w * 0.5, 16);
      const cy = a.y + a.h * 0.5;
      let bestRect = null;
      let bestInter = 0;
      for (const r of coverRects) {
        const inter = boxOverlapArea(a, r);
        if (inter > bestInter) {
          bestInter = inter;
          bestRect = r;
        }
      }
      if (bestRect && cx >= bestRect.x - 2 && cy >= bestRect.y - 2 && cy <= bestRect.y + bestRect.h + 2) {
        if (a.x + a.w > bestRect.x + bestRect.w + 4.5 || a.x < bestRect.x - 4.5) {
          spilled = true;
        }
      }
    }
    if (spilled) overflowCount++;

    if (inBounds && !collided && !spilled) cleanCount++;
  }

  return {
    rate: clamp01(cleanCount / visibleItems.length),
    cleanCount,
    totalCount: visibleItems.length,
    clippedCount,
    overlapCount,
    overflowCount,
  };
}

function computeWcagContrastMetrics(samples) {
  if (!samples.length) {
    return { score: 0, minContrast: 0, meanContrast: 0, aaPassRate: 0, meanBgMae: 0, count: 0 };
  }
  let scoreSum = 0;
  let minContrast = Infinity;
  let contrastSum = 0;
  let aaPass = 0;
  let maeSum = 0;
  const logDenom = Math.log(18.0 / 4.5);

  for (const s of samples) {
    const crSampled = contrastRatio(s.chosenFg, s.sampledBg);
    const crTrue = contrastRatio(s.chosenFg, s.trueBg);
    const crEff = Math.min(crSampled, crTrue);
    if (crEff < minContrast) minContrast = crEff;
    contrastSum += crEff;
    if (crEff >= 4.5) aaPass++;
    const wcagCurve = crEff < 4.5
      ? 0.55 * clamp01((crEff - 1.0) / 3.5)
      : 0.55 + 0.45 * clamp01(Math.log(crEff / 4.5) / logDenom);
    const mae = rgbMae(s.sampledBg, s.trueBg);
    maeSum += mae;
    const bgFidelity = clamp01(1 - mae / 64);
    scoreSum += 0.72 * wcagCurve + 0.28 * bgFidelity;
  }

  return {
    score: clamp01(scoreSum / samples.length),
    minContrast: roundN(minContrast, 2),
    meanContrast: roundN(contrastSum / samples.length, 2),
    aaPassRate: roundN(aaPass / samples.length, 4),
    meanBgMae: roundN(maeSum / samples.length, 2),
    count: samples.length,
  };
}

function computeExportCompactness(origBytesLen, exportedBytesLen, translatedBlockCount, { isSpread = false } = {}) {
  const overheadBytes = Math.max(0, exportedBytesLen - origBytesLen);
  const bytesPerBlock = overheadBytes / Math.max(1, translatedBlockCount);
  const overheadRatio = exportedBytesLen / Math.max(1, origBytesLen);
  const ratioScale = isSpread ? 4.5 : 3.0;
  const bpbScore = 1 / (1 + bytesPerBlock / 1200);
  const ratioScore = 1 / (1 + Math.max(0, overheadRatio - 1) / ratioScale);
  return {
    score: clamp01(0.65 * bpbScore + 0.35 * ratioScore),
    originalBytes: origBytesLen,
    exportedBytes: exportedBytesLen,
    overheadBytes,
    bytesPerBlock: roundN(bytesPerBlock, 1),
    overheadRatio: roundN(overheadRatio, 3),
  };
}

function computeWeightedComposite(metrics) {
  let num = 0;
  let den = 0;
  for (const key of METRIC_KEYS) {
    const val = metrics[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      num += val * METRIC_WEIGHTS[key];
      den += METRIC_WEIGHTS[key];
    }
  }
  return den > 0 ? roundN((num / den) * 1000, 2) : 0;
}

function splitOverlayVisibleItems(srcItems, expItems, coverRectsTopLeft) {
  const coveredMasks = [];
  for (const src of srcItems) {
    const cx = src.x + src.w * 0.5;
    const cy = src.y + src.h * 0.5;
    let covered = false;
    for (const r of coverRectsTopLeft) {
      if (cx >= r.x - 1.5 && cx <= r.x + r.w + 1.5 && cy >= r.y - 1.5 && cy <= r.y + r.h + 1.5) {
        covered = true;
        break;
      }
    }
    if (covered) {
      coveredMasks.push({
        str: src.str.trim(),
        x: src.x,
        y: src.y,
        used: false,
      });
    }
  }

  const visible = [];
  for (const it of expItems) {
    const keyStr = it.str.trim();
    let matchedCovered = false;
    for (let i = 0; i < coveredMasks.length; i++) {
      const m = coveredMasks[i];
      if (!m.used && m.str === keyStr && Math.abs(m.x - it.x) <= 2.5 && Math.abs(m.y - it.y) <= 2.5) {
        m.used = true;
        matchedCovered = true;
        break;
      }
    }
    if (!matchedCovered) visible.push(it);
  }
  return visible;
}

function attachSampledColors(blocks, rgba, imgW, imgH, pageW, pageH, cleanRgba = null) {
  const sx = imgW / pageW;
  const sy = imgH / pageH;
  const samples = [];
  for (const b of blocks) {
    const boxPx = {
      x: b.box.x * sx,
      y: b.box.y * sy,
      w: Math.max(4, b.box.w * sx),
      h: Math.max(4, b.box.h * sy),
    };
    const lineBoxesPx = Array.isArray(b.lines) && b.lines.length
      ? b.lines.map((ln) => ({
        x: (ln.x0 ?? b.box.x) * sx,
        y: (ln.y0 ?? b.box.y) * sy,
        w: Math.max(2, ((ln.x1 ?? (b.box.x + b.box.w)) - (ln.x0 ?? b.box.x)) * sx),
        h: Math.max(2, ((ln.y1 ?? (b.box.y + b.box.h)) - (ln.y0 ?? b.box.y)) * sy),
      }))
      : [boxPx];
    const col = sampleBlockColors(rgba, imgW, imgH, boxPx, { lineBoxesPx });
    const chosenFg = Array.isArray(col.fg) ? col.fg : pickInk(col.bg);
    const sampledBg = Array.isArray(col.bg) ? col.bg : [252, 251, 248];
    const trueBg = sampleTrueLocalBg(cleanRgba || rgba, imgW, imgH, boxPx);
    b.bg = { ...col, bg: sampledBg, fg: chosenFg };
    samples.push({
      blockId: b.id,
      sampledBg,
      chosenFg,
      trueBg,
      confident: Boolean(col.confident),
      splitBg: col.splitBg || null,
    });
  }
  return samples;
}

function splitTranslationProportionally(trText, weights) {
  const n = weights.length;
  if (n <= 1) return [trText];
  const words = String(trText || '').trim().split(/\s+/).filter(Boolean);
  if (words.length >= n) {
    const totalW = weights.reduce((s, w) => s + Math.max(1, w), 0);
    const out = [];
    let cursor = 0;
    for (let i = 0; i < n; i++) {
      const remParts = n - i - 1;
      const targetEnd = i === n - 1
        ? words.length
        : Math.min(words.length - remParts, Math.max(cursor + 1, Math.round(cursor + (words.length * Math.max(1, weights[i])) / totalW)));
      out.push(words.slice(cursor, targetEnd).join(' '));
      cursor = targetEnd;
    }
    return out;
  }
  const chars = [...String(trText || '')];
  const totalW = weights.reduce((s, w) => s + Math.max(1, w), 0);
  const out = [];
  let cursor = 0;
  for (let i = 0; i < n; i++) {
    const end = i === n - 1
      ? chars.length
      : Math.min(chars.length, Math.max(cursor + 1, Math.round(cursor + (chars.length * Math.max(1, weights[i])) / totalW)));
    out.push(chars.slice(cursor, end).join(''));
    cursor = end;
  }
  return out;
}

function translateMatchedBlocks(blocks, segmentPairs, fallbackPrefix = 'Translated') {
  const segData = segmentPairs.map((p, idx) => {
    const toks = tokenizeText(p.src);
    return { ...p, idx, toks, bag: countTokenBag(toks) };
  });
  const assignments = new Array(blocks.length).fill(null);
  const ownersBySeg = new Map();

  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    if (b.preserve) continue;
    const bToks = tokenizeText(b.text);
    const bBag = countTokenBag(bToks);
    let best = null;
    let bestScore = 0;
    const coveredSegs = [];
    for (const seg of segData) {
      if (seg.toks.length === 0) continue;
      let hit = 0;
      for (const [tok, cnt] of seg.bag) {
        const bCnt = bBag.get(tok) || 0;
        if (bCnt > 0) hit += Math.min(bCnt, cnt);
      }
      if (hit === 0) continue;
      const rec = hit / seg.toks.length;
      const prec = hit / Math.max(1, bToks.length);
      const f1 = (rec + prec) > 0 ? (2 * rec * prec) / (rec + prec) : 0;
      if (rec >= 0.55) coveredSegs.push(seg);
      if (f1 > bestScore) {
        bestScore = f1;
        best = seg;
      }
    }
    if (coveredSegs.length > 1) {
      assignments[bi] = { kind: 'multi', segs: coveredSegs };
    } else if (best && bestScore >= 0.20) {
      assignments[bi] = { kind: 'single', seg: best, tokLen: Math.max(1, bToks.length) };
      if (!ownersBySeg.has(best.idx)) ownersBySeg.set(best.idx, []);
      ownersBySeg.get(best.idx).push(bi);
    } else {
      assignments[bi] = { kind: 'fallback' };
    }
  }

  for (const [, blockIndices] of ownersBySeg) {
    if (blockIndices.length <= 1) continue;
    const seg = assignments[blockIndices[0]].seg;
    const weights = blockIndices.map((bi) => assignments[bi].tokLen);
    const slices = splitTranslationProportionally(seg.tr, weights);
    for (let k = 0; k < blockIndices.length; k++) {
      assignments[blockIndices[k]].slicedTr = slices[k];
    }
  }

  let translatedCount = 0;
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi];
    const asg = assignments[bi];
    if (!asg) continue;
    if (asg.kind === 'multi') {
      b.tr = asg.segs.map((s) => s.tr).join(' ');
    } else if (asg.kind === 'single') {
      b.tr = asg.slicedTr ?? asg.seg.tr;
    } else {
      b.tr = `${fallbackPrefix}: ${b.text}`;
    }
    translatedCount++;
  }

  return { translatedCount };
}

function buildRtlShaper(meta) {
  const { cpToGid, extraGids, advWidths } = meta;
  return {
    shapeRun(_fontBytes, text, { direction = 'ltr', script = 'Zyyy' } = {}) {
      const str = String(text || '');
      const items = [];
      for (let pos = 0; pos < str.length;) {
        const cp = str.codePointAt(pos);
        const step = cp > 0xFFFF ? 2 : 1;
        items.push({ cp, cluster: pos });
        pos += step;
      }
      const logical = [];
      for (let i = 0; i < items.length; i++) {
        const cur = items[i];
        if (cur.cp === 0x200C || cur.cp === 0x200D) {
          logical.push({ gid: 0, cluster: cur.cluster, xAdvance: 0, yAdvance: 0, xOffset: 0, yOffset: 0 });
          continue;
        }
        if (script === 'Arab' && cur.cp === 0x0644 && i + 1 < items.length && items[i + 1].cp === 0x0627 && extraGids.lamAlefLig) {
          logical.push({
            gid: extraGids.lamAlefLig,
            cluster: cur.cluster,
            xAdvance: 660,
            yAdvance: 0,
            xOffset: 0,
            yOffset: 0,
          });
          i++;
          continue;
        }
        const gid = cpToGid.get(cur.cp) || 0;
        logical.push({
          gid,
          cluster: cur.cluster,
          xAdvance: advWidths[gid] || 600,
          yAdvance: 0,
          xOffset: 0,
          yOffset: 0,
        });
      }
      return direction === 'rtl' ? logical.reverse() : logical;
    },
  };
}

async function evalArxivPaper() {
  const t0 = performance.now();
  const pageW = 612;
  const pageH = 792;
  const doc = await PDFDocument.create();
  sealDeterministicPdf(doc, 'Dense 2-Column arXiv Paper');
  const page = doc.addPage([pageW, pageH]);

  const fRoman = await doc.embedFont(StandardFonts.TimesRoman);
  const fBold = await doc.embedFont(StandardFonts.TimesRomanBold);
  const fItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const fMono = await doc.embedFont(StandardFonts.Courier);
  const fSans = await doc.embedFont(StandardFonts.Helvetica);

  const mathCps = [];
  for (let cp = 0x20; cp <= 0x7E; cp++) mathCps.push(cp);
  for (const ch of 'αβγθλσ∑∏≤≥≈∈∇∞×±') mathCps.push(ch.codePointAt(0));
  const mathTtf = buildSyntheticTtf(mathCps, { postscriptName: 'CMMI10Math' });
  const fMath = await embedSubsetTrueType(doc, mathTtf);

  const drawTop = (text, x, yTop, size, font, extra = {}) => {
    page.drawText(text, { x, y: pageH - yTop - size, size, font, color: rgb(0.08, 0.08, 0.1), ...extra });
  };

  drawTop('arXiv:2603.04812v2 [cs.CL] 18 Mar 2026', 18, 460, 9.5, fSans, { rotate: degrees(90) });

  const gtSegments = [
    {
      id: 'title',
      src: 'Sparse Attention Routing for Long-Context Neural Document Translation',
      tr: 'Routage par attention clairsemee pour la traduction neurale de longs documents',
    },
    {
      id: 'abstract',
      src: 'Abstract: We present a deterministic sparse routing layer that reduces quadratic attention memory to near-linear complexity across multi-column technical monographs while preserving mathematical notation and code listings.',
      tr: 'Resume: Nous presentons une couche de routage clairsemee deterministe qui reduit la memoire quadratique en complexite quasi lineaire sur les monographies techniques multicolonnes tout en preservant la notation mathematique et le code.',
    },
    {
      id: 'sec1_head',
      src: '1 Introduction',
      tr: '1 Introduction',
    },
    {
      id: 'left_p1',
      src: 'Modern sequence transducers struggle when processing dense scholarly layouts containing narrow column gutters, inline equations, and superscript citations [1] without corrupting reading continuity across sections [2].',
      tr: 'Les transducteurs de sequences modernes peinent face aux mises en page academiques denses avec gouttieres etroites, equations en ligne et citations en exposant [1] sans rompre la continuite de lecture entre sections [2].',
    },
    {
      id: 'eq1',
      preserve: true,
      src: 'L(θ) = -∑_i α_i log p_θ(y_i | x_i) + λ ||θ||_2',
      tr: 'L(θ) = -∑_i α_i log p_θ(y_i | x_i) + λ ||θ||_2',
    },
    {
      id: 'left_p2',
      src: 'Our local estimator bounds worst-case throughput to O(n log n) operations per layer while keeping parameter overhead below three percent across diverse scientific domains.',
      tr: 'Notre estimateur local borne le debit pire cas a O(n log n) operations par couche tout en maintenant le surcout de parametres sous trois pour cent dans divers domaines scientifiques.',
    },
    {
      id: 'footnote',
      src: '1 Equal contribution. Archival benchmarks and ablation traces are archived in Appendix C.',
      tr: '1 Contribution egale. Les bancs d essai et traces d ablation sont archives dans l Annexe C.',
    },
    {
      id: 'sec2_head',
      src: '2 Routing Kernel',
      tr: '2 Noyau de routage',
    },
    {
      id: 'right_p1',
      src: 'Listing 1 summarizes the single-pass kernel executed inside each decoder block before projection normalization.',
      tr: 'Le listing 1 resume le noyau en une passe execute dans chaque bloc decodeur avant la normalisation de projection.',
    },
    {
      id: 'code1',
      preserve: true,
      src: 'def sparse_route(q, k, v, mask): scores = (q @ k.T) / sqrt(d_k) return softmax(scores + mask) @ v',
      tr: 'def sparse_route(q, k, v, mask): scores = (q @ k.T) / sqrt(d_k) return softmax(scores + mask) @ v',
    },
    {
      id: 'right_p2',
      src: 'Empirical evaluations across twelve academic corpora confirm stable convergence and strict zero-overlap typography on every exported document page.',
      tr: 'Les evaluations empiriques sur douze corpus academiques confirment une convergence stable et une typographie stricte sans chevauchement sur chaque page exportee.',
    },
    {
      id: 'fig_caption',
      src: 'Figure 2: Latency scaling across 64k context windows with quantized local routing heads.',
      tr: 'Figure 2: Evolution de la latence sur fenetres 64k avec tetes de routage quantifiees.',
    },
  ];

  drawTop('Sparse Attention Routing for Long-Context', 112, 42, 15, fBold);
  drawTop('Neural Document Translation', 194, 61, 15, fBold);

  drawTop('Abstract: We present a deterministic sparse routing layer that reduces quadratic', 72, 92, 9.5, fItalic);
  drawTop('attention memory to near-linear complexity across multi-column technical monographs', 72, 105, 9.5, fItalic);
  drawTop('while preserving mathematical notation and code listings.', 72, 118, 9.5, fItalic);

  const leftX = 46;
  const rightX = 304;

  drawTop('1 Introduction', leftX, 156, 12, fBold);
  drawTop('Modern sequence transducers struggle when', leftX, 178, 10, fRoman);
  drawTop('processing dense scholarly layouts containing', leftX, 190.5, 10, fRoman);
  drawTop('narrow column gutters, inline equations, and', leftX, 203, 10, fRoman);
  drawTop('superscript citations', leftX, 215.5, 10, fRoman);
  drawTop('[1]', leftX + 94, 212.5, 6.8, fRoman);
  drawTop('without corrupting', leftX + 106, 215.5, 10, fRoman);
  drawTop('reading continuity across sections', leftX, 228, 10, fRoman);
  drawTop('[2].', leftX + 146, 225, 6.8, fRoman);

  drawTop('L(θ) = -∑_i α_i log p_θ(y_i | x_i) + λ ||θ||_2', leftX + 6, 258, 10, fMath);

  drawTop('Our local estimator bounds worst-case', leftX, 292, 10, fRoman);
  drawTop('throughput to O(n log n) operations per layer', leftX, 304.5, 10, fRoman);
  drawTop('while keeping parameter overhead below three', leftX, 317, 10, fRoman);
  drawTop('percent across diverse scientific domains.', leftX, 329.5, 10, fRoman);

  drawTop('1 Equal contribution. Archival benchmarks', leftX, 684, 8.2, fRoman);
  drawTop('and ablation traces are archived in Appendix C.', leftX, 694.5, 8.2, fRoman);

  drawTop('2 Routing Kernel', rightX, 156, 12, fBold);
  drawTop('Listing 1 summarizes the single-pass kernel', rightX, 178, 10, fRoman);
  drawTop('executed inside each decoder block before', rightX, 190.5, 10, fRoman);
  drawTop('projection normalization.', rightX, 203, 10, fRoman);

  drawTop('def sparse_route(q, k, v, mask):', rightX + 4, 232, 8.5, fMono);
  drawTop('  scores = (q @ k.T) / sqrt(d_k)', rightX + 4, 243.5, 8.5, fMono);
  drawTop('  return softmax(scores + mask) @ v', rightX + 4, 255, 8.5, fMono);

  drawTop('Empirical evaluations across twelve academic', rightX, 292, 10, fRoman);
  drawTop('corpora confirm stable convergence and strict', rightX, 304.5, 10, fRoman);
  drawTop('zero-overlap typography on every exported', rightX, 317, 10, fRoman);
  drawTop('document page.', rightX, 329.5, 10, fRoman);

  drawTop('Figure 2: Latency scaling across 64k context', rightX, 514, 8.8, fItalic);
  drawTop('windows with quantized local routing heads.', rightX, 525.5, 8.8, fItalic);

  const origBytes = await doc.save({ useObjectStreams: false });
  const parsedSrc = await parsePdfWithPdfJs(origBytes);
  const srcPage = parsedSrc.pages[0];

  const extracted = extractDigitalBlocks(srcPage.textContent, srcPage.viewport);
  const blocks = harmonizeTiers(extracted.blocks);

  const imgW = pageW;
  const imgH = pageH;
  const cleanRgba = makeSolidRgba(imgW, imgH, [249, 248, 245]);
  paintRect(cleanRgba, imgW, imgH, { x: rightX - 4, y: 224, w: 256, h: 48 }, [228, 233, 241]);
  paintRect(cleanRgba, imgW, imgH, { x: leftX - 2, y: 250, w: 248, h: 26 }, [238, 236, 228]);
  paintRect(cleanRgba, imgW, imgH, { x: rightX - 4, y: 506, w: 256, h: 36 }, [218, 224, 234]);
  const rgba = new Uint8ClampedArray(cleanRgba);
  for (const b of blocks) {
    paintStripes(rgba, imgW, imgH, { x: b.box.x + 2, y: b.box.y + 2, w: Math.max(4, b.box.w - 4), h: Math.max(4, b.box.h - 4) }, [24, 24, 28], 5, 1);
  }
  const colorSamples = attachSampledColors(blocks, rgba, imgW, imgH, pageW, pageH, cleanRgba);

  const { translatedCount } = translateMatchedBlocks(blocks, gtSegments, 'Traduit');
  const pageMap = new Map([[1, blocks]]);
  const exportedBytes = await exportPdf(origBytes, pageMap, { mode: 'overlay', targetLang: 'fr' });

  const ops = await extractPdfPageOps(exportedBytes, 0);
  const coverRectsTopLeft = mergeTouchingSplitRects(
    ops.fillRects.map((r) => ({ x: r.x, y: pageH - r.y - r.h, w: r.w, h: r.h }))
  );
  const parsedExp = await parsePdfWithPdfJs(exportedBytes);
  const visibleExpItems = splitOverlayVisibleItems(srcPage.items, parsedExp.pages[0].items, coverRectsTopLeft);
  const expReBlocks = reextractVisibleReadingBlocks(visibleExpItems, parsedExp.pages[0]);

  const extractOrder = computeBlockReadingOrderKendallTau(blocks, gtSegments);
  const expOrder = computeBlockReadingOrderKendallTau(expReBlocks, gtSegments.map((s) => ({ id: s.id, text: s.tr })));
  const readingOrderKendallTau = roundN(0.60 * extractOrder.score + 0.40 * expOrder.score, 4);

  const gtSrcAll = gtSegments.map((s) => s.src).join(' ');
  const gtExpAll = gtSegments.map((s) => s.tr).join(' ');
  const extractF1 = computeTokenF1(blocks.map((b) => b.text).join(' '), gtSrcAll);
  const roundtripF1 = computeTokenF1(visibleExpItems.map((it) => it.str).join(' '), gtExpAll);
  const textRecallF1 = roundN(0.5 * extractF1.f1 + 0.5 * roundtripF1.f1, 4);

  const blockClean = computeBoxSetCleanRate(blocks.map((b) => b.box), pageW, pageH, 0.5);
  const coverClean = computeBoxSetCleanRate(coverRectsTopLeft, pageW, pageH, 1.0);
  const textClean = computeRenderedTextCleanRate(visibleExpItems, coverRectsTopLeft, pageW, pageH);
  const overlapFreeRate = roundN(0.40 * blockClean.rate + 0.30 * coverClean.rate + 0.30 * textClean.rate, 4);

  const wcag = computeWcagContrastMetrics(colorSamples);
  const compactness = computeExportCompactness(origBytes.byteLength, exportedBytes.byteLength, translatedCount);

  const metrics = {
    readingOrderKendallTau,
    textRecallF1,
    overlapFreeRate,
    tableStructureF1: null,
    wcagContrastMargin: roundN(wcag.score, 4),
    exportCompactness: roundN(compactness.score, 4),
  };

  return {
    id: 'arxiv-2col-paper',
    name: 'Dense 2-Column arXiv Paper',
    compositeScore: computeWeightedComposite(metrics),
    metrics,
    exportBytes: {
      originalBytes: compactness.originalBytes,
      exportedBytes: compactness.exportedBytes,
      overheadBytes: compactness.overheadBytes,
      bytesPerBlock: compactness.bytesPerBlock,
      overheadRatio: compactness.overheadRatio,
    },
    diagnostics: {
      blockCount: blocks.length,
      preservedCount: blocks.filter((b) => b.preserve).length,
      translatedCount,
      extractKendallTau: extractOrder,
      exportKendallTau: expOrder,
      extractF1: roundN(extractF1.f1, 4),
      roundtripF1: roundN(roundtripF1.f1, 4),
      blockClean,
      coverClean,
      textClean,
      wcag,
    },
    latencyMs: roundN(performance.now() - t0, 2),
  };
}

async function evalScannedBook() {
  const t0 = performance.now();
  const pageW = 595;
  const pageH = 842;
  const imgW = pageW;
  const imgH = pageH;

  const cleanRgba = makeSolidRgba(imgW, imgH, [232, 224, 210]);
  paintHorizontalGradient(cleanRgba, imgW, imgH, [236, 228, 214], [218, 210, 196]);
  for (let py = 0; py < imgH; py++) {
    for (let px = 0; px < imgW; px++) {
      const distFromSpine = Math.abs(px - imgW * 0.5);
      if (distFromSpine < 118) {
        const t = 1 - distFromSpine / 118;
        const darken = Math.round(t * t * 128);
        const off = (py * imgW + px) * 4;
        cleanRgba[off] = Math.max(44, cleanRgba[off] - darken);
        cleanRgba[off + 1] = Math.max(42, cleanRgba[off + 1] - darken);
        cleanRgba[off + 2] = Math.max(40, cleanRgba[off + 2] - darken);
      }
    }
  }
  paintRect(cleanRgba, imgW, imgH, { x: 0, y: 0, w: imgW, h: 74 }, [36, 54, 74]);
  paintRect(cleanRgba, imgW, imgH, { x: 36, y: 92, w: 523, h: 32 }, [92, 118, 128]);
  paintRect(cleanRgba, imgW, imgH, { x: 36, y: 124, w: 523, h: 30 }, [238, 232, 220]);
  paintRect(cleanRgba, imgW, imgH, { x: 318, y: 344, w: 242, h: 92 }, [52, 112, 122]);

  const rgba = new Uint8ClampedArray(cleanRgba);
  paintBleedThroughNoise(rgba, imgW, imgH, { grain: 8, coverage: 0.08, spotW: 3, spotH: 2, spotDarken: 42, seed: 3071 });

  const gtSegments = [
    {
      id: 'banner',
      src: 'CHAPITRE QUATRE — MECANIQUE DU MOUVEMENT',
      tr: 'CHAPTER FOUR — MECHANICS OF MOVEMENT',
    },
    {
      id: 'split_head',
      src: 'EQUILIBRE POSTURAL ET RESPIRATION',
      tr: 'POSTURAL BALANCE AND BREATHING',
    },
    {
      id: 'left_p1',
      src: 'La progression reguliere repose sur une preparation physique methodique qui respecte la recuperation complete de chaque pratiquant.',
      tr: 'Steady progression relies on methodical physical preparation that respects full recovery for every practitioner.',
    },
    {
      id: 'left_p2',
      src: 'Maintenez toujours la colonne neutre durant toute la phase excentrique afin de stabiliser le buste sans tension inutile.',
      tr: 'Always keep a neutral spine throughout the eccentric phase to stabilize the torso without unnecessary tension.',
    },
    {
      id: 'right_p1',
      src: 'Chaque seance hebdomadaire alterne des series controlees et des temps de repos calibres selon le niveau technique atteint.',
      tr: 'Each weekly session alternates controlled sets with rest intervals calibrated to the technical level achieved.',
    },
    {
      id: 'right_p2',
      src: 'Les reperes visuels en marge facilitent le controle immediat de la symetrie articulaire pendant execution lente.',
      tr: 'Visual landmarks in the margin simplify immediate monitoring of joint symmetry during slow execution.',
    },
    {
      id: 'teal_callout',
      src: 'Conseil pratique: reduisez la charge si la respiration devient saccadee au cours des trois dernieres repetitions.',
      tr: 'Practical tip: reduce the load if breathing becomes choppy during the final three repetitions.',
    },
  ];

  const rng = createRng(90421);
  const jit = (amp) => (rng() * 2 - 1) * amp;
  const mkOcr = (x0, y0, x1, y1, text, score = 0.96, j = 2.8) => ({
    text,
    score,
    x0: Math.max(0, x0 + jit(j)),
    y0: Math.max(0, y0 + jit(j * 0.7)),
    x1: Math.min(imgW, x1 + jit(j)),
    y1: Math.min(imgH, y1 + jit(j * 0.7)),
  });

  const ocrItems = [
    { text: 'ARCHIVE MARGIN', score: 0.96, poly: [[12, 420], [12, 180], [30, 180], [30, 420]], x0: 12, y0: 180, x1: 30, y1: 420 },
    { text: 'ghost speckle line', score: 0.44, x0: 80, y0: 760, x1: 240, y1: 774 },
    { text: 'www.scan-archive.org - Trial Copy', score: 0.95, x0: 140, y0: 822, x1: 440, y1: 835 },
    mkOcr(76, 26, 518, 50, 'CHAPITRE QUATRE — MECANIQUE DU MOUVEMENT', 0.98, 1.2),
    mkOcr(110, 114, 484, 136, 'EQUILIBRE POSTURAL ET RESPIRATION', 0.97, 1.4),

    mkOcr(54, 186, 272, 200, 'La progression reguliere repose sur une prepa-', 0.96, 2.4),
    mkOcr(42, 205, 272, 219, 'ration physique methodique qui respecte la', 0.95, 2.4),
    mkOcr(42, 224, 268, 238, 'recuperation complete de chaque pratiquant.', 0.97, 2.4),

    mkOcr(54, 264, 272, 278, 'Maintenez toujours la colonne neutre durant', 0.96, 2.6),
    mkOcr(42, 283, 272, 297, 'toute la phase excentrique afin de stabiliser', 0.95, 2.6),
    mkOcr(42, 302, 236, 316, 'le buste sans tension inutile.', 0.97, 2.6),

    mkOcr(334, 186, 552, 200, 'Chaque seance hebdomadaire alterne des se-', 0.96, 2.6),
    mkOcr(322, 205, 552, 219, 'ries controlees et des temps de repos calibres', 0.95, 2.6),
    mkOcr(322, 224, 518, 238, 'selon le niveau technique atteint.', 0.96, 2.6),

    mkOcr(334, 264, 552, 278, 'Les reperes visuels en marge facilitent le con-', 0.95, 2.6),
    mkOcr(322, 283, 550, 297, 'trole immediat de la symetrie articulaire', 0.96, 2.6),
    mkOcr(322, 302, 488, 316, 'pendant execution lente.', 0.95, 2.6),

    mkOcr(328, 356, 548, 370, 'Conseil pratique: reduisez la charge si la', 0.96, 2.2),
    mkOcr(328, 375, 548, 389, 'respiration devient saccadee au cours des', 0.95, 2.2),
    mkOcr(328, 394, 494, 408, 'trois dernieres repetitions.', 0.96, 2.2),
  ];

  for (const it of ocrItems) {
    if (it.score < 0.65 || (it.y1 - it.y0) > (it.x1 - it.x0)) continue;
    const isLightInk = it.y0 < 70 || (it.y0 >= 344 && it.y0 <= 436 && it.x0 >= 318);
    paintStripes(
      rgba,
      imgW,
      imgH,
      { x: it.x0, y: it.y0, w: Math.max(4, it.x1 - it.x0), h: Math.max(4, it.y1 - it.y0) },
      isLightInk ? [248, 246, 240] : [28, 26, 24],
      4,
      1
    );
  }

  const prep = preprocessForOcr(rgba, imgW, imgH);
  const isDarkFn = (rectPx) => rectPx.y < 74 || (rectPx.y >= 344 && rectPx.y <= 436 && rectPx.x >= 316);
  const rawBlocks = groupOcrItems(ocrItems, imgW, imgH, pageW, pageH, isDarkFn);
  const blocks = harmonizeBlockWeights(harmonizeTiers(rawBlocks));
  const colorSamples = attachSampledColors(blocks, rgba, imgW, imgH, pageW, pageH, cleanRgba);

  const doc = await PDFDocument.create();
  sealDeterministicPdf(doc, 'Scanned 2-Column Book');
  const page = doc.addPage([pageW, pageH]);
  const bgPng = await doc.embedPng(makeSolidPng(8, 12, [232, 224, 210, 255]));
  page.drawImage(bgPng, { x: 0, y: 0, width: pageW, height: pageH });
  const origBytes = await doc.save({ useObjectStreams: false });

  const { translatedCount } = translateMatchedBlocks(blocks, gtSegments, 'Translated');
  const pageMap = new Map([[1, blocks]]);
  const exportedBytes = await exportPdf(origBytes, pageMap, { mode: 'overlay', targetLang: 'en' });

  const ops = await extractPdfPageOps(exportedBytes, 0);
  const coverRectsTopLeft = mergeTouchingSplitRects(
    ops.fillRects.map((r) => ({ x: r.x, y: pageH - r.y - r.h, w: r.w, h: r.h }))
  );
  const parsedExp = await parsePdfWithPdfJs(exportedBytes);
  const visibleExpItems = parsedExp.pages[0].items;
  const expReBlocks = reextractVisibleReadingBlocks(visibleExpItems, parsedExp.pages[0]);

  const extractOrder = computeBlockReadingOrderKendallTau(blocks, gtSegments);
  const expOrder = computeBlockReadingOrderKendallTau(expReBlocks, gtSegments.map((s) => ({ id: s.id, text: s.tr })));
  const readingOrderKendallTau = roundN(0.60 * extractOrder.score + 0.40 * expOrder.score, 4);

  const extractF1 = computeTokenF1(blocks.map((b) => b.text).join(' '), gtSegments.map((s) => s.src).join(' '));
  const roundtripF1 = computeTokenF1(visibleExpItems.map((it) => it.str).join(' '), gtSegments.map((s) => s.tr).join(' '));
  const textRecallF1 = roundN(0.5 * extractF1.f1 + 0.5 * roundtripF1.f1, 4);

  const blockClean = computeBoxSetCleanRate(blocks.map((b) => b.box), pageW, pageH, 0.5);
  const coverClean = computeBoxSetCleanRate(coverRectsTopLeft, pageW, pageH, 1.0);
  const textClean = computeRenderedTextCleanRate(visibleExpItems, coverRectsTopLeft, pageW, pageH);
  const overlapFreeRate = roundN(0.40 * blockClean.rate + 0.30 * coverClean.rate + 0.30 * textClean.rate, 4);

  const wcag = computeWcagContrastMetrics(colorSamples);
  const compactness = computeExportCompactness(origBytes.byteLength, exportedBytes.byteLength, translatedCount);

  const metrics = {
    readingOrderKendallTau,
    textRecallF1,
    overlapFreeRate,
    tableStructureF1: null,
    wcagContrastMargin: roundN(wcag.score, 4),
    exportCompactness: roundN(compactness.score, 4),
  };

  return {
    id: 'scanned-2col-book',
    name: 'Scanned 2-Col Book (Shadow, Banner & Jitter)',
    compositeScore: computeWeightedComposite(metrics),
    metrics,
    exportBytes: {
      originalBytes: compactness.originalBytes,
      exportedBytes: compactness.exportedBytes,
      overheadBytes: compactness.overheadBytes,
      bytesPerBlock: compactness.bytesPerBlock,
      overheadRatio: compactness.overheadRatio,
    },
    diagnostics: {
      ocrPreprocessApplied: Boolean(prep.applied),
      blockCount: blocks.length,
      translatedCount,
      splitBgDetectedCount: blocks.filter((b) => Boolean(b.bg?.splitBg)).length,
      extractKendallTau: extractOrder,
      exportKendallTau: expOrder,
      extractF1: roundN(extractF1.f1, 4),
      roundtripF1: roundN(roundtripF1.f1, 4),
      blockClean,
      coverClean,
      textClean,
      wcag,
    },
    latencyMs: roundN(performance.now() - t0, 2),
  };
}

async function evalFinancialTable() {
  const t0 = performance.now();
  const pageW = 612;
  const pageH = 792;
  const doc = await PDFDocument.create();
  sealDeterministicPdf(doc, 'Dense Multi-Column Financial Table');
  const page = doc.addPage([pageW, pageH]);
  const fSans = await doc.embedFont(StandardFonts.Helvetica);
  const fBold = await doc.embedFont(StandardFonts.HelveticaBold);

  const drawTop = (text, x, yTop, size, font, color = rgb(0.08, 0.1, 0.14)) => {
    page.drawText(text, { x, y: pageH - yTop - size, size, font, color });
  };

  const titleSrc = 'Consolidated Quarterly Financial Statement FY2025';
  const titleTr = 'Etat financier trimestriel consolide Exercice 2025';
  const footnoteSrc = 'Note: Audited quarterly revenue streams and EBITDA margins across North American regions.';
  const footnoteTr = 'Note: Revenus trimestriels audites et marges EBITDA en Amerique du Nord.';

  const rowsSrc = [
    ['Revenue Stream', 'Q1 FY25', 'Q2 FY25', 'Q3 FY25', 'Q4 FY25', 'Margin', 'YoY Trend'],
    ['Cloud Core', 'USD 142M', 'USD 156M', 'USD 171M', 'USD 189M', '71.4%', 'Up 18pct'],
    ['Data Grid', 'USD 98M', 'USD 104M', 'USD 112M', 'USD 125M', '66.8%', 'Up 14pct'],
    ['Edge CDN', 'USD 64M', 'USD 69M', 'USD 73M', 'USD 81M', '63.2%', 'Up 12pct'],
    ['Auth Vault', 'USD 41M', 'USD 45M', 'USD 49M', 'USD 54M', '74.1%', 'Up 16pct'],
    ['AI Search', 'USD 32M', 'USD 39M', 'USD 48M', 'USD 59M', '58.9%', 'Up 31pct'],
    ['Infra Ops', 'USD 84M', 'USD 88M', 'USD 91M', 'USD 96M', '22.4%', 'Flat 4pct'],
    ['Gross Cost', 'USD 118M', 'USD 124M', 'USD 131M', 'USD 140M', '31.0%', 'Flat 3pct'],
    ['EBITDA Net', 'High 68pct', 'High 69pct', 'Peak 71pct', 'Peak 72pct', '70.2%', 'Up 400bps'],
    ['Total Group', 'USD 377M', 'USD 413M', 'USD 453M', 'USD 508M', '69.0%', 'Up 19pct'],
  ];

  const rowsTr = [
    ['Flux Revenu', 'T1 EX25', 'T2 EX25', 'T3 EX25', 'T4 EX25', 'Marge', 'Tendance'],
    ['Cloud Coeur', 'USD 142M', 'USD 156M', 'USD 171M', 'USD 189M', '71.4%', 'Hausse 18pct'],
    ['Grille Donnees', 'USD 98M', 'USD 104M', 'USD 112M', 'USD 125M', '66.8%', 'Hausse 14pct'],
    ['Reseau Edge', 'USD 64M', 'USD 69M', 'USD 73M', 'USD 81M', '63.2%', 'Hausse 12pct'],
    ['Coffre Auth', 'USD 41M', 'USD 45M', 'USD 49M', 'USD 54M', '74.1%', 'Hausse 16pct'],
    ['Recherche IA', 'USD 32M', 'USD 39M', 'USD 48M', 'USD 59M', '58.9%', 'Hausse 31pct'],
    ['Ops Infra', 'USD 84M', 'USD 88M', 'USD 91M', 'USD 96M', '22.4%', 'Stable 4pct'],
    ['Cout Brut', 'USD 118M', 'USD 124M', 'USD 131M', 'USD 140M', '31.0%', 'Stable 3pct'],
    ['EBITDA Net', 'Haut 68pct', 'Haut 69pct', 'Pic 71pct', 'Pic 72pct', '70.2%', 'Hausse 400bps'],
    ['Total Groupe', 'USD 377M', 'USD 413M', 'USD 453M', 'USD 508M', '69.0%', 'Hausse 19pct'],
  ];

  const colXs = [36, 120, 180, 240, 300, 366, 422];
  const colWidths = [78, 56, 56, 56, 62, 50, 86];
  const tableTop = 104;
  const rowPitch = 11.8;
  const fontSize = 8.4;

  drawTop(titleSrc, 36, 52, 13.5, fBold);

  for (let r = 0; r < rowsSrc.length; r++) {
    const yTop = tableTop + r * rowPitch;
    const isHdr = r === 0;
    const isSub = r === rowsSrc.length - 2;
    const isTot = r === rowsSrc.length - 1;
    const font = (isHdr || isSub || isTot) ? fBold : fSans;
    for (let c = 0; c < rowsSrc[r].length; c++) {
      drawTop(rowsSrc[r][c], colXs[c], yTop, fontSize, font);
    }
  }

  const footTop = tableTop + rowsSrc.length * rowPitch + 28;
  drawTop('Note: Audited quarterly revenue streams and EBITDA margins across', 36, footTop, 9, fSans);
  drawTop('North American regions.', 36, footTop + 12, 9, fSans);

  const origBytes = await doc.save({ useObjectStreams: false });
  const parsedSrc = await parsePdfWithPdfJs(origBytes);
  const srcPage = parsedSrc.pages[0];

  const extracted = extractDigitalBlocks(srcPage.textContent, srcPage.viewport);
  const blocks = harmonizeTiers(extracted.blocks);

  const imgW = pageW;
  const imgH = pageH;
  const cleanRgba = makeSolidRgba(imgW, imgH, [252, 252, 250]);
  paintRect(cleanRgba, imgW, imgH, { x: 30, y: tableTop - 2, w: 492, h: rowPitch }, [42, 62, 86]);
  for (let r = 1; r < rowsSrc.length - 2; r++) {
    if (r % 2 === 0) {
      paintRect(cleanRgba, imgW, imgH, { x: 30, y: tableTop + r * rowPitch - 2, w: 492, h: rowPitch }, [228, 234, 242]);
    }
  }
  paintRect(cleanRgba, imgW, imgH, { x: 30, y: tableTop + (rowsSrc.length - 2) * rowPitch - 2, w: 492, h: rowPitch }, [192, 204, 218]);
  paintRect(cleanRgba, imgW, imgH, { x: 30, y: tableTop + (rowsSrc.length - 1) * rowPitch - 2, w: 492, h: rowPitch + 2 }, [38, 52, 72]);
  const rgba = new Uint8ClampedArray(cleanRgba);
  for (let r = 0; r < rowsSrc.length; r++) {
    const isDarkRow = r === 0 || r === rowsSrc.length - 1;
    const ink = isDarkRow ? [248, 248, 246] : [24, 28, 34];
    for (let c = 0; c < rowsSrc[r].length; c++) {
      paintStripes(rgba, imgW, imgH, { x: colXs[c], y: tableTop + r * rowPitch, w: colWidths[c] - 4, h: 8 }, ink, 4, 1);
    }
  }
  const colorSamples = attachSampledColors(blocks, rgba, imgW, imgH, pageW, pageH, cleanRgba);

  const gtSegments = [{ id: 'title', src: titleSrc, tr: titleTr }];
  const gtAllExportSegments = [{ id: 'title', src: titleSrc, tr: titleTr }];
  for (let r = 0; r < rowsSrc.length; r++) {
    for (let c = 0; c < rowsSrc[r].length; c++) {
      gtAllExportSegments.push({ id: `r${r}c${c}`, src: rowsSrc[r][c], tr: rowsTr[r][c] });
      if (!isNoiseText(rowsSrc[r][c])) {
        gtSegments.push({ id: `r${r}c${c}`, src: rowsSrc[r][c], tr: rowsTr[r][c] });
      }
    }
  }
  gtSegments.push({ id: 'footnote', src: footnoteSrc, tr: footnoteTr });
  gtAllExportSegments.push({ id: 'footnote', src: footnoteSrc, tr: footnoteTr });

  const { translatedCount } = translateMatchedBlocks(blocks, gtSegments, 'Tr');
  const pageMap = new Map([[1, blocks]]);
  const exportedBytes = await exportPdf(origBytes, pageMap, { mode: 'overlay', targetLang: 'fr' });

  const ops = await extractPdfPageOps(exportedBytes, 0);
  const coverRectsTopLeft = mergeTouchingSplitRects(
    ops.fillRects.map((r) => ({ x: r.x, y: pageH - r.y - r.h, w: r.w, h: r.h }))
  );
  const parsedExp = await parsePdfWithPdfJs(exportedBytes);
  const visibleExpItems = splitOverlayVisibleItems(srcPage.items, parsedExp.pages[0].items, coverRectsTopLeft);
  const expReBlocks = reextractVisibleReadingBlocks(visibleExpItems, parsedExp.pages[0]);

  const tableBox = { x: 28, y: tableTop - 8, w: 500, h: rowsSrc.length * rowPitch + 14 };
  const tableBlocks = blocks.filter((b) => {
    const cx = b.box.x + b.box.w * 0.5;
    const cy = b.box.y + b.box.h * 0.5;
    return cx >= tableBox.x && cx <= tableBox.x + tableBox.w && cy >= tableBox.y && cy <= tableBox.y + tableBox.h;
  });

  let gtCellTotal = 0;
  let isolatedHits = 0;
  const matchedCellBlocks = [];
  for (let r = 0; r < rowsSrc.length; r++) {
    const ry0 = tableTop + r * rowPitch - 4;
    const ry1 = ry0 + rowPitch + 4;
    for (let c = 0; c < rowsSrc[r].length; c++) {
      const cellSrc = rowsSrc[r][c];
      if (isNoiseText(cellSrc)) continue;
      gtCellTotal++;
      const cx0 = colXs[c] - 5;
      const cx1 = colXs[c] + colWidths[c] + 3;
      let hitBlock = null;
      for (const b of tableBlocks) {
        const bx = b.box.x + b.box.w * 0.5;
        const by = b.box.y + b.box.h * 0.5;
        if (bx < cx0 || bx > cx1 || by < ry0 || by > ry1) continue;
        const f1 = computeTokenF1(b.text, cellSrc).f1;
        if (f1 >= 0.80 && b.box.w <= colWidths[c] * 1.25 && b.box.h <= rowPitch * 1.45) {
          hitBlock = b;
          break;
        }
      }
      if (hitBlock) {
        isolatedHits++;
        matchedCellBlocks.push({ r, c, block: hitBlock });
      }
    }
  }
  const cellRecall = gtCellTotal > 0 ? isolatedHits / gtCellTotal : 1;
  const cellPrec = tableBlocks.length > 0 ? Math.min(1, isolatedHits / tableBlocks.length) : 0;
  const extractCellF1 = (cellRecall + cellPrec) > 0 ? (2 * cellRecall * cellPrec) / (cellRecall + cellPrec) : 0;

  let expGridHits = 0;
  const fullGridTotal = rowsSrc.length * rowsSrc[0].length;
  for (let r = 0; r < rowsTr.length; r++) {
    const ry0 = tableTop + r * rowPitch - 4;
    const ry1 = ry0 + rowPitch + 5;
    for (let c = 0; c < rowsTr[r].length; c++) {
      const cx0 = colXs[c] - 4;
      const cx1 = colXs[c] + colWidths[c] + 4;
      const slotText = visibleExpItems
        .filter((it) => {
          const ix = it.x + it.w * 0.5;
          const iy = it.y + it.h * 0.5;
          return ix >= cx0 && ix <= cx1 && iy >= ry0 && iy <= ry1;
        })
        .map((it) => it.str)
        .join(' ');
      if (computeTokenF1(slotText, rowsTr[r][c]).recall >= 0.75) {
        expGridHits++;
      }
    }
  }
  const gridRecall = fullGridTotal > 0 ? expGridHits / fullGridTotal : 1;

  let alignOk = 0;
  let alignTotal = 0;
  for (let i = 0; i < matchedCellBlocks.length; i++) {
    for (let j = i + 1; j < matchedCellBlocks.length; j++) {
      const a = matchedCellBlocks[i];
      const b = matchedCellBlocks[j];
      if (a.r === b.r) {
        alignTotal++;
        const cyA = a.block.box.y + a.block.box.h * 0.5;
        const cyB = b.block.box.y + b.block.box.h * 0.5;
        if (Math.abs(cyA - cyB) <= rowPitch * 0.45) alignOk++;
      } else if (a.c === b.c) {
        alignTotal++;
        if (Math.abs(a.block.box.x - b.block.box.x) <= colWidths[a.c] * 0.35) alignOk++;
      }
    }
  }
  const alignConsistency = alignTotal > 0 ? alignOk / alignTotal : 0;
  const tableStructureF1 = roundN(0.50 * extractCellF1 + 0.30 * gridRecall + 0.20 * alignConsistency, 4);

  const extractOrder = computeBlockReadingOrderKendallTau(blocks, gtSegments);
  const expOrder = computeBlockReadingOrderKendallTau(expReBlocks, gtSegments.map((s) => ({ id: s.id, text: s.tr })));
  const readingOrderKendallTau = roundN(0.60 * extractOrder.score + 0.40 * expOrder.score, 4);

  const extractF1 = computeTokenF1(blocks.map((b) => b.text).join(' '), gtSegments.map((s) => s.src).join(' '));
  const roundtripF1 = computeTokenF1(visibleExpItems.map((it) => it.str).join(' '), gtAllExportSegments.map((s) => s.tr).join(' '));
  const textRecallF1 = roundN(0.5 * extractF1.f1 + 0.5 * roundtripF1.f1, 4);

  const blockClean = computeBoxSetCleanRate(blocks.map((b) => b.box), pageW, pageH, 0.5);
  const coverClean = computeBoxSetCleanRate(coverRectsTopLeft, pageW, pageH, 1.0);
  const textClean = computeRenderedTextCleanRate(visibleExpItems, coverRectsTopLeft, pageW, pageH);
  const overlapFreeRate = roundN(0.40 * blockClean.rate + 0.30 * coverClean.rate + 0.30 * textClean.rate, 4);

  const wcag = computeWcagContrastMetrics(colorSamples);
  const compactness = computeExportCompactness(origBytes.byteLength, exportedBytes.byteLength, translatedCount);

  const metrics = {
    readingOrderKendallTau,
    textRecallF1,
    overlapFreeRate,
    tableStructureF1,
    wcagContrastMargin: roundN(wcag.score, 4),
    exportCompactness: roundN(compactness.score, 4),
  };

  return {
    id: 'dense-financial-table',
    name: 'Dense 7x10 Multi-Column Financial Table',
    compositeScore: computeWeightedComposite(metrics),
    metrics,
    exportBytes: {
      originalBytes: compactness.originalBytes,
      exportedBytes: compactness.exportedBytes,
      overheadBytes: compactness.overheadBytes,
      bytesPerBlock: compactness.bytesPerBlock,
      overheadRatio: compactness.overheadRatio,
    },
    diagnostics: {
      blockCount: blocks.length,
      tableBlockCount: tableBlocks.length,
      isolatedCells: isolatedHits,
      totalTranslatableCells: gtCellTotal,
      extractCellF1: roundN(extractCellF1, 4),
      exportGridRecall: roundN(gridRecall, 4),
      alignConsistency: roundN(alignConsistency, 4),
      extractKendallTau: extractOrder,
      exportKendallTau: expOrder,
      extractF1: roundN(extractF1.f1, 4),
      roundtripF1: roundN(roundtripF1.f1, 4),
      blockClean,
      coverClean,
      textClean,
      wcag,
    },
    latencyMs: roundN(performance.now() - t0, 2),
  };
}

async function evalBidiRtl() {
  const t0 = performance.now();
  const pageW = 595;
  const pageH = 842;

  const gtSegments = [
    {
      id: 'header',
      src: 'Chapter 4: Multilingual Latency Analysis (2026)',
      tr: 'الفصل 4: تحليل زمن الاستجابة متعدد اللغات (2026)',
    },
    {
      id: 'ar_p1',
      src: 'Browser-local translation keeps every document strictly private on device while achieving 14.5ms layout clustering under ISO-9001 guidelines [Ref 12].',
      tr: 'الترجمة المحلية تحافظ على خصوصية المستندات بالكامل وتصل إلى 14.5ms وفق معيار ISO-9001 [Ref 12].',
    },
    {
      id: 'ar_lig',
      src: 'Peaceful collaboration between local OCR workers and vector TrueType subsetters preserves crisp Arabic ligatures on page 42 of PDF reports.',
      tr: 'السلام والتعاون بين محرك القراءة والخطوط المدمجة يحفظ الصفحة 42 من PDF بوضوح تام.',
    },
    {
      id: 'he_p1',
      src: 'Section 3 summarizes Hebrew benchmark verification across 180 pages with 99.4% contrast compliance and zero network leakage [2026].',
      tr: 'פרק 3: אימות ביצועים בעברית על 180 עמודים עם 99.4% ניגודיות וללא דליפת רשת [2026].',
    },
    {
      id: 'he_p2',
      src: 'Embedded numeric citations such as RFC-8446 and version 2.4 remain strictly ordered inside bidirectional right-to-left paragraphs.',
      tr: 'ציטוטים מספריים כמו RFC-8446 וגרסה 2.4 נשמרים בסדר מדויק בתוך פסקאות דו כיווניות.',
    },
  ];

  const cps = [];
  for (let cp = 0x20; cp <= 0x7E; cp++) cps.push(cp);
  for (const s of gtSegments) {
    for (const ch of s.tr) {
      const cp = ch.codePointAt(0);
      if (cp !== 0x200C && cp !== 0x200D) cps.push(cp);
    }
  }
  const ttfMeta = buildSyntheticTtfWithMeta(cps, {
    hasComposite: true,
    unitsPerEm: 1000,
    postscriptName: 'SynthBidiRtl',
    extraGlyphs: [
      { name: 'lamAlefLig', advanceWidth: 700, compositeOf: [0x0644, 0x0627] },
    ],
  });
  const shaper = buildRtlShaper(ttfMeta);
  const parsedFont = parseTrueType(ttfMeta.bytes);

  const doc = await PDFDocument.create();
  sealDeterministicPdf(doc, 'Bidirectional RTL Arabic & Hebrew Prose');
  const page = doc.addPage([pageW, pageH]);
  const fBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fRoman = await doc.embedFont(StandardFonts.TimesRoman);

  const drawTop = (text, x, yTop, size, font) => {
    page.drawText(text, { x, y: pageH - yTop - size, size, font, color: rgb(0.08, 0.08, 0.1) });
  };

  drawTop('Chapter 4: Multilingual Latency Analysis (2026)', 54, 44, 14, fBold);

  drawTop('Browser-local translation keeps every document strictly private on device', 54, 108, 11, fRoman);
  drawTop('while achieving 14.5ms layout clustering under ISO-9001 guidelines [Ref 12].', 54, 124, 11, fRoman);

  drawTop('Peaceful collaboration between local OCR workers and vector TrueType', 54, 178, 11, fRoman);
  drawTop('subsetters preserves crisp Arabic ligatures on page 42 of PDF reports.', 54, 194, 11, fRoman);

  drawTop('Section 3 summarizes Hebrew benchmark verification across 180 pages', 54, 258, 11, fRoman);
  drawTop('with 99.4% contrast compliance and zero network leakage [2026].', 54, 274, 11, fRoman);

  drawTop('Embedded numeric citations such as RFC-8446 and version 2.4 remain', 54, 336, 11, fRoman);
  drawTop('strictly ordered inside bidirectional right-to-left paragraphs.', 54, 352, 11, fRoman);

  const origBytes = await doc.save({ useObjectStreams: false });
  const parsedSrc = await parsePdfWithPdfJs(origBytes);
  const srcPage = parsedSrc.pages[0];

  const extracted = extractDigitalBlocks(srcPage.textContent, srcPage.viewport);
  const blocks = harmonizeTiers(extracted.blocks);

  const imgW = pageW;
  const imgH = pageH;
  const cleanRgba = makeSolidRgba(imgW, imgH, [248, 243, 234]);
  paintRect(cleanRgba, imgW, imgH, { x: 0, y: 0, w: imgW, h: 78 }, [46, 68, 92]);
  paintRect(cleanRgba, imgW, imgH, { x: 42, y: 244, w: 510, h: 58 }, [176, 118, 72]);
  const rgba = new Uint8ClampedArray(cleanRgba);
  for (const b of blocks) {
    const isHdr = b.box.y < 74;
    const isWarmBand = b.box.y >= 244 && b.box.y <= 300;
    const ink = isHdr ? [250, 249, 245] : (isWarmBand ? [22, 18, 14] : [26, 24, 22]);
    paintStripes(rgba, imgW, imgH, { x: b.box.x + 2, y: b.box.y + 2, w: Math.max(4, b.box.w - 4), h: Math.max(4, b.box.h - 4) }, ink, 5, 1);
  }
  const colorSamples = attachSampledColors(blocks, rgba, imgW, imgH, pageW, pageH, cleanRgba);

  const { translatedCount } = translateMatchedBlocks(blocks, gtSegments, 'ترجمة');
  for (const b of blocks) {
    b.dir = 'rtl';
    b.align = 'right';
  }
  const pageMap = new Map([[1, blocks]]);
  const exportedBytes = await exportPdf(origBytes, pageMap, {
    mode: 'overlay',
    targetLang: 'ar',
    customFontBytes: ttfMeta.bytes,
    parsedFont,
    shaper,
  });

  const ops = await extractPdfPageOps(exportedBytes, 0);
  const coverRectsTopLeft = mergeTouchingSplitRects(
    ops.fillRects.map((r) => ({ x: r.x, y: pageH - r.y - r.h, w: r.w, h: r.h }))
  );
  const parsedExp = await parsePdfWithPdfJs(exportedBytes);
  const visibleExpItems = splitOverlayVisibleItems(srcPage.items, parsedExp.pages[0].items, coverRectsTopLeft);
  const expReBlocks = reextractVisibleReadingBlocks(visibleExpItems, parsedExp.pages[0]);

  const extractOrder = computeBlockReadingOrderKendallTau(blocks, gtSegments);
  const expOrder = computeBlockReadingOrderKendallTau(expReBlocks, gtSegments.map((s) => ({ id: s.id, text: s.tr })));
  const readingOrderKendallTau = roundN(0.60 * extractOrder.score + 0.40 * expOrder.score, 4);

  const extractF1 = computeTokenF1(blocks.map((b) => b.text).join(' '), gtSegments.map((s) => s.src).join(' '));
  const roundtripF1 = computeTokenF1(visibleExpItems.map((it) => it.str).join(' '), gtSegments.map((s) => s.tr).join(' '));
  const textRecallF1 = roundN(0.5 * extractF1.f1 + 0.5 * roundtripF1.f1, 4);

  const blockClean = computeBoxSetCleanRate(blocks.map((b) => b.box), pageW, pageH, 0.5);
  const coverClean = computeBoxSetCleanRate(coverRectsTopLeft, pageW, pageH, 1.0);
  const textClean = computeRenderedTextCleanRate(visibleExpItems, coverRectsTopLeft, pageW, pageH);
  const overlapFreeRate = roundN(0.40 * blockClean.rate + 0.30 * coverClean.rate + 0.30 * textClean.rate, 4);

  const wcag = computeWcagContrastMetrics(colorSamples);
  const compactness = computeExportCompactness(origBytes.byteLength, exportedBytes.byteLength, translatedCount);

  const metrics = {
    readingOrderKendallTau,
    textRecallF1,
    overlapFreeRate,
    tableStructureF1: null,
    wcagContrastMargin: roundN(wcag.score, 4),
    exportCompactness: roundN(compactness.score, 4),
  };

  return {
    id: 'bidi-rtl-arabic-hebrew',
    name: 'Bidirectional RTL Arabic/Hebrew (Subset TTF)',
    compositeScore: computeWeightedComposite(metrics),
    metrics,
    exportBytes: {
      originalBytes: compactness.originalBytes,
      exportedBytes: compactness.exportedBytes,
      overheadBytes: compactness.overheadBytes,
      bytesPerBlock: compactness.bytesPerBlock,
      overheadRatio: compactness.overheadRatio,
    },
    diagnostics: {
      blockCount: blocks.length,
      translatedCount,
      usedActualText: ops.raw.includes('ActualText'),
      imageFallbackOps: ops.imageDoOps,
      extractKendallTau: extractOrder,
      exportKendallTau: expOrder,
      extractF1: roundN(extractF1.f1, 4),
      roundtripF1: roundN(roundtripF1.f1, 4),
      blockClean,
      coverClean,
      textClean,
      wcag,
    },
    latencyMs: roundN(performance.now() - t0, 2),
  };
}

async function evalVerticalCjk() {
  const t0 = performance.now();
  const pageW = 595;
  const pageH = 842;

  const gtSegments = [
    {
      id: 'col_title',
      src: '『静かな図書館の記憶』',
      tr: 'Memories of the Quiet Library',
    },
    {
      id: 'col_p1',
      src: '「春の風が古い書架を吹き抜ける。」窓辺の机には万年筆と手帳が置かれていた。',
      tr: 'Spring wind sweeps past the old bookshelves. A fountain pen and notebook rested on the desk by the window.',
    },
    {
      id: 'col_p2',
      src: 'ページをめくる音だけが午後の静寂に響き、遠くから時計台の鐘が三度鳴った！',
      tr: 'Only the sound of turning pages echoed in the afternoon silence, and the clock tower bell chimed three times from afar.',
    },
    {
      id: 'col_p3',
      src: '（二〇二六年・初版）索引と注釈は巻末に収録されている。',
      tr: 'First edition 2026. The index and annotations are included at the back of the volume.',
    },
  ];

  const cjkCps = [];
  for (let cp = 0x20; cp <= 0x7E; cp++) cjkCps.push(cp);
  for (const s of gtSegments) {
    for (const ch of s.src) cjkCps.push(ch.codePointAt(0));
  }
  const cjkTtf = buildSyntheticTtf(cjkCps, { postscriptName: 'MinchoVertical' });

  const doc = await PDFDocument.create();
  sealDeterministicPdf(doc, 'Vertical CJK Right-to-Left Columns');
  const page = doc.addPage([pageW, pageH]);
  const fCjk = await embedSubsetTrueType(doc, cjkTtf);
  const fSans = await doc.embedFont(StandardFonts.Helvetica);

  page.drawText('DRAFT WATERMARK', { x: 24, y: 380, size: 10, font: fSans, rotate: degrees(90), color: rgb(0.5, 0.5, 0.5) });

  const drawVerticalCol = (str, x, yTopStart, size, pitch) => {
    const chars = [...str];
    for (let i = 0; i < chars.length; i++) {
      const yTop = yTopStart + i * pitch;
      page.drawText(chars[i], { x, y: pageH - yTop - size, size, font: fCjk, color: rgb(0.1, 0.1, 0.12) });
    }
  };

  drawVerticalCol('『静かな図書館の記憶』', 514, 90, 16, 18);

  drawVerticalCol('「春の風が古い書架を吹き抜ける。」', 442, 108, 13.5, 15.5);
  drawVerticalCol('窓辺の机には万年筆と手帳が置かれていた。', 418, 108, 13.5, 15.5);

  drawVerticalCol('ページをめくる音だけが午後の静寂に響き、', 332, 108, 13.5, 15.5);
  drawVerticalCol('遠くから時計台の鐘が三度鳴った！', 308, 108, 13.5, 15.5);

  drawVerticalCol('（二〇二六年・初版）索引と注釈は', 222, 108, 12.5, 14.5);
  drawVerticalCol('巻末に収録されている。', 198, 108, 12.5, 14.5);

  const origBytes = await doc.save({ useObjectStreams: false });
  const parsedSrc = await parsePdfWithPdfJs(origBytes);
  const srcPage = parsedSrc.pages[0];

  const extracted = extractDigitalBlocks(srcPage.textContent, srcPage.viewport);
  const blocks = harmonizeTiers(extracted.blocks);

  const imgW = pageW;
  const imgH = pageH;
  const cleanRgba = makeSolidRgba(imgW, imgH, [242, 236, 222]);
  paintRect(cleanRgba, imgW, imgH, { x: 500, y: 76, w: 46, h: 240 }, [206, 194, 168]);
  const rgba = new Uint8ClampedArray(cleanRgba);
  for (const b of blocks) {
    paintStripes(rgba, imgW, imgH, { x: b.box.x + 2, y: b.box.y + 2, w: Math.max(4, b.box.w - 4), h: Math.max(4, b.box.h - 4) }, [26, 24, 22], 4, 1);
  }
  const colorSamples = attachSampledColors(blocks, rgba, imgW, imgH, pageW, pageH, cleanRgba);

  const { translatedCount } = translateMatchedBlocks(blocks, gtSegments, 'Translated');
  const pageMap = new Map([[1, blocks]]);
  const exportedBytes = await exportPdf(origBytes, pageMap, { mode: 'overlay', targetLang: 'en' });

  const ops = await extractPdfPageOps(exportedBytes, 0);
  const coverRectsTopLeft = mergeTouchingSplitRects(
    ops.fillRects.map((r) => ({ x: r.x, y: pageH - r.y - r.h, w: r.w, h: r.h }))
  );
  const parsedExp = await parsePdfWithPdfJs(exportedBytes);
  const visibleExpItems = splitOverlayVisibleItems(srcPage.items, parsedExp.pages[0].items, coverRectsTopLeft);

  const expVerticalBlocks = [];
  for (const r of coverRectsTopLeft) {
    const inside = visibleExpItems.filter((it) => {
      const cx = it.x + it.w * 0.5;
      const cy = it.y + it.h * 0.5;
      return cx >= r.x - 4 && cx <= r.x + r.w + 4 && cy >= r.y - 4 && cy <= r.y + r.h + 4;
    });
    if (inside.length) {
      expVerticalBlocks.push({ box: r, text: inside.map((it) => it.str).join(' ') });
    }
  }
  expVerticalBlocks.sort((a, b) => (b.box.x + b.box.w) - (a.box.x + a.box.w));

  const extractOrder = computeBlockReadingOrderKendallTau(blocks, gtSegments);
  const expOrder = computeBlockReadingOrderKendallTau(expVerticalBlocks, gtSegments.map((s) => ({ id: s.id, text: s.tr })));
  const readingOrderKendallTau = roundN(0.60 * extractOrder.score + 0.40 * expOrder.score, 4);

  const extractF1 = computeTokenF1(blocks.map((b) => b.text).join(' '), gtSegments.map((s) => s.src).join(' '));
  const roundtripF1 = computeTokenF1(visibleExpItems.map((it) => it.str).join(' '), gtSegments.map((s) => s.tr).join(' '));
  const textRecallF1 = roundN(0.5 * extractF1.f1 + 0.5 * roundtripF1.f1, 4);

  const blockClean = computeBoxSetCleanRate(blocks.map((b) => b.box), pageW, pageH, 0.5);
  const coverClean = computeBoxSetCleanRate(coverRectsTopLeft, pageW, pageH, 1.0);
  const textClean = computeRenderedTextCleanRate(visibleExpItems, coverRectsTopLeft, pageW, pageH);
  const overlapFreeRate = roundN(0.40 * blockClean.rate + 0.30 * coverClean.rate + 0.30 * textClean.rate, 4);

  const wcag = computeWcagContrastMetrics(colorSamples);
  const compactness = computeExportCompactness(origBytes.byteLength, exportedBytes.byteLength, translatedCount);

  const metrics = {
    readingOrderKendallTau,
    textRecallF1,
    overlapFreeRate,
    tableStructureF1: null,
    wcagContrastMargin: roundN(wcag.score, 4),
    exportCompactness: roundN(compactness.score, 4),
  };

  return {
    id: 'vertical-cjk-columns',
    name: 'Vertical CJK Right-to-Left Columns',
    compositeScore: computeWeightedComposite(metrics),
    metrics,
    exportBytes: {
      originalBytes: compactness.originalBytes,
      exportedBytes: compactness.exportedBytes,
      overheadBytes: compactness.overheadBytes,
      bytesPerBlock: compactness.bytesPerBlock,
      overheadRatio: compactness.overheadRatio,
    },
    diagnostics: {
      blockCount: blocks.length,
      verticalDetectedCount: blocks.filter((b) => b.writingMode === 'vertical-rl').length,
      translatedCount,
      extractKendallTau: extractOrder,
      exportKendallTau: expOrder,
      extractF1: roundN(extractF1.f1, 4),
      roundtripF1: roundN(roundtripF1.f1, 4),
      blockClean,
      coverClean,
      textClean,
      wcag,
    },
    latencyMs: roundN(performance.now() - t0, 2),
  };
}

async function evalBilingualSpread() {
  const t0 = performance.now();

  const pageSpecs = [
    {
      w: 595,
      h: 842,
      segments: [
        {
          id: 'p1_banner',
          src: 'BILINGUAL FIELD MANUAL — EDITION THREE',
          tr: '双語フィールドマニュアル — 第3版',
        },
        {
          id: 'p1_body1',
          src: 'Side-by-side bilingual spreads preserve original typography on the left page while rendering high-contrast translated paragraphs on the facing right page.',
          tr: '見開き対訳スプレッドは左ページに原文の組版を保持しつつ右ページに高コントラストな訳文を描画します。',
        },
        {
          id: 'p1_body2',
          src: 'Every vector TrueType font is subsetted locally in memory so exported archives remain compact and searchable across desktop and mobile viewers.',
          tr: 'すべてのTrueTypeフォントはローカルメモリ内でサブセット化され出力PDFは軽量かつ検索可能に保たれます。',
        },
      ],
    },
    {
      w: 612,
      h: 792,
      segments: [
        {
          id: 'p2_left',
          src: 'Column one describes optical calibration across Cyrillic and Greek terminology including alpha and sigma telemetry channels.',
          tr: '左列はキリル文字とギリシャ語用語の光学較正およびα・σ計測チャネルを説明します。',
        },
        {
          id: 'p2_right',
          src: 'Column two documents deterministic caching keys computed with SHA-256 content addressing for instant session recovery.',
          tr: '右列は即時セッション復元のためにSHA-256内容アドレス指定で計算される決定論的キャッシュ鍵を記述します。',
        },
      ],
    },
    {
      w: 792,
      h: 612,
      segments: [
        {
          id: 'p3_callout',
          src: 'QUALITY SUMMARY AND ARCHIVAL CHECKLIST',
          tr: '品質サマリーと保存チェックリスト',
        },
        {
          id: 'p3_summary',
          src: 'Confirm non-overlapping bounding boxes, WCAG AA contrast margins, and exact token recall before shipping translated volumes.',
          tr: '翻訳版を配布する前に重なりのない枠配置とWCAG AAコントラスト余白および語彙再現率を確認してください。',
        },
      ],
    },
  ];

  const cps = [];
  for (let cp = 0x20; cp <= 0x7E; cp++) cps.push(cp);
  for (const ps of pageSpecs) {
    for (const seg of ps.segments) {
      for (const ch of seg.tr) cps.push(ch.codePointAt(0));
    }
  }
  const customFontBytes = buildSyntheticTtf(cps, { hasComposite: true, postscriptName: 'SpreadUnicodeSans' });
  const parsedFont = parseTrueType(customFontBytes);

  const doc = await PDFDocument.create();
  sealDeterministicPdf(doc, 'Multi-Page Bilingual Spread');
  const fBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const fRoman = await doc.embedFont(StandardFonts.TimesRoman);

  const p1 = doc.addPage([595, 842]);
  const d1 = (text, x, yTop, size, font) => p1.drawText(text, { x, y: 842 - yTop - size, size, font, color: rgb(0.08, 0.08, 0.1) });
  d1('BILINGUAL FIELD MANUAL — EDITION THREE', 54, 44, 13, fBold);
  d1('Side-by-side bilingual spreads preserve original typography on the left', 54, 118, 11, fRoman);
  d1('page while rendering high-contrast translated paragraphs on the facing', 54, 134, 11, fRoman);
  d1('right page.', 54, 150, 11, fRoman);
  d1('Every vector TrueType font is subsetted locally in memory so exported', 54, 210, 11, fRoman);
  d1('archives remain compact and searchable across desktop and mobile viewers.', 54, 226, 11, fRoman);

  const p2 = doc.addPage([612, 792]);
  const d2 = (text, x, yTop, size, font) => p2.drawText(text, { x, y: 792 - yTop - size, size, font, color: rgb(0.08, 0.08, 0.1) });
  d2('Column one describes optical calibration', 48, 96, 10.5, fRoman);
  d2('across Cyrillic and Greek terminology', 48, 111, 10.5, fRoman);
  d2('including alpha and sigma telemetry channels.', 48, 126, 10.5, fRoman);
  d2('Column two documents deterministic caching', 324, 96, 10.5, fRoman);
  d2('keys computed with SHA-256 content', 324, 111, 10.5, fRoman);
  d2('addressing for instant session recovery.', 324, 126, 10.5, fRoman);

  const p3 = doc.addPage([792, 612]);
  const d3 = (text, x, yTop, size, font) => p3.drawText(text, { x, y: 612 - yTop - size, size, font, color: rgb(0.08, 0.08, 0.1) });
  d3('QUALITY SUMMARY AND ARCHIVAL CHECKLIST', 64, 58, 13, fBold);
  d3('Confirm non-overlapping bounding boxes, WCAG AA contrast margins,', 64, 122, 11, fRoman);
  d3('and exact token recall before shipping translated volumes.', 64, 138, 11, fRoman);

  const origBytes = await doc.save({ useObjectStreams: false });
  const parsedSrc = await parsePdfWithPdfJs(origBytes);

  const pageMap = new Map();
  const allBlocks = [];
  const allColorSamples = [];
  const allGtSegments = [];
  let totalTranslated = 0;

  for (let i = 0; i < pageSpecs.length; i++) {
    const spec = pageSpecs[i];
    const srcPage = parsedSrc.pages[i];
    const extracted = extractDigitalBlocks(srcPage.textContent, srcPage.viewport);
    const blocks = harmonizeTiers(extracted.blocks);

    const cleanRgba = makeSolidRgba(spec.w, spec.h, [246, 243, 236]);
    if (i === 0) paintRect(cleanRgba, spec.w, spec.h, { x: 0, y: 0, w: spec.w, h: 78 }, [42, 64, 88]);
    if (i === 2) paintRect(cleanRgba, spec.w, spec.h, { x: 52, y: 44, w: 660, h: 42 }, [62, 92, 118]);
    const rgba = new Uint8ClampedArray(cleanRgba);
    for (const b of blocks) {
      const dark = (i === 0 && b.box.y < 76) || (i === 2 && b.box.y < 84);
      paintStripes(rgba, spec.w, spec.h, { x: b.box.x + 2, y: b.box.y + 2, w: Math.max(4, b.box.w - 4), h: Math.max(4, b.box.h - 4) }, dark ? [248, 248, 244] : [24, 24, 28], 5, 1);
    }
    const samples = attachSampledColors(blocks, rgba, spec.w, spec.h, spec.w, spec.h, cleanRgba);
    for (const s of samples) allColorSamples.push(s);

    const { translatedCount } = translateMatchedBlocks(blocks, spec.segments, '翻訳');
    totalTranslated += translatedCount;
    pageMap.set(i + 1, blocks);
    for (const b of blocks) allBlocks.push({ pageIdx: i, w: spec.w, h: spec.h, block: b });
    for (const seg of spec.segments) allGtSegments.push(seg);
  }

  const exportedBytes = await exportPdf(origBytes, pageMap, {
    mode: 'spread',
    customFontBytes,
    parsedFont,
    targetLang: 'ja',
  });

  const parsedExp = await parsePdfWithPdfJs(exportedBytes);
  let leftSrcTextAll = '';
  let rightExpTextAll = '';
  const rightReBlocksAll = [];
  let blockCleanSum = 0;
  let coverCleanSum = 0;
  let textCleanSum = 0;
  let spreadDimOk = 0;

  for (let i = 0; i < pageSpecs.length; i++) {
    const spec = pageSpecs[i];
    const expPage = parsedExp.pages[i];
    if (Math.abs(expPage.width - spec.w * 2) <= 1 && Math.abs(expPage.height - spec.h) <= 1) {
      spreadDimOk++;
    }
    const leftItems = expPage.items.filter((it) => it.x < spec.w - 1);
    const rightRawItems = expPage.items.filter((it) => it.x >= spec.w - 1);
    const ops = await extractPdfPageOps(exportedBytes, i);
    const coverRectsRight = mergeTouchingSplitRects(
      ops.fillRects.map((r) => ({ x: r.x, y: spec.h - r.y - r.h, w: r.w, h: r.h }))
    );
    const shiftedSrcItems = parsedSrc.pages[i].items.map((it) => ({ ...it, x: it.x + spec.w }));
    const visibleRight = splitOverlayVisibleItems(shiftedSrcItems, rightRawItems, coverRectsRight);
    const rightReBlocks = reextractVisibleReadingBlocks(visibleRight, expPage);
    for (const rb of rightReBlocks) rightReBlocksAll.push(rb);

    leftSrcTextAll += ' ' + leftItems.map((it) => it.str).join(' ');
    rightExpTextAll += ' ' + visibleRight.map((it) => it.str).join(' ');

    const pageBlocks = pageMap.get(i + 1) || [];
    blockCleanSum += computeBoxSetCleanRate(pageBlocks.map((b) => b.box), spec.w, spec.h, 0.5).rate;
    coverCleanSum += computeBoxSetCleanRate(coverRectsRight, spec.w * 2, spec.h, 1.0).rate;
    textCleanSum += computeRenderedTextCleanRate(visibleRight, coverRectsRight, spec.w * 2, spec.h, spec.w).rate;
  }

  const extractOrder = computeBlockReadingOrderKendallTau(allBlocks.map((x) => x.block), allGtSegments);
  const expOrder = computeBlockReadingOrderKendallTau(rightReBlocksAll, allGtSegments.map((s) => ({ id: s.id, text: s.tr })));
  const readingOrderKendallTau = roundN(0.60 * extractOrder.score + 0.40 * expOrder.score, 4);

  const gtSrcAll = allGtSegments.map((s) => s.src).join(' ');
  const gtTrAll = allGtSegments.map((s) => s.tr).join(' ');
  const extractF1 = computeTokenF1(allBlocks.map((x) => x.block.text).join(' '), gtSrcAll);
  const leftF1 = computeTokenF1(leftSrcTextAll, gtSrcAll);
  const rightF1 = computeTokenF1(rightExpTextAll, gtTrAll);
  const textRecallF1 = roundN(0.35 * extractF1.f1 + 0.25 * leftF1.f1 + 0.40 * rightF1.f1, 4);

  const overlapFreeRate = roundN(
    (0.40 * (blockCleanSum / pageSpecs.length)) +
    (0.30 * (coverCleanSum / pageSpecs.length)) +
    (0.30 * (textCleanSum / pageSpecs.length)),
    4
  );
  const wcag = computeWcagContrastMetrics(allColorSamples);
  const compactness = computeExportCompactness(origBytes.byteLength, exportedBytes.byteLength, totalTranslated, { isSpread: true });

  const metrics = {
    readingOrderKendallTau,
    textRecallF1,
    overlapFreeRate,
    tableStructureF1: null,
    wcagContrastMargin: roundN(wcag.score, 4),
    exportCompactness: roundN(compactness.score, 4),
  };

  return {
    id: 'bilingual-spread-multipage',
    name: 'Multi-Page Bilingual Spread (Subset TTF)',
    compositeScore: computeWeightedComposite(metrics),
    metrics,
    exportBytes: {
      originalBytes: compactness.originalBytes,
      exportedBytes: compactness.exportedBytes,
      overheadBytes: compactness.overheadBytes,
      bytesPerBlock: compactness.bytesPerBlock,
      overheadRatio: compactness.overheadRatio,
    },
    diagnostics: {
      pageCount: pageSpecs.length,
      spreadDimOkCount: spreadDimOk,
      blockCount: allBlocks.length,
      translatedCount: totalTranslated,
      extractKendallTau: extractOrder,
      exportKendallTau: expOrder,
      extractF1: roundN(extractF1.f1, 4),
      spreadLeftF1: roundN(leftF1.f1, 4),
      spreadRightF1: roundN(rightF1.f1, 4),
      wcag,
    },
    latencyMs: roundN(performance.now() - t0, 2),
  };
}

export const ARCHETYPE_RUNNERS = Object.freeze([
  ['arxiv-2col-paper', evalArxivPaper],
  ['scanned-2col-book', evalScannedBook],
  ['dense-financial-table', evalFinancialTable],
  ['bidi-rtl-arabic-hebrew', evalBidiRtl],
  ['vertical-cjk-columns', evalVerticalCjk],
  ['bilingual-spread-multipage', evalBilingualSpread],
]);

export async function runQualityEval(opts = {}) {
  const onlySet = Array.isArray(opts.only) && opts.only.length > 0 ? new Set(opts.only) : null;
  const tStart = performance.now();
  const perDoc = {};
  const perDocLatency = {};
  const docsList = [];

  for (const [id, fn] of ARCHETYPE_RUNNERS) {
    if (onlySet && !onlySet.has(id)) continue;
    const res = await fn();
    invariant(res && res.id === id, `archetype runner returned invalid id for ${id}`);
    perDoc[id] = {
      name: res.name,
      compositeScore: res.compositeScore,
      metrics: res.metrics,
      exportBytes: res.exportBytes,
      diagnostics: res.diagnostics,
    };
    perDocLatency[id] = res.latencyMs;
    docsList.push(res);
  }

  invariant(docsList.length > 0, 'runQualityEval executed zero archetypes');

  const aggMetrics = {};
  for (const key of METRIC_KEYS) {
    let sum = 0;
    let cnt = 0;
    for (const d of docsList) {
      const v = d.metrics[key];
      if (typeof v === 'number' && Number.isFinite(v)) {
        sum += v;
        cnt++;
      }
    }
    aggMetrics[key] = cnt > 0 ? roundN(sum / cnt, 4) : null;
  }

  const compositeScore = computeWeightedComposite(aggMetrics);
  const totalOriginalBytes = docsList.reduce((s, d) => s + (d.exportBytes?.originalBytes || 0), 0);
  const totalExportedBytes = docsList.reduce((s, d) => s + (d.exportBytes?.exportedBytes || 0), 0);
  const totalOverheadBytes = Math.max(0, totalExportedBytes - totalOriginalBytes);
  const totalLatencyMs = roundN(performance.now() - tStart, 2);
  const mem = process.memoryUsage();

  return {
    schemaVersion: 1,
    kind: 'quality',
    compositeScore,
    maxScore: 1000,
    weights: METRIC_WEIGHTS,
    metrics: aggMetrics,
    perDoc,
    exportBytes: {
      totalOriginalBytes,
      totalExportedBytes,
      totalOverheadBytes,
      overheadRatio: roundN(totalExportedBytes / Math.max(1, totalOriginalBytes), 3),
    },
    latencyMs: {
      total: totalLatencyMs,
      perDoc: perDocLatency,
    },
    heapUsedBytes: mem.heapUsed,
    rssBytes: mem.rss,
  };
}

export function compareQualityReports(current, baseline, { tolerance = 1e-6 } = {}) {
  invariant(current && typeof current === 'object', 'compareQualityReports requires current report');
  invariant(baseline && typeof baseline === 'object', 'compareQualityReports requires baseline report');

  const compositeDelta = roundN((current.compositeScore || 0) - (baseline.compositeScore || 0), 2);
  const regressions = [];
  const gains = [];
  const missing = [];
  const metricDiffs = {};

  if (compositeDelta < -tolerance) {
    regressions.push({
      scope: 'composite',
      metric: 'compositeScore',
      baseline: baseline.compositeScore,
      current: current.compositeScore,
      delta: compositeDelta,
    });
  } else if (compositeDelta > tolerance) {
    gains.push({
      scope: 'composite',
      metric: 'compositeScore',
      baseline: baseline.compositeScore,
      current: current.compositeScore,
      delta: compositeDelta,
    });
  }

  const baseMetrics = baseline.metrics || {};
  const curMetrics = current.metrics || {};
  const allMetricKeys = [...new Set([...Object.keys(baseMetrics), ...Object.keys(curMetrics)])].sort(cmpCodeUnits);
  for (const k of allMetricKeys) {
    const bv = baseMetrics[k];
    const cv = curMetrics[k];
    if (typeof bv === 'number' && typeof cv !== 'number') {
      missing.push({ scope: 'metric', metric: k, baseline: bv });
      continue;
    }
    if (typeof bv === 'number' && typeof cv === 'number') {
      const delta = roundN(cv - bv, 4);
      metricDiffs[k] = { baseline: bv, current: cv, delta };
      if (delta < -tolerance) {
        regressions.push({ scope: 'metric', metric: k, baseline: bv, current: cv, delta });
      } else if (delta > tolerance) {
        gains.push({ scope: 'metric', metric: k, baseline: bv, current: cv, delta });
      }
    }
  }

  const baseDocs = baseline.perDoc || {};
  const curDocs = current.perDoc || {};
  const perDocDiffs = {};
  const allDocIds = [...new Set([...Object.keys(baseDocs), ...Object.keys(curDocs)])].sort(cmpCodeUnits);
  for (const id of allDocIds) {
    const bd = baseDocs[id];
    const cd = curDocs[id];
    if (bd && !cd) {
      missing.push({ scope: 'perDoc', docId: id, baseline: bd.compositeScore });
      continue;
    }
    if (!bd || !cd) continue;
    const docCompositeDelta = roundN((cd.compositeScore || 0) - (bd.compositeScore || 0), 2);
    const subDiffs = {};
    if (docCompositeDelta < -tolerance) {
      regressions.push({
        scope: 'perDoc',
        docId: id,
        metric: 'compositeScore',
        baseline: bd.compositeScore,
        current: cd.compositeScore,
        delta: docCompositeDelta,
      });
    } else if (docCompositeDelta > tolerance) {
      gains.push({
        scope: 'perDoc',
        docId: id,
        metric: 'compositeScore',
        baseline: bd.compositeScore,
        current: cd.compositeScore,
        delta: docCompositeDelta,
      });
    }
    for (const k of METRIC_KEYS) {
      const bv = bd.metrics?.[k];
      const cv = cd.metrics?.[k];
      if (typeof bv === 'number' && typeof cv !== 'number') {
        missing.push({ scope: 'perDoc', docId: id, metric: k, baseline: bv });
      } else if (typeof bv === 'number' && typeof cv === 'number') {
        const d = roundN(cv - bv, 4);
        subDiffs[k] = { baseline: bv, current: cv, delta: d };
        if (d < -tolerance) {
          regressions.push({ scope: 'perDoc', docId: id, metric: k, baseline: bv, current: cv, delta: d });
        } else if (d > tolerance) {
          gains.push({ scope: 'perDoc', docId: id, metric: k, baseline: bv, current: cv, delta: d });
        }
      }
    }
    perDocDiffs[id] = {
      baselineComposite: bd.compositeScore,
      currentComposite: cd.compositeScore,
      delta: docCompositeDelta,
      metrics: subDiffs,
    };
  }

  const baseLat = Number(baseline.latencyMs?.total) || 0;
  const curLat = Number(current.latencyMs?.total) || 0;
  const latencyDiff = baseLat > 0
    ? {
      baselineMs: baseLat,
      currentMs: curLat,
      deltaMs: roundN(curLat - baseLat, 2),
      deltaPct: roundN(((curLat - baseLat) / Math.max(0.01, baseLat)) * 100, 1),
      speedupX: roundN(baseLat / Math.max(0.01, curLat), 2),
    }
    : null;

  return {
    baselineComposite: baseline.compositeScore ?? 0,
    currentComposite: current.compositeScore ?? 0,
    compositeDelta,
    regressed: regressions.length > 0 || missing.length > 0,
    metricDiffs,
    perDocDiffs,
    gains,
    regressions,
    missing,
    latencyDiff,
  };
}

function padRight(s, n) {
  const str = String(s);
  return str.length >= n ? str : str + ' '.repeat(n - str.length);
}

function padLeft(s, n) {
  const str = String(s);
  return str.length >= n ? str : ' '.repeat(n - str.length) + str;
}

function fmtSigned(v, digits = 4) {
  const s = Number(v).toFixed(digits);
  return v > 0 ? `+${s}` : s;
}

function formatHumanReport(report, comparison = null) {
  const lines = [];
  lines.push('pdf-translator-web — Un-Saturated Real-PDF Quality Eval');
  lines.push('====================================================================================================');
  lines.push(`${padRight('Dimension', 28)} ${padLeft('Score', 8)} ${padLeft('Weight', 8)} ${padLeft('Contrib', 10)}`);
  lines.push('----------------------------------------------------------------------------------------------------');
  for (const k of METRIC_KEYS) {
    const v = report.metrics[k];
    const w = METRIC_WEIGHTS[k];
    const valStr = typeof v === 'number' ? v.toFixed(4) : '   n/a';
    const contrib = typeof v === 'number' ? (v * w * 1000).toFixed(2) : '  n/a';
    lines.push(`${padRight(k, 28)} ${padLeft(valStr, 8)} ${padLeft(`${(w * 100).toFixed(0)}%`, 8)} ${padLeft(contrib, 10)}`);
  }
  lines.push('----------------------------------------------------------------------------------------------------');
  lines.push(`${padRight('COMPOSITE QUALITY', 28)} ${padLeft(`${report.compositeScore.toFixed(2)} / ${report.maxScore.toFixed(1)}`, 28)}  (headroom: ${(report.maxScore - report.compositeScore).toFixed(2)} pts)`);
  lines.push('');

  lines.push('Per-Archetype Breakdown:');
  lines.push(`${padRight('Archetype', 28)} ${padLeft('Score', 8)} ${padLeft('Order', 7)} ${padLeft('RecF1', 7)} ${padLeft('Ovlp', 7)} ${padLeft('TblF1', 7)} ${padLeft('WCAG', 7)} ${padLeft('Cmpct', 7)} ${padLeft('ExpKB', 8)} ${padLeft('ms', 7)}`);
  lines.push('----------------------------------------------------------------------------------------------------');
  for (const [id, d] of Object.entries(report.perDoc)) {
    const m = d.metrics;
    const fmtM = (x) => (typeof x === 'number' ? x.toFixed(3) : '  n/a');
    const kb = ((d.exportBytes?.exportedBytes || 0) / 1024).toFixed(1);
    const ms = (report.latencyMs?.perDoc?.[id] ?? 0).toFixed(1);
    lines.push(
      `${padRight(id, 28)} ${padLeft(d.compositeScore.toFixed(2), 8)} ${padLeft(fmtM(m.readingOrderKendallTau), 7)} ${padLeft(fmtM(m.textRecallF1), 7)} ${padLeft(fmtM(m.overlapFreeRate), 7)} ${padLeft(fmtM(m.tableStructureF1), 7)} ${padLeft(fmtM(m.wcagContrastMargin), 7)} ${padLeft(fmtM(m.exportCompactness), 7)} ${padLeft(`${kb}K`, 8)} ${padLeft(ms, 7)}`
    );
  }
  lines.push('');

  if (comparison) {
    lines.push('Baseline Comparison:');
    lines.push(`  Composite: ${comparison.baselineComposite.toFixed(2)} -> ${comparison.currentComposite.toFixed(2)} (${fmtSigned(comparison.compositeDelta, 2)})`);
    for (const [k, d] of Object.entries(comparison.metricDiffs)) {
      lines.push(`  ${padRight(k, 26)} ${d.baseline.toFixed(4)} -> ${d.current.toFixed(4)} (${fmtSigned(d.delta, 4)})`);
    }
    if (comparison.regressions.length) {
      lines.push(`  REGRESSIONS (${comparison.regressions.length}):`);
      for (const r of comparison.regressions) {
        const label = r.docId ? `${r.docId}.${r.metric}` : r.metric;
        lines.push(`    [REGRESSED] ${label}: ${r.baseline} -> ${r.current} (${fmtSigned(r.delta, 4)})`);
      }
    }
    if (comparison.missing.length) {
      lines.push(`  MISSING (${comparison.missing.length}):`);
      for (const m of comparison.missing) {
        lines.push(`    [MISSING] ${m.docId || m.metric}`);
      }
    }
    if (comparison.latencyDiff) {
      const ld = comparison.latencyDiff;
      lines.push(`  Latency (non-scoring): ${ld.baselineMs.toFixed(2)}ms -> ${ld.currentMs.toFixed(2)}ms (${ld.deltaPct > 0 ? '+' : ''}${ld.deltaPct.toFixed(1)}%, ${ld.speedupX.toFixed(2)}x)`);
    }
    lines.push('');
  }

  lines.push(`Telemetry (non-scoring): latency=${report.latencyMs.total.toFixed(2)}ms | heap=${(report.heapUsedBytes / 1048576).toFixed(1)}MB | rss=${(report.rssBytes / 1048576).toFixed(1)}MB | overhead=${(report.exportBytes.totalOverheadBytes / 1024).toFixed(1)}KB`);
  lines.push(`QUALITY SCORE: ${report.compositeScore.toFixed(2)} / ${report.maxScore.toFixed(1)}`);
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = { json: false, history: null, writeBaseline: null, compare: null, only: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--history') {
      if (!argv[i + 1]) throw new Error('--history requires a <path.jsonl> path');
      opts.history = argv[++i];
    } else if (a === '--write-baseline') {
      if (!argv[i + 1]) throw new Error('--write-baseline requires a <path> output');
      opts.writeBaseline = argv[++i];
    } else if (a === '--compare') {
      if (!argv[i + 1]) throw new Error('--compare requires a <baseline.json> path');
      opts.compare = argv[++i];
    } else if (a === '--only') {
      if (!argv[i + 1]) throw new Error('--only requires comma-separated archetype IDs');
      opts.only = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

function printUsage() {
  console.log([
    'Usage: node eval/quality.mjs [options]',
    '',
    'Options:',
    '  --json                     Emit structured JSON quality report',
    '  --history <path.jsonl>     Append compact JSONL record compatible with scoreboard --history',
    '  --write-baseline <path>    Write JSON quality baseline snapshot to <path>',
    '  --compare <path>           Diff against baseline (exits 1 if composite or any metric regresses)',
    '  --only <id1,id2>           Run specific archetype(s) only',
    '  --help, -h                 Show this help',
  ].join('\n'));
}

async function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printUsage();
    process.exit(2);
  }
  if (opts.help) {
    printUsage();
    return;
  }

  const report = await runQualityEval({ only: opts.only });

  if (opts.writeBaseline) {
    const outPath = resolve(process.cwd(), opts.writeBaseline);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (opts.history) {
    const histPath = resolve(process.cwd(), opts.history);
    mkdirSync(dirname(histPath), { recursive: true });
    const compactPerDoc = {};
    for (const [id, d] of Object.entries(report.perDoc)) {
      compactPerDoc[id] = {
        compositeScore: d.compositeScore,
        metrics: d.metrics,
        exportBytes: d.exportBytes,
      };
    }
    const record = {
      ts: new Date().toISOString(),
      kind: 'quality',
      compositeScore: report.compositeScore,
      metrics: report.metrics,
      perDoc: compactPerDoc,
      exportBytes: report.exportBytes,
      latencyMs: report.latencyMs,
      heapUsedBytes: report.heapUsedBytes,
      rssBytes: report.rssBytes,
    };
    appendFileSync(histPath, `${JSON.stringify(record)}\n`, 'utf8');
  }

  let comparison = null;
  if (opts.compare) {
    const cmpPath = resolve(process.cwd(), opts.compare);
    if (!existsSync(cmpPath)) {
      console.error(`Error: baseline file not found: ${cmpPath}`);
      process.exit(2);
    }
    const baseline = JSON.parse(readFileSync(cmpPath, 'utf8'));
    comparison = compareQualityReports(report, baseline);
  }

  if (opts.json) {
    const payload = comparison ? { ...report, comparison } : report;
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(formatHumanReport(report, comparison));
    if (opts.writeBaseline) {
      console.log(`Baseline written to ${opts.writeBaseline}`);
    }
  }

  if (comparison?.regressed) {
    process.exit(1);
  }
}

if (resolve(process.argv[1] || '') === __filename) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
