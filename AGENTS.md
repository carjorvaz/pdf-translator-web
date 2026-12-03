# AGENTS.md — Repo Contract & Swarm Operating Manual

Deterministic, zero-backend, in-browser PDF translator (born-digital + 100% off-main-thread PP-OCRv6 / Heron scan) deployed as Cloudflare Workers Static Assets.

## 1. Non-Negotiable Architectural & Swarm-Ready Invariants

- **Zero backend**: All PDF rendering, OCR, layout detection, translation, IndexedDB caching, and PDF export run locally in the browser. User PDFs never leave the device.
- **Zero build step & zero npm dependencies**: Native browser ESM + Node.js ESM (`node:test`). Never introduce bundlers, transpilers, `package.json`, or `node_modules`.
- **Static assets only**: `wrangler.toml` deploys `[assets] directory = "."` with no Worker `main` script.
- **Vendored core + lazy export & pinned ML runtimes**: Core PDF libraries live in `vendor/` (minified `pdf.js`, `pdf.worker.js`, `pdf-lib.esm.min.js`), with `export.js` + `vendor/pdf-lib.esm.min.js` (`-617 KB raw / -227 KB gzip`) lazy-loaded on first Export via `import('./export.js')`. Heavy ML/shaping runtimes (`@huggingface/transformers@4.3.2`, `@paddleocr/paddleocr-js@0.4.2`, `onnxruntime-web@1.22.0`, `harfbuzzjs@1.6.4`) stay lazy-loaded from `https://cdn.jsdelivr.net`, with HuggingFace model weights pinned to immutable 40-char commit SHAs (`HERON_MODEL_REVISION`, `LOCAL_MODEL.revision`) and SHA-256 verified (`HERON_MODEL_SHA256`).
- **Strict `_headers` CSP compliance**: Never weaken `Content-Security-Policy` in `_headers` or add inline scripts/unwhitelisted external origins. `test/e2e.mjs` enforces the exact production `_headers` CSP.
- **`.assetsignore` hygiene**: Keep all non-runtime files/dirs (`AGENTS.md`, `eval/`, `test/`, `README.md`, `wrangler.toml`, `*.pdf`, `*.png`, repo/OS/editor metadata) excluded while shipping all **19/19** runtime assets (`index.html`, `style.css`, `*.js`, `workers/`, `vendor/`, `_headers`).
- **Zero code comments**: 100% of `//`, `/* */`, and `<!-- -->` comments are banned across all non-vendored source files (recursively directory-walked across runtime, `eval/` incl. `eval/dst/*.mjs` & `eval/dashboard.html`, and `test/` by stateful JS/CSS/HTML lexers incl. inline `<style>`/`<script>`; only line-1 `#!/usr/bin/env node` shebangs are permitted).
- **Ban agent-written unit tests**: Never add unit-test files anywhere in the repo (`test/` contains only `dst.test.mjs` and `e2e.mjs`). Encode regressions, properties, fault models, and differential oracles in `eval/dst/` (`eval/dst.mjs`), `eval/scoreboard.mjs`, `eval/quality.mjs`, or `test/e2e.mjs`.
- **No distraction folders or external CI**: `.skills/`, `docs/`, `.github/`, `.cursor/`, `.claude/`, and `plans/` are banned. Keep everything in this single monorepo and verify directly via the swarm.
- **TigerStyle discipline**: Enforce AST-verified explicit loop/recursion bounds, positive + negative-space fail-fast `invariant()` assertions (`err.isInvariant = true`, never masked by fallback catches), zero `localeCompare`, and explicit options with zero npm dependencies.

## 2. File Map & Module Boundaries

Keep **Pure Core** modules strictly free of top-level DOM/browser/network globals (`window`, `document`, `indexedDB`, `Worker`, `globalThis.window`, `self`) so evals and DST execute offline in Node in milliseconds.

### Pure Core (Node-importable)
| File | Responsibility |
|---|---|
| `layout.js` | Native-PDF-point extraction (`extractDigitalBlocks`, `detectFullPageImage`, `detectInvisibleOcrLayer`, `groupOcrItems`), single-pass Heron layout-guided clustering (`assignOcrLayoutRegions`, `Picture`/`Checkbox` drop + obstacle slack, `>=75%` full-page `Picture` filter, nested prose exemption, permutation-invariant sub-box suppression, `Formula`/`Code` preserve, per-`Table` isolation, hard `regionId` barrier), $O(N \log N)$ sweep-line gutter & row-sibling lookup, zero-alloc median scratch, tight tables, stateless regexes, zero `localeCompare`, shared `prompt.js` script helpers, arXiv math/code, vertical CJK (`resolveOverlayWritingMode`), spreads, dehyphenation, typography calibration (`computeSafeSlack`, `coordinateTierSizes`, `harmonizeBlockWeights`), and `resolveBoxOverlaps` post-conditions. |
| `background.js` | Perimeter-ring median/inlier color sampling (`sampleBlockColors`), tile-banded monomorphic zero-copy `preprocessForOcr` (returns input view when `applied: false`, packed `Uint32Array` aligned pixel pass + reciprocal illumination scaling), fast `640×640` `Float32`/`Uint8` 2-row-cached separable bilinear NCHW `preprocessForLayout` (pixel-indexed `Float32Array` row cache, inlined 3-channel vertical blends, 1:1 fast path & bounded scratch retention), planar gutter-shadow/bleed recovery, bidirectional `splitBg`, dark brushstroke & tall mid-tone cover recovery, neutral dark-stroke ink/weight (`sampleInkAndWeight`), WCAG contrast (`pickInk`, `contrastRatio`), and TigerStyle buffer/channel invariants. |
| `prompt.js` | Language catalog (`LANGUAGES`, `RTL_LANGS`, `hasNonAscii`, `hasRtlChars`, `hasCjkChars`, `isNonLatinLang`, `isRtlLang`, `isRtlText`), pinned `LOCAL_MODEL` (40-char commit SHA `LOCAL_MODEL.revision`), `API_PRESETS`, NFD glossary (`parseGlossary`, `lookupGlossaryExact`, `glossaryNoteFor`, `extractGlossaryCandidates`), prompts, batch protocol (`packTranslationBatches`, `buildBatchPrompt`, zero-shift `parseBatchOutput`), sanitizer (`cleanOutput`, `isRefusal`), `estimateMaxTokens`, and `aggregateShardProgress`. |
| `state.js` | Content-addressed FIPS 180-4 `sha256Hex`/`computeDocId`, `LAYOUT_CACHE_REV`, bounded LRU `createPageCache` (`peek()`, `entries()`, `setPinned()`), single authoritative unified state (`createUnifiedAppState`, `isUnifiedAppState`, `deriveReaderState`, `appTransition` across 52 `VALID_APP_EVENTS` incl. cancellable `EXPORT_START`/`EXPORT_PROGRESS`/`EXPORT_CANCEL`/`EXPORT_DONE`/`EXPORT_ERROR`/`EXPORT_CANCELLED`, `{ strict: true }`, `assertAppLifecycleInvariants`) + legacy `transition` compat, unified guards (`canLoadDoc`, `canStartBatch`, `canStartExport`, `canCancelExport`, `isExportActive`, `isExportCurrent`, `canCommitOutline`, `canCommitExtract`, `shouldAbortPageOp`, `shouldKeepWorkerOnCancel`, `canMutateConfig`, `activeCancelAction`), pure geometry & orchestration helpers (`computeDisplayWidth`, `wrapLinesToWidth`, `planVerticalCanvasColumns`, `deriveTransitionEffects`, `planNextAppAction`, `createOrchestrationReducer`), block overrides (`applyBlockOverride`, `applyOverridesToBlocks`, `sanitizeOverrides`), `modeCacheKey`, `hasVisibleTranslation`, session resume, NFD `searchDocumentPages`, and bounded `createTelemetryTracker`. |
| `truetype.js` | Zero-dependency pure-JS Type0/CIDFontType2 TrueType subsetter (`isSupportedTrueType`, `parseTrueType`, `isParsedTrueType`, `createMiniFontkit`, `needsComplexShaping`, `canUseVectorUnicodeFont`, single-parse `embedSubsetTrueType` with single-pass subset table writer, cached composite closure, branchless 4-byte checksums, raw `<= 2048 B` CMap fast path, `includeShapedGlyph`/`registerShapedGlyphs`), pure-JS UAX #9 BiDi (`splitBidiRuns`, `reorderBidiVisualRuns`, `resolveBaseDirection`), shared NSM/cluster helpers, `encodeActualTextHex`, and TigerStyle subset invariants. |
| `export.js` | Non-destructive `pdf-lib` vector in-place & spread export (`exportPdf` with zero-alloc `StreamBuf` ASCII/hex/4-decimal writer, shared `q/BT/rg/Tf` + relative `Td`, ISO 32000-1 `Tw` word-spaced justification, lazy StandardFonts, bounded metrics caches, `useObjectStreams: false`, direct XObject draws, fail-fast rethrow of `err.isInvariant`/`AbortError` without JPEG masking), bidirectional `splitBg`, `preserve`/`hidden` skip, 94% label safety, selectable TTF & HarfBuzz-shaped `TJ`/GPOS `Ts`/`/ActualText` vector Unicode, 2× PNG plates, `winAnsi`/`needsUnicodePlate`/`sanitizeUnicodeForPdf`, and JPEG fallback. (`downloadBytes` is the sole DOM helper.) |
| `translator.js` | Bounded fail-fast `AbortSignal` `runConcurrentPool`, single-pool concurrent `translateBatch` (no nested `concurrency²` explosion, 0-ms glossary fast-path, `preserve`/`hidden` skip, selective per-block fallback), HTTP 429/5xx retry + `Retry-After` (delta & HTTP-date) with injectable `clock`/`fetchImpl`, strict API response schema validation, `providerCacheId`, warm/cold `cancelActive({ keepWorker })`, and WebGPU worker client. |

### Browser / DOM / Worker Shell
| File | Responsibility |
|---|---|
| `index.html`, `style.css`, `app.js` | Dark reader chrome, single authoritative unified `appLifecycle` (`createUnifiedAppState` + `deriveReaderState`, zero shadow globals), lazy memoized `import('./export.js')` (`-617 KB raw / -227 KB gzip` cold-start cut, `'export.load'` telemetry + `exportModuleLoads`, loaded in parallel with `doc.getData()` on first Export), cancellable PDF export (`activeExportCtrl` + `EXPORT_START`..`EXPORT_CANCELLED` via `#btnCancelActive`/`#btnExport`/`Escape`), Canvas-estimated `fitText()` (`wrapLinesToWidth`/`planVerticalCanvasColumns`, `<= 2` DOM layout checks tracked via `fitTextCalls`/`fitTextDomChecks`), single-copy PDF loading (zero `.slice()`, on-demand `doc.getData()` on export), pinned `LOCAL_MODEL.revision` weight-cache check, `v8` layout cache, parallel `Promise.all` PP-OCRv6 + Heron reusing single `getImageData` RGBA buffer, cached `glossaryHash` + batched IDB reads/writes, bounded-concurrency `runSuggestGlossary`, HarfBuzz WASM `try/finally` `buf.destroy()` + handle disposal, rAF-throttled `resize`, modal-close `searchIndexMap` cleanup, URL validation, TigerStyle `invariant()` guards, and `window.__pdfTranslatorDiag` (`getLifecycle`, `getReaderState`, `getState`, `getMetrics`, `resetMetrics`, `layoutDetector`, `complexShaper`, `exportHook`). |
| `cache.js` | Self-healing IndexedDB (`pdf-translator-v2`: `translations`, `pages`, `docs`) via injectable `createCacheStore({ indexedDB, clock, maxScan, onError })`, `hashKeySync` (via `state.js` `sha256Hex`), single-transaction `getTranslationsBatch`/`putTranslationsBatch`, bounded `openCursor` scans, and explicit `QuotaExceededError` surfacing. |
| `ocr.js` | Node-importable decoupled `defaultOcrQueue` + `defaultLayoutQueue`, pinned `HERON_MODEL_REVISION`/`HERON_MODEL_BASE_URL`/`HERON_MODEL_SHA256`/`HERON_MODEL_SIZES`, `verifySha256Bytes` (WebCrypto + pure-JS `sha256Hex` fallback, `INTEGRITY_MISMATCH` throw + CacheStorage eviction), single-buffer pre-allocated streaming fetch backing `createCachedOcrFetch`/`createCachedLayoutFetch` (`paddleocr-cache-v1`/`layout-model-cache-v1`), deduplicated managed worker clients (`createOcrWorkerClient`/`createLayoutWorkerClient`, `pingOcrWorker`/`pingLayoutWorker`, pre-ready RGBA backup, `AbortError` isolation, `err.code` propagation), `hasCachedLayoutModels` (rejecting stale `/resolve/main`), `createHeronEngineController`, and PP-OCRv6 + Docling Heron ONNX decoding (`decodeHeronDetections`, `decodeHeronPostprocessedDetections`). |
| `workers/ocr.worker.js`, `workers/layout.worker.js`, `workers/translate.worker.js` | Dedicated ES module workers (`createOcrWorkerHandler`, `createLayoutWorkerHandler`, `createTranslateWorkerHandler`) achieving **100% off-main-thread ML** (`@paddleocr/paddleocr-js@0.4.2`, `onnxruntime-web@1.22.0` WASM default + WebGPU fallback, `@huggingface/transformers@4.3.2` TranslateGemma-4B q4 pinned via `DEFAULT_LOCAL_MODEL_REVISION`/`resolveLocalModelRevision`/`isFileCached`), malformed-message guards, `err.isInvariant = true`, `err.code` forwarding, bounded `cancelledIds` (`2048`), and rejection-safe serial queues (`queue.then(fn, fn)`). |

### Vendored Runtime, Deploy Config & Verification
| Path | Responsibility |
|---|---|
| `vendor/` | Minified official ESM `pdf.js` (`474 KB`) + `pdf.worker.js` (`1.27 MB`) (`pdfjs-dist@6.5.438`, `-44.4%` raw), `pdf-lib.esm.min.js` (`pdf-lib@1.17.1`). |
| `_headers`, `wrangler.toml`, `.assetsignore` | Production CSP/caching headers, Cloudflare static assets config, deploy exclusions. |
| `test/dst.test.mjs` | Thin `node:test` wrapper over `eval/dst.mjs` bounded DST slices, `RETAINED_SEEDS`, `shrinkTrace`, and determinism checks (zero unit tests). |
| `test/e2e.mjs` | Headless Chromium/Brave E2E invariants under exact `_headers` CSP incl. real `workers/translate.worker.js`, cancellable export, live CDP lazy-export network audit (0 `export.js`/`vendor/pdf-lib.esm.min.js` requests prior to Export + memoized lazy load), and browser observability/reflow budgets (`fitTextDomChecks / fitTextCalls <= 2.0`, `idbQuotaErrors === 0`, HarfBuzz cleanup, `< 15000ms` stage ceilings); cleanly skips under `node --test` when no browser is installed. |
| `eval/scoreboard.mjs`, `eval/corpus.mjs` | Deterministic 0–1000 Swarm Reward Scoreboard (non-bypassable `--compare`, immutable model-pinning + AST TigerStyle, pure-core isolation, and recursive `eval/`/`.html` zero-comment gates, `--bench`/`--history`/`--max-perf-regression` per-workload speedup telemetry) and shared synthetic corpus (incl. canonical `buildSyntheticTtf`). |
| `eval/dst.mjs`, `eval/dst/*.mjs` | Modular seeded multi-core DST & autonomous bug hunter: `eval/dst.mjs` facade/CLI/`worker_threads` runner + `eval/dst/shared.mjs` + **8 per-suite modules** (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state`, `cache`) with unified orchestration & geometry fuzzing, separable bilinear differential oracle, SHA-256 integrity/eviction fuzzing, real worker script fuzzing, IDB & HTTP fault injection, counterexample shrinking, `RETAINED_SEEDS`, and branch/fault coverage telemetry. |
| `eval/quality.mjs` | Un-saturated 6-archetype real-PDF quality eval (`runQualityEval`, `compareQualityReports`, `ARCHETYPE_RUNNERS`) exercising digital arXiv, shadowed OCR scan, dense financial table, RTL Arabic/Hebrew + TTF, vertical CJK, and bilingual spread round-tripped via `vendor/pdf.js` (`0–1000` continuous composite + `readingOrderKendallTau`, `textRecallF1`, `overlapFreeRate`, `tableStructureF1`, `wcagContrastMargin`, `exportCompactness`, `--history` JSONL & `--write-baseline`/`--compare`). |
| `eval/dashboard.html` | Zero-dependency, single-file Paradigm §6 dark-mode interactive SVG loss-curve hillclimbing dashboard consuming combined `scoreboard.mjs --bench --history` & `quality.mjs --history` JSONL logs (`?src=`, file picker/drag-drop, and built-in sample trajectory). |

## 3. Verification & Autonomous Bug-Hunting Commands

```bash
# Fast bounded DST + retained-seed gate via node:test (~1-2 s, offline, no browser)
node --test test/dst.test.mjs

# Full Node test suite (bounded DST + E2E if Chromium/Brave is installed; cleanly skips E2E otherwise)
node --test

# Headless browser E2E under exact _headers CSP (optional BROWSER=/path/to/bin)
node test/e2e.mjs

# Deterministic 0-1000 Swarm Reward Scoreboard (0 variance headline + non-bypassable --compare)
node eval/scoreboard.mjs
node eval/scoreboard.mjs --json
node eval/scoreboard.mjs --write-baseline /tmp/baseline.json
node eval/scoreboard.mjs --compare /tmp/baseline.json
node eval/scoreboard.mjs --bench --history /tmp/history.jsonl

# Un-saturated 6-archetype real-PDF quality eval (0-1000 continuous metrics + Paradigm §6 JSONL)
node eval/quality.mjs
node eval/quality.mjs --json
node eval/quality.mjs --write-baseline /tmp/quality-baseline.json
node eval/quality.mjs --compare /tmp/quality-baseline.json
node eval/quality.mjs --history /tmp/history.jsonl
# Visualize combined scoreboard + quality trajectories: open eval/dashboard.html (or ?src=history.jsonl)

# Seeded Deterministic Simulation Testing (8 suites: layout|background|prompt|pool|export|ocr|state|cache)
node eval/dst.mjs --seeds 200
node eval/dst.mjs --seed <S> --only <suite>
node eval/dst.mjs --seeds 200 --json

# Autonomous multi-core DST bug hunting (time-bounded or seed-range, shrink & halt on first failure)
node eval/dst.mjs --duration 60 --workers 4 --until-fail
node eval/dst.mjs --start-seed 10000 --seeds 1000 --workers 4 --until-fail
```

## 4. Swarm Riding & Paradigm Directives

Aligned with Paradigm's *Effective Swarm Riding for Engineers* (`paradigm.xyz/writing/swarms`):

1. **Be unreasonably ambitious**: Rewrite slow or risky dependencies in pure core (as with `truetype.js`) and chase order-of-magnitude efficiency and safety frontiers instead of layering patches on fragile abstractions.
2. **Do the simple thing**: Optimize the codebase and verification environment, then get out of the way. Never build planning frameworks, orchestration wrappers, memory/compaction scaffolding, `.skills/`, or cross-review bureaucracy.
3. **Say the right words**: Frame swarm tasks as sharp hillclimbing, differential, or structural directives:
   - *"Make this 10× faster — measure and redesign for optimal IO, Mem, and CPU utilization."*
   - *"Differentially test X against a reference oracle and close all gaps."*
   - *"Using TigerStyle, reimplement X with explicit bounds and positive + negative-space fail-fast invariants."*
   - *"Find implicit state machines, sequential async calls, and shared mutable state; encode valid transitions strictly and parallelize independent work."*
   - *"Add E2E observability by component and measure bottlenecks (`__pdfTranslatorDiag.getMetrics()`, `--bench`, `--history`)."*
4. **DST-first bug hunting & shrinking**: Express invariants, fault injection (clocks, IDB, HTTP, real workers), and differential oracles in `eval/dst.mjs` before editing. Hunt across thousands of seeds with `--workers` + `--until-fail`, inspect shrunk counterexamples, and preserve every failing seed permanently in `RETAINED_SEEDS`.
5. **Baseline → Edit → Monotonic Verify**: Record `--write-baseline` before editing. `--compare` rejects any per-check regression or deleted check. Keep headline scoreboard scores 100% zero-variance; track latency/RSS/bytes via `--bench`/`--history`.
6. **Isolate ownership & never game guardrails**: Assign disjoint files to parallel workers; never weaken `_headers` CSP, relax DST invariants, reduce scoreboard difficulty, delete retained seeds, or mask `err.isInvariant` failures.

## 5. Shipped Gate & Capabilities

- **Verification gate (must never regress)**: `eval/scoreboard.mjs` deterministic score + non-bypassable `--compare` (incl. immutable model-pinning, AST TigerStyle guards, full pure-core isolation, recursive `eval/`/`.html` directory-walk zero-comment check, 19/19 deploy manifest audit, and `--bench --compare` / `--max-perf-regression` perf telemetry); `eval/quality.mjs` 6-archetype un-saturated quality eval (`--compare` / `--history`) + `eval/dashboard.html` loss-curve UI; modular `eval/dst.mjs` (`eval/dst/*.mjs`) `--seeds 200` across all **8 suites** (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state`, `cache`) + `RETAINED_SEEDS` + coverage telemetry; `node --test test/dst.test.mjs`; and `node test/e2e.mjs` under exact `_headers` CSP (incl. live CDP lazy-export proof & browser reflow/perf budgets).
- **Capabilities**: Born-digital + 100% off-main-thread ML (`workers/ocr.worker.js`, `workers/layout.worker.js`, `workers/translate.worker.js`); immutable commit-SHA + SHA-256 verified model caching, minified `pdfjs-dist@6.5.438` (`-44.4%`), and lazy `import('./export.js')` (`-617 KB raw / -227 KB gzip` cold-start cut); fast `640×640` float32 Heron + packed `Uint32Array` OCR preprocessing in parallel with single-buffer streaming & zero redundant RGBA readbacks; unified single-source `appLifecycle` + cancellable PDF export (`#btnCancelActive`/`#btnExport`/`Escape`); Canvas-estimated `<= 2`-reflow `fitText()` & single-copy PDF RAM; WCAG contrast/brushstroke/gutter color recovery; arXiv math/code preservation; vertical CJK & spreads; NFD glossary + bounded-concurrency auto-miner; single-transaction batched IDB cache + session resume + `⌘/Ctrl+F` search; zero-alloc `StreamBuf` vector PDF export with pure-JS Type0 TTF subsetting + leak-free HarfBuzz/WASM complex-script shaping; and per-component E2E telemetry via `window.__pdfTranslatorDiag.getMetrics()`.
