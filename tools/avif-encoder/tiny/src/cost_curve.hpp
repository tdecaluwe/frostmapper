// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_COST_CURVE_HPP
#define TINY_COST_CURVE_HPP

#include "tune.hpp"

namespace tuning {

// Uniformly spaced samples of a marginal cost function on the activation
// interval, excluding the implicit zero at activation 0.
template<size_t N>
struct Work {
  static_assert(N > 0);
  double deltas[N];

  constexpr double operator()(double start, unsigned activation) const {
    if (!activation) return start;
    const unsigned position = activation * N;
    const unsigned index = (position - 1) / 256;
    const double left = index ? deltas[index - 1] : 0;
    return start + left + (deltas[index] - left) * ((position - index * 256) / 256.0);
  }
};

// A coupled change can instead be priced as a log2 multiplier on preceding work.
struct WorkFactor {
  double log2_factor;
  constexpr double operator()(double start, unsigned activation) const {
    return start * exp2_delta(log2_factor * (activation / 256.0));
  }
};

template<class State, class Cost>
struct Stage {
  State end;
  Cost cost;
};

template<class State, class Cost>
Stage(State, Cost) -> Stage<State, Cost>;

template<class State>
struct Activation {
  State low, high;
  uint16_t share;  // 0..256, probability of using high
};

inline constexpr unsigned speed_steps = 99;

template<class State>
struct SpeedTable {
  Activation<State> entries[speed_steps]{};
  bool valid = true;
};

template<class State, class... Stages>
constexpr SpeedTable<State> invert_cost(State first, double base, Stages... stages) {
  static_assert(sizeof...(Stages) > 0);
  SpeedTable<State> table;
  if (!(base > 0)) {
    table.valid = false;
    return table;
  }

  double maximum = base;
  ((maximum = stages.cost(maximum, 256)), ...);
  if (!(maximum > base && maximum <= DBL_MAX && maximum / base <= 16777216.0)) {
    table.valid = false;
    return table;
  }
  const double log_range = maximum >= 2 * base ? 1.0 / Log{maximum / base}(2)
                                                : Log{2}(maximum / base); // log2(maximum / base)
  unsigned step = speed_steps;
  double start = base;
  State low = first;
  const auto compile = [&](auto stage) {
    unsigned activation = 0;
    double before = start;
    if (stage.cost(start, 0) != start) table.valid = false;
    const double end = stage.cost(start, 256);
    for (unsigned j = 1; j <= 256; ++j) {
      const double next = stage.cost(start, j);
      if (!(next >= before) || !(next <= DBL_MAX)) table.valid = false;
      before = next;
    }
    while (step) {
      const double target = base * exp2_delta(log_range * ((speed_steps - step) / double(speed_steps - 1)));
      if (target > end && step != 1) break;
      while (activation < 256 && stage.cost(start, activation + 1) <= target) ++activation;
      const double lo = stage.cost(start, activation);
      if (activation < 256 && target - lo > stage.cost(start, activation + 1) - target) ++activation;
      table.entries[--step] = {low, stage.end, uint16_t(activation)};
    }
    start = end;
    low = stage.end;
  };
  (compile(stages), ...);
  if (step > 1) table.valid = false;
  table.entries[0] = {low, low, 0};
  table.entries[speed_steps - 1] = {first, first, 0};
  return table;
}

} // namespace tuning
#endif
