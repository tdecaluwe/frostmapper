// SPDX-License-Identifier: BSD-2-Clause
// Three-price speed control: the encoder minimises D + lambda R + mu W.
//   lambda (price of bits) comes from quality, as before.
//   speedTune sets an absolute tile work budget B, in the tile_work_mix units of measured_work().
//   mu (price of work) is internal: the controller walks the lower convex hull of measured
//   (work, equivalent bytes) points of joint search configurations, so every operating point
//   is RD-optimal for the work it spends (Everett), and work and bytes are monotone in B.
// The hulls are measured offline (bench/three_price/calibrate.py) per content class and quality
// and compiled in through three_price_tables.inc; nothing here is a hand-tuned gain.
#ifndef TINY_THREE_PRICE_HPP
#define TINY_THREE_PRICE_HPP

#include "speed_policy.hpp"

namespace tuning::three_price {

// One joint search configuration. Coupled groups are enumerated jointly, so the hull
// sees every interaction between them (a nested search multiplies work; it is not added).
struct Config {
  uint8_t kind;          // 0: ladder levels, 1: cheap floor, 2: block-local best policy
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

enum class Class : uint8_t { Map, LowColour, Photo, Mono, Count };
inline constexpr unsigned class_count = unsigned(Class::Count);
inline constexpr int quality_grid[] = {35, 45, 55, 65, 75, 85, 95};
inline constexpr unsigned quality_count = sizeof(quality_grid) / sizeof(quality_grid[0]);
inline constexpr unsigned max_vertices = 16;

// The measured core path: vertices in increasing work. work[i] and bytes[i] are the class's mean
// tile work and total equivalent bytes at vertex i relative to vertex 0; base is vertex 0's mean
// tile work in budget units.
struct CorePath {
  uint8_t count;
  uint8_t vertex[max_vertices];
  float work[max_vertices];
  float bytes[max_vertices];
  float base;
};

struct Calibration {
  double budget_min, budget_max;   // tile work at speedTune 1 and 0: fixed, so tools never move the speed curve
  CorePath paths[class_count][quality_count];
};

#include "three_price_tables.inc"

// ---- Developer proposals (three_price_proposals.def) ----
// A proposal is a tune applied on top of whatever core configuration is active. Its price is an
// Estimate: relative work added (0.2 = +20 % of the current search, because a nested search scales
// with it) and the fraction of equivalent bytes saved. calibrate.py can replace the estimate per
// class and quality with measurements (three_price_measured.def).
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
static_assert(proposal_count <= 24, "a path vertex records active proposals in a 24-bit mask");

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
  uint8_t cls, quality;
  Estimate value;
};
inline constexpr Measured measured[] = {
#define TP_MEASURED(name, cls, quality, work, saving) {ProposalId::name, cls, quality, {work, saving}},
#include "three_price_measured.def"
#undef TP_MEASURED
    {ProposalId::Count, 0, 0, {0, 0}}};

constexpr Estimate price(unsigned p, unsigned cls, unsigned quality) {
  for (const auto &m : measured)
    if (unsigned(m.id) == p && m.cls == cls && m.quality == quality) return m.value;
  return proposals[p].estimate;
}

// A merged path: core vertex plus the mask of active proposals.
struct Path {
  uint8_t count;
  uint8_t vertex[2 * max_vertices];
  uint32_t mask[2 * max_vertices];
  float work[2 * max_vertices];
  float base;
};

// Merge the proposals into one core path, steepest marginal saving per unit of work first, then keep
// the lower convex hull so every placement is a mixture of two optimal neighbours.
constexpr Path merge(const CorePath &core, unsigned cls, unsigned quality) {
  struct Point { uint8_t vertex; uint32_t mask; double work, bytes; };
  Point seq[2 * max_vertices]{};
  unsigned n = 0;
  Point at{0, 0, 1.0, 1.0};
  seq[n++] = at;
  double work_factor = 1, byte_factor = 1;
  while (n < 2 * max_vertices) {
    double best = 0;
    Point next{};
    double next_wf = 0, next_bf = 0;
    if (at.vertex + 1u < core.count) {
      const double w = core.work[at.vertex + 1] * work_factor, b = core.bytes[at.vertex + 1] * byte_factor;
      if (w > at.work && b < at.bytes) {
        best = (at.bytes - b) / (w - at.work);
        next = {uint8_t(at.vertex + 1), at.mask, w, b};
        next_wf = work_factor; next_bf = byte_factor;
      }
    }
    for (unsigned p = 0; p < proposal_count; ++p) {
      if (at.mask >> p & 1) continue;
      const Estimate e = price(p, cls, quality);
      if (!(e.work > 0 && e.saving > 0 && e.saving < 1)) continue;
      const double w = at.work * (1 + e.work), b = at.bytes * (1 - e.saving);
      const double slope = (at.bytes - b) / (w - at.work);
      if (slope > best) {
        best = slope;
        next = {at.vertex, at.mask | uint32_t(1) << p, w, b};
        next_wf = work_factor * (1 + e.work); next_bf = byte_factor * (1 - e.saving);
      }
    }
    if (!(best > 0)) break;
    at = next; work_factor = next_wf; byte_factor = next_bf;
    // keep the sequence convex: a point above the chord of its neighbours is never optimal
    while (n >= 2) {
      const Point &a = seq[n - 2], &b = seq[n - 1];
      if ((b.bytes - a.bytes) * (at.work - a.work) >= (at.bytes - a.bytes) * (b.work - a.work)) --n;
      else break;
    }
    seq[n++] = at;
  }
  Path out{};
  out.count = uint8_t(n);
  out.base = core.base;
  for (unsigned i = 0; i < n; ++i) {
    out.vertex[i] = core.vertex[seq[i].vertex];
    out.mask[i] = seq[i].mask;
    out.work[i] = float(seq[i].work);
  }
  return out;
}

struct Paths {
  Path paths[class_count][quality_count];
};
constexpr Paths merge_all() {
  Paths p{};
  for (unsigned c = 0; c < class_count; ++c)
    for (unsigned q = 0; q < quality_count; ++q) p.paths[c][q] = merge(calibration.paths[c][q], c, q);
  return p;
}
inline constexpr Paths merged = merge_all();

constexpr bool valid(const Calibration &c) {
  if (!(c.budget_min > 0 && c.budget_max > c.budget_min)) return false;
  for (const auto &row : c.paths) for (const auto &p : row) {
    if (p.count < 1 || p.count > max_vertices || !(p.base > 0) || p.work[0] != 1 || p.bytes[0] != 1) return false;
    for (unsigned i = 0; i < p.count; ++i) {
      if (p.vertex[i] >= config_count) return false;
      if (i && !(p.work[i] > p.work[i - 1] && p.bytes[i] < p.bytes[i - 1])) return false;
    }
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

// speedTune -> absolute budget, logarithmic between the measured ends: s = 0 is the full search.
constexpr double budget(double speed) {
  const double span = cost_log2(calibration.budget_max / calibration.budget_min);
  return calibration.budget_min * exp2_delta((1 - speed) * span);
}

constexpr unsigned quality_index(int quality) {
  unsigned best = 0;
  for (unsigned i = 1; i < quality_count; ++i) {
    const int d = quality_grid[i] - quality, b = quality_grid[best] - quality;
    if ((d < 0 ? -d : d) < (b < 0 ? -b : b)) best = i;
  }
  return best;
}

// Position on the path: lower vertex and the 24-bit share of blocks that use the upper one.
struct Position {
  unsigned lower, upper;
  uint32_t share;
  bool saturated;
};

// Work-domain form of the mu update. The path is a convex piecewise-linear (work, cost) curve,
// so choosing mu is choosing the relative work f on it. The tile's own scale beta (its work at
// vertex 0) is estimated by the ratio of measured to modelled work so far; this is the deadbeat
// update of log mu with the elasticity read off the hull, so no gain needs tuning.
class Controller {
  const Path &path;
  double budget, beta, spent_model = 0, spent = 0;

public:
  constexpr Controller(const Path &p, double frame_budget) : path(p), budget(frame_budget), beta(p.base / 16) {}

  // remaining_weight: predicted share of the frame's base work still to come (this superblock
  // included). One relative work f for all remaining superblocks is the equal-mu condition:
  // every superblock then sits at the same slope of the same hull.
  constexpr Position place(double used, double remaining_weight) const {
    const double left = budget - used;
    const double target = left > 0 ? left / (remaining_weight * 16 * beta) : 0;
    if (target <= path.work[0]) return {0, 0, 0, target < path.work[0]};
    const unsigned last = path.count - 1;
    if (target >= path.work[last]) return {last, last, 0, true};
    unsigned i = 0;
    while (path.work[i + 1] < target) ++i;
    const double alpha = (target - path.work[i]) / (path.work[i + 1] - path.work[i]);
    return {i, i + 1, uint32_t(alpha * full_activation + 0.5), false};
  }

  // Expected relative work of a placed superblock, for the ratio estimate.
  constexpr double modelled(Position p) const {
    const double a = double(p.share) / full_activation;
    return path.work[p.lower] + a * (path.work[p.upper] - path.work[p.lower]);
  }

  constexpr void observe(double work, double relative, double weight) {
    spent += work;
    spent_model += relative * weight * 16;
    if (spent_model > 0) beta = spent / spent_model;
  }
};

} // namespace tuning::three_price
#endif
