// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_PHOTO_POLICY_HPP
#define TINY_PHOTO_POLICY_HPP

#include <stdlib.h>
#include "marginal_curve.hpp"

namespace tuning {

struct LocalContent {
  float texture, gradient_weight, sparse, relief, pressure, active;
  // Shares of sampled 2x2 residuals in this superblock, followed
  // by the two means over the surrounding 3x3 superblocks.
  float fine_uv, fine_y, exact, uv_floor, exact_rate;

  // Every region has a small vote so fully flat frames can be averaged.
  double filter_weight() const { return active + 1.0 / 64; }

  // Many small non-zero UV residuals mean that fitting a slope can
  // reduce unquantized error without saving coded coefficients. Conversely
  // exact predictions leave no residual for a different slope to remove.
  double chroma_cost() const {
    return Ramp{0, 1, {.5, .75}}(uv_floor - exact_rate) * (1 - relief) *
           Ramp{0, 1, {.25, .5}}(fine_uv);
  }

  // Small, nonzero mixed differences in both signals make it more
  // likely that the fitted slope moves energy between AC coefficients.
  // Use only this superblock's rates. Exact predictions need no adjustment.
  static constexpr double ac_scale = 24 * .6931471805599453;
  float cfl_ac_price(int q) const {
    const double density = Ramp{0, 1, {.5, .75}}(fine_y * fine_uv - exact);
    // Linearize log2(1 + gain / residual) at zero. Discount the number
    // of independent coefficients for spatial correlation. The fitted
    // model uses n*n/24 effective sample pairs for an n by n block.
    return float(ac_scale * density * Ramp{1, 0, {56, 112}}(q));
  }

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

  float prediction_share() const { return gradient_weight + (1 - gradient_weight) * relief; }
};

// For an accepted CfL slope, gain >= cost > 0. A tie puts the
// entire slope price at risk. Scale that amount by the local strength
// of the AC estimate, and reduce it as the prediction improves.
constexpr double dc_trial_saving(int syntax_cost, long gain, float cost, float ac_price) {
  return syntax_cost / 256.0 * (2 * cost / (gain + cost)) *
         (ac_price / LocalContent::ac_scale);
}

// A single CDEF preset costs no block indices. Interpolate in AV1 qindex
// space and round only when writing the integer frame syntax.
struct FilterTargets {
  double loop, chroma_loop, primary, chroma_primary, secondary, chroma_secondary, damping_minus_3;

  void add(const FilterTargets &edge, const FilterTargets &gradient, const LocalContent &cell) {
    // Smooth shaded relief needs less filtering than text and line work.
    const auto blend = [&](double line, double shaded, double smooth) {
      const double base = line + cell.relief * (shaded - line);
      return base + cell.gradient_weight * (smooth - base);
    };
    const double weight = cell.filter_weight();
    loop += weight * blend(edge.loop, .75 * edge.loop, gradient.loop);
    chroma_loop += weight * blend(edge.chroma_loop, .75 * edge.chroma_loop, gradient.chroma_loop);
    // Keep the fine-quality reduction in whole strength units. Scaling
    // it by 1/12 would round it away on smooth shaded surfaces.
    const double shaded_primary = edge.primary > 12 ? edge.primary / 12
                                  : Ramp{0, 1, {11, 12}}(edge.primary);
    primary += weight * blend(edge.primary, shaded_primary, gradient.primary);
    chroma_primary += weight * blend(edge.chroma_primary, 0, gradient.chroma_primary);
    secondary += weight * blend(edge.secondary, edge.secondary / 3, gradient.secondary);
    chroma_secondary += weight * blend(edge.chroma_secondary, 0, gradient.chroma_secondary);
    damping_minus_3 += weight * cell.gradient_weight * gradient.damping_minus_3;
  }
};

// Fade the edge strengths around the old high-quality breakpoints.
// No extra chroma deblocking fields at the very fine end.
inline FilterTargets edge_filters(int q, double feedback, double best) {
  const double loop = (8 - 4 * best) * Ramp{0, 1, {20, 52}}(q)
                    * (1 - .5 * feedback * Ramp{1, 0, {52, 64}}(q));
  const double primary = Ramp{0, 1, {40, 64}}(q);
  const double secondary = Ramp{0, 1, {16, 52}}(q);
  const double boost = 4 * feedback * Ramp{0, 1, {112, 140}}(q);
  const double y = primary * (12 - 2 * feedback * Ramp{1, 0, {56, 84}}(q)) + boost;
  return {loop, loop, y < 15 ? y : 15, 6 * primary + boost,
          3 * secondary, 2 * secondary, 0};
}

inline FilterTargets gradient_filters(int q, double texture) {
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

struct PartitionSearch {
  float stop, parent, large, stop_eob, skip_identity, coarse_angle;
};

inline PartitionSearch partition_search(const LocalContent &cell, int q, double speed, double price) {
  constexpr MarginalReturn parent{6.4, 4.4}, large{4.6, 3.4};
  const double coarse = Ramp{0, 1, {76, 182}}(q);
  // Only charge for predictions not already on the shortlist.
  const double stop = cell.merge_share() * Ramp{0, 1, {68, 152}}(q);
  // Above the stock price curve's saturation point, the existing
  // search extends to finer quantization on frequent small gradients.
  const double broad = cell.gradient_weight * Ramp{0, 1, {16, 40}}(q);
  const double extra = (broad > stop ? broad - stop : 0) * Ramp{1, 0, {.51, .56}}(speed);
  // Exact diagonal predictions can still benefit from identity or a
  // neighbouring chroma angle. Keep them in proportion to the measured
  // exact rate. The deeper search already accounts for its own cost.
  const double reduce = stop + extra;
  return {float(reduce), float(stop * parent.activation(price, 0) + extra),
          float((stop * large.activation(price, 0) + extra) * coarse * (1 - .55 * cell.texture)),
          float((5 + 22 * coarse) * (1 - .75 * cell.texture)),
          float(reduce - stop * cell.exact), float(reduce - stop * cell.exact_rate)};
}

} // namespace tuning
#endif
