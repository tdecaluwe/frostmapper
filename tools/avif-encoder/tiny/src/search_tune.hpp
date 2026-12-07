// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SEARCH_TUNE_HPP
#define TINY_SEARCH_TUNE_HPP

#include "tune.hpp"

namespace tuning {

inline constexpr auto linear_work_param = linear_work;
inline constexpr auto additive_tune = Bind{linear_work_param, scale(10000000)};
inline constexpr auto multiplicative_tune = Bind{uvr, Ramp{0, 0.5, Interval{0, 100}}};

inline constexpr auto quality_tune = Bind{additive_tune, Log{100}} + multiplicative_tune;
inline constexpr auto speed_tune = Bind{linear_work_param, scale(10000000)};

} // namespace tuning

#endif
