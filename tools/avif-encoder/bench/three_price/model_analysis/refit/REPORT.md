# Refit loses on ign-slopes: working report

## Setup checks
- `oooo` (old tables rebuilt) = f3 byte for byte, 180/180 ign-slopes cells. `nnnn` (plain refit) = bench_B3: +0.109 % overall, ign-slopes +2.26 % size / -5.7 % work.

## 1. Which part of the refit (swap test, encoder, ign-slopes, 180 cells; objective vs f3)
| replaced by the refit | objective |
|---|---|
| all | +1.687 |
| r0 only / w0 only | +0.030 / +0.007 |
| dr only (savings) | -0.209 |
| dw only (work) | **+2.009** |
| all but dw | -0.213 |

The better savings help; the more accurate option WORK does the damage. New search: cheapest ladder option costs +29..+62 % whole-encode work on
these tiles, the old tables say +7..+34 %.

## 2. Why accurate work hurts: the heavy-tile tilt
At s >= 0.7 ign-slopes sits on the price ceiling and the tilt lifts it a further 2.6 octaves at s1 (e -145 -> -103).
Tilt off (TP_HEAVY_TILT_Q16=0): refit minus old falls from +1.687 to +0.442 (own slope +0.602 -> +0.072).

## 3. Modelled work priced without beta
three_price.hpp's header says rho dR + mu beta dW; the code uses mu dW. Adding beta: old -0.012, refit +0.109 -> +0.055 (all 119).

## 4. Calibration target includes the alpha frame
Alpha and container are constant per tile (within 2 bytes across q). ign-slopes: 37 % of bytes, 37 % of work; the encoder applies the model to the colour frame only.

## 5. The ceiling had the same bias
Ceiling 3 octaves = 1 % bytes per 8 % MODELLED work. With option work under-stated about 2x the old tables really bought up to about 1:16. True tables
stop at 1:8, short of the 1:10 the objective uses. TP_CEILING_SIXTEENTHS 53 = 1:9.9 states that rate.

## 6. Tilt x tables x ceiling (119 tiles, beta priced; objective / own-slope objective vs f3; s1 effort CV)
| ceiling, tilt | old tables | refit | refit on colour frame only |
|---|---|---|---|
| 1:8, full (f3 setting) | -0.012/-0.015 | +0.055/-0.021 | +0.091/+0.007 (CV .56) |
| 1:8, none | -0.085/-0.046 (CV .76) | -0.107/-0.088 (.73) | -0.091/-0.081 (.73) |
| 1:10, full | -0.013/-0.013 | +0.033/-0.019 (.57) | - |
| 1:10, half | -0.052/-0.027 (.67) | **-0.040/-0.054 (.62)** | -0.022/-0.041 (.60) |
| 1:10, none | -0.064/-0.025 (.75) | -0.104/-0.069 (.74) | -0.107/-0.071 (.74) |
f3 itself: CV .60. The refit beats the old tables whenever the tilt is off; under the tilt the old tables' error partly cancelled it.
Tilt with mandatory work excluded from the excess (_bm runs) = tilt off in practice; dropped.
Colour-only fit (calib_c.py, w/alpha.json) with own slope, tilt off, 1:8: -0.003/-0.098. No clear gain; not adopted.

## 7. Fix (src_final, final.diff)
Plain refit tables (tabB, budgets kept), options priced at beta x mu, ceiling 1:10, tilt half (price rises with the square root of the excess).
Full screen -0.040 / -0.054 (rt_finalb). Check on 156 calibration tiles outside the screen, at q50/70/90: -0.107 / -0.112, tilt off -0.180 / -0.135
(settings not chosen there, but both old and new tables were fitted on these tiles).
Without TINY_THREE_PRICE: 81 encodes byte-identical. Not checked: wasm build, instruction counts, held-out tiles.

## Files
build.sh, mix.py (table swaps), rt.py (run/compare), val.py, cv.py, calib_c.py (colour-only fit), trace.sh; results w/*.jsonl and ../../vs/rt_*.jsonl.

## Per layer, final against f3 (size % / work % / objective); plain refit's objective in brackets
bas -0.03/-1.7/-0.20 (-0.13); ch-relief -0.04/-1.7/-0.21 (-0.29); ch-winter +0.04/+1.2/**+0.16** (+0.12); ign -0.13/+1.0/-0.04 (-0.01);
ign-ortho 0.00/+0.8/+0.08 (+0.05); ign-slopes -0.04/+0.6/+0.02 (+1.69); kartverket -0.09/+0.5/-0.04 (+0.02); kv-grey -0.12/+0.6/-0.06 (-0.05);
ngi -0.21/+1.5/-0.06 (+0.02); nve-steep +0.03/+1.6/**+0.19** (+0.17); otm -0.31/+1.6/-0.16 (-0.15); swisstopo -0.15/+0.1/-0.14 (-0.12).
By objective ch-winter and nve-steep miss the 0.1 limit through extra work; by size every layer is within +0.04. Most of both is already in the plain refit.
Against the baseline at equal work ign-slopes does not improve: 49 -> 53 % losing cells (own slope 60 -> 60).
The bench_* binaries and trace sources were deleted; build.sh rebuilds variants from src_R (BASE=src_final for the fix; the ablation macros TP_BETA_PRICE,
TP_TILT_MANDATORY and TP_TRACE existed only in the deleted experiment source).
