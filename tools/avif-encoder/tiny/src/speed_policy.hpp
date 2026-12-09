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

template<bool lossless>
constexpr auto compile_search_allocation() {
  // Fitted marginal log-size savings at equal decoded PSNR (lossless: exact
  // pixels) per million combined operations. See SPEED_CURVE.md.
  return allocate_work(lossless ? lossless_ultra_work : lossy_ultra_work,
      Bid{lossless ? Work<3>{} : partition_work.combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{1.97, 0.79}},
      Bid{lossless ? Work<3>{} : chroma_palette_work.combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{1.09, 0.43}},
      Bid{lossless ? Work<3>{} : luma_transform_work.combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{2.05, 0.50}},
      Bid{lossless ? lossless_work.combined() : Work<2>{}, lossless ? MarginalReturn{27.9, 18.0} : MarginalReturn{0, 0}}
#define SPEED_TUNE(name, bid, ...) , bid
#include "speed_tunes.def"
#undef SPEED_TUNE
  );
}

using SearchAllocation = Allocation<search_tune_count>;

inline constexpr auto lossy_search = compile_search_allocation<false>();
inline constexpr auto lossless_search = compile_search_allocation<true>();
static_assert(lossy_search.valid && lossless_search.valid,
              "Supply finite nondecreasing work and nonincreasing marginal returns");

inline SearchAllocation search_allocation(bool lossless, double speed) {
  return (lossless ? lossless_search : lossy_search)(speed);
}

struct SearchSettings {
  tiny_settings values[search_tune_count + 1];
  uint32_t limits[search_tune_count];
  unsigned count = 0;

  const tiny_settings *select(uint32_t hash) const {
    unsigned index = 0;
    while (index < count && hash < limits[index]) ++index;
    return &values[index];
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
        if (level(group)) apply(settings, search_tunes[group - built_in_tune_count + 1]);
    }
  }
};

} // namespace tuning
#endif
