// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_PHOTO_POLICY_HPP
#define TINY_PHOTO_POLICY_HPP

#include "tune.hpp"

namespace tuning {

// A single CDEF preset costs no block indices. Interpolate in AV1 qindex
// space and round only when writing the integer frame syntax.
struct PhotoFilters {
  int loop, chroma_loop, primary, chroma_primary, secondary, damping_minus_3;
};

inline PhotoFilters photo_filters(int q, double texture) {
  struct Point { int q, loop, uv_loop, y, uv, secondary, damping; };
  static constexpr Point curve[] = {
    {  0,  0,  0,  0,  0, 0, 0},
    { 24,  1,  2,  0,  0, 0, 0},
    { 52,  2,  4,  1,  1, 0, 1},
    { 76,  4,  6,  2,  2, 0, 1},
    {100,  6,  9,  3,  3, 1, 2},
    {128, 10, 12,  4,  4, 1, 2},
    {176, 26, 26,  8,  7, 2, 3},
    {228, 58, 52, 13, 10, 3, 3},
    {255, 63, 63, 15, 12, 3, 3},
  };
  const Point *hi = curve + 1;
  while (q > hi->q) ++hi;
  const Point &lo = hi[-1];
  const double t = double(q - lo.q) / (hi->q - lo.q);
  // Retain more detail in high-gradient photographs. Keep the chroma
  // curve independent of luma detail, especially near the fine end.
  const double retain = 1 - 0.22 * texture;
  const auto mix = [t](int a, int b) { return a + t * (b - a); };
  return {int(mix(lo.loop, hi->loop) * retain + .5),
          int(mix(lo.uv_loop, hi->uv_loop) + .5),
          int(mix(lo.y, hi->y) * retain + .5),
          int(mix(lo.uv, hi->uv) + .5),
          int(mix(lo.secondary, hi->secondary) + .5),
          int(mix(lo.damping, hi->damping) + .5)};
}

struct PhotoSearch {
  float share, large, stop_eob;
};

// Prefer a 32px prediction when coarse quantization leaves few details.
// Smooth 16px blocks with a short coefficient scan rarely justify four
// child trials. In busy regions keep comparing 16px against 8px.
inline PhotoSearch photo_search(int q, double speed, double texture, double confidence) {
  const double share = confidence * Ramp{1, 0, {.51, .56}}(speed) * Ramp{0, 1, {16, 40}}(q);
  const double coarse = Ramp{0, 1, {112, 208}}(q);
  return {float(share), float(share * coarse * (1 - .8 * texture)),
          float((4 + 16 * coarse) * (1 - .75 * texture))};
}

} // namespace tuning
#endif
