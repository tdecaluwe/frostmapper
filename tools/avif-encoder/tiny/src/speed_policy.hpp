// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SPEED_POLICY_HPP
#define TINY_SPEED_POLICY_HPP

#include "cost_curve.hpp"

namespace tuning {

enum class Policy : uint8_t { Ultra, ChromaPalette, Fast, Balanced, Best };
enum class Content : uint8_t { Flat, Sparse, Palette, Map, Relief, Photo, Lossless };

using Plan = Activation<Policy>;

constexpr Plan transition(unsigned index, unsigned share) {
  return {Policy(index), Policy(index + 1), uint16_t(share)};
}

// Relative importance of sample processing and coefficient/symbol work.
// These are policy weights, independent of the machine used to measure counters.
inline constexpr WorkMix portable_work_mix{1.0, 1.0};
static_assert(portable_work_mix.valid());

#include "speed_costs.inc"

inline Plan speed_plan(Content content, unsigned step) {
  switch (content) {
    case Content::Flat: return flat_speed.entries[step];
    case Content::Sparse: return sparse_speed.entries[step];
    case Content::Palette: return palette_speed.entries[step];
    case Content::Relief: return relief_speed.entries[step];
    case Content::Photo: return photo_speed.entries[step];
    case Content::Lossless: return lossless_speed.entries[step];
    case Content::Map: return map_speed.entries[step];
  }
  return map_speed.entries[step];
}

template<class SetEffort>
void set_policy(tiny_settings &settings, Policy policy, SetEffort set_effort) {
  const int effort = policy == Policy::Best ? 0 : policy == Policy::Balanced ? 1 :
                     policy == Policy::Fast ? 2 : 3;
  set_effort(&settings, effort);
  settings.linear_work = 0;
  if (policy == Policy::ChromaPalette) {
    // CfL, DC deferral and directional chroma depend on which candidates
    // were visited. The palette thresholds and iterations share this patch.
    settings.uvp = 0;
    settings.uvd = 1;
    settings.pscr = 0;
    settings.ucs = 0;
    settings.cfr = 1;
    settings.pit = 5;
  }
}

} // namespace tuning
#endif
