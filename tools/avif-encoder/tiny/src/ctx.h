// Entropy-coding context (adaptive CDFs) used by the tiny AV1 intra encoder. All members are uint16_t
// arrays in libaom's "inverse CDF + counter" layout, so the struct can be initialised from a flat table.
// Each field is listed once as X(name, leading dimensions, row width); the list gives both the struct and the row
// shapes that unpack the stored defaults (defaults.h keeps rows without their closing 0 and counter).
// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_CTX_H
#define TINY_CTX_H
#include <stdint.h>
typedef uint16_t cdf_t;

#define MODE_CTX(X)  /* mode-info CDFs */ \
  X(kf_y, [5][5], 14) X(uv, [2][13], 15) X(partition, [20], 11) X(skip, [3], 3) X(angle_delta, [8], 8) \
  X(cfl_sign, , 9) X(cfl_alpha, [6], 17) X(intra_ext_tx, [3][4][13], 17) X(pal_y_size, [7], 8) X(pal_uv_size, [7], 8) \
  X(pal_y_color, [7][5], 9) X(pal_uv_color, [7][5], 9) X(pal_y_mode, [7][3], 3) X(pal_uv_mode, [2], 3) \
  X(tx_size, [4][3], 4)  /* intra tx_depth: [max tx size cat][ctx] */
#define COEF_CTX(X)  /* coefficient CDFs (depend on base_q_idx bucket) */ \
  X(txb_skip, [5][13], 3) X(eob_extra, [5][2][9], 3) X(dc_sign, [2][3], 3) X(eob16, [2][2], 6) X(eob32, [2][2], 7) \
  X(eob64, [2][2], 8) X(eob128, [2][2], 9) X(eob256, [2][2], 10) X(eob512, [2][2], 11) X(eob1024, [2][2], 12) \
  X(base_eob, [5][2][4], 4) X(base, [5][2][42], 5) X(br, [5][2][21], 5)

#define CTX_FIELD(name, dims, w) cdf_t name dims[w];
typedef struct { MODE_CTX(CTX_FIELD) } ModeCtx;
typedef struct { COEF_CTX(CTX_FIELD) } CoefCtx;
#undef CTX_FIELD
// {rows, row width} of every field, in struct order
#define MODE_SHAPE(name, dims, w) {sizeof(((ModeCtx *)0)->name) / sizeof(cdf_t) / (w), w},
#define COEF_SHAPE(name, dims, w) {sizeof(((CoefCtx *)0)->name) / sizeof(cdf_t) / (w), w},
static const uint16_t mode_shape[][2] = {MODE_CTX(MODE_SHAPE)}, coef_shape[][2] = {COEF_CTX(COEF_SHAPE)};
#undef MODE_SHAPE
#undef COEF_SHAPE
#endif
