// Languages, provider presets, NFD glossary matching, prompts, and output sanitization.
export const PROMPT_VERSION = 'v2';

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

export function isNonLatinLang(code) {
  return NON_LATIN_LANGS.has(code);
}

export const LOCAL_MODEL = {
  id: 'translategemma-4b-q4',
  hf: 'onnx-community/translategemma-text-4b-it-ONNX',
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
  const letters = source.replace(/[^\p{L}]/gu, '');
  if (letters.length >= 2 && letters === letters.toUpperCase()) return target.toUpperCase();
  if (/^\p{Lu}/u.test(source.trim()) && /^\p{Ll}/u.test(target)) {
    return target[0].toUpperCase() + target.slice(1);
  }
  return target;
}

// Fast-path for exact (or 1-edit fuzzy on >= 7-char labels) short glossary hits.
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

// Conditional terminology note using NFD accent-normalized whole-word matching.
export function glossaryNoteFor(text, entries) {
  if (!entries?.length) return null;
  const padded = ` ${normText(text)} `;
  const hits = [];
  const seen = new Set();
  for (const e of entries) {
    if (!seen.has(e.key) && padded.includes(` ${e.key} `)) {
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
  const len = String(text || '').trim().length;
  return Math.min(768, Math.max(48, Math.ceil(len * 0.45) + 48));
}

export function buildTranslateGemmaMessages(text, { sourceLang, targetLang, glossaryNote }) {
  const src = langInfo(sourceLang === 'auto' ? 'fr' : sourceLang).tg;
  const dst = langInfo(targetLang).tg;
  // Only append Terminology hints on multi-word prose (>= 36 chars); on short phrases TranslateGemma
  // echoes the Terminology line verbatim (short exact hits already fast-path before reaching the LLM).
  const body = glossaryNote && String(text || '').trim().length >= 36
    ? `${text}\n\nTerminology: ${glossaryNote}`
    : text;
  return [{ role: 'user', content: [{ type: 'text', source_lang_code: src, target_lang_code: dst, text: body }] }];
}

const REFUSAL_RE = /^(?:i'?m sorry|i cannot|i can'?t|i am unable|sorry[,! ]|unfortunately[, ]|please provide|no (?:translatable )?text|cannot (?:translate|provide)|the (?:provided |given )?text (?:seems|appears|does not|doesn'?t|is not)|this (?:appears|seems) to be (?:a )?(?:garbled|unreadable|nonsens(?:e|ical)|meaningless|gibberish|not )|it (?:appears|seems) (?:that |to be )?(?:a )?(?:garbled|unreadable|nonsens(?:e|ical)|meaningless|gibberish|not ))/i;
const SALVAGE_RE = /(?:the translation is|translation is|translation:|here(?:'s| is) the translation)\s*:?\s*([\s\S]+)/i;
const META_RE = /^(?:this appears to be|assuming the intended|note:|the text (?:seems|appears)|it seems)/i;

export function isRefusal(text) {
  const t = String(text || '').trim();
  if (!t || /^none\.?$/i.test(t) || /^n\/a\.?$/i.test(t)) return true;
  return REFUSAL_RE.test(t);
}

// Strip reasoning tags, echoed terminology notes, outer quotes, meta-commentary; suppress refusals.
export function cleanOutput(raw) {
  let t = String(raw || '').trim();
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();
  t = t.replace(/\n+\s*Terminology\s*:[\s\S]*$/i, '').trim();
  t = t.replace(/\*\*([^*\n]{1,60})\*\*/g, '$1').replace(/\*([^*\n]{1,40})\*/g, '$1');
  if (META_RE.test(t)) {
    const m = t.match(SALVAGE_RE);
    if (m) t = m[1].trim();
  }
  t = t.replace(/^(?:Translation|Translated text)\s*:\s*/i, '').trim();
  if (t.length >= 2 && ((t[0] === '"' && t.at(-1) === '"') || (t[0] === "'" && t.at(-1) === "'"))) {
    t = t.slice(1, -1).trim();
  }
  if (isRefusal(t)) return '';
  return t;
}

// Aggregate parallel model-shard download progress monotonically across files.
export function aggregateShardProgress(shards, ev, prevPct = 0) {
  if (!ev || typeof ev !== 'object') return null;
  let prevTotal = 0;
  for (const s of shards.values()) prevTotal += s.total;
  if (ev.status === 'done' && ev.file) {
    const cur = shards.get(ev.file);
    if (cur) cur.loaded = cur.total;
  } else if (ev.status === 'progress' && ev.total > 0) {
    shards.set(ev.file || 'model', { loaded: Math.min(ev.loaded || 0, ev.total), total: ev.total });
  } else {
    return null;
  }
  let loaded = 0, total = 0;
  for (const s of shards.values()) { loaded += s.loaded; total += s.total; }
  if (total <= 0) return null;
  const rawPct = Math.min(100, Math.round((100 * loaded) / total));
  // Reset monotonic floor when a huge weight shard joins after small config/tokenizer files finished.
  const pct = prevTotal > 0 && total >= prevTotal * 4 ? rawPct : Math.max(prevPct, rawPct);
  return { pct, loaded, total };
}
