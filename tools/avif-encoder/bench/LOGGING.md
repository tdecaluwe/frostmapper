# Encode log

A queryable SQLite log of tiny-encoder encodes: one row per tile × build × settings × quality, with where the tile came
from, the settings, sizes and times, the full metric set and the encoder's own decisions. It is meant for every later
experiment, and first of all for learning per-tile rules for the photo-mode tools.

| file | role |
|---|---|
| `logdb.py` | schema, tile features, build registration, stats-build compilation |
| `logrun.py` | runner: builds × settings × q per tile, timed interleaved in one Node process, parallel decode / scoring |
| `logenc.mjs` | the Node encode worker (one wasm instance per build and parameter-name set) |
| `logquery.py` | reports: `summary`, `bd`, `time`, `read`, `labels` |
| `logcost.py` | modelled cost: callgrind calibration of the work counters, NNLS fit → `cost_model.json`, wasm timing check |
| `logcost_wasm.mjs` | wasm timing worker for `logcost.py` (CPU + wall ms, interleaved, quiet machine only) |
| `logsample.py` | the ~30k-tile sampling design (seeded) → `plan` table + `log_design.md` |
| `logfetch.py` | polite streaming fetcher into a capped buffer (bytes deleted once logged) |
| `test_logleak.py` | dist byte identity, stats build = plain build, config-leak test |

The database defaults to `.cache/avif-log/encodes.sqlite`, next to `.cache/avif-tiles`. From a worktree it is the
parent checkout's `.cache`. It is gitignored; override the location with `AVIF_LOG_DIR`, or the cache root with
`AVIF_CACHE_DIR`. Python 3 + NumPy + Pillow (with AVIF), Node and clang are needed; nothing else.

## Schema

* **tiles**: the primary key is `tile_id = provider/z/x/y@sha256[:12]`, so the key is the content: a provider update
  becomes a new tile. Columns:
  * source: `provider`, `layer_class` (carto / aerial / data), `z x y`;
  * sampling: `terrain`, `region`, `stratum`, `holdout`, `holdout_kind` (region / tile), `subsets` (a / a,b / a,b,c / bench);
  * provenance: `origin` (bench / stream), `file`, `service` (URL template), `url`, `src_format`, `src_bytes`, `sha256`, `fetch_date`;
  * features (computed once): `n_colours`, `n_luma`, `flat_share`, `soft_share` (luma steps 1..3), `large_share` (≥ 32),
    `chroma_dev` (encoder BT.601), `grey`, `alpha_any`, `transparent_share`, `alpha_partial_share`, `edge_density`,
    `uniform`, `luma_mean`, `luma_std`, `sharpness`, `acutance`, `text_frac`.
* **builds**: one row per binary.
  * `build_id` is the sha256 of the wasm or native binary;
  * `name`, `kind`, `path`, `git_commit`, `git_dirty`, `compiler`, `flags` (e.g. `STATS=1 OPT="-O2 -flto" EXTRA="-DTINY_FAST"`), `tier`, `effort`, `bytes`, `gzip_bytes`.
  * Builds with other flags have other ids: don't mix them when comparing times.
* **runs**: `run_id`, `started`, `finished`, `host`, `nproc`, `load_start`, `load_end`, `node`, `rounds`, `phase`, `argv`, `note`, `encodes`.
* **encodes**: one row per `(tile_id, build_id, settings, q, aq)`, which is the primary key and dedupe key.
  * Settings are stored as a canonical sorted `k=v,...` string (`''` = the build's defaults) plus `settings_json`.
  * Run columns: `phase`, `run_id`, `load1`.
  * Sizes: `bytes`, `colour_bytes`, `alpha_bytes` (OBU payloads, from the stats).
  * Speed, primary: `cost_mi`, the modelled cost in millions of native-equivalent instructions (work counters × the native
    weights in `cost_model.json`, see [Modelled cost](#modelled-cost)). Deterministic and independent of machine load.
    `cost_wasm_ms`: the same counters × the wasm weights (modelled CPU ms of the dist module on a quiet machine), if fitted.
  * Speed, secondary: `ms` (wall) and `cpu_ms` (process CPU time, `process.cpuUsage`) are the best of the rounds;
    `ms_all` / `cpu_all` hold every round. Both depend on machine load.
  * `out_sha`, and `deterministic` (all rounds gave the same bytes and the same work counters).
  * Work counters (stats builds with counters), one `w_<name>` column each, summed over the colour and alpha frames: see below.
  * Rows logged before the counters have `cost_mi`, `cost_wasm_ms`, `cpu_ms` and `w_*` NULL; they stay valid.
  * Decode: `decode_ok` (Pillow / libavif, checked identical to `avifdec`) and `error`.
  * Metrics: `psnr` (uncapped, 99 = exact), `ssim`, `de_mean`, `de_p99`, `line_de`, `edge_ret`, `ringing`, `stray`, `text_ssim`, `glyph_flip`, `text_frac`.
  * No-reference stats of the decoded tile: `nr_sharpness`, `nr_acutance`, `nr_blockiness`, `nr_colours`.
  * Decision stats of the colour frame, one `s_<name>` column each. The alpha frame goes in `stats_alpha` (JSON):
    * frame: `bytes`, `qidx`, `photo`, `gphoto`, `lowcol`, `ncolours`, `ief`, `txsel`, `lf0`, `lf1`, `cdef_*` (the levels actually written);
    * blocks per size: `blk4..blk64`;
    * block decisions: `skip`, `pal_y`, `pal_uv`, `cfl`, `uv_dir`, `uv_dc`, `uv_smooth`, `uv_paeth`, `y_dc`, `y_dir`, `y_smooth`, `y_paeth`, `angle_delta`, `uv_angle_delta`, `tx4split`;
    * luma transform types of non-empty transform blocks: `tx_dct`, `tx_adst_dct`, `tx_dct_adst`, `tx_adst_adst`, `tx_idtx`, `tx_other`;
    * non-empty transform blocks: `nz_y`, `nz_uv`.
* **plan** (streamed sample): `key = provider/z/x/y` plus the strata, `url`, `host`, `seq`, and `status`
  (planned → fetched → encoding → done, or missing / failed), `tile_id`.
* **hosts**: request / ok / missing / error / backoff counts per host.
* **refetch**: tiles whose bytes changed when fetched again.

## Encoder hooks (dev builds only)

* `TINY_STATS` (implied by `TINY_DEV`) compiles the decision counters (`body5.inc`, counted in the write pass) and the
  per-tool photo switches `ph_lf`, `ph_cdef`, `ph_pal`, `ph_part`, `ph_xm`. Each is 0 or 1 and forces that tool's
  map or photo behaviour; -1 (the default) follows the photo decision.
* The shipped modules don't define it, so `dist/*.wasm` stay byte-identical (`test_logleak.py` [1]).
* `STATS=1 sh tiny/build_wasm.sh out.wasm` adds the exports:
  * `fm_config_buf` / `fm_config`: `k=v,...` tiny_param overrides, re-applied before each encode after the tier's `tiny_effort`;
  * `fm_stats`, `fm_stats_count`, `fm_stats_names`.
  * Its output equals the plain build's ([2], for `-O2` and `-O2 -flto`).
  * `fm_work`, `fm_work_count`, `fm_work_names`: the work counters (uint64) of the last encode.
* **Work counters** (`WK_FIELDS` in `av1_head.inc`; `WK()` compiles to nothing without `TINY_STATS`): calls, pixels
  and operations of the hot kernels, summed over the frames of one encode. One-time table set-up is not counted, so the
  first encode of an instance counts the same as later ones; wasm and native builds give the same counts.
  `frames`; `leaf`, `leaf_px` (eval_leaf calls, n²); `ll_px` (lossless leaves); `pred`, `pred_px`, `pred_dir_px`
  (predict_e calls, n², directional n²); `edge_px` (edge filter / upsampling samples); `cp`, `cp_px` (code_plane calls, n²);
  `tx_px` (quantise n² per transform type tried); `fdct_lee` (Lee DCT n²·log2 n); `fmm_ops` (matrix forward transforms
  2n³, identity n²); `rdoq_coef`; `itx_px` (inverse transforms n²); `cfl_px`; `sad_px` (SAD / SSE kernels n²);
  `pal_prep_px`, `pal_build_ops` (k-means values × colours × passes), `pal_fill_px`, `pal_map_px` (colour-map coding n²);
  `txb_cost` (cost-only coefficient coding calls), `txb_coef` (coefficient scan positions, cost and write passes);
  `rc_sym` (range-coder symbols); `br` (br_cost calls).
* The dev CLI (`tiny/gen/tiny_cli.c`) takes the same params from `TINY=...`. `TINY_AVIF=1` writes a full AVIF;
  `TINY_STATS=1` prints `{"ms", "names", "colour", "alpha", "cpu_ms", "work_names", "work"}` JSON on stderr.
  `-DTINY_CG` + `TINY_CG=1`: callgrind measurement of the encode alone (warm-up encode first, collection toggled around
  the real one; `valgrind --tool=callgrind --collect-atstart=no`).

**Settings and leaks.** `tiny_effort()` does not reset `photo`, `ief` and `iefc`. The worker therefore lets configs share
a wasm instance only when they set exactly the same parameter names, so each reconfiguration overwrites all of them.
Every phase-b/c config sets the full tool vector. `test_logleak.py` [3] checks that interleaved runs (A, B0..B3, A, B3..B0, A)
equal fresh processes, at the best tier (no per-encode `tiny_effort`) and the balanced tier. [4] shows that
reconfiguring one instance A → B → A does leak.

## Running

```sh
cd tools/avif-encoder/bench
python3 test_logleak.py                                   # ~1.5 min
# benchmark set (.cache/avif-tiles, kept): 2 tiles per layer, two tiers, a toggle grid, 2 timing rounds
python3 logrun.py --bench --per-layer 2 --tiers best,fast --set ief0=ief=0 --set ief1=ief=1 --qs 55,65,75,85 --rounds 2
# the phase grids on the benchmark set (a = defaults, b = single-tool flips, c = 2^8 factorial at --factorial-tier)
python3 logrun.py --bench --tiers best,bal,fast --phases a,b --rounds 1
# streamed sample: plan, fetch (separate process, rate-limited), encode every phase of each tile, delete the bytes
python3 logsample.py                     # writes the plan + log_design.md
python3 logfetch.py --only a             # then --only bc; pauses while the buffer holds > --cap-mb (500)
python3 logrun.py --stream --phases a --tiers best,bal,fast --rounds 1 --follow
python3 logrun.py --stream --phases a,b,c --tiers best,bal,fast --rounds 1 --follow
# reports
python3 logquery.py summary
python3 logquery.py bd   --a 'best|' --b 'fast|'                       # size at equal PSNR per layer, layers weighted equally
python3 logquery.py time --a 'best|' --b 'fast|'                       # modelled cost first, then wasm model, CPU, wall
python3 logquery.py read --a 'bal|map' --b 'bal|map^deblock'
python3 logquery.py labels --tool cdef --tier bal --out cdef.csv       # features + base decisions + BD / time / readability deltas
```

* **Builds**: `--tiers` compiles the stats/settings build of each tier from the current source into
  `.cache/avif-log/builds` (OPT `-O2 -flto`, recorded in `builds.flags`). `--wasm name=path[@tier]` adds any module;
  a dist module can't take settings. `--native name=path` adds the dev CLI, one process per encode, timed inside.
* **Timing**: one encode at a time in one Node process, interleaved across configs per tile and q, with the order rotating
  each round. Only decoding and scoring run in parallel (`--score-jobs`).
* **Other benchmarks**: before every tile the runner waits while a process matching
  `pareto.py|enc_batch|same.mjs|time.mjs|tcfg` runs. `--no-wait` turns this off, for smoke runs only.
  Treat sizes and metrics as primary. For speed, compare `cost_mi` (the default of `logquery.py time`); wall and CPU
  times are secondary: the machine is shared and its load swings, CPU time less so than wall time.
* **Resuming**: the runner skips existing `(tile, build, settings, q, aq)` rows, and a stream tile is deleted only after
  its rows are written. `--force` re-encodes.
* `logquery.py` config syntax is `BUILD|SETTINGS`:
  * BUILD: a tier, a build name or a build-id prefix;
  * SETTINGS: raw `k=v`, empty, or a grid label (`map`, `photo`, `map^cdef`, `f01010110`).
  * BD = B's log-interpolated size at A's PSNR, averaged over A's ladder points (`frontier.size_at`, PSNR capped at 60).

## Modelled cost

Wall times on the shared machine move with its load (3 to 9 on 4 cores), so speed comparisons use a deterministic measure:
the work counters of each encode (stats builds) times fitted weights, `bench/cost_model.json`, written by `logcost.py`.

* **native** (`cost_mi`): weights fitted so that Σ wᵢ·counterᵢ ≈ callgrind instructions (Ir) of the `-O2` native dev CLI,
  encode only. Non-negative least squares on relative error. Calibration sample: 570 encodes = 19 image layers × 5 tiles
  (terrain-stratified) × 3 tiers × 2 qualities in 55..85, split by tile (2 of 5 tiles per layer held out).
  Held-out tiles: R² 0.9994, |error| median 0.74 %, p95 2.9 % (max 7.9 %: a near-empty `bas` tile).
  Per tier, median / p95: best 0.78 / 2.4 %, bal 0.60 / 2.9 %, fast 0.82 / 2.7 %. Per layer, medians are 0.25–2.5 %.
  The weights stored are a refit on all 570 encodes.
* **wasm** (`cost_wasm_ms`): native Ir is not wasm time. On a quiet machine (load < 1.5 per core, no other benchmark),
  the dist modules were timed on 74 tiles × 3 tiers × 3 qualities, 5 interleaved rounds, best-of-rounds CPU time.
  * `cost_mi` against wasm CPU ms: Pearson 0.987. One ms-per-Mi scale has a median error of 8 % (p95 40 %), and the
    ratio differs by layer (−17 … +16 %) and tier (best +7 %, fast −4 %): the SIMD kernels and the JIT change the relative
    costs.
  * So wasm has its own weights, fitted on the same counters. Held-out tiles: R² 0.994, median 3.1 %, p95 9.9 %.
    The timing noise floor (the same work in two modules) is 0.6 % median, 4.5 % p95.
  * Use `cost_wasm_ms` for "how fast is the shipped module", and `cost_mi` for exact, noise-free A/B ratios of encoder changes.
* The counters cost about +0.3 % CPU in the stats build (old vs new stats build, interleaved; within noise). The stats
  build is +0.6–1.1 % CPU against dist.
* Refit after kernels change their relative cost (e.g. a new SIMD path), and also when counters are added:

```sh
python3 logcost.py calib -j 3      # ~6 min; resumable, <log dir>/cost/calib.jsonl
python3 logcost.py fit             # report + cost_model.json (native)
python3 logcost.py wasm            # waits for a quiet machine; ~5 min of timing; adds the wasm weights
```

**Phase grids** (`logrun.phase_configs`). Tools: `deblock`, `cdef`, `ief`, `palette`, `part` (photo partition rules: min
level, 8x8 learned stop, no good-enough stop), `xmodes` (photo extra mode candidates), `txtypes` (ADST + identity
search, `adst`/`ts`), `txsel` (`txs` 2 vs 0).
* Baselines with photo detection off (`photo=1e9, gsoft=0, afl=0`):
  * map = all tools in map state;
  * photo = all in photo state.
  * Both use the tier's own txtypes; txsel is the tier's state for that mode.
* b = both baselines and every single flip: 18 configs per tier.
* c = all 256 tool vectors at one tier.

## Adding a tile source

1. Add the layer to `fetch_more.P`: URL template, keyword args, areas, zooms. The URL template is all the log needs.
2. Add it to `common.CARTO_MORE` or `AERIAL`, so `kind()` and the reports see it.
3. For the streamed sample, add a `LAYERS` entry in `logsample.py`: count, country group, zoom weights. Add anchors /
   extent boxes for a new country.
4. Then rerun `logsample.py`. Existing plan rows are kept; only new keys are added.
5. Derived layers (like `steep-app`) need a renderer in `logfetch.py`.
6. Holdout tiles of an extra set can go in the manifest under a provider ending in `-ho`. The bench loader marks them `holdout=1`.
