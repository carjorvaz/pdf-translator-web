# pdf-translator-web

In-browser PDF translator for both digital and scanned PDFs. No backend, no build step, and files stay on your machine.

Live at [pdf.carlosvaz.com](https://pdf.carlosvaz.com).

## What it does

- **Digital and scanned PDFs**: extracts text directly with `pdf.js`, or falls back to in-browser OCR (PP-OCRv6) on image-only pages. Optional layout detection (Docling Heron ONNX, ~171 MB one-time download) helps separate prose, tables, figures, and formulas on dense scans.
- **Local or bring-your-own API**: runs locally on WebGPU via TranslateGemma-4B (~3 GB one-time download, cached in the browser), or connects to any OpenAI-compatible API (DeepSeek, OpenAI, OpenRouter, Ollama, etc.). API keys stay in `sessionStorage`.
- **Layout-preserving reader**: matches page backgrounds, ink contrast, alignment, RTL, and vertical CJK, while leaving math and code blocks alone. Includes side-by-side view (`S`), holding `Space` to peek at the original, inline block editing, per-document glossaries, local search (`⌘/Ctrl+F`), and session resume.
- **PDF export**: writes translations onto the original PDF (in-place or side-by-side spread). Load a local `.ttf`/`.ttc` font for selectable Unicode text (with HarfBuzz shaping for Arabic, Hebrew, and Indic scripts); without a font, non-Latin blocks export as rendered image plates.

## Running locally

Serve the repo with any static HTTP server:

```bash
python3 -m http.server 8765
```

Open `http://127.0.0.1:8765` and drop in a PDF.

| Query parameter | Purpose |
|---|---|
| `pdf`, `page` | Open a served PDF at a specific page (`?pdf=sample.pdf&page=1`) |
| `source`, `target` | Pre-select languages (`?source=fr&target=en`) |
| `preset` | Pre-select an API preset (`deepseek`, `openai`, `openrouter`, `local`, `custom`) |
| `api`, `model` | Pre-fill a custom OpenAI-compatible endpoint and model |

## Deploying

`wrangler.toml` deploys this directory as Cloudflare Workers Static Assets (`.assetsignore` excludes dev/eval files; `_headers` sets the CSP):

```bash
npx wrangler deploy
```

If you self-host, update or remove the `mailto:` links in `index.html`.

## Development

Zero npm dependencies; tests and evals run directly with Node (see [AGENTS.md](AGENTS.md) for architecture notes):

```bash
node --test
node eval/scoreboard.mjs
node eval/quality.mjs
node eval/dst.mjs --seeds 200
```

## License

[GNU AGPL-3.0](LICENSE)
