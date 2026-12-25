# The gap to SVT-AV1 presets 3 and 2 at .1 to .4 bits per pixel: where it comes from

Encoder 2a78d244 at setting 0, SVT-AV1 4.3.0, 4:2:0, tuning frames only, size at equal PSNR in percent (method: `film/README.md`). Nothing here is built.
Bands by SVT's bits per pixel. 40 frames: +2.4 / +.8 % against preset 3 at .1-.2 / .2-.4, preset 2 is 1.6 / 1.2 % smaller still. The tables below use 16 of
them, of which 13 to 16 reach the band; standard error of the means against SVT about .5, between our own variants .1 to .2.

## In-loop filters are the gap
Both encoders with the same filters, against preset 3:

| filters in both | .02-.1 | .1-.4 |
|---|---|---|
| none | +2.2 | -.2 |
| deblocking | +2.7 | +.4 |
| and CDEF | +3.5 | +1.4 |
| and the Wiener filter (as shipped) | +5.2 | +1.8 |

So blocks, modes, transforms and quantisation together are level with preset 3 from .1 bits per pixel on. Below that 2 % remain besides the filters.

## Causes
| cause | gain on film, .1-.4 | on tiles | how known |
|---|---|---|---|
| Wiener taps are coded for every 64x64 block (18 to 26 bits); one set per 256x256 pays far more often | -1.2 to -1.7 more than today's units | -.9/-.6/-.2/-.1 at quality 20/40/60/80 (50 opaque tiles, 4:4:4) | simulated |
| the price of a bit is raised per superblock by content (`rate_weight`, +40 to 48 % on three of four frames looked at); one price 1.2 times the base is better | -.65 (.02-.1: -1.1) | -.29/-.11 at .8, low/high quality, with 3.7/1.6 % less work; -.2 at 0 | encoded |
| deblocking too weak, CDEF's strengths too high for film | -.9 before the Wiener filter, -.2 after today's | +.2 to +.3: the maps pay | encoded |
| CDEF by superblock (claude/avif-film-tools) | -.3, but +1.2 below .1, where it lacks the newer deblocking | see there | encoded |
| no transform split inside blocks of 32x32 and 64x64 | -.95 / -.6 at .1-.2 / .2-.4; below .1 -1.35 to -1.85 | not measured | forced in ours, exact streams, 40 frames; work not charged (the session on rates below .1) |
| filter intra is never chosen on film at setting 0 | SVT loses .5 without it; `claude/avif-film-tools` found -.1 per block size in ours for 7 % work | not measured | SVT with it off |

The gains overlap in part and were not all measured together: do not simply add them.

Not a cause: chroma's share. At equal size our U and V are .3 to .4 dB lower and luma up to .1 higher, with filters or without; without them the sum is level with preset 3 (+.01 dB,
`planes.py`), and quantising chroma 6 steps finer or coarser changes the size by -.05 / +.1 %. At equal luma PSNR the gap looks smaller for that reason only.

Not causes: strength of the coefficient refinement (.88: +.2, 1.12: 0), chroma quantiser (-6: -.05, +6: +.1). SVT's lead of preset 2 over 3 (1.4 %) is its deeper search.

- The Wiener simulation: least squares per unit, taps rounded to what can be coded, 26 / 18 bits for luma / chroma. On SVT's own files without the filter it gives -.94 / -1.39 % at
  two rates, SVT really gets -1.02 / -1.36. On ours with 64x64 units it gives -.24, really -.29.
  The gain by unit size at quality 40: 64 -.24, 128 -1.58, 256 -1.99. With the filter strengths changed too: -.86 for those and -1.23 for the filter.
- `oracle.py` patches filter strengths into the finished file's header and measures every 64x64 block. Choosing CDEF by block adds .1 to .2 % to one good table at quality 28 and 40,
  .7 at 52, nothing at 16. Choosing the deblocking by block among four strengths (borders ignored, one bit): -.6 / -.8 / -.35 at quality 28 / 40 / 52.
- `Noise_Ocean` (+5.7, a noisy sky of 2 to 4 KB) codes noise SVT leaves out; the uniform price takes it to +.4.
- mapterhorn z12_2130_1457 at quality 20 falls off a cliff in its curve with the uniform price (+14.7 % in a six-quality average); over 22 qualities it is -.2 %.

## What it would take
Units of 256x256: the taps stand in the stream before the unit's first superblock, but are known after its last. The sums for the fit can be added up superblock by superblock, so no
picture has to be kept; the notes of `restore.inc` (symbols waiting to be coded) would hold up to four rows of superblocks. Its time is not measured.

## Scripts
`knobs.py` adds the switches (X_LF, X_CP, X_CS, X_LR, X_RW, X_LAM, X_RQ, X_UVQ, X_ABS ..) to a copy of the source; `gap.py`, `perframe.py` compare runs of `film.py`; `oracle.py`,
`orx.py` filter strengths by block; `wien.py`, `wtile.py` the Wiener simulation on frames and tiles. Paths at their heads are those of the session that wrote them.
