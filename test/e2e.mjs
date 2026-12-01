// Deterministic headless browser E2E invariant harness (zero copyrighted fixtures, zero npm deps).
// Enforces the exact production _headers CSP against synthetic digital and image-only scan PDFs.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';
import {
  PDFDocument, StandardFonts, rgb, degrees,
  PDFName, PDFArray, PDFDict, PDFRawStream,
} from '../vendor/pdf-lib.esm.min.js';
import { contrastRatio } from '../background.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findBrowser() {
  const candidates = [
    process.env.BROWSER,
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/brave-browser',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chromium/Brave browser found; set BROWSER=/path/to/browser');
}

function readProductionCsp() {
  const raw = fs.readFileSync(path.join(ROOT, '_headers'), 'utf8');
  const m = raw.match(/Content-Security-Policy:\s*(.+)/);
  assert.ok(m, '_headers must declare Content-Security-Policy');
  return m[1].trim();
}

async function makeLetterDigitalPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);
  // 90-degree rotated margin text (must be filtered out)
  p.drawText('MARGINHEAD', { x: 24, y: 320, size: 14, font: bold, rotate: degrees(90), color: rgb(0.4, 0.4, 0.4) });
  p.drawText('DOCUMENT NUMERIQUE LETTER', { x: 72, y: 740, size: 14, font: bold, color: rgb(0.1, 0.1, 0.1) });
  const left = [
    'Ceci est la colonne de gauche au format',
    'US Letter avec une largeur réelle pour',
    'vérifier le découpage en deux colonnes.',
  ];
  left.forEach((l, i) => p.drawText(l, { x: 72, y: 695 - i * 16, size: 11, font, color: rgb(0.1, 0.1, 0.1) }));
  const right = [
    'La colonne droite contient un entraî-',
    'nement simple avec des répétitions et',
    'des accents français sans utiliser OCR.',
  ];
  right.forEach((l, i) => p.drawText(l, { x: 330, y: 695 - i * 16, size: 11, font, color: rgb(0.1, 0.1, 0.1) }));
  return doc.save();
}

async function makeTwoPageDigitalPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of [1, 2]) {
    const p = doc.addPage([612, 792]);
    p.drawText(`Page ${n}: Voici un paragraphe numérique complet pour tester la reprise de lecture.`, {
      x: 72, y: 700, size: 12, font, color: rgb(0.1, 0.1, 0.1),
    });
  }
  return doc.save();
}

async function makeScanPdfFromJpeg(jpgBytes) {
  const doc = await PDFDocument.create();
  const jpg = await doc.embedJpg(jpgBytes);
  const p = doc.addPage([595, 842]);
  p.drawImage(jpg, { x: 0, y: 0, width: 595, height: 842 });
  return doc.save();
}

async function makeScanWithStampPdf(jpgBytes) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const jpg = await doc.embedJpg(jpgBytes);
  const p = doc.addPage([595, 842]);
  p.drawImage(jpg, { x: 0, y: 0, width: 595, height: 842 });
  // Tiny 8pt bottom-margin text stamp ("Scan 2026", 4 alpha chars) just above the 8% edge heuristic
  // so raw getTextContent yields 4 substantive alpha chars and detectFullPageImage is required for OCR routing.
  p.drawText('Scan 2026', { x: 42, y: 74, size: 8, font, color: rgb(0.35, 0.35, 0.35) });
  return doc.save();
}

async function makeMultiColumnExpandPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);

  // Solid dark header banner with crisp white label
  p.drawRectangle({ x: 54, y: 716, width: 504, height: 36, color: rgb(0.11, 0.14, 0.19) });
  p.drawText('ANALYSE ARCHITECTURALE', { x: 204, y: 729, size: 13, font: bold, color: rgb(0.97, 0.97, 0.96) });

  const leftParas = [
    [
      'La conception modulaire permet une',
      'évolution maîtrisée des composants',
      'critiques sans compromettre la',
      'stabilité globale du système.',
    ],
    [
      'Chaque couche expose un contrat clair',
      'vérifiable hors ligne afin de détecter',
      'immédiatement toute régression de mise',
      'en page ou de contraste visuel.',
    ],
    [
      "Le moteur d'ajustement typographique",
      'harmonise la taille des paragraphes',
      'voisins pour préserver un rythme',
      'de lecture fluide et équilibré.',
    ],
  ];
  const rightParas = [
    [
      "L'exécution locale dans le navigateur",
      'garantit que les documents privés ne',
      "quittent jamais l'appareil de",
      "l'utilisateur durant l'analyse.",
    ],
    [
      'Le cache indexé par empreinte binaire',
      'évite de retraduire les pages déjà',
      'traitées même lorsque le fichier est',
      'renommé ou déplacé sur le disque.',
    ],
    [
      "L'export vectoriel non destructif",
      'conserve intactes les images sources',
      'tout en superposant une typographie',
      "nette et fidèle à l'original.",
    ],
  ];
  const paraTops = [682, 612, 542];
  leftParas.forEach((lines, pi) => {
    lines.forEach((line, li) => {
      p.drawText(line, { x: 54, y: paraTops[pi] - li * 15, size: 11, font, color: rgb(0.1, 0.1, 0.12) });
    });
  });
  rightParas.forEach((lines, pi) => {
    lines.forEach((line, li) => {
      p.drawText(line, { x: 322, y: paraTops[pi] - li * 15, size: 11, font, color: rgb(0.1, 0.1, 0.12) });
    });
  });

  // Lower warm-cream callout box with full-width summary paragraph
  p.drawRectangle({ x: 54, y: 365, width: 504, height: 74, color: rgb(0.95, 0.93, 0.88) });
  p.drawText('Résumé technique : tous les blocs traduits doivent éviter tout chevauchement,', {
    x: 70, y: 414, size: 11, font: bold, color: rgb(0.12, 0.14, 0.18),
  });
  p.drawText('respecter un contraste WCAG élevé et tenir dans leur cadre sans débordement.', {
    x: 70, y: 398, size: 11, font: bold, color: rgb(0.12, 0.14, 0.18),
  });
  return doc.save();
}

const EXPAND_40_TRANSLATIONS = [
  ['ANALYSE ARCHITECTURALE', 'DETAILED ARCHITECTURAL OVERVIEW'],
  ['La conception modulaire', 'Modular architectural design enables controlled evolution of all critical runtime components across iterations without ever compromising the overall structural stability of the entire system.'],
  ['Chaque couche expose', 'Every isolated architectural layer exposes an explicit contract that can be deterministically verified offline in order to immediately detect any layout collision, clipping, or visual contrast regression early.'],
  ["Le moteur d'ajustement", 'The adaptive typography fitting engine carefully harmonizes the rendered font size across neighboring paragraphs so that every page preserves a calm, balanced, and comfortable reading rhythm.'],
  ["L'exécution locale", "Strictly local execution directly inside the user's browser guarantees that private PDF documents never leave the local device at any point during rendering, extraction, or translation work."],
  ['Le cache indexé', 'The content-addressed IndexedDB cache completely avoids re-translating previously processed document pages even whenever the underlying PDF file has been renamed or relocated elsewhere on local disk.'],
  ["L'export vectoriel", 'Non-destructive vector PDF export preserves every original compressed scan image stream completely untouched while overlaying crisp, legible typography faithful to the source page geometry.'],
  ['Résumé technique', 'Technical summary note: all translated overlay blocks on every page must strictly maintain zero pairwise geometric overlap, satisfy high WCAG contrast ratios, and remain cleanly bounded inside their frames without overflow.'],
];

async function makeNonLatinSourcePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);
  p.drawText('Chapitre premier: apercu general et principes fondamentaux du systeme.', {
    x: 72, y: 700, size: 13, font: bold, color: rgb(0.1, 0.1, 0.1),
  });
  p.drawText('Bonjour le monde dans ce systeme moderne de traduction de documents.', {
    x: 72, y: 610, size: 12, font, color: rgb(0.1, 0.1, 0.1),
  });
  p.drawText("Introduction complete a l'architecture et a la conception technique.", {
    x: 72, y: 520, size: 12, font, color: rgb(0.1, 0.1, 0.1),
  });
  return doc.save();
}

async function makeSparseChapterPdf() {
  const doc = await PDFDocument.create();
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);
  p.drawText('Chapter 1', { x: 72, y: 620, size: 16, font: bold, color: rgb(0.1, 0.1, 0.1) });
  p.drawText('Foundations', { x: 72, y: 584, size: 24, font: bold, color: rgb(0.1, 0.1, 0.1) });
  return doc.save();
}

async function makeThirtyPageDigitalPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= 30; n++) {
    const p = doc.addPage([612, 792]);
    p.drawText(`Page ${n}: Voici le texte numerique complet de la page numero ${n} pour valider le lot borne en memoire.`, {
      x: 54, y: 710, size: 11, font, color: rgb(0.1, 0.1, 0.1),
    });
  }
  return doc.save();
}

const ARCHETYPES_TABLE_CELLS = [
  ['Composant actif', 'Active module'],
  ['Latence médiane', 'Median latency'],
  ['Débit maximal', 'Max throughput'],
  ['Moteur stockage', 'Storage engine'],
  ['12 millisecondes', '12 milliseconds'],
  ['4800 requêtes', '4800 requests'],
  ['Cache distribué', 'Shared cache'],
  ['18 millisecondes', '18 milliseconds'],
  ['9200 requêtes', '9200 requests'],
];

async function makeArchetypesPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);

  // 1) Drop-cap intro paragraph: 28pt "L" beside 11pt opening lines, line 3 wrapping beneath.
  p.drawText('L', { x: 64, y: 701, size: 28, font: bold, color: ink });
  p.drawText('es systèmes distribués modernes assurent la tolérance aux pannes.', { x: 86, y: 716, size: 11, font, color: ink });
  p.drawText('Ils répliquent chaque état critique sur plusieurs serveurs distants', { x: 86, y: 701, size: 11, font, color: ink });
  p.drawText('afin de maintenir une disponibilité continue face aux défaillances.', { x: 64, y: 686, size: 11, font, color: ink });

  // 2) 3x3 table with aligned columns and narrow (~15-24pt, ~20pt typical) cell gutters.
  const colX = [64, 165, 269];
  const rowY = [580, 556, 532];
  for (let r = 0; r < 3; r++) {
    const f = r === 0 ? bold : font;
    for (let c = 0; c < 3; c++) {
      const [cellText] = ARCHETYPES_TABLE_CELLS[r * 3 + c];
      p.drawText(cellText, { x: colX[c], y: rowY[r], size: 11, font: f, color: ink });
    }
  }

  // 3) Lower body prose (11pt) immediately above a tight 8pt bottom footnote (15pt baseline pitch).
  p.drawText('Les protocoles de consensus maintiennent la cohérence globale des journaux distribués', {
    x: 64, y: 240, size: 11, font, color: ink,
  });
  p.drawText('même lorsque plusieurs noeuds subissent des partitions réseau prolongées [1].', {
    x: 64, y: 225, size: 11, font, color: ink,
  });
  p.drawText('1. Voir Lamport (1998) sur le consensus tolérant aux pannes byzantines dans les', {
    x: 64, y: 210, size: 8, font, color: ink,
  });
  p.drawText('réseaux asynchrones à grande échelle avec délais de transmission variables.', {
    x: 64, y: 199, size: 8, font, color: ink,
  });
  return doc.save();
}

const RTL_AR_EXPECTED = [
  'الفصل الأول: مقدمة في الأنظمة الموزعة',
  'تتيح الخوارزميات الحديثة معالجة متوازية عالية الكفاءة.',
];

async function makeRtlSourcePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);

  p.drawText('Chapitre premier : introduction aux systèmes distribués modernes', {
    x: 72, y: 700, size: 14, font: bold, color: ink,
  });
  p.drawText('Les algorithmes modernes permettent un traitement parallèle', {
    x: 72, y: 630, size: 12, font, color: ink,
  });
  p.drawText('efficace et fiable sur des architectures distribuées.', {
    x: 72, y: 612, size: 12, font, color: ink,
  });
  return doc.save();
}

const BATCH6_PAIRS = [
  [
    'Bloc un : le coordinateur distribue les requêtes entre les serveurs actifs.',
    'Block one: the coordinator distributes requests across active servers.',
  ],
  [
    'Bloc deux : chaque noeud valide les sommes de contrôle avant écriture.',
    'Block two: each node validates checksums before writing data.',
  ],
  [
    'Bloc trois : la réplication asynchrone réduit la latence de lecture.',
    'Block three: asynchronous replication lowers read latency.',
  ],
  [
    'Bloc quatre : les journaux compacts accélèrent la reprise après panne.',
    'Block four: compacted logs accelerate recovery after failure.',
  ],
  [
    'Bloc cinq : le cache local conserve les résultats validés sans réseau.',
    'Block five: the local cache retains verified results offline.',
  ],
  [
    'Bloc six : la télémétrie confirme la stabilité complète du système.',
    'Block six: telemetry confirms complete stability of the system.',
  ],
];

async function makeBatchSixBlockPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  const ys = [700, 610, 520, 430, 340, 250];
  BATCH6_PAIRS.forEach(([src], idx) => {
    p.drawText(src, { x: 64, y: ys[idx], size: 11, font, color: rgb(0.1, 0.1, 0.12) });
  });
  return doc.save();
}

const BATCH_MARKER_RE = /<<<(\d+)>>>\s*([\s\S]*?)(?=(?:\r?\n)*<<<\d+>>>|$)/g;

function makeBatchAwareMock(translateSingle, { onBatch = null, onSingle = null } = {}) {
  return (user) => {
    const raw = String(user || '');
    const matches = [...raw.matchAll(BATCH_MARKER_RE)];
    if (matches.length > 0) {
      if (onBatch) onBatch(matches);
      return matches.map((m) => `<<<${m[1]}>>>\n${translateSingle(m[2].trim())}`).join('\n\n');
    }
    if (onSingle) onSingle(raw);
    return translateSingle(raw);
  };
}

function checkDomVisualInvariants(domBlocks) {
  const overlaps = [];
  for (let i = 0; i < domBlocks.length; i++) {
    for (let j = i + 1; j < domBlocks.length; j++) {
      const a = domBlocks[i];
      const b = domBlocks[j];
      const overlapW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const overlapH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (overlapW > 1 && overlapH > 1) {
        overlaps.push({ a: a.id, b: b.id, overlapW: +overlapW.toFixed(2), overlapH: +overlapH.toFixed(2) });
      }
    }
  }
  const overflows = [];
  for (const b of domBlocks) {
    if (b.scrollHeight > b.clientHeight + 2 || b.scrollWidth > b.clientWidth + 2) {
      overflows.push({
        id: b.id, cls: b.cls, fontSize: b.fontSize,
        scrollH: b.scrollHeight, clientH: b.clientHeight,
        scrollW: b.scrollWidth, clientW: b.clientWidth,
        sample: b.text.slice(0, 48),
      });
    }
  }
  const lowContrast = [];
  for (const b of domBlocks) {
    const bg = parseCssRgb(b.backgroundColor);
    const fg = parseCssRgb(b.color);
    if (!bg || bg.alpha < 0.95 || !fg || fg.alpha < 0.95) {
      lowContrast.push({ id: b.id, reason: 'non-opaque-color', bg: b.backgroundColor, bgImg: b.backgroundImage, fg: b.color });
      continue;
    }
    const ratio = contrastRatio(bg.rgb, fg.rgb);
    if (ratio < 4.5) {
      lowContrast.push({ id: b.id, ratio: +ratio.toFixed(2), bg: b.backgroundColor, fg: b.color });
    }
  }
  return { overlaps, overflows, lowContrast };
}

function parseCssRgb(str) {
  const m = String(str || '').match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  const alpha = m[4] === undefined ? 1 : Number(m[4]);
  return { rgb: [Number(m[1]), Number(m[2]), Number(m[3])], alpha };
}

async function inspectPdfPageOps(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);
  const contents = page.node.Contents();
  if (!contents) {
    return { fillCount: 0, textOps: 0, doOps: 0, doNames: [], imageXObjectCount: 0, imageDoOps: 0 };
  }
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  const chunks = [];
  for (const ref of refs) {
    const stream = doc.context.lookup(ref);
    if (stream instanceof PDFRawStream) {
      const hasFilter = !!stream.dict.lookup(PDFName.of('Filter'));
      const data = hasFilter ? inflateSync(stream.contents) : stream.contents;
      chunks.push(Buffer.from(data).toString('latin1'));
    }
  }
  const raw = chunks.join('\n');
  const fillCount = (raw.match(/(?:^|\s)(?:h\s+f\*?|re\s+f\*?)(?=\s|$)/gm) || []).length;
  const textOps = (raw.match(/(?:>|\]|\))\s*T[jJ]\b/g) || []).length;
  const doNames = [];
  for (const m of raw.matchAll(/\/([^\s/[\]()<>]+)\s+Do\b/g)) {
    doNames.push(m[1]);
  }
  const imageXObjNames = new Set();
  const resources = page.node.Resources?.();
  const rawXObj = resources?.get?.(PDFName.of('XObject'));
  const xObjDict = rawXObj ? doc.context.lookup(rawXObj) : null;
  if (xObjDict instanceof PDFDict) {
    for (const [k, v] of xObjDict.entries()) {
      const obj = doc.context.lookup(v);
      const subtype = obj?.dict?.lookup?.(PDFName.of('Subtype'));
      if (subtype === PDFName.of('Image')) {
        const name = (typeof k.decodeText === 'function' ? k.decodeText() : String(k)).replace(/^\//, '');
        imageXObjNames.add(name);
      }
    }
  }
  const imageXObjectCount = imageXObjNames.size;
  const imageDoOps = doNames.filter((name) => imageXObjNames.has(name)).length;
  return { fillCount, textOps, doOps: doNames.length, doNames, imageXObjectCount, imageDoOps };
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
};

test('headless browser E2E invariants under production _headers CSP', { timeout: 240000 }, async (t) => {
  const browserBin = findBrowser();
  const csp = readProductionCsp();
  const letterBytes = await makeLetterDigitalPdf();
  const fixtures = {
    '/fixtures/letter.pdf': letterBytes,
    '/fixtures/letter-renamed-copy.pdf': letterBytes,
    '/fixtures/two.pdf': await makeTwoPageDigitalPdf(),
    '/fixtures/multicolumn-expand.pdf': await makeMultiColumnExpandPdf(),
    '/fixtures/nonlatin.pdf': await makeNonLatinSourcePdf(),
    '/fixtures/sparse-chapter.pdf': await makeSparseChapterPdf(),
    '/fixtures/thirty.pdf': await makeThirtyPageDigitalPdf(),
    '/fixtures/archetypes.pdf': await makeArchetypesPdf(),
    '/fixtures/rtl-source.pdf': await makeRtlSourcePdf(),
    '/fixtures/batch6.pdf': await makeBatchSixBlockPdf(),
    '/fixtures/scan.pdf': null,
    '/fixtures/scan-with-stamp.pdf': null,
  };
  const apiCalls = [];
  let failNextApi = false;
  let apiDelayMs = 70;
  let inFlightApi = 0;
  let maxConcurrentApi = 0;
  const defaultMockTranslate = makeBatchAwareMock((seg) => `[EN] ${seg}`);
  let mockTranslate = defaultMockTranslate;

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/mock/v1/chat/completions') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST,OPTIONS' });
        return res.end();
      }
      if (failNextApi) {
        failNextApi = false;
        res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('Simulated upstream 500');
      }
      inFlightApi++;
      if (inFlightApi > maxConcurrentApi) maxConcurrentApi = inFlightApi;
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        apiCalls.push(body);
        if (apiDelayMs > 0) await new Promise((r) => setTimeout(r, apiDelayMs));
        const user = body.messages.find((m) => m.role === 'user')?.content || '';
        const content = mockTranslate(user, body);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
      } finally {
        inFlightApi--;
      }
    }
    if (fixtures[u.pathname]) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': fixtures[u.pathname].byteLength });
      return res.end(Buffer.from(fixtures[u.pathname]));
    }
    const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
    const full = path.resolve(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full)) { res.writeHead(404); return res.end('not found'); }
    const data = fs.readFileSync(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Content-Length': data.byteLength,
      'Content-Security-Policy': csp,
    });
    res.end(data);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-tr-e2e-'));
  const modelCacheDir = path.join(os.tmpdir(), 'pdf-translator-e2e-models');
  fs.mkdirSync(modelCacheDir, { recursive: true });
  const dbgPort = 19500 + Math.floor(Math.random() * 400);
  const child = spawn(browserBin, [
    '--headless=new',
    `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,1000',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--enable-unsafe-webgpu',
    'about:blank',
  ], { stdio: 'ignore' });

  let ws;
  const pageErrors = [];
  try {
    let wsUrl = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
        wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
        if (wsUrl) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(wsUrl, 'headless browser CDP endpoint must come up');

    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    async function fetchCachedModel(url) {
      const name = path.basename(new URL(url).pathname).replace(/[^a-zA-Z0-9._-]/g, '_');
      const dst = path.join(modelCacheDir, name);
      if (fs.existsSync(dst) && fs.statSync(dst).size > 100000) return fs.readFileSync(dst);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await fetch(url);
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const buf = Buffer.from(await r.arrayBuffer());
          fs.writeFileSync(dst, buf);
          return buf;
        } catch (err) {
          if (attempt === 2) throw err;
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    }

    let seq = 0;
    const inflight = new Map();
    const cdp = (method, params = {}) => new Promise((res, rej) => {
      const id = ++seq;
      inflight.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.onmessage = (ev) => {
      const d = JSON.parse(ev.data);
      if (d.id && inflight.has(d.id)) {
        const p = inflight.get(d.id);
        inflight.delete(d.id);
        if (d.error) p.rej(new Error(d.error.message));
        else p.res(d.result);
      } else if (d.method === 'Fetch.requestPaused') {
        const { requestId, request } = d.params;
        fetchCachedModel(request.url)
          .then((buf) => cdp('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/x-tar' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: buf.toString('base64'),
          }))
          .catch(() => cdp('Fetch.continueRequest', { requestId }).catch(() => {}));
      } else if (d.method === 'Runtime.exceptionThrown') {
        pageErrors.push(`EXCEPTION: ${d.params.exceptionDetails.text} ${d.params.exceptionDetails.exception?.description || ''}`);
      } else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') {
        const txt = d.params.entry.text || '';
        if (!txt.includes('onnxruntime') && !txt.includes('status of 500') && !txt.includes('status of 404')) {
          pageErrors.push(`LOG: ${txt}`);
        }
      }
    };
    const evalJs = async (expr) => {
      const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const waitFor = async (expr, ms = 60000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (await evalJs(`Boolean(${expr})`)) return;
        await new Promise((r) => setTimeout(r, 150));
      }
      const st = await evalJs(`document.getElementById('status')?.textContent`);
      throw new Error(`Timeout waiting for ${expr}; status=${st}`);
    };

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Log.enable');
    await cdp('DOM.enable');
    await cdp('Fetch.enable', { patterns: [{ urlPattern: 'https://paddle-model-ecology.bj.bcebos.com/*' }] });

    // Generate deterministic 0-text-layer JPEG scan PDF using browser canvas (zero extra deps).
    const scanJpegB64 = await evalJs(`(() => {
      const c = document.createElement('canvas');
      c.width = 900; c.height = 1274;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height);
      // Thin horizontal dark bar with crisp white caption
      g.fillStyle = '#222224'; g.fillRect(60, 120, 780, 44);
      g.fillStyle = '#f6f6f4'; g.font = 'bold 26px Helvetica, Arial, sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('POSITION BASSE', 450, 142);
      // French prose with diacritics below the bar
      g.fillStyle = '#141414'; g.font = '26px Georgia, serif'; g.textAlign = 'left';
      g.fillText('Pour protéger le dos, gardez le ventre', 90, 340);
      g.fillText('bien gainé et légèrement rentré durant', 90, 384);
      g.fillText('toutes les répétitions de cet exercice.', 90, 428);
      return c.toDataURL('image/jpeg', 0.92).split(',')[1];
    })()`);
    const scanJpegBuf = Buffer.from(scanJpegB64, 'base64');
    fixtures['/fixtures/scan.pdf'] = await makeScanPdfFromJpeg(scanJpegBuf);
    fixtures['/fixtures/scan-with-stamp.pdf'] = await makeScanWithStampPdf(scanJpegBuf);

    const installExportSpy = `(() => {
      window.__lastExportB64 = null;
      const orig = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        blob.arrayBuffer().then((buf) => {
          const u8 = new Uint8Array(buf);
          const chunks = [];
          for (let i = 0; i < u8.length; i += 0x8000) {
            chunks.push(String.fromCharCode(...u8.subarray(i, i + 0x8000)));
          }
          window.__lastExportB64 = btoa(chunks.join(''));
        });
        return orig(blob);
      };
    })()`;

    const navigateAndWait = async (url, readyExpr, ms = 60000) => {
      try { await evalJs(`window.__e2eNavLeaving = true`); } catch {}
      await cdp('Page.navigate', { url });
      await waitFor(`window.__e2eNavLeaving !== true && document.getElementById('bootOverlay')?.hidden === true && (${readyExpr})`, ms);
    };

    const clearIdb = async () => {
      await navigateAndWait(`${base}/`, `document.getElementById('file')?.disabled === false`);
      await evalJs(`new Promise((res, rej) => {
        const del = indexedDB.deleteDatabase('pdf-translator-v2');
        del.onsuccess = () => res(true);
        del.onerror = () => rej(del.error);
        del.onblocked = () => res(true);
      })`);
    };

    const collectOverlayBlocks = () => evalJs(`(() => {
      return [...document.querySelectorAll('#overlay .blk')].map((el, idx) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return {
          idx,
          id: el.dataset.blockId || String(idx),
          cls: el.className,
          src: el.title || '',
          text: el.textContent || '',
          dir: el.dir || '',
          direction: cs.direction || '',
          textAlign: cs.textAlign || '',
          visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
          left: r.left,
          right: r.right,
          top: r.top,
          bottom: r.bottom,
          width: r.width,
          height: r.height,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          fontSize: cs.fontSize,
          backgroundColor: cs.backgroundColor,
          backgroundImage: cs.backgroundImage,
          color: cs.color,
        };
      }).filter((b) => b.visible);
    })()`);

    await t.test('0-6. core reader, OCR scan, settings, errors, and WebGPU CTA invariants', async () => {
    pageErrors.length = 0;
    mockTranslate = defaultMockTranslate;
    apiDelayMs = 70;
    // --- 0. Corrupt/evicted IndexedDB regression (0 stores at current DB_VERSION) ---
    await cdp('Page.navigate', { url: `${base}/` });
    await waitFor(`document.getElementById('bootOverlay')?.hidden === true`);
    await evalJs(`new Promise((res, rej) => {
      const del = indexedDB.deleteDatabase('pdf-translator-v2');
      del.onsuccess = del.onerror = () => {
        const req = indexedDB.open('pdf-translator-v2', 2);
        req.onupgradeneeded = () => { /* intentionally leave 0 object stores */ };
        req.onsuccess = () => { req.result.close(); res(true); };
        req.onerror = () => rej(req.error);
      };
    })`);

    // --- 1. Real <input type="file"> upload of synthetic US Letter (612x792) 2-column digital PDF ---
    const letterUploadPath = path.join(userDataDir, 'long-sample-document-filename-check.pdf');
    fs.writeFileSync(letterUploadPath, fixtures['/fixtures/letter.pdf']);
    await cdp('Page.navigate', { url: `${base}/?source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('bootOverlay')?.hidden === true && document.getElementById('file')?.disabled === false && (document.getElementById('srcLang')?.options?.length || 0) > 0`);
    assert.equal(await evalJs(`document.getElementById('cfgPill').textContent`), 'FR→EN · Custom API');

    // Slide-over Settings drawer opens and closes via Esc
    await evalJs(`document.getElementById('btnSettings').click()`);
    await waitFor(`document.getElementById('drawer')?.hidden === false`);
    await evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(`document.getElementById('drawer')?.hidden === true`);

    const rootDoc = await cdp('DOM.getDocument');
    const fileInput = await cdp('DOM.querySelector', { nodeId: rootDoc.root.nodeId, selector: '#file' });
    await cdp('DOM.setFileInputFiles', { nodeId: fileInput.nodeId, files: [letterUploadPath] });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('stageWrap').hidden && !document.getElementById('btnTranslate').disabled`);
    assert.equal(await evalJs(`document.getElementById('noticeBar').hidden`), true, 'corrupt IDB must self-heal silently without load error');
    const healedStores = await evalJs(`new Promise((res, rej) => {
      const req = indexedDB.open('pdf-translator-v2');
      req.onsuccess = () => { const names = [...req.result.objectStoreNames].sort(); req.result.close(); res(names); };
      req.onerror = () => rej(req.error);
    })`);
    assert.deepEqual(healedStores, ['docs', 'pages', 'translations'], 'self-healed IndexedDB must recreate all 3 object stores');
    assert.equal(await evalJs(`document.getElementById('file').value`), '', 'file input should reset after load so re-selecting works');
    await evalJs(installExportSpy);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);

    const digital = await evalJs(`(() => {
      const c = document.getElementById('page');
      const blks = [...document.querySelectorAll('#overlay .blk')].map((el) => ({ src: el.title, tr: el.textContent, x: parseFloat(el.style.left), w: parseFloat(el.style.width) }));
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }));
      const peekOn = document.getElementById('overlay').classList.contains('peeking');
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }));
      const peekOff = !document.getElementById('overlay').classList.contains('peeking');
      const w0 = parseFloat(c.style.width);
      document.getElementById('btnZoomIn').click();
      const wIn = parseFloat(c.style.width);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
      const wReset = parseFloat(c.style.width);
      return { ratio: +(c.width / c.height).toFixed(3), outlineHidden: document.getElementById('btnOutline').hidden, blks, peekOn, peekOff, w0, wIn, wReset };
    })()`);

    assert.ok(Math.abs(digital.ratio - 612 / 792) < 0.01, `expected Letter ratio 0.773, got ${digital.ratio}`);
    assert.equal(digital.outlineHidden, true);
    assert.equal(digital.peekOn, true);
    assert.equal(digital.peekOff, true);
    assert.ok(digital.wIn > digital.w0 && digital.wReset === digital.w0, `zoom must grow and reset cleanly (${JSON.stringify(digital)})`);
    assert.ok(digital.blks.length >= 2, 'should separate columns');
    assert.ok(!digital.blks.some((b) => b.src.includes('MARGINHEAD')), 'rotated margin text must be dropped');
    assert.ok(digital.blks.some((b) => b.src.includes('entraînement')), 'hyphenated word must be joined');
    assert.equal(apiCalls.at(-1).thinking, undefined, '?api= must not leak DeepSeek thinking parameter');
    assert.deepEqual(apiCalls.at(-1).chat_template_kwargs, { enable_thinking: false });

    // Overlay font selector switches prose blocks between sans and serif cleanly
    const fonts = await evalJs(`(() => {
      const sel = document.getElementById('fontPref');
      sel.value = 'sans'; sel.dispatchEvent(new Event('change'));
      const fSans = document.querySelector('#overlay .blk.prose')?.style.fontFamily || '';
      sel.value = 'serif'; sel.dispatchEvent(new Event('change'));
      const fSerif = document.querySelector('#overlay .blk.prose')?.style.fontFamily || '';
      sel.value = 'auto'; sel.dispatchEvent(new Event('change'));
      return { fSans, fSerif };
    })()`);
    assert.match(fonts.fSans, /Helvetica|Arial|sans-serif/i);
    assert.match(fonts.fSerif, /Georgia|Times|serif/i);

    // Click block -> inspect popover (Original + Translation) -> Re-translate single block
    const callsBeforeRetr = apiCalls.length;
    await evalJs(`document.querySelector('#overlay .blk').click()`);
    await waitFor(`document.getElementById('popover')?.hidden === false`);
    const pop = await evalJs(`({ src: document.getElementById('popSrc').textContent, tr: document.getElementById('popTr').textContent })`);
    assert.ok(pop.src.length > 0 && pop.tr.startsWith('[EN] '), `popover must display original and translation: ${JSON.stringify(pop)}`);
    await evalJs(`document.getElementById('btnRetranslate').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('Re-translated') && !document.getElementById('btnTranslate').disabled`);
    assert.equal(apiCalls.length, callsBeforeRetr + 1, 'Re-translate block should make exactly 1 API call');

    // Geometric zero-overlap topbar invariant across desktop, intermediate, and narrow viewports
    const sweepSizes = [[800, 700], [900, 700], [1120, 800], [1280, 800], [1440, 900]];
    for (const [vw, vh] of sweepSizes) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
      await evalJs(`window.dispatchEvent(new Event('resize'))`);
      await new Promise((r) => setTimeout(r, 80));
      const geom = await evalJs(`(() => {
        const selectors = [
          '.brand-title', '#docTitle', '.file-btn', '#btnOutline',
          '#prev', '#pageInput', '#pageTotal', '#next',
          '#btnZoomOut', '#zoomSel', '#btnZoomIn',
          '#btnTranslate', '#btnView', '#btnPeek', '#btnExport', '#btnSettings', '#btnHelp',
        ];
        const items = [];
        for (const sel of selectors) {
          const el = document.querySelector('#topbar ' + sel);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          items.push({
            sel,
            left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width,
            scrollW: el.scrollWidth, clientW: el.clientWidth,
          });
        }
        const overlaps = [];
        for (let i = 0; i < items.length; i++) {
          for (let j = i + 1; j < items.length; j++) {
            const a = items[i], b = items[j];
            if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) {
              overlaps.push([a.sel, b.sel]);
            }
          }
        }
        const bar = document.getElementById('topbar').getBoundingClientRect();
        const st = document.getElementById('status').getBoundingClientRect();
        return { items, overlaps, barBottom: bar.bottom, barHeight: bar.height, stTop: st.top, stWidth: st.width };
      })()`);
      assert.deepEqual(geom.overlaps, [], `topbar overlap at ${vw}x${vh}: ${JSON.stringify(geom.overlaps)}`);
      for (const it of geom.items) {
        assert.ok(it.left >= -0.5 && it.right <= vw + 0.5, `${it.sel} overflows viewport at ${vw}x${vh}: [${it.left}, ${it.right}]`);
        if (it.sel === '#docTitle') {
          assert.ok(it.width >= 80, `#docTitle crushed below 80px at ${vw}x${vh}: ${it.width}`);
        } else if (it.sel !== '#pageInput') {
          assert.ok(it.scrollW <= it.clientW + 2, `${it.sel} text clipped at ${vw}x${vh}: scrollW=${it.scrollW} > clientW=${it.clientW}`);
        }
      }
      assert.ok(geom.stTop >= geom.barBottom - 1, `#status overlaps #topbar at ${vw}x${vh}`);
      assert.ok(geom.stWidth >= 60, `#status crushed at ${vw}x${vh}: width=${geom.stWidth}`);
    }
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

    await evalJs(`document.getElementById('btnExport').click()`);
    await waitFor(`window.__lastExportB64 !== null`);
    const expDigitalBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
    const expDigitalDoc = await PDFDocument.load(expDigitalBytes);
    assert.deepEqual(expDigitalDoc.getPage(0).getSize(), { width: 612, height: 792 });
    assert.ok(expDigitalBytes.byteLength - fixtures['/fixtures/letter.pdf'].byteLength < 20000, 'digital vector export overhead must stay tiny');

    // --- 2. Synthetic 0-text-layer JPEG scan PDF (PP-OCRv6 + dark bar + glossary + lossless export) ---
    apiCalls.length = 0;
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/scan.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`);
    await evalJs(installExportSpy);
    await evalJs(`(() => {
      const ta = document.getElementById('glossaryText');
      ta.value = 'position basse = bottom position\\nrépétitions = reps';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('(OCR)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`, 90000);

    const scan = await evalJs(`(() => [...document.querySelectorAll('#overlay .blk')].map((el) => ({
      cls: el.className, src: el.title, tr: el.textContent, bg: el.style.background, color: el.style.color,
    })))()`);
    const labelBlk = scan.find((b) => b.tr === 'BOTTOM POSITION');
    assert.ok(labelBlk, `expected dark-bar glossary label BOTTOM POSITION, got: ${JSON.stringify(scan)}`);
    const bgNums = labelBlk.bg.match(/\d+/g).map(Number);
    const fgNums = labelBlk.color.match(/\d+/g).map(Number);
    assert.ok(Math.max(...bgNums) < 90, `dark caption bar must sample dark bg, got ${labelBlk.bg}`);
    assert.ok(Math.min(...fgNums) > 220, `dark caption bar must use light ink, got ${labelBlk.color}`);

    const proseBlk = scan.find((b) => /prot[eé]ger/i.test(b.src));
    assert.ok(proseBlk, `expected French prose extracted by PP-OCRv6, got: ${JSON.stringify(scan)}`);
    assert.equal(apiCalls.length, 1, 'glossary fast-path should handle label with 0 LLM calls (only 1 call for prose)');
    assert.match(apiCalls[0].messages[0].content, /répétitions=reps/, 'NFD glossary hint must be injected into system prompt');

    await evalJs(`document.getElementById('btnExport').click()`);
    await waitFor(`window.__lastExportB64 !== null`);
    const expScanBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
    const expScanDoc = await PDFDocument.load(expScanBytes);
    assert.deepEqual(expScanDoc.getPage(0).getSize(), { width: 595, height: 842 });
    assert.ok(expScanBytes.byteLength - fixtures['/fixtures/scan.pdf'].byteLength < 25000, 'scan export must stay lossless without PNG bloat');

    // --- 3. Settings invalidation & lastPage resume ---
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/two.pdf&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 2') && !document.getElementById('btnTranslate').disabled`);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`!document.getElementById('btnExport').disabled && !document.getElementById('btnTranslate').disabled`);
    await evalJs(`(() => { const s = document.getElementById('dstLang'); s.value = 'de'; s.dispatchEvent(new Event('change')); })()`);
    await waitFor(`!document.getElementById('next').disabled`);
    assert.equal(await evalJs(`document.getElementById('btnExport').disabled`), true, 'changing dstLang must invalidate stale export state');
    assert.equal(await evalJs(`document.getElementById('exportScriptNote').hidden`), true, 'Latin target language must keep exportScriptNote hidden');
    await evalJs(`(() => { const s = document.getElementById('dstLang'); s.value = 'ar'; s.dispatchEvent(new Event('change')); })()`);
    assert.equal(await evalJs(`document.getElementById('exportScriptNote').hidden`), false, 'non-Latin target language must reveal exportScriptNote');
    await evalJs(`(() => { const s = document.getElementById('dstLang'); s.value = 'de'; s.dispatchEvent(new Event('change')); })()`);
    assert.equal(await evalJs(`document.getElementById('exportScriptNote').hidden`), true, 'switching back to Latin target must hide exportScriptNote');

    await evalJs(`document.getElementById('next').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 2 / 2') && !document.getElementById('prev').disabled`);
    await new Promise((r) => setTimeout(r, 200));
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/two.pdf&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 2 / 2')`);
    assert.equal(await evalJs(`document.getElementById('pageInput').value`), '2', 'reopening PDF without ?page= must resume meta.lastPage');

    // --- 4. Actionable error banner on HTTP 500 (includes Open API Settings + Retry) ---
    failNextApi = true;
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('noticeBar')?.hidden === false && document.getElementById('noticeBar').classList.contains('error') && !document.getElementById('btnTranslate').disabled`);
    assert.match(await evalJs(`document.getElementById('noticeText').textContent`), /HTTP 500/);
    const apiErrBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
    assert.ok(apiErrBtns.includes('Open API Settings'), `translation errors should suggest API settings, got ${JSON.stringify(apiErrBtns)}`);
    await evalJs(`document.querySelector('#noticeActions button.primary').click()`);
    await waitFor(`document.getElementById('noticeBar')?.hidden === true && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);

    // --- 5. PDF Load error must NOT show Open API Settings ---
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/missing.pdf` });
    await waitFor(`document.getElementById('noticeBar')?.hidden === false && document.getElementById('noticeBar').classList.contains('error')`);
    const loadErrBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
    assert.ok(!loadErrBtns.includes('Open API Settings'), `PDF load error must not show Open API Settings, got ${JSON.stringify(loadErrBtns)}`);

    // --- 6. First-time local WebGPU download notice -> 1-click switch to API ---
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/letter.pdf` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('noticeBar')?.hidden === false`);
    const noticeBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
    assert.ok(noticeBtns.some((t) => t.includes('Use API key') || t.includes('Open API Settings')), `expected API switch CTA in notice, got ${JSON.stringify(noticeBtns)}`);
    await evalJs(`[...document.querySelectorAll('#noticeActions button')].find((b) => b.textContent.includes('API')).click()`);
    await waitFor(`document.getElementById('drawer')?.hidden === false && document.getElementById('providerSel').value === 'api'`);

    assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    // --- 7. DOM Visual Layout Invariants (#overlay .blk): zero overlap, bounded overflow, WCAG >= 4.5:1 ---
    await t.test('7. DOM visual layout invariants (#overlay .blk zero-overlap, bounded overflow, WCAG >= 4.5:1)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      maxConcurrentApi = 0;
      apiDelayMs = 40;
      mockTranslate = makeBatchAwareMock((seg) => {
        for (const [needle, expanded] of EXPAND_40_TRANSLATIONS) {
          if (seg.includes(needle)) return expanded;
        }
        return `${seg} — expanded detailed verification prose for layout fitting check.`;
      });

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await navigateAndWait(
        `${base}/?pdf=/fixtures/multicolumn-expand.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'multicolumn-expand.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      assert.ok(maxConcurrentApi >= 2, `API pool must execute multi-batch/block requests concurrently, observed maxConcurrent=${maxConcurrentApi}`);
      // Let layout/paint settle before DOM measurement and CDP screenshot capture.
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      // Capture full-window screenshot via CDP (always verify valid PNG; write to disk if E2E_SCREENSHOT_PATH is set).
      const shot = await cdp('Page.captureScreenshot', { format: 'png' });
      const shotBuf = Buffer.from(shot.data, 'base64');
      assert.ok(shotBuf.byteLength > 5000 && shotBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'CDP Page.captureScreenshot must return a valid PNG');
      if (process.env.E2E_SCREENSHOT_PATH) {
        fs.mkdirSync(path.dirname(process.env.E2E_SCREENSHOT_PATH), { recursive: true });
        fs.writeFileSync(process.env.E2E_SCREENSHOT_PATH, shotBuf);
      }

      const assertDomLayoutInvariants = async (zoomLabel) => {
        const domBlocks = await evalJs(`(() => {
          return [...document.querySelectorAll('#overlay .blk')].map((el, idx) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            return {
              idx,
              id: el.dataset.blockId || String(idx),
              cls: el.className,
              text: el.textContent || '',
              srcLen: (el.title || '').length,
              trLen: (el.textContent || '').length,
              visible: r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden',
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
              scrollHeight: el.scrollHeight,
              clientHeight: el.clientHeight,
              scrollWidth: el.scrollWidth,
              clientWidth: el.clientWidth,
              fontSize: cs.fontSize,
              backgroundColor: cs.backgroundColor,
              backgroundImage: cs.backgroundImage,
              color: cs.color,
            };
          }).filter((b) => b.visible);
        })()`);

        assert.ok(domBlocks.length >= 7, `[${zoomLabel}] expected >= 7 visible multi-column blocks, got ${domBlocks.length}`);
        // Verify translations actually expanded (~+40%) to exercise fitText + harmonizeOverlayTiers
        const avgRatio = domBlocks.reduce((s, b) => s + (b.trLen / Math.max(1, b.srcLen)), 0) / domBlocks.length;
        assert.ok(avgRatio >= 1.35, `[${zoomLabel}] expected ~+40% expanded translations (avg >= 1.35x), got ${avgRatio.toFixed(2)}x`);

        // 1) Zero pairwise overlap (overlapW <= 1 || overlapH <= 1)
        const overlaps = [];
        for (let i = 0; i < domBlocks.length; i++) {
          for (let j = i + 1; j < domBlocks.length; j++) {
            const a = domBlocks[i];
            const b = domBlocks[j];
            const overlapW = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const overlapH = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (overlapW > 1 && overlapH > 1) {
              overlaps.push({ a: a.id, b: b.id, overlapW: +overlapW.toFixed(2), overlapH: +overlapH.toFixed(2) });
            }
          }
        }
        assert.deepEqual(overlaps, [], `[${zoomLabel}] visible #overlay .blk pairwise collisions detected: ${JSON.stringify(overlaps)}`);

        // 2) Bounded text overflow (scrollHeight <= clientHeight + 2 && scrollWidth <= clientWidth + 2)
        const overflows = [];
        for (const b of domBlocks) {
          if (b.scrollHeight > b.clientHeight + 2 || b.scrollWidth > b.clientWidth + 2) {
            overflows.push({
              id: b.id, cls: b.cls, fontSize: b.fontSize,
              scrollH: b.scrollHeight, clientH: b.clientHeight,
              scrollW: b.scrollWidth, clientW: b.clientWidth,
              sample: b.text.slice(0, 48),
            });
          }
        }
        assert.deepEqual(overflows, [], `[${zoomLabel}] visible #overlay .blk text overflow detected: ${JSON.stringify(overflows)}`);

        // 3) Computed WCAG >= 4.5:1 contrast between computed backgroundColor and color
        const lowContrast = [];
        for (const b of domBlocks) {
          const bg = parseCssRgb(b.backgroundColor);
          const fg = parseCssRgb(b.color);
          if (!bg || bg.alpha < 0.95 || !fg || fg.alpha < 0.95) {
            lowContrast.push({ id: b.id, reason: 'non-opaque-color', bg: b.backgroundColor, bgImg: b.backgroundImage, fg: b.color });
            continue;
          }
          const ratio = contrastRatio(bg.rgb, fg.rgb);
          if (ratio < 4.5) {
            lowContrast.push({ id: b.id, ratio: +ratio.toFixed(2), bg: b.backgroundColor, fg: b.color });
          }
        }
        assert.deepEqual(lowContrast, [], `[${zoomLabel}] visible #overlay .blk WCAG < 4.5:1 contrast failures: ${JSON.stringify(lowContrast)}`);
      };

      await assertDomLayoutInvariants('fit-width');
      // Also verify after zooming to fit-page (re-triggers drawOverlay + harmonizeOverlayTiers at smaller scale)
      await evalJs(`(() => { const z = document.getElementById('zoomSel'); z.value = 'fit-page'; z.dispatchEvent(new Event('change')); })()`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      await assertDomLayoutInvariants('fit-page');
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    // --- 8. Real Browser Non-Latin PNG Plate PDF Export (Japanese, Arabic, Cyrillic) ---
    await t.test('8. non-Latin PNG plate PDF export (Japanese, Arabic, Cyrillic -> Image XObjects + Do ops)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      const nonLatinExpected = [
        '第1章：概要と基本原則',
        'مرحبا بالعالم في النظام',
        'Введение в архитектуру',
      ];
      mockTranslate = makeBatchAwareMock((seg) => {
        if (seg.includes('Chapitre premier')) return nonLatinExpected[0];
        if (seg.includes('Bonjour le monde')) return nonLatinExpected[1];
        if (seg.includes('Introduction complete')) return nonLatinExpected[2];
        return nonLatinExpected[0];
      });

      await navigateAndWait(
        `${base}/?pdf=/fixtures/nonlatin.pdf&source=fr&target=ja&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'nonlatin.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(installExportSpy);
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`);

      const domTexts = await evalJs(`[...document.querySelectorAll('#overlay .blk')].map((el) => el.textContent)`);
      for (const expected of nonLatinExpected) {
        assert.ok(domTexts.some((txt) => txt.includes(expected)), `DOM overlay must render non-Latin translation "${expected}", got ${JSON.stringify(domTexts)}`);
      }

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expNonLatinBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expNonLatinDoc = await PDFDocument.load(expNonLatinBytes);
      assert.equal(expNonLatinDoc.getPageCount(), 1);
      assert.deepEqual(expNonLatinDoc.getPage(0).getSize(), { width: 612, height: 792 });

      const ops = await inspectPdfPageOps(expNonLatinBytes, 0);
      assert.ok(ops.imageXObjectCount >= 3, `expected >= 3 embedded PNG Image XObjects (JP/AR/RU), got ${ops.imageXObjectCount}`);
      assert.ok(ops.doOps >= 3 && ops.imageDoOps >= 3, `expected >= 3 Image Do draw ops in content stream, got doOps=${ops.doOps}, imageDoOps=${ops.imageDoOps}`);
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    // --- 9. Rename-Invariant computeDocId IndexedDB Cache Reuse ---
    await t.test('9. rename-invariant computeDocId IndexedDB cache reuse (0 new API calls on renamed copy)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = defaultMockTranslate;

      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/letter.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'letter.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);

      const firstCalls = apiCalls.length;
      assert.ok(firstCalls > 0, `cold translation of /fixtures/letter.pdf must call mock API, got ${firstCalls}`);
      const firstTexts = await evalJs(`[...document.querySelectorAll('#overlay .blk')].map((el) => el.textContent).sort()`);
      assert.ok(firstTexts.length >= 2 && firstTexts.every((s) => s.startsWith('[EN] ')), `expected translated overlays on initial load, got ${JSON.stringify(firstTexts)}`);

      // Load the EXACT SAME PDF bytes served under a different filename.
      const callsBeforeRenamed = apiCalls.length;
      await navigateAndWait(
        `${base}/?pdf=/fixtures/letter-renamed-copy.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'letter-renamed-copy.pdf' && document.getElementById('status')?.textContent.includes('cached') && !document.getElementById('btnTranslate').disabled`
      );
      const renamedTexts = await evalJs(`[...document.querySelectorAll('#overlay .blk')].map((el) => el.textContent).sort()`);
      assert.deepEqual(renamedTexts, firstTexts, 'renamed copy must restore identical translated overlays from IndexedDB');
      assert.equal(apiCalls.length - callsBeforeRenamed, 0, 'renamed copy must make 0 new mock API calls on load');

      // Re-clicking Translate must also hit cache with 0 new API calls.
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      assert.equal(apiCalls.length - callsBeforeRenamed, 0, 'renamed copy must make 0 new mock API calls on Translate');
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    // --- 10a. Sparse Born-Digital Chapter Page (digital extraction, 0 OCR execution) ---
    await t.test('10a. sparse born-digital chapter page renders via digital PDF with 0 OCR execution', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = defaultMockTranslate;

      await navigateAndWait(
        `${base}/?pdf=/fixtures/sparse-chapter.pdf&source=en&target=fr&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'sparse-chapter.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`(document.getElementById('status')?.textContent.includes('(PDF)') || document.getElementById('status')?.textContent.includes('(OCR)') || document.getElementById('noticeBar')?.hidden === false) && !document.getElementById('btnTranslate').disabled`);

      const res = await evalJs(`({
        status: document.getElementById('status')?.textContent || '',
        blks: [...document.querySelectorAll('#overlay .blk')].map((el) => ({ src: el.title, tr: el.textContent })),
        ocrResources: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /paddleocr|bcebos|onnxruntime/i.test(n)),
      })`);
      assert.match(res.status, /\(PDF\)/, `sparse chapter page must use digital PDF extraction, got status="${res.status}"`);
      assert.doesNotMatch(res.status, /\(OCR\)/, `sparse chapter page must NOT trigger OCR, got status="${res.status}"`);
      assert.deepEqual(res.ocrResources, [], `sparse chapter page must trigger 0 OCR runtime loads, saw ${JSON.stringify(res.ocrResources)}`);
      assert.ok(res.blks.some((b) => /Chapter 1/i.test(b.tr)), `expected translated "Chapter 1" overlay, got ${JSON.stringify(res.blks)}`);
      assert.ok(res.blks.some((b) => /Foundations/i.test(b.tr)), `expected translated "Foundations" overlay, got ${JSON.stringify(res.blks)}`);
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    // --- 10b. Full-Page Scan With Stray 8pt Stamp (detectFullPageImage -> OCR) ---
    await t.test('10b. full-page scan with stray 8pt text stamp routes to OCR via detectFullPageImage', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = defaultMockTranslate;

      await navigateAndWait(
        `${base}/?pdf=/fixtures/scan-with-stamp.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'scan-with-stamp.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`(document.getElementById('status')?.textContent.includes('(PDF)') || document.getElementById('status')?.textContent.includes('(OCR)') || document.getElementById('noticeBar')?.hidden === false) && !document.getElementById('btnTranslate').disabled`, 90000);

      const uiRes = await evalJs(`({
        status: document.getElementById('status')?.textContent || '',
        blks: [...document.querySelectorAll('#overlay .blk')].map((el) => ({ src: el.title, tr: el.textContent })),
      })`);

      // Verify live pdf.js operator-list detection via layout.js detectFullPageImage export
      const opCheck = await evalJs(`(async () => {
        const layout = await import('./layout.js');
        const pdfjsLib = await import('./vendor/pdf.js');
        const exported = typeof layout.detectFullPageImage === 'function';
        const loadCheck = async (url) => {
          const bytes = await (await fetch(url)).arrayBuffer();
          const task = pdfjsLib.getDocument({ data: bytes });
          const d = await task.promise;
          try {
            const p = await d.getPage(1);
            const vp = p.getViewport({ scale: 1 });
            const opList = await p.getOperatorList();
            const withOps = exported ? layout.detectFullPageImage(opList, vp.width, vp.height, pdfjsLib.OPS) : null;
            const defaultOps = exported ? layout.detectFullPageImage(opList, vp.width, vp.height) : null;
            p.cleanup();
            return { opCount: opList.fnArray.length, withOps, defaultOps };
          } finally {
            await task.destroy();
          }
        };
        return {
          exported,
          scan: await loadCheck('/fixtures/scan-with-stamp.pdf'),
          sparse: await loadCheck('/fixtures/sparse-chapter.pdf'),
        };
      })()`);

      assert.ok(opCheck.scan.opCount > 0 && opCheck.sparse.opCount > 0, `expected non-empty pdf.js operator lists, got ${JSON.stringify(opCheck)}`);

      assert.match(
        uiRes.status,
        /\(OCR\)/,
        `scan-with-stamp.pdf must route to (OCR) via detectFullPageImage instead of treating 8pt stamp as born-digital; status="${uiRes.status}", blocks=${JSON.stringify(uiRes.blks)}, detectFullPageImageExported=${opCheck.exported}`
      );
      assert.equal(opCheck.exported, true, 'layout.js must export detectFullPageImage(opList, pageW, pageH, OPS?)');
      assert.equal(opCheck.scan.withOps, true, 'detectFullPageImage must flag scan-with-stamp.pdf as hasFullPageImage: true (explicit pdfjsLib.OPS)');
      assert.equal(opCheck.scan.defaultOps, true, 'detectFullPageImage must flag scan-with-stamp.pdf as hasFullPageImage: true (default OPS)');
      assert.equal(opCheck.sparse.withOps, false, 'detectFullPageImage must return false for sparse-chapter.pdf (no full-page image)');
      assert.ok(uiRes.blks.some((b) => /prot[eé]ger/i.test(b.src)), `expected PP-OCRv6 prose extracted from scanned image, got ${JSON.stringify(uiRes.blks)}`);
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    // --- 11. Bounded Memory Batch Invariant (30-Page Book + Export + window.__pdfTranslatorDiag) ---
    await t.test('11. bounded memory 30-page batch translates, exports all 30 pages, and satisfies window.__pdfTranslatorDiag() bounds', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 0;
      mockTranslate = defaultMockTranslate;

      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/thirty.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'thirty.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 30') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnBatch').disabled`
      );
      await evalJs(installExportSpy);

      assert.equal(await evalJs(`document.getElementById('batchFrom').value`), '1');
      assert.equal(await evalJs(`document.getElementById('batchTo').value`), '30');
      await evalJs(`document.getElementById('btnSettings').click()`);
      await waitFor(`document.getElementById('drawer')?.hidden === false`);
      await evalJs(`document.getElementById('btnBatch').click()`);
      await evalJs(`document.getElementById('btnCloseDrawer').click()`);

      await waitFor(`document.getElementById('status')?.textContent.includes('Batch complete (1–30)') && !document.getElementById('btnBatch').disabled && !document.getElementById('btnExport').disabled`, 90000);
      assert.match(await evalJs(`document.getElementById('batchInfo').textContent`), /Done: pages 1–30/);
      assert.ok(apiCalls.length >= 30, `30-page batch should translate all 30 unique pages, observed ${apiCalls.length} API calls`);

      // Export all 30 pages (must still include early pages evicted from bounded in-memory LRU via IndexedDB)
      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && document.getElementById('status')?.textContent.includes('Exported 30 page(s)') && !document.getElementById('btnExport').disabled`, 60000);
      const expThirtyBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expThirtyDoc = await PDFDocument.load(expThirtyBytes);
      assert.equal(expThirtyDoc.getPageCount(), 30, 'exported batch PDF must contain all 30 pages');
      const p1Ops = await inspectPdfPageOps(expThirtyBytes, 0);
      const p30Ops = await inspectPdfPageOps(expThirtyBytes, 29);
      assert.ok(p1Ops.fillCount > 0 && p1Ops.textOps > 0, `page 1 (evicted early from LRU) must export translated vector overlay: ${JSON.stringify(p1Ops)}`);
      assert.ok(p30Ops.fillCount > 0 && p30Ops.textOps > 0, `page 30 must export translated vector overlay: ${JSON.stringify(p30Ops)}`);

      // Inspect bounded-memory diagnostics hook
      const diag = await evalJs(`typeof window.__pdfTranslatorDiag === 'function' ? window.__pdfTranslatorDiag() : null`);
      assert.ok(diag && typeof diag === 'object', `window.__pdfTranslatorDiag() must return diagnostics object, got ${JSON.stringify(diag)}`);
      assert.ok(
        Number.isInteger(diag.pageCacheMax) && diag.pageCacheMax > 0 && diag.pageCacheMax <= 24,
        `pageCacheMax must be bounded integer <= 24, got ${JSON.stringify(diag)}`
      );
      assert.ok(
        Number.isInteger(diag.pageCacheSize) && diag.pageCacheSize >= 1 && diag.pageCacheSize <= diag.pageCacheMax,
        `pageCacheSize must satisfy 1 <= size <= pageCacheMax (${diag.pageCacheMax}), got ${JSON.stringify(diag)}`
      );
      assert.ok(
        Number.isInteger(diag.pageCacheEvictions) && diag.pageCacheEvictions > 0,
        `30-page batch with cap <= 24 must record pageCacheEvictions > 0, got ${JSON.stringify(diag)}`
      );
      assert.ok(
        Number.isInteger(diag.pageCleanups) && diag.pageCleanups >= 30,
        `30-page batch must call pdfPage.cleanup() at least 30 times (pageCleanups >= 30), got ${JSON.stringify(diag)}`
      );
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    // --- 12. Real-World Ugly PDF Archetypes (Drop-Cap, 3x3 Table, Tight 8pt Footnote) ---
    await t.test('12. real-world ugly PDF archetypes (drop-cap merge, 3x3 table distinct cells, tight 8pt footnote, DOM invariants)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      const translateArchetype = (seg) => {
        const s = String(seg || '').trim();
        if (s.includes('systèmes distribués') && s.includes('répliquent')) {
          return 'Modern distributed systems ensure fault tolerance. They replicate every critical state across multiple remote servers to maintain continuous availability despite failures.';
        }
        if (s.includes('systèmes distribués')) return 'Modern distributed systems ensure fault tolerance.';
        if (s.includes('répliquent')) return 'They replicate every critical state across remote servers';
        if (s.includes('disponibilité continue')) return 'to maintain continuous availability despite failures.';
        if (s.includes('Composant actif') && s.includes('Latence médiane')) {
          return 'Active module Median latency Max throughput';
        }
        for (const [srcCell, trCell] of ARCHETYPES_TABLE_CELLS) {
          if (s.includes(srcCell)) return trCell;
        }
        if (s.includes('protocoles de consensus') && s.includes('Lamport')) {
          return 'Consensus protocols maintain global consistency across distributed logs even when multiple nodes endure extended network partitions [1]. 1. See Lamport (1998) on Byzantine fault-tolerant consensus in large-scale asynchronous networks with variable transmission delays.';
        }
        if (s.includes('protocoles de consensus')) {
          return 'Consensus protocols maintain global consistency across distributed logs even when multiple nodes endure extended network partitions [1].';
        }
        if (s.includes('Lamport')) {
          return '1. See Lamport (1998) on Byzantine fault-tolerant consensus in large-scale asynchronous networks with variable transmission delays.';
        }
        return `[EN] ${s}`;
      };
      mockTranslate = makeBatchAwareMock(translateArchetype);

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/archetypes.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'archetypes.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      // Re-trigger drawOverlay via resize at identical viewport so DOM order matches exact layout.js reading order.
      await evalJs(`window.dispatchEvent(new Event('resize'))`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const domBlocks = await collectOverlayBlocks();
      const failures = [];

      // (1) Drop-cap merged into opening word, zero orphan 1-char block
      const orphanSingleChar = domBlocks.filter((b) => b.src.trim().length <= 1);
      if (orphanSingleChar.length > 0) {
        failures.push(`drop-cap orphan 1-char block(s): ${JSON.stringify(orphanSingleChar.map((b) => b.src))}`);
      }
      const mergedDropCap = domBlocks.find((b) => b.src.startsWith('Les systèmes distribués modernes assurent la tolérance aux pannes.'));
      if (!mergedDropCap) {
        failures.push(`drop-cap "L" not merged into opening word "Les systèmes..."; observed blocks: ${JSON.stringify(domBlocks.slice(0, 4).map((b) => b.src))}`);
      }
      const brokenDropCap = domBlocks.find((b) => b.src.startsWith('es systèmes') || b.src.startsWith('L Ils'));
      if (brokenDropCap) {
        failures.push(`broken drop-cap split detected: ${JSON.stringify(brokenDropCap.src)}`);
      }

      // (2) 3x3 table cells distinct (>= 9 cell blocks, never merged into 3 row/col blobs, row-major order)
      const cellMatches = ARCHETYPES_TABLE_CELLS.map(([srcCell]) => ({
        srcCell,
        domIdx: domBlocks.findIndex((b) => b.src.includes(srcCell)),
      }));
      const missingCells = cellMatches.filter((m) => m.domIdx < 0).map((m) => m.srcCell);
      if (missingCells.length > 0) {
        failures.push(`missing 3x3 table cells: ${JSON.stringify(missingCells)}`);
      } else {
        const distinctCellIds = new Set(cellMatches.map((m) => domBlocks[m.domIdx].id));
        if (distinctCellIds.size < 9) {
          failures.push(`3x3 table cells merged into ${distinctCellIds.size} block(s) instead of 9 distinct cells: ${JSON.stringify([...distinctCellIds].map((id) => domBlocks.find((b) => b.id === id)?.src))}`);
        }
        for (const m of cellMatches) {
          const blk = domBlocks[m.domIdx];
          const extraCells = ARCHETYPES_TABLE_CELLS.filter(([other]) => other !== m.srcCell && blk.src.includes(other));
          if (extraCells.length > 0) {
            failures.push(`table cell "${m.srcCell}" merged with ${JSON.stringify(extraCells.map((x) => x[0]))}`);
          }
        }
        const domOrder = cellMatches.map((m) => m.domIdx);
        const strictlyRowMajor = domOrder.every((v, i) => i === 0 || v > domOrder[i - 1]);
        if (!strictlyRowMajor) {
          failures.push(`3x3 table cells not in row-major reading order (domIndices=${JSON.stringify(domOrder)})`);
        }
      }

      // (3) Tight 8pt footnote kept separate from 11pt body prose
      const bodyBlk = domBlocks.find((b) => b.src.includes('protocoles de consensus'));
      const footnoteBlk = domBlocks.find((b) => b.src.includes('Lamport (1998)'));
      if (!bodyBlk || !footnoteBlk) {
        failures.push(`missing body (${Boolean(bodyBlk)}) or footnote (${Boolean(footnoteBlk)}) block`);
      } else if (bodyBlk.id === footnoteBlk.id || bodyBlk.src.includes('Lamport') || footnoteBlk.src.includes('protocoles de consensus')) {
        failures.push(`tight 8pt footnote merged into 11pt body prose (id=${bodyBlk.id}): ${JSON.stringify(bodyBlk.src)}`);
      }

      // (4) DOM visual layout invariants: zero pairwise overlap <= 1px, bounded overflow <= 2px, WCAG >= 4.5:1
      const vis = checkDomVisualInvariants(domBlocks);
      if (vis.overlaps.length > 0) {
        failures.push(`#overlay .blk pairwise collisions: ${JSON.stringify(vis.overlaps)}`);
      }
      if (vis.overflows.length > 0) {
        failures.push(`#overlay .blk text overflows: ${JSON.stringify(vis.overflows)}`);
      }
      if (vis.lowContrast.length > 0) {
        failures.push(`#overlay .blk WCAG < 4.5:1 failures: ${JSON.stringify(vis.lowContrast)}`);
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `archetypes.pdf E2E invariant failures:\n- ${failures.join('\n- ')}`);
    });

    // --- 13. Arabic RTL DOM Layout & RTL PNG Plate PDF Export ---
    await t.test('13. Arabic RTL DOM layout (dir="rtl", computed direction="rtl", visual invariants) & RTL PNG plate PDF export', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = makeBatchAwareMock((seg) => {
        if (seg.includes('Chapitre premier')) return RTL_AR_EXPECTED[0];
        if (seg.includes('algorithmes modernes')) return RTL_AR_EXPECTED[1];
        return RTL_AR_EXPECTED[1];
      });

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/rtl-source.pdf&source=fr&target=ar&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'rtl-source.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(installExportSpy);
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      // Capture full-window screenshot via CDP BEFORE RTL assertions so baseline PNG is always saved when requested.
      const shot = await cdp('Page.captureScreenshot', { format: 'png' });
      const shotBuf = Buffer.from(shot.data, 'base64');
      assert.ok(
        shotBuf.byteLength > 5000 && shotBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
        'CDP Page.captureScreenshot must return a valid PNG for Arabic RTL layout'
      );
      if (process.env.E2E_RTL_SCREENSHOT_PATH) {
        fs.mkdirSync(path.dirname(process.env.E2E_RTL_SCREENSHOT_PATH), { recursive: true });
        fs.writeFileSync(process.env.E2E_RTL_SCREENSHOT_PATH, shotBuf);
      }

      const domBlocks = await collectOverlayBlocks();
      assert.ok(domBlocks.length >= 2, `expected >= 2 visible Arabic RTL overlay blocks, got ${domBlocks.length}`);
      for (const expected of RTL_AR_EXPECTED) {
        assert.ok(
          domBlocks.some((b) => b.text.includes(expected)),
          `DOM overlay must render Arabic RTL translation "${expected}", got ${JSON.stringify(domBlocks.map((b) => b.text))}`
        );
      }

      // Verify zero pairwise overlap, bounded overflow, and computed WCAG >= 4.5:1
      const vis = checkDomVisualInvariants(domBlocks);
      assert.deepEqual(vis.overlaps, [], `[rtl-ar] visible #overlay .blk pairwise collisions: ${JSON.stringify(vis.overlaps)}`);
      assert.deepEqual(vis.overflows, [], `[rtl-ar] visible #overlay .blk text overflow: ${JSON.stringify(vis.overflows)}`);
      assert.deepEqual(vis.lowContrast, [], `[rtl-ar] visible #overlay .blk WCAG < 4.5:1 failures: ${JSON.stringify(vis.lowContrast)}`);

      // Export PDF and verify embedded Arabic RTL PNG plates reload cleanly in pdf-lib
      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expRtlBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expRtlDoc = await PDFDocument.load(expRtlBytes);
      assert.equal(expRtlDoc.getPageCount(), 1);
      assert.deepEqual(expRtlDoc.getPage(0).getSize(), { width: 612, height: 792 });
      const ops = await inspectPdfPageOps(expRtlBytes, 0);
      assert.ok(ops.imageXObjectCount >= 2, `expected >= 2 embedded Arabic PNG Image XObjects, got ${ops.imageXObjectCount}`);
      assert.ok(ops.imageDoOps >= 2, `expected >= 2 Arabic Image Do draw ops in content stream, got ${ops.imageDoOps}`);

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);

      // Verify every visible Arabic block sets dir="rtl" and computes CSS direction === "rtl"
      const arabicBlocks = domBlocks.filter((b) => /[\u0600-\u06FF]/.test(b.text));
      assert.ok(arabicBlocks.length >= 2, `expected >= 2 Arabic blocks in DOM, got ${arabicBlocks.length}`);
      const rtlFailures = arabicBlocks
        .filter((b) => b.dir !== 'rtl' || b.direction !== 'rtl')
        .map((b) => ({ id: b.id, dir: b.dir, direction: b.direction, textAlign: b.textAlign, sample: b.text.slice(0, 32) }));
      assert.deepEqual(
        rtlFailures,
        [],
        `every visible Arabic .blk must have el.dir === 'rtl' and getComputedStyle(el).direction === 'rtl': ${JSON.stringify(rtlFailures)}`
      );
    });

    // --- 14. Context-Aware Batched API Translation & Malformed-Batch Fallback ---
    await t.test('14. context-aware batched API translation (<= 2 HTTP calls) & malformed-batch per-block fallback (zero shift)', async () => {
      pageErrors.length = 0;
      apiDelayMs = 15;
      const translateBatch6 = (seg) => {
        const s = String(seg || '').trim();
        for (const [src, tr] of BATCH6_PAIRS) {
          const prefix = src.split(':')[0].trim();
          if (s.includes(prefix)) return tr;
        }
        return `[EN] ${s}`;
      };
      const assertAllSixAccurate = (domBlocks, phaseLabel) => {
        assert.equal(
          domBlocks.length,
          6,
          `[${phaseLabel}] expected exactly 6 visible translated blocks, got ${domBlocks.length}: ${JSON.stringify(domBlocks.map((b) => ({ src: b.src, tr: b.text })))}`
        );
        for (const [expectedSrc, expectedTr] of BATCH6_PAIRS) {
          const hit = domBlocks.find((b) => b.src === expectedSrc);
          assert.ok(hit, `[${phaseLabel}] missing source block "${expectedSrc}"`);
          assert.equal(
            hit.text,
            expectedTr,
            `[${phaseLabel}] block translation mismatch/shift for "${expectedSrc}": expected "${expectedTr}", got "${hit.text}"`
          );
        }
      };

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

      // (A) Healthy <<<1>>>..<<<N>>> batched API response -> all 6 blocks accurate in <= 2 HTTP calls
      await clearIdb();
      apiCalls.length = 0;
      let partABatchRequests = 0;
      mockTranslate = makeBatchAwareMock(translateBatch6, {
        onBatch: () => { partABatchRequests++; },
      });
      await navigateAndWait(
        `${base}/?pdf=/fixtures/batch6.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'batch6.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      const domA = await collectOverlayBlocks();
      assertAllSixAccurate(domA, 'Part A healthy batch');
      const partACallCount = apiCalls.length;

      // (B) Malformed/untagged batch response on fresh load -> automatic per-block fallback with zero shift
      await clearIdb();
      apiCalls.length = 0;
      let partBMalformedBatchRequests = 0;
      let partBFallbackSingleRequests = 0;
      mockTranslate = (user) => {
        const raw = String(user || '');
        if (/<<<\d+>>>/.test(raw)) {
          partBMalformedBatchRequests++;
          return 'Malformed untagged paragraph without any block markers at all.';
        }
        partBFallbackSingleRequests++;
        return translateBatch6(raw);
      };
      await navigateAndWait(
        `${base}/?pdf=/fixtures/batch6.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'batch6.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      const domB = await collectOverlayBlocks();
      assertAllSixAccurate(domB, 'Part B malformed-batch fallback');

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);

      const batchFailures = [];
      if (!(partACallCount >= 1 && partACallCount <= 2)) {
        batchFailures.push(`Part A healthy 6-block page must complete in <= 2 HTTP calls (observed ${partACallCount} HTTP calls, batchRequests=${partABatchRequests})`);
      }
      if (partABatchRequests < 1) {
        batchFailures.push(`Part A expected >= 1 <<<1>>>..<<<N>>> batched API request, observed ${partABatchRequests}`);
      }
      if (partBMalformedBatchRequests < 1) {
        batchFailures.push(`Part B expected >= 1 batched request returning malformed/untagged output before per-block fallback, observed ${partBMalformedBatchRequests}`);
      }
      if (partBFallbackSingleRequests < 6) {
        batchFailures.push(`Part B expected >= 6 per-block fallback requests after malformed batch response, observed ${partBFallbackSingleRequests}`);
      }
      assert.deepEqual(batchFailures, [], `batched API translation E2E failures:\n- ${batchFailures.join('\n- ')}`);
    });
  } finally {
    if (ws) ws.close();
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
    }
    server.closeAllConnections?.();
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); } catch {}
  }
});
