// Main reader controller: vendored pdf.js, scale-1.5 direct-canvas PP-OCRv6,
// 5x concurrent API pool, live WebGPU TextStreamer, non-blocking page navigation,
// smart page+1 prefetch, native book typography matching, and lossless export.
import * as pdfjsLib from './vendor/pdf.js';
import {
  extractDigitalBlocks, groupOcrItems, computeSafeSlack, coordinateTierSizes, harmonizeBlockWeights,
} from './layout.js';
import { sampleBlockColors, rgbCss } from './background.js';
import { ocrCanvas } from './ocr.js';
import {
  LANGUAGES, API_PRESETS, PROMPT_VERSION, isNonLatinLang,
  parseGlossary, lookupGlossaryExact, cleanOutput, aggregateShardProgress,
} from './prompt.js';
import {
  translateText, providerCacheId, onProgress, onPhase,
  resetWorker, cancelActive, isLocalWorkerReady, runConcurrentPool,
} from './translator.js';
import {
  hashKey, getTranslation, setTranslation,
  getPageBlocks, setPageBlocks, getAllPageBlocks, getDocMeta, setDocMeta,
} from './cache.js';
import { exportPdf, downloadBytes } from './export.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.js', import.meta.url).href;

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2];
const API_CONCURRENCY = 5;
const LAYOUT_CACHE_REV = 'v5';

const FONT_STACKS = {
  serif: 'Charter, "Iowan Old Style", Georgia, "Liberation Serif", "Times New Roman", serif',
  sans: '-apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif',
  mono: 'ui-monospace, Menlo, Consolas, monospace',
};

let doc = null;
let originalBytes = null;
let docId = '';
let docName = 'document';
let total = 0;
let pageNo = 1;
let pageW = 595;
let pageH = 842;
let zoomMode = 'fit-width';
let sideBySide = false;
let translating = false;
let exporting = false;
let pageCancel = false;
let batchRunning = false;
let batchCancel = false;
let navSeq = 0;
let prefetchTimer = null;
let prefetchCtrl = null;
let prefetchCancel = false;
let glossaryRaw = '';
let glossaryEntries = [];
let activePopoverBlock = null;
let localModelConfirmed = false;
let pendingNoticeCancel = null;
let currentBlockLabel = '';
let currentBlockPct = null;
const modelShards = new Map();
let maxModelPct = 0;
let activityTimer = null;
let activityStart = 0;

// pageNo -> { mode: 'pdf'|'ocr', blocks: [...] }
const pageState = new Map();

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
  fontPref: 'auto',
};

function modeCacheKey() {
  return cfg.forceOcr ? `ocr-${LAYOUT_CACHE_REV}` : `auto-${LAYOUT_CACHE_REV}`;
}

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
  $('progressTrack').hidden = false;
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
  setStatus(text);
}

function stopActivity() {
  $('activityBar').hidden = true;
  $('progressTrack').hidden = true;
  $('progressFill').classList.remove('indeterminate');
  $('progressFill').style.width = '0%';
  if (activityTimer) { clearInterval(activityTimer); activityTimer = null; }
  $('activityTime').textContent = '';
  currentBlockLabel = '';
  currentBlockPct = null;
}

function cancelPrefetch() {
  prefetchCancel = true;
  if (prefetchTimer) { clearTimeout(prefetchTimer); prefetchTimer = null; }
  if (prefetchCtrl) { prefetchCtrl.abort(); prefetchCtrl = null; }
}

function hideNotice() {
  $('noticeBar').hidden = true;
  $('noticeActions').innerHTML = '';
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
  if ($('fontPref')) $('fontPref').value = cfg.fontPref;
  const scriptNote = $('exportScriptNote');
  if (scriptNote) scriptNote.hidden = !isNonLatinLang(cfg.targetLang);
  $('glossaryText').value = glossaryRaw;
  $('glossaryCount').textContent = `${glossaryEntries.length} terms`;
  $('cfgPill').textContent = `${cfg.sourceLang.toUpperCase()}→${cfg.targetLang.toUpperCase()} · ${providerShortLabel()}`;
  $('pickLocal')?.classList.toggle('active', cfg.provider === 'local');
  $('pickApi')?.classList.toggle('active', cfg.provider === 'api');
}

function updateChrome() {
  const loaded = !!doc;
  $('readerControls').hidden = !loaded;
  $('docTitle').hidden = !loaded;
  $('viewerMeta').hidden = !loaded && !$('status').classList.contains('err');
  $('btnTranslate').hidden = !loaded;
  $('btnView').hidden = !loaded;
  $('btnPeek').hidden = !loaded;
  $('btnExport').hidden = !loaded;
  $('transTag').hidden = !sideBySide;

  // Non-blocking page navigation: user can flip pages even during single-page translation.
  const navLocked = !loaded || batchRunning || exporting;
  $('pageInput').disabled = navLocked;
  $('pageInput').value = loaded ? String(pageNo) : '1';
  $('pageInput').max = String(total || 1);
  $('pageTotal').textContent = loaded ? `/ ${total}` : '/ –';
  $('prev').disabled = navLocked || pageNo <= 1;
  $('next').disabled = navLocked || pageNo >= total;
  $('btnTranslate').disabled = !loaded || translating || batchRunning || exporting;
  $('btnView').disabled = !loaded;
  $('btnView').classList.toggle('active', sideBySide);
  $('btnView').textContent = sideBySide ? 'Single page' : 'Side-by-side';
  $('btnPeek').disabled = !loaded;
  $('btnBatch').disabled = !loaded || batchRunning || translating || exporting;
  $('btnCancel').disabled = !batchRunning;
  const hasAny = [...pageState.values()].some((s) => s.blocks?.some((b) => b.tr));
  $('btnExport').disabled = !loaded || translating || exporting || !hasAny;
}

async function saveDocMetaNow(extra = {}) {
  if (!docId) return;
  try {
    const cur = (await getDocMeta(docId)) || {};
    await setDocMeta(docId, {
      ...cur,
      lastPage: pageNo,
      forceOcr: cfg.forceOcr,
      fontPref: cfg.fontPref,
      glossaryText: glossaryRaw,
      ...extra,
    });
  } catch {}
}

// Book-wide cache key (page-agnostic) so repeated headers/captions/labels reuse instantly across pages.
async function translationKey(text) {
  const gHash = glossaryEntries.length ? await hashKey(glossaryRaw) : '0';
  return hashKey(`${docId}|${providerCacheId(cfg)}|${cfg.sourceLang}|${cfg.targetLang}|${gHash}|${PROMPT_VERSION}|${text}`);
}

function computeDisplayWidth() {
  const viewer = $('viewer');
  const availW = Math.max(320, (viewer.clientWidth || window.innerWidth) - 48);
  const availH = Math.max(420, window.innerHeight - 130);
  if (zoomMode === 'fit-page') {
    const byH = pageW * (availH / pageH);
    const maxW = sideBySide ? (availW - 20) / 2 : availW;
    return Math.round(Math.min(byH, maxW));
  }
  if (zoomMode === 'fit-width') {
    if (sideBySide) return Math.round(Math.min(680, (availW - 20) / 2));
    return Math.round(Math.min(880, availW));
  }
  const factor = Number(zoomMode) || 1;
  return Math.round(pageW * 1.45 * factor);
}

const renderTasks = new WeakMap();

async function renderCanvas(pdfPage, canvas) {
  const prev = renderTasks.get(canvas);
  if (prev) {
    try { prev.cancel(); } catch {}
    await prev.promise.catch(() => {});
  }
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
  }
  return vp;
}

// Render offscreen canvas at optimal scale 1.5 (~893x1263 on A4) for PP-OCRv6 + pixel sampling:
// 32-48% faster OCR, 3x smaller getImageData readback, and higher diacritic accuracy than 2.6x Retina.
async function renderOcrCanvas(pdfPage) {
  const vp1 = pdfPage.getViewport({ scale: 1 });
  const maxDim = Math.max(vp1.width, vp1.height);
  const scale = maxDim * 1.5 > 1600 ? 1600 / maxDim : 1.5;
  const vp = pdfPage.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width);
  c.height = Math.round(vp.height);
  await pdfPage.render({ canvasContext: c.getContext('2d', { willReadFrequently: true }), viewport: vp }).promise;
  return { canvas: c, vp1 };
}

function applyZoomSizing() {
  if (!doc) return;
  const w = computeDisplayWidth();
  $('page').style.width = `${w}px`;
  if (sideBySide) $('origPage').style.width = `${w}px`;
  const st = pageState.get(pageNo);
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

function fitText(el, start, min, oneLine, lineHeight, maxH = null) {
  let s = start;
  el.style.fontSize = `${s}px`;
  if (!oneLine) el.style.lineHeight = String(lineHeight || 1.24);
  // Before shrinking a prose block, allow safe empty vertical slack below it if text overflows slightly.
  if (!oneLine && maxH && el.scrollHeight > el.clientHeight + 1) {
    const needed = Math.min(maxH, el.scrollHeight + 1);
    el.style.height = `${needed}px`;
  }
  let guard = 70;
  while (guard-- > 0 && s > min) {
    const over = oneLine ? el.scrollWidth > el.clientWidth + 1 : el.scrollHeight > el.clientHeight + 1;
    if (!over) break;
    s -= 0.4;
    el.style.fontSize = `${s}px`;
  }
  return s;
}

// Incremental single-block DOM update (avoids tearing down #overlay during live token streaming).
function upsertBlockEl(b, k, { streaming = false, slackPt = 0, forcedSizePt = null } = {}) {
  const layer = $('overlay');
  layer.lang = cfg.targetLang || 'en';
  const key = String(b.id);
  let el = layer.querySelector(`.blk[data-block-id="${key}"]`);
  if (!b.tr) {
    if (el) el.remove();
    return null;
  }
  if (!el) {
    el = document.createElement('div');
    el.dataset.blockId = key;
    el.addEventListener('click', (ev) => showPopover(b, ev));
    layer.appendChild(el);
  }
  const justified = b.kind === 'prose' && b.align === 'justify';
  el.className = `blk ${b.kind}${justified ? ' justified' : ''}${streaming ? ' streaming' : ''}`;
  el.style.left = `${b.box.x * k}px`;
  el.style.top = `${b.box.y * k}px`;
  el.style.width = `${b.box.w * k}px`;
  el.style.height = `${b.box.h * k}px`;
  const split = b.bg?.splitBg;
  if (split) {
    const pct = Math.round(split.seamRatio * 100);
    el.style.background = `linear-gradient(to bottom, ${rgbCss(split.top)} 0%, ${rgbCss(split.top)} ${pct}%, ${rgbCss(split.bottom)} ${pct}%, ${rgbCss(split.bottom)} 100%)`;
    el.style.paddingTop = `${Math.round(b.box.h * k * split.seamRatio)}px`;
  } else {
    el.style.background = rgbCss(b.bg?.bg || [252, 251, 248]);
    el.style.paddingTop = '';
  }
  el.style.color = rgbCss(b.bg?.fg || [22, 22, 24]);
  el.style.fontFamily = resolveFontStack(b);
  el.style.fontWeight = (b.bold || b.kind === 'label' || b.bg?.inverted) ? '700' : '400';
  el.style.fontStyle = b.italic ? 'italic' : 'normal';
  el.style.textAlign = b.align || 'left';
  el.style.textIndent = b.kind === 'prose' && b.indent ? `${b.indent * k}px` : '0';
  el.textContent = b.tr;
  el.title = b.text;

  const baseSize = forcedSizePt !== null ? forcedSizePt : (b.size || 10.5);
  const availLabelH = split ? b.box.h * k * (1 - split.seamRatio) : b.box.h * k;
  const startPx = b.kind === 'label'
    ? Math.min((b.size || 10) * k * 1.08, availLabelH * 0.88)
    : baseSize * k;
  const maxHPx = b.kind === 'prose' && slackPt > 0 ? (b.box.h + slackPt) * k : null;
  const fittedPx = fitText(el, Math.max(6.5, startPx), 5.5, b.kind === 'label', b.lineHeight || 1.24, maxHPx);
  return fittedPx / k;
}

// Coordinate fitted font sizes across siblings in the same typographic tier so all
// same-size paragraphs/items on a page render at one calm, uniform English font size.
function harmonizeOverlayTiers(blocks, k) {
  const translated = (blocks || []).filter((b) => b.tr);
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
  $('popSrc').textContent = block.text;
  $('popTr').textContent = block.tr || '';
  $('btnCopyPop').textContent = 'Copy';
  const pop = $('popover');
  pop.hidden = false;
  const x = Math.min(window.innerWidth - 390, Math.max(12, ev.clientX + 10));
  const y = Math.min(window.innerHeight - 280, Math.max(58, ev.clientY + 10));
  pop.style.left = `${x}px`;
  pop.style.top = `${y}px`;
}

function hidePopover() {
  activePopoverBlock = null;
  $('popover').hidden = true;
}

async function hasCachedLocalWeights() {
  try {
    if (!('caches' in self)) return false;
    const names = await caches.keys();
    if (!names.includes('transformers-cache')) return false;
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    return keys.some((r) => r.url.includes('translategemma') && r.url.includes('onnx_data'));
  } catch {
    return false;
  }
}

async function ensureLocalModelReady() {
  if (cfg.provider !== 'local' || localModelConfirmed || isLocalWorkerReady()) return;
  if (!navigator.gpu) {
    throw new Error('WebGPU is unavailable in this browser — switch to an API provider in Settings (0 GB disk).');
  }
  if (await hasCachedLocalWeights()) {
    localModelConfirmed = true;
    return;
  }
  // Never trust storage.estimate().quota alone (Chromium reports 10 GiB even on nearly-full disks).
  // Ask once inline before triggering the ~3.0 GB first-time model download.
  stopActivity();
  setStatus('Confirm local model download');
  const choice = await new Promise((resolve) => {
    pendingNoticeCancel = () => { pendingNoticeCancel = null; hideNotice(); resolve('cancel'); };
    const finish = (v) => { pendingNoticeCancel = null; resolve(v); };
    showNotice(
      'First-time local model download (~3.0 GB): TranslateGemma 4B runs privately in WebGPU and caches in browser storage (needs ≥ 6 GB free disk; first shader compile takes ~15–40 s).',
      {
        actions: [
          { label: 'Download & Translate', primary: true, onClick: () => finish('download') },
          {
            label: 'Use API key instead (0 GB)',
            onClick: () => {
              cfg.provider = 'api';
              syncSettingsUI();
              openDrawer('apiKey');
              finish('api');
            },
          },
          { label: 'Cancel', onClick: () => finish('cancel') },
        ],
      }
    );
  });
  if (choice === 'api') throw new Error('SwitchedToApi');
  if (choice !== 'download') throw new Error('Cancelled');
  localModelConfirmed = true;
}

async function extractPage(n, { silent = false } = {}) {
  const modeKey = modeCacheKey();
  const cached = await getPageBlocks(docId, n, modeKey);
  if (cached?.blocks) return cached;

  const pdfPage = await doc.getPage(n);
  const { canvas: c, vp1 } = await renderOcrCanvas(pdfPage);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  const rgba = ctx.getImageData(0, 0, c.width, c.height).data;
  const sx = c.width / vp1.width;
  const sy = c.height / vp1.height;

  let mode = 'pdf';
  let blocks = [];
  if (!cfg.forceOcr) {
    const tc = await pdfPage.getTextContent();
    const res = extractDigitalBlocks(tc, vp1);
    if (res.isDigital) blocks = res.blocks;
    else mode = 'ocr';
  } else {
    mode = 'ocr';
  }

  if (mode === 'ocr') {
    if (!silent) startActivity(`Page ${n}: scanning with PP-OCRv6…`);
    const raw = await ocrCanvas(c, cfg.sourceLang, silent ? null : (msg) => startActivity(msg));
    const isDark = (pxBox) => sampleBlockColors(rgba, c.width, c.height, pxBox, { preferSides: true }).dark;
    blocks = groupOcrItems(raw, c.width, c.height, vp1.width, vp1.height, isDark);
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
  await setPageBlocks(docId, n, modeKey, record);
  return record;
}

async function restoreCachedTranslations(blocks) {
  let hits = 0;
  const out = [];
  for (const b of blocks) {
    const k = await translationKey(b.text);
    const val = await getTranslation(k);
    if (val !== null) {
      hits++;
      out.push({ ...b, tr: cleanOutput(val) });
    } else {
      out.push({ ...b, tr: '' });
    }
  }
  return { blocks: out, hits };
}

async function translateBlocksForPage(n, { forceSingleBlock = null, silent = false, signal = null, shouldStop = null } = {}) {
  const stopCheck = shouldStop || (() => pageCancel || batchCancel);
  const extracted = await extractPage(n, { silent });
  if (stopCheck()) throw new Error('Cancelled');
  const blocks = extracted.blocks.map((b) => ({ ...b }));
  if (!blocks.length) {
    if (!silent) pageState.set(n, { mode: extracted.mode, blocks: [] });
    return { mode: extracted.mode, blocks: [], hits: 0, translated: 0 };
  }

  // Phase 1: Instant cache hits + exact glossary fast-path + in-page identical-text grouping.
  let hits = 0;
  let translated = 0;
  const workGroups = [];
  const byText = new Map();

  for (const b of blocks) {
    const key = await translationKey(b.text);
    const force = forceSingleBlock && b.id === forceSingleBlock.id;
    const cached = force ? null : await getTranslation(key);
    if (cached !== null) {
      b.tr = cleanOutput(cached);
      hits++;
      continue;
    }
    const fastHit = lookupGlossaryExact(b.text, glossaryEntries);
    if (fastHit !== null) {
      b.tr = fastHit;
      await setTranslation(key, fastHit);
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

  if (!silent && n === pageNo) drawOverlay(blocks);

  // Confirm first-time ~3.0 GB WebGPU download once before starting uncached local work.
  if (workGroups.length && cfg.provider === 'local') {
    if (silent && !isLocalWorkerReady()) return { mode: extracted.mode, blocks, hits, translated };
    if (!silent) await ensureLocalModelReady();
  }

  // Phase 2: Bounded concurrent pool (5x for API, 1x for local WebGPU with live TextStreamer).
  const concurrency = cfg.provider === 'api' ? API_CONCURRENCY : 1;
  let doneGroups = 0;
  const totalGroups = workGroups.length;

  await runConcurrentPool(workGroups, concurrency, async (grp) => {
    if (stopCheck()) throw new Error('Cancelled');
    const idxNow = Math.min(totalGroups, doneGroups + 1);
    if (!silent) {
      const pct = Math.round(((doneGroups + 0.5) / Math.max(1, totalGroups)) * 100);
      currentBlockLabel = `Page ${n} (${extracted.mode.toUpperCase()}): translating ${idxNow} / ${totalGroups}…`;
      currentBlockPct = pct;
      const indet = cfg.provider === 'local' && !isLocalWorkerReady();
      startActivity(currentBlockLabel, indet ? null : pct);
    }

    const tr = await translateText(grp.text, cfg, glossaryEntries, {
      signal,
      onToken: silent ? null : (partial) => {
        if (n !== pageNo || stopCheck()) return;
        const k = dispScale();
        for (const b of grp.blocks) {
          b.tr = partial;
          upsertBlockEl(b, k, { streaming: true });
        }
      },
    });

    await setTranslation(grp.key, tr);
    doneGroups++;
    for (const b of grp.blocks) {
      b.tr = tr;
      translated++;
      if (!silent && n === pageNo && !stopCheck()) {
        upsertBlockEl(b, dispScale(), { streaming: false });
      }
    }
    if (!silent) {
      const pct = Math.round((doneGroups / Math.max(1, totalGroups)) * 100);
      currentBlockLabel = `Page ${n} (${extracted.mode.toUpperCase()}): translating ${Math.min(totalGroups, doneGroups + 1)} / ${totalGroups}…`;
      currentBlockPct = pct;
      if (doneGroups < totalGroups) startActivity(currentBlockLabel, pct);
    }
  }, stopCheck);

  if (stopCheck()) throw new Error('Cancelled');
  if (!silent) {
    currentBlockLabel = '';
    currentBlockPct = null;
    pageState.set(n, { mode: extracted.mode, blocks });
    if (n === pageNo) harmonizeOverlayTiers(blocks, dispScale());
  }
  return { mode: extracted.mode, blocks, hits, translated };
}

function schedulePrefetch(nextPage, expectedNav) {
  cancelPrefetch();
  if (!doc || nextPage < 1 || nextPage > total || batchRunning || exporting) return;
  if (cfg.provider === 'local' && !isLocalWorkerReady()) return;

  prefetchCancel = false;
  prefetchTimer = setTimeout(async () => {
    prefetchTimer = null;
    if (prefetchCancel || expectedNav !== navSeq || translating || batchRunning || !doc) return;
    const ctrl = new AbortController();
    prefetchCtrl = ctrl;
    try {
      await translateBlocksForPage(nextPage, {
        silent: true,
        signal: ctrl.signal,
        shouldStop: () => prefetchCancel || expectedNav !== navSeq || translating || batchRunning,
      });
    } catch {
      // Background prefetch failures are intentionally silent.
    } finally {
      if (prefetchCtrl === ctrl) prefetchCtrl = null;
    }
  }, 400);
}

function showActionableError(prefix, err, { retryFn = null, suggestApi = false } = {}) {
  const msg = err?.message || String(err);
  if (msg === 'SwitchedToApi') {
    setStatus('Switched to API provider — enter your key in Settings');
    return;
  }
  if (msg === 'Cancelled') {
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
        cfg.provider = 'api';
        syncSettingsUI();
        openDrawer('apiKey');
      },
    });
  }
  actions.push({ label: 'Dismiss' });
  showNotice(`${prefix}: ${msg}`, { isError: true, actions });
}

async function runTranslateCurrentPage() {
  if (!doc || translating || batchRunning || exporting) return;
  cancelPrefetch();
  hideNotice();
  const myNav = navSeq;
  const targetPage = pageNo;
  translating = true;
  pageCancel = false;
  updateChrome();
  startActivity(`Page ${targetPage}: preparing…`);
  try {
    const res = await translateBlocksForPage(targetPage, {
      shouldStop: () => pageCancel || batchCancel || myNav !== navSeq,
    });
    if (myNav !== navSeq) return;
    stopActivity();
    if (!res.blocks.length) setStatus(`Page ${targetPage} (${res.mode.toUpperCase()}) · no text detected`);
    else setStatus(`Page ${targetPage} (${res.mode.toUpperCase()}) · ${res.blocks.length} blocks (${res.hits} cached)`, 'ok');
    if (targetPage < total) schedulePrefetch(targetPage + 1, myNav);
  } catch (err) {
    if (myNav !== navSeq) return;
    stopActivity();
    showActionableError('Translate failed', err, { retryFn: () => runTranslateCurrentPage(), suggestApi: true });
  } finally {
    if (myNav === navSeq) {
      translating = false;
      pageCancel = false;
      updateChrome();
    }
  }
}

async function showPage(n, { allowAuto = true } = {}) {
  if (!doc || batchRunning || exporting) return;
  cancelPrefetch();
  hidePopover();
  const myNav = ++navSeq;
  if (translating) {
    pageCancel = true;
    // Abort API fetches immediately, but keep warm local WebGPU worker alive across page flips.
    cancelActive('Cancelled', { keepWorker: true });
    stopActivity();
    translating = false;
  }

  pageNo = Math.min(Math.max(1, n), total);
  updateChrome();
  try {
    const pdfPage = await doc.getPage(pageNo);
    if (myNav !== navSeq) return;
    const vp1 = pdfPage.getViewport({ scale: 1 });
    pageW = vp1.width;
    pageH = vp1.height;

    const vpMain = await renderCanvas(pdfPage, $('page'));
    if (!vpMain || myNav !== navSeq) return;
    if (sideBySide) {
      $('origPane').hidden = false;
      const vpOrig = await renderCanvas(pdfPage, $('origPage'));
      if (!vpOrig || myNav !== navSeq) return;
    } else {
      $('origPane').hidden = true;
    }

    $('overlay').innerHTML = '';
    const stored = pageState.get(pageNo) || await getPageBlocks(docId, pageNo, modeCacheKey());
    if (myNav !== navSeq) return;
    let restoredHits = 0;
    if (stored?.blocks) {
      const res = await restoreCachedTranslations(stored.blocks);
      if (myNav !== navSeq) return;
      restoredHits = res.hits;
      pageState.set(pageNo, { mode: stored.mode, blocks: res.blocks });
      if (restoredHits > 0) drawOverlay(res.blocks);
    }

    saveDocMetaNow().catch(() => {});
    if (restoredHits > 0) {
      setStatus(`Page ${pageNo} / ${total} · ${(stored.mode || '').toUpperCase()} · ${restoredHits} cached`, 'ok');
    } else {
      setStatus(`Page ${pageNo} / ${total}`);
    }
    updateChrome();

    if (allowAuto && cfg.autoTranslate && restoredHits === 0) {
      translating = true;
      pageCancel = false;
      updateChrome();
      startActivity(`Page ${pageNo}: auto-translating…`);
      try {
        const res = await translateBlocksForPage(pageNo, {
          shouldStop: () => pageCancel || batchCancel || myNav !== navSeq,
        });
        if (myNav !== navSeq) return;
        stopActivity();
        setStatus(`Page ${pageNo} (${res.mode.toUpperCase()}) · ${res.blocks.length} blocks (${res.hits} cached)`, 'ok');
        if (pageNo < total) schedulePrefetch(pageNo + 1, myNav);
      } catch (err) {
        if (myNav !== navSeq) return;
        stopActivity();
        showActionableError('Translate failed', err, { retryFn: () => runTranslateCurrentPage(), suggestApi: true });
      } finally {
        if (myNav === navSeq) {
          translating = false;
          pageCancel = false;
          updateChrome();
        }
      }
    }
  } catch (err) {
    if (myNav !== navSeq) return;
    stopActivity();
    showActionableError(`Page ${pageNo} error`, err);
  }
}

async function buildOutline() {
  const list = $('outlineList');
  list.innerHTML = '';
  const items = await doc.getOutline().catch(() => null);
  $('btnOutline').hidden = !items?.length;
  if (!items?.length) { $('outlinePane').hidden = true; return; }

  const addItems = (arr, depth = 0) => {
    for (const it of arr) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.textContent = it.title || '(section)';
      btn.style.paddingLeft = `${6 + depth * 12}px`;
      btn.onclick = async () => {
        try {
          let dest = it.dest;
          if (typeof dest === 'string') dest = await doc.getDestination(dest);
          if (Array.isArray(dest) && dest[0]) {
            const idx = await doc.getPageIndex(dest[0]);
            showPage(idx + 1);
          }
        } catch {}
      };
      li.appendChild(btn);
      list.appendChild(li);
      if (it.items?.length) addItems(it.items, depth + 1);
    }
  };
  addItems(items);
}

async function loadPdfBytes(bytes, name, startPage = null) {
  cancelPrefetch();
  hideNotice();
  if (doc) { try { await doc.destroy(); } catch {} }
  pageState.clear();
  originalBytes = new Uint8Array(bytes);
  docName = name || 'document.pdf';
  const mb = (originalBytes.byteLength / 1048576).toFixed(1);
  startActivity(`Opening ${docName} (${mb} MB)…`);

  try {
    // Copy buffer before handing to pdf.js so worker transfer never detaches originalBytes.
    doc = await pdfjsLib.getDocument({ data: originalBytes.slice() }).promise;
    total = doc.numPages;
    docId = await hashKey(`${docName}|${originalBytes.byteLength}|${total}`);

    const meta = (await getDocMeta(docId).catch(() => null)) || {};
    glossaryRaw = meta.glossaryText || '';
    glossaryEntries = parseGlossary(glossaryRaw);
    cfg.forceOcr = !!meta.forceOcr;
    if (meta.fontPref) cfg.fontPref = meta.fontPref;
    $('docTitle').textContent = docName;
    $('docTitle').title = docName;
    syncSettingsUI();

    $('empty').hidden = true;
    $('stageWrap').hidden = false;
    $('batchFrom').max = String(total);
    $('batchTo').max = String(total);
    $('batchTo').value = String(total);
    if (meta.batch && meta.batch.next <= meta.batch.to) {
      $('batchFrom').value = String(meta.batch.next);
      $('batchTo').value = String(meta.batch.to);
      $('batchInfo').textContent = `Resume batch at page ${meta.batch.next} of ${meta.batch.to}`;
    } else {
      $('batchFrom').value = '1';
      $('batchInfo').textContent = `${total} pages`;
    }

    await buildOutline();
    stopActivity();
    const target = startPage || meta.lastPage || 1;
    await showPage(target, { allowAuto: false });
  } catch (err) {
    stopActivity();
    throw err;
  }
}

async function runBatch() {
  if (!doc || batchRunning || translating || exporting) return;
  const from = Math.max(1, parseInt($('batchFrom').value || '1', 10));
  const to = Math.min(total, parseInt($('batchTo').value || String(total), 10));
  if (!(from <= to)) { setStatus('Invalid batch range', 'err'); return; }

  cancelPrefetch();
  hideNotice();
  batchRunning = true;
  batchCancel = false;
  updateChrome();
  let n = from;
  try {
    for (; n <= to; n++) {
      if (batchCancel) break;
      const pct = Math.round(((n - from) / (to - from + 1)) * 100);
      startActivity(`Batch: page ${n} / ${to}…`, pct);
      const res = await translateBlocksForPage(n);
      await saveDocMetaNow({ batch: { from, to, next: n + 1 } });
      $('batchInfo').textContent = `${n - from + 1}/${to - from + 1} pages (${res.mode}, ${res.hits} cached)`;
      updateChrome();
      await new Promise((r) => requestAnimationFrame(r));
    }
    stopActivity();
    if (!batchCancel && n > to) {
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
    showActionableError(`Batch failed on page ${n}`, err, { suggestApi: true });
  } finally {
    batchRunning = false;
    batchCancel = false;
    updateChrome();
  }
}

async function doExport() {
  if (!doc || !originalBytes || exporting || translating) return;
  cancelPrefetch();
  hideNotice();
  exporting = true;
  updateChrome();
  const mode = $('exportMode').value || 'overlay';
  startActivity('Building lossless PDF…');
  try {
    const storedPages = await getAllPageBlocks(docId, modeCacheKey());
    const pageMap = new Map();
    for (const [n, st] of storedPages.entries()) {
      const mem = pageState.get(n);
      const blocks = mem?.blocks || (await restoreCachedTranslations(st.blocks || [])).blocks;
      if (blocks.some((b) => b.tr)) pageMap.set(n, blocks);
    }
    for (const [n, st] of pageState.entries()) {
      if (st.blocks?.some((b) => b.tr)) pageMap.set(n, st.blocks);
    }
    const bytes = await exportPdf(originalBytes, pageMap, {
      mode,
      title: docName,
      fontPref: cfg.fontPref,
      pageCount: total,
      renderFallbackPage: async (n) => {
        const p = await doc.getPage(n);
        const vp1 = p.getViewport({ scale: 1 });
        const c = document.createElement('canvas');
        await renderCanvas(p, c);
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.82));
        return { jpegBytes: new Uint8Array(await blob.arrayBuffer()), width: vp1.width, height: vp1.height };
      },
    });
    const stem = docName.replace(/\.pdf$/i, '');
    downloadBytes(bytes, `${stem}-${cfg.targetLang}-${mode}.pdf`);
    stopActivity();
    setStatus(`Exported ${pageMap.size} page(s) (${(bytes.byteLength / 1048576).toFixed(1)} MB)`, 'ok');
  } catch (err) {
    stopActivity();
    showActionableError('Export failed', err);
  } finally {
    exporting = false;
    updateChrome();
  }
}

function invalidateTranslations(refresh = true) {
  cancelPrefetch();
  pageState.clear();
  if (refresh && doc) return showPage(pageNo, { allowAuto: false });
  $('overlay').innerHTML = '';
  updateChrome();
  return Promise.resolve();
}

function stepZoom(dir) {
  const cur = zoomMode === 'fit-width' || zoomMode === 'fit-page' ? 1 : Number(zoomMode) || 1;
  let idx = ZOOM_STEPS.findIndex((z) => z >= cur - 0.01);
  if (idx < 0) idx = ZOOM_STEPS.length - 1;
  const next = ZOOM_STEPS[Math.max(0, Math.min(ZOOM_STEPS.length - 1, idx + dir))];
  zoomMode = String(next);
  $('zoomSel').value = zoomMode;
  applyZoomSizing();
}

async function handleFileSelect(f) {
  if (!f) return;
  const mb = (f.size / 1048576).toFixed(1);
  startActivity(`Reading ${f.name} (${mb} MB)…`);
  try {
    await loadPdfBytes(await f.arrayBuffer(), f.name);
  } catch (err) {
    stopActivity();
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
    cfg.provider = 'local';
    syncSettingsUI();
  };
  $('pickApi').onclick = () => {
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

  $('prev').onclick = () => showPage(pageNo - 1);
  $('next').onclick = () => showPage(pageNo + 1);
  $('pageInput').onchange = (e) => showPage(parseInt(e.target.value, 10) || 1);

  $('zoomSel').onchange = (e) => { zoomMode = e.target.value; applyZoomSizing(); };
  $('btnZoomIn').onclick = () => stepZoom(1);
  $('btnZoomOut').onclick = () => stepZoom(-1);

  $('btnOutline').onclick = () => { $('outlinePane').hidden = !$('outlinePane').hidden; };
  $('btnCloseOutline').onclick = () => { $('outlinePane').hidden = true; };
  $('btnSettings').onclick = () => ($('drawer').hidden ? openDrawer() : closeDrawer());
  $('btnCloseDrawer').onclick = closeDrawer;
  $('drawerBackdrop').onclick = closeDrawer;
  $('btnHelp').onclick = () => { $('helpModal').hidden = !$('helpModal').hidden; };
  $('btnCloseHelp').onclick = () => { $('helpModal').hidden = true; };

  $('btnTranslate').onclick = () => runTranslateCurrentPage();
  $('btnCancelActive').onclick = () => {
    cancelPrefetch();
    pageCancel = true;
    batchCancel = true;
    cancelActive('Cancelled');
    stopActivity();
    translating = false;
    updateChrome();
    setStatus('Cancelled');
  };

  $('btnView').onclick = () => {
    sideBySide = !sideBySide;
    showPage(pageNo, { allowAuto: false });
  };

  const setPeek = (on) => $('overlay').classList.toggle('peeking', on);
  $('btnPeek').addEventListener('pointerdown', () => setPeek(true));
  $('btnPeek').addEventListener('pointerup', () => setPeek(false));
  $('btnPeek').addEventListener('pointerleave', () => setPeek(false));

  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (pendingNoticeCancel) pendingNoticeCancel();
      closeDrawer();
      hidePopover();
      $('helpModal').hidden = true;
      return;
    }
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === '?') { $('helpModal').hidden = !$('helpModal').hidden; return; }
    if (!doc) return;
    if (e.code === 'Space') { e.preventDefault(); setPeek(true); }
    else if (e.key === 'ArrowLeft') showPage(pageNo - 1);
    else if (e.key === 'ArrowRight') showPage(pageNo + 1);
    else if (e.key === 't' || e.key === 'T') runTranslateCurrentPage();
    else if (e.key === 's' || e.key === 'S') { sideBySide = !sideBySide; showPage(pageNo, { allowAuto: false }); }
    else if (e.key === 'g' || e.key === 'G' || e.key === '/') { e.preventDefault(); $('pageInput').focus(); $('pageInput').select(); }
    else if (e.key === '+' || e.key === '=') stepZoom(1);
    else if (e.key === '-') stepZoom(-1);
    else if (e.key === '0') { zoomMode = 'fit-width'; $('zoomSel').value = zoomMode; applyZoomSizing(); }
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') setPeek(false);
  });

  $('apiConfig').addEventListener('submit', (e) => e.preventDefault());
  $('srcLang').onchange = (e) => { cfg.sourceLang = e.target.value; syncSettingsUI(); invalidateTranslations(); };
  $('dstLang').onchange = (e) => { cfg.targetLang = e.target.value; syncSettingsUI(); invalidateTranslations(); };
  $('providerSel').onchange = (e) => {
    cfg.provider = e.target.value;
    if (cfg.provider !== 'local') {
      resetWorker();
      localModelConfirmed = false;
      modelShards.clear();
      maxModelPct = 0;
    }
    syncSettingsUI();
    invalidateTranslations();
  };
  $('presetSel').onchange = (e) => {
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
    invalidateTranslations();
  };
  $('apiEndpoint').oninput = (e) => { cfg.endpoint = e.target.value.trim(); invalidateTranslations(false); };
  $('apiEndpoint').onchange = () => { if (doc) showPage(pageNo, { allowAuto: false }); };
  $('apiModel').oninput = (e) => { cfg.model = e.target.value.trim(); invalidateTranslations(false); };
  $('apiModel').onchange = () => { if (doc) showPage(pageNo, { allowAuto: false }); };
  $('apiKey').oninput = (e) => {
    cfg.apiKey = e.target.value;
    try { sessionStorage.setItem('pdf-translator:api-key', cfg.apiKey); } catch {}
  };
  $('chkAuto').onchange = (e) => { cfg.autoTranslate = e.target.checked; };
  $('chkForceOcr').onchange = async (e) => {
    cfg.forceOcr = e.target.checked;
    await saveDocMetaNow();
    invalidateTranslations();
  };
  $('fontPref').onchange = async (e) => {
    cfg.fontPref = e.target.value;
    await saveDocMetaNow();
    const st = pageState.get(pageNo);
    if (st?.blocks?.length) drawOverlay(st.blocks);
  };

  $('glossaryText').oninput = async (e) => {
    glossaryRaw = e.target.value;
    glossaryEntries = parseGlossary(glossaryRaw);
    $('glossaryCount').textContent = `${glossaryEntries.length} terms`;
    invalidateTranslations(false);
    await saveDocMetaNow();
  };
  $('glossaryFile').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      glossaryRaw = await f.text();
      glossaryEntries = parseGlossary(glossaryRaw);
      syncSettingsUI();
      await saveDocMetaNow();
      await invalidateTranslations();
      setStatus(`Loaded ${glossaryEntries.length} glossary terms`, 'ok');
    } finally {
      e.target.value = '';
    }
  };
  $('btnClearGlossary').onclick = async () => {
    glossaryRaw = '';
    glossaryEntries = [];
    syncSettingsUI();
    await saveDocMetaNow();
    invalidateTranslations();
  };

  $('btnBatch').onclick = () => runBatch();
  $('btnCancel').onclick = () => {
    if (batchRunning) { batchCancel = true; cancelActive('Cancelled'); setStatus('Cancelling batch…'); }
  };
  $('btnExport').onclick = () => doExport();
  $('btnClosePop').onclick = hidePopover;
  $('btnCopyPop').onclick = async () => {
    if (!activePopoverBlock?.tr) return;
    try {
      await navigator.clipboard.writeText(activePopoverBlock.tr);
      $('btnCopyPop').textContent = 'Copied!';
    } catch {}
  };
  $('btnRetranslate').onclick = async () => {
    if (!activePopoverBlock || translating || exporting) return;
    cancelPrefetch();
    const blk = activePopoverBlock;
    hidePopover();
    const myNav = navSeq;
    translating = true;
    pageCancel = false;
    updateChrome();
    startActivity(`Re-translating block on page ${pageNo}…`);
    try {
      await translateBlocksForPage(pageNo, {
        forceSingleBlock: blk,
        shouldStop: () => pageCancel || batchCancel || myNav !== navSeq,
      });
      if (myNav !== navSeq) return;
      stopActivity();
      setStatus(`Re-translated block on page ${pageNo}`, 'ok');
    } catch (err) {
      if (myNav !== navSeq) return;
      stopActivity();
      showActionableError('Re-translate failed', err, { suggestApi: true });
    } finally {
      if (myNav === navSeq) {
        translating = false;
        pageCancel = false;
        updateChrome();
      }
    }
  };

  window.addEventListener('resize', () => applyZoomSizing());

  onPhase((ev) => {
    if (!translating && !batchRunning) return;
    if (ev.phase === 'ready') {
      modelShards.clear();
      maxModelPct = 0;
      startActivity(currentBlockLabel || 'Model ready on WebGPU — translating…', currentBlockPct);
    } else if (ev.phase === 'generate') {
      if (currentBlockLabel) startActivity(currentBlockLabel, currentBlockPct);
    } else if (ev.text) {
      startActivity(ev.text);
    }
  });

  onProgress((p) => {
    if (!translating && !batchRunning) return;
    if (p?.text) { startActivity(p.text); return; }
    if (p?.status === 'ready') {
      modelShards.clear();
      maxModelPct = 0;
      startActivity('Model ready on WebGPU — translating…');
      return;
    }
    const agg = aggregateShardProgress(modelShards, p, maxModelPct);
    if (agg) {
      maxModelPct = agg.pct;
      const mb = (n) => Math.round(n / 1048576);
      if (agg.pct >= 100 && agg.total > 50 * 1048576) {
        startActivity(`Downloaded ${mb(agg.total)} MB — caching weights & compiling WebGPU shaders…`);
      } else if (agg.total > 1048576) {
        startActivity(`Downloading model ${agg.pct}% (${mb(agg.loaded)} / ${mb(agg.total)} MB)`, agg.pct);
      }
    }
  });
}

(async () => {
  populateSelects();
  try { cfg.apiKey = sessionStorage.getItem('pdf-translator:api-key') || ''; } catch {}
  if (params.get('source')) cfg.sourceLang = params.get('source');
  if (params.get('target')) cfg.targetLang = params.get('target');
  if (params.get('preset') && API_PRESETS[params.get('preset')]) {
    cfg.provider = 'api';
    cfg.preset = params.get('preset');
    Object.assign(cfg, { endpoint: API_PRESETS[cfg.preset].endpoint, model: API_PRESETS[cfg.preset].model, thinkingMode: API_PRESETS[cfg.preset].thinkingMode });
  }
  if (params.get('api')) {
    cfg.provider = 'api';
    cfg.preset = 'custom';
    cfg.endpoint = params.get('api');
    cfg.thinkingMode = API_PRESETS.custom.thinkingMode;
    if (params.get('model')) cfg.model = params.get('model');
  }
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
    if (msg && msg !== 'Cancelled') showActionableError('App error', new Error(msg));
  });

  const pdfUrl = params.get('pdf');
  const start = params.get('page') ? (Number(params.get('page')) || null) : null;
  if (pdfUrl) {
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
