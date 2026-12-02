import {
  PDFDocument, StandardFonts, ParseSpeeds, PDFHexString, degrees,
  pushGraphicsState, popGraphicsState, concatTransformationMatrix,
  setFillingRgbColor, rectangle, fill,
  beginText, endText, setFontAndSize, setTextMatrix, showText,
} from './vendor/pdf-lib.esm.min.js';
import * as layoutMod from './layout.js';
import {
  isSupportedTrueType,
  parseTrueType,
  canUseVectorUnicodeFont,
  embedSubsetTrueType,
} from './truetype.js';

const WINANSI_EXTRA = new Set([
  0x20AC, 0x201A, 0x0192, 0x201E, 0x2026, 0x2020, 0x2021, 0x02C6, 0x2030, 0x0160,
  0x2039, 0x0152, 0x017D, 0x2018, 0x2019, 0x201C, 0x201D, 0x2022, 0x2013, 0x2014,
  0x02DC, 0x2122, 0x0161, 0x203A, 0x0153, 0x017E, 0x0178,
]);

const WINANSI_ALL_CPS = (() => {
  const cps = [];
  for (let cp = 32; cp <= 126; cp++) cps.push(cp);
  for (let cp = 161; cp <= 255; cp++) {
    if (cp !== 0x00AD) cps.push(cp);
  }
  for (const cp of WINANSI_EXTRA) cps.push(cp);
  return cps;
})();

const CHAR_MAP = {
  0x0009: ' ',
  0x000A: ' ',
  0x000D: ' ',
  0x00A0: ' ',
  0x00AD: '',
  0x2000: ' ', 0x2001: ' ', 0x2002: ' ', 0x2003: ' ', 0x2004: ' ', 0x2005: ' ',
  0x2006: ' ', 0x2007: ' ', 0x2008: ' ', 0x2009: ' ', 0x200A: ' ',
  0x200B: '',
  0x200C: '',
  0x200D: '',
  0x202F: ' ',
  0x205F: ' ',
  0x3000: ' ',
  0xFEFF: '',
  0x2010: '-',
  0x2011: '-',
  0x2012: '-',
  0x2015: '\u2014',
  0x2212: '-',
  0x2261: 'E',
  0x0110: 'D', 0x0111: 'd',
  0x0126: 'H', 0x0127: 'h',
  0x0131: 'i',
  0x0138: 'k',
  0x0141: 'L', 0x0142: 'l',
  0x014A: 'N', 0x014B: 'n',
  0x0166: 'T', 0x0167: 't',
  0x1E9E: 'SS',
  0x4E00: '1', 0x4E8C: '2', 0x4E09: '3', 0x56DB: '4', 0x4E94: '5',
  0x516D: '6', 0x4E03: '7', 0x516B: '8', 0x4E5D: '9', 0x5341: '10',
};

const STANDARD_FONT_BY_KEY = {
  serif: StandardFonts.TimesRoman,
  serifBold: StandardFonts.TimesRomanBold,
  serifItalic: StandardFonts.TimesRomanItalic,
  serifBoldItalic: StandardFonts.TimesRomanBoldItalic,
  sans: StandardFonts.Helvetica,
  sansBold: StandardFonts.HelveticaBold,
  sansItalic: StandardFonts.HelveticaOblique,
  sansBoldItalic: StandardFonts.HelveticaBoldOblique,
  mono: StandardFonts.Courier,
  monoBold: StandardFonts.CourierBold,
};

const LOAD_OPTS = { parseSpeed: ParseSpeeds.Fast };
const SAVE_OPTS = { objectsPerTick: 1500, updateFieldAppearances: false };

const MIN_PROSE_SIZE = 5.5;
const MAX_PROSE_SIZE = 48;
const MIN_LABEL_SIZE = 2.0;
const MAX_LABEL_SIZE = 144;
const MIN_VERTICAL_SIZE = 5;
const MAX_VERTICAL_SIZE = 72;
const MAX_FIT_ITERS = 512;

const STANDARD_METRICS_CACHE = new Map();
const FONT_METRICS_WEAK = new WeakMap();
const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));

function invariant(cond, msg) {
  if (!cond) throw new Error(msg);
}

function isWinAnsi(cp) {
  return (cp >= 32 && cp <= 126) || (cp >= 161 && cp <= 255 && cp !== 0x00AD) || WINANSI_EXTRA.has(cp);
}

export function winAnsi(text) {
  const raw = String(text || '');
  let allPlainAscii = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c < 32 || c > 126) {
      allPlainAscii = false;
      break;
    }
  }
  if (allPlainAscii) return raw;
  const src = raw.replace(/\r\n/g, '\n');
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

export function needsUnicodePlate(text) {
  const raw = String(text || '');
  let allAsciiSafe = true;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (!((c >= 32 && c <= 126) || c === 9 || c === 10 || c === 13)) {
      allAsciiSafe = false;
      break;
    }
  }
  if (allAsciiSafe) return false;
  const src = raw.replace(/\r\n/g, '\n').normalize('NFC');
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

function buildStandardMetrics(font) {
  const name = font?.name;
  const cached = name ? STANDARD_METRICS_CACHE.get(name) : null;
  if (cached) return cached;

  const emb = font.embedder;
  const cpToByte = new Int16Array(256).fill(-1);
  const extraToByte = new Map();
  const widths = new Int32Array(256).fill(-1);
  const nameToBytes = new Map();

  for (let i = 0; i < WINANSI_ALL_CPS.length; i++) {
    const cp = WINANSI_ALL_CPS[i];
    const glyph = emb.encoding.encodeUnicodeCodePoint(cp);
    const b = glyph.code;
    if (cp < 256) cpToByte[cp] = b;
    else extraToByte.set(cp, b);
    widths[b] = emb.widthOfGlyph(glyph.name);
    let arr = nameToBytes.get(glyph.name);
    if (!arr) {
      arr = [];
      nameToBytes.set(glyph.name, arr);
    }
    arr.push(b);
  }

  const kernRows = new Array(256).fill(null);
  let hasKerning = false;
  const kp = emb.font.KernPairXAmounts || {};
  for (const [leftName, rightMap] of Object.entries(kp)) {
    const leftBytes = nameToBytes.get(leftName);
    if (!leftBytes || !rightMap) continue;
    for (const [rightName, val] of Object.entries(rightMap)) {
      if (!val) continue;
      const rightBytes = nameToBytes.get(rightName);
      if (!rightBytes) continue;
      hasKerning = true;
      for (let li = 0; li < leftBytes.length; li++) {
        const lb = leftBytes[li];
        let row = kernRows[lb];
        if (!row) {
          row = new Int16Array(256);
          kernRows[lb] = row;
        }
        for (let ri = 0; ri < rightBytes.length; ri++) {
          row[rightBytes[ri]] = val;
        }
      }
    }
  }

  const spaceByte = cpToByte[32];
  const spaceW = spaceByte >= 0 ? widths[spaceByte] : font.widthOfTextAtSize(' ', 1000);
  const trailSpaceKern = new Int16Array(256);
  const leadSpaceKern = new Int16Array(256);
  if (hasKerning && spaceByte >= 0) {
    const spaceRow = kernRows[spaceByte];
    for (let b = 0; b < 256; b++) {
      if (kernRows[b]) trailSpaceKern[b] = kernRows[b][spaceByte];
      if (spaceRow) leadSpaceKern[b] = spaceRow[b];
    }
  }

  const byteOf = (c) => {
    if (c < 256) return cpToByte[c];
    const mapped = extraToByte.get(c);
    return mapped === undefined ? -1 : mapped;
  };

  const metrics = {
    kind: 'standard',
    isAdditive: !hasKerning,
    widths,
    hasKerning,
    kernRows,
    spaceW,
    byteOf,
    measure1000(str, fallbackFont) {
      let total = 0;
      let prev = -1;
      for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        const b = c < 256 ? cpToByte[c] : extraToByte.get(c);
        if (b === undefined || b < 0) return (fallbackFont || font).widthOfTextAtSize(str, 1000);
        total += widths[b];
        if (hasKerning && prev >= 0) {
          const row = kernRows[prev];
          if (row) total += row[b];
        }
        prev = b;
      }
      return total;
    },
    joinGap1000(prevWord, nextWord) {
      if (!hasKerning) return spaceW;
      const lb = byteOf(prevWord.charCodeAt(prevWord.length - 1));
      const rb = byteOf(nextWord.charCodeAt(0));
      const tk = lb >= 0 ? trailSpaceKern[lb] : 0;
      const lk = rb >= 0 ? leadSpaceKern[rb] : 0;
      return spaceW + tk + lk;
    },
  };

  if (name) STANDARD_METRICS_CACHE.set(name, metrics);
  return metrics;
}

function buildCustomMetrics(font) {
  const emb = font.embedder;
  const parsedFont = emb.font;
  const scale = emb.scale;
  const cpWidths = new Map();
  const cpWidth = (cp) => {
    let w = cpWidths.get(cp);
    if (w === undefined) {
      w = (parsedFont.glyphForCodePoint(cp)?.advanceWidth || 0) * scale;
      cpWidths.set(cp, w);
    }
    return w;
  };
  const spaceW = cpWidth(32);
  return {
    kind: 'truetype',
    isAdditive: true,
    spaceW,
    measure1000(str) {
      let total = 0;
      for (let i = 0; i < str.length; i++) {
        const cp = str.codePointAt(i);
        if (cp > 0xFFFF) i++;
        total += cpWidth(cp);
      }
      return total;
    },
    joinGap1000() {
      return spaceW;
    },
  };
}

function buildGenericMetrics(font) {
  const cache = new Map();
  const measure1000 = (str) => {
    let w = cache.get(str);
    if (w === undefined) {
      w = font.widthOfTextAtSize(str, 1000);
      if (cache.size < 4096) cache.set(str, w);
    }
    return w;
  };
  const spaceW = measure1000(' ');
  const trailCache = new Map();
  const leadCache = new Map();
  return {
    kind: 'generic',
    isAdditive: false,
    spaceW,
    measure1000,
    joinGap1000(prevWord, nextWord) {
      const prevChars = [...prevWord];
      const lastCh = prevChars[prevChars.length - 1];
      const firstCh = String.fromCodePoint(nextWord.codePointAt(0));
      let tk = trailCache.get(lastCh);
      if (tk === undefined) {
        tk = measure1000(`${lastCh} `) - measure1000(lastCh) - spaceW;
        trailCache.set(lastCh, tk);
      }
      let lk = leadCache.get(firstCh);
      if (lk === undefined) {
        lk = measure1000(` ${firstCh}`) - spaceW - measure1000(firstCh);
        leadCache.set(firstCh, lk);
      }
      return spaceW + tk + lk;
    },
  };
}

function getFontMetrics(font) {
  const emb = font?.embedder;
  if (emb?.font?.KernPairXAmounts && emb?.encoding?.encodeUnicodeCodePoint && typeof emb.widthOfGlyph === 'function') {
    return buildStandardMetrics(font);
  }
  let cached = FONT_METRICS_WEAK.get(font);
  if (cached) return cached;
  if (emb?.font && typeof emb.font.glyphForCodePoint === 'function' && typeof emb.scale === 'number') {
    cached = buildCustomMetrics(font);
  } else {
    cached = buildGenericMetrics(font);
  }
  FONT_METRICS_WEAK.set(font, cached);
  return cached;
}

function splitLongWordFast(word, font, metrics, size, maxW) {
  const scale = size / 1000;
  const chunks = [];
  const widths = [];
  if (metrics.kind === 'standard') {
    const { widths: gWidths, hasKerning, kernRows } = metrics;
    let curStart = 0;
    let curW = 0;
    let prevB = -1;
    let fallback = false;
    for (let i = 0; i < word.length; i++) {
      const b = metrics.byteOf(word.charCodeAt(i));
      if (b < 0) {
        fallback = true;
        break;
      }
      const chW = gWidths[b];
      const k = (i > curStart && hasKerning && prevB >= 0 && kernRows[prevB]) ? kernRows[prevB][b] : 0;
      const candW = curW + k + chW;
      if (i > curStart && candW * scale > maxW) {
        chunks.push(word.slice(curStart, i));
        widths.push(curW);
        curStart = i;
        curW = chW;
        prevB = b;
      } else {
        curW = candW;
        prevB = b;
      }
    }
    if (!fallback) {
      if (curStart < word.length) {
        chunks.push(word.slice(curStart));
        widths.push(curW);
      }
      return { chunks, widths };
    }
    chunks.length = 0;
    widths.length = 0;
  }
  let cur = '';
  let curW = 0;
  for (const ch of word) {
    const cand = cur + ch;
    const candW = metrics.measure1000(cand, font);
    if (cur && candW * scale > maxW) {
      chunks.push(cur);
      widths.push(curW);
      cur = ch;
      curW = metrics.measure1000(ch, font);
    } else {
      cur = cand;
      curW = candW;
    }
  }
  if (cur) {
    chunks.push(cur);
    widths.push(curW);
  }
  return { chunks, widths };
}

function prepareWinAnsiProse(cleanText, font) {
  const metrics = getFontMetrics(font);
  const words = cleanText ? cleanText.split(/\s+/).filter(Boolean) : [];
  const n = words.length;
  const wordW = new Float64Array(n);
  const joinW = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    wordW[i] = metrics.measure1000(words[i], font);
    if (i > 0) joinW[i] = metrics.joinGap1000(words[i - 1], words[i]);
  }
  return { font, metrics, words, wordW, joinW };
}

function countWinAnsiWrap(prep, size, maxW, firstIndent) {
  const { wordW, joinW } = prep;
  const n = wordW.length;
  if (n === 0) return { lineCount: 0, overflowed: false };
  const scale = size / 1000;
  const avail0 = Math.max(24, maxW - firstIndent);
  let lineCount = 0;
  let curW = 0;
  let hasCur = false;
  let overflowed = false;
  for (let i = 0; i < n; i++) {
    const ww = wordW[i];
    const avail = lineCount === 0 ? avail0 : maxW;
    const candW = hasCur ? (curW + joinW[i] + ww) : ww;
    if (candW * scale <= avail) {
      curW = candW;
      hasCur = true;
    } else {
      if (hasCur) lineCount++;
      const nextAvail = lineCount === 0 ? avail0 : maxW;
      if (ww * scale > nextAvail) overflowed = true;
      curW = ww;
      hasCur = true;
    }
  }
  if (hasCur) lineCount++;
  return { lineCount, overflowed };
}

function materializeWinAnsiWrap(prep, size, maxW, firstIndent, breakWords) {
  const { font, metrics, words, wordW, joinW } = prep;
  const n = words.length;
  if (n === 0) return { lines: [], lineWidths1000: [], overflowed: false };
  const scale = size / 1000;
  const avail0 = Math.max(24, maxW - firstIndent);
  const lines = [];
  const lineWidths1000 = [];
  let cur = '';
  let curW = 0;
  let overflowed = false;
  for (let i = 0; i < n; i++) {
    const w = words[i];
    const ww = wordW[i];
    const avail = lines.length === 0 ? avail0 : maxW;
    const candW = cur ? (curW + joinW[i] + ww) : ww;
    if (candW * scale <= avail) {
      cur = cur ? `${cur} ${w}` : w;
      curW = candW;
    } else {
      if (cur) {
        lines.push(cur);
        lineWidths1000.push(curW);
      }
      const nextAvail = lines.length === 0 ? avail0 : maxW;
      if (ww * scale > nextAvail) {
        overflowed = true;
        if (breakWords) {
          const { chunks, widths } = splitLongWordFast(w, font, metrics, size, nextAvail);
          for (let j = 0; j < chunks.length - 1; j++) {
            lines.push(chunks[j]);
            lineWidths1000.push(widths[j]);
          }
          cur = chunks.length ? chunks[chunks.length - 1] : '';
          curW = widths.length ? widths[widths.length - 1] : 0;
          continue;
        }
      }
      cur = w;
      curW = ww;
    }
  }
  if (cur) {
    lines.push(cur);
    lineWidths1000.push(curW);
  }
  return { lines, lineWidths1000, overflowed };
}

const KINSOKU_NO_LINE_START = new Set([
  '。', '、', '．', '，', '！', '？', '）', '」', '』', '】', '》', '〉',
  '・', 'ー', '々', ':', ';', ',', '.', '!', '?', ')', ']', '}', '»', '”', '’',
]);
const CJK_BREAKABLE_RE = /[\u3040-\u30FF\u3400-\u9FFF\uF900-\uFAFF\uAC00-\uD7AF]/;

function sanitizeUnicodeForPdf(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/[\u00AD\u200B\u200C\u200D\uFEFF]/g, '')
    .replace(/[\t\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function prepareUnicodeProse(cleanText, font) {
  const metrics = getFontMetrics(font);
  const words = cleanText ? cleanText.split(' ').filter(Boolean) : [];
  const n = words.length;
  const wordW = new Float64Array(n);
  const joinW = new Float64Array(n);
  const isCjkBreakable = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    wordW[i] = metrics.measure1000(words[i], font);
    if (i > 0) joinW[i] = metrics.joinGap1000(words[i - 1], words[i]);
    if (CJK_BREAKABLE_RE.test(words[i])) isCjkBreakable[i] = 1;
  }
  return { font, metrics, words, wordW, joinW, isCjkBreakable, tokenSplits: new Array(n) };
}

function ensureUnicodeTokenChars(prep, idx) {
  let entry = prep.tokenSplits[idx];
  if (!entry) {
    const chars = [...prep.words[idx]];
    const charW = new Float64Array(chars.length);
    for (let i = 0; i < chars.length; i++) {
      charW[i] = prep.metrics.measure1000(chars[i], prep.font);
    }
    entry = { chars, charW };
    prep.tokenSplits[idx] = entry;
  }
  return entry;
}

function splitUnicodeTokenFast(entry, font, metrics, size, maxW, materialize) {
  const { chars, charW } = entry;
  const n = chars.length;
  const scale = size / 1000;
  if (!metrics.isAdditive) {
    const chunks = [];
    const widths = [];
    let cur = '';
    let curW = 0;
    let curLen = 0;
    for (let i = 0; i < n; i++) {
      const ch = chars[i];
      const cand = cur + ch;
      const candW = metrics.measure1000(cand, font);
      if (cur && candW * scale > maxW) {
        if (KINSOKU_NO_LINE_START.has(ch) && curLen >= 2) {
          const curChars = [...cur];
          const pulled = curChars.pop();
          const trimmed = curChars.join('');
          if (trimmed) {
            chunks.push(trimmed);
            widths.push(metrics.measure1000(trimmed, font));
            cur = pulled + ch;
            curW = metrics.measure1000(cur, font);
            curLen = 2;
            continue;
          }
        }
        chunks.push(cur);
        widths.push(curW);
        cur = ch;
        curW = charW[i];
        curLen = 1;
      } else {
        cur = cand;
        curW = candW;
        curLen++;
      }
    }
    if (cur) {
      chunks.push(cur);
      widths.push(curW);
    }
    return materialize
      ? { chunks, widths }
      : { extraLines: Math.max(0, chunks.length - 1), lastW: widths.length ? widths[widths.length - 1] : 0, hasLast: chunks.length > 0 };
  }

  const chunks = materialize ? [] : null;
  const widths = materialize ? [] : null;
  let emitted = 0;
  let curStart = 0;
  let curW = 0;
  for (let i = 0; i < n; i++) {
    const ch = chars[i];
    const chW = charW[i];
    const curLen = i - curStart;
    const candW = curW + chW;
    if (curLen > 0 && candW * scale > maxW) {
      if (KINSOKU_NO_LINE_START.has(ch) && curLen >= 2) {
        const trimW = curW - charW[i - 1];
        if (materialize) {
          chunks.push(chars.slice(curStart, i - 1).join(''));
          widths.push(trimW);
        }
        emitted++;
        curStart = i - 1;
        curW = charW[i - 1] + chW;
        continue;
      }
      if (materialize) {
        chunks.push(chars.slice(curStart, i).join(''));
        widths.push(curW);
      }
      emitted++;
      curStart = i;
      curW = chW;
    } else {
      curW = candW;
    }
  }
  const hasLast = curStart < n;
  if (materialize && hasLast) {
    chunks.push(chars.slice(curStart, n).join(''));
    widths.push(curW);
  }
  return materialize
    ? { chunks, widths }
    : { extraLines: emitted, lastW: hasLast ? curW : 0, hasLast };
}

function countUnicodeWrap(prep, size, maxW, firstIndent) {
  const { font, metrics, wordW, joinW, isCjkBreakable } = prep;
  const n = wordW.length;
  if (n === 0) return { lineCount: 0, overflowed: false };
  const scale = size / 1000;
  const avail0 = Math.max(24, maxW - firstIndent);
  let lineCount = 0;
  let curW = 0;
  let hasCur = false;
  let overflowed = false;
  for (let i = 0; i < n; i++) {
    const ww = wordW[i];
    const avail = lineCount === 0 ? avail0 : maxW;
    const candW = hasCur ? (curW + joinW[i] + ww) : ww;
    if (candW * scale <= avail) {
      curW = candW;
      hasCur = true;
      continue;
    }
    if (hasCur) lineCount++;
    const nextAvail = lineCount === 0 ? avail0 : maxW;
    if (ww * scale > nextAvail) {
      if (isCjkBreakable[i]) {
        const entry = ensureUnicodeTokenChars(prep, i);
        const sp = splitUnicodeTokenFast(entry, font, metrics, size, nextAvail, false);
        lineCount += sp.extraLines;
        curW = sp.lastW;
        hasCur = sp.hasLast;
        continue;
      }
      overflowed = true;
    }
    curW = ww;
    hasCur = true;
  }
  if (hasCur) lineCount++;
  return { lineCount, overflowed };
}

function materializeUnicodeWrap(prep, size, maxW, firstIndent, breakWords) {
  const { font, metrics, words, wordW, joinW, isCjkBreakable } = prep;
  const n = words.length;
  if (n === 0) return { lines: [], lineWidths1000: [], overflowed: false };
  const scale = size / 1000;
  const avail0 = Math.max(24, maxW - firstIndent);
  const lines = [];
  const lineWidths1000 = [];
  let cur = '';
  let curW = 0;
  let overflowed = false;
  for (let i = 0; i < n; i++) {
    const w = words[i];
    const ww = wordW[i];
    const avail = lines.length === 0 ? avail0 : maxW;
    const candW = cur ? (curW + joinW[i] + ww) : ww;
    if (candW * scale <= avail) {
      cur = cur ? `${cur} ${w}` : w;
      curW = candW;
      continue;
    }
    if (cur) {
      lines.push(cur);
      lineWidths1000.push(curW);
    }
    const nextAvail = lines.length === 0 ? avail0 : maxW;
    if (ww * scale > nextAvail) {
      if (breakWords || isCjkBreakable[i]) {
        const entry = ensureUnicodeTokenChars(prep, i);
        const { chunks, widths } = splitUnicodeTokenFast(entry, font, metrics, size, nextAvail, true);
        for (let j = 0; j < chunks.length - 1; j++) {
          lines.push(chunks[j]);
          lineWidths1000.push(widths[j]);
        }
        cur = chunks.length ? chunks[chunks.length - 1] : '';
        curW = widths.length ? widths[widths.length - 1] : 0;
        continue;
      }
      overflowed = true;
    }
    cur = w;
    curW = ww;
  }
  if (cur) {
    lines.push(cur);
    lineWidths1000.push(curW);
  }
  return { lines, lineWidths1000, overflowed };
}

function resolveWritingMode(block, targetLang = 'en') {
  if (typeof layoutMod.resolveOverlayWritingMode === 'function') {
    return layoutMod.resolveOverlayWritingMode(block, targetLang);
  }
  if (block?.writingMode !== 'vertical-rl') return 'horizontal-tb';
  const lang = String(targetLang || '').trim().toLowerCase();
  if (/^(?:ja|zh)(?:$|[-_])/.test(lang)) return 'vertical-rl';
  const w = Number(block?.box?.w) || 0;
  const h = Number(block?.box?.h) || 0;
  const sz = Number(block?.size) || 11;
  return (h > w * 2.5 && w < Math.max(44, sz * 3.5)) ? 'vertical-rl' : 'horizontal-tb';
}

function createCustomFontSession(pdfDoc, customFontBytes) {
  let checked = false;
  let parsed = null;
  let pdfFontPromise = null;
  const ensureParsed = () => {
    if (checked) return parsed;
    checked = true;
    if (customFontBytes && isSupportedTrueType(customFontBytes)) {
      try {
        parsed = parseTrueType(customFontBytes);
      } catch {
        parsed = null;
      }
    }
    return parsed;
  };
  return {
    canEncode(text) {
      const p = ensureParsed();
      if (!p) return false;
      return canUseVectorUnicodeFont(p, text);
    },
    async getPdfFont() {
      const p = ensureParsed();
      if (!p) return null;
      if (!pdfFontPromise) {
        pdfFontPromise = embedSubsetTrueType(pdfDoc, customFontBytes);
      }
      return await pdfFontPromise;
    },
  };
}

function clampByte(v, fb) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fb;
  return Math.max(0, Math.min(255, n));
}

function toRgb01(arr, fallback) {
  const valid = Array.isArray(arr) && arr.length === 3;
  const r = valid ? clampByte(arr[0], fallback[0]) : fallback[0];
  const g = valid ? clampByte(arr[1], fallback[1]) : fallback[1];
  const b = valid ? clampByte(arr[2], fallback[2]) : fallback[2];
  return [r / 255, g / 255, b / 255];
}

function pushOpsToPage(page, ops) {
  if (!ops.length) return;
  const chunk = 2048;
  if (ops.length <= chunk) {
    page.pushOperators(...ops);
    return;
  }
  for (let i = 0; i < ops.length; i += chunk) {
    page.pushOperators(...ops.slice(i, i + chunk));
  }
}

function embedFontSet(pdfDoc) {
  const embedded = Object.create(null);
  return {
    get(key) {
      let font = embedded[key];
      if (!font) {
        const std = STANDARD_FONT_BY_KEY[key];
        invariant(typeof std === 'string', `Unknown standard font key: ${key}`);
        font = pdfDoc.embedStandardFont(std);
        embedded[key] = font;
      }
      return font;
    },
  };
}

function pickFontKey(block, fontPref = 'auto') {
  const fam = block.kind === 'label'
    ? 'sans'
    : (fontPref === 'serif' || fontPref === 'sans' ? fontPref : (block.family || 'serif'));
  const bold = !!(block.bold || block.kind === 'label' || block.bg?.inverted);
  const italic = !!block.italic;
  if (fam === 'mono') return bold ? 'monoBold' : 'mono';
  if (fam === 'sans') {
    if (bold && italic) return 'sansBoldItalic';
    if (bold) return 'sansBold';
    if (italic) return 'sansItalic';
    return 'sans';
  }
  if (bold && italic) return 'serifBoldItalic';
  if (bold) return 'serifBold';
  if (italic) return 'serifItalic';
  return 'serif';
}

function pickFont(fonts, block, fontPref = 'auto') {
  return fonts.get(pickFontKey(block, fontPref));
}

function encodeFontText(font, metrics, str) {
  if (metrics.kind !== 'standard') return font.encodeText(str);
  let hex = '';
  for (let i = 0; i < str.length; i++) {
    const b = metrics.byteOf(str.charCodeAt(i));
    if (b < 0) return font.encodeText(str);
    hex += HEX_BYTE[b];
  }
  font.modified = true;
  return PDFHexString.of(hex);
}

function pushJustifiedLineOps(ops, line, { x, y, width, size, font, metrics }) {
  const words = line.split(' ').filter(Boolean);
  if (words.length <= 1) {
    ops.push(setTextMatrix(1, 0, 0, 1, x, y), showText(encodeFontText(font, metrics, line)));
    return;
  }
  const scale = size / 1000;
  const wordWidths = new Float64Array(words.length);
  let wordsW = 0;
  for (let i = 0; i < words.length; i++) {
    const ww = metrics.measure1000(words[i], font) * scale;
    wordWidths[i] = ww;
    wordsW += ww;
  }
  const gap = (width - wordsW) / (words.length - 1);
  if (gap <= 0 || gap > size * 1.4) {
    ops.push(setTextMatrix(1, 0, 0, 1, x, y), showText(encodeFontText(font, metrics, line)));
    return;
  }
  let cx = x;
  for (let i = 0; i < words.length; i++) {
    ops.push(setTextMatrix(1, 0, 0, 1, cx, y), showText(encodeFontText(font, metrics, words[i])));
    cx += wordWidths[i] + gap;
  }
}

function binarySearchSteppedSize(initSize, minSize, stepSize, fitsFn) {
  invariant(Number.isFinite(initSize) && Number.isFinite(minSize) && stepSize > 0, 'Invalid size search bounds');
  if (initSize <= minSize || fitsFn(initSize)) return initSize;
  const s1 = Math.max(minSize, +(initSize - stepSize).toFixed(2));
  const s1Cents = Math.round(s1 * 100);
  const minCents = Math.round(minSize * 100);
  const stepCents = Math.round(stepSize * 100);
  invariant(stepCents > 0, 'Invalid stepped size increment');
  const maxStep = Math.min(
    MAX_FIT_ITERS,
    1 + Math.max(0, Math.ceil((s1Cents - minCents) / stepCents))
  );
  const sizeAtStep = (k) => Math.max(minCents, s1Cents - (k - 1) * stepCents) / 100;
  let lo = 1;
  let hi = maxStep;
  let bestStep = maxStep;
  let iters = 0;
  while (lo <= hi && iters < MAX_FIT_ITERS) {
    iters++;
    const mid = (lo + hi) >>> 1;
    if (fitsFn(sizeAtStep(mid))) {
      bestStep = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  invariant(iters <= MAX_FIT_ITERS, 'Font size search exceeded MAX_FIT_ITERS');
  return sizeAtStep(bestStep);
}

function fitProseForPdf(b, font, maxH, isUnicode = false, preClean = null) {
  const pad = 2;
  const innerW = Math.max(12, (b.box?.w || 0) - pad * 2);
  const lh = Math.max(1.1, Math.min(1.55, b.lineHeight || 1.24));
  const indent = b.indent && b.indent > 0 && b.indent < innerW * 0.3 ? b.indent : 0;
  const rawSize = Number.isFinite(b.size) && b.size > 0 ? b.size : 10.5;
  const initSize = Math.max(MIN_PROSE_SIZE, Math.min(MAX_PROSE_SIZE, rawSize));
  const prep = isUnicode
    ? prepareUnicodeProse(preClean !== null ? preClean : sanitizeUnicodeForPdf(b.tr), font)
    : prepareWinAnsiProse(preClean !== null ? preClean : winAnsi(b.tr), font);
  const maxVert = maxH - pad + 1;

  const size = binarySearchSteppedSize(initSize, MIN_PROSE_SIZE, 0.4, (sz) => {
    const res = isUnicode
      ? countUnicodeWrap(prep, sz, innerW, indent)
      : countWinAnsiWrap(prep, sz, innerW, indent);
    return !res.overflowed && res.lineCount * sz * lh <= maxVert;
  });

  let wrapped = isUnicode
    ? materializeUnicodeWrap(prep, size, innerW, indent, false)
    : materializeWinAnsiWrap(prep, size, innerW, indent, false);
  if (wrapped.overflowed) {
    wrapped = isUnicode
      ? materializeUnicodeWrap(prep, size, innerW, indent, true)
      : materializeWinAnsiWrap(prep, size, innerW, indent, true);
  }
  return {
    size,
    lines: wrapped.lines,
    lineWidths1000: wrapped.lineWidths1000,
    lh,
    indent,
    innerW,
    pad,
    prep,
  };
}

async function drawBlockOverlays(pdfDoc, page, blocks, {
  ox,
  oy,
  pageH,
  fonts,
  fontPref = 'auto',
  mode = 'overlay',
  pageIndex = 0,
  renderUnicodeBlock = null,
  customFontSession = null,
  targetLang = 'en',
}) {
  invariant(
    Number.isFinite(ox) && Number.isFinite(oy) && Number.isFinite(pageH) && pageH > 0,
    'Invalid overlay page geometry'
  );
  const normBlocks = (blocks || []).map((b, idx) =>
    (b && b.id !== undefined && b.id !== null) ? b : { ...b, id: `__exp_${idx}` }
  );
  if (!normBlocks.length) return;

  let slack = null;
  const getSlack = () => {
    if (!slack) slack = layoutMod.computeSafeSlack(normBlocks, pageH);
    return slack;
  };

  const latinBlocks = [];
  const vectorUnicodeBlocks = [];
  const verticalWinAnsiBlocks = [];
  const unicodePlates = [];
  const cleanByBlock = new Map();
  let customPdfFont = null;

  const tryBuildUnicodePlate = async (b, boxW, boxH, writingMode) => {
    if (typeof renderUnicodeBlock !== 'function') return false;
    const maxH = boxH + (b.kind === 'prose' && writingMode !== 'vertical-rl' ? (getSlack().get(b.id) || 0) : 0);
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
      writingMode,
    };
    const rawPng = await renderUnicodeBlock(b, spec);
    const pngBytes = rawPng instanceof Uint8Array
      ? rawPng
      : (rawPng instanceof ArrayBuffer ? new Uint8Array(rawPng) : null);
    if (!pngBytes || pngBytes.byteLength === 0) return false;
    const image = await pdfDoc.embedPng(pngBytes);
    unicodePlates.push({ block: b, image, width: boxW, height: boxH });
    return true;
  };

  for (const b of normBlocks) {
    if (b?.preserve || b?.hidden === true) continue;
    if (!b?.tr || !String(b.tr).trim()) continue;
    const boxX = Number(b.box?.x);
    const boxY = Number(b.box?.y);
    const boxW = Number(b.box?.w);
    const boxH = Number(b.box?.h);
    if (!Number.isFinite(boxX) || !Number.isFinite(boxY) || !Number.isFinite(boxW) || !Number.isFinite(boxH)) continue;
    if (!(boxW > 0) || !(boxH > 0)) continue;

    const effWM = resolveWritingMode(b, targetLang);
    if (effWM === 'vertical-rl') {
      if (typeof renderUnicodeBlock === 'function') {
        await tryBuildUnicodePlate(b, boxW, boxH, 'vertical-rl');
      } else if (!needsUnicodePlate(b.tr)) {
        const clean = winAnsi(b.tr);
        if (clean.trim().length > 0) {
          cleanByBlock.set(b, clean);
          verticalWinAnsiBlocks.push(b);
        }
      }
      continue;
    }

    if (needsUnicodePlate(b.tr)) {
      if (customFontSession && customFontSession.canEncode(b.tr)) {
        if (!customPdfFont) {
          customPdfFont = await customFontSession.getPdfFont();
        }
        if (customPdfFont) {
          const clean = sanitizeUnicodeForPdf(b.tr);
          if (clean.length > 0) {
            cleanByBlock.set(b, clean);
            vectorUnicodeBlocks.push(b);
            continue;
          }
        }
      }
      await tryBuildUnicodePlate(b, boxW, boxH, 'horizontal-tb');
    } else {
      const clean = winAnsi(b.tr);
      if (clean.trim().length > 0) {
        cleanByBlock.set(b, clean);
        latinBlocks.push(b);
      }
    }
  }

  if (!latinBlocks.length && !vectorUnicodeBlocks.length && !verticalWinAnsiBlocks.length && !unicodePlates.length) {
    return;
  }

  const getSplitBandHeight = (b, defaultH) => {
    const split = b.bg?.splitBg;
    if (!split) return defaultH;
    const seamRatio = Math.max(0, Math.min(1, Number(split.seamRatio) || 0));
    const textRegion = split.textRegion || 'bottom';
    return Math.max(8, b.box.h * (textRegion === 'top' ? seamRatio : (1 - seamRatio)));
  };

  const fittedById = new Map();
  const layouts = new Map();
  for (const b of latinBlocks) {
    if (b.kind !== 'prose') continue;
    const font = pickFont(fonts, b, fontPref);
    const maxH = getSplitBandHeight(b, b.box.h + (getSlack().get(b.id) || 0));
    const fit = fitProseForPdf(b, font, maxH, false, cleanByBlock.get(b));
    fittedById.set(b.id, fit.size);
    layouts.set(b.id, { font, maxH, fit, coverH: b.box.h });
  }
  if (fittedById.size > 0) {
    const coordinated = layoutMod.coordinateTierSizes(latinBlocks, fittedById, 0.82);
    for (const b of latinBlocks) {
      if (b.kind !== 'prose') continue;
      const entry = layouts.get(b.id);
      const target = coordinated.get(b.id);
      if (entry && target !== undefined && Math.abs(target - entry.fit.size) > 0.05) {
        const { pad, innerW, lh, indent, prep } = entry.fit;
        let wrapped = materializeWinAnsiWrap(prep, target, innerW, indent, false);
        if (wrapped.overflowed) {
          wrapped = materializeWinAnsiWrap(prep, target, innerW, indent, true);
        }
        entry.fit = {
          size: target,
          lines: wrapped.lines,
          lineWidths1000: wrapped.lineWidths1000,
          lh,
          indent,
          innerW,
          pad,
          prep,
        };
      }
    }
  }

  const vecFittedById = new Map();
  const vectorLayouts = new Map();
  if (customPdfFont && vectorUnicodeBlocks.length) {
    for (const b of vectorUnicodeBlocks) {
      if (b.kind !== 'prose') continue;
      const maxH = getSplitBandHeight(b, b.box.h + (getSlack().get(b.id) || 0));
      const fit = fitProseForPdf(b, customPdfFont, maxH, true, cleanByBlock.get(b));
      vecFittedById.set(b.id, fit.size);
      vectorLayouts.set(b.id, { font: customPdfFont, maxH, fit, coverH: b.box.h });
    }
    if (vecFittedById.size > 0) {
      const vecCoord = layoutMod.coordinateTierSizes(vectorUnicodeBlocks, vecFittedById, 0.82);
      for (const b of vectorUnicodeBlocks) {
        if (b.kind !== 'prose') continue;
        const entry = vectorLayouts.get(b.id);
        const target = vecCoord.get(b.id);
        if (entry && target !== undefined && Math.abs(target - entry.fit.size) > 0.05) {
          const { pad, innerW, lh, indent, prep } = entry.fit;
          let wrapped = materializeUnicodeWrap(prep, target, innerW, indent, false);
          if (wrapped.overflowed) {
            wrapped = materializeUnicodeWrap(prep, target, innerW, indent, true);
          }
          entry.fit = {
            size: target,
            lines: wrapped.lines,
            lineWidths1000: wrapped.lineWidths1000,
            lh,
            indent,
            innerW,
            pad,
            prep,
          };
        }
      }
    }
  }

  const ops = [];
  const pageFontKeys = new Map();
  const getPageFontKey = (font) => {
    let key = pageFontKeys.get(font);
    if (!key) {
      key = page.node.newFontDictionary(font.name, font.ref);
      pageFontKeys.set(font, key);
    }
    return key;
  };

  let coverStateOpen = false;
  let lastFillR = -1;
  let lastFillG = -1;
  let lastFillB = -1;
  const pushCoverRect = (rx, ry, rw, rh, rgbArr, fallback) => {
    if (!coverStateOpen) {
      ops.push(pushGraphicsState());
      coverStateOpen = true;
    }
    const [r, g, bCol] = toRgb01(rgbArr, fallback);
    if (r !== lastFillR || g !== lastFillG || bCol !== lastFillB) {
      ops.push(setFillingRgbColor(r, g, bCol));
      lastFillR = r;
      lastFillG = g;
      lastFillB = bCol;
    }
    ops.push(rectangle(rx, ry, rw, rh), fill());
  };

  const drawCover = (b, coverH) => {
    const x = ox + b.box.x;
    const yTop = oy + pageH - b.box.y;
    const split = b.bg?.splitBg;
    if (split) {
      const seamRatio = Math.max(0, Math.min(1, Number(split.seamRatio) || 0));
      const topH = b.box.h * seamRatio;
      const botH = b.box.h - topH;
      pushCoverRect(x, yTop - topH, b.box.w, topH, split.top, [156, 159, 161]);
      pushCoverRect(x, yTop - b.box.h, b.box.w, botH, split.bottom, [255, 255, 255]);
      return;
    }
    pushCoverRect(x, yTop - coverH, b.box.w, coverH, b.bg?.bg, [252, 251, 248]);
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
  for (const b of vectorUnicodeBlocks) {
    let coverH = b.box.h;
    const entry = vectorLayouts.get(b.id);
    if (entry) {
      const neededH = entry.fit.lines.length * entry.fit.size * entry.fit.lh + entry.fit.pad * 2;
      if (neededH > b.box.h) coverH = Math.min(entry.maxH, neededH);
      entry.coverH = coverH;
    }
    drawCover(b, coverH);
  }
  for (const b of verticalWinAnsiBlocks) {
    drawCover(b, b.box.h);
  }
  for (const plate of unicodePlates) {
    drawCover(plate.block, plate.height);
  }
  if (coverStateOpen) {
    ops.push(popGraphicsState());
  }

  const drawHorizontalVectorBlock = (b, layoutMap, fontOverride, cleanLabelText) => {
    const x = ox + b.box.x;
    const w = b.box.w;
    const h = b.box.h;
    const yTop = oy + pageH - b.box.y;
    const [fgR, fgG, fgB] = toRgb01(b.bg?.fg, [22, 22, 24]);

    const split = b.bg?.splitBg;
    const seamRatio = split ? Math.max(0, Math.min(1, Number(split.seamRatio) || 0)) : 0;
    const textRegion = split ? (split.textRegion || 'bottom') : 'bottom';
    const bandTopY = split && textRegion === 'bottom' ? (yTop - h * seamRatio) : yTop;
    const bandH = split ? (textRegion === 'top' ? h * seamRatio : h * (1 - seamRatio)) : h;

    if (b.kind === 'label') {
      if (!cleanLabelText) return;
      const font = fontOverride || pickFont(fonts, b, fontPref);
      const metrics = getFontMetrics(font);
      const availH = Math.max(6, bandH);
      const minLabelSize = MIN_LABEL_SIZE;
      const maxW = Math.max(4, (w - 4) * 0.94);
      const rawSize = Number.isFinite(b.size) && b.size > 0 ? b.size : 10;
      let size = Math.max(minLabelSize, Math.min(MAX_LABEL_SIZE, rawSize * 1.05, availH * 0.84));
      const w1000 = metrics.measure1000(cleanLabelText, font);
      const curW = w1000 * (size / 1000);
      if (curW > maxW && curW > 0) {
        size = Math.max(minLabelSize, Math.floor((size * (maxW / curW)) * 100) / 100);
        let iters = 0;
        while (size > minLabelSize && w1000 * (size / 1000) > maxW && iters < MAX_FIT_ITERS) {
          size = Math.max(minLabelSize, +(size - 0.05).toFixed(2));
          iters++;
        }
      }
      const tw = w1000 * (size / 1000);
      const drawX = x + Math.max(0, Math.min(w - tw, (w - tw) / 2));
      const drawY = bandTopY - bandH / 2 - size * 0.34;
      const fontKey = getPageFontKey(font);
      ops.push(
        pushGraphicsState(),
        beginText(),
        setFillingRgbColor(fgR, fgG, fgB),
        setFontAndSize(fontKey, size),
        setTextMatrix(1, 0, 0, 1, drawX, drawY),
        showText(encodeFontText(font, metrics, cleanLabelText)),
        endText(),
        popGraphicsState()
      );
    } else {
      const entry = layoutMap.get(b.id);
      if (!entry) return;
      const { font, fit, coverH } = entry;
      const { size, lines, lineWidths1000, lh, indent, innerW, pad, prep } = fit;
      if (!lines.length) return;
      const metrics = prep.metrics;
      const proseH = split ? bandH : coverH;
      let y = bandTopY - pad - size * 0.86;
      const yFloor = bandTopY - proseH - 1;
      const fontKey = getPageFontKey(font);
      ops.push(
        pushGraphicsState(),
        beginText(),
        setFillingRgbColor(fgR, fgG, fgB),
        setFontAndSize(fontKey, size)
      );
      for (let idx = 0; idx < lines.length; idx++) {
        if (idx > 0 && y < yFloor) break;
        const line = lines[idx];
        const lineIndent = idx === 0 ? indent : 0;
        if (b.align === 'justify' && idx < lines.length - 1 && line.includes(' ')) {
          pushJustifiedLineOps(ops, line, {
            x: x + pad + lineIndent,
            y,
            width: innerW - lineIndent,
            size,
            font,
            metrics,
          });
        } else {
          let lx = x + pad + lineIndent;
          if (b.align === 'center' || b.align === 'right') {
            const lw = lineWidths1000[idx] * (size / 1000);
            if (b.align === 'center') lx = x + Math.max(pad, (w - lw) / 2);
            else lx = x + Math.max(pad, w - pad - lw);
          }
          ops.push(
            setTextMatrix(1, 0, 0, 1, lx, y),
            showText(encodeFontText(font, metrics, line))
          );
        }
        y -= size * lh;
      }
      ops.push(endText(), popGraphicsState());
    }
  };

  for (const b of latinBlocks) {
    const labelText = b.kind === 'label' ? (cleanByBlock.get(b) ?? winAnsi(b.tr)).replace(/\s+/g, ' ').trim() : '';
    if (b.kind === 'label' && !labelText) continue;
    drawHorizontalVectorBlock(b, layouts, null, labelText);
  }
  for (const b of vectorUnicodeBlocks) {
    const labelText = b.kind === 'label' ? (cleanByBlock.get(b) ?? sanitizeUnicodeForPdf(b.tr)) : '';
    if (b.kind === 'label' && !labelText) continue;
    drawHorizontalVectorBlock(b, vectorLayouts, customPdfFont, labelText);
  }
  for (const b of verticalWinAnsiBlocks) {
    const text = (cleanByBlock.get(b) ?? winAnsi(b.tr)).replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const x = ox + b.box.x;
    const w = b.box.w;
    const h = b.box.h;
    const yTop = oy + pageH - b.box.y;
    const [fgR, fgG, fgB] = toRgb01(b.bg?.fg, [22, 22, 24]);
    const font = pickFont(fonts, b, fontPref);
    const metrics = getFontMetrics(font);
    const pad = 2;
    const rawSize = Number.isFinite(b.size) && b.size > 0 ? b.size : 10;
    const initSize = Math.max(5.5, Math.min(MAX_VERTICAL_SIZE, rawSize, Math.max(6, w - pad * 2) * 0.85));
    const maxVertH = Math.max(8, h - pad * 2);
    const w1000 = metrics.measure1000(text, font);
    const size = binarySearchSteppedSize(initSize, MIN_VERTICAL_SIZE, 0.4, (sz) => w1000 * (sz / 1000) <= maxVertH);
    const fontKey = getPageFontKey(font);
    ops.push(
      pushGraphicsState(),
      beginText(),
      setFillingRgbColor(fgR, fgG, fgB),
      setFontAndSize(fontKey, size),
      setTextMatrix(0, -1, 1, 0, x + Math.max(pad, w / 2 - size * 0.34), yTop - pad),
      showText(encodeFontText(font, metrics, text)),
      endText(),
      popGraphicsState()
    );
  }

  pushOpsToPage(page, ops);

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

async function drawRotatedOverlay(pdfDoc, page, blocks, {
  box,
  angle,
  fonts,
  fontPref,
  mode = 'overlay',
  pageIndex = 0,
  renderUnicodeBlock = null,
  customFontSession = null,
  targetLang = 'en',
}) {
  if (angle === 0) {
    await drawBlockOverlays(pdfDoc, page, blocks, {
      ox: box.x,
      oy: box.y,
      pageH: box.height,
      fonts,
      fontPref,
      mode,
      pageIndex,
      renderUnicodeBlock,
      customFontSession,
      targetLang,
    });
    return;
  }
  invariant(angle === 90 || angle === 180 || angle === 270, `Invalid normalized rotation angle: ${angle}`);
  const { x: ox, y: oy, width: w, height: h } = box;
  const visH = (angle === 90 || angle === 270) ? w : h;
  let ctm;
  if (angle === 90) ctm = [0, 1, -1, 0, ox + w, oy];
  else if (angle === 180) ctm = [-1, 0, 0, -1, ox + w, oy + h];
  else ctm = [0, -1, 1, 0, ox, oy + h];
  page.pushOperators(pushGraphicsState(), concatTransformationMatrix(...ctm));
  try {
    await drawBlockOverlays(pdfDoc, page, blocks, {
      ox: 0,
      oy: 0,
      pageH: visH,
      fonts,
      fontPref,
      mode,
      pageIndex,
      renderUnicodeBlock,
      customFontSession,
      targetLang,
    });
  } finally {
    page.pushOperators(popGraphicsState());
  }
}

export async function exportPdf(originalBytes, pageMap, {
  mode = 'overlay',
  title = '',
  fontPref = 'auto',
  renderFallbackPage = null,
  pageCount = 0,
  renderUnicodeBlock = null,
  customFontBytes = null,
  targetLang = 'en',
} = {}) {
  try {
    const srcDoc = await PDFDocument.load(originalBytes, LOAD_OPTS);
    if (mode === 'spread') {
      return await buildSpread(srcDoc, pageMap, title, fontPref, renderUnicodeBlock, customFontBytes, targetLang);
    }

    if (title) srcDoc.setTitle(winAnsi(title));
    const fonts = embedFontSet(srcDoc);
    const customFontSession = createCustomFontSession(srcDoc, customFontBytes);
    const pages = srcDoc.getPages();
    for (let i = 0; i < pages.length; i++) {
      const blocks = getPageBlocksFor(pageMap, i + 1);
      if (!blocks?.length) continue;
      const page = pages[i];
      const box = page.getCropBox() || page.getMediaBox();
      const angle = normalizeRotation(page);
      await drawRotatedOverlay(srcDoc, page, blocks, {
        box,
        angle,
        fonts,
        fontPref,
        mode: 'overlay',
        pageIndex: i,
        renderUnicodeBlock,
        customFontSession,
        targetLang,
      });
    }
    const saved = await srcDoc.save(SAVE_OPTS);
    invariant(saved instanceof Uint8Array && saved.byteLength > 0, 'Exported PDF buffer is empty');
    return saved;
  } catch (err) {
    if (!renderFallbackPage || !pageCount) throw err;
    return await exportJpegFallback(pageCount, pageMap, {
      mode,
      title,
      fontPref,
      renderFallbackPage,
      renderUnicodeBlock,
      customFontBytes,
      targetLang,
    });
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

async function buildSpread(srcDoc, pageMap, title, fontPref, renderUnicodeBlock = null, customFontBytes = null, targetLang = 'en') {
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const fonts = embedFontSet(out);
  const customFontSession = createCustomFontSession(out, customFontBytes);
  const srcPages = srcDoc.getPages();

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
      await drawBlockOverlays(out, page, blocks, {
        ox: visW,
        oy: 0,
        pageH: visH,
        fonts,
        fontPref,
        mode: 'spread',
        pageIndex: i,
        renderUnicodeBlock,
        customFontSession,
        targetLang,
      });
    }
  }
  const saved = await out.save(SAVE_OPTS);
  invariant(saved instanceof Uint8Array && saved.byteLength > 0, 'Spread exported PDF buffer is empty');
  return saved;
}

async function exportJpegFallback(pageCount, pageMap, {
  mode = 'overlay',
  title,
  fontPref,
  renderFallbackPage,
  renderUnicodeBlock = null,
  customFontBytes = null,
  targetLang = 'en',
}) {
  invariant(Number.isInteger(pageCount) && pageCount > 0, 'Fallback export requires positive pageCount');
  invariant(typeof renderFallbackPage === 'function', 'Fallback export requires renderFallbackPage');
  const out = await PDFDocument.create();
  if (title) out.setTitle(winAnsi(title));
  const fonts = embedFontSet(out);
  const customFontSession = createCustomFontSession(out, customFontBytes);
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
      await drawBlockOverlays(out, page, blocks, {
        ox: isSpread ? width : 0,
        oy: 0,
        pageH: height,
        fonts,
        fontPref,
        mode,
        pageIndex: n - 1,
        renderUnicodeBlock,
        customFontSession,
        targetLang,
      });
    }
  }
  const saved = await out.save(SAVE_OPTS);
  invariant(saved instanceof Uint8Array && saved.byteLength > 0, 'Fallback exported PDF buffer is empty');
  return saved;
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
