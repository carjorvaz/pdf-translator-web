// Perimeter-ring background color sampler + foreground ink-polarity & stroke-weight estimator.
// Preserves inverted white-on-gray/dark book lettering, detects split banner edges without
// biting into header bars, and enforces WCAG-legible contrast.

const RING_PX = 4;
const MIN_SAMPLES = 8;
const INLIER_DIST = 30;
const MAX_P90 = 22;
const MIN_INLIER_RATIO = 0.72;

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

// Detect a horizontal background seam straddled by a header/label (e.g. gray top banner meeting white paper).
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
  if (rowColors.length < 8) return null;
  const topBand = rowColors.slice(0, 3).map((r) => r.rgb);
  const botBand = rowColors.slice(-3).map((r) => r.rgb);
  const topCol = medianRgb(topBand);
  const botCol = medianRgb(botBand);
  if (colorDist(topCol, botCol) < 42) return null;

  // Find the first row transitioning from topCol to botCol.
  let seamIdx = -1;
  for (let i = 1; i < rowColors.length - 1; i++) {
    if (colorDist(rowColors[i].rgb, botCol) < colorDist(rowColors[i].rgb, topCol)) {
      seamIdx = i;
      break;
    }
  }
  if (seamIdx <= 0) return null;
  const ratio = seamIdx / rowColors.length;
  if (ratio < 0.08 || ratio > 0.65) return null;
  // Verify top and bottom halves are each internally clean.
  const topOk = rowColors.slice(0, seamIdx).every((r) => colorDist(r.rgb, topCol) <= 38);
  const botOk = rowColors.slice(seamIdx).every((r) => colorDist(r.rgb, botCol) <= 38);
  if (!topOk || !botOk) return null;
  return { top: topCol, bottom: botCol, seamRatio: +ratio.toFixed(3) };
}

// Sample foreground ink color, polarity, and stroke coverage (inkRatio) inside tight line boxes.
export function sampleInkAndWeight(rgba, imgW, imgH, bg, lineBoxesPx, { isLabel = false } = {}) {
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
        const d = colorDist(px, bg);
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

  // Sample the darkest/farthest 18% stroke centers so anti-aliased scan edges don't wash out crisp ink.
  allFg.sort((a, b) => b.d - a.d);
  const core = allFg.slice(0, Math.max(6, Math.ceil(allFg.length * 0.18))).map((o) => o.px);
  const rawInk = medianRgb(core);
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
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }
  for (let y = clBottom; y < y1; y++) {
    const xOff = step > 1 ? ((y - clBottom) % step) : 0;
    for (let x = x0 + xOff; x < x1; x += step) {
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }
  for (let x = x0; x < clLeft; x++) {
    const yOff = step > 1 ? ((x - x0) % step) : 0;
    for (let y = clTop + yOff; y < clBottom; y += step) {
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }
  for (let x = clRight; x < x1; x++) {
    const yOff = step > 1 ? ((x - clRight) % step) : 0;
    for (let y = clTop + yOff; y < clBottom; y += step) {
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }

  const ringColor = evalCluster(ringSamples);
  const sideColor = (preferSides || (!ringColor && (bottom - top) <= 46)) ? evalCluster(sideSamples) : null;
  const splitBg = preferSides ? detectSplitBanner(rgba, imgW, imgH, left, top, right, bottom) : null;
  const matched = splitBg ? splitBg.bottom : (preferSides ? (sideColor || ringColor) : (ringColor || sideColor));
  let bg = matched || FALLBACK_BG;
  const confident = !!matched;

  let fg = pickInk(bg);
  let bold = false;
  let inverted = false;
  let inkRatio = 0;
  if (confident && lineBoxesPx?.length) {
    let sampled = sampleInkAndWeight(rgba, imgW, imgH, bg, lineBoxesPx, { isLabel: preferSides });
    if (!splitBg && sampled.inkRatio >= 0.58) {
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
  }

  const lum = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];
  return { bg, fg, dark: confident && lum < 95, confident, bold, inverted, inkRatio, splitBg };
}

export function rgbCss([r, g, b]) {
  return `rgb(${r},${g},${b})`;
}
