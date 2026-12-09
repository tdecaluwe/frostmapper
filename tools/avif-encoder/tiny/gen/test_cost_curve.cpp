// SPDX-License-Identifier: BSD-2-Clause
#include "../src/speed_policy.hpp"

using namespace tuning;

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
static_assert(transition(0, 128).share == full_activation / 2);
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
static_assert(close(overlap(speed_for(250, 100)).shares[0], 1.0));
static_assert(close(overlap(speed_for(250, 100)).shares[1], 0.5));

constexpr auto tied = allocate_work(100.0, Bid{Work<2>{{10, 100}}, MarginalReturn{3, 3}},
                                   Bid{Work<1>{{100}}, MarginalReturn{3, 3}});
static_assert(tied.valid);
static_assert(close(tied(speed_for(160, 100)).shares[0], 0.5));
static_assert(close(tied(speed_for(160, 100)).shares[1], 0.5));
static_assert(!allocate_work(100.0, Bid{Work<1>{{100}}, MarginalReturn{1, 2}}).valid);
static_assert(!allocate_work(100.0, Bid{Work<2>{{100, 10}}, MarginalReturn{3, 1}}).valid);

constexpr auto map_middle = compile_search_allocation<Content::Map>()(0.82);
static_assert(map_middle.shares[unsigned(SearchTune::Partition)] > 0);
static_assert(map_middle.shares[unsigned(SearchTune::ChromaPalette)] >
              map_middle.shares[unsigned(SearchTune::Partition)]);
static_assert(map_middle.shares[unsigned(SearchTune::LumaTransform)] > 0);
static_assert(map_middle.shares[unsigned(SearchTune::Lossless)] == 0);

constexpr auto lossless_middle = compile_search_allocation<Content::Lossless>()(0.995);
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

int main() {}
