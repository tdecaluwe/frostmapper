// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SOURCE_HPP
#define TINY_SOURCE_HPP

#include "av1.h"

namespace tuning {

// Visits the source in 64x64 blocks, raster order: visit(pixel, stride, x, y, width, height) with `pixel` at (x, y) and,
// away from the frame's edges, readable one pixel further up and left. Stops early when a visit returns false.
template<class Visit>
inline void visit_blocks(const tiny_source *source, const Visit &visit) {
  static uint8_t pixels[65][65 * 4];
  for (int y = 0; y < source->height; y += 64) for (int x = 0; x < source->width; x += 64) {
    const int width = source->width - x < 64 ? source->width - x : 64, height = source->height - y < 64 ? source->height - y : 64;
    const int left = x > 0, above = y > 0;
    source->read(source->context, x - left, y - above, width + left, height + above, pixels[1 - above] + 4 * (1 - left), sizeof pixels[0]);
    if (!visit((const uint8_t *)pixels[1] + 4, int(sizeof pixels[0]), x, y, width, height)) return;
  }
}

} // namespace tuning
#endif
