// Single-purpose AVIF still-image encoder for map tiles (libaom, all-intra).
// SPDX-License-Identifier: BSD-2-Clause
#ifndef FMAVIF_H
#define FMAVIF_H
#include <stddef.h>
#include <stdint.h>

enum fmavif_matrix {
  FMAVIF_MATRIX_IDENTITY = 0, // GBR coding (CICP MC 0), 4:4:4 only
  FMAVIF_MATRIX_BT709 = 1,
  FMAVIF_MATRIX_BT601 = 6,
};

typedef struct fmavif_params {
  int quality;        // 0..100, libavif scale (quantizer = ((100-q)*63+50)/100)
  int alpha_quality;  // 0..100; 100 = lossless alpha
  int speed;          // libaom cpu-used, 0..9
  int matrix;         // enum fmavif_matrix
  int subsample;      // 0 = 4:4:4, 1 = 4:2:0
  int tune_screen;    // AV1E_SET_TUNE_CONTENT screen
  int intrabc;        // AV1E_SET_ENABLE_INTRABC (only meaningful with screen)
  int palette;        // -1 default, else AV1E_SET_ENABLE_PALETTE
  int sharpness;      // AOME_SET_SHARPNESS 0..7
  int deltaq_mode;    // -1 default, else AV1E_SET_DELTAQ_MODE
  int chroma_deltaq;  // -1 default, else AV1E_SET_ENABLE_CHROMA_DELTAQ
  int aq_mode;        // -1 default, else AV1E_SET_AQ_MODE
  int tune;           // AOME_SET_TUNING: 0 psnr, 1 ssim (default, as libavif), -1 libaom default
  int cdef;           // -1 default, else AV1E_SET_ENABLE_CDEF
  int ctl[32];        // extra libaom controls as (AV1E_* id, value) pairs, experiments only
  int nctl;           // number of ints used in ctl (2 per control)
  int keep_ratio;     // 0 = always return AVIF; else return 0 (keep original)
                      // unless AVIF <= original_bytes * keep_ratio / 100
} fmavif_params;

// Defaults are the shipped configuration (speed 7, screen tuning, no IntraBC, PSNR tuning, CDEF on,
// BT.601 full range, 4:4:4, lossless alpha). The other fields exist for the native research CLI only;
// the WASM build exposes quality, alpha quality and keep ratio.
void fmavif_default_params(fmavif_params *p);

// Encodes a w x h RGBA8 image (stride = 4*w). On success returns the AVIF
// size and sets *out (owned by the library until the next call / fmavif_free).
// Returns 0 when keep_ratio rejects the result (original is smaller enough),
// and a negative value on error.
long fmavif_encode(const uint8_t *rgba, int w, int h, const fmavif_params *p,
                   long original_bytes, uint8_t **out);
void fmavif_free(void);

#endif
