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
| `layout.js` | Native-PDF-point extraction (`extractDigitalBlocks`, `detectFullPageImage`, `detectInvisibleOcrLayer`, `groupOcrItems`), LaTeX super/subscripts/`\surd` attachment, tight `1.10–1.25×` `booktabs` & OCR tables, deferred 1-letter/short-token OCR noise drop & column-channel/crossing-line justified OCR joining, narrow-justified/multi-choice/generous-leading/tightly-leaded OCR clustering & 18 pt OCR edge scanner-URL guards, typesetting-proof narrow-column zero-gap paragraph & semicolon-bullet splitting (`shouldBreakZeroGapParagraph`, `estimatePeerColumnRight`, abbreviation/wrapped-line anti-split guards), wide dark brushstroke callout clustering, HN Stage 3 `resolveBoxOverlaps` & dropped `O(1)`/`obstacleY` slack obstacles, arXiv math/code (LaTeX Type1 `parseFontHints`, `classifyTechnicalLine`, `classifyTechnicalBlock`), 4-encoding vertical CJK (`isCjkVerticalText`, `resolveOverlayWritingMode`), marginalia, two-up spreads, footnote/drop-cap, ±2°–5° skewed OCR, dehyphenation, `inferAlign` center floor, typography calibration (`measureTypography`, tight born-digital & table-isolated `harmonizeTiers`, `computeSafeSlack`, `coordinateTierSizes`, `harmonizeBlockWeights`). |
| `background.js` | Perimeter-ring median/inlier sampling (`sampleBlockColors`), HN Stage 0 adaptive scan `preprocessForOcr`, planar book-gutter shadow & bleed-through recovery (preserving photo-gradient fallback), bidirectional `splitBg` (`textRegion: 'top' | 'bottom'`, 1–2 px AA seam tolerance), dark brushstroke & tall mid-tone colored cover interior-bg recovery, neutral dark-stroke ink/weight estimation (`sampleInkAndWeight`), WCAG contrast (`relLuminance`, `contrastRatio`, `pickInk`, `rgbCss`). |
| `prompt.js` | Language catalog (`LANGUAGES`, `isNonLatinLang`, `isRtlLang`, `isRtlText`), `API_PRESETS`, NFD glossary (`parseGlossary`, `lookupGlossaryExact`, `glossaryNoteFor`, `extractGlossaryCandidates` with OCR typo/quiz noise filters), prompts (`buildSystemPrompt`, `buildTranslateGemmaMessages`), batch protocol (`packTranslationBatches`, `buildBatchPrompt`, zero-shift `parseBatchOutput`), sanitizer (`cleanOutput`, `isRefusal`), `estimateMaxTokens`, `aggregateShardProgress`. |
| `state.js` | Content-addressed sync FIPS 180-4 SHA-256 `computeDocId`, bounded LRU page cache (`createPageCache`), pure immutable reader state machine (`createReaderState`, `transition`), guards (`canLoadDoc`, `canStartBatch`, `canStartExport`, `isNavCurrent`), immutable per-block overrides (`createBlockOverrides`, `overrideKey`, `applyBlockOverride`, `applyOverridesToBlocks`, `countOverrides`), per-document reading session resume helpers (`ALLOWED_ZOOM_MODES`, `resolveInitialPage`, `resolveInitialView`), and NFD accent-insensitive local document search (`searchDocumentPages`). |
| `truetype.js` | Zero-dependency pure-JS Type0/CIDFontType2 TrueType subsetter (`isSupportedTrueType`, `parseTrueType`, `createMiniFontkit`, `needsComplexShaping`, `canUseVectorUnicodeFont`, `embedSubsetTrueType`) for selectable non-Latin vector PDF export. |
| `export.js` | Non-destructive `pdf-lib` vector in-place & spread export (`exportPdf`), bidirectional `splitBg` (`textRegion: 'top' | 'bottom'`) covers & active-band text placement, `preserve`/`hidden` non-destructive skip (keeping `computeSafeSlack` obstacles), 94% label font-substitution safety & `2.0 pt` floor, `pdf.js` roundtrip parity, vertical routing, WinAnsi sanitization (`winAnsi`), selectable vector Unicode via `customFontBytes`, Unicode plate detection (`needsUnicodePlate`) & 2× `renderUnicodeBlock` PNG XObjects for complex scripts/fallback, JPEG catch fallback. (`downloadBytes` is the sole DOM helper.) |
| `translator.js` | Pure bounded fail-fast `AbortSignal` worker pool (`runConcurrentPool`), concurrent `translateBatch` with 0-ms glossary fast-path, `preserve: true`/`hidden: true` 0-token/0-fetch skip & selective per-block fallback, `providerCacheId`, and browser `fetch` (OpenAI-compatible with `timeoutMs`) & Web Worker (`local` WebGPU) translation client. |

### Browser / DOM / Worker Shell
| File | Responsibility |
|---|---|
| `index.html`, `style.css`, `app.js` | Reader chrome (`color-scheme: dark`, custom inline-SVG `<select>` & dark checkboxes, uniform `30px` topbar with contained `.seg-group` pager/zoom controls & `#btnSearch`, unified bottom-right `#activityBar`/`#viewerMeta` HUD with zero duplicate status/activity text), `state.js`-driven lifecycle, `fontExtraProperties` + `v8` layout cache, per-document reading session resume (`lastPage`/`zoomMode`/`sideBySide`, `?page=N` override), floating frosted-glass `#searchModal` (`Cmd/Ctrl+F`, safe DOM `<mark>` snippets across cached translated & original pages, `.blk.search-hit` pulse highlight), bounded LRU `pageState` with active-page pinning, canvas & `pdfPage.cleanup()` release, `window.__pdfTranslatorDiag`, OCR-only `preprocessForOcr` canvas, `#chkPreserveTech`, `.blk.vertical-rl`, `#exportFontFile` local `.ttf` loader, honest cached-vs-downloading local model copy, 2-shard `hasCachedLocalWeights` + storage-quota warning, warm-worker Cancel (`{ keepWorker: isLocalWorkerReady() }`), DOM overlay fitting (`fitText` floor+step-down wrap-cliff guard, bidirectional `splitBg` padding/sizing in `upsertBlockEl` & `renderUnicodeBlockCanvas`, `harmonizeOverlayTiers`), RTL layout (`dir="rtl"`), batched API page translation with `pageContext`, 2× Unicode canvas plates, compact single-translation popover inline edit/hide (`#popEditTr`/`#btnPopSaveEdit`/`#btnPopHide`/`#btnShowHidden`, `⌘/Ctrl+Enter` save, click-outside dismiss), `>30p` `getAllPageBlocks` auto-glossary miner (`#btnSuggestGlossary`/`#glossarySuggestions`), batch, prefetch, wrapped outline, shortcuts. |
| `cache.js` | Self-healing IndexedDB (`pdf-translator-v2`: `translations`, `pages`, `docs`) and SHA-256 `hashKey`. |
| `ocr.js` | Node-importable prioritized/cancellable serial queue (`createOcrQueue`), `sanitizeOcrPredictParams`, persistent `paddleocr-cache-v1` `createCachedOcrFetch` + `shouldReuseOcrEngine` + `hasCachedOcrModels`, and lazy PP-OCRv6 wrapper (`ocrCanvas`, CDN ESM). |
| `workers/translate.worker.js` | Serialized WebGPU `TranslateGemma-4B` (`q4`) inference worker with `transformers-cache` `fromCache` tagging and `TextStreamer` (CDN ESM). |

### Vendored Runtime, Deploy Config & Verification
| Path | Responsibility |
|---|---|
| `vendor/` | `pdf.js`, `pdf.worker.js` (`pdfjs-dist@6.5.438`), `pdf-lib.esm.min.js` (`pdf-lib@1.17.1`). |
| `_headers`, `wrangler.toml`, `.assetsignore` | Production CSP/caching headers, Cloudflare assets config, deploy exclusions. |
| `test/core.test.mjs`, `test/dst.test.mjs` | Fast pure-core unit tests and bounded DST (`node:test`). |
| `test/e2e.mjs` | 20-subtest headless Chromium/Brave E2E invariants under exact `_headers` CSP. |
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
4. **Isolate file ownership per worker**: Assign disjoint files/modules to parallel workers (`layout.js`, `background.js`, `prompt.js`, `state.js`, `truetype.js`, `export.js`, `ocr.js`, `translator.js`, `app.js`); never edit the same file concurrently.
5. **Never game rewards or weaken guardrails**: Never weaken `_headers` CSP, relax valid DST invariants, reduce scoreboard difficulty, or delete failing cases to turn checks green. Fix the production bug and retain its failing seed as a permanent regression guard.
6. **Zero-variance evals**: Headline scoreboard numbers must be 100% deterministic across repeated runs; report wall-clock timing separately as diagnostic telemetry.

## 5. Current Gate & Next Frontier Targets

**Verified Baseline Gate (must never regress):**
- `node eval/scoreboard.mjs`: **1000 / 1000** (0 variance; `layout` 246/246, `color` 120/120, `prompt` 115/115, `concurrency` 137/137, `export` 195/195, `state` 102/102, `hygiene` 85/85 incl. 17/17 runtime assets with `truetype.js` and on-disk `.assetsignore` `hygiene.deploy-manifest-audit`).
- `node eval/dst.mjs --seeds 200`: **1400 / 1400** passed (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state` each 200/200).
- `node --test test/core.test.mjs test/dst.test.mjs`: **34 / 34** pass (`core` 20/20, `dst` 14/14).
- `node test/e2e.mjs`: **20 / 20** subtests pass in headless Brave under production `_headers` CSP (Phase 1–7 core reader/OCR/Subtest 2b persistent `paddleocr-cache-v1` zero-redownload reload & lang-switch reuse/visual/plate/cache/sparse/scan/30p-batch/ugly-archetypes/RTL/batched-API/real-book/arXiv/vertical-CJK/spread/vector-TTF/exported-PDF roundtrip/inline edit-hide/auto-glossary + Subtest 22 real-doc arXiv LaTeX + exported-book label safety + `>30p` glossary regressions + Subtest 23 UI/UX visual ergonomics invariants: custom inline-SVG selects, dark `color-scheme`, uniform `30px` topbar with `#btnSearch`, `.seg-group` strict child containment & balanced centering, unified bottom-right `#activityBar`/`#viewerMeta` HUD with `#btnShowHidden` coexistence, zero jump & zero duplicate status, compact popover, zero drawer overflow, wrapped outline + Subtest 24 per-doc reading session resume & accent-insensitive `Cmd/Ctrl+F` local search across cached pages).
- Real-book local audit & Phase 10 56-page audit (hard pages across scanned/OCR French books, read-only outside repo): **0 overlaps**, 0 DOM overflows, 0 CSP errors, 0 false mid-paragraph splits; verified `scanpapyrus=0`, `aa-orig p.8` 25→10 blocks, `fem-clean p.1` teal cover, `fem-clean p.45` unified dark prose (`10→9`), `fem-clean p.146` `rOv=0`, `aa-clean`/`aa-orig p.441` exact **11-block 1-to-1 parity** (all 5 narrow-column `DESCRIPTIF` paragraphs + 2 semicolon bullets cleanly separated, justified 1-letter `"Suspendez-vous à la barre."` intact with 0 uncovered `"à"` & 0 orphan `"la"`), and `aa-clean p.436–455` 20/20 Exercise headers `splitBg.textRegion='top'` flush inside gray banner with zero overhang.

**Next Frontier Targets (add new scoreboard/DST/E2E invariants first before editing):**
- **Opt-in Docling Heron ONNX Deep Scan Layout toggle (`ocr.js:367-413`, `background.js:648-803`, `layout.js:2962-3281`)**: Add a lazy-loaded RT-DETR v2 ONNX layout detector behind an opt-in toggle for ultra-complex magazine/multi-figure scans where heuristic clustering + `preprocessForOcr` is insufficient (strict zero-build & `_headers` CSP compliance).
- **Optional HarfBuzz/WASM complex-script shaping for vector PDF export (`truetype.js:172-176`, `export.js:444-455`, `app.js:1809-1923`)**: Arabic/Hebrew/Indic blocks currently route via `needsComplexShaping` to 2× offscreen canvas PNG Image XObjects; adding optional client-side complex-script shaping would extend selectable vector PDF export beyond CJK/Cyrillic/Greek.
