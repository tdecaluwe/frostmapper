# Film frames against SVT-AV1: the method

Question: how close in size, at equal quality, does the three-price encoder come to SVT-AV1 presets 4, 3 and 2 on film material, and in how much time?

## Frames
`film.lst` lists 60 single frames (`get_film.py DIR` fetches them, for research only: never commit, publish or send on a frame, a crop or an encoded copy).
`tune`: 40 frames to work with. `held`: 20 frames, for final checks only, never to tune on. The 29 frames of `kit/frames.lst` are held out too.
Every frame is another shot, and none is a shot of `kit/frames.lst`. Some productions appear in more than one set with different scenes.
Live action first, then animation and grain; SD to 1080p, four in 4K. 4K sources are otherwise halved, which halves their noise.

## Input
Both encoders get the same 8-bit 4:2:0 planes: those this encoder makes from the RGB frame under TINY_420 (BT.601, full range). SVT-AV1 gets them as
`<name>.yuv`. So the conversion plays no part, and quality is measured on the coded planes.

## SVT-AV1
- v4.3.0 (e3d63405, November 2026), built from source with its own defaults (gcc, release, link-time optimisation), called in process by `svt_driver.c`.
- As avifenc would call it: one handle per picture, still-picture mode (`avif` = 1, so all intra), CRF, one thread (`level_of_parallelism` 1).
- `tune` 1 (PSNR). Off: film grain synthesis, variance boost, quantisation matrices, sharpness, luminance bias, AC bias. These are its defaults with
  tune 1. `aq-mode` stays at 2 and does nothing here: it needs lookahead, which all-intra coding has not (checked: the same files with 0).
- Two times: as shipped (up to AVX-512 on this machine), and limited to SSE4.2 (`asm`), since this encoder ships as WebAssembly with 128-bit SIMD.
  The files are the same.

## This encoder
- The bench build of the kit (`kit/bench.sh`): native code of the WebAssembly SIMD paths, up to SSE4.2. Speed and effort at the same setting.
- 4:2:0 through `TP_SUBSAMPLE=420`.

## Measures
- Size: the AV1 data, without container and temporal delimiter (an AVIF container is 270 bytes for either).
- Quality: PSNR of the decoded planes (dav1d) over all stored samples, so Y : Cb : Cr = 4 : 1 : 1.
- Eight qualities each: 4 to 88 here, CRF 62 to 8 there, which are the same quantiser steps. The size difference is the mean difference of log size over the
  PSNR range both curves cover, with monotone cubic interpolation, counted where the reference has .05 to 2 bits per pixel. Averages over frames are
  plain means, so each frame counts the same. Never at equal quality settings.
- Time: CPU time of the process, on one fixed core with nothing else running, encoders interleaved frame by frame, the fastest of the repeats. SVT's contains
  making and freeing its handle, as in avifenc; reading the file is outside for both. Ratios are means of log ratios at the same quantiser step.
- Work counts and modelled time are for tuning only.

## Use
    python3 get_film.py WORK/clips
    cc -O2 -flto -I SVT/Source/API svt_driver.c SVT/Bin/Release/libSvtAv1Enc.a -lm -lpthread -o WORK/svtdrv
    python3 film.py encode WORK/runs WORK/clips/tune.txt tip WORK/tip 1,0.8,0.5,0.25,0 4,16,28,40,52,64,76,88
    python3 film.py encode WORK/runs WORK/clips/tune.txt svt svt:WORK/svtdrv 6,4,3,2 8,15,22,30,38,46,54,62
    python3 film.py compare WORK/runs svt@4 tip@0.5 --list WORK/clips/tune.txt --clips
    python3 film.py time WORK/time.jsonl WORK/clips/tune.txt 76/15,52/30,28/46 3 2 tip=WORK/tip@1,0.5,0 svt=svt:WORK/svtdrv@6,4,3,2 svt128=svt:WORK/svtdrv:sse4_2@4,2
