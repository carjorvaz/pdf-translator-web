// Deterministic fixtures, synthetic image/PDF builders, virtual clock, and PDF operator inspector
// for eval/scoreboard.mjs. Pure Node.js ESM with zero npm dependencies.
import { inflateSync, deflateSync } from 'node:zlib';
import {
  PDFDocument, StandardFonts, rgb, degrees,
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
      raw: '', fillCount: 0, fillRects: [], fontSizes: [], textOps: 0,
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
  // Extract filled rectangle bounds in PDF bottom-left coordinates (pdf-lib drawRectangle path + `re f`)
  const fillRects = [];
  const numRe = '(-?(?:\\d+\\.?\\d*|\\.\\d+))';
  const pdfLibRectRe = new RegExp(
    `1\\s+0\\s+0\\s+1\\s+${numRe}\\s+${numRe}\\s+cm(?:\\s+1\\s+0\\s+0\\s+1\\s+0\\s+0\\s+cm)*\\s+0\\s+0\\s+m\\s+0\\s+${numRe}\\s+l\\s+${numRe}\\s+${numRe}\\s+l\\s+${numRe}\\s+0\\s+l\\s+h\\s+f\\*?`,
    'g'
  );
  for (const m of raw.matchAll(pdfLibRectRe)) {
    fillRects.push({ x: Number(m[1]), y: Number(m[2]), w: Number(m[4]), h: Number(m[3]) });
  }
  const rawRectRe = new RegExp(`${numRe}\\s+${numRe}\\s+${numRe}\\s+${numRe}\\s+re\\s+f\\*?`, 'g');
  for (const m of raw.matchAll(rawRectRe)) {
    fillRects.push({ x: Number(m[1]), y: Number(m[2]), w: Number(m[3]), h: Number(m[4]) });
  }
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

  return { raw, fillCount: fillMatches.length, fillRects, fontSizes, textOps, doOps, doNames, imageXObjectCount, imageDoOps };
}

// --- PDF operator-list fixtures for layout.js detectFullPageImage ---

// Default pdfjs-dist OPS codes (verified against vendor/pdf.js).
export const DEFAULT_PDF_OPS = Object.freeze({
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

// ============================================================================
// Phase 6 Offline Synthetic TrueType Builder, Real-Book Regressions & Frontiers
// ============================================================================

function ttfChecksum(bytes) {
  let sum = 0;
  const nLongs = Math.ceil(bytes.length / 4);
  for (let i = 0; i < nLongs; i++) {
    const o = i * 4;
    const w = (((bytes[o] || 0) << 24) | ((bytes[o + 1] || 0) << 16) | ((bytes[o + 2] || 0) << 8) | (bytes[o + 3] || 0)) >>> 0;
    sum = (sum + w) >>> 0;
  }
  return sum >>> 0;
}

function makeSimpleBoxGlyph(xMax = 500, yMax = 700) {
  const buf = new Uint8Array(36);
  const dv = new DataView(buf.buffer);
  dv.setInt16(0, 1);     // numberOfContours = 1
  dv.setInt16(2, 50);    // xMin
  dv.setInt16(4, 0);     // yMin
  dv.setInt16(6, xMax);  // xMax
  dv.setInt16(8, yMax);  // yMax
  dv.setUint16(10, 3);   // endPtsOfContours[0] = 3
  dv.setUint16(12, 0);   // instructionLength = 0
  buf[14] = 1; buf[15] = 1; buf[16] = 1; buf[17] = 1; // 4 on-curve points, 16-bit deltas
  const dx = xMax - 50;
  dv.setInt16(18, 50); dv.setInt16(20, dx); dv.setInt16(22, 0); dv.setInt16(24, -dx);
  dv.setInt16(26, 0); dv.setInt16(28, 0); dv.setInt16(30, yMax); dv.setInt16(32, 0);
  return buf;
}

function makeCompositeGlyph(baseGid, accentGid) {
  const buf = new Uint8Array(24);
  const dv = new DataView(buf.buffer);
  dv.setInt16(0, -1);     // numberOfContours = -1 (composite)
  dv.setInt16(2, 50);
  dv.setInt16(4, 0);
  dv.setInt16(6, 500);
  dv.setInt16(8, 800);
  // Component 1: MORE_COMPONENTS (0x0020) | ARGS_ARE_XY_VALUES (0x0002)
  dv.setUint16(10, 0x0022);
  dv.setUint16(12, baseGid);
  dv.setInt8(14, 0);
  dv.setInt8(15, 0);
  // Component 2: ARGS_ARE_XY_VALUES (0x0002)
  dv.setUint16(16, 0x0002);
  dv.setUint16(18, accentGid);
  dv.setInt8(20, 0);
  dv.setInt8(21, 100);
  return buf;
}

// Offline, zero-dependency, TrueType-spec-compliant synthetic .ttf builder.
// Covers caller-supplied Unicode code points (BMP + SMP via cmap format 4 & 12) and optionally
// encodes U+00C9 ('É') as a real composite glyph referencing 'E' (U+0045) + an unmapped accent glyph.
export function buildSyntheticTtf(codePoints = [], {
  hasComposite = true,
  unitsPerEm = 1000,
  postscriptName = 'SynthUnicode',
} = {}) {
  const cpSet = new Set([0x0020]);
  for (const cp of codePoints) {
    if (Number.isInteger(cp) && cp >= 0x20 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) {
      cpSet.add(cp);
    }
  }
  if (hasComposite) {
    cpSet.add(0x0045); // 'E' base component
    cpSet.add(0x00C9); // 'É' composite glyph
  }
  const sortedCps = [...cpSet].sort((a, b) => a - b);

  // GID 0 = .notdef, GID 1..sortedCps.length = mapped code points, optional extra unmapped accent component glyph.
  const cpToGid = new Map();
  for (let i = 0; i < sortedCps.length; i++) cpToGid.set(sortedCps[i], i + 1);
  const accentGid = hasComposite ? sortedCps.length + 1 : -1;
  const numGlyphs = hasComposite ? sortedCps.length + 2 : sortedCps.length + 1;

  const glyphBlobs = [];
  const advWidths = new Uint16Array(numGlyphs);
  const lsbs = new Int16Array(numGlyphs);

  // GID 0 (.notdef)
  glyphBlobs.push(makeSimpleBoxGlyph(520, 700));
  advWidths[0] = 600;
  lsbs[0] = 50;

  for (let i = 0; i < sortedCps.length; i++) {
    const cp = sortedCps[i];
    const gid = i + 1;
    if (cp === 0x0020) {
      glyphBlobs.push(new Uint8Array(0));
      advWidths[gid] = 300;
      lsbs[gid] = 0;
    } else if (hasComposite && cp === 0x00C9) {
      glyphBlobs.push(makeCompositeGlyph(cpToGid.get(0x0045), accentGid));
      advWidths[gid] = 600;
      lsbs[gid] = 50;
    } else if (cp >= 0x3000) {
      glyphBlobs.push(makeSimpleBoxGlyph(920, 760));
      advWidths[gid] = 1000;
      lsbs[gid] = 40;
    } else {
      glyphBlobs.push(makeSimpleBoxGlyph(520, 700));
      advWidths[gid] = 600;
      lsbs[gid] = 50;
    }
  }
  if (hasComposite) {
    glyphBlobs.push(makeSimpleBoxGlyph(300, 140));
    advWidths[accentGid] = 0;
    lsbs[accentGid] = 100;
  }

  // glyf + loca (format 1 = 32-bit offsets) + hmtx
  let totalGlyf = 0;
  const loca = new Uint8Array((numGlyphs + 1) * 4);
  const locaDv = new DataView(loca.buffer);
  const hmtx = new Uint8Array(numGlyphs * 4);
  const hmtxDv = new DataView(hmtx.buffer);
  for (let g = 0; g < numGlyphs; g++) {
    locaDv.setUint32(g * 4, totalGlyf);
    hmtxDv.setUint16(g * 4, advWidths[g]);
    hmtxDv.setInt16(g * 4 + 2, lsbs[g]);
    totalGlyf += glyphBlobs[g].length;
  }
  locaDv.setUint32(numGlyphs * 4, totalGlyf);
  const glyf = new Uint8Array(Math.max(4, totalGlyf));
  let gp = 0;
  for (const b of glyphBlobs) { glyf.set(b, gp); gp += b.length; }

  // Build contiguous runs for cmap format 4 (BMP) and format 12 (all)
  const makeRuns = (cps) => {
    const runs = [];
    for (const cp of cps) {
      const gid = cpToGid.get(cp);
      const last = runs.at(-1);
      if (last && cp === last.end + 1 && gid === last.startGid + (cp - last.start)) {
        last.end = cp;
      } else {
        runs.push({ start: cp, end: cp, startGid: gid });
      }
    }
    return runs;
  };
  const bmpRuns = makeRuns(sortedCps.filter((cp) => cp <= 0xFFFE));
  bmpRuns.push({ start: 0xFFFF, end: 0xFFFF, startGid: 0 });
  const segCount = bmpRuns.length;
  const fmt4Len = 16 + segCount * 8;
  const fmt4 = new Uint8Array(fmt4Len);
  const f4 = new DataView(fmt4.buffer);
  let sr4 = 2, es4 = 0;
  while (sr4 * 2 <= segCount * 2) { sr4 *= 2; es4++; }
  f4.setUint16(0, 4);
  f4.setUint16(2, fmt4Len);
  f4.setUint16(4, 0);
  f4.setUint16(6, segCount * 2);
  f4.setUint16(8, sr4);
  f4.setUint16(10, es4);
  f4.setUint16(12, segCount * 2 - sr4);
  const endOff = 14;
  const startOff = endOff + segCount * 2 + 2;
  const deltaOff = startOff + segCount * 2;
  const rangeOff = deltaOff + segCount * 2;
  for (let i = 0; i < segCount; i++) {
    const r = bmpRuns[i];
    f4.setUint16(endOff + i * 2, r.end);
    f4.setUint16(startOff + i * 2, r.start);
    const delta = r.start === 0xFFFF ? 1 : ((r.startGid - r.start) & 0xFFFF);
    f4.setInt16(deltaOff + i * 2, delta >= 0x8000 ? delta - 0x10000 : delta);
    f4.setUint16(rangeOff + i * 2, 0);
  }

  const allRuns = makeRuns(sortedCps);
  const fmt12Len = 16 + allRuns.length * 12;
  const fmt12 = new Uint8Array(fmt12Len);
  const f12 = new DataView(fmt12.buffer);
  f12.setUint16(0, 12);
  f12.setUint16(2, 0);
  f12.setUint32(4, fmt12Len);
  f12.setUint32(8, 0);
  f12.setUint32(12, allRuns.length);
  for (let i = 0; i < allRuns.length; i++) {
    const r = allRuns[i];
    f12.setUint32(16 + i * 12, r.start);
    f12.setUint32(16 + i * 12 + 4, r.end);
    f12.setUint32(16 + i * 12 + 8, r.startGid);
  }

  const cmap = new Uint8Array(4 + 16 + fmt4Len + fmt12Len);
  const cdv = new DataView(cmap.buffer);
  cdv.setUint16(0, 0);
  cdv.setUint16(2, 2);
  cdv.setUint16(4, 3); cdv.setUint16(6, 1); cdv.setUint32(8, 20);
  cdv.setUint16(12, 3); cdv.setUint16(14, 10); cdv.setUint32(16, 20 + fmt4Len);
  cmap.set(fmt4, 20);
  cmap.set(fmt12, 20 + fmt4Len);

  // head (54 bytes)
  const head = new Uint8Array(54);
  const hdv = new DataView(head.buffer);
  hdv.setUint32(0, 0x00010000);
  hdv.setUint32(4, 0x00010000);
  hdv.setUint32(8, 0);
  hdv.setUint32(12, 0x5F0F3CF5);
  hdv.setUint16(16, 0x000B);
  hdv.setUint16(18, unitsPerEm);
  hdv.setInt16(36, 0);
  hdv.setInt16(38, -200);
  hdv.setInt16(40, 1000);
  hdv.setInt16(42, 800);
  hdv.setUint16(44, 0);
  hdv.setUint16(46, 8);
  hdv.setInt16(48, 2);
  hdv.setInt16(50, 1); // indexToLocFormat = 1 (long 32-bit offsets)

  // hhea (36 bytes)
  const hhea = new Uint8Array(36);
  const hh = new DataView(hhea.buffer);
  hh.setUint32(0, 0x00010000);
  hh.setInt16(4, 800);
  hh.setInt16(6, -200);
  hh.setInt16(8, 0);
  hh.setUint16(10, 1000);
  hh.setUint16(34, numGlyphs);

  // maxp v1.0 (32 bytes)
  const maxp = new Uint8Array(32);
  const mp = new DataView(maxp.buffer);
  mp.setUint32(0, 0x00010000);
  mp.setUint16(4, numGlyphs);
  mp.setUint16(6, 8);
  mp.setUint16(8, 2);
  mp.setUint16(10, 8);
  mp.setUint16(12, 2);
  mp.setUint16(14, 2);
  mp.setUint16(26, 2);
  mp.setUint16(28, 1);

  // OS/2 v2 (96 bytes)
  const os2 = new Uint8Array(96);
  const odv = new DataView(os2.buffer);
  odv.setUint16(0, 2);
  odv.setInt16(2, 600);
  odv.setUint16(4, 400);
  odv.setUint16(6, 5);
  odv.setInt16(30, 0);
  odv.setUint16(62, 0x0040);
  odv.setUint16(64, sortedCps[0] & 0xFFFF);
  odv.setUint16(66, Math.min(0xFFFF, sortedCps.at(-1)));
  odv.setInt16(68, 800);
  odv.setInt16(70, -200);
  odv.setUint16(74, 800);
  odv.setUint16(76, 200);
  odv.setInt16(86, 500); // sxHeight
  odv.setInt16(88, 700); // sCapHeight

  // post v3.0 (32 bytes)
  const post = new Uint8Array(32);
  new DataView(post.buffer).setUint32(0, 0x00030000);

  // name table (platform 3 encoding 1 UTF-16BE, nameID 6 PostScript name)
  const psClean = String(postscriptName || 'SynthUnicode').replace(/[^A-Za-z0-9_-]/g, '') || 'SynthUnicode';
  const nameStr = new Uint8Array(psClean.length * 2);
  const nsdv = new DataView(nameStr.buffer);
  for (let i = 0; i < psClean.length; i++) nsdv.setUint16(i * 2, psClean.charCodeAt(i));
  const nameTbl = new Uint8Array(6 + 12 + nameStr.length);
  const ndv = new DataView(nameTbl.buffer);
  ndv.setUint16(0, 0);
  ndv.setUint16(2, 1);
  ndv.setUint16(4, 18);
  ndv.setUint16(6, 3);  // platformID = Windows
  ndv.setUint16(8, 1);  // encodingID = Unicode BMP
  ndv.setUint16(10, 0x0409);
  ndv.setUint16(12, 6); // nameID = PostScript name
  ndv.setUint16(14, nameStr.length);
  ndv.setUint16(16, 0);
  nameTbl.set(nameStr, 18);

  const tables = [
    ['OS/2', os2],
    ['cmap', cmap],
    ['glyf', glyf],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['name', nameTbl],
    ['post', post],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const nT = tables.length;
  let sr = 16, es = 0;
  while (sr * 2 <= nT * 16) { sr *= 2; es++; }
  let totalLen = 12 + nT * 16;
  for (const [, data] of tables) totalLen += (data.length + 3) & ~3;

  const out = new Uint8Array(totalLen);
  const outDv = new DataView(out.buffer);
  outDv.setUint32(0, 0x00010000);
  outDv.setUint16(4, nT);
  outDv.setUint16(6, sr);
  outDv.setUint16(8, es);
  outDv.setUint16(10, nT * 16 - sr);

  let dataOff = 12 + nT * 16;
  let headOff = 0;
  for (let i = 0; i < nT; i++) {
    const [tag, data] = tables[i];
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[rec + k] = tag.charCodeAt(k);
    outDv.setUint32(rec + 4, ttfChecksum(data));
    outDv.setUint32(rec + 8, dataOff);
    outDv.setUint32(rec + 12, data.length);
    out.set(data, dataOff);
    if (tag === 'head') headOff = dataOff;
    dataOff += (data.length + 3) & ~3;
  }
  outDv.setUint32(headOff + 8, (0xB1B0AFBA - ttfChecksum(out)) >>> 0);
  return out;
}

// --- Phase 6A Real-Book Defect Fixtures (anonymized, zero-copyright) ---

export function makeInvisibleOcrOpLists(OPS = DEFAULT_PDF_OPS) {
  const { save, restore, setTextRenderingMode, showText, showSpacedText, nextLineShowText, nextLineSetSpacingShowText } = OPS;
  return {
    // 100% invisible 3 Tr text layer (typical OCRmyPDF/Tesseract PDF)
    pureInvisible3Tr: buildOpList([
      [save],
      [setTextRenderingMode, [3]],
      [showText, ['Line one']],
      [showSpacedText, ['Line two']],
      [nextLineShowText, ['Line three']],
      [nextLineSetSpacingShowText, [0, 0, 'Line four']],
      [restore],
    ]),
    // Nested save/restore pushes mode=0 inside inner block then restores back to mode=3
    nestedSaveRestoreInvisible: buildOpList([
      [save],
      [setTextRenderingMode, [3]],
      [save],
      [setTextRenderingMode, [0]],
      [restore],
      [showText, ['A']],
      [showText, ['B']],
      [showText, ['C']],
      [showText, ['D']],
      [showText, ['E']],
      [restore],
    ]),
    // Inner 3 Tr popped by restore before painting visible text -> false
    nestedSaveRestoreVisible: buildOpList([
      [save],
      [setTextRenderingMode, [3]],
      [restore],
      [showText, ['Visible 1']],
      [showText, ['Visible 2']],
      [showText, ['Visible 3']],
      [showText, ['Visible 4']],
    ]),
    // 90% invisible (9 of 10 text ops) -> true (>= 85%)
    mixedMostlyInvisible: buildOpList([
      [save],
      [setTextRenderingMode, [0]],
      [showText, ['Visible header']],
      [setTextRenderingMode, [3]],
      ...Array.from({ length: 9 }, (_, i) => [showText, [`OCR line ${i}`]]),
      [restore],
    ]),
    // 20% invisible (1 of 5 text ops) -> false
    mixedMostlyVisible: buildOpList([
      [save],
      [setTextRenderingMode, [3]],
      [showText, ['Hidden tag']],
      [setTextRenderingMode, [0]],
      ...Array.from({ length: 4 }, (_, i) => [showText, [`Body ${i}`]]),
      [restore],
    ]),
    // 3 Tr set with zero text-paint ops -> false
    noTextOps: buildOpList([
      [save],
      [setTextRenderingMode, [3]],
      [restore],
    ]),
  };
}

export function makeRealBookLayoutFixtures() {
  const viewport = topLeftViewport(595, 842);

  // 1. Narrow 140pt justified column beside an illustration where ordinary inter-word gaps (9-11pt)
  // align on 2 adjacent lines (previously shredded by minAlignedGap into overlapping word-salad fragments).
  const narrowJustified = {
    viewport,
    textContent: {
      items: [
        // Line 1: two words with a 10pt justified word space at x=104..114
        { str: 'Gardez', width: 44, fontName: 'Times-Roman', transform: [10, 0, 0, 10, 60, 700] },
        { str: 'toujours le dos', width: 86, fontName: 'Times-Roman', transform: [10, 0, 0, 10, 114, 700] },
        // Line 2: aligned 10pt justified word space at x=103..113 (only 2 lines align!)
        { str: 'droit', width: 43, fontName: 'Times-Roman', transform: [10, 0, 0, 10, 60, 686] },
        { str: 'pendant toute', width: 87, fontName: 'Times-Roman', transform: [10, 0, 0, 10, 113, 686] },
        // Line 3: continuous justified line across full 140pt column (no gap at x=104..114)
        { str: 'la descente contrôlée', width: 140, fontName: 'Times-Roman', transform: [10, 0, 0, 10, 60, 672] },
        // Line 4: another continuous justified line across full 140pt column
        { str: 'puis remontez lentement', width: 140, fontName: 'Times-Roman', transform: [10, 0, 0, 10, 60, 658] },
        // Line 5: closing line
        { str: 'sans cambrer la nuque.', width: 112, fontName: 'Times-Roman', transform: [10, 0, 0, 10, 60, 644] },
      ],
    },
  };

  // 2. Multi-choice a)/b)/c) row + tightly stacked display headlines + single-char gutter noise (OCR).
  const multiChoiceAndHeadlines = {
    canvasW: 900,
    canvasH: 1274,
    pageW: 595,
    pageH: 842,
    items: [
      // Tightly stacked cover headlines whose raw OCR boxes overlap vertically by 14px (>8pt)
      { text: 'METHODE COMPLETE', score: 0.98, x0: 110, y0: 90, x1: 790, y1: 162 },
      { text: 'GUIDE PRATIQUE ILLUSTRE', score: 0.98, x0: 140, y0: 148, x1: 760, y1: 214 },
      // Single-char gutter noise that must be dropped before clustering
      { text: '|', score: 0.95, x0: 42, y0: 360, x1: 48, y1: 382 },
      { text: '\\', score: 0.94, x0: 855, y0: 390, x1: 862, y1: 412 },
      // Full-width question prompt immediately above a)/b)/c) choices on the same Y row
      { text: '1. Quel est votre objectif principal pour cette première phase ?', score: 0.97, x0: 80, y0: 420, x1: 810, y1: 446 },
      { text: 'a) Renforcer la posture', score: 0.97, x0: 80, y0: 454, x1: 290, y1: 480 },
      { text: 'b) Améliorer le souffle', score: 0.97, x0: 340, y0: 454, x1: 550, y1: 480 },
      { text: 'c) Gagner en souplesse', score: 0.97, x0: 600, y0: 454, x1: 810, y1: 480 },
    ],
  };

  // 3. Generous-leading body paragraphs (h=8.25pt, dy=15.8pt -> gap=7.55pt ≈ 0.91*h, blank gap=31pt).
  const generousLeading = {
    viewport,
    textContent: {
      items: [
        { str: 'La respiration régulière stabilise la cage thoracique durant', width: 390, fontName: 'Times-Roman', transform: [8.25, 0, 0, 8.25, 64, 720] },
        { str: 'chaque répétition et limite la fatigue prématurée des épaules', width: 392, fontName: 'Times-Roman', transform: [8.25, 0, 0, 8.25, 64, 704.2] },
        { str: 'lorsque le rythme augmente au fil des séances hebdomadaires', width: 388, fontName: 'Times-Roman', transform: [8.25, 0, 0, 8.25, 64, 688.4] },
        { str: 'prévues dans le cycle de reprise progressive.', width: 290, fontName: 'Times-Roman', transform: [8.25, 0, 0, 8.25, 64, 672.6] },
        // Distinct second paragraph separated by ~31pt jump
        { str: 'Conservez une amplitude constante sans brusquer les appuis', width: 385, fontName: 'Times-Roman', transform: [8.25, 0, 0, 8.25, 64, 641.6] },
        { str: 'ni bloquer votre souffle pendant la phase descendante lente', width: 388, fontName: 'Times-Roman', transform: [8.25, 0, 0, 8.25, 64, 625.8] },
        { str: 'afin de préserver durablement les articulations sollicitées.', width: 365, fontName: 'Times-Roman', transform: [8.25, 0, 0, 8.25, 64, 610.0] },
      ],
    },
  };

  // 4. OCR 3-column x 4-row nutrition/data table (must stay tabular row-major, not 3 run-on blobs).
  const ocrThreeColRows = [
    ['Aliment', 'Protéines', 'Glucides'],
    ['Lentilles vertes', 'Neuf grammes', 'Vingt-deux grammes'],
    ['Flocons avoine', 'Treize grammes', 'Soixante grammes'],
    ['Amandes douces', 'Vingt grammes', 'Dix grammes'],
  ];
  const ocrTableItems = [];
  const colXs = [[80, 290], [340, 560], [610, 830]];
  for (let r = 0; r < ocrThreeColRows.length; r++) {
    const y0 = 260 + r * 48;
    for (let c = 0; c < 3; c++) {
      ocrTableItems.push({
        text: ocrThreeColRows[r][c],
        score: 0.97,
        x0: colXs[c][0],
        y0,
        x1: colXs[c][1],
        y1: y0 + 22,
      });
    }
  }
  const ocrThreeColTable = {
    canvasW: 900,
    canvasH: 1274,
    pageW: 595,
    pageH: 842,
    expectedCells: ocrThreeColRows.flat(),
    items: ocrTableItems,
  };

  // 5. Edge scanner-URL footer (bottom 3% strip: y_pdf=12 on 842pt page -> cy_vp=830 >= 0.97*842).
  const edgeScannerUrlWithBody = {
    viewport,
    footerNeedle: 'scanpapyrus',
    textContent: {
      items: [
        { str: 'Chapitre deux : construire un programme équilibré sur la durée.', width: 420, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 64, 720] },
        { str: 'Alternez les journées actives et le repos complet chaque semaine.', width: 410, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 64, 704] },
        { str: 'www.scanpapyrus.com - Scan document to PDF', width: 210, fontName: 'Helvetica', transform: [8, 0, 0, 8, 190, 12] },
      ],
    },
  };
  const edgeScannerUrlOnly = {
    viewport,
    textContent: {
      items: [
        { str: 'www.scanpapyrus.com - Scan document to PDF', width: 210, fontName: 'Helvetica', transform: [8, 0, 0, 8, 190, 12] },
        { str: '148', width: 18, fontName: 'Helvetica', transform: [9, 0, 0, 9, 540, 18] },
      ],
    },
  };

  return {
    narrowJustified,
    multiChoiceAndHeadlines,
    generousLeading,
    ocrThreeColTable,
    edgeScannerUrlWithBody,
    edgeScannerUrlOnly,
  };
}

// --- Phase 6 Frontier 1: arXiv / Technical Paper Mode Fixtures ---

export function makeArxivTechnicalFixtures() {
  const viewport = topLeftViewport(612, 792);
  const styles = {
    f_rm: { fontFamily: 'serif', fontName: 'ABCDEF+CMR10' },
    f_mi: { fontFamily: 'serif', fontName: 'ABCDEF+CMMI10', italic: true },
    f_sy: { fontFamily: 'serif', fontName: 'ABCDEF+CMSY10', isSymbolicFont: true },
    f_tt: { fontFamily: 'monospace', fontName: 'ABCDEF+CMTT10', isMonospace: true },
    f_cour: { fontFamily: 'monospace', fontName: 'Courier-Bold', isMonospace: true },
    f_sym_prose: { fontFamily: 'serif', fontName: 'ABCDEF+TimesNewRoman', isSymbolicFont: true },
  };

  const paperPage = {
    viewport,
    textContent: {
      styles,
      items: [
        // Left column: intro prose -> tight display equation (gap ~5pt) -> inline-math continuation prose
        { str: 'We optimize the regularized negative log-likelihood', width: 225, fontName: 'f_rm', transform: [10, 0, 0, 10, 50, 710] },
        { str: 'objective across all training batches as follows:', width: 215, fontName: 'f_rm', transform: [10, 0, 0, 10, 50, 697] },
        // Display equation with math font spans (tightly spaced 15pt below baseline 697 -> gap ~5pt)
        { str: 'L(θ) = - ∑', width: 58, fontName: 'f_mi', transform: [10, 0, 0, 10, 72, 682] },
        { str: 'log P(y_t | x; θ) + λ ||θ||_2^2', width: 145, fontName: 'f_sy', transform: [10, 0, 0, 10, 134, 682] },
        { str: '(1)', width: 14, fontName: 'f_rm', transform: [10, 0, 0, 10, 272, 682] },
        // Continuation prose containing inline math (must NOT be preserved!)
        { str: 'where λ = 0.01 controls the L2 regularization weight', width: 228, fontName: 'f_rm', transform: [10, 0, 0, 10, 50, 667] },
        { str: 'while training the transformer model for 100 epochs.', width: 225, fontName: 'f_rm', transform: [10, 0, 0, 10, 50, 654] },
        // Greek natural-language prose (anti-false-positive: must NOT be flagged as math!)
        { str: 'Ελληνικά: Καλημέρα κόσμε, θεωρία αριθμών και', width: 224, fontName: 'f_sym_prose', transform: [10, 0, 0, 10, 50, 620] },
        { str: 'σύγχρονες εφαρμογές στη μηχανική μάθηση.', width: 212, fontName: 'f_sym_prose', transform: [10, 0, 0, 10, 50, 607] },

        // Right column: prose intro -> monospace Python code listing (with comment line!) -> Courier prose control
        { str: 'Listing 1 shows the minimal scaled attention layer:', width: 226, fontName: 'f_rm', transform: [10, 0, 0, 10, 330, 710] },
        { str: 'def forward(self, q, k, v):', width: 175, fontName: 'f_tt', transform: [9.5, 0, 0, 9.5, 338, 692] },
        { str: '# compute scaled dot-product scores', width: 215, fontName: 'f_tt', transform: [9.5, 0, 0, 9.5, 348, 679] },
        { str: 'return torch.softmax(q @ k.T, dim=-1) @ v', width: 232, fontName: 'f_tt', transform: [9.5, 0, 0, 9.5, 348, 666] },
        // Courier-Bold natural prose (anti-false-positive matching eval/dst.mjs: must NOT be flagged as code!)
        { str: 'Maintenez le dos droit pendant toute la durée', width: 228, fontName: 'f_cour', transform: [10, 0, 0, 10, 330, 620] },
        { str: 'de cet exercice quotidien avec calme et contrôle.', width: 230, fontName: 'f_cour', transform: [10, 0, 0, 10, 330, 607] },
      ],
    },
  };

  return { paperPage };
}

// --- Phase 6 Frontier 2: Vertical CJK, Marginalia & Two-Up Spread Fixtures ---

export function makeVerticalCjkAndSpreadFixtures() {
  const vp = topLeftViewport(595, 842);

  // 1. Native WMode=1 (style.vertical=true, dir='ttb') 3-column Japanese passage + rotated Latin watermarks
  const wmode1 = {
    viewport: vp,
    textContent: {
      styles: {
        jpV: { fontFamily: 'serif', vertical: true, ascent: 0.88, descent: -0.12 },
        wm: { fontFamily: 'sans-serif', vertical: false },
      },
      items: [
        // Rotated Latin watermarks that must stay dropped
        { str: 'CONFIDENTIAL DRAFT', width: 220, fontName: 'wm', transform: [24, 24, -24, 24, 100, 260] },
        { str: 'arXiv:2401.12345v1 [cs.CL]', width: 180, fontName: 'wm', transform: [0, 11, -11, 0, 22, 420] },
        // Rightmost column (read 1st in vertical-rl): x=480, top y_vp=100 (y_pdf=742)
        { str: '吾輩は猫である名前はまだ無い', dir: 'ttb', width: 14, height: 196, fontName: 'jpV', transform: [14, 0, 0, 14, 480, 742] },
        // Middle column (read 2nd): x=456
        { str: 'どこで生れたかとんと見当がつかぬ', dir: 'ttb', width: 14, height: 224, fontName: 'jpV', transform: [14, 0, 0, 14, 456, 742] },
        // Left column (read 3rd, separate paragraph via 1-em top indent y_pdf=722): x=432
        { str: '何でも薄暗いじめじめした所だった', dir: 'ttb', width: 14, height: 224, fontName: 'jpV', transform: [14, 0, 0, 14, 432, 722] },
      ],
    },
  };

  // 2. 90-deg rotated CJK spans + rotated Latin SIDEBAR stamp
  const rotated90Cjk = {
    viewport: vp,
    textContent: {
      items: [
        { str: 'SIDEBAR', width: 70, fontName: 'Helvetica', transform: [0, 12, -12, 0, 20, 420] },
        // Right column advancing downward in viewport (tx[1] = +14 -> transform [0, -14, 14, 0] under top-left [1,0,0,-1,0,H]!)
        { str: '東京の図書館で古い本を読みます', width: 210, fontName: 'Mincho', transform: [0, -14, 14, 0, 460, 740] },
        { str: '静かな午後に歴史を学びました', width: 196, fontName: 'Mincho', transform: [0, -14, 14, 0, 436, 740] },
      ],
    },
  };

  // 3. Upright single-glyph stacked CJK columns + horizontal single-glyph CJK negative control
  const colRight = [...'春の風が吹く'];
  const colLeft = [...'花の香りがする'];
  const stackedItems = [];
  for (let i = 0; i < colRight.length; i++) {
    stackedItems.push({ str: colRight[i], width: 14, fontName: 'Mincho', transform: [14, 0, 0, 14, 460, 720 - i * 16] });
  }
  for (let i = 0; i < colLeft.length; i++) {
    stackedItems.push({ str: colLeft[i], width: 14, fontName: 'Mincho', transform: [14, 0, 0, 14, 434, 720 - i * 16] });
  }
  const stackedSingleGlyphCjk = { viewport: vp, textContent: { items: stackedItems } };

  const horizChars = [...'日本語の横書き文章です。'];
  const horizSingleGlyphCjk = {
    viewport: vp,
    textContent: {
      items: [
        ...horizChars.map((ch, i) => ({ str: ch, width: 13.5, fontName: 'Mincho', transform: [14, 0, 0, 14, 80 + i * 14.2, 720] })),
        ...horizChars.map((ch, i) => ({ str: ch, width: 13.5, fontName: 'Mincho', transform: [14, 0, 0, 14, 80 + i * 14.2, 696] })),
      ],
    },
  };

  // 4. OCR vertical CJK boxes + vertical Latin VERTICAL noise
  const ocrVerticalCjk = {
    canvasW: 900,
    canvasH: 1274,
    pageW: 595,
    pageH: 842,
    items: [
      { text: 'VERTICAL', score: 0.99, x0: 14, y0: 200, x1: 36, y1: 420 },
      { text: '秋の夜長に名作小説を味わう', score: 0.97, x0: 720, y0: 140, x1: 744, y1: 480 },
      { text: '月の光が静かに机を照らした', score: 0.97, x0: 682, y0: 140, x1: 706, y1: 480 },
    ],
  };

  // 5. Genuine upright side-margin marginalia (right 1-line note + left outer gloss)
  const rightMarginalia = {
    viewport: vp,
    textContent: {
      items: [
        { str: 'Main body paragraph line one develops the central', width: 320, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 720] },
        { str: 'argument across the full width of the book column', width: 320, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 704] },
        { str: 'while maintaining consistent leading throughout the', width: 320, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 688] },
        { str: 'opening chapter of this critical annotated edition.', width: 310, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 672] },
        { str: 'Main second paragraph continues smoothly beneath', width: 320, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 642] },
        { str: 'without ever colliding with marginal commentary.', width: 312, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 60, 626] },
        // Single-line right outer marginalia note (previously failed findBestGutter rightCount < 2!)
        { str: 'Note: see Appendix B.', width: 112, fontName: 'Times-Italic', transform: [9, 0, 0, 9, 438, 704] },
      ],
    },
  };

  const leftMarginalia = {
    viewport: vp,
    textContent: {
      items: [
        // Narrow left-margin gloss
        { str: 'Gloss 1: early', width: 92, fontName: 'Times-Italic', transform: [9, 0, 0, 9, 32, 720] },
        { str: 'manuscript draft.', width: 95, fontName: 'Times-Italic', transform: [9, 0, 0, 9, 32, 707] },
        // Wide main body column on the right
        { str: 'The primary narrative opens in the main text block', width: 340, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 188, 720] },
        { str: 'and must be read before the outer left gloss note', width: 340, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 188, 704] },
        { str: 'so translation preserves reading continuity cleanly', width: 340, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 188, 688] },
        { str: 'across annotated scholarly editions and manuals.', width: 330, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 188, 672] },
      ],
    },
  };

  // 6. Landscape two-up spreads (1190 x 842): LTR spread + Vertical-RL Japanese spread
  const spreadVp = topLeftViewport(1190, 842);
  const twoUpSpreadLtr = {
    viewport: spreadVp,
    textContent: {
      items: [
        // Left page (x=70..520)
        { str: 'Left page opening paragraph introduces the expedition.', width: 420, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 70, 720] },
        { str: 'It continues across the verso page before the spine.', width: 410, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 70, 704] },
        // Right page (x=670..1120)
        { str: 'Right page recto paragraph resumes after the spine.', width: 420, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 670, 720] },
        { str: 'Both halves share a clean central book spine gutter.', width: 410, fontName: 'Times-Roman', transform: [11, 0, 0, 11, 670, 704] },
      ],
    },
  };
  const twoUpSpreadVerticalRtl = {
    viewport: spreadVp,
    textContent: {
      styles: { jpV: { fontFamily: 'serif', vertical: true, ascent: 0.88, descent: -0.12 } },
      items: [
        // Right page (read FIRST in vertical-rl Japanese spread!)
        { str: '右ページ第一行の本文が始まります', dir: 'ttb', width: 14, height: 224, fontName: 'jpV', transform: [14, 0, 0, 14, 1080, 740] },
        { str: '右ページ第二行の文章が続きます', dir: 'ttb', width: 14, height: 210, fontName: 'jpV', transform: [14, 0, 0, 14, 1054, 740] },
        // Left page (read SECOND!)
        { str: '左ページ第一行へ自然に続きます', dir: 'ttb', width: 14, height: 210, fontName: 'jpV', transform: [14, 0, 0, 14, 480, 740] },
        { str: '左ページ第二行で章が結びます', dir: 'ttb', width: 14, height: 196, fontName: 'jpV', transform: [14, 0, 0, 14, 454, 740] },
      ],
    },
  };

  return {
    wmode1,
    rotated90Cjk,
    stackedSingleGlyphCjk,
    horizSingleGlyphCjk,
    ocrVerticalCjk,
    rightMarginalia,
    leftMarginalia,
    twoUpSpreadLtr,
    twoUpSpreadVerticalRtl,
  };
}

// --- Phase 6 Color & OCR Preprocessing Fixtures ---

export function makeRealBookColorFixtures() {
  // 1. Faded low-contrast scan (bg ~186, faint ink ~142 -> dynamicRange ~44)
  const w = 160, h = 100;
  const faded = makeSolidRgba(w, h, [186, 183, 177]);
  paintStripes(faded, w, h, { x: 16, y: 20, w: 128, h: 18 }, [142, 139, 134], 4, 1);
  paintStripes(faded, w, h, { x: 16, y: 56, w: 128, h: 18 }, [144, 141, 136], 4, 1);

  // 2. Unevenly lit / heavily gutter-shadowed scan (left 118 -> right 240, illumSpread > 50)
  const shadowed = makeSolidRgba(w, h, [180, 176, 170]);
  paintHorizontalGradient(shadowed, w, h, [118, 114, 108], [240, 236, 230]);
  paintStripes(shadowed, w, h, { x: 14, y: 24, w: 132, h: 20 }, [35, 34, 32], 5, 1);
  paintStripes(shadowed, w, h, { x: 14, y: 58, w: 132, h: 20 }, [35, 34, 32], 5, 1);

  // 3. Crisp evenly-lit clean scan (must pass through untouched: applied === false)
  const crisp = makeSolidRgba(w, h, [252, 251, 248]);
  paintStripes(crisp, w, h, { x: 14, y: 20, w: 132, h: 20 }, [18, 18, 20], 4, 1);
  paintStripes(crisp, w, h, { x: 14, y: 56, w: 132, h: 20 }, [18, 18, 20], 4, 1);

  // 4. Textured dark teal brushstroke cover with crisp white lettering (simulating fem-clean p.1)
  const bw = 200, bh = 90;
  const darkTeal = makeSolidRgba(bw, bh, [28, 66, 76]);
  const rng1 = createRng(601);
  for (let py = 0; py < bh; py++) {
    const band = Math.round(Math.sin(py * 0.45) * 28);
    for (let px = 0; px < bw; px++) {
      const wave = Math.round(Math.cos(px * 0.18 + py * 0.12) * 18);
      const jitter = Math.round((rng1() * 2 - 1) * 22) + band + wave;
      const off = (py * bw + px) * 4;
      darkTeal[off] = Math.max(6, Math.min(96, 32 + jitter));
      darkTeal[off + 1] = Math.max(18, Math.min(126, 68 + jitter));
      darkTeal[off + 2] = Math.max(24, Math.min(136, 80 + jitter));
      darkTeal[off + 3] = 255;
    }
  }
  const tealBox = { x: 24, y: 20, w: 152, h: 50 };
  const tealLine = { x: 30, y: 30, w: 140, h: 30 };
  paintStripes(darkTeal, bw, bh, tealLine, [248, 248, 246], 5, 2);

  // 5. Dark magenta brushstroke banner with ragged bright-white top edge & white text (simulating fem-clean p.21/p.45)
  const darkMagenta = makeSolidRgba(bw, bh, [250, 248, 245]);
  const rng2 = createRng(602);
  for (let py = 24; py < bh; py++) {
    for (let px = 0; px < bw; px++) {
      const ragged = 24 + Math.round(Math.sin(px * 0.14) * 5 + (rng2() * 4));
      if (py < ragged) continue;
      const jitter = Math.round((rng2() * 2 - 1) * 16);
      const off = (py * bw + px) * 4;
      darkMagenta[off] = Math.max(60, Math.min(148, 108 + jitter));
      darkMagenta[off + 1] = Math.max(12, Math.min(64, 30 + jitter));
      darkMagenta[off + 2] = Math.max(42, Math.min(118, 78 + jitter));
      darkMagenta[off + 3] = 255;
    }
  }
  const magentaBox = { x: 20, y: 20, w: 160, h: 48 };
  const magentaLine = { x: 28, y: 32, w: 144, h: 28 };
  paintStripes(darkMagenta, bw, bh, magentaLine, [250, 250, 248], 5, 2);

  // 6. Thin-stroke anti-aliased gray ink on light paper (simulating 1.5x OCR scan on fem-clean p.45/p.58)
  const thinW = 160, thinH = 70;
  const thinNeutral = makeSolidRgba(thinW, thinH, [248, 246, 242]);
  const thinBox = { x: 16, y: 14, w: 128, h: 42 };
  const thinLine = { x: 20, y: 22, w: 120, h: 26 };
  // Thin 1.5x anti-aliased neutral strokes (mostly [112..116] fringe with sparse [96] core -> washed-out ~[108,106,108] today)
  paintStripes(thinNeutral, thinW, thinH, thinLine, [114, 112, 114], 4, 2);
  paintStripes(thinNeutral, thinW, thinH, thinLine, [96, 95, 97], 16, 1);

  const coloredInk = makeSolidRgba(thinW, thinH, [250, 249, 246]);
  paintStripes(coloredInk, thinW, thinH, thinLine, [24, 72, 156], 4, 2);

  return {
    faded: { rgba: faded, w, h },
    shadowed: { rgba: shadowed, w, h },
    crisp: { rgba: crisp, w, h },
    darkTeal: { rgba: darkTeal, w: bw, h: bh, box: tealBox, lineBoxesPx: [tealLine] },
    darkMagenta: { rgba: darkMagenta, w: bw, h: bh, box: magentaBox, lineBoxesPx: [magentaLine] },
    thinNeutral: { rgba: thinNeutral, w: thinW, h: thinH, box: thinBox, lineBoxesPx: [thinLine] },
    coloredInk: { rgba: coloredInk, w: thinW, h: thinH, box: thinBox, lineBoxesPx: [thinLine] },
  };
}

// ============================================================================
// Phase 7 Fixtures: Auto-Glossary Miner & Exported-PDF Roundtrip Parity
// ============================================================================

export function makeGlossaryMinerFixtures() {
  let seq = 0;
  const mkBlk = (text, extra = {}) => ({
    id: seq++,
    kind: 'prose',
    size: 10.5,
    bold: false,
    lines: [{}],
    text,
    ...extra,
  });

  const longProse = 'Maintenez toujours le dos parfaitement droit pendant toute la descente lente et contrôlée.';
  const overWordLimit = 'un deux trois quatre cinq six sept'; // 34 chars, 7 words (> 5 words)

  const pages = [
    {
      page: 1,
      blocks: [
        mkBlk('POSITION BASSE', { kind: 'label', size: 12, bold: true }),
        mkBlk('ÉCHAUFFEMENT', { kind: 'label', size: 12, bold: true }),
        mkBlk('Entraînement fractionné', { kind: 'prose', size: 20, bold: true, tier: 1 }),
        mkBlk('Tractions pronation'),
        mkBlk(longProse, { lines: [{}, {}, {}] }),
        mkBlk(overWordLimit),
        mkBlk('E = mc^2', { kind: 'label', size: 12, preserve: true, preserveReason: 'math' }),
        mkBlk('def forward', { kind: 'label', size: 12, preserve: true, preserveReason: 'code' }),
        mkBlk('SECRET HIDDEN LABEL', { kind: 'label', size: 12, hidden: true }),
        mkBlk('142'),
        mkBlk('12 / 340'),
        mkBlk('--==--'),
        mkBlk('https://example.org/p'),
        mkBlk('a'),
        mkBlk('...'),
        mkBlk('the'),
        mkBlk('les'),
        mkBlk('der'),
        mkBlk('para'),
        mkBlk('del'),
      ],
    },
    {
      page: 2,
      blocks: [
        mkBlk('Position basse', { kind: 'label', size: 12, bold: true }),
        mkBlk('E\u0301chauffement', { kind: 'label', size: 12, bold: true }), // NFD combining accent
        mkBlk('Tractions pronation'),
        mkBlk('Gainage abdominal'),
        mkBlk(longProse, { lines: [{}, {}, {}] }),
        mkBlk(overWordLimit),
        mkBlk('E = mc^2', { kind: 'label', size: 12, preserve: true, preserveReason: 'math' }),
        mkBlk('def forward', { kind: 'label', size: 12, preserve: true, preserveReason: 'code' }),
        mkBlk('SECRET HIDDEN LABEL', { kind: 'label', size: 12, hidden: true }),
        mkBlk('142'),
        mkBlk('12 / 340'),
        mkBlk('--==--'),
        mkBlk('https://example.org/p'),
        mkBlk('a'),
        mkBlk('...'),
        mkBlk('the'),
        mkBlk('and'),
        mkBlk('with'),
        mkBlk('les'),
        mkBlk('dans'),
        mkBlk('pour'),
        mkBlk('der'),
        mkBlk('und'),
        mkBlk('para'),
        mkBlk('del'),
        mkBlk('che'),
      ],
    },
    {
      page: 3,
      blocks: [
        mkBlk('echauffement', { kind: 'label', size: 12, bold: true }),
        mkBlk('VARIANTE 1', { kind: 'label', size: 12, bold: true }),
        mkBlk('Entraînement fractionné', { kind: 'prose', size: 20, bold: true, tier: 1 }),
        mkBlk('Gainage abdominal'),
        mkBlk('Remarque isolée'), // count=1 prose -> must NOT pass default minCount=2
        mkBlk(longProse, { lines: [{}, {}, {}] }),
        mkBlk(overWordLimit),
        mkBlk('E = mc^2', { kind: 'label', size: 12, preserve: true, preserveReason: 'math' }),
        mkBlk('SECRET HIDDEN LABEL', { kind: 'label', size: 12, hidden: true }),
        mkBlk('and'),
        mkBlk('with'),
        mkBlk('dans'),
        mkBlk('pour'),
        mkBlk('und'),
        mkBlk('che'),
      ],
    },
    {
      page: 4,
      blocks: [
        mkBlk('position basse', { kind: 'label', size: 12, bold: true }),
        mkBlk('Tractions pronation'),
        mkBlk('the'),
        mkBlk('and'),
        mkBlk('with'),
        mkBlk('les'),
        mkBlk('dans'),
        mkBlk('pour'),
        mkBlk('der'),
        mkBlk('und'),
        mkBlk('para'),
        mkBlk('del'),
        mkBlk('che'),
      ],
    },
  ];

  const flatBlocks = pages.flatMap((p) => p.blocks);
  const pageMap = new Map(pages.map((p) => [p.page, { mode: 'ocr', blocks: p.blocks }]));

  const enBody = 'Regular calibration prevents long-term drift across every thermal measurement cycle in laboratory settings.';
  const englishPages = [
    {
      page: 1,
      blocks: [
        mkBlk('Safety Warning', { kind: 'label', size: 12, bold: true }),
        mkBlk('Calibration Mode', { kind: 'prose', size: 20, bold: true, tier: 1 }),
        mkBlk('Delta Term'),
        mkBlk('Charlie Term'),
        mkBlk('Bravo Term'),
        mkBlk(enBody, { lines: [{}, {}, {}] }),
        mkBlk('This'),
        mkBlk('From'),
        mkBlk('That'),
        mkBlk('For'),
      ],
    },
    {
      page: 2,
      blocks: [
        mkBlk('Safety Warning', { kind: 'label', size: 12, bold: true }),
        mkBlk('Calibration Mode', { kind: 'prose', size: 20, bold: true, tier: 1 }),
        mkBlk('Delta Term'),
        mkBlk('Charlie Term'),
        mkBlk('Bravo Term'),
        mkBlk(enBody, { lines: [{}, {}, {}] }),
        mkBlk('This'),
        mkBlk('From'),
        mkBlk('That'),
        mkBlk('For'),
      ],
    },
    {
      page: 3,
      blocks: [
        mkBlk('Safety Warning', { kind: 'label', size: 12, bold: true }),
        mkBlk(enBody, { lines: [{}, {}, {}] }),
        mkBlk('This'),
        mkBlk('From'),
        mkBlk('That'),
        mkBlk('For'),
      ],
    },
  ];
  const englishPagesReversed = [...englishPages].reverse().map((p) => ({
    page: p.page,
    blocks: [...p.blocks].reverse(),
  }));

  return {
    frenchBook: {
      pages,
      flatBlocks,
      pageMap,
      longProse,
      overWordLimit,
    },
    englishTieBreak: {
      pages: englishPages,
      reversedPages: englishPagesReversed,
    },
  };
}

export async function buildExportRoundtripFixture() {
  const pageW = 612;
  const pageH = 792;
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([pageW, pageH]);

  const coveredSourceTexts = [
    'CHAPITRE 7 - PARITE',
    'Texte original colonne gauche.',
    'Texte original colonne droite.',
    'Source tight above hidden',
  ];
  const untouchedTexts = [
    'E = mc^2 + alpha',
    'Keep original hidden paragraph intact',
    'Protected hidden obstacle below',
  ];

  page.drawText(coveredSourceTexts[0], { x: 54, y: 740, size: 13, font, color: rgb(0, 0, 0) });
  page.drawText(coveredSourceTexts[1], { x: 54, y: 675, size: 11, font, color: rgb(0, 0, 0) });
  page.drawText(coveredSourceTexts[2], { x: 330, y: 675, size: 11, font, color: rgb(0, 0, 0) });
  page.drawText(untouchedTexts[0], { x: 54, y: 560, size: 11, font, color: rgb(0, 0, 0) });
  page.drawText(untouchedTexts[1], { x: 54, y: 480, size: 11, font, color: rgb(0, 0, 0) });
  page.drawText(coveredSourceTexts[3], { x: 330, y: 560, size: 11, font, color: rgb(0, 0, 0) });
  page.drawText(untouchedTexts[2], { x: 330, y: 514, size: 11, font, color: rgb(0, 0, 0) });

  const bytes = await doc.save();

  const uniText = '日本語ベクトル検証 Привет мир';
  const synthChars = `${uniText} ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.,:;!?-()`;
  const synthTtf = buildSyntheticTtf([...new Set([...synthChars].map((c) => c.codePointAt(0)))], {
    hasComposite: true,
    postscriptName: 'RoundtripMulti',
  });

  const blockTightAbove = {
    id: 6,
    kind: 'prose',
    box: { x: 330, y: 215, w: 220, h: 40 },
    size: 12,
    lineHeight: 1.25,
    family: 'serif',
    tr: 'A somewhat longer translated paragraph that would expand downward into slack if no obstacle sat right below it.',
    bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true },
  };
  const blockHiddenObstacle = {
    id: 7,
    kind: 'prose',
    hidden: true,
    box: { x: 330, y: 259, w: 220, h: 24 }, // 4pt below blockTightAbove (215+40=255) -> slack MUST stay 0!
    size: 11,
    tr: 'SUPPRESSED_OBSTACLE_HIDDEN',
    bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true },
  };

  const blocks = [
    {
      id: 1,
      kind: 'label',
      box: { x: 54, y: 34, w: 260, h: 26 },
      size: 13,
      align: 'center',
      bold: true,
      tr: 'CHAPTER 7 - ROUNDTRIP PARITY',
      bg: { bg: [24, 38, 68], fg: [250, 250, 248], confident: true },
    },
    {
      id: 2,
      kind: 'prose',
      box: { x: 54, y: 96, w: 240, h: 64 },
      size: 11,
      lineHeight: 1.25,
      family: 'serif',
      tr: 'Left column translated paragraph verifies exact vector text extraction without overlap.',
      bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true },
    },
    {
      id: 3,
      kind: 'prose',
      box: { x: 330, y: 96, w: 230, h: 64 },
      size: 11,
      lineHeight: 1.25,
      tr: uniText,
      bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true },
    },
    {
      id: 4,
      kind: 'prose',
      preserve: true,
      preserveReason: 'math',
      box: { x: 54, y: 215, w: 220, h: 26 },
      size: 11,
      tr: 'SUPPRESSED_PRESERVE_TEXT',
      bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true },
    },
    {
      id: 5,
      kind: 'prose',
      hidden: true,
      box: { x: 54, y: 295, w: 240, h: 26 },
      size: 11,
      tr: 'SUPPRESSED_HIDDEN_TEXT',
      bg: { bg: [255, 255, 255], fg: [20, 20, 22], confident: true },
    },
    blockTightAbove,
    blockHiddenObstacle,
  ];

  return {
    bytes,
    pageW,
    pageH,
    synthTtf,
    uniText,
    pageMap: new Map([[1, blocks]]),
    tightObstaclePageMap: new Map([[1, [blockTightAbove, blockHiddenObstacle]]]),
    unobstructedPageMap: new Map([[1, [blockTightAbove]]]),
    blockTightAbove,
    blockHiddenObstacle,
    coveredSourceTexts,
    untouchedTexts,
    expectedTranslatedNeedles: [
      'CHAPTER 7 - ROUNDTRIP PARITY',
      'Left column translated paragraph',
      'vector text extraction without overlap.',
      '日本語ベクトル検証',
      'Привет мир',
      'A somewhat longer translated paragraph',
    ],
    suppressedNeedles: [
      'SUPPRESSED_PRESERVE_TEXT',
      'SUPPRESSED_HIDDEN_TEXT',
      'SUPPRESSED_OBSTACLE_HIDDEN',
    ],
  };
}

// ============================================================================
// Phase 8B: Anonymized Real-World arXiv & Real-Book Regression Fixtures
// ============================================================================

export function makePhase8ArxivFixtures() {
  const pageW = 612, pageH = 792;
  const vp = topLeftViewport(pageW, pageH);
  // Real pdf.js output on LaTeX Type1 fonts frequently sets generic style.fontFamily = 'sans-serif'.
  const styles = {
    fReg: { fontName: 'ABCDEF+NimbusRomNo9L-Regu', fontFamily: 'sans-serif' },
    fBold: { fontName: 'ABCDEF+NimbusRomNo9L-Medi', fontFamily: 'sans-serif' },
    fItal: { fontName: 'ABCDEF+NimbusRomNo9L-ReguItal', fontFamily: 'sans-serif' },
    fCmr: { fontName: 'ABCDEF+CMR10', fontFamily: 'sans-serif' },
    fCmbx: { fontName: 'ABCDEF+CMBX10', fontFamily: 'sans-serif' },
    fCmti: { fontName: 'ABCDEF+CMTI10', fontFamily: 'sans-serif' },
    fCmmi: { fontName: 'ABCDEF+CMMI10', fontFamily: 'sans-serif', italic: true },
    fCmsy: { fontName: 'ABCDEF+CMSY10', fontFamily: 'sans-serif' },
    fCmbsy: { fontName: 'ABCDEF+CMBSY10', fontFamily: 'sans-serif' },
  };
  const sp = (str, x, by, h, w, fontName = 'fReg') => ({
    str,
    width: w,
    fontName,
    transform: [h, 0, 0, h, x, pageH - by],
  });

  // 1. LaTeX prose with -3.6pt lifted 0.7x superscripts (d^2, 10^{-9}), +2pt subscript (d_k), and -7.5pt \surd (√).
  const inlineScriptsProse = {
    viewport: vp,
    textContent: {
      styles,
      items: [
        // Line 1 (by=120): 1 / √d_k
        sp('We scale the dot products by 1/', 108, 120, 10, 138, 'fReg'),
        sp('√', 246.5, 112.5, 10, 8.3, 'fCmsy'), // -7.5pt lifted \surd
        sp('d', 255.2, 120, 10, 5.2, 'fCmmi'),
        sp('k', 260.4, 122.0, 7, 3.8, 'fCmmi'), // +2.0pt 0.7x subscript
        sp(' to keep variance bounded when projecting', 265, 120, 10, 239, 'fReg'),
        // Line 2 (by=132): d^2 and 10^{-9}
        sp('inputs with complexity ', 108, 132, 10, 102, 'fReg'),
        sp('d', 211, 132, 10, 5.2, 'fCmmi'),
        sp('2', 216.2, 128.4, 7, 3.6, 'fCmr'), // -3.6pt 0.7x superscript
        sp(' and numerical epsilon ', 221, 132, 10, 100, 'fReg'),
        sp('10', 322, 132, 10, 10, 'fCmr'),
        sp('−9', 332, 128.4, 7, 8.5, 'fCmsy'), // -3.6pt 0.7x superscript
        sp(' during optimization of layers.', 341.5, 132, 10, 162, 'fReg'),
        // Lines 3-4: continuing body prose
        sp('Across every training epoch the normalized gradients remain stable without exploding', 108, 144, 10, 396, 'fReg'),
        sp('even when sequence lengths double across multi-head attention sublayers.', 108, 156, 10, 340, 'fReg'),
      ],
    },
  };

  // 2. Tight 1.15x 4-col booktabs table with n^2 / 10^{20} superscript cells, 2-line headers & following heading.
  const tightBooktabsTable = {
    viewport: vp,
    headingNeedle: '4 Why Self-Attention',
    expectedRowCells: [
      'Self-Attention', 'O(n', 'Constant Ops', '1020 FLOPs',
      'Recurrent', 'O(n · d', 'Linear Ops', '1019 FLOPs',
      'Convolutional', 'O(k · n · d', 'Local Kernel', '1018 FLOPs',
    ],
    textContent: {
      styles,
      items: [
        // 2-line bold column headers (h=9pt, pitch=10.4pt = 1.155x)
        sp('Layer', 80, 140, 9, 26, 'fBold'),
        sp('Complexity', 206, 140, 9, 48, 'fBold'),
        sp('Sequential', 318, 140, 9, 46, 'fBold'),
        sp('Maximum', 426, 140, 9, 42, 'fBold'),

        sp('Type', 80, 150.4, 9, 22, 'fBold'),
        sp('per Layer', 206, 150.4, 9, 42, 'fBold'),
        sp('Operations', 318, 150.4, 9, 46, 'fBold'),
        sp('FLOPS', 426, 150.4, 9, 32, 'fBold'), // ALL-CAPS header cell: must NOT become kind='label'

        // Data row 0 (by=165.0)
        sp('Self-Attention', 80, 165.0, 9, 58, 'fReg'),
        sp('O(n', 206, 165.0, 9, 18, 'fCmmi'),
        sp('2', 224.2, 161.8, 6.3, 3.2, 'fCmr'),
        sp(' · d)', 227.6, 165.0, 9, 18, 'fCmmi'),
        sp('Constant Ops', 318, 165.0, 9, 54, 'fReg'),
        sp('10', 426, 165.0, 9, 9, 'fCmr'),
        sp('20', 435.2, 161.8, 6.3, 6.4, 'fCmr'),
        sp(' FLOPs', 442.0, 165.0, 9, 30, 'fReg'),

        // Data row 1 (by=175.5, pitch=10.5pt = 1.167x)
        sp('Recurrent', 80, 175.5, 9, 42, 'fReg'),
        sp('O(n · d', 206, 175.5, 9, 28, 'fCmmi'),
        sp('2', 234.2, 172.3, 6.3, 3.2, 'fCmr'),
        sp(')', 237.6, 175.5, 9, 4, 'fCmr'),
        sp('Linear Ops', 318, 175.5, 9, 46, 'fReg'),
        sp('10', 426, 175.5, 9, 9, 'fCmr'),
        sp('19', 435.2, 172.3, 6.3, 6.4, 'fCmr'),
        sp(' FLOPs', 442.0, 175.5, 9, 30, 'fReg'),

        // Data row 2 (by=186.0, pitch=10.5pt = 1.167x)
        sp('Convolutional', 80, 186.0, 9, 56, 'fReg'),
        sp('O(k · n · d', 206, 186.0, 9, 40, 'fCmmi'),
        sp('2', 246.2, 182.8, 6.3, 3.2, 'fCmr'),
        sp(')', 249.6, 186.0, 9, 4, 'fCmr'),
        sp('Local Kernel', 318, 186.0, 9, 52, 'fReg'),
        sp('10', 426, 186.0, 9, 9, 'fCmr'),
        sp('18', 435.2, 182.8, 6.3, 6.4, 'fCmr'),
        sp(' FLOPs', 442.0, 186.0, 9, 30, 'fReg'),

        // Following section heading & body prose strictly below table
        sp('4 Why Self-Attention', 80, 218, 12, 120, 'fBold'),
        sp('In this section we compare various aspects of self-attention layers to recurrent layers.', 80, 236, 10, 390, 'fReg'),
      ],
    },
  };

  // 3. Multi-function display equations (MultiHead + where head_i), split exponent PE, and flush-left inline-math tail.
  const equationsAndInlineTail = {
    viewport: vp,
    textContent: {
      styles,
      items: [
        // Lead-in prose
        sp('Multi-head attention allows the model to jointly attend to information from different', 108, 110, 10, 390, 'fReg'),
        sp('representation subspaces at different positions:', 108, 122, 10, 210, 'fReg'),

        // Multi-function display equation 1 (centered)
        sp('MultiHead(Q, K, V ) = Concat(head', 176, 148, 10, 142, 'fCmr'),
        sp('1', 318.2, 150, 7, 3.6, 'fCmr'),
        sp(', ..., head', 322, 148, 10, 40, 'fCmr'),
        sp('h', 362.2, 150, 7, 4.2, 'fCmmi'),
        sp(')W', 366.8, 148, 10, 13, 'fCmmi'),
        sp('O', 380, 144.4, 7, 5.2, 'fCmmi'),

        // Continuation line: where head_i = Attention(...)
        sp('where head', 188, 164, 10, 48, 'fCmr'),
        sp('i', 236.2, 166, 7, 2.8, 'fCmmi'),
        sp(' = Attention(QW', 240, 164, 10, 72, 'fCmr'),
        sp('Q', 312.2, 160.4, 7, 5.4, 'fCmmi'),
        sp('i', 312.2, 166, 7, 2.8, 'fCmmi'),
        sp(', KW', 318, 164, 10, 24, 'fCmmi'),
        sp('K', 342.2, 160.4, 7, 5.6, 'fCmmi'),
        sp('i', 342.2, 166, 7, 2.8, 'fCmmi'),
        sp(', V W', 348, 164, 10, 26, 'fCmmi'),
        sp('V', 374.2, 160.4, 7, 5.2, 'fCmmi'),
        sp('i', 374.2, 166, 7, 2.8, 'fCmmi'),
        sp(')', 380, 164, 10, 4, 'fCmr'),

        // Display equation 2 with elevated split exponent 2i/d_model (Roman 2, /, model as in real LaTeX \mathrm{model})
        sp('PE', 196, 200, 10, 13, 'fCmr'),
        sp('(pos,2i)', 209.2, 202, 7, 28, 'fCmmi'),
        sp(' = sin(pos / 10000', 238, 200, 10, 82, 'fCmr'),
        sp('2', 320.2, 194.5, 7, 3.6, 'fCmr'), // -5.5pt elevated exponent
        sp('i', 323.8, 194.5, 7, 2.8, 'fCmmi'),
        sp('/', 326.8, 194.5, 7, 3.6, 'fCmr'),
        sp('d', 330.4, 194.5, 7, 4.0, 'fCmmi'),
        sp('model', 334.6, 196.0, 5.5, 18, 'fCmr'),
        sp(')', 355, 200, 10, 4, 'fCmr'),

        // Flush-left prose paragraph ending in an inline math tail below a non-terminal line
        sp('We varied the learning rate over the course of training according to the schedule, increasing', 108, 238, 10, 396, 'fReg'),
        sp('the learning rate linearly for the first warmup steps and decreasing it proportionally using', 108, 250, 10, 394, 'fReg'),
        sp('warmup_steps = 4000.', 108, 262, 10, 96, 'fReg'),
      ],
    },
  };

  // 4. Dropped isNoiseText cells (O(1), 28.4) sitting right below prose/header blocks as invisible slack obstacles.
  const droppedNoiseObstacles = {
    viewport: vp,
    o1TopY: 128 - 8.8, // 119.2
    numTopY: 128 - 8.8, // 119.2
    o1Box: { x: 120, y: 128 - 8.8, w: 22, h: 11 },
    numBox: { x: 262, y: 128 - 8.8, w: 20, h: 11 },
    textContent: {
      styles,
      items: [
        // Column 1: header above dropped O(1)
        sp('Sequential Operations', 90, 110, 10, 105, 'fBold'),
        sp('O(1)', 120, 128, 10, 22, 'fCmmi'),
        // Column 2: header above dropped numeric cell 28.4
        sp('BLEU Score', 250, 110, 10, 68, 'fBold'),
        sp('28.4', 262, 128, 10, 20, 'fCmr'),
        // Column 3: unobstructed control block (empty space down to y=320)
        sp('Unobstructed Summary', 400, 110, 10, 110, 'fReg'),
        // Lower body paragraph far below so page is solidly born-digital
        sp('Lower section body paragraph describing evaluation protocol across translation benchmarks.', 90, 340, 10, 410, 'fReg'),
      ],
    },
  };

  // 5. Font hint cases under generic pdf.js style.fontFamily === 'sans-serif'.
  const fontHintCases = [
    { name: 'NimbusRomNo9L-Regu', fontName: 'g_d0_f1', style: styles.fReg, exp: { family: 'serif', bold: false, italic: false, isMathFont: false } },
    { name: 'NimbusRomNo9L-Medi', fontName: 'g_d0_f2', style: styles.fBold, exp: { family: 'serif', bold: true, italic: false, isMathFont: false } },
    { name: 'NimbusRomNo9L-ReguItal', fontName: 'g_d0_f3', style: styles.fItal, exp: { family: 'serif', bold: false, italic: true, isMathFont: false } },
    { name: 'CMR10', fontName: 'g_d0_f4', style: styles.fCmr, exp: { family: 'serif', bold: false, italic: false, isMathFont: false } },
    { name: 'CMBX10', fontName: 'g_d0_f5', style: styles.fCmbx, exp: { family: 'serif', bold: true, italic: false, isMathFont: false } },
    { name: 'CMTI10', fontName: 'g_d0_f6', style: styles.fCmti, exp: { family: 'serif', bold: false, italic: true, isMathFont: false } },
    { name: 'CMBSY10', fontName: 'g_d0_f7', style: styles.fCmbsy, exp: { family: 'serif', bold: true, italic: false, isMathFont: true } },
  ];

  // 6. Born-digital tier preservation (12pt heading, 10pt body, 9pt footnote) + inferAlign center floor.
  const digitalTiersAndAlign = {
    viewport: vp,
    textContent: {
      styles,
      items: [
        // Genuinely centered 2-line 14pt title (lSpread=56, rSpread=56, cSpread=0 -> MUST stay align='center')
        sp('Attention Mechanisms for Neural Sequence Modeling', 180, 56, 14, 252, 'fBold'),
        sp('An Empirical Architecture Study', 236, 74, 14, 140, 'fBold'),
        // 12pt section heading
        sp('3 Model Architecture', 108, 114, 12, 128, 'fBold'),
        // 10pt full-width 4-line justified prose with tiny sub-point overhang jitter (lSpread=0.8pt, rSpread=0.8pt, cSpread=0.1pt)
        sp('Most competitive neural sequence transduction models have an encoder-decoder structure.', 107.6, 138, 10, 396.8, 'fReg'),
        sp('Here the encoder maps an input sequence of symbol representations to continuous vectors.', 108.0, 150, 10, 396.0, 'fReg'),
        sp('Given the continuous representations, the decoder generates an output sequence one step', 108.4, 162, 10, 395.2, 'fReg'),
        sp('at a time while consuming the previously generated symbols as additional model input.', 108.0, 174, 10, 396.0, 'fReg'),
        // 9pt 2-line footnote far below
        sp('1Equal contribution. Author ordering was determined randomly; both authors designed the', 108, 690, 9, 360, 'fReg'),
        sp('core experiments and verified all ablation results on standard benchmarks.', 108, 701, 9, 310, 'fReg'),
      ],
    },
    directTierBlocks: [
      { id: 0, kind: 'prose', source: 'pdf', lines: [{}], size: 12.0, lineHeight: 1.24, pitch: 14.9, hasPitch: false },
      { id: 1, kind: 'prose', source: 'pdf', lines: [{}, {}, {}, {}], size: 10.0, lineHeight: 1.20, pitch: 12.0, hasPitch: true },
      { id: 2, kind: 'prose', source: 'pdf', lines: [{}, {}, {}], size: 10.0, lineHeight: 1.20, pitch: 12.0, hasPitch: true },
      { id: 3, kind: 'prose', source: 'pdf', lines: [{}, {}], size: 9.0, lineHeight: 1.22, pitch: 11.0, hasPitch: true },
    ],
  };

  return {
    inlineScriptsProse,
    tightBooktabsTable,
    equationsAndInlineTail,
    droppedNoiseObstacles,
    fontHintCases,
    digitalTiersAndAlign,
  };
}

export function makePhase8RealBookOcrFixtures() {
  // 1. Tightly-leaded 10-line OCR paragraph (h=18pt, pitch=15pt -> 3pt raw overlap) + a)/b)/c) guard.
  const pageW = 595, pageH = 842;
  const canvasW = 1190, canvasH = 1684; // 2x scale (sx = sy = 0.5)
  const ptToPx = (x0, y0, x1, y1, text, score = 0.98) => ({
    text,
    score,
    x0: x0 * 2,
    y0: y0 * 2,
    x1: x1 * 2,
    y1: y1 * 2,
  });

  const tightTexts = [
    'La progression régulière repose sur une préparation phy-',
    'sique méthodique qui respecte la récupération complète-',
    'ment adaptée au rythme individuel de chaque pratiquant',
    'afin de construire une endurance solide et systémati-',
    'quement mesurée au fil des séances hebdomadaires sans',
    'brûler les étapes essentielles de la charge progres-',
    'sive ni compromettre la stabilité articulaire et équili-',
    'brée du buste pendant les mouvements polyarticulaires',
    'exécutés à amplitude contrôlée avec une respiration',
    'calme et régulière du début à la fin.',
  ];
  const tightItems = tightTexts.map((t, idx) => {
    const y0 = 120 + idx * 15; // pitch = 15pt
    const y1 = y0 + 18;        // h = 18pt -> 3pt raw overlap with next line!
    const x1 = idx === tightTexts.length - 1 ? 330 : 518;
    return ptToPx(72, y0, x1, y1, t);
  });
  // Add a wide multi-choice prompt + a)/b)/c) row lower on the page to guard against swallowing regressions.
  const multiChoiceItems = [
    ptToPx(72, 420, 518, 438, 'Comment évaluez-vous la difficulté globale de cette série ?'),
    ptToPx(72, 444, 196, 462, 'a) très difficile'),
    ptToPx(232, 444, 354, 462, 'b) assez dur'),
    ptToPx(394, 444, 496, 462, 'c) facile'),
  ];

  // 2. OCR extreme-edge scanner-URL footer (h=14pt, cy=0.989*H) with body + standalone.
  const footerCy = pageH * 0.989; // 832.738
  const footerY0 = footerCy - 7;  // h = 14pt -> >11pt digital cutoff!
  const footerY1 = footerCy + 7;
  const ocrScannerUrlWithBody = {
    canvasW,
    canvasH,
    pageW,
    pageH,
    items: [
      ptToPx(72, 160, 510, 176, 'Maintenez un rythme contrôlé pendant chaque répétition complète.'),
      ptToPx(72, 180, 508, 196, 'Gardez le dos droit et respirez calmement entre les séries.'),
      ptToPx(72, 420, 490, 434, 'Consultez www.example.org/guide pour vérifier les repères visuels.'),
      ptToPx(130, footerY0, 465, footerY1, 'www.scanpapyrus.com - Scan document to PDF'),
    ],
  };
  const ocrScannerUrlEdgeOnly = {
    canvasW,
    canvasH,
    pageW,
    pageH,
    items: [
      ptToPx(140, 5.0, 450, 18.5, 'https://www.scanpapyrus.com - Trial Edition'), // h=13.5pt, cy=0.014*H
      ptToPx(130, footerY0, 465, footerY1, 'www.scanpapyrus.com - Scan document to PDF'),
    ],
  };

  // 3. Wide (w > 0.45*pageW) 4-line stacked dark brushstroke OCR callout vs narrow POSITION BASSE label.
  const brushPageW = 594, brushPageH = 841;
  const brushCanvasW = 1188, brushCanvasH = 1682;
  const bPt = (x0, y0, x1, y1, text) => ({
    text,
    score: 0.98,
    x0: x0 * 2,
    y0: y0 * 2,
    x1: x1 * 2,
    y1: y1 * 2,
  });
  const wideDarkBrushstroke = {
    canvasW: brushCanvasW,
    canvasH: brushCanvasH,
    pageW: brushPageW,
    pageH: brushPageH,
    items: [
      // Narrow dark badge (w=110pt = 18.5% pageW) -> MUST stay kind='label'
      bPt(60, 120, 170, 136, 'POSITION BASSE'),
      // White-paper body prose above
      bPt(72, 220, 510, 234, 'Descendez lentement en contrôlant la phase excentrique du mouvement.'),
      bPt(72, 238, 492, 252, 'Remontez ensuite sans à-coup tout en conservant le gainage abdominal.'),
      // Wide 4-line stacked dark brushstroke callout (w=310..405pt > 0.45*594=267.3pt) -> MUST cluster into 1 prose block!
      bPt(80, 560, 485, 574, 'Maintenez toujours le buste droit et les épaules basses'),
      bPt(80, 578, 482, 592, 'pendant toute la durée du mouvement pour protéger le dos'),
      bPt(80, 596, 484, 610, 'et favoriser une contraction régulière des muscles profonds'),
      bPt(80, 614, 390, 628, 'sans jamais bloquer votre respiration naturelle.'),
    ],
    isDarkFn: (rectPx) => {
      const yPt = rectPx.y / 2;
      // Dark on narrow badge (y ~120..136) and on the 4-line wide brushstroke callout (y ~560..628)
      return (yPt >= 115 && yPt <= 145) || (yPt >= 555 && yPt <= 635);
    },
  };

  return {
    tightLeadingOcr: {
      canvasW,
      canvasH,
      pageW,
      pageH,
      items: [...tightItems, ...multiChoiceItems],
      expectedJoinedWords: ['physique', 'complètement', 'systématiquement', 'progressive', 'équilibrée'],
    },
    ocrScannerUrlWithBody,
    ocrScannerUrlEdgeOnly,
    wideDarkBrushstroke,
  };
}

export function makePhase8TallCoverColorFixture() {
  const buildTallCover = (coverRgb, seed) => {
    const w = 420, h = 320;
    const rgba = makeSolidRgba(w, h, [238, 222, 206]);
    // Heterogeneous cover artwork above (y < 118) and below (y >= 209) so outer perimeter ring fails evalCluster.
    paintRect(rgba, w, h, { x: 0, y: 0, w: 140, h: 118 }, [246, 244, 240]);
    paintRect(rgba, w, h, { x: 140, y: 0, w: 140, h: 118 }, [206, 98, 122]);
    paintRect(rgba, w, h, { x: 280, y: 0, w: 140, h: 118 }, [232, 212, 186]);
    paintRect(rgba, w, h, { x: 0, y: 209, w: 160, h: 111 }, [218, 178, 154]);
    paintRect(rgba, w, h, { x: 160, y: 209, w: 120, h: 111 }, [248, 246, 242]);
    paintRect(rgba, w, h, { x: 280, y: 209, w: 140, h: 111 }, [192, 86, 108]);

    // Mid-tone colored cover band behind the tall h=87px display headline (including side margins).
    paintRect(rgba, w, h, { x: 0, y: 118, w, h: 91 }, coverRgb);
    const rng = createRng(seed);
    for (let y = 118; y < 209; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const d = Math.round((rng() * 2 - 1) * 7);
        rgba[o] = Math.max(0, Math.min(255, coverRgb[0] + d));
        rgba[o + 1] = Math.max(0, Math.min(255, coverRgb[1] + d));
        rgba[o + 2] = Math.max(0, Math.min(255, coverRgb[2] + d));
      }
    }
    const box = { x: 40, y: 120, w: 340, h: 87 };
    const lineBoxesPx = [{ x: 44, y: 124, w: 332, h: 79 }];
    // Crisp white display headline strokes (~20% coverage)
    paintStripes(rgba, w, h, { x: 46, y: 132, w: 328, h: 64 }, [250, 250, 248], 5, 1);
    return { rgba, w, h, box, lineBoxesPx, targetRgb: coverRgb };
  };

  // Guardrail fixtures: tall h=87px boxes on chaotic checkerboard & bright steep photo gradient.
  const chkW = 200, chkH = 180;
  const tallChecker = makeSolidRgba(chkW, chkH, [0, 0, 0]);
  paintCheckerboard(tallChecker, chkW, chkH, [20, 120, 220], [235, 65, 30], 2);

  const gradW = 200, gradH = 180;
  const tallSteepGrad = makeSolidRgba(gradW, gradH, [0, 0, 0]);
  paintVerticalGradient(tallSteepGrad, gradW, gradH, [25, 55, 175], [240, 195, 45]);

  return {
    tallTealCover: buildTallCover([36, 134, 128], 8081),  // rgbLum=104.0 (mid-tone teal, lum 85..110)
    tallSlateCover: buildTallCover([48, 112, 138], 8082), // rgbLum=95.8 (mid-tone steel-teal, lum 85..110)
    tallChecker: {
      rgba: tallChecker,
      w: chkW,
      h: chkH,
      box: { x: 24, y: 40, w: 152, h: 87 },
      lineBoxesPx: [{ x: 28, y: 44, w: 144, h: 79 }],
    },
    tallSteepGrad: {
      rgba: tallSteepGrad,
      w: gradW,
      h: gradH,
      box: { x: 24, y: 40, w: 152, h: 87 },
      lineBoxesPx: [{ x: 28, y: 44, w: 144, h: 79 }],
    },
  };
}

export function makePhase8GlossaryOcrNoiseFixture() {
  const pages = [
    {
      page: 1,
      blocks: [
        { id: 0, kind: 'label', text: '@mphora', size: 12, bold: true },
        { id: 1, kind: 'label', text: '8O EXERCICES', size: 13, bold: true },
        { id: 2, kind: 'label', text: '0PTIMAL GAIN', size: 12, bold: true },
        { id: 3, kind: 'label', text: 'VARIANTE 1', size: 11, bold: true },
        { id: 4, kind: 'label', text: 'NIVEAU 2', size: 11, bold: true },
        { id: 5, kind: 'label', text: 'POSITION BASSE', size: 11, bold: true },
        { id: 6, kind: 'prose', text: 'TESTS CUISSES', size: 16, bold: true },
      ],
    },
    {
      page: 36,
      blocks: [
        { id: 0, kind: 'label', text: '@mphora', size: 12, bold: true },
        { id: 1, kind: 'label', text: '8O EXERCICES', size: 13, bold: true },
        { id: 2, kind: 'label', text: '0PTIMAL GAIN', size: 12, bold: true },
        { id: 3, kind: 'prose', text: 'a) très dur ?', size: 10.5, bold: false },
        { id: 4, kind: 'prose', text: 'b) assez facile ?', size: 10.5, bold: false },
        { id: 5, kind: 'prose', text: 'c) facile ?', size: 10.5, bold: false },
        { id: 6, kind: 'label', text: 'NIVEAU 2', size: 11, bold: true },
        { id: 7, kind: 'label', text: 'Position basse', size: 11, bold: true },
      ],
    },
    {
      page: 118,
      blocks: [
        { id: 0, kind: 'prose', text: 'a) très dur ?', size: 10.5, bold: false },
        { id: 1, kind: 'prose', text: 'b) assez facile ?', size: 10.5, bold: false },
        { id: 2, kind: 'prose', text: 'c) facile ?', size: 10.5, bold: false },
        { id: 3, kind: 'label', text: 'POSITION BASSE', size: 11, bold: true },
        { id: 4, kind: 'prose', text: 'TESTS CUISSES', size: 16, bold: true },
      ],
    },
    {
      page: 442,
      blocks: [
        { id: 0, kind: 'prose', text: 'a) très dur ?', size: 10.5, bold: false },
        { id: 1, kind: 'prose', text: 'c) facile ?', size: 10.5, bold: false },
      ],
    },
  ];
  return {
    pages,
    bannedNormKeys: [
      'mphora',
      '8o exercices',
      '0ptimal gain',
      'a tres dur',
      'b assez facile',
      'c facile',
    ],
    requiredNormKeys: [
      'variante 1',
      'niveau 2',
      'position basse',
      'tests cuisses',
    ],
  };
}

export async function buildPhase8LabelSafetyFixture() {
  const pageW = 594, pageH = 841;
  const dUpright = await PDFDocument.create();
  dUpright.addPage([pageW, pageH]);
  const uprightBytes = await dUpright.save();

  const dRot180 = await PDFDocument.create();
  const pRot = dRot180.addPage([595, 842]);
  pRot.setRotation(degrees(180));
  const rot180Bytes = await dRot180.save();

  const wideLabelBlock = {
    id: 1,
    kind: 'label',
    box: { x: 60, y: 120, w: 407, h: 18 },
    size: 11,
    bold: true,
    family: 'sans',
    align: 'center',
    tr: 'Maintain a neutral spine and steady breathing throughout every single repetition and alignment',
    bg: { bg: [28, 30, 34], fg: [252, 252, 250], confident: true },
  };

  const narrowLabelBlock = {
    id: 2,
    kind: 'label',
    box: { x: 100, y: 200, w: 45, h: 16 },
    size: 10,
    bold: true,
    family: 'sans',
    align: 'center',
    tr: 'FLEXIBILITY GUIDE',
    bg: { bg: [28, 30, 34], fg: [252, 252, 250], confident: true },
  };

  return {
    pageW,
    pageH,
    uprightBytes,
    rot180Bytes,
    wideLabelBlock,
    narrowLabelBlock,
    widePageMap: new Map([[1, [wideLabelBlock]]]),
    narrowPageMap: new Map([[1, [narrowLabelBlock]]]),
  };
}
