export const PROMPT_VERSION = 'v2';

function invariant(cond, msg) {
  if (!cond) {
    try {
      throw new Error(`[invariant] prompt: ${msg}`);
    } catch (err) {
      err.isInvariant = true;
      throw err;
    }
  }
}

export const LANGUAGES = [
  { code: 'fr', name: 'French', tg: 'fr_FR', ocr: 'fr' },
  { code: 'en', name: 'English', tg: 'en', ocr: 'en' },
  { code: 'es', name: 'Spanish', tg: 'es_ES', ocr: 'es' },
  { code: 'de', name: 'German', tg: 'de_DE', ocr: 'de' },
  { code: 'it', name: 'Italian', tg: 'it_IT', ocr: 'it' },
  { code: 'pt', name: 'Portuguese', tg: 'pt_PT', ocr: 'pt' },
  { code: 'nl', name: 'Dutch', tg: 'nl_NL', ocr: 'nl' },
  { code: 'pl', name: 'Polish', tg: 'pl_PL', ocr: 'pl' },
  { code: 'ru', name: 'Russian', tg: 'ru_RU', ocr: 'en' },
  { code: 'uk', name: 'Ukrainian', tg: 'uk_UA', ocr: 'en' },
  { code: 'el', name: 'Greek', tg: 'el_GR', ocr: 'en' },
  { code: 'ar', name: 'Arabic', tg: 'ar', ocr: 'en' },
  { code: 'he', name: 'Hebrew', tg: 'he', ocr: 'en' },
  { code: 'ja', name: 'Japanese', tg: 'ja', ocr: 'japan' },
  { code: 'zh-CN', name: 'Chinese (Simplified)', tg: 'zh_CN', ocr: 'ch' },
  { code: 'ko', name: 'Korean', tg: 'ko', ocr: 'en' },
];

export const NON_LATIN_LANGS = new Set(['ru', 'uk', 'el', 'ar', 'he', 'ja', 'zh-CN', 'ko']);
export const RTL_LANGS = new Set(['ar', 'he', 'iw', 'fa', 'ur', 'yi', 'ps', 'sd', 'ug', 'dv', 'ku']);

export const RTL_CHAR_RE = /[\u0590-\u05FF\u0600-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/;
export const RTL_LETTER_RE = /(?=\p{L})[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}]/gu;
export const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
export const CJK_CHAR_TEST_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const CJK_START_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
export const CJK_SINGLE_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]$/u;
export const SPACELESS_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const ANY_LETTER_RE = /\p{L}/gu;

export function hasNonAscii(text) {
  const s = String(text || '');
  for (let i = 0; i < s.length; i++) {
    if (s.charCodeAt(i) > 0x7f) return true;
  }
  return false;
}

export function isNonLatinLang(code) {
  return NON_LATIN_LANGS.has(code);
}

export function isRtlLang(lang) {
  if (typeof lang !== 'string') return false;
  const clean = lang.trim().toLowerCase();
  if (!clean) return false;
  const base = clean.split(/[-_]/, 1)[0];
  return RTL_LANGS.has(base);
}

export function hasRtlChars(text) {
  const s = String(text || '');
  return s.length > 0 && hasNonAscii(s) && RTL_CHAR_RE.test(s);
}

export function hasCjkChars(text) {
  const s = String(text || '');
  return s.length > 0 && hasNonAscii(s) && CJK_CHAR_TEST_RE.test(s);
}

export function isRtlText(text) {
  const s = String(text || '');
  if (!s || !hasNonAscii(s)) return false;
  const rtlChars = (s.match(RTL_LETTER_RE) || []).length;
  if (rtlChars === 0) return false;
  const totalLetters = (s.match(ANY_LETTER_RE) || []).length;
  const ltrChars = Math.max(0, totalLetters - rtlChars);
  return rtlChars >= ltrChars * 0.5;
}

export const LOCAL_MODEL = {
  id: 'translategemma-4b-q4',
  hf: 'onnx-community/translategemma-text-4b-it-ONNX',
  revision: 'f7874a1ac60758872a4f78aac0df95b17b776994',
  dtype: 'q4',
  label: 'Browser WebGPU (TranslateGemma 4B)',
};

export const API_PRESETS = {
  deepseek: {
    label: 'DeepSeek V4 Flash',
    endpoint: 'https://api.deepseek.com/v1',
    model: 'deepseek-v4-flash',
    thinkingMode: 'deepseek',
    needsKey: true,
  },
  openai: {
    label: 'OpenAI (GPT-4o mini)',
    endpoint: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    thinkingMode: 'none',
    needsKey: true,
  },
  openrouter: {
    label: 'OpenRouter',
    endpoint: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash',
    thinkingMode: 'none',
    needsKey: true,
  },
  local: {
    label: 'Local / Ollama',
    endpoint: 'http://127.0.0.1:11434/v1',
    model: 'gemma3:4b',
    thinkingMode: 'chat_template',
    needsKey: false,
  },
  custom: {
    label: 'Custom OpenAI-compatible',
    endpoint: '',
    model: '',
    thinkingMode: 'chat_template',
    needsKey: false,
  },
};

export function langInfo(code) {
  return LANGUAGES.find((l) => l.code === code) || { code, name: code, tg: code, ocr: 'fr' };
}

export function normText(s) {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function parseGlossary(raw) {
  const entries = [];
  for (const line of String(raw || '').split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean || clean.startsWith('#')) continue;
    const eq = clean.indexOf('=');
    if (eq <= 0) continue;
    const src = clean.slice(0, eq).trim();
    const dst = clean.slice(eq + 1).trim();
    const key = normText(src);
    if (key && dst) entries.push({ src, dst, key });
  }
  return entries;
}

function lev(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m || !n) return m || n;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[n];
}

function matchCase(source, target) {
  const cased = source.replace(/[^\p{Lu}\p{Ll}]/gu, '');
  if (cased.length >= 2 && cased === cased.toUpperCase() && cased !== cased.toLowerCase()) {
    return target.toUpperCase();
  }
  if (/^\p{Lu}/u.test(source.trim()) && /^\p{Ll}/u.test(target)) {
    return target[0].toUpperCase() + target.slice(1);
  }
  return target;
}

export function lookupGlossaryExact(text, entries) {
  if (!entries?.length) return null;
  const key = normText(text);
  if (!key || key.length > 48) return null;
  for (const e of entries) {
    if (e.key === key) return matchCase(text, e.dst);
  }
  if (key.length >= 7) {
    let best = null, bestD = 2;
    for (const e of entries) {
      if (Math.abs(e.key.length - key.length) > 1) continue;
      const d = lev(key, e.key);
      if (d < bestD) { bestD = d; best = e; }
    }
    if (best) return matchCase(text, best.dst);
  }
  return null;
}

function matchesGlossaryEntry(padded, key) {
  if (!key) return false;
  if (!SPACELESS_CHAR_RE.test(key)) return padded.includes(` ${key} `);
  const chars = [...key];
  const needLeftBound = !SPACELESS_CHAR_RE.test(chars[0]);
  const needRightBound = !SPACELESS_CHAR_RE.test(chars[chars.length - 1]);
  if (!needLeftBound && !needRightBound) return padded.includes(key);
  let idx = padded.indexOf(key);
  const maxIters = padded.length + 1;
  let iters = 0;
  while (idx !== -1 && iters < maxIters) {
    iters++;
    const left = padded[idx - 1] || ' ';
    const right = padded[idx + key.length] || ' ';
    const leftOk = !needLeftBound || left === ' ' || SPACELESS_CHAR_RE.test(left);
    const rightOk = !needRightBound || right === ' ' || SPACELESS_CHAR_RE.test(right);
    if (leftOk && rightOk) return true;
    idx = padded.indexOf(key, idx + 1);
  }
  invariant(iters <= maxIters, 'matchesGlossaryEntry scan exceeded iteration bound');
  return false;
}

export function glossaryNoteFor(text, entries) {
  if (!entries?.length) return null;
  const padded = ` ${normText(text)} `;
  const hits = [];
  const seen = new Set();
  for (const e of entries) {
    if (!seen.has(e.key) && matchesGlossaryEntry(padded, e.key)) {
      seen.add(e.key);
      hits.push(`${e.src}=${e.dst}`);
    }
  }
  return hits.length ? hits.join('; ') : null;
}

export function buildSystemPrompt({ sourceLang, targetLang, glossaryNote }) {
  const from = sourceLang && sourceLang !== 'auto' ? ` from ${langInfo(sourceLang).name}` : '';
  const to = langInfo(targetLang).name;
  let sys = `You are a faithful translator${from} into ${to}. ` +
    'Translate naturally and accurately. Preserve every number, unit, and label code exactly. ' +
    'Output ONLY the translation with no commentary or surrounding quotes. ' +
    'If the input is unreadable OCR noise or non-text symbols, output exactly NONE.';
  if (glossaryNote) sys += ` Use this terminology: ${glossaryNote}.`;
  return sys;
}

export function estimateMaxTokens(text) {
  const s = String(text || '').trim();
  const cjk = (s.match(CJK_CHAR_RE) || []).length;
  const other = s.length - cjk;
  const tokens = Math.min(768, Math.max(48, Math.ceil(other * 0.45 + cjk * 0.95) + 48));
  invariant(Number.isInteger(tokens) && tokens > 0, 'estimateMaxTokens must return a positive finite integer');
  return tokens;
}

export function buildTranslateGemmaMessages(text, { sourceLang, targetLang, glossaryNote }) {
  const src = langInfo(sourceLang === 'auto' ? 'fr' : sourceLang).tg;
  const dst = langInfo(targetLang).tg;
  const body = glossaryNote && String(text || '').trim().length >= 36
    ? `${text}\n\nTerminology: ${glossaryNote}`
    : text;
  return [{ role: 'user', content: [{ type: 'text', source_lang_code: src, target_lang_code: dst, text: body }] }];
}

const DIRECT_REFUSAL_RE = /^(?:as an ai\b|i (?:cannot|can'?t|am unable to|couldn'?t) (?:translate|provide (?:a )?translation|process|decipher|read|interpret|understand (?:the |this )?(?:text|input|phrase|characters|symbols))|cannot (?:translate|provide)|please provide (?:the |some |a )?(?:text|input|content|source|phrase|passage)|no (?:translatable )?text\b|the (?:provided |given |input |source |original )?text (?:seems|appears|does not|doesn'?t|is (?:not|unreadable|garbled|nonsens(?:e|ical)|meaningless|gibberish|corrupt|ocr\b))|(?:this|it) (?:appears|seems) (?:that |to be )?(?:a )?(?:garbled|unreadable|nonsens(?:e|ical)|meaningless|gibberish|ocr\b|not (?:a )?(?:valid |real )?(?:text|word|sentence|language|translatable)))/i;
const APOLOGY_OPEN_RE = /^(?:i'?m sorry|i am sorry|i apologize|sorry|unfortunately)\b/i;
const REFUSAL_SIGNAL_RE = /(?:translat|unable|cannot|can'?t|doesn'?t appear to be|does not appear to be|no (?:translatable )?text|unreadable|garbled|nonsens(?:e|ical)|meaningless|gibberish|\bocr\b|provided text|given text|input text|the text|provide (?:the |a )?text)/i;
const SALVAGE_RE = /(?:the (?:[a-z-]+\s+)?translation is|translation is|translation:|here(?:'s| is) (?:the |a )?(?:[a-z-]+\s+)?translation)\s*:?\s*([\s\S]+)/i;
const META_RE = /^(?:this appears to be|assuming the intended|note:|the text (?:seems|appears)|it seems)/i;
const PREAMBLE_RE = /^(?:(?:sure|certainly|of course|okay|ok)[!,.\s]+)?(?:here(?:'s| is) (?:the |a )?(?:[a-z-]+\s+){0,2}translation(?:\s+(?:into|in)\s+[a-z-]+)?|the (?:[a-z-]+\s+){0,2}translation is|translated text|translation)\s*:\s*/i;

export function isRefusal(text) {
  const t = String(text || '').trim();
  if (!t || /^none\.?$/i.test(t) || /^n\/a\.?$/i.test(t)) return true;
  if (DIRECT_REFUSAL_RE.test(t)) return true;
  if (APOLOGY_OPEN_RE.test(t) && REFUSAL_SIGNAL_RE.test(t)) return true;
  return false;
}

function stripOuterQuotes(t) {
  if (t.length < 2) return t;
  const q = t[0];
  if ((q !== '"' && q !== "'") || t.at(-1) !== q) return t;
  const inner = t.slice(1, -1);
  if (q === '"') {
    if (!inner.includes('"') || (inner.length >= 2 && inner[0] === '"' && inner.at(-1) === '"')) {
      return inner.trim();
    }
    return t;
  }
  const withoutApostrophes = inner.replace(/(?<=\p{L})'(?=\p{L})/gu, '');
  if (!withoutApostrophes.includes("'") || (inner.length >= 2 && inner[0] === "'" && inner.at(-1) === "'")) {
    return inner.trim();
  }
  return t;
}

function stripMarkdownEmphasis(t) {
  return t
    .replace(/\*\*\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*\*\*/g, '$1')
    .replace(/\*\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*\*/g, '$1')
    .replace(/(?<![\w*])\*([^\s*\n](?:[^*\n]*[^\s*\n])?)\*(?![\w*])/g, '$1');
}

export function cleanOutput(raw) {
  let t = String(raw || '').trim();
  let converged = false;
  for (let pass = 0; pass < 8; pass++) {
    const prev = t;
    t = t
      .replace(/<(think|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<(?:think|thought|reasoning)\b[^>]*>[\s\S]*$/gi, '')
      .replace(/<\/(?:think|thought|reasoning)>/gi, '')
      .trim();
    const fence = t.match(/^```[^\n]*\r?\n([\s\S]*?)\r?\n```$/) || t.match(/^```[^\n]*\s*```$/);
    if (fence) t = (fence[1] ?? '').trim();
    t = stripOuterQuotes(t);
    t = t
      .replace(/(?:^|\n+)\s*Terminology\s*:[\s\S]*$/i, '')
      .replace(/\n+\s*(?:translator'?s?\s+)?notes?\s*:[\s\S]*$/i, '')
      .trim();
    if (META_RE.test(t)) {
      const m = t.match(SALVAGE_RE);
      if (m) t = m[1].trim();
    }
    t = t.replace(PREAMBLE_RE, '').trim();
    t = stripMarkdownEmphasis(t).trim();
    if (t === prev) {
      converged = true;
      break;
    }
  }
  if (isRefusal(t)) return '';
  invariant(typeof t === 'string' && (!t || !isRefusal(t)), 'cleanOutput post-condition failed');
  if (converged) {
    invariant(!/<\/?(?:think|thought|reasoning)>/i.test(t), 'cleanOutput leaked reasoning tag');
  }
  return t;
}

function blockTextOf(block) {
  if (typeof block === 'string') return block;
  return String(block?.text ?? '');
}

export function packTranslationBatches(blocks, opts = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  if (!list.length) return [];
  const rawMaxBlocks = opts?.maxBlocks;
  const rawMaxChars = opts?.maxChars;
  const maxBlocks = rawMaxBlocks == null
    ? 6
    : Math.max(1, Number.isFinite(Number(rawMaxBlocks)) ? Math.floor(Number(rawMaxBlocks)) : 6);
  const maxChars = rawMaxChars == null
    ? 1400
    : Math.max(1, Number.isFinite(Number(rawMaxChars)) ? Math.floor(Number(rawMaxChars)) : 1400);
  invariant(Number.isInteger(maxBlocks) && maxBlocks >= 1, 'packTranslationBatches maxBlocks must be a positive integer');
  invariant(Number.isInteger(maxChars) && maxChars >= 1, 'packTranslationBatches maxChars must be a positive integer');

  const batches = [];
  let cur = [];
  let curChars = 0;

  for (const block of list) {
    const len = blockTextOf(block).length;
    if (len > maxChars) {
      if (cur.length) {
        batches.push(cur);
        cur = [];
        curChars = 0;
      }
      batches.push([block]);
      continue;
    }
    if (cur.length > 0 && (cur.length >= maxBlocks || curChars + len > maxChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(block);
    curChars += len;
  }
  if (cur.length) batches.push(cur);
  let packedCount = 0;
  for (let i = 0; i < batches.length; i++) {
    const b = batches[i];
    invariant(Array.isArray(b) && b.length >= 1 && b.length <= maxBlocks, 'packTranslationBatches batch size out of bounds');
    packedCount += b.length;
  }
  invariant(packedCount === list.length, 'packTranslationBatches block count mismatch');
  return batches;
}

export function buildBatchPrompt(blocks, opts = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  const sourceLang = opts?.sourceLang;
  const targetLang = opts?.targetLang || 'en';
  const glossaryNote = opts?.glossaryNote ? String(opts.glossaryNote).trim() : '';
  const pageContext = opts?.pageContext ? String(opts.pageContext).trim() : '';

  const from = sourceLang && sourceLang !== 'auto' ? ` from ${langInfo(sourceLang).name}` : '';
  const to = langInfo(targetLang).name;
  let system = `You are a faithful translator${from} into ${to}. ` +
    'Translate each numbered block marked <<<1>>>..<<<N>>> naturally and accurately while keeping tone consistent across the page. ' +
    'Preserve every <<<1>>>..<<<N>>> marker in exact ascending order, and preserve every number, unit, and label code exactly. ' +
    'Output ONLY the numbered translations with no commentary, code fences, or extra markers. ' +
    'If an individual block is unreadable OCR noise or non-text symbols, output NONE for that block.';
  if (glossaryNote) system += ` Use this terminology: ${glossaryNote}.`;
  if (pageContext) system += `\nPage context (for reference only; do not translate or number it): ${pageContext}`;

  const user = list.map((b, i) => `<<<${i + 1}>>>\n${blockTextOf(b)}`).join('\n\n');
  return { system, user };
}

export function parseBatchOutput(raw, expectedCount) {
  if (!Number.isFinite(expectedCount) || expectedCount <= 0) return [];
  const count = Math.floor(expectedCount);
  if (count <= 0) return [];
  if (raw == null) return null;

  let s = String(raw).trim();
  for (let pass = 0; pass < 6; pass++) {
    const prev = s;
    s = s
      .replace(/<(think|thought|reasoning)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      .replace(/<(?:think|thought|reasoning)\b[^>]*>[\s\S]*$/gi, '')
      .replace(/<\/(?:think|thought|reasoning)>/gi, '')
      .trim();
    const fence = s.match(/^```[^\n]*\r?\n([\s\S]*?)\r?\n```$/) || s.match(/^```[^\n]*\s*```$/);
    if (fence) {
      s = (fence[1] ?? '').trim();
    } else {
      const prefFence = s.match(/^([\s\S]*?)```[^\n]*\r?\n([\s\S]*?)\r?\n```$/);
      if (prefFence && !/<<<\d+>>>/.test(prefFence[1])) {
        s = prefFence[2].trim();
      }
    }
    if (s === prev) break;
  }

  const matches = [...s.matchAll(/<<<(\d+)>>>/g)];
  if (!matches.length) return null;

  const seen = new Set();
  let prevId = 0;
  for (const m of matches) {
    const id = Number(m[1]);
    if (!Number.isInteger(id) || id < 1 || id > count) return null;
    if (seen.has(id) || id <= prevId) return null;
    seen.add(id);
    prevId = id;
  }

  const out = new Array(count).fill(null);
  for (let i = 0; i < matches.length; i++) {
    const id = Number(matches[i][1]);
    const start = matches[i].index + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : s.length;
    const cleaned = cleanOutput(s.slice(start, end).trim());
    out[id - 1] = cleaned || null;
  }
  invariant(Array.isArray(out) && out.length === count, 'parseBatchOutput length mismatch');
  for (let i = 0; i < out.length; i++) {
    invariant(out[i] === null || (typeof out[i] === 'string' && out[i].length > 0), 'parseBatchOutput emitted invalid slot value');
  }
  return out;
}

export function aggregateShardProgress(shards, ev, prevPct = 0) {
  if (!ev || typeof ev !== 'object') return null;
  let prevTotal = 0;
  for (const s of shards.values()) prevTotal += s.total;
  if (ev.status === 'done' && ev.file) {
    const cur = shards.get(ev.file);
    if (cur) cur.loaded = cur.total;
  } else if (ev.status === 'progress' && Number.isFinite(ev.total) && ev.total > 0) {
    const safeLoaded = Number.isFinite(ev.loaded) ? Math.max(0, Math.min(ev.loaded, ev.total)) : 0;
    shards.set(ev.file || 'model', { loaded: safeLoaded, total: ev.total });
  } else {
    return null;
  }
  let loaded = 0, total = 0;
  for (const s of shards.values()) { loaded += s.loaded; total += s.total; }
  if (!Number.isFinite(total) || total <= 0) return null;
  const safeLoadedTotal = Number.isFinite(loaded) ? Math.max(0, loaded) : 0;
  const safePrev = Number.isFinite(prevPct) ? Math.max(0, Math.min(100, prevPct)) : 0;
  const scaled = 100 * safeLoadedTotal;
  const ratioPct = Number.isFinite(scaled) ? Math.round(scaled / total) : Math.round((safeLoadedTotal / total) * 100);
  const rawPct = Math.max(0, Math.min(100, ratioPct));
  const pct = prevTotal > 0 && total >= prevTotal * 4 ? rawPct : Math.max(safePrev, rawPct);
  invariant(Number.isFinite(pct) && pct >= 0 && pct <= 100, `aggregateShardProgress pct out of [0, 100]: ${pct}`);
  return { pct, loaded: safeLoadedTotal, total };
}

const GLOSSARY_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'nor', 'for', 'with', 'from', 'that', 'this',
  'these', 'those', 'into', 'onto', 'about', 'above', 'after', 'again', 'all', 'also',
  'am', 'any', 'are', 'as', 'at', 'be', 'been', 'being', 'between', 'both', 'by', 'can',
  'did', 'do', 'does', 'during', 'each', 'few', 'had', 'has', 'have', 'he', 'her', 'hers',
  'him', 'his', 'how', 'i', 'if', 'in', 'is', 'it', 'its', 'may', 'me', 'more', 'most',
  'must', 'my', 'no', 'not', 'now', 'of', 'off', 'on', 'once', 'only', 'other', 'our',
  'out', 'over', 'own', 'same', 'she', 'should', 'so', 'some', 'such', 'than', 'their',
  'them', 'then', 'there', 'they', 'through', 'to', 'too', 'under', 'until', 'up', 'very',
  'was', 'we', 'were', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'why',
  'will', 'would', 'you', 'your',
  'le', 'la', 'les', 'un', 'une', 'des', 'du', 'de', 'au', 'aux', 'et', 'ou', 'mais',
  'donc', 'ni', 'car', 'pour', 'avec', 'dans', 'sur', 'sous', 'par', 'sans', 'chez',
  'entre', 'vers', 'contre', 'avant', 'apres', 'pendant', 'depuis', 'comme', 'que', 'qui',
  'quoi', 'dont', 'ce', 'cet', 'cette', 'ces', 'mon', 'ma', 'mes', 'ton', 'ta', 'tes',
  'son', 'sa', 'ses', 'notre', 'nos', 'votre', 'vos', 'leur', 'leurs', 'je', 'tu', 'il',
  'elle', 'on', 'nous', 'vous', 'ils', 'elles', 'se', 'ne', 'pas', 'plus', 'tout', 'tous',
  'toute', 'toutes', 'est', 'sont', 'etre', 'avoir', 'fait', 'aussi', 'bien', 'tres',
  'ici', 'oui', 'non',
  'der', 'die', 'das', 'den', 'dem', 'ein', 'eine', 'einem', 'einen', 'einer', 'eines',
  'und', 'oder', 'aber', 'denn', 'doch', 'mit', 'von', 'vom', 'zu', 'zum', 'zur', 'fur',
  'auf', 'aus', 'bei', 'nach', 'seit', 'uber', 'unter', 'vor', 'zwischen', 'durch',
  'gegen', 'ohne', 'um', 'im', 'ist', 'sind', 'war', 'waren', 'wird', 'werden', 'hat',
  'haben', 'nicht', 'kein', 'keine', 'auch', 'als', 'wie', 'wenn', 'weil', 'dass', 'ich',
  'er', 'sie', 'es', 'wir', 'ihr', 'sich', 'man', 'sehr', 'nur', 'noch', 'schon', 'hier',
  'dort',
  'el', 'los', 'las', 'una', 'unos', 'unas', 'del', 'al', 'y', 'o', 'pero', 'sino', 'para',
  'por', 'con', 'sin', 'en', 'sobre', 'bajo', 'hacia', 'desde', 'hasta', 'segun', 'como',
  'quien', 'cual', 'este', 'esta', 'estos', 'estas', 'ese', 'esa', 'esos', 'esas', 'aquel',
  'su', 'sus', 'mi', 'mis', 'nuestro', 'nuestra', 'yo', 'nosotros', 'vosotros', 'ellos',
  'ellas', 'si', 'mas', 'muy', 'ya', 'tambien', 'todo', 'toda', 'todos', 'todas', 'ser',
  'estar', 'hay', 'fue',
  'lo', 'gli', 'uno', 'di', 'da', 'per', 'tra', 'fra', 'dello', 'della', 'dei', 'degli',
  'delle', 'allo', 'alla', 'ai', 'agli', 'alle', 'dal', 'dallo', 'dalla', 'nel', 'nello',
  'nella', 'sul', 'sullo', 'sulla', 'e', 'che', 'chi', 'cui', 'come', 'dove', 'quando',
  'quanto', 'questo', 'questa', 'questi', 'queste', 'quello', 'quella', 'io', 'lui', 'lei',
  'noi', 'voi', 'loro', 'piu', 'anche', 'tutto', 'tutti', 'tutta', 'tutte', 'essere',
  'avere', 'sono', 'era', 'molto',
]);

const MINER_URL_RE = /(?:https?:\/\/|www\.|[a-z0-9.-]+\.[a-z]{2,}\/)/i;
const MINER_QUIZ_FRAG_RE = /^[a-e]\)\s/i;
const MINER_MIXED_ALNUM_RE = /(?:\p{Nd}\p{L}|\p{L}\p{Nd})/u;
const MINER_ORDINAL_RE = /^\p{Nd}+(?:er|re|ere|ère|e|eme|ème|st|nd|rd|th)$/iu;
const KIND_RANK = { term: 1, heading: 2, label: 3 };
const KIND_WEIGHT = { term: 0, heading: 2.5, label: 4 };

function hasMixedDigitLetterTypo(text) {
  for (const raw of text.split(/\s+/)) {
    const tok = raw.replace(/^[^\p{L}\p{Nd}]+|[^\p{L}\p{Nd}]+$/gu, '');
    if (!tok) continue;
    if (MINER_MIXED_ALNUM_RE.test(tok) && !MINER_ORDINAL_RE.test(tok)) return true;
  }
  return false;
}

function isMinerNoise(text) {
  if (!text || MINER_URL_RE.test(text)) return true;
  if (text.includes('@') || MINER_QUIZ_FRAG_RE.test(text) || hasMixedDigitLetterTypo(text)) return true;
  const letters = (text.match(/\p{L}/gu) || []).length;
  const nonSpace = text.replace(/\s+/g, '').length;
  if (nonSpace === 0) return true;
  if (letters === 1 && CJK_CHAR_TEST_RE.test(text)) return false;
  if (letters < 2) return true;
  if (letters / nonSpace >= 0.45) return false;
  if (/\p{L}{2,}/u.test(text)) {
    const digits = (text.match(/\p{Nd}/gu) || []).length;
    if ((letters + digits) / nonSpace >= 0.75) return false;
  }
  return true;
}

const MAX_MINER_DEPTH = 32;
const MAX_MINER_NODES = 100000;

function collectMinerBlocks(input) {
  const out = [];
  if (!input || typeof input !== 'object') return out;
  const visited = new WeakSet();
  let nodes = 0;
  const pushItem = (item, depth) => {
    if (!item || typeof item !== 'object') return;
    if (depth > MAX_MINER_DEPTH || nodes >= MAX_MINER_NODES) return;
    if (Array.isArray(item)) {
      if (visited.has(item)) return;
      visited.add(item);
      nodes++;
      try {
        for (const sub of item) {
          if (nodes >= MAX_MINER_NODES) break;
          pushItem(sub, depth + 1);
        }
      } finally {
        visited.delete(item);
      }
    } else if (item instanceof Map) {
      if (visited.has(item)) return;
      visited.add(item);
      nodes++;
      try {
        for (const v of item.values()) {
          if (nodes >= MAX_MINER_NODES) break;
          pushItem(v, depth + 1);
        }
      } finally {
        visited.delete(item);
      }
    } else if (Array.isArray(item.blocks)) {
      if (visited.has(item)) return;
      visited.add(item);
      nodes++;
      try {
        for (const b of item.blocks) {
          if (b && typeof b === 'object') out.push(b);
        }
      } finally {
        visited.delete(item);
      }
    } else if (typeof item.text === 'string') {
      nodes++;
      out.push(item);
    } else if (typeof item[Symbol.iterator] === 'function') {
      if (visited.has(item)) return;
      visited.add(item);
      nodes++;
      try {
        for (const sub of item) {
          if (nodes >= MAX_MINER_NODES) break;
          pushItem(sub, depth + 1);
        }
      } finally {
        visited.delete(item);
      }
    }
  };
  pushItem(input, 0);
  return out;
}

function buildExistingGlossaryKeys(existingGlossary) {
  const keys = new Set();
  if (!existingGlossary) return keys;
  const list = typeof existingGlossary === 'string'
    ? parseGlossary(existingGlossary)
    : (Array.isArray(existingGlossary) ? existingGlossary : []);
  for (const e of list) {
    if (!e) continue;
    if (typeof e === 'string') {
      const eq = e.indexOf('=');
      const src = eq > 0 ? e.slice(0, eq) : e;
      const k = normText(src);
      if (k) keys.add(k);
    } else if (typeof e === 'object') {
      const k = normText(e.key || e.src || '');
      if (k) keys.add(k);
    }
  }
  return keys;
}

function classifyMinerKind(block) {
  if (block.kind === 'label') return 'label';
  const sz = Number(block.size);
  if (block.kind === 'heading' || (block.bold === true && sz >= 14) || sz >= 15) return 'heading';
  return 'term';
}

function displayCasingRank(s) {
  const hasUpper = /\p{Lu}/u.test(s);
  const hasLower = /\p{Ll}/u.test(s);
  if (hasUpper && hasLower) return 2;
  if (hasUpper) return 1;
  return 0;
}

function diacriticCount(s) {
  const m = s.normalize('NFD').match(/[\u0300-\u036f]/g);
  return m ? m.length : 0;
}

function pickCleanestDisplay(variantCounts) {
  let best = '';
  let bestAccents = -1;
  let bestCase = -1;
  let bestFreq = -1;
  for (const [variant, freq] of variantCounts.entries()) {
    const accents = diacriticCount(variant);
    const caseRank = displayCasingRank(variant);
    const better =
      accents > bestAccents ||
      (accents === bestAccents && (
        caseRank > bestCase ||
        (caseRank === bestCase && (
          freq > bestFreq ||
          (freq === bestFreq && (best === '' || variant < best))
        ))
      ));
    if (better) {
      best = variant;
      bestAccents = accents;
      bestCase = caseRank;
      bestFreq = freq;
    }
  }
  return best;
}

export function extractGlossaryCandidates(blocksOrPages, opts = {}) {
  const rawMax = opts?.maxCandidates;
  const maxCandidates = rawMax == null
    ? 20
    : (Number.isFinite(Number(rawMax)) ? Math.floor(Number(rawMax)) : 20);
  if (maxCandidates <= 0) return [];

  const rawMinCount = opts?.minCount;
  const minCount = rawMinCount == null
    ? 2
    : Math.max(1, Number.isFinite(Number(rawMinCount)) ? Math.floor(Number(rawMinCount)) : 2);
  const rawMinLabel = opts?.minLabelCount;
  const minLabelCount = rawMinLabel == null
    ? 1
    : Math.max(1, Number.isFinite(Number(rawMinLabel)) ? Math.floor(Number(rawMinLabel)) : 1);
  invariant(Number.isInteger(maxCandidates) && maxCandidates >= 1, 'extractGlossaryCandidates maxCandidates must be positive');
  invariant(Number.isInteger(minCount) && minCount >= 1, 'extractGlossaryCandidates minCount must be positive');
  invariant(Number.isInteger(minLabelCount) && minLabelCount >= 1, 'extractGlossaryCandidates minLabelCount must be positive');

  const blocks = collectMinerBlocks(blocksOrPages);
  if (!blocks.length) return [];

  const existingKeys = buildExistingGlossaryKeys(opts?.existingGlossary);
  const buckets = new Map();

  for (const b of blocks) {
    if (!b || b.preserve === true || b.hidden === true) continue;
    if (typeof b.text !== 'string') continue;

    const clean = b.text.replace(/\s+/g, ' ').trim().normalize('NFC');
    if (!clean || clean.length > 48) continue;
    const words = clean.split(' ').filter(Boolean);
    if (words.length === 0 || words.length > 5) continue;
    if (isMinerNoise(clean)) continue;

    const key = normText(clean);
    if (!key || existingKeys.has(key)) continue;
    if (GLOSSARY_STOPWORDS.has(key)) continue;
    const keyTokens = key.split(' ').filter(Boolean);
    if (keyTokens.length > 0 && keyTokens.every((tok) => GLOSSARY_STOPWORDS.has(tok))) continue;

    const kind = classifyMinerKind(b);
    let entry = buckets.get(key);
    if (!entry) {
      entry = { count: 0, kind, variants: new Map() };
      buckets.set(key, entry);
    }
    entry.count += 1;
    if (KIND_RANK[kind] > KIND_RANK[entry.kind]) entry.kind = kind;
    entry.variants.set(clean, (entry.variants.get(clean) || 0) + 1);
  }

  const out = [];
  for (const entry of buckets.values()) {
    const threshold = entry.kind === 'label' ? minLabelCount : minCount;
    if (entry.count < threshold) continue;
    const term = pickCleanestDisplay(entry.variants);
    if (!term) continue;
    const score = +(entry.count * 2 + KIND_WEIGHT[entry.kind]).toFixed(2);
    out.push({ term, count: entry.count, kind: entry.kind, score });
  }

  out.sort((a, b) => (b.score - a.score) || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
  const result = out.slice(0, maxCandidates);
  invariant(result.length <= maxCandidates, 'extractGlossaryCandidates exceeded maxCandidates');
  for (let i = 0; i < result.length; i++) {
    const c = result[i];
    invariant(
      typeof c.term === 'string' && c.term.length > 0 &&
      Number.isInteger(c.count) && c.count >= 1 &&
      Number.isFinite(c.score) && c.score > 0,
      'extractGlossaryCandidates emitted invalid candidate'
    );
    if (i > 0) {
      const prev = result[i - 1];
      invariant(
        prev.score > c.score || (prev.score === c.score && prev.term <= c.term),
        'extractGlossaryCandidates output not deterministically ordered'
      );
    }
  }
  return result;
}
