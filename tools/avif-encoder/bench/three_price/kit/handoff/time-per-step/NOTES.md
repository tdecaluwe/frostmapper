# Time per step: the same files in less time

Base 4af283d7. Two changes so far, every file identical (1 244 encodes: 91 tiles, 19 film crops, settings 1 to 0), ordinary build unchanged.

Real WASM time (kit/time_layouts.py, q 30 and 60, 6 tiles and 2 film crops, two runs each):

| | 1 | .8 | .5 | 0 |
|---|---|---|---|---|
| tiles | -1.0 / (-.7) | (-1.7 / -1.5) | -4.2 / -4.2 | (-7.9 / -6.1) |
| film | (-.9 / -.7) | (-6.2 / -2.9) | (-5.3 / -5.3) | (-6.6 / -5.6) |

In brackets: the control was off by more than .4 %, so the sign is certain and the size is not. Three-price gzip 159 089 -> 159 375.

1. `coefficient_rate()` (levels of rectangles and line transforms) walks as `rdoq()` does: packed scan word, packed levels, a table for the price of the end. Half the time per coefficient on replayed blocks of every size.
2. `rect_code()` stores levels and finds the end in vector lanes.

**For the refit:** the counted charge of refined levels (`rdoq_coef`, `txb_coef`) is one price for squares and rectangles. Rectangles were the dearer ones and no longer are.

## Where the time goes (V8 profile, two film crops / six tiles, share of the time before the changes)

| | film .5 | film 0 | tiles .5 | tiles 0 |
|---|---|---|---|---|
| refining levels, squares | 7 | 8 | 17 | 13 |
| refining levels, rectangles and lines | 8 | 11 | 6 | 12 |
| prediction | 10 | 10 | 7 | 8 |
| `rect_code` itself | 6 | 8 | 3 | 5 |
| quantising squares | 7 | 6 | 8 | 6 |
| rectangle transforms (`rect_turn`) | 5 | 6 | 2 | 4 |

Everything else is below 4 % each. There is no single hot spot left.

Work per pixel of the image (q 30): transformed 63 / 138 / 60 / 119 times, predicted 159 / 432 / 126 / 294 times, in the order of the columns.

## Repeated work: little to win

Same input seen before in the same image, share of the pixels or coefficients: refinement 2 to 12 %, transforms 4 to 14 %, predictions 13 to 24 %. Reusing all of it for nothing would save 4 to 5 %; looking it up costs part of that.

## Tried and dropped (all measured on inputs captured from real encodes and replayed in V8)

- Refinement without branches for levels 0 to 2: 1.2 to 2 times slower than `rdoq()`, though half the levels are 0 and a third are 1 in no order.
- Refinement of a whole diagonal in vector lanes: 1.5 to 1.9 times slower on 4x4 and 8x8, equal on 16x16 and 32x32. It also differed in 2 of 24 files; not looked into.
- Prediction in 16-bit instead of 32-bit lanes: within 10 % either way for most directions, 1.5 times slower for angles above 180.
- Leaving a refinement early when its cost passes the rival: not tried. The offers learn from the final cost, so the files would change.

`same_files.mjs` compares two builds byte for byte and times them. On this machine separate runs differ by 20 %: judge a step only with both builds in one process.

## Skipping blocks whose residual is too small to pay: the log

Native build, 30 tiles (ir28.txt) and 3 film crops, q 10 30 60 90, only calls of `code_plane_once` and `rect_code` that get past today's test ("every coefficient quantises to zero").
Bound: squared error <= lambda x (cheapest rate of a coded block - rate of a skipped one), the cheapest from the current costs over all ends and last levels, with one sign.
"Ends at 0": the full calculation finds no level worth coding. Time is the share of these two functions.

| | calls | end at 0: calls, time | bound catches: calls, time | 2x bound: calls (of them coded) | 4x | 8x |
|---|---|---|---|---|---|---|
| film luma, .5 | 693 k | 22.6, 8.4 % | 8.3, 2.1 % | 14.3 (.6) % | 20.2 (8.2) % | 25.2 (18.7) % |
| film chroma, .5 | 261 k | 35.9, 23.2 % | 15.0, 6.9 % | 27.3 (6.6) % | 40.0 (17.8) % | 52.1 (29.6) % |
| film luma, 0 | 1 550 k | 23.9, 7.9 % | 7.6, 1.6 % | 13.3 (.6) % | 19.1 (8.9) % | 24.4 (19.6) % |
| film chroma, 0 | 707 k | 48.0, 30.3 % | 24.7, 10.7 % | 37.9 (4.3) % | 50.8 (12.6) % | 63.1 (22.2) % |
| tiles luma, .5 | 2 819 k | 14.4, 6.4 % | 3.3, .8 % | 6.0 (.4) % | 9.1 (5.8) % | 12.7 (17.8) % |
| tiles chroma, .5 | 1 098 k | 31.1, 21.4 % | 11.1, 5.1 % | 19.4 (4.5) % | 29.5 (13.6) % | 40.5 (23.4) % |
| tiles luma, 0 | 5 287 k | 14.8, 5.5 % | 2.9, .6 % | 5.5 (.5) % | 8.6 (6.5) % | 12.1 (19.1) % |
| tiles chroma, 0 | 2 409 k | 36.7, 23.6 % | 14.8, 6.4 % | 23.6 (3.4) % | 33.3 (10.9) % | 43.9 (19.8) % |

- The bound is never wrong: no caught call was coded, in 15.4 million calls.
- Of the whole encoding time, at 1 / .5 / 0: calls that end at 0 take 4.4 / 5.0 / 5.8 % on film and 2.2 / 3.9 / 4.1 % on tiles. That is the most any such test can save directly.
  The bound catches 1.0 / 1.4 / 1.6 % on film and .2 / .7 / .7 % on tiles. (Clock reads included, so a little too high.)
- It works on squares of 4x4 in luma (7.1 % of the calls) and on chroma up to 256 pixels (8 to 19 %). On luma rectangles and from 8x8 up it catches 1 % or less, on 32x32 nothing.
- It would not leave the files alone as it is: a skipped calculation is not counted as work and the offers do not learn from it.

## No transform where it cannot pay (built)

Two tests, `already_lost()` and `residual_hopeless()`: what was coded before the block already costs as much as the rival; or
the residual's squared error is below what the cheapest coded block costs beyond a skipped one.

- Size at equal counted work at 1 / .8 / .5 / 0: 364 tiles (q10-95) -.02 -.04 -.03 -.02 %, 29 film frames (q20-70) -.03 -.11 -.03 -.09 %.
  No picture over +1 %. Seven single qualities of 11,900 over +3 % at the same setting (worst +6.0 %), as many as far below.
- Counted work at the same setting: tiles -.2 -.3 -.5 -1.4 %, film -.3 -.8 -1.3 -3.2 %.
- Instructions (native, 8 tiles, q20): +.16 % at 1, -1.3 % at .5. WASM time at 1 on 16 tiles: +.6 % beside a control of +.1 %;
  the other settings could not be timed, the machine was disturbed.
- Learning of the other trials (yield relative to its start, end of each superblock): finishing, merge and type trials within
  5 % of before, number of trials within 3 %. The mean yield of the split trial on film rose (3.6 to 4.8 at .5, 3.1 to 3.9 at 0), its count did not.
- Dropped: the same as a priced offer above the bound, forecast from the distance to it. At most .08 % more gain below setting 1,
  but +.24 % size on 91 tiles and +2.6 % on 3 film crops at 1 (extrapolated: its work lies below that of setting 1).
- Beware of filling tables for a cheap test: the bound of every size and context per superblock cost 1 % at setting 1.

Later cut to one test of 190 bytes gzip, on chroma and 4x4 luma squares only, with one level of 1 as the cheapest coded block:
fewer instructions than the version above (16 tiles, q30: -.7 % at 1, -1.8 % at .5; 3 film crops -1.3, -1.8 %). `already_lost()` brought nothing.
Against the tip at equal counted work, 1 / .8 / .5 / 0: 364 tiles -.02 -.03 -.01 -.01 %, 29 film frames -.02 -.19 -.09 -.03 %; no picture over
+1 %, two single qualities over +3 % at the same setting (+4.1, +3.7 %). Real time: no difference at 1; 3 film crops at .5 -1.3 % beside a control of -.3 %.

## Fewer transforms: nothing to leave out

Every transform of 30 tiles and 3 film crops logged (q 10 30 60 90), with its time and the bits it saved against the best so far.
Transforms with their refinement take 22 / 48 / 50 % of the time on tiles at 1 / .5 / 0, on film 28 / 43 / 46 % (logging included).

- No type or size never wins. The later types of a block win 5 to 50 % of their calls. Going price, from size and work between
  two settings: about .03 (tiles) and .015 (film) bits per 1000 cycles at .5, .004 at 0. The later types save .2 to 5 on tiles
  and .1 to 2.3 on film: 10 to 100 times the price. Savings are against the best so far, so part of them does not last.
- Below or near the price: identity and one-axis transforms in rectangles on film (0 to .1), 2.6 % of the transform time at .5.
  An offer of their own, learned per picture: film -.04 % size at .8 and .5, tiles 0, setting 0 unchanged (there everything
  is bought), 176 bytes. Dropped.
- Repeats: 13 to 18 % of the calls at .5 and 0 (5 to 7 % at 1) transform a residual that was there before, same place and type. They take
  2.7 to 4.4 % of the time at .5 and 0. A memo of the finished levels up to 16x16, by a hash of the residual: instructions -1.0 % on
  tiles at .5, but +.7 to +.9 % at 1; on film no clear gain. Dropped.
