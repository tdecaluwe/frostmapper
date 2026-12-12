// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_COST_CURVE_HPP
#define TINY_COST_CURVE_HPP

#include "tune.hpp"

namespace tuning {

// Uniformly spaced samples of a marginal cost function on the activation
// interval, excluding the implicit zero at activation 0.
template<size_t N>
struct Work {
  static_assert(N > 0 && N <= UINT16_MAX);
  static constexpr unsigned segments = N;
  static constexpr bool logarithmic = false;
  double deltas[N];

  constexpr double knot(double start, unsigned index) const {
    return index ? start + deltas[index - 1] : start;
  }
};

// The weights express the relative cost of the two counters.
// A ratio of 2:2 gives the same weighted average as 1:1.
struct WorkMix {
  double samples, coding;
  constexpr bool valid() const {
    return samples >= 0 && coding >= 0 && samples + coding > 0 &&
           samples + coding <= DBL_MAX;
  }
};

template<size_t N>
constexpr Work<N> mix_work(WorkMix mix, Work<N> samples, Work<N> coding) {
  Work<N> result{};
  const double total = mix.samples + mix.coding;
  const double sample_weight = mix.samples / total;
  const double coding_weight = mix.coding / total;
  for (size_t i = 0; i < N; ++i)
    result.deltas[i] = sample_weight * samples.deltas[i] + coding_weight * coding.deltas[i];
  return result;
}

// A coupled change can instead be priced as a log2 multiplier on preceding work.
struct WorkFactor {
  static constexpr unsigned segments = 1;
  static constexpr bool logarithmic = true;
  double log2_factor;

  constexpr double knot(double start, unsigned index) const {
    return index ? start * exp2_delta(log2_factor) : start;
  }
};

template<class State, class Cost>
struct Stage {
  State end;
  Cost cost;
};

template<class State, class Cost>
Stage(State, Cost) -> Stage<State, Cost>;

// A fixed-point probability keeps block selection an integer comparison.
inline constexpr unsigned activation_bits = 24;
inline constexpr uint32_t full_activation = uint32_t{1} << activation_bits;

template<class State>
struct Activation {
  State low, high;
  uint32_t share;
};

constexpr double cost_log2(double ratio) {
  return ratio >= 2 ? 1.0 / Log{ratio}(2) : Log{2}(ratio);
}

template<class State, unsigned Capacity, unsigned Factors>
struct SpeedCurve {
  struct Segment {
    double end_cost;
    uint16_t part, parts; // parts == 0 selects a log multiplier by index
    State low, high;
  };

  struct FactorInverse {
    double log_start, slope;
  };

  State fastest, slowest;
  double log_range = 0;
  Segment segments[Capacity]{};
  FactorInverse factors[Factors ? Factors : 1]{};
  unsigned count = 0;
  bool valid = false;

  constexpr Activation<State> operator()(double speed) const {
    if (!(speed < 1)) return {fastest, fastest, 0};
    if (speed <= 0 || !valid) return {slowest, slowest, 0};

    const double progress = (1 - speed) * log_range;
    return at_work(exp2_delta(progress), progress);
  }

  constexpr Activation<State> at_work(double target) const {
    return at_work(target, Factors ? cost_log2(target) : 0);
  }

  constexpr Activation<State> at_work(double target, double progress) const {
    unsigned left = 0, right = count - 1;
    while (left < right) {
      const unsigned mid = (left + right) / 2;
      if (target <= segments[mid].end_cost) right = mid;
      else left = mid + 1;
    }
    const auto &segment = segments[left];
    double share = 0;
    if (Factors && !segment.parts) {
      const auto &factor = factors[segment.part];
      share = (progress - factor.log_start) * factor.slope;
    } else {
      const double start_cost = left ? segments[left - 1].end_cost : 1.0;
      const double within = (target - start_cost) / (segment.end_cost - start_cost);
      share = (segment.part + within) / segment.parts;
    }
    const double bounded = share <= 0 ? 0 : share >= 1 ? 1 : share;
    return {segment.low, segment.high, uint32_t(bounded * full_activation + 0.5)};
  }
};

template<class State, class... Costs>
constexpr auto invert_cost(State first, double base, Stage<State, Costs>... stages) {
  static_assert(sizeof...(Costs) > 0);
  constexpr unsigned factors = (unsigned(Costs::logarithmic) + ...);
  SpeedCurve<State, (Costs::segments + ...), factors> curve{first, first};
  if (!(base > 0)) return curve;

  double maximum = base;
  ((maximum = stages.cost.knot(maximum, stages.cost.segments)), ...);
  if (!(maximum > base && maximum <= DBL_MAX && maximum / base <= 16777216.0)) return curve;

  curve.log_range = cost_log2(maximum / base);
  double start = base;
  State low = first;
  uint16_t factor_count = 0;
  const auto compile = [&](auto stage) {
    constexpr unsigned knots = decltype(stage.cost)::segments;
    constexpr bool logarithmic = decltype(stage.cost)::logarithmic;
    double before = start;
    for (unsigned j = 1; j <= knots; ++j) {
      const double after = stage.cost.knot(start, j);
      if (!(after >= before && after <= DBL_MAX)) return false;
      const double start_cost = before / base, end_cost = after / base;
      before = after;
      if (end_cost <= start_cost) continue;
      if constexpr (logarithmic) {
        const double log_start = cost_log2(start_cost);
        const double log_span = cost_log2(end_cost) - log_start;
        if (!(log_span > 0)) return false;
        curve.factors[factor_count] = {log_start, 1 / log_span};
        curve.segments[curve.count++] = {end_cost, factor_count++, 0, low, stage.end};
      } else {
        curve.segments[curve.count++] = {end_cost, uint16_t(j - 1), knots, low, stage.end};
      }
    }
    start = before;
    low = stage.end;
    return true;
  };
  curve.valid = (compile(stages) && ...) && curve.count > 0;
  curve.slowest = low;
  return curve;
}

} // namespace tuning
#endif
