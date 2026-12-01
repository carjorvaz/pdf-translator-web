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
  const lefts = lines.map((l) => (l.dropCapLeft ?? l.x0));
  const rights = lines.map((l) => l.x1);
  const centers = lines.map((l, i) => (lefts[i] + rights[i]) / 2);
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
    const firstIndented = lefts[0] - lefts[1] > h * 0.7;
    const bodyStart = firstIndented ? 1 : 0;
    if (lines.length - 1 - bodyStart >= 2) {
      const bLefts = lefts.slice(bodyStart, -1);
      const bRights = rights.slice(bodyStart, -1);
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
  if (lines[0].dropCapGroup != null) return 0;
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
  const tableBounds = new Map();
  for (const l of lines) {
    if (l.tableId == null) continue;
    const tb = tableBounds.get(l.tableId);
    if (tb) {
      if (l.x0 < tb.x0) tb.x0 = l.x0;
      if (l.x1 > tb.x1) tb.x1 = l.x1;
    } else {
      tableBounds.set(l.tableId, { x0: l.x0, x1: l.x1 });
    }
  }
  let best = null;

  for (let i = 0; i < coords.length - 1; i++) {
    if (coords[i + 1] - coords[i] < 1e-6) continue;
    const cutX = (coords[i] + coords[i + 1]) / 2;
    let slicesTable = false;
    for (const tb of tableBounds.values()) {
      if (tb.x0 < cutX && tb.x1 > cutX) { slicesTable = true; break; }
    }
    if (slicesTable) continue;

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

const byTableRowMajor = (a, b) =>
  (a.tableRow - b.tableRow) || (a.tableCol - b.tableCol) || (a.y0 - b.y0) || (a.x0 - b.x0);

function sortReadingOrder(lines, pageW, depth = 0) {
  if (lines.length <= 1 || depth >= 8) return [...lines].sort(byY);

  // Preserve strict row-major order inside detected digital table bands, partitioning
  // surrounding prose above/between/below tables vertically before column gutter splits.
  const tablesById = new Map();
  const nonTable = [];
  for (const l of lines) {
    if (l.tableId != null) {
      let t = tablesById.get(l.tableId);
      if (!t) {
        t = { id: l.tableId, lines: [], minY: l.y0, maxY: l.y1 };
        tablesById.set(l.tableId, t);
      }
      t.lines.push(l);
      if (l.y0 < t.minY) t.minY = l.y0;
      if (l.y1 > t.maxY) t.maxY = l.y1;
    } else {
      nonTable.push(l);
    }
  }

  if (tablesById.size > 0) {
    if (nonTable.length === 0) {
      const sortedTables = [...tablesById.values()].sort((a, b) => a.minY - b.minY);
      return sortedTables.flatMap((t) => [...t.lines].sort(byTableRowMajor));
    }
    const cleanTables = [];
    const overlappedTableIds = new Set();
    for (const t of tablesById.values()) {
      const overlapsOther = nonTable.some((l) => {
        const cy = (l.y0 + l.y1) / 2;
        return cy >= t.minY && cy <= t.maxY;
      });
      if (overlapsOther) overlappedTableIds.add(t.id);
      else cleanTables.push(t);
    }
    if (cleanTables.length > 0) {
      cleanTables.sort((a, b) => a.minY - b.minY);
      const bands = Array.from({ length: cleanTables.length + 1 }, () => []);
      for (const l of lines) {
        if (l.tableId != null && !overlappedTableIds.has(l.tableId)) continue;
        const cy = (l.y0 + l.y1) / 2;
        let idx = cleanTables.length;
        for (let k = 0; k < cleanTables.length; k++) {
          if (cy < cleanTables[k].minY) { idx = k; break; }
        }
        bands[idx].push(l);
      }
      const out = [];
      for (let k = 0; k < bands.length; k++) {
        if (bands[k].length) out.push(...sortReadingOrder(bands[k], pageW, depth + 1));
        if (k < cleanTables.length) out.push(...[...cleanTables[k].lines].sort(byTableRowMajor));
      }
      return out;
    }
  }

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

function clusterLines(lines, pageW, pageH, { source, maxGapFactor, skew = null }) {
  const ordered = sortReadingOrder(lines, pageW);
  const blocks = [];

  for (const l of ordered) {
    if (l.standalone) {
      blocks.push({ lines: [l], gaps: [], chars: l.text.length, standalone: true, dark: !!l.dark });
      continue;
    }
    if (l.tableId != null) {
      const prev = blocks.at(-1);
      if (
        prev &&
        prev.tableId === l.tableId &&
        prev.tableRow === l.tableRow &&
        prev.tableCol === l.tableCol
      ) {
        const last = prev.lines.at(-1);
        prev.gaps.push(Math.max(0, l.y0 - last.y1));
        prev.lines.push(l);
        prev.chars += l.text.length + 1;
      } else {
        blocks.push({
          lines: [l],
          gaps: [],
          chars: l.text.length,
          standalone: false,
          dark: false,
          tableId: l.tableId,
          tableRow: l.tableRow,
          tableCol: l.tableCol,
        });
      }
      continue;
    }
    let target = null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.standalone || b.tableId != null) continue;
      const last = b.lines.at(-1);
      const first = b.lines[0];
      const sameDropCap = last.dropCapGroup != null && last.dropCapGroup === l.dropCapGroup;
      const blockMedH = median(b.lines.map((x) => x.h), last.h);
      const refH = Math.max(l.h, blockMedH);
      const minH = Math.min(l.h, blockMedH);
      const gap = l.y0 - last.y1;
      if (gap < -refH * 0.4 || gap > refH * maxGapFactor) continue;

      const bx0 = Math.min(...b.lines.map((x) => (x.dropCapLeft ?? x.x0)));
      const bx1 = Math.max(...b.lines.map((x) => x.x1));
      const bW = bx1 - bx0;
      if (l.x1 < bx0 || l.x0 > bx1) continue;

      // In born-digital PDFs font size is exact, so a significant size drop (e.g. 11pt body -> 8.5pt footnote)
      // always starts a distinct block. In OCR, allow shorter lowercase closing lines to stay attached.
      const normalGap = b.gaps.length ? median(b.gaps, refH * 0.25) : refH * 0.25;
      const flushLeftCont = Math.abs(l.x0 - bx0) < refH * 1.2 && gap <= normalGap + 4;
      const maxHeightRatio = source === 'pdf'
        ? 1.18
        : ((flushLeftCont && l.h < blockMedH) ? 1.52 : 1.30);
      if (refH / Math.max(1, minH) > maxHeightRatio) continue;

      if (sameDropCap) {
        target = b;
        break;
      }

      const firstLeft = first.dropCapLeft ?? first.x0;
      const firstCenter = (firstLeft + first.x1) / 2;
      const curCenter = (l.x0 + l.x1) / 2;
      const centered = Math.abs(curCenter - firstCenter) < Math.max(16, refH * 1.8) &&
        Math.abs(l.x0 - firstLeft) > refH * 0.8;

      // Paragraph & subheading break detection: split 1-line paragraphs across blank-line gaps
      // regardless of line width, keep subheadings distinct, and avoid 2,800-char monoliths.
      if (b.lines.length === 1) {
        if (gap > refH * 0.68) continue;
        if ((first.x1 - firstLeft) < pageW * 0.62 && gap > refH * 0.50) continue;
        if (SENTENCE_END_RE.test(first.text.trim()) && gap > refH * 0.52) continue;
      }
      if (b.lines.length >= 2) {
        if (gap > Math.max(refH * 0.55, normalGap + refH * 0.42)) continue;
        const prevShort = bW > refH * 10 && (bx1 - last.x1) > Math.max(refH * 2.5, bW * 0.16);
        if (!centered && prevShort && SENTENCE_END_RE.test(last.text.trim())) continue;
        const bodyLeft = first.dropCapLeft != null
          ? first.dropCapLeft
          : median(b.lines.slice(1).map((x) => x.x0), bx0);
        const isNewIndent = !centered && (l.x0 - bodyLeft) >= refH * 0.75 && (l.x0 - bodyLeft) <= refH * 3.8;
        if (isNewIndent && SENTENCE_END_RE.test(last.text.trim())) continue;
        if (b.chars >= 1750 && SENTENCE_END_RE.test(last.text.trim())) continue;
        if (b.chars >= 2100) continue;
      }

      const leftAligned = Math.abs(l.x0 - firstLeft) < Math.max(20, refH * 2.4) ||
        Math.abs(l.x0 - bx0) < Math.max(16, refH * 1.8);
      const indentFollow = b.lines.length === 1 && firstLeft > l.x0 && (firstLeft - l.x0) < refH * 3.8 &&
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

  let unrotateCenter = null;
  if (skew && skew.rad) {
    const cosR = Math.cos(skew.rad);
    const sinR = Math.sin(skew.rad);
    const { cx, cy, sx, sy } = skew;
    unrotateCenter = (px, py) => {
      const dx = px / sx - cx;
      const dy = py / sy - cy;
      return [
        (cx + dx * cosR - dy * sinR) * sx,
        (cy + dx * sinR + dy * cosR) * sy,
      ];
    };
  }

  const out = [];
  const rawBoxes = [];
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    const ls = b.lines;
    const text = dehyphenate(ls.map((l) => l.text));
    if (isNoiseText(text)) continue;
    const { fontSize, lineHeight, pitch, hasPitch } = measureTypography(ls, source);
    let x0 = Math.min(...ls.map((l) => (l.dropCapBox ? Math.min(l.x0, l.dropCapBox.x0) : l.x0)));
    let y0 = Math.min(...ls.map((l) => (l.dropCapBox ? Math.min(l.y0, l.dropCapBox.y0) : l.y0)));
    let x1 = Math.max(...ls.map((l) => (l.dropCapBox ? Math.max(l.x1, l.dropCapBox.x1) : l.x1)));
    let y1 = Math.max(...ls.map((l) => (l.dropCapBox ? Math.max(l.y1, l.dropCapBox.y1) : l.y1)));

    let mappedLines;
    if (unrotateCenter) {
      const bw = x1 - x0;
      const bh = y1 - y0;
      const [ocx, ocy] = unrotateCenter((x0 + x1) / 2, (y0 + y1) / 2);
      x0 = ocx - bw / 2;
      y0 = ocy - bh / 2;
      x1 = ocx + bw / 2;
      y1 = ocy + bh / 2;
      mappedLines = ls.map((l) => {
        const lw = l.x1 - l.x0;
        const lh = l.h;
        const [lcx, lcy] = unrotateCenter((l.x0 + l.x1) / 2, (l.y0 + l.y1) / 2);
        return { x: +(lcx - lw / 2).toFixed(1), y: +(lcy - lh / 2).toFixed(1), w: +lw.toFixed(1), h: +lh.toFixed(1) };
      });
    } else {
      mappedLines = ls.map((l) => ({ x: +l.x0.toFixed(1), y: +l.y0.toFixed(1), w: +(l.x1 - l.x0).toFixed(1), h: +l.h.toFixed(1) }));
    }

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
      lines: mappedLines,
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

const SINGLE_UPPER_RE = /^\p{Lu}$/u;

function buildDigitalLines(spanList, pageW, pageH, scale) {
  const sortedSpans = [...spanList].sort(
    (a, b) => (a.by - b.by) || (a.x0 - b.x0) || (a.x1 - b.x1) || a.str.localeCompare(b.str)
  );
  const rawLines = [];
  for (const s of sortedSpans) {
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

  for (const rl of rawLines) {
    rl.spans.sort((a, b) => (a.x0 - b.x0) || (a.x1 - b.x1) || a.str.localeCompare(b.str));
    rl.medH = weightedMedian(
      rl.spans.map((s) => ({ v: s.h, w: Math.max(1, s.str.trim().length) })),
      rl.refH
    );
    const minAlignedGap = Math.max(rl.medH * 0.85, 7 * scale);
    rl.candGaps = [];
    for (let i = 1; i < rl.spans.length; i++) {
      const w = rl.spans[i].x0 - rl.spans[i - 1].x1;
      if (w >= minAlignedGap) {
        rl.candGaps.push({ idx: i, x0: rl.spans[i - 1].x1, x1: rl.spans[i].x0, w });
      }
    }
  }

  const lines = [];
  for (let ri = 0; ri < rawLines.length; ri++) {
    const rl = rawLines[ri];
    const medH = rl.medH;
    const colGap = Math.max(medH * 1.4, 11 * scale);
    const minAlignedGap = Math.max(medH * 0.85, 7 * scale);
    const minOverlap = Math.max(medH * 0.5, 4 * scale);

    const segments = [[]];
    for (let i = 0; i < rl.spans.length; i++) {
      const s = rl.spans[i];
      const cur = segments.at(-1);
      if (cur.length) {
        const prev = cur.at(-1);
        const gap = s.x0 - prev.x1;
        let shouldSplit = gap > colGap;
        if (!shouldSplit && gap >= minAlignedGap) {
          for (let oj = 0; oj < rawLines.length; oj++) {
            if (oj === ri) continue;
            const other = rawLines[oj];
            if (!other.candGaps.length) continue;
            const maxH = Math.max(medH, other.medH);
            const minH = Math.min(medH, other.medH);
            if (Math.abs(other.by - rl.by) > maxH * 8) continue;
            if (maxH / Math.max(1, minH) > 1.35) continue;
            if (other.candGaps.some((og) => Math.min(s.x0, og.x1) - Math.max(prev.x1, og.x0) >= minOverlap)) {
              shouldSplit = true;
              break;
            }
          }
        }
        if (shouldSplit) segments.push([s]);
        else cur.push(s);
      } else {
        cur.push(s);
      }
    }

    for (const seg of segments) {
      const segH = weightedMedian(
        seg.map((s) => ({ v: s.h, w: Math.max(1, s.str.trim().length) })),
        medH
      );
      let text = '';
      for (let i = 0; i < seg.length; i++) {
        const s = seg[i];
        if (i > 0) {
          const gap = s.x0 - seg[i - 1].x1;
          if (gap > segH * 0.18 && !text.endsWith(' ') && !s.str.startsWith(' ')) text += ' ';
        }
        text += s.str;
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (!text || URL_ONLY_RE.test(text)) continue;
      const x0 = seg[0].x0;
      const x1 = Math.max(...seg.map((s) => s.x1));
      const h = Math.min(segH, pageH * 0.15);
      const y0 = rl.by - h * 0.88;
      const y1 = rl.by + h * 0.22;
      lines.push({
        text, x0, y0, x1, y1, h, by: rl.by,
        family: majority(seg.map((s) => s.family), 'serif'),
        bold: majority(seg.map((s) => s.bold), false),
        italic: majority(seg.map((s) => s.italic), false),
        standalone: isShortHeading(text) && x1 - x0 < pageW * 0.45,
      });
    }
  }
  return lines;
}

function findDropCapCandidateIndices(spans, scale) {
  const candidates = new Set();
  for (let i = 0; i < spans.length; i++) {
    const s = spans[i];
    if (!SINGLE_UPPER_RE.test(s.str.trim())) continue;
    const dcY0 = s.by - s.h * 0.88;
    const dcY1 = s.by + s.h * 0.22;
    const dcW = s.x1 - s.x0;

    let hasLeftOnBaseline = false;
    let rightHits = 0;
    for (let j = 0; j < spans.length; j++) {
      if (j === i) continue;
      const o = spans[j];
      const tol = Math.max(2.5, Math.min(s.h, o.h) * 0.45);
      if (
        Math.abs(o.by - s.by) <= tol &&
        o.x1 <= s.x0 + Math.min(s.h, o.h) * 0.5 &&
        (s.x0 - o.x1) <= Math.max(o.h * 2.5, 18 * scale)
      ) {
        hasLeftOnBaseline = true;
        break;
      }
      if (s.h < o.h * 1.75) continue;
      if (o.x0 < s.x1 - o.h * 0.45 || o.x0 <= s.x0 + dcW * 0.4) continue;
      if (o.x0 - s.x1 > Math.max(o.h * 1.8, dcW * 0.7, 14 * scale)) continue;
      const oy0 = o.by - o.h * 0.88;
      const oy1 = o.by + o.h * 0.22;
      if (oy1 > dcY0 - o.h * 0.45 && oy0 < dcY1 + o.h * 0.35) rightHits++;
    }
    if (!hasLeftOnBaseline && rightHits >= 2) candidates.add(i);
  }
  return candidates;
}

function matchDropCapLines(dc, lines, scale) {
  const dcY0 = dc.by - dc.h * 0.88;
  const dcY1 = dc.by + dc.h * 0.22;
  const dcW = dc.x1 - dc.x0;
  const adj = lines.filter((l) => {
    if (l.dropCapGroup != null) return false;
    if (dc.h < l.h * 1.75) return false;
    if (l.x0 < dc.x1 - l.h * 0.45 || l.x0 <= dc.x0 + dcW * 0.4) return false;
    if (l.x0 - dc.x1 > Math.max(l.h * 1.8, dcW * 0.7, 14 * scale)) return false;
    return l.y1 > dcY0 - l.h * 0.45 && l.y0 < dcY1 + l.h * 0.35;
  }).sort((a, b) => (a.by - b.by) || (a.x0 - b.x0));

  if (adj.length < 2 || adj.length > 4) return null;
  const first = adj[0];
  const last = adj.at(-1);
  if (!/^\p{L}/u.test(first.text)) return null;
  const minX0 = Math.min(...adj.map((l) => l.x0));
  const maxX0 = Math.max(...adj.map((l) => l.x0));
  if (maxX0 - minX0 > first.h * 0.9) return null;
  const minH = Math.min(...adj.map((l) => l.h));
  const maxH = Math.max(...adj.map((l) => l.h));
  if (maxH / Math.max(1, minH) > 1.25) return null;
  if (Math.abs(dcY0 - first.y0) > Math.max(first.h * 1.6, dc.h * 0.55)) return null;
  if (dc.by < first.by + first.h * 0.45 || dc.by > last.by + first.h * 0.95) return null;
  return { adj, dcY0, dcY1 };
}

function detectTableBands(lines) {
  if (lines.length < 4) return;
  const sorted = [...lines].sort((a, b) => (a.by - b.by) || (a.x0 - b.x0));
  const rows = [];
  for (const l of sorted) {
    const prev = rows.at(-1);
    if (prev && Math.abs(l.by - prev.by) <= Math.min(l.h, prev.medH) * 0.45) {
      prev.segs.push(l);
      prev.medH = median(prev.segs.map((s) => s.h), l.h);
      prev.by = median(prev.segs.map((s) => s.by), l.by);
    } else {
      rows.push({ by: l.by, medH: l.h, segs: [l] });
    }
  }
  for (const r of rows) r.segs.sort((a, b) => a.x0 - b.x0);

  let nextTableId = 0;
  let i = 0;
  while (i < rows.length) {
    if (rows[i].segs.length < 2) { i++; continue; }
    let j = i;
    while (j + 1 < rows.length && rows[j + 1].segs.length >= 2) {
      const dy = rows[j + 1].by - rows[j].by;
      const hMax = Math.max(rows[j].medH, rows[j + 1].medH);
      const hMin = Math.min(rows[j].medH, rows[j + 1].medH);
      if (dy > hMax * 4.5 || hMax / Math.max(1, hMin) > 1.35) break;
      j++;
    }

    const run = rows.slice(i, j + 1);
    if (run.length >= 2) {
      const allSegs = run.flatMap((r) => r.segs);
      const segHs = allSegs.map((s) => s.h);
      const cellH = median(segHs, 10);
      const sizeRatio = Math.max(...segHs) / Math.max(1, Math.min(...segHs));
      const hasHyphenWrap = allSegs.some((s) => {
        const lastWord = s.text.trim().split(/\s+/).at(-1) || '';
        return DEHYPHEN_WORD_RE.test(lastWord);
      });

      const cols = [];
      for (const s of [...allSegs].sort((a, b) => a.x0 - b.x0)) {
        const cur = cols.at(-1);
        if (cur && s.x0 <= cur.x1) {
          cur.x1 = Math.max(cur.x1, s.x1);
        } else {
          cols.push({ x0: s.x0, x1: s.x1 });
        }
      }

      let distinctColsOk = cols.length >= 2;
      const rowColAssignments = [];
      if (distinctColsOk) {
        for (const r of run) {
          const used = new Set();
          const assign = [];
          for (const s of r.segs) {
            const cIdx = cols.findIndex((col) => s.x0 >= col.x0 - 1e-6 && s.x1 <= col.x1 + 1e-6);
            if (cIdx < 0 || used.has(cIdx)) { distinctColsOk = false; break; }
            used.add(cIdx);
            assign.push([s, cIdx]);
          }
          if (!distinctColsOk) break;
          rowColAssignments.push(assign);
        }
      }

      const fillRatio = cols.length >= 2 ? allSegs.length / (run.length * cols.length) : 0;
      const pitches = [];
      for (let k = 1; k < run.length; k++) pitches.push(run[k].by - run[k - 1].by);
      const medPitch = median(pitches, cellH * 1.5);
      const minPitch = Math.min(...pitches);
      const maxPitch = Math.max(...pitches);

      const row0Bold = run[0].segs.filter((s) => s.bold).length / run[0].segs.length;
      const bodySegs = run.slice(1).flatMap((r) => r.segs);
      const bodyBold = bodySegs.filter((s) => s.bold).length / Math.max(1, bodySegs.length);
      const hasHeaderRow = row0Bold >= 0.75 && bodyBold <= 0.25;

      let hasColCont = false;
      for (const adjIdx of [i - 1, j + 1]) {
        if (adjIdx < 0 || adjIdx >= rows.length) continue;
        const adjRow = rows[adjIdx];
        if (adjRow.segs.length !== 1) continue;
        const dist = adjIdx < i ? (run[0].by - adjRow.by) : (adjRow.by - run.at(-1).by);
        const hRatio = Math.max(adjRow.medH, cellH) / Math.max(1, Math.min(adjRow.medH, cellH));
        if (dist <= medPitch * 1.25 && hRatio <= 1.2) {
          const seg = adjRow.segs[0];
          if (cols.some((col) => seg.x0 >= col.x0 - cellH && seg.x1 <= col.x1 + cellH)) {
            hasColCont = true;
          }
        }
      }

      const uniformPitch = maxPitch <= Math.max(medPitch * 1.65, cellH * 3.5);
      const isTable = distinctColsOk &&
        fillRatio >= 0.75 &&
        sizeRatio <= 1.25 &&
        !hasHyphenWrap &&
        uniformPitch &&
        (hasHeaderRow
          ? (minPitch >= cellH * 1.42 && medPitch >= cellH * 1.48)
          : (!(hasColCont && cols.length === 2) &&
            minPitch >= cellH * 1.48 &&
            medPitch >= cellH * (cols.length >= 3 ? 1.56 : 1.62)));

      if (isTable) {
        const tableId = nextTableId++;
        for (let rIdx = 0; rIdx < rowColAssignments.length; rIdx++) {
          for (const [seg, cIdx] of rowColAssignments[rIdx]) {
            seg.tableId = tableId;
            seg.tableRow = rIdx;
            seg.tableCol = cIdx;
            seg.standalone = false;
          }
        }
      }
    }
    i = j + 1;
  }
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

  const candIndices = findDropCapCandidateIndices(spans, scale);
  let lines;
  if (candIndices.size === 0) {
    lines = buildDigitalLines(spans, pageW, pageH, scale);
  } else {
    const bodySpans = spans.filter((_, idx) => !candIndices.has(idx));
    lines = buildDigitalLines(bodySpans, pageW, pageH, scale);
    const orderedCandIdx = [...candIndices].sort((a, b) => (spans[a].by - spans[b].by) || (spans[a].x0 - spans[b].x0));
    const confirmedIndices = new Set();
    let nextDcId = 0;
    const pendingMatches = [];

    for (const idx of orderedCandIdx) {
      const dc = spans[idx];
      const match = matchDropCapLines(dc, lines, scale);
      if (match) {
        confirmedIndices.add(idx);
        pendingMatches.push({ dc, match });
      }
    }

    if (confirmedIndices.size < candIndices.size) {
      const keptSpans = spans.filter((_, idx) => !confirmedIndices.has(idx));
      lines = buildDigitalLines(keptSpans, pageW, pageH, scale);
      for (const idx of orderedCandIdx) {
        if (!confirmedIndices.has(idx)) continue;
        const dc = spans[idx];
        const match = matchDropCapLines(dc, lines, scale);
        if (!match) continue;
        const dcId = nextDcId++;
        const first = match.adj[0];
        first.text = dc.str.trim() + first.text;
        first.standalone = isShortHeading(first.text) && (first.x1 - Math.min(first.x0, dc.x0)) < pageW * 0.45;
        first.dropCapBox = { x0: dc.x0, y0: match.dcY0, x1: dc.x1, y1: match.dcY1 };
        for (const al of match.adj) {
          al.dropCapGroup = dcId;
          al.dropCapLeft = dc.x0;
        }
      }
    } else {
      for (const { dc, match } of pendingMatches) {
        const dcId = nextDcId++;
        const first = match.adj[0];
        first.text = dc.str.trim() + first.text;
        first.standalone = isShortHeading(first.text) && (first.x1 - Math.min(first.x0, dc.x0)) < pageW * 0.45;
        first.dropCapBox = { x0: dc.x0, y0: match.dcY0, x1: dc.x1, y1: match.dcY1 };
        for (const al of match.adj) {
          al.dropCapGroup = dcId;
          al.dropCapLeft = dc.x0;
        }
      }
    }
  }

  detectTableBands(lines);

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

function getPolyPoints(poly) {
  if (!Array.isArray(poly) || poly.length < 4) return null;
  const pts = [];
  for (let i = 0; i < 4; i++) {
    const p = poly[i];
    if (!p) return null;
    const x = Array.isArray(p) ? p[0] : p.x;
    const y = Array.isArray(p) ? p[1] : p.y;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    pts.push([x, y]);
  }
  return pts;
}

function estimateOcrSkew(items) {
  const maxSkewRad = (12 * Math.PI) / 180;
  const minSkewRad = (0.6 * Math.PI) / 180;
  const maxEdgeDiff = (4 * Math.PI) / 180;
  const samples = [];
  for (const item of items) {
    const pts = item.pts;
    if (!pts) continue;
    const dx0 = pts[1][0] - pts[0][0];
    const dy0 = pts[1][1] - pts[0][1];
    const len0 = Math.hypot(dx0, dy0);
    if (dx0 <= 0 || len0 < 20) continue;
    const a0 = Math.atan2(dy0, dx0);
    if (Math.abs(a0) > maxSkewRad) continue;
    const dx1 = pts[2][0] - pts[3][0];
    const dy1 = pts[2][1] - pts[3][1];
    const len1 = Math.hypot(dx1, dy1);
    if (dx1 > 0 && len1 >= 20) {
      const a1 = Math.atan2(dy1, dx1);
      if (Math.abs(a0 - a1) <= maxEdgeDiff) {
        samples.push({ v: (a0 + a1) / 2, w: len0 });
      }
    } else {
      samples.push({ v: a0, w: len0 });
    }
  }
  if (samples.length < 2 && !(samples.length === 1 && samples[0].w >= 80)) return 0;
  const rad = weightedMedian(samples, 0);
  return Math.abs(rad) >= minSkewRad ? rad : 0;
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
  const parsed = [];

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
    const dark = isDarkFn ? !!isDarkFn({ x: nx0, y: ny0, w: nx1 - nx0, h: ny1 - ny0 }) : false;
    parsed.push({ text, nx0, ny0, nx1, ny1, dark, pts: getPolyPoints(it.poly) });
  }

  if (!parsed.length) return [];

  const skewRad = estimateOcrSkew(parsed);
  const cx = canvasW / 2;
  const cy = canvasH / 2;
  const cosD = skewRad ? Math.cos(-skewRad) : 1;
  const sinD = skewRad ? Math.sin(-skewRad) : 0;

  const deskewPt = (x, y) => {
    const dx = x - cx;
    const dy = y - cy;
    return [cx + dx * cosD - dy * sinD, cy + dx * sinD + dy * cosD];
  };

  const darkLines = [];
  const proseChunks = [];

  for (const item of parsed) {
    let du0 = item.nx0, dv0 = item.ny0, du1 = item.nx1, dv1 = item.ny1;
    if (skewRad) {
      if (item.pts) {
        const dPts = item.pts.map(([x, y]) => deskewPt(x, y));
        du0 = Math.min(...dPts.map((p) => p[0]));
        du1 = Math.max(...dPts.map((p) => p[0]));
        dv0 = Math.min(...dPts.map((p) => p[1]));
        dv1 = Math.max(...dPts.map((p) => p[1]));
      } else {
        const [mx, my] = deskewPt((item.nx0 + item.nx1) / 2, (item.ny0 + item.ny1) / 2);
        const hw = (item.nx1 - item.nx0) / 2;
        const hh = (item.ny1 - item.ny0) / 2;
        du0 = mx - hw;
        du1 = mx + hw;
        dv0 = my - hh;
        dv1 = my + hh;
      }
    }
    const x0 = du0 * sx;
    const y0 = dv0 * sy;
    const x1 = du1 * sx;
    const y1 = dv1 * sy;
    const h = Math.max(4, y1 - y0);
    if (item.dark) {
      darkLines.push({ text: item.text, x0, y0, x1, y1, h, dark: true, standalone: true });
    } else {
      proseChunks.push({ text: item.text, x0, y0, x1, y1, h, cy: (y0 + y1) / 2 });
    }
  }

  // Group non-dark chunks onto deskewed horizontal lines and join intra-line word chunks left-to-right.
  proseChunks.sort(
    (a, b) => (a.cy - b.cy) || (a.x0 - b.x0) || (a.x1 - b.x1) || a.text.localeCompare(b.text)
  );
  const rows = [];
  for (const c of proseChunks) {
    let hit = null;
    for (let i = rows.length - 1; i >= 0; i--) {
      const r = rows[i];
      const minH = Math.min(c.h, r.medH);
      const maxH = Math.max(c.h, r.medH);
      if (c.cy - r.cy > maxH * 1.4) break;
      if (maxH / Math.max(1, minH) > 1.45) continue;
      if (Math.abs(c.cy - r.cy) <= minH * 0.48) {
        hit = r;
        break;
      }
    }
    if (hit) {
      hit.chunks.push(c);
      hit.medH = median(hit.chunks.map((x) => x.h), c.h);
      hit.cy = median(hit.chunks.map((x) => x.cy), c.cy);
    } else {
      rows.push({ cy: c.cy, medH: c.h, chunks: [c] });
    }
  }

  const lines = [...darkLines];
  for (const r of rows) {
    r.chunks.sort((a, b) => (a.x0 - b.x0) || (a.x1 - b.x1) || a.text.localeCompare(b.text));
    const groups = [[r.chunks[0]]];
    for (let i = 1; i < r.chunks.length; i++) {
      const cur = r.chunks[i];
      const grp = groups.at(-1);
      const prev = grp.at(-1);
      const refH = Math.max(prev.h, cur.h);
      const gap = cur.x0 - prev.x1;
      const maxChunkGap = Math.max(refH * 1.08, 8);
      if (gap >= -refH * 0.35 && gap <= maxChunkGap) grp.push(cur);
      else groups.push([cur]);
    }
    for (const grp of groups) {
      if (grp.length === 1) {
        const c = grp[0];
        const w = Math.max(4, c.x1 - c.x0);
        const standalone = isShortHeading(c.text) && w < pageW * 0.48;
        lines.push({ text: c.text, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, h: c.h, dark: false, standalone });
      } else {
        const text = grp.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
        const x0 = Math.min(...grp.map((c) => c.x0));
        const x1 = Math.max(...grp.map((c) => c.x1));
        const h = Math.max(4, median(grp.map((c) => c.h), r.medH));
        const midY = median(grp.map((c) => c.cy), r.cy);
        const y0 = midY - h / 2;
        const y1 = midY + h / 2;
        const w = Math.max(4, x1 - x0);
        const standalone = isShortHeading(text) && w < pageW * 0.48;
        lines.push({ text, x0, y0, x1, y1, h, dark: false, standalone });
      }
    }
  }

  return clusterLines(lines, pageW, pageH, {
    source: 'ocr',
    maxGapFactor: 1.15,
    skew: skewRad ? { rad: skewRad, cx, cy, sx, sy } : null,
  });
}
