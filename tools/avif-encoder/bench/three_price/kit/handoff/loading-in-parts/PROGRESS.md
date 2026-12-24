# Progress (paused)

## Step 2, the clean build: works, committed
- `tiny/split_wasm.py` (161 lines, was 222), `tiny/build_parts.sh`, loader in `src/fmavif.js` (`later`, `loadLater()`, `complete: true`) and
  `src/worker.js`, guide `tiny/PARTS.md` (step 3, first version). It replaces `prototype.patch`: no `fm_parts` any more, the later part's data sets the flag.
- Sizes by `gzip -9`: first 128747, later 10265, together 139012; single module 137343. (The study's 128.5 KB was Python's zlib; same bytes otherwise.)
- Ordinary and single three-price module byte-identical to before.
- `sh bench/test_parts.sh` passes: 54 encodes with both parts equal the single module's, 18 of them differ with the first part alone; 54 files
  of the first part decoded, lossless and transparency exact; Chromium: two workers, files equal before and after the part arrives;
  re-attached after a trap and a dropped instance; a part of another build is refused; the script stops at everything unknown.
- `test_speed_curve.mjs` passes on the ordinary, single and first module. Memory of the first module equals the single one's, 82.75 MB at 4096x2304.
- First part alone, native with `-DTINY_PARTS=0`, `size_check` against libaom: 3075 encodes up to 130 pixels, 0 failures.
Not done: `size_check` for the larger and extreme sizes (stopped, no result), time per encode with two parts against the single module
on this version, Firefox and Safari.

## Step 1, the ablation: NOT finished, no conclusion yet
At setting 0 one encode takes about a minute with `--ir`, so everything at modelled time would take hours. The method now: equal work on all 364 tiles
(native, about a minute per setting), and `--ir` on a subset only for the modelled time per unit of work of each mask, to turn equal
work into equal time. `scripts/ablation.sh` runs it; it was stopped after a small part and its results were not kept. Then compare with
`eqt.py -w`, with the work of each mask scaled by its time per unit against mask 0.
What else moves to the later part is open until then. `tiny/PARTS.md` quotes the earlier study for the first part alone (no loss at 1 to .8, equal settings).

## Pick up here
1. `kit/setup.sh WORK`, a tree with `ablation.patch` on 9f02195e (it does not apply on top of the clean build), `kit/bench.sh` to `S/work/abl`,
   `tiles/ir8.txt`, then `scripts/ablation.sh S`. 2. Compare, recommend, report. 3. The open checks above.
