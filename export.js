// Bilingual companion PDF: original page image on the left, English on the right.
const PDFLIB = 'https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm';

const WINANSI_EXTRA = new Set([0x20AC,0x201A,0x0192,0x201E,0x2026,0x2020,0x2021,0x02C6,0x2030,0x0160,0x2039,0x0152,0x017D,0x2018,0x2019,0x201C,0x201D,0x2022,0x2013,0x2014,0x02DC,0x2122,0x0161,0x203A,0x0153,0x017E,0x0178]);
const CJK_DIGITS = {0x4E00:'1',0x4E8C:'2',0x4E09:'3',0x56DB:'4',0x4E94:'5',0x516D:'6',0x4E03:'7',0x516B:'8',0x4E5D:'9',0x5341:'10'};

// The PDF uses Helvetica/WinAnsi. OCR occasionally injects a CJK glyph into the
// French text (e.g. "VARIANT三"); map those, drop anything else unencodable.
function winAnsi(text) {
  let out = '';
  for (const ch of String(text)) {
    const cp = ch.codePointAt(0);
    if (cp === 9 || cp === 10 || cp === 13 || (cp >= 32 && cp <= 126) || (cp >= 160 && cp <= 255) || WINANSI_EXTRA.has(cp)) out += ch;
    else if (CJK_DIGITS[cp]) out += CJK_DIGITS[cp];
  }
  return out;
}

function wrap(text, font, size, maxWidth) {
  const words = String(text).replace(/\s+/g, ' ').trim().split(' ');
  const lines = [];
  let cur = '';
  for (const w of words) {
    const t = cur ? `${cur} ${w}` : w;
    if (font.widthOfTextAtSize(t, size) <= maxWidth) cur = t;
    else { if (cur) lines.push(cur); cur = w; }
  }
  if (cur) lines.push(cur);
  return lines;
}

export async function exportBilingual(pages, { title = 'Bilingual translation' } = {}) {
  const { PDFDocument, StandardFonts, rgb } = await import(PDFLIB);
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const ink = rgb(0.12, 0.12, 0.12);
  const muted = rgb(0.45, 0.45, 0.45);
  const W = 842, H = 595, M = 24;
  const IMG_W = 356;
  const TX = M + IMG_W + 30;
  const TW = W - TX - M;

  for (const pg of pages) {
    const png = await doc.embedPng(pg.png);
    const scale = Math.min(IMG_W / png.width, (H - 2 * M) / png.height);
    let p = doc.addPage([W, H]);
    let y = H - M;

    const header = (sub) => {
      p.drawText(`Page ${pg.num} — English`, { x: TX, y: y - 12, size: 12, font: bold, color: ink });
      p.drawText(winAnsi(title), { x: TX, y: y - 26, size: 8, font, color: muted });
      y -= 44;
    };
    const newPage = () => {
      p = doc.addPage([W, H]);
      y = H - M;
      header(`${pg.num} (continued)`);
    };

    p.drawImage(png, { x: M, y: M, width: png.width * scale, height: png.height * scale });
    header(String(pg.num));

    for (const b of pg.blocks) {
      const lines = wrap(b.en, font, 9.5, TW);
      for (const line of lines) {
        if (y < M + 16) newPage();
        p.drawText(winAnsi(line), { x: TX, y: y - 10, size: 9.5, font, color: ink });
        y -= 12.6;
      }
      y -= 9;
    }

    if (pg.labels && pg.labels.length) {
      if (y < M + 60) newPage();
      p.drawText('Labels', { x: TX, y: y - 10, size: 10, font: bold, color: ink });
      y -= 20;
      for (const l of pg.labels) {
        const t = winAnsi(`${l.en}   (${l.fr})`);
        const lines = wrap(t, font, 8.5, TW);
        for (const line of lines) {
          if (y < M + 16) newPage();
          p.drawText(winAnsi(line), { x: TX, y: y - 9, size: 8.5, font, color: ink });
          y -= 11.4;
        }
      }
    }
  }
  return doc.save();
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

// In-place overlay: the original page image untouched, with the source text boxes
// covered and English drawn into the same geometry as the on-screen reader.
export async function exportOverlay(pages, { title = 'Bilingual translation' } = {}) {
  const { PDFDocument, StandardFonts, rgb } = await import(PDFLIB);
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const serif = await doc.embedFont(StandardFonts.TimesRoman);
  const sans = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const paper = rgb(0.992, 0.988, 0.976);
  const headingBg = rgb(0.957, 0.953, 0.941);
  const ink = rgb(0.12, 0.12, 0.12);
  const muted = rgb(0.33, 0.33, 0.33);
  const bar = rgb(0.067, 0.067, 0.067);
  const onBar = rgb(0.95, 0.95, 0.95);

  const lines = (text, font, size, width) => {
    const words = winAnsi(text).split(/\s+/).filter(Boolean);
    const out = [];
    let cur = '';
    for (const w of words) {
      const t = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(t, size) <= width) cur = t;
      else { if (cur) out.push(cur); cur = w; }
    }
    if (cur) out.push(cur);
    return out;
  };

  for (const pg of pages) {
    const png = await doc.embedPng(pg.png);
    const page = doc.addPage([595, 842]);
    page.drawImage(png, { x: 0, y: 0, width: 595, height: 842 });
    const k = 595 / png.width;
    const px = (n) => n * k;

    for (const b of pg.blocks || []) {
      if (!b.en) continue;
      const x = px(b.box.left), w = px(b.box.width), h = px(b.box.height);
      const yTop = 842 - px(b.box.top);
      const pad = 2;
      page.drawRectangle({ x: x - pad, y: yTop - h - pad, width: w + pad * 2, height: h + pad * 2, color: paper });
      let size = Math.max(5, px(b.size) * 1.02);
      let ls = [];
      for (; size > 5; size -= 0.5) {
        ls = lines(b.en, serif, size, w - pad * 4);
        if (ls.length * size * 1.36 <= h - pad * 2) break;
      }
      let y = yTop - size * 0.95;
      for (const line of ls) {
        const lw = serif.widthOfTextAtSize(line, size);
        const lx = b.align === 'center' ? x + (w - lw) / 2 : x + pad * 2;
        page.drawText(line, { x: lx, y, size, font: serif, color: ink });
        y -= size * 1.36;
      }
    }

    for (const l of pg.labels || []) {
      if (!l.en) continue;
      const x = px(l.box.left), w = px(l.box.width), h = px(l.box.height);
      const yTop = 842 - px(l.box.top);
      const dark = l.dark;
      page.drawRectangle({ x, y: yTop - h, width: w, height: h, color: dark ? bar : headingBg });
      let size = Math.max(5, px(l.size) * 0.66);
      while (size > 5 && bold.widthOfTextAtSize(l.en, size) > w - 2) size -= 0.4;
      const tw = bold.widthOfTextAtSize(l.en, size);
      page.drawText(winAnsi(l.en), {
        x: x + (w - tw) / 2,
        y: yTop - h / 2 - size * 0.35,
        size, font: bold, color: dark ? onBar : muted,
      });
    }
  }
  return doc.save();
}

// Side-by-side spread: untouched original on the left, the in-place overlay on the
// right. One page image per source page (drawn twice), overlay text stays vector.
export async function exportSpread(pages, { title = 'Bilingual translation' } = {}) {
  const { PDFDocument, StandardFonts, rgb } = await import(PDFLIB);
  const doc = await PDFDocument.create();
  doc.setTitle(title);
  const serif = await doc.embedFont(StandardFonts.TimesRoman);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const paper = rgb(0.992, 0.988, 0.976);
  const headingBg = rgb(0.957, 0.953, 0.941);
  const ink = rgb(0.12, 0.12, 0.12);
  const muted = rgb(0.33, 0.33, 0.33);
  const bar = rgb(0.067, 0.067, 0.067);
  const onBar = rgb(0.95, 0.95, 0.95);

  const wrap = (text, font, size, width) => {
    const words = winAnsi(text).split(/\s+/).filter(Boolean);
    const out = [];
    let cur = '';
    for (const w of words) {
      const t = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(t, size) <= width) cur = t;
      else { if (cur) out.push(cur); cur = w; }
    }
    if (cur) out.push(cur);
    return out;
  };

  const W = 842, H = 595, M = 12;
  const halfW = (W - 3 * M) / 2, halfH = H - 2 * M;

  for (const pg of pages) {
    const png = await doc.embedPng(pg.png);
    const page = doc.addPage([W, H]);
    const s = Math.min(halfW / png.width, halfH / png.height);
    const iw = png.width * s, ih = png.height * s;
    const y = (H - ih) / 2;
    const xL = M, xR = M + halfW + M;
    page.drawImage(png, { x: xL, y, width: iw, height: ih });
    page.drawImage(png, { x: xR, y, width: iw, height: ih });

    const k = iw / png.width;
    const base = y + ih;
    const px = (n) => n * k;

    for (const b of pg.blocks || []) {
      if (!b.en) continue;
      const bx = xR + px(b.box.left), bw = px(b.box.width), bh = px(b.box.height);
      const top = base - px(b.box.top);
      const pad = 1.2;
      page.drawRectangle({ x: bx - pad, y: top - bh - pad, width: bw + pad * 2, height: bh + pad * 2, color: paper });
      let size = Math.max(4, px(b.size) * 1.02);
      let ls = [];
      for (; size > 4; size -= 0.4) {
        ls = wrap(b.en, serif, size, bw - pad * 4);
        if (ls.length * size * 1.36 <= bh - pad * 2) break;
      }
      let ty = top - size * 0.95;
      for (const line of ls) {
        const lw = serif.widthOfTextAtSize(line, size);
        const lx = b.align === 'center' ? bx + (bw - lw) / 2 : bx + pad * 2;
        page.drawText(line, { x: lx, y: ty, size, font: serif, color: ink });
        ty -= size * 1.36;
      }
    }

    for (const l of pg.labels || []) {
      if (!l.en) continue;
      const lx = xR + px(l.box.left), lw = px(l.box.width), lh = px(l.box.height);
      const top = base - px(l.box.top);
      const dark = l.dark;
      page.drawRectangle({ x: lx, y: top - lh, width: lw, height: lh, color: dark ? bar : headingBg });
      let size = Math.max(4, px(l.size) * 0.66);
      while (size > 4 && bold.widthOfTextAtSize(l.en, size) > lw - 2) size -= 0.3;
      const tw = bold.widthOfTextAtSize(l.en, size);
      page.drawText(winAnsi(l.en), {
        x: lx + (lw - tw) / 2,
        y: top - lh / 2 - size * 0.35,
        size, font: bold, color: dark ? onBar : muted,
      });
    }
  }
  return doc.save();
}
