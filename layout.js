// Pure layout extraction & page-level typographic harmonization in top-left PDF points.
// Handles both born-digital PDFs (pdf.js getTextContent) and full-page PP-OCRv6 scans.

const URL_ONLY_RE = /^(?:https?:\/\/|www\.)\S+$/i;
const SENTENCE_END_RE = /[.!?»"')\]…]$/;

const CJK_SINGLE_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const DEHYPHEN_WORD_RE = /^[("'«“‘\[{¿¡]*(?:\p{L}+['’\-\u2010])*\p{L}{2,}[-\u00AD\u2010]$/u;

export function isNoiseText(text, score = 1) {
  if (score < 0.65) return true;
  const t = String(text || '').trim();
  if (!t || URL_ONLY_RE.test(t)) return true;
  const letters = (t.match(/\p{L}/gu) || []).length;
  const nonSpace = t.replace(/\s+/g, '').length;
  if (nonSpace === 0) return true;
  if (letters === 1 && CJK_SINGLE_RE.test(t)) return false;
  if (letters < 2) return true;
  if (letters / nonSpace >= 0.45) return false;
  // Preserve short alphanumeric/unit labels like "120 kg" or "100% bio" containing a real word.
  if (/\p{L}{2,}/u.test(t)) {
    const digits = (t.match(/\p{Nd}/gu) || []).length;
    if ((letters + digits) / nonSpace >= 0.75) return false;
  }
  return true;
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
    if (DEHYPHEN_WORD_RE.test(lastWord) && /^\p{Ll}/u.test(line)) {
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
  const minW = Math.min(1, pageW);
  const minH = Math.min(1, pageH);
  const maxX = Math.max(0, pageW - minW);
  const maxY = Math.max(0, pageH - minH);
  const x = Math.max(0, Math.min(maxX, b.x));
  const y = Math.max(0, Math.min(maxY, b.y));
  const x1 = Math.max(x + minW, Math.min(pageW, b.x + b.w));
  const y1 = Math.max(y + minH, Math.min(pageH, b.y + b.h));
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
// Uses heaviest-first diameter-bounded complete-linkage clustering to prevent transitive drift.
export function harmonizeTiers(blocks) {
  const prose = (blocks || []).filter((b) => b.kind === 'prose');
  if (!prose.length) return blocks;

  const MAX_TIER_RATIO = 1.28;
  const entries = prose.map((b) => ({
    b,
    metric: b.size,
    weight: Math.max(1, b.lines?.length || 1),
  })).sort((a, b) => b.weight - a.weight || a.metric - b.metric);

  const tiers = [];
  for (const e of entries) {
    let best = null;
    let bestDist = Infinity;
    for (const t of tiers) {
      const newMin = Math.min(t.min, e.metric);
      const newMax = Math.max(t.max, e.metric);
      if (newMax / Math.max(1e-6, newMin) > MAX_TIER_RATIO) continue;
      const relDist = Math.abs(e.metric - t.anchor) / Math.max(e.metric, t.anchor, 1);
      if (relDist <= 0.22 && relDist < bestDist) {
        best = t;
        bestDist = relDist;
      }
    }
    if (best) {
      best.items.push(e);
      best.min = Math.min(best.min, e.metric);
      best.max = Math.max(best.max, e.metric);
      best.anchor = weightedMedian(best.items.map((x) => ({ v: x.metric, w: x.weight })), best.anchor);
    } else {
      tiers.push({ anchor: e.metric, min: e.metric, max: e.metric, items: [e] });
    }
  }

  tiers.sort((a, b) => a.anchor - b.anchor);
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
      if (o === b) continue;
      const horizOverlap = o.box.x < b.box.x + b.box.w && o.box.x + o.box.w > b.box.x;
      if (!horizOverlap) continue;
      const otherBottom = o.box.y + o.box.h;
      if ((o.box.y >= bottom || otherBottom > bottom) && o.box.y < nextTop) {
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

const byY = (a, b) => a.y0 - b.y0 || a.x0 - b.x0;

function findBestGutter(lines) {
  if (lines.length < 4) return null;
  const medH = median(lines.map((l) => l.h), 10);
  const minGutter = Math.max(medH * 1.1, 8);
  const coords = [...new Set(lines.flatMap((l) => [l.x0, l.x1]))].sort((a, b) => a - b);
  let best = null;

  for (let i = 0; i < coords.length - 1; i++) {
    if (coords[i + 1] - coords[i] < 1e-6) continue;
    const cutX = (coords[i] + coords[i + 1]) / 2;
    let leftCount = 0, rightCount = 0, spanCount = 0;
    let maxLeftX1 = -Infinity, minRightX0 = Infinity;
    let leftMinY = Infinity, leftMaxY = -Infinity;
    let rightMinY = Infinity, rightMaxY = -Infinity;

    for (const l of lines) {
      if (l.x1 <= cutX) {
        leftCount++;
        if (l.x1 > maxLeftX1) maxLeftX1 = l.x1;
        if (l.y0 < leftMinY) leftMinY = l.y0;
        if (l.y1 > leftMaxY) leftMaxY = l.y1;
      } else if (l.x0 >= cutX) {
        rightCount++;
        if (l.x0 < minRightX0) minRightX0 = l.x0;
        if (l.y0 < rightMinY) rightMinY = l.y0;
        if (l.y1 > rightMaxY) rightMaxY = l.y1;
      } else {
        spanCount++;
      }
    }

    if (leftCount < 2 || rightCount < 2) continue;
    if (spanCount > lines.length * 0.35) continue;
    const gutterW = minRightX0 - maxLeftX1;
    if (gutterW < minGutter) continue;
    const yOverlap = Math.min(leftMaxY, rightMaxY) - Math.max(leftMinY, rightMinY);
    if (yOverlap <= 0) continue;

    const balance = Math.min(leftCount, rightCount) / Math.max(leftCount, rightCount);
    if (
      !best ||
      spanCount < best.spanCount ||
      (spanCount === best.spanCount && gutterW > best.gutterW + 1) ||
      (spanCount === best.spanCount && Math.abs(gutterW - best.gutterW) <= 1 && balance > best.balance)
    ) {
      best = { cutX, spanCount, gutterW, balance };
    }
  }
  return best;
}

function sortReadingOrder(lines, pageW, depth = 0) {
  if (lines.length <= 1 || depth >= 8) return [...lines].sort(byY);

  const gutter = findBestGutter(lines);
  if (gutter) {
    const { cutX } = gutter;
    const left = [];
    const right = [];
    const spanning = [];
    for (const l of lines) {
      if (l.x1 <= cutX) left.push(l);
      else if (l.x0 >= cutX) right.push(l);
      else spanning.push(l);
    }

    if (!spanning.length) {
      return [...sortReadingOrder(left, pageW, depth + 1), ...sortReadingOrder(right, pageW, depth + 1)];
    }

    const spanSorted = spanning.sort(byY);
    const spanCy = spanSorted.map((s) => (s.y0 + s.y1) / 2);
    const bands = Array.from({ length: spanSorted.length + 1 }, () => ({ left: [], right: [] }));
    const assignBand = (arr, side) => {
      for (const l of arr) {
        const cy = (l.y0 + l.y1) / 2;
        let idx = spanSorted.length;
        for (let k = 0; k < spanCy.length; k++) {
          if (cy < spanCy[k]) { idx = k; break; }
        }
        bands[idx][side].push(l);
      }
    };
    assignBand(left, 'left');
    assignBand(right, 'right');

    const out = [];
    for (let k = 0; k < bands.length; k++) {
      if (bands[k].left.length) out.push(...sortReadingOrder(bands[k].left, pageW, depth + 1));
      if (bands[k].right.length) out.push(...sortReadingOrder(bands[k].right, pageW, depth + 1));
      if (k < spanSorted.length) out.push(spanSorted[k]);
    }
    return out;
  }

  // Fallback for pages whose upper and lower sections use incompatible column counts
  // (e.g., 2-col above a full-width heading and 3-col below): split at isolated full-width dividers.
  if (lines.length >= 6) {
    const sorted = [...lines].sort(byY);
    const minX = Math.min(...sorted.map((l) => l.x0));
    const maxX = Math.max(...sorted.map((l) => l.x1));
    const spanW = maxX - minX;
    if (spanW > 0) {
      const dividers = [];
      for (let i = 0; i < sorted.length; i++) {
        const l = sorted[i];
        if ((l.x1 - l.x0) < spanW * 0.6) continue;
        let overlapsAny = false;
        for (let j = 0; j < sorted.length; j++) {
          if (i === j) continue;
          if (sorted[j].y0 < l.y1 && sorted[j].y1 > l.y0) { overlapsAny = true; break; }
        }
        if (!overlapsAny) dividers.push(i);
      }
      if (dividers.length && dividers.length < sorted.length - 3) {
        const segments = [];
        let prev = 0;
        let anyMultiCol = false;
        for (const d of dividers) {
          if (d > prev) {
            const band = sorted.slice(prev, d);
            if (findBestGutter(band)) anyMultiCol = true;
            segments.push({ band });
          }
          segments.push({ divider: sorted[d] });
          prev = d + 1;
        }
        if (prev < sorted.length) {
          const band = sorted.slice(prev);
          if (findBestGutter(band)) anyMultiCol = true;
          segments.push({ band });
        }
        if (anyMultiCol) {
          const out = [];
          for (const seg of segments) {
            if (seg.divider) out.push(seg.divider);
            else out.push(...sortReadingOrder(seg.band, pageW, depth + 1));
          }
          return out;
        }
      }
    }
  }

  return [...lines].sort(byY);
}

function resolveBoxOverlaps(blocks, rawBoxes, pageW, pageH) {
  const minW = Math.min(1, pageW);
  const minH = Math.min(1, pageH);
  const n = blocks.length;
  for (let i = 0; i < n; i++) {
    const a = blocks[i].box;
    const ra = rawBoxes[i];
    for (let j = i + 1; j < n; j++) {
      const b = blocks[j].box;
      const rb = rawBoxes[j];
      const ax1 = a.x + a.w, ay1 = a.y + a.h;
      const bx1 = b.x + b.w, by1 = b.y + b.h;
      const ox = Math.min(ax1, bx1) - Math.max(a.x, b.x);
      const oy = Math.min(ay1, by1) - Math.max(a.y, b.y);
      if (ox <= 0 || oy <= 0) continue;

      const rawSepX = ra.x1 <= rb.x0 || rb.x1 <= ra.x0;
      const rawSepY = ra.y1 <= rb.y0 || rb.y1 <= ra.y0;

      let splitAxis = null;
      if (rawSepX && !rawSepY) splitAxis = 'x';
      else if (rawSepY && !rawSepX) splitAxis = 'y';
      else if (rawSepX && rawSepY) splitAxis = ox <= oy ? 'x' : 'y';
      else if (ox <= oy && ox <= 8) splitAxis = 'x';
      else if (oy <= 8) splitAxis = 'y';

      if (splitAxis === 'x') {
        const leftIsA = (ra.x0 + ra.x1) <= (rb.x0 + rb.x1);
        const L = leftIsA ? a : b;
        const R = leftIsA ? b : a;
        const rL = leftIsA ? ra : rb;
        const rR = leftIsA ? rb : ra;
        const mid = rawSepX
          ? (rL.x1 + rR.x0) / 2
          : (R.x + (L.x + L.w)) / 2;
        const newLx1 = Math.min(L.x + L.w, mid);
        const newRx = Math.max(R.x, mid);
        if (newLx1 - L.x >= minW && (R.x + R.w) - newRx >= minW) {
          L.w = newLx1 - L.x;
          R.w = (R.x + R.w) - newRx;
          R.x = newRx;
        }
      } else if (splitAxis === 'y') {
        const topIsA = (ra.y0 + ra.y1) <= (rb.y0 + rb.y1);
        const T = topIsA ? a : b;
        const B = topIsA ? b : a;
        const rT = topIsA ? ra : rb;
        const rB = topIsA ? rb : ra;
        const mid = rawSepY
          ? (rT.y1 + rB.y0) / 2
          : (B.y + (T.y + T.h)) / 2;
        const newTy1 = Math.min(T.y + T.h, mid);
        const newBy = Math.max(B.y, mid);
        if (newTy1 - T.y >= minH && (B.y + B.h) - newBy >= minH) {
          T.h = newTy1 - T.y;
          B.h = (B.y + B.h) - newBy;
          B.y = newBy;
        }
      }
    }
  }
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

  const out = [];
  const rawBoxes = [];
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    const ls = b.lines;
    const text = dehyphenate(ls.map((l) => l.text));
    if (isNoiseText(text)) continue;
    const x0 = Math.min(...ls.map((l) => l.x0));
    const y0 = Math.min(...ls.map((l) => l.y0));
    const x1 = Math.max(...ls.map((l) => l.x1));
    const y1 = Math.max(...ls.map((l) => l.y1));
    const { fontSize, lineHeight, pitch, hasPitch } = measureTypography(ls, source);
    const padX = b.standalone ? 3 : 2;
    const padY = b.standalone ? 1 : 2;
    const align = b.standalone ? 'center' : inferAlign(ls, pageW);
    const indent = b.standalone ? 0 : inferIndent(ls, align, fontSize);
    const family = b.standalone
      ? 'sans'
      : majority(ls.map((l) => l.family).filter(Boolean), 'serif');
    const bold = b.standalone || isShortHeading(text)
      ? true
      : majority(ls.map((l) => l.bold).filter((v) => typeof v === 'boolean'), false);
    const italic = majority(ls.map((l) => l.italic).filter((v) => typeof v === 'boolean'), false);

    out.push({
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
    });
    rawBoxes.push({ x0, y0, x1, y1 });
  }

  resolveBoxOverlaps(out, rawBoxes, pageW, pageH);
  return harmonizeTiers(out);
}

const DEFAULT_PDF_OPS = Object.freeze({
  save: 10,
  restore: 11,
  transform: 12,
  paintImageMaskXObject: 83,
  paintImageXObject: 85,
  paintInlineImageXObject: 86,
  paintImageXObjectRepeat: 88,
});

// Detect whether a PDF operator list paints any image covering >= 65% of the page area.
// Pure Core: walks a 2D affine CTM stack without importing pdf.js or touching browser globals.
export function detectFullPageImage(opList, pageW, pageH, OPS = DEFAULT_PDF_OPS) {
  if (
    !opList ||
    !Array.isArray(opList.fnArray) ||
    !Array.isArray(opList.argsArray) ||
    !Number.isFinite(pageW) ||
    !Number.isFinite(pageH) ||
    pageW <= 0 ||
    pageH <= 0
  ) {
    return false;
  }

  const ops = OPS && typeof OPS === 'object' ? OPS : DEFAULT_PDF_OPS;
  const saveOp = ops.save;
  const restoreOp = ops.restore;
  const transformOp = ops.transform;
  const imgXObj = ops.paintImageXObject;
  const imgInline = ops.paintInlineImageXObject;
  const imgMask = ops.paintImageMaskXObject;
  const imgRepeat = ops.paintImageXObjectRepeat;

  const threshold = 0.65 * (pageW * pageH);
  const fns = opList.fnArray;
  const argsArr = opList.argsArray;
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];

  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i];
    if (fn === saveOp) {
      stack.push(ctm.slice());
    } else if (fn === restoreOp) {
      ctm = stack.length ? stack.pop() : [1, 0, 0, 1, 0, 0];
    } else if (fn === transformOp) {
      const a = argsArr[i];
      if (
        Array.isArray(a) &&
        a.length >= 6 &&
        Number.isFinite(a[0]) &&
        Number.isFinite(a[1]) &&
        Number.isFinite(a[2]) &&
        Number.isFinite(a[3]) &&
        Number.isFinite(a[4]) &&
        Number.isFinite(a[5])
      ) {
        ctm = mulTransform(ctm, a);
      }
    } else if (fn === imgXObj || fn === imgInline || fn === imgMask || fn === imgRepeat) {
      const area = Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]);
      if (Number.isFinite(area) && area >= threshold) return true;
    }
  }

  return false;
}

// Digital PDF text extraction using real item widths, baseline grouping, and PDF font styles.
export function extractDigitalBlocks(textContent, viewport, opts = {}) {
  const pageW = viewport?.width;
  const pageH = viewport?.height;
  if (!(pageW > 0) || !(pageH > 0) || !Number.isFinite(pageW) || !Number.isFinite(pageH) || !Array.isArray(viewport?.transform)) {
    return { isDigital: false, alphaChars: 0, blocks: [] };
  }
  const scale = (typeof viewport.scale === 'number' && Number.isFinite(viewport.scale) && viewport.scale > 0)
    ? viewport.scale
    : (Math.hypot(viewport.transform[0], viewport.transform[1]) || 1);
  const hasFullPageImage = Boolean(opts?.hasFullPageImage);
  const styles = textContent?.styles || {};
  const spans = [];

  for (const it of textContent?.items || []) {
    if (!it || !it.str || !it.str.trim()) continue;
    if (!Array.isArray(it.transform) || it.transform.length < 6) continue;
    const tx = mulTransform(viewport.transform, it.transform);
    if (!tx.every(Number.isFinite)) continue;
    // Reject vertical, diagonal, and 180-deg upside-down text transforms.
    if (tx[0] <= 0 || Math.abs(tx[1]) > tx[0] * 0.5) continue;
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
    const colGap = Math.max(medH * 1.4, 11 * scale);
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
  if (alphaChars < 40) {
    // Distinguish short born-digital cover/chapter pages (4-39 alpha chars) from image-only scans
    // carrying stray URL/page-number/tiny (<=10pt) top/bottom 8% edge stamps or full-page scan artwork.
    if (hasFullPageImage || alphaChars < 4) {
      return { isDigital: false, alphaChars, blocks: [] };
    }
    const topBand = pageH * 0.08;
    const bottomBand = pageH * 0.92;
    let substantiveAlpha = 0;
    for (const l of lines) {
      if (isNoiseText(l.text)) continue;
      const ptSize = l.h / scale;
      const cy = (l.y0 + l.y1) / 2;
      if (ptSize <= 10 + 1e-6 && (cy <= topBand || cy >= bottomBand)) continue;
      substantiveAlpha += (l.text.match(/\p{L}/gu) || []).length;
    }
    if (substantiveAlpha < 4) {
      return { isDigital: false, alphaChars, blocks: [] };
    }
  }

  const blocks = clusterLines(lines, pageW, pageH, { source: 'pdf', maxGapFactor: 1.05 });
  if (!blocks.length) return { isDigital: false, alphaChars, blocks: [] };
  return { isDigital: true, alphaChars, blocks };
}

function isVerticalPoly(it) {
  if (Array.isArray(it.poly) && it.poly.length >= 4 && it.poly[0] && it.poly[1]) {
    const p0 = it.poly[0], p1 = it.poly[1];
    const x0 = p0[0] ?? p0.x, y0 = p0[1] ?? p0.y;
    const x1 = p1[0] ?? p1.x, y1 = p1[1] ?? p1.y;
    if (Number.isFinite(x0) && Number.isFinite(y0) && Number.isFinite(x1) && Number.isFinite(y1)) {
      if (Math.abs(y1 - y0) > Math.abs(x1 - x0) * 1.2) return true;
    }
  }
  return (it.y1 - it.y0) > 1.8 * Math.max(1, it.x1 - it.x0);
}

// Group full-page PP-OCRv6 line detections into prose paragraphs + isolated figure labels.
export function groupOcrItems(rawItems, canvasW, canvasH, pageW, pageH, isDarkFn = null) {
  if (!(canvasW > 0) || !(canvasH > 0) || !(pageW > 0) || !(pageH > 0)) return [];
  if (!Number.isFinite(canvasW) || !Number.isFinite(canvasH) || !Number.isFinite(pageW) || !Number.isFinite(pageH)) return [];
  const sx = pageW / canvasW;
  const sy = pageH / canvasH;
  const lines = [];

  for (const it of rawItems || []) {
    if (!it) continue;
    const rx0 = Number(it.x0), ry0 = Number(it.y0), rx1 = Number(it.x1), ry1 = Number(it.y1);
    if (!Number.isFinite(rx0) || !Number.isFinite(ry0) || !Number.isFinite(rx1) || !Number.isFinite(ry1)) continue;
    const nx0 = Math.min(rx0, rx1), nx1 = Math.max(rx0, rx1);
    const ny0 = Math.min(ry0, ry1), ny1 = Math.max(ry0, ry1);
    if (nx1 <= nx0 || ny1 <= ny0) continue;
    if (isVerticalPoly({ ...it, x0: nx0, y0: ny0, x1: nx1, y1: ny1 })) continue;
    const text = String(it.text || '').replace(/\s+/g, ' ').trim();
    if (isNoiseText(text, it.score ?? 1)) continue;
    const x0 = nx0 * sx, y0 = ny0 * sy, x1 = nx1 * sx, y1 = ny1 * sy;
    const h = Math.max(4, y1 - y0);
    const w = Math.max(4, x1 - x0);
    const dark = isDarkFn ? !!isDarkFn({ x: nx0, y: ny0, w: nx1 - nx0, h: ny1 - ny0 }) : false;
    const standalone = dark || (isShortHeading(text) && w < pageW * 0.48);
    lines.push({ text, x0, y0, x1, y1, h, dark, standalone });
  }

  return clusterLines(lines, pageW, pageH, { source: 'ocr', maxGapFactor: 1.15 });
}
