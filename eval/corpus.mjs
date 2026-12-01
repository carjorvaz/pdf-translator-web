// Deterministic fixtures, synthetic image/PDF builders, virtual clock, and PDF operator inspector
// for eval/scoreboard.mjs. Pure Node.js ESM with zero npm dependencies.
import { inflateSync, deflateSync } from 'node:zlib';
import {
  PDFDocument, StandardFonts, rgb,
  PDFName, PDFArray, PDFDict, PDFRawStream,
} from '../vendor/pdf-lib.esm.min.js';

// Deterministic Mulberry32 PRNG (never uses Math.random).
export function createRng(seed = 0x5eed1234) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministic virtual-clock scheduler for concurrency evals (0 real timer jitter, <1ms runtime).
export class VirtualClock {
  constructor() {
    this.now = 0;
    this.seq = 0;
    this.queue = [];
    this.pumping = false;
  }

  delay(ticks, value = undefined) {
    return new Promise((resolve, reject) => {
      this.queue.push({
        at: this.now + Math.max(0, ticks),
        seq: this.seq++,
        resolve: () => resolve(value),
        reject,
        cancelled: false,
      });
      this._schedulePump();
    });
  }

  delayAbortable(ticks, signal) {
    if (signal?.aborted) {
      const err = new Error('Aborted');
      err.name = 'AbortError';
      return Promise.reject(err);
    }
    return new Promise((resolve, reject) => {
      const entry = {
        at: this.now + Math.max(0, ticks),
        seq: this.seq++,
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        cancelled: false,
      };
      const onAbort = () => {
        entry.cancelled = true;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      };
      const cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.queue.push(entry);
      this._schedulePump();
    });
  }

  _schedulePump() {
    if (this.pumping) return;
    this.pumping = true;
    // Drain full microtask queue before advancing virtual time so all ready workers enqueue first.
    setImmediate(() => this._pump());
  }

  _pump() {
    this.queue = this.queue.filter((e) => !e.cancelled);
    if (!this.queue.length) {
      this.pumping = false;
      return;
    }
    this.queue.sort((a, b) => a.at - b.at || a.seq - b.seq);
    const nextTime = this.queue[0].at;
    this.now = Math.max(this.now, nextTime);
    const ready = [];
    while (this.queue.length && this.queue[0].at <= this.now) {
      ready.push(this.queue.shift());
    }
    for (const e of ready) {
      if (!e.cancelled) e.resolve();
    }
    // Drain full microtask chains (including async throws -> caller catch -> AbortSignal.abort)
    // before advancing virtual time to the next event.
    setImmediate(() => this._pump());
  }
}

// --- Viewport helpers for layout.js ---

export function topLeftViewport(w, h, scale = 1) {
  return { width: w * scale, height: h * scale, scale, transform: [scale, 0, 0, -scale, 0, h * scale] };
}

// Viewport for a PDF page with /Rotate 90 where raw PDF text has upright orientation after rotation.
// Maps PDF (x_pdf, y_pdf) -> viewport (y_pdf, x_pdf) so rotated-page upright text has tx[0] > 0, tx[1] = 0.
export function rotated90Viewport(rawW, rawH) {
  // Viewport displays rawH wide x rawW tall; transform rotates 90 deg CCW from PDF bottom-left.
  return {
    width: rawH,
    height: rawW,
    scale: 1,
    transform: [0, -1, 1, 0, 0, rawW],
  };
}

// --- Synthetic RGBA patch builders for background.js ---

export function makeSolidRgba(w, h, [r, g, b]) {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    buf[i * 4] = r;
    buf[i * 4 + 1] = g;
    buf[i * 4 + 2] = b;
    buf[i * 4 + 3] = 255;
  }
  return buf;
}

export function paintRect(buf, imgW, imgH, { x, y, w, h }, [r, g, b]) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(imgW, Math.ceil(x + w));
  const y1 = Math.min(imgH, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const i = (py * imgW + px) * 4;
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = 255;
    }
  }
}

export function paintStripes(buf, imgW, imgH, { x, y, w, h }, [r, g, b], period = 4, stroke = 1) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(imgW, Math.ceil(x + w));
  const y1 = Math.min(imgH, Math.ceil(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      if ((px - x0) % period < stroke) {
        const i = (py * imgW + px) * 4;
        buf[i] = r;
        buf[i + 1] = g;
        buf[i + 2] = b;
        buf[i + 3] = 255;
      }
    }
  }
}

export function paintBorder(buf, imgW, imgH, { x, y, w, h }, thickness, [r, g, b]) {
  paintRect(buf, imgW, imgH, { x, y, w, h: thickness }, [r, g, b]);
  paintRect(buf, imgW, imgH, { x, y: y + h - thickness, w, h: thickness }, [r, g, b]);
  paintRect(buf, imgW, imgH, { x, y, w: thickness, h }, [r, g, b]);
  paintRect(buf, imgW, imgH, { x: x + w - thickness, y, w: thickness, h }, [r, g, b]);
}

export function paintVerticalGradient(buf, imgW, imgH, topRgb, botRgb) {
  for (let py = 0; py < imgH; py++) {
    const t = imgH > 1 ? py / (imgH - 1) : 0;
    const r = Math.round(topRgb[0] + (botRgb[0] - topRgb[0]) * t);
    const g = Math.round(topRgb[1] + (botRgb[1] - topRgb[1]) * t);
    const b = Math.round(topRgb[2] + (botRgb[2] - topRgb[2]) * t);
    for (let px = 0; px < imgW; px++) {
      const i = (py * imgW + px) * 4;
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = 255;
    }
  }
}

export function paintHorizontalGradient(buf, imgW, imgH, leftRgb, rightRgb) {
  for (let px = 0; px < imgW; px++) {
    const t = imgW > 1 ? px / (imgW - 1) : 0;
    const r = Math.round(leftRgb[0] + (rightRgb[0] - leftRgb[0]) * t);
    const g = Math.round(leftRgb[1] + (rightRgb[1] - leftRgb[1]) * t);
    const b = Math.round(leftRgb[2] + (rightRgb[2] - leftRgb[2]) * t);
    for (let py = 0; py < imgH; py++) {
      const i = (py * imgW + px) * 4;
      buf[i] = r;
      buf[i + 1] = g;
      buf[i + 2] = b;
      buf[i + 3] = 255;
    }
  }
}

// Overlay deterministic paper grain + verso bleed-through speckle patches on top of an existing RGBA buffer.
export function paintBleedThroughNoise(buf, imgW, imgH, {
  grain = 6,
  coverage = 0.09,
  spotW = 3,
  spotH = 2,
  spotDarken = 42,
  seed = 505,
} = {}) {
  const rng = createRng(seed);
  if (grain > 0) {
    for (let i = 0; i < imgW * imgH; i++) {
      const d = Math.round((rng() * 2 - 1) * grain);
      const off = i * 4;
      buf[off] = Math.max(0, Math.min(255, buf[off] + d));
      buf[off + 1] = Math.max(0, Math.min(255, buf[off + 1] + d));
      buf[off + 2] = Math.max(0, Math.min(255, buf[off + 2] + d));
      buf[off + 3] = 255;
    }
  }
  const marked = new Uint8Array(imgW * imgH);
  const spotArea = Math.max(1, spotW * spotH);
  const spotCount = Math.max(0, Math.round((imgW * imgH * coverage) / spotArea));
  for (let s = 0; s < spotCount; s++) {
    const sx = Math.floor(rng() * Math.max(1, imgW - spotW + 1));
    const sy = Math.floor(rng() * Math.max(1, imgH - spotH + 1));
    const delta = Math.round(spotDarken * (0.8 + rng() * 0.4));
    for (let dy = 0; dy < spotH; dy++) {
      const py = sy + dy;
      if (py >= imgH) continue;
      for (let dx = 0; dx < spotW; dx++) {
        const px = sx + dx;
        if (px >= imgW) continue;
        const idx = py * imgW + px;
        if (marked[idx]) continue;
        marked[idx] = 1;
        const off = idx * 4;
        buf[off] = Math.max(0, buf[off] - delta);
        buf[off + 1] = Math.max(0, buf[off + 1] - delta);
        buf[off + 2] = Math.max(0, buf[off + 2] - delta);
      }
    }
  }
}

export function rgbMae(a, b) {
  return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3;
}

export function sampleTrueLocalBg(cleanBuf, imgW, imgH, boxPx) {
  const x0 = Math.max(0, Math.floor(boxPx.x));
  const y0 = Math.max(0, Math.floor(boxPx.y));
  const x1 = Math.min(imgW, Math.ceil(boxPx.x + boxPx.w));
  const y1 = Math.min(imgH, Math.ceil(boxPx.y + boxPx.h));
  const rs = [], gs = [], bs = [];
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      const off = (py * imgW + px) * 4;
      rs.push(cleanBuf[off]);
      gs.push(cleanBuf[off + 1]);
      bs.push(cleanBuf[off + 2]);
    }
  }
  if (!rs.length) return [252, 251, 248];
  rs.sort((a, b) => a - b);
  gs.sort((a, b) => a - b);
  bs.sort((a, b) => a - b);
  const mid = rs.length >> 1;
  return [rs[mid], gs[mid], bs[mid]];
}

export function paintScanNoise(buf, imgW, imgH, baseRgb, amplitude = 12, dustRate = 0.02, seed = 42) {
  const rng = createRng(seed);
  for (let i = 0; i < imgW * imgH; i++) {
    const isDust = rng() < dustRate;
    const delta = isDust ? -110 : Math.round((rng() * 2 - 1) * amplitude);
    buf[i * 4] = Math.max(0, Math.min(255, baseRgb[0] + delta));
    buf[i * 4 + 1] = Math.max(0, Math.min(255, baseRgb[1] + delta));
    buf[i * 4 + 2] = Math.max(0, Math.min(255, baseRgb[2] + delta));
    buf[i * 4 + 3] = 255;
  }
}

export function paintCheckerboard(buf, imgW, imgH, c1, c2, cell = 2) {
  for (let py = 0; py < imgH; py++) {
    for (let px = 0; px < imgW; px++) {
      const c = ((Math.floor(px / cell) + Math.floor(py / cell)) % 2 === 0) ? c1 : c2;
      const i = (py * imgW + px) * 4;
      buf[i] = c[0];
      buf[i + 1] = c[1];
      buf[i + 2] = c[2];
      buf[i + 3] = 255;
    }
  }
}

export function channelMaxDiff(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

// --- Synthetic PDF builders & content stream inspector for export.js ---

// Valid minimal 1x1 white baseline JPEG (standard JFIF, verified with pdf-lib embedJpg).
export const MINIMAL_1X1_JPEG = Uint8Array.from(Buffer.from(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
  'base64'
));

// Deterministic IEEE 802.3 CRC-32 table for valid PNG chunks.
const CRC32_TABLE = (() => {
  const tbl = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    tbl[n] = c >>> 0;
  }
  return tbl;
})();

function crc32Bytes(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Bytes(crcInput), 0);
  return Buffer.concat([lenBuf, crcInput, crcBuf]);
}

// Programmatic valid RGBA PNG generator (pure Node zlib.deflateSync, zero external deps).
export function makeSolidPng(width = 4, height = 4, rgba = [240, 240, 240, 255]) {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const [r, g, b, a = 255] = rgba;
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = 1 + w * 4;
  const raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter type None
    for (let x = 0; x < w; x++) {
      const px = rowOff + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  const idat = deflateSync(raw);

  const out = Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
}

export async function buildVariedGeometryPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);

  // Page 1: US Letter portrait (612 x 792)
  const p1 = doc.addPage([612, 792]);
  p1.drawText('Page 1 US Letter portrait source text', { x: 54, y: 720, size: 12, font, color: rgb(0, 0, 0) });

  // Page 2: A4 portrait (595 x 842)
  const p2 = doc.addPage([595, 842]);
  p2.drawText('Page 2 A4 portrait source text', { x: 50, y: 770, size: 12, font, color: rgb(0, 0, 0) });

  // Page 3: US Letter landscape (792 x 612)
  const p3 = doc.addPage([792, 612]);
  p3.drawText('Page 3 landscape source text', { x: 60, y: 540, size: 12, font, color: rgb(0, 0, 0) });

  // Page 4: Compact trade book trim (432 x 648) with inset CropBox
  const p4 = doc.addPage([432, 648]);
  p4.setCropBox(18, 18, 396, 612);
  p4.drawText('Page 4 compact cropbox text', { x: 40, y: 580, size: 11, font, color: rgb(0, 0, 0) });

  const bytes = await doc.save();

  const pageMap = new Map([
    [1, [
      {
        id: 1, kind: 'label', box: { x: 54, y: 40, w: 220, h: 26 }, size: 13, align: 'center',
        bold: true, tr: 'CHAPTER ONE — OVERVIEW',
        bg: { bg: [32, 34, 38], fg: [250, 250, 248], confident: true, splitBg: { top: [156, 159, 161], bottom: [255, 255, 255], seamRatio: 0.35 } },
      },
      {
        id: 2, kind: 'prose', tier: 0, box: { x: 54, y: 90, w: 490, h: 64 }, size: 11, lineHeight: 1.28,
        align: 'justify', indent: 18, family: 'serif',
        tr: 'Progressive training requires steady adaptation across weekly sessions while maintaining strict posture and balanced recovery between sets.',
        bg: { bg: [252, 250, 246], fg: [24, 24, 26], confident: true },
      },
      {
        id: 3, kind: 'prose', tier: 0, box: { x: 54, y: 180, w: 490, h: 48 }, size: 11, lineHeight: 1.28,
        align: 'right', family: 'mono', bold: true,
        tr: 'Protocol A-12: 4 sets x 10 reps (90s rest)',
        bg: { bg: [244, 244, 240], fg: [22, 22, 24], confident: true },
      },
    ]],
    [2, [
      {
        id: 1, kind: 'prose', tier: 0, box: { x: 50, y: 70, w: 480, h: 72 }, size: 11, lineHeight: 1.25,
        align: 'left', family: 'sans', italic: true,
        tr: 'Café naïve — “quoted” résumé with em-dash and 10€ pricing on A4 portrait geometry.',
        bg: { bg: [255, 255, 255], fg: [28, 36, 62], confident: true },
      },
    ]],
    [3, [
      {
        id: 1, kind: 'prose', tier: 0, box: { x: 60, y: 65, w: 660, h: 60 }, size: 12, lineHeight: 1.26,
        align: 'center', family: 'serif', bold: true, italic: true,
        tr: 'Wide landscape diagram summary spanning the upper banner of a 792x612 spread page.',
        bg: { bg: [248, 245, 236], fg: [30, 26, 22], confident: true },
      },
    ]],
    [4, [
      {
        id: 1, kind: 'prose', tier: 0, box: { x: 24, y: 40, w: 340, h: 52 }, size: 10.5, lineHeight: 1.25,
        align: 'left', family: 'serif',
        tr: 'Compact page with non-zero CropBox origin stays aligned inside visible bounds.',
        bg: { bg: [250, 248, 244], fg: [22, 22, 24], confident: true },
      },
    ]],
  ]);

  return {
    bytes,
    pageMap,
    expectedSizes: [
      { width: 612, height: 792 },
      { width: 595, height: 842 },
      { width: 792, height: 612 },
      { width: 432, height: 648 },
    ],
  };
}

export async function buildDenseMultiPagePdf(pageCount = 30) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.TimesRoman);
  const pageMap = new Map();

  for (let n = 1; n <= pageCount; n++) {
    const isLetter = n % 2 === 1;
    const w = isLetter ? 612 : 595;
    const h = isLetter ? 792 : 842;
    const page = doc.addPage([w, h]);
    page.drawText(`Source page ${n} header and body content`, { x: 54, y: h - 60, size: 11, font, color: rgb(0, 0, 0) });

    const blocks = [
      {
        id: 0, kind: 'label', box: { x: 54, y: 36, w: 180, h: 20 }, size: 11, align: 'center',
        tr: `SECTION ${n}`, bg: { bg: [28, 30, 34], fg: [250, 250, 248], confident: true },
      },
    ];
    for (let k = 1; k <= 7; k++) {
      blocks.push({
        id: k,
        kind: 'prose',
        tier: 0,
        box: { x: 54, y: 74 + (k - 1) * 92, w: w - 108, h: 76 },
        size: 10.5,
        lineHeight: 1.26,
        align: k % 2 === 0 ? 'justify' : 'left',
        family: 'serif',
        tr: `Page ${n}, paragraph ${k}: Maintain consistent tempo, breathe steadily during exertion, and verify clean non-destructive typography across dense multi-page exports.`,
        bg: { bg: [252, 251, 248], fg: [22, 22, 24], confident: true },
      });
    }
    pageMap.set(n, blocks);
  }

  const bytes = await doc.save();
  return { bytes, pageMap };
}

// Inspect real PDF page content streams (decompressing Flate streams) to verify rendered operators.
export async function extractPdfPageOps(pdfBytes, pageIndex = 0) {
  const doc = await PDFDocument.load(pdfBytes);
  const page = doc.getPage(pageIndex);
  const contents = page.node.Contents();
  if (!contents) {
    return {
      raw: '', fillCount: 0, fontSizes: [], textOps: 0,
      doOps: 0, doNames: [], imageXObjectCount: 0, imageDoOps: 0,
    };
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

  // Count filled rectangle/path operators (`h\nf` or `re\nf` or standalone `f` / `f*` fill ops)
  const fillMatches = raw.match(/(?:^|\s)(?:h\s+f\*?|re\s+f\*?)(?=\s|$)/gm) || [];
  // Extract Tf font sizes: `/FontName <size> Tf`
  const fontSizes = [];
  for (const m of raw.matchAll(/\/\S+\s+([0-9]+(?:\.[0-9]+)?)\s+Tf\b/g)) {
    fontSizes.push(Number(m[1]));
  }
  // Count Tj / TJ text draw operators
  const textOps = (raw.match(/(?:>|\]|\))\s*T[jJ]\b/g) || []).length;

  // Extract XObject Do invocations and distinguish Image XObjects (/Subtype /Image) from Form XObjects.
  const doNames = [];
  for (const m of raw.matchAll(/\/([^\s/[\]()<>]+)\s+Do\b/g)) {
    doNames.push(m[1]);
  }
  const doOps = doNames.length;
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

  return { raw, fillCount: fillMatches.length, fontSizes, textOps, doOps, doNames, imageXObjectCount, imageDoOps };
}

// --- PDF operator-list fixtures for layout.js detectFullPageImage ---

// Default pdfjs-dist OPS codes (verified against vendor/pdf.js).
export const DEFAULT_PDF_OPS = Object.freeze({
  save: 10,
  restore: 11,
  transform: 12,
  paintImageMaskXObject: 83,
  paintImageXObject: 85,
  paintInlineImageXObject: 86,
  paintImageXObjectRepeat: 88,
});

export function buildOpList(ops) {
  const fnArray = [];
  const argsArray = [];
  for (const [fn, args = []] of ops) {
    fnArray.push(fn);
    argsArray.push(args);
  }
  return { fnArray, argsArray };
}

// Deterministic PDF operator-list suite exercising nested save/restore CTM stacks,
// rotations, alternative image paint ops, multi-figure layouts & threshold boundaries.
export function makeFullPageImageOpLists(pageW = 612, pageH = 792, OPS = DEFAULT_PDF_OPS) {
  const {
    save, restore, transform,
    paintImageXObject, paintInlineImageXObject, paintImageMaskXObject, paintImageXObjectRepeat,
  } = OPS;

  return {
    // 100% scaled full-page scan
    fullScaled: buildOpList([
      [save],
      [transform, [pageW, 0, 0, pageH, 0, 0]],
      [paintImageXObject, ['img_full', pageW, pageH]],
      [restore],
    ]),
    // Nested CTM composition: 2x2 outer * (280x360) inner => 560x720 (~83.2% of US Letter)
    nestedComposed: buildOpList([
      [save],
      [transform, [2, 0, 0, 2, 12, 18]],
      [save],
      [transform, [pageW * 0.46, 0, 0, pageH * 0.45, 0, 0]],
      [paintImageXObject, ['img_nested']],
      [restore],
      [restore],
    ]),
    // 90-degree rotated full-page scan: [0, pageH, -pageW, 0, pageW, 0] -> |det| = 100%
    rotated90: buildOpList([
      [save],
      [transform, [0, pageH, -pageW, 0, pageW, 0]],
      [paintImageXObject, ['img_rot90']],
      [restore],
    ]),
    // Composed 270-degree rotation + scale painted via inline image op (~80.2% area)
    rotated270Inline: buildOpList([
      [save],
      [transform, [0, -1, 1, 0, 0, pageH]],
      [transform, [pageH * 0.9, 0, 0, pageW * 0.89, 20, 20]],
      [paintInlineImageXObject, [{ width: 100, height: 100 }]],
      [restore],
    ]),
    // Image mask covering ~67.2% (>= 65%)
    maskFull: buildOpList([
      [save],
      [transform, [pageW * 0.82, 0, 0, pageH * 0.82, 50, 60]],
      [paintImageMaskXObject, ['img_mask']],
      [restore],
    ]),
    // Repeated image XObject covering ~67.2% (>= 65%)
    repeatFull: buildOpList([
      [save],
      [transform, [pageW * 0.82, 0, 0, pageH * 0.82, 0, 0]],
      [paintImageXObjectRepeat, ['img_repeat', 1, 1]],
      [restore],
    ]),
    // Nested parent CTM preserved after inner save/restore: inner 3.2% logo, then outer 81% scan
    nestedParentPreserved: buildOpList([
      [save],
      [transform, [pageW * 0.9, 0, 0, pageH * 0.9, 10, 10]],
      [save],
      [transform, [0.2, 0, 0, 0.2, 0, 0]],
      [paintImageXObject, ['img_small_inner']],
      [restore],
      [paintImageXObject, ['img_full_outer']],
      [restore],
    ]),
    // Just above 65% threshold: 0.82 * 0.81 = 66.42%
    justAboveThreshold: buildOpList([
      [save],
      [transform, [pageW * 0.82, 0, 0, pageH * 0.81, 0, 0]],
      [paintImageXObject, ['img_66pct']],
      [restore],
    ]),
    // Just below 65% threshold: 0.80 * 0.80 = 64.0%
    justBelowThreshold: buildOpList([
      [save],
      [transform, [pageW * 0.8, 0, 0, pageH * 0.8, 0, 0]],
      [paintImageXObject, ['img_64pct']],
      [restore],
    ]),
    // Small 20% figure logo
    smallLogo20Pct: buildOpList([
      [save],
      [transform, [pageW * 0.5, 0, 0, pageH * 0.4, 40, 400]],
      [paintImageXObject, ['img_logo']],
      [restore],
    ]),
    // Four 22% quadrant figures (sum = 88%, but NO single image >= 65%)
    fourQuadrants: buildOpList([
      [save], [transform, [pageW * 0.48, 0, 0, pageH * 0.46, 10, 10]], [paintImageXObject, ['q1']], [restore],
      [save], [transform, [pageW * 0.48, 0, 0, pageH * 0.46, pageW * 0.5, 10]], [paintImageXObject, ['q2']], [restore],
      [save], [transform, [pageW * 0.48, 0, 0, pageH * 0.46, 10, pageH * 0.5]], [paintImageXObject, ['q3']], [restore],
      [save], [transform, [pageW * 0.48, 0, 0, pageH * 0.46, pageW * 0.5, pageH * 0.5]], [paintImageXObject, ['q4']], [restore],
    ]),
    // Large outer transform popped before painting a 9% thumbnail
    restoredLargeThenSmall: buildOpList([
      [save],
      [transform, [pageW, 0, 0, pageH, 0, 0]],
      [restore],
      [save],
      [transform, [pageW * 0.3, 0, 0, pageH * 0.3, 12, 12]],
      [paintImageXObject, ['img_thumb']],
      [restore],
    ]),
    // Nested inner 2x2 scale popped before painting under 0.5x0.5 parent -> 25% (< 65%)
    nestedInnerRestore: buildOpList([
      [save],
      [transform, [pageW * 0.5, 0, 0, pageH * 0.5, 0, 0]],
      [save],
      [transform, [2, 0, 0, 2, 0, 0]],
      [restore],
      [paintImageXObject, ['img_quarter']],
      [restore],
    ]),
    // Large transform with zero image paint operations
    textOnlyLargeTransform: buildOpList([
      [save],
      [transform, [pageW, 0, 0, pageH, 0, 0]],
      [restore],
    ]),
    // Extra unmatched restores before a valid 81% full-page scan
    unmatchedRestoreThenFull: buildOpList([
      [restore],
      [restore],
      [save],
      [transform, [pageW * 0.9, 0, 0, pageH * 0.9, 10, 10]],
      [paintImageXObject, ['img_after_restore']],
      [restore],
    ]),
    // Extra unmatched restores before a tiny 2% icon
    unmatchedRestoreThenSmall: buildOpList([
      [restore],
      [restore],
      [transform, [pageW * 0.14, 0, 0, pageH * 0.14, 10, 10]],
      [paintImageXObject, ['img_tiny']],
    ]),
  };
}

// --- Phase 5 Real-World Ugly PDF Archetype Fixtures (layout.js) ---

// 3x4 digital table with narrow aligned column gaps (14pt, 16pt, 18pt) and compact 18pt row pitch.
export function makeTable3x4Fixture() {
  const viewport = topLeftViewport(612, 792);
  const rows = [
    ['Metric Name', 'North Zone', 'South Zone', 'West Zone'],
    ['Throughput', 'Fast 42ms', 'Steady 51ms', 'Peak 38ms'],
    ['Reliability', 'High 99pct', 'Stable 98pct', 'Solid 99pct'],
  ];
  const colStarts = [60, 170, 282, 396]; // cell width 96pt -> exact gaps 14pt, 16pt, 18pt
  const rowBaselines = [656, 638, 620];  // 18pt row pitch on 10.5pt text
  const items = [
    { str: 'Table 1: Quarterly Regional Metrics', width: 280, fontName: 'Helvetica-Bold', transform: [13, 0, 0, 13, 60, 700] },
  ];
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      items.push({
        str: rows[r][c],
        width: 96,
        fontName: r === 0 ? 'Helvetica-Bold' : 'Helvetica',
        transform: [10.5, 0, 0, 10.5, colStarts[c], rowBaselines[r]],
      });
    }
  }
  return {
    viewport,
    textContent: { items },
    title: 'Table 1: Quarterly Regional Metrics',
    rows,
    expectedCells: rows.flat(),
  };
}

// Dense small-font footnotes (8.0pt and 8.5pt) tightly positioned below an 11pt body column (<= 1.6x line height).
export function makeDenseFootnoteFixture() {
  const viewport = topLeftViewport(612, 792);
  const bodyLines = [
    'The experimental protocol isolates thermal drift across every sensor channel',
    'while maintaining constant voltage regulation throughout the calibration run',
    'so that baseline noise remains stationary over repeated measurement intervals',
    'under the standard laboratory conditions documented in the primary monograph.',
  ];
  const makeBodyItems = () => bodyLines.map((str, i) => ({
    str,
    width: 450,
    fontName: 'Times-Roman',
    transform: [11, 0, 0, 11, 60, 660 - i * 15],
  }));

  const tight8pt = {
    viewport,
    bodyNeedle: 'experimental protocol',
    footnoteNeedle: 'Henderson and Alvarez',
    textContent: {
      items: [
        ...makeBodyItems(),
        { str: '1. See Henderson and Alvarez (2019), Section 4.2, for the complete thermal', width: 340, fontName: 'Times-Roman', transform: [8, 0, 0, 8, 60, 599] },
        { str: 'error derivation and archival calibration tables referenced throughout this study.', width: 340, fontName: 'Times-Roman', transform: [8, 0, 0, 8, 60, 588] },
      ],
    },
  };

  const tight85pt = {
    viewport,
    bodyNeedle: 'experimental protocol',
    footnoteNeedle: 'revised European edition',
    textContent: {
      items: [
        ...makeBodyItems(),
        { str: '1. Compare the revised European edition published in Geneva, which corrects', width: 350, fontName: 'Times-Roman', transform: [8.5, 0, 0, 8.5, 60, 599] },
        { str: 'several minor typographical omissions found in the earlier first printing.', width: 340, fontName: 'Times-Roman', transform: [8.5, 0, 0, 8.5, 60, 587] },
      ],
    },
  };

  return { viewport, tight8pt, tight85pt };
}

// Classic 2-line and 3-line ornamental drop-caps positioned immediately left of indented opening lines.
export function makeDropCapFixture() {
  const viewport = topLeftViewport(612, 792);
  const twoLine = {
    viewport,
    expectedPrefix: 'The quick brown fox',
    textContent: {
      items: [
        { str: 'T', width: 22, fontName: 'Times-Bold', transform: [28, 0, 0, 28, 60, 668] },
        { str: 'he quick brown fox demonstrates how classical book', width: 344, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 86, 684] },
        { str: 'typography sets an ornamental initial capital letter', width: 344, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 86, 669] },
        { str: 'spanning two indented lines before wrapping cleanly back to', width: 370, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 654] },
        { str: 'the full column margin without leaving an orphan fragment.', width: 370, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 639] },
      ],
    },
  };

  const threeLine = {
    viewport,
    expectedPrefix: 'Les systèmes distribués',
    textContent: {
      items: [
        { str: 'L', width: 24, fontName: 'Times-Bold', transform: [38, 0, 0, 38, 60, 658] },
        { str: 'es systèmes distribués modernes assurent une', width: 340, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 90, 684] },
        { str: 'tolérance aux pannes remarquable ainsi qu’une', width: 340, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 90, 669] },
        { str: 'latence prévisible sous forte charge soutenue', width: 340, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 90, 654] },
        { str: 'dans les grands centres de données contemporains.', width: 370, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 639] },
      ],
    },
  };

  return { viewport, twoLine, threeLine };
}

function rotateOcrBox(text, ux0, uy0, ux1, uy1, angleDeg, cx, cy, score = 0.98) {
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const rot = (x, y) => [
    +(cx + (x - cx) * cos - (y - cy) * sin).toFixed(2),
    +(cy + (x - cx) * sin + (y - cy) * cos).toFixed(2),
  ];
  const poly = [rot(ux0, uy0), rot(ux1, uy0), rot(ux1, uy1), rot(ux0, uy1)];
  const xs = poly.map((p) => p[0]);
  const ys = poly.map((p) => p[1]);
  return {
    text,
    score,
    poly,
    x0: Math.min(...xs),
    y0: Math.min(...ys),
    x1: Math.max(...xs),
    y1: Math.max(...ys),
  };
}

// 3.5-degree skewed OCR scan fixtures: (+3.5 deg multi-chunk 2-paragraph scan & -3.5 deg full-line scan).
export function makeSkewedOcrScanFixture(angleDeg = 3.5) {
  const canvasW = 900;
  const canvasH = 1274;
  const pageW = 595;
  const pageH = 842;
  const cx = canvasW / 2;
  const cy = canvasH / 2;

  const p1Rows = [
    ['Scanned historical', 'books frequently', 'arrive slightly'],
    ['tilted on the', 'flatbed glass by', 'three to five'],
    ['degrees which', 'shifts word boxes', 'vertically across'],
    ['the full width', 'of every single', 'printed line.'],
  ];
  const p2Rows = [
    ['Second tilted', 'paragraph below', 'should remain'],
    ['an intact single', 'block without', 'shattering into'],
    ['isolated column', 'fragments or', 'dropped words.'],
  ];
  const xCols = [[120, 305], [321, 506], [522, 710]];
  const chunkItems = [];
  for (let r = 0; r < p1Rows.length; r++) {
    const uy0 = 260 + r * 30;
    for (let c = 0; c < 3; c++) {
      chunkItems.push(rotateOcrBox(p1Rows[r][c], xCols[c][0], uy0, xCols[c][1], uy0 + 20, angleDeg, cx, cy));
    }
  }
  for (let r = 0; r < p2Rows.length; r++) {
    const uy0 = 430 + r * 30;
    for (let c = 0; c < 3; c++) {
      chunkItems.push(rotateOcrBox(p2Rows[r][c], xCols[c][0], uy0, xCols[c][1], uy0 + 20, angleDeg, cx, cy));
    }
  }

  const fullLineTexts = [
    'Counterclockwise skew of three and a half degrees inflates',
    'axis-aligned bounding boxes far beyond true optical line',
    'height unless polygons are deskewed before line clustering',
    'and typographic pitch calibration run on the scanned page.',
  ];
  const fullLineItems = fullLineTexts.map((text, r) =>
    rotateOcrBox(text, 120, 320 + r * 30, 760, 340 + r * 30, -angleDeg, cx, cy)
  );

  return {
    canvasW,
    canvasH,
    pageW,
    pageH,
    chunked: {
      items: chunkItems,
      expectedP1: p1Rows.flat().join(' '),
      expectedP2: p2Rows.flat().join(' '),
    },
    fullLines: {
      items: fullLineItems,
      expectedText: fullLineTexts.join(' '),
    },
  };
}
