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
V4_ENTRY(idct4) V4_ENTRY(idct8) V4_ENTRY(idct16) V4_ENTRY(idct32)
#ifdef TINY_THREE_PRICE
// The 8 and 16-point ADST of txfm1d.inc as one loop: rotations of neighbours, by odd multiples of ever larger angles, take
// turns with sums over ever shorter distances. The results come out by the bits of their place's Gray code, reversed.
static int cos_idx(int i);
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
V4_ENTRY(iadst8) V4_ENTRY(iadst16)
#endif
#undef V4_ENTRY
#undef TINY_WASM_SPLIT
