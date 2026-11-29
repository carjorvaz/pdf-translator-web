// Main reader controller: vendored pdf.js, unified Digital/PP-OCRv6 extractor,
// prominent progress/phase/cancel UX, zoom, slide-over settings, and lossless export.
import * as pdfjsLib from './vendor/pdf.js';
import { extractDigitalBlocks, groupOcrItems } from './layout.js';
import { sampleBlockColors, rgbCss } from './background.js';
import { ocrCanvas } from './ocr.js';
import {
  LANGUAGES, API_PRESETS, PROMPT_VERSION,
  parseGlossary, lookupGlossaryExact, cleanOutput, aggregateShardProgress,
} from './prompt.js';
import {
  translateText, providerCacheId, onProgress, onPhase,
  resetWorker, cancelActive, isLocalWorkerReady,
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
let busy = false;
let pageCancel = false;
let batchRunning = false;
let batchCancel = false;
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
};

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

  $('pageInput').disabled = !loaded || busy;
  $('pageInput').value = loaded ? String(pageNo) : '1';
  $('pageInput').max = String(total || 1);
  $('pageTotal').textContent = loaded ? `/ ${total}` : '/ –';
  $('prev').disabled = !loaded || busy || pageNo <= 1;
  $('next').disabled = !loaded || busy || pageNo >= total;
  $('btnTranslate').disabled = !loaded || busy || batchRunning;
  $('btnView').disabled = !loaded;
  $('btnView').classList.toggle('active', sideBySide);
  $('btnView').textContent = sideBySide ? 'Single page' : 'Side-by-side';
  $('btnPeek').disabled = !loaded;
  $('btnBatch').disabled = !loaded || batchRunning;
  $('btnCancel').disabled = !batchRunning;
  const hasAny = [...pageState.values()].some((s) => s.blocks?.some((b) => b.tr));
  $('btnExport').disabled = !loaded || busy || !hasAny;
}

async function saveDocMetaNow(extra = {}) {
  if (!docId) return;
  try {
    const cur = (await getDocMeta(docId)) || {};
    await setDocMeta(docId, {
      ...cur,
      lastPage: pageNo,
      forceOcr: cfg.forceOcr,
      glossaryText: glossaryRaw,
      ...extra,
    });
  } catch {}
}

async function translationKey(n, text) {
  const gHash = glossaryEntries.length ? await hashKey(glossaryRaw) : '0';
  return hashKey(`${docId}|${n}|${providerCacheId(cfg)}|${cfg.sourceLang}|${cfg.targetLang}|${gHash}|${PROMPT_VERSION}|${text}`);
}

function computeDisplayWidth() {
  const viewer = $('viewer');
  const availW = Math.max(320, (viewer.clientWidth || window.innerWidth) - 48);
  const availH = Math.max(420, window.innerHeight - 110);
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

async function renderCanvas(pdfPage, canvas) {
  const targetCssW = computeDisplayWidth();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const scale = Math.max(1.5, Math.min(2.6, (targetCssW / pageW) * dpr));
  const vp = pdfPage.getViewport({ scale });
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  canvas.style.width = `${targetCssW}px`;
  await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return vp;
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

function fitText(el, start, min, oneLine) {
  let s = start;
  el.style.fontSize = `${s}px`;
  if (!oneLine) el.style.lineHeight = '1.34';
  let guard = 70;
  while (guard-- > 0 && s > min) {
    const over = oneLine ? el.scrollWidth > el.clientWidth + 1 : el.scrollHeight > el.clientHeight + 1;
    if (!over) break;
    s -= 0.5;
    el.style.fontSize = `${s}px`;
  }
}

function drawOverlay(blocks) {
  const layer = $('overlay');
  layer.innerHTML = '';
  const k = dispScale();
  for (const b of blocks || []) {
    if (!b.tr) continue;
    const el = document.createElement('div');
    el.className = `blk ${b.kind}`;
    el.style.left = `${b.box.x * k}px`;
    el.style.top = `${b.box.y * k}px`;
    el.style.width = `${b.box.w * k}px`;
    el.style.height = `${b.box.h * k}px`;
    el.style.background = rgbCss(b.bg?.bg || [252, 251, 248]);
    el.style.color = rgbCss(b.bg?.fg || [22, 22, 24]);
    el.style.textAlign = b.align === 'center' ? 'center' : 'left';
    el.textContent = b.tr;
    el.title = b.text;
    el.addEventListener('click', (ev) => showPopover(b, ev));
    layer.appendChild(el);
    const startPx = b.kind === 'label' ? Math.min(b.size * k * 0.85, b.box.h * k * 0.78) : b.size * k;
    fitText(el, Math.max(7, startPx), 6, b.kind === 'label');
  }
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

async function extractPage(n, canvasForPage) {
  const modeKey = cfg.forceOcr ? 'ocr' : 'auto';
  const cached = await getPageBlocks(docId, n, modeKey);
  if (cached?.blocks) return cached;

  const pdfPage = await doc.getPage(n);
  const vp1 = pdfPage.getViewport({ scale: 1 });
  const c = canvasForPage || document.createElement('canvas');
  if (!canvasForPage) {
    const vp = pdfPage.getViewport({ scale: 1.5 });
    c.width = Math.round(vp.width);
    c.height = Math.round(vp.height);
    await pdfPage.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  }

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
    startActivity(`Page ${n}: scanning with PP-OCRv6…`);
    const raw = await ocrCanvas(c, cfg.sourceLang, (msg) => startActivity(msg));
    const isDark = (pxBox) => sampleBlockColors(rgba, c.width, c.height, pxBox, { preferSides: true }).dark;
    blocks = groupOcrItems(raw, c.width, c.height, vp1.width, vp1.height, isDark);
  }

  for (const b of blocks) {
    b.bg = sampleBlockColors(rgba, c.width, c.height, {
      x: b.box.x * sx, y: b.box.y * sy, w: b.box.w * sx, h: b.box.h * sy,
    }, { preferSides: b.kind === 'label' });
  }

  const record = { mode, blocks };
  await setPageBlocks(docId, n, modeKey, record);
  return record;
}

async function restoreCachedTranslations(n, blocks) {
  let hits = 0;
  const out = [];
  for (const b of blocks) {
    const k = await translationKey(n, b.text);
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

async function translateBlocksForPage(n, canvasForPage, { forceSingleBlock = null } = {}) {
  const extracted = await extractPage(n, canvasForPage);
  const blocks = extracted.blocks.map((b) => ({ ...b }));
  if (!blocks.length) {
    pageState.set(n, { mode: extracted.mode, blocks: [] });
    return { mode: extracted.mode, blocks: [], hits: 0, translated: 0 };
  }

  let hits = 0, translated = 0;
  for (let i = 0; i < blocks.length; i++) {
    if (pageCancel || batchCancel) throw new Error('Cancelled');
    const b = blocks[i];
    const key = await translationKey(n, b.text);
    const force = forceSingleBlock && b.id === forceSingleBlock.id;
    const cached = force ? null : await getTranslation(key);
    if (cached !== null) {
      b.tr = cleanOutput(cached);
      hits++;
    } else {
      const fastHit = lookupGlossaryExact(b.text, glossaryEntries);
      if (fastHit === null && cfg.provider === 'local') {
        await ensureLocalModelReady();
      }
      const pct = Math.round(((i + 0.5) / blocks.length) * 100);
      currentBlockLabel = `Page ${n} (${extracted.mode.toUpperCase()}): translating ${i + 1} / ${blocks.length}…`;
      currentBlockPct = pct;
      startActivity(currentBlockLabel, fastHit === null && cfg.provider === 'local' && !isLocalWorkerReady() ? null : pct);
      const tr = await translateText(b.text, cfg, glossaryEntries);
      await setTranslation(key, tr);
      b.tr = tr;
      translated++;
    }
    if (n === pageNo) drawOverlay(blocks);
  }
  currentBlockLabel = '';
  currentBlockPct = null;

  pageState.set(n, { mode: extracted.mode, blocks });
  return { mode: extracted.mode, blocks, hits, translated };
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
  if (!doc || busy || batchRunning) return;
  hideNotice();
  busy = true;
  pageCancel = false;
  updateChrome();
  startActivity(`Page ${pageNo}: preparing…`);
  try {
    const res = await translateBlocksForPage(pageNo, $('page'));
    stopActivity();
    if (!res.blocks.length) setStatus(`Page ${pageNo} (${res.mode.toUpperCase()}) · no text detected`);
    else setStatus(`Page ${pageNo} (${res.mode.toUpperCase()}) · ${res.blocks.length} blocks (${res.hits} cached)`, 'ok');
  } catch (err) {
    stopActivity();
    showActionableError('Translate failed', err, { retryFn: () => runTranslateCurrentPage(), suggestApi: true });
  } finally {
    busy = false;
    pageCancel = false;
    updateChrome();
  }
}

async function showPage(n, { allowAuto = true } = {}) {
  if (!doc || busy) return;
  hidePopover();
  busy = true;
  updateChrome();
  try {
    pageNo = Math.min(Math.max(1, n), total);
    const pdfPage = await doc.getPage(pageNo);
    const vp1 = pdfPage.getViewport({ scale: 1 });
    pageW = vp1.width;
    pageH = vp1.height;

    await renderCanvas(pdfPage, $('page'));
    if (sideBySide) {
      $('origPane').hidden = false;
      await renderCanvas(pdfPage, $('origPage'));
    } else {
      $('origPane').hidden = true;
    }

    $('overlay').innerHTML = '';
    const modeKey = cfg.forceOcr ? 'ocr' : 'auto';
    const stored = pageState.get(pageNo) || await getPageBlocks(docId, pageNo, modeKey);
    let restoredHits = 0;
    if (stored?.blocks) {
      const res = await restoreCachedTranslations(pageNo, stored.blocks);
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

    if (allowAuto && cfg.autoTranslate && restoredHits === 0) {
      startActivity(`Page ${pageNo}: auto-translating…`);
      try {
        const res = await translateBlocksForPage(pageNo, $('page'));
        stopActivity();
        setStatus(`Page ${pageNo} (${res.mode.toUpperCase()}) · ${res.blocks.length} blocks (${res.hits} cached)`, 'ok');
        // Only background-prefetch next page in Digital mode (never block main thread with Scan OCR).
        if (res.mode === 'pdf' && pageNo < total && !batchRunning) {
          prefetchDigitalPage(pageNo + 1).catch(() => {});
        }
      } catch (err) {
        stopActivity();
        showActionableError('Translate failed', err, { retryFn: () => runTranslateCurrentPage(), suggestApi: true });
      }
    }
  } catch (err) {
    stopActivity();
    showActionableError(`Page ${pageNo} error`, err);
  } finally {
    busy = false;
    updateChrome();
  }
}

async function prefetchDigitalPage(n) {
  if (!doc || cfg.forceOcr || pageState.has(n)) return;
  const pdfPage = await doc.getPage(n);
  const vp1 = pdfPage.getViewport({ scale: 1 });
  const tc = await pdfPage.getTextContent();
  if (!extractDigitalBlocks(tc, vp1).isDigital) return;
  await translateBlocksForPage(n, null);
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
  if (!doc || batchRunning || busy) return;
  const from = Math.max(1, parseInt($('batchFrom').value || '1', 10));
  const to = Math.min(total, parseInt($('batchTo').value || String(total), 10));
  if (!(from <= to)) { setStatus('Invalid batch range', 'err'); return; }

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
      const res = await translateBlocksForPage(n, n === pageNo ? $('page') : null);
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
  if (!doc || !originalBytes || busy) return;
  hideNotice();
  busy = true;
  updateChrome();
  const mode = $('exportMode').value || 'overlay';
  startActivity('Building lossless PDF…');
  try {
    const modeKey = cfg.forceOcr ? 'ocr' : 'auto';
    const storedPages = await getAllPageBlocks(docId, modeKey);
    const pageMap = new Map();
    for (const [n, st] of storedPages.entries()) {
      const mem = pageState.get(n);
      const blocks = mem?.blocks || (await restoreCachedTranslations(n, st.blocks || [])).blocks;
      if (blocks.some((b) => b.tr)) pageMap.set(n, blocks);
    }
    for (const [n, st] of pageState.entries()) {
      if (st.blocks?.some((b) => b.tr)) pageMap.set(n, st.blocks);
    }
    const bytes = await exportPdf(originalBytes, pageMap, {
      mode,
      title: docName,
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
    busy = false;
    updateChrome();
  }
}

function invalidateTranslations(refresh = true) {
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
    pageCancel = true;
    batchCancel = true;
    cancelActive('Cancelled');
    stopActivity();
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
    if (!activePopoverBlock || busy) return;
    const blk = activePopoverBlock;
    hidePopover();
    busy = true;
    pageCancel = false;
    updateChrome();
    startActivity(`Re-translating block on page ${pageNo}…`);
    try {
      await translateBlocksForPage(pageNo, $('page'), { forceSingleBlock: blk });
      stopActivity();
      setStatus(`Re-translated block on page ${pageNo}`, 'ok');
    } catch (err) {
      stopActivity();
      showActionableError('Re-translate failed', err, { suggestApi: true });
    } finally {
      busy = false;
      pageCancel = false;
      updateChrome();
    }
  };

  window.addEventListener('resize', () => applyZoomSizing());

  onPhase((ev) => {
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
