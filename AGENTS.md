# AGENTS.md — Repo Contract & Swarm Operating Manual

Deterministic, zero-backend, in-browser PDF translator (born-digital + PP-OCRv6 scan) deployed as Cloudflare Workers Static Assets.

## 1. Non-Negotiable Architectural & Swarm-Ready Invariants

- **Zero backend**: All PDF rendering, OCR, translation, IndexedDB caching, and PDF export execute locally in the browser. User PDFs never leave the device.
- **Zero build step & zero npm dependencies**: Native browser ESM + Node.js ESM (`node:test`). Do not introduce bundlers, transpilers, `package.json`, or `node_modules`.
- **Static assets only**: `wrangler.toml` deploys `[assets] directory = "."` with no Worker `main` script.
- **Vendored runtime libraries only**: Core PDF libraries live in `vendor/` (`pdf.js`, `pdf.worker.js`, `pdf-lib.esm.min.js`). Heavy ML/shaping runtimes (`@huggingface/transformers@4.3.2`, `@paddleocr/paddleocr-js@0.4.2`, `onnxruntime-web@1.22.0`, `harfbuzzjs@1.6.4`) stay lazy-loaded from `https://cdn.jsdelivr.net` only when local WebGPU, OCR, opt-in Deep Scan Layout, or complex-script vector export runs.
- **Strict `_headers` CSP compliance**: Never weaken `Content-Security-Policy` in `_headers` (or add inline scripts / unwhitelisted external origins) to pass tests. `test/e2e.mjs` enforces the exact production `_headers` CSP header.
- **`.assetsignore` hygiene**: Every non-runtime file/directory (`AGENTS.md`, `eval/`, `test/`, `README.md`, `wrangler.toml`, `*.pdf`, `*.png`, repo/env metadata) must remain excluded from deployment without excluding any runtime asset (`index.html`, `style.css`, `*.js`, `workers/`, `vendor/`, `_headers`).
- **Zero code comments**: 100% of `//`, `/* */`, and `<!-- -->` comments are banned across all non-vendored source files (enforced by `hygiene.zero-comments`; only line-1 `#!/usr/bin/env node` shebangs are permitted).
- **Ban agent-written unit tests**: Do not add or reintroduce unit-test files (enforced by `hygiene.no-agent-unit-tests`; `test/` contains only `dst.test.mjs` and `e2e.mjs`). Encode all regressions, properties, and reference oracles in `eval/dst.mjs`, `eval/scoreboard.mjs`, or `test/e2e.mjs`.
- **No `.skills/`, `docs/`, or GitHub Actions / neo-CI**: Distraction folders and external CI configs (`.skills/`, `docs/`, `.github/`) are banned and enforced by `hygiene.no-distraction-dirs`. Keep everything in this single monorepo and verify directly via the swarm.
- **TigerStyle discipline**: Enforce fail-fast runtime invariant assertions on internal contracts/post-conditions and explicit loop/recursion bounds across all core modules (`hygiene.tigerstyle-guards`), with zero npm dependencies.

## 2. File Map & Module Boundaries

Keep **Pure Core** modules strictly free of top-level DOM/browser/network globals (`window`, `document`, `indexedDB`, `Worker`) so reward evals and DST execute offline in Node in milliseconds.

### Pure Core (Node-importable)
| File | Responsibility |
|---|---|
| `layout.js` | Native-PDF-point extraction (`extractDigitalBlocks`, `detectFullPageImage`, `detectInvisibleOcrLayer`, `groupOcrItems`), opt-in Heron layout-guided clustering (`assignOcrLayoutRegions`, `Picture`/`Checkbox` drop + obstacle slack, `Formula`/`Code` preserve, per-`Table` isolation, hard `regionId` merge barrier), LaTeX super/subscripts/`\surd`, tight `1.10–1.25×` `booktabs` & OCR tables, deferred 1-letter/short-token OCR noise drop & column-channel/crossing-line justified joining, narrow-justified/multi-choice/generous-leading/tightly-leaded OCR clustering & 18 pt scanner-URL guards, narrow-column zero-gap paragraph & semicolon-bullet splitting (`shouldBreakZeroGapParagraph`, `estimatePeerColumnRight`), wide dark brushstroke callouts, `resolveBoxOverlaps` & `obstacleY` slack obstacles, arXiv math/code (`parseFontHints`, `classifyTechnicalLine`, `classifyTechnicalBlock`), 4-encoding vertical CJK (`isCjkVerticalText`, `resolveOverlayWritingMode`), marginalia, two-up spreads, footnote/drop-cap, ±2°–5° skewed OCR, dehyphenation, `inferAlign`, typography calibration (`measureTypography`, `harmonizeTiers`, `computeSafeSlack`, `coordinateTierSizes`, `harmonizeBlockWeights`), and TigerStyle bounded loops & invariants. |
| `background.js` | Perimeter-ring median/inlier sampling (`sampleBlockColors`), adaptive scan `preprocessForOcr`, bilinear NCHW `Float32`/`Uint8` Heron tensor prep (`preprocessForLayout`), planar book-gutter shadow & bleed-through recovery (preserving photo-gradient fallback), bidirectional `splitBg` (`textRegion: 'top' | 'bottom'`, 1–2 px AA seam tolerance), dark brushstroke & tall mid-tone colored cover interior-bg recovery, neutral dark-stroke ink/weight estimation (`sampleInkAndWeight`), WCAG contrast (`relLuminance`, `contrastRatio`, `pickInk`, `rgbCss`), and TigerStyle channel/contrast post-condition invariants. |
| `prompt.js` | Language catalog (`LANGUAGES`, `isNonLatinLang`, `isRtlLang`, `isRtlText`), `API_PRESETS`, NFD glossary (`parseGlossary`, `lookupGlossaryExact`, `glossaryNoteFor`, `extractGlossaryCandidates` with OCR typo/quiz noise filters & TigerStyle depth/cycle-bounded traversal), prompts (`buildSystemPrompt`, `buildTranslateGemmaMessages`), batch protocol (`packTranslationBatches`, `buildBatchPrompt`, zero-shift `parseBatchOutput`), sanitizer (`cleanOutput`, `isRefusal`), `estimateMaxTokens`, `aggregateShardProgress` with fail-fast numeric invariants. |
| `state.js` | Content-addressed sync FIPS 180-4 SHA-256 `computeDocId`, bounded LRU page cache (`createPageCache` with `setPinned` & TigerStyle eviction/re-entrancy bounds), pure immutable reader state machine (`createReaderState`, `transition`) & sibling lifecycle machine (`createAppLifecycleState`, `appTransition`, `assertAppLifecycleInvariants`), reader guards (`canLoadDoc`, `canStartBatch`, `canStartExport`, `isNavCurrent`) + 6 lifecycle guards (`canCommitExtract`, `canCommitOutline`, `shouldAbortPageOp`, `shouldKeepWorkerOnCancel`, `canMutateConfig`, `activeCancelAction`), immutable per-block overrides (`createBlockOverrides`, `overrideKey`, `applyBlockOverride`, `applyOverridesToBlocks`, `countOverrides`), per-document session resume (`ALLOWED_ZOOM_MODES`, `resolveInitialPage`, `resolveInitialView`), and NFD local search (`searchDocumentPages`). |
| `truetype.js` | Zero-dependency pure-JS Type0/CIDFontType2 TrueType subsetter (`isSupportedTrueType`, `parseTrueType` with `advanceWidthOfGid`/`glyphForId` + `O(1)` `asciiGid`/bounded `nonAsciiGid` cache, `createMiniFontkit`, `needsComplexShaping`, `canUseVectorUnicodeFont` with `{ hasShaper }`, single-parse `embedSubsetTrueType` reusing `opts.parsedFont`, raw `<= 2048 B` ToUnicode CMap fast path, `includeShapedGlyph`/`registerShapedGlyphs`), pure-JS UAX #9 BiDi (`resolveBaseDirection`, `splitBidiRuns` with BD16/L4 bracket mirroring, `reorderBidiVisualRuns`), `encodeActualTextHex`, and TigerStyle table/subset invariants. |
| `export.js` | Non-destructive `pdf-lib` vector in-place & spread export (`exportPdf` with lazy StandardFonts, unit-width cache, `useObjectStreams: false`, `patchRawGStateStreams` uncompressed `q`/`Q` & `<= 384 B` small-stream fast path, direct `PDFContentStream`/raw XObject `drawObject`, single TTF parse per export), bidirectional `splitBg` covers, `preserve`/`hidden` skip (keeping `computeSafeSlack` obstacles), 94% label substitution safety & `2.0 pt` floor, `pdf.js` roundtrip parity, vertical routing, WinAnsi sanitization (`winAnsi`), selectable vector Unicode via `customFontBytes`, HarfBuzz complex-script shaped vector export (`shaper`, `sanitizeUnicodeForPdf` with `{ preserveJoiners }`, `TJ` positioning, GPOS `Ts`/`0 Ts`, `/Span << /ActualText >> BDC ... EMC`, `.notdef` 2× PNG fallback), `needsUnicodePlate` & 2× `renderUnicodeBlock` PNG XObjects, JPEG fallback, and TigerStyle bounded fit loops. (`downloadBytes` is the sole DOM helper.) |
| `translator.js` | Pure bounded fail-fast `AbortSignal` worker pool (`runConcurrentPool` with TigerStyle concurrency/settlement invariants), concurrent `translateBatch` with 0-ms glossary fast-path, `preserve`/`hidden` 0-token/0-fetch skip & selective per-block fallback, `providerCacheId`, warm/cold `cancelActive({ keepWorker })`, and browser `fetch` (with `timeoutMs`) & Web Worker (`local` WebGPU) client. |

### Browser / DOM / Worker Shell
| File | Responsibility |
|---|---|
| `index.html`, `style.css`, `app.js` | Reader chrome (`color-scheme: dark`, custom inline-SVG `<select>` & dark checkboxes, uniform `30px` topbar with `.seg-group` pager/zoom & `#btnSearch`, bottom-right `#activityBar`/`#viewerMeta` HUD), `state.js`-driven `reader` + `appLifecycle` (Bug 2A Cancel→Translate recovery, Bug 3A `canCommitExtract` mode-toggle isolation, Race 1B `canCommitOutline`, Race 2B export cancel hide, `canMutateConfig` busy-control lock, `shouldKeepWorkerOnCancel`), `fontExtraProperties` + `v8` layout cache, per-doc session resume (`lastPage`/`zoomMode`/`sideBySide`/`deepLayout`, `?page=N`), floating `#searchModal` (`Cmd/Ctrl+F`, `<mark>`, `.blk.search-hit`), bounded LRU `pageState` with `setPinned`, opt-in `#chkDeepLayout` (`dl1`/`dl0` cache key, one-time ~171 MB Heron confirm), lazy pinned `harfbuzzjs@1.6.4` shaper (`WeakMap` per-font cache), `window.__pdfTranslatorDiag` (incl. `layoutDetector`, `complexShaper`, `getDeepLayout`, `getModeCacheKey`, `getLifecycle`), OCR `preprocessForOcr`, `#chkPreserveTech`, `.blk.vertical-rl`, `#exportFontFile`, TigerStyle outline/fit bounds, RTL, batched API, popover edit/hide, `>30p` auto-glossary, batch, prefetch, shortcuts. |
| `cache.js` | Self-healing IndexedDB (`pdf-translator-v2`: `translations`, `pages`, `docs`) and SHA-256 `hashKey`. |
| `ocr.js` | Node-importable prioritized/cancellable serial queue (`createOcrQueue` with TigerStyle cap), `sanitizeOcrPredictParams`, persistent `paddleocr-cache-v1` (`createCachedOcrFetch`, `shouldReuseOcrEngine`, `hasCachedOcrModels`) + lazy PP-OCRv6 (`ocrCanvas`), and opt-in Docling Heron ONNX layout (`HERON_LABELS`, `normalizeHeronLabel`, `decodeHeronDetections`, `decodeHeronPostprocessedDetections` with `BigInt64Array` labels/`[width, height]` `orig_target_sizes` scaling/OOB clamping/cross-class NMS, `layout-model-cache-v1`, shared `runHeronSession`/`selectHeronOutputs`/`detectSessionInputSpec`, and zero-copy Web Worker client `createLayoutWorkerClient`/`isLayoutWorkerReady`/`terminateLayoutWorker`/`pingLayoutWorker` with instant `AbortSignal` terminate/respawn + pre-ready fallback). |
| `workers/layout.worker.js` | Dedicated ES module Docling Heron ONNX inference worker (pinned `onnxruntime-web@1.22.0`, WASM default + WebGPU runtime fallback, `uint8`/`float32` auto-dtype, post-processed `[width, height]` `orig_target_sizes` + cross-class NMS, `ping`/`pong`, bounded `cancelledIds` cap `2048`, streaming `status`/`progress`). |
| `workers/translate.worker.js` | Serialized WebGPU `TranslateGemma-4B` (`q4`) inference worker with bounded `cancelledIds`, `transformers-cache` `fromCache` tagging, and `TextStreamer` (CDN ESM). |

### Vendored Runtime, Deploy Config & Verification
| Path | Responsibility |
|---|---|
| `vendor/` | `pdf.js`, `pdf.worker.js` (`pdfjs-dist@6.5.438`), `pdf-lib.esm.min.js` (`pdf-lib@1.17.1`). |
| `_headers`, `wrangler.toml`, `.assetsignore` | Production CSP/caching headers, Cloudflare assets config, deploy exclusions. |
| `test/dst.test.mjs` | Thin `node:test` wrapper over `eval/dst.mjs` bounded DST slices & reproducibility checks (zero unit tests). |
| `test/e2e.mjs` | 25-subtest headless Chromium/Brave E2E invariants under exact `_headers` CSP. |
| `eval/scoreboard.mjs`, `eval/corpus.mjs` | Deterministic 0–1000 Swarm Reward Scoreboard (incl. `layout.heron-deep-scan-layout`, `export.harfbuzz-complex-vector-export`, `state.app-lifecycle-and-guards`, `hygiene.zero-comments`, `hygiene.no-agent-unit-tests`, `hygiene.no-distraction-dirs`, `hygiene.tigerstyle-guards`, `hygiene.deploy-manifest-audit`) and synthetic evaluation corpus. |
| `eval/dst.mjs` | Seeded Deterministic Simulation Testing & autonomous multi-core bug hunter across 7 suites (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state`) with differential reference oracles. |

## 3. Verification & Autonomous Bug-Hunting Commands

```bash
# Fast bounded DST gate via node:test (~1-2 s, offline, no browser)
node --test test/dst.test.mjs

# Full Node test suite (bounded DST + E2E if Chromium/Brave is installed)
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

# Autonomous multi-core DST bug hunting (time-bounded or seed-range, halt on first failure)
node eval/dst.mjs --duration 60 --workers 4 --until-fail
node eval/dst.mjs --start-seed 10000 --seeds 1000 --workers 4 --until-fail
```

## 4. Swarm Riding & DST-First Engineering Protocol

1. **Be unreasonably ambitious**: Rewrite slow or risky dependencies in pure core (as with `truetype.js`) and push end-to-end efficiency and safety frontiers instead of layering workarounds on fragile abstractions.
2. **Do the simple thing**: Optimize the codebase and verification environment, then get out of the way. Do not build elaborate plans, orchestration wrappers, memory layers, compaction systems, `.skills/`, or cross-review bureaucracy.
3. **Say the right words**: Frame work as concrete directional hillclimbing or differential-testing objectives (e.g. *"Differentially test X against a reference oracle and close all gaps"*, *"Reimplement X in TigerStyle with explicit bounds"*, *"Make X 10× faster and prove it"*).
4. **DST-first bug hunting & differential testing**: Express properties and reference oracles in `eval/dst.mjs` (or deterministic checks in `eval/scoreboard.mjs`) before editing. Hunt edge cases across thousands of seeds using `--start-seed`, `--duration`, `--until-fail`, and `--workers`; retain every discovered failing seed permanently.
5. **Baseline → Edit → Monotonic Verify**: Record `--write-baseline` before editing. Every change must hold or improve `eval/scoreboard.mjs --compare` with zero regressions in `node --test test/dst.test.mjs`, `node eval/dst.mjs --seeds 200`, and `node test/e2e.mjs`.
6. **Isolate ownership & never game guardrails**: Assign disjoint files to parallel workers; never weaken `_headers` CSP, relax DST invariants, reduce scoreboard difficulty, or delete failing seeds. Keep headline scoreboard scores 100% zero-variance (report wall-clock timings as separate telemetry).

## 5. Current Gate & Shipped Capabilities

**Verified Baseline Gate (must never regress):**
- `node eval/scoreboard.mjs`: **1000 / 1000** (0 variance; `layout` 246/246 incl. `layout.heron-deep-scan-layout` & `decodeHeronPostprocessedDetections`, `color` 120/120, `prompt` 115/115, `concurrency` 137/137 incl. `createLayoutWorkerClient`, `export` 195/195 incl. `export.harfbuzz-complex-vector-export`, `state` 102/102 incl. `state.app-lifecycle-and-guards`, `hygiene` 85/85 incl. **18/18** runtime assets, `hygiene.deploy-manifest-audit`, `hygiene.zero-comments` across 14 runtime + 5 eval/test files, `hygiene.no-agent-unit-tests`, `hygiene.no-distraction-dirs`, and `hygiene.tigerstyle-guards`).
- `node eval/dst.mjs --seeds 200`: **1400 / 1400** passed (`layout`, `background`, `prompt`, `pool`, `export`, `ocr`, `state` each 200/200, incl. Heron raw/post-processed/Web Worker differential oracles, HarfBuzz BiDi/shaped-export oracles, and adversarial `appTransition` lifecycle fuzzing; Wave 4 120 s 4-worker deep hunt: **`84,716 / 84,716`** clean at `705.9 runs/s`).
- `node --test test/dst.test.mjs`: **14 / 14** pass (thin DST wrapper; `test/core.test.mjs` retired with 100% of invariants migrated into `eval/dst.mjs`).
- `node test/e2e.mjs`: **25 / 25** subtests pass in headless Brave under production `_headers` CSP (core reader/OCR/persistent `paddleocr-cache-v1` reload & reuse/visual/plate/cache/sparse/scan/30p-batch/ugly-archetypes/RTL/batched-API/real-book/arXiv/vertical-CJK/spread/vector-TTF/exported-PDF roundtrip/inline edit-hide/auto-glossary/real-doc arXiv+label safety+`>30p` glossary/UI ergonomics/per-doc session resume & `Cmd/Ctrl+F` search/opt-in Heron Deep Scan Layout `#chkDeepLayout`/HarfBuzz complex-script vector PDF export/lifecycle Cancel→Translate recovery, mode-toggle cache isolation & busy config lock/post-processed Heron contract + cross-class NMS/Heron ONNX Web Worker CSP spawn, ping, zero-copy transfer, instant abort & pre-ready fallback).
- Real-book local audit (`aa-clean` p.436–455 20pp/202 blocks, `aa-clean` vs `aa-orig` p.441 exact 11-block 1-to-1 parity & 5/5 spot-check count parity, `fem-ocr` p.10/50/100; read-only outside repo): **0 overlaps**, 0 DOM overflows, 0 CSP errors, `scanpapyrus=0`, 0 false mid-paragraph splits, **20/20** `EXERCICES` headers flush inside gray banner (`splitBg` `textRegion: "top"`).

**Shipped Wave 1–5 Capabilities:**
- **Wave 1 Foundation**: Pure-core digital + PP-OCRv6 scan pipeline, WCAG color/brushstroke/gutter recovery, NFD glossary + auto-miner, arXiv math/code preservation, vertical CJK/spreads, pure-JS Type0 TTF subsetting, session resume & `Cmd/Ctrl+F` search, 0-comment/0-unit-test/DST-first discipline.
- **Wave 2 Hot-Path Perf & TigerStyle**: Zero-allocation hot-path sampling/layout/export (lazy StandardFonts + unit-width cache, `O(1)` histogram medians, bounded fixpoint/eviction loops, fail-fast invariants across all 8 pure-core modules).
- **Wave 3 Frontier Capabilities**: Opt-in **Docling Heron ONNX Deep Scan Layout** (`#chkDeepLayout`, `dl1`/`dl0` cache key, `layout-model-cache-v1`, bilinear `preprocessForLayout`, `assignOcrLayoutRegions`) + **HarfBuzz/WASM Complex-Script Vector PDF Export** (lazy `harfbuzzjs@1.6.4`, UAX #9 BiDi/mirroring, shaped subsetting, `TJ`/GPOS `Ts`/`/ActualText` with `.notdef`/offline 2× PNG fallback).
- **Wave 4 Production Hardening & Export Turbo**: Live Heron post-processed contract (`decodeHeronPostprocessedDetections` with `BigInt64Array` labels, `[w, h]` `orig_target_sizes`, `uint8` auto-dtype, cross-class NMS `0.70`, WASM default + WebGPU runtime fallback); pure `appLifecycle` machine (`createAppLifecycleState`, `appTransition`, 6 guards, `pageCache.setPinned`); Export & TrueType Turbo (`useObjectStreams: false`, `patchRawGStateStreams`, direct XObject `drawObject`, single-parse `opts.parsedFont`, `O(1)` `asciiGid` cache, raw `<= 2048 B` CMap; ~2× faster production export).
- **Wave 5 Heron Web Worker Offload**: Dedicated ES module `workers/layout.worker.js` + `createLayoutWorkerClient`/`isLayoutWorkerReady`/`terminateLayoutWorker`/`pingLayoutWorker` in `ocr.js` — non-blocking off-main-thread Heron ONNX inference with zero-copy `Transferable` RGBA handoff, streaming `status`/`progress`, instant `AbortSignal` cancel + `worker.terminate()` + clean respawn, bounded `cancelledIds` (`2048`), and resilient pre-ready crash fallback.
