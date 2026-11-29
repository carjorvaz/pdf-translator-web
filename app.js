// Main reader controller: vendored pdf.js, unified Digital/PP-OCRv6 extractor,
// IndexedDB restore, Spacebar peek, side-by-side mode, glossary, and lossless export.
import * as pdfjsLib from './vendor/pdf.js';
import { extractDigitalBlocks, groupOcrItems } from './layout.js';
import { sampleBlockColors, rgbCss } from './background.js';
import { ocrCanvas } from './ocr.js';
import {
  LANGUAGES, API_PRESETS, PROMPT_VERSION,
  parseGlossary, lookupGlossaryExact, cleanOutput, aggregateShardProgress,
} from './prompt.js';
import { translateText, providerCacheId, onProgress, resetWorker } from './translator.js';
import {
  hashKey, getTranslation, setTranslation,
  getPageBlocks, setPageBlocks, getAllPageBlocks, getDocMeta, setDocMeta,
} from './cache.js';
import { exportPdf, downloadBytes } from './export.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./vendor/pdf.worker.js', import.meta.url).href;

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const RENDER_SCALE = 1.5;

let doc = null;
let originalBytes = null;
let docId = '';
let docName = 'document';
let total = 0;
let pageNo = 1;
let pageW = 595;
let pageH = 842;
let sideBySide = false;
let busy = false;
let batchRunning = false;
let batchCancel = false;
let glossaryRaw = '';
let glossaryEntries = [];
let activePopoverBlock = null;
let localModelConfirmed = false;
const modelShards = new Map();
let maxModelPct = 0;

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

const setStatus = (msg) => { $('status').textContent = msg; };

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
  $('glossaryCount').textContent = `(${glossaryEntries.length} terms)`;
}

function updateChrome() {
  const loaded = !!doc;
  $('pageInput').disabled = !loaded || busy;
  $('pageInput').value = loaded ? String(pageNo) : '1';
  $('pageInput').max = String(total || 1);
  $('pageTotal').textContent = loaded ? `/ ${total}` : '/ –';
  $('prev').disabled = !loaded || busy || pageNo <= 1;
  $('next').disabled = !loaded || busy || pageNo >= total;
  $('btnTranslate').disabled = !loaded || busy || batchRunning;
  $('btnView').disabled = !loaded;
  $('btnView').classList.toggle('active', sideBySide);
  $('btnView').textContent = sideBySide ? 'In-place' : 'Side-by-side';
  $('btnPeek').disabled = !loaded;
  $('btnBatch').disabled = !loaded || batchRunning;
  $('btnCancel').disabled = !batchRunning;
  const hasAny = [...pageState.values()].some((s) => s.blocks?.some((b) => b.tr));
  $('btnExport').disabled = !loaded || busy || !hasAny;
}

async function saveDocMetaNow(extra = {}) {
  if (!docId) return;
  const cur = (await getDocMeta(docId)) || {};
  await setDocMeta(docId, {
    ...cur,
    lastPage: pageNo,
    forceOcr: cfg.forceOcr,
    glossaryText: glossaryRaw,
    ...extra,
  });
}

async function translationKey(n, text) {
  const gHash = glossaryEntries.length ? await hashKey(glossaryRaw) : '0';
  return hashKey(`${docId}|${n}|${providerCacheId(cfg)}|${cfg.sourceLang}|${cfg.targetLang}|${gHash}|${PROMPT_VERSION}|${text}`);
}

async function renderCanvas(pdfPage, canvas) {
  const vp = pdfPage.getViewport({ scale: RENDER_SCALE });
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  canvas.style.width = `${Math.round(vp.width * (sideBySide ? 0.62 : 1))}px`;
  await pdfPage.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return vp;
}

function dispScale() {
  const c = $('page');
  return (c.clientWidth || c.width) / pageW;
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
  const pop = $('popover');
  pop.hidden = false;
  const x = Math.min(window.innerWidth - 380, Math.max(12, ev.clientX + 8));
  const y = Math.min(window.innerHeight - 200, Math.max(12, ev.clientY + 8));
  pop.style.left = `${x}px`;
  pop.style.top = `${y}px`;
}

function hidePopover() {
  activePopoverBlock = null;
  $('popover').hidden = true;
}

// Extract blocks for page n (Digital pdf.js auto-path or full-page PP-OCRv6 scan path).
async function extractPage(n, canvasForPage) {
  const modeKey = cfg.forceOcr ? 'ocr' : 'auto';
  const cached = await getPageBlocks(docId, n, modeKey);
  if (cached?.blocks) return cached;

  const pdfPage = await doc.getPage(n);
  const vp1 = pdfPage.getViewport({ scale: 1 });
  const c = canvasForPage || document.createElement('canvas');
  if (!canvasForPage) await renderCanvas(pdfPage, c);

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
    setStatus(`Page ${n}: running PP-OCRv6…`);
    const raw = await ocrCanvas(c, cfg.sourceLang, setStatus);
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

const LOW_DISK_BYTES = 5 * 1024 * 1024 * 1024;

async function ensureLocalModelReady() {
  if (cfg.provider !== 'local' || localModelConfirmed) return;
  if (!navigator.gpu) {
    throw new Error('WebGPU unavailable — open Settings to use an OpenAI-compatible API (0 GB local disk)');
  }
  if (navigator.storage?.estimate) {
    try {
      const { quota = 0, usage = 0 } = await navigator.storage.estimate();
      const avail = Math.max(0, quota - usage);
      if (quota > 0 && avail < LOW_DISK_BYTES) {
        const gb = (avail / 1073741824).toFixed(1);
        const ok = window.confirm(
          `Local TranslateGemma-4B downloads ~3.1 GB into browser cache (only ~${gb} GB storage quota appears free).\n\n` +
          'Continue downloading? Click Cancel to switch to an OpenAI-compatible API in Settings (0 GB local disk).'
        );
        if (!ok) {
          throw new Error('Cancelled local model download — open Settings to use an API provider (0 GB local disk)');
        }
      }
    } catch (err) {
      if (err?.message?.startsWith('Cancelled')) throw err;
    }
  }
  localModelConfirmed = true;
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
    const b = blocks[i];
    const key = await translationKey(n, b.text);
    const force = forceSingleBlock && b.id === forceSingleBlock.id;
    const cached = force ? null : await getTranslation(key);
    if (cached !== null) {
      b.tr = cleanOutput(cached);
      hits++;
    } else {
      if (cfg.provider === 'local' && lookupGlossaryExact(b.text, glossaryEntries) === null) {
        await ensureLocalModelReady();
      }
      setStatus(`Page ${n} (${extracted.mode.toUpperCase()}): translating ${i + 1}/${blocks.length}…`);
      const tr = await translateText(b.text, cfg, glossaryEntries);
      await setTranslation(key, tr);
      b.tr = tr;
      translated++;
    }
    if (n === pageNo) drawOverlay(blocks);
  }

  pageState.set(n, { mode: extracted.mode, blocks });
  return { mode: extracted.mode, blocks, hits, translated };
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
    setStatus(`Page ${pageNo} / ${total}${restoredHits ? ` · ${restoredHits} translated` : ''}`);

    if (allowAuto && cfg.autoTranslate && restoredHits === 0) {
      const res = await translateBlocksForPage(pageNo, $('page'));
      setStatus(`Page ${pageNo} (${res.mode}) · ${res.blocks.length} blocks (${res.hits} cached)`);
      // Only background-prefetch next page in Digital mode (never block main thread with Scan OCR).
      if (res.mode === 'pdf' && pageNo < total && !batchRunning) {
        prefetchDigitalPage(pageNo + 1).catch(() => {});
      }
    }
  } catch (err) {
    setStatus(`Page ${pageNo} error: ${err.message}`);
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
  if (doc) { try { await doc.destroy(); } catch {} }
  pageState.clear();
  originalBytes = new Uint8Array(bytes);
  docName = name || 'document.pdf';
  setStatus('Loading PDF…');

  // Copy buffer before handing to pdf.js so worker transfer never detaches originalBytes.
  doc = await pdfjsLib.getDocument({ data: originalBytes.slice() }).promise;
  total = doc.numPages;
  docId = await hashKey(`${docName}|${originalBytes.byteLength}|${total}`);

  const meta = (await getDocMeta(docId)) || {};
  glossaryRaw = meta.glossaryText || '';
  glossaryEntries = parseGlossary(glossaryRaw);
  cfg.forceOcr = !!meta.forceOcr;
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
  const target = startPage || meta.lastPage || 1;
  await showPage(target, { allowAuto: false });
}

async function runBatch() {
  if (!doc || batchRunning) return;
  const from = Math.max(1, parseInt($('batchFrom').value || '1', 10));
  const to = Math.min(total, parseInt($('batchTo').value || String(total), 10));
  if (!(from <= to)) { setStatus('Invalid batch range'); return; }

  batchRunning = true;
  batchCancel = false;
  updateChrome();
  let n = from;
  try {
    for (; n <= to; n++) {
      if (batchCancel) break;
      const res = await translateBlocksForPage(n, n === pageNo ? $('page') : null);
      await saveDocMetaNow({ batch: { from, to, next: n + 1 } });
      $('batchInfo').textContent = `${n - from + 1}/${to - from + 1} pages (${res.mode}, ${res.hits} cached)`;
      updateChrome();
      await new Promise((r) => requestAnimationFrame(r));
    }
    if (!batchCancel && n > to) {
      await saveDocMetaNow({ batch: null });
      $('batchInfo').textContent = `Done: pages ${from}–${to}`;
      setStatus(`Batch complete (${from}–${to})`);
    } else {
      await saveDocMetaNow({ batch: { from, to, next: n } });
      $('batchInfo').textContent = `Cancelled at page ${n} (resume ready)`;
      setStatus(`Batch cancelled at page ${n}`);
    }
  } catch (err) {
    await saveDocMetaNow({ batch: { from, to, next: n } });
    setStatus(`Batch error on page ${n}: ${err.message}`);
  } finally {
    batchRunning = false;
    batchCancel = false;
    updateChrome();
  }
}

async function doExport() {
  if (!doc || !originalBytes || busy) return;
  busy = true;
  updateChrome();
  const mode = $('exportMode').value || 'overlay';
  setStatus('Building lossless PDF…');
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
    setStatus(`Exported ${pageMap.size} translated page(s) (${(bytes.byteLength / 1048576).toFixed(1)} MB)`);
  } catch (err) {
    setStatus(`Export failed: ${err.message}`);
  } finally {
    busy = false;
    updateChrome();
  }
}

function invalidateTranslations(refresh = true) {
  pageState.clear();
  if (refresh && doc) showPage(pageNo, { allowAuto: false });
  else {
    $('overlay').innerHTML = '';
    updateChrome();
  }
}

function bindEvents() {
  $('file').addEventListener('change', async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setStatus(`Reading ${f.name}…`);
    try { await loadPdfBytes(await f.arrayBuffer(), f.name); }
    catch (err) { setStatus(`Load failed: ${err.message}`); }
    finally { e.target.value = ''; }
  });

  document.body.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.body.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer?.files?.[0];
    if (f && f.name.toLowerCase().endsWith('.pdf')) {
      setStatus(`Reading ${f.name}…`);
      try { await loadPdfBytes(await f.arrayBuffer(), f.name); }
      catch (err) { setStatus(`Load failed: ${err.message}`); }
    }
  });

  $('prev').onclick = () => showPage(pageNo - 1);
  $('next').onclick = () => showPage(pageNo + 1);
  $('pageInput').onchange = (e) => showPage(parseInt(e.target.value, 10) || 1);

  $('btnOutline').onclick = () => { $('outlinePane').hidden = !$('outlinePane').hidden; };
  $('btnCloseOutline').onclick = () => { $('outlinePane').hidden = true; };
  $('btnSettings').onclick = () => {
    const open = $('drawer').hidden;
    $('drawer').hidden = !open;
    $('btnSettings').setAttribute('aria-expanded', String(open));
  };

  $('btnTranslate').onclick = async () => {
    if (!doc || busy) return;
    busy = true;
    updateChrome();
    try {
      const res = await translateBlocksForPage(pageNo, $('page'));
      setStatus(`Page ${pageNo} (${res.mode.toUpperCase()}) · ${res.blocks.length} blocks (${res.hits} cached)`);
    } catch (err) {
      setStatus(`Translate failed: ${err.message}`);
    } finally {
      busy = false;
      updateChrome();
    }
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
    if (/INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.code === 'Space' && doc) { e.preventDefault(); setPeek(true); }
    if (e.key === 'ArrowLeft') showPage(pageNo - 1);
    if (e.key === 'ArrowRight') showPage(pageNo + 1);
    if (e.key === 'Escape') hidePopover();
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === 'Space') setPeek(false);
  });

  $('srcLang').onchange = (e) => { cfg.sourceLang = e.target.value; invalidateTranslations(); };
  $('dstLang').onchange = (e) => { cfg.targetLang = e.target.value; invalidateTranslations(); };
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
    $('glossaryCount').textContent = `(${glossaryEntries.length} terms)`;
    invalidateTranslations(false);
    await saveDocMetaNow();
  };
  $('glossaryFile').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    glossaryRaw = await f.text();
    glossaryEntries = parseGlossary(glossaryRaw);
    syncSettingsUI();
    await saveDocMetaNow();
    invalidateTranslations();
    setStatus(`Loaded ${glossaryEntries.length} glossary terms`);
  };
  $('btnClearGlossary').onclick = async () => {
    glossaryRaw = '';
    glossaryEntries = [];
    syncSettingsUI();
    await saveDocMetaNow();
    invalidateTranslations();
  };

  $('btnBatch').onclick = () => runBatch();
  $('btnCancel').onclick = () => { if (batchRunning) { batchCancel = true; setStatus('Cancelling batch…'); } };
  $('btnExport').onclick = () => doExport();
  $('btnClosePop').onclick = hidePopover;
  $('btnRetranslate').onclick = async () => {
    if (!activePopoverBlock || busy) return;
    const blk = activePopoverBlock;
    hidePopover();
    busy = true;
    updateChrome();
    try {
      await translateBlocksForPage(pageNo, $('page'), { forceSingleBlock: blk });
      setStatus(`Re-translated block on page ${pageNo}`);
    } catch (err) {
      setStatus(`Re-translate failed: ${err.message}`);
    } finally {
      busy = false;
      updateChrome();
    }
  };

  window.addEventListener('resize', () => {
    const st = pageState.get(pageNo);
    if (st?.blocks?.length) drawOverlay(st.blocks);
  });

  onProgress((p) => {
    if (p?.text) { setStatus(p.text); return; }
    if (p?.status === 'ready') { modelShards.clear(); maxModelPct = 0; return; }
    const agg = aggregateShardProgress(modelShards, p, maxModelPct);
    if (agg) {
      maxModelPct = agg.pct;
      const mb = (n) => Math.round(n / 1048576);
      setStatus(`Loading model ${agg.pct}% (${mb(agg.loaded)}/${mb(agg.total)} MB)`);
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
  setStatus('Open a PDF to begin (files never leave your browser)');
  updateChrome();

  window.addEventListener('error', (ev) => { if (ev?.message) setStatus(`Error: ${ev.message}`); });
  window.addEventListener('unhandledrejection', (ev) => {
    const msg = ev?.reason?.message || String(ev?.reason || '');
    if (msg) setStatus(`Error: ${msg}`);
  });

  const pdfUrl = params.get('pdf');
  const start = params.get('page') ? (Number(params.get('page')) || null) : null;
  if (pdfUrl) {
    try {
      setStatus('Fetching PDF…');
      const res = await fetch(pdfUrl);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadPdfBytes(await res.arrayBuffer(), pdfUrl.split('/').pop() || 'document.pdf', start);
    } catch (err) {
      setStatus(`Load failed: ${err.message}`);
    }
  }
})();
