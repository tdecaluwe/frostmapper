// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_TUNE_HPP
#define TINY_TUNE_HPP

#include <stdint.h>

namespace tuning {

enum class Knob : uint32_t { ExtraLumaModeTrials, ChromaThreshold, Count };

struct Interval {
  double start, end;
};

struct Ramp {
  using expression = void;
  double from, to;
  Interval interval;

  constexpr double operator()(double x) const {
    if (x <= interval.start) return from;
    if (x >= interval.end) return to;
    return from + (to - from) * ((x - interval.start) / (interval.end - interval.start));
  }
};

struct BlockKey {
  uint32_t x, y, level;
};

constexpr uint32_t hash(BlockKey block, Knob knob) {
  uint32_t h = (block.x * 73856093u) ^ (block.y * 19349663u) ^
               (block.level * 83492791u) ^ ((uint32_t(knob) + 1) * 2654435761u);
  h ^= h >> 16;
  h *= 0x7feb352du;
  h ^= h >> 15;
  h *= 0x846ca68bu;
  return h ^ (h >> 16);
}

} // namespace tuning

// Resolved once per encode and passed by const pointer across the encoder's C ABI.
struct tiny_tune {
  double values[uint32_t(tuning::Knob::Count)]{};

  constexpr double operator[](tuning::Knob knob) const { return values[uint32_t(knob)]; }
};

constexpr tiny_tune operator+(tiny_tune left, const tiny_tune &right) {
  for (uint32_t i = 0; i < uint32_t(tuning::Knob::Count); ++i)
    left.values[i] += right.values[i];
  return left;
}

namespace tuning {

template<Knob Key, int Min, int Max>
struct SteppedParam {
  static_assert(Min <= Max);
  static constexpr Knob knob = Key;

  constexpr int operator()(const tiny_tune &tune, BlockKey block) const {
    const double value = tune[Key];
    if (value <= Min) return Min;
    if (value >= Max) return Max;
    int lower = int(value);
    lower -= value < lower;
    if (value == lower) return lower;
    return lower + (double(hash(block, Key)) < (value - lower) * 4294967296.0);
  }
};

template<Knob Key>
struct ContinuousParam {
  static constexpr Knob knob = Key;

  constexpr double operator()(const tiny_tune &tune) const { return tune[Key]; }
};

template<class Param, class Curve>
struct Bind {
  using expression = void;
  Param parameter;
  Curve curve;

  constexpr tiny_tune operator()(double x) const {
    tiny_tune tune;
    tune.values[uint32_t(parameter.knob)] = curve(x);
    return tune;
  }
};

template<class Param, class Curve>
Bind(Param, Curve) -> Bind<Param, Curve>;

template<class Left, class Right>
struct Sum {
  using expression = void;
  Left left;
  Right right;

  constexpr auto operator()(double x) const { return left(x) + right(x); }
};

template<class Left, class Right, class = typename Left::expression,
         class = typename Right::expression>
constexpr auto operator+(Left left, Right right) {
  return Sum<Left, Right>{left, right};
}

} // namespace tuning

#endif
