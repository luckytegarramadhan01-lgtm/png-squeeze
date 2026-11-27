# png-squeeze — lossless PNG compressor

One program, Node 22, built-ins only. It reads 8 screenshots
(`MAKEFUN_INPUT_DIR`, default `/input`, `i001..i008/image.png`, 1280x720 RGBA)
and writes each back losslessly, as small as possible, to
`MAKEFUN_OUTPUT_DIR` (default `/output`). Deterministic: no clock, no
randomness, no network, fixed iteration order — two runs write identical bytes.

## Run

```sh
node main.ts
```

## How it squeezes

1. **Colour-type reduction (the big win).** Each image is analysed once:
   at most 256 colours goes to a palette (type 3, 1 byte a pixel, PLTE +
   tRNS, transparent entries first, tried in count order and luminance
   order); an all-grey image to grey (type 0) or grey+alpha (type 4); an
   opaque image to RGB (type 2); anything else stays RGBA (type 6). When
   every non-opaque pixel is one fully transparent value, that value is
   keyed by tRNS instead of an alpha channel (type 0 or 2).
2. **Filter screening.** Every candidate is tried with all filter modes —
   the five fixed filters, minimum-sum per row, fewest-distinct-pairs per
   row, and a brute-force per-row choice (each row's filter by its actual
   level-6 deflate cost with the previous 32 KiB as dictionary) — screened
   at zlib level 6. Fixed filter 0 matters: unfiltered rows hold long runs
   that LZ77 loves, which the signed-sum heuristic cannot see.
3. **Deflate.** The best two screened candidates are re-checked at zlib
   level 9 with both the default and filtered strategies; the smallest
   stream wins. One IDAT, correct CRCs, only IHDR / PLTE / tRNS / IDAT /
   IEND.

## Practice set (kit's own checker)

| image | theme | bytes | scale | points |
|-------|-------|-------|-------|--------|
| i001 | flat | 12,496 | 13,547 | 718.37 |
| i002 | rich | 51,852 | 55,063 | 705.54 |
| i003 | alpha | 106,527 | 107,892 | 675.10 |
| i004 | grey | 105,518 | 110,521 | 696.84 |
| i005 | flat | 16,552 | 18,669 | 742.25 |
| i006 | rich | 178,492 | 185,295 | 691.14 |
| i007 | alpha | 60,935 | 64,285 | 701.40 |
| i008 | grey | 24,897 | 26,807 | 714.16 |

**Total 705,601** (mean 705.60 points) in ~14 s for the set — every image
beats its scale_bytes. The house baseline (fixed-paeth 1.0.0) scores
420,399 on the same set.

## Files

- `main.ts` — entry point: decode, encode, write.
- `compress.mjs` — the compressor: analysis, colour-type reduction,
  palette, filter screening, deflate choice.
- `png.mjs` — the kit's PNG codec (chunk writer, CRC, decoder, filter
  helpers), MIT, make.fun's own; see NOTICE for the pngjs attribution.
- `LICENSE` — MIT. `NOTICE` — upstream attributions.
