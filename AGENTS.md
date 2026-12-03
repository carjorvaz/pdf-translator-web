# AGENTS.md — Repo Contract & Swarm Operating Manual

Deterministic, zero-backend, in-browser PDF translator (born-digital + 100% off-main-thread PP-OCRv6 / Heron scan) deployed as Cloudflare Workers Static Assets.

## 1. Non-Negotiable Architectural & Swarm-Ready Invariants

- **Zero backend**: All PDF rendering, OCR, layout detection, translation, IndexedDB caching, and PDF export run locally in the browser. User PDFs never leave the device.
- **Zero build step & zero npm dependencies**: Native browser ESM + Node.js ESM (`node:test`). Never introduce bundlers, transpilers, `package.json`, or `node_modules`.
- **Static assets only**: `wrangler.toml` deploys `[assets] directory = "."` with no Worker `main` script.
- **Vendored core + lazy pinned ML runtimes**: Core PDF libraries live in `vendor/` (`pdf.js`, `pdf.worker.js`, `pdf-lib.esm.min.js`). Heavy ML/shaping runtimes (`@huggingface/transformers@4.3.2`, `@paddleocr/paddleocr-js@0.4.2`, `onnxruntime-web@1.22.0`, `harfbuzzjs@1.6.4`) stay lazy-loaded from `https://cdn.jsdelivr.net` only when needed.
- **Strict `_headers` CSP compliance**: Never weaken `Content-Security-Policy` in `_headers` or add inline scripts/unwhitelisted external origins. `test/e2e.mjs` enforces the exact production `_headers` CSP.
- **`.assetsignore` hygiene**: Keep all non-runtime files/dirs (`AGENTS.md`, `eval/`, `test/`, `README.md`, `wrangler.toml`, `*.pdf`, `*.png`, repo/OS/editor metadata) excluded while shipping all **19/19** runtime assets (`index.html`, `style.css`, `*.js`, `workers/`, `vendor/`, `_headers`).
- **Zero code comments**: 100% of `//`, `/* */`, and `<!-- -->` comments are banned across all non-vendored source files (directory-walked by stateful JS/CSS/HTML lexers incl. inline `<style>`/`<script>`; only line-1 `#!/usr/bin/env node` shebangs are permitted).
- **Ban agent-written unit tests**: Never add unit-test files anywhere in the repo (`test/` contains only `dst.test.mjs` and `e2e.mjs`). Encode regressions, properties, fault models, and differential oracles in `eval/dst.mjs`, `eval/scoreboard.mjs`, or `test/e2e.mjs`.
- **No distraction folders or external CI**: `.skills/`, `docs/`, `.github/`, `.cursor/`, `.claude/`, and `plans/` are banned. Keep everything in this single monorepo and verify directly via the swarm.
- **TigerStyle discipline**: Enforce AST-verified explicit loop/recursion bounds, positive + negative-space fail-fast `invariant()` assertions (`err.isInvariant = true`, never masked by fallback catches), zero `localeCompare`, and explicit options with zero npm dependencies.

## 2. File Map & Module Boundaries

Keep **Pure Core** modules strictly free of top-level DOM/browser/network globals (`window`, `document`, `indexedDB`, `Worker`, `globalThis.window`, `self`) so evals and DST execute offline in Node in milliseconds.

### Pure Core (Node-importable)
| File | Responsibility |
|---|---|
| `layout.js` | Native-PDF-point extraction (`extractDigitalBlocks`, `detectFullPageImage`, `detectInvisibleOcrLayer`, `groupOcrItems`), single-pass Heron layout-guided clustering (`assignOcrLayoutRegions`, `Picture`/`Checkbox` drop + obstacle slack, `>=75%` full-page `Picture` filter, nested prose exemption, permutation-invariant nested prose sub-box suppression, `Formula`/`Code` preserve, per-`Table` isolation, hard `regionId` barrier), O(N) line-attachment & tight tables (`detectTableBands` safe guards), stateless regexes (no `/g` `.test()`), zero `localeCompare`, narrow-column zero-gap paragraph/bullet splitting, arXiv math/code, vertical CJK, spreads, dehyphenation, typography calibration (`computeSafeSlack`, `coordinateTierSizes`, `harmonizeBlockWeights`), and `resolveBoxOverlaps` post-condition invariants. |
| `background.js` | Perimeter-ring median/inlier color sampling (`sampleBlockColors`), zero-copy `preprocessForOcr` (returns input view directly when `applied: false`), bilinear NCHW `Float32`/`Uint8` `preprocessForLayout`, planar gutter-shadow/bleed recovery, bidirectional `splitBg`, dark brushstroke & tall mid-tone cover recovery, neutral dark-stroke ink/weight (`sampleInkAndWeight`), WCAG contrast (`pickInk`, `contrastRatio`), and TigerStyle buffer/channel invariants. |
| `prompt.js` | Language catalog (`LANGUAGES`, RTL/non-Latin helpers), `API_PRESETS`, NFD glossary (`parseGlossary`, `lookupGlossaryExact`, `glossaryNoteFor`, `extractGlossaryCandidates`), prompts, batch protocol (`packTranslationBatches`, `buildBatchPrompt`, zero-shift `parseBatchOutput`), sanitizer (`cleanOutput`, `isRefusal`), `estimateMaxTokens`, `aggregateShardProgress` with TigerStyle bounds & invariants. |
| `state.js` | Content-addressed FIPS 180-4 `sha256Hex`/`computeDocId`, `LAYOUT_CACHE_REV`, bounded LRU `createPageCache` (`peek()`, `entries()`, `setPinned()`), strict immutable `transition` & `appTransition` (`VALID_READER_EVENTS`, `VALID_APP_EVENTS`, `{ strict: true }`, `assertAppLifecycleInvariants`), 6 lifecycle guards, `createBlockOverrides`/`applyBlockOverride`/`applyOverridesToBlocks` & `sanitizeOverrides`, `modeCacheKey`, `hasVisibleTranslation`, session resume, NFD `searchDocumentPages`, and bounded `createTelemetryTracker`. |
| `truetype.js` | Zero-dependency pure-JS Type0/CIDFontType2 TrueType subsetter (`isSupportedTrueType`, `parseTrueType` with `O(1)` `asciiGid`/bounded `nonAsciiGid` cache, `createMiniFontkit`, `needsComplexShaping`, `canUseVectorUnicodeFont`, single-parse `embedSubsetTrueType`, raw `<= 2048 B` CMap fast path, shaped glyph registration), pure-JS UAX #9 BiDi + bracket mirroring, `encodeActualTextHex`, and TigerStyle subset invariants. |
| `export.js` | Non-destructive `pdf-lib` vector in-place & spread export (`exportPdf` with lazy StandardFonts, bounded unit-width/wrap caches, `useObjectStreams: false`, `patchRawGStateStreams`, direct XObject `drawObject`, fail-fast rethrow of `err.isInvariant` without silent JPEG masking), bidirectional `splitBg`, `preserve`/`hidden` skip, 94% label safety, selectable TTF & HarfBuzz-shaped `TJ`/GPOS `Ts`/`/ActualText` vector Unicode, 2× PNG plates, WinAnsi sanitizer, and JPEG fallback. (`downloadBytes` is the sole DOM helper.) |
| `translator.js` | Bounded fail-fast `AbortSignal` `runConcurrentPool`, single-pool concurrent `translateBatch` (no nested `concurrency²` explosion, 0-ms glossary fast-path, `preserve`/`hidden` skip, selective per-block fallback), HTTP 429/5xx retry + `Retry-After` (delta & HTTP-date) with injectable `clock`/`fetchImpl`, strict API response schema validation, `providerCacheId`, warm/cold `cancelActive({ keepWorker })`, and WebGPU worker client. |

### Browser / DOM / Worker Shell
| File | Responsibility |
|---|---|
| `index.html`, `style.css`, `app.js` | Dark reader chrome, strict `state.js` `reader` + `appLifecycle` (synchronized `cancelPageOp` `navSeq`), `v8` layout cache, parallel `Promise.all` PP-OCRv6 + Heron execution reusing single `getImageData` RGBA pixels (zero redundant 10 MB readbacks), cached `glossaryHash` + single-transaction batched IDB reads/writes, bounded-concurrency `runSuggestGlossary`, HarfBuzz WASM `try/finally` `buf.destroy()` + explicit handle disposal (`harfbuzzDestroyedBuffers`, `harfbuzzActiveFonts`), `renderUnicodeBlockCanvas` `spec.maxH` slack, non-mutating `pageState.peek()`, rAF-throttled `resize`, modal-close `searchIndexMap` cleanup, URL query validation, TigerStyle `invariant()` guards, and E2E component telemetry (`window.__pdfTranslatorDiag.getMetrics()`/`resetMetrics()`). |
| `cache.js` | Self-healing IndexedDB (`pdf-translator-v2`: `translations`, `pages`, `docs`) via injectable `createCacheStore({ indexedDB, clock, maxScan, onError })`, `hashKeySync` (via `state.js` `sha256Hex`), single-transaction `getTranslationsBatch`/`putTranslationsBatch`, bounded `openCursor` scans, and explicit `QuotaExceededError` surfacing. |
| `ocr.js` | Node-importable decoupled `defaultOcrQueue` + `defaultLayoutQueue`, shared `createCachedModelFetch` (backing `createCachedOcrFetch`/`createCachedLayoutFetch` for `paddleocr-cache-v1`/`layout-model-cache-v1`), `createOcrWorkerClient`/`createLayoutWorkerClient` (pre-ready fallback RGBA backup clone, `AbortError` cancel isolation, `pingLayoutWorker` custom ctor/URL, zero `localeCompare`), shared `createHeronEngineController`, and PP-OCRv6 + Docling Heron ONNX decoding (`decodeHeronDetections`, `decodeHeronPostprocessedDetections` with `BigInt64Array` labels, `[w, h]` `orig_target_sizes`, cross-class NMS). |
| `workers/ocr.worker.js`, `workers/layout.worker.js`, `workers/translate.worker.js` | Dedicated ES module workers (`createOcrWorkerHandler`, `createLayoutWorkerHandler`, `createTranslateWorkerHandler`) achieving **100% off-main-thread ML** (`@paddleocr/paddleocr-js@0.4.2`, `onnxruntime-web@1.22.0` WASM default + WebGPU fallback, `@huggingface/transformers@4.3.2` TranslateGemma-4B q4) with malformed-message guards, bounded `cancelledIds` (`2048`), and rejection-safe serial queues (`queue.then(fn, fn)`). |

### Vendored Runtime, Deploy Config & Verification
| Path | Responsibility |
|---|---|
| `vendor/` | `pdf.js`, `pdf.worker.js` (`pdfjs-dist@6.5.438`), `pdf-lib.esm.min.js` (`pdf-lib@1.17.1`). |
| `_headers`, `wrangler.toml`, `.assetsignore` | Production CSP/caching headers, Cloudflare static assets config, deploy exclusions. |
| `test/dst.test.mjs` | Thin `node:test` wrapper over `eval/dst.mjs` bounded DST slices, `RETAINED_SEEDS`, and determinism checks (zero unit tests). |
| `test/e2e.mjs` | Headless Chromium/Brave E2E invariants under exact `_headers` CSP (cleanly skips under `node --test` when no browser is installed). |
| `eval/scoreboard.mjs`, `eval/corpus.mjs` | Deterministic 0–1000 Swarm Reward Scoreboard (non-bypassable `--compare`, AST TigerStyle & pure-core isolation gates, `--bench`/`--history` CPU/Mem/IO loss-curve telemetry) and shared synthetic corpus. |
| `eval/dst.mjs` | Seeded multi-core DST & autonomous bug hunter across **8 suites** (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state`, `cache`) with real worker script fuzzing, IDB & HTTP fault injection, counterexample shrinking, `RETAINED_SEEDS`, and branch/fault coverage telemetry. |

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

- **Verification gate (must never regress)**: `eval/scoreboard.mjs` deterministic score + non-bypassable `--compare` (incl. AST TigerStyle guards, full pure-core isolation, directory-walk zero-comment check, 19/19 deploy manifest audit); `eval/dst.mjs --seeds 200` across all **8 suites** (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state`, `cache`) + `RETAINED_SEEDS` + coverage telemetry; `node --test test/dst.test.mjs`; and `node test/e2e.mjs` under exact `_headers` CSP.
- **Capabilities**: Born-digital + 100% off-main-thread ML (`workers/ocr.worker.js`, `workers/layout.worker.js`, `workers/translate.worker.js`); parallel OCR + opt-in Docling Heron ONNX Deep Scan Layout with zero redundant RGBA readbacks; WCAG contrast/brushstroke/gutter color recovery; arXiv math/code preservation; vertical CJK & spreads; NFD glossary + bounded-concurrency auto-miner; single-transaction batched IDB cache + session resume + `⌘/Ctrl+F` search; pure-JS Type0 TTF subsetting + leak-free HarfBuzz/WASM complex-script vector PDF export; and per-component E2E telemetry via `window.__pdfTranslatorDiag.getMetrics()`.
