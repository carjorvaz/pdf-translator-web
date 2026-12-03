import { deflateSync, inflateSync } from 'node:zlib';
import {
  PDFDocument, StandardFonts, ParseSpeeds, rgb, degrees,
  PDFName, PDFArray, PDFDict, PDFRawStream,
} from '../../vendor/pdf-lib.esm.min.js';
import * as exportMod from '../../export.js';
import { exportPdf, winAnsi } from '../../export.js';
import { buildSyntheticTtfWithMeta, ttfChecksum } from '../corpus.mjs';
import {
  createRng, check, runPart, isFiniteNum, deepEqual, recordCoverage,
  PAGE_PRESETS, refMulCtm, randomColor, UNICODE_FRAGMENTS,
} from './shared.mjs';

const truetypeMod = await import('../../truetype.js').catch(() => null);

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
    bytes = buildSyntheticTtfWithMeta(TIGER_CMAP4_CPS, {
      postscriptName: 'DstSynthSans',
      includeFormat12: false,
      locaFormat,
      compositeCp: 0x00E9,
    }).bytes;
    staticTigerTtfCache.set(locaFormat, bytes);
  }
  return bytes;
}

const dstSyntheticTtfCache = new Map();
function getCachedDstSyntheticTtf(ttfCjk, locaFormat, includeFormat12, baseCps) {
  const key = `${ttfCjk}|${locaFormat}|${includeFormat12 ? 1 : 0}`;
  let entry = dstSyntheticTtfCache.get(key);
  if (!entry) {
    entry = buildSyntheticTtfWithMeta([...baseCps], {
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

export async function runExportSeed(seed, rng, violations) {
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

  const compositeCp = 0x0623;
  const isCombiningMark = (cp) => (
    (cp >= 0x05B0 && cp <= 0x05C7) ||
    (cp >= 0x064B && cp <= 0x0652) ||
    (cp >= 0x0900 && cp <= 0x0903) ||
    (cp >= 0x093E && cp <= 0x094D)
  );

  const built = buildSyntheticTtfWithMeta([...cpSet], {
    postscriptName: `DstComplexSans${key}`,
    locaFormat: key,
    includeFormat12: true,
    compositeCp,
    glyphSpec: (cp) => (
      isCombiningMark(cp)
        ? { xMin: 20, yMin: 560, xMax: 180, yMax: 680, advanceWidth: 200, lsb: 30 }
        : { xMin: 40, yMin: 0, xMax: 520, yMax: 700, advanceWidth: cp >= 0x0900 ? 600 : (cp >= 0x0590 ? 540 : 580), lsb: 30 }
    ),
    extraGlyphs: [
      { name: 'ligComp1', xMin: 30, yMin: 0, xMax: 380, yMax: 660, advanceWidth: 420, lsb: 30 },
      { name: 'ligComp2', xMin: 30, yMin: 0, xMax: 340, yMax: 660, advanceWidth: 380, lsb: 30 },
      { name: 'ligLamAlef', advanceWidth: 740, lsb: 30, compositeOf: ['ligComp1', 'ligComp2'] },
    ],
  });

  const parsed = truetypeMod.parseTrueType(built.bytes);
  const info = {
    bytes: built.bytes,
    parsed,
    numGlyphs: built.numGlyphs,
    ligLamAlefGid: built.extraGids.ligLamAlef,
    compositeCp,
  };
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
  const wholeSum = ttfChecksum(bytes);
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
