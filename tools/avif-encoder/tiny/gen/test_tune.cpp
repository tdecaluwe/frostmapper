// SPDX-License-Identifier: BSD-2-Clause
#include "../src/tune.hpp"
#include "../src/tune_settings.h"

using namespace tiny_tune;

constexpr auto mode_trials = SteppedTune<&tiny_settings::k>(
    Point{0, 0}, Point{0.2, 1}, Point{1, 2});
constexpr auto threshold = ContinuousTune<&tiny_settings::uvr>(Point{0, 0.2}, Point{1, 0.6});
constexpr auto tune_a = mode_trials + threshold;
constexpr auto tune_b = mode_trials + threshold;
constexpr auto final_tune = tune_a + tune_b;

static_assert(evaluate<&tiny_settings::k, Kind::stepped>(mode_trials, 0.2) == 1);
static_assert(evaluate<&tiny_settings::k, Kind::stepped>(final_tune, 0.2) == 2);
static_assert(evaluate<&tiny_settings::k, Kind::stepped>(final_tune, 1) == 4);

constexpr double twice_threshold =
    evaluate<&tiny_settings::uvr, Kind::continuous>(final_tune, 0.5);
static_assert(twice_threshold > 0.799999 && twice_threshold < 0.800001);

constexpr auto exponential = exp_stretch(mode_trials + stretch(mode_trials, 0.25), 100);
static_assert(evaluate<&tiny_settings::k, Kind::stepped>(exponential, 1) == 0);
static_assert(evaluate<&tiny_settings::k, Kind::stepped>(exponential, 100) == 4);
static_assert(exponential.normalize(10) > 0.499999 && exponential.normalize(10) < 0.500001);

constexpr auto positioned = shift(stretch(mode_trials, 0.8), 0.2) + stretch(mode_trials, 0.2);
static_assert(evaluate<&tiny_settings::k, Kind::stepped>(positioned, 0.1) == 1.375);
static_assert(evaluate<&tiny_settings::k, Kind::stepped>(exponential.tune, 0.1) == 1.75);

constexpr auto enabled = BooleanTune<&tiny_settings::uvd>(Point{0, 0.5});
static_assert(evaluate<&tiny_settings::uvd, Kind::boolean>(enabled + enabled, 1) == 0.75);

int main() {}
