// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_LOCAL_CONTENT_HPP
#define TINY_LOCAL_CONTENT_HPP

#include <stdlib.h>
#include "marginal_curve.hpp"

namespace tuning {

// 0 up to from, 1 from to on, linear between.
[[gnu::noinline]] TINY_WASM_SIZE inline double rise(double from, double to, double x) {
  return x <= from ? 0 : x >= to ? 1 : (x - from) / (to - from);
}

struct LocalContent {
  float gradient_weight, relief, pressure;
  // Shares of sampled 2x2 residuals in this superblock, followed
  // by the two means over the surrounding 3x3 superblocks.
  float fine_uv, fine_y, exact, uv_floor, exact_rate;

  // Rounding the input matters most when small chroma changes are
  // common and survive quantization. Allow for sampling uncertainty
  // above half the 64 samples (two standard errors at p = 1/2).
  float precision_share(int q, unsigned fine_chroma) const {
    const double t = rise(.625, .875, fine_chroma / 64.0 - exact);
    // Saturate smoothly as evidence grows. Keep the quality ramp
    // independent so the correction still vanishes at coarse steps.
    const double remaining = (1 - t) * (1 - t);
    return float((1 - remaining * remaining) * (1 - rise(64, 112, q)));
  }

  // A larger predictor amortizes its mode bits across more pixels.
  // Prefer it when fine differences in both luma and chroma will
  // disappear under quantization even with smaller predictors.
  double merge_share() const {
    const double uv = .5 * (fine_uv + uv_floor) - exact_rate;
    return rise(.5, .7, uv) * rise(.4, .7, fine_y) * (1 - relief);
  }
};

// The frame's deblocking level and CDEF setting follow from the quality alone. They leave the least total size at equal
// PSNR on 119 map tiles and 69 photo crops; between the fitted qualities they are interpolated.
struct FrameFilters { int loop, damping, primary, secondary, chroma_primary, chroma_secondary; };   // secondary: header code
inline FrameFilters frame_filters(int quality) {
  static constexpr int fitted[][6] = {   // quality 20, 30, ... 100
    {16, 6, 15, 3, 7, 1}, {14, 6, 15, 2, 3, 1}, {12, 6, 6, 2, 3, 1}, {9, 6, 4, 1, 2, 0}, {6, 5, 2, 1, 1, 0},
    {4, 4, 1, 1, 1, 0}, {2, 4, 0, 1, 1, 0}, {1, 3, 0, 0, 0, 0}, {0, 3, 0, 0, 0, 0},
  };
  const int at = quality < 20 ? 0 : quality > 99 ? 79 : quality - 20, i = at / 10, t = at % 10;
  const auto mix = [&](int k) { return (fitted[i][k] * (10 - t) + fitted[i + 1][k] * t + 5) / 10; };
  return {mix(0), mix(1), mix(2), mix(3), mix(4), mix(5)};
}

// Sample two neighbouring differences per 8x8 cell. The 256-bin colour
// sketch estimates repetition without building a full image histogram.
template <class Planes, unsigned Count>
[[gnu::noinline]] TINY_WASM_SIZE inline void measure_content(const Planes &src, LocalContent (&out)[Count]) {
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
    soft_density[i] = float(rise(0, 1, color + neutral / 256.0 * (.8 * mono - color)
               - 1.6 * flat / 64.0) * rise(1, 3, activity));
    for (auto mask : occupied[i]) distinct += __builtin_popcountll(mask);
    // A dense ramp and unstructured noise both need many colours,
    // but neither benefits from additional large-block searches.
    diffuse[i] = float(rise(40, 50, distinct) *
                       ((1 - rise(1, 3, activity)) + rise(.18, .34, strong / 4096.0)));
    out[i].fine_uv = fine_uv / 64.f;
    out[i].fine_y = fine_y / 64.f;
    out[i].exact = repeat / 64.f;
    soft_steps[i] = steps / 128.f;
    chroma_energy[i] = chroma_sq_sum / 64.f;
    relief[i] = float(neutral / 256.0);
    out[i].pressure = float(rise(.025, .10, strong/4096.0) * (1 - rise(.13, .30, color))
                             * rise(30, 48, distinct));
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
    const double neutral_weight = rise(.86, .93, shade/count);
    const double soft = slopes / count;
    // A few coloured edges can coexist with continuous shading. A
    // mean square of 16 to 25 corresponds to RMS chroma of 4 to 5.
    // Fade their relief contribution as colour excursions get stronger.
    const double chroma_weight = (1 - rise(16, 25, chroma_sq_sum / count));
    const double shading = rise(.07, .16, soft) * chroma_weight;
    out[i].relief = float(neutral_weight * rise(.01, .07, soft) +
                          (1 - neutral_weight) * shading);
    diffuse[i] *= float(rise(128, 156, count_colors));
    out[i].relief += (1 - out[i].relief) * diffuse[i];
    out[i].pressure *= float(rise(128, 176, count_colors)) * (1 - diffuse[i]);
    // Smoothstep suppresses weak evidence of dense high-contrast detail
    // while preserving the full rate penalty in consistently busy regions.
    out[i].pressure *= out[i].pressure * (3 - 2 * out[i].pressure);
    const double local = sum/count;
    out[i].gradient_weight = float(rise(.28, .45, .3 * soft_density[i] + .7 * local)
                                  * rise(96, 144, count_colors));
    out[i].uv_floor = uv / count;
    out[i].exact_rate = repeat / count;
    // Limit expensive palette trials and residual bits at transitions
    // between line work and continuous tone.
    out[i].pressure += (1 - out[i].pressure) * .40f * out[i].gradient_weight * float(rise(.10, .22, contrast / count));
    out[i].pressure += (1 - out[i].pressure) * .75f * out[i].gradient_weight *
                       float(rise(112, 144, count_colors)) *
                       float(rise(.04, .16, soft_density[i]-local));
  }
}

// Weight of a bit relative to the frame's, for the rate-distortion choices of one superblock. Bits buy less
// PSNR than the frame's multiplier assumes on continuous tone, on fine differences that quantization erases
// anyway, and on dense high-contrast detail.
inline float rate_weight(const LocalContent &cell, int q) {
  const double vanishing = cell.merge_share() * rise(68, 152, q);
  const double tone = cell.gradient_weight * rise(16, 40, q);
  const double saved = vanishing > tone ? vanishing : tone;
  return float(1 + .55 * cell.pressure + .40 * saved * saved);
}

} // namespace tuning
#endif
