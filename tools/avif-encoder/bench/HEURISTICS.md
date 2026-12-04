# Learned photo-mode heuristics

Today `tiny_encode` switches all 8 photo-mode tools together on one decision per tile:
* more than 11000 distinct colours (hashed);
* or the greyscale rule (chroma deviation < 0.5 and soft luma steps > 22 %);
* or the aerial rule (2000 < colours ≤ 11000, flat steps < 15 % and hard steps < 7 %).

This pipeline learns a small rule **per tool** (or one joint rule for the 8-tool vector), decided per tile from cheap
features the encoder can compute. It is trained and checked on the encode log ([LOGGING.md](LOGGING.md)).
The tools are those of the phase grids (`logrun.TOOLS`): deblock, cdef, ief, palette, part, xmodes, txtypes, txsel.

| file | role |
|---|---|
| `heur_features.py` | the per-tile features, integers, on the planes the encoder codes; feature table / cache |
| `heur_features_ref.c` | C reference of the same features (dev only; the code an encoder change uses) |
| `test_heur_features.py` | Python and C agree bit for bit on the benchmark set; today's rule from the counts = the encoder's logged decision |
| `heur_labels.py` | per tile × tier × tool labels from the phase-b ladders (both baselines), noise estimates, tool-vector outcome estimator, `--merge` of a side log |
| `heur_train.py` | cost-sensitive trees (depth ≤ 3, exact depth 2) per tool per tier, or one joint tree; leave-one-layer-out CV |
| `heur_eval.py` | `predict`: per-layer outcome of a rule set vs today from the logged toggles, with failures flagged; `real`: real encodes of a candidate build vs today |
| `heur_codegen.py` | rule JSON → `tiny/src/heur_rule.inc` (feature function + one rule function per tier) |
| `test_heur_hook.py` | the generated C and the encoder hook (`hr` param) choose what the Python predicts |

## Features (`heur_features.py`, `heur_features_ref.c`)

Every feature is an integer count over the 256×256 4:4:4 planes that `tiny_encode` codes. These are the BT.601 planes
of `tiny_encode_rgba`, after tavif's fill of transparent pixels; the source alpha is used as well. Integer counts make the two
implementations agree bit for bit, and the learned thresholds become integer comparisons in the encoder.
* One pass over the pixels, the colour-hash pass `tiny_encode` already makes, gives:
  * `ncol`: the encoder's own hashed colour count;
  * `nluma`: distinct luma values;
  * the horizontal + vertical luma step histogram `st0` (= 0), `st1` (1..3), `st4` (4..15), `st16` (16..47), `st48` (≥ 48);
  * `cdev`: Σ|Cb−128|+|Cr−128|;
  * `ngrey`: pixels with Cb = Cr = 128;
  * `edge`: pixels with |dY→| + |dY↓| ≥ 48;
  * `transp`, `partial`: alpha 0 / partial;
  * `top1`, `top8`: pixels in the largest 1 / 8 colour-hash buckets (dominant-colour coverage);
  * `ytop1`: the largest luma bin.
* A second pass over the 16×16 blocks gives `bflat` (one-colour blocks), `bsmooth` (luma range 1..4) and `bhard` (luma range ≥ 96).
* Derived: today's `photo`, `gphoto` and `aphoto`, so every tree can express "keep today's rule".
* No decision stats from an encoder pass are used: the encoder makes no cheap pass before the photo decision. The
  first pass that exists is the full partition search.

`python3 test_heur_features.py` compiles the C and compares all 18 features on the 1016 benchmark tiles (309 with alpha).
Result: **1016 / 1016 identical**, and today's photo decision computed from the counts equals the encoder's logged
`s_photo` on every logged tile.

Stream tiles are deleted after logging, except phase b / c subset tiles, which logrun moves to `<log dir>/kept/`.
Their features come from the cache (`heur_features.json` in the log dir), from `hf_*` tile columns if the logger
stores them, or from the file (its logged path, else `kept/<name>`). `python3 heur_features.py` fills the
cache for every tile that still has a source. Tiles without features are left out of training, with a count.

## Labels (`heur_labels.py`)

Built on the phase-b grid of `logrun.phase_configs`: per tier, the map and photo baselines and every single-tool flip,
4-point q ladders. Plus the default (today's) encode, and optional null toggles. From a ladder pair A → B of one tile:

* `ds`: B's size at A's PSNR, the mean over A's ladder points of ln(size_B / size_A) (frontier.size_at, PSNR capped at
  60, as in `logquery bd`; 100·(e^ds − 1) is the per-tile BD %). It is in log space, so several flips add up.
* `dr[metric]`: text_ssim, glyph_flip, line_de, edge_ret, ringing and stray of B, interpolated in ln bytes at A's sizes
  (**equal size**), minus A. The sign is set so that positive = worse.
* `dc`: mean over q of ln(cost_mi_B / cost_mi_A), the modelled cost, deterministic.
* Today's encode equals the baseline of its photo decision byte for byte. This was checked on the map side for opaque
  and alpha tiles. Labels relative to today are therefore single flips from that baseline.

**Outcome of a tool vector** (`outcomes`): start from the baseline nearer in Hamming distance (ties: today's), add the
measured photo-vs-map delta if that baseline is not today's, then add the single-flip deltas of the tools that differ.
* Exact for either baseline and for one flip from it.
* For more flips it assumes additivity in log size, readability and cost. Phase c (the 2⁸ factorial at balanced)
  measures this; `heur_train.joint_gain_matrix` is where measured vectors replace the estimate.

**Noise.** A per-tile BD from a 4-point ladder is noisy: one decision changing at one q moves one point. Three estimates:
1. per tile, `se` = sd of the per-point log ratios / √n;
2. per layer, **null toggles**: λ × 1.005 and × 0.995 (`lam=0.0603 / 0.0597`), which have no real effect, so their
   ds and dr against the default encode are pure ladder jitter (robust sd, 1.4826·MAD);
3. the residual of a quadratic ln-bytes-vs-PSNR fit per ladder (1 dof), a fallback when no nulls are logged.
* Training soft-thresholds each tile's ds by z·max(se, sd_null(layer)) ("no preference" inside the band).
* Acceptance tests layer means against 2 SE built from sd_null.

## Loss (`heur_train.utility`)

Utility relative to today (0 = today; larger = better), per tile:
* size: soft-thresholded ds. A loss on **cartography costs W_LOSS = 15 ×** a gain of the same size.
* readability: each metric's regression beyond z noise sd costs READ_PCT = 0.5 % of size per sd. It is weighted as a
  loss (× 15 on cartography); improvements earn nothing.
* cost: a cost_mi increase above +0.5 % is a loss (1 % cost = 1 % size, × 15 on cartography); savings earn COST_GAIN (0 by default).
* aerial: everything × AERIAL_W = 0.1 (tie-breaker); its losses are not amplified.
* layers are weighted equally: each layer's tiles sum to 1.
* Every constant can be overridden with `--cfg KEY=value`.

## Model (`heur_train.py`)

* Per tool per tier: a decision tree over the features plus `photo` / `gphoto` / `aphoto`.
  * Each leaf holds the tool's state (1 = photo behaviour / tool on).
  * Thresholds are integers, chosen among ≤ 24 quantiles per feature; min leaf 8 tiles.
  * Depth ≤ 2 is an **exact** search: every root split × the best split of each child.
  * Depth 3 is the exact depth 2 plus the best extra split of each leaf.
* Each leaf chooses state 0, state 1 or **today** (the tool's state under today's photo decision).
  * Ties go to today, so a tree only changes tiles where it expects a gain.
  * "Keep today's rule" is the single leaf `today`; it is always a candidate and the fallback.
* **Repair.** The per-tile loss cannot see layer aggregates: many small, individually sub-noise readability losses can
  still add up to a layer regression. So after fitting, leaves are reverted to `today` one at a time, the largest
  reduction of the excess first, while the tree's in-sample outcome fails the acceptance rule on any cartography layer
  of the training tiles. Reverted leaves are marked in the printed tree.
* **Joint model** (`--joint`): one tree whose leaves hold a whole 8-tool vector. Each leaf picks the vector with the
  best summed utility. The asymmetric loss is computed on the vector's combined outcome, so it is not a sum of per-tool
  losses.
  * Without phase-c data the candidates are today's vector plus the 18 measured vectors: both baselines and their
    single flips.
  * Once phase-c rows exist for the tier (`f<bits>` configs at the factorial tier, bal), the candidates are all 256
    vectors. A tile with a logged factorial ladder uses that vector's **measured** outcome; other tiles use the additive
    estimate.
  * This code path was exercised on the first 14 streamed phase-c tiles.
* **Selection**: leave-one-layer-out CV. Each layer is predicted by the tree trained on all the other layers. The
  holdout tiles (`holdout` column, whole holdout regions) are an extra fold.
  * A depth is eligible only if the held-out predictions pass the acceptance rule on **every cartography layer**.
  * Among eligible depths, the best CV utility wins if it beats today's; otherwise the tool keeps today's rule.
  * The final tree is refitted on all data at the selected depth.
* Reports are always per layer, never only means.

## Acceptance rule (`heur_eval.py`)

For every cartography layer and tier, against today's encoder:

| quantity | must hold |
|---|---|
| size at equal PSNR, tile mean of ds | ≤ max(2 SE, 0.05 %) |
| size at equal PSNR, bytes-weighted mean (≈ logquery's mean-curve BD) | ≤ max(2 SE, 0.05 %) |
| each readability metric at equal size (text_ssim, glyph_flip, line_de, edge_ret, ringing, stray) | mean ≤ max(2 SE, small floor) |
| modelled cost (cost_mi) | mean change ≤ +0.5 % |

SE = √Σσᵢ² / n over the layer's tiles, with σᵢ = sd_null(layer)·√(flips of tile i) for changed tiles and 0 for unchanged ones.
Aerial layers are reported but do not fail a rule.
The real-encode check (`heur_eval.py real`) uses the paired mean over tiles > max(2 SE, floor), and the mean-curve BD.

## Commands

```sh
cd tools/avif-encoder/bench
python3 test_heur_features.py                                   # features: Python = C, bit for bit (10 s)
# dev labels on the benchmark set (phase-b grid; same builds as the log); null toggles for the noise estimate
python3 logrun.py --bench --tiers bal --phases a,b --rounds 1 --score-jobs 1 --note "dev labels, bench set"
python3 logrun.py --bench --tiers bal --set null+=lam=0.0603 --set null-=lam=0.0597 --rounds 1 --score-jobs 1 --note "dev labels, bench set: null toggles"
python3 heur_labels.py --tier bal [--csv labels.csv]            # label summary per layer + noise
python3 heur_train.py --tier bal --out rules_bal.json           # per-tool trees, LOLO CV per layer
python3 heur_train.py --tier bal --joint --out joint_bal.json   # joint tree
python3 heur_eval.py predict --rules rules_bal.json             # predicted per-layer outcome vs today, failures flagged
python3 heur_codegen.py rules_best.json rules_bal.json rules_fast.json   # -> tiny/src/heur_rule.inc
python3 test_heur_hook.py                                       # generated C + hook = Python
# real encodes: stats builds of the current source (with the rule), today vs hr=<tier>, in a side log
python3 logrun.py --db side.sqlite --bench --tiers bal --set today= --set rule=hr=2 --rounds 1 --score-jobs 1
python3 heur_eval.py real --db side.sqlite --a 'bal|' --b 'bal|hr=2'
# or only the tiles the rule changes (+ controls), the rest counted as zero change (checked: rule = today there)
python3 heur_eval.py real --db side.sqlite --a 'bal|' --b 'bal|hr=2' --rules rules_bal.json --pad <log with the bench tiles>
# bench dev labels in a side log together with the main log's streamed tiles
python3 heur_train.py --db side.sqlite --also ~/.cache/avif-log/encodes.sqlite:stream --tier bal --joint --out joint_bal.json
```

**Retraining on phase b / c (stream) data**:
* `--origin stream` selects the streamed tiles. Features must exist for them: keep the bytes of the b / c subset tiles,
  or log `hf_*` columns, or refetch, then run `python3 heur_features.py` to fill the cache.
* The holdout fold is used automatically.
* The bench rows remain an independent second validation set: `heur_eval.py predict --origin bench --rules <stream-trained rules>`.

```sh
python3 heur_features.py                                         # feature cache for every tile with a source
for t in best bal fast; do python3 heur_train.py --origin stream --tier $t --out rules_$t.json; done
python3 heur_train.py --origin stream --tier bal --joint --out joint_bal.json
for t in best bal fast; do python3 heur_eval.py predict --origin bench --rules rules_$t.json; done   # second validation set
```

`hr` (stats / dev builds only, `TINY_STATS`): 1 / 2 / 3 applies the generated best / bal / fast rule to the colour frame.
The alpha frame keeps today's behaviour, as in default encodes. 0 is the default. Shipped modules don't contain the hook
or the rule; `dist/*.wasm` stay byte-identical.

## Results on the dev labels

Dry run, 2026-12-04. Labels:
* bal: the full benchmark set (1016 tiles, phase-b grid) plus the main log's streamed phase-b tiles at that time (857),
  so 1873 tiles in 19 layers, 117 of them holdout.
* best / fast: 8 bench tiles per layer plus 26 streamed tiles, so 153 tiles per tier.

Noise: the null toggles (lam x1.005 / x0.995, 16 tiles per layer at bal) give an sd of ds of 0.02 % overall and
0-0.17 % per layer. The per-tile ladder SE of a flip is 0.05-0.41 %, and the quadratic-fit residual is 0.5-1.9 %.

**Headroom** (`heur_eval.py oracle`, bal; mean size per layer vs today):
* The whole-mode oracle, per tile the better of the map and photo configs, finds 1-2.2 % on swisstopo, bas, ch-grey,
  kv-grey, ch-relief, ign-scan25 and the aerial layers, and ~0 elsewhere.
* Per tool, most of that disappears once readability, cost and the 15x cartography-loss weight are applied.
  * xmodes and txtypes buy size with +3.5-8.6 % modelled cost.
  * cdef costs stray, glyph_flip and ringing.
  * What remains is at most ~0.3-0.8 % on single layers: part and cdef on bas, deblock on kv-raster, txsel on
    nve-steep.

**Per-tool trees** (LOLO CV, depth <= 3):
* bal: every tool selects today's rule. Splits that help in-sample fail held out, for example txsel on edge_ret
  (ch-slope30, ch-grey, kartverket), deblock on line_de, and part on several readability metrics.
* best: cdef on for tiles with st48 = 0 (CV +0.00002, about zero); all other tools today.
* fast: xmodes on for ncol <= 1 (CV +0.00015); all other tools today.

**Joint tree**: bal selects depth 1, `ncol <= 1 -> 00000100` (xmodes on, everything else off), today otherwise.
* LOLO CV: 0 carto failures, carto tile-mean size -0.12 %, bytes-weighted -0.01 %, no readability change, cost within
  +-0.2 %.
* Deeper trees fail held out (steep-app, ign-shade).
* best and fast keep today's rule.

**Real encodes** (stats build with the generated rule, today vs `hr=`):
* Coverage: every bench tile the rule changes (92) plus 28 controls. The other 896 are padded at zero, and the
  controls are byte-identical.
* bal and fast: on 368 of 480 paired encodes, the file is 0-6 bytes smaller and never larger. PSNR is never lower,
  readability is unchanged, and no carto layer is flagged.
* Tile-mean size per layer: -0.03 to -0.27 % at bal, -0.01 to -0.13 % at fast.
* Cost: at most +0.22 % (ign-shade, which is all flat tiles).

**Verdict**: the only rule that beats today's without violating the hard requirement is the ncol <= 1 one: single-colour
tiles get xmodes on and txsel off. Its gain is a few bytes per flat tile, below the label noise in bytes-weighted terms.
* It is committed as a candidate (`tiny/src/heur_rule.inc`, stats / dev builds only); the shipped default is unchanged.
* Retrain once phase b (all tiers) and phase c are logged. The cartography layers with whole-mode headroom (bas,
  swisstopo, ch-grey, kv-grey, ign-scan25) are where a learned rule could matter, but today they have too few tiles per
  feature region for a split to hold up in LOLO CV.
