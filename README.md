# PDF Translator — Static In-Browser Reader

A minimal, zero-backend, zero-build-step PDF translator that runs entirely in your browser for both **born-digital PDFs** and **image-only scanned books with figures and embedded labels**.

Your PDF files never leave your browser. Live at **https://pdf.carlosvaz.com**.

## Features

- **Digital + 100% Off-Main-Thread Scan Pipeline**: Extracts native text via minified vendored `pdf.js` (`pdfjs-dist@6.5.438`, single-copy worker transfer) and automatically detects image-only scans or invisible `3 Tr` OCR layers, offloading **PP-OCRv6** (48 Latin languages + CJK/Japanese) to `workers/ocr.worker.js` with packed zero-copy preprocessed RGBA transfer.
  - **Opt-in Deep Scan Layout (`#chkDeepLayout`)**: Runs **Docling Heron ONNX** in parallel on `workers/layout.worker.js` (fast `640×640` float32 preprocessing; ~171 MB commit-pinned, SHA-256 verified one-time download cached locally with explicit confirmation) to suppress diagram noise, preserve formulas/code, isolate tables, and keep prose regions cleanly separated.
- **Local WebGPU or BYOK API Translation**:
  - **Local Browser (WebGPU, Free, Private)**: Commit-pinned `TranslateGemma-4B` (`q4`) via Transformers.js v4 in `workers/translate.worker.js` (~3.0 GB one-time download, live token streaming, inline cancel & stall recovery).
  - **OpenAI-Compatible API**: Context-aware batched translation with selective per-block fallback and presets for DeepSeek, OpenAI, OpenRouter, Local/Ollama, and Custom endpoints (API keys stay in `sessionStorage`).
- **Book-Grade Reader UX**: Preserves font size, line pitch, WCAG >= 4.5:1 sampled background/ink colors (gutter shadows, split banners, dark brushstrokes), alignment, RTL, vertical CJK (`vertical-rl`), math/code preservation, per-doc session resume, `⌘/Ctrl+F` accent-insensitive local search, side-by-side view (`S`), peek (`Space`), inline block edit/hide, outline sidebar, and NFD glossary with recurring-term auto-suggestions.
- **Lossless, Lazy-Loaded, Cancellable Vector PDF Export**: Lazy-loads `export.js` + vendored `pdf-lib` on first Export (`-617 KB raw / -227 KB gzip` off initial page load) and draws vector plates and translated text directly onto the original PDF (in-place or side-by-side spread) with live progress and inline cancel (`Cancel` / `Esc`). Load any local `.ttf`/`.ttc` font for selectable Type0/CIDFontType2 vector Unicode and **HarfBuzz/WASM** complex-script shaping (Arabic, Hebrew, Persian, Devanagari/Indic), with automatic 2× PNG plates when no font is loaded.

## Run Locally

No build step or bundler is required—serve this directory with any static HTTP server:

```bash
python3 -m http.server 8765
```

Open `http://127.0.0.1:8765` and drop or select any local PDF.

### Optional URL Parameters

- `?pdf=sample.pdf&page=1` — open a served PDF at a given page
- `?source=fr&target=en` — pre-select source and target languages
- `?preset=deepseek` — pre-select an API preset (`deepseek`, `openai`, `openrouter`, `local`, `custom`)
- `?api=http://127.0.0.1:11434/v1&model=gemma3:4b` — pre-fill a custom OpenAI-compatible endpoint and model

## Deploy (Cloudflare Workers Static Assets)

`wrangler.toml` configures a pure static-assets deployment (no Worker script). `.assetsignore` excludes tests, evals, local PDFs, and repo metadata; `_headers` enforces production CSP.

```bash
npx wrangler deploy
```

> **Note**: `index.html` includes a placeholder `mailto:` link in the Provider panel for hosted-tier inquiries. Update its `href` before deploying publicly.

## Development & Verification

See [AGENTS.md](AGENTS.md) for module boundaries, invariants, and the full swarm verification contract. Quick sanity checks (zero npm dependencies):

```bash
node --test
node eval/scoreboard.mjs
node eval/quality.mjs
node eval/dst.mjs --seeds 200
```

Open `eval/dashboard.html` to inspect combined `scoreboard.mjs --bench --history` and `quality.mjs --history` JSONL loss-curve trajectories interactively.

## License

Licensed under the [GNU Affero General Public License v3.0](LICENSE) (AGPL-3.0).
