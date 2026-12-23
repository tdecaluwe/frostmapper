// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_TUNE_HPP
#define TINY_TUNE_HPP

#include <float.h>
#include <stdint.h>
#include <stddef.h>
#include "settings.h"

// Share setup routines across WASM call sites. Native builds keep their normal
// inlining decisions, and constant evaluation still uses the same helpers.
#if defined(__wasm__)
#define TINY_WASM_OUTLINE [[gnu::noinline]]
#else
#define TINY_WASM_OUTLINE
#endif

namespace tuning {

enum class Knob : uint32_t {
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) key,
#include "tuning.def"
#undef TINY_KNOB
  Count
};

enum class Composition : uint8_t { Add, BlockAdd, LogDelta, Select };
enum class UnitMapping : uint8_t {
  Native, Ratio256, Ratio100, Ratio1000, Ratio10, SecondaryStrength, PaletteBlend
};

struct KnobSpec {
  float min, max;
  uint16_t offset, fraction_offset;
  Composition composition;
  UnitMapping mapping;
  bool integer, available;
};

#define TINY_AVAIL_Core true
#ifdef TINY_TUNABLE
#define TINY_AVAIL_Fixed true
#else
#define TINY_AVAIL_Fixed false
#endif
#define TINY_AVAIL_Legacy false
#if defined(TINY_STATS) || defined(TINY_DEV)
#define TINY_AVAIL_Stats true
#else
#define TINY_AVAIL_Stats false
#endif
#ifdef TINY_DEV
#define TINY_AVAIL_Debug true
#else
#define TINY_AVAIL_Debug false
#endif
#define TINY_OFFSET_Add(key) 0
#define TINY_OFFSET_LogDelta(key) 0
#define TINY_OFFSET_Select(key) 0
#define TINY_OFFSET_BlockAdd(key) offsetof(tiny_settings, key##_fraction)
#define TINY_PLACE_Core(key, op) offsetof(tiny_settings, key), TINY_OFFSET_##op(key)
#ifdef TINY_TUNABLE
#define TINY_PLACE_Fixed TINY_PLACE_Core
#else
#define TINY_PLACE_Fixed(key, op) 0, 0
#endif
#define TINY_PLACE_Stats TINY_PLACE_Fixed
#define TINY_PLACE_Debug TINY_PLACE_Fixed
#define TINY_PLACE_Legacy TINY_PLACE_Fixed
inline constexpr KnobSpec knobs[] = {
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) \
  {float(min), float(max), TINY_PLACE_##scope(key, op), Composition::op, \
   UnitMapping::mapping, __is_same(type, int), TINY_AVAIL_##scope},
#include "tuning.def"
#undef TINY_KNOB
};
#undef TINY_PLACE_Legacy
#undef TINY_PLACE_Debug
#undef TINY_PLACE_Stats
#undef TINY_PLACE_Fixed
#undef TINY_PLACE_Core
#undef TINY_OFFSET_BlockAdd
#undef TINY_OFFSET_Select
#undef TINY_OFFSET_LogDelta
#undef TINY_OFFSET_Add
#undef TINY_AVAIL_Debug
#undef TINY_AVAIL_Stats
#undef TINY_AVAIL_Legacy
#undef TINY_AVAIL_Fixed
#undef TINY_AVAIL_Core

constexpr double storage_per_unit(UnitMapping mapping) {
  switch (mapping) {
    case UnitMapping::Ratio256: return 256;
    case UnitMapping::Ratio100: return 100;
    case UnitMapping::Ratio1000: return 1000;
    case UnitMapping::Ratio10: return 10;
    case UnitMapping::PaletteBlend: return 2;
    default: return 1;
  }
}

constexpr double from_storage(UnitMapping mapping, double stored) {
  if (mapping == UnitMapping::SecondaryStrength && stored == 3) return 4;
  return stored / storage_per_unit(mapping);
}

constexpr double to_storage(UnitMapping mapping, double physical) {
  if (mapping == UnitMapping::SecondaryStrength && physical > 2)
    return physical < 3 ? 2 : 3;
  return physical * storage_per_unit(mapping);
}

struct Interval {
  double start, end;
};

struct Ramp {
  using expression = void;
  double from, to;
  Interval interval;

  TINY_WASM_OUTLINE constexpr double operator()(double x) const {
    if (x <= interval.start) return from;
    if (x >= interval.end) return to;
    return from + (to - from) * ((x - interval.start) / (interval.end - interval.start));
  }
};

// Inverse of an exponential ramp: 1 maps to 0 and upper maps to 1.
class Exponential {
 public:
  using expression = void;

  constexpr explicit Exponential(double upper)
      : upper_(upper), scale_(upper > 1 && upper <= DBL_MAX ? 1 / log_positive(upper) : 0) {}

  constexpr double operator()(double x) const {
    if (!(x > 1) || scale_ == 0) return 0;
    if (x >= upper_) return 1;
    return log_positive(x) * scale_;
  }

 private:
  double upper_, scale_;

  // Range reduction keeps the freestanding logarithm's series argument <= 1/3.
  static constexpr double log_positive(double x) {
    double logarithm = 0;
    while (x >= 2) {
      x *= 0.5;
      logarithm += 0.6931471805599453;
    }
    const double z = (x - 1) / (x + 1);
    const double z2 = z * z;
    double term = z, sum = z;
    for (int i = 3; i <= 23; i += 2) {
      term *= z2;
      sum += term / i;
    }
    return logarithm + 2 * sum;
  }
};

using Log = Exponential;

constexpr Ramp scale(double end) { return {0, end, {0, 1}}; }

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

struct tiny_tune {
  double values[uint32_t(tuning::Knob::Count)]{};
  uint32_t present[(uint32_t(tuning::Knob::Count) + 31) / 32]{};

  constexpr double operator[](tuning::Knob knob) const { return values[uint32_t(knob)]; }

  constexpr void set(uint32_t i, double value) {
    values[i] = value;
    present[i / 32] |= uint32_t(1) << (i % 32);
  }

  template<class Function>
  constexpr void each(Function f) const {
    for (uint32_t word = 0; word < sizeof(present) / sizeof(present[0]); ++word) {
      for (uint32_t bits = present[word]; bits; bits &= bits - 1) {
        const uint32_t i = word * 32 + __builtin_ctz(bits);
        f(i, values[i]);
      }
    }
  }
};

constexpr tiny_tune operator+(tiny_tune left, const tiny_tune &right) {
  right.each([&](uint32_t i, double value) {
    if (tuning::knobs[i].composition != tuning::Composition::Select) value += left.values[i];
    left.set(i, value);
  });
  return left;
}

namespace tuning {

template<Knob Key>
struct Param {
  static constexpr Knob knob = Key;
  constexpr double contribution(double input) const { return input; }
};

#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) \
  inline constexpr Param<Knob::key> name{}; \
  inline constexpr auto key = name;
#include "tuning.def"
#undef TINY_KNOB

// Cost estimates for one additional candidate across a reference 256px tile.
// Counts and instruction estimates may be composed together before rounding.
template<class Target>
struct InstructionBudget {
  static constexpr Knob knob = Target::knob;
  static_assert(knobs[uint32_t(knob)].composition == Composition::BlockAdd);
  Target target;
  double instructions_per_candidate;

  constexpr double contribution(double input) const {
    return instructions_per_candidate > 0 ? input / instructions_per_candidate : 0;
  }
};

template<class Target>
InstructionBudget(Target, double) -> InstructionBudget<Target>;

// Existing pooled reference for full-RD luma trials. The other estimates were
// measured in Best at qualities 65/75/85 with the native work-counter model.
inline constexpr double luma_trial_cost = 22000000;
inline constexpr auto luma_candidate_work = InstructionBudget{luma_mode_candidates, luma_trial_cost};
inline constexpr auto luma_direction_work = InstructionBudget{luma_directional_candidates, 4200000};
inline constexpr auto transform_split_work = InstructionBudget{transform_split_candidates, 43000000};

enum class Switch { Off, On };
enum class SplitStop { Default, ContentAdaptive, BlockLocal };
enum class EdgeFilter { Off, On, Auto };
enum class TransformSplit { Off, Photo, All, Map };
enum class ContentOverride { Auto = -1, Map, Photo };
enum class PaletteLadder { Profile, Dense, FourAndEight, FiveOnly };
enum class AdstSearch { DctOnly, ModeMatched, All };

template<class Value>
struct Choice {
  Value value;
  constexpr double operator()(double) const { return double(value); }
};

template<class Value>
Choice(Value) -> Choice<Value>;

constexpr int sample_count(int base, double fraction, Knob knob, BlockKey block) {
  if (fraction == 0) return base;
  return base + (double(hash(block, knob)) < fraction * 4294967296.0);
}

constexpr int round_trials(double value, BlockKey block) {
  if (value <= 1) return 1;
  if (value >= 13) return 13;
  const int lower = int(value);
  return sample_count(lower, value - lower, Knob::k, block);
}

// Bound the exponent before evaluating exp2. The series sees x in [0, ln(2)).
constexpr double exp2_delta(double value) {
  if (!(value >= -24)) value = -24;
  if (value > 24) value = 24;
  int integral = int(value);
  integral -= value < integral;
  const double x = (value - integral) * 0.6931471805599453;
  double sum = 1, term = 1;
  for (int i = 1; i <= 12; ++i) {
    term *= x / i;
    sum += term;
  }
  for (; integral > 0; --integral) sum *= 2;
  for (; integral < 0; ++integral) sum *= 0.5;
  return sum;
}

template<uint32_t Key>
inline double physical_value(const tiny_settings &settings) {
  constexpr KnobSpec spec = knobs[Key];
  const auto *storage = reinterpret_cast<const unsigned char *>(&settings);
  const auto *field = storage + spec.offset;
  double value = spec.integer ? double(*reinterpret_cast<const int *>(field))
                              : double(*reinterpret_cast<const float *>(field));
  if (spec.composition == Composition::BlockAdd)
    value += *reinterpret_cast<const float *>(storage + spec.fraction_offset);
  return from_storage(spec.mapping, value);
}

// Moves one knob by a tune's value (or sets it, for a choice).
template<uint32_t Key>
TINY_WASM_SIZE inline void apply_knob(tiny_settings &settings, double value) {
  constexpr KnobSpec spec = knobs[Key];
  if constexpr (spec.available) {
    auto *storage = reinterpret_cast<unsigned char *>(&settings);
    auto *field = storage + spec.offset;
    if (spec.composition != Composition::Select) {
      const double preset = physical_value<Key>(settings);
      value = spec.composition == Composition::LogDelta ? preset * exp2_delta(value) : preset + value;
    }
    value = to_storage(spec.mapping, value);
    if (!(value >= spec.min)) value = spec.min;
    if (value > spec.max) value = spec.max;
    if (spec.composition == Composition::BlockAdd) {
      const int base = int(value);
      *reinterpret_cast<int *>(field) = base;
      *reinterpret_cast<float *>(storage + spec.fraction_offset) = float(value - base);
    } else if (spec.integer) {
      int rounded = int(value + (value < 0 ? -0.5 : 0.5));
      if (Key == uint32_t(Knob::sgb)) {
        // Smoothness cells must tile the 8x8 and 16x16 tests.
        rounded = value > 6 ? 8 : value > 3 ? 4 : value > 1.5 ? 2 : 1;
      }
      *reinterpret_cast<int *>(field) = rounded;
    } else {
      *reinterpret_cast<float *>(field) = float(value);
    }
  }
}

// Applies a tune known at compile time, given as a captureless lambda that returns it: only the code of the knobs it
// moves is compiled, without the table of all knobs.
template<uint32_t Key = 0, class Tune>
inline void apply(tiny_settings &settings, Tune tune) {
  constexpr double value = tune().values[Key];
  constexpr bool present = tune().present[Key / 32] >> (Key % 32) & 1;
  if constexpr (present && (knobs[Key].composition == Composition::Select || value != 0)) apply_knob<Key>(settings, value);
  if constexpr (Key + 1 < uint32_t(Knob::Count)) apply<Key + 1>(settings, tune);
}

template<class Target, class = void>
inline constexpr bool is_knob = false;

template<class Target>
inline constexpr bool is_knob<Target, decltype(void(Target::knob))> = true;

template<class Target, class Transform>
struct Bind {
  using expression = void;
  Target target;
  Transform transform;

  constexpr auto operator()(double x) const {
    const double value = transform(x);
    if constexpr (is_knob<Target>) {
      tiny_tune tune;
      tune.set(uint32_t(Target::knob), target.contribution(value));
      return tune;
    } else {
      return target(value);
    }
  }
};

template<class Target, class Transform>
Bind(Target, Transform) -> Bind<Target, Transform>;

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

// Deltas from the stock C++ settings for an explicit Best search tune.
inline constexpr auto block_local_best_tune =
    (Bind{learned_split_stop, Choice{SplitStop::BlockLocal}}
   + Bind{map_split_score_cutoff, scale(-1.10)}
   + Bind{early_stop_8px_mse_ratio, scale(0.26)}
   + Bind{palette_clustering_iterations, scale(-2)}
   + Bind{map_deblock_level, scale(-4)}
   + Bind{photo_deblock_level, scale(-2)})(1);

} // namespace tuning


#endif
