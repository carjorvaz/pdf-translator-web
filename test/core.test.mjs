import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts, rgb } from '../vendor/pdf-lib.esm.min.js';
import {
  extractDigitalBlocks, groupOcrItems, measureTypography, harmonizeTiers,
  harmonizeBlockWeights, computeSafeSlack, coordinateTierSizes, dehyphenate, isNoiseText,
} from '../layout.js';
import { sampleBlockColors, sampleInkAndWeight, contrastRatio } from '../background.js';
import {
  parseGlossary, lookupGlossaryExact, glossaryNoteFor, isNonLatinLang,
  cleanOutput, isRefusal, buildTranslateGemmaMessages, aggregateShardProgress, estimateMaxTokens,
} from '../prompt.js';
import { runConcurrentPool, cancelActive, isLocalWorkerReady, resetWorker, translateText } from '../translator.js';
import {
  OCR_MODEL_CACHE_NAME, shouldReuseOcrEngine, hasCachedOcrModels, createCachedOcrFetch,
} from '../ocr.js';
import {
  ALLOWED_ZOOM_MODES, resolveInitialPage, resolveInitialView, searchDocumentPages,
} from '../state.js';
import { exportPdf, winAnsi } from '../export.js';

// Helper: identity PDF top-left viewport transform for a page of size (W, H).
function topLeftViewport(w, h) {
  return { width: w, height: h, scale: 1, transform: [1, 0, 0, -1, 0, h] };
}

test('digital extraction honors real it.width, baseline grouping, rotated filtering, and dehyphenation', () => {
  const vp = topLeftViewport(612, 792); // US Letter (non-A4)
  const tc = {
    items: [
      // Rotated 90-deg margin running head (must be dropped, must not poison line height)
      { str: 'SIDEBAR', width: 60, transform: [0, 14, -14, 0, 20, 400] },
      // Line 1 at baseline y_pdf=700 (top-left y=92), multi-word span with real width
      { str: 'First paragraph demon-', width: 185, transform: [11, 0, 0, 11, 72, 700] },
      // Line 2 at baseline y_pdf=684 (top-left y=108), with an outlier tall glyph on same baseline
      { str: 'strates proper width.', width: 170, transform: [11, 0, 0, 11, 72, 684] },
      { str: 'A', width: 10, transform: [11, 0, 0, 22, 246, 684] },
      // Second column on same baselines
      { str: 'Second column text line one.', width: 190, transform: [11, 0, 0, 11, 340, 700] },
      { str: 'Second column text line two.', width: 190, transform: [11, 0, 0, 11, 340, 684] },
    ],
  };

  const res = extractDigitalBlocks(tc, vp);
  assert.equal(res.isDigital, true);
  assert.equal(res.blocks.length, 2, 'should produce two separate column blocks');
  assert.match(res.blocks[0].text, /demonstrates proper width/, 'should dehyphenate across lines');
  assert.ok(res.blocks[0].box.w >= 170, `box width should honor it.width, got ${res.blocks[0].box.w}`);
  assert.ok(!res.blocks.some((b) => b.text.includes('SIDEBAR')), 'rotated text must be excluded');
  assert.ok(res.blocks[1].box.x >= 330, 'second column must remain separated');
});

test('digital extraction ignores URL-only footers so raw image scans auto-trigger OCR', () => {
  const vp = topLeftViewport(595, 842);
  const tc = {
    items: [
      { str: 'www.example-scanner.com', width: 120, transform: [8, 0, 0, 8, 220, 12] },
      { str: '42', width: 12, transform: [9, 0, 0, 9, 540, 20] },
    ],
  };
  const res = extractDigitalBlocks(tc, vp);
  assert.equal(res.isDigital, false);
  assert.equal(res.blocks.length, 0);
});

test('OCR line grouping clusters prose paragraphs while isolating dark-bar labels and dropping vertical/noise boxes', () => {
  const raw = [
    // Vertical running head (height > 1.8 * width) -> drop
    { text: 'VERTICAL', score: 0.99, x0: 10, y0: 200, x1: 30, y1: 420 },
    // Low-confidence / ASCII soup -> drop
    { text: '=[8 |(', score: 0.95, x0: 80, y0: 90, x1: 110, y1: 105 },
    { text: 'faint junk', score: 0.42, x0: 80, y0: 110, x1: 150, y1: 125 },
    // Two dark-bar labels -> stay standalone
    { text: 'POSITION BASSE', score: 0.98, x0: 120, y0: 200, x1: 260, y1: 222 },
    { text: 'POSITION HAUTE', score: 0.98, x0: 360, y0: 200, x1: 500, y1: 222 },
    // Three horizontal prose lines -> cluster into one paragraph
    { text: 'Pour protéger le bas du dos,', score: 0.97, x0: 100, y0: 500, x1: 620, y1: 522 },
    { text: 'gardez toujours le ventre gainé', score: 0.97, x0: 100, y0: 530, x1: 615, y1: 552 },
    { text: 'pendant toute la montée.', score: 0.96, x0: 100, y0: 560, x1: 440, y1: 582 },
  ];
  const isDark = (px) => px.y >= 195 && px.y <= 225;
  const blocks = groupOcrItems(raw, 900, 1274, 595, 842, isDark);

  const labels = blocks.filter((b) => b.kind === 'label');
  const prose = blocks.filter((b) => b.kind === 'prose');
  assert.equal(labels.length, 2);
  assert.equal(prose.length, 1);
  assert.equal(prose[0].text, 'Pour protéger le bas du dos, gardez toujours le ventre gainé pendant toute la montée.');
});

test('NFD glossary matching handles French accents, whole-word boundaries, and exact label fast-path', () => {
  const entries = parseGlossary([
    '# comment',
    'position basse = bottom position',
    'séries = sets',
    'répétitions = reps',
    'dips = dips',
    'avant-bras = forearms',
  ].join('\n'));

  assert.equal(entries.length, 5);
  // Exact + ALL-CAPS preservation + 1-edit OCR typo tolerance
  assert.equal(lookupGlossaryExact('POSITION BASSE', entries), 'BOTTOM POSITION');
  assert.equal(lookupGlossaryExact('POSTTION BASSE', entries), 'BOTTOM POSITION');
  assert.equal(lookupGlossaryExact('unrelated sentence about posture', entries), null);

  // NFD accent-normalized whole-word matching (unaccented input matches accented glossary & vice versa)
  const note = glossaryNoteFor('Faites 3 series de 12 répétitions pour les avant-bras sans adipose.', entries);
  assert.ok(note.includes('séries=sets'), `expected séries match, got: ${note}`);
  assert.ok(note.includes('répétitions=reps'), `expected répétitions match, got: ${note}`);
  assert.ok(note.includes('avant-bras=forearms'), `expected avant-bras match, got: ${note}`);
  assert.ok(!note.includes('dips=dips'), 'must not substring-match dips inside adipose');

  // Dynamic TranslateGemma locale mapping: appends Terminology on prose (>= 36 chars), omits on short phrases
  const proseMsg = buildTranslateGemmaMessages(
    'Faites trois séries complètes de douze répétitions avec le dos droit.',
    { sourceLang: 'fr', targetLang: 'en', glossaryNote: 'séries=sets' }
  );
  assert.equal(proseMsg[0].content[0].source_lang_code, 'fr_FR');
  assert.equal(proseMsg[0].content[0].target_lang_code, 'en');
  assert.match(proseMsg[0].content[0].text, /\n\nTerminology: séries=sets$/);

  const shortMsg = buildTranslateGemmaMessages('Position basse', { sourceLang: 'fr', targetLang: 'en', glossaryNote: 'position basse=bottom position' });
  assert.ok(!shortMsg[0].content[0].text.includes('Terminology:'), 'short phrases must not append Terminology line');
  assert.equal(cleanOutput('Bottom position\n\nTerminology: position basse=bottom position'), 'Bottom position');
});

test('pre-LLM noise and post-LLM refusal guards suppress garbage without overwriting artwork', () => {
  assert.equal(isNoiseText('=[8', 0.99), true);
  assert.equal(isNoiseText('12345', 0.99), true);
  assert.equal(isNoiseText('www.example-scanner.com', 0.99), true);
  assert.equal(isNoiseText('Low score text', 0.4), true);
  assert.equal(isNoiseText('Bonjour le monde', 0.95), false);

  assert.equal(cleanOutput("I'm sorry, but '=[8' doesn't appear to be French."), '');
  assert.equal(cleanOutput("This appears to be a nonsensical phrase. There's no clear meaning in the original French."), '');
  assert.equal(cleanOutput('I cannot provide a translation for garbled symbols.'), '');
  assert.equal(cleanOutput('<think>reasoning here</think> NONE'), '');
  assert.equal(isRefusal('NONE'), true);
  assert.equal(cleanOutput('<think>ok</think> "Three sets of 12 reps."'), 'Three sets of 12 reps.');
  assert.equal(cleanOutput('Does that make it *better* or **stronger**?'), 'Does that make it better or stronger?');
  assert.equal(
    cleanOutput('This appears to be a typo. Assuming the intended French, the translation is: Keep your back straight.'),
    'Keep your back straight.'
  );
  assert.equal(dehyphenate(['entraîne-', 'ment quotidien', 'avant-', 'bras']), 'entraînement quotidien avantbras');
});

test('perimeter background sampler matches solid paper/dark bars and falls back on high-variance photos', () => {
  const makeSolid = (w, h, [r, g, b]) => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      buf[i * 4] = r; buf[i * 4 + 1] = g; buf[i * 4 + 2] = b; buf[i * 4 + 3] = 255;
    }
    return buf;
  };

  // Uniform dark bar -> dark plate + light ink
  const darkRes = sampleBlockColors(makeSolid(40, 40, [18, 20, 22]), 40, 40, { x: 10, y: 10, w: 20, h: 16 });
  assert.equal(darkRes.dark, true);
  assert.equal(darkRes.confident, true);
  assert.ok(darkRes.fg[0] > 220, 'dark bar needs light ink');

  // Uniform cream paper -> matched cream + dark ink
  const creamRes = sampleBlockColors(makeSolid(40, 40, [244, 238, 220]), 40, 40, { x: 10, y: 10, w: 20, h: 16 });
  assert.equal(creamRes.dark, false);
  assert.equal(creamRes.confident, true);
  assert.deepEqual(creamRes.bg, [244, 238, 220]);
  assert.ok(creamRes.fg[0] < 40, 'cream paper needs dark ink');

  // High-variance checkerboard photo -> safe light card fallback
  const noisy = new Uint8ClampedArray(40 * 40 * 4);
  for (let y = 0; y < 40; y++) {
    for (let x = 0; x < 40; x++) {
      const i = (y * 40 + x) * 4;
      const even = (x + y) % 2 === 0;
      noisy[i] = even ? 20 : 230;
      noisy[i + 1] = even ? 120 : 60;
      noisy[i + 2] = even ? 220 : 30;
      noisy[i + 3] = 255;
    }
  }
  const photoRes = sampleBlockColors(noisy, 40, 40, { x: 10, y: 10, w: 20, h: 16 });
  assert.equal(photoRes.confident, false);
  assert.equal(photoRes.dark, false);
  assert.ok(photoRes.bg[0] >= 245, 'high-variance photo should fall back to clean light card');

  // Thin horizontal dark bar surrounded above/below by white paper (e.g. figure caption bar)
  const bar = makeSolid(80, 50, [255, 255, 255]);
  for (let y = 16; y < 34; y++) {
    for (let x = 0; x < 80; x++) {
      const i = (y * 80 + x) * 4;
      bar[i] = 35; bar[i + 1] = 35; bar[i + 2] = 38;
    }
  }
  const barRes = sampleBlockColors(bar, 80, 50, { x: 20, y: 15, w: 40, h: 20 }, { preferSides: true });
  assert.equal(barRes.dark, true);
  assert.equal(barRes.confident, true);
  assert.deepEqual(barRes.bg, [35, 35, 38]);
  assert.ok(barRes.fg[0] > 220, 'thin dark bar needs light ink');
});

test('non-destructive pdf-lib export preserves non-A4 Letter geometry, tiny overhead, and WinAnsi safety', async () => {
  // Build a tiny synthetic US Letter (612 x 792) PDF
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  const p = src.addPage([612, 792]);
  p.drawText('Bonjour le monde', { x: 72, y: 700, size: 14, font, color: rgb(0, 0, 0) });
  const origBytes = await src.save();

  const pageMap = new Map([[1, [
    {
      kind: 'prose',
      box: { x: 70, y: 78, w: 240, h: 24 },
      size: 13,
      align: 'left',
      tr: 'Hello world — VARIANT≡1 · Łódź · café',
      bg: { bg: [248, 246, 240], fg: [22, 22, 24] },
    },
    {
      kind: 'label',
      box: { x: 100, y: 200, w: 140, h: 22 },
      size: 12,
      align: 'center',
      tr: 'BOTTOM POSITION',
      bg: { bg: [18, 18, 18], fg: [246, 246, 244] },
    },
  ]]]);

  assert.equal(winAnsi('VARIANT≡三 café č'), 'VARIANTE3 café c');

  // In-place non-destructive export
  const outBytes = await exportPdf(origBytes, pageMap, { mode: 'overlay', title: 'Letter Test' });
  const outDoc = await PDFDocument.load(outBytes);
  assert.equal(outDoc.getPageCount(), 1);
  const size = outDoc.getPage(0).getSize();
  assert.equal(size.width, 612, 'must preserve non-A4 US Letter width');
  assert.equal(size.height, 792, 'must preserve non-A4 US Letter height');
  assert.ok(outBytes.byteLength - origBytes.byteLength < 15000, 'vector overlay overhead must stay tiny');

  // Side-by-side spread export (no PNG rasterization)
  const spreadBytes = await exportPdf(origBytes, pageMap, { mode: 'spread', title: 'Spread Test' });
  const spreadDoc = await PDFDocument.load(spreadBytes);
  const spreadSize = spreadDoc.getPage(0).getSize();
  assert.equal(spreadSize.width, 1224, 'spread width should be 2x native Letter width');
  assert.equal(spreadSize.height, 792);
});

test('parallel model shard progress aggregates monotonically and resets after tiny metadata files', () => {
  const shards = new Map();
  // Small tokenizer finishes at 100% first; large weight shards must reset floor instead of staying stuck at 100%
  const tok = aggregateShardProgress(shards, { status: 'progress', file: 'tokenizer.json', loaded: 30, total: 30 }, 0);
  assert.equal(tok.pct, 100);
  const firstShard = aggregateShardProgress(shards, { status: 'progress', file: 'model_q4.onnx_data', loaded: 100, total: 2000 }, tok.pct);
  assert.ok(firstShard.pct < 20, `expected progress to reset when 2GB shard joins after tokenizer, got ${firstShard.pct}%`);

  const events = [
    { status: 'progress', file: 'model_q4.onnx_data', loaded: 500, total: 2000 },
    { status: 'progress', file: 'model_q4.onnx_data_1', loaded: 100, total: 1000 },
    { status: 'progress', file: 'model_q4.onnx_data', loaded: 1200, total: 2000 },
    { status: 'progress', file: 'model_q4.onnx_data_1', loaded: 400, total: 1000 },
    { status: 'done', file: 'model_q4.onnx_data_1' },
    { status: 'done', file: 'model_q4.onnx_data' },
  ];
  let prev = firstShard.pct;
  for (const ev of events) {
    const res = aggregateShardProgress(shards, ev, prev);
    assert.ok(res && res.pct >= prev, `progress must never move backward (${res?.pct} < ${prev})`);
    prev = res.pct;
  }
  assert.equal(prev, 100);
});

test('typography calibration measures median line pitch, justify, first-line indent, font hints, and paragraph splits', () => {
  // Calibrated OCR fontSize & real inter-line pitch
  const typo = measureTypography([
    { y0: 100, y1: 118, h: 18 },
    { y0: 121, y1: 139, h: 18 },
    { y0: 142, y1: 160, h: 18 },
  ], 'ocr');
  assert.equal(typo.pitch, 21);
  assert.ok(typo.fontSize >= 17.0 && typo.fontSize <= 19.2, `expected optical OCR fontSize ~18pt (~0.86*pitch), got ${typo.fontSize}`);
  assert.ok(typo.lineHeight >= 1.12 && typo.lineHeight <= 1.35, `expected real lineHeight ratio, got ${typo.lineHeight}`);

  // Justified paragraph with first-line indent + split before second paragraph
  const raw = [
    { text: 'Premier paragraphe avec un retrait initial clair', score: 0.98, x0: 145, y0: 100, x1: 760, y1: 122 },
    { text: 'qui continue sur toute la largeur de la colonne', score: 0.98, x0: 100, y0: 128, x1: 762, y1: 150 },
    { text: 'exactement alignée sur la marge droite du livre', score: 0.98, x0: 100, y0: 156, x1: 758, y1: 178 },
    { text: 'et se termine par une ligne courte.', score: 0.98, x0: 100, y0: 184, x1: 420, y1: 206 },
    // Second paragraph starts immediately below with fresh indent
    { text: 'Deuxième paragraphe distinct qui ne doit jamais', score: 0.98, x0: 145, y0: 214, x1: 760, y1: 236 },
    { text: 'être fusionné dans un seul bloc monolithique.', score: 0.98, x0: 100, y0: 242, x1: 520, y1: 264 },
  ];
  const blocks = groupOcrItems(raw, 900, 1274, 595, 842);
  assert.equal(blocks.length, 2, `expected 2 separate paragraphs, got ${blocks.length}`);
  assert.equal(blocks[0].align, 'justify');
  assert.ok(blocks[0].indent > 15, `expected first-line indent in PDF pts, got ${blocks[0].indent}`);
  assert.equal(blocks[0].lines.length, 4);

  // Digital PDF font hints (bold italic sans-serif)
  const vp = topLeftViewport(612, 792);
  const dig = extractDigitalBlocks({
    styles: { f1: { fontFamily: 'sans-serif' } },
    items: [
      { str: 'Ceci est un sous-titre en gras italique sans empattement pour vérifier les styles.', width: 420, fontName: 'Helvetica-BoldOblique', transform: [12, 0, 0, 12, 72, 700] },
    ],
  }, vp);
  assert.equal(dig.isDigital, true);
  assert.equal(dig.blocks[0].family, 'sans');
  assert.equal(dig.blocks[0].bold, true);
  assert.equal(dig.blocks[0].italic, true);
});

test('foreground ink sampler matches original ink color, boldness, halftone gray, and WCAG contrast', () => {
  const makeSolid = (w, h, [r, g, b]) => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      buf[i * 4] = r; buf[i * 4 + 1] = g; buf[i * 4 + 2] = b; buf[i * 4 + 3] = 255;
    }
    return buf;
  };
  // Paint slate-navy ink stripes inside a line box (heavy ~40% coverage -> bold)
  const w = 100, h = 60;
  const img = makeSolid(w, h, [248, 247, 244]);
  for (let y = 20; y < 38; y++) {
    for (let x = 14; x < 86; x++) {
      if (x % 5 < 2) { // 40% ink coverage
        const i = (y * w + x) * 4;
        img[i] = 32; img[i + 1] = 54; img[i + 2] = 92; // slate navy
      }
    }
  }
  const res = sampleBlockColors(img, w, h, { x: 10, y: 16, w: 80, h: 26 }, {
    lineBoxesPx: [{ x: 12, y: 18, w: 76, h: 22 }],
  });
  assert.equal(res.confident, true);
  assert.equal(res.bold, true, `expected bold on 40% coverage, inkRatio=${res.inkRatio}`);
  assert.ok(res.fg[2] > res.fg[0] + 30, `expected slate-navy ink hue preserved, got ${JSON.stringify(res.fg)}`);
  assert.ok(contrastRatio(res.bg, res.fg) >= 4.5, 'sampled ink must satisfy WCAG >= 4.5:1');

  // Light regular stroke (~16% coverage -> non-bold)
  const lightImg = makeSolid(w, h, [252, 252, 250]);
  for (let y = 20; y < 38; y++) {
    for (let x = 14; x < 86; x++) {
      if (x % 6 === 0) {
        const i = (y * w + x) * 4;
        lightImg[i] = 40; lightImg[i + 1] = 40; lightImg[i + 2] = 44;
      }
    }
  }
  const lightInk = sampleInkAndWeight(lightImg, w, h, [252, 252, 250], [{ x: 12, y: 18, w: 76, h: 22 }]);
  assert.equal(lightInk.bold, false, `expected non-bold on 16% coverage, inkRatio=${lightInk.inkRatio}`);
});

test('dynamic max_new_tokens scales with input length and concurrent pool bounds parallelism with cancel', async () => {
  assert.ok(estimateMaxTokens('EXERCICES') <= 60);
  assert.ok(estimateMaxTokens('a'.repeat(1200)) >= 550 && estimateMaxTokens('a'.repeat(5000)) === 768);

  let inFlight = 0, maxInFlight = 0;
  const done = [];
  await runConcurrentPool([1, 2, 3, 4, 5, 6], 3, async (item) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 15));
    done.push(item);
    inFlight--;
  });
  assert.equal(maxInFlight, 3);
  assert.equal(done.length, 6);

  let stoppedAt = 0;
  let cancel = false;
  await runConcurrentPool([1, 2, 3, 4, 5, 6], 2, async () => {
    stoppedAt++;
    cancel = true;
    await new Promise((r) => setTimeout(r, 10));
  }, () => cancel);
  assert.ok(stoppedAt <= 2, `cancel must prevent queueing remaining items, ran ${stoppedAt}`);
});

test('page-level typographic tier harmonization snaps same-size siblings, attaches short closing lines, and coordinates fitting', () => {
  // 1. OCR jitter across 2 same-font paragraphs + 1 single-line body paragraph + 1 large heading
  const blocks = harmonizeTiers([
    { id: 0, kind: 'prose', source: 'ocr', lines: [{ h: 15 }, { h: 14 }, { h: 15 }], size: 10.8, lineHeight: 1.42, pitch: 15.6, hasPitch: true },
    { id: 1, kind: 'prose', source: 'ocr', lines: [{ h: 13 }, { h: 13 }, { h: 14 }, { h: 13 }], size: 9.8, lineHeight: 1.48, pitch: 15.5, hasPitch: true },
    { id: 2, kind: 'prose', source: 'ocr', lines: [{ h: 16 }, { h: 13 }, { h: 17 }], size: 11.6, lineHeight: 1.38, pitch: 16.0, hasPitch: true },
    { id: 3, kind: 'prose', source: 'ocr', lines: [{ h: 14 }], size: 10.4, lineHeight: 1.24, pitch: 12.9, hasPitch: false },
    { id: 4, kind: 'prose', source: 'ocr', lines: [{ h: 28 }], size: 20.7, lineHeight: 1.24, pitch: 25.7, hasPitch: false },
  ]);
  // First 4 blocks share one body tier with identical canonical size & lineHeight
  assert.equal(blocks[0].tier, blocks[1].tier);
  assert.equal(blocks[0].tier, blocks[2].tier);
  assert.equal(blocks[0].tier, blocks[3].tier);
  assert.equal(blocks[0].size, blocks[1].size);
  assert.equal(blocks[0].size, blocks[2].size);
  assert.equal(blocks[0].size, blocks[3].size);
  assert.equal(blocks[0].lineHeight, blocks[3].lineHeight);
  // Distinct large heading stays in its own tier
  assert.notEqual(blocks[4].tier, blocks[0].tier);
  assert.ok(blocks[4].size > 19);

  // 2. Short lowercase closing line (smaller OCR h) stays attached to its paragraph instead of splitting off
  const raw = [
    { text: 'Tout d’abord, rappelez-vous que vous avez accès', score: 0.98, x0: 90, y0: 600, x1: 760, y1: 624 },
    { text: 'à la version la plus évoluée de cette méthode', score: 0.98, x0: 90, y0: 626, x1: 758, y1: 646 },
    { text: 'qui permet vraiment d’aller beaucoup', score: 0.98, x0: 90, y0: 650, x1: 755, y1: 675 },
    { text: 'plus loin et beaucoup plus vite.', score: 0.98, x0: 92, y0: 677, x1: 390, y1: 694 },
  ];
  const grouped = groupOcrItems(raw, 900, 1274, 595, 842);
  assert.equal(grouped.length, 1, `short lowercase closing line must stay inside paragraph, got ${grouped.length} blocks`);

  // 3. Safe vertical slack respects distance to next block below without colliding
  const slack = computeSafeSlack([
    { id: 1, kind: 'prose', size: 11, lineHeight: 1.35, box: { x: 50, y: 100, w: 450, h: 80 }, bg: { confident: true } },
    { id: 2, kind: 'prose', size: 11, lineHeight: 1.35, box: { x: 50, y: 196, w: 450, h: 80 }, bg: { confident: true } },
  ], 842);
  assert.ok(slack.get(1) > 8 && slack.get(1) <= 12, `expected safe slack ~12pt (gap=16 minus 4pt margin), got ${slack.get(1)}`);

  // 4. Coordinated tier fitting unifies modest sibling shrinks while isolating extreme cramped outliers
  const tierBlocks = [
    { id: 1, kind: 'prose', tier: 0, size: 11.4 },
    { id: 2, kind: 'prose', tier: 0, size: 11.4 },
    { id: 3, kind: 'prose', tier: 0, size: 11.4 },
    { id: 4, kind: 'prose', tier: 0, size: 11.4 },
  ];
  const fitted = new Map([[1, 11.4], [2, 10.2], [3, 11.4], [4, 7.0]]);
  const coord = coordinateTierSizes(tierBlocks, fitted, 0.82);
  assert.equal(coord.get(1), 10.2, 'siblings in tier harmonize to modest shrink 10.2');
  assert.equal(coord.get(2), 10.2);
  assert.equal(coord.get(3), 10.2);
  assert.equal(coord.get(4), 7.0, 'extreme cramped outlier (< 82% floor) stays isolated without crushing page');
});

test('art-direction invariants: white-on-mid-gray preservation, split-banner seam, relative boldness, and 1450-char paragraph cohesion', () => {
  const makeSolid = (w, h, [r, g, b]) => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      buf[i * 4] = r; buf[i * 4 + 1] = g; buf[i * 4 + 2] = b; buf[i * 4 + 3] = 255;
    }
    return buf;
  };

  // 1. White text on mid-gray panel must stay white (never flipped to black) and gently darken bg for contrast
  const gw = 120, gh = 60;
  const grayPanel = makeSolid(gw, gh, [152, 155, 157]);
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
  assert.equal(invRes.inverted, true, 'must detect light-on-mid-gray polarity');
  assert.ok(invRes.fg[0] > 240, `white-on-gray text must stay white, got ${JSON.stringify(invRes.fg)}`);
  assert.ok(invRes.bg[0] < 150, `mid-gray bg should darken gently for contrast, got ${JSON.stringify(invRes.bg)}`);
  assert.ok(contrastRatio(invRes.bg, invRes.fg) >= 3.4, 'inverted label must have legible contrast');

  // 2. Split top-banner / bottom-paper seam detection (e.g. header straddling bottom edge of gray bar)
  const bw = 160, bh = 70;
  const splitImg = makeSolid(bw, bh, [255, 255, 255]);
  for (let y = 0; y < 28; y++) {
    for (let x = 0; x < bw; x++) {
      const i = (y * bw + x) * 4;
      splitImg[i] = 156; splitImg[i + 1] = 159; splitImg[i + 2] = 161;
    }
  }
  const splitRes = sampleBlockColors(splitImg, bw, bh, { x: 40, y: 18, w: 80, h: 30 }, {
    preferSides: true,
    lineBoxesPx: [{ x: 42, y: 20, w: 76, h: 26 }],
  });
  assert.ok(splitRes.splitBg, 'should detect top-banner / bottom-paper seam');
  assert.ok(splitRes.splitBg.seamRatio > 0.2 && splitRes.splitBg.seamRatio < 0.5, `expected seam ~0.33, got ${splitRes.splitBg.seamRatio}`);

  // 3. Relative-to-body boldness harmonization keeps body prose regular while bolding heavy subheadings
  const weighted = harmonizeBlockWeights([
    { id: 1, kind: 'prose', source: 'ocr', tier: 0, text: 'A'.repeat(240), lines: [{}, {}, {}, {}], bold: false, bg: { inkRatio: 0.31 } },
    { id: 2, kind: 'prose', source: 'ocr', tier: 0, text: 'B'.repeat(240), lines: [{}, {}, {}, {}], bold: false, bg: { inkRatio: 0.39 } },
    { id: 3, kind: 'prose', source: 'ocr', tier: 0, text: 'Short bold subheading', lines: [{}], bold: false, bg: { inkRatio: 0.43 } },
    { id: 4, kind: 'prose', source: 'ocr', tier: 0, text: 'Regular single body line.', lines: [{}], bold: false, bg: { inkRatio: 0.32 } },
  ]);
  assert.equal(weighted[0].bold, false);
  assert.equal(weighted[1].bold, false, 'slightly darker body paragraph must stay regular relative to tier');
  assert.equal(weighted[2].bold, true, 'heavier short subheading must stay bold');
  assert.equal(weighted[3].bold, false, 'regular single-line body sentence must stay regular');

  // 4. 1,450-char continuous 20-line paragraph must NOT split artificially in the middle
  const longPara = Array.from({ length: 20 }, (_, i) => ({
    text: `Ligne numéro ${String(i + 1).padStart(2, '0')} d'un long paragraphe continu et bien justifié dans le livre.`,
    score: 0.98,
    x0: 100,
    y0: 100 + i * 24,
    x1: i === 19 ? 500 : 760,
    y1: 120 + i * 24,
  }));
  const longBlocks = groupOcrItems(longPara, 900, 1274, 595, 842);
  assert.equal(longBlocks.length, 1, `1,450-char continuous paragraph must stay 1 block, got ${longBlocks.length}`);
});

test('stress-pass regressions: 1-line paragraph split, double-spaced pitch cap, TOC acronym row, tight highlight bar, bold question subhead, non-Latin script flag', () => {
  // 1. Wide 1-line paragraph (>= 62% page width) followed by blank-line gap must NOT merge into next paragraph
  const progRaw = [
    { text: 'Fréquence : Quatre fois la première semaine. Trois fois par la suite.', score: 0.99, x0: 90, y0: 274, x1: 745, y1: 294 },
    { text: 'Principe de progression : À chaque séance, essayez d’ajouter une', score: 0.99, x0: 88, y0: 320, x1: 752, y1: 344 },
    { text: 'répétition à chaque série de chaque exercice.', score: 0.99, x0: 88, y0: 347, x1: 520, y1: 368 },
  ];
  const progBlocks = groupOcrItems(progRaw, 900, 1274, 595, 842);
  assert.equal(progBlocks.length, 2, `1-line paragraph across blank-line gap must stay distinct, got ${progBlocks.length}`);
  assert.equal(progBlocks[0].size, progBlocks[1].size, 'sibling body paragraphs must share canonical tier size');

  // 2. Loose/double-spaced pitch must never inflate optical OCR fontSize past line height
  const looseTypo = measureTypography([
    { y0: 100, y1: 116, h: 16 },
    { y0: 132, y1: 148, h: 16 },
  ], 'ocr');
  assert.ok(looseTypo.fontSize <= 16.5, `wide gap must not inflate fontSize, got ${looseTypo.fontSize}`);

  // 3. TOC entry with Title-Case + acronym + dotted leaders must stay prose (not bold centered sans label)
  const tocRaw = [
    { text: 'SOMMAIRE', score: 0.99, x0: 380, y0: 40, x1: 580, y1: 72 },
    { text: 'Introduction..', score: 0.99, x0: 170, y0: 300, x1: 360, y1: 325 },
    { text: 'Le B.A. BA...', score: 0.99, x0: 170, y0: 410, x1: 340, y1: 438 },
  ];
  const tocBlocks = groupOcrItems(tocRaw, 900, 1274, 595, 842);
  assert.equal(tocBlocks[0].kind, 'label', 'SOMMAIRE stays standalone label');
  assert.equal(tocBlocks[1].kind, 'prose');
  assert.equal(tocBlocks[2].kind, 'prose', 'Le B.A. BA... must remain TOC prose, not label');
  assert.equal(tocBlocks[1].size, tocBlocks[2].size, 'TOC rows must harmonize to identical tier size');

  // 4. Tightly-cropped gray highlight strip surrounded by white paper recovers gray bg instead of painting white
  const w = 140, h = 60;
  const img = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const inBar = x >= 14 && x < 126 && y >= 22 && y < 38;
      const isInk = inBar && y >= 24 && y < 36 && (x % 5 === 0);
      const v = isInk ? 30 : (inBar ? 170 : 255);
      img[i] = v; img[i + 1] = v; img[i + 2] = v; img[i + 3] = 255;
    }
  }
  const hiRes = sampleBlockColors(img, w, h, { x: 12, y: 20, w: 116, h: 20 }, {
    lineBoxesPx: [{ x: 14, y: 21, w: 112, h: 18 }],
  });
  assert.ok(hiRes.bg[0] >= 150 && hiRes.bg[0] <= 190, `tight gray highlight bar must recover gray bg (~170), got ${JSON.stringify(hiRes.bg)}`);
  assert.ok(hiRes.fg[0] < 60, `dark ink on gray highlight bar must stay dark, got ${JSON.stringify(hiRes.fg)}`);

  // 5. Bold 1-line question subheading stands out while regular 1-line period statement stays regular
  const qWeighted = harmonizeBlockWeights([
    { id: 1, kind: 'prose', source: 'ocr', tier: 0, text: 'Body paragraph text repeated across lines.', lines: [{}, {}, {}], bold: false, bg: { inkRatio: 0.34 } },
    { id: 2, kind: 'prose', source: 'ocr', tier: 0, text: 'Que faire quand vous stagnez ?', lines: [{}], bold: false, bg: { inkRatio: 0.44 } },
    { id: 3, kind: 'prose', source: 'ocr', tier: 0, text: 'Regular single sentence ending in period.', lines: [{}], bold: false, bg: { inkRatio: 0.33 } },
  ]);
  assert.equal(qWeighted[1].bold, true, 'heavy 1-line question subheading must stay bold');
  assert.equal(qWeighted[2].bold, false, 'regular 1-line sentence must stay regular');

  // 6. Short-syllable dehyphenation + non-Latin export notice detection
  assert.equal(dehyphenate(['marre de ce ni-', 'veau entier.']), 'marre de ce niveau entier.');
  assert.equal(isNonLatinLang('ja'), true);
  assert.equal(isNonLatinLang('ar'), true);
  assert.equal(isNonLatinLang('ru'), true);
  assert.equal(isNonLatinLang('zh-CN'), true);
  assert.equal(isNonLatinLang('en'), false);
  assert.equal(isNonLatinLang('fr'), false);
});

test('justified narrow-column OCR merges 1-letter words across wide gaps while dropping standalone ornaments and preserving tables/choices', () => {
  const canvasW = 900, canvasH = 1274, pageW = 595, pageH = 842;
  const toCx = (pt) => pt * (canvasW / pageW);
  const toCy = (pt) => pt * (canvasH / pageH);

  // Synthetic narrow-justified OCR column (w = 170 pt, x = 87..257 pt) with 1.21x–1.30x refH word gaps:
  // Line 1: "Tenez-vous" (87..190) + gap 19.5pt (1.30x refH=15) + "à" (209.5..223.5) + gap 17.5pt (1.21x refH=14.5) + "la" (241..257)
  // Line 2: "barre." (87..132) above 2 full-width 170pt column lines, plus standalone ornament "C" (34pt) & page number "440".
  const raw = [
    { text: 'C', score: 0.99, x0: toCx(87), y0: toCy(70), x1: toCx(113), y1: toCy(104) },
    { text: 'Tenez-vous', score: 0.99, x0: toCx(87), y0: toCy(140), x1: toCx(190), y1: toCy(155) },
    { text: 'à', score: 0.98, x0: toCx(209.5), y0: toCy(140.25), x1: toCx(223.5), y1: toCy(154.75) },
    { text: 'la', score: 0.98, x0: toCx(241), y0: toCy(140.25), x1: toCx(257), y1: toCy(154.75) },
    { text: 'barre.', score: 0.99, x0: toCx(87), y0: toCy(158), x1: toCx(132), y1: toCy(173) },
    { text: 'Gardez toujours les coudes', score: 0.98, x0: toCx(87), y0: toCy(176), x1: toCx(257), y1: toCy(191) },
    { text: 'alignés sous vos épaules.', score: 0.98, x0: toCx(87), y0: toCy(194), x1: toCx(257), y1: toCy(209) },
    { text: '440', score: 0.99, x0: toCx(87), y0: toCy(790), x1: toCx(114), y1: toCy(804) },
  ];

  const blocks = groupOcrItems(raw, canvasW, canvasH, pageW, pageH);
  const firstBlk = blocks.find((b) => /Tenez-vous/.test(b.text));
  assert.ok(firstBlk, 'justified line starting with "Tenez-vous" must exist');
  assert.equal(firstBlk.text, 'Tenez-vous à la barre.', `1-letter word "à" must merge onto the same line with "la" and "barre.", got "${firstBlk.text}"`);
  assert.equal(firstBlk.lines.length, 2, `expected 2 lines ("Tenez-vous à la" + "barre."), got ${firstBlk.lines.length}`);
  assert.ok(
    firstBlk.lines[0].w >= 165,
    `line 1 must span full justified column width (~170pt) including "à" and "la", got w=${firstBlk.lines[0].w}`
  );
  assert.ok(
    !blocks.some((b) => b.text.trim() === 'la' || b.text.trim().length <= 2),
    `trailing short word "la" must not split into an orphan block, got: ${JSON.stringify(blocks.map((b) => b.text))}`
  );
  assert.ok(!blocks.some((b) => /^\s*C\s*$/.test(b.text)), 'standalone large single-letter ornament "C" must stay dropped');
  assert.ok(!blocks.some((b) => b.text.includes('440')), 'standalone numeric page number "440" must stay dropped');

  // Guardrail 1: multi-choice a)/b)/c) row at 1.92x gap remains strictly separated from each other and question prompt
  const mcRaw = [
    { text: '1. Quel est votre objectif principal pour cette première phase ?', score: 0.97, x0: 80, y0: 420, x1: 810, y1: 446 },
    { text: 'a) Renforcer la posture', score: 0.97, x0: 80, y0: 454, x1: 290, y1: 480 },
    { text: 'b) Améliorer le souffle', score: 0.97, x0: 340, y0: 454, x1: 550, y1: 480 },
    { text: 'c) Gagner en souplesse', score: 0.97, x0: 600, y0: 454, x1: 810, y1: 480 },
  ];
  const mcBlocks = groupOcrItems(mcRaw, canvasW, canvasH, pageW, pageH);
  const qBlk = mcBlocks.find((b) => /Quel est votre objectif/.test(b.text));
  const aBlk = mcBlocks.find((b) => /Renforcer la posture/.test(b.text));
  const bBlk = mcBlocks.find((b) => /Améliorer le souffle/.test(b.text));
  const cBlk = mcBlocks.find((b) => /Gagner en souplesse/.test(b.text));
  assert.ok(qBlk && aBlk && bBlk && cBlk, 'all multi-choice prompt and options must be present');
  assert.equal(new Set([qBlk.id, aBlk.id, bBlk.id, cBlk.id]).size, 4, 'multi-choice a)/b)/c) at 1.92x must stay strictly separated');

  // Guardrail 2: 3-column OCR data table remains strictly separated per cell in row-major order
  const tblRows = [
    ['Aliment', 'Protéines', 'Glucides'],
    ['Lentilles vertes', 'Neuf grammes', 'Vingt-deux grammes'],
    ['Flocons avoine', 'Treize grammes', 'Soixante grammes'],
    ['Amandes douces', 'Vingt grammes', 'Dix grammes'],
  ];
  const colXs = [[80, 290], [340, 560], [610, 830]];
  const tblRaw = [];
  for (let r = 0; r < tblRows.length; r++) {
    const y0 = 260 + r * 48;
    for (let c = 0; c < 3; c++) {
      tblRaw.push({ text: tblRows[r][c], score: 0.97, x0: colXs[c][0], y0, x1: colXs[c][1], y1: y0 + 22 });
    }
  }
  const tblBlocks = groupOcrItems(tblRaw, canvasW, canvasH, pageW, pageH);
  const expectedCells = tblRows.flat();
  assert.equal(tblBlocks.filter((b) => expectedCells.filter((cell) => b.text.includes(cell)).length > 1).length, 0, '3-column OCR table cells must not merge');
  const cellIdxs = expectedCells.map((cell) => tblBlocks.findIndex((b) => b.text === cell));
  assert.ok(cellIdxs.every((i) => i >= 0), `all 12 OCR table cells must remain separate, got indices ${JSON.stringify(cellIdxs)}`);
  for (let i = 1; i < cellIdxs.length; i++) {
    assert.ok(cellIdxs[i] > cellIdxs[i - 1], `3-column OCR table must preserve row-major order, got ${JSON.stringify(cellIdxs)}`);
  }
});

test('bidirectional splitBg detects top-text banner with 1-px AA bottom overhang, preserves bottom-text seam, and exports cleanly', async () => {
  const makeSolid = (w, h, [r, g, b]) => {
    const buf = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      buf[i * 4] = r; buf[i * 4 + 1] = g; buf[i * 4 + 2] = b; buf[i * 4 + 3] = 255;
    }
    return buf;
  };

  // 1. Top-text gray banner (y=0..27, ~78%) with white uppercase label ink + 1-px AA row (y=28) + white paper overhang (y=29..35)
  const tw = 180, th = 36;
  const topImg = makeSolid(tw, th, [252, 252, 252]);
  for (let y = 0; y <= 27; y++) {
    for (let x = 0; x < tw; x++) {
      const i = (y * tw + x) * 4;
      topImg[i] = 158; topImg[i + 1] = 158; topImg[i + 2] = 158;
    }
  }
  for (let x = 0; x < tw; x++) {
    const i = (28 * tw + x) * 4;
    topImg[i] = 196; topImg[i + 1] = 196; topImg[i + 2] = 196;
  }
  // Paint white uppercase label strokes inside top banner band (x=36..144, y=4..24)
  for (let y = 4; y <= 24; y++) {
    for (let x = 36; x < 144; x++) {
      if (x % 4 === 0 || ((y === 4 || y === 14 || y === 24) && x % 2 === 0)) {
        const i = (y * tw + x) * 4;
        topImg[i] = 250; topImg[i + 1] = 250; topImg[i + 2] = 250;
      }
    }
  }
  const topRes = sampleBlockColors(topImg, tw, th, { x: 30, y: 0, w: 120, h: 36 }, {
    preferSides: true,
    lineBoxesPx: [{ x: 32, y: 2, w: 116, h: 32 }],
  });
  assert.ok(topRes.splitBg, 'must detect splitBg on top-text banner with bottom overhang');
  assert.equal(topRes.splitBg.textRegion, 'top', `expected textRegion="top", got ${JSON.stringify(topRes.splitBg)}`);
  assert.ok(
    topRes.splitBg.seamRatio >= 0.72 && topRes.splitBg.seamRatio <= 0.86,
    `expected seamRatio in [0.72, 0.86], got ${topRes.splitBg.seamRatio}`
  );
  assert.ok(
    topRes.splitBg.bottom.every((v) => v >= 235),
    `bottom overhang color must stay near white (>=235), got ${JSON.stringify(topRes.splitBg.bottom)}`
  );
  assert.ok(
    contrastRatio(topRes.splitBg.top, topRes.fg) >= 3.4,
    `top banner contrast must be >= 3.4, got ${contrastRatio(topRes.splitBg.top, topRes.fg).toFixed(2)}`
  );
  assert.ok(topRes.fg[0] > 220, `white label ink on gray banner must stay light, got ${JSON.stringify(topRes.fg)}`);

  // 2. Existing bottom-text split banner (ratio ~ 0.33) still yields textRegion === 'bottom'
  const bw = 160, bh = 70;
  const botImg = makeSolid(bw, bh, [255, 255, 255]);
  for (let y = 0; y < 28; y++) {
    for (let x = 0; x < bw; x++) {
      const i = (y * bw + x) * 4;
      botImg[i] = 156; botImg[i + 1] = 159; botImg[i + 2] = 161;
    }
  }
  const botRes = sampleBlockColors(botImg, bw, bh, { x: 40, y: 18, w: 80, h: 30 }, {
    preferSides: true,
    lineBoxesPx: [{ x: 42, y: 20, w: 76, h: 26 }],
  });
  assert.ok(botRes.splitBg, 'bottom-text split banner must still detect splitBg');
  assert.equal(botRes.splitBg.textRegion, 'bottom', `expected textRegion="bottom", got ${JSON.stringify(botRes.splitBg)}`);
  assert.ok(botRes.splitBg.seamRatio > 0.25 && botRes.splitBg.seamRatio < 0.45, `expected bottom-text seamRatio ~0.33, got ${botRes.splitBg.seamRatio}`);

  // 3. exportPdf cleanly exports a block with splitBg { top, bottom, seamRatio: 0.8, textRegion: 'top' }
  const src = await PDFDocument.create();
  const font = await src.embedFont(StandardFonts.Helvetica);
  const p = src.addPage([595, 842]);
  p.drawText('EXERCICES', { x: 240, y: 804, size: 14, font, color: rgb(1, 1, 1) });
  const origBytes = await src.save();

  const pageMap = new Map([[1, [{
    id: 0,
    kind: 'label',
    box: { x: 220, y: 24, w: 155, h: 24 },
    size: 13,
    align: 'center',
    family: 'sans',
    bold: true,
    tr: 'EXERCISES',
    bg: {
      bg: [128, 128, 128],
      fg: [255, 255, 255],
      confident: true,
      inverted: true,
      splitBg: { top: [128, 128, 128], bottom: [252, 252, 252], seamRatio: 0.8, textRegion: 'top' },
    },
  }]]]);

  for (const mode of ['overlay', 'spread']) {
    const outBytes = await exportPdf(origBytes, pageMap, { mode, title: 'Top-Text Split Banner Test' });
    assert.ok(outBytes instanceof Uint8Array && outBytes.byteLength > 100, `${mode} export must emit valid PDF bytes`);
    const reloaded = await PDFDocument.load(outBytes);
    assert.equal(reloaded.getPageCount(), 1, `${mode} exported PDF must reload with 1 page`);
    const sz = reloaded.getPage(0).getSize();
    assert.equal(sz.width, mode === 'spread' ? 1190 : 595, `${mode} must preserve page width`);
    assert.equal(sz.height, 842, `${mode} must preserve page height`);
  }
});

test('PP-OCRv6 CacheStorage fetch wrapper, engine language reuse, and cached model detection', async () => {
  assert.equal(OCR_MODEL_CACHE_NAME, 'paddleocr-cache-v1');

  const DET_URL = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv6_small_det_onnx_infer.tar';
  const REC_URL = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/official_inference_model/paddle3.0.0/PP-OCRv6_small_rec_onnx_infer.tar';
  const POST_URL = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/upload';
  const URL_404 = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/missing.tar';
  const URL_500 = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/error.tar';
  const URL_OPAQUE = 'https://paddle-model-ecology.bj.bcebos.com/paddlex/opaque.tar';

  const makeMockCache = ({ failPut = false, initialUrls = [] } = {}) => {
    const store = new Map();
    const normKey = (req) => (typeof req === 'string' ? req : (req instanceof URL ? req.href : req?.url || ''));
    for (const u of initialUrls) {
      store.set(u, { bytes: new Uint8Array([1, 2, 3]), status: 200, statusText: 'OK', headers: [['content-type', 'application/x-tar']] });
    }
    return {
      store,
      async match(req) {
        const entry = store.get(normKey(req));
        if (!entry) return null;
        return new Response(entry.bytes.slice(), {
          status: entry.status,
          statusText: entry.statusText,
          headers: new Headers(entry.headers),
        });
      },
      async put(req, res) {
        if (failPut) {
          const err = new Error('Storage quota exceeded');
          err.name = 'QuotaExceededError';
          throw err;
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        store.set(normKey(req), {
          bytes,
          status: res.status,
          statusText: res.statusText || 'OK',
          headers: [...res.headers.entries()],
        });
      },
      async keys() {
        return [...store.keys()].map((u) => new Request(u));
      },
    };
  };

  // 1. createCachedOcrFetch: cold miss -> persist -> warm hit (0 fetch calls) + POST/404/500/opaque/quota/fallback
  const detPayload = new Uint8Array([0x50, 0x50, 0x06, 0x00, 0xde, 0xad, 0xbe, 0xef, 0x42]);
  const postPayload = new Uint8Array([10, 20, 30, 40]);
  const errPayload = new TextEncoder().encode('not found');
  const mockCache = makeMockCache();
  const openedNames = [];
  const hitUrls = [];
  const missUrls = [];
  let fetchCalls = 0;

  const fetchImpl = async (input, init = {}) => {
    fetchCalls++;
    const url = typeof input === 'string' ? input : (input instanceof URL ? input.href : input?.url || '');
    const method = String(init?.method || 'GET').toUpperCase();
    if (url === URL_404) return new Response(errPayload, { status: 404, statusText: 'Not Found' });
    if (url === URL_500) return new Response('server error', { status: 500, statusText: 'Internal Server Error' });
    if (url === URL_OPAQUE) {
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        type: 'opaque',
        headers: new Headers(),
        async arrayBuffer() { return detPayload.buffer.slice(0); },
      };
    }
    if (method === 'POST') {
      return new Response(postPayload.slice(), { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    }
    return new Response(detPayload.slice(), {
      status: 200,
      statusText: 'OK',
      headers: {
        'content-type': 'application/x-tar',
        'content-length': String(detPayload.byteLength),
        etag: '"det-v6-etag"',
        'last-modified': 'Wed, 01 Jan 2026 00:00:00 GMT',
      },
    });
  };

  const cachedFetch = createCachedOcrFetch({
    fetchImpl,
    openCache: async (name) => { openedNames.push(name); return mockCache; },
    onCacheHit: (u) => hitUrls.push(u),
    onCacheMiss: (u) => missUrls.push(u),
  });

  // Cold miss
  const r1 = await cachedFetch(DET_URL);
  assert.equal(r1.status, 200);
  assert.equal(fetchCalls, 1, 'cold GET miss must invoke fetchImpl once');
  assert.deepEqual(new Uint8Array(await r1.arrayBuffer()), detPayload, 'cold miss must return exact payload bytes');
  assert.equal(r1.headers.get('content-type'), 'application/x-tar');
  assert.equal(r1.headers.get('etag'), '"det-v6-etag"');
  assert.equal(mockCache.store.has(DET_URL), true, '200 GET response must persist in Cache');
  assert.deepEqual(missUrls, [DET_URL]);
  assert.deepEqual(hitUrls, []);
  assert.ok(openedNames.every((n) => n === OCR_MODEL_CACHE_NAME), `expected cache name ${OCR_MODEL_CACHE_NAME}, got ${JSON.stringify(openedNames)}`);

  // Warm hit (string URL + URL instance): 0 fetchImpl calls
  const r2 = await cachedFetch(DET_URL);
  assert.equal(r2.status, 200);
  assert.equal(fetchCalls, 1, 'warm GET hit must make 0 fetchImpl calls');
  assert.deepEqual(new Uint8Array(await r2.arrayBuffer()), detPayload, 'warm hit must return exact payload bytes');
  assert.equal(r2.headers.get('content-type'), 'application/x-tar');
  assert.equal(r2.headers.get('etag'), '"det-v6-etag"');

  const r3 = await cachedFetch(new URL(DET_URL));
  assert.equal(fetchCalls, 1, 'warm GET hit via URL instance must make 0 fetchImpl calls');
  assert.deepEqual(new Uint8Array(await r3.arrayBuffer()), detPayload);
  assert.deepEqual(hitUrls, [DET_URL, DET_URL]);

  // POST bypasses cache (both on already-cached URL and fresh URL)
  const rPostCached = await cachedFetch(DET_URL, { method: 'POST', body: 'ping' });
  assert.equal(fetchCalls, 2, 'POST to cached URL must bypass cache and hit fetchImpl');
  assert.deepEqual(new Uint8Array(await rPostCached.arrayBuffer()), postPayload);

  const rPostFresh = await cachedFetch(POST_URL, { method: 'POST', body: 'data' });
  assert.equal(fetchCalls, 3, 'POST to fresh URL must hit fetchImpl');
  assert.deepEqual(new Uint8Array(await rPostFresh.arrayBuffer()), postPayload);
  assert.equal(mockCache.store.has(POST_URL), false, 'POST response must never be stored in Cache');

  // HTTP 404 / 500 not cached
  const r404a = await cachedFetch(URL_404);
  assert.equal(r404a.status, 404);
  assert.equal(mockCache.store.has(URL_404), false, 'HTTP 404 must not be cached');
  const callsAfter404 = fetchCalls;
  const r404b = await cachedFetch(URL_404);
  assert.equal(r404b.status, 404);
  assert.equal(fetchCalls, callsAfter404 + 1, 'repeat GET on 404 must hit fetchImpl again');

  const r500a = await cachedFetch(URL_500);
  assert.equal(r500a.status, 500);
  assert.equal(mockCache.store.has(URL_500), false, 'HTTP 500 must not be cached');
  const callsAfter500 = fetchCalls;
  const r500b = await cachedFetch(URL_500);
  assert.equal(r500b.status, 500);
  assert.equal(fetchCalls, callsAfter500 + 1, 'repeat GET on 500 must hit fetchImpl again');

  // Opaque response not cached
  const rOpaque = await cachedFetch(URL_OPAQUE);
  assert.equal(rOpaque.type, 'opaque');
  assert.equal(mockCache.store.has(URL_OPAQUE), false, 'opaque response must not be cached');

  // QuotaExceededError in cache.put() must NOT fail the fetch
  const quotaCache = makeMockCache({ failPut: true });
  const quotaFetch = createCachedOcrFetch({
    fetchImpl,
    openCache: async () => quotaCache,
  });
  const rQuota = await quotaFetch(DET_URL);
  assert.equal(rQuota.status, 200);
  assert.deepEqual(new Uint8Array(await rQuota.arrayBuffer()), detPayload, 'QuotaExceededError in cache.put must still return exact bytes');
  assert.equal(quotaCache.store.size, 0);

  // Missing or throwing openCache falls back cleanly to fetchImpl
  for (const brokenOpen of [
    async () => null,
    async () => { throw new Error('CacheStorage unavailable'); },
    null,
  ]) {
    const fallbackFetch = createCachedOcrFetch({ fetchImpl, openCache: brokenOpen });
    const rf = await fallbackFetch(DET_URL);
    assert.equal(rf.status, 200);
    assert.deepEqual(new Uint8Array(await rf.arrayBuffer()), detPayload, 'fallback fetch must return exact bytes when openCache fails/absent');
  }

  // 2. shouldReuseOcrEngine
  assert.equal(shouldReuseOcrEngine('fr', 'en', 'PP-OCRv6'), true);
  assert.equal(shouldReuseOcrEngine('ja', 'de', 'PP-OCRv6'), true);
  assert.equal(shouldReuseOcrEngine('fr', 'en'), true, 'default ocrVersion must be PP-OCRv6');
  assert.equal(shouldReuseOcrEngine('fr', 'fr', 'PP-OCRv5'), true);
  assert.equal(shouldReuseOcrEngine('fr', 'en', 'PP-OCRv5'), false);
  assert.equal(shouldReuseOcrEngine(null, 'fr', 'PP-OCRv6'), false);
  assert.equal(shouldReuseOcrEngine('fr', '', 'PP-OCRv6'), false);

  // 3. hasCachedOcrModels
  const emptyCache = makeMockCache();
  assert.equal(await hasCachedOcrModels(async () => emptyCache), false, 'empty cache must return false');

  const detOnlyCache = makeMockCache({ initialUrls: [DET_URL] });
  assert.equal(await hasCachedOcrModels(async () => detOnlyCache), false, 'det-only cache must return false');

  const recOnlyCache = makeMockCache({ initialUrls: [REC_URL] });
  assert.equal(await hasCachedOcrModels(async () => recOnlyCache), false, 'rec-only cache must return false');

  let checkedName = null;
  const bothCache = makeMockCache({ initialUrls: [DET_URL, REC_URL] });
  assert.equal(
    await hasCachedOcrModels(async (name) => { checkedName = name; return bothCache; }),
    true,
    'cache with both PP-OCRv6 det and rec tars must return true'
  );
  assert.equal(checkedName, OCR_MODEL_CACHE_NAME);

  assert.equal(
    await hasCachedOcrModels(async () => { throw new Error('CacheStorage blocked'); }),
    false,
    'throwing openCache must safely return false'
  );
  assert.equal(await hasCachedOcrModels(), false, 'absent global caches in Node must safely return false');
});

test('warm local worker Cancel preserves ready worker while cold Cancel terminates it', async () => {
  const prevWorker = globalThis.Worker;
  const hasPrevWorker = Object.prototype.hasOwnProperty.call(globalThis, 'Worker');
  const workers = [];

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

  globalThis.Worker = FakeWorker;
  try {
    resetWorker();
    const localCfg = { provider: 'local', sourceLang: 'fr', targetLang: 'en' };

    // 1. Cold worker (not yet ready): Cancel with keepWorker = isLocalWorkerReady() (false) terminates worker
    const pCold = translateText('Bonjour', localCfg);
    assert.equal(workers.length, 1);
    assert.equal(isLocalWorkerReady(), false);
    cancelActive('Cancelled', { keepWorker: isLocalWorkerReady() });
    await assert.rejects(pCold, /Cancelled/);
    assert.equal(workers[0].terminated, true, 'cold Cancel must terminate unready worker');
    assert.equal(isLocalWorkerReady(), false);

    // 2. Warm worker (after ready phase): Cancel with keepWorker = isLocalWorkerReady() (true) keeps worker alive
    const pWarm = translateText('Bonsoir', localCfg);
    assert.equal(workers.length, 2);
    const warmWorker = workers[1];
    warmWorker.onmessage({ data: { type: 'phase', phase: 'ready' } });
    assert.equal(isLocalWorkerReady(), true);

    cancelActive('Cancelled', { keepWorker: isLocalWorkerReady() });
    await assert.rejects(pWarm, /Cancelled/);
    assert.equal(warmWorker.terminated, false, 'warm Cancel must NOT terminate ready WebGPU worker');
    assert.equal(isLocalWorkerReady(), true, 'warm worker must stay ready after Cancel');
    assert.ok(
      warmWorker.posted.some((m) => m.type === 'cancel' && Array.isArray(m.ids) && m.ids.length === 1),
      `warm Cancel must post cancel message to worker, got: ${JSON.stringify(warmWorker.posted)}`
    );

    // 3. Subsequent translation reuses exact same warm worker without respawning
    const pNext = translateText('Merci', localCfg);
    assert.equal(workers.length, 2, 'follow-up translation must reuse warm worker');
    const reqMsg = warmWorker.posted.at(-1);
    warmWorker.onmessage({ data: { id: reqMsg.id, text: 'Thanks' } });
    assert.equal(await pNext, 'Thanks');
  } finally {
    resetWorker();
    if (hasPrevWorker) globalThis.Worker = prevWorker;
    else delete globalThis.Worker;
  }
});

test('narrow-column zero-gap OCR paragraphs and semicolon bullets split cleanly while wrapped lines and abbreviations stay unified', () => {
  const canvasW = 900, canvasH = 1274, pageW = 595, pageH = 842;
  const toCx = (pt) => pt * (canvasW / pageW);
  const toCy = (pt) => pt * (canvasH / pageH);
  const mkLine = (text, x0, y0, x1, h) => ({
    text,
    score: 0.98,
    x0: toCx(x0),
    y0: toCy(y0),
    x1: toCx(x1),
    y1: toCy(y0 + h),
  });

  // 1. Narrow column (w=166pt, refH=17pt -> w/refH=9.76 < 10) with zero extra paragraph gap:
  // closing line leaves rightGap=32pt (< 2.5*refH=42.5pt), next line's short first word ("Les" / "Un") fits -> must split into 3 paragraphs.
  const narrowColRaw = [
    mkLine('Positionnez vos mains fermement', 87, 120.0, 253, 17.0),
    mkLine('sur le bord stable du support et', 87, 139.5, 253, 17.0),
    mkLine('au-dessus de la barre.', 87, 159.0, 221, 17.0),
    mkLine('Les coudes restent toujours proches du', 87, 178.5, 253, 17.0),
    mkLine('corps en fin de série.', 87, 198.0, 210, 17.0),
    mkLine('Un rythme lent et maîtrisé améliore', 87, 217.5, 253, 17.0),
    mkLine('nettement la posture globale.', 87, 237.0, 225, 17.0),
  ];
  const narrowBlocks = groupOcrItems(narrowColRaw, canvasW, canvasH, pageW, pageH);
  assert.equal(narrowBlocks.length, 3, `expected 3 narrow-column zero-gap paragraphs, got ${narrowBlocks.length}: ${JSON.stringify(narrowBlocks.map((b) => b.text))}`);
  assert.match(narrowBlocks[0].text, /^Positionnez.*au-dessus de la barre\.$/);
  assert.match(narrowBlocks[1].text, /^Les coudes.*corps en fin de série\.$/);
  assert.match(narrowBlocks[2].text, /^Un rythme.*posture globale\.$/);

  // 2. Semicolon-terminated OCR bullet items (where "•" was omitted by OCR) with zero vertical gap and lowercase starts -> must split into 3 items.
  const bulletRaw = [
    mkLine('inspirez calmement lors de la descente', 87, 120, 297, 15.0),
    mkLine('sans cambrer le dos ;', 87, 138, 222, 15.0),
    mkLine('en gardant les épaules basses durant la', 87, 156, 297, 15.0),
    mkLine('phase de poussée ;', 87, 174, 212, 15.0),
    mkLine('puis revenez lentement en position haute', 87, 192, 297, 15.0),
    mkLine('sans bloquer les articulations.', 87, 210, 245, 15.0),
  ];
  const bulletBlocks = groupOcrItems(bulletRaw, canvasW, canvasH, pageW, pageH);
  assert.equal(bulletBlocks.length, 3, `expected 3 separate semicolon bullet items, got ${bulletBlocks.length}: ${JSON.stringify(bulletBlocks.map((b) => b.text))}`);
  assert.match(bulletBlocks[0].text, /sans cambrer le dos ;$/);
  assert.match(bulletBlocks[1].text, /^en gardant.*phase de poussée ;$/);
  assert.match(bulletBlocks[2].text, /^puis revenez.*articulations\.$/);

  // 3. Anti-false-split guard 1: wrapped mid-paragraph sentence ending in "." where next line's first word ("Progressivement") does NOT fit in rightGap -> stays 1 block.
  const wrappedRaw = [
    mkLine('Les exercices doivent être réalisés', 87, 120.0, 257, 16.5),
    mkLine('avec une technique irréprochable.', 87, 139.0, 230, 16.5),
    mkLine('Progressivement augmentez le nombre', 87, 158.0, 257, 16.5),
    mkLine('de répétitions à chaque séance.', 87, 177.0, 224, 16.5),
  ];
  const wrappedBlocks = groupOcrItems(wrappedRaw, canvasW, canvasH, pageW, pageH);
  assert.equal(wrappedBlocks.length, 1, `wrapped mid-paragraph line whose first word cannot fit must stay unified, got ${wrappedBlocks.length}: ${JSON.stringify(wrappedBlocks.map((b) => b.text))}`);
  assert.equal(wrappedBlocks[0].lines.length, 4);

  // 4. Anti-false-split guard 2: common abbreviations (p., Dr., cf., M.) followed by lowercase/number continuation stay unified even when rightGap fits next token.
  const abbrevRaw = [
    mkLine('Consultez les recommandations détaillées', 87, 120.0, 297, 15.0),
    mkLine('dans le manuel pratique p.', 87, 137.5, 266, 15.0),
    mkLine('42 selon les travaux menés par le Dr.', 87, 155.0, 266, 15.0),
    mkLine('de la clinique sportive locale cf.', 87, 172.5, 266, 15.0),
    mkLine('le protocole décrit par M.', 87, 190.0, 266, 15.0),
    mkLine('et ses collègues en annexe finale.', 87, 207.5, 245, 15.0),
  ];
  const abbrevBlocks = groupOcrItems(abbrevRaw, canvasW, canvasH, pageW, pageH);
  assert.equal(abbrevBlocks.length, 1, `abbreviations (p., Dr., cf., M.) followed by lowercase/number must stay unified, got ${abbrevBlocks.length}: ${JSON.stringify(abbrevBlocks.map((b) => b.text))}`);
  assert.equal(abbrevBlocks[0].lines.length, 6);
});

test('session resume helpers (resolveInitialPage, resolveInitialView) and accent-insensitive searchDocumentPages', () => {
  // 1. ALLOWED_ZOOM_MODES
  assert.deepEqual([...ALLOWED_ZOOM_MODES], ['fit-width', 'fit-page', '0.75', '1', '1.25', '1.5', '2']);
  assert.equal(Object.isFrozen(ALLOWED_ZOOM_MODES), true);

  // 2. resolveInitialPage
  assert.equal(resolveInitialPage(3, 7, 10), 3, 'explicit page wins over saved page');
  assert.equal(resolveInitialPage('4', 7, 10), 4, 'numeric string explicit page is accepted');
  assert.equal(resolveInitialPage(99, 7, 10), 10, 'explicit page clamps to totalPages');
  assert.equal(resolveInitialPage(2.9, 7, 10), 2, 'fractional explicit page truncates');
  assert.equal(resolveInitialPage(null, 6, 10), 6, 'null explicit falls back to saved page');
  assert.equal(resolveInitialPage(undefined, 15, 10), 10, 'saved page clamps to totalPages');
  assert.equal(resolveInitialPage('', '5', 10), 5, 'empty string explicit falls back to saved page');
  assert.equal(resolveInitialPage(0, 6, 10), 6, 'non-positive explicit falls back to saved page');
  assert.equal(resolveInitialPage(-3, 6, 10), 6, 'negative explicit falls back to saved page');
  assert.equal(resolveInitialPage(NaN, 6, 10), 6, 'NaN explicit falls back to saved page');
  assert.equal(resolveInitialPage(null, 0, 10), 1, 'non-positive saved falls back to 1');
  assert.equal(resolveInitialPage(null, null, 10), 1, 'missing both falls back to 1');
  assert.equal(resolveInitialPage(3, 5, 0), 1, 'invalid totalPages=0 returns 1');
  assert.equal(resolveInitialPage(3, 5, -4), 1, 'negative totalPages returns 1');
  assert.equal(resolveInitialPage(3, 5, NaN), 1, 'NaN totalPages returns 1');

  // 3. resolveInitialView
  for (const z of ALLOWED_ZOOM_MODES) {
    assert.deepEqual(resolveInitialView({ zoomMode: z, sideBySide: true }), { zoomMode: z, sideBySide: true });
  }
  assert.deepEqual(resolveInitialView({ zoomMode: '1.25', sideBySide: false }), { zoomMode: '1.25', sideBySide: false });
  assert.deepEqual(resolveInitialView({ zoomMode: 1.5, sideBySide: 1 }), { zoomMode: '1.5', sideBySide: true });
  assert.deepEqual(resolveInitialView({ zoomMode: '3.0', sideBySide: true }), { zoomMode: 'fit-width', sideBySide: true });
  assert.deepEqual(resolveInitialView({ zoomMode: 'invalid' }), { zoomMode: 'fit-width', sideBySide: false });
  assert.deepEqual(resolveInitialView(null), { zoomMode: 'fit-width', sideBySide: false });
  assert.deepEqual(resolveInitialView(undefined), { zoomMode: 'fit-width', sideBySide: false });

  // 4. searchDocumentPages: NFD accent-insensitive match, tr-over-src priority, hidden skip, ascending page order, exact snippet slice, Map vs Array
  const pagesMap = new Map([
    [5, {
      blocks: [
        { id: 0, text: 'Gardez les épaules détendues en bas.', tr: 'Keep your shoulders relaxed at the bottom.' },
        { id: 1, text: 'Bloc masqué sur les épaules.', tr: 'Hidden block mentioning epaule.', hidden: true },
      ],
    }],
    [1, {
      blocks: [
        { id: 2, text: 'Texte original avec épaules alignées.', tr: 'Translated text about épaules alignment.' },
      ],
    }],
    [3, {
      blocks: [
        {
          id: 4,
          text: 'Introduction très longue avant le mot clé afin de vérifier le fenêtrage du texte autour des épaules pendant la montée complète de exercice.',
          tr: 'Very long translated sentence without the French keyword here.',
        },
      ],
    }],
  ]);

  assert.deepEqual(searchDocumentPages(pagesMap, ''), []);
  assert.deepEqual(searchDocumentPages(pagesMap, '   \t\n '), []);

  const hits = searchDocumentPages(pagesMap, 'epaule', { contextChars: 24 });
  assert.equal(hits.length, 3, `expected 3 non-hidden hits across pages 1, 3, 5, got ${hits.length}: ${JSON.stringify(hits)}`);
  assert.deepEqual(hits.map((h) => h.page), [1, 3, 5], 'hits must be sorted ascending by page number');

  // Page 1: both tr & text match -> prefers tr (1 hit only)
  assert.equal(hits[0].blockId, 2);
  assert.equal(hits[0].field, 'tr');
  assert.equal(hits[0].fullText, 'Translated text about épaules alignment.');
  assert.equal(hits[0].snippet.slice(hits[0].matchStart, hits[0].matchEnd), 'épaule');

  // Page 3: tr does not match, falls back to src with windowed snippet & exact slice indices
  assert.equal(hits[1].blockId, 4);
  assert.equal(hits[1].field, 'src');
  assert.equal(hits[1].snippet.slice(hits[1].matchStart, hits[1].matchEnd), 'épaule');
  assert.ok(hits[1].snippet.startsWith('…') && hits[1].snippet.endsWith('…'), `long match should be windowed with ellipses, got ${JSON.stringify(hits[1].snippet)}`);

  // Page 5: block 1 is hidden (skipped), block 0 falls back to src
  assert.equal(hits[2].blockId, 0);
  assert.equal(hits[2].field, 'src');
  assert.equal(hits[2].snippet.slice(hits[2].matchStart, hits[2].matchEnd), 'épaule');

  // Array input produces identical results & maxResults caps output
  const pagesArr = [...pagesMap.entries()].map(([page, entry]) => ({ page, blocks: entry.blocks }));
  assert.deepEqual(searchDocumentPages(pagesArr, 'ÉPAULE', { contextChars: 24 }), hits);
  assert.equal(searchDocumentPages(pagesArr, 'epaule', { maxResults: 2 }).length, 2);
});
