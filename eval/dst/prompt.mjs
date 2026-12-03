import { isNoiseText } from '../../layout.js';
import * as promptMod from '../../prompt.js';
import {
  LANGUAGES, isNonLatinLang, normText, parseGlossary, lookupGlossaryExact, glossaryNoteFor,
  buildSystemPrompt, estimateMaxTokens, buildTranslateGemmaMessages,
  isRefusal, cleanOutput, aggregateShardProgress,
} from '../../prompt.js';
import {
  createRng, check, runPart, isFiniteNum, deepEqual,
  LATIN_WORDS, makeSentence, UNICODE_FRAGMENTS, REFUSAL_PHRASES,
} from './shared.mjs';

const CLEAN_TRANSLATIONS = [
  'Keep your back straight during the movement.',
  'Perform three sets of twelve repetitions.',
  'Breathe out as you push upward.',
  'Rest ninety seconds between each exercise.',
  'Hold the bottom position for two seconds.',
  'Gradually increase the difficulty each week.',
];

const BOUNDARY_PAIRS = [
  { term: 'dips', superWord: 'adipose' },
  { term: 'bras', superWord: 'embrasser' },
  { term: 'arc', superWord: 'marcher' },
  { term: 'set', superWord: 'offsetting' },
  { term: 'bar', superWord: 'rebarring' },
  { term: 'rep', superWord: 'preparing' },
];

function randomUnicodeText(rng, minParts = 1, maxParts = 10) {
  const n = rng.int(minParts, maxParts);
  const parts = [];
  for (let i = 0; i < n; i++) {
    parts.push(rng.bool(0.5) ? rng.pick(UNICODE_FRAGMENTS) : rng.pick(LATIN_WORDS));
  }
  return parts.join(rng.pick([' ', '  ', ' - ', ', ', '\n']));
}

export async function runPromptSeed(seed, rng, violations) {
  const validSourcePool = [
    ['position basse', 'bottom position'],
    ['séries', 'sets'],
    ['répétitions', 'reps'],
    ['avant-bras', 'forearms'],
    ['entraînement', 'workout'],
    ['café crème', 'cream coffee'],
    ['échauffement', 'warm-up'],
    ['pompes inclinées', 'incline push-ups'],
  ];
  const boundaryPair = rng.pick(BOUNDARY_PAIRS);
  const chosen = rng.shuffle(validSourcePool).slice(0, rng.int(3, 6));
  chosen.push([boundaryPair.term, `${boundaryPair.term}-tr`]);
  const pickEntry = chosen[0];
  if (rng.bool(0.35)) chosen.push(['日本語', 'Japanese language']);

  const rawLines = [];
  for (const [src, dst] of chosen) {
    if (rng.bool(0.3)) rawLines.push(`# comment ${rng.int(1, 999)}`);
    if (rng.bool(0.2)) rawLines.push('   ');
    rawLines.push(`  ${src} = ${dst}  `);
  }
  rawLines.push(`${chosen[0][0]} = duplicate override`);
  rawLines.push('malformed line without equals');
  rawLines.push('= missing left');
  rawLines.push('missing right =   ');
  rawLines.push('!!! ??? = punctuation only key');
  const glossaryRaw = rawLines.join(rng.bool(0.5) ? '\n' : '\r\n');

  await runPart(violations, () => {
    const entries1 = parseGlossary(glossaryRaw);
    const entries2 = parseGlossary(glossaryRaw);

    check(deepEqual(entries1, entries2), 'prompt.glossary-deterministic', 'parseGlossary is non-deterministic', { seed });
    check(entries1.length > 0, 'prompt.glossary-non-empty', 'expected non-empty parsed glossary', { seed });
    for (const e of entries1) {
      check(typeof e.src === 'string' && e.src.length > 0, 'prompt.glossary-src', 'empty src', { e });
      check(typeof e.dst === 'string' && e.dst.length > 0, 'prompt.glossary-dst', 'empty dst', { e });
      check(e.key === normText(e.src) && e.key.length > 0, 'prompt.glossary-key', `bad key ${JSON.stringify(e)}`, { e });
      check(!e.src.startsWith('#'), 'prompt.glossary-no-comments', `comment leaked into glossary: ${e.src}`, { e });
    }

    const boundaryEntries = parseGlossary(`${boundaryPair.term} = ${boundaryPair.term}-tr`);
    const superText = `Testing ${boundaryPair.superWord} and ${boundaryPair.superWord.toUpperCase()} without standalone word.`;
    const superNote = glossaryNoteFor(superText, boundaryEntries);
    check(
      superNote === null,
      'prompt.glossary-word-boundary',
      `term "${boundaryPair.term}" matched inside "${boundaryPair.superWord}" -> ${superNote}`,
      { term: boundaryPair.term, superText, superNote }
    );

    const unaccSrc = pickEntry[0].normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const boundedText = `Faites (${unaccSrc}) puis encore ${pickEntry[0].toUpperCase()}!`;
    const note = glossaryNoteFor(boundedText, entries1);
    check(note !== null && note.includes(`${pickEntry[0]}=${pickEntry[1]}`), 'prompt.glossary-note-hit', `expected "${pickEntry[0]}=${pickEntry[1]}" in note`, { boundedText, note });
    const noteParts = note.split('; ').map((p) => normText(p.split('=')[0]));
    check(new Set(noteParts).size === noteParts.length, 'prompt.glossary-note-dedup', `duplicate keys in glossary note: ${note}`, { note });

    const firstByKey = new Map();
    for (const e of entries1) if (!firstByKey.has(e.key)) firstByKey.set(e.key, e);
    for (const e of firstByKey.values()) {
      if (e.key.length > 48) continue;
      const hit = lookupGlossaryExact(e.src, entries1);
      check(hit !== null, 'prompt.exact-hit', `exact lookup missed "${e.src}"`, { src: e.src, key: e.key });
      check(hit.toLowerCase() === e.dst.toLowerCase(), 'prompt.exact-value', `exact lookup returned "${hit}", expected "${e.dst}"`, { src: e.src, hit, dst: e.dst });

      const unaccented = e.src.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
      const hit2 = lookupGlossaryExact(unaccented, entries1);
      check(hit2 !== null, 'prompt.exact-nfd-hit', `unaccented lookup missed "${unaccented}" for "${e.src}"`, { src: e.src, unaccented });

      const letters = e.src.replace(/[^\p{L}]/gu, '');
      const isCaselessScript = letters.length >= 2 && letters.toUpperCase() === letters.toLowerCase();
      if (isCaselessScript && e.dst !== e.dst.toUpperCase()) {
        check(
          hit !== e.dst.toUpperCase(),
          'prompt.exact-caseless-no-shout',
          `caseless source "${e.src}" uppercased target "${e.dst}" to "${hit}"`,
          { src: e.src, dst: e.dst, hit }
        );
      } else if (!isCaselessScript && letters.length >= 2) {
        const hitUpper = lookupGlossaryExact(e.src.toUpperCase(), entries1);
        check(
          hitUpper === e.dst.toUpperCase(),
          'prompt.exact-allcaps-preserved',
          `ALL-CAPS lookup for "${e.src.toUpperCase()}" returned "${hitUpper}", expected "${e.dst.toUpperCase()}"`,
          { src: e.src, dst: e.dst, hitUpper }
        );
      }
    }

    const typoEntries = parseGlossary('position basse = bottom position\nentraînement = workout');
    const typoPair = rng.pick([
      ['POSTTION BASSE', 'BOTTOM POSITION'],
      ['POSITXON BASSE', 'BOTTOM POSITION'],
      ['POSITION BAZSE', 'BOTTOM POSITION'],
      ['ENTRAINEMXNT', 'WORKOUT'],
    ]);
    const typoHit = lookupGlossaryExact(typoPair[0], typoEntries);
    check(
      typoHit === typoPair[1],
      'prompt.exact-1edit-typo',
      `1-edit OCR typo lookup for "${typoPair[0]}" returned "${typoHit}", expected "${typoPair[1]}"`,
      { seed, typoPair, typoHit }
    );
    check(
      lookupGlossaryExact('unrelated sentence about posture', typoEntries) === null,
      'prompt.exact-unrelated-miss',
      'unrelated sentence matched glossary exact lookup',
      { seed }
    );
  });

  await runPart(violations, () => {
    const samples = [];
    for (let i = 0; i < 4; i++) samples.push({ kind: 'unicode', raw: randomUnicodeText(rng, 0, 12) });

    for (let i = 0; i < 6; i++) {
      const base = rng.pick(CLEAN_TRANSLATIONS);
      const words = base.split(' ');
      let s = base;
      const mdStyle = rng.int(0, 3);
      if (mdStyle === 1) s = `**${words[0]}** ${words.slice(1).join(' ')}`;
      else if (mdStyle === 2) s = `*${words[0]}* ${words.slice(1).join(' ')}`;
      else if (mdStyle === 3) s = `***${words[0]}*** ${words.slice(1).join(' ')}`;

      if (rng.bool(0.45)) s = `${rng.pick(['Translation: ', 'Translated text: '])}${s}`;
      if (rng.bool(0.2)) s = `Translation: ${s}`;
      if (rng.bool(0.45)) {
        const q = rng.pick(['"', "'"]);
        s = `${q}${s}${q}`;
      }
      if (rng.bool(0.2)) s = `"${s}"`;
      if (rng.bool(0.4)) s = `<think>step ${seed} reasoning\ncheck term</think>\n${s}`;
      if (rng.bool(0.35)) s = `${s}\n\nTerminology: ${pickEntry[0]}=${pickEntry[1]}`;
      if (rng.bool(0.3)) s = `This appears to be prose. The translation is: ${s}`;
      samples.push({ kind: 'wrapped', raw: s, base });
    }

    for (let i = 0; i < 3; i++) {
      const ref = rng.pick(REFUSAL_PHRASES);
      check(isRefusal(ref) === true, 'prompt.refusal-detected', `isRefusal missed: ${JSON.stringify(ref)}`, { ref });
      check(cleanOutput(ref) === '', 'prompt.refusal-suppressed', `cleanOutput did not suppress refusal: ${JSON.stringify(ref)}`, { ref, out: cleanOutput(ref) });
      let wrapped = ref;
      if (rng.bool(0.5)) wrapped = `Translation: ${wrapped}`;
      if (rng.bool(0.5)) wrapped = `"${wrapped}"`;
      if (rng.bool(0.5)) wrapped = `<think>hmm</think> ${wrapped}`;
      samples.push({ kind: 'wrapped-refusal', raw: wrapped, ref });
    }

    for (const sample of samples) {
      const out1 = cleanOutput(sample.raw);
      const out2 = cleanOutput(out1);
      check(typeof out1 === 'string', 'prompt.clean-string', 'cleanOutput must return string', { sample });
      check(
        out1 === out2,
        'prompt.clean-idempotent',
        `cleanOutput is not idempotent: pass1=${JSON.stringify(out1)} vs pass2=${JSON.stringify(out2)}`,
        { kind: sample.kind, raw: sample.raw, pass1: out1, pass2: out2 }
      );
      check(!/<\/?think>/i.test(out1), 'prompt.clean-no-think', `<think> tag leaked: ${JSON.stringify(out1)}`, { raw: sample.raw, out1 });
      if (out1.length > 0) {
        check(!isRefusal(out1), 'prompt.clean-no-refusal-leak', `cleanOutput returned a refusal string: ${JSON.stringify(out1)}`, { raw: sample.raw, out1 });
      }
    }

    const plainBase = rng.pick(CLEAN_TRANSLATIONS);
    const withTerm = `${plainBase}\n\nTerminology: ${pickEntry[0]}=${pickEntry[1]}`;
    check(cleanOutput(withTerm) === plainBase, 'prompt.clean-strip-terminology', `Terminology trailer not stripped: ${JSON.stringify(cleanOutput(withTerm))}`, { withTerm });

    check(cleanOutput(`<think>reasoning ${seed}</think> NONE`) === '', 'prompt.clean-think-none', '<think>NONE</think> was not suppressed to empty string', { seed });
    check(
      cleanOutput(`<think>ok</think> "${plainBase}"`) === plainBase &&
      cleanOutput('Does that make it *better* or **stronger**?') === 'Does that make it better or stronger?',
      'prompt.clean-exact-unwrap',
      'cleanOutput did not exactly strip think/quotes/markdown wrappers',
      { seed, plainBase }
    );
    const salvageInput = `This appears to be a typo. Assuming the intended French, the translation is: ${plainBase}`;
    check(
      cleanOutput(salvageInput) === plainBase,
      'prompt.clean-typo-preamble-salvage',
      `typo-preamble salvage returned ${JSON.stringify(cleanOutput(salvageInput))}, expected ${JSON.stringify(plainBase)}`,
      { seed, plainBase }
    );

    check(parseGlossary('').length === 0 && parseGlossary(null).length === 0, 'prompt.empty-glossary', 'empty glossary failed');
    check(lookupGlossaryExact('', []) === null && glossaryNoteFor('', []) === null, 'prompt.empty-lookup', 'empty lookup failed');
    check(cleanOutput(null) === '' && cleanOutput('') === '' && isRefusal(null) === true, 'prompt.empty-clean', 'empty cleanOutput/isRefusal failed');
  });

  await runPart(violations, () => {
    const fenceLang = rng.pick(['', 'text', 'markdown', 'fr']);
    const inner = rng.bool(0.3) ? rng.pick(REFUSAL_PHRASES) : rng.pick(CLEAN_TRANSLATIONS);
    const fenced = `\`\`\`${fenceLang}\n${inner}\n\`\`\``;
    const out1 = cleanOutput(fenced);
    const out2 = cleanOutput(out1);
    check(out1 === out2, 'prompt.clean-fence-idempotent', `fenced cleanOutput not idempotent`, { fenced, out1, out2 });
    check(!/^```|```$/.test(out1), 'prompt.clean-strip-code-fence', `outer code fence leaked: ${JSON.stringify(out1)}`, { raw: fenced, out1 });
    if (isRefusal(inner)) {
      check(out1 === '', 'prompt.clean-fenced-refusal', `fenced refusal not suppressed: ${JSON.stringify(out1)}`, { raw: fenced, out1 });
    }
  });

  await runPart(violations, () => {
    const sShort = randomUnicodeText(rng, 1, 2).slice(0, rng.int(1, 25));
    const sLong = sShort + ' ' + randomUnicodeText(rng, 6, 18);
    const tokShort = estimateMaxTokens(sShort);
    const tokLong = estimateMaxTokens(sLong);
    const tokHuge = estimateMaxTokens('x'.repeat(rng.int(2000, 10000)));
    for (const [label, tok] of [['short', tokShort], ['long', tokLong], ['huge', tokHuge], ['empty', estimateMaxTokens('')]]) {
      check(Number.isInteger(tok) && tok >= 48 && tok <= 768, 'prompt.token-budget-bounds', `${label} token budget invalid: ${tok}`, { label, tok });
    }
    check(tokShort <= tokLong && tokLong <= tokHuge, 'prompt.token-budget-monotonic', `token budget non-monotonic: ${tokShort}, ${tokLong}, ${tokHuge}`, { tokShort, tokLong, tokHuge });
    check(
      estimateMaxTokens('EXERCICES') <= 60 &&
      estimateMaxTokens('a'.repeat(1200)) >= 550 &&
      estimateMaxTokens('a'.repeat(5000)) === 768,
      'prompt.token-budget-checkpoints',
      'estimateMaxTokens failed scaling checkpoints',
      { seed, short: estimateMaxTokens('EXERCICES'), mid: estimateMaxTokens('a'.repeat(1200)), cap: estimateMaxTokens('a'.repeat(5000)) }
    );

    const NON_LATIN_CODES = ['ru', 'uk', 'el', 'ar', 'he', 'ja', 'zh-CN', 'ko'];
    const LATIN_CODES = ['en', 'fr', 'es', 'de', 'it', 'pt', 'nl', 'pl', 'auto', '', null, undefined];
    for (const c of NON_LATIN_CODES) {
      check(isNonLatinLang(c) === true, 'prompt.isNonLatinLang-true', `isNonLatinLang(${JSON.stringify(c)}) returned false`, { seed, c });
    }
    for (const c of LATIN_CODES) {
      check(isNonLatinLang(c) === false, 'prompt.isNonLatinLang-false', `isNonLatinLang(${JSON.stringify(c)}) returned true`, { seed, c });
    }

    const srcLang = rng.bool(0.2) ? 'auto' : rng.pick(LANGUAGES).code;
    const targetLang = rng.pick(LANGUAGES).code;
    const gNote = `${pickEntry[0]}=${pickEntry[1]}`;

    const sysWithNote = buildSystemPrompt({ sourceLang: srcLang, targetLang, glossaryNote: gNote });
    const sysNoNote = buildSystemPrompt({ sourceLang: srcLang, targetLang, glossaryNote: null });
    check(typeof sysWithNote === 'string' && sysWithNote.includes(gNote), 'prompt.system-includes-glossary', 'system prompt missing glossaryNote', { srcLang, targetLang });
    check(!sysNoNote.includes('Use this terminology:'), 'prompt.system-omits-null-glossary', 'system prompt included terminology without note', { srcLang, targetLang });

    const frEnMsg = buildTranslateGemmaMessages('Faites trois séries complètes de douze répétitions avec le dos droit.', { sourceLang: 'fr', targetLang: 'en', glossaryNote: 'séries=sets' });
    check(
      frEnMsg[0].content[0].source_lang_code === 'fr_FR' && frEnMsg[0].content[0].target_lang_code === 'en',
      'prompt.tg-fr-en-locale',
      `expected fr_FR->en, got ${frEnMsg[0].content[0].source_lang_code}->${frEnMsg[0].content[0].target_lang_code}`,
      { seed, frEnMsg }
    );

    const shortMsg = buildTranslateGemmaMessages(sShort, { sourceLang: srcLang, targetLang, glossaryNote: gNote });
    const longText = 'Faites trois séries complètes de douze répétitions avec le dos droit et lentement.';
    const longMsg = buildTranslateGemmaMessages(longText, { sourceLang: srcLang, targetLang, glossaryNote: gNote });
    for (const msg of [shortMsg, longMsg]) {
      check(Array.isArray(msg) && msg.length === 1 && msg[0].role === 'user', 'prompt.tg-message-shape', 'invalid TranslateGemma message array', { msg });
      const c = msg[0].content?.[0];
      check(c && c.type === 'text' && typeof c.source_lang_code === 'string' && c.source_lang_code !== 'auto' && c.source_lang_code.length > 0, 'prompt.tg-source-code', `bad source_lang_code: ${c?.source_lang_code}`, { srcLang, c });
      check(typeof c.target_lang_code === 'string' && c.target_lang_code.length > 0, 'prompt.tg-target-code', `bad target_lang_code: ${c?.target_lang_code}`, { targetLang, c });
    }
    if (sShort.trim().length < 36) {
      check(!shortMsg[0].content[0].text.includes('\n\nTerminology:'), 'prompt.tg-short-no-terminology', 'short message appended Terminology line', { sShort });
    }
    check(longMsg[0].content[0].text.endsWith(`\n\nTerminology: ${gNote}`), 'prompt.tg-long-has-terminology', 'long prose missing Terminology trailer', { longMsg });
  });

  await runPart(violations, () => {
    const shards = new Map();
    let prevPct = 0;

    for (const badEv of [null, undefined, {}, { status: 'initiate', file: 'x' }, { status: 'progress', total: 0 }]) {
      check(aggregateShardProgress(shards, badEv, prevPct) === null, 'prompt.shard-ignore-nonprogress', 'invalid shard event should return null', { badEv });
    }

    const metaCount = rng.int(1, 2);
    for (let i = 0; i < metaCount; i++) {
      const file = `meta_${i}.json`;
      const total = rng.int(500, 30000);
      const r = aggregateShardProgress(shards, { status: 'progress', file, loaded: total, total }, prevPct);
      check(r !== null && Number.isInteger(r.pct) && r.pct >= 0 && r.pct <= 100, 'prompt.shard-pct-bounds', `pct out of [0,100]: ${r?.pct}`, { r });
      check(r.loaded >= 0 && r.loaded <= r.total && r.total > 0, 'prompt.shard-ratio-bounds', `ratio out of [0,1]: ${r?.loaded}/${r?.total}`, { r });
      prevPct = r.pct;
    }

    const weightCount = rng.int(1, 5);
    const weightShards = [];
    for (let i = 0; i < weightCount; i++) {
      weightShards.push({ file: `model_${i}.onnx_data`, total: rng.int(5_000_000, 400_000_000), loaded: 0 });
    }

    const steps = rng.int(8, 30);
    for (let s = 0; s < steps; s++) {
      const sh = rng.pick(weightShards);
      let prevTotal = 0;
      for (const v of shards.values()) prevTotal += v.total;

      let ev;
      if (rng.bool(0.15) && sh.loaded > 0) {
        ev = { status: 'done', file: sh.file };
        sh.loaded = sh.total;
      } else {
        const inc = Math.max(1, Math.floor(sh.total * rng.float(0.05, 0.35)));
        sh.loaded = rng.bool(0.1) ? sh.total + 1024 : Math.min(sh.total, sh.loaded + inc);
        ev = { status: 'progress', file: sh.file, loaded: sh.loaded, total: sh.total };
      }

      const r = aggregateShardProgress(shards, ev, prevPct);
      if (r !== null) {
        const ratio = r.loaded / r.total;
        check(Number.isInteger(r.pct) && r.pct >= 0 && r.pct <= 100, 'prompt.shard-pct-range', `pct=${r.pct} outside [0,100]`, { seed, s, ev, r });
        check(isFiniteNum(ratio) && ratio >= 0 && ratio <= 1, 'prompt.shard-unit-interval', `loaded/total=${ratio} outside [0,1]`, { seed, s, ev, r });
        const isJumpReset = prevTotal > 0 && r.total >= prevTotal * 4;
        if (!isJumpReset) {
          check(r.pct >= prevPct, 'prompt.shard-monotonic', `progress went backwards: ${r.pct} < ${prevPct}`, { seed, s, prevTotal, r, prevPct });
        }
        prevPct = r.pct;
      }
    }

    for (const sh of weightShards) {
      if (!shards.has(sh.file)) {
        const r0 = aggregateShardProgress(shards, { status: 'progress', file: sh.file, loaded: sh.total, total: sh.total }, prevPct);
        if (r0) prevPct = r0.pct;
      }
      const r = aggregateShardProgress(shards, { status: 'done', file: sh.file }, prevPct);
      if (r) prevPct = r.pct;
    }
    check(prevPct === 100, 'prompt.shard-reaches-100', `expected 100% after all shards done, got ${prevPct}`, { seed, prevPct });

    const resetShards = new Map();
    const tokDone = aggregateShardProgress(resetShards, { status: 'progress', file: 'tokenizer.json', loaded: 30, total: 30 }, 0);
    const bigJoin = aggregateShardProgress(resetShards, { status: 'progress', file: 'model_q4.onnx_data', loaded: rng.int(40, 200), total: 2000 }, tokDone.pct);
    check(
      tokDone.pct === 100 && bigJoin !== null && bigJoin.pct < 20,
      'prompt.shard-huge-join-resets-floor',
      `expected huge shard join after 100% tokenizer to reset floor <20%, got ${bigJoin?.pct}%`,
      { seed, tokDone, bigJoin }
    );
  });

  await runPart(violations, () => {
    const isRtlLang = promptMod?.isRtlLang;
    const isRtlText = promptMod?.isRtlText;
    check(
      typeof isRtlLang === 'function' && typeof isRtlText === 'function',
      'prompt.rtl-exported',
      'prompt.js must export isRtlLang(lang) and isRtlText(text)',
      { seed, hasIsRtlLang: typeof isRtlLang === 'function', hasIsRtlText: typeof isRtlText === 'function' }
    );

    const r = createRng('prompt:p5-rtl', seed);
    const RTL_BASES = ['ar', 'he', 'fa', 'ur', 'yi', 'ps', 'sd'];
    const LOCALE_SUFFIXES = ['', '-SA', '_IL', '-IR', '_PK', '-001', '-Arab', '_EG', '-AF', '-IN'];
    const NON_RTL_CODES = [
      ...LANGUAGES.map((l) => l.code).filter((c) => c !== 'ar' && c !== 'he'),
      'auto', 'en-US', 'fr_FR', 'zh-Hant', 'de-DE',
      'art', 'far', 'urb', 'psi', 'sdk', '', null, undefined,
    ];

    for (const base of RTL_BASES) {
      const suf = r.pick(LOCALE_SUFFIXES);
      const raw = `${base}${suf}`;
      const variant = r.pick([raw.toLowerCase(), raw.toUpperCase(), base[0].toUpperCase() + base.slice(1) + suf]);
      const got = isRtlLang(variant);
      check(got === true, 'prompt.isRtlLang-true', `isRtlLang(${JSON.stringify(variant)}) returned ${JSON.stringify(got)}, expected true`, { seed, variant, got });
    }
    for (let i = 0; i < 8; i++) {
      const code = r.pick(NON_RTL_CODES);
      const got = isRtlLang(code);
      check(got === false, 'prompt.isRtlLang-false', `isRtlLang(${JSON.stringify(code)}) returned ${JSON.stringify(got)}, expected false`, { seed, code, got });
    }

    const RTL_SENTENCES = [
      'مرحبا بكم في اختبار ترجمة المستندات العربية بالكامل.',
      'تتم ترجمة الفقرات بدقة مع الحفاظ على تنسيق الصفحة.',
      'שלום עולם, בדיקת זיהוי טקסט בעברית למסמכים דיגיטליים.',
      'מערכת התרגום שומרת על כיוון הקריאה הנכון בכל פסקה.',
      'این یک متن نمونه به زبان فارسی برای بررسی جهت نوشتار است.',
      'یہ اردو عبارت متن کی سمت کی جانچ کے لیے استعمال ہوتی ہے۔',
    ];
    const LTR_SENTENCES = [
      'Keep your back straight during every repetition of the movement.',
      'Maintenez le dos droit pendant toute la durée de cet exercice.',
      'Привет мир, проверка распознавания направления кириллицы.',
      'Ελληνικά κείμενα για επιβεβαίωση κατεύθυνσης ανάγνωσης.',
      '日本語の翻訳テキストは左から右へ表示されます。',
      '한국어 번역 결과의 방향을 정확하게 판별합니다.',
    ];

    const pureRtl = r.pick(RTL_SENTENCES);
    const mixedRtl = `${r.pick(RTL_SENTENCES)} PDF 2026`;
    const pureLtr = r.pick(LTR_SENTENCES);
    const mixedLtr = `${r.pick(LTR_SENTENCES)} (مرحبا)`;
    const neutral = r.pick(['', '   ', '12345 — 678.90', '!@#$%^&*()', null, undefined]);

    check(isRtlText(pureRtl) === true, 'prompt.isRtlText-pure-rtl', `isRtlText missed pure RTL: ${pureRtl}`, { seed, pureRtl });
    check(isRtlText(mixedRtl) === true, 'prompt.isRtlText-mixed-rtl', `isRtlText missed RTL-dominant mixed text`, { seed, mixedRtl });
    check(isRtlText(pureLtr) === false, 'prompt.isRtlText-pure-ltr', `isRtlText falsely flagged LTR: ${pureLtr}`, { seed, pureLtr });
    check(isRtlText(mixedLtr) === false, 'prompt.isRtlText-mixed-ltr', `isRtlText falsely flagged LTR-dominant text`, { seed, mixedLtr });
    check(isRtlText(neutral) === false, 'prompt.isRtlText-neutral', `isRtlText falsely flagged neutral/empty: ${JSON.stringify(neutral)}`, { seed, neutral });
  });

  await runPart(violations, () => {
    const packTranslationBatches = promptMod?.packTranslationBatches;
    check(
      typeof packTranslationBatches === 'function',
      'prompt.packBatches-exported',
      'prompt.js must export packTranslationBatches(blocks, opts?)',
      { seed }
    );

    const r = createRng('prompt:p5-pack', seed);
    const emptyOut = packTranslationBatches([]);
    check(Array.isArray(emptyOut) && emptyOut.length === 0, 'prompt.pack-empty', 'packTranslationBatches([]) must return []', { seed, emptyOut });

    const n = r.int(3, 22);
    const maxBlocks = r.int(1, 8);
    const maxChars = r.int(100, 850);
    const oversizedIndices = new Set([r.int(0, n - 1)]);
    if (n >= 5 && r.bool(0.6)) oversizedIndices.add(r.int(0, n - 1));

    const blocks = [];
    for (let i = 0; i < n; i++) {
      let text;
      if (oversizedIndices.has(i)) {
        const targetLen = maxChars + r.int(15, 240);
        text = `OVER_${seed}_${i} ` + 'word '.repeat(Math.ceil(targetLen / 5)).slice(0, targetLen);
      } else {
        const len = r.bool(0.6) ? r.int(12, 48) : r.int(55, Math.min(260, Math.max(60, maxChars - 10)));
        text = `BLK_${seed}_${i} ` + 'alpha '.repeat(Math.ceil(len / 6)).slice(0, len);
      }
      blocks.push({ id: i, text: text.trim() });
    }

    const snap = blocks.map((b) => ({ ...b }));
    const batches1 = packTranslationBatches(blocks, { maxBlocks, maxChars });
    const batches2 = packTranslationBatches(blocks, { maxBlocks, maxChars });
    const pCtx = { seed, n, maxBlocks, maxChars, batchCount: batches1?.length };

    check(deepEqual(blocks, snap), 'prompt.pack-no-mutate', 'packTranslationBatches mutated input blocks', pCtx);
    check(deepEqual(batches1, batches2), 'prompt.pack-deterministic', 'packTranslationBatches not deterministic', pCtx);
    check(Array.isArray(batches1), 'prompt.pack-array', 'packTranslationBatches must return array', pCtx);

    const flat = [];
    for (let bi = 0; bi < batches1.length; bi++) {
      const batch = batches1[bi];
      check(Array.isArray(batch) && batch.length >= 1, 'prompt.pack-non-empty-batch', `batch ${bi} is empty or not an array`, { ...pCtx, bi });
      check(batch.length <= maxBlocks, 'prompt.pack-maxBlocks-bound', `batch ${bi} has ${batch.length} blocks > maxBlocks=${maxBlocks}`, { ...pCtx, bi, len: batch.length });
      const totalChars = batch.reduce((s, b) => s + String(b?.text || '').length, 0);
      const hasOversized = batch.some((b) => String(b?.text || '').length > maxChars);
      if (hasOversized) {
        check(batch.length === 1, 'prompt.pack-oversized-isolated', `oversized block (> ${maxChars} chars) was not isolated in its own 1-element batch (len=${batch.length})`, { ...pCtx, bi, len: batch.length, totalChars });
      } else if (batch.length > 1) {
        check(totalChars <= maxChars, 'prompt.pack-maxChars-bound', `multi-block batch ${bi} total chars ${totalChars} > maxChars=${maxChars}`, { ...pCtx, bi, totalChars });
      }
      for (const b of batch) flat.push(b);
    }

    check(flat.length === blocks.length, 'prompt.pack-exact-count', `flattened partition length ${flat.length} != ${blocks.length}`, { ...pCtx, flatLen: flat.length });
    for (let i = 0; i < blocks.length; i++) {
      check(flat[i] === blocks[i], 'prompt.pack-order-preserving', `partition mismatch at flat index ${i}`, { ...pCtx, i, gotId: flat[i]?.id });
    }

    const shortBlocks = Array.from({ length: 6 }, (_, i) => ({ id: i, text: `Short sentence ${i} ok.` }));
    const packedShort = packTranslationBatches(shortBlocks, { maxBlocks: 3, maxChars: 500 });
    check(packedShort.length <= 2 && packedShort.flat().length === 6, 'prompt.pack-actually-packs', `expected <=2 batches for 6 short blocks (maxBlocks=3, maxChars=500), got ${packedShort.length}`, { seed, gotBatches: packedShort.length });

    const defBlocks = Array.from({ length: 12 }, (_, i) => ({ id: i, text: `Default packing block number ${i}.` }));
    const packedDef = packTranslationBatches(defBlocks);
    check(
      packedDef.length >= 2 && packedDef.length <= 3 && packedDef.every((b) => b.length <= 6) && packedDef.flat().length === 12,
      'prompt.pack-defaults',
      `default packTranslationBatches(12 short blocks) produced ${packedDef.length} batches`,
      { seed, lens: packedDef.map((b) => b.length) }
    );

    for (const badOpts of [{ maxBlocks: 0, maxChars: 0 }, { maxBlocks: -3, maxChars: -50 }]) {
      const clamped = packTranslationBatches(shortBlocks.slice(0, 3), badOpts);
      check(
        clamped.length === 3 && clamped.every((b) => b.length === 1) && clamped.flat().length === 3,
        'prompt.pack-clamp-bounds',
        `packTranslationBatches with ${JSON.stringify(badOpts)} failed to clamp >= 1`,
        { seed, badOpts, len: clamped.length }
      );
    }
  });

  await runPart(violations, () => {
    const buildBatchPrompt = promptMod?.buildBatchPrompt;
    check(
      typeof buildBatchPrompt === 'function',
      'prompt.buildBatchPrompt-exported',
      'prompt.js must export buildBatchPrompt(blocks, opts?)',
      { seed }
    );

    const r = createRng('prompt:p5-batch-prompt', seed);
    const n = r.int(1, 7);
    const blocks = Array.from({ length: n }, (_, i) => ({
      id: i,
      text: `SEG_${seed}_${i} ${makeSentence(r, r.int(3, 6))}`,
    }));
    const srcLang = r.bool(0.25) ? 'auto' : r.pick(LANGUAGES).code;
    const dstLang = r.pick(LANGUAGES).code;
    const useGlossary = r.bool(0.65);
    const gNote = useGlossary ? `${pickEntry[0]}=${pickEntry[1]}` : null;
    const useCtx = r.bool(0.65);
    const pageContext = useCtx ? `PAGECTX_${seed} Chapter overview context` : null;

    const opts = { sourceLang: srcLang, targetLang: dstLang, glossaryNote: gNote, pageContext };
    const p1 = buildBatchPrompt(blocks, opts);
    const p2 = buildBatchPrompt(blocks, opts);
    const bCtx = { seed, n, srcLang, dstLang, useGlossary, useCtx };

    check(deepEqual(p1, p2), 'prompt.batchPrompt-deterministic', 'buildBatchPrompt not deterministic', bCtx);
    check(
      p1 && typeof p1.system === 'string' && p1.system.trim().length > 0 && typeof p1.user === 'string' && p1.user.trim().length > 0,
      'prompt.batchPrompt-shape',
      'buildBatchPrompt must return { system, user } non-empty strings',
      bCtx
    );

    const positions = [];
    for (let i = 1; i <= n; i++) {
      const marker = `<<<${i}>>>`;
      const pos = p1.user.indexOf(marker);
      check(pos >= 0, 'prompt.batchPrompt-has-marker', `user prompt missing marker ${marker}`, { ...bCtx, marker });
      if (positions.length > 0) {
        check(pos > positions.at(-1), 'prompt.batchPrompt-marker-order', `marker ${marker} out of order`, { ...bCtx, marker, pos, prev: positions.at(-1) });
      }
      positions.push(pos);
    }
    check(!p1.user.includes('<<<0>>>') && !p1.user.includes(`<<<${n + 1}>>>`), 'prompt.batchPrompt-no-extra-markers', 'user prompt contained out-of-range markers', bCtx);

    for (let i = 0; i < n; i++) {
      const segStart = positions[i] + `<<<${i + 1}>>>`.length;
      const segEnd = i + 1 < n ? positions[i + 1] : p1.user.length;
      const slice = p1.user.slice(segStart, segEnd);
      check(
        slice.includes(`SEG_${seed}_${i}`),
        'prompt.batchPrompt-block-in-slot',
        `block ${i} text missing from slot <<<${i + 1}>>>`,
        { ...bCtx, i, slice: slice.slice(0, 80) }
      );
      if (useCtx) {
        check(
          !slice.includes(`PAGECTX_${seed}`),
          'prompt.batchPrompt-context-not-numbered',
          `pageContext leaked inside numbered block slot <<<${i + 1}>>>`,
          { ...bCtx, i }
        );
      }
    }

    const combined = `${p1.system}\n${p1.user}`;
    if (useGlossary) {
      check(combined.includes(gNote), 'prompt.batchPrompt-glossary', 'glossaryNote missing from batch prompt', bCtx);
    }
    if (useCtx) {
      check(combined.includes(`PAGECTX_${seed}`), 'prompt.batchPrompt-pageContext', 'pageContext missing from batch prompt', bCtx);
    } else {
      check(!p1.system.includes('undefined') && !p1.user.includes('undefined'), 'prompt.batchPrompt-no-undefined', 'literal "undefined" leaked into batch prompt', bCtx);
    }
  });

  await runPart(violations, () => {
    const parseBatchOutput = promptMod?.parseBatchOutput;
    check(
      typeof parseBatchOutput === 'function',
      'prompt.parseBatchOutput-exported',
      'prompt.js must export parseBatchOutput(raw, expectedCount)',
      { seed }
    );

    const r = createRng('prompt:p5-batch-parse', seed);

    check(deepEqual(parseBatchOutput('<<<1>>> Hello', 0), []), 'prompt.batchParse-zero-expected', 'expectedCount=0 must return []', { seed });
    check(deepEqual(parseBatchOutput('<<<1>>> Hello', -r.int(1, 5)), []), 'prompt.batchParse-neg-expected', 'negative expectedCount must return []', { seed });

    const nFull = r.int(2, 8);
    const fullExpected = [];
    const fullParts = [];
    const literalSlot = r.int(0, nFull - 1);
    for (let i = 0; i < nFull; i++) {
      let base = `${r.pick(CLEAN_TRANSLATIONS)} [S${seed}-${i}]`;
      if (i === literalSlot) {
        base = `Check value <<< threshold and <<<tag>>> here [S${seed}-${i}].`;
      }
      fullExpected.push(base);
      let seg = base;
      if (i !== literalSlot && r.bool(0.3)) seg = `**${seg}**`;
      if (i !== literalSlot && r.bool(0.25)) seg = `"${seg}"`;
      fullParts.push(`<<<${i + 1}>>>\n${seg}`);
    }
    let rawFull = fullParts.join('\n');
    if (r.bool(0.45)) rawFull = `Here are the translations:\n${rawFull}`;
    if (r.bool(0.65)) {
      const fenceLang = r.pick(['', 'text', 'markdown']);
      rawFull = `\`\`\`${fenceLang}\n${rawFull}\n\`\`\``;
    }
    if (r.bool(0.7)) {
      const tag = r.pick(['think', 'thought', 'reasoning']);
      const decoy = r.bool(0.5) ? ' considering <<<1>>> and <<<2>>> first ' : ' checking glossary ';
      rawFull = `<${tag}>step ${seed}${decoy}</${tag}>\n${rawFull}`;
    }

    const parsedFull1 = parseBatchOutput(rawFull, nFull);
    const parsedFull2 = parseBatchOutput(rawFull, nFull);
    check(deepEqual(parsedFull1, parsedFull2), 'prompt.batchParse-deterministic', 'parseBatchOutput not deterministic', { seed, nFull });
    check(
      Array.isArray(parsedFull1) && parsedFull1.length === nFull,
      'prompt.batchParse-full-length',
      `expected length-${nFull} array on valid batch, got ${JSON.stringify(parsedFull1)}`,
      { seed, nFull, rawFull: rawFull.slice(0, 160) }
    );
    for (let i = 0; i < nFull; i++) {
      check(
        parsedFull1[i] === fullExpected[i],
        'prompt.batchParse-full-exact',
        `slot ${i + 1} mismatch: expected ${JSON.stringify(fullExpected[i])}, got ${JSON.stringify(parsedFull1[i])}`,
        { seed, i, literalSlot, expected: fullExpected[i], got: parsedFull1[i] }
      );
    }

    const unclosedTag = r.pick(['think', 'thought', 'reasoning']);
    const unclosedValid = `<<<1>>> First valid line ${seed}.\n<<<2>>> Second valid line ${seed}.<${unclosedTag}>truncated reasoning <<<3>>>`;
    const parsedUnclosed = parseBatchOutput(unclosedValid, 2);
    check(
      deepEqual(parsedUnclosed, [`First valid line ${seed}.`, `Second valid line ${seed}.`]),
      'prompt.batchParse-unclosed-think',
      `unclosed <${unclosedTag}> corrupted valid slots: ${JSON.stringify(parsedUnclosed)}`,
      { seed, unclosedTag, parsedUnclosed }
    );
    check(
      parseBatchOutput(`<${unclosedTag}>cut off before markers <<<1>>> hello`, 1) === null,
      'prompt.batchParse-only-unclosed-think',
      'unclosed reasoning-only output must return null',
      { seed, unclosedTag }
    );

    const nMiss = r.int(3, 8);
    const allIds = Array.from({ length: nMiss }, (_, i) => i + 1);
    const dropCount = r.int(1, nMiss - 2);
    const droppedSet = new Set(r.shuffle(allIds).slice(0, dropCount));
    const missSegs = [];
    const missExpected = [];
    for (let id = 1; id <= nMiss; id++) {
      if (droppedSet.has(id)) {
        missExpected.push(null);
      } else {
        const txt = `Kept slot ${id} seed ${seed}.`;
        missExpected.push(txt);
        missSegs.push(`<<<${id}>>>\n${txt}`);
      }
    }
    const parsedMiss = parseBatchOutput(missSegs.join('\n'), nMiss);
    check(
      Array.isArray(parsedMiss) && parsedMiss.length === nMiss,
      'prompt.batchParse-missing-length',
      `missing-slot batch returned wrong shape: ${JSON.stringify(parsedMiss)}`,
      { seed, nMiss, dropped: [...droppedSet] }
    );
    for (let i = 0; i < nMiss; i++) {
      check(
        parsedMiss[i] === missExpected[i],
        'prompt.batchParse-zero-block-shift',
        `silent block shift at slot ${i + 1}: expected ${JSON.stringify(missExpected[i])}, got ${JSON.stringify(parsedMiss[i])}`,
        { seed, nMiss, dropped: [...droppedSet], i, parsedMiss }
      );
    }

    const nRef = r.int(3, 7);
    const refOrder = r.shuffle(Array.from({ length: nRef }, (_, i) => i));
    const emptyIdx = refOrder[0];
    const refusalIdx = refOrder[1];
    const refSegs = [];
    const refExpected = [];
    const nonEmptyRefusals = REFUSAL_PHRASES.filter((s) => s.trim().length > 0);
    for (let i = 0; i < nRef; i++) {
      if (i === emptyIdx) {
        refSegs.push(`<<<${i + 1}>>>\n   `);
        refExpected.push(null);
      } else if (i === refusalIdx) {
        refSegs.push(`<<<${i + 1}>>>\n${r.pick(nonEmptyRefusals)}`);
        refExpected.push(null);
      } else {
        const txt = `Valid refusal-test slot ${i + 1} seed ${seed}.`;
        refSegs.push(`<<<${i + 1}>>>\n${txt}`);
        refExpected.push(txt);
      }
    }
    const parsedRef = parseBatchOutput(refSegs.join('\n'), nRef);
    check(
      deepEqual(parsedRef, refExpected),
      'prompt.batchParse-empty-and-refusal-null',
      `empty/refusal slots not nulled in-place: expected ${JSON.stringify(refExpected)}, got ${JSON.stringify(parsedRef)}`,
      { seed, nRef, emptyIdx, refusalIdx, parsedRef }
    );

    const nDup = r.int(2, 6);
    const dupId = r.int(1, nDup);
    const dupParts = [];
    for (let id = 1; id <= nDup; id++) {
      dupParts.push(`<<<${id}>>> Line ${id} alpha.`);
      if (id === dupId) dupParts.push(`<<<${id}>>> Duplicate line ${id} beta.`);
    }
    check(
      parseBatchOutput(dupParts.join('\n'), nDup) === null,
      'prompt.batchParse-reject-duplicate',
      `duplicate ID <<<${dupId}>>> was not rejected with null`,
      { seed, nDup, dupId }
    );

    const nOuo = r.int(2, 6);
    const swapPos = r.int(0, nOuo - 2);
    const ouoIds = Array.from({ length: nOuo }, (_, i) => i + 1);
    [ouoIds[swapPos], ouoIds[swapPos + 1]] = [ouoIds[swapPos + 1], ouoIds[swapPos]];
    const ouoRaw = ouoIds.map((id) => `<<<${id}>>> Text for ${id}.`).join('\n');
    check(
      parseBatchOutput(ouoRaw, nOuo) === null,
      'prompt.batchParse-reject-out-of-order',
      `out-of-order IDs ${JSON.stringify(ouoIds)} were not rejected with null`,
      { seed, nOuo, ouoIds }
    );

    const nOor = r.int(2, 5);
    const zeroRaw = `<<<0>>> Zero slot.\n<<<1>>> Valid one.`;
    const highId = nOor + r.int(1, 4);
    const highRaw = `<<<1>>> Valid one.\n<<<${highId}>>> Out of range.`;
    check(
      parseBatchOutput(zeroRaw, nOor) === null,
      'prompt.batchParse-reject-id-zero',
      'out-of-range ID <<<0>>> was not rejected with null',
      { seed, nOor }
    );
    check(
      parseBatchOutput(highRaw, nOor) === null,
      'prompt.batchParse-reject-id-high',
      `out-of-range ID <<<${highId}>>> (> ${nOor}) was not rejected with null`,
      { seed, nOor, highId }
    );

    for (const badRaw of ['Plain untagged translation without markers.', '', '   ', null, undefined, '<think>only thoughts</think>']) {
      check(
        parseBatchOutput(badRaw, 2) === null,
        'prompt.batchParse-reject-zero-markers',
        `zero-marker input ${JSON.stringify(badRaw)} did not return null`,
        { seed, badRaw }
      );
    }
  });

  await runPart(violations, () => {
    const extractGlossaryCandidates = promptMod?.extractGlossaryCandidates;
    check(
      typeof extractGlossaryCandidates === 'function',
      'prompt.extractGlossaryCandidates-exported',
      'prompt.js must export extractGlossaryCandidates(blocksOrPages, opts?)',
      { seed }
    );

    const r = createRng('prompt:p7-glossary-miner', seed);

    for (const badInput of [
      null,
      undefined,
      [],
      new Map(),
      new Set(),
      {},
      [null, undefined, {}, { text: '' }, { text: '   ' }, { text: 42 }],
      [{ blocks: null }, { blocks: [null, undefined, { text: '' }] }],
    ]) {
      const res = extractGlossaryCandidates(badInput);
      check(
        Array.isArray(res) && res.length === 0,
        'prompt.miner-empty-malformed-safe',
        `extractGlossaryCandidates did not return [] for empty/malformed input`,
        { seed, got: res }
      );
    }

    const DOMAIN_POOL = [
      ['Position basse', 'position basse'],
      ['Échauffement', 'echauffement'],
      ['Avant-bras', 'avant-bras'],
      ['Gainage lombaire', 'gainage lombaire'],
      ['Répétitions lentes', 'repetitions lentes'],
      ['Série complète', 'serie complete'],
      ['Amplitude maximale', 'amplitude maximale'],
      ['Tractions pronation', 'tractions pronation'],
      ['Pompes inclinées', 'pompes inclinees'],
      ['Développé couché', 'developpe couche'],
    ];
    const STOPWORD_POOL = [
      'the', 'and', 'for', 'with', 'from', 'that', 'this',
      'les', 'des', 'pour', 'avec', 'dans', 'une', 'sur',
      'der', 'die', 'das', 'und', 'mit', 'von', 'für',
      'los', 'las', 'para', 'con', 'por', 'una',
      'che', 'per', 'della', 'del',
    ];
    const NOISE_POOL = ['1234', '42.5%', '---', '•••', '1 / 12', '!!! ???', '98,76', '==='];
    const OVERSIZED_POOL = [
      'Superlongueexpressiontechniqueininterrompuedepassantcinquante',
      'une petite phrase de sept mots simples',
      'Pour proteger le bas du dos, gardez toujours le ventre gaine pendant toute la montee et respirez calmement.',
    ];

    const shuffledDomain = r.shuffle(DOMAIN_POOL);
    const existingPairs = shuffledDomain.slice(0, 2);
    const activeLabels = shuffledDomain.slice(2, 5);
    const activeHeadings = shuffledDomain.slice(5, 7);
    const activeTerms = shuffledDomain.slice(7, 9);

    const existingGlossaryRaw = [
      `${existingPairs[0][0]} = Existing Target One`,
      `${existingPairs[1][1].toUpperCase()} = Existing Target Two`,
    ].join('\n');
    const existingGlossary = parseGlossary(existingGlossaryRaw);
    const existingKeys = new Set(existingGlossary.map((e) => e.key));

    const numPages = r.int(3, 6);
    const pageBuckets = Array.from({ length: numPages }, (_, idx) => ({ page: idx + 1, blocks: [] }));
    let nextBlockId = 0;
    const pushBlock = (pageIdx, blk) => {
      pageBuckets[pageIdx].blocks.push({ id: nextBlockId++, ...blk });
    };

    const pickVariant = ([accented, unaccented], idx) => {
      const modes = [accented.toUpperCase(), accented, unaccented.toLowerCase(), unaccented.toUpperCase()];
      return modes[idx % modes.length];
    };

    for (const pair of existingPairs) {
      for (let k = 0; k < 4; k++) {
        pushBlock(k % numPages, { kind: 'label', text: pickVariant(pair, k), size: 12, bold: true });
      }
    }

    const expectedActiveCounts = new Map();
    for (const pair of activeLabels) {
      const cnt = r.int(3, 4);
      expectedActiveCounts.set(normText(pair[0]), cnt);
      for (let k = 0; k < cnt; k++) {
        pushBlock((k + r.int(0, numPages - 1)) % numPages, {
          kind: 'label',
          text: pickVariant(pair, k),
          size: 12,
          bold: true,
        });
      }
    }

    for (const pair of activeHeadings) {
      const cnt = r.int(2, 3);
      expectedActiveCounts.set(normText(pair[0]), cnt);
      for (let k = 0; k < cnt; k++) {
        pushBlock((k + 1) % numPages, {
          kind: 'prose',
          text: pickVariant(pair, k % 2),
          size: 16,
          bold: true,
        });
      }
    }

    for (const pair of activeTerms) {
      const cnt = r.int(3, 4);
      expectedActiveCounts.set(normText(pair[0]), cnt);
      for (let k = 0; k < cnt; k++) {
        pushBlock(k % numPages, {
          kind: 'prose',
          text: k % 2 === 0 ? pair[0] : pair[1],
          size: 10.5,
          bold: false,
        });
      }
    }

    for (let k = 0; k < 3; k++) {
      pushBlock(k % numPages, { kind: 'label', text: 'ZETA REPERE', size: 12, bold: true });
      pushBlock(k % numPages, { kind: 'label', text: 'ALPHA REPERE', size: 12, bold: true });
    }
    expectedActiveCounts.set(normText('ZETA REPERE'), 3);
    expectedActiveCounts.set(normText('ALPHA REPERE'), 3);

    pushBlock(0, { kind: 'label', text: 'ETIQUETTE UNIQUE', size: 12, bold: true });

    pushBlock(1 % numPages, { kind: 'prose', text: 'remarque isolee', size: 10.5, bold: false });
    const singletonProseKey = normText('remarque isolee');

    const preserveSentinels = [
      { kind: 'label', text: 'Formule Tensorielle', preserve: true, preserveReason: 'math', size: 12, bold: true },
      { kind: 'prose', text: 'matrice inverse', preserve: true, preserveReason: 'math', size: 11, bold: false },
      { kind: 'prose', text: 'const step = 1', preserve: true, preserveReason: 'code', size: 10, bold: false },
    ];
    const hiddenSentinels = [
      { kind: 'label', text: 'Repere Masque', hidden: true, size: 12, bold: true },
      { kind: 'prose', text: 'note cachee', hidden: true, size: 10.5, bold: false },
    ];
    for (let k = 0; k < 5; k++) {
      for (const ps of preserveSentinels) pushBlock(k % numPages, { ...ps });
      for (const hs of hiddenSentinels) pushBlock(k % numPages, { ...hs });
    }
    const preserveOnlyKeys = new Set(preserveSentinels.map((s) => normText(s.text)));
    const hiddenOnlyKeys = new Set(hiddenSentinels.map((s) => normText(s.text)));

    const pickedStopwords = r.shuffle(STOPWORD_POOL).slice(0, 8);
    const stopwordKeys = new Set(STOPWORD_POOL.map((w) => normText(w)));
    for (let k = 0; k < 5; k++) {
      for (const sw of pickedStopwords) {
        pushBlock(k % numPages, { kind: k % 2 === 0 ? 'prose' : 'label', text: sw, size: 10.5, bold: false });
      }
      for (const ns of NOISE_POOL) {
        pushBlock(k % numPages, { kind: k % 2 === 0 ? 'label' : 'prose', text: ns, size: 11, bold: false });
      }
      for (const ov of OVERSIZED_POOL) {
        pushBlock(k % numPages, { kind: 'prose', text: ov, size: 10.5, bold: false });
      }
    }
    const oversizedFullKeys = new Set(OVERSIZED_POOL.map((s) => normText(s)));

    const pagesArr = pageBuckets.map((pg) => ({ page: pg.page, blocks: r.shuffle(pg.blocks) }));
    const pagesMap = new Map(pagesArr.map((pg) => [pg.page, pg]));
    const pagesSet = new Set(pagesArr);
    const flatBlocks = pagesArr.flatMap((pg) => pg.blocks);

    const pagesSnap = structuredClone(pagesArr);
    const flatSnap = structuredClone(flatBlocks);
    const glossSnap = structuredClone(existingGlossary);

    const baseOpts = {
      existingGlossary,
      maxCandidates: 25,
      minCount: 2,
      minLabelCount: 1,
      sourceLang: r.pick(['auto', 'fr', 'en']),
    };

    const out1 = extractGlossaryCandidates(pagesArr, baseOpts);
    const out2 = extractGlossaryCandidates(pagesArr, baseOpts);
    const outMap = extractGlossaryCandidates(pagesMap, baseOpts);
    const outSet = extractGlossaryCandidates(pagesSet, baseOpts);
    const outFlat = extractGlossaryCandidates(flatBlocks, baseOpts);

    const mCtx = { seed, numPages, outLen: out1?.length, flatLen: outFlat?.length };

    check(deepEqual(pagesArr, pagesSnap), 'prompt.miner-no-mutate-pages', 'extractGlossaryCandidates mutated input pages array', mCtx);
    check(deepEqual(flatBlocks, flatSnap), 'prompt.miner-no-mutate-blocks', 'extractGlossaryCandidates mutated input flat blocks array', mCtx);
    check(deepEqual(existingGlossary, glossSnap), 'prompt.miner-no-mutate-glossary', 'extractGlossaryCandidates mutated existingGlossary array', mCtx);
    check(deepEqual(out1, out2), 'prompt.miner-deterministic', 'extractGlossaryCandidates not deterministic across identical calls', mCtx);
    check(deepEqual(outMap, out1), 'prompt.miner-map-equiv', 'Map<pageNum, {blocks}> output diverged from pages array output', mCtx);
    check(deepEqual(outSet, out1), 'prompt.miner-iterable-equiv', 'Set<{blocks}> iterable output diverged from pages array output', mCtx);

    const validateCandidates = (list, cap, label) => {
      check(Array.isArray(list), 'prompt.miner-returns-array', `${label}: did not return array`, { ...mCtx, label });
      check(list.length <= cap, 'prompt.miner-maxCandidates-bound', `${label}: length ${list.length} > maxCandidates ${cap}`, { ...mCtx, label, len: list.length, cap });

      const seenNorm = new Set();
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        check(
          c && typeof c === 'object' &&
          typeof c.term === 'string' && c.term.length > 0 && c.term === c.term.trim(),
          'prompt.miner-valid-term',
          `${label}: invalid candidate term at index ${i}: ${JSON.stringify(c)}`,
          { ...mCtx, label, i, c }
        );
        check(
          Number.isInteger(c.count) && c.count >= 1,
          'prompt.miner-valid-count',
          `${label}: invalid count at index ${i}: ${c.count}`,
          { ...mCtx, label, i, c }
        );
        check(
          c.kind === 'label' || c.kind === 'heading' || c.kind === 'term',
          'prompt.miner-valid-kind',
          `${label}: invalid kind "${c.kind}" at index ${i}`,
          { ...mCtx, label, i, c }
        );
        check(
          isFiniteNum(c.score) && c.score > 0,
          'prompt.miner-valid-score',
          `${label}: invalid score ${c.score} at index ${i}`,
          { ...mCtx, label, i, c }
        );

        const words = c.term.split(/\s+/).filter(Boolean);
        check(c.term.length <= 48, 'prompt.miner-max-chars-48', `${label}: oversized term (${c.term.length} chars): ${c.term}`, { ...mCtx, label, term: c.term });
        check(words.length <= 5, 'prompt.miner-max-words-5', `${label}: oversized term (${words.length} words): ${c.term}`, { ...mCtx, label, term: c.term });
        check(/\p{L}/u.test(c.term) && !isNoiseText(c.term), 'prompt.miner-no-noise', `${label}: noise/non-letter term emitted: ${JSON.stringify(c.term)}`, { ...mCtx, label, term: c.term });

        const nk = normText(c.term);
        check(nk.length > 0 && !seenNorm.has(nk), 'prompt.miner-nfd-dedup', `${label}: duplicate NFD key "${nk}" for "${c.term}"`, { ...mCtx, label, nk, term: c.term });
        seenNorm.add(nk);

        check(!existingKeys.has(nk), 'prompt.miner-excludes-existing-glossary', `${label}: emitted existing glossary term "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!preserveOnlyKeys.has(nk), 'prompt.miner-skips-preserve', `${label}: emitted preserve:true term "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!hiddenOnlyKeys.has(nk), 'prompt.miner-skips-hidden', `${label}: emitted hidden:true term "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!stopwordKeys.has(nk), 'prompt.miner-skips-stopwords', `${label}: emitted stopword "${c.term}"`, { ...mCtx, label, term: c.term });
        check(!oversizedFullKeys.has(nk), 'prompt.miner-skips-oversized', `${label}: emitted oversized prose "${c.term}"`, { ...mCtx, label, term: c.term });
        check(nk !== singletonProseKey, 'prompt.miner-respects-minCount', `${label}: emitted count-1 prose block "${c.term}" with minCount=2`, { ...mCtx, label, term: c.term });

        if (i > 0) {
          const prev = list[i - 1];
          const ordered = prev.score > c.score || (prev.score === c.score && prev.term < c.term);
          check(
            ordered,
            'prompt.miner-sort-order',
            `${label}: invalid sort order at [${i - 1},${i}]: (${prev.score}, ${JSON.stringify(prev.term)}) before (${c.score}, ${JSON.stringify(c.term)})`,
            { ...mCtx, label, i, prev, cur: c }
          );
        }
      }
      return seenNorm;
    };

    const pagesNormSet = validateCandidates(out1, 25, 'pagesArr');
    const flatNormSet = validateCandidates(outFlat, 25, 'flatBlocks');

    const byKeyPages = new Map(out1.map((c) => [normText(c.term), c]));
    for (const [expKey, expCount] of expectedActiveCounts) {
      check(
        pagesNormSet.has(expKey) && flatNormSet.has(expKey),
        'prompt.miner-recalls-recurring',
        `expected recurring term "${expKey}" missing from candidates`,
        { ...mCtx, expKey, gotKeys: [...pagesNormSet] }
      );
      const got = byKeyPages.get(expKey);
      if (got) {
        check(
          got.count >= expCount,
          'prompt.miner-merges-nfd-counts',
          `term "${expKey}" count=${got.count} < expected merged count ${expCount}`,
          { ...mCtx, expKey, gotCount: got.count, expCount }
        );
      }
    }

    const singleLabelKey = normText('ETIQUETTE UNIQUE');
    check(
      pagesNormSet.has(singleLabelKey),
      'prompt.miner-minLabelCount-1-includes',
      'single-occurrence label excluded despite minLabelCount=1',
      mCtx
    );
    const stricterOut = extractGlossaryCandidates(pagesArr, { ...baseOpts, minLabelCount: 2 });
    const stricterKeys = new Set(stricterOut.map((c) => normText(c.term)));
    check(
      !stricterKeys.has(singleLabelKey),
      'prompt.miner-minLabelCount-2-excludes',
      'single-occurrence label emitted despite minLabelCount=2',
      { ...mCtx, stricterOut }
    );

    const maxCand = r.int(2, 6);
    const capped = extractGlossaryCandidates(pagesArr, { ...baseOpts, maxCandidates: maxCand });
    validateCandidates(capped, maxCand, 'capped');
    check(
      capped.length === Math.min(maxCand, out1.length) && deepEqual(capped, out1.slice(0, maxCand)),
      'prompt.miner-maxCandidates-slice',
      `maxCandidates=${maxCand} output did not equal top-${maxCand} slice`,
      { ...mCtx, maxCand, cappedLen: capped.length }
    );

    const defaultOut = extractGlossaryCandidates(pagesArr);
    check(
      Array.isArray(defaultOut) && defaultOut.length > 0 && defaultOut.length <= 20,
      'prompt.miner-default-opts',
      `default extractGlossaryCandidates(pagesArr) returned invalid length ${defaultOut?.length}`,
      { ...mCtx, defaultLen: defaultOut?.length }
    );
  });

  await runPart(violations, async () => {
    const extractGlossaryCandidates = promptMod?.extractGlossaryCandidates;
    check(
      typeof extractGlossaryCandidates === 'function',
      'prompt.p8-glossary-clean-exported',
      'prompt.js must export extractGlossaryCandidates',
      { seed }
    );

    const r = createRng('prompt:p8-glossary-clean', seed);
    const AT_NOISE_POOL = ['@mphora', '@dition', 'edit@ion', 'scan@pdf', '@lpha', 'm@thode'];
    const MIXED_TYPO_POOL = [
      '8O EXERCICES', '8O MOVEMENTS', 'PR0GRAMME', 'S3RIES LENTES',
      'N1VEAU FORT', 'M0UVEMENT CLE', '3XERCICE RAPIDE', 'F0RCE PURE',
    ];
    const QUIZ_FRAG_POOL = [
      'a) très dur ?', 'b) moyen ?', 'c) facile ?', 'd) assez simple',
      'e) impossible ?', 'A) trop lent ?', 'C) bien maitrise',
    ];
    const CLEAN_VALID_POOL = [
      'VARIANTE 1', 'NIVEAU 2', 'POSITION BASSE', 'POSITION HAUTE',
      'PHASE 3', 'CHAPITRE 2', 'SERIE 4', 'ETAPE 1',
    ];

    const pickedAt = r.shuffle(AT_NOISE_POOL).slice(0, 3);
    const pickedMixed = r.shuffle(MIXED_TYPO_POOL).slice(0, 3);
    const pickedQuiz = r.shuffle(QUIZ_FRAG_POOL).slice(0, 3);
    const pickedValid = r.shuffle(CLEAN_VALID_POOL).slice(0, 4);
    if (!pickedAt.includes('@mphora')) pickedAt[0] = '@mphora';
    if (!pickedMixed.includes('8O EXERCICES')) pickedMixed[0] = '8O EXERCICES';
    if (!pickedQuiz.includes('a) très dur ?')) pickedQuiz[0] = 'a) très dur ?';
    if (!pickedValid.includes('VARIANTE 1')) pickedValid[0] = 'VARIANTE 1';
    if (!pickedValid.includes('NIVEAU 2')) pickedValid[1] = 'NIVEAU 2';

    const numPages = r.int(3, 5);
    const pages = Array.from({ length: numPages }, (_, idx) => ({ page: idx + 1, blocks: [] }));
    let blkId = 0;
    const addBlk = (pIdx, text, kind, size = 11) => {
      pages[pIdx].blocks.push({ id: blkId++, text, kind, size, bold: kind === 'label' });
    };

    for (const term of pickedAt) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk(k % numPages, term, k === 0 ? 'label' : 'prose', 12);
    }
    for (const term of pickedMixed) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk((k + 1) % numPages, term, k % 2 === 0 ? 'label' : 'prose', 12);
    }
    for (const term of pickedQuiz) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk((k + 2) % numPages, term, 'prose', 11);
    }

    for (const term of pickedValid) {
      const cnt = r.int(2, 4);
      for (let k = 0; k < cnt; k++) addBlk((k + r.int(0, numPages - 1)) % numPages, term, k === 0 ? 'label' : 'prose', 12);
    }

    const shuffledPages = pages.map((pg) => ({ page: pg.page, blocks: r.shuffle(pg.blocks) }));
    const snap = structuredClone(shuffledPages);

    const atKeys = new Set(pickedAt.map((s) => normText(s)));
    const mixedKeys = new Set(pickedMixed.map((s) => normText(s)));
    const quizKeys = new Set(pickedQuiz.map((s) => normText(s)));
    const validKeys = new Set(pickedValid.map((s) => normText(s)));

    const configs = [
      { name: 'default', opts: undefined },
      { name: 'minLabel1', opts: { maxCandidates: 25, minCount: 2, minLabelCount: 1 } },
      { name: 'minLabel2', opts: { maxCandidates: 25, minCount: 2, minLabelCount: 2 } },
    ];
    const outputs = configs.map((cfg) => {
      const out = cfg.opts ? extractGlossaryCandidates(shuffledPages, cfg.opts) : extractGlossaryCandidates(shuffledPages);
      const out2 = cfg.opts ? extractGlossaryCandidates(shuffledPages, cfg.opts) : extractGlossaryCandidates(shuffledPages);
      check(deepEqual(out, out2), 'prompt.p8-glossary-deterministic', `non-deterministic output for ${cfg.name}`, { seed, cfg: cfg.name });
      return { name: cfg.name, out };
    });
    check(deepEqual(shuffledPages, snap), 'prompt.p8-glossary-no-mutate', 'extractGlossaryCandidates mutated input pages', { seed });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        for (const c of out) {
          const nk = normText(c.term);
          check(!c.term.includes('@') && !atKeys.has(nk), 'prompt.p8-glossary-excludes-at-noise', `${name} leaked "@" OCR noise term "${c.term}"`, { seed, cfg: name, term: c.term });
        }
      }
    });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        for (const c of out) {
          const nk = normText(c.term);
          check(!mixedKeys.has(nk), 'prompt.p8-glossary-excludes-mixed-digit-letter', `${name} leaked mixed digit-letter OCR typo "${c.term}"`, { seed, cfg: name, term: c.term });
        }
      }
    });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        for (const c of out) {
          const nk = normText(c.term);
          check(!/^[a-e]\)\s/i.test(c.term) && !quizKeys.has(nk), 'prompt.p8-glossary-excludes-quiz-fragment', `${name} leaked quiz fragment "${c.term}"`, { seed, cfg: name, term: c.term });
        }
      }
    });

    await runPart(violations, () => {
      for (const { name, out } of outputs) {
        const emittedKeys = new Set(out.map((c) => normText(c.term)));
        for (const vk of validKeys) {
          check(
            emittedKeys.has(vk),
            'prompt.p8-glossary-keeps-valid-numbered-terms',
            `${name} dropped valid recurring term "${vk}" while filtering OCR noise`,
            { seed, cfg: name, vk, got: out.map((c) => c.term) }
          );
        }
      }
    });
  });

  await runPart(violations, () => {
    const extractGlossaryCandidates = promptMod?.extractGlossaryCandidates;
    check(typeof extractGlossaryCandidates === 'function', 'prompt.tiger-miner-exported', 'extractGlossaryCandidates not exported', { seed });
    const r = createRng('prompt:tiger-miner-bounds', seed);

    const cycSelf = [{ kind: 'label', text: `CycleAlpha ${seed}` }];
    cycSelf.push(cycSelf);

    const mutualA = [{ kind: 'label', text: `MutualBeta ${seed}` }];
    const mutualB = [mutualA, { kind: 'label', text: `MutualGamma ${seed}` }];
    mutualA.push(mutualB);

    const nestDepth = r.int(64, 128);
    let deepNested = [{ kind: 'label', text: `DeepLeaf ${seed}` }];
    for (let d = 0; d < nestDepth; d++) deepNested = [deepNested];
    const deepRoot = [{ kind: 'label', text: `ShallowRoot ${seed}` }, deepNested];

    const outSelf1 = extractGlossaryCandidates(cycSelf);
    const outSelf2 = extractGlossaryCandidates(cycSelf);
    const outMutual = extractGlossaryCandidates(mutualA);
    const outDeep = extractGlossaryCandidates(deepRoot);

    check(Array.isArray(outSelf1) && deepEqual(outSelf1, outSelf2), 'prompt.tiger-miner-cycle-deterministic', 'cyclic array extractGlossaryCandidates failed or non-deterministic', { seed });
    check(
      outSelf1.some((c) => normText(c.term) === normText(`CycleAlpha ${seed}`)),
      'prompt.tiger-miner-cycle-preserves-shallow',
      'cyclic array failed to collect shallow valid label',
      { seed, outSelf1 }
    );
    check(
      Array.isArray(outMutual) && outMutual.some((c) => normText(c.term) === normText(`MutualBeta ${seed}`)),
      'prompt.tiger-miner-mutual-cycle-bounded',
      'mutual cyclic arrays failed bounded termination or dropped shallow label',
      { seed, outMutual }
    );
    check(
      Array.isArray(outDeep) && outDeep.some((c) => normText(c.term) === normText(`ShallowRoot ${seed}`)),
      'prompt.tiger-miner-deep-nesting-bounded',
      `deeply nested array (depth=${nestDepth}) failed bounded termination or dropped shallow label`,
      { seed, nestDepth, outDeep }
    );
  });
}
