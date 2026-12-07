// SPDX-License-Identifier: BSD-2-Clause
#include "tune.hpp"
#include "tune_settings.h"

extern "C" long tavif_encode(const unsigned char *, int, int, int, int, unsigned char **);

namespace {
using namespace tiny_tune;

constexpr auto mode_trials = SteppedTune<&tiny_settings::k>(
    Point{0, 0}, Point{0.2, 1}, Point{1, 2});
constexpr auto chroma_screen = ContinuousTune<&tiny_settings::uvr>(
    Point{0, 0.2}, Point{1, 0.5});
constexpr auto speed_tune =
    exp_stretch(mode_trials + stretch(mode_trials, 0.25) + chroma_screen, 100);
}

long tiny_encode_with_speed(const unsigned char *rgba, int w, int h, int quality,
                            int alpha_quality, double speed, unsigned char **out) {
  const tiny_settings base = tiny_read_settings();
  tiny_settings settings = base;
  settings.uvr = evaluate<&tiny_settings::uvr, Kind::continuous>(speed_tune, speed);
  // One base mode always runs. The composed value allocates additional trials.
  const float budget = 1 + evaluate<&tiny_settings::k, Kind::stepped>(speed_tune, speed);
  tiny_write_settings(&settings);
  tiny_mode_trial_budget(budget);
  const long result = tavif_encode(rgba, w, h, quality, alpha_quality, out);
  tiny_mode_trial_budget(-1);
  tiny_write_settings(&base);
  return result;
}
