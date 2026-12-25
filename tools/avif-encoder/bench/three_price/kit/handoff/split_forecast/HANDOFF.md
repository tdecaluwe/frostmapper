# The split forecast: how to refit it, what was tried

Code: `decide_block` in `body5.inc` (after a block is coded whole), `SplitReturn`, `split_log2`, `residual_shape`, `split_floor` and
`SplitLoop` in `three_price.hpp`, coefficients in `three_price_split.inc`. A split is tried when forecast saving x bias x in-image
correction beats price x forecast work, and the share it promises of the block's own cost passes `split_floor`.

## Refitting

1. `split_logs.sh SRC tiles.txt logs1` for all sizes, then `split_logs.sh SRC all.txt logs4 10,20,40,60,80,95 "1 .8 .5 .25" 4` for 64x64.
2. `python3 bench/three_price/fit_split.py logs1/log1_* logs4/log4_*`, then `sh tiny/build_av1.sh`.
3. Refit after every change of the work weights: the work of a block is an input, and work is half of the ratio.

**The numbers in the tree do not come from one such run.** 8x8 and the content inputs of 16x16 and 32x32 were fitted on 103 tiles plus 40 crops of film
and game frames (qualities 10/20/40/80 and 20/40/60/80, settings 1/.8/.5/.25), 64x64 on all 364 tiles and 20 frames, and the
residual's shape on later logs of the first set (settings 1/.8/.5), on top of the coefficients already there. The script does the same two
steps on one set of logs; that was tested to run, not to be as good. Compare a refit in real encodes before taking it.
Three tiles are too few even for a trial run: a size at which no split saves anything stops the fit.
The test tiles include the 103, so gains on them are partly gains on the training set.

Then set by encodes, not by the fit: `split_bias_sixteenths` 28, `split_bias64_sixteenths` 12, the floor, the loop's constants.
The biases stay outside the forecast: inside it, the 64x64 one taught the in-image loop that splits disappoint, which cost
Minecraft 1.9 % and Dota 2 2.6 %.

## Judging

- Real encodes only. Offline scores on held-out pictures overstate: a light look forecast at .18 % gave .07 %.
- Per picture, not only per layer: averages hid single pictures 12 % worse. A picture flagged by six qualities needs `dense.py` with 18
  before it counts as a loss: of some 20 so flagged, two were over .5 %.
- Watch PSNR at q80 to q95 at settings .5 and 0 on nve-steep: a missed split costs up to 12 dB there for 3 % of the bytes.

## What helped

- Poisson regression with log link instead of a fit to the splits tried only.
- Logs at low qualities and all settings; 64x64 from many more pictures (a tile has 16): else single tiles up to 14 % worse.
- Price of work as an input at 64x64 only: what the quarters then spend follows from it.
- Dropping blocks above 2 bytes per pixel, whose cost is a penalty: 60 of them outweighed all others.
- Residual's shape at 16x16 and 32x32, fitted on top. Fitted together, 13 tiles instead of 8 were over 1 % worse at setting 1.
- Counting splits in a row that saved nothing, per size and only against blocks like them, in content and in error left.
  One count for all blocks saved more work but refused the few splits that mattered.
- The floor: 2 % of the block's cost where work is dear, .5 % from 2^-15 bytes per unit on, falling with the price below 2^-20.

## What did not

- Spread of the content between quarters or sixteenths; palette and end of block at 64x64; number of colours.
- Boosted trees on all inputs: .1 to .2 % at most offline, of up to 1.2 % for a perfect choice. The rest is not in these inputs.
- A light look at the quarters, bought near break-even: best of five modes by transformed difference (offline only: a loss at setting
  1, nothing at .8); DC and one DCT with estimated bits as in SVT (built: -.07/-.08 % at .8, 0 at 1 and .5).
- Small blocks teaching the 64x64 loop: ngi tiles 2.6 % worse at .8. Other priors than n / (n + 4) for the loop: no clear gain.

## Open

- 8x8 has no residual shape. 32x32 on film and 64x64 rest on few pictures.
- nve-steep z15_17172_9543 at .8 takes 50 % more work than without this forecast, for the same files.
