# The gap to SVT-AV1 presets 3 and 2 below .1 bits per pixel

Encoder 2a78d244 at setting 0, SVT-AV1 4.3.0 with its all-intra presets, 4:2:0, the 40 tuning frames, size at equal PSNR in percent (minus: smaller).
Bands by the reference's bits per pixel. The first level in 32x32 and 64x64 has since been built as a priced trial (`cut.inc`, end of `FIELD_RESULTS.md`); the rest is not. The other half of the analysis (filters, chroma, bit price, refinement; .1 to .4) is in
`handoff/svt_gap` on claude/avif-photo-part2; "one bit price" and "stronger deblocking, half CDEF" below are its switches.

## What closes the gap
Forced in ours by exhaustive trials, extra work not charged; PSNR from the decoded files, and the short exactness checks pass with the split. "Split" is below.

| against preset 3 | < .02 | .02-.05 | .05-.1 | .1-.2 | .2-.4 | .4-.8 |
|---|---|---|---|---|---|---|
| as it is | +9.8 | +5.7 | +3.5 | +2.5 | +1.7 | +1.35 |
| split in 32x32 and 64x64 | +7.6 | +3.7 | +2.1 | +1.55 | +1.2 | +1.1 |
| split in all squares | +7.3 | +3.3 | +1.7 | +1.1 | +.6 | +.6 |
| and one bit price, stronger deblocking, half CDEF | +6.9 | +2.4 | +.6 | +.1 | -.1 | +.4 |
| the same, against preset 2 | +9.4 | +5.1 | +2.6 | +1.7 | +1.1 | +1.3 |
| as it is, no filter in either | +9.5 | +4.4 | +1.0 | -.2 | -.35 | +.4 |
| split in all squares and one bit price, no filter in either | +6.6 | +1.5 | -.9 | -1.6 | -1.4 | -.1 |

## Causes
| cause | gain in ours, same bands | how known |
|---|---|---|
| no transform split in blocks of 32x32 and 64x64: luma in 2x2 or 4x4 transforms, one mode, each transform predicted from the ones before it | -2.2 / -1.85 / -1.35 / -.95 / -.6 / -.25 | forced |
| .. one level only (2x2) | -1.6 / -1.35 / -.95 / -.7 / -.4 / -.1 | forced |
| .. only the types an unsplit block tries at that setting | -1.6 / -1.3 / -.85 / -.5 / -.3 / -.1 | forced |
| .. 64x64 only | -1.3 / -.75 / -.25 / -.1 / 0 / 0 | forced |
| the same in 8x8 and 16x16, every mode and type by true cost | a further -.35 / -.35 / -.45 / -.5 / -.55 / -.5 | forced |
| the bit price raised per superblock by content; one price, 1.2 times the base | a further -.9 / -.75 / -.4 / -.05 / -.65 / -.2 on top of the split: the two add up | encoded |
| filter intra, never chosen on film | -.3 / -.4 / -.5 / -.5 / -.5 / -.5 at most | SVT with it off |
| 64x16 and 16x64 | -.65 / -.4 / -.05 / 0 | preset 2 with it off |

Not causes:
- Bit price: 1.15 times costs .3 to .65 %, 1.35 times 1 to 1.7 % (10 frames, with the per-superblock weight in place).
- Too few luma modes or types tried in unsplit blocks: every mode and type by true cost gains nothing below .2, and costs up to 1 % there (10 frames). With the split in
  all squares it costs 1.1 % at .02-.1 and gains .4 above .4. Choosing by true cost alone is short-sighted at low rates; why was not looked into.

Where the rest sits (10 frames, below .05, everything above switched on, bytes with SVT = 100): ours 105. Partitions 4.3 against 2.9, luma modes 8.8 / 7.4, chroma modes
3.7 / 2.9, Wiener taps 0 / .95; coefficients are level. 64x64 blocks cover 47 % against 56 %. So we still cut and vary more than SVT there; not confirmed by an experiment.
Below .02 some frames are 640 to 2,400 bytes, where little weighs much.

SVT itself with one tool off, for comparison (loss):

| off | < .02 | .02-.05 | .05-.1 | .1-.2 | .2-.4 | .4-.8 |
|---|---|---|---|---|---|---|
| preset 3: split in blocks with a side of 32 or 64 | 2.6 | 2.8 | 2.4 | 1.7 | 1.2 | .5 |
| .. second level only | .7 | .7 | .6 | .4 | .3 | .2 |
| .. types other than DCT in them | 1.6 | 2.0 | 1.8 | 1.2 | .9 | .4 |
| preset 3: split in blocks of 16 | .2 | .3 | .4 | .6 | .8 | .9 |
| preset 3: all types other than DCT | 2.0 | 2.8 | 3.3 | 3.2 | 3.2 | 3.5 |
| preset 3: rectangles of 64 / of 64 and 32 | 1.6 / 3.0 | .7 / 2.3 | .15 / 1.3 | 0 / .8 | 0 / .5 | 0 / .2 |
| preset 2: split in blocks with a side of 32 or 64 | 2.6 | 3.0 | 2.6 | 1.9 | 1.3 | .5 |

## What it would take
The writer, the contexts and `write_plane` need no new syntax: `blk_t::txsp` becomes a depth, and `eob4` / `tt4` grow from 8 to 16 entries. The search is the cost: exhaustive, the
split of 32x32 and 64x64 takes 2.1 to 2.5 times the time of setting 0. A forecast has to say where to try it. Not measured: tiles, other settings, module size, a cheap search.

## Files
`forced.patch`: apply in tools/avif-encoder of 2a78d244 (`patch -p1`), then `tiny/build_av1.sh`. Native research builds only (it reads the environment): K_CUT=1, 2 or 3 (depths),
K_CUTLVL=4 (64x64 only), K_CUTS=1 (8x8 and 16x16 too), K_CUTT=0 (only the types an unsplit block tries), K_CUT0=1 (unsplit blocks exhaustively too).
`svt_switches.patch`: SVT-AV1 4.3.0 with K_TXD64/32/16, K_R64/32/16, K_Q64, K_FI, K_TXT, K_TXTS from the environment. `band.py`: the tables, from runs of `film/film.py`.
