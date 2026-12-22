# Kinks on bas and kv-grey (source 5a2f7ee, three-price build)

Deliverables: `final.diff` (applies to the repo with `patch -p1`, includes regenerated av1.c), `src_final/`, `bench_final`.
"Own slope" = cells compared with the tile's own bytes-per-dB slope; "fixed" = 0.08/dB. "Matched" = size at equal work units.

## Causes

1. **bas_ice q90 (loss grows as speed drops) and the bas_ice q80 dip at s0.6: encoder fault, fixed.**
   The encoder's own cost rises (8929 -> 9332), so this is a bad decision, not a mismatch. Forcing options shows it: the
   block-local options 129/130 cost 9517-9538 against 8860 for option 127. Disabling only their learned 16x16 split stop
   restores 127's result. That score contains the unscaled cost (proportional to lambda), so at high quality it stops
   blocks whose children pay; it also ignores both prices. Slow speeds use these options more, hence the kink.
   Fix: under three-price, block-local options rely on the measured, priced split stop only.
2. **bas_coast q80 (and q90; dev bas_edge/bas_coast): encoder fault, fixed.**
   The cost before the loop filters improves with effort (277.7 -> 260.9), but the decoded error does not follow: pre-filter
   MSE .1127, decoded .1273. Filter strengths were predicted from quality and content only, and more effort leaves fewer
   skipped blocks, so more area is filtered. Fix (`filter_pick.hpp`): run the finished reconstruction through the decoder's
   deblocking (off/on) and five CDEF strengths on up to 112 coded cells, and write the strengths with the least squared
   error into the header. No extra bytes. Predicted luma MSE equals decoded MSE where checked (all cells measured).
3. **kv-grey: mostly measurement artefact, not changed.** The fixed .08/dB is about twice these tiles' slope (.037-.064).
   Speed moves the tile along its own rate curve, which the fixed slope scores as a loss. With own slopes no kv-grey dev
   cell drops >1 % (5 % with the fixed slope, both before and after). Example coast q50: monotone, fixed shows -2.6 %.
   Left over: coast q70, a small real dip (1.8 % before, 1.4 % after), not explained.
4. **kv-grey_city s1..s0.85 bunched: work floor.** Work and bytes are (nearly) identical there (q50: 772554 units at s1 and
   s.95, 778030 at s.9), so the encoder has nothing cheaper to buy. Not a kink; not changed.

## Held-out worst drop below a faster speed (own slope), before -> after
bas_coast q80 7.6 -> 1.2 %; bas_ice q90 4.0 -> 0.3 %; bas_ice q80 1.1 -> 0.5 %;
bas_ice q70 1.0 -> 1.1 %; kv-grey_coast q70 1.8 -> 1.4 %; kv-grey_coast q60 0.8 % after (before: <=0.1 %);
kv-grey_city q90 0.1 -> 0.5 %. Mean worst drop: bas 1.21 -> 0.34 %, kv-grey 0.20 -> 0.27 %.

## 119 map tiles, q50/70/80/90 x s1/.8/.6/.4
F vs P   own slope: size work matched drop >1% <-1% | fixed: size matched drop >1%
  ALL          -0.63   +3.9  -0.47  -0.00  0.1% 13.5% |  -0.68  -0.51  -0.01  0.1%
  bas          -2.77   +4.9  -2.49  -0.07  0.0% 40.0% |  -2.64  -2.37  -0.09  0.0%
  ch-relief    -0.25   +2.3  -0.21  +0.00  0.0%  1.9% |  -0.25  -0.22  -0.00  0.0%
  ch-winter    -0.55   +5.5  -0.39  +0.01  0.0% 15.0% |  -0.49  -0.33  +0.01  0.0%
  ign          -0.71   +5.3  -0.39  +0.02  0.0% 24.4% |  -0.56  -0.25  -0.00  0.0%
  ign-ortho    -0.48   +6.6  -0.48  -0.00  0.0% 12.5% |  -0.71  -0.71  -0.00  0.0%
  ign-slopes   -0.44   +2.2  -0.19  +0.00  0.0%  6.2% |  -0.86  -0.54  -0.01  0.0%
  kartverket   -0.90   +4.1  -0.74  +0.01  0.6% 25.0% |  -0.91  -0.74  +0.00  0.6%
  kv-grey      -0.11   +1.5  -0.03  -0.00  0.0%  0.6% |  -0.26  -0.16  +0.01  0.0%
  ngi          -0.46   +4.2  -0.25  +0.01  0.0% 16.2% |  -0.59  -0.37  +0.00  0.0%
  nve-steep    +0.00   +1.0  +0.01  +0.01  0.0%  0.0% |  +0.00  +0.03  +0.01  0.0%
  otm          -0.35   +4.2  -0.14  -0.02  0.0%  8.1% |  -0.35  -0.12  -0.02  0.0%
  q50          -0.27   +4.4  -0.10  -0.00  0.2%  3.8% |  -0.28  -0.10  -0.01  0.2%
  q70          -0.83   +4.0  -0.68  -0.00  0.0% 16.0% |  -0.76  -0.60  -0.01  0.0%
  q80          -0.82   +3.8  -0.66  -0.01  0.0% 18.7% |  -0.98  -0.81  -0.01  0.0%
  q90          -0.60   +3.6  -0.42  +0.00  0.0% 15.5% |  -0.71  -0.52  -0.01  0.0%
  s0.4         -0.67   +2.4  -0.47  -0.00  0.2% 12.8% |  -0.71  -0.51  -0.01  0.2%
  s0.6         -0.66   +3.0  -0.47  -0.00  0.0% 13.2% |  -0.69  -0.51  -0.01  0.0%
  s0.8         -0.62   +4.6  -0.47  -0.00  0.0% 12.6% |  -0.66  -0.51  -0.01  0.0%
  s1           -0.57   +5.7  -0.47  -0.00  0.0% 15.3% |  -0.65  -0.51  -0.01  0.0%
  swisstopo    -0.47   +5.2  -0.24  +0.00  0.0% 10.6% |  -0.48  -0.23  -0.00  0.0%
  worst bas_mountain_9_235_244_png/q90/s0.6:+0.5 bas_ice_9_258_238_png/q80/s0.4:+0.5 ch-winter_city_16_34322_2295/q80/s1:+0.6 bas_mountain_9_235_244_png/q90/s1:+0.6 bas_mountain_9_235_244_png/q90/s0.4:+0.7 bas_mountain_9_234_245_png/q90/s0.4:+0.7 bas_mountain_9_234_244_png/q90/s1:+0.7 kartverket_mountain_16_34177/q50/s0.4:+1.3
  best  bas_edge_9_254_265_jpeg/q70/s0.4:-25.2 bas_edge_9_254_265_jpeg/q70/s0.6:-25.2 bas_edge_9_254_265_jpeg/q70/s0.8:-23.7 bas_edge_9_254_265_jpeg/q80/s0.4:-20.6 bas_edge_9_254_265_jpeg/q80/s0.6:-20.6 bas_edge_9_254_265_jpeg/q80/s0.8:-19.6

## Kodak crops (69), q40/60/80 x s1/.7/.4
KF vs KP   own slope: size work matched drop >1% <-1% | fixed: size matched drop >1%
  ALL          -0.40   +6.1  -0.18  +0.00  0.5% 13.5% |  -0.14  +0.07  +0.00  0.3%
  kodak        -0.40   +6.1  -0.18  +0.00  0.5% 13.5% |  -0.14  +0.07  +0.00  0.3%
  q40          -0.14   +6.9  +0.19  +0.00  0.5%  6.8% |  -0.07  +0.23  +0.00  0.0%
  q60          -0.44   +6.0  -0.23  +0.00  1.0% 15.0% |  -0.17  +0.02  +0.00  1.0%
  q80          -0.63   +5.4  -0.50  +0.00  0.0% 18.8% |  -0.19  -0.06  +0.00  0.0%
  s0.4         -0.38   +2.7  -0.18  +0.00  1.4% 13.5% |  -0.13  +0.07  +0.00  1.0%
  s0.7         -0.38   +5.9  -0.18  +0.00  0.0% 11.1% |  -0.14  +0.07  +0.00  0.0%
  s1           -0.45   +9.6  -0.18  +0.00  0.0% 15.9% |  -0.17  +0.07  +0.00  0.0%
  worst kodim24_512_256/q60/s0.7:+0.8 kodim17_256_512/q80/s0.7:+0.8 kodim18_256_0/q80/s1:+0.8 kodim07_512_256/q80/s0.4:+0.9 kodim04_256_0/q60/s0.4:+0.9 kodim24_512_256/q40/s0.4:+1.1 kodim08_256_256/q60/s0.4:+1.4 kodim24_512_256/q60/s0.4:+1.4
  best  kodim03_0_256/q80/s1:-11.8 kodim03_0_256/q80/s0.7:-11.7 kodim03_0_256/q80/s0.4:-11.3 kodim02_0_256/q80/s1:-5.5 kodim02_0_256/q80/s0.4:-5.5 kodim02_0_256/q80/s0.7:-5.5

## Held-out 26 tiles, 6 qualities x 11 speeds (run once, at the end; base reproduces irq_P/tp_s.jsonl exactly)
Hfinal vs Hbase   own slope: size work matched drop >1% <-1% | fixed: size matched drop >1%
  ALL          -0.53   +4.0  -0.35  -0.05  0.2% 10.8% |  -0.57  -0.38  -0.04  0.2%
  bas          -3.43   +5.1  -3.15  -0.87  0.0% 40.2% |  -3.14  -2.91  -0.88  0.0%
  ch-relief    -0.21   +2.2  -0.14  +0.00  0.0%  3.8% |  -0.22  -0.17  -0.03  0.0%
  ch-winter    -0.58   +5.1  -0.35  +0.03  0.0% 25.0% |  -0.55  -0.32  +0.03  0.0%
  ign          -0.42   +6.1  -0.05  -0.06  0.0%  8.3% |  -0.32  +0.07  -0.04  0.0%
  ign-ortho    -0.41   +6.7  -0.38  -0.07  0.0%  9.8% |  -0.60  -0.56  -0.10  0.0%
  ign-slopes   -0.35   +2.3  -0.06  +0.04  0.0%  2.3% |  -0.71  -0.36  +0.14  0.0%
  kartverket   -0.23   +3.6  -0.03  +0.09  1.5%  0.8% |  -0.22  -0.02  +0.10  1.5%
  kodak        +0.02   +6.0  +0.19  -0.01  0.0%  0.0% |  +0.02  +0.17  -0.02  0.0%
  kv-grey      -0.06   +2.3  +0.04  +0.07  0.8%  0.0% |  -0.12  -0.03  +0.01  0.8%
  ngi          -0.52   +3.9  -0.34  +0.10  0.0% 31.8% |  -0.75  -0.56  +0.19  0.0%
  nve-steep    +0.00   +0.9  +0.00  +0.00  0.0%  0.0% |  +0.00  +0.00  +0.00  0.0%
  otm          -0.29   +3.4  -0.08  +0.02  0.0%  2.3% |  -0.32  -0.10  +0.01  0.0%
  q40          -0.35   +4.4  -0.14  -0.03  0.0% 17.8% |  -0.31  -0.12  -0.03  0.0%
  q50          -0.20   +4.3  +0.01  +0.03  0.3%  2.1% |  -0.22  -0.01  +0.02  0.3%
  q60          -0.21   +4.1  -0.05  +0.08  0.7%  3.1% |  -0.27  -0.11  +0.09  0.7%
  q70          -0.37   +3.9  -0.23  +0.01  0.0% 11.2% |  -0.47  -0.31  +0.00  0.0%
  q80          -0.59   +3.8  -0.44  -0.26  0.0% 12.2% |  -0.73  -0.57  -0.20  0.0%
  q90          -1.49   +3.8  -1.27  -0.13  0.0% 18.2% |  -1.42  -1.20  -0.15  0.0%
  s0           -0.57   +1.8  -0.35  -0.05  0.0% 12.2% |  -0.58  -0.38  -0.04  0.0%
  s0.2         -0.58   +1.9  -0.35  -0.05  0.0% 12.8% |  -0.59  -0.38  -0.04  0.0%
  s0.4         -0.57   +2.4  -0.35  -0.05  0.0% 10.9% |  -0.60  -0.38  -0.04  0.0%
  s0.5         -0.54   +2.6  -0.35  -0.05  0.6% 10.9% |  -0.56  -0.38  -0.04  0.6%
  s0.6         -0.59   +3.3  -0.35  -0.05  0.0% 10.9% |  -0.62  -0.38  -0.04  0.0%
  s0.7         -0.56   +4.2  -0.35  -0.05  0.0%  9.6% |  -0.58  -0.38  -0.04  0.0%
  s0.8         -0.55   +5.0  -0.35  -0.05  0.6% 10.9% |  -0.57  -0.38  -0.04  0.6%
  s0.85        -0.53   +5.4  -0.35  -0.05  0.6% 10.9% |  -0.55  -0.38  -0.04  0.6%
  s0.9         -0.50   +5.8  -0.35  -0.05  0.0%  9.6% |  -0.54  -0.38  -0.04  0.0%
  s0.95        -0.45   +6.0  -0.35  -0.05  0.0% 10.3% |  -0.52  -0.38  -0.04  0.0%
  s1           -0.44   +6.2  -0.35  -0.05  0.0%  9.6% |  -0.52  -0.38  -0.04  0.0%
  swisstopo    -0.44   +5.1  -0.23  +0.01  0.0% 15.9% |  -0.44  -0.23  +0.01  0.0%
  worst ch-relief_forest_15_17029_11/q80/s0.4:+0.5 ngi_city_16_33558_21982_png/q90/s0.4:+0.6 kartverket_forest_16_34906_1/q70/s0.4:+0.6 ign_forest_16_32603_23778_pn/q60/s0.95:+0.6 ch-relief_forest_15_17029_11/q40/s0.5:+0.8 kartverket_forest_16_34906_1/q50/s0.5:+1.1 kartverket_forest_16_34906_1/q60/s0.85:+1.1 kv-grey_coast_16_35149_15716/q60/s0.8:+1.4
  best  bas_coast_9_257_265_jpeg/q90/s0:-26.6 bas_coast_9_257_265_jpeg/q90/s0.2:-26.6 bas_coast_9_257_265_jpeg/q90/s0.4:-26.6 bas_coast_9_257_265_jpeg/q90/s0.5:-26.6 bas_coast_9_257_265_jpeg/q90/s0.6:-26.6 bas_coast_9_257_265_jpeg/q90/s0.7:-26.6

## Cost
The pick costs about 6 M instructions per tile: +4.9 % at q70 s1, +2.5 % at q90 s.6 (callgrind, 14 tiles). Its work units were
calibrated to that (+5.2 % / +2.7 %). It is a fixed cost, so it weighs most at s1 and is not bought through the budget.
wasm: +6.4 kB gzip in the three-price module (115686 -> 122097).

The learned-stop fix alone is neutral on average (matched +0.01 %, 0.3 % of cells >1 % worse); the pick gives the gain.

## Checks
- Without -DTINY_THREE_PRICE: native output identical to plain_repo (22 images x q50/80/100 x 2 speeds); wasm file identical.
- Three-price wasm equals native, 8 tiles x q70 x s1/.6. Valgrind clean on 4 images; bounds traps clean on 14 tiles.
- src_final regenerates its own av1.c.

## Tried, not proposed
- Learned stop off for all options: matched -0.09 %, but ign-slopes +.31, ch-relief/otm +.18, 2.8 % of cells >1 % worse.
- Score normalised by lambda (-0.02 %), split bias 8 (+.02 %), exact-RGB targets: no use.

## Not verified
- Wall-clock time, native or browser (instructions and work units only). ASan/UBSan (runtime missing here).
- Sizes against libaom. SSIM or visual effect: the pick minimises squared error and may change perceived sharpness.
- The option prices were not refitted. The cause of the kv-grey_coast q70 dip. Kodak below s.4 and maps below s.4 (dev set).
- The CDEF strengths and the 112-cell sample were chosen on these dev tiles and Kodak; only the held-out tiles are independent.
