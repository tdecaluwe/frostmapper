// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_PHOTO_POLICY_HPP
#define TINY_PHOTO_POLICY_HPP

#include <stdlib.h>
#include "tune.hpp"

namespace tuning {

struct LocalContent {
  float texture, natural, sparse, relief, pressure, active;

  // Every region has a small vote so fully flat frames can be averaged.
  double filter_weight() const { return active + 1.0 / 64; }

  float prediction_share() const { return natural + (1 - natural) * relief; }
};

// A single CDEF preset costs no block indices. Interpolate in AV1 qindex
// space and round only when writing the integer frame syntax.
struct PhotoFilters {
  double loop, chroma_loop, primary, chroma_primary, secondary, chroma_secondary, damping_minus_3;

  void add(const PhotoFilters &screen, const PhotoFilters &photo, const LocalContent &cell) {
    // Smooth shaded relief needs less filtering than text and line work.
    const auto blend = [&](double line, double shaded, double picture) {
      const double base = line + cell.relief * (shaded - line);
      return base + cell.natural * (picture - base);
    };
    const double weight = cell.filter_weight();
    loop += weight * blend(screen.loop, .75 * screen.loop, photo.loop);
    chroma_loop += weight * blend(screen.chroma_loop, .75 * screen.chroma_loop, photo.chroma_loop);
    // Keep the fine-quality reduction in whole strength units. Scaling
    // it by 1/12 would round it away on smooth shaded surfaces.
    const double shaded_primary = screen.primary > 12 ? screen.primary / 12
                                  : Ramp{0, 1, {11, 12}}(screen.primary);
    primary += weight * blend(screen.primary, shaded_primary, photo.primary);
    chroma_primary += weight * blend(screen.chroma_primary, 0, photo.chroma_primary);
    secondary += weight * blend(screen.secondary, screen.secondary / 3, photo.secondary);
    chroma_secondary += weight * blend(screen.chroma_secondary, 0, photo.chroma_secondary);
    damping_minus_3 += weight * cell.natural * photo.damping_minus_3;
  }
};

// Fade the screen strengths around the old high-quality breakpoints.
// No extra chroma deblocking fields at the very fine end.
inline PhotoFilters screen_filters(int q, double feedback, double best) {
  const double loop = (8 - 4 * best) * Ramp{0, 1, {20, 52}}(q)
                    * (1 - .5 * feedback * Ramp{1, 0, {52, 64}}(q));
  const double primary = Ramp{0, 1, {40, 64}}(q);
  const double secondary = Ramp{0, 1, {16, 52}}(q);
  const double boost = 4 * feedback * Ramp{0, 1, {112, 140}}(q);
  const double y = primary * (12 - 2 * feedback * Ramp{1, 0, {56, 84}}(q)) + boost;
  return {loop, loop, y < 15 ? y : 15, 6 * primary + boost,
          3 * secondary, 2 * secondary, 0};
}

inline PhotoFilters photo_filters(int q, double texture) {
  struct Point { int q, loop, uv_loop, y, uv, secondary, damping; };
  static constexpr Point curve[] = {
    {  0,  0,  0,  0,  0, 0, 0},
    { 20,  0,  0,  0,  0, 0, 0},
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
  return {mix(lo.loop, hi->loop) * retain, mix(lo.uv_loop, hi->uv_loop),
          mix(lo.y, hi->y) * retain, mix(lo.uv, hi->uv),
          mix(lo.secondary, hi->secondary), mix(lo.secondary, hi->secondary),
          mix(lo.damping, hi->damping)};
}

// Sample two neighbouring differences per 8x8 cell. The 256-bin colour
// sketch estimates repetition without building a full image histogram.
template <class Planes, unsigned Count>
[[gnu::noinline]] inline void measure_content(const Planes &src, LocalContent (&out)[Count]) {
  constexpr unsigned columns = sizeof(src[0][0]) / 64;
  static_assert(Count == columns * (sizeof(src[0]) / sizeof(src[0][0]) / 64));
  float score[Count], relief[Count], soft_steps[Count], diffuse[Count], chroma_energy[Count];
  uint64_t occupied[Count][4]{};
  for (unsigned i = 0; i < Count; ++i) {
    const int x = (i % columns) * 64, y = (i / columns) * 64;
    unsigned distinct = 0, steps = 0, strong = 0;
    unsigned gradient = 0, soft = 0, flat = 0, neutral = 0, gray = 0;
    unsigned chroma_sq_sum = 0;
    for (int r = y + 3; r < y + 64; r += 8) for (int c = x + 3; c < x + 64; c += 8) {
      const int l = src[0][r][c], u = src[1][r][c], v = src[2][r][c];
      const unsigned h = (l * 0x9E3779B1u ^ u * 0x85EBCA6Bu ^ v * 0xC2B2AE35u) >> 22;
      occupied[i][(h >> 6) & 3] |= uint64_t(1) << (h & 63);
      int chroma = abs(u-128) + abs(v-128);
      chroma_sq_sum += chroma * chroma;
      neutral += chroma < 4 ? 4-chroma : 0;
      int variation = 0;
      for (int k = 0; k < 2; ++k) {
        const int row = r+k, col = c+1-k;
        const int dy = abs(l-src[0][row][col]);
        const int uv = abs(u-src[1][row][col]) + abs(v-src[2][row][col]);
        steps += dy >= 1 && dy <= 3;
        strong += dy > 32 ? (dy < 64 ? dy-32 : 32) : 0;
        variation += dy + uv;
        gradient += dy < 32 ? dy : 32;
        const int gentle = dy < 8 ? 24 : dy < 32 ? 32-dy : 0;
        soft += gentle * (uv == 0 ? 0 : uv < 4 ? 6 : uv < 10 ? 10-uv : 0);
        gray += dy > 0 ? gentle : 0;
      }
      flat += variation == 0;
    }
    // Give small chroma changes on gentle gradients more weight than
    // hard edges or constant fills. Near grey, luma steps carry the signal.
    const double color = soft / (128.0 * 24 * 6);
    const double mono = gray / (128.0 * 24);
    const double activity = gradient / 128.0;
    score[i] = float(Ramp{0,1,{0,1}}(color + neutral / 256.0 * (.8 * mono - color)
               - 1.6 * flat / 64.0) * Ramp{0,1,{1,3}}(activity));
    out[i].texture = float(Ramp{0,1,{4,20}}(activity));
    for (auto mask : occupied[i]) distinct += __builtin_popcountll(mask);
    // A dense ramp and unstructured noise both need many colours,
    // but neither benefits from additional large-block searches.
    diffuse[i] = float(Ramp{0,1,{40,50}}(distinct) *
                       (Ramp{1,0,{1,3}}(activity) + Ramp{0,1,{.18,.34}}(strong / 4096.0)));
    out[i].active = (64 - flat) / 64.f;
    soft_steps[i] = steps / 128.f;
    chroma_energy[i] = chroma_sq_sum / 64.f;
    relief[i] = float(neutral / 256.0);
    out[i].pressure = float(Ramp{0,1,{.025,.10}}(strong/4096.0) * Ramp{1,0,{.13,.30}}(color)
                             * Ramp{0,1,{30,48}}(distinct));
  }
  for (unsigned i = 0; i < Count; ++i) {
    // A bounded 3x3 neighbourhood stabilizes the estimate. A distant
    // change cannot switch the other end of the image to another policy.
    double sum = 0, count_colors = 0, shade = 0;
    uint64_t bins[4]{};
    double slopes = 0, contrast = 0, chroma_sq_sum = 0;
    int count = 0;
    for (int dy = -1; dy <= 1; ++dy) for (int dx = -1; dx <= 1; ++dx) {
      const unsigned x = i % columns + dx, y = i / columns + dy;
      if (x >= columns || y >= Count / columns) continue;
      sum += score[y * columns + x];
      for (int j = 0; j < 4; ++j) bins[j] |= occupied[y*columns+x][j];
      chroma_sq_sum += chroma_energy[y * columns + x];
      shade += relief[y*columns+x];
      slopes += soft_steps[y*columns+x];
      contrast += __builtin_fabsf(score[i] - score[y*columns+x]);
      ++count;
    }
    for (auto mask : bins) count_colors += __builtin_popcountll(mask);
    // A small colour sample can miss detail. Apply the full shortcut to
    // very sparse palettes, but discount ambiguous evidence quadratically.
    const float sparse = float(Ramp{1, 0, {12, 30}}(count_colors));
    out[i].sparse = sparse * sparse;
    const double neutral_weight = Ramp{0,1,{.86,.93}}(shade/count);
    const double soft = slopes / count;
    // A few coloured edges can coexist with continuous shading. A
    // mean square of 16 to 25 corresponds to RMS chroma of 4 to 5.
    // Fade their relief contribution as colour excursions get stronger.
    const double chroma_weight = Ramp{1, 0, {16, 25}}(chroma_sq_sum / count);
    const double shading = Ramp{0, 1, {.07, .16}}(soft) * chroma_weight;
    out[i].relief = float(neutral_weight * Ramp{0,1,{.01,.07}}(soft) +
                          (1 - neutral_weight) * shading);
    diffuse[i] *= float(Ramp{0,1,{128,156}}(count_colors));
    out[i].relief += (1 - out[i].relief) * diffuse[i];
    out[i].pressure *= float(Ramp{0,1,{128,176}}(count_colors)) * (1 - diffuse[i]);
    // Smoothstep suppresses weak evidence of dense high-contrast detail
    // while preserving the full rate penalty in consistently busy regions.
    out[i].pressure *= out[i].pressure * (3 - 2 * out[i].pressure);
    const double local = sum/count;
    out[i].natural = float(Ramp{0,1,{.28,.45}}(.3 * score[i] + .7 * local) * Ramp{0,1,{96,144}}(count_colors));
    // Limit expensive palette trials and residual bits at transitions
    // between line work and continuous tone.
    out[i].pressure += (1 - out[i].pressure) * .40f * out[i].natural * float(Ramp{0,1,{.10,.22}}(contrast / count));
    out[i].pressure += (1 - out[i].pressure) * .75f * out[i].natural *
                       float(Ramp{0,1,{112,144}}(count_colors)) *
                       float(Ramp{0,1,{.04,.16}}(score[i]-local));
  }
}

struct PhotoSearch {
  float share, large, stop_eob;
};

// Prefer a 32px prediction when coarse quantization leaves few details.
// Smooth 16px blocks with a short coefficient scan rarely justify four
// child trials. In busy regions keep comparing 16px against 8px.
inline PhotoSearch photo_search(int q, double speed, double texture, double confidence) {
  const double share = confidence * Ramp{1, 0, {.51, .56}}(speed) * Ramp{0, 1, {16, 40}}(q);
  const double coarse = Ramp{0, 1, {76, 182}}(q);
  return {float(share), float(share * coarse * (1 - .55 * texture)),
          float((5 + 22 * coarse) * (1 - .75 * texture))};
}

} // namespace tuning
#endif
