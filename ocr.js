// PP-OCRv5 on the main thread (~1–8 s/page). It stayed out of a worker:
// the OpenCV WASM backend used by paddleocr-js needs DOM APIs and hangs there.
let enginePromise = null;

async function getEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const mod = await import('https://cdn.jsdelivr.net/npm/@paddleocr/paddleocr-js@0.4.2/+esm');
      return mod.PaddleOCR.create({ lang: 'en', ocrVersion: 'PP-OCRv5', runtime: { backend: 'auto' } });
    })();
  }
  return enginePromise;
}

export async function ocrCanvas(canvas) {
  const ocr = await getEngine();
  const blob = await new Promise((res) => canvas.toBlob(res, 'image/png'));
  const [result] = await ocr.predict(blob);
  return (result.items || []).map((i) => {
    const pts = i.box || i.poly || i.bbox;
    const xs = pts.map((p) => p[0] ?? p.x);
    const ys = pts.map((p) => p[1] ?? p.y);
    return {
      text: i.text || '', score: i.score ?? 0,
      x0: Math.min(...xs), y0: Math.min(...ys),
      x1: Math.max(...xs), y1: Math.max(...ys),
    };
  });
}
