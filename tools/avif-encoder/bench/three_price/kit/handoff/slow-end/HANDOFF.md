# Slow end of the three-price encoder: hand-over

"Status" is current. The sections after it are the first draft, written against commit 9f02195e ("Three-price: all 2:1 shapes and
the 1:4 shapes the slow end uses") and not measured on it: their numbers come from the older bases named with them.

## Status
Items 1, 2, 4b, 5 and the slopes of item 3 are done and part of this branch; their numbers are in the commit messages. The patches
here are the old drafts. 4a does not pay, nor do repeated passes over a palette map since palettes are bought in priced steps. The notes under "Next steps" and the items' older
sections are history.

- Item 4a, more types on runner-up modes: .02 to .12 % on maps for 1 KB gzip. Types in split 16x16 blocks: nothing at equal work.
- Forecasts of gain do not last fully in the file. `ForecastTrial::pays` therefore takes a share (`uv_lasting`, `child_lasting`); the
  share must not be put into the tables, since `learn` would take it out again.
- A smooth chroma mode changes the edge filter of angled chroma in the blocks beside and below: `tx_record` keeps it per cell.
  Rectangular blocks offer them too.
- With 4:2:0 and 4:2:2 the new chroma modes and the Wiener filter are offered as well, the slopes are not: they gain nothing there at equal work.
  In 4:2:2 only luma is filtered. A chroma unit would span two superblocks, and its filter is written with the first of them.
- Modelled ms moves by about 1 % with code layout alone (simulated branch predictor: same source, other function alignment).
  Compare instruction counts per function before believing a difference of that size.
- The setting and trial-share tables were refitted with item 1 only, not after the others.

### Item 2, the Wiener filter (tiny/src/restore.inc)
- Decided: a unit gets the filter whenever its saving pays. Asking for a minimum share of its superblock's bytes was measured on item 1
  (07677754), maps at 1/.8/.5/0: none -.18/-.56/-.56/-.54, 1 % -.10/-.36/-.39/-.37, 2 % -.04/-.22/-.25/-.23, 4 % +.02/-.10/-.12/-.12.
- Two entries, `superblock` and `rc_note`, for the part that loads later: 5.8 of 7.0 KB gzip. The rest is the header bits, the check in
  `rc_sym`, and the vector form of the CDEF measurement, which the choice of the CDEF strength uses too.
- Noting symbols for a first purchase ends when it has cost more than the filters promise. Frames that begin with sky lost the filter
  that way, so the count starts with a credit that grows with the frame (film at .8: up to 4 %).
- Memory is fixed: 1 MB of noted symbols (after that a second range coder goes on), 200 KB of rows for the widest frame, 50 KB of samples.
- To test that nothing changes where nothing is bought, make `saved > 0` impossible. A large minimum share does not do it: the
  estimate of a superblock's bytes can be negative.

### The self-guided filter (tiny/src/guided.inc)

The format's other restoration filter, offered per unit after the Wiener filter for what it saves beyond it.
- It gains at high quality, on drawn maps. Same setting .5, 182 tiles, q30/45/60/75/90: maps +.01/-.08/-.13/-.17/-.24 %, kartverket
  +.04/-.18/-.39/-.66/-.94, Kodak +.03/+.03/-.10/-.08/-.15. Equal work, 364 tiles, q20 to 80: the commit message.
- Five of the sixteen sets keep 89 % of the gain, three (0, 9, 13) keep 82, set 0 alone 54, sets with one window 15 to 54. Fewer sets save no code:
  three cost 4 bytes less, take .3 % less work and give .01 to .06 % less at 0. All sixteen unpriced: about a third more gain on maps at high quality.
- Each set is measured with rounding and clipping. Ranking them by the sums alone lost .09 % on maps.
- 3.0 KB gzip: .6 are the stream's side and the shared loop, 2.4 are `fit_guided`, which only the search calls and which can load later.
  One function for both windows instead of the template saves .3 KB and takes .6 % more time at .5.
- With 4:2:0 only a third of the forecast lasts, luma included (`guided_halved`): at 1 kartverket lost .2 %, film .05 %. It gains next to nothing
  there but on grey maps. The same factor on the Wiener filter changes nothing clear.
- The price of a flag has a floor, the coder's least probability. Without it a long stretch without filters, as in a frame that starts with
  sky, made the first Wiener filter cost 128 bits, and large pictures went without (+.7 % on one).
- dav1d takes 1.5 % longer for the files that change.

### CDEF strength per 64x64 unit: built, does not pay

Tried: four strengths in the frame header, from a table by quality, and a 2-bit index per superblock chosen by measured error over 8,
16 or all 36 inner 8x8 cells (instead of the frame's strength or none). Costs .3 KB gzip and, on maps, .1 to 2 % work.

- The ceiling misleads. Best strength per unit in finished files (deblocking and Wiener included) at .8, 36 tiles and 4 film clips, q40/60/80:
  maps -1.1/-.9/-.8 %, Kodak -1.2/-1.1/-.6, film -2.1/-1.7/-1.8. A set of four keeps -.6/-.4/-.5 on maps and
  -1.1/-1.0/-1.4 on film when chosen with hindsight, and -.4/-.2/-.3 and -.7/-.1/-1.3 when chosen by the error the encoder can measure while
  coding (undeblocked).
- What is left belongs to the pictures the table was fitted on. Fitted on 24 map tiles: -.47/-.06/-.23 % there, -.14/-.00/-.17 on the rest.
  Fitted on 182 tiles, on the other 182 at .8, q30/40/50/60/70/80/90: maps 0/-.06/+.19/+.01/+.01/-.19/-.21, mostly from grey layers at the end;
  Kodak 0/+.18/+.25/+.04/+.13/+.06/+.63; swisstopo up to +.44.
- Film at the same setting (1/.8/.5, up to 13/4/1 % more work): three clips -.3 to -.7 %, Skater +2.4/+.4/-.5, all on clips that were part
  of the fit. Leaving a clip out of the fit: q40 -.3 to -.9 %, q60 -.4 to +.8, q80 only Skater gains.
- A stronger or weaker loop filter for the whole frame (x1.5, x2, none) does not help film as a class either: only Skater wants x1.5 (-.4 % at q40,
  -1.0 at q80), the other clips lose up to 1 %.
A table fitted on far more film could change this for q40 and below; four clips cannot settle it.

### Rectangles searched harder

Trials with each part unlimited, 53 tiles at 0, showed what the search left out: the other direction -.4/-.6/-1.1 % on Kodak and
-.4/-.4/-1.0 on maps (q85/60/30) for 55 % more work; chroma from luma where no square has it -.3/-.4/-.1 on maps for 2 %; smooth chroma -.3 on Kodak
for nothing; angles of the best direction about -.1 for 3 %. More modes (four instead of two) and every transform type: nothing.
- The other direction is worth .3 of the first one's forecast when that was tried to the end, .55 when it won, and nothing when it lost
  before its second block. For quarters it takes 40 % of the added work for 7 % of the gain, for halves of 64x64 blocks it finds nothing.
- `rect_turned` holds those measured shares plus one octave; without that octave .5 and .25 are slightly worse on most layers.

### Work against time: what the refit has to correct

Measured on 30 tiles, q10/30/75, settings 1/.9/.8/.5/0, before the refit; every charged unit is accounted for.
- The work an encode reports leaves out the frame's fixed cost (64 000 units, a fifth of setting 1), because `frame_work_start` is read after it
  is charged. With it the range from 1 to 0 is 20.0x in work, not 21.9x; in modelled ms it is 17.7x.
- The rest lies in the prices. A call of `code_plane` (`cp`) is charged about a third of its time; the shares on top for rectangular blocks
  (`rect_extra`, 10 % of the work at 0, nothing at 1) are too high, .7 of them or less fits. Reused chroma results are charged as if coded
  again, but that is only .1 to .3 %.
- With separate factors for these the error on held-out tiles falls from 13.6 to 10.3 %. The kinds move together, so take the
  factors as directions: refit all weights with `fit_work.py` on the final encoder, then the tables.
- Fitted function by function (each function's modelled time on the kinds of work it does), palettes left out, per unit: rdoq_coef .80, tx_px .10,
  fdct_lee .034, cp 24, txb_coef 1.9, br 1.4, leaf 110, leaf_px .40, sad_px .02, pred_dir_px .06, rc_sym .75; no `rect_extra`, no surcharge on slopes,
  a rectangle's trial 27 + 3/8 per sample. The spread of time per unit falls from 13.7 to 8.1 %. At equal time, with the old tables: maps
  -.06/-.03/-.13/-.01 % at 1/.9/.8/0, Kodak (2 crops) +.11/+.22/+.25/+.08. So a base for the refit, not a gain in itself; not in the encoder yet.

### What libaom's slowest setting still has

Switching tools off one at a time, 53 tiles, high/mid/low rate, libaom at speed 0 (still images) against ours at 0:
- Rectangles, Kodak +3.1/+3.8/+4.7 % against +2.3/+3.0/+3.7, swisstopo +1.9/+2.3/+4.9 against -.3/+.7/+2.9, ch-winter +1.1/+2.5/+4.9 against
  +.1/+.6/+2.9; the 4:1 shapes on Kodak 1.0 against .3. The shapes are there, they earn less.
- Restoration on Kodak 1.7 against .4, about equal on swisstopo and ch-winter. libaom has no
  CDEF in this mode, which leaves restoration more to do.
- Intra block copy: only otm, +4.6 on average over 3 tiles, up to 17 on one. 64x64 blocks: nve-steep 2.9, kartverket 1.0, else little. Filter intra: Kodak .5.
- libaom uses neither A/B splits nor CDEF in this mode, so this says nothing about their worth to us.
- Compare opaque tiles only, or files with lossless alpha on both sides.

## Goal
Setting x means 30^(1-x) times the work of the fastest search. Useful candidates should reach 10-15x, later 30x, with
files that keep getting smaller; the aim is to match libaom cpu 0. This track covers everything that is not a block shape.

Binding rules
- Extra work must earn something. Never spend work to fill the curve. Do not tweak a price to hide a problem: find the cause.
- Work is extended, not replaced, unless the new version clearly dominates. No fallbacks.
- Decisions per block or area; only the work price is image-wide. No image-wide probes or content-based image choices.
- Settings 1 to .7 need not gain but must not lose: averages within noise, no layer above about .3 % on several tile sets.
- Each optional candidate is behind one call per block, in its own file, not inlined in hot loops (it may move to a second module).
- The ordinary build and lossless files stay byte-identical. WASM memory at most 128 MB. Report gzip bytes per item.
- Small hand-overs, one patch per item: equal modelled ms per layer at 1/.8/.5/0, all tiles, lossless identical, ordinary
  build identical, decode check, KB, and the gap to libaom cpu 0 per layer (nve-steep apart).

## Method
- Compare at EQUAL MODELLED TIME (`bq.py run --ir`, about 40x slower to run), never at equal settings. Equal counted work
  (`cv.py`) is good for development, but real time can differ from the charge (item 3: 1.4x).
- `cv.py REF BASE CAND.. [-l]`: size at equal PSNR against work; brackets = against the base's curve at equal work; `*` =
  beyond the end of the base curve, so not an equal-work figure. `ms.py BASE CAND [prefix] [-l]`: the same on modelled ms.
- Exchange rate of bytes and PSNR: each tile's own slope (`ref_curve.jsonl`, setting 1, q15-95, dev72 only). Tiles outside it
  get a default: make a curve from the base at setting 1 first. `wv.py` uses one assumed slope for a whole group; it gave
  Kodak gains for item 2 that the tiles' own slopes do not confirm. Use it only to look around.
- Averages are weighted by bytes. With 5 tiles per layer, differences below about .3 % are noise: use more tiles.
- Judge new candidates with TP_EFFORT=1 first; final runs in both modes.
- Tiles (`tiles/*.ids`; `lists.py` turns ids into paths): dev72 for development; heldout58 only for a final check;
  all372 = 346 map tiles + 26 photo crops for final runs (called "358 tiles + 14 Kodak" in older notes); time28 for modelled ms;
  chrelief_kartverket58 for the two layers in doubt; lossless8 for the hashes.

## Item 1: partition stops as a priced trial  (`patches/1_...`)
The learned "good enough" stop at 16x16 goes: the priced split already decides. At 8x8 the score stop and the error stop only
lower the split's forecast (`good_enough_sixteenths`, -56 = 3.5 octaves). Accurate blocks without a residual still stop
(47000 such blocks: no split saved anything).

Base dc0945f5 (before the shapes), dev72, q30/45/60/75/90, effort mode, size % at equal counted work:

| setting | 1 | .9 | .8 | .7 | .5 | .3 | 0 (beyond base) |
|---|---|---|---|---|---|---|---|
| maps | +.07 | -.19 | -.37 | -.29 | -.29 | -.32 | -.37 |
| kartverket | +.24 | -.25 | -.26 | -.16 | -.12 | -.15 | -.35 |
| Kodak | +.02 | +.08 | +.10 | +.02 | -.03 | -.05 | 0 |
| swisstopo | +.08 | -.38 | -.53 | -.77 | -.69 | -.75 | -.79 |
| kv-grey | -.34 | -.31 | -.73 | -.51 | -.79 | -.91 | -.95 |

29 tiles each, q10-90, setting 1: ch-relief +.18 +-.05 in effort mode (accepted by the coordinator), -.09 +-.05 in speed mode;
kartverket -.23 +-.08 and -.22 +-.06. +71 bytes gzip; ordinary build identical (both on dc0945f5).
The same setting does more work: about +20 % at .9 and +7 % at 0, so the tables need a refit.

NOT done: whether the gain survives next to the shapes (they change the same splits), modelled ms, all372, held-out, decode
check, lossless identity, gap to libaom, any table refit. A refit was started and stopped without a result.

## Item 2: Wiener loop restoration per 64x64 unit  (first draft; see Status)
A trial per superblock and plane, between `decide` and `write_tree`. It fits a separable 7-tap (chroma 5-tap) filter on every third
row of the decided superblock, then measures the chosen filter on all samples and buys it if the gain pays for the taps.
Until the first purchase a second range coder (`rc_t::twin`) writes the same symbols with the unit flags; if nothing is bought it is
dropped, and the headers have restoration only if something was. It is off for alpha, lossless and `tiny_no_filters`.
`-DTP_RESTORE_MARGIN=X`: a unit must save more than X % of the superblock's cost. Careful: that cost is bits plus distortion in
bytes, not bits alone; if the user wants "X % of its bytes" literally, change the reference.

Base: dc0945f5 + item 1. dev72, q20/40/60/80, effort mode, size % at equal counted work (each tile's own slope):

| setting | maps | Kodak | swisstopo | ch-winter | kv-grey | ngi | ch-relief | kartverket | nve-steep |
|---|---|---|---|---|---|---|---|---|---|
| 1 | -.40 | +.18 | -1.16 | -1.07 | -.80 | -.39 | +.23 | +.08 | +.18 |
| .8 | -.84 | +.15 | -2.06 | -1.33 | -2.13 | -.70 | +.17 | -.04 | +.01 |
| .5 | -.83 | +.03 | -1.89 | -1.60 | -1.95 | -.71 | +.14 | -.11 | -.01 |
| 0 (beyond base) | -.86 | +.01 | -1.83 | -1.49 | -1.62 | -.75 | +.11 | -.12 | +.23 |

These are of the version before the last two edits: the constants `lasting`/`already` went from .7/.5 and .02/0 to 1.0/.7 and
.03/0 (fitted with `wiener_constants.py` on the logged units of that same version), and one rounding call was replaced because the
reconstruction build did not compile. The delivered patch therefore has NO file measurements. The base settings (1, .8, .5, 0) are
coarse for an equal-work curve: add .9 and .7.

Verified on one tile: with deblocking and CDEF off, the decoder's output equals the encoder's filter up to rounding.
Offline limit (all kinds, fitted on the finished picture, setting .5, q20/40/60/80): maps luma -1.97/-1.39/-.39/-.23, chroma
-.39/-.37/-.41/-.59. These offline sizes use a bytes-per-dB rate that is probably too low, so read them as a ranking.

NOT done
- Decode time per layer of files from this build: the user decides on that trade. Only known: 16-22 % more in libaom on 32
  files of an old design.
- Modelled ms against the charge, for the delivered version. An earlier one, without the final measuring pass, had it at setting 1
  (7 Kodak and 9 map tiles, against item 1): Kodak ms +6.1/+7.7 % for work +1.3/+2.1 % at q30/q75, maps ms +6.4/+4.0 % for work
  +1.8/+0.7 %. **So the trial takes 3 to 6 points more real time than it is charged; the gains in the table above are at counted
  work and are too favourable.** Correct the charge first, then repeat the table.
- Kodak at settings 1 to .8: the condition is no measurable time where nothing is bought. It fails so far: see the modelled ms above.
- Byte identity when no unit buys (intended, not compared), lossless identity, ordinary build identity, sizes and decode check,
  gzip bytes, chunk-space fallback (`tiny_output` nearly full), odd frame sizes, all372, held-out.
- Memory: 200 KB static for the rows above (4096 wide limit), plus a second output stream until the first purchase.

Pitfalls met
- Sample odd AND even rows: Kodak's chroma was once subsampled, and rows of one parity mislead the fit (step 3, not 2).
- Frame edges must be in the fit or the check: dark photo borders in the last rows cost up to 1.5 dB on a crop.
- A unit starts 8 rows above its superblock. Without those rows, map tiles with lines lost up to 250 bytes in one unit.
- Deblocking and CDEF do part of the work: only about half of the fitted gain is realised (`wiener_realised.py`).

## Item 3: more palette-map passes and CfL slopes by cost  (`patches/3_...`, was "p1+p2")
On 0074fc58, dev72, equal counted work, maps -.04 at 1, -.17 at .7, -.35 at 0; Kodak 0 to +.06 and -.08 at 0; held-out similar.
But at equal MODELLED time (time28, base 5e814c5a) there was no gain at 1 to .7: maps -.01/0/-.12/-.01, Kodak (4 tiles)
+.06/0/+.12/+.19, because real time was 1.4x the charge. The patch now charges it (repeat passes x2.7, slopes x1.6). The version
with the corrected charge has never been measured. About +1.27 KB gzip on the older base (before the new charge).
If it still gains nothing at 1 to .7 it must at least not lose there.

## Item 4: transform types on runners-up (4a) and in split children (4b)  (were "p3", "p4")
On 0074fc58 at equal work, both together LOSE at .9 to .6 (maps +.08 at .6, kartverket +.58, Kodak +.29 at .7) and gain at the end:
maps -.66/-.89/-.93 at .4/.2/0, Kodak -.03/-.65/-.65. Claimed gains do not last in the file. 4a +985 B, 4b +440 B gzip.
Requested form: 4b with 4a cut to modes near the best (the lowest `behind` classes). Not written; the patches hold the full 4a.
First measure how much lasts: `lasting_patch.py`, then TP_K=a,b,c,d,e. That run was submitted twice and never executed.
The tables in 4a and 4b are fitted priors; the 4b 16x16 one may still come from a log made with a wrong line context: refit if kept.

## Item 5: chroma mode ladder  (`patches/5_...`, was "p5")
Logs only: after the directions already in the encoder, two modes from a prediction-error screen still saved 12.2/4.0/1.9/.7 % of
chroma cost at 4/8/16/32. Files, work and bytes never measured. **The tables in the patch are zero.** To fit: `LOG5=1 python3
item5_apply.py TREE` on a tree with item 3, build, run with TP_EFFORT=1 at setting .3 over some qualities, stderr to files,
`item5_fit_tables.py LOG.. > uv.tab`, then apply again with uv.tab in the current directory.

## Settled questions
- Intra edge filter always on: no. At equal work, 1/.8/.5/0: maps +.04/+.03/+.06/+.05, but kartverket +.32/+.18/+.22/+.57, ign
  up to +.44, otm up to +.38; swisstopo up to -.40, ch-relief -.11 to -.42. The per-image rule stays.
- Intra block copy: -.10 maps, -1.0 kv-grey, 0 elsewhere in libaom, for 4-6 KB: skipped.
- Filter header choice per area (24 combinations): at most -.5 % maps, -.2 % Kodak.
- libaom ablation (speed 1, q60; Kodak/swisstopo/ch-winter): the tools we lacked are together worth 2.6/1.9/2.6 %, of which the then
  missing rectangles 2.2/.8/.9 and restoration .5/.8/1.2. 64x64 transforms: 0. The rest of the gap is choice inside tools we have.

## Next steps, in order
1. Build 9f02195e and item 1; dev72 at 1,.9,.8,.7,.5,.3,0; confirm the gain at equal work next to the shapes.
2. Refit once: `bench/three_price/fit_trial_work.py TREE LIST --write` (trial_share), then `settings_curve.py` (two sweeps of a
   -DTP_SETTING_SWEEP build; see its header). The shapes did not change three_price_settings.inc, so this refit covers both.
3. Item 1 finals (`full.sh`, `chk.sh`, `sizes.sh`, `ll.sh`, `gz.sh`), held-out once, hand over.
4. Item 2: measure the delivered version, finish its list above, decode time per layer, hand over with one or two margins.
5. Item 3 at equal modelled time. 6. Item 4b with a reduced 4a. 7. Item 5.

## Practical
- Scripts: `ENC=<repo>/tools/avif-encoder BQ_HOME=<dir> WORK=<dir>`; `tree.sh /abs/dir /abs/a.patch ..`, `bld.sh /abs/dir name`, then
  source env.sh and use `TL=/abs/list run NAME BIN Q S`. DYUV = dyuv.c built against libaom's headers and library.
- tree.sh, cv.py, ms.py, lists.py, wiener_log_patch.py and lasting_patch.py were run in this form; the other scripts were only
  checked for syntax after their paths were changed. They were used with a native SIMD build; bld.sh uses the plain native build.
- av1.c is generated and not in the patches: run `sh tiny/build_av1.sh` after applying.
- Run all measurements through bq.py. Files in /dev/shm count as memory: the shared machine ran out of it once and killed
  clients. An empty result file means a killed client.
