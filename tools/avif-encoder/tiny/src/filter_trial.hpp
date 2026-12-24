// SPDX-License-Identifier: BSD-2-Clause
// Loop filters per superblock: the frame's setting or none. Whether a filter helps is measured, not guessed from the
// content: a part of the finished superblock is filtered the way the decoder will, and the smaller squared error decides.
namespace filter_trial {
typedef int16_t row __attribute__((vector_size(16)));
typedef uint8_t half __attribute__((vector_size(8)));
static inline row load(const uint8_t *p) { half h; __builtin_memcpy(&h, p, 8); return __builtin_convertvector(h, row); }
static inline row smaller(row a, row b) { return a < b ? a : b; }
static inline row larger(row a, row b) { return a > b ? a : b; }

// The direction of an 8x8 cell; `strength` is weakened where it is not pronounced.
static TINY_WASM_SIZE int direction(const uint8_t *s, int &strength) {
  static const uint16_t weight[9] = {0, 840, 420, 280, 210, 168, 140, 120, 105};
  // Each direction groups the cell's samples into lines; a line of n samples counts sum^2 / n.
  static const int8_t step[8][3] = {{2, 2, 0}, {2, 1, 0}, {2, 0, 0}, {2, -1, 3}, {2, -2, 7}, {-1, 2, 3}, {0, 2, 0}, {1, 2, 0}};
  int cost[8], best = 0;
  for (int d = 0; d < 8; ++d) {
    int sum[15] = {}, count[15] = {};
    for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) {
      // step: twice the slope of the line's number in i and j (halved after flooring the slanted ones), and its origin
      const int a = step[d][0], b = step[d][1];
      const int line = step[d][2] + (a == 1 ? i / 2 : a == -1 ? -(i / 2) : a / 2 * i) + (b == 1 ? j / 2 : b == -1 ? -(j / 2) : b / 2 * j);
      sum[line] += s[i * FW + j] - 128; ++count[line];
    }
    cost[d] = 0;
    // Slanted lines at the corners count as if they had the length the specification gives them.
    for (int k = 0; k < 15; ++k) cost[d] += sum[k] * sum[k] * weight[count[k]];
    if (cost[d] > cost[best]) best = d;
  }
  const int variance = (cost[best] - cost[(best + 4) & 7]) >> 10, v = variance >> 6, k = v ? 31 - __builtin_clz(v) : 0;
  strength = variance ? ((4 + (k < 12 ? k : 12)) * strength + 8) >> 4 : 0;
  return best;
}

// By how much the filter raises the squared error of a cell of 8x8 luma pixels, w x h samples. secondary: the header's code.
static TINY_WASM_SIZE int error_change(const uint8_t *at, const uint8_t *source, int w, int h, int primary, int secondary, int damping, int dir) {
  static const int offsets[8][2] = {{-FW + 1, -2 * FW + 2}, {1, -FW + 2}, {1, 2}, {1, FW + 2},
                                    {FW + 1, 2 * FW + 2}, {FW, 2 * FW + 1}, {FW, 2 * FW}, {FW, 2 * FW - 1}};
  const int strength[2] = {primary, secondary + (secondary == 3)};
  int total = 0;
  for (int r = 0; r < h; ++r, at += FW, source += FW) {
    const row x = load(at), target = load(source) - x;
    row low = {}, high = {}, sum = {};
    for (int turn = 0; turn < 3; ++turn) {   // the primary taps, then both secondary lines
      const int limit = strength[turn > 0];
      if (!limit) continue;
      const int reach = damping - (31 - __builtin_clz(limit)), shift = reach < 0 ? 0 : reach;
      for (int k = 0; k < 4; ++k) {
        const int o = offsets[(dir + (turn ? 4 * turn - 2 : 0)) & 7][k & 1];
        const row d = load(at + (k & 2 ? -o : o)) - x, s = d >> 15, m = (d ^ s) - s;
        low = smaller(low, d); high = larger(high, d);
        const row v = smaller(m, larger(row{} + int16_t(limit) - (m >> int16_t(shift)), row{}));
        const int16_t tap = turn ? 2 - (k & 1) : primary & 1 ? 3 : 4 - 2 * (k & 1);
        sum += ((v ^ s) - s) * tap;
      }
    }
    const row change = smaller(larger((sum + int16_t(8) + (sum >> 15)) >> 4, low), high);
    row delta = change * (change - int16_t(2) * target);   // (change - target)^2 - target^2
    if (w < 8) delta &= row{-1, -1, -1, -1};
    for (int e = 0; e < 8; ++e) total += delta[e];
  }
  return total;
}
} // namespace filter_trial
