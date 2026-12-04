// Minimal shims so libaom's 1-D inverse transforms (txfm1d.inc) compile stand-alone.
// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_TXFM_SHIM_H
#define TINY_TXFM_SHIM_H
#include <stdint.h>
#define av1_idct4 t_idct4
#define av1_idct8 t_idct8
#define av1_idct16 t_idct16
#define av1_idct32 t_idct32
#define av1_idct64 t_idct64
#define av1_iadst4 t_iadst4
#define av1_iadst8 t_iadst8
#define av1_iadst16 t_iadst16
#define av1_iidentity4_c t_iidentity4
#define av1_iidentity8_c t_iidentity8
#define av1_iidentity16_c t_iidentity16
#define av1_iidentity32_c t_iidentity32
static const int32_t cospi_tab[64] = {
4096,4095,4091,4085,4076,4065,4052,4036,4017,3996,3973,3948,3920,3889,3857,3822,
3784,3745,3703,3659,3612,3564,3513,3461,3406,3349,3290,3229,3166,3102,3035,2967,
2896,2824,2751,2675,2598,2520,2440,2359,2276,2191,2106,2019,1931,1842,1751,1660,
1567,1474,1380,1285,1189,1092,995,897,799,700,601,501,401,301,201,101};
static const int32_t sinpi_tab[5] = {0, 1321, 2482, 3344, 3803};
#define NewSqrt2Bits 12
#define NewSqrt2 5793
#define assert(x) ((void)0)
#define clamp_value(x, r) (x)
#define av1_range_check_buf(...) ((void)0)
#define range_check_value64(x, r) (x)
static inline int32_t half_btf(int32_t w0, int32_t in0, int32_t w1, int32_t in1, int bit) {
  int64_t r = (int64_t)(w0 * in0) + (int64_t)(w1 * in1);
  return (int32_t)((r + (1LL << (bit - 1))) >> bit);
}
static inline int32_t round_shift(int64_t v, int bit) { return (int32_t)((v + (1LL << (bit - 1))) >> bit); }
// 4-lane vectors for txfm4.inc
typedef int32_t v4i __attribute__((vector_size(16)));
typedef int32_t v4iu __attribute__((vector_size(16), aligned(4)));
typedef uint8_t v4b __attribute__((vector_size(4)));
// libaom half_btf (cos_bit 12) per lane, bit-exact: the products wrap in 32 bits like the scalar `w0 * in0`, the 64-bit sum is
// split into (p >> 12) and the low 12 bits so that everything stays in 32-bit lanes.
static inline v4i hb4(int32_t w0, v4i a, int32_t w1, v4i b, int bit) {
  (void)bit;
  v4i p0 = a * w0, p1 = b * w1;
  return (p0 >> 12) + (p1 >> 12) + ((((p0 & 0xfff) + (p1 & 0xfff)) + 2048) >> 12);
}
#endif
