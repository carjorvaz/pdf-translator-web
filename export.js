import {
  PDFDocument, StandardFonts, ParseSpeeds, PDFName,
} from './vendor/pdf-lib.esm.min.js';
import * as layoutMod from './layout.js';
import {
  isRtlLang,
  hasRtlChars,
  hasCjkChars,
} from './prompt.js';
import {
  NO_SPACE_COMPLEX_RE,
  isWhitespaceOrIgnorable,
  isViramaOrJoiner,
  isClusterExtendCp,
  parseTrueType,
  isParsedTrueType,
  needsComplexShaping,
  canUseVectorUnicodeFont,
  embedSubsetTrueType,
  splitBidiRuns,
  reorderBidiVisualRuns,
  resolveBaseDirection,
  encodeActualTextHex,
  includeShapedGlyph,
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
const SAVE_OPTS = { useObjectStreams: false, objectsPerTick: 1500, updateFieldAppearances: false };
const RAW_STREAM_COMPRESS_MIN_BYTES = 3400;
const FLATE_MIN_BYTES = 384;
const RAW_PUSH_BYTES = Uint8Array.of(113, 10);
const RAW_POP_BYTES = Uint8Array.of(81, 10);

const MIN_PROSE_SIZE = 5.5;
const MAX_PROSE_SIZE = 48;
const MIN_LABEL_SIZE = 2.0;
const MAX_LABEL_SIZE = 144;
const MIN_VERTICAL_SIZE = 5;
const MAX_VERTICAL_SIZE = 72;
const MAX_FIT_ITERS = 512;
const MAX_CP_WIDTH_CACHE = 8192;
const MAX_KERN_PAIR_CACHE = 4096;

const STANDARD_METRICS_CACHE = new Map();
const FONT_METRICS_WEAK = new WeakMap();
const HEX_DIGIT_CODES = Uint8Array.of(48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 65, 66, 67, 68, 69, 70);
const HEX_HI = new Uint8Array(256);
const HEX_LO = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  HEX_HI[i] = HEX_DIGIT_CODES[i >> 4];
  HEX_LO[i] = HEX_DIGIT_CODES[i & 15];
}

function pdfNameToken(nameOrStr) {
  return nameOrStr instanceof PDFName ? nameOrStr.toString() : PDFName.of(String(nameOrStr)).toString();
}

class StreamBuf {
  constructor(initialCap = 4096) {
    this.buf = new Uint8Array(initialCap);
    this.len = 0;
  }

  ensure(extra) {
    const need = this.len + extra;
    if (need <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    if (nextCap < need) nextCap = need;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len));
    this.buf = next;
  }

  writeByte(b) {
    if (this.len >= this.buf.length) this.ensure(1);
    this.buf[this.len++] = b;
  }

  writeAscii(str) {
    const n = str.length;
    if (n === 0) return;
    this.ensure(n);
    const buf = this.buf;
    let p = this.len;
    for (let i = 0; i < n; i++) buf[p++] = str.charCodeAt(i) & 0xFF;
    this.len = p;
  }

  writeNum(n) {
    if (!Number.isFinite(n)) {
      this.writeByte(48);
      return;
    }
    let scaled = Math.round(n * 10000);
    if (scaled === 0) {
      this.writeByte(48);
      return;
    }
    this.ensure(24);
    const b = this.buf;
    let p = this.len;
    if (scaled < 0) {
      b[p++] = 45;
      scaled = -scaled;
    }
    if (scaled > 9007199254740991) {
      this.len = p;
      this.writeAscii(Math.abs(n).toFixed(4));
      return;
    }
    let frac = scaled % 10000;
    let whole = (scaled - frac) / 10000;
    if (whole === 0) {
      b[p++] = 48;
    } else {
      const start = p;
      for (let it = 0; it < 20 && whole > 0; it++) {
        const d = whole % 10;
        b[p++] = 48 + d;
        whole = (whole - d) / 10;
      }
      for (let l = start, r = p - 1; l < r; l++, r--) {
        const t = b[l];
        b[l] = b[r];
        b[r] = t;
      }
    }
    if (frac > 0) {
      b[p++] = 46;
      let digits = 4;
      for (let it = 0; it < 3 && (frac % 10) === 0; it++) {
        frac = frac / 10;
        digits--;
      }
      const start = p;
      for (let k = digits - 1; k >= 0; k--) {
        const d = frac % 10;
        b[start + k] = 48 + d;
        frac = (frac - d) / 10;
      }
      p += digits;
    }
    this.len = p;
  }

  writeRgbFill(r, g, b) {
    this.writeNum(r);
    this.writeByte(32);
    this.writeNum(g);
    this.writeByte(32);
    this.writeNum(b);
    this.writeAscii(' rg\n');
  }

  writeRectFill(x, y, w, h) {
    this.writeNum(x);
    this.writeByte(32);
    this.writeNum(y);
    this.writeByte(32);
    this.writeNum(w);
    this.writeByte(32);
    this.writeNum(h);
    this.writeAscii(' re f\n');
  }

  writeCtm(a, b, c, d, tx, ty) {
    this.writeNum(a);
    this.writeByte(32);
    this.writeNum(b);
    this.writeByte(32);
    this.writeNum(c);
    this.writeByte(32);
    this.writeNum(d);
    this.writeByte(32);
    this.writeNum(tx);
    this.writeByte(32);
    this.writeNum(ty);
    this.writeAscii(' cm\n');
  }

  writeTm(a, b, c, d, x, y) {
    this.writeNum(a);
    this.writeByte(32);
    this.writeNum(b);
    this.writeByte(32);
    this.writeNum(c);
    this.writeByte(32);
    this.writeNum(d);
    this.writeByte(32);
    this.writeNum(x);
    this.writeByte(32);
    this.writeNum(y);
    this.writeAscii(' Tm\n');
  }

  writeTmTranslate(x, y) {
    this.writeAscii('1 0 0 1 ');
    this.writeNum(x);
    this.writeByte(32);
    this.writeNum(y);
    this.writeAscii(' Tm\n');
  }

  writeFontSize(fontToken, size) {
    this.writeAscii(fontToken);
    this.writeByte(32);
    this.writeNum(size);
    this.writeAscii(' Tf\n');
  }

  writeWordSpacing(tw) {
    this.writeNum(tw);
    this.writeAscii(' Tw\n');
  }

  writeTextRise(rise) {
    this.writeNum(rise);
    this.writeAscii(' Ts\n');
  }

  writeDo(xobjToken) {
    this.writeAscii(xobjToken);
    this.writeAscii(' Do\n');
  }

  writeEncodedTj(font, metrics, str) {
    if (metrics.kind === 'standard') {
      const n = str.length;
      this.ensure(n * 2 + 6);
      const startLen = this.len;
      const buf = this.buf;
      const cpToByte = metrics.cpToByte;
      const extraToByte = metrics.extraToByte;
      let p = startLen;
      buf[p++] = 60;
      let ok = true;
      for (let i = 0; i < n; i++) {
        const c = str.charCodeAt(i);
        const b = c < 256 ? cpToByte[c] : extraToByte.get(c);
        if (b === undefined || b < 0) {
          ok = false;
          break;
        }
        buf[p++] = HEX_HI[b];
        buf[p++] = HEX_LO[b];
      }
      if (ok) {
        buf[p++] = 62;
        buf[p++] = 32;
        buf[p++] = 84;
        buf[p++] = 106;
        buf[p++] = 10;
        this.len = p;
        font.modified = true;
        return;
      }
      this.len = startLen;
    }
    this.writeAscii(font.encodeText(str).toString());
    this.writeAscii(' Tj\n');
  }

  toBytes() {
    return this.len < this.buf.length - 512 ? this.buf.slice(0, this.len) : this.buf.subarray(0, this.len);
  }
}

function inspectLatinFast(raw) {
  const len = raw.length;
  let hasNonWs = false;
  for (let i = 0; i < len; i++) {
    const c = raw.charCodeAt(i);
    if (c < 32 || c > 126) return null;
    if (c > 32) hasNonWs = true;
  }
  return hasNonWs ? raw : '';
}

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] export: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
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

  const emb = font?.embedder;
  invariant(
    emb &&
    emb.encoding &&
    typeof emb.encoding.encodeUnicodeCodePoint === 'function' &&
    typeof emb.widthOfGlyph === 'function' &&
    emb.font &&
    typeof emb.font === 'object',
    'pdf-lib StandardFont embedder missing required metrics hooks'
  );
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
    cpToByte,
    extraToByte,
    spaceByte,
    trailSpaceKern,
    leadSpaceKern,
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
  const emb = font?.embedder;
  invariant(
    emb &&
    emb.font &&
    typeof emb.font.glyphForCodePoint === 'function' &&
    typeof emb.scale === 'number' &&
    Number.isFinite(emb.scale),
    'pdf-lib custom font embedder missing required font/scale hooks'
  );
  const parsedFont = emb.font;
  const scale = emb.scale;
  const cpWidths = new Map();
  const cpWidth = (cp) => {
    let w = cpWidths.get(cp);
    if (w === undefined) {
      w = (parsedFont.glyphForCodePoint(cp)?.advanceWidth || 0) * scale;
      if (cpWidths.size >= MAX_CP_WIDTH_CACHE) cpWidths.clear();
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
      if (cache.size >= MAX_KERN_PAIR_CACHE) cache.clear();
      cache.set(str, w);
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
        if (trailCache.size >= MAX_KERN_PAIR_CACHE) trailCache.clear();
        trailCache.set(lastCh, tk);
      }
      let lk = leadCache.get(firstCh);
      if (lk === undefined) {
        lk = measure1000(` ${firstCh}`) - spaceW - measure1000(firstCh);
        if (leadCache.size >= MAX_KERN_PAIR_CACHE) leadCache.clear();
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
  if (!cleanText) {
    return { font, metrics, words: [], wordW: [], joinW: [] };
  }
  if (metrics.kind === 'standard') {
    const { cpToByte, extraToByte, widths, hasKerning, kernRows, spaceW, trailSpaceKern, leadSpaceKern } = metrics;
    const len = cleanText.length;
    const words = [];
    const wordW = [];
    const joinW = [];
    let prevLastB = -1;
    let i = 0;
    for (let guard = 0; guard <= len && i < len; guard++) {
      for (; i < len; i++) {
        const c = cleanText.charCodeAt(i);
        if (c !== 32 && (c < 9 || c > 13) && c !== 160) break;
      }
      if (i >= len) break;
      const start = i;
      let total = 0;
      let prevB = -1;
      let firstB = -1;
      let fallback = false;
      for (; i < len; i++) {
        const c = cleanText.charCodeAt(i);
        if (c === 32 || (c >= 9 && c <= 13) || c === 160) break;
        if (fallback) continue;
        const b = c < 256 ? cpToByte[c] : extraToByte.get(c);
        if (b === undefined || b < 0) {
          fallback = true;
          continue;
        }
        if (firstB < 0) firstB = b;
        total += widths[b];
        if (hasKerning && prevB >= 0) {
          const row = kernRows[prevB];
          if (row) total += row[b];
        }
        prevB = b;
      }
      const word = cleanText.slice(start, i);
      if (fallback) {
        total = metrics.measure1000(word, font);
        firstB = metrics.byteOf(word.charCodeAt(0));
        prevB = metrics.byteOf(word.charCodeAt(word.length - 1));
      }
      if (words.length === 0) {
        joinW.push(0);
      } else if (!hasKerning) {
        joinW.push(spaceW);
      } else {
        const tk = prevLastB >= 0 ? trailSpaceKern[prevLastB] : 0;
        const lk = firstB >= 0 ? leadSpaceKern[firstB] : 0;
        joinW.push(spaceW + tk + lk);
      }
      words.push(word);
      wordW.push(total);
      prevLastB = prevB;
    }
    return { font, metrics, words, wordW, joinW };
  }
  const words = cleanText.split(/\s+/).filter(Boolean);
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
  if (n === 0) return { lines: [], lineWidths1000: [], lineWordsW1000: [], lineSpaceCounts: [], overflowed: false };
  const scale = size / 1000;
  const avail0 = Math.max(24, maxW - firstIndent);
  const lines = [];
  const lineWidths1000 = [];
  const lineWordsW1000 = [];
  const lineSpaceCounts = [];
  let cur = '';
  let curW = 0;
  let curWordsW = 0;
  let curSpaces = 0;
  let overflowed = false;
  for (let i = 0; i < n; i++) {
    const w = words[i];
    const ww = wordW[i];
    const avail = lines.length === 0 ? avail0 : maxW;
    const candW = cur ? (curW + joinW[i] + ww) : ww;
    if (candW * scale <= avail) {
      if (cur) {
        cur = `${cur} ${w}`;
        curWordsW += ww;
        curSpaces++;
      } else {
        cur = w;
        curWordsW = ww;
        curSpaces = 0;
      }
      curW = candW;
    } else {
      if (cur) {
        lines.push(cur);
        lineWidths1000.push(curW);
        lineWordsW1000.push(curWordsW);
        lineSpaceCounts.push(curSpaces);
      }
      const nextAvail = lines.length === 0 ? avail0 : maxW;
      if (ww * scale > nextAvail) {
        overflowed = true;
        if (breakWords) {
          const { chunks, widths } = splitLongWordFast(w, font, metrics, size, nextAvail);
          for (let j = 0; j < chunks.length - 1; j++) {
            lines.push(chunks[j]);
            lineWidths1000.push(widths[j]);
            lineWordsW1000.push(widths[j]);
            lineSpaceCounts.push(0);
          }
          cur = chunks.length ? chunks[chunks.length - 1] : '';
          curW = widths.length ? widths[widths.length - 1] : 0;
          curWordsW = curW;
          curSpaces = 0;
          continue;
        }
      }
      cur = w;
      curW = ww;
      curWordsW = ww;
      curSpaces = 0;
    }
  }
  if (cur) {
    lines.push(cur);
    lineWidths1000.push(curW);
    lineWordsW1000.push(curWordsW);
    lineSpaceCounts.push(curSpaces);
  }
  return { lines, lineWidths1000, lineWordsW1000, lineSpaceCounts, overflowed };
}

const KINSOKU_NO_LINE_START = new Set([
  '。', '、', '．', '，', '！', '？', '）', '」', '』', '】', '》', '〉',
  '・', 'ー', '々', ':', ';', ',', '.', '!', '?', ')', ']', '}', '»', '”', '’',
]);

export function sanitizeUnicodeForPdf(text, opts = {}) {
  const stripRe = opts?.preserveJoiners ? /[\u00AD\u200B\uFEFF]/g : /[\u00AD\u200B\u200C\u200D\uFEFF]/g;
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(stripRe, '')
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
    if (hasCjkChars(words[i])) isCjkBreakable[i] = 1;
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

const MAX_SHAPED_GLYPHS_PER_LINE = 16384;
const MAX_SHAPED_CACHE = 4096;

function resolveShapeRunFn(shaper) {
  if (typeof shaper === 'function') return shaper;
  if (shaper && typeof shaper.shapeRun === 'function') {
    return (fontBytes, text, opts) => shaper.shapeRun(fontBytes, text, opts);
  }
  return null;
}

function splitGraphemeClusters(word) {
  const s = String(word || '');
  const clusters = [];
  let cur = '';
  let prevCp = -1;
  for (let pos = 0; pos < s.length;) {
    const cp = s.codePointAt(pos);
    const step = cp > 0xFFFF ? 2 : 1;
    const ch = s.slice(pos, pos + step);
    if (cur && (isClusterExtendCp(cp) || isViramaOrJoiner(prevCp))) {
      cur += ch;
    } else {
      if (cur) clusters.push(cur);
      cur = ch;
    }
    prevCp = cp;
    pos += step;
  }
  if (cur) clusters.push(cur);
  return clusters;
}

function validateAndAnnotateShapedRun(rawGlyphs, runText, direction, parsed) {
  if (!Array.isArray(rawGlyphs) || rawGlyphs.length > MAX_SHAPED_GLYPHS_PER_LINE) return null;
  if (rawGlyphs.length === 0) {
    if (!isWhitespaceOrIgnorable(runText)) return null;
    return { glyphs: [], totalAdvUnits: 0 };
  }

  const numGlyphs = parsed.numGlyphs;
  const textLen = runText.length;
  const raw = new Array(rawGlyphs.length);
  for (let i = 0; i < rawGlyphs.length; i++) {
    const g = rawGlyphs[i];
    if (!g || typeof g !== 'object') return null;
    const gid = g.gid;
    if (!Number.isInteger(gid) || gid < 0 || gid >= numGlyphs) return null;
    const xAdvance = Number(g.xAdvance);
    const yAdvance = g.yAdvance === undefined ? 0 : Number(g.yAdvance);
    const xOffset = g.xOffset === undefined ? 0 : Number(g.xOffset);
    const yOffset = g.yOffset === undefined ? 0 : Number(g.yOffset);
    if (!Number.isFinite(xAdvance) || !Number.isFinite(yAdvance) || !Number.isFinite(xOffset) || !Number.isFinite(yOffset)) {
      return null;
    }
    const cluster = Number.isInteger(g.cluster) ? Math.max(0, Math.min(textLen, g.cluster)) : 0;
    raw[i] = { gid, cluster, xAdvance, yAdvance, xOffset, yOffset, skipGlyph: false, unicode: '' };
  }

  const groups = [];
  for (let i = 0; i < raw.length;) {
    const c = raw[i].cluster;
    let j = i + 1;
    while (j < raw.length && raw[j].cluster === c) j++;
    groups.push({ cluster: c, startIdx: i, endIdx: j });
    i = j;
  }

  const isRtl = direction === 'rtl';
  for (let gi = 0; gi < groups.length; gi++) {
    const grp = groups[gi];
    let sliceStart = grp.cluster;
    let sliceEnd = textLen;
    if (groups.length === 1) {
      sliceStart = 0;
      sliceEnd = textLen;
    } else if (isRtl) {
      sliceEnd = gi === 0 ? textLen : groups[gi - 1].cluster;
    } else {
      sliceEnd = gi + 1 < groups.length ? groups[gi + 1].cluster : textLen;
    }
    if (sliceEnd < sliceStart) {
      const tmp = sliceStart;
      sliceStart = sliceEnd;
      sliceEnd = tmp;
    }
    sliceStart = Math.max(0, Math.min(textLen, sliceStart));
    sliceEnd = Math.max(sliceStart, Math.min(textLen, sliceEnd));
    const clusterText = runText.slice(sliceStart, sliceEnd);

    const active = [];
    for (let k = grp.startIdx; k < grp.endIdx; k++) {
      const item = raw[k];
      if (item.gid === 0) {
        if (!isWhitespaceOrIgnorable(clusterText)) return null;
        item.skipGlyph = true;
      } else {
        active.push(item);
      }
    }

    if (active.length === 1) {
      active[0].unicode = clusterText;
    } else if (active.length > 1 && clusterText.length > 0) {
      const cps = [];
      for (let p = 0; p < clusterText.length;) {
        const cp = clusterText.codePointAt(p);
        cps.push(cp);
        p += cp > 0xFFFF ? 2 : 1;
      }
      const usedCp = new Uint8Array(cps.length);
      const matched = new Uint8Array(active.length);
      for (let ai = 0; ai < active.length; ai++) {
        const g = active[ai];
        for (let ci = 0; ci < cps.length; ci++) {
          if (usedCp[ci]) continue;
          if (parsed.glyphForCodePoint(cps[ci]).id === g.gid) {
            g.unicode = String.fromCodePoint(cps[ci]);
            usedCp[ci] = 1;
            matched[ai] = 1;
            break;
          }
        }
      }
      let rem = '';
      for (let ci = 0; ci < cps.length; ci++) {
        if (!usedCp[ci]) rem += String.fromCodePoint(cps[ci]);
      }
      if (rem) {
        let assigned = false;
        for (let ai = 0; ai < active.length; ai++) {
          if (!matched[ai]) {
            active[ai].unicode = rem;
            assigned = true;
            break;
          }
        }
        if (!assigned) active[0].unicode += rem;
      }
    }
  }

  let totalAdvUnits = 0;
  for (let i = 0; i < raw.length; i++) totalAdvUnits += raw[i].xAdvance;
  if (!Number.isFinite(totalAdvUnits) || totalAdvUnits < 0) return null;
  return { glyphs: raw, totalAdvUnits };
}

function createCustomFontSession(pdfDoc, customFontBytes, shaper = null, preParsedFont = null) {
  let checked = false;
  let parsed = null;
  if (preParsedFont !== null && preParsedFont !== undefined) {
    invariant(
      Boolean(customFontBytes) && isParsedTrueType(preParsedFont, customFontBytes),
      'exportPdf received invalid or mismatched parsedFont'
    );
    checked = true;
    parsed = preParsedFont;
  }
  let pdfFontPromise = null;
  const shapeRunFn = resolveShapeRunFn(shaper);
  const runCache = new Map();

  const ensureParsed = () => {
    if (checked) return parsed;
    checked = true;
    if (customFontBytes) {
      try {
        parsed = parseTrueType(customFontBytes);
      } catch {
        parsed = null;
      }
    }
    return parsed;
  };
  return {
    getParsed() {
      return ensureParsed();
    },
    hasShaper() {
      return shapeRunFn !== null && ensureParsed() !== null;
    },
    canEncode(text) {
      const p = ensureParsed();
      if (!p) return false;
      return canUseVectorUnicodeFont(p, text);
    },
    canShape(text) {
      if (!shapeRunFn) return false;
      const p = ensureParsed();
      if (!p) return false;
      return canUseVectorUnicodeFont(p, text, { hasShaper: true });
    },
    async shapeRun(text, { direction = 'ltr', script = 'Zyyy' } = {}) {
      if (!shapeRunFn) return null;
      const p = ensureParsed();
      if (!p) return null;
      const dir = direction === 'rtl' ? 'rtl' : 'ltr';
      const scr = typeof script === 'string' && script ? script : 'Zyyy';
      const key = `${dir}|${scr}|${text}`;
      if (runCache.has(key)) return runCache.get(key);
      let validated = null;
      try {
        const raw = await shapeRunFn(customFontBytes, text, { direction: dir, script: scr });
        validated = validateAndAnnotateShapedRun(raw, text, dir, p);
      } catch {
        validated = null;
      }
      if (runCache.size < MAX_SHAPED_CACHE) runCache.set(key, validated);
      return validated;
    },
    async getPdfFont() {
      const p = ensureParsed();
      if (!p) return null;
      if (!pdfFontPromise) {
        pdfFontPromise = embedSubsetTrueType(pdfDoc, customFontBytes, { parsedFont: p });
      }
      return await pdfFontPromise;
    },
  };
}

async function shapeLogicalLine(lineText, baseDir, customFontSession) {
  const text = String(lineText || '');
  if (!text) return { text: '', visualRuns: [], totalAdvUnits: 0 };
  const logicalRuns = splitBidiRuns(text, baseDir);
  const visualRuns = reorderBidiVisualRuns(logicalRuns, baseDir);
  const shapedVisualRuns = new Array(visualRuns.length);
  let totalAdvUnits = 0;
  let glyphCount = 0;
  for (let i = 0; i < visualRuns.length; i++) {
    const run = visualRuns[i];
    const shaped = await customFontSession.shapeRun(run.text, {
      direction: run.direction,
      script: run.script,
    });
    if (!shaped) return null;
    glyphCount += shaped.glyphs.length;
    if (glyphCount > MAX_SHAPED_GLYPHS_PER_LINE) return null;
    totalAdvUnits += shaped.totalAdvUnits;
    shapedVisualRuns[i] = {
      text: run.text,
      direction: run.direction,
      script: run.script,
      glyphs: shaped.glyphs,
      totalAdvUnits: shaped.totalAdvUnits,
    };
  }
  if (!Number.isFinite(totalAdvUnits) || totalAdvUnits < 0) return null;
  return { text, visualRuns: shapedVisualRuns, totalAdvUnits };
}

async function prepareShapedProse(cleanText, baseDir, customFontSession) {
  const parsed = customFontSession.getParsed();
  if (!parsed) return null;
  const upem = parsed.unitsPerEm;
  const words = cleanText ? cleanText.split(' ').filter(Boolean) : [];
  const n = words.length;
  const wordUnits = new Float64Array(n);
  const isNoSpaceBreakable = new Uint8Array(n);

  let spaceUnits = parsed.glyphForCodePoint(32)?.advanceWidth || Math.round(upem * 0.25);
  const shapedSpace = await customFontSession.shapeRun(' ', { direction: baseDir, script: 'Zyyy' });
  if (shapedSpace && shapedSpace.totalAdvUnits > 0) spaceUnits = shapedSpace.totalAdvUnits;

  for (let i = 0; i < n; i++) {
    const shapedWord = await shapeLogicalLine(words[i], baseDir, customFontSession);
    if (!shapedWord) return null;
    wordUnits[i] = shapedWord.totalAdvUnits;
    if (NO_SPACE_COMPLEX_RE.test(words[i])) isNoSpaceBreakable[i] = 1;
  }
  return { words, wordUnits, spaceUnits, isNoSpaceBreakable, baseDir, upem };
}

function countShapedWrap(prep, size, maxW, firstIndent) {
  const { wordUnits, spaceUnits, isNoSpaceBreakable, upem } = prep;
  const n = wordUnits.length;
  if (n === 0) return { lineCount: 0, overflowed: false };
  const scale = size / upem;
  const avail0 = Math.max(24, maxW - firstIndent);
  let lineCount = 0;
  let curW = 0;
  let hasCur = false;
  let overflowed = false;
  for (let i = 0; i < n; i++) {
    const ww = wordUnits[i];
    const avail = lineCount === 0 ? avail0 : maxW;
    const candW = hasCur ? (curW + spaceUnits + ww) : ww;
    if (candW * scale <= avail) {
      curW = candW;
      hasCur = true;
      continue;
    }
    if (hasCur) lineCount++;
    const nextAvail = lineCount === 0 ? avail0 : maxW;
    if (ww * scale > nextAvail) {
      if (isNoSpaceBreakable[i]) {
        const est = Math.max(1, Math.ceil((ww * scale) / nextAvail));
        lineCount += est - 1;
        curW = (ww / est);
        hasCur = true;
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

async function splitLongShapedWord(word, baseDir, upem, size, maxW, customFontSession) {
  const clusters = splitGraphemeClusters(word);
  if (clusters.length <= 1) return [word];
  const scale = size / upem;
  const chunks = [];
  let cur = '';
  for (let i = 0; i < clusters.length; i++) {
    const cand = cur + clusters[i];
    const shaped = await shapeLogicalLine(cand, baseDir, customFontSession);
    if (!shaped) return null;
    if (cur && shaped.totalAdvUnits * scale > maxW) {
      chunks.push(cur);
      cur = clusters[i];
    } else {
      cur = cand;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

async function materializeShapedWrap(prep, size, maxW, firstIndent, breakWords, customFontSession) {
  const { words, wordUnits, spaceUnits, isNoSpaceBreakable, baseDir, upem } = prep;
  const n = words.length;
  if (n === 0) return { lines: [], overflowed: false };
  const scale = size / upem;
  const avail0 = Math.max(24, maxW - firstIndent);
  const rawLines = [];
  let cur = '';
  let curW = 0;
  let overflowed = false;
  for (let i = 0; i < n; i++) {
    const w = words[i];
    const ww = wordUnits[i];
    const avail = rawLines.length === 0 ? avail0 : maxW;
    const candW = cur ? (curW + spaceUnits + ww) : ww;
    if (candW * scale <= avail) {
      cur = cur ? `${cur} ${w}` : w;
      curW = candW;
      continue;
    }
    if (cur) rawLines.push(cur);
    const nextAvail = rawLines.length === 0 ? avail0 : maxW;
    if (ww * scale > nextAvail) {
      if (breakWords || isNoSpaceBreakable[i]) {
        const chunks = await splitLongShapedWord(w, baseDir, upem, size, nextAvail, customFontSession);
        if (!chunks) return null;
        for (let j = 0; j < chunks.length - 1; j++) rawLines.push(chunks[j]);
        cur = chunks.length ? chunks[chunks.length - 1] : '';
        if (cur) {
          const tailShaped = await shapeLogicalLine(cur, baseDir, customFontSession);
          if (!tailShaped) return null;
          curW = tailShaped.totalAdvUnits;
        } else {
          curW = 0;
        }
        continue;
      }
      overflowed = true;
    }
    cur = w;
    curW = ww;
  }
  if (cur) rawLines.push(cur);

  const lines = new Array(rawLines.length);
  for (let i = 0; i < rawLines.length; i++) {
    const shapedLine = await shapeLogicalLine(rawLines[i], baseDir, customFontSession);
    if (!shapedLine) return null;
    lines[i] = shapedLine;
  }
  return { lines, overflowed };
}

async function fitShapedProseForPdf(b, maxH, cleanText, baseDir, customFontSession) {
  const pad = 2;
  const innerW = Math.max(12, (b.box?.w || 0) - pad * 2);
  const lh = Math.max(1.1, Math.min(1.55, b.lineHeight || 1.24));
  const indent = b.indent && b.indent > 0 && b.indent < innerW * 0.3 ? b.indent : 0;
  const rawSize = Number.isFinite(b.size) && b.size > 0 ? b.size : 10.5;
  const initSize = Math.max(MIN_PROSE_SIZE, Math.min(MAX_PROSE_SIZE, rawSize));
  const prep = await prepareShapedProse(cleanText, baseDir, customFontSession);
  if (!prep) return null;
  const maxVert = maxH - pad + 1;

  const size = binarySearchSteppedSize(initSize, MIN_PROSE_SIZE, 0.4, (sz) => {
    const res = countShapedWrap(prep, sz, innerW, indent);
    return !res.overflowed && res.lineCount * sz * lh <= maxVert;
  });

  let wrapped = await materializeShapedWrap(prep, size, innerW, indent, false, customFontSession);
  if (!wrapped) return null;
  if (wrapped.overflowed) {
    wrapped = await materializeShapedWrap(prep, size, innerW, indent, true, customFontSession);
    if (!wrapped) return null;
  }
  return {
    size,
    lines: wrapped.lines,
    lh,
    indent,
    innerW,
    pad,
    prep,
    baseDir,
  };
}

function pushShapedLineOps(streamBuf, {
  shapedLine,
  x,
  y,
  boxW,
  size,
  fontToken,
  curFontSize,
  pdfFont,
  parsed,
}) {
  const upem = parsed.unitsPerEm;
  let effSize = size;
  const maxFitW = Math.max(0.5, boxW * 0.995);
  if (shapedLine.totalAdvUnits > 0 && shapedLine.totalAdvUnits * (effSize / upem) > maxFitW) {
    effSize = Math.max(0.1, (maxFitW * upem) / shapedLine.totalAdvUnits);
  }
  invariant(
    Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(effSize) && effSize > 0,
    'Invalid shaped line placement parameters'
  );

  if (Math.abs(effSize - curFontSize) > 1e-4) {
    streamBuf.writeFontSize(fontToken, effSize);
    curFontSize = effSize;
  }

  streamBuf.writeTmTranslate(x, y);
  streamBuf.writeAscii('/Span << /ActualText <');
  streamBuf.writeAscii(encodeActualTextHex(shapedLine.text));
  streamBuf.writeAscii('> >> BDC\n');

  let curRise = 0;
  let penYUnits = 0;
  let adjCarry = 0;
  let inTj = false;
  let inHex = false;
  let emittedAdv1000 = 0;
  let glyphCount = 0;

  const openTj = () => {
    if (!inTj) {
      streamBuf.writeByte(91);
      inTj = true;
    }
  };

  const openHex = () => {
    openTj();
    if (!inHex) {
      streamBuf.writeByte(60);
      inHex = true;
    }
  };

  const closeHex = () => {
    if (inHex) {
      streamBuf.writeByte(62);
      inHex = false;
    }
  };

  const writeTjAdj = (adj) => {
    openTj();
    closeHex();
    streamBuf.writeByte(32);
    streamBuf.writeNum(adj);
    streamBuf.writeByte(32);
  };

  const flushTj = () => {
    if (!inTj) return;
    closeHex();
    streamBuf.writeAscii('] TJ\n');
    inTj = false;
  };

  for (let ri = 0; ri < shapedLine.visualRuns.length; ri++) {
    const run = shapedLine.visualRuns[ri];
    const glyphs = run.glyphs;
    for (let gi = 0; gi < glyphs.length; gi++) {
      glyphCount++;
      invariant(glyphCount <= MAX_SHAPED_GLYPHS_PER_LINE, 'Shaped line exceeded MAX_SHAPED_GLYPHS_PER_LINE');
      const g = glyphs[gi];
      const targetRisePt = +(((penYUnits + g.yOffset) * (effSize / upem)).toFixed(3));
      if (Math.abs(targetRisePt - curRise) > 1e-4) {
        flushTj();
        streamBuf.writeTextRise(targetRisePt);
        curRise = targetRisePt;
      }
      if (g.skipGlyph) {
        if (g.xAdvance !== 0) {
          const exactAdj = (-g.xAdvance * 1000) / upem + adjCarry;
          const adj = Math.round(exactAdj);
          adjCarry = exactAdj - adj;
          if (adj !== 0) {
            writeTjAdj(adj);
            emittedAdv1000 -= adj;
          }
        }
        penYUnits += g.yAdvance;
        continue;
      }
      const reg = includeShapedGlyph(pdfFont, g.gid, g.unicode);
      const hmtxAdv = reg.advanceWidth;
      const hmtx1000 = (hmtxAdv * 1000) / upem;
      if (g.xOffset !== 0) {
        const exactPre = (-g.xOffset * 1000) / upem + adjCarry;
        const preAdj = Math.round(exactPre);
        adjCarry = exactPre - preAdj;
        if (preAdj !== 0) {
          writeTjAdj(preAdj);
          emittedAdv1000 -= preAdj;
        }
      }
      openHex();
      streamBuf.writeAscii(reg.hex);
      emittedAdv1000 += hmtx1000;
      const exactPost = ((hmtxAdv - g.xAdvance + g.xOffset) * 1000) / upem + adjCarry;
      const postAdj = Math.round(exactPost);
      adjCarry = exactPost - postAdj;
      if (postAdj !== 0) {
        writeTjAdj(postAdj);
        emittedAdv1000 -= postAdj;
      }
      penYUnits += g.yAdvance;
    }
  }

  flushTj();
  if (Math.abs(curRise) > 1e-4) {
    streamBuf.writeAscii('0 Ts\n');
  }
  streamBuf.writeAscii('EMC\n');

  const emittedAdvPt = emittedAdv1000 * (effSize / 1000);
  invariant(
    Number.isFinite(emittedAdvPt) && emittedAdvPt <= boxW + 0.05,
    `Shaped TJ advance ${emittedAdvPt} exceeded box width ${boxW}`
  );
  return curFontSize;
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

function patchRawGStateStreams(ctx) {
  invariant(
    ctx &&
    typeof ctx.obj === 'function' &&
    typeof ctx.register === 'function' &&
    typeof ctx.stream === 'function' &&
    typeof ctx.flateStream === 'function' &&
    typeof ctx.getPushGraphicsStateContentStream === 'function' &&
    typeof ctx.getPopGraphicsStateContentStream === 'function',
    'pdf-lib PDFContext missing required stream/gstate hooks'
  );
  ctx.getPushGraphicsStateContentStream = function getRawPushGraphicsStateContentStream() {
    if (this.pushGraphicsStateContentStreamRef) return this.pushGraphicsStateContentStreamRef;
    const stream = this.stream(RAW_PUSH_BYTES);
    this.pushGraphicsStateContentStreamRef = this.register(stream);
    return this.pushGraphicsStateContentStreamRef;
  };
  ctx.getPopGraphicsStateContentStream = function getRawPopGraphicsStateContentStream() {
    if (this.popGraphicsStateContentStreamRef) return this.popGraphicsStateContentStreamRef;
    const stream = this.stream(RAW_POP_BYTES);
    this.popGraphicsStateContentStreamRef = this.register(stream);
    return this.popGraphicsStateContentStreamRef;
  };
  const origFlateStream = ctx.flateStream;
  ctx.flateStream = function fastFlateStream(contents, dict) {
    if (contents && typeof contents.length === 'number' && contents.length <= FLATE_MIN_BYTES && !(dict && dict.Filter)) {
      return this.stream(contents, dict);
    }
    return origFlateStream.call(this, contents, dict);
  };
}

function pushStreamToPage(page, streamBuf) {
  if (!streamBuf || streamBuf.len === 0) return;
  invariant(
    page &&
    page.doc &&
    page.doc.context &&
    page.node &&
    typeof page.node.addContentStream === 'function',
    'pdf-lib PDFPage missing required node.addContentStream hook'
  );
  const ctx = page.doc.context;
  const bytes = streamBuf.toBytes();
  const stream = bytes.length > RAW_STREAM_COMPRESS_MIN_BYTES
    ? ctx.flateStream(bytes)
    : ctx.stream(bytes);
  page.node.addContentStream(ctx.register(stream));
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

function writeJustifiedLinePerWord(streamBuf, line, { x, y, width, size, font, metrics }) {
  const words = line.split(' ').filter(Boolean);
  if (words.length <= 1) {
    streamBuf.writeTmTranslate(x, y);
    streamBuf.writeEncodedTj(font, metrics, line);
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
    streamBuf.writeTmTranslate(x, y);
    streamBuf.writeEncodedTj(font, metrics, line);
    return;
  }
  let cx = x;
  for (let i = 0; i < words.length; i++) {
    streamBuf.writeTmTranslate(cx, y);
    streamBuf.writeEncodedTj(font, metrics, words[i]);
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
    lineWordsW1000: wrapped.lineWordsW1000 || null,
    lineSpaceCounts: wrapped.lineSpaceCounts || null,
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
  ctm = null,
  prefixBuf = null,
}) {
  invariant(
    Number.isFinite(ox) && Number.isFinite(oy) && Number.isFinite(pageH) && pageH > 0,
    'Invalid overlay page geometry'
  );
  const normBlocks = (blocks || []).map((b, idx) =>
    (b && b.id !== undefined && b.id !== null) ? b : { ...b, id: `__exp_${idx}` }
  );
  if (!normBlocks.length) {
    if (prefixBuf && prefixBuf.len > 0) pushStreamToPage(page, prefixBuf);
    return;
  }

  let slack = null;
  const getSlack = () => {
    if (!slack) slack = layoutMod.computeSafeSlack(normBlocks, pageH);
    return slack;
  };

  const latinBlocks = [];
  const vectorUnicodeBlocks = [];
  const shapedUnicodeBlocks = [];
  const verticalWinAnsiBlocks = [];
  const unicodePlates = [];
  const cleanByBlock = new Map();
  const shapedFittedById = new Map();
  const shapedLayouts = new Map();
  let customPdfFont = null;

  const getSplitBandHeight = (b, defaultH) => {
    const split = b.bg?.splitBg;
    if (!split) return defaultH;
    const seamRatio = Math.max(0, Math.min(1, Number(split.seamRatio) || 0));
    const textRegion = split.textRegion || 'bottom';
    return Math.max(8, b.box.h * (textRegion === 'top' ? seamRatio : (1 - seamRatio)));
  };

  const tryBuildUnicodePlate = async (b, boxW, boxH, writingMode) => {
    if (typeof renderUnicodeBlock !== 'function') return false;
    const maxH = boxH + (!b.bg?.splitBg && b.kind === 'prose' && writingMode !== 'vertical-rl' ? (getSlack().get(b.id) || 0) : 0);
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
    const isObjRes = Boolean(
      rawPng &&
      typeof rawPng === 'object' &&
      !(rawPng instanceof Uint8Array) &&
      !(rawPng instanceof ArrayBuffer)
    );
    const rawBytes = isObjRes ? rawPng.bytes : rawPng;
    const pngBytes = rawBytes instanceof Uint8Array
      ? rawBytes
      : (rawBytes instanceof ArrayBuffer ? new Uint8Array(rawBytes) : null);
    if (!pngBytes || pngBytes.byteLength === 0) return false;
    const image = await pdfDoc.embedPng(pngBytes);
    let drawH = boxH;
    if (maxH > boxH) {
      if (isObjRes && Number.isFinite(rawPng.height) && rawPng.height > boxH) {
        drawH = Math.min(maxH, rawPng.height);
      } else if (image.width > 0 && image.height > 0) {
        const aspectH = boxW * (image.height / image.width);
        if (Number.isFinite(aspectH) && aspectH > boxH + 0.25 && aspectH <= maxH + 1) {
          drawH = Math.min(maxH, aspectH);
        }
      }
    }
    invariant(
      Number.isFinite(drawH) && drawH >= boxH - 1e-6 && drawH <= maxH + 1e-6,
      'Unicode plate draw height out of [boxH, maxH] bounds'
    );
    unicodePlates.push({ block: b, image, width: boxW, height: drawH });
    return true;
  };

  for (const b of normBlocks) {
    if (b?.preserve || b?.hidden === true) continue;
    if (!b?.tr) continue;
    const rawTr = typeof b.tr === 'string' ? b.tr : String(b.tr);
    const fastLatin = inspectLatinFast(rawTr);
    if (fastLatin === '') continue;
    if (fastLatin === null && !rawTr.trim()) continue;
    const boxX = Number(b.box?.x);
    const boxY = Number(b.box?.y);
    const boxW = Number(b.box?.w);
    const boxH = Number(b.box?.h);
    if (!Number.isFinite(boxX) || !Number.isFinite(boxY) || !Number.isFinite(boxW) || !Number.isFinite(boxH)) continue;
    if (!(boxW > 0) || !(boxH > 0)) continue;

    const effWM = b.writingMode === 'vertical-rl'
      ? layoutMod.resolveOverlayWritingMode(b, targetLang)
      : 'horizontal-tb';
    if (effWM === 'vertical-rl') {
      if (typeof renderUnicodeBlock === 'function') {
        await tryBuildUnicodePlate(b, boxW, boxH, 'vertical-rl');
      } else if (fastLatin !== null) {
        cleanByBlock.set(b, fastLatin);
        verticalWinAnsiBlocks.push(b);
      } else if (!needsUnicodePlate(rawTr)) {
        const clean = winAnsi(rawTr);
        if (clean.trim().length > 0) {
          cleanByBlock.set(b, clean);
          verticalWinAnsiBlocks.push(b);
        }
      }
      continue;
    }

    if (fastLatin !== null) {
      cleanByBlock.set(b, fastLatin);
      latinBlocks.push(b);
      continue;
    }

    if (needsUnicodePlate(rawTr)) {
      if (needsComplexShaping(rawTr)) {
        if (customFontSession && customFontSession.canShape(rawTr)) {
          const clean = sanitizeUnicodeForPdf(rawTr, { preserveJoiners: true });
          if (clean.length > 0) {
            const baseDir = (b.dir === 'rtl' || b.dir === 'ltr')
              ? b.dir
              : (isRtlLang(targetLang) && hasRtlChars(clean) ? 'rtl' : resolveBaseDirection(clean, 'auto'));
            if (b.kind === 'label') {
              const shapedLine = await shapeLogicalLine(clean, baseDir, customFontSession);
              if (shapedLine) {
                if (!customPdfFont) customPdfFont = await customFontSession.getPdfFont();
                if (customPdfFont) {
                  shapedLayouts.set(b.id, { kind: 'label', font: customPdfFont, shapedLine, baseDir });
                  shapedUnicodeBlocks.push(b);
                  continue;
                }
              }
            } else {
              const maxH = getSplitBandHeight(b, b.box.h + (getSlack().get(b.id) || 0));
              const fit = await fitShapedProseForPdf(b, maxH, clean, baseDir, customFontSession);
              if (fit && fit.lines.length > 0) {
                if (!customPdfFont) customPdfFont = await customFontSession.getPdfFont();
                if (customPdfFont) {
                  shapedFittedById.set(b.id, fit.size);
                  shapedLayouts.set(b.id, { kind: 'prose', font: customPdfFont, maxH, fit, coverH: b.box.h });
                  shapedUnicodeBlocks.push(b);
                  continue;
                }
              }
            }
          }
        }
        await tryBuildUnicodePlate(b, boxW, boxH, 'horizontal-tb');
        continue;
      }

      if (customFontSession && customFontSession.canEncode(rawTr)) {
        if (!customPdfFont) {
          customPdfFont = await customFontSession.getPdfFont();
        }
        if (customPdfFont) {
          const clean = sanitizeUnicodeForPdf(rawTr);
          if (clean.length > 0) {
            cleanByBlock.set(b, clean);
            vectorUnicodeBlocks.push(b);
            continue;
          }
        }
      }
      await tryBuildUnicodePlate(b, boxW, boxH, 'horizontal-tb');
    } else {
      const clean = winAnsi(rawTr);
      if (clean.trim().length > 0) {
        cleanByBlock.set(b, clean);
        latinBlocks.push(b);
      }
    }
  }

  if (
    !latinBlocks.length &&
    !vectorUnicodeBlocks.length &&
    !shapedUnicodeBlocks.length &&
    !verticalWinAnsiBlocks.length &&
    !unicodePlates.length
  ) {
    if (prefixBuf && prefixBuf.len > 0) pushStreamToPage(page, prefixBuf);
    return;
  }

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
          lineWordsW1000: wrapped.lineWordsW1000,
          lineSpaceCounts: wrapped.lineSpaceCounts,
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
            lineWordsW1000: null,
            lineSpaceCounts: null,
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

  if (shapedFittedById.size > 0 && shapedUnicodeBlocks.length) {
    const shapedCoord = layoutMod.coordinateTierSizes(shapedUnicodeBlocks, shapedFittedById, 0.82);
    for (const b of shapedUnicodeBlocks) {
      if (b.kind !== 'prose') continue;
      const entry = shapedLayouts.get(b.id);
      const target = shapedCoord.get(b.id);
      if (entry && target !== undefined && Math.abs(target - entry.fit.size) > 0.05) {
        const { pad, innerW, lh, indent, prep, baseDir } = entry.fit;
        let wrapped = await materializeShapedWrap(prep, target, innerW, indent, false, customFontSession);
        if (wrapped && wrapped.overflowed) {
          wrapped = await materializeShapedWrap(prep, target, innerW, indent, true, customFontSession);
        }
        if (wrapped && wrapped.lines.length > 0) {
          entry.fit = {
            size: target,
            lines: wrapped.lines,
            lh,
            indent,
            innerW,
            pad,
            prep,
            baseDir,
          };
        }
      }
    }
  }

  const streamBuf = prefixBuf || new StreamBuf(4096);
  if (ctm) {
    invariant(Array.isArray(ctm) && ctm.length === 6, 'Invalid overlay CTM');
    streamBuf.writeAscii('q\n');
    streamBuf.writeCtm(ctm[0], ctm[1], ctm[2], ctm[3], ctm[4], ctm[5]);
  }
  const pageFontTokens = new Map();
  const getPageFontToken = (font) => {
    let tok = pageFontTokens.get(font);
    if (!tok) {
      tok = pdfNameToken(page.node.newFontDictionary(font.name, font.ref));
      pageFontTokens.set(font, tok);
    }
    return tok;
  };

  let coverStateOpen = false;
  let lastFillR = -1;
  let lastFillG = -1;
  let lastFillB = -1;
  const pushCoverRect = (rx, ry, rw, rh, rgbArr, fallback) => {
    if (!coverStateOpen) {
      streamBuf.writeAscii('q\n');
      coverStateOpen = true;
    }
    const [r, g, bCol] = toRgb01(rgbArr, fallback);
    if (r !== lastFillR || g !== lastFillG || bCol !== lastFillB) {
      streamBuf.writeRgbFill(r, g, bCol);
      lastFillR = r;
      lastFillG = g;
      lastFillB = bCol;
    }
    streamBuf.writeRectFill(rx, ry, rw, rh);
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
  for (const b of shapedUnicodeBlocks) {
    let coverH = b.box.h;
    const entry = shapedLayouts.get(b.id);
    if (entry && entry.kind === 'prose') {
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
    streamBuf.writeAscii('Q\n');
  }

  let textStateOpen = false;
  let lastTextR = -1;
  let lastTextG = -1;
  let lastTextB = -1;
  let lastTextFont = '';
  let lastTextSize = -1;
  let curTw = 0;

  const ensureTextState = (fgR, fgG, fgB, fontToken, size) => {
    if (!textStateOpen) {
      streamBuf.writeAscii('q\nBT\n');
      textStateOpen = true;
      lastTextR = -1;
      lastTextG = -1;
      lastTextB = -1;
      lastTextFont = '';
      lastTextSize = -1;
      curTw = 0;
    }
    if (fgR !== lastTextR || fgG !== lastTextG || fgB !== lastTextB) {
      streamBuf.writeRgbFill(fgR, fgG, fgB);
      lastTextR = fgR;
      lastTextG = fgG;
      lastTextB = fgB;
    }
    if (fontToken !== lastTextFont || Math.abs(size - lastTextSize) > 1e-4) {
      streamBuf.writeFontSize(fontToken, size);
      lastTextFont = fontToken;
      lastTextSize = size;
    }
  };

  const resetTw = () => {
    if (curTw !== 0) {
      streamBuf.writeAscii('0 Tw\n');
      curTw = 0;
    }
  };

  const closeTextState = () => {
    if (textStateOpen) {
      streamBuf.writeAscii('ET\nQ\n');
      textStateOpen = false;
      curTw = 0;
    }
  };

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
      const fontToken = getPageFontToken(font);
      ensureTextState(fgR, fgG, fgB, fontToken, size);
      resetTw();
      streamBuf.writeTmTranslate(drawX, drawY);
      streamBuf.writeEncodedTj(font, metrics, cleanLabelText);
    } else {
      const entry = layoutMap.get(b.id);
      if (!entry) return;
      const { font, fit, coverH } = entry;
      const { size, lines, lineWidths1000, lineWordsW1000, lineSpaceCounts, lh, indent, innerW, pad, prep } = fit;
      if (!lines.length) return;
      const metrics = prep.metrics;
      const scale = size / 1000;
      const proseH = split ? bandH : coverH;
      let y = bandTopY - pad - size * 0.86;
      const yFloor = bandTopY - proseH - 1;
      const fontToken = getPageFontToken(font);
      ensureTextState(fgR, fgG, fgB, fontToken, size);
      const canFastTw = metrics.kind === 'standard' && metrics.spaceByte === 32 && lineWordsW1000 && lineSpaceCounts;
      let hasLinePos = false;
      let curLineX = 0;
      let curLineY = 0;
      const writeLinePos = (lx, ly) => {
        const qx = Math.round(lx * 10000) / 10000;
        const qy = Math.round(ly * 10000) / 10000;
        if (hasLinePos) {
          streamBuf.writeNum(qx - curLineX);
          streamBuf.writeByte(32);
          streamBuf.writeNum(qy - curLineY);
          streamBuf.writeAscii(' Td\n');
        } else {
          streamBuf.writeTmTranslate(qx, qy);
          hasLinePos = true;
        }
        curLineX = qx;
        curLineY = qy;
      };
      for (let idx = 0; idx < lines.length; idx++) {
        if (idx > 0 && y < yFloor) break;
        const line = lines[idx];
        const lineIndent = idx === 0 ? indent : 0;
        if (b.align === 'justify' && idx < lines.length - 1) {
          const spaces = lineSpaceCounts ? lineSpaceCounts[idx] : (line.includes(' ') ? 1 : 0);
          if (spaces > 0) {
            const availW = innerW - lineIndent;
            if (canFastTw) {
              const gap = (availW - lineWordsW1000[idx] * scale) / spaces;
              if (gap > 0 && gap <= size * 1.4) {
                const tw = gap - metrics.spaceW * scale;
                if (Math.abs(tw - curTw) > 1e-4) {
                  streamBuf.writeWordSpacing(tw);
                  curTw = tw;
                }
              } else {
                resetTw();
              }
              writeLinePos(x + pad + lineIndent, y);
              streamBuf.writeEncodedTj(font, metrics, line);
            } else {
              resetTw();
              writeJustifiedLinePerWord(streamBuf, line, {
                x: x + pad + lineIndent,
                y,
                width: availW,
                size,
                font,
                metrics,
              });
              hasLinePos = false;
            }
            y -= size * lh;
            continue;
          }
        }
        resetTw();
        let lx = x + pad + lineIndent;
        if (b.align === 'center' || b.align === 'right') {
          const lw = lineWidths1000[idx] * scale;
          if (b.align === 'center') lx = x + Math.max(pad, (w - lw) / 2);
          else lx = x + Math.max(pad, w - pad - lw);
        }
        writeLinePos(lx, y);
        streamBuf.writeEncodedTj(font, metrics, line);
        y -= size * lh;
      }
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
  closeTextState();
  const parsedCustomFont = customFontSession ? customFontSession.getParsed() : null;
  if (parsedCustomFont && shapedUnicodeBlocks.length) {
    const upem = parsedCustomFont.unitsPerEm;
    for (const b of shapedUnicodeBlocks) {
      const entry = shapedLayouts.get(b.id);
      if (!entry) continue;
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
      const fontToken = getPageFontToken(entry.font);

      if (entry.kind === 'label') {
        const { shapedLine } = entry;
        const availH = Math.max(6, bandH);
        const minLabelSize = MIN_LABEL_SIZE;
        const maxW = Math.max(4, (w - 4) * 0.94);
        const rawSize = Number.isFinite(b.size) && b.size > 0 ? b.size : 10;
        let size = Math.max(minLabelSize, Math.min(MAX_LABEL_SIZE, rawSize * 1.05, availH * 0.84));
        const advUnits = shapedLine.totalAdvUnits;
        const curW = advUnits * (size / upem);
        if (curW > maxW && curW > 0) {
          size = Math.max(minLabelSize, Math.floor((size * (maxW / curW)) * 100) / 100);
          let iters = 0;
          while (size > minLabelSize && advUnits * (size / upem) > maxW && iters < MAX_FIT_ITERS) {
            size = Math.max(minLabelSize, +(size - 0.05).toFixed(2));
            iters++;
          }
        }
        const maxFitW = Math.max(0.5, w * 0.995);
        const effSize = (advUnits > 0 && advUnits * (size / upem) > maxFitW)
          ? Math.max(0.1, (maxFitW * upem) / advUnits)
          : size;
        const tw = advUnits * (effSize / upem);
        const drawX = x + Math.max(0, Math.min(w - tw, (w - tw) / 2));
        const drawY = bandTopY - bandH / 2 - effSize * 0.34;
        streamBuf.writeAscii('q\nBT\n');
        streamBuf.writeRgbFill(fgR, fgG, fgB);
        streamBuf.writeFontSize(fontToken, effSize);
        pushShapedLineOps(streamBuf, {
          shapedLine,
          x: drawX,
          y: drawY,
          boxW: w,
          size: effSize,
          fontToken,
          curFontSize: effSize,
          pdfFont: entry.font,
          parsed: parsedCustomFont,
        });
        streamBuf.writeAscii('ET\nQ\n');
      } else {
        const { font, fit, coverH } = entry;
        const { size, lines, lh, indent, pad, baseDir } = fit;
        if (!lines.length) continue;
        const isRtl = baseDir === 'rtl';
        const align = isRtl
          ? (b.align === 'center' ? 'center' : 'right')
          : (b.align === 'center' || b.align === 'right' ? b.align : 'left');
        const proseH = split ? bandH : coverH;
        let y = bandTopY - pad - size * 0.86;
        const yFloor = bandTopY - proseH - 1;
        let curFontSize = size;
        streamBuf.writeAscii('q\nBT\n');
        streamBuf.writeRgbFill(fgR, fgG, fgB);
        streamBuf.writeFontSize(fontToken, size);
        const maxFitW = Math.max(0.5, w * 0.995);
        for (let idx = 0; idx < lines.length; idx++) {
          if (idx > 0 && y < yFloor) break;
          const shapedLine = lines[idx];
          const lineIndent = idx === 0 ? indent : 0;
          const effLineSize = (shapedLine.totalAdvUnits > 0 && shapedLine.totalAdvUnits * (size / upem) > maxFitW)
            ? Math.max(0.1, (maxFitW * upem) / shapedLine.totalAdvUnits)
            : size;
          const lw = shapedLine.totalAdvUnits * (effLineSize / upem);
          let lx = x + pad + (isRtl ? 0 : lineIndent);
          if (align === 'center') lx = x + Math.max(pad, (w - lw) / 2);
          else if (align === 'right') lx = x + Math.max(pad, w - pad - (isRtl ? lineIndent : 0) - lw);
          lx = Math.max(x, Math.min(x + Math.max(0, w - lw), lx));
          curFontSize = pushShapedLineOps(streamBuf, {
            shapedLine,
            x: lx,
            y,
            boxW: w,
            size: effLineSize,
            fontToken,
            curFontSize,
            pdfFont: font,
            parsed: parsedCustomFont,
          });
          y -= size * lh;
        }
        streamBuf.writeAscii('ET\nQ\n');
      }
    }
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
    const fontToken = getPageFontToken(font);
    streamBuf.writeAscii('q\nBT\n');
    streamBuf.writeRgbFill(fgR, fgG, fgB);
    streamBuf.writeFontSize(fontToken, size);
    streamBuf.writeTm(0, -1, 1, 0, x + Math.max(pad, w / 2 - size * 0.34), yTop - pad);
    streamBuf.writeEncodedTj(font, metrics, text);
    streamBuf.writeAscii('ET\nQ\n');
  }

  for (const { block: b, image, width, height } of unicodePlates) {
    const x = ox + b.box.x;
    const yTop = oy + pageH - b.box.y;
    invariant(
      Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0,
      'Unicode plate dimensions must be positive finite numbers'
    );
    const imgToken = pdfNameToken(page.node.newXObject('Image', image.ref));
    streamBuf.writeAscii('q\n');
    streamBuf.writeCtm(width, 0, 0, height, x, yTop - height);
    streamBuf.writeDo(imgToken);
    streamBuf.writeAscii('Q\n');
  }
  if (ctm) {
    streamBuf.writeAscii('Q\n');
  }

  pushStreamToPage(page, streamBuf);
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
    ctm,
  });
}

function isInvariantOrAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.isInvariant === true) return true;
  if (typeof err.message === 'string' && err.message.startsWith('[invariant]')) return true;
  if (err.name === 'AbortError') return true;
  return false;
}

function isNonRecoverableExportError(err) {
  if (isInvariantOrAbortError(err)) return true;
  if (!err || typeof err !== 'object') return false;
  if (
    err instanceof TypeError ||
    err instanceof ReferenceError ||
    err instanceof RangeError ||
    err instanceof SyntaxError ||
    err instanceof EvalError ||
    err instanceof URIError
  ) {
    return true;
  }
  return false;
}

const RECOVERABLE_PDF_STAGES = new Set(['load', 'read-source-page', 'embed-pages', 'save-source']);

export async function exportPdf(originalBytes, pageMap, {
  mode = 'overlay',
  title = '',
  fontPref = 'auto',
  renderFallbackPage = null,
  pageCount = 0,
  renderUnicodeBlock = null,
  customFontBytes = null,
  parsedFont = null,
  shaper = null,
  targetLang = 'en',
} = {}) {
  const hasPdfInput = (
    originalBytes instanceof Uint8Array ||
    originalBytes instanceof ArrayBuffer ||
    typeof originalBytes === 'string'
  );
  const stage = { current: 'load' };
  try {
    const srcDoc = await PDFDocument.load(originalBytes, LOAD_OPTS);
    const pages = srcDoc.getPages();
    stage.current = 'setup';
    patchRawGStateStreams(srcDoc.context);
    if (mode === 'spread') {
      return await buildSpread(srcDoc, pageMap, title, fontPref, renderUnicodeBlock, customFontBytes, targetLang, shaper, stage, parsedFont);
    }

    if (title) srcDoc.setTitle(winAnsi(title));
    const fonts = embedFontSet(srcDoc);
    const customFontSession = createCustomFontSession(srcDoc, customFontBytes, shaper, parsedFont);
    for (let i = 0; i < pages.length; i++) {
      const blocks = getPageBlocksFor(pageMap, i + 1);
      if (!blocks?.length) continue;
      stage.current = 'read-source-page';
      const page = pages[i];
      const box = page.getCropBox() || page.getMediaBox();
      const angle = normalizeRotation(page);
      stage.current = 'overlay';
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
    stage.current = 'save-source';
    const saved = await srcDoc.save(SAVE_OPTS);
    stage.current = 'verify';
    invariant(saved instanceof Uint8Array && saved.byteLength > 0, 'Exported PDF buffer is empty');
    return saved;
  } catch (err) {
    const loadCorruptRecoverable = stage.current === 'load' && hasPdfInput && !isInvariantOrAbortError(err);
    const otherStageRecoverable = RECOVERABLE_PDF_STAGES.has(stage.current) && !isNonRecoverableExportError(err);
    if ((!loadCorruptRecoverable && !otherStageRecoverable) || !renderFallbackPage || !pageCount) {
      throw err;
    }
    return await exportJpegFallback(pageCount, pageMap, {
      mode,
      title,
      fontPref,
      renderFallbackPage,
      renderUnicodeBlock,
      customFontBytes,
      parsedFont,
      shaper,
      targetLang,
    });
  }
}

function writeSpreadEmbeddedPageOps(streamBuf, xobjToken, w, h, offsetX, angle) {
  let a = 1;
  let b = 0;
  let c = 0;
  let d = 1;
  let tx = offsetX;
  let ty = 0;
  if (angle === 90) {
    a = 0;
    b = -1;
    c = 1;
    d = 0;
    tx = offsetX;
    ty = w;
  } else if (angle === 180) {
    a = -1;
    b = 0;
    c = 0;
    d = -1;
    tx = offsetX + w;
    ty = h;
  } else if (angle === 270) {
    a = 0;
    b = 1;
    c = -1;
    d = 0;
    tx = offsetX + h;
    ty = 0;
  }
  streamBuf.writeAscii('q\n');
  streamBuf.writeCtm(a, b, c, d, tx, ty);
  streamBuf.writeDo(xobjToken);
  streamBuf.writeAscii('Q\n');
}

async function buildSpread(srcDoc, pageMap, title, fontPref, renderUnicodeBlock = null, customFontBytes = null, targetLang = 'en', shaper = null, stage = { current: 'setup' }, parsedFont = null) {
  stage.current = 'setup';
  const out = await PDFDocument.create();
  patchRawGStateStreams(out.context);
  if (title) out.setTitle(winAnsi(title));
  const fonts = embedFontSet(out);
  const customFontSession = createCustomFontSession(out, customFontBytes, shaper, parsedFont);
  stage.current = 'read-source-page';
  const srcPages = srcDoc.getPages();

  const embedIndices = [];
  const embedSrcPages = [];
  for (let i = 0; i < srcPages.length; i++) {
    if (pageHasContents(srcPages[i])) {
      embedIndices.push(i);
      embedSrcPages.push(srcPages[i]);
    }
  }
  stage.current = 'embed-pages';
  const embeddedList = embedSrcPages.length ? await out.embedPages(embedSrcPages) : [];
  const embeddedByIdx = new Map();
  for (let k = 0; k < embedIndices.length; k++) {
    embeddedByIdx.set(embedIndices[k], embeddedList[k]);
  }

  for (let i = 0; i < srcPages.length; i++) {
    stage.current = 'read-source-page';
    const sp = srcPages[i];
    const ep = embeddedByIdx.get(i) || null;
    const angle = normalizeRotation(sp);
    const rawW = ep ? ep.width : sp.getSize().width;
    const rawH = ep ? ep.height : sp.getSize().height;
    const visW = (angle === 90 || angle === 270) ? rawH : rawW;
    const visH = (angle === 90 || angle === 270) ? rawW : rawH;
    stage.current = 'overlay';
    const page = out.addPage([visW * 2, visH]);
    const blocks = getPageBlocksFor(pageMap, i + 1);
    const spreadBuf = new StreamBuf(blocks?.length ? 4096 : 256);
    if (ep) {
      invariant(page.node && typeof page.node.newXObject === 'function', 'pdf-lib PDFPage missing node.newXObject hook');
      const xobjToken = pdfNameToken(page.node.newXObject('EmbeddedPdfPage', ep.ref));
      writeSpreadEmbeddedPageOps(spreadBuf, xobjToken, rawW, rawH, 0, angle);
      writeSpreadEmbeddedPageOps(spreadBuf, xobjToken, rawW, rawH, visW, angle);
    }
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
        prefixBuf: spreadBuf,
      });
    } else if (spreadBuf.len > 0) {
      pushStreamToPage(page, spreadBuf);
    }
  }
  stage.current = 'save-source';
  const saved = await out.save(SAVE_OPTS);
  stage.current = 'verify';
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
  parsedFont = null,
  shaper = null,
  targetLang = 'en',
}) {
  invariant(Number.isInteger(pageCount) && pageCount > 0, 'Fallback export requires positive pageCount');
  invariant(typeof renderFallbackPage === 'function', 'Fallback export requires renderFallbackPage');
  const out = await PDFDocument.create();
  patchRawGStateStreams(out.context);
  if (title) out.setTitle(winAnsi(title));
  const fonts = embedFontSet(out);
  const customFontSession = createCustomFontSession(out, customFontBytes, shaper, parsedFont);
  const isSpread = mode === 'spread';

  for (let n = 1; n <= pageCount; n++) {
    const { jpegBytes, width, height } = await renderFallbackPage(n);
    const jpg = await out.embedJpg(jpegBytes);
    const page = out.addPage([isSpread ? width * 2 : width, height]);
    const blocks = getPageBlocksFor(pageMap, n);
    const bgBuf = new StreamBuf(blocks?.length ? 4096 : 256);
    const jpgToken = pdfNameToken(page.node.newXObject('Image', jpg.ref));
    bgBuf.writeAscii('q\n');
    bgBuf.writeCtm(width, 0, 0, height, 0, 0);
    bgBuf.writeDo(jpgToken);
    bgBuf.writeAscii('Q\n');
    if (isSpread) {
      bgBuf.writeAscii('q\n');
      bgBuf.writeCtm(width, 0, 0, height, width, 0);
      bgBuf.writeDo(jpgToken);
      bgBuf.writeAscii('Q\n');
    }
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
        prefixBuf: bgBuf,
      });
    } else {
      pushStreamToPage(page, bgBuf);
    }
  }
  const saved = await out.save(SAVE_OPTS);
  invariant(saved instanceof Uint8Array && saved.byteLength > 0, 'Fallback exported PDF buffer is empty');
  return saved;
}

export function downloadBytes(bytes, filename) {
  invariant(
    typeof document !== 'undefined' && typeof Blob !== 'undefined' && typeof URL !== 'undefined',
    'downloadBytes requires a browser DOM environment'
  );
  const blob = new Blob([bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}
