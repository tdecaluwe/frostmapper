// SPDX-License-Identifier: BSD-2-Clause
// Three-price speed control: every block minimises D + lambda R + mu W.
//   lambda (price of bits) comes from quality, as before.
//   speedTune sets an absolute tile work budget B in work units: the fitted sum of the kernel counters
//     (three_price_work.inc), so effort never depends on a clock, a machine or its load.
//   mu (price of work) is internal and shared by every block of the tile, so every block makes the same
//     marginal trade-off and the blocks' choices add up to the tile's optimal allocation (Everett).
// Content enters through continuous, additive features of 8x8 units (summed-area tables give any block's
// features in O(1)). Each search option's rate change and work change are linear in those features, with
// coefficients fitted offline (bench/three_price/calibrate.py) per quality grid point and interpolated
// linearly in quality. A block picks the option with the least  rho * dR(f) + mu * beta * dW(f);
// rho and beta are the tile's measured rate and work over the model's prediction (closed loop), and mu is
// re-solved after every superblock so the remaining blocks spend the remaining budget.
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
//   context   area x log2(1 + distinct colours of the tile) / 4: the tile's palette size, continuous
//   mono      area of a greyscale tile
//   palette   pixels covered by the unit's four most frequent colours, counted until a 17th distinct colour
//             appears: the complement of the residual a 4-colour palette leaves (maps fit, photos do not)
//   mixed     palette x distinct colours / 16: dominant colours plus many minor ones (antialiased lines and
//             text), where finer partitions and full trials pay most; a product per unit, so still additive
enum Feature : unsigned { area, grad_y, grad_c, edges, flat, colours, context, mono, palette, mixed, feature_count };
inline constexpr int unit = 8, units = 64 / unit;

inline constexpr int quality_grid[] = {35, 45, 55, 65, 75, 85, 95};
inline constexpr unsigned quality_count = sizeof(quality_grid) / sizeof(quality_grid[0]);
// The calibration measures every point of quality_grid. The model is a curve through that data for each coefficient,
// linear between these qualities and constant outside: held out, it chooses options as well as a fit per grid point.
inline constexpr int knot_quality[] = {35, 65, 95};
inline constexpr unsigned knot_count = sizeof(knot_quality) / sizeof(knot_quality[0]);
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
  // Tile work units at speedTune 1, 1/2 and 0: fixed, so tools never move the speed curve. s = 1 is the reference
  // (cheapest) search of all but the cheapest tenth of tiles; s = 0 the least-bytes option of 90 % of tiles.
  int64_t budget_min, budget_mid, budget_max;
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
// point with measurements (three_price_measured.def). A block enables it when its saving, priced at rho,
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
  uint8_t quality;   // index into quality_grid
  Estimate value;
};
inline constexpr Measured measured[] = {
#define TP_MEASURED(name, quality, work, saving) {ProposalId::name, quality, {work, saving}},
#include "three_price_measured.def"
#undef TP_MEASURED
    {ProposalId::Count, 0, {0, 0}}};

constexpr Estimate price(unsigned p, unsigned quality) {
  for (const auto &m : measured)
    if (unsigned(m.id) == p && m.quality == quality) return m.value;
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
    while (at + 1 < quality_count && quality_grid[at] < knot_quality[q]) ++at;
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
  if (!(c.budget_min > 0 && c.budget_mid > c.budget_min && c.budget_max > c.budget_mid)) return false;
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

// Octaves (in sixteenths) from one budget to a larger one, computed at compile time.
constexpr int budget_span(int64_t from, int64_t to) {
  int e = 0;
  while (scale_exp2(from, e + 1) <= to) ++e;
  return e;
}
inline constexpr int fast_span_sixteenths = budget_span(calibration.budget_min, calibration.budget_mid);
inline constexpr int slow_span_sixteenths = budget_span(calibration.budget_mid, calibration.budget_max);

// speedTune -> absolute budget in work units: logarithmic on each half, through the three measured
// budgets (continuous at s = 1/2). The speed is read in 1/1024 steps; the rest is integer.
// Above s = 13/16 (the app's fastest setting) the budget falls a further fast_extra_sixteenths by s = 1,
// linearly in octaves: the fastest settings reach the cheapest search that still pays on easy tiles,
// where a fixed budget would otherwise buy more search than the content needs. The price ceiling keeps
// a budget below that from buying the cheap search where it costs more bytes than it saves.
#ifndef TP_FAST_EXTRA_OCTAVES
#define TP_FAST_EXTRA_OCTAVES 1
#endif
inline constexpr int fast_extra_sixteenths = int(TP_FAST_EXTRA_OCTAVES * 16 + 0.5);
// Pricing the trials inside a leaf made the fastest setting cheaper. It keeps its work and
// spends what the trials save: the price ceiling is 14/16 of an octave lower at s = 1, fading out at s = 0.7.
#ifndef TP_FAST_SHIFT
#define TP_FAST_SHIFT 14
#endif
constexpr int ceiling_shift(double speed) {   // sixteenths of an octave
  return speed <= 0.7 ? 0 : -int(((speed < 1 ? speed : 1) - 0.7) * (TP_FAST_SHIFT / 0.3) + 0.5);
}
constexpr int64_t budget(double speed) {
  const int s1024 = speed <= 0 ? 0 : speed >= 1 ? 1024 : int(speed * 1024 + 0.5);
  const int extra = s1024 > 832 ? (s1024 - 832) * fast_extra_sixteenths / 192 : 0;
  return s1024 >= 512 ? scale_exp2(calibration.budget_min, (1024 - s1024) * fast_span_sixteenths / 512 - extra)
                      : scale_exp2(calibration.budget_mid, (512 - s1024) * slow_span_sixteenths / 512);
}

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

// The model at any quality: linear interpolation between the neighbouring knots (continuous).
TINY_WASM_NOINLINE TINY_WASM_SIZE inline void interpolate(Model &out, int quality, int32_t proposal_work[], int32_t proposal_saving[]) {
  unsigned i = 0;
  while (i + 2 < knot_count && quality > knot_quality[i + 1]) ++i;
  const int span = knot_quality[i + 1] - knot_quality[i];
  const int t = quality < knot_quality[i] ? 0 : quality > knot_quality[i + 1] ? span : quality - knot_quality[i];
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

// log2(1 + colours) in sixteenths, linear between powers of two: the context feature of 64 pixels.
inline int32_t colour_context(int tile_colours) {
  int lg = 0;
  while (lg < 30 && (2 << lg) <= 1 + tile_colours) ++lg;
  return 16 * lg + int32_t((int64_t(1 + tile_colours - (1 << lg)) << 4) >> lg);
}

struct Features {
  int32_t sat[feature_count][units + 1][units + 1];
  // Frame-wide: monochrome, and the colour context, known once the whole frame has been seen.
  static inline bool grey;
  static inline int32_t context_per_unit;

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
      int32_t row_gy[units] = {}, row_gc[units] = {}, row_ed[units] = {}, row_fl[units] = {};
      const int y0 = uy * unit, y1 = y0 + unit < height ? y0 + unit : height;
      for (int y = y0; y < y1; y += gradient_step) {
        const uint8_t *l0 = src[0] + y * stride, *l1 = src[1] + y * stride, *l2 = src[2] + y * stride;
        const uint8_t *d0 = l0 + stride, *d1 = l1 + stride, *d2 = l2 + stride;
        const uint8_t *u0 = l0 - stride, *u1 = l1 - stride, *u2 = l2 - stride;
        const bool row_above = y || has_above;
        for (int x = 0; x < width; x += gradient_step) {
          const int l = l0[x], dx = l0[x + 1] - l, dy = d0[x] - l;
          const int ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
          const int u = l1[x], v = l2[x];
          const int ux1 = l1[x + 1] - u, uy1 = d1[x] - u, vx1 = l2[x + 1] - v, vy1 = d2[x] - v;
          const int xp = x - 1;
          row_gy[x / unit] += ax + ay;
          row_ed[x / unit] += (ax >= 48) + (ay >= 48);
          row_gc[x / unit] += (ux1 < 0 ? -ux1 : ux1) + (uy1 < 0 ? -uy1 : uy1) + (vx1 < 0 ? -vx1 : vx1) + (vy1 < 0 ? -vy1 : vy1);
          row_fl[x / unit] += (x || has_left) & row_above & (l0[xp] == l) & (u0[x] == l) & (l1[xp] == u) &
                              (u1[x] == u) & (l2[xp] == v) & (u2[x] == v);
        }
      }
      for (int ux = 0; ux < units; ++ux) {
        int32_t v[feature_count] = {};
        const int x0 = ux * unit, x1 = x0 + unit < width ? x0 + unit : width;
        const int pixels = x1 > x0 && y1 > y0 ? (x1 - x0) * (y1 - y0) : 0;
        v[area] = pixels;
        uint32_t seen[16];
        int count[16] = {};
        int k = 0, last = 0;
        const int32_t gy = row_gy[ux], gc = row_gc[ux], ed = row_ed[ux], fl = row_fl[ux];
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
        for (int t = 0; t < 4; ++t) {   // the four largest counts (partial selection, k <= 16)
          int best = 0;
          for (int i = 1; i < k; ++i) if (count[i] > count[best]) best = i;   // counts past k are zero
          v[palette] += count[best];
          count[best] = 0;
        }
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

  // The two frame-wide features follow from the area.
  static void add_frame_features(int32_t out[feature_count]) {
    out[context] = context_per_unit * out[area] / (unit * unit);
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

// Price grid: mu = 2^(e/16) bytes per work unit, e in [price_min, price_max]; returned in Q32.
inline constexpr int price_min = -40 * 16, price_max = 4 * 16;
constexpr int64_t price_q32(int e) { return scale_exp2(int64_t(1) << 32, e); }

// The Lagrangian of an option, in Q32 bytes: rho (Q16) x dR + price (Q32 bytes per unit) x dW.
// dR and dW are Q32 model outputs; the shifts keep every product inside int64 for the bounded ranges.
constexpr int64_t lagrangian(int64_t rho_q16, int64_t price, int64_t dr_q32, int64_t dw_q32) {
  return rho_q16 * (dr_q32 >> 16) + price * (dw_q32 >> 32);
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

// The tile controller. Planning cells are 32x32 blocks in superblock order. The price is set so that the
// modelled work of the remaining cells, scaled by beta, equals the remaining budget. beta and rho are the
// ratios of measured to modelled work and bytes of the superblocks done so far (Q16), each with a prior
// worth one superblock, so a tile whose content the features misjudge corrects its prices before the next
// superblock. The cells' option dot products are computed once per tile.
// Frames above 16 superblocks plan with 16 groups of consecutive ones: a planning cell is then the mean of its group's
// quadrants and stands for the pixels of the group still to code, so time and memory do not grow with the frame.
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
// rho x saving > mu x work. Share and multiple are fitted per block (split_log2 below); the bias is an
// overall level in sixteenths of an octave on their ratio.
#ifndef TP_SPLIT_BIAS_SIXTEENTHS
#define TP_SPLIT_BIAS_SIXTEENTHS 16   // +1 octave: screen -0.33 % (0: -0.31, +2: -0.29, -1: +0.08)
#endif
#ifndef TP_CEILING_OCTAVES
#define TP_CEILING_OCTAVES 3   // screen of 119 tiles against 27eb02e: objective -0.57 % (2: -0.50 %)
#endif
// The split's saving share over its work multiple, log-linear in the block's content and measured cost:
// log2 ratio = constant + sum_i c_i log2(1 + 16 x_i) + c_lvl lvl + c_q quality + c_d log2(cost per pixel),
// x_i the per-pixel features. Fitted as two Poisson regressions with the block's cost and own work as
// exposures (fit_split.py); integers throughout: logs and the result in sixteenths of an octave.
struct SplitReturn { int32_t constant; int32_t feature_q16[feature_count - 1]; int32_t level_q16, quality_q16, density_q16; };
#include "three_price_split.inc"
constexpr int log2_16(uint64_t v) {   // log2(v) in sixteenths, linear between powers of two; v >= 1
  int e = 63 - __builtin_clzll(v);
  return 16 * e + int(e >= 4 ? (v >> (e - 4)) & 15 : (v << (4 - e)) & 15);
}
// log2 of one model's prediction for a block, in sixteenths: f its summed features (f[0] the area),
// cost_q16 its coded cost in Q16 bytes.
inline int split_log2(const SplitReturn &m, const int32_t *f, int lvl, int quality, int64_t cost_q16) {
  const int area = log2_16(uint64_t(f[0]));
  int64_t e = m.constant + ((int64_t(m.level_q16) * lvl + int64_t(m.quality_q16) * quality) >> 16);
  for (unsigned i = 1; i < feature_count; ++i)
    e += (int64_t(m.feature_q16[i - 1]) * (log2_16(uint64_t(f[0]) + 16 * uint64_t(f[i] > 0 ? f[i] : 0)) - area)) >> 16;
  e += (int64_t(m.density_q16) * (log2_16(uint64_t(cost_q16 > 1 ? cost_q16 : 1)) - 256 - area)) >> 16;
  return int(e < -32 * 16 ? -32 * 16 : e > 8 * 16 ? 8 * 16 : e);
}
// Savings loop for the split rule: within the tile, the realised saving and work of every split tried
// against the two models' predictions. The log ratio (saving over work), damped by the number of
// observations n as n / (n + split_loop_prior), corrects the share for the blocks still to come.
#ifndef TP_SPLIT_LOOP_PRIOR
#define TP_SPLIT_LOOP_PRIOR 16   // held out with the band: -0.61 % / 68 cells (no loop: -0.60 / 70); screen 16: -0.07 %, 64: -0.05, 256: -0.01
#endif
inline constexpr int64_t split_loop_prior = TP_SPLIT_LOOP_PRIOR;
// What a tried block taught holds for blocks like it: the loop also keeps the mean of the tried blocks' features
// (log2 densities, sixteenths), and a block's correction shrinks with its distance from that mean.
#ifndef TP_SPLIT_NEAR
#define TP_SPLIT_NEAR 16   // distance that halves the correction, sixteenths of an octave per feature
#endif
struct SplitLoop {
  int64_t real_saving, model_saving, real_work, model_work, n;   // Q16 bytes, Q16 bytes, units, units
  int32_t seen[feature_count];                                   // sums over the n tried blocks
  void reset() { *this = {}; }
  static void kind(const int32_t *f, int16_t *k) {
    const int area = log2_16(uint64_t(f[0]));
    for (unsigned i = 1; i < feature_count; ++i) k[i] = int16_t(log2_16(uint64_t(f[0]) + 16 * uint64_t(f[i] > 0 ? f[i] : 0)) - area);
  }
  int correction(const int16_t *k) const {   // sixteenths
    if (n == 0 || split_loop_prior < 0) return 0;
    const int lr = (log2_16(uint64_t(real_saving + 65536)) - log2_16(uint64_t(model_saving + 65536))) -
                   (log2_16(uint64_t(real_work + 64)) - log2_16(uint64_t(model_work + 64)));
    int64_t far = 0;   // summed squared distance
    for (unsigned i = 1; i < feature_count; ++i) { const int64_t d = k[i] - seen[i] / int32_t(n); far += d * d; }
    constexpr int64_t half = int64_t(TP_SPLIT_NEAR) * TP_SPLIT_NEAR * (feature_count - 1);
    return int(int64_t(lr) * n / (n + split_loop_prior) * half / (half + far));
  }
  void tally(const int16_t *k, int64_t saving_q16, int64_t model_saving_q16, int64_t work, int64_t model_work_units) {
    real_saving += saving_q16; model_saving += model_saving_q16; real_work += work; model_work += model_work_units; ++n;
    for (unsigned i = 1; i < feature_count; ++i) seen[i] += k[i];
  }
};
#ifndef TP_SPLIT_CHEAP_OCTAVES
#define TP_SPLIT_CHEAP_OCTAVES 2
#endif
inline constexpr int split_cheap_octaves = TP_SPLIT_CHEAP_OCTAVES;   // the one-mode child trial band above the stop
#ifndef TP_CEILING_LOOP
#define TP_CEILING_LOOP 1
#endif
inline constexpr bool ceiling_loop = TP_CEILING_LOOP;
#ifndef TP_HEAVY_TILT_Q16
#define TP_HEAVY_TILT_Q16 65536   // 1 octave per octave of excess: held out -0.60 % / 75 cells, s1 effort CV 0.49 (none: -0.61 % / 68, 0.56)
#endif
#ifndef TP_HEAVY_REFERENCE
#define TP_HEAVY_REFERENCE 4   // 2 before the smooth budget, whose fast budgets are half as large
#endif
inline constexpr int64_t heavy_tilt_q16 = TP_HEAVY_TILT_Q16;   // octaves of ceiling per octave of excess work (Q16)
inline constexpr uint64_t heavy_reference = TP_HEAVY_REFERENCE;   // the excess counts from this multiple of the budget
inline constexpr int ceiling_octaves = TP_CEILING_OCTAVES;   // the dearest work a tile buys: 0.125 % of its bytes per 1 % of work

class Controller {
public:
  static constexpr int cell = 32, groups = 16, frame_cells = 4 * groups;
  // Colour's cells, then those of a lossy alpha frame, which is coded after it on the same budget and at the same price.
  static constexpr int cell_count = 2 * frame_cells;
  int base;                           // first cell of the frame being planned or coded
  int64_t done;                       // work of the frame before it
  unsigned count;
  int64_t budget, price;              // work units; Q32 bytes per work unit
  int shift = 0;                      // sixteenths of an octave the speed moves the price ceiling (ceiling_shift)
  int64_t speed_budget = 0;           // the speed's budget before the alpha frame's work (heavy-tile tilt)
  int e;                              // price exponent (sixteenths of an octave)
  int64_t beta, rho, sigma;           // Q16; sigma: realised over modelled saving of options other than the reference
  int64_t ref_bytes, ref_model, alt_bytes, alt_model, alt_delta;   // Q16 bytes, leaves coded so far
  int64_t opt_bytes[max_options], opt_model[max_options], opt_delta[max_options];   // the same, per option
  int64_t sigma_o[max_options];       // Q16: per-option savings correction, shrunk toward sigma
  int64_t spent, spent_model, bytes, bytes_model, prior_work, prior_bytes;   // work units, bytes
  int64_t w0[cell_count], r0[cell_count], dr[cell_count][max_options], dw[cell_count][max_options];   // Q32
  int64_t sum[cell_count][feature_count];   // features of the group's quadrants
  int64_t remaining[cell_count];      // pixels still to code
  unsigned superblocks;
  const Model *model;
  int e_max;                          // the dearest work the tile buys (ceiling_octaves)
  int64_t ceiling0;                   // the ceiling from the model's priors (Q32)
  int64_t floor_work;                 // modelled work of the whole tile at its (tilted) price ceiling
  bool saturated;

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

  // The gathered frame's cells at its own quality.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void model_cells(const Model &m, unsigned option_count) {
    model = &m;
    count = option_count;
    for (int c = base; c < base + frame_cells; ++c) {   // group c / 4, quadrant c % 4
      remaining[c] = sum[c][area];
      const CellModel v = cell_model(sum[c], remaining[c]);
      w0[c] = v.w0; r0[c] = v.r0;
      for (unsigned o = 0; o < count; ++o) { dr[c][o] = v.dr[o]; dw[c][o] = v.dw[o]; }
    }
  }

  // `work_done`: what the frame before this one took of the budget. Its price ceiling holds for this one too.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void start(const Model &m, unsigned option_count, int64_t frame_budget, int64_t work_done) {
    const int64_t last_ceiling = work_done ? price_q32(e_max) : 0;
    model_cells(m, option_count);
    done = work_done;
    budget = frame_budget; price = 0; e = price_min; beta = rho = sigma = 65536; saturated = false;
    ref_bytes = ref_model = alt_bytes = alt_model = alt_delta = 0;
    for (unsigned o = 0; o < max_options; ++o) { opt_bytes[o] = opt_model[o] = opt_delta[o] = 0; sigma_o[o] = 65536; }
    spent = spent_model = bytes = bytes_model = prior_work = prior_bytes = 0;
    for (int c = 0; c < cell_count; ++c) if (remaining[c]) {
      prior_work += (w0[c] >> 32) * remaining[c] / (cell * cell);
      prior_bytes += (r0[c] >> 32) * remaining[c] / (cell * cell);
    }
    // Price ceiling: past mu = R / (2^ceiling_octaves W) a cheaper search no longer pays, so an unreachable
    // budget stops there instead of trading any number of bytes for a work difference inside the model's
    // error. Two octaves below the 1 %-for-1 % point (one octave: -0.31 %, 78/702 cells > 1 %; two: -0.33 %,
    // 73, held out against 1b314b1): the linear model under-predicts the large savings of
    // full searches on line and text maps (about 1.6x on kv-grey), and those savings also spill over into
    // neighbouring blocks, which a per-block prediction cannot see.
    const int64_t ratio = prior_work > 0 ? (prior_bytes << 32) / prior_work : price_q32(price_max);
    const int64_t ceiling = work_done ? last_ceiling : scale_exp2(ratio, shift - 16 * ceiling_octaves);
    ceiling0 = ceiling;
    set_ceiling(ceiling);
    prior_work /= superblocks; prior_bytes /= superblocks;   // one superblock
    if (prior_work < 1) prior_work = 1;
    if (prior_bytes < 1) prior_bytes = 1;
  }

  // The ceiling on the 1/16-octave grid.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void set_ceiling(int64_t ceiling) {
    int lo = price_min, hi = price_max;
    while (hi - lo > 1) {
      const int mid = (lo + hi) / 2;
      (price_q32(mid) >= ceiling ? hi : lo) = mid;
    }
    e_max = hi;
  }

  unsigned option(unsigned c, int64_t at) const { return option(dr[c], dw[c], at); }
  unsigned option(const int64_t *dr, const int64_t *dw, int64_t at) const {
    unsigned best = 0;
    int64_t best_cost = 0;
    for (unsigned o = 1; o < count; ++o) {
      const int64_t cost = lagrangian(saving_rho(o), at, dr[o], dw[o]);
      if (cost < best_cost) { best_cost = cost; best = o; }
    }
    return best;
  }

  // Modelled work (uncorrected, work units) of what is left to code in cells [first, end) at a price.
  TINY_WASM_NOINLINE TINY_WASM_SIZE int64_t work_at(unsigned first, int64_t at) const {
    int64_t w = 0;
    for (unsigned c = first; c < cell_count; ++c)
      if (remaining[c]) w += ((w0[c] + dw[c][option(c, at)]) >> 32) * remaining[c] / (cell * cell);
    return w;
  }

  // floor(sqrt(a^2 + b^2)); beyond 2^31 in steps of a power of two.
  static int64_t hypotenuse(int64_t a, int64_t b) {
    int shift = 0;
    while (((a | b) >> shift) >= int64_t(1) << 31) ++shift;
    a >>= shift; b >>= shift;
    return int64_t(root(uint64_t(a * a) + uint64_t(b * b))) << shift;
  }
  static uint64_t root(uint64_t v) {   // floor(sqrt(v))
    uint64_t r = 0;
    for (uint64_t bit = uint64_t(1) << 62; bit; bit >>= 2) {
      if (v >= r + bit) { v -= r + bit; r = (r >> 1) + bit; } else r >>= 1;
    }
    return r;
  }

  // Heavy-tile tilt: a tile whose projected work at the ceiling runs past heavy_reference x its budget
  // pays a ceiling raised by heavy_tilt octaves per octave of excess, so the dearest tiles give up
  // their least productive search first and effort spreads less across tiles. Continuous, and nil
  // for tiles within the reference.
  // `modelled` is the work at the ceiling.
  TINY_WASM_NOINLINE TINY_WASM_SIZE int tilted_ceiling(int64_t modelled, int64_t used) const {
    if (heavy_tilt_q16 <= 0 || speed_budget <= 0) return e_max;
    const int64_t projected = used + (modelled * beta >> 16);
    const int excess = log2_16(uint64_t(projected > 1 ? projected : 1)) - log2_16(uint64_t(speed_budget) * heavy_reference);
    const int raised = e_max + int(int64_t(excess) * heavy_tilt_q16 >> 16);
    return excess <= 0 ? e_max : raised > price_max ? price_max : raised;
  }

  // Re-solve the price for the superblocks from `sb` on, given the work already used: bisection over the
  // 1/16-octave grid.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void plan(unsigned sb, int64_t used) {
    const unsigned first = base + 4 * group(sb);
    used += done;
    // The work the tile takes at its price ceiling is a floor under any budget. Passing from one to the other
    // at a hard maximum leaves every speed below the floor with the same output while its neighbours still
    // buy cheaper work; the root of the sum of squares stays above both and rises with the budget throughout.
    const int64_t at_ceiling = work_at(first, price_q32(e_max));
    if (sb == 0) {
      const int tilted = tilted_ceiling(at_ceiling, done);
      floor_work = tilted == e_max ? at_ceiling : work_at(first, price_q32(tilted));
    }
    const int64_t floor = done + (floor_work * beta >> 16);
    const int64_t left = hypotenuse(budget > 0 ? budget : 0, floor) - used;
    const int64_t target = left > 0 ? (left << 16) / beta : 0;
    saturated = false;
    if (at_ceiling <= target && work_at(first, 0) <= target) {
      // Every option that is predicted to save bytes is bought: a larger budget has nothing left to buy.
      saturated = true; e = price_min; price = 0;
      return;
    }
    int lo = price_min, hi = e_max;
    if (at_ceiling > target) {
      hi = tilted_ceiling(at_ceiling, used);
      if (hi > e_max && work_at(first, price_q32(hi)) <= target) {   // the raised ceiling reaches the budget: solve between the two
        lo = e_max;
        while (hi - lo > 1) {
          const int mid = (lo + hi) / 2;
          (work_at(first, price_q32(mid)) > target ? lo : hi) = mid;
        }
      }
      e = hi; price = price_q32(hi); return;
    }
    // The modelled work falls as the price rises, so the grid price is bracketed by galloping out from the
    // previous superblock's (prices move little between superblocks), then bisected: the same price as a
    // bisection over the whole grid, in a few evaluations instead of ten.
    if (e > lo && e < hi) {
      const bool over = work_at(first, price_q32(e)) > target;
      int near = e, step = 1;
      for (;;) {
        const int next = over ? near + step : near - step;
        if (over ? next >= hi : next <= lo) break;
        if ((work_at(first, price_q32(next)) > target) != over) { (over ? hi : lo) = next; break; }
        near = next; step *= 2;
      }
      (over ? lo : hi) = near;
    }
    while (hi - lo > 1) {
      const int mid = (lo + hi) / 2;
      (work_at(first, price_q32(mid)) > target ? lo : hi) = mid;
    }
    // Between the two grid prices that bracket the target, interpolate linearly on the modelled work, so
    // the price (and with the dither, every option's share) moves continuously with content, quality and
    // budget instead of in 1/16-octave steps.
    e = hi; price = price_q32(hi);
    if (lo >= price_min && hi - lo == 1) {
      const int64_t p_lo = price_q32(lo), w_lo = work_at(first, p_lo), w_hi = work_at(first, price);
      if (w_lo > w_hi && w_lo > target && target >= w_hi)
        price = p_lo + (price - p_lo) / (w_lo - w_hi) * (w_lo - target) +
                ((price - p_lo) % (w_lo - w_hi)) * (w_lo - target) / (w_lo - w_hi);
    }
  }

  // Modelled work and bytes of the next superblock at the current price; it leaves the plan.
  TINY_WASM_NOINLINE TINY_WASM_SIZE void modelled(unsigned sb, const Features &features, int64_t &work, int64_t &rate) {
    work = rate = 0;
    for (unsigned j = 0; j < 4; ++j) {
      int32_t f[feature_count];
      features.block(j % 2 * cell, j / 2 * cell, cell, f);
      const int64_t pixels = f[area];
      if (!pixels) continue;
      int64_t own[feature_count];
      for (unsigned k = 0; k < feature_count; ++k) own[k] = f[k];
      const CellModel c = cell_model(own, pixels);
      const unsigned o = option(c.dr, c.dw, price);
      work += ((c.w0 + c.dw[o]) >> 32) * pixels / (cell * cell);
      rate += ((c.r0 + c.dr[o]) >> 32) * pixels / (cell * cell);
      remaining[base + 4 * group(sb) + j] -= pixels;
    }
  }

  // The rate weight of an option's change: rho, times the savings correction.
  int64_t saving_rho() const { return rho * sigma >> 16; }
  // Option o's rate weight: rho times its own savings correction.
  int64_t saving_rho(unsigned o) const { return rho * sigma_o[o] >> 16; }

  // A coded leaf: its bits, and the modelled reference rate and change (Q16 bytes) of the option it ran.
  void tally(unsigned option, int64_t bits, int64_t model, int64_t delta) {
    if (option == 0) { ref_bytes += bits << 13; ref_model += model; return; }
    alt_bytes += bits << 13; alt_model += model; alt_delta += delta;
    opt_bytes[option] += bits << 13; opt_model[option] += model; opt_delta[option] += delta;
  }

  // Savings correction from the marginal leaves coded so far (those the price dither assigned, so both
  // groups hold the same kind of content). The reference leaves measure how far the modelled reference
  // rate is off (phi, prior rho over a quarter superblock); a leaf that ran a costlier option would then have
  // cost phi x its modelled reference, so phi x model - bytes is its realised saving, against the
  // modelled -phi x delta (prior: an eighth of a superblock's bytes saved as modelled). sigma stays
  // within one octave either way.
  void correct_savings() {
    const int64_t quarter = (prior_bytes << 16) / 4 + 1, eighth = quarter / 2 + 1;
    const int64_t phi = ((ref_bytes << 16) + rho * quarter) / (ref_model + quarter);
    const int64_t realised = (phi * alt_model >> 16) - alt_bytes, modelled = -(phi * alt_delta >> 16);
    const int64_t s = ((realised + eighth) << 16) / (modelled > 0 ? modelled + eighth : eighth);
    sigma = s < 32768 ? 32768 : s > 131072 ? 131072 : s;
    // Per option: its realised over modelled saving, with the pooled sigma as the prior worth an eighth of
    // a superblock's bytes. An option the model over-sells on this tile loses its share within the tile;
    // one with little evidence keeps the pooled correction.
    for (unsigned o = 1; o < count; ++o) {
      const int64_t real_o = (phi * opt_model[o] >> 16) - opt_bytes[o], model_o = -(phi * opt_delta[o] >> 16);
      const int64_t m = model_o > 0 ? model_o : 0;
      const int64_t so = ((real_o + (sigma * eighth >> 16)) << 16) / (m + eighth);
      sigma_o[o] = so < 32768 ? 32768 : so > 131072 ? 131072 : so;
    }
  }

  void observe(int64_t work, int64_t work_model, int64_t rate, int64_t rate_model) {
    spent += work; spent_model += work_model; bytes += rate; bytes_model += rate_model;
    beta = ((spent + prior_work) << 16) / (spent_model > 0 ? spent_model + prior_work : prior_work);
    rho = ((bytes + prior_bytes) << 16) / (bytes_model > 0 ? bytes_model + prior_bytes : prior_bytes);
    // The ceiling is R / (2^ceiling_octaves W) of the tile: with the realised rate and work so far in place
    // of the model's (rho / beta), so a tile whose rate the model under-predicts stops buying work at
    // the same relative price as the others.
    if (ceiling_loop) set_ceiling(ceiling0 < (int64_t(1) << 44) ? ceiling0 * rho / beta : ceiling0 / beta * rho);
  }
};

} // namespace tuning::three_price
#endif
