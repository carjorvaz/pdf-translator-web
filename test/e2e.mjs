import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import {
  PDFDocument, StandardFonts, rgb, degrees,
  PDFName, PDFArray, PDFDict, PDFRawStream, PDFString,
  TextRenderingMode, pushGraphicsState, popGraphicsState, setTextRenderingMode,
} from '../vendor/pdf-lib.esm.min.js';
import { contrastRatio } from '../background.js';
import { encodeActualTextHex } from '../truetype.js';
import { buildComplexShapedFixture, buildSyntheticTtfWithMeta, makeFixtureFontkit } from '../eval/corpus.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findBrowser() {
  if (process.env.BROWSER) {
    return fs.existsSync(process.env.BROWSER) ? process.env.BROWSER : null;
  }
  const candidates = [
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/brave-browser',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function reserveEphemeralPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const addr = probe.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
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
  p.drawText('Scan 2026', { x: 42, y: 74, size: 8, font, color: rgb(0.35, 0.35, 0.35) });
  return doc.save();
}

async function makeMultiColumnExpandPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);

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

  p.drawText('L', { x: 64, y: 701, size: 28, font: bold, color: ink });
  p.drawText('es systèmes distribués modernes assurent la tolérance aux pannes.', { x: 86, y: 716, size: 11, font, color: ink });
  p.drawText('Ils répliquent chaque état critique sur plusieurs serveurs distants', { x: 86, y: 701, size: 11, font, color: ink });
  p.drawText('afin de maintenir une disponibilité continue face aux défaillances.', { x: 64, y: 686, size: 11, font, color: ink });

  const colX = [64, 165, 269];
  const rowY = [580, 556, 532];
  for (let r = 0; r < 3; r++) {
    const f = r === 0 ? bold : font;
    for (let c = 0; c < 3; c++) {
      const [cellText] = ARCHETYPES_TABLE_CELLS[r * 3 + c];
      p.drawText(cellText, { x: colX[c], y: rowY[r], size: 11, font: f, color: ink });
    }
  }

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

async function makeRealBookRegressionPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([595, 842]);
  const ink = rgb(0.1, 0.1, 0.12);

  p.drawText('GUIDE PRATIQUE', { x: 54, y: 780, size: 24, font: bold, color: ink });
  p.drawText('ENTRAINEMENT', { x: 54, y: 763, size: 24, font: bold, color: ink });

  p.drawRectangle({ x: 54, y: 638, width: 300, height: 82, color: rgb(0.86, 0.86, 0.88) });
  const narrowLines = [
    { y: 700, words: [[390, 'Gardez'], [440, 'le'], [466, 'dos'], [498, 'bien']] },
    { y: 685, words: [[390, 'droit'], [431, 'contre'], [478, 'le'], [504, 'mur,']] },
    { y: 670, words: [[390, 'cuisses'], [442, 'parallèles'], [501, 'au']] },
    { y: 655, words: [[390, 'sol'], [419, 'durant'], [464, 'toute'], [502, 'la'], [518, 'série.']] },
  ];
  for (const row of narrowLines) {
    for (const [wx, word] of row.words) {
      p.drawText(word, { x: wx, y: row.y, size: 10, font, color: ink });
    }
  }

  const looseLines = [
    'Cette méthode progressive permet de renforcer chaque groupe musculaire',
    'sans matériel coûteux tout en respectant les articulations et le souffle.',
    'Une pratique régulière améliore durablement la posture, la souplesse',
    'et la récupération nerveuse après chaque séance hebdomadaire complète.',
  ];
  looseLines.forEach((line, i) => {
    p.drawText(line, { x: 54, y: 560 - i * 16, size: 8.5, font, color: ink });
  });

  p.drawText('Question 2 : penchez le buste en avant, jambes tendues, vos doigts touchent :', {
    x: 54, y: 440, size: 10, font, color: ink,
  });
  p.drawText('a) le tibia ?', { x: 72, y: 424, size: 10, font, color: ink });
  p.drawText('b) la cheville ?', { x: 235, y: 424, size: 10, font, color: ink });
  p.drawText('c) le sol ?', { x: 405, y: 424, size: 10, font, color: ink });

  p.drawRectangle({ x: 70, y: 274, width: 404, height: 22, color: rgb(0.22, 0.125, 0.196) });
  for (let x = 72; x < 470; x += 12) {
    p.drawRectangle({ x, y: 276, width: 6, height: 18, color: rgb(0.26, 0.155, 0.235) });
    p.drawRectangle({ x, y: 293, width: 6, height: 8, color: rgb(0.98, 0.97, 0.99) });
    p.drawRectangle({ x: x + 6, y: 293, width: 6, height: 8, color: rgb(0.46, 0.28, 0.42) });
    p.drawRectangle({ x: x + 2, y: 268, width: 6, height: 8, color: rgb(0.98, 0.97, 0.99) });
    p.drawRectangle({ x: x + 8, y: 268, width: 4, height: 8, color: rgb(0.46, 0.28, 0.42) });
  }
  for (let y = 272; y < 296; y += 6) {
    p.drawRectangle({ x: 58, y, width: 14, height: 3, color: rgb(0.98, 0.97, 0.99) });
    p.drawRectangle({ x: 58, y: y + 3, width: 14, height: 3, color: rgb(0.46, 0.28, 0.42) });
    p.drawRectangle({ x: 472, y, width: 14, height: 3, color: rgb(0.98, 0.97, 0.99) });
    p.drawRectangle({ x: 472, y: y + 3, width: 14, height: 3, color: rgb(0.46, 0.28, 0.42) });
  }
  p.drawText('Remarque essentielle : travaillez toujours dans le calme et sans douleur.', {
    x: 74, y: 281, size: 11.5, font: bold, color: rgb(0.98, 0.98, 0.98),
  });

  p.drawText('www.scanpapyrus.com - Scan document to PDF', {
    x: 175, y: 14, size: 7.5, font, color: rgb(0.35, 0.35, 0.35),
  });

  return doc.save();
}

async function makeInvisibleOcrScanPdf(jpgBytes) {
  const doc = await PDFDocument.create();
  const courier = await doc.embedFont(StandardFonts.Courier);
  const jpg = await doc.embedJpg(jpgBytes);
  const p = doc.addPage([595, 842]);
  p.drawImage(jpg, { x: 0, y: 0, width: 595, height: 842 });
  p.pushOperators(pushGraphicsState(), setTextRenderingMode(TextRenderingMode.Invisible));
  p.drawText('P0ur pr0teger le d0s gardez le ventre bien gaine', { x: 64, y: 500, size: 11, font: courier, color: rgb(0.1, 0.1, 0.1) });
  p.drawText('et legerement rentre durant toutes les repetiti0ns.', { x: 64, y: 482, size: 11, font: courier, color: rgb(0.1, 0.1, 0.1) });
  p.pushOperators(popGraphicsState());
  return doc.save();
}

async function makeArxivTechnicalPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const mono = await doc.embedFont(StandardFonts.Courier);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);

  p.drawText('Architecture de calcul parallèle et attention efficace', { x: 54, y: 742, size: 14, font: bold, color: ink });

  p.drawText("Les réseaux d'attention transforment les séquences", { x: 54, y: 700, size: 10.5, font, color: ink });
  p.drawText("d'entrée en représentations contextuelles denses.", { x: 54, y: 685, size: 10.5, font, color: ink });
  p.drawText('Nous fixons x = 0.01 pour entraîner le modèle cent fois.', { x: 54, y: 670, size: 10.5, font, color: ink });

  p.drawText('L(x_i) = softmax(Q K^T / sqrt(d_k))', { x: 54, y: 620, size: 10.5, font, color: ink });
  p.drawText('P(y|x) = exp(w_i^T x) / Z(x)', { x: 54, y: 604, size: 10.5, font, color: ink });

  p.drawText("Chaque couche normalise les gradients afin d'assurer", { x: 54, y: 545, size: 10.5, font, color: ink });
  p.drawText('une convergence rapide sur de longs documents.', { x: 54, y: 530, size: 10.5, font, color: ink });

  p.drawText("L'implémentation suivante calcule les scores normalisés", { x: 325, y: 700, size: 10.5, font, color: ink });
  p.drawText('directement dans le navigateur sans serveur externe.', { x: 325, y: 685, size: 10.5, font, color: ink });

  p.drawText('def forward(x, mask):', { x: 325, y: 620, size: 9.5, font: mono, color: ink });
  p.drawText('    scores = matmul(x, w_proj)', { x: 325, y: 606, size: 9.5, font: mono, color: ink });
  p.drawText('    return softmax(scores)', { x: 325, y: 592, size: 9.5, font: mono, color: ink });

  p.drawText('Cette fonction évite toute copie inutile de tenseurs', { x: 325, y: 545, size: 10.5, font, color: ink });
  p.drawText('et conserve une empreinte mémoire strictement bornée.', { x: 325, y: 530, size: 10.5, font, color: ink });

  return doc.save();
}

const VERTICAL_CJK_COLS = [
  '日本語縦書第一列本文',
  '日本語縦書第二列継続',
  '左側段落の縦書見本文',
];

async function makeVerticalCjkPdf() {
  const cps = [...VERTICAL_CJK_COLS.join('')].map((ch) => ch.codePointAt(0));
  const ttfInfo = buildSyntheticTtfWithMeta(cps, { hasComposite: false, psName: 'SyntheticVertCJK' });
  const doc = await PDFDocument.create();
  doc.registerFontkit(makeFixtureFontkit(ttfInfo));
  const cjkFont = await doc.embedFont(ttfInfo.bytes);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);

  p.drawText(VERTICAL_CJK_COLS[0], { x: 486, y: 700, size: 14, font: cjkFont, rotate: degrees(-90), color: ink });
  p.drawText(VERTICAL_CJK_COLS[1], { x: 460, y: 700, size: 14, font: cjkFont, rotate: degrees(-90), color: ink });
  p.drawText(VERTICAL_CJK_COLS[2], { x: 330, y: 700, size: 14, font: cjkFont, rotate: degrees(-90), color: ink });

  return doc.save();
}

async function makeTwoUpSpreadPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([1190, 842]);
  const ink = rgb(0.1, 0.1, 0.12);

  p.drawText('DRAFT WATERMARK', { x: 20, y: 360, size: 14, font: bold, rotate: degrees(90), color: rgb(0.45, 0.45, 0.45) });

  p.drawText('Note marginale gauche', { x: 45, y: 690, size: 9, font, color: ink });
  p.drawText('explique la page paire.', { x: 45, y: 677, size: 9, font, color: ink });

  const leftBody = [
    'Page gauche : le corps principal présente la structure complète',
    'du chapitre ainsi que ses principes fondamentaux de mise en page',
    'pour les ouvrages imprimés en double page ouverte.',
    'La marge extérieure accueille les annotations brèves sans rompre',
    'la continuité narrative du paragraphe principal.',
  ];
  leftBody.forEach((line, i) => {
    p.drawText(line, { x: 195, y: 700 - i * 16, size: 11, font, color: ink });
  });

  const rightBody = [
    'Page droite : la seconde moitié de la double page poursuit',
    "l'exposé technique après la gouttière centrale de reliure",
    'tout en préservant une hiérarchie visuelle parfaitement calme.',
    'Les notes latérales extérieures restent distinctes du texte',
    'principal et suivent naturellement la lecture de la page droite.',
  ];
  rightBody.forEach((line, i) => {
    p.drawText(line, { x: 650, y: 700 - i * 16, size: 11, font, color: ink });
  });

  p.drawText('Note marginale droite', { x: 1035, y: 690, size: 9, font, color: ink });
  p.drawText('résume la page impaire.', { x: 1035, y: 677, size: 9, font, color: ink });

  return doc.save();
}

const VECTOR_NONLATIN_EXPECTED = {
  ja: '日本語の要約と基本原則',
  ru: 'Введение в архитектуру',
  el: 'Ελληνικά κείμενα É',
  ar: 'مرحبا بالعالم في النظام',
};

async function makeVectorNonLatinSourcePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);
  p.drawText('Bloc japonais : principes fondamentaux du moteur de mise en page.', { x: 72, y: 700, size: 12, font, color: ink });
  p.drawText('Bloc cyrillique : architecture modulaire et traitement local rapide.', { x: 72, y: 610, size: 12, font, color: ink });
  p.drawText('Bloc grec : vérification hors ligne et précision typographique.', { x: 72, y: 520, size: 12, font, color: ink });
  p.drawText('Bloc arabe : gestion complète des écritures complexes à droite.', { x: 72, y: 430, size: 12, font, color: ink });
  return doc.save();
}

const PARITY_EXPECTED = {
  header: 'ANNUAL TECHNICAL REPORT',
  leftProse: 'Modular design ensures reliable offline reader engine evolution in every browser.',
  rightProse: 'Isolated components preserve geometric stability and typographic clarity on every export.',
  mathOrig: 'E = mc²',
  cjkCyr: '多言語要約 — Архитектура',
  arabic: 'مرحبا بالعالم في النظام',
};

async function makeExportParityPdf() {
  const mathCps = [...PARITY_EXPECTED.mathOrig].map((ch) => ch.codePointAt(0));
  const cmmiInfo = buildSyntheticTtfWithMeta(mathCps, { hasComposite: false, psName: 'CMMI10' });
  const doc = await PDFDocument.create();
  doc.registerFontkit(makeFixtureFontkit(cmmiInfo));
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const cmmiFont = await doc.embedFont(cmmiInfo.bytes);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);

  p.drawRectangle({ x: 54, y: 718, width: 504, height: 38, color: rgb(0.08, 0.14, 0.28) });
  p.drawText('RAPPORT TECHNIQUE ANNUEL', { x: 196, y: 732, size: 13, font: bold, color: rgb(0.97, 0.98, 0.99) });

  const leftLines = [
    'La conception modulaire garantit une',
    'évolution fiable du moteur de lecture',
    'hors ligne dans chaque navigateur.',
  ];
  leftLines.forEach((line, i) => {
    p.drawText(line, { x: 54, y: 676 - i * 15, size: 11, font, color: ink });
  });
  const rightLines = [
    'Les composants isolés préservent la',
    'stabilité géométrique et la netteté',
    'typographique lors de chaque export.',
  ];
  rightLines.forEach((line, i) => {
    p.drawText(line, { x: 322, y: 676 - i * 15, size: 11, font, color: ink });
  });

  p.drawText(PARITY_EXPECTED.mathOrig, { x: 256, y: 575, size: 14, font: cmmiFont, color: rgb(0.08, 0.08, 0.1) });

  p.drawText('Bloc multilingue : principes clés et architecture locale.', { x: 54, y: 490, size: 12, font, color: ink });

  p.drawText('Bloc arabe : rendu droite à gauche haute précision.', { x: 54, y: 410, size: 12, font, color: ink });

  return doc.save();
}

async function makeGlossaryMinerBookPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.1, 0.12);

  for (let pageNo = 1; pageNo <= 3; pageNo++) {
    const p = doc.addPage([612, 792]);
    p.drawRectangle({ x: 54, y: 716, width: 504, height: 36, color: rgb(0.12, 0.16, 0.22) });
    p.drawText('POSITION BASSE', { x: 245, y: 729, size: 13, font: bold, color: rgb(0.97, 0.97, 0.97) });
    p.drawText('ÉCHAUFFEMENT', { x: 54, y: 650, size: 15, font: bold, color: ink });
    if (pageNo <= 2) {
      p.drawText('VARIANTE 1', { x: 54, y: 585, size: 12, font: bold, color: ink });
    }
    p.drawText('RÉPÉTITIONS', { x: 54, y: 520, size: 12, font: bold, color: ink });
    p.drawText('Pour', { x: 54, y: 455, size: 11, font, color: ink });
    p.drawText('Dans', { x: 54, y: 400, size: 11, font, color: ink });
    const prose = [
      `Chapitre ${pageNo} : gardez le buste parfaitement stable et respirez calmement`,
      `tout au long de cette séquence technique prévue pour la séance numéro ${pageNo}`,
      'en évitant toute tension inutile au niveau des épaules et de la nuque.',
    ];
    prose.forEach((line, idx) => {
      p.drawText(line, { x: 54, y: 310 - idx * 16, size: 11, font, color: ink });
    });
  }
  return doc.save();
}

const ARXIV_REG_WIDE_LABEL_TR =
  'Comprehensive technical architecture overview covering every single validation module';
const ARXIV_REG_NARROW_LABEL_TR = 'FLEXIBILITY GUIDE';

async function makeArxivRealDocRegressionPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);

  p.drawRectangle({ x: 54, y: 734, width: 504, height: 38, color: rgb(0.14, 0.12, 0.18) });
  p.drawText('SYNTHESE TECHNIQUE COMPLETE', { x: 112, y: 744, size: 22, font: bold, color: rgb(0.98, 0.98, 0.98) });

  p.drawText('1 Introduction aux architectures modernes', { x: 54, y: 696, size: 12, font: bold, color: ink });
  const bodyLines = [
    'Les architectures modernes de calcul optimisent le traitement',
    'parallèle des séquences longues sur chaque couche matricielle',
    'afin de garantir une convergence rapide et reproductible.',
  ];
  bodyLines.forEach((line, i) => {
    p.drawText(line, { x: 54, y: 672 - i * 13, size: 10, font, color: ink });
  });

  const drawExactWidthTwoLine = (x, y, targetBoxW, l1a, l1b, l2) => {
    const rawW = targetBoxW - 4;
    const w1b = font.widthOfTextAtSize(l1b, 10);
    p.drawText(l1a, { x, y, size: 10, font, color: ink });
    p.drawText(l1b, { x: x + rawW - w1b, y, size: 10, font, color: ink });
    p.drawText(l2, { x, y: y - 13, size: 10, font, color: ink });
  };
  drawExactWidthTwoLine(54, 616, 140, 'Chaque bloc compact', 'ajuste', 'sa taille dans le cadre.');
  p.drawText('Ligne de butée gauche fixe.', { x: 54, y: 586, size: 10, font, color: ink });

  drawExactWidthTwoLine(248, 616, 129, 'Le calcul borne', 'marge', 'précise et stable.');
  p.drawText('Ligne de butée droite fixe.', { x: 248, y: 586, size: 10, font, color: ink });

  p.drawText('MultiHead(Q, K, V) = Concat(head1, ..., headh)W', { x: 176, y: 536, size: 10, font, color: ink });
  p.drawText('where headi = Attention(QWi, KWi, VWi)', { x: 196, y: 521, size: 10, font, color: ink });

  p.drawRectangle({ x: 64, y: 452, width: 430, height: 0.8, color: ink });
  p.drawRectangle({ x: 64, y: 434, width: 430, height: 0.5, color: ink });
  p.drawRectangle({ x: 64, y: 392, width: 430, height: 0.8, color: ink });

  const tableRows = [
    { y: 438, f: bold, cells: [[64, 'Type de couche'], [216, 'Complexité'], [360, 'Opérations séq.']] },
    { y: 426.5, f: font, cells: [[64, 'Auto-attention'], [216, 'Quadratique'], [360, 'O(1)']] },
    { y: 415.0, f: font, cells: [[64, 'Récurrente'], [216, 'Linéaire'], [360, 'Séquentielle']] },
    { y: 403.5, f: font, cells: [[64, 'Convolutive'], [216, 'Locale'], [360, 'Constante']] },
  ];
  for (const row of tableRows) {
    for (const [cx, text] of row.cells) {
      p.drawText(text, { x: cx, y: row.y, size: 10, font: row.f, color: ink });
    }
  }

  p.drawText('SOUPLESSE', { x: 54, y: 210, size: 6.8, font: bold, color: ink });

  p.drawText('1. Note méthodologique sur la hiérarchie typographique des titres et des notes.', {
    x: 54, y: 120, size: 9, font, color: ink,
  });
  p.drawText('Les tailles natives doivent rester nettement séparées entre titre, corps et note.', {
    x: 54, y: 108, size: 9, font, color: ink,
  });

  return doc.save();
}

async function makeGlossaryOver30BookPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.1, 0.12);

  for (let pageNo = 1; pageNo <= 35; pageNo++) {
    const p = doc.addPage([612, 792]);
    if (pageNo === 32 || pageNo === 34) {
      p.drawRectangle({ x: 54, y: 716, width: 504, height: 36, color: rgb(0.12, 0.16, 0.22) });
      p.drawText('POSITION BASSE', { x: 245, y: 729, size: 13, font: bold, color: rgb(0.97, 0.97, 0.97) });
      p.drawText('VARIANTE 1', { x: 54, y: 650, size: 12, font: bold, color: ink });
      p.drawText('@mphora', { x: 54, y: 585, size: 14, font: bold, color: ink });
      p.drawText('8O EXERCICES', { x: 54, y: 520, size: 13, font: bold, color: ink });
      p.drawText('a) très dur ?', { x: 54, y: 460, size: 11, font, color: ink });
      p.drawText(`Page ${pageNo} : effectuez chaque mouvement lentement en gardant le dos bien droit`, {
        x: 54, y: 360, size: 11, font, color: ink,
      });
      p.drawText(`et en contrôlant votre respiration durant toute la séance numéro ${pageNo}.`, {
        x: 54, y: 344, size: 11, font, color: ink,
      });
    }
  }
  return doc.save();
}

async function makeUiPolishOutlinePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.1, 0.1, 0.12);

  const p1 = doc.addPage([612, 792]);
  p1.drawText('CHAPITRE UN : ERGONOMIE VISUELLE', { x: 72, y: 720, size: 14, font: bold, color: ink });
  p1.drawText('Premier paragraphe de démonstration pour vérifier la mise en page calme et réactive.', {
    x: 72, y: 675, size: 11, font, color: ink,
  });
  p1.drawText('Deuxième paragraphe destiné au contrôle du popover compact et du clic extérieur.', {
    x: 72, y: 615, size: 11, font, color: ink,
  });

  const p2 = doc.addPage([612, 792]);
  p2.drawText('CHAPITRE DEUX : ANNEXE TECHNIQUE', { x: 72, y: 720, size: 14, font: bold, color: ink });
  p2.drawText('Contenu secondaire pour valider la navigation par sommaire.', {
    x: 72, y: 675, size: 11, font, color: ink,
  });

  const outlinesRef = doc.context.nextRef();
  const item1Ref = doc.context.nextRef();
  const item2Ref = doc.context.nextRef();
  doc.context.assign(item1Ref, doc.context.obj({
    Title: PDFString.of('Chapter 1: Very Long Outline Section Heading That Must Wrap Cleanly Without Horizontal Clipping'),
    Parent: outlinesRef,
    Next: item2Ref,
    Dest: [p1.ref, PDFName.of('Fit')],
  }));
  doc.context.assign(item2Ref, doc.context.obj({
    Title: PDFString.of('Chapter 2: Technical Appendix and Visual Ergonomics Verification'),
    Parent: outlinesRef,
    Prev: item1Ref,
    Dest: [p2.ref, PDFName.of('Fit')],
  }));
  doc.context.assign(outlinesRef, doc.context.obj({
    Type: PDFName.of('Outlines'),
    First: item1Ref,
    Last: item2Ref,
    Count: 2,
  }));
  doc.catalog.set(PDFName.of('Outlines'), outlinesRef);

  return doc.save();
}

async function makeComplexVectorSourcePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([612, 792]);
  const ink = rgb(0.1, 0.1, 0.12);
  p.drawText('Bloc arabe mixte : numero de page et format numerique.', { x: 72, y: 700, size: 12, font, color: ink });
  p.drawText('Bloc devanagari : rendu vectoriel avec diacritiques.', { x: 72, y: 610, size: 12, font, color: ink });
  p.drawText('Bloc persan : gestion du liant sans chasse.', { x: 72, y: 520, size: 12, font, color: ink });
  return doc.save();
}

async function inspectPdfComplexVector(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  let hasType0 = false;
  for (const [, obj] of doc.context.enumerateIndirectObjects()) {
    if (obj instanceof PDFDict) {
      const subtype = obj.lookup(PDFName.of('Subtype'));
      if (subtype === PDFName.of('Type0') || subtype === PDFName.of('CIDFontType2')) {
        hasType0 = true;
        break;
      }
    }
  }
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
  let hasNotdefHex = false;
  for (const arr of raw.match(/\[[^\]]*\]\s*TJ\b/g) || []) {
    for (const h of arr.match(/<([0-9a-fA-F]+)>/g) || []) {
      const inner = h.slice(1, -1);
      for (let i = 0; i + 3 < inner.length; i += 4) {
        if (inner.slice(i, i + 4) === '0000') hasNotdefHex = true;
      }
    }
  }
  return {
    raw,
    hasType0,
    hasTj: /\]\s*TJ\b/.test(raw),
    hasNonZeroTs: /(?:^|\s)[1-9][0-9.]*\s+Ts\b/.test(raw),
    hasZeroTs: /(?:^|\s)0\s+Ts\b/.test(raw),
    hasNotdefHex,
  };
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

async function extractPdfFilledRects(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);
  const contents = page.node.Contents();
  if (!contents) return [];
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  const rects = [];
  for (const ref of refs) {
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) continue;
    const hasFilter = !!stream.dict.lookup(PDFName.of('Filter'));
    const data = hasFilter ? inflateSync(stream.contents) : stream.contents;
    const raw = Buffer.from(data).toString('latin1');
    const cmRectRe = /1\s+0\s+0\s+1\s+(-?[\d.]+)\s+(-?[\d.]+)\s+cm[\s\S]{0,160}?0\s+0\s+m\s+0\s+(-?[\d.]+)\s+l\s+(-?[\d.]+)\s+(-?[\d.]+)\s+l\s+(-?[\d.]+)\s+0\s+l\s+h\s+f\*?/g;
    for (const m of raw.matchAll(cmRectRe)) {
      const x = Number(m[1]), y = Number(m[2]), h = Number(m[3]), w = Number(m[4]);
      if (Number.isFinite(x) && Number.isFinite(y) && w > 0 && h > 0) rects.push({ x, y, w, h });
    }
    const bareRe = /(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s+re\s+f\*?/g;
    for (const m of raw.matchAll(bareRe)) {
      const x = Number(m[1]), y = Number(m[2]), w = Number(m[3]), h = Number(m[4]);
      if (Number.isFinite(x) && Number.isFinite(y) && w > 0 && h > 0) rects.push({ x, y, w, h });
    }
  }
  return rects;
}

async function extractPdfOverlayTextRuns(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);
  const contents = page.node.Contents();
  if (!contents) return [];
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  const targetRefs = refs.length > 1 ? refs.slice(1) : refs;
  const helvBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const runs = [];
  for (const ref of targetRefs) {
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) continue;
    const hasFilter = !!stream.dict.lookup(PDFName.of('Filter'));
    const data = hasFilter ? inflateSync(stream.contents) : stream.contents;
    const raw = Buffer.from(data).toString('latin1');
    let curFont = '';
    let curSize = 0;
    let curX = 0;
    let curY = 0;
    let curScaleX = 1;
    let curTz = 100;
    for (const lineRaw of raw.split(/\r?\n/)) {
      const line = lineRaw.trim();
      let m;
      if ((m = line.match(/^\/(\S+)\s+(-?[\d.eE+-]+)\s+Tf$/))) {
        curFont = m[1];
        curSize = Number(m[2]);
      } else if ((m = line.match(/^(-?[\d.eE+-]+)\s+Tz$/))) {
        curTz = Number(m[1]);
      } else if ((m = line.match(/^(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+Tm$/))) {
        curScaleX = Number(m[1]) || 1;
        curX = Number(m[5]);
        curY = Number(m[6]);
      } else if ((m = line.match(/^(-?[\d.eE+-]+)\s+(-?[\d.eE+-]+)\s+Td$/))) {
        curX += Number(m[1]);
        curY += Number(m[2]);
      } else if ((m = line.match(/^<([0-9a-fA-F]+)>\s+Tj$/))) {
        let str = '';
        for (let i = 0; i + 1 < m[1].length; i += 2) {
          str += String.fromCharCode(parseInt(m[1].slice(i, i + 2), 16));
        }
        const rawTw = curSize > 0 ? helvBold.widthOfTextAtSize(str, curSize) : 0;
        const effectiveTw = rawTw * Math.abs(curScaleX) * (curTz / 100);
        runs.push({ str, x: curX, y: curY, size: curSize, font: curFont, tz: curTz, scaleX: curScaleX, helvBoldTw: effectiveTw });
      }
    }
  }
  return runs;
}

let cachedPdfjsLib = null;
async function extractPdfTextWithPdfJs(pdfBytes, pageNumber = 1) {
  if (!cachedPdfjsLib) {
    cachedPdfjsLib = await import(pathToFileURL(path.join(ROOT, 'vendor/pdf.js')).href);
    cachedPdfjsLib.GlobalWorkerOptions.workerSrc = pathToFileURL(path.join(ROOT, 'vendor/pdf.worker.js')).href;
  }
  const task = cachedPdfjsLib.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  const doc = await task.promise;
  try {
    const page = await doc.getPage(pageNumber);
    const tc = await page.getTextContent();
    const items = (tc.items || []).map((it) => String(it.str || ''));
    page.cleanup();
    return { text: items.join(' '), rawJoined: items.join(''), itemCount: items.length };
  } finally {
    await task.destroy();
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
};

test('headless browser E2E invariants under production _headers CSP', { timeout: 360000 }, async (t) => {
  const browserBin = findBrowser();
  if (!browserBin) {
    const underNodeTestRunner = Boolean(process.env.NODE_TEST_CONTEXT) ||
      process.execArgv.some((a) => a === '--test' || a.startsWith('--test-'));
    if (underNodeTestRunner) {
      t.skip('No Chromium/Brave browser found; skipping browser E2E under node --test');
      return;
    }
    throw new Error('No Chromium/Brave browser found; set BROWSER=/path/to/browser');
  }
  const e2eFilter = (process.env.E2E_FILTER || '').trim().toLowerCase();
  const subtest = (name, fn) => {
    if (e2eFilter && !name.toLowerCase().includes(e2eFilter)) {
      return t.test(name, { skip: `filtered by E2E_FILTER=${process.env.E2E_FILTER}` }, () => {});
    }
    return t.test(name, fn);
  };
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
    '/fixtures/realbook-reg.pdf': await makeRealBookRegressionPdf(),
    '/fixtures/arxiv-tech.pdf': await makeArxivTechnicalPdf(),
    '/fixtures/vertical-cjk.pdf': await makeVerticalCjkPdf(),
    '/fixtures/two-up-spread.pdf': await makeTwoUpSpreadPdf(),
    '/fixtures/vector-nonlatin.pdf': await makeVectorNonLatinSourcePdf(),
    '/fixtures/export-parity.pdf': await makeExportParityPdf(),
    '/fixtures/glossary-miner.pdf': await makeGlossaryMinerBookPdf(),
    '/fixtures/arxiv-regression.pdf': await makeArxivRealDocRegressionPdf(),
    '/fixtures/glossary-over30.pdf': await makeGlossaryOver30BookPdf(),
    '/fixtures/ui-polish-outline.pdf': await makeUiPolishOutlinePdf(),
    '/fixtures/complex-vector.pdf': await makeComplexVectorSourcePdf(),
    '/fixtures/scan.pdf': null,
    '/fixtures/scan-with-stamp.pdf': null,
    '/fixtures/scan-invisible-ocr.pdf': null,
    '/fixtures/heron-scan.pdf': null,
    '/fixtures/heron-postproc-scan.pdf': null,
  };
  const apiCalls = [];
  let failApiRemaining = 0;
  let apiDelayMs = 70;
  let apiGate = null;
  let inFlightApi = 0;
  let maxConcurrentApi = 0;
  const defaultMockTranslate = makeBatchAwareMock((seg) => `[EN] ${seg}`);
  let mockTranslate = defaultMockTranslate;

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    if (u.pathname === '/mock/v1/chat/completions') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST,OPTIONS' });
        return res.end();
      }
      if (failApiRemaining > 0) {
        failApiRemaining--;
        res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Retry-After': '0' });
        return res.end('Simulated upstream 500');
      }
      inFlightApi++;
      if (inFlightApi > maxConcurrentApi) maxConcurrentApi = inFlightApi;
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        apiCalls.push(body);
        if (apiGate) await apiGate;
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
  const dbgPort = await reserveEphemeralPort();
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
    let recordModelRequests = false;
    const recordedModelUrls = [];
    let recordAllRequests = false;
    const recordedRequestUrls = [];
    let expectedHttpErrorStatus = null;
    let harfBuzzMockModuleSrc = null;
    const MODEL_URL_RE = /bcebos\.com|PP-OCRv6.*\.tar/i;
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
      } else if (d.method === 'Network.requestWillBeSent') {
        const reqUrl = d.params?.request?.url || '';
        if (recordModelRequests && MODEL_URL_RE.test(reqUrl)) recordedModelUrls.push(reqUrl);
        if (recordAllRequests && reqUrl) recordedRequestUrls.push(reqUrl);
      } else if (d.method === 'Fetch.requestPaused') {
        const { requestId, request } = d.params;
        if (harfBuzzMockModuleSrc && /cdn\.jsdelivr\.net\/npm\/harfbuzzjs@1\.6\.4/i.test(request?.url || '')) {
          cdp('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/javascript; charset=utf-8' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: Buffer.from(harfBuzzMockModuleSrc, 'utf8').toString('base64'),
          }).catch(() => {});
          return;
        }
        if (/cdn\.jsdelivr\.net\/npm\/harfbuzzjs@1\.6\.4/i.test(request?.url || '')) {
          cdp('Fetch.continueRequest', { requestId }).catch(() => {});
          return;
        }
        if (recordModelRequests && MODEL_URL_RE.test(request?.url || '')) recordedModelUrls.push(request.url);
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
        const allowedHttp = expectedHttpErrorStatus !== null && txt.includes(`status of ${expectedHttpErrorStatus}`);
        if (!txt.includes('onnxruntime') && !allowedHttp) {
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
    await cdp('Fetch.enable', {
      patterns: [
        { urlPattern: 'https://paddle-model-ecology.bj.bcebos.com/*' },
        { urlPattern: 'https://cdn.jsdelivr.net/npm/harfbuzzjs@1.6.4/*' },
      ],
    });

    const scanJpegB64 = await evalJs(`(() => {
      const c = document.createElement('canvas');
      c.width = 900; c.height = 1274;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#222224'; g.fillRect(60, 120, 780, 44);
      g.fillStyle = '#f6f6f4'; g.font = 'bold 26px Helvetica, Arial, sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('POSITION BASSE', 450, 142);
      g.fillStyle = '#141414'; g.font = '26px Georgia, serif'; g.textAlign = 'left';
      g.fillText('Pour protéger le dos, gardez le ventre', 90, 340);
      g.fillText('bien gainé et légèrement rentré durant', 90, 384);
      g.fillText('toutes les répétitions de cet exercice.', 90, 428);
      return c.toDataURL('image/jpeg', 0.92).split(',')[1];
    })()`);
    const scanJpegBuf = Buffer.from(scanJpegB64, 'base64');
    fixtures['/fixtures/scan.pdf'] = await makeScanPdfFromJpeg(scanJpegBuf);
    fixtures['/fixtures/scan-with-stamp.pdf'] = await makeScanWithStampPdf(scanJpegBuf);
    fixtures['/fixtures/scan-invisible-ocr.pdf'] = await makeInvisibleOcrScanPdf(scanJpegBuf);

    const heronScanJpegB64 = await evalJs(`(() => {
      const c = document.createElement('canvas');
      c.width = 900; c.height = 1274;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#141414'; g.font = '24px Georgia, serif'; g.textAlign = 'left'; g.textBaseline = 'middle';
      g.fillText('Premier bloc editorial gauche', 60, 200);
      g.fillText('continue sans aucune coupure', 60, 240);
      g.fillText('second bloc editorial distinct', 60, 280);
      g.fillText('protege par la barriere heron.', 60, 320);
      g.fillStyle = '#eef3f8'; g.fillRect(520, 160, 340, 260);
      g.strokeStyle = '#4a6b8a'; g.lineWidth = 3; g.strokeRect(520, 160, 340, 260);
      g.fillStyle = '#141414'; g.font = 'bold 24px Helvetica, Arial, sans-serif';
      g.fillText('DIAGRAM ALPHA', 560, 240);
      g.fillText('CHART BETA', 560, 300);
      return c.toDataURL('image/jpeg', 0.92).split(',')[1];
    })()`);
    fixtures['/fixtures/heron-scan.pdf'] = await makeScanPdfFromJpeg(Buffer.from(heronScanJpegB64, 'base64'));

    const heronPostprocJpegB64 = await evalJs(`(() => {
      const c = document.createElement('canvas');
      c.width = 900; c.height = 1274;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height);
      g.fillStyle = '#141414'; g.font = 'bold 28px Helvetica, Arial, sans-serif'; g.textAlign = 'left'; g.textBaseline = 'middle';
      g.fillText('CHAPITRE QUATRE', 60, 100);
      g.font = '24px Georgia, serif';
      g.fillText('Premier bloc editorial gauche', 60, 200);
      g.fillText('continue sans aucune coupure', 60, 240);
      g.fillText('second bloc editorial distinct', 60, 280);
      g.fillText('protege par la barriere heron.', 60, 320);
      g.fillStyle = '#eef3f8'; g.fillRect(520, 160, 340, 260);
      g.strokeStyle = '#4a6b8a'; g.lineWidth = 3; g.strokeRect(520, 160, 340, 260);
      g.fillStyle = '#141414'; g.font = 'bold 24px Helvetica, Arial, sans-serif';
      g.fillText('DIAGRAM ALPHA', 560, 240);
      g.fillText('CHART BETA', 560, 300);
      return c.toDataURL('image/jpeg', 0.92).split(',')[1];
    })()`);
    fixtures['/fixtures/heron-postproc-scan.pdf'] = await makeScanPdfFromJpeg(Buffer.from(heronPostprocJpegB64, 'base64'));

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
          writingMode: cs.writingMode || '',
          dataWritingMode: el.dataset.writingMode || '',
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

    await subtest('0-6. core reader, OCR scan, settings, errors, and WebGPU CTA invariants', async () => {
    pageErrors.length = 0;
    mockTranslate = defaultMockTranslate;
    apiDelayMs = 70;
    await cdp('Page.navigate', { url: `${base}/` });
    await waitFor(`document.getElementById('bootOverlay')?.hidden === true`);
    await evalJs(`new Promise((res, rej) => {
      const del = indexedDB.deleteDatabase('pdf-translator-v2');
      del.onsuccess = del.onerror = () => {
        const req = indexedDB.open('pdf-translator-v2', 2);
        req.onupgradeneeded = () => {};
        req.onsuccess = () => { req.result.close(); res(true); };
        req.onerror = () => rej(req.error);
      };
    })`);

    const letterUploadPath = path.join(userDataDir, 'long-sample-document-filename-check.pdf');
    fs.writeFileSync(letterUploadPath, fixtures['/fixtures/letter.pdf']);
    await cdp('Page.navigate', { url: `${base}/?source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('bootOverlay')?.hidden === true && document.getElementById('file')?.disabled === false && (document.getElementById('srcLang')?.options?.length || 0) > 0`);
    assert.equal(await evalJs(`document.getElementById('cfgPill').textContent`), 'FR→EN · Custom API');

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

    const callsBeforeRetr = apiCalls.length;
    await evalJs(`document.querySelector('#overlay .blk').click()`);
    await waitFor(`document.getElementById('popover')?.hidden === false`);
    const pop = await evalJs(`({ src: document.getElementById('popSrc').textContent, tr: document.getElementById('popTr').textContent })`);
    assert.ok(pop.src.length > 0 && pop.tr.startsWith('[EN] '), `popover must display original and translation: ${JSON.stringify(pop)}`);
    await evalJs(`document.getElementById('btnRetranslate').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('Re-translated') && !document.getElementById('btnTranslate').disabled`);
    assert.equal(apiCalls.length, callsBeforeRetr + 1, 'Re-translate block should make exactly 1 API call');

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
          '#btnTranslate', '#btnView', '#btnPeek', '#btnExport', '#btnSettings', '#btnSearch', '#btnHelp',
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
      assert.ok(geom.items.some((it) => it.sel === '#btnSearch'), `#btnSearch must be visible in #topbar at ${vw}x${vh}`);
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

    const ocrCacheKeys = await evalJs(`(async () => {
      const cache = await caches.open('paddleocr-cache-v1');
      return (await cache.keys()).map((r) => r.url);
    })()`);
    assert.ok(
      ocrCacheKeys.some((u) => u.includes('PP-OCRv6') && /_det_/i.test(u)),
      `paddleocr-cache-v1 must contain PP-OCRv6 det entry after scan OCR, got: ${JSON.stringify(ocrCacheKeys)}`
    );
    assert.ok(
      ocrCacheKeys.some((u) => u.includes('PP-OCRv6') && /_rec_/i.test(u)),
      `paddleocr-cache-v1 must contain PP-OCRv6 rec entry after scan OCR, got: ${JSON.stringify(ocrCacheKeys)}`
    );

    await evalJs(`new Promise((res, rej) => {
      const req = indexedDB.open('pdf-translator-v2');
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('pages', 'readwrite');
        tx.objectStore('pages').clear();
        tx.oncomplete = () => { db.close(); res(true); };
        tx.onerror = () => { db.close(); rej(tx.error); };
      };
      req.onerror = () => rej(req.error);
    })`);

    await cdp('Network.enable');
    recordedModelUrls.length = 0;
    recordModelRequests = true;
    try {
      await evalJs(`window.__e2eReloading = true`);
      await cdp('Page.reload', { ignoreCache: true });
      await waitFor(
        `window.__e2eReloading !== true && document.getElementById('bootOverlay')?.hidden === true && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`,
        60000
      );
      await evalJs(`(() => {
        window.__e2eActivityMsgs = [];
        const el = document.getElementById('activityText');
        if (el) {
          const obs = new MutationObserver(() => {
            const t = (el.textContent || '').trim();
            if (t) window.__e2eActivityMsgs.push(t);
          });
          obs.observe(el, { childList: true, characterData: true, subtree: true });
        }
      })()`);
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(
        `document.getElementById('status')?.textContent.includes('(OCR)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`,
        60000
      );
      assert.deepEqual(
        recordedModelUrls,
        [],
        `warm hard reload (ignoreCache: true) must make 0 network requests for PP-OCRv6 .tar models, saw: ${JSON.stringify(recordedModelUrls)}`
      );
      const warmReloadCheck = await evalJs(`({
        blks: [...document.querySelectorAll('#overlay .blk')].map((el) => ({ src: el.title, tr: el.textContent })),
        activityMsgs: window.__e2eActivityMsgs || [],
        modelRes: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /bcebos\\.com|PP-OCRv6.*\\.tar/i.test(n)),
      })`);
      assert.deepEqual(warmReloadCheck.modelRes, [], `PerformanceResourceTiming must record 0 PP-OCRv6 .tar requests on warm reload, saw: ${JSON.stringify(warmReloadCheck.modelRes)}`);
      assert.ok(warmReloadCheck.blks.some((b) => /prot[eé]ger/i.test(b.src)), `warm-cached PP-OCRv6 must still extract scan prose, got: ${JSON.stringify(warmReloadCheck.blks)}`);
      assert.ok(
        !warmReloadCheck.activityMsgs.some((m) => /downloading\s+PP-OCRv6/i.test(m)),
        `warm-cached PP-OCRv6 must not display misleading downloading copy, saw: ${JSON.stringify(warmReloadCheck.activityMsgs)}`
      );

      await evalJs(`(() => { const s = document.getElementById('srcLang'); s.value = 'en'; s.dispatchEvent(new Event('change')); })()`);
      await waitFor(
        `document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('status')?.textContent.includes('(OCR)') && !document.getElementById('btnTranslate').disabled`,
        30000
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(
        `document.getElementById('status')?.textContent.includes('(OCR)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`,
        60000
      );
      assert.deepEqual(
        recordedModelUrls,
        [],
        `same-session fr -> en OCR switch must reuse PP-OCRv6 engine with 0 model network requests, saw: ${JSON.stringify(recordedModelUrls)}`
      );
    } finally {
      recordModelRequests = false;
      await cdp('Network.disable').catch(() => {});
    }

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

    const coreMetrics = await evalJs(`window.__pdfTranslatorDiag?.getMetrics?.() || null`);
    assert.ok(
      coreMetrics && typeof coreMetrics.stages === 'object' &&
      typeof coreMetrics.counters === 'object' && typeof coreMetrics.gauges === 'object' &&
      Array.isArray(coreMetrics.recentSpans) && coreMetrics.recentSpans.length >= 1 &&
      coreMetrics.stages['pdf.render']?.count >= 1,
      `window.__pdfTranslatorDiag.getMetrics() must return populated telemetry, got ${JSON.stringify(coreMetrics)}`
    );

    failApiRemaining = 4;
    expectedHttpErrorStatus = '500';
    try {
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('noticeBar')?.hidden === false && document.getElementById('noticeBar').classList.contains('error') && !document.getElementById('btnTranslate').disabled`);
      assert.match(await evalJs(`document.getElementById('noticeText').textContent`), /HTTP 500/);
      const apiErrBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
      assert.ok(apiErrBtns.includes('Open API Settings'), `translation errors should suggest API settings, got ${JSON.stringify(apiErrBtns)}`);
      failApiRemaining = 0;
      await evalJs(`document.querySelector('#noticeActions button.primary').click()`);
      await waitFor(`document.getElementById('noticeBar')?.hidden === true && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
    } finally {
      failApiRemaining = 0;
      expectedHttpErrorStatus = null;
    }

    expectedHttpErrorStatus = '404';
    try {
      await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/missing.pdf` });
      await waitFor(`document.getElementById('noticeBar')?.hidden === false && document.getElementById('noticeBar').classList.contains('error')`);
      const loadErrBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
      assert.ok(!loadErrBtns.includes('Open API Settings'), `PDF load error must not show Open API Settings, got ${JSON.stringify(loadErrBtns)}`);
    } finally {
      expectedHttpErrorStatus = null;
    }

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

    await subtest('7. DOM visual layout invariants (#overlay .blk zero-overlap, bounded overflow, WCAG >= 4.5:1)', async () => {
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
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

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
        const avgRatio = domBlocks.reduce((s, b) => s + (b.trLen / Math.max(1, b.srcLen)), 0) / domBlocks.length;
        assert.ok(avgRatio >= 1.35, `[${zoomLabel}] expected ~+40% expanded translations (avg >= 1.35x), got ${avgRatio.toFixed(2)}x`);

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
      await evalJs(`(() => { const z = document.getElementById('zoomSel'); z.value = 'fit-page'; z.dispatchEvent(new Event('change')); })()`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      await assertDomLayoutInvariants('fit-page');
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    await subtest('8. non-Latin PNG plate PDF export (Japanese, Arabic, Cyrillic -> Image XObjects + Do ops)', async () => {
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

    await subtest('9. rename-invariant computeDocId IndexedDB cache reuse (0 new API calls on renamed copy)', async () => {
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

      const callsBeforeRenamed = apiCalls.length;
      await navigateAndWait(
        `${base}/?pdf=/fixtures/letter-renamed-copy.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'letter-renamed-copy.pdf' && document.getElementById('status')?.textContent.includes('cached') && !document.getElementById('btnTranslate').disabled`
      );
      const renamedTexts = await evalJs(`[...document.querySelectorAll('#overlay .blk')].map((el) => el.textContent).sort()`);
      assert.deepEqual(renamedTexts, firstTexts, 'renamed copy must restore identical translated overlays from IndexedDB');
      assert.equal(apiCalls.length - callsBeforeRenamed, 0, 'renamed copy must make 0 new mock API calls on load');

      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      assert.equal(apiCalls.length - callsBeforeRenamed, 0, 'renamed copy must make 0 new mock API calls on Translate');
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    await subtest('10a. sparse born-digital chapter page renders via digital PDF with 0 OCR execution', async () => {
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

    await subtest('10b. full-page scan with stray 8pt text stamp routes to OCR via detectFullPageImage', async () => {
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

    await subtest('11. bounded memory 30-page batch translates, exports all 30 pages, and satisfies window.__pdfTranslatorDiag() bounds', async () => {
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

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && document.getElementById('status')?.textContent.includes('Exported 30 page(s)') && !document.getElementById('btnExport').disabled`, 60000);
      const expThirtyBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expThirtyDoc = await PDFDocument.load(expThirtyBytes);
      assert.equal(expThirtyDoc.getPageCount(), 30, 'exported batch PDF must contain all 30 pages');
      const p1Ops = await inspectPdfPageOps(expThirtyBytes, 0);
      const p30Ops = await inspectPdfPageOps(expThirtyBytes, 29);
      assert.ok(p1Ops.fillCount > 0 && p1Ops.textOps > 0, `page 1 (evicted early from LRU) must export translated vector overlay: ${JSON.stringify(p1Ops)}`);
      assert.ok(p30Ops.fillCount > 0 && p30Ops.textOps > 0, `page 30 must export translated vector overlay: ${JSON.stringify(p30Ops)}`);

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

    await subtest('12. real-world ugly PDF archetypes (drop-cap merge, 3x3 table distinct cells, tight 8pt footnote, DOM invariants)', async () => {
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
      await evalJs(`window.dispatchEvent(new Event('resize'))`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const domBlocks = await collectOverlayBlocks();
      const failures = [];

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

      const bodyBlk = domBlocks.find((b) => b.src.includes('protocoles de consensus'));
      const footnoteBlk = domBlocks.find((b) => b.src.includes('Lamport (1998)'));
      if (!bodyBlk || !footnoteBlk) {
        failures.push(`missing body (${Boolean(bodyBlk)}) or footnote (${Boolean(footnoteBlk)}) block`);
      } else if (bodyBlk.id === footnoteBlk.id || bodyBlk.src.includes('Lamport') || footnoteBlk.src.includes('protocoles de consensus')) {
        failures.push(`tight 8pt footnote merged into 11pt body prose (id=${bodyBlk.id}): ${JSON.stringify(bodyBlk.src)}`);
      }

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

    await subtest('13. Arabic RTL DOM layout (dir="rtl", computed direction="rtl", visual invariants) & RTL PNG plate PDF export', async () => {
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

      const vis = checkDomVisualInvariants(domBlocks);
      assert.deepEqual(vis.overlaps, [], `[rtl-ar] visible #overlay .blk pairwise collisions: ${JSON.stringify(vis.overlaps)}`);
      assert.deepEqual(vis.overflows, [], `[rtl-ar] visible #overlay .blk text overflow: ${JSON.stringify(vis.overflows)}`);
      assert.deepEqual(vis.lowContrast, [], `[rtl-ar] visible #overlay .blk WCAG < 4.5:1 failures: ${JSON.stringify(vis.lowContrast)}`);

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

    await subtest('14. context-aware batched API translation (<= 2 HTTP calls) & malformed-batch per-block fallback (zero shift)', async () => {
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

    await subtest('15. anonymized real-book regressions (0 overlap, narrow col, generous leading, brushstroke bg, scanner URL, 3 Tr -> OCR)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      const translateRealBook = (seg) => {
        const s = String(seg || '').trim();
        if (s === 'GUIDE PRATIQUE') return 'PRACTICAL GUIDE';
        if (s === 'ENTRAINEMENT') return 'TRAINING';
        if (s.includes('Gardez') && s.includes('série')) {
          return 'Keep your back straight against the wall, thighs parallel to the floor for the full set.';
        }
        if (s.includes('méthode progressive') && s.includes('récupération nerveuse')) {
          return 'This progressive method strengthens every muscle group without costly equipment while protecting joints and breathing. Regular practice improves posture, flexibility, and nervous recovery after each full weekly session.';
        }
        if (s.includes('Question 2')) return 'Question 2: bend forward with straight legs; your fingertips reach:';
        if (s.includes('le tibia')) return 'a) the shin?';
        if (s.includes('la cheville')) return 'b) the ankle?';
        if (s.includes('le sol')) return 'c) the floor?';
        if (s.includes('Remarque essentielle')) return 'Key note: always train calmly and without pain.';
        return `[EN] ${s}`;
      };
      mockTranslate = makeBatchAwareMock(translateRealBook);

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();

      await navigateAndWait(
        `${base}/?pdf=/fixtures/realbook-reg.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'realbook-reg.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      await evalJs(`window.dispatchEvent(new Event('resize'))`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const domA = await collectOverlayBlocks();
      const failures = [];

      const leakedFooter = domA.filter((b) => /scanpapyrus/i.test(b.src) || /scanpapyrus/i.test(b.text));
      if (leakedFooter.length > 0) {
        failures.push(`bottom-edge scanner URL footer leaked into overlay: ${JSON.stringify(leakedFooter.map((b) => b.src))}`);
      }

      const narrowBlk = domA.find((b) => b.src.includes('Gardez') && b.src.includes('série'));
      if (!narrowBlk) {
        const fragments = domA.filter((b) => /Gardez|droit|cuisses|durant|série/.test(b.src)).map((b) => b.src);
        failures.push(`narrow justified column shredded into ${fragments.length} fragment(s): ${JSON.stringify(fragments)}`);
      }

      const looseBlk = domA.find((b) => b.src.includes('méthode progressive') && b.src.includes('récupération nerveuse'));
      if (!looseBlk) {
        const fragments = domA.filter((b) => /méthode progressive|articulations|souplesse|récupération nerveuse/.test(b.src)).map((b) => b.src);
        failures.push(`generous-leading paragraph shattered into ${fragments.length} block(s): ${JSON.stringify(fragments)}`);
      }

      const promptBlk = domA.find((b) => b.src.includes('Question 2'));
      const choiceA = domA.find((b) => b.src.includes('le tibia'));
      const choiceB = domA.find((b) => b.src.includes('la cheville'));
      const choiceC = domA.find((b) => b.src.includes('le sol'));
      if (!promptBlk || !choiceA || !choiceB || !choiceC) {
        failures.push(`missing multi-choice elements: prompt=${Boolean(promptBlk)} a=${Boolean(choiceA)} b=${Boolean(choiceB)} c=${Boolean(choiceC)}`);
      } else {
        if (promptBlk.id === choiceA.id || promptBlk.src.includes('le tibia')) {
          failures.push(`multi-choice prompt swallowed choice a) into one block: ${JSON.stringify(promptBlk.src)}`);
        }
        const distinctChoiceIds = new Set([promptBlk.id, choiceA.id, choiceB.id, choiceC.id]);
        if (distinctChoiceIds.size < 4) {
          failures.push(`multi-choice prompt + a)/b)/c) collapsed into ${distinctChoiceIds.size} block(s) instead of 4`);
        }
      }

      const brushBlk = domA.find((b) => b.src.includes('Remarque essentielle'));
      if (!brushBlk) {
        failures.push('missing dark-purple brushstroke banner block');
      } else {
        const bgParsed = parseCssRgb(brushBlk.backgroundColor);
        const fgParsed = parseCssRgb(brushBlk.color);
        let bgRgb = bgParsed && bgParsed.alpha >= 0.95 ? bgParsed.rgb : null;
        if (!bgRgb && brushBlk.backgroundImage) {
          const matches = [...brushBlk.backgroundImage.matchAll(/rgb\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*\)/gi)];
          if (matches.length) {
            const last = matches.at(-1);
            bgRgb = [Number(last[1]), Number(last[2]), Number(last[3])];
          }
        }
        if (!bgRgb || !fgParsed) {
          failures.push(`brushstroke banner missing opaque bg/fg: bg=${brushBlk.backgroundColor} bgImg=${brushBlk.backgroundImage} fg=${brushBlk.color}`);
        } else {
          const bgLum = 0.299 * bgRgb[0] + 0.587 * bgRgb[1] + 0.114 * bgRgb[2];
          const fgLum = 0.299 * fgParsed.rgb[0] + 0.587 * fgParsed.rgb[1] + 0.114 * fgParsed.rgb[2];
          const cr = contrastRatio(bgRgb, fgParsed.rgb);
          if (bgLum >= 120) {
            failures.push(`dark brushstroke banner punched bright fallback bg rgb(${bgRgb.join(',')}) (lum=${bgLum.toFixed(1)} >= 120)`);
          }
          if (fgLum <= 180) {
            failures.push(`dark brushstroke banner must use light ink, got rgb(${fgParsed.rgb.join(',')}) (lum=${fgLum.toFixed(1)})`);
          }
          if (cr < 4.5) {
            failures.push(`dark brushstroke banner contrast ${cr.toFixed(2)} < 4.5:1`);
          }
        }
      }

      const visA = checkDomVisualInvariants(domA);
      if (visA.overlaps.length > 0) failures.push(`Part A pairwise overlaps: ${JSON.stringify(visA.overlaps)}`);
      if (visA.overflows.length > 0) failures.push(`Part A text overflows: ${JSON.stringify(visA.overflows)}`);
      const realLowCrA = visA.lowContrast.filter((c) => !(c.reason === 'non-opaque-color' && /linear-gradient/i.test(c.bgImg || '')));
      if (realLowCrA.length > 0) failures.push(`Part A WCAG < 4.5:1 failures: ${JSON.stringify(realLowCrA)}`);

      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (/position\s+basse/i.test(s)) return 'BOTTOM POSITION';
        return `[EN] ${s}`;
      });
      await navigateAndWait(
        `${base}/?pdf=/fixtures/scan-invisible-ocr.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'scan-invisible-ocr.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`(document.getElementById('status')?.textContent.includes('(PDF)') || document.getElementById('status')?.textContent.includes('(OCR)') || document.getElementById('noticeBar')?.hidden === false) && !document.getElementById('btnTranslate').disabled`, 90000);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const statusB = await evalJs(`document.getElementById('status')?.textContent || ''`);
      const domB = await collectOverlayBlocks();
      if (!statusB.includes('(OCR)')) {
        failures.push(`full-page scan with 3 Tr invisible Courier OCR layer must route to (OCR), got status="${statusB}", blocks=${JSON.stringify(domB.map((b) => b.src))}`);
      } else {
        if (!domB.some((b) => /prot[eé]ger/i.test(b.src))) {
          failures.push(`Part B PP-OCRv6 did not extract crisp scanned French prose: ${JSON.stringify(domB.map((b) => b.src))}`);
        }
        if (domB.some((b) => /P0ur\s+pr0teger/i.test(b.src))) {
          failures.push(`Part B leaked degraded 3 Tr invisible text into overlay: ${JSON.stringify(domB.map((b) => b.src))}`);
        }
        const visB = checkDomVisualInvariants(domB);
        if (visB.overlaps.length > 0) failures.push(`Part B pairwise overlaps: ${JSON.stringify(visB.overlaps)}`);
        if (visB.overflows.length > 0) failures.push(`Part B text overflows: ${JSON.stringify(visB.overflows)}`);
        if (visB.lowContrast.length > 0) failures.push(`Part B WCAG < 4.5:1 failures: ${JSON.stringify(visB.lowContrast)}`);
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `real-book regression E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('16. arXiv technical paper mode preserves math equations & code blocks (0 DOM overlay, 0 API tokens, 0 export covers)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = makeBatchAwareMock((seg) => `[EN] ${seg}`);

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/arxiv-tech.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'arxiv-tech.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(installExportSpy);

      const failures = [];
      const preserveChk = await evalJs(`(() => {
        const el = document.getElementById('chkPreserveTech');
        return el ? { exists: true, checked: !!el.checked, type: el.type } : { exists: false };
      })()`);
      if (!preserveChk.exists || !preserveChk.checked) {
        failures.push(`#chkPreserveTech must exist and be checked by default, got ${JSON.stringify(preserveChk)}`);
      }

      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const domBlocks = await collectOverlayBlocks();

      const mustTranslate = [
        'Architecture de calcul',
        'réseaux',
        'x = 0.01',
        'gradients',
        'scores normalisés',
        'empreinte mémoire',
      ];
      for (const needle of mustTranslate) {
        if (!domBlocks.some((b) => b.src.includes(needle) && b.text.includes('[EN]'))) {
          failures.push(`expected translated prose block containing "${needle}", observed: ${JSON.stringify(domBlocks.map((b) => b.src))}`);
        }
      }

      const coveredMath = domBlocks.filter((b) => /L\(x_i\)|P\(y\|x\)|sqrt\(d_k\)/.test(b.src));
      const coveredCode = domBlocks.filter((b) => /def forward|matmul\(x,\s*w_proj\)|return softmax/.test(b.src));
      if (coveredMath.length > 0) {
        failures.push(`display math equation was overlaid in DOM instead of preserved: ${JSON.stringify(coveredMath.map((b) => b.src))}`);
      }
      if (coveredCode.length > 0) {
        failures.push(`monospace code block was overlaid in DOM instead of preserved: ${JSON.stringify(coveredCode.map((b) => b.src))}`);
      }

      const allPromptText = apiCalls.map((c) => (c.messages || []).map((m) => m.content || '').join('\n')).join('\n');
      if (/L\(x_i\)|P\(y\|x\)/.test(allPromptText)) {
        failures.push('display math equation text was sent to translation API (must spend 0 tokens)');
      }
      if (/def forward|matmul\(x,\s*w_proj\)/.test(allPromptText)) {
        failures.push('monospace code block text was sent to translation API (must spend 0 tokens)');
      }

      const vis = checkDomVisualInvariants(domBlocks);
      if (vis.overlaps.length > 0) failures.push(`pairwise DOM overlaps: ${JSON.stringify(vis.overlaps)}`);
      if (vis.overflows.length > 0) failures.push(`DOM text overflows: ${JSON.stringify(vis.overflows)}`);
      if (vis.lowContrast.length > 0) failures.push(`WCAG < 4.5:1 failures: ${JSON.stringify(vis.lowContrast)}`);

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expDoc = await PDFDocument.load(expBytes);
      assert.equal(expDoc.getPageCount(), 1);
      const coverRects = await extractPdfFilledRects(expBytes, 0);
      const intersects = (a, b) =>
        Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 1 &&
        Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 1;
      const mathRegion = { x: 54, y: 600, w: 220, h: 30 };
      const codeRegion = { x: 325, y: 588, w: 220, h: 42 };
      const mathHits = coverRects.filter((r) => intersects(r, mathRegion));
      const codeHits = coverRects.filter((r) => intersects(r, codeRegion));
      if (coverRects.length < 4) {
        failures.push(`expected >= 4 exported prose cover rects, got ${coverRects.length}`);
      }
      if (mathHits.length > 0) {
        failures.push(`exported PDF painted cover rect(s) over preserved math equation: ${JSON.stringify(mathHits)}`);
      }
      if (codeHits.length > 0) {
        failures.push(`exported PDF painted cover rect(s) over preserved code block: ${JSON.stringify(codeHits)}`);
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `arXiv technical mode E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('17. vertical CJK (writing-mode: vertical-rl), outer marginalia & landscape two-up spread reading order', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      const failures = [];

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();

      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (s.includes('第一列')) return '日语竖排第一列正文第二列继续';
        if (s.includes('左側段落')) return '左侧段落的竖排示例正文';
        return s;
      });
      await navigateAndWait(
        `${base}/?pdf=/fixtures/vertical-cjk.pdf&source=ja&target=zh&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'vertical-cjk.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`(document.getElementById('status')?.textContent.includes('(PDF)') || document.getElementById('status')?.textContent.includes('(OCR)') || document.getElementById('status')?.textContent.includes('No text')) && !document.getElementById('btnTranslate').disabled`, 90000);
      await evalJs(`window.dispatchEvent(new Event('resize'))`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const statusVert = await evalJs(`document.getElementById('status')?.textContent || ''`);
      const domVert = await collectOverlayBlocks();
      if (!statusVert.includes('(PDF)')) {
        failures.push(`vertical-cjk.pdf must extract digitally as (PDF), got status="${statusVert}"`);
      }
      const vertBlocks = domVert.filter((b) => b.cls.includes('vertical-rl') && b.writingMode === 'vertical-rl');
      if (vertBlocks.length < 2) {
        failures.push(`expected >= 2 visible .blk.vertical-rl blocks with computed writingMode === "vertical-rl", got ${vertBlocks.length} (all blocks: ${JSON.stringify(domVert.map((b) => ({ cls: b.cls, wm: b.writingMode, src: b.src })))})`);
      } else {
        const rightIdx = domVert.findIndex((b) => b.src.includes('第一列'));
        const leftIdx = domVert.findIndex((b) => b.src.includes('左側段落'));
        if (!(rightIdx >= 0 && leftIdx >= 0 && rightIdx < leftIdx)) {
          failures.push(`vertical-rl reading order must place rightmost paragraph before leftmost paragraph (rightIdx=${rightIdx}, leftIdx=${leftIdx})`);
        }
        const visVert = checkDomVisualInvariants(domVert);
        if (visVert.overlaps.length > 0) failures.push(`vertical CJK pairwise overlaps: ${JSON.stringify(visVert.overlaps)}`);
        if (visVert.overflows.length > 0) failures.push(`vertical CJK overflows: ${JSON.stringify(visVert.overflows)}`);
        if (visVert.lowContrast.length > 0) failures.push(`vertical CJK WCAG failures: ${JSON.stringify(visVert.lowContrast)}`);
      }

      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (s.includes('Page gauche')) return 'Left page: the main body presents the full chapter layout and formatting principles for open two-page printed spreads while outer margins hold concise notes without breaking flow.';
        if (s.includes('Note marginale gauche')) return 'Left margin note explains the verso page.';
        if (s.includes('Page droite')) return 'Right page: the second half of the spread continues the technical exposition across the center binding gutter while keeping visual hierarchy calm and outer notes distinct.';
        if (s.includes('Note marginale droite')) return 'Right margin note summarizes the recto page.';
        return `[EN] ${s}`;
      });
      await navigateAndWait(
        `${base}/?pdf=/fixtures/two-up-spread.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'two-up-spread.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      await evalJs(`window.dispatchEvent(new Event('resize'))`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const domSpread = await collectOverlayBlocks();
      if (domSpread.some((b) => /DRAFT WATERMARK/i.test(b.src))) {
        failures.push('90-degree rotated Latin DRAFT WATERMARK must be dropped on two-up spread');
      }
      const iLeftBody = domSpread.findIndex((b) => b.src.includes('Page gauche'));
      const iLeftMarg = domSpread.findIndex((b) => b.src.includes('Note marginale gauche'));
      const iRightBody = domSpread.findIndex((b) => b.src.includes('Page droite'));
      const iRightMarg = domSpread.findIndex((b) => b.src.includes('Note marginale droite'));
      if (!(iLeftBody >= 0 && iLeftMarg >= 0 && iRightBody >= 0 && iRightMarg >= 0)) {
        failures.push(`missing two-up spread blocks: LBody=${iLeftBody} LMarg=${iLeftMarg} RBody=${iRightBody} RMarg=${iRightMarg}`);
      } else if (!(iLeftBody < iLeftMarg && iLeftMarg < iRightBody && iRightBody < iRightMarg)) {
        failures.push(`expected spread order LBody < LMarg < RBody < RMarg, got LBody=${iLeftBody} LMarg=${iLeftMarg} RBody=${iRightBody} RMarg=${iRightMarg}`);
      }
      const visSpread = checkDomVisualInvariants(domSpread);
      if (visSpread.overlaps.length > 0) failures.push(`two-up spread pairwise overlaps: ${JSON.stringify(visSpread.overlaps)}`);
      if (visSpread.overflows.length > 0) failures.push(`two-up spread overflows: ${JSON.stringify(visSpread.overflows)}`);
      if (visSpread.lowContrast.length > 0) failures.push(`two-up spread WCAG failures: ${JSON.stringify(visSpread.lowContrast)}`);

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `vertical CJK / spread E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('18. client-side selectable vector non-Latin PDF export via #exportFontFile (.ttf subset + pdf.js Unicode recovery + Arabic PNG plate)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (s.includes('Bloc japonais')) return VECTOR_NONLATIN_EXPECTED.ja;
        if (s.includes('Bloc cyrillique')) return VECTOR_NONLATIN_EXPECTED.ru;
        if (s.includes('Bloc grec')) return VECTOR_NONLATIN_EXPECTED.el;
        if (s.includes('Bloc arabe')) return VECTOR_NONLATIN_EXPECTED.ar;
        return VECTOR_NONLATIN_EXPECTED.ja;
      });

      const fontCps = [];
      for (let cp = 0x20; cp <= 0x7E; cp++) fontCps.push(cp);
      fontCps.push(0x00C9);
      for (const s of [VECTOR_NONLATIN_EXPECTED.ja, VECTOR_NONLATIN_EXPECTED.ru, VECTOR_NONLATIN_EXPECTED.el]) {
        for (const ch of s) fontCps.push(ch.codePointAt(0));
      }
      const synthTtf = buildSyntheticTtfWithMeta(fontCps, { hasComposite: true, psName: 'SyntheticUnicodeVec' });
      const ttfPath = path.join(userDataDir, 'synthetic-unicode.ttf');
      fs.writeFileSync(ttfPath, synthTtf.bytes);

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/vector-nonlatin.pdf&source=fr&target=ja&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'vector-nonlatin.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(installExportSpy);

      await evalJs(`document.getElementById('btnSettings').click()`);
      await waitFor(`document.getElementById('drawer')?.hidden === false`);
      const docNode = await cdp('DOM.getDocument');
      const fontInput = await cdp('DOM.querySelector', { nodeId: docNode.root.nodeId, selector: '#exportFontFile' });
      assert.ok(fontInput.nodeId > 0, '#exportFontFile file input must exist in Settings Export card for selectable vector non-Latin export');
      await cdp('DOM.setFileInputFiles', { nodeId: fontInput.nodeId, files: [ttfPath] });
      await waitFor(`(document.getElementById('exportScriptNote')?.textContent || '').toLowerCase().includes('using selectable vector font')`, 10000);
      await evalJs(`document.getElementById('btnCloseDrawer').click()`);

      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const domBlocks = await collectOverlayBlocks();
      const vis = checkDomVisualInvariants(domBlocks);
      assert.deepEqual(vis.overlaps, [], `[vector-export] DOM overlaps: ${JSON.stringify(vis.overlaps)}`);
      assert.deepEqual(vis.overflows, [], `[vector-export] DOM overflows: ${JSON.stringify(vis.overflows)}`);
      assert.deepEqual(vis.lowContrast, [], `[vector-export] WCAG failures: ${JSON.stringify(vis.lowContrast)}`);

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expDoc = await PDFDocument.load(expBytes);
      assert.equal(expDoc.getPageCount(), 1);
      assert.deepEqual(expDoc.getPage(0).getSize(), { width: 612, height: 792 });

      const ops = await inspectPdfPageOps(expBytes, 0);
      assert.ok(ops.imageXObjectCount >= 1 && ops.imageXObjectCount < 4, `expected Arabic block as PNG plate (1 <= imageXObjectCount < 4) while JP/RU/EL export as vector text, got ${JSON.stringify(ops)}`);
      assert.ok(ops.textOps >= 3, `expected >= 3 vector text draw ops for JP/RU/EL blocks, got ${JSON.stringify(ops)}`);

      const extracted = await extractPdfTextWithPdfJs(expBytes, 1);
      const compact = extracted.rawJoined.replace(/\s+/g, '');
      assert.ok(compact.includes(VECTOR_NONLATIN_EXPECTED.ja.replace(/\s+/g, '')), `pdf.js getTextContent() must recover selectable Japanese "${VECTOR_NONLATIN_EXPECTED.ja}", got "${extracted.text}"`);
      assert.ok(compact.includes(VECTOR_NONLATIN_EXPECTED.ru.replace(/\s+/g, '')), `pdf.js getTextContent() must recover selectable Russian "${VECTOR_NONLATIN_EXPECTED.ru}", got "${extracted.text}"`);
      assert.ok(compact.includes(VECTOR_NONLATIN_EXPECTED.el.replace(/\s+/g, '')), `pdf.js getTextContent() must recover selectable Greek + composite 'É' "${VECTOR_NONLATIN_EXPECTED.el}", got "${extracted.text}"`);
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    await subtest('19. exported-PDF visual roundtrip parity (vendor/pdf.js re-render, selectable text + untouched math + dark header/light paper pixel audit)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (s.includes('RAPPORT TECHNIQUE')) return PARITY_EXPECTED.header;
        if (s.includes('conception modulaire')) return PARITY_EXPECTED.leftProse;
        if (s.includes('composants isolés')) return PARITY_EXPECTED.rightProse;
        if (s.includes('Bloc multilingue')) return PARITY_EXPECTED.cjkCyr;
        if (s.includes('Bloc arabe')) return PARITY_EXPECTED.arabic;
        return `[EN] ${s}`;
      });

      const fontCps = [];
      for (let cp = 0x20; cp <= 0x7E; cp++) fontCps.push(cp);
      for (const ch of PARITY_EXPECTED.cjkCyr) fontCps.push(ch.codePointAt(0));
      const parityTtf = buildSyntheticTtfWithMeta(fontCps, { hasComposite: false, psName: 'SyntheticParityVec' });
      const ttfPath = path.join(userDataDir, 'parity-unicode.ttf');
      fs.writeFileSync(ttfPath, parityTtf.bytes);

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/export-parity.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'export-parity.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(installExportSpy);

      await evalJs(`document.getElementById('btnSettings').click()`);
      await waitFor(`document.getElementById('drawer')?.hidden === false`);
      const docNode19 = await cdp('DOM.getDocument');
      const fontInput19 = await cdp('DOM.querySelector', { nodeId: docNode19.root.nodeId, selector: '#exportFontFile' });
      assert.ok(fontInput19.nodeId > 0, '#exportFontFile input must exist');
      await cdp('DOM.setFileInputFiles', { nodeId: fontInput19.nodeId, files: [ttfPath] });
      await waitFor(`(document.getElementById('exportScriptNote')?.textContent || '').toLowerCase().includes('using selectable vector font')`, 10000);
      await evalJs(`document.getElementById('btnCloseDrawer').click()`);

      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const domBlocks = await collectOverlayBlocks();
      assert.ok(domBlocks.length >= 5, `expected >= 5 translated overlay blocks (header + 2-col prose + CJK/Cyr + Arabic), got ${domBlocks.length}`);
      assert.ok(!domBlocks.some((b) => /E\s*=\s*mc/i.test(b.src)), `preserved math formula E = mc² must not be overlaid in DOM: ${JSON.stringify(domBlocks.map((b) => b.src))}`);
      const allPromptText = apiCalls.map((c) => (c.messages || []).map((m) => m.content || '').join('\n')).join('\n');
      assert.ok(!/E\s*=\s*mc/i.test(allPromptText), 'preserved math formula E = mc² must spend 0 API tokens');
      const arabicDom = domBlocks.find((b) => /[\u0600-\u06FF]/.test(b.text));
      assert.ok(arabicDom && arabicDom.dir === 'rtl' && arabicDom.direction === 'rtl', `Arabic block must render RTL in DOM, got ${JSON.stringify(arabicDom)}`);
      const vis = checkDomVisualInvariants(domBlocks);
      assert.deepEqual(vis.overlaps, [], `[export-parity] DOM overlaps: ${JSON.stringify(vis.overlaps)}`);
      assert.deepEqual(vis.overflows, [], `[export-parity] DOM overflows: ${JSON.stringify(vis.overflows)}`);
      assert.deepEqual(vis.lowContrast, [], `[export-parity] DOM WCAG failures: ${JSON.stringify(vis.lowContrast)}`);

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expOps = await inspectPdfPageOps(expBytes, 0);
      assert.ok(expOps.imageXObjectCount >= 1 && expOps.imageXObjectCount < 5, `expected Arabic block as PNG plate while Latin & CJK/Cyrillic stay vector, got ${JSON.stringify(expOps)}`);
      assert.ok(expOps.textOps >= 4, `expected >= 4 vector text draw ops, got ${JSON.stringify(expOps)}`);

      const pdfJsAudit = await evalJs(`(async () => {
        const bin = atob(window.__lastExportB64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const pdfjsLib = await import('./vendor/pdf.js');
        const task = pdfjsLib.getDocument({ data: bytes, fontExtraProperties: true });
        const d = await task.promise;
        try {
          const p = await d.getPage(1);
          const vp = p.getViewport({ scale: 1 });
          const tc = await p.getTextContent();
          const items = (tc.items || []).map((it) => String(it.str || ''));
          p.cleanup();
          return {
            numPages: d.numPages,
            width: vp.width,
            height: vp.height,
            text: items.join(' '),
            rawJoined: items.join(''),
          };
        } finally {
          await task.destroy();
        }
      })()`);

      assert.equal(pdfJsAudit.numPages, 1, 'exported parity PDF must have exactly 1 page');
      assert.ok(Math.abs(pdfJsAudit.width - 612) < 0.01 && Math.abs(pdfJsAudit.height - 792) < 0.01, `exported parity PDF must keep exact 612x792 dimensions, got ${pdfJsAudit.width}x${pdfJsAudit.height}`);
      const normText = pdfJsAudit.text.replace(/\s+/g, ' ');
      const compactText = pdfJsAudit.rawJoined.replace(/\s+/g, '');
      assert.ok(normText.includes('ANNUAL TECHNICAL REPORT'), `exported PDF must recover translated Latin header, got "${normText}"`);
      assert.ok(normText.includes('Modular design') && normText.includes('every browser'), `exported PDF must recover translated left column prose, got "${normText}"`);
      assert.ok(normText.includes('Isolated components') && normText.includes('every export'), `exported PDF must recover translated right column prose, got "${normText}"`);
      assert.ok(compactText.includes('多言語要約') && compactText.includes('Архитектура'), `exported PDF must recover selectable CJK/Cyrillic text, got "${pdfJsAudit.text}"`);
      assert.ok(compactText.includes('E=mc²') || compactText.includes('E=mc2'), `exported PDF must retain untouched original math formula "E = mc²", got "${pdfJsAudit.text}"`);

      const exportedPath = path.join(userDataDir, 'exported-parity-roundtrip.pdf');
      fs.writeFileSync(exportedPath, expBytes);
      const reloadDocNode = await cdp('DOM.getDocument');
      const reloadFileInput = await cdp('DOM.querySelector', { nodeId: reloadDocNode.root.nodeId, selector: '#file' });
      await cdp('DOM.setFileInputFiles', { nodeId: reloadFileInput.nodeId, files: [exportedPath] });
      await waitFor(`document.getElementById('docTitle')?.textContent === 'exported-parity-roundtrip.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && document.getElementById('page').width > 0`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const pixelAudit = await evalJs(`(() => {
        const c = document.getElementById('page');
        const ctx = c.getContext('2d', { willReadFrequently: true });
        const sampleRegion = (ptX0, ptTopY0, ptX1, ptTopY1) => {
          const x0 = Math.max(0, Math.floor((ptX0 / 612) * c.width));
          const y0 = Math.max(0, Math.floor((ptTopY0 / 792) * c.height));
          const x1 = Math.min(c.width, Math.ceil((ptX1 / 612) * c.width));
          const y1 = Math.min(c.height, Math.ceil((ptTopY1 / 792) * c.height));
          const w = Math.max(1, x1 - x0);
          const h = Math.max(1, y1 - y0);
          const data = ctx.getImageData(x0, y0, w, h).data;
          const lums = [];
          let darkCount = 0;
          for (let i = 0; i < data.length; i += 4) {
            const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            lums.push(lum);
            if (lum < 120) darkCount++;
          }
          lums.sort((a, b) => a - b);
          const medianLum = lums[lums.length >> 1] ?? 0;
          return { medianLum: +medianLum.toFixed(1), darkRatio: +(darkCount / Math.max(1, lums.length)).toFixed(4), samples: lums.length };
        };
        return {
          canvasW: c.width,
          canvasH: c.height,
          headerCenter: sampleRegion(196, 44, 415, 68),
          prosePaper: sampleRegion(54, 104, 285, 157),
          openPaper: sampleRegion(120, 520, 490, 680),
          arabicPlate: sampleRegion(54, 364, 320, 390),
        };
      })()`);

      assert.ok(pixelAudit.headerCenter.medianLum < 95, `re-rendered dark navy header cover must stay dark (medianLum < 95, not punched white), got ${JSON.stringify(pixelAudit.headerCenter)}`);
      assert.ok(pixelAudit.prosePaper.medianLum > 210, `re-rendered body prose paper must stay light (medianLum > 210), got ${JSON.stringify(pixelAudit.prosePaper)}`);
      assert.ok(pixelAudit.openPaper.medianLum > 235, `re-rendered open body paper must stay light (medianLum > 235), got ${JSON.stringify(pixelAudit.openPaper)}`);
      assert.ok(pixelAudit.arabicPlate.darkRatio > 0.004, `re-rendered Arabic RTL PNG plate must draw visible dark ink pixels, got ${JSON.stringify(pixelAudit.arabicPlate)}`);

      const parityShot = await cdp('Page.captureScreenshot', { format: 'png' });
      const parityShotBuf = Buffer.from(parityShot.data, 'base64');
      assert.ok(
        parityShotBuf.byteLength > 5000 && parityShotBuf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])),
        'CDP Page.captureScreenshot must return a valid PNG for exported-PDF roundtrip parity'
      );
      if (process.env.E2E_PARITY_SCREENSHOT_PATH) {
        fs.mkdirSync(path.dirname(process.env.E2E_PARITY_SCREENSHOT_PATH), { recursive: true });
        fs.writeFileSync(process.env.E2E_PARITY_SCREENSHOT_PATH, parityShotBuf);
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/pdf.js/CSP errors: ${pageErrors.join('; ')}`);
    });

    await subtest('20. inline block edit (#popEditTr/#btnPopSaveEdit) & hide/restore (#btnPopHide/#btnShowHidden) persistence + export respect', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = defaultMockTranslate;

      const CUSTOM_EDIT = 'Custom user edited paragraph';
      const letterUrl = `${base}/?pdf=/fixtures/letter.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`;

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        letterUrl,
        `document.getElementById('docTitle')?.textContent === 'letter.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(installExportSpy);
      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const initialBlocks = await collectOverlayBlocks();
      assert.ok(initialBlocks.length >= 2, `letter.pdf must yield >= 2 visible translated blocks, got ${initialBlocks.length}`);
      const block0 = initialBlocks[0];
      const block1 = initialBlocks[1];

      const block1PdfBox = await evalJs(`(() => {
        const c = document.getElementById('page').getBoundingClientRect();
        const el = document.querySelector('#overlay .blk[data-block-id="${block1.id}"]');
        const r = el.getBoundingClientRect();
        const sx = 612 / c.width;
        const sy = 792 / c.height;
        const x = (r.left - c.left) * sx;
        const w = r.width * sx;
        const topY = (r.top - c.top) * sy;
        const h = r.height * sy;
        return { x, y: 792 - (topY + h), w, h };
      })()`);

      await evalJs(`document.querySelector('#overlay .blk[data-block-id="${block0.id}"]').click()`);
      await waitFor(`document.getElementById('popover')?.hidden === false`);
      const popControls = await evalJs(`(() => {
        const ta = document.getElementById('popEditTr');
        const saveBtn = document.getElementById('btnPopSaveEdit');
        const hideBtn = document.getElementById('btnPopHide');
        return {
          hasEditTa: Boolean(ta && ta.tagName === 'TEXTAREA'),
          hasSaveBtn: Boolean(saveBtn),
          hasHideBtn: Boolean(hideBtn),
        };
      })()`);
      assert.equal(popControls.hasEditTa, true, '#popover must contain textarea #popEditTr for inline translation editing');
      assert.equal(popControls.hasSaveBtn, true, '#popover must contain #btnPopSaveEdit button');
      assert.equal(popControls.hasHideBtn, true, '#popover must contain #btnPopHide button');

      await evalJs(`(() => {
        const ta = document.getElementById('popEditTr');
        ta.value = ${JSON.stringify(CUSTOM_EDIT)};
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        ta.dispatchEvent(new Event('change', { bubbles: true }));
        document.getElementById('btnPopSaveEdit').click();
      })()`);
      await waitFor(`document.querySelector('#overlay .blk[data-block-id="${block0.id}"]')?.textContent?.trim() === ${JSON.stringify(CUSTOM_EDIT)}`, 5000);
      await new Promise((r) => setTimeout(r, 250));

      const callsBeforeEditReload = apiCalls.length;
      await navigateAndWait(
        letterUrl,
        `document.getElementById('docTitle')?.textContent === 'letter.pdf' && document.querySelectorAll('#overlay .blk').length >= 2 && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`
      );
      await evalJs(installExportSpy);
      assert.equal(apiCalls.length - callsBeforeEditReload, 0, 'reloading edited block from IndexedDB must make 0 new API calls');
      const reloadedAfterEdit = await collectOverlayBlocks();
      const reloadedBlock0 = reloadedAfterEdit.find((b) => b.id === block0.id);
      assert.equal(reloadedBlock0?.text?.trim(), CUSTOM_EDIT, `block 0 must preserve edited text "${CUSTOM_EDIT}" after reload, got ${JSON.stringify(reloadedBlock0)}`);

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expEditBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expEditText = await extractPdfTextWithPdfJs(expEditBytes, 1);
      assert.ok(
        expEditText.text.replace(/\s+/g, ' ').includes(CUSTOM_EDIT),
        `exported PDF must embed edited translation "${CUSTOM_EDIT}", got "${expEditText.text}"`
      );

      await evalJs(`document.querySelector('#overlay .blk[data-block-id="${block1.id}"]').click()`);
      await waitFor(`document.getElementById('popover')?.hidden === false`);
      await evalJs(`document.getElementById('btnPopHide').click()`);
      await waitFor(`(() => {
        const el = document.querySelector('#overlay .blk[data-block-id="${block1.id}"]');
        if (!el) return true;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width === 0 || r.height === 0 || cs.display === 'none' || cs.visibility === 'hidden';
      })()`, 5000);
      await new Promise((r) => setTimeout(r, 250));

      const afterHide = await collectOverlayBlocks();
      assert.ok(!afterHide.some((b) => b.id === block1.id), `hidden block ${block1.id} must disappear from #overlay`);
      assert.equal(afterHide.find((b) => b.id === block0.id)?.text?.trim(), CUSTOM_EDIT, 'edited block 0 must remain visible after hiding block 1');

      const callsBeforeHideReload = apiCalls.length;
      await navigateAndWait(
        letterUrl,
        `document.getElementById('docTitle')?.textContent === 'letter.pdf' && document.querySelectorAll('#overlay .blk').length >= 1 && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`
      );
      await evalJs(installExportSpy);
      assert.equal(apiCalls.length - callsBeforeHideReload, 0, 'reloading hidden block state from IndexedDB must make 0 new API calls');
      const reloadedAfterHide = await collectOverlayBlocks();
      assert.ok(!reloadedAfterHide.some((b) => b.id === block1.id), `hidden block ${block1.id} must remain hidden after reload`);
      assert.equal(reloadedAfterHide.find((b) => b.id === block0.id)?.text?.trim(), CUSTOM_EDIT, 'edited block 0 must survive reload alongside hidden block 1');

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expHideBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
      const expHideText = await extractPdfTextWithPdfJs(expHideBytes, 1);
      const normHideText = expHideText.text.replace(/\s+/g, ' ');
      assert.ok(normHideText.includes(CUSTOM_EDIT), `exported PDF with hidden block 1 must still embed edited block 0 "${CUSTOM_EDIT}", got "${normHideText}"`);
      assert.ok(!normHideText.includes(block1.text.trim()), `exported PDF must not paint hidden block 1's translation "${block1.text}", got "${normHideText}"`);
      const origProbe = (block1.src.split(/\s+/).find((w) => w.length >= 5 && !/entraî/i.test(w)) || block1.src.slice(0, 12)).replace(/[.,;:!?]+$/, '');
      assert.ok(normHideText.includes(origProbe), `exported PDF must leave hidden block 1's original source text ("${origProbe}") untouched, got "${normHideText}"`);

      const coverRects = await extractPdfFilledRects(expHideBytes, 0);
      const intersects = (a, b) =>
        Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 1 &&
        Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 1;
      const hiddenHits = coverRects.filter((r) => intersects(r, block1PdfBox));
      assert.ok(coverRects.length >= 2, `expected >= 2 cover rects for remaining visible blocks, got ${coverRects.length}`);
      assert.deepEqual(hiddenHits, [], `exported PDF must paint 0 cover rects over hidden block 1 (${JSON.stringify(block1PdfBox)}), found ${JSON.stringify(hiddenHits)}`);

      const showHiddenState = await evalJs(`(() => {
        const btn = document.getElementById('btnShowHidden');
        if (!btn) return { exists: false };
        const inDrawer = Boolean(btn.closest('#drawer'));
        return { exists: true, inDrawer };
      })()`);
      assert.equal(showHiddenState.exists, true, '#btnShowHidden button must exist to restore hidden blocks');
      if (showHiddenState.inDrawer) {
        await evalJs(`if (document.getElementById('drawer')?.hidden) document.getElementById('btnSettings').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === false`);
      }
      const btnReady = await evalJs(`(() => {
        const btn = document.getElementById('btnShowHidden');
        return { hidden: !!btn.hidden, disabled: !!btn.disabled };
      })()`);
      assert.equal(btnReady.hidden, false, '#btnShowHidden must be visible when hidden blocks exist on the page');
      assert.equal(btnReady.disabled, false, '#btnShowHidden must be enabled when hidden blocks exist on the page');
      await evalJs(`document.getElementById('btnShowHidden').click()`);
      if (showHiddenState.inDrawer) {
        await evalJs(`if (!document.getElementById('drawer')?.hidden) document.getElementById('btnCloseDrawer').click()`);
      }
      await waitFor(`(() => {
        const el = document.querySelector('#overlay .blk[data-block-id="${block1.id}"]');
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
      })()`, 5000);

      const restoredBlocks = await collectOverlayBlocks();
      assert.ok(restoredBlocks.some((b) => b.id === block1.id), `clicking #btnShowHidden must restore block ${block1.id} visibly in #overlay`);
      assert.equal(restoredBlocks.find((b) => b.id === block0.id)?.text?.trim(), CUSTOM_EDIT, 'edited block 0 must remain intact after restoring hidden blocks');
      const visRestored = checkDomVisualInvariants(restoredBlocks);
      assert.deepEqual(visRestored.overlaps, [], `[block-overrides] restored DOM overlaps: ${JSON.stringify(visRestored.overlaps)}`);
      assert.deepEqual(visRestored.overflows, [], `[block-overrides] restored DOM overflows: ${JSON.stringify(visRestored.overflows)}`);
      assert.deepEqual(visRestored.lowContrast, [], `[block-overrides] restored DOM WCAG failures: ${JSON.stringify(visRestored.lowContrast)}`);
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    await subtest('21. one-click auto-glossary miner (#btnSuggestGlossary -> #glossarySuggestions chips -> clean non-duplicating #glossaryText append)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      mockTranslate = defaultMockTranslate;

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/glossary-miner.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'glossary-miner.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 3') && !document.getElementById('btnTranslate').disabled`
      );

      await evalJs(`document.getElementById('btnSettings').click()`);
      await waitFor(`document.getElementById('drawer')?.hidden === false`);
      await evalJs(`(() => {
        const ta = document.getElementById('glossaryText');
        ta.value = 'repetitions = reps';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);

      const minerControls = await evalJs(`(() => ({
        hasSuggestBtn: Boolean(document.getElementById('btnSuggestGlossary')),
        hasSuggestionsBox: Boolean(document.getElementById('glossarySuggestions')),
      }))()`);
      assert.equal(minerControls.hasSuggestBtn, true, 'Settings/Glossary drawer must contain #btnSuggestGlossary button');
      assert.equal(minerControls.hasSuggestionsBox, true, 'Settings/Glossary drawer must contain #glossarySuggestions container');

      await evalJs(`document.getElementById('btnSuggestGlossary').click()`);
      await waitFor(`(() => {
        const btn = document.getElementById('btnSuggestGlossary');
        const box = document.getElementById('glossarySuggestions');
        const chips = box ? box.querySelectorAll('button, [role="button"], .chip') : [];
        return !btn.disabled && chips.length >= 3;
      })()`, 15000);

      const normNfd = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const collectChips = () => evalJs(`(() => {
        const box = document.getElementById('glossarySuggestions');
        return [...box.querySelectorAll('button, [role="button"], .chip')].map((el, idx) => ({
          idx,
          term: el.dataset.term || '',
          text: (el.textContent || '').trim(),
          disabled: !!el.disabled,
        }));
      })()`);

      const chips = await collectChips();
      const chipTermOf = (c) => (c.term || c.text.replace(/\s*[([×x]\s*\d+\s*[\])]?\s*$/i, '').replace(/^\+\s*/, '').trim());
      const chipNorms = chips.map((c) => normNfd(chipTermOf(c)));

      for (const expectedTerm of ['POSITION BASSE', 'ÉCHAUFFEMENT', 'VARIANTE 1']) {
        const expectedNorm = normNfd(expectedTerm);
        assert.ok(
          chipNorms.some((n) => n === expectedNorm || n.includes(expectedNorm)),
          `#glossarySuggestions must include recurring candidate "${expectedTerm}", got ${JSON.stringify(chips)}`
        );
      }

      assert.ok(
        !chipNorms.some((n) => n === 'repetitions'),
        `#glossarySuggestions must exclude already-entered glossary term "RÉPÉTITIONS" (matches "repetitions = reps"), got ${JSON.stringify(chips)}`
      );
      for (const sw of ['pour', 'dans', 'les', 'avec']) {
        assert.ok(
          !chipNorms.some((n) => n === sw),
          `#glossarySuggestions must exclude stopword "${sw}", got ${JSON.stringify(chips)}`
        );
      }

      const posChipIdx = chips.findIndex((c) => normNfd(chipTermOf(c)) === 'position basse');
      assert.ok(posChipIdx >= 0, `expected clickable chip for "POSITION BASSE", got ${JSON.stringify(chips)}`);
      await evalJs(`(() => {
        const box = document.getElementById('glossarySuggestions');
        const list = [...box.querySelectorAll('button, [role="button"], .chip')];
        list[${posChipIdx}].click();
      })()`);

      const afterFirstClick = await evalJs(`document.getElementById('glossaryText').value`);
      const firstLines = afterFirstClick.split(/\r?\n/).filter((l) => l.trim().length > 0);
      assert.ok(firstLines.some((l) => l.trim() === 'repetitions = reps'), `pre-existing glossary entry must be preserved, got ${JSON.stringify(afterFirstClick)}`);
      const posMatches1 = firstLines.filter((l) => normNfd(l.split('=')[0]) === 'position basse');
      assert.equal(posMatches1.length, 1, `clicking suggestion must append "POSITION BASSE = " exactly once, got ${JSON.stringify(afterFirstClick)}`);
      assert.match(posMatches1[0], /^\s*position basse\s*=\s*$/i, `appended line must follow "<term> = " format, got ${JSON.stringify(posMatches1[0])}`);
      assert.ok(afterFirstClick.includes(' = '), `appended glossary entry must include " = ", got ${JSON.stringify(afterFirstClick)}`);

      await evalJs(`(() => {
        const box = document.getElementById('glossarySuggestions');
        const norm = (s) => String(s || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const el = [...box.querySelectorAll('button, [role="button"], .chip')].find((c) => {
          const t = c.dataset.term || (c.textContent || '').replace(/\\s*[([×x]\\s*\\d+\\s*[\\])]?\\s*$/i, '').replace(/^\\+\\s*/, '').trim();
          return norm(t) === 'position basse';
        });
        if (el && !el.disabled) el.click();
      })()`);
      const afterSecondClick = await evalJs(`document.getElementById('glossaryText').value`);
      const posMatches2 = afterSecondClick.split(/\r?\n/).filter((l) => normNfd(l.split('=')[0]) === 'position basse');
      assert.equal(posMatches2.length, 1, `re-clicking same suggestion must NOT duplicate "POSITION BASSE = ", got ${JSON.stringify(afterSecondClick)}`);

      await evalJs(`(() => {
        const box = document.getElementById('glossarySuggestions');
        const norm = (s) => String(s || '').normalize('NFD').replace(/[\\u0300-\\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
        const el = [...box.querySelectorAll('button, [role="button"], .chip')].find((c) => {
          const t = c.dataset.term || (c.textContent || '').replace(/\\s*[([×x]\\s*\\d+\\s*[\\])]?\\s*$/i, '').replace(/^\\+\\s*/, '').trim();
          return norm(t) === 'echauffement';
        });
        if (el) el.click();
      })()`);
      const afterThirdClick = await evalJs(`document.getElementById('glossaryText').value`);
      const echMatches = afterThirdClick.split(/\r?\n/).filter((l) => normNfd(l.split('=')[0]) === 'echauffement');
      assert.equal(echMatches.length, 1, `clicking second suggestion must append "ÉCHAUFFEMENT = " cleanly once, got ${JSON.stringify(afterThirdClick)}`);
      assert.match(echMatches[0], /^\s*[eé]chauffement\s*=\s*$/i, `second appended line must follow "<term> = " format, got ${JSON.stringify(echMatches[0])}`);
      assert.equal(afterThirdClick.split(/\r?\n/).filter((l) => normNfd(l.split('=')[0]) === 'position basse').length, 1, 'first suggestion must still appear exactly once');

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
    });

    await subtest('22. real-document arXiv & exported-book regressions (fitText wrap-cliff, 1.15x table + O(1) obstacle, MultiHead preserve, 12/10/9pt tiers, label substitution safety, >30p glossary & OCR noise filter)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      const failures = [];

      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (/SYNTHESE TECHNIQUE COMPLETE/i.test(s)) return ARXIV_REG_WIDE_LABEL_TR;
        if (/^SOUPLESSE$/i.test(s)) return ARXIV_REG_NARROW_LABEL_TR;
        if (s.includes('1 Introduction aux architectures')) return '1 Introduction to Modern Architectures';
        if (s.includes('Les architectures modernes')) return 'Modern computing architectures optimize parallel processing of long sequences across every matrix layer for fast convergence.';
        if (s.includes('Chaque bloc compact')) return 'Every compact layout box precisely calibrates its rendered font size to fit strictly inside the frame without overflowing.';
        if (s.includes('Ligne de butée gauche')) return 'Left stop line.';
        if (s.includes('Le calcul borne')) return 'Every compact layout box precisely calibrates its rendered font size to fit strictly inside the frame without overflowing.';
        if (s.includes('Ligne de butée droite')) return 'Right stop line.';
        if (/^Type de couche$/i.test(s)) return 'Layer Type';
        if (/^Complexit[eé]$/i.test(s)) return 'Complexity';
        if (/^Op[eé]rations\s+s[eé]q\.?$/i.test(s)) return 'Sequential Operations Required Here';
        if (/^Auto-attention$/i.test(s)) return 'Self-Attention';
        if (/^Quadratique$/i.test(s)) return 'Quadratic';
        if (/^R[eé]currente$/i.test(s)) return 'Recurrent';
        if (/^Lin[eé]aire$/i.test(s)) return 'Linear';
        if (/^S[eé]quentielle$/i.test(s)) return 'Sequential';
        if (/^Convolutive$/i.test(s)) return 'Convolutional';
        if (/^Locale$/i.test(s)) return 'Local';
        if (/^Constante$/i.test(s)) return 'Constant';
        if (s.includes('Note méthodologique')) return '1. Methodological note on native typographic hierarchy across headings, body prose, and bottom footnotes.';
        return `[EN] ${s}`;
      });

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/arxiv-regression.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'arxiv-regression.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
      );
      await evalJs(installExportSpy);

      await evalJs(`document.getElementById('btnTranslate').click()`);
      await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const collectRichDom = () => evalJs(`(() => {
        const c = document.getElementById('page').getBoundingClientRect();
        return [...document.querySelectorAll('#overlay .blk')].map((el, idx) => {
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const b = el._block || {};
          return {
            idx,
            id: el.dataset.blockId || String(idx),
            cls: el.className,
            kind: b.kind || '',
            box: b.box || null,
            src: b.text || el.title || '',
            text: el.textContent || '',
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
            fontSizePx: parseFloat(cs.fontSize) || 0,
            backgroundColor: cs.backgroundColor,
            backgroundImage: cs.backgroundImage,
            color: cs.color,
            canvasW: c.width,
          };
        }).filter((b) => b.visible);
      })()`);

      const domBlocks = await collectRichDom();

      const visDefault = checkDomVisualInvariants(domBlocks);
      if (visDefault.overlaps.length > 0) failures.push(`arxiv-regression DOM overlaps: ${JSON.stringify(visDefault.overlaps)}`);
      if (visDefault.overflows.length > 0) failures.push(`arxiv-regression DOM overflows: ${JSON.stringify(visDefault.overflows)}`);
      if (visDefault.lowContrast.length > 0) failures.push(`arxiv-regression DOM WCAG failures: ${JSON.stringify(visDefault.lowContrast)}`);

      for (const zVal of ['1', '1.25', '1.5']) {
        await evalJs(`(() => {
          const z = document.getElementById('zoomSel');
          z.value = ${JSON.stringify(zVal)};
          z.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const swept = await collectRichDom();
        const visSweep = checkDomVisualInvariants(swept);
        if (visSweep.overflows.length > 0) {
          failures.push(`fitText wrap-cliff DOM overflow at zoom=${zVal}: ${JSON.stringify(visSweep.overflows)}`);
          break;
        }
      }
      await evalJs(`(() => {
        const z = document.getElementById('zoomSel');
        z.value = 'fit-width';
        z.dispatchEvent(new Event('change', { bubbles: true }));
      })()`);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      if (domBlocks.some((b) => /MultiHead|Concat|where\s+headi/i.test(b.src))) {
        failures.push(`MultiHead display equation must be preserved (0 DOM overlays), found: ${JSON.stringify(domBlocks.filter((b) => /MultiHead|Concat|where\s+headi/i.test(b.src)).map((b) => b.src))}`);
      }
      const allPromptText22 = apiCalls.map((c) => (c.messages || []).map((m) => m.content || '').join('\n')).join('\n');
      if (/MultiHead|Concat\s*\(/i.test(allPromptText22)) {
        failures.push('MultiHead display equation must spend 0 API tokens');
      }

      const findCell = (re) => domBlocks.find((b) => re.test(`${b.src} ${b.text}`));
      const selfAttnBlk = findCell(/Auto-attention|Self-Attention/i);
      const recurrentBlk = findCell(/R[eé]currente|Recurrent/i);
      const convBlk = findCell(/Convolutive|Convolutional/i);
      if (!selfAttnBlk || !recurrentBlk || !convBlk) {
        failures.push(`1.15x booktabs table cells missing in DOM: selfAttn=${Boolean(selfAttnBlk)} recurrent=${Boolean(recurrentBlk)} conv=${Boolean(convBlk)}`);
      } else {
        if (selfAttnBlk.id === recurrentBlk.id || recurrentBlk.id === convBlk.id || selfAttnBlk.id === convBlk.id) {
          failures.push(`1.15x booktabs table rows merged into one column block (ids: ${selfAttnBlk.id}, ${recurrentBlk.id}, ${convBlk.id})`);
        }
        for (const [name, blk] of [['Self-Attention', selfAttnBlk], ['Recurrent', recurrentBlk], ['Convolutional', convBlk]]) {
          if (blk.kind === 'label') failures.push(`1.15x table cell "${name}" must not be promoted to label`);
        }
      }

      const headBlk = domBlocks.find((b) => b.src.includes('1 Introduction aux architectures'));
      const bodyBlk = domBlocks.find((b) => b.src.includes('Les architectures modernes'));
      const footBlk = domBlocks.find((b) => b.src.includes('Note méthodologique'));
      if (!headBlk || !bodyBlk || !footBlk) {
        failures.push(`missing hierarchy blocks: head=${Boolean(headBlk)} body=${Boolean(bodyBlk)} foot=${Boolean(footBlk)}`);
      } else {
        if (!(headBlk.fontSizePx >= bodyBlk.fontSizePx * 1.10)) {
          failures.push(`12pt born-digital heading (${headBlk.fontSizePx}px) must stay distinctly larger than 10pt body (${bodyBlk.fontSizePx}px)`);
        }
        if (!(bodyBlk.fontSizePx >= footBlk.fontSizePx * 1.05)) {
          failures.push(`10pt born-digital body (${bodyBlk.fontSizePx}px) must stay distinctly larger than 9pt footnote (${footBlk.fontSizePx}px)`);
        }
      }

      await evalJs(`document.getElementById('btnExport').click()`);
      await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`);
      const expBytes22 = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');

      const intersectsRect = (a, b) =>
        Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x) > 1 &&
        Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y) > 1;

      const allRects22 = await extractPdfFilledRects(expBytes22, 0);
      const overlayCovers22 = allRects22.filter((r) => r.h > 2 && !(r.w > 495 && r.y > 725));

      const o1Box = { x: 360, y: 424.5, w: 19, h: 9.5 };
      const o1Hits = overlayCovers22.filter((r) => intersectsRect(r, o1Box));
      if (o1Hits.length > 0) {
        failures.push(`cover rect above O(1) table cell must NOT intersect O(1) (${JSON.stringify(o1Box)}), hits: ${JSON.stringify(o1Hits)}`);
      }

      const mhBox = { x: 172, y: 518, w: 250, h: 28 };
      const mhHits = overlayCovers22.filter((r) => intersectsRect(r, mhBox));
      if (mhHits.length > 0) {
        failures.push(`MultiHead display equation must have 0 cover rects, hits: ${JSON.stringify(mhHits)}`);
      }

      const expText22 = await extractPdfTextWithPdfJs(expBytes22, 1);
      if (!expText22.rawJoined.replace(/\s+/g, '').includes('O(1)')) {
        failures.push(`exported PDF must preserve untouched O(1) cell text, got "${expText22.text}"`);
      }
      if (!expText22.rawJoined.replace(/\s+/g, '').includes('MultiHead')) {
        failures.push(`exported PDF must preserve untouched MultiHead equation text, got "${expText22.text}"`);
      }

      const drawnRuns22 = await extractPdfOverlayTextRuns(expBytes22, 0);
      const wideLabelDom = domBlocks.find((b) => b.src.includes('SYNTHESE TECHNIQUE'));
      const narrowLabelDom = domBlocks.find((b) => /^SOUPLESSE$/i.test(b.src.trim()));
      if (!wideLabelDom?.box || wideLabelDom.kind !== 'label') {
        failures.push(`wide header must extract as kind="label", got ${JSON.stringify(wideLabelDom)}`);
      } else {
        const wideRun = drawnRuns22.find((r) => r.str.includes('Comprehensive technical'));
        if (!wideRun) {
          failures.push(`wide 85-char label run missing in exported PDF stream (runs=${drawnRuns22.length})`);
        } else {
          const maxSafeW = (wideLabelDom.box.w - 4) * 0.94;
          const rightEdge = wideRun.x + wideRun.helvBoldTw;
          const boxRight = wideLabelDom.box.x + wideLabelDom.box.w;
          if (wideRun.helvBoldTw > maxSafeW + 0.05) {
            failures.push(`wide 85-char Helvetica-Bold label width (${wideRun.helvBoldTw.toFixed(2)}pt at ${wideRun.size}pt) exceeds 94% substitution-safe budget (${maxSafeW.toFixed(2)}pt for box.w=${wideLabelDom.box.w.toFixed(2)}pt)`);
          }
          if (rightEdge > boxRight + 0.05) {
            failures.push(`wide label right edge (${rightEdge.toFixed(2)}pt) overflows box.x+box.w (${boxRight.toFixed(2)}pt)`);
          }
        }
      }
      if (!narrowLabelDom?.box || narrowLabelDom.kind !== 'label') {
        failures.push(`narrow 45pt label must extract as kind="label", got ${JSON.stringify(narrowLabelDom)}`);
      } else {
        const narrowRun = drawnRuns22.find((r) => r.str.includes('FLEXIBILITY GUIDE'));
        if (!narrowRun) {
          failures.push(`narrow 45pt label run missing in exported PDF stream`);
        } else {
          const maxSafeW = (narrowLabelDom.box.w - 4) * 0.94;
          const rightEdge = narrowRun.x + narrowRun.helvBoldTw;
          const boxRight = narrowLabelDom.box.x + narrowLabelDom.box.w;
          if (narrowRun.helvBoldTw > maxSafeW + 0.05) {
            failures.push(`narrow 45pt label width (${narrowRun.helvBoldTw.toFixed(2)}pt at ${narrowRun.size}pt) exceeds 94% substitution-safe budget (${maxSafeW.toFixed(2)}pt for box.w=${narrowLabelDom.box.w.toFixed(2)}pt)`);
          }
          if (rightEdge > boxRight + 0.05) {
            failures.push(`narrow 45pt label right edge (${rightEdge.toFixed(2)}pt) overflows box.x+box.w (${boxRight.toFixed(2)}pt)`);
          }
        }
      }

      mockTranslate = defaultMockTranslate;
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/glossary-over30.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'glossary-over30.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 35') && !document.getElementById('btnTranslate').disabled`
      );

      for (const pn of [32, 34]) {
        await evalJs(`(() => {
          const inp = document.getElementById('pageInput');
          inp.value = String(${pn});
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('Page ${pn} / 35') && !document.getElementById('btnTranslate').disabled`);
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      }

      await evalJs(`document.getElementById('btnSettings').click()`);
      await waitFor(`document.getElementById('drawer')?.hidden === false`);
      await evalJs(`document.getElementById('btnSuggestGlossary').click()`);
      await waitFor(`!document.getElementById('btnSuggestGlossary').disabled && document.getElementById('glossarySuggestions')?.hidden === false`, 20000);

      const over30Chips = await evalJs(`(() => {
        const box = document.getElementById('glossarySuggestions');
        return [...box.querySelectorAll('button, [role="button"], .chip')].map((el) => ({
          term: el.dataset.term || '',
          text: (el.textContent || '').trim(),
        }));
      })()`);
      const normOver30 = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9@)]+/g, ' ').trim();
      const rawChipTerms = over30Chips.map((c) => (c.term || c.text.replace(/\s*[([×x]\s*\d+\s*[\])]?\s*$/i, '').replace(/^\+\s*/, '').trim()));
      const normChipTerms = rawChipTerms.map(normOver30);

      if (!normChipTerms.some((n) => n === 'position basse')) {
        failures.push(`#btnSuggestGlossary must surface recurring "POSITION BASSE" from cached pages 32 & 34 (> 30), got ${JSON.stringify(over30Chips)}`);
      }
      if (!normChipTerms.some((n) => n === 'variante 1')) {
        failures.push(`#btnSuggestGlossary must preserve valid numbered term "VARIANTE 1" from pages > 30, got ${JSON.stringify(over30Chips)}`);
      }
      for (const badTerm of ['@mphora', '8O EXERCICES', 'a) très dur ?']) {
        const badNorm = normOver30(badTerm);
        if (rawChipTerms.some((t) => normOver30(t) === badNorm || t.toLowerCase().includes(badTerm.toLowerCase().slice(0, 6)))) {
          failures.push(`#btnSuggestGlossary must exclude noisy OCR/quiz candidate "${badTerm}", got ${JSON.stringify(over30Chips)}`);
        }
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Phase 8B real-document E2E regressions:\n- ${failures.join('\n- ')}`);
    });

    await subtest('23. UI/UX polish & visual ergonomics invariants (custom selects, dark color-scheme, uniform topbar, floating viewerMeta/activityBar, compact popover, drawer overflow & wrapped outline)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 20;
      apiGate = null;
      mockTranslate = defaultMockTranslate;
      const failures = [];

      const vw = 1280;
      const vh = 860;
      await cdp('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
      await clearIdb();
      await navigateAndWait(
        `${base}/?pdf=/fixtures/ui-polish-outline.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
        `document.getElementById('docTitle')?.textContent === 'ui-polish-outline.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 2') && !document.getElementById('stageWrap').hidden && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnOutline').hidden`
      );
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const themeAndTopbar = await evalJs(`(() => {
        const rootColorScheme = getComputedStyle(document.documentElement).colorScheme || '';
        const btnSelectors = ['.file-btn', '#btnOutline', '#btnTranslate', '#btnView', '#btnPeek', '#btnExport', '#btnSettings', '#btnSearch', '#btnHelp'];
        const buttons = [];
        for (const sel of btnSelectors) {
          const el = document.querySelector('#topbar ' + sel);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const visible = !el.hidden && r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
          if (visible) buttons.push({ sel, height: +r.height.toFixed(2), width: +r.width.toFixed(2) });
        }
        return { rootColorScheme, buttons };
      })()`);
      if (!String(themeAndTopbar.rootColorScheme).toLowerCase().includes('dark')) {
        failures.push(`documentElement colorScheme must include "dark", got ${JSON.stringify(themeAndTopbar.rootColorScheme)}`);
      }
      if (themeAndTopbar.buttons.length < 9) {
        failures.push(`expected all 9 topbar action buttons (incl. #btnSearch) visible on outlined PDF, got ${JSON.stringify(themeAndTopbar.buttons)}`);
      } else {
        const heights = themeAndTopbar.buttons.map((b) => b.height);
        const minH = Math.min(...heights);
        const maxH = Math.max(...heights);
        if (maxH - minH > 2) {
          failures.push(`topbar action button heights must stay uniform within <= 2px (spread ${(maxH - minH).toFixed(2)}px): ${JSON.stringify(themeAndTopbar.buttons)}`);
        }
      }

      const segAudit = await evalJs(`(() => {
        const groups = [...document.querySelectorAll('#topbar .seg-group')].map((grp, idx) => {
          const gr = grp.getBoundingClientRect();
          const children = [...grp.children].map((el) => {
            const r = el.getBoundingClientRect();
            const cs = getComputedStyle(el);
            const visible = !el.hidden && r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden';
            return {
              id: el.id || el.tagName.toLowerCase(),
              visible,
              left: +r.left.toFixed(2),
              right: +r.right.toFixed(2),
              top: +r.top.toFixed(2),
              bottom: +r.bottom.toFixed(2),
              width: +r.width.toFixed(2),
              height: +r.height.toFixed(2),
            };
          });
          return {
            idx,
            label: grp.getAttribute('aria-label') || '',
            rect: {
              left: +gr.left.toFixed(2),
              right: +gr.right.toFixed(2),
              top: +gr.top.toFixed(2),
              bottom: +gr.bottom.toFixed(2),
              width: +gr.width.toFixed(2),
              height: +gr.height.toFixed(2),
            },
            children,
          };
        });
        return { groups };
      })()`);
      if (segAudit.groups.length !== 2) {
        failures.push(`expected exactly 2 #topbar .seg-group containers, got ${segAudit.groups.length}`);
      }
      const expectedSegChildIds = ['prev', 'pageInput', 'pageTotal', 'next', 'btnZoomOut', 'zoomSel', 'btnZoomIn'];
      const seenSegChildIds = new Set();
      for (const grp of segAudit.groups) {
        const g = grp.rect;
        for (const ch of grp.children) {
          if (!ch.visible) continue;
          seenSegChildIds.add(ch.id);
          const inside =
            ch.top >= g.top + 0.5 &&
            ch.bottom <= g.bottom - 0.5 &&
            ch.left >= g.left + 0.5 &&
            ch.right <= g.right - 0.5;
          if (!inside) {
            failures.push(`.seg-group "${grp.label}" child #${ch.id} protrudes outside parent rect: child=${JSON.stringify(ch)}, group=${JSON.stringify(g)}`);
          }
          const topGap = ch.top - g.top;
          const bottomGap = g.bottom - ch.bottom;
          if (Math.abs(topGap - bottomGap) > 1.5) {
            failures.push(`.seg-group "${grp.label}" child #${ch.id} not vertically centered (topGap=${topGap.toFixed(2)}, bottomGap=${bottomGap.toFixed(2)}): child=${JSON.stringify(ch)}, group=${JSON.stringify(g)}`);
          }
          if (ch.id === 'pageInput' && ch.height > 26) {
            failures.push(`#pageInput height must be <= 26px (24px inside 30px .seg-group), got ${ch.height}px (${JSON.stringify(ch)})`);
          }
        }
      }
      for (const reqId of expectedSegChildIds) {
        if (!seenSegChildIds.has(reqId)) {
          failures.push(`expected visible .seg-group child #${reqId}, saw ${JSON.stringify([...seenSegChildIds])}`);
        }
      }

      const idleLayout = await evalJs(`(() => {
        const vm = document.getElementById('viewerMeta');
        const st = document.getElementById('status');
        const bar = document.getElementById('topbar').getBoundingClientRect();
        const stage = document.getElementById('stageWrap').getBoundingClientRect();
        const vmCs = getComputedStyle(vm);
        const stCs = getComputedStyle(st);
        return {
          viewerMetaHidden: !!vm.hidden,
          viewerMetaPos: vmCs.position,
          topbarBottom: +bar.bottom.toFixed(2),
          stageTop: +stage.top.toFixed(2),
          stageGap: +(stage.top - bar.bottom).toFixed(2),
          statusOpacity: stCs.opacity,
          statusVisibility: stCs.visibility,
        };
      })()`);
      if (idleLayout.viewerMetaHidden || idleLayout.viewerMetaPos !== 'fixed') {
        failures.push(`idle #viewerMeta must be visible and position: fixed, got ${JSON.stringify(idleLayout)}`);
      }
      if (!(idleLayout.stageGap >= -1 && idleLayout.stageGap <= 28)) {
        failures.push(`idle #stageWrap must sit within <= 28px below #topbar (proving reclaimed vertical band), got gap=${idleLayout.stageGap}px (${JSON.stringify(idleLayout)})`);
      }

      let activeActRect = null;
      let releaseApi = null;
      apiGate = new Promise((r) => { releaseApi = r; });
      apiDelayMs = 0;
      try {
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('activityBar')?.hidden === false`, 10000);
        try {
          await waitFor(`(() => {
            const st = document.getElementById('status');
            if (!st) return false;
            const cs = getComputedStyle(st);
            return cs.opacity === '0' || cs.visibility === 'hidden';
          })()`, 600);
        } catch {}
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const activeLayout = await evalJs(`(() => {
          const act = document.getElementById('activityBar');
          const actCs = getComputedStyle(act);
          const actRect = act.getBoundingClientRect();
          const st = document.getElementById('status');
          const stCs = getComputedStyle(st);
          const stage = document.getElementById('stageWrap').getBoundingClientRect();
          return {
            actHidden: !!act.hidden,
            actPos: actCs.position,
            actW: +actRect.width.toFixed(2),
            actH: +actRect.height.toFixed(2),
            actRect: {
              left: +actRect.left.toFixed(2),
              top: +actRect.top.toFixed(2),
              right: +actRect.right.toFixed(2),
              bottom: +actRect.bottom.toFixed(2),
              width: +actRect.width.toFixed(2),
              height: +actRect.height.toFixed(2),
            },
            stageTop: +stage.top.toFixed(2),
            statusOpacity: stCs.opacity,
            statusVisibility: stCs.visibility,
            statusText: st.textContent || '',
            activityText: document.getElementById('activityText')?.textContent || '',
          };
        })()`);
        activeActRect = activeLayout.actRect;
        if (activeLayout.actHidden || activeLayout.actW <= 0 || activeLayout.actH <= 0 || activeLayout.actPos !== 'fixed') {
          failures.push(`active #activityBar must be visible and position: fixed, got ${JSON.stringify(activeLayout)}`);
        }
        if (!(activeLayout.actRect.bottom <= vh - 8 && activeLayout.actRect.bottom >= vh - 30)) {
          failures.push(`active #activityBar must anchor near viewport bottom [${vh - 30}, ${vh - 8}], got ${JSON.stringify(activeLayout.actRect)}`);
        }
        if (!(activeLayout.actRect.right >= vw - 24 && activeLayout.actRect.right <= vw - 8)) {
          failures.push(`active #activityBar must anchor near viewport right [${vw - 24}, ${vw - 8}], got ${JSON.stringify(activeLayout.actRect)}`);
        }
        if (!(activeLayout.actRect.top > idleLayout.stageTop + 100)) {
          failures.push(`active #activityBar must sit well below top of PDF page (top=${activeLayout.actRect.top} must exceed stageTop+100=${(idleLayout.stageTop + 100).toFixed(2)}), got ${JSON.stringify(activeLayout.actRect)}`);
        }
        const stageShift = Math.abs(activeLayout.stageTop - idleLayout.stageTop);
        if (stageShift > 1) {
          failures.push(`active #activityBar must cause <= 1px layout shift on #stageWrap.top (idle=${idleLayout.stageTop}, active=${activeLayout.stageTop}, shift=${stageShift.toFixed(2)}px)`);
        }
        if (!(activeLayout.statusOpacity === '0' || activeLayout.statusVisibility === 'hidden')) {
          failures.push(`active #status must be visually hidden (opacity==='0' || visibility==='hidden') while #activityBar is visible, got ${JSON.stringify(activeLayout)}`);
        }
      } finally {
        apiGate = null;
        if (releaseApi) releaseApi();
      }
      await waitFor(`document.getElementById('activityBar')?.hidden === true && document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);
      try {
        await waitFor(`(() => {
          const cs = getComputedStyle(document.getElementById('status'));
          return cs.opacity !== '0' && cs.visibility !== 'hidden';
        })()`, 1000);
      } catch {}
      const postIdleStatus = await evalJs(`(() => {
        const el = document.getElementById('status');
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          opacity: cs.opacity,
          visibility: cs.visibility,
          right: +r.right.toFixed(2),
          bottom: +r.bottom.toFixed(2),
        };
      })()`);
      if (postIdleStatus.opacity === '0' || postIdleStatus.visibility === 'hidden') {
        failures.push(`#status must become visible again after translation finishes, got ${JSON.stringify(postIdleStatus)}`);
      }
      if (activeActRect && (Math.abs(postIdleStatus.right - activeActRect.right) > 2 || Math.abs(postIdleStatus.bottom - activeActRect.bottom) > 2)) {
        failures.push(`post-translation #status must share the same bottom-right HUD anchor as #activityBar: status=(${postIdleStatus.right},${postIdleStatus.bottom}) vs activity=(${activeActRect.right},${activeActRect.bottom})`);
      }

      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
      const translatedBlocks = await collectOverlayBlocks();
      assert.ok(translatedBlocks.length >= 2, `ui-polish-outline.pdf must yield >= 2 translated blocks, got ${translatedBlocks.length}`);

      await evalJs(`document.querySelector('#overlay .blk').click()`);
      await waitFor(`document.getElementById('popover')?.hidden === false`, 5000);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const popCheck = await evalJs(`(() => {
        const pop = document.getElementById('popover');
        const tr = document.getElementById('popTr');
        const edit = document.getElementById('popEditTr');
        const popR = pop.getBoundingClientRect();
        const trR = tr.getBoundingClientRect();
        const editR = edit.getBoundingClientRect();
        const editCs = getComputedStyle(edit);
        return {
          popRect: { left: +popR.left.toFixed(2), top: +popR.top.toFixed(2), right: +popR.right.toFixed(2), bottom: +popR.bottom.toFixed(2), width: +popR.width.toFixed(2), height: +popR.height.toFixed(2) },
          popTrHeight: +trR.height.toFixed(2),
          popTrText: (tr.textContent || '').trim(),
          editVisible: !edit.hidden && editR.width > 80 && editR.height >= 24 && editCs.display !== 'none' && editCs.visibility !== 'hidden',
          editValue: (edit.value || '').trim(),
        };
      })()`);
      if (!(popCheck.popTrText.length > 0 && popCheck.popTrHeight <= 2)) {
        failures.push(`#popTr must preserve textContent while staying visually hidden (height <= 2px via .sr-only), got ${JSON.stringify(popCheck)}`);
      }
      if (!(popCheck.editVisible && popCheck.editValue.length > 0 && popCheck.editValue === popCheck.popTrText)) {
        failures.push(`#popEditTr must be visible and populated with translation text, got ${JSON.stringify(popCheck)}`);
      }
      const pr = popCheck.popRect;
      if (!(pr.left >= -0.5 && pr.top >= -0.5 && pr.right <= vw + 1 && pr.bottom <= vh + 1)) {
        failures.push(`#popover must stay strictly inside ${vw}x${vh} viewport, got ${JSON.stringify(pr)}`);
      }

      const outsidePt = await evalJs(`(() => {
        const pop = document.getElementById('popover').getBoundingClientRect();
        const bar = document.getElementById('topbar').getBoundingClientRect();
        const candidates = [
          { x: 16, y: Math.min(${vh} - 40, Math.round(bar.bottom + 60)) },
          { x: ${vw} - 16, y: Math.min(${vh} - 40, Math.round(bar.bottom + 60)) },
          { x: 16, y: Math.max(Math.round(bar.bottom + 20), ${vh} - 80) },
          { x: ${vw} - 16, y: Math.max(Math.round(bar.bottom + 20), ${vh} - 80) },
        ];
        const insidePop = (pt) => pt.x >= pop.left - 4 && pt.x <= pop.right + 4 && pt.y >= pop.top - 4 && pt.y <= pop.bottom + 4;
        return candidates.find((pt) => !insidePop(pt)) || candidates[0];
      })()`);
      await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: outsidePt.x, y: outsidePt.y, button: 'left', clickCount: 1 });
      await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outsidePt.x, y: outsidePt.y, button: 'left', clickCount: 1 });
      try {
        await waitFor(`document.getElementById('popover')?.hidden === true`, 2500);
      } catch {}
      const popClosedAfterOutside = await evalJs(`document.getElementById('popover')?.hidden === true`);
      if (!popClosedAfterOutside) {
        failures.push(`clicking outside #popover at (${outsidePt.x}, ${outsidePt.y}) must hide #popover cleanly`);
        await evalJs(`document.getElementById('btnClosePop')?.click()`);
      }

      await evalJs(`document.querySelector('#overlay .blk')?.click()`);
      await waitFor(`document.getElementById('popover')?.hidden === false`, 5000);
      await evalJs(`document.getElementById('btnPopHide').click()`);
      await waitFor(`document.getElementById('btnShowHidden')?.hidden === false`, 5000);

      let releaseRetrApi = null;
      apiGate = new Promise((r) => { releaseRetrApi = r; });
      apiDelayMs = 0;
      try {
        await evalJs(`document.querySelector('#overlay .blk')?.click()`);
        await waitFor(`document.getElementById('popover')?.hidden === false`, 5000);
        await evalJs(`document.getElementById('btnRetranslate').click()`);
        await waitFor(`document.getElementById('activityBar')?.hidden === false`, 10000);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const hudStack = await evalJs(`(() => {
          const act = document.getElementById('activityBar');
          const btn = document.getElementById('btnShowHidden');
          const st = document.getElementById('status');
          const ar = act.getBoundingClientRect();
          const br = btn.getBoundingClientRect();
          const stCs = getComputedStyle(st);
          return {
            actHidden: !!act.hidden,
            btnHidden: !!btn.hidden,
            actRect: { left: +ar.left.toFixed(2), top: +ar.top.toFixed(2), right: +ar.right.toFixed(2), bottom: +ar.bottom.toFixed(2) },
            btnRect: { left: +br.left.toFixed(2), top: +br.top.toFixed(2), right: +br.right.toFixed(2), bottom: +br.bottom.toFixed(2) },
            statusOpacity: stCs.opacity,
            statusVisibility: stCs.visibility,
          };
        })()`);
        if (hudStack.actHidden || hudStack.btnHidden) {
          failures.push(`both #activityBar and #btnShowHidden must stay visible during re-translate with hidden block: ${JSON.stringify(hudStack)}`);
        } else {
          if (hudStack.btnRect.bottom > hudStack.actRect.top - 2) {
            failures.push(`#btnShowHidden collides with active #activityBar: btn=${JSON.stringify(hudStack.btnRect)}, act=${JSON.stringify(hudStack.actRect)}`);
          }
          if (Math.abs(hudStack.btnRect.right - hudStack.actRect.right) > 2) {
            failures.push(`#btnShowHidden must right-align cleanly above #activityBar: btn.right=${hudStack.btnRect.right} vs act.right=${hudStack.actRect.right}`);
          }
        }
      } finally {
        apiGate = null;
        if (releaseRetrApi) releaseRetrApi();
      }
      await waitFor(`document.getElementById('activityBar')?.hidden === true && !document.getElementById('btnShowHidden').disabled`, 10000);
      await evalJs(`document.getElementById('btnShowHidden').click()`);
      await waitFor(`document.getElementById('btnShowHidden')?.hidden === true`, 5000);

      await evalJs(`document.getElementById('btnSettings').click()`);
      await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const drawerAndSelects = await evalJs(`(() => {
        const drawer = document.getElementById('drawer');
        const apiCfg = document.getElementById('apiConfig');
        const ids = ['srcLang', 'dstLang', 'providerSel', 'presetSel', 'fontPref', 'exportMode', 'zoomSel'];
        const selects = ids.map((id) => {
          const el = document.getElementById(id);
          if (!el) return { id, missing: true };
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          return {
            id,
            visible: !el.hidden && r.width > 0 && r.height > 0 && el.clientWidth > 0,
            appearance: cs.appearance || cs.webkitAppearance || '',
            backgroundImage: cs.backgroundImage || '',
            paddingRight: parseFloat(cs.paddingRight) || 0,
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          };
        });
        return {
          drawerScrollW: drawer.scrollWidth,
          drawerClientW: drawer.clientWidth,
          apiConfigHidden: !!apiCfg?.hidden,
          selects,
        };
      })()`);
      if (drawerAndSelects.drawerScrollW > drawerAndSelects.drawerClientW + 2) {
        failures.push(`#drawer must have zero horizontal overflow at ${vw}x${vh}: scrollWidth=${drawerAndSelects.drawerScrollW} > clientWidth=${drawerAndSelects.drawerClientW}`);
      }
      if (drawerAndSelects.apiConfigHidden) {
        failures.push('#apiConfig should be visible in API mode so #presetSel is measured live');
      }
      for (const s of drawerAndSelects.selects) {
        const minPadRight = s.id === 'zoomSel' ? 18 : 26;
        if (s.missing || !s.visible) {
          failures.push(`select #${s.id} must exist and be visible: ${JSON.stringify(s)}`);
          continue;
        }
        if (s.appearance !== 'none') {
          failures.push(`select #${s.id} must have appearance === 'none', got ${JSON.stringify(s.appearance)}`);
        }
        if (!/svg/i.test(s.backgroundImage)) {
          failures.push(`select #${s.id} must have custom inline SVG chevron backgroundImage, got ${JSON.stringify(s.backgroundImage)}`);
        }
        if (s.paddingRight < minPadRight) {
          failures.push(`select #${s.id} paddingRight must be >= ${minPadRight}px, got ${s.paddingRight}px`);
        }
        if (s.scrollWidth > s.clientWidth + 2) {
          failures.push(`select #${s.id} must not overflow horizontally: scrollWidth=${s.scrollWidth} > clientWidth=${s.clientWidth}`);
        }
      }

      await evalJs(`document.getElementById('btnCloseDrawer').click()`);
      await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);

      await evalJs(`document.getElementById('btnOutline').click()`);
      await waitFor(`document.getElementById('outlinePane')?.hidden === false`, 5000);
      await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

      const outlineAudit = await evalJs(`(() => {
        const btns = [...document.querySelectorAll('#outlineList button')].map((el) => {
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return {
            text: (el.textContent || '').trim(),
            whiteSpace: cs.whiteSpace,
            scrollW: el.scrollWidth,
            clientW: el.clientWidth,
            height: +r.height.toFixed(2),
          };
        });
        return { count: btns.length, btns };
      })()`);
      if (outlineAudit.count < 2) {
        failures.push(`expected >= 2 #outlineList button items from outlined PDF, got ${JSON.stringify(outlineAudit)}`);
      }
      for (const b of outlineAudit.btns) {
        if (b.whiteSpace === 'nowrap') {
          failures.push(`#outlineList button "${b.text}" must wrap cleanly (whiteSpace !== 'nowrap'), got ${JSON.stringify(b)}`);
        }
      }
      await evalJs(`document.getElementById('btnCloseOutline').click()`);
      await waitFor(`document.getElementById('outlinePane')?.hidden === true`, 5000);

      await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Phase 9B UI/UX ergonomics regressions:\n- ${failures.join('\n- ')}`);
    });

    await subtest('24. per-doc session resume & local translated-page search (Cmd/Ctrl+F)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];
      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (/CHAPITRE UN/i.test(s)) return 'CHAPTER ONE: VISUAL ERGONOMICS';
        if (/Premier paragraphe/i.test(s)) return 'First sample paragraph checking calm layout speed.';
        if (/Deuxi[eè]me paragraphe/i.test(s)) return 'Second paragraph checking compact popover and click dismiss.';
        if (/CHAPITRE DEUX/i.test(s)) return 'CHAPTER TWO: TECHNICAL APPENDIX';
        if (/Contenu secondaire/i.test(s)) return 'Secondary appendix content verifying outline navigation and search resume.';
        return `[EN] ${s}`;
      });

      const vw = 1280;
      const vh = 860;
      const docUrlBase = `${base}/?pdf=/fixtures/ui-polish-outline.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`;
      try {
        await cdp('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
        await clearIdb();

        await navigateAndWait(
          docUrlBase,
          `document.getElementById('docTitle')?.textContent === 'ui-polish-outline.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 2') && !document.getElementById('btnTranslate').disabled`
        );
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);

        await evalJs(`document.getElementById('next').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('Page 2 / 2') && document.getElementById('pageInput')?.value === '2' && !document.getElementById('btnTranslate').disabled`);
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);

        await evalJs(`(() => {
          const z = document.getElementById('zoomSel');
          z.value = '1.25';
          z.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await evalJs(`document.getElementById('btnView').click()`);
        await waitFor(`document.getElementById('origPane')?.hidden === false`, 5000);

        const tMeta0 = Date.now();
        let metaSaved = false;
        while (Date.now() - tMeta0 < 8000) {
          metaSaved = await evalJs(`new Promise((res) => {
            const req = indexedDB.open('pdf-translator-v2');
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction('docs', 'readonly');
              const g = tx.objectStore('docs').getAll();
              g.onsuccess = () => {
                const all = g.result || [];
                db.close();
                res(all.some((m) => m && m.lastPage === 2 && m.zoomMode === '1.25' && m.sideBySide === true));
              };
              g.onerror = () => { db.close(); res(false); };
            };
            req.onerror = () => res(false);
          })`);
          if (metaSaved) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!metaSaved) {
          failures.push('IndexedDB docs metadata did not persist lastPage=2, zoomMode="1.25", sideBySide=true');
        }

        await navigateAndWait(
          docUrlBase,
          `document.getElementById('docTitle')?.textContent === 'ui-polish-outline.pdf' && document.getElementById('status')?.textContent.includes('Page 2 / 2') && !document.getElementById('btnTranslate').disabled`
        );
        const resumed = await evalJs(`({
          pageVal: document.getElementById('pageInput')?.value || '',
          status: document.getElementById('status')?.textContent || '',
          zoomVal: document.getElementById('zoomSel')?.value || '',
          origPaneHidden: Boolean(document.getElementById('origPane')?.hidden),
        })`);
        if (resumed.pageVal !== '2' || !resumed.status.includes('Page 2 / 2')) {
          failures.push(`re-opening PDF without ?page= must resume at page 2, got ${JSON.stringify(resumed)}`);
        }
        if (resumed.zoomVal !== '1.25') {
          failures.push(`re-opening PDF must restore zoomMode='1.25', got ${JSON.stringify(resumed)}`);
        }
        if (resumed.origPaneHidden !== false) {
          failures.push(`re-opening PDF must restore sideBySide=true (#origPane visible), got ${JSON.stringify(resumed)}`);
        }

        await navigateAndWait(
          `${docUrlBase}&page=1`,
          `document.getElementById('docTitle')?.textContent === 'ui-polish-outline.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 2') && !document.getElementById('btnTranslate').disabled`
        );
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const explicitP1 = await evalJs(`({
          pageVal: document.getElementById('pageInput')?.value || '',
          status: document.getElementById('status')?.textContent || '',
          stageTop: +document.getElementById('stageWrap').getBoundingClientRect().top.toFixed(2),
        })`);
        if (explicitP1.pageVal !== '1' || !explicitP1.status.includes('Page 1 / 2')) {
          failures.push(`explicit ?page=1 must override saved page 2, got ${JSON.stringify(explicitP1)}`);
        }

        await evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', code: 'KeyF', ctrlKey: true, bubbles: true, cancelable: true }))`);
        await waitFor(`document.getElementById('searchModal')?.hidden === false`, 5000);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const modalLayout = await evalJs(`(() => {
          const m = document.getElementById('searchModal');
          const mr = m.getBoundingClientRect();
          const mcs = getComputedStyle(m);
          const sr = document.getElementById('stageWrap').getBoundingClientRect();
          return {
            position: mcs.position,
            rect: { left: +mr.left.toFixed(2), top: +mr.top.toFixed(2), right: +mr.right.toFixed(2), bottom: +mr.bottom.toFixed(2), width: +mr.width.toFixed(2), height: +mr.height.toFixed(2) },
            stageTop: +sr.top.toFixed(2),
          };
        })()`);
        if (modalLayout.position !== 'fixed') {
          failures.push(`#searchModal must use position: fixed, got ${JSON.stringify(modalLayout)}`);
        }
        const stageShift = Math.abs(modalLayout.stageTop - explicitP1.stageTop);
        if (stageShift > 1) {
          failures.push(`opening #searchModal caused >1px layout shift on #stageWrap.top (before=${explicitP1.stageTop}, after=${modalLayout.stageTop}, shift=${stageShift.toFixed(2)}px)`);
        }
        const mr = modalLayout.rect;
        if (!(mr.width > 100 && mr.height > 40 && mr.left >= -0.5 && mr.top >= -0.5 && mr.right <= vw + 1 && mr.bottom <= vh + 1)) {
          failures.push(`#searchModal must stay strictly contained inside ${vw}x${vh} viewport, got ${JSON.stringify(mr)}`);
        }

        await evalJs(`(() => {
          const inp = document.getElementById('searchInput');
          inp.focus();
          inp.value = 'demonstration';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await waitFor(`document.querySelectorAll('#searchResults .search-hit-item').length >= 1`, 5000);
        const accentHits = await evalJs(`(() => {
          return [...document.querySelectorAll('#searchResults .search-hit-item')].map((el) => ({
            text: (el.textContent || '').trim(),
            marks: [...el.querySelectorAll('mark')].map((m) => m.textContent || ''),
          }));
        })()`);
        if (!accentHits.some((h) => h.marks.some((m) => /^d[eé]monstration$/i.test(m) && m.includes('é')))) {
          failures.push(`accent-insensitive query "demonstration" must match and <mark> original French "démonstration", got ${JSON.stringify(accentHits)}`);
        }

        await evalJs(`(() => {
          window.__seenSearchHit = null;
          const ov = document.getElementById('overlay');
          const check = () => {
            const el = ov?.querySelector('.blk.search-hit');
            if (el) window.__seenSearchHit = { blockId: el.dataset.blockId || '', text: (el.textContent || '').trim() };
          };
          check();
          window.__searchHitObs?.disconnect?.();
          window.__searchHitObs = new MutationObserver(check);
          window.__searchHitObs.observe(ov, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });

          const inp = document.getElementById('searchInput');
          inp.focus();
          inp.value = 'appendix';
          inp.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await waitFor(`(() => {
          const items = [...document.querySelectorAll('#searchResults .search-hit-item')];
          return items.length >= 1 && items.some((el) => /appendix/i.test(el.textContent || '') && el.querySelector('mark'));
        })()`, 5000);

        const trHits = await evalJs(`(() => ({
          meta: (document.getElementById('searchMeta')?.textContent || '').trim(),
          items: [...document.querySelectorAll('#searchResults .search-hit-item')].map((el) => ({
            text: (el.textContent || '').trim(),
            marks: [...el.querySelectorAll('mark')].map((m) => m.textContent || ''),
          })),
        }))()`);
        if (trHits.items.length < 1 || !trHits.items.some((h) => h.marks.some((m) => /^appendix$/i.test(m)))) {
          failures.push(`translated page-2 query "appendix" must return >= 1 hit with <mark>, got ${JSON.stringify(trHits)}`);
        }

        await evalJs(`(() => {
          const items = [...document.querySelectorAll('#searchResults .search-hit-item')];
          const p2 = items.find((el) => /2/.test(el.textContent || '')) || items[0];
          p2?.click();
        })()`);
        await waitFor(`document.getElementById('pageInput')?.value === '2' && document.getElementById('status')?.textContent.includes('Page 2 / 2')`, 10000);
        await waitFor(`Boolean(window.__seenSearchHit || document.querySelector('#overlay .blk.search-hit'))`, 5000);

        const jumpedHit = await evalJs(`(() => {
          const live = document.querySelector('#overlay .blk.search-hit');
          const res = window.__seenSearchHit || (live ? { blockId: live.dataset.blockId || '', text: (live.textContent || '').trim() } : null);
          window.__searchHitObs?.disconnect?.();
          return res;
        })()`);
        if (!jumpedHit || !jumpedHit.blockId || !/appendix/i.test(jumpedHit.text)) {
          failures.push(`jumping to page-2 search hit must highlight .blk.search-hit with data-block-id and matching text, got ${JSON.stringify(jumpedHit)}`);
        }

        await evalJs(`document.getElementById('btnSearch').click()`);
        await waitFor(`document.getElementById('searchModal')?.hidden === false`, 5000);
        await evalJs(`document.getElementById('searchInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
        await waitFor(`document.getElementById('searchModal')?.hidden === true`, 5000);

        await evalJs(`document.getElementById('btnSearch').click()`);
        await waitFor(`document.getElementById('searchModal')?.hidden === false`, 5000);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const outsideSearchPt = await evalJs(`(() => {
          const m = document.getElementById('searchModal').getBoundingClientRect();
          const bar = document.getElementById('topbar').getBoundingClientRect();
          const candidates = [
            { x: 24, y: Math.min(${vh} - 40, Math.round(bar.bottom + 80)) },
            { x: 24, y: Math.max(Math.round(bar.bottom + 40), ${vh} - 80) },
          ];
          const inside = (pt) => pt.x >= m.left - 4 && pt.x <= m.right + 4 && pt.y >= m.top - 4 && pt.y <= m.bottom + 4;
          return candidates.find((pt) => !inside(pt)) || candidates[0];
        })()`);
        await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: outsideSearchPt.x, y: outsideSearchPt.y, button: 'left', clickCount: 1 });
        await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: outsideSearchPt.x, y: outsideSearchPt.y, button: 'left', clickCount: 1 });
        await waitFor(`document.getElementById('searchModal')?.hidden === true`, 5000);
      } finally {
        mockTranslate = defaultMockTranslate;
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Phase 10 session resume & search E2E regressions:\n- ${failures.join('\n- ')}`);
    });

    await subtest('25. opt-in Docling Heron Deep Scan Layout (#chkDeepLayout persistence, dl0<->dl1 cache key, offline layoutDetector Picture drop & prose barrier)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];
      mockTranslate = makeBatchAwareMock((seg) => `[EN] ${String(seg || '').trim()}`);

      const heronUrl = `${base}/?pdf=/fixtures/heron-scan.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`;
      try {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await clearIdb();
        await navigateAndWait(
          heronUrl,
          `document.getElementById('docTitle')?.textContent === 'heron-scan.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
        );

        const initial = await evalJs(`(() => {
          const chk = document.getElementById('chkDeepLayout');
          const diag = window.__pdfTranslatorDiag;
          return {
            exists: Boolean(chk && chk.type === 'checkbox'),
            checked: Boolean(chk?.checked),
            inDrawer: Boolean(chk?.closest('#drawer')),
            diagDeep: typeof diag?.getDeepLayout === 'function' ? diag.getDeepLayout() : null,
            modeKey: typeof diag?.getModeCacheKey === 'function' ? diag.getModeCacheKey() : '',
          };
        })()`);
        if (!initial.exists || initial.checked !== false) {
          failures.push(`#chkDeepLayout must exist and be unchecked by default, got ${JSON.stringify(initial)}`);
        }
        if (initial.diagDeep !== false) {
          failures.push(`window.__pdfTranslatorDiag.getDeepLayout() must default to false, got ${JSON.stringify(initial)}`);
        }
        if (!initial.modeKey.includes('dl0') || initial.modeKey.includes('dl1')) {
          failures.push(`initial modeCacheKey must include "dl0" (not "dl1"), got ${JSON.stringify(initial.modeKey)}`);
        }

        if (initial.inDrawer) {
          await evalJs(`document.getElementById('btnSettings').click()`);
          await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
        }
        await evalJs(`(() => {
          const chk = document.getElementById('chkDeepLayout');
          chk.checked = true;
          chk.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        if (initial.inDrawer) {
          await evalJs(`document.getElementById('btnCloseDrawer').click()`);
          await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);
        }

        const toggledOn = await evalJs(`({
          checked: Boolean(document.getElementById('chkDeepLayout')?.checked),
          diagDeep: window.__pdfTranslatorDiag?.getDeepLayout?.() ?? null,
          modeKey: window.__pdfTranslatorDiag?.getModeCacheKey?.() || '',
        })`);
        if (toggledOn.checked !== true || toggledOn.diagDeep !== true || !toggledOn.modeKey.includes('dl1') || toggledOn.modeKey.includes('dl0')) {
          failures.push(`toggling #chkDeepLayout ON must flip deepLayout=true and modeCacheKey to dl1, got ${JSON.stringify(toggledOn)}`);
        }

        const tPersist0 = Date.now();
        let deepSaved = false;
        while (Date.now() - tPersist0 < 8000) {
          deepSaved = await evalJs(`new Promise((res) => {
            const req = indexedDB.open('pdf-translator-v2');
            req.onsuccess = () => {
              const db = req.result;
              const tx = db.transaction('docs', 'readonly');
              const g = tx.objectStore('docs').getAll();
              g.onsuccess = () => {
                const all = g.result || [];
                db.close();
                res(all.some((m) => m && m.deepLayout === true));
              };
              g.onerror = () => { db.close(); res(false); };
            };
            req.onerror = () => res(false);
          })`);
          if (deepSaved) break;
          await new Promise((r) => setTimeout(r, 100));
        }
        if (!deepSaved) {
          failures.push('IndexedDB docs store did not persist deepLayout=true');
        }

        await navigateAndWait(
          heronUrl,
          `document.getElementById('docTitle')?.textContent === 'heron-scan.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
        );
        const reloaded = await evalJs(`({
          checked: Boolean(document.getElementById('chkDeepLayout')?.checked),
          diagDeep: window.__pdfTranslatorDiag?.getDeepLayout?.() ?? null,
          modeKey: window.__pdfTranslatorDiag?.getModeCacheKey?.() || '',
        })`);
        if (reloaded.checked !== true || reloaded.diagDeep !== true || !reloaded.modeKey.includes('dl1')) {
          failures.push(`#chkDeepLayout must persist across reload with modeCacheKey dl1, got ${JSON.stringify(reloaded)}`);
        }

        await evalJs(`(() => {
          window.__heronDetectorCalls = 0;
          window.__pdfTranslatorDiag.layoutDetector = () => {
            window.__heronDetectorCalls++;
            return [
              { label: 'Text', score: 0.96, x: 24, y: 112, w: 300, h: 61 },
              { label: 'Text', score: 0.95, x: 24, y: 174, w: 300, h: 62 },
              { label: 'Picture', score: 0.97, x: 336, y: 98, w: 242, h: 188 },
            ];
          };
        })()`);

        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(OCR)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`, 90000);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const runAudit = await evalJs(`({
          calls: window.__heronDetectorCalls || 0,
          heronNet: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /huggingface\\.co|docling-layout-heron|onnxruntime-web@1\\.22\\.0/i.test(n)),
        })`);
        if (runAudit.calls < 1) {
          failures.push(`offline window.__pdfTranslatorDiag.layoutDetector was never called (calls=${runAudit.calls})`);
        }
        if (runAudit.heronNet.length > 0) {
          failures.push(`offline layoutDetector hook must bypass network downloads, saw ${JSON.stringify(runAudit.heronNet)}`);
        }

        const domBlocks = await collectOverlayBlocks();
        const leakedPic = domBlocks.filter((b) => /diagram|alpha|chart|beta/i.test(`${b.src} ${b.text}`));
        if (leakedPic.length > 0) {
          failures.push(`Picture-region diagram text was not suppressed: ${JSON.stringify(leakedPic.map((b) => b.src))}`);
        }
        const blk1 = domBlocks.find((b) => /premier\s+bloc|aucune\s+coupure/i.test(b.src));
        const blk2 = domBlocks.find((b) => /second\s+bloc|barriere\s+heron/i.test(b.src));
        if (!blk1 || !blk2) {
          failures.push(`missing expected separated prose blocks: blk1=${Boolean(blk1)} blk2=${Boolean(blk2)} all=${JSON.stringify(domBlocks.map((b) => b.src))}`);
        } else if (blk1.id === blk2.id || /second\s+bloc/i.test(blk1.src) || /premier\s+bloc/i.test(blk2.src)) {
          failures.push(`distinct Heron Text regions merged into one block: blk1=${JSON.stringify(blk1.src)} blk2=${JSON.stringify(blk2.src)}`);
        }

        const vis = checkDomVisualInvariants(domBlocks);
        if (vis.overlaps.length > 0) failures.push(`Heron scan DOM overlaps: ${JSON.stringify(vis.overlaps)}`);
        if (vis.overflows.length > 0) failures.push(`Heron scan DOM overflows: ${JSON.stringify(vis.overflows)}`);
        if (vis.lowContrast.length > 0) failures.push(`Heron scan WCAG failures: ${JSON.stringify(vis.lowContrast)}`);

        if (initial.inDrawer) {
          await evalJs(`document.getElementById('btnSettings').click()`);
          await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
        }
        await evalJs(`(() => {
          const chk = document.getElementById('chkDeepLayout');
          chk.checked = false;
          chk.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        if (initial.inDrawer) {
          await evalJs(`document.getElementById('btnCloseDrawer').click()`);
          await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);
        }
        const toggledOff = await evalJs(`({
          diagDeep: window.__pdfTranslatorDiag?.getDeepLayout?.() ?? null,
          modeKey: window.__pdfTranslatorDiag?.getModeCacheKey?.() || '',
        })`);
        if (toggledOff.diagDeep !== false || !toggledOff.modeKey.includes('dl0')) {
          failures.push(`toggling #chkDeepLayout OFF must flip modeCacheKey back to dl0, got ${JSON.stringify(toggledOff)}`);
        }
      } finally {
        mockTranslate = defaultMockTranslate;
        await evalJs(`if (window.__pdfTranslatorDiag) window.__pdfTranslatorDiag.layoutDetector = null`).catch(() => {});
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Heron Deep Scan Layout E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('26. HarfBuzz complex-script vector PDF export (#exportFontFile + offline complexShaper -> Type0 subset, /ActualText, TJ/Ts & vendor/pdf.js round-trip)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];
      const complexFx = buildComplexShapedFixture();

      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (s.includes('Bloc arabe')) return complexFx.arabicMixed;
        if (s.includes('Bloc devanagari')) return complexFx.devanagariMatra;
        if (s.includes('Bloc persan')) return complexFx.persianZwnj;
        return complexFx.arabicMixed;
      });

      const ttfPath = path.join(userDataDir, 'complex-shaped.ttf');
      fs.writeFileSync(ttfPath, complexFx.ttfBytes);
      const shaperDataJson = JSON.stringify({
        cpEntries: [...complexFx.cpToGid.entries()],
        extraGids: complexFx.extraGids,
        advWidths: complexFx.advWidths,
        notdefCp: complexFx.notdefCp,
      });

      try {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await clearIdb();
        await navigateAndWait(
          `${base}/?pdf=/fixtures/complex-vector.pdf&source=fr&target=ar&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
          `document.getElementById('docTitle')?.textContent === 'complex-vector.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
        );
        await evalJs(installExportSpy);

        await evalJs(`document.getElementById('btnSettings').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
        const docNode26 = await cdp('DOM.getDocument');
        const fontInput26 = await cdp('DOM.querySelector', { nodeId: docNode26.root.nodeId, selector: '#exportFontFile' });
        assert.ok(fontInput26.nodeId > 0, '#exportFontFile input must exist for complex-script vector export');
        await cdp('DOM.setFileInputFiles', { nodeId: fontInput26.nodeId, files: [ttfPath] });
        await waitFor(`(document.getElementById('exportScriptNote')?.textContent || '').toLowerCase().includes('using selectable vector font')`, 10000);
        await evalJs(`document.getElementById('btnCloseDrawer').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);

        await evalJs(`(() => {
          const cfg = ${shaperDataJson};
          const cpToGid = new Map(cfg.cpEntries);
          const extraGids = cfg.extraGids;
          const advWidths = cfg.advWidths;
          const notdefCp = cfg.notdefCp;
          window.__complexShaperCalls = 0;
          window.__pdfTranslatorDiag.complexShaper = {
            shapeRun(_fontBytes, text, opts = {}) {
              window.__complexShaperCalls++;
              const direction = opts.direction || 'ltr';
              const script = opts.script || 'Zyyy';
              const str = String(text || '');
              const items = [];
              for (let pos = 0; pos < str.length;) {
                const cp = str.codePointAt(pos);
                const step = cp > 0xFFFF ? 2 : 1;
                items.push({ cp, cluster: pos });
                pos += step;
              }
              const out = [];
              for (let i = 0; i < items.length; i++) {
                const cur = items[i];
                if (cur.cp === notdefCp) {
                  out.push({ gid: 0, cluster: cur.cluster, xAdvance: 600, yAdvance: 0, xOffset: 0, yOffset: 0 });
                  continue;
                }
                if (cur.cp === 0x200C || cur.cp === 0x200D) {
                  out.push({ gid: 0, cluster: cur.cluster, xAdvance: 0, yAdvance: 0, xOffset: 0, yOffset: 0 });
                  continue;
                }
                if (script === 'Arab' && cur.cp === 0x0644 && i + 1 < items.length && items[i + 1].cp === 0x0627) {
                  out.push({ gid: extraGids.lamAlefLig, cluster: cur.cluster, xAdvance: 660, yAdvance: 0, xOffset: 0, yOffset: 0 });
                  i++;
                  continue;
                }
                if (script === 'Deva' && cur.cp === 0x0915 && i + 1 < items.length && items[i + 1].cp === 0x093F) {
                  out.push({ gid: cpToGid.get(0x093F) || 0, cluster: cur.cluster, xAdvance: 340, yAdvance: 0, xOffset: 0, yOffset: 0 });
                  out.push({ gid: cpToGid.get(0x0915) || 0, cluster: cur.cluster, xAdvance: 580, yAdvance: 0, xOffset: 0, yOffset: 0 });
                  i++;
                  continue;
                }
                if (script === 'Deva' && (cur.cp === 0x0902 || cur.cp === 0x0947)) {
                  out.push({ gid: cpToGid.get(cur.cp) || 0, cluster: cur.cluster, xAdvance: 0, yAdvance: 0, xOffset: -120, yOffset: 140 });
                  continue;
                }
                const gid = cpToGid.get(cur.cp) || 0;
                const baseAdv = advWidths[gid] || 600;
                const kernDelta = cur.cp === 0x0050 ? -40 : 0;
                out.push({ gid, cluster: cur.cluster, xAdvance: baseAdv + kernDelta, yAdvance: 0, xOffset: 0, yOffset: 0 });
              }
              return direction === 'rtl' ? out.reverse() : out;
            },
          };
        })()`);

        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const domBlocks = await collectOverlayBlocks();
        if (domBlocks.length < 3) {
          failures.push(`expected >= 3 complex-script DOM overlay blocks, got ${domBlocks.length}`);
        }
        const vis = checkDomVisualInvariants(domBlocks);
        if (vis.overlaps.length > 0) failures.push(`complex-script DOM overlaps: ${JSON.stringify(vis.overlaps)}`);
        if (vis.overflows.length > 0) failures.push(`complex-script DOM overflows: ${JSON.stringify(vis.overflows)}`);
        if (vis.lowContrast.length > 0) failures.push(`complex-script DOM WCAG failures: ${JSON.stringify(vis.lowContrast)}`);

        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`, 30000);
        const expBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');

        const shaperAudit = await evalJs(`({
          calls: window.__complexShaperCalls || 0,
          hbNet: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /harfbuzzjs/i.test(n)),
        })`);
        if (shaperAudit.calls < 1) {
          failures.push(`offline window.__pdfTranslatorDiag.complexShaper was never invoked (calls=${shaperAudit.calls})`);
        }
        if (shaperAudit.hbNet.length > 0) {
          failures.push(`offline complexShaper hook must bypass harfbuzzjs CDN load, saw ${JSON.stringify(shaperAudit.hbNet)}`);
        }

        const expDoc = await PDFDocument.load(expBytes);
        if (expDoc.getPageCount() !== 1) failures.push(`exported complex PDF pageCount=${expDoc.getPageCount()} (expected 1)`);
        const sz = expDoc.getPage(0).getSize();
        if (Math.abs(sz.width - 612) > 0.5 || Math.abs(sz.height - 792) > 0.5) {
          failures.push(`exported complex PDF size=${sz.width}x${sz.height} (expected 612x792)`);
        }

        const ops = await inspectPdfPageOps(expBytes, 0);
        if (ops.imageXObjectCount !== 0 || ops.imageDoOps !== 0) {
          failures.push(`shaped complex blocks fell back to PNG plates instead of vector Type0: ${JSON.stringify(ops)}`);
        }

        const vec = await inspectPdfComplexVector(expBytes, 0);
        if (!vec.hasType0) failures.push('exported complex PDF missing embedded Type0/CIDFontType2 font');
        if (!vec.hasTj) failures.push('exported complex PDF missing TJ adjusted text operator');
        if (!vec.hasNonZeroTs || !vec.hasZeroTs) {
          failures.push(`exported complex PDF missing GPOS Ts rise/reset (nonZero=${vec.hasNonZeroTs}, zero=${vec.hasZeroTs})`);
        }
        if (vec.hasNotdefHex) failures.push('exported complex PDF emitted <0000> .notdef tofu in TJ stream');

        const upperRaw = vec.raw.toUpperCase();
        for (const [label, sample] of [
          ['arabicMixed', complexFx.arabicMixed],
          ['devanagariMatra', complexFx.devanagariMatra],
          ['persianZwnj', complexFx.persianZwnj],
        ]) {
          const hex = encodeActualTextHex(sample);
          if (!upperRaw.includes(`/ACTUALTEXT <${hex}>`) && !upperRaw.includes(`/ACTUALTEXT<${hex}>`)) {
            failures.push(`exported complex PDF missing /ActualText for ${label}`);
          }
        }

        const extracted = await extractPdfTextWithPdfJs(expBytes, 1);
        const normText = extracted.text.replace(/\s+/g, ' ');
        if (!normText.includes(complexFx.arabicMixed)) {
          failures.push(`vendor/pdf.js getTextContent() missed selectable "${complexFx.arabicMixed}", got "${normText}"`);
        }

        const preMockMetrics = await evalJs(`window.__pdfTranslatorDiag?.getMetrics?.() || null`);
        if (
          !preMockMetrics ||
          !preMockMetrics.stages?.['pdf.render']?.count ||
          !preMockMetrics.stages?.['translate.batch']?.count ||
          !preMockMetrics.stages?.['export.pdf']?.count ||
          !preMockMetrics.stages?.['export.harfbuzz']?.count ||
          !Array.isArray(preMockMetrics.recentSpans) || preMockMetrics.recentSpans.length < 1
        ) {
          failures.push(`__pdfTranslatorDiag.getMetrics() missing expected render/translate/export/harfbuzz spans: ${JSON.stringify(preMockMetrics)}`);
        }

        harfBuzzMockModuleSrc = [
          `const cfg = ${shaperDataJson};`,
          'const cpToGid = new Map(cfg.cpEntries);',
          'const advWidths = cfg.advWidths;',
          'const stats = { blobsCreated: 0, blobsDestroyed: 0, facesCreated: 0, facesDestroyed: 0, fontsCreated: 0, fontsDestroyed: 0, buffersCreated: 0, buffersDestroyed: 0 };',
          'globalThis.__hbMockStats = stats;',
          'export const Direction = { LTR: 4, RTL: 5 };',
          'export class Blob { constructor(bytes) { this.bytes = bytes; stats.blobsCreated++; } destroy() { stats.blobsDestroyed++; } }',
          'export class Face { constructor(blob) { this.blob = blob; stats.facesCreated++; } destroy() { stats.facesDestroyed++; } }',
          'export class Font { constructor(face) { this.face = face; stats.fontsCreated++; } destroy() { stats.fontsDestroyed++; } }',
          'export class Buffer {',
          '  constructor() { this.text = ""; this.dir = 4; this.glyphs = []; stats.buffersCreated++; }',
          '  addText(t) { this.text += String(t || ""); }',
          '  setDirection(d) { this.dir = d; }',
          '  setScript() {}',
          '  guessSegmentProperties() {}',
          '  getGlyphInfos() { return this.glyphs.map((g) => ({ codepoint: g.gid, cluster: g.cluster })); }',
          '  getGlyphPositions() { return this.glyphs.map((g) => ({ xAdvance: g.xAdvance, yAdvance: 0, xOffset: 0, yOffset: 0 })); }',
          '  destroy() { stats.buffersDestroyed++; }',
          '}',
          'export function shape(_font, buf) {',
          '  const s = buf.text;',
          '  const out = [];',
          '  for (let pos = 0; pos < s.length;) {',
          '    const cp = s.codePointAt(pos);',
          '    const step = cp > 0xFFFF ? 2 : 1;',
          '    const gid = (cp === 0x200C || cp === 0x200D) ? 0 : (cpToGid.get(cp) || 1);',
          '    out.push({ gid, cluster: pos, xAdvance: (cp === 0x200C || cp === 0x200D) ? 0 : (advWidths[gid] || 600) });',
          '    pos += step;',
          '  }',
          '  buf.glyphs = buf.dir === 5 ? out.reverse() : out;',
          '}',
        ].join('\n');

        await evalJs(`(() => { window.__pdfTranslatorDiag.complexShaper = null; window.__lastExportB64 = null; })()`);
        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`, 30000);
        const hbAfterExport = await evalJs(`({
          metrics: window.__pdfTranslatorDiag?.getMetrics?.() || null,
          stats: window.__hbMockStats || null,
        })`);
        if (
          !(hbAfterExport.metrics?.counters?.harfbuzzDestroyedBuffers > 0) ||
          !(hbAfterExport.stats?.buffersCreated > 0) ||
          hbAfterExport.stats.buffersDestroyed !== hbAfterExport.stats.buffersCreated ||
          hbAfterExport.metrics?.gauges?.harfbuzzActiveFonts !== 1
        ) {
          failures.push(`HarfBuzz buffer destruction/font handle gauge failed after export: ${JSON.stringify(hbAfterExport)}`);
        }

        await evalJs(`document.getElementById('btnSettings').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
        await evalJs(`document.getElementById('btnClearExportFont').click()`);
        await waitFor(`(window.__pdfTranslatorDiag?.getMetrics?.()?.gauges?.harfbuzzActiveFonts ?? -1) === 0`, 5000);
        const hbAfterClear = await evalJs(`({
          metrics: window.__pdfTranslatorDiag?.getMetrics?.() || null,
          stats: window.__hbMockStats || null,
        })`);
        if (
          hbAfterClear.metrics?.gauges?.harfbuzzActiveFonts !== 0 ||
          !(hbAfterClear.stats?.fontsDestroyed >= 1 && hbAfterClear.stats?.facesDestroyed >= 1 && hbAfterClear.stats?.blobsDestroyed >= 1)
        ) {
          failures.push(`Clearing custom export font did not destroy cached HarfBuzz WASM handles: ${JSON.stringify(hbAfterClear)}`);
        }
        await evalJs(`document.getElementById('btnCloseDrawer').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);
      } finally {
        harfBuzzMockModuleSrc = null;
        mockTranslate = defaultMockTranslate;
        await evalJs(`if (window.__pdfTranslatorDiag) window.__pdfTranslatorDiag.complexShaper = null`).catch(() => {});
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `HarfBuzz complex-script vector PDF export E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('27. lifecycle state machine: Cancel->Translate recovery, mid-flight mode-toggle cache isolation & busy-state config lock', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 0;
      apiGate = null;
      const failures = [];
      let releasePageGate = null;
      let releaseBatchGate = null;
      mockTranslate = makeBatchAwareMock((seg) => `[EN] ${String(seg || '').trim()}`);

      const readIdbPageKeys = () => evalJs(`new Promise((res) => {
        const req = indexedDB.open('pdf-translator-v2');
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction('pages', 'readonly');
          const g = tx.objectStore('pages').getAllKeys();
          g.onsuccess = () => {
            const keys = (g.result || []).map(String);
            db.close();
            res(keys);
          };
          g.onerror = () => { db.close(); res([]); };
        };
        req.onerror = () => res([]);
      })`);

      try {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await clearIdb();
        await navigateAndWait(
          `${base}/?pdf=/fixtures/glossary-miner.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
          `document.getElementById('docTitle')?.textContent === 'glossary-miner.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 3') && !document.getElementById('btnTranslate').disabled`
        );

        apiGate = new Promise((r) => { releasePageGate = r; });
        apiDelayMs = 0;
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('activityBar')?.hidden === false && document.getElementById('btnCancelActive')?.hidden === false && window.__pdfTranslatorDiag?.getLifecycle?.()?.pageOp?.phase === 'translating'`, 10000);

        await evalJs(`document.getElementById('btnCancelActive').click()`);
        apiGate = null;
        if (releasePageGate) { releasePageGate(); releasePageGate = null; }
        await waitFor(`document.getElementById('activityBar')?.hidden === true && !document.getElementById('btnTranslate').disabled && window.__pdfTranslatorDiag?.getLifecycle?.()?.pageOp?.phase === 'idle'`, 10000);

        const afterCancelLife = await evalJs(`window.__pdfTranslatorDiag?.getLifecycle?.()?.pageOp || null`);
        if (afterCancelLife?.cancelScope !== 'page') {
          failures.push(`clicking #btnCancelActive on single-page translate should set cancelScope='page', got ${JSON.stringify(afterCancelLife)}`);
        }

        apiDelayMs = 15;
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`, 15000);
        const recoveredBlocks = await collectOverlayBlocks();
        const afterRecoverLife = await evalJs(`window.__pdfTranslatorDiag?.getLifecycle?.()?.pageOp || null`);
        if (recoveredBlocks.length < 3 || !recoveredBlocks.every((b) => b.text.includes('[EN]'))) {
          failures.push(`Bug 2A regression: single-page translate after Cancel failed to render translated blocks (count=${recoveredBlocks.length})`);
        }
        if (afterRecoverLife?.cancelScope !== 'none') {
          failures.push(`Bug 2A regression: cancelScope did not reset to 'none' after recovery translate (${JSON.stringify(afterRecoverLife)})`);
        }

        apiGate = new Promise((r) => { releaseBatchGate = r; });
        apiDelayMs = 0;
        await evalJs(`document.getElementById('btnSettings').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
        await evalJs(`document.getElementById('btnBatch').click()`);
        await waitFor(`document.getElementById('btnCancel')?.disabled === false && document.getElementById('activityBar')?.hidden === false`, 10000);

        const busyControlIds = [
          'srcLang', 'dstLang', 'providerSel', 'presetSel',
          'chkForceOcr', 'chkDeepLayout', 'chkPreserveTech',
          'glossaryText', 'btnClearGlossary', 'exportFontFile', 'exportMode',
        ];
        const busyState = await evalJs(`(() => {
          const ids = ${JSON.stringify(busyControlIds)};
          return {
            cancelActiveHidden: Boolean(document.getElementById('btnCancelActive')?.hidden),
            controls: ids.map((id) => ({ id, disabled: Boolean(document.getElementById(id)?.disabled) })),
          };
        })()`);
        if (busyState.cancelActiveHidden) {
          failures.push('#btnCancelActive must be visible during active batch run');
        }
        const unlockedWhileBusy = busyState.controls.filter((c) => !c.disabled).map((c) => c.id);
        if (unlockedWhileBusy.length > 0) {
          failures.push(`canMutateConfig failed to disable controls during batch: ${unlockedWhileBusy.join(', ')}`);
        }

        await evalJs(`document.getElementById('btnCancelActive').click()`);
        apiGate = null;
        if (releaseBatchGate) { releaseBatchGate(); releaseBatchGate = null; }
        await waitFor(`document.getElementById('btnCancel')?.disabled === true && document.getElementById('activityBar')?.hidden === true && !document.getElementById('btnTranslate').disabled`, 15000);

        const idleControls = await evalJs(`(${JSON.stringify(busyControlIds)}).map((id) => ({ id, disabled: Boolean(document.getElementById(id)?.disabled) }))`);
        const stillLocked = idleControls.filter((c) => c.disabled).map((c) => c.id);
        if (stillLocked.length > 0) {
          failures.push(`config controls stayed disabled after batch cancel: ${stillLocked.join(', ')}`);
        }
        await evalJs(`document.getElementById('btnCloseDrawer').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);

        await evalJs(`(() => {
          const inp = document.getElementById('pageInput');
          inp.value = '3';
          inp.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('Page 3 / 3') && !document.getElementById('btnTranslate').disabled`, 10000);
        apiDelayMs = 15;
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`, 15000);
        const p3Blocks = await collectOverlayBlocks();
        if (p3Blocks.length < 3 || !p3Blocks.some((b) => b.text.includes('[EN]'))) {
          failures.push(`single-page translate on page 3 failed after batch cancel (count=${p3Blocks.length})`);
        }

        await clearIdb();
        await navigateAndWait(
          `${base}/?pdf=/fixtures/heron-scan.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
          `document.getElementById('docTitle')?.textContent === 'heron-scan.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
        );
        await evalJs(`(() => {
          const chk = document.getElementById('chkDeepLayout');
          chk.checked = true;
          chk.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(`window.__pdfTranslatorDiag?.getModeCacheKey?.().includes('dl1')`, 5000);

        await evalJs(`(() => {
          window.__midFlightDetectorEntered = false;
          window.__midFlightRelease = null;
          window.__midFlightHoldPromise = new Promise((r) => { window.__midFlightRelease = r; });
          window.__pdfTranslatorDiag.layoutDetector = async () => {
            window.__midFlightDetectorEntered = true;
            await window.__midFlightHoldPromise;
            return [
              { label: 'Text', score: 0.96, x: 24, y: 112, w: 300, h: 61 },
              { label: 'Text', score: 0.95, x: 24, y: 174, w: 300, h: 62 },
              { label: 'Picture', score: 0.97, x: 336, y: 98, w: 242, h: 188 },
            ];
          };
        })()`);

        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`window.__midFlightDetectorEntered === true`, 90000);

        const modeBeforeToggle = await evalJs(`window.__pdfTranslatorDiag?.getModeCacheKey?.() || ''`);
        if (!modeBeforeToggle.includes('dl1')) {
          failures.push(`expected dl1 modeCacheKey before mid-flight toggle, got ${modeBeforeToggle}`);
        }

        await evalJs(`(() => {
          const chk = document.getElementById('chkDeepLayout');
          chk.checked = false;
          chk.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(`window.__pdfTranslatorDiag?.getModeCacheKey?.().includes('dl0')`, 5000);

        await evalJs(`window.__midFlightRelease?.()`);
        await waitFor(`!document.getElementById('btnTranslate').disabled && document.getElementById('activityBar')?.hidden === true`, 15000);
        await new Promise((r) => setTimeout(r, 250));

        const keysAfterAbortedToggle = await readIdbPageKeys();
        if (keysAfterAbortedToggle.length !== 0) {
          failures.push(`Bug 3A regression: invalidated mid-flight extraction wrote stale blocks into IDB pages: ${JSON.stringify(keysAfterAbortedToggle)}`);
        }

        await evalJs(`if (window.__pdfTranslatorDiag) window.__pdfTranslatorDiag.layoutDetector = null`);
        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(OCR)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`, 90000);
        const keysAfterCleanDl0 = await readIdbPageKeys();
        if (keysAfterCleanDl0.length !== 1 || !keysAfterCleanDl0[0].includes('dl0') || keysAfterCleanDl0.some((k) => k.includes('dl1'))) {
          failures.push(`expected clean dl0-only IDB page cache entry after mode toggle, got ${JSON.stringify(keysAfterCleanDl0)}`);
        }
        const dl0Blocks = await collectOverlayBlocks();
        if (!dl0Blocks.some((b) => /diagram|alpha|chart|beta/i.test(`${b.src} ${b.text}`))) {
          failures.push(`dl0 heuristic extraction appears poisoned by dl1 Picture drop: blocks=${JSON.stringify(dl0Blocks.map((b) => b.src))}`);
        }
      } finally {
        apiGate = null;
        if (releasePageGate) releasePageGate();
        if (releaseBatchGate) releaseBatchGate();
        mockTranslate = defaultMockTranslate;
        await evalJs(`window.__midFlightRelease?.(); if (window.__pdfTranslatorDiag) window.__pdfTranslatorDiag.layoutDetector = null`).catch(() => {});
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Lifecycle state machine E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('28. post-processed Docling Heron output contract ({ labels, boxes, scores } + origTargetSizes + cross-class NMS)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];
      mockTranslate = makeBatchAwareMock((seg) => `[EN] ${String(seg || '').trim()}`);

      const postprocUrl = `${base}/?pdf=/fixtures/heron-postproc-scan.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`;
      try {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await clearIdb();
        await navigateAndWait(
          postprocUrl,
          `document.getElementById('docTitle')?.textContent === 'heron-postproc-scan.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
        );

        await evalJs(`(() => {
          const chk = document.getElementById('chkDeepLayout');
          chk.checked = true;
          chk.dispatchEvent(new Event('change', { bubbles: true }));
        })()`);
        await waitFor(`window.__pdfTranslatorDiag?.getModeCacheKey?.().includes('dl1')`, 5000);

        const directDecode = await evalJs(`(async () => {
          const { detectLayoutRegions } = await import('/ocr.js');
          const makePayload = () => ({
            labels: new BigInt64Array([7n, 10n, 9n, 9n, 6n, 4n, 9n]),
            boxes: new Float32Array([
              40, 72, 460, 130,
              42, 71, 458, 131,
              40, 175, 480, 260,
              40, 262, 480, 355,
              510, 150, 872, 432,
              -12.5, 1235, 918.5, 1292,
              -18.0, -9.0, 35.0, 16.0,
            ]),
            scores: new Float32Array([0.92, 0.39, 0.96, 0.95, 0.98, 0.44, 0.14]),
            origTargetSizes: [900, 1274],
            id2label: {
              '4': 'page_footer',
              '6': 'picture',
              '7': 'section_header',
              '9': 'text',
              '10': 'title',
            },
          });
          const dummyCanvas = { data: new Uint8ClampedArray(16 * 16 * 4).fill(255), width: 16, height: 16 };
          const regs = await detectLayoutRegions(dummyCanvas, 595, 842, { detector: makePayload, skipPreprocess: true });
          window.__heronPostprocCalls = 0;
          window.__pdfTranslatorDiag.layoutDetector = () => {
            window.__heronPostprocCalls++;
            return makePayload();
          };
          return regs;
        })()`);

        if (!Array.isArray(directDecode) || directDecode.length !== 5) {
          failures.push(`expected 5 decoded regions after cross-class NMS & threshold drop, got ${JSON.stringify(directDecode)}`);
        } else {
          const titleCount = directDecode.filter((r) => r.label === 'Title').length;
          const headerCount = directDecode.filter((r) => r.label === 'Section-header').length;
          if (titleCount !== 0 || headerCount !== 1) {
            failures.push(`overlapping section_header+title not cleanly deduplicated: headers=${headerCount} titles=${titleCount}`);
          }
          const pic = directDecode.find((r) => r.label === 'Picture');
          const expPicX = 510 * (595 / 900);
          const expPicY = 150 * (842 / 1274);
          if (!pic || Math.abs(pic.x - expPicX) > 0.5 || Math.abs(pic.y - expPicY) > 0.5) {
            failures.push(`origTargetSizes [w,h] scaling failed on Picture: got=${JSON.stringify(pic)} exp=[${expPicX.toFixed(1)},${expPicY.toFixed(1)}]`);
          }
          const foot = directDecode.find((r) => r.label === 'Page-footer');
          if (!foot || foot.x !== 0 || foot.x + foot.w > 595.01 || foot.y + foot.h > 842.01) {
            failures.push(`negative/OOB coordinates not clamped on Page-footer: ${JSON.stringify(foot)}`);
          }
        }

        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(OCR)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`, 90000);
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const hookAudit = await evalJs(`({
          calls: window.__heronPostprocCalls || 0,
          heronNet: performance.getEntriesByType('resource').map((e) => e.name).filter((n) => /huggingface\\.co|docling-layout-heron|onnxruntime-web@1\\.22\\.0/i.test(n)),
        })`);
        if (hookAudit.calls < 1) {
          failures.push(`post-processed layoutDetector hook was not invoked (calls=${hookAudit.calls})`);
        }
        if (hookAudit.heronNet.length > 0) {
          failures.push(`offline post-processed layoutDetector hook leaked network calls: ${JSON.stringify(hookAudit.heronNet)}`);
        }

        const domBlocks = await collectOverlayBlocks();
        const leakedPic = domBlocks.filter((b) => /diagram|alpha|chart|beta/i.test(`${b.src} ${b.text}`));
        if (leakedPic.length > 0) {
          failures.push(`Picture-region diagram text leaked under post-processed Heron contract: ${JSON.stringify(leakedPic.map((b) => b.src))}`);
        }
        const headers = domBlocks.filter((b) => /chapitre\s+quatre/i.test(b.src));
        if (headers.length !== 1) {
          failures.push(`expected exactly 1 deduplicated header block for CHAPITRE QUATRE, got ${headers.length} (${JSON.stringify(domBlocks.map((b) => b.src))})`);
        }
        const blk1 = domBlocks.find((b) => /premier\s+bloc|aucune\s+coupure/i.test(b.src));
        const blk2 = domBlocks.find((b) => /second\s+bloc|barriere\s+heron/i.test(b.src));
        if (!blk1 || !blk2) {
          failures.push(`missing expected separated prose blocks: blk1=${Boolean(blk1)} blk2=${Boolean(blk2)} all=${JSON.stringify(domBlocks.map((b) => b.src))}`);
        } else if (blk1.id === blk2.id || /second\s+bloc/i.test(blk1.src) || /premier\s+bloc/i.test(blk2.src) || /chapitre\s+quatre/i.test(blk1.src)) {
          failures.push(`distinct post-processed Heron regions merged: blk1=${JSON.stringify(blk1.src)} blk2=${JSON.stringify(blk2.src)}`);
        }

        const vis = checkDomVisualInvariants(domBlocks);
        if (vis.overlaps.length > 0) failures.push(`post-processed Heron DOM overlaps: ${JSON.stringify(vis.overlaps)}`);
        if (vis.overflows.length > 0) failures.push(`post-processed Heron DOM overflows: ${JSON.stringify(vis.overflows)}`);
        if (vis.lowContrast.length > 0) failures.push(`post-processed Heron WCAG failures: ${JSON.stringify(vis.lowContrast)}`);
      } finally {
        mockTranslate = defaultMockTranslate;
        await evalJs(`if (window.__pdfTranslatorDiag) window.__pdfTranslatorDiag.layoutDetector = null`).catch(() => {});
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Post-processed Docling Heron E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('29. Heron ONNX Web Worker (workers/layout.worker.js) CSP spawn, ping, zero-copy transfer, instant abort & pre-ready fallback', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];

      await navigateAndWait(`${base}/`, `document.getElementById('file')?.disabled === false`);
      pageErrors.length = 0;

      const res = await evalJs(`(async () => {
        const errs = [];
        const cspViolations = [];
        const consoleErrors = [];
        const origConsoleError = console.error;
        const onCsp = (ev) => {
          cspViolations.push(\`\${ev.violatedDirective}:\${ev.blockedURI || ev.effectiveDirective || ''}\`);
        };
        document.addEventListener('securitypolicyviolation', onCsp);
        console.error = (...args) => {
          consoleErrors.push(args.map((a) => String(a)).join(' '));
          return origConsoleError.apply(console, args);
        };

        const blobUrls = [];
        let trackedClient = null;
        let fallbackClient = null;
        let throwClient = null;
        let ocr = null;
        try {
          ocr = await import('/ocr.js');
          if (
            typeof ocr.pingLayoutWorker !== 'function' ||
            typeof ocr.terminateLayoutWorker !== 'function' ||
            typeof ocr.isLayoutWorkerReady !== 'function' ||
            typeof ocr.createLayoutWorkerClient !== 'function'
          ) {
            errs.push('missing expected layout worker exports from /ocr.js');
            return { errs, cspViolations, consoleErrors };
          }

          ocr.terminateLayoutWorker('e2e-29-reset');
          if (ocr.isLayoutWorkerReady() !== false) {
            errs.push('isLayoutWorkerReady() stayed true after initial reset');
          }

          const pong1 = await ocr.pingLayoutWorker({ timeoutMs: 8000 });
          const readyAfterPong1 = ocr.isLayoutWorkerReady();
          if (!pong1 || pong1.ok !== true || !Number.isInteger(pong1.id) || pong1.id < 1 || !readyAfterPong1) {
            errs.push(\`real workers/layout.worker.js ping #1 failed: pong=\${JSON.stringify(pong1)} ready=\${readyAfterPong1}\`);
          }

          const pong2 = await ocr.pingLayoutWorker({ timeoutMs: 8000 });
          if (!pong2 || pong2.ok !== true || pong2.id <= pong1.id) {
            errs.push(\`real workers/layout.worker.js ping #2 failed: pong=\${JSON.stringify(pong2)}\`);
          }

          ocr.terminateLayoutWorker('e2e-29-cleanup-1');
          if (ocr.isLayoutWorkerReady() !== false) {
            errs.push('terminateLayoutWorker() did not clear isLayoutWorkerReady()');
          }

          const pong3 = await ocr.pingLayoutWorker({ timeoutMs: 8000 });
          if (!pong3 || pong3.ok !== true || ocr.isLayoutWorkerReady() !== true) {
            errs.push(\`real workers/layout.worker.js respawn ping failed: pong=\${JSON.stringify(pong3)} ready=\${ocr.isLayoutWorkerReady()}\`);
          }
          ocr.terminateLayoutWorker('e2e-29-cleanup-2');
          if (ocr.isLayoutWorkerReady() !== false) {
            errs.push('final terminateLayoutWorker() did not clear isLayoutWorkerReady()');
          }

          const workerResEntries = performance.getEntriesByType('resource').map((e) => e.name);
          const unexpectedCdn = workerResEntries.filter((n) => /onnxruntime-web|docling-layout-heron|huggingface\\.co/i.test(n));
          if (unexpectedCdn.length > 0) {
            errs.push(\`ping lifecycle unexpectedly touched external CDN: \${JSON.stringify(unexpectedCdn)}\`);
          }

          const echoWorkerSrc = [
            'self.onmessage = (e) => {',
            '  const d = e && e.data;',
            '  if (!d || typeof d !== "object") return;',
            '  if (d.type === "ping") {',
            '    self.postMessage({ type: "pong", id: d.id });',
            '    return;',
            '  }',
            '  if (d.type === "detect") {',
            '    if (d.opts && d.opts.maxDetections === 777) {',
            '      self.postMessage({ type: "status", id: d.id, text: "hanging-for-abort" });',
            '      return;',
            '    }',
            '    const view = new Uint8ClampedArray(d.rgbaBuffer);',
            '    self.postMessage({ type: "status", id: d.id, text: "worker-detecting" });',
            '    self.postMessage({ type: "progress", id: d.id, loaded: 100, total: 100, pct: 100 });',
            '    self.postMessage({',
            '      type: "result",',
            '      id: d.id,',
            '      backend: "wasm",',
            '      regions: [{ id: 0, label: "Text", score: 0.97, x: 12, y: 24, w: 180, h: 48, marker: view[0], byteLen: view.byteLength }],',
            '    });',
            '  }',
            '};',
          ].join('\\n');
          const echoBlobUrl = URL.createObjectURL(new Blob([echoWorkerSrc], { type: 'text/javascript' }));
          blobUrls.push(echoBlobUrl);

          let spawnCount = 0;
          let terminateCount = 0;
          class TrackedWorker extends Worker {
            constructor(url, opts) {
              super(url, opts);
              spawnCount++;
            }
            terminate() {
              terminateCount++;
              return super.terminate();
            }
          }

          trackedClient = ocr.createLayoutWorkerClient({ WorkerCtor: TrackedWorker, workerUrl: echoBlobUrl });

          const fullRgba = new Uint8ClampedArray(8 * 8 * 4);
          fullRgba[0] = 42;
          const fullBeforeLen = fullRgba.buffer.byteLength;
          const statuses = [];
          const progresses = [];
          const echoRegions = await trackedClient.detect(fullRgba, 8, 8, 595, 842, {
            onStatus: (s) => statuses.push(s),
            onProgress: (p) => progresses.push(p),
          });
          const fullAfterLen = fullRgba.buffer.byteLength;
          if (fullBeforeLen !== 256 || fullAfterLen !== 0) {
            errs.push(\`expected real zero-copy ArrayBuffer detachment (256 -> 0), got \${fullBeforeLen} -> \${fullAfterLen}\`);
          }
          if (
            !Array.isArray(echoRegions) ||
            echoRegions.length !== 1 ||
            echoRegions[0].marker !== 42 ||
            echoRegions[0].byteLen !== 256 ||
            !trackedClient.isReady() ||
            trackedClient.lastBackend() !== 'wasm' ||
            statuses.length < 1 ||
            progresses.length < 1
          ) {
            errs.push(\`blob worker zero-copy detect mismatch: regions=\${JSON.stringify(echoRegions)} ready=\${trackedClient.isReady()} backend=\${trackedClient.lastBackend()}\`);
          }

          const parentBuf = new ArrayBuffer(512);
          const subSlice = new Uint8ClampedArray(parentBuf, 64, 8 * 8 * 4);
          subSlice[0] = 63;
          const sliceRegions = await trackedClient.detect(subSlice, 8, 8, 595, 842);
          if (parentBuf.byteLength !== 512 || sliceRegions[0]?.marker !== 63 || sliceRegions[0]?.byteLen !== 256) {
            errs.push(\`sub-slice transfer mutated parent buffer or misread pixels: parentLen=\${parentBuf.byteLength} slice=\${JSON.stringify(sliceRegions)}\`);
          }

          const ac = new AbortController();
          const hangRgba = new Uint8ClampedArray(8 * 8 * 4);
          let markHanging;
          const hangingReady = new Promise((r) => { markHanging = r; });
          const pHang = trackedClient.detect(hangRgba, 8, 8, 595, 842, {
            maxDetections: 777,
            signal: ac.signal,
            onStatus: (s) => { if (s === 'hanging-for-abort') markHanging(); },
          });
          await hangingReady;
          const tAbort0 = performance.now();
          ac.abort();
          let abortErr = null;
          try {
            await pHang;
          } catch (e) {
            abortErr = e;
          }
          const abortMs = performance.now() - tAbort0;
          if (
            !abortErr ||
            abortErr.name !== 'AbortError' ||
            abortMs >= 150 ||
            terminateCount < 1 ||
            trackedClient.isReady() !== false ||
            trackedClient.pendingCount() !== 0
          ) {
            errs.push(\`instant AbortSignal cancel failed: err=\${abortErr?.name} ms=\${abortMs.toFixed(1)} term=\${terminateCount} ready=\${trackedClient.isReady()} pending=\${trackedClient.pendingCount()}\`);
          }

          const respawnRgba = new Uint8ClampedArray(8 * 8 * 4);
          respawnRgba[0] = 91;
          const respawnRegions = await trackedClient.detect(respawnRgba, 8, 8, 595, 842);
          if (spawnCount !== 2 || respawnRegions[0]?.marker !== 91 || trackedClient.isReady() !== true) {
            errs.push(\`worker respawn after abort failed: spawns=\${spawnCount} regions=\${JSON.stringify(respawnRegions)} ready=\${trackedClient.isReady()}\`);
          }
          trackedClient.terminate('e2e-29-echo-done');

          const crashWorkerSrc = [
            'self.onmessage = (e) => {',
            '  const d = e && e.data;',
            '  if (d && d.type === "detect") {',
            '    self.postMessage({ type: "fatal", message: "simulated-pre-ready-fatal" });',
            '  }',
            '};',
          ].join('\\n');
          const crashBlobUrl = URL.createObjectURL(new Blob([crashWorkerSrc], { type: 'text/javascript' }));
          blobUrls.push(crashBlobUrl);

          let fallbackCalls = 0;
          const fbCanvas = document.createElement('canvas');
          fbCanvas.width = 8;
          fbCanvas.height = 8;
          const fbCtx = fbCanvas.getContext('2d');
          fbCtx.fillStyle = 'rgb(12, 34, 56)';
          fbCtx.fillRect(0, 0, 8, 8);

          fallbackClient = ocr.createLayoutWorkerClient({
            workerUrl: crashBlobUrl,
            fallbackDetect: async (args) => {
              fallbackCalls++;
              const px = args.canvas.getContext('2d').getImageData(0, 0, 1, 1).data;
              return [{
                id: 0,
                label: 'Text',
                score: 0.91,
                x: 0,
                y: 0,
                w: args.pageW,
                h: 40,
                fromFallback: true,
                sameCanvas: args.canvas === fbCanvas,
                imgW: args.imgW,
                imgH: args.imgH,
                r0: px[0],
              }];
            },
          });
          const fbRegions = await fallbackClient.detect(fbCanvas, 595, 842);
          if (
            fallbackCalls !== 1 ||
            !Array.isArray(fbRegions) ||
            fbRegions.length !== 1 ||
            !fbRegions[0].fromFallback ||
            !fbRegions[0].sameCanvas ||
            fbRegions[0].imgW !== 8 ||
            fbRegions[0].imgH !== 8 ||
            Math.abs(fbRegions[0].r0 - 12) > 4 ||
            fallbackClient.isReady() !== false ||
            fallbackClient.pendingCount() !== 0
          ) {
            errs.push(\`pre-ready fatal fallback failed: calls=\${fallbackCalls} regions=\${JSON.stringify(fbRegions)} ready=\${fallbackClient.isReady()}\`);
          }

          let throwFallbackCalls = 0;
          class ThrowingWorker {
            constructor() {
              throw new Error('simulated worker ctor failure');
            }
          }
          throwClient = ocr.createLayoutWorkerClient({
            WorkerCtor: ThrowingWorker,
            fallbackDetect: async () => {
              throwFallbackCalls++;
              return [{ id: 0, label: 'Text', score: 0.88, x: 0, y: 0, w: 100, h: 20, ctorFallback: true }];
            },
          });
          const throwRegions = await throwClient.detect(fbCanvas, 595, 842);
          if (throwFallbackCalls !== 1 || !throwRegions[0]?.ctorFallback) {
            errs.push(\`Worker ctor throw fallback failed: calls=\${throwFallbackCalls} regions=\${JSON.stringify(throwRegions)}\`);
          }

          return { errs, cspViolations, consoleErrors, abortMs: +abortMs.toFixed(2), spawnCount, terminateCount };
        } finally {
          if (trackedClient) trackedClient.terminate('e2e-29-finally');
          if (fallbackClient) fallbackClient.terminate('e2e-29-finally');
          if (throwClient) throwClient.terminate('e2e-29-finally');
          if (ocr) ocr.terminateLayoutWorker('e2e-29-finally');
          for (const u of blobUrls) {
            try { URL.revokeObjectURL(u); } catch {}
          }
          document.removeEventListener('securitypolicyviolation', onCsp);
          console.error = origConsoleError;
        }
      })()`);

      if (res.errs?.length) failures.push(...res.errs);
      if (res.cspViolations?.length) failures.push(`CSP violations: ${res.cspViolations.join('; ')}`);
      if (res.consoleErrors?.length) failures.push(`console.error calls: ${res.consoleErrors.join('; ')}`);

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Heron ONNX Web Worker E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('30. PP-OCRv6 Web Worker (workers/ocr.worker.js) CSP spawn, ping, zero-copy vs safe-copy transferBuffer, instant abort & pre-ready fallback', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];

      await navigateAndWait(`${base}/`, `document.getElementById('file')?.disabled === false`);
      pageErrors.length = 0;

      const res = await evalJs(`(async () => {
        const errs = [];
        const cspViolations = [];
        const consoleErrors = [];
        const origConsoleError = console.error;
        const onCsp = (ev) => {
          cspViolations.push(\`\${ev.violatedDirective}:\${ev.blockedURI || ev.effectiveDirective || ''}\`);
        };
        document.addEventListener('securitypolicyviolation', onCsp);
        console.error = (...args) => {
          consoleErrors.push(args.map((a) => String(a)).join(' '));
          return origConsoleError.apply(console, args);
        };

        const blobUrls = [];
        let trackedClient = null;
        let fallbackClient = null;
        let throwClient = null;
        let ocr = null;
        try {
          ocr = await import('/ocr.js');
          if (
            typeof ocr.pingOcrWorker !== 'function' ||
            typeof ocr.terminateOcrWorker !== 'function' ||
            typeof ocr.isOcrWorkerReady !== 'function' ||
            typeof ocr.createOcrWorkerClient !== 'function'
          ) {
            errs.push('missing expected OCR worker exports from /ocr.js');
            return { errs, cspViolations, consoleErrors };
          }

          ocr.terminateOcrWorker('e2e-30-reset');
          if (ocr.isOcrWorkerReady() !== false) {
            errs.push('isOcrWorkerReady() stayed true after initial reset');
          }

          const pong1 = await ocr.pingOcrWorker({ timeoutMs: 8000 });
          const readyAfterPong1 = ocr.isOcrWorkerReady();
          if (!pong1 || pong1.ok !== true || !Number.isInteger(pong1.id) || pong1.id < 1 || !readyAfterPong1) {
            errs.push(\`real workers/ocr.worker.js ping #1 failed: pong=\${JSON.stringify(pong1)} ready=\${readyAfterPong1}\`);
          }

          const pong2 = await ocr.pingOcrWorker({ timeoutMs: 8000 });
          if (!pong2 || pong2.ok !== true || pong2.id <= pong1.id) {
            errs.push(\`real workers/ocr.worker.js ping #2 failed: pong=\${JSON.stringify(pong2)}\`);
          }

          ocr.terminateOcrWorker('e2e-30-cleanup-1');
          if (ocr.isOcrWorkerReady() !== false) {
            errs.push('terminateOcrWorker() did not clear isOcrWorkerReady()');
          }

          const pong3 = await ocr.pingOcrWorker({ timeoutMs: 8000 });
          if (!pong3 || pong3.ok !== true || ocr.isOcrWorkerReady() !== true) {
            errs.push(\`real workers/ocr.worker.js respawn ping failed: pong=\${JSON.stringify(pong3)} ready=\${ocr.isOcrWorkerReady()}\`);
          }
          ocr.terminateOcrWorker('e2e-30-cleanup-2');
          if (ocr.isOcrWorkerReady() !== false) {
            errs.push('final terminateOcrWorker() did not clear isOcrWorkerReady()');
          }

          const workerResEntries = performance.getEntriesByType('resource').map((e) => e.name);
          const unexpectedCdn = workerResEntries.filter((n) => /paddleocr-js|cdn\\.jsdelivr\\.net/i.test(n));
          if (unexpectedCdn.length > 0) {
            errs.push(\`OCR worker ping lifecycle unexpectedly touched external CDN: \${JSON.stringify(unexpectedCdn)}\`);
          }

          const echoWorkerSrc = [
            'self.onmessage = (e) => {',
            '  const d = e && e.data;',
            '  if (!d || typeof d !== "object") return;',
            '  if (d.type === "ping") {',
            '    self.postMessage({ type: "pong", id: d.id });',
            '    return;',
            '  }',
            '  if (d.type === "ocr") {',
            '    if (d.opts && d.opts.predictParams && d.opts.predictParams.textDetLimitSideLen === 777) {',
            '      self.postMessage({ type: "status", id: d.id, text: "hanging-for-abort" });',
            '      return;',
            '    }',
            '    const view = new Uint8ClampedArray(d.rgbaBuffer);',
            '    self.postMessage({ type: "status", id: d.id, text: "worker-ocr-running" });',
            '    self.postMessage({',
            '      type: "result",',
            '      id: d.id,',
            '      lang: d.sourceLang || "fr",',
            '      items: [{ text: "M_" + view[0], score: 0.99, poly: [[0,0],[10,0],[10,10],[0,10]], x0: 0, y0: 0, x1: 10, y1: 10, marker: view[0], byteLen: view.byteLength }],',
            '    });',
            '  }',
            '};',
          ].join('\\n');
          const echoBlobUrl = URL.createObjectURL(new Blob([echoWorkerSrc], { type: 'text/javascript' }));
          blobUrls.push(echoBlobUrl);

          let spawnCount = 0;
          let terminateCount = 0;
          class TrackedWorker extends Worker {
            constructor(url, opts) {
              super(url, opts);
              spawnCount++;
            }
            terminate() {
              terminateCount++;
              return super.terminate();
            }
          }

          trackedClient = ocr.createOcrWorkerClient({ WorkerCtor: TrackedWorker, workerUrl: echoBlobUrl });

          const safeRgba = new Uint8ClampedArray(8 * 8 * 4);
          safeRgba[0] = 37;
          const statuses = [];
          const safeItems = await trackedClient.ocr({ data: safeRgba, width: 8, height: 8 }, 'fr', {
            onStatus: (s) => statuses.push(s),
          });
          if (safeRgba.buffer.byteLength !== 256 || safeRgba[0] !== 37) {
            errs.push(\`safe-copy default unexpectedly detached/mutated caller RGBA: len=\${safeRgba.buffer.byteLength} r0=\${safeRgba[0]}\`);
          }
          if (
            !Array.isArray(safeItems) ||
            safeItems.length !== 1 ||
            safeItems[0].marker !== 37 ||
            safeItems[0].byteLen !== 256 ||
            !trackedClient.isReady() ||
            trackedClient.lastLang() !== 'fr' ||
            statuses.length < 1
          ) {
            errs.push(\`safe-copy default ocr mismatch: items=\${JSON.stringify(safeItems)} ready=\${trackedClient.isReady()} lang=\${trackedClient.lastLang()}\`);
          }

          const zcRgba = new Uint8ClampedArray(8 * 8 * 4);
          zcRgba[0] = 42;
          const zcBeforeLen = zcRgba.buffer.byteLength;
          const zcItems = await trackedClient.ocr({ data: zcRgba, width: 8, height: 8, transferBuffer: true }, 'fr');
          const zcAfterLen = zcRgba.buffer.byteLength;
          if (zcBeforeLen !== 256 || zcAfterLen !== 0) {
            errs.push(\`expected real zero-copy ArrayBuffer detachment with transferBuffer:true (256 -> 0), got \${zcBeforeLen} -> \${zcAfterLen}\`);
          }
          if (!Array.isArray(zcItems) || zcItems.length !== 1 || zcItems[0].marker !== 42 || zcItems[0].byteLen !== 256) {
            errs.push(\`zero-copy transferBuffer:true ocr mismatch: items=\${JSON.stringify(zcItems)}\`);
          }

          const parentBuf = new ArrayBuffer(512);
          const subSlice = new Uint8ClampedArray(parentBuf, 64, 8 * 8 * 4);
          subSlice[0] = 63;
          const sliceItems = await trackedClient.ocr({ data: subSlice, width: 8, height: 8, transferBuffer: true }, 'fr');
          if (parentBuf.byteLength !== 512 || sliceItems[0]?.marker !== 63 || sliceItems[0]?.byteLen !== 256) {
            errs.push(\`sub-slice transfer mutated parent buffer or misread pixels: parentLen=\${parentBuf.byteLength} slice=\${JSON.stringify(sliceItems)}\`);
          }

          const ac = new AbortController();
          const hangRgba = new Uint8ClampedArray(8 * 8 * 4);
          let markHanging;
          const hangingReady = new Promise((r) => { markHanging = r; });
          const pHang = trackedClient.ocr({ data: hangRgba, width: 8, height: 8, transferBuffer: true }, 'fr', {
            textDetLimitSideLen: 777,
            signal: ac.signal,
            onStatus: (s) => { if (s === 'hanging-for-abort') markHanging(); },
          });
          await hangingReady;
          const tAbort0 = performance.now();
          ac.abort();
          let abortErr = null;
          try {
            await pHang;
          } catch (e) {
            abortErr = e;
          }
          const abortMs = performance.now() - tAbort0;
          if (
            !abortErr ||
            abortErr.name !== 'AbortError' ||
            abortMs >= 150 ||
            terminateCount < 1 ||
            trackedClient.isReady() !== false ||
            trackedClient.pendingCount() !== 0
          ) {
            errs.push(\`instant AbortSignal cancel failed: err=\${abortErr?.name} ms=\${abortMs.toFixed(1)} term=\${terminateCount} ready=\${trackedClient.isReady()} pending=\${trackedClient.pendingCount()}\`);
          }

          const respawnRgba = new Uint8ClampedArray(8 * 8 * 4);
          respawnRgba[0] = 91;
          const respawnItems = await trackedClient.ocr({ data: respawnRgba, width: 8, height: 8, transferBuffer: true }, 'de');
          if (spawnCount !== 2 || respawnItems[0]?.marker !== 91 || trackedClient.isReady() !== true || trackedClient.lastLang() !== 'de') {
            errs.push(\`OCR worker respawn after abort failed: spawns=\${spawnCount} items=\${JSON.stringify(respawnItems)} ready=\${trackedClient.isReady()} lang=\${trackedClient.lastLang()}\`);
          }
          trackedClient.terminate('e2e-30-echo-done');

          const crashWorkerSrc = [
            'self.onmessage = (e) => {',
            '  const d = e && e.data;',
            '  if (d && d.type === "ocr") {',
            '    self.postMessage({ type: "fatal", message: "simulated-ocr-pre-ready-fatal" });',
            '  }',
            '};',
          ].join('\\n');
          const crashBlobUrl = URL.createObjectURL(new Blob([crashWorkerSrc], { type: 'text/javascript' }));
          blobUrls.push(crashBlobUrl);

          let fallbackCalls = 0;
          const fbCanvas = document.createElement('canvas');
          fbCanvas.width = 8;
          fbCanvas.height = 8;
          const fbCtx = fbCanvas.getContext('2d');
          fbCtx.fillStyle = 'rgb(12, 34, 56)';
          fbCtx.fillRect(0, 0, 8, 8);

          fallbackClient = ocr.createOcrWorkerClient({
            workerUrl: crashBlobUrl,
            fallbackOcr: async (args) => {
              fallbackCalls++;
              const px = args.canvas.getContext('2d').getImageData(0, 0, 1, 1).data;
              return [{
                text: 'FALLBACK_OK',
                score: 0.94,
                x0: 0,
                y0: 0,
                x1: 10,
                y1: 10,
                fromFallback: true,
                sameCanvas: args.canvas === fbCanvas,
                width: args.width,
                height: args.height,
                r0: px[0],
              }];
            },
          });
          const fbItems = await fallbackClient.ocr(fbCanvas, 'fr');
          if (
            fallbackCalls !== 1 ||
            !Array.isArray(fbItems) ||
            fbItems.length !== 1 ||
            !fbItems[0].fromFallback ||
            !fbItems[0].sameCanvas ||
            fbItems[0].width !== 8 ||
            fbItems[0].height !== 8 ||
            Math.abs(fbItems[0].r0 - 12) > 4 ||
            fallbackClient.isReady() !== false ||
            fallbackClient.pendingCount() !== 0
          ) {
            errs.push(\`pre-ready fatal fallback failed: calls=\${fallbackCalls} items=\${JSON.stringify(fbItems)} ready=\${fallbackClient.isReady()}\`);
          }

          let detachedFbCalls = 0;
          const detachedPx = new Uint8ClampedArray(8 * 8 * 4);
          detachedPx[0] = 77;
          detachedPx[detachedPx.length - 1] = 188;
          const detachedFbClient = ocr.createOcrWorkerClient({
            workerUrl: crashBlobUrl,
            fallbackOcr: async (args) => {
              detachedFbCalls++;
              const px = args?.rgba || args?.input?.data;
              return [{
                text: 'DETACHED_FALLBACK_OK',
                score: 0.95,
                x0: 0,
                y0: 0,
                x1: 8,
                y1: 8,
                sourceCanvasNull: args?.canvas === null || args?.canvas === undefined || typeof args?.canvas?.getContext !== 'function',
                intactLen: px?.length || 0,
                firstByte: px?.[0] ?? -1,
                lastByte: px?.[px.length - 1] ?? -1,
              }];
            },
          });
          try {
            const detachedItems = await detachedFbClient.ocr({ data: detachedPx, width: 8, height: 8, transferBuffer: true }, 'fr');
            if (
              detachedPx.buffer.byteLength !== 0 ||
              detachedFbCalls !== 1 ||
              !detachedItems?.[0]?.sourceCanvasNull ||
              detachedItems[0].intactLen !== 256 ||
              detachedItems[0].firstByte !== 77 ||
              detachedItems[0].lastByte !== 188
            ) {
              errs.push(\`pre-ready transferBuffer:true sourceCanvas:null fallback failed: callerBufLen=\${detachedPx.buffer.byteLength} calls=\${detachedFbCalls} item=\${JSON.stringify(detachedItems?.[0])}\`);
            }
          } finally {
            detachedFbClient.terminate('e2e-30-detached-done');
          }

          let throwFallbackCalls = 0;
          class ThrowingWorker {
            constructor() {
              throw new Error('simulated ocr worker ctor failure');
            }
          }
          throwClient = ocr.createOcrWorkerClient({
            WorkerCtor: ThrowingWorker,
            fallbackOcr: async () => {
              throwFallbackCalls++;
              return [{ text: 'CTOR_FALLBACK', score: 0.9, x0: 0, y0: 0, x1: 10, y1: 10, ctorFallback: true }];
            },
          });
          const throwItems = await throwClient.ocr(fbCanvas, 'fr');
          if (throwFallbackCalls !== 1 || !throwItems[0]?.ctorFallback) {
            errs.push(\`Worker ctor throw fallback failed: calls=\${throwFallbackCalls} items=\${JSON.stringify(throwItems)}\`);
          }

          return { errs, cspViolations, consoleErrors, abortMs: +abortMs.toFixed(2), spawnCount, terminateCount };
        } finally {
          if (trackedClient) trackedClient.terminate('e2e-30-finally');
          if (fallbackClient) fallbackClient.terminate('e2e-30-finally');
          if (throwClient) throwClient.terminate('e2e-30-finally');
          if (ocr) ocr.terminateOcrWorker('e2e-30-finally');
          for (const u of blobUrls) {
            try { URL.revokeObjectURL(u); } catch {}
          }
          document.removeEventListener('securitypolicyviolation', onCsp);
          console.error = origConsoleError;
        }
      })()`);

      if (res.errs?.length) failures.push(...res.errs);
      if (res.cspViolations?.length) failures.push(`CSP violations: ${res.cspViolations.join('; ')}`);
      if (res.consoleErrors?.length) failures.push(`console.error calls: ${res.consoleErrors.join('; ')}`);

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `PP-OCRv6 Web Worker E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('31. TranslateGemma Web Worker (workers/translate.worker.js) CSP spawn, ping/pong, malformed input queue resilience, bounded >2048 cancel cap & revision pinning', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];

      await navigateAndWait(`${base}/`, `document.getElementById('file')?.disabled === false`);
      pageErrors.length = 0;

      const res = await evalJs(`(async () => {
        const errs = [];
        const cspViolations = [];
        const consoleErrors = [];
        const origConsoleError = console.error;
        const onCsp = (ev) => {
          cspViolations.push(\`\${ev.violatedDirective}:\${ev.blockedURI || ev.effectiveDirective || ''}\`);
        };
        document.addEventListener('securitypolicyviolation', onCsp);
        console.error = (...args) => {
          consoleErrors.push(args.map((a) => String(a)).join(' '));
          return origConsoleError.apply(console, args);
        };

        let w = null;
        try {
          w = new Worker('/workers/translate.worker.js', { type: 'module' });
          const received = [];
          const waiters = [];
          const workerErrors = [];
          w.onmessage = (e) => {
            const d = e && e.data;
            received.push(d);
            for (let i = waiters.length - 1; i >= 0; i--) {
              if (waiters[i].pred(d)) {
                const hit = waiters.splice(i, 1)[0];
                clearTimeout(hit.timer);
                hit.resolve(d);
              }
            }
          };
          w.onerror = (ev) => {
            workerErrors.push(ev?.message || String(ev));
          };

          const waitForMsg = (pred, label, timeoutMs = 8000) => {
            const existing = received.find(pred);
            if (existing) return Promise.resolve(existing);
            return new Promise((resolve, reject) => {
              const entry = {
                pred,
                resolve,
                timer: setTimeout(() => {
                  const idx = waiters.indexOf(entry);
                  if (idx >= 0) waiters.splice(idx, 1);
                  reject(new Error(\`timeout waiting for \${label}\`));
                }, timeoutMs),
              };
              waiters.push(entry);
            });
          };

          w.postMessage({ type: 'ping', id: 1 });
          const pong1 = await waitForMsg((m) => m && m.type === 'pong' && m.id === 1, 'pong #1');
          if (!pong1 || pong1.id !== 1) {
            errs.push(\`translate.worker ping #1 failed: \${JSON.stringify(pong1)}\`);
          }

          w.postMessage(null);
          w.postMessage(undefined);
          w.postMessage(42);
          w.postMessage('bogus-string');
          w.postMessage(true);
          w.postMessage({});
          w.postMessage({ type: 'unknown-op' });
          w.postMessage({ id: null, text: 'ignored-null-id' });
          w.postMessage({ id: '', text: 'ignored-empty-id' });
          w.postMessage({ id: 99, text: 12345 });
          w.postMessage({ id: 100, text: 67890 });

          const err99 = await waitForMsg((m) => m && m.id === 99 && typeof m.error === 'string', 'error #99');
          const err100 = await waitForMsg((m) => m && m.id === 100 && typeof m.error === 'string', 'error #100');
          if (!err99?.error || !err100?.error) {
            errs.push(\`serial queue poisoned after malformed input: err99=\${JSON.stringify(err99)} err100=\${JSON.stringify(err100)}\`);
          }

          w.postMessage({ type: 'ping', id: 2 });
          const pong2 = await waitForMsg((m) => m && m.type === 'pong' && m.id === 2, 'pong #2');
          if (!pong2 || pong2.id !== 2) {
            errs.push(\`translate.worker ping #2 after malformed inputs failed: \${JSON.stringify(pong2)}\`);
          }

          const batchCancelIds = Array.from({ length: 2500 }, (_, i) => 10000 + i);
          w.postMessage({ type: 'cancel', ids: batchCancelIds });
          w.postMessage({ id: 10000, text: 12345 });
          w.postMessage({ id: 20001, text: 12345 });
          const err20001 = await waitForMsg((m) => m && m.id === 20001 && typeof m.error === 'string', 'sentinel #20001');
          const sawCancelled10000 = received.some((m) => m && m.id === 10000);
          if (!err20001?.error || sawCancelled10000) {
            errs.push(\`batch cancel >2048 failed: sawCancelled10000=\${sawCancelled10000} err20001=\${JSON.stringify(err20001)}\`);
          }

          for (let i = 0; i < 2100; i++) {
            w.postMessage({ type: 'cancel', id: 30000 + i });
          }
          w.postMessage({ id: 30000, text: 12345 });
          w.postMessage({ id: 32099, text: 12345 });
          w.postMessage({ id: 39999, text: 12345 });
          const err39999 = await waitForMsg((m) => m && m.id === 39999 && typeof m.error === 'string', 'sentinel #39999');
          const evictedRan = received.some((m) => m && m.id === 30000 && typeof m.error === 'string');
          const newestDropped = !received.some((m) => m && m.id === 32099);
          if (!err39999?.error || !evictedRan || !newestDropped) {
            errs.push(\`bounded 2048 cancel eviction check failed: evictedRan=\${evictedRan} newestDropped=\${newestDropped}\`);
          }

          w.postMessage({ type: 'ping', id: 3 });
          const pong3 = await waitForMsg((m) => m && m.type === 'pong' && m.id === 3, 'pong #3');
          if (!pong3 || pong3.id !== 3) {
            errs.push(\`translate.worker final ping #3 failed: \${JSON.stringify(pong3)}\`);
          }
          if (workerErrors.length > 0) {
            errs.push(\`translate.worker emitted worker.onerror: \${workerErrors.join('; ')}\`);
          }

          const [twMod, promptMod] = await Promise.all([
            import('/workers/translate.worker.js'),
            import('/prompt.js'),
          ]);
          const rev = twMod.resolveLocalModelRevision();
          const sha40 = /^[0-9a-f]{40}$/;
          if (!sha40.test(rev) || rev !== promptMod.LOCAL_MODEL.revision) {
            errs.push(\`resolveLocalModelRevision mismatch: got \${rev}, expected \${promptMod.LOCAL_MODEL.revision}\`);
          }
          const shard = 'onnx/model_q4.onnx_data';
          const mainSet = new Set([\`https://huggingface.co/\${promptMod.LOCAL_MODEL.hf}/resolve/main/\${shard}\`]);
          const pinSet = new Set([\`https://huggingface.co/\${promptMod.LOCAL_MODEL.hf}/resolve/\${rev}/\${shard}\`]);
          if (twMod.isFileCached(mainSet, shard) !== false || twMod.isFileCached(pinSet, shard) !== true) {
            errs.push('isFileCached did not reject /resolve/main or accept pinned revision');
          }
          const handler = twMod.createTranslateWorkerHandler({ postMessage: () => {} });
          for (let i = 0; i < 2600; i++) handler.onMessage({ type: 'cancel', id: i + 1 });
          if (handler.getState().cancelledCount !== 2048) {
            errs.push(\`expected cancelledCount capped at 2048, got \${handler.getState().cancelledCount}\`);
          }

          const resNames = performance.getEntriesByType('resource').map((e) => e.name);
          const unexpectedCdn = resNames.filter((n) => /huggingface\\.co|cdn\\.jsdelivr\\.net|transformers/i.test(n));
          if (unexpectedCdn.length > 0) {
            errs.push(\`translate.worker E2E unexpectedly touched external CDN: \${JSON.stringify(unexpectedCdn)}\`);
          }

          return { errs, cspViolations, consoleErrors };
        } finally {
          if (w) {
            try { w.terminate(); } catch {}
          }
          document.removeEventListener('securitypolicyviolation', onCsp);
          console.error = origConsoleError;
        }
      })()`);

      if (res.errs?.length) failures.push(...res.errs);
      if (res.cspViolations?.length) failures.push(`CSP violations: ${res.cspViolations.join('; ')}`);
      if (res.consoleErrors?.length) failures.push(`console.error calls: ${res.consoleErrors.join('; ')}`);

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `TranslateGemma Web Worker E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('32. cancellable PDF export & unified appLifecycle state transitions (button cancel, Escape cancel -> idle -> clean retry EXPORT_DONE)', async () => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];
      mockTranslate = makeBatchAwareMock((seg) => `[EN] ${String(seg || '').trim()}`);

      try {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await clearIdb();
        await navigateAndWait(
          `${base}/?pdf=/fixtures/glossary-miner.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
          `document.getElementById('docTitle')?.textContent === 'glossary-miner.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 3') && !document.getElementById('btnTranslate').disabled`
        );
        await evalJs(installExportSpy);

        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`, 15000);

        await evalJs(`(() => {
          window.__expStages = [];
          window.__expAborted = false;
          window.__expRelease = null;
          window.__pdfTranslatorDiag.exportHook = ({ stage, signal }) => {
            window.__expStages.push(stage);
            if (stage !== 'prepared') return;
            return new Promise((resolve, reject) => {
              const onAbort = () => {
                window.__expAborted = true;
                const err = new Error('Export cancelled');
                err.name = 'AbortError';
                reject(err);
              };
              if (signal?.aborted) return onAbort();
              signal?.addEventListener('abort', onAbort, { once: true });
              window.__expRelease = () => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
              };
            });
          };
        })()`);

        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__expStages.includes('prepared') && window.__pdfTranslatorDiag?.getLifecycle?.()?.exportOp?.phase === 'running'`, 10000);

        const midExport = await evalJs(`(() => {
          const life = window.__pdfTranslatorDiag.getLifecycle();
          const reader = window.__pdfTranslatorDiag.getReaderState();
          const btnExp = document.getElementById('btnExport');
          const btnCancelAct = document.getElementById('btnCancelActive');
          return {
            exportPhase: life.exportOp.phase,
            exportSeq: life.exportOp.exportSeq,
            pct: life.exportOp.pct,
            readerExporting: reader.exporting,
            btnExportDanger: btnExp.classList.contains('danger'),
            btnExportDisabled: btnExp.disabled,
            btnCancelVisible: !btnCancelAct.hidden,
            translateDisabled: document.getElementById('btnTranslate').disabled,
            srcDisabled: document.getElementById('srcLang').disabled,
            dstDisabled: document.getElementById('dstLang').disabled,
            exportModeDisabled: document.getElementById('exportMode').disabled,
          };
        })()`);
        if (
          midExport.exportPhase !== 'running' ||
          !midExport.readerExporting ||
          midExport.exportSeq < 1 ||
          midExport.pct <= 0 ||
          !midExport.btnExportDanger ||
          midExport.btnExportDisabled ||
          !midExport.btnCancelVisible ||
          !midExport.translateDisabled ||
          !midExport.srcDisabled ||
          !midExport.dstDisabled ||
          !midExport.exportModeDisabled
        ) {
          failures.push(`mid-export unified state/UI lock mismatch: ${JSON.stringify(midExport)}`);
        }

        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__pdfTranslatorDiag?.getLifecycle?.()?.exportOp?.phase === 'idle' && document.getElementById('activityBar')?.hidden === true && !document.getElementById('btnExport').disabled`, 10000);

        const afterCancel1 = await evalJs(`(() => {
          const life = window.__pdfTranslatorDiag.getLifecycle();
          const reader = window.__pdfTranslatorDiag.getReaderState();
          const btnExp = document.getElementById('btnExport');
          return {
            aborted: Boolean(window.__expAborted),
            downloaded: window.__lastExportB64 !== null,
            phase: life.exportOp.phase,
            seq: life.exportOp.exportSeq,
            lastOutcome: life.exportOp.lastOutcome,
            cancelRequested: life.exportOp.cancelRequested,
            readerExporting: reader.exporting,
            status: document.getElementById('status')?.textContent || '',
            btnExportDanger: btnExp.classList.contains('danger'),
            translateDisabled: document.getElementById('btnTranslate').disabled,
            srcDisabled: document.getElementById('srcLang').disabled,
          };
        })()`);
        if (
          !afterCancel1.aborted ||
          afterCancel1.downloaded ||
          afterCancel1.phase !== 'idle' ||
          afterCancel1.lastOutcome !== 'cancelled' ||
          afterCancel1.cancelRequested !== false ||
          afterCancel1.readerExporting !== false ||
          !afterCancel1.status.toLowerCase().includes('cancelled') ||
          afterCancel1.btnExportDanger ||
          afterCancel1.translateDisabled ||
          afterCancel1.srcDisabled
        ) {
          failures.push(`post-button-cancel state mismatch: ${JSON.stringify(afterCancel1)}`);
        }

        await evalJs(`window.__expStages = []; window.__expAborted = false;`);
        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__expStages.includes('prepared') && window.__pdfTranslatorDiag?.getLifecycle?.()?.exportOp?.phase === 'running'`, 10000);
        await evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
        await waitFor(`window.__pdfTranslatorDiag?.getLifecycle?.()?.exportOp?.phase === 'idle' && document.getElementById('activityBar')?.hidden === true && !document.getElementById('btnExport').disabled`, 10000);

        const afterCancel2 = await evalJs(`(() => {
          const life = window.__pdfTranslatorDiag.getLifecycle();
          return {
            aborted: Boolean(window.__expAborted),
            downloaded: window.__lastExportB64 !== null,
            phase: life.exportOp.phase,
            seq: life.exportOp.exportSeq,
            lastOutcome: life.exportOp.lastOutcome,
          };
        })()`);
        if (
          !afterCancel2.aborted ||
          afterCancel2.downloaded ||
          afterCancel2.phase !== 'idle' ||
          afterCancel2.lastOutcome !== 'cancelled' ||
          afterCancel2.seq <= afterCancel1.seq
        ) {
          failures.push(`post-Escape-cancel state mismatch: ${JSON.stringify(afterCancel2)} (prevSeq=${afterCancel1.seq})`);
        }

        await evalJs(`window.__pdfTranslatorDiag.exportHook = null; window.__lastExportB64 = null;`);
        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__lastExportB64 !== null && window.__pdfTranslatorDiag?.getLifecycle?.()?.exportOp?.phase === 'idle' && !document.getElementById('btnExport').disabled`, 15000);

        const afterRetry = await evalJs(`(() => {
          const life = window.__pdfTranslatorDiag.getLifecycle();
          return {
            phase: life.exportOp.phase,
            seq: life.exportOp.exportSeq,
            lastOutcome: life.exportOp.lastOutcome,
            b64Len: window.__lastExportB64 ? window.__lastExportB64.length : 0,
          };
        })()`);
        if (
          afterRetry.phase !== 'idle' ||
          afterRetry.lastOutcome !== 'done' ||
          afterRetry.seq <= afterCancel2.seq ||
          afterRetry.b64Len < 100
        ) {
          failures.push(`retry export after cancel failed: ${JSON.stringify(afterRetry)} (prevSeq=${afterCancel2.seq})`);
        } else {
          const retryBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
          const retryDoc = await PDFDocument.load(retryBytes);
          if (retryDoc.getPageCount() !== 3) {
            failures.push(`retry exported PDF expected 3 pages, got ${retryDoc.getPageCount()}`);
          }
        }
      } finally {
        mockTranslate = defaultMockTranslate;
        await evalJs(`window.__expRelease?.(); if (window.__pdfTranslatorDiag) window.__pdfTranslatorDiag.exportHook = null;`).catch(() => {});
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Cancellable PDF export E2E failures:\n- ${failures.join('\n- ')}`);
    });

    await subtest('33. lazy export.js + pdf-lib cold-start cut, live CDP network audit & browser observability/reflow budgets', async (st) => {
      pageErrors.length = 0;
      apiCalls.length = 0;
      apiDelayMs = 15;
      apiGate = null;
      const failures = [];
      const EXPORT_JS_RE = /\/export\.js(?:\?|$)/i;
      const PDFLIB_JS_RE = /\/vendor\/pdf-lib\.esm\.min\.js(?:\?|$)/i;
      const APP_JS_RE = /\/app\.js(?:\?|$)/i;
      const PDFJS_RE = /\/vendor\/pdf\.js(?:\?|$)/i;
      const STAGE_CEILING_MS = 15000;

      const checkStageBudget = (metrics, stageName, label) => {
        const st = metrics?.stages?.[stageName];
        if (!st || !(st.count >= 1)) {
          failures.push(`${label}: missing recorded stage "${stageName}" (got ${JSON.stringify(st)})`);
          return;
        }
        const vals = [st.totalMs, st.minMs, st.maxMs, st.avgMs, st.p95Ms, st.lastMs];
        if (vals.some((v) => !Number.isFinite(v) || v < 0) || st.totalMs >= STAGE_CEILING_MS || st.maxMs >= STAGE_CEILING_MS) {
          failures.push(`${label}: stage "${stageName}" out of budget (< ${STAGE_CEILING_MS}ms): ${JSON.stringify(st)}`);
        }
      };

      mockTranslate = makeBatchAwareMock((seg) => {
        const s = String(seg || '').trim();
        if (s.length > 48) {
          return `${s} — expanded technical translation clause verifying bounded canvas-estimated font fitting across every line.`;
        }
        return `[EN] ${s}`;
      });

      const complexFx = buildComplexShapedFixture();
      const ttfPath = path.join(userDataDir, 'budget-complex-shaped.ttf');
      fs.writeFileSync(ttfPath, complexFx.ttfBytes);
      const shaperDataJson = JSON.stringify({
        cpEntries: [...complexFx.cpToGid.entries()],
        advWidths: complexFx.advWidths,
      });

      try {
        await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });
        await clearIdb();

        await cdp('Network.enable');
        await cdp('Network.setCacheDisabled', { cacheDisabled: true });
        recordedRequestUrls.length = 0;
        recordAllRequests = true;

        await navigateAndWait(
          `${base}/?pdf=/fixtures/glossary-miner.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
          `document.getElementById('docTitle')?.textContent === 'glossary-miner.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 3') && !document.getElementById('btnTranslate').disabled`
        );
        await evalJs(installExportSpy);
        await evalJs(`(() => {
          window.__e2eCspViolations = [];
          document.addEventListener('securitypolicyviolation', (ev) => {
            window.__e2eCspViolations.push(\`\${ev.violatedDirective}:\${ev.blockedURI || ev.effectiveDirective || ''}\`);
          });
        })()`);

        for (let pageNo = 1; pageNo <= 3; pageNo++) {
          if (pageNo > 1) {
            await evalJs(`document.getElementById('next').click()`);
            await waitFor(
              `document.getElementById('pageInput')?.value === '${pageNo}' && document.getElementById('status')?.textContent.includes('Page ${pageNo} / 3') && !document.getElementById('btnTranslate').disabled`,
              15000
            );
          }
          const alreadyRendered = await evalJs(`document.querySelectorAll('#overlay .blk').length > 0`);
          if (!alreadyRendered) {
            await evalJs(`document.getElementById('btnTranslate').click()`);
            await waitFor(
              `document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`,
              15000
            );
          }
          await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        }

        const preExportCdpUrls = [...recordedRequestUrls];
        const preExportPerf = await evalJs(`({
          resources: performance.getEntriesByType('resource').map((e) => e.name),
          metrics: window.__pdfTranslatorDiag?.getMetrics?.() || null,
        })`);

        if (!preExportCdpUrls.some((u) => APP_JS_RE.test(u)) || !preExportCdpUrls.some((u) => PDFJS_RE.test(u))) {
          failures.push(`CDP network audit did not observe app.js/vendor/pdf.js on cold load: ${JSON.stringify(preExportCdpUrls)}`);
        }
        const preCdpExportLeaks = preExportCdpUrls.filter((u) => EXPORT_JS_RE.test(u) || PDFLIB_JS_RE.test(u));
        if (preCdpExportLeaks.length > 0) {
          failures.push(`cold-start violation: CDP saw export.js/pdf-lib requested before Export click: ${JSON.stringify(preCdpExportLeaks)}`);
        }
        const preResExportLeaks = (preExportPerf.resources || []).filter((u) => EXPORT_JS_RE.test(u) || PDFLIB_JS_RE.test(u));
        if (preResExportLeaks.length > 0) {
          failures.push(`cold-start violation: PerformanceResourceTiming saw export.js/pdf-lib before Export click: ${JSON.stringify(preResExportLeaks)}`);
        }
        if ((preExportPerf.metrics?.counters?.exportModuleLoads || 0) !== 0 || preExportPerf.metrics?.stages?.['export.load']) {
          failures.push(`export.load telemetry fired before Export click: ${JSON.stringify(preExportPerf.metrics)}`);
        }

        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`, 20000);

        const postExportCdpUrls = [...recordedRequestUrls];
        const postExportPerf = await evalJs(`({
          resources: performance.getEntriesByType('resource').map((e) => e.name),
          metrics: window.__pdfTranslatorDiag?.getMetrics?.() || null,
          b64: window.__lastExportB64,
          cspViolations: window.__e2eCspViolations || [],
        })`);

        if (postExportPerf.cspViolations.length > 0) {
          failures.push(`CSP violations during lazy export.js load: ${JSON.stringify(postExportPerf.cspViolations)}`);
        }

        if (!postExportCdpUrls.some((u) => EXPORT_JS_RE.test(u))) {
          failures.push(`clicking Export did not trigger CDP load of export.js: ${JSON.stringify(postExportCdpUrls)}`);
        }
        if (!postExportCdpUrls.some((u) => PDFLIB_JS_RE.test(u))) {
          failures.push(`clicking Export did not trigger CDP load of vendor/pdf-lib.esm.min.js: ${JSON.stringify(postExportCdpUrls)}`);
        }
        if (
          !(postExportPerf.resources || []).some((u) => EXPORT_JS_RE.test(u)) ||
          !(postExportPerf.resources || []).some((u) => PDFLIB_JS_RE.test(u))
        ) {
          failures.push(`PerformanceResourceTiming missing lazy-loaded export.js/pdf-lib after Export click`);
        }

        const expBytes = Buffer.from(postExportPerf.b64 || '', 'base64');
        const expDoc = await PDFDocument.load(expBytes);
        if (expDoc.getPageCount() !== 3) {
          failures.push(`lazy-loaded exported PDF expected 3 pages, got ${expDoc.getPageCount()}`);
        }

        const mpMetrics = postExportPerf.metrics;
        const fitCalls = mpMetrics?.counters?.fitTextCalls || 0;
        const fitChecks = mpMetrics?.counters?.fitTextDomChecks || 0;
        const reflowRatio = fitCalls > 0 ? fitChecks / fitCalls : Infinity;
        if (!(fitCalls > 0) || !(fitChecks > 0) || reflowRatio > 2.0) {
          failures.push(`multi-page fitText reflow budget violated: calls=${fitCalls} checks=${fitChecks} ratio=${reflowRatio}`);
        }
        if ((mpMetrics?.counters?.idbQuotaErrors || 0) !== 0) {
          failures.push(`expected idbQuotaErrors === 0 on multi-page PDF, got ${mpMetrics?.counters?.idbQuotaErrors}`);
        }
        if ((mpMetrics?.counters?.exportModuleLoads || 0) !== 1) {
          failures.push(`expected exportModuleLoads === 1 after first Export, got ${mpMetrics?.counters?.exportModuleLoads}`);
        }
        checkStageBudget(mpMetrics, 'pdf.render', 'multi-page');
        checkStageBudget(mpMetrics, 'layout.cluster', 'multi-page');
        checkStageBudget(mpMetrics, 'export.load', 'multi-page');
        checkStageBudget(mpMetrics, 'export.pdf', 'multi-page');

        recordedRequestUrls.length = 0;
        await evalJs(`window.__lastExportB64 = null`);
        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`, 20000);
        const secondExportLeaks = recordedRequestUrls.filter((u) => EXPORT_JS_RE.test(u) || PDFLIB_JS_RE.test(u));
        const afterSecondLoads = await evalJs(`window.__pdfTranslatorDiag?.getMetrics?.()?.counters?.exportModuleLoads || 0`);
        if (secondExportLeaks.length > 0 || afterSecondLoads !== 1) {
          failures.push(`second Export must reuse memoized export.js module without re-fetching: leaks=${JSON.stringify(secondExportLeaks)} loads=${afterSecondLoads}`);
        }

        mockTranslate = makeBatchAwareMock((seg) => {
          const s = String(seg || '').trim();
          if (s.includes('Bloc arabe')) return complexFx.arabicMixed;
          if (s.includes('Bloc devanagari')) return complexFx.devanagariMatra;
          if (s.includes('Bloc persan')) return complexFx.persianZwnj;
          return complexFx.arabicMixed;
        });

        harfBuzzMockModuleSrc = [
          `const cfg = ${shaperDataJson};`,
          'const cpToGid = new Map(cfg.cpEntries);',
          'const advWidths = cfg.advWidths;',
          'export const Direction = { LTR: 4, RTL: 5 };',
          'export class Blob { constructor(bytes) { this.bytes = bytes; } destroy() {} }',
          'export class Face { constructor(blob) { this.blob = blob; } destroy() {} }',
          'export class Font { constructor(face) { this.face = face; } destroy() {} }',
          'export class Buffer {',
          '  constructor() { this.text = ""; this.dir = 4; this.glyphs = []; }',
          '  addText(t) { this.text += String(t || ""); }',
          '  setDirection(d) { this.dir = d; }',
          '  setScript() {}',
          '  guessSegmentProperties() {}',
          '  getGlyphInfos() { return this.glyphs.map((g) => ({ codepoint: g.gid, cluster: g.cluster })); }',
          '  getGlyphPositions() { return this.glyphs.map((g) => ({ xAdvance: g.xAdvance, yAdvance: 0, xOffset: 0, yOffset: 0 })); }',
          '  destroy() {}',
          '}',
          'export function shape(_font, buf) {',
          '  const s = buf.text;',
          '  const out = [];',
          '  for (let pos = 0; pos < s.length;) {',
          '    const cp = s.codePointAt(pos);',
          '    const step = cp > 0xFFFF ? 2 : 1;',
          '    const gid = (cp === 0x200C || cp === 0x200D) ? 0 : (cpToGid.get(cp) || 1);',
          '    out.push({ gid, cluster: pos, xAdvance: (cp === 0x200C || cp === 0x200D) ? 0 : (advWidths[gid] || 600) });',
          '    pos += step;',
          '  }',
          '  buf.glyphs = buf.dir === 5 ? out.reverse() : out;',
          '}',
        ].join('\n');

        recordedRequestUrls.length = 0;
        await navigateAndWait(
          `${base}/?pdf=/fixtures/complex-vector.pdf&source=fr&target=ar&api=${encodeURIComponent(base + '/mock/v1')}&model=mock`,
          `document.getElementById('docTitle')?.textContent === 'complex-vector.pdf' && document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`
        );
        await evalJs(installExportSpy);

        await evalJs(`document.getElementById('btnSettings').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
        const docNode33 = await cdp('DOM.getDocument');
        const fontInput33 = await cdp('DOM.querySelector', { nodeId: docNode33.root.nodeId, selector: '#exportFontFile' });
        assert.ok(fontInput33.nodeId > 0, '#exportFontFile input must exist');
        await cdp('DOM.setFileInputFiles', { nodeId: fontInput33.nodeId, files: [ttfPath] });
        await waitFor(`(document.getElementById('exportScriptNote')?.textContent || '').toLowerCase().includes('using selectable vector font')`, 10000);
        await evalJs(`document.getElementById('btnCloseDrawer').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);

        await evalJs(`document.getElementById('btnTranslate').click()`);
        await waitFor(
          `document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled && !document.getElementById('btnExport').disabled`,
          15000
        );
        await evalJs(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))`);

        const preComplexLeaks = recordedRequestUrls.filter((u) => EXPORT_JS_RE.test(u) || PDFLIB_JS_RE.test(u));
        if (preComplexLeaks.length > 0) {
          failures.push(`complex-script flow requested export.js/pdf-lib before Export click: ${JSON.stringify(preComplexLeaks)}`);
        }

        await evalJs(`document.getElementById('btnExport').click()`);
        await waitFor(`window.__lastExportB64 !== null && !document.getElementById('btnExport').disabled`, 25000);

        await evalJs(`document.getElementById('btnSettings').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === false`, 5000);
        await evalJs(`document.getElementById('btnClearExportFont').click()`);
        await waitFor(`(window.__pdfTranslatorDiag?.getMetrics?.()?.gauges?.harfbuzzActiveFonts ?? -1) === 0`, 5000);
        await evalJs(`document.getElementById('btnCloseDrawer').click()`);
        await waitFor(`document.getElementById('drawer')?.hidden === true`, 5000);

        const hbMetrics = await evalJs(`window.__pdfTranslatorDiag?.getMetrics?.() || null`);
        const hbFitCalls = hbMetrics?.counters?.fitTextCalls || 0;
        const hbFitChecks = hbMetrics?.counters?.fitTextDomChecks || 0;
        if (!(hbFitCalls > 0) || hbFitChecks / hbFitCalls > 2.0) {
          failures.push(`complex-script fitText reflow budget violated: calls=${hbFitCalls} checks=${hbFitChecks}`);
        }
        if ((hbMetrics?.counters?.idbQuotaErrors || 0) !== 0) {
          failures.push(`complex-script idbQuotaErrors !== 0: ${hbMetrics?.counters?.idbQuotaErrors}`);
        }
        if (hbMetrics?.gauges?.harfbuzzActiveFonts !== 0) {
          failures.push(`expected harfbuzzActiveFonts === 0 after clear, got ${hbMetrics?.gauges?.harfbuzzActiveFonts}`);
        }
        if (!(hbMetrics?.counters?.harfbuzzDestroyedBuffers > 0)) {
          failures.push(`expected harfbuzzDestroyedBuffers > 0 after HarfBuzz export, got ${hbMetrics?.counters?.harfbuzzDestroyedBuffers}`);
        }
        checkStageBudget(hbMetrics, 'pdf.render', 'complex-script');
        checkStageBudget(hbMetrics, 'layout.cluster', 'complex-script');
        checkStageBudget(hbMetrics, 'export.load', 'complex-script');
        checkStageBudget(hbMetrics, 'export.pdf', 'complex-script');
        checkStageBudget(hbMetrics, 'export.harfbuzz', 'complex-script');

        st.diagnostic(
          `lazy-export CDP proof: preExportLeaks=0, postExportLoaded=export.js+pdf-lib, memoizedSecondExportLeaks=0 | ` +
          `multi-page reflow: fitTextCalls=${fitCalls}, fitTextDomChecks=${fitChecks}, ratio=${reflowRatio.toFixed(3)}<=2.0 | ` +
          `stages(ms): pdf.render=${mpMetrics.stages['pdf.render'].totalMs.toFixed(1)}, layout.cluster=${mpMetrics.stages['layout.cluster'].totalMs.toFixed(1)}, export.load=${mpMetrics.stages['export.load'].totalMs.toFixed(1)}, export.pdf=${mpMetrics.stages['export.pdf'].totalMs.toFixed(1)} | ` +
          `harfbuzz: destroyedBuffers=${hbMetrics.counters.harfbuzzDestroyedBuffers}, activeFontsAfterClear=${hbMetrics.gauges.harfbuzzActiveFonts}, idbQuotaErrors=${mpMetrics.counters.idbQuotaErrors || 0}`
        );
      } finally {
        recordAllRequests = false;
        recordedRequestUrls.length = 0;
        harfBuzzMockModuleSrc = null;
        mockTranslate = defaultMockTranslate;
        await cdp('Network.setCacheDisabled', { cacheDisabled: false }).catch(() => {});
        await cdp('Network.disable').catch(() => {});
      }

      assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
      assert.deepEqual(failures, [], `Lazy-export & browser perf budget E2E failures:\n- ${failures.join('\n- ')}`);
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
