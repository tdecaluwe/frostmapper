// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_BLOCK_WORK_HPP
#define TINY_BLOCK_WORK_HPP

#include "cost_curve.hpp"

namespace tuning {

// Relative preference for spending search on visible edges. The samples are
// taken within the block, so contrasts across its boundary do not count.
struct BlockWorkBias {
  unsigned luma_edge, chroma_edge;

  constexpr bool enabled() const { return luma_edge || chroma_edge; }
};

inline constexpr BlockWorkBias block_work_bias{0, 0};

template<size_t Height, size_t Width>
constexpr unsigned local_edge_score(const uint8_t (&plane)[Height][Width], int x, int y, int size) {
  unsigned score = 0;
  for (int dy = size / 4; dy < size; dy += size / 2) {
    for (int dx = size / 4; dx < size; dx += size / 2) {
      const int center = plane[y + dy - 1][x + dx - 1];
      const int horizontal = plane[y + dy - 1][x + dx] - center;
      const int vertical = plane[y + dy][x + dx - 1] - center;
      score += (horizontal < 0 ? -horizontal : horizontal) +
               (vertical < 0 ? -vertical : vertical);
    }
  }
  return score;
}

// This rule is symmetric. Evaluating both blocks of a pair returns exactly
// the two original thresholds, with a smaller draw favouring more search.
constexpr uint32_t place_block_work(uint32_t own, uint32_t peer, unsigned score, unsigned peer_score) {
  if (score == peer_score) return own;
  const bool needs_more = score > peer_score;
  return needs_more == (own < peer) ? own : peer;
}

} // namespace tuning
#endif
