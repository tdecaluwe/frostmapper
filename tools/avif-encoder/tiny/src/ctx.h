// Entropy-coding context (adaptive CDFs) used by the tiny AV1 intra encoder. All members are uint16_t
// arrays in libaom's "inverse CDF + counter" layout, so the struct can be initialised from a flat table.
// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_CTX_H
#define TINY_CTX_H
#include <stdint.h>
typedef uint16_t cdf_t;

typedef struct {  // mode-info CDFs
  cdf_t kf_y[5][5][14];
  cdf_t uv[2][13][15];
  cdf_t partition[20][11];
  cdf_t skip[3][3];
  cdf_t angle_delta[8][8];
  cdf_t cfl_sign[9];
  cdf_t cfl_alpha[6][17];
  cdf_t intra_ext_tx[3][4][13][17];
  cdf_t pal_y_size[7][8];
  cdf_t pal_uv_size[7][8];
  cdf_t pal_y_color[7][5][9];
  cdf_t pal_uv_color[7][5][9];
  cdf_t pal_y_mode[7][3][3];
  cdf_t pal_uv_mode[2][3];
  cdf_t tx_size[4][3][4];          // intra tx_depth: [max tx size cat][ctx]
} ModeCtx;

typedef struct {  // coefficient CDFs (depend on base_q_idx bucket)
  cdf_t txb_skip[5][13][3];
  cdf_t eob_extra[5][2][9][3];
  cdf_t dc_sign[2][3][3];
  cdf_t eob16[2][2][6];
  cdf_t eob32[2][2][7];
  cdf_t eob64[2][2][8];
  cdf_t eob128[2][2][9];
  cdf_t eob256[2][2][10];
  cdf_t eob512[2][2][11];
  cdf_t eob1024[2][2][12];
  cdf_t base_eob[5][2][4][4];
  cdf_t base[5][2][42][5];
  cdf_t br[5][2][21][5];
} CoefCtx;
#endif
