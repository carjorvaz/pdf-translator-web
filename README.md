# Lafay Reader — browser prototype

Static, server-free PDF translation for scanned, figure-heavy books. Everything runs in the
browser: rendering, OCR, translation, overlay, caching, export. No backend, no API keys, no uploads.

![Prototype](docs/app-final.png)

## Run

```bash
cd ~/Documents/pdf-translator-web
python3 -m http.server 8765
```

Open `http://127.0.0.1:8765/?pdf=multi.pdf&page=1`. Use **Choose file** to open any local PDF
(the file never leaves the browser), or pass `?pdf=` for a served document. Arrow keys page through.

Requires a WebGPU browser (Chrome/Edge/Brave recent, Safari 26+, Firefox with WebGPU). The **Model**
selector switches between `TG 4B quality` (TranslateGemma, default, ~3.1 GB) and `2B fast`
(WebLLM, ~1 GB, for weaker machines or quicker browsing).

**Show blocks** overlays the extracted paragraphs with their French text and alignment — useful to
see how the layout classifier split a page before spending a translation on it.

## Providers

The **Model** selector offers four backends:

- `TG 4B quality` (default) — TranslateGemma-4B, local WebGPU, ~3.1 GB.
- `2B fast` — Qwen3.5-2B via WebLLM, ~1 GB.
- `Tiberius (home)` — `http://tiberius:8080/v1`, Qwen3.8-Flash-Next IQ2_XS; no download, ~4 s/paragraph.
  Needs the lease proxy to allow loopback CORS (see below). A `?tib=http://127.0.0.1:PORT/v1` URL
  parameter overrides the endpoint for testing against a shim.
- `DeepSeek V4 Flash` — `https://api.deepseek.com/v1`; the key is entered in the Model row and kept in
  `sessionStorage` only. The API is CORS-enabled for local origins, so no backend is involved.

### Tiberius CORS

`~/Documents/nixos/pkgs/strata-lease-proxy.py` now answers CORS preflights and adds
`Access-Control-Allow-*` headers for loopback origins only (`127.0.0.1`, `localhost`). Verified locally
by running the proxy in front of tiberius: allowed origin gets the headers, other origins do not.

It is **running on tiberius now** as a transient `lease-cors` unit (the NixOS-managed
`tiberius-strata-lease` service is stopped), because a rebuild from this checkout would have downgraded
nixpkgs: `flake.lock` here is July's, while tiberius runs the September revision. The transient unit is
not reboot-persistent; fold the source patch into a rebuild from the matching revision to make it
permanent. Verified in the app: Tiberius translates two blocks in 9 s over real CORS, no shim.

## Pipeline

| Stage | Implementation | Cost |
|---|---|---|
| Render + paging | `pdfjs-dist` 6.5 (ESM from jsDelivr), lazy per page | — |
| Prose text + boxes | `pdf.js getTextContent()`, per-glyph items → lines → paragraphs | — |
| Figure labels | PaddleOCR **PP-OCRv5** (`@paddleocr/paddleocr-js`, ONNX Runtime Web), main thread | ~20 MB, 1–8 s/page |
| Label vocabulary | `glossary.js`, Levenshtein fuzzy match so `FXERCICES` / `POSTTION BASSE` resolve | 0 |
| Translation — fast | **Qwen3.5-2B** q4f16 via WebLLM/MLC, engine in its own worker | ~1 GB once, ~5 s/paragraph |
| Translation — quality | **TranslateGemma-4B** q4 via Transformers.js v4 + WebGPU, worker, conditional glossary note | ~3.1 GB once, ~3 s/paragraph |
| Cache | IndexedDB, keyed by document + page + model + prompt version + block text | 0 |
| Overlay | DOM boxes over the canvas, opaque plates, auto-fit, in place | — |
| Batch | Resumable page-range queue, per-block progress, cancel; optional OCR labels per page; resume point in `localStorage` | — |
| Label cache | OCR labels persisted per document/page in `localStorage`, restored on open | 0 |
| Export | Bilingual companion PDF (`pdf-lib`): original page image + English column + labels | instant |

## Measured on an M4 / 32 GB

- OCR: 24 lines incl. all six p.442 labels, 0.8–8 s cold/warm; ~1.1 s warm.
- 4B: model download ~40 s on home broadband; 35 s first paragraph (warmup), ~11 s after.
- Page 442 end-to-end first run incl. model download: ~60 s. **Reload + re-translate: 1 s** (cache).
- Export: 2-page bilingual PDF in under 2 s, 842×595 per page, image + selectable English text.
- OCR labels survive reloads: 5 labels restored on open with no OCR run.
- Batch pages 1–2 of the fixture: 151 s including the model download. Re-running the same range: **0 s**
  (every block cached). Cancel mid-page 3 → resume point `next: 3`; resumed 3–4 in 70 s, point cleared.
- FR→EN shrinks ~15% by character count, so in-place replacement fits without shrinking text.
- Fast tier (WebLLM 2B): 2 paragraphs in 45 s **including the ~1 GB download**; ~5 s/paragraph after.
- Quality tier (TranslateGemma-4B, v4): 3.4 s and 4.0 s for the two reference paragraphs; the app did
  both plus a cached model load in 11 s. Domain terms come out right when present
  ("push-ups", "plank", "straps", "3 sets of 12 reps", "dips and pull-ups").
- Batch pp. 1–4 with labels + export: 4 pages translated, 4 pages of labels cached, 4-page PDF
  produced. The run took 597 s, but 543 s of that was the first-time 3.1 GB model download on a slow
  connection; the actual work was ~50 s. Re-running the same batch from cache takes seconds.
- **Export layouts**: `Export PDF` now offers **in-place** (default), **side-by-side overlay**
  (original left, the overlaid page right), and **side-by-side text** (original left, plain text
  column right). All three keep the original page image; overlay modes draw selectable text.
- **Whole-book side-by-side overlay (2026-11-17)**: 521-page spread at
  `~/Documents/lafay-en-spread/lafay-access-autonomy-spread.pdf` (579 MB), built by merging the
  original PDF with the overlay PDF; page 442 verified visually and in text extraction.
- **Whole-book in-place overlay (2026-11-17)**: 521-page PDF at
  `~/Documents/lafay-en-overlay/lafay-access-autonomy-en-overlay.pdf` (433 MB), produced with DeepSeek
  V4 Flash after the bilingual version; English drawn into the original text boxes, labels on their
  bars, figures untouched. In-place is now the default export mode.
- **Whole book (2026-11-17)**: 521/521 source pages translated with tiberius and exported to one
  276 MB PDF (530 PDF pages, 9 overflow continuations; 96 pages with labels). Report:
  [whole-book-2026-11-17.md](docs/whole-book-2026-11-17.md).
- **DeepSeek V4 Flash, measured** with `thinking` disabled: 1.26 s/paragraph, 120/120 numbers,
  28/28 glossary terms, 0.87 length ratio; ~$0.07 for the whole book at $0.14/$0.28 per Mtok.
  Two blocks through the app took 3 s.
- **20-paragraph head-to-head** (pp. 381–407, [full report](docs/eval-2026-11-16.md)): TranslateGemma
  preserved **120/120 numbers and 28/28 glossary terms**; Qwen3.5-2B 116/120 and 27/28, at 3.7 s vs
  5.1 s mean. Qwen occasionally invents instructions ("you may rest/stretch" for *se lester*). That is
  why TranslateGemma is now the default and fast is the optional tier.

## Model matrix (measured on p.442 references)

| Model | Runtime | P1 / P2 | Glossary | Verdict |
|---|---|---|---|---|
| TranslateGemma-4B | Transformers.js v4 | 3.4 s / 4.0 s | yes, trailing note | **quality default** |
| Qwen3-4B-Instruct-2507 | Transformers.js v4 | 8.2 s / 5.3 s | yes | previous quality tier |
| HY-MT1.5-1.8B | Transformers.js v4 | 1.7 s / 2.0 s | **no** | fastest, drops details |
| Qwen3.5-2B | WebLLM/MLC | ~5 s | yes | fast default (1 GB) |
| Qwen3.5-4B | WebLLM/MLC | 22 s+ | n/a | thinking model; unusable without thinking off |

TranslateGemma ignores a glossary placed *before* the text — it translates the glossary itself and
echoes it (9–10 s, polluted output). Placed *after* the text as a trailing `Terminology:` note it is
respected and not echoed, but only when terms are actually present: prefixing every block with 21
terms costs speed and risks echo. So the app injects a note only for the terms found in that block
(`glossaryNoteFor` in `prompt.js`). That is what makes TranslateGemma both fast and terminologically
correct. Qwen3.5-4B needs `enable_thinking: false`, which WebLLM's chat path did not honour here, so
it burns a reasoning trace per paragraph and is unusable.

## Known limitations

- **Layout types that don't paragraph well.** Grouping now detects centered text (page 443 went
  from 18 blocks to 8, 7 of them centered) and renders it centered. Some pages are simply bad
  scans: p.443's visible text is faint and offset from the PDF text layer, so overlays can't line
  up on it regardless of grouping. Better sources or re-OCR fix that, not heuristics.
- **Vertical running heads** are detected by OCR but deliberately skipped in the overlay.
- **Batch label OCR is optional and on the main thread.** With the `labels` checkbox on, each page
  is rendered and OCR'd (~1–8 s/page) before translation; on a 500-page book that is real time. It
  also runs sequentially; there is no pause/priority, only cancel.
- **Models occasionally editorialise.** On a garbled OCR block TranslateGemma prefixed the output
  with "This appears to be a typo. Assuming…". `cleanOutput()` strips that wrapper at generation and
  again when reading the cache, so existing bad entries are repaired without re-translating.
- **Whole book = hours.** 521 pages at ~2 paragraphs each is roughly 3 h on an M4 once the model is
  loaded; the cache makes an interrupted run cheap to resume but the first pass is a coffee break,
  not a click.
- **Whole-book PDFs**: the 113 MB original loads and pages, but a static server without Range
  support pulls the whole file; a file handle or range-friendly host is better.
- **OCR stays on the main thread** (~6 s/page): `paddleocr-js`'s OpenCV WASM backend needs DOM APIs
  and hangs in a worker. Translation is in a worker, so the page stays responsive during the long
  part. Moving OCR to a worker would mean a different OCR stack (e.g. tesseract.js).
- **Transformers.js must stay on v4.** The earlier `Aborted()` failures on small ONNX models were a
  v3-runtime problem: on v4.3.2 `HY-MT1.5-1.8B` runs, and the 4B got 2–7× faster.
- **TranslateGemma is q4, 3.1 GB, 2K context**, and its glossary only covers the listed terms; unseen
  domain vocabulary still goes through the model's own judgement.
- **Switching models reloads the engine** (from browser cache, ~10–20 s) and hides the other model's
  translations; the cache is keyed per model, so switching back is instant for cached pages.
- **Export**: Latin targets only (Helvetica). CJK/RTL would need print-to-PDF or a shaping step.

## Files

- `index.html`, `style.css`, `app.js` — app (no build step)
- `ocr.js` — PP-OCRv5 wrapper
- `glossary.js` — closed label vocabulary + fuzzy match
- `translator.js` — backend router; Transformers.js client (worker + inline fallback)
- `webllm.js` — WebLLM/MLC client for the fast tier
- `workers/webllm.worker.js` — WebLLM engine host worker
- `prompt.js` — provider registry, glossary, output sanitizer
- `workers/translate.worker.js` — the actual translator worker
- `cache.js` — IndexedDB translation cache
- `export.js` — bilingual PDF builder
- `multi.pdf` — 4-page fixture (book pp. 442–445); `demo.pdf` — single page 442
- `docs/eval-2026-11-16.md` — 20-paragraph comparison; `docs/eval-results.json` — raw output
- `docs/provider-comparison-2026-11-16.md` — browser vs tiberius vs DeepSeek, with CORS/cost notes
- `docs/batch-export-sample.pdf` — 4-page batch export with labels; `docs/app-batch2.png` — batch UI
- `docs/app-final.png` — translated page; `docs/app-batch.png` — batch bar with a resume point;
  `docs/app-labels.png` — labels restored from cache after reload;
  `docs/app-v4.png` — Qwen3-4B on v4; `docs/app-tg.png` — TranslateGemma quality tier
- `docs/export-sample.pdf` — 2-page export sample
- `docs/reference-translations.json` — MLX vs browser reference outputs
