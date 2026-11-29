// Perimeter-ring background color sampler + foreground ink & stroke-weight estimator.
// Matches solid paper, dark bars, and subtle halftone gray panels while falling back safely
// on high-variance photos/illustrations. Enforces WCAG >= 4.5:1 text contrast.

const RING_PX = 4;
const MIN_SAMPLES = 8;
const INLIER_DIST = 30;
const MAX_P90 = 22;
const MIN_INLIER_RATIO = 0.72;

const FALLBACK_BG = [252, 251, 248];
const DARK_INK = [22, 22, 24];
const LIGHT_INK = [246, 246, 244];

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

function relLuminance([r, g, b]) {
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
  return contrastRatio(bg, LIGHT_INK) > contrastRatio(bg, DARK_INK) ? LIGHT_INK : DARK_INK;
}

function enforceContrast(bg, ink, minRatio = 4.5) {
  if (!ink) return pickInk(bg);
  if (contrastRatio(bg, ink) >= minRatio) return ink;
  const target = pickInk(bg);
  if (contrastRatio(bg, ink) < 2.0) return target;
  // Nudge sampled ink smoothly toward dark/light target while preserving hue tint.
  let cur = ink;
  for (let i = 1; i <= 8; i++) {
    const t = i / 8;
    cur = [
      Math.round(ink[0] + (target[0] - ink[0]) * t),
      Math.round(ink[1] + (target[1] - ink[1]) * t),
      Math.round(ink[2] + (target[2] - ink[2]) * t),
    ];
    if (contrastRatio(bg, cur) >= minRatio) return cur;
  }
  return target;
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

// Sample foreground ink color and stroke coverage (boldness) inside tight line boxes.
export function sampleInkAndWeight(rgba, imgW, imgH, bg, lineBoxesPx) {
  if (!lineBoxesPx?.length) return { fg: pickInk(bg), bold: false, inkRatio: 0 };
  const allFg = [];
  let total = 0;
  let strongCount = 0;

  for (const lb of lineBoxesPx) {
    // Trim 14% top/bottom vertical padding of each line box to focus on actual glyph strokes.
    const trimY = lb.h * 0.14;
    const x0 = Math.max(0, Math.floor(lb.x));
    const y0 = Math.max(0, Math.floor(lb.y + trimY));
    const x1 = Math.min(imgW, Math.ceil(lb.x + lb.w));
    const y1 = Math.min(imgH, Math.ceil(lb.y + lb.h - trimY));
    const area = Math.max(1, (x1 - x0) * (y1 - y0));
    const step = Math.max(1, Math.floor(Math.sqrt(area / 320)));
    for (let y = y0; y < y1; y += step) {
      for (let x = x0; x < x1; x += step) {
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
  if (allFg.length < 6) return { fg: pickInk(bg), bold: false, inkRatio };

  // Use the core (farthest 35%) foreground pixels so anti-aliased edge halos don't wash out ink color.
  allFg.sort((a, b) => b.d - a.d);
  const core = allFg.slice(0, Math.max(6, Math.ceil(allFg.length * 0.35))).map((o) => o.px);
  const rawInk = medianRgb(core);
  const fg = enforceContrast(bg, rawInk, 4.5);
  return { fg, bold: inkRatio >= 0.38, inkRatio: +inkRatio.toFixed(3) };
}

export function sampleBlockColors(rgba, imgW, imgH, boxPx, { preferSides = false, lineBoxesPx = null } = {}) {
  const left = Math.floor(boxPx.x);
  const top = Math.floor(boxPx.y);
  const right = Math.ceil(boxPx.x + boxPx.w);
  const bottom = Math.ceil(boxPx.y + boxPx.h);
  const y0 = Math.max(0, top - RING_PX);
  const y1 = Math.min(imgH, bottom + RING_PX);
  const x0 = Math.max(0, left - RING_PX);
  const x1 = Math.min(imgW, right + RING_PX);

  // Horizontal side-strips sample immediately left/right of the box's vertical middle,
  // accurately matching thin dark caption bars surrounded above/below by white paper.
  const midY0 = Math.max(0, Math.floor(top + (bottom - top) * 0.25));
  const midY1 = Math.min(imgH, Math.ceil(bottom - (bottom - top) * 0.25));
  const sideSamples = [];
  for (let y = midY0; y < midY1; y++) {
    for (let x = Math.max(0, left - 8); x < Math.max(0, left - 1); x++) {
      const i = (y * imgW + x) * 4;
      sideSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
    for (let x = Math.min(imgW, right + 1); x < Math.min(imgW, right + 8); x++) {
      const i = (y * imgW + x) * 4;
      sideSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }

  const perim = 2 * ((x1 - x0) + (y1 - y0));
  const step = Math.max(1, Math.floor(perim / 160));
  const ringSamples = [];
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      if (x >= left && x < right && y >= top && y < bottom) continue;
      const i = (y * imgW + x) * 4;
      ringSamples.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
    }
  }

  const ringColor = evalCluster(ringSamples);
  const sideColor = (preferSides || (!ringColor && (bottom - top) <= 46)) ? evalCluster(sideSamples) : null;
  const matched = preferSides ? (sideColor || ringColor) : (ringColor || sideColor);
  const bg = matched || FALLBACK_BG;
  const confident = !!matched;
  const lum = 0.299 * bg[0] + 0.587 * bg[1] + 0.114 * bg[2];

  let fg = pickInk(bg);
  let bold = false;
  let inkRatio = 0;
  if (confident && lineBoxesPx?.length) {
    const sampled = sampleInkAndWeight(rgba, imgW, imgH, bg, lineBoxesPx);
    fg = sampled.fg;
    bold = sampled.bold;
    inkRatio = sampled.inkRatio;
  }

  return { bg, fg, dark: confident && lum < 95, confident, bold, inkRatio };
}

export function rgbCss([r, g, b]) {
  return `rgb(${r},${g},${b})`;
}
