// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SPEED_POLICY_HPP
#define TINY_SPEED_POLICY_HPP

#include "marginal_curve.hpp"
#include "search_groups.hpp"

namespace tuning {

#include "speed_costs.inc"

constexpr bool block_search_knob(Knob knob) {
  // Partition, palette, luma and chroma search, followed by selected rate and
  // lossless search controls. Frame syntax and content classification are
  // resolved outside the block selector.
  return knob <= Knob::cg || (knob >= Knob::qr && knob <= Knob::pxm && knob != Knob::rq) ||
         (knob >= Knob::llr && knob <= Knob::llt) ||
         knob == Knob::fik || knob == Knob::gdr || knob == Knob::llcfl ||
         (knob >= Knob::ll8 && knob < Knob::Count) ||
         knob == Knob::linear_work;
}

constexpr bool block_search_tune(const tiny_tune &tune) {
  bool valid = true;
  tune.each([&](uint32_t key, double value) {
    valid = valid && block_search_knob(Knob(key)) && value >= -DBL_MAX && value <= DBL_MAX;
  });
  return valid;
}

enum class SearchTune {
  Partition, ChromaPalette, LumaTransform, Lossless,
#define SPEED_TUNE(name, bid, ...) name,
#include "speed_tunes.def"
#undef SPEED_TUNE
  Count
};
inline constexpr unsigned built_in_tune_count = unsigned(SearchTune::Lossless) + 1;
inline constexpr unsigned search_tune_count = unsigned(SearchTune::Count);

inline constexpr tiny_tune search_tunes[] = {
    {},
#define SPEED_TUNE(name, bid, ...) (__VA_ARGS__)(1.0),
#include "speed_tunes.def"
#undef SPEED_TUNE
};

constexpr bool valid_search_tunes() {
  bool used[unsigned(Knob::Count)]{};
  for (const auto &tune : search_tunes) {
    if (!block_search_tune(tune)) return false;
    bool disjoint = true;
    tune.each([&](uint32_t key, double) {
      if (owns_search_knob(Knob(key)) || used[key]) disjoint = false;
      used[key] = true;
    });
    if (!disjoint) return false;
  }
  return true;
}
static_assert(valid_search_tunes(), "Use one proposal for coupled or shared block-search knobs");

// Runtime copies keep only each proposal's knobs.
inline constexpr unsigned packed_tune_knobs = 4;
struct PackedSearchTunes {
  PackedTune<packed_tune_knobs> tunes[sizeof(search_tunes) / sizeof(search_tunes[0])];
  bool fit = true;
};
constexpr PackedSearchTunes pack_search_tunes() {
  PackedSearchTunes packed{};
  for (unsigned i = 0; i < sizeof(search_tunes) / sizeof(search_tunes[0]); ++i) {
    packed.tunes[i] = pack<packed_tune_knobs>(search_tunes[i]);
    packed.fit = packed.fit && packed.tunes[i].count <= packed_tune_knobs;
  }
  return packed;
}
inline constexpr PackedSearchTunes packed_search_tunes = pack_search_tunes();
static_assert(packed_search_tunes.fit, "Raise packed_tune_knobs");

template<bool lossless, bool mono = false>
constexpr auto compile_search_allocation() {
  // Estimated marginal compression returns in common units. These can be
  // refined independently without imposing a global preset order.
  return allocate_work(lossless ? lossless_ultra_work : lossy_ultra_work,
      Bid{lossless ? Work<3>{} : partition_work.combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{4.4, 1.1}},
      Bid{lossless ? Work<3>{} : chroma_palette_work.combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{4.8, 1.6}},
      Bid{lossless ? Work<3>{} : luma_transform_work.combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{3.7, 0.9}},
      Bid{lossless ? lossless_work.combined() : Work<2>{}, lossless ? MarginalReturn{4, 1.2} : MarginalReturn{0, 0}}
#define SPEED_TUNE(name, bid, ...) , bid
#include "speed_tunes.def"
#undef SPEED_TUNE
  );
}

using SearchAllocation = Allocation<search_tune_count>;

inline constexpr auto lossy_search = compile_search_allocation<false>();
inline constexpr auto lossless_search = compile_search_allocation<true>();
// Single-plane frames (alpha planes, grey tiles): the same Lossless group, with proposals priced on
// single planes.
inline constexpr auto mono_search = compile_search_allocation<true, true>();
static_assert(lossy_search.valid && lossless_search.valid && mono_search.valid,
              "Supply finite nondecreasing work and nonincreasing marginal returns");

// The cheapest search fallback gives up relatively high-return trials. Use
// it only when the marginal rate-distortion gain required to buy more work
// is high. These bands are in the same units as the bids above.
inline constexpr Ramp lossy_cutback_share{0, 1, {4.0, 4.6}};
inline constexpr Ramp lossless_cutback_share{0, 1, {1.2, 4.0}};

constexpr double search_cutback_share(bool lossless, double speed) {
  return lossless ? lossless_cutback_share(lossless_search.at(speed).price)
                  : lossy_cutback_share(lossy_search.at(speed).price);
}

// Normalized split price above which the cheap color policy uses
// reduced split trials, CfL screening and opacity-based allocation.
inline constexpr float fast_color_trial_price = 4;

struct FastColorBudget {
  double reference_work;
  float palette_search_share;
  float split_work_price;
};

constexpr FastColorBudget fast_color_budget(double alpha_work, float cutback, double marginal_price) {
  // Alpha gets a small allowance for simple masks. Charge additional alpha
  // work to the color search in the same weighted operation units.
  constexpr double alpha_allowance = 370'000;
  constexpr double palette_limit = 470'000;
  // Price the split per pixel in lambda-scaled rate–distortion units.
  // The expensive-alpha cut grows toward the cheapest end of the curve.
  const double split_trial_price = Ramp{3.5, 10.0, {4.62, 4.80}}(marginal_price) +
                                   Ramp{0, 4.0, {4.70, 4.80}}(marginal_price);
  const double palette_share = Ramp{1, 0, {alpha_allowance, palette_limit}}(alpha_work);
  constexpr double palette_reserve = 0.20 * lossy_tile_budget_reference;
  const double alpha_debit = alpha_work > alpha_allowance ? alpha_work - alpha_allowance : 0;
  const double debit = alpha_debit > palette_reserve ? alpha_debit : palette_reserve;
  const double color_debit = Ramp{0, 0.58, {0, 0.58 * lossy_tile_budget_reference}}(debit);
  const double partition_pressure = Ramp{0, 1, {palette_limit, 750'000}}(alpha_work);
  return {lossy_tile_budget_reference * (1 - cutback * color_debit),
          float(cutback > 0 ? palette_share : 0),
          float(split_trial_price * cutback * partition_pressure)};
}

constexpr double alpha_search_budget(float cutback, bool shared) {
  const double budget = Ramp{alpha_budget_entry, alpha_budget_fast, {0, 1}}(cutback);
  // Under a shared deadline, expensive alpha consumes work needed for color.
  return shared ? budget * (1 - 0.35 * cutback) : budget;
}

inline SearchAllocation search_allocation(bool lossless, double speed, bool mono = false) {
  return (lossless ? mono ? mono_search : lossless_search : lossy_search)(speed);
}

struct BestSearchMix {
  double stock_speed, tuned_share;
};

constexpr double work_multiplier(double speed) {
  return exp2_delta((1 - speed) * speed_log_span);
}

// This high-work section uses measured whole-color search alternatives.
// Interpolate by requested work so the coupled partition/palette changes
// share one budget and one activation.
constexpr BestSearchMix best_search_mix(double speed) {
  constexpr double best = 0.52, tuned = 0.574, faster = 0.62;
  if (speed <= best || speed >= faster) return {speed, 0};
  const double work = work_multiplier(speed);
  if (speed >= tuned)
    return {faster, Ramp{0, 1, {work_multiplier(faster), work_multiplier(tuned)}}(work)};
  return {best, Ramp{1, 0, {work_multiplier(tuned), work_multiplier(best)}}(work)};
}

constexpr double best_search_budget_speed(double speed, int quality) {
  const double share = best_search_mix(speed).tuned_share;
  if (!share) return speed;
  // Use part of the measured q75 saving to allow for variation in the
  // cost of mixed search settings. Fade the credit out at coarser quantizers.
  constexpr double work_credit = 0.055;
  const double credit = work_credit * share * Ramp{0, 1, {60, 75}}(quality);
  return speed - cost_log2(1 + credit) / speed_log_span;
}

TINY_WASM_OUTLINE inline tiny_settings resolve_block_local_best(tiny_settings best) {
  set_search_defaults(best);
  set_partition(best, partition_work.samples.segments);
  set_chroma_palette(best, chroma_palette_work.samples.segments);
  set_luma_transform(best, luma_transform_work.samples.segments);
  best.smt = -1.85f;
  apply(best, block_local_best_tune);
  return best;
}

struct SearchSettings {
  tiny_settings values[search_tune_count + 2];
  uint32_t limits[search_tune_count + 1];
  unsigned count = 0;

  const tiny_settings *select(uint32_t hash) const {
    unsigned index = 0;
    while (index < count && hash < limits[index]) ++index;
    return &values[index];
  }

  TINY_WASM_OUTLINE void mix_local_best(const tiny_settings &best, double share) {
    const uint32_t limit = uint32_t(share * full_activation + 0.5);
    if (!limit) return;
    if (limit == full_activation) {
      count = 0;
      values[0] = best;
      return;
    }
    // Reserve the low part of the block hash for the tuned policy.
    for (unsigned i = 0; i < count; ++i)
      limits[i] = limit + uint64_t(limits[i]) * (full_activation - limit) / full_activation;
    limits[count++] = limit;
    values[count] = best;
  }

  void prepare(const tiny_settings &base, const SearchAllocation &allocation) {
    constexpr unsigned levels[] = {
        partition_work.samples.segments, chroma_palette_work.samples.segments,
        luma_transform_work.samples.segments, lossless_work.samples.segments,
    };
    unsigned lower[search_tune_count]{};
    uint32_t thresholds[search_tune_count]{};
    for (unsigned group = 0; group < search_tune_count; ++group) {
      const unsigned top = group < built_in_tune_count ? levels[group] : 1;
      const double position = allocation.shares[group] * top;
      lower[group] = unsigned(position);
      const uint32_t threshold = uint32_t((position - lower[group]) * full_activation + 0.5);
      thresholds[group] = threshold;
      if (!threshold || threshold == full_activation) continue;
      unsigned i = 0;
      while (i < count && limits[i] > threshold) ++i;
      if (i < count && limits[i] == threshold) continue;
      for (unsigned j = count++; j > i; --j) limits[j] = limits[j - 1];
      limits[i] = threshold;
    }

    tiny_settings ultra = base;
    set_search_defaults(ultra);
    for (unsigned i = 0; i <= count; ++i) {
      const uint32_t hash = i == count ? 0 : limits[i];
      auto &settings = values[i] = ultra;
      const auto level = [&](unsigned group) { return lower[group] + (hash < thresholds[group]); };
      set_partition(settings, level(unsigned(SearchTune::Partition)));
      set_chroma_palette(settings, level(unsigned(SearchTune::ChromaPalette)));
      set_luma_transform(settings, level(unsigned(SearchTune::LumaTransform)));
      set_lossless(settings, level(unsigned(SearchTune::Lossless)));
      for (unsigned group = built_in_tune_count; group < search_tune_count; ++group)
        if (level(group)) apply(settings, packed_search_tunes.tunes[group - built_in_tune_count + 1]);
    }
  }
};

} // namespace tuning
#endif
