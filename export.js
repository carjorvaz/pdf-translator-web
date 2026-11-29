// Non-destructive vector PDF export via vendored pdf-lib (original compressed image
// streams stay untouched). Mirrors native font family, bold/italic, calibrated size/lineHeight,
// alignment (left/center/right/justify), first-line indent, and sampled bg/ink colors.
import { PDFDocument, StandardFonts, rgb } from './vendor/pdf-lib.esm.min.js';
import { computeSafeSlack, coordinateTierSizes } from './layout.js';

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

function wrapLines(text, font, size, maxW, firstIndent = 0) {
  const words = winAnsi(text).split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  for (const w of words) {
    const avail = out.length === 0 ? Math.max(24, maxW - firstIndent) : maxW;
    const cand = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(cand, size) <= avail) cur = cand;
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

async function embedFontSet(pdfDoc) {
  return {
    serif: await pdfDoc.embedFont(StandardFonts.TimesRoman),
    serifBold: await pdfDoc.embedFont(StandardFonts.TimesRomanBold),
    serifItalic: await pdfDoc.embedFont(StandardFonts.TimesRomanItalic),
    serifBoldItalic: await pdfDoc.embedFont(StandardFonts.TimesRomanBoldItalic),
    sans: await pdfDoc.embedFont(StandardFonts.Helvetica),
    sansBold: await pdfDoc.embedFont(StandardFonts.HelveticaBold),
    sansItalic: await pdfDoc.embedFont(StandardFonts.HelveticaOblique),
    sansBoldItalic: await pdfDoc.embedFont(StandardFonts.HelveticaBoldOblique),
    mono: await pdfDoc.embedFont(StandardFonts.Courier),
    monoBold: await pdfDoc.embedFont(StandardFonts.CourierBold),
  };
}

function pickFont(fonts, block, fontPref = 'auto') {
  const fam = block.kind === 'label'
    ? 'sans'
    : (fontPref === 'serif' || fontPref === 'sans' ? fontPref : (block.family || 'serif'));
  const bold = !!(block.bold || block.kind === 'label' || block.bg?.inverted);
  const italic = !!block.italic;
  if (fam === 'mono') return bold ? fonts.monoBold : fonts.mono;
  if (fam === 'sans') {
    if (bold && italic) return fonts.sansBoldItalic;
    if (bold) return fonts.sansBold;
    if (italic) return fonts.sansItalic;
    return fonts.sans;
  }
  if (bold && italic) return fonts.serifBoldItalic;
  if (bold) return fonts.serifBold;
  if (italic) return fonts.serifItalic;
  return fonts.serif;
}

function drawJustifiedLine(page, line, { x, y, width, size, font, color }) {
  const words = line.split(' ').filter(Boolean);
  if (words.length <= 1) {
    page.drawText(line, { x, y, size, font, color });
    return;
  }
  const wordsW = words.reduce((s, w) => s + font.widthOfTextAtSize(w, size), 0);
  const gap = (width - wordsW) / (words.length - 1);
  // Guard against overly stretched rivers on short lines
  if (gap <= 0 || gap > size * 1.4) {
    page.drawText(line, { x, y, size, font, color });
    return;
  }
  let cx = x;
  for (const w of words) {
    page.drawText(w, { x: cx, y, size, font, color });
    cx += font.widthOfTextAtSize(w, size) + gap;
  }
}

function fitProseForPdf(b, font, maxH) {
  const pad = 2;
  const innerW = Math.max(12, b.box.w - pad * 2);
  const lh = Math.max(1.1, Math.min(1.55, b.lineHeight || 1.24));
  const indent = b.indent && b.indent > 0 && b.indent < innerW * 0.3 ? b.indent : 0;
  let size = Math.max(5.5, Math.min(28, b.size || 10.5));
  let lines = [];
  for (; size > 5.5; size -= 0.4) {
    lines = wrapLines(b.tr, font, size, innerW, indent);
    if (lines.length * size * lh <= maxH - pad + 1) break;
  }
  if (!lines.length) lines = wrapLines(b.tr, font, size, innerW, indent);
  return { size, lines, lh, indent, innerW, pad };
}

function drawBlockOverlays(page, blocks, { ox, oy, pageH, fonts, fontPref = 'auto' }) {
  const translated = (blocks || []).filter((b) => b.tr && b.tr.trim());
  if (!translated.length) return;

  // Compute safe vertical slack + coordinated tier sizes matching DOM overlay parity.
  const slack = computeSafeSlack(blocks, pageH);
  const fittedById = new Map();
  const layouts = new Map();
  for (const b of translated) {
    if (b.kind !== 'prose') continue;
    const font = pickFont(fonts, b, fontPref);
    const maxH = b.box.h + (slack.get(b.id) || 0);
    const fit = fitProseForPdf(b, font, maxH);
    fittedById.set(b.id, fit.size);
    layouts.set(b.id, { font, maxH, fit });
  }
  const coordinated = coordinateTierSizes(translated, fittedById, 0.82);
  for (const b of translated) {
    if (b.kind !== 'prose') continue;
    const entry = layouts.get(b.id);
    const target = coordinated.get(b.id);
    if (entry && target !== undefined && Math.abs(target - entry.fit.size) > 0.05) {
      const { pad, innerW, lh, indent } = entry.fit;
      const lines = wrapLines(b.tr, entry.font, target, innerW, indent);
      entry.fit = { size: target, lines, lh, indent, innerW, pad };
    }
  }

  // Phase 1: draw all background covers first (expanding height only if prose used safe slack,
  // and preserving split top-banner/bottom-paper seams cleanly).
  for (const b of translated) {
    const x = ox + b.box.x;
    const yTop = oy + pageH - b.box.y;
    const split = b.bg?.splitBg;
    if (split) {
      const topH = b.box.h * split.seamRatio;
      const botH = b.box.h - topH;
      page.drawRectangle({ x, y: yTop - topH, width: b.box.w, height: topH, color: toRgb(split.top, [156, 159, 161]) });
      page.drawRectangle({ x, y: yTop - b.box.h, width: b.box.w, height: botH, color: toRgb(split.bottom, [255, 255, 255]) });
      continue;
    }
    const bg = toRgb(b.bg?.bg, [252, 251, 248]);
    let coverH = b.box.h;
    const entry = layouts.get(b.id);
    if (entry) {
      const neededH = entry.fit.lines.length * entry.fit.size * entry.fit.lh + entry.fit.pad * 2;
      if (neededH > b.box.h) coverH = Math.min(entry.maxH, neededH);
    }
    page.drawRectangle({ x, y: yTop - coverH, width: b.box.w, height: coverH, color: bg });
  }

  // Phase 2: draw fitted vector text on top honoring harmonized page typography.
  for (const b of translated) {
    const x = ox + b.box.x;
    const w = b.box.w;
    const h = b.box.h;
    const yTop = oy + pageH - b.box.y;
    const fg = toRgb(b.bg?.fg, [22, 22, 24]);
    const text = winAnsi(b.tr);
    if (!text) continue;

    if (b.kind === 'label') {
      const font = pickFont(fonts, b, fontPref);
      const split = b.bg?.splitBg;
      const topOffset = split ? h * split.seamRatio : 0;
      const availH = h - topOffset;
      let size = Math.max(5.5, Math.min((b.size || 10) * 1.05, availH * 0.84));
      while (size > 5 && font.widthOfTextAtSize(text, size) > w - 4) size -= 0.4;
      const tw = font.widthOfTextAtSize(text, size);
      page.drawText(text, {
        x: x + Math.max(2, (w - tw) / 2),
        y: (yTop - topOffset) - availH / 2 - size * 0.34,
        size,
        font,
        color: fg,
      });
    } else {
      const { font, fit } = layouts.get(b.id);
      const { size, lines, lh, indent, innerW, pad } = fit;
      let y = yTop - pad - size * 0.86;
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx];
        const lineIndent = idx === 0 ? indent : 0;
        const lw = font.widthOfTextAtSize(line, size);
        if (b.align === 'justify' && idx < lines.length - 1) {
          drawJustifiedLine(page, line, {
            x: x + pad + lineIndent,
            y,
            width: innerW - lineIndent,
            size,
            font,
            color: fg,
          });
        } else {
          let lx = x + pad + lineIndent;
          if (b.align === 'center') lx = x + Math.max(pad, (w - lw) / 2);
          else if (b.align === 'right') lx = x + Math.max(pad, w - pad - lw);
          page.drawText(line, { x: lx, y, size, font, color: fg });
        }
        y -= size * lh;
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
export async function exportPdf(originalBytes, pageMap, { mode = 'overlay', title = '', fontPref = 'auto', renderFallbackPage = null, pageCount = 0 } = {}) {
  try {
    const srcDoc = await PDFDocument.load(originalBytes);
    if (mode === 'spread') return await buildSpread(srcDoc, pageMap, title, fontPref);

    if (title) srcDoc.setTitle(winAnsi(title));
    const fonts = await embedFontSet(srcDoc);
    const pages = srcDoc.getPages();
    for (let i = 0; i < pages.length; i++) {
      const blocks = getPageBlocksFor(pageMap, i + 1);
      if (!blocks?.length) continue;
      const page = pages[i];
      const box = page.getCropBox() || page.getMediaBox();
      drawBlockOverlays(page, blocks, { ox: box.x, oy: box.y, pageH: box.height, fonts, fontPref });
    }
    return await srcDoc.save();
  } catch (err) {
    if (!renderFallbackPage || !pageCount) throw err;
    return await exportJpegFallback(pageCount, pageMap, { title, fontPref, renderFallbackPage });
  }
}

async function buildSpread(srcDoc, pageMap, title, fontPref) {
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const fonts = await embedFontSet(out);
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
      drawBlockOverlays(page, blocks, { ox: w, oy: 0, pageH: h, fonts, fontPref });
    }
  }
  return out.save();
}

async function exportJpegFallback(pageCount, pageMap, { title, fontPref, renderFallbackPage }) {
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const fonts = await embedFontSet(out);

  for (let n = 1; n <= pageCount; n++) {
    const { jpegBytes, width, height } = await renderFallbackPage(n);
    const jpg = await out.embedJpg(jpegBytes);
    const page = out.addPage([width, height]);
    page.drawImage(jpg, { x: 0, y: 0, width, height });
    const blocks = getPageBlocksFor(pageMap, n);
    if (blocks?.length) {
      drawBlockOverlays(page, blocks, { ox: 0, oy: 0, pageH: height, fonts, fontPref });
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
