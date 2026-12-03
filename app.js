import * as pdfjsLib from './vendor/pdf.js';
import {
  extractDigitalBlocks, groupOcrItems, computeSafeSlack, coordinateTierSizes,
  harmonizeBlockWeights, detectFullPageImage, detectInvisibleOcrLayer,
  resolveOverlayWritingMode,
} from './layout.js';
import { sampleBlockColors, rgbCss, preprocessForOcr } from './background.js';
import { ocrCanvas, detectLayoutRegions, hasCachedLayoutModels } from './ocr.js';
import {
  LANGUAGES, API_PRESETS, LOCAL_MODEL, PROMPT_VERSION, isNonLatinLang, isRtlLang, isRtlText, langInfo,
  parseGlossary, lookupGlossaryExact, cleanOutput, aggregateShardProgress,
  normText, extractGlossaryCandidates,
} from './prompt.js';
import {
  translateText, translateBatch, providerCacheId, onProgress, onPhase,
  resetWorker, cancelActive, isLocalWorkerReady, runConcurrentPool,
} from './translator.js';
import {
  createCacheStore, hashKeySync,
} from './cache.js';
import { isSupportedTrueType, parseTrueType, needsComplexShaping, canUseVectorUnicodeFont } from './truetype.js';
import {
  LAYOUT_CACHE_REV, computeDocId,
  canLoadDoc, canStartBatch, canStartExport, canCancelExport, isExportActive, isExportCurrent,
  isNavCurrent, createPageCache,
  overrideKey, applyOverridesToBlocks, countOverrides,
  hasVisibleTranslation, modeCacheKey as buildModeCacheKey,
  resolveInitialPage, resolveInitialView, searchDocumentPages,
  createUnifiedAppState, deriveReaderState, appTransition, assertAppLifecycleInvariants,
  createTelemetryTracker,
  canCommitExtract, canCommitOutline, shouldAbortPageOp,
  shouldKeepWorkerOnCancel, canMutateConfig, activeCancelAction,
  computeDisplayWidth as computeDisplayWidthPure,
  wrapLinesToWidth,
  planVerticalCanvasColumns,
} from './state.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.js', import.meta.url).href;

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] app: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2];
const API_CONCURRENCY = 5;
const GLOSSARY_MINE_CONCURRENCY = 4;
const PAGE_CACHE_MAX = 24;
const HARFBUZZ_FONT_CACHE_MAX = 8;
const FIT_MEASURE_REF_PX = 100;
const FIT_MEASURE_CACHE_MAX = 4096;
const EXPORT_FONT_IDB_KEY = '__export_ttf__';
const HARFBUZZ_CDN_URL = 'https://cdn.jsdelivr.net/npm/harfbuzzjs@1.6.4/dist/index.mjs';

const FONT_STACKS = {
  serif: 'Charter, "Iowan Old Style", Georgia, "Liberation Serif", "Times New Roman", serif',
  sans: '-apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif',
  mono: 'ui-monospace, Menlo, Consolas, monospace',
};

const telemetry = createTelemetryTracker({ maxSamples: 256 });
const cacheStore = createCacheStore({
  onError: (info) => {
    if (info?.quotaExceeded) telemetry.incCounter('idbQuotaErrors');
  },
});

let appLifecycle = createUnifiedAppState();
let doc = null;
let docLoadingTask = null;
let docName = 'document';
let pageW = 595;
let pageH = 842;
let zoomMode = 'fit-width';
let sideBySide = false;
let activeTranslateCtrl = null;
let activeExportCtrl = null;
let prefetchTimer = null;
let prefetchCtrl = null;
let activeConfirmAbort = null;
let glossaryRaw = '';
let glossaryEntries = [];
let cachedGlossaryRaw = '';
let cachedGlossaryHash = '0';
let activePopoverBlock = null;
let exportModPromise = null;
let harfBuzzModPromise = null;
const harfBuzzFontCache = new Map();
let fitMeasureCtx = null;
let fitMeasureFontKey = '';
const fitMeasureCache = new Map();
let currentBlockLabel = '';
let currentBlockPct = null;
const modelShards = new Map();
let activityTimer = null;
let activityStart = 0;
let ocrReleases = 0;
let pageCleanups = 0;
let customExportFont = null;
let metaSaveChain = Promise.resolve();
let searchIndexMap = null;
let searchIndexPromise = null;
let searchHits = [];
let activeSearchIdx = 0;
let searchHitTimer = null;
let searchHitEl = null;

function getReader() {
  return deriveReaderState(appLifecycle);
}

function destroyHarfBuzzEntry(entry) {
  if (!entry) return;
  try { if (typeof entry.font?.destroy === 'function') entry.font.destroy(); } catch {}
  try { if (typeof entry.face?.destroy === 'function') entry.face.destroy(); } catch {}
  try { if (typeof entry.blob?.destroy === 'function') entry.blob.destroy(); } catch {}
}

function destroyAllHarfBuzzHandles() {
  for (const entry of harfBuzzFontCache.values()) {
    destroyHarfBuzzEntry(entry);
  }
  harfBuzzFontCache.clear();
  invariant(harfBuzzFontCache.size === 0, 'destroyAllHarfBuzzHandles failed to clear font cache');
  telemetry.setGauge('harfbuzzActiveFonts', 0);
}

async function readTranslationsBatch(keys) {
  invariant(Array.isArray(keys), 'readTranslationsBatch requires an array of keys');
  if (keys.length === 0) return new Map();
  const span = telemetry.startSpan('cache.read');
  telemetry.incCounter('idbBatchReads');
  try {
    return await cacheStore.getTranslationsBatch(keys);
  } finally {
    span.end();
  }
}

async function writeTranslationsBatch(entries) {
  invariant(Array.isArray(entries), 'writeTranslationsBatch requires an array of entries');
  if (entries.length === 0) return { ok: true, count: 0, quotaExceeded: false, error: null };
  const span = telemetry.startSpan('cache.write');
  telemetry.incCounter('idbBatchWrites');
  try {
    return await cacheStore.putTranslationsBatch(entries);
  } finally {
    span.end();
  }
}

async function readPageBlocks(docId, pageNo, mode) {
  const span = telemetry.startSpan('cache.read');
  try {
    return await cacheStore.getPageBlocks(docId, pageNo, mode);
  } finally {
    span.end();
  }
}

async function writePageBlocks(docId, pageNo, mode, record) {
  const span = telemetry.startSpan('cache.write');
  try {
    return await cacheStore.setPageBlocks(docId, pageNo, mode, record);
  } finally {
    span.end();
  }
}

async function readAllPageBlocks(docId, mode) {
  const span = telemetry.startSpan('cache.read');
  try {
    return await cacheStore.getAllPageBlocks(docId, mode);
  } finally {
    span.end();
  }
}

function settleConfirmAbort(reason = 'abort') {
  if (activeConfirmAbort) {
    const fn = activeConfirmAbort;
    activeConfirmAbort = null;
    fn(reason);
  }
}

function cleanupPrefetchHandles() {
  if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = null; }
  if (prefetchCtrl) { prefetchCtrl.abort(); prefetchCtrl = null; }
}

function abortActiveExport() {
  if (activeExportCtrl) {
    activeExportCtrl.abort();
    activeExportCtrl = null;
  }
}

function dispatchApp(event) {
  invariant(event && typeof event.type === 'string', 'dispatchApp requires an event with string type');
  const prev = appLifecycle;
  const next = appTransition(prev, event, { strict: true });
  assertAppLifecycleInvariants(prev, next);
  appLifecycle = next;
  if (
    prev.confirmGate.kind !== 'none' &&
    (next.confirmGate.kind === 'none' || next.confirmGate.token !== prev.confirmGate.token)
  ) {
    settleConfirmAbort('abort');
  }
  if (
    prev.prefetch.phase !== 'idle' &&
    (next.prefetch.phase === 'idle' || next.prefetch.token !== prev.prefetch.token)
  ) {
    cleanupPrefetchHandles();
  }
  if (prev.exportOp.phase === 'running' && next.exportOp.phase === 'cancelling') {
    abortActiveExport();
  }
  return next;
}

function resetWorkerTelemetry({ resetLocalConfirm = false } = {}) {
  modelShards.clear();
  dispatchApp({ type: 'WORKER_RESET', resetLocalConfirm });
}

function cancelTranslatorWork(reason = 'Cancelled') {
  const keepWorker = shouldKeepWorkerOnCancel(appLifecycle);
  if (!keepWorker) resetWorkerTelemetry();
  cancelActive(reason, { keepWorker });
}

function abortActiveTranslate() {
  if (activeTranslateCtrl) {
    activeTranslateCtrl.abort();
    activeTranslateCtrl = null;
  }
}

function cleanupPdfPage(pdfPage) {
  if (!pdfPage || typeof pdfPage.cleanup !== 'function') return;
  try {
    pdfPage.cleanup();
    pageCleanups++;
  } catch {}
}

function releaseCanvas(canvas, { countOcr = false } = {}) {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
    if (countOcr) ocrReleases++;
  } catch {}
}

const pageState = createPageCache(PAGE_CACHE_MAX, {
  onEvict: () => {},
});

function setPageState(pageNo, entry) {
  invariant(Number.isInteger(pageNo) && pageNo >= 1, 'setPageState requires positive integer pageNo');
  invariant(entry && typeof entry === 'object', 'setPageState requires entry object');
  pageState.set(pageNo, entry);
  const r = getReader();
  if (r.docId) {
    dispatchApp({
      type: 'SET_PAGE_TRANSLATED',
      page: pageNo,
      translated: hasVisibleTranslation(entry?.blocks),
      docId: r.docId,
      pageVersion: r.pageVersion,
    });
  }
  if (pageNo === r.currentPage) {
    pageState.setPinned(pageNo);
  }
}

async function probeCachedTranslatedPages(expectedDocId, expectedModeKey, expectedPageVersion) {
  try {
    const storedPages = await readAllPageBlocks(expectedDocId, expectedModeKey).catch(() => null);
    const r0 = getReader();
    if (
      !(storedPages instanceof Map) ||
      r0.docId !== expectedDocId ||
      r0.pageVersion !== expectedPageVersion ||
      modeCacheKey() !== expectedModeKey ||
      !doc
    ) return;
    const knownPages = new Set(r0.translatedPages);
    const pendingPages = [];
    for (const [pageNum, st] of storedPages.entries()) {
      if (!st?.blocks?.length || knownPages.has(pageNum)) continue;
      pendingPages.push([pageNum, st.blocks]);
    }
    if (!pendingPages.length) return;
    const restoredMap = await restoreCachedTranslationsForPages(pendingPages);
    const r1 = getReader();
    if (
      r1.docId !== expectedDocId ||
      r1.pageVersion !== expectedPageVersion ||
      modeCacheKey() !== expectedModeKey ||
      !doc
    ) return;
    const hitPages = [];
    for (const [pageNum, restored] of restoredMap.entries()) {
      if (restored.hits > 0) hitPages.push(pageNum);
    }
    if (hitPages.length > 0) {
      const prev = appLifecycle;
      dispatchApp({
        type: 'SET_PAGE_TRANSLATED',
        pages: hitPages,
        translated: true,
        docId: expectedDocId,
        pageVersion: expectedPageVersion,
      });
      if (appLifecycle !== prev) updateChrome();
    }
  } catch (err) {
    if (err?.isInvariant) throw err;
  }
}

const cfg = {
  provider: 'local',
  preset: 'deepseek',
  endpoint: API_PRESETS.deepseek.endpoint,
  model: API_PRESETS.deepseek.model,
  thinkingMode: API_PRESETS.deepseek.thinkingMode,
  apiKey: '',
  sourceLang: 'fr',
  targetLang: 'en',
  autoTranslate: false,
  forceOcr: false,
  deepLayout: false,
  preserveTechnical: true,
  fontPref: 'auto',
};

function modeCacheKey() {
  const ocrLang = langInfo(cfg.sourceLang === 'auto' ? 'fr' : cfg.sourceLang).ocr || 'fr';
  return buildModeCacheKey({
    sourceLang: cfg.sourceLang,
    ocrLang,
    forceOcr: cfg.forceOcr,
    preserveTechnical: cfg.preserveTechnical,
    deepLayout: cfg.deepLayout,
    rev: LAYOUT_CACHE_REV,
  });
}

const prevDiag = window.__pdfTranslatorDiag;
const diagFn = () => {
  const st = pageState.stats();
  const r = getReader();
  return {
    docId: r.docId,
    pageCacheSize: pageState.size(),
    pageCacheMax: st.maxEntries,
    pageCacheEvictions: st.evictions,
    ocrReleases,
    pageCleanups,
    deepLayout: Boolean($('chkDeepLayout')?.checked),
    modeCacheKey: modeCacheKey(),
    exportPhase: r.exportPhase,
    exportSeq: r.exportSeq,
    exportLastOutcome: appLifecycle.exportOp.lastOutcome,
  };
};
diagFn.getDeepLayout = () => Boolean($('chkDeepLayout')?.checked);
diagFn.getModeCacheKey = () => modeCacheKey();
diagFn.getLifecycle = () => appLifecycle;
diagFn.getReaderState = () => getReader();
diagFn.getState = () => getReader();
diagFn.getMetrics = () => telemetry.snapshot();
diagFn.resetMetrics = () => telemetry.reset();
if (prevDiag && (typeof prevDiag === 'object' || typeof prevDiag === 'function')) {
  if (prevDiag.layoutDetector !== undefined) diagFn.layoutDetector = prevDiag.layoutDetector;
  if (prevDiag.complexShaper !== undefined) diagFn.complexShaper = prevDiag.complexShaper;
  if (prevDiag.exportHook !== undefined) diagFn.exportHook = prevDiag.exportHook;
}
window.__pdfTranslatorDiag = diagFn;

function setStatus(msg, tone = '') {
  const el = $('status');
  el.textContent = msg;
  el.title = msg;
  el.className = `status-pill${tone ? ' ' + tone : ''}`;
  const meta = $('viewerMeta');
  if (meta) meta.hidden = !doc && tone !== 'err';
}

function startActivity(text, pct = null) {
  $('activityText').textContent = text;
  $('activityBar').hidden = false;
  if ($('btnCancelActive')) {
    $('btnCancelActive').hidden = activeCancelAction(appLifecycle) === 'none';
  }
  $('progressTrack').hidden = false;
  document.body.classList.add('has-activity');
  const fill = $('progressFill');
  if (typeof pct === 'number') {
    fill.classList.remove('indeterminate');
    fill.style.width = `${Math.max(2, Math.min(100, pct))}%`;
  } else {
    fill.classList.add('indeterminate');
    fill.style.width = '';
  }
  if (!activityTimer) {
    activityStart = Date.now();
    $('activityTime').textContent = '0s';
    activityTimer = setInterval(() => {
      $('activityTime').textContent = `${Math.round((Date.now() - activityStart) / 1000)}s`;
    }, 1000);
  }
}

function stopActivity() {
  $('activityBar').hidden = true;
  $('progressTrack').hidden = true;
  document.body.classList.remove('has-activity');
  $('progressFill').classList.remove('indeterminate');
  $('progressFill').style.width = '0%';
  if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
  $('activityTime').textContent = '';
  currentBlockLabel = '';
  currentBlockPct = null;
}

function cancelPrefetch() {
  cleanupPrefetchHandles();
  dispatchApp({ type: 'CANCEL_PREFETCH' });
}

function hideNotice() {
  $('noticeBar').hidden = true;
  $('noticeActions').innerHTML = '';
  document.body.classList.remove('has-notice');
}

function showNotice(text, { isError = false, actions = [] } = {}) {
  const bar = $('noticeBar');
  bar.classList.toggle('error', isError);
  $('noticeText').textContent = text;
  const box = $('noticeActions');
  box.innerHTML = '';
  for (const a of actions) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `small${a.primary ? ' primary' : ''}`;
    btn.textContent = a.label;
    btn.onclick = () => { if (a.close !== false) hideNotice(); a.onClick?.(); };
    box.appendChild(btn);
  }
  bar.hidden = false;
  document.body.classList.add('has-notice');
}

function openDrawer(focusId = null) {
  $('drawer').hidden = false;
  $('drawerBackdrop').hidden = false;
  $('btnSettings').setAttribute('aria-expanded', 'true');
  if (focusId) setTimeout(() => $(focusId)?.focus(), 40);
}

function closeDrawer() {
  $('drawer').hidden = true;
  $('drawerBackdrop').hidden = true;
  $('btnSettings').setAttribute('aria-expanded', 'false');
}

function providerShortLabel() {
  if (cfg.provider === 'local') return 'WebGPU';
  const labels = { deepseek: 'DeepSeek', openai: 'OpenAI', openrouter: 'OpenRouter', local: 'Local API', custom: 'Custom API' };
  return labels[cfg.preset] || 'API';
}

function populateSelects() {
  const srcSel = $('srcLang');
  const dstSel = $('dstLang');
  srcSel.innerHTML = '<option value="auto">Auto</option>' +
    LANGUAGES.map((l) => `<option value="${l.code}">${l.name}</option>`).join('');
  dstSel.innerHTML = LANGUAGES.map((l) => `<option value="${l.code}">${l.name}</option>`).join('');
  srcSel.value = cfg.sourceLang;
  dstSel.value = cfg.targetLang;

  const pSel = $('presetSel');
  pSel.innerHTML = Object.entries(API_PRESETS)
    .map(([k, v]) => `<option value="${k}">${v.label}</option>`).join('');
  pSel.value = cfg.preset;
}

function updateExportFontUI() {
  const scriptNote = $('exportScriptNote');
  const clearBtn = $('btnClearExportFont');
  const nameEl = $('exportFontName');
  if (clearBtn) clearBtn.hidden = !customExportFont;
  if (nameEl) nameEl.textContent = customExportFont ? customExportFont.name : '';
  if (scriptNote) {
    if (customExportFont) {
      scriptNote.textContent = `Using selectable vector font (${customExportFont.name}) for Unicode & complex-script export.`;
      scriptNote.hidden = false;
    } else {
      scriptNote.textContent = 'Non-Latin export uses 2× crisp plates; load a local .ttf for selectable vector text.';
      scriptNote.hidden = !isNonLatinLang(cfg.targetLang);
    }
  }
}

function syncSettingsUI() {
  $('providerSel').value = cfg.provider;
  $('localNote').hidden = cfg.provider !== 'local';
  $('apiConfig').hidden = cfg.provider !== 'api';
  $('presetSel').value = cfg.preset;
  $('apiEndpoint').value = cfg.endpoint;
  $('apiModel').value = cfg.model;
  $('apiKey').value = cfg.apiKey;
  $('srcLang').value = cfg.sourceLang;
  $('dstLang').value = cfg.targetLang;
  $('chkAuto').checked = cfg.autoTranslate;
  $('chkForceOcr').checked = cfg.forceOcr;
  if ($('chkDeepLayout')) $('chkDeepLayout').checked = cfg.deepLayout;
  if ($('chkPreserveTech')) $('chkPreserveTech').checked = cfg.preserveTechnical;
  if ($('fontPref')) $('fontPref').value = cfg.fontPref;
  updateExportFontUI();
  $('glossaryText').value = glossaryRaw;
  $('glossaryCount').textContent = `${glossaryEntries.length} terms`;
  $('cfgPill').textContent = `${cfg.sourceLang.toUpperCase()}→${cfg.targetLang.toUpperCase()} · ${providerShortLabel()}`;
  $('pickLocal')?.classList.toggle('active', cfg.provider === 'local');
  $('pickApi')?.classList.toggle('active', cfg.provider === 'api');
}

const CONFIG_CONTROL_IDS = [
  'srcLang', 'dstLang', 'providerSel', 'presetSel', 'apiEndpoint', 'apiModel',
  'chkForceOcr', 'chkDeepLayout', 'chkPreserveTech',
  'glossaryText', 'glossaryFile', 'btnClearGlossary',
  'exportFontFile', 'btnClearExportFont', 'exportMode',
  'pickLocal', 'pickApi',
];

function updateChrome() {
  const r = getReader();
  const loaded = !!doc && !!r.docId;
  const loadingDoc = appLifecycle.docLoad.phase === 'loading';
  const configLocked = !canMutateConfig(appLifecycle);
  const canCancelExp = canCancelExport(appLifecycle);
  const exportCancelling = appLifecycle.exportOp.phase === 'cancelling';
  $('readerControls').hidden = !loaded;
  $('docTitle').hidden = !loaded;
  $('viewerMeta').hidden = !loaded && !$('status').classList.contains('err');
  $('btnTranslate').hidden = !loaded;
  $('btnView').hidden = !loaded;
  $('btnPeek').hidden = !loaded;
  $('btnExport').hidden = !loaded;
  $('transTag').hidden = !sideBySide;

  const navLocked = !loaded || !canLoadDoc(appLifecycle) || loadingDoc;
  $('pageInput').disabled = navLocked;
  $('pageInput').value = loaded ? String(r.currentPage) : '1';
  $('pageInput').max = String(r.totalPages || 1);
  $('pageTotal').textContent = loaded ? `/ ${r.totalPages}` : '/ –';
  $('prev').disabled = navLocked || r.currentPage <= 1;
  $('next').disabled = navLocked || r.currentPage >= r.totalPages;
  $('btnTranslate').disabled = !loaded || r.translating || !canLoadDoc(appLifecycle) || loadingDoc;
  $('btnView').disabled = navLocked;
  $('btnView').classList.toggle('active', sideBySide);
  $('btnView').textContent = sideBySide ? 'Single page' : 'Side-by-side';
  $('btnPeek').disabled = !loaded;
  $('file').disabled = !canLoadDoc(appLifecycle) || loadingDoc;
  $('btnBatch').disabled = !loaded || !canStartBatch(appLifecycle) || r.translating || loadingDoc;
  $('btnCancel').disabled = !r.batchRunning;
  $('btnExport').disabled = canCancelExp
    ? false
    : (!loaded || !canStartExport(appLifecycle) || r.translating || loadingDoc || !r.hasTranslatedPages || exportCancelling);
  $('btnExport').textContent = canCancelExp
    ? 'Cancel export'
    : (exportCancelling ? 'Cancelling…' : 'Export');
  $('btnExport').classList.toggle('danger', canCancelExp || exportCancelling);
  if ($('btnCancelActive')) {
    $('btnCancelActive').hidden = activeCancelAction(appLifecycle) === 'none';
  }
  for (const id of CONFIG_CONTROL_IDS) {
    const el = $(id);
    if (el) el.disabled = configLocked;
  }

  const pageOv = loaded ? countOverrides(r.overrides, r.currentPage) : { editedCount: 0, hiddenCount: 0 };
  const showHiddenBtn = $('btnShowHidden');
  if (showHiddenBtn) {
    const hasHidden = loaded && pageOv.hiddenCount > 0;
    showHiddenBtn.hidden = !hasHidden;
    showHiddenBtn.disabled = !hasHidden || r.translating || !canLoadDoc(appLifecycle) || loadingDoc;
    if (hasHidden) {
      showHiddenBtn.textContent = pageOv.hiddenCount === 1
        ? 'Show 1 hidden'
        : `Show ${pageOv.hiddenCount} hidden`;
    }
  }
  const suggestBtn = $('btnSuggestGlossary');
  if (suggestBtn) {
    suggestBtn.disabled = !loaded || r.translating || configLocked || appLifecycle.glossaryMine.running;
  }
  const searchBtn = $('btnSearch');
  if (searchBtn) {
    searchBtn.disabled = !loaded || loadingDoc;
    if ((!loaded || loadingDoc) && !$('searchModal')?.hidden) closeSearchModal();
  }
}

function saveDocMetaNow(extra = {}) {
  const r = getReader();
  const docId = r.docId;
  if (!docId) return Promise.resolve();
  const snapshot = {
    lastPage: r.currentPage,
    zoomMode,
    sideBySide,
    forceOcr: cfg.forceOcr,
    deepLayout: Boolean($('chkDeepLayout') ? $('chkDeepLayout').checked : cfg.deepLayout),
    preserveTechnical: cfg.preserveTechnical,
    fontPref: cfg.fontPref,
    glossaryText: glossaryRaw,
    overrides: r.overrides,
    ...extra,
  };
  const run = async () => {
    try {
      const cur = (await cacheStore.getDocMeta(docId)) || {};
      await cacheStore.setDocMeta(docId, { ...cur, ...snapshot });
    } catch {}
  };
  const next = metaSaveChain.then(run, run);
  metaSaveChain = next;
  return next;
}

function getGlossaryHashSync() {
  if (!glossaryEntries.length) return '0';
  if (cachedGlossaryRaw === glossaryRaw && cachedGlossaryHash !== '0') {
    return cachedGlossaryHash;
  }
  const h = hashKeySync(glossaryRaw);
  cachedGlossaryRaw = glossaryRaw;
  cachedGlossaryHash = h;
  return h;
}

function translationKeySync(text) {
  const gHash = getGlossaryHashSync();
  return hashKeySync(`${appLifecycle.docLoad.docId}|${providerCacheId(cfg)}|${cfg.sourceLang}|${cfg.targetLang}|${gHash}|${PROMPT_VERSION}|${text}`);
}

function computeDisplayWidth() {
  const viewer = $('viewer');
  const containerW = Math.max(0, Number(viewer?.clientWidth || window.innerWidth) || 0);
  const containerH = Math.max(0, Number(window.innerHeight) || 0);
  return computeDisplayWidthPure(pageW, pageH, containerW, zoomMode, {
    containerH,
    sideBySide,
  });
}

const renderTasks = new WeakMap();

async function renderCanvas(pdfPage, canvas) {
  const prev = renderTasks.get(canvas);
  if (prev) {
    try { prev.cancel(); } catch {}
    await prev.promise.catch(() => {});
  }
  const span = telemetry.startSpan('pdf.render');
  const targetCssW = computeDisplayWidth();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const scale = Math.max(1.5, Math.min(2.6, (targetCssW / pageW) * dpr));
  const vp = pdfPage.getViewport({ scale });
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  canvas.style.width = `${targetCssW}px`;
  const task = pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport: vp });
  renderTasks.set(canvas, task);
  try {
    await task.promise;
  } catch (err) {
    if (err?.name === 'RenderingCancelledException') return null;
    throw err;
  } finally {
    if (renderTasks.get(canvas) === task) renderTasks.delete(canvas);
    span.end();
  }
  return vp;
}

async function renderOcrCanvas(pdfPage) {
  const span = telemetry.startSpan('pdf.render');
  try {
    const vp1 = pdfPage.getViewport({ scale: 1 });
    const maxDim = Math.max(vp1.width, vp1.height);
    const scale = maxDim * 1.5 > 1600 ? 1600 / maxDim : 1.5;
    const vp = pdfPage.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    await pdfPage.render({ canvasContext: c.getContext('2d', { willReadFrequently: true }), viewport: vp }).promise;
    return { canvas: c, vp1 };
  } finally {
    span.end();
  }
}

function applyZoomSizing() {
  if (!doc) return;
  const w = computeDisplayWidth();
  $('page').style.width = `${w}px`;
  if (sideBySide) $('origPage').style.width = `${w}px`;
  const st = pageState.peek(appLifecycle.session.currentPage);
  if (st?.blocks?.length) drawOverlay(st.blocks);
}

function dispScale() {
  const c = $('page');
  return (parseFloat(c.style.width) || c.clientWidth || c.width) / pageW;
}

function resolveFontStack(b) {
  if (b.kind === 'label') return FONT_STACKS.sans;
  if (cfg.fontPref === 'serif') return FONT_STACKS.serif;
  if (cfg.fontPref === 'sans') return FONT_STACKS.sans;
  return FONT_STACKS[b.family] || FONT_STACKS.serif;
}

function getFitMeasureCtx() {
  if (!fitMeasureCtx && typeof document !== 'undefined') {
    const c = document.createElement('canvas');
    c.width = 1;
    c.height = 1;
    fitMeasureCtx = c.getContext('2d');
  }
  return fitMeasureCtx;
}

function measureTextAtRef(ctx, fontKey, text) {
  if (!text) return 0;
  const cacheKey = `${fontKey}\x00${text}`;
  const hit = fitMeasureCache.get(cacheKey);
  if (hit !== undefined) return hit;
  if (fitMeasureFontKey !== fontKey) {
    ctx.font = fontKey;
    fitMeasureFontKey = fontKey;
  }
  const rawW = ctx.measureText(text).width;
  const w = Number.isFinite(rawW) && rawW >= 0 ? rawW : 0;
  if (fitMeasureCache.size >= FIT_MEASURE_CACHE_MAX) fitMeasureCache.clear();
  fitMeasureCache.set(cacheKey, w);
  return w;
}

function estimateProseHeightPx(ctx, fontKey, text, innerW, indentPx, sizePx, lh) {
  const scale = sizePx / FIT_MEASURE_REF_PX;
  const lines = wrapLinesToWidth(text, innerW, (s) => measureTextAtRef(ctx, fontKey, s) * scale, {
    firstIndent: indentPx,
    minFirstLineWidth: 16,
    maxLines: 512,
  });
  return lines.length * sizePx * lh;
}

function binarySearchCanvasProse(ctx, fontKey, text, innerW, indentPx, minPx, maxPx, targetInnerH, lh, calFactor = 1, iters = 8) {
  let lo = minPx;
  let hi = maxPx;
  let best = minPx;
  for (let i = 0; i < iters && hi - lo > 0.2; i++) {
    const mid = (lo + hi) / 2;
    if (estimateProseHeightPx(ctx, fontKey, text, innerW, indentPx, mid, lh) * calFactor <= targetInnerH) {
      best = mid;
      lo = mid;
    } else {
      hi = mid;
    }
  }
  return Math.max(minPx, Math.floor(best * 100) / 100);
}

function fitText(el, start, min, oneLine, lineHeight, maxH = null, {
  vertical = false,
  boxW = 0,
  boxH = 0,
  padTop = 0,
  padBottom = 0,
  indentPx = 0,
  fontFamily = '',
  fontWeight = '400',
  fontStyle = 'normal',
  text = '',
} = {}) {
  const hiStart = Math.max(min, start);
  const lh = Number.isFinite(lineHeight) && lineHeight > 0 ? lineHeight : 1.24;
  el.style.fontSize = `${hiStart}px`;
  if (!oneLine) el.style.lineHeight = String(lh);

  let domChecks = 0;
  const finishFit = (finalPx) => {
    invariant(domChecks >= 1 && domChecks <= 2, `fitText violated <=2 DOM layout check bound (domChecks=${domChecks})`);
    telemetry.incCounter('fitTextCalls');
    telemetry.incCounter('fitTextDomChecks', domChecks);
    return finalPx;
  };
  const isOverflow = (sH, cH, sW, cW) => (vertical
    ? (sH > cH + 1 || sW > cW + 1)
    : (oneLine ? sW > cW + 1 : (sH > cH + 1 || sW > cW + 2)));

  domChecks++;
  const sh1 = el.scrollHeight;
  let ch1 = el.clientHeight;
  const sw1 = el.scrollWidth;
  const cw1 = el.clientWidth;

  if (!oneLine && !vertical && maxH && sh1 > ch1 + 1 && ch1 < maxH - 0.5) {
    const needed = Math.min(maxH, sh1 + 1);
    el.style.height = `${needed}px`;
    if (sh1 <= maxH - 0.5 && sw1 <= cw1 + 2) {
      return finishFit(hiStart);
    }
    ch1 = needed;
  }

  if (!isOverflow(sh1, ch1, sw1, cw1) || hiStart <= min) {
    return finishFit(hiStart);
  }

  const w = boxW > 0 ? boxW : (cw1 || parseFloat(el.style.width) || 0);
  const h = ch1 > 0 ? ch1 : (boxH > 0 ? boxH : (parseFloat(el.style.height) || 0));
  const padX = oneLine ? 0 : 6;
  const padY = (oneLine ? 0 : 2) + padTop + padBottom;
  const innerW = Math.max(4, w - padX);
  const targetInnerH = Math.max(4, h - padY - 0.5);
  const str = text || el.textContent || '';
  const fam = fontFamily || el.style.fontFamily || FONT_STACKS.serif;
  const wt = fontWeight || el.style.fontWeight || '400';
  const st = fontStyle || el.style.fontStyle || 'normal';
  const fontKey = `${st} ${wt} ${FIT_MEASURE_REF_PX}px ${fam}`;
  const ctx = getFitMeasureCtx();

  const centeredLabel = oneLine && el.classList.contains('label');
  let est = hiStart;
  if (vertical) {
    if (str && w > 0 && h > 0) {
      const plan = planVerticalCanvasColumns(str, Math.max(8, w), Math.max(8, h), hiStart, {
        lineHeight: lh,
        pad: oneLine ? 0 : 2,
        minFontSize: min,
        maxFontSize: Math.max(hiStart, min),
      });
      est = Math.max(min, Math.min(hiStart - 0.05, plan.fontSize));
    } else {
      const rH = ch1 > 0 && sh1 > 0 ? ch1 / sh1 : 0.9;
      const rW = cw1 > 0 && sw1 > 0 ? cw1 / sw1 : 0.9;
      est = Math.max(min, Math.min(hiStart - 0.05, Math.floor(hiStart * Math.sqrt(Math.max(0.25, Math.min(rH, rW))) * 0.96 * 100) / 100));
    }
  } else if (oneLine) {
    const trueW1 = centeredLabel ? Math.max(sw1, 2 * sw1 - cw1) : sw1;
    let ratio = cw1 > 0 && trueW1 > 0 ? (cw1 / trueW1) * 0.975 : 0;
    if (!(ratio > 0 && ratio < 1) && ctx && str) {
      const w100 = measureTextAtRef(ctx, fontKey, str) + Math.max(0, str.length - 1) * (0.015 * FIT_MEASURE_REF_PX);
      const wStart = w100 * (hiStart / FIT_MEASURE_REF_PX);
      ratio = wStart > 0 ? (Math.max(4, innerW - 1) / wStart) * 0.975 : 0.9;
    }
    const clampedRatio = Math.max(0.1, Math.min(0.98, ratio || 0.9));
    est = Math.max(min, Math.min(hiStart - 0.05, Math.floor(hiStart * clampedRatio * 100) / 100));
  } else if (ctx && str && innerW > 4) {
    const canvasHStart = estimateProseHeightPx(ctx, fontKey, str, innerW, indentPx, hiStart, lh);
    const domHStart = Math.max(4, sh1 - padY);
    const calFactor = canvasHStart > 0 ? Math.max(0.85, Math.min(1.25, domHStart / canvasHStart)) : 1;
    let cand = binarySearchCanvasProse(ctx, fontKey, str, innerW, indentPx, min, hiStart, targetInnerH, lh, calFactor, 8);
    if (cw1 > 0 && sw1 > cw1 + 2) {
      const wCap = Math.max(min, Math.floor(hiStart * (cw1 / sw1) * 0.97 * 100) / 100);
      cand = Math.min(cand, wCap);
    }
    est = Math.max(min, Math.min(hiStart - 0.05, cand));
  } else {
    const rH = ch1 > 0 && sh1 > 0 ? Math.sqrt(ch1 / sh1) * 0.96 : 0.9;
    const rW = cw1 > 0 && sw1 > cw1 + 2 ? (cw1 / sw1) * 0.96 : 1;
    est = Math.max(min, Math.min(hiStart - 0.05, Math.floor(hiStart * Math.min(rH, rW) * 100) / 100));
  }

  el.style.fontSize = `${est}px`;

  domChecks++;
  const sh2 = el.scrollHeight;
  const ch2 = el.clientHeight;
  const sw2 = el.scrollWidth;
  const cw2 = el.clientWidth;
  if (!isOverflow(sh2, ch2, sw2, cw2) || est <= min) {
    return finishFit(est);
  }

  let r2;
  if (oneLine) {
    const trueW2 = centeredLabel ? Math.max(sw2, 2 * sw2 - cw2) : sw2;
    r2 = cw2 > 0 && trueW2 > 0 ? (cw2 / trueW2) * 0.94 : 0.85;
  } else if (vertical) {
    const rH2 = ch2 > 0 && sh2 > 0 ? ch2 / sh2 : 0.88;
    const rW2 = cw2 > 0 && sw2 > 0 ? cw2 / sw2 : 0.88;
    r2 = Math.sqrt(Math.max(0.25, Math.min(rH2, rW2))) * 0.92;
  } else {
    const rH2 = ch2 > 0 && sh2 > 0 ? Math.sqrt(ch2 / sh2) * 0.93 : 0.88;
    const rW2 = cw2 > 0 && sw2 > cw2 + 2 ? (cw2 / sw2) * 0.93 : 1;
    r2 = Math.min(rH2, rW2);
  }
  const clampedR2 = Math.max(0.15, Math.min(0.95, r2));
  const finalPx = Math.max(min, Math.min(est - 0.25, Math.floor(est * clampedR2 * 100) / 100));
  el.style.fontSize = `${finalPx}px`;
  return finishFit(finalPx);
}

function isBlockRtl(text) {
  return isRtlLang(cfg.targetLang) || isRtlText(text);
}

function upsertBlockEl(b, k, { streaming = false, slackPt = 0, forcedSizePt = null } = {}) {
  const layer = $('overlay');
  layer.lang = cfg.targetLang || 'en';
  const key = String(b.id);
  let el = layer.querySelector(`.blk[data-block-id="${key}"]`);
  if (b.preserve || b.hidden || !b.tr) {
    if (el) el.remove();
    return null;
  }
  if (!el) {
    el = document.createElement('div');
    el.dataset.blockId = key;
    el.addEventListener('click', (ev) => showPopover(el._block, ev));
    layer.appendChild(el);
  }
  el._block = b;
  const wm = resolveOverlayWritingMode(b, cfg.targetLang);
  const isVertical = wm === 'vertical-rl';
  const justified = !isVertical && b.kind === 'prose' && b.align === 'justify';
  const rtl = !isVertical && isBlockRtl(b.tr);
  const boxW = b.box.w * k;
  const boxH = b.box.h * k;
  el.className = `blk ${b.kind}${isVertical ? ' vertical-rl' : ''}${justified ? ' justified' : ''}${streaming ? ' streaming' : ''}`;
  el.dataset.writingMode = wm;
  el.dir = rtl ? 'rtl' : 'ltr';
  el.style.direction = rtl ? 'rtl' : 'ltr';
  el.style.unicodeBidi = 'isolate';
  el.style.left = `${b.box.x * k}px`;
  el.style.top = `${b.box.y * k}px`;
  el.style.width = `${boxW}px`;
  el.style.height = `${boxH}px`;
  const split = b.bg?.splitBg;
  const seamRatio = split ? Math.max(0, Math.min(1, Number(split.seamRatio) || 0)) : 0;
  const textRegion = split ? (split.textRegion || 'bottom') : 'bottom';
  let padTop = 0;
  let padBottom = 0;
  if (split) {
    const pct = +(seamRatio * 100).toFixed(1);
    el.style.background = `linear-gradient(to bottom, ${rgbCss(split.top || [156, 159, 161])} 0%, ${rgbCss(split.top || [156, 159, 161])} ${pct}%, ${rgbCss(split.bottom || [255, 255, 255])} ${pct}%, ${rgbCss(split.bottom || [255, 255, 255])} 100%)`;
    if (textRegion === 'top') {
      padBottom = Math.round(boxH * (1 - seamRatio));
      el.style.paddingTop = '';
      el.style.paddingBottom = `${padBottom}px`;
    } else {
      padTop = Math.round(boxH * seamRatio);
      el.style.paddingTop = `${padTop}px`;
      el.style.paddingBottom = '';
    }
  } else {
    el.style.background = rgbCss(b.bg?.bg || [252, 251, 248]);
    el.style.paddingTop = '';
    el.style.paddingBottom = '';
  }
  const fontFamily = resolveFontStack(b);
  const fontWeight = (b.bold || b.kind === 'label' || b.bg?.inverted) ? '700' : '400';
  const fontStyle = b.italic ? 'italic' : 'normal';
  const indentPx = !isVertical && b.kind === 'prose' && b.indent ? b.indent * k : 0;
  el.style.color = rgbCss(b.bg?.fg || [22, 22, 24]);
  el.style.fontFamily = fontFamily;
  el.style.fontWeight = fontWeight;
  el.style.fontStyle = fontStyle;
  el.style.textAlign = isVertical
    ? 'start'
    : (rtl
      ? (b.align === 'center' ? 'center' : (b.align === 'justify' ? 'justify' : 'right'))
      : (b.align || 'left'));
  el.style.textIndent = indentPx > 0 ? `${indentPx}px` : '0';
  el.textContent = b.tr;
  el.title = b.text;

  const baseSize = forcedSizePt !== null ? forcedSizePt : (b.size || 10.5);
  const availLabelH = split
    ? boxH * (textRegion === 'top' ? seamRatio : (1 - seamRatio))
    : boxH;
  const startPx = b.kind === 'label'
    ? Math.min((b.size || 10) * k * 1.08, availLabelH * 0.88)
    : baseSize * k;
  const maxHPx = !isVertical && !split && b.kind === 'prose' && slackPt > 0 ? (b.box.h + slackPt) * k : null;
  const fittedPx = fitText(el, Math.max(6.5, startPx), 5.5, b.kind === 'label' && !isVertical, b.lineHeight || 1.24, maxHPx, {
    vertical: isVertical,
    boxW,
    boxH,
    padTop,
    padBottom,
    indentPx,
    fontFamily,
    fontWeight,
    fontStyle,
    text: b.tr,
  });
  return fittedPx / k;
}

function harmonizeOverlayTiers(blocks, k) {
  const translated = (blocks || []).filter((b) => !b.preserve && !b.hidden && b.tr);
  if (!translated.length) return;
  const slack = computeSafeSlack(blocks, pageH);
  const fittedById = new Map();
  for (const b of translated) {
    const fittedPt = upsertBlockEl(b, k, { slackPt: slack.get(b.id) || 0 });
    if (fittedPt !== null && b.kind === 'prose') fittedById.set(b.id, fittedPt);
  }
  const coordinated = coordinateTierSizes(translated, fittedById, 0.82);
  for (const b of translated) {
    if (b.kind !== 'prose') continue;
    const target = coordinated.get(b.id);
    const cur = fittedById.get(b.id);
    if (target !== undefined && cur !== undefined && Math.abs(target - cur) > 0.05) {
      upsertBlockEl(b, k, { slackPt: slack.get(b.id) || 0, forcedSizePt: target });
    }
  }
}

function drawOverlay(blocks) {
  const layer = $('overlay');
  layer.innerHTML = '';
  layer.lang = cfg.targetLang || 'en';
  harmonizeOverlayTiers(blocks, dispScale());
}

function showPopover(block, ev) {
  activePopoverBlock = block;
  const srcEl = $('popSrc');
  const trEl = $('popTr');
  const editEl = $('popEditTr');
  srcEl.textContent = block.text;
  const srcRtl = isRtlLang(cfg.sourceLang) || isRtlText(block.text);
  srcEl.dir = srcRtl ? 'rtl' : 'ltr';
  srcEl.style.direction = srcRtl ? 'rtl' : 'ltr';
  srcEl.style.textAlign = srcRtl ? 'right' : 'left';

  const trText = block.tr || '';
  trEl.textContent = trText;
  const trRtl = isBlockRtl(trText);
  trEl.dir = trRtl ? 'rtl' : 'ltr';
  trEl.style.direction = trRtl ? 'rtl' : 'ltr';
  trEl.style.textAlign = trRtl ? 'right' : 'left';

  if (editEl) {
    editEl.value = trText;
    editEl.dir = trRtl ? 'rtl' : 'ltr';
    editEl.style.direction = trRtl ? 'rtl' : 'ltr';
    editEl.style.textAlign = trRtl ? 'right' : 'left';
  }

  $('btnCopyPop').textContent = 'Copy';
  const pop = $('popover');
  pop.hidden = false;
  const pw = pop.offsetWidth || 380;
  const ph = pop.offsetHeight || 260;
  const chromeTopH = Math.round($('chromeTop')?.getBoundingClientRect().height || 48);
  const x = Math.min(window.innerWidth - pw - 12, Math.max(12, (ev?.clientX || 0) + 10));
  const y = Math.min(window.innerHeight - ph - 12, Math.max(chromeTopH + 8, (ev?.clientY || 0) + 10));
  pop.style.left = `${x}px`;
  pop.style.top = `${y}px`;
}

function hidePopover() {
  activePopoverBlock = null;
  $('popover').hidden = true;
}

function clearSearchHitHighlight() {
  if (searchHitTimer) {
    clearTimeout(searchHitTimer);
    searchHitTimer = null;
  }
  if (searchHitEl) {
    searchHitEl.classList.remove('search-hit');
    searchHitEl = null;
  }
}

function findOverlayBlockEl(blockId) {
  const layer = $('overlay');
  if (!layer) return null;
  const targetId = String(blockId);
  for (const node of layer.querySelectorAll('.blk')) {
    if (node.dataset.blockId === targetId) return node;
  }
  return null;
}

function highlightBlockElement(blockId) {
  clearSearchHitHighlight();
  const el = findOverlayBlockEl(blockId);
  if (!el) return false;
  void el.offsetWidth;
  el.classList.add('search-hit');
  searchHitEl = el;
  try {
    el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  } catch {
    el.scrollIntoView();
  }
  searchHitTimer = setTimeout(() => {
    if (searchHitEl === el) {
      el.classList.remove('search-hit');
      searchHitEl = null;
    }
    searchHitTimer = null;
  }, 1800);
  return true;
}

function setActiveSearchIndex(nextIdx, { scroll = true } = {}) {
  const resultsEl = $('searchResults');
  if (!resultsEl || !searchHits.length) return;
  const len = searchHits.length;
  activeSearchIdx = ((nextIdx % len) + len) % len;
  const items = resultsEl.querySelectorAll('.search-hit-item');
  items.forEach((btn, idx) => {
    const isActive = idx === activeSearchIdx;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
    if (isActive && scroll) {
      try { btn.scrollIntoView({ block: 'nearest' }); } catch {}
    }
  });
}

function renderSearchResults() {
  const resultsEl = $('searchResults');
  const metaEl = $('searchMeta');
  const inputEl = $('searchInput');
  if (!resultsEl || !metaEl || !inputEl) return;

  const rawQuery = inputEl.value || '';
  const pageCount = searchIndexMap ? searchIndexMap.size : 0;
  const pageWord = pageCount === 1 ? 'cached page' : 'cached pages';
  const isIndexing = appLifecycle.search.phase === 'indexing';

  if (isIndexing && pageCount === 0) {
    metaEl.textContent = 'Indexing cached pages…';
    resultsEl.replaceChildren();
    searchHits = [];
    activeSearchIdx = 0;
    return;
  }

  const hits = searchIndexMap ? searchDocumentPages(searchIndexMap, rawQuery) : [];
  searchHits = hits;
  activeSearchIdx = 0;

  if (!rawQuery.trim()) {
    metaEl.textContent = pageCount > 0
      ? `Type to search ${pageCount} ${pageWord}`
      : 'No cached pages yet — translate a page to index it';
    resultsEl.replaceChildren();
    return;
  }

  if (!hits.length) {
    metaEl.textContent = isIndexing
      ? 'Searching cached pages…'
      : `No matches in ${pageCount} ${pageWord}`;
    resultsEl.replaceChildren();
    return;
  }

  const hitWord = hits.length === 1 ? 'hit' : 'hits';
  metaEl.textContent = `${hits.length} ${hitWord} · ${pageCount} ${pageWord}`;

  const frag = document.createDocumentFragment();
  hits.forEach((hit, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `search-hit-item${idx === 0 ? ' active' : ''}`;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
    btn.dataset.page = String(hit.page);
    btn.dataset.blockId = String(hit.blockId);

    const top = document.createElement('span');
    top.className = 'search-hit-top';

    const pagePill = document.createElement('span');
    pagePill.className = 'search-hit-page';
    pagePill.textContent = `Page ${hit.page}`;

    const badge = document.createElement('span');
    badge.className = `search-hit-badge ${hit.field === 'tr' ? 'is-tr' : 'is-src'}`;
    badge.textContent = hit.field === 'tr' ? 'TR' : 'ORIG';

    top.append(pagePill, badge);

    const snip = document.createElement('span');
    snip.className = 'search-hit-snippet';
    const before = hit.snippet.slice(0, hit.matchStart);
    const matched = hit.snippet.slice(hit.matchStart, hit.matchEnd);
    const after = hit.snippet.slice(hit.matchEnd);
    if (before) snip.appendChild(document.createTextNode(before));
    const mark = document.createElement('mark');
    mark.textContent = matched;
    snip.appendChild(mark);
    if (after) snip.appendChild(document.createTextNode(after));

    btn.append(top, snip);
    btn.addEventListener('mouseenter', () => setActiveSearchIndex(idx, { scroll: false }));
    btn.addEventListener('click', () => jumpToSearchHit(hit));
    frag.appendChild(btn);
  });
  resultsEl.replaceChildren(frag);
}

function refreshSearchIndex() {
  const r0 = getReader();
  if (!doc || !r0.docId || appLifecycle.docLoad.phase === 'loading') {
    searchIndexMap = new Map();
    searchIndexPromise = Promise.resolve(searchIndexMap);
    renderSearchResults();
    return searchIndexPromise;
  }
  const activeDocId = r0.docId;
  const activePageVersion = r0.pageVersion;
  const modeKey = modeCacheKey();
  dispatchApp({ type: 'START_SEARCH_INDEX', docId: activeDocId, pageVersion: activePageVersion });
  if (appLifecycle.search.phase !== 'indexing' || appLifecycle.search.docId !== activeDocId) {
    searchIndexMap = new Map();
    searchIndexPromise = Promise.resolve(searchIndexMap);
    renderSearchResults();
    return searchIndexPromise;
  }
  const myBuildToken = appLifecycle.search.buildToken;
  const isBuildCurrent = () => {
    const r = getReader();
    return (
      appLifecycle.search.phase === 'indexing' &&
      appLifecycle.search.buildToken === myBuildToken &&
      appLifecycle.search.docId === activeDocId &&
      appLifecycle.docLoad.docId === activeDocId &&
      r.docId === activeDocId &&
      r.pageVersion === activePageVersion &&
      modeCacheKey() === modeKey &&
      !!doc
    );
  };

  const seedOverrides = appLifecycle.session.overrides;
  const seed = new Map();
  for (const p of [...pageState.keys()]) {
    const mem = pageState.peek(p);
    if (!mem?.blocks?.length) continue;
    seed.set(p, { blocks: applyOverridesToBlocks(mem.blocks, p, seedOverrides) });
  }
  searchIndexMap = seed;
  renderSearchResults();

  const p = (async () => {
    try {
      const merged = new Map();
      const storedPages = await readAllPageBlocks(activeDocId, modeKey).catch(() => null);
      if (!isBuildCurrent()) return merged;

      if (storedPages instanceof Map) {
        const pageNums = [...storedPages.keys()].sort((a, b) => a - b);
        const toRestore = [];
        for (const pageNum of pageNums) {
          if (pageState.has(pageNum)) continue;
          const st = storedPages.get(pageNum);
          if (!st?.blocks?.length) continue;
          toRestore.push([pageNum, st.blocks]);
        }
        if (toRestore.length) {
          const restoredMap = await restoreCachedTranslationsForPages(toRestore);
          if (!isBuildCurrent()) return merged;
          for (const [pageNum, restored] of restoredMap.entries()) {
            merged.set(pageNum, { blocks: restored.blocks });
          }
        }
      }

      const curOverrides = appLifecycle.session.overrides;
      for (const pageNum of [...pageState.keys()]) {
        const mem = pageState.peek(pageNum);
        if (!mem?.blocks?.length) continue;
        merged.set(pageNum, { blocks: applyOverridesToBlocks(mem.blocks, pageNum, curOverrides) });
      }

      if (!isBuildCurrent()) return merged;
      searchIndexMap = merged;
      dispatchApp({
        type: 'COMMIT_SEARCH_INDEX',
        buildToken: myBuildToken,
        docId: activeDocId,
        pageVersion: activePageVersion,
      });
      renderSearchResults();
      return merged;
    } catch (err) {
      if (err?.isInvariant) throw err;
      dispatchApp({ type: 'FAIL_SEARCH_INDEX', buildToken: myBuildToken });
      renderSearchResults();
      return searchIndexMap || new Map();
    }
  })();

  searchIndexPromise = p;
  return p;
}

function closeSearchModal() {
  dispatchApp({ type: 'CLOSE_SEARCH' });
  searchIndexMap = null;
  searchIndexPromise = null;
  searchHits = [];
  activeSearchIdx = 0;
  const modal = $('searchModal');
  if (modal) modal.hidden = true;
  const btn = $('btnSearch');
  if (btn) {
    btn.classList.remove('active');
    btn.setAttribute('aria-expanded', 'false');
  }
  const input = $('searchInput');
  if (input && document.activeElement === input) input.blur();
}

function openSearchModal() {
  if (!doc || !appLifecycle.docLoad.docId || appLifecycle.docLoad.phase === 'loading') return;
  closeDrawer();
  const help = $('helpModal');
  if (help) help.hidden = true;
  hidePopover();
  dispatchApp({ type: 'OPEN_SEARCH' });
  const modal = $('searchModal');
  if (modal) modal.hidden = false;
  const btn = $('btnSearch');
  if (btn) {
    btn.classList.add('active');
    btn.setAttribute('aria-expanded', 'true');
  }
  const input = $('searchInput');
  if (input) {
    input.focus();
    input.select();
  }
  refreshSearchIndex();
}

async function jumpToSearchHit(hit) {
  const r0 = getReader();
  if (!hit || !doc || !r0.docId) return;
  closeSearchModal();
  const alreadyOnPage = r0.currentPage === hit.page;
  const existingEl = alreadyOnPage ? findOverlayBlockEl(hit.blockId) : null;
  if (!alreadyOnPage || !existingEl) {
    await showPage(hit.page, { allowAuto: false });
  }
  if (appLifecycle.session.currentPage !== hit.page) return;
  highlightBlockElement(hit.blockId);
}

async function hasCachedLocalWeights() {
  try {
    if (!('caches' in self)) return false;
    const rev = typeof LOCAL_MODEL?.revision === 'string' ? LOCAL_MODEL.revision.trim().toLowerCase() : '';
    invariant(/^[0-9a-f]{40}$/.test(rev), 'LOCAL_MODEL.revision must be a 40-char lowercase hex commit SHA');
    const modelLower = String(LOCAL_MODEL?.hf || '').toLowerCase();
    const revSegment = `/resolve/${rev}/`;
    const names = await caches.keys();
    if (!names.includes('transformers-cache')) return false;
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    let hasShard0 = false;
    let hasShard1 = false;
    for (const r of keys) {
      const url = String(r?.url || '').toLowerCase();
      if (!url.includes(modelLower)) continue;
      const pathOnly = url.split(/[?#]/, 1)[0];
      if (!pathOnly.includes(revSegment)) continue;
      if (pathOnly.endsWith('/model_q4.onnx_data')) hasShard0 = true;
      else if (pathOnly.endsWith('/model_q4.onnx_data_1')) hasShard1 = true;
      if (hasShard0 && hasShard1) return true;
    }
    return false;
  } catch (err) {
    if (err?.isInvariant) throw err;
    return false;
  }
}

async function openConfirmGate({ kind, navSeq, signal = null, statusText, noticeText, actions }) {
  if (signal?.aborted) return { choice: 'abort', token: null };
  dispatchApp({ type: 'OPEN_CONFIRM', kind, navSeq });
  if (appLifecycle.confirmGate.kind !== kind) return { choice: 'abort', token: null };
  const gateToken = appLifecycle.confirmGate.token;
  stopActivity();
  setStatus(statusText);
  const choice = await new Promise((resolve) => {
    let settled = false;
    const finish = (v) => {
      if (settled) return;
      settled = true;
      if (activeConfirmAbort === onAbort) activeConfirmAbort = null;
      if (signal) signal.removeEventListener('abort', onSignalAbort);
      resolve(v);
    };
    const onAbort = () => {
      hideNotice();
      finish('abort');
    };
    const onSignalAbort = () => {
      hideNotice();
      finish('abort');
    };
    activeConfirmAbort = onAbort;
    if (signal) signal.addEventListener('abort', onSignalAbort, { once: true });
    showNotice(noticeText, {
      actions: actions.map((a) => ({
        label: a.label,
        primary: a.primary,
        onClick: () => {
          a.beforeResolve?.();
          finish(a.value);
        },
      })),
    });
  });
  return { choice, token: gateToken };
}

async function ensureLocalModelReady({ signal = null, navSeq = appLifecycle.pageOp.navSeq } = {}) {
  if (
    cfg.provider !== 'local' ||
    appLifecycle.confirmGate.localConfirmed ||
    shouldKeepWorkerOnCancel(appLifecycle) ||
    isLocalWorkerReady()
  ) return;
  if (signal?.aborted) throw new Error('Cancelled');
  if (!navigator.gpu) {
    throw new Error('WebGPU is unavailable in this browser — switch to an API provider in Settings (0 GB disk).');
  }
  try { navigator.storage?.persist?.().catch?.(() => {}); } catch {}
  if (await hasCachedLocalWeights()) {
    if (signal?.aborted) throw new Error('Cancelled');
    dispatchApp({ type: 'MARK_CONFIRMED', kind: 'local' });
    return;
  }
  if (signal?.aborted) throw new Error('Cancelled');
  const { choice, token } = await openConfirmGate({
    kind: 'local',
    navSeq,
    signal,
    statusText: 'Confirm local model download',
    noticeText: 'First-time local model download (~3.0 GB): TranslateGemma 4B runs privately in WebGPU and caches in browser storage (needs ≥ 6 GB free disk; first shader compile takes ~15–40 s).',
    actions: [
      { label: 'Download & Translate', primary: true, value: 'download' },
      {
        label: 'Use API key instead (0 GB)',
        value: 'api',
        beforeResolve: () => {
          if (canMutateConfig(appLifecycle)) {
            cfg.provider = 'api';
            syncSettingsUI();
            openDrawer('apiKey');
          }
        },
      },
      { label: 'Cancel', value: 'cancel' },
    ],
  });
  if (choice === 'abort' || signal?.aborted || appLifecycle.confirmGate.token !== token) {
    if (token !== null && appLifecycle.confirmGate.token === token) {
      dispatchApp({ type: 'CANCEL_CONFIRM', token });
    }
    throw new Error('Cancelled');
  }
  if (choice === 'api') {
    dispatchApp({ type: 'RESOLVE_CONFIRM', token, accepted: false, nextPhase: 'idle' });
    throw new Error('SwitchedToApi');
  }
  if (choice !== 'download') {
    dispatchApp({ type: 'RESOLVE_CONFIRM', token, accepted: false, nextPhase: 'idle' });
    throw new Error('Cancelled');
  }
  dispatchApp({ type: 'RESOLVE_CONFIRM', token, accepted: true, nextPhase: 'translating' });
}

async function ensureDeepLayoutReady({ silent = false, signal = null, navSeq = appLifecycle.pageOp.navSeq, opStamp = null } = {}) {
  if (!cfg.deepLayout) return { useDeep: false, modeKeyChanged: false };
  if (typeof window.__pdfTranslatorDiag?.layoutDetector === 'function') return { useDeep: true, modeKeyChanged: false };
  if (appLifecycle.confirmGate.heronConfirmed) return { useDeep: true, modeKeyChanged: false };
  if (await hasCachedLayoutModels()) {
    if (signal?.aborted) throw new Error('Cancelled');
    dispatchApp({ type: 'MARK_CONFIRMED', kind: 'heron' });
    return { useDeep: true, modeKeyChanged: false };
  }
  if (signal?.aborted) throw new Error('Cancelled');
  if (silent) return { useDeep: false, modeKeyChanged: false };
  try { navigator.storage?.persist?.().catch?.(() => {}); } catch {}
  const { choice, token } = await openConfirmGate({
    kind: 'heron',
    navSeq,
    signal,
    statusText: 'Confirm deep layout model download',
    noticeText: 'First-time deep scan layout download (~171 MB): Docling Heron ONNX runs locally in your browser and caches for reuse on complex multi-figure scans.',
    actions: [
      { label: 'Download & Use Deep Layout', primary: true, value: 'download' },
      { label: 'Use Standard Layout', value: 'decline' },
    ],
  });
  if (choice === 'abort' || signal?.aborted || appLifecycle.confirmGate.token !== token) {
    if (token !== null && appLifecycle.confirmGate.token === token) {
      dispatchApp({ type: 'CANCEL_CONFIRM', token });
    }
    throw new Error('Cancelled');
  }
  if (choice !== 'download') {
    if (opStamp && shouldAbortPageOp(appLifecycle, opStamp)) {
      throw new Error('Cancelled');
    }
    cfg.deepLayout = false;
    if ($('chkDeepLayout')) $('chkDeepLayout').checked = false;
    const nextModeKey = modeCacheKey();
    dispatchApp({ type: 'RESOLVE_CONFIRM', token, accepted: false, nextPhase: 'extracting', nextModeKey });
    if (opStamp) opStamp.modeKey = nextModeKey;
    saveDocMetaNow().catch(() => {});
    return { useDeep: false, modeKeyChanged: true };
  }
  dispatchApp({ type: 'RESOLVE_CONFIRM', token, accepted: true, nextPhase: 'extracting' });
  return { useDeep: true, modeKeyChanged: false };
}

function enrichTextContentStyles(tc, pdfPage) {
  if (!tc?.styles || !pdfPage?.commonObjs) return tc;
  for (const [loadedName, st] of Object.entries(tc.styles)) {
    if (!st || typeof st !== 'object') continue;
    try {
      if (!pdfPage.commonObjs.has(loadedName)) continue;
      const fo = pdfPage.commonObjs.get(loadedName);
      if (!fo) continue;
      if (typeof fo.name === 'string' && fo.name) st.fontName = fo.name;
      if (typeof fo.bold === 'boolean') st.bold = fo.bold;
      if (typeof fo.italic === 'boolean') st.italic = fo.italic;
      if (typeof fo.isMonospace === 'boolean') st.isMonospace = fo.isMonospace;
    } catch {}
  }
  return tc;
}

async function extractPage(n, { silent = false, signal = null, opStamp = null, prefetchStamp = null } = {}) {
  invariant(Number.isInteger(n) && n >= 1, 'extractPage requires positive integer page number');
  if (signal?.aborted) throw new Error('Cancelled');
  const r0 = getReader();
  const activeDocId = opStamp ? opStamp.docId : (prefetchStamp ? prefetchStamp.docId : r0.docId);
  const activePageVersion = opStamp ? opStamp.pageVersion : (prefetchStamp ? prefetchStamp.pageVersion : r0.pageVersion);
  let activeModeKey = opStamp ? opStamp.modeKey : (prefetchStamp ? prefetchStamp.modeKey : modeCacheKey());
  const snapForceOcr = cfg.forceOcr;
  const snapDeepLayout = cfg.deepLayout;
  const snapPreserveTech = cfg.preserveTechnical;
  const snapSourceLang = cfg.sourceLang;
  const targetDoc = doc;

  const canCommit = () => {
    if (signal?.aborted || !targetDoc || doc !== targetDoc) return false;
    const curModeKey = modeCacheKey();
    if (opStamp) {
      return canCommitExtract(appLifecycle, opStamp, curModeKey);
    }
    const r = getReader();
    if (prefetchStamp) {
      return (
        appLifecycle.prefetch.phase === 'running' &&
        appLifecycle.prefetch.token === prefetchStamp.token &&
        appLifecycle.docLoad.phase !== 'loading' &&
        appLifecycle.docLoad.docId === prefetchStamp.docId &&
        r.docId === prefetchStamp.docId &&
        r.pageVersion === prefetchStamp.pageVersion &&
        prefetchStamp.modeKey === curModeKey
      );
    }
    return (
      appLifecycle.docLoad.phase !== 'loading' &&
      appLifecycle.docLoad.docId === activeDocId &&
      r.docId === activeDocId &&
      r.pageVersion === activePageVersion &&
      activeModeKey === curModeKey
    );
  };

  if (!canCommit()) throw new Error('Cancelled');
  const cached = await readPageBlocks(activeDocId, n, activeModeKey);
  if (!canCommit()) throw new Error('Cancelled');
  if (cached?.blocks) return cached;

  const pdfPage = await targetDoc.getPage(n);
  let c = null;
  try {
    if (!canCommit()) throw new Error('Cancelled');
    const rendered = await renderOcrCanvas(pdfPage);
    c = rendered.canvas;
    const vp1 = rendered.vp1;
    if (!canCommit()) throw new Error('Cancelled');
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
    const sx = c.width / vp1.width;
    const sy = c.height / vp1.height;

    let mode = 'pdf';
    let blocks = [];
    if (!snapForceOcr) {
      const tc = await pdfPage.getTextContent();
      if (!canCommit()) throw new Error('Cancelled');
      enrichTextContentStyles(tc, pdfPage);
      const opList = await pdfPage.getOperatorList().catch(() => null);
      if (!canCommit()) throw new Error('Cancelled');
      const hasFullPageImage = detectFullPageImage(opList, vp1.width, vp1.height, pdfjsLib.OPS);
      const hasInvisibleOcrLayer = detectInvisibleOcrLayer(opList, pdfjsLib.OPS);
      const clusterSpan = telemetry.startSpan('layout.cluster');
      let res;
      try {
        res = extractDigitalBlocks(tc, vp1, {
          hasFullPageImage,
          hasInvisibleOcrLayer,
          preserveTechnical: snapPreserveTech,
        });
      } finally {
        clusterSpan.end();
      }
      if (res.isDigital) blocks = res.blocks;
      else mode = 'ocr';
    } else {
      mode = 'ocr';
    }

    let usedDeepLayoutFallback = false;
    if (mode === 'ocr') {
      const injectedDetector = typeof window.__pdfTranslatorDiag?.layoutDetector === 'function'
        ? window.__pdfTranslatorDiag.layoutDetector
        : null;
      let runDeepLayout = false;
      if (snapDeepLayout) {
        if (injectedDetector) {
          runDeepLayout = true;
        } else {
          const readyRes = await ensureDeepLayoutReady({
            silent,
            signal,
            navSeq: opStamp ? opStamp.navSeq : appLifecycle.pageOp.navSeq,
            opStamp,
          });
          if (readyRes.modeKeyChanged) {
            activeModeKey = opStamp ? opStamp.modeKey : modeCacheKey();
            if (!canCommit()) throw new Error('Cancelled');
            const cachedStd = await readPageBlocks(activeDocId, n, activeModeKey);
            if (!canCommit()) throw new Error('Cancelled');
            if (cachedStd?.blocks) return cachedStd;
          }
          if (!canCommit()) throw new Error('Cancelled');
          runDeepLayout = readyRes.useDeep;
          if (!runDeepLayout && silent && snapDeepLayout) {
            throw new Error('Cancelled');
          }
        }
      }
      if (!silent) {
        startActivity(runDeepLayout ? `Page ${n}: scanning OCR + deep layout…` : `Page ${n}: scanning with PP-OCRv6…`);
      }
      const prepSpan = telemetry.startSpan('ocr.preprocess');
      let prep;
      try {
        prep = preprocessForOcr(rgba, c.width, c.height);
      } finally {
        prepSpan.end();
      }
      let ocrInput;
      if (prep?.applied && prep.data?.length === rgba.length) {
        const isOwnedView = prep.data instanceof Uint8ClampedArray &&
          prep.data.buffer !== rgba.buffer &&
          prep.data.byteOffset === 0 &&
          prep.data.byteLength === prep.data.buffer.byteLength;
        const clamped = isOwnedView ? prep.data : new Uint8ClampedArray(prep.data);
        ocrInput = {
          data: clamped,
          width: c.width,
          height: c.height,
          transferBuffer: true,
        };
      } else {
        ocrInput = {
          data: rgba,
          width: c.width,
          height: c.height,
          transferBuffer: false,
        };
      }
      const ocrPromise = (async () => {
        const span = telemetry.startSpan('ocr.detect');
        try {
          return await ocrCanvas(ocrInput, snapSourceLang, {
            priority: silent ? 'low' : 'high',
            signal,
            onStatus: silent ? null : (msg) => startActivity(msg),
          });
        } finally {
          span.end();
        }
      })();
      const layoutPromise = runDeepLayout
        ? (async () => {
            const span = telemetry.startSpan('layout.heron');
            try {
              const detected = await detectLayoutRegions(
                { data: rgba, width: c.width, height: c.height },
                vp1.width,
                vp1.height,
                {
                  priority: silent ? 'low' : 'high',
                  signal,
                  copyBuffer: true,
                  detector: injectedDetector || undefined,
                  onStatus: silent ? null : (msg) => startActivity(msg),
                  onProgress: silent ? null : (info) => {
                    const loaded = Number(info?.loaded) || 0;
                    const total = Number(info?.total) || 0;
                    if (total > 0) {
                      const pct = Math.min(100, Math.round((loaded / total) * 100));
                      const mb = (v) => Math.round(v / 1048576);
                      startActivity(`Downloading layout model ${pct}% (${mb(loaded)} / ${mb(total)} MB)`, pct);
                    } else if (loaded > 0) {
                      startActivity(`Downloading layout model (${Math.round(loaded / 1048576)} MB)…`);
                    }
                  },
                }
              );
              return {
                regions: Array.isArray(detected) && detected.length > 0 ? detected : null,
                fallback: false,
              };
            } catch {
              return { regions: null, fallback: true };
            } finally {
              span.end();
            }
          })()
        : Promise.resolve({ regions: null, fallback: false });

      const [raw, layoutRes] = await Promise.all([ocrPromise, layoutPromise]);
      if (!canCommit()) throw new Error('Cancelled');
      const layoutRegions = layoutRes.regions;
      usedDeepLayoutFallback = layoutRes.fallback;
      const isDark = (pxBox) => sampleBlockColors(rgba, c.width, c.height, pxBox, { preferSides: true }).dark;
      const clusterSpan = telemetry.startSpan('layout.cluster');
      try {
        blocks = groupOcrItems(raw, c.width, c.height, vp1.width, vp1.height, isDark, {
          layoutRegions,
          preserveTechnical: snapPreserveTech,
        });
      } finally {
        clusterSpan.end();
      }
    }

    for (const b of blocks) {
      const lineBoxesPx = (b.lines || []).map((l) => ({
        x: l.x * sx, y: l.y * sy, w: l.w * sx, h: l.h * sy,
      }));
      b.bg = sampleBlockColors(rgba, c.width, c.height, {
        x: b.box.x * sx, y: b.box.y * sy, w: b.box.w * sx, h: b.box.h * sy,
      }, { preferSides: b.kind === 'label', lineBoxesPx });
    }
    harmonizeBlockWeights(blocks);

    const record = { mode, blocks };
    if (!canCommit()) throw new Error('Cancelled');
    if (!usedDeepLayoutFallback) {
      await writePageBlocks(activeDocId, n, activeModeKey, record);
    }
    return record;
  } finally {
    if (c) releaseCanvas(c, { countOcr: true });
    cleanupPdfPage(pdfPage);
  }
}

async function restoreCachedTranslationsForPages(pageEntries) {
  const outMap = new Map();
  if (!Array.isArray(pageEntries) || pageEntries.length === 0) return outMap;
  const uniqueKeys = [];
  const keySet = new Set();
  const pageKeyLists = [];
  for (let i = 0; i < pageEntries.length; i++) {
    const [pageNum, blocks] = pageEntries[i];
    const list = Array.isArray(blocks) ? blocks : [];
    const keys = new Array(list.length);
    for (let j = 0; j < list.length; j++) {
      const b = list[j];
      if (!b || b.preserve) {
        keys[j] = null;
        continue;
      }
      const k = translationKeySync(b.text);
      keys[j] = k;
      if (!keySet.has(k)) {
        keySet.add(k);
        uniqueKeys.push(k);
      }
    }
    pageKeyLists.push({ pageNum, list, keys });
  }
  const cachedMap = uniqueKeys.length ? await readTranslationsBatch(uniqueKeys) : new Map();
  const curOverrides = appLifecycle.session.overrides;
  for (let i = 0; i < pageKeyLists.length; i++) {
    const { pageNum, list, keys } = pageKeyLists[i];
    const raw = new Array(list.length);
    for (let j = 0; j < list.length; j++) {
      const b = list[j];
      const k = keys[j];
      if (!k) {
        raw[j] = { ...b, tr: '' };
      } else {
        const val = cachedMap.has(k) ? cachedMap.get(k) : null;
        raw[j] = { ...b, tr: val !== null ? cleanOutput(val) : '' };
      }
    }
    const out = applyOverridesToBlocks(raw, pageNum, curOverrides);
    let hits = 0;
    for (let j = 0; j < out.length; j++) {
      const b = out[j];
      if (!b.preserve && !b.hidden && b.tr) hits++;
    }
    outMap.set(pageNum, { blocks: out, hits });
  }
  return outMap;
}

async function restoreCachedTranslations(blocks, pageNum = appLifecycle.session.currentPage) {
  const res = await restoreCachedTranslationsForPages([[pageNum, blocks]]);
  return res.get(pageNum) || { blocks: [], hits: 0 };
}

function buildPageContext(blocks) {
  if (!blocks?.length) return '';
  const parts = [];
  let total = 0;
  for (const b of blocks) {
    if (b?.preserve || b?.hidden) continue;
    const t = String(b?.text || '').replace(/\s+/g, ' ').trim();
    if (!t) continue;
    const slice = t.length > 140 ? `${t.slice(0, 140)}…` : t;
    if (total + slice.length > 260 && parts.length > 0) break;
    parts.push(slice);
    total += slice.length + 3;
    if (parts.length >= 2) break;
  }
  return parts.join(' | ');
}

async function translateBlocksForPage(n, {
  forceSingleBlock = null,
  silent = false,
  signal = null,
  shouldStop = null,
  opStamp = null,
  prefetchStamp = null,
} = {}) {
  const stopCheck = () => Boolean(
    signal?.aborted ||
    (shouldStop ? shouldStop() : (opStamp ? shouldAbortPageOp(appLifecycle, opStamp) : false))
  );
  const extracted = await extractPage(n, { silent, signal, opStamp, prefetchStamp });
  if (stopCheck()) throw new Error('Cancelled');
  if (!silent && opStamp && appLifecycle.pageOp.opToken === opStamp.opToken) {
    dispatchApp({ type: 'SET_PAGE_OP_PHASE', opToken: opStamp.opToken, phase: 'translating' });
  }
  const blocks = applyOverridesToBlocks(extracted.blocks, n, appLifecycle.session.overrides);
  if (!blocks.length) {
    if (!silent && (!opStamp || canCommitExtract(appLifecycle, opStamp, modeCacheKey()))) {
      setPageState(n, { mode: extracted.mode, blocks: [] });
    }
    return { mode: extracted.mode, blocks: [], hits: 0, translated: 0 };
  }

  const blockKeys = new Array(blocks.length);
  const lookupKeys = [];
  const lookupSeen = new Set();
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.preserve) {
      blockKeys[i] = null;
      continue;
    }
    const key = translationKeySync(b.text);
    blockKeys[i] = key;
    const force = forceSingleBlock && b.id === forceSingleBlock.id;
    const needsLookup = b.hidden
      ? !b.userEdited
      : (!force && !b.userEdited);
    if (needsLookup && !lookupSeen.has(key)) {
      lookupSeen.add(key);
      lookupKeys.push(key);
    }
  }
  const cachedMap = lookupKeys.length ? await readTranslationsBatch(lookupKeys) : new Map();
  if (stopCheck()) throw new Error('Cancelled');

  let hits = 0;
  let translated = 0;
  const workGroups = [];
  const byText = new Map();
  const pendingWrites = new Map();

  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.preserve) {
      b.tr = '';
      continue;
    }
    const key = blockKeys[i];
    if (b.hidden) {
      if (!b.userEdited) {
        const cachedHidden = cachedMap.has(key) ? cachedMap.get(key) : null;
        b.tr = cachedHidden !== null ? cleanOutput(cachedHidden) : '';
      }
      continue;
    }
    const force = forceSingleBlock && b.id === forceSingleBlock.id;
    if (b.userEdited && !force) {
      hits++;
      continue;
    }
    const cached = !force && cachedMap.has(key) ? cachedMap.get(key) : null;
    if (cached !== null) {
      b.tr = cleanOutput(cached);
      hits++;
      continue;
    }
    const fastHit = lookupGlossaryExact(b.text, glossaryEntries);
    if (fastHit !== null) {
      b.tr = fastHit;
      pendingWrites.set(key, fastHit);
      translated++;
      continue;
    }
    let grp = byText.get(b.text);
    if (!grp) {
      grp = { text: b.text, key, blocks: [] };
      byText.set(b.text, grp);
      workGroups.push(grp);
    }
    grp.blocks.push(b);
  }

  if (stopCheck()) {
    if (pendingWrites.size > 0) await writeTranslationsBatch([...pendingWrites.entries()]);
    throw new Error('Cancelled');
  }
  if (!silent && n === appLifecycle.session.currentPage) drawOverlay(blocks);

  if (workGroups.length && cfg.provider === 'local') {
    if (silent && !shouldKeepWorkerOnCancel(appLifecycle) && !isLocalWorkerReady()) {
      if (pendingWrites.size > 0) await writeTranslationsBatch([...pendingWrites.entries()]);
      return { mode: extracted.mode, blocks, hits, translated };
    }
    if (!silent) {
      await ensureLocalModelReady({ signal, navSeq: opStamp ? opStamp.navSeq : appLifecycle.pageOp.navSeq });
      if (stopCheck()) {
        if (pendingWrites.size > 0) await writeTranslationsBatch([...pendingWrites.entries()]);
        throw new Error('Cancelled');
      }
    }
  }

  let doneGroups = 0;
  const totalGroups = workGroups.length;

  try {
    if (totalGroups > 0) {
      const trSpan = telemetry.startSpan('translate.batch');
      try {
        if (cfg.provider === 'api' && !forceSingleBlock && totalGroups > 1) {
          if (stopCheck()) throw new Error('Cancelled');
          const pageContext = buildPageContext(blocks);
          const recorded = new Set();
          const applyGroupResult = (idx, rawTr) => {
            const grp = workGroups[idx];
            if (!grp || recorded.has(idx) || stopCheck()) return;
            recorded.add(idx);
            const clean = cleanOutput(rawTr);
            doneGroups++;
            for (const b of grp.blocks) {
              b.tr = clean;
              translated++;
              if (!silent && n === appLifecycle.session.currentPage && !stopCheck()) {
                upsertBlockEl(b, dispScale(), { streaming: false });
              }
            }
            if (!silent) {
              const pct = Math.round((doneGroups / Math.max(1, totalGroups)) * 100);
              currentBlockLabel = `Page ${n} (${extracted.mode.toUpperCase()}): translating ${Math.min(totalGroups, doneGroups + 1)} / ${totalGroups}…`;
              currentBlockPct = pct;
              if (doneGroups < totalGroups) startActivity(currentBlockLabel, pct);
            }
          };

          if (!silent) {
            currentBlockLabel = `Page ${n} (${extracted.mode.toUpperCase()}): translating 1 / ${totalGroups}…`;
            currentBlockPct = Math.round((0.5 / Math.max(1, totalGroups)) * 100);
            startActivity(currentBlockLabel, currentBlockPct);
          }

          const batchInputs = workGroups.map((g) => ({ text: g.text }));
          const results = await translateBatch(batchInputs, cfg, glossaryEntries, {
            signal,
            concurrency: API_CONCURRENCY,
            pageContext,
            onBlockDone: (idx, tr) => applyGroupResult(idx, tr),
          });

          if (stopCheck()) throw new Error('Cancelled');
          for (let i = 0; i < workGroups.length; i++) {
            const rawTr = results?.[i] ?? '';
            applyGroupResult(i, rawTr);
            const finalTr = workGroups[i].blocks[0]?.tr ?? cleanOutput(rawTr);
            pendingWrites.set(workGroups[i].key, finalTr);
          }
        } else {
          const concurrency = cfg.provider === 'api' ? API_CONCURRENCY : 1;
          await runConcurrentPool(workGroups, concurrency, async (grp, _idx, poolSignal) => {
            const effSignal = poolSignal || signal;
            if (stopCheck() || effSignal?.aborted) throw new Error('Cancelled');
            const idxNow = Math.min(totalGroups, doneGroups + 1);
            if (!silent) {
              const pct = Math.round(((doneGroups + 0.5) / Math.max(1, totalGroups)) * 100);
              currentBlockLabel = `Page ${n} (${extracted.mode.toUpperCase()}): translating ${idxNow} / ${totalGroups}…`;
              currentBlockPct = pct;
              const indet = cfg.provider === 'local' && !shouldKeepWorkerOnCancel(appLifecycle) && !isLocalWorkerReady();
              startActivity(currentBlockLabel, indet ? null : pct);
            }

            const tr = await translateText(grp.text, cfg, glossaryEntries, {
              signal: effSignal,
              onToken: silent ? null : (partial) => {
                if (n !== appLifecycle.session.currentPage || stopCheck() || effSignal?.aborted) return;
                const k = dispScale();
                for (const b of grp.blocks) {
                  b.tr = partial;
                  upsertBlockEl(b, k, { streaming: true });
                }
              },
            });

            pendingWrites.set(grp.key, tr);
            doneGroups++;
            for (const b of grp.blocks) {
              b.tr = tr;
              translated++;
              if (!silent && n === appLifecycle.session.currentPage && !stopCheck()) {
                upsertBlockEl(b, dispScale(), { streaming: false });
              }
            }
            if (!silent) {
              const pct = Math.round((doneGroups / Math.max(1, totalGroups)) * 100);
              currentBlockLabel = `Page ${n} (${extracted.mode.toUpperCase()}): translating ${Math.min(totalGroups, doneGroups + 1)} / ${totalGroups}…`;
              currentBlockPct = pct;
              if (doneGroups < totalGroups) startActivity(currentBlockLabel, pct);
            }
          }, signal || stopCheck);
        }
      } finally {
        trSpan.end();
      }
    }
  } finally {
    if (pendingWrites.size > 0) {
      await writeTranslationsBatch([...pendingWrites.entries()]);
    }
  }

  if (stopCheck()) throw new Error('Cancelled');
  if (!silent) {
    if (opStamp && !canCommitExtract(appLifecycle, opStamp, modeCacheKey())) {
      throw new Error('Cancelled');
    }
    currentBlockLabel = '';
    currentBlockPct = null;
    setPageState(n, { mode: extracted.mode, blocks });
    dispatchApp({ type: 'MARK_PAGE_DIRTY', pageVersion: appLifecycle.pageOp.pageVersion });
    if (n === appLifecycle.session.currentPage) harmonizeOverlayTiers(blocks, dispScale());
  }
  return { mode: extracted.mode, blocks, hits, translated };
}

function schedulePrefetch(nextPage, expectedNav) {
  cancelPrefetch();
  const r0 = getReader();
  if (
    !doc ||
    !r0.docId ||
    nextPage < 1 ||
    nextPage > r0.totalPages ||
    !canLoadDoc(appLifecycle) ||
    appLifecycle.docLoad.phase === 'loading'
  ) return;
  if (cfg.provider === 'local' && !shouldKeepWorkerOnCancel(appLifecycle) && !isLocalWorkerReady()) return;

  dispatchApp({ type: 'START_PREFETCH_TIMER', page: nextPage, navSeq: expectedNav });
  if (appLifecycle.prefetch.phase !== 'scheduled') return;
  const myToken = appLifecycle.prefetch.token;
  const activeDocId = r0.docId;
  const snapModeKey = modeCacheKey();
  const snapPageVersion = r0.pageVersion;

  prefetchTimer = setTimeout(async () => {
    prefetchTimer = null;
    if (
      appLifecycle.prefetch.phase !== 'scheduled' ||
      appLifecycle.prefetch.token !== myToken ||
      !isNavCurrent(appLifecycle, expectedNav) ||
      appLifecycle.session.translating ||
      !canLoadDoc(appLifecycle) ||
      appLifecycle.docLoad.docId !== activeDocId ||
      !doc
    ) return;
    const ctrl = new AbortController();
    prefetchCtrl = ctrl;
    dispatchApp({ type: 'FIRE_PREFETCH', token: myToken, navSeq: expectedNav });
    if (appLifecycle.prefetch.phase !== 'running' || appLifecycle.prefetch.token !== myToken) {
      if (prefetchCtrl === ctrl) prefetchCtrl = null;
      return;
    }
    const prefetchStamp = {
      token: myToken,
      docId: activeDocId,
      modeKey: snapModeKey,
      pageVersion: snapPageVersion,
    };
    try {
      await translateBlocksForPage(nextPage, {
        silent: true,
        signal: ctrl.signal,
        prefetchStamp,
        shouldStop: () => (
          appLifecycle.prefetch.phase !== 'running' ||
          appLifecycle.prefetch.token !== myToken ||
          !isNavCurrent(appLifecycle, expectedNav) ||
          appLifecycle.session.translating ||
          !canLoadDoc(appLifecycle) ||
          appLifecycle.docLoad.docId !== activeDocId
        ),
      });
    } catch (err) {
      if (err?.isInvariant) throw err;
    } finally {
      if (prefetchCtrl === ctrl) prefetchCtrl = null;
      dispatchApp({ type: 'FINISH_PREFETCH', token: myToken });
    }
  }, 400);
}

function showActionableError(prefix, err, { retryFn = null, suggestApi = false } = {}) {
  const msg = err?.message || String(err);
  if (msg === 'SwitchedToApi') {
    setStatus('Switched to API provider — enter your key in Settings');
    return;
  }
  if (msg === 'Cancelled' || err?.name === 'AbortError') {
    setStatus('Cancelled');
    return;
  }
  setStatus(`${prefix}: ${msg}`, 'err');
  const actions = [];
  if (retryFn) actions.push({ label: 'Retry', primary: true, onClick: retryFn });
  if (suggestApi) {
    actions.push({
      label: 'Open API Settings',
      onClick: () => {
        if (!canMutateConfig(appLifecycle)) return;
        cfg.provider = 'api';
        syncSettingsUI();
        openDrawer('apiKey');
      },
    });
  }
  actions.push({ label: 'Dismiss' });
  showNotice(`${prefix}: ${msg}`, { isError: true, actions });
}

function cancelPageOp() {
  if (isExportActive(appLifecycle) || appLifecycle.session.batchRunning) return;
  cancelPrefetch();
  const prevNav = appLifecycle.pageOp.navSeq;
  dispatchApp({ type: 'CANCEL_PAGE_OP' });
  invariant(
    appLifecycle.pageOp.navSeq === prevNav + 1 && !appLifecycle.session.translating,
    'cancelPageOp failed to advance navSeq and clear translating'
  );
  abortActiveTranslate();
  cancelTranslatorWork('Cancelled');
  stopActivity();
  updateChrome();
  setStatus('Cancelled');
}

function cancelBatchOp() {
  if (!appLifecycle.session.batchRunning || isExportActive(appLifecycle)) return;
  cancelPrefetch();
  dispatchApp({ type: 'CANCEL_BATCH_OP' });
  abortActiveTranslate();
  cancelTranslatorWork('Cancelled');
  setStatus('Cancelling batch…');
  updateChrome();
}

function cancelExportOp() {
  if (!canCancelExport(appLifecycle)) return;
  const { exportSeq, exportId } = appLifecycle.exportOp;
  dispatchApp({ type: 'EXPORT_CANCEL', exportSeq, exportId });
  abortActiveExport();
  startActivity('Cancelling export…');
  setStatus('Cancelling export…');
  updateChrome();
}

async function runTranslateCurrentPage() {
  const r0 = getReader();
  if (!doc || !r0.docId || r0.translating || !canLoadDoc(appLifecycle)) return;
  cancelPrefetch();
  hideNotice();
  const myNav = r0.navSeq;
  const targetPage = r0.currentPage;
  const activeDocId = r0.docId;
  const snapModeKey = modeCacheKey();
  const snapPageVersion = r0.pageVersion;
  dispatchApp({
    type: 'START_TRANSLATE',
    navSeq: myNav,
    phase: 'extracting',
    page: targetPage,
    docId: activeDocId,
    modeKey: snapModeKey,
    pageVersion: snapPageVersion,
  });
  if (!appLifecycle.session.translating || appLifecycle.pageOp.phase === 'idle') return;
  const opStamp = {
    opToken: appLifecycle.pageOp.opToken,
    docId: activeDocId,
    modeKey: snapModeKey,
    pageVersion: snapPageVersion,
    navSeq: myNav,
  };
  abortActiveTranslate();
  const ctrl = new AbortController();
  activeTranslateCtrl = ctrl;
  updateChrome();
  startActivity(`Page ${targetPage}: preparing…`);
  try {
    const res = await translateBlocksForPage(targetPage, {
      signal: ctrl.signal,
      opStamp,
      shouldStop: () => shouldAbortPageOp(appLifecycle, opStamp),
    });
    if (shouldAbortPageOp(appLifecycle, opStamp)) return;
    stopActivity();
    if (!res.blocks.length) setStatus(`Page ${targetPage} (${res.mode.toUpperCase()}) · no text detected`);
    else setStatus(`Page ${targetPage} (${res.mode.toUpperCase()}) · ${res.blocks.length} blocks (${res.hits} cached)`, 'ok');
    dispatchApp({ type: 'FINISH_PAGE_OP', opToken: opStamp.opToken });
    if (targetPage < appLifecycle.session.totalPages) schedulePrefetch(targetPage + 1, myNav);
  } catch (err) {
    if (!isNavCurrent(appLifecycle, myNav)) return;
    stopActivity();
    showActionableError('Translate failed', err, { retryFn: () => runTranslateCurrentPage(), suggestApi: true });
  } finally {
    if (activeTranslateCtrl === ctrl) activeTranslateCtrl = null;
    if (appLifecycle.pageOp.opToken === opStamp.opToken) {
      dispatchApp({ type: 'FINISH_PAGE_OP', opToken: opStamp.opToken });
    }
    if (isNavCurrent(appLifecycle, myNav)) {
      if (appLifecycle.session.translating) {
        dispatchApp({ type: 'FINISH_TRANSLATE', navSeq: myNav });
      }
      updateChrome();
    }
  }
}

async function showPage(n, { allowAuto = true } = {}) {
  if (!doc || !appLifecycle.docLoad.docId || !canLoadDoc(appLifecycle)) return;
  cancelPrefetch();
  hidePopover();
  clearSearchHitHighlight();
  if (appLifecycle.session.translating || appLifecycle.pageOp.phase !== 'idle' || appLifecycle.confirmGate.kind !== 'none') {
    abortActiveTranslate();
    cancelTranslatorWork('Cancelled');
    stopActivity();
  }

  dispatchApp({ type: 'NAVIGATE', page: n });
  const rNav = getReader();
  const myNav = rNav.navSeq;
  const targetPage = rNav.currentPage;
  const activeDocId = rNav.docId;
  const snapModeKey = modeCacheKey();
  const snapPageVersion = rNav.pageVersion;
  pageState.setPinned(targetPage);
  dispatchApp({
    type: 'START_PAGE_OP',
    phase: 'rendering',
    navSeq: myNav,
    page: targetPage,
    docId: activeDocId,
    modeKey: snapModeKey,
    pageVersion: snapPageVersion,
  });
  const renderOpToken = appLifecycle.pageOp.opToken;
  const renderStamp = { opToken: renderOpToken, navSeq: myNav, docId: activeDocId };
  updateChrome();
  try {
    let restoredHits = 0;
    let stored = null;
    try {
      let pdfPage = null;
      try {
        pdfPage = await doc.getPage(targetPage);
        if (shouldAbortPageOp(appLifecycle, renderStamp)) return;
        const vp1 = pdfPage.getViewport({ scale: 1 });
        pageW = vp1.width;
        pageH = vp1.height;

        const vpMain = await renderCanvas(pdfPage, $('page'));
        if (!vpMain || shouldAbortPageOp(appLifecycle, renderStamp)) return;
        if (sideBySide) {
          $('origPane').hidden = false;
          const vpOrig = await renderCanvas(pdfPage, $('origPage'));
          if (!vpOrig || shouldAbortPageOp(appLifecycle, renderStamp)) return;
        } else {
          $('origPane').hidden = true;
        }
      } finally {
        cleanupPdfPage(pdfPage);
      }

      $('overlay').innerHTML = '';
      stored = pageState.get(targetPage) || await readPageBlocks(activeDocId, targetPage, snapModeKey);
      if (shouldAbortPageOp(appLifecycle, renderStamp)) return;
      if (stored?.blocks) {
        const res = await restoreCachedTranslations(stored.blocks, targetPage);
        if (shouldAbortPageOp(appLifecycle, renderStamp)) return;
        restoredHits = res.hits;
        setPageState(targetPage, { mode: stored.mode, blocks: res.blocks });
        if (restoredHits > 0) drawOverlay(res.blocks);
      }

      await saveDocMetaNow();
      if (shouldAbortPageOp(appLifecycle, renderStamp)) return;
    } finally {
      if (appLifecycle.pageOp.opToken === renderOpToken) {
        dispatchApp({ type: 'FINISH_PAGE_OP', opToken: renderOpToken });
      }
    }

    const totalPages = appLifecycle.session.totalPages;
    if (restoredHits > 0) {
      setStatus(`Page ${targetPage} / ${totalPages} · ${(stored.mode || '').toUpperCase()} · ${restoredHits} cached`, 'ok');
    } else {
      setStatus(`Page ${targetPage} / ${totalPages}`);
    }
    updateChrome();

    if (allowAuto && cfg.autoTranslate && restoredHits === 0) {
      const autoModeKey = modeCacheKey();
      const autoPageVersion = appLifecycle.pageOp.pageVersion;
      dispatchApp({
        type: 'START_TRANSLATE',
        navSeq: myNav,
        phase: 'extracting',
        page: targetPage,
        docId: activeDocId,
        modeKey: autoModeKey,
        pageVersion: autoPageVersion,
      });
      if (!appLifecycle.session.translating || appLifecycle.pageOp.phase === 'idle') return;
      const opStamp = {
        opToken: appLifecycle.pageOp.opToken,
        docId: activeDocId,
        modeKey: autoModeKey,
        pageVersion: autoPageVersion,
        navSeq: myNav,
      };
      abortActiveTranslate();
      const ctrl = new AbortController();
      activeTranslateCtrl = ctrl;
      updateChrome();
      startActivity(`Page ${targetPage}: auto-translating…`);
      try {
        const res = await translateBlocksForPage(targetPage, {
          signal: ctrl.signal,
          opStamp,
          shouldStop: () => shouldAbortPageOp(appLifecycle, opStamp),
        });
        if (shouldAbortPageOp(appLifecycle, opStamp)) return;
        stopActivity();
        setStatus(`Page ${targetPage} (${res.mode.toUpperCase()}) · ${res.blocks.length} blocks (${res.hits} cached)`, 'ok');
        dispatchApp({ type: 'FINISH_PAGE_OP', opToken: opStamp.opToken });
        if (targetPage < appLifecycle.session.totalPages) schedulePrefetch(targetPage + 1, myNav);
      } catch (err) {
        if (!isNavCurrent(appLifecycle, myNav)) return;
        stopActivity();
        showActionableError('Translate failed', err, { retryFn: () => runTranslateCurrentPage(), suggestApi: true });
      } finally {
        if (activeTranslateCtrl === ctrl) activeTranslateCtrl = null;
        if (appLifecycle.pageOp.opToken === opStamp.opToken) {
          dispatchApp({ type: 'FINISH_PAGE_OP', opToken: opStamp.opToken });
        }
        if (isNavCurrent(appLifecycle, myNav)) {
          if (appLifecycle.session.translating) {
            dispatchApp({ type: 'FINISH_TRANSLATE', navSeq: myNav });
          }
          updateChrome();
        }
      }
    }
  } catch (err) {
    if (!isNavCurrent(appLifecycle, myNav)) return;
    stopActivity();
    showActionableError(`Page ${targetPage} error`, err);
  }
}

async function buildOutline(expectedLoadToken, expectedDocId) {
  const targetDoc = doc;
  if (!targetDoc || !canCommitOutline(appLifecycle, { loadToken: expectedLoadToken, docId: expectedDocId })) return;
  const items = await targetDoc.getOutline().catch(() => null);
  if (doc !== targetDoc || !canCommitOutline(appLifecycle, { loadToken: expectedLoadToken, docId: expectedDocId })) return;

  const list = $('outlineList');
  list.innerHTML = '';
  $('btnOutline').hidden = !items?.length;
  if (!items?.length) {
    $('outlinePane').hidden = true;
    $('btnOutline').classList.remove('active');
    dispatchApp({ type: 'COMMIT_OUTLINE', loadToken: expectedLoadToken, docId: expectedDocId });
    return;
  }

  const MAX_OUTLINE_DEPTH = 32;
  const MAX_OUTLINE_ITEMS = 4096;
  let renderedCount = 0;
  const seenArrays = new WeakSet();
  const addItems = (arr, depth = 0) => {
    if (!Array.isArray(arr) || depth >= MAX_OUTLINE_DEPTH || seenArrays.has(arr)) return;
    seenArrays.add(arr);
    for (const it of arr) {
      if (renderedCount >= MAX_OUTLINE_ITEMS) return;
      if (!it || typeof it !== 'object') continue;
      renderedCount++;
      const li = document.createElement('li');
      const btn = document.createElement('button');
      const title = it.title || '(section)';
      btn.textContent = title;
      btn.title = title;
      btn.style.paddingLeft = `${8 + depth * 12}px`;
      btn.onclick = async () => {
        if (!doc || appLifecycle.docLoad.docId !== expectedDocId) return;
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await doc.getDestination(dest);
          if (!doc || appLifecycle.docLoad.docId !== expectedDocId) return;
          if (Array.isArray(dest) && dest[0]) {
            const idx = await doc.getPageIndex(dest[0]);
            if (!doc || appLifecycle.docLoad.docId !== expectedDocId) return;
            showPage(idx + 1);
          }
        } catch {}
      };
      li.appendChild(btn);
      list.appendChild(li);
      if (it.items?.length && depth + 1 < MAX_OUTLINE_DEPTH) addItems(it.items, depth + 1);
    }
  };
  addItems(items);
  dispatchApp({ type: 'COMMIT_OUTLINE', loadToken: expectedLoadToken, docId: expectedDocId });
}

function toOwnedUint8Array(bytes) {
  if (bytes instanceof Uint8Array) {
    if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes;
    return bytes.slice();
  }
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new Uint8Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
  }
  return new Uint8Array(bytes);
}

async function loadPdfBytes(bytes, name, startPage = null) {
  if (!canLoadDoc(appLifecycle)) return;
  cancelPrefetch();
  if (appLifecycle.session.translating || appLifecycle.pageOp.phase !== 'idle' || appLifecycle.confirmGate.kind !== 'none') {
    abortActiveTranslate();
    cancelTranslatorWork('Cancelled');
  }
  dispatchApp({ type: 'BEGIN_DOC_LOAD' });
  if (appLifecycle.docLoad.phase !== 'loading') return;
  const loadNav = appLifecycle.pageOp.navSeq;
  const myLoadToken = appLifecycle.docLoad.loadToken;
  hideNotice();
  closeSearchModal();
  updateChrome();

  const nextBytes = toOwnedUint8Array(bytes);
  const nextDocId = computeDocId(nextBytes);
  const nextName = name || 'document.pdf';
  const mb = (nextBytes.byteLength / 1048576).toFixed(1);
  startActivity(`Opening ${nextName} (${mb} MB)…`);

  let nextTask = null;
  try {
    nextTask = pdfjsLib.getDocument({ data: nextBytes, fontExtraProperties: true });
    const loadedDoc = await nextTask.promise;
    if (
      !isNavCurrent(appLifecycle, loadNav) ||
      appLifecycle.docLoad.phase !== 'loading' ||
      appLifecycle.docLoad.loadToken !== myLoadToken
    ) {
      try { await nextTask.destroy(); } catch {}
      return;
    }
    const numPages = loadedDoc.numPages;

    const meta = (await cacheStore.getDocMeta(nextDocId).catch(() => null)) || {};
    if (
      !isNavCurrent(appLifecycle, loadNav) ||
      appLifecycle.docLoad.phase !== 'loading' ||
      appLifecycle.docLoad.loadToken !== myLoadToken
    ) {
      try { await nextTask.destroy(); } catch {}
      return;
    }

    const prevTask = docLoadingTask;
    const prevDoc = doc;
    docLoadingTask = nextTask;
    doc = loadedDoc;
    docName = nextName;
    if (prevTask) {
      prevTask.destroy().catch(() => {});
    } else if (prevDoc) {
      try { prevDoc.destroy?.()?.catch?.(() => {}); } catch {}
    }

    pageState.clear();
    clearSearchHitHighlight();
    searchIndexMap = null;
    searchIndexPromise = null;
    searchHits = [];
    activeSearchIdx = 0;
    if ($('searchInput')) $('searchInput').value = '';
    if ($('glossarySuggestions')) {
      $('glossarySuggestions').innerHTML = '';
      $('glossarySuggestions').hidden = true;
    }

    const view = resolveInitialView(meta);
    zoomMode = view.zoomMode;
    if ($('zoomSel')) $('zoomSel').value = zoomMode;
    sideBySide = view.sideBySide;
    const initPage = resolveInitialPage(startPage, meta?.lastPage, numPages);
    dispatchApp({
      type: 'COMMIT_DOC_LOAD',
      loadToken: myLoadToken,
      docId: nextDocId,
      totalPages: numPages,
      startPage: initPage,
      overrides: meta.overrides,
    });
    const committed = getReader();

    glossaryRaw = meta.glossaryText || '';
    glossaryEntries = parseGlossary(glossaryRaw);
    cfg.forceOcr = !!meta.forceOcr;
    cfg.deepLayout = !!meta.deepLayout;
    cfg.preserveTechnical = meta.preserveTechnical !== undefined ? !!meta.preserveTechnical : true;
    if (meta.fontPref) cfg.fontPref = meta.fontPref;
    $('docTitle').textContent = docName;
    $('docTitle').title = docName;
    syncSettingsUI();

    $('empty').hidden = true;
    $('stageWrap').hidden = false;
    $('batchFrom').max = String(committed.totalPages);
    $('batchTo').max = String(committed.totalPages);
    $('batchTo').value = String(committed.totalPages);
    if (meta.batch && meta.batch.next <= meta.batch.to) {
      $('batchFrom').value = String(meta.batch.next);
      $('batchTo').value = String(meta.batch.to);
      $('batchInfo').textContent = `Resume batch at page ${meta.batch.next} of ${meta.batch.to}`;
    } else {
      $('batchFrom').value = '1';
      $('batchInfo').textContent = `${committed.totalPages} pages`;
    }

    probeCachedTranslatedPages(nextDocId, modeCacheKey(), committed.pageVersion);

    await buildOutline(myLoadToken, nextDocId);
    if (!canCommitOutline(appLifecycle, { loadToken: myLoadToken, docId: nextDocId })) return;
    stopActivity();
    await showPage(appLifecycle.session.currentPage, { allowAuto: false });
  } catch (err) {
    if (nextTask && docLoadingTask !== nextTask) {
      try { await nextTask.destroy(); } catch {}
    }
    dispatchApp({ type: 'FAIL_DOC_LOAD', loadToken: myLoadToken });
    stopActivity();
    updateChrome();
    throw err;
  }
}

async function runBatch() {
  const r0 = getReader();
  if (!doc || !canStartBatch(appLifecycle) || r0.translating) return;
  const from = Math.max(1, parseInt($('batchFrom').value || '1', 10));
  const to = Math.min(r0.totalPages, parseInt($('batchTo').value || String(r0.totalPages), 10));
  if (!(from <= to)) { setStatus('Invalid batch range', 'err'); return; }

  cancelPrefetch();
  hideNotice();
  dispatchApp({ type: 'START_BATCH', from, to });
  if (!appLifecycle.session.batchRunning) return;
  abortActiveTranslate();
  const ctrl = new AbortController();
  activeTranslateCtrl = ctrl;
  updateChrome();
  let n = from;
  try {
    for (; n <= to; n++) {
      if (appLifecycle.pageOp.cancelScope === 'batch' || ctrl.signal.aborted) break;
      const pct = Math.round(((n - from) / (to - from + 1)) * 100);
      startActivity(`Batch: page ${n} / ${to}…`, pct);
      const snapModeKey = modeCacheKey();
      const rLoop = getReader();
      const snapPageVersion = rLoop.pageVersion;
      const batchNav = rLoop.navSeq;
      const batchDocId = rLoop.docId;
      dispatchApp({
        type: 'START_PAGE_OP',
        phase: 'extracting',
        navSeq: batchNav,
        page: n,
        docId: batchDocId,
        modeKey: snapModeKey,
        pageVersion: snapPageVersion,
      });
      const opStamp = {
        opToken: appLifecycle.pageOp.opToken,
        docId: batchDocId,
        modeKey: snapModeKey,
        pageVersion: snapPageVersion,
        navSeq: batchNav,
      };
      let res = null;
      try {
        res = await translateBlocksForPage(n, {
          signal: ctrl.signal,
          opStamp,
          shouldStop: () => (
            appLifecycle.pageOp.cancelScope === 'batch' ||
            ctrl.signal.aborted ||
            shouldAbortPageOp(appLifecycle, opStamp)
          ),
        });
      } finally {
        if (appLifecycle.pageOp.opToken === opStamp.opToken) {
          dispatchApp({ type: 'FINISH_PAGE_OP', opToken: opStamp.opToken, advanceBatch: true });
        }
      }
      await saveDocMetaNow({ batch: { from, to, next: n + 1 } });
      $('batchInfo').textContent = `${n - from + 1}/${to - from + 1} pages (${res.mode}, ${res.hits} cached)`;
      updateChrome();
      await new Promise((r) => requestAnimationFrame(r));
    }
    stopActivity();
    const cancelled = appLifecycle.pageOp.cancelScope === 'batch' || ctrl.signal.aborted;
    if (!cancelled && n > to) {
      await saveDocMetaNow({ batch: null });
      $('batchInfo').textContent = `Done: pages ${from}–${to}`;
      setStatus(`Batch complete (${from}–${to})`, 'ok');
    } else {
      await saveDocMetaNow({ batch: { from, to, next: n } });
      $('batchInfo').textContent = `Cancelled at page ${n} (resume ready)`;
      setStatus(`Batch cancelled at page ${n}`);
    }
  } catch (err) {
    stopActivity();
    await saveDocMetaNow({ batch: { from, to, next: n } });
    const cancelled = appLifecycle.pageOp.cancelScope === 'batch' || ctrl.signal.aborted || err?.message === 'Cancelled' || err?.name === 'AbortError';
    if (cancelled) {
      $('batchInfo').textContent = `Cancelled at page ${n} (resume ready)`;
      setStatus(`Batch cancelled at page ${n}`);
    } else {
      showActionableError(`Batch failed on page ${n}`, err, { suggestApi: true });
    }
  } finally {
    if (activeTranslateCtrl === ctrl) activeTranslateCtrl = null;
    const cancelled = appLifecycle.pageOp.cancelScope === 'batch' || ctrl.signal.aborted;
    dispatchApp({ type: cancelled ? 'CANCEL_BATCH' : 'FINISH_BATCH' });
    updateChrome();
  }
}

const MAX_CANVAS_FIT_ITERS = 512;

function drawVerticalCanvasText(ctx, text, { widthPt, heightPt, topOffset, size: initSize, lh, pad, makeFont }) {
  if (!(widthPt > 0 && heightPt > topOffset)) return;
  const plan = planVerticalCanvasColumns(text, widthPt, heightPt, initSize, {
    topOffset,
    lineHeight: lh,
    pad,
    minFontSize: 5.5,
    maxFontSize: 48,
  });
  ctx.font = makeFont(plan.fontSize);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let i = 0; i < plan.glyphs.length; i++) {
    const g = plan.glyphs[i];
    if (g.rotate90) {
      ctx.save();
      ctx.translate(g.x, g.y);
      ctx.rotate(Math.PI / 2);
      ctx.fillText(g.ch, 0, 0);
      ctx.restore();
    } else {
      ctx.fillText(g.ch, g.x, g.y);
    }
  }
}

async function renderUnicodeBlockCanvas(block, spec = {}) {
  if (typeof document === 'undefined' || !block?.tr || !block?.box) return null;
  const widthPt = Number.isFinite(spec?.width) && spec.width > 0 ? spec.width : block.box.w;
  const baseHeightPt = Number.isFinite(spec?.coverH) && spec.coverH > 0
    ? spec.coverH
    : (Number.isFinite(spec?.height) && spec.height > 0 ? spec.height : block.box.h);
  if (!(widthPt > 0 && baseHeightPt > 0)) return null;

  const split = block.bg?.splitBg;
  const fontPref = spec?.fontPref || cfg.fontPref || 'auto';
  const fam = block.kind === 'label'
    ? FONT_STACKS.sans
    : (fontPref === 'serif' ? FONT_STACKS.serif : fontPref === 'sans' ? FONT_STACKS.sans : (FONT_STACKS[block.family] || FONT_STACKS.serif));
  const weight = (block.bold || block.kind === 'label' || block.bg?.inverted) ? '700' : '400';
  const style = block.italic ? 'italic' : 'normal';
  const makeFont = (sz) => `${style} ${weight} ${sz}px ${fam}`;

  const isVertical = spec?.writingMode === 'vertical-rl' || resolveOverlayWritingMode(block, cfg.targetLang) === 'vertical-rl';
  const isRtl = !isVertical && (isRtlLang(cfg.targetLang) || isRtlText(block.tr));
  const maxHeightPt = (!split && !isVertical && block.kind !== 'label' && Number.isFinite(spec?.maxH) && spec.maxH > baseHeightPt)
    ? spec.maxH
    : baseHeightPt;

  const scale = 2;
  const canvas = document.createElement('canvas');
  try {
    let heightPt = baseHeightPt;
    canvas.width = Math.max(2, Math.round(widthPt * scale));
    canvas.height = Math.max(2, Math.round(heightPt * scale));
    const ctx = canvas.getContext('2d');
    if (!ctx || typeof canvas.toBlob !== 'function') return null;
    const measureWidth = (s) => ctx.measureText(s).width;

    if (!split && !isVertical && block.kind !== 'label' && maxHeightPt > baseHeightPt) {
      const pad = 2;
      const innerW = Math.max(12, widthPt - pad * 2);
      const lh = Math.max(1.1, Math.min(1.55, block.lineHeight || 1.24));
      const indent = block.indent && block.indent > 0 && block.indent < innerW * 0.3 ? block.indent : 0;
      const initSize = Math.max(5.5, Math.min(48, Number.isFinite(block.size) && block.size > 0 ? block.size : 10.5));
      ctx.font = makeFont(initSize);
      const initLines = wrapLinesToWidth(block.tr, innerW, measureWidth, { firstIndent: indent });
      const neededH = initLines.length * initSize * lh + pad * 2;
      if (neededH > baseHeightPt + 1) {
        heightPt = Math.min(maxHeightPt, neededH);
        canvas.height = Math.max(2, Math.round(heightPt * scale));
      }
    }
    invariant(canvas.width >= 2 && canvas.height >= 2, 'renderUnicodeBlockCanvas produced degenerate canvas');

    ctx.scale(scale, scale);

    let textY0 = 0;
    let textY1 = heightPt;
    if (split) {
      const seamRatio = Math.max(0, Math.min(1, Number(split.seamRatio) || 0));
      const seamY = heightPt * seamRatio;
      const textRegion = split.textRegion || 'bottom';
      ctx.fillStyle = rgbCss(split.top || [156, 159, 161]);
      ctx.fillRect(0, 0, widthPt, seamY);
      ctx.fillStyle = rgbCss(split.bottom || [255, 255, 255]);
      ctx.fillRect(0, seamY, widthPt, Math.max(0, heightPt - seamY));
      if (textRegion === 'top') {
        textY0 = 0;
        textY1 = seamY;
      } else {
        textY0 = seamY;
        textY1 = heightPt;
      }
    } else {
      ctx.fillStyle = rgbCss(block.bg?.bg || [252, 251, 248]);
      ctx.fillRect(0, 0, widthPt, heightPt);
    }

    ctx.direction = isRtl ? 'rtl' : 'ltr';
    ctx.fillStyle = rgbCss(block.bg?.fg || [22, 22, 24]);

    if (isVertical) {
      const pad = 2;
      const lh = Math.max(1.1, Math.min(1.55, block.lineHeight || 1.24));
      drawVerticalCanvasText(ctx, block.tr, {
        widthPt, heightPt: textY1, topOffset: textY0, size: block.size, lh, pad, makeFont,
      });
    } else if (block.kind === 'label') {
      const text = String(block.tr).replace(/\s+/g, ' ').trim();
      const bandH = Math.max(0, textY1 - textY0);
      const availH = Math.max(6, bandH);
      const availW = Math.max(8, widthPt - 4);
      const rawLabelSize = Number.isFinite(block.size) && block.size > 0 ? block.size : 10;
      let size = Math.max(5.5, Math.min(144, rawLabelSize * 1.05, availH * 0.84));
      ctx.font = makeFont(size);
      let fitIters = 0;
      while (size > 5 && ctx.measureText(text).width > availW && fitIters < MAX_CANVAS_FIT_ITERS) {
        size = Math.max(5, +(size - 0.4).toFixed(2));
        ctx.font = makeFont(size);
        fitIters++;
      }
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, widthPt / 2, textY0 + bandH / 2, availW);
    } else {
      const pad = 2;
      const innerW = Math.max(12, widthPt - pad * 2);
      const availH = Math.max(8, textY1 - textY0 - pad * 2);
      const lh = Math.max(1.1, Math.min(1.55, block.lineHeight || 1.24));
      const indent = block.indent && block.indent > 0 && block.indent < innerW * 0.3 ? block.indent : 0;
      let size = Math.max(5.5, Math.min(48, Number.isFinite(block.size) && block.size > 0 ? block.size : 10.5));
      ctx.font = makeFont(size);
      let lines = wrapLinesToWidth(block.tr, innerW, measureWidth, { firstIndent: indent });
      let fitIters = 0;
      while (size > 5.5 && lines.length * size * lh > availH + 1 && fitIters < MAX_CANVAS_FIT_ITERS) {
        size = Math.max(5.5, +(size - 0.4).toFixed(2));
        ctx.font = makeFont(size);
        lines = wrapLinesToWidth(block.tr, innerW, measureWidth, { firstIndent: indent });
        fitIters++;
      }
      ctx.textBaseline = 'top';
      const align = isRtl
        ? (block.align === 'center' ? 'center' : 'right')
        : (block.align === 'center' || block.align === 'right' ? block.align : 'left');
      ctx.textAlign = align;
      let y = textY0 + pad;
      const yMax = textY1 - pad + 1;
      for (let i = 0; i < lines.length; i++) {
        if (i > 0 && y + size * 0.7 > yMax) break;
        const lineIndent = i === 0 ? indent : 0;
        const x = align === 'center'
          ? widthPt / 2
          : (align === 'right' ? widthPt - pad - (isRtl ? lineIndent : 0) : pad + (isRtl ? 0 : lineIndent));
        ctx.fillText(lines[i], x, y, Math.max(12, innerW - lineIndent));
        y += size * lh;
      }
    }

    const blob = await new Promise((resolve) => {
      try { canvas.toBlob(resolve, 'image/png'); } catch { resolve(null); }
    });
    if (!blob) return null;
    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    releaseCanvas(canvas);
  }
}

function loadExportModule() {
  if (!exportModPromise) {
    const p = (async () => {
      const loadSpan = telemetry.startSpan('export.load');
      try {
        const mod = await import('./export.js');
        invariant(
          mod && typeof mod.exportPdf === 'function' && typeof mod.downloadBytes === 'function',
          'export.js missing required exportPdf/downloadBytes exports'
        );
        telemetry.incCounter('exportModuleLoads');
        return mod;
      } catch (err) {
        if (exportModPromise === p) exportModPromise = null;
        throw err;
      } finally {
        loadSpan.end();
      }
    })();
    exportModPromise = p;
  }
  return exportModPromise;
}

async function loadHarfBuzzModule() {
  if (!harfBuzzModPromise) {
    const p = import(HARFBUZZ_CDN_URL).catch((err) => {
      if (harfBuzzModPromise === p) harfBuzzModPromise = null;
      throw err;
    });
    harfBuzzModPromise = p;
  }
  return harfBuzzModPromise;
}

function wrapShaperWithTelemetry(rawShaper) {
  if (typeof rawShaper === 'function') {
    return (bytes, text, opts) => {
      const span = telemetry.startSpan('export.harfbuzz');
      try {
        return rawShaper(bytes, text, opts);
      } finally {
        span.end();
      }
    };
  }
  if (rawShaper && typeof rawShaper.shapeRun === 'function') {
    return {
      ...rawShaper,
      shapeRun(bytes, text, opts) {
        const span = telemetry.startSpan('export.harfbuzz');
        try {
          return rawShaper.shapeRun(bytes, text, opts);
        } finally {
          span.end();
        }
      },
    };
  }
  return null;
}

async function ensureHarfBuzzShaper(fontBytes) {
  const injected = window.__pdfTranslatorDiag?.complexShaper;
  if (typeof injected === 'function' || (injected && typeof injected.shapeRun === 'function')) {
    return wrapShaperWithTelemetry(injected);
  }
  if (!fontBytes || !(fontBytes instanceof Uint8Array) || fontBytes.byteLength === 0) {
    return null;
  }
  try {
    const hb = await loadHarfBuzzModule();
    const getEntry = (bytes) => {
      let entry = harfBuzzFontCache.get(bytes);
      if (!entry) {
        if (harfBuzzFontCache.size >= HARFBUZZ_FONT_CACHE_MAX) {
          const oldestKey = harfBuzzFontCache.keys().next().value;
          const oldestEntry = harfBuzzFontCache.get(oldestKey);
          harfBuzzFontCache.delete(oldestKey);
          destroyHarfBuzzEntry(oldestEntry);
        }
        let blob = null;
        let face = null;
        let font = null;
        try {
          blob = new hb.Blob(bytes);
          face = new hb.Face(blob, 0);
          font = new hb.Font(face);
        } catch (err) {
          destroyHarfBuzzEntry({ font, face, blob });
          throw err;
        }
        entry = { blob, face, font };
        harfBuzzFontCache.set(bytes, entry);
        invariant(harfBuzzFontCache.size <= HARFBUZZ_FONT_CACHE_MAX, 'harfBuzzFontCache exceeded max size');
        telemetry.setGauge('harfbuzzActiveFonts', harfBuzzFontCache.size);
      }
      return entry;
    };
    getEntry(fontBytes);
    return {
      shapeRun(bytes, text, { direction, script } = {}) {
        const span = telemetry.startSpan('export.harfbuzz');
        const srcBytes = bytes instanceof Uint8Array ? bytes : fontBytes;
        const { font } = getEntry(srcBytes);
        const buf = new hb.Buffer();
        try {
          buf.addText(String(text || ''));
          if (direction === 'rtl' && hb.Direction?.RTL !== undefined) {
            buf.setDirection(hb.Direction.RTL);
          } else if (direction === 'ltr' && hb.Direction?.LTR !== undefined) {
            buf.setDirection(hb.Direction.LTR);
          }
          if (script && script !== 'Zyyy') {
            buf.setScript(script);
          }
          buf.guessSegmentProperties();
          hb.shape(font, buf);
          const infos = buf.getGlyphInfos();
          const pos = buf.getGlyphPositions();
          const len = Math.min(infos.length, pos.length);
          const out = new Array(len);
          for (let i = 0; i < len; i++) {
            out[i] = {
              gid: infos[i].codepoint,
              cluster: infos[i].cluster,
              xAdvance: pos[i].xAdvance,
              yAdvance: pos[i].yAdvance,
              xOffset: pos[i].xOffset,
              yOffset: pos[i].yOffset,
            };
          }
          return out;
        } finally {
          try {
            if (typeof buf.destroy === 'function') buf.destroy();
          } finally {
            telemetry.incCounter('harfbuzzDestroyedBuffers');
            span.end();
          }
        }
      },
    };
  } catch {
    return null;
  }
}

function makeAbortError(msg = 'Export cancelled') {
  const err = new Error(msg);
  err.name = 'AbortError';
  return err;
}

function wrapShaperWithAbort(shaper, checkAbort) {
  if (!shaper) return null;
  if (typeof shaper === 'function') {
    return (bytes, text, opts) => {
      checkAbort();
      return shaper(bytes, text, opts);
    };
  }
  if (typeof shaper.shapeRun === 'function') {
    return {
      ...shaper,
      shapeRun(bytes, text, opts) {
        checkAbort();
        return shaper.shapeRun(bytes, text, opts);
      },
    };
  }
  return shaper;
}

async function doExport() {
  const r0 = getReader();
  if (!doc || !r0.docId || !canStartExport(appLifecycle) || r0.translating) return;
  cancelPrefetch();
  hideNotice();
  const mode = $('exportMode').value || 'overlay';
  const activeDocId = r0.docId;
  const totalDocPages = r0.totalPages;
  const activeOverrides = r0.overrides;
  dispatchApp({ type: 'EXPORT_START', mode, totalPages: totalDocPages });
  if (!isExportActive(appLifecycle)) return;
  const { exportSeq, exportId } = appLifecycle.exportOp;
  abortActiveExport();
  const ctrl = new AbortController();
  activeExportCtrl = ctrl;
  const { signal } = ctrl;
  updateChrome();
  startActivity('Building lossless PDF…', 0);

  const checkAbort = () => {
    if (signal.aborted || !isExportCurrent(appLifecycle, exportSeq) || appLifecycle.exportOp.phase !== 'running') {
      throw makeAbortError();
    }
  };
  const reportExportProgress = (completedPages, totalPages, pct, label = null) => {
    if (signal.aborted || !isExportCurrent(appLifecycle, exportSeq) || appLifecycle.exportOp.phase !== 'running') {
      return;
    }
    dispatchApp({
      type: 'EXPORT_PROGRESS',
      exportSeq,
      exportId,
      completedPages,
      totalPages,
      pct,
    });
    if (label) startActivity(label, appLifecycle.exportOp.pct);
  };
  const runExportHook = async (stage, extra = null) => {
    const hook = window.__pdfTranslatorDiag?.exportHook;
    if (typeof hook === 'function') {
      await hook({ stage, signal, exportSeq, exportId, ...(extra || {}) });
      checkAbort();
    }
  };

  let exportSettled = false;
  try {
    checkAbort();
    await runExportHook('start', { totalPages: totalDocPages });
    const storedPages = await readAllPageBlocks(activeDocId, modeCacheKey());
    checkAbort();
    const pageMap = new Map();
    const toRestore = [];
    for (const [n, st] of storedPages.entries()) {
      const mem = pageState.has(n) ? pageState.peek(n) : null;
      if (mem?.blocks) {
        const blocks = applyOverridesToBlocks(mem.blocks, n, activeOverrides);
        if (hasVisibleTranslation(blocks)) pageMap.set(n, blocks);
      } else if (st?.blocks?.length) {
        toRestore.push([n, st.blocks]);
      }
    }
    if (toRestore.length) {
      const chunkSize = 16;
      for (let i = 0; i < toRestore.length; i += chunkSize) {
        checkAbort();
        const chunk = toRestore.slice(i, i + chunkSize);
        const restoredMap = await restoreCachedTranslationsForPages(chunk);
        checkAbort();
        for (const [n, restored] of restoredMap.entries()) {
          if (hasVisibleTranslation(restored.blocks)) pageMap.set(n, restored.blocks);
        }
        const prepPct = Math.min(25, Math.round(((i + chunk.length) / toRestore.length) * 25));
        reportExportProgress(0, Math.max(totalDocPages, pageMap.size), prepPct, `Preparing export (${Math.min(toRestore.length, i + chunk.length)} / ${toRestore.length} pages)…`);
      }
    }
    for (const n of [...pageState.keys()]) {
      const st = pageState.peek(n);
      if (!st?.blocks) continue;
      const blocks = applyOverridesToBlocks(st.blocks, n, activeOverrides);
      if (hasVisibleTranslation(blocks)) pageMap.set(n, blocks);
    }
    checkAbort();

    const exportTotalPages = Math.max(1, pageMap.size);
    reportExportProgress(0, Math.max(totalDocPages, exportTotalPages), 30, 'Building lossless PDF…');
    await runExportHook('prepared', { pageCount: pageMap.size });

    const customFontBytes = customExportFont?.bytes || null;
    let parsedCustom = customExportFont?.parsed || null;
    let shaper = null;
    if (customFontBytes) {
      let hasComplexBlock = false;
      if (!parsedCustom) {
        try {
          parsedCustom = parseTrueType(customFontBytes);
          if (customExportFont) customExportFont.parsed = parsedCustom;
        } catch {
          parsedCustom = null;
        }
      }
      if (parsedCustom) {
        for (const blocks of pageMap.values()) {
          for (const b of blocks) {
            if (b?.preserve || b?.hidden === true || !b?.tr) continue;
            if (resolveOverlayWritingMode(b, cfg.targetLang) === 'vertical-rl') continue;
            if (needsComplexShaping(b.tr) && canUseVectorUnicodeFont(parsedCustom, b.tr, { hasShaper: true })) {
              hasComplexBlock = true;
              break;
            }
          }
          if (hasComplexBlock) break;
        }
      }
      if (hasComplexBlock) {
        checkAbort();
        const injected = window.__pdfTranslatorDiag?.complexShaper;
        if (typeof injected === 'function' || (injected && typeof injected.shapeRun === 'function')) {
          shaper = wrapShaperWithTelemetry(injected);
        } else {
          startActivity('Loading complex-script shaper…', 35);
          shaper = await ensureHarfBuzzShaper(customFontBytes);
          checkAbort();
          startActivity('Building lossless PDF…', 40);
        }
        shaper = wrapShaperWithAbort(shaper, checkAbort);
      }
    }

    checkAbort();
    const [{ exportPdf, downloadBytes }, pdfBytes] = await Promise.all([
      loadExportModule(),
      doc.getData(),
    ]);
    checkAbort();
    invariant(pdfBytes instanceof Uint8Array && pdfBytes.byteLength > 0, 'doc.getData() returned empty PDF bytes');
    reportExportProgress(0, Math.max(totalDocPages, exportTotalPages), 45, 'Building lossless PDF…');
    await runExportHook('before-pdf', { pageCount: pageMap.size });

    const exportSpan = telemetry.startSpan('export.pdf');
    let bytes;
    let renderedUnicodePages = 0;
    const seenUnicodePages = new Set();
    try {
      bytes = await exportPdf(pdfBytes, pageMap, {
        mode,
        title: docName,
        fontPref: cfg.fontPref,
        targetLang: cfg.targetLang,
        customFontBytes,
        parsedFont: parsedCustom,
        shaper,
        signal,
        pageCount: totalDocPages,
        renderUnicodeBlock: async (block, spec) => {
          checkAbort();
          const png = await renderUnicodeBlockCanvas(block, spec);
          checkAbort();
          if (Number.isInteger(spec?.pageIndex) && !seenUnicodePages.has(spec.pageIndex)) {
            seenUnicodePages.add(spec.pageIndex);
            renderedUnicodePages++;
            const pct = Math.min(90, 45 + Math.round((renderedUnicodePages / exportTotalPages) * 45));
            reportExportProgress(
              Math.min(exportTotalPages, renderedUnicodePages),
              Math.max(totalDocPages, exportTotalPages),
              pct,
              `Exporting page ${renderedUnicodePages} / ${exportTotalPages}…`
            );
          }
          return png;
        },
        renderFallbackPage: async (n) => {
          checkAbort();
          const p = await doc.getPage(n);
          checkAbort();
          const c = document.createElement('canvas');
          try {
            const vp1 = p.getViewport({ scale: 1 });
            await renderCanvas(p, c);
            checkAbort();
            const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
            checkAbort();
            const pct = Math.min(95, 45 + Math.round((n / Math.max(1, totalDocPages)) * 50));
            reportExportProgress(
              Math.min(Math.max(totalDocPages, exportTotalPages), n),
              Math.max(totalDocPages, exportTotalPages),
              pct,
              `Exporting page ${n} / ${totalDocPages}…`
            );
            return { jpegBytes: new Uint8Array(await blob.arrayBuffer()), width: vp1.width, height: vp1.height };
          } finally {
            releaseCanvas(c);
            cleanupPdfPage(p);
          }
        },
      });
    } finally {
      exportSpan.end();
    }
    checkAbort();
    reportExportProgress(pageMap.size, Math.max(totalDocPages, exportTotalPages), 100, 'Finalizing PDF…');
    checkAbort();
    dispatchApp({ type: 'EXPORT_DONE', exportSeq, exportId });
    exportSettled = true;
    const stem = docName.replace(/\.pdf$/i, '');
    downloadBytes(bytes, `${stem}-${cfg.targetLang}-${mode}.pdf`);
    stopActivity();
    setStatus(`Exported ${pageMap.size} page(s) (${(bytes.byteLength / 1048576).toFixed(1)} MB)`, 'ok');
  } catch (err) {
    if (err?.isInvariant) {
      stopActivity();
      if (!exportSettled && isExportCurrent(appLifecycle, exportSeq)) {
        dispatchApp({ type: 'EXPORT_ERROR', exportSeq, exportId, error: err.message });
        exportSettled = true;
      }
      throw err;
    }
    stopActivity();
    const isAborted = signal.aborted ||
      err?.name === 'AbortError' ||
      err?.message === 'Cancelled' ||
      err?.message === 'Export cancelled' ||
      appLifecycle.exportOp.phase === 'cancelling';
    if (isAborted) {
      if (!exportSettled && isExportCurrent(appLifecycle, exportSeq)) {
        dispatchApp({ type: 'EXPORT_CANCELLED', exportSeq, exportId });
        exportSettled = true;
      }
      setStatus('Export cancelled');
    } else {
      if (!exportSettled && isExportCurrent(appLifecycle, exportSeq)) {
        dispatchApp({ type: 'EXPORT_ERROR', exportSeq, exportId, error: err?.message || String(err) });
        exportSettled = true;
      }
      showActionableError('Export failed', err);
    }
  } finally {
    if (activeExportCtrl === ctrl) activeExportCtrl = null;
    if (!exportSettled && isExportCurrent(appLifecycle, exportSeq)) {
      dispatchApp({
        type: signal.aborted || appLifecycle.exportOp.phase === 'cancelling' ? 'EXPORT_CANCELLED' : 'EXPORT_ERROR',
        exportSeq,
        exportId,
        error: 'Export interrupted',
      });
    }
    updateChrome();
  }
}

function invalidateTranslations(refresh = true, { clearEdits = false, isModeToggle = false } = {}) {
  cancelPrefetch();
  if (appLifecycle.session.translating || appLifecycle.pageOp.phase !== 'idle' || appLifecycle.confirmGate.kind !== 'none') {
    abortActiveTranslate();
    cancelTranslatorWork('Cancelled');
    stopActivity();
  }
  const hadEdits = clearEdits && Object.keys(appLifecycle.session.overrides?.edited || {}).length > 0;
  dispatchApp({
    type: isModeToggle ? 'TOGGLE_MODE' : 'INVALIDATE_TRANSLATIONS',
    clearEdits,
  });
  if (hadEdits) saveDocMetaNow().catch(() => {});
  pageState.clear();
  searchIndexMap = null;
  searchIndexPromise = null;
  if (appLifecycle.search.open && !$('searchModal')?.hidden) refreshSearchIndex();
  if (refresh && doc) return showPage(appLifecycle.session.currentPage, { allowAuto: false });
  $('overlay').innerHTML = '';
  updateChrome();
  return Promise.resolve();
}

function glossaryLeftKeys(raw) {
  const keys = new Set();
  for (const line of String(raw || '').split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const eq = clean.indexOf('=');
    const lhs = eq > 0 ? clean.slice(0, eq).trim() : clean;
    const k = normText(lhs);
    if (k) keys.add(k);
  }
  return keys;
}

async function appendGlossaryTerm(term) {
  const cleanTerm = String(term || '').trim();
  const termKey = normText(cleanTerm);
  if (!cleanTerm || !termKey) return false;
  const ta = $('glossaryText');
  const cur = ta ? ta.value : glossaryRaw;
  if (glossaryLeftKeys(cur).has(termKey)) return false;
  const sep = cur.length === 0 ? '' : (cur.endsWith('\n') ? '' : '\n');
  const nextVal = `${cur}${sep}${cleanTerm} = `;
  glossaryRaw = nextVal;
  glossaryEntries = parseGlossary(glossaryRaw);
  if (ta) {
    ta.value = nextVal;
    ta.focus();
    ta.selectionStart = ta.selectionEnd = nextVal.length;
  }
  $('glossaryCount').textContent = `${glossaryEntries.length} terms`;
  await saveDocMetaNow();
  return true;
}

function renderGlossarySuggestions(candidates) {
  const box = $('glossarySuggestions');
  if (!box) return;
  box.innerHTML = '';
  const presentKeys = glossaryLeftKeys(glossaryRaw);
  const filtered = (candidates || []).filter((c) => c?.term && !presentKeys.has(normText(c.term)));
  if (!filtered.length) {
    const msg = document.createElement('span');
    msg.className = 'hint';
    msg.textContent = 'No recurring glossary candidates found.';
    box.appendChild(msg);
    box.hidden = false;
    return;
  }
  for (const c of filtered) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chip small';
    btn.dataset.term = c.term;
    btn.title = `${c.term} (${c.kind}, ×${c.count}) — click to add`;
    btn.textContent = `${c.term} (${c.count})`;
    btn.onclick = async () => {
      const added = await appendGlossaryTerm(c.term);
      if (added) {
        btn.disabled = true;
        btn.classList.add('added');
      }
    };
    box.appendChild(btn);
  }
  box.hidden = false;
}

async function runSuggestGlossary() {
  const r0 = getReader();
  if (!doc || !r0.docId || appLifecycle.glossaryMine.running || !canMutateConfig(appLifecycle)) return;
  const activeDocId = r0.docId;
  const activeDoc = doc;
  dispatchApp({ type: 'START_GLOSSARY_MINE', docId: activeDocId });
  if (!appLifecycle.glossaryMine.running || appLifecycle.glossaryMine.docId !== activeDocId) return;
  const myToken = appLifecycle.glossaryMine.token;
  const isMineCurrent = () => (
    appLifecycle.glossaryMine.running &&
    appLifecycle.glossaryMine.token === myToken &&
    appLifecycle.glossaryMine.docId === activeDocId &&
    appLifecycle.docLoad.docId === activeDocId &&
    doc === activeDoc
  );
  const btn = $('btnSuggestGlossary');
  if (btn) btn.textContent = 'Scanning…';
  updateChrome();
  try {
    const MAX_MINE_PAGES = 30;
    const total = Math.min(r0.totalPages || 0, MAX_MINE_PAGES);
    const modeKey = modeCacheKey();
    const pagesByNum = new Map();

    const storedPages = await readAllPageBlocks(activeDocId, modeKey).catch(() => null);
    if (!isMineCurrent()) return;
    if (storedPages instanceof Map) {
      const ov = appLifecycle.session.overrides;
      for (const [p, cached] of storedPages.entries()) {
        if (cached?.blocks?.length) {
          pagesByNum.set(p, { blocks: applyOverridesToBlocks(cached.blocks, p, ov) });
        }
      }
    }
    const ovMem = appLifecycle.session.overrides;
    for (const p of [...pageState.keys()]) {
      const mem = pageState.peek(p);
      if (mem?.blocks?.length) {
        pagesByNum.set(p, { blocks: applyOverridesToBlocks(mem.blocks, p, ovMem) });
      }
    }

    const missingPages = [];
    for (let p = 1; p <= total; p++) {
      if (!pagesByNum.has(p)) missingPages.push(p);
    }
    await runConcurrentPool(missingPages, GLOSSARY_MINE_CONCURRENCY, async (p) => {
      if (!isMineCurrent()) return;
      let pdfPage = null;
      try {
        pdfPage = await activeDoc.getPage(p);
        if (!isMineCurrent()) return;
        const vp1 = pdfPage.getViewport({ scale: 1 });
        const tc = await pdfPage.getTextContent();
        if (!isMineCurrent()) return;
        enrichTextContentStyles(tc, pdfPage);
        const opList = await pdfPage.getOperatorList().catch(() => null);
        if (!isMineCurrent()) return;
        const hasFullPageImage = detectFullPageImage(opList, vp1.width, vp1.height, pdfjsLib.OPS);
        const hasInvisibleOcrLayer = detectInvisibleOcrLayer(opList, pdfjsLib.OPS);
        const res = extractDigitalBlocks(tc, vp1, {
          hasFullPageImage,
          hasInvisibleOcrLayer,
          preserveTechnical: cfg.preserveTechnical,
        });
        if (res.isDigital && res.blocks?.length) {
          pagesByNum.set(p, { blocks: applyOverridesToBlocks(res.blocks, p, appLifecycle.session.overrides) });
        }
      } finally {
        cleanupPdfPage(pdfPage);
      }
    }, () => !isMineCurrent());
    if (!isMineCurrent()) return;
    const pagesForMiner = [...pagesByNum.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => entry);
    const candidates = extractGlossaryCandidates(pagesForMiner, {
      existingGlossary: parseGlossary(glossaryRaw),
      maxCandidates: 20,
      minCount: 2,
      minLabelCount: pagesForMiner.length >= 2 ? 2 : 1,
    });
    renderGlossarySuggestions(candidates);
  } catch (err) {
    if (!isMineCurrent()) return;
    showActionableError('Glossary scan failed', err);
  } finally {
    if (appLifecycle.glossaryMine.token === myToken) {
      dispatchApp({ type: 'FINISH_GLOSSARY_MINE', token: myToken, docId: activeDocId });
    }
    if (btn && !appLifecycle.glossaryMine.running) btn.textContent = 'Suggest terms';
    updateChrome();
  }
}

function stepZoom(dir) {
  const cur = zoomMode === 'fit-width' || zoomMode === 'fit-page' ? 1 : Number(zoomMode) || 1;
  let idx = ZOOM_STEPS.findIndex((z) => z >= cur - 0.01);
  if (idx < 0) idx = ZOOM_STEPS.length - 1;
  const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + dir))];
  zoomMode = String(next);
  $('zoomSel').value = zoomMode;
  applyZoomSizing();
  saveDocMetaNow().catch(() => {});
}

async function handleFileSelect(f) {
  if (!f) return;
  if (!canLoadDoc(appLifecycle)) {
    setStatus('Wait for active load/batch/export to finish or cancel first', 'err');
    return;
  }
  const mb = (f.size / 1048576).toFixed(1);
  startActivity(`Reading ${f.name} (${mb} MB)…`);
  try {
    await loadPdfBytes(await f.arrayBuffer(), f.name);
  } catch (err) {
    stopActivity();
    updateChrome();
    showActionableError('Load failed', err);
  }
}

function bindEvents() {
  $('file').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    try { await handleFileSelect(f); }
    finally { e.target.value = ''; }
  });

  $('btnWelcomeOpen').onclick = (e) => { e.stopPropagation(); $('file').click(); };
  $('dropZone').onclick = () => $('file').click();
  $('dropZone').onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('file').click(); } };

  $('pickLocal').onclick = () => {
    if (!canMutateConfig(appLifecycle)) return;
    cfg.provider = 'local';
    syncSettingsUI();
  };
  $('pickApi').onclick = () => {
    if (!canMutateConfig(appLifecycle)) return;
    cfg.provider = 'api';
    syncSettingsUI();
    openDrawer('apiKey');
  };

  let dragDepth = 0;
  document.body.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dragging'); });
  document.body.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.body.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
  document.body.addEventListener('drop', async (e) => {
    e.preventDefault();
    dragDepth = 0;
    document.body.classList.remove('dragging');
    const f = e.dataTransfer?.files?.[0];
    if (f && f.name.toLowerCase().endsWith('.pdf')) await handleFileSelect(f);
  });

  $('prev').onclick = () => showPage(appLifecycle.session.currentPage - 1);
  $('next').onclick = () => showPage(appLifecycle.session.currentPage + 1);
  $('pageInput').onchange = (e) => showPage(parseInt(e.target.value, 10) || 1);

  $('zoomSel').onchange = (e) => {
    zoomMode = e.target.value;
    applyZoomSizing();
    saveDocMetaNow().catch(() => {});
  };
  $('btnZoomIn').onclick = () => stepZoom(1);
  $('btnZoomOut').onclick = () => stepZoom(-1);

  const chromeTopEl = $('chromeTop');
  if (chromeTopEl && typeof ResizeObserver === 'function') {
    const syncChromeH = () => {
      const h = Math.round(chromeTopEl.getBoundingClientRect().height);
      if (h > 0) document.documentElement.style.setProperty('--chrome-top-h', `${h}px`);
    };
    syncChromeH();
    new ResizeObserver(syncChromeH).observe(chromeTopEl);
  }

  $('btnOutline').onclick = () => {
    const nextHidden = !$('outlinePane').hidden;
    $('outlinePane').hidden = nextHidden;
    $('btnOutline').classList.toggle('active', !nextHidden);
  };
  $('btnCloseOutline').onclick = () => {
    $('outlinePane').hidden = true;
    $('btnOutline').classList.remove('active');
  };
  $('btnSettings').onclick = () => ($('drawer').hidden ? openDrawer() : closeDrawer());
  $('btnCloseDrawer').onclick = closeDrawer;
  $('drawerBackdrop').onclick = closeDrawer;
  if ($('btnSearch')) {
    $('btnSearch').onclick = () => ($('searchModal').hidden ? openSearchModal() : closeSearchModal());
  }
  if ($('btnCloseSearch')) {
    $('btnCloseSearch').onclick = closeSearchModal;
  }
  if ($('searchInput')) {
    $('searchInput').addEventListener('input', () => {
      if (!searchIndexMap || appLifecycle.search.dirty || appLifecycle.search.phase === 'idle') {
        refreshSearchIndex();
      } else {
        renderSearchResults();
      }
    });
    $('searchInput').addEventListener('keydown', async (e) => {
      if (e.key === 'ArrowDown') {
        if (!searchHits.length) return;
        e.preventDefault();
        setActiveSearchIndex(activeSearchIdx + 1);
      } else if (e.key === 'ArrowUp') {
        if (!searchHits.length) return;
        e.preventDefault();
        setActiveSearchIndex(activeSearchIdx - 1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const expectedDocId = appLifecycle.docLoad.docId;
        const expectedPageVersion = appLifecycle.pageOp.pageVersion;
        if (!searchIndexMap || appLifecycle.search.dirty || appLifecycle.search.phase === 'idle') {
          await refreshSearchIndex();
        } else if (appLifecycle.search.phase === 'indexing' && searchIndexPromise) {
          await searchIndexPromise;
        }
        if (!appLifecycle.search.open || $('searchModal')?.hidden) return;
        if (appLifecycle.docLoad.docId !== expectedDocId || appLifecycle.pageOp.pageVersion !== expectedPageVersion) return;
        const hit = searchHits[activeSearchIdx];
        if (hit) jumpToSearchHit(hit);
      }
    });
  }
  $('btnHelp').onclick = () => {
    const nextHidden = !$('helpModal').hidden;
    if (!nextHidden) closeSearchModal();
    $('helpModal').hidden = nextHidden;
  };
  $('btnCloseHelp').onclick = () => { $('helpModal').hidden = true; };

  $('btnTranslate').onclick = () => runTranslateCurrentPage();
  $('btnCancelActive').onclick = () => {
    const action = activeCancelAction(appLifecycle);
    if (action === 'none') return;
    if (action === 'export') {
      cancelExportOp();
      return;
    }
    if (action === 'batch') {
      cancelBatchOp();
      return;
    }
    cancelPageOp();
  };

  $('btnView').onclick = () => {
    if (!canLoadDoc(appLifecycle)) return;
    sideBySide = !sideBySide;
    saveDocMetaNow().catch(() => {});
    showPage(appLifecycle.session.currentPage, { allowAuto: false });
  };

  const setPeek = (on) => {
    $('overlay').classList.toggle('peeking', on);
    $('btnPeek')?.classList.toggle('active', on);
  };
  $('btnPeek').addEventListener('pointerdown', () => setPeek(true));
  $('btnPeek').addEventListener('pointerup', () => setPeek(false));
  $('btnPeek').addEventListener('pointerleave', () => setPeek(false));

  if ($('popEditTr')) {
    $('popEditTr').addEventListener('keydown', (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
        e.preventDefault();
        $('btnPopSaveEdit')?.click();
      }
    });
  }

  document.addEventListener('click', (e) => {
    const target = e.target;
    if (!target || typeof target.closest !== 'function') return;
    if (!$('popover').hidden && !target.closest('#popover') && !target.closest('.blk')) {
      hidePopover();
    }
    if (!$('searchModal').hidden && !target.closest('#searchModal') && !target.closest('#btnSearch')) {
      closeSearchModal();
    }
    if (!$('helpModal').hidden && !target.closest('#helpModal') && !target.closest('#btnHelp')) {
      $('helpModal').hidden = true;
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (activeCancelAction(appLifecycle) === 'export') {
        cancelExportOp();
      }
      if (appLifecycle.confirmGate.kind !== 'none') {
        dispatchApp({ type: 'CANCEL_CONFIRM' });
      }
      closeDrawer();
      hidePopover();
      closeSearchModal();
      $('helpModal').hidden = true;
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      if (doc && appLifecycle.docLoad.docId && appLifecycle.docLoad.phase !== 'loading') {
        e.preventDefault();
        openSearchModal();
        return;
      }
    }
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === '?') {
      const nextHidden = !$('helpModal').hidden;
      if (!nextHidden) closeSearchModal();
      $('helpModal').hidden = nextHidden;
      return;
    }
    if (!doc) return;
    if (e.code === 'Space') { e.preventDefault(); setPeek(true); }
    else if (e.key === 'ArrowLeft') showPage(appLifecycle.session.currentPage - 1);
    else if (e.key === 'ArrowRight') showPage(appLifecycle.session.currentPage + 1);
    else if (e.key === 't' || e.key === 'T') runTranslateCurrentPage();
    else if (e.key === 's' || e.key === 'S') {
      if (!canLoadDoc(appLifecycle)) return;
      sideBySide = !sideBySide;
      saveDocMetaNow().catch(() => {});
      showPage(appLifecycle.session.currentPage, { allowAuto: false });
    }
    else if (e.key === 'g' || e.key === 'G' || e.key === '/') { e.preventDefault(); $('pageInput').focus(); $('pageInput').select(); }
    else if (e.key === '+' || e.key === '=') stepZoom(1);
    else if (e.key === '-') stepZoom(-1);
    else if (e.key === '0') { zoomMode = 'fit-width'; $('zoomSel').value = zoomMode; applyZoomSizing(); saveDocMetaNow().catch(() => {}); }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') setPeek(false);
  });

  $('apiConfig').addEventListener('submit', (e) => e.preventDefault());
  $('srcLang').onchange = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    cfg.sourceLang = e.target.value;
    syncSettingsUI();
    invalidateTranslations(true, { clearEdits: true, isModeToggle: true });
  };
  $('dstLang').onchange = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    cfg.targetLang = e.target.value;
    syncSettingsUI();
    invalidateTranslations(true, { clearEdits: true });
  };
  $('providerSel').onchange = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    cfg.provider = e.target.value;
    if (cfg.provider !== 'local') {
      resetWorker();
      resetWorkerTelemetry({ resetLocalConfirm: true });
    }
    syncSettingsUI();
    invalidateTranslations(true, { clearEdits: true });
  };
  $('presetSel').onchange = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    cfg.preset = e.target.value;
    const p = API_PRESETS[cfg.preset];
    if (p) {
      cfg.thinkingMode = p.thinkingMode;
      if (cfg.preset !== 'custom') {
        cfg.endpoint = p.endpoint;
        cfg.model = p.model;
      }
    }
    syncSettingsUI();
    invalidateTranslations(true, { clearEdits: true });
  };
  $('apiEndpoint').oninput = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    cfg.endpoint = e.target.value.trim();
    invalidateTranslations(false);
  };
  $('apiEndpoint').onchange = () => {
    if (!canMutateConfig(appLifecycle)) return;
    if (doc) showPage(appLifecycle.session.currentPage, { allowAuto: false });
  };
  $('apiModel').oninput = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    cfg.model = e.target.value.trim();
    invalidateTranslations(false);
  };
  $('apiModel').onchange = () => {
    if (!canMutateConfig(appLifecycle)) return;
    if (doc) showPage(appLifecycle.session.currentPage, { allowAuto: false });
  };
  $('apiKey').oninput = (e) => {
    cfg.apiKey = e.target.value;
    try { sessionStorage.setItem('pdf-translator:api-key', cfg.apiKey); } catch {}
  };
  $('chkAuto').onchange = (e) => { cfg.autoTranslate = e.target.checked; };
  $('chkForceOcr').onchange = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    cfg.forceOcr = e.target.checked;
    saveDocMetaNow().catch(() => {});
    invalidateTranslations(true, { isModeToggle: true });
  };
  if ($('chkDeepLayout')) {
    $('chkDeepLayout').onchange = (e) => {
      if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
      cfg.deepLayout = Boolean(e.target.checked);
      saveDocMetaNow().catch(() => {});
      invalidateTranslations(true, { isModeToggle: true });
    };
  }
  if ($('chkPreserveTech')) {
    $('chkPreserveTech').onchange = (e) => {
      if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
      cfg.preserveTechnical = e.target.checked;
      saveDocMetaNow().catch(() => {});
      invalidateTranslations(true, { isModeToggle: true });
    };
  }
  if ($('exportFontFile')) {
    $('exportFontFile').onchange = async (e) => {
      const f = e.target.files?.[0];
      if (!f || !canMutateConfig(appLifecycle)) { e.target.value = ''; return; }
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (!isSupportedTrueType(bytes)) {
          showActionableError('Unsupported font', new Error('Please choose a valid TrueType (.ttf or .ttc) font file (CFF/WOFF fonts are not supported).'));
          return;
        }
        let parsed = null;
        try {
          parsed = parseTrueType(bytes);
        } catch {
          parsed = null;
        }
        destroyAllHarfBuzzHandles();
        customExportFont = { name: f.name, bytes, parsed };
        await cacheStore.setDocMeta(EXPORT_FONT_IDB_KEY, { name: f.name, bytes }).catch(() => {});
        syncSettingsUI();
        setStatus(`Loaded export font: ${f.name}`, 'ok');
      } catch (err) {
        showActionableError('Font load failed', err);
      } finally {
        e.target.value = '';
      }
    };
  }
  if ($('btnClearExportFont')) {
    $('btnClearExportFont').onclick = async () => {
      if (!canMutateConfig(appLifecycle)) return;
      destroyAllHarfBuzzHandles();
      customExportFont = null;
      await cacheStore.setDocMeta(EXPORT_FONT_IDB_KEY, null).catch(() => {});
      syncSettingsUI();
      setStatus('Cleared custom export font');
    };
  }
  $('fontPref').onchange = async (e) => {
    cfg.fontPref = e.target.value;
    await saveDocMetaNow();
    const st = pageState.peek(appLifecycle.session.currentPage);
    if (st?.blocks?.length) drawOverlay(st.blocks);
  };

  $('glossaryText').oninput = (e) => {
    if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
    glossaryRaw = e.target.value;
    glossaryEntries = parseGlossary(glossaryRaw);
    $('glossaryCount').textContent = `${glossaryEntries.length} terms`;
    invalidateTranslations(false);
    saveDocMetaNow().catch(() => {});
  };
  $('glossaryFile').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f || !canMutateConfig(appLifecycle)) { e.target.value = ''; return; }
    try {
      glossaryRaw = await f.text();
      if (!canMutateConfig(appLifecycle)) { syncSettingsUI(); return; }
      glossaryEntries = parseGlossary(glossaryRaw);
      syncSettingsUI();
      saveDocMetaNow().catch(() => {});
      await invalidateTranslations();
      setStatus(`Loaded ${glossaryEntries.length} glossary terms`, 'ok');
    } finally {
      e.target.value = '';
    }
  };
  $('btnClearGlossary').onclick = () => {
    if (!canMutateConfig(appLifecycle)) return;
    glossaryRaw = '';
    glossaryEntries = [];
    if ($('glossarySuggestions')) {
      $('glossarySuggestions').innerHTML = '';
      $('glossarySuggestions').hidden = true;
    }
    syncSettingsUI();
    saveDocMetaNow().catch(() => {});
    invalidateTranslations();
  };
  if ($('btnSuggestGlossary')) {
    $('btnSuggestGlossary').onclick = () => runSuggestGlossary();
  }
  if ($('btnShowHidden')) {
    $('btnShowHidden').onclick = async () => {
      const r0 = getReader();
      if (!doc || !r0.docId || r0.translating || !canLoadDoc(appLifecycle)) return;
      const pageNum = r0.currentPage;
      const prefix = overrideKey(pageNum, '');
      const hiddenIds = Object.keys(r0.overrides?.hidden || {})
        .filter((k) => k.startsWith(prefix))
        .map((k) => k.slice(prefix.length));
      if (!hiddenIds.length) return;
      for (const idStr of hiddenIds) {
        dispatchApp({ type: 'SET_BLOCK_OVERRIDE', page: pageNum, blockId: idStr, patch: { hidden: false } });
      }
      const st = pageState.get(pageNum);
      if (st?.blocks) {
        const nextBlocks = applyOverridesToBlocks(st.blocks, pageNum, appLifecycle.session.overrides);
        setPageState(pageNum, { ...st, blocks: nextBlocks });
        drawOverlay(nextBlocks);
      }
      updateChrome();
      setStatus(`Restored ${hiddenIds.length} hidden block(s)`, 'ok');
      await saveDocMetaNow();
    };
  }

  $('btnBatch').onclick = () => runBatch();
  $('btnCancel').onclick = () => {
    if (activeCancelAction(appLifecycle) === 'batch') {
      cancelBatchOp();
    }
  };
  $('btnExport').onclick = () => {
    if (activeCancelAction(appLifecycle) === 'export') {
      cancelExportOp();
      return;
    }
    doExport();
  };
  $('btnClosePop').onclick = hidePopover;
  $('btnCopyPop').onclick = async () => {
    if (!activePopoverBlock?.tr) return;
    try {
      await navigator.clipboard.writeText(activePopoverBlock.tr);
      $('btnCopyPop').textContent = 'Copied!';
    } catch {}
  };
  if ($('btnPopSaveEdit')) {
    $('btnPopSaveEdit').onclick = async () => {
      const r0 = getReader();
      if (!activePopoverBlock || !doc || !r0.docId || !canLoadDoc(appLifecycle)) return;
      const blk = activePopoverBlock;
      const pageNum = r0.currentPage;
      const activeDocId = r0.docId;
      const raw = $('popEditTr')?.value ?? '';
      const trimmed = raw.trim();
      dispatchApp({
        type: 'SET_BLOCK_OVERRIDE',
        page: pageNum,
        blockId: blk.id,
        patch: { text: trimmed ? trimmed : null },
      });
      const st = pageState.get(pageNum);
      if (st?.blocks) {
        let nextBlocks = applyOverridesToBlocks(st.blocks, pageNum, appLifecycle.session.overrides);
        if (!trimmed) {
          const restored = await restoreCachedTranslations(st.blocks, pageNum);
          if (appLifecycle.docLoad.docId !== activeDocId) return;
          nextBlocks = restored.blocks;
        }
        setPageState(pageNum, { ...st, blocks: nextBlocks });
        drawOverlay(nextBlocks);
      }
      hidePopover();
      updateChrome();
      setStatus(trimmed ? 'Saved block edit' : 'Reset block edit', 'ok');
      await saveDocMetaNow();
    };
  }
  if ($('btnPopHide')) {
    $('btnPopHide').onclick = async () => {
      const r0 = getReader();
      if (!activePopoverBlock || !doc || !r0.docId || !canLoadDoc(appLifecycle)) return;
      const blk = activePopoverBlock;
      const pageNum = r0.currentPage;
      dispatchApp({
        type: 'SET_BLOCK_OVERRIDE',
        page: pageNum,
        blockId: blk.id,
        patch: { hidden: true },
      });
      const st = pageState.get(pageNum);
      if (st?.blocks) {
        const nextBlocks = applyOverridesToBlocks(st.blocks, pageNum, appLifecycle.session.overrides);
        setPageState(pageNum, { ...st, blocks: nextBlocks });
        drawOverlay(nextBlocks);
      }
      hidePopover();
      updateChrome();
      setStatus('Block hidden (original visible)', 'ok');
      await saveDocMetaNow();
    };
  }
  $('btnRetranslate').onclick = async () => {
    const r0 = getReader();
    if (!activePopoverBlock || !doc || !r0.docId || r0.translating || !canLoadDoc(appLifecycle)) return;
    cancelPrefetch();
    const blk = activePopoverBlock;
    hidePopover();
    const myNav = r0.navSeq;
    const targetPage = r0.currentPage;
    const activeDocId = r0.docId;
    const snapModeKey = modeCacheKey();
    const snapPageVersion = r0.pageVersion;
    dispatchApp({
      type: 'START_TRANSLATE',
      navSeq: myNav,
      phase: 'extracting',
      page: targetPage,
      docId: activeDocId,
      modeKey: snapModeKey,
      pageVersion: snapPageVersion,
    });
    if (!appLifecycle.session.translating || appLifecycle.pageOp.phase === 'idle') return;
    const opStamp = {
      opToken: appLifecycle.pageOp.opToken,
      docId: activeDocId,
      modeKey: snapModeKey,
      pageVersion: snapPageVersion,
      navSeq: myNav,
    };
    abortActiveTranslate();
    const ctrl = new AbortController();
    activeTranslateCtrl = ctrl;
    updateChrome();
    startActivity(`Re-translating block on page ${targetPage}…`);
    try {
      if (appLifecycle.session.overrides?.edited?.[overrideKey(targetPage, blk.id)]) {
        dispatchApp({
          type: 'SET_BLOCK_OVERRIDE',
          page: targetPage,
          blockId: blk.id,
          patch: { text: null },
        });
        await saveDocMetaNow();
        if (shouldAbortPageOp(appLifecycle, opStamp)) return;
      }
      await translateBlocksForPage(targetPage, {
        forceSingleBlock: blk,
        signal: ctrl.signal,
        opStamp,
        shouldStop: () => shouldAbortPageOp(appLifecycle, opStamp),
      });
      if (shouldAbortPageOp(appLifecycle, opStamp)) return;
      stopActivity();
      setStatus(`Re-translated block on page ${targetPage}`, 'ok');
    } catch (err) {
      if (!isNavCurrent(appLifecycle, myNav)) return;
      stopActivity();
      showActionableError('Re-translate failed', err, { suggestApi: true });
    } finally {
      if (activeTranslateCtrl === ctrl) activeTranslateCtrl = null;
      if (appLifecycle.pageOp.opToken === opStamp.opToken) {
        dispatchApp({ type: 'FINISH_PAGE_OP', opToken: opStamp.opToken });
      }
      if (isNavCurrent(appLifecycle, myNav)) {
        if (appLifecycle.session.translating) {
          dispatchApp({ type: 'FINISH_TRANSLATE', navSeq: myNav });
        }
        updateChrome();
      }
    }
  };

  let resizeRafId = null;
  window.addEventListener('resize', () => {
    if (resizeRafId !== null) return;
    resizeRafId = requestAnimationFrame(() => {
      resizeRafId = null;
      applyZoomSizing();
    });
  });

  onPhase((ev) => {
    if (ev.phase === 'init') {
      modelShards.clear();
      dispatchApp({ type: 'WORKER_INIT' });
    } else if (ev.phase === 'ready') {
      const wasNetworkLoad = appLifecycle.worker.fromNetwork;
      modelShards.clear();
      dispatchApp({ type: 'WORKER_READY' });
      if (!appLifecycle.session.translating && !appLifecycle.session.batchRunning) return;
      startActivity(currentBlockLabel || 'Model ready on WebGPU — translating…', currentBlockPct);
      if (wasNetworkLoad) {
        hasCachedLocalWeights().then((cached) => {
          if (!cached && cfg.provider === 'local') {
            showNotice(
              'Browser storage quota prevented caching the ~3 GB local model, so it will re-download after a page reload. Free up disk space or use an API provider in Settings.',
              {
                actions: [
                  {
                    label: 'Open API Settings',
                    onClick: () => {
                      if (!canMutateConfig(appLifecycle)) return;
                      cfg.provider = 'api';
                      syncSettingsUI();
                      openDrawer('apiKey');
                    },
                  },
                  { label: 'Dismiss' },
                ],
              }
            );
          }
        }).catch(() => {});
      }
      return;
    }
    if (!appLifecycle.session.translating && !appLifecycle.session.batchRunning) return;
    if (ev.phase === 'generate') {
      if (currentBlockLabel) startActivity(currentBlockLabel, currentBlockPct);
    } else if (ev.text) {
      startActivity(ev.text);
    }
  });

  onProgress((p) => {
    if (p?.status === 'ready') {
      modelShards.clear();
      dispatchApp({ type: 'WORKER_READY' });
      if (appLifecycle.session.translating || appLifecycle.session.batchRunning) {
        startActivity('Model ready on WebGPU — translating…');
      }
      return;
    }
    if (!appLifecycle.session.translating && !appLifecycle.session.batchRunning) return;
    if (p?.text) { startActivity(p.text); return; }
    const fromNet = Boolean(p && p.fromCache === false && p.total > 1048576);
    const agg = aggregateShardProgress(modelShards, p, appLifecycle.worker.maxPct);
    if (fromNet || agg) {
      dispatchApp({
        type: 'WORKER_PROGRESS',
        pct: agg ? agg.pct : appLifecycle.worker.maxPct,
        fromNetwork: fromNet,
      });
    }
    if (agg) {
      const isNet = appLifecycle.worker.fromNetwork;
      const mb = (n) => Math.round(n / 1048576);
      if (agg.pct >= 100 && agg.total > 50 * 1048576) {
        startActivity(
          isNet
            ? `Downloaded ${mb(agg.total)} MB — caching weights & compiling WebGPU shaders…`
            : `Loaded ${mb(agg.total)} MB from cache — compiling WebGPU shaders…`
        );
      } else if (agg.total > 1048576) {
        startActivity(
          isNet
            ? `Downloading model ${agg.pct}% (${mb(agg.loaded)} / ${mb(agg.total)} MB)`
            : `Loading cached model ${agg.pct}% (${mb(agg.loaded)} / ${mb(agg.total)} MB)`,
          agg.pct
        );
      }
    }
  });
}

function isAllowedUrlScheme(raw, allowed) {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const parsed = new URL(raw, location.href);
    return allowed.has(parsed.protocol);
  } catch {
    return false;
  }
}

function parseUrlStartPage(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 1 ? n : null;
}

(async () => {
  telemetry.setGauge('harfbuzzActiveFonts', harfBuzzFontCache.size);
  populateSelects();
  try { cfg.apiKey = sessionStorage.getItem('pdf-translator:api-key') || ''; } catch {}
  const validLangCodes = new Set(LANGUAGES.map((l) => l.code));
  const rawSource = params.get('source');
  if (rawSource === 'auto' || (rawSource && validLangCodes.has(rawSource))) {
    cfg.sourceLang = rawSource;
  }
  const rawTarget = params.get('target');
  if (rawTarget && validLangCodes.has(rawTarget)) {
    cfg.targetLang = rawTarget;
  }
  const rawPreset = params.get('preset');
  if (rawPreset && Object.prototype.hasOwnProperty.call(API_PRESETS, rawPreset)) {
    cfg.provider = 'api';
    cfg.preset = rawPreset;
    Object.assign(cfg, { endpoint: API_PRESETS[cfg.preset].endpoint, model: API_PRESETS[cfg.preset].model, thinkingMode: API_PRESETS[cfg.preset].thinkingMode });
  }
  const rawApi = params.get('api');
  if (rawApi && isAllowedUrlScheme(rawApi, new Set(['http:', 'https:']))) {
    cfg.provider = 'api';
    cfg.preset = 'custom';
    cfg.endpoint = rawApi;
    cfg.thinkingMode = API_PRESETS.custom.thinkingMode;
    const rawModel = params.get('model');
    if (rawModel && rawModel.trim()) cfg.model = rawModel.trim();
  }
  try {
    const savedFont = await cacheStore.getDocMeta(EXPORT_FONT_IDB_KEY);
    if (savedFont?.name && savedFont?.bytes) {
      const u8 = savedFont.bytes instanceof Uint8Array
        ? savedFont.bytes
        : (savedFont.bytes instanceof ArrayBuffer ? new Uint8Array(savedFont.bytes) : null);
      if (u8 && u8.byteLength > 0 && isSupportedTrueType(u8)) {
        let parsed = null;
        try {
          parsed = parseTrueType(u8);
        } catch {
          parsed = null;
        }
        customExportFont = { name: String(savedFont.name), bytes: u8, parsed };
      }
    }
  } catch {}
  syncSettingsUI();
  bindEvents();
  $('file').disabled = false;
  $('bootOverlay').hidden = true;
  setStatus('Ready');
  updateChrome();

  window.addEventListener('error', (ev) => {
    if (ev?.message) showActionableError('App error', new Error(ev.message));
  });
  window.addEventListener('unhandledrejection', (ev) => {
    const msg = ev?.reason?.message || String(ev?.reason || '');
    if (msg && msg !== 'Cancelled' && ev?.reason?.name !== 'AbortError') showActionableError('App error', new Error(msg));
  });

  const pdfUrl = params.get('pdf');
  const start = parseUrlStartPage(params.get('page'));
  if (pdfUrl && isAllowedUrlScheme(pdfUrl, new Set(['http:', 'https:', 'blob:']))) {
    try {
      startActivity('Fetching PDF…');
      const res = await fetch(pdfUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadPdfBytes(await res.arrayBuffer(), pdfUrl.split('/').pop() || 'document.pdf', start);
    } catch (err) {
      stopActivity();
      showActionableError('Load failed', err);
    }
  }
})();
