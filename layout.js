// Pure layout extraction & page-level typographic harmonization in top-left PDF points.
// Handles both born-digital PDFs (pdf.js getTextContent) and full-page PP-OCRv6 scans.

const URL_ONLY_RE = /^(?:https?:\/\/|www\.)\S+$/i;
const URL_ANY_RE = /(?:https?:\/\/|www\.)\S+/i;
const SENTENCE_END_RE = /[.!?»"')\]…]$/;
const ZERO_GAP_SENT_END_RE = /(?:[.!?…。！？][»"'”’」』)\]]*|[»"'”’」』])$/;
const ZERO_GAP_SEMI_END_RE = /;$/;
const HARD_ABBREV_END_RE = /(?:\b(?:M|Mme|Mlle|Dr|Pr|Mr|Mrs|Ms|St)\.$|\b(?:cf|vs|e\.g|i\.e)\.$)/;
const SOFT_ABBREV_END_RE = /\b(?:M|Mme|Mlle|Dr|Pr|Mr|Mrs|Ms|St|Jr|Sr|Fig|Tab|Eq|Ref|Ch|Vol|No|Nr|cf|vs|etc|al|e\.g|i\.e|p|pp)\.$/i;
const NEW_PARA_START_RE = /^(?:[\p{Lu}\p{Nd}«"“‘'(•▪▸\-–—]|[a-z]{1,2}[.)]\s)/u;
const CJK_START_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

const CJK_SINGLE_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
const CJK_LETTER_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
const CJK_PUNCT_RE = /[\u3000-\u303F\uFE10-\uFE1F\uFE30-\uFE4F\uFF01-\uFF65「」『』（）【】《》〈〉、。・ー〜…‥]/gu;
const CJK_PUNCT_ONLY_RE = /^[\u3000-\u303F\uFE10-\uFE1F\uFE30-\uFE4F\uFF01-\uFF65「」『』（）【】《》〈〉、。・ー〜…‥]+$/u;
const RTL_LETTER_RE = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}]/gu;
const DEHYPHEN_WORD_RE = /^[("'«“‘\[{¿¡]*(?:\p{L}+['’\-\u2010])*\p{L}{2,}[-\u00AD\u2010]$/u;
const GUTTER_PUNCT_RE = /^[|\\/_·•\-–—.,:;~`'"]+$/;
const OCR_INLINE_TOKEN_RE = /^[\p{L}\p{Nd}]+(?:['’][\p{L}\p{Nd}]*)?[.,;:!?»"')\]…]?$/u;
const OCR_CHOICE_START_RE = /^(?:[a-zA-Z0-9]{1,2}[.)]|[-–—•▪▸])\s+/;

const UNI_MATH_OPS_RE = /[\u2200-\u22FF\u2190-\u21FF\u27C0-\u27EF\u2980-\u2AFF\u{1D400}-\u{1D7FF}±×÷¬]/gu;
const ASCII_MATH_OPS_RE = /(?:<=|>=|!=|==|:=|->|=>|\|\||\\(?:frac|sum|int|prod|sqrt|lim|log|exp|sin|cos|alpha|beta|gamma|theta|lambda|sigma|omega|infty|partial|nabla|cdot|times|leq|geq|approx|equiv)|[=<>^_])/g;
const MATH_REL_RE = /(?:<=|>=|!=|==|[=≤≥≈≡∝↦∈∉⊂⊃⊆⊇])/;
const MATH_EXPR_RE = /(?:\b[A-Za-z][A-Za-z0-9_]*\([^)\n]{1,40}\)|\|\|[^|\n]+\|\||[A-Za-z\p{Script=Greek}0-9]\s*[\^_]\s*(?:\{[^}\n]+\}|[A-Za-z\p{Script=Greek}0-9]+)|[A-Z]{2,}\^T|\b(?:softmax|argmax|argmin|exp|log|sqrt|sin|cos|tanh)\s*\()/gu;
const MATH_KEYWORDS = new Set([
  'softmax', 'argmax', 'argmin', 'tanh', 'sinh', 'cosh', 'diag', 'sign',
  'rank', 'span', 'grad', 'relu', 'gelu', 'norm', 'sqrt', 'ceil', 'floor',
  'where', 'subject', 'matmul', 'attention', 'prob', 'loss',
]);

const MATH_FONT_RE = /(?:cm(?:mi|sy|bsy|ex)|msam|msbm|eu(?:fm|rm|ex|sm)|lmmib|lmmi|lmsy|lmex|tx(?:mi|sy|ex)|px(?:mi|sy|ex)|stix(?:\d|two)?math|xitsmath|cambriamath|latinmodernmath|libertinusmath|asana-?math|newtxmath|mathpazo|mt2(?:mi|sy|ex)|euclid(?:math|symbol|extra)|math(?:italic|symbol|extension|frak|bb|cal)|^symbol(?:$|[-_]))/i;
const MONO_FONT_RE = /(?:mono|courier|consolas|menlo|monaco|inconsolata|fira\s?code|jetbrains|source\s?code|nimbusmon|cmtt|lmtt|txtt|pxtt|beramono|typewriter|code)/i;
const EXPLICIT_SERIF_FONT_RE = /(?:serif|times|nimbusrom|cmr\d|cmbx|cmti|cmmi|cmsy|cmbsy|cmex|lmr\d|lmbx|lmti|garamond|georgia|palatino|baskerville|caslon|cambria|minion|charter|bookman|century|utopia|kpfonts|libertin)/i;
const EXPLICIT_SANS_FONT_RE = /(?:sans|helv|arial|nimbussan|cmss|lmss|gothic|futura|avenir|inter|roboto|calibri|verdana|tahoma|trebuchet|frutiger|gill|myriad|optima|dejavusans|liberation\s?sans)/i;

const CODE_COMMENT_RE = /^\s*(?:\/\/|#(?!\d)|\/\*|\*\/)/;
const CODE_BRACE_ONLY_RE = /^\s*[{}]\s*$/;
const CODE_STRONG_KW_RE = /\b(?:def|class|return|import|export|const|let|var|function|async|await|struct|enum|impl|fn|match|void|int|float|double|static|public|private|template|namespace|typedef|elif|endif|println|printf|console)\b|\b(?:SELECT|CREATE\s+TABLE|INSERT\s+INTO)\b|#include\b/;
const CODE_UNAMBIG_KW_RE = /\b(?:def|const|var|async|await|struct|enum|impl|fn|typedef|namespace|template|elif|endif|println|printf|console)\b|\b(?:CREATE\s+TABLE|INSERT\s+INTO)\b|#include\b/;
const CODE_START_KW_RE = /^\s*(?:def|class|return|import|export|const|let|var|function|async|struct|enum|impl|fn|typedef|namespace|template|for|while|if|elif|else|switch|case|try|catch|public|private|static|void|int|float|double)\b/;
const CODE_SYNTAX_RE = /(?:===|!==|==|!=|=>|->|::|\+=|-=|\*=|>>>|<<|>>|&&|\|\||[{}]|\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\b|\b[A-Za-z_][A-Za-z0-9_]*\([^)\n]*\)|\b[a-z]+_[a-z0-9_]+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b0x[0-9a-fA-F]+\b|\[[^\]\n]+\])/;
const CODE_CLI_RE = /(?:^\s*(?:pip|npm|npx|yarn|pnpm|cargo|git|curl|python3?|node|docker|kubectl|make|cmake)\s+\S|\s--[a-z][a-z0-9-]+|"[A-Za-z0-9_-]+"\s*:\s*[\[{"\d])/i;

function isRtlTextLocal(text) {
  const s = String(text || '');
  if (!s) return false;
  const rtl = (s.match(RTL_LETTER_RE) || []).length;
  if (rtl === 0) return false;
  const total = (s.match(/\p{L}/gu) || []).length;
  return rtl >= Math.max(0, total - rtl) * 0.5;
}

export function isCjkVerticalText(text) {
  const s = String(text || '').replace(/\s+/g, '');
  if (!s) return false;
  const total = [...s].length;
  if (total === 0) return false;
  const cjkLetters = (s.match(CJK_LETTER_RE) || []).length;
  if (cjkLetters < 1) return false;
  const cjkPunct = (s.match(CJK_PUNCT_RE) || []).length;
  return (cjkLetters + cjkPunct) / total >= 0.45;
}

export function resolveOverlayWritingMode(block, targetLang = 'en') {
  if (!block || block.writingMode !== 'vertical-rl') return 'horizontal-tb';
  const lang = String(targetLang || 'en').trim().toLowerCase();
  if (lang === 'ja' || lang.startsWith('ja-') || lang.startsWith('ja_') || lang === 'zh' || lang.startsWith('zh-') || lang.startsWith('zh_')) {
    return 'vertical-rl';
  }
  const w = Number(block.box?.w) || 0;
  const h = Number(block.box?.h) || 0;
  const size = Number(block.size) || 12;
  if (w > 0 && h > w * 2.5 && w < Math.max(44, size * 3.5)) {
    return 'vertical-rl';
  }
  return 'horizontal-tb';
}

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
  // Preserve genuine mathematical formulas and symbol-dense code expressions.
  if (UNI_MATH_OPS_RE.test(t)) {
    UNI_MATH_OPS_RE.lastIndex = 0;
    return false;
  }
  if (letters >= 4 && /=/.test(t) && (/(?:=>|->|===|!==|\b[A-Za-z_]\w*\(|\b[A-Za-z]_[A-Za-z0-9])/.test(t))) {
    return false;
  }
  // Preserve multi-variable asymptotic complexity cells like "O(n2 · d)" or "O(k · n · d2)"
  // while keeping constant "O(1)" (letters < 2) dropped as noise / invisible slack obstacle.
  if (letters >= 3 && /^[OΩΘ]\([^)\n]+\)$/.test(t)) {
    return false;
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

function isEdgeScannerUrlLine(line, pageH, scale = 1, maxPt = 11) {
  if (!line || !URL_ANY_RE.test(line.text)) return false;
  const ptSize = line.h / Math.max(1e-6, scale);
  if (ptSize > maxPt) return false;
  const cy = (line.y0 + line.y1) / 2;
  return cy <= pageH * 0.035 || cy >= pageH * 0.965;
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
  const minCenterSpread = Math.max(4, h * 0.4);

  if (
    lSpread > minCenterSpread &&
    rSpread > minCenterSpread &&
    cSpread < Math.max(10, h * 1.1) &&
    cSpread < lSpread * 0.6 &&
    cSpread < rSpread * 0.6
  ) {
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

function clusterTierPool(pool, startTierId, assignTier = true, { maxRatio = 1.28, maxRelDist = 0.22 } = {}) {
  if (!pool.length) return startTierId;
  const entries = pool.map((b) => ({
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
      if (newMax / Math.max(1e-6, newMin) > maxRatio) continue;
      const relDist = Math.abs(e.metric - t.anchor) / Math.max(e.metric, t.anchor, 1);
      if (relDist <= maxRelDist && relDist < bestDist) {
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
  let nextTierId = startTierId;
  for (const t of tiers) {
    const tierId = nextTierId++;
    const multi = t.items.filter((x) => x.b.hasPitch);
    const refItems = multi.length ? multi : t.items;
    const canonSize = +weightedMedian(refItems.map((x) => ({ v: x.b.size, w: x.weight })), t.anchor).toFixed(2);
    const canonLh = +weightedMedian(refItems.map((x) => ({ v: x.b.lineHeight, w: x.weight })), 1.28).toFixed(2);
    const canonPitch = +(canonSize * canonLh).toFixed(2);
    for (const { b } of t.items) {
      if (assignTier) b.tier = tierId;
      b.size = canonSize;
      b.lineHeight = canonLh;
      b.pitch = canonPitch;
    }
  }
  return nextTierId;
}

// Snap same-size prose blocks on a page into uniform typographic tiers so OCR box jitter
// and single-line vs multi-line blocks never render at distracting mismatched font sizes.
// Uses heaviest-first diameter-bounded complete-linkage clustering to prevent transitive drift.
// Isolates marginalia, vertical-rl, and preserved technical blocks into disjoint tier pools.
export function harmonizeTiers(blocks) {
  const list = blocks || [];
  const prose = list.filter((b) => b.kind === 'prose');
  if (prose.length) {
    const regularPdfPool = [];
    const regularOcrPool = [];
    const tablePdfPool = [];
    const tableOcrPool = [];
    const marginaliaPool = [];
    const verticalPool = [];
    const preservePool = [];
    for (const b of prose) {
      if (b.preserve) preservePool.push(b);
      else if (b.writingMode === 'vertical-rl') verticalPool.push(b);
      else if (b.role === 'marginalia') marginaliaPool.push(b);
      else if (b._isTable) (b.source === 'pdf' ? tablePdfPool : tableOcrPool).push(b);
      else if (b.source === 'pdf') regularPdfPool.push(b);
      else regularOcrPool.push(b);
    }
    let nextTierId = 0;
    // Born-digital PDFs carry exact native point sizes; keep distinct hierarchy tiers
    // (e.g. 15pt title, 12pt heading, 10pt body, 9pt footnote) separate while keeping OCR jitter tolerance.
    // Isolate table cells so cramped table cells never drag body-prose tier sizes down.
    nextTierId = clusterTierPool(regularPdfPool, nextTierId, true, { maxRatio: 1.07, maxRelDist: 0.06 });
    nextTierId = clusterTierPool(regularOcrPool, nextTierId, true, { maxRatio: 1.28, maxRelDist: 0.22 });
    nextTierId = clusterTierPool(tablePdfPool, nextTierId, true, { maxRatio: 1.07, maxRelDist: 0.06 });
    nextTierId = clusterTierPool(tableOcrPool, nextTierId, true, { maxRatio: 1.28, maxRelDist: 0.22 });
    nextTierId = clusterTierPool(marginaliaPool, nextTierId, true);
    nextTierId = clusterTierPool(verticalPool, nextTierId, true);
    clusterTierPool(preservePool, nextTierId, true);
  }

  // Harmonize sibling OCR label sizes within tight diameter without assigning .tier to labels.
  const ocrLabels = list.filter((b) => b.kind === 'label' && b.source === 'ocr');
  if (ocrLabels.length >= 2) {
    clusterTierPool(ocrLabels, 0, false);
  }
  return blocks;
}

// Compute safe empty vertical slack immediately below each prose block so slightly longer
// translations can breathe before shrinking font size (without ever colliding with blocks below).
export function computeSafeSlack(blocks, pageH) {
  const slack = new Map();
  const list = blocks || [];
  for (const b of list) {
    if (b.kind !== 'prose' || b.bg?.confident === false || b.preserve === true || b.writingMode === 'vertical-rl') {
      slack.set(b.id, 0);
      continue;
    }
    const bottom = b.box.y + b.box.h;
    let nextTop = pageH - 18;
    // Respect invisible isNoiseText-dropped obstacles (e.g. O(1), numeric cells) recorded on the block.
    if (typeof b.obstacleY === 'number' && Number.isFinite(b.obstacleY) && b.obstacleY < nextTop) {
      nextTop = b.obstacleY;
    }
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
    if (b.kind !== 'prose' || b.preserve === true || typeof b.tier !== 'number') continue;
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
    if (b.kind !== 'prose' || b.preserve === true || typeof b.tier !== 'number') continue;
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

export function parseFontHints(fontName = '', style = null) {
  const stripSubset = (s) => String(s || '').trim().replace(/^[A-Z]{6}\+/, '');
  const nameTokens = [fontName, style?.fontName]
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .map(stripSubset);
  const nameCombined = nameTokens.join(' ').toLowerCase();
  const familyFallback = (typeof style?.fontFamily === 'string' ? style.fontFamily.trim() : '').toLowerCase();

  const bold = Boolean(style?.bold) ||
    /(?:bold|black|heavy|demi|semibold|extrabold|medium|(?:^|[-_\s])medi(?:$|[-_\s0-9])|cmbx|cmbsy|lmbx)/i.test(nameCombined) ||
    /bold|black|heavy|demi|semibold|extrabold|medium/.test(familyFallback);
  const italic = Boolean(style?.italic) ||
    /(?:italic|oblique|slanted|ital(?:$|[-_\s0-9])|cmti|cmsl|lmti)/i.test(nameCombined) ||
    /italic|oblique|slanted/.test(familyFallback);
  const vertical = Boolean(style?.vertical);
  // Never rely on style.isSymbolicFont: pdf-lib/Acrobat set Symbolic on ordinary Identity-H prose CIDFonts.
  const isMathFont = nameTokens.some((tok) => MATH_FONT_RE.test(tok));

  // Resolve explicit font-name tokens before generic style.fontFamily (pdf.js defaults Type1 fonts to 'sans-serif').
  let family = 'serif';
  if (style?.isMonospace || MONO_FONT_RE.test(nameCombined) || MONO_FONT_RE.test(familyFallback)) {
    family = 'mono';
  } else if (EXPLICIT_SERIF_FONT_RE.test(nameCombined)) {
    family = 'serif';
  } else if (EXPLICIT_SANS_FONT_RE.test(nameCombined)) {
    family = 'sans';
  } else if (/sans/.test(familyFallback)) {
    family = 'sans';
  } else if (/serif/.test(familyFallback)) {
    family = 'serif';
  }
  return { family, bold, italic, isMathFont, vertical };
}

function countNonGreekProseWords(text) {
  const words = text.match(/\p{L}{4,}/gu) || [];
  let n = 0;
  for (const w of words) {
    if (/^\p{Script=Greek}+$/u.test(w)) continue;
    if (MATH_KEYWORDS.has(w.toLowerCase())) continue;
    n++;
  }
  return n;
}

function countCodeSignals(text) {
  let signals = 0;
  let strongDelimiter = false;
  const hasUnambigKw = CODE_UNAMBIG_KW_RE.test(text);
  const hasStartKw = CODE_START_KW_RE.test(text);
  const hasSyntax = CODE_SYNTAX_RE.test(text);
  const hasAssign = /(?:^|[^\w])=[^\w=]|[^\w=]=(?:[^\w=]|$)/.test(text);
  const hasColonEnd = /:\s*$/.test(text);
  const hasSemiEnd = /;\s*$/.test(text);

  if (hasUnambigKw) signals += 2;
  else if (hasStartKw && (hasSyntax || hasAssign || hasColonEnd || hasSemiEnd)) signals += 2;
  else if (CODE_STRONG_KW_RE.test(text) && (hasSyntax || hasAssign || hasSemiEnd)) signals += 1;

  const syntaxHits = [
    /(?:===|!==|==|!=|=>|->|::|\+=|-=|\*=|>>>|<<|>>|&&|\|\|)/,
    /[{}]/,
    /\[[^\]\n]+\]/,
    /\b[A-Za-z_][A-Za-z0-9_]*\([^)\n]*\)/,
    /\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\b/,
    /\b[a-z]+_[a-z0-9_]+\b/,
    /\b[a-z]+[A-Z][A-Za-z0-9]*\b/,
    /\b0x[0-9a-fA-F]+\b/,
  ];
  for (const re of syntaxHits) {
    if (re.test(text)) signals++;
  }
  if (CODE_CLI_RE.test(text)) signals += 2;
  // Trailing semicolon only reinforces code when paired with another syntax/operator cue
  // (protects French prose rendered in Courier-Bold that ends with ';').
  if (hasSemiEnd && (signals > 0 || hasAssign)) signals++;

  if (/[{}]|=>|->|===|!==|;\s*$|#include\b|^\s*def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*:/.test(text)) {
    strongDelimiter = true;
  }
  return { signals, strongDelimiter, hasStartKw, hasUnambigKw };
}

export function classifyTechnicalLine(line) {
  const text = String(typeof line === 'string' ? line : (line?.text ?? '')).trim();
  if (!text) return null;
  const mathCharRatio = typeof line === 'object' && line ? (Number(line.mathCharRatio) || 0) : 0;
  const monoCharRatio = typeof line === 'object' && line ? (Number(line.monoCharRatio) || 0) : 0;

  const { signals: codeSignals, strongDelimiter, hasStartKw, hasUnambigKw } = countCodeSignals(text);
  const proseWordCount = countNonGreekProseWords(text);

  // 1. Code detection (checked before math for monospace lines so `scores = matmul(x, w_proj)` stays 'code').
  if (monoCharRatio >= 0.70 && codeSignals >= 1) {
    // Reject accidental single-signal match on pure prose (e.g. a lone `=` or camelCase brand name in long prose)
    if (codeSignals >= 2 || hasUnambigKw || hasStartKw || strongDelimiter || proseWordCount <= 3) {
      return 'code';
    }
  }
  if (
    mathCharRatio < 0.25 &&
    codeSignals >= 2 &&
    strongDelimiter &&
    proseWordCount <= 4 &&
    !/[?!]\s*$/.test(text)
  ) {
    // Distinguish pure display math equations like `L(x_i) = softmax(...)` (no code keywords/delimiters) from code.
    if (hasUnambigKw || hasStartKw || /[{}]|=>|->|;\s*$|#include\b/.test(text)) {
      return 'code';
    }
  }

  // 2. Math detection with Greek-prose & inline-math anti-false-positive guards.
  const greekLongWords = (text.match(/\p{Script=Greek}{3,}/gu) || []).length;
  const uniMathOps = (text.match(UNI_MATH_OPS_RE) || []).length;
  const asciiMathOps = (text.match(ASCII_MATH_OPS_RE) || []).length;

  // Greek prose guard: multi-letter Greek words without math operators or math fonts must never trigger math.
  if (greekLongWords >= 2 && uniMathOps === 0 && mathCharRatio < 0.40) {
    return null;
  }

  let isolatedGreek = 0;
  if (uniMathOps > 0 || asciiMathOps > 0 || mathCharRatio >= 0.40) {
    const greekTokens = text.match(/\p{Script=Greek}+/gu) || [];
    for (const g of greekTokens) {
      if ([...g].length <= 2) isolatedGreek++;
    }
  }
  const mathSymCount = uniMathOps + asciiMathOps + isolatedGreek;
  const tokens = Math.max(1, text.split(/\s+/).filter(Boolean).length);

  if (mathCharRatio >= 0.40 && (mathSymCount >= 1 || proseWordCount <= 2)) {
    return 'math';
  }
  if (mathSymCount >= 2 && proseWordCount <= 3 && (mathSymCount / tokens) >= 0.25) {
    return 'math';
  }
  if (MATH_REL_RE.test(text) && proseWordCount <= 3) {
    const exprMatches = text.match(MATH_EXPR_RE) || [];
    if (exprMatches.length >= 2) return 'math';
  }

  // Multi-function display equations (e.g. `MultiHead(Q,K,V) = Concat(head1,...,headh)W`,
  // `where headi = Attention(QWi, KWi, VWi)`) where function names and indexed args carry
  // CamelCase/Roman identifiers even under plain Helvetica (`mathCharRatio === 0`).
  if (MATH_REL_RE.test(text) && !/[.!?]\s*$/.test(text)) {
    const fnCallRe = /\b[A-Za-z][A-Za-z0-9_]*\s*\([^)\n]{1,64}\)/g;
    const fnCalls = text.match(fnCallRe) || [];
    if (fnCalls.length >= 2) {
      const residual = text.replace(fnCallRe, ' ');
      if (countNonGreekProseWords(residual) <= 2) return 'math';
    }
    if (fnCalls.length >= 1 && /^\s*where\s+[A-Za-z_][A-Za-z0-9_]{0,14}\s*[=≈≡]\s*/i.test(text)) {
      const residual = text
        .replace(/^\s*where\s+[A-Za-z_][A-Za-z0-9_]{0,14}\s*[=≈≡]\s*/i, ' ')
        .replace(fnCallRe, ' ');
      if (countNonGreekProseWords(residual) <= 2) return 'math';
    }
  }

  return null;
}

export function classifyTechnicalBlock(lines = [], text = '') {
  const arr = Array.isArray(lines) ? lines : [];
  if (arr.length === 0) {
    const k = classifyTechnicalLine(text);
    return k ? { preserve: true, preserveReason: k } : { preserve: false, preserveReason: null };
  }
  let mathCount = 0;
  let codeCount = 0;
  let allMono = true;
  for (const l of arr) {
    const k = l?.techKind ?? classifyTechnicalLine(l);
    if (k === 'math') mathCount++;
    else if (k === 'code') codeCount++;
    if ((Number(l?.monoCharRatio) || 0) < 0.70) allMono = false;
  }
  if (codeCount > 0 && (codeCount / arr.length >= 0.5 || allMono)) {
    return { preserve: true, preserveReason: 'code' };
  }
  if (mathCount > 0 && mathCount / arr.length >= 0.5) {
    return { preserve: true, preserveReason: 'math' };
  }
  return { preserve: false, preserveReason: null };
}

function isMonoCodeCompanionLine(line) {
  if (!line || (line.monoCharRatio || 0) < 0.80) return false;
  const t = String(line.text || '').trim();
  if (!t) return false;
  if (CODE_COMMENT_RE.test(t) || CODE_BRACE_ONLY_RE.test(t)) return true;
  // Short code continuation (e.g. closing paren or argument list), not a long prose sentence ending in '.'
  const proseWords = countNonGreekProseWords(t);
  if (proseWords >= 5 && /[.!?]$/.test(t) && countCodeSignals(t).signals === 0) return false;
  return proseWords <= 3 || countCodeSignals(t).signals >= 1;
}

function promoteAdjacentMonoCodeLines(lines) {
  const monoCandidates = lines.filter((l) => (l.monoCharRatio || 0) >= 0.80);
  if (monoCandidates.length < 2) return;
  let changed = true;
  while (changed) {
    changed = false;
    for (const l of monoCandidates) {
      if (l.techKind != null) continue;
      if (!isMonoCodeCompanionLine(l)) continue;
      const touchesCode = monoCandidates.some((other) => {
        if (other === l || other.techKind !== 'code') return false;
        const horizOverlap = other.x0 < l.x1 && other.x1 > l.x0;
        if (!horizOverlap) return false;
        const refH = Math.max(l.h, other.h);
        const gap = Math.max(l.y0 - other.y1, other.y0 - l.y1);
        return gap >= -refH * 0.4 && gap <= refH * 1.15;
      });
      if (touchesCode) {
        l.techKind = 'code';
        l.standalone = false;
        changed = true;
      }
    }
  }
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

function findBestGutter(lines, regionX0 = 0, regionW = 0) {
  if (lines.length < 4) return null;
  const medH = median(lines.map((l) => l.h), 10);
  const minGutter = Math.max(medH * 1.1, 8);
  const minSingletonGutter = Math.max(medH * 1.8, regionW > 0 ? regionW * 0.025 : 16);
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
    let minLeftX0 = Infinity, maxLeftX1 = -Infinity;
    let minRightX0 = Infinity, maxRightX1 = -Infinity;
    let leftMinY = Infinity, leftMaxY = -Infinity;
    let rightMinY = Infinity, rightMaxY = -Infinity;

    for (const l of lines) {
      if (l.x1 <= cutX) {
        leftCount++;
        if (l.x0 < minLeftX0) minLeftX0 = l.x0;
        if (l.x1 > maxLeftX1) maxLeftX1 = l.x1;
        if (l.y0 < leftMinY) leftMinY = l.y0;
        if (l.y1 > leftMaxY) leftMaxY = l.y1;
      } else if (l.x0 >= cutX) {
        rightCount++;
        if (l.x0 < minRightX0) minRightX0 = l.x0;
        if (l.x1 > maxRightX1) maxRightX1 = l.x1;
        if (l.y0 < rightMinY) rightMinY = l.y0;
        if (l.y1 > rightMaxY) rightMaxY = l.y1;
      } else {
        spanCount++;
      }
    }

    if (leftCount === 0 || rightCount === 0) continue;
    const gutterW = minRightX0 - maxLeftX1;
    const yOverlap = Math.min(leftMaxY, rightMaxY) - Math.max(leftMinY, rightMinY);
    if (yOverlap <= 0) continue;

    const leftW = maxLeftX1 - minLeftX0;
    const rightW = maxRightX1 - minRightX0;
    const isStandard = leftCount >= 2 && rightCount >= 2 &&
      spanCount <= lines.length * 0.35 &&
      gutterW >= minGutter;

    // Singleton outer-margin marginalia support (1-line note in outer 28% / 72% strip beside >=4-line wide body).
    const isLeftSingleton = regionW > 0 &&
      leftCount === 1 && rightCount >= 4 && spanCount === 0 &&
      gutterW >= minSingletonGutter &&
      (maxLeftX1 - regionX0) <= 0.28 * regionW &&
      rightW >= 0.42 * regionW;
    const isRightSingleton = regionW > 0 &&
      rightCount === 1 && leftCount >= 4 && spanCount === 0 &&
      gutterW >= minSingletonGutter &&
      (minRightX0 - regionX0) >= 0.72 * regionW &&
      leftW >= 0.42 * regionW;

    if (!isStandard && !isLeftSingleton && !isRightSingleton) continue;

    const leftIsOuterMargin = regionW > 0 &&
      rightCount >= 3 &&
      (maxLeftX1 - regionX0) <= 0.30 * regionW &&
      leftW <= 0.27 * regionW &&
      rightW >= 0.42 * regionW;
    const rightIsOuterMargin = regionW > 0 &&
      leftCount >= 3 &&
      (minRightX0 - regionX0) >= 0.70 * regionW &&
      rightW <= 0.27 * regionW &&
      leftW >= 0.42 * regionW;

    const balance = Math.min(leftCount, rightCount) / Math.max(leftCount, rightCount);
    if (
      !best ||
      spanCount < best.spanCount ||
      (spanCount === best.spanCount && gutterW > best.gutterW + 1) ||
      (spanCount === best.spanCount && Math.abs(gutterW - best.gutterW) <= 1 && balance > best.balance)
    ) {
      best = { cutX, spanCount, gutterW, balance, leftIsOuterMargin, rightIsOuterMargin };
    }
  }
  return best;
}

const byTableRowMajor = (a, b) =>
  (a.tableRow - b.tableRow) || (a.tableCol - b.tableCol) || (a.y0 - b.y0) || (a.x0 - b.x0);

function sortReadingOrder(lines, regionW, depth = 0, regionX0 = 0) {
  if (lines.length <= 1 || depth >= 8) return [...lines].sort(byY);

  // Preserve strict row-major order inside detected table bands, partitioning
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
        if (bands[k].length) out.push(...sortReadingOrder(bands[k], regionW, depth + 1, regionX0));
        if (k < cleanTables.length) out.push(...[...cleanTables[k].lines].sort(byTableRowMajor));
      }
      return out;
    }
  }

  const gutter = findBestGutter(lines, regionX0, regionW);
  if (gutter) {
    const { cutX, leftIsOuterMargin } = gutter;
    const left = [];
    const right = [];
    const spanning = [];
    for (const l of lines) {
      if (l.x1 <= cutX) left.push(l);
      else if (l.x0 >= cutX) right.push(l);
      else spanning.push(l);
    }

    if (!spanning.length) {
      const firstSide = leftIsOuterMargin ? right : left;
      const secondSide = leftIsOuterMargin ? left : right;
      return [
        ...sortReadingOrder(firstSide, regionW, depth + 1, regionX0),
        ...sortReadingOrder(secondSide, regionW, depth + 1, regionX0),
      ];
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
      const firstArr = leftIsOuterMargin ? bands[k].right : bands[k].left;
      const secondArr = leftIsOuterMargin ? bands[k].left : bands[k].right;
      if (firstArr.length) out.push(...sortReadingOrder(firstArr, regionW, depth + 1, regionX0));
      if (secondArr.length) out.push(...sortReadingOrder(secondArr, regionW, depth + 1, regionX0));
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
            if (findBestGutter(band, regionX0, regionW)) anyMultiCol = true;
            segments.push({ band });
          }
          segments.push({ divider: sorted[d] });
          prev = d + 1;
        }
        if (prev < sorted.length) {
          const band = sorted.slice(prev);
          if (findBestGutter(band, regionX0, regionW)) anyMultiCol = true;
          segments.push({ band });
        }
        if (anyMultiCol) {
          const out = [];
          for (const seg of segments) {
            if (seg.divider) out.push(seg.divider);
            else out.push(...sortReadingOrder(seg.band, regionW, depth + 1, regionX0));
          }
          return out;
        }
      }
    }
  }

  return [...lines].sort(byY);
}

function trySplitPairAlongAxis(a, b, ra, rb, axis, rawSepX, rawSepY, minW, minH) {
  if (axis === 'x') {
    const ca = (ra.x0 + ra.x1) / 2;
    const cb = (rb.x0 + rb.x1) / 2;
    const leftIsA = ca < cb || (ca === cb && ra.x0 <= rb.x0);
    const L = leftIsA ? a : b;
    const R = leftIsA ? b : a;
    const rL = leftIsA ? ra : rb;
    const rR = leftIsA ? rb : ra;
    const Lx1 = L.x + L.w;
    const Rx1 = R.x + R.w;
    const idealMid = rawSepX ? (rL.x1 + rR.x0) / 2 : (R.x + Lx1) / 2;
    const lo = L.x + minW;
    const hi = Rx1 - minW;
    if (hi < lo) return false;
    const mid = clamp(idealMid, lo, hi);
    const newLx1 = Math.min(Lx1, mid);
    const newRx = Math.max(R.x, mid);
    if (newLx1 - L.x >= minW - 1e-6 && Rx1 - newRx >= minW - 1e-6) {
      L.w = Math.max(minW, newLx1 - L.x);
      R.w = Math.max(minW, Rx1 - newRx);
      R.x = newRx;
      return true;
    }
    return false;
  }
  const ca = (ra.y0 + ra.y1) / 2;
  const cb = (rb.y0 + rb.y1) / 2;
  const topIsA = ca < cb || (ca === cb && ra.y0 <= rb.y0);
  const T = topIsA ? a : b;
  const B = topIsA ? b : a;
  const rT = topIsA ? ra : rb;
  const rB = topIsA ? rb : ra;
  const Ty1 = T.y + T.h;
  const By1 = B.y + B.h;
  const idealMid = rawSepY ? (rT.y1 + rB.y0) / 2 : (B.y + Ty1) / 2;
  const lo = T.y + minH;
  const hi = By1 - minH;
  if (hi < lo) return false;
  const mid = clamp(idealMid, lo, hi);
  const newTy1 = Math.min(Ty1, mid);
  const newBy = Math.max(B.y, mid);
  if (newTy1 - T.y >= minH - 1e-6 && By1 - newBy >= minH - 1e-6) {
    T.h = Math.max(minH, newTy1 - T.y);
    B.h = Math.max(minH, By1 - newBy);
    B.y = newBy;
    return true;
  }
  return false;
}

// HN Stage 3 non-overlapping surface maximization: resolves ALL pairwise overlaps
// (including tightly stacked display headlines where ox > 8 && oy > 8) to <= 0.5 pt^2.
function resolveBoxOverlaps(blocks, rawBoxes, pageW, pageH) {
  const minW = Math.min(1, pageW);
  const minH = Math.min(1, pageH);
  const n = blocks.length;
  for (let pass = 0; pass < 3; pass++) {
    let anyResolved = false;
    for (let i = 0; i < n; i++) {
      const a = blocks[i].box;
      const ra = rawBoxes[i];
      for (let j = i + 1; j < n; j++) {
        const b = blocks[j].box;
        const rb = rawBoxes[j];
        const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
        const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
        if (ox <= 1e-4 || oy <= 1e-4) continue;

        const rawSepX = ra.x1 <= rb.x0 || rb.x1 <= ra.x0;
        const rawSepY = ra.y1 <= rb.y0 || rb.y1 <= ra.y0;

        let primary;
        if (rawSepX && !rawSepY) primary = 'x';
        else if (rawSepY && !rawSepX) primary = 'y';
        else if (rawSepX && rawSepY) primary = ox <= oy ? 'x' : 'y';
        else {
          const fx = ox / Math.max(1e-6, Math.min(a.w, b.w));
          const fy = oy / Math.max(1e-6, Math.min(a.h, b.h));
          primary = fx < fy ? 'x' : 'y';
        }
        const secondary = primary === 'x' ? 'y' : 'x';
        if (trySplitPairAlongAxis(a, b, ra, rb, primary, rawSepX, rawSepY, minW, minH)) {
          anyResolved = true;
        } else if (trySplitPairAlongAxis(a, b, ra, rb, secondary, rawSepX, rawSepY, minW, minH)) {
          anyResolved = true;
        }
      }
    }
    if (!anyResolved) break;
  }
}

function estimateLocalBodyGapRatio(ordered, line) {
  const ratios = [];
  for (let i = 1; i < ordered.length; i++) {
    const prev = ordered[i - 1];
    const cur = ordered[i];
    if (prev.standalone || cur.standalone || prev.tableId != null || cur.tableId != null) continue;
    if ((prev.techKind || null) !== (cur.techKind || null)) continue;
    if ((prev.techKind || null) !== (line.techKind || null)) continue;
    const hMax = Math.max(prev.h, cur.h, line.h);
    const hMin = Math.min(prev.h, cur.h, line.h);
    if (hMax / Math.max(1, hMin) > 1.20) continue;
    // Same horizontal column region as target line
    if (Math.abs(prev.x0 - line.x0) > hMax * 3.0 || Math.abs(cur.x0 - prev.x0) > hMax * 2.5) continue;
    const minW = Math.min(prev.x1 - prev.x0, cur.x1 - cur.x0);
    const xOv = Math.min(prev.x1, cur.x1) - Math.max(prev.x0, cur.x0);
    if (xOv < minW * 0.5) continue;
    const refH = Math.max(prev.h, cur.h);
    const gap = cur.y0 - prev.y1;
    if (gap >= -refH * 0.2 && gap <= refH * 1.05) {
      ratios.push(Math.max(0, gap) / refH);
    }
  }
  if (ratios.length < 2) return 0.25;
  ratios.sort((a, b) => a - b);
  const q25 = ratios[Math.floor(ratios.length * 0.25)];
  const q75 = ratios[Math.min(ratios.length - 1, Math.floor(ratios.length * 0.75))];
  if (q75 - q25 > 0.22) return clamp(q25, 0.15, 0.60);
  return clamp(median(ratios, 0.25), 0.15, 0.98);
}

function hasSameRowHorizontalSibling(line, allLines) {
  const cy = (line.y0 + line.y1) / 2;
  for (const o of allLines) {
    if (o === line) continue;
    const ocy = (o.y0 + o.y1) / 2;
    const minH = Math.min(line.h, o.h);
    const maxH = Math.max(line.h, o.h);
    if (maxH / Math.max(1, minH) > 1.45) continue;
    if (Math.abs(cy - ocy) > minH * 0.48) continue;
    if (o.x0 >= line.x1 - 1 || line.x0 >= o.x1 - 1) return true;
  }
  return false;
}

function estimatePeerColumnRight(ordered, first, cur, refH, lineHasRowSibling, isSemicolon) {
  if (lineHasRowSibling.get(first) || lineHasRowSibling.get(cur)) return null;
  const firstLeft = first.dropCapLeft ?? first.x0;
  const peers = [];
  for (const o of ordered) {
    if (o === first || o === cur) continue;
    if (o.standalone || o.tableId != null) continue;
    if ((o.techKind || null) !== (first.techKind || null)) continue;
    if (Boolean(o.dark) !== Boolean(first.dark)) continue;
    if (lineHasRowSibling.get(o)) continue;
    const hMax = Math.max(o.h, refH);
    const hMin = Math.min(o.h, refH);
    if (hMax / Math.max(1, hMin) > 1.25) continue;
    const oLeft = o.dropCapLeft ?? o.x0;
    // Allow list/bullet indent up to ~2.2em right of surrounding body prose.
    if (oLeft < firstLeft - refH * 2.2 || oLeft > firstLeft + refH * 1.2) continue;
    if (Math.abs(o.by - first.by) > refH * 12) continue;
    peers.push(o);
  }
  if (!peers.length) return null;

  const widePeers = peers.filter((o) => o.x1 > first.x1 + refH * 1.2);
  if (!widePeers.length) return null;

  const wideXs = widePeers.map((o) => o.x1).sort((a, b) => a - b);
  const colRight = wideXs[Math.min(wideXs.length - 1, Math.floor(wideXs.length * 0.85))];

  // Anti-figure-contour guard: if nearby lines align tightly to first.x1 while stopping well short
  // of colRight (and no nearby narrow line breaks past first.x1), first sits beside a figure edge.
  let alignedToFirst = Math.abs(cur.x1 - first.x1) <= refH * 0.75 ? 1 : 0;
  let narrowExceedsFirst = false;
  for (const o of peers) {
    if (colRight - o.x1 <= refH * 2.5) continue;
    if (Math.abs(o.x1 - first.x1) <= refH * 0.75) alignedToFirst++;
    if (Math.abs(o.by - first.by) <= refH * 6 && o.x1 > first.x1 + refH * 0.9) narrowExceedsFirst = true;
  }
  if (alignedToFirst >= 2 && !narrowExceedsFirst) return null;

  const hasAbove = widePeers.some((o) => o.by < first.by && (first.by - o.by) <= refH * 8 && o.x1 >= colRight - refH * 2.0);
  const hasBelow = widePeers.some((o) => o.by > cur.by && (o.by - cur.by) <= refH * 8 && o.x1 >= colRight - refH * 2.0);
  const consistentWide = widePeers.filter((o) => Math.abs(o.x1 - colRight) <= refH * 1.5).length;

  if ((hasAbove && hasBelow) || consistentWide >= 2 || (isSemicolon && (hasAbove || hasBelow) && alignedToFirst === 0)) {
    return colRight;
  }
  return null;
}

// Typesetting-proof zero-gap paragraph & bullet-list separation ("Next-Word-Fits" invariant):
// if prev ends with terminal punctuation/semicolon and cur's first word clearly would have fit
// before the column's established right edge, the typesetter deliberately ended the paragraph/item.
function shouldBreakZeroGapParagraph({ b, last, cur, bx0, bx1, refH, source, regionW, centered, ordered, lineHasRowSibling }) {
  const prevText = last.text.trim();
  const curText = cur.text.trim();
  if (!prevText || !curText) return false;

  const isSemicolon = ZERO_GAP_SEMI_END_RE.test(prevText);
  const isSentenceEnd = !isSemicolon && ZERO_GAP_SENT_END_RE.test(prevText);
  if (!isSemicolon && !isSentenceEnd) return false;

  // Never split centered headings/callouts or centered closing lines.
  if (centered) return false;
  if (b.lines.length >= 2 && inferAlign(b.lines, regionW) === 'center') return false;
  if (inferAlign([...b.lines, cur], regionW) === 'center') return false;
  if (
    b.lines.length >= 2 &&
    (last.x0 - bx0) > refH * 0.8 &&
    Math.abs((last.x0 + last.x1) / 2 - (bx0 + bx1) / 2) < Math.max(16, refH * 1.8)
  ) {
    return false;
  }

  // Never split mid-sentence on common abbreviations.
  if (HARD_ABBREV_END_RE.test(prevText)) return false;
  if (SOFT_ABBREV_END_RE.test(prevText) && /^[\p{Ll}\p{Nd}(]/u.test(curText)) return false;

  const minColRatio = source === 'ocr' ? 7.8 : 10;
  const firstLeft = b.lines[0].dropCapLeft ?? b.lines[0].x0;
  let colRight = 0;
  let colW = 0;

  if (b.lines.length >= 2) {
    // If last already reaches b's own right edge, do not inflate colRight across a figure-contour widening.
    if (last.x1 >= bx1 - refH * 0.5) return false;
    colRight = cur.x1 <= bx1 + refH * 1.0 ? Math.max(bx1, cur.x1) : bx1;
    colW = colRight - bx0;
  } else {
    // Single-line block: require flush-left alignment with cur (guards centered titles & indented openings).
    if (Math.abs(cur.x0 - firstLeft) > Math.max(10, refH * 0.9)) return false;
    const peerRight = estimatePeerColumnRight(ordered, last, cur, refH, lineHasRowSibling, isSemicolon);
    const candRight = Math.max(cur.x1, peerRight || 0);
    if (candRight <= last.x1 + refH * 1.2) return false;
    colRight = candRight;
    colW = colRight - Math.min(firstLeft, cur.x0);
  }

  if (colW < refH * minColRatio) return false;

  const rightGap = colRight - last.x1;
  const minGap = isSemicolon
    ? Math.max(refH * 1.35, colW * 0.08)
    : Math.max(refH * 1.35, colW * 0.12);
  if (rightGap < minGap) return false;

  // Guard wrapped OCR typo periods mid-sentence: require uppercase/digit/quote/list-marker start
  // unless rightGap is a genuinely huge short-line break (>= 2.5*refH). Semicolon bullets allow lowercase.
  if (!isSemicolon && !NEW_PARA_START_RE.test(curText) && rightGap < refH * 2.5) return false;

  const firstWord = curText.split(/\s+/)[0] || '';
  if (!firstWord) return false;
  const curW = Math.max(0, cur.x1 - cur.x0);
  const charW = curW / Math.max(curText.length, 1);
  const spaceW = Math.max(charW * 1.1, refH * 0.25);
  const needed = CJK_START_RE.test(firstWord)
    ? charW * 1.2
    : firstWord.length * charW + spaceW;
  return needed <= rightGap * 0.88;
}

function clusterHorizontalLines(lines, pageW, pageH, { source, maxGapFactor, skew = null, regionX0 = 0, regionW = pageW }) {
  if (!lines.length) return { blocks: [], rawBoxes: [], droppedObstacles: [] };
  const ordered = sortReadingOrder(lines, regionW, 0, regionX0);
  const lineHasRowSibling = new Map();
  for (const l of ordered) {
    lineHasRowSibling.set(l, hasSameRowHorizontalSibling(l, ordered));
  }
  const lineBodyGapCache = new Map();
  const getBodyGapRatio = (l) => {
    const key = `${Math.round(l.h * 2)}:${Math.round(l.x0 / Math.max(8, l.h * 3))}:${l.techKind || ''}`;
    if (!lineBodyGapCache.has(key)) {
      lineBodyGapCache.set(key, estimateLocalBodyGapRatio(ordered, l));
    }
    return lineBodyGapCache.get(key);
  };

  const blocks = [];

  for (const l of ordered) {
    if (l.standalone) {
      blocks.push({ lines: [l], gaps: [], chars: l.text.length, standalone: true, dark: !!l.dark, techKind: l.techKind || null });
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
          techKind: null,
          tableId: l.tableId,
          tableRow: l.tableRow,
          tableCol: l.tableCol,
        });
      }
      continue;
    }

    const curHasSibling = lineHasRowSibling.get(l);
    let target = null;

    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blocks[i];
      if (b.standalone || b.tableId != null) continue;
      // Pre-clustering barriers: never merge math/code with prose, or dark brushstroke callouts with white-paper prose.
      if ((b.techKind || null) !== (l.techKind || null)) continue;
      if (Boolean(b.dark) !== Boolean(l.dark)) continue;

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
      const by0 = Math.min(...b.lines.map((x) => x.y0));
      const by1 = Math.max(...b.lines.map((x) => x.y1));
      const bW = bx1 - bx0;
      if (l.x1 < bx0 || l.x0 > bx1) continue;

      // Prevent multi-choice row swallowing (e.g. wide prompt absorbing a) beside b)/c))
      // and Y-interleaved paragraph zippering: forbid merge if expanded bbox envelops any other line.
      // Ignore overlap with a subsequent line `o` that already overlapped `l` on both axes before merging
      // (tightly-leaded PP-OCRv6 prose lines where h > pitch).
      const newBx0 = Math.min(bx0, l.x0);
      const newBx1 = Math.max(bx1, l.x1);
      const newBy0 = Math.min(by0, l.y0);
      const newBy1 = Math.max(by1, l.y1);
      const ovTol = Math.min(2, refH * 0.25);
      let collidesOther = false;
      for (const o of ordered) {
        if (o === l || b.lines.includes(o)) continue;
        if (l.dropCapGroup != null && o.dropCapGroup === l.dropCapGroup) continue;
        const ox = Math.min(newBx1, o.x1) - Math.max(newBx0, o.x0);
        const oy = Math.min(newBy1, o.y1) - Math.max(newBy0, o.y0);
        if (ox > ovTol && oy > ovTol) {
          const preOx = Math.min(l.x1, o.x1) - Math.max(l.x0, o.x0);
          const preOy = Math.min(l.y1, o.y1) - Math.max(l.y0, o.y0);
          const bOvY = Math.min(by1, o.y1) - Math.max(by0, o.y0);
          if (preOx > ovTol && preOy > ovTol && bOvY <= ovTol && o.y0 >= l.y0) continue;
          collidesOther = true;
          break;
        }
      }
      if (collidesOther) continue;

      // Also guard narrow multi-choice row directly under a wider no-sibling prompt.
      if (curHasSibling && !lineHasRowSibling.get(last) && bW > (l.x1 - l.x0) * 1.45) continue;

      // In born-digital PDFs font size is exact, so a significant size drop (e.g. 11pt body -> 8.5pt footnote)
      // always starts a distinct block. In OCR, allow shorter lowercase closing lines to stay attached.
      const normalGap = b.gaps.length ? median(b.gaps, refH * 0.25) : refH * 0.25;
      const flushLeftCont = Math.abs(l.x0 - bx0) < refH * 1.2 && gap <= normalGap + 4;
      const ocrLowerCont = source === 'ocr' && flushLeftCont &&
        !SENTENCE_END_RE.test(last.text.trim()) && /^\p{Ll}/u.test(l.text.trim());
      const maxHeightRatio = source === 'pdf'
        ? 1.18
        : ((flushLeftCont && l.h < blockMedH) ? 1.52 : (ocrLowerCont ? 1.38 : 1.30));
      if (refH / Math.max(1, minH) > maxHeightRatio) continue;

      if (sameDropCap) {
        target = b;
        break;
      }

      // Code listings allow nested indentation and short closing lines (e.g. `}`).
      if (b.techKind === 'code') {
        if (gap > Math.max(refH * 0.85, normalGap + refH * 0.55)) continue;
        const codeIndentOk = l.x0 >= bx0 - refH * 2.0 && l.x0 <= bx0 + refH * 6.5;
        if (codeIndentOk) {
          target = b;
          break;
        }
        continue;
      }

      const firstLeft = first.dropCapLeft ?? first.x0;
      const firstCenter = (firstLeft + first.x1) / 2;
      const curCenter = (l.x0 + l.x1) / 2;
      const centered = Math.abs(curCenter - firstCenter) < Math.max(16, refH * 1.8) &&
        Math.abs(l.x0 - firstLeft) > refH * 0.8;

      // Paragraph & subheading break detection: pitch-adaptive 1-line threshold prevents
      // generous-leading body shatter while still splitting blank-line breaks and subheadings.
      if (b.lines.length === 1) {
        const estGap = getBodyGapRatio(first) * refH;
        if (gap > Math.max(refH * 0.68, estGap + refH * 0.22)) continue;
        if ((first.x1 - firstLeft) < regionW * 0.62 && gap > Math.max(refH * 0.50, estGap + refH * 0.18)) continue;
        if (SENTENCE_END_RE.test(first.text.trim()) && gap > Math.max(refH * 0.52, estGap + refH * 0.18)) continue;
        if (shouldBreakZeroGapParagraph({ b, last, cur: l, bx0, bx1, refH, source, regionW, centered, ordered, lineHasRowSibling })) continue;
      }
      if (b.lines.length >= 2) {
        if (gap > Math.max(refH * 0.55, normalGap + refH * 0.42)) continue;
        if (shouldBreakZeroGapParagraph({ b, last, cur: l, bx0, bx1, refH, source, regionW, centered, ordered, lineHasRowSibling })) continue;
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
      blocks.push({ lines: [l], gaps: [], chars: l.text.length, standalone: false, dark: !!l.dark, techKind: l.techKind || null });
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
  const droppedObstacles = [];
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    const ls = b.lines;
    const isPreserved = b.techKind === 'math' || b.techKind === 'code';
    const text = isPreserved ? ls.map((l) => l.text).join('\n') : dehyphenate(ls.map((l) => l.text));
    if (isNoiseText(text)) {
      if (text && text.trim().length > 0) {
        let ox0 = Math.min(...ls.map((l) => l.x0));
        let oy0 = Math.min(...ls.map((l) => l.y0));
        let ox1 = Math.max(...ls.map((l) => l.x1));
        let oy1 = Math.max(...ls.map((l) => l.y1));
        if (unrotateCenter) {
          const obw = ox1 - ox0;
          const obh = oy1 - oy0;
          const [ocx, ocy] = unrotateCenter((ox0 + ox1) / 2, (oy0 + oy1) / 2);
          ox0 = ocx - obw / 2;
          oy0 = ocy - obh / 2;
          ox1 = ocx + obw / 2;
          oy1 = ocy + obh / 2;
        }
        if (ox1 > ox0 && oy1 > oy0) {
          droppedObstacles.push(clampBox({ x: ox0, y: oy0, w: ox1 - ox0, h: oy1 - oy0 }, pageW, pageH));
        }
      }
      continue;
    }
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
    const align = b.standalone ? 'center' : (isPreserved ? 'left' : inferAlign(ls, regionW));
    const indent = (b.standalone || isPreserved) ? 0 : inferIndent(ls, align, fontSize);
    const family = b.standalone
      ? 'sans'
      : majority(ls.map((l) => l.family).filter(Boolean), 'serif');
    const bold = b.standalone || (!isPreserved && isShortHeading(text))
      ? true
      : majority(ls.map((l) => l.bold).filter((v) => typeof v === 'boolean'), false);
    const italic = majority(ls.map((l) => l.italic).filter((v) => typeof v === 'boolean'), false);

    const blk = {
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
    };
    if (isPreserved) {
      blk.preserve = true;
      blk.preserveReason = b.techKind;
    }
    if (b.tableId != null) blk._isTable = true;
    out.push(blk);
    rawBoxes.push({ x0, y0, x1, y1 });
  }

  return { blocks: out, rawBoxes, droppedObstacles };
}

function detectMarginalia(blocks, regionX0, regionW) {
  if (!blocks.length || !(regionW > 0)) return;
  const bodyBlocks = blocks.filter((b) =>
    b.kind === 'prose' &&
    !b.preserve &&
    b.writingMode !== 'vertical-rl' &&
    !b._isTable &&
    b.box.w >= regionW * 0.42
  );
  if (!bodyBlocks.length) return;
  const bodySize = weightedMedian(
    bodyBlocks.map((b) => ({ v: b.size, w: Math.max(1, b.lines?.length || 1) })),
    bodyBlocks[0].size
  );

  for (const b of blocks) {
    if (b.kind !== 'prose' || b.preserve || b.writingMode === 'vertical-rl' || b._isTable) continue;
    if (b.box.w > regionW * 0.27) continue;
    if (b.size > bodySize * 1.02) continue;
    const relX0 = b.box.x - regionX0;
    const relX1 = b.box.x + b.box.w - regionX0;
    const inLeftMargin = relX1 <= regionW * 0.30;
    const inRightMargin = relX0 >= regionW * 0.70;
    if (!inLeftMargin && !inRightMargin) continue;

    // Must sit beside at least one wide main body block vertically without horizontally overlapping it.
    const besideBody = bodyBlocks.some((body) => {
      const yOv = Math.min(b.box.y + b.box.h, body.box.y + body.box.h) - Math.max(b.box.y, body.box.y);
      const xSep = b.box.x + b.box.w <= body.box.x + 2 || body.box.x + body.box.w <= b.box.x + 2;
      return yOv > 0 && xSep;
    });
    if (besideBody) b.role = 'marginalia';
  }
}

// --- Vertical CJK Extraction & Clustering ---

function extractStackedVerticalCjk(uprightSpans) {
  if (uprightSpans.length < 3) return { keptHoriz: uprightSpans, stackedVert: [] };

  const isSingleOrDoubleCjk = (s) => {
    const t = s.str.trim();
    const len = [...t].length;
    if (len < 1 || len > 2) return false;
    if ((s.x1 - s.x0) > s.h * 2.2) return false;
    return isCjkVerticalText(t) || CJK_PUNCT_ONLY_RE.test(t);
  };

  // Mark spans that have a tight same-baseline horizontal neighbor (protects horizontal CJK lines).
  const tightHoriz = new Set();
  for (let i = 0; i < uprightSpans.length; i++) {
    const a = uprightSpans[i];
    if (!isSingleOrDoubleCjk(a)) continue;
    for (let j = 0; j < uprightSpans.length; j++) {
      if (i === j) continue;
      const b = uprightSpans[j];
      const minH = Math.min(a.h, b.h);
      const maxH = Math.max(a.h, b.h);
      if (maxH / Math.max(1, minH) > 1.35) continue;
      if (Math.abs(a.by - b.by) > minH * 0.45) continue;
      const hGap = Math.max(b.x0 - a.x1, a.x0 - b.x1);
      if (hGap > -minH * 0.5 && hGap < minH * 0.30) {
        tightHoriz.add(i);
        break;
      }
    }
  }

  const candIndices = [];
  for (let i = 0; i < uprightSpans.length; i++) {
    if (!tightHoriz.has(i) && isSingleOrDoubleCjk(uprightSpans[i])) candIndices.push(i);
  }
  if (candIndices.length < 3) return { keptHoriz: uprightSpans, stackedVert: [] };

  // Bucket candidates by horizontal center cx.
  const sortedCand = [...candIndices].sort((ia, ib) => {
    const a = uprightSpans[ia], b = uprightSpans[ib];
    return ((a.x0 + a.x1) / 2 - (b.x0 + b.x1) / 2) || (a.by - b.by);
  });

  const colBuckets = [];
  for (const idx of sortedCand) {
    const s = uprightSpans[idx];
    const cx = (s.x0 + s.x1) / 2;
    let hit = null;
    for (let bi = colBuckets.length - 1; bi >= 0; bi--) {
      const bk = colBuckets[bi];
      const minH = Math.min(s.h, bk.medH);
      const maxH = Math.max(s.h, bk.medH);
      if (cx - bk.cx > maxH * 1.5) break;
      if (maxH / Math.max(1, minH) > 1.35) continue;
      if (Math.abs(cx - bk.cx) <= Math.max(3, minH * 0.45)) {
        hit = bk;
        break;
      }
    }
    if (hit) {
      hit.indices.push(idx);
      hit.medH = median(hit.indices.map((k) => uprightSpans[k].h), s.h);
      hit.cx = median(hit.indices.map((k) => (uprightSpans[k].x0 + uprightSpans[k].x1) / 2), cx);
    } else {
      colBuckets.push({ cx, medH: s.h, indices: [idx] });
    }
  }

  const pulled = new Set();
  const stackedVert = [];
  for (const bk of colBuckets) {
    if (bk.indices.length < 3) continue;
    bk.indices.sort((ia, ib) => uprightSpans[ia].by - uprightSpans[ib].by);
    const runs = [[bk.indices[0]]];
    for (let k = 1; k < bk.indices.length; k++) {
      const prev = uprightSpans[runs.at(-1).at(-1)];
      const cur = uprightSpans[bk.indices[k]];
      const refH = Math.max(prev.h, cur.h);
      const prevY1 = prev.by + prev.h * 0.22;
      const curY0 = cur.by - cur.h * 0.88;
      const gap = curY0 - prevY1;
      if (gap >= -refH * 0.35 && gap <= refH * 0.55) {
        runs.at(-1).push(bk.indices[k]);
      } else {
        runs.push([bk.indices[k]]);
      }
    }
    for (const run of runs) {
      if (run.length < 3) continue;
      const text = run.map((k) => uprightSpans[k].str.trim()).join('');
      if (!isCjkVerticalText(text)) continue;
      for (const k of run) {
        pulled.add(k);
        const s = uprightSpans[k];
        stackedVert.push({
          str: s.str.trim(),
          x0: s.x0,
          x1: s.x1,
          y0: s.by - s.h * 0.88,
          y1: s.by + s.h * 0.22,
          colW: Math.max(s.h, s.x1 - s.x0),
          family: s.family,
          bold: s.bold,
          italic: s.italic,
        });
      }
    }
  }

  if (pulled.size === 0) return { keptHoriz: uprightSpans, stackedVert: [] };
  const keptHoriz = uprightSpans.filter((_, idx) => !pulled.has(idx));
  return { keptHoriz, stackedVert };
}

function groupVerticalSpansToColumns(vertSpans) {
  if (!vertSpans.length) return [];
  const sorted = [...vertSpans].sort(
    (a, b) => (((b.x0 + b.x1) / 2) - ((a.x0 + a.x1) / 2)) || (a.y0 - b.y0) || a.str.localeCompare(b.str)
  );
  const xGroups = [];
  for (const s of sorted) {
    const cx = (s.x0 + s.x1) / 2;
    let hit = null;
    for (let i = xGroups.length - 1; i >= 0; i--) {
      const g = xGroups[i];
      const minW = Math.min(s.colW, g.medW);
      const maxW = Math.max(s.colW, g.medW);
      if (g.cx - cx > maxW * 1.5) break;
      if (maxW / Math.max(1, minW) > 1.35) continue;
      if (Math.abs(cx - g.cx) <= Math.max(3, minW * 0.45)) {
        hit = g;
        break;
      }
    }
    if (hit) {
      hit.spans.push(s);
      hit.medW = median(hit.spans.map((x) => x.colW), s.colW);
      hit.cx = median(hit.spans.map((x) => (x.x0 + x.x1) / 2), cx);
    } else {
      xGroups.push({ cx, medW: s.colW, spans: [s] });
    }
  }

  const cols = [];
  for (const g of xGroups) {
    g.spans.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    const segs = [[g.spans[0]]];
    for (let i = 1; i < g.spans.length; i++) {
      const prev = segs.at(-1).at(-1);
      const cur = g.spans[i];
      const refW = Math.max(prev.colW, cur.colW);
      if (cur.y0 - prev.y1 <= refW * 1.45) segs.at(-1).push(cur);
      else segs.push([cur]);
    }
    for (const seg of segs) {
      const text = seg.map((s) => s.str.trim()).join('');
      if (!text || isNoiseText(text)) continue;
      const x0 = Math.min(...seg.map((s) => s.x0));
      const x1 = Math.max(...seg.map((s) => s.x1));
      const y0 = Math.min(...seg.map((s) => s.y0));
      const y1 = Math.max(...seg.map((s) => s.y1));
      const colW = median(seg.map((s) => s.colW), Math.max(4, x1 - x0));
      cols.push({
        text,
        x0,
        y0,
        x1,
        y1,
        cx: (x0 + x1) / 2,
        colW,
        family: majority(seg.map((s) => s.family).filter(Boolean), 'serif'),
        bold: majority(seg.map((s) => s.bold).filter((v) => typeof v === 'boolean'), false),
        italic: majority(seg.map((s) => s.italic).filter((v) => typeof v === 'boolean'), false),
      });
    }
  }
  return cols;
}

function partitionVerticalBands(cols) {
  if (cols.length < 2) return [cols];
  const medW = median(cols.map((c) => c.colW), 12);
  const byTop = [...cols].sort((a, b) => a.y0 - b.y0 || b.cx - a.cx);
  const bands = [[byTop[0]]];
  let curMaxY = byTop[0].y1;
  for (let i = 1; i < byTop.length; i++) {
    const c = byTop[i];
    if (c.y0 - curMaxY >= medW * 1.5) {
      bands.push([c]);
      curMaxY = c.y1;
    } else {
      bands.at(-1).push(c);
      if (c.y1 > curMaxY) curMaxY = c.y1;
    }
  }
  return bands;
}

function clusterVerticalCjkColumns(cols, pageW, pageH, source) {
  if (!cols.length) return { blocks: [], rawBoxes: [] };
  const bands = partitionVerticalBands(cols);
  const groups = [];

  for (const band of bands) {
    // Vertical-rl reading order: rightmost column first (cx descending).
    const ordered = [...band].sort((a, b) => (b.cx - a.cx) || (a.y0 - b.y0));
    const bandGroups = [];
    for (const col of ordered) {
      const prevGrp = bandGroups.at(-1);
      if (prevGrp) {
        const last = prevGrp.cols.at(-1);
        const refW = Math.max(col.colW, prevGrp.medW);
        const minW = Math.min(col.colW, prevGrp.medW);
        const hGap = last.x0 - col.x1;
        const yOverlap = Math.min(prevGrp.maxY, col.y1) - Math.max(prevGrp.minY, col.y0);
        const minColH = Math.min(last.y1 - last.y0, col.y1 - col.y0);
        const topIndent = col.y0 - prevGrp.minY >= refW * 0.75;
        const shortClose = (prevGrp.maxY - last.y1) > refW * 1.5 && /[。！？…」』）】]$/.test(last.text.trim());
        const canMerge =
          hGap >= -refW * 0.35 &&
          hGap <= refW * 1.35 &&
          (refW / Math.max(1, minW)) <= 1.25 &&
          yOverlap >= minColH * 0.35 &&
          !topIndent &&
          !shortClose;
        if (canMerge) {
          prevGrp.cols.push(col);
          prevGrp.minY = Math.min(prevGrp.minY, col.y0);
          prevGrp.maxY = Math.max(prevGrp.maxY, col.y1);
          prevGrp.medW = median(prevGrp.cols.map((c) => c.colW), col.colW);
          continue;
        }
      }
      bandGroups.push({ cols: [col], minY: col.y0, maxY: col.y1, medW: col.colW });
    }
    groups.push(...bandGroups);
  }

  const out = [];
  const rawBoxes = [];
  for (let idx = 0; idx < groups.length; idx++) {
    const cs = groups[idx].cols;
    const text = cs.map((c) => c.text).join('');
    if (isNoiseText(text)) continue;

    const rawW = median(cs.map((c) => c.colW), 12);
    const pitches = [];
    for (let i = 1; i < cs.length; i++) {
      const dx = cs[i - 1].cx - cs[i].cx;
      if (dx >= rawW * 0.75 && dx <= rawW * 1.85) pitches.push(dx);
    }
    const hasPitch = pitches.length > 0;
    const colPitch = hasPitch ? median(pitches, rawW * 1.25) : null;
    let fontSize;
    if (source === 'pdf') {
      fontSize = rawW;
    } else if (hasPitch) {
      const lo = Math.min(colPitch * 0.82, rawW * 0.96);
      const hi = Math.min(colPitch * 0.90, rawW * 1.08);
      fontSize = clamp(rawW * 0.88, lo, Math.max(lo, hi));
    } else {
      fontSize = rawW * 0.84;
    }
    fontSize = +clamp(fontSize, 6, 48).toFixed(2);
    const lineHeight = hasPitch ? +clamp(colPitch / fontSize, 1.12, 1.38).toFixed(2) : 1.24;
    const pitch = +(fontSize * lineHeight).toFixed(2);

    const x0 = Math.min(...cs.map((c) => c.x0));
    const y0 = Math.min(...cs.map((c) => c.y0));
    const x1 = Math.max(...cs.map((c) => c.x1));
    const y1 = Math.max(...cs.map((c) => c.y1));

    out.push({
      id: idx,
      kind: 'prose',
      text,
      box: clampBox({ x: x0 - 2, y: y0 - 2, w: (x1 - x0) + 4, h: (y1 - y0) + 4 }, pageW, pageH),
      lines: cs.map((c) => ({ x: +c.x0.toFixed(1), y: +c.y0.toFixed(1), w: +(c.x1 - c.x0).toFixed(1), h: +(c.y1 - c.y0).toFixed(1) })),
      size: fontSize,
      lineHeight,
      pitch,
      hasPitch,
      align: 'left',
      indent: 0,
      family: majority(cs.map((c) => c.family).filter(Boolean), 'serif'),
      bold: majority(cs.map((c) => c.bold).filter((v) => typeof v === 'boolean'), false),
      italic: majority(cs.map((c) => c.italic).filter((v) => typeof v === 'boolean'), false),
      writingMode: 'vertical-rl',
      source,
    });
    rawBoxes.push({ x0, y0, x1, y1 });
  }
  return { blocks: out, rawBoxes };
}

// --- Two-Up Landscape Spread Splitting ---

function detectSpreadSplit(horizLines, vertCols, pageW, pageH) {
  if (!(pageW > 0) || !(pageH > 0) || pageW / pageH < 1.15) return null;
  const allItems = [
    ...horizLines.map((l) => ({ x0: l.x0, x1: l.x1, h: l.h, isVert: false, tableId: l.tableId ?? null })),
    ...vertCols.map((c) => ({ x0: c.x0, x1: c.x1, h: c.colW, isVert: true, tableId: null })),
  ];
  if (allItems.length < 2) return null;

  const medH = median(allItems.map((x) => x.h), 11);
  const minSpineGutter = Math.max(medH * 2.0, pageW * 0.03);
  const spineLo = pageW * 0.42;
  const spineHi = pageW * 0.58;

  // Never split a detected table across its own columns.
  const tableBounds = new Map();
  for (const it of allItems) {
    if (it.tableId == null) continue;
    const tb = tableBounds.get(it.tableId);
    if (tb) {
      if (it.x0 < tb.x0) tb.x0 = it.x0;
      if (it.x1 > tb.x1) tb.x1 = it.x1;
    } else {
      tableBounds.set(it.tableId, { x0: it.x0, x1: it.x1 });
    }
  }

  // Test candidate cut positions inside [spineLo, spineHi] (midpoints of sorted item boundaries plus pageW/2).
  const coords = [...new Set(allItems.flatMap((it) => [it.x0, it.x1]))].sort((a, b) => a - b);
  const candidates = [pageW / 2];
  for (let i = 0; i < coords.length - 1; i++) {
    const mid = (coords[i] + coords[i + 1]) / 2;
    if (mid >= spineLo && mid <= spineHi) candidates.push(mid);
  }

  let best = null;
  for (const rawCut of candidates) {
    let slicesTable = false;
    for (const tb of tableBounds.values()) {
      if (tb.x0 < rawCut && tb.x1 > rawCut) { slicesTable = true; break; }
    }
    if (slicesTable) continue;

    let leftHoriz = 0, rightHoriz = 0, leftVert = 0, rightVert = 0, spanCount = 0;
    let maxLeftX1 = -Infinity, minRightX0 = Infinity;
    for (const it of allItems) {
      if (it.x1 <= rawCut) {
        if (it.isVert) leftVert++;
        else leftHoriz++;
        if (it.x1 > maxLeftX1) maxLeftX1 = it.x1;
      } else if (it.x0 >= rawCut) {
        if (it.isVert) rightVert++;
        else rightHoriz++;
        if (it.x0 < minRightX0) minRightX0 = it.x0;
      } else {
        spanCount++;
      }
    }
    if (spanCount !== 0) continue;
    const leftOk = leftHoriz >= 2 || leftVert >= 1;
    const rightOk = rightHoriz >= 2 || rightVert >= 1;
    if (!leftOk || !rightOk) continue;

    const spineGutter = minRightX0 - maxLeftX1;
    if (spineGutter < minSpineGutter) continue;
    const cutX = clamp(pageW / 2, maxLeftX1, minRightX0);
    if (cutX < spineLo || cutX > spineHi) continue;

    if (!best || spineGutter > best.spineGutter) {
      best = { cutX, spineGutter };
    }
  }
  return best;
}

function finalizePageLayout(horizLines, vertCols, pageW, pageH, opts) {
  const { source, maxGapFactor, skew = null } = opts;
  const spread = detectSpreadSplit(horizLines, vertCols, pageW, pageH);

  const runRegion = (hLines, vCols, regionX0, regionW, spreadHalf = null) => {
    const hRes = clusterHorizontalLines(hLines, pageW, pageH, {
      source,
      maxGapFactor,
      skew,
      regionX0,
      regionW,
    });
    detectMarginalia(hRes.blocks, regionX0, regionW);
    const vRes = clusterVerticalCjkColumns(vCols, pageW, pageH, source);

    const blocks = [];
    const rawBoxes = [];
    const hMinY = hRes.blocks.length ? Math.min(...hRes.blocks.map((b) => b.box.y)) : Infinity;
    const vMinY = vRes.blocks.length ? Math.min(...vRes.blocks.map((b) => b.box.y)) : Infinity;
    const order = vMinY < hMinY ? [vRes, hRes] : [hRes, vRes];
    for (const part of order) {
      for (let i = 0; i < part.blocks.length; i++) {
        const blk = part.blocks[i];
        if (spreadHalf) blk.spreadHalf = spreadHalf;
        blocks.push(blk);
        rawBoxes.push(part.rawBoxes[i]);
      }
    }
    return { blocks, rawBoxes, droppedObstacles: hRes.droppedObstacles || [] };
  };

  const allBlocks = [];
  const allRawBoxes = [];
  const allDroppedObstacles = [];

  if (spread) {
    const cutX = spread.cutX;
    const leftH = horizLines.filter((l) => l.x1 <= cutX);
    const rightH = horizLines.filter((l) => l.x0 >= cutX);
    const leftV = vertCols.filter((c) => c.x1 <= cutX);
    const rightV = vertCols.filter((c) => c.x0 >= cutX);

    const combinedText = [
      ...horizLines.map((l) => l.text),
      ...vertCols.map((c) => c.text),
    ].join(' ');
    const isRtlSpread = vertCols.length > horizLines.length || isRtlTextLocal(combinedText);

    const leftHalf = runRegion(leftH, leftV, 0, cutX, 'left');
    const rightHalf = runRegion(rightH, rightV, cutX, pageW - cutX, 'right');
    const halves = isRtlSpread ? [rightHalf, leftHalf] : [leftHalf, rightHalf];
    for (const h of halves) {
      for (let i = 0; i < h.blocks.length; i++) {
        allBlocks.push(h.blocks[i]);
        allRawBoxes.push(h.rawBoxes[i]);
      }
      if (h.droppedObstacles?.length) allDroppedObstacles.push(...h.droppedObstacles);
    }
  } else {
    const full = runRegion(horizLines, vertCols, 0, pageW, null);
    allBlocks.push(...full.blocks);
    allRawBoxes.push(...full.rawBoxes);
    if (full.droppedObstacles?.length) allDroppedObstacles.push(...full.droppedObstacles);
  }

  for (let i = 0; i < allBlocks.length; i++) allBlocks[i].id = i;
  resolveBoxOverlaps(allBlocks, allRawBoxes, pageW, pageH);
  if (allDroppedObstacles.length) {
    // Trim padded block boxes so padX/padY never intrude onto dropped noise cells (e.g. O(1) in tight tables).
    const minW = Math.min(1, pageW);
    const minH = Math.min(1, pageH);
    for (let i = 0; i < allBlocks.length; i++) {
      const a = allBlocks[i].box;
      const ra = allRawBoxes[i];
      if (!a || !ra) continue;
      for (const obs of allDroppedObstacles) {
        const ox = Math.min(a.x + a.w, obs.x + obs.w) - Math.max(a.x, obs.x);
        const oy = Math.min(a.y + a.h, obs.y + obs.h) - Math.max(a.y, obs.y);
        if (ox <= 1e-4 || oy <= 1e-4) continue;
        if (ra.y1 <= obs.y + 0.5) {
          const midY = ra.y1 <= obs.y ? (ra.y1 + obs.y) / 2 : obs.y;
          const newY1 = Math.min(a.y + a.h, Math.max(a.y + minH, midY));
          a.h = Math.max(minH, newY1 - a.y);
        } else if (ra.y0 >= obs.y + obs.h - 0.5) {
          const obsBot = obs.y + obs.h;
          const midY = ra.y0 >= obsBot ? (obsBot + ra.y0) / 2 : obsBot;
          const aBot = a.y + a.h;
          const newY0 = Math.max(a.y, Math.min(aBot - minH, midY));
          a.y = newY0;
          a.h = Math.max(minH, aBot - newY0);
        } else if (ra.x1 <= obs.x + 0.5) {
          const midX = ra.x1 <= obs.x ? (ra.x1 + obs.x) / 2 : obs.x;
          const newX1 = Math.min(a.x + a.w, Math.max(a.x + minW, midX));
          a.w = Math.max(minW, newX1 - a.x);
        } else if (ra.x0 >= obs.x + obs.w - 0.5) {
          const obsRight = obs.x + obs.w;
          const midX = ra.x0 >= obsRight ? (obsRight + ra.x0) / 2 : obsRight;
          const aRight = a.x + a.w;
          const newX0 = Math.max(a.x, Math.min(aRight - minW, midX));
          a.x = newX0;
          a.w = Math.max(minW, aRight - newX0);
        }
      }
    }

    for (const blk of allBlocks) {
      if (blk.kind !== 'prose' || blk.preserve === true || blk.writingMode === 'vertical-rl') continue;
      const bottom = blk.box.y + blk.box.h;
      let minObsY = Infinity;
      for (const obs of allDroppedObstacles) {
        const horizOverlap = obs.x < blk.box.x + blk.box.w && obs.x + obs.w > blk.box.x;
        if (!horizOverlap) continue;
        if (obs.y <= blk.box.y + blk.box.h * 0.25) continue;
        if ((obs.y >= bottom || obs.y + obs.h > bottom) && obs.y < minObsY) {
          minObsY = obs.y;
        }
      }
      if (Number.isFinite(minObsY)) blk.obstacleY = +minObsY.toFixed(2);
    }
  }
  harmonizeTiers(allBlocks);
  for (const blk of allBlocks) delete blk._isTable;
  return allBlocks;
}

const DEFAULT_PDF_OPS = Object.freeze({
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

// Detect whether a PDF operator list paints >= 85% of its text operations under invisible
// text rendering mode (3 Tr — typical OCRmyPDF / Tesseract invisible search layer).
export function detectInvisibleOcrLayer(opList, OPS = DEFAULT_PDF_OPS) {
  if (!opList || !Array.isArray(opList.fnArray) || !Array.isArray(opList.argsArray)) {
    return false;
  }
  const ops = OPS && typeof OPS === 'object' ? OPS : DEFAULT_PDF_OPS;
  const saveOp = ops.save;
  const restoreOp = ops.restore;
  const setTrOp = ops.setTextRenderingMode;
  const showText = ops.showText;
  const showSpacedText = ops.showSpacedText;
  const nextLineShowText = ops.nextLineShowText;
  const nextLineSetSpacingShowText = ops.nextLineSetSpacingShowText;

  const fns = opList.fnArray;
  const argsArr = opList.argsArray;
  const stack = [];
  let trMode = 0;
  let totalTextOps = 0;
  let invisibleTextOps = 0;

  for (let i = 0; i < fns.length; i++) {
    const fn = fns[i];
    if (fn === saveOp) {
      stack.push(trMode);
    } else if (fn === restoreOp) {
      trMode = stack.length ? stack.pop() : 0;
    } else if (fn === setTrOp) {
      const a = argsArr[i];
      if (Array.isArray(a) && typeof a[0] === 'number' && Number.isFinite(a[0])) {
        trMode = a[0];
      }
    } else if (
      fn === showText ||
      fn === showSpacedText ||
      fn === nextLineShowText ||
      fn === nextLineSetSpacingShowText
    ) {
      totalTextOps++;
      if (trMode === 3) invisibleTextOps++;
    }
  }

  return totalTextOps > 0 && (invisibleTextOps / totalTextOps) >= 0.85;
}

const SINGLE_UPPER_RE = /^\p{Lu}$/u;

function buildDigitalLines(spanList, pageW, pageH, scale) {
  const sortedSpans = [...spanList].sort(
    (a, b) => (a.by - b.by) || (a.x0 - b.x0) || (a.x1 - b.x1) || a.str.localeCompare(b.str)
  );
  const rawLinesInit = [];
  for (const s of sortedSpans) {
    let hit = null;
    for (let i = rawLinesInit.length - 1; i >= 0; i--) {
      const rl = rawLinesInit[i];
      const tol = Math.min(s.h, rl.refH) * 0.45;
      if (Math.abs(s.by - rl.by) <= Math.max(2.5, tol)) { hit = rl; break; }
      if (s.by - rl.by > Math.max(s.h, rl.refH) * 1.5) break;
    }
    if (hit) hit.spans.push(s);
    else rawLinesInit.push({ by: s.by, refH: s.h, spans: [s] });
  }

  // Pass 2: Attach lifted LaTeX superscripts/exponents (-3.4..-5.5pt, ~0.65-0.75x),
  // lowered subscripts (+1.8..+2.5pt), and lifted radical/surd glyphs (-7.5pt √) back onto
  // their horizontally-adjacent host baseline before column-gap detection runs.
  // Cluster each raw line horizontally first so multiple superscripts sharing one lifted y
  // (e.g. `d^2 ... 10^{-9}` or multi-column table cells `n^2 ... 10^{20}`) attach independently.
  const refreshRawMeta = (rl) => {
    rl.spans.sort((a, b) => (a.x0 - b.x0) || (a.x1 - b.x1) || a.str.localeCompare(b.str));
    const baseSpans = rl.spans.filter((s) => !s._isScript);
    const hSource = baseSpans.length ? baseSpans : rl.spans;
    rl.medH = weightedMedian(
      hSource.map((s) => ({ v: s.h, w: Math.max(1, s.str.trim().length) })),
      rl.refH
    );
    rl.x0 = rl.spans[0].x0;
    rl.x1 = Math.max(...rl.spans.map((s) => s.x1));
    rl.w = rl.x1 - rl.x0;
  };
  for (const rl of rawLinesInit) refreshRawMeta(rl);

  for (let i = 0; i < rawLinesInit.length; i++) {
    const sub = rawLinesInit[i];
    if (!sub.spans.length) continue;
    const baseSpans = sub.spans.filter((s) => !s._isScript);
    if (!baseSpans.length) continue;

    // Split into horizontally contiguous span clusters (gap <= max(1.5*medH, 10*scale)).
    const maxClusterGap = Math.max(sub.medH * 1.5, 10 * scale);
    const clusters = [[baseSpans[0]]];
    for (let k = 1; k < baseSpans.length; k++) {
      const prev = clusters.at(-1).at(-1);
      const cur = baseSpans[k];
      if (cur.x0 - prev.x1 <= maxClusterGap) clusters.at(-1).push(cur);
      else clusters.push([cur]);
    }

    const keptSpans = sub.spans.filter((s) => s._isScript);
    let movedAny = false;

    for (const cl of clusters) {
      const clText = cl.map((s) => s.str).join('').trim();
      const clX0 = cl[0].x0;
      const clX1 = Math.max(...cl.map((s) => s.x1));
      const clW = clX1 - clX0;
      const clH = weightedMedian(
        cl.map((s) => ({ v: s.h, w: Math.max(1, s.str.trim().length) })),
        sub.medH
      );
      const isSurd = /^[√∛∜]$/.test(clText);

      let bestHost = null;
      let bestDy = Infinity;
      if (clText.length > 0 && clText.length <= 24) {
        for (let j = 0; j < rawLinesInit.length; j++) {
          if (j === i) continue;
          const host = rawLinesInit[j];
          if (!host.spans.length || !(host.w > clW * 1.4)) continue;
          if (!isSurd && !(clH <= host.medH * 0.82)) continue;
          if (isSurd && !(host.medH >= clH * 0.85)) continue;

          const dy = sub.by - host.by;
          const isSup = !isSurd && dy < 0 && -dy <= host.medH * 0.85;
          const isSub = !isSurd && dy > 0 && dy <= host.medH * 0.45;
          const isLiftedSurd = isSurd && dy < 0 && -dy <= host.medH * 0.95;
          if (!isSup && !isSub && !isLiftedSurd) continue;

          if (clX0 < host.x0 - host.medH * 0.5 || clX1 > host.x1 + host.medH * 1.5) continue;

          const hostBase = host.spans.filter((hs) => !hs._isScript);
          let adjacent = false;
          let overlapsHostSpan = false;
          for (const hs of hostBase) {
            const xGap = Math.max(clX0 - hs.x1, hs.x0 - clX1);
            if (xGap <= host.medH * 1.2) adjacent = true;
            const xOv = Math.min(clX1, hs.x1) - Math.max(clX0, hs.x0);
            if (xOv > Math.min(clW, hs.x1 - hs.x0) * 0.5 && xOv > 1.5) {
              overlapsHostSpan = true;
              break;
            }
          }
          if (!adjacent || overlapsHostSpan) continue;

          const absDy = Math.abs(dy);
          if (absDy < bestDy) {
            bestDy = absDy;
            bestHost = host;
          }
        }
      }

      if (bestHost) {
        for (const s of cl) bestHost.spans.push({ ...s, _isScript: true });
        movedAny = true;
      } else {
        keptSpans.push(...cl);
      }
    }

    if (movedAny) {
      sub.spans = keptSpans;
      if (sub.spans.length) refreshRawMeta(sub);
    }
  }

  const rawLines = rawLinesInit.filter((rl) => rl.spans.length > 0);
  for (const rl of rawLines) {
    refreshRawMeta(rl);
    const minAlignedGap = Math.max(rl.medH * 1.15, 10.5 * scale);
    rl.candGaps = [];
    for (let i = 1; i < rl.spans.length; i++) {
      const w = rl.spans[i].x0 - rl.spans[i - 1].x1;
      if (w >= minAlignedGap) {
        rl.candGaps.push({ idx: i, x0: rl.spans[i - 1].x1, x1: rl.spans[i].x0, w });
      }
    }
  }

  // Helper: check whether a vertical cut at cutX is crossed by any span on a nearby same-size line.
  const hasCrossingLine = (ri, rl, cutX, bandMinY, bandMaxY) => {
    const medH = rl.medH;
    const isNarrow = rl.w < Math.max(240 * scale, medH * 24);
    for (let oj = 0; oj < rawLines.length; oj++) {
      if (oj === ri) continue;
      const other = rawLines[oj];
      const maxH = Math.max(medH, other.medH);
      const minH = Math.min(medH, other.medH);
      if (maxH / Math.max(1, minH) > 1.35) continue;
      const insideBand = other.by >= bandMinY - 1 && other.by <= bandMaxY + 1;
      const nearContinuation = !insideBand &&
        other.by >= bandMinY - maxH * 1.8 &&
        other.by <= bandMaxY + maxH * 1.8 &&
        Math.abs(other.x0 - rl.x0) <= maxH * 2.5 &&
        (isNarrow || other.x1 <= rl.x1 + maxH * 2.5);
      if (!insideBand && !nearContinuation) continue;
      for (const sp of other.spans) {
        if (sp.x0 < cutX - 0.1 && sp.x1 > cutX + 0.1) return true;
      }
    }
    return false;
  };

  // Precompute whether each candidate gap on a line is crossed by a nearby same-column line
  // (signature of stretched justified inter-word spaces in narrow columns).
  for (let ri = 0; ri < rawLines.length; ri++) {
    const rl = rawLines[ri];
    for (const g of rl.candGaps) {
      g.crossed = hasCrossingLine(ri, rl, (g.x0 + g.x1) / 2, rl.by, rl.by);
    }
  }

  const lines = [];
  for (let ri = 0; ri < rawLines.length; ri++) {
    const rl = rawLines[ri];
    const medH = rl.medH;
    const hardColGap = Math.max(medH * 2.5, 25 * scale);
    const minAlignedGap = Math.max(medH * 1.15, 10.5 * scale);
    const minMedianAlignedGap = Math.max(medH * 1.26, 12.5 * scale);
    const minOverlap = Math.max(medH * 0.5, 4 * scale);

    const segments = [[]];
    for (let i = 0; i < rl.spans.length; i++) {
      const s = rl.spans[i];
      const cur = segments.at(-1);
      if (cur.length) {
        const prev = cur.at(-1);
        const gap = s.x0 - prev.x1;
        let shouldSplit = gap >= hardColGap;

        if (!shouldSplit && gap >= minAlignedGap) {
          // Require multi-line vertical channel alignment with no crossing prose and no justified-word-stretch signature.
          const alignedWidths = [gap];
          let bandMinY = rl.by;
          let bandMaxY = rl.by;
          let chanX0 = prev.x1;
          let chanX1 = s.x0;

          for (let oj = 0; oj < rawLines.length; oj++) {
            if (oj === ri) continue;
            const other = rawLines[oj];
            if (!other.candGaps.length) continue;
            const maxH = Math.max(medH, other.medH);
            const minH = Math.min(medH, other.medH);
            if (Math.abs(other.by - rl.by) > maxH * 7) continue;
            if (maxH / Math.max(1, minH) > 1.35) continue;
            const match = other.candGaps.find((og) => Math.min(s.x0, og.x1) - Math.max(prev.x1, og.x0) >= minOverlap);
            if (match) {
              alignedWidths.push(match.w);
              if (other.by < bandMinY) bandMinY = other.by;
              if (other.by > bandMaxY) bandMaxY = other.by;
              chanX0 = Math.max(chanX0, match.x0);
              chanX1 = Math.min(chanX1, match.x1);
            }
          }

          if (alignedWidths.length >= 2 && median(alignedWidths, 0) >= minMedianAlignedGap) {
            const cutX = chanX1 > chanX0 ? (chanX0 + chanX1) / 2 : (prev.x1 + s.x0) / 2;
            const crossed = hasCrossingLine(ri, rl, cutX, bandMinY, bandMaxY);
            if (!crossed) {
              // Guard narrow justified columns whose other unaligned inter-word spaces are equally wide.
              const isNarrowLine = rl.w < Math.max(240 * scale, medH * 24);
              const hasEquallyWideCrossedGap = isNarrowLine && rl.candGaps.some(
                (og) => og.idx !== i && og.crossed && og.w >= Math.max(medH * 1.15, gap * 0.70)
              );
              const leftSideW = prev.x1 - rl.x0;
              const rightSideW = rl.x1 - s.x0;
              const tinySliver = isNarrowLine && Math.min(leftSideW, rightSideW) < medH * 2.5;
              if (!hasEquallyWideCrossedGap && !tinySliver) {
                shouldSplit = true;
              }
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
      const segBase = seg.filter((s) => !s._isScript);
      const segHSrc = segBase.length ? segBase : seg;
      const segH = weightedMedian(
        segHSrc.map((s) => ({ v: s.h, w: Math.max(1, s.str.trim().length) })),
        medH
      );
      let text = '';
      let nonSpaceTotal = 0;
      let mathChars = 0;
      let monoChars = 0;
      for (let i = 0; i < seg.length; i++) {
        const s = seg[i];
        if (i > 0) {
          const gap = s.x0 - seg[i - 1].x1;
          if (gap > segH * 0.18 && !text.endsWith(' ') && !s.str.startsWith(' ')) text += ' ';
        }
        text += s.str;
        const ns = s.str.replace(/\s+/g, '').length;
        nonSpaceTotal += ns;
        if (s.isMathFont) mathChars += ns;
        if (s.family === 'mono') monoChars += ns;
      }
      text = text.replace(/\s+/g, ' ').trim();
      if (!text || URL_ONLY_RE.test(text)) continue;

      const mathCharRatio = nonSpaceTotal > 0 ? mathChars / nonSpaceTotal : 0;
      const monoCharRatio = nonSpaceTotal > 0 ? monoChars / nonSpaceTotal : 0;
      // Strip single/pure-punctuation gutter noise (e.g. `|`, `\`) before clustering.
      if (GUTTER_PUNCT_RE.test(text) && mathCharRatio === 0 && monoCharRatio === 0) continue;

      const x0 = seg[0].x0;
      const x1 = Math.max(...seg.map((s) => s.x1));
      const h = Math.min(segH, pageH * 0.15);
      const y0 = rl.by - h * 0.88;
      const y1 = rl.by + h * 0.22;
      const line = {
        text, x0, y0, x1, y1, h, by: rl.by,
        family: majority(seg.map((s) => s.family), 'serif'),
        bold: majority(seg.map((s) => s.bold), false),
        italic: majority(seg.map((s) => s.italic), false),
        mathCharRatio,
        monoCharRatio,
        standalone: isShortHeading(text) && ((x1 - x0) < pageW * 0.45 || h >= 22 * scale),
      };
      if (isEdgeScannerUrlLine(line, pageH, scale)) continue;
      lines.push(line);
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

function detectTableBands(lines, { source = 'pdf' } = {}) {
  const eligible = lines.filter((l) => !l.dark);
  if (eligible.length < 4) return;
  const sorted = [...eligible].sort((a, b) => (a.by - b.by) || (a.x0 - b.x0));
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
      const cellLens = allSegs.map((s) => s.text.trim().length);
      const medCellChars = median(cellLens, 30);
      const shortCellFrac = cellLens.filter((n) => n <= 28).length / Math.max(1, cellLens.length);
      const compactBooktabsGrid = cols.length >= 3 && run.length >= 3 && fillRatio >= 0.85 && !hasColCont &&
        (hasHeaderRow || (medCellChars <= 24 && shortCellFrac >= 0.75));
      let pitchOk;
      if (source === 'ocr') {
        // OCR line box height is ~1.15x optical font size, so adjust row-pitch thresholds accordingly.
        if (cols.length >= 3 && run.length >= 3 && fillRatio >= 0.85 && !hasColCont) {
          pitchOk = minPitch >= cellH * 1.25 && medPitch >= cellH * 1.32;
        } else {
          pitchOk = !(hasColCont && cols.length === 2) && minPitch >= cellH * 1.35 && medPitch >= cellH * 1.45;
        }
      } else if (compactBooktabsGrid) {
        // LaTeX booktabs / dense academic 3+ column tables routinely pack rows at 1.10-1.25x font height.
        pitchOk = minPitch >= cellH * 1.05 && medPitch >= cellH * 1.08;
      } else {
        pitchOk = hasHeaderRow
          ? (minPitch >= cellH * 1.42 && medPitch >= cellH * 1.48)
          : (!(hasColCont && cols.length === 2) &&
            minPitch >= cellH * 1.48 &&
            medPitch >= cellH * (cols.length >= 3 ? 1.56 : 1.62));
      }

      const isTable = distinctColsOk &&
        fillRatio >= 0.75 &&
        sizeRatio <= 1.25 &&
        !hasHyphenWrap &&
        uniformPitch &&
        pitchOk;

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
  const hasInvisibleOcrLayer = Boolean(opts?.hasInvisibleOcrLayer);
  const preserveTechnical = opts?.preserveTechnical !== false;
  const styles = textContent?.styles || {};
  const uprightSpans = [];
  const vertSpans = [];

  for (const it of textContent?.items || []) {
    if (!it || !it.str || !it.str.trim()) continue;
    if (!Array.isArray(it.transform) || it.transform.length < 6) continue;
    const tx = mulTransform(viewport.transform, it.transform);
    if (!tx.every(Number.isFinite)) continue;

    const style = styles[it.fontName];
    const hints = parseFontHints(it.fontName, style);
    const isUpright = tx[0] > 0 && Math.abs(tx[1]) <= tx[0] * 0.5;
    const isRot90 = Math.abs(tx[0]) <= Math.abs(tx[1]) * 0.35 && Math.abs(tx[1]) > 0;

    // Encoding 1: Native PDF WMode = 1 (style.vertical === true || it.dir === 'ttb').
    if (isUpright && (hints.vertical || it.dir === 'ttb')) {
      const trimmed = it.str.trim();
      if (isCjkVerticalText(trimmed) || CJK_PUNCT_ONLY_RE.test(trimmed)) {
        const colW = (typeof it.width === 'number' && it.width > 0)
          ? it.width * scale
          : (Math.hypot(tx[0], tx[1]) || 12);
        const runH = (typeof it.height === 'number' && it.height > 0)
          ? it.height * scale
          : Math.max(colW, [...trimmed].length * colW);
        const ascent = (typeof style?.ascent === 'number' && style.ascent > 0 && style.ascent <= 1) ? style.ascent : 0.85;
        vertSpans.push({
          str: trimmed,
          x0: tx[4] - colW * (1 - ascent),
          x1: tx[4] + colW * ascent,
          y0: tx[5],
          y1: tx[5] + runH,
          colW,
          family: hints.family,
          bold: hints.bold,
          italic: hints.italic,
        });
      }
      continue;
    }

    // Encoding 2: ±90°-rotated CJK spans (strictly drop rotated/diagonal/180° Latin watermarks).
    if (isRot90) {
      const trimmed = it.str.trim();
      if (isCjkVerticalText(trimmed)) {
        const colW = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12;
        const rawW = (typeof it.width === 'number' && it.width > 0) ? it.width * scale : 0;
        const rawH = (typeof it.height === 'number' && it.height > 0) ? it.height * scale : 0;
        const rawRun = Math.max(rawW, rawH);
        const runH = rawRun > colW * 1.15 ? rawRun : Math.max(colW, [...trimmed].length * colW);
        const downward = tx[1] > 0;
        vertSpans.push({
          str: trimmed,
          x0: downward ? tx[4] - colW * 0.12 : tx[4] - colW * 0.88,
          x1: downward ? tx[4] + colW * 0.88 : tx[4] + colW * 0.12,
          y0: downward ? tx[5] : tx[5] - runH,
          y1: downward ? tx[5] + runH : tx[5],
          colW,
          family: hints.family,
          bold: hints.bold,
          italic: hints.italic,
        });
      }
      continue;
    }

    // Reject diagonal and 180-deg upside-down text transforms.
    if (!isUpright) continue;

    const h = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 10;
    const w = (typeof it.width === 'number' && it.width > 0)
      ? it.width * scale
      : Math.max(h * 0.5, it.str.length * h * 0.52);
    uprightSpans.push({ str: it.str, x0: tx[4], x1: tx[4] + w, by: tx[5], h, ...hints });
  }

  // Encoding 3: Upright single/double-glyph stacked CJK columns (with horizontal CJK control guard).
  const { keptHoriz: spans, stackedVert } = extractStackedVerticalCjk(uprightSpans);
  if (stackedVert.length) vertSpans.push(...stackedVert);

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

  const vertCols = groupVerticalSpansToColumns(vertSpans);
  detectTableBands(lines, { source: 'pdf' });

  if (preserveTechnical) {
    for (const l of lines) {
      if (l.tableId != null) continue;
      const tk = classifyTechnicalLine(l);
      if (tk) {
        l.techKind = tk;
        l.standalone = false;
      }
    }
    promoteAdjacentMonoCodeLines(lines);

    // Demote flush-left sentence-ending inline math tails (e.g. `warmup_steps = 4000.`) sitting
    // immediately below a wider non-terminal prose line so they stay attached to prose (`preserve: false`).
    const byTop = [...lines].sort(byY);
    for (let i = 0; i < byTop.length; i++) {
      const l = byTop[i];
      if (l.techKind !== 'math' || l.tableId != null) continue;
      if ((l.mathCharRatio || 0) >= 0.40) continue;
      const lt = l.text.trim();
      if (!/\.\s*$/.test(lt) || UNI_MATH_OPS_RE.test(lt)) {
        UNI_MATH_OPS_RE.lastIndex = 0;
        continue;
      }
      const lw = l.x1 - l.x0;
      for (let j = i - 1; j >= 0; j--) {
        const prev = byTop[j];
        const gap = l.y0 - prev.y1;
        if (gap > Math.max(l.h, prev.h) * 1.5) break;
        if (prev.techKind != null || prev.standalone || prev.tableId != null) continue;
        const maxH = Math.max(l.h, prev.h);
        const minH = Math.min(l.h, prev.h);
        if (maxH / Math.max(1, minH) > 1.18) continue;
        if (gap < -maxH * 0.25 || gap > maxH * 0.75) continue;
        if (Math.abs(l.x0 - prev.x0) > Math.max(4, prev.h * 0.8)) continue;
        if ((prev.x1 - prev.x0) <= lw * 1.5) continue;
        if (/[.!?:]\s*$/.test(prev.text.trim())) continue;
        l.techKind = null;
        break;
      }
    }
  }

  const alphaChars = lines.reduce((sum, l) => sum + ((l.text.match(/\p{L}/gu) || []).length), 0) +
    vertCols.reduce((sum, c) => sum + ((c.text.match(/\p{L}/gu) || []).length), 0);

  // Full-page scans carrying an invisible 3 Tr OCR layer must route to PP-OCRv6.
  if (hasFullPageImage && hasInvisibleOcrLayer) {
    return { isDigital: false, alphaChars, blocks: [] };
  }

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
    for (const c of vertCols) {
      if (isNoiseText(c.text)) continue;
      substantiveAlpha += (c.text.match(/\p{L}/gu) || []).length;
    }
    if (substantiveAlpha < 4) {
      return { isDigital: false, alphaChars, blocks: [] };
    }
  }

  const blocks = finalizePageLayout(lines, vertCols, pageW, pageH, { source: 'pdf', maxGapFactor: 1.05 });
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
    if (item.vertical || item.chunkNoise) continue;
    const pts = item.pts;
    if (!pts) continue;
    const dx0 = pts[1][0] - pts[0][0];
    const dy0 = pts[1][1] - pts[0][1];
    const len0 = Math.hypot(dx0, dy0);
    const h0 = Math.hypot(pts[3][0] - pts[0][0], pts[3][1] - pts[0][1]) || (item.ny1 - item.ny0);
    if (dx0 <= 0 || len0 < Math.max(20, h0 * 1.5)) continue;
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

// Group full-page PP-OCRv6 line detections into prose paragraphs, tables, vertical CJK & isolated labels.
export function groupOcrItems(rawItems, canvasW, canvasH, pageW, pageH, isDarkFn = null, opts = {}) {
  if (!(canvasW > 0) || !(canvasH > 0) || !(pageW > 0) || !(pageH > 0)) return [];
  if (!Number.isFinite(canvasW) || !Number.isFinite(canvasH) || !Number.isFinite(pageW) || !Number.isFinite(pageH)) return [];
  const preserveTechnical = opts?.preserveTechnical !== false;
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
    const score = it.score ?? 1;
    if (score < 0.65) continue;
    const text = String(it.text || '').replace(/\s+/g, ' ').trim();
    if (!text || URL_ONLY_RE.test(text) || GUTTER_PUNCT_RE.test(text)) continue;
    const chunkNoise = isNoiseText(text, score);
    // Defer dropping high-confidence single-letter/short alphanumeric tokens (e.g. "à", "a", "I", "2")
    // until after horizontal row joining so justified OCR lines never lose 1-letter words mid-sentence.
    if (chunkNoise && !(score >= 0.75 && OCR_INLINE_TOKEN_RE.test(text))) continue;
    const vertical = isVerticalPoly({ ...it, x0: nx0, y0: ny0, x1: nx1, y1: ny1 });
    // Encoding 4: keep vertical CJK OCR boxes; strictly drop vertical Latin margin stamps.
    if (vertical && (chunkNoise || !isCjkVerticalText(text))) continue;
    const dark = (!vertical && isDarkFn) ? !!isDarkFn({ x: nx0, y: ny0, w: nx1 - nx0, h: ny1 - ny0 }) : false;
    if (dark && chunkNoise) continue;
    parsed.push({ text, nx0, ny0, nx1, ny1, dark, vertical, chunkNoise, pts: getPolyPoints(it.poly) });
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
  const vertSpans = [];

  for (const item of parsed) {
    let du0 = item.nx0, dv0 = item.ny0, du1 = item.nx1, dv1 = item.ny1;
    if (skewRad && !item.vertical) {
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
    if (item.vertical) {
      vertSpans.push({
        str: item.text,
        x0,
        y0,
        x1,
        y1,
        colW: Math.max(4, x1 - x0),
        family: 'serif',
        bold: false,
        italic: false,
      });
      continue;
    }
    const h = Math.max(4, y1 - y0);
    if (item.dark) {
      darkLines.push({ text: item.text, x0, y0, x1, y1, h, by: (y0 + y1) / 2, dark: true, standalone: true });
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

  // Cluster wide (w > 0.45*pageW) multi-line stacked dark brushstroke OCR callouts into dark prose
  // (including an aligned shorter closing dark line), while keeping narrow dark badges standalone labels.
  if (darkLines.length >= 2) {
    darkLines.sort((a, b) => (a.y0 - b.y0) || (a.x0 - b.x0));
    const darkStacks = [];
    for (const d of darkLines) {
      let hit = null;
      for (let i = darkStacks.length - 1; i >= 0; i--) {
        const st = darkStacks[i];
        const last = st.at(-1);
        const refH = Math.max(d.h, last.h);
        const minH = Math.min(d.h, last.h);
        const gap = d.y0 - last.y1;
        if (gap < -refH * 0.35 || gap > refH * 0.95) continue;
        if (refH / Math.max(1, minH) > 1.35) continue;
        const leftAligned = Math.abs(d.x0 - last.x0) <= Math.max(24, refH * 2.4);
        const xOv = Math.min(d.x1, last.x1) - Math.max(d.x0, last.x0);
        const minW = Math.min(d.x1 - d.x0, last.x1 - last.x0);
        if (leftAligned && xOv > minW * 0.5) {
          hit = st;
          break;
        }
      }
      if (hit) hit.push(d);
      else darkStacks.push([d]);
    }
    for (const st of darkStacks) {
      if (st.length < 2) continue;
      const wideCount = st.filter((d) => (d.x1 - d.x0) > pageW * 0.45).length;
      if (wideCount >= 2 || (wideCount >= 1 && !st.every((d) => isShortHeading(d.text)))) {
        for (const d of st) d.standalone = false;
      }
    }
  }

  for (const r of rows) {
    r.chunks.sort((a, b) => (a.x0 - b.x0) || (a.x1 - b.x1) || a.text.localeCompare(b.text));
    r.candGaps = [];
    for (let i = 1; i < r.chunks.length; i++) {
      const prev = r.chunks[i - 1];
      const cur = r.chunks[i];
      const refH = Math.max(prev.h, cur.h);
      const gap = cur.x0 - prev.x1;
      if (gap > Math.max(refH * 1.08, 8)) {
        r.candGaps.push({ idx: i, x0: prev.x1, x1: cur.x0, w: gap });
      }
    }
  }

  const hasAlignedOcrGutter = (ri, r, gapX0, gapX1, refH) => {
    const minOv = Math.max(refH * 0.4, 4);
    let aligned = 0;
    let bandMinY = r.cy;
    let bandMaxY = r.cy;
    let chanX0 = gapX0;
    let chanX1 = gapX1;
    for (let oj = 0; oj < rows.length; oj++) {
      if (oj === ri) continue;
      const other = rows[oj];
      if (!other.candGaps.length) continue;
      const maxH = Math.max(r.medH, other.medH);
      const minH = Math.min(r.medH, other.medH);
      if (Math.abs(other.cy - r.cy) > maxH * 7) continue;
      if (maxH / Math.max(1, minH) > 1.35) continue;
      const match = other.candGaps.find((og) => Math.min(gapX1, og.x1) - Math.max(gapX0, og.x0) >= minOv);
      if (match) {
        aligned++;
        if (other.cy < bandMinY) bandMinY = other.cy;
        if (other.cy > bandMaxY) bandMaxY = other.cy;
        chanX0 = Math.max(chanX0, match.x0);
        chanX1 = Math.min(chanX1, match.x1);
      }
    }
    if (aligned < 1) return false;
    const cutX = chanX1 > chanX0 ? (chanX0 + chanX1) / 2 : (gapX0 + gapX1) / 2;
    for (let oj = 0; oj < rows.length; oj++) {
      if (oj === ri) continue;
      const other = rows[oj];
      if (other.cy <= bandMinY + 1 || other.cy >= bandMaxY - 1) continue;
      const maxH = Math.max(r.medH, other.medH);
      const minH = Math.min(r.medH, other.medH);
      if (maxH / Math.max(1, minH) > 1.35) continue;
      for (const ch of other.chunks) {
        if (ch.x0 < cutX - 0.5 && ch.x1 > cutX + 0.5) return false;
      }
    }
    return true;
  };

  const hasAlignedCrossingSpan = (ri, r, gapX0, gapX1, spanX0, spanX1, refH) => {
    for (let oj = 0; oj < rows.length; oj++) {
      if (oj === ri) continue;
      const other = rows[oj];
      const maxH = Math.max(r.medH, other.medH);
      const minH = Math.min(r.medH, other.medH);
      if (Math.abs(other.cy - r.cy) > maxH * 4.2) continue;
      if (maxH / Math.max(1, minH) > 1.35) continue;
      const tol = Math.max(12, maxH * 1.8);
      for (const ch of other.chunks) {
        if (ch.x0 < gapX0 - 1 && ch.x1 > gapX1 + 1) {
          if (Math.abs(ch.x0 - spanX0) <= tol && Math.abs(ch.x1 - spanX1) <= tol) {
            if (other.cy < r.cy && /[?:]\s*$/.test(ch.text) && (gapX1 - gapX0) > refH * 1.6) continue;
            return true;
          }
        }
      }
    }
    return false;
  };

  const lines = [...darkLines];
  for (let ri = 0; ri < rows.length; ri++) {
    const r = rows[ri];
    // Partition into coarse runs bounded by hardGap so justified-column span bounds stay column-local.
    const runs = [[r.chunks[0]]];
    for (let i = 1; i < r.chunks.length; i++) {
      const prev = r.chunks[i - 1];
      const cur = r.chunks[i];
      const refH = Math.max(prev.h, cur.h);
      const gap = cur.x0 - prev.x1;
      const hardGap = Math.max(refH * 2.35, 24);
      if (gap >= -refH * 0.35 && gap <= hardGap) runs.at(-1).push(cur);
      else runs.push([cur]);
    }
    const groups = [];
    for (const run of runs) {
      const spanX0 = run[0].x0;
      const spanX1 = Math.max(...run.map((c) => c.x1));
      const runGroups = [[run[0]]];
      for (let i = 1; i < run.length; i++) {
        const cur = run[i];
        const grp = runGroups.at(-1);
        const prev = grp.at(-1);
        const refH = Math.max(prev.h, cur.h);
        const gap = cur.x0 - prev.x1;
        const safeGap = Math.max(refH * 1.08, 8);
        let join = gap >= -refH * 0.35 && gap <= safeGap;
        if (
          !join &&
          gap > safeGap &&
          !OCR_CHOICE_START_RE.test(cur.text) &&
          !hasAlignedOcrGutter(ri, r, prev.x1, cur.x0, refH)
        ) {
          const crossingOk = hasAlignedCrossingSpan(ri, r, prev.x1, cur.x0, spanX0, spanX1, refH);
          const startsLower = /^\p{Ll}/u.test(cur.text);
          const shortWord = !/\s/.test(cur.text) && cur.text.length <= 4 && /^\p{L}/u.test(cur.text);
          const contOk = gap <= Math.max(refH * 1.55, 14) && !SENTENCE_END_RE.test(prev.text) && (startsLower || shortWord);
          if (crossingOk || contOk) join = true;
        }
        if (join) grp.push(cur);
        else runGroups.push([cur]);
      }
      groups.push(...runGroups);
    }
    for (const grp of groups) {
      let line;
      if (grp.length === 1) {
        const c = grp[0];
        const w = Math.max(4, c.x1 - c.x0);
        const standalone = isShortHeading(c.text) && (w < pageW * 0.48 || c.h >= 22);
        line = { text: c.text, x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, h: c.h, by: (c.y0 + c.y1) / 2, dark: false, standalone };
      } else {
        const text = grp.map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
        const x0 = Math.min(...grp.map((c) => c.x0));
        const x1 = Math.max(...grp.map((c) => c.x1));
        const h = Math.max(4, median(grp.map((c) => c.h), r.medH));
        const midY = median(grp.map((c) => c.cy), r.cy);
        const y0 = midY - h / 2;
        const y1 = midY + h / 2;
        const w = Math.max(4, x1 - x0);
        const standalone = isShortHeading(text) && (w < pageW * 0.48 || h >= 22);
        line = { text, x0, y0, x1, y1, h, by: midY, dark: false, standalone };
      }
      if (isNoiseText(line.text)) continue;
      if (isEdgeScannerUrlLine(line, pageH, 1, 18)) continue;
      lines.push(line);
    }
  }

  const vertCols = groupVerticalSpansToColumns(vertSpans);
  detectTableBands(lines, { source: 'ocr' });

  if (preserveTechnical) {
    for (const l of lines) {
      if (l.dark || l.tableId != null) continue;
      const tk = classifyTechnicalLine(l);
      if (tk) {
        l.techKind = tk;
        l.standalone = false;
      }
    }
  }

  return finalizePageLayout(lines, vertCols, pageW, pageH, {
    source: 'ocr',
    maxGapFactor: 1.15,
    skew: skewRad ? { rad: skewRad, cx, cy, sx, sy } : null,
  });
}
