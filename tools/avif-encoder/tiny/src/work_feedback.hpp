// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_WORK_FEEDBACK_HPP
#define TINY_WORK_FEEDBACK_HPP

#include "marginal_curve.hpp"

namespace tuning {

enum class WorkFeedbackMode { Off, Relative, TileBudget };

// Sample two ordinary s1 superblocks during the encode. Use their measured
// work as a reference for the remaining, adjustable superblocks.
class WorkFeedback {
  static constexpr unsigned reference_count = 2;
  unsigned superblocks;
  double target_extra;
  double reference_work = 0, adjusted_work = 0, correction = 1;
  unsigned references = 0, adjusted = 0;

  constexpr bool reference(unsigned index) const {
    return index == 0 || index == superblocks / 2 + 1;
  }

public:
  constexpr WorkFeedback(unsigned count, double speed) : superblocks(count),
    // Match the existing search's approximate operation budget. The counters
    // cover the hot kernels, and their total is a proxy for overall work.
    target_extra(0.8 * (exp2_delta((1 - speed) * speed_log_span) - 1) *
                 count / (count - reference_count)) {}

  constexpr double speed(unsigned index) const {
    if (reference(index)) return 1;
    return 1 - cost_log2(1 + target_extra * correction) / speed_log_span;
  }

  constexpr void observe(unsigned index, double work) {
    if (reference(index)) {
      reference_work += work;
      ++references;
      return;
    }
    adjusted_work += work;
    ++adjusted;
    if (reference_work <= 0) return;
    const double desired = reference_work / references * (1 + target_extra);
    const double error = (desired - adjusted_work / adjusted) / desired;
    correction *= 1 + 0.65 * error;
    // The reference samples can be unrepresentative. Bound the adjustment
    // to keep a single expensive or flat superblock from dominating the tile.
    correction = correction < 0.65 ? 0.65 : correction > 1.55 ? 1.55 : correction;
  }
};

// Compare cumulative cost against one tile budget. Ordinary superblocks
// contribute their actual work as the encode goes, without s1 probes.
class TileWorkFeedback {
  const double requested_extra;
  const double base_per_block;
  double spent = 0;

public:
  constexpr TileWorkFeedback(unsigned count, double speed, double baseline)
    : requested_extra(exp2_delta((1 - speed) * speed_log_span) - 1),
      base_per_block(baseline / count) {}

  constexpr double speed(unsigned completed, double extra_share = 1,
                         double previous_share_delta = 0) const {
    double extra = requested_extra * extra_share;
    if (completed) {
      const double target = base_per_block *
          (completed + 0.8 * requested_extra * (completed + previous_share_delta));
      const double error = (target - spent) / target;
      // React to overspending while leaving mandatory work available.
      // The constant in the denominator keeps the gain finite at s1.
      const double gain = 2.5 * (1 + requested_extra) / (0.25 + requested_extra);
      const double factor = 0.90 + gain * error;
      extra *= factor < 0 ? 0 : factor > 2.8 ? 2.8 : factor;
    }
    return 1 - cost_log2(1 + extra) / speed_log_span;
  }

  constexpr void observe(double work) { spent += work; }
};

// Permit a limited transfer from cheaper photo search to selective
// trials. Balance carries between superblocks. Charge the real work
// after each trial, even when it loses. An underestimated trial can
// run the balance negative and suspend further purchases.
struct PhotoTrialBudget {
  double balance = 0, price = 0;
  bool active = false;
#ifdef TINY_STATS
  unsigned trials = 0;
  double spent = 0;
#endif

  constexpr void next_superblock(double credit, double share, double marginal_price) {
    balance += credit * share;
    if (balance > 2 * credit) balance = 2 * credit;
    price = marginal_price;
    active = share > 0;
  }

  constexpr bool available(double work) const { return active && balance >= work; }

  constexpr bool offer(double work, double bits) const {
    return available(work) && bits > price * work;
  }

  constexpr void spend(double work) {
    balance -= work;
#ifdef TINY_STATS
    ++trials;
    spent += work;
#endif
  }
};

} // namespace tuning
#endif
