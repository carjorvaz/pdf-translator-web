# PDF Translator — Static In-Browser Reader

A minimal, zero-backend, zero-build-step PDF translator that runs entirely in your browser.
Designed for both **born-digital PDFs** and **image-only scanned books with figures and embedded labels**.

Your PDF files never leave your browser.

## Features

- **Unified Digital + Scan Pipeline (100% Off-Main-Thread ML)**: Automatically extracts clean text via vendored `pdf.js` (`fontExtraProperties`, real item widths, baseline grouping, PDF font/bold/italic/monospace hints, column-aware de-hyphenation) and detects both image-only scans and invisible `3 Tr` OCR-layer PDFs, switching automatically to direct-canvas scale-1.5 **PP-OCRv6** (48 Latin languages + CJK/Japanese, WebGPU/WASM) offloaded to a dedicated non-blocking ES module Web Worker (`workers/ocr.worker.js`, zero-DOM `cv.Mat`, zero-copy preprocessed RGBA `Transferable` handoff via `preprocessForOcr`, instant cancellation & respawn, automatic in-thread fallback)—or whenever **Force OCR** is enabled.
  - **Opt-in Deep Scan Layout (`#chkDeepLayout`)**: Toggle neural **Docling Heron ONNX** region detection offloaded to a dedicated non-blocking ES module Web Worker (`workers/layout.worker.js`, zero-copy `Transferable` pixel handoff, instant cancellation & respawn, automatic in-thread fallback; lazy-loaded `onnxruntime-web@1.22.0`, WASM default with WebGPU runtime fallback, ~171 MB one-time download cached in `layout-model-cache-v1` with explicit confirmation, post-processed `[width, height]` `orig_target_sizes` decoding & cross-class NMS) for complex magazine, multi-figure, formula, and table scans—ignoring full-page `>=75%` `Picture` false positives, suppressing diagram noise inside `Picture` regions while protecting nested prose/captions/callouts, suppressing lower-score nested prose sub-boxes, preserving `Formula`/`Code`, isolating tight `Table` grids, and preventing cross-region prose merges. All ML inference runs **100% off-main-thread** across `workers/ocr.worker.js`, `workers/layout.worker.js`, and `workers/translate.worker.js`.
- **Two Clean Translation Providers**:
  - **Local Browser (WebGPU, Free, Private)**: `TranslateGemma-4B` (`q4` weights / FP32 activations) via Transformers.js v4 in a dedicated Web Worker (~3.0 GB one-time download, cached in browser) with live `TextStreamer` token streaming into page overlays (~1–3 s TTFT), dynamic `max_new_tokens`, inline download confirmation, single-click Cancel, and 120 s stall recovery.
  - **OpenAI-Compatible API (BYOK / Local Server)**: Context-aware batched translation over a 5× concurrent worker pool with selective per-block fallback and presets for DeepSeek V4 Flash (`thinking` disabled automatically), OpenAI, OpenRouter, Local / Ollama, and Custom endpoints. API keys are kept in `sessionStorage` only.
- **Reader-First UX & Native Book Typography**:
  - In-place overlay matching original font size, real inter-line pitch, sampled background (gutter shadows, split banners, textured dark brushstroke bars) & ink color (WCAG >= 4.5:1), stroke weight, alignment (`left`/`center`/`right`/`justify` with hyphenation), first-line indent, RTL (`dir="rtl"`), vertical CJK (`writing-mode: vertical-rl`), marginalia, two-up spreads, overlap-free box packing, and font family (`Auto` / `Book Serif` / `Clean Sans`).
  - **Math & Code Preservation**: Default-on preservation (`Preserve math equations & code blocks`) keeps display equations and monospace code listings intact at zero translation token cost.
  - **Non-blocking page navigation**, content-addressed SHA-256 cache reuse across renamed files and repeated headers/labels, **per-document reading session resume** (restoring last page, zoom mode, and side-by-side view automatically on re-open), fast accent-insensitive **local search (`⌘/Ctrl+F`)** across cached translated and original pages with highlighted jump-to-block pulse, quiet background `page+1` prefetch, **Zoom controls** (`Fit width`, `Fit page`, `75%–200%`), **Side-by-side** view (`S`), **Hold `Space`** to peek at original, block popover (Original + Translation / inline edit & hide/restore persisted in IndexedDB and respected on export / Copy / Re-translate), slide-over Settings/Glossary/Batch drawer, keyboard shortcuts (`?`), and PDF outline sidebar.
  - Per-document optional **Glossary** (`source = target` lines, NFD accent-insensitive matching) with one-click **Suggest terms** auto-glossary mining for recurring labels/headings, instant 0 ms fast-path for short labels, and conditional terminology injection for prose.
- **Lossless Non-Destructive PDF Export**:
  - Draws background-sampled vector plates and translated text directly onto the original PDF via vendored `pdf-lib` (`PDFDocument.load`) using an uncompressed `q`/`Q`/small-stream fast path and direct XObject streams, preserving native page sizes, math/code regions, and original compressed scan images with near-zero size overhead (~0.6 s for a 500-page book).
  - **Selectable Non-Latin & Complex-Script Vector Export**: Load any local TrueType (`.ttf`/`.ttc`) font (`Load export .ttf`) to embed a single-parse, GID-cached pure-JS Type0/CIDFontType2 subset in-browser for selectable, resolution-independent CJK, Cyrillic, Greek, and—via lazy-loaded **HarfBuzz/WASM** (`harfbuzzjs@1.6.4`) + pure-JS UAX #9 BiDi, `TJ`/GPOS `Ts` positioning, and `/ActualText`—**Arabic, Hebrew, Persian, and Devanagari/Indic** PDFs, with automatic 2× offscreen canvas PNG plates for vertical CJK, missing/`.notdef` glyphs, or offline/zero-font fallback.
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
| `index.html`, `style.css`, `app.js` | Reader chrome, `state.js` reader + `appLifecycle` state machine (Cancel→Translate recovery, mode-toggle cache isolation, busy-state config lock), `v8` layout cache, zero-copy preprocessed RGBA OCR handoff (`transferBuffer: true`), IndexedDB session resume & restore, `⌘/Ctrl+F` local search modal, RTL/`vertical-rl` overlays, `#chkPreserveTech`, opt-in `#chkDeepLayout` (Docling Heron), `#exportFontFile` + lazy `harfbuzzjs@1.6.4` shaper, popover inline edit/hide & restore, auto-glossary suggestions, peek/side-by-side/batch/outline |
| `layout.js` | Pure native-PDF-point extraction: digital `pdf.js` grouping, invisible `3 Tr` OCR-layer detection, OCR clustering & Heron layout-region barriers (`assignOcrLayoutRegions`, `>=75%` page-spanning `Picture` filter, nested prose exemption, nested prose sub-box suppression), narrow-column zero-gap paragraph & semicolon-bullet splitting, overlap resolution, arXiv math/code preservation, vertical CJK/marginalia/two-up spreads, de-hyphenation, rotated/noise guards |
| `background.js` | Pure perimeter-ring median/inlier background sampler, adaptive scan `preprocessForOcr`, bilinear NCHW `preprocessForLayout`, gutter-shadow & dark brushstroke interior recovery, WCAG contrast ink picker |
| `prompt.js` | Language catalog (incl. RTL/non-Latin), API presets, NFD glossary matcher & recurring-term miner, prompt & batch protocol builder, refusal/meta sanitizer |
| `state.js` | Content-addressed SHA-256 `computeDocId`, bounded LRU page cache (`setPinned`), pure immutable reader & `appLifecycle` state machines (`createAppLifecycleState`, `appTransition`), 6 lifecycle guards, per-block edit/hide overrides, session resume helpers & NFD local search |
| `truetype.js` | Zero-dependency pure-JS Type0/CIDFontType2 TrueType subsetter (single-parse `parsedFont` reuse, `O(1)` ASCII + bounded non-ASCII GID cache, raw small CMap fast path), UAX #9 BiDi/bracket mirroring, `/ActualText` hex encoder & shaped-glyph registration for selectable non-Latin & complex-script vector PDF export |
| `ocr.js`, `workers/ocr.worker.js`, `workers/layout.worker.js` | Prioritized/cancellable serial OCR queue, `predict()` param sanitizer, persistent `paddleocr-cache-v1` PP-OCRv6 offloaded to `workers/ocr.worker.js` (`@paddleocr/paddleocr-js@0.4.2`, zero-DOM `cv.Mat`, `createOcrWorkerClient`, zero-copy vs safe-copy `transferBuffer` guard, instant `AbortSignal` terminate/respawn & pre-ready fallback), and opt-in Docling Heron ONNX layout offloaded to `workers/layout.worker.js` (`createLayoutWorkerClient`, zero-copy `Transferable`, instant `AbortSignal` terminate/respawn, pre-ready fallback; `onnxruntime-web@1.22.0`, WASM default + WebGPU runtime fallback, `layout-model-cache-v1`, `decodeHeronDetections` & `decodeHeronPostprocessedDetections` with `[width, height]` `orig_target_sizes` + cross-class NMS) |
| `translator.js`, `workers/translate.worker.js` | Bounded concurrent worker pool, `preserve`/`hidden` 0-token skip, and two-provider client (WebGPU worker + OpenAI-compatible `fetch`) |
| `cache.js` | Self-healing IndexedDB stores (`translations`, `pages`, `docs`) |
| `export.js` | Non-destructive `pdf-lib` in-place & spread export (raw gstate/small-stream fast path, single TTF parse, respecting preserved/hidden blocks), selectable subsetted TTF & HarfBuzz-shaped `TJ`/`Ts`/`/ActualText` vector Unicode, 2× PNG plates, WinAnsi sanitizer & JPEG fallback |
| `vendor/` | Vendored `pdfjs-dist@6.5.438` (`pdf.js`, `pdf.worker.js`) and `pdf-lib@1.17.1` (`pdf-lib.esm.min.js`) |

Heavy ML & shaping runtimes (`@huggingface/transformers@4.3.2`, `@paddleocr/paddleocr-js@0.4.2`, `onnxruntime-web@1.22.0`, and `harfbuzzjs@1.6.4`) are lazy-loaded only when local WebGPU, OCR, opt-in Deep Scan Layout, or complex-script vector export is used.

## Tests

Pure-core invariants and differential reference oracles (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state`) are verified via seeded Deterministic Simulation Testing (`eval/dst.mjs`, 1400 runs + multi-core autonomous seed hunting, wrapped by **14** Node tests in `test/dst.test.mjs`), the deterministic 0–1000 reward scoreboard (`eval/scoreboard.mjs`), and the **26-subtest** headless browser E2E harness (enforcing the exact `_headers` CSP across digital, PP-OCRv6 scan, RTL, arXiv LaTeX/tables/math/code, vertical CJK, selectable vector `.ttf` export, exported-PDF roundtrip parity & label fit safety, inline edit/hide persistence, `>30p` auto-glossary suggestions, UI/UX visual ergonomics invariants, per-doc session resume & `⌘/Ctrl+F` local search, opt-in Docling Heron Deep Scan Layout, HarfBuzz complex-script vector PDF export, lifecycle Cancel→Translate recovery / mid-flight mode-toggle cache isolation / busy config lock, post-processed Docling Heron contract + cross-class NMS, Heron ONNX Web Worker CSP spawn/ping/zero-copy transfer/instant abort/pre-ready fallback, and PP-OCRv6 Web Worker CSP spawn/ping/zero-copy vs safe-copy `transferBuffer`/instant abort/pre-ready fallback) with Node's built-in test runner and zero npm dependencies:

```bash
# Fast bounded DST verification (14 tests, ~1-2 s, offline)
node --test test/dst.test.mjs

# Deterministic 0-1000 reward scoreboard & 7-suite seeded DST (1400 runs)
node eval/scoreboard.mjs
node eval/dst.mjs --seeds 200

# Autonomous multi-core DST bug hunting (time-bounded, halt on first failure)
node eval/dst.mjs --duration 60 --workers 4 --until-fail

# 26-subtest headless Brave/Chromium E2E invariants under exact _headers CSP
node test/e2e.mjs

# Full suite
node --test
```

## Deploy (Cloudflare Workers Static Assets)

`wrangler.toml` configures a pure **assets-only** deployment (no `main` Worker script, so static asset requests are free and unlimited on Cloudflare's Free plan). `.assetsignore` excludes tests, evals, local PDFs, and repository metadata; `_headers` applies an isolated CSP without `COOP`/`COEP`.

```bash
npx wrangler deploy
```

> **Note on passive demand probe**: `index.html` includes a placeholder `mailto:` link in the Provider panel for users without WebGPU or API keys who want hosted one-click translation. Replace the `href` with your preferred contact address or form URL before deploying publicly.
