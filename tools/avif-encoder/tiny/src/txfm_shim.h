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
// cos(i*pi/128) * 4096: scalar for the scalar transforms, splatted for the 4-lane pass (txfm4.inc)
#define COSPI(X) \
  X(4096) X(4095) X(4091) X(4085) X(4076) X(4065) X(4052) X(4036) X(4017) X(3996) X(3973) X(3948) X(3920) X(3889) X(3857) X(3822) \
  X(3784) X(3745) X(3703) X(3659) X(3612) X(3564) X(3513) X(3461) X(3406) X(3349) X(3290) X(3229) X(3166) X(3102) X(3035) X(2967) \
  X(2896) X(2824) X(2751) X(2675) X(2598) X(2520) X(2440) X(2359) X(2276) X(2191) X(2106) X(2019) X(1931) X(1842) X(1751) X(1660) \
  X(1567) X(1474) X(1380) X(1285) X(1189) X(1092) X(995) X(897) X(799) X(700) X(601) X(501) X(401) X(301) X(201) X(101)
#define COSPI_S(v) v,
#define COSPI_V(v) {v, v, v, v},
static const int32_t cospi_tab[64] = {COSPI(COSPI_S)};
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
// 4-lane vectors for txfm4.inc (libaom's scalar code compiled with every int32_t a v4i)
typedef int32_t v4i __attribute__((vector_size(16)));
typedef int32_t v4iu __attribute__((vector_size(16), aligned(4)));
static const v4i cospi_v[64] = {COSPI(COSPI_V)};
typedef uint8_t v4b __attribute__((vector_size(4)));
// libaom half_btf (cos_bit 12) per lane, bit-exact: the products wrap in 32 bits like the scalar `w0 * in0`, the 64-bit sum is
// split into (p >> 12) and the low 12 bits so that everything stays in 32-bit lanes.
static inline v4i hb4(v4i w0, v4i a, v4i w1, v4i b, int bit) {
  (void)bit;
  v4i p0 = a * w0, p1 = b * w1;
  return (p0 >> 12) + (p1 >> 12) + ((((p0 & 0xfff) + (p1 & 0xfff)) + 2048) >> 12);
}
#endif
