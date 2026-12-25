// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_FRAME_FILTERS_HPP
#define TINY_FRAME_FILTERS_HPP

#include <stdlib.h>
#include "marginal_curve.hpp"
#include "wasm_codegen.h"

namespace tuning {

// The frame's deblocking level and CDEF setting follow from the quantizer alone. They leave the least total size at equal
// PSNR on map tiles and photo crops without a layer paying for the others; from qindex 175 up the deblocking level was
// fitted on film frames too, which agree. Between the fitted points they are
// interpolated; a tie stays with the coarser one. Deblocking ends at qindex 18: below it, even level 1 blurs what is
// coded nearly exactly.
struct FrameFilters { int loop, damping, primary, secondary, chroma_primary, chroma_secondary; };   // secondary: header code
TINY_TP_SIZE inline FrameFilters frame_filters(int qindex) {
  static constexpr int8_t fitted[][6] = {   // qindex 250, 225, ... 0
    {56, 6, 15, 3, 7, 1}, {48, 6, 15, 3, 7, 1}, {30, 6, 15, 3, 7, 1}, {15, 6, 15, 2, 3, 1}, {12, 6, 6, 2, 3, 1}, {9, 6, 4, 1, 2, 0}, {6, 5, 2, 1, 1, 0},
    {4, 4, 1, 1, 1, 0}, {1, 4, 0, 1, 1, 0}, {1, 4, 0, 0, 0, 1}, {-1, 4, 0, 0, 0, 1},
  };
  const int at = qindex > 250 ? 0 : qindex < 1 ? 249 : 250 - qindex, i = at / 25, t = at % 25;
  const auto mix = [&](int k) {
    const int rise = (fitted[i + 1][k] - fitted[i][k]) * t;
    return fitted[i][k] + (rise + (rise > 0 ? 10 : -10)) / 25;
  };
  return {mix(0) > 0 ? mix(0) : 0, mix(1), mix(2), mix(3), mix(4), mix(5)};
}

} // namespace tuning
#endif
