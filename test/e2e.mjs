// Deterministic headless browser E2E invariant harness (zero copyrighted fixtures, zero npm deps).
// Enforces the exact production _headers CSP against synthetic digital and image-only scan PDFs.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PDFDocument, StandardFonts, rgb, degrees } from '../vendor/pdf-lib.esm.min.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findBrowser() {
  const candidates = [
    process.env.BROWSER,
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/brave-browser',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('No Chromium/Brave browser found; set BROWSER=/path/to/browser');
}

function readProductionCsp() {
  const raw = fs.readFileSync(path.join(ROOT, '_headers'), 'utf8');
  const m = raw.match(/Content-Security-Policy:\s*(.+)/);
  assert.ok(m, '_headers must declare Content-Security-Policy');
  return m[1].trim();
}

async function makeLetterDigitalPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const p = doc.addPage([612, 792]);
  // 90-degree rotated margin text (must be filtered out)
  p.drawText('MARGINHEAD', { x: 24, y: 320, size: 14, font: bold, rotate: degrees(90), color: rgb(0.4, 0.4, 0.4) });
  p.drawText('DOCUMENT NUMERIQUE LETTER', { x: 72, y: 740, size: 14, font: bold, color: rgb(0.1, 0.1, 0.1) });
  const left = [
    'Ceci est la colonne de gauche au format',
    'US Letter avec une largeur réelle pour',
    'vérifier le découpage en deux colonnes.',
  ];
  left.forEach((l, i) => p.drawText(l, { x: 72, y: 695 - i * 16, size: 11, font, color: rgb(0.1, 0.1, 0.1) }));
  const right = [
    'La colonne droite contient un entraî-',
    'nement simple avec des répétitions et',
    'des accents français sans utiliser OCR.',
  ];
  right.forEach((l, i) => p.drawText(l, { x: 330, y: 695 - i * 16, size: 11, font, color: rgb(0.1, 0.1, 0.1) }));
  return doc.save();
}

async function makeTwoPageDigitalPdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const n of [1, 2]) {
    const p = doc.addPage([612, 792]);
    p.drawText(`Page ${n}: Voici un paragraphe numérique complet pour tester la reprise de lecture.`, {
      x: 72, y: 700, size: 12, font, color: rgb(0.1, 0.1, 0.1),
    });
  }
  return doc.save();
}

async function makeScanPdfFromJpeg(jpgBytes) {
  const doc = await PDFDocument.create();
  const jpg = await doc.embedJpg(jpgBytes);
  const p = doc.addPage([595, 842]);
  p.drawImage(jpg, { x: 0, y: 0, width: 595, height: 842 });
  return doc.save();
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.pdf': 'application/pdf',
};

test('headless browser E2E invariants under production _headers CSP', { timeout: 120000 }, async () => {
  const browserBin = findBrowser();
  const csp = readProductionCsp();
  const fixtures = {
    '/fixtures/letter.pdf': await makeLetterDigitalPdf(),
    '/fixtures/two.pdf': await makeTwoPageDigitalPdf(),
    '/fixtures/scan.pdf': null,
  };
  const apiCalls = [];
  let failNextApi = false;
  let apiDelayMs = 70;
  let inFlightApi = 0;
  let maxConcurrentApi = 0;

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/mock/v1/chat/completions') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST,OPTIONS' });
        return res.end();
      }
      if (failNextApi) {
        failNextApi = false;
        res.writeHead(500, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('Simulated upstream 500');
      }
      inFlightApi++;
      if (inFlightApi > maxConcurrentApi) maxConcurrentApi = inFlightApi;
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        apiCalls.push(body);
        if (apiDelayMs > 0) await new Promise((r) => setTimeout(r, apiDelayMs));
        const user = body.messages.find((m) => m.role === 'user')?.content || '';
        res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        return res.end(JSON.stringify({ choices: [{ message: { content: `[EN] ${user}` }, finish_reason: 'stop' }] }));
      } finally {
        inFlightApi--;
      }
    }
    if (fixtures[u.pathname]) {
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': fixtures[u.pathname].byteLength });
      return res.end(Buffer.from(fixtures[u.pathname]));
    }
    const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\/+/, '');
    const full = path.resolve(ROOT, rel);
    if (!full.startsWith(ROOT) || !fs.existsSync(full)) { res.writeHead(404); return res.end('not found'); }
    const data = fs.readFileSync(full);
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Content-Length': data.byteLength,
      'Content-Security-Policy': csp,
    });
    res.end(data);
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-tr-e2e-'));
  const modelCacheDir = path.join(os.tmpdir(), 'pdf-translator-e2e-models');
  fs.mkdirSync(modelCacheDir, { recursive: true });
  const dbgPort = 19500 + Math.floor(Math.random() * 400);
  const child = spawn(browserBin, [
    '--headless=new',
    `--remote-debugging-port=${dbgPort}`,
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,1000',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--enable-unsafe-webgpu',
    'about:blank',
  ], { stdio: 'ignore' });

  let ws;
  const pageErrors = [];
  try {
    let wsUrl = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
        wsUrl = list.find((t) => t.type === 'page')?.webSocketDebuggerUrl;
        if (wsUrl) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.ok(wsUrl, 'headless browser CDP endpoint must come up');

    ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

    async function fetchCachedModel(url) {
      const name = path.basename(new URL(url).pathname).replace(/[^a-zA-Z0-9._-]/g, '_');
      const dst = path.join(modelCacheDir, name);
      if (fs.existsSync(dst) && fs.statSync(dst).size > 100000) return fs.readFileSync(dst);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const r = await fetch(url);
          if (!r.ok) throw new Error(`HTTP ${r.status}`);
          const buf = Buffer.from(await r.arrayBuffer());
          fs.writeFileSync(dst, buf);
          return buf;
        } catch (err) {
          if (attempt === 2) throw err;
          await new Promise((r) => setTimeout(r, 800));
        }
      }
    }

    let seq = 0;
    const inflight = new Map();
    const cdp = (method, params = {}) => new Promise((res, rej) => {
      const id = ++seq;
      inflight.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method, params }));
    });
    ws.onmessage = (ev) => {
      const d = JSON.parse(ev.data);
      if (d.id && inflight.has(d.id)) {
        const p = inflight.get(d.id);
        inflight.delete(d.id);
        if (d.error) p.rej(new Error(d.error.message));
        else p.res(d.result);
      } else if (d.method === 'Fetch.requestPaused') {
        const { requestId, request } = d.params;
        fetchCachedModel(request.url)
          .then((buf) => cdp('Fetch.fulfillRequest', {
            requestId,
            responseCode: 200,
            responseHeaders: [
              { name: 'Content-Type', value: 'application/x-tar' },
              { name: 'Access-Control-Allow-Origin', value: '*' },
            ],
            body: buf.toString('base64'),
          }))
          .catch(() => cdp('Fetch.continueRequest', { requestId }).catch(() => {}));
      } else if (d.method === 'Runtime.exceptionThrown') {
        pageErrors.push(`EXCEPTION: ${d.params.exceptionDetails.text} ${d.params.exceptionDetails.exception?.description || ''}`);
      } else if (d.method === 'Log.entryAdded' && d.params.entry.level === 'error') {
        const txt = d.params.entry.text || '';
        if (!txt.includes('onnxruntime') && !txt.includes('status of 500') && !txt.includes('status of 404')) {
          pageErrors.push(`LOG: ${txt}`);
        }
      }
    };
    const evalJs = async (expr) => {
      const r = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const waitFor = async (expr, ms = 60000) => {
      const t0 = Date.now();
      while (Date.now() - t0 < ms) {
        if (await evalJs(`Boolean(${expr})`)) return;
        await new Promise((r) => setTimeout(r, 150));
      }
      const st = await evalJs(`document.getElementById('status')?.textContent`);
      throw new Error(`Timeout waiting for ${expr}; status=${st}`);
    };

    await cdp('Page.enable');
    await cdp('Runtime.enable');
    await cdp('Log.enable');
    await cdp('DOM.enable');
    await cdp('Fetch.enable', { patterns: [{ urlPattern: 'https://paddle-model-ecology.bj.bcebos.com/*' }] });

    // Generate deterministic 0-text-layer JPEG scan PDF using browser canvas (zero extra deps).
    const scanJpegB64 = await evalJs(`(() => {
      const c = document.createElement('canvas');
      c.width = 900; c.height = 1274;
      const g = c.getContext('2d');
      g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height);
      // Thin horizontal dark bar with crisp white caption
      g.fillStyle = '#222224'; g.fillRect(60, 120, 780, 44);
      g.fillStyle = '#f6f6f4'; g.font = 'bold 26px Helvetica, Arial, sans-serif';
      g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText('POSITION BASSE', 450, 142);
      // French prose with diacritics below the bar
      g.fillStyle = '#141414'; g.font = '26px Georgia, serif'; g.textAlign = 'left';
      g.fillText('Pour protéger le dos, gardez le ventre', 90, 340);
      g.fillText('bien gainé et légèrement rentré durant', 90, 384);
      g.fillText('toutes les répétitions de cet exercice.', 90, 428);
      return c.toDataURL('image/jpeg', 0.92).split(',')[1];
    })()`);
    fixtures['/fixtures/scan.pdf'] = await makeScanPdfFromJpeg(Buffer.from(scanJpegB64, 'base64'));

    const installExportSpy = `(() => {
      window.__lastExportB64 = null;
      const orig = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (blob) => {
        blob.arrayBuffer().then((buf) => {
          const u8 = new Uint8Array(buf);
          let bin = '';
          for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
          window.__lastExportB64 = btoa(bin);
        });
        return orig(blob);
      };
    })()`;

    // --- 0. Corrupt/evicted IndexedDB regression (0 stores at current DB_VERSION) ---
    await cdp('Page.navigate', { url: `${base}/` });
    await waitFor(`document.getElementById('bootOverlay')?.hidden === true`);
    await evalJs(`new Promise((res, rej) => {
      const del = indexedDB.deleteDatabase('pdf-translator-v2');
      del.onsuccess = del.onerror = () => {
        const req = indexedDB.open('pdf-translator-v2', 2);
        req.onupgradeneeded = () => { /* intentionally leave 0 object stores */ };
        req.onsuccess = () => { req.result.close(); res(true); };
        req.onerror = () => rej(req.error);
      };
    })`);

    // --- 1. Real <input type="file"> upload of synthetic US Letter (612x792) 2-column digital PDF ---
    const letterUploadPath = path.join(userDataDir, 'long-sample-document-filename-check.pdf');
    fs.writeFileSync(letterUploadPath, fixtures['/fixtures/letter.pdf']);
    await cdp('Page.navigate', { url: `${base}/?source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('bootOverlay')?.hidden === true && document.getElementById('file')?.disabled === false && (document.getElementById('srcLang')?.options?.length || 0) > 0`);
    assert.equal(await evalJs(`document.getElementById('cfgPill').textContent`), 'FR→EN · Custom API');

    // Slide-over Settings drawer opens and closes via Esc
    await evalJs(`document.getElementById('btnSettings').click()`);
    await waitFor(`document.getElementById('drawer')?.hidden === false`);
    await evalJs(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(`document.getElementById('drawer')?.hidden === true`);

    const rootDoc = await cdp('DOM.getDocument');
    const fileInput = await cdp('DOM.querySelector', { nodeId: rootDoc.root.nodeId, selector: '#file' });
    await cdp('DOM.setFileInputFiles', { nodeId: fileInput.nodeId, files: [letterUploadPath] });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('stageWrap').hidden && !document.getElementById('btnTranslate').disabled`);
    assert.equal(await evalJs(`document.getElementById('noticeBar').hidden`), true, 'corrupt IDB must self-heal silently without load error');
    const healedStores = await evalJs(`new Promise((res, rej) => {
      const req = indexedDB.open('pdf-translator-v2');
      req.onsuccess = () => { const names = [...req.result.objectStoreNames].sort(); req.result.close(); res(names); };
      req.onerror = () => rej(req.error);
    })`);
    assert.deepEqual(healedStores, ['docs', 'pages', 'translations'], 'self-healed IndexedDB must recreate all 3 object stores');
    assert.equal(await evalJs(`document.getElementById('file').value`), '', 'file input should reset after load so re-selecting works');
    await evalJs(installExportSpy);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('(PDF)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);

    const digital = await evalJs(`(() => {
      const c = document.getElementById('page');
      const blks = [...document.querySelectorAll('#overlay .blk')].map((el) => ({ src: el.title, tr: el.textContent, x: parseFloat(el.style.left), w: parseFloat(el.style.width) }));
      window.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', key: ' ', bubbles: true }));
      const peekOn = document.getElementById('overlay').classList.contains('peeking');
      window.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', key: ' ', bubbles: true }));
      const peekOff = !document.getElementById('overlay').classList.contains('peeking');
      const w0 = parseFloat(c.style.width);
      document.getElementById('btnZoomIn').click();
      const wIn = parseFloat(c.style.width);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', bubbles: true }));
      const wReset = parseFloat(c.style.width);
      return { ratio: +(c.width / c.height).toFixed(3), outlineHidden: document.getElementById('btnOutline').hidden, blks, peekOn, peekOff, w0, wIn, wReset };
    })()`);

    assert.ok(Math.abs(digital.ratio - 612 / 792) < 0.01, `expected Letter ratio 0.773, got ${digital.ratio}`);
    assert.equal(digital.outlineHidden, true);
    assert.equal(digital.peekOn, true);
    assert.equal(digital.peekOff, true);
    assert.ok(digital.wIn > digital.w0 && digital.wReset === digital.w0, `zoom must grow and reset cleanly (${JSON.stringify(digital)})`);
    assert.ok(digital.blks.length >= 2, 'should separate columns');
    assert.ok(maxConcurrentApi >= 2, `API blocks should execute concurrently in pool, observed maxConcurrent=${maxConcurrentApi}`);
    assert.ok(!digital.blks.some((b) => b.src.includes('MARGINHEAD')), 'rotated margin text must be dropped');
    assert.ok(digital.blks.some((b) => b.src.includes('entraînement')), 'hyphenated word must be joined');
    assert.equal(apiCalls.at(-1).thinking, undefined, '?api= must not leak DeepSeek thinking parameter');
    assert.deepEqual(apiCalls.at(-1).chat_template_kwargs, { enable_thinking: false });

    // Overlay font selector switches prose blocks between sans and serif cleanly
    const fonts = await evalJs(`(() => {
      const sel = document.getElementById('fontPref');
      sel.value = 'sans'; sel.dispatchEvent(new Event('change'));
      const fSans = document.querySelector('#overlay .blk.prose')?.style.fontFamily || '';
      sel.value = 'serif'; sel.dispatchEvent(new Event('change'));
      const fSerif = document.querySelector('#overlay .blk.prose')?.style.fontFamily || '';
      sel.value = 'auto'; sel.dispatchEvent(new Event('change'));
      return { fSans, fSerif };
    })()`);
    assert.match(fonts.fSans, /Helvetica|Arial|sans-serif/i);
    assert.match(fonts.fSerif, /Georgia|Times|serif/i);

    // Click block -> inspect popover (Original + Translation) -> Re-translate single block
    const callsBeforeRetr = apiCalls.length;
    await evalJs(`document.querySelector('#overlay .blk').click()`);
    await waitFor(`document.getElementById('popover')?.hidden === false`);
    const pop = await evalJs(`({ src: document.getElementById('popSrc').textContent, tr: document.getElementById('popTr').textContent })`);
    assert.ok(pop.src.length > 0 && pop.tr.startsWith('[EN] '), `popover must display original and translation: ${JSON.stringify(pop)}`);
    await evalJs(`document.getElementById('btnRetranslate').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('Re-translated') && !document.getElementById('btnTranslate').disabled`);
    assert.equal(apiCalls.length, callsBeforeRetr + 1, 'Re-translate block should make exactly 1 API call');

    // Geometric zero-overlap topbar invariant across desktop, intermediate, and narrow viewports
    const sweepSizes = [[800, 700], [900, 700], [1120, 800], [1280, 800], [1440, 900]];
    for (const [vw, vh] of sweepSizes) {
      await cdp('Emulation.setDeviceMetricsOverride', { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
      await evalJs(`window.dispatchEvent(new Event('resize'))`);
      await new Promise((r) => setTimeout(r, 80));
      const geom = await evalJs(`(() => {
        const selectors = [
          '.brand-title', '#docTitle', '.file-btn', '#btnOutline',
          '#prev', '#pageInput', '#pageTotal', '#next',
          '#btnZoomOut', '#zoomSel', '#btnZoomIn',
          '#btnTranslate', '#btnView', '#btnPeek', '#btnExport', '#btnSettings', '#btnHelp',
        ];
        const items = [];
        for (const sel of selectors) {
          const el = document.querySelector('#topbar ' + sel);
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;
          items.push({
            sel,
            left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width,
            scrollW: el.scrollWidth, clientW: el.clientWidth,
          });
        }
        const overlaps = [];
        for (let i = 0; i < items.length; i++) {
          for (let j = i + 1; j < items.length; j++) {
            const a = items[i], b = items[j];
            if (a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1) {
              overlaps.push([a.sel, b.sel]);
            }
          }
        }
        const bar = document.getElementById('topbar').getBoundingClientRect();
        const st = document.getElementById('status').getBoundingClientRect();
        return { items, overlaps, barBottom: bar.bottom, barHeight: bar.height, stTop: st.top, stWidth: st.width };
      })()`);
      assert.deepEqual(geom.overlaps, [], `topbar overlap at ${vw}x${vh}: ${JSON.stringify(geom.overlaps)}`);
      for (const it of geom.items) {
        assert.ok(it.left >= -0.5 && it.right <= vw + 0.5, `${it.sel} overflows viewport at ${vw}x${vh}: [${it.left}, ${it.right}]`);
        if (it.sel === '#docTitle') {
          assert.ok(it.width >= 80, `#docTitle crushed below 80px at ${vw}x${vh}: ${it.width}`);
        } else if (it.sel !== '#pageInput') {
          assert.ok(it.scrollW <= it.clientW + 2, `${it.sel} text clipped at ${vw}x${vh}: scrollW=${it.scrollW} > clientW=${it.clientW}`);
        }
      }
      assert.ok(geom.stTop >= geom.barBottom - 1, `#status overlaps #topbar at ${vw}x${vh}`);
      assert.ok(geom.stWidth >= 60, `#status crushed at ${vw}x${vh}: width=${geom.stWidth}`);
    }
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 1000, deviceScaleFactor: 1, mobile: false });

    await evalJs(`document.getElementById('btnExport').click()`);
    await waitFor(`window.__lastExportB64 !== null`);
    const expDigitalBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
    const expDigitalDoc = await PDFDocument.load(expDigitalBytes);
    assert.deepEqual(expDigitalDoc.getPage(0).getSize(), { width: 612, height: 792 });
    assert.ok(expDigitalBytes.byteLength - fixtures['/fixtures/letter.pdf'].byteLength < 20000, 'digital vector export overhead must stay tiny');

    // --- 2. Synthetic 0-text-layer JPEG scan PDF (PP-OCRv6 + dark bar + glossary + lossless export) ---
    apiCalls.length = 0;
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/scan.pdf&source=fr&target=en&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`);
    await evalJs(installExportSpy);
    await evalJs(`(() => {
      const ta = document.getElementById('glossaryText');
      ta.value = 'position basse = bottom position\\nrépétitions = reps';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('(OCR)') && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`, 90000);

    const scan = await evalJs(`(() => [...document.querySelectorAll('#overlay .blk')].map((el) => ({
      cls: el.className, src: el.title, tr: el.textContent, bg: el.style.background, color: el.style.color,
    })))()`);
    const labelBlk = scan.find((b) => b.tr === 'BOTTOM POSITION');
    assert.ok(labelBlk, `expected dark-bar glossary label BOTTOM POSITION, got: ${JSON.stringify(scan)}`);
    const bgNums = labelBlk.bg.match(/\d+/g).map(Number);
    const fgNums = labelBlk.color.match(/\d+/g).map(Number);
    assert.ok(Math.max(...bgNums) < 90, `dark caption bar must sample dark bg, got ${labelBlk.bg}`);
    assert.ok(Math.min(...fgNums) > 220, `dark caption bar must use light ink, got ${labelBlk.color}`);

    const proseBlk = scan.find((b) => /prot[eé]ger/i.test(b.src));
    assert.ok(proseBlk, `expected French prose extracted by PP-OCRv6, got: ${JSON.stringify(scan)}`);
    assert.equal(apiCalls.length, 1, 'glossary fast-path should handle label with 0 LLM calls (only 1 call for prose)');
    assert.match(apiCalls[0].messages[0].content, /répétitions=reps/, 'NFD glossary hint must be injected into system prompt');

    await evalJs(`document.getElementById('btnExport').click()`);
    await waitFor(`window.__lastExportB64 !== null`);
    const expScanBytes = Buffer.from(await evalJs(`window.__lastExportB64`), 'base64');
    const expScanDoc = await PDFDocument.load(expScanBytes);
    assert.deepEqual(expScanDoc.getPage(0).getSize(), { width: 595, height: 842 });
    assert.ok(expScanBytes.byteLength - fixtures['/fixtures/scan.pdf'].byteLength < 25000, 'scan export must stay lossless without PNG bloat');

    // --- 3. Settings invalidation & lastPage resume ---
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/two.pdf&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 2') && !document.getElementById('btnTranslate').disabled`);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`!document.getElementById('btnExport').disabled && !document.getElementById('btnTranslate').disabled`);
    await evalJs(`(() => { const s = document.getElementById('dstLang'); s.value = 'de'; s.dispatchEvent(new Event('change')); })()`);
    await waitFor(`!document.getElementById('next').disabled`);
    assert.equal(await evalJs(`document.getElementById('btnExport').disabled`), true, 'changing dstLang must invalidate stale export state');
    assert.equal(await evalJs(`document.getElementById('exportScriptNote').hidden`), true, 'Latin target language must keep exportScriptNote hidden');
    await evalJs(`(() => { const s = document.getElementById('dstLang'); s.value = 'ar'; s.dispatchEvent(new Event('change')); })()`);
    assert.equal(await evalJs(`document.getElementById('exportScriptNote').hidden`), false, 'non-Latin target language must reveal exportScriptNote');
    await evalJs(`(() => { const s = document.getElementById('dstLang'); s.value = 'de'; s.dispatchEvent(new Event('change')); })()`);
    assert.equal(await evalJs(`document.getElementById('exportScriptNote').hidden`), true, 'switching back to Latin target must hide exportScriptNote');

    await evalJs(`document.getElementById('next').click()`);
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 2 / 2') && !document.getElementById('prev').disabled`);
    await new Promise((r) => setTimeout(r, 200));
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/two.pdf&api=${encodeURIComponent(base + '/mock/v1')}&model=mock` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 2 / 2')`);
    assert.equal(await evalJs(`document.getElementById('pageInput').value`), '2', 'reopening PDF without ?page= must resume meta.lastPage');

    // --- 4. Actionable error banner on HTTP 500 (includes Open API Settings + Retry) ---
    failNextApi = true;
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('noticeBar')?.hidden === false && document.getElementById('noticeBar').classList.contains('error') && !document.getElementById('btnTranslate').disabled`);
    assert.match(await evalJs(`document.getElementById('noticeText').textContent`), /HTTP 500/);
    const apiErrBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
    assert.ok(apiErrBtns.includes('Open API Settings'), `translation errors should suggest API settings, got ${JSON.stringify(apiErrBtns)}`);
    await evalJs(`document.querySelector('#noticeActions button.primary').click()`);
    await waitFor(`document.getElementById('noticeBar')?.hidden === true && document.getElementById('status')?.textContent.includes('blocks') && !document.getElementById('btnTranslate').disabled`);

    // --- 5. PDF Load error must NOT show Open API Settings ---
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/missing.pdf` });
    await waitFor(`document.getElementById('noticeBar')?.hidden === false && document.getElementById('noticeBar').classList.contains('error')`);
    const loadErrBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
    assert.ok(!loadErrBtns.includes('Open API Settings'), `PDF load error must not show Open API Settings, got ${JSON.stringify(loadErrBtns)}`);

    // --- 6. First-time local WebGPU download notice -> 1-click switch to API ---
    await cdp('Page.navigate', { url: `${base}/?pdf=/fixtures/letter.pdf` });
    await waitFor(`document.getElementById('status')?.textContent.includes('Page 1 / 1') && !document.getElementById('btnTranslate').disabled`);
    await evalJs(`document.getElementById('btnTranslate').click()`);
    await waitFor(`document.getElementById('noticeBar')?.hidden === false`);
    const noticeBtns = await evalJs(`[...document.querySelectorAll('#noticeActions button')].map((b) => b.textContent)`);
    assert.ok(noticeBtns.some((t) => t.includes('Use API key') || t.includes('Open API Settings')), `expected API switch CTA in notice, got ${JSON.stringify(noticeBtns)}`);
    await evalJs(`[...document.querySelectorAll('#noticeActions button')].find((b) => b.textContent.includes('API')).click()`);
    await waitFor(`document.getElementById('drawer')?.hidden === false && document.getElementById('providerSel').value === 'api'`);

    assert.deepEqual(pageErrors, [], `unexpected browser/CSP errors: ${pageErrors.join('; ')}`);
  } finally {
    if (ws) ws.close();
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    await Promise.race([exited, new Promise((r) => setTimeout(r, 2000))]);
    if (child.exitCode === null) {
      child.kill('SIGKILL');
      await Promise.race([exited, new Promise((r) => setTimeout(r, 1000))]);
    }
    server.closeAllConnections?.();
    server.close();
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }); } catch {}
  }
});
