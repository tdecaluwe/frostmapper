// SPDX-License-Identifier: BSD-2-Clause
#include "../src/search_tune.hpp"
#include <assert.h>

using namespace tuning;

constexpr tiny_settings defaults = {
#include "../src/settings_init.inc"
};

constexpr auto quality_mid = quality_tune(10);
static_assert(quality_tune(1)[Knob::linear_work] == 0);
static_assert(quality_tune(100)[Knob::linear_work] == 10000000);
static_assert(quality_mid[Knob::linear_work] > 4999999 &&
              quality_mid[Knob::linear_work] < 5000001);
static_assert(speed_tune(0.25)[Knob::linear_work] == 2500000);
static_assert((quality_tune(100) + speed_tune(0.25))[Knob::linear_work] == 12500000);
static_assert(quality_tune(100)[Knob::uvr] == 0.5);
static_assert(exp2_delta(0) == 1 && exp2_delta(1) == 2 && exp2_delta(-1) == 0.5);

constexpr auto group = Bind{linear_work, scale(10000000)} + Bind{uvr, scale(1)};
constexpr auto nested = Bind{group + group, Log{100}};
constexpr auto mid = nested(10);
static_assert(mid[Knob::linear_work] > 9999999 && mid[Knob::linear_work] < 10000001);
static_assert(mid[Knob::uvr] > 0.999999 && mid[Knob::uvr] < 1.000001);

int main() {
  auto neutral = defaults;
  apply(neutral, Bind{uvr, scale(0)}(1) + Bind{pit, scale(0)}(1));
#define TINY_KNOB(type, key, initial, op, scope, min, max, unit) assert(neutral.key == defaults.key);
#include "../src/tuning.def"
#undef TINY_KNOB

  auto settings = defaults;
  const auto layer = Bind{pit, scale(0.25)} + Bind{uvr, scale(-0.5)};
  apply(settings, (layer + layer)(1) + Bind{fi, scale(1)}(1) + Bind{fi, scale(0)}(1));
  assert(settings.pit == defaults.pit && settings.pit_fraction == 0.5f);
  assert(settings.uvr == defaults.uvr / 2);
  assert(settings.fi == 0);

  auto limits = defaults;
  apply(limits, (Bind{k, scale(-50)} + Bind{uvr, scale(5)} + Bind{sgb, scale(3)})(1));
  assert(limits.k == 1 && limits.k_fraction == 0);
  assert(limits.uvr == 1 && limits.sgb == 2);

  unsigned rounded_up = 0;
  for (uint32_t y = 0; y < 256; y += 4) {
    for (uint32_t x = 0; x < 256; x += 4) {
      const BlockKey block{x, y, 0};
      const int a = round_trials(1.25, block);
      assert((a == 1 || a == 2) && a == round_trials(1.25, block));
      assert(round_trials(4, block) == 4);
      rounded_up += a == 2;
    }
  }
  assert(rounded_up >= 900 && rounded_up <= 1150);
}
