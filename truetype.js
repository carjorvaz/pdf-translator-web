const COMPLEX_OR_RTL_SCRIPT_RE = /[\u0590-\u05FF\u0600-\u06FF\u0700-\u074F\u0750-\u077F\u0780-\u07BF\u08A0-\u08FF\u0900-\u0DFF\u0E00-\u0E7F\u0E80-\u0EFF\u0F00-\u0FFF\u1000-\u109F\u1780-\u17FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;

const REQUIRED_TABLES = ['head', 'hhea', 'maxp', 'hmtx', 'cmap', 'loca', 'glyf'];
const OPTIONAL_COPY_TABLES = ['OS/2', 'cvt ', 'fpgm', 'name', 'prep'];
const MAX_COMPOSITE_COMPONENTS = 4096;

function invariant(cond, msg) {
  if (!cond) throw new Error(msg);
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

function copySlice(bytes, start, end) {
  const len = Math.max(0, end - start);
  const out = new Uint8Array(len);
  if (len > 0) out.set(bytes.subarray(start, end));
  return out;
}

function readTag(dv, off) {
  return String.fromCharCode(
    dv.getUint8(off),
    dv.getUint8(off + 1),
    dv.getUint8(off + 2),
    dv.getUint8(off + 3)
  );
}

function calcTableChecksum(bytes) {
  let sum = 0;
  const len = bytes.length;
  for (let i = 0; i < len; i += 4) {
    const b0 = bytes[i] || 0;
    const b1 = i + 1 < len ? bytes[i + 1] : 0;
    const b2 = i + 2 < len ? bytes[i + 2] : 0;
    const b3 = i + 3 < len ? bytes[i + 3] : 0;
    const word = ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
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
  if (!s) return false;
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
  for (let g = 0; g < numGlyphs; g++) {
    if (g < numberOfHMetrics && g * 4 + 4 <= hmtx.length) {
      lastAdv = dv.getUint16(hmtx.offset + g * 4, false);
      advWidths[g] = lastAdv;
      lsbs[g] = dv.getInt16(hmtx.offset + g * 4 + 2, false);
    } else {
      advWidths[g] = lastAdv;
      const lsbOff = numberOfHMetrics * 4 + (g - numberOfHMetrics) * 2;
      lsbs[g] = lsbOff + 2 <= hmtx.length ? dv.getInt16(hmtx.offset + lsbOff, false) : 0;
    }
  }

  const loca = tables.get('loca');
  const glyf = tables.get('glyf');
  const minLocaLen = (numGlyphs + 1) * (indexToLocFormat === 0 ? 2 : 4);
  invariant(loca.length >= minLocaLen, 'Truncated loca table');
  const glyphOffsets = new Uint32Array(numGlyphs + 1);
  for (let g = 0; g <= numGlyphs; g++) {
    const o = indexToLocFormat === 0
      ? dv.getUint16(loca.offset + g * 2, false) * 2
      : dv.getUint32(loca.offset + g * 4, false);
    glyphOffsets[g] = Math.min(glyf.length, o);
  }

  const cmap = tables.get('cmap');
  const { fmt12Off, fmt4Off } = findUnicodeCmapSubtables(dv, cmap, bytes.byteLength);
  invariant(fmt12Off >= 0 || fmt4Off >= 0, 'No Unicode cmap subtable (format 4 or 12) found');

  function lookupGidFmt12(cp) {
    if (cp < 0 || fmt12Off + 16 > bytes.byteLength) return 0;
    const nGroups = dv.getUint32(fmt12Off + 12, false);
    if (nGroups === 0) return 0;
    let lo = 0;
    let hi = nGroups - 1;
    let iters = 0;
    while (lo <= hi && iters < 33) {
      iters++;
      const mid = (lo + hi) >>> 1;
      const gOff = fmt12Off + 16 + mid * 12;
      if (gOff < fmt12Off + 16 || gOff + 12 > bytes.byteLength) return 0;
      const start = dv.getUint32(gOff, false);
      const end = dv.getUint32(gOff + 4, false);
      if (cp < start) hi = mid - 1;
      else if (cp > end) lo = mid + 1;
      else return dv.getUint32(gOff + 8, false) + (cp - start);
    }
    return 0;
  }

  function lookupGidFmt4(cp) {
    if (cp < 0 || cp > 0xFFFF) return 0;
    if (fmt4Off + 14 > bytes.byteLength) return 0;
    const segCount = dv.getUint16(fmt4Off + 6, false) >>> 1;
    if (segCount === 0) return 0;
    const endBase = fmt4Off + 14;
    const startBase = endBase + segCount * 2 + 2;
    const deltaBase = startBase + segCount * 2;
    const rangeBase = deltaBase + segCount * 2;
    if (rangeBase + segCount * 2 > bytes.byteLength) return 0;
    let lo = 0;
    let hi = segCount - 1;
    let iters = 0;
    while (lo <= hi && iters < 32) {
      iters++;
      const mid = (lo + hi) >>> 1;
      const endOff = endBase + mid * 2;
      const startOff = startBase + mid * 2;
      const deltaOff = deltaBase + mid * 2;
      const rangeOffPos = rangeBase + mid * 2;
      if (
        endOff + 2 > bytes.byteLength ||
        startOff + 2 > bytes.byteLength ||
        deltaOff + 2 > bytes.byteLength ||
        rangeOffPos + 2 > bytes.byteLength
      ) {
        return 0;
      }
      const endCode = dv.getUint16(endOff, false);
      if (cp > endCode) { lo = mid + 1; continue; }
      const startCode = dv.getUint16(startOff, false);
      if (cp < startCode) { hi = mid - 1; continue; }
      const rangeOff = dv.getUint16(rangeOffPos, false);
      if (rangeOff === 0) {
        const delta = dv.getInt16(deltaOff, false);
        return (cp + delta) & 0xFFFF;
      }
      const gIdxOff = rangeOffPos + rangeOff + (cp - startCode) * 2;
      if (gIdxOff < rangeBase || gIdxOff + 2 > bytes.byteLength) return 0;
      const gid = dv.getUint16(gIdxOff, false);
      if (gid === 0) return 0;
      const delta = dv.getInt16(deltaOff, false);
      return (gid + delta) & 0xFFFF;
    }
    return 0;
  }

  function gidForCodePoint(cp) {
    if (fmt12Off >= 0) {
      const g = lookupGidFmt12(cp);
      if (g > 0 && g < numGlyphs) return g;
    }
    if (fmt4Off >= 0) {
      const g = lookupGidFmt4(cp);
      if (g > 0 && g < numGlyphs) return g;
    }
    return 0;
  }

  function getCompositeComponents(origGid) {
    if (!Number.isInteger(origGid) || origGid < 0 || origGid >= numGlyphs) return [];
    const start = glyphOffsets[origGid];
    const end = glyphOffsets[origGid + 1];
    if (end <= start + 10) return [];
    const abs = glyf.offset + start;
    const limit = Math.min(bytes.byteLength, glyf.offset + end);
    if (abs + 10 > limit) return [];
    if (dv.getInt16(abs, false) >= 0) return [];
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
    return comps;
  }

  function buildSubsetTtf(subToOrigSeed) {
    invariant(
      Array.isArray(subToOrigSeed) && subToOrigSeed.length > 0 && subToOrigSeed[0] === 0,
      'Subset glyph seed must start with .notdef'
    );
    const list = subToOrigSeed.slice();
    const oldToNew = new Map();
    for (let i = 0; i < list.length; i++) oldToNew.set(list[i], i);

    for (let i = 0; i < list.length && list.length <= numGlyphs; i++) {
      const origGid = list[i];
      for (const comp of getCompositeComponents(origGid)) {
        if (!oldToNew.has(comp.origGid) && comp.origGid < numGlyphs) {
          oldToNew.set(comp.origGid, list.length);
          list.push(comp.origGid);
        }
      }
    }

    const newNumGlyphs = list.length;
    invariant(
      newNumGlyphs > 0 && newNumGlyphs <= 65535 && newNumGlyphs <= numGlyphs,
      'Subset glyph count out of TrueType bounds'
    );
    const glyphSlices = [];
    let totalGlyf = 0;
    const newLoca = new Uint8Array((newNumGlyphs + 1) * 4);
    const locaDv = new DataView(newLoca.buffer);
    const newHmtx = new Uint8Array(newNumGlyphs * 4);
    const hmtxDv = new DataView(newHmtx.buffer);

    for (let newGid = 0; newGid < newNumGlyphs; newGid++) {
      const origGid = list[newGid];
      locaDv.setUint32(newGid * 4, totalGlyf, false);
      hmtxDv.setUint16(newGid * 4, advWidths[origGid] || 0, false);
      hmtxDv.setInt16(newGid * 4 + 2, lsbs[origGid] || 0, false);

      const gStart = glyphOffsets[origGid];
      const gEnd = glyphOffsets[origGid + 1];
      const rawLen = Math.max(0, gEnd - gStart);
      if (rawLen > 0) {
        const paddedLen = (rawLen + 3) & ~3;
        const copy = new Uint8Array(paddedLen);
        copy.set(bytes.subarray(glyf.offset + gStart, glyf.offset + gEnd));
        const copyDv = new DataView(copy.buffer);
        if (rawLen >= 10 && copyDv.getInt16(0, false) < 0) {
          for (const comp of getCompositeComponents(origGid)) {
            const mapped = oldToNew.get(comp.origGid) ?? 0;
            copyDv.setUint16(comp.offsetInGlyph, mapped, false);
          }
        }
        glyphSlices.push(copy);
        totalGlyf += paddedLen;
      }
    }
    locaDv.setUint32(newNumGlyphs * 4, totalGlyf, false);
    if (totalGlyf === 0) {
      glyphSlices.push(new Uint8Array(4));
      totalGlyf = 4;
    }
    const newGlyf = new Uint8Array(totalGlyf);
    let gPos = 0;
    for (const s of glyphSlices) {
      newGlyf.set(s, gPos);
      gPos += s.length;
    }

    const newHead = copySlice(bytes, head.offset, head.offset + head.length);
    const headDv = new DataView(newHead.buffer);
    headDv.setUint32(8, 0, false);
    headDv.setInt16(50, 1, false);

    const newHhea = copySlice(bytes, hhea.offset, hhea.offset + hhea.length);
    new DataView(newHhea.buffer).setUint16(34, newNumGlyphs, false);

    const newMaxp = copySlice(bytes, maxp.offset, maxp.offset + maxp.length);
    new DataView(newMaxp.buffer).setUint16(4, newNumGlyphs, false);

    const newPost = new Uint8Array(32);
    const postDv = new DataView(newPost.buffer);
    postDv.setUint32(0, 0x00030000, false);
    postDv.setInt32(4, Math.round(italicAngle * 65536), false);
    postDv.setUint32(12, isFixedPitch ? 1 : 0, false);

    const outTables = [
      ['glyf', newGlyf],
      ['head', newHead],
      ['hhea', newHhea],
      ['hmtx', newHmtx],
      ['loca', newLoca],
      ['maxp', newMaxp],
      ['post', newPost],
    ];
    for (const optTag of OPTIONAL_COPY_TABLES) {
      if (tables.has(optTag)) {
        const t = tables.get(optTag);
        outTables.push([optTag, copySlice(bytes, t.offset, t.offset + t.length)]);
      }
    }
    outTables.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

    const nT = outTables.length;
    let searchRange = 16;
    let entrySelector = 0;
    for (let s = 0; s < 16 && searchRange * 2 <= nT * 16; s++) {
      searchRange *= 2;
      entrySelector++;
    }
    const rangeShift = nT * 16 - searchRange;

    let totalLen = 12 + nT * 16;
    for (const [, data] of outTables) totalLen += (data.length + 3) & ~3;

    const out = new Uint8Array(totalLen);
    const outDv = new DataView(out.buffer);
    outDv.setUint32(0, 0x00010000, false);
    outDv.setUint16(4, nT, false);
    outDv.setUint16(6, searchRange, false);
    outDv.setUint16(8, entrySelector, false);
    outDv.setUint16(10, rangeShift, false);

    let dataOff = 12 + nT * 16;
    let headOffInOut = 0;
    for (let i = 0; i < nT; i++) {
      const [tag, data] = outTables[i];
      const rec = 12 + i * 16;
      for (let k = 0; k < 4; k++) out[rec + k] = tag.charCodeAt(k);
      outDv.setUint32(rec + 4, calcTableChecksum(data), false);
      outDv.setUint32(rec + 8, dataOff, false);
      outDv.setUint32(rec + 12, data.length, false);
      out.set(data, dataOff);
      if (tag === 'head') headOffInOut = dataOff;
      dataOff += (data.length + 3) & ~3;
    }

    const wholeChecksum = calcTableChecksum(out);
    outDv.setUint32(headOffInOut + 8, (0xB1B0AFBA - wholeChecksum) >>> 0, false);
    invariant(out instanceof Uint8Array && out.byteLength >= 12 + nT * 16, 'Invalid subset TrueType output buffer');
    invariant(outDv.getUint32(0, false) === 0x00010000, 'Invalid subset TrueType SFNT magic');
    invariant(outDv.getUint16(4, false) === nT && nT >= 7, 'Invalid subset TrueType table count');
    invariant(dataOff === totalLen, 'Subset TrueType output length mismatch');
    invariant(headOffInOut >= 12 + nT * 16 && headOffInOut + 12 <= out.byteLength, 'Invalid subset TrueType head table offset');
    return out;
  }

  return {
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
      for (const ch of s) {
        if (/\s/.test(ch) || ch === '\u00AD' || ch === '\u200B' || ch === '\uFEFF') continue;
        hasPrintable = true;
        if (gidForCodePoint(ch.codePointAt(0)) === 0) return false;
      }
      return hasPrintable;
    },
    glyphForCodePoint(cp) {
      const id = gidForCodePoint(cp);
      return { id, advanceWidth: advWidths[id] || 0, codePoints: [cp] };
    },
    layout(text) {
      const glyphs = [];
      for (const ch of String(text || '')) {
        const cp = ch.codePointAt(0);
        const id = gidForCodePoint(cp);
        glyphs.push({ id, advanceWidth: advWidths[id] || 0, codePoints: [cp] });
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
          let subId = origToSub.get(origId);
          if (subId === undefined) {
            subId = subToOrig.length;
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
}

export function createMiniFontkit({ faceIndex = 0 } = {}) {
  return {
    create(bytes) {
      return parseTrueType(bytes, { faceIndex });
    },
  };
}

export function canUseVectorUnicodeFont(parsedFont, text) {
  if (!parsedFont || typeof parsedFont.canEncodeText !== 'function') return false;
  const s = String(text || '');
  if (!s.trim()) return false;
  if (needsComplexShaping(s)) return false;
  return parsedFont.canEncodeText(s);
}

function encodeCodePointUtf16BeHex(cp) {
  if (cp <= 0xFFFF) return cp.toString(16).toUpperCase().padStart(4, '0');
  const v = cp - 0x10000;
  const hi = 0xD800 | (v >> 10);
  const lo = 0xDC00 | (v & 0x3FF);
  return hi.toString(16).toUpperCase().padStart(4, '0') + lo.toString(16).toUpperCase().padStart(4, '0');
}

function buildChunkedToUnicodeCmap(glyphs, glyphIdFn) {
  const entries = [];
  const seen = new Set();
  for (let i = 0; i < glyphs.length; i++) {
    const g = glyphs[i];
    if (!g) continue;
    const gid = glyphIdFn(g);
    if (gid < 0 || seen.has(gid)) continue;
    const dstHex = (g.codePoints || []).map(encodeCodePointUtf16BeHex).join('');
    if (!dstHex) continue;
    seen.add(gid);
    const srcHex = gid.toString(16).toUpperCase().padStart(4, '0');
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
  const raw = toUint8View(fontBytes);
  const faceIndex = Number.isInteger(opts?.faceIndex) ? opts.faceIndex : 0;
  if (!raw || !isSupportedTrueType(raw, { faceIndex })) {
    throw new Error('Unsupported or invalid TrueType font');
  }
  pdfDoc.registerFontkit(createMiniFontkit({ faceIndex }));
  const pdfFont = await pdfDoc.embedFont(raw, {
    subset: true,
    customName: opts?.customName,
  });
  if (pdfFont?.embedder) {
    pdfFont.embedder.embedUnicodeCmap = function embedChunkedUnicodeCmap(context) {
      const glyphs = this.glyphCache.access();
      const cmap = buildChunkedToUnicodeCmap(glyphs, this.glyphId.bind(this));
      const stream = context.flateStream(cmap);
      return context.register(stream);
    };
  }
  return pdfFont;
}
