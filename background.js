const RING_PX = 4;
const MIN_SAMPLES = 8;
const INLIER_DIST = 30;
const MAX_P90 = 22;
const MIN_INLIER_RATIO = 0.72;

const PLANE_MIN_SAMPLES = 16;
const PLANE_INLIER_DIST = 24;
const PLANE_MIN_INLIER_RATIO = 0.72;
const PLANE_MAX_P90 = 16;
const PLANE_STRIP_MIN_INLIER_RATIO = 0.65;
const PLANE_STRIP_MAX_P90 = 18;
const PLANE_MAX_CORNER_CHROMA = 44;
const PLANE_MAX_INLIER_CHROMA_P90 = 48;
const PLANE_MAX_CHROMA_DRIFT = 24;
const PLANE_MIN_CENTER_LUM = 120;
const PLANE_MIN_CORNER_LUM = 85;
const PLANE_MAX_SPAN_LUM = 145;
const PLANE_MIN_SPAN_LUM = 10;

const FALLBACK_BG = [252, 251, 248];
const DARK_INK = [22, 22, 24];
const LIGHT_INK = [250, 250, 248];
const PURE_BLACK = [0, 0, 0];
const PURE_WHITE = [255, 255, 255];

const MAX_BUF_CAP = 1 << 21;
const PACK_SHIFT_MUL = 16777216;
const LAYOUT_DEFAULT_SIZE = 640;
const LAYOUT_MAX_SRC_DIM = 16384;
const LAYOUT_MAX_TARGET_DIM = 2048;
const LAYOUT_DEFAULT_RESCALE = 1 / 255;
const LAYOUT_DEFAULT_MEAN = Object.freeze([0.485, 0.456, 0.406]);
const LAYOUT_DEFAULT_STD = Object.freeze([0.229, 0.224, 0.225]);

const SRGB_LUT = new Float64Array(256);
for (let i = 0; i < 256; i++) {
  const v = i / 255;
  SRGB_LUT[i] = v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

const HIST_R = new Uint32Array(256);
const HIST_G = new Uint32Array(256);
const HIST_B = new Uint32Array(256);
const HIST_D = new Uint32Array(256);

const OCR_GLOBAL_HIST = new Uint32Array(256);
const OCR_TILE_HISTS = new Uint32Array(36 * 256);
const OCR_TILE_COUNTS = new Uint32Array(36);
const OCR_TILE_BG = new Float32Array(36);
const OCR_STRETCH_LUT = new Uint8Array(256);
let ocrTxBuf = new Int32Array(2048);
let ocrIx0Buf = new Int32Array(2048);
let ocrFxBuf = new Float64Array(2048);

let ringRgbBuf = new Uint32Array(2048);
let ringXBuf = new Int32Array(2048);
let ringYBuf = new Int32Array(2048);
let ringSideBuf = new Uint8Array(2048);

let sideRgbBuf = new Uint32Array(2048);
let coverRgbBuf = new Uint32Array(4096);

let fgRgbBuf = new Uint32Array(4096);
let fgDistBuf = new Uint8Array(4096);

let planeUBuf = new Float64Array(2048);
let planeVBuf = new Float64Array(2048);
let planeResBuf = new Float64Array(2048);

let interiorKeyBuf = new Float64Array(4096);
let interiorSliceBuf = new Uint32Array(4096);

const ROW_SAMPLE_R = new Uint8Array(32);
const ROW_SAMPLE_G = new Uint8Array(32);
const ROW_SAMPLE_B = new Uint8Array(32);
const BANNER_Y = new Int32Array(128);
const BANNER_R = new Uint8Array(128);
const BANNER_G = new Uint8Array(128);
const BANNER_B = new Uint8Array(128);
const BANNER_TMP = new Uint8Array(128);

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] background: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

function isValidRgb(c) {
  return Array.isArray(c) && c.length === 3 &&
    Number.isFinite(c[0]) && c[0] >= 0 && c[0] <= 255 &&
    Number.isFinite(c[1]) && c[1] >= 0 && c[1] <= 255 &&
    Number.isFinite(c[2]) && c[2] >= 0 && c[2] <= 255;
}

function nextCap(cur, needed) {
  let cap = cur > 0 ? cur : 256;
  for (let i = 0; i < 24 && cap < needed; i++) cap *= 2;
  invariant(cap >= needed && cap <= MAX_BUF_CAP, `buffer capacity overflow: ${needed}`);
  return cap;
}

function ensureOcrWidthCap(needed) {
  if (needed <= ocrTxBuf.length) return;
  const cap = nextCap(ocrTxBuf.length, needed);
  ocrTxBuf = new Int32Array(cap);
  ocrIx0Buf = new Int32Array(cap);
  ocrFxBuf = new Float64Array(cap);
}

function ensureRingCap(needed) {
  if (needed <= ringRgbBuf.length) return;
  const cap = nextCap(ringRgbBuf.length, needed);
  ringRgbBuf = new Uint32Array(cap);
  ringXBuf = new Int32Array(cap);
  ringYBuf = new Int32Array(cap);
  ringSideBuf = new Uint8Array(cap);
}

function ensureSideCap(needed) {
  if (needed <= sideRgbBuf.length) return;
  sideRgbBuf = new Uint32Array(nextCap(sideRgbBuf.length, needed));
}

function ensureCoverCap(len, needed) {
  if (needed <= coverRgbBuf.length) return;
  const next = new Uint32Array(nextCap(coverRgbBuf.length, needed));
  if (len > 0) next.set(coverRgbBuf.subarray(0, len));
  coverRgbBuf = next;
}

function ensureFgCap(len, needed) {
  if (needed <= fgRgbBuf.length) return;
  const cap = nextCap(fgRgbBuf.length, needed);
  const nextRgb = new Uint32Array(cap);
  const nextDist = new Uint8Array(cap);
  if (len > 0) {
    nextRgb.set(fgRgbBuf.subarray(0, len));
    nextDist.set(fgDistBuf.subarray(0, len));
  }
  fgRgbBuf = nextRgb;
  fgDistBuf = nextDist;
}

function ensurePlaneCap(needed) {
  if (needed <= planeUBuf.length) return;
  const cap = nextCap(planeUBuf.length, needed);
  planeUBuf = new Float64Array(cap);
  planeVBuf = new Float64Array(cap);
  planeResBuf = new Float64Array(cap);
}

function ensureInteriorKeyCap(len, needed) {
  if (needed <= interiorKeyBuf.length) return;
  const next = new Float64Array(nextCap(interiorKeyBuf.length, needed));
  if (len > 0) next.set(interiorKeyBuf.subarray(0, len));
  interiorKeyBuf = next;
}

function ensureInteriorSliceCap(needed) {
  if (needed <= interiorSliceBuf.length) return;
  interiorSliceBuf = new Uint32Array(nextCap(interiorSliceBuf.length, needed));
}

function oddStep(raw) {
  const s = raw < 1 ? 1 : raw;
  const out = s > 1 && (s & 1) === 0 ? s + 1 : s;
  invariant(out >= 1 && (out === 1 || (out & 1) === 1), `invalid sampling step: ${out}`);
  return out;
}

function gcdInt(a, b) {
  let x = a;
  let y = b;
  for (let i = 0; i < 32 && y !== 0; i++) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function coprimeStride(step) {
  if (step <= 1) return 0;
  if (step === 3) return 2;
  const target = Math.max(2, Math.min(step - 2, Math.round(step * 0.6180339887498949)));
  for (let d = 0; d < step; d++) {
    const hi = target + d;
    if (hi < step - 1 && gcdInt(hi, step) === 1) return hi;
    const lo = target - d;
    if (lo >= 2 && gcdInt(lo, step) === 1) return lo;
  }
  return 2;
}

function staggerOffset(idx, step, stride) {
  if (step <= 1) return 0;
  return (((idx % step) * stride + Math.floor(idx / step)) % step);
}

function histAtRank(hist, target) {
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

function selectNthF64(arr, n, k) {
  let lo = 0;
  let hi = n - 1;
  for (let iter = 0; iter < 128 && lo < hi; iter++) {
    if (hi - lo <= 16) {
      for (let i = lo + 1; i <= hi; i++) {
        const key = arr[i];
        let j = i - 1;
        for (; j >= lo && arr[j] > key; j--) arr[j + 1] = arr[j];
        arr[j + 1] = key;
      }
      return arr[k];
    }
    const mid = (lo + hi) >> 1;
    let a = arr[lo], b = arr[mid], c = arr[hi];
    if (b < a) { const t = a; a = b; b = t; }
    if (c < a) { const t = a; a = c; c = t; }
    if (c < b) { const t = b; b = c; c = t; }
    arr[lo] = a; arr[mid] = b; arr[hi] = c;
    const pivot = b;
    let i = lo;
    let j = hi;
    for (let s = 0; s <= hi - lo + 2; s++) {
      for (; i <= hi && arr[i] < pivot; i++) {}
      for (; j >= lo && arr[j] > pivot; j--) {}
      if (i >= j) break;
      const t = arr[i]; arr[i] = arr[j]; arr[j] = t;
      i++;
      j--;
    }
    if (k <= j) hi = j;
    else lo = j + 1;
  }
  if (lo < hi) arr.subarray(lo, hi + 1).sort();
  return arr[k];
}

function smallMedianByte(arr, len) {
  if (len <= 1) return len === 1 ? arr[0] : 0;
  const first = arr[0];
  let same = true;
  for (let i = 1; i < len; i++) {
    if (arr[i] !== first) {
      same = false;
      break;
    }
  }
  if (same) return first;
  for (let i = 1; i < len; i++) {
    const key = arr[i];
    let j = i - 1;
    for (; j >= 0 && arr[j] > key; j--) {
      arr[j + 1] = arr[j];
    }
    arr[j + 1] = key;
  }
  return arr[len >> 1];
}

function sliceMedianByte(src, start, end) {
  const len = end - start;
  invariant(len > 0 && len <= BANNER_TMP.length, `invalid sliceMedianByte len: ${len}`);
  const first = src[start];
  let same = true;
  for (let i = 0; i < len; i++) {
    const v = src[start + i];
    BANNER_TMP[i] = v;
    if (v !== first) same = false;
  }
  if (same) return first;
  if (len <= 32) {
    for (let i = 1; i < len; i++) {
      const key = BANNER_TMP[i];
      let j = i - 1;
      for (; j >= 0 && BANNER_TMP[j] > key; j--) {
        BANNER_TMP[j + 1] = BANNER_TMP[j];
      }
      BANNER_TMP[j + 1] = key;
    }
    return BANNER_TMP[len >> 1];
  }
  HIST_R.fill(0);
  for (let i = 0; i < len; i++) HIST_R[BANNER_TMP[i]]++;
  return histAtRank(HIST_R, (len >> 1) + 1);
}

function colorDist(a, b) {
  const dr = a[0] > b[0] ? a[0] - b[0] : b[0] - a[0];
  const dg = a[1] > b[1] ? a[1] - b[1] : b[1] - a[1];
  const db = a[2] > b[2] ? a[2] - b[2] : b[2] - a[2];
  return dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
}

function colorDist3(r1, g1, b1, r2, g2, b2) {
  const dr = r1 > r2 ? r1 - r2 : r2 - r1;
  const dg = g1 > g2 ? g1 - g2 : g2 - g1;
  const db = b1 > b2 ? b1 - b2 : b2 - b1;
  return dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
}

function clampByte(v) {
  const r = Math.round(v);
  return r < 0 ? 0 : (r > 255 ? 255 : r);
}

function rgbChroma(r, g, b) {
  const hi = r > g ? (r > b ? r : b) : (g > b ? g : b);
  const lo = r < g ? (r < b ? r : b) : (g < b ? g : b);
  return hi - lo;
}

function rgbLum(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function solveRgbPlane(n, su, sv, suu, suv, svv, sr, sru, srv, sg, sgu, sgv, sb, sbu, sbv) {
  if (n < 6) return null;
  const invN = 1 / n;
  const mu = su * invN;
  const mv = sv * invN;
  const muu = suu * invN;
  const muv = suv * invN;
  const mvv = svv * invN;
  const mr = sr * invN;
  const mru = sru * invN;
  const mrv = srv * invN;
  const mg = sg * invN;
  const mgu = sgu * invN;
  const mgv = sgv * invN;
  const mb = sb * invN;
  const mbu = sbu * invN;
  const mbv = sbv * invN;

  const c00 = muu * mvv - muv * muv;
  const c01 = -(mu * mvv - muv * mv);
  const c02 = mu * muv - muu * mv;
  const c11 = mvv - mv * mv;
  const c12 = -(muv - mu * mv);
  const c22 = muu - mu * mu;
  const det = c00 + mu * c01 + mv * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 0.02) return null;

  const invDet = 1 / det;
  return {
    r: [
      (c00 * mr + c01 * mru + c02 * mrv) * invDet,
      (c01 * mr + c11 * mru + c12 * mrv) * invDet,
      (c02 * mr + c12 * mru + c22 * mrv) * invDet,
    ],
    g: [
      (c00 * mg + c01 * mgu + c02 * mgv) * invDet,
      (c01 * mg + c11 * mgu + c12 * mgv) * invDet,
      (c02 * mg + c12 * mgu + c22 * mgv) * invDet,
    ],
    b: [
      (c00 * mb + c01 * mbu + c02 * mbv) * invDet,
      (c01 * mb + c11 * mbu + c12 * mbv) * invDet,
      (c02 * mb + c12 * mbu + c22 * mbv) * invDet,
    ],
  };
}

function evalShadowPlanePacked(rgbBuf, xBuf, yBuf, sideBuf, n, left, top, right, bottom) {
  if (n < PLANE_MIN_SAMPLES) return null;
  const w = right - left;
  const h = bottom - top;
  if (w < 12 && h < 12) return null;

  ensurePlaneCap(n);
  const cx = (left + right) * 0.5;
  const cy = (top + bottom) * 0.5;
  const hw = Math.max(1, w * 0.5);
  const hh = Math.max(1, h * 0.5);

  let su = 0, sv = 0, suu = 0, suv = 0, svv = 0;
  let sr = 0, sru = 0, srv = 0;
  let sg = 0, sgu = 0, sgv = 0;
  let sb = 0, sbu = 0, sbv = 0;

  for (let i = 0; i < n; i++) {
    const u = (xBuf[i] + 0.5 - cx) / hw;
    const v = (yBuf[i] + 0.5 - cy) / hh;
    planeUBuf[i] = u;
    planeVBuf[i] = v;
    const c = rgbBuf[i];
    const r = (c >>> 16) & 255;
    const g = (c >>> 8) & 255;
    const b = c & 255;
    su += u; sv += v;
    suu += u * u; suv += u * v; svv += v * v;
    sr += r; sru += r * u; srv += r * v;
    sg += g; sgu += g * u; sgv += g * v;
    sb += b; sbu += b * u; sbv += b * v;
  }

  let plane = solveRgbPlane(n, su, sv, suu, suv, svv, sr, sru, srv, sg, sgu, sgv, sb, sbu, sbv);
  if (!plane) return null;

  const mid = n >> 1;
  let pr0 = plane.r[0], pr1 = plane.r[1], pr2 = plane.r[2];
  let pg0 = plane.g[0], pg1 = plane.g[1], pg2 = plane.g[2];
  let pb0 = plane.b[0], pb1 = plane.b[1], pb2 = plane.b[2];

  for (let i = 0; i < n; i++) {
    planeResBuf[i] = ((rgbBuf[i] >>> 16) & 255) - (pr0 + pr1 * planeUBuf[i] + pr2 * planeVBuf[i]);
  }
  pr0 += selectNthF64(planeResBuf, n, mid);

  for (let i = 0; i < n; i++) {
    planeResBuf[i] = ((rgbBuf[i] >>> 8) & 255) - (pg0 + pg1 * planeUBuf[i] + pg2 * planeVBuf[i]);
  }
  pg0 += selectNthF64(planeResBuf, n, mid);

  for (let i = 0; i < n; i++) {
    planeResBuf[i] = (rgbBuf[i] & 255) - (pb0 + pb1 * planeUBuf[i] + pb2 * planeVBuf[i]);
  }
  pb0 += selectNthF64(planeResBuf, n, mid);

  const minInliers = Math.max(PLANE_MIN_SAMPLES, n * PLANE_MIN_INLIER_RATIO);
  for (let pass = 0; pass < 2; pass++) {
    let inlierCount = 0;
    su = 0; sv = 0; suu = 0; suv = 0; svv = 0;
    sr = 0; sru = 0; srv = 0;
    sg = 0; sgu = 0; sgv = 0;
    sb = 0; sbu = 0; sbv = 0;
    for (let i = 0; i < n; i++) {
      const u = planeUBuf[i];
      const v = planeVBuf[i];
      const c = rgbBuf[i];
      const r = (c >>> 16) & 255;
      const g = (c >>> 8) & 255;
      const b = c & 255;
      let dr = r - (pr0 + pr1 * u + pr2 * v); if (dr < 0) dr = -dr;
      let dg = g - (pg0 + pg1 * u + pg2 * v); if (dg < 0) dg = -dg;
      let db = b - (pb0 + pb1 * u + pb2 * v); if (db < 0) db = -db;
      const dev = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
      if (dev <= PLANE_INLIER_DIST) {
        inlierCount++;
        su += u; sv += v;
        suu += u * u; suv += u * v; svv += v * v;
        sr += r; sru += r * u; srv += r * v;
        sg += g; sgu += g * u; sgv += g * v;
        sb += b; sbu += b * u; sbv += b * v;
      }
    }
    if (inlierCount < minInliers) return null;
    const refit = solveRgbPlane(inlierCount, su, sv, suu, suv, svv, sr, sru, srv, sg, sgu, sgv, sb, sbu, sbv);
    if (!refit) return null;
    plane = refit;
    pr0 = plane.r[0]; pr1 = plane.r[1]; pr2 = plane.r[2];
    pg0 = plane.g[0]; pg1 = plane.g[1]; pg2 = plane.g[2];
    pb0 = plane.b[0]; pb1 = plane.b[1]; pb2 = plane.b[2];
  }

  let allCount = 0, allLe = 0, chromaLe = 0;
  let hTotal = 0, vTotal = 0;
  let hCount = 0, hLe = 0;
  let vCount = 0, vLe = 0;

  for (let i = 0; i < n; i++) {
    const u = planeUBuf[i];
    const v = planeVBuf[i];
    const c = rgbBuf[i];
    const r = (c >>> 16) & 255;
    const g = (c >>> 8) & 255;
    const b = c & 255;
    let dr = r - (pr0 + pr1 * u + pr2 * v); if (dr < 0) dr = -dr;
    let dg = g - (pg0 + pg1 * u + pg2 * v); if (dg < 0) dg = -dg;
    let db = b - (pb0 + pb1 * u + pb2 * v); if (db < 0) db = -db;
    const dev = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
    const isH = sideBuf[i] < 2;
    if (isH) hTotal++; else vTotal++;
    if (dev <= PLANE_INLIER_DIST) {
      allCount++;
      if (dev <= PLANE_MAX_P90) allLe++;
      const hiC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const loC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      if (hiC - loC <= PLANE_MAX_INLIER_CHROMA_P90) chromaLe++;
      if (isH) {
        hCount++;
        if (dev <= PLANE_STRIP_MAX_P90) hLe++;
      } else {
        vCount++;
        if (dev <= PLANE_STRIP_MAX_P90) vLe++;
      }
    }
  }

  if (allCount < minInliers) return null;
  if (allLe < Math.floor((allCount - 1) * 0.9) + 1) return null;

  if (hTotal >= MIN_SAMPLES) {
    if (hCount < hTotal * PLANE_STRIP_MIN_INLIER_RATIO) return null;
    if (hLe < Math.floor((hCount - 1) * 0.9) + 1) return null;
  }
  if (vTotal >= MIN_SAMPLES) {
    if (vCount < vTotal * PLANE_STRIP_MIN_INLIER_RATIO) return null;
    if (vLe < Math.floor((vCount - 1) * 0.9) + 1) return null;
  }

  if (chromaLe < Math.floor((allCount - 1) * 0.9) + 1) return null;

  const driftU = 2 * (Math.max(pr1, pg1, pb1) - Math.min(pr1, pg1, pb1));
  const driftV = 2 * (Math.max(pr2, pg2, pb2) - Math.min(pr2, pg2, pb2));
  if (driftU > PLANE_MAX_CHROMA_DRIFT || driftV > PLANE_MAX_CHROMA_DRIFT) return null;

  const centerRgb = [clampByte(pr0), clampByte(pg0), clampByte(pb0)];
  const centerLum = rgbLum(centerRgb[0], centerRgb[1], centerRgb[2]);
  if (centerLum < PLANE_MIN_CENTER_LUM || rgbChroma(centerRgb[0], centerRgb[1], centerRgb[2]) > PLANE_MAX_CORNER_CHROMA) {
    return null;
  }

  let minCornerLum = Infinity;
  let maxCornerLum = -Infinity;
  for (let ci = 0; ci < 4; ci++) {
    const suSign = (ci & 1) === 0 ? -1 : 1;
    const svSign = (ci & 2) === 0 ? -1 : 1;
    const cr = pr0 + pr1 * suSign + pr2 * svSign;
    const cg = pg0 + pg1 * suSign + pg2 * svSign;
    const cb = pb0 + pb1 * suSign + pb2 * svSign;
    const clum = rgbLum(cr, cg, cb);
    if (clum < minCornerLum) minCornerLum = clum;
    if (clum > maxCornerLum) maxCornerLum = clum;
    if (rgbChroma(cr, cg, cb) > PLANE_MAX_CORNER_CHROMA) return null;
  }
  const spanLum = maxCornerLum - minCornerLum;
  if (minCornerLum < PLANE_MIN_CORNER_LUM || spanLum < PLANE_MIN_SPAN_LUM || spanLum > PLANE_MAX_SPAN_LUM) {
    return null;
  }

  return { bg: centerRgb, cx, cy, hw, hh, r: [pr0, pr1, pr2], g: [pg0, pg1, pg2], b: [pb0, pb1, pb2] };
}

function linChannel(c) {
  if ((c | 0) === c && c >= 0 && c <= 255) return SRGB_LUT[c];
  const v = Math.max(0, Math.min(255, c)) / 255;
  return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

export function relLuminance([r, g, b]) {
  const lum = Math.min(1, Math.max(0, 0.2126 * linChannel(r) + 0.7152 * linChannel(g) + 0.0722 * linChannel(b)));
  invariant(Number.isFinite(lum) && lum >= 0 && lum <= 1, `relLuminance out of [0, 1]: ${lum}`);
  return lum;
}

export function contrastRatio(c1, c2) {
  const l1 = relLuminance(c1), l2 = relLuminance(c2);
  const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  invariant(Number.isFinite(ratio) && ratio >= 1, `contrastRatio must be finite >= 1: ${ratio}`);
  return ratio;
}

export function pickInk(bg) {
  const lightCr = contrastRatio(bg, LIGHT_INK);
  const darkCr = contrastRatio(bg, DARK_INK);
  const ink = Math.max(lightCr, darkCr) >= 4.5
    ? (lightCr > darkCr ? LIGHT_INK : DARK_INK)
    : (contrastRatio(bg, PURE_WHITE) > contrastRatio(bg, PURE_BLACK) ? PURE_WHITE : PURE_BLACK);
  invariant(isValidRgb(ink), 'pickInk must emit valid RGB');
  return ink;
}

function nudgeToward(color, target, steps, testFn) {
  invariant(steps >= 1 && steps <= 64, `nudgeToward steps out of bounds: ${steps}`);
  let cur = color;
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    cur = [
      Math.round(color[0] + (target[0] - color[0]) * t),
      Math.round(color[1] + (target[1] - color[1]) * t),
      Math.round(color[2] + (target[2] - color[2]) * t),
    ];
    if (testFn(cur)) return cur;
  }
  return target;
}

function enforcePolarityAndContrast(bg, rawInk, { isLabel = false } = {}) {
  if (!rawInk) return { bg, fg: pickInk(bg), inverted: false };
  const bgLum = relLuminance(bg);
  const fgLum = relLuminance(rawInk);
  const inverted = fgLum > bgLum + 0.08 && bgLum < 0.72;

  if (inverted) {
    let fg = fgLum >= 0.75 ? [252, 252, 250] : nudgeToward(rawInk, [252, 252, 250], 8, (c) => relLuminance(c) >= 0.82);
    const minRatio = isLabel ? 3.4 : 4.5;
    if (contrastRatio(bg, fg) >= minRatio) return { bg, fg, inverted: true };
    if (contrastRatio(bg, PURE_WHITE) >= minRatio) {
      fg = nudgeToward(fg, PURE_WHITE, 4, (c) => contrastRatio(bg, c) >= minRatio);
      return { bg, fg, inverted: true };
    }
    if (!isLabel) fg = PURE_WHITE;
    const adjBg = nudgeToward(bg, PURE_BLACK, 32, (c) => contrastRatio(c, fg) >= minRatio);
    return { bg: adjBg, fg, inverted: true };
  }

  const inkChroma = rgbChroma(rawInk[0], rawInk[1], rawInk[2]);
  const inkLuma = rgbLum(rawInk[0], rawInk[1], rawInk[2]);
  if (bgLum > 0.75 && inkChroma <= 20 && inkLuma > 68 && inkLuma < 205) {
    const satFg = nudgeToward(
      rawInk,
      DARK_INK,
      12,
      (c) => rgbLum(c[0], c[1], c[2]) <= 64 && contrastRatio(bg, c) >= 7.0
    );
    return { bg, fg: satFg, inverted: false };
  }
  if (contrastRatio(bg, rawInk) >= 4.5) return { bg, fg: rawInk, inverted: false };
  if (contrastRatio(bg, rawInk) < 2.0) return { bg, fg: pickInk(bg), inverted: false };
  const target = pickInk(bg);
  const fg = nudgeToward(rawInk, target, 8, (c) => contrastRatio(bg, c) >= 4.5);
  return { bg, fg, inverted: false };
}

function evalClusterPacked(packedRgb, n) {
  if (n < MIN_SAMPLES) return null;
  HIST_R.fill(0);
  HIST_G.fill(0);
  HIST_B.fill(0);
  for (let i = 0; i < n; i++) {
    const c = packedRgb[i];
    HIST_R[(c >>> 16) & 255]++;
    HIST_G[(c >>> 8) & 255]++;
    HIST_B[c & 255]++;
  }
  const rank0 = (n >> 1) + 1;
  const r0 = histAtRank(HIST_R, rank0);
  const g0 = histAtRank(HIST_G, rank0);
  const b0 = histAtRank(HIST_B, rank0);

  HIST_R.fill(0);
  HIST_G.fill(0);
  HIST_B.fill(0);
  let inlierCount = 0;
  let leInitial = 0;
  for (let i = 0; i < n; i++) {
    const c = packedRgb[i];
    const r = (c >>> 16) & 255;
    const g = (c >>> 8) & 255;
    const b = c & 255;
    let dr = r - r0; if (dr < 0) dr = -dr;
    let dg = g - g0; if (dg < 0) dg = -dg;
    let db = b - b0; if (db < 0) db = -db;
    const d = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
    if (d <= INLIER_DIST) {
      inlierCount++;
      if (d <= MAX_P90) leInitial++;
      HIST_R[r]++;
      HIST_G[g]++;
      HIST_B[b]++;
    }
  }
  if (inlierCount < n * MIN_INLIER_RATIO) return null;
  const rank1 = (inlierCount >> 1) + 1;
  const r1 = histAtRank(HIST_R, rank1);
  const g1 = histAtRank(HIST_G, rank1);
  const b1 = histAtRank(HIST_B, rank1);
  const needP90 = Math.floor((inlierCount - 1) * 0.9) + 1;
  if (r1 === r0 && g1 === g0 && b1 === b0) {
    return leInitial >= needP90 ? [r1, g1, b1] : null;
  }

  let leFinal = 0;
  for (let i = 0; i < n; i++) {
    const c = packedRgb[i];
    const r = (c >>> 16) & 255;
    const g = (c >>> 8) & 255;
    const b = c & 255;
    let dr = r - r0; if (dr < 0) dr = -dr;
    let dg = g - g0; if (dg < 0) dg = -dg;
    let db = b - b0; if (db < 0) db = -db;
    if (dr <= INLIER_DIST && dg <= INLIER_DIST && db <= INLIER_DIST) {
      let dr1 = r - r1; if (dr1 < 0) dr1 = -dr1;
      let dg1 = g - g1; if (dg1 < 0) dg1 = -dg1;
      let db1 = b - b1; if (db1 < 0) db1 = -db1;
      if (dr1 <= MAX_P90 && dg1 <= MAX_P90 && db1 <= MAX_P90) leFinal++;
    }
  }
  return leFinal >= needP90 ? [r1, g1, b1] : null;
}

function detectSplitBanner(rgba, imgW, imgH, left, top, right, bottom) {
  const h = bottom - top;
  if (!(h >= 10 && h <= 90) || !rgba || typeof rgba.length !== 'number' || imgW <= 0 || imgH <= 0 || rgba.length < imgW * imgH * 4) return null;
  const yStart = Math.max(0, Math.min(imgH, top));
  const yEnd = Math.max(0, Math.min(imgH, bottom));
  const lx0 = Math.max(0, Math.min(imgW, left - 14));
  const lx1 = Math.max(0, Math.min(imgW, left - 2));
  const rx0 = Math.max(0, Math.min(imgW, right + 2));
  const rx1 = Math.max(0, Math.min(imgW, right + 14));
  const rowCap = (lx1 - lx0) + (rx1 - rx0);
  if (rowCap < 6) return null;
  invariant(rowCap <= ROW_SAMPLE_R.length, `detectSplitBanner rowCap overflow: ${rowCap}`);

  let n = 0;
  for (let y = yStart; y < yEnd; y++) {
    const rowOff = y * imgW;
    let rc = 0;
    for (let x = lx0; x < lx1; x++) {
      const i = (rowOff + x) * 4;
      ROW_SAMPLE_R[rc] = rgba[i];
      ROW_SAMPLE_G[rc] = rgba[i + 1];
      ROW_SAMPLE_B[rc] = rgba[i + 2];
      rc++;
    }
    for (let x = rx0; x < rx1; x++) {
      const i = (rowOff + x) * 4;
      ROW_SAMPLE_R[rc] = rgba[i];
      ROW_SAMPLE_G[rc] = rgba[i + 1];
      ROW_SAMPLE_B[rc] = rgba[i + 2];
      rc++;
    }
    if (rc >= 6) {
      invariant(n < BANNER_Y.length, `detectSplitBanner row buffer overflow: ${n}`);
      BANNER_Y[n] = y;
      BANNER_R[n] = smallMedianByte(ROW_SAMPLE_R, rc);
      BANNER_G[n] = smallMedianByte(ROW_SAMPLE_G, rc);
      BANNER_B[n] = smallMedianByte(ROW_SAMPLE_B, rc);
      n++;
    }
  }
  if (n < 8) return null;

  const topR0 = sliceMedianByte(BANNER_R, 0, 3);
  const topG0 = sliceMedianByte(BANNER_G, 0, 3);
  const topB0 = sliceMedianByte(BANNER_B, 0, 3);
  const botR0 = sliceMedianByte(BANNER_R, n - 3, n);
  const botG0 = sliceMedianByte(BANNER_G, n - 3, n);
  const botB0 = sliceMedianByte(BANNER_B, n - 3, n);
  const delta0 = colorDist3(topR0, topG0, topB0, botR0, botG0, botB0);
  if (delta0 < 42) return null;

  const tol0 = Math.min(26, Math.max(14, Math.round(delta0 * 0.22)));
  let topEnd = 0;
  while (topEnd < n) {
    const dTop = colorDist3(BANNER_R[topEnd], BANNER_G[topEnd], BANNER_B[topEnd], topR0, topG0, topB0);
    const dBot = colorDist3(BANNER_R[topEnd], BANNER_G[topEnd], BANNER_B[topEnd], botR0, botG0, botB0);
    if (dTop <= tol0 && dTop <= dBot) topEnd++;
    else break;
  }
  let botStart = n;
  while (botStart > topEnd) {
    const idx = botStart - 1;
    const dTop = colorDist3(BANNER_R[idx], BANNER_G[idx], BANNER_B[idx], topR0, topG0, topB0);
    const dBot = colorDist3(BANNER_R[idx], BANNER_G[idx], BANNER_B[idx], botR0, botG0, botB0);
    if (dBot <= tol0 && dBot < dTop) botStart--;
    else break;
  }
  const transRows = botStart - topEnd;
  if (topEnd < 2 || (n - botStart) < 2 || transRows < 0 || transRows > 2) return null;

  const seamPos = (topEnd + botStart) * 0.5;
  const ratio = seamPos / n;
  if (ratio < 0.08 || ratio > 0.92) return null;

  const topR = sliceMedianByte(BANNER_R, 0, topEnd);
  const topG = sliceMedianByte(BANNER_G, 0, topEnd);
  const topB = sliceMedianByte(BANNER_B, 0, topEnd);
  const botR = sliceMedianByte(BANNER_R, botStart, n);
  const botG = sliceMedianByte(BANNER_G, botStart, n);
  const botB = sliceMedianByte(BANNER_B, botStart, n);
  const delta = colorDist3(topR, topG, topB, botR, botG, botB);
  if (delta < 42) return null;

  const tol = Math.min(26, Math.max(14, Math.round(delta * 0.22)));
  for (let i = 0; i < topEnd; i++) {
    if (colorDist3(BANNER_R[i], BANNER_G[i], BANNER_B[i], topR, topG, topB) > tol) return null;
  }
  for (let i = botStart; i < n; i++) {
    if (colorDist3(BANNER_R[i], BANNER_G[i], BANNER_B[i], botR, botG, botB) > tol) return null;
  }

  const loR = (topR < botR ? topR : botR) - 24;
  const hiR = (topR > botR ? topR : botR) + 24;
  const loG = (topG < botG ? topG : botG) - 24;
  const hiG = (topG > botG ? topG : botG) + 24;
  const loB = (topB < botB ? topB : botB) - 24;
  const hiB = (topB > botB ? topB : botB) + 24;
  for (let i = topEnd; i < botStart; i++) {
    if (
      BANNER_R[i] < loR || BANNER_R[i] > hiR ||
      BANNER_G[i] < loG || BANNER_G[i] > hiG ||
      BANNER_B[i] < loB || BANNER_B[i] > hiB
    ) {
      return null;
    }
  }

  const seamJump = colorDist3(
    BANNER_R[topEnd - 1], BANNER_G[topEnd - 1], BANNER_B[topEnd - 1],
    BANNER_R[botStart], BANNER_G[botStart], BANNER_B[botStart]
  );
  const topDrift = colorDist3(
    BANNER_R[0], BANNER_G[0], BANNER_B[0],
    BANNER_R[topEnd - 1], BANNER_G[topEnd - 1], BANNER_B[topEnd - 1]
  );
  const botDrift = colorDist3(
    BANNER_R[botStart], BANNER_G[botStart], BANNER_B[botStart],
    BANNER_R[n - 1], BANNER_G[n - 1], BANNER_B[n - 1]
  );
  if (seamJump < Math.max(30, delta * 0.60) || (topDrift + botDrift) > seamJump * 0.85) {
    return null;
  }

  const ix0 = Math.max(0, Math.min(imgW, left + (right - left >= 6 ? 1 : 0)));
  const ix1 = Math.max(ix0, Math.min(imgW, right - (right - left >= 6 ? 1 : 0)));
  const measureRegionInk = (ry0, ry1, br, bg, bb) => {
    if (ix1 <= ix0 || ry1 <= ry0) return { frac: 0, count: 0 };
    const area = (ix1 - ix0) * (ry1 - ry0);
    const step = oddStep(Math.floor(Math.sqrt(area / 1200)));
    const stride = coprimeStride(step);
    const rLo = br - 36, rHi = br + 36;
    const gLo = bg - 36, gHi = bg + 36;
    const bLo = bb - 36, bHi = bb + 36;
    let total = 0;
    let ink = 0;
    for (let y = ry0, row = 0; y < ry1; y += step, row++) {
      const xOff = staggerOffset(row, step, stride);
      const rowOff = y * imgW;
      for (let x = ix0 + xOff; x < ix1; x += step) {
        const o = (rowOff + x) * 4;
        const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
        total++;
        if (r <= rLo || r >= rHi || g <= gLo || g >= gHi || b <= bLo || b >= bHi) ink++;
      }
    }
    return { frac: total > 0 ? ink / total : 0, count: ink };
  };

  const topY0 = BANNER_Y[0];
  const topY1 = BANNER_Y[topEnd - 1] + 1;
  const topMargin = topY1 - topY0 >= 8 ? 2 : (topY1 - topY0 >= 3 ? 1 : 0);
  const botY0 = BANNER_Y[botStart];
  const botY1 = BANNER_Y[n - 1] + 1;
  const botMargin = botY1 - botY0 >= 8 ? 2 : (botY1 - botY0 >= 3 ? 1 : 0);

  const topInk = measureRegionInk(topY0, topY1 - topMargin, topR, topG, topB);
  const botInk = measureRegionInk(botY0 + botMargin, botY1, botR, botG, botB);
  const hasTopInk = topInk.frac >= 0.015 && topInk.count >= 6;
  const hasBotInk = botInk.frac >= 0.015 && botInk.count >= 6;
  let textRegion;
  if (hasTopInk && !hasBotInk) textRegion = 'top';
  else if (hasBotInk && !hasTopInk) textRegion = 'bottom';
  else if (hasTopInk && hasBotInk) {
    if (topInk.frac > botInk.frac * 1.4 && topInk.count >= botInk.count) textRegion = 'top';
    else if (botInk.frac > topInk.frac * 1.4 && botInk.count >= topInk.count) textRegion = 'bottom';
    else textRegion = ratio > 0.55 ? 'top' : 'bottom';
  } else {
    textRegion = ratio > 0.55 ? 'top' : 'bottom';
  }

  const res = { top: [topR, topG, topB], bottom: [botR, botG, botB], seamRatio: +ratio.toFixed(3), textRegion };
  invariant(
    isValidRgb(res.top) && isValidRgb(res.bottom) &&
    (res.textRegion === 'top' || res.textRegion === 'bottom') &&
    Number.isFinite(res.seamRatio) && res.seamRatio > 0 && res.seamRatio < 1,
    'detectSplitBanner must emit valid RGB and textRegion'
  );
  return res;
}

function topKMedianRgb(rgbBuf, distBuf, n, k) {
  const count = k > n ? n : k;
  invariant(count >= 1 && count <= n, `invalid topK count ${count} for n=${n}`);
  let above = 0;
  let cutoff = 24;
  for (let d = 255; d >= 24; d--) {
    const c = HIST_D[d];
    if (c === 0) continue;
    if (above + c >= count) {
      cutoff = d;
      break;
    }
    above += c;
  }
  let rem = count - above;
  let taken = 0;
  HIST_R.fill(0);
  HIST_G.fill(0);
  HIST_B.fill(0);
  for (let i = 0; i < n; i++) {
    const di = distBuf[i];
    if (di > cutoff || (di === cutoff && rem > 0)) {
      if (di === cutoff) rem--;
      const px = rgbBuf[i];
      HIST_R[(px >>> 16) & 255]++;
      HIST_G[(px >>> 8) & 255]++;
      HIST_B[px & 255]++;
      taken++;
      if (taken === count) break;
    }
  }
  const rank = (count >> 1) + 1;
  return [histAtRank(HIST_R, rank), histAtRank(HIST_G, rank), histAtRank(HIST_B, rank)];
}

export function sampleInkAndWeight(rgba, imgW, imgH, bg, lineBoxesPx, { isLabel = false, bgPlane = null } = {}) {
  if (!lineBoxesPx?.length || !rgba || typeof rgba.length !== 'number' || imgW <= 0 || imgH <= 0 || rgba.length < imgW * imgH * 4) {
    return { bg, fg: pickInk(bg), bold: false, inverted: false, inkRatio: 0 };
  }

  HIST_D.fill(0);
  let fgLen = 0;
  let total = 0;
  let strongCount = 0;

  const bgR = bg[0], bgG = bg[1], bgB = bg[2];
  const rLo = bgR - 24, rHi = bgR + 24;
  const gLo = bgG - 24, gHi = bgG + 24;
  const bLo = bgB - 24, bHi = bgB + 24;

  const hasPlane = Boolean(bgPlane);
  const pcx = hasPlane ? bgPlane.cx : 0;
  const pcy = hasPlane ? bgPlane.cy : 0;
  const phw = hasPlane ? bgPlane.hw : 1;
  const phh = hasPlane ? bgPlane.hh : 1;
  const pr0 = hasPlane ? bgPlane.r[0] : 0;
  const pr1 = hasPlane ? bgPlane.r[1] : 0;
  const pr2 = hasPlane ? bgPlane.r[2] : 0;
  const pg0 = hasPlane ? bgPlane.g[0] : 0;
  const pg1 = hasPlane ? bgPlane.g[1] : 0;
  const pg2 = hasPlane ? bgPlane.g[2] : 0;
  const pb0 = hasPlane ? bgPlane.b[0] : 0;
  const pb1 = hasPlane ? bgPlane.b[1] : 0;
  const pb2 = hasPlane ? bgPlane.b[2] : 0;

  for (let bi = 0; bi < lineBoxesPx.length; bi++) {
    const lb = lineBoxesPx[bi];
    const trimY = lb.h * 0.14;
    const x0 = Math.max(0, Math.min(imgW, Math.floor(lb.x)));
    const y0 = Math.max(0, Math.min(imgH, Math.floor(lb.y + trimY)));
    const x1 = Math.max(0, Math.min(imgW, Math.ceil(lb.x + lb.w)));
    const y1 = Math.max(0, Math.min(imgH, Math.ceil(lb.y + lb.h - trimY)));
    if (x1 <= x0 || y1 <= y0) continue;
    const area = (x1 - x0) * (y1 - y0);
    const step = oddStep(Math.floor(Math.sqrt(area / 2400)));
    const stride = coprimeStride(step);
    const maxRows = Math.floor((y1 - y0 - 1) / step) + 1;
    const maxCols = Math.floor((x1 - x0 - 1) / step) + 1;
    ensureFgCap(fgLen, fgLen + maxRows * maxCols);

    const step4 = step << 2;
    if (hasPlane) {
      const invHw = 1 / phw;
      const rStep = pr1 * step * invHw;
      const gStep = pg1 * step * invHw;
      const bStep = pb1 * step * invHw;
      for (let y = y0, row = 0; y < y1; y += step, row++) {
        const xOff = staggerOffset(row, step, stride);
        const xStart = x0 + xOff;
        if (xStart >= x1) continue;
        const rowOff = y * imgW;
        const v = (y + 0.5 - pcy) / phh;
        const u0 = (xStart + 0.5 - pcx) * invHw;
        let rVal = pr0 + pr1 * u0 + pr2 * v;
        let gVal = pg0 + pg1 * u0 + pg2 * v;
        let bVal = pb0 + pb1 * u0 + pb2 * v;
        const oEnd = (rowOff + x1) << 2;
        for (let o = (rowOff + xStart) << 2; o < oEnd; o += step4) {
          const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
          let refR = Math.round(rVal);
          if (refR < 0) refR = 0; else if (refR > 255) refR = 255;
          let refG = Math.round(gVal);
          if (refG < 0) refG = 0; else if (refG > 255) refG = 255;
          let refB = Math.round(bVal);
          if (refB < 0) refB = 0; else if (refB > 255) refB = 255;
          rVal += rStep;
          gVal += gStep;
          bVal += bStep;
          let dr = r - refR; if (dr < 0) dr = -dr;
          let dg = g - refG; if (dg < 0) dg = -dg;
          let db = b - refB; if (db < 0) db = -db;
          const d = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
          total++;
          if (d >= 24) {
            if (d >= 36) strongCount++;
            fgRgbBuf[fgLen] = (r << 16) | (g << 8) | b;
            fgDistBuf[fgLen] = d;
            fgLen++;
            HIST_D[d]++;
          }
        }
      }
    } else {
      for (let y = y0, row = 0; y < y1; y += step, row++) {
        const xOff = staggerOffset(row, step, stride);
        const xStart = x0 + xOff;
        if (xStart >= x1) continue;
        const rowOff = y * imgW;
        const oEnd = (rowOff + x1) << 2;
        for (let o = (rowOff + xStart) << 2; o < oEnd; o += step4) {
          const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
          total++;
          if (r <= rLo || r >= rHi || g <= gLo || g >= gHi || b <= bLo || b >= bHi) {
            let dr = r - bgR; if (dr < 0) dr = -dr;
            let dg = g - bgG; if (dg < 0) dg = -dg;
            let db = b - bgB; if (db < 0) db = -db;
            const d = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
            if (d >= 36) strongCount++;
            fgRgbBuf[fgLen] = (r << 16) | (g << 8) | b;
            fgDistBuf[fgLen] = d;
            fgLen++;
            HIST_D[d]++;
          }
        }
      }
    }
  }

  const inkRatio = total > 0 ? strongCount / total : 0;
  if (fgLen < 6) return { bg, fg: pickInk(bg), bold: false, inverted: false, inkRatio };

  let rawInk = topKMedianRgb(fgRgbBuf, fgDistBuf, fgLen, Math.max(6, Math.ceil(fgLen * 0.18)));
  if (relLuminance(bg) > 0.75 && rgbChroma(rawInk[0], rawInk[1], rawInk[2]) <= 20) {
    const deepInk = topKMedianRgb(fgRgbBuf, fgDistBuf, fgLen, Math.max(6, Math.ceil(fgLen * 0.08)));
    if (rgbChroma(deepInk[0], deepInk[1], deepInk[2]) <= 20 && rgbLum(deepInk[0], deepInk[1], deepInk[2]) < rgbLum(rawInk[0], rawInk[1], rawInk[2])) {
      rawInk = deepInk;
    }
  }
  const enforced = enforcePolarityAndContrast(bg, rawInk, { isLabel });
  invariant(isValidRgb(enforced.bg) && isValidRgb(enforced.fg), 'sampleInkAndWeight must emit valid RGB');
  return {
    bg: enforced.bg,
    fg: enforced.fg,
    inverted: enforced.inverted,
    bold: inkRatio >= 0.38,
    inkRatio: +inkRatio.toFixed(3),
  };
}

function detectInteriorBgCandidates(rgba, imgW, imgH, lineBoxesPx, outerBg) {
  if (!rgba || typeof rgba.length !== 'number' || imgW <= 0 || imgH <= 0 || rgba.length < imgW * imgH * 4) return [];
  let n = 0;
  for (let bi = 0; bi < lineBoxesPx.length; bi++) {
    const lb = lineBoxesPx[bi];
    const trimY = lb.h * 0.14;
    const x0 = Math.max(0, Math.min(imgW, Math.floor(lb.x)));
    const y0 = Math.max(0, Math.min(imgH, Math.floor(lb.y + trimY)));
    const x1 = Math.max(0, Math.min(imgW, Math.ceil(lb.x + lb.w)));
    const y1 = Math.max(0, Math.min(imgH, Math.ceil(lb.y + lb.h - trimY)));
    if (x1 <= x0 || y1 <= y0) continue;
    const area = (x1 - x0) * (y1 - y0);
    const step = oddStep(Math.floor(Math.sqrt(area / 2400)));
    const stride = coprimeStride(step);
    const maxRows = Math.floor((y1 - y0 - 1) / step) + 1;
    const maxCols = Math.floor((x1 - x0 - 1) / step) + 1;
    ensureInteriorKeyCap(n, n + maxRows * maxCols);
    for (let y = y0, row = 0; y < y1; y += step, row++) {
      const xOff = staggerOffset(row, step, stride);
      const rowOff = y * imgW;
      for (let x = x0 + xOff; x < x1; x += step) {
        const i = (rowOff + x) * 4;
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        const lumInt = 299 * r + 587 * g + 114 * b;
        interiorKeyBuf[n++] = lumInt * PACK_SHIFT_MUL + ((r << 16) | (g << 8) | b);
      }
    }
  }
  if (n < MIN_SAMPLES * 2) return [];
  interiorKeyBuf.subarray(0, n).sort();

  const starts = [Math.floor(n * 0.52), Math.floor(n * 0.10), Math.floor(n * 0.30)];
  const ends = [Math.ceil(n * 0.90), Math.ceil(n * 0.48), Math.ceil(n * 0.70)];
  const candidates = [];
  for (let si = 0; si < 3; si++) {
    const s0 = starts[si];
    const s1 = ends[si];
    const len = s1 - s0;
    if (len < MIN_SAMPLES) continue;
    ensureInteriorSliceCap(len);
    for (let i = 0; i < len; i++) {
      interiorSliceBuf[i] = (interiorKeyBuf[s0 + i] % PACK_SHIFT_MUL) >>> 0;
    }
    const col = evalClusterPacked(interiorSliceBuf, len);
    if (!col || colorDist(col, outerBg) < 24) continue;
    let dup = false;
    for (let ci = 0; ci < candidates.length; ci++) {
      if (colorDist(candidates[ci], col) <= 10) {
        dup = true;
        break;
      }
    }
    if (!dup) candidates.push(col);
  }
  return candidates;
}

function recoverTexturedDarkInteriorBg(rgba, imgW, imgH, lineBoxesPx) {
  if (!lineBoxesPx?.length || !rgba || typeof rgba.length !== 'number' || imgW <= 0 || imgH <= 0 || rgba.length < imgW * imgH * 4) return null;
  HIST_R.fill(0);
  HIST_G.fill(0);
  HIST_B.fill(0);
  let coverLen = 0;
  let lightInkCount = 0;
  let total = 0;

  for (let bi = 0; bi < lineBoxesPx.length; bi++) {
    const lb = lineBoxesPx[bi];
    const trimY = lb.h * 0.12;
    const x0 = Math.max(0, Math.min(imgW, Math.floor(lb.x)));
    const y0 = Math.max(0, Math.min(imgH, Math.floor(lb.y + trimY)));
    const x1 = Math.max(0, Math.min(imgW, Math.ceil(lb.x + lb.w)));
    const y1 = Math.max(0, Math.min(imgH, Math.ceil(lb.y + lb.h - trimY)));
    if (x1 <= x0 || y1 <= y0) continue;
    const area = (x1 - x0) * (y1 - y0);
    const step = oddStep(Math.floor(Math.sqrt(area / 2400)));
    const stride = coprimeStride(step);
    const maxRows = Math.floor((y1 - y0 - 1) / step) + 1;
    const maxCols = Math.floor((x1 - x0 - 1) / step) + 1;
    ensureCoverCap(coverLen, coverLen + maxRows * maxCols);

    const step4 = step << 2;
    for (let y = y0, row = 0; y < y1; y += step, row++) {
      const xOff = staggerOffset(row, step, stride);
      const xStart = x0 + xOff;
      if (xStart >= x1) continue;
      const rowOff = y * imgW;
      const oEnd = (rowOff + x1) << 2;
      for (let o = (rowOff + xStart) << 2; o < oEnd; o += step4) {
        const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2];
        const lum1000 = 299 * r + 587 * g + 114 * b;
        total++;
        if (lum1000 < 160000) {
          coverRgbBuf[coverLen++] = (r << 16) | (g << 8) | b;
          HIST_R[r]++;
          HIST_G[g]++;
          HIST_B[b]++;
        } else if (lum1000 >= 200000) {
          const hi = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const lo = r < g ? (r < b ? r : b) : (g < b ? g : b);
          if (hi - lo <= 45) lightInkCount++;
        }
      }
    }
  }

  if (total < MIN_SAMPLES * 2 || coverLen < MIN_SAMPLES) return null;
  const coverFrac = coverLen / total;
  const lightFrac = lightInkCount / total;
  if (coverFrac < 0.54 || lightFrac < 0.03 || lightFrac > 0.45) return null;
  if (coverFrac - lightFrac < 0.12) return null;
  if (coverFrac + lightFrac < 0.72) return null;

  const rank0 = (coverLen >> 1) + 1;
  const r0 = histAtRank(HIST_R, rank0);
  const g0 = histAtRank(HIST_G, rank0);
  const b0 = histAtRank(HIST_B, rank0);

  HIST_R.fill(0);
  HIST_G.fill(0);
  HIST_B.fill(0);
  const r0Lo = r0 - 56, r0Hi = r0 + 56;
  const g0Lo = g0 - 56, g0Hi = g0 + 56;
  const b0Lo = b0 - 56, b0Hi = b0 + 56;
  let inlierCount = 0;
  for (let i = 0; i < coverLen; i++) {
    const c = coverRgbBuf[i];
    const r = (c >>> 16) & 255;
    const g = (c >>> 8) & 255;
    const b = c & 255;
    if (r >= r0Lo && r <= r0Hi && g >= g0Lo && g <= g0Hi && b >= b0Lo && b <= b0Hi) {
      inlierCount++;
      HIST_R[r]++;
      HIST_G[g]++;
      HIST_B[b]++;
    }
  }
  if (inlierCount < coverLen * 0.72) return null;

  const rank1 = (inlierCount >> 1) + 1;
  const r1 = histAtRank(HIST_R, rank1);
  const g1 = histAtRank(HIST_G, rank1);
  const b1 = histAtRank(HIST_B, rank1);
  const refined = [r1, g1, b1];
  const refinedLum = rgbLum(r1, g1, b1);
  const refinedRel = relLuminance(refined);
  if (refinedLum < 95 && refinedRel < 0.18) return refined;

  if (refinedLum <= 145 && refinedRel < 0.34) {
    HIST_R.fill(0);
    HIST_G.fill(0);
    HIST_B.fill(0);
    let tightCount = 0;
    let le32 = 0;
    for (let i = 0; i < coverLen; i++) {
      const c = coverRgbBuf[i];
      const r = (c >>> 16) & 255;
      const g = (c >>> 8) & 255;
      const b = c & 255;
      let dr = r - r1; if (dr < 0) dr = -dr;
      let dg = g - g1; if (dg < 0) dg = -dg;
      let db = b - b1; if (db < 0) db = -db;
      const d = dr > dg ? (dr > db ? dr : db) : (dg > db ? dg : db);
      if (d <= 42) {
        tightCount++;
        if (d <= 32) le32++;
        HIST_R[r]++;
        HIST_G[g]++;
        HIST_B[b]++;
      }
    }
    if (tightCount < coverLen * 0.72) return null;
    if (le32 >= Math.floor((tightCount - 1) * 0.9) + 1) {
      const rank2 = (tightCount >> 1) + 1;
      return [histAtRank(HIST_R, rank2), histAtRank(HIST_G, rank2), histAtRank(HIST_B, rank2)];
    }
  }
  return null;
}

function percentileFromHist(hist, total, q) {
  if (total <= 0) return 0;
  const target = Math.max(1, Math.ceil(total * q));
  let acc = 0;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target) return v;
  }
  return 255;
}

export function preprocessForOcr(rgba, w, h, opts = {}) {
  const valid = rgba && typeof rgba.length === 'number' &&
    Number.isFinite(w) && Number.isFinite(h) &&
    w > 0 && h > 0 && rgba.length >= w * h * 4;
  if (!valid) {
    return {
      data: new Uint8ClampedArray(0),
      width: 0,
      height: 0,
      applied: false,
      metrics: { p5: 0, p95: 0, dynamicRange: 0, illumSpread: 0 },
    };
  }

  const width = Math.floor(w);
  const height = Math.floor(h);
  const totalPx = width * height;
  const byteLen = totalPx * 4;
  const step = totalPx > 250000 ? 2 : 1;

  const cols = Math.max(1, Math.min(width >= 48 ? 6 : 4, width));
  const rows = Math.max(1, Math.min(height >= 48 ? 6 : 4, height));
  const numTiles = cols * rows;
  invariant(numTiles <= 36, `preprocessForOcr tile count overflow: ${numTiles}`);
  ensureOcrWidthCap(width);

  OCR_GLOBAL_HIST.fill(0);
  OCR_TILE_HISTS.fill(0, 0, numTiles * 256);
  OCR_TILE_COUNTS.fill(0, 0, numTiles);

  for (let x = 0; x < width; x += step) {
    const tx = Math.floor((x * cols) / width);
    ocrTxBuf[x] = tx < cols ? tx : cols - 1;
  }

  let sampleCount = 0;
  for (let y = 0; y < height; y += step) {
    const tyRaw = Math.floor((y * rows) / height);
    const tyBase = (tyRaw < rows ? tyRaw : rows - 1) * cols;
    const rowOff = y * width;
    for (let x = 0; x < width; x += step) {
      const o = (rowOff + x) * 4;
      const lum = Math.round(0.299 * rgba[o] + 0.587 * rgba[o + 1] + 0.114 * rgba[o + 2]);
      OCR_GLOBAL_HIST[lum]++;
      const tIdx = tyBase + ocrTxBuf[x];
      OCR_TILE_HISTS[(tIdx << 8) + lum]++;
      OCR_TILE_COUNTS[tIdx]++;
      sampleCount++;
    }
  }

  const p0 = percentileFromHist(OCR_GLOBAL_HIST, sampleCount, 0.002);
  const p1 = percentileFromHist(OCR_GLOBAL_HIST, sampleCount, 0.01);
  const p2 = percentileFromHist(OCR_GLOBAL_HIST, sampleCount, 0.02);
  const p5 = percentileFromHist(OCR_GLOBAL_HIST, sampleCount, 0.05);
  const p95 = percentileFromHist(OCR_GLOBAL_HIST, sampleCount, 0.95);
  const p99 = percentileFromHist(OCR_GLOBAL_HIST, sampleCount, 0.995);
  const dynamicRange = p95 - p5;

  let minTile = 255;
  let maxTile = 0;
  for (let t = 0; t < numTiles; t++) {
    const cnt = OCR_TILE_COUNTS[t];
    if (cnt === 0) {
      OCR_TILE_BG[t] = p95 || 240;
      continue;
    }
    const sub = OCR_TILE_HISTS.subarray(t << 8, (t + 1) << 8);
    const bgVal = percentileFromHist(sub, cnt, 0.85);
    OCR_TILE_BG[t] = bgVal;
    if (bgVal < minTile) minTile = bgVal;
    if (bgVal > maxTile) maxTile = bgVal;
  }
  const illumSpread = maxTile >= minTile ? (maxTile - minTile) : 0;
  const metrics = { p5, p95, dynamicRange, illumSpread };

  const illumThreshold = Number.isFinite(opts?.illumThreshold) ? opts.illumThreshold : 28;
  const rangeThreshold = Number.isFinite(opts?.rangeThreshold) ? opts.rangeThreshold : 155;
  const needsIllum = illumSpread >= illumThreshold && maxTile >= 80;
  const isSparseCrisp = p1 <= 55 && p95 >= 235;
  const needsStretch = !isSparseCrisp && dynamicRange < rangeThreshold && (p99 - p0) >= 12;

  if (!needsIllum && !needsStretch) {
    const passthrough = rgba instanceof Uint8ClampedArray
      ? (rgba.length === byteLen ? rgba : rgba.subarray(0, byteLen))
      : (rgba instanceof Uint8Array
        ? new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, byteLen)
        : new Uint8ClampedArray(rgba.slice(0, byteLen)));
    invariant(
      passthrough instanceof Uint8ClampedArray && passthrough.length === byteLen,
      'preprocessForOcr passthrough length mismatch'
    );
    return {
      data: passthrough,
      width,
      height,
      applied: false,
      metrics,
    };
  }

  const out = new Uint8ClampedArray(byteLen);
  if (needsIllum) {
    const targetBg = 248;
    const invW = cols / width;
    const invH = rows / height;
    const maxIx = cols - 2;
    for (let x = 0; x < width; x++) {
      if (cols > 1) {
        const u = (x + 0.5) * invW - 0.5;
        let ix0 = Math.floor(u);
        if (ix0 < 0) ix0 = 0; else if (ix0 > maxIx) ix0 = maxIx;
        ocrIx0Buf[x] = ix0;
        ocrFxBuf[x] = u - ix0;
      } else {
        ocrIx0Buf[x] = 0;
        ocrFxBuf[x] = 0;
      }
    }

    const maxIy = rows - 2;
    for (let y = 0; y < height; y++) {
      let iy0 = 0;
      let iy1 = 0;
      let fy = 0;
      if (rows > 1) {
        const v = (y + 0.5) * invH - 0.5;
        iy0 = Math.floor(v);
        if (iy0 < 0) iy0 = 0; else if (iy0 > maxIy) iy0 = maxIy;
        iy1 = iy0 + 1;
        fy = v - iy0;
      }
      const r0Base = iy0 * cols;
      const r1Base = iy1 * cols;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const ix0 = ocrIx0Buf[x];
        const ix1 = cols > 1 ? ix0 + 1 : 0;
        const fx = ocrFxBuf[x];
        const b00 = OCR_TILE_BG[r0Base + ix0];
        const b10 = OCR_TILE_BG[r0Base + ix1];
        const b01 = OCR_TILE_BG[r1Base + ix0];
        const b11 = OCR_TILE_BG[r1Base + ix1];
        const topB = b00 + (b10 - b00) * fx;
        const botB = b01 + (b11 - b01) * fx;
        let localB = topB + (botB - topB) * fy;
        if (localB < 32) localB = 32; else if (localB > 255) localB = 255;
        let gain = targetBg / localB;
        if (gain < 0.8) gain = 0.8; else if (gain > 3.5) gain = 3.5;
        const o = (rowOff + x) * 4;
        out[o] = Math.round(rgba[o] * gain);
        out[o + 1] = Math.round(rgba[o + 1] * gain);
        out[o + 2] = Math.round(rgba[o + 2] * gain);
        out[o + 3] = rgba[o + 3];
      }
    }

    OCR_GLOBAL_HIST.fill(0);
    let midCount = 0;
    for (let y = 0; y < height; y += step) {
      const rowOff = y * width;
      for (let x = 0; x < width; x += step) {
        const o = (rowOff + x) * 4;
        OCR_GLOBAL_HIST[Math.round(0.299 * out[o] + 0.587 * out[o + 1] + 0.114 * out[o + 2])]++;
        midCount++;
      }
    }
    const m0 = percentileFromHist(OCR_GLOBAL_HIST, midCount, 0.002);
    const m2 = percentileFromHist(OCR_GLOBAL_HIST, midCount, 0.02);
    const m5 = percentileFromHist(OCR_GLOBAL_HIST, midCount, 0.05);
    const m95 = percentileFromHist(OCR_GLOBAL_HIST, midCount, 0.95);
    const m99 = percentileFromHist(OCR_GLOBAL_HIST, midCount, 0.995);
    if ((m95 - m5) < 165 && (m99 - m0) >= 12 && (m95 - m2) >= 10) {
      const scale = Math.min(6.5, (248 - 16) / (m95 - m2));
      for (let v = 0; v < 256; v++) OCR_STRETCH_LUT[v] = clampByte(16 + (v - m2) * scale);
      for (let o = 0; o < byteLen; o += 4) {
        out[o] = OCR_STRETCH_LUT[out[o]];
        out[o + 1] = OCR_STRETCH_LUT[out[o + 1]];
        out[o + 2] = OCR_STRETCH_LUT[out[o + 2]];
      }
    }
  } else {
    const lo = p2;
    const hi = p95;
    const span = Math.max(10, hi - lo);
    const scale = Math.min(6.5, (248 - 16) / span);
    for (let v = 0; v < 256; v++) OCR_STRETCH_LUT[v] = clampByte(16 + (v - lo) * scale);
    for (let o = 0; o < byteLen; o += 4) {
      out[o] = OCR_STRETCH_LUT[rgba[o]];
      out[o + 1] = OCR_STRETCH_LUT[rgba[o + 1]];
      out[o + 2] = OCR_STRETCH_LUT[rgba[o + 2]];
      out[o + 3] = rgba[o + 3];
    }
  }

  return { data: out, width, height, applied: true, metrics };
}

export function sampleBlockColors(rgba, imgW, imgH, boxPx, { preferSides = false, lineBoxesPx = null } = {}) {
  const left = Math.floor(boxPx.x);
  const top = Math.floor(boxPx.y);
  const right = Math.ceil(boxPx.x + boxPx.w);
  const bottom = Math.ceil(boxPx.y + boxPx.h);
  const validImg = Boolean(rgba && typeof rgba.length === 'number') &&
    Number.isFinite(imgW) && Number.isFinite(imgH) &&
    imgW > 0 && imgH > 0 && rgba.length >= imgW * imgH * 4;
  const y0 = validImg ? Math.max(0, Math.min(imgH, top - RING_PX)) : 0;
  const y1 = validImg ? Math.max(0, Math.min(imgH, bottom + RING_PX)) : 0;
  const x0 = validImg ? Math.max(0, Math.min(imgW, left - RING_PX)) : 0;
  const x1 = validImg ? Math.max(0, Math.min(imgW, right + RING_PX)) : 0;

  const clLeft = Math.max(x0, Math.min(x1, left));
  const clRight = Math.max(clLeft, Math.min(x1, right));
  const clTop = Math.max(y0, Math.min(y1, top));
  const clBottom = Math.max(clTop, Math.min(y1, bottom));
  const perim = 2 * ((x1 - x0) + (y1 - y0));
  const step = oddStep(Math.floor(perim / 160));
  const stride = coprimeStride(step);

  const hSpan = x1 > x0 ? Math.floor((x1 - x0 - 1) / step) + 1 : 0;
  const vSpan = clBottom > clTop ? Math.floor((clBottom - clTop - 1) / step) + 1 : 0;
  const maxRing = (clTop - y0 + (y1 - clBottom)) * hSpan + (clLeft - x0 + (x1 - clRight)) * vSpan;
  ensureRingCap(maxRing);

  let ringLen = 0;
  for (let y = y0, row = 0; y < clTop; y++, row++) {
    const xOff = staggerOffset(row, step, stride);
    const rowOff = y * imgW;
    for (let x = x0 + xOff; x < x1; x += step) {
      const i = (rowOff + x) * 4;
      ringRgbBuf[ringLen] = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
      ringXBuf[ringLen] = x;
      ringYBuf[ringLen] = y;
      ringSideBuf[ringLen] = 0;
      ringLen++;
    }
  }
  for (let y = clBottom, row = 4; y < y1; y++, row++) {
    const xOff = staggerOffset(row, step, stride);
    const rowOff = y * imgW;
    for (let x = x0 + xOff; x < x1; x += step) {
      const i = (rowOff + x) * 4;
      ringRgbBuf[ringLen] = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
      ringXBuf[ringLen] = x;
      ringYBuf[ringLen] = y;
      ringSideBuf[ringLen] = 1;
      ringLen++;
    }
  }
  for (let x = x0, col = 8; x < clLeft; x++, col++) {
    const yOff = staggerOffset(col, step, stride);
    for (let y = clTop + yOff; y < clBottom; y += step) {
      const i = (y * imgW + x) * 4;
      ringRgbBuf[ringLen] = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
      ringXBuf[ringLen] = x;
      ringYBuf[ringLen] = y;
      ringSideBuf[ringLen] = 2;
      ringLen++;
    }
  }
  for (let x = clRight, col = 12; x < x1; x++, col++) {
    const yOff = staggerOffset(col, step, stride);
    for (let y = clTop + yOff; y < clBottom; y += step) {
      const i = (y * imgW + x) * 4;
      ringRgbBuf[ringLen] = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
      ringXBuf[ringLen] = x;
      ringYBuf[ringLen] = y;
      ringSideBuf[ringLen] = 3;
      ringLen++;
    }
  }

  const ringColor = evalClusterPacked(ringRgbBuf, ringLen);

  let sideColor = null;
  if (validImg && (preferSides || (!ringColor && (bottom - top) <= 46))) {
    const midY0 = Math.max(0, Math.min(imgH, Math.floor(top + (bottom - top) * 0.25)));
    const midY1 = Math.max(0, Math.min(imgH, Math.ceil(bottom - (bottom - top) * 0.25)));
    const slx0 = Math.max(0, Math.min(imgW, left - 8));
    const slx1 = Math.max(0, Math.min(imgW, left - 1));
    const srx0 = Math.max(0, Math.min(imgW, right + 1));
    const srx1 = Math.max(0, Math.min(imgW, right + 8));
    const maxSide = Math.max(0, midY1 - midY0) * (Math.max(0, slx1 - slx0) + Math.max(0, srx1 - srx0));
    if (maxSide >= MIN_SAMPLES) {
      ensureSideCap(maxSide);
      let sideLen = 0;
      for (let y = midY0; y < midY1; y++) {
        const rowOff = y * imgW;
        for (let x = slx0; x < slx1; x++) {
          const i = (rowOff + x) * 4;
          sideRgbBuf[sideLen++] = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
        }
        for (let x = srx0; x < srx1; x++) {
          const i = (rowOff + x) * 4;
          sideRgbBuf[sideLen++] = (rgba[i] << 16) | (rgba[i + 1] << 8) | rgba[i + 2];
        }
      }
      sideColor = evalClusterPacked(sideRgbBuf, sideLen);
    }
  }

  const allowSplit = preferSides || (!ringColor && lineBoxesPx?.length === 1 && (bottom - top) <= 56);
  const splitBg = allowSplit ? detectSplitBanner(rgba, imgW, imgH, left, top, right, bottom) : null;
  const matched = splitBg
    ? (splitBg.textRegion === 'top' ? splitBg.top : splitBg.bottom)
    : (preferSides ? (sideColor || ringColor) : (ringColor || sideColor));
  const shadowPlane = !matched ? evalShadowPlanePacked(ringRgbBuf, ringXBuf, ringYBuf, ringSideBuf, ringLen, left, top, right, bottom) : null;
  const darkBrushBg = (!matched && !shadowPlane && lineBoxesPx?.length)
    ? recoverTexturedDarkInteriorBg(rgba, imgW, imgH, lineBoxesPx)
    : null;
  const resolved = matched || (shadowPlane ? shadowPlane.bg : null) || darkBrushBg;
  let bg = resolved || FALLBACK_BG;
  const confident = !!resolved;

  let fg = pickInk(bg);
  let bold = false;
  let inverted = false;
  let inkRatio = 0;
  if (confident && lineBoxesPx?.length) {
    let activeLineBoxes = lineBoxesPx;
    if (splitBg) {
      const seamY = top + (bottom - top) * splitBg.seamRatio;
      const activeY0 = splitBg.textRegion === 'top' ? top : seamY;
      const activeY1 = splitBg.textRegion === 'top' ? seamY : bottom;
      const clipped = [];
      for (const lb of lineBoxesPx) {
        const ly0 = Math.max(lb.y, activeY0);
        const ly1 = Math.min(lb.y + lb.h, activeY1);
        if (ly1 - ly0 >= 3) clipped.push({ ...lb, y: ly0, h: ly1 - ly0 });
      }
      if (clipped.length) activeLineBoxes = clipped;
    }
    let sampled = sampleInkAndWeight(rgba, imgW, imgH, bg, activeLineBoxes, {
      isLabel: preferSides,
      bgPlane: shadowPlane,
    });
    if (!splitBg && !darkBrushBg && sampled.inkRatio >= 0.58) {
      const candidates = detectInteriorBgCandidates(rgba, imgW, imgH, lineBoxesPx, bg);
      let best = sampled;
      for (const interiorBg of candidates) {
        const retry = sampleInkAndWeight(rgba, imgW, imgH, interiorBg, lineBoxesPx, { isLabel: preferSides });
        if (retry.inkRatio < sampled.inkRatio - 0.2 && retry.inkRatio < best.inkRatio) {
          best = retry;
        }
      }
      sampled = best;
    }
    bg = sampled.bg;
    fg = sampled.fg;
    bold = sampled.bold;
    inverted = sampled.inverted;
    inkRatio = sampled.inkRatio;
    if (splitBg) {
      if (splitBg.textRegion === 'top') splitBg.top = bg;
      else splitBg.bottom = bg;
    }
  }

  invariant(isValidRgb(bg) && isValidRgb(fg), 'sampleBlockColors must emit valid RGB');
  if (splitBg) {
    invariant(
      isValidRgb(splitBg.top) && isValidRgb(splitBg.bottom) &&
      (splitBg.textRegion === 'top' || splitBg.textRegion === 'bottom'),
      'sampleBlockColors emitted invalid splitBg'
    );
  }
  const lum = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
  return { bg, fg, dark: confident && lum < 95, confident, bold, inverted, inkRatio, splitBg };
}

export function preprocessForLayout(rgba, imgW, imgH, opts = {}) {
  invariant(Boolean(rgba && typeof rgba.length === 'number'), 'preprocessForLayout requires RGBA pixel buffer');
  invariant(
    Number.isInteger(imgW) && imgW >= 1 && imgW <= LAYOUT_MAX_SRC_DIM &&
    Number.isInteger(imgH) && imgH >= 1 && imgH <= LAYOUT_MAX_SRC_DIM,
    `preprocessForLayout invalid source dimensions: ${imgW}x${imgH}`
  );
  invariant(
    rgba.length >= imgW * imgH * 4,
    `preprocessForLayout RGBA buffer too short: ${rgba.length} < ${imgW * imgH * 4}`
  );

  const sizeObj = opts?.size && typeof opts.size === 'object' ? opts.size : null;
  const targetW = opts?.targetW ?? sizeObj?.width ?? LAYOUT_DEFAULT_SIZE;
  const targetH = opts?.targetH ?? sizeObj?.height ?? LAYOUT_DEFAULT_SIZE;
  invariant(
    Number.isInteger(targetW) && targetW >= 1 && targetW <= LAYOUT_MAX_TARGET_DIM &&
    Number.isInteger(targetH) && targetH >= 1 && targetH <= LAYOUT_MAX_TARGET_DIM,
    `preprocessForLayout invalid target dimensions: ${targetW}x${targetH}`
  );

  const dtype = opts?.dtype === 'uint8' ? 'uint8' : 'float32';
  const doRescale = opts?.doRescale !== undefined
    ? Boolean(opts.doRescale)
    : (opts?.do_rescale !== undefined ? Boolean(opts.do_rescale) : true);
  const rescaleFactor = opts?.rescaleFactor ?? opts?.rescale_factor ?? LAYOUT_DEFAULT_RESCALE;
  invariant(
    typeof rescaleFactor === 'number' && Number.isFinite(rescaleFactor) && rescaleFactor > 0,
    `preprocessForLayout invalid rescaleFactor: ${rescaleFactor}`
  );

  const doNormalize = opts?.doNormalize !== undefined
    ? Boolean(opts.doNormalize)
    : Boolean(opts?.do_normalize);
  const mean = opts?.mean ?? opts?.image_mean ?? LAYOUT_DEFAULT_MEAN;
  const std = opts?.std ?? opts?.image_std ?? LAYOUT_DEFAULT_STD;
  if (doNormalize) {
    invariant(
      Array.isArray(mean) && mean.length === 3 &&
      Number.isFinite(mean[0]) && Number.isFinite(mean[1]) && Number.isFinite(mean[2]),
      'preprocessForLayout invalid normalization mean'
    );
    invariant(
      Array.isArray(std) && std.length === 3 &&
      Number.isFinite(std[0]) && std[0] > 0 &&
      Number.isFinite(std[1]) && std[1] > 0 &&
      Number.isFinite(std[2]) && std[2] > 0,
      'preprocessForLayout invalid normalization std'
    );
  }

  const x0Arr = new Int32Array(targetW);
  const x1Arr = new Int32Array(targetW);
  const fxArr = new Float64Array(targetW);
  const scaleX = imgW / targetW;
  const maxSrcX = imgW - 1;
  for (let dx = 0; dx < targetW; dx++) {
    const sx = (dx + 0.5) * scaleX - 0.5;
    if (sx <= 0) {
      x0Arr[dx] = 0;
      x1Arr[dx] = 0;
      fxArr[dx] = 0;
    } else if (sx >= maxSrcX) {
      const off = maxSrcX << 2;
      x0Arr[dx] = off;
      x1Arr[dx] = off;
      fxArr[dx] = 0;
    } else {
      const ix0 = Math.floor(sx);
      x0Arr[dx] = ix0 << 2;
      x1Arr[dx] = (ix0 + 1) << 2;
      fxArr[dx] = sx - ix0;
    }
  }

  const planeSize = targetW * targetH;
  const totalLen = planeSize * 3;
  const tensor = dtype === 'uint8' ? new Uint8Array(totalLen) : new Float32Array(totalLen);
  const gOff = planeSize;
  const bOff = planeSize * 2;

  const scale = doRescale ? rescaleFactor : 1;
  const mulR = doNormalize ? scale / std[0] : scale;
  const mulG = doNormalize ? scale / std[1] : scale;
  const mulB = doNormalize ? scale / std[2] : scale;
  const addR = doNormalize ? -mean[0] / std[0] : 0;
  const addG = doNormalize ? -mean[1] / std[1] : 0;
  const addB = doNormalize ? -mean[2] / std[2] : 0;

  const scaleY = imgH / targetH;
  const maxSrcY = imgH - 1;
  let allFinite = true;
  let outIdx = 0;

  for (let dy = 0; dy < targetH; dy++) {
    const sy = (dy + 0.5) * scaleY - 0.5;
    let iy0;
    let iy1;
    let fy;
    if (sy <= 0) {
      iy0 = 0;
      iy1 = 0;
      fy = 0;
    } else if (sy >= maxSrcY) {
      iy0 = maxSrcY;
      iy1 = maxSrcY;
      fy = 0;
    } else {
      iy0 = Math.floor(sy);
      iy1 = iy0 + 1;
      fy = sy - iy0;
    }
    const row0 = (iy0 * imgW) << 2;
    const row1 = (iy1 * imgW) << 2;
    const w0y = 1 - fy;
    const w1y = fy;

    if (dtype === 'uint8') {
      for (let dx = 0; dx < targetW; dx++, outIdx++) {
        const ox0 = x0Arr[dx];
        const ox1 = x1Arr[dx];
        const fx = fxArr[dx];
        const w0x = 1 - fx;
        const w00 = w0x * w0y;
        const w10 = fx * w0y;
        const w01 = w0x * w1y;
        const w11 = fx * w1y;
        const i00 = row0 + ox0;
        const i10 = row0 + ox1;
        const i01 = row1 + ox0;
        const i11 = row1 + ox1;
        const r = rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11;
        const g = rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11;
        const b = rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11;
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) allFinite = false;
        tensor[outIdx] = clampByte(r);
        tensor[gOff + outIdx] = clampByte(g);
        tensor[bOff + outIdx] = clampByte(b);
      }
    } else {
      for (let dx = 0; dx < targetW; dx++, outIdx++) {
        const ox0 = x0Arr[dx];
        const ox1 = x1Arr[dx];
        const fx = fxArr[dx];
        const w0x = 1 - fx;
        const w00 = w0x * w0y;
        const w10 = fx * w0y;
        const w01 = w0x * w1y;
        const w11 = fx * w1y;
        const i00 = row0 + ox0;
        const i10 = row0 + ox1;
        const i01 = row1 + ox0;
        const i11 = row1 + ox1;
        const r = rgba[i00] * w00 + rgba[i10] * w10 + rgba[i01] * w01 + rgba[i11] * w11;
        const g = rgba[i00 + 1] * w00 + rgba[i10 + 1] * w10 + rgba[i01 + 1] * w01 + rgba[i11 + 1] * w11;
        const b = rgba[i00 + 2] * w00 + rgba[i10 + 2] * w10 + rgba[i01 + 2] * w01 + rgba[i11 + 2] * w11;
        const vr = r * mulR + addR;
        const vg = g * mulG + addG;
        const vb = b * mulB + addB;
        if (!Number.isFinite(vr) || !Number.isFinite(vg) || !Number.isFinite(vb)) allFinite = false;
        tensor[outIdx] = vr;
        tensor[gOff + outIdx] = vg;
        tensor[bOff + outIdx] = vb;
      }
    }
  }

  invariant(allFinite, 'preprocessForLayout produced non-finite tensor output');
  invariant(tensor.length === totalLen && outIdx === planeSize, 'preprocessForLayout output length mismatch');
  return {
    tensor,
    dims: [1, 3, targetH, targetW],
    srcW: imgW,
    srcH: imgH,
    targetW,
    targetH,
  };
}

export function rgbCss([r, g, b]) {
  return `rgb(${r},${g},${b})`;
}
