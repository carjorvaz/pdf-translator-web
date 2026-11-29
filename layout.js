// Pure layout extraction & grouping in native top-left PDF points (zero A4 hardcoding).
// Handles both born-digital PDFs (pdf.js getTextContent) and full-page PP-OCRv6 scans.

const URL_ONLY_RE = /^(?:https?:\/\/|www\.)\S+$/i;

export function isNoiseText(text, score = 1) {
  if (score < 0.65) return true;
  const t = String(text || '').trim();
  if (!t || URL_ONLY_RE.test(t)) return true;
  const letters = (t.match(/\p{L}/gu) || []).length;
  const nonSpace = t.replace(/\s+/g, '').length;
  if (letters < 2 || nonSpace === 0) return true;
  return letters / nonSpace < 0.45;
}

// Conservative line-break dehyphenation (ported from pdf-translator-rs/text.rs).
export function dehyphenate(lines) {
  let out = '';
  for (const raw of lines) {
    const line = String(raw || '').trim();
    if (!line) continue;
    if (!out) { out = line; continue; }
    const trimmed = out.trimEnd();
    const lastWord = trimmed.split(/\s+/).at(-1) || '';
    if (trimmed.endsWith('-') && lastWord.length >= 5 && /^\p{Ll}/u.test(line)) {
      out = trimmed.slice(0, -1) + line;
    } else {
      out = trimmed + ' ' + line;
    }
  }
  return out;
}

export function mulTransform(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

function median(nums) {
  const a = [...nums].sort((x, y) => x - y);
  return a[a.length >> 1] || 10;
}

function clampBox(b, pageW, pageH) {
  const x = Math.max(0, Math.min(pageW, b.x));
  const y = Math.max(0, Math.min(pageH, b.y));
  const x1 = Math.max(x + 1, Math.min(pageW, b.x + b.w));
  const y1 = Math.max(y + 1, Math.min(pageH, b.y + b.h));
  return { x, y, w: x1 - x, h: y1 - y };
}

function inferAlign(lines) {
  if (lines.length < 2) return 'left';
  const centers = lines.map((l) => (l.x0 + l.x1) / 2);
  const lefts = lines.map((l) => l.x0);
  const h = median(lines.map((l) => l.h));
  const cSpread = Math.max(...centers) - Math.min(...centers);
  const lSpread = Math.max(...lefts) - Math.min(...lefts);
  return cSpread < Math.max(10, h * 1.1) && cSpread < lSpread * 0.6 ? 'center' : 'left';
}

function isShortHeading(text) {
  const t = text.trim();
  if (t.length > 36) return false;
  const letters = t.replace(/[^\p{L}]/gu, '');
  const upper = (t.match(/\p{Lu}/gu) || []).length;
  return letters.length >= 2 && upper / letters.length > 0.78;
}

function sortReadingOrder(lines, pageW) {
  // Detect clear two-column split (lines separated cleanly across page midpoint).
  const mid = pageW / 2;
  const leftOnly = lines.filter((l) => l.x1 <= mid + 8);
  const rightOnly = lines.filter((l) => l.x0 >= mid - 8);
  const spanning = lines.filter((l) => l.x1 > mid + 8 && l.x0 < mid - 8);
  if (leftOnly.length >= 3 && rightOnly.length >= 3 && spanning.length <= lines.length * 0.35) {
    // Keep spanning headers/footers in vertical bands; order left column before right within bands.
    const byY = (a, b) => a.y0 - b.y0 || a.x0 - b.x0;
    const spanSorted = [...spanning].sort(byY);
    const leftSorted = [...leftOnly].sort(byY);
    const rightSorted = [...rightOnly].sort(byY);
    const topSpan = spanSorted.filter((l) => l.y0 < Math.min(leftSorted[0].y0, rightSorted[0].y0));
    const botSpan = spanSorted.filter((l) => !topSpan.includes(l));
    return [...topSpan, ...leftSorted, ...rightSorted, ...botSpan];
  }
  return [...lines].sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
}

function clusterLines(lines, pageW, pageH, { source, maxGapFactor }) {
  const ordered = sortReadingOrder(lines, pageW);
  const blocks = [];

  for (const l of ordered) {
    if (l.standalone) {
      blocks.push({ lines: [l], standalone: true, dark: !!l.dark });
      continue;
    }
    let target = null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.standalone) continue;
      const last = b.lines.at(-1);
      const first = b.lines[0];
      const refH = Math.max(l.h, last.h);
      const minH = Math.min(l.h, last.h);
      const gap = l.y0 - last.y1;
      if (gap < -refH * 0.4 || gap > refH * maxGapFactor) continue;
      if (refH / Math.max(1, minH) > 1.38) continue;
      // Same column check: require horizontal overlap.
      const bx0 = Math.min(...b.lines.map((x) => x.x0));
      const bx1 = Math.max(...b.lines.map((x) => x.x1));
      if (l.x1 < bx0 || l.x0 > bx1) continue;
      const firstCenter = (first.x0 + first.x1) / 2;
      const curCenter = (l.x0 + l.x1) / 2;
      const leftAligned = Math.abs(l.x0 - first.x0) < Math.max(20, refH * 2.4);
      const indentFollow = b.lines.length === 1 && first.x0 > l.x0 && (first.x0 - l.x0) < refH * 3.8 && Math.abs(l.x1 - first.x1) < Math.max(36, refH * 4.5);
      const centered = Math.abs(curCenter - firstCenter) < Math.max(16, refH * 1.8);
      if (leftAligned || indentFollow || centered) {
        target = b;
        break;
      }
    }
    if (target) target.lines.push(l);
    else blocks.push({ lines: [l], standalone: false, dark: false });
  }

  return blocks.map((b, idx) => {
    const ls = b.lines;
    const x0 = Math.min(...ls.map((l) => l.x0));
    const y0 = Math.min(...ls.map((l) => l.y0));
    const x1 = Math.max(...ls.map((l) => l.x1));
    const y1 = Math.max(...ls.map((l) => l.y1));
    const size = median(ls.map((l) => l.h));
    const pad = b.standalone ? 3 : 2;
    const text = dehyphenate(ls.map((l) => l.text));
    return {
      id: idx,
      kind: b.standalone ? 'label' : 'prose',
      text,
      box: clampBox({ x: x0 - pad, y: y0 - pad, w: (x1 - x0) + pad * 2, h: (y1 - y0) + pad * 2 }, pageW, pageH),
      size,
      align: b.standalone ? 'center' : inferAlign(ls),
      source,
    };
  }).filter((b) => !isNoiseText(b.text));
}

// Digital PDF text extraction using real item widths and baseline grouping.
export function extractDigitalBlocks(textContent, viewport) {
  const pageW = viewport.width;
  const pageH = viewport.height;
  const scale = viewport.scale || 1;
  const spans = [];

  for (const it of textContent?.items || []) {
    if (!it.str || !it.str.trim()) continue;
    const tx = mulTransform(viewport.transform, it.transform);
    // Drop rotated/vertical text (e.g. 90-deg running heads).
    if (Math.abs(tx[1]) > Math.abs(tx[0]) * 0.5) continue;
    const h = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 10;
    const w = (typeof it.width === 'number' && it.width > 0)
      ? it.width * scale
      : Math.max(h * 0.5, it.str.length * h * 0.52);
    spans.push({ str: it.str, x0: tx[4], x1: tx[4] + w, by: tx[5], h });
  }

  // Group spans by baseline (tx[5]), never baseline - h (prevents outlier-h collisions).
  spans.sort((a, b) => a.by - b.by || a.x0 - b.x0);
  const rawLines = [];
  for (const s of spans) {
    let hit = null;
    for (let i = rawLines.length - 1; i >= 0; i--) {
      const rl = rawLines[i];
      const tol = Math.min(s.h, rl.refH) * 0.45;
      if (Math.abs(s.by - rl.by) <= Math.max(2.5, tol)) { hit = rl; break; }
      if (s.by - rl.by > Math.max(s.h, rl.refH) * 1.5) break;
    }
    if (hit) hit.spans.push(s);
    else rawLines.push({ by: s.by, refH: s.h, spans: [s] });
  }

  // Split multi-column lines and join spans honoring actual horizontal gaps.
  const lines = [];
  for (const rl of rawLines) {
    rl.spans.sort((a, b) => a.x0 - b.x0);
    const medH = median(rl.spans.map((s) => s.h));
    const colGap = Math.max(medH * 2.0, 18);
    const segments = [[]];
    for (const s of rl.spans) {
      const cur = segments.at(-1);
      if (cur.length && s.x0 - cur.at(-1).x1 > colGap) segments.push([s]);
      else cur.push(s);
    }
    for (const seg of segments) {
      let text = '';
      for (let i = 0; i < seg.length; i++) {
        const s = seg[i];
        if (i > 0) {
          const gap = s.x0 - seg[i - 1].x1;
          if (gap > medH * 0.18 && !text.endsWith(' ') && !s.str.startsWith(' ')) text += ' ';
        }
        text += s.str;
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (!text || URL_ONLY_RE.test(text)) continue;
      const x0 = seg[0].x0;
      const x1 = Math.max(...seg.map((s) => s.x1));
      const h = Math.min(medH, pageH * 0.15);
      const y0 = rl.by - h * 0.88;
      const y1 = rl.by + h * 0.22;
      lines.push({ text, x0, y0, x1, y1, h, standalone: isShortHeading(text) && x1 - x0 < pageW * 0.45 });
    }
  }

  const alphaChars = lines.reduce((sum, l) => sum + ((l.text.match(/\p{L}/gu) || []).length), 0);
  if (alphaChars < 40) return { isDigital: false, alphaChars, blocks: [] };

  const blocks = clusterLines(lines, pageW, pageH, { source: 'pdf', maxGapFactor: 1.05 });
  return { isDigital: true, alphaChars, blocks };
}

function isVerticalPoly(it) {
  if (Array.isArray(it.poly) && it.poly.length >= 4) {
    const p0 = it.poly[0], p1 = it.poly[1];
    const x0 = p0[0] ?? p0.x, y0 = p0[1] ?? p0.y;
    const x1 = p1[0] ?? p1.x, y1 = p1[1] ?? p1.y;
    if (Math.abs(y1 - y0) > Math.abs(x1 - x0) * 1.2) return true;
  }
  return (it.y1 - it.y0) > 1.8 * Math.max(1, it.x1 - it.x0);
}

// Group full-page PP-OCRv6 line detections into prose paragraphs + isolated figure labels.
export function groupOcrItems(rawItems, canvasW, canvasH, pageW, pageH, isDarkFn = null) {
  const sx = pageW / canvasW;
  const sy = pageH / canvasH;
  const lines = [];

  for (const it of rawItems || []) {
    if (isVerticalPoly(it)) continue;
    const text = String(it.text || '').replace(/\s+/g, ' ').trim();
    if (isNoiseText(text, it.score ?? 1)) continue;
    const x0 = it.x0 * sx, y0 = it.y0 * sy, x1 = it.x1 * sx, y1 = it.y1 * sy;
    const h = Math.max(4, y1 - y0);
    const w = Math.max(4, x1 - x0);
    const dark = isDarkFn ? !!isDarkFn({ x: it.x0, y: it.y0, w: it.x1 - it.x0, h: it.y1 - it.y0 }) : false;
    const standalone = dark || (isShortHeading(text) && w < pageW * 0.48);
    lines.push({ text, x0, y0, x1, y1, h, dark, standalone });
  }

  return clusterLines(lines, pageW, pageH, { source: 'ocr', maxGapFactor: 1.15 });
}
