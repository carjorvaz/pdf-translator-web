# AGENTS.md — Repo Contract & Swarm Operating Manual

Deterministic, zero-backend, in-browser PDF translator (born-digital + PP-OCRv6 scan) deployed as Cloudflare Workers Static Assets.

## 1. Non-Negotiable Architectural Invariants

- **Zero backend**: All PDF rendering, OCR, translation, IndexedDB caching, and PDF export execute locally in the browser. User PDFs never leave the device.
- **Zero build step & zero npm dependencies**: Native browser ESM + Node.js ESM (`node:test`). Do not introduce bundlers, transpilers, `package.json`, or `node_modules`.
- **Static assets only**: `wrangler.toml` deploys `[assets] directory = "."` with no Worker `main` script.
- **Vendored runtime libraries only**: Core PDF libraries live in `vendor/` (`pdf.js`, `pdf.worker.js`, `pdf-lib.esm.min.js`). Heavy ML runtimes (`@huggingface/transformers@4.3.2`, `@paddleocr/paddleocr-js@0.4.2`) stay lazy-loaded from `https://cdn.jsdelivr.net` only when local WebGPU or OCR runs.
- **Strict `_headers` CSP compliance**: Never weaken `Content-Security-Policy` in `_headers` (or add inline scripts / unwhitelisted external origins) to pass tests. `test/e2e.mjs` enforces the exact production `_headers` CSP header.
- **`.assetsignore` hygiene**: Every non-runtime file/directory (`AGENTS.md`, `eval/`, `test/`, `docs/`, `README.md`, `wrangler.toml`, `*.pdf`, `*.png`, repo/env metadata) must remain excluded from deployment without excluding any runtime asset (`index.html`, `style.css`, `*.js`, `workers/`, `vendor/`, `_headers`).

## 2. File Map & Module Boundaries

Keep **Pure Core** modules strictly free of top-level DOM/browser/network globals (`window`, `document`, `indexedDB`, `Worker`) so unit tests, reward evals, and DST execute offline in Node in milliseconds.

### Pure Core (Node-importable)
| File | Responsibility |
|---|---|
| `layout.js` | Native-PDF-point extraction (`extractDigitalBlocks` incl. sparse digital vs scan heuristic, `detectFullPageImage`, `groupOcrItems`), tabular grid cell separation/row-major order, footnote/size-drop separation, drop-cap merging, ±2°–5° skewed OCR clustering, reading order, dehyphenation (`dehyphenate`), noise/rotation filtering (`isNoiseText`), typography calibration (`measureTypography`, `harmonizeTiers`, `computeSafeSlack`, `coordinateTierSizes`, `harmonizeBlockWeights`). |
| `background.js` | Perimeter-ring median/inlier background sampling (`sampleBlockColors`), planar book-gutter shadow gradient & bleed-through recovery (preserving photo-gradient fallback), split-banner & interior-bg recovery, ink/weight estimation (`sampleInkAndWeight`), WCAG contrast (`relLuminance`, `contrastRatio`, `pickInk`, `rgbCss`). |
| `prompt.js` | Language catalog (`LANGUAGES`, `isNonLatinLang`, `isRtlLang`, `isRtlText`), `API_PRESETS`, NFD glossary (`parseGlossary`, `lookupGlossaryExact`, `glossaryNoteFor`), prompts (`buildSystemPrompt`, `buildTranslateGemmaMessages`), batch protocol (`packTranslationBatches`, `buildBatchPrompt`, zero-shift `parseBatchOutput`), sanitizer (`cleanOutput`, `isRefusal`), `estimateMaxTokens`, `aggregateShardProgress`. |
| `state.js` | Content-addressed sync FIPS 180-4 SHA-256 `computeDocId`, bounded LRU page cache (`createPageCache`), pure immutable reader state machine (`createReaderState`, `transition`), and guards (`canLoadDoc`, `canStartBatch`, `canStartExport`, `isNavCurrent`). |
| `export.js` | Non-destructive `pdf-lib` vector in-place & spread export (`exportPdf`), WinAnsi sanitization (`winAnsi`), Unicode plate detection (`needsUnicodePlate`) & optional `renderUnicodeBlock` PNG XObject embedding, JPEG catch fallback. (`downloadBytes` is the sole DOM helper.) |
| `translator.js` | Pure bounded fail-fast `AbortSignal` worker pool (`runConcurrentPool`), concurrent `translateBatch` with 0-ms glossary fast-path and selective per-block fallback, `providerCacheId`, and browser `fetch` (OpenAI-compatible with `timeoutMs`) & Web Worker (`local` WebGPU) translation client. |

### Browser / DOM / Worker Shell
| File | Responsibility |
|---|---|
| `index.html`, `style.css`, `app.js` | Reader chrome, `state.js`-driven lifecycle, bounded LRU `pageState` with active-page pinning, canvas & `pdfPage.cleanup()` release, `window.__pdfTranslatorDiag`, DOM overlay fitting (`fitText`, `upsertBlockEl`, `harmonizeOverlayTiers`), RTL DOM/popover/canvas layout (`dir="rtl"`), batched API page translation with `pageContext`, 2× Unicode canvas plates (`renderUnicodeBlockCanvas`), popover, batch, prioritized prefetch, outline, shortcuts. |
| `cache.js` | Self-healing IndexedDB (`pdf-translator-v2`: `translations`, `pages`, `docs`) and SHA-256 `hashKey`. |
| `ocr.js` | Node-importable prioritized/cancellable serial queue (`createOcrQueue`) and lazy PP-OCRv6 wrapper (`ocrCanvas`, CDN ESM). |
| `workers/translate.worker.js` | Serialized WebGPU `TranslateGemma-4B` (`q4`) inference worker with `TextStreamer` (CDN ESM). |

### Vendored Runtime, Deploy Config & Verification
| Path | Responsibility |
|---|---|
| `vendor/` | `pdf.js`, `pdf.worker.js` (`pdfjs-dist@6.5.438`), `pdf-lib.esm.min.js` (`pdf-lib@1.17.1`). |
| `_headers`, `wrangler.toml`, `.assetsignore` | Production CSP/caching headers, Cloudflare assets config, deploy exclusions. |
| `test/core.test.mjs`, `test/dst.test.mjs` | Fast pure-core unit tests and bounded DST (`node:test`). |
| `test/e2e.mjs` | 10-subtest headless Chromium/Brave E2E invariants under exact `_headers` CSP. |
| `eval/scoreboard.mjs`, `eval/corpus.mjs` | Deterministic 0–1000 Swarm Reward Scoreboard (incl. `hygiene.deploy-manifest-audit`) and synthetic evaluation corpus/helpers. |
| `eval/dst.mjs` | Seeded Deterministic Simulation Testing across 7 suites (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state`). |

## 3. Verification & Reward Function Commands

```bash
# Fast pure unit + bounded DST (~1-2 s, offline, no browser)
node --test test/core.test.mjs test/dst.test.mjs

# Full Node test suite (unit + bounded DST + E2E if Chromium/Brave is installed)
node --test

# Headless browser E2E under production _headers CSP (optional BROWSER=/path/to/bin)
node test/e2e.mjs

# Composite 0-1000 Swarm Reward Scoreboard (100% deterministic headline score)
node eval/scoreboard.mjs
node eval/scoreboard.mjs --json
node eval/scoreboard.mjs --write-baseline /tmp/baseline.json
node eval/scoreboard.mjs --compare /tmp/baseline.json

# Seeded Deterministic Simulation Testing (200 seeds/suite -> 1400 runs across 7 suites)
node eval/dst.mjs --seeds 200
node eval/dst.mjs --seed <S> --only <suite>   # layout|background|prompt|pool|export|ocr|state
node eval/dst.mjs --seeds 200 --json
```

## 4. Swarm-Native Engineering Protocol

1. **Transmute fuzzy goals into verifiable invariants first**: Before tuning heuristics (layout, typography, color contrast, prompt cleaning, export, concurrency, state), encode the target quality as a deterministic check in `eval/scoreboard.mjs` or a property invariant in `eval/dst.mjs`.
2. **Baseline → Edit → Monotonic Verify**: Record a baseline (`--write-baseline`) before editing. Every change must hold or improve `eval/scoreboard.mjs --compare` with zero regressions in `node --test test/core.test.mjs test/dst.test.mjs` and `node eval/dst.mjs --seeds 200`.
3. **Prefer seeded DST invariants over brittle single-case mocks**: Express mathematical properties (valid finite bounds, WCAG contrast >= 4.5:1, sanitizer idempotency, bounded concurrency, reloadable PDF geometry, immutable state guards) over randomized seeded inputs so fixes generalize instead of overfitting fixtures.
4. **Isolate file ownership per worker**: Assign disjoint files/modules to parallel workers (`layout.js`, `background.js`, `prompt.js`, `state.js`, `export.js`, `ocr.js`, `translator.js`, `app.js`); never edit the same file concurrently.
5. **Never game rewards or weaken guardrails**: Never weaken `_headers` CSP, relax valid DST invariants, reduce scoreboard difficulty, or delete failing cases to turn checks green. Fix the production bug and retain its failing seed as a permanent regression guard.
6. **Zero-variance evals**: Headline scoreboard numbers must be 100% deterministic across repeated runs; report wall-clock timing separately as diagnostic telemetry.

## 5. Current Gate & Next Frontier Targets

**Verified Baseline Gate (must never regress):**
- `node eval/scoreboard.mjs`: **1000 / 1000** (0 variance; `layout` 240/240, `color` 120/120, `prompt` 125/125, `concurrency` 160/160, `export` 155/155, `state` 115/115, `hygiene` 85/85 incl. on-disk `.assetsignore` `hygiene.deploy-manifest-audit`).
- `node eval/dst.mjs --seeds 200`: **1400 / 1400** passed (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state` each 200/200).
- `node --test test/core.test.mjs test/dst.test.mjs`: **25 / 25** pass.
- `node test/e2e.mjs`: **10 / 10** subtests pass in headless Brave under production `_headers` CSP (core reader/OCR, DOM zero-overlap/overflow/WCAG visual invariants, JP/AR/RU PNG plate PDF export, rename-invariant `computeDocId` cache reuse, sparse digital chapter page, full-page scan-with-stamp OCR routing, 30-page bounded-memory batch, real-world ugly PDF archetypes, Arabic RTL DOM layout & export, context-aware batched API translation + malformed-batch fallback).

**Next Frontier Targets (add new scoreboard/DST/E2E invariants first before editing):**
- **Optional subsetted Unicode vector fonts for non-Latin PDF export (`export.js:255-294`, `app.js:1283-1380`)**: Non-Latin/RTL blocks currently export cleanly as 2× offscreen canvas PNG Image XObjects; adding optional client-side subsetted TrueType embedding (within zero-build and strict `_headers` CSP limits) would make CJK/Arabic/Cyrillic/Greek PDFs selectable and resolution-independent.
- **Public-domain multi-book visual & OCR corpus benchmarking (`eval/corpus.mjs:1-922`, `test/e2e.mjs:1304-1579`)**: Expand beyond synthetic real-world archetypes to multi-page public-domain books and scans with mixed multi-column/table spreads, vertical CJK/marginalia, and dense equations to stress layout fidelity and DOM overlay density at book scale.
