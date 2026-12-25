// Tiny single-purpose AV1 intra-frame encoder (still pictures, 8-bit, 4:4:4 / monochrome).
// SPDX-License-Identifier: BSD-2-Clause
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#if defined(TINY_TRACE) || defined(TINY_DEV) || defined(TP_SPLIT_LOG) || defined(TP_TRIAL_LOG)
#include <stdio.h>
#endif
#include "av1.h"
#include "source.hpp"
#include "output_space.hpp"
#include "wasm_codegen.h"
#include "settings.h"
#if defined(TINY_DEV) && !defined(TINY_STATS)
#define TINY_STATS                         // dev builds carry the decision stats and per-tool switches
#endif
#include "speed_policy.hpp"
#include "block_work.hpp"
#define TINY_CPP_FEEDBACK
#include "luma_trial_quota.hpp"
#include "work_feedback.hpp"
#ifdef TINY_THREE_PRICE
#include "three_price.hpp"
#include "local_content.hpp"
#endif
// Count calls, samples and coding operations in the hot kernels. The stats build
// exposes the complete set. The C++ encoder keeps the counters it needs for
// deterministic search budgeting without consulting a clock.
//   frames: frames coded; leaf / leaf_px: eval_leaf calls and n*n; ll_px: lossless leaves (eval_ll) n*n;
//   pred / pred_px / pred_dir_px: predict_e calls, n*n, n*n of directional modes; edge_px: dir_edge filter / upsample samples;
//   cp / cp_px: code_plane calls and n*n; tx_px: quantise n*n per transform type tried; fdct_lee: Lee DCT n*n*log2(n);
//   fmm_ops: matrix forward transforms (ADST / small DCT) n^3, identity n^2; rdoq_coef: rdoq scan positions;
//   itx_px: inverse transforms n*n; cfl_px: cfl_pred n*n; sad_px: SAD / SSE kernels n*n; pal_prep_px: pal_prep n*n;
//   pal_build_ops: k-means distinct values x colours x passes; pal_fill_px: pal_map_fill n*n; pal_map_px: pal_map_code n*n;
//   palette_smooth: smooth_palette_map entries looked at and tried; palette_rank_px: maps priced to rank palette sizes n*n;
//   txb_cost: code_txb_cost calls; txb_coef: scan positions of code_txb_cost + code_txb_wr; rc_sym: range-coder symbols;
//   br: br_cost calls.
#ifdef TINY_STATS
#define WK_FIELDS X(frames) X(leaf) X(leaf_px) X(ll_px) X(pred) X(pred_px) X(pred_dir_px) X(edge_px) X(cp) X(cp_px) X(tx_px) \
  X(fdct_lee) X(fmm_ops) X(rdoq_coef) X(itx_px) X(cfl_px) X(sad_px) X(pal_prep_px) X(pal_build_ops) X(pal_fill_px) X(palette_smooth) \
  X(palette_rank_px) X(pal_map_px) \
  X(txb_cost) X(txb_coef) X(rc_sym) X(br) X(cp4)
#define X(n) WK_##n,
enum { WK_FIELDS WK_N };
#undef X
static uint64_t tiny_wk[WK_N];
#define COUNT_WORK(f, v) (tiny_wk[WK_##f] += (uint64_t)(v))
#else
#define COUNT_WORK(f, v) ((void)0)
#endif
#if defined(TINY_STATS) && !defined(TINY_THREE_PRICE)
#define WK(f, v) COUNT_WORK(f, v)
#define TP_WK(f, v) ((void)0)
#elif defined(TINY_CPP_FEEDBACK)   // three-price: the search needs its own counters in a stats build too
enum class WorkCounter { Off, Samples, Coding, LeafSetup, Transform, TinyTransform };
static constexpr WorkCounter wk_leaf = WorkCounter::LeafSetup;
static constexpr WorkCounter wk_cp = WorkCounter::Transform;
static constexpr WorkCounter wk_cp4 = WorkCounter::TinyTransform;
#define WK_SAMPLE_FIELDS X(pred_px) X(edge_px) X(tx_px) X(fdct_lee) X(fmm_ops) \
  X(itx_px) X(cfl_px) X(sad_px) X(pal_prep_px) X(pal_build_ops) X(pal_fill_px) X(palette_smooth) X(palette_rank_px)
#define WK_CODING_FIELDS X(rdoq_coef) X(pal_map_px) X(txb_coef) X(rc_sym) X(br)
#define WK_IGNORED_FIELDS X(frames) X(leaf_px) X(ll_px) X(pred) X(pred_dir_px) X(cp_px) X(txb_cost)
#define X(f) static constexpr WorkCounter wk_##f = WorkCounter::Samples;
WK_SAMPLE_FIELDS
#undef X
#define X(f) static constexpr WorkCounter wk_##f = WorkCounter::Coding;
WK_CODING_FIELDS
#undef X
#define X(f) static constexpr WorkCounter wk_##f = WorkCounter::Off;
WK_IGNORED_FIELDS
#undef X
static uint64_t sample_work, coding_work;
static uint32_t prefix_rdoq_work;
static uint32_t transform_calls, tiny_transform_calls;
#define WK_ALL_FIELDS X(frames) X(leaf) X(leaf_px) X(ll_px) X(pred) X(pred_px) X(pred_dir_px) X(edge_px) X(cp) X(cp_px) \
  X(tx_px) X(fdct_lee) X(fmm_ops) X(rdoq_coef) X(itx_px) X(cfl_px) X(sad_px) X(pal_prep_px) X(pal_build_ops) X(pal_fill_px) \
  X(palette_smooth) X(palette_rank_px) \
  X(pal_map_px) X(txb_cost) X(txb_coef) X(rc_sym) X(br) X(cp4)
#ifdef TINY_THREE_PRICE
// Three-price work: one weighted sum of every kernel counter, in integers (Q12: 4096 per work unit), so it
// is exactly the same on every machine and in every build. The weights (three_price_work.inc) are fitted
// offline by bench/three_price/fit_work.py: least squares of reference CPU time on the counters; the
// encoder itself never reads a clock. A zero weight folds away.
#include "three_price_work.inc"
static uint64_t tp_work;
#define TP_WK(f, v) (wkw_##f != 0 ? (void)(tp_work += uint64_t(wkw_##f) * (uint64_t)(v)) : (void)0)
// A lossless frame's 4x4 candidates, Q12: a transform with its estimate, and an exact price. Fitted with the weights
// above held at their ratios, which count that frame's other work about twice: lossless_work_scale brings it back.
static constexpr uint32_t wkw_ll_test = 21050, wkw_ll_price = 33960;
static constexpr double lossless_work_scale = 0.513;
#else
#define TP_WK(f, v) ((void)0)
#endif
#ifdef TINY_WK_PROFILE
#define X(n) WKP_##n,
enum { WK_ALL_FIELDS WKP_N };
#undef X
static uint64_t tiny_wk_prof[WKP_N];
#define WKP(f, v) ((void)(tiny_wk_prof[WKP_##f] += (uint64_t)(v)))
#else
#define WKP(f, v) ((void)0)
#endif
#define WK(f, v) ((void)(wk_##f == WorkCounter::Samples ? sample_work += (uint64_t)(v) : \
                         wk_##f == WorkCounter::Coding ? coding_work += (uint64_t)(v) : \
                         wk_##f == WorkCounter::LeafSetup ? sample_work += 768 * (uint64_t)(v) : \
                         wk_##f == WorkCounter::Transform ? transform_calls += (uint32_t)(v) : \
                         wk_##f == WorkCounter::TinyTransform ? tiny_transform_calls += (uint32_t)(v) : 0), \
                  TP_WK(f, v), WKP(f, v), COUNT_WORK(f, v))
#else
#define WK(f, v) ((void)0)
#endif
#include "ctx.h"
#include "defaults.h"
#include "txfm_shim.h"
#include "txfm1d.inc"
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

// ---------------------------------------------------------------- bit writer / range coder
typedef struct { uint8_t buf[160]; size_t n; } bytes_t;   // a header
static void bput(bytes_t *b, int v) { b->buf[b->n++] = (uint8_t)v; }

typedef struct { bytes_t b; int acc, nacc; } bitw_t;
static TINY_WASM_SIZE TINY_WASM_NOINLINE void bits(bitw_t *w, unsigned v, int n) {
  for (int i = n - 1; i >= 0; i--) {
    w->acc = w->acc << 1 | (v >> i & 1);
    if (++w->nacc == 8) { bput(&w->b, w->acc); w->acc = w->nacc = 0; }
  }
}
static void bits_align(bitw_t *w) { while (w->nacc) bits(w, 0, 1); }
static void bits_trailing(bitw_t *w) { bits(w, 1, 1); bits_align(w); }

struct rc_t : ByteStream {
  uint32_t low, rng;
  int cnt;
#ifdef TINY_THREE_PRICE
  bool noted;   // its symbols may have to be coded again (restore.inc)
#endif
};
static void rc_init(rc_t *r) { memset(r, 0, sizeof *r); r->first = r->last = NO_CHUNK; r->rng = 0x8000; r->cnt = -9; }
static void rc_out(rc_t *r, unsigned v) {   // nine bits: the ninth is a carry into the bytes before
  if (r->at == r->end && !stream_grow(*r)) { ++r->n; return; }
  if (v >> 8) stream_carry(*r);
  *r->at++ = (uint8_t)v;
  ++r->n;
}
static void rc_norm(rc_t *r, uint32_t low, unsigned rng) {
  int c = r->cnt;
  int d = 16 - (32 - __builtin_clz(rng));
  int s = c + d;
  if (s >= 0) {
    c += 16;
    uint32_t m = ((uint32_t)1 << c) - 1;
    if (s >= 8) { rc_out(r, low >> c); low &= m; c -= 8; m >>= 8; }
    rc_out(r, low >> c);
    s = c + d - 24;
    low &= m;
  }
  r->low = low << d; r->rng = rng << d; r->cnt = s;
}
#ifdef TINY_THREE_PRICE
static const cdf_t even_cdf[2] = {16384, 0};
static void rc_note(int s, const cdf_t *icdf, int nsyms);   // restore.inc
#endif
// Encode symbol s of an nsyms-ary alphabet; icdf = libaom-style inverse CDF (32768 - cdf).
static void rc_sym(rc_t *r, int s, const cdf_t *icdf, int nsyms) {
  WK(rc_sym, 1);
  uint32_t l = r->low, rng = r->rng;
  unsigned fl = s > 0 ? icdf[s - 1] : 32768, fh = icdf[s];
  int N = nsyms - 1;
  if (fl < 32768) {
    uint32_t u = ((rng >> 8) * (fl >> 6) >> 1) + 4 * (N - (s - 1));
    uint32_t v = ((rng >> 8) * (fh >> 6) >> 1) + 4 * (N - s);
    l += rng - u; rng = u - v;
  } else {
    rng -= ((rng >> 8) * (fh >> 6) >> 1) + 4 * (N - s);
  }
  rc_norm(r, l, rng);
#ifdef TINY_THREE_PRICE
  if (r->noted) rc_note(s, icdf, nsyms);
#endif
}
#ifdef TINY_THREE_PRICE
TINY_WASM_NOINLINE
#endif
static void rc_literal_bit(rc_t *r, int bit) {  // equiprobable bit
  WK(rc_sym, 1);
  const uint32_t upper = ((r->rng >> 8) << 7) + 4;
  const uint32_t lower = r->rng - upper;
  rc_norm(r, r->low + (bit ? lower : 0), bit ? upper : lower);
#ifdef TINY_THREE_PRICE
  if (r->noted) rc_note(bit, even_cdf, 2);
#endif
}
static TINY_WASM_SIZE void rc_finish(rc_t *r) {
  uint32_t m = 0x3FFF, l = r->low;
  uint32_t e = ((l + m) & ~m) | (m + 1);
  int c = r->cnt, s = c + 10;
  if (s > 0) {
    uint32_t n = ((uint32_t)1 << (c + 16)) - 1;
    do { rc_out(r, e >> (c + 16)); e &= n; s -= 8; c -= 8; n >>= 8; } while (s > 0);
  }
}

static void adapt(cdf_t *cdf, int val, int nsyms) {
  int count = cdf[nsyms], rate = 4 + (count >> 4) + (nsyms > 3);
#if defined(TINY_THREE_PRICE) && defined(__wasm_simd128__)
  v128_t place = wasm_i16x8_const(0, 1, 2, 3, 4, 5, 6, 7);
  for (int i = 0; i < nsyms - 1; i += 8) {   // what lies behind the last place is written back as it was
    const v128_t old = wasm_v128_load(cdf + i), below = wasm_i16x8_lt(place, wasm_i16x8_splat(val));
    const v128_t up = wasm_i16x8_add(old, wasm_u16x8_shr(wasm_i16x8_sub(wasm_i16x8_splat(-32768), old), rate));
    const v128_t next = wasm_v128_bitselect(up, wasm_i16x8_sub(old, wasm_u16x8_shr(old, rate)), below);
    wasm_v128_store(cdf + i, wasm_v128_bitselect(next, old, wasm_i16x8_lt(place, wasm_i16x8_splat(nsyms - 1))));
    place = wasm_i16x8_add(place, wasm_i16x8_splat(8));
  }
#else
  for (int i = 0; i < nsyms - 1; i++) {
    if (i < val) cdf[i] += (32768 - cdf[i]) >> rate; else cdf[i] -= cdf[i] >> rate;
  }
#endif
  cdf[nsyms] += count < 32;
}
// Symbol with CDF adaptation.
static void put(rc_t *r, cdf_t *cdf, int val, int nsyms) { rc_sym(r, val, cdf, nsyms); adapt(cdf, val, nsyms); }

// ---------------------------------------------------------------- frame
static TINY_WASM_SIZE TINY_WASM_NOINLINE void obu_header(bytes_t *out, int type, size_t size) {
  bput(out, type << 3 | 2);
  do { int b = size & 0x7f; size >>= 7; bput(out, b | (size ? 0x80 : 0)); } while (size);
}

static TINY_WASM_SIZE void obu(bytes_t *out, int type, const uint8_t *p, size_t n) {
  obu_header(out, type, n);
  for (size_t i = 0; i < n; i++) bput(out, p[i]);
}

// enable_intra_edge_filter: 0 off, 1 on, 2 auto = on for photographic colour tiles (> g_iefc distinct colours; it costs
// bytes on line-art maps, whose sharp edges the smoothing blurs). g_ief_on is the per-stream decision (sequence header
// bit + the matching edge filter / upsampling in prediction).
static int g_ief_on, g_fion, g_llsm;
#ifdef TINY_WIDE_LOSSLESS
static bool explicit_lossless_search;

void tiny_enable_lossless_search(int enabled) { explicit_lossless_search = enabled != 0; }
#endif
#ifdef TINY_WIDE_LOSSLESS
static int g_sample_depth = 8;
typedef uint16_t pal_sample_t;
#else
enum { g_sample_depth = 8 };
typedef uint8_t pal_sample_t;
#endif
// filter intra in lossless (alpha) frames, on smooth non-flat 4x4 blocks below step g_fis, in frames where those are >= g_fif per mille of the blocks; on in this frame
// The lowest level whose picture size limits hold the frame (seq_level_idx; 31: beyond all levels).
TINY_WASM_SIZE int tiny_level(int w, int h) {
  static const struct { int index, pixels, width, height; } levels[] = {
    {0, 147456, 2048, 1152}, {1, 278784, 2816, 1584}, {4, 665856, 4352, 2448}, {5, 1065024, 5504, 3096},
    {8, 2359296, 6144, 3456}, {12, 8912896, 8192, 4352}, {16, 35651584, 16384, 8704}};
  for (const auto &level : levels)
    if (int64_t(w) * h <= level.pixels && w <= level.width && h <= level.height) return level.index;
  return 31;
}
static int bit_count(unsigned v) { return v ? 32 - __builtin_clz(v) : 1; }   // at least one
static inline int sb_columns(void);
static inline int sb_rows(void);

#ifdef TINY_THREE_PRICE
static bool restored;   // some unit is filtered (restore.inc)
#endif
static TINY_WASM_SIZE void seq_header(bytes_t *out, int w, int h, int mono, int identity) {
  bitw_t b = {0};
#ifdef TINY_THREE_PRICE
  const int halved = mono ? 0 : tiny_subsampled();          // chroma's sides: 4:4:4 0, 4:2:2 1, 4:2:0 2
#else
  constexpr int halved = 0;
#endif
  bits(&b, mono || halved == 2 ? 0 : 1 + halved, 3); bits(&b, 1, 1); bits(&b, 1, 1); bits(&b, tiny_level(w, h), 5);   // profile, still, reduced, level
  const int w_bits = bit_count(w - 1), h_bits = bit_count(h - 1);
  bits(&b, w_bits - 1, 4); bits(&b, h_bits - 1, 4); bits(&b, w - 1, w_bits); bits(&b, h - 1, h_bits);
  bits(&b, 0, 1); bits(&b, g_fion, 1); bits(&b, g_ief_on, 1);    // 128 SB, filter intra, intra edge filter
#ifdef TINY_THREE_PRICE
  bits(&b, 0, 1); bits(&b, 1, 1); bits(&b, restored, 1);    // superres, cdef, restoration
#else
  bits(&b, 0, 1); bits(&b, 1, 1); bits(&b, 0, 1);           // superres, cdef, restoration
#endif
  bits(&b, g_sample_depth > 8, 1);                          // high_bitdepth
  if (mono | halved) bits(&b, mono ? 1 : 0, 1);            // mono_chrome (not in profile 1)
  bits(&b, 1, 1); bits(&b, 1, 8); bits(&b, 13, 8); bits(&b, mono ? 2 : identity ? 0 : g_sample_depth == 10 ? 16 : 6, 8);  // colour description
  if (!identity) bits(&b, 1, 1);                            // identity RGB implies full range
  if (halved == 2) bits(&b, 0, 2);                          // chroma sample position: not said, the pixels' centre
  if (!mono) bits(&b, 0, 1);                                // separate_uv_delta_q
  bits(&b, 0, 1);                                           // film grain
  bits_trailing(&b);
  obu(out, 1, b.b.buf, b.b.n);
}

typedef struct {
  int qidx, lf0, lf1, lf_uv, sct, cdef_y_pri, cdef_y_sec, cdef_uv_pri, cdef_uv_sec, txsel, dq, uv_ac_delta, damping_minus_3;
#ifdef TINY_THREE_PRICE
  int cdef_bits;   // 1: superblocks take the filter or none, 2: one of the four settings for the quantizer
#endif
} fhdr_t;

#ifdef TINY_WIDE_LOSSLESS
static bool writing_identity_trial;
#endif

#ifdef TINY_THREE_PRICE
static TINY_WASM_SIZE tuning::CdefSetting cdef_setting(const fhdr_t &f, int i) {
  if (f.cdef_bits == 2) return tuning::cdef_setting(f.qidx, i);
  if (i) return {};
  return {uint8_t(f.cdef_y_pri), uint8_t(f.cdef_y_sec), uint8_t(f.cdef_uv_pri), uint8_t(f.cdef_uv_sec)};
}
#endif
static TINY_WASM_SIZE void frame_header(bitw_t *b, const fhdr_t *f, int mono) {
#ifdef TINY_THREE_PRICE
  const int cdef_bits = f->cdef_bits;
#else
  const int cdef_bits = 0;
#endif
#ifdef TINY_WIDE_LOSSLESS
  const bool identity_segment = writing_identity_trial;
#else
  const bool identity_segment = false;
#endif
  bits(b, 0, 1);                       // disable_cdf_update
  bits(b, f->sct, 1);                  // allow_screen_content_tools
  if (f->sct) bits(b, 0, 1);           // force_integer_mv
  bits(b, 0, 1);                       // render_and_frame_size_different
  if (f->sct) bits(b, 0, 1);           // allow_intrabc
  bits(b, 1, 1);                       // uniform tiles; no split in either direction, coded where one is possible
  if (sb_columns() > 1) bits(b, 0, 1);
  if (sb_rows() > 1) bits(b, 0, 1);
  bits(b, identity_segment ? 1 : f->qidx, 8);
  bits(b, 0, 1);                       // DeltaQYDc
  if (!mono) {
    bits(b, 0, 1);  // DeltaQUDc
    bits(b, f->uv_ac_delta != 0, 1);
    if (f->uv_ac_delta) bits(b, (unsigned)f->uv_ac_delta & 127, 7);
  }
  bits(b, 0, 1);                       // using_qmatrix
  bits(b, identity_segment, 1);        // segmentation
  if (identity_segment) {
    // Segment 0 keeps qindex 0 and WHT. Segment 1 permits IDTX at qindex 1.
    for (int segment = 0; segment < 8; ++segment) {
      bits(b, segment < 2, 1);          // ALT_Q
      if (segment < 2) bits(b, segment == 0 ? 511 : 0, 9);  // -1 or 0
      bits(b, 0, 7);                   // remaining segment features disabled
    }
    bits(b, 0, 1);                     // no delta_q
  }
  if (f->qidx > 0) bits(b, f->dq, 1);  // delta_q_present
  if (f->qidx > 0 && f->dq) { bits(b, 0, 2); bits(b, 0, 1); }   // delta_q_res 0 (steps of 1), delta_lf_present 0
  if (f->qidx > 0 || identity_segment) {  // not coded-lossless
    bits(b, identity_segment ? 0 : f->lf0, 6); bits(b, identity_segment ? 0 : f->lf1, 6);
    if (!mono && (f->lf0 || f->lf1)) { bits(b, f->lf_uv, 6); bits(b, f->lf_uv, 6); }
    bits(b, 0, 3); bits(b, 0, 1);      // sharpness, delta enabled
    bits(b, f->damping_minus_3, 2); bits(b, cdef_bits, 2);      // cdef damping-3, cdef_bits
#ifdef TINY_THREE_PRICE
    if (cdef_bits) for (int i = 0; i < 1 << cdef_bits; ++i) {
      const tuning::CdefSetting c = cdef_setting(*f, i);
      bits(b, c.primary, 4); bits(b, c.secondary, 2);
      if (!mono) { bits(b, c.chroma_primary, 4); bits(b, c.chroma_secondary, 2); }
    } else
#endif
    {
    bits(b, identity_segment ? 0 : f->cdef_y_pri, 4); bits(b, identity_segment ? 0 : f->cdef_y_sec, 2);
    if (!mono) { bits(b, f->cdef_uv_pri, 4); bits(b, f->cdef_uv_sec, 2); }
    }
#ifdef TINY_THREE_PRICE
    if (restored) {   // Wiener in units of 64 x 64 pixels; 4:2:2 has none for chroma
      const int halved = mono ? 0 : tiny_subsampled();
      bits(b, mono ? 2 : halved == 1 ? 32 : 42, mono ? 2 : 6); bits(b, 0, 1);
      if (halved == 2) bits(b, 1, 1);
    }
#endif
    bits(b, f->txsel, 1);              // tx_mode_select (0: largest transform per block, 1: per-block tx_depth)
  }
  bits(b, 0, 1);                       // reduced_tx_set
}

