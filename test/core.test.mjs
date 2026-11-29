import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts, rgb } from '../vendor/pdf-lib.esm.min.js';
import { extractDigitalBlocks, groupOcrItems, dehyphenate, isNoiseText } from '../layout.js';
import { sampleBlockColors } from '../background.js';
import {
  parseGlossary, lookupGlossaryExact, glossaryNoteFor,
  cleanOutput, isRefusal, buildTranslateGemmaMessages, aggregateShardProgress,
} from '../prompt.js';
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

  // Dynamic TranslateGemma locale mapping + trailing Terminology note
  const msgs = buildTranslateGemmaMessages('Faites 3 séries.', { sourceLang: 'fr', targetLang: 'en', glossaryNote: 'séries=sets' });
  assert.equal(msgs[0].content[0].source_lang_code, 'fr_FR');
  assert.equal(msgs[0].content[0].target_lang_code, 'en');
  assert.match(msgs[0].content[0].text, /\n\nTerminology: séries=sets$/);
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
