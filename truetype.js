import { hasNonAscii } from './prompt.js';

const COMPLEX_OR_RTL_SCRIPT_RE = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u08A0-\u08FF\u0900-\u0DFF\u0E00-\u0E7F\u0E80-\u0EFF\u0F00-\u0FFF\u1000-\u109F\u1780-\u17FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
export const NO_SPACE_COMPLEX_RE = /[\u0E00-\u0EFF\u1000-\u109F\u1780-\u17FF]/;
const UNICODE_WS_RE = /\s/;

const REQUIRED_TABLES = ['head', 'hhea', 'maxp', 'hmtx', 'cmap', 'loca', 'glyf'];
const OPTIONAL_COPY_TABLES = ['OS/2', 'cvt ', 'fpgm', 'name', 'prep'];
const MAX_COMPOSITE_COMPONENTS = 4096;
const MAX_BIDI_BRACKET_DEPTH = 63;
const MAX_BIDI_LEVEL = 125;

const EMBEDDER_TO_FONT = new WeakMap();
const PARSED_FONTS = new WeakSet();
const PARSED_FONT_LEN = new WeakMap();
const HEX_BYTE = Array.from({ length: 256 }, (_, i) => i.toString(16).toUpperCase().padStart(2, '0'));
const MAX_NON_ASCII_GID_CACHE = 16384;

const BIDI_BRACKET_PAIR_LIST = [
  [0x0028, 0x0029],
  [0x005B, 0x005D],
  [0x007B, 0x007D],
  [0x003C, 0x003E],
  [0x00AB, 0x00BB],
  [0x2039, 0x203A],
  [0x300C, 0x300D],
  [0x300E, 0x300F],
  [0x3010, 0x3011],
  [0xFD3E, 0xFD3F],
  [0xFF08, 0xFF09],
  [0xFF3B, 0xFF3D],
  [0xFF5B, 0xFF5D],
];

const BIDI_OPEN_TO_CLOSE = new Map();
const BIDI_CLOSE_TO_OPEN = new Map();
const BIDI_MIRROR_MAP = new Map();
for (let i = 0; i < BIDI_BRACKET_PAIR_LIST.length; i++) {
  const [openCp, closeCp] = BIDI_BRACKET_PAIR_LIST[i];
  BIDI_OPEN_TO_CLOSE.set(openCp, closeCp);
  BIDI_CLOSE_TO_OPEN.set(closeCp, openCp);
  BIDI_MIRROR_MAP.set(openCp, closeCp);
  BIDI_MIRROR_MAP.set(closeCp, openCp);
}

const BIDI_ET_CPS = new Set([
  0x0023, 0x0024, 0x0025, 0x00A2, 0x00A3, 0x00A4, 0x00A5, 0x00B0, 0x00B1,
  0x066A, 0x20AC,
]);

const BIDI_CS_CPS = new Set([
  0x002C, 0x002E, 0x002F, 0x003A, 0x00A0, 0x060C, 0x202F,
]);

export function isBidiNsm(cp) {
  if (cp >= 0x0300 && cp <= 0x036F) return true;
  if (cp >= 0x0591 && cp <= 0x05BD) return true;
  if (cp === 0x05BF || cp === 0x05C1 || cp === 0x05C2 || cp === 0x05C4 || cp === 0x05C5 || cp === 0x05C7) return true;
  if (cp >= 0x0610 && cp <= 0x061A) return true;
  if (cp >= 0x064B && cp <= 0x065F) return true;
  if (cp === 0x0670) return true;
  if (cp >= 0x06D6 && cp <= 0x06DC) return true;
  if (cp >= 0x06DF && cp <= 0x06E4) return true;
  if (cp === 0x06E7 || cp === 0x06E8) return true;
  if (cp >= 0x06EA && cp <= 0x06ED) return true;
  if (cp >= 0x0730 && cp <= 0x074A) return true;
  if (cp >= 0x07A6 && cp <= 0x07B0) return true;
  if (cp >= 0x0900 && cp <= 0x0902) return true;
  if (cp === 0x093A || cp === 0x093C || cp === 0x094D) return true;
  if (cp >= 0x0941 && cp <= 0x0948) return true;
  if (cp >= 0x0951 && cp <= 0x0957) return true;
  if (cp === 0x0962 || cp === 0x0963) return true;
  if (cp === 0x0E31 || (cp >= 0x0E34 && cp <= 0x0E3A) || (cp >= 0x0E47 && cp <= 0x0E4E)) return true;
  if (cp >= 0xFE20 && cp <= 0xFE2F) return true;
  return false;
}

export function isIgnorableFormatCp(cp) {
  return (
    cp === 0x00AD ||
    cp === 0x200B ||
    cp === 0x200C ||
    cp === 0x200D ||
    cp === 0x200E ||
    cp === 0x200F ||
    cp === 0x061C ||
    cp === 0xFEFF
  );
}

export function isWhitespaceOrIgnorable(text) {
  const s = String(text || '');
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    const step = cp > 0xFFFF ? 2 : 1;
    if (
      cp === 0x0020 ||
      (cp >= 0x0009 && cp <= 0x000D) ||
      isIgnorableFormatCp(cp)
    ) {
      i += step;
      continue;
    }
    if (cp > 0x7F && UNICODE_WS_RE.test(s.slice(i, i + step))) {
      i += step;
      continue;
    }
    return false;
  }
  return true;
}

export function isViramaOrJoiner(cp) {
  return (
    cp === 0x200D ||
    cp === 0x094D || cp === 0x09CD || cp === 0x0A4D || cp === 0x0ACD ||
    cp === 0x0B4D || cp === 0x0BCD || cp === 0x0C4D || cp === 0x0CCD ||
    cp === 0x0D4D || cp === 0x0DCA || cp === 0x1039 || cp === 0x17D2
  );
}

export function isClusterExtendCp(cp) {
  if (isBidiNsm(cp)) return true;
  if (cp === 0x200C || cp === 0x200D) return true;
  if (cp === 0x06DD || cp === 0x06DE || cp === 0x06E5 || cp === 0x06E6 || cp === 0x06E9) return true;
  if (cp === 0x0903 || cp === 0x093B || (cp >= 0x093D && cp <= 0x0940) || (cp >= 0x0949 && cp <= 0x094C) || cp === 0x094E || cp === 0x094F) return true;
  if ((cp >= 0x0981 && cp <= 0x0983) || (cp >= 0x09BC && cp <= 0x09CD) || cp === 0x09D7) return true;
  if ((cp >= 0x0B82 && cp <= 0x0B83) || (cp >= 0x0BBE && cp <= 0x0BCD) || cp === 0x0BD7) return true;
  return false;
}

function classifyBidiChar(cp) {
  if (cp === 0x200B || cp === 0x200C || cp === 0x200D || cp === 0x00AD || cp === 0xFEFF) return 'BN';
  if (cp === 0x200E) return 'L';
  if (cp === 0x200F) return 'R';
  if (cp === 0x061C) return 'AL';
  if (cp === 0x0020 || cp === 0x0009 || cp === 0x000C || (cp >= 0x2000 && cp <= 0x200A) || cp === 0x3000) return 'WS';
  if (isBidiNsm(cp)) return 'NSM';
  if ((cp >= 0x0030 && cp <= 0x0039) || (cp >= 0x06F0 && cp <= 0x06F9)) return 'EN';
  if ((cp >= 0x0660 && cp <= 0x0669) || cp === 0x066B || cp === 0x066C) return 'AN';
  if (cp === 0x002B || cp === 0x002D) return 'ES';
  if (BIDI_ET_CPS.has(cp)) return 'ET';
  if (BIDI_CS_CPS.has(cp)) return 'CS';
  if (BIDI_MIRROR_MAP.has(cp)) return 'ON';
  if ((cp >= 0x0590 && cp <= 0x05FF) || (cp >= 0x07C0 && cp <= 0x089F) || (cp >= 0xFB1D && cp <= 0xFB4F)) return 'R';
  if (
    (cp >= 0x0600 && cp <= 0x06FF) ||
    (cp >= 0x0700 && cp <= 0x07BF) ||
    (cp >= 0x08A0 && cp <= 0x08FF) ||
    (cp >= 0xFB50 && cp <= 0xFDFF) ||
    (cp >= 0xFE70 && cp <= 0xFEFE)
  ) return 'AL';
  if ((cp >= 0x0041 && cp <= 0x005A) || (cp >= 0x0061 && cp <= 0x007A)) return 'L';
  if (cp === 0x00AA || cp === 0x00B5 || cp === 0x00BA) return 'L';
  if (cp < 0x00C0 || cp === 0x00D7 || cp === 0x00F7) return 'ON';
  if (
    (cp >= 0x00C0 && cp <= 0x02AF) ||
    (cp >= 0x0370 && cp <= 0x058F) ||
    (cp >= 0x0900 && cp <= 0x1FFF) ||
    (cp >= 0x3040 && cp <= 0x30FF) ||
    (cp >= 0x3400 && cp <= 0x9FFF) ||
    (cp >= 0xAC00 && cp <= 0xD7AF) ||
    (cp >= 0xF900 && cp <= 0xFAFF)
  ) return 'L';
  if ((cp >= 0x2010 && cp <= 0x206F) || (cp >= 0x2190 && cp <= 0x2BFF) || (cp >= 0x3000 && cp <= 0x303F) || (cp >= 0xFF00 && cp <= 0xFF60)) {
    return 'ON';
  }
  return 'L';
}

function detectCharScript(cp) {
  if (
    (cp >= 0x0600 && cp <= 0x06FF && !(cp >= 0x0660 && cp <= 0x0669) && !(cp >= 0x06F0 && cp <= 0x06F9) && cp !== 0x060C && cp !== 0x066A && cp !== 0x066B && cp !== 0x066C) ||
    (cp >= 0x0750 && cp <= 0x077F) ||
    (cp >= 0x08A0 && cp <= 0x08FF) ||
    (cp >= 0xFB50 && cp <= 0xFDFF && cp !== 0xFD3E && cp !== 0xFD3F) ||
    (cp >= 0xFE70 && cp <= 0xFEFE)
  ) return 'Arab';
  if ((cp >= 0x0590 && cp <= 0x05FF) || (cp >= 0xFB1D && cp <= 0xFB4F)) return 'Hebr';
  if (cp >= 0x0700 && cp <= 0x074F) return 'Syrc';
  if (cp >= 0x0780 && cp <= 0x07BF) return 'Thaa';
  if (cp >= 0x0900 && cp <= 0x097F) return 'Deva';
  if (cp >= 0x0980 && cp <= 0x09FF) return 'Beng';
  if (cp >= 0x0A00 && cp <= 0x0A7F) return 'Guru';
  if (cp >= 0x0A80 && cp <= 0x0AFF) return 'Gujr';
  if (cp >= 0x0B00 && cp <= 0x0B7F) return 'Orya';
  if (cp >= 0x0B80 && cp <= 0x0BFF) return 'Taml';
  if (cp >= 0x0C00 && cp <= 0x0C7F) return 'Telu';
  if (cp >= 0x0C80 && cp <= 0x0CFF) return 'Knda';
  if (cp >= 0x0D00 && cp <= 0x0D7F) return 'Mlym';
  if (cp >= 0x0D80 && cp <= 0x0DFF) return 'Sinh';
  if (cp >= 0x0E00 && cp <= 0x0E7F) return 'Thai';
  if (cp >= 0x0E80 && cp <= 0x0EFF) return 'Laoo';
  if (cp >= 0x0F00 && cp <= 0x0FFF) return 'Tibt';
  if (cp >= 0x1000 && cp <= 0x109F) return 'Mymr';
  if (cp >= 0x1780 && cp <= 0x17FF) return 'Khmr';
  if (cp >= 0x0400 && cp <= 0x052F) return 'Cyrl';
  if (cp >= 0x0370 && cp <= 0x03FF) return 'Grek';
  if (cp >= 0x3040 && cp <= 0x309F) return 'Hira';
  if (cp >= 0x30A0 && cp <= 0x30FF) return 'Kana';
  if ((cp >= 0xAC00 && cp <= 0xD7AF) || (cp >= 0x1100 && cp <= 0x11FF)) return 'Hang';
  if ((cp >= 0x3400 && cp <= 0x9FFF) || (cp >= 0xF900 && cp <= 0xFAFF)) return 'Hani';
  if ((cp >= 0x0041 && cp <= 0x005A) || (cp >= 0x0061 && cp <= 0x007A) || (cp >= 0x00C0 && cp <= 0x02AF) || (cp >= 0x1E00 && cp <= 0x1EFF)) {
    return 'Latn';
  }
  return 'Zyyy';
}

export function resolveBaseDirection(text, baseDir = 'auto') {
  if (baseDir === 'rtl' || baseDir === 'ltr') return baseDir;
  const s = String(text || '');
  for (let i = 0; i < s.length;) {
    const cp = s.codePointAt(i);
    const step = cp > 0xFFFF ? 2 : 1;
    const t = classifyBidiChar(cp);
    if (t === 'R' || t === 'AL') return 'rtl';
    if (t === 'L') return 'ltr';
    i += step;
  }
  return 'ltr';
}

export function splitBidiRuns(text, baseDir = 'auto') {
  const str = String(text || '');
  if (!str.length) return [];

  const cps = [];
  const starts = [];
  const ends = [];
  for (let pos = 0; pos < str.length;) {
    const cp = str.codePointAt(pos);
    const step = cp > 0xFFFF ? 2 : 1;
    cps.push(cp);
    starts.push(pos);
    ends.push(pos + step);
    pos += step;
  }
  const n = cps.length;
  invariant(n > 0 && n <= str.length, 'Invalid BiDi codepoint decomposition');

  const origTypes = new Array(n);
  const types = new Array(n);
  for (let i = 0; i < n; i++) {
    const t = classifyBidiChar(cps[i]);
    origTypes[i] = t;
    types[i] = t;
  }

  let paragraphLevel = 0;
  if (baseDir === 'rtl') {
    paragraphLevel = 1;
  } else if (baseDir === 'ltr') {
    paragraphLevel = 0;
  } else {
    for (let i = 0; i < n; i++) {
      if (origTypes[i] === 'R' || origTypes[i] === 'AL') { paragraphLevel = 1; break; }
      if (origTypes[i] === 'L') { paragraphLevel = 0; break; }
    }
  }

  const e = paragraphLevel === 1 ? 'R' : 'L';
  const o = e === 'R' ? 'L' : 'R';
  const sos = e;
  const eos = e;

  let prevNonBn = sos;
  for (let i = 0; i < n; i++) {
    if (types[i] === 'BN') continue;
    if (types[i] === 'NSM') {
      types[i] = prevNonBn;
    } else {
      prevNonBn = types[i];
    }
  }

  let lastStrongW2 = sos;
  for (let i = 0; i < n; i++) {
    const t = types[i];
    if (t === 'L' || t === 'R' || t === 'AL') {
      lastStrongW2 = t;
    } else if (t === 'EN' && lastStrongW2 === 'AL') {
      types[i] = 'AN';
    }
  }

  for (let i = 0; i < n; i++) {
    if (types[i] === 'AL') types[i] = 'R';
  }

  for (let i = 0; i < n; i++) {
    const t = types[i];
    if (t !== 'ES' && t !== 'CS') continue;
    let lIdx = i - 1;
    while (lIdx >= 0 && types[lIdx] === 'BN') lIdx--;
    let rIdx = i + 1;
    while (rIdx < n && types[rIdx] === 'BN') rIdx++;
    const lt = lIdx >= 0 ? types[lIdx] : null;
    const rt = rIdx < n ? types[rIdx] : null;
    if (t === 'ES' && lt === 'EN' && rt === 'EN') {
      types[i] = 'EN';
    } else if (t === 'CS' && ((lt === 'EN' && rt === 'EN') || (lt === 'AN' && rt === 'AN'))) {
      types[i] = lt;
    }
  }

  for (let i = 0; i < n; i++) {
    if (types[i] !== 'ET') continue;
    let j = i;
    while (j < n && (types[j] === 'ET' || types[j] === 'BN')) j++;
    let lIdx = i - 1;
    while (lIdx >= 0 && types[lIdx] === 'BN') lIdx--;
    const lt = lIdx >= 0 ? types[lIdx] : null;
    const rt = j < n ? types[j] : null;
    if (lt === 'EN' || rt === 'EN') {
      for (let k = i; k < j; k++) {
        if (types[k] === 'ET') types[k] = 'EN';
      }
    }
    i = j - 1;
  }

  for (let i = 0; i < n; i++) {
    if (types[i] === 'ES' || types[i] === 'ET' || types[i] === 'CS') types[i] = 'ON';
  }

  let lastStrongW7 = sos;
  for (let i = 0; i < n; i++) {
    const t = types[i];
    if (t === 'L' || t === 'R') {
      lastStrongW7 = t;
    } else if (t === 'EN' && lastStrongW7 === 'L') {
      types[i] = 'L';
    }
  }

  const bracketStack = [];
  const bracketPairs = [];
  for (let i = 0; i < n; i++) {
    const cp = cps[i];
    if (BIDI_OPEN_TO_CLOSE.has(cp)) {
      if (bracketStack.length >= MAX_BIDI_BRACKET_DEPTH) break;
      bracketStack.push({ idx: i, closeCp: BIDI_OPEN_TO_CLOSE.get(cp) });
    } else if (BIDI_CLOSE_TO_OPEN.has(cp)) {
      for (let s = bracketStack.length - 1; s >= 0; s--) {
        if (bracketStack[s].closeCp === cp) {
          bracketPairs.push([bracketStack[s].idx, i]);
          bracketStack.length = s;
          break;
        }
      }
    }
  }
  bracketPairs.sort((a, b) => a[0] - b[0]);

  const strongForNeutral = (t) => {
    if (t === 'L') return 'L';
    if (t === 'R' || t === 'EN' || t === 'AN') return 'R';
    return null;
  };

  for (let p = 0; p < bracketPairs.length; p++) {
    const [openIdx, closeIdx] = bracketPairs[p];
    let hasE = false;
    let hasO = false;
    for (let k = openIdx + 1; k < closeIdx; k++) {
      const st = strongForNeutral(types[k]);
      if (st === e) { hasE = true; break; }
      if (st === o) hasO = true;
    }
    let resolved = null;
    if (hasE) {
      resolved = e;
    } else if (hasO) {
      let ctx = sos;
      for (let k = openIdx - 1; k >= 0; k--) {
        const st = strongForNeutral(types[k]);
        if (st !== null) { ctx = st; break; }
      }
      resolved = ctx === o ? o : e;
    }
    if (resolved !== null) {
      types[openIdx] = resolved;
      types[closeIdx] = resolved;
      for (let k = openIdx + 1; k < n && origTypes[k] === 'NSM'; k++) types[k] = resolved;
      for (let k = closeIdx + 1; k < n && origTypes[k] === 'NSM'; k++) types[k] = resolved;
    }
  }

  const isNeutral = (t) => t === 'ON' || t === 'WS' || t === 'BN';
  for (let i = 0; i < n; i++) {
    if (!isNeutral(types[i])) continue;
    let j = i;
    while (j < n && isNeutral(types[j])) j++;
    const left = i > 0 ? (strongForNeutral(types[i - 1]) || sos) : sos;
    const right = j < n ? (strongForNeutral(types[j]) || eos) : eos;
    const resolved = left === right ? left : e;
    for (let k = i; k < j; k++) types[k] = resolved;
    i = j - 1;
  }

  const levels = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const t = types[i];
    if (paragraphLevel === 0) {
      if (t === 'R') levels[i] = 1;
      else if (t === 'EN' || t === 'AN') levels[i] = 2;
      else levels[i] = 0;
    } else {
      if (t === 'L' || t === 'EN' || t === 'AN') levels[i] = 2;
      else levels[i] = 1;
    }
  }

  for (let i = n - 1; i >= 0; i--) {
    if (origTypes[i] === 'WS' || origTypes[i] === 'BN') {
      levels[i] = paragraphLevel;
    } else {
      break;
    }
  }

  const scripts = new Array(n);
  for (let i = 0; i < n; i++) {
    scripts[i] = detectCharScript(cps[i]);
  }

  const runs = [];
  for (let segStart = 0; segStart < n;) {
    const lvl = levels[segStart];
    let segEnd = segStart + 1;
    while (segEnd < n && levels[segEnd] === lvl) segEnd++;

    let lastConcrete = null;
    for (let k = segStart; k < segEnd; k++) {
      if (scripts[k] !== 'Zyyy') lastConcrete = scripts[k];
      else if (lastConcrete !== null) scripts[k] = lastConcrete;
    }
    let nextConcrete = null;
    for (let k = segEnd - 1; k >= segStart; k--) {
      if (scripts[k] !== 'Zyyy') nextConcrete = scripts[k];
      else if (nextConcrete !== null) scripts[k] = nextConcrete;
    }

    const dir = (lvl & 1) ? 'rtl' : 'ltr';
    for (let rStart = segStart; rStart < segEnd;) {
      const scr = scripts[rStart];
      let rEnd = rStart + 1;
      while (rEnd < segEnd && scripts[rEnd] === scr) rEnd++;
      const sliceStart = starts[rStart];
      const sliceEnd = ends[rEnd - 1];
      const runText = str.slice(sliceStart, sliceEnd);
      let mirroredText = runText;
      if (dir === 'rtl') {
        let changed = false;
        let mirrored = '';
        for (let k = rStart; k < rEnd; k++) {
          const m = BIDI_MIRROR_MAP.get(cps[k]);
          if (m !== undefined) {
            changed = true;
            mirrored += String.fromCodePoint(m);
          } else {
            mirrored += String.fromCodePoint(cps[k]);
          }
        }
        if (changed) mirroredText = mirrored;
      }
      runs.push({
        text: runText,
        mirroredText,
        start: sliceStart,
        end: sliceEnd,
        level: lvl,
        direction: dir,
        script: scr,
      });
      rStart = rEnd;
    }
    segStart = segEnd;
  }

  invariant(runs.length > 0 && runs[0].start === 0 && runs[runs.length - 1].end === str.length, 'BiDi runs failed full coverage');
  return runs;
}

export function reorderBidiVisualRuns(runs, baseDir = 'auto') {
  invariant(Array.isArray(runs), 'reorderBidiVisualRuns requires an array of runs');
  const len = runs.length;
  if (len <= 1) return runs.slice();

  const out = runs.slice();
  const levels = new Uint8Array(len);
  let maxLevel = 0;
  let minOddLevel = MAX_BIDI_LEVEL + 1;
  const fallbackOdd = baseDir === 'rtl' ? 1 : 0;

  for (let i = 0; i < len; i++) {
    const r = out[i];
    const rawLvl = Number.isInteger(r?.level)
      ? r.level
      : (r?.direction === 'rtl' ? 1 : (r?.direction === 'ltr' ? 0 : fallbackOdd));
    const lvl = Math.max(0, Math.min(MAX_BIDI_LEVEL, rawLvl));
    levels[i] = lvl;
    if (lvl > maxLevel) maxLevel = lvl;
    if ((lvl & 1) === 1 && lvl < minOddLevel) minOddLevel = lvl;
  }

  if (minOddLevel > maxLevel) return out;

  for (let lvl = maxLevel; lvl >= minOddLevel; lvl--) {
    let i = 0;
    while (i < len) {
      if (levels[i] < lvl) {
        i++;
        continue;
      }
      let j = i + 1;
      while (j < len && levels[j] >= lvl) j++;
      let lo = i;
      let hi = j - 1;
      while (lo < hi) {
        const tmpRun = out[lo];
        out[lo] = out[hi];
        out[hi] = tmpRun;
        const tmpLvl = levels[lo];
        levels[lo] = levels[hi];
        levels[hi] = tmpLvl;
        lo++;
        hi--;
      }
      i = j;
    }
  }

  invariant(out.length === len, 'BiDi visual reorder changed run count');
  return out;
}

export function encodeActualTextHex(text) {
  const s = String(text || '');
  let hex = 'FEFF';
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    hex += HEX_BYTE[c >>> 8] + HEX_BYTE[c & 0xFF];
  }
  invariant(hex.startsWith('FEFF') && hex.length === 4 + s.length * 4, 'Invalid ActualText UTF-16BE hex encoding');
  return hex;
}

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] truetype: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

function toUint8View(input) {
  if (input instanceof Uint8Array) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  return null;
}

function readTag(dv, off) {
  return String.fromCharCode(
    dv.getUint8(off),
    dv.getUint8(off + 1),
    dv.getUint8(off + 2),
    dv.getUint8(off + 3)
  );
}

function calcTableChecksumRange(bytes, start, len) {
  let sum = 0;
  const fullEnd = start + (len & ~3);
  let i = start;
  for (; i < fullEnd; i += 4) {
    const word = ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3]) >>> 0;
    sum = (sum + word) >>> 0;
  }
  const end = start + len;
  if (i < end) {
    const b0 = bytes[i];
    const b1 = i + 1 < end ? bytes[i + 1] : 0;
    const b2 = i + 2 < end ? bytes[i + 2] : 0;
    const word = ((b0 << 24) | (b1 << 16) | (b2 << 8)) >>> 0;
    sum = (sum + word) >>> 0;
  }
  return sum >>> 0;
}

function isTrueTypeSfntVersion(ver) {
  return ver === 0x00010000 || ver === 0x74727565;
}

function resolveSfntOffset(dv, byteLength, faceIndex = 0) {
  if (byteLength < 12) return -1;
  const sig = readTag(dv, 0);
  if (sig === 'ttcf') {
    if (byteLength < 16) return -1;
    const numFonts = dv.getUint32(8, false);
    if (numFonts === 0 || numFonts > 4096) return -1;
    const idx = Number.isInteger(faceIndex) && faceIndex >= 0 ? faceIndex : 0;
    if (idx < numFonts && 12 + (idx + 1) * 4 <= byteLength) {
      const off = dv.getUint32(12 + idx * 4, false);
      if (off + 12 <= byteLength && isTrueTypeSfntVersion(dv.getUint32(off, false))) {
        return off;
      }
    }
    if (faceIndex === 0) {
      for (let i = 0; i < numFonts; i++) {
        if (12 + (i + 1) * 4 > byteLength) break;
        const off = dv.getUint32(12 + i * 4, false);
        if (off + 12 <= byteLength && isTrueTypeSfntVersion(dv.getUint32(off, false))) {
          return off;
        }
      }
    }
    return -1;
  }
  const sfntVer = dv.getUint32(0, false);
  return isTrueTypeSfntVersion(sfntVer) ? 0 : -1;
}

function readTableDirectory(dv, byteLength, sfntOff) {
  if (sfntOff < 0 || sfntOff + 12 > byteLength) return null;
  const numTables = dv.getUint16(sfntOff + 4, false);
  if (numTables === 0 || numTables > 512) return null;
  if (sfntOff + 12 + numTables * 16 > byteLength) return null;

  const tables = new Map();
  for (let i = 0; i < numTables; i++) {
    const rec = sfntOff + 12 + i * 16;
    const tag = readTag(dv, rec);
    const offset = dv.getUint32(rec + 8, false);
    const length = dv.getUint32(rec + 12, false);
    if (offset > byteLength || length > byteLength || offset + length > byteLength) {
      return null;
    }
    tables.set(tag, { tag, offset, length });
  }
  return tables;
}

function findUnicodeCmapSubtables(dv, cmap, byteLength) {
  if (!cmap || cmap.length < 4) return { fmt12Off: -1, fmt4Off: -1 };
  const numSub = dv.getUint16(cmap.offset + 2, false);
  if (4 + numSub * 8 > cmap.length) return { fmt12Off: -1, fmt4Off: -1 };
  let fmt12Off = -1;
  let fmt4Off = -1;
  for (let i = 0; i < numSub; i++) {
    const r = cmap.offset + 4 + i * 8;
    const plat = dv.getUint16(r, false);
    const enc = dv.getUint16(r + 2, false);
    const relOff = dv.getUint32(r + 4, false);
    const subOff = cmap.offset + relOff;
    if (subOff + 2 > byteLength || subOff < cmap.offset || subOff >= cmap.offset + cmap.length) continue;
    const fmt = dv.getUint16(subOff, false);
    if (fmt === 12 && (plat === 0 || (plat === 3 && enc === 10))) {
      if (subOff + 16 <= byteLength) fmt12Off = subOff;
    } else if (fmt === 4 && (plat === 0 || (plat === 3 && enc === 1))) {
      if (subOff + 14 <= byteLength && (fmt4Off < 0 || plat === 3)) fmt4Off = subOff;
    }
  }
  return { fmt12Off, fmt4Off };
}

export function isSupportedTrueType(bytes, { faceIndex = 0 } = {}) {
  const u8 = toUint8View(bytes);
  if (!u8 || u8.byteLength < 64) return false;
  try {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const sfntOff = resolveSfntOffset(dv, u8.byteLength, faceIndex);
    if (sfntOff < 0) return false;
    const tables = readTableDirectory(dv, u8.byteLength, sfntOff);
    if (!tables) return false;
    if (tables.has('CFF ') || tables.has('CFF2')) return false;
    for (const req of REQUIRED_TABLES) {
      if (!tables.has(req)) return false;
    }
    const head = tables.get('head');
    const hhea = tables.get('hhea');
    const maxp = tables.get('maxp');
    const hmtx = tables.get('hmtx');
    const loca = tables.get('loca');
    const cmap = tables.get('cmap');
    if (head.length < 54 || hhea.length < 36 || maxp.length < 6) return false;

    const unitsPerEm = dv.getUint16(head.offset + 18, false);
    const indexToLocFormat = dv.getInt16(head.offset + 50, false);
    const numGlyphs = dv.getUint16(maxp.offset + 4, false);
    const numberOfHMetrics = dv.getUint16(hhea.offset + 34, false);
    if (!(unitsPerEm >= 16 && unitsPerEm <= 16384)) return false;
    if (indexToLocFormat !== 0 && indexToLocFormat !== 1) return false;
    if (numGlyphs === 0 || numberOfHMetrics === 0 || numberOfHMetrics > numGlyphs) return false;

    const minLoca = (numGlyphs + 1) * (indexToLocFormat === 0 ? 2 : 4);
    const minHmtx = numberOfHMetrics * 4;
    if (loca.length < minLoca || hmtx.length < minHmtx) return false;

    const { fmt12Off, fmt4Off } = findUnicodeCmapSubtables(dv, cmap, u8.byteLength);
    return fmt12Off >= 0 || fmt4Off >= 0;
  } catch {
    return false;
  }
}

export function needsComplexShaping(text) {
  const s = String(text || '');
  if (!s || !hasNonAscii(s)) return false;
  return COMPLEX_OR_RTL_SCRIPT_RE.test(s);
}

export function parseTrueType(rawBytes, { faceIndex = 0 } = {}) {
  const bytes = toUint8View(rawBytes);
  if (!bytes || bytes.byteLength < 64) {
    throw new Error('TrueType font buffer is empty or too small');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sfntOff = resolveSfntOffset(dv, bytes.byteLength, faceIndex);
  if (sfntOff < 0) {
    throw new Error('Unsupported font format (expected TrueType .ttf or .ttc outlines)');
  }
  const tables = readTableDirectory(dv, bytes.byteLength, sfntOff);
  if (!tables) throw new Error('Invalid or truncated TrueType table directory');
  if (tables.has('CFF ') || tables.has('CFF2')) {
    throw new Error('CFF/OpenType outlines are not supported for pure-JS TrueType subsetting');
  }
  for (const req of REQUIRED_TABLES) {
    if (!tables.has(req)) throw new Error(`Missing required TrueType table: ${req}`);
  }

  const head = tables.get('head');
  invariant(head.length >= 54, 'Truncated head table');
  const unitsPerEm = dv.getUint16(head.offset + 18, false);
  invariant(unitsPerEm >= 16 && unitsPerEm <= 16384, `Invalid head.unitsPerEm: ${unitsPerEm}`);
  const bbox = {
    minX: dv.getInt16(head.offset + 36, false),
    minY: dv.getInt16(head.offset + 38, false),
    maxX: dv.getInt16(head.offset + 40, false),
    maxY: dv.getInt16(head.offset + 42, false),
  };
  const macStyleBits = dv.getUint16(head.offset + 44, false);
  const indexToLocFormat = dv.getInt16(head.offset + 50, false);
  invariant(indexToLocFormat === 0 || indexToLocFormat === 1, `Invalid head.indexToLocFormat: ${indexToLocFormat}`);

  const hhea = tables.get('hhea');
  invariant(hhea.length >= 36, 'Truncated hhea table');
  const ascent = dv.getInt16(hhea.offset + 4, false);
  const descent = dv.getInt16(hhea.offset + 6, false);
  const numberOfHMetrics = dv.getUint16(hhea.offset + 34, false);

  const maxp = tables.get('maxp');
  invariant(maxp.length >= 6, 'Truncated maxp table');
  const numGlyphs = dv.getUint16(maxp.offset + 4, false);
  invariant(numGlyphs > 0, 'Font contains zero glyphs');
  invariant(
    numberOfHMetrics > 0 && numberOfHMetrics <= numGlyphs,
    `Invalid hhea.numberOfHMetrics: ${numberOfHMetrics}`
  );

  let capHeight = ascent;
  let xHeight = Math.round(ascent * 0.5);
  let sFamilyClass = 0;
  if (tables.has('OS/2')) {
    const os2 = tables.get('OS/2');
    const ver = os2.length >= 2 ? dv.getUint16(os2.offset, false) : 0;
    if (os2.length >= 32) sFamilyClass = dv.getInt16(os2.offset + 30, false);
    if (ver >= 2 && os2.length >= 90) {
      xHeight = dv.getInt16(os2.offset + 86, false) || xHeight;
      capHeight = dv.getInt16(os2.offset + 88, false) || capHeight;
    }
  }

  let italicAngle = 0;
  let isFixedPitch = false;
  if (tables.has('post')) {
    const post = tables.get('post');
    if (post.length >= 16) {
      italicAngle = dv.getInt32(post.offset + 4, false) / 65536;
      isFixedPitch = dv.getUint32(post.offset + 12, false) !== 0;
    }
  }

  let postscriptName = 'SubsetTTF';
  if (tables.has('name')) {
    const nt = tables.get('name');
    if (nt.length >= 6) {
      const count = dv.getUint16(nt.offset + 2, false);
      const strOff = nt.offset + dv.getUint16(nt.offset + 4, false);
      for (let i = 0; i < count; i++) {
        const r = nt.offset + 6 + i * 12;
        if (r + 12 > nt.offset + nt.length) break;
        const platId = dv.getUint16(r, false);
        const nameId = dv.getUint16(r + 6, false);
        if (nameId !== 6) continue;
        const len = dv.getUint16(r + 8, false);
        const off = strOff + dv.getUint16(r + 10, false);
        if (off + len > nt.offset + nt.length) continue;
        if (platId === 3 || platId === 0) {
          let s = '';
          for (let k = 0; k + 1 < len; k += 2) s += String.fromCharCode(dv.getUint16(off + k, false));
          const cleaned = s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 63);
          if (cleaned) { postscriptName = cleaned; break; }
        } else if (platId === 1) {
          let s = '';
          for (let k = 0; k < len; k++) s += String.fromCharCode(dv.getUint8(off + k));
          const cleaned = s.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 63);
          if (cleaned) postscriptName = cleaned;
        }
      }
    }
  }

  const hmtx = tables.get('hmtx');
  invariant(hmtx.length >= numberOfHMetrics * 4, 'Truncated hmtx table');
  const advWidths = new Uint16Array(numGlyphs);
  const lsbs = new Int16Array(numGlyphs);
  let lastAdv = 0;
  const hmtxBase = hmtx.offset;
  for (let g = 0; g < numberOfHMetrics; g++) {
    const off = hmtxBase + (g << 2);
    lastAdv = dv.getUint16(off, false);
    advWidths[g] = lastAdv;
    lsbs[g] = dv.getInt16(off + 2, false);
  }
  if (numberOfHMetrics < numGlyphs) {
    const extraLsbBase = hmtxBase + (numberOfHMetrics << 2);
    const hmtxEnd = hmtxBase + hmtx.length;
    for (let g = numberOfHMetrics; g < numGlyphs; g++) {
      advWidths[g] = lastAdv;
      const lsbOff = extraLsbBase + ((g - numberOfHMetrics) << 1);
      lsbs[g] = lsbOff + 2 <= hmtxEnd ? dv.getInt16(lsbOff, false) : 0;
    }
  }

  const loca = tables.get('loca');
  const glyf = tables.get('glyf');
  const minLocaLen = (numGlyphs + 1) * (indexToLocFormat === 0 ? 2 : 4);
  invariant(loca.length >= minLocaLen, 'Truncated loca table');
  const glyphOffsets = new Uint32Array(numGlyphs + 1);
  const locaBase = loca.offset;
  const glyfLen = glyf.length;
  if (indexToLocFormat === 0) {
    for (let g = 0; g <= numGlyphs; g++) {
      const o = dv.getUint16(locaBase + (g << 1), false) << 1;
      glyphOffsets[g] = o < glyfLen ? o : glyfLen;
    }
  } else {
    for (let g = 0; g <= numGlyphs; g++) {
      const o = dv.getUint32(locaBase + (g << 2), false);
      glyphOffsets[g] = o < glyfLen ? o : glyfLen;
    }
  }

  const cmap = tables.get('cmap');
  const { fmt12Off, fmt4Off } = findUnicodeCmapSubtables(dv, cmap, bytes.byteLength);
  invariant(fmt12Off >= 0 || fmt4Off >= 0, 'No Unicode cmap subtable (format 4 or 12) found');

  const fmt12GroupBase = fmt12Off + 16;
  const fmt12NGroups = (fmt12Off >= 0 && fmt12GroupBase <= bytes.byteLength)
    ? Math.min(dv.getUint32(fmt12Off + 12, false), Math.floor((bytes.byteLength - fmt12GroupBase) / 12))
    : 0;

  let fmt4SegCount = 0;
  let fmt4EndBase = 0;
  let fmt4StartBase = 0;
  let fmt4DeltaBase = 0;
  let fmt4RangeBase = 0;
  if (fmt4Off >= 0 && fmt4Off + 14 <= bytes.byteLength) {
    const sc = dv.getUint16(fmt4Off + 6, false) >>> 1;
    const eb = fmt4Off + 14;
    const sb = eb + sc * 2 + 2;
    const db = sb + sc * 2;
    const rb = db + sc * 2;
    if (sc > 0 && rb + sc * 2 <= bytes.byteLength) {
      fmt4SegCount = sc;
      fmt4EndBase = eb;
      fmt4StartBase = sb;
      fmt4DeltaBase = db;
      fmt4RangeBase = rb;
    }
  }

  function lookupGidFmt12(cp) {
    if (cp < 0 || fmt12NGroups === 0) return 0;
    let lo = 0;
    let hi = fmt12NGroups - 1;
    let iters = 0;
    while (lo <= hi && iters < 33) {
      iters++;
      const mid = (lo + hi) >>> 1;
      const gOff = fmt12GroupBase + mid * 12;
      const start = dv.getUint32(gOff, false);
      const end = dv.getUint32(gOff + 4, false);
      if (cp < start) hi = mid - 1;
      else if (cp > end) lo = mid + 1;
      else return dv.getUint32(gOff + 8, false) + (cp - start);
    }
    return 0;
  }

  function lookupGidFmt4(cp) {
    if (cp < 0 || cp > 0xFFFF || fmt4SegCount === 0) return 0;
    let lo = 0;
    let hi = fmt4SegCount - 1;
    let iters = 0;
    while (lo <= hi && iters < 32) {
      iters++;
      const mid = (lo + hi) >>> 1;
      const mid2 = mid << 1;
      const endCode = dv.getUint16(fmt4EndBase + mid2, false);
      if (cp > endCode) { lo = mid + 1; continue; }
      const startCode = dv.getUint16(fmt4StartBase + mid2, false);
      if (cp < startCode) { hi = mid - 1; continue; }
      const rangeOffPos = fmt4RangeBase + mid2;
      const rangeOff = dv.getUint16(rangeOffPos, false);
      if (rangeOff === 0) {
        return (cp + dv.getInt16(fmt4DeltaBase + mid2, false)) & 0xFFFF;
      }
      const gIdxOff = rangeOffPos + rangeOff + ((cp - startCode) << 1);
      if (gIdxOff < fmt4RangeBase || gIdxOff + 2 > bytes.byteLength) return 0;
      const gid = dv.getUint16(gIdxOff, false);
      if (gid === 0) return 0;
      return (gid + dv.getInt16(fmt4DeltaBase + mid2, false)) & 0xFFFF;
    }
    return 0;
  }

  const asciiGid = new Int32Array(128).fill(-1);
  const nonAsciiGid = new Map();

  function resolveGidUncached(cp) {
    if (fmt12NGroups > 0) {
      const g = lookupGidFmt12(cp);
      if (g > 0 && g < numGlyphs) return g;
    }
    if (fmt4SegCount > 0) {
      const g = lookupGidFmt4(cp);
      if (g > 0 && g < numGlyphs) return g;
    }
    return 0;
  }

  function gidForCodePoint(cp) {
    if ((cp | 0) === cp && cp >= 0 && cp < 128) {
      let g = asciiGid[cp];
      if (g < 0) {
        g = resolveGidUncached(cp);
        asciiGid[cp] = g;
      }
      return g;
    }
    if (!Number.isInteger(cp) || cp < 0 || cp > 0x10FFFF) return 0;
    let g = nonAsciiGid.get(cp);
    if (g === undefined) {
      g = resolveGidUncached(cp);
      if (nonAsciiGid.size < MAX_NON_ASCII_GID_CACHE) nonAsciiGid.set(cp, g);
    }
    return g;
  }

  function getCompositeComponents(origGid) {
    if (!Number.isInteger(origGid) || origGid < 0 || origGid >= numGlyphs) return null;
    const start = glyphOffsets[origGid];
    const end = glyphOffsets[origGid + 1];
    if (end <= start + 10) return null;
    const abs = glyf.offset + start;
    const limit = Math.min(bytes.byteLength, glyf.offset + end);
    if (abs + 10 > limit) return null;
    if (dv.getInt16(abs, false) >= 0) return null;
    const comps = [];
    let pos = abs + 10;
    let iters = 0;
    while (pos + 4 <= limit && iters < MAX_COMPOSITE_COMPONENTS) {
      iters++;
      const flags = dv.getUint16(pos, false);
      const compGid = dv.getUint16(pos + 2, false);
      comps.push({ offsetInGlyph: pos + 2 - abs, origGid: compGid });
      pos += 4;
      pos += (flags & 0x0001) ? 4 : 2;
      if (flags & 0x0008) pos += 2;
      else if (flags & 0x0040) pos += 4;
      else if (flags & 0x0080) pos += 8;
      if (!(flags & 0x0020)) break;
    }
    return comps.length ? comps : null;
  }

  function buildSubsetTtf(subToOrigSeed) {
    invariant(
      Array.isArray(subToOrigSeed) && subToOrigSeed.length > 0 && subToOrigSeed[0] === 0,
      'Subset glyph seed must start with .notdef'
    );
    const list = new Array(subToOrigSeed.length);
    const oldToNew = new Map();
    for (let i = 0; i < subToOrigSeed.length; i++) {
      const origGid = subToOrigSeed[i];
      invariant(
        Number.isInteger(origGid) && origGid >= 0 && origGid < numGlyphs,
        `Subset glyph seed out of range at index ${i}: ${origGid}`
      );
      invariant(!oldToNew.has(origGid), `Duplicate glyph ID in subset seed: ${origGid}`);
      oldToNew.set(origGid, i);
      list[i] = origGid;
    }

    const compCache = new Map();
    for (let i = 0; i < list.length && list.length <= numGlyphs; i++) {
      const origGid = list[i];
      const comps = getCompositeComponents(origGid);
      if (comps) {
        compCache.set(origGid, comps);
        for (let ci = 0; ci < comps.length; ci++) {
          const cg = comps[ci].origGid;
          if (!oldToNew.has(cg) && cg < numGlyphs) {
            oldToNew.set(cg, list.length);
            list.push(cg);
          }
        }
      }
    }

    const newNumGlyphs = list.length;
    invariant(
      newNumGlyphs > 0 && newNumGlyphs <= 65535 && newNumGlyphs <= numGlyphs,
      'Subset glyph count out of TrueType bounds'
    );

    let totalGlyf = 0;
    for (let newGid = 0; newGid < newNumGlyphs; newGid++) {
      const origGid = list[newGid];
      const rawLen = glyphOffsets[origGid + 1] - glyphOffsets[origGid];
      if (rawLen > 0) totalGlyf += (rawLen + 3) & ~3;
    }
    const glyfTableLen = totalGlyf > 0 ? totalGlyf : 4;
    const locaTableLen = (newNumGlyphs + 1) * 4;
    const hmtxTableLen = newNumGlyphs * 4;

    const specs = [
      { tag: 'glyf', len: glyfTableLen, kind: 1 },
      { tag: 'head', len: head.length, kind: 2 },
      { tag: 'hhea', len: hhea.length, kind: 3 },
      { tag: 'hmtx', len: hmtxTableLen, kind: 4 },
      { tag: 'loca', len: locaTableLen, kind: 5 },
      { tag: 'maxp', len: maxp.length, kind: 6 },
      { tag: 'post', len: 32, kind: 7 },
    ];
    for (let oi = 0; oi < OPTIONAL_COPY_TABLES.length; oi++) {
      const optTag = OPTIONAL_COPY_TABLES[oi];
      const t = tables.get(optTag);
      if (t) specs.push({ tag: optTag, len: t.length, kind: 8, srcOff: t.offset });
    }
    specs.sort((a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0));

    const nT = specs.length;
    let searchRange = 16;
    let entrySelector = 0;
    for (let s = 0; s < 16 && searchRange * 2 <= nT * 16; s++) {
      searchRange *= 2;
      entrySelector++;
    }
    const rangeShift = nT * 16 - searchRange;

    const headerLen = 12 + nT * 16;
    let totalLen = headerLen;
    for (let i = 0; i < nT; i++) {
      specs[i].outOff = totalLen;
      totalLen += (specs[i].len + 3) & ~3;
    }

    const out = new Uint8Array(totalLen);
    const outDv = new DataView(out.buffer);
    outDv.setUint32(0, 0x00010000, false);
    outDv.setUint16(4, nT, false);
    outDv.setUint16(6, searchRange, false);
    outDv.setUint16(8, entrySelector, false);
    outDv.setUint16(10, rangeShift, false);

    let glyfOutOff = 0;
    let locaOutOff = 0;
    let hmtxOutOff = 0;
    let headOffInOut = 0;
    for (let i = 0; i < nT; i++) {
      const sp = specs[i];
      if (sp.kind === 1) glyfOutOff = sp.outOff;
      else if (sp.kind === 2) headOffInOut = sp.outOff;
      else if (sp.kind === 4) hmtxOutOff = sp.outOff;
      else if (sp.kind === 5) locaOutOff = sp.outOff;
    }

    let gCursor = 0;
    for (let newGid = 0; newGid < newNumGlyphs; newGid++) {
      const origGid = list[newGid];
      outDv.setUint32(locaOutOff + (newGid << 2), gCursor, false);
      outDv.setUint16(hmtxOutOff + (newGid << 2), advWidths[origGid] || 0, false);
      outDv.setInt16(hmtxOutOff + (newGid << 2) + 2, lsbs[origGid] || 0, false);

      const gStart = glyphOffsets[origGid];
      const gEnd = glyphOffsets[origGid + 1];
      const rawLen = gEnd - gStart;
      if (rawLen > 0) {
        const dstPos = glyfOutOff + gCursor;
        out.set(bytes.subarray(glyf.offset + gStart, glyf.offset + gEnd), dstPos);
        const comps = compCache.get(origGid);
        if (comps) {
          for (let ci = 0; ci < comps.length; ci++) {
            const comp = comps[ci];
            outDv.setUint16(dstPos + comp.offsetInGlyph, oldToNew.get(comp.origGid) ?? 0, false);
          }
        }
        gCursor += (rawLen + 3) & ~3;
      }
    }
    outDv.setUint32(locaOutOff + (newNumGlyphs << 2), gCursor, false);

    let tableChecksumSum = 0;
    let dataOff = headerLen;
    for (let i = 0; i < nT; i++) {
      const sp = specs[i];
      const off = sp.outOff;
      if (sp.kind === 2) {
        out.set(bytes.subarray(head.offset, head.offset + head.length), off);
        outDv.setUint32(off + 8, 0, false);
        outDv.setInt16(off + 50, 1, false);
      } else if (sp.kind === 3) {
        out.set(bytes.subarray(hhea.offset, hhea.offset + hhea.length), off);
        outDv.setUint16(off + 34, newNumGlyphs, false);
      } else if (sp.kind === 6) {
        out.set(bytes.subarray(maxp.offset, maxp.offset + maxp.length), off);
        outDv.setUint16(off + 4, newNumGlyphs, false);
      } else if (sp.kind === 7) {
        outDv.setUint32(off, 0x00030000, false);
        outDv.setInt32(off + 4, Math.round(italicAngle * 65536), false);
        outDv.setUint32(off + 12, isFixedPitch ? 1 : 0, false);
      } else if (sp.kind === 8) {
        out.set(bytes.subarray(sp.srcOff, sp.srcOff + sp.len), off);
      }
      const csum = calcTableChecksumRange(out, off, sp.len);
      tableChecksumSum = (tableChecksumSum + csum) >>> 0;
      const rec = 12 + i * 16;
      const tag = sp.tag;
      out[rec] = tag.charCodeAt(0);
      out[rec + 1] = tag.charCodeAt(1);
      out[rec + 2] = tag.charCodeAt(2);
      out[rec + 3] = tag.charCodeAt(3);
      outDv.setUint32(rec + 4, csum, false);
      outDv.setUint32(rec + 8, off, false);
      outDv.setUint32(rec + 12, sp.len, false);
      dataOff += (sp.len + 3) & ~3;
    }

    const wholeChecksum = (calcTableChecksumRange(out, 0, headerLen) + tableChecksumSum) >>> 0;
    outDv.setUint32(headOffInOut + 8, (0xB1B0AFBA - wholeChecksum) >>> 0, false);
    invariant(out instanceof Uint8Array && out.byteLength >= headerLen, 'Invalid subset TrueType output buffer');
    invariant(outDv.getUint32(0, false) === 0x00010000, 'Invalid subset TrueType SFNT magic');
    invariant(outDv.getUint16(4, false) === nT && nT >= 7, 'Invalid subset TrueType table count');
    invariant(dataOff === totalLen, 'Subset TrueType output length mismatch');
    invariant(headOffInOut >= headerLen && headOffInOut + 12 <= out.byteLength, 'Invalid subset TrueType head table offset');
    return out;
  }

  const parsedFont = {
    unitsPerEm,
    postscriptName,
    numGlyphs,
    ascent,
    descent,
    capHeight,
    xHeight,
    bbox,
    italicAngle,
    cff: false,
    'OS/2': { sFamilyClass },
    post: { isFixedPitch },
    head: { macStyle: { italic: Boolean(macStyleBits & 2) } },
    characterSet: [],
    hasCodePoint(cp) {
      return Number.isInteger(cp) && gidForCodePoint(cp) > 0;
    },
    canEncodeText(text) {
      const s = String(text || '');
      let hasPrintable = false;
      for (let i = 0; i < s.length;) {
        const cp = s.codePointAt(i);
        const step = cp > 0xFFFF ? 2 : 1;
        if (
          cp === 0x0020 ||
          (cp >= 0x0009 && cp <= 0x000D) ||
          isIgnorableFormatCp(cp) ||
          (cp > 0x7F && UNICODE_WS_RE.test(s.slice(i, i + step)))
        ) {
          i += step;
          continue;
        }
        hasPrintable = true;
        if (gidForCodePoint(cp) === 0) return false;
        i += step;
      }
      return hasPrintable;
    },
    advanceWidthOfGid(origGid) {
      return Number.isInteger(origGid) && origGid >= 0 && origGid < numGlyphs ? (advWidths[origGid] || 0) : 0;
    },
    glyphForId(origGid, codePoints = []) {
      if (!Number.isInteger(origGid) || origGid < 0 || origGid >= numGlyphs) return null;
      const cps = Array.isArray(codePoints) ? codePoints : [];
      return { id: origGid, advanceWidth: advWidths[origGid] || 0, codePoints: cps };
    },
    glyphForCodePoint(cp) {
      const id = gidForCodePoint(cp);
      return { id, advanceWidth: advWidths[id] || 0, codePoints: [cp] };
    },
    layout(text) {
      const s = String(text || '');
      const glyphs = [];
      for (let i = 0; i < s.length;) {
        const cp = s.codePointAt(i);
        const id = gidForCodePoint(cp);
        glyphs.push({ id, advanceWidth: advWidths[id] || 0, codePoints: [cp] });
        i += cp > 0xFFFF ? 2 : 1;
      }
      return { glyphs };
    },
    createSubset() {
      const origToSub = new Map([[0, 0]]);
      const subToOrig = [0];
      return {
        cff: false,
        includeGlyph(glyph) {
          const origId = glyph.id;
          invariant(Number.isInteger(origId) && origId >= 0 && origId < numGlyphs, `Glyph ID out of bounds: ${origId}`);
          let subId = origToSub.get(origId);
          if (subId === undefined) {
            subId = subToOrig.length;
            invariant(subId <= 65535, 'Subset glyph count exceeded 16-bit limit');
            origToSub.set(origId, subId);
            subToOrig.push(origId);
          }
          return subId;
        },
        encodeStream() {
          const handlers = {};
          const stream = {
            on(ev, fn) {
              handlers[ev] = fn;
              if (ev === 'end') {
                try {
                  const buf = buildSubsetTtf(subToOrig);
                  handlers.data?.(buf);
                  handlers.end?.();
                } catch (err) {
                  handlers.error?.(err);
                }
              }
              return stream;
            },
          };
          return stream;
        },
      };
    },
  };
  PARSED_FONTS.add(parsedFont);
  PARSED_FONT_LEN.set(parsedFont, bytes.byteLength);
  return parsedFont;
}

export function isParsedTrueType(font, fontBytes = null) {
  if (!font || !PARSED_FONTS.has(font)) return false;
  if (fontBytes !== null && fontBytes !== undefined) {
    const raw = toUint8View(fontBytes);
    if (!raw || PARSED_FONT_LEN.get(font) !== raw.byteLength) return false;
  }
  return true;
}

export function createMiniFontkit({ faceIndex = 0 } = {}) {
  return {
    create(bytes) {
      return parseTrueType(bytes, { faceIndex });
    },
  };
}

export function canUseVectorUnicodeFont(parsedFont, text, opts = {}) {
  if (!parsedFont || typeof parsedFont.canEncodeText !== 'function') return false;
  const s = String(text || '');
  if (!s.trim()) return false;
  if (needsComplexShaping(s) && opts?.hasShaper !== true) return false;
  return parsedFont.canEncodeText(s);
}

function normalizeUnicodeCodePoints(unicodeInput) {
  if (typeof unicodeInput === 'string') {
    const out = [];
    for (let i = 0; i < unicodeInput.length;) {
      const cp = unicodeInput.codePointAt(i);
      out.push(cp);
      i += cp > 0xFFFF ? 2 : 1;
    }
    return out;
  }
  if (Array.isArray(unicodeInput)) {
    const out = [];
    for (let i = 0; i < unicodeInput.length; i++) {
      const cp = unicodeInput[i];
      if (Number.isInteger(cp) && cp >= 0 && cp <= 0x10FFFF) out.push(cp);
    }
    return out;
  }
  return [];
}

function resolveFontAndEmbedder(target) {
  const hasEmbedder = !!(target && target.embedder);
  const embedder = hasEmbedder ? target.embedder : target;
  const pdfFont = hasEmbedder ? target : (embedder ? EMBEDDER_TO_FONT.get(embedder) || null : null);
  invariant(
    embedder &&
    embedder.font &&
    embedder.subset &&
    typeof embedder.subset.includeGlyph === 'function' &&
    Array.isArray(embedder.glyphs) &&
    embedder.glyphIdMap instanceof Map &&
    embedder.glyphCache &&
    typeof embedder.glyphCache.access === 'function' &&
    typeof embedder.glyphCache.invalidate === 'function' &&
    typeof embedder.glyphId === 'function',
    'Invalid subset TrueType embedder target'
  );
  return { pdfFont, embedder };
}

export function includeShapedGlyph(target, origGid, unicodeInput = '') {
  const { pdfFont, embedder } = resolveFontAndEmbedder(target);
  const numGlyphs = embedder.font.numGlyphs;
  invariant(
    Number.isInteger(origGid) && origGid > 0 && origGid < numGlyphs,
    `Shaped glyph ID out of range: ${origGid}`
  );
  const codePoints = normalizeUnicodeCodePoints(unicodeInput);
  const existingSubId = embedder.glyphIdMap.get(origGid);
  if (existingSubId !== undefined) {
    const existing = embedder.glyphs[existingSubId - 1];
    if (existing && (!existing.codePoints || existing.codePoints.length === 0) && codePoints.length > 0) {
      existing.codePoints = codePoints;
      embedder.glyphCache.invalidate();
      if (pdfFont) pdfFont.modified = true;
    }
    const adv = existing
      ? (existing.advanceWidth || 0)
      : (typeof embedder.font.advanceWidthOfGid === 'function' ? embedder.font.advanceWidthOfGid(origGid) : 0);
    return {
      origGid,
      subId: existingSubId,
      advanceWidth: adv,
      hex: HEX_BYTE[(existingSubId >>> 8) & 0xFF] + HEX_BYTE[existingSubId & 0xFF],
    };
  }
  const glyphObj = typeof embedder.font.glyphForId === 'function'
    ? embedder.font.glyphForId(origGid, codePoints)
    : { id: origGid, advanceWidth: 0, codePoints };
  invariant(glyphObj !== null, `Failed to construct glyph descriptor for GID ${origGid}`);
  const subId = embedder.subset.includeGlyph(glyphObj);
  invariant(Number.isInteger(subId) && subId > 0 && subId <= 65535, `Invalid subset GID: ${subId}`);
  embedder.glyphs[subId - 1] = glyphObj;
  embedder.glyphIdMap.set(origGid, subId);
  embedder.glyphCache.invalidate();
  if (pdfFont) pdfFont.modified = true;
  return {
    origGid,
    subId,
    advanceWidth: glyphObj.advanceWidth || 0,
    hex: HEX_BYTE[(subId >>> 8) & 0xFF] + HEX_BYTE[subId & 0xFF],
  };
}

export function registerShapedGlyphs(target, entries) {
  invariant(Array.isArray(entries), 'registerShapedGlyphs requires an array of glyph entries');
  const results = new Array(entries.length);
  for (let i = 0; i < entries.length; i++) {
    const item = entries[i];
    invariant(item && typeof item === 'object', `Invalid shaped glyph entry at index ${i}`);
    const origGid = item.gid !== undefined ? item.gid : item.origGid;
    const unicode = item.unicode !== undefined ? item.unicode : (item.codePoints !== undefined ? item.codePoints : '');
    results[i] = includeShapedGlyph(target, origGid, unicode);
  }
  return results;
}

function encodeCodePointUtf16BeHex(cp) {
  if (cp <= 0xFFFF) return HEX_BYTE[cp >>> 8] + HEX_BYTE[cp & 0xFF];
  const v = cp - 0x10000;
  const hi = 0xD800 | (v >> 10);
  const lo = 0xDC00 | (v & 0x3FF);
  return HEX_BYTE[hi >>> 8] + HEX_BYTE[hi & 0xFF] + HEX_BYTE[lo >>> 8] + HEX_BYTE[lo & 0xFF];
}

function buildChunkedToUnicodeCmap(glyphs, glyphIdFn) {
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    if (!g) continue;
    const gid = glyphIdFn(g);
    if (gid < 0 || seen.has(gid)) continue;
    const cps = g.codePoints;
    if (!cps || !cps.length) continue;
    let dstHex = '';
    for (let k = 0; k < cps.length; k++) dstHex += encodeCodePointUtf16BeHex(cps[k]);
    if (!dstHex) continue;
    seen.add(gid);
    const srcHex = HEX_BYTE[(gid >>> 8) & 0xFF] + HEX_BYTE[gid & 0xFF];
    entries.push(`<${srcHex}> <${dstHex}>`);
  }
  const sections = [];
  for (let i = 0; i < entries.length; i += 100) {
    const chunk = entries.slice(i, i + 100);
    sections.push(`${chunk.length} beginbfchar\n${chunk.join('\n')}\nendbfchar`);
  }
  return [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin',
    'begincmap',
    '/CIDSystemInfo <<',
    '  /Registry (Adobe)',
    '  /Ordering (UCS)',
    '  /Supplement 0',
    '>> def',
    '/CMapName /Adobe-Identity-UCS def',
    '/CMapType 2 def',
    '1 begincodespacerange',
    '<0000><ffff>',
    'endcodespacerange',
    sections.join('\n'),
    'endcmap',
    'CMapName currentdict /CMap defineresource pop',
    'end',
    'end',
  ].join('\n');
}

export async function embedSubsetTrueType(pdfDoc, fontBytes, opts = {}) {
  invariant(
    pdfDoc && typeof pdfDoc.registerFontkit === 'function' && typeof pdfDoc.embedFont === 'function',
    'embedSubsetTrueType requires pdf-lib PDFDocument with registerFontkit/embedFont hooks'
  );
  const raw = toUint8View(fontBytes);
  const faceIndex = Number.isInteger(opts?.faceIndex) ? opts.faceIndex : 0;
  if (!raw || raw.byteLength < 64) {
    throw new Error('Unsupported or invalid TrueType font');
  }
  let preParsed = null;
  if (opts?.parsedFont !== undefined && opts?.parsedFont !== null) {
    invariant(
      isParsedTrueType(opts.parsedFont, raw),
      'embedSubsetTrueType received invalid or mismatched parsedFont'
    );
    preParsed = opts.parsedFont;
  }
  if (!preParsed) {
    try {
      preParsed = parseTrueType(raw, { faceIndex });
    } catch {
      throw new Error('Unsupported or invalid TrueType font');
    }
  }
  let usedPreParsed = false;
  pdfDoc.registerFontkit({
    create(bytes) {
      if (!usedPreParsed) {
        usedPreParsed = true;
        return preParsed;
      }
      return parseTrueType(bytes, { faceIndex });
    },
  });
  const pdfFont = await pdfDoc.embedFont(raw, {
    subset: true,
    customName: opts?.customName,
  });
  invariant(
    pdfFont &&
    pdfFont.embedder &&
    pdfFont.embedder.subset &&
    typeof pdfFont.embedder.subset.includeGlyph === 'function' &&
    Array.isArray(pdfFont.embedder.glyphs) &&
    pdfFont.embedder.glyphIdMap instanceof Map &&
    pdfFont.embedder.glyphCache &&
    typeof pdfFont.embedder.glyphCache.access === 'function' &&
    typeof pdfFont.embedder.glyphCache.invalidate === 'function' &&
    typeof pdfFont.embedder.glyphId === 'function',
    'pdf-lib custom font embedder missing required subset hooks'
  );
  EMBEDDER_TO_FONT.set(pdfFont.embedder, pdfFont);
  pdfFont.embedder.includeShapedGlyph = (origGid, unicodeInput = '') =>
    includeShapedGlyph(pdfFont, origGid, unicodeInput);
  pdfFont.embedder.registerShapedGlyphs = (entries) =>
    registerShapedGlyphs(pdfFont, entries);
  pdfFont.embedder.embedUnicodeCmap = function embedChunkedUnicodeCmap(context) {
    invariant(
      context &&
      typeof context.stream === 'function' &&
      typeof context.flateStream === 'function' &&
      typeof context.register === 'function',
      'pdf-lib PDFContext missing stream/flateStream/register hooks'
    );
    const glyphs = this.glyphCache.access();
    const cmap = buildChunkedToUnicodeCmap(glyphs, this.glyphId.bind(this));
    const stream = cmap.length <= 2048 ? context.stream(cmap) : context.flateStream(cmap);
    return context.register(stream);
  };
  return pdfFont;
}
