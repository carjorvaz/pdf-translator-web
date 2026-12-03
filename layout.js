import {
  isRtlText,
  hasNonAscii,
  CJK_CHAR_RE,
  CJK_START_RE,
  CJK_SINGLE_RE,
} from './prompt.js';

const MAX_MONO_PROMOTE_ITERS = 128;
const MAX_READING_ORDER_DEPTH = 8;
const MAX_LAYOUT_REGIONS = 2048;
const MAX_PICTURE_PAGE_AREA_RATIO = 0.75;
const PICTURE_EXEMPT_AREA_RATIO = 0.60;
const PICTURE_EXEMPT_MIN_SCORE = 0.45;
const NESTED_PROSE_IOA_THRESHOLD = 0.85;

const LAYOUT_REGION_LABELS = Object.freeze([
  'Caption',
  'Footnote',
  'Formula',
  'List-item',
  'Page-footer',
  'Page-header',
  'Picture',
  'Section-header',
  'Table',
  'Text',
  'Title',
  'Document Index',
  'Code',
  'Checkbox-Selected',
  'Checkbox-Unselected',
  'Form',
  'Key-Value Region',
]);

const LAYOUT_REGION_LABEL_MAP = new Map();
for (const lbl of LAYOUT_REGION_LABELS) {
  LAYOUT_REGION_LABEL_MAP.set(lbl.toLowerCase().replace(/[\s_-]+/g, ' ').trim(), lbl);
}

const LAYOUT_CHECKBOX_LABELS = new Set(['Checkbox-Selected', 'Checkbox-Unselected']);
const LAYOUT_PROSE_LABELS = new Set([
  'Title',
  'Section-header',
  'Text',
  'List-item',
  'Footnote',
  'Caption',
  'Page-header',
  'Page-footer',
  'Document Index',
  'Form',
  'Key-Value Region',
]);
const LAYOUT_SPECIAL_LABELS = new Set([
  'Picture',
  'Formula',
  'Code',
  'Table',
  'Checkbox-Selected',
  'Checkbox-Unselected',
]);

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] layout: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

function cmpCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function assertValidBlocks(blocks, pageW, pageH) {
  invariant(Array.isArray(blocks), 'emitted blocks must be an array');
  for (const b of blocks) {
    invariant(b && typeof b === 'object', 'emitted block must be an object');
    invariant(b.box && typeof b.box === 'object', 'emitted block missing box');
    const { x, y, w, h } = b.box;
    invariant(
      Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h),
      'emitted block box must have finite x, y, w, h'
    );
    invariant(
      w >= 0 && h >= 0 && x >= -1e-6 && y >= -1e-6 && x + w <= pageW + 1e-4 && y + h <= pageH + 1e-4,
      'emitted block box out of valid page bounds'
    );
    invariant(
      Number.isFinite(b.size) && b.size > 0 &&
      Number.isFinite(b.lineHeight) && b.lineHeight > 0 &&
      Number.isFinite(b.pitch) && b.pitch > 0 &&
      Number.isFinite(b.indent) && b.indent >= 0,
      'emitted block typography fields must be valid finite numbers'
    );
  }
}

const URL_ONLY_RE = /^(?:https?:\/\/|www\.)\S+$/i;
const URL_ANY_RE = /(?:https?:\/\/|www\.)\S+/i;
const SENTENCE_END_RE = /[.!?»"')\]…]$/;
const ZERO_GAP_SENT_END_RE = /(?:[.!?…。！？][»"'”’」』)\]]*|[»"'”’」』])$/;
const ZERO_GAP_SEMI_END_RE = /;$/;
const HARD_ABBREV_END_RE = /(?:\b(?:M|Mme|Mlle|Dr|Pr|Mr|Mrs|Ms|St)\.$|\b(?:cf|vs|e\.g|i\.e)\.$)/;
const SOFT_ABBREV_END_RE = /\b(?:M|Mme|Mlle|Dr|Pr|Mr|Mrs|Ms|St|Jr|Sr|Fig|Tab|Eq|Ref|Ch|Vol|No|Nr|cf|vs|etc|al|e\.g|i\.e|p|pp)\.$/i;
const NEW_PARA_START_RE = /^(?:[\p{Lu}\p{Nd}«"“‘'(•▪▸\-–—]|[a-z]{1,2}[.)]\s)/u;

const CJK_PUNCT_RE = /[\u3000-\u303F\uFE10-\uFE1F\uFE30-\uFE4F\uFF01-\uFF65「」『』（）【】《》〈〉、。・ー〜…‥]/gu;
const CJK_PUNCT_ONLY_RE = /^[\u3000-\u303F\uFE10-\uFE1F\uFE30-\uFE4F\uFF01-\uFF65「」『』（）【】《》〈〉、。・ー〜…‥]+$/u;
const DEHYPHEN_WORD_RE = /^[("'«“‘\[{¿¡]*(?:\p{L}+['’\-\u2010])*\p{L}{2,}[-\u00AD\u2010]$/u;
const GUTTER_PUNCT_RE = /^[|\\/_·•\-–—.,:;~`'"]+$/;
const OCR_INLINE_TOKEN_RE = /^[\p{L}\p{Nd}]+(?:['’][\p{L}\p{Nd}]*)?[.,;:!?»"')\]…]?$/u;
const OCR_CHOICE_START_RE = /^(?:[a-zA-Z0-9]{1,2}[.)]|[-–—•▪▸])\s+/;

const UNI_MATH_OPS_RE = /[\u2200-\u22FF\u2190-\u21FF\u27C0-\u27EF\u2980-\u2AFF\u{1D400}-\u{1D7FF}±×÷¬]/gu;
const UNI_MATH_OPS_TEST_RE = /[\u2200-\u22FF\u2190-\u21FF\u27C0-\u27EF\u2980-\u2AFF\u{1D400}-\u{1D7FF}±×÷¬]/u;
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
const CODE_SYNTAX_OP_RE = /(?:===|!==|==|!=|=>|->|::|\+=|-=|\*=|>>>|<<|>>|&&|\|\|)/;
const CODE_SYNTAX_BRACKET_RE = /\[[^\]\n]+\]/;
const CODE_SYNTAX_CALL_RE = /\b[A-Za-z_][A-Za-z0-9_]*\([^)\n]*\)/;
const CODE_SYNTAX_DOT_RE = /\b[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*\b/;
const CODE_SYNTAX_SNAKE_RE = /\b[a-z]+_[a-z0-9_]+\b/;
const CODE_SYNTAX_CAMEL_RE = /\b[a-z]+[A-Z][A-Za-z0-9]*\b/;
const CODE_SYNTAX_HEX_RE = /\b0x[0-9a-fA-F]+\b/;
const CODE_ASSIGN_RE = /(?:^|[^\w])=[^\w=]|[^\w=]=(?:[^\w=]|$)/;
const CODE_COLON_END_RE = /:\s*$/;
const CODE_SEMI_END_RE = /;\s*$/;
const CODE_STRONG_DELIM_RE = /[{}]|=>|->|===|!==|;\s*$|#include\b|^\s*def\s+[A-Za-z_]\w*\s*\([^)]*\)\s*:/;
const CODE_STRONG_NONDEF_RE = /[{}]|=>|->|;\s*$|#include\b/;
const CODE_CLI_RE = /(?:^\s*(?:pip|npm|npx|yarn|pnpm|cargo|git|curl|python3?|node|docker|kubectl|make|cmake)\s+\S|\s--[a-z][a-z0-9-]+|"[A-Za-z0-9_-]+"\s*:\s*[\[{"\d])/i;

const LETTER_G_RE = /\p{L}/gu;
const LETTER_2_RE = /\p{L}{2,}/u;
const DIGIT_G_RE = /\p{Nd}/gu;
const LOWER_START_RE = /^\p{Ll}/u;
const PROSE_WORD_RE = /\p{L}{4,}/gu;
const GREEK_ONLY_RE = /^\p{Script=Greek}+$/u;
const GREEK_LONG_RE = /\p{Script=Greek}{3,}/gu;
const GREEK_TOK_RE = /\p{Script=Greek}+/gu;
const NOISE_EQ_CODE_RE = /(?:=>|->|===|!==|\b[A-Za-z_]\w*\(|\b[A-Za-z]_[A-Za-z0-9])/;
const NOISE_BIG_O_RE = /^[OΩΘ]\([^)\n]+\)$/;
const DOTS_RE = /\.{2,}/;
const TITLE_WORD_RE = /\b\p{Lu}\p{Ll}+\b/u;
const ASCII_TITLE_WORD_RE = /\b[A-Z][a-z]+\b/;
const NON_LETTER_G_RE = /[^\p{L}]/gu;
const UPPER_G_RE = /\p{Lu}/gu;
const FONT_SUBSET_PREFIX_RE = /^[A-Z]{6}\+/;
const FONT_BOLD_NAME_RE = /(?:bold|black|heavy|demi|semibold|extrabold|medium|(?:^|[-_\s])medi(?:$|[-_\s0-9])|cmbx|cmbsy|lmbx)/i;
const FONT_BOLD_FAM_RE = /bold|black|heavy|demi|semibold|extrabold|medium/;
const FONT_ITALIC_NAME_RE = /(?:italic|oblique|slanted|ital(?:$|[-_\s0-9])|cmti|cmsl|lmti)/i;
const FONT_ITALIC_FAM_RE = /italic|oblique|slanted/;
const MATH_FN_CALL_RE = /\b[A-Za-z][A-Za-z0-9_]*\s*\([^)\n]{1,64}\)/g;
const MATH_WHERE_RE = /^\s*where\s+[A-Za-z_][A-Za-z0-9_]{0,14}\s*[=≈≡]\s*/i;
const QUESTION_EXCL_END_RE = /[?!]\s*$/;
const TERM_PUNCT_END_RE = /[.!?]\s*$/;
const WS_RUN_RE = /\s+/g;

const L1_LETTER = 1;
const L1_UPPER = 2;
const L1_LOWER = 4;
const L1_DIGIT = 8;
const L1_SPACE = 16;
const L1_UNIMATH = 32;
const LATIN1_FLAGS = new Uint8Array(256);
for (let c = 0; c < 256; c++) {
  const ch = String.fromCharCode(c);
  let f = 0;
  if (/^\p{L}$/u.test(ch)) f |= L1_LETTER;
  if (/^\p{Lu}$/u.test(ch)) f |= L1_UPPER;
  if (/^\p{Ll}$/u.test(ch)) f |= L1_LOWER;
  if (c >= 48 && c <= 57) f |= L1_DIGIT;
  if (/^\s$/.test(ch)) f |= L1_SPACE;
  if (c === 172 || c === 177 || c === 215 || c === 247) f |= L1_UNIMATH;
  LATIN1_FLAGS[c] = f;
}

const CF_EQ = 1 << 0;
const CF_GT = 1 << 1;
const CF_LT = 1 << 2;
const CF_COLON = 1 << 3;
const CF_AMP = 1 << 4;
const CF_PIPE = 1 << 5;
const CF_BRACE = 1 << 6;
const CF_LBRACK = 1 << 7;
const CF_RBRACK = 1 << 8;
const CF_LPAREN = 1 << 9;
const CF_RPAREN = 1 << 10;
const CF_UNDER = 1 << 11;
const CF_QUOTE = 1 << 12;
const CF_HASH = 1 << 13;
const CF_BSLASH = 1 << 14;
const CF_CARET = 1 << 15;
const CF_UPPER = 1 << 16;
const CF_SPACE = 1 << 17;
const CF_PAIR = 1 << 18;
const CF_OP_ANY = CF_EQ | CF_GT | CF_LT | CF_COLON | CF_AMP | CF_PIPE;
const CF_MATH_ANY = CF_EQ | CF_LT | CF_GT | CF_CARET | CF_UNDER | CF_BSLASH | CF_PIPE;
const ASCII_CODE_FLAGS = new Uint32Array(128);
ASCII_CODE_FLAGS[61] = CF_EQ;
ASCII_CODE_FLAGS[62] = CF_GT;
ASCII_CODE_FLAGS[60] = CF_LT;
ASCII_CODE_FLAGS[58] = CF_COLON;
ASCII_CODE_FLAGS[38] = CF_AMP;
ASCII_CODE_FLAGS[124] = CF_PIPE;
ASCII_CODE_FLAGS[123] = CF_BRACE;
ASCII_CODE_FLAGS[125] = CF_BRACE;
ASCII_CODE_FLAGS[91] = CF_LBRACK;
ASCII_CODE_FLAGS[93] = CF_RBRACK;
ASCII_CODE_FLAGS[40] = CF_LPAREN;
ASCII_CODE_FLAGS[41] = CF_RPAREN;
ASCII_CODE_FLAGS[95] = CF_UNDER;
ASCII_CODE_FLAGS[34] = CF_QUOTE;
ASCII_CODE_FLAGS[35] = CF_HASH;
ASCII_CODE_FLAGS[92] = CF_BSLASH;
ASCII_CODE_FLAGS[94] = CF_CARET;
ASCII_CODE_FLAGS[46] = CF_PAIR;
ASCII_CODE_FLAGS[45] = CF_PAIR;
ASCII_CODE_FLAGS[120] = CF_PAIR;
ASCII_CODE_FLAGS[32] = CF_SPACE;
for (let c = 9; c <= 13; c++) ASCII_CODE_FLAGS[c] = CF_SPACE;
for (let c = 65; c <= 90; c++) ASCII_CODE_FLAGS[c] = CF_UPPER | CF_PAIR;

function startsWithLower(s) {
  if (!s) return false;
  const c = s.charCodeAt(0);
  if (c <= 0xff) return (LATIN1_FLAGS[c] & L1_LOWER) !== 0;
  return LOWER_START_RE.test(s);
}

function countLetters(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0xff) return (s.match(LETTER_G_RE) || []).length;
    if ((LATIN1_FLAGS[c] & L1_LETTER) !== 0) n++;
  }
  return n;
}

function countNonSpace(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c > 0xff) return s.replace(WS_RUN_RE, '').length;
    if ((LATIN1_FLAGS[c] & L1_SPACE) === 0) n++;
  }
  return n;
}

function collapseSpaces(str) {
  const t = str.trim();
  const len = t.length;
  let prevSpace = false;
  for (let i = 0; i < len; i++) {
    const c = t.charCodeAt(i);
    if (c === 32) {
      if (prevSpace) return t.replace(WS_RUN_RE, ' ');
      prevSpace = true;
    } else if (c < 32 || c > 0x7f) {
      if ((c >= 9 && c <= 13) || c > 0x7f) return t.replace(WS_RUN_RE, ' ');
      prevSpace = false;
    } else {
      prevSpace = false;
    }
  }
  return t;
}

export function isCjkVerticalText(text) {
  const raw = String(text || '');
  if (!raw || !hasNonAscii(raw)) return false;
  const s = raw.replace(WS_RUN_RE, '');
  if (!s) return false;
  const total = [...s].length;
  if (total === 0) return false;
  const cjkLetters = (s.match(CJK_CHAR_RE) || []).length;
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
  const len = t.length;
  if (!len) return true;
  const c0 = t.charCodeAt(0);
  if ((c0 === 104 || c0 === 72 || c0 === 119 || c0 === 87) && URL_ONLY_RE.test(t)) return true;

  let latin1 = true;
  let letters = 0;
  let digits = 0;
  let nonSpace = 0;
  let letterRun = 0;
  let hasTwoLetters = false;
  let hasEq = false;
  let hasUniMath = false;
  for (let i = 0; i < len; i++) {
    const c = t.charCodeAt(i);
    if (c > 0xff) { latin1 = false; break; }
    const f = LATIN1_FLAGS[c];
    if ((f & L1_SPACE) !== 0) {
      letterRun = 0;
    } else {
      nonSpace++;
      if ((f & L1_LETTER) !== 0) {
        letters++;
        letterRun++;
        if (letterRun === 2) hasTwoLetters = true;
      } else {
        letterRun = 0;
        if ((f & L1_DIGIT) !== 0) digits++;
        else if (c === 61) hasEq = true;
        else if ((f & L1_UNIMATH) !== 0) hasUniMath = true;
      }
    }
  }

  if (latin1) {
    if (nonSpace === 0) return true;
    if (letters < 2) return true;
    if (letters / nonSpace >= 0.45) return false;
    if (hasTwoLetters && (letters + digits) / nonSpace >= 0.75) return false;
    if (hasUniMath) return false;
    if (letters >= 4 && hasEq && NOISE_EQ_CODE_RE.test(t)) return false;
    if (letters >= 3 && c0 === 79 && NOISE_BIG_O_RE.test(t)) return false;
    return true;
  }

  const uLetters = (t.match(LETTER_G_RE) || []).length;
  const uNonSpace = t.replace(WS_RUN_RE, '').length;
  if (uNonSpace === 0) return true;
  if (uLetters === 1 && CJK_SINGLE_RE.test(t)) return false;
  if (uLetters < 2) return true;
  if (uLetters / uNonSpace >= 0.45) return false;
  if (LETTER_2_RE.test(t)) {
    const uDigits = (t.match(DIGIT_G_RE) || []).length;
    if ((uLetters + uDigits) / uNonSpace >= 0.75) return false;
  }
  if (UNI_MATH_OPS_TEST_RE.test(t)) return false;
  if (uLetters >= 4 && t.includes('=') && NOISE_EQ_CODE_RE.test(t)) return false;
  if (uLetters >= 3 && NOISE_BIG_O_RE.test(t)) return false;
  return true;
}

export function dehyphenate(lines) {
  let out = '';
  for (const raw of lines) {
    const line = String(raw || '').trim();
    if (!line) continue;
    if (!out) { out = line; continue; }
    const lastCode = out.charCodeAt(out.length - 1);
    if (
      (lastCode === 45 || lastCode === 0xAD || lastCode === 0x2010) &&
      startsWithLower(line)
    ) {
      let sp = out.length - 1;
      while (sp > 0) {
        const c = out.charCodeAt(sp - 1);
        if (c === 32 || (c >= 9 && c <= 13) || (c > 0x7f && /\s/.test(out[sp - 1]))) break;
        sp--;
      }
      if (DEHYPHEN_WORD_RE.test(out.slice(sp))) {
        out = out.slice(0, -1) + line;
        continue;
      }
    }
    out = out + ' ' + line;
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

const MEDIAN_SCRATCH = new Float64Array(64);

function median(nums, fallback = 10) {
  const n = nums.length;
  if (!n) return fallback;
  if (n === 1) return nums[0];
  if (n === 2) return (nums[0] + nums[1]) * 0.5;
  if (n === 3) {
    const a = nums[0], b = nums[1], c = nums[2];
    if (a <= b) return b <= c ? b : (a <= c ? c : a);
    return a <= c ? a : (b <= c ? c : b);
  }
  if (n <= 16) {
    for (let i = 0; i < n; i++) {
      const key = nums[i];
      let j = i - 1;
      for (; j >= 0 && MEDIAN_SCRATCH[j] > key; j--) MEDIAN_SCRATCH[j + 1] = MEDIAN_SCRATCH[j];
      MEDIAN_SCRATCH[j + 1] = key;
    }
    const mid = n >> 1;
    return (n & 1) ? MEDIAN_SCRATCH[mid] : (MEDIAN_SCRATCH[mid - 1] + MEDIAN_SCRATCH[mid]) * 0.5;
  }
  const buf = n <= MEDIAN_SCRATCH.length ? MEDIAN_SCRATCH.subarray(0, n) : new Float64Array(n);
  for (let i = 0; i < n; i++) buf[i] = nums[i];
  buf.sort();
  const mid = n >> 1;
  return (n & 1) ? buf[mid] : (buf[mid - 1] + buf[mid]) * 0.5;
}

function insertSortedNum(sorted, val) {
  let lo = 0;
  let hi = sorted.length;
  for (let it = 0; it < 32 && lo < hi; it++) {
    const mid = (lo + hi) >>> 1;
    if (sorted[mid] < val) lo = mid + 1;
    else hi = mid;
  }
  sorted.splice(lo, 0, val);
}

function medianOfSorted(sorted, fallback = 10) {
  const n = sorted.length;
  if (!n) return fallback;
  const mid = n >> 1;
  return (n & 1) ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) * 0.5;
}

function weightedMedian(pairs, fallback = 10) {
  const n = pairs.length;
  if (!n) return fallback;
  if (n === 1) return pairs[0].v;
  const sorted = [...pairs].sort((a, b) => a.v - b.v);
  let totalW = 0;
  for (let i = 0; i < n; i++) totalW += sorted[i].w;
  const half = totalW / 2;
  let acc = 0;
  for (let i = 0; i < n; i++) {
    acc += sorted[i].w;
    if (acc >= half) return sorted[i].v;
  }
  return sorted[n - 1].v;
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
  const n = lines.length;
  if (n < 2) return 'left';
  let minL = Infinity, maxL = -Infinity;
  let minR = Infinity, maxR = -Infinity;
  let minC = Infinity, maxC = -Infinity;
  const hs = new Array(n);
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    const lx = l.dropCapLeft ?? l.x0;
    const rx = l.x1;
    const cx = (lx + rx) * 0.5;
    if (lx < minL) minL = lx;
    if (lx > maxL) maxL = lx;
    if (rx < minR) minR = rx;
    if (rx > maxR) maxR = rx;
    if (cx < minC) minC = cx;
    if (cx > maxC) maxC = cx;
    hs[i] = l.h;
  }
  const h = median(hs);
  const blockW = maxR - minL;
  const cSpread = maxC - minC;
  const lSpread = maxL - minL;
  const rSpread = maxR - minR;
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
  if (n >= 3 && blockW >= pageW * 0.3) {
    const l0 = lines[0].dropCapLeft ?? lines[0].x0;
    const l1 = lines[1].dropCapLeft ?? lines[1].x0;
    const firstIndented = l0 - l1 > h * 0.7;
    const bodyStart = firstIndented ? 1 : 0;
    if (n - 1 - bodyStart >= 2) {
      let bMinL = Infinity, bMaxL = -Infinity;
      let bMinR = Infinity, bMaxR = -Infinity;
      for (let i = bodyStart; i < n - 1; i++) {
        const l = lines[i];
        const lx = l.dropCapLeft ?? l.x0;
        const rx = l.x1;
        if (lx < bMinL) bMinL = lx;
        if (lx > bMaxL) bMaxL = lx;
        if (rx < bMinR) bMinR = rx;
        if (rx > bMaxR) bMaxR = rx;
      }
      if ((bMaxL - bMinL) <= Math.max(8, blockW * 0.05) && (bMaxR - bMinR) <= Math.max(10, blockW * 0.06)) {
        return 'justify';
      }
    }
  }
  return 'left';
}

function inferIndent(lines, align, fontSize) {
  if (lines.length < 2 || (align !== 'left' && align !== 'justify')) return 0;
  if (lines[0].dropCapGroup != null) return 0;
  const n = lines.length - 1;
  const xs = new Array(n);
  for (let i = 0; i < n; i++) xs[i] = lines[i + 1].x0;
  const bodyLeft = median(xs, lines[0].x0);
  const diff = lines[0].x0 - bodyLeft;
  if (diff >= fontSize * 0.7 && diff <= fontSize * 3.5) return Math.round(diff * 10) / 10;
  return 0;
}

export function measureTypography(lines, source) {
  const n = lines.length;
  const hs = new Array(n);
  for (let i = 0; i < n; i++) hs[i] = lines[i].h;
  const rawH = median(hs, 11);
  const pitches = [];
  for (let i = 1; i < n; i++) {
    const cy0 = (lines[i - 1].y0 + lines[i - 1].y1) * 0.5;
    const cy1 = (lines[i].y0 + lines[i].y1) * 0.5;
    const dy = cy1 - cy0;
    if (dy >= rawH * 0.75 && dy <= rawH * 1.75) pitches.push(dy);
  }
  const hasPitch = pitches.length > 0;
  const pitch = hasPitch ? median(pitches, rawH * 1.25) : null;

  let fontSize;
  if (source === 'pdf') {
    fontSize = rawH;
  } else if (hasPitch) {
    const lo = Math.min(pitch * 0.82, rawH * 0.96);
    const hi = Math.min(pitch * 0.90, rawH * 1.08);
    fontSize = clamp(rawH * 0.88, lo, Math.max(lo, hi));
  } else {
    fontSize = rawH * 0.84;
  }
  fontSize = Math.round(clamp(fontSize, 6, 48) * 100) / 100;
  const lineHeight = hasPitch ? Math.round(clamp(pitch / fontSize, 1.12, 1.38) * 100) / 100 : 1.24;
  return {
    fontSize,
    lineHeight,
    pitch: hasPitch ? Math.round(pitch * 100) / 100 : Math.round(fontSize * lineHeight * 100) / 100,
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
    nextTierId = clusterTierPool(regularPdfPool, nextTierId, true, { maxRatio: 1.07, maxRelDist: 0.06 });
    nextTierId = clusterTierPool(regularOcrPool, nextTierId, true, { maxRatio: 1.28, maxRelDist: 0.22 });
    nextTierId = clusterTierPool(tablePdfPool, nextTierId, true, { maxRatio: 1.07, maxRelDist: 0.06 });
    nextTierId = clusterTierPool(tableOcrPool, nextTierId, true, { maxRatio: 1.28, maxRelDist: 0.22 });
    nextTierId = clusterTierPool(marginaliaPool, nextTierId, true);
    nextTierId = clusterTierPool(verticalPool, nextTierId, true);
    clusterTierPool(preservePool, nextTierId, true);
  }

  const ocrLabels = list.filter((b) => b.kind === 'label' && b.source === 'ocr');
  if (ocrLabels.length >= 2) {
    clusterTierPool(ocrLabels, 0, false);
  }
  return blocks;
}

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
    slack.set(b.id, gapBelow > 5 ? Math.round(Math.max(0, Math.min(gapBelow - 4, maxBreath)) * 100) / 100 : 0);
  }
  return slack;
}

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
        b.bold = r >= Math.max(0.45, bodyInk * 1.38);
      }
    }
  }
  return blocks;
}

function isShortHeading(text) {
  const t = text.trim();
  const len = t.length;
  if (len > 36) return false;
  let ascii = true;
  let letters = 0;
  let upper = 0;
  let prev = 0;
  for (let i = 0; i < len; i++) {
    const c = t.charCodeAt(i);
    if (c > 0x7f) { ascii = false; break; }
    if (c === 46 && prev === 46) return false;
    if (c >= 65 && c <= 90) {
      letters++;
      upper++;
    } else if (c >= 97 && c <= 122) {
      letters++;
    }
    prev = c;
  }
  if (ascii) {
    if (letters < 2 || upper / letters <= 0.78) return false;
    return !ASCII_TITLE_WORD_RE.test(t);
  }
  if (DOTS_RE.test(t) || TITLE_WORD_RE.test(t)) return false;
  const uLetters = t.replace(NON_LETTER_G_RE, '');
  const uUpper = (t.match(UPPER_G_RE) || []).length;
  return uLetters.length >= 2 && uUpper / uLetters.length > 0.78;
}

function stripFontSubset(s) {
  return String(s || '').trim().replace(FONT_SUBSET_PREFIX_RE, '');
}

export function parseFontHints(fontName = '', style = null) {
  const nameTokens = [];
  if (typeof fontName === 'string' && fontName.trim().length > 0) {
    nameTokens.push(stripFontSubset(fontName));
  }
  if (typeof style?.fontName === 'string' && style.fontName.trim().length > 0) {
    nameTokens.push(stripFontSubset(style.fontName));
  }
  const nameCombined = nameTokens.join(' ').toLowerCase();
  const familyFallback = (typeof style?.fontFamily === 'string' ? style.fontFamily.trim() : '').toLowerCase();

  const bold = Boolean(style?.bold) ||
    FONT_BOLD_NAME_RE.test(nameCombined) ||
    FONT_BOLD_FAM_RE.test(familyFallback);
  const italic = Boolean(style?.italic) ||
    FONT_ITALIC_NAME_RE.test(nameCombined) ||
    FONT_ITALIC_FAM_RE.test(familyFallback);
  const vertical = Boolean(style?.vertical);
  const isMathFont = nameTokens.some((tok) => MATH_FONT_RE.test(tok));

  let family = 'serif';
  if (style?.isMonospace || MONO_FONT_RE.test(nameCombined) || MONO_FONT_RE.test(familyFallback)) {
    family = 'mono';
  } else if (EXPLICIT_SERIF_FONT_RE.test(nameCombined)) {
    family = 'serif';
  } else if (EXPLICIT_SANS_FONT_RE.test(nameCombined)) {
    family = 'sans';
  } else if (familyFallback.includes('sans')) {
    family = 'sans';
  } else if (familyFallback.includes('serif')) {
    family = 'serif';
  }
  return { family, bold, italic, isMathFont, vertical };
}

function countNonGreekProseWords(text) {
  const len = text.length;
  let n = 0;
  let start = -1;
  let wordAscii = true;
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c > 0xff) {
      const words = text.match(PROSE_WORD_RE);
      if (!words) return 0;
      let u = 0;
      for (const w of words) {
        if (GREEK_ONLY_RE.test(w)) continue;
        if (MATH_KEYWORDS.has(w.toLowerCase())) continue;
        u++;
      }
      return u;
    }
    if ((LATIN1_FLAGS[c] & L1_LETTER) !== 0) {
      if (start < 0) { start = i; wordAscii = true; }
      if (c > 0x7f) wordAscii = false;
    } else if (start >= 0) {
      const wLen = i - start;
      if (wLen >= 4) {
        if (!wordAscii || wLen > 9 || !MATH_KEYWORDS.has(text.slice(start, i).toLowerCase())) n++;
      }
      start = -1;
    }
  }
  if (start >= 0) {
    const wLen = len - start;
    if (wLen >= 4) {
      if (!wordAscii || wLen > 9 || !MATH_KEYWORDS.has(text.slice(start, len).toLowerCase())) n++;
    }
  }
  return n;
}

function isAsciiWordChar(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isAsciiIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isCliStartChar(c) {
  const lc = (c >= 65 && c <= 90) ? (c + 32) : c;
  return lc === 112 || lc === 110 || lc === 121 || lc === 99 || lc === 103 || lc === 100 || lc === 107 || lc === 109;
}

function countCodeSignals(text, requireStrongDelimiter = false) {
  const len = text.length;
  let flags = 0;
  let isLatin1 = true;
  let hasLatin1UniMath = false;
  let hasDotIdent = false;
  let hasCamelPair = false;
  let hasZeroX = false;
  let hasDoubleDash = false;
  let firstNonSpace = -1;
  let lastNonSpace = -1;
  let prev = -1;

  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i);
    if (c <= 0x7f) {
      const cf = ASCII_CODE_FLAGS[c];
      flags |= cf;
      if ((cf & CF_SPACE) === 0) {
        if (firstNonSpace < 0) firstNonSpace = c;
        lastNonSpace = c;
        if ((cf & CF_PAIR) !== 0) {
          if (c === 46 && i > 0 && i + 1 < len && isAsciiWordChar(prev) && isAsciiIdentStart(text.charCodeAt(i + 1))) {
            hasDotIdent = true;
          } else if (c === 45 && prev === 45) {
            hasDoubleDash = true;
          } else if (c === 120 && prev === 48) {
            hasZeroX = true;
          } else if ((cf & CF_UPPER) !== 0 && prev >= 97 && prev <= 122) {
            hasCamelPair = true;
          }
        }
      }
      prev = c;
    } else {
      if (c > 0xff) {
        isLatin1 = false;
        if (firstNonSpace < 0) firstNonSpace = c;
        lastNonSpace = c;
      } else {
        const lf = LATIN1_FLAGS[c];
        if ((lf & L1_UNIMATH) !== 0) hasLatin1UniMath = true;
        if ((lf & L1_SPACE) === 0) {
          if (firstNonSpace < 0) firstNonSpace = c;
          lastNonSpace = c;
        }
      }
      prev = c;
    }
  }

  const hasBrace = (flags & CF_BRACE) !== 0;
  const hasEq = (flags & CF_EQ) !== 0;
  const hasColon = (flags & CF_COLON) !== 0;
  const hasParens = (flags & (CF_LPAREN | CF_RPAREN)) === (CF_LPAREN | CF_RPAREN);
  const hasSemiEnd = isLatin1 ? (lastNonSpace === 59) : CODE_SEMI_END_RE.test(text);

  if (
    requireStrongDelimiter &&
    !hasBrace &&
    !hasSemiEnd &&
    (flags & (CF_EQ | CF_GT | CF_HASH)) === 0 &&
    !(hasParens && hasColon)
  ) {
    return {
      signals: 0,
      strongDelimiter: false,
      hasStartKw: false,
      hasUnambigKw: false,
      isLatin1,
      hasLatin1UniMath,
      hasEq,
      hasAsciiMathChar: (flags & CF_MATH_ANY) !== 0,
      hasParens,
    };
  }

  let syntaxCount = 0;
  if ((flags & CF_OP_ANY) !== 0 && CODE_SYNTAX_OP_RE.test(text)) syntaxCount++;
  if (hasBrace) syntaxCount++;
  if ((flags & (CF_LBRACK | CF_RBRACK)) === (CF_LBRACK | CF_RBRACK) && CODE_SYNTAX_BRACKET_RE.test(text)) syntaxCount++;
  if (hasParens && CODE_SYNTAX_CALL_RE.test(text)) syntaxCount++;
  if (hasDotIdent && CODE_SYNTAX_DOT_RE.test(text)) syntaxCount++;
  if ((flags & CF_UNDER) !== 0 && CODE_SYNTAX_SNAKE_RE.test(text)) syntaxCount++;
  if (hasCamelPair && CODE_SYNTAX_CAMEL_RE.test(text)) syntaxCount++;
  if (hasZeroX && CODE_SYNTAX_HEX_RE.test(text)) syntaxCount++;

  const hasSyntax = syntaxCount > 0;
  const hasAssign = hasEq && CODE_ASSIGN_RE.test(text);
  const hasColonEnd = isLatin1 ? (lastNonSpace === 58) : (hasColon && CODE_COLON_END_RE.test(text));
  const hasUnambigKw = CODE_UNAMBIG_KW_RE.test(text);
  const hasStartKw = ((firstNonSpace >= 97 && firstNonSpace <= 122) || !isLatin1) && CODE_START_KW_RE.test(text);

  let signals = syntaxCount;
  if (hasUnambigKw) signals += 2;
  else if (hasStartKw && (hasSyntax || hasAssign || hasColonEnd || hasSemiEnd)) signals += 2;
  else if ((hasSyntax || hasAssign || hasSemiEnd) && CODE_STRONG_KW_RE.test(text)) signals += 1;

  if (
    (hasDoubleDash || ((flags & CF_QUOTE) !== 0 && hasColon) || !isLatin1 || isCliStartChar(firstNonSpace)) &&
    CODE_CLI_RE.test(text)
  ) {
    signals += 2;
  }
  if (hasSemiEnd && (signals > 0 || hasAssign)) signals++;

  let strongDelimiter = hasBrace || hasSemiEnd;
  if (
    !strongDelimiter &&
    ((flags & (CF_EQ | CF_GT | CF_HASH)) !== 0 || (hasStartKw && hasParens && hasColon))
  ) {
    strongDelimiter = CODE_STRONG_DELIM_RE.test(text);
  }

  return {
    signals,
    strongDelimiter,
    hasStartKw,
    hasUnambigKw,
    isLatin1,
    hasLatin1UniMath,
    hasEq,
    hasAsciiMathChar: (flags & CF_MATH_ANY) !== 0,
    hasParens,
  };
}

export function classifyTechnicalLine(line) {
  const text = String(typeof line === 'string' ? line : (line?.text ?? '')).trim();
  if (!text) return null;
  const mathCharRatio = typeof line === 'object' && line ? (Number(line.mathCharRatio) || 0) : 0;
  const monoCharRatio = typeof line === 'object' && line ? (Number(line.monoCharRatio) || 0) : 0;

  const {
    signals: codeSignals,
    strongDelimiter,
    hasStartKw,
    hasUnambigKw,
    isLatin1,
    hasLatin1UniMath,
    hasEq,
    hasAsciiMathChar,
    hasParens,
  } = countCodeSignals(text, monoCharRatio < 0.70);

  let proseWordCount = -1;
  const getProseWords = () => {
    if (proseWordCount < 0) proseWordCount = countNonGreekProseWords(text);
    return proseWordCount;
  };

  if (monoCharRatio >= 0.70 && codeSignals >= 1) {
    if (codeSignals >= 2 || hasUnambigKw || hasStartKw || strongDelimiter || getProseWords() <= 3) {
      return 'code';
    }
  }
  if (
    mathCharRatio < 0.25 &&
    codeSignals >= 2 &&
    strongDelimiter &&
    getProseWords() <= 4 &&
    !QUESTION_EXCL_END_RE.test(text)
  ) {
    if (hasUnambigKw || hasStartKw || CODE_STRONG_NONDEF_RE.test(text)) {
      return 'code';
    }
  }

  let greekLongWords = 0;
  let uniMathOps = 0;
  if (!isLatin1) {
    const gl = text.match(GREEK_LONG_RE);
    if (gl) greekLongWords = gl.length;
    const um = text.match(UNI_MATH_OPS_RE);
    if (um) uniMathOps = um.length;
  } else if (hasLatin1UniMath) {
    const um = text.match(UNI_MATH_OPS_RE);
    if (um) uniMathOps = um.length;
  }
  const asciiMathOps = hasAsciiMathChar ? (text.match(ASCII_MATH_OPS_RE) || []).length : 0;

  if (greekLongWords >= 2 && uniMathOps === 0 && mathCharRatio < 0.40) {
    return null;
  }

  let isolatedGreek = 0;
  if (!isLatin1 && (uniMathOps > 0 || asciiMathOps > 0 || mathCharRatio >= 0.40)) {
    const greekTokens = text.match(GREEK_TOK_RE) || [];
    for (const g of greekTokens) {
      if ([...g].length <= 2) isolatedGreek++;
    }
  }
  const mathSymCount = uniMathOps + asciiMathOps + isolatedGreek;

  if (mathCharRatio >= 0.40 && (mathSymCount >= 1 || getProseWords() <= 2)) {
    return 'math';
  }
  if (mathSymCount >= 2 && getProseWords() <= 3) {
    const tokens = Math.max(1, text.split(WS_RUN_RE).filter(Boolean).length);
    if ((mathSymCount / tokens) >= 0.25) return 'math';
  }

  const hasMathRel = (hasEq || !isLatin1) && MATH_REL_RE.test(text);
  if (hasMathRel && getProseWords() <= 3) {
    const exprMatches = text.match(MATH_EXPR_RE) || [];
    if (exprMatches.length >= 2) return 'math';
  }

  if (hasMathRel && hasParens && !TERM_PUNCT_END_RE.test(text)) {
    const fnCalls = text.match(MATH_FN_CALL_RE) || [];
    if (fnCalls.length >= 2) {
      const residual = text.replace(MATH_FN_CALL_RE, ' ');
      if (countNonGreekProseWords(residual) <= 2) return 'math';
    }
    if (fnCalls.length >= 1 && MATH_WHERE_RE.test(text)) {
      const residual = text
        .replace(MATH_WHERE_RE, ' ')
        .replace(MATH_FN_CALL_RE, ' ');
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
  const proseWords = countNonGreekProseWords(t);
  if (proseWords <= 3) return true;
  return countCodeSignals(t).signals >= 1;
}

function promoteAdjacentMonoCodeLines(lines) {
  const monoCandidates = lines.filter((l) => (l.monoCharRatio || 0) >= 0.80);
  if (monoCandidates.length < 2) return;
  const maxIters = Math.min(monoCandidates.length, MAX_MONO_PROMOTE_ITERS);
  let changed = true;
  for (let iter = 0; changed && iter < maxIters; iter++) {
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
  const n = vals.length;
  if (!n) return fallback;
  if (n <= 2) return vals[0];
  if (n === 3) return vals[1] === vals[2] ? vals[1] : vals[0];
  const counts = new Map();
  for (let i = 0; i < n; i++) {
    const v = vals[i];
    counts.set(v, (counts.get(v) || 0) + 1);
  }
  let best = fallback, bestN = -1;
  for (const [k, c] of counts) {
    if (c > bestN) { best = k; bestN = c; }
  }
  return best;
}

const byY = (a, b) => a.y0 - b.y0 || a.x0 - b.x0;

function findBestGutter(lines, regionX0 = 0, regionW = 0) {
  const n = lines.length;
  if (n < 4) return null;
  const hs = new Float64Array(n);
  const rawCoords = new Float64Array(n * 2);
  let tableBoundsArr = null;
  let tableBoundsMap = null;
  for (let i = 0; i < n; i++) {
    const l = lines[i];
    hs[i] = l.h;
    rawCoords[i * 2] = l.x0;
    rawCoords[i * 2 + 1] = l.x1;
    if (l.tableId != null) {
      if (!tableBoundsMap) tableBoundsMap = new Map();
      const tb = tableBoundsMap.get(l.tableId);
      if (tb) {
        if (l.x0 < tb.x0) tb.x0 = l.x0;
        if (l.x1 > tb.x1) tb.x1 = l.x1;
      } else {
        tableBoundsMap.set(l.tableId, { x0: l.x0, x1: l.x1 });
      }
    }
  }
  if (tableBoundsMap) tableBoundsArr = [...tableBoundsMap.values()];

  const medH = median(hs, 10);
  const minGutter = Math.max(medH * 1.1, 8);
  const minSingletonGutter = Math.max(medH * 1.8, regionW > 0 ? regionW * 0.025 : 16);

  rawCoords.sort();
  let m = 0;
  for (let i = 0; i < rawCoords.length; i++) {
    const v = rawCoords[i];
    if (m === 0 || v !== rawCoords[m - 1]) rawCoords[m++] = v;
  }
  if (m < 2) return null;

  const byX1 = lines.slice().sort((a, b) => a.x1 - b.x1);
  const byX0 = lines.slice().sort((a, b) => a.x0 - b.x0);
  const intervals = m - 1;
  const rCountArr = new Int32Array(intervals);
  const rMinX0Arr = new Float64Array(intervals);
  const rMaxX1Arr = new Float64Array(intervals);
  const rMinYArr = new Float64Array(intervals);
  const rMaxYArr = new Float64Array(intervals);

  let rc = 0;
  let minRX0 = Infinity, maxRX1 = -Infinity;
  let rMinY = Infinity, rMaxY = -Infinity;
  for (let i = intervals - 1, rp = n - 1; i >= 0; i--) {
    const cutX = (rawCoords[i] + rawCoords[i + 1]) * 0.5;
    for (; rp >= 0 && byX0[rp].x0 >= cutX; rp--) {
      const l = byX0[rp];
      rc++;
      if (l.x0 < minRX0) minRX0 = l.x0;
      if (l.x1 > maxRX1) maxRX1 = l.x1;
      if (l.y0 < rMinY) rMinY = l.y0;
      if (l.y1 > rMaxY) rMaxY = l.y1;
    }
    rCountArr[i] = rc;
    rMinX0Arr[i] = minRX0;
    rMaxX1Arr[i] = maxRX1;
    rMinYArr[i] = rMinY;
    rMaxYArr[i] = rMaxY;
  }

  let best = null;
  let leftCount = 0;
  let minLeftX0 = Infinity, maxLeftX1 = -Infinity;
  let leftMinY = Infinity, leftMaxY = -Infinity;
  const maxSpan = n * 0.35;
  const hasRegionW = regionW > 0;
  const rW28 = 0.28 * regionW;
  const rW42 = 0.42 * regionW;
  const rW72 = 0.72 * regionW;
  const rW30 = 0.30 * regionW;
  const rW27 = 0.27 * regionW;
  const rW70 = 0.70 * regionW;

  for (let i = 0, lp = 0; i < intervals; i++) {
    const c0 = rawCoords[i];
    const c1 = rawCoords[i + 1];
    const cutX = (c0 + c1) * 0.5;
    for (; lp < n && byX1[lp].x1 <= cutX; lp++) {
      const l = byX1[lp];
      leftCount++;
      if (l.x0 < minLeftX0) minLeftX0 = l.x0;
      if (l.x1 > maxLeftX1) maxLeftX1 = l.x1;
      if (l.y0 < leftMinY) leftMinY = l.y0;
      if (l.y1 > leftMaxY) leftMaxY = l.y1;
    }
    if (c1 - c0 < 1e-6) continue;
    const rightCount = rCountArr[i];
    if (leftCount === 0 || rightCount === 0) continue;

    if (tableBoundsArr) {
      let slicesTable = false;
      for (let ti = 0; ti < tableBoundsArr.length; ti++) {
        const tb = tableBoundsArr[ti];
        if (tb.x0 < cutX && tb.x1 > cutX) { slicesTable = true; break; }
      }
      if (slicesTable) continue;
    }

    const minRightX0 = rMinX0Arr[i];
    const maxRightX1 = rMaxX1Arr[i];
    const rightMinY = rMinYArr[i];
    const rightMaxY = rMaxYArr[i];
    const spanCount = n - leftCount - rightCount;
    const gutterW = minRightX0 - maxLeftX1;
    const yOverlap = (leftMaxY < rightMaxY ? leftMaxY : rightMaxY) - (leftMinY > rightMinY ? leftMinY : rightMinY);
    if (yOverlap <= 0) continue;

    const leftW = maxLeftX1 - minLeftX0;
    const rightW = maxRightX1 - minRightX0;
    const isStandard = leftCount >= 2 && rightCount >= 2 &&
      spanCount <= maxSpan &&
      gutterW >= minGutter;

    const isLeftSingleton = hasRegionW &&
      leftCount === 1 && rightCount >= 4 && spanCount === 0 &&
      gutterW >= minSingletonGutter &&
      (maxLeftX1 - regionX0) <= rW28 &&
      rightW >= rW42;
    const isRightSingleton = hasRegionW &&
      rightCount === 1 && leftCount >= 4 && spanCount === 0 &&
      gutterW >= minSingletonGutter &&
      (minRightX0 - regionX0) >= rW72 &&
      leftW >= rW42;

    if (!isStandard && !isLeftSingleton && !isRightSingleton) continue;

    const leftIsOuterMargin = hasRegionW &&
      rightCount >= 3 &&
      (maxLeftX1 - regionX0) <= rW30 &&
      leftW <= rW27 &&
      rightW >= rW42;
    const rightIsOuterMargin = hasRegionW &&
      leftCount >= 3 &&
      (minRightX0 - regionX0) >= rW70 &&
      rightW <= rW27 &&
      leftW >= rW42;

    const balance = leftCount < rightCount ? (leftCount / rightCount) : (rightCount / leftCount);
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

function sortReadingOrder(lines, regionW, depth = 0, regionX0 = 0, precomputedGutter = undefined) {
  if (lines.length <= 1 || depth >= MAX_READING_ORDER_DEPTH) return [...lines].sort(byY);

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

  const gutter = precomputedGutter !== undefined ? precomputedGutter : findBestGutter(lines, regionX0, regionW);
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

  if (lines.length >= 6) {
    const sorted = [...lines].sort(byY);
    let minX = Infinity, maxX = -Infinity;
    for (let i = 0; i < sorted.length; i++) {
      if (sorted[i].x0 < minX) minX = sorted[i].x0;
      if (sorted[i].x1 > maxX) maxX = sorted[i].x1;
    }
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
            const bandGutter = findBestGutter(band, regionX0, regionW);
            if (bandGutter) anyMultiCol = true;
            segments.push({ band, gutter: bandGutter });
          }
          segments.push({ divider: sorted[d] });
          prev = d + 1;
        }
        if (prev < sorted.length) {
          const band = sorted.slice(prev);
          const bandGutter = findBestGutter(band, regionX0, regionW);
          if (bandGutter) anyMultiCol = true;
          segments.push({ band, gutter: bandGutter });
        }
        if (anyMultiCol) {
          const out = [];
          for (const seg of segments) {
            if (seg.divider) out.push(seg.divider);
            else out.push(...sortReadingOrder(seg.band, regionW, depth + 1, regionX0, seg.gutter));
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

function resolveBoxOverlaps(blocks, rawBoxes, pageW, pageH) {
  invariant(
    Array.isArray(blocks) && Array.isArray(rawBoxes) && blocks.length === rawBoxes.length,
    'resolveBoxOverlaps blocks/rawBoxes mismatch'
  );
  invariant(
    Number.isFinite(pageW) && pageW > 0 && Number.isFinite(pageH) && pageH > 0,
    'resolveBoxOverlaps requires positive finite page dimensions'
  );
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
  for (let i = 0; i < n; i++) {
    const b = blocks[i].box;
    invariant(
      b && Number.isFinite(b.x) && Number.isFinite(b.y) && Number.isFinite(b.w) && Number.isFinite(b.h),
      'resolveBoxOverlaps produced non-finite box coordinates'
    );
    invariant(
      b.w >= 0 && b.h >= 0 && b.x >= -1e-4 && b.y >= -1e-4 && b.x + b.w <= pageW + 1e-4 && b.y + b.h <= pageH + 1e-4,
      'resolveBoxOverlaps produced out-of-bounds box'
    );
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

function buildLineHasRowSiblingMap(ordered) {
  const map = new Map();
  const n = ordered.length;
  if (n < 2) {
    for (let i = 0; i < n; i++) map.set(ordered[i], false);
    return map;
  }
  const entries = new Array(n);
  for (let i = 0; i < n; i++) {
    const l = ordered[i];
    entries[i] = { l, cy: (l.y0 + l.y1) * 0.5, idx: i };
    map.set(l, false);
  }
  entries.sort((a, b) => (a.cy - b.cy) || (a.idx - b.idx));
  const hasSib = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const ea = entries[i];
    const a = ea.l;
    const acy = ea.cy;
    const maxDy = a.h * 0.48;
    for (let j = i + 1; j < n; j++) {
      const eb = entries[j];
      const dy = eb.cy - acy;
      if (dy > maxDy) break;
      if (hasSib[i] && hasSib[j]) continue;
      const b = eb.l;
      const minH = a.h < b.h ? a.h : b.h;
      const maxH = a.h > b.h ? a.h : b.h;
      if (maxH / (minH > 1 ? minH : 1) > 1.45) continue;
      if (dy > minH * 0.48) continue;
      if (b.x0 >= a.x1 - 1 || a.x0 >= b.x1 - 1) {
        hasSib[i] = 1;
        hasSib[j] = 1;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (hasSib[i]) map.set(entries[i].l, true);
  }
  return map;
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
    if (oLeft < firstLeft - refH * 2.2 || oLeft > firstLeft + refH * 1.2) continue;
    if (Math.abs(o.by - first.by) > refH * 12) continue;
    peers.push(o);
  }
  if (!peers.length) return null;

  const widePeers = peers.filter((o) => o.x1 > first.x1 + refH * 1.2);
  if (!widePeers.length) return null;

  const wideXs = widePeers.map((o) => o.x1).sort((a, b) => a - b);
  const colRight = wideXs[Math.min(wideXs.length - 1, Math.floor(wideXs.length * 0.85))];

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

function shouldBreakZeroGapParagraph({ b, last, cur, bx0, bx1, refH, source, regionW, centered, ordered, lineHasRowSibling }) {
  const prevText = last.text.trim();
  const curText = cur.text.trim();
  if (!prevText || !curText) return false;

  const isSemicolon = ZERO_GAP_SEMI_END_RE.test(prevText);
  const isSentenceEnd = !isSemicolon && ZERO_GAP_SENT_END_RE.test(prevText);
  if (!isSemicolon && !isSentenceEnd) return false;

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

  if (HARD_ABBREV_END_RE.test(prevText)) return false;
  if (SOFT_ABBREV_END_RE.test(prevText) && /^[\p{Ll}\p{Nd}(]/u.test(curText)) return false;

  const minColRatio = source === 'ocr' ? 7.8 : 10;
  const firstLeft = b.lines[0].dropCapLeft ?? b.lines[0].x0;
  let colRight = 0;
  let colW = 0;

  if (b.lines.length >= 2) {
    if (last.x1 >= bx1 - refH * 0.5) return false;
    colRight = cur.x1 <= bx1 + refH * 1.0 ? Math.max(bx1, cur.x1) : bx1;
    colW = colRight - bx0;
  } else {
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

function createLineCluster(l, standalone, tableMeta = null) {
  const bx0 = l.dropCapLeft ?? l.x0;
  const cluster = {
    lines: [l],
    lineSet: new Set([l]),
    heights: [l.h],
    bodyX0s: [],
    gaps: [],
    chars: l.text.length,
    standalone,
    dark: tableMeta ? false : !!l.dark,
    techKind: tableMeta ? null : (l.techKind || null),
    regionId: l.regionId ?? null,
    regionLabel: l.regionLabel ?? null,
    medH: l.h,
    medGap: null,
    bx0,
    bx1: l.x1,
    by0: l.y0,
    by1: l.y1,
  };
  if (tableMeta) {
    cluster.tableId = tableMeta.tableId;
    cluster.tableRow = tableMeta.tableRow;
    cluster.tableCol = tableMeta.tableCol;
  }
  return cluster;
}

function appendLineToCluster(b, l) {
  const prev = b.lines.at(-1);
  insertSortedNum(b.gaps, Math.max(0, l.y0 - prev.y1));
  b.lines.push(l);
  b.lineSet.add(l);
  insertSortedNum(b.heights, l.h);
  insertSortedNum(b.bodyX0s, l.x0);
  b.chars += l.text.length + 1;
  b.medH = medianOfSorted(b.heights, l.h);
  b.medGap = medianOfSorted(b.gaps, 0);
  const lx0 = l.dropCapLeft ?? l.x0;
  if (lx0 < b.bx0) b.bx0 = lx0;
  if (l.x1 > b.bx1) b.bx1 = l.x1;
  if (l.y0 < b.by0) b.by0 = l.y0;
  if (l.y1 > b.by1) b.by1 = l.y1;
}

function canAttachLineToBlock(b, l, ctx) {
  const { ordered, ySorted, maxY1, lineHasRowSibling, getBodyGapRatio, curHasSibling, source, maxGapFactor, regionW } = ctx;
  if (b.standalone || b.tableId != null) return false;
  if ((b.techKind || null) !== (l.techKind || null)) return false;
  if (Boolean(b.dark) !== Boolean(l.dark)) return false;
  if ((b.regionId ?? null) !== (l.regionId ?? null)) return false;

  const last = b.lines.at(-1);
  const first = b.lines[0];
  const sameDropCap = last.dropCapGroup != null && last.dropCapGroup === l.dropCapGroup;
  const blockMedH = b.medH;
  const refH = Math.max(l.h, blockMedH);
  const minH = Math.min(l.h, blockMedH);
  const gap = l.y0 - last.y1;
  if (gap < -refH * 0.4 || gap > refH * maxGapFactor) return false;

  const { bx0, bx1, by0, by1 } = b;
  const bW = bx1 - bx0;
  if (l.x1 < bx0 || l.x0 > bx1) return false;

  const newBx0 = Math.min(bx0, l.x0);
  const newBx1 = Math.max(bx1, l.x1);
  const newBy0 = Math.min(by0, l.y0);
  const newBy1 = Math.max(by1, l.y1);
  const ovTol = Math.min(2, refH * 0.25);
  const yLoThresh = newBy0 + ovTol - 1e-9;
  const yHiThresh = newBy1 - ovTol + 1e-9;
  let lo = 0;
  let hi = ySorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (maxY1[mid] > yLoThresh) hi = mid;
    else lo = mid + 1;
  }
  for (let k = lo; k < ySorted.length; k++) {
    const o = ySorted[k];
    if (o.y0 >= yHiThresh) break;
    if (o === l) continue;
    const oy = Math.min(newBy1, o.y1) - Math.max(newBy0, o.y0);
    if (oy <= ovTol) continue;
    const ox = Math.min(newBx1, o.x1) - Math.max(newBx0, o.x0);
    if (ox <= ovTol) continue;
    if (b.lineSet.has(o)) continue;
    if (l.dropCapGroup != null && o.dropCapGroup === l.dropCapGroup) continue;
    const preOx = Math.min(l.x1, o.x1) - Math.max(l.x0, o.x0);
    const preOy = Math.min(l.y1, o.y1) - Math.max(l.y0, o.y0);
    const bOvY = Math.min(by1, o.y1) - Math.max(by0, o.y0);
    if (preOx > ovTol && preOy > ovTol && bOvY <= ovTol && o.y0 >= l.y0) continue;
    return false;
  }

  if (curHasSibling && !lineHasRowSibling.get(last) && bW > (l.x1 - l.x0) * 1.45) return false;

  const normalGap = b.gaps.length ? b.medGap : refH * 0.25;
  const flushLeftCont = Math.abs(l.x0 - bx0) < refH * 1.2 && gap <= normalGap + 4;
  const ocrLowerCont = source === 'ocr' && flushLeftCont &&
    !SENTENCE_END_RE.test(last.text.trim()) && startsWithLower(l.text.trim());
  const maxHeightRatio = source === 'pdf'
    ? 1.18
    : ((flushLeftCont && l.h < blockMedH) ? 1.52 : (ocrLowerCont ? 1.38 : 1.30));
  if (refH / Math.max(1, minH) > maxHeightRatio) return false;

  if (sameDropCap) return true;

  if (b.techKind === 'code') {
    if (gap > Math.max(refH * 0.85, normalGap + refH * 0.55)) return false;
    return l.x0 >= bx0 - refH * 2.0 && l.x0 <= bx0 + refH * 6.5;
  }

  const firstLeft = first.dropCapLeft ?? first.x0;
  const firstCenter = (firstLeft + first.x1) / 2;
  const curCenter = (l.x0 + l.x1) / 2;
  const centered = Math.abs(curCenter - firstCenter) < Math.max(16, refH * 1.8) &&
    Math.abs(l.x0 - firstLeft) > refH * 0.8;

  if (b.lines.length === 1) {
    const estGap = getBodyGapRatio(first) * refH;
    if (gap > Math.max(refH * 0.68, estGap + refH * 0.22)) return false;
    if ((first.x1 - firstLeft) < regionW * 0.62 && gap > Math.max(refH * 0.50, estGap + refH * 0.18)) return false;
    if (SENTENCE_END_RE.test(first.text.trim()) && gap > Math.max(refH * 0.52, estGap + refH * 0.18)) return false;
    if (shouldBreakZeroGapParagraph({ b, last, cur: l, bx0, bx1, refH, source, regionW, centered, ordered, lineHasRowSibling })) return false;
  } else {
    if (gap > Math.max(refH * 0.55, normalGap + refH * 0.42)) return false;
    if (shouldBreakZeroGapParagraph({ b, last, cur: l, bx0, bx1, refH, source, regionW, centered, ordered, lineHasRowSibling })) return false;
    const bodyLeft = first.dropCapLeft != null ? first.dropCapLeft : medianOfSorted(b.bodyX0s, bx0);
    const isNewIndent = !centered && (l.x0 - bodyLeft) >= refH * 0.75 && (l.x0 - bodyLeft) <= refH * 3.8;
    if (isNewIndent && SENTENCE_END_RE.test(last.text.trim())) return false;
    if (b.chars >= 1750 && SENTENCE_END_RE.test(last.text.trim())) return false;
    if (b.chars >= 2100) return false;
  }

  const leftAligned = Math.abs(l.x0 - firstLeft) < Math.max(20, refH * 2.4) ||
    Math.abs(l.x0 - bx0) < Math.max(16, refH * 1.8);
  const indentFollow = b.lines.length === 1 && firstLeft > l.x0 && (firstLeft - l.x0) < refH * 3.8 &&
    Math.abs(l.x1 - first.x1) < Math.max(36, refH * 4.5);
  const centerAligned = Math.abs(curCenter - firstCenter) < Math.max(16, refH * 1.8);
  return leftAligned || indentFollow || centerAligned;
}

function mergeOrderedLinesIntoBlocks(ordered, { lineHasRowSibling, getBodyGapRatio, source, maxGapFactor, regionW }) {
  const blocks = [];
  const ySorted = [...ordered].sort((a, b) => a.y0 - b.y0);
  const maxY1 = new Float64Array(ySorted.length);
  let runMaxY1 = -Infinity;
  for (let i = 0; i < ySorted.length; i++) {
    if (ySorted[i].y1 > runMaxY1) runMaxY1 = ySorted[i].y1;
    maxY1[i] = runMaxY1;
  }
  const ctx = { ordered, ySorted, maxY1, lineHasRowSibling, getBodyGapRatio, curHasSibling: false, source, maxGapFactor, regionW };

  for (const l of ordered) {
    if (l.standalone) {
      blocks.push(createLineCluster(l, true));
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
        appendLineToCluster(prev, l);
      } else {
        blocks.push(createLineCluster(l, false, { tableId: l.tableId, tableRow: l.tableRow, tableCol: l.tableCol }));
      }
      continue;
    }

    ctx.curHasSibling = lineHasRowSibling.get(l);
    let target = null;
    for (let i = blocks.length - 1; i >= 0; i--) {
      if (canAttachLineToBlock(blocks[i], l, ctx)) {
        target = blocks[i];
        break;
      }
    }
    if (target) appendLineToCluster(target, l);
    else blocks.push(createLineCluster(l, false));
  }
  return blocks;
}

function makeUnrotateCenter(skew) {
  if (!skew || !skew.rad) return null;
  const cosR = Math.cos(skew.rad);
  const sinR = Math.sin(skew.rad);
  const { cx, cy, sx, sy } = skew;
  return (px, py) => {
    const dx = px / sx - cx;
    const dy = py / sy - cy;
    return [
      (cx + dx * cosR - dy * sinR) * sx,
      (cy + dx * sinR + dy * cosR) * sy,
    ];
  };
}

function materializeClusteredBlocks(blocks, pageW, pageH, { source, regionW, unrotateCenter }) {
  const out = [];
  const rawBoxes = [];
  const droppedObstacles = [];
  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    const ls = b.lines;
    const lsLen = ls.length;
    const isPreserved = b.techKind === 'math' || b.techKind === 'code';
    const lineTexts = new Array(lsLen);
    for (let i = 0; i < lsLen; i++) lineTexts[i] = ls[i].text;
    const text = isPreserved ? lineTexts.join('\n') : dehyphenate(lineTexts);
    if (isNoiseText(text)) {
      if (text && text.trim().length > 0) {
        let ox0 = Infinity, oy0 = Infinity, ox1 = -Infinity, oy1 = -Infinity;
        for (let i = 0; i < lsLen; i++) {
          const l = ls[i];
          if (l.x0 < ox0) ox0 = l.x0;
          if (l.y0 < oy0) oy0 = l.y0;
          if (l.x1 > ox1) ox1 = l.x1;
          if (l.y1 > oy1) oy1 = l.y1;
        }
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
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < lsLen; i++) {
      const l = ls[i];
      const dc = l.dropCapBox;
      const lx0 = dc ? (l.x0 < dc.x0 ? l.x0 : dc.x0) : l.x0;
      const ly0 = dc ? (l.y0 < dc.y0 ? l.y0 : dc.y0) : l.y0;
      const lx1 = dc ? (l.x1 > dc.x1 ? l.x1 : dc.x1) : l.x1;
      const ly1 = dc ? (l.y1 > dc.y1 ? l.y1 : dc.y1) : l.y1;
      if (lx0 < x0) x0 = lx0;
      if (ly0 < y0) y0 = ly0;
      if (lx1 > x1) x1 = lx1;
      if (ly1 > y1) y1 = ly1;
    }

    const mappedLines = new Array(lsLen);
    if (unrotateCenter) {
      const bw = x1 - x0;
      const bh = y1 - y0;
      const [ocx, ocy] = unrotateCenter((x0 + x1) / 2, (y0 + y1) / 2);
      x0 = ocx - bw / 2;
      y0 = ocy - bh / 2;
      x1 = ocx + bw / 2;
      y1 = ocy + bh / 2;
      for (let i = 0; i < lsLen; i++) {
        const l = ls[i];
        const lw = l.x1 - l.x0;
        const lh = l.h;
        const [lcx, lcy] = unrotateCenter((l.x0 + l.x1) / 2, (l.y0 + l.y1) / 2);
        mappedLines[i] = {
          x: Math.round((lcx - lw * 0.5) * 10) / 10 || 0,
          y: Math.round((lcy - lh * 0.5) * 10) / 10 || 0,
          w: Math.round(lw * 10) / 10 || 0,
          h: Math.round(lh * 10) / 10 || 0,
        };
      }
    } else {
      for (let i = 0; i < lsLen; i++) {
        const l = ls[i];
        mappedLines[i] = {
          x: Math.round(l.x0 * 10) / 10 || 0,
          y: Math.round(l.y0 * 10) / 10 || 0,
          w: Math.round((l.x1 - l.x0) * 10) / 10 || 0,
          h: Math.round(l.h * 10) / 10 || 0,
        };
      }
    }

    const padX = b.standalone ? 3 : 2;
    const padY = b.standalone ? 1 : 2;
    const align = b.standalone ? 'center' : (isPreserved ? 'left' : inferAlign(ls, regionW));
    const indent = (b.standalone || isPreserved) ? 0 : inferIndent(ls, align, fontSize);
    let serifN = 0, sansN = 0, monoN = 0, famOther = false;
    let firstFam = '';
    let famOrder1 = '', famOrder2 = '';
    let boldT = 0, boldF = 0, firstBold = false;
    let italT = 0, italF = 0, firstItal = false;
    for (let i = 0; i < lsLen; i++) {
      const l = ls[i];
      const fm = l.family;
      if (fm) {
        if (fm === 'serif') serifN++;
        else if (fm === 'sans') sansN++;
        else if (fm === 'mono') monoN++;
        else famOther = true;
        if (!firstFam) firstFam = fm;
        else if (!famOrder1 && fm !== firstFam) famOrder1 = fm;
        else if (!famOrder2 && fm !== firstFam && fm !== famOrder1) famOrder2 = fm;
      }
      if (typeof l.bold === 'boolean') {
        if (boldT + boldF === 0) firstBold = l.bold;
        if (l.bold) boldT++;
        else boldF++;
      }
      if (typeof l.italic === 'boolean') {
        if (italT + italF === 0) firstItal = l.italic;
        if (l.italic) italT++;
        else italF++;
      }
    }
    let family;
    if (b.standalone) {
      family = 'sans';
    } else if (famOther) {
      family = majority(ls.map((l) => l.family).filter(Boolean), 'serif');
    } else if (!firstFam) {
      family = 'serif';
    } else {
      const cntOf = (f) => (f === 'serif' ? serifN : (f === 'sans' ? sansN : monoN));
      family = firstFam;
      let bestN = cntOf(firstFam);
      if (famOrder1) {
        const c1 = cntOf(famOrder1);
        if (c1 > bestN) { family = famOrder1; bestN = c1; }
      }
      if (famOrder2) {
        const c2 = cntOf(famOrder2);
        if (c2 > bestN) { family = famOrder2; }
      }
    }
    const bold = b.standalone || (!isPreserved && isShortHeading(text))
      ? true
      : (boldT + boldF === 0 ? false : (boldT > boldF ? true : (boldF > boldT ? false : firstBold)));
    const italic = italT + italF === 0 ? false : (italT > italF ? true : (italF > italT ? false : firstItal));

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
    if (b.regionLabel) blk.regionLabel = b.regionLabel;
    if (b.tableId != null) blk._isTable = true;
    out.push(blk);
    rawBoxes.push({ x0, y0, x1, y1 });
  }
  return { blocks: out, rawBoxes, droppedObstacles };
}

function clusterHorizontalLines(lines, pageW, pageH, { source, maxGapFactor, skew = null, regionX0 = 0, regionW = pageW }) {
  if (!lines.length) return { blocks: [], rawBoxes: [], droppedObstacles: [] };
  const ordered = sortReadingOrder(lines, regionW, 0, regionX0);
  const lineHasRowSibling = buildLineHasRowSiblingMap(ordered);
  const lineBodyGapCache = new Map();
  const getBodyGapRatio = (l) => {
    const key = `${Math.round(l.h * 2)}:${Math.round(l.x0 / Math.max(8, l.h * 3))}:${l.techKind || ''}`;
    if (!lineBodyGapCache.has(key)) {
      lineBodyGapCache.set(key, estimateLocalBodyGapRatio(ordered, l));
    }
    return lineBodyGapCache.get(key);
  };
  const blocks = mergeOrderedLinesIntoBlocks(ordered, {
    lineHasRowSibling,
    getBodyGapRatio,
    source,
    maxGapFactor,
    regionW,
  });
  const unrotateCenter = makeUnrotateCenter(skew);
  return materializeClusteredBlocks(blocks, pageW, pageH, { source, regionW, unrotateCenter });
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

    const besideBody = bodyBlocks.some((body) => {
      const yOv = Math.min(b.box.y + b.box.h, body.box.y + body.box.h) - Math.max(b.box.y, body.box.y);
      const xSep = b.box.x + b.box.w <= body.box.x + 2 || body.box.x + body.box.w <= b.box.x + 2;
      return yOv > 0 && xSep;
    });
    if (besideBody) b.role = 'marginalia';
  }
}

function extractStackedVerticalCjk(uprightSpans) {
  if (uprightSpans.length < 3) return { keptHoriz: uprightSpans, stackedVert: [] };

  const isSingleOrDoubleCjk = (s) => {
    const t = s.str.trim();
    const len = [...t].length;
    if (len < 1 || len > 2) return false;
    if ((s.x1 - s.x0) > s.h * 2.2) return false;
    return isCjkVerticalText(t) || CJK_PUNCT_ONLY_RE.test(t);
  };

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
    (a, b) => (((b.x0 + b.x1) / 2) - ((a.x0 + a.x1) / 2)) || (a.y0 - b.y0) || cmpCodeUnits(a.str, b.str)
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
  const allDroppedObstacles = Array.isArray(opts.extraObstacles) && opts.extraObstacles.length
    ? [...opts.extraObstacles]
    : [];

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
    const isRtlSpread = vertCols.length > horizLines.length || isRtlText(combinedText);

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

function refreshRawLineMeta(rl) {
  rl.spans.sort((a, b) => (a.x0 - b.x0) || (a.x1 - b.x1) || cmpCodeUnits(a.str, b.str));
  const baseSpans = rl.spans.filter((s) => !s._isScript);
  const hSource = baseSpans.length ? baseSpans : rl.spans;
  rl.medH = hSource.length === 1
    ? hSource[0].h
    : weightedMedian(
      hSource.map((s) => ({ v: s.h, w: Math.max(1, s.str.trim().length) })),
      rl.refH
    );
  rl.x0 = rl.spans[0].x0;
  let maxX1 = rl.spans[0].x1;
  for (let i = 1; i < rl.spans.length; i++) {
    if (rl.spans[i].x1 > maxX1) maxX1 = rl.spans[i].x1;
  }
  rl.x1 = maxX1;
  rl.w = rl.x1 - rl.x0;
}

function clusterSpansByBaseline(spanList) {
  const sortedSpans = [...spanList].sort(
    (a, b) => (a.by - b.by) || (a.x0 - b.x0) || (a.x1 - b.x1) || cmpCodeUnits(a.str, b.str)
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
  for (const rl of rawLinesInit) refreshRawLineMeta(rl);
  return rawLinesInit;
}

function attachScriptClustersToHosts(rawLinesInit, scale) {
  for (let i = 0; i < rawLinesInit.length; i++) {
    const sub = rawLinesInit[i];
    if (!sub.spans.length) continue;
    const baseSpans = sub.spans.filter((s) => !s._isScript);
    if (!baseSpans.length) continue;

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
      const clH = cl.length === 1
        ? cl[0].h
        : weightedMedian(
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
      if (sub.spans.length) refreshRawLineMeta(sub);
    }
  }
  return rawLinesInit.filter((rl) => rl.spans.length > 0);
}

function lowerBoundBy(sortedLines, targetBy) {
  let lo = 0;
  let hi = sortedLines.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (sortedLines[mid].by < targetBy) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function hasDigitalCrossingLine(bySorted, rl, cutX, bandMinY, bandMaxY, scale) {
  const medH = rl.medH;
  const isNarrow = rl.w < Math.max(240 * scale, medH * 24);
  const maxPossibleH = Math.max(1, medH) * 1.35;
  const yPad = Math.max(1, maxPossibleH * 1.8) + 1e-6;
  const minBy = bandMinY - yPad;
  const maxBy = bandMaxY + yPad;
  for (let oj = lowerBoundBy(bySorted, minBy); oj < bySorted.length; oj++) {
    const other = bySorted[oj];
    if (other.by > maxBy) break;
    if (other === rl) continue;
    if (other.x0 >= cutX - 0.1 || other.x1 <= cutX + 0.1) continue;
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
}

function splitDigitalLineSegments(rawLines, scale) {
  for (const rl of rawLines) {
    refreshRawLineMeta(rl);
    const minAlignedGap = Math.max(rl.medH * 1.15, 10.5 * scale);
    rl.candGaps = [];
    for (let i = 1; i < rl.spans.length; i++) {
      const w = rl.spans[i].x0 - rl.spans[i - 1].x1;
      if (w >= minAlignedGap) {
        rl.candGaps.push({ idx: i, x0: rl.spans[i - 1].x1, x1: rl.spans[i].x0, w });
      }
    }
  }

  const bySorted = [...rawLines].sort((a, b) => a.by - b.by);
  const gapLinesSorted = bySorted.filter((rl) => rl.candGaps.length > 0);

  const segmented = [];
  for (let ri = 0; ri < rawLines.length; ri++) {
    const rl = rawLines[ri];
    const medH = rl.medH;
    const hardColGap = Math.max(medH * 2.5, 25 * scale);
    const minAlignedGap = Math.max(medH * 1.15, 10.5 * scale);
    const minMedianAlignedGap = Math.max(medH * 1.26, 12.5 * scale);
    const minOverlap = Math.max(medH * 0.5, 4 * scale);
    const yRadius = Math.max(1, medH) * 9.45 + 1e-6;
    const gapStartIdx = rl.candGaps.length ? lowerBoundBy(gapLinesSorted, rl.by - yRadius) : 0;
    const gapMaxBy = rl.by + yRadius;

    const segments = [[]];
    for (let i = 0; i < rl.spans.length; i++) {
      const s = rl.spans[i];
      const cur = segments.at(-1);
      if (cur.length) {
        const prev = cur.at(-1);
        const gap = s.x0 - prev.x1;
        let shouldSplit = gap >= hardColGap;

        if (!shouldSplit && gap >= minAlignedGap) {
          const alignedWidths = [gap];
          let bandMinY = rl.by;
          let bandMaxY = rl.by;
          let chanX0 = prev.x1;
          let chanX1 = s.x0;

          for (let oj = gapStartIdx; oj < gapLinesSorted.length; oj++) {
            const other = gapLinesSorted[oj];
            if (other.by > gapMaxBy) break;
            if (other === rl) continue;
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
            const crossed = hasDigitalCrossingLine(bySorted, rl, cutX, bandMinY, bandMaxY, scale);
            if (!crossed) {
              const isNarrowLine = rl.w < Math.max(240 * scale, medH * 24);
              let hasEquallyWideCrossedGap = false;
              if (isNarrowLine && rl.candGaps.length >= 2) {
                const minW = Math.max(medH * 1.15, gap * 0.70);
                for (let gi = 0; gi < rl.candGaps.length; gi++) {
                  const og = rl.candGaps[gi];
                  if (og.idx === i || og.w < minW) continue;
                  if (og.crossed === undefined) {
                    og.crossed = hasDigitalCrossingLine(bySorted, rl, (og.x0 + og.x1) / 2, rl.by, rl.by, scale);
                  }
                  if (og.crossed) {
                    hasEquallyWideCrossedGap = true;
                    break;
                  }
                }
              }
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
    segmented.push({ rl, segments });
  }
  return segmented;
}

function assembleDigitalLine(seg, rl, pageW, pageH, scale) {
  const segBase = seg.filter((s) => !s._isScript);
  const segHSrc = segBase.length ? segBase : seg;
  const segH = segHSrc.length === 1
    ? segHSrc[0].h
    : weightedMedian(
      segHSrc.map((s) => ({ v: s.h, w: Math.max(1, s.str.trim().length) })),
      rl.medH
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
    const ns = countNonSpace(s.str);
    nonSpaceTotal += ns;
    if (s.isMathFont) mathChars += ns;
    if (s.family === 'mono') monoChars += ns;
  }
  text = collapseSpaces(text);
  if (!text || URL_ONLY_RE.test(text)) return null;

  const mathCharRatio = nonSpaceTotal > 0 ? mathChars / nonSpaceTotal : 0;
  const monoCharRatio = nonSpaceTotal > 0 ? monoChars / nonSpaceTotal : 0;
  if (GUTTER_PUNCT_RE.test(text) && mathCharRatio === 0 && monoCharRatio === 0) return null;

  const x0 = seg[0].x0;
  let x1 = seg[0].x1;
  for (let i = 1; i < seg.length; i++) {
    if (seg[i].x1 > x1) x1 = seg[i].x1;
  }
  const h = Math.min(segH, pageH * 0.15);
  const y0 = rl.by - h * 0.88;
  const y1 = rl.by + h * 0.22;
  const line = {
    text, x0, y0, x1, y1, h, by: rl.by,
    family: seg.length === 1 ? seg[0].family : majority(seg.map((s) => s.family), 'serif'),
    bold: seg.length === 1 ? seg[0].bold : majority(seg.map((s) => s.bold), false),
    italic: seg.length === 1 ? seg[0].italic : majority(seg.map((s) => s.italic), false),
    mathCharRatio,
    monoCharRatio,
    standalone: isShortHeading(text) && ((x1 - x0) < pageW * 0.45 || h >= 22 * scale),
  };
  if (isEdgeScannerUrlLine(line, pageH, scale)) return null;
  return line;
}

function buildDigitalLines(spanList, pageW, pageH, scale) {
  const rawLinesInit = clusterSpansByBaseline(spanList);
  const rawLines = attachScriptClustersToHosts(rawLinesInit, scale);
  const segmented = splitDigitalLineSegments(rawLines, scale);
  const lines = [];
  for (const { rl, segments } of segmented) {
    for (const seg of segments) {
      const line = assembleDigitalLine(seg, rl, pageW, pageH, scale);
      if (line) lines.push(line);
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

function detectTableBands(lines, { source = 'pdf', startTableId = 0, inTableRegion = false } = {}) {
  const eligible = lines.filter((l) => !l.dark);
  if (eligible.length < 4) return startTableId;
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

  let nextTableId = startTableId;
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
      const meanPitch = (run.at(-1).by - run[0].by) / (run.length - 1);
      invariant(pitches.length === run.length - 1, 'detectTableBands pitches length mismatch');
      if (!(Number.isFinite(meanPitch) && meanPitch > 0)) {
        i = j + 1;
        continue;
      }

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
      const pitchEps = cellH * 1e-6;
      const tightOcrJitter = (maxPitch - minPitch) <= cellH * 0.30 + pitchEps &&
        maxPitch <= medPitch * 1.25 + pitchEps;
      const ocrPitch = tightOcrJitter ? meanPitch : medPitch;
      let pitchOk;
      if (source === 'ocr') {
        if (inTableRegion) {
          pitchOk = minPitch + pitchEps >= cellH * 1.05 && Math.max(medPitch, meanPitch) + pitchEps >= cellH * 1.08;
        } else if (cols.length >= 3 && run.length >= 3 && fillRatio >= 0.85 && !hasColCont) {
          pitchOk = minPitch + pitchEps >= cellH * 1.25 && ocrPitch + pitchEps >= cellH * 1.32;
        } else {
          pitchOk = !(hasColCont && cols.length === 2) && minPitch + pitchEps >= cellH * 1.35 && ocrPitch + pitchEps >= cellH * 1.45;
        }
      } else if (compactBooktabsGrid) {
        pitchOk = minPitch >= cellH * 1.05 && medPitch >= cellH * 1.08;
      } else {
        pitchOk = hasHeaderRow
          ? (minPitch >= cellH * 1.42 && medPitch >= cellH * 1.48)
          : (!(hasColCont && cols.length === 2) &&
            minPitch >= cellH * 1.48 &&
            medPitch >= cellH * (cols.length >= 3 ? 1.56 : 1.62));
      }

      const minFillRatio = inTableRegion ? 0.65 : 0.75;
      const isTable = distinctColsOk &&
        fillRatio >= minFillRatio &&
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
  return nextTableId;
}

function classifyDigitalSpans(textContent, viewport, scale) {
  const styles = textContent?.styles || {};
  const fontHintCache = new Map();
  const uprightSpans = [];
  const vertSpans = [];

  for (const it of textContent?.items || []) {
    if (!it || !it.str || !it.str.trim()) continue;
    if (!Array.isArray(it.transform) || it.transform.length < 6) continue;
    const tx = mulTransform(viewport.transform, it.transform);
    if (!tx.every(Number.isFinite)) continue;

    const style = styles[it.fontName];
    let hints = fontHintCache.get(it.fontName);
    if (!hints) {
      hints = parseFontHints(it.fontName, style);
      fontHintCache.set(it.fontName, hints);
    }
    const isUpright = tx[0] > 0 && Math.abs(tx[1]) <= tx[0] * 0.5;
    const isRot90 = Math.abs(tx[0]) <= Math.abs(tx[1]) * 0.35 && Math.abs(tx[1]) > 0;

    if (isUpright && (hints.vertical || it.dir === 'ttb')) {
      const trimmed = it.str.trim();
      if (isCjkVerticalText(trimmed) || CJK_PUNCT_ONLY_RE.test(trimmed)) {
        const colW = (typeof it.width === 'number' && Number.isFinite(it.width) && it.width > 0)
          ? it.width * scale
          : (Math.hypot(tx[0], tx[1]) || 12);
        const runH = (typeof it.height === 'number' && Number.isFinite(it.height) && it.height > 0)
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

    if (isRot90) {
      const trimmed = it.str.trim();
      if (isCjkVerticalText(trimmed)) {
        const colW = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 12;
        const rawW = (typeof it.width === 'number' && Number.isFinite(it.width) && it.width > 0) ? it.width * scale : 0;
        const rawH = (typeof it.height === 'number' && Number.isFinite(it.height) && it.height > 0) ? it.height * scale : 0;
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

    if (!isUpright) continue;

    const h = Math.hypot(tx[2], tx[3]) || Math.hypot(tx[0], tx[1]) || 10;
    const w = (typeof it.width === 'number' && Number.isFinite(it.width) && it.width > 0)
      ? it.width * scale
      : Math.max(h * 0.5, it.str.length * h * 0.52);
    uprightSpans.push({ str: it.str, x0: tx[4], x1: tx[4] + w, by: tx[5], h, ...hints });
  }

  const { keptHoriz: spans, stackedVert } = extractStackedVerticalCjk(uprightSpans);
  if (stackedVert.length) vertSpans.push(...stackedVert);
  return { spans, vertSpans };
}

function buildLinesWithDropCaps(spans, pageW, pageH, scale) {
  const candIndices = findDropCapCandidateIndices(spans, scale);
  if (candIndices.size === 0) {
    return buildDigitalLines(spans, pageW, pageH, scale);
  }
  const bodySpans = spans.filter((_, idx) => !candIndices.has(idx));
  let lines = buildDigitalLines(bodySpans, pageW, pageH, scale);
  const orderedCandIdx = [...candIndices].sort((a, b) => (spans[a].by - spans[b].by) || (spans[a].x0 - spans[b].x0));
  const confirmedIndices = new Set();
  const pendingMatches = [];

  for (const idx of orderedCandIdx) {
    const dc = spans[idx];
    const match = matchDropCapLines(dc, lines, scale);
    if (match) {
      confirmedIndices.add(idx);
      pendingMatches.push({ dc, match });
    }
  }

  let nextDcId = 0;
  const attachMatch = (dc, match) => {
    const dcId = nextDcId++;
    const first = match.adj[0];
    first.text = dc.str.trim() + first.text;
    first.standalone = isShortHeading(first.text) && (first.x1 - Math.min(first.x0, dc.x0)) < pageW * 0.45;
    first.dropCapBox = { x0: dc.x0, y0: match.dcY0, x1: dc.x1, y1: match.dcY1 };
    for (const al of match.adj) {
      al.dropCapGroup = dcId;
      al.dropCapLeft = dc.x0;
    }
  };

  if (confirmedIndices.size < candIndices.size) {
    const keptSpans = spans.filter((_, idx) => !confirmedIndices.has(idx));
    lines = buildDigitalLines(keptSpans, pageW, pageH, scale);
    for (const idx of orderedCandIdx) {
      if (!confirmedIndices.has(idx)) continue;
      const dc = spans[idx];
      const match = matchDropCapLines(dc, lines, scale);
      if (match) attachMatch(dc, match);
    }
  } else {
    for (const { dc, match } of pendingMatches) {
      attachMatch(dc, match);
    }
  }
  return lines;
}

function tagDigitalTablesAndTechnical(lines, vertSpans, preserveTechnical) {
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

    const byTop = [...lines].sort(byY);
    for (let i = 0; i < byTop.length; i++) {
      const l = byTop[i];
      if (l.techKind !== 'math' || l.tableId != null) continue;
      if ((l.mathCharRatio || 0) >= 0.40) continue;
      const lt = l.text.trim();
      if (!/\.\s*$/.test(lt) || UNI_MATH_OPS_TEST_RE.test(lt)) {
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
  return vertCols;
}

function isDigitalPageContent(lines, vertCols, { pageH, scale, hasFullPageImage, hasInvisibleOcrLayer }) {
  let alphaChars = 0;
  for (const l of lines) alphaChars += countLetters(l.text);
  for (const c of vertCols) alphaChars += countLetters(c.text);

  if (hasFullPageImage && hasInvisibleOcrLayer) {
    return { isDigital: false, alphaChars };
  }

  if (alphaChars < 40) {
    if (hasFullPageImage || alphaChars < 4) {
      return { isDigital: false, alphaChars };
    }
    const topBand = pageH * 0.08;
    const bottomBand = pageH * 0.92;
    let substantiveAlpha = 0;
    for (const l of lines) {
      if (isNoiseText(l.text)) continue;
      const ptSize = l.h / scale;
      const cy = (l.y0 + l.y1) / 2;
      if (ptSize <= 10 + 1e-6 && (cy <= topBand || cy >= bottomBand)) continue;
      substantiveAlpha += countLetters(l.text);
    }
    for (const c of vertCols) {
      if (isNoiseText(c.text)) continue;
      substantiveAlpha += countLetters(c.text);
    }
    if (substantiveAlpha < 4) {
      return { isDigital: false, alphaChars };
    }
  }
  return { isDigital: true, alphaChars };
}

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

  const { spans, vertSpans } = classifyDigitalSpans(textContent, viewport, scale);
  const lines = buildLinesWithDropCaps(spans, pageW, pageH, scale);
  const vertCols = tagDigitalTablesAndTechnical(lines, vertSpans, preserveTechnical);
  const { isDigital, alphaChars } = isDigitalPageContent(lines, vertCols, {
    pageH,
    scale,
    hasFullPageImage,
    hasInvisibleOcrLayer,
  });
  if (!isDigital) {
    return { isDigital: false, alphaChars, blocks: [] };
  }

  const blocks = finalizePageLayout(lines, vertCols, pageW, pageH, { source: 'pdf', maxGapFactor: 1.05 });
  assertValidBlocks(blocks, pageW, pageH);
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

function parseOcrRawItems(rawItems, isDarkFn) {
  const parsed = [];
  for (const it of rawItems || []) {
    if (!it) continue;
    const rx0 = Number(it.x0), ry0 = Number(it.y0), rx1 = Number(it.x1), ry1 = Number(it.y1);
    if (!Number.isFinite(rx0) || !Number.isFinite(ry0) || !Number.isFinite(rx1) || !Number.isFinite(ry1)) continue;
    const nx0 = Math.min(rx0, rx1), nx1 = Math.max(rx0, rx1);
    const ny0 = Math.min(ry0, ry1), ny1 = Math.max(ry0, ry1);
    if (nx1 <= nx0 || ny1 <= ny0 || !Number.isFinite(nx1 - nx0) || !Number.isFinite(ny1 - ny0)) continue;
    const score = it.score ?? 1;
    if (score < 0.65) continue;
    const text = collapseSpaces(String(it.text || ''));
    if (!text || URL_ONLY_RE.test(text) || GUTTER_PUNCT_RE.test(text)) continue;
    const chunkNoise = isNoiseText(text, score);
    if (chunkNoise && !(score >= 0.75 && OCR_INLINE_TOKEN_RE.test(text))) continue;
    const vertical = isVerticalPoly({ ...it, x0: nx0, y0: ny0, x1: nx1, y1: ny1 });
    if (vertical && (chunkNoise || !isCjkVerticalText(text))) continue;
    const dark = (!vertical && isDarkFn) ? !!isDarkFn({ x: nx0, y: ny0, w: nx1 - nx0, h: ny1 - ny0 }) : false;
    if (dark && chunkNoise) continue;
    parsed.push({ text, nx0, ny0, nx1, ny1, dark, vertical, chunkNoise, pts: getPolyPoints(it.poly) });
  }
  return parsed;
}

function deskewAndPartitionOcrItems(parsed, canvasW, canvasH, pageW, pageH) {
  const sx = pageW / canvasW;
  const sy = pageH / canvasH;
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

  return {
    darkLines,
    proseChunks,
    vertSpans,
    skew: skewRad ? { rad: skewRad, cx, cy, sx, sy } : null,
  };
}

function bucketOcrChunksIntoRows(proseChunks) {
  proseChunks.sort(
    (a, b) => (a.cy - b.cy) || (a.x0 - b.x0) || (a.x1 - b.x1) || cmpCodeUnits(a.text, b.text)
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
      insertSortedNum(hit.hs, c.h);
      insertSortedNum(hit.cys, c.cy);
      hit.medH = medianOfSorted(hit.hs, c.h);
      hit.cy = medianOfSorted(hit.cys, c.cy);
    } else {
      rows.push({ cy: c.cy, medH: c.h, chunks: [c], hs: [c.h], cys: [c.cy] });
    }
  }
  return rows;
}

function demoteMultiLineDarkStacks(darkLines, pageW) {
  if (darkLines.length < 2) return;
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

function hasAlignedOcrGutter(rows, ri, r, gapX0, gapX1, refH) {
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
}

function hasAlignedCrossingSpan(rows, ri, r, gapX0, gapX1, spanX0, spanX1, refH) {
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
}

function normalizeLayoutRegionLabel(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.toLowerCase().replace(/[\s_-]+/g, ' ').trim();
  return LAYOUT_REGION_LABEL_MAP.get(key) || null;
}

function layoutLabelRank(label) {
  if (label === 'Formula' || label === 'Code') return 0;
  if (label === 'Table') return 1;
  if (label === 'Caption') return 2;
  if (label === 'Title' || label === 'Section-header') return 3;
  return 4;
}

function boxIoA(boxA, boxB) {
  const area = (boxA.x1 - boxA.x0) * (boxA.y1 - boxA.y0);
  if (!(area > 0)) return 0;
  const ox = Math.min(boxA.x1, boxB.x1) - Math.max(boxA.x0, boxB.x0);
  if (ox <= 0) return 0;
  const oy = Math.min(boxA.y1, boxB.y1) - Math.max(boxA.y0, boxB.y0);
  if (oy <= 0) return 0;
  return (ox * oy) / area;
}

function isPageSpanningPicture(reg, pageArea) {
  if (!reg || reg.label !== 'Picture' || !(pageArea > 0)) return false;
  const picArea = reg.origBox ? (reg.origBox.w * reg.origBox.h) : reg.area;
  return Number.isFinite(picArea) && picArea >= MAX_PICTURE_PAGE_AREA_RATIO * pageArea;
}

function suppressNestedProseRegions(regions) {
  const n = Math.min(regions.length, MAX_LAYOUT_REGIONS);
  if (n <= 1) return regions;
  const proseByLabel = new Map();
  for (let i = 0; i < n; i++) {
    const reg = regions[i];
    if (!LAYOUT_PROSE_LABELS.has(reg.label)) continue;
    let group = proseByLabel.get(reg.label);
    if (!group) {
      group = [];
      proseByLabel.set(reg.label, group);
    }
    group.push(reg);
  }
  const suppressed = new Set();
  for (const peers of proseByLabel.values()) {
    if (peers.length <= 1) continue;
    peers.sort((a, b) => (b.area - a.area) || (b.score - a.score) || (a.uid - b.uid));
    const peerCap = Math.min(peers.length, MAX_LAYOUT_REGIONS);
    const survivors = [];
    for (let i = 0; i < peerCap; i++) {
      const child = peers[i];
      let isNested = false;
      for (let j = 0; j < survivors.length; j++) {
        const parent = survivors[j];
        if (
          parent.area > child.area &&
          parent.score > child.score &&
          boxIoA(child, parent) >= NESTED_PROSE_IOA_THRESHOLD
        ) {
          isNested = true;
          break;
        }
      }
      if (isNested) suppressed.add(child);
      else survivors.push(child);
    }
  }
  if (suppressed.size === 0) return regions;
  const kept = [];
  for (let i = 0; i < n; i++) {
    const reg = regions[i];
    if (suppressed.has(reg)) continue;
    reg.uid = kept.length;
    kept.push(reg);
  }
  invariant(kept.length <= n, 'suppressNestedProseRegions must not grow region count');
  return kept;
}

function sanitizeLayoutRegions(layoutRegions, { pageW = 0, pageH = 0, skew = null } = {}) {
  if (!Array.isArray(layoutRegions) || layoutRegions.length === 0) return [];
  const cap = Math.min(layoutRegions.length, MAX_LAYOUT_REGIONS);
  const hasBounds = Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0;
  const pageArea = hasBounds ? pageW * pageH : 0;
  const hasSkew = Boolean(skew && skew.rad && Number.isFinite(skew.rad));
  const cosD = hasSkew ? Math.cos(-skew.rad) : 1;
  const sinD = hasSkew ? Math.sin(-skew.rad) : 0;
  const deskewPagePt = hasSkew
    ? (px, py) => {
      const dx = px / skew.sx - skew.cx;
      const dy = py / skew.sy - skew.cy;
      return [
        (skew.cx + dx * cosD - dy * sinD) * skew.sx,
        (skew.cy + dx * sinD + dy * cosD) * skew.sy,
      ];
    }
    : null;

  const out = [];
  for (let i = 0; i < cap; i++) {
    const r = layoutRegions[i];
    if (!r || typeof r !== 'object') continue;
    const label = normalizeLayoutRegionLabel(r.label);
    if (!label) continue;
    const score = r.score === undefined ? 1 : Number(r.score);
    if (!Number.isFinite(score) || score < 0) continue;
    const rx = Number(r.x);
    const ry = Number(r.y);
    const rw = Number(r.w);
    const rh = Number(r.h);
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh)) continue;
    if (rw <= 0 || rh <= 0) continue;
    let ox0 = rx;
    let oy0 = ry;
    let ox1 = rx + rw;
    let oy1 = ry + rh;
    if (hasBounds) {
      ox0 = Math.max(0, Math.min(pageW, ox0));
      oy0 = Math.max(0, Math.min(pageH, oy0));
      ox1 = Math.max(0, Math.min(pageW, ox1));
      oy1 = Math.max(0, Math.min(pageH, oy1));
    }
    const ow = ox1 - ox0;
    const oh = oy1 - oy0;
    if (!(ow > 1e-4 && oh > 1e-4)) continue;
    if (label === 'Picture' && pageArea > 0 && ow * oh >= MAX_PICTURE_PAGE_AREA_RATIO * pageArea) {
      continue;
    }

    let x0 = ox0;
    let y0 = oy0;
    let x1 = ox1;
    let y1 = oy1;
    if (deskewPagePt) {
      const corners = [
        deskewPagePt(ox0, oy0),
        deskewPagePt(ox1, oy0),
        deskewPagePt(ox1, oy1),
        deskewPagePt(ox0, oy1),
      ];
      x0 = Math.min(corners[0][0], corners[1][0], corners[2][0], corners[3][0]);
      x1 = Math.max(corners[0][0], corners[1][0], corners[2][0], corners[3][0]);
      y0 = Math.min(corners[0][1], corners[1][1], corners[2][1], corners[3][1]);
      y1 = Math.max(corners[0][1], corners[1][1], corners[2][1], corners[3][1]);
    }
    const area = (x1 - x0) * (y1 - y0);
    if (!(area > 0) || !Number.isFinite(area)) continue;

    out.push({
      uid: out.length,
      label,
      score: Math.min(1, score),
      x0,
      y0,
      x1,
      y1,
      area,
      origBox: { x: ox0, y: oy0, w: ow, h: oh },
    });
  }
  const result = suppressNestedProseRegions(out);
  if (pageArea > 0) {
    for (let i = 0; i < result.length; i++) {
      invariant(!isPageSpanningPicture(result[i], pageArea), 'page-spanning Picture region survived sanitization');
    }
  }
  return result;
}

function pickBestContainingRegion(box, regions, minIoa) {
  let best = null;
  let bestIoa = 0;
  for (let i = 0; i < regions.length; i++) {
    const reg = regions[i];
    const ioa = boxIoA(box, reg);
    if (ioa < minIoa) continue;
    if (!best) {
      best = reg;
      bestIoa = ioa;
      continue;
    }
    const areaDiff = reg.area - best.area;
    if (areaDiff < -1e-3) {
      best = reg;
      bestIoa = ioa;
    } else if (Math.abs(areaDiff) <= 1e-3) {
      const rankDiff = layoutLabelRank(reg.label) - layoutLabelRank(best.label);
      if (
        rankDiff < 0 ||
        (rankDiff === 0 && (ioa > bestIoa + 1e-6 || (Math.abs(ioa - bestIoa) <= 1e-6 && (reg.score > best.score || (reg.score === best.score && reg.uid < best.uid)))))
      ) {
        best = reg;
        bestIoa = ioa;
      }
    }
  }
  return best;
}

function assignSanitizedOcrLayoutRegions(lines, regions, opts = {}) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { lines: [], droppedObstacles: [] };
  }
  const preserveTechnical = opts?.preserveTechnical !== false;
  const pictureMinScore = Number.isFinite(opts?.pictureMinScore) ? opts.pictureMinScore : 0.50;
  const pictureIoaThreshold = Number.isFinite(opts?.pictureIoaThreshold) ? opts.pictureIoaThreshold : 0.65;
  const regionIoaThreshold = Number.isFinite(opts?.regionIoaThreshold) ? opts.regionIoaThreshold : 0.50;
  const pageW = Number.isFinite(opts?.pageW) && opts.pageW > 0 ? opts.pageW : 0;
  const pageH = Number.isFinite(opts?.pageH) && opts.pageH > 0 ? opts.pageH : 0;
  const pageArea = (pageW > 0 && pageH > 0) ? pageW * pageH : 0;
  const skew = opts?.skew || null;

  if (!Array.isArray(regions) || !regions.length) {
    return { lines: lines.map((l) => ({ ...l })), droppedObstacles: [] };
  }

  const pictureRegions = [];
  const checkboxRegions = [];
  const captionRegions = [];
  const assignableRegions = [];
  const droppedObstacles = [];

  for (const reg of regions) {
    if (reg.label === 'Picture') {
      if (isPageSpanningPicture(reg, pageArea)) continue;
      if (reg.score >= pictureMinScore) {
        pictureRegions.push(reg);
        droppedObstacles.push({ ...reg.origBox });
      }
    } else if (LAYOUT_CHECKBOX_LABELS.has(reg.label)) {
      checkboxRegions.push(reg);
      droppedObstacles.push({ ...reg.origBox });
    } else {
      if (reg.label === 'Caption') captionRegions.push(reg);
      if (
        reg.label === 'Formula' ||
        reg.label === 'Code' ||
        reg.label === 'Table' ||
        LAYOUT_PROSE_LABELS.has(reg.label)
      ) {
        assignableRegions.push(reg);
      }
    }
  }

  const unrotateCenter = makeUnrotateCenter(skew);
  const pushLineObstacle = (l) => {
    let ox0 = l.x0;
    let oy0 = l.y0;
    let ox1 = l.x1;
    let oy1 = l.y1;
    if (unrotateCenter) {
      const bw = ox1 - ox0;
      const bh = oy1 - oy0;
      const [ocx, ocy] = unrotateCenter((ox0 + ox1) / 2, (oy0 + oy1) / 2);
      ox0 = ocx - bw / 2;
      oy0 = ocy - bh / 2;
      ox1 = ocx + bw / 2;
      oy1 = ocy + bh / 2;
    }
    if (ox1 > ox0 && oy1 > oy0) {
      const box = (pageW > 0 && pageH > 0)
        ? clampBox({ x: ox0, y: oy0, w: ox1 - ox0, h: oy1 - oy0 }, pageW, pageH)
        : { x: ox0, y: oy0, w: ox1 - ox0, h: oy1 - oy0 };
      droppedObstacles.push(box);
    }
  };

  const keptLines = [];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw || typeof raw !== 'object') continue;
    const l = { ...raw };
    if (
      !Number.isFinite(l.x0) || !Number.isFinite(l.y0) ||
      !Number.isFinite(l.x1) || !Number.isFinite(l.y1) ||
      l.x1 <= l.x0 || l.y1 <= l.y0
    ) {
      continue;
    }

    if (checkboxRegions.length) {
      const cbReg = pickBestContainingRegion(l, checkboxRegions, regionIoaThreshold);
      if (cbReg) {
        const cbIoa = boxIoA(l, cbReg);
        const trimmed = String(l.text || '').trim();
        if (cbIoa >= 0.65 || trimmed.length <= 4 || countLetters(trimmed) <= 1) {
          pushLineObstacle(l);
          continue;
        }
      }
    }

    const best = pickBestContainingRegion(l, assignableRegions, regionIoaThreshold);

    if (pictureRegions.length && !l.dark) {
      const picReg = pickBestContainingRegion(l, pictureRegions, pictureIoaThreshold);
      if (picReg) {
        const exempt = Boolean(
          best && (
            best.label === 'Caption' ||
            best.score >= picReg.score ||
            (best.area < picReg.area * PICTURE_EXEMPT_AREA_RATIO && best.score >= PICTURE_EXEMPT_MIN_SCORE) ||
            (captionRegions.length > 0 && pickBestContainingRegion(l, captionRegions, regionIoaThreshold))
          )
        );
        if (!exempt) {
          continue;
        }
      }
    }

    if (best) {
      l.regionId = best.uid;
      l.regionLabel = best.label;
      if (best.label === 'Formula') {
        if (preserveTechnical) {
          l.techKind = 'math';
          l.standalone = false;
        }
      } else if (best.label === 'Code') {
        if (preserveTechnical) {
          l.techKind = 'code';
          l.standalone = false;
        }
      } else if (best.label === 'Table') {
        l.tableRegionId = best.uid;
      }
    } else {
      l.regionId = null;
      l.regionLabel = null;
    }
    keptLines.push(l);
  }

  return { lines: keptLines, droppedObstacles };
}

export function assignOcrLayoutRegions(lines, layoutRegions, opts = {}) {
  if (!Array.isArray(lines) || lines.length === 0) {
    return { lines: [], droppedObstacles: [] };
  }
  const pageW = Number.isFinite(opts?.pageW) && opts.pageW > 0 ? opts.pageW : 0;
  const pageH = Number.isFinite(opts?.pageH) && opts.pageH > 0 ? opts.pageH : 0;
  const skew = opts?.skew || null;
  const regions = sanitizeLayoutRegions(layoutRegions, { pageW, pageH, skew });
  return assignSanitizedOcrLayoutRegions(lines, regions, opts);
}

function classifyChunkLayoutRegion(chunk, regions, pictureMinScore, pageArea = 0) {
  let best = null;
  for (let i = 0; i < regions.length; i++) {
    const reg = regions[i];
    if (reg.label === 'Picture') {
      if (reg.score < pictureMinScore || isPageSpanningPicture(reg, pageArea)) continue;
    }
    const minIoa = reg.label === 'Picture' ? 0.65 : 0.50;
    const ioa = boxIoA(chunk, reg);
    if (ioa < minIoa) continue;
    if (!best || reg.area < best.area - 1e-3) best = reg;
  }
  return best;
}

function joinOcrRowsToLines(rows, darkLines, pageW, pageH, layoutRegions = null, pictureMinScore = 0.50) {
  const hasRegions = Array.isArray(layoutRegions) && layoutRegions.length > 0;
  const pageArea = (Number.isFinite(pageW) && Number.isFinite(pageH) && pageW > 0 && pageH > 0)
    ? pageW * pageH
    : 0;
  const chunkRegMap = hasRegions ? new Map() : null;
  const getChunkReg = (ch) => {
    if (!hasRegions) return null;
    if (!chunkRegMap.has(ch)) {
      chunkRegMap.set(ch, classifyChunkLayoutRegion(ch, layoutRegions, pictureMinScore, pageArea));
    }
    return chunkRegMap.get(ch);
  };
  const blocksRegionJoin = (a, b) => {
    if (!hasRegions) return false;
    const ra = getChunkReg(a);
    const rb = getChunkReg(b);
    if (ra && rb && ra.uid !== rb.uid) return true;
    if (ra && LAYOUT_SPECIAL_LABELS.has(ra.label) && rb?.uid !== ra.uid) return true;
    if (rb && LAYOUT_SPECIAL_LABELS.has(rb.label) && ra?.uid !== rb.uid) return true;
    return false;
  };

  for (const r of rows) {
    r.chunks.sort((a, b) => (a.x0 - b.x0) || (a.x1 - b.x1) || cmpCodeUnits(a.text, b.text));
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

  const lines = [...darkLines];
  for (let ri = 0; ri < rows.length; ri++) {
    const r = rows[ri];
    const runs = [[r.chunks[0]]];
    for (let i = 1; i < r.chunks.length; i++) {
      const prev = r.chunks[i - 1];
      const cur = r.chunks[i];
      const refH = Math.max(prev.h, cur.h);
      const gap = cur.x0 - prev.x1;
      const hardGap = Math.max(refH * 2.35, 24);
      if (gap >= -refH * 0.35 && gap <= hardGap && !blocksRegionJoin(prev, cur)) runs.at(-1).push(cur);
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
        let join = !blocksRegionJoin(prev, cur) && gap >= -refH * 0.35 && gap <= safeGap;
        if (
          !join &&
          !blocksRegionJoin(prev, cur) &&
          gap > safeGap &&
          !OCR_CHOICE_START_RE.test(cur.text) &&
          !hasAlignedOcrGutter(rows, ri, r, prev.x1, cur.x0, refH)
        ) {
          const crossingOk = hasAlignedCrossingSpan(rows, ri, r, prev.x1, cur.x0, spanX0, spanX1, refH);
          const startsLower = startsWithLower(cur.text);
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
        const text = collapseSpaces(grp.map((c) => c.text).join(' '));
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
  return lines;
}

export function groupOcrItems(rawItems, canvasW, canvasH, pageW, pageH, isDarkFn = null, opts = {}) {
  if (!(canvasW > 0) || !(canvasH > 0) || !(pageW > 0) || !(pageH > 0)) return [];
  if (!Number.isFinite(canvasW) || !Number.isFinite(canvasH) || !Number.isFinite(pageW) || !Number.isFinite(pageH)) return [];
  const preserveTechnical = opts?.preserveTechnical !== false;
  const rawLayoutRegions = Array.isArray(opts?.layoutRegions) && opts.layoutRegions.length > 0
    ? opts.layoutRegions
    : null;
  const pictureMinScore = Number.isFinite(opts?.pictureMinScore) ? opts.pictureMinScore : 0.50;

  const parsed = parseOcrRawItems(rawItems, isDarkFn);
  if (!parsed.length) return [];

  const { darkLines, proseChunks, vertSpans, skew } = deskewAndPartitionOcrItems(parsed, canvasW, canvasH, pageW, pageH);
  const sanitizedRegions = rawLayoutRegions
    ? sanitizeLayoutRegions(rawLayoutRegions, { pageW, pageH, skew })
    : null;
  const hasLayoutRegions = Boolean(sanitizedRegions && sanitizedRegions.length > 0);

  const rows = bucketOcrChunksIntoRows(proseChunks);
  demoteMultiLineDarkStacks(darkLines, pageW);
  let lines = joinOcrRowsToLines(rows, darkLines, pageW, pageH, sanitizedRegions, pictureMinScore);

  let extraObstacles = null;
  if (hasLayoutRegions) {
    const assigned = assignSanitizedOcrLayoutRegions(lines, sanitizedRegions, {
      pageW,
      pageH,
      skew,
      preserveTechnical,
      pictureMinScore,
      pictureIoaThreshold: opts?.pictureIoaThreshold,
      regionIoaThreshold: opts?.regionIoaThreshold,
    });
    lines = assigned.lines;
    extraObstacles = assigned.droppedObstacles;
  }

  const vertCols = groupVerticalSpansToColumns(vertSpans);
  if (hasLayoutRegions) {
    const byTableRegion = new Map();
    const nonTableLines = [];
    for (const l of lines) {
      if (l.tableRegionId != null) {
        let arr = byTableRegion.get(l.tableRegionId);
        if (!arr) { arr = []; byTableRegion.set(l.tableRegionId, arr); }
        arr.push(l);
      } else {
        nonTableLines.push(l);
      }
    }
    let nextTableId = 0;
    for (const arr of byTableRegion.values()) {
      nextTableId = detectTableBands(arr, { source: 'ocr', startTableId: nextTableId, inTableRegion: true });
    }
    if (nonTableLines.length) {
      detectTableBands(nonTableLines, { source: 'ocr', startTableId: nextTableId });
    }
  } else {
    detectTableBands(lines, { source: 'ocr' });
  }

  if (preserveTechnical) {
    for (const l of lines) {
      if (l.dark || l.tableId != null || l.techKind != null) continue;
      const tk = classifyTechnicalLine(l);
      if (tk) {
        l.techKind = tk;
        l.standalone = false;
      }
    }
  }

  const blocks = finalizePageLayout(lines, vertCols, pageW, pageH, {
    source: 'ocr',
    maxGapFactor: 1.15,
    skew,
    extraObstacles,
  });
  assertValidBlocks(blocks, pageW, pageH);
  return blocks;
}
