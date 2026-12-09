// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SPEED_POLICY_HPP
#define TINY_SPEED_POLICY_HPP

#include "marginal_curve.hpp"
#include "search_groups.hpp"

namespace tuning {

enum class Policy : uint8_t {
#define SPEED_BASE(name, effort) name,
#define SPEED_PRESET(name, effort, patch) name,
#include "legacy_search.def"
#undef SPEED_BASE
#undef SPEED_PRESET
  Count
};

enum class Content : uint8_t { Flat, Sparse, Palette, Map, Relief, Photo, Lossless };
using Plan = Activation<Policy>;

inline constexpr unsigned speed_stage_count = unsigned(Policy::Count) - 1;

constexpr Plan transition(unsigned index, unsigned share) {
  return {Policy(index), Policy(index + 1), share * (full_activation / 256)};
}

#ifdef TINY_STATS
inline constexpr const char *speed_stage_names[] = {
#define SPEED_BASE(name, effort)
#define SPEED_PRESET(name, effort, patch) #name,
#include "legacy_search.def"
#undef SPEED_BASE
#undef SPEED_PRESET
};

inline void restore_chroma_palette(tiny_settings &settings) {
  // CfL, DC deferral, directional chroma and the palette search are coupled.
  settings.uvp = 0;
  settings.uvd = 1;
  settings.pscr = 0;
  settings.ucs = 0;
  settings.cfr = 1;
  settings.pit = 5;
}
#endif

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

template<Content content>
constexpr auto compile_search_allocation() {
  constexpr unsigned i = unsigned(content);
  constexpr bool lossless = content == Content::Lossless;
  // Estimated marginal compression returns in common units. These can be
  // refined independently without imposing a global preset order.
  return allocate_work(ultra_work[i],
      Bid{partition_work[i].combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{4.4, 1.1}},
      Bid{chroma_palette_work[i].combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{4.8, 1.6}},
      Bid{luma_transform_work[i].combined(), lossless ? MarginalReturn{0, 0} : MarginalReturn{3.7, 0.9}},
      Bid{lossless ? lossless_work.combined() : Work<2>{}, lossless ? MarginalReturn{4, 1.2} : MarginalReturn{0, 0}}
#define SPEED_TUNE(name, bid, ...) , bid
#include "speed_tunes.def"
#undef SPEED_TUNE
  );
}

using SearchAllocation = Allocation<search_tune_count>;

inline SearchAllocation search_allocation(Content content, double speed) {
  static constexpr decltype(compile_search_allocation<Content::Map>()) curves[] = {
      compile_search_allocation<Content::Flat>(), compile_search_allocation<Content::Sparse>(),
      compile_search_allocation<Content::Palette>(), compile_search_allocation<Content::Map>(),
      compile_search_allocation<Content::Relief>(), compile_search_allocation<Content::Photo>(),
      compile_search_allocation<Content::Lossless>(),
  };
  static_assert([](const auto &models) {
    for (const auto &model : models) if (!model.valid) return false;
    return true;
  }(curves), "Supply finite nondecreasing work and nonincreasing marginal returns");
  return curves[unsigned(content)](speed);
}

#ifdef TINY_STATS
template<class SetEffort>
void set_policy(tiny_settings &settings, Policy policy, SetEffort set_effort) {
  int effort = 0;
  switch (policy) {
#define SPEED_BASE(name, tier) case Policy::name: effort = tier; break;
#define SPEED_PRESET(name, tier, patch) case Policy::name: effort = tier; break;
#include "legacy_search.def"
#undef SPEED_BASE
#undef SPEED_PRESET
    default: break;
  }
  set_effort(&settings, effort);
  settings.linear_work = 0;
  switch (policy) {
#define SPEED_BASE(name, effort)
#define SPEED_PRESET(name, effort, patch) case Policy::name: patch; break;
#include "legacy_search.def"
#undef SPEED_BASE
#undef SPEED_PRESET
    default: break;
  }
}

#endif

struct SearchSettings {
  tiny_settings values[search_tune_count + 1];
  uint32_t limits[search_tune_count];
  unsigned count = 0;

  const tiny_settings *select(uint32_t hash) const {
    unsigned index = 0;
    while (index < count && hash < limits[index]) ++index;
    return &values[index];
  }

  template<class SetEffort>
  void prepare(const tiny_settings &base, SetEffort effort, const SearchAllocation &allocation) {
    constexpr unsigned levels[] = {
        partition_work[0].samples.segments, chroma_palette_work[0].samples.segments,
        luma_transform_work[0].samples.segments, lossless_work.samples.segments,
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
    effort(&ultra, 3);
    ultra.linear_work = 0;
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

#ifdef TINY_STATS
  // Keep the old transitions measurable for A/B experiments.
  template<class SetEffort>
  void prepare_legacy(const tiny_settings &base, SetEffort effort, Plan plan) {
    values[0] = base;
    set_policy(values[0], plan.share == full_activation ? plan.high : plan.low, effort);
    if (plan.share && plan.share < full_activation) {
      limits[0] = plan.share;
      count = 1;
      values[1] = base;
      set_policy(values[1], plan.high, effort);
    }
  }
#endif
};

} // namespace tuning
#endif
