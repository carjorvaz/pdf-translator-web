// Lazy full-page PP-OCRv6 wrapper (48 Latin languages + CJK/JP, WebGPU/WASM auto).
// Passes HTMLCanvasElement directly to predict() (avoids 1-3 MB PNG encode/decode roundtrip).
import { langInfo } from './prompt.js';

const PADDLE_CDN = 'https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm';

let enginePromise = null;
let ocrQueue = Promise.resolve();

async function getEngine(sourceLang, onStatus) {
  // All PP-OCRv6 languages share the single PP-OCRv6_small_det + PP-OCRv6_small_rec pair.
  if (!enginePromise) {
    const lang = langInfo(sourceLang === 'auto' ? 'fr' : sourceLang).ocr || 'fr';
    enginePromise = (async () => {
      if (onStatus) onStatus('OCR: downloading PP-OCRv6 (~30 MB, cached)…');
      const mod = await import(PADDLE_CDN);
      return mod.PaddleOCR.create({
        lang,
        ocrVersion: 'PP-OCRv6',
        ortOptions: { backend: 'auto' },
      });
    })().catch((err) => {
      enginePromise = null;
      throw err;
    });
  }
  return enginePromise;
}

// Strictly serialize predict() calls so background page+1 prefetch never overlaps
// foreground OCR on the same ONNX Runtime session ("Session mismatch").
export function ocrCanvas(canvas, sourceLang = 'fr', onStatus = null) {
  const run = async () => {
    const ocr = await getEngine(sourceLang, onStatus);
    let result;
    try {
      [result] = await ocr.predict(canvas);
    } catch {
      const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
      [result] = await ocr.predict(blob);
    }
    return (result?.items || []).map((i) => {
      const poly = i.poly || i.box || i.bbox || [];
      const xs = poly.map((p) => p[0] ?? p.x);
      const ys = poly.map((p) => p[1] ?? p.y);
      return {
        text: i.text || '',
        score: i.score ?? 1,
        poly,
        x0: Math.min(...xs),
        y0: Math.min(...ys),
        x1: Math.max(...xs),
        y1: Math.max(...ys),
      };
    });
  };
  const next = ocrQueue.then(run, run);
  ocrQueue = next.catch(() => {});
  return next;
}
