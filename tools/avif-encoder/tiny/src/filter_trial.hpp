// SPDX-License-Identifier: BSD-2-Clause
// Loop filters per superblock: which of the settings on offer, or none. Whether a filter helps is measured, not guessed from the
// content: a part of the finished superblock is filtered the way the decoder will, and the smaller squared error decides.
namespace filter_trial {
typedef int16_t row __attribute__((vector_size(16)));
typedef uint8_t half __attribute__((vector_size(8)));
static inline row load(const uint8_t *p) { half h; __builtin_memcpy(&h, p, 8); return __builtin_convertvector(h, row); }
static inline row load(const int16_t *p) { row v; __builtin_memcpy(&v, p, 16); return v; }
static inline row smaller(row a, row b) { return a < b ? a : b; }
static inline row larger(row a, row b) { return a > b ? a : b; }

typedef int32_t wide __attribute__((vector_size(16)));
static inline wide dot(row a, row b) {   // of neighbouring pairs
#ifdef __wasm_simd128__
  return (wide)wasm_i32x4_dot_i16x8((v128_t)a, (v128_t)b);
#else
  return wide{a[0] * b[0] + a[1] * b[1], a[2] * b[2] + a[3] * b[3], a[4] * b[4] + a[5] * b[5], a[6] * b[6] + a[7] * b[7]};
#endif
}
static inline int sum4(wide v) { return v[0] + v[1] + v[2] + v[3]; }
static inline row low_pairs(row a, row b) { return __builtin_shufflevector(a, b, 0, 8, 1, 9, 2, 10, 3, 11); }
static inline row high_pairs(row a, row b) { return __builtin_shufflevector(a, b, 4, 12, 5, 13, 6, 14, 7, 15); }

// Sums along slanted lines: rows added with a shift of n samples, in the two halves of 16.
struct Slant {
  row a, b;
  template <int n> void add(row x) {
    a += __builtin_shufflevector(row{}, x, 8 - n, 9 - n, 10 - n, 11 - n, 12 - n, 13 - n, 14 - n, 15 - n);
    b += __builtin_shufflevector(x, row{}, 8 - n, 9 - n, 10 - n, 11 - n, 12 - n, 13 - n, 14 - n, 15 - n);
  }
};
// A line of n samples counts sum^2 x 840 / n; lines as far from both corners are as long. The slanted ones at the corners
// count as if they had the length the specification gives them.
static TINY_TP_APART inline int diagonal_cost(const Slant &s) {   // 15 lines
  const row b = __builtin_shufflevector(s.b, s.b, 6, 5, 4, 3, 2, 1, 0, 7), u = low_pairs(s.a, b), v = high_pairs(s.a, b);
  return sum4(dot(u, u) * wide{840, 420, 280, 210} + dot(v, v) * wide{168, 140, 120, 105});
}
static inline int steep_cost(const Slant &s) {   // 11 lines
  const row b = __builtin_shufflevector(s.b, row{}, 2, 1, 0, 8, 8, 8, 8, 8), u = low_pairs(s.a, b);
  const row v = __builtin_shufflevector(s.a, row{}, 4, 5, 6, 7, 8, 8, 8, 8);
  return sum4(dot(u, u) * wide{420, 210, 140, 105} + dot(v, v) * 105);
}
// The cost of lines along the columns and slanted half a sample per row to either side.
static TINY_WASM_NOINLINE void three_costs(const row *x, int &straight, int &back, int &forth) {
  const row p0 = x[0] + x[1], p1 = x[2] + x[3], p2 = x[4] + x[5], p3 = x[6] + x[7], all = p0 + p1 + p2 + p3;
  Slant s = {}, t = {};
  s.a = p0; s.add<1>(p1); s.add<2>(p2); s.add<3>(p3);
  t.a = p3; t.add<1>(p2); t.add<2>(p1); t.add<3>(p0);
  straight = sum4(dot(all, all)) * 105; back = steep_cost(s); forth = steep_cost(t);
}
// The direction of an 8x8 cell; `strength` is weakened where it is not pronounced.
static TINY_WASM_NOINLINE int direction(const uint8_t *s, int &strength, int stride = FW) {
  row x[8], t[8];
  int cost[8], best = 0;
  for (int i = 0; i < 8; ++i) x[i] = load(s + i * stride) - int16_t(128);
  Slant down = {}, up = {};
  down.a = x[0]; down.add<1>(x[1]); down.add<2>(x[2]); down.add<3>(x[3]); down.add<4>(x[4]); down.add<5>(x[5]); down.add<6>(x[6]); down.add<7>(x[7]);
  up.a = x[7]; up.add<1>(x[6]); up.add<2>(x[5]); up.add<3>(x[4]); up.add<4>(x[3]); up.add<5>(x[2]); up.add<6>(x[1]); up.add<7>(x[0]);
  cost[0] = diagonal_cost(down); cost[4] = diagonal_cost(up);
  three_costs(x, cost[6], cost[7], cost[5]);
  // The rows and columns exchanged.
  for (int i = 0; i < 4; ++i) { t[2 * i] = low_pairs(x[i], x[i + 4]); t[2 * i + 1] = high_pairs(x[i], x[i + 4]); }
  for (int i = 0; i < 4; ++i) { x[2 * i] = low_pairs(t[i], t[i + 4]); x[2 * i + 1] = high_pairs(t[i], t[i + 4]); }
  for (int i = 0; i < 4; ++i) { t[2 * i] = low_pairs(x[i], x[i + 4]); t[2 * i + 1] = high_pairs(x[i], x[i + 4]); }
  three_costs(t, cost[2], cost[1], cost[3]);
  for (int d = 1; d < 8; ++d) if (cost[d] > cost[best]) best = d;
  const int variance = (cost[best] - cost[(best + 4) & 7]) >> 10, v = variance >> 6, k = v ? 31 - __builtin_clz(v) : 0;
  strength = variance ? ((4 + (k < 12 ? k : 12)) * strength + 8) >> 4 : 0;
  return best;
}

// Filters the cell of w (4 or 8) x h samples at `at` into `out`, both with rows of `stride` samples; only one row in `every`. secondary: the header's code.
static TINY_WASM_NOINLINE void filter_cell(const int16_t *at, int16_t *out, int stride, int primary, int secondary, int damping, int dir, int w = 8, int h = 8, int every = 1) {
  static const int8_t steps[8][2][2] = {{{-1, 1}, {-2, 2}}, {{0, 1}, {-1, 2}}, {{0, 1}, {0, 2}}, {{0, 1}, {1, 2}},   // down, right
                                        {{1, 1}, {2, 2}}, {{1, 0}, {2, 1}}, {{1, 0}, {2, 0}}, {{1, 0}, {2, -1}}};
  if (secondary == 3) secondary = 4;
  int step[6];   // the primary line, then both secondary ones
  for (int k = 0; k < 6; ++k) { const int8_t *const v = steps[(dir + (k < 2 ? 0 : k < 4 ? 2 : 6)) & 7][k & 1]; step[k] = v[0] * stride + v[1]; }
  const auto shift = [&](int limit) { const int reach = limit ? damping - (31 - __builtin_clz(limit)) : 0; return int16_t(reach < 0 ? 0 : reach); };
  const int16_t shifts[2] = {shift(primary), shift(secondary)};
  for (int r = 0; r < h; r += every, at += every * stride, out += stride) {
    const row x = load(at);
    row low = {}, high = {}, sum = {};
    for (int k = primary ? 0 : 2; k < (secondary ? 6 : 2); ++k) {
      const row limit = row{} + int16_t(k < 2 ? primary : secondary);
      row both = {};
#pragma clang loop unroll(full)
      for (int side = 0; side < 2; ++side) {
        const row d = load(side ? at - step[k] : at + step[k]) - x, s = d >> 15, m = (d ^ s) - s;
        low = smaller(low, d); high = larger(high, d);
        both += (smaller(m, larger(limit - (m >> shifts[k > 1]), row{})) ^ s) - s;
      }
      sum += both * int16_t(k > 1 ? 2 - (k & 1) : primary & 1 ? 3 : 4 - 2 * (k & 1));
    }
    const row v = x + smaller(larger((sum + int16_t(8) + (sum >> 15)) >> 4, low), high);
    if (w < 8) __builtin_memcpy(out, &v, 8); else __builtin_memcpy(out, &v, 16);
  }
}

// A cell with the two samples around it that the filter reads.
struct Cell {
  int16_t sample[12][16];
  void load_from(const uint8_t *at) {
    for (int y = 0; y < 12; ++y) for (int x = 0; x < 16; x += 8) { const row v = load(at + (y - 2) * FW + x - 2); __builtin_memcpy(sample[y] + x, &v, 16); }
  }
};
// By how much the filter raises the squared error of a cell of w x h samples, on every second row.
static TINY_WASM_SIZE int error_change(const Cell &cell, const uint8_t *source, int w, int h, int primary, int secondary, int damping, int dir) {
  int16_t out[4][16];
  wide total = {};
  filter_cell(cell.sample[2] + 2, out[0], 16, primary, secondary, damping, dir, w, h, 2);
  for (int y = 0; y < h; y += 2) {
    const row to = load(source + y * FW);
    row was = load(cell.sample[2 + y] + 2) - to, is = load(out[y / 2]) - to;
    if (w < 8) { was &= row{-1, -1, -1, -1}; is &= row{-1, -1, -1, -1}; }
    total += dot(is, is) - dot(was, was);
  }
  return sum4(total);
}
} // namespace filter_trial
