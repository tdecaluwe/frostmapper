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
#ifndef TINY_THREE_PRICE_HPP
#define TINY_THREE_PRICE_HPP

#include "speed_policy.hpp"

// The decisions must be bit-identical in native and WebAssembly builds: no fused multiply-adds here.
#if defined(__clang__)
#pragma clang fp contract(off)
#endif

namespace tuning::three_price {

// One joint search configuration. Coupled groups are enumerated jointly, so the fit sees every
// interaction between them (a nested search multiplies work; it is not added).
struct Config {
  uint8_t kind;          // 0: ladder levels, 1: cheap preset (calibration reference only), 2: block-local best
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

// ---- Content features of an 8x8 unit (all additive, so a block's features are sums) ----
//   area      pixels (64 per unit): the intercept per pixel
//   grad_y    sum |dx| + |dy| of luma
//   grad_c    the same for both chroma planes
//   edges     luma steps >= 48 (line art, labels)
//   flat      pixels equal to their left and upper neighbour in all planes (palette / flat areas)
//   colours   distinct colours in the unit (up to 16) x 4
//   context   area x log2(1 + distinct colours of the tile) / 4: the tile's palette size, continuous
//   mono      area of a greyscale tile
enum Feature : unsigned { area, grad_y, grad_c, edges, flat, colours, context, mono, feature_count };
inline constexpr int unit = 8, units = 256 / unit;

inline constexpr int quality_grid[] = {35, 45, 55, 65, 75, 85, 95};
inline constexpr unsigned quality_count = sizeof(quality_grid) / sizeof(quality_grid[0]);
inline constexpr unsigned max_options = 16;

// Per quality grid point: rate (equivalent bytes) and work of the reference option (option 0, the
// cheapest search) and every option's change against it, each linear in the features.
struct Model {
  double r0[feature_count], w0[feature_count];
  double dr[max_options][feature_count], dw[max_options][feature_count];
};

struct Calibration {
  double budget_min, budget_max;   // tile work at speedTune 1 and 0: fixed, so tools never move the speed curve
  unsigned option_count;
  uint8_t option[max_options];     // joint configuration of each option; option[0] is the reference
  Model model[quality_count];
};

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

// Compile time: the price of every proposal at every grid point, and the proposals that can ever pay
// (positive saving for positive work at some quality). The rest are compiled out of the block loop.
struct Prices {
  Estimate at[quality_count][proposal_count + 1];
  uint32_t live = 0;
};
constexpr Prices prices() {
  Prices p{};
  for (unsigned q = 0; q < quality_count; ++q)
    for (unsigned i = 0; i < proposal_count; ++i) {
      p.at[q][i] = price(i, q);
      if (p.at[q][i].work > 0 && p.at[q][i].saving > 0 && p.at[q][i].saving < 1) p.live |= uint32_t(1) << i;
    }
  return p;
}
inline constexpr Prices proposal_prices = prices();
static_assert(proposal_count <= 32);

constexpr bool valid(const Calibration &c) {
  if (!(c.budget_min > 0 && c.budget_max > c.budget_min)) return false;
  if (c.option_count < 1 || c.option_count > max_options) return false;
  for (unsigned i = 0; i < c.option_count; ++i)
    if (c.option[i] >= config_count || config(c.option[i]).kind == 1) return false;   // no cheap preset option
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

// speedTune -> absolute budget, logarithmic between the measured ends: s = 0 is the full search.
constexpr double budget(double speed) {
  const double span = cost_log2(calibration.budget_max / calibration.budget_min);
  return calibration.budget_min * exp2_delta((1 - speed) * span);
}

// The model at any quality: linear interpolation between the neighbouring grid points (continuous).
inline void interpolate(Model &out, int quality, double proposal_work[], double proposal_saving[]) {
  unsigned i = 0;
  while (i + 2 < quality_count && quality > quality_grid[i + 1]) ++i;
  double t = double(quality - quality_grid[i]) / (quality_grid[i + 1] - quality_grid[i]);
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const double *a = &calibration.model[i].r0[0], *b = &calibration.model[i + 1].r0[0];
  double *o = &out.r0[0];
  for (unsigned k = 0; k < sizeof(Model) / sizeof(double); ++k) o[k] = a[k] + t * (b[k] - a[k]);
  for (unsigned p = 0; p < proposal_count; ++p) {
    const Estimate x = proposal_prices.at[i][p], y = proposal_prices.at[i + 1][p];
    proposal_work[p] = x.work + t * (y.work - x.work);
    proposal_saving[p] = x.saving + t * (y.saving - x.saving);
  }
}

// Summed-area tables of the unit features: any aligned block's feature vector in four reads.
struct Features {
  int32_t sat[feature_count][units + 1][units + 1];

  template<int H, int W>
  void compute(const uint8_t (&src)[3][H][W], bool grey, int tile_colours) {
    static_assert(H == 256 && W == 256);
    int lg = 0;
    while ((2 << lg) <= 1 + tile_colours && lg < 30) ++lg;   // floor(log2(1 + colours)), continuous enough below
    const double frac = double(1 + tile_colours) / double(1 << lg) - 1;   // linear between powers of two
    const int32_t context_per_unit = int32_t((lg + frac) * 16);         // area 64 x log2 / 4
    for (unsigned f = 0; f < feature_count; ++f)
      for (int i = 0; i <= units; ++i) sat[f][0][i] = sat[f][i][0] = 0;
    for (int uy = 0; uy < units; ++uy) for (int ux = 0; ux < units; ++ux) {
      int32_t v[feature_count] = {};
      v[area] = unit * unit;
      uint32_t seen[16];
      int k = 0;
      for (int y = uy * unit; y < uy * unit + unit; ++y) for (int x = ux * unit; x < ux * unit + unit; ++x) {
        const int yy = src[0][y][x];
        const int dx = x + 1 < W ? src[0][y][x + 1] - yy : 0, dy = y + 1 < H ? src[0][y + 1][x] - yy : 0;
        const int ax = dx < 0 ? -dx : dx, ay = dy < 0 ? -dy : dy;
        v[grad_y] += ax + ay;
        v[edges] += (ax >= 48) + (ay >= 48);
        for (int p = 1; p < 3; ++p) {
          const int c = src[p][y][x];
          const int cx = x + 1 < W ? src[p][y][x + 1] - c : 0, cy = y + 1 < H ? src[p][y + 1][x] - c : 0;
          v[grad_c] += (cx < 0 ? -cx : cx) + (cy < 0 ? -cy : cy);
        }
        if (x && y && src[0][y][x - 1] == yy && src[0][y - 1][x] == yy && src[1][y][x - 1] == src[1][y][x] &&
            src[1][y - 1][x] == src[1][y][x] && src[2][y][x - 1] == src[2][y][x] && src[2][y - 1][x] == src[2][y][x])
          ++v[flat];
        if (k < 16) {
          const uint32_t c = uint32_t(yy) << 16 | uint32_t(src[1][y][x]) << 8 | src[2][y][x];
          int i = 0;
          while (i < k && seen[i] != c) ++i;
          if (i == k) seen[k++] = c;
        }
      }
      v[colours] = 4 * k;
      v[context] = context_per_unit;
      v[mono] = grey ? unit * unit : 0;
      for (unsigned f = 0; f < feature_count; ++f)
        sat[f][uy + 1][ux + 1] = v[f] + sat[f][uy][ux + 1] + sat[f][uy + 1][ux] - sat[f][uy][ux];
    }
  }

  // Features of the block at pixel (x, y) of side n. A block smaller than a unit takes its share.
  void block(int x, int y, int n, double out[feature_count]) const {
    const int s = n < unit ? 1 : n / unit, ux = x / unit, uy = y / unit;
    const double share = n < unit ? double(n * n) / (unit * unit) : 1;
    for (unsigned f = 0; f < feature_count; ++f)
      out[f] = share * double(sat[f][uy + s][ux + s] - sat[f][uy][ux + s] - sat[f][uy + s][ux] + sat[f][uy][ux]);
  }
};

inline double dot(const double *c, const double *f) {
  double s = 0;
  for (unsigned k = 0; k < feature_count; ++k) s += c[k] * f[k];
  return s;
}

// The tile controller. Planning cells are 32x32 blocks. price is mu * beta: bytes per unit of modelled work.
// It is set so that the modelled work of the remaining cells, scaled by beta, equals the remaining budget.
// beta and rho are the ratios of measured to modelled work and bytes of the superblocks done so far, each
// with a prior worth one superblock, so a tile whose content the features misjudge corrects its prices
// before the next superblock. The cells' option dot products are computed once per tile.
class Controller {
public:
  static constexpr int cell = 32, cells = 256 / cell, cell_count = cells * cells;
  unsigned count;
  double budget, price, beta, rho;
  double spent, spent_model, bytes, bytes_model, prior_work, prior_bytes;
  double w0[cell_count], r0[cell_count], dr[cell_count][max_options], dw[cell_count][max_options];
  bool saturated = false;

  void start(const Model &m, unsigned option_count, const Features &features, double frame_budget) {
    count = option_count; budget = frame_budget; price = 0; beta = rho = 1;
    spent = spent_model = bytes = bytes_model = prior_work = prior_bytes = 0;
    for (int c = 0; c < cell_count; ++c) {   // cells in superblock order: superblock c / 4, quadrant c % 4
      double f[feature_count];
      const int sb = c / 4, j = c % 4;
      features.block((sb % 4) * 64 + (j % 2) * cell, (sb / 4) * 64 + (j / 2) * cell, cell, f);
      w0[c] = dot(m.w0, f); r0[c] = dot(m.r0, f);
      prior_work += w0[c]; prior_bytes += r0[c];
      for (unsigned o = 0; o < count; ++o) { dr[c][o] = o ? dot(m.dr[o], f) : 0; dw[c][o] = o ? dot(m.dw[o], f) : 0; }
    }
    prior_work /= 16; prior_bytes /= 16;   // one superblock
  }

  unsigned option(unsigned c, double at) const {
    unsigned best = 0;
    double best_cost = 0;
    for (unsigned o = 1; o < count; ++o) {
      const double cost = rho * dr[c][o] + at * dw[c][o];
      if (cost < best_cost) { best_cost = cost; best = o; }
    }
    return best;
  }

  // Modelled work (uncorrected) of cells [first, end) at a price.
  double work_at(unsigned first, double at) const {
    double w = 0;
    for (unsigned c = first; c < cell_count; ++c) w += w0[c] + dw[c][option(c, at)];
    return w;
  }

  // Re-solve the price for the cells from `first` (4 x the next superblock) on, given the work already used: bisection on log price.
  void plan(unsigned first, double used) {
    const double target = (budget - used) / beta;
    saturated = false;
    if (work_at(first, 0) <= target) { price = 0; saturated = true; return; }
    double lo = 1e-12, hi = 1e6;
    if (work_at(first, hi) > target) { price = hi; return; }
    for (int i = 0; i < 36; ++i) {
      const double mid = __builtin_sqrt(lo * hi);
      (work_at(first, mid) > target ? lo : hi) = mid;
    }
    price = hi;
  }

  // Modelled work and bytes of superblock sb (its four cells) at the current price.
  void modelled(unsigned sb, double &work, double &rate) const {
    work = rate = 0;
    for (unsigned c = 4 * sb; c < 4 * sb + 4; ++c) {
      const unsigned o = option(c, price);
      work += w0[c] + dw[c][o];
      rate += r0[c] + dr[c][o];
    }
  }

  void observe(double work, double work_model, double rate, double rate_model) {
    spent += work; spent_model += work_model; bytes += rate; bytes_model += rate_model;
    beta = (spent + prior_work) / (spent_model + prior_work);
    rho = (bytes + prior_bytes) / (bytes_model + prior_bytes);
  }
};

} // namespace tuning::three_price
#endif
