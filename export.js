// Non-destructive vector PDF export via vendored pdf-lib (original compressed image
// streams stay untouched). Mirrors native font family, bold/italic, calibrated size/lineHeight,
// alignment (left/center/right/justify), first-line indent, and sampled bg/ink colors.
import {
  PDFDocument, StandardFonts, rgb, degrees,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix,
} from './vendor/pdf-lib.esm.min.js';
import { computeSafeSlack, coordinateTierSizes } from './layout.js';

const WINANSI_EXTRA = new Set([
  0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160,
  0x2039, 0x0152, 0x017D, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
  0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x017E, 0x0178,
]);

const CHAR_MAP = {
  // Whitespace & invisible control chars (StandardFonts WinAnsi cannot encode \t/\n/\r)
  0x0009: ' ', // TAB
  0x000A: ' ', // LF
  0x000D: ' ', // CR
  0x00A0: ' ', // NBSP
  0x00AD: '',  // Soft hyphen
  0x2000: ' ', 0x2001: ' ', 0x2002: ' ', 0x2003: ' ', 0x2004: ' ', 0x2005: ' ',
  0x2006: ' ', 0x2007: ' ', 0x2008: ' ', 0x2009: ' ', 0x200A: ' ',
  0x200B: '',  // ZWSP
  0x200C: '',  // ZWNJ
  0x200D: '',  // ZWJ
  0x202F: ' ', // Narrow NBSP (French punctuation)
  0x205F: ' ', // Medium mathematical space
  0x3000: ' ', // Ideographic space
  0xFEFF: '',  // BOM / ZWNBSP
  // Hyphens, dashes & math symbols
  0x2010: '-', // Hyphen
  0x2011: '-', // Non-breaking hyphen
  0x2012: '-', // Figure dash
  0x2015: '\u2014', // Horizontal bar -> em dash (WinAnsi)
  0x2212: '-', // − minus sign
  0x2261: 'E', // ≡ stylized E
  // Extended Latin letters without NFD/NFKD ASCII decomposition
  0x0110: 'D', 0x0111: 'd', // Đ / đ
  0x0126: 'H', 0x0127: 'h', // Ħ / ħ
  0x0131: 'i',              // ı dotless i
  0x0138: 'k',              // ĸ
  0x0141: 'L', 0x0142: 'l', // Ł / ł (Polish)
  0x014A: 'N', 0x014B: 'n', // Ŋ / ŋ
  0x0166: 'T', 0x0167: 't', // Ŧ / ŧ
  0x1E9E: 'SS',             // ẞ capital sharp S
  // CJK numerals 1-10
  0x4E00: '1', 0x4E8C: '2', 0x4E09: '3', 0x56DB: '4', 0x4E94: '5',
  0x516D: '6', 0x4E03: '7', 0x516B: '8', 0x4E5D: '9', 0x5341: '10',
};

const MIN_PROSE_SIZE = 5.5;
const MAX_PROSE_SIZE = 48;

function isWinAnsi(cp) {
  return (cp >= 32 && cp <= 126) || (cp >= 161 && cp <= 255 && cp !== 0x00AD) || WINANSI_EXTRA.has(cp);
}

// Sanitize text for WinAnsi standard fonts; maps control whitespace/extended Latin,
// then falls back via NFKD (ligatures + base letters) before dropping unsupported glyphs.
export function winAnsi(text) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  let out = '';
  for (const ch of src) {
    const cp = ch.codePointAt(0);
    if (Object.prototype.hasOwnProperty.call(CHAR_MAP, cp)) {
      out += CHAR_MAP[cp];
    } else if (isWinAnsi(cp)) {
      out += ch;
    } else {
      const base = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
      for (const b of base) {
        const bcp = b.codePointAt(0);
        if (Object.prototype.hasOwnProperty.call(CHAR_MAP, bcp)) out += CHAR_MAP[bcp];
        else if (isWinAnsi(bcp)) out += b;
      }
    }
  }
  return out;
}

// Returns true iff text contains non-whitespace characters unrepresentable/dropped by winAnsi
// (e.g., CJK, Arabic, Cyrillic, Greek, Hebrew, Devanagari, or mixed Latin+non-Latin text).
export function needsUnicodePlate(text) {
  const src = String(text || '').replace(/\r\n/g, '\n').normalize('NFC');
  for (const ch of src) {
    if (/\s/.test(ch)) continue;
    const cp = ch.codePointAt(0);
    if (Object.prototype.hasOwnProperty.call(CHAR_MAP, cp)) continue;
    if (isWinAnsi(cp)) continue;
    if (cp >= 0x0300 && cp <= 0x036f) continue;
    const base = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    let mapped = false;
    for (const b of base) {
      const bcp = b.codePointAt(0);
      if (Object.prototype.hasOwnProperty.call(CHAR_MAP, bcp) || isWinAnsi(bcp)) {
        mapped = true;
      } else {
        return true;
      }
    }
    if (!mapped) return true;
  }
  return false;
}

function splitLongWord(word, font, size, maxW) {
  const chunks = [];
  let cur = '';
  for (const ch of word) {
    const cand = cur + ch;
    if (cur && font.widthOfTextAtSize(cand, size) > maxW) {
      chunks.push(cur);
      cur = ch;
    } else {
      cur = cand;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

function wrapLines(text, font, size, maxW, firstIndent = 0, { breakWords = false } = {}) {
  const words = winAnsi(text).split(/\s+/).filter(Boolean);
  const out = [];
  let cur = '';
  let overflowed = false;
  for (const w of words) {
    const avail = out.length === 0 ? Math.max(24, maxW - firstIndent) : maxW;
    const cand = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(cand, size) <= avail) {
      cur = cand;
    } else {
      if (cur) out.push(cur);
      const nextAvail = out.length === 0 ? Math.max(24, maxW - firstIndent) : maxW;
      if (font.widthOfTextAtSize(w, size) > nextAvail) {
        overflowed = true;
        if (breakWords) {
          const parts = splitLongWord(w, font, size, nextAvail);
          for (let i = 0; i < parts.length - 1; i++) out.push(parts[i]);
          cur = parts.at(-1) || '';
          continue;
        }
      }
      cur = w;
    }
  }
  if (cur) out.push(cur);
  return { lines: out, overflowed };
}

function clampByte(v, fb) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.max(0, Math.min(255, n));
}

function toRgb(arr, fallback) {
  const valid = Array.isArray(arr) && arr.length === 3;
  const r = valid ? clampByte(arr[0], fallback[0]) : fallback[0];
  const g = valid ? clampByte(arr[1], fallback[1]) : fallback[1];
  const b = valid ? clampByte(arr[2], fallback[2]) : fallback[2];
  return rgb(r / 255, g / 255, b / 255);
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
  const innerW = Math.max(12, (b.box?.w || 0) - pad * 2);
  const lh = Math.max(1.1, Math.min(1.55, b.lineHeight || 1.24));
  const indent = b.indent && b.indent > 0 && b.indent < innerW * 0.3 ? b.indent : 0;
  const rawSize = Number.isFinite(b.size) && b.size > 0 ? b.size : 10.5;
  let size = Math.max(MIN_PROSE_SIZE, Math.min(MAX_PROSE_SIZE, rawSize));
  let wrapped = wrapLines(b.tr, font, size, innerW, indent);
  while (size > MIN_PROSE_SIZE) {
    const fitsVert = wrapped.lines.length * size * lh <= maxH - pad + 1;
    if (fitsVert && !wrapped.overflowed) break;
    size = Math.max(MIN_PROSE_SIZE, +(size - 0.4).toFixed(2));
    wrapped = wrapLines(b.tr, font, size, innerW, indent);
  }
  if (wrapped.overflowed) {
    wrapped = wrapLines(b.tr, font, size, innerW, indent, { breakWords: true });
  }
  return { size, lines: wrapped.lines, lh, indent, innerW, pad };
}

async function drawBlockOverlays(pdfDoc, page, blocks, { ox, oy, pageH, fonts, fontPref = 'auto', mode = 'overlay', pageIndex = 0, renderUnicodeBlock = null }) {
  // Ensure every block has a unique key so missing b.id never collides in slack/layout maps.
  const normBlocks = (blocks || []).map((b, idx) =>
    (b && b.id !== undefined && b.id !== null) ? b : { ...b, id: `__exp_${idx}` }
  );
  if (!normBlocks.length) return;

  // Compute safe vertical slack across all blocks on the page before separating Latin vs Unicode plates.
  const slack = computeSafeSlack(normBlocks, pageH);

  // Separate WinAnsi-representable blocks from non-Latin Unicode blocks.
  // When needsUnicodePlate(b.tr) is true:
  // - If renderUnicodeBlock returns valid PNG bytes, embed as Image XObject over the cover box.
  // - Otherwise skip non-destructively (0 cover rects, 0 Image XObjects — never erase originals).
  const latinBlocks = [];
  const unicodePlates = [];
  for (const b of normBlocks) {
    if (!b?.tr || !String(b.tr).trim()) continue;
    const boxW = Number(b.box?.w);
    const boxH = Number(b.box?.h);
    if (!(boxW > 0) || !(boxH > 0)) continue;

    if (needsUnicodePlate(b.tr)) {
      if (typeof renderUnicodeBlock !== 'function') continue;
      const maxH = boxH + (b.kind === 'prose' ? (slack.get(b.id) || 0) : 0);
      const spec = {
        width: boxW,
        height: boxH,
        coverH: boxH,
        maxH,
        mode,
        fontPref,
        pageIndex,
        bg: b.bg || null,
        size: b.size,
        lineHeight: b.lineHeight,
        align: b.align,
        indent: b.indent || 0,
        family: b.family,
        bold: !!b.bold,
        italic: !!b.italic,
        kind: b.kind,
      };
      const rawPng = await renderUnicodeBlock(b, spec);
      const pngBytes = rawPng instanceof Uint8Array
        ? rawPng
        : (rawPng instanceof ArrayBuffer ? new Uint8Array(rawPng) : null);
      if (!pngBytes || pngBytes.byteLength === 0) continue;
      const image = await pdfDoc.embedPng(pngBytes);
      unicodePlates.push({ block: b, image, width: boxW, height: boxH });
    } else if (winAnsi(b.tr).trim().length > 0) {
      latinBlocks.push(b);
    }
  }

  if (!latinBlocks.length && !unicodePlates.length) return;

  // Compute coordinated tier sizes for Latin prose blocks matching DOM overlay parity.
  const fittedById = new Map();
  const layouts = new Map();
  for (const b of latinBlocks) {
    if (b.kind !== 'prose') continue;
    const font = pickFont(fonts, b, fontPref);
    const maxH = b.box.h + (slack.get(b.id) || 0);
    const fit = fitProseForPdf(b, font, maxH);
    fittedById.set(b.id, fit.size);
    layouts.set(b.id, { font, maxH, fit, coverH: b.box.h });
  }
  const coordinated = coordinateTierSizes(latinBlocks, fittedById, 0.82);
  for (const b of latinBlocks) {
    if (b.kind !== 'prose') continue;
    const entry = layouts.get(b.id);
    const target = coordinated.get(b.id);
    if (entry && target !== undefined && Math.abs(target - entry.fit.size) > 0.05) {
      const { pad, innerW, lh, indent } = entry.fit;
      let wrapped = wrapLines(b.tr, entry.font, target, innerW, indent);
      if (wrapped.overflowed) {
        wrapped = wrapLines(b.tr, entry.font, target, innerW, indent, { breakWords: true });
      }
      entry.fit = { size: target, lines: wrapped.lines, lh, indent, innerW, pad };
    }
  }

  // Phase 1: draw all background covers first (expanding height only if prose used safe slack,
  // and preserving split top-banner/bottom-paper seams cleanly).
  const drawCover = (b, coverH) => {
    const x = ox + b.box.x;
    const yTop = oy + pageH - b.box.y;
    const split = b.bg?.splitBg;
    if (split) {
      const seamRatio = Math.max(0, Math.min(1, Number(split.seamRatio) || 0));
      const topH = b.box.h * seamRatio;
      const botH = b.box.h - topH;
      page.drawRectangle({ x, y: yTop - topH, width: b.box.w, height: topH, color: toRgb(split.top, [156, 159, 161]) });
      page.drawRectangle({ x, y: yTop - b.box.h, width: b.box.w, height: botH, color: toRgb(split.bottom, [255, 255, 255]) });
      return;
    }
    const bg = toRgb(b.bg?.bg, [252, 251, 248]);
    page.drawRectangle({ x, y: yTop - coverH, width: b.box.w, height: coverH, color: bg });
  };

  for (const b of latinBlocks) {
    let coverH = b.box.h;
    const entry = layouts.get(b.id);
    if (entry) {
      const neededH = entry.fit.lines.length * entry.fit.size * entry.fit.lh + entry.fit.pad * 2;
      if (neededH > b.box.h) coverH = Math.min(entry.maxH, neededH);
      entry.coverH = coverH;
    }
    drawCover(b, coverH);
  }
  for (const plate of unicodePlates) {
    drawCover(plate.block, plate.height);
  }

  // Phase 2: draw fitted vector text & embedded Unicode PNG plates on top.
  for (const b of latinBlocks) {
    const x = ox + b.box.x;
    const w = b.box.w;
    const h = b.box.h;
    const yTop = oy + pageH - b.box.y;
    const fg = toRgb(b.bg?.fg, [22, 22, 24]);

    if (b.kind === 'label') {
      const text = winAnsi(b.tr).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const font = pickFont(fonts, b, fontPref);
      const split = b.bg?.splitBg;
      const seamRatio = split ? Math.max(0, Math.min(1, Number(split.seamRatio) || 0)) : 0;
      const topOffset = split ? h * seamRatio : 0;
      const availH = Math.max(6, h - topOffset);
      let size = Math.max(5.5, Math.min((b.size || 10) * 1.05, availH * 0.84));
      while (size > 5 && font.widthOfTextAtSize(text, size) > Math.max(8, w - 4)) {
        size = Math.max(5, +(size - 0.4).toFixed(2));
      }
      const tw = font.widthOfTextAtSize(text, size);
      page.drawText(text, {
        x: x + Math.max(2, (w - tw) / 2),
        y: (yTop - topOffset) - availH / 2 - size * 0.34,
        size,
        font,
        color: fg,
      });
    } else {
      const { font, fit, coverH } = layouts.get(b.id);
      const { size, lines, lh, indent, innerW, pad } = fit;
      let y = yTop - pad - size * 0.86;
      const yFloor = yTop - coverH - 1;
      for (let idx = 0; idx < lines.length; idx++) {
        if (idx > 0 && y < yFloor) break;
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

  for (const { block: b, image, width, height } of unicodePlates) {
    const x = ox + b.box.x;
    const yTop = oy + pageH - b.box.y;
    page.drawImage(image, { x, y: yTop - height, width, height });
  }
}

function getPageBlocksFor(pageMap, n) {
  if (!pageMap) return null;
  return pageMap instanceof Map ? pageMap.get(n) : pageMap[n];
}

function normalizeRotation(page) {
  const raw = page.getRotation?.()?.angle || 0;
  return ((Math.round(raw / 90) * 90) % 360 + 360) % 360;
}

function pageHasContents(page) {
  const c = page.node?.Contents?.();
  if (!c) return false;
  if (typeof c.size === 'function') return c.size() > 0;
  return true;
}

async function drawRotatedOverlay(pdfDoc, page, blocks, { box, angle, fonts, fontPref, mode = 'overlay', pageIndex = 0, renderUnicodeBlock = null }) {
  if (angle === 0) {
    await drawBlockOverlays(pdfDoc, page, blocks, { ox: box.x, oy: box.y, pageH: box.height, fonts, fontPref, mode, pageIndex, renderUnicodeBlock });
    return;
  }
  const { x: ox, y: oy, width: w, height: h } = box;
  const visH = (angle === 90 || angle === 270) ? w : h;
  let ctm;
  if (angle === 90) ctm = [0, 1, -1, 0, ox + w, oy];
  else if (angle === 180) ctm = [-1, 0, 0, -1, ox + w, oy + h];
  else ctm = [0, -1, 1, 0, ox, oy + h];
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...ctm));
  try {
    await drawBlockOverlays(pdfDoc, page, blocks, { ox: 0, oy: 0, pageH: visH, fonts, fontPref, mode, pageIndex, renderUnicodeBlock });
  } finally {
    page.pushOperators(popGraphicsState());
  }
}

// Primary non-destructive vector overlay (or side-by-side spread sharing the original page XObject).
// Falls back to JPEG (q=0.82) rasterization only if PDFDocument.load fails on encrypted/corrupt PDFs.
export async function exportPdf(originalBytes, pageMap, { mode = 'overlay', title = '', fontPref = 'auto', renderFallbackPage = null, pageCount = 0, renderUnicodeBlock = null } = {}) {
  try {
    const srcDoc = await PDFDocument.load(originalBytes);
    if (mode === 'spread') return await buildSpread(srcDoc, pageMap, title, fontPref, renderUnicodeBlock);

    if (title) srcDoc.setTitle(winAnsi(title));
    const fonts = await embedFontSet(srcDoc);
    const pages = srcDoc.getPages();
    for (let i = 0; i < pages.length; i++) {
      const blocks = getPageBlocksFor(pageMap, i + 1);
      if (!blocks?.length) continue;
      const page = pages[i];
      const box = page.getCropBox() || page.getMediaBox();
      const angle = normalizeRotation(page);
      await drawRotatedOverlay(srcDoc, page, blocks, { box, angle, fonts, fontPref, mode: 'overlay', pageIndex: i, renderUnicodeBlock });
    }
    return await srcDoc.save();
  } catch (err) {
    if (!renderFallbackPage || !pageCount) throw err;
    return await exportJpegFallback(pageCount, pageMap, { mode, title, fontPref, renderFallbackPage, renderUnicodeBlock });
  }
}

function drawSpreadEmbeddedPage(page, ep, offsetX, angle) {
  const w = ep.width;
  const h = ep.height;
  if (angle === 90) {
    page.drawPage(ep, { x: offsetX, y: w, width: w, height: h, rotate: degrees(-90) });
  } else if (angle === 180) {
    page.drawPage(ep, { x: offsetX + w, y: h, width: w, height: h, rotate: degrees(180) });
  } else if (angle === 270) {
    page.drawPage(ep, { x: offsetX + h, y: 0, width: w, height: h, rotate: degrees(90) });
  } else {
    page.drawPage(ep, { x: offsetX, y: 0, width: w, height: h });
  }
}

async function buildSpread(srcDoc, pageMap, title, fontPref, renderUnicodeBlock = null) {
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const fonts = await embedFontSet(out);
  const srcPages = srcDoc.getPages();

  // Embed only pages with a non-empty /Contents stream (blank separator pages stay blank without crashing).
  const embedIndices = [];
  const embedSrcPages = [];
  for (let i = 0; i < srcPages.length; i++) {
    if (pageHasContents(srcPages[i])) {
      embedIndices.push(i);
      embedSrcPages.push(srcPages[i]);
    }
  }
  const embeddedList = embedSrcPages.length ? await out.embedPages(embedSrcPages) : [];
  const embeddedByIdx = new Map();
  for (let k = 0; k < embedIndices.length; k++) {
    embeddedByIdx.set(embedIndices[k], embeddedList[k]);
  }

  for (let i = 0; i < srcPages.length; i++) {
    const sp = srcPages[i];
    const ep = embeddedByIdx.get(i) || null;
    const angle = normalizeRotation(sp);
    const rawW = ep ? ep.width : sp.getSize().width;
    const rawH = ep ? ep.height : sp.getSize().height;
    const visW = (angle === 90 || angle === 270) ? rawH : rawW;
    const visH = (angle === 90 || angle === 270) ? rawW : rawH;
    const page = out.addPage([visW * 2, visH]);
    if (ep) {
      drawSpreadEmbeddedPage(page, ep, 0, angle);
      drawSpreadEmbeddedPage(page, ep, visW, angle);
    }
    const blocks = getPageBlocksFor(pageMap, i + 1);
    if (blocks?.length) {
      await drawBlockOverlays(out, page, blocks, { ox: visW, oy: 0, pageH: visH, fonts, fontPref, mode: 'spread', pageIndex: i, renderUnicodeBlock });
    }
  }
  return out.save();
}

async function exportJpegFallback(pageCount, pageMap, { mode = 'overlay', title, fontPref, renderFallbackPage, renderUnicodeBlock = null }) {
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const fonts = await embedFontSet(out);
  const isSpread = mode === 'spread';

  for (let n = 1; n <= pageCount; n++) {
    const { jpegBytes, width, height } = await renderFallbackPage(n);
    const jpg = await out.embedJpg(jpegBytes);
    const page = out.addPage([isSpread ? width * 2 : width, height]);
    page.drawImage(jpg, { x: 0, y: 0, width, height });
    if (isSpread) {
      page.drawImage(jpg, { x: width, y: 0, width, height });
    }
    const blocks = getPageBlocksFor(pageMap, n);
    if (blocks?.length) {
      await drawBlockOverlays(out, page, blocks, { ox: isSpread ? width : 0, oy: 0, pageH: height, fonts, fontPref, mode, pageIndex: n - 1, renderUnicodeBlock });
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
