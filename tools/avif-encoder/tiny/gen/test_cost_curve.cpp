// SPDX-License-Identifier: BSD-2-Clause
#include "../src/speed_policy.hpp"
#include "../src/block_work.hpp"
#include "../src/luma_trial_quota.hpp"
#include <assert.h>
#include "../src/work_feedback.hpp"
#include "../src/three_price.hpp"

using namespace tuning;

constexpr bool adjusts_work_after_reference() {
  WorkFeedback feedback(16, 0.8);
  const double initial = feedback.speed(1);
  if (feedback.speed(0) != 1 || feedback.speed(9) != 1) return false;
  feedback.observe(0, 100);
  auto expensive = feedback;
  expensive.observe(1, 1000);
  feedback.observe(1, 100);
  return expensive.speed(2) > initial && feedback.speed(2) < initial;
}
static_assert(adjusts_work_after_reference());

constexpr bool adjusts_against_tile_budget() {
  TileWorkFeedback feedback(16, 0.8, 1600);
  const double initial = feedback.speed(0);
  if (feedback.speed(0, 1.25) >= initial) return false;
  auto expensive = feedback;
  expensive.observe(1000);
  feedback.observe(170);
  return expensive.speed(1) == 1 && feedback.speed(1) < initial &&
         feedback.speed(1, 1, 0.25) < feedback.speed(1);
}
static_assert(adjusts_against_tile_budget());

constexpr auto samples = Work<2>{{1.0, 3.0}};
constexpr auto coding = Work<2>{{3.0, 7.0}};
static_assert(WorkMix{1, 1}.valid() && !WorkMix{0, 0}.valid());
static_assert(mix_work({1, 1}, samples, coding).knot(1, 2) == 6);
static_assert(mix_work({2, 2}, samples, coding).knot(1, 2) == 6);
static_assert(mix_work({1, 3}, samples, coding).knot(1, 1) == 3.5);
static_assert(mix_work({0, 1}, samples, coding).knot(1, 2) == 8);
static_assert(mix_work({0, 1e308}, samples, coding).knot(1, 2) == 8);

enum class TestState { Base, Expanded, Full };
constexpr auto extra = Work<2>{{1.0, 3.0}};
constexpr auto coupled = WorkFactor{1.0};
constexpr auto curve = invert_cost(TestState::Base, 1.0, Stage{TestState::Expanded, extra},
                                    Stage{TestState::Full, coupled});
static_assert(curve.valid);
static_assert(curve(0).low == TestState::Full);
static_assert(curve(1).low == TestState::Base);
static_assert(curve(0.5).low == TestState::Base); // sqrt(8) < 4

constexpr bool follows_geometric_target() {
  double previous = 9;
  for (unsigned step = 0; step <= 1000; ++step) {
    const double speed = step / 1000.0;
    const auto entry = curve(speed);
    const double share = double(entry.share) / full_activation;
    const double cost = entry.low == entry.high ? (speed == 0 ? 8 : 1) :
                        entry.low == TestState::Expanded ? 4 * exp2_delta(share) :
                        share < 0.5 ? 1 + 2 * share : 4 * share;
    const double target = exp2_delta(3.0 * (1 - speed));
    if (cost > previous || cost - target > 0.000001 || target - cost > 0.000001) return false;
    previous = cost;
  }
  return true;
}

static_assert(follows_geometric_target());
static_assert(curve(0.50001).share < curve(0.5).share);

constexpr auto free_stage = invert_cost(TestState::Base, 1.0,
                                         Stage{TestState::Expanded, Work<1>{{0}}},
                                         Stage{TestState::Full, Work<1>{{1}}});
static_assert(free_stage(1).low == TestState::Base);
static_assert(free_stage(0.9999).low == TestState::Expanded);
static_assert(free_stage(0.9999).share > 0);
static_assert(!invert_cost(TestState::Base, 1.0,
                           Stage{TestState::Full, Work<2>{{2.0, 1.0}}}).valid);
static_assert(!invert_cost(TestState::Base, 0.0, Stage{TestState::Full, extra}).valid);

constexpr auto overlap = allocate_work(100.0, Bid{Work<1>{{100}}, MarginalReturn{4, 2}},
                                      Bid{Work<1>{{100}}, MarginalReturn{3, 1}});
constexpr double speed_for(double target, double base) {
  return 1 - cost_log2(target / base) / speed_log_span;
}
constexpr bool close(double value, double expected) {
  return value - expected < 1e-8 && expected - value < 1e-8;
}
static_assert(overlap.valid && overlap.count == 4);
static_assert(close(overlap(speed_for(150, 100)).shares[0], 0.5));
static_assert(close(overlap(speed_for(150, 100)).shares[1], 0.0));
static_assert(close(overlap(speed_for(200, 100)).shares[0], 0.75));
static_assert(close(overlap(speed_for(200, 100)).shares[1], 0.25));
static_assert(close(overlap.at(speed_for(200, 100)).price, 2.5));
static_assert(close(overlap.at(1).price, 4.0));
static_assert(overlap.at(0).price == 0);
static_assert(close(overlap(speed_for(250, 100)).shares[0], 1.0));
static_assert(close(overlap(speed_for(250, 100)).shares[1], 0.5));

constexpr auto tied = allocate_work(100.0, Bid{Work<2>{{10, 100}}, MarginalReturn{3, 3}},
                                   Bid{Work<1>{{100}}, MarginalReturn{3, 3}});
static_assert(tied.valid);
static_assert(close(tied(speed_for(160, 100)).shares[0], 0.5));
static_assert(close(tied(speed_for(160, 100)).shares[1], 0.5));
static_assert(close(tied.at(speed_for(160, 100)).price, 3.0));
static_assert(!allocate_work(100.0, Bid{Work<1>{{100}}, MarginalReturn{1, 2}}).valid);
static_assert(!allocate_work(100.0, Bid{Work<2>{{100, 10}}, MarginalReturn{3, 1}}).valid);

constexpr auto lossy_middle = lossy_search(0.82);
static_assert(lossy_middle.shares[unsigned(SearchTune::Partition)] > 0);
static_assert(lossy_middle.shares[unsigned(SearchTune::ChromaPalette)] > 0);
static_assert(lossy_middle.shares[unsigned(SearchTune::LumaTransform)] > 0);
static_assert(lossy_middle.shares[unsigned(SearchTune::Lossless)] == 0);

static_assert(search_cutback_share(false, 0) == 0);
static_assert(search_cutback_share(false, 0.82) == 0);
static_assert(search_cutback_share(false, 0.94) > 0 && search_cutback_share(false, 0.94) < 1);
static_assert(search_cutback_share(false, 1) == 1);
static_assert(search_cutback_share(true, 0.94) == 0);
static_assert(search_cutback_share(true, 0.995) > 0 && search_cutback_share(true, 0.995) < 1);
static_assert(search_cutback_share(true, 1) == 1);

constexpr auto lossless_middle = lossless_search(0.998);
constexpr auto lossless_full = lossless_search(0);
static_assert(lossless_full.shares[unsigned(SearchTune::Partition)] == 0);
static_assert(lossless_full.shares[unsigned(SearchTune::ChromaPalette)] == 0);
static_assert(lossless_full.shares[unsigned(SearchTune::LumaTransform)] == 0);
static_assert(lossless_full.shares[unsigned(SearchTune::Lossless)] == 1);
static_assert(lossless_middle.shares[unsigned(SearchTune::Partition)] == 0);
static_assert(lossless_middle.shares[unsigned(SearchTune::ChromaPalette)] == 0);
static_assert(lossless_middle.shares[unsigned(SearchTune::LumaTransform)] == 0);
static_assert(lossless_middle.shares[unsigned(SearchTune::Lossless)] > 0);

constexpr auto over_public_range = allocate_work(100.0, Bid{Work<1>{{19'900}}, MarginalReturn{4, 2}});
static_assert(close(over_public_range(0).shares[0], 9'900.0 / 19'900));
static_assert(close(over_public_range(0.5).shares[0], 900.0 / 19'900));
static_assert(close(over_public_range(speed_for(15'000, 100)).shares[0], 14'900.0 / 19'900));
static_assert(over_public_range(speed_for(25'000, 100)).shares[0] == 1);
static_assert(overlap(0.5).shares[0] == 1 && overlap(0.5).shares[1] == 1);

constexpr auto extended = allocate_work(1.0, Bid{Work<1>{{100'000'000}}, MarginalReturn{4, 2}});
static_assert(close(extended(speed_for(50'000'001, 1)).shares[0], 0.5));
static_assert(extended(speed_for(200'000'000, 1)).shares[0] == 1);

static_assert(place_block_work(80, 20, 9, 2) == 20);
static_assert(place_block_work(20, 80, 2, 9) == 80);
static_assert(place_block_work(80, 20, 9, 9) == 80);
static_assert(place_block_work(20, 80, 9, 9) == 20);
constexpr uint8_t hard_edge[4][4] = {{0, 255, 255, 255}, {0, 255, 255, 255},
                                      {0, 255, 255, 255}, {0, 255, 255, 255}};
static_assert(local_edge_score(hard_edge, 0, 0, 4) == 510);

constexpr bool quota_caps_extra_work() {
  LumaTrialQuota quota{8};
  quota.next_superblock(2);
  if (quota.offer(64, 0, 0, 32)) return false;   // Near-exact prediction.
  if (quota.offer(64, 400, 800, 32)) return false; // Clear winner.
  if (!quota.offer(64, 400, 410, 32) || quota.available()) return false;
  quota.next_superblock(2);
  if (quota.threshold != 6 || quota.offer(256, 1000, 1000, 32)) return false;
  if (!quota.offer(64, 400, 410, 32)) return false;
  return quota.spent == 8 && quota.trials == 2 && !quota.available();
}
static_assert(quota_caps_extra_work());

constexpr bool quota_carries_unused_work() {
  LumaTrialQuota quota{16};
  quota.next_superblock(2);
  quota.next_superblock(2);
  return quota.threshold == 10 && quota.offer(256, 1000, 1000, 32) && quota.spent == 16;
}
static_assert(quota_carries_unused_work());

constexpr bool shared_budget_prices_alpha_work() {
  const auto slow = fast_color_budget(900'000, 0, 0);
  if (slow.reference_work != lossy_tile_budget_reference || slow.palette_search_share != 0 ||
      slow.split_work_price != 0) return false;
  auto previous = fast_color_budget(0, 1, 4.8);
  for (int work = 10'000; work <= 1'200'000; work += 10'000) {
    const auto next = fast_color_budget(work, 1, 4.8);
    if (next.reference_work > previous.reference_work ||
        next.palette_search_share > previous.palette_search_share ||
        next.split_work_price < previous.split_work_price) return false;
    previous = next;
  }
  return previous.reference_work > 0 && previous.split_work_price > 0 &&
         fast_color_budget(900'000, 1, 4.65).split_work_price < previous.split_work_price &&
         alpha_search_budget(1, true) < alpha_search_budget(1, false) &&
         alpha_search_budget(0, true) == alpha_search_budget(0, false);
}
static_assert(shared_budget_prices_alpha_work());

constexpr auto high_alpha_split_price = [](double price) {
  return fast_color_budget(900'000, float(lossy_cutback_share(price)), price).split_work_price;
};
static_assert(high_alpha_split_price(4.70) == float(Ramp{3.5, 10.0, {4.62, 4.80}}(4.70)));
static_assert(close(high_alpha_split_price(4.80), 14));
static_assert(fast_color_budget(350'000, 1, 4.80).split_work_price == 0);

static_assert(best_search_mix(0.50).tuned_share == 0);
static_assert(best_search_mix(0.75).tuned_share == 0);
static_assert(best_search_mix(0.574).tuned_share == 1);
static_assert(best_search_mix(0.54).stock_speed == 0.52);
static_assert(best_search_mix(0.60).stock_speed == 0.62);
static_assert(best_search_mix(0.54).tuned_share > 0 && best_search_mix(0.54).tuned_share < 1);
static_assert(best_search_mix(0.60).tuned_share > 0 && best_search_mix(0.60).tuned_share < 1);
static_assert(best_search_budget_speed(0.574, 60) == 0.574);
static_assert(best_search_budget_speed(0.574, 75) < 0.574);
static_assert(best_search_budget_speed(0.75, 75) == 0.75);

constexpr bool best_search_budget_is_monotonic() {
  double previous = 0.50;
  for (int step = 501; step <= 650; ++step) {
    const double speed = best_search_budget_speed(step / 1000.0, 75);
    if (speed < previous) return false;
    previous = speed;
  }
  return true;
}
static_assert(best_search_budget_is_monotonic());

static void check_signed_three_price() {
  using namespace tuning::three_price;
  Model model{};
  int32_t work[proposal_count + 1]{}, saving[proposal_count + 1]{};
  interpolate(model, quality_grid[0], work, saving);
  bool found_negative = false;
  for (unsigned option = 0; option < max_options; ++option) {
    for (unsigned k = 0; k < feature_count; ++k) {
      const auto stored = calibration.model[0].dr[option][k];
      found_negative |= stored < 0;
      assert(model.dr[option][k] == int64_t(stored) * (int64_t(1) << stored_shift));
    }
  }
  assert(found_negative);

  Controller controller{};
  controller.count = 2;
  controller.prior_bytes = 16;
  controller.rho = 65536;
  // The alternate option used more bytes than the reference estimate.
  controller.alt_model = controller.opt_model[1] = 4096;
  controller.alt_bytes = controller.opt_bytes[1] = 1048576;
  controller.alt_delta = controller.opt_delta[1] = -100;
  controller.correct_savings();
  assert(controller.sigma == 32768 && controller.sigma_o[1] == 32768);
}

int main() {
  check_signed_three_price();
  SearchSettings settings{};
  tiny_settings base = {
#include "../src/settings_init.inc"
  };
  settings.prepare(base, search_allocation(false, 0.62));
  const auto stock = settings.select(full_activation - 1)->sm;
  const auto best = resolve_block_local_best(base);
  settings.mix_local_best(best, 0.5);
  assert(settings.select(full_activation - 1)->sm == stock);
  assert(settings.select(full_activation / 2)->sm != int(SplitStop::BlockLocal));
  const auto &tuned = *settings.select(full_activation / 2 - 1);
  assert(tuned.sm == int(SplitStop::BlockLocal) && tuned.smt == -2.95f);
  assert(tuned.sp8 == 66 && tuned.pit == 3);

  settings.mix_local_best(best, 1);
  assert(settings.count == 0 && settings.select(full_activation - 1)->sm == int(SplitStop::BlockLocal));
}
