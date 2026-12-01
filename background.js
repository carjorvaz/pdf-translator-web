// Perimeter-ring background color sampler + foreground ink-polarity & stroke-weight estimator.
// Preserves inverted white-on-gray/dark book lettering, detects split banner edges without
// biting into header bars, and enforces WCAG-legible contrast.

const RING_PX = 4;
const MIN_SAMPLES = 8;
const INLIER_DIST = 30;
const MAX_P90 = 22;
const MIN_INLIER_RATIO = 0.72;

// Planar lighting recovery for low-chroma directional book-gutter shadows + bleed-through speckle.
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

function medianRgb(samples) {
  const r = [], g = [], b = [];
  for (const s of samples) { r.push(s[0]); g.push(s[1]); b.push(s[2]); }
  r.sort((a, b) => a - b);
  g.sort((a, b) => a - b);
  b.sort((a, b) => a - b);
  const mid = samples.length >> 1;
  return [r[mid], g[mid], b[mid]];
}

function colorDist(a, b) {
  return Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]), Math.abs(a[2] - b[2]));
}

function clampByte(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}

function rgbChroma(r, g, b) {
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function rgbLum(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function evalPlaneRgb(plane, x, y) {
  const u = (x + 0.5 - plane.cx) / plane.hw;
  const v = (y + 0.5 - plane.cy) / plane.hh;
  return [
    clampByte(plane.r[0] + plane.r[1] * u + plane.r[2] * v),
    clampByte(plane.g[0] + plane.g[1] * u + plane.g[2] * v),
    clampByte(plane.b[0] + plane.b[1] * u + plane.b[2] * v),
  ];
}

function fitRgbPlane(pts) {
  const n = pts.length;
  if (n < 6) return null;
  let su = 0, sv = 0, suu = 0, suv = 0, svv = 0;
  let sr = 0, sru = 0, srv = 0;
  let sg = 0, sgu = 0, sgv = 0;
  let sb = 0, sbu = 0, sbv = 0;

  for (let i = 0; i < n; i++) {
    const p = pts[i];
    const r = p[0], g = p[1], b = p[2], u = p[3], v = p[4];
    su += u; sv += v;
    suu += u * u; suv += u * v; svv += v * v;
    sr += r; sru += r * u; srv += r * v;
    sg += g; sgu += g * u; sgv += g * v;
    sb += b; sbu += b * u; sbv += b * v;
  }

  const invN = 1 / n;
  su *= invN; sv *= invN;
  suu *= invN; suv *= invN; svv *= invN;
  sr *= invN; sru *= invN; srv *= invN;
  sg *= invN; sgu *= invN; sgv *= invN;
  sb *= invN; sbu *= invN; sbv *= invN;

  const c00 = suu * svv - suv * suv;
  const c01 = -(su * svv - suv * sv);
  const c02 = su * suv - suu * sv;
  const c11 = svv - sv * sv;
  const c12 = -(suv - su * sv);
  const c22 = suu - su * su;
  const det = c00 + su * c01 + sv * c02;
  if (!Number.isFinite(det) || Math.abs(det) < 0.02) return null;

  const invDet = 1 / det;
  const solve = (y0, y1, y2) => [
    (c00 * y0 + c01 * y1 + c02 * y2) * invDet,
    (c01 * y0 + c11 * y1 + c12 * y2) * invDet,
    (c02 * y0 + c12 * y1 + c22 * y2) * invDet,
  ];
  return {
    r: solve(sr, sru, srv),
    g: solve(sg, sgu, sgv),
    b: solve(sb, sbu, sbv),
  };
}

// Fit a robust 2D linear lighting plane to perimeter ring samples to recover smooth,
// low-chroma directional book-gutter shadows (horizontal/vertical/diagonal) + verso
// bleed-through speckle while rejecting checkerboards, sharp seams, and photo gradients.
function evalShadowPlane(ringSamples, left, top, right, bottom) {
  if (ringSamples.length < PLANE_MIN_SAMPLES) return null;
  const w = right - left;
  const h = bottom - top;
  if (w < 12 && h < 12) return null;

  const cx = (left + right) * 0.5;
  const cy = (top + bottom) * 0.5;
  const hw = Math.max(1, w * 0.5);
  const hh = Math.max(1, h * 0.5);

  const pts = ringSamples.map((s) => [
    s[0], s[1], s[2],
    (s[3] + 0.5 - cx) / hw,
    (s[4] + 0.5 - cy) / hh,
    s[5],
  ]);

  let plane = fitRgbPlane(pts);
  if (!plane) return null;

  // Median-center Pass-1 residuals so one-sided dark bleed-through speckles do not skew trimming.
  const dRs = [], dGs = [], dBs = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const u = p[3], v = p[4];
    dRs.push(p[0] - (plane.r[0] + plane.r[1] * u + plane.r[2] * v));
    dGs.push(p[1] - (plane.g[0] + plane.g[1] * u + plane.g[2] * v));
    dBs.push(p[2] - (plane.b[0] + plane.b[1] * u + plane.b[2] * v));
  }
  dRs.sort((a, b) => a - b);
  dGs.sort((a, b) => a - b);
  dBs.sort((a, b) => a - b);
  const mid = pts.length >> 1;
  plane.r[0] += dRs[mid];
  plane.g[0] += dGs[mid];
  plane.b[0] += dBs[mid];

  // Two trimmed OLS refits reject dark bleed-through speckles and dust cleanly.
  const minInliers = Math.max(PLANE_MIN_SAMPLES, pts.length * PLANE_MIN_INLIER_RATIO);
  for (let pass = 0; pass < 2; pass++) {
    const inliers = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      const u = p[3], v = p[4];
      const dr = Math.abs(p[0] - (plane.r[0] + plane.r[1] * u + plane.r[2] * v));
      const dg = Math.abs(p[1] - (plane.g[0] + plane.g[1] * u + plane.g[2] * v));
      const db = Math.abs(p[2] - (plane.b[0] + plane.b[1] * u + plane.b[2] * v));
      if (Math.max(dr, dg, db) <= PLANE_INLIER_DIST) inliers.push(p);
    }
    if (inliers.length < minInliers) return null;
    const refit = fitRgbPlane(inliers);
    if (!refit) return null;
    plane = refit;
  }

  const allDevs = [];
  const inlierChromas = [];
  let hTotal = 0, vTotal = 0;
  const hDevs = [], vDevs = [];

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const u = p[3], v = p[4];
    const dr = Math.abs(p[0] - (plane.r[0] + plane.r[1] * u + plane.r[2] * v));
    const dg = Math.abs(p[1] - (plane.g[0] + plane.g[1] * u + plane.g[2] * v));
    const db = Math.abs(p[2] - (plane.b[0] + plane.b[1] * u + plane.b[2] * v));
    const dev = Math.max(dr, dg, db);
    const isH = p[5] < 2;
    if (isH) hTotal++; else vTotal++;
    if (dev <= PLANE_INLIER_DIST) {
      allDevs.push(dev);
      inlierChromas.push(rgbChroma(p[0], p[1], p[2]));
      if (isH) hDevs.push(dev); else vDevs.push(dev);
    }
  }

  if (allDevs.length < minInliers) return null;
  allDevs.sort((a, b) => a - b);
  if (allDevs[Math.floor((allDevs.length - 1) * 0.9)] > PLANE_MAX_P90) return null;

  // Reject sharp step seams (e.g., split banner across left/right strips on wide boxes).
  if (hTotal >= MIN_SAMPLES) {
    if (hDevs.length < hTotal * PLANE_STRIP_MIN_INLIER_RATIO) return null;
    hDevs.sort((a, b) => a - b);
    if (hDevs[Math.floor((hDevs.length - 1) * 0.9)] > PLANE_STRIP_MAX_P90) return null;
  }
  if (vTotal >= MIN_SAMPLES) {
    if (vDevs.length < vTotal * PLANE_STRIP_MIN_INLIER_RATIO) return null;
    vDevs.sort((a, b) => a - b);
    if (vDevs[Math.floor((vDevs.length - 1) * 0.9)] > PLANE_STRIP_MAX_P90) return null;
  }

  inlierChromas.sort((a, b) => a - b);
  if (inlierChromas[Math.floor((inlierChromas.length - 1) * 0.9)] > PLANE_MAX_INLIER_CHROMA_P90) return null;

  // True illumination shadows shift R, G, B together along both axes (low chromatic drift).
  const driftU = 2 * (Math.max(plane.r[1], plane.g[1], plane.b[1]) - Math.min(plane.r[1], plane.g[1], plane.b[1]));
  const driftV = 2 * (Math.max(plane.r[2], plane.g[2], plane.b[2]) - Math.min(plane.r[2], plane.g[2], plane.b[2]));
  if (driftU > PLANE_MAX_CHROMA_DRIFT || driftV > PLANE_MAX_CHROMA_DRIFT) return null;

  const centerRgb = [clampByte(plane.r[0]), clampByte(plane.g[0]), clampByte(plane.b[0])];
  const centerLum = rgbLum(centerRgb[0], centerRgb[1], centerRgb[2]);
  if (centerLum < PLANE_MIN_CENTER_LUM || rgbChroma(centerRgb[0], centerRgb[1], centerRgb[2]) > PLANE_MAX_CORNER_CHROMA) {
    return null;
  }

  let minCornerLum = Infinity;
  let maxCornerLum = -Infinity;
  for (const su of [-1, 1]) {
    for (const sv of [-1, 1]) {
      const cr = plane.r[0] + plane.r[1] * su + plane.r[2] * sv;
      const cg = plane.g[0] + plane.g[1] * su + plane.g[2] * sv;
      const cb = plane.b[0] + plane.b[1] * su + plane.b[2] * sv;
      const clum = rgbLum(cr, cg, cb);
      if (clum < minCornerLum) minCornerLum = clum;
      if (clum > maxCornerLum) maxCornerLum = clum;
      if (rgbChroma(cr, cg, cb) > PLANE_MAX_CORNER_CHROMA) return null;
    }
  }
  const spanLum = maxCornerLum - minCornerLum;
  if (minCornerLum < PLANE_MIN_CORNER_LUM || spanLum < PLANE_MIN_SPAN_LUM || spanLum > PLANE_MAX_SPAN_LUM) {
    return null;
  }

  return { bg: centerRgb, cx, cy, hw, hh, r: plane.r, g: plane.g, b: plane.b };
}

export function relLuminance([r, g, b]) {
  const lin = (c) => {
    const v = c / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

export function contrastRatio(c1, c2) {
  const l1 = relLuminance(c1), l2 = relLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

export function pickInk(bg) {
  const lightCr = contrastRatio(bg, LIGHT_INK);
  const darkCr = contrastRatio(bg, DARK_INK);
  if (Math.max(lightCr, darkCr) >= 4.5) {
    return lightCr > darkCr ? LIGHT_INK : DARK_INK;
  }
  return contrastRatio(bg, PURE_WHITE) > contrastRatio(bg, PURE_BLACK) ? PURE_WHITE : PURE_BLACK;
}

function nudgeToward(color, target, steps, testFn) {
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

// Enforce legible contrast while preserving inverted light-on-gray/dark polarity.
// Returns { bg, fg } because inverted light-on-mid-gray gently darkens bg rather than
// flipping white book headings into black.
function enforcePolarityAndContrast(bg, rawInk, { isLabel = false } = {}) {
  if (!rawInk) return { bg, fg: pickInk(bg), inverted: false };
  const bgLum = relLuminance(bg);
  const fgLum = relLuminance(rawInk);
  const inverted = fgLum > bgLum + 0.08 && bgLum < 0.72;

  if (inverted) {
    // Preserve crisp white/light ink; gently darken mid-tone panels only as much as needed
    // so cover plates blend smoothly while meeting WCAG contrast (3.4:1 labels, 4.5:1 prose).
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

  // Dark ink on light paper/panel (or low-contrast ink repair)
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

function evalCluster(samples) {
  if (samples.length < MIN_SAMPLES) return null;
  const initial = medianRgb(samples);
  const inliers = samples.filter((s) => colorDist(s, initial) <= INLIER_DIST);
  if (inliers.length < samples.length * MIN_INLIER_RATIO) return null;
  const med = medianRgb(inliers);
  const devs = inliers.map((s) => colorDist(s, med)).sort((a, b) => a - b);
  const p90 = devs[Math.floor((devs.length - 1) * 0.9)];
  return p90 <= MAX_P90 ? med : null;
}

// Detect a horizontal background seam straddled by a header/label (e.g. gray top banner meeting white paper,
// either when text sits in the bottom region with top overhang or in the top banner with bottom overhang).
function detectSplitBanner(rgba, imgW, imgH, left, top, right, bottom) {
  const h = bottom - top;
  if (h < 10 || h > 90 || imgW <= 0 || imgH <= 0) return null;
  const yStart = Math.max(0, Math.min(imgH, top));
  const yEnd = Math.max(0, Math.min(imgH, bottom));
  const lx0 = Math.max(0, Math.min(imgW, left - 14));
  const lx1 = Math.max(0, Math.min(imgW, left - 2));
  const rx0 = Math.max(0, Math.min(imgW, right + 2));
  const rx1 = Math.max(0, Math.min(imgW, right + 14));
  const rowColors = [];
  for (let y = yStart; y < yEnd; y++) {
    const rowSamples = [];
    for (let x = lx0; x < lx1; x++) {
      const i = (y * imgW + x) * 4;
      rowSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
    for (let x = rx0; x < rx1; x++) {
      const i = (y * imgW + x) * 4;
      rowSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
    if (rowSamples.length >= 6) rowColors.push({ y, rgb: medianRgb(rowSamples) });
  }
  const n = rowColors.length;
  if (n < 8) return null;
  const topCol0 = medianRgb(rowColors.slice(0, 3).map((r) => r.rgb));
  const botCol0 = medianRgb(rowColors.slice(-3).map((r) => r.rgb));
  const delta0 = colorDist(topCol0, botCol0);
  if (delta0 < 42) return null;

  // Locate uniform top [0..topEnd) and bottom [botStart..n) plateaus, permitting at most
  // a 1-2 px anti-aliased transition band between them while strictly rejecting smooth gradients.
  const tol0 = Math.min(26, Math.max(14, Math.round(delta0 * 0.22)));
  let topEnd = 0;
  while (topEnd < n) {
    const rgb = rowColors[topEnd].rgb;
    const dTop = colorDist(rgb, topCol0);
    const dBot = colorDist(rgb, botCol0);
    if (dTop <= tol0 && dTop <= dBot) topEnd++;
    else break;
  }
  let botStart = n;
  while (botStart > topEnd) {
    const rgb = rowColors[botStart - 1].rgb;
    const dTop = colorDist(rgb, topCol0);
    const dBot = colorDist(rgb, botCol0);
    if (dBot <= tol0 && dBot < dTop) botStart--;
    else break;
  }
  const transRows = botStart - topEnd;
  if (topEnd < 2 || (n - botStart) < 2 || transRows < 0 || transRows > 2) return null;

  const seamPos = (topEnd + botStart) * 0.5;
  const ratio = seamPos / n;
  if (ratio < 0.08 || ratio > 0.92) return null;

  // Refine plateau colors from all clean rows on each side and re-verify internal cleanliness.
  const topCol = medianRgb(rowColors.slice(0, topEnd).map((r) => r.rgb));
  const botCol = medianRgb(rowColors.slice(botStart).map((r) => r.rgb));
  const delta = colorDist(topCol, botCol);
  if (delta < 42) return null;
  const tol = Math.min(26, Math.max(14, Math.round(delta * 0.22)));
  const topOk = rowColors.slice(0, topEnd).every((r) => colorDist(r.rgb, topCol) <= tol);
  const botOk = rowColors.slice(botStart).every((r) => colorDist(r.rgb, botCol) <= tol);
  if (!topOk || !botOk) return null;

  // Verify any 1-2 px transition rows are intermediate blends between topCol and botCol (not a foreign border).
  for (let i = topEnd; i < botStart; i++) {
    const rgb = rowColors[i].rgb;
    for (let c = 0; c < 3; c++) {
      const lo = Math.min(topCol[c], botCol[c]) - 24;
      const hi = Math.max(topCol[c], botCol[c]) + 24;
      if (rgb[c] < lo || rgb[c] > hi) return null;
    }
  }

  // Require a crisp step jump across the seam relative to internal plateau drift (rejects linear gradients).
  const seamJump = colorDist(rowColors[topEnd - 1].rgb, rowColors[botStart].rgb);
  const topDrift = colorDist(rowColors[0].rgb, rowColors[topEnd - 1].rgb);
  const botDrift = colorDist(rowColors[botStart].rgb, rowColors[n - 1].rgb);
  if (seamJump < Math.max(30, delta * 0.60) || (topDrift + botDrift) > seamJump * 0.85) {
    return null;
  }

  // Classify which region holds the lettering via interior ink contrast against each plateau color,
  // skipping 1-2 seam-adjacent rows to ignore anti-aliased seam bleed, falling back to seam ratio.
  const ix0 = Math.max(0, Math.min(imgW, left + (right - left >= 6 ? 1 : 0)));
  const ix1 = Math.max(ix0, Math.min(imgW, right - (right - left >= 6 ? 1 : 0)));
  const measureRegionInk = (ry0, ry1, bgRgb) => {
    if (ix1 <= ix0 || ry1 <= ry0) return { frac: 0, count: 0 };
    const area = (ix1 - ix0) * (ry1 - ry0);
    const step = Math.max(1, Math.floor(Math.sqrt(area / 1200)));
    let total = 0;
    let ink = 0;
    for (let y = ry0, row = 0; y < ry1; y += step, row++) {
      const xOff = step > 1 ? (row % step) : 0;
      for (let x = ix0 + xOff; x < ix1; x += step) {
        const o = (y * imgW + x) * 4;
        total++;
        if (colorDist([rgba[o], rgba[o + 1], rgba[o + 2]], bgRgb) >= 36) ink++;
      }
    }
    return { frac: total > 0 ? ink / total : 0, count: ink };
  };

  const topY0 = rowColors[0].y;
  const topY1 = rowColors[topEnd - 1].y + 1;
  const topMargin = topY1 - topY0 >= 8 ? 2 : (topY1 - topY0 >= 3 ? 1 : 0);
  const botY0 = rowColors[botStart].y;
  const botY1 = rowColors[n - 1].y + 1;
  const botMargin = botY1 - botY0 >= 8 ? 2 : (botY1 - botY0 >= 3 ? 1 : 0);

  const topInk = measureRegionInk(topY0, topY1 - topMargin, topCol);
  const botInk = measureRegionInk(botY0 + botMargin, botY1, botCol);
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

  return { top: topCol, bottom: botCol, seamRatio: +ratio.toFixed(3), textRegion };
}

// Sample foreground ink color, polarity, and stroke coverage (inkRatio) inside tight line boxes.
export function sampleInkAndWeight(rgba, imgW, imgH, bg, lineBoxesPx, { isLabel = false, bgPlane = null } = {}) {
  if (!lineBoxesPx?.length || imgW <= 0 || imgH <= 0) {
    return { bg, fg: pickInk(bg), bold: false, inverted: false, inkRatio: 0 };
  }
  const allFg = [];
  let total = 0;
  let strongCount = 0;

  for (const lb of lineBoxesPx) {
    const trimY = lb.h * 0.14;
    const x0 = Math.max(0, Math.min(imgW, Math.floor(lb.x)));
    const y0 = Math.max(0, Math.min(imgH, Math.floor(lb.y + trimY)));
    const x1 = Math.max(0, Math.min(imgW, Math.ceil(lb.x + lb.w)));
    const y1 = Math.max(0, Math.min(imgH, Math.ceil(lb.y + lb.h - trimY)));
    if (x1 <= x0 || y1 <= y0) continue;
    const area = (x1 - x0) * (y1 - y0);
    const step = Math.max(1, Math.floor(Math.sqrt(area / 2400)));
    for (let y = y0, row = 0; y < y1; y += step, row++) {
      const xOff = step > 1 ? (row % step) : 0;
      for (let x = x0 + xOff; x < x1; x += step) {
        const i = (y * imgW + x) * 4;
        const px = [rgba[i], rgba[i + 1], rgba[i + 2]];
        const refBg = bgPlane ? evalPlaneRgb(bgPlane, x, y) : bg;
        const d = colorDist(px, refBg);
        total++;
        if (d >= 36) {
          strongCount++;
          allFg.push({ px, d });
        } else if (d >= 24) {
          allFg.push({ px, d });
        }
      }
    }
  }

  const inkRatio = total > 0 ? strongCount / total : 0;
  if (allFg.length < 6) return { bg, fg: pickInk(bg), bold: false, inverted: false, inkRatio };

  // Sample the darkest/farthest 18% stroke centers (and deeper 8% tail for neutral ink on
  // light paper) so anti-aliased scan edges don't wash out crisp ink.
  allFg.sort((a, b) => b.d - a.d);
  const core18 = allFg.slice(0, Math.max(6, Math.ceil(allFg.length * 0.18))).map((o) => o.px);
  let rawInk = medianRgb(core18);
  if (relLuminance(bg) > 0.75 && rgbChroma(rawInk[0], rawInk[1], rawInk[2]) <= 20) {
    const core8 = allFg.slice(0, Math.max(6, Math.ceil(allFg.length * 0.08))).map((o) => o.px);
    const deepInk = medianRgb(core8);
    if (rgbChroma(deepInk[0], deepInk[1], deepInk[2]) <= 20 && rgbLum(deepInk[0], deepInk[1], deepInk[2]) < rgbLum(rawInk[0], rawInk[1], rawInk[2])) {
      rawInk = deepInk;
    }
  }
  const enforced = enforcePolarityAndContrast(bg, rawInk, { isLabel });
  return {
    bg: enforced.bg,
    fg: enforced.fg,
    inverted: enforced.inverted,
    bold: inkRatio >= 0.38,
    inkRatio: +inkRatio.toFixed(3),
  };
}

// Recover candidate interior background colors inside tightly-cropped highlight strips,
// dark badges, or framed callout boxes when the outer perimeter ring hits surrounding paper
// or a callout border (causing high apparent inkRatio against outerBg).
function detectInteriorBgCandidates(rgba, imgW, imgH, lineBoxesPx, outerBg) {
  if (imgW <= 0 || imgH <= 0) return [];
  const pixels = [];
  for (const lb of lineBoxesPx) {
    const trimY = lb.h * 0.14;
    const x0 = Math.max(0, Math.min(imgW, Math.floor(lb.x)));
    const y0 = Math.max(0, Math.min(imgH, Math.floor(lb.y + trimY)));
    const x1 = Math.max(0, Math.min(imgW, Math.ceil(lb.x + lb.w)));
    const y1 = Math.max(0, Math.min(imgH, Math.ceil(lb.y + lb.h - trimY)));
    if (x1 <= x0 || y1 <= y0) continue;
    const area = (x1 - x0) * (y1 - y0);
    const step = Math.max(1, Math.floor(Math.sqrt(area / 2400)));
    for (let y = y0, row = 0; y < y1; y += step, row++) {
      const xOff = step > 1 ? (row % step) : 0;
      for (let x = x0 + xOff; x < x1; x += step) {
        const i = (y * imgW + x) * 4;
        const px = [rgba[i], rgba[i + 1], rgba[i + 2]];
        const lum = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
        pixels.push({ px, lum });
      }
    }
  }
  if (pixels.length < MIN_SAMPLES * 2) return [];
  pixels.sort((a, b) => a.lum - b.lum);
  const n = pixels.length;
  const slices = [
    pixels.slice(Math.floor(n * 0.52), Math.ceil(n * 0.90)),
    pixels.slice(Math.floor(n * 0.10), Math.ceil(n * 0.48)),
    pixels.slice(Math.floor(n * 0.30), Math.ceil(n * 0.70)),
  ];
  const candidates = [];
  for (const slice of slices) {
    const col = evalCluster(slice.map((p) => p.px));
    if (!col || colorDist(col, outerBg) < 24) continue;
    if (candidates.some((c) => colorDist(c, col) <= 10)) continue;
    candidates.push(col);
  }
  return candidates;
}

// Recover dominant dark or mid-tone colored cover/brushstroke interior when perimeter-ring
// sampling fails (e.g. ragged brushstroke edges or tall display cover headlines bordered by
// heterogeneous artwork), while strictly rejecting 50/50 checkerboards and photo gradients.
function recoverTexturedDarkInteriorBg(rgba, imgW, imgH, lineBoxesPx) {
  if (!lineBoxesPx?.length || imgW <= 0 || imgH <= 0) return null;
  const coverPx = [];
  let lightInkCount = 0;
  let total = 0;

  for (const lb of lineBoxesPx) {
    const trimY = lb.h * 0.12;
    const x0 = Math.max(0, Math.min(imgW, Math.floor(lb.x)));
    const y0 = Math.max(0, Math.min(imgH, Math.floor(lb.y + trimY)));
    const x1 = Math.max(0, Math.min(imgW, Math.ceil(lb.x + lb.w)));
    const y1 = Math.max(0, Math.min(imgH, Math.ceil(lb.y + lb.h - trimY)));
    if (x1 <= x0 || y1 <= y0) continue;
    const area = (x1 - x0) * (y1 - y0);
    let step = Math.max(1, Math.floor(Math.sqrt(area / 2400)));
    if (step > 1 && (step & 1) === 0) step++;
    for (let y = y0, row = 0; y < y1; y += step, row++) {
      const xOff = step > 1 ? (row % step) : 0;
      for (let x = x0 + xOff; x < x1; x += step) {
        const i = (y * imgW + x) * 4;
        const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
        const lum = rgbLum(r, g, b);
        const chroma = rgbChroma(r, g, b);
        total++;
        if (lum < 160) {
          coverPx.push([r, g, b]);
        } else if (lum >= 200 && chroma <= 45) {
          lightInkCount++;
        }
      }
    }
  }

  if (total < MIN_SAMPLES * 2 || coverPx.length < MIN_SAMPLES) return null;
  const coverFrac = coverPx.length / total;
  const lightFrac = lightInkCount / total;
  if (coverFrac < 0.54 || lightFrac < 0.03 || lightFrac > 0.45) return null;
  if (coverFrac - lightFrac < 0.12) return null;
  if (coverFrac + lightFrac < 0.72) return null;

  const med = medianRgb(coverPx);
  const inliers = coverPx.filter((p) => colorDist(p, med) <= 56);
  if (inliers.length < coverPx.length * 0.72) return null;
  const refined = medianRgb(inliers);
  const refinedLum = rgbLum(refined[0], refined[1], refined[2]);
  const refinedRel = relLuminance(refined);
  if (refinedLum < 95 && refinedRel < 0.18) return refined;

  // Mid-tone non-white colored covers (lum 95..145): require tighter color coherence so
  // steep multi-hue photo gradients are strictly rejected while tall cover headlines recover.
  if (refinedLum <= 145 && refinedRel < 0.34) {
    const tightInliers = coverPx.filter((p) => colorDist(p, refined) <= 42);
    if (tightInliers.length < coverPx.length * 0.72) return null;
    const devs = tightInliers.map((p) => colorDist(p, refined)).sort((a, b) => a - b);
    const p90 = devs[Math.floor((devs.length - 1) * 0.9)];
    if (p90 <= 32) return medianRgb(tightInliers);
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

// Pure HN Stage 0 adaptive scan preprocessing for OCR (non-mutating; OCR-only canvas).
// Flattens uneven directional gutter shadows via smooth tile-background division and stretches
// faded low-contrast scans while passing crisp, evenly-lit pages through untouched (applied: false).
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
  const globalHist = new Uint32Array(256);
  const tileHists = new Uint32Array(numTiles * 256);
  const tileCounts = new Uint32Array(numTiles);
  let sampleCount = 0;

  for (let y = 0; y < height; y += step) {
    const ty = Math.min(rows - 1, Math.floor((y * rows) / height));
    const rowOff = y * width;
    for (let x = 0; x < width; x += step) {
      const tx = Math.min(cols - 1, Math.floor((x * cols) / width));
      const o = (rowOff + x) * 4;
      const lum = clampByte(rgbLum(rgba[o], rgba[o + 1], rgba[o + 2]));
      globalHist[lum]++;
      const tIdx = ty * cols + tx;
      tileHists[tIdx * 256 + lum]++;
      tileCounts[tIdx]++;
      sampleCount++;
    }
  }

  const p0 = percentileFromHist(globalHist, sampleCount, 0.002);
  const p1 = percentileFromHist(globalHist, sampleCount, 0.01);
  const p2 = percentileFromHist(globalHist, sampleCount, 0.02);
  const p5 = percentileFromHist(globalHist, sampleCount, 0.05);
  const p95 = percentileFromHist(globalHist, sampleCount, 0.95);
  const p99 = percentileFromHist(globalHist, sampleCount, 0.995);
  const dynamicRange = p95 - p5;

  const tileBg = new Float32Array(numTiles);
  let minTile = 255;
  let maxTile = 0;
  for (let t = 0; t < numTiles; t++) {
    const cnt = tileCounts[t];
    if (cnt === 0) {
      tileBg[t] = p95 || 240;
      continue;
    }
    const sub = tileHists.subarray(t * 256, (t + 1) * 256);
    const bgVal = percentileFromHist(sub, cnt, 0.85);
    tileBg[t] = bgVal;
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
    return {
      data: new Uint8ClampedArray(rgba.subarray ? rgba.subarray(0, byteLen) : rgba.slice(0, byteLen)),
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
    for (let y = 0; y < height; y++) {
      const v = (y + 0.5) * invH - 0.5;
      const iy0 = rows > 1 ? Math.max(0, Math.min(rows - 2, Math.floor(v))) : 0;
      const iy1 = rows > 1 ? iy0 + 1 : 0;
      const fy = rows > 1 ? (v - iy0) : 0;
      const rowOff = y * width;
      for (let x = 0; x < width; x++) {
        const u = (x + 0.5) * invW - 0.5;
        const ix0 = cols > 1 ? Math.max(0, Math.min(cols - 2, Math.floor(u))) : 0;
        const ix1 = cols > 1 ? ix0 + 1 : 0;
        const fx = cols > 1 ? (u - ix0) : 0;
        const b00 = tileBg[iy0 * cols + ix0];
        const b10 = tileBg[iy0 * cols + ix1];
        const b01 = tileBg[iy1 * cols + ix0];
        const b11 = tileBg[iy1 * cols + ix1];
        const topB = b00 + (b10 - b00) * fx;
        const botB = b01 + (b11 - b01) * fx;
        const localB = Math.max(32, Math.min(255, topB + (botB - topB) * fy));
        const gain = Math.max(0.8, Math.min(3.5, targetBg / localB));
        const o = (rowOff + x) * 4;
        out[o] = clampByte(rgba[o] * gain);
        out[o + 1] = clampByte(rgba[o + 1] * gain);
        out[o + 2] = clampByte(rgba[o + 2] * gain);
        out[o + 3] = rgba[o + 3];
      }
    }

    // Follow-up contrast stretch if flattened page still has compressed dynamic range.
    const midHist = new Uint32Array(256);
    let midCount = 0;
    for (let y = 0; y < height; y += step) {
      const rowOff = y * width;
      for (let x = 0; x < width; x += step) {
        const o = (rowOff + x) * 4;
        midHist[clampByte(rgbLum(out[o], out[o + 1], out[o + 2]))]++;
        midCount++;
      }
    }
    const m0 = percentileFromHist(midHist, midCount, 0.002);
    const m2 = percentileFromHist(midHist, midCount, 0.02);
    const m5 = percentileFromHist(midHist, midCount, 0.05);
    const m95 = percentileFromHist(midHist, midCount, 0.95);
    const m99 = percentileFromHist(midHist, midCount, 0.995);
    if ((m95 - m5) < 165 && (m99 - m0) >= 12 && (m95 - m2) >= 10) {
      const scale = Math.min(6.5, (248 - 16) / (m95 - m2));
      for (let o = 0; o < byteLen; o += 4) {
        out[o] = clampByte(16 + (out[o] - m2) * scale);
        out[o + 1] = clampByte(16 + (out[o + 1] - m2) * scale);
        out[o + 2] = clampByte(16 + (out[o + 2] - m2) * scale);
      }
    }
  } else {
    const lo = p2;
    const hi = p95;
    const span = Math.max(10, hi - lo);
    const scale = Math.min(6.5, (248 - 16) / span);
    for (let o = 0; o < byteLen; o += 4) {
      out[o] = clampByte(16 + (rgba[o] - lo) * scale);
      out[o + 1] = clampByte(16 + (rgba[o + 1] - lo) * scale);
      out[o + 2] = clampByte(16 + (rgba[o + 2] - lo) * scale);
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
  const validImg = imgW > 0 && imgH > 0;
  const y0 = validImg ? Math.max(0, Math.min(imgH, top - RING_PX)) : 0;
  const y1 = validImg ? Math.max(0, Math.min(imgH, bottom + RING_PX)) : 0;
  const x0 = validImg ? Math.max(0, Math.min(imgW, left - RING_PX)) : 0;
  const x1 = validImg ? Math.max(0, Math.min(imgW, right + RING_PX)) : 0;

  const midY0 = validImg ? Math.max(0, Math.min(imgH, Math.floor(top + (bottom - top) * 0.25))) : 0;
  const midY1 = validImg ? Math.max(0, Math.min(imgH, Math.ceil(bottom - (bottom - top) * 0.25))) : 0;
  const slx0 = validImg ? Math.max(0, Math.min(imgW, left - 8)) : 0;
  const slx1 = validImg ? Math.max(0, Math.min(imgW, left - 1)) : 0;
  const srx0 = validImg ? Math.max(0, Math.min(imgW, right + 1)) : 0;
  const srx1 = validImg ? Math.max(0, Math.min(imgW, right + 8)) : 0;
  const sideSamples = [];
  for (let y = midY0; y < midY1; y++) {
    for (let x = slx0; x < slx1; x++) {
      const i = (y * imgW + x) * 4;
      sideSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
    for (let x = srx0; x < srx1; x++) {
      const i = (y * imgW + x) * 4;
      sideSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }

  // Sample all 4 perimeter ring strips directly so large-block step never skips right/bottom edges.
  const clLeft = Math.max(x0, Math.min(x1, left));
  const clRight = Math.max(clLeft, Math.min(x1, right));
  const clTop = Math.max(y0, Math.min(y1, top));
  const clBottom = Math.max(clTop, Math.min(y1, bottom));
  const perim = 2 * ((x1 - x0) + (y1 - y0));
  const step = Math.max(1, Math.floor(perim / 160));
  const ringSamples = [];
  for (let y = y0; y < clTop; y++) {
    const xOff = step > 1 ? ((y - y0) % step) : 0;
    for (let x = x0 + xOff; x < x1; x += step) {
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2], x, y, 0]);
    }
  }
  for (let y = clBottom; y < y1; y++) {
    const xOff = step > 1 ? ((y - clBottom) % step) : 0;
    for (let x = x0 + xOff; x < x1; x += step) {
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2], x, y, 1]);
    }
  }
  for (let x = x0; x < clLeft; x++) {
    const yOff = step > 1 ? ((x - x0) % step) : 0;
    for (let y = clTop + yOff; y < clBottom; y += step) {
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2], x, y, 2]);
    }
  }
  for (let x = clRight; x < x1; x++) {
    const yOff = step > 1 ? ((x - clRight) % step) : 0;
    for (let y = clTop + yOff; y < clBottom; y += step) {
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2], x, y, 3]);
    }
  }

  const ringColor = evalCluster(ringSamples);
  const sideColor = (preferSides || (!ringColor && (bottom - top) <= 46)) ? evalCluster(sideSamples) : null;
  const allowSplit = preferSides || (!ringColor && lineBoxesPx?.length === 1 && (bottom - top) <= 56);
  const splitBg = allowSplit ? detectSplitBanner(rgba, imgW, imgH, left, top, right, bottom) : null;
  const matched = splitBg
    ? (splitBg.textRegion === 'top' ? splitBg.top : splitBg.bottom)
    : (preferSides ? (sideColor || ringColor) : (ringColor || sideColor));
  const shadowPlane = !matched ? evalShadowPlane(ringSamples, left, top, right, bottom) : null;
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

  const lum = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
  return { bg, fg, dark: confident && lum < 95, confident, bold, inverted, inkRatio, splitBg };
}

export function rgbCss([r, g, b]) {
  return `rgb(${r},${g},${b})`;
}
