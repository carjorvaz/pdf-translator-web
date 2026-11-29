import * as pdfjsLib from 'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.mjs';
import { ocrCanvas } from './ocr.js';
import { matchLabel } from './glossary.js';
import { translateText, onProgress, currentModelId, currentModelLabel, currentNeedsKey, setModel, setApiKey, PROMPT_VERSION } from './translator.js';
import { hashKey, cacheGet, cacheSet } from './cache.js';
import { cleanOutput, setEndpoint } from './prompt.js';
import { exportBilingual, exportOverlay, exportSpread, downloadBytes } from './export.js';

pdfjsLib.GlobalWorkerOptions.workerSrc =
  'https://cdn.jsdelivr.net/npm/pdfjs-dist@6.5.438/build/pdf.worker.mjs';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const canvas = $('page');
const overlay = $('overlay');
const ocrLayer = $('ocrLayer');
const debug = $('debug');

let doc = null;
let docId = '';
let docName = 'document';
let pageNo = 1;
let total = 0;
let page = null;
let pxPerPt = 1.543;
let dispScale = 1;
let overlayOn = true;
let busy = false;
const state = new Map(); // pageNo -> { blocks: [...], labels: [...] }
let batchRunning = false;
let batchCancel = false;

const setStatus = (s) => { $('status').textContent = s; };

function updateDispScale() {
  if (!canvas.width) return;
  dispScale = (canvas.clientWidth || canvas.width) / canvas.width;
}

function savedBatch() {
  try { return JSON.parse(localStorage.getItem('lafay-batch:' + docId) || 'null'); } catch { return null; }
}
function saveBatch(o) {
  try { localStorage.setItem('lafay-batch:' + docId, JSON.stringify({ ...o, updated: Date.now() })); } catch {}
}
function clearBatch() {
  try { localStorage.removeItem('lafay-batch:' + docId); } catch {}
}

function ocrCacheKey(n) { return `lafay-ocr:${docId}:${n}`; }
function loadOcrCache(n) {
  try { const raw = localStorage.getItem(ocrCacheKey(n)); return raw ? JSON.parse(raw) : null; } catch { return null; }
}
function saveOcrCache(n, labels) {
  try { localStorage.setItem(ocrCacheKey(n), JSON.stringify(labels)); } catch {}
}

function refreshBatchUI() {
  if (!total) { $('batchInfo').textContent = ''; return; }
  $('batchFrom').max = total;
  $('batchTo').max = total;
  $('batchTo').value = total;
  const saved = savedBatch();
  if (saved && saved.next <= saved.to) {
    $('batchFrom').value = saved.next;
    $('batchTo').value = saved.to;
    $('batchInfo').textContent = `resume at page ${saved.next} of ${saved.to}`;
  } else if (!batchRunning) {
    $('batchFrom').value = pageNo;
    $('batchInfo').textContent = `${total} pages`;
  }
}

function updateChrome() {
  $('pageInfo').textContent = total ? `${pageNo} / ${total}` : '–';
  $('prev').disabled = busy || pageNo <= 1;
  $('next').disabled = busy || pageNo >= total;
  $('btnExport').disabled = busy || ![...state.values()].some((s) => s.blocks?.length || s.labels?.length);
}

async function loadDocument({ url, data, name }) {
  if (doc) { try { await doc.destroy(); } catch {} }
  state.clear();
  page = null;
  setStatus('loading pdf…');
  doc = await pdfjsLib.getDocument(url ? { url } : { data }).promise;
  total = doc.numPages;
  docName = name || (url ? url.split('/').pop() : 'document');
  docId = url ? `url:${url}:${total}` : `file:${name}:${data.byteLength}`;
  await showPage(1);
  refreshBatchUI();
}

async function showPage(n) {
  if (!doc || busy) return;
  busy = true;
  updateChrome();
  try {
    pageNo = Math.min(Math.max(1, n), total);
    page = await doc.getPage(pageNo);
    const vp = page.getViewport({ scale: 1.543 });
    canvas.width = Math.round(vp.width);
    canvas.height = Math.round(vp.height);
    canvas.style.width = Math.round(vp.width) + 'px';
    await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    pxPerPt = canvas.width / 595;
    updateDispScale();
    overlay.innerHTML = '';
    ocrLayer.innerHTML = '';
    debug.innerHTML = '';
    const st = state.get(pageNo);
    if (st?.blocks?.length) drawProse(st.blocks);
    if (st?.labels?.length) drawLabels(st.labels);
    else {
      const cached = loadOcrCache(pageNo);
      if (cached?.length) {
        state.set(pageNo, { ...(state.get(pageNo) || {}), labels: cached });
        drawLabels(cached);
      }
    }
    setStatus(`page ${pageNo} / ${total}${st?.blocks?.length ? ' · translated' : ''}`);
    if (!batchRunning) refreshBatchUI();
  } finally {
    busy = false;
    updateChrome();
  }
}

function makeBlock(layer, box, kind, text, title) {
  const el = document.createElement('div');
  el.className = 'blk ' + kind + (overlayOn ? '' : ' hidden');
  el.style.left = box.left * dispScale + 'px';
  el.style.top = box.top * dispScale + 'px';
  el.style.width = box.width * dispScale + 'px';
  el.style.height = box.height * dispScale + 'px';
  el.textContent = text;
  if (title) el.title = title;
  layer.appendChild(el);
  return el;
}

function fitText(el, start, min) {
  let s = start;
  el.style.fontSize = s + 'px';
  el.style.lineHeight = '1.44';
  let guard = 80;
  while (guard-- > 0 && s > min && el.scrollHeight > el.clientHeight + 1) {
    s -= 0.5;
    el.style.fontSize = s + 'px';
  }
}

function fitOneLine(el, start, min) {
  let size = start;
  el.style.fontSize = size + 'px';
  let guard = 80;
  while (guard-- > 0 && size > min && el.scrollWidth > el.clientWidth + 1) {
    size -= 0.5;
    el.style.fontSize = size + 'px';
  }
}

function drawProse(blocks) {
  overlay.innerHTML = '';
  for (const b of blocks) {
    const el = makeBlock(overlay, b.box, 'prose', b.en, b.text);
    el.style.textAlign = b.align === 'center' ? 'center' : 'left';
    fitText(el, b.size * dispScale * 1.02, 7);
  }
}

function drawLabels(labels) {
  ocrLayer.innerHTML = '';
  for (const l of labels) {
    const el = makeBlock(ocrLayer, l.box, l.dark ? 'label' : 'heading', l.en, l.fr);
    fitOneLine(el, l.size * dispScale, 6);
  }
}

function surroundLuminance(it, source) {
  const c = source || canvas;
  const ctx = c.getContext('2d');
  const h = it.y1 - it.y0;
  const pts = [
    [it.x0 - 4, it.y0 + h * 0.3], [it.x0 - 4, it.y0 + h * 0.7],
    [it.x1 + 4, it.y0 + h * 0.3], [it.x1 + 4, it.y0 + h * 0.7],
  ];
  const vals = pts.map(([x, y]) => {
    const px = Math.max(0, Math.min(c.width - 1, Math.round(x)));
    const py = Math.max(0, Math.min(c.height - 1, Math.round(y)));
    const d = ctx.getImageData(px, py, 1, 1).data;
    return 0.299 * d[0] + 0.587 * d[1] + 0.114 * d[2];
  }).sort((a, b) => a - b);
  return (vals[1] + vals[2]) / 2;
}

async function extractParagraphs(p) {
  const vp = p.getViewport({ scale: pxPerPt });
  const tc = await p.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (!it.str) continue;
    const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
    const h = Math.hypot(tx[2], tx[3]) || 10;
    items.push({ str: it.str, x: tx[4], y: tx[5] - h, h });
  }
  items.sort((a, b) => a.y - b.y);
  const lines = [];
  for (const it of items) {
    const line = lines.find((l) => Math.abs(l.y - it.y) < it.h * 0.6);
    if (line) line.items.push(it); else lines.push({ y: it.y, h: it.h, items: [it] });
  }
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    l.text = l.items.map((it) => it.str).join('').replace(/\s+/g, ' ').trim();
    l.x0 = l.items[0].x;
    l.x1 = Math.max(...l.items.map((i) => i.x + i.h * 0.5));
    l.center = (l.x0 + l.x1) / 2;
  }
  const blocks = [];
  for (const l of lines) {
    if (!l.text) continue;
    const last = blocks.at(-1);
    const first = last ? last.lines[0] : null;
    const gap = last ? l.y - last.lines.at(-1).y : Infinity;
    const aligned = first && (Math.abs(l.x0 - first.x0) < 40 || Math.abs(l.center - first.center) < 25);
    if (last && gap < Math.max(l.h, last.lines.at(-1).h) * 1.9 && aligned) last.lines.push(l);
    else blocks.push({ lines: [l] });
  }
  return blocks.map((b) => {
    const ls = b.lines;
    const x0 = Math.min(...ls.map((l) => l.x0));
    const x1 = Math.max(...ls.map((l) => l.x1));
    const centers = ls.map((l) => l.center);
    const align = Math.max(...centers) - Math.min(...centers) < 20 ? 'center' : 'left';
    return {
      text: ls.map((l) => l.text).join(' '),
      box: { left: x0, top: ls[0].y, width: x1 - x0, height: (ls.at(-1).y - ls[0].y) + ls[0].h * 1.35 },
      size: ls[0].h,
      align,
    };
  }).filter((b) => {
    const t = b.text;
    if (/scanpapyrus/i.test(t) || /^\d+$/.test(t)) return false;
    const letters = t.replace(/[^A-Za-zÀ-ÿ]/g, '');
    const upper = (t.match(/[A-ZÀ-Ý]/g) || []).length;
    return !(letters.length < 30 && upper / Math.max(1, letters.length) > 0.7);
  });
}

async function showBlocks() {
  const blocks = await extractParagraphs(page);
  debug.innerHTML = '';
  for (const b of blocks) {
    const el = makeBlock(debug, b.box, 'outline', b.text);
    el.style.fontSize = b.size * dispScale + 'px';
    el.style.textAlign = b.align;
    el.style.color = 'rgba(0,110,80,.95)';
  }
  setStatus(`${blocks.length} blocks · ${blocks.filter((b) => b.align === 'center').length} centered`);
}

function buildLabels(items, source) {
  const labels = [];
  for (const it of items) {
    const m = matchLabel(it.text);
    if (!m) continue;
    if ((it.y1 - it.y0) > 2.2 * (it.x1 - it.x0)) continue;
    if (it.y0 < 96) continue;
    const dark = surroundLuminance(it, source) < 90;
    labels.push({
      fr: it.text, en: m.en, dark,
      box: { left: it.x0 - 4, top: it.y0 - 4, width: (it.x1 - it.x0) + 8, height: (it.y1 - it.y0) + 8 },
      size: (it.y1 - it.y0) * (dark ? 0.62 : 0.6),
    });
  }
  return labels;
}

async function runOcr() {
  if (!page) return;
  setStatus('OCR: loading model…');
  const t = performance.now();
  const items = await ocrCanvas(canvas);
  const ms = Math.round(performance.now() - t);
  const labels = buildLabels(items, canvas);
  state.set(pageNo, { ...(state.get(pageNo) || {}), labels });
  saveOcrCache(pageNo, labels);
  drawLabels(labels);
  setStatus(`OCR ${ms}ms · ${labels.length} labels`);
  updateChrome();
}

async function translatePage() {
  if (!page) return;
  const blocks = await extractParagraphs(page);
  if (!blocks.length) { setStatus('no prose on this page'); return; }
  setStatus(`checking ${blocks.length} blocks…`);
  const out = [];
  let hits = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    const key = await hashKey(`${docId}|${pageNo}|${currentModelId()}|${PROMPT_VERSION}|${b.text}`);
    const cached = await cacheGet(key);
    if (cached) { hits++; out.push({ ...b, en: cleanOutput(cached) }); }
    else {
      setStatus(`translating ${i + 1}/${blocks.length}…`);
      const en = await translateText(b.text);
      await cacheSet(key, en);
      out.push({ ...b, en });
    }
    drawProse(out);
  }
  state.set(pageNo, { ...(state.get(pageNo) || {}), blocks: out });
  setStatus(`translated ${out.length} blocks · ${hits} from cache`);
  updateChrome();
}

async function runBatch() {
  if (!doc) return;
  const mode = $('exportMode')?.value || 'overlay';
  const from = Math.max(1, parseInt($('batchFrom').value || '1', 10));
  const to = Math.min(total, parseInt($('batchTo').value || String(total), 10));
  if (!(from <= to)) { setStatus('invalid page range'); return; }
  batchRunning = true;
  batchCancel = false;
  $('btnBatch').disabled = true;
  $('btnCancel').disabled = false;
  $('btnTranslate').disabled = true;
  $('btnOcr').disabled = true;
  $('modelSel').disabled = true;
  $('batchOcr').disabled = true;
  const withLabels = $('batchOcr').checked;
  let n = from;
  try {
    for (; n <= to; n++) {
      if (batchCancel) break;
      const p = await doc.getPage(n);
      let labels = state.get(n)?.labels || loadOcrCache(n);
      if (withLabels && labels == null) {
        setStatus(`page ${n}/${to} · OCR labels…`);
        const c = await renderPageToCanvas(n, 1.543);
        labels = buildLabels(await ocrCanvas(c), c);
        state.set(n, { ...(state.get(n) || {}), labels });
        saveOcrCache(n, labels);
        if (n === pageNo) drawLabels(labels);
        $('batchInfo').textContent = `${n - from + 1}/${to - from + 1} pages · ${labels.length} labels`;
      }
      if (labels) state.set(n, { ...(state.get(n) || {}), labels });
      const blocks = await extractParagraphs(p);
      if (!blocks.length) {
        saveBatch({ from, to, next: n + 1 });
        continue;
      }
      const out = [];
      let hits = 0;
      let cancelled = false;
      for (let i = 0; i < blocks.length; i++) {
        if (batchCancel) { cancelled = true; break; }
        const b = blocks[i];
        const key = await hashKey(`${docId}|${n}|${currentModelId()}|${PROMPT_VERSION}|${b.text}`);
        const cached = await cacheGet(key);
        if (cached) { hits++; out.push({ ...b, en: cleanOutput(cached) }); }
        else {
          setStatus(`page ${n}/${to} · block ${i + 1}/${blocks.length}`);
          const en = await translateText(b.text);
          await cacheSet(key, en);
          out.push({ ...b, en });
        }
        if (n === pageNo && out.length % 2 === 0) drawProse(out);
      }
      if (cancelled) {
        saveBatch({ from, to, next: n });
        $('batchInfo').textContent = `cancelled at page ${n}`;
        break;
      }
      state.set(n, { ...(state.get(n) || {}), blocks: out });
      if (n === pageNo) drawProse(out);
      saveBatch({ from, to, next: n + 1 });
      $('batchInfo').textContent = `${n - from + 1}/${to - from + 1} pages · ${hits} cached`;
      updateChrome();
    }
    if (!batchCancel && n > to) {
      clearBatch();
      setStatus(`batch done: pages ${from}–${to}`);
      $('batchInfo').textContent = 'done';
    } else if (batchCancel) {
      setStatus(`cancelled at page ${n} — resume to continue`);
    }
  } catch (e) {
    saveBatch({ from, to, next: n });
    setStatus('batch failed: ' + e.message);
  } finally {
    batchRunning = false;
    batchCancel = false;
    $('btnBatch').disabled = false;
    $('btnCancel').disabled = true;
    $('btnTranslate').disabled = false;
    $('btnOcr').disabled = false;
    $('modelSel').disabled = false;
    $('batchOcr').disabled = false;
    updateChrome();
    refreshBatchUI();
  }
}

async function renderPageToCanvas(n, scale = 1.2) {
  const p = await doc.getPage(n);
  const vp = p.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.round(vp.width);
  c.height = Math.round(vp.height);
  await p.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  return c;
}

async function canvasToPng(c) {
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  return new Uint8Array(await blob.arrayBuffer());
}

async function exportPdf() {
  const mode = $('exportMode')?.value || 'overlay';
  const from = Math.max(1, parseInt($('batchFrom').value || '1', 10));
  const to = Math.min(total, parseInt($('batchTo').value || String(total), 10));
  const entries = [];
  for (let n = from; n <= to; n++) entries.push([n, state.get(n) || { blocks: [], labels: [] }]);
  if (!entries.length) { setStatus('empty range'); return; }
  setStatus('building PDF…');
  busy = true; updateChrome();
  try {
    const pagesOut = [];
    for (const [n, s] of entries) {
      const c = await renderPageToCanvas(n, 1.543);
      pagesOut.push({ num: n, png: await canvasToPng(c), blocks: s.blocks || [], labels: s.labels || [] });
    }
    const bytes = mode === 'overlay'
      ? await exportOverlay(pagesOut, { title: docName })
      : mode === 'spread'
        ? await exportSpread(pagesOut, { title: docName })
        : await exportBilingual(pagesOut, { title: docName });
    downloadBytes(bytes, `${docName.replace(/\.pdf$/i, '')}-${from}-${to}-${mode}.pdf`);
    setStatus(`exported ${pagesOut.length} page(s)`);
  } finally {
    busy = false; updateChrome();
  }
}

function bind() {
  $('file').addEventListener('change', async (e) => {
    const f = e.target.files && e.target.files[0];
    if (!f) return;
    try { await loadDocument({ data: await f.arrayBuffer(), name: f.name }); }
    catch (err) { setStatus('load failed: ' + err.message); }
  });
  $('prev').onclick = () => showPage(pageNo - 1);
  $('next').onclick = () => showPage(pageNo + 1);
  $('apiKey').oninput = (e) => {
    setApiKey(e.target.value);
    try { sessionStorage.setItem('lafay-key', e.target.value); } catch {}
  };
  $('modelSel').onchange = (e) => {
    if (batchRunning) return;
    if (!setModel(e.target.value)) return;
    $('apiKey').style.display = currentNeedsKey() ? '' : 'none';
    for (const st of state.values()) st.blocks = undefined;
    overlay.innerHTML = '';
    debug.innerHTML = '';
    setStatus(`model: ${currentModelLabel()} — previous translations hidden`);
    updateChrome();
  };
  $('btnBatch').onclick = () => runBatch().catch((e) => setStatus('batch error: ' + e.message));
  $('btnCancel').onclick = () => { if (batchRunning) { batchCancel = true; setStatus('cancelling…'); } };
  $('btnBlocks').onclick = () => (page ? showBlocks().catch((e) => setStatus('blocks failed: ' + e.message)) : setStatus('load a PDF first'));
  $('btnOcr').onclick = () => (page ? runOcr().catch((e) => setStatus('OCR failed: ' + e.message)) : setStatus('load a PDF first'));
  $('btnTranslate').onclick = () => (page ? translatePage().catch((e) => setStatus('translate failed: ' + e.message)) : setStatus('load a PDF first'));
  $('btnExport').onclick = () => exportPdf().catch((e) => setStatus('export failed: ' + e.message));
  $('btnOverlay').onclick = () => {
    overlayOn = !overlayOn;
    for (const el of [...overlay.children, ...ocrLayer.children]) el.classList.toggle('hidden', !overlayOn);
    setStatus(`overlay ${overlayOn ? 'on' : 'off'}`);
  };
  window.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'ArrowLeft') showPage(pageNo - 1);
    if (e.key === 'ArrowRight') showPage(pageNo + 1);
  });
  window.addEventListener('resize', () => {
    updateDispScale();
    const st = state.get(pageNo);
    if (st?.blocks?.length) drawProse(st.blocks);
    if (st?.labels?.length) drawLabels(st.labels);
    else {
      const cached = loadOcrCache(pageNo);
      if (cached?.length) {
        state.set(pageNo, { ...(state.get(pageNo) || {}), labels: cached });
        drawLabels(cached);
      }
    }
  });
  onProgress((ev) => {
    if (ev?.text) setStatus(ev.text);
    else if (ev.status === 'progress' && ev.total) setStatus(`model ${Math.round(100 * ev.loaded / ev.total)}%`);
  });
}

(async () => {
  bind();
  if (params.get('tib')) setEndpoint('tiberius', params.get('tib'));
  try {
    const k = sessionStorage.getItem('lafay-key') || '';
    if (k) { $('apiKey').value = k; setApiKey(k); }
  } catch {}
  const url = params.get('pdf');
  const start = Number(params.get('page') || 1);
  if (!url) { setStatus('open a PDF or add ?pdf=...'); updateChrome(); return; }
  try {
    await loadDocument({ url, name: url.split('/').pop() });
    if (start > 1) await showPage(start);
  } catch (e) {
    setStatus('load failed: ' + e.message);
  }
})();
