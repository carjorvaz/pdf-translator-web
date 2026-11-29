# PDF Translator — Static In-Browser Reader

A minimal, zero-backend, zero-build-step PDF translator that runs entirely in your browser.
Designed for both **born-digital PDFs** and **image-only scanned books with figures and embedded labels**.

Your PDF files never leave your browser.

## Features

- **Unified Digital + Scan Pipeline**: Automatically extracts clean text via vendored `pdf.js` on digital PDFs (real item widths, baseline grouping, PDF font/bold/italic hints, column-aware de-hyphenation) and switches automatically to direct-canvas scale-1.5 **PP-OCRv6** (48 Latin languages + CJK/Japanese, WebGPU/WASM) on image-only scans—or whenever **Force OCR** is enabled.
- **Two Clean Translation Providers**:
  - **Local Browser (WebGPU, Free, Private)**: `TranslateGemma-4B` (`q4` weights / FP32 activations) via Transformers.js v4 in a dedicated Web Worker (~3.0 GB one-time download, cached in browser) with live `TextStreamer` token streaming into page overlays (~1–3 s TTFT), dynamic `max_new_tokens`, inline download confirmation, single-click Cancel, and 120 s stall recovery.
  - **OpenAI-Compatible API (BYOK / Local Server)**: 5× concurrent worker pool with presets for DeepSeek V4 Flash (`thinking` disabled automatically), OpenAI, OpenRouter, Local / Ollama, and Custom endpoints. API keys are kept in `sessionStorage` only.
- **Reader-First UX & Native Book Typography**:
  - In-place overlay matching original font size, real inter-line pitch, sampled background & ink color (WCAG >= 4.5:1), stroke weight, alignment (`left`/`center`/`right`/`justify` with hyphenation), first-line indent, and font family (`Auto` / `Book Serif` / `Clean Sans`).
  - **Non-blocking page navigation**, automatic book-wide cache reuse for repeated headers/labels, quiet background `page+1` prefetch, **Zoom controls** (`Fit width`, `Fit page`, `75%–200%`), **Side-by-side** view (`S`), **Hold `Space`** to peek at original, block popover (Original + Translation / Copy / Re-translate), slide-over Settings/Glossary/Batch drawer, keyboard shortcuts (`?`), and PDF outline sidebar.
  - Per-document optional **Glossary** (`source = target` lines, NFD accent-insensitive matching): instant 0 ms fast-path for short labels and conditional terminology injection for prose.
- **Lossless Non-Destructive PDF Export**:
  - Draws background-sampled vector plates and translated text directly onto the original PDF via vendored `pdf-lib` (`PDFDocument.load`), preserving native page sizes and original compressed scan images with near-zero size overhead (~0.6 s for a 500-page book).
  - Supports both **In-place PDF** and **Side-by-side Spread PDF** (sharing the original page XObject, zero PNG rasterization), with a JPEG (`q=0.82`) catch fallback if an input PDF cannot be parsed by `pdf-lib`.

## Run Locally

No build step or bundler is required—serve the directory with any static HTTP server:

```bash
python3 -m http.server 8765
```

Open `http://127.0.0.1:8765` and drop or select any local PDF.

### URL Parameters (Optional)

- `?pdf=sample.pdf&page=1` — open a served PDF at a given page
- `?source=fr&target=en` — pre-select source and target languages
- `?preset=deepseek` — pre-select an API preset (`deepseek`, `openai`, `openrouter`, `local`, `custom`)
- `?api=http://127.0.0.1:11434/v1&model=gemma3:4b` — pre-fill a custom OpenAI-compatible endpoint and model (useful for local/LAN server bookmarks)

## Architecture

| File | Responsibility |
|---|---|
| `index.html`, `style.css`, `app.js` | Minimal reader UI, state, IndexedDB restore, peek/side-by-side/batch/outline |
| `layout.js` | Pure native-PDF-point extraction: digital `pdf.js` grouping, OCR paragraph/label clustering, de-hyphenation, rotated/noise guards |
| `background.js` | Pure perimeter-ring median/inlier background sampler + WCAG contrast ink picker |
| `prompt.js` | Language catalog, API presets, NFD glossary matcher, prompt builder, refusal/meta sanitizer |
| `ocr.js` | Lazy PP-OCRv6 wrapper (`@paddleocr/paddleocr-js@0.4.2`, `ortOptions.backend = 'auto'`) |
| `translator.js`, `workers/translate.worker.js` | Two-provider client (WebGPU worker + OpenAI-compatible `fetch`) |
| `cache.js` | IndexedDB stores (`translations`, `pages`, `docs`) |
| `export.js` | Non-destructive `pdf-lib` in-place & spread export + WinAnsi sanitizer + JPEG fallback |
| `vendor/` | Vendored `pdfjs-dist@6.5.438` (`pdf.js`, `pdf.worker.js`) and `pdf-lib@1.17.1` (`pdf-lib.esm.min.js`) |

Heavy ML runtimes (`@huggingface/transformers@4.3.2` and `@paddleocr/paddleocr-js@0.4.2`) are lazy-loaded only when local WebGPU or OCR is used.

## Tests

Pure core invariants (`layout`, `background`, `prompt`, `export`) and the deterministic headless browser E2E harness (enforcing the exact `_headers` CSP against synthetic US Letter digital and 0-text-layer JPEG scan PDFs) run with Node's built-in test runner and zero npm dependencies:

```bash
# Fast pure unit tests (~200 ms)
node --test test/core.test.mjs

# Headless Brave/Chromium E2E invariants (digital, PP-OCRv6 scan, CSP, lossless export, resume)
node test/e2e.mjs

# Full suite
node --test
```

## Deploy (Cloudflare Workers Static Assets)

`wrangler.toml` configures a pure **assets-only** deployment (no `main` Worker script, so static asset requests are free and unlimited on Cloudflare's Free plan). `.assetsignore` excludes tests, docs, local PDFs, and repository metadata; `_headers` applies an isolated CSP without `COOP`/`COEP`.

```bash
npx wrangler deploy
```

> **Note on passive demand probe**: `index.html` includes a placeholder `mailto:` link in the Provider panel for users without WebGPU or API keys who want hosted one-click translation. Replace the `href` with your preferred contact address or form URL before deploying publicly.
