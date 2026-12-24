# frostmapper AVIF tile encoder (WebAssembly)

A single-purpose encoder: one 256×256 RGBA tile in, one AVIF file out. libaom 3.15.3
(BSD-2-Clause) compiled to WebAssembly, all-intra, plus a hand-written AVIF container
writer (about 150 lines of C: `ftyp`, `meta` with `hdlr`/`pitm`/`iloc`/`iinf`/`iref`/`iprp`,
`mdat`; alpha as an `auxl` item with the standard `auxC` URN). Not integrated into the app
(`sw.js` and `tile-downloads.js` are untouched).

```js
import {createEncoder} from './src/fmavif.js'
const enc = await createEncoder(new URL('dist/fmavif.wasm', import.meta.url))
const avif = await enc.encodeTile(imageData.data, {...PRESETS.kartverket, originalBytes: 37000})
// Uint8Array, or null = "keep the original file" (AVIF not small enough, see keepRatio)
```

The only options are `quality`, `alphaQuality`, `keepRatio` (+ `originalBytes`) and `width`/`height`.
Everything else (speed 7, screen tuning, PSNR tuning, CDEF, 4:4:4, BT.601) is fixed in the module:
the size cuts below remove code and tables for all other settings, so those options no longer exist.

`src/worker.js` wraps this for a Web Worker (`{type:'encode', rgba, preset, originalBytes}` →
`{avif, ms}`); `src/presets.js` holds the per-layer settings.

## Results (headless Chromium 158, single worker thread, desktop x86-64)

Encoder in a real Web Worker, output decoded by `createImageBitmap`; all metrics are on the
browser-decoded pixels, composited over white. 520 tiles (z15–16; mountain, city, coast,
forest, glacier, plus coverage-edge/sea tiles). Raw numbers: `results/browser-*-presets.json`.

| Provider (preset) | Size, whole set | Tiles kept as original | Median / p90 / max ms | Worst PSNR | Line ΔE00 | Ringing | Stray texture |
|---|---|---|---|---|---|---|---|
| Kartverket (q75) | **21.8%** | 12/156 (empty tiles) | 45 / 72 / 154 | 39.4 dB | 1.56 | 0.106 | 0.006% |
| IGN (q75) | **25.8%** | 0/132 | 43 / 70 / 138 | 38.4 dB | 1.76 | 0.162 | 0.008% |
| OpenTopoMap (q65) | **72.5%** (63.5% on the tiles that were encoded) | 23/88 | 50 / 79 / 156 | 36.5 dB | 1.79 | 0.279 | 0.054% |
| swisstopo JPEG (q65, keepRatio 75) | **75.0%** (67.1% on encoded) | 26/144 | 59 / 79 / 157 | 37.0 dB | 1.65 | −0.16 | 0.015% |

* Decode: median 4 ms/tile (`createImageBitmap`, no WASM decoder needed).
* Per terrain (size / original): Kartverket glacier 15.9%, mountain 17.1%, forest 20.7%, coast 24.4%,
  city 25.8%. OpenTopoMap city 89.5%, mountain 76%, forest 61%, glacier 52%. IGN 18–32%.
* **WASM vs native**: byte-identical output to the native build of the same code on all 520 tiles
  (`bench/parity.*`), so the quality is exactly the native libaom quality. Speed is **~1.5× native**
  (native single-thread median 27.7–39.7 ms, WASM 43–60 ms; Node alone measured 1.4×).
* Mid-range phone: not measurable here. My estimate is 2.5–4× slower than this desktop, i.e.
  roughly 110–180 ms median and 170–300 ms p90 per tile; treat as a guess until run on a device.
* Uniform tiles: 0.1–0.2 ms (cached by colour), and a sea tile is 325 B against a 1.3–1.6 KB PNG.
  A fully transparent tile is 502 B, more than Kartverket's 334 B PNG, so the keep rule stores the PNG.
* Alpha: item present only when the tile has any transparency, coded lossless and bit-exact
  (checked on 12 fully transparent, 91 partial, 417 opaque tiles).

### How the presets were chosen

`bench/sweep_native.py` encodes 24 stratified tiles per provider at 7 qualities for 25 variants and
interpolates every metric to the file size of the baseline at q75, so variants are compared at equal
bytes (`results/sweep-*.txt`, `results/combo/*.txt`). Baseline = the avifenc line from the brief.

* Confirmed: 4:2:0 doubles line colour error (Kartverket 1.84 → 4.41); identity/GBR is bigger *and* worse;
  no screen tuning doubles ringing; palette off is much worse; speed 8 is a cliff (ringing ×4, stray
  texture ×50); IntraBC adds time and nothing else.
* No effect at all in this config: `deltaq-mode`, `aq-mode`, `enable-chroma-deltaq`.
* **New wins at equal size, on all four providers**: `enable-cdef=1` (Kartverket ringing 0.175 → 0.129,
  stray 0.0146 → 0.0099) and `tune=psnr` instead of libavif's default SSIM (Kartverket line ΔE
  1.84 → 1.66). Together: ringing 0.119, line ΔE 1.66, same bytes, same speed. That is the shipped preset.
* Speed 6 on top gives ringing 0.071 / stray 0.0036 (Chromium, Kartverket: ringing 0.074, line ΔE 1.44,
  22.4%) but takes 2.6× the time: **117 ms median, 205 ms p90**, over the targets. It was offered as a `clean`
  preset; that was dropped together with the other options when the module was cut down (speed 5 is ~5× slower).
* Sharpness 1–3 and quant matrices were worse or neutral.

### Crop sheets

`results/crops-<provider>.png`: original | avifenc reference (aom 3.8.2, q75) | WASM preset, 4× nearest
neighbour, the most edge-dense 72 px of each tile. On Kartverket and IGN the three columns are
indistinguishable (thin dark lines, antialiased labels, hillshade). On swisstopo the AVIF is a touch
softer than the JPEG and visibly has less mosquito noise around text.

## Recommendations

* **Kartverket, IGN**: use the presets; 4–5× smaller, no visible change.
* **OpenTopoMap**: weak case, the originals are already 256-colour palettes. 66% at q65, 61% at q60 on
  my sample (your native result was 59%; my sample has more city tiles, which stay near 90%). A quarter
  of tiles are kept as the original. Lower quality trades size against thin-line colour error and
  stray texture; the preset sits at the knee.
* **swisstopo**: re-encoding saves ~25% overall (35% at q60, 16% at q75) and does not look worse, but
  the gain is small for 60 ms of work plus a generation loss. **Default recommendation: store the JPEG
  as is.** The preset (q65, keep unless ≥25% smaller) exists if storage matters more.
* The keep rule (`keepRatio`, percent) applies to every provider: `null` is returned when the AVIF is not
  at most that percent of `originalBytes`.

## Size of the deliverable (target ≤ ~400 KB gzipped: **424 KB, ~6% over**)

| File | Raw | gzip -9 | brotli |
|---|---|---|---|
| `dist/fmavif.wasm` (lean module) | 1.39 MB | **420 KB** | 344 KB |
| JS glue (`fmavif.js`, `worker.js`, `presets.js`) | 9 KB | 3.6 KB | |

Lean module = code 281 KB gz + data 130 KB gz. How it got there (all steps verified byte-identical
to the unmodified build on the 520-tile corpus, which is the acceptance test for every step):

1. `-Oz` instead of `-O3`: smaller *and* faster here (50 vs 60 ms).
2. `CONFIG_QUANT_MATRIX=0` (libaom's own switch; we never use quantizer matrices): −63 KB gz.
3. `wasm-split` on an execution profile of the shipped presets over the whole corpus: the functions
   they never run go to a secondary module that is not shipped (−300 KB gz on the code side).
4. **Zeroing 172 KB of neural-net weights and thresholds** (`src/lean-tables.txt`: partition-pruning,
   tx-type/tx-split pruning and the intra CNN) in the linked binary. At speed 7 these are not read,
   so the output is unchanged; zeros gzip to nothing (−160 KB gz). Chosen per symbol by trial
   (203 of 225 candidate tables were individually zeroable; 22 were needed), then restricted by
   hand to tables that can only steer *encoder decisions*. Tables that feed entropy coding (CDF
   defaults, scan orders, `default_nmv_context`, …) are never touched: a zeroed table read on an
   untested path would otherwise produce an undecodable stream. For the NN tables the worst case is a
   different, still valid, encode.

**Consequence:** the module is valid only for the shipped configuration. The unmodified build
(`fmavif-full.wasm`, 2.60 MB / 937 KB gz) is just a build intermediate in the work directory, not shipped; the
options that needed it (speed, tuning, IntraBC, palette, sharpness, delta-q, AQ, subsampling, matrix, `ctl`) are
gone from the JS API and from `fm_encode`. They still exist in the native research CLI (`src/cli.c`,
`fmavif_params`), which the sweeps use. A call that reaches a split-out function traps with an error
(it never happened on the 520 tiles).

Tried and rejected: `-O3` (bigger, slower), `wasm-opt` on top of emcc (nothing), full LTO (−2%),
`CONFIG_REALTIME_ONLY` (smaller, but changes all-intra behaviour: files 36% larger), zeroing whole
source files (breaks pointer tables), zeroing entropy/scan tables (fails by design, see above).

**Second round of cuts (target 200 KB gz was asked for; not reached, 420 KB is the floor of this approach):**
* Turning off 22 libaom tool switches at runtime (restoration, 64-pt transforms, rect transforms, filter-intra,
  CfL, smooth/paeth, directional, edge filter, angle delta, DCT-only, reduced tx set, partition shapes, …)
  and re-profiling: at most −2.5 KB gz (`directional-off`), because the code stays linked and the profile
  already excluded what was never executed (`results/tools/`, `bench/lean_size.mjs`). Not worth the quality risk.
* Generic (non-NEON) libaom build: lean module 367 KB gz, but 98 ms median per tile, so it misses the speed target.
* Stubbing executed-but-irrelevant functions (`bench/stub_search.py`): a first 46-function group saved
  31 KB gz but changed one rare tile, so every stub has to be proven on the whole corpus. The automated
  search (about 3 h per pass on 2 cores) was interrupted (two candidate stubs looped forever; the session
  was then lost) and not completed. Realistic gain: tens of KB, i.e. 350–390 KB, not 200 KB.
* Honest conclusion: ~200 KB needs a purpose-built intra encoder (fixed block sizes, one transform
  family, own entropy coder tables), not a trimmed libaom. libaom's CDF defaults, scan orders and
  transform kernels alone are ~130 KB (data) + ~280 KB (code) gz.

## Build and reproduce

```
tools/avif-encoder/build.sh native            # emsdk 4.0.10 + libaom 3.15.3 (sha256-pinned) -> $BUILD_DIR/fmavif-full.wasm (intermediate)
python3 tools/avif-encoder/bench/fetch_tiles.py   # ~520 tiles, polite, cached in .cache/ (gitignored)
tools/avif-encoder/profile_split.sh           # zero tables + split -> dist/fmavif.wasm (needs the tile cache)
python3 bench/sweep_native.py --provider kartverket
python3 bench/browser_bench.py --provider kartverket --tag presets   # Chromium via Playwright
node bench/parity.mjs OUT && python3 bench/parity.py OUT && python3 bench/test_correctness.py OUT
python3 bench/crop_sheets.py
```

Needs `avifenc`/`avifdec` (libavif 1.0.4 here) for the reference and validity checks, Python with
NumPy, Pillow and Playwright. Tile sample: 156 Kartverket, 88 OpenTopoMap (2×2 blocks only, per its
terms), 132 IGN, 144 swisstopo, fetched one at a time with pauses and a generic User-Agent.

Encode log for experiments and heuristic training (tiny encoder): see [`bench/LOGGING.md`](bench/LOGGING.md).
It covers the SQLite schema, the dev-only decision stats and per-tool switches, the runner, the reports and the
~30k-tile sampling design (`bench/log_design.md`).

## Correctness

`bench/test_correctness.py`: all 520 outputs pass the structure validator (`avif_boxes.py`: brands,
`iloc` extents inside `mdat`, mandatory `ispe`/`pixi`/`av1C`, `av1C` consistent with the sequence
header, alpha `auxl`/`auxC`), decode with `avifdec`, alpha is bit-exact, and Chromium's decode agrees
with `avifdec` (mean |ΔRGB| ≤ 0.004). Output is deterministic (each tile encoded twice, plus split vs
full module, plus native: all identical).

## Bugs found on the way

* Zeroing `default_nmv_context` changed output on 2 of 260 tiles (rarely read): found by comparing
  the combined set with the single-table trials, bisected, and excluded.
* Emscripten's default 64 KB stack overflowed in libaom's good-quality paths (speed ≤ 6), corrupting
  memory; the link now uses `-sSTACK_SIZE=1MB`.
* Cached uniform-tile results were transferred out of the worker and detached; the cache now stores copies.

## Licensing

libaom: BSD-2-Clause (+ AOM patent grant). `fmavif.*`, worker and loader: BSD-2-Clause. Emscripten's
runtime pieces linked in (libc) are MIT/BSD-style. No GPL anywhere. Provider tiles are never committed.

## Tiny speed and build options

Run `sh tiny/build_wasm.sh` from this directory to build `dist/tiny-wide.wasm`.
Use `WIDE=0 sh tiny/build_wasm.sh` to build `dist/tiny-cpp.wasm` with 8-bit storage only.
The compiler switch for native Tiny builds is `-DTINY_NO_WIDE_LOSSLESS`.

In JavaScript, choose `createEncoder(undefined, {variant: 'tiny'})` for wide Tiny
or `variant: 'tiny-cpp'` for the 8-bit-only module. Both accept
`{quality: 75, speedTune: 0.9}` in `encodeTile`.
`speedTune` has a fixed logarithmic budget from 1× Ultra's work at 1 to 100×
at 0. It defaults to s50 (`50 / 99`). The quantizer uses `quality`.
The three-price build (`EXTRA=-DTINY_THREE_PRICE`) has another scale for lossy encodes: the average tile takes
`30^(1 - x)` times the work of the fastest search, 3.5 % per step of 0.01, until there is nothing left to try (now at
about 19×). `speedTune: x` gives every tile the same work; `effort: x` takes the same work on average but one price for it,
so detailed tiles get more and simple ones less. Given both, work is bought when either would buy it: each tile gets the
larger of the two amounts of work, more on average than with either alone. `speedTune` alone is taken as both; the default is
1. For one of the two only, give `effort` without `speedTune`, or `speedTune` with `effort: null`.

See [the cost model and validation](tiny/SPEED_CURVE.md) for stage definitions
and benchmarking.

### Search parameters

[`tiny/src/tuning.def`](tiny/src/tuning.def) is the complete list of Tiny
overrides. It records their defaults, units, bounds and composition rules.

| Rule | What adding two tunes does |
|---|---|
| `Add` | Adds signed deltas in the listed units to the preset value. Zero leaves the preset value in place. |
| `BlockAdd` | Adds candidate or iteration counts, keeping the fraction until deterministic rounding at the block or transform. The knob ID and block geometry determine the draw. |
| `LogDelta` | Adds base-2 logarithmic deltas. Applying the total multiplies the preset by `2^delta`. Zero is neutral and +1 doubles it. A zero preset stays zero. |
| `Select` | Uses the rightmost explicit selection. An omitted selection keeps the preset. An explicit zero can disable a tool. |

C++ names in the schema take physical units. Shares and percentages use 0–1,
even when the underlying setting stores a count per 256 pixels, a percent, or a
per-mille count. Error gates distinguish MSE in squared 8-bit sample units,
ratios to another predictor's error, and ratios to quantization noise.
Block-size deltas use octaves, so +1 doubles the edge length. CDEF secondary
strength uses the legal strengths 0, 1, 2 and 4, with intermediate values
resolved to the nearest legal strength.

For example, `Bind{ramp_share, scale(0.4)}` adds 40 percentage points to
the preset's ramp share. `Bind{lossless_smooth_block_share, scale(0.05)}`
adds five percentage points. `Bind{transform_split_policy, Choice{TransformSplit::Map}}`
makes an explicit choice and works alongside additive contributions. Log deltas
scale the physical value, so +1 on `lossless_directional_gradient_ratio`
doubles the gradient ratio regardless of its legacy fixed-point representation.

The schema covers the `TINY` and stats keys. The dev CLI and stats driver accept absolute overrides. Debug and stats-only keys retain their build
scope. The three legacy no-op keys `q1`, `pxl`, and `mw` remain accepted by
the legacy interface for existing experiment configs.

`linear_work` is the initial instruction-scale adapter. It converts extra
modeled native instructions per tile into optional full-RD luma trials. The
reference is about 22 million instructions per extra trial across eligible blocks,
using the existing native model in [`bench/cost_model.json`](bench/cost_model.json).
One additional trial cost 1.8–71 million modeled instructions across four
synthetic tiles, qualities 55/75/90, and Best/Fast. The adapter is an estimate,
and its candidate count is capped. It can change downstream decisions, which
also affect work. Other counts retain their native units until there is a
useful cost calibration for them.

Three optional adapters let a tune express candidate work in estimated native
instructions rather than counts:

| Adapter | Instructions for one extra candidate per eligible block |
|---|---:|
| `luma_candidate_work` | 22 million, pooled across Best and Fast |
| `luma_direction_work` | 4.2 million, Best |
| `transform_split_work` | 43 million, Best |

For example, `Bind{luma_direction_work, scale(2100000)}` adds an expected
half directional candidate per eligible block at input 1. A Best-only sweep
over 14 synthetic tile/quality pairs found ranges of 8.9–107.3 million for full
luma trials, 2.3–21.6 million for directional candidates, and 0.1–73.1 million
for transform splits. Palette and lossless work often did not run, while RDOQ
count changes sometimes reduced modeled total work. Those knobs keep their native
scales. An external calibration can use `InstructionBudget{knob, instructions_per_candidate}`
for any block-local count. The sweep can be rerun with
`node bench/calibrate_tune_work.mjs /path/to/tiny-stats.wasm`.

## Wide lossless Tiny

The default Tiny module uses the same palette, partition, prediction, and
transform search for both sample widths.

```js
const encoder = await createEncoder(undefined, {variant: 'tiny'})
const avif = await encoder.encodeTile(rgba, {
  quality: 100,
})
```

Quality 100 preserves all RGBA samples, including RGB under zero alpha.
Wide Tiny selects a lossless color space automatically. It compares the entropy of sampled vertical
differences in GBR and reversible YCgCo. It uses GBR8 when the sample contains
at most 32 colors and for grayscale, where Tiny can code a monochrome item. The optional
`losslessColor` override accepts `gbr8`, `ycgco-re10`, and `gbr10`. YCgCo-Re playback needs AVIF
decoder support for CICP matrix 16.
