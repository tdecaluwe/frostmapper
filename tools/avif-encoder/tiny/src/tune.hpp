// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_TUNE_HPP
#define TINY_TUNE_HPP

#include <stddef.h>

namespace tiny_tune {

enum class Kind { stepped, continuous, boolean };

struct Point {
  double input;
  double value;
};

struct Curve {
  const Point *points;
  size_t count;

  constexpr double at(double input) const {
    if (input <= points[0].input) return points[0].value;
    for (size_t i = 1; i < count; ++i) {
      const Point a = points[i - 1], b = points[i];
      if (input <= b.input) {
        const double weight = (input - a.input) / (b.input - a.input);
        return a.value + weight * (b.value - a.value);
      }
    }
    return points[count - 1].value;
  }
};

template<auto Field, Kind Type, size_t N>
struct Leaf {
  using tune_expression = void;
  Point points[N];

  template<class Sink>
  constexpr void visit(Sink &sink, double input) const {
    sink.template add<Field, Type>(Curve{points, N}.at(input));
  }
};

template<auto Field, Kind Type, class... Points>
constexpr auto make_tune(Point first, Points... rest) {
  return Leaf<Field, Type, 1 + sizeof...(Points)>{{first, rest...}};
}

template<auto Field, class... Points>
constexpr auto SteppedTune(Point first, Points... rest) {
  return make_tune<Field, Kind::stepped>(first, rest...);
}

template<auto Field, class... Points>
constexpr auto ContinuousTune(Point first, Points... rest) {
  return make_tune<Field, Kind::continuous>(first, rest...);
}

template<auto Field, class... Points>
constexpr auto BooleanTune(Point first, Points... rest) {
  return make_tune<Field, Kind::boolean>(first, rest...);
}

template<class Left, class Right>
struct Both {
  using tune_expression = void;
  Left left;
  Right right;

  template<class Sink>
  constexpr void visit(Sink &sink, double input) const {
    left.visit(sink, input);
    right.visit(sink, input);
  }
};

template<class Left, class Right,
         class = typename Left::tune_expression, class = typename Right::tune_expression>
constexpr auto operator+(Left left, Right right) {
  return Both<Left, Right>{left, right};
}

constexpr double clamp_unit(double value) {
  if (!(value > 0)) return 0;
  return value >= 1 ? 1 : value;
}

template<class Tune>
struct Affine {
  using tune_expression = void;
  Tune tune;
  double offset;
  double scale;

  template<class Sink>
  constexpr void visit(Sink &sink, double input) const {
    if (scale > 0) tune.visit(sink, clamp_unit((input - offset) / scale));
  }
};

template<class Tune>
constexpr auto stretch(Tune tune, double scale) {
  return Affine<Tune>{tune, 0, scale};
}

template<class Tune>
constexpr auto shift(Tune tune, double offset) {
  return Affine<Tune>{tune, offset, 1};
}

// Range reduction and the atanh series give a freestanding logarithm for x >= 1.
constexpr double log_positive(double x) {
  constexpr double log_two = 0.6931471805599453;
  double exponent = 0;
  while (x >= 2) {
    x *= 0.5;
    exponent += log_two;
  }
  const double z = (x - 1) / (x + 1);
  const double square = z * z;
  double term = z, sum = z;
  for (int k = 3; k <= 23; k += 2) {
    term *= square;
    sum += term / k;
  }
  return exponent + 2 * sum;
}

template<class Tune>
struct Exponential {
  using tune_expression = void;
  Tune tune;
  double upper;

  template<class Sink>
  constexpr void visit(Sink &sink, double input) const {
    tune.visit(sink, normalize(input));
  }

  constexpr double normalize(double input) const {
    if (!(input > 1) || !(upper > 1)) return 0;
    if (input >= upper) return 1;
    return clamp_unit(log_positive(input) / log_positive(upper));
  }
};

template<class Tune>
constexpr auto exp_stretch(Tune tune, double upper) {
  return Exponential<Tune>{tune, upper};
}

template<auto Field, Kind Type>
struct Collector {
  double value = 0;

  template<auto Other, Kind OtherType>
  constexpr void add(double contribution) {
    if constexpr (__is_same(decltype(Field), decltype(Other))) {
      if constexpr (Field == Other) {
        static_assert(Type == OtherType, "A field needs one tuning type");
        if constexpr (Type == Kind::boolean)
          value = 1 - (1 - value) * (1 - clamp_unit(contribution));
        else
          value += contribution;
      }
    }
  }
};

template<auto Field, Kind Type, class Tune>
constexpr double evaluate(const Tune &tune, double input) {
  Collector<Field, Type> result;
  tune.visit(result, input);
  return result.value;
}

} // namespace tiny_tune

#endif
