// SPDX-License-Identifier: BSD-2-Clause
// Three-price speed control: every block minimises D + lambda R + mu W.
//   lambda (price of bits) is the caller's: the quality in dB (error_price in body5.inc).
//   speedTune sets an absolute tile work budget B in work units: the fitted sum of the kernel counters
//     (three_price_work.inc), so effort never depends on a clock, a machine or its load.
//   mu (price of work) is internal and shared by every block of the tile, so every block makes the same
//     marginal trade-off and the blocks' choices add up to the tile's optimal allocation (Everett).
// Content enters through continuous, additive features of 8x8 units (summed-area tables give any block's
// features in O(1)). Each search option's rate change and work change are linear in those features, with
// coefficients fitted offline (bench/three_price/calibrate.py) per qindex grid point and interpolated
// linearly in qindex. A block picks the option with the least  dR(f) + mu * dW(f);
// mu is chosen before the first block and kept: by the setting itself (effort), or as the price at which the forecast work of the whole image meets the budget (speed).
// Every quantity a decision depends on is an integer (features, Q32 coefficients, Q12 work, Q16 ratios,
// prices on a 1/16-octave grid), so native and WebAssembly builds decide identically whatever the
// compiler does with floating point.
#ifndef TINY_THREE_PRICE_HPP
#define TINY_THREE_PRICE_HPP

#include "speed_policy.hpp"
#include "wasm_codegen.h"

namespace tuning::three_price {

// One joint search configuration. Coupled groups are enumerated jointly, so the fit sees every
// interaction between them (a nested search multiplies work; it is not added).
struct Config {
  uint8_t kind;          // 0: ladder levels, 1: cheap search (8x8 minimum, short trials), 2: block-local best
  uint8_t partition, chroma, luma;
  uint8_t extras;        // full coefficient search, lower-quality split probe and chroma angle trials
};

inline constexpr unsigned ladder_levels = 4;
inline constexpr unsigned ladder_count = ladder_levels * ladder_levels * ladder_levels * 2;
inline constexpr unsigned config_count = ladder_count + 1 + 2;

constexpr Config config(unsigned index) {
  if (index < ladder_count) {
    return {0, uint8_t(index / 32), uint8_t(index / 8 % 4), uint8_t(index / 2 % 4), uint8_t(index % 2)};
  }
  if (index == ladder_count) return {1, 0, 0, 0, 0};
  return {2, 3, 3, 3, uint8_t(index - ladder_count - 1)};
}
static_assert(config(ladder_count - 1).partition == 3 && config(ladder_count - 1).extras == 1);
// Whether an option runs without the work-gated trials (spare parent trials, bought 8x8 floor splits,
// reserved candidates): the cheap search and ladder options without extras; their extras twins buy them.
constexpr bool limited(Config c) { return c.kind == 1 || (c.kind == 0 && !c.extras); }

// ---- Content features of an 8x8 unit (all additive, so a block's features are sums) ----
//   area      pixels (64 per unit): the intercept per pixel
//   grad_y    sum |dx| + |dy| of luma (gradient terms are sampled on even rows and columns, x 4)
//   grad_c    the same for both chroma planes
//   edges     luma steps >= 48 (line art, labels)
//   flat      pixels equal to their left and upper neighbour in all planes (palette / flat areas)
//   colours   distinct colours in the unit (up to 16) x 4
//   context   area x 13.25 / 4, a constant: log2(1 + distinct colours of the tile) when the option tables were fitted
//   mono      area of a greyscale tile
//   palette   pixels covered by the unit's four most frequent colours, counted until a 17th distinct colour
//             appears: the complement of the residual a 4-colour palette leaves (maps fit, photos do not)
//   mixed     palette x distinct colours / 16: dominant colours plus many minor ones (antialiased lines and
//             text), where finer partitions and full trials pay most; a product per unit, so still additive
enum Feature : unsigned { area, grad_y, grad_c, edges, flat, colours, context, mono, palette, mixed, feature_count };
inline constexpr int unit = 8, units = 64 / unit;

inline constexpr int qindex_grid[] = {164, 140, 112, 88, 64, 36, 12};   // from coarse to fine
inline constexpr unsigned grid_count = sizeof(qindex_grid) / sizeof(qindex_grid[0]);
// The calibration measures every point of qindex_grid. The model is a curve through that data for each coefficient,
// linear between these knots and constant outside: held out, it chooses options as well as a fit per grid point.
inline constexpr int knot_qindex[] = {164, 88, 12};
inline constexpr unsigned knot_count = sizeof(knot_qindex) / sizeof(knot_qindex[0]);
inline constexpr unsigned max_options = 16;

// Per quality knot: rate (equivalent bytes) and work (units) of the reference option (option 0,
// the cheapest search), linear in the block features, and every option's relative change against it,
// linear in the per-pixel features (fractions are far more stable across content than absolute deltas):
//   R_o = R_0 (1 + dr_o.f / area),   W_o = W_0 (1 + dw_o.f / area).
// Q32 integers: r0 and w0 are 2^32 x (bytes or work units) per feature count, dr and dw 2^32 x fraction.
struct Model {
  int64_t r0[feature_count], w0[feature_count];
  int64_t dr[max_options][feature_count], dw[max_options][feature_count];
};

// Calibrated per quality knot in Q24; packed_models holds the rounded values the encoder ships.
struct StoredModel {
  int32_t r0[feature_count], w0[feature_count];
  int32_t dr[max_options][feature_count], dw[max_options][feature_count];
};
inline constexpr int stored_shift = 8;   // Q24 -> Q32

struct Calibration {
  unsigned option_count;
  uint8_t option[max_options];     // joint configuration of each option; option[0] is the reference
  int32_t typical[feature_count];  // Q16 root mean square of each per-pixel feature over the calibration tiles
  StoredModel model[knot_count];
};

// Largest feature sum of a 256x256 tile, per feature: bounds every product at compile time. Blocks and planning cells
// are smaller, and larger frames only add up products.
inline constexpr int64_t feature_max[feature_count] = {
    65536, 2 * 255 * 65536, 4 * 255 * 65536, 2 * 65536, 65536, 4 * 16 * 1024, 31 * 16 * 1024, 65536, 65536, 65536};

#include "three_price_tables.inc"

// ---- Developer proposals (three_price_proposals.def) ----
// A proposal is a tune applied on top of whatever option a block runs. Its price is an Estimate:
// relative work added (0.2 = +20 % of the block's search, because a nested search scales with it) and
// the fraction of equivalent bytes saved. calibrate_proposals.py replaces the estimate per quality grid
// point with measurements (three_price_measured.def). A block enables it when its saving
// beats its work priced at mu: one comparison per block, nothing else at runtime.
struct Estimate {
  double work, saving;
};

enum class ProposalId : uint8_t {
#define TP_PROPOSAL(name, work, saving, ...) name,
#include "three_price_proposals.def"
#undef TP_PROPOSAL
  Count
};
inline constexpr unsigned proposal_count = unsigned(ProposalId::Count);

struct Proposal {
  tiny_tune tune;
  Estimate estimate;
};
inline constexpr Proposal proposals[proposal_count + 1] = {
#define TP_PROPOSAL(name, work, saving, ...) {(__VA_ARGS__)(1.0), {work, saving}},
#include "three_price_proposals.def"
#undef TP_PROPOSAL
    {{}, {0, 0}}};

// Applies proposal p.
template<unsigned Proposal = 0>
inline void apply_proposal(tiny_settings &settings, unsigned p) {
  if constexpr (Proposal < proposal_count) {
    if (p == Proposal) return apply(settings, [] { return proposals[Proposal].tune; });
    apply_proposal<Proposal + 1>(settings, p);
  }
}

struct Measured {
  ProposalId id;
  uint8_t point;   // index into qindex_grid
  Estimate value;
};
inline constexpr Measured measured[] = {
#define TP_MEASURED(name, point, work, saving) {ProposalId::name, point, {work, saving}},
#include "three_price_measured.def"
#undef TP_MEASURED
    {ProposalId::Count, 0, {0, 0}}};

constexpr Estimate price(unsigned p, unsigned point) {
  for (const auto &m : measured)
    if (unsigned(m.id) == p && m.point == point) return m.value;
  return proposals[p].estimate;
}

// Compile time: the price of every proposal at every quality knot, and the proposals that can ever pay
// (positive saving for positive work at some quality). The rest are compiled out of the block loop.
struct Prices {
  int32_t work[knot_count][proposal_count + 1], saving[knot_count][proposal_count + 1];   // Q16 fractions
  uint32_t live = 0;
};
constexpr int32_t q16(double x) { return int32_t(x * 65536 + (x < 0 ? -0.5 : 0.5)); }
constexpr Prices prices() {
  Prices p{};
  for (unsigned q = 0; q < knot_count; ++q) {
    unsigned at = 0;
    while (at + 1 < grid_count && qindex_grid[at] > knot_qindex[q]) ++at;
    for (unsigned i = 0; i < proposal_count; ++i) {
      const Estimate e = price(i, at);
      p.work[q][i] = q16(e.work); p.saving[q][i] = q16(e.saving);
      if (p.work[q][i] > 0 && p.saving[q][i] > 0 && e.saving < 1) p.live |= uint32_t(1) << i;
    }
  }
  return p;
}
inline constexpr Prices proposal_prices = prices();
static_assert(proposal_count <= 32);

constexpr bool valid(const Calibration &c) {
  if (c.option_count < 1 || c.option_count > max_options) return false;
  for (unsigned i = 0; i < c.option_count; ++i)
    if (c.option[i] >= config_count) return false;
  // every dot product of a coefficient vector with tile features fits in int64 with margin
  constexpr int64_t limit = int64_t(1) << 62;   // worst-case |coefficient| x feature, summed over features
  const auto fits = [&](const int32_t *v) {
    for (unsigned k = 0; k < feature_count; ++k) {
      const int64_t m = (v[k] < 0 ? -int64_t(v[k]) : int64_t(v[k])) << stored_shift;
      if (m > limit / feature_max[k] / int64_t(feature_count)) return false;
    }
    return true;
  };
  for (const auto &m : c.model) {
    if (!fits(m.r0) || !fits(m.w0)) return false;
    for (unsigned o = 0; o < max_options; ++o) if (!fits(m.dr[o]) || !fits(m.dw[o])) return false;
  }
  return true;
}
static_assert(valid(calibration), "three_price_tables.inc: run bench/three_price/calibrate.py");
constexpr bool valid_proposals() {
  for (unsigned p = 0; p < proposal_count; ++p) {
    if (!block_search_tune(proposals[p].tune)) return false;   // block-search knobs only, finite values
    const auto e = proposals[p].estimate;
    if (!(e.work >= 0 && e.saving < 1)) return false;
  }
  return true;
}
static_assert(valid_proposals(), "three_price_proposals.def: a proposal tunes block-search knobs and saves < 100 %");

// 2^(k/16) in Q30: prices and budgets live on a 1/16-octave grid.
inline constexpr int64_t exp2_sixteenth[16] = {
    1073741824, 1121280436, 1170923762, 1222764986, 1276901417, 1333434672, 1392470869, 1454120821,
    1518500250, 1585730000, 1655936265, 1729250827, 1805811301, 1885761398, 1969251188, 2056437387};

// x * 2^(e / 16), e in sixteenths of an octave (x >= 0, result fits int64).
// The 93-bit product is formed from two 62-bit halves, so no 128-bit arithmetic (and no runtime helper in
// freestanding WebAssembly) is needed; the result is exactly floor(x * 2^(e/16) in Q30 / 2^30).
constexpr int64_t scale_exp2(int64_t x, int e) {
  const int whole = e >= 0 ? e / 16 : -((15 - e) / 16), frac = e - 16 * whole;
  const int64_t m = exp2_sixteenth[frac];                 // < 2^31
  const int64_t hi = (x >> 31) * m, lo = (x & 0x7fffffff) * m;   // x * m = hi * 2^31 + lo, each < 2^62
  if (whole >= 30) return (hi << (31 + whole - 30)) + (lo << (whole - 30));
  const int shift = 30 - whole;
  if (shift <= 31) return (hi << (31 - shift)) + (lo >> shift);
  return shift - 31 >= 63 ? 0 : (hi + (lo >> 31)) >> (shift - 31);
}

// The setting x, 0 to 1, is a place on one curve of work: an average tile takes 30^(1 - x) times the work of the fastest
// search, so a step of 0.01 is 3.5 % at any place, until there is nothing left to try. It is read in two ways:
//   speed   every tile aims at the same work: its price is the one at which the forecast meets that work, up to price_end. Past
//           that a dearer price no longer pays: the searches refused come back as more and smaller blocks, so the work
//           hardly falls while the file goes on growing.
//   effort  every tile pays the same price for work, in bytes; detailed tiles take more. At equal average work this gives
//           0.2 to 0.4 % less in total than a price relative to the tile's own bytes and work.
//   both    work is bought when either would buy it: a tile pays the lower of the two prices, so it gets the larger of the two
//           amounts of work, and the average is above that of either alone.
// Both tables hold what gives the curve's work on average over the calibration tiles (settings_curve.py, fit_budgets.py).
inline constexpr int curve_knots = 9;       // x = 1, 7/8 .. 0
#include "three_price_settings.inc"
constexpr int curve_at(const int16_t (&knot)[curve_knots], double setting) {
  const double at = (1 - (setting < 0 ? 0 : setting > 1 ? 1 : setting)) * (curve_knots - 1);
  const int i = at >= curve_knots - 1 ? curve_knots - 2 : int(at);
  const double v = knot[i] + (knot[i + 1] - knot[i]) * (at - i);
  return int(v + (v < 0 ? -0.5 : 0.5));
}
#ifdef TP_SETTING_SWEEP   // settings_curve.py: the setting is the table's value itself
constexpr int64_t budget(double x) { return scale_exp2(1 << 16, int(x * 160 + 0.5)); }
constexpr int effort_exponent(double x) { return -60 - int(x * 280 + 0.5); }
#else
// Work units of a 256x256 tile, and the price as an exponent of price_q32.
constexpr int64_t budget(double x) { return scale_exp2(1 << 16, curve_at(speed_target, x)); }
constexpr int effort_exponent(double x) { return curve_at(effort_price, x); }
#endif

// The models as the encoder ships them. A coefficient c of feature k moves a prediction by c x typical[k], so it is
// rounded to the power of two whose effect is at most the tolerance: that is far finer than the calibration's own error.
// Stored feature by feature: the value at the first knot, then the changes to the next ones, sign in bit 0, low bytes first.
#ifndef TP_RATE_TOLERANCE
#define TP_RATE_TOLERANCE 0.002       // of the reference rate: an option's rate change
#define TP_WORK_TOLERANCE 0.004       // of the reference work: an option's work change
#define TP_REFERENCE_TOLERANCE 0.002  // of the reference itself, at the first knot
#endif
inline constexpr unsigned model_rows = sizeof(StoredModel) / sizeof(StoredModel{}.r0);   // r0, w0, dr, dw
constexpr const int32_t *model_row(const StoredModel &m, unsigned row) {
  return row == 0 ? m.r0 : row == 1 ? m.w0 : row < 2 + max_options ? m.dr[row - 2] : m.dw[row - 2 - max_options];
}
struct PackedModels {
  uint8_t shift[4][feature_count];   // of r0, w0, dr, dw, to the encoder's Q32
  uint8_t plane[2][feature_count * model_rows * knot_count];
};
constexpr unsigned model_kind(unsigned row) { return row < 2 ? row : row < 2 + max_options ? 2 : 3; }
constexpr PackedModels pack_models() {
  PackedModels out{};
  const auto &first = calibration.model[0];
  double scale[4] = {0, 0, TP_RATE_TOLERANCE, TP_WORK_TOLERANCE};   // the tolerated error of a prediction
  for (unsigned k = 0; k < feature_count; ++k) {
    scale[0] += TP_REFERENCE_TOLERANCE / 16777216 / 65536 * first.r0[k] * calibration.typical[k];
    scale[1] += TP_REFERENCE_TOLERANCE / 16777216 / 65536 * first.w0[k] * calibration.typical[k];
  }
  unsigned at = 0;
  for (unsigned k = 0; k < feature_count; ++k) {
    for (unsigned kind = 0; kind < 4; ++kind)   // Q24 steps
      while (out.shift[kind][k] < 30 && (int64_t(2) << out.shift[kind][k]) * double(calibration.typical[k]) / 65536 <= scale[kind] * 16777216)
        ++out.shift[kind][k];
    for (unsigned row = 0; row < model_rows; ++row)
      for (unsigned q = 0, previous = 0; q < knot_count; ++q, ++at) {
        const int shift = out.shift[model_kind(row)][k];
        const int32_t value = int32_t((int64_t(model_row(calibration.model[q], row)[k]) + (int64_t(1) << shift >> 1)) >> shift);
        const uint32_t change = uint32_t(value) - previous, v = change << 1 ^ uint32_t(int32_t(change) >> 31);
        for (unsigned b = 0; b < 2; ++b) out.plane[b][at] = uint8_t(v >> 8 * b);
        if (v >> 16) out.shift[0][0] = 255;   // valid_models
        previous = uint32_t(value);
      }
  }
  for (auto &kind : out.shift) for (auto &shift : kind) shift = uint8_t(shift < 255 ? shift + stored_shift : 255);
  return out;
}
inline constexpr PackedModels packed_models = pack_models();
static_assert(packed_models.shift[0][0] < 63, "a rounded model coefficient does not fit 16 bits");

// The joint configuration of each option, apart from the models so that only this part is stored as it is.
struct Options { uint8_t config[max_options]; };
constexpr Options make_options() {
  Options out{};
  for (unsigned o = 0; o < max_options; ++o) out.config[o] = calibration.option[o];
  return out;
}
inline constexpr Options options = make_options();

// The model at any qindex: linear interpolation between the neighbouring knots (continuous).
TINY_WASM_NOINLINE TINY_WASM_SIZE inline void interpolate(Model &out, int qindex, int32_t proposal_work[], int32_t proposal_saving[]) {
  unsigned i = 0;
  while (i + 2 < knot_count && qindex < knot_qindex[i + 1]) ++i;
  const int span = knot_qindex[i] - knot_qindex[i + 1];
  const int t = qindex > knot_qindex[i] ? 0 : qindex < knot_qindex[i + 1] ? span : knot_qindex[i] - qindex;
  static_assert(sizeof(Model) / sizeof(int64_t) == model_rows * feature_count);
  int64_t *const model = &out.r0[0];
  const uint8_t *from = packed_models.plane[0];
  for (unsigned k = 0; k < feature_count; ++k) for (unsigned row = 0; row < model_rows; ++row) {
    int64_t value[knot_count + 1] = {};
    for (unsigned q = 0; q < knot_count; ++q, ++from) {
      const unsigned v = from[0] | from[sizeof packed_models.plane[0]] << 8;
      value[q + 1] = value[q] + (int32_t(v >> 1) ^ -int32_t(v & 1));
    }
    const int64_t unit = int64_t(1) << packed_models.shift[model_kind(row)][k];
    model[row * feature_count + k] = (value[i + 1] * span + (value[i + 2] - value[i + 1]) * t) * unit / span;
  }
  for (unsigned p = 0; p < proposal_count; ++p) {
    const int32_t *w = proposal_prices.work[0], *v = proposal_prices.saving[0];
    const int stride = proposal_count + 1;
    proposal_work[p] = w[i * stride + p] + (w[(i + 1) * stride + p] - w[i * stride + p]) * t / span;
    proposal_saving[p] = v[i * stride + p] + (v[(i + 1) * stride + p] - v[i * stride + p]) * t / span;
  }
}

// Summed-area tables of a superblock's unit features: any aligned block's feature vector in four reads.
inline constexpr int gradient_step = 4;   // divides the 8-pixel unit
static_assert(unit % gradient_step == 0);

constexpr int log2_16(uint64_t v) {   // log2(v) in sixteenths, linear between powers of two; v >= 1
  int e = 63 - __builtin_clzll(v);
  return 16 * e + int(e >= 4 ? (v >> (e - 4)) & 15 : (v << (4 - e)) & 15);
}

struct Features {
  int32_t sat[feature_count][units + 1][units + 1];
  static inline bool grey;   // the frame is monochrome

  // `p0`..`p2`: the superblock's planes, of which `width` x `height` pixels are inside the frame. The planes are readable
  // one pixel further on every side. `has_left` / `has_above`: whether those neighbours belong to the frame.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void compute(const uint8_t *p0, const uint8_t *p1, const uint8_t *p2, int stride, int width, int height,
               bool has_left, bool has_above) {
    const uint8_t *const src[3] = {p0, p1, p2};
    for (unsigned f = 0; f < feature_count; ++f)
      for (int i = 0; i <= units; ++i) sat[f][0][i] = sat[f][i][0] = 0;
    for (int uy = 0; uy < units; ++uy) {
      // Gradients, edges and flat pixels on every gradient_step-th row and column (scaled back to per-pixel
      // sums): content statistics, not coding decisions. Sampling a sixteenth of the pixels instead of a
      // quarter ordered options as well held out (decision regret 1.016 against 1.000, within noise) and
      // makes the feature pass about half as costly. Colours stay dense: thin lines fall between sparse
      // samples (kv-grey +0.8 % with colours on every other pixel). In the frame's first column and row no
      // pixel counts as flat.
      static_assert(gradient_step == 4 && unit == 8);
      typedef int32_t Four __attribute__((vector_size(16)));
      typedef int32_t Bytes __attribute__((vector_size(16), aligned(1)));
      Four sum_gy[units / 2] = {}, sum_gc[units / 2] = {}, sum_ed[units / 2] = {}, sum_fl[units / 2] = {};   // two samples a unit
      const int y0 = uy * unit, y1 = y0 + unit < height ? y0 + unit : height;
      for (int y = y0; y < y1; y += gradient_step) for (int x = 0; x < width; x += 16) {
        // Four samples at once: each lane of a load holds four pixels of which the first ones are needed.
        const Four place = Four{0, 4, 8, 12} + x, inside = place < width;
        Four same = inside & ((place > 0) | -int32_t(has_left)) & -int32_t(y || has_above), change[2] = {};
        for (int p = 0; p < 3; ++p) {
          const uint8_t *const at = src[p] + y * stride + x;
          const Four row = *(const Bytes *)(at - 1), pixel = row >> 8 & 255;
          Four across = (row >> 16 & 255) - pixel, down = (*(const Bytes *)(at + stride) & 255) - pixel;
          across = (across ^ across >> 31) - (across >> 31); down = (down ^ down >> 31) - (down >> 31);
          change[p > 0] += across + down;
          if (!p) sum_ed[x / 16] -= inside & ((across >= 48) + (down >= 48));
          same &= ((row & 255) == pixel) & ((*(const Bytes *)(at - stride) & 255) == pixel);
        }
        sum_gy[x / 16] += inside & change[0]; sum_gc[x / 16] += inside & change[1]; sum_fl[x / 16] -= same;
      }
      for (int ux = 0; ux < units; ++ux) {
        int32_t v[feature_count] = {};
        const int x0 = ux * unit, x1 = x0 + unit < width ? x0 + unit : width;
        const int pixels = x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) : 0;
        v[area] = pixels;
        uint32_t seen[16];
        int count[16] = {};
        int k = 0, last = 0;
        const auto of = [&](const Four *sum) { return sum[ux / 2][ux % 2 * 2] + sum[ux / 2][ux % 2 * 2 + 1]; };
        const int32_t gy = of(sum_gy), gc = of(sum_gc), ed = of(sum_ed), fl = of(sum_fl);
        constexpr int32_t scale = gradient_step * gradient_step;
        v[grad_y] = scale * gy; v[grad_c] = scale * gc; v[edges] = scale * ed; v[flat] = scale * fl;
        // A unit of one colour (flat areas, the bulk of map tiles) in 24 row compares; the same result as
        // the scan below.
        bool uniform = pixels == unit * unit;
        for (int p = 0; p < 3 && uniform; ++p) {
          const uint64_t fill = uint64_t(src[p][y0 * stride + x0]) * 0x0101010101010101ull;
          for (int y = y0; y < y1; ++y) {
            uint64_t row;
            __builtin_memcpy(&row, &src[p][y * stride + x0], 8);
            if (row != fill) { uniform = false; break; }
          }
        }
        if (uniform) { k = 1; count[0] = unit * unit; }
        // Colours in raster order until the 17th distinct one: a unit that many colours fits no small
        // palette, so its later pixels are not looked up (bounded work for photographic units).
        // Colours are found through a 64-slot hash of their first-seen index (open addressing, cleared per
        // unit): the same indices in the same order as a linear search, without its up to 16 compares.
        uint8_t slot[64];
        if (!uniform) __builtin_memset(slot, 0, sizeof slot);
        for (int y = y0; y < y1 && k <= 16 && !uniform; ++y)
          for (int x = x0; x < x1 && k <= 16; ++x) {
            const int at = y * stride + x;
            const uint32_t c = uint32_t(src[0][at]) << 16 | uint32_t(src[1][at]) << 8 | src[2][at];
            if (!k || seen[last] != c) {
              unsigned h = (c * 0x9E3779B1u) >> 26;
              while (slot[h] && seen[slot[h] - 1] != c) h = (h + 1) & 63;
              if (!slot[h]) {
                if (k == 16) { k = 17; continue; }
                seen[k] = c;
                slot[h] = uint8_t(++k);
              }
              last = slot[h] - 1;
            }
            ++count[last];
          }
        if (k > 16) k = 16;
        v[colours] = 4 * k * pixels / (unit * unit);
        int top[4] = {};   // the four largest counts, in order
        for (int i = 0; i < k; ++i) {
          int c = count[i];
          if (c > top[3]) for (int &t : top) if (c > t) { const int less = t; t = c; c = less; }
        }
        for (int t : top) v[palette] += t;
        v[mixed] = v[palette] * k / 16;
        for (unsigned f = 0; f < feature_count; ++f)
          sat[f][uy + 1][ux + 1] = v[f] + sat[f][uy][ux + 1] + sat[f][uy + 1][ux] - sat[f][uy][ux];
      }
    }
  }

  // One feature's share of the block's area, in eighths.
  int share(Feature f, int x, int y, int n) const {
    const int s = n / unit, ux = x / unit, uy = y / unit;
    return (sat[f][uy + s][ux + s] - sat[f][uy][ux + s] - sat[f][uy + s][ux] + sat[f][uy][ux]) * 8 / (n * n);
  }

  // These follow from the area. The options take every image for one of 10,000 colours: its count, which their tables were
  // fitted with, gains nothing (.2 % lost at slow settings).
  static void add_frame_features(int32_t out[feature_count]) {
    out[context] = 212 * out[area] / (unit * unit);
    out[mono] = grey ? out[area] : 0;
  }

  // Features of the aligned block at pixel (x, y) of the superblock, of side n >= 8.
  TINY_WASM_SIZE void block(int x, int y, int n, int32_t out[feature_count]) const {
    const int s = n / unit, ux = x / unit, uy = y / unit;
    for (unsigned f = 0; f < feature_count; ++f)
      out[f] = sat[f][uy + s][ux + s] - sat[f][uy][ux + s] - sat[f][uy + s][ux] + sat[f][uy][ux];
    add_frame_features(out);
  }
};

// Q32 dot product of a coefficient vector with block features (bounded by valid()).
TINY_WASM_NOINLINE inline int64_t dot(const int64_t *c, const int32_t *f) {
  int64_t s = 0;
  for (unsigned k = 0; k < feature_count; ++k) s += c[k] * f[k];
  return s;
}

// An option's change in Q32 (bytes or work units) from the reference value (Q32) and its relative
// coefficients: reference x dot / area. Bounded: |fraction| < 2^15, reference < 2^47 in Q32.
// Blocks are squares of side 2^k >= 8, so dividing by the area is a shift (2k).
inline int64_t delta(const int64_t *rel, const int32_t *f, int64_t reference_q32, int area_log2) {
  const int64_t fraction_q32 = dot(rel, f) >> area_log2;
  return (reference_q32 >> 16) * (fraction_q32 >> 16);
}

// A price: 2^(e/16) bytes per work unit, in Q32.
constexpr int64_t price_q32(int e) { return scale_exp2(int64_t(1) << 32, e); }

// The Lagrangian of an option, in Q32 bytes: dR + price (Q32 bytes per unit) x dW.
// dR and dW are Q32 model outputs; the shifts keep every product inside int64 for the bounded ranges.
constexpr int64_t lagrangian(int64_t price, int64_t dr_q32, int64_t dw_q32) {
  return dr_q32 + price * (dw_q32 >> 32);
}

// Per-block price dither: half an octave either way in 64 steps, 2^((i - 32) / 64) in Q16 (compile time).
struct Dither { int32_t q16[64]; };
constexpr Dither make_dither() {
  Dither d{};
  for (int i = 0; i < 64; ++i) {   // interpolate the 1/16-octave grid in quarters
    const int e = i - 32, whole = e >= 0 ? e / 4 : -((3 - e) / 4), r = e - 4 * whole;
    const int64_t lo = scale_exp2(65536, whole), hi = scale_exp2(65536, whole + 1);
    d.q16[i] = int32_t(lo + (hi - lo) * r / 4);
  }
  return d;
}
inline constexpr Dither dither = make_dither();

// The image's controller. Planning cells are 32x32 blocks in superblock order; the price is the one at which their modelled
// work equals the budget. The model is not corrected by what the tile's first blocks cost: that would give the later ones
// another price for the same work. The cells' option dot products are computed once per image.
// Frames above 16 superblocks plan with 16 groups of consecutive ones: a planning cell is then the mean of its group's
// quadrants and stands for the pixels of the group, so time and memory do not grow with the frame.
#ifndef TP_PARENT_RATE
#define TP_PARENT_RATE 1      // children scale their modelled reference rate by the parent's coded cost
#endif
#ifndef TP_COUPLING
#define TP_COUPLING 0.5
#endif
// A block coded with another option than its parent pays this share of its priced reference rate.
inline constexpr int64_t coupling_q16 = int64_t(TP_COUPLING * 65536);
// Measured split stop: before a block tries its split, the saving the split can still buy is taken as a
// share of the block's own coded cost (rate plus distortion over lambda, in bytes), and the work of the
// trial as a multiple of the work the block's own evaluation just took. The split is tried when
// saving > mu x work. Both are fitted per block and level, log-linear in the block's content and measured cost:
// log2 = constant + sum_i c_i log2(1 + 16 x_i) + c_q qindex + c_d log2(cost per pixel) + c_w log2(own work per pixel) +
// c_e min(0, log2(error / 4 %)), x_i the per-pixel features, the error the whole block's in per cent of a uniform quantiser's: a
// block coded almost exactly has little to gain. Fitted on blocks coded both ways as two Poisson regressions with the block's
// cost and own work as exposures (fit_split.py); integers throughout: logs and the result in sixteenths of an octave.
struct SplitReturn { int32_t constant; int32_t feature_q16[feature_count - 1]; int32_t qindex_q16, density_q16, work_q16, error_q16, price_q16; int32_t more[4]; };
// log2 of the price of work, bytes per unit, in sixteenths; the forecasts know 2^-22 to 2^-7.
constexpr int price_log2(int64_t price_q32) {
  const int p = log2_16(uint64_t(price_q32 > 1 ? price_q32 : 1)) - 32 * 16;
  return p < -22 * 16 ? -22 * 16 : p > -7 * 16 ? -7 * 16 : p;
}
#include "three_price_split.inc"
// The same for a 64x64 block searched by search_whole64(), from what is known of it: the work the plan expects of the block stands
// in the place of its own, which is the same at every setting, and the number of its luma coefficients in the place of the error.
// What tells most is error gathered in a few places: the part above twice the mean 8x8 cell, plus 2 %, against the block's cost.
// Then the bytes such a block costs, with the range of its luma in the place of its cost. Fitted on every 64x64 block of
// 182 tiles (q10 to 60, 4:4:4 and 4:2:0) and 16 film frames (q4 to 46), coded whole and split, at settings 1, .8, .5 and 0.
inline constexpr SplitReturn
  split_saving64{5, {-32932, 196, 9258, -11648, 7358, 0, -439, 15439, -15440}, 8243, 31800, 17143, 17674},
  split_work64{41, {1581, -8354, -3174, 9911, -16372, 0, -6952, -3011, -16148}, -2069, 24310, 14355, 3920},
  whole64_bytes{-48, {31664, 7399, 46852, 45241, 133555, 0, 4993, 61648, -81435}, -33676, 33384, 0, 0};
inline constexpr int split_excess64_q16 = 33678;
// Work brings one to two octaves less than its price at fast settings (measured between 1 and .8), where the stop matters.
inline constexpr int split_bias_sixteenths = 28;
// At 64x64 more: a split tried in vain costs little there, one refused up to half the picture. Not a part of the forecast, which
// the in-image loop compares with what splits saved.
inline constexpr int split_bias64_sixteenths = 12;
// log2 of one model's prediction for a block, in sixteenths: f its summed features (f[0] the area),
// cost_q16 its coded cost in Q16 bytes, work what coding it whole took, error as in the formula.
inline int split_log2(const SplitReturn *levels, const int32_t *f, int lvl, int qindex, int64_t cost_q16, int64_t work, int error, int price) {
  const SplitReturn &m = levels[lvl - 1];
  const int area = log2_16(uint64_t(f[0]));
  int64_t e = m.constant + (int64_t(m.qindex_q16) * qindex >> 16);
  for (unsigned i = 1; i < feature_count; ++i)
    e += (int64_t(m.feature_q16[i - 1]) * (log2_16(uint64_t(f[0]) + 16 * uint64_t(f[i] > 0 ? f[i] : 0)) - area)) >> 16;
  e += (int64_t(m.density_q16) * (log2_16(uint64_t(cost_q16 > 1 ? cost_q16 : 1)) - 256 - area)) >> 16;
  e += (int64_t(m.work_q16) * (log2_16(uint64_t(work > 1 ? work : 1)) - area)) >> 16;
  e += (int64_t(m.error_q16) * error) >> 16;
  e += (int64_t(m.price_q16) * price) >> 16;
  return int(e < -32 * 16 ? -32 * 16 : e > 8 * 16 ? 8 * 16 : e);
}
// Below this share of its cost per multiple of its own work a split is tried at random only: 2 % where work is dear, a quarter
// of that from 2^-15 bytes per unit on, and falling as the price does below 2^-20, where it alone would refuse splits. Q16; price in sixteenths of an octave.
TINY_WASM_NOINLINE inline uint32_t split_floor(int price) {
  return uint32_t(scale_exp2(1310, price > -11 * 16 ? 0 : price < -20 * 16 ? price + 18 * 16 : price < -15 * 16 ? -32 : (price + 11 * 16) / 2));
}
// What coding the block whole left of its luma: the error of the worst and of the best quarter against their mean and the error
// per pixel, as logs in sixteenths, and whether it took a palette. The spread of the content itself tells nothing more.
TINY_WASM_NOINLINE inline void residual_shape(const int32_t *quarter, int area, bool palette, int *out) {
  int64_t sum = 0, most = 0, least = int64_t(1) << 40;
  for (int i = 0; i < 4; ++i) { const int64_t q = quarter[i]; sum += q; if (q > most) most = q; if (q < least) least = q; }
  const int64_t floor = area * 20;   // .02 per pixel, in thousandths
  const int all = log2_16(uint64_t(sum * 1000 + floor));
  out[0] = log2_16(uint64_t(most * 4000 + floor)) - all; out[1] = log2_16(uint64_t(least * 4000 + floor)) - all;
  out[2] = log2_16(uint64_t(sum * 1000 + area * 50)) - log2_16(uint64_t(area) * 1000); out[3] = palette;
}
// What that adds to a forecast: three slopes in Q16, and sixteenths for a palette.
inline int more_log2(const SplitReturn &m, const int *x) {
  return int((int64_t(m.more[0]) * x[0] + int64_t(m.more[1]) * x[1] + int64_t(m.more[2]) * x[2]) >> 16) + m.more[3] * x[3];
}
// A block's features as log2 densities, in sixteenths.
inline void log_densities(const int32_t *f, int16_t *k) {
  const int area = log2_16(uint64_t(f[0]));
  for (unsigned i = 1; i < feature_count; ++i) k[i] = int16_t(log2_16(uint64_t(f[0]) + 16 * uint64_t(f[i] > 0 ? f[i] : 0)) - area);
}
// In-image loop of the split stop: what the splits tried saved and took against their forecasts corrects the ratio for the blocks
// still to come: by a share n / (n + 4) of the logarithm after n tries, less the further a block's features are from the mean of
// those tried (halved at two octaves per feature). Tries in a row that saved nothing lower it further, for blocks of their
// size and like them (halved at an octave): by an octave after eight at 8x8, and at each larger size after half as many, as a
// picture has fewer of them. A block coded whole with more error than those is not like them: error, its log2 in sixteenths, counts
// as four features. Without it tiles of thin lines lost 6 to 12 dB at high qualities for 3 % of the bytes.
struct SplitLoop {
  int64_t real_saving, model_saving, real_work, model_work, n;   // Q16 bytes, Q16 bytes, units, units
  int32_t seen[feature_count];                                   // sums over the n tries
  struct Dry { int32_t n, seen[feature_count], error; } dry[4];   // per size: tries since the last that saved, their sums
  void reset() { *this = {}; }
  int correction(const int16_t *k, int lvl, int error) const {   // sixteenths
    if (n == 0) return 0;
    const int lr = (log2_16(uint64_t(real_saving + 65536)) - log2_16(uint64_t(model_saving + 65536))) -
                   (log2_16(uint64_t(real_work + 64)) - log2_16(uint64_t(model_work + 64)));
    int64_t far = 0;
    for (unsigned i = 1; i < feature_count; ++i) { const int64_t d = k[i] - seen[i] / int32_t(n); far += d * d; }
    constexpr int64_t half = 32 * 32 * (feature_count - 1);
    const Dry &run = dry[lvl - 1];
    int64_t apart = 0;
    if (run.n) {
      for (unsigned i = 1; i < feature_count; ++i) { const int64_t d = k[i] - run.seen[i] / run.n; apart += d * d; }
      const int64_t d = error - run.error / run.n;
      if (d > 0) apart += 4 * d * d;
    }
    return int(int64_t(lr) * n / (n + 4) * half / (half + far) -
               int64_t(log2_16(uint64_t(8 + (run.n << (lvl - 1)))) - 3 * 16) * (half / 4) / (half / 4 + apart));
  }
  void tally(int lvl, int error, const int16_t *k, int64_t saving_q16, int64_t forecast_q16, int64_t work, int64_t forecast_work) {
    real_saving += saving_q16; model_saving += forecast_q16; real_work += work; model_work += forecast_work; ++n;
    Dry &run = dry[lvl - 1];
    if (saving_q16 > 0) run = {};
    else { ++run.n; run.error += error; for (unsigned i = 1; i < feature_count; ++i) run.seen[i] += k[i]; }
    for (unsigned i = 1; i < feature_count; ++i) seen[i] += k[i];
  }
};

class Controller {
public:
  static constexpr int cell = 32, groups = 16, frame_cells = 4 * groups;
  // Colour's cells, then those of a lossy alpha frame, which is coded after it on the same budget and at the same price.
  static constexpr int cell_count = 2 * frame_cells;
  int base;                           // first cell of the frame being planned or coded
  unsigned count;
  int64_t price;                      // Q32 bytes per work unit
  // Exponents of the prices the image can get. The dearest is effort's, or the end of the scale. Work the budget leaves over
  // still has to earn something: the cheapest is a 32nd of the dearest or of effort's at the same setting.
  int dearest, cheapest;
  int64_t w0[cell_count], r0[cell_count], dr[cell_count][max_options], dw[cell_count][max_options];   // Q32
  int64_t sum[cell_count][feature_count];   // features of the group's quadrants
  int64_t pixels[cell_count];         // of each cell; 0: not coded
  unsigned superblocks;
  const Model *model;
  int qindex;                         // of colour

  unsigned group(unsigned sb) const { return superblocks <= groups ? sb : unsigned(uint64_t(sb) * groups / superblocks); }

  // First pass: reset, then add every superblock.
  void gather(unsigned superblock_count, bool alpha) {
    superblocks = superblock_count;
    base = alpha ? frame_cells : 0;
    __builtin_memset(sum[base], 0, sizeof sum / 2);
  }
  TINY_WASM_NOINLINE TINY_WASM_SIZE void add(unsigned sb, const Features &features) {
    for (int j = 0; j < 4; ++j) {
      int32_t f[feature_count];
      features.block(j % 2 * cell, j / 2 * cell, cell, f);
      for (unsigned k = 0; k < feature_count; ++k) sum[base + 4 * group(sb) + j][k] += f[k];
    }
  }

  // The frame's feature sums at the scale of a 256x256 tile.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void totals(int32_t out[feature_count]) const {
    for (unsigned k = 0; k < feature_count; ++k) {
      int64_t v = 0, pixels = 0;
      for (int c = base; c < base + frame_cells; ++c) { v += sum[c][k]; pixels += sum[c][area]; }
      out[k] = int32_t(v * 65536 / pixels);
    }
    Features::add_frame_features(out);
  }

  struct CellModel { int64_t w0, r0, dr[max_options], dw[max_options]; };   // Q32, for 1024 pixels
  // `pixels` of content like `f` (summed over them): the model of a full cell of it.
  TINY_WASM_SIZE TINY_WASM_NOINLINE CellModel cell_model(const int64_t *total, int64_t pixels) const {
    CellModel c = {};
    if (!pixels) return c;
    int32_t f[feature_count];
    for (unsigned k = 0; k < feature_count; ++k) f[k] = int32_t(total[k] * (cell * cell) / pixels);
    Features::add_frame_features(f);
    c.w0 = dot(model->w0, f); c.r0 = dot(model->r0, f);
    if (c.w0 < 0) c.w0 = 0;
    if (c.r0 < 0) c.r0 = 0;
    for (unsigned o = 1; o < count; ++o) {
      c.dr[o] = delta(model->dr[o], f, c.r0, 10);   // 32x32 cells
      c.dw[o] = delta(model->dw[o], f, c.w0, 10);
    }
    return c;
  }

  // The gathered frame's cells at its own qindex.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void model_cells(const Model &m, unsigned option_count) {
    model = &m;
    count = option_count;
    for (int c = base; c < base + frame_cells; ++c) {   // group c / 4, quadrant c % 4
      pixels[c] = sum[c][area];
      const CellModel v = cell_model(sum[c], pixels[c]);
      w0[c] = v.w0; r0[c] = v.r0;
      for (unsigned o = 0; o < count; ++o) { dr[c][o] = v.dr[o]; dw[c][o] = v.dw[o]; }
    }
  }

  // `keep_price`: a lossy alpha frame goes on at colour's price, which already allows for it. Lossless colour sets none (0).
  TINY_WASM_NOINLINE TINY_WASM_SIZE void start(const Model &m, unsigned option_count, int64_t frame_budget, bool keep_price) {
    model_cells(m, option_count);
    if (!keep_price || !price) solve(frame_budget);
  }

  unsigned option(unsigned c, int64_t at) const { return option(dr[c], dw[c], at); }
  TINY_TP_SIZE TINY_TP_APART unsigned option(const int64_t *dr, const int64_t *dw, int64_t at) const {
    unsigned best = 0;
    int64_t best_cost = 0;
    for (unsigned o = 1; o < count; ++o) {
      const int64_t cost = lagrangian(at, dr[o], dw[o]);
      if (cost < best_cost) { best_cost = cost; best = o; }
    }
    return best;
  }

  // The options' work leaves out the trials bought inside them, which grow as the price falls: real over modelled work
  // (Q8) by octaves of price x work / bytes, from -12 to 1. Colour's work also falls with a coarser quantiser than the last one the
  // options were fitted at, by 2^(-1/70) a step, and grows with the bytes per pixel, a sixth for twice as many from 1/16 on:
  // sixteenths of an octave in 256ths. Fitted together (fit_image_work.py). Alpha, from 72 tiles, has no rectangles.
  static constexpr int coarser_step = -59, denser_step = 61;
  static constexpr uint16_t trial_share[2][14] = {{1695, 1330, 1066, 862, 678, 518, 389, 297, 234, 203, 187, 178, 173, 167},
                                                 {675, 664, 704, 591, 564, 505, 447, 400, 360, 290, 238, 188, 170, 120}};
  // `work`, `rate`: Q32, for a cell, at price `at`; work units with the trials.
  TINY_WASM_NOINLINE TINY_WASM_SIZE int64_t with_trials(int64_t work, int64_t rate, int64_t at, bool alpha) const {
    const int64_t w = work >> 32, r = rate >> 32;
    int x = log2_16(uint64_t(at) + 1) - 512 + log2_16(uint64_t(w > 0 ? w : 0) + 1) - log2_16(uint64_t(r > 0 ? r : 0) + 1) + 192;
    x = x < 0 ? 0 : x > 207 ? 207 : x;
    const auto &t = trial_share[alpha];
    const int64_t all = w * (t[x >> 4] * (16 - (x & 15)) + t[(x >> 4) + 1] * (x & 15)) >> 12;
    if (alpha) return all;
    const int coarser = qindex > knot_qindex[0] ? qindex - knot_qindex[0] : 0;
    return scale_exp2(all, (coarser * coarser_step + (log2_16(uint64_t(r > 0 ? r : 0) + 1) - 96) * denser_step) >> 8);
  }

  // Forecast work of the image at a price.
  TINY_WASM_NOINLINE TINY_WASM_SIZE int64_t work_at(int64_t at) const {
    int64_t w = 0;
    for (unsigned c = 0; c < cell_count; ++c)
      if (pixels[c]) { const unsigned o = option(c, at); w += with_trials(w0[c] + dw[c][o], r0[c] + dr[c][o], at, c >= frame_cells) * pixels[c] / (cell * cell); }
    return w;
  }

  // One price for the whole image. A block's work is worth the same wherever it lies, so what the forecast missed is not
  // made up for in the blocks that are left. Between two sixteenths of an octave the price follows the work, so that it moves
  // continuously with content, quality and budget.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void solve(int64_t budget) {
    int hi = dearest, lo = cheapest;
    price = price_q32(hi);
    int64_t w_hi = work_at(price), w_lo = work_at(price_q32(lo));
    if (w_hi >= budget) return;
    if (w_lo <= budget) { price = price_q32(lo); return; }
    while (hi - lo > 1) {
      const int mid = (lo + hi) / 2;
      const int64_t w = work_at(price_q32(mid));
      if (w > budget) { lo = mid; w_lo = w; } else { hi = mid; w_hi = w; }
    }
    price = price_q32(hi);
    if (w_lo > w_hi) price -= int64_t(double(price - price_q32(lo)) * double(budget - w_hi) / double(w_lo - w_hi));
  }
};

} // namespace tuning::three_price
#endif
