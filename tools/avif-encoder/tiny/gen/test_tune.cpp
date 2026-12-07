// SPDX-License-Identifier: BSD-2-Clause
#include "../src/search_tune.hpp"

using namespace tuning;

constexpr auto quality_only = quality_tune(40);
constexpr auto combined = quality_only + speed_tune(0.5);
static_assert(quality_only[Knob::ExtraLumaModeTrials] == 1.25);
static_assert(combined[Knob::ExtraLumaModeTrials] == 1.75);
static_assert(chroma_threshold(combined) > 0.3199 && chroma_threshold(combined) < 0.3201);
static_assert(chroma_threshold(combined) == chroma_threshold(quality_only));

constexpr auto branch = Bind{extra_mode_trials, Ramp{0, 1, Interval{0, 1}}}
                      + Bind{chroma_threshold, Ramp{0, 1, Interval{0, 1}}};
constexpr auto composed = (branch + branch)(0.5);
static_assert(extra_mode_trials(composed, BlockKey{8, 16, 1}) == 1);
static_assert(chroma_threshold(composed) == 1);

// Wrapping a group transforms its input once, including for nested groups.
constexpr auto exponential_quality = Bind{
    Bind{extra_mode_trials,
         Ramp{0, 1, Interval{0.0, 0.2}} + Ramp{0, 1, Interval{0.2, 1.0}}}
    + Bind{chroma_threshold, Ramp{0.2, 0.5, Interval{0.0, 1.0}}},
    Exponential{100}
};
static_assert(exponential_quality(1)[Knob::ExtraLumaModeTrials] == 0);
static_assert(exponential_quality(100)[Knob::ExtraLumaModeTrials] == 2);
static_assert(chroma_threshold(exponential_quality(1)) == 0.2);
static_assert(chroma_threshold(exponential_quality(100)) == 0.5);
constexpr auto halfway = exponential_quality(10);
static_assert(chroma_threshold(halfway) > 0.3499 && chroma_threshold(halfway) < 0.3501);
static_assert(halfway[Knob::ExtraLumaModeTrials] > 1.3749 &&
              halfway[Knob::ExtraLumaModeTrials] < 1.3751);

int main() {
  unsigned rounded_up = 0;
  for (uint32_t y = 0; y < 256; y += 4) {
    for (uint32_t x = 0; x < 256; x += 4) {
      const BlockKey block{x, y, 0};
      const int a = extra_mode_trials(quality_only, block);
      const int b = extra_mode_trials(combined, block);
      if (a < 1 || a > 2 || b < a || b > 2 || a != extra_mode_trials(quality_only, block))
        return 1;
      rounded_up += a == 2;
    }
  }
  return rounded_up < 900 || rounded_up > 1150;
}
