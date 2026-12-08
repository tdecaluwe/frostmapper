// SPDX-License-Identifier: BSD-2-Clause
#include "../src/speed_policy.hpp"

using namespace tuning;

constexpr auto samples = Work<2>{{1.0, 3.0}};
constexpr auto coding = Work<2>{{3.0, 7.0}};
static_assert(WorkMix{1, 1}.valid() && !WorkMix{0, 0}.valid());
static_assert(mix_work({1, 1}, samples, coding)(1, 256) == 6);
static_assert(mix_work({2, 2}, samples, coding)(1, 256) == 6);
static_assert(mix_work({1, 3}, samples, coding)(1, 128) == 3.5);
static_assert(mix_work({0, 1}, samples, coding)(1, 256) == 8);
static_assert(mix_work({0, 1e308}, samples, coding)(1, 256) == 8);

enum class TestState { Base, Expanded, Full };
constexpr auto extra = Work<2>{{1.0, 3.0}};
constexpr auto coupled = WorkFactor{1.0};
constexpr auto table = invert_cost(TestState::Base, 1.0, Stage{TestState::Expanded, extra},
                                    Stage{TestState::Full, coupled});
static_assert(table.valid);
static_assert(table.entries[0].low == TestState::Full);
static_assert(table.entries[98].low == TestState::Base);
static_assert(table.entries[49].low == TestState::Base); // sqrt(8) < 4

constexpr bool follows_geometric_target() {
  double previous = 9;
  for (unsigned step = 0; step < speed_steps; ++step) {
    const auto entry = table.entries[step];
    const double cost = entry.low == TestState::Full ? 8 :
                        entry.low == TestState::Expanded ? coupled(4, entry.share) :
                        extra(1, entry.share);
    const double target = exp2_delta(3.0 * (98 - step) / 98.0);
    if (cost > previous || cost - target > 0.014 || target - cost > 0.014) return false;
    previous = cost;
  }
  return true;
}

static_assert(follows_geometric_target());
static_assert(!invert_cost(TestState::Base, 1.0,
                           Stage{TestState::Full, Work<2>{{2.0, 1.0}}}).valid);
static_assert(!invert_cost(TestState::Base, 0.0, Stage{TestState::Full, extra}).valid);

int main() {}
