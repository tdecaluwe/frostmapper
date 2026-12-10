// SPDX-License-Identifier: BSD-2-Clause
#include "../src/tune.hpp"
#include <assert.h>

using namespace tuning;

constexpr auto additive_tune = Bind{linear_work_param, scale(10000000)};
constexpr auto multiplicative_tune = Bind{directional_chroma_error_ratio, Ramp{0, 0.5, Interval{0, 100}}};

constexpr auto quality_tune = Bind{additive_tune, Log{100}} + multiplicative_tune;
constexpr auto speed_tune = Bind{linear_work_param, scale(10000000)};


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
  auto block_local = defaults;
  apply(block_local, block_local_best_tune);
  assert(block_local.sm == int(SplitStop::BlockLocal));
  assert(block_local.smt == -2.95f && block_local.sp8 == 66);
  assert(block_local.pit == 3 && block_local.pit_fraction == 0);
  assert(block_local.lf == 4 && block_local.plf == 4);

  auto neutral = defaults;
  apply(neutral, Bind{uvr, scale(0)}(1) + Bind{pit, scale(0)}(1));
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) assert(neutral.key == defaults.key);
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

  auto physical = defaults;
  auto values = Bind{ramp_share, scale(0.4)}(1)
              + Bind{early_stop_8px_mse_ratio, scale(0.1)}(1)
              + Bind{lossless_smooth_block_share, scale(0.05)}(1)
              + Bind{cfl_skip_dc_error_ratio, scale(0.9)}(1)
              + Bind{cfl_max_dc_error_ratio, scale(-1)}(1)
              + Bind{lossless_directional_gradient_ratio, scale(1)}(1)
              + Bind{map_chroma_cdef_secondary, scale(1)}(1)
              + Bind{luma_palette_ladder_blend, scale(0.25)}(1)
              + Bind{transform_split_policy, Choice{TransformSplit::Map}}(0)
              + Bind{intra_edge_filter_policy, Choice{EdgeFilter::Off}}(0);
  apply(physical, values);
  assert(physical.rpk == 102 && physical.sp8 == 50 && physical.fif == 300);
  assert(physical.ucs == 90 && physical.cg == 500 && physical.gdr == 40);
  assert(physical.uvsec == 3 && physical.pld == 0.5f);
  assert(physical.txs == 3 && physical.ief == 0);
  assert(physical_value(physical, Knob::uvsec) == 4);
  assert(physical_value(physical, Knob::gdr) == 4);
  assert(physical_value(physical, Knob::fif) == 0.3);
  assert(physical_value(physical, Knob::cg) == 5);

  auto content = defaults;
  apply(content, (Bind{photo_palette_min_top4_share, scale(0.75)} +
                  Bind{smooth_aq_qindex_delta, scale(12)})(1));
  assert(content.p4 == 0.75f && content.aq == 12.0f);

  auto work = defaults;
  const auto budget = Bind{luma_direction_work, scale(2100000)}(1)
                    + Bind{luma_directional_candidates, scale(0.25)}(1)
                    + Bind{transform_split_work, scale(43000000)}(1);
  apply(work, budget);
  assert(physical_value(work, Knob::dr) == 3.75);
  assert(physical_value(work, Knob::txk) == 4);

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
