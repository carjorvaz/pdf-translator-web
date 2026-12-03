#!/usr/bin/env node

import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { inflateSync } from 'node:zlib';

import { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFDict, PDFRawStream } from '../vendor/pdf-lib.esm.min.js';
import * as layoutMod from '../layout.js';
const {
  extractDigitalBlocks, groupOcrItems, measureTypography, harmonizeTiers,
  harmonizeBlockWeights, computeSafeSlack, coordinateTierSizes, dehyphenate, isNoiseText,
  mulTransform,
} = layoutMod;
import * as backgroundMod from '../background.js';
const {
  sampleBlockColors, sampleInkAndWeight, contrastRatio,
} = backgroundMod;
import * as promptMod from '../prompt.js';
const {
  LOCAL_MODEL, isNonLatinLang, langInfo, normText, parseGlossary, lookupGlossaryExact,
  glossaryNoteFor, buildSystemPrompt, estimateMaxTokens, buildTranslateGemmaMessages,
  isRefusal, cleanOutput, aggregateShardProgress,
} = promptMod;
import * as translatorMod from '../translator.js';
const {
  runConcurrentPool, translateText, cancelActive, providerCacheId,
} = translatorMod;
import * as exportMod from '../export.js';
const { exportPdf, winAnsi } = exportMod;
const truetypeMod = await import('../truetype.js').catch(() => null);
const ocrMod = await import('../ocr.js').catch(() => null);
const cacheMod = await import('../cache.js').catch(() => null);

import {
  VirtualClock, topLeftViewport, rotated90Viewport,
  makeSolidRgba, paintRect, paintStripes, paintBorder,
  paintVerticalGradient, paintHorizontalGradient, paintBleedThroughNoise,
  paintScanNoise, paintCheckerboard, channelMaxDiff, rgbMae, sampleTrueLocalBg,
  MINIMAL_1X1_JPEG, makeSolidPng, buildVariedGeometryPdf, buildDenseMultiPagePdf, extractPdfPageOps,
  DEFAULT_PDF_OPS, buildOpList, makeFullPageImageOpLists,
  makeTable3x4Fixture, makeDenseFootnoteFixture, makeDropCapFixture, makeSkewedOcrScanFixture,
  buildSyntheticTtf, makeInvisibleOcrOpLists, makeRealBookLayoutFixtures,
  makeArxivTechnicalFixtures, makeVerticalCjkAndSpreadFixtures, makeRealBookColorFixtures,
  makeGlossaryMinerFixtures, buildExportRoundtripFixture,
  makePhase8ArxivFixtures, makePhase8RealBookOcrFixtures, makePhase8TallCoverColorFixture,
  makePhase8GlossaryOcrNoiseFixture, buildPhase8LabelSafetyFixture,
  makeHeronDeepScanFixture, buildComplexShapedFixture,
} from './corpus.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '..');

async function runCheck(label, max, fn) {
  try {
    const res = await fn();
    if (typeof res === 'boolean') {
      return { label, max, score: res ? max : 0, pass: res, detail: res ? '' : 'assertion failed' };
    }
    if (res && typeof res === 'object') {
      let score = Math.max(0, Math.min(max, Math.round(res.score ?? (res.pass ? max : 0))));
      const pass = res.pass !== undefined ? Boolean(res.pass) : score === max;
      if (!pass && max > 0 && score >= max) score = max - 1;
      return { label, max, score, pass, detail: String(res.detail || '') };
    }
    return { label, max, score: 0, pass: false, detail: 'invalid check return value' };
  } catch (err) {
    return { label, max, score: 0, pass: false, detail: `threw: ${err?.message || String(err)}` };
  }
}

async function runCase(id, name, max, checkDefs) {
  const checks = [];
  for (const [label, pts, fn] of checkDefs) {
    checks.push(await runCheck(label, pts, fn));
  }
  const declaredSum = checks.reduce((s, c) => s + c.max, 0);
  if (declaredSum !== max) {
    throw new Error(`Internal budget mismatch in case ${id}: checks sum to ${declaredSum}, expected ${max}`);
  }
  const score = checks.reduce((s, c) => s + c.score, 0);
  return { id, name, max, score, checks };
}

async function runCategory(id, name, max, runner, diagnostics) {
  const t0 = performance.now();
  const cases = await runner(diagnostics);
  const durationMs = +(performance.now() - t0).toFixed(2);
  const declaredSum = cases.reduce((s, c) => s + c.max, 0);
  if (declaredSum !== max) {
    throw new Error(`Internal budget mismatch in category ${id}: cases sum to ${declaredSum}, expected ${max}`);
  }
  const score = cases.reduce((s, c) => s + c.score, 0);
  diagnostics.timingsMs[id] = durationMs;
  return { id, name, max, score, cases };
}

async function withDeterministicTimers(fn) {
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  let now = 0;
  let seq = 0;
  let nextId = 1;
  const queue = [];
  const handles = new Map();

  globalThis.setTimeout = (cb, delay = 0, ...args) => {
    const id = nextId++;
    const ev = { at: now + Math.max(0, Number(delay) || 0), seq: ++seq, cb, args, cancelled: false };
    queue.push(ev);
    handles.set(id, ev);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    const ev = handles.get(id);
    if (ev) {
      handles.delete(id);
      ev.cancelled = true;
    }
  };

  const vclock = {
    get now() { return now; },
    pendingCount() {
      let count = 0;
      for (let i = 0; i < queue.length; i++) if (!queue[i].cancelled) count++;
      return count;
    },
    stepNext() {
      let bestIdx = -1;
      for (let i = 0; i < queue.length; i++) {
        const e = queue[i];
        if (e.cancelled) continue;
        if (bestIdx === -1 || e.at < queue[bestIdx].at || (e.at === queue[bestIdx].at && e.seq < queue[bestIdx].seq)) {
          bestIdx = i;
        }
      }
      if (bestIdx === -1) return false;
      const [ev] = queue.splice(bestIdx, 1);
      now = ev.at;
      if (typeof ev.cb === 'function') ev.cb(...ev.args);
      return true;
    },
    async flushMicrotasks(turns = 4) {
      for (let i = 0; i < turns; i++) await Promise.resolve();
    },
  };

  try {
    return await fn(vclock);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    globalThis.clearTimeout = realClearTimeout;
  }
}

function boxOverlapArea(a, b) {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.w, b.x + b.w);
  const y1 = Math.min(a.y + a.h, b.y + b.h);
  if (x1 <= x0 || y1 <= y0) return 0;
  return (x1 - x0) * (y1 - y0);
}

async function evalLayout() {
  const cases = [];

  cases.push(await runCase('layout.digital-multicolumn-symmetric', 'Symmetric 2-column digital layout + rotated filters', 10, (() => {
    const vp = topLeftViewport(612, 792);
    const tc = {
      items: [
        { str: 'SIDEBAR MARGIN HEAD', width: 120, transform: [0, 12, -12, 0, 18, 420] },
        { str: 'CONFIDENTIAL DRAFT', width: 240, transform: [28, 28, -28, 28, 120, 260] },
        { str: 'Experimental Analysis of Multi-Column Book Pagination', width: 460, transform: [15, 0, 0, 15, 76, 736] },
        { str: 'Left column paragraph one introduces', width: 215, transform: [10.5, 0, 0, 10.5, 54, 680] },
        { str: 'the primary empirical measurements', width: 210, transform: [10.5, 0, 0, 10.5, 54, 665] },
        { str: 'recorded across every sample.', width: 170, transform: [10.5, 0, 0, 10.5, 54, 650] },
        { str: 'Left column paragraph two follows', width: 210, transform: [10.5, 0, 0, 10.5, 54, 622] },
        { str: 'after a clear blank-line break', width: 205, transform: [10.5, 0, 0, 10.5, 54, 607] },
        { str: 'and ends much higher than right.', width: 185, transform: [10.5, 0, 0, 10.5, 54, 592] },
        { str: 'Right column begins at the same top', width: 218, transform: [10.5, 0, 0, 10.5, 332, 680] },
        { str: 'baseline and continues much deeper', width: 214, transform: [10.5, 0, 0, 10.5, 332, 665] },
        { str: 'down the page without colliding', width: 212, transform: [10.5, 0, 0, 10.5, 332, 650] },
        { str: 'into the shorter left column.', width: 180, transform: [10.5, 0, 0, 10.5, 332, 635] },
        { str: 'Right second paragraph extends well', width: 216, transform: [10.5, 0, 0, 10.5, 332, 605] },
        { str: 'below the left column finish line', width: 212, transform: [10.5, 0, 0, 10.5, 332, 590] },
        { str: 'so uneven column heights are tested', width: 216, transform: [10.5, 0, 0, 10.5, 332, 575] },
        { str: 'against full-width footer placement', width: 214, transform: [10.5, 0, 0, 10.5, 332, 560] },
        { str: 'without losing reading order.', width: 175, transform: [10.5, 0, 0, 10.5, 332, 545] },
        { str: 'Footnote spanning both columns at the bottom of the US Letter page.', width: 470, transform: [9, 0, 0, 9, 54, 480] },
      ],
    };
    const res = extractDigitalBlocks(tc, vp);
    const texts = res.blocks.map((b) => b.text);
    return [
      ['detects digital text layer', 2, () => res.isDigital === true],
      ['drops 90-deg sidebar and 45-deg diagonal watermark', 2, () => {
        const leaked = texts.filter((t) => /SIDEBAR|CONFIDENTIAL/i.test(t));
        return { pass: leaked.length === 0, detail: leaked.length ? `leaked: ${leaked.join('; ')}` : '' };
      }],
      ['never merges left and right column lines into one block', 2, () => {
        const merged = res.blocks.filter((b) => /Left column/.test(b.text) && /Right/.test(b.text));
        return { pass: merged.length === 0, detail: merged.length ? `merged columns in ${merged.length} block(s)` : '' };
      }],
      ['preserves top -> left col -> right col -> bottom footnote reading order', 2, () => {
        const iTop = texts.findIndex((t) => /Experimental Analysis/.test(t));
        const iL1 = texts.findIndex((t) => /Left column paragraph one/.test(t));
        const iL2 = texts.findIndex((t) => /Left column paragraph two/.test(t));
        const iR1 = texts.findIndex((t) => /Right column begins/.test(t));
        const iR2 = texts.findIndex((t) => /Right second paragraph/.test(t));
        const iBot = texts.findIndex((t) => /Footnote spanning/.test(t));
        const ok = iTop >= 0 && iTop < iL1 && iL1 < iL2 && iL2 < iR1 && iR1 < iR2 && iR2 < iBot;
        return { pass: ok, detail: ok ? '' : `indices top=${iTop} L1=${iL1} L2=${iL2} R1=${iR1} R2=${iR2} bot=${iBot}` };
      }],
      ['honors real it.width and stays inside page bounds', 2, () => {
        const ok = res.blocks.length >= 5 && res.blocks.every((b) =>
          b.box.x >= 0 && b.box.y >= 0 && b.box.x + b.box.w <= 612.5 && b.box.y + b.box.h <= 792.5 && b.box.w >= 120
        );
        return { pass: ok, detail: ok ? '' : `block bounds invalid (${res.blocks.length} blocks)` };
      }],
    ];
  })()));

  cases.push(await runCase('layout.digital-asymmetric-and-midspan', 'Asymmetric columns, mid-page section break & narrow gutter', 12, [
    ['asymmetric 65/35 layout keeps wide main column before narrow sidebar', 4, () => {
      const vp = topLeftViewport(612, 792);
      const tc = {
        items: [
          { str: 'Main narrative line one spans sixty percent width', width: 340, transform: [10.5, 0, 0, 10.5, 48, 700] },
          { str: 'Main narrative line two continues across center', width: 336, transform: [10.5, 0, 0, 10.5, 48, 684] },
          { str: 'Main narrative line three finishes paragraph one.', width: 320, transform: [10.5, 0, 0, 10.5, 48, 668] },
          { str: 'Main second paragraph begins right underneath', width: 338, transform: [10.5, 0, 0, 10.5, 48, 636] },
          { str: 'and must appear before right marginalia notes.', width: 315, transform: [10.5, 0, 0, 10.5, 48, 620] },
          { str: 'Sidebar note alpha', width: 135, transform: [9.5, 0, 0, 9.5, 424, 700] },
          { str: 'clarifies section one.', width: 130, transform: [9.5, 0, 0, 9.5, 424, 686] },
          { str: 'Sidebar note beta', width: 135, transform: [9.5, 0, 0, 9.5, 424, 636] },
          { str: 'clarifies section two.', width: 130, transform: [9.5, 0, 0, 9.5, 424, 622] },
        ],
      };
      const res = extractDigitalBlocks(tc, vp);
      const texts = res.blocks.map((b) => b.text);
      const iM1 = texts.findIndex((t) => /Main narrative line one/.test(t));
      const iM2 = texts.findIndex((t) => /Main second paragraph/.test(t));
      const iS1 = texts.findIndex((t) => /Sidebar note alpha/.test(t));
      const iS2 = texts.findIndex((t) => /Sidebar note beta/.test(t));
      const noMerge = res.blocks.every((b) => !(/Main/.test(b.text) && /Sidebar/.test(b.text)));
      const ok = noMerge && iM1 >= 0 && iM1 < iM2 && iM2 < iS1 && iS1 < iS2;
      return { pass: ok, detail: ok ? '' : `order M1=${iM1} M2=${iM2} S1=${iS1} S2=${iS2} noMerge=${noMerge}` };
    }],
    ['mid-page spanning heading stays between upper and lower 2-column sections', 4, () => {
      const vp = topLeftViewport(612, 792);
      const tc = {
        items: [
          { str: 'Upper left line one here', width: 205, transform: [10.5, 0, 0, 10.5, 54, 700] },
          { str: 'Upper left line two here', width: 205, transform: [10.5, 0, 0, 10.5, 54, 685] },
          { str: 'Upper left line three end.', width: 190, transform: [10.5, 0, 0, 10.5, 54, 670] },
          { str: 'Upper right line one here', width: 205, transform: [10.5, 0, 0, 10.5, 336, 700] },
          { str: 'Upper right line two here', width: 205, transform: [10.5, 0, 0, 10.5, 336, 685] },
          { str: 'Upper right line three end.', width: 190, transform: [10.5, 0, 0, 10.5, 336, 670] },
          { str: 'Section Two: Lower Multi-Column Continuation Heading', width: 470, transform: [14, 0, 0, 14, 68, 610] },
          { str: 'Lower left line one here', width: 205, transform: [10.5, 0, 0, 10.5, 54, 565] },
          { str: 'Lower left line two here', width: 205, transform: [10.5, 0, 0, 10.5, 54, 550] },
          { str: 'Lower left line three end.', width: 190, transform: [10.5, 0, 0, 10.5, 54, 535] },
          { str: 'Lower right line one here', width: 205, transform: [10.5, 0, 0, 10.5, 336, 565] },
          { str: 'Lower right line two here', width: 205, transform: [10.5, 0, 0, 10.5, 336, 550] },
          { str: 'Lower right line three end.', width: 190, transform: [10.5, 0, 0, 10.5, 336, 535] },
        ],
      };
      const res = extractDigitalBlocks(tc, vp);
      const texts = res.blocks.map((b) => b.text);
      const iUL = texts.findIndex((t) => /Upper left/.test(t));
      const iUR = texts.findIndex((t) => /Upper right/.test(t));
      const iMid = texts.findIndex((t) => /Section Two: Lower/.test(t));
      const iLL = texts.findIndex((t) => /Lower left/.test(t));
      const iLR = texts.findIndex((t) => /Lower right/.test(t));
      const ok = iUL >= 0 && iUL < iUR && iUR < iMid && iMid < iLL && iLL < iLR;
      return { pass: ok, detail: ok ? '' : `expected UL<UR<Mid<LL<LR, got UL=${iUL} UR=${iUR} Mid=${iMid} LL=${iLL} LR=${iLR}` };
    }],
    ['narrow 15pt gutter between 9pt academic columns separates columns cleanly', 4, () => {
      const vp = topLeftViewport(612, 792);
      const tc = {
        items: [
          { str: 'Dense IEEE left column line one here', width: 240, transform: [9, 0, 0, 9, 48, 700] },
          { str: 'Dense IEEE left column line two here.', width: 238, transform: [9, 0, 0, 9, 48, 688] },
          { str: 'Dense IEEE right column line one here', width: 240, transform: [9, 0, 0, 9, 303, 700] },
          { str: 'Dense IEEE right column line two here.', width: 238, transform: [9, 0, 0, 9, 303, 688] },
        ],
      };
      const res = extractDigitalBlocks(tc, vp);
      const ok = res.blocks.length === 2 && res.blocks.every((b) => !(/left/.test(b.text) && /right/.test(b.text)));
      return { pass: ok, detail: ok ? '' : `expected 2 separate column blocks, got ${res.blocks.length}` };
    }],
  ]));

  cases.push(await runCase('layout.digital-rotated-and-scan-detection', 'Scan detection, 180-deg artifact filtering & rotated viewport', 12, [
    ['URL footer + page number + symbol junk triggers scan OCR fallback (isDigital=false)', 4, () => {
      const vp = topLeftViewport(595, 842);
      const res = extractDigitalBlocks({
        items: [
          { str: 'https://archive.org/details/training-book', width: 190, transform: [8, 0, 0, 8, 180, 14] },
          { str: 'www.scanner-pro.net', width: 110, transform: [8, 0, 0, 8, 220, 26] },
          { str: '142', width: 16, transform: [9, 0, 0, 9, 540, 20] },
          { str: '| 12 / 40 |', width: 42, transform: [8, 0, 0, 8, 40, 20] },
        ],
      }, vp);
      return { pass: res.isDigital === false && res.blocks.length === 0, detail: `isDigital=${res.isDigital} blocks=${res.blocks.length}` };
    }],
    ['filters 180-deg upside-down stamp alongside 90-deg and 45-deg artifacts', 4, () => {
      const vp = topLeftViewport(612, 792);
      const res = extractDigitalBlocks({
        items: [
          { str: 'UPSIDE DOWN STAMP', width: 130, transform: [-11, 0, 0, -11, 420, 760] },
          { str: 'VERTICAL MARGIN', width: 100, transform: [0, 11, -11, 0, 20, 400] },
          { str: 'Upright body text line one for reliable digital extraction.', width: 340, transform: [11, 0, 0, 11, 72, 690] },
          { str: 'Upright body text line two confirms valid text remains intact.', width: 350, transform: [11, 0, 0, 11, 72, 674] },
        ],
      }, vp);
      const leaked = res.blocks.some((b) => /UPSIDE|VERTICAL/i.test(b.text));
      const kept = res.blocks.some((b) => /Upright body text line one/.test(b.text));
      return { pass: res.isDigital && kept && !leaked, detail: leaked ? '180-deg upside-down stamp leaked into blocks' : '' };
    }],
    ['extracts upright text on /Rotate 90 landscape viewport', 4, () => {
      const vp = rotated90Viewport(612, 792);
      const res = extractDigitalBlocks({
        items: [
          { str: 'Landscape rotated PDF text line one should be extracted.', width: 310, transform: [0, 11, -11, 0, 520, 60] },
          { str: 'Landscape rotated PDF text line two stays in paragraph.', width: 300, transform: [0, 11, -11, 0, 504, 60] },
        ],
      }, vp);
      const ok = res.isDigital === true && res.blocks.length === 1 && /line one.*line two/.test(res.blocks[0].text);
      return { pass: ok, detail: ok ? '' : `isDigital=${res.isDigital} blocks=${res.blocks.length}` };
    }],
  ]));

  cases.push(await runCase('layout.dehyphenation-tricky', 'Dehyphenation across accents, punctuation, Unicode hyphens & proper nouns', 12, [
    ['standard accented French line breaks', 2, () => {
      const got = dehyphenate(['développe-', 'ment durable', 'prépara-', 'tion physique']);
      const exp = 'développement durable préparation physique';
      return { pass: got === exp, detail: got === exp ? '' : `got "${got}"` };
    }],
    ['French elisions and leading quotes/parentheses before hyphenated word', 2, () => {
      const a = dehyphenate(['l’entraîne-', 'ment quotidien']);
      const b = dehyphenate(['(informa-', 'tion) complète']);
      const c = dehyphenate(['«expli-', 'cation»']);
      const ok = a === 'l’entraînement quotidien' && b === '(information) complète' && c === '«explication»';
      return { pass: ok, detail: ok ? '' : `got [${a} | ${b} | ${c}]` };
    }],
    ['hyphenated compound word broken on trailing segment (auto-évalua- + tion)', 2, () => {
      const got = dehyphenate(['auto-évalua-', 'tion finale']);
      const exp = 'auto-évaluation finale';
      return { pass: got === exp, detail: got === exp ? '' : `got "${got}"` };
    }],
    ['soft hyphen (U+00AD) and Unicode hyphen (U+2010)', 2, () => {
      const a = dehyphenate(['compren\u00AD', 'dre vite']);
      const b = dehyphenate(['extra\u2010', 'ordinaire']);
      const ok = a === 'comprendre vite' && b === 'extraordinaire';
      return { pass: ok, detail: ok ? '' : `got [${a} | ${b}]` };
    }],
    ['proper noun / capitalized continuation preserves hyphen', 2, () => {
      const a = dehyphenate(['Saint-', 'Germain']);
      const b = dehyphenate(['New-', 'York']);
      const ok = a.includes('-') && !a.includes('SaintGermain') && b.includes('-') && !b.includes('NewYork');
      return { pass: ok, detail: ok ? '' : `got [${a} | ${b}]` };
    }],
    ['numeric ranges, spaced dashes, and single-letter prefixes keep hyphens', 2, () => {
      const a = dehyphenate(['50 -', '60 kg']);
      const b = dehyphenate(['2020-', '2025']);
      const c = dehyphenate(['A-', 'frame']);
      const ok = a.includes('-') && b.includes('-') && !b.includes('20202025') && c.includes('-') && !c.includes('Aframe');
      return { pass: ok, detail: ok ? '' : `got [${a} | ${b} | ${c}]` };
    }],
  ]));

  cases.push(await runCase('layout.noise-filtering', 'Pre-LLM noise & URL/page-number discrimination', 10, [
    ['flags low OCR confidence, ASCII soup, pure digits, page fractions, URLs, and single letters', 5, () => {
      const mustReject = [
        ['Bonjour le monde', 0.55],
        ['=[8 |(', 0.99],
        ['2025', 0.99],
        ['12 / 340', 0.99],
        ['https://example.org/p?a=1', 0.99],
        ['www.scan-archive.fr', 0.99],
        ['a', 0.99],
        ['a . . . . . b', 0.99],
      ];
      const bad = mustReject.filter(([t, s]) => isNoiseText(t, s) !== true);
      return { pass: bad.length === 0, detail: bad.length ? `missed noise: ${bad.map(([t]) => t).join(', ')}` : '' };
    }],
    ['preserves real prose, figure refs, unit labels, Roman chapters, and CJK headings', 5, () => {
      const mustKeep = [
        ['Bonjour le monde', 0.95],
        ['Figure 3', 0.96],
        ['10 kg', 0.95],
        ['Chapitre IV', 0.97],
        ['第一章', 0.98],
      ];
      const bad = mustKeep.filter(([t, s]) => isNoiseText(t, s) !== false);
      return { pass: bad.length === 0, detail: bad.length ? `falsely dropped: ${bad.map(([t]) => t).join(', ')}` : '' };
    }],
  ]));

  cases.push(await runCase('layout.ocr-prose-vs-labels', 'OCR prose clustering, dark-bar isolation & TOC handling', 10, (() => {
    const raw = [
      { text: 'CHAPITRE 4', score: 0.98, poly: [[15, 420], [15, 160], [36, 160], [36, 420]], x0: 15, y0: 160, x1: 36, y1: 420 },
      { text: 'MARGIN', score: 0.97, x0: 860, y0: 200, x1: 882, y1: 390 },
      { text: '--|==--', score: 0.96, x0: 100, y0: 40, x1: 160, y1: 58 },
      { text: 'ghost line', score: 0.48, x0: 100, y0: 60, x1: 220, y1: 78 },
      { text: 'POSITION BASSE', score: 0.98, x0: 120, y0: 160, x1: 280, y1: 184 },
      { text: 'POSITION HAUTE', score: 0.98, x0: 420, y0: 160, x1: 580, y1: 184 },
      { text: 'EXERCICES', score: 0.99, x0: 360, y0: 230, x1: 540, y1: 256 },
      { text: 'Le B.A. BA...', score: 0.99, x0: 100, y0: 300, x1: 310, y1: 324 },
      { text: 'Premier paragraphe avec un retrait initial clair', score: 0.98, x0: 145, y0: 400, x1: 760, y1: 422 },
      { text: 'qui continue sur toute la largeur de la colonne', score: 0.98, x0: 100, y0: 428, x1: 762, y1: 450 },
      { text: 'exactement alignée sur la marge droite du livre', score: 0.98, x0: 100, y0: 456, x1: 758, y1: 478 },
      { text: 'et finit plus vite.', score: 0.98, x0: 100, y0: 482, x1: 360, y1: 499 },
      { text: 'Deuxième paragraphe distinct qui démarre juste', score: 0.98, x0: 145, y0: 512, x1: 760, y1: 534 },
      { text: 'en dessous sans jamais fusionner.', score: 0.98, x0: 100, y0: 540, x1: 480, y1: 562 },
    ];
    const isDark = (px) => px.y >= 155 && px.y <= 190;
    const blocks = groupOcrItems(raw, 900, 1274, 595, 842, isDark);
    const labels = blocks.filter((b) => b.kind === 'label');
    const prose = blocks.filter((b) => b.kind === 'prose');
    const p1 = prose.find((b) => /Premier paragraphe/.test(b.text));
    const p2 = prose.find((b) => /Deuxième paragraphe/.test(b.text));
    const toc = prose.find((b) => /B\.A\. BA/.test(b.text));
    return [
      ['drops vertical poly, tall bbox, low-score ghost, and symbol noise', 2, () => {
        const leaked = blocks.some((b) => /CHAPITRE 4|MARGIN|ghost|--\|==--/.test(b.text));
        return { pass: !leaked, detail: leaked ? 'vertical/noise item leaked' : '' };
      }],
      ['isolates both dark-bar labels and ALL-CAPS EXERCICES as standalone labels', 2, () => {
        const ok = labels.length === 3 &&
          labels.some((b) => b.text === 'POSITION BASSE') &&
          labels.some((b) => b.text === 'POSITION HAUTE') &&
          labels.some((b) => b.text === 'EXERCICES');
        return { pass: ok, detail: ok ? '' : `labels=${labels.map((l) => l.text).join(', ')}` };
      }],
      ['keeps dotted TOC row as prose rather than standalone label', 2, () => Boolean(toc && toc.kind === 'prose')],
      ['splits indented paragraphs cleanly and keeps short lowercase closing line attached', 2, () => {
        const ok = Boolean(p1 && p2 && p1.lines.length === 4 && /finit plus vite\.$/.test(p1.text) && p2.lines.length === 2);
        return { pass: ok, detail: ok ? '' : `p1Lines=${p1?.lines?.length} p2Lines=${p2?.lines?.length}` };
      }],
      ['infers justify alignment and positive first-line indent on paragraph 1', 2, () => {
        const ok = Boolean(p1 && p1.align === 'justify' && p1.indent > 15);
        return { pass: ok, detail: ok ? '' : `align=${p1?.align} indent=${p1?.indent}` };
      }],
    ];
  })()));

  cases.push(await runCase('layout.non-overlapping-geometry', 'Non-overlapping block boxes & safe vertical slack', 12, [
    ['tightly spaced sibling labels & paragraphs do not overlap after padding', 3, () => {
      const raw = [
        { text: 'LEFT BAR', score: 0.99, x0: 100, y0: 200, x1: 240, y1: 224 },
        { text: 'RIGHT BAR', score: 0.99, x0: 246, y0: 200, x1: 390, y1: 224 },
        { text: 'First short paragraph ends cleanly here.', score: 0.99, x0: 100, y0: 400, x1: 420, y1: 424 },
        { text: 'Second paragraph starts closely below here.', score: 0.99, x0: 100, y0: 429, x1: 430, y1: 453 },
      ];
      const blocks = groupOcrItems(raw, 900, 1274, 595, 842, (px) => px.y < 240);
      let maxArea = 0;
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          maxArea = Math.max(maxArea, boxOverlapArea(blocks[i].box, blocks[j].box));
        }
      }
      return {
        pass: blocks.length >= 3 && maxArea <= 0.5,
        detail: maxArea > 0.5 ? `blocks overlap by ${maxArea.toFixed(1)} pt^2` : '',
      };
    }],
    ['computeSafeSlack grants bounded slack with >=2pt clearance above next block', 3, () => {
      const blocks = [
        { id: 1, kind: 'prose', size: 11, lineHeight: 1.3, box: { x: 50, y: 100, w: 220, h: 60 }, bg: { confident: true } },
        { id: 2, kind: 'prose', size: 11, lineHeight: 1.3, box: { x: 50, y: 176, w: 220, h: 60 }, bg: { confident: true } },
        { id: 3, kind: 'prose', size: 11, lineHeight: 1.3, box: { x: 310, y: 162, w: 220, h: 60 }, bg: { confident: true } },
      ];
      const slack = computeSafeSlack(blocks, 842);
      const s1 = slack.get(1);
      const ok = s1 > 8 && (100 + 60 + s1) <= 176 - 2;
      return { pass: ok, detail: ok ? '' : `slack(1)=${s1}` };
    }],
    ['computeSafeSlack returns 0 (never expands through) when next block touches/overlaps by 2pt', 3, () => {
      const blocks = [
        { id: 1, kind: 'prose', size: 11, lineHeight: 1.3, box: { x: 50, y: 100, w: 400, h: 60 }, bg: { confident: true } },
        { id: 2, kind: 'prose', size: 11, lineHeight: 1.3, box: { x: 50, y: 158, w: 400, h: 60 }, bg: { confident: true } },
      ];
      const slack = computeSafeSlack(blocks, 842);
      const s1 = slack.get(1);
      return { pass: s1 === 0, detail: s1 === 0 ? '' : `granted slack=${s1}pt straight through overlapping sibling block` };
    }],
    ['computeSafeSlack returns 0 for labels, unconfident bg, and bottom-margin blocks', 3, () => {
      const blocks = [
        { id: 1, kind: 'label', size: 12, lineHeight: 1.2, box: { x: 50, y: 100, w: 120, h: 20 }, bg: { confident: true } },
        { id: 2, kind: 'prose', size: 11, lineHeight: 1.3, box: { x: 50, y: 200, w: 300, h: 60 }, bg: { confident: false } },
        { id: 3, kind: 'prose', size: 11, lineHeight: 1.3, box: { x: 50, y: 780, w: 300, h: 52 }, bg: { confident: true } },
      ];
      const slack = computeSafeSlack(blocks, 842);
      const ok = slack.get(1) === 0 && slack.get(2) === 0 && slack.get(3) === 0;
      return { pass: ok, detail: ok ? '' : `slacks=[${slack.get(1)}, ${slack.get(2)}, ${slack.get(3)}]` };
    }],
  ]));

  cases.push(await runCase('layout.typography-calibration', 'Optical font calibration, pitch capping & font hints', 12, [
    ['calibrates multi-line OCR pitch & optical fontSize accurately', 3, () => {
      const t = measureTypography([{ y0: 100, y1: 118, h: 18 }, { y0: 121, y1: 139, h: 18 }, { y0: 142, y1: 160, h: 18 }], 'ocr');
      const ok = t.hasPitch && t.pitch === 21 && t.fontSize >= 17 && t.fontSize <= 19.2 && t.lineHeight >= 1.12 && t.lineHeight <= 1.38;
      return { pass: ok, detail: ok ? '' : JSON.stringify(t) };
    }],
    ['caps double-spaced OCR pitch so fontSize never inflates above line height', 3, () => {
      const t = measureTypography([{ y0: 100, y1: 114, h: 14 }, { y0: 134, y1: 148, h: 14 }], 'ocr');
      const ok = t.fontSize <= 14.5 && t.fontSize >= 10;
      return { pass: ok, detail: ok ? '' : JSON.stringify(t) };
    }],
    ['preserves native PDF fontSize and conservative single-line OCR scale', 3, () => {
      const pdfT = measureTypography([{ y0: 10, y1: 22, h: 12 }, { y0: 25, y1: 37, h: 12 }], 'pdf');
      const oneOcr = measureTypography([{ y0: 10, y1: 25, h: 15 }], 'ocr');
      const ok = pdfT.fontSize === 12 && !oneOcr.hasPitch && oneOcr.fontSize >= 12 && oneOcr.fontSize <= 13.5;
      return { pass: ok, detail: ok ? '' : `pdf=${pdfT.fontSize} oneOcr=${oneOcr.fontSize}` };
    }],
    ['recovers serif/sans/mono family and bold/italic hints from PDF font names', 3, () => {
      const vp = topLeftViewport(612, 792);
      const dig = extractDigitalBlocks({
        styles: { f1: { fontFamily: 'sans-serif' }, f2: { fontFamily: 'monospace' }, f3: { fontFamily: 'serif' } },
        items: [
          { str: 'Sans bold italic line with plenty of alphabetic characters here.', width: 320, fontName: 'Helvetica-BoldOblique', transform: [11, 0, 0, 11, 60, 720] },
          { str: 'Monospace bold code block line with clear characters here.', width: 320, fontName: 'Courier-Bold', transform: [10, 0, 0, 10, 60, 660] },
          { str: 'Serif regular body text line with standard book typography.', width: 320, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 600] },
        ],
      }, vp);
      const bSans = dig.blocks.find((b) => /Sans bold/.test(b.text));
      const bMono = dig.blocks.find((b) => /Monospace bold/.test(b.text));
      const bSerif = dig.blocks.find((b) => /Serif regular/.test(b.text));
      const ok = bSans?.family === 'sans' && bSans.bold && bSans.italic &&
        bMono?.family === 'mono' && bMono.bold && !bMono.italic &&
        bSerif?.family === 'serif' && !bSerif.bold && !bSerif.italic;
      return { pass: ok, detail: ok ? '' : 'font family/weight/italic mismatch' };
    }],
  ]));

  cases.push(await runCase('layout.tier-harmonization', 'Typographic tier harmonization & weight consistency', 12, [
    ['unifies jittered OCR siblings (including 1-line body) while separating headings', 4, () => {
      const blocks = harmonizeTiers([
        { id: 0, kind: 'prose', source: 'ocr', lines: [{}, {}, {}], size: 10.8, lineHeight: 1.40, pitch: 15.1, hasPitch: true },
        { id: 1, kind: 'prose', source: 'ocr', lines: [{}, {}, {}, {}], size: 9.8, lineHeight: 1.46, pitch: 14.3, hasPitch: true },
        { id: 2, kind: 'prose', source: 'ocr', lines: [{}, {}, {}], size: 11.5, lineHeight: 1.36, pitch: 15.6, hasPitch: true },
        { id: 3, kind: 'prose', source: 'ocr', lines: [{}], size: 10.3, lineHeight: 1.24, pitch: 12.8, hasPitch: false },
        { id: 4, kind: 'prose', source: 'ocr', lines: [{}], size: 20.5, lineHeight: 1.24, pitch: 25.4, hasPitch: false },
      ]);
      const sameTier = blocks[0].tier === blocks[1].tier && blocks[1].tier === blocks[2].tier && blocks[2].tier === blocks[3].tier;
      const sameSize = blocks[0].size === blocks[3].size && blocks[0].lineHeight === blocks[3].lineHeight;
      const sepHead = blocks[4].tier !== blocks[0].tier && blocks[4].size > 19;
      return { pass: sameTier && sameSize && sepHead, detail: `tiers=${blocks.map((b) => b.tier).join(',')}` };
    }],
    ['prevents transitive chaining drift across 8pt footnote -> 10pt body -> 12.5pt lead -> 15.5pt subhead', 4, () => {
      const orig = [
        { id: 0, kind: 'prose', source: 'ocr', lines: [{}], size: 8.0, lineHeight: 1.25, pitch: 10.0, hasPitch: true },
        { id: 1, kind: 'prose', source: 'ocr', lines: [{}, {}, {}, {}, {}, {}], size: 10.0, lineHeight: 1.28, pitch: 12.8, hasPitch: true },
        { id: 2, kind: 'prose', source: 'ocr', lines: [{}, {}], size: 12.5, lineHeight: 1.28, pitch: 16.0, hasPitch: true },
        { id: 3, kind: 'prose', source: 'ocr', lines: [{}], size: 15.5, lineHeight: 1.24, pitch: 19.2, hasPitch: true },
      ];
      const origSizes = new Map(orig.map((b) => [b.id, b.size]));
      const out = harmonizeTiers(orig);
      const byTier = new Map();
      for (const b of out) {
        if (!byTier.has(b.tier)) byTier.set(b.tier, []);
        byTier.get(b.tier).push(origSizes.get(b.id));
      }
      let worstRatio = 1;
      for (const sizes of byTier.values()) {
        worstRatio = Math.max(worstRatio, Math.max(...sizes) / Math.min(...sizes));
      }
      const distinctEnds = out[0].tier !== out[3].tier;
      const ok = distinctEnds && worstRatio <= 1.35;
      return { pass: ok, detail: ok ? '' : `transitive chaining collapsed distinct sizes (worst tier ratio ${worstRatio.toFixed(2)}x, tiers=${out.map((b) => b.tier).join(',')})` };
    }],
    ['harmonizes relative OCR block boldness (bold subheads/questions, regular body)', 4, () => {
      const w = harmonizeBlockWeights([
        { id: 1, kind: 'prose', source: 'ocr', tier: 0, text: 'Body paragraph one with normal stroke density.', lines: [{}, {}, {}], bold: false, bg: { inkRatio: 0.32 } },
        { id: 2, kind: 'prose', source: 'ocr', tier: 0, text: 'Slightly darker scanned body paragraph two.', lines: [{}, {}, {}], bold: false, bg: { inkRatio: 0.39 } },
        { id: 3, kind: 'prose', source: 'ocr', tier: 0, text: 'Short heavy subheading', lines: [{}], bold: false, bg: { inkRatio: 0.43 } },
        { id: 4, kind: 'prose', source: 'ocr', tier: 0, text: 'How do you progress?', lines: [{}], bold: false, bg: { inkRatio: 0.44 } },
        { id: 5, kind: 'prose', source: 'ocr', tier: 0, text: 'Single regular sentence.', lines: [{}], bold: false, bg: { inkRatio: 0.32 } },
      ]);
      const ok = !w[0].bold && !w[1].bold && w[2].bold && w[3].bold && !w[4].bold;
      return { pass: ok, detail: ok ? '' : `bolds=${w.map((b) => b.bold).join(',')}` };
    }],
  ]));

  cases.push(await runCase('layout.tier-size-coordination', 'Coordinated per-tier fitting & outlier isolation', 11, [
    ['unifies modest sibling shrinks while isolating extreme cramped outliers', 4, () => {
      const blocks = [
        { id: 1, kind: 'prose', tier: 0, size: 11.4 },
        { id: 2, kind: 'prose', tier: 0, size: 11.4 },
        { id: 3, kind: 'prose', tier: 0, size: 11.4 },
        { id: 4, kind: 'prose', tier: 0, size: 11.4 },
      ];
      const coord = coordinateTierSizes(blocks, new Map([[1, 11.4], [2, 10.1], [3, 11.0], [4, 7.2]]), 0.82);
      const ok = coord.get(1) === 10.1 && coord.get(2) === 10.1 && coord.get(3) === 10.1 && coord.get(4) === 7.2;
      return { pass: ok, detail: ok ? '' : `got [${[1, 2, 3, 4].map((i) => coord.get(i)).join(', ')}]` };
    }],
    ['isolates separate tiers and leaves labels untouched', 4, () => {
      const blocks = [
        { id: 1, kind: 'prose', tier: 0, size: 11.0 },
        { id: 2, kind: 'prose', tier: 0, size: 11.0 },
        { id: 3, kind: 'prose', tier: 1, size: 18.0 },
        { id: 4, kind: 'prose', tier: 1, size: 18.0 },
        { id: 5, kind: 'label', tier: 0, size: 11.0 },
      ];
      const coord = coordinateTierSizes(blocks, new Map([[1, 11.0], [2, 9.6], [3, 18.0], [4, 17.2], [5, 11.0]]), 0.82);
      const ok = coord.get(1) === 9.6 && coord.get(2) === 9.6 && coord.get(3) === 17.2 && coord.get(4) === 17.2 && coord.get(5) === 11.0;
      return { pass: ok, detail: ok ? '' : 'cross-tier contamination or label modified' };
    }],
    ['honors custom minRatio floor and single-block tiers', 3, () => {
      const blocks = [
        { id: 1, kind: 'prose', tier: 0, size: 10.0 },
        { id: 2, kind: 'prose', tier: 0, size: 10.0 },
        { id: 3, kind: 'prose', tier: 1, size: 16.0 },
      ];
      const coord = coordinateTierSizes(blocks, new Map([[1, 10.0], [2, 8.6], [3, 15.2]]), 0.90);
      const ok = coord.get(1) === 10.0 && coord.get(2) === 8.6 && coord.get(3) === 15.2;
      return { pass: ok, detail: ok ? '' : `got [${coord.get(1)}, ${coord.get(2)}, ${coord.get(3)}]` };
    }],
  ]));

  cases.push(await runCase('layout.sparse-digital-vs-scan-heuristic', 'Sparse born-digital title pages vs scan stamps & image override', 12, [
    ['recognizes short born-digital cover/chapter/dedication pages (4-39 alpha chars) as digital', 4, () => {
      const pages = [
        {
          name: 'chapter-cover',
          vp: topLeftViewport(612, 792),
          tc: {
            items: [
              { str: 'Chapter 4', width: 130, transform: [24, 0, 0, 24, 240, 520] },
              { str: 'Introduction', width: 110, transform: [16, 0, 0, 16, 250, 470] },
            ],
          },
          expectRe: /Chapter 4/,
        },
        {
          name: 'part-divider',
          vp: topLeftViewport(595, 842),
          tc: {
            items: [
              { str: 'Part II', width: 95, transform: [26, 0, 0, 26, 250, 460] },
            ],
          },
          expectRe: /Part II/,
        },
        {
          name: 'dedication',
          vp: topLeftViewport(595, 842),
          tc: {
            items: [
              { str: 'For Alice.', width: 70, transform: [13, 0, 0, 13, 260, 500] },
            ],
          },
          expectRe: /For Alice/,
        },
      ];
      const bad = [];
      for (const p of pages) {
        const r = extractDigitalBlocks(p.tc, p.vp);
        const matched = r.blocks.some((b) => p.expectRe.test(b.text));
        if (!r.isDigital || !r.blocks.length || !matched) {
          bad.push(`${p.name}(isDigital=${r.isDigital},blocks=${r.blocks.length})`);
        }
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['discriminates interior sparse digital text from tiny <=10pt top/bottom 8% edge scan stamps', 4, () => {
      const vp = topLeftViewport(595, 842);
      const scanRes = extractDigitalBlocks({
        items: [
          { str: 'Scanned by Archive', width: 95, transform: [9, 0, 0, 9, 40, 822] },
          { str: 'Digitized Copy', width: 70, transform: [8, 0, 0, 8, 420, 20] },
          { str: 'https://archive.org/scan/01', width: 120, transform: [8, 0, 0, 8, 200, 20] },
          { str: '42', width: 12, transform: [9, 0, 0, 9, 540, 20] },
        ],
      }, vp);
      const digRes = extractDigitalBlocks({
        items: [
          { str: 'Preface', width: 72, transform: [18, 0, 0, 18, 260, 520] },
          { str: 'First Edition', width: 96, transform: [12, 0, 0, 12, 248, 480] },
        ],
      }, vp);
      const scanOk = scanRes.isDigital === false && scanRes.blocks.length === 0;
      const digOk = digRes.isDigital === true && digRes.blocks.length >= 1;
      return {
        pass: scanOk && digOk,
        detail: (scanOk && digOk) ? '' : `scan=(isDigital=${scanRes.isDigital},blocks=${scanRes.blocks.length}) dig=(isDigital=${digRes.isDigital},blocks=${digRes.blocks.length})`,
      };
    }],
    ['honors { hasFullPageImage: true } override on <40-char pages while keeping >=40-char digital pages', 4, () => {
      const vp = topLeftViewport(612, 792);
      const sparseTc = {
        items: [
          { str: 'Chapter Three', width: 140, transform: [20, 0, 0, 20, 230, 480] },
        ],
      };
      const denseTc = {
        items: [
          { str: 'Born-digital textbook pages often include a full-page background figure', width: 420, transform: [11, 0, 0, 11, 72, 680] },
          { str: 'underneath rich digital paragraphs exceeding forty alphabetic characters.', width: 430, transform: [11, 0, 0, 11, 72, 664] },
        ],
      };
      const rNoImg = extractDigitalBlocks(sparseTc, vp, { hasFullPageImage: false });
      const rWithImg = extractDigitalBlocks(sparseTc, vp, { hasFullPageImage: true });
      const rDenseWithImg = extractDigitalBlocks(denseTc, vp, { hasFullPageImage: true });
      const ok = rNoImg.isDigital === true && rNoImg.blocks.length >= 1 &&
        rWithImg.isDigital === false && rWithImg.blocks.length === 0 &&
        rDenseWithImg.isDigital === true && rDenseWithImg.blocks.length >= 1;
      return {
        pass: ok,
        detail: ok ? '' : `noImg=${rNoImg.isDigital}/${rNoImg.blocks.length} withImg=${rWithImg.isDigital}/${rWithImg.blocks.length} denseWithImg=${rDenseWithImg.isDigital}/${rDenseWithImg.blocks.length}`,
      };
    }],
  ]));

  const detectFullPageImage = layoutMod.detectFullPageImage;
  const missingDetectMsg = 'detectFullPageImage not exported from layout.js';
  cases.push(await runCase('layout.detect-full-page-image', 'PDF CTM stack full-page scan image detection & extractDigitalBlocks integration', 12, (() => {
    const pageW = 612;
    const pageH = 792;
    const fx = makeFullPageImageOpLists(pageW, pageH, DEFAULT_PDF_OPS);
    return [
      ['detects full-page scaled, nested-CTM, 90°/270° rotated, inline/mask/repeat & custom-OPS scans (>=65%)', 3, () => {
        if (typeof detectFullPageImage !== 'function') return { pass: false, detail: missingDetectMsg };
        const mustBeTrue = [
          ['fullScaled', fx.fullScaled],
          ['nestedComposed', fx.nestedComposed],
          ['rotated90', fx.rotated90],
          ['rotated270Inline', fx.rotated270Inline],
          ['maskFull', fx.maskFull],
          ['repeatFull', fx.repeatFull],
          ['nestedParentPreserved', fx.nestedParentPreserved],
          ['justAboveThreshold', fx.justAboveThreshold],
        ];
        const failed = [];
        for (const [name, opList] of mustBeTrue) {
          if (detectFullPageImage(opList, pageW, pageH) !== true) failed.push(name);
        }
        const customOps = {
          save: 1, restore: 2, transform: 3,
          paintImageXObject: 9, paintInlineImageXObject: 10, paintImageMaskXObject: 11, paintImageXObjectRepeat: 12,
        };
        const customFx = makeFullPageImageOpLists(pageW, pageH, customOps);
        if (detectFullPageImage(customFx.rotated90, pageW, pageH, customOps) !== true) {
          failed.push('customOPS-rotated90');
        }
        if (detectFullPageImage(customFx.smallLogo20Pct, pageW, pageH, customOps) !== false) {
          failed.push('customOPS-smallLogo');
        }
        return { pass: failed.length === 0, detail: failed.length ? `failed: ${failed.join(', ')}` : '' };
      }],
      ['rejects 20% logos, 4x22% multi-image pages, restored-CTM traps, 64% threshold & text-only pages', 3, () => {
        if (typeof detectFullPageImage !== 'function') return { pass: false, detail: missingDetectMsg };
        const mustBeFalse = [
          ['smallLogo20Pct', fx.smallLogo20Pct],
          ['fourQuadrants', fx.fourQuadrants],
          ['restoredLargeThenSmall', fx.restoredLargeThenSmall],
          ['nestedInnerRestore', fx.nestedInnerRestore],
          ['justBelowThreshold', fx.justBelowThreshold],
          ['textOnlyLargeTransform', fx.textOnlyLargeTransform],
        ];
        const failed = [];
        for (const [name, opList] of mustBeFalse) {
          if (detectFullPageImage(opList, pageW, pageH) !== false) failed.push(name);
        }
        return { pass: failed.length === 0, detail: failed.length ? `false positives: ${failed.join(', ')}` : '' };
      }],
      ['handles empty, malformed, unmatched restore & non-positive page dimensions safely without throwing', 3, () => {
        if (typeof detectFullPageImage !== 'function') return { pass: false, detail: missingDetectMsg };
        const badCases = [];
        const expectFalse = [
          ['null', null, pageW, pageH],
          ['undefined', undefined, pageW, pageH],
          ['emptyObj', {}, pageW, pageH],
          ['emptyArrays', { fnArray: [], argsArray: [] }, pageW, pageH],
          ['missingArgsArray', { fnArray: [DEFAULT_PDF_OPS.transform, DEFAULT_PDF_OPS.paintImageXObject] }, pageW, pageH],
          ['shortTransformArgs', buildOpList([[DEFAULT_PDF_OPS.transform, [612, 0, 0]], [DEFAULT_PDF_OPS.paintImageXObject, ['x']]]), pageW, pageH],
          ['nanTransformArgs', buildOpList([[DEFAULT_PDF_OPS.transform, [NaN, 0, 0, 792, 0, 0]], [DEFAULT_PDF_OPS.paintImageXObject, ['x']]]), pageW, pageH],
          ['zeroPageW', fx.fullScaled, 0, pageH],
          ['negPageH', fx.fullScaled, pageW, -792],
          ['nanPageW', fx.fullScaled, NaN, pageH],
          ['unmatchedRestoreSmall', fx.unmatchedRestoreThenSmall, pageW, pageH],
        ];
        for (const [name, opList, w, h] of expectFalse) {
          if (detectFullPageImage(opList, w, h) !== false) badCases.push(`${name}!=false`);
        }
        if (detectFullPageImage(fx.unmatchedRestoreThenFull, pageW, pageH) !== true) {
          badCases.push('unmatchedRestoreFull!=true');
        }
        return { pass: badCases.length === 0, detail: badCases.join(', ') };
      }],
      ['integrates with extractDigitalBlocks({ hasFullPageImage }) to route scans-with-stamp to OCR while keeping sparse covers digital', 3, () => {
        if (typeof detectFullPageImage !== 'function') return { pass: false, detail: missingDetectMsg };
        const vp = topLeftViewport(pageW, pageH);
        const sparseScanStampTc = {
          items: [
            { str: 'Scan 2026', width: 48, transform: [8, 0, 0, 8, 500, 14] },
            { str: 'Archive Copy', width: 72, transform: [12, 0, 0, 12, 240, 400] },
          ],
        };
        const sparseCoverTc = {
          items: [
            { str: 'Chapter 1', width: 120, transform: [22, 0, 0, 22, 240, 520] },
            { str: 'Foundations', width: 110, transform: [16, 0, 0, 16, 245, 476] },
          ],
        };
        const denseBookTc = {
          items: [
            { str: 'Full digital chapter page rendered over a decorative full-bleed background', width: 430, transform: [11, 0, 0, 11, 72, 680] },
            { str: 'plate still contains abundant digital prose exceeding forty alphabetic chars.', width: 430, transform: [11, 0, 0, 11, 72, 664] },
          ],
        };

        const hasFullScan = detectFullPageImage(fx.rotated90, pageW, pageH);
        const hasSmallLogo = detectFullPageImage(fx.smallLogo20Pct, pageW, pageH);
        const scanRoute = extractDigitalBlocks(sparseScanStampTc, vp, { hasFullPageImage: hasFullScan });
        const coverRoute = extractDigitalBlocks(sparseCoverTc, vp, { hasFullPageImage: hasSmallLogo });
        const denseRoute = extractDigitalBlocks(denseBookTc, vp, { hasFullPageImage: hasFullScan });

        const ok = hasFullScan === true &&
          hasSmallLogo === false &&
          scanRoute.isDigital === false && scanRoute.blocks.length === 0 &&
          coverRoute.isDigital === true && coverRoute.blocks.length >= 1 &&
          denseRoute.isDigital === true && denseRoute.blocks.length >= 1;
        return {
          pass: ok,
          detail: ok ? '' : `full=${hasFullScan} logo=${hasSmallLogo} scanDig=${scanRoute.isDigital} coverDig=${coverRoute.isDigital} denseDig=${denseRoute.isDigital}`,
        };
      }],
    ];
  })()));

  cases.push(await runCase('layout.realworld-archetypes', 'Real-world ugly PDF archetypes (3x4 tables, footnotes, drop-caps & 3.5-deg skewed OCR)', 12, [
    ['3x4 digital table with narrow 14-18pt gaps keeps all 12 cells separate in strict row-major order', 3, () => {
      const fx = makeTable3x4Fixture();
      const res = extractDigitalBlocks(fx.textContent, fx.viewport);
      if (!res.isDigital) return { pass: false, detail: 'table page misclassified as scan' };
      const texts = res.blocks.map((b) => b.text);
      const mergedBlocks = res.blocks.filter((b) =>
        fx.expectedCells.filter((cell) => b.text.includes(cell)).length > 1
      );
      if (mergedBlocks.length > 0) {
        return { pass: false, detail: `merged table cells in ${mergedBlocks.length} block(s): "${mergedBlocks[0].text.slice(0, 60)}"` };
      }
      const titleIdx = texts.findIndex((t) => t === fx.title);
      const cellIndices = fx.expectedCells.map((cell) => texts.findIndex((t) => t === cell));
      const missing = fx.expectedCells.filter((_, i) => cellIndices[i] < 0);
      if (missing.length > 0) {
        return { pass: false, detail: `missing ${missing.length}/12 separate cells (${missing.slice(0, 4).join(', ')})` };
      }
      let rowMajor = titleIdx >= 0 && titleIdx < cellIndices[0];
      for (let i = 1; i < cellIndices.length; i++) {
        if (cellIndices[i] <= cellIndices[i - 1]) { rowMajor = false; break; }
      }
      if (!rowMajor) {
        return { pass: false, detail: `non-row-major order: title=${titleIdx} cells=[${cellIndices.join(',')}]` };
      }
      let maxOverlap = 0;
      const cellBlocks = cellIndices.map((idx) => res.blocks[idx]);
      for (let i = 0; i < cellBlocks.length; i++) {
        for (let j = i + 1; j < cellBlocks.length; j++) {
          maxOverlap = Math.max(maxOverlap, boxOverlapArea(cellBlocks[i].box, cellBlocks[j].box));
        }
      }
      return {
        pass: maxOverlap <= 0.5,
        detail: maxOverlap <= 0.5 ? '' : `table cell boxes overlap by ${maxOverlap.toFixed(1)} pt^2`,
      };
    }],
    ['dense 8.0pt & 8.5pt footnotes tightly below 11pt body column stay separate with smaller size', 3, () => {
      const fx = makeDenseFootnoteFixture();
      const failures = [];
      for (const [label, sub] of [['8.0pt', fx.tight8pt], ['8.5pt', fx.tight85pt]]) {
        const res = extractDigitalBlocks(sub.textContent, sub.viewport);
        const bodyIdx = res.blocks.findIndex((b) => b.text.includes(sub.bodyNeedle));
        const footIdx = res.blocks.findIndex((b) => b.text.includes(sub.footnoteNeedle));
        if (!res.isDigital || bodyIdx < 0 || footIdx < 0) {
          failures.push(`${label}: missing block (body=${bodyIdx}, foot=${footIdx})`);
          continue;
        }
        if (bodyIdx === footIdx) {
          failures.push(`${label}: footnote merged into 11pt body block`);
          continue;
        }
        const bodyBlk = res.blocks[bodyIdx];
        const footBlk = res.blocks[footIdx];
        if (bodyBlk.text.includes(sub.footnoteNeedle) || footBlk.text.includes(sub.bodyNeedle)) {
          failures.push(`${label}: cross-contaminated body/footnote text`);
        } else if (bodyIdx >= footIdx) {
          failures.push(`${label}: footnote ordered before body (${footIdx} < ${bodyIdx})`);
        } else if (!(footBlk.size < bodyBlk.size - 1.5)) {
          failures.push(`${label}: footnote size=${footBlk.size} not distinct from body size=${bodyBlk.size}`);
        }
      }
      return { pass: failures.length === 0, detail: failures.join('; ') };
    }],
    ['2-line and 3-line ornamental drop-caps merge cleanly into opening word with zero orphan 1-char block', 3, () => {
      const fx = makeDropCapFixture();
      const failures = [];
      for (const [label, sub] of [['2-line', fx.twoLine], ['3-line', fx.threeLine]]) {
        const res = extractDigitalBlocks(sub.textContent, sub.viewport);
        if (!res.isDigital || res.blocks.length === 0) {
          failures.push(`${label}: no digital blocks extracted`);
          continue;
        }
        const orphans = res.blocks.filter((b) => b.text.trim().length <= 1);
        if (orphans.length > 0) {
          failures.push(`${label}: orphan 1-char block(s)`);
          continue;
        }
        const p = res.blocks[0];
        if (res.blocks.length !== 1) {
          failures.push(`${label}: expected 1 merged paragraph, got ${res.blocks.length} ("${p.text.slice(0, 32)}")`);
        } else if (!p.text.startsWith(sub.expectedPrefix)) {
          failures.push(`${label}: expected "${sub.expectedPrefix}...", got "${p.text.slice(0, 42)}"`);
        } else if (!(p.size >= 9.5 && p.size <= 13)) {
          failures.push(`${label}: body size inflated/corrupted (${p.size}pt)`);
        } else if (p.box.x > 62) {
          failures.push(`${label}: box.x=${p.box.x.toFixed(1)} misses drop-cap left margin`);
        }
      }
      return { pass: failures.length === 0, detail: failures.join('; ') };
    }],
    ['3.5-degree skewed OCR scans (+3.5 deg chunked 2-para & -3.5 deg full-line) cluster intact without shattering', 3, () => {
      const fx = makeSkewedOcrScanFixture(3.5);
      const failures = [];

      const bChunk = groupOcrItems(fx.chunked.items, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH);
      if (bChunk.length !== 2) {
        failures.push(`+3.5deg chunked: expected 2 paragraphs, got ${bChunk.length}`);
      } else {
        if (bChunk[0].text !== fx.chunked.expectedP1) {
          failures.push(`+3.5deg P1 mismatch ("${bChunk[0].text.slice(0, 48)}")`);
        }
        if (bChunk[1].text !== fx.chunked.expectedP2) {
          failures.push(`+3.5deg P2 mismatch ("${bChunk[1].text.slice(0, 48)}")`);
        }
        if (!bChunk.every((b) => b.size >= 8 && b.size <= 18)) {
          failures.push(`+3.5deg chunked size out of range (${bChunk.map((b) => b.size).join(',')})`);
        }
      }

      const bFull = groupOcrItems(fx.fullLines.items, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH);
      if (bFull.length !== 1) {
        failures.push(`-3.5deg full-lines: expected 1 paragraph, got ${bFull.length}`);
      } else if (bFull[0].text !== fx.fullLines.expectedText) {
        failures.push(`-3.5deg full-lines text mismatch ("${bFull[0].text.slice(0, 48)}")`);
      } else if (!(bFull[0].size >= 8 && bFull[0].size <= 18)) {
        failures.push(`-3.5deg full-lines optical size inflated (${bFull[0].size}pt)`);
      }

      return { pass: failures.length === 0, detail: failures.join('; ') };
    }],
  ]));

  const detectInvisibleOcrLayer = layoutMod.detectInvisibleOcrLayer;
  cases.push(await runCase('layout.realbook-regressions', 'Real-book regressions (3 Tr OCR layer, narrow cols, overlap-free choices/headlines, leading, OCR tables, scanner URL)', 18, (() => {
    const invOps = makeInvisibleOcrOpLists(DEFAULT_PDF_OPS);
    const rb = makeRealBookLayoutFixtures();
    const maxPairOverlap = (blocks) => {
      let worst = 0;
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          worst = Math.max(worst, boxOverlapArea(blocks[i].box, blocks[j].box));
        }
      }
      return worst;
    };
    return [
      ['detectInvisibleOcrLayer tracks 3 Tr across save/restore & routes full-page 3 Tr scans to OCR', 3, () => {
        if (typeof detectInvisibleOcrLayer !== 'function') {
          return { pass: false, detail: 'detectInvisibleOcrLayer not exported from layout.js' };
        }
        const bad = [];
        if (detectInvisibleOcrLayer(invOps.pureInvisible3Tr, DEFAULT_PDF_OPS) !== true) bad.push('pure3Tr!=true');
        if (detectInvisibleOcrLayer(invOps.nestedSaveRestoreInvisible, DEFAULT_PDF_OPS) !== true) bad.push('nestedInv!=true');
        if (detectInvisibleOcrLayer(invOps.mixedMostlyInvisible, DEFAULT_PDF_OPS) !== true) bad.push('mixed90!=true');
        if (detectInvisibleOcrLayer(invOps.nestedSaveRestoreVisible, DEFAULT_PDF_OPS) !== false) bad.push('nestedVis!=false');
        if (detectInvisibleOcrLayer(invOps.mixedMostlyVisible, DEFAULT_PDF_OPS) !== false) bad.push('mixed20!=false');
        if (detectInvisibleOcrLayer(invOps.noTextOps, DEFAULT_PDF_OPS) !== false) bad.push('noText!=false');
        if (detectInvisibleOcrLayer(null) !== false || detectInvisibleOcrLayer({}) !== false) bad.push('null/empty!=false');

        const denseOcrTc = {
          styles: { f0: { fontFamily: 'monospace', fontName: 'GlyphLessFont' } },
          items: [
            { str: 'Gardez toujours le dos droit pendant toute la séance complète.', width: 320, fontName: 'f0', transform: [11, 0, 0, 11, 60, 720] },
            { str: 'Respirez régulièrement sans bloquer la cage thoracique.', width: 310, fontName: 'f0', transform: [11, 0, 0, 11, 60, 704] },
          ],
        };
        const vp = topLeftViewport(595, 842);
        const routed = extractDigitalBlocks(denseOcrTc, vp, { hasFullPageImage: true, hasInvisibleOcrLayer: true });
        if (routed.isDigital !== false || routed.blocks.length !== 0) {
          bad.push(`3Tr+fullPageImg returned isDigital=${routed.isDigital},blocks=${routed.blocks.length}`);
        }
        const visible = extractDigitalBlocks(denseOcrTc, vp, { hasFullPageImage: true, hasInvisibleOcrLayer: false });
        if (visible.isDigital !== true || visible.blocks.length === 0) {
          bad.push(`visible+fullPageImg misrouted`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['narrow 140pt justified column stays intact without false horizontal splitting or pairwise overlap', 3, () => {
        const res = extractDigitalBlocks(rb.narrowJustified.textContent, rb.narrowJustified.viewport);
        const ov = maxPairOverlap(res.blocks);
        const ok = res.isDigital && res.blocks.length === 1 && ov <= 0.5 &&
          /Gardez toujours le dos droit/.test(res.blocks[0].text) &&
          /sans cambrer la nuque\./.test(res.blocks[0].text);
        return {
          pass: ok,
          detail: ok ? '' : `blocks=${res.blocks.length} maxOverlap=${ov.toFixed(1)} text="${res.blocks[0]?.text?.slice(0, 60)}"`,
        };
      }],
      ['multi-choice a)/b)/c) row, tightly stacked display headlines & gutter noise resolve to strict 0 overlap', 3, () => {
        const fx = rb.multiChoiceAndHeadlines;
        const blocks = groupOcrItems(fx.items, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH);
        const ov = maxPairOverlap(blocks);
        const leakedNoise = blocks.some((b) => /^[|\\]+$/.test(b.text.trim()));
        const qBlk = blocks.find((b) => /Quel est votre objectif/.test(b.text));
        const aBlk = blocks.find((b) => /Renforcer la posture/.test(b.text));
        const bBlk = blocks.find((b) => /Améliorer le souffle/.test(b.text));
        const cBlk = blocks.find((b) => /Gagner en souplesse/.test(b.text));
        const h1 = blocks.find((b) => /METHODE COMPLETE/.test(b.text));
        const h2 = blocks.find((b) => /GUIDE PRATIQUE/.test(b.text));
        const separated = Boolean(qBlk && aBlk && bBlk && cBlk && h1 && h2) &&
          qBlk !== aBlk && aBlk !== bBlk && bBlk !== cBlk && h1 !== h2;
        const ok = !leakedNoise && separated && ov <= 0.5;
        return {
          pass: ok,
          detail: ok ? '' : `blocks=${blocks.length} sep=${separated} noise=${leakedNoise} maxOverlap=${ov.toFixed(1)}`,
        };
      }],
      ['generous-leading paragraphs (gap/refH ~0.91) cluster intact into 2 paragraphs instead of shattering into 1-line blocks', 3, () => {
        const res = extractDigitalBlocks(rb.generousLeading.textContent, rb.generousLeading.viewport);
        const ok = res.isDigital && res.blocks.length === 2 &&
          res.blocks[0].lines.length === 4 && res.blocks[1].lines.length === 3;
        return {
          pass: ok,
          detail: ok ? '' : `expected 2 paragraphs (4+3 lines), got ${res.blocks.length} blocks (${res.blocks.map((b) => b.lines.length).join(',')})`,
        };
      }],
      ['OCR 3-column x 4-row data table stays separated in row-major cells (never collapsed into 3 run-on blobs)', 3, () => {
        const fx = rb.ocrThreeColTable;
        const blocks = groupOcrItems(fx.items, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH);
        const merged = blocks.filter((b) => fx.expectedCells.filter((c) => b.text.includes(c)).length > 1);
        const indices = fx.expectedCells.map((c) => blocks.findIndex((b) => b.text === c));
        const missing = fx.expectedCells.filter((_, i) => indices[i] < 0);
        let rowMajor = missing.length === 0;
        for (let i = 1; rowMajor && i < indices.length; i++) {
          if (indices[i] <= indices[i - 1]) rowMajor = false;
        }
        const ov = maxPairOverlap(blocks);
        const ok = merged.length === 0 && rowMajor && ov <= 0.5;
        return {
          pass: ok,
          detail: ok ? '' : `blocks=${blocks.length} merged=${merged.length} missing=${missing.length} rowMajor=${rowMajor} ov=${ov.toFixed(1)}`,
        };
      }],
      ['edge scanner-URL footer ("www.scanpapyrus.com - Scan document to PDF") is stripped without dropping body prose', 3, () => {
        const rBody = extractDigitalBlocks(rb.edgeScannerUrlWithBody.textContent, rb.edgeScannerUrlWithBody.viewport);
        const rOnly = extractDigitalBlocks(rb.edgeScannerUrlOnly.textContent, rb.edgeScannerUrlOnly.viewport);
        const leaked = rBody.blocks.some((b) => /scanpapyrus/i.test(b.text));
        const keptBody = rBody.isDigital && rBody.blocks.some((b) => /programme équilibré/.test(b.text));
        const onlyScan = rOnly.isDigital === false && rOnly.blocks.length === 0;
        const ok = !leaked && keptBody && onlyScan;
        return {
          pass: ok,
          detail: ok ? '' : `leaked=${leaked} keptBody=${keptBody} onlyScan=${onlyScan}`,
        };
      }],
    ];
  })()));

  const parseFontHints = layoutMod.parseFontHints;
  const classifyTechnicalLine = layoutMod.classifyTechnicalLine;
  const classifyTechnicalBlock = layoutMod.classifyTechnicalBlock;
  cases.push(await runCase('layout.arxiv-math-and-code', 'arXiv technical paper mode (math & code detection + prose anti-false-positive guards)', 12, (() => {
    const arx = makeArxivTechnicalFixtures();
    return [
      ['parseFontHints classifies LaTeX math/mono fonts while ignoring isSymbolicFont on ordinary prose', 4, () => {
        if (typeof parseFontHints !== 'function') {
          return { pass: false, detail: 'parseFontHints not exported from layout.js' };
        }
        const bad = [];
        const hMi = parseFontHints('g_d0_f1', { fontName: 'ABCDEF+CMMI10', fontFamily: 'serif', italic: true });
        if (!hMi.isMathFont) bad.push('CMMI10 not isMathFont');
        const hSy = parseFontHints('CMSY10', { fontFamily: 'serif' });
        if (!hSy.isMathFont) bad.push('CMSY10 not isMathFont');
        const hStix = parseFontHints('g_f9', { fontName: 'STIXTwoMath-Regular', fontFamily: 'serif' });
        if (!hStix.isMathFont) bad.push('STIXTwoMath not isMathFont');
        const hTt = parseFontHints('g_f3', { fontName: 'ABCDEF+CMTT10', fontFamily: 'monospace', isMonospace: true });
        if (hTt.family !== 'mono' || hTt.isMathFont) bad.push(`CMTT10 wrong: ${JSON.stringify(hTt)}`);
        const hSymProse = parseFontHints('g_f4', { fontName: 'ABCDEF+TimesNewRoman', fontFamily: 'serif', isSymbolicFont: true });
        if (hSymProse.isMathFont) bad.push('isSymbolicFont prose falsely marked isMathFont');
        const hCmr = parseFontHints('ABCDEF+CMR10', { fontFamily: 'serif' });
        if (hCmr.isMathFont || hCmr.family !== 'serif') bad.push(`CMR10 wrong: ${JSON.stringify(hCmr)}`);
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['display equations & monospace code listings are flagged preserve=true, kept separate from prose & act as slack obstacles', 4, () => {
        if (typeof classifyTechnicalLine !== 'function' || typeof classifyTechnicalBlock !== 'function') {
          return { pass: false, detail: 'classifyTechnicalLine/classifyTechnicalBlock not exported from layout.js' };
        }
        const res = extractDigitalBlocks(arx.paperPage.textContent, arx.paperPage.viewport, { preserveTechnical: true });
        const mathBlk = res.blocks.find((b) => /softmax|log P\(y_t|L\(θ\)/.test(b.text));
        const codeBlk = res.blocks.find((b) => /def forward/.test(b.text));
        const introBlk = res.blocks.find((b) => /regularized negative log-likelihood/.test(b.text));
        const bad = [];
        if (!mathBlk || mathBlk.preserve !== true || mathBlk.preserveReason !== 'math') {
          bad.push(`mathBlk invalid (${mathBlk ? `preserve=${mathBlk.preserve},reason=${mathBlk.preserveReason}` : 'missing'})`);
        } else if (/regularized|regularization weight/.test(mathBlk.text)) {
          bad.push('display math merged with surrounding prose');
        }
        if (!codeBlk || codeBlk.preserve !== true || codeBlk.preserveReason !== 'code') {
          bad.push(`codeBlk invalid (${codeBlk ? `preserve=${codeBlk.preserve},reason=${codeBlk.preserveReason}` : 'missing'})`);
        } else {
          if (!codeBlk.text.includes('\n')) bad.push('code block lost newline formatting');
          if (!/# compute scaled/.test(codeBlk.text)) bad.push('comment line detached from code block');
          if (/Listing 1/.test(codeBlk.text)) bad.push('code block merged with prose intro');
        }
        if (introBlk && mathBlk) {
          const withBg = res.blocks.map((b) => ({ ...b, bg: { confident: true } }));
          const slack = computeSafeSlack(withBg, arx.paperPage.viewport.height);
          const sIntro = slack.get(introBlk.id) || 0;
          if (introBlk.box.y + introBlk.box.h + sIntro > mathBlk.box.y + 0.5) {
            bad.push(`intro slack (${sIntro}) expands onto preserved equation`);
          }
          if ((slack.get(mathBlk.id) || 0) !== 0 || (codeBlk && (slack.get(codeBlk.id) || 0) !== 0)) {
            bad.push('preserved block granted non-zero slack');
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['anti-false-positive guards: Greek prose, Courier French prose & inline-math prose remain translatable (preserve!=true)', 4, () => {
        if (typeof classifyTechnicalLine !== 'function' || typeof classifyTechnicalBlock !== 'function') {
          return { pass: false, detail: 'classifyTechnicalLine/classifyTechnicalBlock not exported from layout.js' };
        }
        const res = extractDigitalBlocks(arx.paperPage.textContent, arx.paperPage.viewport, { preserveTechnical: true });
        const inlineBlk = res.blocks.find((b) => /controls the L2 regularization/.test(b.text));
        const greekBlk = res.blocks.find((b) => /Καλημέρα κόσμε/.test(b.text));
        const courierBlk = res.blocks.find((b) => /Maintenez le dos droit/.test(b.text));
        const bad = [];
        if (!inlineBlk || inlineBlk.preserve) bad.push(`inline-math prose wrong (found=${!!inlineBlk},preserve=${inlineBlk?.preserve})`);
        if (!greekBlk || greekBlk.preserve) bad.push(`Greek prose falsely preserved (found=${!!greekBlk},preserve=${greekBlk?.preserve})`);
        if (!courierBlk || courierBlk.preserve) bad.push(`Courier prose falsely preserved (found=${!!courierBlk},preserve=${courierBlk?.preserve})`);
        if (classifyTechnicalLine({ text: 'Ελληνικά: Καλημέρα κόσμε, θεωρία αριθμών.', mathCharRatio: 0, monoCharRatio: 0 }) !== null) {
          bad.push('classifyTechnicalLine falsely flagged Greek sentence');
        }
        if (classifyTechnicalLine({ text: 'Bonjour exercice mouvement équilibre.', mathCharRatio: 0, monoCharRatio: 1 }) !== null) {
          bad.push('classifyTechnicalLine falsely flagged Courier prose');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  const isCjkVerticalText = layoutMod.isCjkVerticalText;
  const resolveOverlayWritingMode = layoutMod.resolveOverlayWritingMode;
  cases.push(await runCase('layout.vertical-cjk-marginalia-spreads', 'Vertical CJK (4 encodings), upright marginalia vs watermarks & two-up spreads', 11, (() => {
    const cjk = makeVerticalCjkAndSpreadFixtures();
    return [
      ['all 4 vertical CJK encodings extract writingMode=vertical-rl in right-to-left order while dropping rotated Latin watermarks', 4, () => {
        if (typeof isCjkVerticalText !== 'function') {
          return { pass: false, detail: 'isCjkVerticalText not exported from layout.js' };
        }
        const bad = [];
        if (!isCjkVerticalText('吾輩は猫である') || isCjkVerticalText('CONFIDENTIAL') || isCjkVerticalText('SIDEBAR')) {
          bad.push('isCjkVerticalText classification wrong');
        }
        const r1 = extractDigitalBlocks(cjk.wmode1.textContent, cjk.wmode1.viewport);
        const wmLeak = r1.blocks.some((b) => /CONFIDENTIAL|arXiv/i.test(b.text));
        const v1 = r1.blocks.filter((b) => b.writingMode === 'vertical-rl');
        const t1 = v1.map((b) => b.text).join('|');
        const iA = t1.indexOf('吾輩は猫である'), iB = t1.indexOf('どこで生れたか'), iC = t1.indexOf('何でも薄暗い');
        if (!r1.isDigital || wmLeak || v1.length < 2 || !(iA >= 0 && iA < iB && iB < iC)) {
          bad.push(`wmode1(n=${v1.length},leak=${wmLeak},idx=${iA}/${iB}/${iC})`);
        }
        const r2 = extractDigitalBlocks(cjk.rotated90Cjk.textContent, cjk.rotated90Cjk.viewport);
        const v2 = r2.blocks.filter((b) => b.writingMode === 'vertical-rl');
        if (!r2.isDigital || r2.blocks.some((b) => /SIDEBAR/i.test(b.text)) || !v2.some((b) => /東京の図書館/.test(b.text))) {
          bad.push(`rot90(n=${v2.length})`);
        }
        const r3 = extractDigitalBlocks(cjk.stackedSingleGlyphCjk.textContent, cjk.stackedSingleGlyphCjk.viewport);
        const v3 = r3.blocks.filter((b) => b.writingMode === 'vertical-rl');
        const t3 = v3.map((b) => b.text).join('|');
        if (!v3.length || !(t3.includes('春の風が吹く') && t3.includes('花の香りがする') && t3.indexOf('春の風が吹く') < t3.indexOf('花の香りがする'))) {
          bad.push(`stacked(n=${v3.length},t=${t3.slice(0, 30)})`);
        }
        const rHoriz = extractDigitalBlocks(cjk.horizSingleGlyphCjk.textContent, cjk.horizSingleGlyphCjk.viewport);
        if (rHoriz.blocks.some((b) => b.writingMode === 'vertical-rl')) {
          bad.push('horizontal CJK falsely marked vertical-rl');
        }
        const r4 = groupOcrItems(cjk.ocrVerticalCjk.items, cjk.ocrVerticalCjk.canvasW, cjk.ocrVerticalCjk.canvasH, cjk.ocrVerticalCjk.pageW, cjk.ocrVerticalCjk.pageH);
        const v4 = r4.filter((b) => b.writingMode === 'vertical-rl');
        if (r4.some((b) => /VERTICAL/.test(b.text)) || !v4.some((b) => /秋の夜長/.test(b.text))) {
          bad.push(`ocrVert(n=${v4.length})`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['genuine upright side-margin marginalia (incl. 1-line note) gets role=marginalia and orders after main body', 4, () => {
        const bad = [];
        const rR = extractDigitalBlocks(cjk.rightMarginalia.textContent, cjk.rightMarginalia.viewport);
        const iBody1 = rR.blocks.findIndex((b) => /Main body paragraph/.test(b.text));
        const iBody2 = rR.blocks.findIndex((b) => /Main second paragraph/.test(b.text));
        const iNote = rR.blocks.findIndex((b) => /Appendix B/.test(b.text));
        if (!(iBody1 >= 0 && iBody1 < iBody2 && iBody2 < iNote)) {
          bad.push(`rightOrder(b1=${iBody1},b2=${iBody2},note=${iNote})`);
        } else if (rR.blocks[iNote].role !== 'marginalia') {
          bad.push(`right role=${rR.blocks[iNote].role}`);
        } else if (rR.blocks[iNote].tier === rR.blocks[iBody1].tier) {
          bad.push('right marginalia shared body tier');
        }

        const rL = extractDigitalBlocks(cjk.leftMarginalia.textContent, cjk.leftMarginalia.viewport);
        const iMainL = rL.blocks.findIndex((b) => /primary narrative/.test(b.text));
        const iGlossL = rL.blocks.findIndex((b) => /Gloss 1/.test(b.text));
        if (!(iMainL >= 0 && iGlossL > iMainL)) {
          bad.push(`leftOrder(main=${iMainL},gloss=${iGlossL})`);
        } else if (rL.blocks[iGlossL].role !== 'marginalia') {
          bad.push(`left role=${rL.blocks[iGlossL].role}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['landscape two-up spreads assign spreadHalf in LTR/vertical-rl order & resolveOverlayWritingMode chooses axis cleanly', 3, () => {
        if (typeof resolveOverlayWritingMode !== 'function') {
          return { pass: false, detail: 'resolveOverlayWritingMode not exported from layout.js' };
        }
        const bad = [];
        const rLtr = extractDigitalBlocks(cjk.twoUpSpreadLtr.textContent, cjk.twoUpSpreadLtr.viewport);
        const iLeft = rLtr.blocks.findIndex((b) => /Left page opening/.test(b.text));
        const iRight = rLtr.blocks.findIndex((b) => /Right page recto/.test(b.text));
        if (!(iLeft >= 0 && iRight > iLeft && rLtr.blocks[iLeft].spreadHalf === 'left' && rLtr.blocks[iRight].spreadHalf === 'right')) {
          bad.push(`ltrSpread(L=${iLeft}/${rLtr.blocks[iLeft]?.spreadHalf},R=${iRight}/${rLtr.blocks[iRight]?.spreadHalf})`);
        }

        const rV = extractDigitalBlocks(cjk.twoUpSpreadVerticalRtl.textContent, cjk.twoUpSpreadVerticalRtl.viewport);
        const iVR = rV.blocks.findIndex((b) => /右ページ/.test(b.text));
        const iVL = rV.blocks.findIndex((b) => /左ページ/.test(b.text));
        if (!(iVR >= 0 && iVL > iVR && rV.blocks[iVR].spreadHalf === 'right' && rV.blocks[iVL].spreadHalf === 'left')) {
          bad.push(`vSpread(R=${iVR}/${rV.blocks[iVR]?.spreadHalf},L=${iVL}/${rV.blocks[iVL]?.spreadHalf})`);
        }

        const wideVert = { writingMode: 'vertical-rl', size: 12, box: { x: 100, y: 80, w: 180, h: 400 } };
        const narrowVert = { writingMode: 'vertical-rl', size: 12, box: { x: 40, y: 80, w: 22, h: 240 } };
        const horizBlk = { size: 12, box: { x: 40, y: 80, w: 300, h: 60 } };
        if (resolveOverlayWritingMode(wideVert, 'ja') !== 'vertical-rl') bad.push('wideVert->ja!=vertical-rl');
        if (resolveOverlayWritingMode(wideVert, 'zh-CN') !== 'vertical-rl') bad.push('wideVert->zh!=vertical-rl');
        if (resolveOverlayWritingMode(wideVert, 'en') !== 'horizontal-tb') bad.push('wideVert->en!=horizontal-tb');
        if (resolveOverlayWritingMode(narrowVert, 'en') !== 'vertical-rl') bad.push('narrowVert->en!=vertical-rl');
        if (resolveOverlayWritingMode(horizBlk, 'ja') !== 'horizontal-tb') bad.push('horiz->ja!=horizontal-tb');
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  cases.push(await runCase('layout.arxiv-latex-fidelity', 'Real-world LaTeX/arXiv fidelity (super/subscripts, tight booktabs tables, multi-fn equations, noise obstacles, font hints, digital tiers/align)', 18, (() => {
    const arx8 = makePhase8ArxivFixtures();
    const maxPairOverlap = (blocks) => {
      let worst = 0;
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          worst = Math.max(worst, boxOverlapArea(blocks[i].box, blocks[j].box));
        }
      }
      return worst;
    };
    return [
      ['LaTeX prose with -3.6pt 0.7x superscripts (d^2, 10^-9), +2pt subscripts & -7.5pt surd stays 1 intact block with zero dropped tokens', 3, () => {
        const res = extractDigitalBlocks(arx8.inlineScriptsProse.textContent, arx8.inlineScriptsProse.viewport, { preserveTechnical: true });
        const bad = [];
        if (!res.isDigital) bad.push('misclassified as scan');
        if (res.blocks.length !== 1) {
          bad.push(`expected 1 intact block, got ${res.blocks.length} (${res.blocks.map((b) => JSON.stringify(b.text.slice(0, 28))).join(', ')})`);
        } else {
          const blk = res.blocks[0];
          const t = blk.text;
          if (blk.preserve === true) bad.push('inline-math prose falsely flagged preserve=true');
          if (!/We scale the dot products/.test(t) || !/multi-head attention sublayers\./.test(t)) bad.push('prose opening/closing truncated');
          if (!/√/.test(t)) bad.push('dropped -7.5pt surd (√)');
          if (!/d\s*k\b/.test(t)) bad.push('dropped +2pt subscript (d_k)');
          if (!/d\s*2\b/.test(t)) bad.push('dropped -3.6pt superscript (d^2)');
          if (!/10\s*[−-]9\b/.test(t)) bad.push('dropped -3.6pt superscript (10^-9)');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['tight 1.15x 4-col booktabs table (with n^2/10^20 cells & 2-line headers) keeps per-cell separation, row-major order before heading & non-label kind', 3, () => {
        const fx = arx8.tightBooktabsTable;
        const res = extractDigitalBlocks(fx.textContent, fx.viewport, { preserveTechnical: true });
        const bad = [];
        if (!res.isDigital) return { pass: false, detail: 'booktabs page misclassified as scan' };
        const cellRes = [
          /Self-Attention/, /O\(n\s*2\s*·\s*d\)/, /Constant Ops/, /10\s*20\s*FLOPs/,
          /Recurrent/, /O\(n\s*·\s*d\s*2\)/, /Linear Ops/, /10\s*19\s*FLOPs/,
          /Convolutional/, /O\(k\s*·\s*n\s*·\s*d\s*2\)/, /Local Kernel/, /10\s*18\s*FLOPs/,
        ];
        const merged = res.blocks.filter((b) => cellRes.filter((re) => re.test(b.text)).length > 1);
        if (merged.length > 0) bad.push(`merged ${merged.length} table cell blob(s): "${merged[0].text.slice(0, 50)}"`);
        const indices = cellRes.map((re) => res.blocks.findIndex((b) => re.test(b.text)));
        const missingCount = indices.filter((idx) => idx < 0).length;
        if (missingCount > 0) bad.push(`missing ${missingCount}/12 data cells`);
        let rowMajor = missingCount === 0;
        for (let i = 1; rowMajor && i < indices.length; i++) {
          if (indices[i] <= indices[i - 1]) rowMajor = false;
        }
        if (missingCount === 0 && !rowMajor) bad.push(`non-row-major order: [${indices.join(',')}]`);
        const headIdx = res.blocks.findIndex((b) => b.text.includes(fx.headingNeedle));
        if (headIdx < 0) bad.push('missing following heading');
        else if (missingCount === 0 && indices.some((idx) => idx >= headIdx)) {
          bad.push(`table cell ordered after heading (headIdx=${headIdx}, maxCell=${Math.max(...indices)})`);
        }
        const promotedLabels = res.blocks.filter((b) => b.kind === 'label' && b.box.y < 200);
        if (promotedLabels.length > 0) {
          bad.push(`table cell promoted to label: ${promotedLabels.map((b) => b.text).join(',')}`);
        }
        const ov = maxPairOverlap(res.blocks);
        if (ov > 0.5) bad.push(`maxOverlap=${ov.toFixed(1)}`);
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['multi-function display equations & split exponents preserve while flush-left sentence-ending inline-math tail stays translatable', 3, () => {
        const fx = arx8.equationsAndInlineTail;
        const res = extractDigitalBlocks(fx.textContent, fx.viewport, { preserveTechnical: true });
        const bad = [];
        const mhBlk = res.blocks.find((b) => /MultiHead/.test(b.text));
        const whereBlk = res.blocks.find((b) => /where\s+head/i.test(b.text));
        const peBlk = res.blocks.find((b) => /sin\(pos/.test(b.text));
        const leakedExp = res.blocks.find((b) => !b.preserve && (/(?:2i\s*\/\s*d|d\s*model)/i.test(b.text)));
        const tailBlk = res.blocks.find((b) => /warmup_steps\s*=\s*4000\./.test(b.text));

        if (!mhBlk || mhBlk.preserve !== true || mhBlk.preserveReason !== 'math') {
          bad.push(`MultiHead not preserved (found=${!!mhBlk},preserve=${mhBlk?.preserve},reason=${mhBlk?.preserveReason})`);
        }
        if (!whereBlk || whereBlk.preserve !== true || whereBlk.preserveReason !== 'math') {
          bad.push(`where head_i not preserved (found=${!!whereBlk},preserve=${whereBlk?.preserve},reason=${whereBlk?.preserveReason})`);
        }
        if (!peBlk || peBlk.preserve !== true || peBlk.preserveReason !== 'math') {
          bad.push(`PE equation not preserved (found=${!!peBlk},preserve=${peBlk?.preserve})`);
        }
        if (leakedExp) bad.push(`split exponent leaked as translatable block: "${leakedExp.text}"`);
        if (!tailBlk) bad.push('inline-math tail warmup_steps=4000. missing');
        else if (tailBlk.preserve === true) bad.push('flush-left inline-math tail warmup_steps=4000. falsely preserved');
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['isNoiseText-dropped cells (O(1), numeric 28.4) act as invisible computeSafeSlack obstacles with 0 cover expansion over them', 3, async () => {
        const fx = arx8.droppedNoiseObstacles;
        const res = extractDigitalBlocks(fx.textContent, fx.viewport);
        const bad = [];
        const translatableNoise = res.blocks.filter((b) => !b.preserve && !b.hidden && /^(?:O\(1\)|28\.4)$/.test(b.text.trim()));
        if (translatableNoise.length > 0) {
          bad.push(`noise cell emitted as translatable: ${translatableNoise.map((b) => b.text).join(',')}`);
        }
        const withBg = res.blocks.map((b) => ({
          ...b,
          bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true },
          tr: `${b.text} — expanded translated description requiring extra vertical breathing room below`,
        }));
        const slack = computeSafeSlack(withBg, fx.viewport.height);
        const seqBlk = withBg.find((b) => /Sequential Operations/.test(b.text));
        const bleuBlk = withBg.find((b) => /BLEU Score/.test(b.text));
        const freeBlk = withBg.find((b) => /Unobstructed Summary/.test(b.text));
        if (!seqBlk || !bleuBlk || !freeBlk) {
          return { pass: false, detail: `missing headers (seq=${!!seqBlk},bleu=${!!bleuBlk},free=${!!freeBlk})` };
        }
        const seqBottom = seqBlk.box.y + seqBlk.box.h + (slack.get(seqBlk.id) || 0);
        const bleuBottom = bleuBlk.box.y + bleuBlk.box.h + (slack.get(bleuBlk.id) || 0);
        const freeSlack = slack.get(freeBlk.id) || 0;
        if (seqBottom > fx.o1TopY - 1) {
          bad.push(`Sequential Operations slack expanded over O(1) (${seqBottom.toFixed(1)} > ${(fx.o1TopY - 1).toFixed(1)})`);
        }
        if (bleuBottom > fx.numTopY - 1) {
          bad.push(`BLEU Score slack expanded over 28.4 (${bleuBottom.toFixed(1)} > ${(fx.numTopY - 1).toFixed(1)})`);
        }
        if (freeSlack < 5) {
          bad.push(`unobstructed control lost slack (${freeSlack})`);
        }
        const d = await PDFDocument.create();
        d.addPage([fx.viewport.width, fx.viewport.height]);
        const orig = await d.save();
        const out = await exportPdf(orig, new Map([[1, withBg]]), { mode: 'overlay' });
        const ops = await extractPdfPageOps(out, 0);
        const topRects = ops.fillRects.map((r) => ({ x: r.x, y: fx.viewport.height - r.y - r.h, w: r.w, h: r.h }));
        for (const r of topRects) {
          if (boxOverlapArea(r, fx.o1Box) > 0.5) bad.push(`exportPdf cover rect overlapped O(1)`);
          if (boxOverlapArea(r, fx.numBox) > 0.5) bad.push(`exportPdf cover rect overlapped 28.4`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['parseFontHints classifies NimbusRomNo9L-{Regu,Medi,ReguItal}, CMR10, CMBX10, CMTI10 & CMBSY10 accurately under generic sans-serif', 3, () => {
        if (typeof parseFontHints !== 'function') {
          return { pass: false, detail: 'parseFontHints not exported from layout.js' };
        }
        const bad = [];
        for (const c of arx8.fontHintCases) {
          const got = parseFontHints(c.fontName, c.style);
          if (got.family !== c.exp.family || got.bold !== c.exp.bold || got.italic !== c.exp.italic || got.isMathFont !== c.exp.isMathFont) {
            bad.push(`${c.name}: got(${got.family},b=${got.bold},i=${got.italic},m=${got.isMathFont}) exp(${c.exp.family},b=${c.exp.bold},i=${c.exp.italic},m=${c.exp.isMathFont})`);
          }
        }
        return { pass: bad.length === 0, detail: bad.slice(0, 4).join('; ') };
      }],
      ['born-digital harmonizeTiers keeps 12pt headings, 10pt body & 9pt footnotes distinct and inferAlign rejects sub-4pt jitter as center', 3, () => {
        const fx = arx8.digitalTiersAndAlign;
        const bad = [];
        const direct = harmonizeTiers(fx.directTierBlocks.map((b) => ({ ...b })));
        const [dHead, dBody1, dBody2, dFoot] = direct;
        if (dHead.tier === dBody1.tier || dBody1.tier !== dBody2.tier || dBody1.tier === dFoot.tier || dHead.tier === dFoot.tier) {
          bad.push(`direct digital tiers collapsed: [${direct.map((b) => `${b.size}pt:t${b.tier}`).join(', ')}]`);
        }
        if (!(dHead.size >= 11.5 && dBody1.size >= 9.5 && dBody1.size <= 10.5 && dFoot.size <= 9.3)) {
          bad.push(`direct digital sizes distorted: [${direct.map((b) => b.size).join(', ')}]`);
        }
        const res = extractDigitalBlocks(fx.textContent, fx.viewport);
        const titleBlk = res.blocks.find((b) => /Attention Mechanisms/.test(b.text));
        const headBlk = res.blocks.find((b) => /3 Model Architecture/.test(b.text));
        const bodyBlk = res.blocks.find((b) => /Most competitive neural/.test(b.text));
        const footBlk = res.blocks.find((b) => /1Equal contribution/.test(b.text));
        if (!titleBlk || !headBlk || !bodyBlk || !footBlk) {
          bad.push(`missing blocks (title=${!!titleBlk},head=${!!headBlk},body=${!!bodyBlk},foot=${!!footBlk})`);
        } else {
          if (headBlk.tier === bodyBlk.tier || bodyBlk.tier === footBlk.tier || headBlk.tier === footBlk.tier) {
            bad.push(`extracted digital tiers collapsed (head=${headBlk.size}pt:t${headBlk.tier}, body=${bodyBlk.size}pt:t${bodyBlk.tier}, foot=${footBlk.size}pt:t${footBlk.tier})`);
          }
          if (bodyBlk.align === 'center') {
            bad.push(`full-width justified prose with 0.8pt jitter falsely marked align='center'`);
          }
          if (titleBlk.align !== 'center') {
            bad.push(`genuinely centered 2-line title lost align='center' (got ${titleBlk.align})`);
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  cases.push(await runCase('layout.realbook-ocr-regressions', 'Real-book OCR regressions (tight-leading para, h=14pt scanner URL, wide dark brushstroke & narrow-justified 1-letter OCR)', 12, (() => {
    const ocr8 = makePhase8RealBookOcrFixtures();
    const maxPairOverlap = (blocks) => {
      let worst = 0;
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          worst = Math.max(worst, boxOverlapArea(blocks[i].box, blocks[j].box));
        }
      }
      return worst;
    };
    return [
      ['tightly-leaded 10-line OCR paragraph (h=18pt, pitch=15pt, 3pt overlap) clusters into 1 dehyphenated block while keeping a)/b)/c) rows separate', 3, () => {
        const fx = ocr8.tightLeadingOcr;
        const blocks = groupOcrItems(fx.items, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH);
        const bad = [];
        const paraBlks = blocks.filter((b) => b.box.y < 380);
        if (paraBlks.length !== 1) {
          bad.push(`tight 10-line OCR para shattered into ${paraBlks.length} block(s)`);
        } else {
          const p = paraBlks[0];
          if (p.lines.length !== 10) bad.push(`expected 10 lines, got ${p.lines.length}`);
          for (const w of fx.expectedJoinedWords) {
            if (!p.text.includes(w)) bad.push(`broken hyphen word missing "${w}"`);
          }
          if (/phy-|complète-|systémati-|progres-|équili-/.test(p.text)) {
            bad.push('mid-word hyphen fragment remained');
          }
        }
        const qBlk = blocks.find((b) => /Comment évaluez-vous/.test(b.text));
        const aBlk = blocks.find((b) => /très difficile/.test(b.text));
        const bBlk = blocks.find((b) => /assez dur/.test(b.text));
        const cBlk = blocks.find((b) => /facile/.test(b.text));
        if (!(qBlk && aBlk && bBlk && cBlk && qBlk !== aBlk && aBlk !== bBlk && bBlk !== cBlk)) {
          bad.push('multi-choice a)/b)/c) row swallowed or lost');
        }
        const ov = maxPairOverlap(blocks);
        if (ov > 0.5) bad.push(`maxOverlap=${ov.toFixed(1)}`);
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['OCR extreme-edge (h=14pt, cy=0.989*H) scanner-URL footer is dropped without dropping body prose or mid-page URLs', 3, () => {
        const fxBody = ocr8.ocrScannerUrlWithBody;
        const fxEdge = ocr8.ocrScannerUrlEdgeOnly;
        const bBody = groupOcrItems(fxBody.items, fxBody.canvasW, fxBody.canvasH, fxBody.pageW, fxBody.pageH);
        const bEdge = groupOcrItems(fxEdge.items, fxEdge.canvasW, fxEdge.canvasH, fxEdge.pageW, fxEdge.pageH);
        const bad = [];
        if (bBody.some((b) => /scanpapyrus/i.test(b.text))) bad.push('edge h=14pt scanpapyrus footer leaked with body');
        if (!bBody.some((b) => /rythme contrôlé/.test(b.text))) bad.push('body prose dropped');
        if (!bBody.some((b) => /www\.example\.org\/guide/.test(b.text))) bad.push('in-body URL sentence falsely dropped');
        if (bEdge.length !== 0) bad.push(`edge-only scanner URLs leaked ${bEdge.length} block(s)`);
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['wide (w > 0.45*pageW) 4-line stacked dark brushstroke OCR callout clusters into 1 dark prose block while narrow POSITION BASSE stays label', 3, () => {
        const fx = ocr8.wideDarkBrushstroke;
        const blocks = groupOcrItems(fx.items, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH, fx.isDarkFn);
        const bad = [];
        const brushBlks = blocks.filter((b) => b.box.y >= 540);
        if (brushBlks.length !== 1) {
          bad.push(`wide dark brushstroke callout shattered into ${brushBlks.length} block(s) (kinds=${brushBlks.map((b) => b.kind).join(',')})`);
        } else {
          const br = brushBlks[0];
          if (br.kind !== 'prose') bad.push(`wide dark callout kind=${br.kind} (expected prose)`);
          if (br.lines.length !== 4) bad.push(`wide dark callout lines=${br.lines.length} (expected 4)`);
          if (!/Maintenez toujours/.test(br.text) || !/respiration naturelle\./.test(br.text)) {
            bad.push('wide dark callout text incomplete');
          }
        }
        const badge = blocks.find((b) => /POSITION BASSE/.test(b.text));
        if (!badge || badge.kind !== 'label') {
          bad.push(`narrow POSITION BASSE badge wrong (found=${!!badge},kind=${badge?.kind})`);
        }
        const body = blocks.find((b) => /phase excentrique/.test(b.text));
        if (!body || body.kind !== 'prose') bad.push('white-paper body prose missing or wrong kind');
        const ov = maxPairOverlap(blocks);
        if (ov > 0.5) bad.push(`maxOverlap=${ov.toFixed(1)}`);
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['narrow-justified OCR with 1-letter word (1.15x–1.45x refH gap) merges intact while dropping standalone 1-letter ornament & page number', 3, () => {
        const canvasW = 900, canvasH = 1274, pageW = 595, pageH = 842;
        const toCx = (pt) => pt * (canvasW / pageW);
        const toCy = (pt) => pt * (canvasH / pageH);
        const bad = [];

        const casesSpec = [
          {
            name: 'fr-narrow',
            ornament: 'C',
            pageNum: '440',
            expectedLine: 'Tenez-vous à la',
            expectedTextRe: /Tenez-vous à la barre\./,
            orphanWord: 'la',
            raw: [
              { text: 'C', score: 0.99, x0: toCx(87), y0: toCy(70), x1: toCx(113), y1: toCy(104) },
              { text: 'Tenez-vous', score: 0.99, x0: toCx(87), y0: toCy(140), x1: toCx(190), y1: toCy(155) },
              { text: 'à', score: 0.98, x0: toCx(209.5), y0: toCy(140.25), x1: toCx(223.5), y1: toCy(154.75) },
              { text: 'la', score: 0.98, x0: toCx(241), y0: toCy(140.25), x1: toCx(257), y1: toCy(154.75) },
              { text: 'barre.', score: 0.99, x0: toCx(87), y0: toCy(158), x1: toCx(132), y1: toCy(173) },
              { text: 'Gardez toujours les coudes', score: 0.98, x0: toCx(87), y0: toCy(176), x1: toCx(257), y1: toCy(191) },
              { text: 'alignés sous vos épaules.', score: 0.98, x0: toCx(87), y0: toCy(194), x1: toCx(257), y1: toCy(209) },
              { text: '440', score: 0.99, x0: toCx(87), y0: toCy(790), x1: toCx(114), y1: toCy(804) },
            ],
          },
          {
            name: 'en-narrow',
            ornament: 'M',
            pageNum: '128',
            expectedLine: 'Hold-tight a bar',
            expectedTextRe: /Hold-tight a bar firmly\./,
            orphanWord: 'bar',
            raw: [
              { text: 'M', score: 0.99, x0: toCx(87), y0: toCy(70), x1: toCx(113), y1: toCy(104) },
              { text: 'Hold-tight', score: 0.99, x0: toCx(87), y0: toCy(140), x1: toCx(182), y1: toCy(155) },
              { text: 'a', score: 0.98, x0: toCx(203), y0: toCy(140.25), x1: toCx(216), y1: toCy(154.75) },
              { text: 'bar', score: 0.98, x0: toCx(234), y0: toCy(140.25), x1: toCx(257), y1: toCy(154.75) },
              { text: 'firmly.', score: 0.99, x0: toCx(87), y0: toCy(158), x1: toCx(136), y1: toCy(173) },
              { text: 'Keep your elbows aligned', score: 0.98, x0: toCx(87), y0: toCy(176), x1: toCx(257), y1: toCy(191) },
              { text: 'directly below shoulders.', score: 0.98, x0: toCx(87), y0: toCy(194), x1: toCx(257), y1: toCy(209) },
              { text: '128', score: 0.99, x0: toCx(87), y0: toCy(790), x1: toCx(114), y1: toCy(804) },
            ],
          },
        ];

        for (const sc of casesSpec) {
          const blocks = groupOcrItems(sc.raw, canvasW, canvasH, pageW, pageH);
          const first = blocks.find((b) => b.text.includes(sc.expectedLine));
          if (!first) {
            bad.push(`${sc.name}: missing joined line "${sc.expectedLine}" (got ${JSON.stringify(blocks.map((b) => b.text.slice(0, 28)))})`);
          } else {
            if (!sc.expectedTextRe.test(first.text)) {
              bad.push(`${sc.name}: sentence broken "${first.text.slice(0, 48)}"`);
            }
            if (first.lines.length !== 2 || !(first.lines[0].w >= 165)) {
              bad.push(`${sc.name}: line1 not merged across 170pt col (lines=${first.lines.length}, w0=${first.lines[0]?.w})`);
            }
          }
          if (blocks.some((b) => b.text.trim() === sc.orphanWord || b.text.trim().length <= 2)) {
            bad.push(`${sc.name}: orphan trailing short-word block emitted`);
          }
          if (blocks.some((b) => b.text.trim() === sc.ornament)) {
            bad.push(`${sc.name}: standalone ornament "${sc.ornament}" leaked`);
          }
          if (blocks.some((b) => b.text.includes(sc.pageNum))) {
            bad.push(`${sc.name}: page number "${sc.pageNum}" leaked`);
          }
          const ov = maxPairOverlap(blocks);
          if (ov > 0.5) bad.push(`${sc.name}: maxOverlap=${ov.toFixed(1)}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  cases.push(await runCase('layout.narrow-ocr-zerogap-paragraphs', 'Narrow-column zero-gap OCR paragraph breaks, semicolon bullet separation & wrapped-line/abbreviation guards', 10, (() => {
    const canvasW = 900, canvasH = 1274, pageW = 595, pageH = 842;
    const toCx = (pt) => pt * (canvasW / pageW);
    const toCy = (pt) => pt * (canvasH / pageH);
    const mk = (text, x0, y0, x1, h) => ({
      text,
      score: 0.98,
      x0: toCx(x0),
      y0: toCy(y0),
      x1: toCx(x1),
      y1: toCy(y0 + h),
    });
    const maxPairOverlap = (blocks) => {
      let worst = 0;
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          worst = Math.max(worst, boxOverlapArea(blocks[i].box, blocks[j].box));
        }
      }
      return worst;
    };
    return [
      ['narrow-column (w=166pt, refH=17pt) zero-gap OCR paragraphs split cleanly when next first word fits in rightGap', 4, () => {
        const raw = [
          mk('Positionnez vos mains fermement', 87, 120.0, 253, 17.0),
          mk('sur le bord stable du support et', 87, 139.5, 253, 17.0),
          mk('au-dessus de la barre.', 87, 159.0, 221, 17.0),
          mk('Les coudes restent toujours proches du', 87, 178.5, 253, 17.0),
          mk('corps en fin de série.', 87, 198.0, 210, 17.0),
          mk('Un rythme lent et maîtrisé améliore', 87, 217.5, 253, 17.0),
          mk('nettement la posture globale.', 87, 237.0, 225, 17.0),
        ];
        const blocks = groupOcrItems(raw, canvasW, canvasH, pageW, pageH);
        const ov = maxPairOverlap(blocks);
        const ok = blocks.length === 3 &&
          ov <= 0.5 &&
          /^Positionnez.*au-dessus de la barre\.$/.test(blocks[0].text) &&
          /^Les coudes.*corps en fin de série\.$/.test(blocks[1].text) &&
          /^Un rythme.*posture globale\.$/.test(blocks[2].text);
        return {
          pass: ok,
          detail: ok ? '' : `blocks=${blocks.length} ov=${ov.toFixed(1)} texts=${JSON.stringify(blocks.map((b) => b.text.slice(0, 32)))}`,
        };
      }],
      ['semicolon-terminated OCR bullet items (omitted bullet glyph, zero gap, lowercase starts) separate cleanly', 3, () => {
        const raw = [
          mk('inspirez calmement lors de la descente', 87, 120, 297, 15.0),
          mk('sans cambrer le dos ;', 87, 138, 222, 15.0),
          mk('en gardant les épaules basses durant la', 87, 156, 297, 15.0),
          mk('phase de poussée ;', 87, 174, 212, 15.0),
          mk('puis revenez lentement en position haute', 87, 192, 297, 15.0),
          mk('sans bloquer les articulations.', 87, 210, 245, 15.0),
        ];
        const blocks = groupOcrItems(raw, canvasW, canvasH, pageW, pageH);
        const ov = maxPairOverlap(blocks);
        const ok = blocks.length === 3 &&
          ov <= 0.5 &&
          /sans cambrer le dos ;$/.test(blocks[0].text) &&
          /^en gardant.*phase de poussée ;$/.test(blocks[1].text) &&
          /^puis revenez.*articulations\.$/.test(blocks[2].text);
        return {
          pass: ok,
          detail: ok ? '' : `blocks=${blocks.length} ov=${ov.toFixed(1)} texts=${JSON.stringify(blocks.map((b) => b.text.slice(0, 32)))}`,
        };
      }],
      ['anti-false-split guards keep wrapped mid-paragraph lines & Dr./M./p./cf. abbreviations unified', 3, () => {
        const bad = [];
        const wrappedRaw = [
          mk('Les exercices doivent être réalisés', 87, 120.0, 257, 16.5),
          mk('avec une technique irréprochable.', 87, 139.0, 230, 16.5),
          mk('Progressivement augmentez le nombre', 87, 158.0, 257, 16.5),
          mk('de répétitions à chaque séance.', 87, 177.0, 224, 16.5),
        ];
        const wrappedBlocks = groupOcrItems(wrappedRaw, canvasW, canvasH, pageW, pageH);
        if (wrappedBlocks.length !== 1 || wrappedBlocks[0].lines.length !== 4) {
          bad.push(`wrapped split into ${wrappedBlocks.length} blocks`);
        }
        const abbrevRaw = [
          mk('Consultez les recommandations détaillées', 87, 120.0, 297, 15.0),
          mk('dans le manuel pratique p.', 87, 137.5, 266, 15.0),
          mk('42 selon les travaux menés par le Dr.', 87, 155.0, 266, 15.0),
          mk('de la clinique sportive locale cf.', 87, 172.5, 266, 15.0),
          mk('le protocole décrit par M.', 87, 190.0, 266, 15.0),
          mk('et ses collègues en annexe finale.', 87, 207.5, 245, 15.0),
        ];
        const abbrevBlocks = groupOcrItems(abbrevRaw, canvasW, canvasH, pageW, pageH);
        if (abbrevBlocks.length !== 1 || abbrevBlocks[0].lines.length !== 6) {
          bad.push(`abbreviations split into ${abbrevBlocks.length} blocks`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  cases.push(await runCase('layout.heron-deep-scan-layout', 'Opt-in Docling Heron ONNX deep scan layout (preprocessForLayout, decodeHeronDetections, postprocessed contract & layoutRegions OCR clustering)', 16, (() => {
    const fx = makeHeronDeepScanFixture();
    const preprocessForLayout = backgroundMod.preprocessForLayout;
    const decodeHeronDetections = ocrMod?.decodeHeronDetections;
    const decodeHeronPostprocessedDetections = ocrMod?.decodeHeronPostprocessedDetections;
    const detectLayoutRegions = ocrMod?.detectLayoutRegions;
    const normalizeHeronLabel = ocrMod?.normalizeHeronLabel;
    const maxPairOverlap = (blocks) => {
      let worst = 0;
      for (let i = 0; i < blocks.length; i++) {
        for (let j = i + 1; j < blocks.length; j++) {
          worst = Math.max(worst, boxOverlapArea(blocks[i].box, blocks[j].box));
        }
      }
      return worst;
    };
    const regionIou = (a, b) => {
      const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
      const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
      if (ox <= 0 || oy <= 0) return 0;
      const inter = ox * oy;
      const union = a.w * a.h + b.w * b.h - inter;
      return union > 0 ? inter / union : 0;
    };
    return [
      ['preprocessForLayout resizes RGBA to NCHW Float32/Uint8 tensors with rescale, ImageNet normalize & non-mutation', 3, () => {
        if (typeof preprocessForLayout !== 'function') {
          return { pass: false, detail: 'preprocessForLayout not exported from background.js' };
        }
        const bad = [];
        const snap = fx.rgba.slice();
        const defOut = preprocessForLayout(fx.rgba, fx.imgW, fx.imgH);
        if (fx.rgba.some((v, i) => v !== snap[i])) bad.push('mutated source rgba');
        if (!(defOut.tensor instanceof Float32Array) || defOut.dims.join(',') !== '1,3,640,640' || defOut.tensor.length !== 3 * 640 * 640) {
          bad.push(`default 640x640 tensor shape invalid (${defOut.dims?.join(',')})`);
        }
        const f64 = preprocessForLayout(fx.rgba, fx.imgW, fx.imgH, { targetW: 64, targetH: 64, doRescale: true });
        let minV = Infinity;
        let maxV = -Infinity;
        for (let i = 0; i < f64.tensor.length; i++) {
          const v = f64.tensor[i];
          if (!Number.isFinite(v)) { bad.push('non-finite float32 value'); break; }
          if (v < minV) minV = v;
          if (v > maxV) maxV = v;
        }
        if (!(minV >= 0 && maxV <= 1.0001)) bad.push(`float32 rescale out of [0,1]: [${minV}, ${maxV}]`);
        const plane = 64 * 64;
        const topIdx = 2 * 64 + 32;
        if (Math.abs(f64.tensor[topIdx] - 24 / 255) > 0.03 || Math.abs(f64.tensor[plane * 2 + topIdx] - 52 / 255) > 0.03) {
          bad.push(`top dark header channel mismatch: r=${f64.tensor[topIdx].toFixed(3)} b=${f64.tensor[plane * 2 + topIdx].toFixed(3)}`);
        }
        const u8 = preprocessForLayout(fx.rgba, fx.imgW, fx.imgH, { targetW: 64, targetH: 64, dtype: 'uint8', do_rescale: false });
        if (!(u8.tensor instanceof Uint8Array) || u8.tensor.length !== 3 * 64 * 64 || Math.abs(u8.tensor[topIdx] - 24) > 3) {
          bad.push(`uint8 tensor mismatch: type=${u8.tensor?.constructor?.name} topR=${u8.tensor?.[topIdx]}`);
        }
        const normOut = preprocessForLayout(fx.rgba, fx.imgW, fx.imgH, {
          targetW: 32,
          targetH: 32,
          do_rescale: true,
          do_normalize: true,
          image_mean: [0.485, 0.456, 0.406],
          image_std: [0.229, 0.224, 0.225],
        });
        const expTopR = (24 / 255 - 0.485) / 0.229;
        if (Math.abs(normOut.tensor[1 * 32 + 16] - expTopR) > 0.08) {
          bad.push(`ImageNet normalized value mismatch: got=${normOut.tensor[1 * 32 + 16].toFixed(3)} exp=${expTopR.toFixed(3)}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['decodeHeronDetections enforces stable sigmoid (not softmax), NMS suppression, label normalization & clamping', 3, async () => {
        if (typeof decodeHeronDetections !== 'function' || typeof detectLayoutRegions !== 'function' || typeof normalizeHeronLabel !== 'function') {
          return { pass: false, detail: 'Heron exports missing from ocr.js' };
        }
        const bad = [];
        if (normalizeHeronLabel('section_header') !== 'Section-header' || normalizeHeronLabel('page_footer') !== 'Page-footer' || normalizeHeronLabel('key_value_region') !== 'Key-Value Region') {
          bad.push('normalizeHeronLabel failed canonical snake_case mapping');
        }
        const regs = decodeHeronDetections(fx.logits, fx.predBoxes, fx.pageW, fx.pageH, { id2label: fx.id2label });
        if (regs.length !== 15) {
          bad.push(`expected 15 surviving regions (17 queries - 1 NMS dup - 1 low score), got ${regs.length}`);
        }
        for (let i = 1; i < regs.length; i++) {
          if (regs[i].score > regs[i - 1].score + 1e-9) {
            bad.push(`detections not sorted descending at idx ${i}`);
            break;
          }
        }
        const pics = regs.filter((r) => r.label === 'Picture');
        if (pics.length !== 2) {
          bad.push(`NMS failed on duplicate Picture: expected 2 Pictures, got ${pics.length}`);
        } else if (regionIou(pics[0], pics[1]) >= 0.55) {
          bad.push(`remaining Pictures exceed NMS IoU bound: ${regionIou(pics[0], pics[1]).toFixed(2)}`);
        }
        const sigHit = regs.find((r) => r.label === 'Section-header');
        if (!sigHit || Math.abs(sigHit.score - fx.sigmoidExpectedScore) > 1e-4) {
          bad.push(`sigmoid discriminator failed (got ${sigHit?.score}, exp ${fx.sigmoidExpectedScore.toFixed(5)})`);
        }
        const foot = regs.find((r) => r.label === 'Page-footer');
        if (!foot || foot.x < 0 || foot.y < 0 || foot.x + foot.w > fx.pageW + 1e-4 || foot.y + foot.h > fx.pageH + 1e-4) {
          bad.push(`Page-footer out-of-bounds clamping failed: ${JSON.stringify(foot)}`);
        }
        const rawDetected = await detectLayoutRegions({ data: fx.rgba, width: fx.imgW, height: fx.imgH }, fx.pageW, fx.pageH, {
          detector: () => ({ logits: fx.logits, predBoxes: fx.predBoxes, id2label: fx.id2label }),
        });
        if (rawDetected.length !== regs.length) {
          bad.push(`detectLayoutRegions raw logits hook count mismatch: ${rawDetected.length} vs ${regs.length}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['decodeHeronPostprocessedDetections handles BigInt64Array labels, [w,h] origTargetSizes scaling, OOB clamping & cross-class NMS', 4, async () => {
        if (typeof decodeHeronPostprocessedDetections !== 'function' || typeof detectLayoutRegions !== 'function') {
          return { pass: false, detail: 'decodeHeronPostprocessedDetections missing from ocr.js' };
        }
        const bad = [];
        const srcW = 900;
        const srcH = 1274;
        const pageW = 595;
        const pageH = 842;
        const labels = new BigInt64Array([7n, 10n, 6n, 9n, 9n, 4n, 9n]);
        const boxes = new Float32Array([
          60, 72, 720, 122,
          62, 71, 718, 123,
          90, 190, 810, 510,
          80, 590, 820, 690,
          82, 592, 818, 688,
          -14.5, 1230, 920.5, 1295,
          -20, -10, 40, 20,
        ]);
        const scores = new Float32Array([0.91, 0.38, 0.98, 0.96, 0.72, 0.52, 0.18]);
        const regs = decodeHeronPostprocessedDetections(labels, boxes, scores, pageW, pageH, {
          origTargetSizes: [srcW, srcH],
          id2label: fx.id2label,
        });
        if (regs.length !== 4) {
          bad.push(`expected 4 surviving regions after cross-class/same-class NMS + threshold drop, got ${regs.length} (${regs.map((r) => `${r.label}:${r.score.toFixed(2)}`).join(',')})`);
        }
        for (let i = 1; i < regs.length; i++) {
          if (regs[i].score > regs[i - 1].score + 1e-9) {
            bad.push(`postprocessed regions not sorted descending at idx ${i}`);
            break;
          }
        }
        const titles = regs.filter((r) => r.label === 'Title');
        const headers = regs.filter((r) => r.label === 'Section-header');
        if (titles.length !== 0 || headers.length !== 1) {
          bad.push(`cross-class NMS failed on overlapping section_header+title: headers=${headers.length} titles=${titles.length}`);
        }
        const texts = regs.filter((r) => r.label === 'Text');
        if (texts.length !== 1 || Math.abs(texts[0].score - 0.96) > 1e-4) {
          bad.push(`same-class NMS failed on duplicate Text: count=${texts.length} top=${texts[0]?.score}`);
        }
        const pic = regs.find((r) => r.label === 'Picture');
        const expPicX = 90 * (pageW / srcW);
        const expPicY = 190 * (pageH / srcH);
        const expPicW = 720 * (pageW / srcW);
        const expPicH = 320 * (pageH / srcH);
        if (!pic || Math.abs(pic.x - expPicX) > 0.2 || Math.abs(pic.y - expPicY) > 0.2 || Math.abs(pic.w - expPicW) > 0.2 || Math.abs(pic.h - expPicH) > 0.2) {
          bad.push(`origTargetSizes [w,h] scaling mismatch on Picture: got=${JSON.stringify(pic)} exp=[${expPicX.toFixed(2)},${expPicY.toFixed(2)},${expPicW.toFixed(2)},${expPicH.toFixed(2)}]`);
        }
        const foot = regs.find((r) => r.label === 'Page-footer');
        if (!foot || foot.x !== 0 || foot.y < 0 || Math.abs(foot.x + foot.w - pageW) > 1e-3 || Math.abs(foot.y + foot.h - pageH) > 1e-3) {
          bad.push(`OOB/negative coordinate clamping failed on Page-footer: ${JSON.stringify(foot)}`);
        }
        const hookRegs = await detectLayoutRegions({ data: fx.rgba, width: fx.imgW, height: fx.imgH }, pageW, pageH, {
          detector: () => ({
            labels,
            boxes,
            scores,
            origTargetSizes: [srcW, srcH],
            id2label: fx.id2label,
          }),
        });
        if (JSON.stringify(hookRegs) !== JSON.stringify(regs)) {
          bad.push(`detectLayoutRegions postprocessed detector hook diverged (${hookRegs.length} vs ${regs.length})`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['groupOcrItems({ layoutRegions }) drops Picture/Checkbox text + guards obstacle slack, preserves Formula/Code & keeps dark callout/Caption/Table', 2, () => {
        if (typeof decodeHeronDetections !== 'function') {
          return { pass: false, detail: 'decodeHeronDetections missing from ocr.js' };
        }
        const regs = decodeHeronDetections(fx.logits, fx.predBoxes, fx.pageW, fx.pageH, { id2label: fx.id2label });
        const blocks = groupOcrItems(fx.ocrItems, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH, fx.isDarkFn, {
          layoutRegions: regs,
          preserveTechnical: true,
        });
        const bad = [];
        for (const banned of ['Diagram Axis', 'Sensor Node Beta', 'Chart Legend', 'Yes']) {
          if (blocks.some((b) => b.text.includes(banned))) {
            bad.push(`Picture/Checkbox noise leaked: "${banned}"`);
          }
        }
        if (!blocks.some((b) => b.text.includes('FIGURE CALLOUT'))) bad.push('dark callout inside Picture was falsely dropped');
        if (!blocks.some((b) => b.text.includes('Figure 1: Spectral response'))) bad.push('overlapping Caption inside Picture was falsely dropped');
        const formBlk = blocks.find((b) => b.text.includes('L(theta)'));
        if (!formBlk || formBlk.preserve !== true || formBlk.preserveReason !== 'math') {
          bad.push(`Formula region not preserved: ${JSON.stringify(formBlk && { p: formBlk.preserve, r: formBlk.preserveReason })}`);
        }
        const codeBlk = blocks.find((b) => b.text.includes('emit_layout_barrier'));
        if (!codeBlk || codeBlk.preserve !== true || codeBlk.preserveReason !== 'code') {
          bad.push(`Code region not preserved: ${JSON.stringify(codeBlk && { p: codeBlk.preserve, r: codeBlk.preserveReason })}`);
        }
        const tableIndices = fx.tableCells.map((cell) => blocks.findIndex((b) => b.text === cell));
        if (tableIndices.some((idx) => idx < 0)) {
          bad.push(`Table region cells missing: ${fx.tableCells.filter((_, i) => tableIndices[i] < 0).join(',')}`);
        } else {
          for (let i = 1; i < tableIndices.length; i++) {
            if (tableIndices[i] <= tableIndices[i - 1]) {
              bad.push(`Table cells not in row-major order: [${tableIndices.join(',')}]`);
              break;
            }
          }
        }
        const withBg = blocks.map((b) => ({ ...b, bg: { confident: true } }));
        const slack = computeSafeSlack(withBg, fx.pageH);
        const abovePic = withBg.find((b) => b.text.includes('Summary notes directly above'));
        if (!abovePic) {
          bad.push('prose block above lower Picture missing');
        } else {
          const bottomWithSlack = abovePic.box.y + abovePic.box.h + (slack.get(abovePic.id) || 0);
          if (bottomWithSlack > fx.lowerPictureTopY - 1) {
            bad.push(`slack expanded onto dropped Picture obstacle (${bottomWithSlack.toFixed(1)} > ${fx.lowerPictureTopY - 1})`);
          }
        }
        const ov = maxPairOverlap(blocks);
        if (ov > 0.5) bad.push(`pairwise block overlap=${ov.toFixed(1)} pt^2`);
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['groupOcrItems({ layoutRegions }) enforces vertical & horizontal cross-region merge barriers + bit-identical empty-regions parity', 2, () => {
        if (typeof decodeHeronDetections !== 'function') {
          return { pass: false, detail: 'decodeHeronDetections missing from ocr.js' };
        }
        const regs = decodeHeronDetections(fx.logits, fx.predBoxes, fx.pageW, fx.pageH, { id2label: fx.id2label });
        const legacy = groupOcrItems(fx.ocrItems, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH, fx.isDarkFn);
        const withEmpty = groupOcrItems(fx.ocrItems, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH, fx.isDarkFn, { layoutRegions: [] });
        const withNull = groupOcrItems(fx.ocrItems, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH, fx.isDarkFn, { layoutRegions: null });
        const guided = groupOcrItems(fx.ocrItems, fx.canvasW, fx.canvasH, fx.pageW, fx.pageH, fx.isDarkFn, { layoutRegions: regs });
        const bad = [];
        const legacyMerged = legacy.some((b) => b.text.includes('Modern document engines') && b.text.includes('independent sidebar article'));
        if (!legacyMerged) bad.push('control check: legacy heuristic did not merge zero-gap prose pair');
        const p1 = guided.find((b) => b.text.includes('Modern document engines'));
        const p2 = guided.find((b) => b.text.includes('independent sidebar article'));
        if (!p1 || !p2 || p1.id === p2.id || p1.text.includes('independent sidebar') || p2.text.includes('Modern document')) {
          bad.push(`vertical cross-region merge barrier failed (p1=${p1?.id}, p2=${p2?.id})`);
        }
        const kv1 = guided.find((b) => b.text.trim() === 'Author');
        const kv2 = guided.find((b) => b.text.trim() === 'editorial desk');
        if (!kv1 || !kv2 || kv1.id === kv2.id) {
          bad.push(`horizontal cross-region merge barrier failed (kv1=${kv1?.text}, kv2=${kv2?.text})`);
        }
        const legJson = JSON.stringify(legacy);
        if (JSON.stringify(withEmpty) !== legJson || JSON.stringify(withNull) !== legJson) {
          bad.push('empty/null layoutRegions diverged from legacy groupOcrItems output');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['groupOcrItems({ layoutRegions }) ignores >=75% page-spanning Picture, preserves nested Text inside Picture & suppresses lower-score nested same-label Text sub-boxes', 2, () => {
        const pageW = 595;
        const pageH = 842;
        const canvasW = 1190;
        const canvasH = 1684;
        const mk = (x0, y0, x1, y1, text, score = 0.98) => ({
          text,
          score,
          x0: x0 * 2,
          y0: y0 * 2,
          x1: x1 * 2,
          y1: y1 * 2,
        });
        const bad = [];

        const fullPicItems = [
          mk(90, 96, 360, 118, 'CHAPTER FIVE SUMMARY'),
          mk(90, 140, 480, 154, 'Full page photo chapter introduction text must remain visible.'),
          mk(90, 158, 460, 172, 'Secondary line continues cleanly beneath the opening line.'),
          mk(90, 210, 470, 224, 'Independent body paragraph below without any Text region.'),
        ];
        const fullPicRegs = [
          { label: 'Picture', score: 0.91, x: 0, y: 20, w: 594, h: 763 },
        ];
        const blocksA = groupOcrItems(fullPicItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: fullPicRegs });
        if (
          !blocksA.some((b) => b.text.includes('CHAPTER FIVE SUMMARY')) ||
          !blocksA.some((b) => b.text.includes('Full page photo chapter introduction')) ||
          !blocksA.some((b) => b.text.includes('Independent body paragraph below'))
        ) {
          bad.push(`>=75% page-spanning Picture wiped out text: blocks=${JSON.stringify(blocksA.map((b) => b.text))}`);
        } else {
          const withBgA = blocksA.map((b) => ({ ...b, bg: { confident: true } }));
          const slackA = computeSafeSlack(withBgA, pageH);
          const topBlkA = withBgA.find((b) => b.text.includes('Full page photo chapter introduction'));
          if (!topBlkA || !((slackA.get(topBlkA.id) || 0) > 0)) {
            bad.push(`ignored >=75% Picture poisoned obstacle slack (slack=${topBlkA ? slackA.get(topBlkA.id) : 'missing'})`);
          }
        }

        const nestedItems = [
          mk(90, 74, 420, 88, 'Introductory sentence directly above the figure.'),
          mk(90, 92, 390, 106, 'Second introductory line before the artwork border.'),
          mk(150, 230, 370, 244, 'Vos mains ecartees sur le sol maintiennent'),
          mk(150, 248, 368, 262, 'le buste parfaitement droit pendant toute'),
          mk(150, 266, 340, 280, 'la duree de la serie complete.'),
          mk(150, 344, 340, 358, 'Une poitrine ferme et remodelee'),
          mk(150, 444, 310, 458, 'DIAGRAM AXIS 120HZ'),
          mk(150, 504, 310, 518, 'Logo Artwork Watermark'),
        ];
        const nestedRegs = [
          { label: 'Picture', score: 0.72, x: 80, y: 120, w: 430, h: 560 },
          { label: 'Text', score: 0.86, x: 140, y: 222, w: 240, h: 66 },
          { label: 'Text', score: 0.49, x: 140, y: 338, w: 210, h: 26 },
          { label: 'Text', score: 0.38, x: 140, y: 498, w: 180, h: 26 },
        ];
        const blocksB = groupOcrItems(nestedItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: nestedRegs });
        if (!blocksB.some((b) => b.text.includes('Vos mains ecartees') && b.text.includes('serie complete'))) {
          bad.push(`high-score nested Text inside Picture was dropped or split: ${JSON.stringify(blocksB.map((b) => b.text))}`);
        }
        if (!blocksB.some((b) => b.text.includes('Une poitrine ferme'))) {
          bad.push(`tighter medium-score nested Text subtitle inside Picture was dropped: ${JSON.stringify(blocksB.map((b) => b.text))}`);
        }
        if (blocksB.some((b) => b.text.includes('DIAGRAM AXIS'))) {
          bad.push('unboxed diagram text inside Picture leaked instead of being dropped');
        }
        if (blocksB.some((b) => b.text.includes('Logo Artwork Watermark'))) {
          bad.push('low-score (<0.45) nested Text inside Picture leaked instead of being dropped');
        }
        const withBgB = blocksB.map((b) => ({ ...b, bg: { confident: true } }));
        const slackB = computeSafeSlack(withBgB, pageH);
        const aboveB = withBgB.find((b) => b.text.includes('Introductory sentence'));
        if (!aboveB || aboveB.box.y + aboveB.box.h + (slackB.get(aboveB.id) || 0) > 120 - 1) {
          bad.push(`active <75% Picture failed to constrain obstacle slack above y=120`);
        }

        const subBoxItems = [
          mk(88, 314, 284, 326, 'Descendez lentement en gardant le dos'),
          mk(88, 329, 284, 341, 'bien droit sans creuser les lombaires'),
          mk(88, 344, 284, 356, 'jusqu a toucher le sol avec les mains'),
          mk(88, 359, 232, 371, 'et remontez doucement en soufflant.'),
        ];
        const parentReg = { label: 'Text', score: 0.96, x: 86, y: 310, w: 200, h: 64 };
        const childReg = { label: 'Text', score: 0.41, x: 86, y: 358, w: 150, h: 14 };
        const bCtrl = groupOcrItems(subBoxItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: [parentReg] });
        const bFwd = groupOcrItems(subBoxItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: [parentReg, childReg] });
        const bRev = groupOcrItems(subBoxItems, canvasW, canvasH, pageW, pageH, null, { layoutRegions: [childReg, parentReg] });
        if (
          bCtrl.length !== 1 ||
          bFwd.length !== 1 ||
          bRev.length !== 1 ||
          !bFwd[0].text.includes('Descendez lentement') ||
          !bFwd[0].text.includes('en soufflant.') ||
          JSON.stringify(bFwd) !== JSON.stringify(bCtrl) ||
          JSON.stringify(bRev) !== JSON.stringify(bCtrl)
        ) {
          bad.push(`nested lower-score same-label Text sub-box split paragraph: ctrl=${bCtrl.length} fwd=${bFwd.length} rev=${bRev.length}`);
        }
        if (maxPairOverlap(blocksA) > 0.5 || maxPairOverlap(blocksB) > 0.5) {
          bad.push(`pairwise block overlap exceeded 0.5 pt^2 (A=${maxPairOverlap(blocksA).toFixed(1)}, B=${maxPairOverlap(blocksB).toFixed(1)})`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  return cases;
}

async function evalColor() {
  const cases = [];

  cases.push(await runCase('color.solid-paper-and-dark-banners', 'Light, cream, dark & thin-bar color recovery', 11, [
    ['recovers white & warm cream paper with dark ink and WCAG >= 4.5', 4, () => {
      const surfaces = [
        { bg: [255, 255, 255], ink: [28, 28, 30] },
        { bg: [244, 236, 218], ink: [42, 34, 26] },
      ];
      for (const s of surfaces) {
        const img = makeSolidRgba(80, 50, s.bg);
        paintStripes(img, 80, 50, { x: 16, y: 16, w: 48, h: 18 }, s.ink, 5, 1);
        const r = sampleBlockColors(img, 80, 50, { x: 14, y: 14, w: 52, h: 22 }, { lineBoxesPx: [{ x: 15, y: 15, w: 50, h: 20 }] });
        if (!r.confident || r.dark || channelMaxDiff(r.bg, s.bg) > 10 || contrastRatio(r.bg, r.fg) < 4.5) {
          return { pass: false, detail: `surface ${s.bg} -> bg=${r.bg} fg=${r.fg} cr=${contrastRatio(r.bg, r.fg).toFixed(2)}` };
        }
      }
      return true;
    }],
    ['recovers dark charcoal & deep navy banners with light ink and WCAG >= 4.5', 4, () => {
      const surfaces = [
        { bg: [22, 24, 28], ink: [248, 248, 246] },
        { bg: [20, 42, 78], ink: [242, 245, 250] },
      ];
      for (const s of surfaces) {
        const img = makeSolidRgba(80, 50, s.bg);
        paintStripes(img, 80, 50, { x: 16, y: 16, w: 48, h: 18 }, s.ink, 4, 1);
        const r = sampleBlockColors(img, 80, 50, { x: 14, y: 14, w: 52, h: 22 }, { lineBoxesPx: [{ x: 15, y: 15, w: 50, h: 20 }] });
        if (!r.confident || !r.dark || channelMaxDiff(r.bg, s.bg) > 12 || r.fg[0] < 220 || contrastRatio(r.bg, r.fg) < 4.5) {
          return { pass: false, detail: `dark ${s.bg} -> bg=${r.bg} fg=${r.fg} dark=${r.dark}` };
        }
      }
      return true;
    }],
    ['recovers thin horizontal dark bar surrounded above/below by white paper', 3, () => {
      const img = makeSolidRgba(100, 60, [255, 255, 255]);
      paintRect(img, 100, 60, { x: 0, y: 20, w: 100, h: 20 }, [35, 36, 40]);
      const r = sampleBlockColors(img, 100, 60, { x: 24, y: 19, w: 52, h: 22 }, { preferSides: true });
      const ok = r.confident && r.dark && channelMaxDiff(r.bg, [35, 36, 40]) <= 8 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `bg=${r.bg} dark=${r.dark} confident=${r.confident}` };
    }],
  ]));

  cases.push(await runCase('color.noisy-and-gradient-surfaces', 'Noisy scan grain, gentle gradients & photo fallback', 13, [
    ['recovers cream paper accurately under realistic +-12 grain + 2% dust specks', 5, () => {
      const img = makeSolidRgba(100, 60, [240, 235, 224]);
      paintScanNoise(img, 100, 60, [240, 235, 224], 12, 0.02, 1337);
      paintStripes(img, 100, 60, { x: 18, y: 18, w: 64, h: 24 }, [32, 30, 28], 5, 1);
      const r = sampleBlockColors(img, 100, 60, { x: 16, y: 16, w: 68, h: 28 }, { lineBoxesPx: [{ x: 17, y: 17, w: 66, h: 26 }] });
      const ok = r.confident && !r.dark && channelMaxDiff(r.bg, [240, 235, 224]) <= 12 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `bg=${r.bg} confident=${r.confident} cr=${contrastRatio(r.bg, r.fg).toFixed(2)}` };
    }],
    ['handles subtle vertical panel shading gradient confidently', 4, () => {
      const img = makeSolidRgba(100, 60, [230, 234, 242]);
      paintVerticalGradient(img, 100, 60, [238, 242, 248], [220, 226, 238]);
      const r = sampleBlockColors(img, 100, 60, { x: 16, y: 14, w: 68, h: 32 });
      const ok = r.confident && channelMaxDiff(r.bg, [229, 234, 243]) <= 14 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `bg=${r.bg} confident=${r.confident}` };
    }],
    ['falls back cleanly to light card on high-variance photo checkerboard & steep gradient', 4, () => {
      const chk = makeSolidRgba(60, 60, [0, 0, 0]);
      paintCheckerboard(chk, 60, 60, [20, 120, 220], [235, 65, 30], 2);
      const r1 = sampleBlockColors(chk, 60, 60, { x: 12, y: 12, w: 36, h: 36 });

      const grad = makeSolidRgba(80, 80, [0, 0, 0]);
      paintVerticalGradient(grad, 80, 80, [25, 55, 175], [240, 195, 45]);
      const r2 = sampleBlockColors(grad, 80, 80, { x: 12, y: 10, w: 56, h: 60 });

      const ok = !r1.confident && r1.bg[0] >= 245 && contrastRatio(r1.bg, r1.fg) >= 4.5 &&
        !r2.confident && r2.bg[0] >= 245 && contrastRatio(r2.bg, r2.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `chk=(conf=${r1.confident},bg=${r1.bg}) grad=(conf=${r2.confident},bg=${r2.bg})` };
    }],
  ]));

  cases.push(await runCase('color.bordered-and-framed-callouts', 'Framed callout borders & tight highlight/dark badges', 11, [
    ['white callout box framed by 3px black border recovers light interior (never black border)', 4, () => {
      const img = makeSolidRgba(140, 70, [255, 255, 255]);
      paintBorder(img, 140, 70, { x: 17, y: 17, w: 106, h: 36 }, 3, [20, 20, 22]);
      paintStripes(img, 140, 70, { x: 24, y: 24, w: 92, h: 22 }, [30, 30, 32], 6, 1);
      const r = sampleBlockColors(img, 140, 70, { x: 20, y: 20, w: 100, h: 30 }, {
        lineBoxesPx: [{ x: 22, y: 22, w: 96, h: 26 }],
      });
      const ok = !r.dark && r.bg[0] >= 220 && r.fg[0] <= 60 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `border poisoned sampler: bg=${JSON.stringify(r.bg)} fg=${JSON.stringify(r.fg)} dark=${r.dark}` };
    }],
    ['tightly-cropped dark navy badge with white text on white paper recovers dark bg & white ink', 4, () => {
      const img = makeSolidRgba(140, 60, [255, 255, 255]);
      paintRect(img, 140, 60, { x: 16, y: 20, w: 108, h: 20 }, [28, 48, 88]);
      paintStripes(img, 140, 60, { x: 20, y: 22, w: 100, h: 16 }, [250, 250, 250], 4, 1);
      const r = sampleBlockColors(img, 140, 60, { x: 14, y: 18, w: 112, h: 24 }, {
        lineBoxesPx: [{ x: 16, y: 20, w: 108, h: 20 }],
      });
      const ok = r.dark && r.bg[0] < 80 && r.bg[2] > 60 && r.fg[0] > 220 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `inverted dark badge misread as bg=${JSON.stringify(r.bg)} fg=${JSON.stringify(r.fg)} inkRatio=${r.inkRatio}` };
    }],
    ['tightly-cropped gray highlight strip with dark ink on white paper recovers gray interior', 3, () => {
      const img = makeSolidRgba(140, 60, [255, 255, 255]);
      paintRect(img, 140, 60, { x: 14, y: 22, w: 112, h: 16 }, [170, 170, 170]);
      paintStripes(img, 140, 60, { x: 14, y: 24, w: 112, h: 12 }, [30, 30, 30], 5, 1);
      const r = sampleBlockColors(img, 140, 60, { x: 12, y: 20, w: 116, h: 20 }, {
        lineBoxesPx: [{ x: 14, y: 21, w: 112, h: 18 }],
      });
      const ok = r.bg[0] >= 150 && r.bg[0] <= 190 && r.fg[0] < 60 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `bg=${r.bg} fg=${r.fg}` };
    }],
  ]));

  cases.push(await runCase('color.ink-hue-and-stroke-weight', 'Foreground ink hue, boldness & faint-ink contrast repair', 12, [
    ['preserves slate-navy bold heading hue and detects bold=true', 3, () => {
      const img = makeSolidRgba(100, 60, [248, 247, 244]);
      paintStripes(img, 100, 60, { x: 14, y: 20, w: 72, h: 18 }, [32, 54, 92], 5, 2);
      const r = sampleBlockColors(img, 100, 60, { x: 10, y: 16, w: 80, h: 26 }, { lineBoxesPx: [{ x: 12, y: 18, w: 76, h: 22 }] });
      const ok = r.bold && r.fg[2] > r.fg[0] + 25 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `fg=${r.fg} bold=${r.bold}` };
    }],
    ['preserves dark crimson heading hue with WCAG >= 4.5', 3, () => {
      const img = makeSolidRgba(100, 60, [252, 250, 246]);
      paintStripes(img, 100, 60, { x: 14, y: 20, w: 72, h: 18 }, [148, 24, 28], 5, 2);
      const r = sampleInkAndWeight(img, 100, 60, [252, 250, 246], [{ x: 12, y: 18, w: 76, h: 22 }]);
      const ok = r.fg[0] > r.fg[2] + 60 && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `fg=${r.fg} cr=${contrastRatio(r.bg, r.fg).toFixed(2)}` };
    }],
    ['keeps thin 16% prose strokes non-bold', 3, () => {
      const img = makeSolidRgba(100, 60, [252, 252, 250]);
      paintStripes(img, 100, 60, { x: 14, y: 20, w: 72, h: 18 }, [40, 40, 44], 6, 1);
      const r = sampleInkAndWeight(img, 100, 60, [252, 252, 250], [{ x: 12, y: 18, w: 76, h: 22 }]);
      return { pass: r.bold === false && contrastRatio(r.bg, r.fg) >= 4.5, detail: `bold=${r.bold} inkRatio=${r.inkRatio}` };
    }],
    ['repairs faint low-contrast gray ink on white paper to WCAG >= 4.5', 3, () => {
      const img = makeSolidRgba(100, 60, [252, 252, 252]);
      paintStripes(img, 100, 60, { x: 14, y: 20, w: 72, h: 18 }, [185, 185, 185], 4, 1);
      const r = sampleInkAndWeight(img, 100, 60, [252, 252, 252], [{ x: 12, y: 18, w: 76, h: 22 }]);
      const cr = contrastRatio(r.bg, r.fg);
      return { pass: cr >= 4.5, detail: cr >= 4.5 ? '' : `fg=${r.fg} cr=${cr.toFixed(2)}` };
    }],
  ]));

  cases.push(await runCase('color.inverted-polarity-and-split-banner', 'Inverted mid-gray polarity, bidirectional split banners & image-edge bounds', 13, [
    ['preserves white-on-mid-gray inverted label polarity with >= 3.4 contrast', 3, () => {
      const img = makeSolidRgba(120, 60, [152, 155, 157]);
      paintStripes(img, 120, 60, { x: 16, y: 20, w: 88, h: 20 }, [248, 249, 248], 4, 1);
      const r = sampleBlockColors(img, 120, 60, { x: 12, y: 16, w: 96, h: 28 }, {
        preferSides: true,
        lineBoxesPx: [{ x: 14, y: 18, w: 92, h: 24 }],
      });
      const cr = contrastRatio(r.bg, r.fg);
      const ok = r.inverted && r.fg[0] > 240 && r.bg[0] < 150 && cr >= 3.4;
      return { pass: ok, detail: ok ? '' : `inv=${r.inverted} bg=${r.bg} fg=${r.fg} cr=${cr.toFixed(2)}` };
    }],
    ['detects split top-banner / bottom-paper seam ratio and colors accurately', 4, () => {
      const img = makeSolidRgba(160, 70, [255, 255, 255]);
      paintRect(img, 160, 70, { x: 0, y: 0, w: 160, h: 28 }, [156, 159, 161]);
      const r = sampleBlockColors(img, 160, 70, { x: 40, y: 18, w: 80, h: 30 }, {
        preferSides: true,
        lineBoxesPx: [{ x: 42, y: 20, w: 76, h: 26 }],
      });
      const ok = Boolean(r.splitBg) &&
        Math.abs(r.splitBg.seamRatio - 0.333) <= 0.08 &&
        channelMaxDiff(r.splitBg.top, [156, 159, 161]) <= 8 &&
        channelMaxDiff(r.splitBg.bottom, [255, 255, 255]) <= 8;
      return { pass: ok, detail: ok ? '' : `splitBg=${JSON.stringify(r.splitBg)}` };
    }],
    ['detects top-text split banner with 1-px AA bottom overhang (textRegion=top/bottom, contrast >= 3.4) & rejects smooth gradients', 4, () => {
      const bad = [];
      const topCases = [
        { name: 'aa-196', topRgb: [158, 158, 158], aaRgb: [196, 196, 196], botRgb: [252, 252, 252] },
        { name: 'aa-mid', topRgb: [154, 154, 154], aaRgb: [203, 203, 203], botRgb: [252, 252, 252] },
      ];
      for (const tc of topCases) {
        const img = makeSolidRgba(180, 36, tc.botRgb);
        paintRect(img, 180, 36, { x: 0, y: 0, w: 180, h: 28 }, tc.topRgb);
        paintRect(img, 180, 36, { x: 0, y: 28, w: 180, h: 1 }, tc.aaRgb);
        paintStripes(img, 180, 36, { x: 36, y: 4, w: 108, h: 20 }, [250, 250, 250], 4, 1);
        const r = sampleBlockColors(img, 180, 36, { x: 30, y: 0, w: 120, h: 36 }, {
          preferSides: true,
          lineBoxesPx: [{ x: 32, y: 2, w: 116, h: 32 }],
        });
        if (!r.splitBg) {
          bad.push(`${tc.name}: splitBg=null`);
          continue;
        }
        const cr = contrastRatio(r.splitBg.top, r.fg);
        if (r.splitBg.textRegion !== 'top') bad.push(`${tc.name}: textRegion=${r.splitBg.textRegion}`);
        if (!(r.splitBg.seamRatio >= 0.72 && r.splitBg.seamRatio <= 0.86)) bad.push(`${tc.name}: seamRatio=${r.splitBg.seamRatio}`);
        if (!r.splitBg.bottom.every((v) => v >= 235)) bad.push(`${tc.name}: bottom=${JSON.stringify(r.splitBg.bottom)}`);
        if (cr < 3.4 || r.fg[0] <= 220) bad.push(`${tc.name}: fg=${JSON.stringify(r.fg)} top=${JSON.stringify(r.splitBg.top)} cr=${cr.toFixed(2)}`);
      }
      const botImg = makeSolidRgba(160, 70, [255, 255, 255]);
      paintRect(botImg, 160, 70, { x: 0, y: 0, w: 160, h: 28 }, [156, 159, 161]);
      const botR = sampleBlockColors(botImg, 160, 70, { x: 40, y: 18, w: 80, h: 30 }, {
        preferSides: true,
        lineBoxesPx: [{ x: 42, y: 20, w: 76, h: 26 }],
      });
      if (!botR.splitBg || botR.splitBg.textRegion !== 'bottom') {
        bad.push(`bottom-text textRegion=${botR.splitBg?.textRegion}`);
      }
      const gradImg = makeSolidRgba(180, 36, [0, 0, 0]);
      paintVerticalGradient(gradImg, 180, 36, [120, 120, 120], [250, 250, 250]);
      const gradR = sampleBlockColors(gradImg, 180, 36, { x: 30, y: 0, w: 120, h: 36 }, {
        preferSides: true,
        lineBoxesPx: [{ x: 32, y: 2, w: 116, h: 32 }],
      });
      if (gradR.splitBg) {
        bad.push(`smooth gradient falsely produced splitBg=${JSON.stringify(gradR.splitBg)}`);
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['handles box touching all image edges (0 ring pixels) without NaN or low contrast', 2, () => {
      const img = makeSolidRgba(40, 20, [235, 232, 226]);
      const r = sampleBlockColors(img, 40, 20, { x: 0, y: 0, w: 40, h: 20 });
      const validRgb = (c) => Array.isArray(c) && c.length === 3 && c.every((v) => Number.isFinite(v) && v >= 0 && v <= 255);
      const ok = validRgb(r.bg) && validRgb(r.fg) && contrastRatio(r.bg, r.fg) >= 4.5;
      return { pass: ok, detail: ok ? '' : `bg=${r.bg} fg=${r.fg}` };
    }],
  ]));

  cases.push(await runCase('color.wcag-universal-contrast-sweep', 'Universal WCAG >= 4.5:1 compliance across mid-tones & colors', 16, (() => {
    const swatches = [
      { name: 'pure-white', bg: [250, 248, 244], ink: [30, 30, 32] },
      { name: 'near-black', bg: [15, 15, 18], ink: [242, 242, 240] },
      { name: 'mid-gray-118', bg: [118, 118, 118], ink: [30, 30, 32] },
      { name: 'mid-gray-124-inv', bg: [124, 124, 124], ink: [248, 248, 248] },
      { name: 'terracotta-mid', bg: [185, 95, 45], ink: [250, 248, 244] },
      { name: 'emerald-mid', bg: [48, 142, 82], ink: [250, 250, 248] },
      { name: 'slate-blue-mid', bg: [90, 118, 185], ink: [248, 248, 250] },
      { name: 'warm-yellow', bg: [255, 235, 140], ink: [42, 36, 20] },
      { name: 'light-gray-145-inv', bg: [145, 145, 148], ink: [250, 250, 248] },
      { name: 'charcoal-72', bg: [72, 72, 76], ink: [245, 245, 245] },
      { name: 'tan-paper', bg: [210, 175, 140], ink: [55, 40, 28] },
      { name: 'muted-violet', bg: [130, 105, 160], ink: [248, 246, 250] },
    ];
    return [
      ['sampleBlockColors prose output satisfies WCAG >= 4.5:1 across all 12 surfaces', 10, () => {
        const failed = [];
        for (const s of swatches) {
          const img = makeSolidRgba(80, 50, s.bg);
          paintStripes(img, 80, 50, { x: 16, y: 16, w: 48, h: 18 }, s.ink, 5, 1);
          const r = sampleBlockColors(img, 80, 50, { x: 14, y: 14, w: 52, h: 22 }, {
            preferSides: false,
            lineBoxesPx: [{ x: 15, y: 15, w: 50, h: 20 }],
          });
          const cr = contrastRatio(r.bg, r.fg);
          if (cr < 4.5) failed.push(`${s.name}:${cr.toFixed(2)}`);
        }
        const score = Math.round(10 * ((swatches.length - failed.length) / swatches.length));
        return {
          pass: failed.length === 0,
          score,
          detail: failed.length ? `${failed.length}/${swatches.length} below 4.5:1 (${failed.join(', ')})` : '',
        };
      }],
      ['sampleBlockColors without lineBoxes (pickInk path) satisfies WCAG >= 4.5:1 on mid-tones', 6, () => {
        const midBgs = [
          [118, 118, 118],
          [124, 124, 124],
          [185, 95, 45],
          [48, 142, 82],
          [130, 105, 160],
        ];
        const failed = [];
        for (const bg of midBgs) {
          const img = makeSolidRgba(60, 40, bg);
          const r = sampleBlockColors(img, 60, 40, { x: 12, y: 10, w: 36, h: 20 });
          const cr = contrastRatio(r.bg, r.fg);
          if (cr < 4.5) failed.push(`[${bg}]:${cr.toFixed(2)}`);
        }
        const score = Math.round(6 * ((midBgs.length - failed.length) / midBgs.length));
        return {
          pass: failed.length === 0,
          score,
          detail: failed.length ? `${failed.length}/${midBgs.length} below 4.5:1 (${failed.join(', ')})` : '',
        };
      }],
    ];
  })()));

  cases.push(await runCase('color.shadowed-scan-gradients', 'Book-gutter linear shadows, bleed-through speckle & local bg fidelity', 15, [
    ['horizontal book-gutter shadow (155->245) recovers accurate local block bg (MAE <= 18) & WCAG >= 4.5', 5, () => {
      const imgW = 360, imgH = 180;
      const clean = makeSolidRgba(imgW, imgH, [200, 196, 189]);
      paintHorizontalGradient(clean, imgW, imgH, [155, 151, 144], [245, 241, 234]);
      const img = clean.slice();
      const boxPx = { x: 20, y: 32, w: 320, h: 116 };
      const lineBoxesPx = [
        { x: 22, y: 36, w: 316, h: 24 },
        { x: 22, y: 74, w: 316, h: 24 },
        { x: 22, y: 112, w: 316, h: 24 },
      ];
      for (const lb of lineBoxesPx) paintStripes(img, imgW, imgH, lb, [28, 28, 30], 5, 1);
      const trueBg = sampleTrueLocalBg(clean, imgW, imgH, boxPx);
      const r = sampleBlockColors(img, imgW, imgH, boxPx, { lineBoxesPx });
      const mae = rgbMae(r.bg, trueBg);
      const cr = contrastRatio(r.bg, r.fg);
      const ok = r.confident && !r.dark && mae <= 18 && cr >= 4.5;
      return {
        pass: ok,
        detail: ok ? '' : `conf=${r.confident} bg=${JSON.stringify(r.bg)} trueBg=${JSON.stringify(trueBg)} mae=${mae.toFixed(1)} cr=${cr.toFixed(2)}`,
      };
    }],
    ['vertical uneven lighting (158->246) + bleed-through speckle recovers local bg & repairs faint ink to WCAG >= 4.5', 5, () => {
      const imgW = 240, imgH = 260;
      const clean = makeSolidRgba(imgW, imgH, [202, 198, 190]);
      paintVerticalGradient(clean, imgW, imgH, [158, 154, 146], [246, 242, 234]);
      const img = clean.slice();
      paintBleedThroughNoise(img, imgW, imgH, { grain: 6, coverage: 0.09, spotW: 3, spotH: 2, spotDarken: 44, seed: 505 });
      const boxPx = { x: 20, y: 20, w: 200, h: 220 };
      const lineBoxesPx = [
        { x: 24, y: 28, w: 192, h: 26 },
        { x: 24, y: 74, w: 192, h: 26 },
        { x: 24, y: 120, w: 192, h: 26 },
        { x: 24, y: 166, w: 192, h: 26 },
        { x: 24, y: 206, w: 192, h: 26 },
      ];
      for (const lb of lineBoxesPx) paintStripes(img, imgW, imgH, lb, [88, 86, 82], 5, 1);
      const trueBg = sampleTrueLocalBg(clean, imgW, imgH, boxPx);
      const r = sampleBlockColors(img, imgW, imgH, boxPx, { lineBoxesPx });
      const mae = rgbMae(r.bg, trueBg);
      const cr = contrastRatio(r.bg, r.fg);
      const ok = r.confident && !r.dark && mae <= 18 && cr >= 4.5;
      return {
        pass: ok,
        detail: ok ? '' : `conf=${r.confident} bg=${JSON.stringify(r.bg)} trueBg=${JSON.stringify(trueBg)} mae=${mae.toFixed(1)} cr=${cr.toFixed(2)}`,
      };
    }],
    ['staggered spine-to-margin blocks across shadowed scan (145->245) + bleed-through track monotonic local bg & WCAG >= 4.5', 5, () => {
      const imgW = 320, imgH = 240;
      const clean = makeSolidRgba(imgW, imgH, [195, 191, 184]);
      paintHorizontalGradient(clean, imgW, imgH, [145, 141, 134], [245, 241, 234]);
      const img = clean.slice();
      paintBleedThroughNoise(img, imgW, imgH, { grain: 6, coverage: 0.09, spotW: 3, spotH: 2, spotDarken: 42, seed: 777 });
      const specs = [
        { name: 'spine', box: { x: 12, y: 16, w: 160, h: 52 } },
        { name: 'mid', box: { x: 80, y: 92, w: 160, h: 52 } },
        { name: 'margin', box: { x: 148, y: 168, w: 160, h: 52 } },
      ];
      const results = [];
      const bad = [];
      for (const s of specs) {
        const lb = { x: s.box.x + 4, y: s.box.y + 12, w: s.box.w - 8, h: s.box.h - 24 };
        paintStripes(img, imgW, imgH, lb, [28, 28, 30], 5, 1);
        const trueBg = sampleTrueLocalBg(clean, imgW, imgH, s.box);
        const r = sampleBlockColors(img, imgW, imgH, s.box, { lineBoxesPx: [lb] });
        const mae = rgbMae(r.bg, trueBg);
        const cr = contrastRatio(r.bg, r.fg);
        results.push({ name: s.name, r, trueBg, mae, cr });
        if (!r.confident || r.dark || mae > 18 || cr < 4.5) {
          bad.push(`${s.name}(conf=${r.confident},mae=${mae.toFixed(1)},cr=${cr.toFixed(2)})`);
        }
      }
      const lum = ([r, g, b]) => 0.299 * r + 0.587 * g + 0.114 * b;
      const l0 = lum(results[0].r.bg);
      const l1 = lum(results[1].r.bg);
      const l2 = lum(results[2].r.bg);
      const mono = (l0 + 10 < l1) && (l1 + 10 < l2);
      if (!mono) bad.push(`non-monotonic lum=[${l0.toFixed(0)},${l1.toFixed(0)},${l2.toFixed(0)}]`);
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
  ]));

  const preprocessForOcr = backgroundMod.preprocessForOcr;
  cases.push(await runCase('color.ocr-preprocess-and-brushstroke', 'Adaptive OCR preprocessing, textured dark brushstroke recovery & thin-stroke ink saturation', 19, (() => {
    const fx = makeRealBookColorFixtures();
    const lumaRange = (rgba) => {
      const lums = [];
      for (let i = 0; i < rgba.length; i += 4) {
        lums.push(0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]);
      }
      lums.sort((a, b) => a - b);
      const p5 = lums[Math.floor(lums.length * 0.05)];
      const p95 = lums[Math.floor(lums.length * 0.95)];
      return p95 - p5;
    };
    const leftRightBgSpread = (rgba, w, h) => {
      const bandMedian = (x0, x1) => {
        const vals = [];
        for (let y = 0; y < h; y++) {
          for (let x = x0; x < x1; x++) {
            const o = (y * w + x) * 4;
            vals.push(0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]);
          }
        }
        vals.sort((a, b) => a - b);
        return vals[Math.floor(vals.length * 0.85)];
      };
      return Math.abs(bandMedian(0, Math.floor(w * 0.25)) - bandMedian(Math.floor(w * 0.75), w));
    };
    return [
      ['preprocessForOcr boosts faded/shadowed scans non-mutatingly while passing crisp scans through untouched', 7, () => {
        if (typeof preprocessForOcr !== 'function') {
          return { pass: false, detail: 'preprocessForOcr not exported from background.js' };
        }
        const bad = [];
        const fadedSnap = fx.faded.rgba.slice();
        const rFaded = preprocessForOcr(fx.faded.rgba, fx.faded.w, fx.faded.h);
        const mutated = fx.faded.rgba.some((v, i) => v !== fadedSnap[i]);
        const rangeBefore = lumaRange(fadedSnap);
        const rangeAfter = rFaded?.data?.length ? lumaRange(rFaded.data) : 0;
        if (mutated) bad.push('mutated input rgba');
        if (!rFaded?.applied || !(rFaded.data instanceof Uint8ClampedArray) || rFaded.data.length !== fadedSnap.length) {
          bad.push(`faded bad return (applied=${rFaded?.applied},len=${rFaded?.data?.length})`);
        } else if (rangeAfter <= rangeBefore + 25) {
          bad.push(`faded range barely improved (${rangeBefore.toFixed(1)} -> ${rangeAfter.toFixed(1)})`);
        }
        const spreadBefore = leftRightBgSpread(fx.shadowed.rgba, fx.shadowed.w, fx.shadowed.h);
        const rShad = preprocessForOcr(fx.shadowed.rgba, fx.shadowed.w, fx.shadowed.h);
        const spreadAfter = rShad?.data?.length ? leftRightBgSpread(rShad.data, fx.shadowed.w, fx.shadowed.h) : 999;
        if (!rShad?.applied || spreadAfter >= spreadBefore * 0.65) {
          bad.push(`shadowed spread not flattened (${spreadBefore.toFixed(1)} -> ${spreadAfter.toFixed(1)})`);
        }
        const rCrisp = preprocessForOcr(fx.crisp.rgba, fx.crisp.w, fx.crisp.h);
        if (rCrisp?.applied !== false || !rCrisp?.data || rCrisp.data.length !== fx.crisp.rgba.length) {
          bad.push(`crisp scan modified (applied=${rCrisp?.applied})`);
        }
        const rEmpty = preprocessForOcr(new Uint8ClampedArray(0), 0, 0);
        if (rEmpty?.applied !== false) bad.push('empty input did not return applied=false');
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['textured dark brushstroke covers & banners recover dark interior bg (no bright-white punch-out) while preserving photo fallback', 7, () => {
        const bad = [];
        const rTeal = sampleBlockColors(fx.darkTeal.rgba, fx.darkTeal.w, fx.darkTeal.h, fx.darkTeal.box, { lineBoxesPx: fx.darkTeal.lineBoxesPx });
        if (!rTeal.dark || !rTeal.confident || rTeal.bg[0] >= 120 || contrastRatio(rTeal.bg, rTeal.fg) < 4.5) {
          bad.push(`darkTeal(dark=${rTeal.dark},conf=${rTeal.confident},bg=${JSON.stringify(rTeal.bg)},cr=${contrastRatio(rTeal.bg, rTeal.fg).toFixed(2)})`);
        }
        const rMag = sampleBlockColors(fx.darkMagenta.rgba, fx.darkMagenta.w, fx.darkMagenta.h, fx.darkMagenta.box, { lineBoxesPx: fx.darkMagenta.lineBoxesPx });
        if (!rMag.dark || !rMag.confident || rMag.bg[0] >= 175 || contrastRatio(rMag.bg, rMag.fg) < 4.5) {
          bad.push(`darkMagenta(dark=${rMag.dark},conf=${rMag.confident},bg=${JSON.stringify(rMag.bg)},cr=${contrastRatio(rMag.bg, rMag.fg).toFixed(2)})`);
        }
        const photo = makeSolidRgba(80, 80, [0, 0, 0]);
        paintCheckerboard(photo, 80, 80, [20, 120, 220], [235, 65, 30], 2);
        const rChk = sampleBlockColors(photo, 80, 80, { x: 16, y: 16, w: 48, h: 48 });
        const steep = makeSolidRgba(80, 80, [0, 0, 0]);
        paintVerticalGradient(steep, 80, 80, [25, 55, 175], [240, 195, 45]);
        const rSteep = sampleBlockColors(steep, 80, 80, { x: 12, y: 12, w: 56, h: 56 });
        if (rChk.confident !== false || rSteep.confident !== false) {
          bad.push(`photo guardrail broken (checker.conf=${rChk.confident},steep.conf=${rSteep.confident})`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['thin-stroke dark-on-light neutral ink saturates to crisp dark ink (luma <= 70, WCAG >= 7:1) without altering colored headings', 5, () => {
        const bad = [];
        const rThin = sampleBlockColors(fx.thinNeutral.rgba, fx.thinNeutral.w, fx.thinNeutral.h, fx.thinNeutral.box, { lineBoxesPx: fx.thinNeutral.lineBoxesPx });
        const fgLuma = 0.299 * rThin.fg[0] + 0.587 * rThin.fg[1] + 0.114 * rThin.fg[2];
        const crThin = contrastRatio(rThin.bg, rThin.fg);
        if (fgLuma > 70 || crThin < 7.0) {
          bad.push(`thinNeutral washed out: fg=${JSON.stringify(rThin.fg)} luma=${fgLuma.toFixed(1)} cr=${crThin.toFixed(2)}`);
        }
        const rBlue = sampleBlockColors(fx.coloredInk.rgba, fx.coloredInk.w, fx.coloredInk.h, fx.coloredInk.box, { lineBoxesPx: fx.coloredInk.lineBoxesPx });
        if (!(rBlue.fg[2] > rBlue.fg[0] + 45) || contrastRatio(rBlue.bg, rBlue.fg) < 4.5) {
          bad.push(`coloredInk lost hue: fg=${JSON.stringify(rBlue.fg)}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  cases.push(await runCase('color.tall-colored-cover', 'Tall white-ink headlines on mid-tone colored covers (no #fcfbf8 punch-out) & photo fallback guardrail', 10, (() => {
    const fx = makePhase8TallCoverColorFixture();
    return [
      ['tall (h=87px) white-ink headlines on mid-tone colored covers (lum ~85-110) recover cover bg (confident=true, not #fcfbf8, WCAG >= 4.5)', 5, () => {
        const bad = [];
        for (const [name, sub] of [['tallTealCover', fx.tallTealCover], ['tallSlateCover', fx.tallSlateCover]]) {
          const r = sampleBlockColors(sub.rgba, sub.w, sub.h, sub.box, { lineBoxesPx: sub.lineBoxesPx });
          const cr = contrastRatio(r.bg, r.fg);
          const isFallbackWhite = r.bg[0] >= 240 && r.bg[1] >= 240 && r.bg[2] >= 240;
          const hueOk = r.bg[2] > r.bg[0] + 30 && channelMaxDiff(r.bg, sub.targetRgb) <= 45;
          if (!r.confident || isFallbackWhite || !hueOk || r.fg[0] < 225 || cr < 4.5) {
            bad.push(`${name}(conf=${r.confident},bg=${JSON.stringify(r.bg)},fg=${JSON.stringify(r.fg)},cr=${cr.toFixed(2)})`);
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['tall (h=87px) chaotic checkerboard & bright steep photo gradient [25,55,175]->[240,195,45] preserve confident=false fallback with WCAG >= 4.5', 5, () => {
        const bad = [];
        const checks = [
          ['checker', fx.tallChecker, {}],
          ['checkerWithLines', fx.tallChecker, { lineBoxesPx: fx.tallChecker.lineBoxesPx }],
          ['steepGrad', fx.tallSteepGrad, {}],
          ['steepGradWithLines', fx.tallSteepGrad, { lineBoxesPx: fx.tallSteepGrad.lineBoxesPx }],
        ];
        for (const [name, sub, opts] of checks) {
          const r = sampleBlockColors(sub.rgba, sub.w, sub.h, sub.box, opts);
          const cr = contrastRatio(r.bg, r.fg);
          if (r.confident !== false || cr < 4.5) {
            bad.push(`${name}(conf=${r.confident},bg=${JSON.stringify(r.bg)},cr=${cr.toFixed(2)})`);
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  return cases;
}

async function evalPrompt() {
  const cases = [];

  cases.push(await runCase('prompt.glossary-nfd-boundaries-and-typos', 'NFD glossary matching, boundaries & OCR typo tolerance', 12, (() => {
    const entries = parseGlossary([
      '# fitness glossary',
      '',
      'position basse = bottom position',
      'séries = sets',
      'répétitions = reps',
      'dips = dips',
      'avant-bras = forearms',
      'entraînement = training',
      'formule = E=mc²',
    ].join('\r\n'));
    return [
      ['parses comments, CRLF, accented terms, and values containing "="', 4, () => {
        const eqEntry = entries.find((e) => e.dst === 'E=mc²');
        return { pass: entries.length === 7 && Boolean(eqEntry), detail: `entries=${entries.length}` };
      }],
      ['matches NFD combining marks, uppercase/title case & 1-edit OCR typos on >=7-char labels', 4, () => {
        const c1 = lookupGlossaryExact('se\u0301ries', entries) === 'sets';
        const c2 = lookupGlossaryExact('POSITION BASSE', entries) === 'BOTTOM POSITION';
        const c3 = lookupGlossaryExact('Position basse', entries) === 'Bottom position';
        const c4 = lookupGlossaryExact('POSTTION BASSE', entries) === 'BOTTOM POSITION';
        const c5 = lookupGlossaryExact('REPETITTONS', entries) === 'REPS';
        const c6 = lookupGlossaryExact('completely unrelated long phrase about posture', entries) === null;
        const ok = c1 && c2 && c3 && c4 && c5 && c6;
        return { pass: ok, detail: ok ? '' : `flags=[${[c1, c2, c3, c4, c5, c6].join(',')}]` };
      }],
      ['enforces whole-word boundaries while matching French elisions & hyphenated terms', 4, () => {
        const note = glossaryNoteFor(
          "L'entraînement comprend 3 series de 12 répétitions pour les avant-bras sans adipose ni ellipsis.",
          entries
        );
        const ok = Boolean(note) &&
          note.includes('entraînement=training') &&
          note.includes('séries=sets') &&
          note.includes('répétitions=reps') &&
          note.includes('avant-bras=forearms') &&
          !note.includes('dips=dips');
        return { pass: ok, detail: ok ? '' : `note="${note}"` };
      }],
    ];
  })()));

  cases.push(await runCase('prompt.glossary-cjk-and-nonlatin', 'CJK & non-Latin language handling and glossary matching', 13, [
    ['accurately classifies all 8 non-Latin and 8 Latin language codes', 4, () => {
      const nonLatin = ['ru', 'uk', 'el', 'ar', 'he', 'ja', 'zh-CN', 'ko'];
      const latin = ['fr', 'en', 'es', 'de', 'it', 'pt', 'nl', 'pl'];
      const ok = nonLatin.every((c) => isNonLatinLang(c) === true) &&
        latin.every((c) => isNonLatinLang(c) === false) &&
        langInfo('ja').ocr === 'japan' && langInfo('zh-CN').ocr === 'ch' && langInfo('fr').tg === 'fr_FR';
      return { pass: ok, detail: ok ? '' : 'non-Latin or langInfo mismatch' };
    }],
    ['matches Japanese & Chinese glossary terms in spaceless CJK sentences and preserves case on caseless lookup', 6, () => {
      const cjkEntries = parseGlossary([
        '人工知能 = artificial intelligence',
        '深層学習 = deep learning',
        '量子计算 = quantum computing',
      ].join('\n'));
      const jaNote = glossaryNoteFor('最新の人工知能と深層学習の応用について解説する。', cjkEntries);
      const zhNote = glossaryNoteFor('关于量子计算的新突破已经发表。', cjkEntries);
      const exactCjk = lookupGlossaryExact('人工知能', cjkEntries);
      const jaOk = Boolean(jaNote && jaNote.includes('人工知能=artificial intelligence') && jaNote.includes('深層学習=deep learning'));
      const zhOk = Boolean(zhNote && zhNote.includes('量子计算=quantum computing'));
      const caseOk = exactCjk === 'artificial intelligence';
      return {
        pass: jaOk && zhOk && caseOk,
        score: (jaOk ? 2 : 0) + (zhOk ? 2 : 0) + (caseOk ? 2 : 0),
        detail: (jaOk && zhOk && caseOk) ? '' : `jaNote=${JSON.stringify(jaNote)} zhNote=${JSON.stringify(zhNote)} exactCjk=${JSON.stringify(exactCjk)}`,
      };
    }],
    ['matches Cyrillic & Greek glossary entries with adjacent punctuation', 3, () => {
      const entries = parseGlossary('повторения = reps\nυπολογιστής = computer');
      const ru = glossaryNoteFor('Выполните 12 повторения, затем отдых.', entries);
      const el = glossaryNoteFor('Ο υπολογιστής λειτουργεί.', entries);
      const ok = Boolean(ru?.includes('повторения=reps') && el?.includes('υπολογιστής=computer'));
      return { pass: ok, detail: ok ? '' : `ru=${ru} el=${el}` };
    }],
  ]));

  cases.push(await runCase('prompt.sanitizer-adversarial-wrappers', 'Adversarial LLM output wrapper sanitization', 15, [
    ['strips closed <think> tags, outer quotes & Translation: prefix while keeping apostrophes', 2, () => {
      const a = cleanOutput('<think>analyzing french</think> "Don\'t bend your knees."');
      const b = cleanOutput('Translated text: Keep your spine neutral.');
      return { pass: a === "Don't bend your knees." && b === 'Keep your spine neutral.', detail: `[${a} | ${b}]` };
    }],
    ['suppresses truncated unclosed <think> monologue (never leaks chain-of-thought)', 2, () => {
      const got = cleanOutput('<think>Let me think carefully about how to translate this French paragraph...');
      return { pass: got === '', detail: got === '' ? '' : `leaked thought: "${got.slice(0, 48)}"` };
    }],
    ['strips markdown code fences (``` and ```text)', 2, () => {
      const a = cleanOutput('```\nKeep your back straight.\n```');
      const b = cleanOutput('```text\nKeep your back straight.\n```');
      const ok = a === 'Keep your back straight.' && b === 'Keep your back straight.';
      return { pass: ok, detail: ok ? '' : `got [${JSON.stringify(a)} | ${JSON.stringify(b)}]` };
    }],
    ['strips conversational preambles ("Here is the translation:", "Sure! Here\'s...")', 2, () => {
      const a = cleanOutput('Here is the translation:\nKeep your back straight.');
      const b = cleanOutput("Sure! Here's the English translation:\n\nKeep your back straight.");
      const ok = a === 'Keep your back straight.' && b === 'Keep your back straight.';
      return { pass: ok, detail: ok ? '' : `got [${JSON.stringify(a)} | ${JSON.stringify(b)}]` };
    }],
    ['strips echoed Terminology lines both multiline and standalone', 2, () => {
      const a = cleanOutput('Bottom position\n\nTerminology: position basse=bottom position');
      const b = cleanOutput('Terminology: position basse=bottom position');
      const ok = a === 'Bottom position' && b === '';
      return { pass: ok, detail: ok ? '' : `got [${JSON.stringify(a)} | ${JSON.stringify(b)}]` };
    }],
    ['strips markdown bold/italic even on headings longer than 60 characters', 1, () => {
      const raw = '**Chapter 3: Progressive Overload and Long-Term Recovery Principles for Strength Training**';
      const exp = 'Chapter 3: Progressive Overload and Long-Term Recovery Principles for Strength Training';
      const got = cleanOutput(raw);
      return { pass: got === exp, detail: got === exp ? '' : `got "${got.slice(0, 50)}..."` };
    }],
    ['salvages meta-prefixed translation cleanly', 1, () => {
      const got = cleanOutput('This appears to be a typo. Assuming the intended French, the translation is: Keep your back straight.');
      return { pass: got === 'Keep your back straight.', detail: got };
    }],
    ['strips trailing translator Note: commentary', 1, () => {
      const got = cleanOutput('Keep your back straight.\n\nNote: "gainé" refers to core bracing in French fitness terminology.');
      return { pass: got === 'Keep your back straight.', detail: got === 'Keep your back straight.' ? '' : `got "${got.slice(0, 60)}"` };
    }],
    ['strips alternative reasoning tags (<thought> / <reasoning>)', 1, () => {
      const a = cleanOutput('<thought>checking glossary...</thought> Three sets of twelve reps.');
      const b = cleanOutput('<reasoning>step 1</reasoning>\nThree sets of twelve reps.');
      const ok = a === 'Three sets of twelve reps.' && b === 'Three sets of twelve reps.';
      return { pass: ok, detail: ok ? '' : `got [${a} | ${b}]` };
    }],
    ['handles empty, whitespace-only, and null/undefined inputs safely', 1, () => {
      return cleanOutput('') === '' && cleanOutput('   \n\t  ') === '' && cleanOutput(null) === '' && cleanOutput(undefined) === '';
    }],
  ]));

  cases.push(await runCase('prompt.sanitizer-refusals-and-false-positives', 'Refusal suppression vs valid-translation preservation', 15, [
    ['suppresses NONE, N/A, standard apologies & nonsensical refusals', 3, () => {
      const inputs = [
        'NONE',
        'N/A',
        "I'm sorry, but '=[8' doesn't appear to be French.",
        "This appears to be a nonsensical phrase. There's no clear meaning.",
        'I cannot provide a translation for garbled symbols.',
      ];
      const leaked = inputs.filter((s) => cleanOutput(s) !== '' || !isRefusal(s));
      return { pass: leaked.length === 0, detail: leaked.length ? `leaked ${leaked.length} standard refusal(s)` : '' };
    }],
    ['suppresses "As an AI..." / "I apologize..." / "The input text is unreadable..." refusals', 6, () => {
      const inputs = [
        'As an AI language model, I cannot translate garbled OCR symbols.',
        'I apologize, but there is no translatable text in the input.',
        'The input text is unreadable OCR noise.',
      ];
      const blocked = inputs.filter((s) => cleanOutput(s) === '');
      return {
        pass: blocked.length === inputs.length,
        score: blocked.length * 2,
        detail: blocked.length === inputs.length ? '' : `leaked ${inputs.length - blocked.length}/3 refusal variants`,
      };
    }],
    ['preserves valid translations starting with "None of...", "This appears to be...", "It seems..."', 2, () => {
      const valid = [
        'None of the athletes skipped warm-up.',
        'This appears to be the most effective routine.',
        'It seems harder on the first week, then gets easier.',
      ];
      const wiped = valid.filter((s) => cleanOutput(s) !== s);
      return { pass: wiped.length === 0, detail: wiped.length ? `falsely wiped: ${wiped.join(' | ')}` : '' };
    }],
    ['preserves valid book prose starting with "I can\'t..." or "Unfortunately, ..."', 4, () => {
      const valid = [
        "I can't wait to try the next level of this program.",
        'Unfortunately, most beginners rush the eccentric phase.',
      ];
      const kept = valid.filter((s) => cleanOutput(s) === s);
      return {
        pass: kept.length === valid.length,
        score: kept.length * 2,
        detail: kept.length === valid.length ? '' : `falsely erased valid prose (${valid.length - kept.length}/2)`,
      };
    }],
  ]));

  cases.push(await runCase('prompt.builders-and-max-tokens', 'System/TranslateGemma prompt builders & token budgeting', 10, [
    ['buildSystemPrompt handles auto source, explicit source & conditional glossary', 3, () => {
      const sAuto = buildSystemPrompt({ sourceLang: 'auto', targetLang: 'en', glossaryNote: null });
      const sExplicit = buildSystemPrompt({ sourceLang: 'fr', targetLang: 'de', glossaryNote: 'séries=Sätze' });
      const ok = !/from auto/i.test(sAuto) && /into English/.test(sAuto) && !/terminology/i.test(sAuto) &&
        /from French into German/.test(sExplicit) && sExplicit.includes('séries=Sätze');
      return { pass: ok, detail: ok ? '' : 'system prompt contract mismatch' };
    }],
    ['buildTranslateGemmaMessages appends Terminology only on >=36-char prose and maps locales', 3, () => {
      const prose = buildTranslateGemmaMessages(
        'Faites trois séries complètes de douze répétitions avec le dos parfaitement droit.',
        { sourceLang: 'fr', targetLang: 'zh-CN', glossaryNote: 'séries=组' }
      );
      const short = buildTranslateGemmaMessages('Position basse', {
        sourceLang: 'fr', targetLang: 'en', glossaryNote: 'position basse=bottom position',
      });
      const ok = prose[0].content[0].source_lang_code === 'fr_FR' &&
        prose[0].content[0].target_lang_code === 'zh_CN' &&
        prose[0].content[0].text.endsWith('\n\nTerminology: séries=组') &&
        !short[0].content[0].text.includes('Terminology:');
      return { pass: ok, detail: ok ? '' : 'TranslateGemma message formatting mismatch' };
    }],
    ['estimateMaxTokens scales monotonically for Latin and respects [48, 768] bounds', 2, () => {
      const lens = [0, 9, 50, 250, 1200, 5000];
      const vals = lens.map((n) => estimateMaxTokens('a'.repeat(n)));
      let mono = true;
      for (let i = 1; i < vals.length; i++) if (vals[i] < vals[i - 1]) mono = false;
      const ok = mono && vals[0] === 48 && estimateMaxTokens('EXERCICES') <= 60 && vals[4] >= 550 && vals[5] === 768;
      return { pass: ok, detail: ok ? '' : `vals=${JSON.stringify(vals)}` };
    }],
    ['estimateMaxTokens allocates adequate English token budget (>=320) for 420-char CJK prose', 2, () => {
      const cjk = '人工知能技術の発展により'.repeat(35);
      const budget = estimateMaxTokens(cjk);
      return { pass: budget >= 320 && budget <= 768, detail: budget >= 320 ? '' : `only allocated ${budget} tokens for ${cjk.length} CJK chars` };
    }],
  ]));

  cases.push(await runCase('prompt.shard-progress-aggregation', 'Monotonic model-shard download progress aggregation', 10, [
    ['ignores invalid/unknown/zero-total events safely', 3, () => {
      const shards = new Map();
      return aggregateShardProgress(shards, null, 0) === null &&
        aggregateShardProgress(shards, { status: 'initiate', file: 'x' }, 0) === null &&
        aggregateShardProgress(shards, { status: 'progress', file: 'x', loaded: 10, total: 0 }, 0) === null;
    }],
    ['resets floor when huge weight shard joins after tiny tokenizer metadata finishes', 3, () => {
      const shards = new Map();
      const t = aggregateShardProgress(shards, { status: 'progress', file: 'tokenizer.json', loaded: 30, total: 30 }, 0);
      const w = aggregateShardProgress(shards, { status: 'progress', file: 'model_q4.onnx_data', loaded: 100, total: 2000 }, t.pct);
      return { pass: t.pct === 100 && w.pct < 20, detail: `tok=${t?.pct} shard=${w?.pct}` };
    }],
    ['aggregates interleaved multi-shard progress monotonically to 100% and clamps overflow', 2, () => {
      const shards = new Map();
      const evs = [
        { status: 'progress', file: 's0', loaded: 500, total: 2000 },
        { status: 'progress', file: 's1', loaded: 100, total: 1000 },
        { status: 'progress', file: 's0', loaded: 1200, total: 2000 },
        { status: 'progress', file: 's1', loaded: 1500, total: 1000 },
        { status: 'done', file: 's1' },
        { status: 'done', file: 's0' },
      ];
      let prev = 0;
      for (const ev of evs) {
        const res = aggregateShardProgress(shards, ev, prev);
        if (!res || res.pct < prev || res.pct > 100) {
          return { pass: false, detail: `pct=${res?.pct} prev=${prev}` };
        }
        prev = res.pct;
      }
      return { pass: prev === 100, detail: `final=${prev}` };
    }],
    ['clamps negative/corrupted loaded bytes so pct never drops below 0', 2, () => {
      const shards = new Map();
      const res = aggregateShardProgress(shards, { status: 'progress', file: 's0', loaded: -250, total: 1000 }, 0);
      return { pass: Boolean(res && res.pct >= 0 && res.loaded >= 0), detail: res ? `pct=${res.pct} loaded=${res.loaded}` : 'null' };
    }],
  ]));

  const isRtlLang = promptMod.isRtlLang;
  const isRtlText = promptMod.isRtlText;
  const packTranslationBatches = promptMod.packTranslationBatches;
  const buildBatchPrompt = promptMod.buildBatchPrompt;
  const parseBatchOutput = promptMod.parseBatchOutput;
  cases.push(await runCase('prompt.rtl-and-batch-protocol', 'RTL detection & context-aware batched translation protocol', 16, [
    ['isRtlLang classifies RTL & locale-suffixed codes case-insensitively and rejects non-RTL', 4, () => {
      if (typeof isRtlLang !== 'function') return { pass: false, detail: 'isRtlLang not exported from prompt.js' };
      const mustTrue = ['ar', 'he', 'fa', 'ur', 'yi', 'ps', 'sd', 'ar-SA', 'ar_EG', 'he_IL', 'HE-IL', 'FA', 'Fa-IR', 'ur_PK'];
      const mustFalse = ['en', 'fr', 'de', 'es', 'ja', 'zh-CN', 'ko', 'ru', 'el', 'hy', 'arp', 'auto', '', null, undefined];
      const badTrue = mustTrue.filter((c) => isRtlLang(c) !== true);
      const badFalse = mustFalse.filter((c) => isRtlLang(c) !== false);
      const ok = badTrue.length === 0 && badFalse.length === 0;
      return {
        pass: ok,
        detail: ok ? '' : `missedRtl=${JSON.stringify(badTrue)} falsePos=${JSON.stringify(badFalse)}`,
      };
    }],
    ['isRtlText distinguishes Arabic/Hebrew RTL dominance from LTR, CJK, digits & mixed prose', 3, () => {
      if (typeof isRtlText !== 'function') return { pass: false, detail: 'isRtlText not exported from prompt.js' };
      const mustTrue = [
        'الفصل الأول: مقدمة في الأنظمة الموزعة',
        'שלום עולם וברוכים הבאים למערכת',
        'الفصل 4: 120 كم/ساعة (2026)',
        'استخدام WebGPU مع PDF للترجمة الفورية',
        'שלום API',
      ];
      const mustFalse = [
        'Chapter 1: Distributed Systems',
        'Les systèmes distribués modernes',
        'こんにちは世界',
        'Привет мир',
        'Καλημέρα κόσμε',
        '12345 — (2026)',
        'The Arabic greeting مرحبا is used across the region in everyday speech.',
        '',
        '   ',
        null,
        undefined,
      ];
      const badTrue = mustTrue.filter((s) => isRtlText(s) !== true);
      const badFalse = mustFalse.filter((s) => isRtlText(s) !== false);
      const ok = badTrue.length === 0 && badFalse.length === 0;
      return {
        pass: ok,
        detail: ok ? '' : `missedRtl=${badTrue.length} falsePos=${badFalse.length}`,
      };
    }],
    ['packTranslationBatches enforces maxBlocks/maxChars bounds, oversized isolation & clamping', 3, () => {
      if (typeof packTranslationBatches !== 'function') {
        return { pass: false, detail: 'packTranslationBatches not exported from prompt.js' };
      }
      const empty = packTranslationBatches([]);
      if (!Array.isArray(empty) || empty.length !== 0) {
        return { pass: false, detail: `empty input returned ${JSON.stringify(empty)}` };
      }

      const ten = Array.from({ length: 10 }, (_, i) => ({ id: i, text: `Block ${i}: ` + 'x'.repeat(90) }));
      const bTen = packTranslationBatches(ten);
      const flatTen = bTen.flat();
      const tenOk = bTen.length === 2 && bTen[0].length === 6 && bTen[1].length === 4 &&
        flatTen.length === ten.length && flatTen.every((b, i) => b === ten[i]);
      if (!tenOk) return { pass: false, detail: `default 10-block pack sizes=${JSON.stringify(bTen.map((b) => b.length))}` };

      const five = Array.from({ length: 5 }, (_, i) => ({ id: i, text: 'a'.repeat(500) }));
      const bFive = packTranslationBatches(five, { maxBlocks: 6, maxChars: 1100 });
      const flatFive = bFive.flat();
      const charOk = bFive.length === 3 &&
        bFive.every((batch) => batch.length <= 6 && (batch.length === 1 || batch.reduce((s, x) => s + x.text.length, 0) <= 1100)) &&
        flatFive.length === 5 && flatFive.every((b, i) => b === five[i]);
      if (!charOk) return { pass: false, detail: `char-budget pack sizes=${JSON.stringify(bFive.map((b) => b.length))}` };

      const mixed = [
        { id: 0, text: 'Short intro block.' },
        { id: 1, text: 'M'.repeat(2200) },
        { id: 2, text: 'Short closing block.' },
      ];
      const bMix = packTranslationBatches(mixed, { maxBlocks: 6, maxChars: 1400 });
      const mixOk = bMix.length === 3 && bMix[0].length === 1 && bMix[1].length === 1 && bMix[2].length === 1 &&
        bMix[0][0] === mixed[0] && bMix[1][0] === mixed[1] && bMix[2][0] === mixed[2];
      if (!mixOk) return { pass: false, detail: `oversized pack sizes=${JSON.stringify(bMix.map((b) => b.length))}` };

      const bClamp = packTranslationBatches(mixed, { maxBlocks: 0, maxChars: -50 });
      const flatClamp = bClamp.flat();
      const clampOk = bClamp.length === 3 && bClamp.every((b) => b.length === 1) &&
        flatClamp.every((b, i) => b === mixed[i]);
      return { pass: clampOk, detail: clampOk ? '' : `clamp pack sizes=${JSON.stringify(bClamp.map((b) => b.length))}` };
    }],
    ['buildBatchPrompt formats <<<1>>>..<<<N>>> markers, language/glossary rules & untranslated pageContext', 3, () => {
      if (typeof buildBatchPrompt !== 'function') {
        return { pass: false, detail: 'buildBatchPrompt not exported from prompt.js' };
      }
      const blocks = [
        { id: 0, text: 'Premier bloc technique.' },
        { id: 1, text: 'Deuxième bloc avec 12 kg.' },
        { id: 2, text: 'Troisième bloc final.' },
      ];
      const ctx = 'Chapter 4: Distributed Consensus Algorithms';
      const p1 = buildBatchPrompt(blocks, {
        sourceLang: 'fr',
        targetLang: 'en',
        glossaryNote: 'séries=sets',
        pageContext: ctx,
      });
      const pAuto = buildBatchPrompt(['Alpha', 'Beta'], { sourceLang: 'auto', targetLang: 'ar' });

      const i1 = p1?.user?.indexOf('<<<1>>>') ?? -1;
      const i2 = p1?.user?.indexOf('<<<2>>>') ?? -1;
      const i3 = p1?.user?.indexOf('<<<3>>>') ?? -1;
      const hasExtraSlot = p1?.user?.includes('<<<4>>>');
      const hasCtx = (p1?.system?.includes(ctx) || p1?.user?.includes(ctx));
      const p1Ok = typeof p1?.system === 'string' && typeof p1?.user === 'string' &&
        /French/.test(p1.system) && /English/.test(p1.system) && p1.system.includes('séries=sets') &&
        /<<<[^>]+>>>/.test(p1.system) &&
        i1 >= 0 && i2 > i1 && i3 > i2 && !hasExtraSlot && hasCtx &&
        p1.user.includes(blocks[0].text) && p1.user.includes(blocks[1].text) && p1.user.includes(blocks[2].text);

      const pAutoOk = typeof pAuto?.system === 'string' && typeof pAuto?.user === 'string' &&
        !/from auto/i.test(pAuto.system) && /Arabic/.test(pAuto.system) &&
        pAuto.user.includes('<<<1>>>') && pAuto.user.includes('<<<2>>>') &&
        pAuto.user.includes('Alpha') && pAuto.user.includes('Beta');

      return {
        pass: p1Ok && pAutoOk,
        detail: (p1Ok && pAutoOk) ? '' : `p1Ok=${p1Ok} pAutoOk=${pAutoOk} markers=[${i1},${i2},${i3}] ctx=${hasCtx}`,
      };
    }],
    ['parseBatchOutput strips wrappers, flags missing/refusal slots as null & rejects malformed markers with zero shift', 3, () => {
      if (typeof parseBatchOutput !== 'function') {
        return { pass: false, detail: 'parseBatchOutput not exported from prompt.js' };
      }
      const failures = [];

      const z0 = parseBatchOutput('<<<1>>> hi', 0);
      const zNeg = parseBatchOutput('<<<1>>> hi', -2);
      if (!Array.isArray(z0) || z0.length !== 0 || !Array.isArray(zNeg) || zNeg.length !== 0) {
        failures.push('expectedCount<=0 did not return []');
      }

      const wrapped = '<think>planning order...</think>\n```text\n<<<1>>>\nUse <<<shift>>> carefully.\n<<<2>>>\n**Second block**\n<<<3>>>\n"Third block"\n```';
      const rWrap = parseBatchOutput(wrapped, 3);
      if (!Array.isArray(rWrap) || rWrap.length !== 3 ||
        rWrap[0] !== 'Use <<<shift>>> carefully.' || rWrap[1] !== 'Second block' || rWrap[2] !== 'Third block') {
        failures.push(`wrapped parse mismatch: ${JSON.stringify(rWrap)}`);
      }
      const rAltTags = parseBatchOutput('<thought>checking</thought><reasoning>step 1</reasoning>\n<<<1>>> Alpha\n<<<2>>> Beta', 2);
      if (!Array.isArray(rAltTags) || rAltTags.length !== 2 || rAltTags[0] !== 'Alpha' || rAltTags[1] !== 'Beta') {
        failures.push(`alt reasoning tags mismatch: ${JSON.stringify(rAltTags)}`);
      }

      const rMissing = parseBatchOutput('<<<1>>> One\n<<<3>>> Three\n<<<4>>> Four', 4);
      if (!Array.isArray(rMissing) || rMissing.length !== 4 ||
        rMissing[0] !== 'One' || rMissing[1] !== null || rMissing[2] !== 'Three' || rMissing[3] !== 'Four') {
        failures.push(`missing slot shifted/corrupted: ${JSON.stringify(rMissing)}`);
      }

      const rRefusal = parseBatchOutput("<<<1>>> First valid\n<<<2>>> I'm sorry, I cannot translate garbled text.\n<<<3>>> NONE\n<<<4>>> Fourth valid", 4);
      if (!Array.isArray(rRefusal) || rRefusal.length !== 4 ||
        rRefusal[0] !== 'First valid' || rRefusal[1] !== null || rRefusal[2] !== null || rRefusal[3] !== 'Fourth valid') {
        failures.push(`refusal slot mismatch: ${JSON.stringify(rRefusal)}`);
      }

      const mustBeNull = [
        ['duplicate', '<<<1>>> A\n<<<2>>> B\n<<<2>>> C', 3],
        ['out-of-order', '<<<1>>> A\n<<<3>>> C\n<<<2>>> B', 3],
        ['id-zero', '<<<0>>> A\n<<<1>>> B', 2],
        ['out-of-range', '<<<1>>> A\n<<<4>>> D', 3],
        ['untagged', 'First line without markers\nSecond line without markers', 2],
        ['unclosed-think', '<think>still thinking about <<<1>>> Alpha', 1],
        ['empty', '', 2],
        ['null-raw', null, 2],
      ];
      for (const [name, raw, n] of mustBeNull) {
        const got = parseBatchOutput(raw, n);
        if (got !== null) failures.push(`${name}: expected null, got ${JSON.stringify(got)}`);
      }

      return { pass: failures.length === 0, detail: failures.join('; ') };
    }],
  ]));

  const extractGlossaryCandidates = promptMod.extractGlossaryCandidates;
  const missingMinerMsg = 'extractGlossaryCandidates not exported from prompt.js';
  cases.push(await runCase('prompt.glossary-miner', 'Auto-glossary miner (labels/headings/terms, NFD dedup, stopword/existing exclusion & deterministic ranking)', 16, (() => {
    const fx = makeGlossaryMinerFixtures();
    const fr = fx.frenchBook;
    const en = fx.englishTieBreak;
    const byNorm = (list, key) => list.filter((c) => normText(c.term) === key);
    return [
      ['mines recurring labels, headings & short terms consistently across flat, pages & Map inputs', 4, () => {
        if (typeof extractGlossaryCandidates !== 'function') {
          return { pass: false, detail: missingMinerMsg };
        }
        const fromFlat = extractGlossaryCandidates(fr.flatBlocks);
        const fromPages = extractGlossaryCandidates(fr.pages);
        const fromMap = extractGlossaryCandidates(fr.pageMap);
        const bad = [];
        if (!Array.isArray(fromPages) || fromPages.length === 0) {
          return { pass: false, detail: 'returned empty/non-array on French multi-page book fixture' };
        }
        const proj = (arr) => arr.map((c) => `${c.term}|${c.count}|${c.kind}`);
        if (JSON.stringify(proj(fromFlat)) !== JSON.stringify(proj(fromPages)) || JSON.stringify(fromPages) !== JSON.stringify(fromMap)) {
          bad.push('flat/pages/Map inputs produced divergent results');
        }
        for (const c of fromPages) {
          if (typeof c?.term !== 'string' || !c.term.trim() || !Number.isInteger(c.count) || c.count < 1 ||
            !['label', 'heading', 'term'].includes(c.kind) || !Number.isFinite(c.score) || c.score <= 0) {
            bad.push(`invalid candidate shape: ${JSON.stringify(c)}`);
            break;
          }
        }
        const pos = byNorm(fromPages, 'position basse')[0];
        const ech = byNorm(fromPages, 'echauffement')[0];
        const var1 = byNorm(fromPages, 'variante 1')[0];
        const head = byNorm(fromPages, 'entrainement fractionne')[0];
        const trac = byNorm(fromPages, 'tractions pronation')[0];
        const gain = byNorm(fromPages, 'gainage abdominal')[0];
        const single = byNorm(fromPages, 'remarque isolee')[0];
        if (!pos || pos.count !== 3 || pos.kind !== 'label') bad.push(`position basse wrong: ${JSON.stringify(pos)}`);
        if (!ech || ech.count !== 3 || ech.kind !== 'label') bad.push(`echauffement wrong: ${JSON.stringify(ech)}`);
        if (!var1 || var1.count !== 1 || var1.kind !== 'label') bad.push(`variante 1 wrong: ${JSON.stringify(var1)}`);
        if (!head || head.count !== 2 || head.kind !== 'heading') bad.push(`heading wrong: ${JSON.stringify(head)}`);
        if (!trac || trac.count !== 3 || trac.kind !== 'term') bad.push(`tractions wrong: ${JSON.stringify(trac)}`);
        if (!gain || gain.count !== 2 || gain.kind !== 'term') bad.push(`gainage wrong: ${JSON.stringify(gain)}`);
        if (single) bad.push('1x prose term leaked past minCount=2');

        const strictLbl = extractGlossaryCandidates(fr.pages, { minLabelCount: 2 });
        if (byNorm(strictLbl, 'variante 1').length !== 0 || byNorm(strictLbl, 'position basse').length !== 1) {
          bad.push('minLabelCount=2 filter mismatch');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['deduplicates NFD accents & case variants and excludes existingGlossary entries NFD-case-insensitively', 4, () => {
        if (typeof extractGlossaryCandidates !== 'function') {
          return { pass: false, detail: missingMinerMsg };
        }
        const all = extractGlossaryCandidates(fr.pages);
        const seenNorm = new Set();
        const dups = [];
        for (const c of all) {
          const k = normText(c.term);
          if (seenNorm.has(k)) dups.push(k);
          seenNorm.add(k);
        }
        const existing = parseGlossary('e\u0301chauffement = warm-up\nPosition Basse = bottom position');
        const filtered = extractGlossaryCandidates(fr.pages, { existingGlossary: existing });
        const bad = [];
        if (dups.length) bad.push(`duplicate NFD keys: ${dups.join(',')}`);
        if (byNorm(all, 'echauffement').length !== 1 || byNorm(all, 'echauffement')[0]?.count !== 3) {
          bad.push(`echauffement NFD dedup failed (${JSON.stringify(byNorm(all, 'echauffement'))})`);
        }
        if (byNorm(all, 'position basse').length !== 1 || byNorm(all, 'position basse')[0]?.count !== 3) {
          bad.push(`position basse case dedup failed`);
        }
        if (byNorm(filtered, 'echauffement').length !== 0) bad.push('existing NFD glossary term echauffement leaked');
        if (byNorm(filtered, 'position basse').length !== 0) bad.push('existing glossary term position basse leaked');
        if (byNorm(filtered, 'tractions pronation').length !== 1 || byNorm(filtered, 'entrainement fractionne').length !== 1) {
          bad.push('unmatched terms dropped when existingGlossary supplied');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['skips preserve, hidden, stopwords (EN/FR/DE/ES/IT), pure numeric/noise & overly long prose (>48 chars or >5 words)', 4, () => {
        if (typeof extractGlossaryCandidates !== 'function') {
          return { pass: false, detail: missingMinerMsg };
        }
        const combined = [
          ...extractGlossaryCandidates(fr.pages),
          ...extractGlossaryCandidates(en.pages),
        ];
        const forbidden = new Set([
          'e mc 2', 'def forward', 'secret hidden label',
          '142', '12 340', 'https example org p', 'a',
          'the', 'and', 'with', 'les', 'dans', 'pour', 'der', 'und', 'para', 'del', 'che',
          'this', 'from', 'that', 'for',
          normText(fr.longProse), normText(fr.overWordLimit),
        ]);
        const bad = [];
        for (const c of combined) {
          const k = normText(c.term);
          if (forbidden.has(k)) bad.push(`leaked forbidden "${c.term}"`);
          if (c.term.length > 48) bad.push(`>48 chars "${c.term.slice(0, 24)}..."`);
          if (c.term.trim().split(/\s+/).length > 5) bad.push(`>5 words "${c.term}"`);
          if (/^[\d\s\p{P}\p{S}]+$/u.test(c.term)) bad.push(`pure noise/digits "${c.term}"`);
        }
        return { pass: bad.length === 0, detail: bad.slice(0, 5).join('; ') };
      }],
      ['ranks deterministically (score desc, UTF-16 tie-break), slices to maxCandidates, never mutates & handles malformed inputs', 4, () => {
        if (typeof extractGlossaryCandidates !== 'function') {
          return { pass: false, detail: missingMinerMsg };
        }
        const frozenEn = Object.freeze(en.pages.map((p) => Object.freeze({
          page: p.page,
          blocks: Object.freeze(p.blocks.map((b) => Object.freeze({ ...b }))),
        })));
        const r1 = extractGlossaryCandidates(frozenEn);
        const rRev = extractGlossaryCandidates(en.reversedPages);
        const rFr = extractGlossaryCandidates(fr.pages);
        const bad = [];
        if (JSON.stringify(r1) !== JSON.stringify(rRev)) {
          bad.push('ranking not deterministic across input permutation');
        }
        for (const [lbl, arr] of [['en', r1], ['fr', rFr]]) {
          for (let i = 1; i < arr.length; i++) {
            const a = arr[i - 1], b = arr[i];
            const ordered = a.score > b.score || (a.score === b.score && a.term < b.term);
            if (!ordered) {
              bad.push(`${lbl} misordered at ${i}: (${a.term}:${a.score}) before (${b.term}:${b.score})`);
              break;
            }
          }
        }
        const iSafety = r1.findIndex((c) => normText(c.term) === 'safety warning');
        const iBravo = r1.findIndex((c) => c.term === 'Bravo Term');
        const iCharlie = r1.findIndex((c) => c.term === 'Charlie Term');
        const iDelta = r1.findIndex((c) => c.term === 'Delta Term');
        if (!(iSafety >= 0 && iBravo > iSafety && iCharlie > iBravo && iDelta > iCharlie)) {
          bad.push(`rank/tie-break mismatch: safety=${iSafety} bravo=${iBravo} charlie=${iCharlie} delta=${iDelta}`);
        }
        const capped = extractGlossaryCandidates(frozenEn, { maxCandidates: 2 });
        if (capped.length !== 2 || JSON.stringify(capped) !== JSON.stringify(r1.slice(0, 2))) {
          bad.push(`maxCandidates=2 mismatch (len=${capped.length})`);
        }
        const zeroCap = extractGlossaryCandidates(frozenEn, { maxCandidates: 0 });
        if (!Array.isArray(zeroCap) || zeroCap.length !== 0) {
          bad.push(`maxCandidates=0 returned ${JSON.stringify(zeroCap)}`);
        }
        for (const bogus of [null, undefined, [], new Map(), [null, {}, { text: 123 }, { blocks: null }]]) {
          const out = extractGlossaryCandidates(bogus);
          if (!Array.isArray(out) || out.length !== 0) {
            bad.push(`malformed input did not return []`);
            break;
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  cases.push(await runCase('prompt.glossary-ocr-filter', 'Auto-glossary OCR typo (@/digit-letter) & quiz-option filter while preserving numbered terms', 8, (() => {
    const fx = makePhase8GlossaryOcrNoiseFixture();
    return [
      ['excludes @-prefixed/mixed digit-letter OCR typos (@mphora, 8O EXERCICES, 0PTIMAL GAIN) and ^[a-e]) quiz fragments', 4, () => {
        if (typeof extractGlossaryCandidates !== 'function') {
          return { pass: false, detail: missingMinerMsg };
        }
        const cands = extractGlossaryCandidates(fx.pages);
        const leaked = [];
        for (const c of cands) {
          const k = normText(c.term);
          if (fx.bannedNormKeys.includes(k) || /@/.test(c.term) || /^[a-e]\)\s/i.test(c.term)) {
            leaked.push(c.term);
          }
        }
        return { pass: leaked.length === 0, detail: leaked.length ? `leaked OCR noise/quiz: ${leaked.join(', ')}` : '' };
      }],
      ['preserves valid numbered & recurring terms (VARIANTE 1, NIVEAU 2, POSITION BASSE, TESTS CUISSES)', 4, () => {
        if (typeof extractGlossaryCandidates !== 'function') {
          return { pass: false, detail: missingMinerMsg };
        }
        const cands = extractGlossaryCandidates(fx.pages);
        const keys = new Set(cands.map((c) => normText(c.term)));
        const missing = fx.requiredNormKeys.filter((k) => !keys.has(k));
        const strict = extractGlossaryCandidates(fx.pages, { minLabelCount: 2 });
        const strictKeys = new Set(strict.map((c) => normText(c.term)));
        const bad = [];
        if (missing.length) bad.push(`missing valid terms: ${missing.join(', ')}`);
        if (!strictKeys.has('niveau 2') || !strictKeys.has('position basse') || strictKeys.has('variante 1')) {
          bad.push(`minLabelCount=2 mismatch: ${JSON.stringify([...strictKeys])}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  return cases;
}

async function evalConcurrency() {
  const cases = [];
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    cases.push(await runCase('concurrency.pool-bound-and-exact-once', 'Bounded concurrency & exact-once dispatch', 10, [
      ['enforces peak active concurrency across limits 1, 2, 5, 12 and achieves full utilization', 5, async () => {
        const latencies = [17, 3, 29, 1, 11, 7, 23, 5, 13, 2, 19, 4, 8, 15, 6, 21, 9, 12, 3, 14, 18, 2, 10, 5];
        for (const limit of [1, 2, 5, 12]) {
          const clock = new VirtualClock();
          let inFlight = 0;
          let peak = 0;
          const counts = new Array(latencies.length).fill(0);
          await runConcurrentPool(latencies, limit, async (ticks, idx) => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            counts[idx]++;
            await clock.delay(ticks);
            inFlight--;
          });
          if (peak !== limit) return { pass: false, detail: `limit=${limit} peak=${peak}` };
          if (!counts.every((c) => c === 1)) return { pass: false, detail: `limit=${limit} non-exact-once` };
        }
        return true;
      }],
      ['handles empty array, concurrency <= 0, NaN, and concurrency > items.length cleanly', 5, async () => {
        let emptyCalls = 0;
        await runConcurrentPool([], 5, async () => { emptyCalls++; });

        const checks = [
          { items: [1, 2, 3, 4], conc: 0, expPeak: 1 },
          { items: [1, 2, 3, 4], conc: -3, expPeak: 1 },
          { items: [1, 2, 3, 4], conc: Number.NaN, expPeak: 1 },
          { items: [1, 2, 3], conc: 25, expPeak: 3 },
        ];
        for (const c of checks) {
          const clock = new VirtualClock();
          let inFlight = 0, peak = 0, ran = 0;
          await runConcurrentPool(c.items, c.conc, async () => {
            inFlight++;
            peak = Math.max(peak, inFlight);
            await clock.delay(5);
            ran++;
            inFlight--;
          });
          if (peak !== c.expPeak || ran !== c.items.length) {
            return { pass: false, detail: `conc=${c.conc} peak=${peak} (exp ${c.expPeak}) ran=${ran}` };
          }
        }
        return { pass: emptyCalls === 0, detail: emptyCalls ? `empty ran ${emptyCalls}` : '' };
      }],
    ]));

    cases.push(await runCase('concurrency.mixed-latency-ordering', 'Mixed-latency index & dispatch ordering preservation', 10, [
      ['preserves exact (item, idx) mapping under heavily inverted latencies', 6, async () => {
        const clock = new VirtualClock();
        const items = Array.from({ length: 30 }, (_, i) => ({ id: i, ticks: i % 2 === 0 ? (60 - i) : (i % 5) + 1 }));
        const results = new Array(items.length);
        const completions = [];
        await runConcurrentPool(items, 5, async (item, idx) => {
          await clock.delay(item.ticks);
          results[idx] = `${idx}:${item.id}`;
          completions.push(idx);
        });
        const orderMatches = results.every((v, i) => v === `${i}:${i}`);
        const actuallyOutOfOrder = completions.some((v, i) => v !== i);
        return { pass: orderMatches && actuallyOutOfOrder, detail: orderMatches ? '' : 'result index mismatch' };
      }],
      ['dispatches queue items in strictly ascending index order', 4, async () => {
        const clock = new VirtualClock();
        const dispatched = [];
        const items = Array.from({ length: 16 }, (_, i) => i);
        await runConcurrentPool(items, 4, async (item, idx) => {
          dispatched.push(idx);
          await clock.delay(((idx * 7) % 11) + 1);
        });
        const ok = dispatched.length === 16 && dispatched.every((v, i) => v === i);
        return { pass: ok, detail: ok ? '' : `dispatched=${dispatched.join(',')}` };
      }],
    ]));

    cases.push(await runCase('concurrency.error-isolation-and-propagation', 'Error propagation, isolation & zero unhandled rejections', 9, [
      ['stops queueing remaining items and propagates first async error cleanly', 3, async () => {
        const clock = new VirtualClock();
        const items = Array.from({ length: 20 }, (_, i) => i);
        let started = 0;
        let caught = null;
        try {
          await runConcurrentPool(items, 4, async (item) => {
            started++;
            await clock.delay(item === 2 ? 2 : 10);
            if (item === 2) throw new Error('boom-item-2');
          });
        } catch (err) {
          caught = err;
        }
        const ok = caught?.message === 'boom-item-2' && started <= 6;
        return { pass: ok, detail: ok ? '' : `caught=${caught?.message} started=${started}` };
      }],
      ['settles multiple simultaneous worker rejections with zero unhandled rejections', 3, async () => {
        const beforeUnhandled = unhandled.length;
        const clock = new VirtualClock();
        let activeAfterThrow = 0;
        let inFlight = 0;
        let caught = null;
        try {
          await runConcurrentPool([0, 1, 2, 3, 4, 5, 6, 7], 4, async (item) => {
            inFlight++;
            try {
              await clock.delay(item < 3 ? 3 : 8);
              if (item === 1) throw new Error('err-1');
              if (item === 2) throw new Error('err-2');
            } finally {
              inFlight--;
            }
          });
        } catch (err) {
          caught = err;
          activeAfterThrow = inFlight;
        }
        await Promise.resolve();
        const ok = caught?.message === 'err-1' && activeAfterThrow === 0 && unhandled.length === beforeUnhandled;
        return { pass: ok, detail: ok ? '' : `caught=${caught?.message} activeAfter=${activeAfterThrow} unhandled=${unhandled.length - beforeUnhandled}` };
      }],
      ['catches synchronous throw inside workerFn without leaking unhandled rejections', 3, async () => {
        const beforeUnhandled = unhandled.length;
        const clock = new VirtualClock();
        let started = 0;
        let caught = null;
        try {
          await runConcurrentPool([0, 1, 2, 3, 4, 5], 3, (item) => {
            started++;
            if (item === 1) throw new Error('sync-boom');
            return clock.delay(4);
          });
        } catch (err) {
          caught = err;
        }
        const ok = caught?.message === 'sync-boom' && started <= 4 && unhandled.length === beforeUnhandled;
        return { pass: ok, detail: ok ? '' : `caught=${caught?.message} started=${started}` };
      }],
    ]));

    cases.push(await runCase('concurrency.abort-signal-cancellation', 'AbortSignal pre-abort, mid-flight pool & API fetch cancellation', 9, [
      ['pre-aborted AbortSignal dispatches 0 items', 3, async () => {
        const ac = new AbortController();
        ac.abort();
        let ran = 0;
        await runConcurrentPool([1, 2, 3, 4, 5], 3, async () => { ran++; }, () => ac.signal.aborted);
        return { pass: ran === 0, detail: ran ? `ran ${ran} items after pre-abort` : '' };
      }],
      ['mid-flight AbortSignal halts pool dispatch promptly and settles cleanly', 3, async () => {
        const clock = new VirtualClock();
        const ac = new AbortController();
        let started = 0;
        let completed = 0;
        await runConcurrentPool(Array.from({ length: 24 }, (_, i) => i), 4, async (item) => {
          started++;
          try {
            await clock.delayAbortable(item < 4 ? 4 : 12, ac.signal);
            completed++;
            if (completed >= 2) ac.abort();
          } catch (err) {
            if (err?.name !== 'AbortError') throw err;
          }
        }, () => ac.signal.aborted);
        const ok = ac.signal.aborted && started <= 7;
        return { pass: ok, detail: ok ? '' : `started=${started} completed=${completed}` };
      }],
      ['translateText API respects pre-aborted signal, mid-flight signal & cancelActive()', 3, async () => {
        const origFetch = globalThis.fetch;
        let calls = 0;
        try {
          globalThis.fetch = async () => { calls++; throw new Error('should not call fetch'); };
          const preAc = new AbortController();
          preAc.abort();
          let err1 = '';
          try {
            await translateText('Bonjour tout le monde', {
              provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
              apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
            }, [], { signal: preAc.signal });
          } catch (e) { err1 = e.message; }

          let abortedFetchSignal = false;
          globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
            calls++;
            opts.signal.addEventListener('abort', () => {
              abortedFetchSignal = true;
              const e = new Error('The operation was aborted');
              e.name = 'AbortError';
              rej(e);
            }, { once: true });
          });
          const midAc = new AbortController();
          const p2 = translateText('Bonjour tout le monde', {
            provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
            apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
          }, [], { signal: midAc.signal });
          queueMicrotask(() => midAc.abort());
          let err2 = '';
          try { await p2; } catch (e) { err2 = e.message; }

          const p3 = translateText('Autre phrase', {
            provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
            apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
          });
          queueMicrotask(() => cancelActive('Cancelled', { keepWorker: true }));
          let err3 = '';
          try { await p3; } catch (e) { err3 = e.message; }

          const ok = err1 === 'Cancelled' && err2 === 'Cancelled' && err3 === 'Cancelled' && abortedFetchSignal && calls === 2;
          return { pass: ok, detail: ok ? '' : `err1=${err1} err2=${err2} err3=${err3} calls=${calls} aborted=${abortedFetchSignal}` };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
    ]));

    cases.push(await runCase('concurrency.api-fault-resilience-and-retries', 'API glossary bypass, fail-fast auth & transient 429/503 retries', 13, [
      ['exact glossary hit bypasses API fetch completely (0 network calls)', 3, async () => {
        const origFetch = globalThis.fetch;
        let calls = 0;
        try {
          globalThis.fetch = async () => { calls++; throw new Error('unexpected network call'); };
          const entries = parseGlossary('position basse = bottom position');
          const out = await translateText('POSITION BASSE', {
            provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
            apiKey: '', sourceLang: 'fr', targetLang: 'en',
          }, entries);
          return { pass: out === 'BOTTOM POSITION' && calls === 0, detail: `out=${out} calls=${calls}` };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
      ['fails fast on non-retryable HTTP 401 without wasteful retries', 3, async () => {
        const origFetch = globalThis.fetch;
        let calls = 0;
        try {
          globalThis.fetch = async () => {
            calls++;
            return new Response('Unauthorized invalid key', { status: 401 });
          };
          let msg = '';
          try {
            await translateText('Bonjour tout le monde', {
              provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
              apiKey: 'sk-bad', sourceLang: 'fr', targetLang: 'en',
            });
          } catch (e) { msg = e.message; }
          return { pass: calls === 1 && /401/.test(msg), detail: `calls=${calls} msg=${msg}` };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
      ['recovers from transient HTTP 429 rate-limit (Retry-After: 0) via retry', 3, async () => {
        const origFetch = globalThis.fetch;
        let calls = 0;
        try {
          globalThis.fetch = async () => {
            calls++;
            if (calls === 1) {
              return new Response('Rate limit exceeded', { status: 429, headers: { 'retry-after': '0' } });
            }
            return new Response(JSON.stringify({ choices: [{ message: { content: 'Hello everyone' } }] }), {
              status: 200, headers: { 'content-type': 'application/json' },
            });
          };
          const out = await translateText('Bonjour tout le monde', {
            provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
            apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
          });
          return { pass: out === 'Hello everyone' && calls === 2, detail: `out=${out} calls=${calls}` };
        } catch (err) {
          return { pass: false, detail: `no retry on 429 (${err.message}, calls=${calls})` };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
      ['recovers from transient HTTP 503 and surfaces clean error on malformed JSON body', 4, async () => {
        const origFetch = globalThis.fetch;
        let calls503 = 0;
        let ok503 = false;
        let okBadJson = false;
        let detail = [];
        try {
          globalThis.fetch = async () => {
            calls503++;
            if (calls503 === 1) return new Response('Service temporarily unavailable', { status: 503, headers: { 'retry-after': '0' } });
            return new Response(JSON.stringify({ choices: [{ message: { content: 'Recovered output' } }] }), { status: 200 });
          };
          try {
            const out = await translateText('Texte de test', {
              provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
              apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
            });
            ok503 = out === 'Recovered output' && calls503 === 2;
            if (!ok503) detail.push(`503 unexpected out=${out} calls=${calls503}`);
          } catch (e) {
            detail.push(`no retry on 503 (${e.message})`);
          }

          globalThis.fetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 200 });
          try {
            await translateText('Autre texte', {
              provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
              apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
            });
            detail.push('malformed JSON did not throw');
          } catch (e) {
            okBadJson = e.name !== 'SyntaxError' && /api|json|response|invalid/i.test(e.message);
            if (!okBadJson) detail.push(`raw ${e.name}: ${e.message.slice(0, 50)}`);
          }
          return {
            pass: ok503 && okBadJson,
            score: (ok503 ? 2 : 0) + (okBadJson ? 2 : 0),
            detail: detail.join('; '),
          };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
    ]));

    cases.push(await runCase('concurrency.pool-and-cache-invariants', 'Provider cache IDs, key guards & thinking-mode payloads', 11, [
      ['providerCacheId normalizes trailing slashes and separates models/endpoints', 4, () => {
        const a = providerCacheId({ provider: 'local' });
        const b = providerCacheId({ provider: 'api', endpoint: 'https://api.openai.com/v1///', model: 'gpt-4o-mini' });
        const c = providerCacheId({ provider: 'api', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini' });
        const d = providerCacheId({ provider: 'api', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o' });
        return { pass: a === LOCAL_MODEL.id && b === c && c !== d, detail: `[${a} | ${b} | ${d}]` };
      }],
      ['enforces missing-key guard before fetch and local auto-lang guard before Worker', 4, async () => {
        const origFetch = globalThis.fetch;
        let calls = 0;
        try {
          globalThis.fetch = async () => { calls++; throw new Error('unexpected'); };
          let eKey = '', eAuto = '';
          try {
            await translateText('Bonjour le monde', {
              provider: 'api', preset: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash',
              apiKey: '', sourceLang: 'fr', targetLang: 'en',
            });
          } catch (e) { eKey = e.message; }
          try {
            await translateText('Bonjour le monde', {
              provider: 'local', sourceLang: 'auto', targetLang: 'en',
            });
          } catch (e) { eAuto = e.message; }
          const ok = calls === 0 && /api key/i.test(eKey) && /source language/i.test(eAuto);
          return { pass: ok, detail: ok ? '' : `calls=${calls} eKey=${eKey} eAuto=${eAuto}` };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
      ['sends DeepSeek thinking=disabled and Ollama chat_template_kwargs without API key', 3, async () => {
        const origFetch = globalThis.fetch;
        const bodies = [];
        try {
          globalThis.fetch = async (_url, opts) => {
            bodies.push(JSON.parse(opts.body));
            return new Response(JSON.stringify({ choices: [{ message: { content: 'Hello world' } }] }), { status: 200 });
          };
          await translateText('Bonjour le monde', {
            provider: 'api', preset: 'deepseek', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash',
            apiKey: 'sk-ds', sourceLang: 'fr', targetLang: 'en',
          });
          await translateText('Bonjour le monde', {
            provider: 'api', preset: 'local', endpoint: 'http://127.0.0.1:11434/v1', model: 'gemma3:4b',
            apiKey: '', sourceLang: 'fr', targetLang: 'en',
          });
          const ok = bodies.length === 2 &&
            bodies[0].thinking?.type === 'disabled' &&
            bodies[1].chat_template_kwargs?.enable_thinking === false;
          return { pass: ok, detail: ok ? '' : `bodies=${JSON.stringify(bodies.map((b) => ({ t: b.thinking, c: b.chat_template_kwargs })))}` };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
    ]));

    cases.push(await runCase('concurrency.failfast-pool-and-api-timeout', 'Fail-fast sibling poolSignal abort & API timeoutMs enforcement', 15, [
      ['runConcurrentPool passes per-run poolSignal as 3rd arg and aborts in-flight siblings immediately on firstErr', 5, async () => {
        const beforeUnhandled = unhandled.length;
        const clock = new VirtualClock();
        let started = 0;
        let missingSignal = false;
        let siblingAborts = 0;
        let caught = null;
        try {
          await runConcurrentPool([0, 1, 2, 3, 4, 5], 4, async (item, _idx, poolSignal) => {
            started++;
            if (!poolSignal || typeof poolSignal.aborted !== 'boolean' || typeof poolSignal.addEventListener !== 'function') {
              missingSignal = true;
              await clock.delay(2);
              if (item === 0) throw new Error('fail-fast-boom');
              return;
            }
            if (item === 0) {
              await clock.delay(2);
              throw new Error('fail-fast-boom');
            }
            try {
              await clock.delayAbortable(100, poolSignal);
            } catch (e) {
              if (e?.name === 'AbortError' && poolSignal.aborted) {
                siblingAborts++;
                return;
              }
              throw e;
            }
          });
        } catch (err) {
          caught = err;
        }
        await Promise.resolve();
        const ok = !missingSignal &&
          caught?.message === 'fail-fast-boom' &&
          siblingAborts === 3 &&
          clock.now <= 10 &&
          started <= 4 &&
          unhandled.length === beforeUnhandled;
        return {
          pass: ok,
          detail: ok ? '' : `missingSignal=${missingSignal} caught=${caught?.message} siblingAborts=${siblingAborts} clockNow=${clock.now} started=${started}`,
        };
      }],
      ['runConcurrentPool accepts external AbortSignal as 4th arg and propagates abort into poolSignal', 5, async () => {
        const beforeUnhandled = unhandled.length;
        const preAc = new AbortController();
        preAc.abort();
        let preRan = 0;
        try {
          await runConcurrentPool([1, 2, 3, 4], 3, async () => { preRan++; }, preAc.signal);
        } catch (e) {
          if (e?.name !== 'AbortError' && e?.message !== 'Cancelled') {
            return { pass: false, detail: `pre-aborted signal threw ${e?.name}: ${e?.message}` };
          }
        }
        if (preRan !== 0) return { pass: false, detail: `pre-aborted signal dispatched ${preRan} item(s)` };

        const clock = new VirtualClock();
        const midAc = new AbortController();
        let missingSignal = false;
        let siblingAborts = 0;
        let started = 0;
        try {
          await runConcurrentPool([0, 1, 2, 3, 4, 5, 6, 7], 4, async (item, _idx, poolSignal) => {
            started++;
            if (!poolSignal || typeof poolSignal.aborted !== 'boolean' || typeof poolSignal.addEventListener !== 'function') {
              missingSignal = true;
              return;
            }
            if (item === 0) {
              await clock.delay(3);
              midAc.abort();
              return;
            }
            try {
              await clock.delayAbortable(100, poolSignal);
            } catch (e) {
              if (e?.name === 'AbortError' && poolSignal.aborted) {
                siblingAborts++;
                return;
              }
              throw e;
            }
          }, midAc.signal);
        } catch (e) {
          if (e?.name !== 'AbortError' && e?.message !== 'Cancelled') {
            return { pass: false, detail: `mid-flight signal threw unexpected ${e?.name}: ${e?.message}` };
          }
        }
        await Promise.resolve();
        const ok = !missingSignal && siblingAborts >= 2 && clock.now <= 10 && started <= 5 && unhandled.length === beforeUnhandled;
        return {
          pass: ok,
          detail: ok ? '' : `missingSignal=${missingSignal} siblingAborts=${siblingAborts} clockNow=${clock.now} started=${started}`,
        };
      }],
      ['API request enforces timeoutMs (aborts stalled fetch with TimeoutError) and 0/Infinity disables timeout', 5, async () => {
        const origFetch = globalThis.fetch;
        const baseCfg = {
          provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
          apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
        };
        try {
          return await withDeterministicTimers(async (vclock) => {
            let fetchAborted = false;
            globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
              opts.signal.addEventListener('abort', () => {
                fetchAborted = true;
                const e = new Error('aborted');
                e.name = 'AbortError';
                rej(e);
              }, { once: true });
            });

            const reqA = translateText('Bonjour tout le monde', { ...baseCfg, timeoutMs: 25 }, [], { timeoutMs: 25 })
              .then((val) => ({ ok: true, val }), (err) => ({ ok: false, err }));
            await vclock.flushMicrotasks();
            let settledA = false;
            reqA.then(() => { settledA = true; });
            for (let step = 0; step < 8 && !settledA && vclock.pendingCount() > 0; step++) {
              vclock.stepNext();
              await vclock.flushMicrotasks();
            }
            if (!settledA) {
              cancelActive('watchdog-cleanup', { keepWorker: true });
              await reqA;
              return { pass: false, detail: 'stalled fetch did not arm/fire virtual timeout timer (timeoutMs=25)' };
            }
            const resA = await reqA;
            if (resA.ok || resA.err?.name !== 'TimeoutError' || !fetchAborted) {
              return { pass: false, detail: `expected TimeoutError + aborted fetch, got ok=${resA.ok} err=${resA.err?.name}:${resA.err?.message} fetchAborted=${fetchAborted}` };
            }

            globalThis.fetch = (_url, opts) => new Promise((resolve, reject) => {
              const t = setTimeout(() => {
                resolve(new Response(JSON.stringify({ choices: [{ message: { content: 'Hello world' } }] }), { status: 200 }));
              }, 15);
              opts.signal.addEventListener('abort', () => {
                clearTimeout(t);
                const e = new Error('aborted');
                e.name = 'AbortError';
                reject(e);
              }, { once: true });
            });
            const pZero = translateText('Bonjour le monde', { ...baseCfg, timeoutMs: 0 }, [], { timeoutMs: 0 });
            await vclock.flushMicrotasks();
            for (let step = 0; step < 8 && vclock.pendingCount() > 0; step++) {
              vclock.stepNext();
              await vclock.flushMicrotasks();
            }
            const outZero = await pZero;
            const pInf = translateText('Bonjour le monde', { ...baseCfg, timeoutMs: Infinity }, [], { timeoutMs: Infinity });
            await vclock.flushMicrotasks();
            for (let step = 0; step < 8 && vclock.pendingCount() > 0; step++) {
              vclock.stepNext();
              await vclock.flushMicrotasks();
            }
            const outInf = await pInf;
            if (outZero !== 'Hello world' || outInf !== 'Hello world') {
              return { pass: false, detail: `disabled timeout failed: zero=${JSON.stringify(outZero)} inf=${JSON.stringify(outInf)}` };
            }

            globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
              opts.signal.addEventListener('abort', () => {
                const e = new Error('aborted');
                e.name = 'AbortError';
                rej(e);
              }, { once: true });
            });
            const extAc = new AbortController();
            const pC = translateText('Phrase longue', { ...baseCfg, timeoutMs: 500 }, [], { signal: extAc.signal, timeoutMs: 500 });
            queueMicrotask(() => extAc.abort());
            let errC = null;
            try { await pC; } catch (e) { errC = e; }
            const okC = Boolean(errC && errC.name !== 'TimeoutError');
            return { pass: okC, detail: okC ? '' : `external abort misclassified as ${errC?.name}` };
          });
        } finally {
          cancelActive('cleanup', { keepWorker: true });
          globalThis.fetch = origFetch;
        }
      }],
    ]));

    const ocrMod = await import('../ocr.js').catch(() => null);
    const createOcrQueue = ocrMod?.createOcrQueue;
    cases.push(await runCase('concurrency.ocr-priority-queue', 'Cancellable prioritized serial OCR queue, Heron layout & PP-OCRv6 Web Worker clients', 16, [
      ['enforces strict serial execution (activeCount <= 1) and tracks pendingCount accurately', 3, async () => {
        if (typeof createOcrQueue !== 'function') {
          return { pass: false, detail: 'createOcrQueue not exported from ocr.js' };
        }
        const q = createOcrQueue();
        const clock = new VirtualClock();
        let activeObserved = 0;
        let maxActive = 0;
        let maxReportedActive = 0;
        let sawPending = false;
        const tasks = [8, 3, 6, 2, 5, 4].map((ticks, i) => q.enqueue(async () => {
          activeObserved++;
          maxActive = Math.max(maxActive, activeObserved);
          maxReportedActive = Math.max(maxReportedActive, q.activeCount());
          if (q.pendingCount() > 0) sawPending = true;
          await clock.delay(ticks);
          activeObserved--;
          return `r${i}`;
        }));
        const results = await Promise.all(tasks);
        const ok = maxActive === 1 &&
          maxReportedActive === 1 &&
          sawPending &&
          q.activeCount() === 0 &&
          q.pendingCount() === 0 &&
          results.every((r, i) => r === `r${i}`);
        return { pass: ok, detail: ok ? '' : `maxActive=${maxActive} reported=${maxReportedActive} sawPending=${sawPending} end=(${q.activeCount()},${q.pendingCount()})` };
      }],
      ['high-priority tasks preempt queued low-priority tasks with FIFO order within each priority', 3, async () => {
        if (typeof createOcrQueue !== 'function') {
          return { pass: false, detail: 'createOcrQueue not exported from ocr.js' };
        }
        const q = createOcrQueue();
        const order = [];
        let releaseFirst;
        const gate = new Promise((r) => { releaseFirst = r; });

        const p0 = q.enqueue(async () => {
          order.push('L0');
          await gate;
          return 'L0';
        }, { priority: 'low' });

        const pL1 = q.enqueue(async () => { order.push('L1'); return 'L1'; }, { priority: 'low' });
        const pL2 = q.enqueue(async () => { order.push('L2'); return 'L2'; }, { priority: 'low' });
        const pH1 = q.enqueue(async () => { order.push('H1'); return 'H1'; }, { priority: 'high' });
        const pL3 = q.enqueue(async () => { order.push('L3'); return 'L3'; }, { priority: 'low' });
        const pH2 = q.enqueue(async () => { order.push('H2'); return 'H2'; });

        releaseFirst();
        await Promise.all([p0, pL1, pL2, pH1, pL3, pH2]);
        const exp = 'L0,H1,H2,L1,L2,L3';
        const got = order.join(',');
        return { pass: got === exp, detail: got === exp ? '' : `expected ${exp}, got ${got}` };
      }],
      ['AbortSignal rejects pre-aborted & queued tasks immediately with AbortError without running fn', 3, async () => {
        if (typeof createOcrQueue !== 'function') {
          return { pass: false, detail: 'createOcrQueue not exported from ocr.js' };
        }
        const beforeUnhandled = unhandled.length;
        const q = createOcrQueue();

        const preAc = new AbortController();
        preAc.abort();
        let preCalled = 0;
        let preErr = null;
        try {
          await q.enqueue(async () => { preCalled++; return 'nope'; }, { priority: 'low', signal: preAc.signal });
        } catch (e) { preErr = e; }
        if (preCalled !== 0 || preErr?.name !== 'AbortError' || q.pendingCount() !== 0) {
          return { pass: false, detail: `pre-abort: called=${preCalled} err=${preErr?.name} pending=${q.pendingCount()}` };
        }

        let releaseBlock;
        const blockGate = new Promise((r) => { releaseBlock = r; });
        const pActive = q.enqueue(async () => { await blockGate; return 'active-done'; }, { priority: 'high' });

        const acQueued = new AbortController();
        let queuedCalled = 0;
        const pAborted = q.enqueue(async () => { queuedCalled++; return 'never'; }, { priority: 'low', signal: acQueued.signal })
          .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        const pSurvivor = q.enqueue(async () => 'survivor-ok', { priority: 'low' });

        const pendingBeforeAbort = q.pendingCount();
        acQueued.abort();
        const NOT_IMMEDIATE = Symbol('not-immediate');
        const immediateRes = await Promise.race([
          pAborted,
          Promise.resolve().then(() => Promise.resolve()).then(() => NOT_IMMEDIATE),
        ]);
        const pendingAfterAbort = q.pendingCount();
        releaseBlock();

        const settledAborted = immediateRes === NOT_IMMEDIATE ? await pAborted : immediateRes;
        const [activeOut, survivorOut] = await Promise.all([pActive, pSurvivor]);
        await Promise.resolve();

        const ok = immediateRes !== NOT_IMMEDIATE &&
          !settledAborted.ok &&
          settledAborted.e?.name === 'AbortError' &&
          queuedCalled === 0 &&
          pendingBeforeAbort === 2 &&
          pendingAfterAbort === 1 &&
          activeOut === 'active-done' &&
          survivorOut === 'survivor-ok' &&
          q.activeCount() === 0 &&
          q.pendingCount() === 0 &&
          unhandled.length === beforeUnhandled;
        return {
          pass: ok,
          detail: ok ? '' : `immediate=${immediateRes !== NOT_IMMEDIATE} err=${settledAborted?.e?.name} called=${queuedCalled} pending=${pendingBeforeAbort}->${pendingAfterAbort}`,
        };
      }],
      ['task rejections and synchronous throws never wedge subsequent queued OCR tasks', 3, async () => {
        if (typeof createOcrQueue !== 'function') {
          return { pass: false, detail: 'createOcrQueue not exported from ocr.js' };
        }
        const beforeUnhandled = unhandled.length;
        const q = createOcrQueue();
        const p1 = q.enqueue(async () => { throw new Error('ocr-async-fail'); })
          .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        const p2 = q.enqueue(() => { throw new Error('ocr-sync-fail'); })
          .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        const p3 = q.enqueue(async () => 'recovered-ok')
          .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
        await Promise.resolve();
        const ok = !r1.ok && r1.e?.message === 'ocr-async-fail' &&
          !r2.ok && r2.e?.message === 'ocr-sync-fail' &&
          r3.ok && r3.v === 'recovered-ok' &&
          q.activeCount() === 0 && q.pendingCount() === 0 &&
          unhandled.length === beforeUnhandled;
        return {
          pass: ok,
          detail: ok ? '' : `r1=${r1.ok}/${r1.e?.message} r2=${r2.ok}/${r2.e?.message} r3=${r3.ok}/${r3.v}`,
        };
      }],
      ['createLayoutWorkerClient (workers/layout.worker.js) enforces zero-copy Transferable, ping/pong, instant AbortSignal terminate+respawn & pre-ready crash fallback', 2, async () => {
        const createLayoutWorkerClient = ocrMod?.createLayoutWorkerClient;
        if (typeof createLayoutWorkerClient !== 'function') {
          return { pass: false, detail: 'createLayoutWorkerClient not exported from ocr.js' };
        }
        const beforeUnhandled = unhandled.length;
        const bad = [];
        const instances = [];
        let hangNextDetect = false;

        class MockLayoutWorker {
          constructor(url, opts) {
            this.url = String(url);
            this.opts = opts;
            this.onmessage = null;
            this.onerror = null;
            this.onmessageerror = null;
            this.terminated = false;
            this.messages = [];
            this.transfers = [];
            instances.push(this);
          }
          postMessage(msg, transfer = []) {
            if (this.terminated) return;
            this.messages.push(msg);
            this.transfers.push(transfer);
            if (msg?.type === 'ping') {
              queueMicrotask(() => {
                if (!this.terminated && this.onmessage) {
                  this.onmessage({ data: { type: 'pong', id: msg.id } });
                }
              });
              return;
            }
            if (msg?.type === 'detect') {
              if (hangNextDetect) {
                hangNextDetect = false;
                return;
              }
              const view = new Uint8ClampedArray(msg.rgbaBuffer);
              const r0 = view[0];
              queueMicrotask(() => {
                if (this.terminated || !this.onmessage) return;
                this.onmessage({ data: { type: 'status', id: msg.id, text: 'Layout: worker ok' } });
                this.onmessage({ data: { type: 'progress', id: msg.id, loaded: 50, total: 100, pct: 50 } });
                this.onmessage({
                  data: {
                    type: 'result',
                    id: msg.id,
                    backend: 'wasm',
                    regions: [{ id: 0, label: 'Text', score: 0.95, x: 10, y: 20, w: 100, h: 40, marker: r0 }],
                  },
                });
              });
            }
          }
          terminate() {
            this.terminated = true;
          }
        }

        const client = createLayoutWorkerClient({ WorkerCtor: MockLayoutWorker });
        const pong = await client.ping();
        if (!pong?.ok || !Number.isInteger(pong.id) || !client.isReady() || instances.length !== 1) {
          bad.push(`ping/pong failed: ${JSON.stringify(pong)} ready=${client.isReady()} spawns=${instances.length}`);
        }
        if (instances[0]?.opts?.type !== 'module' || !instances[0]?.url.endsWith('/workers/layout.worker.js')) {
          bad.push(`worker spawn contract wrong: url=${instances[0]?.url} opts=${JSON.stringify(instances[0]?.opts)}`);
        }

        const fullRgba = new Uint8ClampedArray(4 * 4 * 4);
        fullRgba[0] = 77;
        const statuses = [];
        const progresses = [];
        const res1 = await client.detect(fullRgba, 4, 4, 595, 842, {
          onStatus: (t) => statuses.push(t),
          onProgress: (p) => progresses.push(p),
        });
        const w0 = instances[0];
        const detectIdx = w0.messages.findIndex((m) => m?.type === 'detect');
        const zeroCopyOk = detectIdx >= 0 &&
          w0.messages[detectIdx].rgbaBuffer === fullRgba.buffer &&
          Array.isArray(w0.transfers[detectIdx]) &&
          w0.transfers[detectIdx].length === 1 &&
          w0.transfers[detectIdx][0] === fullRgba.buffer;
        if (!zeroCopyOk || res1.length !== 1 || res1[0].marker !== 77 || client.lastBackend() !== 'wasm' || statuses.length < 1 || progresses.length < 1) {
          bad.push(`zero-copy detect/stream failed: zeroCopy=${zeroCopyOk} len=${res1?.length} marker=${res1?.[0]?.marker} backend=${client.lastBackend()}`);
        }

        const parentBuf = new ArrayBuffer(128);
        const subSlice = new Uint8ClampedArray(parentBuf, 16, 4 * 4 * 4);
        subSlice[0] = 88;
        const resSlice = await client.detect(subSlice, 4, 4, 595, 842);
        const lastTransfer = w0.transfers[w0.transfers.length - 1];
        if (!Array.isArray(lastTransfer) || lastTransfer.length !== 1 || lastTransfer[0] === parentBuf || lastTransfer[0].byteLength !== subSlice.byteLength || resSlice[0]?.marker !== 88) {
          bad.push('sub-slice Transferable copy guard failed');
        }

        hangNextDetect = true;
        const ac = new AbortController();
        const abortRgba = new Uint8ClampedArray(4 * 4 * 4);
        const pAbort = client.detect(abortRgba, 4, 4, 595, 842, { signal: ac.signal })
          .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        ac.abort();
        const NOT_INSTANT = Symbol('not-instant');
        const abortRace = await Promise.race([
          pAbort,
          Promise.resolve().then(() => Promise.resolve()).then(() => NOT_INSTANT),
        ]);
        const abortRes = abortRace === NOT_INSTANT ? await pAbort : abortRace;
        const sawCancel = w0.messages.some((m) => m?.type === 'cancel');
        if (abortRace === NOT_INSTANT || abortRes.ok || abortRes.e?.name !== 'AbortError' || !sawCancel || !w0.terminated || client.isReady() || client.pendingCount() !== 0) {
          bad.push(`instant abort+terminate failed: instant=${abortRace !== NOT_INSTANT} err=${abortRes?.e?.name} cancel=${sawCancel} term=${w0.terminated} ready=${client.isReady()} pending=${client.pendingCount()}`);
        }

        const respawnRgba = new Uint8ClampedArray(4 * 4 * 4);
        respawnRgba[0] = 99;
        const resRespawn = await client.detect(respawnRgba, 4, 4, 595, 842);
        if (instances.length !== 2 || instances[1].terminated || resRespawn[0]?.marker !== 99 || !client.isReady()) {
          bad.push(`respawn after abort failed: spawns=${instances.length} marker=${resRespawn?.[0]?.marker} ready=${client.isReady()}`);
        }
        client.terminate('done');
        if (client.isReady() || client.pendingCount() !== 0 || !instances[1].terminated) {
          bad.push('client.terminate() did not clear state cleanly');
        }

        let crashTerminated = false;
        class PreReadyCrashWorker {
          constructor() {
            this.onmessage = null;
            this.onerror = null;
            this.onmessageerror = null;
          }
          postMessage() {
            queueMicrotask(() => {
              if (this.onerror) this.onerror({ message: 'simulated pre-ready crash' });
            });
          }
          terminate() {
            crashTerminated = true;
          }
        }
        let fallbackCalls = 0;
        const fbClient = createLayoutWorkerClient({
          WorkerCtor: PreReadyCrashWorker,
          fallbackDetect: async (args) => {
            fallbackCalls++;
            return [{ id: 0, label: 'Text', score: 0.9, x: 0, y: 0, w: args.pageW, h: 30, fromFallback: true }];
          },
        });
        const fbRgba = new Uint8ClampedArray(4 * 4 * 4);
        const fbOut = await fbClient.detect(fbRgba, 4, 4, 595, 842);
        if (fallbackCalls !== 1 || !crashTerminated || fbOut.length !== 1 || !fbOut[0].fromFallback || fbClient.isReady() || fbClient.pendingCount() !== 0) {
          bad.push(`pre-ready crash fallback failed: fbCalls=${fallbackCalls} term=${crashTerminated} out=${JSON.stringify(fbOut)}`);
        }

        await Promise.resolve();
        if (unhandled.length !== beforeUnhandled) {
          bad.push(`leaked ${unhandled.length - beforeUnhandled} unhandled rejection(s)`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['createOcrWorkerClient (workers/ocr.worker.js) enforces module URL, ping/pong, zero-copy vs safe-copy transferBuffer guard, instant AbortSignal terminate+respawn & pre-ready crash fallback', 2, async () => {
        const createOcrWorkerClient = ocrMod?.createOcrWorkerClient;
        if (typeof createOcrWorkerClient !== 'function') {
          return { pass: false, detail: 'createOcrWorkerClient not exported from ocr.js' };
        }
        const beforeUnhandled = unhandled.length;
        const bad = [];
        const instances = [];
        let hangNextOcr = false;

        class MockOcrWorker {
          constructor(url, opts) {
            this.url = String(url);
            this.opts = opts;
            this.onmessage = null;
            this.onerror = null;
            this.onmessageerror = null;
            this.terminated = false;
            this.messages = [];
            this.transfers = [];
            instances.push(this);
          }
          postMessage(msg, transfer = []) {
            if (this.terminated) return;
            this.messages.push(msg);
            this.transfers.push(transfer);
            if (msg?.type === 'ping') {
              queueMicrotask(() => {
                if (!this.terminated && this.onmessage) {
                  this.onmessage({ data: { type: 'pong', id: msg.id } });
                }
              });
              return;
            }
            if (msg?.type === 'ocr') {
              if (hangNextOcr) {
                hangNextOcr = false;
                return;
              }
              const view = new Uint8ClampedArray(msg.rgbaBuffer);
              const r0 = view[0];
              queueMicrotask(() => {
                if (this.terminated || !this.onmessage) return;
                this.onmessage({ data: { type: 'status', id: msg.id, text: 'OCR: worker ok' } });
                this.onmessage({
                  data: {
                    type: 'result',
                    id: msg.id,
                    lang: msg.sourceLang || 'fr',
                    items: [{
                      text: `M_${r0}`,
                      score: 0.99,
                      poly: [[0, 0], [10, 0], [10, 10], [0, 10]],
                      x0: 0,
                      y0: 0,
                      x1: 10,
                      y1: 10,
                      marker: r0,
                      byteLen: view.byteLength,
                    }],
                  },
                });
              });
            }
          }
          terminate() {
            this.terminated = true;
          }
        }

        const client = createOcrWorkerClient({ WorkerCtor: MockOcrWorker });
        const pong = await client.ping();
        if (!pong?.ok || !Number.isInteger(pong.id) || !client.isReady() || instances.length !== 1) {
          bad.push(`ping/pong failed: ${JSON.stringify(pong)} ready=${client.isReady()} spawns=${instances.length}`);
        }
        if (instances[0]?.opts?.type !== 'module' || !instances[0]?.url.endsWith('/workers/ocr.worker.js')) {
          bad.push(`OCR worker spawn contract wrong: url=${instances[0]?.url} opts=${JSON.stringify(instances[0]?.opts)}`);
        }

        const safeRgba = new Uint8ClampedArray(4 * 4 * 4);
        safeRgba[0] = 55;
        const statuses = [];
        const resSafe = await client.ocr({ data: safeRgba, width: 4, height: 4 }, 'fr', {
          onStatus: (t) => statuses.push(t),
          textDetLimitSideLen: 1280,
          unknownHack: 999,
        });
        const w0 = instances[0];
        const safeIdx = w0.messages.findIndex((m) => m?.type === 'ocr');
        const safeCopyOk = safeIdx >= 0 &&
          w0.messages[safeIdx].rgbaBuffer !== safeRgba.buffer &&
          Array.isArray(w0.transfers[safeIdx]) &&
          w0.transfers[safeIdx].length === 1 &&
          w0.transfers[safeIdx][0] !== safeRgba.buffer &&
          w0.transfers[safeIdx][0].byteLength === safeRgba.byteLength &&
          w0.messages[safeIdx].opts?.predictParams?.textDetLimitSideLen === 1280 &&
          !('unknownHack' in (w0.messages[safeIdx].opts?.predictParams || {}));
        if (!safeCopyOk || resSafe.length !== 1 || resSafe[0].marker !== 55 || client.lastLang() !== 'fr' || statuses.length < 1) {
          bad.push(`safe-copy default ocr failed: safeCopy=${safeCopyOk} len=${resSafe?.length} marker=${resSafe?.[0]?.marker} lang=${client.lastLang()}`);
        }

        const ownedRgba = new Uint8ClampedArray(4 * 4 * 4);
        ownedRgba[0] = 77;
        const resZero = await client.ocr({ data: ownedRgba, width: 4, height: 4, transferBuffer: true }, 'fr');
        const zeroIdx = w0.messages.length - 1;
        const zeroCopyOk = w0.messages[zeroIdx]?.type === 'ocr' &&
          w0.messages[zeroIdx].rgbaBuffer === ownedRgba.buffer &&
          Array.isArray(w0.transfers[zeroIdx]) &&
          w0.transfers[zeroIdx].length === 1 &&
          w0.transfers[zeroIdx][0] === ownedRgba.buffer;
        if (!zeroCopyOk || resZero[0]?.marker !== 77) {
          bad.push(`transferBuffer:true zero-copy ocr failed: zeroCopy=${zeroCopyOk} marker=${resZero?.[0]?.marker}`);
        }

        const parentBuf = new ArrayBuffer(128);
        const subSlice = new Uint8ClampedArray(parentBuf, 16, 4 * 4 * 4);
        subSlice[0] = 88;
        const resSlice = await client.ocr({ data: subSlice, width: 4, height: 4, transferBuffer: true }, 'fr');
        const lastTransfer = w0.transfers[w0.transfers.length - 1];
        if (!Array.isArray(lastTransfer) || lastTransfer.length !== 1 || lastTransfer[0] === parentBuf || lastTransfer[0].byteLength !== subSlice.byteLength || resSlice[0]?.marker !== 88) {
          bad.push('sub-slice Transferable copy guard failed even with transferBuffer:true');
        }

        hangNextOcr = true;
        const ac = new AbortController();
        const abortRgba = new Uint8ClampedArray(4 * 4 * 4);
        const pAbort = client.ocr({ data: abortRgba, width: 4, height: 4, transferBuffer: true }, 'fr', { signal: ac.signal })
          .then((v) => ({ ok: true, v }), (e) => ({ ok: false, e }));
        ac.abort();
        const NOT_INSTANT = Symbol('not-instant');
        const abortRace = await Promise.race([
          pAbort,
          Promise.resolve().then(() => Promise.resolve()).then(() => NOT_INSTANT),
        ]);
        const abortRes = abortRace === NOT_INSTANT ? await pAbort : abortRace;
        const sawCancel = w0.messages.some((m) => m?.type === 'cancel');
        if (abortRace === NOT_INSTANT || abortRes.ok || abortRes.e?.name !== 'AbortError' || !sawCancel || !w0.terminated || client.isReady() || client.pendingCount() !== 0) {
          bad.push(`instant abort+terminate failed: instant=${abortRace !== NOT_INSTANT} err=${abortRes?.e?.name} cancel=${sawCancel} term=${w0.terminated} ready=${client.isReady()} pending=${client.pendingCount()}`);
        }

        const respawnRgba = new Uint8ClampedArray(4 * 4 * 4);
        respawnRgba[0] = 99;
        const resRespawn = await client.ocr({ data: respawnRgba, width: 4, height: 4, transferBuffer: true }, 'de');
        if (instances.length !== 2 || instances[1].terminated || resRespawn[0]?.marker !== 99 || !client.isReady() || client.lastLang() !== 'de') {
          bad.push(`respawn after abort failed: spawns=${instances.length} marker=${resRespawn?.[0]?.marker} ready=${client.isReady()} lang=${client.lastLang()}`);
        }
        client.terminate('done');
        if (client.isReady() || client.pendingCount() !== 0 || client.lastLang() !== null || !instances[1].terminated) {
          bad.push('client.terminate() did not clear state cleanly');
        }

        let crashTerminated = false;
        class PreReadyCrashOcrWorker {
          constructor() {
            this.onmessage = null;
            this.onerror = null;
            this.onmessageerror = null;
          }
          postMessage() {
            queueMicrotask(() => {
              if (this.onerror) this.onerror({ message: 'simulated pre-ready ocr crash' });
            });
          }
          terminate() {
            crashTerminated = true;
          }
        }
        let fallbackCalls = 0;
        const fbClient = createOcrWorkerClient({
          WorkerCtor: PreReadyCrashOcrWorker,
          fallbackOcr: async (args) => {
            fallbackCalls++;
            return [{ text: `FB_${args.width}x${args.height}`, score: 0.95, x0: 0, y0: 0, x1: 10, y1: 10, fromFallback: true }];
          },
        });
        const fbRgba = new Uint8ClampedArray(4 * 4 * 4);
        const fbOut = await fbClient.ocr({ data: fbRgba, width: 4, height: 4 }, 'fr');
        if (fallbackCalls !== 1 || !crashTerminated || fbOut.length !== 1 || !fbOut[0].fromFallback || fbClient.isReady() || fbClient.pendingCount() !== 0) {
          bad.push(`pre-ready crash fallback failed: fbCalls=${fallbackCalls} term=${crashTerminated} out=${JSON.stringify(fbOut)}`);
        }

        await Promise.resolve();
        if (unhandled.length !== beforeUnhandled) {
          bad.push(`leaked ${unhandled.length - beforeUnhandled} unhandled rejection(s)`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ]));

    const translateBatch = translatorMod.translateBatch;
    const missingBatchMsg = 'translateBatch not exported from translator.js';
    const extractTaggedSegments = (userContent) => {
      const s = String(userContent || '');
      const matches = [...s.matchAll(/<<<(\d+)>>>/g)];
      if (!matches.length) return null;
      return matches.map((m, idx) => {
        const start = m.index + m[0].length;
        const end = idx + 1 < matches.length ? matches[idx + 1].index : s.length;
        return { id: Number(m[1]), text: s.slice(start, end).trim() };
      });
    };
    const apiBatchCfg = {
      provider: 'api', preset: 'openai', endpoint: 'https://api.openai.com/v1', model: 'gpt-4o-mini',
      apiKey: 'sk-test', sourceLang: 'fr', targetLang: 'en',
    };
    cases.push(await runCase('concurrency.translate-batch-resilience', 'Context-aware batched API translation, glossary fast-path & fallback resilience', 19, [
      ['translateBatch packs multi-block pages into fewer HTTP calls, forwards pageContext & fires onBlockDone', 5, async () => {
        if (typeof translateBatch !== 'function') return { pass: false, detail: missingBatchMsg };
        const origFetch = globalThis.fetch;
        let fetchCalls = 0;
        let sawContext = false;
        const ctx = 'Chapter 2: Distributed Consensus Protocols';
        try {
          globalThis.fetch = async (_url, opts) => {
            fetchCalls++;
            const body = JSON.parse(opts.body);
            const allContent = (body.messages || []).map((m) => String(m.content || '')).join('\n');
            if (allContent.includes(ctx)) sawContext = true;
            const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
            const segs = extractTaggedSegments(userMsg);
            const reply = segs
              ? segs.map((seg) => `<<<${seg.id}>>>\nTR(${seg.text})`).join('\n')
              : `TR(${userMsg.trim()})`;
            return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200 });
          };

          const blocks = Array.from({ length: 8 }, (_, i) => ({
            id: i,
            text: `Paragraphe technique numéro ${i + 1} sur les algorithmes distribués.`,
          }));
          const doneMap = new Map();
          const out = await translateBatch(blocks, apiBatchCfg, [], {
            pageContext: ctx,
            onBlockDone: (idx, tr) => doneMap.set(idx, tr),
          });
          const objCalls = fetchCalls;

          fetchCalls = 0;
          const strBlocks = ['Premier texte court.', 'Deuxième texte court.', 'Troisième texte court.'];
          const strOut = await translateBatch(strBlocks, apiBatchCfg);
          const strCalls = fetchCalls;
          fetchCalls = 0;
          const emptyOut = await translateBatch([], apiBatchCfg);
          const emptyCalls = fetchCalls;

          const alignedObj = Array.isArray(out) && out.length === 8 &&
            blocks.every((b, i) => out[i] === `TR(${b.text})` && doneMap.get(i) === out[i]);
          const alignedStr = Array.isArray(strOut) && strOut.length === 3 &&
            strBlocks.every((t, i) => strOut[i] === `TR(${t})`);
          const ok = alignedObj && objCalls >= 1 && objCalls <= 2 && sawContext &&
            alignedStr && strCalls === 1 &&
            Array.isArray(emptyOut) && emptyOut.length === 0 && emptyCalls === 0;
          return {
            pass: ok,
            detail: ok ? '' : `alignedObj=${alignedObj} objCalls=${objCalls} sawCtx=${sawContext} alignedStr=${alignedStr} strCalls=${strCalls} emptyCalls=${emptyCalls}`,
          };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
      ['translateBatch applies 0-ms exact glossary fast-path and batches only remaining blocks with zero shift', 5, async () => {
        if (typeof translateBatch !== 'function') return { pass: false, detail: missingBatchMsg };
        const origFetch = globalThis.fetch;
        const glossary = parseGlossary([
          'position basse = bottom position',
          'position haute = top position',
          'exercices = exercises',
        ].join('\n'));
        let fetchCalls = 0;
        let sentGlossaryText = false;
        try {
          globalThis.fetch = async (_url, opts) => {
            fetchCalls++;
            const body = JSON.parse(opts.body);
            const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
            if (/POSITION BASSE|Position haute|EXERCICES/.test(userMsg)) sentGlossaryText = true;
            const segs = extractTaggedSegments(userMsg);
            const reply = segs
              ? segs.map((seg) => `<<<${seg.id}>>>\nAPI(${seg.text})`).join('\n')
              : `API(${userMsg.trim()})`;
            return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200 });
          };

          const blocks = [
            { id: 0, text: 'POSITION BASSE' },
            { id: 1, text: 'Premier paragraphe de prose technique.' },
            { id: 2, text: 'Position haute' },
            { id: 3, text: 'Deuxième paragraphe sur les séries.' },
            { id: 4, text: 'Troisième paragraphe sur le repos.' },
            { id: 5, text: 'EXERCICES' },
          ];
          const doneMap = new Map();
          const out = await translateBatch(blocks, apiBatchCfg, glossary, {
            onBlockDone: (idx, tr) => doneMap.set(idx, tr),
          });
          const mixedCalls = fetchCalls;

          fetchCalls = 0;
          const allGloss = await translateBatch(
            [{ text: 'POSITION BASSE' }, { text: 'EXERCICES' }],
            { ...apiBatchCfg, apiKey: '' },
            glossary
          );
          const glossOnlyCalls = fetchCalls;

          const expected = [
            'BOTTOM POSITION',
            'API(Premier paragraphe de prose technique.)',
            'Top position',
            'API(Deuxième paragraphe sur les séries.)',
            'API(Troisième paragraphe sur le repos.)',
            'EXERCISES',
          ];
          const ok = Array.isArray(out) && out.length === 6 &&
            expected.every((v, i) => out[i] === v && doneMap.get(i) === v) &&
            mixedCalls === 1 && !sentGlossaryText &&
            Array.isArray(allGloss) && allGloss[0] === 'BOTTOM POSITION' && allGloss[1] === 'EXERCISES' &&
            glossOnlyCalls === 0;
          return {
            pass: ok,
            detail: ok ? '' : `mixedCalls=${mixedCalls} sentGloss=${sentGlossaryText} glossOnlyCalls=${glossOnlyCalls} out=${JSON.stringify(out)}`,
          };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
      ['translateBatch falls back automatically to per-block calls only for missing/refusal/malformed slots', 5, async () => {
        if (typeof translateBatch !== 'function') return { pass: false, detail: missingBatchMsg };
        const origFetch = globalThis.fetch;
        try {
          let batchCallsA = 0;
          const singleRetriesA = [];
          globalThis.fetch = async (_url, opts) => {
            const body = JSON.parse(opts.body);
            const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
            const segs = extractTaggedSegments(userMsg);
            if (segs && segs.length > 1) {
              batchCallsA++;
              const reply = '<<<1>>>\nTR0\n<<<2>>>\nNONE\n<<<4>>>\nTR3\n<<<5>>>\nTR4';
              return new Response(JSON.stringify({ choices: [{ message: { content: reply } }] }), { status: 200 });
            }
            const cleanText = segs ? segs[0].text : userMsg.trim();
            singleRetriesA.push(cleanText);
            return new Response(JSON.stringify({ choices: [{ message: { content: `FB:${cleanText}` } }] }), { status: 200 });
          };

          const blocksA = ['Alpha zero', 'Beta one', 'Gamma two', 'Delta three', 'Epsilon four'].map((text, id) => ({ id, text }));
          const doneA = new Map();
          const outA = await translateBatch(blocksA, apiBatchCfg, [], {
            onBlockDone: (idx, tr) => doneA.set(idx, tr),
          });
          const expA = ['TR0', 'FB:Beta one', 'FB:Gamma two', 'TR3', 'TR4'];
          const okA = Array.isArray(outA) && outA.length === 5 &&
            expA.every((v, i) => outA[i] === v && doneA.get(i) === v) &&
            batchCallsA === 1 &&
            singleRetriesA.length === 2 &&
            singleRetriesA.includes('Beta one') && singleRetriesA.includes('Gamma two');

          let batchCallsB = 0;
          let singleCallsB = 0;
          globalThis.fetch = async (_url, opts) => {
            const body = JSON.parse(opts.body);
            const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
            const segs = extractTaggedSegments(userMsg);
            if (segs && segs.length > 1) {
              batchCallsB++;
              return new Response(JSON.stringify({ choices: [{ message: { content: 'Untagged merged prose response' } }] }), { status: 200 });
            }
            singleCallsB++;
            const cleanText = segs ? segs[0].text : userMsg.trim();
            return new Response(JSON.stringify({ choices: [{ message: { content: `SOLO:${cleanText}` } }] }), { status: 200 });
          };

          const blocksB = ['Cell A', 'Cell B', 'Cell C', 'Cell D'].map((text, id) => ({ id, text }));
          const doneB = new Map();
          const outB = await translateBatch(blocksB, apiBatchCfg, [], {
            onBlockDone: (idx, tr) => doneB.set(idx, tr),
          });
          const expB = ['SOLO:Cell A', 'SOLO:Cell B', 'SOLO:Cell C', 'SOLO:Cell D'];
          const okB = Array.isArray(outB) && outB.length === 4 &&
            expB.every((v, i) => outB[i] === v && doneB.get(i) === v) &&
            batchCallsB === 1 && singleCallsB === 4;

          return {
            pass: okA && okB,
            detail: (okA && okB) ? '' : `okA=${okA}(batch=${batchCallsA},retries=${JSON.stringify(singleRetriesA)},outA=${JSON.stringify(outA)}) okB=${okB}(batch=${batchCallsB},single=${singleCallsB})`,
          };
        } finally {
          globalThis.fetch = origFetch;
        }
      }],
      ['translateBatch enforces pre-abort, mid-flight AbortSignal cancellation & timeoutMs with zero unhandled rejections', 4, async () => {
        if (typeof translateBatch !== 'function') return { pass: false, detail: missingBatchMsg };
        const origFetch = globalThis.fetch;
        const beforeUnhandled = unhandled.length;
        try {
          let preCalls = 0;
          globalThis.fetch = async () => { preCalls++; throw new Error('should not fetch'); };
          const preAc = new AbortController();
          preAc.abort();
          let preErr = null;
          try {
            await translateBatch(['Un', 'Deux', 'Trois', 'Quatre'], apiBatchCfg, [], { signal: preAc.signal });
          } catch (e) { preErr = e; }
          if (preCalls !== 0 || !preErr) {
            return { pass: false, detail: `pre-abort: calls=${preCalls} err=${preErr?.message}` };
          }

          let midCalls = 0;
          let midAborted = false;
          globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
            midCalls++;
            opts.signal.addEventListener('abort', () => {
              midAborted = true;
              const e = new Error('aborted');
              e.name = 'AbortError';
              rej(e);
            }, { once: true });
          });
          const midAc = new AbortController();
          const twelve = Array.from({ length: 12 }, (_, i) => ({ id: i, text: `Ligne ${i + 1} du document.` }));
          const pMid = translateBatch(twelve, apiBatchCfg, [], { signal: midAc.signal });
          queueMicrotask(() => midAc.abort());
          let midErr = null;
          try { await pMid; } catch (e) { midErr = e; }
          if (!midErr || !midAborted || midCalls > 4) {
            return { pass: false, detail: `mid-abort: err=${midErr?.message} aborted=${midAborted} calls=${midCalls}` };
          }

          return await withDeterministicTimers(async (vclock) => {
            let toAborted = false;
            globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
              opts.signal.addEventListener('abort', () => {
                toAborted = true;
                const e = new Error('aborted');
                e.name = 'AbortError';
                rej(e);
              }, { once: true });
            });
            const reqTo = translateBatch(['Bloc un', 'Bloc deux'], { ...apiBatchCfg, timeoutMs: 25 }, [], { timeoutMs: 25 })
              .then((val) => ({ ok: true, val }), (err) => ({ ok: false, err }));
            let settledTo = false;
            reqTo.then(() => { settledTo = true; });
            await vclock.flushMicrotasks(12);
            for (let step = 0; step < 32 && !settledTo; step++) {
              vclock.stepNext();
              await vclock.flushMicrotasks(12);
            }
            if (!settledTo) {
              cancelActive('watchdog-cleanup', { keepWorker: true });
              await reqTo;
              return { pass: false, detail: 'stalled batch fetch did not time out on virtual clock (timeoutMs=25)' };
            }
            const resTo = await reqTo;
            await Promise.resolve();
            const okTo = !resTo.ok && resTo.err?.name === 'TimeoutError' && toAborted && unhandled.length === beforeUnhandled;
            return {
              pass: okTo,
              detail: okTo ? '' : `timeout: ok=${resTo.ok} err=${resTo.err?.name}:${resTo.err?.message} aborted=${toAborted} unhandled=${unhandled.length - beforeUnhandled}`,
            };
          });
        } finally {
          cancelActive('cleanup', { keepWorker: true });
          globalThis.fetch = origFetch;
        }
      }],
    ]));

    const sanitizeOcrPredictParams = ocrMod?.sanitizeOcrPredictParams;
    cases.push(await runCase('concurrency.ocr-params-and-preserve-skip', 'Native PaddleOCR param sanitization & preserve:true zero-token batch skip', 13, [
      ['sanitizeOcrPredictParams whitelists valid finite PaddleOCR keys and strips unknown/NaN/out-of-range values', 7, () => {
        if (typeof sanitizeOcrPredictParams !== 'function') {
          return { pass: false, detail: 'sanitizeOcrPredictParams not exported from ocr.js' };
        }
        const bad = [];
        const clean = sanitizeOcrPredictParams({
          textDetLimitSideLen: 1280,
          textDetBoxThresh: 0.45,
          textDetThresh: 0.25,
          textDetUnclipRatio: 1.8,
          textRecScoreThresh: 0.5,
          unknownHack: 999,
          __proto__: { polluted: true },
        });
        if (clean.textDetLimitSideLen !== 1280 || clean.textDetBoxThresh !== 0.45 ||
          clean.textDetThresh !== 0.25 || clean.textDetUnclipRatio !== 1.8 ||
          clean.textRecScoreThresh !== 0.5 || 'unknownHack' in clean) {
          bad.push(`valid filter wrong: ${JSON.stringify(clean)}`);
        }
        const hostile = sanitizeOcrPredictParams({
          textDetLimitSideLen: 100,
          textDetBoxThresh: 0,
          textDetThresh: 1.5,
          textDetUnclipRatio: NaN,
          textRecScoreThresh: -0.1,
        });
        if (Object.keys(hostile).length !== 0) {
          bad.push(`hostile values leaked: ${JSON.stringify(hostile)}`);
        }
        const edge = sanitizeOcrPredictParams({
          textDetLimitSideLen: 4096,
          textDetBoxThresh: 1,
          textDetThresh: 1,
          textDetUnclipRatio: 4,
          textRecScoreThresh: 0,
        });
        if (Object.keys(edge).length !== 5) {
          bad.push(`boundary valid values dropped: ${JSON.stringify(edge)}`);
        }
        const overMax = sanitizeOcrPredictParams({ textDetLimitSideLen: 8192, textDetUnclipRatio: 4.5, textRecScoreThresh: Infinity });
        if (Object.keys(overMax).length !== 0) {
          bad.push(`over-max values leaked: ${JSON.stringify(overMax)}`);
        }
        for (const emptyIn of [null, undefined, 'bad', 42, []]) {
          const r = sanitizeOcrPredictParams(emptyIn);
          if (!r || typeof r !== 'object' || Object.keys(r).length !== 0) {
            bad.push(`non-object ${String(emptyIn)} returned ${JSON.stringify(r)}`);
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['translateBatch skips preserve:true blocks with 0 fetches & 0 glossary calls while keeping zero index shift', 6, async () => {
        if (typeof translateBatch !== 'function') {
          return { pass: false, detail: 'translateBatch not exported from translator.js' };
        }
        const origFetch = globalThis.fetch;
        let fetchCalls = 0;
        let leakedPreserved = false;
        globalThis.fetch = async (_url, init) => {
          fetchCalls++;
          const body = JSON.parse(init.body);
          const userMsg = body.messages.find((m) => m.role === 'user')?.content || '';
          if (/L\(θ\)|def forward/.test(userMsg)) leakedPreserved = true;
          const matches = [...userMsg.matchAll(/<<<(\d+)>>>\n([^\n]+)/g)];
          const content = matches.length
            ? matches.map((m) => `<<<${m[1]}>>>\nTR:${m[2]}`).join('\n')
            : `TR:${userMsg}`;
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
          };
        };
        try {
          const glossary = parseGlossary('def forward = WRONG_GLOSSARY_HIT\nposition basse = bottom position');
          const items = [
            { id: 0, text: 'Premier paragraphe technique.' },
            { id: 1, text: 'L(θ) = - ∑ log P(y_t | x; θ)', preserve: true, preserveReason: 'math' },
            { id: 2, text: 'position basse' },
            { id: 3, text: 'def forward', preserve: true, preserveReason: 'code' },
            { id: 4, text: 'Deuxième paragraphe final.' },
          ];
          const res = await translateBatch(items, apiBatchCfg, glossary, { concurrency: 2 });
          const beforeZero = fetchCalls;
          const resOnlyPres = await translateBatch([items[1], items[3]], apiBatchCfg, glossary);
          const zeroCalls = fetchCalls - beforeZero;

          const ok = !leakedPreserved &&
            res.length === 5 &&
            res[0] === 'TR:Premier paragraphe technique.' &&
            res[1] === '' &&
            res[2] === 'bottom position' &&
            res[3] === '' &&
            res[4] === 'TR:Deuxième paragraphe final.' &&
            zeroCalls === 0 &&
            resOnlyPres.length === 2 && resOnlyPres[0] === '' && resOnlyPres[1] === '';
          return {
            pass: ok,
            detail: ok ? '' : `leaked=${leakedPreserved} zeroCalls=${zeroCalls} res=${JSON.stringify(res)}`,
          };
        } finally {
          cancelActive('cleanup', { keepWorker: true });
          globalThis.fetch = origFetch;
        }
      }],
    ]));

    cases.push(await runCase('concurrency.hidden-block-skip', 'translateBatch hidden:true zero-fetch/zero-glossary skip & zero index shift', 12, [
      ['translateBatch skips hidden:true alongside preserve:true with 0 fetches, 0 glossary hits & zero index shift', 6, async () => {
        if (typeof translateBatch !== 'function') {
          return { pass: false, detail: missingBatchMsg };
        }
        const origFetch = globalThis.fetch;
        let fetchCalls = 0;
        let leakedHidden = false;
        globalThis.fetch = async (_url, init) => {
          fetchCalls++;
          const body = JSON.parse(init.body);
          const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
          if (/position basse|E = mc\^2|Paragraphe masqué secret/i.test(userMsg)) leakedHidden = true;
          const segs = extractTaggedSegments(userMsg);
          const content = segs
            ? segs.map((s) => `<<<${s.id}>>>\nTR:${s.text}`).join('\n')
            : `TR:${userMsg.trim()}`;
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => JSON.stringify({ choices: [{ message: { content } }] }),
          };
        };
        try {
          const glossary = parseGlossary('position basse = bottom position');
          const items = [
            { id: 0, text: 'Premier bloc visible.' },
            { id: 1, text: 'position basse', hidden: true },
            { id: 2, text: 'position basse' },
            { id: 3, text: 'E = mc^2', preserve: true, preserveReason: 'math' },
            { id: 4, text: 'Paragraphe masqué secret.', hidden: true },
            { id: 5, text: 'Deuxième bloc visible.' },
          ];
          const doneMap = new Map();
          const res = await translateBatch(items, apiBatchCfg, glossary, {
            concurrency: 2,
            onBlockDone: (idx, tr) => doneMap.set(idx, tr),
          });
          const ok = !leakedHidden &&
            fetchCalls === 1 &&
            Array.isArray(res) && res.length === 6 &&
            res[0] === 'TR:Premier bloc visible.' &&
            res[1] === '' &&
            res[2] === 'bottom position' &&
            res[3] === '' &&
            res[4] === '' &&
            res[5] === 'TR:Deuxième bloc visible.' &&
            doneMap.get(0) === res[0] &&
            doneMap.get(2) === res[2] &&
            doneMap.get(5) === res[5];
          return {
            pass: ok,
            detail: ok ? '' : `leaked=${leakedHidden} calls=${fetchCalls} res=${JSON.stringify(res)}`,
          };
        } finally {
          cancelActive('cleanup', { keepWorker: true });
          globalThis.fetch = origFetch;
        }
      }],
      ['all-hidden & hidden+preserve batches issue 0 fetches across API (no key) and local providers, while hidden:false translates', 6, async () => {
        if (typeof translateBatch !== 'function') {
          return { pass: false, detail: missingBatchMsg };
        }
        const origFetch = globalThis.fetch;
        let fetchCalls = 0;
        globalThis.fetch = async (_url, init) => {
          fetchCalls++;
          const body = JSON.parse(init.body);
          const userMsg = (body.messages || []).find((m) => m.role === 'user')?.content || '';
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            text: async () => JSON.stringify({ choices: [{ message: { content: `TR:${userMsg.trim()}` } }] }),
          };
        };
        try {
          const glossary = parseGlossary('position basse = bottom position');
          const resApi = await translateBatch(
            [{ id: 0, text: 'Hidden alpha', hidden: true }, { id: 1, text: 'position basse', hidden: true }],
            { ...apiBatchCfg, apiKey: '' },
            glossary
          );
          const callsAfterApi = fetchCalls;
          const resLocal = await translateBatch(
            [{ id: 0, text: 'Hidden beta', hidden: true }, { id: 1, text: 'def f(): pass', preserve: true }],
            { provider: 'local', sourceLang: 'auto', targetLang: 'en' },
            glossary
          );
          const callsAfterLocal = fetchCalls;
          const resUnhidden = await translateBatch(
            [{ id: 0, text: 'Visible unhidden block.', hidden: false }],
            apiBatchCfg,
            glossary
          );
          const ok = callsAfterApi === 0 && callsAfterLocal === 0 && fetchCalls === 1 &&
            resApi.length === 2 && resApi[0] === '' && resApi[1] === '' &&
            resLocal.length === 2 && resLocal[0] === '' && resLocal[1] === '' &&
            resUnhidden.length === 1 && resUnhidden[0] === 'TR:Visible unhidden block.';
          return {
            pass: ok,
            detail: ok ? '' : `calls=(${callsAfterApi},${callsAfterLocal},${fetchCalls}) api=${JSON.stringify(resApi)} local=${JSON.stringify(resLocal)} unhidden=${JSON.stringify(resUnhidden)}`,
          };
        } finally {
          cancelActive('cleanup', { keepWorker: true });
          globalThis.fetch = origFetch;
        }
      }],
    ]));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }

  return cases;
}

async function evalExport(diagnostics) {
  const cases = [];
  const varied = await buildVariedGeometryPdf();

  cases.push(await runCase('export.varied-page-geometries-inplace', 'In-place export across US Letter, A4, landscape & CropBox', 15, (() => {
    let outBytes = null;
    let outDoc = null;
    return [
      ['exports 4-geometry PDF in-place and reloads cleanly via pdf-lib', 5, async () => {
        outBytes = await exportPdf(varied.bytes, varied.pageMap, { mode: 'overlay', title: 'Varied Geometry' });
        outDoc = await PDFDocument.load(outBytes);
        return { pass: outDoc.getPageCount() === 4, detail: `pages=${outDoc.getPageCount()}` };
      }],
      ['preserves exact native width & height on US Letter, A4, landscape & compact trim', 6, () => {
        if (!outDoc) return false;
        for (let i = 0; i < varied.expectedSizes.length; i++) {
          const got = outDoc.getPage(i).getSize();
          const exp = varied.expectedSizes[i];
          if (Math.abs(got.width - exp.width) > 0.5 || Math.abs(got.height - exp.height) > 0.5) {
            return { pass: false, detail: `page ${i + 1}: got ${got.width}x${got.height}, exp ${exp.width}x${exp.height}` };
          }
        }
        return true;
      }],
      ['preserves sanitized document title metadata', 4, () => {
        if (!outDoc) return false;
        return { pass: outDoc.getTitle() === 'Varied Geometry', detail: `title=${JSON.stringify(outDoc.getTitle())}` };
      }],
    ];
  })()));

  cases.push(await runCase('export.spread-mode-fidelity', 'Side-by-side spread export geometry & efficiency', 15, (() => {
    let spreadBytes = null;
    let spreadDoc = null;
    return [
      ['exports 4-geometry PDF in spread mode and reloads cleanly', 4, async () => {
        spreadBytes = await exportPdf(varied.bytes, varied.pageMap, { mode: 'spread', title: 'Spread Geometry' });
        spreadDoc = await PDFDocument.load(spreadBytes);
        return { pass: spreadDoc.getPageCount() === 4, detail: `pages=${spreadDoc.getPageCount()}` };
      }],
      ['doubles native page width accurately for Letter, A4, landscape & compact trim pages', 4, () => {
        if (!spreadDoc) return false;
        const expVisible = [
          { w: 612 * 2, h: 792 },
          { w: 595 * 2, h: 842 },
          { w: 792 * 2, h: 612 },
          { w: 432 * 2, h: 648 },
        ];
        for (let i = 0; i < expVisible.length; i++) {
          const s = spreadDoc.getPage(i).getSize();
          if (Math.abs(s.width - expVisible[i].w) > 0.5 || Math.abs(s.height - expVisible[i].h) > 0.5) {
            return { pass: false, detail: `spread page ${i + 1}: got ${s.width}x${s.height}, exp ${expVisible[i].w}x${expVisible[i].h}` };
          }
        }
        return true;
      }],
      ['handles blank separator pages without /Contents cleanly in spread mode', 4, async () => {
        const d = await PDFDocument.create();
        const f = await d.embedFont(StandardFonts.Helvetica);
        const p1 = d.addPage([595, 842]);
        p1.drawText('Title page', { x: 72, y: 740, size: 14, font: f });
        d.addPage([595, 842]);
        const bytes = await d.save();
        const sp = await exportPdf(bytes, new Map(), { mode: 'spread' });
        const loaded = await PDFDocument.load(sp);
        return { pass: loaded.getPageCount() === 2, detail: `pages=${loaded.getPageCount()}` };
      }],
      ['spread export shares XObjects without rasterization byte bloat', 3, () => {
        if (!spreadBytes) return false;
        const limit = varied.bytes.byteLength * 3 + 25000;
        const ok = spreadBytes.byteLength <= limit;
        return { pass: ok, detail: ok ? '' : `spread=${spreadBytes.byteLength} > limit=${limit}` };
      }],
    ];
  })()));

  cases.push(await runCase('export.dense-30-page-efficiency', 'Dense 1-page & 30-page lossless overhead efficiency', 15, [
    ['1-page overlay overhead stays under 15 KB', 4, async () => {
      const p1 = await buildDenseMultiPagePdf(1);
      const out = await exportPdf(p1.bytes, p1.pageMap, { mode: 'overlay', title: '1p' });
      const overhead = out.byteLength - p1.bytes.byteLength;
      diagnostics.exportBytes = diagnostics.exportBytes || {};
      diagnostics.exportBytes.onePageOrig = p1.bytes.byteLength;
      diagnostics.exportBytes.onePageOverlayOverhead = overhead;
      const doc = await PDFDocument.load(out);
      const ok = doc.getPageCount() === 1 && overhead < 15000;
      return { pass: ok, detail: ok ? '' : `1p overhead=${overhead}B` };
    }],
    ['30-page dense in-place export (240 overlays) reloads and stays under 120 KB overhead', 6, async () => {
      const p30 = await buildDenseMultiPagePdf(30);
      const t0 = performance.now();
      const out = await exportPdf(p30.bytes, p30.pageMap, { mode: 'overlay', title: '30p Dense' });
      const dt = +(performance.now() - t0).toFixed(2);
      const overhead = out.byteLength - p30.bytes.byteLength;
      diagnostics.exportBytes = diagnostics.exportBytes || {};
      diagnostics.exportBytes.thirtyPageOrig = p30.bytes.byteLength;
      diagnostics.exportBytes.thirtyPageOverlayOverhead = overhead;
      diagnostics.timingsMs.export30pOverlay = dt;
      const doc = await PDFDocument.load(out);
      const ok = doc.getPageCount() === 30 && overhead < 120000;
      return { pass: ok, detail: ok ? '' : `30p overlay overhead=${overhead}B` };
    }],
    ['30-page dense spread export reloads cleanly with compact byte ratio', 5, async () => {
      const p30 = await buildDenseMultiPagePdf(30);
      const t0 = performance.now();
      const spread = await exportPdf(p30.bytes, p30.pageMap, { mode: 'spread', title: '30p Spread' });
      diagnostics.timingsMs.export30pSpread = +(performance.now() - t0).toFixed(2);
      diagnostics.exportBytes.thirtyPageSpreadBytes = spread.byteLength;
      const doc = await PDFDocument.load(spread);
      const limit = p30.bytes.byteLength * 2.5 + 150000;
      const ok = doc.getPageCount() === 30 && spread.byteLength <= limit;
      return { pass: ok, detail: ok ? '' : `30p spread=${spread.byteLength}B > limit=${limit}B` };
    }],
  ]));

  cases.push(await runCase('export.winansi-unicode-fidelity', 'WinAnsi sanitization, ligatures, Polish & control-char safety', 18, [
    ['preserves Western accents, smart quotes, em/en-dashes, guillemets & euro and encodes cleanly', 4, async () => {
      const sample = '«Café» — “l’été” … 10€ – naïve œuvre · VARIANT≡三 č';
      const clean = winAnsi(sample);
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      font.widthOfTextAtSize(clean, 12);
      const ok = clean === '«Café» — “l’été” … 10€ – naïve œuvre · VARIANTE3 c';
      return { pass: ok, detail: ok ? '' : `got "${clean}"` };
    }],
    ['sanitizes \\t, \\n, \\r safely so StandardFonts and label exportPdf never crash', 4, async () => {
      const doc = await PDFDocument.create();
      const font = await doc.embedFont(StandardFonts.Helvetica);
      const p = doc.addPage([400, 300]);
      p.drawText('orig', { x: 20, y: 240, size: 12, font });
      const origBytes = await doc.save();

      const labelText = 'POSITION\nBASSE\t(A)\r\nOK';
      const sanitized = winAnsi(labelText);
      font.widthOfTextAtSize(sanitized, 11);

      const out = await exportPdf(origBytes, new Map([[1, [{
        id: 1, kind: 'label', box: { x: 20, y: 40, w: 180, h: 24 }, size: 11,
        tr: labelText, bg: { bg: [24, 24, 26], fg: [250, 250, 248] },
      }]]]));
      const loaded = await PDFDocument.load(out);
      return { pass: loaded.getPageCount() === 1 && /POSITION/.test(sanitized) && /BASSE/.test(sanitized), detail: '' };
    }],
    ['decomposes typographic ligatures (ﬁ ﬂ ﬀ ﬃ ﬄ) and transliterates Polish Ł/ł cleanly', 6, () => {
      const lig = winAnsi('efﬁcient ﬂow oﬀer oﬃce baﬄe');
      const pol = winAnsi('Łódź · Gdańsk · Kraków');
      const ligOk = lig === 'efficient flow offer office baffle';
      const polOk = pol === 'Lódz · Gdansk · Kraków';
      return {
        pass: ligOk && polOk,
        score: (ligOk ? 3 : 0) + (polOk ? 3 : 0),
        detail: (ligOk && polOk) ? '' : `lig="${lig}" pol="${pol}"`,
      };
    }],
    ['preserves spacing for French narrow NBSP (U+202F), thin space (U+2009) & non-breaking hyphen (U+2011)', 4, () => {
      const got = winAnsi('10\u202F000 €\u2009! co\u2011worker −5');
      const exp = '10 000 € ! co-worker -5';
      return { pass: got === exp, detail: got === exp ? '' : `got "${got}" (exp "${exp}")` };
    }],
  ]));

  cases.push(await runCase('export.non-latin-fallback-safety', 'Non-Latin export crash safety & non-destructive blank-plate guard', 16, (() => {
    let basePdf = null;
    return [
      ['never crashes in overlay or spread mode on Japanese, Chinese, Russian, Arabic & emoji text', 4, async () => {
        const d = await PDFDocument.create();
        const font = await d.embedFont(StandardFonts.Helvetica);
        const p1 = d.addPage([500, 500]);
        p1.drawText('Original page 1 text', { x: 40, y: 440, size: 12, font });
        const p2 = d.addPage([500, 500]);
        p2.drawText('Original page 2 text', { x: 40, y: 440, size: 12, font });
        basePdf = await d.save();
        const pm = new Map([
          [1, [
            { id: 1, kind: 'prose', box: { x: 40, y: 40, w: 300, h: 40 }, size: 12, tr: 'こんにちは世界', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } },
            { id: 2, kind: 'prose', box: { x: 40, y: 100, w: 300, h: 40 }, size: 12, tr: 'Привет мир · مرحبا بالعالم 🏋️‍♂️🔥', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } },
          ]],
          [2, [
            { id: 1, kind: 'prose', box: { x: 40, y: 40, w: 300, h: 40 }, size: 12, tr: '深层学习方法', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } },
            { id: 2, kind: 'prose', box: { x: 40, y: 100, w: 300, h: 40 }, size: 12, tr: 'Chapter 1', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } },
          ]],
        ]);
        const ov = await exportPdf(basePdf, pm, { mode: 'overlay', title: '日本語タイトル' });
        const sp = await exportPdf(basePdf, pm, { mode: 'spread', title: '日本語タイトル' });
        const d1 = await PDFDocument.load(ov);
        const d2 = await PDFDocument.load(sp);
        return { pass: d1.getPageCount() === 2 && d2.getPageCount() === 2, detail: '' };
      }],
      ['does not paint blank cover rectangles erasing source text when winAnsi(tr) is empty', 12, async () => {
        if (!basePdf) return false;
        const pm = new Map([
          [1, [
            { id: 1, kind: 'prose', box: { x: 40, y: 40, w: 300, h: 40 }, size: 12, tr: 'こんにちは世界', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } },
          ]],
          [2, [
            { id: 1, kind: 'prose', box: { x: 40, y: 40, w: 300, h: 40 }, size: 12, tr: 'Привет мир', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } },
            { id: 2, kind: 'prose', box: { x: 40, y: 100, w: 300, h: 40 }, size: 12, tr: 'Chapter 1', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } },
          ]],
        ]);
        const out = await exportPdf(basePdf, pm, { mode: 'overlay' });
        const ops1 = await extractPdfPageOps(out, 0);
        const ops2 = await extractPdfPageOps(out, 1);
        const p1Clean = ops1.fillCount === 0 && ops1.textOps === 1;
        const p2Clean = ops2.fillCount === 1 && ops2.textOps >= 2;
        return {
          pass: p1Clean && p2Clean,
          score: (p1Clean ? 6 : 0) + (p2Clean ? 6 : 0),
          detail: (p1Clean && p2Clean) ? '' : `page1 fills=${ops1.fillCount} (exp 0); page2 fills=${ops2.fillCount} textOps=${ops2.textOps} (exp 1 fill)`,
        };
      }],
    ];
  })()));

  cases.push(await runCase('export.layout-fit-and-overflow-guards', 'PDF fit-to-box horizontal overflow guard & tier parity', 12, [
    ['shrinks font size (or wraps) so a long unbreakable word fits horizontally inside box width', 4, async () => {
      const d = await PDFDocument.create();
      d.addPage([400, 400]);
      const orig = await d.save();
      const word = 'Electroencephalography';
      const boxW = 110;
      const out = await exportPdf(orig, new Map([[1, [{
        id: 1, kind: 'prose', box: { x: 20, y: 20, w: boxW, h: 48 }, size: 13, lineHeight: 1.24,
        family: 'serif', tr: word, bg: { bg: [252, 251, 248], fg: [22, 22, 24] },
      }]]]));
      const ops = await extractPdfPageOps(out, 0);
      const checkDoc = await PDFDocument.create();
      const serif = await checkDoc.embedFont(StandardFonts.TimesRoman);
      const emittedSize = ops.fontSizes[0] || 0;
      const renderedW = emittedSize > 0 ? serif.widthOfTextAtSize(word, emittedSize) : Infinity;
      const fits = (ops.textOps >= 2) || (emittedSize > 0 && renderedW <= (boxW - 4) + 2);
      return {
        pass: fits,
        detail: fits ? '' : `word rendered at ${emittedSize}pt (${renderedW.toFixed(1)}pt wide > ${boxW - 4}pt inner box)`,
      };
    }],
    ['coordinates same-tier prose sizes in PDF output while isolating cramped outliers', 4, async () => {
      const d = await PDFDocument.create();
      d.addPage([595, 842]);
      const orig = await d.save();
      const out = await exportPdf(orig, new Map([[1, [
        { id: 1, kind: 'prose', tier: 0, box: { x: 50, y: 60, w: 200, h: 48 }, size: 12, lineHeight: 1.25, tr: 'Short calm paragraph in tier zero.', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
        { id: 2, kind: 'prose', tier: 0, box: { x: 50, y: 120, w: 200, h: 42 }, size: 12, lineHeight: 1.25, tr: 'This translated paragraph needs a modest shrink so all four lines fit cleanly inside its tight box.', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
        { id: 3, kind: 'prose', tier: 0, box: { x: 50, y: 165, w: 120, h: 32 }, size: 12, lineHeight: 1.25, tr: 'Extreme dense footnote crammed inside a tiny caption box that must shrink far below normal body size to fit.', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
      ]]]));
      const ops = await extractPdfPageOps(out, 0);
      const uniq = [...new Set(ops.fontSizes.map((s) => +s.toFixed(2)))];
      const firstSize = ops.fontSizes[0];
      const lastSize = ops.fontSizes.at(-1);
      const ok = firstSize < 12 && firstSize >= 9.6 && lastSize <= 9.0 && uniq.length === 2;
      return { pass: ok, detail: ok ? '' : `emitted Tf sizes=${JSON.stringify(uniq)}` };
    }],
    ['handles empty pageMap, plain-object pageMap, empty tr strings & fontPref overrides', 4, async () => {
      const d = await PDFDocument.create();
      d.addPage([400, 400]);
      const orig = await d.save();
      const b1 = await exportPdf(orig, null);
      const b2 = await exportPdf(orig, { 1: [{ id: 1, kind: 'prose', box: { x: 20, y: 20, w: 200, h: 40 }, size: 11, tr: 'Plain object map', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } }, { id: 2, kind: 'prose', box: { x: 20, y: 80, w: 200, h: 40 }, size: 11, tr: '   ' }] }, { fontPref: 'sans' });
      const d1 = await PDFDocument.load(b1);
      const d2 = await PDFDocument.load(b2);
      return { pass: d1.getPageCount() === 1 && d2.getPageCount() === 1, detail: '' };
    }],
  ]));

  cases.push(await runCase('export.corrupt-pdf-fallback', 'Corrupt PDF error propagation & JPEG raster fallback', 11, [
    ['re-throws error on corrupt PDF bytes when no fallback renderer is provided', 4, async () => {
      let threw = false;
      try {
        await exportPdf(new Uint8Array([1, 2, 3, 4, 5]), new Map());
      } catch {
        threw = true;
      }
      return threw;
    }],
    ['builds valid multi-page fallback PDF via renderFallbackPage when PDFDocument.load fails', 7, async () => {
      const out = await exportPdf(new Uint8Array([0, 1, 2, 3]), new Map([
        [1, [{ id: 1, kind: 'prose', box: { x: 20, y: 20, w: 200, h: 40 }, size: 12, tr: 'Fallback page one', bg: { bg: [255, 255, 255], fg: [20, 20, 20] } }]],
        [2, [{ id: 1, kind: 'label', box: { x: 20, y: 20, w: 120, h: 24 }, size: 11, tr: 'PAGE TWO', bg: { bg: [24, 24, 24], fg: [250, 250, 250] } }]],
      ]), {
        title: 'Fallback PDF',
        pageCount: 2,
        renderFallbackPage: async (n) => ({
          jpegBytes: MINIMAL_1X1_JPEG,
          width: n === 1 ? 612 : 595,
          height: n === 1 ? 792 : 842,
        }),
      });
      const loaded = await PDFDocument.load(out);
      const s0 = loaded.getPage(0).getSize();
      const s1 = loaded.getPage(1).getSize();
      const ok = loaded.getPageCount() === 2 && s0.width === 612 && s0.height === 792 && s1.width === 595 && s1.height === 842;
      return { pass: ok, detail: ok ? '' : `pages=${loaded.getPageCount()} s0=${s0.width}x${s0.height} s1=${s1.width}x${s1.height}` };
    }],
  ]));

  const needsUnicodePlate = exportMod.needsUnicodePlate;
  cases.push(await runCase('export.unicode-plate-rendering', 'Non-Latin Unicode plate detection & PNG XObject export', 20, [
    ['needsUnicodePlate distinguishes WinAnsi Latin from CJK, Arabic, Cyrillic, Greek, Hebrew, Devanagari & mixed text', 5, () => {
      if (typeof needsUnicodePlate !== 'function') {
        return { pass: false, detail: 'needsUnicodePlate not exported from export.js' };
      }
      const winAnsiSafe = [
        '',
        '   \n\t  ',
        'Hello World 123',
        '«Café» — “l’été” … 10€ naïve œuvre',
        'Protocol A-12: 4 sets x 10 reps (90s rest)',
      ];
      const unicodeRequired = [
        'こんにちは世界',
        '深层学习方法',
        '한국어 번역 테스트',
        'مرحبا بالعالم',
        'Привет мир',
        'Καλημέρα κόσμε',
        'שלום עולם',
        'नमस्ते दुनिया',
        'Chapter 1: 日本語概要',
      ];
      const falsePos = winAnsiSafe.filter((s) => needsUnicodePlate(s) !== false);
      const falseNeg = unicodeRequired.filter((s) => needsUnicodePlate(s) !== true);
      const ok = falsePos.length === 0 && falseNeg.length === 0;
      return {
        pass: ok,
        detail: ok ? '' : `falsePos=${JSON.stringify(falsePos)} falseNeg=${JSON.stringify(falseNeg)}`,
      };
    }],
    ['exportPdf embeds & draws PNG plates via renderUnicodeBlock in overlay mode (Image XObject + Do op)', 6, async () => {
      if (typeof needsUnicodePlate !== 'function') {
        return { pass: false, detail: 'needsUnicodePlate not exported from export.js' };
      }
      const d = await PDFDocument.create();
      const font = await d.embedFont(StandardFonts.Helvetica);
      const p = d.addPage([595, 842]);
      p.drawText('Original source page text', { x: 40, y: 780, size: 12, font });
      const origBytes = await d.save();

      const pngPlate = makeSolidPng(16, 8, [242, 240, 236, 255]);
      const calledIds = [];
      let badArgs = false;
      const pm = new Map([[1, [
        { id: 1, kind: 'prose', box: { x: 40, y: 80, w: 320, h: 42 }, size: 12, tr: 'こんにちは世界 — 第1章', bg: { bg: [252, 250, 246], fg: [20, 20, 22], confident: true } },
        { id: 2, kind: 'prose', box: { x: 40, y: 150, w: 320, h: 42 }, size: 12, tr: 'مرحبا بالعالم', bg: { bg: [252, 250, 246], fg: [20, 20, 22], confident: true } },
        { id: 3, kind: 'prose', box: { x: 40, y: 220, w: 320, h: 36 }, size: 12, tr: 'Chapter 1: Standard Latin', bg: { bg: [252, 250, 246], fg: [20, 20, 22], confident: true } },
      ]]]);
      const out = await exportPdf(origBytes, pm, {
        mode: 'overlay',
        title: 'Unicode Overlay',
        renderUnicodeBlock: async (block, spec) => {
          calledIds.push(block?.id);
          if (!block?.tr || !block?.box || typeof spec !== 'object' || spec === null) badArgs = true;
          return pngPlate;
        },
      });
      const loaded = await PDFDocument.load(out);
      const ops = await extractPdfPageOps(out, 0);
      const calledSet = [...new Set(calledIds)].sort((a, b) => a - b).join(',');
      const ok = !badArgs &&
        loaded.getPageCount() === 1 &&
        calledSet === '1,2' &&
        ops.imageXObjectCount >= 2 &&
        ops.imageDoOps >= 2 &&
        ops.textOps >= 2;
      return {
        pass: ok,
        detail: ok ? '' : `called=[${calledSet}] badArgs=${badArgs} imgXObj=${ops.imageXObjectCount} imgDo=${ops.imageDoOps} textOps=${ops.textOps}`,
      };
    }],
    ['exportPdf renders Unicode PNG plates cleanly in spread mode and on /Rotate 90 pages', 5, async () => {
      if (typeof needsUnicodePlate !== 'function') {
        return { pass: false, detail: 'needsUnicodePlate not exported from export.js' };
      }
      const d = await PDFDocument.create();
      const font = await d.embedFont(StandardFonts.Helvetica);
      const p1 = d.addPage([595, 842]);
      p1.drawText('Portrait source page', { x: 40, y: 780, size: 12, font });
      const p2 = d.addPage([612, 792]);
      p2.setRotation(degrees(90));
      p2.drawText('Rotated 90 source page', { x: 40, y: 720, size: 12, font });
      const origBytes = await d.save();

      const pngPlate = makeSolidPng(12, 6, [248, 246, 242, 255]);
      const pm = new Map([
        [1, [{ id: 1, kind: 'prose', box: { x: 40, y: 80, w: 300, h: 40 }, size: 12, tr: 'Привет мир — глава первая', bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } }]],
        [2, [{ id: 2, kind: 'prose', box: { x: 50, y: 60, w: 300, h: 40 }, size: 12, tr: 'Καλημέρα κόσμε', bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } }]],
      ]);

      const ovBytes = await exportPdf(origBytes, pm, {
        mode: 'overlay',
        renderUnicodeBlock: () => pngPlate,
      });
      const spBytes = await exportPdf(origBytes, pm, {
        mode: 'spread',
        renderUnicodeBlock: async () => pngPlate,
      });

      const ovDoc = await PDFDocument.load(ovBytes);
      const spDoc = await PDFDocument.load(spBytes);
      const ov0 = await extractPdfPageOps(ovBytes, 0);
      const ov1 = await extractPdfPageOps(ovBytes, 1);
      const sp0 = await extractPdfPageOps(spBytes, 0);
      const sp1 = await extractPdfPageOps(spBytes, 1);
      const sp1Size = spDoc.getPage(1).getSize();

      const ok = ovDoc.getPageCount() === 2 &&
        spDoc.getPageCount() === 2 &&
        Math.abs(sp1Size.width - 792 * 2) <= 0.5 &&
        Math.abs(sp1Size.height - 612) <= 0.5 &&
        ov0.imageXObjectCount >= 1 && ov0.imageDoOps >= 1 &&
        ov1.imageXObjectCount >= 1 && ov1.imageDoOps >= 1 &&
        sp0.imageXObjectCount >= 1 && sp0.imageDoOps >= 1 &&
        sp1.imageXObjectCount >= 1 && sp1.imageDoOps >= 1;
      return {
        pass: ok,
        detail: ok ? '' : `ov=(${ov0.imageDoOps},${ov1.imageDoOps}) sp=(${sp0.imageDoOps},${sp1.imageDoOps}) sp1Size=${sp1Size.width}x${sp1Size.height}`,
      };
    }],
    ['renderUnicodeBlock returning null falls back non-destructively (0 Image XObjects & 0 blank cover rects)', 4, async () => {
      if (typeof needsUnicodePlate !== 'function') {
        return { pass: false, detail: 'needsUnicodePlate not exported from export.js' };
      }
      const d = await PDFDocument.create();
      const font = await d.embedFont(StandardFonts.Helvetica);
      const p = d.addPage([500, 500]);
      p.drawText('Keep original intact', { x: 40, y: 440, size: 12, font });
      const origBytes = await d.save();

      const pm = new Map([[1, [
        { id: 1, kind: 'prose', box: { x: 40, y: 60, w: 300, h: 40 }, size: 12, tr: 'こんにちは世界', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
      ]]]);

      let pngCalls = 0;
      const withPng = await exportPdf(origBytes, pm, {
        mode: 'overlay',
        renderUnicodeBlock: () => { pngCalls++; return makeSolidPng(8, 4, [245, 245, 245, 255]); },
      });
      const opsPng = await extractPdfPageOps(withPng, 0);

      let nullCalls = 0;
      const withNull = await exportPdf(origBytes, pm, {
        mode: 'overlay',
        renderUnicodeBlock: () => { nullCalls++; return null; },
      });
      const opsNull = await extractPdfPageOps(withNull, 0);

      const ok = pngCalls === 1 && opsPng.imageDoOps >= 1 &&
        nullCalls === 1 && opsNull.imageDoOps === 0 && opsNull.fillCount === 0 && opsNull.textOps === 1;
      return {
        pass: ok,
        detail: ok ? '' : `png=(calls=${pngCalls},imgDo=${opsPng.imageDoOps}) null=(calls=${nullCalls},imgDo=${opsNull.imageDoOps},fills=${opsNull.fillCount})`,
      };
    }],
  ]));

  cases.push(await runCase('export.truetype-vector-and-frontiers', 'Pure-JS TrueType subsetting, selectable Unicode PDF roundtrip, preserve & vertical-rl export', 27, (() => {
    const jpLine = '日本語テスト：東京の図書館';
    const ruLine = 'Привет мир, проверка кириллицы';
    const elLine = 'Καλημέρα κόσμε, θεωρία';
    const compLine = 'Énergie É';
    const arLine = 'مرحبا بالعالم في الترجمة';
    const allChars = `${jpLine}${ruLine}${elLine}${compLine} ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,:;!?-()`;
    const baseCps = [...new Set([...allChars].map((c) => c.codePointAt(0)))];
    const synthTtf = buildSyntheticTtf(baseCps, { hasComposite: true, postscriptName: 'SynthMulti' });

    const chunkCps = Array.from({ length: 120 }, (_, i) => 0x4E00 + i);
    const chunkText = String.fromCodePoint(...chunkCps);
    const chunkTtf = buildSyntheticTtf([...chunkCps, 0x0045, 0x00C9], { hasComposite: true, postscriptName: 'ChunkFont' });

    const extractToUnicodeStreams = async (pdfBytes) => {
      const d = await PDFDocument.load(pdfBytes);
      const streams = [];
      for (const [, obj] of d.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFRawStream) {
          const hasFilter = !!obj.dict.lookup(PDFName.of('Filter'));
          try {
            const raw = hasFilter ? inflateSync(obj.contents) : obj.contents;
            const txt = Buffer.from(raw).toString('latin1');
            if (txt.includes('begincmap') && txt.includes('beginbfchar')) streams.push(txt);
          } catch {}
        }
      }
      return streams;
    };

    const loadPdfJsText = async (pdfBytes) => {
      const pdfjsLib = await import('../vendor/pdf.js');
      pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(resolve(REPO_ROOT, 'vendor/pdf.worker.js')).href;
      const task = pdfjsLib.getDocument({
        data: new Uint8Array(pdfBytes).slice(),
        verbosity: 0,
        disableFontFace: true,
        useSystemFonts: false,
      });
      try {
        const pdf = await task.promise;
        const p1 = await pdf.getPage(1);
        const tc = await p1.getTextContent();
        return tc.items.map((it) => it.str).join('\n');
      } finally {
        await task.destroy().catch(() => {});
      }
    };

    return [
      ['truetype.js validates/rejects font formats, parses tables safely on non-zero Buffer byteOffset & classifies shaping', 6, () => {
        if (!truetypeMod) return { pass: false, detail: 'truetype.js module not present yet' };
        const {
          isSupportedTrueType, parseTrueType, createMiniFontkit,
          needsComplexShaping, canUseVectorUnicodeFont, embedSubsetTrueType,
        } = truetypeMod;
        if (typeof isSupportedTrueType !== 'function' || typeof parseTrueType !== 'function' ||
          typeof createMiniFontkit !== 'function' || typeof needsComplexShaping !== 'function' ||
          typeof canUseVectorUnicodeFont !== 'function' || typeof embedSubsetTrueType !== 'function') {
          return { pass: false, detail: 'missing required exports from truetype.js' };
        }
        const bad = [];
        if (isSupportedTrueType(synthTtf) !== true) bad.push('rejected valid synthetic TTF');
        const mkMagic = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)).concat(new Array(24).fill(0)));
        for (const tag of ['OTTO', 'wOFF', 'wOF2', 'RAND']) {
          if (isSupportedTrueType(mkMagic(tag)) !== false) bad.push(`accepted ${tag}`);
        }
        if (isSupportedTrueType(new Uint8Array(4)) !== false || isSupportedTrueType(null) !== false) {
          bad.push('accepted short/null buffer');
        }
        const padded = Buffer.alloc(synthTtf.byteLength + 64, 0xAA);
        Buffer.from(synthTtf).copy(padded, 32);
        const subBuf = padded.subarray(32, 32 + synthTtf.byteLength);
        const parsed = parseTrueType(subBuf);
        if (!parsed || parsed.unitsPerEm !== 1000 || !parsed.hasCodePoint(0x00C9) || !parsed.hasCodePoint(0x65E5)) {
          bad.push('parseTrueType failed on non-zero byteOffset Buffer');
        }
        if (!needsComplexShaping(arLine) || !needsComplexShaping('नमस्ते दुनिया') || !needsComplexShaping('שלום עולם')) {
          bad.push('needsComplexShaping missed Arabic/Devanagari/Hebrew');
        }
        if (needsComplexShaping(jpLine) || needsComplexShaping(ruLine) || needsComplexShaping(elLine)) {
          bad.push('needsComplexShaping false-positived on JP/RU/EL');
        }
        if (!canUseVectorUnicodeFont(parsed, jpLine) || !canUseVectorUnicodeFont(parsed, ruLine)) {
          bad.push('canUseVectorUnicodeFont rejected supported JP/RU');
        }
        if (canUseVectorUnicodeFont(parsed, arLine) || canUseVectorUnicodeFont(parsed, '未登録文字')) {
          bad.push('canUseVectorUnicodeFont accepted Arabic or missing-glyph string');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['embedSubsetTrueType subsets composite glyphs cleanly & chunks ToUnicode beginbfchar to <=100 entries per section', 6, async () => {
        if (!truetypeMod?.embedSubsetTrueType) return { pass: false, detail: 'truetype.js embedSubsetTrueType missing' };
        const bad = [];
        const d1 = await PDFDocument.create();
        const padded = Buffer.alloc(synthTtf.byteLength + 48, 0x55);
        Buffer.from(synthTtf).copy(padded, 16);
        const f1 = await truetypeMod.embedSubsetTrueType(d1, padded.subarray(16, 16 + synthTtf.byteLength));
        const p1 = d1.addPage([400, 200]);
        p1.drawText('É', { x: 40, y: 100, size: 16, font: f1, color: rgb(0, 0, 0) });
        const b1 = await d1.save();
        const r1 = await PDFDocument.load(b1);
        const extracted1 = await loadPdfJsText(b1);
        if (r1.getPageCount() !== 1 || !extracted1.includes('É')) {
          bad.push(`composite É roundtrip failed: extracted=${JSON.stringify(extracted1)}`);
        }

        const d2 = await PDFDocument.create();
        const f2 = await truetypeMod.embedSubsetTrueType(d2, chunkTtf);
        const p2 = d2.addPage([595, 842]);
        p2.drawText(chunkText, { x: 30, y: 760, size: 10, font: f2, color: rgb(0, 0, 0) });
        const b2 = await d2.save();
        const cmaps = await extractToUnicodeStreams(b2);
        if (!cmaps.length) {
          bad.push('no ToUnicode CMap stream found');
        } else {
          const bfCounts = [...cmaps[0].matchAll(/(\d+)\s+beginbfchar/g)].map((m) => Number(m[1]));
          const totalMapped = bfCounts.reduce((s, n) => s + n, 0);
          if (bfCounts.length < 2 || bfCounts.some((n) => n > 100) || totalMapped < 120) {
            bad.push(`beginbfchar chunking invalid: counts=${JSON.stringify(bfCounts)} total=${totalMapped}`);
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['exportPdf({ customFontBytes }) embeds selectable vector CJK, Cyrillic & Greek verified via pdf-lib + pdf.js getTextContent()', 6, async () => {
        if (!truetypeMod?.embedSubsetTrueType) return { pass: false, detail: 'truetype.js not present yet' };
        const d = await PDFDocument.create();
        const f = await d.embedFont(StandardFonts.Helvetica);
        const p = d.addPage([595, 842]);
        p.drawText('Original source', { x: 40, y: 790, size: 11, font: f });
        const origBytes = await d.save();

        let plateCalls = 0;
        const pm = new Map([[1, [
          { id: 1, kind: 'prose', box: { x: 40, y: 70, w: 320, h: 42 }, size: 12, tr: jpLine, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 2, kind: 'prose', box: { x: 40, y: 130, w: 320, h: 42 }, size: 12, tr: ruLine, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 3, kind: 'prose', box: { x: 40, y: 190, w: 320, h: 42 }, size: 12, tr: elLine, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
        ]]]);
        const out = await exportPdf(origBytes, pm, {
          mode: 'overlay',
          customFontBytes: synthTtf,
          renderUnicodeBlock: () => { plateCalls++; return makeSolidPng(8, 4, [245, 245, 245, 255]); },
        });
        const loaded = await PDFDocument.load(out);
        const ops = await extractPdfPageOps(out, 0);
        const text = await loadPdfJsText(out);
        const norm = text.replace(/\s+/g, '');
        const bad = [];
        if (loaded.getPageCount() !== 1) bad.push('reload pageCount!=1');
        if (plateCalls !== 0 || ops.imageDoOps !== 0) bad.push(`unexpected PNG plates: calls=${plateCalls} imgDo=${ops.imageDoOps}`);
        for (const [lbl, sample] of [['JP', jpLine], ['RU', ruLine], ['EL', elLine]]) {
          if (!norm.includes(sample.replace(/\s+/g, ''))) bad.push(`${lbl} missing from pdf.js getTextContent()`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['Arabic/complex scripts & missing-glyph blocks fall back to renderUnicodeBlock PNG plates even when customFontBytes is provided', 5, async () => {
        if (!truetypeMod?.embedSubsetTrueType) return { pass: false, detail: 'truetype.js not present yet' };
        const d = await PDFDocument.create();
        const f = await d.embedFont(StandardFonts.Helvetica);
        const p = d.addPage([595, 842]);
        p.drawText('Mixed script page', { x: 40, y: 790, size: 11, font: f });
        const origBytes = await d.save();

        const plateIds = [];
        const pm = new Map([[1, [
          { id: 1, kind: 'prose', box: { x: 40, y: 70, w: 320, h: 42 }, size: 12, tr: jpLine, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 2, kind: 'prose', box: { x: 40, y: 130, w: 320, h: 42 }, size: 12, tr: arLine, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 3, kind: 'prose', box: { x: 40, y: 190, w: 320, h: 42 }, size: 12, tr: '未登録漢字ブロック', bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
        ]]]);
        const out = await exportPdf(origBytes, pm, {
          mode: 'overlay',
          customFontBytes: synthTtf,
          renderUnicodeBlock: (b) => { plateIds.push(b.id); return makeSolidPng(10, 6, [245, 245, 245, 255]); },
        });
        const ops = await extractPdfPageOps(out, 0);
        const text = await loadPdfJsText(out);
        const sortedPlates = [...plateIds].sort((a, b) => a - b).join(',');
        const ok = sortedPlates === '2,3' && ops.imageDoOps === 2 && text.replace(/\s+/g, '').includes(jpLine.replace(/\s+/g, ''));
        return {
          pass: ok,
          detail: ok ? '' : `plateIds=[${sortedPlates}] imgDo=${ops.imageDoOps}`,
        };
      }],
      ['preserve:true blocks paint 0 cover rects/overlays and vertical-rl blocks pass writingMode=vertical-rl to renderUnicodeBlock', 4, async () => {
        const d = await PDFDocument.create();
        const f = await d.embedFont(StandardFonts.Helvetica);
        const p = d.addPage([595, 842]);
        p.drawText('Formula and vertical page', { x: 40, y: 790, size: 11, font: f });
        const origBytes = await d.save();

        const pmPres = new Map([[1, [
          { id: 1, kind: 'prose', preserve: true, preserveReason: 'math', box: { x: 40, y: 100, w: 300, h: 36 }, size: 11, tr: 'SHOULD NOT RENDER', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
          { id: 2, kind: 'prose', preserve: true, preserveReason: 'code', box: { x: 40, y: 160, w: 300, h: 48 }, size: 10, tr: 'def foo(): pass', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
        ]]]);
        const outPres = await exportPdf(origBytes, pmPres, { mode: 'overlay' });
        const opsPres = await extractPdfPageOps(outPres, 0);

        const seenSpecs = [];
        const pmVert = new Map([[1, [
          { id: 10, kind: 'prose', writingMode: 'vertical-rl', box: { x: 440, y: 80, w: 60, h: 320 }, size: 12, tr: jpLine, bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
        ]]]);
        const outVert = await exportPdf(origBytes, pmVert, {
          mode: 'overlay',
          targetLang: 'ja',
          customFontBytes: synthTtf,
          renderUnicodeBlock: (_b, spec) => { seenSpecs.push(spec); return makeSolidPng(12, 24, [250, 249, 246, 255]); },
        });
        const opsVert = await extractPdfPageOps(outVert, 0);

        const okPres = opsPres.fillCount === 0 && opsPres.imageDoOps === 0 && opsPres.textOps === 1;
        const okVert = seenSpecs.length === 1 && seenSpecs[0]?.writingMode === 'vertical-rl' && opsVert.imageDoOps === 1;
        return {
          pass: okPres && okVert,
          detail: (okPres && okVert) ? '' : `pres=(fills=${opsPres.fillCount},text=${opsPres.textOps}) vert=(specs=${seenSpecs.length},wm=${seenSpecs[0]?.writingMode},imgDo=${opsVert.imageDoOps})`,
        };
      }],
    ];
  })()));

  const rtFx = await buildExportRoundtripFixture();
  const loadPdfJsPageItems = async (pdfBytes) => {
    const pdfjsLib = await import('../vendor/pdf.js');
    pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(resolve(REPO_ROOT, 'vendor/pdf.worker.js')).href;
    const task = pdfjsLib.getDocument({
      data: new Uint8Array(pdfBytes).slice(),
      verbosity: 0,
      disableFontFace: true,
      useSystemFonts: false,
    });
    try {
      const pdf = await task.promise;
      const p1 = await pdf.getPage(1);
      const vp = p1.getViewport({ scale: 1 });
      const tc = await p1.getTextContent();
      const items = tc.items
        .filter((it) => typeof it.str === 'string' && it.str.trim().length > 0)
        .map((it) => {
          const tx = it.transform || [10, 0, 0, 10, 0, 0];
          const h = it.height > 0 ? it.height : (Math.hypot(tx[2], tx[3]) || 10);
          const w = it.width > 0 ? it.width : Math.max(1, it.str.length * h * 0.5);
          return {
            str: it.str,
            x: tx[4],
            y: vp.height - tx[5] - h,
            w,
            h,
          };
        });
      return { width: vp.width, height: vp.height, items };
    } finally {
      await task.destroy().catch(() => {});
    }
  };
  const maxBoxOverlap = (boxes) => {
    let worst = 0;
    let pair = null;
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const area = boxOverlapArea(boxes[i], boxes[j]);
        if (area > worst) {
          worst = area;
          pair = [boxes[i].str, boxes[j].str];
        }
      }
    }
    return { worst, pair };
  };

  cases.push(await runCase('export.hidden-and-roundtrip-parity', 'Hidden-block preservation, slack-obstacle respect & pdf.js overlay/spread roundtrip parity', 16, [
    ['hidden:true blocks paint 0 cover rects, 0 text ops & 0 PNG plates in both overlay and spread modes', 4, async () => {
      const d = await PDFDocument.create();
      const f = await d.embedFont(StandardFonts.Helvetica);
      const p = d.addPage([595, 842]);
      p.drawText('Original untouched hidden page', { x: 48, y: 780, size: 11, font: f });
      const origBytes = await d.save();

      let plateCalls = 0;
      const pmHiddenOnly = new Map([[1, [
        { id: 1, kind: 'label', hidden: true, box: { x: 48, y: 40, w: 220, h: 24 }, size: 12, tr: 'HIDDEN LABEL', bg: { bg: [24, 30, 42], fg: [250, 250, 250], confident: true } },
        { id: 2, kind: 'prose', hidden: true, box: { x: 48, y: 90, w: 300, h: 40 }, size: 11, tr: 'Hidden prose must not draw', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
        { id: 3, kind: 'prose', hidden: true, box: { x: 48, y: 150, w: 300, h: 40 }, size: 11, tr: 'مرحبا بالعالم', bg: { bg: [255, 255, 255], fg: [20, 20, 20], confident: true } },
      ]]]);
      const renderPlate = () => { plateCalls++; return makeSolidPng(10, 6, [245, 245, 245, 255]); };
      const ovBytes = await exportPdf(origBytes, pmHiddenOnly, { mode: 'overlay', renderUnicodeBlock: renderPlate });
      const spBytes = await exportPdf(origBytes, pmHiddenOnly, { mode: 'spread', renderUnicodeBlock: renderPlate });
      const ovOps = await extractPdfPageOps(ovBytes, 0);
      const spOps = await extractPdfPageOps(spBytes, 0);

      const ok = plateCalls === 0 &&
        ovOps.fillCount === 0 && ovOps.textOps === 1 && ovOps.imageDoOps === 0 &&
        spOps.fillCount === 0 && spOps.textOps === 0 && spOps.imageDoOps === 0;
      return {
        pass: ok,
        detail: ok ? '' : `plates=${plateCalls} ov=(fills=${ovOps.fillCount},text=${ovOps.textOps},img=${ovOps.imageDoOps}) sp=(fills=${spOps.fillCount},text=${spOps.textOps},img=${spOps.imageDoOps})`,
      };
    }],
    ['hidden:true stays in computeSafeSlack obstacle list so prose above never expands cover rect onto hidden region', 4, async () => {
      const withHidden = await exportPdf(rtFx.bytes, rtFx.tightObstaclePageMap, { mode: 'overlay' });
      const unobstructed = await exportPdf(rtFx.bytes, rtFx.unobstructedPageMap, { mode: 'overlay' });
      const opsObs = await extractPdfPageOps(withHidden, 0);
      const opsFree = await extractPdfPageOps(unobstructed, 0);

      const hiddenBox = rtFx.blockHiddenObstacle.box;
      const toTopLeftRect = (r) => ({ x: r.x, y: rtFx.pageH - r.y - r.h, w: r.w, h: r.h });
      const obsRects = opsObs.fillRects.map(toTopLeftRect);
      const freeRects = opsFree.fillRects.map(toTopLeftRect);

      const bad = [];
      if (opsObs.fillCount !== 1 || obsRects.length !== 1) {
        bad.push(`expected 1 cover rect (hidden skipped), got fillCount=${opsObs.fillCount} rects=${obsRects.length}`);
      } else {
        const r = obsRects[0];
        const ovHidden = boxOverlapArea(r, hiddenBox);
        if (ovHidden > 0.5 || r.y + r.h > hiddenBox.y - 1) {
          bad.push(`cover rect bottom ${(r.y + r.h).toFixed(1)} encroached hidden top ${hiddenBox.y} (ov=${ovHidden.toFixed(1)})`);
        }
      }
      if (freeRects.length !== 1 || !(freeRects[0].h > rtFx.blockTightAbove.box.h + 4)) {
        bad.push(`unobstructed control did not expand (h=${freeRects[0]?.h})`);
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['pdf.js getTextContent() overlay roundtrip recovers translated Latin + .ttf Unicode & untouched preserve/hidden with 0 box overlaps', 4, async () => {
      const ovBytes = await exportPdf(rtFx.bytes, rtFx.pageMap, {
        mode: 'overlay',
        customFontBytes: rtFx.synthTtf,
      });
      const parsed = await loadPdfJsPageItems(ovBytes);
      const allText = parsed.items.map((it) => it.str).join(' ');
      const coveredSet = new Set(rtFx.coveredSourceTexts);
      const visibleItems = parsed.items.filter((it) => !coveredSet.has(it.str.trim()));
      const { worst, pair } = maxBoxOverlap(visibleItems);

      const bad = [];
      if (Math.abs(parsed.width - rtFx.pageW) > 0.5 || Math.abs(parsed.height - rtFx.pageH) > 0.5) {
        bad.push(`dims=${parsed.width}x${parsed.height}`);
      }
      for (const needle of rtFx.expectedTranslatedNeedles) {
        if (!allText.includes(needle)) bad.push(`missing translated "${needle}"`);
      }
      for (const origText of rtFx.untouchedTexts) {
        if (!allText.includes(origText)) bad.push(`missing untouched "${origText}"`);
      }
      for (const banned of rtFx.suppressedNeedles) {
        if (allText.includes(banned)) bad.push(`suppressed text leaked: "${banned}"`);
      }
      if (worst > 0.5) {
        bad.push(`exported text boxes overlap by ${worst.toFixed(1)} pt^2 (${JSON.stringify(pair)})`);
      }
      return { pass: bad.length === 0, detail: bad.slice(0, 4).join('; ') };
    }],
    ['pdf.js getTextContent() spread roundtrip preserves original left half & translated/untouched right half with 0 box overlaps', 4, async () => {
      const spBytes = await exportPdf(rtFx.bytes, rtFx.pageMap, {
        mode: 'spread',
        customFontBytes: rtFx.synthTtf,
      });
      const parsed = await loadPdfJsPageItems(spBytes);
      const leftItems = parsed.items.filter((it) => it.x < rtFx.pageW - 1);
      const rightItems = parsed.items.filter((it) => it.x >= rtFx.pageW - 1);
      const leftText = leftItems.map((it) => it.str).join(' ');
      const rightText = rightItems.map((it) => it.str).join(' ');
      const coveredSet = new Set(rtFx.coveredSourceTexts);
      const visibleRight = rightItems.filter((it) => !coveredSet.has(it.str.trim()));
      const { worst, pair } = maxBoxOverlap(visibleRight);

      const bad = [];
      if (Math.abs(parsed.width - rtFx.pageW * 2) > 0.5 || Math.abs(parsed.height - rtFx.pageH) > 0.5) {
        bad.push(`spread dims=${parsed.width}x${parsed.height}`);
      }
      for (const src of [...rtFx.coveredSourceTexts, ...rtFx.untouchedTexts]) {
        if (!leftText.includes(src)) bad.push(`left half missing source "${src}"`);
      }
      if (leftText.includes('CHAPTER 7 - ROUNDTRIP PARITY') || leftText.includes('日本語ベクトル検証')) {
        bad.push('translated overlay bled into left original spread half');
      }
      for (const needle of rtFx.expectedTranslatedNeedles) {
        if (!rightText.includes(needle)) bad.push(`right half missing translated "${needle}"`);
      }
      for (const origText of rtFx.untouchedTexts) {
        if (!rightText.includes(origText)) bad.push(`right half missing untouched "${origText}"`);
      }
      for (const banned of rtFx.suppressedNeedles) {
        if (rightText.includes(banned)) bad.push(`right half leaked suppressed "${banned}"`);
      }
      if (worst > 0.5) {
        bad.push(`spread right-half boxes overlap by ${worst.toFixed(1)} pt^2 (${JSON.stringify(pair)})`);
      }
      return { pass: bad.length === 0, detail: bad.slice(0, 4).join('; ') };
    }],
  ]));

  const lblSafetyFx = await buildPhase8LabelSafetyFixture();
  const loadPdfJsViewportItems = async (pdfBytes) => {
    const pdfjsLib = await import('../vendor/pdf.js');
    pdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(resolve(REPO_ROOT, 'vendor/pdf.worker.js')).href;
    const task = pdfjsLib.getDocument({
      data: new Uint8Array(pdfBytes).slice(),
      verbosity: 0,
      disableFontFace: true,
      useSystemFonts: false,
    });
    try {
      const pdf = await task.promise;
      const p1 = await pdf.getPage(1);
      const vp = p1.getViewport({ scale: 1 });
      const tc = await p1.getTextContent();
      const items = tc.items
        .filter((it) => typeof it.str === 'string' && it.str.trim().length > 0)
        .map((it) => {
          const tx = mulTransform(vp.transform, it.transform || [10, 0, 0, 10, 0, 0]);
          const h = it.height > 0 ? it.height : (Math.hypot(tx[2], tx[3]) || 10);
          const w = it.width > 0 ? it.width : 0;
          return { str: it.str, x: tx[4], y: tx[5] - h, w, h };
        });
      return { width: vp.width, height: vp.height, items };
    } finally {
      await task.destroy().catch(() => {});
    }
  };
  const extractLastTzScale = (rawStream) => {
    const matches = [...String(rawStream || '').matchAll(/([\d.]+)\s+Tz\b/g)];
    if (!matches.length) return 1;
    const pct = Number(matches.at(-1)[1]);
    return Number.isFinite(pct) && pct > 0 ? pct / 100 : 1;
  };
  const refFontDoc = await PDFDocument.create();
  const refHelvBold = await refFontDoc.embedFont(StandardFonts.HelveticaBold);

  cases.push(await runCase('export.label-substitution-safety', 'Wide Helvetica-Bold label >=6% substitution margin & narrow label right-edge containment (overlay & spread)', 10, [
    ['wide Helvetica-Bold label (80+ chars) reserves >=6% system-font substitution margin (tw <= (w - 4) * 0.94) in overlay and spread', 5, async () => {
      const blk = lblSafetyFx.wideLabelBlock;
      const sanitized = winAnsi(blk.tr).replace(/\s+/g, ' ').trim();
      const maxAllowedW = (blk.box.w - 4) * 0.94;
      const bad = [];
      for (const mode of ['overlay', 'spread']) {
        const out = await exportPdf(lblSafetyFx.uprightBytes, lblSafetyFx.widePageMap, { mode });
        const ops = await extractPdfPageOps(out, 0);
        const emittedSize = ops.fontSizes[0] || 0;
        const tzScale = extractLastTzScale(ops.raw);
        const afmW = emittedSize > 0 ? refHelvBold.widthOfTextAtSize(sanitized, emittedSize) * tzScale : Infinity;
        if (!(emittedSize > 0) || afmW > maxAllowedW + 0.05) {
          bad.push(`${mode}: afmW=${afmW.toFixed(2)}pt > 0.94*(w-4)=${maxAllowedW.toFixed(2)}pt (sz=${emittedSize},tz=${tzScale})`);
        }
        const parsed = await loadPdfJsViewportItems(out);
        const ox = mode === 'spread' ? lblSafetyFx.pageW : 0;
        const hits = parsed.items.filter((it) => it.x >= ox - 1);
        if (!hits.length) {
          bad.push(`${mode}: pdf.js recovered 0 label text items`);
        } else {
          const minX = Math.min(...hits.map((it) => it.x));
          const maxX = Math.max(...hits.map((it) => it.x + it.w));
          const renderedW = maxX - minX;
          if (renderedW > maxAllowedW + 0.5) {
            bad.push(`${mode}: pdf.js renderedW=${renderedW.toFixed(2)}pt > ${maxAllowedW.toFixed(2)}pt`);
          }
          if (maxX > ox + blk.box.x + blk.box.w - 1.5) {
            bad.push(`${mode}: rightEdge=${maxX.toFixed(2)} > boxRight-1.5=${(ox + blk.box.x + blk.box.w - 1.5).toFixed(2)}`);
          }
        }
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['narrow label (w=45pt, 15+ chars) never exceeds box.x + box.w in overlay or spread (upright & /Rotate 180)', 5, async () => {
      const blk = lblSafetyFx.narrowLabelBlock;
      const sanitized = winAnsi(blk.tr).replace(/\s+/g, ' ').trim();
      const bad = [];
      const variants = [
        ['upright-overlay', lblSafetyFx.uprightBytes, 'overlay', 0],
        ['upright-spread', lblSafetyFx.uprightBytes, 'spread', lblSafetyFx.pageW],
        ['rot180-overlay', lblSafetyFx.rot180Bytes, 'overlay', 0],
        ['rot180-spread', lblSafetyFx.rot180Bytes, 'spread', 595],
      ];
      for (const [label, srcBytes, mode, ox] of variants) {
        const out = await exportPdf(srcBytes, lblSafetyFx.narrowPageMap, { mode });
        const ops = await extractPdfPageOps(out, 0);
        const emittedSize = ops.fontSizes[0] || 0;
        const tzScale = extractLastTzScale(ops.raw);
        const afmW = emittedSize > 0 ? refHelvBold.widthOfTextAtSize(sanitized, emittedSize) * tzScale : Infinity;
        if (!(emittedSize > 0) || afmW > blk.box.w - 0.5) {
          bad.push(`${label}: afmW=${afmW.toFixed(2)}pt > box.w=${blk.box.w}pt (sz=${emittedSize},tz=${tzScale})`);
        }
        const parsed = await loadPdfJsViewportItems(out);
        const hits = parsed.items.filter((it) => it.x >= ox - 2);
        if (!hits.length) {
          bad.push(`${label}: pdf.js recovered 0 narrow label items`);
        } else {
          const minX = Math.min(...hits.map((it) => it.x));
          const maxX = Math.max(...hits.map((it) => it.x + it.w));
          const boxLeft = ox + blk.box.x;
          const boxRight = ox + blk.box.x + blk.box.w;
          if (minX < boxLeft - 0.5 || maxX > boxRight + 0.25) {
            bad.push(`${label}: [${minX.toFixed(2)}..${maxX.toFixed(2)}] exceeded [${boxLeft}..${boxRight}] (ov=${(maxX - boxRight).toFixed(2)}pt)`);
          }
        }
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
  ]));

  cases.push(await runCase('export.harfbuzz-complex-vector-export', 'HarfBuzz complex-script shaped vector PDF export (BiDi UAX #9, Type0 + /ActualText + TJ/Ts, pdf.js roundtrip & .notdef fallback)', 20, (() => {
    const cx = buildComplexShapedFixture();
    const parseTrueType = truetypeMod?.parseTrueType;
    const canUseVectorUnicodeFont = truetypeMod?.canUseVectorUnicodeFont;
    const resolveBaseDirection = truetypeMod?.resolveBaseDirection;
    const splitBidiRuns = truetypeMod?.splitBidiRuns;
    const reorderBidiVisualRuns = truetypeMod?.reorderBidiVisualRuns;
    const encodeActualTextHex = truetypeMod?.encodeActualTextHex;
    const sanitizeUnicodeForPdf = exportMod?.sanitizeUnicodeForPdf;

    const hasType0Font = async (pdfBytes) => {
      const d = await PDFDocument.load(pdfBytes);
      for (const [, obj] of d.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFDict) {
          const subtype = obj.lookup(PDFName.of('Subtype'));
          if (subtype === PDFName.of('Type0') || subtype === PDFName.of('CIDFontType2')) return true;
        }
      }
      return false;
    };

    const extractToUnicodeCmaps = async (pdfBytes) => {
      const d = await PDFDocument.load(pdfBytes);
      const streams = [];
      for (const [, obj] of d.context.enumerateIndirectObjects()) {
        if (obj instanceof PDFRawStream) {
          const hasFilter = !!obj.dict.lookup(PDFName.of('Filter'));
          try {
            const raw = hasFilter ? inflateSync(obj.contents) : obj.contents;
            const txt = Buffer.from(raw).toString('latin1');
            if (txt.includes('begincmap') && txt.includes('beginbfchar')) streams.push(txt);
          } catch {}
        }
      }
      return streams;
    };

    const hasNotdefGlyphHex = (rawStream) => {
      const tjArrays = rawStream.match(/\[[^\]]*\]\s*TJ\b/g) || [];
      for (const arr of tjArrays) {
        const hexes = arr.match(/<([0-9a-fA-F]+)>/g) || [];
        for (const h of hexes) {
          const inner = h.slice(1, -1);
          for (let i = 0; i + 3 < inner.length; i += 4) {
            if (inner.slice(i, i + 4) === '0000') return true;
          }
        }
      }
      return false;
    };

    let sharedOutBytes = null;
    let sharedSpreadBytes = null;
    let sharedOrigBytes = null;

    return [
      ['pure-JS BiDi UAX #9 (resolveBaseDirection, splitBidiRuns, reorderBidiVisualRuns, L4 mirroring & encodeActualTextHex)', 4, () => {
        if (
          typeof resolveBaseDirection !== 'function' ||
          typeof splitBidiRuns !== 'function' ||
          typeof reorderBidiVisualRuns !== 'function' ||
          typeof encodeActualTextHex !== 'function'
        ) {
          return { pass: false, detail: 'BiDi/ActualText exports missing from truetype.js' };
        }
        const bad = [];
        if (resolveBaseDirection(cx.arabicMixed) !== 'rtl') bad.push('arabicMixed baseDir!=rtl');
        if (resolveBaseDirection('Page 42 of PDF') !== 'ltr') bad.push('Latin baseDir!=ltr');
        const runs = splitBidiRuns(cx.arabicMixed, 'rtl');
        const joined = runs.map((r) => r.text).join('');
        if (joined !== cx.arabicMixed) bad.push(`splitBidiRuns lost chars: ${JSON.stringify(joined)}`);
        const visual = reorderBidiVisualRuns(runs, 'rtl');
        const visTexts = visual.map((r) => r.text);
        const expVis = ['PDF', ' من ', '42', 'الصفحة '];
        if (JSON.stringify(visTexts) !== JSON.stringify(expVis)) {
          bad.push(`visual BiDi order mismatch: got=${JSON.stringify(visTexts)} exp=${JSON.stringify(expVis)}`);
        }
        const mirRuns = splitBidiRuns(cx.arabicMirror, 'rtl');
        const mirroredJoined = mirRuns.map((r) => r.mirroredText).join('');
        if (!mirroredJoined.includes(')') || mirroredJoined === cx.arabicMirror) {
          bad.push(`L4 bracket mirroring failed: ${JSON.stringify(mirroredJoined)}`);
        }
        const zwnjHex = encodeActualTextHex(cx.persianZwnj);
        if (!zwnjHex.startsWith('FEFF') || !zwnjHex.includes('200C')) {
          bad.push(`encodeActualTextHex lost BOM or ZWNJ: ${zwnjHex}`);
        }
        const surrHex = encodeActualTextHex(cx.surrogateSample);
        if (!surrHex.startsWith('FEFF') || !surrHex.includes('D83DDCD6')) {
          bad.push(`encodeActualTextHex surrogate pair mismatch: ${surrHex}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['canUseVectorUnicodeFont keeps unshaped false backward-compat & enables complex scripts with { hasShaper: true }', 4, () => {
        if (typeof parseTrueType !== 'function' || typeof canUseVectorUnicodeFont !== 'function' || typeof sanitizeUnicodeForPdf !== 'function') {
          return { pass: false, detail: 'truetype/export shaper helpers missing' };
        }
        const parsed = parseTrueType(cx.ttfBytes);
        const bad = [];
        if (canUseVectorUnicodeFont(parsed, cx.arabicMixed) !== false) bad.push('unshaped Arabic falsely returned true');
        if (canUseVectorUnicodeFont(parsed, cx.devanagariMatra) !== false) bad.push('unshaped Devanagari falsely returned true');
        if (canUseVectorUnicodeFont(parsed, cx.arabicMixed, { hasShaper: true }) !== true) bad.push('shaped Arabic rejected');
        if (canUseVectorUnicodeFont(parsed, cx.devanagariMatra, { hasShaper: true }) !== true) bad.push('shaped Devanagari rejected');
        if (canUseVectorUnicodeFont(parsed, cx.persianZwnj, { hasShaper: true }) !== true) bad.push('shaped Persian ZWNJ rejected');
        if (canUseVectorUnicodeFont(parsed, 'مرحبا 未登録', { hasShaper: true }) !== false) bad.push('missing-glyph Arabic accepted');
        if (!sanitizeUnicodeForPdf(cx.persianZwnj, { preserveJoiners: true }).includes('\u200C')) {
          bad.push('sanitizeUnicodeForPdf({ preserveJoiners: true }) stripped ZWNJ');
        }
        if (sanitizeUnicodeForPdf(cx.persianZwnj).includes('\u200C')) {
          bad.push('default sanitizeUnicodeForPdf failed to strip ZWNJ');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['shaped exportPdf emits Type0 subset, /ActualText, TJ adjustments & GPOS Ts rise/reset for Arabic, Devanagari & Persian ZWNJ', 4, async () => {
        if (typeof encodeActualTextHex !== 'function') {
          return { pass: false, detail: 'encodeActualTextHex missing from truetype.js' };
        }
        const d = await PDFDocument.create();
        const f = await d.embedFont(StandardFonts.Helvetica);
        const p = d.addPage([595, 842]);
        p.drawText('Complex script source page', { x: 40, y: 790, size: 11, font: f });
        sharedOrigBytes = await d.save();

        let plateCalls = 0;
        const pm = new Map([[1, [
          { id: 1, kind: 'prose', box: { x: 40, y: 70, w: 340, h: 42 }, size: 12, tr: cx.arabicMixed, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 2, kind: 'prose', box: { x: 40, y: 130, w: 340, h: 42 }, size: 12, tr: cx.arabicLigature, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 3, kind: 'prose', box: { x: 40, y: 190, w: 340, h: 42 }, size: 12, tr: cx.devanagariMatra, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 4, kind: 'prose', box: { x: 40, y: 250, w: 340, h: 42 }, size: 12, tr: cx.persianZwnj, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
        ]]]);

        sharedOutBytes = await exportPdf(sharedOrigBytes, pm, {
          mode: 'overlay',
          targetLang: 'ar',
          customFontBytes: cx.ttfBytes,
          shaper: cx.shaper,
          renderUnicodeBlock: () => { plateCalls++; return makeSolidPng(8, 4, [245, 245, 245, 255]); },
        });
        sharedSpreadBytes = await exportPdf(sharedOrigBytes, pm, {
          mode: 'spread',
          targetLang: 'ar',
          customFontBytes: cx.ttfBytes,
          shaper: cx.shaper,
          renderUnicodeBlock: () => { plateCalls++; return makeSolidPng(8, 4, [245, 245, 245, 255]); },
        });

        const ops = await extractPdfPageOps(sharedOutBytes, 0);
        const type0Ok = await hasType0Font(sharedOutBytes);
        const cmaps = await extractToUnicodeCmaps(sharedOutBytes);
        const bad = [];
        if (plateCalls !== 0 || ops.imageDoOps !== 0) bad.push(`unexpected PNG fallback plates: calls=${plateCalls} imgDo=${ops.imageDoOps}`);
        if (!type0Ok) bad.push('missing embedded Type0/CIDFontType2 font');
        if (!/\]\s*TJ\b/.test(ops.raw)) bad.push('missing TJ adjusted text operator');
        if (!/(?:^|\s)[1-9][0-9.]*\s+Ts\b/.test(ops.raw) || !/(?:^|\s)0\s+Ts\b/.test(ops.raw)) {
          bad.push('missing GPOS non-zero Ts rise and 0 Ts reset');
        }
        for (const [name, sample] of [
          ['arabicMixed', cx.arabicMixed],
          ['arabicLigature', cx.arabicLigature],
          ['devanagariMatra', cx.devanagariMatra],
          ['persianZwnj', cx.persianZwnj],
        ]) {
          const hex = encodeActualTextHex(sample);
          if (!ops.raw.toUpperCase().includes(`/ACTUALTEXT <${hex}>`) && !ops.raw.toUpperCase().includes(`/ACTUALTEXT<${hex}>`)) {
            bad.push(`missing /ActualText for ${name}`);
          }
        }
        if (!cmaps.some((cm) => cm.toUpperCase().includes('<06440627>'))) {
          bad.push('ToUnicode CMap missing multi-codepoint Lam-Alef ligature <06440627>');
        }
        if (hasNotdefGlyphHex(ops.raw)) bad.push('emitted <0000> .notdef tofu in TJ stream');
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['vendor/pdf.js getTextContent() round-trips shaped "الصفحة 42 من PDF" in both overlay and spread modes', 4, async () => {
        if (!sharedOutBytes || !sharedSpreadBytes) {
          return { pass: false, detail: 'shaped export bytes not produced' };
        }
        const ovParsed = await loadPdfJsPageItems(sharedOutBytes);
        const spParsed = await loadPdfJsPageItems(sharedSpreadBytes);
        const ovText = ovParsed.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ');
        const spLeftText = spParsed.items.filter((it) => it.x < 594).map((it) => it.str).join(' ');
        const spRightText = spParsed.items.filter((it) => it.x >= 594).map((it) => it.str).join(' ').replace(/\s+/g, ' ');
        const bad = [];
        if (!ovText.includes(cx.arabicMixed)) {
          bad.push(`overlay pdf.js roundtrip missed "${cx.arabicMixed}" (got "${ovText.slice(0, 120)}")`);
        }
        if (!spLeftText.includes('Complex script source page')) {
          bad.push('spread left half missing original source text');
        }
        if (!spRightText.includes(cx.arabicMixed)) {
          bad.push(`spread right half missed "${cx.arabicMixed}" (got "${spRightText.slice(0, 120)}")`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['shaper .notdef (gid=0) & throwing shaper fall back cleanly to 2x PNG plates with 0 <0000> tofu', 4, async () => {
        if (!sharedOrigBytes) return { pass: false, detail: 'missing base PDF bytes' };
        const plateIds = [];
        const pmMixed = new Map([[1, [
          { id: 1, kind: 'prose', box: { x: 40, y: 70, w: 340, h: 42 }, size: 12, tr: cx.arabicMixed, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
          { id: 2, kind: 'prose', box: { x: 40, y: 130, w: 340, h: 42 }, size: 12, tr: cx.notdefText, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
        ]]]);
        const outNotdef = await exportPdf(sharedOrigBytes, pmMixed, {
          mode: 'overlay',
          targetLang: 'ar',
          customFontBytes: cx.ttfBytes,
          shaper: cx.shaper,
          renderUnicodeBlock: (b) => { plateIds.push(b.id); return makeSolidPng(10, 6, [245, 245, 245, 255]); },
        });
        const opsNotdef = await extractPdfPageOps(outNotdef, 0);
        const parsedNotdef = await loadPdfJsPageItems(outNotdef);
        const txtNotdef = parsedNotdef.items.map((it) => it.str).join(' ').replace(/\s+/g, ' ');

        let errPlates = 0;
        const outThrow = await exportPdf(sharedOrigBytes, new Map([[1, [
          { id: 9, kind: 'prose', box: { x: 40, y: 70, w: 340, h: 42 }, size: 12, tr: cx.arabicMixed, bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true } },
        ]]]), {
          mode: 'overlay',
          targetLang: 'ar',
          customFontBytes: cx.ttfBytes,
          shaper: { shapeRun() { throw new Error('simulated shaper error'); } },
          renderUnicodeBlock: () => { errPlates++; return null; },
        });
        const opsThrow = await extractPdfPageOps(outThrow, 0);

        const bad = [];
        if (plateIds.join(',') !== '2' || opsNotdef.imageDoOps !== 1) {
          bad.push(`expected only .notdef block 2 as PNG plate: plateIds=[${plateIds.join(',')}] imgDo=${opsNotdef.imageDoOps}`);
        }
        if (hasNotdefGlyphHex(opsNotdef.raw)) bad.push('.notdef fallback leaked <0000> into TJ stream');
        if (!txtNotdef.includes(cx.arabicMixed)) bad.push(`sibling shaped block lost during .notdef fallback: "${txtNotdef}"`);
        if (errPlates !== 1 || opsThrow.fillCount !== 0 || opsThrow.imageDoOps !== 0) {
          bad.push(`throwing shaper null-plate fallback leaked covers: plates=${errPlates} fills=${opsThrow.fillCount} imgDo=${opsThrow.imageDoOps}`);
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  return cases;
}

async function evalState() {
  const cases = [];
  const stateMod = await import('../state.js').catch(() => null);
  const computeDocId = stateMod?.computeDocId;
  const createReaderState = stateMod?.createReaderState;
  const transition = stateMod?.transition;
  const canLoadDoc = stateMod?.canLoadDoc;
  const canStartExport = stateMod?.canStartExport;
  const canStartBatch = stateMod?.canStartBatch;
  const isNavCurrent = stateMod?.isNavCurrent;
  const createPageCache = stateMod?.createPageCache;
  const createBlockOverrides = stateMod?.createBlockOverrides;
  const overrideKey = stateMod?.overrideKey;
  const applyBlockOverride = stateMod?.applyBlockOverride;
  const applyOverridesToBlocks = stateMod?.applyOverridesToBlocks;
  const countOverrides = stateMod?.countOverrides;
  const ALLOWED_ZOOM_MODES = stateMod?.ALLOWED_ZOOM_MODES;
  const resolveInitialPage = stateMod?.resolveInitialPage;
  const resolveInitialView = stateMod?.resolveInitialView;
  const searchDocumentPages = stateMod?.searchDocumentPages;
  const createAppLifecycleState = stateMod?.createAppLifecycleState;
  const appTransition = stateMod?.appTransition;
  const assertAppLifecycleInvariants = stateMod?.assertAppLifecycleInvariants;
  const canCommitExtract = stateMod?.canCommitExtract;
  const canCommitOutline = stateMod?.canCommitOutline;
  const shouldAbortPageOp = stateMod?.shouldAbortPageOp;
  const shouldKeepWorkerOnCancel = stateMod?.shouldKeepWorkerOnCancel;
  const canMutateConfig = stateMod?.canMutateConfig;
  const activeCancelAction = stateMod?.activeCancelAction;

  const missingStateMsg = 'state.js not implemented yet';
  const missingCacheMsg = 'createPageCache not exported from state.js';
  const missingOverridesMsg = 'block-override exports missing from state.js';
  const missingP10StateMsg = 'Phase 10 resume/search exports missing from state.js';
  const missingLifecycleMsg = 'appLifecycle exports missing from state.js';
  const HEX64_RE = /^[0-9a-f]{64}$/;

  const freezeStep = (st, ev) => transition(Object.freeze({ ...st }), ev);

  cases.push(await runCase('state.content-addressed-doc-id', 'Content-addressed SHA-256 docId over length + head/mid/tail slices', 14, [
    ['computeDocId returns sync deterministic 64-char hex SHA-256 across Uint8Array, ArrayBuffer, subviews & empty input', 5, () => {
      if (typeof computeDocId !== 'function') return { pass: false, detail: missingStateMsg };
      const buf = new Uint8Array(4096);
      for (let i = 0; i < buf.length; i++) buf[i] = (i * 31 + 7) & 0xff;
      const padded = new Uint8Array(4096 + 37);
      padded.fill(0xaa);
      padded.set(buf, 17);
      const subview = new Uint8Array(padded.buffer, 17, 4096);

      const id1 = computeDocId(buf);
      const id2 = computeDocId(buf.buffer);
      const id3 = computeDocId(subview);
      const idRepeat = computeDocId(buf);

      const empty1 = computeDocId(new Uint8Array(0));
      const empty2 = computeDocId(new ArrayBuffer(0));
      const oneZero = computeDocId(new Uint8Array([0]));

      const ok = typeof id1 === 'string' &&
        HEX64_RE.test(id1) &&
        id1 === id2 && id2 === id3 && id3 === idRepeat &&
        HEX64_RE.test(empty1) && empty1 === empty2 && empty1 !== oneZero;
      return {
        pass: ok,
        detail: ok ? '' : `id1=${String(id1).slice(0, 20)} match=${id1 === id2 && id2 === id3} emptyMatch=${empty1 === empty2}`,
      };
    }],
    ['computeDocId incorporates byteLength so equal-content different-size buffers never collide', 4, () => {
      if (typeof computeDocId !== 'function') return { pass: false, detail: missingStateMsg };
      const a = computeDocId(new Uint8Array(65536));
      const b = computeDocId(new Uint8Array(65537));
      const c = computeDocId(new Uint8Array(131072));
      const ok = HEX64_RE.test(a) && HEX64_RE.test(b) && HEX64_RE.test(c) && a !== b && b !== c && a !== c;
      return { pass: ok, detail: ok ? '' : `collision across lengths: a=${a.slice(0, 12)} b=${b.slice(0, 12)} c=${c.slice(0, 12)}` };
    }],
    ['computeDocId detects single-byte edits across head, centered middle & tail 16KB slices of large buffers', 5, () => {
      if (typeof computeDocId !== 'function') return { pass: false, detail: missingStateMsg };
      const len = 131072;
      const baseBytes = new Uint8Array(len);
      for (let i = 0; i < len; i++) baseBytes[i] = ((i * 17) ^ (i >>> 5)) & 0xff;
      const baseId = computeDocId(baseBytes);
      const mid = Math.floor(len / 2);
      const offsets = [0, 8192, 16383, mid - 100, mid, mid + 100, len - 16384, len - 4096, len - 1];
      const seen = new Set([baseId]);
      const missed = [];
      for (const off of offsets) {
        const copy = baseBytes.slice();
        copy[off] ^= 0x01;
        const mutId = computeDocId(copy);
        if (!HEX64_RE.test(mutId) || seen.has(mutId)) missed.push(off);
        seen.add(mutId);
      }
      const small = new Uint8Array(1024);
      const smallBase = computeDocId(small);
      for (const off of [0, 512, 1023]) {
        const c = small.slice();
        c[off] ^= 0x80;
        if (computeDocId(c) === smallBase) missed.push(`small:${off}`);
      }
      return { pass: missed.length === 0, detail: missed.length ? `undetected edits at offsets: ${missed.join(',')}` : '' };
    }],
  ]));

  cases.push(await runCase('state.reader-transitions-and-guards', 'Pure reader state transitions, clamping & batch/export exclusion guards', 15, [
    ['createReaderState returns exact initial shape and pure guards match initial & loaded states', 4, () => {
      if (typeof createReaderState !== 'function' || typeof transition !== 'function' ||
        typeof canLoadDoc !== 'function' || typeof canStartExport !== 'function' ||
        typeof canStartBatch !== 'function' || typeof isNavCurrent !== 'function') {
        return { pass: false, detail: missingStateMsg };
      }
      const s0 = createReaderState();
      const s0b = createReaderState();
      const expected = {
        docId: null, totalPages: 0, currentPage: 1, navSeq: 0,
        translating: false, activeTranslateNavSeq: null,
        batchRunning: false, exporting: false, prefetchingPage: null, pageVersion: 0,
      };
      const keysMatch = Object.keys(expected).every((k) => s0[k] === expected[k]) && s0 !== s0b;
      const g0 = canLoadDoc(s0) === true && canStartBatch(s0) === false && canStartExport(s0) === false &&
        isNavCurrent(s0, 0) === true && isNavCurrent(s0, 1) === false;

      const s1 = freezeStep(s0, { type: 'LOAD_DOC', docId: 'doc-a', totalPages: 12, startPage: 3 });
      const loadedOk = s1.docId === 'doc-a' && s1.totalPages === 12 && s1.currentPage === 3 &&
        s1.navSeq > s0.navSeq && !s1.translating && s1.activeTranslateNavSeq === null &&
        canLoadDoc(s1) === true && canStartBatch(s1) === true && canStartExport(s1) === true &&
        isNavCurrent(s1, s1.navSeq) === true && isNavCurrent(s1, s0.navSeq) === false;

      return { pass: keysMatch && g0 && loadedOk, detail: (keysMatch && g0 && loadedOk) ? '' : `keys=${keysMatch} g0=${g0} loaded=${loadedOk}` };
    }],
    ['NAVIGATE clamps page bounds, bumps navSeq, clears active translate/prefetch & never mutates input', 4, () => {
      if (typeof createReaderState !== 'function' || typeof transition !== 'function') {
        return { pass: false, detail: missingStateMsg };
      }
      const s0 = createReaderState();
      const navEmpty = freezeStep(s0, { type: 'NAVIGATE', page: 5 });
      let s = freezeStep(s0, { type: 'LOAD_DOC', docId: 'doc-1', totalPages: 10, startPage: 2 });
      s = freezeStep(s, { type: 'START_TRANSLATE', navSeq: s.navSeq });
      s = freezeStep(s, { type: 'START_PREFETCH', page: 3, navSeq: s.navSeq });
      const prevSeq = s.navSeq;
      const sHigh = freezeStep(s, { type: 'NAVIGATE', page: 999 });
      const sLow = freezeStep(sHigh, { type: 'NAVIGATE', page: -4 });

      const ok = navEmpty.docId === null && navEmpty.currentPage === 1 &&
        s.translating === true && s.prefetchingPage === 3 &&
        sHigh.currentPage === 10 && sHigh.navSeq === prevSeq + 1 &&
        sHigh.translating === false && sHigh.activeTranslateNavSeq === null && sHigh.prefetchingPage === null &&
        sLow.currentPage === 1 && sLow.navSeq === prevSeq + 2;
      return {
        pass: ok,
        detail: ok ? '' : `sHigh=(p=${sHigh.currentPage},seq=${sHigh.navSeq},tr=${sHigh.translating},pf=${sHigh.prefetchingPage}) sLow=(p=${sLow.currentPage})`,
      };
    }],
    ['batchRunning and exporting enforce strict mutual exclusion and block LOAD_DOC', 4, () => {
      if (typeof createReaderState !== 'function' || typeof transition !== 'function' ||
        typeof canLoadDoc !== 'function' || typeof canStartExport !== 'function' || typeof canStartBatch !== 'function') {
        return { pass: false, detail: missingStateMsg };
      }
      const loaded = freezeStep(createReaderState(), { type: 'LOAD_DOC', docId: 'doc-a', totalPages: 8 });
      const inBatch = freezeStep(loaded, { type: 'START_BATCH' });
      const blockedLoad1 = freezeStep(inBatch, { type: 'LOAD_DOC', docId: 'doc-b', totalPages: 4 });
      const blockedExport = freezeStep(inBatch, { type: 'START_EXPORT' });
      const afterCancelBatch = freezeStep(inBatch, { type: 'CANCEL_BATCH' });

      const inBatch2 = freezeStep(afterCancelBatch, { type: 'START_BATCH' });
      const afterFinishBatch = freezeStep(inBatch2, { type: 'FINISH_BATCH' });

      const inExport = freezeStep(afterFinishBatch, { type: 'START_EXPORT' });
      const blockedLoad2 = freezeStep(inExport, { type: 'LOAD_DOC', docId: 'doc-c', totalPages: 2 });
      const blockedBatch = freezeStep(inExport, { type: 'START_BATCH' });
      const afterFinishExport = freezeStep(inExport, { type: 'FINISH_EXPORT' });

      const ok = inBatch.batchRunning === true && inBatch.exporting === false &&
        !canLoadDoc(inBatch) && !canStartBatch(inBatch) && !canStartExport(inBatch) &&
        blockedLoad1.docId === 'doc-a' && blockedLoad1.batchRunning === true &&
        blockedExport.exporting === false && blockedExport.batchRunning === true &&
        afterCancelBatch.batchRunning === false && canLoadDoc(afterCancelBatch) &&
        afterFinishBatch.batchRunning === false &&
        inExport.exporting === true && inExport.batchRunning === false &&
        !canLoadDoc(inExport) && !canStartBatch(inExport) && !canStartExport(inExport) &&
        blockedLoad2.docId === 'doc-a' && blockedLoad2.exporting === true &&
        blockedBatch.batchRunning === false && blockedBatch.exporting === true &&
        afterFinishExport.exporting === false && canStartBatch(afterFinishExport) && canStartExport(afterFinishExport);
      return { pass: ok, detail: ok ? '' : 'batch/export mutual exclusion or LOAD_DOC block failed' };
    }],
    ['CANCEL_ACTIVE and INVALIDATE_TRANSLATIONS bump navSeq, clear translate/prefetch & bump pageVersion', 3, () => {
      if (typeof createReaderState !== 'function' || typeof transition !== 'function') {
        return { pass: false, detail: missingStateMsg };
      }
      let s = freezeStep(createReaderState(), { type: 'LOAD_DOC', docId: 'doc-1', totalPages: 5 });
      s = freezeStep(s, { type: 'START_TRANSLATE', navSeq: s.navSeq });
      s = freezeStep(s, { type: 'START_PREFETCH', page: 2, navSeq: s.navSeq });
      const seqBeforeCancel = s.navSeq;
      const sCancel = freezeStep(s, { type: 'CANCEL_ACTIVE' });

      let s2 = freezeStep(sCancel, { type: 'START_TRANSLATE', navSeq: sCancel.navSeq });
      s2 = freezeStep(s2, { type: 'START_PREFETCH', page: 3, navSeq: s2.navSeq });
      const seqBeforeInv = s2.navSeq;
      const pvBeforeInv = s2.pageVersion;
      const sInv = freezeStep(s2, { type: 'INVALIDATE_TRANSLATIONS' });

      const ok = sCancel.navSeq === seqBeforeCancel + 1 &&
        sCancel.translating === false && sCancel.activeTranslateNavSeq === null && sCancel.prefetchingPage === null &&
        sInv.navSeq === seqBeforeInv + 1 && sInv.pageVersion === pvBeforeInv + 1 &&
        sInv.translating === false && sInv.activeTranslateNavSeq === null && sInv.prefetchingPage === null;
      return {
        pass: ok,
        detail: ok ? '' : `cancel=(seq=${sCancel.navSeq}/${seqBeforeCancel + 1},tr=${sCancel.translating}) inv=(seq=${sInv.navSeq},pv=${sInv.pageVersion}/${pvBeforeInv + 1})`,
      };
    }],
  ]));

  cases.push(await runCase('state.stale-nav-and-race-resistance', 'Stale navSeq rejection & adversarial interleaved event invariants', 13, [
    ['stale navSeq START_TRANSLATE and FINISH_TRANSLATE events are strictly ignored', 5, () => {
      if (typeof createReaderState !== 'function' || typeof transition !== 'function') {
        return { pass: false, detail: missingStateMsg };
      }
      const s1 = freezeStep(createReaderState(), { type: 'LOAD_DOC', docId: 'doc-1', totalPages: 6 });
      const oldSeq = s1.navSeq;
      const s2 = freezeStep(s1, { type: 'NAVIGATE', page: 2 });
      const curSeq = s2.navSeq;

      const afterStaleStart = freezeStep(s2, { type: 'START_TRANSLATE', navSeq: oldSeq });
      const afterValidStart = freezeStep(afterStaleStart, { type: 'START_TRANSLATE', navSeq: curSeq });
      const afterStaleFinish = freezeStep(afterValidStart, { type: 'FINISH_TRANSLATE', navSeq: oldSeq });
      const afterValidFinish = freezeStep(afterStaleFinish, { type: 'FINISH_TRANSLATE', navSeq: curSeq });

      const ok = afterStaleStart.translating === false && afterStaleStart.activeTranslateNavSeq === null &&
        afterValidStart.translating === true && afterValidStart.activeTranslateNavSeq === curSeq &&
        afterStaleFinish.translating === true && afterStaleFinish.activeTranslateNavSeq === curSeq &&
        afterValidFinish.translating === false && afterValidFinish.activeTranslateNavSeq === null;
      return {
        pass: ok,
        detail: ok ? '' : `staleStart=${afterStaleStart.translating} validStart=${afterValidStart.translating} staleFin=${afterStaleFinish.translating} validFin=${afterValidFinish.translating}`,
      };
    }],
    ['stale navSeq START_PREFETCH is ignored and FINISH_PREFETCH clears prefetch state cleanly', 4, () => {
      if (typeof createReaderState !== 'function' || typeof transition !== 'function') {
        return { pass: false, detail: missingStateMsg };
      }
      const s1 = freezeStep(createReaderState(), { type: 'LOAD_DOC', docId: 'doc-1', totalPages: 6 });
      const oldSeq = s1.navSeq;
      const s2 = freezeStep(s1, { type: 'NAVIGATE', page: 3 });
      const curSeq = s2.navSeq;

      const afterStalePrefetch = freezeStep(s2, { type: 'START_PREFETCH', page: 4, navSeq: oldSeq });
      const afterValidPrefetch = freezeStep(afterStalePrefetch, { type: 'START_PREFETCH', page: 4, navSeq: curSeq });
      const afterStaleFinish = freezeStep(afterValidPrefetch, { type: 'FINISH_PREFETCH', navSeq: oldSeq, page: 4 });
      const afterValidFinish = freezeStep(afterStaleFinish, { type: 'FINISH_PREFETCH', navSeq: curSeq, page: 4 });

      const ok = afterStalePrefetch.prefetchingPage === null &&
        afterValidPrefetch.prefetchingPage === 4 &&
        afterStaleFinish.prefetchingPage === 4 &&
        afterValidFinish.prefetchingPage === null;
      return {
        pass: ok,
        detail: ok ? '' : `staleStart=${afterStalePrefetch.prefetchingPage} validStart=${afterValidPrefetch.prefetchingPage} staleFin=${afterStaleFinish.prefetchingPage} validFin=${afterValidFinish.prefetchingPage}`,
      };
    }],
    ['unknown events and adversarial 24-step interleaved trace preserve all safety invariants', 4, () => {
      if (typeof createReaderState !== 'function' || typeof transition !== 'function') {
        return { pass: false, detail: missingStateMsg };
      }
      let s = createReaderState();
      const noop = freezeStep(s, { type: 'UNKNOWN_FUTURE_EVENT' });
      if (noop.navSeq !== 0 || noop.docId !== null) {
        return { pass: false, detail: 'unknown event corrupted initial state' };
      }
      const trace = [
        { type: 'START_BATCH' },
        { type: 'START_EXPORT' },
        { type: 'LOAD_DOC', docId: 'd1', totalPages: 15, startPage: 2 },
        (st) => ({ type: 'START_TRANSLATE', navSeq: st.navSeq }),
        (st) => ({ type: 'START_PREFETCH', page: 3, navSeq: st.navSeq }),
        { type: 'NAVIGATE', page: 5 },
        (st) => ({ type: 'FINISH_TRANSLATE', navSeq: st.navSeq - 1 }),
        (st) => ({ type: 'START_TRANSLATE', navSeq: st.navSeq }),
        { type: 'CANCEL_ACTIVE' },
        (st) => ({ type: 'START_PREFETCH', page: 6, navSeq: st.navSeq - 1 }),
        { type: 'START_BATCH' },
        { type: 'LOAD_DOC', docId: 'd2', totalPages: 4 },
        { type: 'START_EXPORT' },
        { type: 'CANCEL_BATCH' },
        { type: 'START_EXPORT' },
        { type: 'START_BATCH' },
        { type: 'LOAD_DOC', docId: 'd2', totalPages: 4 },
        { type: 'FINISH_EXPORT' },
        { type: 'INVALIDATE_TRANSLATIONS' },
        { type: 'LOAD_DOC', docId: 'd2', totalPages: 4, startPage: 99 },
        (st) => ({ type: 'START_TRANSLATE', navSeq: st.navSeq }),
        (st) => ({ type: 'FINISH_TRANSLATE', navSeq: st.navSeq }),
        { type: 'NAVIGATE', page: 0 },
        { type: 'UNKNOWN_EVENT' },
      ];
      for (let i = 0; i < trace.length; i++) {
        const ev = typeof trace[i] === 'function' ? trace[i](s) : trace[i];
        const next = freezeStep(s, ev);
        if (next.batchRunning && next.exporting) {
          return { pass: false, detail: `step ${i}: batchRunning && exporting both true` };
        }
        if (next.navSeq < s.navSeq || next.pageVersion < s.pageVersion) {
          return { pass: false, detail: `step ${i}: non-monotonic navSeq/pageVersion` };
        }
        if (next.docId && (next.currentPage < 1 || next.currentPage > next.totalPages)) {
          return { pass: false, detail: `step ${i}: currentPage ${next.currentPage} out of [1..${next.totalPages}]` };
        }
        if (!next.translating && next.activeTranslateNavSeq !== null) {
          return { pass: false, detail: `step ${i}: activeTranslateNavSeq non-null while translating=false` };
        }
        s = next;
      }
      const ok = s.docId === 'd2' && s.totalPages === 4 && s.currentPage === 1 && !s.batchRunning && !s.exporting && !s.translating;
      return { pass: ok, detail: ok ? '' : `final state mismatch: ${JSON.stringify(s)}` };
    }],
  ]));

  cases.push(await runCase('state.bounded-lru-page-cache', 'Bounded LRU page cache (500-page stream, touch-on-get, pin/unpin & stats)', 15, [
    ['500-page batch & reading simulation enforces size() <= 24 at every step with exact evictions & stats()', 4, () => {
      if (typeof createPageCache !== 'function') return { pass: false, detail: missingCacheMsg };
      const evicted = [];
      const cache = createPageCache(24, { onEvict: (k, v) => evicted.push([k, v]) });

      for (let p = 1; p <= 500; p++) {
        cache.set(p, { page: p, blocks: [p] });
        const sz = cache.size();
        const expSz = Math.min(p, 24);
        if (sz > 24 || sz !== expSz || !cache.has(p)) {
          return { pass: false, detail: `step p=${p}: size=${sz} (exp ${expSz}) has=${cache.has(p)}` };
        }
      }

      if (evicted.length !== 476) {
        return { pass: false, detail: `after 500 pages: evicted=${evicted.length} (exp 476)` };
      }
      for (let i = 0; i < 476; i++) {
        const [k, v] = evicted[i];
        if (k !== i + 1 || v?.page !== i + 1) {
          return { pass: false, detail: `evicted[${i}]=(${k},${v?.page}) expected (${i + 1},${i + 1})` };
        }
      }
      const retained = new Set(Array.from(cache.keys()));
      if (retained.size !== 24) {
        return { pass: false, detail: `retained keys count=${retained.size} (exp 24)` };
      }
      for (let p = 477; p <= 500; p++) {
        if (!retained.has(p) || !cache.has(p)) return { pass: false, detail: `missing retained page ${p}` };
      }
      const st1 = cache.stats();
      if (st1.size !== 24 || st1.maxEntries !== 24 || st1.hits !== 0 || st1.misses !== 0 || st1.evictions !== 476) {
        return { pass: false, detail: `stats after stream=${JSON.stringify(st1)}` };
      }

      const hit477 = cache.get(477);
      const miss10 = cache.get(10);
      const miss476 = cache.get(476);
      cache.set(501, { page: 501, blocks: [501] });
      const st2 = cache.stats();
      const ok = hit477?.page === 477 &&
        miss10 === undefined &&
        miss476 === undefined &&
        cache.size() === 24 &&
        cache.has(477) === true &&
        cache.has(478) === false &&
        cache.has(501) === true &&
        evicted.length === 477 &&
        evicted[476][0] === 478 &&
        evicted[476][1]?.page === 478 &&
        st2.size === 24 && st2.maxEntries === 24 && st2.hits === 1 && st2.misses === 2 && st2.evictions === 477;
      return {
        pass: ok,
        detail: ok ? '' : `post-revisit has477=${cache.has(477)} has478=${cache.has(478)} lastEvict=${evicted[476]?.[0]} stats=${JSON.stringify(st2)}`,
      };
    }],
    ['LRU touch-on-get and update-in-place preserve exact recency order without spurious evictions', 4, () => {
      if (typeof createPageCache !== 'function') return { pass: false, detail: missingCacheMsg };
      const evicted = [];
      const cache = createPageCache(4, { onEvict: (k, v) => evicted.push([k, v]) });
      cache.set(1, 'v1');
      cache.set(2, 'v2');
      cache.set(3, 'v3');
      cache.set(4, 'v4');
      const g1 = cache.get(1);
      const g2 = cache.get(2);
      cache.set(3, 'v3-updated');
      const evAfterUpdate = evicted.length;
      const szAfterUpdate = cache.size();
      cache.set(5, 'v5');
      cache.set(6, 'v6');
      const g3 = cache.get(3);
      const st = cache.stats();
      const evKeys = evicted.map(([k]) => k).join(',');
      const ok = g1 === 'v1' && g2 === 'v2' && g3 === 'v3-updated' &&
        evAfterUpdate === 0 && szAfterUpdate === 4 &&
        evKeys === '4,1' &&
        !cache.has(4) && !cache.has(1) &&
        cache.has(2) && cache.has(3) && cache.has(5) && cache.has(6) &&
        st.size === 4 && st.maxEntries === 4 && st.hits === 3 && st.misses === 0 && st.evictions === 2;
      return {
        pass: ok,
        detail: ok ? '' : `evAfterUpdate=${evAfterUpdate} evKeys=[${evKeys}] g3=${g3} stats=${JSON.stringify(st)}`,
      };
    }],
    ['pin/unpin protects active reader page across 50-page batch and falls back cleanly when all keys are pinned', 4, () => {
      if (typeof createPageCache !== 'function') return { pass: false, detail: missingCacheMsg };
      const evicted = [];
      const cache = createPageCache(5, { onEvict: (k, v) => evicted.push([k, v]) });
      for (let p = 1; p <= 5; p++) cache.set(p, `page-${p}`);
      cache.pin(1);
      for (let p = 6; p <= 55; p++) {
        cache.set(p, `page-${p}`);
        if (cache.size() > 5 || !cache.has(1)) {
          return { pass: false, detail: `pinned page 1 violated at p=${p}: size=${cache.size()} has1=${cache.has(1)}` };
        }
      }
      const p1Val = cache.get(1);
      const p1EvictedEarly = evicted.some(([k]) => k === 1);
      if (p1Val !== 'page-1' || p1EvictedEarly || evicted.length !== 50 || cache.stats().evictions !== 50) {
        return { pass: false, detail: `pin hold failed: val=${p1Val} evictedEarly=${p1EvictedEarly} evLen=${evicted.length} stats=${JSON.stringify(cache.stats())}` };
      }
      cache.unpin(1);
      for (let p = 56; p <= 60; p++) cache.set(p, `page-${p}`);
      if (cache.has(1) || cache.size() !== 5 || !evicted.some(([k]) => k === 1)) {
        return { pass: false, detail: `unpin did not release page 1: has1=${cache.has(1)} size=${cache.size()}` };
      }

      const evAll = [];
      const cAll = createPageCache(3, { onEvict: (k, v) => evAll.push([k, v]) });
      cAll.set(1, 'a');
      cAll.set(2, 'b');
      cAll.set(3, 'c');
      cAll.pin(1);
      cAll.pin(2);
      cAll.pin(3);
      cAll.set(4, 'd');
      const stAll = cAll.stats();
      const allOk = cAll.size() === 3 &&
        cAll.has(4) === true &&
        cAll.has(1) === false &&
        cAll.has(2) === true &&
        cAll.has(3) === true &&
        evAll.length === 1 && evAll[0][0] === 1 && evAll[0][1] === 'a' &&
        stAll.size === 3 && stAll.evictions === 1;
      return {
        pass: allOk,
        detail: allOk ? '' : `all-pinned fallback failed: size=${cAll.size()} keys=${JSON.stringify(Array.from(cAll.keys()))} evAll=${JSON.stringify(evAll)}`,
      };
    }],
    ['clamps maxEntries >= 1, defaults to 24, and supports delete/clear/keys cleanly without spurious evictions', 3, () => {
      if (typeof createPageCache !== 'function') return { pass: false, detail: missingCacheMsg };
      const def = createPageCache();
      if (def.stats().maxEntries !== 24 || def.size() !== 0 || Array.from(def.keys()).length !== 0) {
        return { pass: false, detail: `default cache stats=${JSON.stringify(def.stats())}` };
      }

      for (const badCap of [0, -10]) {
        const clamped = createPageCache(badCap);
        clamped.set(1, 'one');
        clamped.set(2, 'two');
        if (clamped.stats().maxEntries !== 1 || clamped.size() !== 1 || clamped.has(1) || !clamped.has(2)) {
          return { pass: false, detail: `cap=${badCap} clamp failed: stats=${JSON.stringify(clamped.stats())}` };
        }
      }

      const ev = [];
      const c = createPageCache(4, { onEvict: (k, v) => ev.push([k, v]) });
      c.set('a', 1);
      c.set('b', 2);
      c.set('c', 3);
      c.delete('a');
      c.delete('missing');
      const afterDelOk = !c.has('a') && c.has('b') && c.has('c') && c.size() === 2;
      c.clear();
      const afterClearOk = c.size() === 0 && !c.has('b') && !c.has('c') && Array.from(c.keys()).length === 0;
      c.set('x', 99);
      const reuseOk = c.get('x') === 99 && c.size() === 1;
      const st = c.stats();
      const ok = afterDelOk && afterClearOk && reuseOk && ev.length === 0 && st.evictions === 0 && st.size === 1;
      return {
        pass: ok,
        detail: ok ? '' : `del=${afterDelOk} clear=${afterClearOk} reuse=${reuseOk} ev=${ev.length} stats=${JSON.stringify(st)}`,
      };
    }],
  ]));

  const freezeOv = (ov) => {
    if (!ov || typeof ov !== 'object') return ov;
    if (ov.edited && typeof ov.edited === 'object') Object.freeze(ov.edited);
    if (ov.hidden && typeof ov.hidden === 'object') Object.freeze(ov.hidden);
    return Object.freeze(ov);
  };
  cases.push(await runCase('state.block-overrides', 'Pure immutable block edit/hide overrides, shallow-clone application & doc/page counts', 14, [
    ['createBlockOverrides & overrideKey return fresh JSON-serializable shape and exact page:block keys', 4, () => {
      if (typeof createBlockOverrides !== 'function' || typeof overrideKey !== 'function') {
        return { pass: false, detail: missingOverridesMsg };
      }
      const o1 = createBlockOverrides();
      const o2 = createBlockOverrides();
      const shapeOk = o1 && o2 && o1 !== o2 && o1.edited !== o2.edited && o1.hidden !== o2.hidden &&
        JSON.stringify(o1) === '{"edited":{},"hidden":{}}' &&
        JSON.stringify(o2) === '{"edited":{},"hidden":{}}';
      const keysOk = overrideKey(1, 0) === '1:0' &&
        overrideKey(12, 7) === '12:7' &&
        overrideKey(3, 'blk-a') === '3:blk-a';
      return {
        pass: Boolean(shapeOk && keysOk),
        detail: (shapeOk && keysOk) ? '' : `shapeOk=${shapeOk} keys=[${overrideKey(1, 0)},${overrideKey(12, 7)},${overrideKey(3, 'blk-a')}]`,
      };
    }],
    ['applyBlockOverride enforces strict immutability, trimming, whitespace/null clear & hide/unhide semantics', 4, () => {
      if (typeof createBlockOverrides !== 'function' || typeof applyBlockOverride !== 'function') {
        return { pass: false, detail: missingOverridesMsg };
      }
      const bad = [];
      let ov = freezeOv(createBlockOverrides());
      const s1 = freezeOv(applyBlockOverride(ov, 1, 0, { text: '  Custom translation text  ' }));
      if (s1 === ov || s1.edited['1:0'] !== 'Custom translation text' || Object.keys(s1.hidden).length !== 0) {
        bad.push(`trim edit wrong: ${JSON.stringify(s1)}`);
      }
      if ('1:0' in ov.edited) bad.push('mutated initial overrides');
      const s2 = freezeOv(applyBlockOverride(s1, 1, 0, { hidden: true }));
      if (s2.edited['1:0'] !== 'Custom translation text' || s2.hidden['1:0'] !== true) {
        bad.push(`partial hidden dropped edit: ${JSON.stringify(s2)}`);
      }
      const s3 = freezeOv(applyBlockOverride(s2, 1, 0, { text: '   \t\n  ' }));
      if ('1:0' in s3.edited || s3.hidden['1:0'] !== true) {
        bad.push(`whitespace clear failed: ${JSON.stringify(s3)}`);
      }
      const s4a = freezeOv(applyBlockOverride(s3, 1, 0, { text: 'Restored edit' }));
      const s4b = freezeOv(applyBlockOverride(s4a, 1, 0, { text: null }));
      const s4c = freezeOv(applyBlockOverride(s4b, 1, 0, { hidden: false }));
      if ('1:0' in s4b.edited || '1:0' in s4c.hidden) {
        bad.push(`null/unhide delete failed: s4b=${JSON.stringify(s4b)} s4c=${JSON.stringify(s4c)}`);
      }
      const s5 = freezeOv(applyBlockOverride(s4c, 2, 3, { text: '  Both at once ', hidden: true }));
      const s6 = freezeOv(applyBlockOverride(s5, 2, 3, { text: '' }));
      const fromNull = applyBlockOverride(null, 1, 2, { text: 'Safe' });
      const rt = JSON.parse(JSON.stringify(s5));
      if (s5.edited['2:3'] !== 'Both at once' || s5.hidden['2:3'] !== true ||
        '2:3' in s6.edited || s6.hidden['2:3'] !== true ||
        fromNull?.edited?.['1:2'] !== 'Safe' || rt.edited['2:3'] !== 'Both at once') {
        bad.push('combined/empty/null/JSON roundtrip failed');
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['applyOverridesToBlocks shallow-clones non-mutatingly, applies userEdited/hidden & omits unset flags', 3, () => {
      if (typeof createBlockOverrides !== 'function' || typeof applyBlockOverride !== 'function' ||
        typeof applyOverridesToBlocks !== 'function') {
        return { pass: false, detail: missingOverridesMsg };
      }
      const blocks = Object.freeze([
        Object.freeze({ id: 0, text: 'Src 0', tr: 'Auto 0', box: { x: 10, y: 10, w: 100, h: 20 } }),
        Object.freeze({ id: 1, text: 'Src 1', tr: 'Auto 1', box: { x: 10, y: 40, w: 100, h: 20 } }),
        Object.freeze({ id: 2, text: 'Src 2', tr: 'Auto 2', box: { x: 10, y: 70, w: 100, h: 20 } }),
        Object.freeze({ id: 3, text: 'Src 3', tr: 'Auto 3', box: { x: 10, y: 100, w: 100, h: 20 } }),
      ]);
      let ov = createBlockOverrides();
      ov = applyBlockOverride(ov, 1, 0, { text: 'Manual 0' });
      ov = applyBlockOverride(ov, 1, 1, { hidden: true });
      ov = applyBlockOverride(ov, 1, 2, { text: 'Manual 2', hidden: true });
      ov = applyBlockOverride(ov, 2, 3, { text: 'Page 2 edit', hidden: true });
      freezeOv(ov);

      const out = applyOverridesToBlocks(blocks, 1, ov);
      const bad = [];
      if (!Array.isArray(out) || out === blocks || out.length !== 4) {
        return { pass: false, detail: 'did not return new 4-element array' };
      }
      for (let i = 0; i < 4; i++) {
        if (out[i] === blocks[i]) bad.push(`block ${i} not shallow-cloned`);
      }
      if (out[0].tr !== 'Manual 0' || out[0].userEdited !== true || 'hidden' in out[0]) {
        bad.push(`blk0 wrong: ${JSON.stringify(out[0])}`);
      }
      if (out[1].tr !== 'Auto 1' || out[1].hidden !== true || 'userEdited' in out[1]) {
        bad.push(`blk1 wrong: ${JSON.stringify(out[1])}`);
      }
      if (out[2].tr !== 'Manual 2' || out[2].userEdited !== true || out[2].hidden !== true) {
        bad.push(`blk2 wrong: ${JSON.stringify(out[2])}`);
      }
      if (out[3].tr !== 'Auto 3' || 'userEdited' in out[3] || 'hidden' in out[3]) {
        bad.push(`blk3 leaked page 2 override or unset flags: ${JSON.stringify(out[3])}`);
      }
      const nullOut = applyOverridesToBlocks(blocks, 1, null);
      const emptyOut = applyOverridesToBlocks([], 1, ov);
      if (!Array.isArray(nullOut) || nullOut.length !== 4 || nullOut[0] === blocks[0] ||
        !Array.isArray(emptyOut) || emptyOut.length !== 0) {
        bad.push('null overrides / empty blocks handling failed');
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['countOverrides reports exact doc-wide & per-page counts without prefix collision (page 1 vs 10/11)', 3, () => {
      if (typeof createBlockOverrides !== 'function' || typeof applyBlockOverride !== 'function' ||
        typeof countOverrides !== 'function') {
        return { pass: false, detail: missingOverridesMsg };
      }
      let ov = createBlockOverrides();
      ov = applyBlockOverride(ov, 1, 0, { text: 'Edit p1-b0' });
      ov = applyBlockOverride(ov, 1, 2, { text: 'Edit p1-b2' });
      ov = applyBlockOverride(ov, 1, 1, { hidden: true });
      ov = applyBlockOverride(ov, 10, 0, { text: 'Edit p10-b0', hidden: true });
      ov = applyBlockOverride(ov, 10, 1, { hidden: true });
      ov = applyBlockOverride(ov, 11, 0, { text: 'Edit p11-b0' });
      freezeOv(ov);

      const eq = (got, e, h) => got && got.editedCount === e && got.hiddenCount === h;
      const cDoc = countOverrides(ov);
      const cNull = countOverrides(ov, null);
      const cP1 = countOverrides(ov, 1);
      const cP10 = countOverrides(ov, 10);
      const cP11 = countOverrides(ov, 11);
      const cP2 = countOverrides(ov, 2);
      const cEmpty = countOverrides(null);

      const ov2 = applyBlockOverride(applyBlockOverride(ov, 10, 0, { hidden: false }), 1, 0, { text: null });
      const cDoc2 = countOverrides(ov2);
      const cP1_2 = countOverrides(ov2, 1);
      const cP10_2 = countOverrides(ov2, 10);

      const ok = eq(cDoc, 4, 3) && eq(cNull, 4, 3) && eq(cP1, 2, 1) &&
        eq(cP10, 1, 2) && eq(cP11, 1, 0) && eq(cP2, 0, 0) && eq(cEmpty, 0, 0) &&
        eq(cDoc2, 3, 2) && eq(cP1_2, 1, 1) && eq(cP10_2, 1, 1);
      return {
        pass: ok,
        detail: ok ? '' : `doc=${JSON.stringify(cDoc)} p1=${JSON.stringify(cP1)} p10=${JSON.stringify(cP10)} doc2=${JSON.stringify(cDoc2)}`,
      };
    }],
  ]));

  cases.push(await runCase('state.session-resume-and-search', 'Per-doc session resume (resolveInitialPage/resolveInitialView) & accent-insensitive searchDocumentPages', 15, [
    ['resolveInitialPage prioritizes valid explicit page over saved page, clamps bounds & rejects invalid inputs', 4, () => {
      if (typeof resolveInitialPage !== 'function') return { pass: false, detail: missingP10StateMsg };
      const checks = [
        [resolveInitialPage(3, 7, 10), 3],
        [resolveInitialPage('4', 7, 10), 4],
        [resolveInitialPage(99, 7, 10), 10],
        [resolveInitialPage(2.8, 7, 10), 2],
        [resolveInitialPage(null, 6, 10), 6],
        [resolveInitialPage(undefined, 15, 10), 10],
        [resolveInitialPage('', '5', 10), 5],
        [resolveInitialPage(0, 6, 10), 6],
        [resolveInitialPage(-3, 6, 10), 6],
        [resolveInitialPage(NaN, 6, 10), 6],
        [resolveInitialPage(null, 0, 10), 1],
        [resolveInitialPage(null, null, 10), 1],
        [resolveInitialPage(3, 5, 0), 1],
        [resolveInitialPage(3, 5, -2), 1],
      ];
      const bad = checks.filter(([got, exp]) => got !== exp);
      return {
        pass: bad.length === 0,
        detail: bad.length ? `mismatches: ${bad.map(([g, e]) => `${g}!=${e}`).join(', ')}` : '',
      };
    }],
    ['resolveInitialView validates zoomMode against ALLOWED_ZOOM_MODES & coerces sideBySide safely', 4, () => {
      if (!Array.isArray(ALLOWED_ZOOM_MODES) || typeof resolveInitialView !== 'function') {
        return { pass: false, detail: missingP10StateMsg };
      }
      const expectedModes = ['fit-width', 'fit-page', '0.75', '1', '1.25', '1.5', '2'];
      const modesOk = ALLOWED_ZOOM_MODES.length === expectedModes.length &&
        expectedModes.every((m, i) => ALLOWED_ZOOM_MODES[i] === m) &&
        Object.isFrozen(ALLOWED_ZOOM_MODES);
      const bad = [];
      if (!modesOk) bad.push(`ALLOWED_ZOOM_MODES=${JSON.stringify(ALLOWED_ZOOM_MODES)}`);
      for (const z of expectedModes) {
        const v = resolveInitialView({ zoomMode: z, sideBySide: true });
        if (v?.zoomMode !== z || v?.sideBySide !== true) bad.push(`valid(${z})=${JSON.stringify(v)}`);
      }
      const vNum = resolveInitialView({ zoomMode: 1.5, sideBySide: 0 });
      if (vNum?.zoomMode !== '1.5' || vNum?.sideBySide !== false) bad.push(`num=${JSON.stringify(vNum)}`);
      const vInv = resolveInitialView({ zoomMode: '3.5', sideBySide: true });
      if (vInv?.zoomMode !== 'fit-width' || vInv?.sideBySide !== true) bad.push(`invalid=${JSON.stringify(vInv)}`);
      const vNull = resolveInitialView(null);
      if (vNull?.zoomMode !== 'fit-width' || vNull?.sideBySide !== false) bad.push(`null=${JSON.stringify(vNull)}`);
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['searchDocumentPages matches NFD accent-insensitively with exact snippet slice indices, tr-over-src priority & hidden skip', 4, () => {
      if (typeof searchDocumentPages !== 'function') return { pass: false, detail: missingP10StateMsg };
      const pages = new Map([
        [4, {
          blocks: [
            { id: 0, text: 'Gardez vos épaules basses.', tr: 'Keep your shoulders low.' },
            { id: 1, text: 'Bloc masqué sur épaules.', tr: 'Hidden epaule hit.', hidden: true },
          ],
        }],
        [2, {
          blocks: [
            { id: 3, text: 'Alignez les épaules calmement.', tr: 'Align your épaules calmly.' },
            {
              id: 5,
              text: 'Texte très long avant le mot afin de vérifier les ellipses autour des épaules durant toute la montée du mouvement.',
              tr: 'Unrelated long translated block without keyword.',
            },
          ],
        }],
      ]);
      const hits = searchDocumentPages(pages, 'epaule', { contextChars: 22 });
      const bad = [];
      if (hits.length !== 3) {
        bad.push(`expected 3 hits, got ${hits.length}`);
      } else {
        if (hits.map((h) => h.page).join(',') !== '2,2,4') bad.push(`pageOrder=${hits.map((h) => h.page).join(',')}`);
        if (hits[0].blockId !== 3 || hits[0].field !== 'tr' || hits[0].fullText !== 'Align your épaules calmly.') {
          bad.push(`tr priority wrong: ${JSON.stringify(hits[0])}`);
        }
        if (hits[1].blockId !== 5 || hits[1].field !== 'src' || !hits[1].snippet.startsWith('…') || !hits[1].snippet.endsWith('…')) {
          bad.push(`windowed src hit wrong: ${JSON.stringify(hits[1])}`);
        }
        if (hits[2].blockId !== 0 || hits[2].field !== 'src') {
          bad.push(`hidden skip / page 4 wrong: ${JSON.stringify(hits[2])}`);
        }
        for (const h of hits) {
          const slice = h.snippet.slice(h.matchStart, h.matchEnd);
          if (slice !== 'épaule') bad.push(`exact slice mismatch: got "${slice}" in "${h.snippet}"`);
        }
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['searchDocumentPages supports Map & Array inputs, ascending page sort, maxResults cap & empty query safety', 3, () => {
      if (typeof searchDocumentPages !== 'function') return { pass: false, detail: missingP10StateMsg };
      const entries = [
        { page: 9, blocks: [{ id: 1, text: 'Dernière répétition.', tr: 'Last repetition.' }] },
        { page: 1, blocks: [{ id: 0, text: 'Première répétition.', tr: 'First repetition.' }] },
        { page: 5, blocks: [{ id: 2, text: 'Cinquième répétition.', tr: 'Fifth repetition.' }] },
      ];
      const mapInput = new Map(entries.map((e) => [e.page, { blocks: e.blocks }]));
      const rArr = searchDocumentPages(entries, 'REPETITION');
      const rMap = searchDocumentPages(mapInput, 'repetition');
      const rCap = searchDocumentPages(entries, 'repetition', { maxResults: 2 });
      const rEmpty1 = searchDocumentPages(entries, '');
      const rEmpty2 = searchDocumentPages(entries, '   ');
      const ok = JSON.stringify(rArr) === JSON.stringify(rMap) &&
        rArr.map((h) => h.page).join(',') === '1,5,9' &&
        rCap.length === 2 &&
        rCap.map((h) => h.page).join(',') === '1,5' &&
        Array.isArray(rEmpty1) && rEmpty1.length === 0 &&
        Array.isArray(rEmpty2) && rEmpty2.length === 0;
      return {
        pass: ok,
        detail: ok ? '' : `arrLen=${rArr.length} mapEq=${JSON.stringify(rArr) === JSON.stringify(rMap)} capLen=${rCap.length}`,
      };
    }],
  ]));

  cases.push(await runCase('state.app-lifecycle-and-guards', 'App lifecycle state machine, 6 derived guards (Bug 2A/3A, Race 1B/2B) & pageCache.setPinned', 16, [
    ['createAppLifecycleState & appTransition enforce freeze invariants, Bug 2A Cancel->Translate recovery & shouldAbortPageOp', 4, () => {
      if (
        typeof createAppLifecycleState !== 'function' ||
        typeof appTransition !== 'function' ||
        typeof assertAppLifecycleInvariants !== 'function' ||
        typeof shouldAbortPageOp !== 'function'
      ) {
        return { pass: false, detail: missingLifecycleMsg };
      }
      const bad = [];
      const a0 = createAppLifecycleState();
      if (
        !Object.isFrozen(a0) ||
        !Object.isFrozen(a0.docLoad) ||
        !Object.isFrozen(a0.pageOp) ||
        !Object.isFrozen(a0.prefetch) ||
        !Object.isFrozen(a0.confirmGate) ||
        !Object.isFrozen(a0.search) ||
        !Object.isFrozen(a0.glossaryMine) ||
        !Object.isFrozen(a0.worker)
      ) {
        bad.push('initial appLifecycle state not deeply frozen');
      }
      assertAppLifecycleInvariants(null, a0);

      let r = freezeStep(createReaderState(), { type: 'LOAD_DOC', docId: 'doc-life-1', totalPages: 6 });
      let a = appTransition(a0, { type: 'BEGIN_DOC_LOAD', navSeq: r.navSeq });
      const tok1 = a.docLoad.loadToken;
      const overlap = appTransition(a, { type: 'BEGIN_DOC_LOAD', navSeq: r.navSeq });
      if (overlap !== a || a.docLoad.phase !== 'loading') {
        bad.push('overlapping BEGIN_DOC_LOAD was not blocked');
      }
      a = appTransition(a, { type: 'COMMIT_DOC_LOAD', docId: 'doc-life-1', loadToken: tok1, navSeq: r.navSeq, pageVersion: r.pageVersion });
      if (a.docLoad.phase !== 'ready' || a.docLoad.docId !== 'doc-life-1') {
        bad.push(`COMMIT_DOC_LOAD failed: ${JSON.stringify(a.docLoad)}`);
      }

      r = freezeStep(r, { type: 'START_TRANSLATE', navSeq: r.navSeq });
      a = appTransition(a, {
        type: 'START_PAGE_OP',
        phase: 'translating',
        navSeq: r.navSeq,
        page: 1,
        docId: r.docId,
        modeKey: 'auto-fr-tech1-dl0-v8',
        pageVersion: r.pageVersion,
      });
      const stamp1 = { opToken: a.pageOp.opToken, navSeq: r.navSeq, docId: r.docId };
      if (shouldAbortPageOp(r, a, stamp1) !== false) {
        bad.push('active pageOp falsely flagged for abort');
      }

      r = freezeStep(r, { type: 'CANCEL_ACTIVE' });
      a = appTransition(a, { type: 'CANCEL_PAGE_OP', navSeq: r.navSeq });
      if (a.pageOp.phase !== 'idle' || a.pageOp.cancelScope !== 'page' || shouldAbortPageOp(r, a, stamp1) !== true) {
        bad.push(`CANCEL_PAGE_OP failed: ${JSON.stringify(a.pageOp)}`);
      }

      r = freezeStep(r, { type: 'START_TRANSLATE', navSeq: r.navSeq });
      a = appTransition(a, {
        type: 'START_PAGE_OP',
        phase: 'translating',
        navSeq: r.navSeq,
        page: 1,
        docId: r.docId,
        modeKey: 'auto-fr-tech1-dl0-v8',
        pageVersion: r.pageVersion,
      });
      const stamp2 = { opToken: a.pageOp.opToken, navSeq: r.navSeq, docId: r.docId };
      if (a.pageOp.cancelScope !== 'none' || shouldAbortPageOp(r, a, stamp2) !== false || shouldAbortPageOp(r, a, stamp1) !== true) {
        bad.push(`Bug 2A recovery failed after Cancel->Translate: cancelScope=${a.pageOp.cancelScope} abortNew=${shouldAbortPageOp(r, a, stamp2)}`);
      }

      a = appTransition(a, { type: 'CANCEL_BATCH_OP' });
      if (a.pageOp.cancelScope !== 'batch') bad.push(`CANCEL_BATCH_OP cancelScope=${a.pageOp.cancelScope}`);
      a = appTransition(a, {
        type: 'START_PAGE_OP',
        phase: 'extracting',
        navSeq: r.navSeq,
        page: 1,
        docId: r.docId,
        modeKey: 'auto-fr-tech1-dl0-v8',
        pageVersion: r.pageVersion,
      });
      const stamp3 = { opToken: a.pageOp.opToken, navSeq: r.navSeq, docId: r.docId };
      if (a.pageOp.cancelScope !== 'none' || shouldAbortPageOp(r, a, stamp3) !== false) {
        bad.push('START_PAGE_OP did not clear prior batch cancelScope');
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['Bug 3A mid-flight mode-toggle invalidates canCommitExtract & Race 1B canCommitOutline rejects stale doc/token', 4, () => {
      if (
        typeof createAppLifecycleState !== 'function' ||
        typeof appTransition !== 'function' ||
        typeof canCommitExtract !== 'function' ||
        typeof canCommitOutline !== 'function'
      ) {
        return { pass: false, detail: missingLifecycleMsg };
      }
      const bad = [];
      let a = createAppLifecycleState();
      a = appTransition(a, { type: 'BEGIN_DOC_LOAD', navSeq: 1 });
      const tokA = a.docLoad.loadToken;
      if (canCommitOutline(a, { loadToken: tokA, docId: 'doc-A' }) !== false) {
        bad.push('canCommitOutline returned true while docLoad.phase=loading');
      }
      a = appTransition(a, { type: 'COMMIT_DOC_LOAD', docId: 'doc-A', loadToken: tokA, navSeq: 1, pageVersion: 0 });
      if (canCommitOutline(a, { loadToken: tokA, docId: 'doc-A' }) !== true) {
        bad.push('canCommitOutline rejected valid ready doc/token');
      }

      const modeDl0 = 'auto-fr-tech1-dl0-v8';
      const modeDl1 = 'auto-fr-tech1-dl1-v8';
      a = appTransition(a, {
        type: 'START_PAGE_OP',
        phase: 'extracting',
        navSeq: 1,
        page: 1,
        docId: 'doc-A',
        modeKey: modeDl0,
        pageVersion: 0,
      });
      const extractStamp = { opToken: a.pageOp.opToken, docId: 'doc-A', modeKey: modeDl0, pageVersion: 0 };
      if (canCommitExtract(a, extractStamp, modeDl0) !== true) {
        bad.push('canCommitExtract rejected valid in-flight extract');
      }
      if (canCommitExtract(a, extractStamp, modeDl1) !== false) {
        bad.push('Bug 3A: canCommitExtract allowed commit when currentModeKey diverged');
      }
      a = appTransition(a, { type: 'TOGGLE_MODE', navSeq: 2, pageVersion: 1 });
      if (canCommitExtract(a, extractStamp, modeDl0) !== false || canCommitExtract(a, extractStamp, modeDl1) !== false) {
        bad.push('Bug 3A: canCommitExtract remained true after TOGGLE_MODE');
      }
      if (a.search.dirty !== true || a.pageOp.pageVersion !== 1) {
        bad.push(`TOGGLE_MODE failed to mark search dirty / bump pageVersion: ${JSON.stringify(a.search)}`);
      }

      a = appTransition(a, { type: 'BEGIN_DOC_LOAD', navSeq: 3 });
      const tokB = a.docLoad.loadToken;
      a = appTransition(a, { type: 'COMMIT_DOC_LOAD', docId: 'doc-B', loadToken: tokB, navSeq: 3, pageVersion: 1 });
      if (canCommitOutline(a, { loadToken: tokA, docId: 'doc-A' }) !== false || canCommitOutline(a, { loadToken: tokA, docId: 'doc-B' }) !== false) {
        bad.push('Race 1B: canCommitOutline accepted stale loadToken/docId');
      }
      const afterStaleOutline = appTransition(a, { type: 'COMMIT_OUTLINE', loadToken: tokA, docId: 'doc-A' });
      if (afterStaleOutline.docLoad.outlineDocId !== null) {
        bad.push(`Race 1B: stale COMMIT_OUTLINE mutated outlineDocId=${afterStaleOutline.docLoad.outlineDocId}`);
      }
      const afterValidOutline = appTransition(afterStaleOutline, { type: 'COMMIT_OUTLINE', loadToken: tokB, docId: 'doc-B' });
      if (afterValidOutline.docLoad.outlineDocId !== 'doc-B') {
        bad.push('valid COMMIT_OUTLINE did not record outlineDocId');
      }

      const failLoad = appTransition(
        appTransition(afterValidOutline, { type: 'BEGIN_DOC_LOAD', navSeq: 4 }),
        { type: 'FAIL_DOC_LOAD' }
      );
      if (failLoad.docLoad.phase !== 'error' || failLoad.docLoad.docId !== 'doc-B') {
        bad.push(`FAIL_DOC_LOAD did not preserve prior docId cleanly: ${JSON.stringify(failLoad.docLoad)}`);
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['Race 2B export yields activeCancelAction=none while canMutateConfig & shouldKeepWorkerOnCancel enforce safety guards', 4, () => {
      if (
        typeof createAppLifecycleState !== 'function' ||
        typeof appTransition !== 'function' ||
        typeof activeCancelAction !== 'function' ||
        typeof canMutateConfig !== 'function' ||
        typeof shouldKeepWorkerOnCancel !== 'function'
      ) {
        return { pass: false, detail: missingLifecycleMsg };
      }
      const bad = [];
      let r = freezeStep(createReaderState(), { type: 'LOAD_DOC', docId: 'doc-g', totalPages: 4 });
      let a = createAppLifecycleState();
      a = appTransition(a, { type: 'BEGIN_DOC_LOAD', navSeq: r.navSeq });
      if (canMutateConfig(r, a) !== false) bad.push('canMutateConfig allowed edits during docLoad=loading');
      a = appTransition(a, { type: 'COMMIT_DOC_LOAD', docId: 'doc-g', loadToken: a.docLoad.loadToken, navSeq: r.navSeq, pageVersion: r.pageVersion });

      if (activeCancelAction(r, a) !== 'none') bad.push(`idle activeCancelAction=${activeCancelAction(r, a)}`);
      if (canMutateConfig(r, a) !== true) bad.push('ready state blocked canMutateConfig');

      const rTr = freezeStep(r, { type: 'START_TRANSLATE', navSeq: r.navSeq });
      const aTr = appTransition(a, {
        type: 'START_PAGE_OP',
        phase: 'translating',
        navSeq: rTr.navSeq,
        page: 1,
        docId: 'doc-g',
        modeKey: 'auto-fr-tech1-dl0-v8',
        pageVersion: rTr.pageVersion,
      });
      if (activeCancelAction(rTr, aTr) !== 'page') bad.push(`translating activeCancelAction=${activeCancelAction(rTr, aTr)}`);
      if (canMutateConfig(rTr, aTr) !== true) bad.push('single-page translate unexpectedly locked config controls');

      const aConfirm = appTransition(a, { type: 'OPEN_CONFIRM', kind: 'heron', navSeq: r.navSeq });
      if (activeCancelAction(r, aConfirm) !== 'page') bad.push(`confirmGate activeCancelAction=${activeCancelAction(r, aConfirm)}`);

      const rBatch = freezeStep(r, { type: 'START_BATCH' });
      const aBatch = appTransition(a, { type: 'START_BATCH', navSeq: rBatch.navSeq });
      if (activeCancelAction(rBatch, aBatch) !== 'batch') bad.push(`batch activeCancelAction=${activeCancelAction(rBatch, aBatch)}`);
      if (canMutateConfig(rBatch, aBatch) !== false) bad.push('canMutateConfig allowed edits during batchRunning');

      const rExp = freezeStep(r, { type: 'START_EXPORT' });
      const aExp = appTransition(a, { type: 'START_EXPORT' });
      if (activeCancelAction(rExp, aExp) !== 'none' || activeCancelAction(rExp, aTr) !== 'none') {
        bad.push(`Race 2B: exporting yielded activeCancelAction=${activeCancelAction(rExp, aExp)} / ${activeCancelAction(rExp, aTr)}`);
      }
      if (canMutateConfig(rExp, aExp) !== false) bad.push('canMutateConfig allowed edits during exporting');

      let w = a;
      if (shouldKeepWorkerOnCancel(w) !== false) bad.push('idle worker returned keepWorker=true');
      w = appTransition(w, { type: 'WORKER_INIT' });
      w = appTransition(w, { type: 'WORKER_PROGRESS', pct: 42, fromNetwork: true });
      if (shouldKeepWorkerOnCancel(w) !== false) bad.push('loading worker returned keepWorker=true');
      w = appTransition(w, { type: 'WORKER_READY' });
      if (shouldKeepWorkerOnCancel(w) !== true) bad.push('ready worker returned keepWorker=false');
      w = appTransition(w, { type: 'WORKER_RESET' });
      if (shouldKeepWorkerOnCancel(w) !== false) bad.push('reset worker returned keepWorker=true');

      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
    ['pageCache.setPinned atomically replaces pinned key, supports pre-insertion pinning & clears on null/undefined', 4, () => {
      if (typeof createPageCache !== 'function') return { pass: false, detail: missingCacheMsg };
      const evicted = [];
      const cache = createPageCache(3, { onEvict: (k) => evicted.push(k) });
      if (typeof cache.setPinned !== 'function') {
        return { pass: false, detail: 'pageCache.setPinned not implemented' };
      }
      const bad = [];
      cache.setPinned(99);
      cache.set(99, 'p99');
      for (const k of [1, 2, 3, 4, 5]) cache.set(k, `p${k}`);
      if (!cache.has(99) || cache.size() !== 3) {
        bad.push(`pre-insertion setPinned(99) failed: has99=${cache.has(99)} size=${cache.size()}`);
      }
      cache.setPinned(5);
      for (const k of [6, 7, 8]) cache.set(k, `p${k}`);
      if (cache.has(99) || !cache.has(5) || cache.size() !== 3) {
        bad.push(`atomic replacement setPinned(5) failed: has99=${cache.has(99)} has5=${cache.has(5)} size=${cache.size()}`);
      }
      cache.setPinned(null);
      for (const k of [9, 10, 11]) cache.set(k, `p${k}`);
      if (cache.has(5) || cache.size() !== 3) {
        bad.push(`setPinned(null) did not clear pin on 5: has5=${cache.has(5)} size=${cache.size()}`);
      }
      cache.setPinned(11);
      cache.setPinned(undefined);
      for (const k of [12, 13, 14]) cache.set(k, `p${k}`);
      if (cache.has(11) || cache.size() !== 3 || !evicted.includes(99) || !evicted.includes(5) || !evicted.includes(11)) {
        bad.push(`setPinned(undefined) failed: has11=${cache.has(11)} evicted=${JSON.stringify(evicted)}`);
      }
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
  ]));

  return cases;
}

function parseHeadersFile(text) {
  const sections = new Map();
  let cur = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      cur = line.trim();
      if (!sections.has(cur)) sections.set(cur, []);
    } else if (cur) {
      const m = line.trim().match(/^([^:]+):\s*(.*)$/);
      if (m) sections.get(cur).push([m[1].trim(), m[2].trim()]);
    }
  }
  return sections;
}

function parseCspDirectives(cspValue) {
  const map = new Map();
  for (const part of String(cspValue || '').split(';')) {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) continue;
    map.set(tokens[0].toLowerCase(), tokens.slice(1));
  }
  return map;
}

const JS_REGEX_BEFORE_KW = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete',
  'in', 'instanceof', 'of', 'new', 'yield', 'await', 'else', 'do', 'default',
]);
const JS_STMT_PAREN_KW = new Set(['if', 'while', 'for', 'with']);
const JS_THREE_CHAR_OPS = new Set(['===', '!==', '>>>', '...', '<<=', '>>=', '**=', '&&=', '||=', '??=']);
const JS_TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', '+=', '-=', '*=', '/=', '%=', '&&', '||', '??', '<<', '>>', '++', '--', '=>', '**']);

function lexJs(src) {
  const comments = [];
  const tokens = [];
  let line = 1;
  let i = 0;
  const n = src.length;
  if (src.startsWith('#!')) {
    while (i < n && src[i] !== '\n') i++;
  }
  let canStartRegex = true;
  let prevWasDot = false;
  let lastKeyword = null;
  let braceDepth = 0;
  const parenStack = [];
  const templateStack = [];

  const scanTemplateBody = () => {
    const tStart = i;
    const tLine = line;
    while (i < n) {
      const tc = src[i];
      if (tc === '\\') {
        if (i + 1 < n && src[i + 1] === '\n') line++;
        i += 2;
        continue;
      }
      if (tc === '\n') {
        line++;
        i++;
        continue;
      }
      if (tc === '`') {
        tokens.push({ type: 'tpl', value: src.slice(tStart, i), line: tLine, start: tStart, end: i + 1, braceDepth });
        i++;
        canStartRegex = false;
        prevWasDot = false;
        lastKeyword = null;
        return;
      }
      if (tc === '$' && src[i + 1] === '{') {
        tokens.push({ type: 'tpl', value: src.slice(tStart, i), line: tLine, start: tStart, end: i, braceDepth });
        i += 2;
        braceDepth++;
        templateStack.push(braceDepth);
        tokens.push({ type: 'punct', value: '${', line, start: i - 2, end: i, braceDepth });
        canStartRegex = true;
        prevWasDot = false;
        lastKeyword = null;
        return;
      }
      i++;
    }
  };

  while (i < n) {
    const ch = src[i];
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      const start = i;
      const startLine = line;
      i++;
      while (i < n) {
        const sc = src[i];
        if (sc === '\\') {
          if (i + 1 < n && src[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (sc === '\n') {
          line++;
          i++;
          break;
        }
        if (sc === q) {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ type: 'str', value: src.slice(start + 1, i - 1), raw: src.slice(start, i), line: startLine, start, end: i, braceDepth });
      canStartRegex = false;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '`') {
      i++;
      scanTemplateBody();
      continue;
    }
    if (ch === '/') {
      if (src[i + 1] === '/') {
        const start = i;
        i += 2;
        while (i < n && src[i] !== '\n') i++;
        comments.push({ line, kind: '//', start, end: i });
        continue;
      }
      if (src[i + 1] === '*') {
        const start = i;
        const startLine = line;
        i += 2;
        while (i < n) {
          if (src[i] === '*' && src[i + 1] === '/') {
            i += 2;
            break;
          }
          if (src[i] === '\n') line++;
          i++;
        }
        comments.push({ line: startLine, kind: '/*', start, end: i });
        continue;
      }
      if (canStartRegex) {
        const start = i;
        const startLine = line;
        i++;
        let inClass = false;
        let flagsStart = i;
        while (i < n) {
          const rc = src[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '\n') break;
          if (rc === '[') {
            inClass = true;
            i++;
            continue;
          }
          if (rc === ']') {
            inClass = false;
            i++;
            continue;
          }
          if (rc === '/' && !inClass) {
            i++;
            flagsStart = i;
            while (i < n && /[a-z]/i.test(src[i])) i++;
            break;
          }
          i++;
        }
        tokens.push({
          type: 'regex',
          value: src.slice(start, i),
          flags: src.slice(flagsStart, i),
          line: startLine,
          start,
          end: i,
          braceDepth,
        });
        canStartRegex = false;
        prevWasDot = false;
        lastKeyword = null;
        continue;
      }
      const opLen = src[i + 1] === '=' ? 2 : 1;
      tokens.push({ type: 'punct', value: src.slice(i, i + opLen), line, start: i, end: i + opLen, braceDepth });
      i += opLen;
      canStartRegex = true;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '{') {
      tokens.push({ type: 'punct', value: '{', line, start: i, end: i + 1, braceDepth });
      braceDepth++;
      i++;
      canStartRegex = true;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '}') {
      if (templateStack.length && templateStack[templateStack.length - 1] === braceDepth) {
        templateStack.pop();
        braceDepth--;
        tokens.push({ type: 'punct', value: '}', line, start: i, end: i + 1, braceDepth, templateClose: true });
        i++;
        scanTemplateBody();
      } else {
        if (braceDepth > 0) braceDepth--;
        tokens.push({ type: 'punct', value: '}', line, start: i, end: i + 1, braceDepth });
        i++;
        canStartRegex = true;
        prevWasDot = false;
        lastKeyword = null;
      }
      continue;
    }
    if (ch === '(') {
      parenStack.push(lastKeyword ? 'stmt' : 'expr');
      tokens.push({ type: 'punct', value: '(', line, start: i, end: i + 1, braceDepth });
      i++;
      canStartRegex = true;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === ')') {
      const pk = parenStack.pop();
      tokens.push({ type: 'punct', value: ')', line, start: i, end: i + 1, braceDepth });
      i++;
      canStartRegex = pk === 'stmt';
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '[') {
      tokens.push({ type: 'punct', value: '[', line, start: i, end: i + 1, braceDepth });
      i++;
      canStartRegex = true;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === ']') {
      tokens.push({ type: 'punct', value: ']', line, start: i, end: i + 1, braceDepth });
      i++;
      canStartRegex = false;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '?' && src[i + 1] === '.' && !/[0-9]/.test(src[i + 2] || '')) {
      tokens.push({ type: 'punct', value: '?.', line, start: i, end: i + 2, braceDepth });
      i += 2;
      prevWasDot = true;
      canStartRegex = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '.' && src[i + 1] === '.' && src[i + 2] === '.') {
      tokens.push({ type: 'punct', value: '...', line, start: i, end: i + 3, braceDepth });
      i += 3;
      canStartRegex = true;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '.' && /[0-9]/.test(src[i + 1] || '')) {
      const start = i;
      i++;
      while (i < n && /[0-9_eE+-]/.test(src[i])) {
        if ((src[i] === '+' || src[i] === '-') && src[i - 1] !== 'e' && src[i - 1] !== 'E') break;
        i++;
      }
      tokens.push({ type: 'num', value: src.slice(start, i), line, start, end: i, braceDepth });
      canStartRegex = false;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (ch === '.') {
      tokens.push({ type: 'punct', value: '.', line, start: i, end: i + 1, braceDepth });
      i++;
      prevWasDot = true;
      canStartRegex = false;
      lastKeyword = null;
      continue;
    }
    if (ch >= '0' && ch <= '9') {
      const start = i;
      const isHex = ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X');
      i++;
      while (i < n && /[0-9a-fA-FxXoObBn_.]/.test(src[i])) {
        if (src[i] === '.' && src[i + 1] === '.') break;
        i++;
      }
      if (!isHex && (src[i - 1] === 'e' || src[i - 1] === 'E') && (src[i] === '+' || src[i] === '-')) {
        i++;
        while (i < n && /[0-9_]/.test(src[i])) i++;
      }
      tokens.push({ type: 'num', value: src.slice(start, i), line, start, end: i, braceDepth });
      canStartRegex = false;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch) || (ch.charCodeAt(0) >= 128 && /\p{ID_Start}/u.test(ch))) {
      const start = i;
      i++;
      while (i < n && (/[A-Za-z0-9_$]/.test(src[i]) || (src.charCodeAt(i) >= 128 && /\p{ID_Continue}/u.test(src[i])))) {
        i++;
      }
      const word = src.slice(start, i);
      tokens.push({ type: 'ident', value: word, line, start, end: i, braceDepth });
      const wasDot = prevWasDot;
      prevWasDot = false;
      if (wasDot) {
        canStartRegex = false;
        lastKeyword = null;
      } else if (JS_STMT_PAREN_KW.has(word)) {
        canStartRegex = true;
        lastKeyword = word;
      } else if (JS_REGEX_BEFORE_KW.has(word)) {
        canStartRegex = true;
        lastKeyword = null;
      } else {
        canStartRegex = false;
        lastKeyword = null;
      }
      continue;
    }
    const tri = src.slice(i, i + 3);
    if (JS_THREE_CHAR_OPS.has(tri)) {
      tokens.push({ type: 'punct', value: tri, line, start: i, end: i + 3, braceDepth });
      i += 3;
      canStartRegex = true;
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    const bi = src.slice(i, i + 2);
    if (JS_TWO_CHAR_OPS.has(bi)) {
      tokens.push({ type: 'punct', value: bi, line, start: i, end: i + 2, braceDepth });
      i += 2;
      canStartRegex = bi !== '++' && bi !== '--';
      prevWasDot = false;
      lastKeyword = null;
      continue;
    }
    tokens.push({ type: 'punct', value: ch, line, start: i, end: i + 1, braceDepth });
    i++;
    canStartRegex = true;
    prevWasDot = false;
    lastKeyword = null;
  }
  return { comments, tokens };
}

function stripJsComments(src) {
  const { comments } = lexJs(src);
  if (!comments.length) return src;
  let out = '';
  let pos = 0;
  for (const c of comments) {
    out += src.slice(pos, c.start);
    out += src.slice(c.start, c.end).replace(/[^\n]/g, ' ');
    pos = c.end;
  }
  out += src.slice(pos);
  return out;
}

function findJsComments(src) {
  return lexJs(src).comments.map(({ line, kind }) => ({ line, kind }));
}

function findMatchingDelim(tokens, openIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === openCh) depth++;
    else if (t.type === 'punct' && t.value === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function analyzeJsTigerStyle(rel, src) {
  const { tokens } = lexJs(src);
  let hasInvariantDef = false;
  let invariantCalls = 0;
  const unboundedWhiles = [];
  const localeCompareHits = [];
  const globalRegexTestHits = [];
  const moduleGlobalRegexes = new Set();

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < tokens.length ? tokens[i + 1] : null;
    const next2 = i + 2 < tokens.length ? tokens[i + 2] : null;
    const next3 = i + 3 < tokens.length ? tokens[i + 3] : null;

    if (
      t.type === 'ident' && t.value === 'function' &&
      next?.type === 'ident' && next.value === 'invariant' &&
      next2?.type === 'punct' && next2.value === '('
    ) {
      const closeParen = findMatchingDelim(tokens, i + 2, '(', ')');
      if (closeParen >= 0 && tokens[closeParen + 1]?.value === '{') {
        const closeBrace = findMatchingDelim(tokens, closeParen + 1, '{', '}');
        if (closeBrace >= 0) {
          let hasThrow = false;
          let hasNewError = false;
          for (let j = closeParen + 2; j < closeBrace; j++) {
            if (tokens[j].type === 'ident' && tokens[j].value === 'throw') hasThrow = true;
            if (
              tokens[j].type === 'ident' && tokens[j].value === 'new' &&
              tokens[j + 1]?.type === 'ident' &&
              (tokens[j + 1].value === 'Error' || tokens[j + 1].value === 'RangeError' || tokens[j + 1].value === 'TypeError')
            ) {
              hasNewError = true;
            }
          }
          if (hasThrow && hasNewError) hasInvariantDef = true;
        }
      }
    }

    if (
      t.type === 'ident' && t.value === 'invariant' &&
      next?.type === 'punct' && next.value === '(' &&
      !(prev?.type === 'ident' && prev.value === 'function') &&
      !(prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      invariantCalls++;
    }

    if (
      t.braceDepth === 0 &&
      t.type === 'ident' && (t.value === 'const' || t.value === 'let' || t.value === 'var') &&
      next?.type === 'ident' &&
      next2?.type === 'punct' && next2.value === '='
    ) {
      if (next3?.type === 'regex' && next3.flags.includes('g')) {
        moduleGlobalRegexes.add(next.value);
      } else if (
        next3?.type === 'ident' && next3.value === 'new' &&
        tokens[i + 4]?.type === 'ident' && tokens[i + 4].value === 'RegExp' &&
        tokens[i + 5]?.type === 'punct' && tokens[i + 5].value === '('
      ) {
        const closeRe = findMatchingDelim(tokens, i + 5, '(', ')');
        if (closeRe >= 0) {
          for (let j = i + 6; j < closeRe; j++) {
            if (tokens[j].type === 'punct' && tokens[j].value === ',' && tokens[j + 1]?.type === 'str' && tokens[j + 1].value.includes('g')) {
              moduleGlobalRegexes.add(next.value);
            }
          }
        }
      }
    }

    if (
      t.type === 'punct' && (t.value === '.' || t.value === '?.') &&
      next?.type === 'ident' && next.value === 'localeCompare' &&
      next2?.type === 'punct' && next2.value === '('
    ) {
      localeCompareHits.push(`${rel}:${next.line}`);
    }

    if (
      t.type === 'regex' && t.flags.includes('g') &&
      next?.type === 'punct' && (next.value === '.' || next.value === '?.') &&
      next2?.type === 'ident' && next2.value === 'test' &&
      next3?.type === 'punct' && next3.value === '('
    ) {
      globalRegexTestHits.push(`${rel}:${t.line}(literal)`);
    }

    if (
      t.type === 'ident' && t.value === 'while' &&
      next?.type === 'punct' && next.value === '(' &&
      !(prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
    ) {
      const closeParen = findMatchingDelim(tokens, i + 1, '(', ')');
      if (closeParen < 0) continue;
      const header = tokens.slice(i + 2, closeParen);
      const isBareTrue = header.length === 1 && (header[0].value === 'true' || header[0].value === '1');
      const isBareFlag = (header.length === 1 && header[0].type === 'ident') ||
        (header.length === 2 && header[0].value === '!' && header[1].type === 'ident');
      if (isBareTrue || isBareFlag) {
        let bodyTokens = [];
        const bodyStart = closeParen + 1;
        if (tokens[bodyStart]?.value === '{') {
          const closeBody = findMatchingDelim(tokens, bodyStart, '{', '}');
          if (closeBody >= 0) bodyTokens = tokens.slice(bodyStart + 1, closeBody);
        } else {
          let pDepth = 0;
          for (let j = bodyStart; j < tokens.length; j++) {
            const bt = tokens[j];
            if (bt.value === '(') pDepth++;
            else if (bt.value === ')') pDepth = Math.max(0, pDepth - 1);
            bodyTokens.push(bt);
            if (pDepth === 0 && bt.value === ';') break;
          }
        }
        let hasCounterMut = false;
        let hasCmp = false;
        let hasExit = false;
        for (let j = 0; j < bodyTokens.length; j++) {
          const bt = bodyTokens[j];
          if (bt.type === 'punct' && (bt.value === '++' || bt.value === '--' || bt.value === '+=' || bt.value === '-=')) hasCounterMut = true;
          if (bt.type === 'punct' && (bt.value === '<' || bt.value === '<=' || bt.value === '>' || bt.value === '>=')) hasCmp = true;
          if (bt.type === 'ident' && (bt.value === 'break' || bt.value === 'return' || bt.value === 'throw')) hasExit = true;
        }
        if (!(hasCounterMut && hasCmp && hasExit)) {
          unboundedWhiles.push(`${rel}:${t.line}(while(${header.map((x) => x.value).join('')}))`);
        }
      }
    }
  }

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < tokens.length ? tokens[i + 1] : null;
    const next2 = i + 2 < tokens.length ? tokens[i + 2] : null;
    const next3 = i + 3 < tokens.length ? tokens[i + 3] : null;
    if (
      t.type === 'ident' && moduleGlobalRegexes.has(t.value) &&
      !(prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.')) &&
      next?.type === 'punct' && (next.value === '.' || next.value === '?.') &&
      next2?.type === 'ident' && next2.value === 'test' &&
      next3?.type === 'punct' && next3.value === '('
    ) {
      globalRegexTestHits.push(`${rel}:${t.line}(${t.value})`);
    }
  }

  return { hasInvariantDef, invariantCalls, unboundedWhiles, localeCompareHits, globalRegexTestHits, tokens };
}

const TOP_LEVEL_BROWSER_GLOBALS = new Set([
  'window', 'document', 'indexedDB', 'navigator', 'localStorage', 'sessionStorage', 'OffscreenCanvas',
]);
const NON_METHOD_KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'catch', 'with', 'return', 'throw', 'typeof', 'new', 'await', 'case']);

function findUnguardedTopLevelBrowserGlobals(rel, src) {
  const { tokens } = lexJs(src);
  const hits = [];
  const braceStack = [];
  let pendingFnBrace = -1;
  let exprArrowDepth = -1;
  let parenDepth = 0;
  let bracketDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : null;
    const next = i + 1 < tokens.length ? tokens[i + 1] : null;

    if (exprArrowDepth >= 0 && t.type === 'punct') {
      if (parenDepth === 0 && bracketDepth === 0 && braceStack.length === exprArrowDepth && (t.value === ';' || t.value === ',')) {
        exprArrowDepth = -1;
      } else if ((t.value === ')' && parenDepth === 0) || (t.value === ']' && bracketDepth === 0) || (t.value === '}' && braceStack.length === exprArrowDepth)) {
        exprArrowDepth = -1;
      }
    }

    if (t.type === 'ident' && t.value === 'function') {
      let j = i + 1;
      if (tokens[j]?.value === '*') j++;
      if (tokens[j]?.type === 'ident') j++;
      if (tokens[j]?.value === '(') {
        const closeP = findMatchingDelim(tokens, j, '(', ')');
        if (closeP >= 0 && tokens[closeP + 1]?.value === '{') {
          pendingFnBrace = closeP + 1;
        }
      }
    } else if (t.type === 'punct' && t.value === '=>') {
      if (next?.value === '{') {
        pendingFnBrace = i + 1;
      } else if (exprArrowDepth < 0) {
        exprArrowDepth = braceStack.length;
      }
    } else if (
      t.type === 'ident' && !NON_METHOD_KEYWORDS.has(t.value) &&
      next?.value === '(' &&
      (prev?.value === '{' || prev?.value === ',' || prev?.value === ';' || prev?.value === '}' || prev?.value === 'async' || prev?.value === 'static' || prev?.value === 'get' || prev?.value === 'set')
    ) {
      const closeP = findMatchingDelim(tokens, i + 1, '(', ')');
      if (closeP >= 0 && tokens[closeP + 1]?.value === '{') {
        pendingFnBrace = closeP + 1;
      }
    }

    if (t.type === 'punct' && t.value === '(') parenDepth++;
    else if (t.type === 'punct' && t.value === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (t.type === 'punct' && t.value === '[') bracketDepth++;
    else if (t.type === 'punct' && t.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (t.type === 'punct' && t.value === '${') {
      braceStack.push('tpl');
    } else if (t.type === 'punct' && t.value === '{') {
      braceStack.push(pendingFnBrace === i ? 'fn' : 'block');
      if (pendingFnBrace === i) pendingFnBrace = -1;
    } else if (t.type === 'punct' && t.value === '}') {
      braceStack.pop();
    }

    const inFnScope = braceStack.includes('fn') || exprArrowDepth >= 0;
    if (inFnScope) continue;

    if (t.type === 'ident' && TOP_LEVEL_BROWSER_GLOBALS.has(t.value)) {
      const isProp = prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.');
      const isTypeof = prev?.type === 'ident' && prev.value === 'typeof';
      const isDecl = prev?.type === 'ident' && (prev.value === 'const' || prev.value === 'let' || prev.value === 'var' || prev.value === 'function' || prev.value === 'class');
      const isObjKey = next?.type === 'punct' && next.value === ':';
      if (!isProp && !isTypeof && !isDecl && !isObjKey) {
        hits.push(`${rel}:${t.line}(${t.value})`);
      }
    }
    if (
      t.type === 'ident' && t.value === 'globalThis' &&
      next?.type === 'punct' && (next.value === '.' || next.value === '?.') &&
      tokens[i + 2]?.type === 'ident' && TOP_LEVEL_BROWSER_GLOBALS.has(tokens[i + 2].value) &&
      !(prev?.type === 'ident' && prev.value === 'typeof')
    ) {
      hits.push(`${rel}:${t.line}(globalThis.${tokens[i + 2].value})`);
    }
  }
  return hits;
}

function findCssComments(src) {
  const hits = [];
  let line = 1;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < n) {
        if (src[i] === '\\') {
          if (i + 1 < n && src[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (src[i] === '\n') {
          line++;
          i++;
          break;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      hits.push({ line, kind: '/*' });
      i += 2;
      while (i < n) {
        if (src[i] === '*' && src[i + 1] === '/') {
          i += 2;
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      continue;
    }
    i++;
  }
  return hits;
}

function findHtmlComments(src) {
  const hits = [];
  let line = 1;
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === '<' && src.startsWith('<!--', i)) {
      hits.push({ line, kind: '<!--' });
      i += 4;
      while (i < n) {
        if (src.startsWith('-->', i)) {
          i += 3;
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      continue;
    }
    if (ch === '<' && /[A-Za-z/!]/.test(src[i + 1] || '')) {
      const tagStart = i;
      i++;
      let tagEnd = -1;
      while (i < n) {
        const tc = src[i];
        if (tc === '\n') {
          line++;
          i++;
          continue;
        }
        if (tc === '"' || tc === "'") {
          const q = tc;
          i++;
          while (i < n && src[i] !== q) {
            if (src[i] === '\n') line++;
            i++;
          }
          if (i < n) i++;
          continue;
        }
        if (tc === '>') {
          tagEnd = i;
          i++;
          break;
        }
        i++;
      }
      if (tagEnd < 0) break;
      const rawTag = src.slice(tagStart + 1, tagEnd);
      const m = rawTag.match(/^\s*(style|script)(?=[\s/>]|$)/i);
      if (m && !rawTag.trim().endsWith('/')) {
        const tagName = m[1].toLowerCase();
        const closeRe = new RegExp(`<\\/${tagName}\\s*>`, 'i');
        const rest = src.slice(i);
        const closeMatch = closeRe.exec(rest);
        const bodyEnd = closeMatch ? i + closeMatch.index : n;
        const body = src.slice(i, bodyEnd);
        const bodyStartLine = line;
        const hasSrcAttr = tagName === 'script' && /\bsrc\s*=/i.test(rawTag);
        if (tagName === 'style') {
          for (const h of findCssComments(body)) {
            hits.push({ line: bodyStartLine + h.line - 1, kind: `style:${h.kind}` });
          }
        } else if (tagName === 'script' && !hasSrcAttr) {
          for (const h of findJsComments(body)) {
            hits.push({ line: bodyStartLine + h.line - 1, kind: `script:${h.kind}` });
          }
        }
        const advanceEnd = closeMatch ? bodyEnd + closeMatch[0].length : n;
        for (let k = i; k < advanceEnd; k++) {
          if (src[k] === '\n') line++;
        }
        i = advanceEnd;
      }
      continue;
    }
    i++;
  }
  return hits;
}

function findSourceComments(relPath, src) {
  if (relPath.endsWith('.css')) return findCssComments(src);
  if (relPath.endsWith('.html')) return findHtmlComments(src);
  return findJsComments(src);
}

function parseAssetsIgnore(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
}

function matchesIgnorePattern(relPath, pattern) {
  const normalized = relPath.replace(/^\/+/, '');
  let pat = pattern;
  const dirOnly = pat.endsWith('/');
  if (dirOnly) pat = pat.slice(0, -1);
  const anchored = pat.startsWith('/');
  if (anchored) pat = pat.slice(1);

  const globToRegex = (g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*') + '$');
  const segs = normalized.split('/');

  if (dirOnly) {
    if (anchored) return segs.length > 1 && globToRegex(pat).test(segs[0]);
    for (let i = 0; i < segs.length - 1; i++) {
      if (globToRegex(pat).test(segs[i])) return true;
    }
    return normalized === pat;
  }
  if (pat.includes('/')) {
    return globToRegex(pat).test(normalized);
  }
  if (anchored) {
    return globToRegex(pat).test(normalized);
  }
  return segs.some((seg) => globToRegex(pat).test(seg));
}

function isIgnoredByAssetsIgnore(relPath, patterns) {
  let ignored = false;
  for (const p of patterns) {
    if (p.startsWith('!')) {
      if (matchesIgnorePattern(relPath, p.slice(1))) ignored = false;
    } else if (matchesIgnorePattern(relPath, p)) {
      ignored = true;
    }
  }
  return ignored;
}

const SKIP_DEEP_DIRS = new Set(['.git', '.jj', 'node_modules', '.wrangler']);

function walkRepoFiles(rootDir, ignorePatterns) {
  const allFiles = [];
  const deployedFiles = [];

  function walk(absDir, relPrefix) {
    let entries;
    try {
      entries = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = resolve(absDir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_DEEP_DIRS.has(ent.name)) {
          let kids = [];
          try {
            kids = readdirSync(abs, { withFileTypes: true })
              .sort((a, b) => a.name.localeCompare(b.name))
              .slice(0, 5);
          } catch {
            kids = [];
          }
          const probes = kids.length ? kids.map((k) => `${rel}/${k.name}`) : [`${rel}/.probe`];
          for (const p of probes) {
            allFiles.push(p);
            if (!isIgnoredByAssetsIgnore(p, ignorePatterns)) deployedFiles.push(p);
          }
          continue;
        }
        walk(abs, rel);
      } else {
        allFiles.push(rel);
        if (!isIgnoredByAssetsIgnore(rel, ignorePatterns)) deployedFiles.push(rel);
      }
    }
  }

  walk(rootDir, '');
  return { allFiles, deployedFiles };
}

async function evalHygiene() {
  const cases = [];
  const aiPath = resolve(REPO_ROOT, '.assetsignore');
  const ignorePatterns = existsSync(aiPath) ? parseAssetsIgnore(readFileSync(aiPath, 'utf8')) : [];

  cases.push(await runCase('hygiene.csp-and-security-headers', '_headers CSP directives, security headers & vendor caching', 12, (() => {
    const hdrPath = resolve(REPO_ROOT, '_headers');
    const text = existsSync(hdrPath) ? readFileSync(hdrPath, 'utf8') : '';
    const sections = parseHeadersFile(text);
    const rootHdrs = sections.get('/*') || [];
    const getHdr = (list, key) => list.find(([k]) => k.toLowerCase() === key.toLowerCase())?.[1] || '';
    const csp = parseCspDirectives(getHdr(rootHdrs, 'Content-Security-Policy'));
    const vendorHdrs = sections.get('/vendor/*') || [];

    return [
      ['enforces strict CSP directives (default-src, object-src, frame-ancestors, base-uri, script-src, worker-src)', 6, () => {
        const scriptSrc = csp.get('script-src') || [];
        const workerSrc = csp.get('worker-src') || [];
        const connectSrc = csp.get('connect-src') || [];
        const imgSrc = csp.get('img-src') || [];
        const issues = [];
        if ((csp.get('default-src') || []).join(' ') !== "'self'") issues.push('default-src');
        if ((csp.get('object-src') || []).join(' ') !== "'none'") issues.push('object-src');
        if ((csp.get('frame-ancestors') || []).join(' ') !== "'none'") issues.push('frame-ancestors');
        if ((csp.get('base-uri') || []).join(' ') !== "'self'") issues.push('base-uri');
        if (!scriptSrc.includes("'self'") || scriptSrc.includes("'unsafe-inline'") || scriptSrc.includes('*')) issues.push('script-src');
        if (!workerSrc.includes("'self'") || !workerSrc.includes('blob:')) issues.push('worker-src');
        if (!connectSrc.includes("'self'")) issues.push('connect-src');
        if (!imgSrc.includes("'self'")) issues.push('img-src');
        return { pass: issues.length === 0, detail: issues.length ? `CSP issues: ${issues.join(', ')}` : '' };
      }],
      ['sets nosniff, X-Frame-Options DENY, no-referrer and omits COOP/COEP', 3, () => {
        const nosniff = getHdr(rootHdrs, 'X-Content-Type-Options').toLowerCase() === 'nosniff';
        const frame = getHdr(rootHdrs, 'X-Frame-Options').toUpperCase() === 'DENY';
        const ref = getHdr(rootHdrs, 'Referrer-Policy').toLowerCase() === 'no-referrer';
        const noCoop = !getHdr(rootHdrs, 'Cross-Origin-Opener-Policy') && !getHdr(rootHdrs, 'Cross-Origin-Embedder-Policy');
        return { pass: nosniff && frame && ref && noCoop, detail: `nosniff=${nosniff} frame=${frame} ref=${ref} noCoop=${noCoop}` };
      }],
      ['caches /vendor/* assets with max-age >= 3600', 3, () => {
        const cc = getHdr(vendorHdrs, 'Cache-Control');
        const m = cc.match(/max-age=(\d+)/i);
        const ok = Boolean(m && Number(m[1]) >= 3600);
        return { pass: ok, detail: ok ? '' : `vendor Cache-Control="${cc}"` };
      }],
    ];
  })()));

  cases.push(await runCase('hygiene.zero-unvendored-runtime-imports', 'Zero unvendored imports, pinned lazy CDNs & pure-core boundaries', 15, (() => {
    const prodFiles = [
      'app.js', 'layout.js', 'background.js', 'prompt.js', 'ocr.js',
      'translator.js', 'cache.js', 'export.js',
      'workers/translate.worker.js', 'workers/layout.worker.js', 'workers/ocr.worker.js',
    ];
    if (existsSync(resolve(REPO_ROOT, 'state.js'))) prodFiles.push('state.js');
    if (existsSync(resolve(REPO_ROOT, 'truetype.js'))) prodFiles.push('truetype.js');
    const pureCoreFiles = ['layout.js', 'background.js', 'prompt.js'];
    const nodeImportableFiles = [
      'layout.js', 'background.js', 'prompt.js', 'state.js', 'truetype.js',
      'export.js', 'translator.js', 'ocr.js', 'cache.js',
    ];
    const requiredPinnedPackages = [
      '@paddleocr/paddleocr-js',
      'onnxruntime-web',
      '@huggingface/transformers',
      'harfbuzzjs',
    ];

    return [
      ['every static import/export in production JS resolves to a local vendored/repo file', 3, () => {
        const bad = [];
        for (const rel of prodFiles) {
          const full = resolve(REPO_ROOT, rel);
          if (!existsSync(full)) { bad.push(`missing ${rel}`); continue; }
          const code = stripJsComments(readFileSync(full, 'utf8'));
          for (const m of code.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g)) {
            const spec = m[1];
            if (!spec.startsWith('./') && !spec.startsWith('../')) {
              bad.push(`${rel}: non-relative import "${spec}"`);
            } else {
              const target = resolve(dirname(full), spec);
              if (!existsSync(target)) bad.push(`${rel}: unresolved "${spec}"`);
            }
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['dynamic CDN imports are pinned to exact semver on allowed jsdelivr origin', 3, () => {
        const bad = [];
        const pinnedPackagesSeen = new Set();
        let ocrWorkerPinnedPaddle = false;
        for (const rel of prodFiles) {
          const full = resolve(REPO_ROOT, rel);
          if (!existsSync(full)) continue;
          const src = readFileSync(full, 'utf8');
          const { tokens } = lexJs(src);
          const urlBindings = new Map();
          for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            if (
              t.type === 'ident' && (t.value === 'const' || t.value === 'let' || t.value === 'var') &&
              tokens[i + 1]?.type === 'ident' &&
              tokens[i + 2]?.type === 'punct' && tokens[i + 2].value === '='
            ) {
              const rhs = tokens[i + 3];
              if (rhs?.type === 'str' || rhs?.type === 'tpl') {
                urlBindings.set(tokens[i + 1].value, rhs.value);
              }
            }
          }
          for (let i = 0; i < tokens.length; i++) {
            const t = tokens[i];
            const prev = i > 0 ? tokens[i - 1] : null;
            if (
              t.type === 'ident' && t.value === 'import' &&
              tokens[i + 1]?.type === 'punct' && tokens[i + 1].value === '(' &&
              !(prev?.type === 'punct' && (prev.value === '.' || prev.value === '?.'))
            ) {
              const closeP = findMatchingDelim(tokens, i + 1, '(', ')');
              if (closeP < 0) continue;
              const argTokens = tokens.slice(i + 2, closeP);
              let url = null;
              if (argTokens.length === 1) {
                if (argTokens[0].type === 'str' || argTokens[0].type === 'tpl') url = argTokens[0].value;
                else if (argTokens[0].type === 'ident') url = urlBindings.get(argTokens[0].value) || null;
              }
              if (!url) {
                bad.push(`${rel}:${t.line}: uninspectable dynamic import(${argTokens.map((x) => x.value).join('')})`);
              } else if (url.startsWith('./') || url.startsWith('../')) {
                if (!existsSync(resolve(dirname(full), url))) bad.push(`${rel}: missing dynamic target ${url}`);
              } else {
                const pm = url.match(/^https:\/\/cdn\.jsdelivr\.net\/npm\/((?:@[^/]+\/)?[^@/]+)@(\d+\.\d+\.\d+)(?:\/|$)/);
                if (!pm) {
                  bad.push(`${rel}: unpinned/untrusted CDN "${url}"`);
                } else {
                  pinnedPackagesSeen.add(pm[1]);
                  if (rel === 'workers/ocr.worker.js' && url === 'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm') {
                    ocrWorkerPinnedPaddle = true;
                  }
                }
              }
            }
          }
        }
        if (!ocrWorkerPinnedPaddle) {
          bad.push('workers/ocr.worker.js missing pinned @paddleocr/paddleocr-js@0.4.2 dynamic CDN import');
        }
        for (const pkg of requiredPinnedPackages) {
          if (!pinnedPackagesSeen.has(pkg)) {
            bad.push(`missing verified semver-pinned CDN import for ${pkg}`);
          }
        }
        const sha40Re = /^[0-9a-f]{40}$/;
        const sha64Re = /^[0-9a-f]{64}$/;
        const heronRev = ocrMod?.HERON_MODEL_REVISION;
        const heronBaseUrl = ocrMod?.HERON_MODEL_BASE_URL;
        const heronShaMap = ocrMod?.HERON_MODEL_SHA256;
        const localRev = LOCAL_MODEL?.revision;
        if (typeof heronRev !== 'string' || !sha40Re.test(heronRev)) {
          bad.push(`HERON_MODEL_REVISION must be a 40-char lowercase hex SHA (got ${JSON.stringify(heronRev)})`);
        }
        if (typeof heronBaseUrl !== 'string' || !heronBaseUrl) {
          bad.push('HERON_MODEL_BASE_URL missing');
        } else {
          if (/\/resolve\/main(?:\/|$)/i.test(heronBaseUrl)) {
            bad.push(`HERON_MODEL_BASE_URL must not reference /resolve/main (${heronBaseUrl})`);
          }
          if (typeof heronRev === 'string' && sha40Re.test(heronRev) && !heronBaseUrl.includes(`/resolve/${heronRev}`)) {
            bad.push(`HERON_MODEL_BASE_URL does not pin HERON_MODEL_REVISION (${heronBaseUrl})`);
          }
        }
        if (typeof localRev !== 'string' || !sha40Re.test(localRev)) {
          bad.push(`LOCAL_MODEL.revision must be a 40-char lowercase hex SHA (got ${JSON.stringify(localRev)})`);
        }
        if (!heronShaMap || typeof heronShaMap !== 'object' || Object.keys(heronShaMap).length === 0) {
          bad.push('HERON_MODEL_SHA256 missing or empty');
        } else {
          for (const reqFile of ['model.onnx', 'config.json', 'preprocessor_config.json']) {
            if (!(reqFile in heronShaMap)) {
              bad.push(`HERON_MODEL_SHA256 missing required entry "${reqFile}"`);
            }
          }
          for (const [artifact, digest] of Object.entries(heronShaMap)) {
            if (typeof digest !== 'string' || !sha64Re.test(digest)) {
              bad.push(`HERON_MODEL_SHA256[${artifact}] must be a 64-char lowercase hex SHA-256 digest`);
            }
          }
        }
        for (const rel of prodFiles) {
          const full = resolve(REPO_ROOT, rel);
          if (!existsSync(full)) continue;
          const src = readFileSync(full, 'utf8');
          if (/https:\/\/huggingface\.co\/[^\s'"`]+\/resolve\/main(?:\/|['"`\s]|$)/i.test(src)) {
            bad.push(`${rel}: contains unpinned HuggingFace /resolve/main URL`);
          }
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['pure core modules (layout, background, prompt) have zero DOM/browser/CDN coupling & index.html is local-only', 3, () => {
        const bad = [];
        for (const rel of pureCoreFiles) {
          const code = stripJsComments(readFileSync(resolve(REPO_ROOT, rel), 'utf8'));
          if (/\b(?:document|window|indexedDB|navigator|localStorage|sessionStorage|OffscreenCanvas)\s*\./.test(code)) {
            bad.push(`${rel}: browser global`);
          }
          if (/https?:\/\/cdn\./i.test(code)) bad.push(`${rel}: CDN reference`);
        }
        for (const rel of nodeImportableFiles) {
          const full = resolve(REPO_ROOT, rel);
          if (!existsSync(full)) { bad.push(`missing ${rel}`); continue; }
          const topHits = findUnguardedTopLevelBrowserGlobals(rel, readFileSync(full, 'utf8'));
          for (const h of topHits) bad.push(`top-level browser global ${h}`);
        }
        const html = readFileSync(resolve(REPO_ROOT, 'index.html'), 'utf8');
        for (const m of html.matchAll(/<(?:script|link)\b[^>]+(?:src|href)=["']([^"']+)["']/gi)) {
          const ref = m[1];
          if (/^https?:\/\//i.test(ref)) bad.push(`index.html: external asset ${ref}`);
          else if (!ref.startsWith('data:') && !existsSync(resolve(REPO_ROOT, ref))) bad.push(`index.html: missing ${ref}`);
        }
        const pkgPath = resolve(REPO_ROOT, 'package.json');
        if (existsSync(pkgPath)) {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
          if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) bad.push('package.json has runtime dependencies');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['state.js exists as Pure Core module (zero DOM/browser/network globals) and is deployable via .assetsignore', 3, () => {
        const statePath = resolve(REPO_ROOT, 'state.js');
        if (!existsSync(statePath)) return { pass: false, detail: 'state.js not present yet' };
        const src = readFileSync(statePath, 'utf8');
        const code = stripJsComments(src);
        const bad = [];
        if (/\b(?:document|window|indexedDB|navigator|localStorage|sessionStorage|OffscreenCanvas)\s*\./.test(code)) {
          bad.push('state.js references browser global');
        }
        if (/\bnew\s+Worker\b/.test(code) || /\bfetch\s*\(/.test(code)) {
          bad.push('state.js references Worker/fetch');
        }
        if (/https?:\/\/cdn\./i.test(code) || /\bimport\s*\(/.test(code)) {
          bad.push('state.js has CDN or dynamic import');
        }
        if (isIgnoredByAssetsIgnore('state.js', ignorePatterns)) {
          bad.push('state.js is excluded by .assetsignore');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
      ['truetype.js exists as Pure Core module (zero DOM/browser/Node-builtin/network globals) and is deployable via .assetsignore', 3, () => {
        const ttfPath = resolve(REPO_ROOT, 'truetype.js');
        if (!existsSync(ttfPath)) return { pass: false, detail: 'truetype.js not present yet' };
        const src = readFileSync(ttfPath, 'utf8');
        const code = stripJsComments(src);
        const bad = [];
        if (/\b(?:document|window|indexedDB|navigator|localStorage|sessionStorage|OffscreenCanvas)\s*\./.test(code)) {
          bad.push('truetype.js references browser global');
        }
        if (/\bnew\s+Worker\b/.test(code) || /\bfetch\s*\(/.test(code)) {
          bad.push('truetype.js references Worker/fetch');
        }
        if (/['"]node:[^'"]+['"]/.test(code) || /\bBuffer\s*\./.test(code)) {
          bad.push('truetype.js references Node builtin/Buffer');
        }
        if (/https?:\/\/cdn\./i.test(code) || /\bimport\s*\(/.test(code)) {
          bad.push('truetype.js has CDN or dynamic import');
        }
        if (isIgnoredByAssetsIgnore('truetype.js', ignorePatterns)) {
          bad.push('truetype.js is excluded by .assetsignore');
        }
        return { pass: bad.length === 0, detail: bad.join('; ') };
      }],
    ];
  })()));

  cases.push(await runCase('hygiene.assetsignore-exclusions', '.assetsignore excludes dev/eval/repo files without hiding runtime assets', 12, (() => {
    const patterns = ignorePatterns;
    const mustExclude = [
      'test/dst.test.mjs',
      'eval/scoreboard.mjs',
      'AGENTS.md',
      '.git/HEAD',
      '.wrangler/state',
      'node_modules/foo/index.js',
      'wrangler.toml',
      'README.md',
      '.assetsignore',
      '.env',
      'demo.pdf',
    ];
    const mustInclude = [
      'index.html', 'style.css', '_headers',
      'app.js', 'layout.js', 'background.js', 'prompt.js', 'state.js', 'truetype.js',
      'ocr.js', 'translator.js', 'cache.js', 'export.js',
      'workers/translate.worker.js', 'workers/layout.worker.js', 'workers/ocr.worker.js',
      'vendor/pdf.js', 'vendor/pdf.worker.js', 'vendor/pdf-lib.esm.min.js',
    ];
    return [
      ['excludes test/, eval/, AGENTS.md, .git/, .wrangler/, node_modules/, *.pdf, .env, README & config', 7, () => {
        const leaked = mustExclude.filter((p) => !isIgnoredByAssetsIgnore(p, patterns));
        const score = Math.round(7 * ((mustExclude.length - leaked.length) / mustExclude.length));
        return {
          pass: leaked.length === 0,
          score,
          detail: leaked.length ? `NOT excluded by .assetsignore: ${leaked.join(', ')}` : '',
        };
      }],
      ['never accidentally excludes any required runtime static asset', 5, () => {
        const hidden = mustInclude.filter((p) => isIgnoredByAssetsIgnore(p, patterns));
        return {
          pass: hidden.length === 0,
          detail: hidden.length ? `accidentally excluded runtime asset(s): ${hidden.join(', ')}` : '',
        };
      }],
    ];
  })()));

  cases.push(await runCase('hygiene.wrangler-assets-only', 'wrangler.toml static-assets config & vendored files present', 6, [
    ['wrangler.toml deploys static assets only ([assets] directory = ".", no main worker script)', 3, () => {
      const wPath = resolve(REPO_ROOT, 'wrangler.toml');
      if (!existsSync(wPath)) return { pass: false, detail: 'wrangler.toml missing' };
      const text = readFileSync(wPath, 'utf8');
      const hasAssets = /\[assets\]/.test(text) && /directory\s*=\s*["']\.["']/.test(text);
      const hasMain = /^\s*main\s*=/m.test(text);
      return { pass: hasAssets && !hasMain, detail: !hasAssets ? 'missing [assets] directory="."' : (hasMain ? 'unexpected main worker script' : '') };
    }],
    ['all vendored browser runtimes exist on disk (pdf.js, pdf.worker.js, pdf-lib.esm.min.js)', 3, () => {
      const req = ['vendor/pdf.js', 'vendor/pdf.worker.js', 'vendor/pdf-lib.esm.min.js'];
      const missing = req.filter((p) => !existsSync(resolve(REPO_ROOT, p)));
      return { pass: missing.length === 0, detail: missing.length ? `missing: ${missing.join(', ')}` : '' };
    }],
  ]));

  cases.push(await runCase('hygiene.deploy-manifest-audit', 'Real-disk .assetsignore deploy manifest audit (100% runtime, 0 non-runtime leaks)', 12, (() => {
    const requiredRuntime = [
      'index.html', 'style.css', 'app.js', 'state.js', 'layout.js',
      'background.js', 'prompt.js', 'ocr.js', 'translator.js', 'cache.js', 'truetype.js', 'export.js',
      'workers/translate.worker.js', 'workers/layout.worker.js', 'workers/ocr.worker.js',
      'vendor/pdf.js', 'vendor/pdf.worker.js', 'vendor/pdf-lib.esm.min.js',
      '_headers',
    ];
    const runtimeSet = new Set(requiredRuntime);
    const { allFiles, deployedFiles } = walkRepoFiles(REPO_ROOT, ignorePatterns);
    const diskSet = new Set(allFiles);
    const deployedSet = new Set(deployedFiles);
    const forbiddenRe = /^(?:AGENTS\.md|README\.md|wrangler\.toml|\.assetsignore|\.gitignore|\.DS_Store|\.env(?:\..+)?|(?:eval|test|docs|\.skills|\.github|\.cursor|\.claude|\.git|\.jj|\.wrangler|node_modules)\/.*|.*\.(?:pdf|png))$/;
    const nonRuntimeProbes = [
      'AGENTS.md', 'README.md', 'wrangler.toml',
      'eval/scoreboard.mjs', 'test/e2e.mjs',
      '.git/HEAD', '.jj/repo',
      'demo.pdf', 'e2e-visual-baseline.png', 'eval/shot.png',
    ];

    return [
      ['100% of 19 required runtime assets exist on disk and are included in deploy manifest', 4, () => {
        const missingDisk = requiredRuntime.filter((p) => !diskSet.has(p));
        const excluded = requiredRuntime.filter((p) => diskSet.has(p) && !deployedSet.has(p));
        const issues = [];
        if (missingDisk.length) issues.push(`missing on disk: ${missingDisk.join(', ')}`);
        if (excluded.length) issues.push(`excluded by .assetsignore: ${excluded.join(', ')}`);
        return { pass: issues.length === 0, detail: issues.join('; ') };
      }],
      ['0 non-runtime files (AGENTS.md, README.md, wrangler.toml, eval/*, test/*, .git/*, .jj/*, *.pdf, *.png) leak', 4, () => {
        const diskLeaks = deployedFiles.filter((p) => forbiddenRe.test(p));
        const probeLeaks = nonRuntimeProbes.filter((p) => !isIgnoredByAssetsIgnore(p, ignorePatterns));
        const allLeaks = [...new Set([...diskLeaks, ...probeLeaks])];
        return {
          pass: allLeaks.length === 0,
          detail: allLeaks.length ? `leaked non-runtime file(s): ${allLeaks.join(', ')}` : '',
        };
      }],
      ['real on-disk deploy manifest contains zero stray/unrecognized files outside runtime allowlist', 4, () => {
        const stray = deployedFiles.filter((p) => !runtimeSet.has(p));
        return {
          pass: stray.length === 0,
          detail: stray.length ? `stray deployed file(s): ${stray.join(', ')}` : '',
        };
      }],
    ];
  })()));

  cases.push(await runCase('hygiene.zero-comments', 'Zero code comments across all non-vendored source, eval & test files', 10, (() => {
    const requiredRuntimeFiles = [
      'layout.js', 'background.js', 'prompt.js', 'state.js', 'truetype.js',
      'export.js', 'translator.js', 'ocr.js', 'app.js', 'cache.js',
      'workers/translate.worker.js', 'workers/layout.worker.js', 'workers/ocr.worker.js', 'index.html', 'style.css',
    ];
    const requiredEvalTestFiles = [
      'eval/dst.mjs', 'eval/scoreboard.mjs', 'eval/corpus.mjs',
      'test/dst.test.mjs', 'test/e2e.mjs',
    ];
    const collectByExt = (dirRel, extRe, { recursive = false } = {}) => {
      const abs = dirRel ? resolve(REPO_ROOT, dirRel) : REPO_ROOT;
      if (!existsSync(abs)) return [];
      const found = [];
      const walk = (curAbs, curRel, depth) => {
        if (depth > 16) return;
        let ents;
        try { ents = readdirSync(curAbs, { withFileTypes: true }); } catch { return; }
        for (const ent of ents) {
          const nextRel = curRel ? `${curRel}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            if (recursive && !SKIP_DEEP_DIRS.has(ent.name)) {
              walk(resolve(curAbs, ent.name), nextRel, depth + 1);
            }
          } else if (ent.isFile() && extRe.test(ent.name)) {
            found.push(nextRel);
          }
        }
      };
      walk(abs, dirRel, 0);
      found.sort();
      return found;
    };
    const runtimeFiles = [...new Set([
      ...requiredRuntimeFiles,
      ...collectByExt('', /\.(?:js|mjs|html|css)$/i),
      ...collectByExt('workers', /\.(?:js|mjs)$/i, { recursive: true }),
    ])].sort();
    const evalTestFiles = [...new Set([
      ...requiredEvalTestFiles,
      ...collectByExt('eval', /\.(?:js|mjs|html|css)$/i, { recursive: true }),
      ...collectByExt('test', /\.(?:js|mjs|html|css)$/i, { recursive: true }),
    ])].sort();
    const scanFiles = (files) => {
      const violations = [];
      for (const rel of files) {
        const full = resolve(REPO_ROOT, rel);
        if (!existsSync(full)) {
          violations.push(`${rel}:missing`);
          continue;
        }
        const hits = findSourceComments(rel, readFileSync(full, 'utf8'));
        for (const h of hits) violations.push(`${rel}:${h.line}`);
      }
      return violations;
    };
    return [
      ['0 comments across all 15 non-vendored runtime source files (JS, CSS, HTML)', 6, () => {
        const violations = scanFiles(runtimeFiles);
        const sample = violations.slice(0, 12).join(', ');
        return {
          pass: violations.length === 0,
          detail: violations.length ? `${violations.length} comment(s): ${sample}${violations.length > 12 ? ', ...' : ''}` : '',
        };
      }],
      ['0 comments across all 5 eval & test source files (permitting line-1 shebangs)', 4, () => {
        const violations = scanFiles(evalTestFiles);
        const sample = violations.slice(0, 12).join(', ');
        return {
          pass: violations.length === 0,
          detail: violations.length ? `${violations.length} comment(s): ${sample}${violations.length > 12 ? ', ...' : ''}` : '',
        };
      }],
    ];
  })()));

  cases.push(await runCase('hygiene.no-agent-unit-tests', 'Ban agent-written unit tests (test/ holds only dst.test.mjs & e2e.mjs)', 5, [
    ['test/core.test.mjs is absent and test/ contains only dst.test.mjs and e2e.mjs', 5, () => {
      const bad = [];
      if (existsSync(resolve(REPO_ROOT, 'test/core.test.mjs'))) {
        bad.push('test/core.test.mjs exists');
      }
      const testDir = resolve(REPO_ROOT, 'test');
      if (!existsSync(testDir)) {
        bad.push('test/ directory missing');
      } else {
        const entries = readdirSync(testDir)
          .filter((name) => name !== '.DS_Store')
          .sort();
        const expected = ['dst.test.mjs', 'e2e.mjs'];
        if (entries.length !== expected.length || entries.some((name, idx) => name !== expected[idx])) {
          bad.push(`test/ entries=${JSON.stringify(entries)} (expected ${JSON.stringify(expected)})`);
        }
      }
      const skipWalk = new Set(['vendor', '.git', '.jj', 'node_modules', '.wrangler']);
      const unitTestRe = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
      const walkUnitTests = (absDir, relPrefix) => {
        let ents;
        try { ents = readdirSync(absDir, { withFileTypes: true }); } catch { return; }
        for (const ent of ents) {
          const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            if (!skipWalk.has(ent.name)) walkUnitTests(resolve(absDir, ent.name), rel);
          } else if (unitTestRe.test(ent.name) && rel !== 'test/dst.test.mjs') {
            bad.push(`stray unit test file: ${rel}`);
          }
        }
      };
      walkUnitTests(REPO_ROOT, '');
      return { pass: bad.length === 0, detail: bad.join('; ') };
    }],
  ]));

  cases.push(await runCase('hygiene.no-distraction-dirs', 'Zero distraction directories (.skills/, docs/, .github/) on disk', 5, [
    ['.skills/, docs/, and .github/ directories do not exist on disk', 5, () => {
      const forbiddenDirs = ['.skills', 'docs', '.github', '.cursor', '.claude', '.circleci', 'plans'];
      const present = forbiddenDirs.filter((d) => existsSync(resolve(REPO_ROOT, d)));
      return {
        pass: present.length === 0,
        detail: present.length ? `forbidden director(y/ies) present: ${present.join(', ')}` : '',
      };
    }],
  ]));

  cases.push(await runCase('hygiene.tigerstyle-guards', 'TigerStyle runtime invariant throws & explicit loop/recursion/eviction bounds', 8, (() => {
    const allRuntimeJs = [
      'layout.js', 'background.js', 'prompt.js', 'state.js',
      'truetype.js', 'export.js', 'translator.js', 'ocr.js',
      'cache.js', 'app.js',
      'workers/ocr.worker.js', 'workers/layout.worker.js', 'workers/translate.worker.js',
    ];
    const deterministicRuntimeJs = [
      'layout.js', 'background.js', 'prompt.js', 'state.js',
      'truetype.js', 'export.js', 'translator.js', 'ocr.js', 'cache.js',
    ];
    const analyzed = new Map();
    for (const rel of allRuntimeJs) {
      const full = resolve(REPO_ROOT, rel);
      if (existsSync(full)) {
        analyzed.set(rel, analyzeJsTigerStyle(rel, readFileSync(full, 'utf8')));
      }
    }

    return [
      ['prompt.js collectMinerBlocks enforces depth and cycle bounds without stack overflow', 2, () => {
        const src = readFileSync(resolve(REPO_ROOT, 'prompt.js'), 'utf8');
        const fnIdx = src.indexOf('function collectMinerBlocks');
        if (fnIdx < 0) return { pass: false, detail: 'collectMinerBlocks not found in prompt.js' };
        const rest = src.slice(fnIdx);
        const nextFn = rest.slice(1).search(/\n(?:export\s+)?function\s+/);
        const body = nextFn >= 0 ? rest.slice(0, nextFn + 1) : rest;
        const hasCycleGuard = /\bWeakSet\b|\bSet\b/.test(body);
        const hasDepthBound = /MAX_MINER_DEPTH|\bdepth\s*[><=]/.test(body);
        const cyc = [];
        cyc.push(cyc);
        let deep = [{ text: 'POSITION BASSE', kind: 'label' }];
        for (let d = 0; d < 100; d++) deep = [deep];
        const rCyc = promptMod.extractGlossaryCandidates(cyc);
        const rDeep = promptMod.extractGlossaryCandidates(deep);
        const ok = hasCycleGuard && hasDepthBound && Array.isArray(rCyc) && Array.isArray(rDeep);
        return {
          pass: ok,
          detail: ok ? '' : `cycleGuard=${hasCycleGuard} depthBound=${hasDepthBound}`,
        };
      }],
      ['layout.js promoteAdjacentMonoCodeLines enforces an explicit fixpoint iteration cap', 2, () => {
        const issues = [];
        const src = readFileSync(resolve(REPO_ROOT, 'layout.js'), 'utf8');
        const fnIdx = src.indexOf('function promoteAdjacentMonoCodeLines');
        if (fnIdx < 0) {
          issues.push('promoteAdjacentMonoCodeLines not found in layout.js');
        } else {
          const rest = src.slice(fnIdx);
          const nextFn = rest.slice(1).search(/\n(?:export\s+)?function\s+/);
          const body = nextFn >= 0 ? rest.slice(0, nextFn + 1) : rest;
          const hasUncappedWhile = /\bwhile\s*\(\s*changed\s*\)/.test(body);
          const hasBoundedLoop = /\bfor\s*\([^;]*;[^;]*<[^;]*;|\bwhile\s*\([^)]*<[^)]*\)/.test(body);
          if (hasUncappedWhile || !hasBoundedLoop) {
            issues.push(`promoteAdjacentMonoCodeLines uncappedWhile=${hasUncappedWhile} boundedLoop=${hasBoundedLoop}`);
          }
        }
        for (const rel of allRuntimeJs) {
          const info = analyzed.get(rel);
          if (!info) { issues.push(`${rel}(missing)`); continue; }
          for (const hit of info.unboundedWhiles) issues.push(`unbounded ${hit}`);
        }
        return {
          pass: issues.length === 0,
          detail: issues.join('; '),
        };
      }],
      ['state.js createPageCache enforces bounded eviction and re-entrancy guards', 2, async () => {
        const issues = [];
        const src = readFileSync(resolve(REPO_ROOT, 'state.js'), 'utf8');
        const fnIdx = src.indexOf('export function createPageCache');
        if (fnIdx < 0) {
          issues.push('createPageCache not found in state.js');
        } else {
          const rest = src.slice(fnIdx);
          const nextFn = rest.slice(1).search(/\n(?:export\s+)?function\s+/);
          const body = nextFn >= 0 ? rest.slice(0, nextFn + 1) : rest;
          if (/\bwhile\s*\(\s*map\.size\s*>\s*cap\s*\)/.test(body)) {
            issues.push('createPageCache has uncapped while(map.size > cap)');
          }
          const stateMod = await import('../state.js');
          let reCalls = 0;
          const cache = stateMod.createPageCache(2, {
            onEvict: () => {
              if (reCalls < 2000) {
                reCalls++;
                cache.set(`re-${reCalls}`, reCalls);
              }
            },
          });
          cache.set('a', 1);
          cache.set('b', 2);
          cache.set('c', 3);
          if (!(reCalls < 200 && cache.size() <= 2)) {
            issues.push(`createPageCache re-entrancy reCalls=${reCalls} size=${cache.size()}`);
          }
        }
        for (const rel of deterministicRuntimeJs) {
          const info = analyzed.get(rel);
          if (!info) continue;
          for (const hit of info.localeCompareHits) issues.push(`localeCompare ${hit}`);
        }
        for (const rel of allRuntimeJs) {
          const info = analyzed.get(rel);
          if (!info) continue;
          for (const hit of info.globalRegexTestHits) issues.push(`global-regex .test() ${hit}`);
        }
        return {
          pass: issues.length === 0,
          detail: issues.join('; '),
        };
      }],
      ['all 8 pure-core modules contain explicit fail-fast invariant throws', 2, () => {
        const missing = [];
        for (const rel of allRuntimeJs) {
          const info = analyzed.get(rel);
          if (!info) { missing.push(`${rel}(missing)`); continue; }
          if (!info.hasInvariantDef) missing.push(`${rel}(no invariant def)`);
          else if (info.invariantCalls < 1) missing.push(`${rel}(0 invariant calls)`);
        }
        return {
          pass: missing.length === 0,
          detail: missing.length ? `TigerStyle invariant gaps: ${missing.join(', ')}` : '',
        };
      }],
    ];
  })()));

  return cases;
}

function makeBenchInMemoryIdb() {
  const stores = new Map();
  const makeDb = () => ({
    objectStoreNames: { contains: (n) => stores.has(n) },
    createObjectStore: (n) => { if (!stores.has(n)) stores.set(n, new Map()); },
    close: () => {},
    transaction: (storeName) => {
      const map = stores.get(storeName) || new Map();
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pending = 0;
      let scheduledComplete = false;
      const maybeComplete = () => {
        if (pending === 0 && !scheduledComplete) {
          scheduledComplete = true;
          queueMicrotask(() => { if (typeof tx.oncomplete === 'function') tx.oncomplete(); });
        }
      };
      tx.objectStore = () => ({
        get: (k) => {
          pending++;
          const req = { result: undefined, error: null, onsuccess: null, onerror: null };
          queueMicrotask(() => {
            req.result = map.has(k) ? map.get(k) : undefined;
            if (typeof req.onsuccess === 'function') req.onsuccess();
            pending--;
            maybeComplete();
          });
          return req;
        },
        put: (v, k) => {
          pending++;
          const req = { result: k, error: null, onsuccess: null, onerror: null };
          map.set(k, v);
          queueMicrotask(() => {
            if (typeof req.onsuccess === 'function') req.onsuccess();
            pending--;
            maybeComplete();
          });
          return req;
        },
      });
      return tx;
    },
  });
  return {
    open: () => {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        const db = makeDb();
        req.result = db;
        if (stores.size === 0 && typeof req.onupgradeneeded === 'function') req.onupgradeneeded();
        if (typeof req.onsuccess === 'function') req.onsuccess();
      });
      return req;
    },
    deleteDatabase: () => {
      const req = { onsuccess: null, onerror: null, onblocked: null };
      stores.clear();
      queueMicrotask(() => { if (typeof req.onsuccess === 'function') req.onsuccess(); });
      return req;
    },
  };
}

async function runPerfBenchmarks({ extended = false } = {}) {
  const tAll0 = performance.now();
  const workloads = {};

  const measureWorkload = async (name, iterations, fn) => {
    const heap0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    let outputBytes = 0;
    for (let i = 0; i < iterations; i++) {
      const out = await fn(i);
      if (typeof out === 'number' && Number.isFinite(out)) outputBytes = out;
    }
    const durationMs = +(performance.now() - t0).toFixed(2);
    const heap1 = process.memoryUsage().heapUsed;
    const opsPerSec = +(iterations / Math.max(0.0001, durationMs / 1000)).toFixed(1);
    workloads[name] = {
      iterations,
      durationMs,
      opsPerSec,
      heapDeltaBytes: heap1 - heap0,
      outputBytes,
    };
  };

  const heronFix = makeHeronDeepScanFixture();
  const realBookFix = makeRealBookLayoutFixtures();
  const layoutIters = extended ? 40 : 8;
  await measureWorkload('layoutCluster', layoutIters, () => {
    const blocksA = groupOcrItems(heronFix.ocrItems, heronFix.canvasW, heronFix.canvasH, heronFix.pageW, heronFix.pageH, heronFix.isDarkFn);
    const resB = extractDigitalBlocks(realBookFix.generousLeading.textContent, realBookFix.generousLeading.viewport);
    return (blocksA.length + resB.blocks.length) * 64;
  });

  const bgIters = extended ? 30 : 6;
  const benchRgbaW = 320;
  const benchRgbaH = 240;
  const benchRgba = makeSolidRgba(benchRgbaW, benchRgbaH, [212, 206, 198]);
  paintHorizontalGradient(benchRgba, benchRgbaW, benchRgbaH, [160, 155, 148], [242, 238, 230]);
  paintStripes(benchRgba, benchRgbaW, benchRgbaH, { x: 24, y: 24, w: 272, h: 192 }, [48, 46, 44], 6, 1);
  await measureWorkload('rgbaPreprocessAndHeron', bgIters, () => {
    const prep = backgroundMod.preprocessForOcr(benchRgba, benchRgbaW, benchRgbaH);
    const heron = backgroundMod.preprocessForLayout(benchRgba, benchRgbaW, benchRgbaH, 320, 320, 'uint8');
    const col = sampleBlockColors(benchRgba, benchRgbaW, benchRgbaH, { x: 20, y: 20, w: 280, h: 196 }, {
      lineBoxesPx: [{ x: 24, y: 24, w: 272, h: 188 }],
    });
    return (prep.data?.byteLength || 0) + (heron.data?.byteLength || 0) + (col.bg?.length || 0);
  });

  if (truetypeMod?.parseTrueType && truetypeMod?.embedSubsetTrueType) {
    const ttfCps = [];
    for (let cp = 0x20; cp <= 0x7E; cp++) ttfCps.push(cp);
    for (let cp = 0x4E00; cp < 0x4E80; cp++) ttfCps.push(cp);
    const ttfBytes = buildSyntheticTtf(ttfCps, { hasComposite: true });
    const ttfIters = extended ? 16 : 4;
    await measureWorkload('ttfSubsetting', ttfIters, async () => {
      const parsed = truetypeMod.parseTrueType(ttfBytes);
      const pdfDoc = await PDFDocument.create();
      const page = pdfDoc.addPage([400, 200]);
      const font = await truetypeMod.embedSubsetTrueType(pdfDoc, ttfBytes, { parsedFont: parsed });
      page.drawText('Benchmark subset 漢字テスト', { x: 20, y: 100, size: 12, font });
      const saved = await pdfDoc.save({ useObjectStreams: false });
      return saved.byteLength;
    });
  }

  const densePdf = await buildDenseMultiPagePdf(extended ? 12 : 4);
  const expIters = extended ? 6 : 2;
  await measureWorkload('multiPagePdfExport', expIters, async () => {
    const out = await exportPdf(densePdf.bytes, densePdf.pageMap, { mode: 'overlay' });
    return out.byteLength;
  });

  if (cacheMod?.createCacheStore) {
    const idbIters = extended ? 30 : 8;
    const entries = Array.from({ length: 64 }, (_, i) => [
      cacheMod.hashKeySync(`bench-key-${i}`),
      `Translated benchmark segment ${i} with deterministic content payload.`,
    ]);
    const keys = entries.map(([k]) => k);
    const payloadBytes = entries.reduce((s, [k, v]) => s + k.length + v.length, 0);
    await measureWorkload('batchedIdbCache', idbIters, async () => {
      const store = cacheMod.createCacheStore({ indexedDB: makeBenchInMemoryIdb() });
      await store.putTranslationsBatch(entries);
      const got = await store.getTranslationsBatch(keys);
      store.close();
      return got.size === keys.length ? payloadBytes : 0;
    });
  }

  const mem = process.memoryUsage();
  return {
    extended: Boolean(extended),
    totalDurationMs: +(performance.now() - tAll0).toFixed(2),
    heapUsedBytes: mem.heapUsed,
    rssBytes: mem.rss,
    workloads,
  };
}

export async function runScoreboard({ bench = false } = {}) {
  const diagnostics = { timingsMs: {} };
  const tStart = performance.now();

  const categories = [
    await runCategory('layout', 'Layout & Typography Fidelity', 246, evalLayout, diagnostics),
    await runCategory('color', 'Color & Contrast Safety', 120, evalColor, diagnostics),
    await runCategory('prompt', 'Prompt, Glossary & Output Sanitizer', 115, evalPrompt, diagnostics),
    await runCategory('concurrency', 'Concurrency, Timeouts & OCR Queue', 137, evalConcurrency, diagnostics),
    await runCategory('export', 'Lossless PDF Export Quality & Efficiency', 195, evalExport, diagnostics),
    await runCategory('state', 'Content-Addressed ID, State & Page Cache', 102, evalState, diagnostics),
    await runCategory('hygiene', 'Static / CSP / Deploy Hygiene', 85, evalHygiene, diagnostics),
  ];

  diagnostics.timingsMs.total = +(performance.now() - tStart).toFixed(2);
  diagnostics.perf = await runPerfBenchmarks({ extended: bench });

  const maxTotal = categories.reduce((s, c) => s + c.max, 0);
  if (maxTotal !== 1000) {
    throw new Error(`Internal scoreboard budget error: maxTotal=${maxTotal}, expected 1000`);
  }
  const total = categories.reduce((s, c) => s + c.score, 0);

  const headroom = [];
  for (const cat of categories) {
    for (const c of cat.cases) {
      for (const chk of c.checks) {
        if (chk.score < chk.max || !chk.pass) {
          headroom.push({
            category: cat.id,
            caseId: c.id,
            check: chk.label,
            score: chk.score,
            max: chk.max,
            lost: chk.max - chk.score,
            detail: chk.detail,
          });
        }
      }
    }
  }
  headroom.sort((a, b) => b.lost - a.lost || a.caseId.localeCompare(b.caseId) || a.check.localeCompare(b.check));

  return {
    schemaVersion: 1,
    total,
    maxTotal,
    categories,
    headroom,
    diagnostics,
  };
}

function compareReports(current, baseline, { maxPerfRegressionPct = null } = {}) {
  const baseCats = new Map((baseline.categories || []).map((c) => [c.id, c]));
  const catDeltas = current.categories.map((c) => {
    const prev = baseCats.get(c.id)?.score ?? 0;
    return { id: c.id, name: c.name, max: c.max, baseline: prev, current: c.score, delta: c.score - prev };
  });

  const indexChecks = (rep) => {
    const map = new Map();
    for (const cat of rep.categories || []) {
      for (const cs of cat.cases || []) {
        for (const ch of cs.checks || []) {
          map.set(`${cs.id} :: ${ch.label}`, { score: ch.score, max: ch.max, detail: ch.detail });
        }
      }
    }
    return map;
  };
  const baseMap = indexChecks(baseline);
  const curMap = indexChecks(current);

  const gains = [];
  const regressions = [];
  const missing = [];
  const added = [];
  for (const [k, cur] of curMap) {
    const prev = baseMap.get(k);
    if (!prev) {
      added.push({ check: k, score: cur.score, max: cur.max });
      continue;
    }
    if (cur.score > prev.score) gains.push({ check: k, delta: cur.score - prev.score, from: prev.score, to: cur.score, max: cur.max });
    if (cur.score < prev.score) regressions.push({ check: k, delta: cur.score - prev.score, from: prev.score, to: cur.score, max: cur.max, detail: cur.detail });
  }
  for (const [k, prev] of baseMap) {
    if (!curMap.has(k)) {
      missing.push({ check: k, from: prev.score, max: prev.max });
    }
  }

  let perfDiff = null;
  let perfSummary = null;
  const perfRegressions = [];
  const curWorkloads = current.diagnostics?.perf?.workloads;
  const baseWorkloads = baseline.diagnostics?.perf?.workloads;
  if (curWorkloads && baseWorkloads) {
    perfDiff = {};
    let baseSum = 0;
    let curSum = 0;
    for (const [name, cw] of Object.entries(curWorkloads)) {
      const bw = baseWorkloads[name];
      if (!bw) continue;
      const baseMs = Number(bw.durationMs) || 0;
      const curMs = Number(cw.durationMs) || 0;
      const denomBase = Math.max(0.01, baseMs);
      const denomCur = Math.max(0.01, curMs);
      const deltaMs = +(curMs - baseMs).toFixed(2);
      const deltaPct = +(((curMs - baseMs) / denomBase) * 100).toFixed(1);
      const ratio = +(curMs / denomBase).toFixed(2);
      const speedupX = +(baseMs / denomCur).toFixed(2);
      const opsPerSec = cw.opsPerSec ?? +(cw.iterations / Math.max(0.0001, curMs / 1000)).toFixed(1);
      const baselineOpsPerSec = bw.opsPerSec ?? +(bw.iterations / Math.max(0.0001, baseMs / 1000)).toFixed(1);
      const isPerfReg = maxPerfRegressionPct !== null && deltaPct > maxPerfRegressionPct;
      baseSum += baseMs;
      curSum += curMs;
      perfDiff[name] = {
        baselineMs: baseMs,
        currentMs: curMs,
        deltaMs,
        deltaPct,
        ratio,
        speedupX,
        baselineOpsPerSec,
        opsPerSec,
        baselineHeapBytes: bw.heapDeltaBytes,
        currentHeapBytes: cw.heapDeltaBytes,
        baselineOutputBytes: bw.outputBytes,
        currentOutputBytes: cw.outputBytes,
        regressed: isPerfReg,
      };
      if (isPerfReg) {
        perfRegressions.push({
          workload: name,
          baselineMs: baseMs,
          currentMs: curMs,
          deltaPct,
          speedupX,
          maxPerfRegressionPct,
        });
      }
    }
    if (Object.keys(perfDiff).length > 0) {
      perfSummary = {
        baselineTotalMs: +baseSum.toFixed(2),
        currentTotalMs: +curSum.toFixed(2),
        deltaMs: +(curSum - baseSum).toFixed(2),
        deltaPct: +(((curSum - baseSum) / Math.max(0.01, baseSum)) * 100).toFixed(1),
        speedupX: +(baseSum / Math.max(0.01, curSum)).toFixed(2),
      };
    }
  }

  const totalDelta = current.total - (baseline.total ?? 0);
  const perfRegressed = perfRegressions.length > 0;
  return {
    baselineTotal: baseline.total ?? 0,
    currentTotal: current.total,
    totalDelta,
    regressed: totalDelta < 0 || regressions.length > 0 || missing.length > 0 || perfRegressed,
    perfRegressed,
    maxPerfRegressionPct,
    categories: catDeltas,
    gains,
    regressions,
    missing,
    added,
    perfDiff,
    perfSummary,
    perfRegressions,
  };
}

function padRight(s, n) {
  return String(s).length >= n ? String(s) : String(s) + ' '.repeat(n - String(s).length);
}
function padLeft(s, n) {
  return String(s).length >= n ? String(s) : ' '.repeat(n - String(s).length) + String(s);
}
function fmtDelta(d) {
  return d > 0 ? `+${d}` : String(d);
}

function formatHumanReport(report, comparison = null) {
  const COL = 52;
  const lines = [];
  lines.push('pdf-translator-web — Swarm Reward Scoreboard');
  lines.push('======================================================================================');
  lines.push(`${padRight('Category', COL)} ${padLeft('Score', 11)} ${padLeft('Pct', 7)} ${padLeft('Headroom', 10)}`);
  lines.push('--------------------------------------------------------------------------------------');
  for (const cat of report.categories) {
    const pct = `${((100 * cat.score) / cat.max).toFixed(1)}%`;
    const gap = cat.max - cat.score;
    lines.push(
      `${padRight(`${cat.name} (${cat.id})`, COL)} ${padLeft(`${cat.score}/${cat.max}`, 11)} ${padLeft(pct, 7)} ${padLeft(gap ? `-${gap}` : '0', 10)}`
    );
  }
  lines.push('--------------------------------------------------------------------------------------');
  lines.push(`${padRight('TOTAL', COL)} ${padLeft(`${report.total}/${report.maxTotal}`, 11)} ${padLeft(`${((100 * report.total) / report.maxTotal).toFixed(1)}%`, 7)} ${padLeft(`-${report.maxTotal - report.total}`, 10)}`);
  lines.push('');

  if (report.headroom.length) {
    lines.push(`Headroom (${report.headroom.length} sub-optimal / failing checks, ${report.maxTotal - report.total} pts recoverable):`);
    for (const h of report.headroom) {
      const cleanDetail = h.detail ? h.detail.replace(/\r/g, '\\r').replace(/\n/g, '\\n') : '';
      const detail = cleanDetail ? ` — ${cleanDetail}` : '';
      lines.push(`  [-${padLeft(h.lost, 2)} pts] ${h.caseId} :: ${h.check} (${h.score}/${h.max})${detail}`);
    }
    lines.push('');
  } else {
    lines.push('All checks passed at full score (0 pts headroom remaining).');
    lines.push('');
  }

  if (comparison) {
    lines.push('Baseline Comparison:');
    lines.push(`${padRight('Category', COL)} ${padLeft('Base', 8)} ${padLeft('Curr', 8)} ${padLeft('Delta', 8)}`);
    lines.push('------------------------------------------------------------------------------');
    for (const c of comparison.categories) {
      lines.push(`${padRight(`${c.name} (${c.id})`, COL)} ${padLeft(c.baseline, 8)} ${padLeft(c.current, 8)} ${padLeft(fmtDelta(c.delta), 8)}`);
    }
    lines.push('------------------------------------------------------------------------------');
    lines.push(`${padRight('TOTAL', COL)} ${padLeft(comparison.baselineTotal, 8)} ${padLeft(comparison.currentTotal, 8)} ${padLeft(fmtDelta(comparison.totalDelta), 8)}`);
    if (comparison.gains.length) {
      lines.push('  Gains:');
      for (const g of comparison.gains) {
        lines.push(`    [+${g.delta}] ${g.check} (${g.from} -> ${g.to}/${g.max})`);
      }
    }
    if (comparison.regressions.length) {
      lines.push('  Regressions:');
      for (const r of comparison.regressions) {
        lines.push(`    [${r.delta}] ${r.check} (${r.from} -> ${r.to}/${r.max})${r.detail ? ` — ${r.detail}` : ''}`);
      }
    }
    if (comparison.missing?.length) {
      lines.push('  Missing Baseline Checks:');
      for (const m of comparison.missing) {
        lines.push(`    [MISSING] ${m.check} (baseline ${m.from}/${m.max})`);
      }
    }
    if (comparison.perfDiff && Object.keys(comparison.perfDiff).length > 0) {
      lines.push('  Perf Loss-Curve Comparison (non-scoring):');
      lines.push(`    ${padRight('Workload', 24)} ${padLeft('BaseMs -> CurrMs', 21)} ${padLeft('Delta%', 9)} ${padLeft('Speedup', 9)} ${padLeft('Ops/sec', 11)}`);
      lines.push('    ------------------------------------------------------------------------------');
      for (const [k, d] of Object.entries(comparison.perfDiff)) {
        const msCol = `${d.baselineMs.toFixed(2)} -> ${d.currentMs.toFixed(2)}`;
        const pctStr = `${d.deltaPct > 0 ? '+' : ''}${d.deltaPct.toFixed(1)}%`;
        const spdStr = `${d.speedupX.toFixed(2)}x`;
        const opsStr = `${Number(d.opsPerSec).toFixed(1)}/s`;
        const flag = d.regressed ? ' [REGRESSED]' : '';
        lines.push(`    ${padRight(k, 24)} ${padLeft(msCol, 21)} ${padLeft(pctStr, 9)} ${padLeft(spdStr, 9)} ${padLeft(opsStr, 11)}${flag}`);
      }
      if (comparison.perfSummary) {
        const s = comparison.perfSummary;
        const msCol = `${s.baselineTotalMs.toFixed(2)} -> ${s.currentTotalMs.toFixed(2)}`;
        const pctStr = `${s.deltaPct > 0 ? '+' : ''}${s.deltaPct.toFixed(1)}%`;
        const spdStr = `${s.speedupX.toFixed(2)}x`;
        lines.push('    ------------------------------------------------------------------------------');
        lines.push(`    ${padRight('TOTAL', 24)} ${padLeft(msCol, 21)} ${padLeft(pctStr, 9)} ${padLeft(spdStr, 9)}`);
      }
      if (comparison.perfRegressions?.length) {
        lines.push(`  Perf Regressions (threshold > ${comparison.maxPerfRegressionPct}%):`);
        for (const r of comparison.perfRegressions) {
          lines.push(`    [PERF +${r.deltaPct.toFixed(1)}%] ${r.workload} (${r.baselineMs.toFixed(2)}ms -> ${r.currentMs.toFixed(2)}ms, ${r.speedupX.toFixed(2)}x)`);
        }
      }
    }
    lines.push('');
  }

  const perfSummary = report.diagnostics?.perf?.workloads
    ? Object.entries(report.diagnostics.perf.workloads)
      .map(([k, v]) => `${k}=${v.durationMs}ms(${v.opsPerSec}/s)`)
      .join(', ')
    : '';
  lines.push(`Telemetry (non-scoring): total=${report.diagnostics.timingsMs.total}ms${perfSummary ? ` | perf: ${perfSummary}` : ''}`);
  lines.push(`SCORE: ${report.total} / ${report.maxTotal}`);
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = { json: false, bench: false, compare: null, writeBaseline: null, history: null, maxPerfRegression: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--bench') opts.bench = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--compare') {
      if (!argv[i + 1]) throw new Error('--compare requires a <baseline.json> path');
      opts.compare = argv[++i];
    } else if (a === '--max-perf-regression') {
      if (argv[i + 1] === undefined) throw new Error('--max-perf-regression requires a non-negative <pct> number');
      const pct = Number(argv[++i]);
      if (!Number.isFinite(pct) || pct < 0) {
        throw new Error(`--max-perf-regression must be a finite number >= 0 (got "${argv[i]}")`);
      }
      opts.maxPerfRegression = pct;
    } else if (a === '--write-baseline') {
      if (!argv[i + 1]) throw new Error('--write-baseline requires an output <path>');
      opts.writeBaseline = argv[++i];
    } else if (a === '--history') {
      if (!argv[i + 1]) throw new Error('--history requires a <path.jsonl> path');
      opts.history = argv[++i];
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  if (opts.maxPerfRegression !== null && !opts.compare) {
    throw new Error('--max-perf-regression requires --compare <baseline.json>');
  }
  return opts;
}

function printUsage() {
  console.log([
    'Usage: node eval/scoreboard.mjs [options]',
    '',
    'Options:',
    '  --json                         Emit structured JSON report',
    '  --bench                        Run extended deterministic perf benchmarks (non-scoring telemetry)',
    '  --history <path.jsonl>         Append compact JSONL loss-curve telemetry record to <path>',
    '  --write-baseline <path>        Write JSON baseline snapshot to <path>',
    '  --compare <baseline.json>      Compare against baseline (exits 1 on any regression or missing check)',
    '  --max-perf-regression <pct>    With --compare, exit 1 if any perf workload regresses beyond <pct>%',
    '  --help, -h                     Show this help',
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

  const report = await runScoreboard({ bench: opts.bench });

  if (opts.writeBaseline) {
    const outPath = resolve(process.cwd(), opts.writeBaseline);
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  if (opts.history) {
    const histPath = resolve(process.cwd(), opts.history);
    mkdirSync(dirname(histPath), { recursive: true });
    const record = {
      timestamp: new Date().toISOString(),
      total: report.total,
      maxTotal: report.maxTotal,
      headroomCount: report.headroom.length,
      timingsMs: report.diagnostics.timingsMs,
      perf: report.diagnostics.perf,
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
    comparison = compareReports(report, baseline, { maxPerfRegressionPct: opts.maxPerfRegression });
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
