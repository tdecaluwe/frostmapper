// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_SEARCH_TUNE_HPP
#define TINY_SEARCH_TUNE_HPP

#include "tune.hpp"

namespace tuning {

inline constexpr auto extra_mode_trials = SteppedParam<Knob::ExtraLumaModeTrials, 0, 5>{};
inline constexpr auto chroma_threshold = ContinuousParam<Knob::ChromaThreshold>{};

inline constexpr auto quality_tune = Bind{
    Bind{extra_mode_trials,
         Ramp{0, 1, Interval{0.0, 0.2}} + Ramp{0, 1, Interval{0.2, 1.0}}}
    + Bind{chroma_threshold, Ramp{0.2, 0.5, Interval{0.0, 1.0}}},
    Ramp{0, 1, Interval{0, 100}}
};

inline constexpr auto speed_tune =
    Bind{extra_mode_trials, Ramp{0, 1, Interval{0.0, 1.0}}};

} // namespace tuning

#endif
