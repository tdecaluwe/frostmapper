// 4-lane inverse DCT / ADST: txfm1d.inc compiled a second time with every int32_t a v4i (lane i of every v4i is an
// independent signal). half_btf becomes hb4, which is bit-exact per lane; the 4-point ADST, the identity transforms and
// the 64-point DCT are left out (TINY_TXFM_V4 guards in txfm1d.inc).
#define TINY_TXFM_V4
#define int32_t v4i
#define cospi_tab cospi_v
#define half_btf hb4
#undef av1_idct4
#undef av1_idct8
#undef av1_idct16
#undef av1_idct32
#undef av1_iadst8
#undef av1_iadst16
#define av1_idct4 v_idct4_b
#define av1_idct8 v_idct8_b
#define av1_idct16 v_idct16_b
#define av1_idct32 v_idct32_b
#define av1_iadst8 v_iadst8_b
#define av1_iadst16 v_iadst16_b
// declared first so that the definitions in txfm1d.inc are static and always inlined into the v_* entry points
#define V4_DECL(name) static inline __attribute__((always_inline)) void v_##name##_b(const v4i *, v4i *, int8_t, const int8_t *);
V4_DECL(idct4) V4_DECL(idct8) V4_DECL(idct16) V4_DECL(idct32) V4_DECL(iadst8) V4_DECL(iadst16)
#undef V4_DECL
#ifdef TINY_THREE_PRICE
static void v_idct8(const v4i *, v4i *);
static void v_idct16(const v4i *, v4i *);
#endif
#include "txfm1d.inc"
#undef TINY_TXFM_V4
#undef int32_t
#undef cospi_tab
#undef half_btf
#undef av1_idct4
#undef av1_idct8
#undef av1_idct16
#undef av1_idct32
#undef av1_iadst8
#undef av1_iadst16
#define av1_idct4 t_idct4
#define av1_idct8 t_idct8
#define av1_idct16 t_idct16
#define av1_idct32 t_idct32
#define av1_iadst8 t_iadst8
#define av1_iadst16 t_iadst16
#ifdef TINY_THREE_PRICE
#define TINY_WASM_SPLIT TINY_WASM_NOINLINE   // the larger transforms call the smaller ones
#else
#define TINY_WASM_SPLIT
#endif
#define V4_ENTRY(name) static TINY_WASM_SPLIT void v_##name(const v4i *input, v4i *output) { v_##name##_b(input, output, 12, 0); }
V4_ENTRY(idct4) V4_ENTRY(idct8)
#ifdef TINY_THREE_PRICE
V4_ENTRY(idct16)
static int cos_idx(int i);
// The 32 and 64-point inverse DCT in one body: the even inputs go through the one of half the size, the odd ones through the
// butterflies of the AV1 specification (7.13.2.3), whose places and angles follow one rule for every size. The rotations
// are written down on the first call.
struct Rotation { v4i cos, sin; uint8_t a, b, less, more; };
static Rotation rotations[2][56];
static TINY_WASM_SIZE TINY_WASM_NOINLINE void list_rotations(Rotation *to, int n) {
  const int h = n / 2, unit = 64 / n, bits = __builtin_ctz(n);
  const auto reverse = [](int bits, int v) { int r = 0; while (bits-- > 0) { r = r << 1 | (v & 1); v >>= 1; } return r; };
  const auto add = [&](int a, int b, int angle, bool swap) {
    const int c = cos_idx(angle), s = cos_idx(angle - 64);
    *to++ = {{c, c, c, c}, {s, s, s, s}, uint8_t(a), uint8_t(b), uint8_t(swap ? b : a), uint8_t(swap ? a : b)};
  };
  for (int i = 0; i < h / 2; ++i) add(i, h - 1 - i, 64 - unit * (1 + 4 * reverse(bits - 2, i)), false);
  for (int w = 1, s = 4; 4 * w < h; w *= 2, ++s) for (int i = 0; 8 * w * i < h; ++i) for (int j = 0; j < 2 * w; ++j)
    add(h - 1 - w - 4 * w * i - j, w + 4 * w * i + j, 64 - 4 * w * unit * (1 + 4 * reverse(bits - s, i)) + (j >= w) * 64, true);
  for (int i = 0; i < h / 4; ++i) add(h - 1 - h / 4 - i, h / 4 + i, 32, true);
}
static TINY_WASM_NOINLINE void v_idct_large(const v4i *in, v4i *out, int n) {
  const int h = n / 2;
  v4i even[32], half[32], odd[32];
  const Rotation *turn = rotations[n == 64];
  if (!turn->less && !turn->more) list_rotations(rotations[n == 64], n);
  for (int i = 0, k = 0; i < h; ++i) {   // k: i with its bits reversed
    even[i] = in[2 * i]; odd[i] = in[2 * k + 1];
    for (int bit = h; k ^= bit >>= 1, bit && !(k & bit);) {}
  }
  if (n == 64) v_idct_large(even, half, 32); else v_idct16(even, half);
  const auto rotate = [&](int count) {
    for (; count; --count, ++turn) {
      const v4i x = odd[turn->a], y = odd[turn->b];
      odd[turn->less] = hb4(turn->cos, x, -turn->sin, y, 12); odd[turn->more] = hb4(turn->sin, x, turn->cos, y, 12);
    }
  };
  rotate(h / 2);
  for (int w = 1; w < h / 2; w *= 2) {   // sums within blocks of 2 w, then rotations across two of them
    for (int i = 0; i < h; i += 4 * w) for (int j = 0; j < w; ++j) {
      v4i *const p = odd + i + j, *const q = odd + i + 2 * w - 1 - j;
      const v4i a = *p, b = *q, c = p[2 * w], d = q[2 * w];
      *p = a + b; *q = a - b; p[2 * w] = d - c; q[2 * w] = c + d;
    }
    rotate(h / 4);
  }
  for (int i = 0; i < h; ++i) { out[i] = half[i] + odd[h - 1 - i]; out[n - 1 - i] = half[i] - odd[h - 1 - i]; }
}
static void v_idct32(const v4i *in, v4i *out) { v_idct_large(in, out, 32); }
// The 8 and 16-point ADST of txfm1d.inc as one loop: rotations of neighbours, by odd multiples of ever larger angles, take
// turns with sums over ever shorter distances. The results come out by the bits of their place's Gray code, reversed.
static TINY_WASM_SIZE TINY_WASM_NOINLINE void v_iadst(const v4i *in, v4i *out, int n) {
  v4i x[16];
  const auto rotate = [&](v4i *at, int count, int step) {
    for (int k = 0; k < count; k += 2) {
      const int angle = (2 * k + 1) * step, c = cos_idx(angle), s = cos_idx(64 - angle);
      const v4i vc = {c, c, c, c}, vs = {s, s, s, s}, a = at[k], b = at[k + 1];
      at[k] = hb4(vc, a, vs, b, 12); at[k + 1] = hb4(vs, a, -vc, b, 12);
    }
  };
  for (int i = 0; i < n; i += 2) { x[i] = in[n - 1 - i]; x[i + 1] = in[i]; }
  rotate(x, n, 32 / n);
  for (int half = n / 2; half > 1; half /= 2) for (int from = 0; from < n; from += 2 * half) {
    for (int i = from; i < from + half; ++i) { const v4i a = x[i], b = x[i + half]; x[i] = a + b; x[i + half] = a - b; }
    rotate(x + from + half, half, 64 / half);
  }
  for (int i = 0; i < n; ++i) {
    int at = 0;
    for (int bit = 1, gray = i ^ i >> 1; bit < n; bit *= 2, gray >>= 1) at = 2 * at | (gray & 1);
    out[i] = i & 1 ? -x[at] : x[at];
  }
}
static void v_iadst8(const v4i *in, v4i *out) { v_iadst(in, out, 8); }
static void v_iadst16(const v4i *in, v4i *out) { v_iadst(in, out, 16); }
#else
V4_ENTRY(idct16) V4_ENTRY(idct32)
V4_ENTRY(iadst8) V4_ENTRY(iadst16)
#endif
#undef V4_ENTRY
#undef TINY_WASM_SPLIT
