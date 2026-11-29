// Closed vocabulary of book furniture. OCR text is fuzzy-matched into this list,
// so OCR errors like "FXERCICES" or "VARIANT三1" still resolve.
export const LABELS = [
  ['POSITION BASSE', 'BOTTOM POSITION'],
  ['POSITION HAUTE', 'TOP POSITION'],
  ['VARIANTE 1', 'VARIANT 1'],
  ['VARIANTE 2', 'VARIANT 2'],
  ['VARIANTE 3', 'VARIANT 3'],
  ['VARIANTE 4', 'VARIANT 4'],
  ['EXERCICES', 'EXERCISES'],
  ['DESCRIPTIF', 'DESCRIPTION'],
  ['CONSEILS', 'TIPS'],
  ['RESPIRATION', 'BREATHING'],
];

export const norm = (s) =>
  s.toUpperCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Z0-9]/g, '');

function lev(a, b) {
  const m = a.length, n = b.length;
  if (!m || !n) return m || n;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

export function matchLabel(text) {
  const t = norm(text);
  if (t.length < 4) return null;
  let best = null, bestD = Infinity;
  for (const [fr, en] of LABELS) {
    const d = lev(t, norm(fr));
    if (d < bestD) { bestD = d; best = { fr, en }; }
  }
  const limit = Math.max(1, Math.floor(norm(best.fr).length * 0.2));
  return bestD <= limit ? { ...best, distance: bestD } : null;
}
