# Translation options: browser vs tiberius vs DeepSeek

Measured on the same 20 paragraphs (pp. 381–407), 2026-11-16.

| | **Browser — TranslateGemma-4B** | **Tiberius — Qwen3.8-Flash-Next IQ2_XS** | **DeepSeek API** |
|---|---|---|---|
| Where it runs | client GPU (WebGPU) | home server, `tiberius:8080` | vendor cloud |
| Model size | 4B q4 | large MoE, IQ2_XS, 262k ctx | V4 Flash / V4 Pro |
| Download | 3.1 GB once | none | none |
| Numbers preserved | **120 / 120** | 118 / 120 | **120 / 120** |
| Glossary terms | **28 / 28** | **28 / 28** | **28 / 28** |
| Mean latency / paragraph | 5.14 s | 4.28 s | **1.26 s** |
| Output/input length | 0.96 | 0.89 | 0.87 |
| Whole book (~1,040 blocks) | ~1.5 h + 0.5–1 h OCR | ~1.25 h + OCR | **minutes; ~$0.07** |
| Marginal cost | 0 (client GPU, battery) | electricity | ~$0.08 (V4 Flash) to ~$0.25–1 (V4 Pro) |
| Privacy | **never leaves device** | home/tailnet only | leaves to third party |
| Browser-callable | yes | yes — loopback CORS deployed (transient unit) | yes — API echoes our origin |

## Quality notes

All three keep every glossary term; DeepSeek and TG also keep every number (tiberius dropped two,
plausibly an IQ2_XS quantisation cost). DeepSeek is the most idiomatic on programme language
(*séries à l'échec* → "sets to failure", *vous lester* → "add weight") and the shortest output. TG is
the most literal; tiberius sits between.

DeepSeek's API needs `thinking: {"type":"disabled"}`: without it the model spends the entire token
budget on reasoning and returns empty content. `deepseek-v4-pro` with `reasoning_effort: none` worked
but dropped a module reference ("J") that `deepseek-v4-flash` kept.

## Practical integration facts

- **DeepSeek is directly callable from the page** (CORS `access-control-allow-origin` echoes
  `http://127.0.0.1:8765`), so a user-entered key needs no backend. The app keeps it in `sessionStorage`
  only. A test run using the local DSH credential (read in-process, never printed or written to the
  repo) translated two blocks in 3 s.
- **Tiberius is browser-callable now** via the loopback-CORS lease proxy, currently running as a
  transient `lease-cors` unit (not reboot-persistent). Thinking is disabled with
  `chat_template_kwargs.enable_thinking=false`.
- Cost estimates assume ~400k input and ~100k output tokens for the whole book, V4 Flash at
  $0.14/$0.28 per Mtok and V4 Pro at roughly $0.42/$0.85 (official CNY pricing) to $1.65/$3.30
  (some resellers).

## Recommendation

All three are close enough on quality that the choice is about privacy, speed and cost: browser for
privacy, tiberius for a large model with no download on the home network, DeepSeek for bulk speed at
pennies per book. The browser stays the default; DeepSeek is the escape hatch when a whole book needs
to be done in minutes and the text may leave the device.
