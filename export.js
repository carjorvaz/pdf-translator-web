// Non-destructive vector PDF export via vendored pdf-lib (original compressed image
// streams stay untouched). Falls back to JPEG (q=0.82) rasterization only if loading fails.
import { PDFDocument, StandardFonts, rgb } from './vendor/pdf-lib.esm.min.js';

const WINANSI_EXTRA = new Set([
  0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160,
  0x2039, 0x0152, 0x017D, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
  0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x017E, 0x0178,
]);

const CHAR_MAP = {
  0x2261: 'E', // ≡ stylized E
  0x2212: '-', // − minus sign
  0x00A0: ' ', // NBSP
  0x4E00: '1', 0x4E8C: '2', 0x4E09: '3', 0x56DB: '4', 0x4E94: '5',
  0x516D: '6', 0x4E03: '7', 0x516B: '8', 0x4E5D: '9', 0x5341: '10',
};

function isWinAnsi(cp) {
  return cp === 9 || cp === 10 || cp === 13 || (cp >= 32 && cp <= 126) || (cp >= 160 && cp <= 255) || WINANSI_EXTRA.has(cp);
}

// Sanitize text for WinAnsi standard fonts; falls back via NFD base char before dropping.
export function winAnsi(text) {
  let out = '';
  for (const ch of String(text || '')) {
    const cp = ch.codePointAt(0);
    if (isWinAnsi(cp)) out += ch;
    else if (CHAR_MAP[cp]) out += CHAR_MAP[cp];
    else {
      const base = ch.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      for (const b of base) {
        if (isWinAnsi(b.codePointAt(0))) out += b;
      }
    }
  }
  return out;
}

function wrapLines(text, font, size, maxW) {
  const words = winAnsi(text).split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  for (const w of words) {
    const cand = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(cand, size) <= maxW) cur = cand;
    else {
      if (cur) out.push(cur);
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function toRgb(arr, fallback) {
  const c = Array.isArray(arr) && arr.length === 3 ? arr : fallback;
  return rgb(c[0] / 255, c[1] / 255, c[2] / 255);
}

function drawBlockOverlays(page, blocks, { ox, oy, pageH, serif, bold }) {
  const translated = (blocks || []).filter((b) => b.tr && b.tr.trim());
  if (!translated.length) return;

  // Phase 1: draw all background covers first so adjacent text never gets covered.
  for (const b of translated) {
    const x = ox + b.box.x;
    const yTop = oy + pageH - b.box.y;
    const bg = toRgb(b.bg?.bg, [252, 251, 248]);
    page.drawRectangle({ x, y: yTop - b.box.h, width: b.box.w, height: b.box.h, color: bg });
  }

  // Phase 2: draw fitted vector text on top.
  for (const b of translated) {
    const x = ox + b.box.x;
    const w = b.box.w;
    const h = b.box.h;
    const yTop = oy + pageH - b.box.y;
    const fg = toRgb(b.bg?.fg, [22, 22, 24]);
    const text = winAnsi(b.tr);
    if (!text) continue;

    if (b.kind === 'label') {
      let size = Math.max(5.5, Math.min(b.size * 0.82, h * 0.72));
      while (size > 5 && bold.widthOfTextAtSize(text, size) > w - 4) size -= 0.4;
      const tw = bold.widthOfTextAtSize(text, size);
      page.drawText(text, {
        x: x + Math.max(2, (w - tw) / 2),
        y: yTop - h / 2 - size * 0.34,
        size,
        font: bold,
        color: fg,
      });
    } else {
      const pad = 2;
      const innerW = Math.max(12, w - pad * 2);
      let size = Math.max(5.5, Math.min(24, b.size * 0.96));
      let lines = [];
      for (; size > 5.5; size -= 0.5) {
        lines = wrapLines(text, serif, size, innerW);
        if (lines.length * size * 1.32 <= h - pad) break;
      }
      if (!lines.length) lines = wrapLines(text, serif, size, innerW);
      let y = yTop - pad - size * 0.88;
      for (const line of lines) {
        const lw = serif.widthOfTextAtSize(line, size);
        const lx = b.align === 'center' ? x + Math.max(pad, (w - lw) / 2) : x + pad;
        page.drawText(line, { x: lx, y, size, font: serif, color: fg });
        y -= size * 1.32;
      }
    }
  }
}

function getPageBlocksFor(pageMap, n) {
  if (!pageMap) return null;
  return pageMap instanceof Map ? pageMap.get(n) : pageMap[n];
}

// Primary non-destructive vector overlay (or side-by-side spread sharing the original page XObject).
// Falls back to JPEG (q=0.82) rasterization only if PDFDocument.load fails on encrypted/corrupt PDFs.
export async function exportPdf(originalBytes, pageMap, { mode = 'overlay', title = '', renderFallbackPage = null, pageCount = 0 } = {}) {
  try {
    const srcDoc = await PDFDocument.load(originalBytes);
    if (mode === 'spread') return await buildSpread(srcDoc, pageMap, title);

    if (title) srcDoc.setTitle(winAnsi(title));
    const serif = await srcDoc.embedFont(StandardFonts.TimesRoman);
    const bold = await srcDoc.embedFont(StandardFonts.HelveticaBold);
    const pages = srcDoc.getPages();
    for (let i = 0; i < pages.length; i++) {
      const blocks = getPageBlocksFor(pageMap, i + 1);
      if (!blocks?.length) continue;
      const page = pages[i];
      const box = page.getCropBox() || page.getMediaBox();
      drawBlockOverlays(page, blocks, { ox: box.x, oy: box.y, pageH: box.height, serif, bold });
    }
    return await srcDoc.save();
  } catch (err) {
    if (!renderFallbackPage || !pageCount) throw err;
    return await exportJpegFallback(pageCount, pageMap, { title, renderFallbackPage });
  }
}

async function buildSpread(srcDoc, pageMap, title) {
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const serif = await out.embedFont(StandardFonts.TimesRoman);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);
  const srcPages = srcDoc.getPages();
  const embedded = await out.embedPages(srcPages);

  for (let i = 0; i < embedded.length; i++) {
    const ep = embedded[i];
    const w = ep.width;
    const h = ep.height;
    const page = out.addPage([w * 2, h]);
    page.drawPage(ep, { x: 0, y: 0, width: w, height: h });
    page.drawPage(ep, { x: w, y: 0, width: w, height: h });
    const blocks = getPageBlocksFor(pageMap, i + 1);
    if (blocks?.length) {
      drawBlockOverlays(page, blocks, { ox: w, oy: 0, pageH: h, serif, bold });
    }
  }
  return out.save();
}

async function exportJpegFallback(pageCount, pageMap, { title, renderFallbackPage }) {
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const serif = await out.embedFont(StandardFonts.TimesRoman);
  const bold = await out.embedFont(StandardFonts.HelveticaBold);

  for (let n = 1; n <= pageCount; n++) {
    const { jpegBytes, width, height } = await renderFallbackPage(n);
    const jpg = await out.embedJpg(jpegBytes);
    const page = out.addPage([width, height]);
    page.drawImage(jpg, { x: 0, y: 0, width, height });
    const blocks = getPageBlocksFor(pageMap, n);
    if (blocks?.length) {
      drawBlockOverlays(page, blocks, { ox: 0, oy: 0, pageH: height, serif, bold });
    }
  }
  return out.save();
}

export function downloadBytes(bytes, filename) {
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}
