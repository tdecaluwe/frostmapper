// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_LUMA_TRIAL_QUOTA_HPP
#define TINY_LUMA_TRIAL_QUOTA_HPP

#include <stdint.h>

namespace tuning {

// One unit is the sample area of a 4x4 RD candidate. Track attempts even
// when the partition search later discards the corresponding block.
struct LumaTrialQuota {
  static constexpr unsigned maximum = 65536;

  unsigned budget = 0, issued = 0, spent = 0, trials = 0;
  unsigned completed = 0, threshold = 0;

  constexpr bool available() const { return spent < issued; }

  constexpr void next_superblock(unsigned count) {
    if (!completed) threshold = 8;
    else if (spent < issued && threshold < 32) threshold += 2;
    else if (spent == issued && threshold > 2) threshold -= 2;
    issued = unsigned(uint64_t(budget) * ++completed / count);
  }

  constexpr bool offer(unsigned pixels, unsigned best_sad, unsigned next_sad, unsigned quantizer) {
    const unsigned units = pixels / 16;
    if (units > issued - spent) return false;
    const unsigned scaled_quantizer = pixels * quantizer; // AV1 quantizer, scaled by eight
    if (best_sad * 16 < scaled_quantizer) return false;  // Near-exact predictions need little extra search.
    if ((next_sad - best_sad) * 256 > threshold * scaled_quantizer) return false;
    spent += units;
    ++trials;
    return true;
  }
};

} // namespace tuning
#endif
