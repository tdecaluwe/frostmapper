# Browser benchmark

Runs libaom (speed 7, the shipped `dist/fmavif.wasm`) and the three tiny tiers (`dist/tiny*.wasm`) in a Web Worker
in your own browser, on up to 520 map tiles fetched live from Kartverket, swisstopo, IGN and OpenTopoMap
(the coordinates in `tiles.json` are the benchmark manifest, interleaved by provider and terrain so any prefix is
representative).

```sh
cd tools/avif-encoder
python3 -m http.server 8000
# open http://localhost:8000/bench/browser/
```

(Any static server works; module workers need http(s), not `file://`.)

- **Timing:** all encoders run in one worker, interleaved per tile: every round runs each (encoder, quality) job once in a
  rotating order, and the reported time is the best of the rounds. Load changes therefore hit every encoder alike.
- **Quality:** each AVIF is decoded with the browser's own decoder (`createImageBitmap`), so the run doubles as a
  decode-compatibility check (decode failures show up in the `errors` column). `metrics.js` is a port of
  `../metrics.py` (PSNR, SSIM, ΔE p99, line ΔE, edge retention, ringing, stray pixels, text SSIM, glyph flips) and
  matches it to 1e-6 on real tiles.
- **Comparison:** per provider, over tiles where every encoder succeeded at every quality. Size at equal PSNR is
  interpolated along each encoder's quality ladder to libaom's q75 PSNR; the metric columns are interpolated to
  libaom's q75 file size.
- Results refresh after every tile; **Export JSON** saves all per-tile numbers.

Originals are decoded through a canvas, which drops colour under fully transparent pixels (all encoders get the same
input; metrics composite over white, so transparent pixels do not count).
