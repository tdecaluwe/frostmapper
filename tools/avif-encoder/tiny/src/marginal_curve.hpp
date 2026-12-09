// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_MARGINAL_CURVE_HPP
#define TINY_MARGINAL_CURVE_HPP

#include "cost_curve.hpp"

namespace tuning {

// Both endpoints use the same units of compression benefit per unit of
// modeled work. Marginal returns interpolate linearly in activation.
struct MarginalReturn {
  double first, last;

  constexpr double activation(double price, double tied_activation) const {
    if (price == first && first == last) return tied_activation;
    if (price >= first) return 0;
    if (price <= last) return 1;
    return (first - price) / (first - last);
  }
};

template<size_t N>
struct Bid {
  Work<N> work;
  MarginalReturn returns;

  constexpr bool enabled() const { return returns.first > 0 || work.deltas[N - 1] > 0; }

  constexpr double cost(double activation) const {
    if (activation >= 1) return work.deltas[N - 1];
    const double position = activation * N;
    const auto index = unsigned(position);
    const double prior = work.knot(0, index);
    return prior + (work.deltas[index] - prior) * (position - index);
  }

  constexpr bool valid() const {
    if (!(returns.first <= DBL_MAX && returns.first >= returns.last && returns.last >= 0))
      return false;
    double prior = 0;
    for (const double delta : work.deltas) {
      if (!(delta >= prior && delta <= DBL_MAX)) return false;
      prior = delta;
    }
    return true;
  }
};

template<size_t N>
Bid(Work<N>, MarginalReturn) -> Bid<N>;

template<size_t N>
struct Allocation {
  double shares[N]{};
};

// A fixed scale: s1 is the baseline and s100 requests 100 times its work.
inline constexpr double speed_work_span = 100;
inline constexpr double speed_log_span = cost_log2(speed_work_span);

template<size_t N, size_t Capacity>
struct MarginalCurve {
  struct Point {
    double work, price;
    Allocation<N> allocation;
  };

  Point points[Capacity]{};
  unsigned count = 0;
  double base;
  bool valid = false;

  constexpr Point at(double speed) const {
    if (!valid) return {};
    if (!(speed < 1)) return {base, points[0].price, {}};
    const auto &end = points[count - 1];
    const Point saturated{end.work, 0, end.allocation};
    double work = base;
    double exponent = (1 - speed) * speed_log_span;
    // exp2_delta handles up to 24 octaves. Continue beyond the public
    // range in chunks, stopping before work can overflow.
    constexpr double chunk = 16777216.0;
    while (exponent > 24) {
      if (work >= end.work / chunk) return saturated;
      work *= chunk;
      exponent -= 24;
    }
    const double multiplier = speed == 0 ? speed_work_span : exp2_delta(exponent);
    if (work >= end.work / multiplier) return saturated;
    work *= multiplier;

    unsigned left = 0, right = count - 1;
    while (left + 1 < right) {
      const unsigned mid = (left + right) / 2;
      if (points[mid].work <= work) left = mid;
      else right = mid;
    }
    const auto &lo = points[left], &hi = points[right];
    const double fraction = (work - lo.work) / (hi.work - lo.work);
    Allocation<N> result{};
    for (unsigned i = 0; i < N; ++i) {
      const double a = lo.allocation.shares[i], b = hi.allocation.shares[i];
      result.shares[i] = a + (b - a) * fraction;
    }
    return {work, lo.price + (hi.price - lo.price) * fraction, result};
  }

  constexpr Allocation<N> operator()(double speed) const { return at(speed).allocation; }
};

template<size_t... Knots>
constexpr auto allocate_work(double base, Bid<Knots>... bids) {
  constexpr unsigned n = sizeof...(Knots);
  constexpr unsigned events = ((Knots + 1) + ...);
  MarginalCurve<n, events> result{{}, 0, base};
  if (!(base > 0 && base <= DBL_MAX) || !(bids.valid() && ...)) return result;

  // Break at each return endpoint and each change of slope in a work curve.
  // Work and activation are both affine in price between these events.
  struct Event {
    double price, tied_activation;
  };
  Event ordered[events]{};
  unsigned count = 0;
  const auto add = [&](auto bid) {
    if (!bid.enabled()) return;
    constexpr unsigned steps = sizeof(bid.work.deltas) / sizeof(double);
    for (unsigned i = 0; i <= steps; ++i) {
      const double activation = double(i) / steps;
      const double price = i == steps ? bid.returns.last :
          bid.returns.first + (bid.returns.last - bid.returns.first) * activation;
      const double tied = bid.returns.first == bid.returns.last ? activation : 0;
      unsigned at = count++;
      while (at && (ordered[at - 1].price < price ||
                    (ordered[at - 1].price == price && ordered[at - 1].tied_activation > tied))) {
        ordered[at] = ordered[at - 1];
        --at;
      }
      ordered[at] = {price, tied};
    }
  };
  (add(bids), ...);

  for (unsigned i = 0; i < count; ++i) {
    const auto event = ordered[i];
    if (i && event.price == ordered[i - 1].price &&
        event.tied_activation == ordered[i - 1].tied_activation) continue;
    typename decltype(result)::Point point{
        base, event.price, {{(bids.enabled() ? bids.returns.activation(event.price, event.tied_activation) : 0)...}}};
    unsigned group = 0;
    ((point.work += bids.cost(point.allocation.shares[group++])), ...);
    result.points[result.count++] = point;
  }
  if (!result.count) return result;
  const double maximum = result.points[result.count - 1].work;
  result.valid = maximum > base && maximum <= DBL_MAX;
  return result;
}

} // namespace tuning
#endif
