# Progressive loading of the three-price WASM encoder: hand-over

Base: commit 9f02195e, branch claude/any-size-three-price. Everything is in tools/avif-encoder (below: `enc/`).
Nothing here is merged or committed. State: the design is measured except for the points under "Not measured".

## Task, as given

> Next task: progressive loading of the WASM. The user's wish, literally: "a fully functional lossy + lossless encoder
> missing some exotic search candidates that get loaded later on". So: the first module encodes everything validly on its
> own (all sizes, alpha, lossless, 4:4:4), the second adds search candidates only: the shape search now, later 64x64 and
> 64x32..16x64, Wiener and extra types, possibly subsampling. No C++/C standard library; freestanding build; no emscripten.
> First a short design with measured numbers, no merge: (a) side module sharing memory and a function table with the first,
> against (b) simply fetching the full module and swapping it in between two encodes (simplest; costs a second full
> download, about 137 KB gzip, but no indirect calls). For each: KB of the first load, KB in total, slowdown per encode,
> complexity, behaviour on Safari/Firefox/Chrome, what happens to an encode in progress and to workers. Also say what else
> is separable from the first load at little loss at settings 1 to .7, and give the size/time curve of the first module
> alone against the full one. Recommend one. Report before building it for real.

An earlier form, lossless first and lossy second, was rejected by the user.

Rules that came with it:
- Work is extended, never replaced, unless the new version clearly dominates. No fallbacks. No decision by content for the
  whole image and no image-wide probes: decisions are per block, only the work price is per image.
- Accept at equal modelled time (`bq.py run --ir`), or equal work where time per unit is shown equal. Never at equal
  settings. Averages weighted by bytes. No layer may lose noticeably; do not adjust option prices to hide a problem.
- Every file decodes and matches the encoder's reconstruction. WASM memory at most 128 MB. Report gzip KB per candidate.
- The ordinary build (without TINY_THREE_PRICE) stays byte-identical.
- The three-price model must also hold for lossless.
- All measurements go through the queue (bq.py).

## The two designs

|  | (a) second part, shared memory and table | (b) full module swapped in |
|---|---|---|
| first load, gzip | 128.5 KB | 128.5 KB (127.9 if compiled without shapes) |
| later load, gzip | 10.3 KB | 137.4 KB |
| total | 138.8 KB (single module: 137.4) | 265.9 KB |
| each further stage | only the added code | another full download |
| time per encode when complete | -5 to +1 % at settings 1 to .3, +2 to +3 % at 0 (timing noise is of that order: lossless, which never uses the part, also showed +4.6 % at 0) | the single module |
| start of the later file | compile .2 ms, attach .08 ms | compile 2.3 ms, instantiate .13 ms |
| first ~12 encodes after it arrives | 310 ms (336 without any change) | 647 ms: all code is cold again, once per worker |
| memory | one instance | two instances for a moment, 5.5 MB each before large images |
| build | post-link script of 222 lines | nothing |
| what can go wrong | parts of different builds mixed: wrong addresses | nothing |

Same in both:
- Encode in progress: encoding is one synchronous call, and a worker handles messages between calls. An encode finishes with
  what it started with. Neither design needs anything special here.
- Workers: the page compiles the later file once and posts the WebAssembly.Module to every worker (it is cloneable).
- Files are identical to those of the single module once complete: 150 encodes in Node, 73 encodes in two Chromium workers
  that kept encoding while the file arrived, 0 different.
- Browsers: tested in Chromium 158 and Node only. Firefox and Safari were not available. (a) uses an imported memory,
  table and mutable global; as far as I know those are older than SIMD, which the encoder already requires. Check on both.

### Recommendation: (a)
It costs 1.4 KB in total against 127 KB, has no slow period after the load, and only becomes cheaper relative to (b) with
every further candidate. The price is the post-link script and one check:
- Put a hash of the build in the name of an export that part 2 imports. A mismatch then fails at instantiation, and
  the first part goes on by itself. NOT in the prototype yet.

Fall back to (b) only if Firefox or Safari fails on (a), or if maintaining the script is not wanted.

### How (a) works
Both parts come from ONE link, so there is no second compile and no duplicated code. `wasm-ld --emit-relocs` keeps names
and relocations; `tiny/split_wasm.py` (in the patch) then assigns every function to the first part that reaches it without
passing an entry of a later part. Calls into a later part become call_indirect through a table slot that the part fills when it is
instantiated (3 slots now); calls back are imports (37 now). Data read only by part 2 moves with it.

    const first = new WebAssembly.Instance(part1, {}).exports; first.fm_parts(0)   // fm_parts takes a bit per part
    new WebAssembly.Instance(part2, {e: first}); first.fm_parts(1)                 // between two encodes

`shapes_for_sale` is the only place that knows about it. While it is false:
- the divisible-block check in decide_block() is false, so no trial of a shape is offered;
- reset_rect_trials() is not called (it lives in part 2; calling it would trap on the empty slot);
- the controller plans with `trial_share[1]`, the row fitted without shapes, which alpha already uses.
Lossless never uses shapes: its files and sizes are the same with one or two parts.

After a trap the instance must be made again, and part 2 attached again. The same goes for an instance dropped after a large image to release
memory. A loader needs one function `fresh()` that does both, and must remember the later Module.

Rule for new candidates, so that they can move to part 2: the whole trial behind ONE function (static, TINY_WASM_NOINLINE)
behind its pays(); tables only it reads, set up on first use and not at frame start; own file; one "on sale" check; it reads only
`tp_blocks.trial_price` and never asks whether the later part is loaded. A decision per block between many small pieces of
shared code (as in most leaf trials) cannot move.

## First part alone against the full encoder

10 tiles (maps and Kodak), Node, speed and effort at the same setting. This is at EQUAL SETTINGS: it shows what users see before part 2 arrives,
not the value of shapes. "Bytes" is maps / Kodak, "time" is per encode.

| setting | bytes | time |
|---|---|---|
| 1 | 0 / 0 % | about equal |
| .8 | -.05 / -.01 % | not separated from noise |
| .6 | +.03 / +.52 % | -9 to -14 % |
| .3 | +.44 / +.49 % | -55 % |
| 0 | +.95 / +.50 % | -69 % |

So at 1 to .8 the first part alone loses nothing. At the slow settings it does much less work, so a caller who asks for a
slow setting should wait for part 2 (an option of the loader); interactive use should not wait.

## What else could leave the first load

Measured by leaving the code out at compile time (gzip KB):

| candidate | KB | loss known |
|---|---|---|
| shape search (part 2 of the prototype) | 10.3 | none at 1 to .8, above |
| smoothing of palette maps (smooth_palette_map, recentre_palette) | 1.4 | not measured |
| merged 2x2 blocks (eval_merged) | 1.3 | older code: .34 / .08 % (maps / Kodak) |
| choice of the CDEF strength per 64x64 | 1.1 | older code: .20 % at .9 |
| 32x32 transforms | 2.3 | older code: .30 / .58 % at .9 |
| line transforms | | older code: 1.05 / .79 % |
| lossless stream rewrites (replay_superblocks) | .4 | older code: 5 % on lossless grey |
| direction, type, 16x16 luma split trials | .2, .3, .1 | not measured |
| every other leaf trial | under .1 | not measured |

"Older code" is before 9f02195e, 72 tiles; repeat before relying on it. The lossless 4x4 search (11.5 KB) and the 16-point
ADST (1.7 KB) are large, but the first is needed for lossless and the second is assumed necessary for the fast settings.

With palette smoothing moved as well: first 127.0 KB, second 11.8 KB, total 138.8 KB. Everything else is either used at the fast settings
or too small. The gain of this scheme is therefore mostly in the future: the first load stays near 127 KB while 64-sized
blocks, Wiener and further types are added to part 2.

## Not measured
- Loss at 1 to .7 of palette smoothing, merged blocks and CDEF choice on the current code. The runs were queued but never
  got a turn, and were cancelled: no results exist.
- The first part alone at equal modelled time (`--ir`): the same.
- Firefox and Safari.
- Memory and extreme sizes with the prototype's two parts. Only the merged single module was checked for these.

## Next steps
1. `git apply prototype.patch`, then `scripts/build_parts.sh enc OUT` (expect 137.4, 128.5 and 10.3 KB; needs the pinned
   clang, wasm-ld and binaryen that build_wasm.sh asks for).
2. Finish the two missing measurements with ablation.patch (below) and report the design to the user. Do not build the real loader before the answer.
3. If (a) is accepted: build hash, a real loader (`first` at once, `later` on demand, `fresh()`, option to wait), part
   sizes in the build output, then the browser test on Firefox and Safari.
4. Check that the split still works after every merge that adds a candidate: the script stops with an assertion on a relocation or
   section it does not know.

## Files
- prototype.patch: (a), against 9f02195e. With one link and no split it gives the ordinary single module plus fm_parts.
- ablation.patch: INSTEAD of prototype.patch, also against 9f02195e: the same plus switches to leave out candidates. In the native bench by
  environment variable `TP_CUT=mask`, in WASM by `-DCUT_MASK=mask`. Bits: 11 merged blocks (2048), 12 type trial, 13 16x16 split,
  14 CDEF choice (16384), 15 palette smoothing (32768), 16 shapes (65536); bits 0 to 10 are the leaf trials by their number in the enum.
  Mask 0 gave the files of 9f02195e in 72 of 72 encodes.
- Both patches contain the generated av1.c. After a rebase, regenerate it with tiny/build_av1.sh instead of merging it.
- scripts/build_parts.sh ENC OUT [ENTRIES]: builds one.wasm, p1.wasm, p2.wasm. For palette smoothing in part 2 as well, pass
  `decide_rect,open_node,reset_rect_trials,smooth_palette_map,recentre_palette`.
- scripts/parts_node.mjs OUT TILES [N]: equality, time, and cost of attaching against swapping.
- scripts/browser/: `node test.cjs TILES OUT` with playwright (PLAYWRIGHT = path of the package): two workers, both designs.
- scripts/both.sh: speed and effort together over a list of settings. scripts/eqt.py: size at equal modelled time or work.
- scripts/ratio.py: slowest over fastest per layer. scripts/mem.mjs: memory at large sizes.
- scripts/fit_shape_yield.py: see "Shapes".

The missing ablation runs, for each mask 0, 65536, 2048, 32768, 16384, 12288 and 100352 (shapes, merged blocks and smoothing):

    sh enc/bench/three_price/build.sh enc/tiny/src bench -DTINY_THREE_PRICE
    BQ=bq.py sh both.sh bench TILES 20,40,60,80 "1 .9 .8 .7 .5 0" cut_MASK.jsonl --env TP_CUT=MASK
    python3 eqt.py -w cut_0.jsonl cut_MASK.jsonl
    # equal time: add --ir and drop -w

TILES has lines "layer__name path-to-256x256-rgba". Write settings the same way in every run (1, not 1.0), and run about 100 tiles over all
layers plus Kodak.

# Shapes

For whoever maintains tiny/src/rect.inc, rect_search.inc and bench/three_price/fit_trial_work.py.

## How it works
- decide_rect() offers a node (8x8 to 32x32) two halves (2:1) or four quarters (1:4) in one direction, after its square decision. Kinds:
  0 8x4, 1 16x8, 2 32x16, 3 16x4, 4 32x8. So kind = lvl - 1 for halves and lvl + 1 for quarters. 64 needs its own kinds 5 and 6.
- Price model of one trial, all in rect.inc:
  - rect_yield[kind][octave of bits per pixel]: expected saving per byte of the node, in quarter octaves below 1;
  - rect_plain: added by how strongly luma changes along rows against columns, which also picks the direction;
  - rect_mapped: added when none, some or all of the node uses palettes. This is what keeps flat map tiles from paying for nothing;
  - rect_units[kind][density]: expected work per 8x8 block;
  - rect_extra {13,5,5,8,9}/32: extra time per unit of work against the rest of the encoder;
  - rect_keep .65: a search stops early when it is behind by this share;
  - rect_lasts: race against the larger blocks; further_keep {.13,.28,.5}.
- Alpha and lossless do not use shapes. `trial_share[0]` is the controller's forecast with shapes, `trial_share[1]` without.

## When to refit
- After ANY change to a trial or to a work weight (TP_WK): fit_trial_work.py with BQ_HOME set, on 256x256 tiles. It refits
  rect_extra and trial_share. An old table does not break files, but settings then miss their planned work.
- After a change to what a shape search does: scripts/fit_shape_yield.py refits rect_yield, rect_plain, rect_mapped and rect_units.
  Its header has the log line to add to decide_rect() temporarily. This is a rewrite of the script used for the present
  tables: its input and output were tested, a real refit with it was not done. Compare with the present tables first.
- The comment "Fitted on 82 tiles" in rect.inc should say 81.
- settings_curve.py was not refitted after shapes; a sweep moved no entry by more than 5 steps.

## Extending to 64
Things that assume at most 32: the gate `lvl < 4`; RECT_AREA 512 (2048 needed); NodeState 1024 samples and 64 cells (4096 and 256);
`in/out[32]` and `pr[256]`; `large` = 2 for 64x32; a 64-point transform keeps only the 32x32 corner of coefficients;
no CfL when a side is 64, so take chroma from E.mc.uv[0]; stack use in WASM.

## Results of the merged version
Bytes at equal work against the version before shapes, 358 tiles, speed and effort together:

| setting | 1 | .9 | .8 | .7 | .6 | .5 | .35 | 0 |
|---|---|---|---|---|---|---|---|---|
| maps | +.01 | -.07 | -.04 | -.03 | +.03 | +.09 | -.26 | -.66 % |
| kartverket | +.01 | -.10 | +.01 | +.02 | -.03 | +.07 | -.81 | -1.50 % |
| Kodak | 0 | -.16 | +.04 | +.10 | +.21 | +.07 | -1.29 | -2.26 % |

At equal modelled time, 28 tiles, settings 1/.8/.6/.4/0: maps +.03/-.08/-.05/-.24/-.88 %, Kodak +.09/-.68/-.29/-1.09/-2.84 %.
58 maps not used for fitting, settings 1/.8/.6/.5/0: +.01/-.05/+.06/+.12/-.63 %.
- Slowest over fastest setting in modelled ms: maps 7.3 to 15.2, Kodak 11.7 to 27.1, nve-steep 2.4 to 3.1. In work: maps 9.4 to 19.4, Kodak 15.7 to 35.3.
- 1:4 shapes: without them at effort 0, Kodak +.23, kartverket +.12, maps +.04 %. They cost .1 KB. 8x4 is worth .55 % on kartverket but
  costs Kodak .20 %.
- Known losses at .5: ngi +.39, bas +.24 %. Cause: errors in the forecast move work between tiles.
- When comparing slow settings, give the reference settings such as .28, .2, .13 and .06 too. A straight line between .4 and 0
  makes the candidate look better than it is.

## Ideas left for 30x on maps (now 15x)
Percentages are for maps. Most promising first; none of these is merged in 9f02195e.
1. 64x64 transforms and 64x32, 32x64, 64x16, 16x64.
2. Wiener restoration: estimated -.5 to -2 % at .5.
3. Pricing the early stop of the partition search: -.2 to -.37 % at equal work.
4. Smooth chroma modes; needs the chroma modes of the neighbours to be tracked.
5. Angles, slopes and more transform types inside shapes.
6. Trying the whole block beside a split that has already won.
7. Refit of the further_* yields now that shapes compete for the same price.
Not worth doing: AB partitions (three-way splits). A study with libaom gave about .1, 0 and .3 %.
