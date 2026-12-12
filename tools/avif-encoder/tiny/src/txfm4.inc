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
#define V4_ENTRY(name) static void v_##name(const v4i *input, v4i *output) { v_##name##_b(input, output, 12, 0); }
V4_ENTRY(idct4) V4_ENTRY(idct8) V4_ENTRY(idct16) V4_ENTRY(idct32) V4_ENTRY(iadst8) V4_ENTRY(iadst16)
#undef V4_ENTRY
