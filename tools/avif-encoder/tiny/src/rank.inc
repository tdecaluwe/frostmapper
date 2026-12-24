// Ranking by transformed difference: the sum of the absolute 8x8 (4x4 where a side is 4) Hadamard coefficients of the
// residual, on the scale of a sum of absolute differences. It sees what a transform will compact, which plain differences do
// not: the two best by it leave less to be won than the three best by the plain sum.
#ifndef RANK_BITS
#define RANK_BITS 3   // halves: the rate of the mode against this sum
#endif
static constexpr int RANK_WORK = 90;   // Q12 work units per pixel
typedef short hadamard_row __attribute__((vector_size(16)));
static inline void hadamard_turn(hadamard_row *v) {   // eight rows become columns
  const auto low = [](hadamard_row a, hadamard_row b) { return __builtin_shufflevector(a, b, 0, 8, 1, 9, 2, 10, 3, 11); };
  const auto high = [](hadamard_row a, hadamard_row b) { return __builtin_shufflevector(a, b, 4, 12, 5, 13, 6, 14, 7, 15); };
  for (int pass = 0; pass < 3; ++pass) {
    // Rows four apart, interleaved: three times this is the turn.
    hadamard_row t[8];
    for (int i = 0; i < 4; ++i) { const hadamard_row a = v[i], b = v[i + 4]; t[2 * i] = low(a, b); t[2 * i + 1] = high(a, b); }
    for (int i = 0; i < 8; ++i) v[i] = t[i];
  }
}
static TINY_WASM_NOINLINE int transformed_difference(int p, int x, int y, int w, int h, const uint8_t *pred) {   // pred: rows of w
  typedef uint8_t bytes __attribute__((vector_size(8)));
  typedef uint16_t sums __attribute__((vector_size(16)));
  typedef uint32_t words __attribute__((vector_size(16)));
  tp_work += uint64_t(RANK_WORK) * (w * h);
  const uint8_t *src = &E.src[p][y][x];
  int total = 0;
  if (w < 8 || h < 8) for (int by = 0; by < h; by += 4) for (int bx = 0; bx < w; bx += 4) {
    int d[16];
    for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c) d[4 * r + c] = src[(by + r) * FW + bx + c] - pred[(by + r) * w + bx + c];
    v4i v[4];
    for (int r = 0; r < 4; ++r) memcpy(&v[r], d + 4 * r, 16);
    for (int pass = 0; pass < 2; ++pass) {
      const v4i a = v[0] + v[1], b = v[0] - v[1], c = v[2] + v[3], e = v[2] - v[3], p = a + c, q = b + e, r = a - c, s = b - e;
      const v4i i = __builtin_shufflevector(p, q, 0, 4, 1, 5), j = __builtin_shufflevector(p, q, 2, 6, 3, 7), k = __builtin_shufflevector(r, s, 0, 4, 1, 5), l = __builtin_shufflevector(r, s, 2, 6, 3, 7);
      v[0] = __builtin_shufflevector(i, k, 0, 1, 4, 5); v[1] = __builtin_shufflevector(i, k, 2, 3, 6, 7); v[2] = __builtin_shufflevector(j, l, 0, 1, 4, 5); v[3] = __builtin_shufflevector(j, l, 2, 3, 6, 7);
    }
    v4i sum = {};
    for (int r = 0; r < 4; ++r) sum += v[r] < 0 ? -v[r] : v[r];
    total += 2 * (sum[0] + sum[1] + sum[2] + sum[3]);
  } else for (int by = 0; by < h; by += 8) for (int bx = 0; bx < w; bx += 8) {
    hadamard_row v[8];
    for (int r = 0; r < 8; ++r) {
      bytes a, b; memcpy(&a, src + (by + r) * FW + bx, 8); memcpy(&b, pred + (by + r) * w + bx, 8);
      v[r] = __builtin_convertvector(a, hadamard_row) - __builtin_convertvector(b, hadamard_row);
    }
    // Two times three butterflies: at most 64 x 255, inside 16 bits.
    for (int axis = 0; axis < 2; ++axis) {
      for (int i = 0; i < 8; i += 2) { const hadamard_row a = v[i], b = v[i + 1]; v[i] = a + b; v[i + 1] = a - b; }
      for (int i = 0; i < 8; i += i % 4 == 1 ? 3 : 1) { const hadamard_row a = v[i], b = v[i + 2]; v[i] = a + b; v[i + 2] = a - b; }
      for (int i = 0; i < 4; ++i) { const hadamard_row a = v[i], b = v[i + 4]; v[i] = a + b; v[i + 4] = a - b; }
      if (!axis) hadamard_turn(v);
    }
    words sum = {};
    for (int i = 0; i < 8; i += 2) {
      const sums s = (sums)(v[i] < 0 ? -v[i] : v[i]) + (sums)(v[i + 1] < 0 ? -v[i + 1] : v[i + 1]);
      sum += ((words)s & 0xffff) + ((words)s >> 16);
    }
    total += sum[0] + sum[1] + sum[2] + sum[3];
  }
  return total >> 3;
}
// The rate of a mode on that scale, from its cost in units of the squared error.
static float rank_rate(float cost) {
  static float of, scale;   // lambda changes once per frame
  if (of != E.lambda) { of = E.lambda; scale = of > 0 ? RANK_BITS * .5f / fsqrt(of) : 0; }
  return cost * scale;
}
