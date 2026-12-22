// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_LOCAL_CONTENT_HPP
#define TINY_LOCAL_CONTENT_HPP

#include <stdlib.h>
#include "marginal_curve.hpp"

namespace tuning {

struct LocalContent {
  float texture, gradient_weight, relief, pressure, active;
  // Shares of sampled 2x2 residuals in this superblock, followed
  // by the two means over the surrounding 3x3 superblocks.
  float fine_uv, fine_y, exact, uv_floor, exact_rate;

  // Every region has a small vote so fully flat frames can be averaged.
  double filter_weight() const { return active + 1.0 / 64; }

  // Rounding the input matters most when small chroma changes are
  // common and survive quantization. Allow for sampling uncertainty
  // above half the 64 samples (two standard errors at p = 1/2).
  float precision_share(int q, unsigned fine_chroma) const {
    const double t = Ramp{0, 1, {.625, .875}}(fine_chroma / 64.0 - exact);
    // Saturate smoothly as evidence grows. Keep the quality ramp
    // independent so the correction still vanishes at coarse steps.
    const double remaining = (1 - t) * (1 - t);
    return float((1 - remaining * remaining) * Ramp{1, 0, {64, 112}}(q));
  }

  // A larger predictor amortizes its mode bits across more pixels.
  // Prefer it when fine differences in both luma and chroma will
  // disappear under quantization even with smaller predictors.
  double merge_share() const {
    const double uv = .5 * (fine_uv + uv_floor) - exact_rate;
    return Ramp{0, 1, {.5, .7}}(uv) * Ramp{0, 1, {.4, .7}}(fine_y) * (1 - relief);
  }
};

// A single CDEF preset costs no block indices. Interpolate in AV1 qindex
// space and round only when writing the integer frame syntax.
struct FilterTargets {
  double loop, chroma_loop, primary, chroma_primary, secondary, chroma_secondary, damping_minus_3;

  // Move from the frame's own strengths towards the photographic ones where the content is continuous tone.
  // Shaded relief keeps the frame's strengths: they are already weak there.
  void add(const FilterTargets &frame, const FilterTargets &gradient, const LocalContent &cell) {
    const double weight = cell.filter_weight();
    const auto blend = [&](double a, double b) { return weight * (a + cell.gradient_weight * (b - a)); };
    loop += blend(frame.loop, gradient.loop);
    chroma_loop += blend(frame.chroma_loop, gradient.chroma_loop);
    primary += blend(frame.primary, gradient.primary);
    chroma_primary += blend(frame.chroma_primary, gradient.chroma_primary);
    secondary += blend(frame.secondary, gradient.secondary);
    chroma_secondary += blend(frame.chroma_secondary, gradient.chroma_secondary);
    damping_minus_3 += blend(frame.damping_minus_3, gradient.damping_minus_3);
  }
};

inline FilterTargets gradient_filters(int q, double texture) {
  struct Point { int q, loop, uv_loop, y, uv, secondary, damping; };
  static constexpr Point curve[] = {
    {  0,  0,  0,  0,  0, 0, 0},
    { 20,  0,  0,  0,  0, 0, 0},
    { 24,  1,  2,  0,  0, 0, 0},
    { 52,  2,  4,  1,  1, 0, 1},
    { 76,  4,  6,  2,  1, 0, 1},
    {100,  6,  9,  3,  2, 1, 2},
    {128, 10, 12,  4,  3, 1, 2},
    {176, 26, 26,  8,  7, 2, 3},
    {228, 58, 52, 13, 10, 3, 3},
    {255, 63, 63, 15, 12, 3, 3},
  };
  const Point *hi = curve + 1;
  while (q > hi->q) ++hi;
  const Point &lo = hi[-1];
  const double t = double(q - lo.q) / (hi->q - lo.q);
  // Retain more detail in areas with strong gradients. Keep the chroma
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
  float soft_density[Count], relief[Count], soft_steps[Count], diffuse[Count], chroma_energy[Count];
  uint64_t occupied[Count][4]{};
  for (unsigned i = 0; i < Count; ++i) {
    const int x = (i % columns) * 64, y = (i / columns) * 64;
    unsigned distinct = 0, steps = 0, strong = 0;
    unsigned gradient = 0, soft_uv = 0, flat = 0, neutral = 0, gray = 0;
    unsigned chroma_sq_sum = 0, fine_uv = 0, fine_y = 0, repeat = 0;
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
        soft_uv += gentle * (uv == 0 ? 0 : uv < 4 ? 6 : uv < 10 ? 10-uv : 0);
        gray += dy > 0 ? gentle : 0;
      }
      flat += variation == 0;
      // The mixed difference cancels linear ramps and repeated rows.
      // Sample adjacent luma pixels. Span two pixels for chroma so the
      // measurement still sees variation across interpolated samples.
      const auto residual = [&](int p) {
        const int h = p ? 2 : 1;
        return abs(src[p][r][c] - src[p][r+h][c] - src[p][r][c+h] + src[p][r+h][c+h]);
      };
      const int uv = residual(1) + residual(2);
      const int dy = residual(0);
      fine_uv += uv > 0 && uv <= 6;
      fine_y += dy > 0 && dy <= 16;
      repeat += (uv == 0 && dy == 0);
    }
    // Give small chroma changes on gentle gradients more weight than
    // hard edges or constant fills. Near grey, luma steps carry the signal.
    const double color = soft_uv / (128.0 * 24 * 6);
    const double mono = gray / (128.0 * 24);
    const double activity = gradient / 128.0;
    soft_density[i] = float(Ramp{0,1,{0,1}}(color + neutral / 256.0 * (.8 * mono - color)
               - 1.6 * flat / 64.0) * Ramp{0,1,{1,3}}(activity));
    out[i].texture = float(Ramp{0,1,{4,20}}(activity));
    for (auto mask : occupied[i]) distinct += __builtin_popcountll(mask);
    // A dense ramp and unstructured noise both need many colours,
    // but neither benefits from additional large-block searches.
    diffuse[i] = float(Ramp{0,1,{40,50}}(distinct) *
                       (Ramp{1,0,{1,3}}(activity) + Ramp{0,1,{.18,.34}}(strong / 4096.0)));
    out[i].active = (64 - flat) / 64.f;
    out[i].fine_uv = fine_uv / 64.f;
    out[i].fine_y = fine_y / 64.f;
    out[i].exact = repeat / 64.f;
    soft_steps[i] = steps / 128.f;
    chroma_energy[i] = chroma_sq_sum / 64.f;
    relief[i] = float(neutral / 256.0);
    out[i].pressure = float(Ramp{0,1,{.025,.10}}(strong/4096.0) * Ramp{1,0,{.13,.30}}(color)
                             * Ramp{0,1,{30,48}}(distinct));
  }
  for (unsigned i = 0; i < Count; ++i) {
    // Average raw measurements over a bounded 3x3 neighbourhood.
    // In particular, do not propagate decisions across rows or through
    // other neighbours' estimates.
    double uv = 0, repeat = 0, sum = 0, count_colors = 0, shade = 0;
    uint64_t bins[4]{};
    double slopes = 0, contrast = 0, chroma_sq_sum = 0;
    int count = 0;
    for (int dy = -1; dy <= 1; ++dy) for (int dx = -1; dx <= 1; ++dx) {
      const unsigned x = i % columns + dx, y = i / columns + dy;
      if (x >= columns || y >= Count / columns) continue;
      const unsigned j = y * columns + x;
      sum += soft_density[j];
      uv += out[j].fine_uv;
      repeat += out[j].exact;
      for (int b = 0; b < 4; ++b) bins[b] |= occupied[j][b];
      chroma_sq_sum += chroma_energy[y * columns + x];
      shade += relief[j];
      slopes += soft_steps[j];
      contrast += __builtin_fabsf(soft_density[i] - soft_density[j]);
      ++count;
    }
    for (auto mask : bins) count_colors += __builtin_popcountll(mask);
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
    out[i].gradient_weight = float(Ramp{0,1,{.28,.45}}(.3 * soft_density[i] + .7 * local)
                                  * Ramp{0,1,{96,144}}(count_colors));
    out[i].uv_floor = uv / count;
    out[i].exact_rate = repeat / count;
    // Limit expensive palette trials and residual bits at transitions
    // between line work and continuous tone.
    out[i].pressure += (1 - out[i].pressure) * .40f * out[i].gradient_weight * float(Ramp{0,1,{.10,.22}}(contrast / count));
    out[i].pressure += (1 - out[i].pressure) * .75f * out[i].gradient_weight *
                       float(Ramp{0,1,{112,144}}(count_colors)) *
                       float(Ramp{0,1,{.04,.16}}(soft_density[i]-local));
  }
}

// Weight of a bit relative to the frame's, for the rate-distortion choices of one superblock. Bits buy less
// PSNR than the frame's multiplier assumes on continuous tone, on fine differences that quantization erases
// anyway, and on dense high-contrast detail.
inline float rate_weight(const LocalContent &cell, int q) {
  const double vanishing = cell.merge_share() * Ramp{0, 1, {68, 152}}(q);
  const double tone = cell.gradient_weight * Ramp{0, 1, {16, 40}}(q);
  const double saved = vanishing > tone ? vanishing : tone;
  return float(1 + .55 * cell.pressure + .40 * saved * saved);
}

} // namespace tuning
#endif
