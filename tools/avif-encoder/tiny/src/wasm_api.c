// Public freestanding WebAssembly entry points for Tiny.
// SPDX-License-Identifier: BSD-2-Clause
#include "wasm_runtime.inc"

EXPORT long fm_encode_tuned(const uint8_t *rgba, int w, int h, int quality, int alpha_quality,
                            double speed) {
  return wasm_encode_tuned(rgba, w, h, quality, alpha_quality, speed, NULL);
}
#ifdef TINY_WIDE_LOSSLESS
EXPORT long fm_encode_lossless(const uint8_t *rgba, int w, int h, double speed, int color) {
  return wasm_encode_lossless(rgba, w, h, speed, color, NULL);
}
#endif

// fm_grey_mono(1): code grey tiles (R = G = B everywhere) as monochrome AV1 (smaller; the decoder must support 4:0:0 AVIF)
EXPORT void fm_grey_mono(int on) { tiny_grey_mono(on); }
#ifdef TINY_THREE_PRICE
// fm_by_effort(1): fm_encode_tuned reads its setting as effort (one price for work), 0: as speed (one amount of work)
EXPORT void fm_by_effort(int on) { tiny_by_effort(on); }
#endif
EXPORT uint8_t *fm_result(void) { return last_out; }
EXPORT void fm_release(void) { last_out = 0; top = 0; }
