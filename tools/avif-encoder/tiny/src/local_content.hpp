// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_LOCAL_CONTENT_HPP
#define TINY_LOCAL_CONTENT_HPP

#include <stdlib.h>
#include "marginal_curve.hpp"
#include "wasm_codegen.h"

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

// The frame's deblocking level and CDEF setting follow from the quantizer alone. They leave the least total size at equal
// PSNR on map tiles and photo crops without a layer paying for the others. Between the fitted points they are
// interpolated; a tie stays with the coarser one. Deblocking ends at qindex 18: below it, even level 1 blurs what is
// coded nearly exactly. `loop_beside`: weaker, where superblocks choose among four CDEF settings that do a part of it.
struct FrameFilters { int loop, loop_beside, damping, primary, secondary, chroma_primary, chroma_secondary; };   // secondary: header code
TINY_TP_SIZE inline FrameFilters frame_filters(int qindex) {
  static constexpr int8_t fitted[][7] = {   // qindex 200, 175, ... 0
    {30, 30, 6, 15, 3, 15, 2}, {16, 16, 6, 15, 2, 3, 1}, {12, 12, 6, 6, 2, 3, 1}, {9, 9, 6, 4, 1, 2, 0}, {6, 5, 5, 2, 1, 1, 0},
    {4, 2, 4, 1, 1, 1, 0}, {1, 0, 4, 0, 1, 1, 0}, {1, 0, 4, 0, 0, 0, 1}, {-1, -1, 4, 0, 0, 0, 1},
  };
  const int at = qindex > 200 ? 0 : qindex < 1 ? 199 : 200 - qindex, i = at / 25, t = at % 25;
  const auto mix = [&](int k) {
    const int rise = (fitted[i + 1][k] - fitted[i][k]) * t;
    return fitted[i][k] + (rise + (rise > 0 ? 10 : -10)) / 25;
  };
  return {mix(0) > 0 ? mix(0) : 0, mix(1) > 0 ? mix(1) : 0, mix(2), mix(3), mix(4), mix(5), mix(6)};
}
// Up to qindex 184 each superblock takes one of four CDEF settings (luma primary and secondary, chroma primary and secondary;
// header codes): the sets that together leave the least error where every superblock takes its best one, on 40 film frames, 91
// tiles and 12 photo crops of equal weight, fitted at qindex 12, 37, 75, 112, 152 and 188. The first is for a superblock where
// nothing can be measured. With coarser steps the index costs more than it saves: 2 bits a superblock were +.5 % of a film frame
// at qindex 200 and +.25 % at 192, even at 180.
enum { CDEF_CHOICE_LIMIT = 184 };
// Faster than this setting four pay neither for the index nor for their work: the choice is the filter above or none, up to qindex 140.
inline constexpr double CDEF_CHOICE_SPEED = 0.9;
enum { CDEF_ONE_BIT_LIMIT = 140 };
struct CdefSetting { uint8_t primary, secondary, chroma_primary, chroma_secondary; };
inline const CdefSetting &cdef_setting(int qindex, int i) {
  static constexpr CdefSetting sets[6][4] = {
    {{0, 0, 0, 0}, {0, 0, 0, 1}, {0, 0, 0, 2}, {0, 1, 1, 0}},
    {{0, 0, 0, 1}, {0, 0, 8, 0}, {0, 1, 0, 3}, {0, 2, 1, 0}},
    {{1, 2, 1, 1}, {0, 3, 6, 0}, {1, 0, 1, 0}, {0, 1, 0, 3}},
    {{3, 0, 2, 0}, {0, 2, 0, 3}, {0, 3, 3, 0}, {3, 2, 3, 2}},
    {{4, 3, 6, 2}, {3, 2, 1, 3}, {10, 0, 3, 0}, {10, 3, 15, 2}},
    {{8, 3, 3, 3}, {15, 3, 15, 3}, {4, 3, 3, 0}, {15, 0, 15, 0}}};
  return sets[qindex < 25 ? 0 : qindex < 56 ? 1 : qindex < 94 ? 2 : qindex < 132 ? 3 : qindex < 170 ? 4 : 5][i];
}

// What the 3x3 neighbourhood needs to know of a superblock.
struct RawContent {
  float soft_density, relief, soft_steps, diffuse, chroma_energy;
  float fine_uv, fine_y, exact, pressure;
  uint64_t occupied[4];
};

// Sample two neighbouring differences per 8x8 cell. The 256-bin colour
// sketch estimates repetition without building a full image histogram.
// `plane`: the superblock, of which width x height pixels are inside the frame.
[[gnu::noinline]] TINY_WASM_SIZE inline void measure_superblock(const uint8_t *const plane[3], int stride, int width, int height, RawContent &out) {
    const auto src = [&](int p, int r, int c) -> int { return plane[p][r * stride + c]; };
    out = {};
    unsigned distinct = 0, steps = 0, strong = 0;
    unsigned gradient = 0, soft_uv = 0, flat = 0, neutral = 0, gray = 0;
    unsigned chroma_sq_sum = 0, fine_uv = 0, fine_y = 0, repeat = 0, samples = 0;
    // A cell at the frame's edge is sampled at its last pixel inside.
    for (int y = 0; y < height; y += 8) for (int x = 0; x < width; x += 8) {
      const int r = y + 3 < height ? y + 3 : height - 1, c = x + 3 < width ? x + 3 : width - 1;
      ++samples;
      const int l = src(0, r, c), u = src(1, r, c), v = src(2, r, c);
      const unsigned h = (l * 0x9E3779B1u ^ u * 0x85EBCA6Bu ^ v * 0xC2B2AE35u) >> 22;
      out.occupied[(h >> 6) & 3] |= uint64_t(1) << (h & 63);
      int chroma = abs(u-128) + abs(v-128);
      chroma_sq_sum += chroma * chroma;
      neutral += chroma < 4 ? 4-chroma : 0;
      int variation = 0;
      for (int k = 0; k < 2; ++k) {
        const int row = r+k, col = c+1-k;
        const int dy = abs(l-src(0, row, col));
        const int uv = abs(u-src(1, row, col)) + abs(v-src(2, row, col));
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
        return abs(src(p, r, c) - src(p, r+h, c) - src(p, r, c+h) + src(p, r+h, c+h));
      };
      const int uv = residual(1) + residual(2);
      const int dy = residual(0);
      fine_uv += uv > 0 && uv <= 6;
      fine_y += dy > 0 && dy <= 16;
      repeat += (uv == 0 && dy == 0);
    }
    // Give small chroma changes on gentle gradients more weight than
    // hard edges or constant fills. Near grey, luma steps carry the signal.
    const double color = soft_uv / (2.0 * samples * 24 * 6);
    const double mono = gray / (2.0 * samples * 24);
    const double activity = gradient / (2.0 * samples);
    const double strength = strong / (64.0 * samples);
    out.soft_density = float(rise(0, 1, color + neutral / (4.0 * samples) * (.8 * mono - color)
               - 1.6 * flat / double(samples)) * rise(1, 3, activity));
    for (auto mask : out.occupied) distinct += __builtin_popcountll(mask);
    distinct = distinct * 64 / samples;
    // A dense ramp and unstructured noise both need many colours,
    // but neither benefits from additional large-block searches.
    out.diffuse = float(rise(40, 50, distinct) *
                       ((1 - rise(1, 3, activity)) + rise(.18, .34, strength)));
    out.fine_uv = fine_uv / float(samples);
    out.fine_y = fine_y / float(samples);
    out.exact = repeat / float(samples);
    out.soft_steps = steps / (2.f * samples);
    out.chroma_energy = chroma_sq_sum / float(samples);
    out.relief = float(neutral / (4.0 * samples));
    out.pressure = float(rise(.025, .10, strength) * (1 - rise(.13, .30, color))
                             * rise(30, 48, distinct));
}

// `near`: the superblock and its neighbours inside the frame.
[[gnu::noinline]] TINY_WASM_SIZE inline LocalContent local_content(const RawContent &own, const RawContent *const *near, int count) {
    LocalContent out = {};
    out.pressure = own.pressure;
    out.fine_uv = own.fine_uv; out.fine_y = own.fine_y; out.exact = own.exact;
    // Average raw measurements over a bounded 3x3 neighbourhood.
    // In particular, do not propagate decisions across rows or through
    // other neighbours' estimates.
    double uv = 0, repeat = 0, sum = 0, count_colors = 0, shade = 0;
    uint64_t bins[4]{};
    double slopes = 0, contrast = 0, chroma_sq_sum = 0;
    for (int i = 0; i < count; ++i) {
      const RawContent &other = *near[i];
      sum += other.soft_density;
      uv += other.fine_uv;
      repeat += other.exact;
      for (int b = 0; b < 4; ++b) bins[b] |= other.occupied[b];
      chroma_sq_sum += other.chroma_energy;
      shade += other.relief;
      slopes += other.soft_steps;
      contrast += __builtin_fabsf(own.soft_density - other.soft_density);
    }
    for (auto mask : bins) count_colors += __builtin_popcountll(mask);
    const double neutral_weight = rise(.86, .93, shade/count);
    const double soft = slopes / count;
    // A few coloured edges can coexist with continuous shading. A
    // mean square of 16 to 25 corresponds to RMS chroma of 4 to 5.
    // Fade their relief contribution as colour excursions get stronger.
    const double chroma_weight = (1 - rise(16, 25, chroma_sq_sum / count));
    const double shading = rise(.07, .16, soft) * chroma_weight;
    out.relief = float(neutral_weight * rise(.01, .07, soft) +
                          (1 - neutral_weight) * shading);
    const float diffuse = own.diffuse * float(rise(128, 156, count_colors));
    out.relief += (1 - out.relief) * diffuse;
    out.pressure *= float(rise(128, 176, count_colors)) * (1 - diffuse);
    // Smoothstep suppresses weak evidence of dense high-contrast detail
    // while preserving the full rate penalty in consistently busy regions.
    out.pressure *= out.pressure * (3 - 2 * out.pressure);
    const double local = sum/count;
    out.gradient_weight = float(rise(.28, .45, .3 * own.soft_density + .7 * local)
                                  * rise(96, 144, count_colors));
    out.uv_floor = uv / count;
    out.exact_rate = repeat / count;
    // Limit expensive palette trials and residual bits at transitions
    // between line work and continuous tone.
    out.pressure += (1 - out.pressure) * .40f * out.gradient_weight * float(rise(.10, .22, contrast / count));
    out.pressure += (1 - out.pressure) * .75f * out.gradient_weight *
                       float(rise(112, 144, count_colors)) *
                       float(rise(.04, .16, own.soft_density-local));
    return out;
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
