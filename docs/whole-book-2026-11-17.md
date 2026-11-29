# Whole-book run: Lafay → English

Output: `~/Documents/lafay-en/lafay-access-autonomy-en.pdf` (276 MB)

| | |
|---|---|
| Source pages | 521 (all covered) |
| PDF pages | 530 (9 overflow continuation pages) |
| Pages with a Labels section | 96 |
| Prose backend | Tiberius, Qwen3.8-Flash-Next IQ2_XS |
| Labels | PP-OCRv5 + glossary fuzzy match, from the per-page OCR cache |
| Export | `pdf-lib`, original page image left, English right |

## Timeline

- First attempt: 388/521 pages in 200 min, then the **driver's loop cap** (4000 × 3 s) expired and killed the browser. Not a model or app failure.
- Resume: pages 1–387 rebuilt from cache in 7 min, 388–521 translated live.
- Export: 21 chunks of 25 pages.

## Defects found and fixed during export

1. **`WinAnsi cannot encode "三"`** — an OCR misread (CJK glyph) reached the PDF. Added `winAnsi()` in `export.js`: CJK digits map to ASCII, other unencodable characters are dropped.
2. **Labels absent from most PDFs** — the batch read cached labels but did not copy them into page state, so the exporter never saw them. Fixed by writing cached labels into state during batch.
3. **22 blank/figure-only pages omitted** — export filtered to pages with text. Export now emits every page in the range (image-only where there is no translation).

After the fixes, the whole book re-exported from cache in under 30 seconds.

## Caveats

- OCR label typos survive verbatim (e.g. "POSTTION BASSE" is shown alongside BOTTOM POSITION).
- Continuation pages carry the same "Page N — English" header as their source page.
- The tiberius CORS proxy runs as a transient `lease-cors` unit; a reboot restores the original service without CORS. The source patch in `~/Documents/nixos/pkgs/strata-lease-proxy.py` is uncommitted.
