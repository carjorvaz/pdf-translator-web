export const MODELS = {
  // fast runs on WebLLM (MLC); quality on Transformers.js/ONNX. Both WebGPU.
  fast: { backend: 'webllm', hf: 'Qwen3.5-2B-q4f16_1-MLC', id: 'qwen3.5-2b-q4f16-mlc', label: '2B fast', noThink: true },
  quality: { backend: 'transformers', hf: 'onnx-community/translategemma-text-4b-it-ONNX', id: 'translategemma-4b-q4', label: 'TG 4B quality', dtype: 'q4', tg: true },
  tiberius: { backend: 'remote', endpoint: 'http://tiberius:8080/v1', model: 'qwen3.8-flash-next-iq3_s', id: 'qwen3.8-flash-next-iq3s', label: 'Tiberius (home)', thinkingMode: 'chat_template' },
  deepseek: { backend: 'remote', endpoint: 'https://api.deepseek.com/v1', model: 'deepseek-v4-flash', id: 'deepseek-v4-flash', label: 'DeepSeek V4 Flash', needsKey: true, thinkingMode: 'deepseek' },
};
export const DEFAULT_MODEL = 'quality';
export const PROMPT_VERSION = 'v1';

export const SYS = "You are a professional French-to-English translator of strength-training books. " +
  "Translate faithfully and naturally, as a native fitness author would write it. Keep every number and unit exactly. " +
  "Use this glossary exactly: pompes=push-ups; tractions=pull-ups; dips=dips; fentes=lunges; gainage=plank; " +
  "sangles=straps; repetitions=reps; series=sets; exercices=exercises; amplitude=range of motion; " +
  "position basse=bottom position; position haute=top position; pectoraux=chest; deltoides=deltoids; " +
  "ischio-jambiers=hamstrings; trapezes=trapezius; avant-bras=forearms; mollets=calves; quadriceps=quadriceps; " +
  "abdominaux=abs; plexus=solar plexus. Output only the English translation, no commentary.";

// French terms the book relies on. Injected as a trailing note only when the
// block actually contains the term, because TranslateGemma ignores (or worse,
// echoes) a glossary placed before the text.
export const GLOSSARY = [
  ['pompes', 'push-ups'], ['tractions', 'pull-ups'], ['dips', 'dips'],
  ['fentes', 'lunges'], ['gainage', 'plank'], ['sangles', 'straps'],
  ['repetitions', 'reps'], ['series', 'sets'], ['exercices', 'exercises'],
  ['amplitude', 'range of motion'], ['position basse', 'bottom position'],
  ['position haute', 'top position'], ['pectoraux', 'chest'],
  ['deltoides', 'deltoids'], ['ischio-jambiers', 'hamstrings'],
  ['trapezes', 'trapezius'], ['avant-bras', 'forearms'], ['mollets', 'calves'],
  ['quadriceps', 'quadriceps'], ['abdominaux', 'abs'], ['plexus', 'solar plexus'],
];

export function glossaryNoteFor(text) {
  const t = text.toLowerCase();
  const hits = GLOSSARY.filter(([fr]) => t.includes(fr));
  return hits.length ? hits.map(([fr, en]) => `${fr}=${en}`).join('; ') : null;
}

// Models occasionally add meta-commentary instead of translating (seen on a garbled
// OCR block: "This appears to be a typo... the translation is:"). Strip that wrapper,
// including when it arrives from the cache.
export function cleanOutput(s) {
  let t = String(s).trim();
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '').trim();
  const meta = /^(this appears to be|assuming the intended|note:|i'm sorry|i cannot|as an ai|the text (?:seems|appears)|it seems)/i;
  if (meta.test(t)) {
    const m = t.match(/(?:the translation is|translation is|translation:|here(?:'s| is) the translation)\s*:?\s*([\s\S]+)/i);
    if (m) t = m[1].trim();
    else {
      const parts = t.split(/\n\s*\n/);
      if (parts.length > 1) t = parts.slice(1).join('\n\n').trim();
    }
  }
  t = t.replace(/^(?:Translation|English)\s*:\s*/i, '');
  return t.trim();
}

export function setEndpoint(key, url) {
  if (MODELS[key] && url) MODELS[key].endpoint = url;
}
