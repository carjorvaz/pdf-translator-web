// Pure layout extraction & page-level typographic harmonization in top-left PDF points.
// Handles both born-digital PDFs (pdf.js getTextContent) and full-page PP-OCRv6 scans.

const URL_ONLY_RE = /^(?:https?:\/\/|www\.)\S+$/i;
const SENTENCE_END_RE = /[.!?»"')\]…]$/;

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
    if (trimmed.endsWith('-') && lastWord.length >= 3 && /^\p{L}{2,}-$/u.test(lastWord) && /^\p{Ll}/u.test(line)) {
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

function median(nums, fallback = 10) {
  if (!nums.length) return fallback;
  const a = [...nums].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

function weightedMedian(pairs, fallback = 10) {
  if (!pairs.length) return fallback;
  const sorted = [...pairs].sort((a, b) => a.v - b.v);
  const totalW = sorted.reduce((s, p) => s + p.w, 0);
  let acc = 0;
  for (const p of sorted) {
    acc += p.w;
    if (acc >= totalW / 2) return p.v;
  }
  return sorted.at(-1).v;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function clampBox(b, pageW, pageH) {
  const x = Math.max(0, Math.min(pageW, b.x));
  const y = Math.max(0, Math.min(pageH, b.y));
  const x1 = Math.max(x + 1, Math.min(pageW, b.x + b.w));
  const y1 = Math.max(y + 1, Math.min(pageH, b.y + b.h));
  return { x, y, w: x1 - x, h: y1 - y };
}

function inferAlign(lines, pageW) {
  if (lines.length < 2) return 'left';
  const centers = lines.map((l) => (l.x0 + l.x1) / 2);
  const lefts = lines.map((l) => l.x0);
  const rights = lines.map((l) => l.x1);
  const h = median(lines.map((l) => l.h));
  const bx0 = Math.min(...lefts);
  const bx1 = Math.max(...rights);
  const blockW = bx1 - bx0;
  const cSpread = Math.max(...centers) - Math.min(...centers);
  const lSpread = Math.max(...lefts) - Math.min(...lefts);
  const rSpread = Math.max(...rights) - Math.min(...rights);

  if (cSpread < Math.max(10, h * 1.1) && cSpread < lSpread * 0.6 && cSpread < rSpread * 0.6) {
    return 'center';
  }
  if (rSpread <= Math.max(8, h * 0.8) && lSpread > rSpread * 2.2 && lSpread > h * 1.2) {
    return 'right';
  }
  // Full-justified prose: >= 3 lines where non-last lines align cleanly on both left and right edges.
  if (lines.length >= 3 && blockW >= pageW * 0.3) {
    const firstIndented = lines[0].x0 - lines[1].x0 > h * 0.7;
    const body = lines.slice(firstIndented ? 1 : 0, -1);
    if (body.length >= 2) {
      const bLefts = body.map((l) => l.x0);
      const bRights = body.map((l) => l.x1);
      const bLSpread = Math.max(...bLefts) - Math.min(...bLefts);
      const bRSpread = Math.max(...bRights) - Math.min(...bRights);
      if (bLSpread <= Math.max(8, blockW * 0.05) && bRSpread <= Math.max(10, blockW * 0.06)) {
        return 'justify';
      }
    }
  }
  return 'left';
}

function inferIndent(lines, align, fontSize) {
  if (lines.length < 2 || (align !== 'left' && align !== 'justify')) return 0;
  const bodyLeft = median(lines.slice(1).map((l) => l.x0), lines[0].x0);
  const diff = lines[0].x0 - bodyLeft;
  if (diff >= fontSize * 0.7 && diff <= fontSize * 3.5) return +diff.toFixed(1);
  return 0;
}

// Measure real inter-line pitch and calibrated optical fontSize from per-line boxes.
export function measureTypography(lines, source) {
  const rawH = median(lines.map((l) => l.h), 11);
  const pitches = [];
  for (let i = 1; i < lines.length; i++) {
    const cy0 = (lines[i - 1].y0 + lines[i - 1].y1) / 2;
    const cy1 = (lines[i].y0 + lines[i].y1) / 2;
    const dy = cy1 - cy0;
    if (dy >= rawH * 0.75 && dy <= rawH * 1.75) pitches.push(dy);
  }
  const hasPitch = pitches.length > 0;
  const pitch = hasPitch ? median(pitches, rawH * 1.25) : null;

  let fontSize;
  if (source === 'pdf') {
    fontSize = rawH;
  } else if (hasPitch) {
    // In scanned books, inter-line pitch is far steadier than OCR single-line y1-y0 jitter;
    // anchor optical fontSize around 0.86 * pitch while capping against loose/double-spaced lines.
    const lo = Math.min(pitch * 0.82, rawH * 0.96);
    const hi = Math.min(pitch * 0.90, rawH * 1.08);
    fontSize = clamp(rawH * 0.88, lo, Math.max(lo, hi));
  } else {
    fontSize = rawH * 0.84;
  }
  fontSize = +clamp(fontSize, 6, 48).toFixed(2);
  const lineHeight = hasPitch ? +clamp(pitch / fontSize, 1.12, 1.38).toFixed(2) : 1.24;
  return {
    fontSize,
    lineHeight,
    pitch: hasPitch ? +pitch.toFixed(2) : +(fontSize * lineHeight).toFixed(2),
    hasPitch,
  };
}

// Snap same-size prose blocks on a page into uniform typographic tiers so OCR box jitter
// and single-line vs multi-line blocks never render at distracting mismatched font sizes.
export function harmonizeTiers(blocks) {
  const prose = (blocks || []).filter((b) => b.kind === 'prose');
  if (!prose.length) return blocks;

  // Sort by calibrated size to cluster same-tier prose blocks (including 1-line body blocks).
  const entries = prose.map((b) => ({
    b,
    metric: b.size,
    weight: Math.max(1, b.lines?.length || 1),
  })).sort((a, b) => a.metric - b.metric);

  const tiers = [];
  for (const e of entries) {
    let hit = null;
    for (const t of tiers) {
      if (Math.abs(e.metric - t.anchor) / Math.max(e.metric, t.anchor, 1) <= 0.22) {
        hit = t;
        break;
      }
    }
    if (hit) {
      hit.items.push(e);
      hit.anchor = weightedMedian(hit.items.map((x) => ({ v: x.metric, w: x.weight })), hit.anchor);
    } else {
      tiers.push({ anchor: e.metric, items: [e] });
    }
  }

  tiers.forEach((t, tierId) => {
    const multi = t.items.filter((x) => x.b.hasPitch);
    const refItems = multi.length ? multi : t.items;
    const canonSize = +weightedMedian(refItems.map((x) => ({ v: x.b.size, w: x.weight })), t.anchor).toFixed(2);
    const canonLh = +weightedMedian(refItems.map((x) => ({ v: x.b.lineHeight, w: x.weight })), 1.28).toFixed(2);
    const canonPitch = +(canonSize * canonLh).toFixed(2);
    for (const { b } of t.items) {
      b.tier = tierId;
      b.size = canonSize;
      b.lineHeight = canonLh;
      b.pitch = canonPitch;
    }
  });
  return blocks;
}

// Compute safe empty vertical slack immediately below each prose block so slightly longer
// translations can breathe before shrinking font size (without ever colliding with blocks below).
export function computeSafeSlack(blocks, pageH) {
  const slack = new Map();
  const list = blocks || [];
  for (const b of list) {
    if (b.kind !== 'prose' || b.bg?.confident === false) {
      slack.set(b.id, 0);
      continue;
    }
    const bottom = b.box.y + b.box.h;
    let nextTop = pageH - 18;
    for (const o of list) {
      if (o.id === b.id) continue;
      const horizOverlap = o.box.x < b.box.x + b.box.w && o.box.x + o.box.w > b.box.x;
      if (horizOverlap && o.box.y >= bottom - 1 && o.box.y < nextTop) {
        nextTop = o.box.y;
      }
    }
    const gapBelow = nextTop - bottom;
    const maxBreath = (b.size || 10.5) * (b.lineHeight || 1.3) * 0.95;
    slack.set(b.id, gapBelow > 5 ? +Math.max(0, Math.min(gapBelow - 4, maxBreath)).toFixed(2) : 0);
  }
  return slack;
}

// Compute coordinated per-tier target sizes from individually fitted block sizes.
// Harmonizes modest sibling shrinks down to a sensible floor (82% of canonical tier size)
// while keeping extreme cramped outliers isolated so they never crush the whole page.
export function coordinateTierSizes(blocks, fittedById, minRatio = 0.82) {
  const byTier = new Map();
  for (const b of blocks || []) {
    if (b.kind !== 'prose' || typeof b.tier !== 'number') continue;
    if (!fittedById.has(b.id)) continue;
    let arr = byTier.get(b.tier);
    if (!arr) { arr = []; byTier.set(b.tier, arr); }
    arr.push(b);
  }

  const out = new Map(fittedById);
  for (const arr of byTier.values()) {
    if (arr.length < 2) continue;
    const canon = arr[0].size || 10.5;
    const floor = +(canon * minRatio).toFixed(2);
    const inBand = arr.map((b) => fittedById.get(b.id)).filter((s) => s >= floor);
    const tierSize = inBand.length ? Math.min(...inBand) : floor;
    for (const b of arr) {
      const own = fittedById.get(b.id);
      if (own >= floor) out.set(b.id, Math.min(own, tierSize));
    }
  }
  return out;
}

// Harmonize boldness across scan blocks relative to each tier's body ink density so identical
// regular paragraphs never randomly flip bold while genuinely heavy subheadings stand out.
export function harmonizeBlockWeights(blocks) {
  const byTier = new Map();
  for (const b of blocks || []) {
    if (b.kind !== 'prose' || typeof b.tier !== 'number') continue;
    let arr = byTier.get(b.tier);
    if (!arr) { arr = []; byTier.set(b.tier, arr); }
    arr.push(b);
  }

  for (const arr of byTier.values()) {
    const ocrBlocks = arr.filter((b) => b.source === 'ocr');
    if (!ocrBlocks.length) continue;
    const multi = ocrBlocks.filter((b) => (b.lines?.length || 1) >= 2 && (b.bg?.inkRatio || 0) > 0);
    const refPool = multi.length ? multi : ocrBlocks.filter((b) => (b.bg?.inkRatio || 0) > 0);
    const bodyInk = refPool.length
      ? weightedMedian(refPool.map((b) => ({ v: b.bg.inkRatio, w: Math.max(1, b.lines?.length || 1) })), 0.30)
      : 0.30;

    for (const b of ocrBlocks) {
      const r = b.bg?.inkRatio || 0;
      const t = String(b.text || '').trim();
      const isShortSubhead = (b.lines?.length || 1) === 1 && t.length <= 90;
      const noTerminalPeriod = !/[.!?]$/.test(t);
      const questionOrExclSubhead = isShortSubhead && /[?!]$/.test(t);
      if (b.bold && isShortHeading(t)) {
        b.bold = true;
      } else if (isShortSubhead && noTerminalPeriod) {
        b.bold = r >= Math.max(0.30, bodyInk * 1.05);
      } else if (questionOrExclSubhead) {
        b.bold = r >= Math.max(0.38, bodyInk * 1.22);
      } else {
        // Body sentences & multi-line prose stay uniformly regular unless clearly bolded relative to the tier.
        b.bold = r >= Math.max(0.45, bodyInk * 1.38);
      }
    }
  }
  return blocks;
}

function isShortHeading(text) {
  const t = text.trim();
  if (t.length > 36 || /\.{2,}/.test(t) || /\b\p{Lu}\p{Ll}+\b/u.test(t)) return false;
  const letters = t.replace(/[^\p{L}]/gu, '');
  const upper = (t.match(/\p{Lu}/gu) || []).length;
  return letters.length >= 2 && upper / letters.length > 0.78;
}

function parseFontHints(fontName = '', style = null) {
  const combined = `${fontName} ${style?.fontFamily || ''}`.toLowerCase();
  const bold = /bold|black|heavy|demi|semibold|extrabold|medium/.test(combined);
  const italic = /italic|oblique|slanted/.test(combined);
  let family = 'serif';
  if (/mono|courier|consolas|menlo|code/.test(combined)) family = 'mono';
  else if (/sans|helv|arial|gothic|futura|avenir|inter|roboto|calibri|verdana|tahoma|trebuchet|frutiger|gill/.test(combined)) family = 'sans';
  else if (/serif|times|garamond|georgia|palatino|baskerville|caslon|cambria|minion/.test(combined)) family = 'serif';
  return { family, bold, italic };
}

function majority(vals, fallback) {
  if (!vals.length) return fallback;
  const counts = new Map();
  for (const v of vals) counts.set(v, (counts.get(v) || 0) + 1);
  let best = fallback, bestN = -1;
  for (const [k, n] of counts) {
    if (n > bestN) { best = k; bestN = n; }
  }
  return best;
}

function sortReadingOrder(lines, pageW) {
  const mid = pageW / 2;
  const leftOnly = lines.filter((l) => l.x1 <= mid + 8);
  const rightOnly = lines.filter((l) => l.x0 >= mid - 8);
  const spanning = lines.filter((l) => l.x1 > mid + 8 && l.x0 < mid - 8);
  if (leftOnly.length >= 3 && rightOnly.length >= 3 && spanning.length <= lines.length * 0.35) {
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
      blocks.push({ lines: [l], gaps: [], chars: l.text.length, standalone: true, dark: !!l.dark });
      continue;
    }
    let target = null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.standalone) continue;
      const last = b.lines.at(-1);
      const first = b.lines[0];
      const blockMedH = median(b.lines.map((x) => x.h), last.h);
      const refH = Math.max(l.h, blockMedH);
      const minH = Math.min(l.h, blockMedH);
      const gap = l.y0 - last.y1;
      if (gap < -refH * 0.4 || gap > refH * maxGapFactor) continue;

      const bx0 = Math.min(...b.lines.map((x) => x.x0));
      const bx1 = Math.max(...b.lines.map((x) => x.x1));
      const bW = bx1 - bx0;
      if (l.x1 < bx0 || l.x0 > bx1) continue;

      // Compare against block median height (not single outlier line) and allow shorter lowercase
      // closing lines (e.g. "plus loin et beaucoup plus vite.") to stay attached to their paragraph.
      const normalGap = b.gaps.length ? median(b.gaps, refH * 0.25) : refH * 0.25;
      const flushLeftCont = Math.abs(l.x0 - bx0) < refH * 1.2 && gap <= normalGap + 4;
      const maxHeightRatio = (flushLeftCont && l.h < blockMedH) ? 1.52 : 1.30;
      if (refH / Math.max(1, minH) > maxHeightRatio) continue;

      const firstCenter = (first.x0 + first.x1) / 2;
      const curCenter = (l.x0 + l.x1) / 2;
      const centered = Math.abs(curCenter - firstCenter) < Math.max(16, refH * 1.8) &&
        Math.abs(l.x0 - first.x0) > refH * 0.8;

      // Paragraph & subheading break detection: split 1-line paragraphs across blank-line gaps
      // regardless of line width, keep subheadings distinct, and avoid 2,800-char monoliths.
      if (b.lines.length === 1) {
        if (gap > refH * 0.68) continue;
        if ((first.x1 - first.x0) < pageW * 0.62 && gap > refH * 0.50) continue;
        if (SENTENCE_END_RE.test(first.text.trim()) && gap > refH * 0.52) continue;
      }
      if (b.lines.length >= 2) {
        if (gap > Math.max(refH * 0.55, normalGap + refH * 0.42)) continue;
        const prevShort = bW > refH * 10 && (bx1 - last.x1) > Math.max(refH * 2.5, bW * 0.16);
        if (!centered && prevShort && SENTENCE_END_RE.test(last.text.trim())) continue;
        const bodyLeft = median(b.lines.slice(1).map((x) => x.x0), bx0);
        const isNewIndent = !centered && (l.x0 - bodyLeft) >= refH * 0.75 && (l.x0 - bodyLeft) <= refH * 3.8;
        if (isNewIndent && SENTENCE_END_RE.test(last.text.trim())) continue;
        if (b.chars >= 1750 && SENTENCE_END_RE.test(last.text.trim())) continue;
        if (b.chars >= 2100) continue;
      }

      const leftAligned = Math.abs(l.x0 - first.x0) < Math.max(20, refH * 2.4) ||
        Math.abs(l.x0 - bx0) < Math.max(16, refH * 1.8);
      const indentFollow = b.lines.length === 1 && first.x0 > l.x0 && (first.x0 - l.x0) < refH * 3.8 &&
        Math.abs(l.x1 - first.x1) < Math.max(36, refH * 4.5);
      const centerAligned = Math.abs(curCenter - firstCenter) < Math.max(16, refH * 1.8);
      if (leftAligned || indentFollow || centerAligned) {
        target = b;
        break;
      }
    }
    if (target) {
      const prev = target.lines.at(-1);
      target.gaps.push(Math.max(0, l.y0 - prev.y1));
      target.lines.push(l);
      target.chars += l.text.length + 1;
    } else {
      blocks.push({ lines: [l], gaps: [], chars: l.text.length, standalone: false, dark: false });
    }
  }

  const out = blocks.map((b, idx) => {
    const ls = b.lines;
    const x0 = Math.min(...ls.map((l) => l.x0));
    const y0 = Math.min(...ls.map((l) => l.y0));
    const x1 = Math.max(...ls.map((l) => l.x1));
    const y1 = Math.max(...ls.map((l) => l.y1));
    const { fontSize, lineHeight, pitch, hasPitch } = measureTypography(ls, source);
    const padX = b.standalone ? 3 : 2;
    const padY = b.standalone ? 1 : 2;
    const text = dehyphenate(ls.map((l) => l.text));
    const align = b.standalone ? 'center' : inferAlign(ls, pageW);
    const indent = b.standalone ? 0 : inferIndent(ls, align, fontSize);
    const family = b.standalone
      ? 'sans'
      : majority(ls.map((l) => l.family).filter(Boolean), 'serif');
    const bold = b.standalone || isShortHeading(text)
      ? true
      : majority(ls.map((l) => l.bold).filter((v) => typeof v === 'boolean'), false);
    const italic = majority(ls.map((l) => l.italic).filter((v) => typeof v === 'boolean'), false);

    return {
      id: idx,
      kind: b.standalone ? 'label' : 'prose',
      text,
      box: clampBox({ x: x0 - padX, y: y0 - padY, w: (x1 - x0) + padX * 2, h: (y1 - y0) + padY * 2 }, pageW, pageH),
      lines: ls.map((l) => ({ x: +l.x0.toFixed(1), y: +l.y0.toFixed(1), w: +(l.x1 - l.x0).toFixed(1), h: +l.h.toFixed(1) })),
      size: fontSize,
      lineHeight,
      pitch,
      hasPitch,
      align,
      indent,
      family,
      bold,
      italic,
      source,
    };
  }).filter((b) => !isNoiseText(b.text));

  return harmonizeTiers(out);
}

// Digital PDF text extraction using real item widths, baseline grouping, and PDF font styles.
export function extractDigitalBlocks(textContent, viewport) {
  const pageW = viewport.width;
  const pageH = viewport.height;
  const scale = viewport.scale || 1;
  const styles = textContent?.styles || {};
  const spans = [];

  for (const it of textContent?.items || []) {
    if (!it.str || !it.str.trim()) continue;
    const tx = mulTransform(viewport.transform, it.transform);
    if (Math.abs(tx[1]) > Math.abs(tx[0]) * 0.5) continue;
    const h = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 10;
    const w = (typeof it.width === 'number' && it.width > 0)
      ? it.width * scale
      : Math.max(h * 0.5, it.str.length * h * 0.52);
    const hints = parseFontHints(it.fontName, styles[it.fontName]);
    spans.push({ str: it.str, x0: tx[4], x1: tx[4] + w, by: tx[5], h, ...hints });
  }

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
      lines.push({
        text, x0, y0, x1, y1, h,
        family: majority(seg.map((s) => s.family), 'serif'),
        bold: majority(seg.map((s) => s.bold), false),
        italic: majority(seg.map((s) => s.italic), false),
        standalone: isShortHeading(text) && x1 - x0 < pageW * 0.45,
      });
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
