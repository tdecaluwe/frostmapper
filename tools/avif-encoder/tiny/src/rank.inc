// Ranking by transformed difference: the sum of the absolute 8x8 (4x4 where a side is 4) Hadamard coefficients of the
// residual, on the scale of a sum of absolute differences. It sees what a transform will compact, which plain differences do
// not: the two best by it leave less to be won than the three best by the plain sum.
#ifndef RANK_BITS
#define RANK_BITS 3   // halves: the rate of the mode against this sum
#endif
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
typedef uint32_t rank_words __attribute__((vector_size(16)));
static inline hadamard_row larger_size(hadamard_row a, hadamard_row b) {   // half of |a + b| + |a - b|, the last butterfly
  a = a < 0 ? -a : a; b = b < 0 ? -b : b;
  return a > b ? a : b;
}
// Work in 1/4096 units, counted in instructions: per pixel and per call.
static constexpr int RANK_PIXEL = 85, RANK_SMALL_PIXEL = 160, RANK_CALL = 2560;
static TINY_WASM_NOINLINE int transformed_difference(int p, int x, int y, int w, int h, const uint8_t *pred) {   // pred: rows of w
  typedef uint8_t bytes __attribute__((vector_size(8)));
  typedef uint8_t pixels __attribute__((vector_size(16)));
  const bool small = w < 8 || h < 8;
  tp_work += uint64_t(small ? RANK_SMALL_PIXEL : RANK_PIXEL) * (w * h) + RANK_CALL;
  const uint8_t *src = &E.src[p][y][x];
  rank_words total = {};
  const auto add = [&](hadamard_row v) { total += ((rank_words)v & 0xffff) + ((rank_words)v >> 16); };
  if (small) {
    for (int by = 0; by < h; by += 4) for (int bx = 0; bx < w; bx += 4) {
      const auto rows = [&](int r) {
        const uint8_t *s = src + (by + r) * FW + bx, *q = pred + (by + r) * w + bx;
        uint32_t a[2], b[2];
        memcpy(a, s, 4); memcpy(a + 1, s + FW, 4); memcpy(b, q, 4); memcpy(b + 1, q + w, 4);
        bytes c, d; memcpy(&c, a, 8); memcpy(&d, b, 8);
        return __builtin_convertvector(c, hadamard_row) - __builtin_convertvector(d, hadamard_row);
      };
      const hadamard_row a = rows(0), b = rows(2), s = a + b, d = a - b;
      const hadamard_row low = __builtin_shufflevector(s, d, 0, 1, 2, 3, 8, 9, 10, 11), high = __builtin_shufflevector(s, d, 4, 5, 6, 7, 12, 13, 14, 15);
      const hadamard_row e = low + high, f = low - high;
      const hadamard_row even = __builtin_shufflevector(e, f, 0, 2, 4, 6, 8, 10, 12, 14), odd = __builtin_shufflevector(e, f, 1, 3, 5, 7, 9, 11, 13, 15);
      const hadamard_row g = even + odd, k = even - odd;
      add(larger_size(__builtin_shufflevector(g, k, 0, 2, 4, 6, 8, 10, 12, 14), __builtin_shufflevector(g, k, 1, 3, 5, 7, 9, 11, 13, 15)));
    }
    return (total[0] + total[1] + total[2] + total[3]) >> 1;
  }
  for (int by = 0; by < h; by += 8) for (int bx = 0; bx < w; bx += 8) {
    hadamard_row v[8];
    for (int r = 0; r < 8; ++r) {
      bytes a, b; memcpy(&a, src + (by + r) * FW + bx, 8); memcpy(&b, pred + (by + r) * w + bx, 8);
      v[r] = __builtin_convertvector(a, hadamard_row) - __builtin_convertvector(b, hadamard_row);
    }
    // Five butterflies keep 32 x 255 inside 16 bits; the sixth is the larger size, and four of those fit without a sign.
    for (int axis = 0; axis < 2; ++axis) {
      for (int i = 0; i < 8; i += 2) { const hadamard_row a = v[i], b = v[i + 1]; v[i] = a + b; v[i + 1] = a - b; }
      for (int i = 0; i < 8; i += i % 4 == 1 ? 3 : 1) { const hadamard_row a = v[i], b = v[i + 2]; v[i] = a + b; v[i + 2] = a - b; }
      if (axis) break;
      for (int i = 0; i < 4; ++i) { const hadamard_row a = v[i], b = v[i + 4]; v[i] = a + b; v[i + 4] = a - b; }
      hadamard_turn(v);
    }
    add(larger_size(v[0], v[4]) + larger_size(v[1], v[5]) + larger_size(v[2], v[6]) + larger_size(v[3], v[7]));
  }
  return (total[0] + total[1] + total[2] + total[3]) >> 2;
}
// The rate of a mode on that scale, from its cost in units of the squared error.
static TINY_TP_APART float rank_rate(float cost) {
  static float of, scale;   // lambda changes once per frame
  if (of != E.lambda) { of = E.lambda; scale = of > 0 ? RANK_BITS * .5f / fsqrt(of) : 0; }
  return cost * scale;
}
