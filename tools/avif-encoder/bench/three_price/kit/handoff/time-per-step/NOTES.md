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
