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
//   frames: frames coded, in the three-price encoder their pixels, a quarter of alpha's; leaf / leaf_px: eval_leaf calls and n*n, there up to 16x16 only; ll_px: lossless leaves (eval_ll) n*n;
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
// offline by bench/three_price/fit_real_time.py: least squares of real WebAssembly time on the counters; the
// encoder itself never reads a clock. A zero weight folds away.
#include "three_price_work.inc"
static uint64_t tp_work;
#define TP_WK(f, v) (wkw_##f != 0 ? (void)(tp_work += uint64_t(wkw_##f) * (uint64_t)(v)) : (void)0)
// A lossless frame's 4x4 candidates, Q12: a transform with its estimate, and an exact price. Fitted with the weights
// above held at their ratios.
static constexpr uint32_t wkw_ll_test = 21050, wkw_ll_price = 33960;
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
  int cdef_choice;   // superblocks may go without the filter
#endif
} fhdr_t;

#ifdef TINY_WIDE_LOSSLESS
static bool writing_identity_trial;
#endif

static TINY_WASM_SIZE void frame_header(bitw_t *b, const fhdr_t *f, int mono) {
#ifdef TINY_THREE_PRICE
  const int cdef_choice = f->cdef_choice;
#else
  const int cdef_choice = 0;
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
    bits(b, f->damping_minus_3, 2); bits(b, cdef_choice, 2);      // cdef damping-3, cdef_bits
    bits(b, identity_segment ? 0 : f->cdef_y_pri, 4); bits(b, identity_segment ? 0 : f->cdef_y_sec, 2);
    if (!mono) { bits(b, f->cdef_uv_pri, 4); bits(b, f->cdef_uv_sec, 2); }
    if (cdef_choice) bits(b, 0, mono ? 6 : 12);   // the second setting: none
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


// ================================================================ frame constants / state
// The search and the writer see a window of the frame: the current 64x64 superblock with the row above it (64 pixels further
// to the right for prediction) and the column left of it. Block coordinates (x, y) are window coordinates, with the
// superblock at (SBX, SBY), so strides and addresses are compile-time constants and the state does not grow with the frame.
#define FW 256                      // window stride and height in pixels
#define FH 80
#define MI (FW / 4)                 // the same in 4x4 cells
#define MIH (FH / 4)
enum { SBX = 16, SBY = 8, SB4 = 16 /* cells per superblock side */ };
enum { MAX_FRAME_WIDTH = 4096 };    // of one tile: per-column state is sized for it
static int frame_w = 256, frame_h = 256;
static int sb_left, sb_top;         // frame position of the superblock in the window
static int left_edge, top_edge;     // window coordinates have neighbours past these: 0, at the frame's edges the superblock's own
static inline int sb_columns(void) { return (frame_w + 63) >> 6; }
static inline int sb_rows(void) { return (frame_h + 63) >> 6; }
// Blocks cover the frame rounded up to 8 pixels; the source's last row and column fill the remainder.
static inline int coded_w(void) { return (frame_w + 7) & ~7; }
static inline int coded_h(void) { return (frame_h + 7) & ~7; }
#if defined(TINY_DEV) || defined(TINY_RECON)
#define TINY_KEEP_RECON
int tiny_recon_superblocks;         // how many of the last frame have one: hidden superblocks at the end do not
static uint8_t *kept_recon[2];      // [alpha]: the last frame's planes before the in-loop filters, for checks
int tiny_no_filters;                // 1: signal no in-loop filters, so a decoder's output must equal tiny_recon()
#endif
static inline int superblock_index(void) { return (sb_top >> 6) * sb_columns() + (sb_left >> 6); }
// frame_x / frame_y give the position in the frame, sb_x / sb_y the one inside the superblock.
static inline int frame_x(int x) { return x - SBX + sb_left; }
static inline int frame_y(int y) { return y - SBY + sb_top; }
static inline int sb_x(int x) { return x - SBX; }
static inline int sb_y(int y) { return y - SBY; }
// Chroma subsampling of the frame being coded, as shifts. The chroma planes keep the window's origin and stride: plane_x()
// and plane_y() give the sample of plane p that covers the luma position.
#ifdef TINY_THREE_PRICE
static int ss_x, ss_y;
static inline int shift_x(int p) { return p ? ss_x : 0; }
static inline int shift_y(int p) { return p ? ss_y : 0; }
static inline int plane_x(int p, int x) { return p ? SBX + ((x - SBX) >> ss_x) : x; }
static inline int plane_y(int p, int y) { return p ? SBY + ((y - SBY) >> ss_y) : y; }
// Does plane p store a sample at this offset from an even luma position?
static inline bool stored(int p, int r, int c) { return !p || !((r & ss_y) | (c & ss_x)); }
static inline float stored_planes(void) { return 1 + 2.0f / (1 << (ss_x + ss_y)); }   // samples per pixel
// Where chroma has fewer samples, the chroma of blocks with a side of 4 comes with the last of those that share it.
static inline bool has_chroma(int x, int y, int w, int h) { return (w > 4 || !ss_x || x & 4) && (h > 4 || !ss_y || y & 4); }
static inline bool has_chroma(int x, int y, int n) { return has_chroma(x, y, n, n); }
static inline int large_chroma() { return 4 >> (ss_x + ss_y); }   // 32x32 transforms per chroma plane of a 64x64 block
#else
enum { ss_x = 0, ss_y = 0 };
#define shift_x(p) 0
#define shift_y(p) 0
#define plane_x(p, x) (x)
#define plane_y(p, y) (y)
#define stored(p, r, c) true
#define stored_planes() 3
#define has_chroma(...) true
#endif
// Whether a w x h block has one value, w a multiple of 8.
template<typename Sample>
static TINY_WASM_NOINLINE TINY_WASM_SIZE bool uniform(const Sample *first, int w, int h) {
  const uint64_t value = *first * (~uint64_t(0) / Sample(~0));
  for (int r = 0; r < h; ++r, first += FW) for (int c = 0; c < w; c += 8 / sizeof(Sample)) {
    uint64_t samples;
    memcpy(&samples, first + c, sizeof samples);
    if (samples != value) return false;
  }
  return true;
}

static inline bool has_left(int x) { return x > left_edge; }
static inline bool has_above(int y) { return y > top_edge; }
static inline void place_superblock(int x, int y) {
  sb_left = x; sb_top = y;
  left_edge = x ? 0 : SBX; top_edge = y ? 0 : SBY;
}
// Block record of the aligned block of 4 << lvl pixels at (x, y): 256 + 64 + 16 + 4 + 1 records, large blocks first.
enum { BL_COUNT = 341 };
static inline int bl_index(int lvl, int x, int y) {
  static const uint8_t first[5] = {85, 21, 5, 1, 0};
  return first[lvl] + ((sb_y(y) >> (lvl + 2)) << (4 - lvl)) + (sb_x(x) >> (lvl + 2));
}
enum { DC_PRED, V_PRED, H_PRED, D45_PRED, D135_PRED, D113_PRED, D157_PRED, D203_PRED, D67_PRED,
       SMOOTH_PRED, SMOOTH_V_PRED, SMOOTH_H_PRED, PAETH_PRED, UV_CFL = 13 };
enum { TX_DCT = 0, TX_ADST_DCT = 1, TX_DCT_ADST = 2, TX_ADST_ADST = 3, TX_IDTX = 9, TX_V_DCT = 10, TX_H_DCT = 11,
       TX_LINE = 12 };   // the likelier of the two before it   // first = vertical (column) transform, second = horizontal

#ifdef TINY_CPP_FEEDBACK
enum class ChildTransformSearch { Normal, BestMode, PolicyModes, CheapPartition };
#endif

#ifdef TINY_THREE_PRICE
enum { RECT_CUTS = 8 };   // a 16x8 or 32x16 block has up to eight luma transforms
#else
enum { RECT_CUTS = 4 };
#endif
typedef struct {
  uint8_t lvl, skip, ymode, uvmode, txtype, cfl_js, cfl_idx; int8_t ad, uad;   // uad: chroma angle delta (directional uv mode)
  uint8_t pn[2];                       // palette sizes (Y, UV)
  pal_sample_t pc[24];                 // palette colours (Y[8], U[8], V[8])
  uint8_t txsp, tt4[RECT_CUTS];                 // 8x8 block with luma split into four 4x4 transforms (tx_depth 1): their tx types
  int16_t eob4[RECT_CUTS];                     //   and eobs (raster = morton order)
  int16_t eob[3];
  uint8_t fi;                          // filter intra mode + 1 (lossless 4x4 DC blocks), 0 = none
#ifdef TINY_THREE_PRICE
  float luma_cost;                     // luma distortion + lambda x coefficient bits (no mode bits)
#endif
} blk_t;

typedef struct {
  uint8_t src[3][FH][FW], rec[3][FH][FW];
  uint8_t pm[2][FH][FW];                // palette colour-index maps (Y, UV)
  int16_t qc[3][64 * 64];               // quantised levels, libaom layout (pos = col * n + row), morton-addressed
  blk_t bl[BL_COUNT];                   // block record per level (4<<lvl pixels), see bl_index
  uint8_t split[BL_COUNT];              // partition decision at level
  ModeCtx mc; CoefCtx cc;
  cdf_t fi_cdf[4][3], fim_cdf[6];       // use_filter_intra (4x4..32x32), filter_intra_mode
  const tiny_settings *settings;
  const tuning::SearchSettings *speed_choices;
  float cfl_dc_trial_share;
#ifdef TINY_CPP_FEEDBACK
  tuning::LumaTrialQuota luma_quota;
  float split_probe_share;
  float split_score_margin;
  float chroma_angle_share;
  ChildTransformSearch child_transform_search;
  const tiny_settings *budget_floor, *alpha_budget_floor;
  float alpha_cutback;
  double alpha_work_deadline;
#ifndef TINY_THREE_PRICE
  bool reserve_candidates;
#endif
  unsigned spare_parent_trials;
  unsigned transform_setup_cost;
#ifndef TINY_THREE_PRICE   // the ordinary build's work feedback
  const tiny_settings *cheap_budget_floor;
  float lossy_cutback, palette_search_share, split_work_price;
  double block_work_deadline;
  double candidate_work_deadline;
  double superblock_work_allowance;
  unsigned tiny_transform_setup_cost;
#endif
  float chroma_rate_increase;
#ifdef TINY_THREE_PRICE
#endif
  bool block_work_limited;
#endif
  int qidx, dcq, acq, uv_acq, uv_ac_delta;
#ifndef TINY_THREE_PRICE
  int quality;
#endif
  float lambda, last_sse;
  int mono, lossless, grey, aux;   // aux: alpha frame (mono is also set for grey colour frames coded as monochrome)                   // alpha frame: luma only, qidx 0
  // decision-pass neighbourhood
  uint8_t mi_skip[MIH][MI], mi_ymode[MIH][MI], mi_tx[MIH][MI];   // mi_tx: luma transform width per 4x4 cell (tx_size context)
} enc_t;
static enc_t E;
alignas(16) static uint8_t window_rgba[66][4 * 68];   // the source pixels of the superblock, with one more on every side
static inline const uint8_t *rgba_at(int x, int y) { return window_rgba[sb_y(y) + 1] + 4 * (sb_x(x) + 1); }
#ifdef TINY_WIDE_LOSSLESS
static uint16_t wide_source[3][FH][FW];   // window
static int wide_chroma_re;
#endif
static uint8_t mi_lvl[MIH][MI], w_lvl[MIH][MI];   // block level per 4x4 cell (decision / write pass)
static blk_t left_blocks[MIH];                    // block records along the left edge of the superblock, per 4x4 row
#ifdef TINY_THREE_PRICE
// Blocks with sides of different length: a node of 8x8 to 32x32 in two halves or four quarters, one above the other (wide)
// or side by side (tall). Their 4x4 cells hold both sides (log2, with the top bit set) as level and, uncut, as transform
// size; contexts compare widths upwards and heights to the left. E.split: 1 four squares, else a RectSplit.
enum RectSplit { WIDE_HALVES = 2, TALL_HALVES, WIDE_QUARTERS, TALL_QUARTERS };
static inline int rect_cell(int lw, int lh) { return 128 | lw << 3 | lh; }
static blk_t rect_blocks[256];                    // by the block's first 4x4 cell in the superblock
static TINY_TP_APART inline blk_t &rect_block(int x, int y, int cell) {   // that holds the pixel
  const int lw = cell >> 3 & 7, lh = cell & 7;
  return rect_blocks[(sb_y(y) >> lh << lh >> 2) * 16 + (sb_x(x) >> lw << lw >> 2)];
}
static inline int split_cell(int lvl, int split) {
  const int less = split > TALL_HALVES ? 2 : 1, tall = split & 1;
  return rect_cell(lvl + 2 - (tall ? less : 0), lvl + 2 - (tall ? 0 : less));
}
static inline int level_above(int v) { return v & 128 ? (v >> 3 & 7) - 2 : v; }
static inline int level_left(int v) { return v & 128 ? (v & 7) - 2 : v; }
static inline int tx_above(int v) { return v & 128 ? 1 << (v >> 3 & 7) : v; }
static inline int tx_left(int v) { return v & 128 ? 1 << (v & 7) : v; }
// The same records say whether the block's chroma has a smooth mode, for the edge filter of its neighbours' chroma: in bit 6
// beside a cell's shape, in bit 0 of a width (always a multiple of four).
static inline int tx_smooth_chroma(int v) { return v & (v & 128 ? 64 : 1); }
#else
#define level_above(v) (v)
#define level_left(v) (v)
#define tx_above(v) (v)
#define tx_left(v) (v)
#endif
static uint8_t above_palette[MI];                 // whether the 4x4 cell above the superblock has a luma palette

// Frame state derived from the active settings.
static int g_txsel;
static int g_dq_cur, g_dq_sb, g_dq_pending;
static cdf_t g_dq_cdf[5];
#ifdef TINY_THREE_PRICE
static constexpr int g_photo = 0;                       // no choice hangs on the kind of image
#else
static int g_photo;                                     // photographic tile
static int g_lowcol;                                    // tile of few colours
#endif
#ifdef TINY_STATS
#define PH(key) (E.settings->key < 0 ? g_photo : E.settings->key)
#else
#define PH(key) g_photo
#endif
#ifdef TINY_THREE_PRICE   // luma modes tried although the ranking left them out
#define FORCED_MODES E.settings->pxs
#else
#define FORCED_MODES (PH(ph_xm) ? E.settings->pxs : E.settings->xm)
#endif

#define BLOCK_COUNT(key, x, y, level) \
  tuning::sample_count(E.settings->key, E.settings->key##_fraction, tuning::Knob::key, \
                       {(uint32_t)frame_x(x), (uint32_t)frame_y(y), (uint32_t)(level)})

// Benchmark overrides update the base settings before the speed policy resolves each frame.
static tiny_settings base_settings = {
#include "settings_init.inc"
};

void tiny_reset_search(void) {
  tuning::set_search_defaults(base_settings);
  tuning::set_partition(base_settings, 0);
  tuning::set_chroma_palette(base_settings, 0);
  tuning::set_luma_transform(base_settings, 0);
  tuning::set_lossless(base_settings, 0);
}

static int transform_split_enabled(int txs, int photo) {
#ifdef TINY_THREE_PRICE
  (void)photo;
  return txs == 2;   // else the block is offered the split
#else
  return txs == 2 || (txs == 1 && photo) || (txs == 3 && !photo);
#endif
}

#if defined(TINY_STATS)
static unsigned luma_trial_quota;
static int block_rate_feedback = 2;
static tuning::WorkFeedbackMode work_feedback_mode;
#endif
#if !defined(TINY_STATS)
static constexpr unsigned luma_trial_quota = 0;
static constexpr int block_rate_feedback = 2;
static constexpr auto work_feedback_mode = tuning::WorkFeedbackMode::TileBudget;
#endif

static int alpha_endpoint_penalty = 65536;
#ifdef TINY_THREE_PRICE
// Calibration hooks: force one joint configuration for every superblock (-1: controller), and
// report the last tile's measured work in budget units.
static int tp_force = -1;
static double tp_last_work;
static int tp_last_class = -1;
extern "C" int tiny_tp_last_class(void) { return tp_last_class; }
static uint32_t tp_force_mask;
extern "C" void tiny_tp_force(int config) { tp_force = config; }
extern "C" void tiny_tp_force_mask(uint32_t mask) { tp_force_mask = mask; }
extern "C" double tiny_tp_last_work(void) { return tp_last_work; }
#ifdef TINY_WK_PROFILE
extern "C" uint64_t *tiny_wk_profile(void) { return tiny_wk_prof; }
extern "C" int tiny_wk_profile_count(void) { return WKP_N; }
#endif
extern "C" double tiny_tp_budget(double speed) { return double(tuning::three_price::budget(speed)); }
// Per-block state of the colour frame being coded: decide() reads it at every partition depth.
struct ThreePriceBlocks {
  bool active;
  unsigned count;                                   // options
  const tuning::three_price::Model *model;
  const tuning::three_price::Features *features;
  const tiny_settings *option;                      // resolved settings of each option
  int64_t price;                                    // of work: Q32 bytes per unit, the same for every block
  int64_t trial_price;                              // the same, and set for exact frames too, which have no options
  int32_t proposal_work[tuning::three_price::proposal_count + 1], proposal_saving[tuning::three_price::proposal_count + 1];   // Q16
  float probe_share, angle_share;                   // extras at full strength
  unsigned parent_choice[5];                       // the option of the enclosing block at each depth
  // Parent cost: each depth's modelled reference rate (Q16 bytes) and the rate scale its children take
  // from the parent's coded cost (Q16); the tile's sums of coded and modelled parent cost.
  int64_t r_model[5];
  int64_t rate_scale[5];
  double real_sum, model_sum;
};
static ThreePriceBlocks tp_blocks;
static uint32_t search_draw(int x, int y, int lvl);
// An optional trial, bought where it is expected to pay. What a trial saved per byte it could have saved and
// what it cost are measured on the tile as it is coded, starting from a prior; a block runs the trial when the
// expected saving beats the expected work at the block's dithered mu, like every option and split. Trials inside
// a leaf count .8 of it: that much of what they save at setting 1 belongs to leaves that are still in the final partition. Slower
// settings keep less, .4 at .5 and .25 at 0, but there the weight changes nothing at equal work, nor does knowing that the
// block's surroundings are about to lose.
#ifndef TP_TRIAL_NEAR
#define TP_TRIAL_NEAR 16
#endif
// What superblocks taught holds for superblocks like them only: away from the mean features of the
// superblocks that ran trials, the learnt yield returns to the prior.
static int16_t tp_sb_kind[tuning::three_price::feature_count];   // the current superblock's features, log2 densities in sixteenths
// The split loops being searched, per level: the cost of the block whole (0: not known), of the blocks before this one, its number.
static struct { float whole, sum; int child; } tp_race[5];
static struct { float whole, child[4]; int children; } rect_node[5];   // what the open node of each level cost whole and in quarters
struct PricedTrial {
  float saved, offered, work, count, prior, near;   // prior: saving per byte and unit; near: weight of the lessons here
  float seen[tuning::three_price::feature_count], seen_count;
  void reset(float yield, float units) { *this = {}; offered = 32; saved = yield * offered; count = 8; work = units * count; prior = yield / units; near = 1; }   // as much weight as 8 trials, 32 bytes
  TINY_WASM_NOINLINE TINY_WASM_SIZE void approach() {
    if (!seen_count) { near = 1; return; }
    constexpr int n = tuning::three_price::feature_count;
    constexpr float half = float(TP_TRIAL_NEAR) * TP_TRIAL_NEAR * (n - 1);
    float far = 0;
    for (int i = 1; i < n; ++i) { const float d = tp_sb_kind[i] - seen[i] / seen_count; far += d * d; }
    near = half / (half + far);
  }
  float yield() const { return prior + near * (saved * count / (offered * work) - prior); }
  // A trial that is not run teaches nothing: once a few poor results put the expected saving below the price, the
  // estimate could never recover and the rest of the tile went without. With `explore`, one block in 16, chosen by
  // the dither's cheapest draws, pays 1/32 of the price, so the estimate keeps following the content.
  TINY_WASM_NOINLINE TINY_WASM_SIZE bool pays(float bytes, int x, int y, int lvl, bool explore = false) const {
    const unsigned draw = search_draw(x, y, lvl) >> (tuning::activation_bits - 6);
    const int64_t at = tp_blocks.trial_price * tuning::three_price::dither.q16[draw] >> (explore && draw < 4 ? 21 : 16);
    return bytes > 0 && bytes * yield() * 4294967296.0f > float(at);
  }
  void learn(float bytes, float gain, uint64_t start) { learn(bytes, gain, int64_t((tp_work - start) >> 12)); }
  TINY_WASM_NOINLINE TINY_WASM_SIZE void learn(float bytes, float gain, int64_t units) {
    offered += bytes; saved += gain > 0 ? gain : 0; work += float(units); count += 1;
    for (int i = 1; i < tuning::three_price::feature_count; ++i) seen[i] += tp_sb_kind[i];
    seen_count += 1; approach();
  }
};
// Trials whose gain is forecast from the block, in bytes and in work: one level per kind, learned from the tile.
struct ForecastTrial {
  static constexpr float lesson = 8;   // the weight of a trial: a tile starts as if it had seen gains of 8 bytes
  PricedTrial level;
  void reset() { level.reset(1, 64); }
  bool pays(float gain, float units, int x, int y, int n) const { return level.pays(gain * 32 / units, x, y, 31 - __builtin_clz(n) - 2); }   // half of a gain lasts
  TINY_WASM_NOINLINE TINY_WASM_SIZE void learn(float gain, float units, float saved, uint64_t start) {
    level.learn(gain * lesson, saved * lesson, int64_t(float((tp_work - start) >> 12) * 64 / units));
  }
};
static PricedTrial tp_merge_trial[2];   // four 8x8 blocks as one 16x16: luma kept, luma coded again
static PricedTrial tp_type_trial[2];    // the winning mode's other transform type: 8x8, 16x16
static PricedTrial tp_split_trial;      // a 16x16 block's luma as four 8x8 transforms
// Lossless alpha: approximate palettes of 16x16 blocks, and the palette sizes after the first that brought nothing. What
// they save is not in proportion to the block's cost, so an offer counts as one byte and the yield is bytes per trial.
static PricedTrial tp_approximate_palette[2], tp_further_sizes[4], tp_exact_split[8];
// The trials inside a leaf beyond its first luma mode and first chroma predictor. How much of a block's cost one
// saves differs a hundredfold between blocks and shows beforehand in a quantity the block has at hand (its class),
// so each kind, block size and class has its own expectation: a compile-time prior (three_price_trials.inc,
// fitted by bench/three_price/fit_trials.py), corrected by what the tile's own trials bring.
enum LeafTrial : unsigned { identity_trial, mode_trial, cfl_trial, dc_trial, palette_trial, chroma_palette_trial, line_trial, size_trial, further_mode_trial, direction_trial, small_split_trial,
  // A palette trial is bought in three steps, each when the one before has shown what is left to win: counting the colours
  // (palette_trial), searching sizes and maps, and smoothing and coding the best one. The next kind is chroma's in each.
  palette_search_trial, chroma_palette_search_trial, palette_code_trial, chroma_palette_code_trial, leaf_trial_kinds };
#include "three_price_trials.inc"
static PricedTrial tp_leaf_trials[leaf_trial_kinds][4][8];
// What the tile's palette trials returned against their forecast, by step, plane and 8x8 or larger: a content where they
// fail does so in every class, and each class alone would need too many failures to learn it. It starts as if it had seen the
// forecast come true for 8 bytes and two trials of the mean size: against 8 bytes alone three failures on large blocks ended all
// palettes of a tile, for up to 4 dB at low qualities.
struct PaletteReturns {
  float real, forecast, tries;   // bytes
  float block;   // of real: what the block being decided added
  float factor() const {
    const float prior = 8 + (tries > 0 ? 2 * forecast / tries : 0);
    return (prior + real) / (prior + forecast);
  }
  void fade() { real *= 0.97f; forecast *= 0.97f; tries *= 0.97f; }   // per superblock
};
static PaletteReturns tp_palette_returns[6][2];
static TINY_WASM_SIZE void reset_leaf_trials(void) {
  const int *const knot = leaf_trial_knots;
  const int i = E.qidx < knot[1], span = knot[i] - knot[i + 1];
  const int t = E.qidx > knot[0] ? 0 : E.qidx < knot[2] ? span : knot[i] - E.qidx;
  const auto at = [&](const auto (&curve)[3], int scale) { return (curve[i] * (span - t) + curve[i + 1] * t) * scale / span; };
  for (unsigned k = 0; k < leaf_trial_kinds; ++k) for (unsigned s = 0; s < 4; ++s) for (unsigned c = 0; c < 8; ++c) {
    const int level = at(leaf_trial_level[k][s], 4) - 4 * leaf_trial_yield[k][s][c];   // sixteenths of an octave
    tp_leaf_trials[k][s][c].reset(tuning::three_price::scale_exp2(1 << 20, level) * (1.0f / (1 << 20)),
                                  float(at(leaf_trial_work[k], 1) << (2 * s)) / (k == cfl_trial || k == dc_trial || k == direction_trial || k == chroma_palette_trial || k == chroma_palette_search_trial || k == chroma_palette_code_trial ? 1 << (ss_x + ss_y) : 1));
  }
  memset(tp_palette_returns, 0, sizeof tp_palette_returns);
}
static inline int trial_class(int v) { return v < 0 ? 0 : v > 7 ? 7 : v; }
// One offer: `cost` is what the block costs without the trial (squared error plus lambda x bits).
static uint64_t tp_palette_work;   // spent on lossy palette trials
#ifndef TP_MORE_MODES
#define TP_MORE_MODES 0.25f
#endif
struct LeafOffer {
  PricedTrial *trial;
  PaletteReturns *returns = nullptr;
  float bytes, weight; uint64_t start;   // weight: what a saving here is worth in the file. See PricedTrial, for palettes
                                         // see palette_weight.
#ifdef TP_TRIAL_LOG
  int id[4];
#endif
  LeafOffer() : trial(nullptr), bytes(0), weight(0), start(0) {}   // nothing to try
  TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer(LeafTrial kind, int cls, float cost, int x, int y, int n) : trial(nullptr), bytes(cost / (8 * E.lambda)), weight(kind == further_mode_trial ? 0.2f : 0.8f), start(tp_work) {   // what a further mode saves, other trials would mostly have found
    // A wrong 0 or 255 in alpha is priced out of reach: beyond two bytes per pixel the cost says nothing about bytes.
    if (E.aux && bytes > 2 * n * n) bytes = 2 * n * n;
    if (tp_blocks.active && n >= 8) trial = &tp_leaf_trials[kind][31 - __builtin_clz(n) - 3][trial_class(cls)];
#ifdef TP_TRIAL_LOG
    id[0] = kind; id[1] = n; id[2] = trial_class(cls); id[3] = E.qidx;
#endif
  }
  TINY_WASM_NOINLINE TINY_WASM_SIZE bool pays(int x, int y, int n) const {
#ifdef TP_TRIAL_LOG   // 2: buys every step of a palette, the rest as usual
    if (TP_TRIAL_LOG < 2 || id[0] == palette_trial || id[0] == chroma_palette_trial || id[0] >= palette_search_trial) return true;
#endif
    return !trial || trial->pays(bytes * (returns ? weight * returns->factor() : weight), x, y, 31 - __builtin_clz(n) - 2);
  }
  // Whether more of the same trial would pay at this share of its saving.
  bool extends(float share, int x, int y, int n) const { return trial && trial->pays(bytes * weight * share, x, y, 31 - __builtin_clz(n) - 2); }
  TINY_WASM_NOINLINE TINY_WASM_SIZE void learn(float saved) {   // in the units of `cost`
    if (!trial || (E.aux && saved >= alpha_endpoint_penalty)) return;   // it repaired such a sample
    if (bytes > 1e6f) return;   // offered against nothing: no measure of a saving
    const float gain = saved / (8 * E.lambda);
    if (returns) {
      const float forecast = bytes * trial->yield() * trial->work / trial->count;
      returns->forecast += forecast < 64 ? forecast : 64;
      returns->tries += 1;
      const float real = gain < 0 ? 0 : gain < 64 ? gain : 64;
      returns->real += real;
      returns->block += real;
    }
    trial->learn(bytes, gain, start);
#ifdef TP_TRIAL_LOG
    fprintf(stderr, "TPT %d %d %d %d %.3f %.3f %d\n", id[0], id[1], id[2], id[3], bytes, saved > 0 ? saved / (8 * E.lambda) : 0, int((tp_work - start) >> 12));
#endif
  }
};
static tuning::three_price::SplitLoop tp_split_loop[3];   // [1]: of 64x64 blocks, whose saving is too uneven to teach the smaller ones; [2]: of those search_whole64() took
static tuning::three_price::Controller tp_ctl;   // the image's price controller
static const tuning::three_price::Features *tp_features;   // of the superblock being coded
// Whether a 16x16 block is tried whole before it is split. What the try brings beyond the split and the blocks merged from
// it falls with the range of the luma and grows with the share of flat pixels, and differs widely between images: that is learnt.
struct WholeTrial {
  float block_bytes, block_units;   // the block at hand: modelled rate and work
  int range;                        // its luma's
  float real, forecast;   // bytes the tries seemed to bring, and were expected to
  float work, units;      // their work, and that of the reference search of their blocks
  float seeming;          // the forecast for the block at hand
  void reset() { *this = {}; work = 7.2f; units = 8; }
  TINY_WASM_NOINLINE TINY_WASM_SIZE bool pays(int x, int y) {
    // Per 10,000 bytes of the block, by half octaves of the range in quantiser steps, and the multiple by quarters of flat
    // pixels (in eighths): what a try brings, measured by coding blocks both ways, and what it seems to bring to the encoder.
    static constexpr uint8_t brings[7] = {188, 144, 107, 105, 39, 28, 10}, flat_brings[4] = {8, 29, 32, 40};
    static constexpr uint8_t seems[7] = {203, 169, 150, 121, 71, 54, 51}, flat_seems[4] = {8, 15, 18, 21};
    int32_t f[tuning::three_price::feature_count];
    tp_features->block(sb_x(x), sb_y(y), 16, f);
    int flat = f[tuning::three_price::flat] >> 6, at = ((tuning::three_price::log2_16(range) - tuning::three_price::log2_16(E.acq) + 48) >> 3) - 3;
    if (flat > 3) flat = 3;
    at = at < 0 ? 0 : at > 6 ? 6 : at;
    const float bytes = block_bytes * (1 / 80000.0f);
    seeming = bytes * (seems[at] * flat_seems[flat]);
    if (seeming > 64) seeming = 64;
    const unsigned draw = search_draw(x, y, 2) >> (tuning::activation_bits - 6);
    const float price = float(tp_blocks.trial_price) * (1 / 4294967296.0f) * tuning::three_price::dither.q16[draw] * (0.5f / 65536);
    // One block in 64 pays a 32nd of the price, so that the image can change its mind; four more a quarter before the first
    // tries, and fewer with each.
    const float part = !draw ? 1 / 32.0f : float(draw - 1) * (units - 6) < 8 ? 0.25f : 1;
    return bytes * (brings[at] * flat_brings[flat]) * (4 + real) * units > (4 + forecast) * work * price * block_units * part;
  }
  void tried(int64_t own) { forecast += seeming; work += float(own) / block_units; units += 1; }
  void learn(float bytes) { real += bytes < 0 ? 0 : bytes < 64 ? bytes : 64; }
  void fade() { real *= 0.97f; forecast *= 0.97f; }   // per superblock
};
static WholeTrial tp_whole_trial;
static int32_t tp_last_features[tuning::three_price::feature_count];
// The last colour tile's feature sums (calibration: tile totals are the sums of the block terms).
extern "C" const int32_t *tiny_tp_features(void) { return tp_last_features; }
extern "C" int tiny_tp_feature_count(void) { return tuning::three_price::feature_count; }
// Calibration at the granularity the decisions use: the last colour tile's per-superblock work (units),
// bytes, colour SSE and features, recorded as each superblock is written (bookkeeping only).
#ifdef TINY_TP_SB_STATS
static int64_t tp_sb_stats[16][3 + tuning::three_price::feature_count];
extern "C" const int64_t *tiny_tp_sb_stats(void) { return &tp_sb_stats[0][0]; }
#endif
#endif
// Bias measured in sixteenths of the AC quantizer; dev CLI can sweep it.
static int alpha_bias16 = 2;
static int alpha_even_work = 1;
static int alpha_exchange_probe = 0;
void tiny_param(const char *name, double v) {
  if (!strcmp(name, "alpha_even_work")) { alpha_even_work = v < 0 ? 0 : v > 5 ? 5 : (int)v; return; }
  if (!strcmp(name, "alpha_exchange_probe")) { alpha_exchange_probe = v < 0 ? 0 : v > 15 ? 15 : (int)v; return; }
  if (!strcmp(name, "alpha_bias16")) { alpha_bias16 = v < 0 ? 0 : v > 8 ? 8 : (int)v; return; }
  if (!strcmp(name, "alpha_endpoint_penalty")) { alpha_endpoint_penalty = v < 0 ? 0 : v > 65536 ? 65536 : (int)v; return; }
#if defined(TINY_STATS)
  if (!strcmp(name, "work_feedback")) {
    using tuning::WorkFeedbackMode;
    work_feedback_mode = v == 2 ? WorkFeedbackMode::TileBudget :
                         v > 0 ? WorkFeedbackMode::Relative : WorkFeedbackMode::Off;
    return;
  }
  if (!strcmp(name, "luma_trial_quota")) {
    const auto max = tuning::LumaTrialQuota::maximum;
    luma_trial_quota = !(v > 0) ? 0 : v >= max ? max : unsigned(v);
    return;
  }
#endif
#define TINY_SET_Core(type, key) if (!strcmp(name, #key)) { base_settings.key = (type)v; return; }
#define TINY_SET_Legacy TINY_SET_Fixed
#ifdef TINY_STATS
#define TINY_SET_Stats TINY_SET_Core
#else
#define TINY_SET_Stats(type, key)
#endif
#ifdef TINY_DEV
#define TINY_SET_Debug TINY_SET_Core
#else
#define TINY_SET_Debug(type, key)
#endif
#ifdef TINY_TUNABLE
#define TINY_SET_Fixed TINY_SET_Core
#else
#define TINY_SET_Fixed(type, key)
#endif
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) TINY_SET_##scope(type, key)
#include "tuning.def"
#undef TINY_KNOB
#undef TINY_SET_Debug
#undef TINY_SET_Fixed
#undef TINY_SET_Stats
#undef TINY_SET_Legacy
#undef TINY_SET_Core
}

// Spread the six bits of a 4x4 cell coordinate into alternating positions.
static inline unsigned spread_cell(unsigned cell) {
  cell = (cell | (cell << 4)) & 0x0f0f;
  cell = (cell | (cell << 2)) & 0x3333;
  return (cell | (cell << 1)) & 0x5555;
}
static inline int morton(int x4, int y4) {
  return spread_cell(x4) | (spread_cell(y4) << 1);
}
static inline int16_t *qcoef(int p, int x, int y) { return E.qc[p] + (morton(sb_x(x) >> 2, sb_y(y) >> 2) * 16 >> (p ? ss_x + ss_y : 0)); }   // of the block at luma position (x, y)
static inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
// Continuous knobs over discrete settings: v = 1.3 gives step 1 on 70 % and step 2 on 30 % of the blocks, chosen by a hash of
// the block position (deterministic, spatially uncorrelated), so size and time move smoothly with v.
static inline int dith(float v, int x, int y, int lvl) {
  int b = (int)v; float f = v - (float)b;
  uint32_t h = ((uint32_t)frame_x(x) * 73856093u ^ (uint32_t)frame_y(y) * 19349663u ^ (uint32_t)lvl * 83492791u) * 2654435761u;
  return b + ((float)(h >> 16) < f * 65536.0f);
}
#ifdef TINY_CPP_FEEDBACK
// The cheap-floor search policy. The three-price path carries it as a flagged vertex; the legacy
// controller identifies its single floor copy by address.
static inline bool cheap_policy(void) {
#ifdef TINY_THREE_PRICE
  return E.settings->tp_cheap;
#else
  return E.settings == E.cheap_budget_floor;
#endif
}
#endif
#ifdef TINY_THREE_PRICE
static unsigned tp_hidden_tail;   // trailing superblocks no visible pixel can depend on
void tiny_tp_hidden_tail(unsigned n) { tp_hidden_tail = n; }
#endif
static inline int ilog2(int v) { return 31 - __builtin_clz(v); }

// ================================================================ bit cost
static uint16_t cost_tab[1025];       // -log2(p/1024) in 1/16 bit... (see init_costs)
static TINY_TP_SIZE void init_costs(void) {
  // cost in 1/256 bit units of probability p/1024, computed with an integer log2 (no libm).
  for (int i = 1; i <= 1024; i++) {
    // log2(1024/i) with 8 fractional bits via repeated squaring
    double v = 1024.0 / i;               // >= 1
    int ip = 0;
    while (v >= 2.0) { v *= 0.5; ip++; }
    int frac = 0;
    for (int b = 0; b < 8; b++) { v *= v; frac <<= 1; if (v >= 2.0) { v *= 0.5; frac |= 1; } }
    cost_tab[i] = (uint16_t)(ip * 256 + frac);
  }
  cost_tab[0] = cost_tab[1];
}
static inline int sym_cost(const cdf_t *icdf, int s) {   // 1/256 bit
  int hi = s > 0 ? icdf[s - 1] : 32768, lo = icdf[s];
  int p = hi - lo;
  return cost_tab[(p + 16) >> 5];   // cost_tab[0] == cost_tab[1]
}

// A sink either writes symbols (adapting the CDFs) or accumulates their cost.
typedef struct { rc_t *rc; int cost; } sink_t;
#ifdef TINY_TRACE
static FILE *trace_f;
#endif
static inline __attribute__((always_inline)) void S(sink_t *k, cdf_t *cdf, int v, int n) {
#ifdef TINY_TRACE
  if (k->rc && trace_f) fprintf(trace_f, "%d n=%d v=%d bits=%.2f\n", (int)k->rc->n, n, v, sym_cost(cdf, v) / 256.0);
#endif
  if (k->rc) put(k->rc, cdf, v, n); else k->cost += sym_cost(cdf, v);
}
static inline void BIT(sink_t *k, int b) { if (k->rc) rc_literal_bit(k->rc, b); else k->cost += 256; }

// ================================================================ quantiser / transforms
#ifndef TINY_THREE_PRICE
static const uint8_t q_to_qidx_hi[2] = {249, 255};
static int quantizer_to_qindex(int q) { return q < 62 ? q * 4 : q_to_qidx_hi[q - 62]; }
#endif

static float gain_dct[4], gain_id[4];       // coefficient scale so that inverse(coef) ~ residual
static float dctm[4][32][32], dctmT[4][32][32], admT[3][16][16];               // orthonormal DCT-II matrices (N = 4,8,16,32)

static TINY_TP_APART int cos_idx(int i) {                  // cos(i*pi/128) * 4096, any integer i
  i &= 255;
  if (i > 128) i = 256 - i;
  if (i > 64) return -cospi_tab[128 - i];
  return i == 64 ? 0 : cospi_tab[i];
}
static float fsqrt(float x) { float r = x > 1 ? x : 1; for (int i = 0; i < 20; i++) { const float next = 0.5f * (r + x / r); if (next == r) break; r = next; } return r; }

typedef void (*tf1d)(const int32_t *, int32_t *, int8_t, const int8_t *);
static const tf1d idct_f[4] = {av1_idct4, av1_idct8, av1_idct16, av1_idct32};
static const tf1d iadst_f[3] = {av1_iadst4, av1_iadst8, av1_iadst16};
static const tf1d iid_f[4] = {av1_iidentity4_c, av1_iidentity8_c, av1_iidentity16_c, av1_iidentity32_c};
static const int8_t inv_shift0[4] = {0, -1, -2, -2};
static const int8_t stage_range24[20] = {24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24};

// 4-lane inverse transforms: lane i of every v4i is an independent signal (four rows or four columns at once).
#include "txfm4.inc"
typedef void (*vf1d)(const v4i *, v4i *);
static void v_iadst4(const v4i *in, v4i *out) {          // libaom's 4-point ADST works in 64 bits: run it per lane
  for (int l = 0; l < 4; l++) {
    int32_t a[4] = {in[0][l], in[1][l], in[2][l], in[3][l]}, b[4];
    av1_iadst4(a, b, 12, stage_range24);
    for (int i = 0; i < 4; i++) out[i][l] = b[i];
  }
}
// identity transforms; inputs are clamped to 16 bits, so the 32-bit products below equal the 64-bit ones
static void v_iid4(const v4i *in, v4i *out) { for (int i = 0; i < 4; i++) out[i] = (in[i] * NewSqrt2 + 2048) >> 12; }
static void v_iid8(const v4i *in, v4i *out) { for (int i = 0; i < 8; i++) out[i] = in[i] * 2; }
static void v_iid16(const v4i *in, v4i *out) { for (int i = 0; i < 16; i++) out[i] = (in[i] * (2 * NewSqrt2) + 2048) >> 12; }
static void v_iid32(const v4i *in, v4i *out) { for (int i = 0; i < 32; i++) out[i] = in[i] * 4; }
static const vf1d v_idct_f[4] = {v_idct4, v_idct8, v_idct16, v_idct32};
static const vf1d v_iadst_f[3] = {v_iadst4, v_iadst8, v_iadst16};
static const vf1d v_iid_f[4] = {v_iid4, v_iid8, v_iid16, v_iid32};
static inline v4i vclamp(v4i v, int lo, int hi) {
  v4i l = {lo, lo, lo, lo}, h = {hi, hi, hi, hi};
  v4i m = v < l; v = (l & m) | (v & ~m);
  m = v > h; return (h & m) | (v & ~m);
}

// Adds four rounded residuals to one row of four pixels.
static inline void add_row4(uint8_t *row, v4i residual) {
#ifdef __wasm_simd128__
  v128_t px = wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(row)));
  v128_t values = wasm_i32x4_add(px, (residual + 8) >> 4);
  v128_t narrow = wasm_i16x8_narrow_i32x4(values, values);
  wasm_v128_store32_lane(row, wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
#else
  v4b px;
  memcpy(&px, row, 4);
  v4i values = vclamp(__builtin_convertvector(px, v4i) + ((residual + 8) >> 4), 0, 255);
  px = __builtin_convertvector(values, v4b);
  memcpy(row, &px, 4);
#endif
}

// The common 4x4 DCT uses a single four-lane group in each pass and
// has no intermediate shift. Keep it out of the generic transform loops.
static void inv_dct4_add(const int32_t *coef, uint8_t *dst, int stride) {
  v4i input[4], horizontal[4], vertical[4];
  for (int i = 0; i < 4; i++) input[i] = vclamp(*(const v4iu *)(coef + 4 * i), -32768, 32767);
  v_idct4(input, horizontal);
  v4i a = horizontal[0], b = horizontal[1], c = horizontal[2], d = horizontal[3];
  v4i ab0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), ab1 = __builtin_shufflevector(a, b, 2, 6, 3, 7);
  v4i cd0 = __builtin_shufflevector(c, d, 0, 4, 1, 5), cd1 = __builtin_shufflevector(c, d, 2, 6, 3, 7);
  input[0] = vclamp(__builtin_shufflevector(ab0, cd0, 0, 1, 4, 5), -32768, 32767);
  input[1] = vclamp(__builtin_shufflevector(ab0, cd0, 2, 3, 6, 7), -32768, 32767);
  input[2] = vclamp(__builtin_shufflevector(ab1, cd1, 0, 1, 4, 5), -32768, 32767);
  input[3] = vclamp(__builtin_shufflevector(ab1, cd1, 2, 3, 6, 7), -32768, 32767);
  v_idct4(input, vertical);
  for (int r = 0; r < 4; r++) {
    add_row4(dst + r * stride, vertical[r]);
  }
}

// Inverse 2-D transform of libaom-layout coefficients, added to dst (n x n, stride ds).
// Three-price: of n x 2^lh where lh is given.
#ifdef TINY_THREE_PRICE
static void inv_txfm_add(const int32_t *coef, int type, int lg, int n, uint8_t *dst, int ds, int lh = 0) {
  if (!lh) lh = lg;
  const int h = 1 << lh;
#else
static void inv_txfm_add(const int32_t *coef, int type, int lg, int n, uint8_t *dst, int ds) {
  const int h = n, lh = lg;
#endif
  WK(itx_px, n * h);
  if (lg == 2 && h == n && type == TX_DCT) {
    inv_dct4_add(coef, dst, ds);
    return;
  }
  v4i buf[32 * 8], tin[32], tout[32];       // buf[c * ng + g]: row-pass output of column c for rows 4g..4g+3 (one per lane)
  int tl = lg - 2, ng = h >> 2, tv = lh - 2;
  vf1d f = type == TX_IDTX ? v_iid_f[tl] : v_idct_f[tl], fc = tv == tl ? f : type == TX_IDTX ? v_iid_f[tv] : v_idct_f[tv];
#ifdef TINY_THREE_PRICE
  if (type == TX_V_DCT) f = v_iid_f[tl];
  if (type == TX_H_DCT) fc = v_iid_f[tv];
#endif
  if (type == TX_ADST_DCT || type == TX_ADST_ADST) fc = v_iadst_f[tv];       // vertical
  if (type == TX_DCT_ADST || type == TX_ADST_ADST) f = v_iadst_f[tl];         // horizontal
  int sh = tv == tl ? -inv_shift0[tl] : lg + lh < 6 ? 0 : lg + lh == 8 ? 2 : 1;
  v4i rnd = {0, 0, 0, 0}; if (sh) rnd += 1 << (sh - 1);
  for (int g = 0; g < ng; g++) {
    v4i nz = {0, 0, 0, 0};
    for (int c = 0; c < n; c++) { v4i v = vclamp(*(const v4iu *)(coef + c * h + 4 * g), -32768, 32767); tin[c] = v; nz |= v; }
    if (!(nz[0] | nz[1] | nz[2] | nz[3])) { for (int c = 0; c < n; c++) buf[c * ng + g] = (v4i){0, 0, 0, 0}; continue; }   // all-zero rows stay zero
    f(tin, tout);
    for (int c = 0; c < n; c++) buf[c * ng + g] = (tout[c] + rnd) >> sh;
  }
  for (int c0 = 0; c0 < n; c0 += 4) {
    for (int g = 0; g < ng; g++) {          // 4x4 transpose: lane = column, vector index = row
      v4i a = buf[(c0 + 0) * ng + g], b = buf[(c0 + 1) * ng + g], c = buf[(c0 + 2) * ng + g], d = buf[(c0 + 3) * ng + g];
      v4i t0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), t1 = __builtin_shufflevector(a, b, 2, 6, 3, 7);
      v4i t2 = __builtin_shufflevector(c, d, 0, 4, 1, 5), t3 = __builtin_shufflevector(c, d, 2, 6, 3, 7);
      tin[4 * g + 0] = vclamp(__builtin_shufflevector(t0, t2, 0, 1, 4, 5), -32768, 32767);
      tin[4 * g + 1] = vclamp(__builtin_shufflevector(t0, t2, 2, 3, 6, 7), -32768, 32767);
      tin[4 * g + 2] = vclamp(__builtin_shufflevector(t1, t3, 0, 1, 4, 5), -32768, 32767);
      tin[4 * g + 3] = vclamp(__builtin_shufflevector(t1, t3, 2, 3, 6, 7), -32768, 32767);
    }
    fc(tin, tout);
    for (int r = 0; r < h; r++) {
      uint8_t *d = dst + r * ds + c0;
      v4b px; memcpy(&px, d, 4);
      v4i v = vclamp(__builtin_convertvector(px, v4i) + ((tout[r] + 8) >> 4), 0, 255);
      px = __builtin_convertvector(v, v4b);
      memcpy(d, &px, 4);
    }
  }
}



static float lee_c[7][32];                  // 1 / (2 cos((2i+1) pi / 2N)) for N = 2^lg
static float lee_scale[5][64];              // orthonormal DCT-II scale per output index
// Lee's fast unnormalised DCT-II: X[k] = sum x[n] cos((2n+1) k pi / 2N)
static void lee_dct(const float *x, float *X, int N, int lg) {
  if (N == 1) { X[0] = x[0]; return; }
  float a[16], b[16], A[16], B[17];
  int h = N >> 1;
  for (int i = 0; i < h; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[lg][i]; }
  lee_dct(a, A, h, lg - 1); lee_dct(b, B, h, lg - 1); B[h] = 0;
  for (int k = 0; k < h; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; }
}
typedef float v4 __attribute__((vector_size(16)));
// Lee's DCT-II on four independent signals at once (one per vector lane). Size-specialised, fully unrolled copies (N = 2..32) for the
// forward transforms of 8x8..32x32 blocks; the generic recursive version serves the experimental 64-point transform.
static void lee_dct4(const v4 *x, v4 *X, int N, int lg) {
  if (N == 1) { X[0] = x[0]; return; }
  v4 a[32], b[32], A[32], B[33];
  int h = N >> 1;
  for (int i = 0; i < h; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[lg][i]; }
  lee_dct4(a, A, h, lg - 1); lee_dct4(b, B, h, lg - 1); B[h] = (v4){0, 0, 0, 0};
  for (int k = 0; k < h; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; }
}
#define LEE_FN(N, LG, H, ATTR) \
  static ATTR void lee4_##N(const v4 *x, v4 *X) { \
    v4 a[N / 2], b[N / 2], A[N / 2], B[N / 2 + 1]; \
    for (int i = 0; i < N / 2; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[LG][i]; } \
    lee4_##H(a, A); lee4_##H(b, B); B[N / 2] = (v4){0, 0, 0, 0}; \
    for (int k = 0; k < N / 2; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; } \
  }
#define INL inline __attribute__((always_inline))
static INL void lee4_1(const v4 *x, v4 *X) { X[0] = x[0]; }
LEE_FN(2, 1, 1, INL) LEE_FN(4, 2, 2, INL) LEE_FN(8, 3, 4, __attribute__((noinline))) LEE_FN(16, 4, 8, __attribute__((noinline))) LEE_FN(32, 5, 16, __attribute__((noinline)))
typedef float v4fu __attribute__((vector_size(16), aligned(4)));
#define TR4(a, b, c, d, r0, r1, r2, r3) { \
  v4 t0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), t1 = __builtin_shufflevector(a, b, 2, 6, 3, 7); \
  v4 t2 = __builtin_shufflevector(c, d, 0, 4, 1, 5), t3 = __builtin_shufflevector(c, d, 2, 6, 3, 7); \
  r0 = __builtin_shufflevector(t0, t2, 0, 1, 4, 5); r1 = __builtin_shufflevector(t0, t2, 2, 3, 6, 7); \
  r2 = __builtin_shufflevector(t1, t3, 0, 1, 4, 5); r3 = __builtin_shufflevector(t1, t3, 2, 3, 6, 7); }
// Orthonormal 2-D DCT * g, transposed layout coef[k * n + l] (k = horizontal, l = vertical frequency). n >= 8.
// Three-price: 16 and 32 points share a body (size and transform 0 here, given on the call); 8 points are the busiest.
template <int size, void (*fixed)(const v4 *, v4 *)>
static TINY_WASM_NOINLINE void fdct2d_lee_fixed(const float *res, float *coef, float g, int given = 0, void (*any)(const v4 *, v4 *) = 0) {
  constexpr int most = size ? size : 32;
  const int n = size ? size : given, t = n == 8 ? 1 : n == 16 ? 2 : 3;
  void (*const transform)(const v4 *, v4 *) = size ? fixed : any;
  alignas(16) static float tmp[most * most];
  v4 in[most], out[most];
  // The orthonormal scale is constant across all nonzero frequencies.
  const float first_dc = lee_scale[t][0], first_ac = lee_scale[t][1];
  const float second_dc = first_dc * g, second_ac = first_ac * g;
  for (int r0 = 0; r0 < n; r0 += 4) {
    for (int i = 0; i < n; i += 4) {
      v4 a = *(const v4fu *)(res + r0 * n + i), b = *(const v4fu *)(res + (r0 + 1) * n + i);
      v4 c = *(const v4fu *)(res + (r0 + 2) * n + i), d = *(const v4fu *)(res + (r0 + 3) * n + i);
      TR4(a, b, c, d, in[i], in[i + 1], in[i + 2], in[i + 3])
    }
    transform(in, out);
    for (int k = 0; k < n; k += 4) {
      v4 a = out[k] * (k ? first_ac : first_dc), b = out[k + 1] * first_ac,
         c = out[k + 2] * first_ac, d = out[k + 3] * first_ac;
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(tmp + r0 * n + k) = q0; *(v4fu *)(tmp + (r0 + 1) * n + k) = q1; *(v4fu *)(tmp + (r0 + 2) * n + k) = q2; *(v4fu *)(tmp + (r0 + 3) * n + k) = q3;
    }
  }
  for (int k0 = 0; k0 < n; k0 += 4) {
    for (int r = 0; r < n; r++) in[r] = *(const v4fu *)(tmp + r * n + k0);
    transform(in, out);
    for (int l = 0; l < n; l += 4) {
      v4 a = out[l] * (l ? second_ac : second_dc), b = out[l + 1] * second_ac,
         c = out[l + 2] * second_ac, d = out[l + 3] * second_ac;
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(coef + k0 * n + l) = q0; *(v4fu *)(coef + (k0 + 1) * n + l) = q1; *(v4fu *)(coef + (k0 + 2) * n + l) = q2; *(v4fu *)(coef + (k0 + 3) * n + l) = q3;
    }
  }
}

static void fdct2d_lee(const float *res, int lg, float *coef, float g) {
  WK(fdct_lee, (1 << (2 * lg)) * lg);
  if (lg == 3) fdct2d_lee_fixed<8, lee4_8>(res, coef, g);
#ifdef TINY_THREE_PRICE
  else fdct2d_lee_fixed<0, nullptr>(res, coef, g, 1 << lg, lg == 4 ? lee4_16 : lee4_32);
#else
  else if (lg == 4) fdct2d_lee_fixed<16, lee4_16>(res, coef, g);
  else fdct2d_lee_fixed<32, lee4_32>(res, coef, g);
#endif
}

static TINY_TP_SIZE void init_transforms(void) {
  for (int lg = 1; lg <= 6; lg++) for (int i = 0; i < (1 << (lg - 1)); i++) lee_c[lg][i] = 1.0f / (2.0f * cos_idx((2 * i + 1) * 64 / (1 << lg)) * (1.0f / 4096));
  for (int t = 0; t < 5; t++) for (int k = 0; k < (4 << t); k++) lee_scale[t][k] = fsqrt(k ? 2.0f / (4 << t) : 1.0f / (4 << t));
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    for (int k = 0; k < n; k++)
      for (int i = 0; i < n; i++) {
        int idx = (2 * i + 1) * k * (64 / n);
        float sc = fsqrt(k ? 2.0f / n : 1.0f / n);
        dctm[t][k][i] = cos_idx(idx) * (1.0f / 4096) * sc;
        dctmT[t][i][k] = dctm[t][k][i];
      }
  }
  for (int t = 0; t < 3; t++) {                // ADST basis from the real inverse transform (unit-norm rows)
    int n = 4 << t;
    for (int k = 0; k < n; k++) {
#ifdef TINY_THREE_PRICE
      v4i signal[16] = {}, answer[16];   // the vector transforms give the same: no scalar ones only for this
      signal[k][0] = 1 << 14;
      v_iadst_f[t](signal, answer);
      int out[16]; for (int i = 0; i < n; ++i) out[i] = answer[i][0];
#else
      int32_t in[16] = {0}, out[16];
      in[k] = 1 << 14;
      iadst_f[t](in, out, 12, stage_range24);
#endif
      float nn = 0;
      for (int i = 0; i < n; i++) nn += (float)out[i] * (float)out[i];
      nn = fsqrt(nn);
      for (int i = 0; i < n; i++) admT[t][i][k] = (float)out[i] / nn;
    }
  }
  // calibrate gains with the real inverse transform
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    int32_t coef[32 * 32] = {0};
    constexpr int stride = 32;
    uint8_t d[stride * stride];
    for (int type = 0; type < 2; type++) {
      memset(d, 128, sizeof d);
      coef[0] = type ? 128 : 2048;
      inv_txfm_add(coef, type ? TX_IDTX : TX_DCT, t + 2, n, d, stride);   // t + 2 = log2(n)
      // DC impulse: dct -> flat n*n block of value v = V / (G * n);  identity -> single pixel V / G'
      float v = (float)(d[0] - 128);
      if (type == 0) gain_dct[t] = 2048.0f / (v * n);
      else gain_id[t] = 128.0f / v;
      coef[0] = 0;
    }
  }
}

// ================================================================ intra prediction
static const uint8_t sm_w[] = {  // smooth weights: bs 4 | 8 | 16 | 32 | 64 at offsets 0 | 4 | 12 | 28 | 60
  255, 149, 85, 64, 255, 197, 146, 105, 73, 50, 37, 32,
  255, 225, 196, 170, 145, 123, 102, 84, 68, 54, 43, 33, 26, 20, 17, 16,
  255, 240, 225, 210, 196, 182, 169, 157, 145, 133, 122, 111, 101, 92, 83, 74, 66, 59, 52, 45, 39, 34, 29, 25, 21, 17, 14, 12, 10, 9, 8, 8,
  255, 248, 240, 233, 225, 218, 210, 203, 196, 189, 182, 176, 169, 163, 156, 150, 144, 138, 133, 127, 121, 116, 111, 106, 101, 96, 91, 86, 82, 77, 73, 69,
  65, 61, 57, 54, 50, 47, 44, 41, 38, 35, 32, 29, 27, 25, 22, 20, 18, 16, 15, 13, 12, 10, 9, 8, 7, 6, 6, 5, 5, 4, 4, 4};

// Is the pixel at (px,py) already decoded when the block at (bx,by) of size s starts? (z-order, 64x64 superblocks)
static int decoded(int px, int py, int bx, int by) {
  if (frame_x(px) < 0 || frame_y(py) < 0 || frame_x(px) >= coded_w() || frame_y(py) >= coded_h()) return 0;
  px = sb_x(px); py = sb_y(py);
  if (py < 0 || py >= 64) return py < 0;
  if (px < 0 || px >= 64) return px < 0;
  return morton(px >> 2, py >> 2) < morton(sb_x(bx) >> 2, sb_y(by) >> 2);
}

// edge samples: above[-1..2n-1], left[-1..2n-1] (index +1); ft = intra edge filter type (above / left block uses a SMOOTH mode)
// The four source-reference blocks in an open-loop 8x8 split screen
// coexist until all their modes and angles have been ranked.
struct SplitEdgeCache {
  int samples[2][16][18];  // Eight samples, upsampled, with space for negative indices.
  unsigned valid[2] = {};
};
typedef struct {
  int above[130], left[130], ha, hl, ft; unsigned gen; SplitEdgeCache *kept;
#ifdef TINY_THREE_PRICE
  int height;   // of the predicted block, whose width is passed along
#endif
} edges_t;
#ifdef TINY_THREE_PRICE
static inline int edge_height(const edges_t *ed, int) { return ed->height; }
static inline int edge_mean(const edges_t *ed, int n) { return (n + ed->height) >> 1; }
#else
static inline int edge_height(const edges_t *, int n) { return n; }   // squares only
static inline int edge_mean(const edges_t *, int n) { return n; }
#endif
static unsigned g_egen;
static int g_eox = -1, g_eoy;   // block origin while predicting the 4x4 transform blocks of a split 8x8 (filter type comes from the block's neighbours)
static int is_smooth_mode(int m) { return m >= SMOOTH_PRED && m <= SMOOTH_H_PRED; }
#ifdef TINY_THREE_PRICE
// Whether a neighbour above or left of (x, y) has a smooth mode, in luma or chroma.
static TINY_TP_APART TINY_WASM_SIZE int smooth_neighbour(int p, int x, int y) {
  if (p) {   // subsampled: the cell whose block holds the colour
    const int r = (SBY + ((y - SBY) << ss_y)) >> 2, c = (SBX + ((x - SBX) << ss_x)) >> 2;
    return (has_above(y) && tx_smooth_chroma(E.mi_tx[r - 1][c | ss_x])) || (has_left(x) && tx_smooth_chroma(E.mi_tx[r | ss_y][c - 1]));
  }
  const int r = y >> 2, c = x >> 2;
  return (has_above(y) && is_smooth_mode(E.mi_ymode[r - 1][c])) || (has_left(x) && is_smooth_mode(E.mi_ymode[r][c - 1]));
}
static int with_smooth_chroma(int v, const blk_t &b) { return is_smooth_mode(b.uvmode) ? v | (v & 128 ? 64 : 1) : v; }
static int block_tx_record(const blk_t &b, int n) { return with_smooth_chroma(b.txsp ? n >> 1 : n, b); }
#else
#define block_tx_record(b, n) ((b).txsp ? (n) >> 1 : (n))
#endif
template<typename Sample>
static TINY_TP_SIZE inline void get_prediction_edges(const Sample (*plane)[FW], int x, int y, int n,
                                        int midpoint, int filter_type, edges_t *ed, int sx = 0, int sy = 0) {
#ifdef TINY_THREE_PRICE
  ed->height = n;
#endif
  const int ha = has_above(y), hl = has_left(x);
  const int fallback_above = hl ? plane[y][x - 1] : midpoint - 1;
  const int fallback_left = ha ? plane[y - 1][x] : midpoint + 1;
  ed->ha = ha;
  ed->hl = hl;
  for (int i = 0; i < n; i++) {
    ed->above[1 + i] = ha ? plane[y - 1][x + i] : fallback_above;
    ed->left[1 + i] = hl ? plane[y + i][x - 1] : fallback_left;
  }
  const int corner = (ha && hl) ? plane[y - 1][x - 1] :
      ha ? fallback_left : hl ? fallback_above : midpoint;
  ed->above[0] = ed->left[0] = corner;
  const auto luma_x = [=](int c) { return SBX + (c - SBX) * (1 << sx); };
  const auto luma_y = [=](int r) { return SBY + (r - SBY) * (1 << sy); };
  const int har = ed->ha && decoded(luma_x(x + n), luma_y(y - 1), luma_x(x), luma_y(y));
  const int hbl = ed->hl && decoded(luma_x(x - 1), luma_y(y + n), luma_x(x), luma_y(y));
  ed->gen = ++g_egen; ed->kept = nullptr;
  ed->ft = filter_type;
  // Past the coded frame the last sample repeats.
  const int right = ((coded_w() - frame_x(luma_x(x))) >> sx) - 1, down = ((coded_h() - frame_y(luma_y(y))) >> sy) - 1;
  for (int i = n; i < 2 * n; i++) {
    ed->above[1 + i] = har ? plane[y - 1][x + (i < right ? i : right)] : ed->above[n];
    ed->left[1 + i] = hbl ? plane[y + (i < down ? i : down)][x - 1] : ed->left[n];
  }
}

static TINY_TP_APART void get_edges(int p, int x, int y, int n, edges_t *ed) {
  const int ox = g_eox >= 0 ? g_eox : x, oy = g_eox >= 0 ? g_eoy : y;
#ifdef TINY_THREE_PRICE
  const int filter_type = smooth_neighbour(p, ox, oy);
#else
  const int filter_type = !p &&
      ((has_above(oy) && is_smooth_mode(E.mi_ymode[(oy >> 2) - 1][ox >> 2])) ||
       (has_left(ox) && is_smooth_mode(E.mi_ymode[oy >> 2][(ox >> 2) - 1])));
#endif
  get_prediction_edges(E.rec[p], x, y, n, 128, filter_type, ed, shift_x(p), shift_y(p));
}

// ---- intra edge filter / upsampling (spec 7.11.2.9-11; libaom av1_filter_intra_edge / av1_upsample_intra_edge)
static int edge_strength(int n, int delta, int type) {    // n: mean of the sides
  int d = abs(delta), wh = 2 * n, s = 0;
  if (!type) {
    if (wh <= 8) { if (d >= 56) s = 1; }
    else if (wh <= 16) { if (d >= 40) s = 1; }
    else if (wh <= 24) { if (d >= 8) s = 1; if (d >= 16) s = 2; if (d >= 32) s = 3; }
    else if (wh <= 32) { if (d >= 1) s = 1; if (d >= 4) s = 2; if (d >= 32) s = 3; }
    else if (d >= 1) s = 3;
  } else {
    if (wh <= 8) { if (d >= 40) s = 1; if (d >= 64) s = 2; }
    else if (wh <= 16) { if (d >= 20) s = 1; if (d >= 48) s = 2; }
    else if (wh <= 24) { if (d >= 4) s = 3; }
    else if (d >= 1) s = 3;
  }
  return s;
}
static int edge_upsample(int n, int delta, int type) { int d = abs(delta); return d && d < 40 && 2 * n <= (type ? 8 : 16); }
// p[0] (the adjusted corner) pads the left end and is kept; the other samples come straight from src.
static void edge_filter(int *p, const int *src, int sz, int strength) {
  WK(edge_px, sz);
  int e[136];
  e[1] = e[2] = p[0];
  memcpy(e + 3, src + 1, (sz - 1) * sizeof(int));
  e[sz + 2] = e[sz + 3] = src[sz - 1];
  // sz - 1 is one or two block widths, always a multiple of four.
  typedef int edge4 __attribute__((vector_size(16), aligned(4)));
  for (int i = 1; i < sz; i += 4) {
    const edge4 pair = *(const edge4 *)(e + i + 1) + *(const edge4 *)(e + i + 3);
    const edge4 center = *(const edge4 *)(e + i + 2);
    edge4 value;
    if (strength == 3) value = (*(const edge4 *)(e + i) + *(const edge4 *)(e + i + 4) + 2 * (pair + center) + 4) >> 3;
    else if (strength == 2) value = (5 * pair + 6 * center + 8) >> 4;
    else value = (pair + 2 * center + 2) >> 2;
    *(edge4 *)(p + i) = value;
  }
}
static void edge_up(int *p, int sz, int max_sample) {                      // p[-1..sz-1] -> p[-2..2sz-2]
  WK(edge_px, sz);
  int in[24];
  in[0] = in[1] = p[-1];
  for (int i = 0; i < sz; i++) in[i + 2] = p[i];
  in[sz + 2] = p[sz - 1];
  p[-2] = in[0];
#ifdef TINY_THREE_PRICE
  const v4i zero = {0, 0, 0, 0}, most = zero + max_sample;
  for (int i = 0; i < sz; i += 4) {   // sz is a multiple of four
    const v4i kept = *(const v4iu *)(in + i + 2);
    v4i s = (9 * (*(const v4iu *)(in + i + 1) + kept) - *(const v4iu *)(in + i) - *(const v4iu *)(in + i + 3) + 8) >> 4;
    s &= s > zero; s = (s & (s < most)) | (most & (s >= most));
    *(v4iu *)(p + 2 * i - 1) = __builtin_shufflevector(s, kept, 0, 4, 1, 5);
    *(v4iu *)(p + 2 * i + 3) = __builtin_shufflevector(s, kept, 2, 6, 3, 7);
  }
#else
  for (int i = 0; i < sz; i++) {
    int s = (-in[i] + 9 * in[i + 1] + 9 * in[i + 2] - in[i + 3] + 8) >> 4;
    p[2 * i - 1] = s < 0 ? 0 : s > max_sample ? max_sample : s;
    p[2 * i] = in[i + 2];
  }
#endif
}

static const uint16_t dr_deriv[90] = {0,0,0,1023,0,0,547,0,0,372,0,0,0,0,273,0,0,215,0,0,178,0,0,151,0,0,132,0,0,116,0,0,102,0,0,0,90,0,0,80,0,0,71,0,0,64,0,0,57,0,0,51,0,0,45,0,0,0,40,0,0,35,0,0,31,0,0,27,0,0,23,0,0,19,0,0,15,0,0,0,0,11,0,0,7,0,0,3,0,0};
static const uint8_t mode_angle[13] = {0, 90, 180, 45, 135, 113, 157, 203, 67, 0, 0, 0, 0};

static int is_directional(int m) { return m >= V_PRED && m <= D67_PRED; }

// Filtered / upsampled copy of one edge (side 0 above, 1 left) for a directional prediction, cached per block:
// the result depends only on (zone 2 or not, strength, upsampling), which the mode / angle-delta search repeats.
static int g_ec[2][16][136]; static unsigned g_ec_gen, g_ec_valid[2];
static TINY_TP_SIZE const int *dir_edge(const edges_t *ed, int side, int z2, int delta, int n, int max_sample) {
  const int *src = side ? ed->left : ed->above;
  const int mean = edge_mean(ed, n), corner = z2 && 2 * mean >= 24;
  int st = (side ? ed->hl : ed->ha) ? edge_strength(mean, delta, ed->ft) : 0, up = edge_upsample(mean, delta, ed->ft);
  if (!corner && !st && !up) return src + 1;
  if (g_ec_gen != ed->gen) { g_ec_gen = ed->gen; g_ec_valid[0] = g_ec_valid[1] = 0; }
  int key = z2 * 8 + st * 2 + up;
  SplitEdgeCache *const kept = ed->kept;
  int *buf = kept ? kept->samples[side][key] + 2 : g_ec[side][key] + 2;   // buf[-2..]
  const unsigned bit = 1u << key;
  if (!(g_ec_valid[side] & bit)) {
    g_ec_valid[side] |= bit;
    const int h = edge_height(ed, n), count = z2 ? (side ? h : n) : n + h;
    if (kept) {
      if (kept->valid[side] & bit) {
        // Charge the same work as the single-generation cache.
        if (st) WK(edge_px, count + 1);
        if (up) WK(edge_px, count);
        return buf;
      }
      kept->valid[side] |= bit;
    }
    buf[-1] = corner ? (ed->left[1] * 5 + ed->above[0] * 6 + ed->above[1] * 5 + 8) >> 4 : src[0];
    if (st) edge_filter(buf - 1, src, count + 1, st);
    else memcpy(buf, src + 1, count * sizeof(int));
    if (up) edge_up(buf, count, max_sample);
  }
  return buf;
}

template<typename Sample>
static inline void fill_prediction(Sample *dst, int count, int value) {
  if (sizeof *dst == 1) {
    memset(dst, value, count);
  } else {
    int i = 0;
#ifdef __wasm_simd128__
    const v128_t samples = wasm_i16x8_splat(value);
    for (; i + 8 <= count; i += 8) wasm_v128_store(dst + i, samples);
#endif
    for (; i < count; i++) dst[i] = value;
  }
}

// Directional zones 1-3 from (possibly filtered / upsampled) edges a[-2..], l[-2..]. Inlined with constant ua / ul so the
// common no-upsampling case keeps plain shifts.
template<typename Sample>
static inline __attribute__((always_inline)) void dr_zones(const int *a, const int *l, int n, int h, int angle, int dx, int dy, int ua, int ul, Sample *dst) {
  if (angle == 45 || angle == 135) {   // zero fractional shift and never upsampled
    Sample line[129];
    if (angle == 45) for (int i = 0; i < n + h; ++i) line[i] = (Sample)a[i];
    else {
      if (h == n) for (int i = 0; i < n; ++i) { line[n - 1 - i] = (Sample)l[i]; line[n + 1 + i] = (Sample)a[i]; }
      else {
        for (int i = 0; i < h; ++i) line[h - 1 - i] = (Sample)l[i];
        for (int i = 0; i < n; ++i) line[h + 1 + i] = (Sample)a[i];
      }
      line[h] = (Sample)a[-1];
    }
    if (angle == 45) line[n + h] = line[n + h - 1];
    for (int r = 0; r < h; ++r) memcpy(dst + r * n, line + (angle == 45 ? r + 1 : h - r), n * sizeof *dst);
    return;
  }
  if (angle < 90) {                     // z1: above row, going right
    const int maxbx = (n + h - 1) << ua, fb = 6 - ua, inc = 1 << ua;
    for (int r = 0; r < h; r++) {
      const int pos = (r + 1) * dx;
      const int shift = ((pos << ua) & 63) >> 1;
      int base = pos >> fb;
      int count = (maxbx - base + inc - 1) >> ua;
      count = count < 0 ? 0 : count > n ? n : count;
      Sample *row = dst + r * n;
      for (int c = 0; c < count; c++, base += inc)
        row[c] = ((a[base] * (32 - shift) + a[base + 1] * shift + 16) >> 5);
      if (count < n) fill_prediction(row + count, n - count, a[maxbx]);
    }
  } else if (angle < 180) {             // z2: both edges
    const int fbx = 6 - ua, fby = 6 - ul, inc = 1 << ua;
    for (int r = 0; r < h; r++) {
      Sample *row = dst + r * n;
      const int edge_distance = (r + 1) * dx;
      // Above is usable when c * 64 - edge_distance >= -64.
      int left_count = (edge_distance - 1) >> 6;
      if (left_count > n) left_count = n;
      int pos_y = (r << 6) - dy;
      for (int c = 0; c < left_count; ++c, pos_y -= dy) {
        const int base = pos_y >> fby;
        const int shift = ((pos_y * (1 << ul)) & 63) >> 1;
        row[c] = ((l[base] * (32 - shift) + l[base + 1] * shift + 16) >> 5);
      }
      const int pos_x = (left_count << 6) - edge_distance;
      const int shift = ((pos_x * inc) & 63) >> 1;
      int base = pos_x >> fbx;
      for (int c = left_count; c < n; ++c, base += inc)
        row[c] = ((a[base] * (32 - shift) + a[base + 1] * shift + 16) >> 5);
    }
  } else {                              // z3: left column, going down
#ifdef __wasm_simd128__
    if (!ul && dy < 64) {
      // Interpolate four rows at once and write a transposed 4-column group.
      for (int c = 0; c < n; c += 4) {
        const int *start[4];
        v128_t weight[4];
        for (int k = 0; k < 4; ++k) {
          const int pos = (c + k + 1) * dy;
          start[k] = l + (pos >> 6);
          weight[k] = wasm_i32x4_splat((pos & 63) >> 1);
        }
        for (int r = 0; r < h; r += 4) {
          v128_t col[4];
          for (int k = 0; k < 4; ++k) {
            const int *edge = start[k] + r;
            const v128_t first = wasm_v128_load(edge);
            const v128_t next = wasm_v128_load(edge + 1);
            col[k] = wasm_i32x4_add(first, wasm_i32x4_shr(
                wasm_i32x4_add(wasm_i32x4_mul(wasm_i32x4_sub(next, first), weight[k]),
                               wasm_i32x4_splat(16)), 5));
          }
          const v128_t left = wasm_i16x8_narrow_i32x4(col[0], col[1]);
          const v128_t right = wasm_i16x8_narrow_i32x4(col[2], col[3]);
          Sample *row = dst + r * n + c;
          if (sizeof *dst == 1) {
            const v128_t columns = wasm_u8x16_narrow_i16x8(left, right);
            const v128_t pixels = wasm_i8x16_shuffle(columns, columns,
                0,4,8,12,1,5,9,13,2,6,10,14,3,7,11,15);
            wasm_v128_store32_lane(row, pixels, 0);
            wasm_v128_store32_lane(row + n, pixels, 1);
            wasm_v128_store32_lane(row + 2 * n, pixels, 2);
            wasm_v128_store32_lane(row + 3 * n, pixels, 3);
          } else {
            const v128_t top = wasm_i16x8_shuffle(left, right, 0,4,8,12,1,5,9,13);
            const v128_t bottom = wasm_i16x8_shuffle(left, right, 2,6,10,14,3,7,11,15);
            wasm_v128_store64_lane(row, top, 0);
            wasm_v128_store64_lane(row + n, top, 1);
            wasm_v128_store64_lane(row + 2 * n, bottom, 0);
            wasm_v128_store64_lane(row + 3 * n, bottom, 1);
          }
        }
      }
      return;
    }
#endif
    int maxby = (n + h - 1) << ul, fb = 6 - ul, inc = 1 << ul;
    for (int c = 0; c < n; c++) {
      int pos = (c + 1) * dy, base = pos >> fb, sh = ((pos << ul) & 63) >> 1;
      int count = (maxby - base + inc - 1) >> ul;
      count = count < 0 ? 0 : count > h ? h : count;
      int r = 0;
      for (; r < count; r++, base += inc) {
        const int first = l[base];
        dst[r * n + c] = (first + (((l[base + 1] - first) * sh + 16) >> 5));
      }
      for (; r < h; r++) dst[r * n + c] = l[maxby];
    }
  }
}

#ifdef __wasm_simd128__
// 4x4 directional prediction: the two edge samples of every pixel and their weight depend on the direction and the
// upsampling alone, so they are worked out once.
struct Projection { uint8_t first[16], second[16], weight[16]; bool ready; };

static TINY_WASM_SIZE TINY_WASM_NOINLINE const Projection &projection_geometry(int mode, int delta, int angle, int dx, int dy, int ua, int ul) {
  static Projection tables[8][7][2][2];
  auto &table = tables[mode - V_PRED][delta + 3][ua][ul];
  if (table.ready) return table;
  for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c) {
    const bool mixed = angle > 90 && angle < 180;
    const int across = c * 64 - (r + 1) * dx;
    const bool left = angle > 180 || (mixed && across < -64);
    const int up = left ? ul : ua;
    const int pos = mixed ? (left ? r * 64 - (c + 1) * dy : across) :
                    left ? (c + 1) * dy + r * 64 : (r + 1) * dx + c * 64;
    const int base = pos >> (6 - up), last = 7 << up;
    const int origin = mixed ? (left ? 16 : 0) + 1 + up : 0;   // bytes 0-15: above, 16-31: left
    const int i = r * 4 + c;
    table.first[i] = origin + (!mixed && base >= last ? last : base);
    table.second[i] = origin + (!mixed && base >= last ? last : base + 1);
    table.weight[i] = ((pos * (1 << up)) & 63) >> 1;
  }
  table.ready = true;
  return table;
}

static inline v128_t packed_projection_edge(const int *edge, bool mixed, bool up) {
  if (mixed) {
    if (!up) {
      const auto values = wasm_i16x8_narrow_i32x4(wasm_v128_load(edge - 1), wasm_i32x4_splat(edge[3]));
      return wasm_u8x16_narrow_i16x8(values, values);
    }
    const auto first = wasm_i16x8_narrow_i32x4(wasm_v128_load(edge - 2), wasm_v128_load(edge + 2));
    return wasm_u8x16_narrow_i16x8(first, wasm_i16x8_splat(edge[6]));
  }
  const auto first = wasm_i16x8_narrow_i32x4(wasm_v128_load(edge), wasm_v128_load(edge + 4));
  if (!up) return wasm_u8x16_narrow_i16x8(first, first);
  const auto tail = wasm_v128_load32_lane(edge + 14, wasm_v128_load64_zero(edge + 12), 2);
  return wasm_u8x16_narrow_i16x8(first, wasm_i16x8_narrow_i32x4(wasm_v128_load(edge + 8), tail));
}

static TINY_WASM_NOINLINE void directional_projection(const int *a, const int *l, int mode, int delta,
                                            int angle, int dx, int dy, int ua, int ul, uint8_t *dst) {
  const bool mixed = angle > 90 && angle < 180;
  const auto &table = projection_geometry(mode, delta, angle, dx, dy, ua, ul);
  const v128_t edge = angle < 180 ? packed_projection_edge(a, mixed, ua) : packed_projection_edge(l, false, ul);
  const v128_t first_lookup = wasm_v128_load(table.first), second_lookup = wasm_v128_load(table.second);
  v128_t first = wasm_i8x16_swizzle(edge, first_lookup), second = wasm_i8x16_swizzle(edge, second_lookup);
  if (mixed) {   // a swizzle gives zero for indices outside its edge
    const v128_t left = packed_projection_edge(l, true, ul), offset = wasm_i8x16_splat(16);
    first = wasm_v128_or(first, wasm_i8x16_swizzle(left, wasm_i8x16_sub(first_lookup, offset)));
    second = wasm_v128_or(second, wasm_i8x16_swizzle(left, wasm_i8x16_sub(second_lookup, offset)));
  }
  const v128_t weights = wasm_v128_load(table.weight);
  const auto blend = [](v128_t a, v128_t b, v128_t w) {
    return wasm_i16x8_add(a, wasm_i16x8_q15mulr_sat(wasm_i16x8_sub(b, a), wasm_i16x8_shl(w, 10)));
  };
  wasm_v128_store(dst, wasm_u8x16_narrow_i16x8(
      blend(wasm_u16x8_extend_low_u8x16(first), wasm_u16x8_extend_low_u8x16(second), wasm_u16x8_extend_low_u8x16(weights)),
      blend(wasm_u16x8_extend_high_u8x16(first), wasm_u16x8_extend_high_u8x16(second), wasm_u16x8_extend_high_u8x16(weights))));
}
#endif

// Predicts an n x n block into dst (stride n).
static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst);
static void predict(int p, int x, int y, int n, int mode, int ad, uint8_t *dst) {
  edges_t ed;
  get_edges(p, x, y, n, &ed);
  predict_e(&ed, n, mode, ad, dst);
}
// Prediction math is shared between sample widths. SIMD stores pack the
// output to the selected width.
template<typename Sample>
static void predict_intra(const edges_t *ed, int n, int mode, int ad, int midpoint, int edge_filter_on, Sample *dst) {
  const int *above = ed->above, *left = ed->left;
  const int *A = above + 1, *L = left + 1;
  const int ha = ed->ha, hl = ed->hl;
  const int h = sizeof *dst == 1 ? edge_height(ed, n) : n;   // high bit depth: 4x4 without loss only
  WK(pred, 1); WK(pred_px, n * h);
  if (mode == DC_PRED) {
    const int lg = ilog2(n);
    int v;
#ifdef TINY_THREE_PRICE
    if (h != n) {
      const int count = (ha ? n : 0) + (hl ? h : 0);
      int s = count >> 1;
      if (ha) for (int i = 0; i < n; i++) s += A[i];
      if (hl) for (int i = 0; i < h; i++) s += L[i];
      v = count ? s / count : midpoint;
    } else
#endif
    if (ha && hl) { int s = n; for (int i = 0; i < n; i++) s += A[i] + L[i]; v = s >> (lg + 1); }
    else if (ha) { int s = n >> 1; for (int i = 0; i < n; i++) s += A[i]; v = s >> lg; }
    else if (hl) { int s = n >> 1; for (int i = 0; i < n; i++) s += L[i]; v = s >> lg; }
    else v = midpoint;
    fill_prediction(dst, n * h, v);
  } else if (mode == V_PRED && ad == 0) {
    for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c];
  } else if (mode == H_PRED && ad == 0) {
    for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r];
  } else if (mode == PAETH_PRED) {
    const int tl = ed->above[0];
#ifdef __wasm_simd128__
    v128_t corner = wasm_i32x4_splat(tl);
    for (int r = 0; r < h; r++) {
      v128_t side = wasm_i32x4_splat(L[r]);
      v128_t pa = wasm_i32x4_abs(wasm_i32x4_sub(side, corner));
      for (int c = 0; c < n; c += 4) {
        v128_t top = wasm_v128_load(A + c);
        v128_t pl = wasm_i32x4_abs(wasm_i32x4_sub(top, corner));
        v128_t pt = wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_add(top, side), wasm_i32x4_add(corner, corner)));
        v128_t choose_left = wasm_v128_and(wasm_i32x4_le(pl, pa), wasm_i32x4_le(pl, pt));
        v128_t value = wasm_v128_bitselect(side, wasm_v128_bitselect(top, corner, wasm_i32x4_le(pa, pt)), choose_left);
        v128_t narrow = wasm_i16x8_narrow_i32x4(value, value);
        if (sizeof *dst == 1)
          wasm_v128_store32_lane(dst + r * n + c, wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
        else
          wasm_v128_store64_lane(dst + r * n + c, narrow, 0);
      }
    }
#else
    for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) {
      int base = A[c] + L[r] - tl;
      int pl = abs(base - L[r]), pa = abs(base - A[c]), pt = abs(base - tl);
      dst[r * n + c] = (pl <= pa && pl <= pt) ? L[r] : (pa <= pt) ? A[c] : tl;
    }
#endif
  } else if (mode == SMOOTH_PRED) {
    const uint8_t *w = sm_w + n - 4, *down = sm_w + h - 4;
    int bl = L[h - 1], tr = A[n - 1];
    for (int r = 0; r < h; r++) {
      int hv = down[r], lh = L[r] - tr, bias = (256 - hv) * bl + 256 * tr + 256;
      for (int c = 0; c < n; c++) dst[r * n + c] = ((hv * A[c] + w[c] * lh + bias) >> 9);
    }
  } else if (mode == SMOOTH_V_PRED) {
    const uint8_t *w = sm_w + h - 4;
    int bl = L[h - 1];
    for (int r = 0; r < h; r++) {
      int hv = w[r], bias = (256 - hv) * bl + 128;
      for (int c = 0; c < n; c++) dst[r * n + c] = ((hv * A[c] + bias) >> 8);
    }
  } else if (mode == SMOOTH_H_PRED) {
    const uint8_t *w = sm_w + n - 4;
    int tr = A[n - 1], bias = 256 * tr + 128;
    for (int r = 0; r < h; r++) {
      int lh = L[r] - tr;
      for (int c = 0; c < n; c++) dst[r * n + c] = ((w[c] * lh + bias) >> 8);
    }
  } else {  // directional
    WK(pred_dir_px, n * h);
    int angle = mode_angle[mode] + 3 * ad;
    int dx = 0, dy = 0;
    if (angle < 90) dx = dr_deriv[angle];
    else if (angle > 90 && angle < 180) { dx = dr_deriv[180 - angle]; dy = dr_deriv[angle - 90]; }
    else if (angle > 180) dy = dr_deriv[270 - angle];
    if (angle == 90) { for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c]; return; }
    if (angle == 180) { for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r]; return; }
    int need_a = angle < 180, need_l = angle > 90;
    if ((!need_a && !hl) || (!need_l && !ha)) {          // libaom: the only needed edge is missing -> flat block
      fill_prediction(dst, n * h, need_l ? (ha ? A[0] : midpoint + 1) : (hl ? L[0] : midpoint - 1));
      return;
    }
    const int *a = above + 1, *l = left + 1;
    int ua = 0, ul = 0;
    if (edge_filter_on) {
      int z2 = need_a && need_l;
      const int mean = edge_mean(ed, n);
      if (need_a) { ua = edge_upsample(mean, angle - 90, ed->ft); a = dir_edge(ed, 0, z2, angle - 90, n, 2 * midpoint - 1); }
      if (need_l) { ul = edge_upsample(mean, angle - 180, ed->ft); l = dir_edge(ed, 1, z2, angle - 180, n, 2 * midpoint - 1); }
    }
#ifdef __wasm_simd128__
    if constexpr (sizeof(*dst) == 1) {
      if (n == 4 && h == 4) {
        directional_projection(a, l, mode, ad, angle, dx, dy, ua, ul, dst);
        return;
      }
    }
    if constexpr (sizeof(*dst) == 1) {
    }
#endif
#if defined(TINY_THREE_PRICE) && defined(__wasm_simd128__)
    if constexpr (sizeof(*dst) == 2) {   // 4x4 without angle, filter or upsampling: the same places and weights as for 8 bits
      const bool mixed = need_a && need_l;
      const auto &table = projection_geometry(mode, 0, angle, dx, dy, 0, 0);
      const auto pack = [&](const int *e) { return wasm_i16x8_narrow_i32x4(wasm_v128_load(e - mixed), wasm_v128_load(e - mixed + 4)); };
      const v128_t edge = pack(need_a ? a : l), side = pack(l);
      const auto take = [&](const uint8_t *places) {   // eight samples; a swizzle gives zero for places outside its edge
        const v128_t at = wasm_i8x16_shl(wasm_v128_load64_zero(places), 1), pair = wasm_i8x16_add(wasm_i8x16_shuffle(at, at,
            0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7), wasm_i16x8_splat(256));
        const v128_t top = wasm_i8x16_swizzle(edge, pair);
        return mixed ? wasm_v128_or(top, wasm_i8x16_swizzle(side, wasm_i8x16_sub(pair, wasm_i8x16_splat(32)))) : top;
      };
      for (int i = 0; i < 16; i += 8) {
        const v128_t first = take(table.first + i), weight = wasm_i16x8_shl(wasm_u16x8_load8x8(table.weight + i), 10);
        wasm_v128_store(dst + i, wasm_i16x8_add(first, wasm_i16x8_q15mulr_sat(wasm_i16x8_sub(take(table.second + i), first), weight)));
      }
      return;
    }
#endif
    if (ua | ul) dr_zones(a, l, n, h, angle, dx, dy, ua, ul, dst);
    else dr_zones(a, l, n, h, angle, dx, dy, 0, 0, dst);
  }
}


static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst) {
  predict_intra(ed, n, mode, ad, 128, g_ief_on, dst);
}// ================================================================ coefficient coding
static uint16_t scan_tab[4][1024];  // default (zig-zag) scan of each square transform size, filled by init_iscan
#ifdef __wasm_simd128__
static uint8_t scan4_bytes[16], coeff4_base_offsets[16], coeff4_br_offsets[16];
#endif
static uint16_t iscan_tab[4][1024];
// The scan position, padded level index and two context offsets fit
// in one word. A reverse scan needs all four for each nonzero level.
static uint32_t coeff_scan[4][1024];
static uint16_t lvq[36 * 36];  // Padded context levels, zero between calls.

static inline unsigned coeff_position(uint32_t info) { return info & 1023; }
static inline unsigned coeff_level_index(uint32_t info) { return (info >> 10) & 2047; }
static inline unsigned coeff_base_offset(uint32_t info) { return (info >> 21) & 31; }
static inline unsigned coeff_br_offset(uint32_t info) { return info >> 26; }

static inline void clear_coeff_contexts(const uint32_t *scan, int n, int eob) {
  const size_t stride = n + 4;
  if (eob > n * n / 4) memset(lvq, 0, stride * stride * sizeof(*lvq));
  else for (int c = 0; c < eob; ++c) lvq[coeff_level_index(scan[c])] = 0;
}

// Zero coefficients per context offset (0 / 1 / 6; the rest is 21) before each scan position, 16x16 and 32x32.
static uint16_t zero_run_base[2][1025][3];
static TINY_TP_SIZE void init_iscan(void) {
  // The default scans zig-zag over anti-diagonals; the context offset depends on min(row, 4) and min(col, 4) only.
  static const int8_t off[5][5] = {{0, 1, 6, 6, 21}, {1, 6, 6, 21, 21}, {6, 6, 21, 21, 21}, {6, 21, 21, 21, 21}, {21, 21, 21, 21, 21}};
  for (int t = 0; t < 4; t++) {
    int n = 4 << t, i = 0;
    for (int d = 0; d < 2 * n - 1; d++) for (int k = 0; k < n; k++) {
      int a = d & 1 ? d - k : k, b = d - a;
      if (a >= 0 && a < n && b >= 0 && b < n) scan_tab[t][i++] = (uint16_t)(a * n + b);
    }
  }
#ifdef __wasm_simd128__
  for (int i = 0; i < 16; i++) scan4_bytes[i] = (uint8_t)scan_tab[0][i];
#endif
  for (int t = 0; t < 4; t++) for (int i = 0; i < (16 << (2 * t)); i++) iscan_tab[t][scan_tab[t][i]] = (uint16_t)i;
  for (int t = 0; t < 4; t++) {
    int n = 4 << t, S_ = n + 4;
    for (int c = 0; c < n * n; c++) {
      int pos = scan_tab[t][c], row = pos & (n - 1), col = pos >> (t + 2);
      const unsigned index = col * S_ + row;
      const unsigned base = off[col < 4 ? col : 4][row < 4 ? row : 4];
      const unsigned br = pos == 0 ? 0 : (row < 2 && col < 2) ? 7 : 14;
      coeff_scan[t][c] = (unsigned)pos | index << 10 | base << 21 | br << 26;
      if (t >= 2) {
        uint16_t (*counts)[3] = zero_run_base[t - 2];
        counts[c + 1][0] = counts[c][0] + (base == 0);
        counts[c + 1][1] = counts[c][1] + (base == 1);
        counts[c + 1][2] = counts[c][2] + (base == 6);
      }
#ifdef __wasm_simd128__
      if (!t) {
        coeff4_base_offsets[pos] = (uint8_t)base;
        coeff4_br_offsets[pos] = (uint8_t)br;
      }
#endif
    }
  }
}
// Default CDFs, unpacked once from default_cdfs.h (written by gen/pack_cdfs.py, which holds the same model).
// A value is predicted from the row above in its field, or from the same row of the coefficient bucket before, moved by
// the difference of the entries to the left. The error's bit length (unary, adaptive, by the length before it), sign and
// lower bits go through a binary range coder. The three-price build predicts the share of what the entry to the left leaves,
// takes the length by the prediction's distance from the ends too, and the sign by the one before it.
static ModeCtx def_mc;
static CoefCtx def_cc[4];
struct CdfUnpacker {
#ifdef TINY_THREE_PRICE
  struct Bit { int p, seen; } length[16][4][16], empty[2], sign[3];   // p: chance of a 1 in 1/65536, less one half
#else
  struct Bit { int p, seen; } length[2][8][16], empty[2];   // p: chance of a 1 in 1/65536, less one half
#endif
  const uint8_t *in = packed_cdfs;
  uint32_t range = 0, code = 0;

  void refill() { while (range < 1u << 24) { range <<= 8; code = code << 8 | *in++; } }

  TINY_WASM_SIZE TINY_WASM_NOINLINE int bit(Bit &m) {
    refill();
    const uint32_t bound = (range >> 16) * (m.p + 32768);
    const int one = code < bound;
    if (one) range = bound; else { range -= bound; code -= bound; }
    m.p = clampi(m.p + (one * 65535 - 32768 - m.p) * 5 / (5 * m.seen + 8), 1024 - 32768, 64512 - 32768);
    m.seen += m.seen < 30;
    return one;
  }

  TINY_WASM_SIZE TINY_WASM_NOINLINE void rows(cdf_t *d, const uint16_t (*shape)[2], int fields, int bucket) {
    static const cdf_t none[17] = {};
    int was_empty = 0;
    for (int f = 0; f < fields; f++) for (int r = 0, w = shape[f][1]; r < shape[f][0]; r++, d += w) {
      if ((was_empty = bit(empty[was_empty]))) continue;
      const cdf_t *near = bucket ? d - bucket : r ? d - w : none;
#ifdef TINY_THREE_PRICE
      for (int i = 0, last = 8, way = 0; i < w - 2; i++) {
        const int top = i ? d[i - 1] : 32768, of = i ? near[i - 1] : 32768, guess = of ? near[i] * top / of : top / 2;
        const int least = guess < top - guess ? guess : top - guess;
        Bit *const place = length[(i > 0) * 8 + ((32 - __builtin_clz(least | 1) & -(least > 0)) >> 1)][last >> 2];
        int size = 0;
        while (bit(place[size])) size++;
        last = size;
        if (!size) { way = 0; d[i] = cdf_t(guess); continue; }
        way = 1 + bit(sign[way]);
        refill();
        range >>= size - 1;
        const int low = int(code / range), error = low + (1 << size >> 1);
        code -= low * range;
        d[i] = cdf_t(way > 1 ? guess - error : guess + error);
      }
#else
      for (int i = 0, last = 8; i < w - 2; i++) {
        const int top = i ? d[i - 1] : 32768, guess = clampi(near[i] + (i ? top - near[i - 1] : 0), 0, top);
        int size = 0;
        while (bit(length[i > 0][last >> 1][size])) size++;
        last = size;
        // The size - 1 bits below the leading one, then the sign, all equally likely.
        refill();
        range >>= size;
        const int low = (int)(code / range), error = (low >> 1) + (1 << size >> 1);
        code -= low * range;
        d[i] = (cdf_t)(low & 1 ? guess - error : guess + error);
      }
#endif
    }
  }
};
static TINY_WASM_SIZE void unpack_cdfs(void) {
  CdfUnpacker u = {};
  for (int i = 0; i < 4; i++) u.code = u.code << 8 | *u.in++;
  u.range = ~0u;
  u.rows((cdf_t *)&def_mc, mode_shape, sizeof mode_shape / sizeof *mode_shape, 0);
  for (int b = 0; b < 4; b++)
    u.rows((cdf_t *)&def_cc[b], coef_shape, sizeof coef_shape / sizeof *coef_shape, b ? sizeof(CoefCtx) / sizeof(cdf_t) : 0);
}
static const uint16_t eob_start[12] = {0, 1, 2, 3, 5, 9, 17, 33, 65, 129, 257, 513};
static const uint8_t eob_bits[12] = {0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9};

static void write_golomb(sink_t *k, int level) {
  int x = level + 1, len = 0;
  for (int i = x; i; i >>= 1) len++;
  for (int i = 0; i < len - 1; i++) BIT(k, 0);
  for (int i = len - 1; i >= 0; i--) BIT(k, (x >> i) & 1);
}

// Blocks transformed along one axis only (V_DCT, H_DCT; 4x4 and 8x8). The scan runs across the lines of equal frequency,
// and both directions share their contexts once a coefficient is named by its frequency and its place on the line.
#ifdef TINY_THREE_PRICE
static inline bool line_type(int type) { return type >= TX_V_DCT; }
#else
static constexpr bool line_type(int) { return false; }
#endif
static inline int line_position(int c, int lg, int type) {
  return type == TX_H_DCT ? c : (c & ((1 << lg) - 1)) << lg | c >> lg;
}
#ifndef TINY_THREE_PRICE
// Codes one transform block's coefficients (tx class 2D). `lev` holds signed levels in libaom layout.
// Returns the entropy-context byte (cul_level | dc_sign << 3) for the neighbours.
static TINY_WASM_SIZE int code_txb_wr(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                       int skip_ctx, int dcs_ctx) {
  int t = lg - 2, pt = plane > 0, txs = t;
  int n = 1 << lg;
  CoefCtx *cc = &E.cc;
  S(k, cc->txb_skip[txs][skip_ctx], eob == 0, 2);
  if (eob == 0) return 0;
  WK(txb_coef, eob);
  if (plane == 0 && lg <= 4 && !E.lossless) {   // luma tx type (intra sets), lg 5 = DCT only
    int set = lg == 4 ? 2 : 1;
    // symbol index: DTT4_IDTX_1DDCT (<=8x8): DCT 1, IDTX 0; DTT4_IDTX (16x16): DCT 1, IDTX 0
    int o = lg == 4 ? 0 : 2;     // set 1 (<= 8x8): IDTX, DCT, V_DCT, H_DCT, ADST_ADST, ADST_DCT, DCT_ADST; set 2 (16x16): IDTX, DCT, ADST_ADST, ADST_DCT, DCT_ADST
    int sym = txtype == TX_IDTX ? 0 : txtype == TX_DCT ? 1 : txtype == TX_ADST_ADST ? 2 + o : txtype == TX_ADST_DCT ? 3 + o : 4 + o;
    int nsyms = lg == 4 ? 5 : 7;
    S(k, E.mc.intra_ext_tx[set][t][ymode], sym, nsyms);
  }
  int pt_tok = 1;
  while (pt_tok < 11 && eob >= eob_start[pt_tok + 1]) pt_tok++;
  int extra = eob - eob_start[pt_tok];
  switch (lg) {
    case 2: S(k, cc->eob16[pt][0], pt_tok - 1, 5); break;
    case 3: S(k, cc->eob64[pt][0], pt_tok - 1, 7); break;
    case 4: S(k, cc->eob256[pt][0], pt_tok - 1, 9); break;
    default: S(k, cc->eob1024[pt][0], pt_tok - 1, 11); break;
  }
  int nb = eob_bits[pt_tok];
  if (nb > 0) {
    int sh = nb - 1;
    S(k, cc->eob_extra[txs][pt][pt_tok - 3], (extra >> sh) & 1, 2);
    for (int i = 1; i < nb; i++) BIT(k, (extra >> (nb - 1 - i)) & 1);
  }
  const uint16_t *scan = scan_tab[t];
  const uint32_t *metadata = coeff_scan[t];
  const int stride = n + 4;
  for (int c = eob - 1; c >= 0; --c) {
    const unsigned info = metadata[c];
    const int level = abs(lev[coeff_position(info)]);
    const int base_level = level > 3 ? 3 : level;
    uint16_t *q = lvq + coeff_level_index(info);
    if (c == eob - 1) {
      const int ctx = c == 0 ? 0 : c <= (n * n) / 8 ? 1 : c <= (n * n) / 4 ? 2 : 3;
      S(k, cc->base_eob[txs][pt][ctx], base_level - 1, 3);
    } else {
      const int mag = (q[1] + q[stride] + q[stride + 1] + q[2] + q[2 * stride]) >> 12;
      const int rounded = (mag + 1) >> 1;
      const int ctx = c ? (rounded > 4 ? 4 : rounded) + coeff_base_offset(info) : 0;
      S(k, cc->base[txs][pt][ctx], base_level, 4);
    }
    if (level) {
      *q = (uint16_t)((level > 63 ? 63 : level) | (base_level << 12));
      if (level > 2) {
        int mag = (((q[1] + q[stride] + q[stride + 1]) & 0xfff) + 1) >> 1;
        const int ctx = (mag > 6 ? 6 : mag) + coeff_br_offset(info);
        cdf_t *cdf = cc->br[txs][pt][ctx];
        int base_range = level - 3;
        for (int idx = 0; idx < 12; idx += 3) {
          int kk = base_range - idx; if (kk > 3) kk = 3;
          S(k, cdf, kk, 4);
          if (kk < 3) break;
        }
      }
    }
  }
  clear_coeff_contexts(metadata, n, eob);
  int cul = 0;
  for (int c = 0; c < eob; c++) {
    int pos = scan[c], v = lev[pos], level = abs(v);
    cul += level;
    if (level) {
      if (c == 0) S(k, cc->dc_sign[pt][dcs_ctx], v < 0, 2); else BIT(k, v < 0);
      if (level > 14) write_golomb(k, level - 15);
    }
  }
  cul = cul > 7 ? 7 : cul;
  int dc = lev[0];
  cul |= (dc < 0 ? 1 : dc > 0 ? 2 : 0) << 3;
  return cul;
}
#endif

static const cdf_t *eob_cdf(int lg, int pt) {
  const CoefCtx *cc = &E.cc;
  return lg == 2 ? cc->eob16[pt][0] : lg == 3 ? cc->eob64[pt][0] : lg == 4 ? cc->eob256[pt][0] : cc->eob1024[pt][0];
}

// Cost (1/256 bit) of the end-of-block position (eob >= 1).
static int eob_cost(int lg, int pt, int eob) {
  const CoefCtx *cc = &E.cc;
  int pt_tok = eob < 3 ? eob : 33 - __builtin_clz(eob - 1), nb = eob_bits[pt_tok];
  const cdf_t *cd = eob_cdf(lg, pt);
  int c = sym_cost(cd, pt_tok - 1);
  if (nb > 0) c += sym_cost(cc->eob_extra[lg - 2][pt][pt_tok - 3], ((eob - eob_start[pt_tok]) >> (nb - 1)) & 1) + 256 * (nb - 1);
  return c;
}
// coeff_br symbols (+ Golomb remainder) of a level > 2; br_mag: its context magnitude from the packed level array (see code_txb_cost)
static int br_cost(const cdf_t *cdf, int level) {
  WK(br, 1);
  int c = 0;
  for (int i = 0, r = level - 3; i < 4; i++, r -= 3) { c += sym_cost(cdf, r > 3 ? 3 : r); if (r < 3) break; }
  if (level > 14) c += 256 * (2 * (32 - __builtin_clz(level - 14)) - 1);
  return c;
}
static inline int br_mag(const uint16_t *q, int S_) { int m = (((q[1] + q[S_] + q[S_ + 1]) & 0xfff) + 1) >> 1; return m > 6 ? 6 : m; }

// Cost of a non-empty block's txb_skip and transform type symbols.
static int txb_head(int plane, int lg, int txtype, int ymode, int skip_ctx) {
  int c = sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 0);
  if (plane == 0 && lg <= 4 && !E.lossless) {
    int set = lg == 4 ? 2 : 1, o = lg == 4 ? 0 : 2;
    int sym = line_type(txtype) ? txtype - 8 : txtype == TX_IDTX ? 0 : txtype == TX_DCT ? 1 : txtype == TX_ADST_ADST ? 2 + o : txtype == TX_ADST_DCT ? 3 + o : 4 + o;
    c += sym_cost(E.mc.intra_ext_tx[set][lg - 2][ymode], sym);
  }
  return c;
}
// The write pass adapts CDFs after the superblock decision. Cache the
// decision costs lazily for each transform size and plane type.
typedef struct {
  uint16_t base[42][4];
  uint16_t last[4][3];
  uint16_t br[21][13];
  unsigned br_ready;
} rdoq_costs;
#ifdef TINY_THREE_PRICE
static rdoq_costs rdoq_tables[5][2];
#else
static rdoq_costs rdoq_tables[4][2];
#endif
static unsigned rdoq_tables_ready;

static rdoq_costs *rdoq_cost_table(int t, int pt) {
  rdoq_costs *costs = &rdoq_tables[t][pt];
  unsigned bit = 1u << (2 * t + pt);
  if (!(rdoq_tables_ready & bit)) {
    // The square scan uses offsets 0/1/6/21 with at most four added to a non-DC offset.
    for (int ctx = 0; ctx < 26; ctx = ctx == 10 ? 21 : ctx + 1)
      for (int i = 0; i < 4; i++) costs->base[ctx][i] = (uint16_t)sym_cost(E.cc.base[t][pt][ctx], i);
    for (int ctx = 0; ctx < 4; ctx++)
      for (int i = 0; i < 3; i++) costs->last[ctx][i] = (uint16_t)sym_cost(E.cc.base_eob[t][pt][ctx], i);
    costs->br_ready = 0;
    rdoq_tables_ready |= bit;
  }
  return costs;
}

static const uint16_t *rdoq_br_table(rdoq_costs *costs, const cdf_t *cdf, int ctx) {
  uint16_t *table = costs->br[ctx];
  unsigned bit = 1u << ctx;
  if (!(costs->br_ready & bit)) {
    int first = sym_cost(cdf, 0), second = sym_cost(cdf, 1);
    int third = sym_cost(cdf, 2), continuation = sym_cost(cdf, 3);
    for (int i = 0; i < 4; i++) {
      int cost = i * continuation;
      table[3 * i] = (uint16_t)(cost + first);
      table[3 * i + 1] = (uint16_t)(cost + second);
      table[3 * i + 2] = (uint16_t)(cost + third);
    }
    table[12] = (uint16_t)(4 * continuation);
    costs->br_ready |= bit;
  }
  return table;
}

static inline int rdoq_br_cost(const uint16_t *table, int level) {
  WK(br, 1);
  if (level <= 14) return table[level - 3];
  return table[12] + 256 * (2 * (32 - __builtin_clz(level - 14)) - 1);
}

#ifdef __wasm_simd128__
// Lossless WHT trials supply all 16 coefficients, with zeros beyond eob.
// Each context uses only neighbours later in the scan, so compute all contexts
// together without filling or clearing the scalar level buffer.
static TINY_WASM_NOINLINE int lossless_txb4_cost(sink_t *k, int plane, const int16_t *lev, int eob, int skip_ctx, int dcs_ctx) {
  static const uint8_t right[16] = {1, 2, 3, 16, 5, 6, 7, 16, 9, 10, 11, 16, 13, 14, 15, 16};
  static const uint8_t below[16] = {4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 16, 16, 16};
  static const uint8_t diagonal[16] = {5, 6, 7, 16, 9, 10, 11, 16, 13, 14, 15, 16, 16, 16, 16, 16};
  static const uint8_t right2[16] = {2, 3, 16, 16, 6, 7, 16, 16, 10, 11, 16, 16, 14, 15, 16, 16};
  static const uint8_t below2[16] = {8, 9, 10, 11, 12, 13, 14, 15, 16, 16, 16, 16, 16, 16, 16, 16};
  const v128_t a = wasm_i16x8_abs(wasm_v128_load(lev));
  const v128_t b = wasm_i16x8_abs(wasm_v128_load(lev + 8));
  const v128_t three = wasm_i16x8_splat(3), cap = wasm_i16x8_splat(63), one = wasm_i8x16_splat(1);
  const v128_t base = wasm_u8x16_narrow_i16x8(wasm_i16x8_min(a, three), wasm_i16x8_min(b, three));
  const v128_t br = wasm_u8x16_narrow_i16x8(wasm_i16x8_min(a, cap), wasm_i16x8_min(b, cap));
  const v128_t r = wasm_v128_load(right), d = wasm_v128_load(below), rd = wasm_v128_load(diagonal);
  v128_t base_mag = wasm_i8x16_add(wasm_i8x16_swizzle(base, r), wasm_i8x16_swizzle(base, d));
  base_mag = wasm_i8x16_add(base_mag, wasm_i8x16_swizzle(base, rd));
  base_mag = wasm_i8x16_add(base_mag, wasm_i8x16_swizzle(base, wasm_v128_load(right2)));
  base_mag = wasm_i8x16_add(base_mag, wasm_i8x16_swizzle(base, wasm_v128_load(below2)));
  base_mag = wasm_u8x16_min(wasm_u8x16_shr(wasm_i8x16_add(base_mag, one), 1), wasm_i8x16_splat(4));
  v128_t br_mag = wasm_i8x16_add(wasm_i8x16_swizzle(br, r), wasm_i8x16_swizzle(br, d));
  br_mag = wasm_i8x16_add(br_mag, wasm_i8x16_swizzle(br, rd));
  br_mag = wasm_u8x16_min(wasm_u8x16_shr(wasm_i8x16_add(br_mag, one), 1), wasm_i8x16_splat(6));
  uint8_t base_ctx[16], br_ctx[16];
  wasm_v128_store(base_ctx, wasm_i8x16_add(base_mag, wasm_v128_load(coeff4_base_offsets)));
  wasm_v128_store(br_ctx, wasm_i8x16_add(br_mag, wasm_v128_load(coeff4_br_offsets)));
  base_ctx[0] = 0;

#ifdef TINY_THREE_PRICE
  TP_WK(ll_price, 1);
#else
  WK(txb_cost, 1); WK(txb_coef, eob);
#endif
  const int pt = plane > 0;
  rdoq_costs *costs = rdoq_cost_table(0, pt);
  cdf_t (*br_cdf)[5] = E.cc.br[0][pt];
#ifdef TINY_THREE_PRICE
  const int last = scan4_bytes[eob - 1], last_level = abs(lev[last]);
  int cost = sym_cost(E.cc.txb_skip[0][skip_ctx], 0) + eob_cost(2, pt, eob);
  cost += costs->last[eob == 1 ? 0 : eob <= 3 ? 1 : eob <= 5 ? 2 : 3][(last_level > 3 ? 3 : last_level) - 1];
  static_assert(sizeof costs->base[0] == 4 * sizeof costs->base[0][0]);
  uint8_t place[16];   // in the table of the base costs
  wasm_v128_store(place, wasm_i8x16_add(base, wasm_i8x16_shl(wasm_v128_load(base_ctx), 2)));
  const uint16_t *const prices = (const uint16_t *)costs->base;
  for (int c = eob - 1; --c >= 0;) cost += prices[place[scan4_bytes[c]]];
  for (unsigned large = wasm_i8x16_bitmask(wasm_i8x16_eq(base, wasm_i8x16_splat(3))); large; large &= large - 1) {
    const int pos = __builtin_ctz(large), ctx = br_ctx[pos];
    cost += rdoq_br_cost(rdoq_br_table(costs, br_cdf[ctx], ctx), abs(lev[pos]));
  }
  const int nnz = __builtin_popcount(wasm_i8x16_bitmask(wasm_i8x16_gt(base, wasm_i8x16_splat(0))));
  const v128_t sums = wasm_u32x4_extadd_pairwise_u16x8(wasm_u16x8_extadd_pairwise_u8x16(br)), half = wasm_i64x2_add(sums, wasm_i64x2_shr(sums, 32));
  const int cul = wasm_i32x4_extract_lane(half, 0) + wasm_i32x4_extract_lane(half, 2);   // of levels up to 63: only up to 7 counts
#else
  int cul = 0, nnz = 0;
  int cost = sym_cost(E.cc.txb_skip[0][skip_ctx], 0) + eob_cost(2, pt, eob);
  for (int c = eob - 1; c >= 0; c--) {
    const int pos = scan4_bytes[c];
    const int level = abs(lev[pos]), capped = level > 3 ? 3 : level;
    if (c == eob - 1) {
      const int ctx = c == 0 ? 0 : c <= 2 ? 1 : c <= 4 ? 2 : 3;
      cost += costs->last[ctx][capped - 1];
    } else cost += costs->base[base_ctx[pos]][capped];
    cul += level;
    nnz += level != 0;
    if (level > 2) {
      const int ctx = br_ctx[pos];
      cost += rdoq_br_cost(rdoq_br_table(costs, br_cdf[ctx], ctx), level);
    }
  }
#endif
  const int dc = lev[0];
  cost += 256 * nnz;
  if (dc) cost += sym_cost(E.cc.dc_sign[pt][dcs_ctx], dc < 0) - 256;
  k->cost += cost;
  return (cul > 7 ? 7 : cul) | ((dc < 0 ? 1 : dc > 0 ? 2 : 0) << 3);
}
#endif

#ifdef TINY_THREE_PRICE
#include "txb.inc"
#endif

// Cost-only version of code_txb (no range coder): same symbols in the same order, accumulated in a local.
static TINY_WASM_NOINLINE int code_txb_cost(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                         int skip_ctx, int dcs_ctx) {
  int t = lg - 2, pt = plane > 0, txs = t;
  int n = 1 << lg;
  CoefCtx *cc = &E.cc;
  WK(txb_cost, 1); WK(txb_coef, eob);
  if (eob == 0) { k->cost += sym_cost(cc->txb_skip[txs][skip_ctx], 1); return 0; }
#ifdef TINY_THREE_PRICE
  if (line_type(txtype)) {
    float unused = 0; int cul = 0;
    WK(txb_coef, eob);
    k->cost += txb_head(plane, lg, txtype, ymode, skip_ctx) + coefficient_rate(const_cast<int16_t *>(lev), lg, lg, pt, txtype, eob, 0, 0, nullptr, nullptr, unused);
    for (int i = 0; i < n * n; ++i) cul += abs(lev[i]);
    if (lev[0]) k->cost += sym_cost(cc->dc_sign[pt][dcs_ctx], lev[0] < 0) - 256;
    return (cul > 7 ? 7 : cul) | (lev[0] < 0 ? 1 : lev[0] > 0 ? 2 : 0) << 3;
  }
#endif
  int cost = txb_head(plane, lg, txtype, ymode, skip_ctx) + eob_cost(lg, pt, eob);
  const uint32_t *metadata = coeff_scan[t];
  int S_ = n + 4;
  // Every context neighbour of a coefficient (right / below) comes later in the scan (checked for all four scans), so the level array
  // is filled on the fly while walking the scan backwards: only the non-zero levels are written.
  rdoq_costs *costs = rdoq_cost_table(t, pt);
  cdf_t (*br)[5] = cc->br[txs][pt];
  int cul = 0, nnz = 0;
  for (int c = eob - 1; c >= 0; c--) {
    const unsigned info = metadata[c], offset = coeff_level_index(info);
    int level = abs(lev[coeff_position(info)]);
    uint16_t *q = lvq + offset;
    int lc = level > 3 ? 3 : level;
    if (c == eob - 1) {
      int ctx = c == 0 ? 0 : c <= (n * n) / 8 ? 1 : c <= (n * n) / 4 ? 2 : 3;
      cost += costs->last[ctx][lc - 1];
    } else {
      int ctx = 0;
      if (c) {
        int mag = (q[1] + q[S_] + q[S_ + 1] + q[2] + q[2 * S_]) >> 12;
        ctx = ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + coeff_base_offset(info);
      }
      cost += costs->base[ctx][lc];
    }
    if (level) {
      cul += level; nnz++;
      *q = (uint16_t)((level > 63 ? 63 : level) | (lc << 12));
      if (level > 2) {
        const int ctx = br_mag(q, S_) + coeff_br_offset(info);
        cost += rdoq_br_cost(rdoq_br_table(costs, br[ctx], ctx), level);
      }
    }
  }
  clear_coeff_contexts(metadata, n, eob);
  int dc = lev[0];
  cost += 256 * nnz;                       // sign bits (the DC sign below is context coded instead of a raw bit)
  if (dc) cost += sym_cost(cc->dc_sign[pt][dcs_ctx], dc < 0) - 256;
  k->cost += cost;
  cul = cul > 7 ? 7 : cul;
  cul |= (dc < 0 ? 1 : dc > 0 ? 2 : 0) << 3;
  return cul;
}
static TINY_WASM_SIZE int code_txb(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                    int skip_ctx, int dcs_ctx) {
#ifdef TINY_THREE_PRICE
  if (k->rc) return code_coefficients(k, plane, lg, lg, lev, eob, txtype, ymode, skip_ctx, dcs_ctx);
#else
  if (k->rc) return code_txb_wr(k, plane, lg, lev, eob, txtype, ymode, skip_ctx, dcs_ctx);
#endif
#ifdef __wasm_simd128__
  if (E.lossless && lg == 2 && eob >= 8) return lossless_txb4_cost(k, plane, lev, eob, skip_ctx, dcs_ctx);
#endif
  return code_txb_cost(k, plane, lg, lev, eob, txtype, ymode, skip_ctx, dcs_ctx);
}
#ifndef TP_PALETTE_COVERAGE
#define TP_PALETTE_COVERAGE 0.75f   // the share of 16 samples that four colours must cover
#endif
// ================================================================ palette mode
// Palette blocks are n pixels wide; a block with sides of different length sets its height for the time its palettes are handled.
#ifdef TINY_THREE_PRICE
static int palette_height;
#define PALETTE_ROWS(n) (palette_height ? palette_height : (n))
#else
#define PALETTE_ROWS(n) (n)
#endif
static int ceil_log2i(int x) { return x < 2 ? 0 : 32 - __builtin_clz(x - 1); }
static void lit(sink_t *k, int v, int nbits) { for (int i = nbits - 1; i >= 0; i--) BIT(k, v >> i & 1); }
static void write_uniform(sink_t *k, int n, int v) {
  int l = 32 - __builtin_clz(n), m = (1 << l) - n;
  if (l == 0) return;
  if (v < m) lit(k, v, l - 1); else { lit(k, m + ((v - m) >> 1), l - 1); lit(k, (v - m) & 1, 1); }
}
static blk_t *blk_at(const uint8_t (*L)[MI], int x4, int y4) {
  if (x4 < SBX / 4) return &left_blocks[y4];
#ifdef TINY_THREE_PRICE
  if (L[y4][x4] & 128) return &rect_block(x4 * 4, y4 * 4, L[y4][x4]);
#endif
  return &E.bl[bl_index(L[y4][x4], x4 * 4, y4 * 4)];
}
template<typename Sample>
static void cache_add(Sample *c, int *n, int v) { if (*n > 0 && c[*n - 1] == v) return; c[(*n)++] = v; }

template<typename Sample>
static int merge_palette_cache(const Sample *ac, int an, const Sample *lc, int ln, Sample *cache) {
  int n = 0;
  int ai = 0, li = 0;
  while (an > 0 && ln > 0) {
    int va = ac[ai], vl = lc[li];
    if (vl < va) { cache_add(cache, &n, vl); li++; ln--; }
    else { cache_add(cache, &n, va); ai++; an--; if (vl == va) { li++; ln--; } }
  }
  while (an-- > 0) cache_add(cache, &n, ac[ai++]);
  while (ln-- > 0) cache_add(cache, &n, lc[li++]);
  return n;
}
// Merged, sorted cache of the left and above neighbors (within a superblock row).
static TINY_TP_SIZE int pal_cache(const uint8_t (*L)[MI], int x, int y, int plane, pal_sample_t *cache) {
  const int x4 = x >> 2, y4 = y >> 2, pl = plane != 0;
  const blk_t *above = sb_y(y) ? blk_at(L, x4, y4 - 1) : NULL;
  const blk_t *left = has_left(x) ? blk_at(L, x4 - 1, y4) : NULL;
  const pal_sample_t *ac = above ? above->pc + plane * 8 : NULL;
  const pal_sample_t *lc = left ? left->pc + plane * 8 : NULL;
  return merge_palette_cache(ac, above ? above->pn[pl] : 0, lc, left ? left->pn[pl] : 0, cache);
}
static int plane_cache(int plane, int x, int y, pal_sample_t *cache) {   // (x, y) in the plane
  return pal_cache(mi_lvl, plane ? SBX + (x - SBX) * (1 << ss_x) : x, plane ? SBY + (y - SBY) * (1 << ss_y) : y, plane, cache);
}
static void delta_colors(sink_t *k, const int *col, int num, int min_val, int depth) {
  if (num <= 0) return;
  lit(k, col[0], depth);
  if (num == 1) return;
  int d[8], maxd = 0;
  for (int i = 1; i < num; i++) { d[i - 1] = col[i] - col[i - 1]; if (d[i - 1] > maxd) maxd = d[i - 1]; }
  const int min_bits = depth - 3;
  int bits = ceil_log2i(maxd + 1 - min_val);
  if (bits < min_bits) bits = min_bits;
  int range = (1 << depth) - col[0] - min_val;
  lit(k, bits - min_bits, 2);
  for (int i = 0; i < num - 1; i++) {
    lit(k, d[i] - min_val, bits);
    range -= d[i];
    int b2 = ceil_log2i(range); if (b2 < bits) bits = b2;
  }
}
// cache flags + delta-coded remainder for a sorted colour list
template<typename Sample>
static TINY_TP_SIZE void pal_colors(sink_t *k, const Sample *cache, int nc, const Sample *col, int n, int min_val, int depth) {
  uint8_t found[16] = {0}; int in[8] = {0}, nin = 0, out[8], no = 0;
  // Both lists are sorted, so each cache position can advance one scan.
  int j = 0;
  for (int i = 0; i < nc && j < n; ++i) {
    const Sample value = cache[i];
    while (j < n && col[j] < value) ++j;
    if (j < n && col[j] == value) {
      in[j++] = 1; found[i] = 1; ++nin;
    }
  }
  for (int i = 0; i < n; i++) if (!in[i]) out[no++] = col[i];
  nin = 0;
  for (int i = 0; i < nc && nin < n; i++) { BIT(k, found[i]); nin += found[i]; }
  delta_colors(k, out, no, min_val, depth);
}
template<typename Sample>
static TINY_TP_SIZE void pal_colors_v(sink_t *k, const Sample *v, int n, int depth) {
  const int range = 1 << depth, min_bits = depth - 4;
  int maxd = 0, zero = 0;
  for (int i = 1; i < n; i++) {
    int a = abs(v[i] - v[i - 1]), d = a < range - a ? a : range - a;
    if (d > maxd) maxd = d;
    if (!d) zero++;
  }
  int bits = ceil_log2i(maxd + 1); if (bits < min_bits) bits = min_bits;
  if (2 + depth + (bits + 1) * (n - 1) - zero < depth * n) {
    BIT(k, 1); lit(k, bits - min_bits, 2); lit(k, v[0], depth);
    for (int i = 1; i < n; i++) {
      if (v[i] == v[i - 1]) { lit(k, 0, bits); continue; }
      int d = abs(v[i] - v[i - 1]), sg = v[i] < v[i - 1];
      if (d <= range - d) { lit(k, d, bits); BIT(k, sg); } else { lit(k, range - d, bits); BIT(k, !sg); }
    }
  } else { BIT(k, 0); for (int i = 0; i < n; i++) lit(k, v[i], depth); }
}
// Context and promoted index depend only on four three-bit palette indices.
static uint8_t pal_contexts[8][8][8][8];

static void init_pal_contexts(void) {
  static int ready;
  if (ready) return;
  for (int left = 0; left < 8; ++left) for (int top = 0; top < 8; ++top)
    for (int diagonal = 0; diagonal < 8; ++diagonal) {
      // Left and top contribute two votes each, and diagonal one.
      // Break ties by the lower palette index.
      int first, second = -1, third = -1, context;
      if (left == top) {
        first = left;
        if (diagonal == left) context = 4;
        else { second = diagonal; context = 3; }
      } else if (diagonal == left || diagonal == top) {
        first = diagonal;
        second = diagonal == left ? top : left;
        context = 2;
      } else {
        first = left < top ? left : top;
        second = left < top ? top : left;
        third = diagonal;
        context = 1;
      }
      int remaining = 1 + (second >= 0) + (third >= 0);
      for (int color = 0; color < 8; ++color) {
        const int index = color == first ? 0 : color == second ? 1 :
                          color == third ? 2 : remaining++;
        pal_contexts[left][top][diagonal][color] = uint8_t((context << 3) | index);
      }
    }
  ready = 1;
}

static inline int pal_promote(int current, int neighbor) {
  return current == neighbor ? 0 : current + (current < neighbor);
}

// Palette probabilities stay fixed while the current superblock is searched.
static unsigned pal_map_rates_ready;
static uint16_t pal_map_rates[2][7][5 * 8];

#ifdef __wasm_simd128__
static uint8_t binary_palette_rates[2][2][16];
#endif

static TINY_TP_SIZE TINY_TP_APART const uint16_t *pal_map_rate_table(int uv, int m, const cdf_t (*cdf)[9]) {
  const unsigned bit = 1u << (uv * 7 + m - 2);
  uint16_t *rates = pal_map_rates[uv][m - 2];
  if (!(pal_map_rates_ready & bit)) {
    for (int ctx = 0; ctx < 5; ctx++)
      for (int i = 0; i < m; i++) rates[ctx * 8 + i] = (uint16_t)sym_cost(cdf[ctx], i);
#ifdef __wasm_simd128__
    if (m == 2) {
      for (int i = 0; i < 16; i++) {
        const int code = pal_contexts[i & 1][(i >> 1) & 1][(i >> 2) & 1][i >> 3];
        const uint16_t rate = rates[code];
        binary_palette_rates[uv][0][i] = (uint8_t)rate;
        binary_palette_rates[uv][1][i] = (uint8_t)(rate >> 8);
      }
    }
#endif
    pal_map_rates_ready |= bit;
  }
  return rates;
}

#ifdef __wasm_simd128__
static inline v128_t binary_palette_indices(v128_t current, v128_t left,
                                            v128_t top, v128_t diagonal) {
  const v128_t row = wasm_v128_or(left, wasm_i16x8_shl(current, 3));
  const v128_t above = wasm_v128_or(wasm_i16x8_shl(top, 1), wasm_i16x8_shl(diagonal, 2));
  return wasm_v128_or(row, above);
}

static inline v128_t binary_palette_cost(v128_t low, v128_t high, v128_t indices) {
  const v128_t low_cost = wasm_u16x8_extadd_pairwise_u8x16(wasm_i8x16_swizzle(low, indices));
  const v128_t high_cost = wasm_u16x8_extadd_pairwise_u8x16(wasm_i8x16_swizzle(high, indices));
  return wasm_u32x4_extadd_pairwise_u16x8(wasm_i16x8_add(low_cost, wasm_i16x8_shl(high_cost, 8)));
}

static int binary_palette_interior_rate(const uint8_t (*rows)[FW], int x, int n, int uv) {
  const int height = PALETTE_ROWS(n);
  const v128_t low = wasm_v128_load(binary_palette_rates[uv][0]);
  const v128_t high = wasm_v128_load(binary_palette_rates[uv][1]);
  // An out-of-range index makes the swizzle return zero. The first
  // column is priced separately, as are the unused lanes for 8px maps.
  const v128_t unused = wasm_i64x2_make(16, n == 8 ? 0x1010101010101010LL : 0);
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 1; r < height; r++) {
    const uint8_t *row = rows[r] + x, *above = rows[r - 1] + x;
    const v128_t current = n == 8 ? wasm_v128_load64_zero(row) : wasm_v128_load(row);
    const v128_t top = n == 8 ? wasm_v128_load64_zero(above) : wasm_v128_load(above);
    const v128_t left = wasm_i8x16_shuffle(current, current, 15, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14);
    const v128_t diagonal = wasm_i8x16_shuffle(top, top, 15, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14);
    const v128_t indices = wasm_v128_or(binary_palette_indices(current, left, top, diagonal), unused);
    sum = wasm_i32x4_add(sum, binary_palette_cost(low, high, indices));
    for (int c = 16; c < n; c += 16) {
      const v128_t indices = binary_palette_indices(wasm_v128_load(row + c), wasm_v128_load(row + c - 1),
                                                    wasm_v128_load(above + c), wasm_v128_load(above + c - 1));
      sum = wasm_i32x4_add(sum, binary_palette_cost(low, high, indices));
    }
  }
  return wasm_i32x4_extract_lane(sum, 0) + wasm_i32x4_extract_lane(sum, 1) +
         wasm_i32x4_extract_lane(sum, 2) + wasm_i32x4_extract_lane(sum, 3);
}
#endif

#ifdef TINY_THREE_PRICE
// How often each symbol of a palette map occurs in each of the five contexts, eight entries a context.
static void palette_map_symbols(const uint8_t (*rows)[FW], int x, int n, int height, int m, int *seen) {
  memset(seen, 0, 5 * 8 * sizeof *seen);
  for (int c = x + 1; c < x + n; ++c) ++seen[pal_promote(rows[0][c], rows[0][c - 1])];
  for (int r = 1; r < height; ++r) ++seen[pal_promote(rows[r][x], rows[r - 1][x])];
#ifdef __wasm_simd128__
  if (m == 2) {   // the 16 patterns of an entry and its three neighbours, counted by symbol: contexts 2 to 4, common and rare
    const v128_t skip = n == 8 ? wasm_i64x2_make(0xff, -1) : wasm_i64x2_make(0xff, 0);
    int rare[3] = {}, all[3] = {};
    for (int r = 1; r < height; ++r) for (int c = 0; c < n; c += 16) {
      const uint8_t *row = rows[r] + x + c, *above = rows[r - 1] + x + c;
      const auto load = [&](const uint8_t *at) { return n == 8 ? wasm_v128_load64_zero(at) : wasm_v128_load(at); };
      const v128_t own = load(row), left = load(row - 1), top = load(above), diagonal = load(above - 1);
      const v128_t sides = wasm_i8x16_ne(left, top), corner = wasm_v128_andnot(wasm_i8x16_ne(diagonal, left), sides);
      // Where the sides differ, the diagonal's colour comes first, else the sides'.
      const v128_t first = wasm_v128_bitselect(diagonal, left, sides), odd = wasm_i8x16_ne(own, first);
      const v128_t off = c ? wasm_i32x4_splat(0) : skip;
      const unsigned valid = ~wasm_i8x16_bitmask(off) & 0xffff, two = wasm_i8x16_bitmask(sides) & valid,
                     three = wasm_i8x16_bitmask(corner) & valid, miss = wasm_i8x16_bitmask(odd) & valid;
      all[0] += __builtin_popcount(two); all[1] += __builtin_popcount(three); all[2] += __builtin_popcount(valid & ~two & ~three);
      rare[0] += __builtin_popcount(two & miss); rare[1] += __builtin_popcount(three & miss); rare[2] += __builtin_popcount(miss & ~two & ~three);
    }
    for (int i = 0; i < 3; ++i) { seen[8 * (i + 2)] += all[i] - rare[i]; seen[8 * (i + 2) + 1] += rare[i]; }
    return;
  }
#endif
  for (int r = 1; r < height; ++r) {
    const uint8_t *row = rows[r], *above = rows[r - 1];
    for (int c = x + 1; c < x + n; ++c) ++seen[pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]]];
  }
}
#endif
static uint64_t map_price_key[512];   // prices of 64x64 palette maps; kept from one image to the next
static int map_price[512];
#ifdef TINY_BENCH
extern "C" void tiny_bench_cold_start(void) { memset(map_price_key, 0, sizeof map_price_key); }
#endif
static void pal_map_code(sink_t *k, int uv, int x, int y, int n, int m) {
  const int height = PALETTE_ROWS(n);
  WK(pal_map_px, n * height);
  init_pal_contexts();
  const uint8_t (*rows)[FW] = E.pm[uv] + y;
  write_uniform(k, m, rows[0][x]);
  cdf_t (*cdf)[9] = uv ? E.mc.pal_uv_color[m - 2] : E.mc.pal_y_color[m - 2];
  if (!k->rc && n == 64) {
    // A 64x64 block is priced by prediction and mode bits alone, and its map is most of those bits. Over 4095
    // symbols the range coder's per-symbol CDF adaptation makes a flat map far cheaper than its first symbols'
    // probabilities say (frozen CDFs overcharged such maps by about a third and split them needlessly), so these
    // maps are priced as the coder codes them: same scan, same adaptation on a local copy. Smaller maps are
    // priced from their symbol counts below (three-price), or by the frozen CDFs. Identical maps recur (the same block priced again, flat
    // maps anywhere), so prices are cached by the map's content and the CDFs it starts from.
    uint64_t h = 0x9e3779b97f4a7c15ull * (uint64_t)(n * 16 + m * 2 + uv + 1);
    for (int i = 0; i < 5; i++)
      for (int s = 0; s <= m; s++) h = (h ^ cdf[i][s]) * 0xff51afd7ed558ccdull;   // entries and counter
    for (int r = 0; r < n; r++)
      for (int c = 0; c < n; c += 8) { uint64_t w; memcpy(&w, rows[r] + x + c, 8); h = (h ^ w) * 0xc4ceb9fe1a85ec53ull; h ^= h >> 29; }
    const int slot = (int)(h >> 55);
    if (map_price_key[slot] == h) { k->cost += map_price[slot]; return; }
    // Each context adapts only on its own symbols, so the map splits into five streams in scan order; each
    // stream is then replayed with its CDF in a register. lane 0 of the CDF holds the implicit 32768, lane
    // i + 1 entry i, lanes past m stay zero; adapt() moves lanes 1..s up and the rest down.
    static uint8_t codes[64 * 64], stream[5][64 * 64];
    for (int c = 1; c < n; c++) codes[c] = (uint8_t)pal_promote(rows[0][x + c], rows[0][x + c - 1]);
    for (int r = 1; r < n; r++) {
      const uint8_t *row = rows[r] + x, *above = rows[r - 1] + x;
      uint8_t *out = codes + r * 64;
      out[0] = (uint8_t)pal_promote(row[0], above[0]);
      for (int c = 1; c < n; c++) out[c] = pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]];
    }
    int len[5] = {0, 0, 0, 0, 0};
    for (int kk = 1; kk < 2 * n - 1; kk++) {
      const int j0 = kk < n - 1 ? kk : n - 1, j1 = kk - n + 1 > 0 ? kk - n + 1 : 0;
      const uint8_t *code = codes + (kk - j0) * 64 + j0;
      for (int j = j0; j >= j1; j--, code += 63) stream[*code >> 3][len[*code >> 3]++] = *code & 7;
    }
    typedef int16_t v8 __attribute__((vector_size(16)));
    typedef uint16_t v8u __attribute__((vector_size(16)));
    const v8 lane = {0, 1, 2, 3, 4, 5, 6, 7};
    const int base = 4 + (m > 3);
    int sum = 0;
    for (int ctx = 0; ctx < 5; ctx++) {
      const uint8_t *sym = stream[ctx];
      const int total = len[ctx];
      if (!total) continue;
      uint16_t w[16] __attribute__((aligned(16)));
      for (int s = 0; s < 16; s++) w[s] = !s ? 32768 : s < m ? cdf[ctx][s - 1] : 0;
      v8u v = *(v8u *)w;
      int cnt = cdf[ctx][m], i = 0;
      for (; i < total && cnt < 32; i++, cnt++) {   // the adaptation rate still changes with the count
        *(v8u *)w = v;
        const int s = sym[i], rate = base + (cnt >> 4);
        sum += cost_tab[(w[s] - w[s + 1] + 16) >> 5];
        const v8u up = (v8u)(lane <= (int16_t)s);
        v += (((32768 - v) >> rate) & up) - ((v >> rate) & ~up);
      }
      const int rate = base + 2;
      while (i < total) {   // a run of one symbol: its two bounding entries priced as scalars
        const int s = sym[i];
        *(v8u *)w = v;
        int hi = w[s], lo = w[s + 1];
        const v8u up = (v8u)(lane <= (int16_t)s);
        do {
          const int symbol_cost = cost_tab[(hi - lo + 16) >> 5], toward_high = (32768 - hi) >> rate, toward_low = lo >> rate;
          if (!(toward_high | toward_low)) {   // the nearest entries no longer move, so none does: the rest of the run costs the same each
            const int begin = i;
            while (++i < total && sym[i] == s) {}
            sum += (i - begin) * symbol_cost;
            break;
          }
          sum += symbol_cost; hi += toward_high; lo -= toward_low;
          v += (((32768 - v) >> rate) & up) - ((v >> rate) & ~up);
        } while (++i < total && sym[i] == s);
      }
    }
    map_price_key[slot] = h;
    map_price[slot] = sum;
    k->cost += sum;
    return;
  }
  if (!k->rc) {
    // Decision-time CDFs are fixed. Row order keeps reads contiguous and
    // produces the same integer sum as the range coder's diagonal scan.
#ifdef TINY_THREE_PRICE
    // The coder adapts to a map while it codes it, so tables that others taught badly make it dear only at first.
    // Priced as they stand, one noisy palette could price all later ones out of the picture. The excess over the map's own
    // entropy fades with the symbols of a context, and learning costs some bits. Fitted to replays: an error of 12 bits
    // instead of 74 on contexts of 256 symbols and more.
    // Luma only, and not in lossless files, whose trials are fitted to the plain price. Chroma maps priced so, or by an exact
    // replay, won blocks that made some pictures 1 to 2 % larger and gained nothing on average.
    const uint16_t *rates = pal_map_rate_table(uv, m, cdf);
    int seen[5 * 8];
    palette_map_symbols(rows, x, n, height, m, seen);
    float bits = 0;
    for (int ctx = 0; ctx < 5; ++ctx) {
      const int *of = seen + 8 * ctx, learnt = cdf[ctx][m];
      int total = 0, frozen = 0, own = 0;
      for (int i = 0; i < m; ++i) total += of[i], frozen += of[i] * rates[8 * ctx + i];
      if (!total) continue;
      if (E.lossless || uv) { bits += float(frozen); continue; }   // as the tables stand: see above
      for (int i = 0; i < m; ++i) if (of[i]) own += of[i] * cost_tab[(of[i] * 1024 + total / 2) / total];
      const float fade = 29 + 0.1f * float(learnt), excess = float(frozen > own ? frozen - own : 0);
      bits += float(own) + excess * fade / (fade + float(total)) + 0.247f * float((m - 1) * cost_tab[8 * 1024 / (8 + total)]);
    }
    k->cost += int(bits);
    return;
#else
    const uint16_t *costs = pal_map_rate_table(uv, m, cdf);
    int sum = 0;
    for (int c = x + 1; c < x + n; c++)
      sum += costs[pal_promote(rows[0][c], rows[0][c - 1])];
#ifdef __wasm_simd128__
    if (m == 2) {
      for (int r = 1; r < height; r++) sum += costs[pal_promote(rows[r][x], rows[r - 1][x])];
      k->cost += sum + binary_palette_interior_rate(rows, x, n, uv);
      return;
    }
#endif
    for (int r = 1; r < height; r++) {
      const uint8_t *row = rows[r], *above = rows[r - 1];
      sum += costs[pal_promote(row[x], above[x])];
      for (int c = x + 1; c < x + n; c++) {
        int code = pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]];
        sum += costs[code];
      }
    }
    k->cost += sum;
    return;
#endif
  }
  for (int kk = 1; kk < n + height - 1; kk++)
    for (int j = kk < n - 1 ? kk : n - 1; j >= (kk - height + 1 > 0 ? kk - height + 1 : 0); j--) {
      int r = kk - j, c = x + j;
      int code;
      if (!r) code = pal_promote(rows[0][c], rows[0][c - 1]);
      else if (!j) code = pal_promote(rows[r][c], rows[r - 1][c]);
      else code = pal_contexts[rows[r][c - 1]][rows[r - 1][c]][rows[r - 1][c - 1]][rows[r][c]];
      S(k, cdf[code >> 3], code & 7, m);
    }
}
static void pal_uv_entries(sink_t *k, int bctx, const pal_sample_t *cache, int nc,
                           const pal_sample_t *colors, int m) {
  S(k, E.mc.pal_uv_size[bctx], m - 2, 7);
  pal_colors(k, cache, nc, colors, m, 0, g_sample_depth);
  pal_colors_v(k, colors + 8, m, g_sample_depth);
}
// How many of the blocks above and to the left use a luma palette.
static TINY_TP_SIZE TINY_TP_APART int palette_context(const uint8_t (*L)[MI], int x, int y) {
  const int x4 = x >> 2, y4 = y >> 2;
  int ctx = 0;
  if (has_above(y)) ctx += sb_y(y) ? blk_at(L, x4, y4 - 1)->pn[0] > 0 : above_palette[x4];
  if (has_left(x)) ctx += blk_at(L, x4 - 1, y4)->pn[0] > 0;
  return ctx;
}
// palette syntax of one block: flags, sizes, colours (phase 0) and colour maps (phase 1)
static TINY_TP_SIZE void pal_info(sink_t *k, const uint8_t (*L)[MI], int x, int y, int n, const blk_t *b) {
#ifdef TINY_THREE_PRICE
  const int bctx = ilog2(n * PALETTE_ROWS(n)) - 6;   // blocks of 64 samples and more
  if (bctx < 0) return;
#else
  if (n < 8) return;
  const int bctx = 2 * (ilog2(n) - 3);
#endif
  if (b->ymode == DC_PRED) {
    S(k, E.mc.pal_y_mode[bctx][palette_context(L, x, y)], b->pn[0] > 0, 2);
    if (b->pn[0]) {
      S(k, E.mc.pal_y_size[bctx], b->pn[0] - 2, 7);
      pal_sample_t cache[16]; int nc = pal_cache(L, x, y, 0, cache);
      pal_colors(k, cache, nc, b->pc, b->pn[0], 1, g_sample_depth);
    }
  }
  if (!E.mono && has_chroma(x, y, n, PALETTE_ROWS(n)) && b->uvmode == DC_PRED) {
    S(k, E.mc.pal_uv_mode[b->pn[0] > 0], b->pn[1] > 0, 2);
    if (b->pn[1]) {
      pal_sample_t cache[16];
      const int nc = pal_cache(L, x, y, 1, cache);
      pal_uv_entries(k, bctx, cache, nc, b->pc + 8, b->pn[1]);
    }
  }
}
static int pal_log2tab[9] = {0, 0, 256, 406, 512, 594, 662, 720, 768};   // log2(m) in 1/256 bit
static TINY_TP_SIZE TINY_WASM_NOINLINE int palette_map_transitions(int uv, int x, int y, int n) {
  const int height = PALETTE_ROWS(n);
  int ch = 0;
  for (int r = 1; r < height; r++) {                    // row 0 and column 0 never count
    const uint8_t *row = &E.pm[uv][y + r][x], *up = row - FW;
#ifdef __wasm_simd128__
    // Count interior pixels that differ from both left and above.
    const v128_t first = n == 8 ? wasm_v128_load64_zero(row) : wasm_v128_load(row);
    const v128_t top = n == 8 ? wasm_v128_load64_zero(up) : wasm_v128_load(up);
    const v128_t left = wasm_i8x16_shuffle(first, first, 0, 0, 1, 2, 3, 4, 5, 6,
                                                         7, 8, 9, 10, 11, 12, 13, 14);
    // Omit column zero and, for 8x8 blocks, the unused lanes.
    const unsigned first_mask = n == 8 ? 0xfeu : 0xfffeu;
    const v128_t first_changes = wasm_v128_and(wasm_i8x16_ne(first, left), wasm_i8x16_ne(first, top));
    ch += __builtin_popcount(wasm_i8x16_bitmask(first_changes) & first_mask);
    for (int c = 16; c < n; c += 16) {
      const v128_t center = wasm_v128_load(row + c);
      const v128_t changes = wasm_v128_and(wasm_i8x16_ne(center, wasm_v128_load(row + c - 1)),
                                           wasm_i8x16_ne(center, wasm_v128_load(up + c)));
      ch += __builtin_popcount(wasm_i8x16_bitmask(changes));
    }
#else
    for (int c = 1; c < n; c++) ch += (row[c] != row[c - 1]) & (row[c] != up[c]);
#endif
  }
  return ch;
}

// decision-time estimate of a colour map
static void pal_map_est(sink_t *k, int uv, int x, int y, int n, int m) {
  const int height = PALETTE_ROWS(n);
  const int ch = palette_map_transitions(uv, x, y, n);
  k->cost += ch * 279 + (int)(ch * 1.455f * pal_log2tab[m]) + (n * height - ch) * 58 + 17 * 256;
}
static TINY_WASM_SIZE void pal_map(sink_t *k, int uv, int x, int y, int n, int m) {
  if (n < 8 || !m) return;
  if (E.settings->pf && !k->rc) pal_map_est(k, uv, x, y, n, m);
  else pal_map_code(k, uv, x, y, n, m);
}

// Save and restore palette maps between the frame stride and a packed block.
static TINY_WASM_NOINLINE void copy_palette_map(uint8_t *dst, int dst_stride, const uint8_t *src,
                                              int src_stride, int n) {
  const int height = PALETTE_ROWS(n);
  for (int row = 0; row < height; ++row)
    memcpy(dst + row * dst_stride, src + row * src_stride, n);
}

// The chroma map of the block at luma position (x, y).
static void chroma_pal_map(sink_t *k, int x, int y, int n, int m) {
#ifdef TINY_THREE_PRICE
  const int kept = palette_height;
  palette_height = PALETTE_ROWS(n) >> ss_y;
#endif
  pal_map(k, 1, plane_x(1, x), plane_y(1, y), n >> ss_x, m);
#ifdef TINY_THREE_PRICE
  palette_height = kept;
#endif
}
static void pal_maps(sink_t *k, int x, int y, int n, const blk_t *b) {
  pal_map(k, 0, x, y, n, b->pn[0]);
  chroma_pal_map(k, x, y, n, b->pn[1]);
}
// The map of a square block: kept beside the window and put back.
static TINY_TP_APART void keep_palette_map(uint8_t *map, int q, int x, int y, int n, bool restore) {
  uint8_t *const live = &E.pm[q][plane_y(q, y)][plane_x(q, x)];
  const int w = q ? n >> ss_x : n;
#ifdef TINY_THREE_PRICE
  palette_height = q ? n >> ss_y : 0;
#endif
  if (restore) copy_palette_map(live, FW, map, w, w); else copy_palette_map(map, w, live, FW, w);
#ifdef TINY_THREE_PRICE
  palette_height = 0;
#endif
}

// ---------------------------------------------------------------- encoder side
// Distinct (Y) or (U,V) values of the block with pixel counts; nu = 0 when too many to be worth a palette.
#ifdef TINY_THREE_PRICE
static int pu[128 + 64][2], pcnt[128 + 64], pnu, pnu_cur;   // the limit is checked after every row
#else
static int pu[128][2], pcnt[128], pnu, pnu_cur;
#endif
#ifdef TINY_WIDE_LOSSLESS
static uint8_t ptab[512 * 512];
#else
static uint8_t ptab[256 * 256];
#endif
static uint8_t pidx[64 * 64];             // unique-colour index of every pixel of the prepared block
static int ptag_uv = -1, ptag_x, ptag_y, ptag_n, ptag_limit;
static int palette_seed_count, palette_seed_index[8];
static int palette_seed_distance[128], palette_seed_weight[128];
template<int N = 4>
static int top_palette_count(const int *counts, unsigned distinct) {
  int top[N]{};
  for (unsigned i = 0; i < distinct; ++i) {
    int count = counts[i];
    for (int &value : top) {
      if (count > value) {
        const int previous = value;
        value = count;
        count = previous;
      }
    }
  }
  int sum = 0;
  for (int value : top) sum += value;
  return sum;
}

// Screen photo blocks on a regular 4x4 sample before building a full histogram.
static bool concentrated_palette_sample(int uv, int x, int y, int n, float coverage) {
  const int height = PALETTE_ROWS(n);
  unsigned colors[16], distinct = 0;
  int counts[16]{};
  const int stride = n / 4, down = height / 4;
#ifdef TINY_THREE_PRICE
  WK(pal_prep_px, 96);
#else
  WK(pal_prep_px, 16);
#endif
  for (int r = down / 2; r < height; r += down) {
    for (int c = stride / 2; c < n; c += stride) {
      unsigned color = E.src[uv ? 1 : 0][y + r][x + c];
      if (uv) color = (color << 8) | E.src[2][y + r][x + c];
      unsigned i = 0;
      while (i < distinct && colors[i] != color) ++i;
#ifdef TINY_THREE_PRICE
      if (i == distinct && distinct >= 4 + 16 * (1 - coverage)) return false;   // one more colour, and no four can cover enough of 16 samples
#endif
      if (i == distinct) colors[distinct++] = color;
      ++counts[i];
    }
  }
  return top_palette_count(counts, distinct) >= coverage * 16;
}

static inline int palette_slot(int uv, int chroma_re, int shift, int a, int b) {
  if (!uv) return a;
  // YCgCo-Re chroma occupies [257, 767]. GBR10 is 4 * byte plus
  // at most 3, so shifting recovers the original byte without collisions.
  return chroma_re ? (a - 256) * 512 + (b - 256) : ((a >> shift) << 8) | (b >> shift);
}

template<typename Sample>
static TINY_TP_SIZE TINY_TP_APART int pal_collect(const Sample (*source)[FH][FW], int uv, int x, int y, int n, int limit) {
  const int height = PALETTE_ROWS(n);
#ifndef TINY_THREE_PRICE
  WK(pal_prep_px, n * height);
#endif
  const int shift = sizeof(Sample) > 1 ? 2 : 0;
#ifdef TINY_WIDE_LOSSLESS
  const int chroma_re = shift && uv && wide_chroma_re;
#else
  const int chroma_re = 0;
#endif
  int nu = 0, ok = 1;
  if (!uv && n >= 8 && uniform(&source[0][y][x], n, PALETTE_ROWS(n))) {
    pu[0][0] = source[0][y][x]; pu[0][1] = 0;
    pcnt[0] = n * PALETTE_ROWS(n);
    memset(pidx, 0, n * PALETTE_ROWS(n));
    return 1;
  }
#ifdef TINY_THREE_PRICE
  // Whether a pixel's colour is new follows no pattern: no branch on it.
  memset(pcnt, 0, (limit + n) * sizeof *pcnt);
  int row = 0;
  for (; row < height && ok; ++row) {
    for (int c = 0; c < n; ++c) {
      const int a = source[uv ? 1 : 0][y + row][x + c], b = uv ? source[2][y + row][x + c] : 0;
      uint8_t *entry = &ptab[palette_slot(uv, chroma_re, shift, a, b)];
      const int known = *entry, t = known ? known : nu + 1;
      pu[nu][0] = a; pu[nu][1] = b;
      *entry = uint8_t(t);
      nu += !known;
      ++pcnt[t - 1];
      pidx[row * n + c] = uint8_t(t - 1);
    }
    ok = nu <= limit;
  }
  WK(pal_prep_px, n * row);
#else
  for (int r = 0; r < height && ok; r++) for (int c = 0; c < n; c++) {
    const int a = source[uv ? 1 : 0][y + r][x + c];
    const int b = uv ? source[2][y + r][x + c] : 0;
    uint8_t *entry = &ptab[palette_slot(uv, chroma_re, shift, a, b)];
    int t = *entry - 1;
    if (t < 0) {
      if (nu == limit) { ok = 0; break; }
      t = nu;
      *entry = (uint8_t)(nu + 1);
      pu[nu][0] = a;
      pu[nu][1] = b;
      pcnt[nu++] = 0;
    }
    pcnt[t]++;
    pidx[r * n + c] = (uint8_t)t;
  }
#endif
  // Clear the occupied entries even when the palette exceeded its limit.
  for (int i = 0; i < nu; i++) ptab[palette_slot(uv, chroma_re, shift, pu[i][0], pu[i][1])] = 0;
  return ok ? nu : 0;
}

#ifdef TINY_THREE_PRICE
static bool exact_palettes_only;   // of the lossless luma block at hand
#endif
static int pal_prep(int uv, int x, int y, int n) {
#ifndef TINY_THREE_PRICE   // there every palette is a priced trial, whatever the image
  if (PH(ph_pal)) {
#ifdef TINY_STATS
    if (E.settings->ph_pal >= 0) return 0;
#endif
    if (E.lossless || E.aux || !(E.settings->p4 > 0)) return 0;
  }
#endif
  // Where only exact luma palettes are allowed, the ninth color rules out the leaf.
#ifdef TINY_THREE_PRICE
  const int limit = !uv && E.lossless && (exact_palettes_only || !E.settings->llr || n > (4 << E.settings->llm)) ? 8 : 128;
#else
  const int limit = !uv && E.lossless && (!E.settings->llr || n > (4 << E.settings->llm)) ? 8 : 128;
#endif
  if (ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n && ptag_limit == limit) {
    pnu_cur = pnu;
    return pnu;
  }
  palette_seed_count = 0;
#ifndef TINY_THREE_PRICE
  if (PH(ph_pal) && !concentrated_palette_sample(uv, x, y, n, E.settings->p4)) {
    ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n; ptag_limit = limit;
    pnu = pnu_cur = 0;
    return 0;
  }
#endif
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10) pnu = pal_collect(wide_source, uv, x, y, n, limit);
  else
#endif
    pnu = pal_collect(E.src, uv, x, y, n, limit);
  pnu_cur = pnu;
  ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n; ptag_limit = limit;
  return pnu;
}
#ifdef __wasm_simd128__
// Integer midpoints define the nearest luma center. Keep original centroid
// order as the tie break, including when two centers have the same value.
static v128_t luma_cluster_limits(const int centers[8][2], int count, uint8_t order[8]) {
  unsigned sorted[8];
  for (int q = 0; q < count; q++) {
    unsigned key = ((unsigned)centers[q][0] << 3) | (unsigned)q;
    int i = q;
    while (i && sorted[i - 1] > key) { sorted[i] = sorted[i - 1]; i--; }
    sorted[i] = key;
  }
  int16_t limits[8];
  for (int i = 0; i < 8; i++) limits[i] = (1 << g_sample_depth) - 1;
  int n = 0, previous = -1;
  for (int q = 0; q < count; q++) {
    int value = sorted[q] >> 3;
    int original = sorted[q] & 7;
    if (value == previous) continue;
    if (n) {
      int sum = previous + value;
      limits[n - 1] = (int16_t)((sum >> 1) - ((sum & 1) == 0 && order[n - 1] > original));
    }
    order[n++] = (uint8_t)original;
    previous = value;
  }
  return wasm_v128_load(limits);
}
#endif

#ifdef TINY_CPP_FEEDBACK
static void prefer_cached_centers(int cen[8][2], const int sum[8][2], const int cnt[8],
                                  int m, int plane, float saved_bits) {
  pal_sample_t cache[16];
  const int cached = plane_cache(plane, ptag_x, ptag_y, cache);
  WK(pal_build_ops, cached * m);
  for (int q = 0; q < m && cached; ++q) {
    if (!cnt[q]) continue;
    const int original = cen[q][0];
    int best = original, best_error = 1 << 30;
    for (int j = 0; j < cached; ++j) {
      const int next = cache[j], delta = next - original;
      if (delta < -6 || delta > 6) continue;
      const int error = delta * (cnt[q] * (next + original) - 2 * sum[q][0]);
      if (error >= best_error) continue;
      bool duplicate = false;
      for (int i = 0; i < m; ++i) duplicate |= i != q && cen[i][0] == next;
      if (!duplicate) { best = next; best_error = error; }
    }
    if (best_error < saved_bits * E.lambda) cen[q][0] = best;
  }
}
#endif

#ifdef __wasm_simd128__
typedef struct { v128_t low, high; } uv_palette_lanes;

static inline uv_palette_lanes uv_lanes(const int16_t *pairs) {
  const uv_palette_lanes result = {wasm_v128_load(pairs), wasm_v128_load(pairs + 8)};
  return result;
}

static inline int nearest_uv_lanes(uv_palette_lanes centers, int u, int v) {
  // Each dot product sums the squared U and V differences for one center.
  const v128_t pair = wasm_i32x4_splat(u | (v << 16));
  const v128_t lo = wasm_i16x8_sub(pair, centers.low);
  const v128_t hi = wasm_i16x8_sub(pair, centers.high);
  const v128_t dl = wasm_i32x4_dot_i16x8(lo, lo);
  const v128_t dh = wasm_i32x4_dot_i16x8(hi, hi);
  v128_t minimum = wasm_i32x4_min(dl, dh);
  minimum = wasm_i32x4_min(minimum, wasm_i32x4_shuffle(minimum, minimum, 2, 3, 0, 1));
  minimum = wasm_i32x4_min(minimum, wasm_i32x4_shuffle(minimum, minimum, 1, 0, 3, 2));
  const unsigned ties = (unsigned)wasm_i32x4_bitmask(wasm_i32x4_eq(dl, minimum)) |
                        (unsigned)wasm_i32x4_bitmask(wasm_i32x4_eq(dh, minimum)) << 4;
  return __builtin_ctz(ties);
}
#endif

#ifdef TINY_THREE_PRICE
#define PALETTE_PAIR(uv) 1
#else
#define PALETTE_PAIR(uv) ((uv) ? 2 : 1)
#endif
// Builds a palette from the prepared distinct values. k = 0: exact colour set (<= 8 distinct),
// else weighted k-means with k clusters. Returns the number of colours (0 = unusable).
static int pal_build(int uv, int k, pal_sample_t *cols) {
  int nu = pnu, cen[8][2], m;
  if (nu < 2) {
    // AV1 palettes need at least two entries. An exact one-color
    // lossless palette gets one adjacent, unused entry.
    if (nu == 1 && !k && E.lossless) {
      const int max_sample = (1 << g_sample_depth) - 1;
      const int value = pu[0][0];
      cols[0] = value < max_sample ? value : max_sample - 1;
      cols[1] = cols[0] + 1;
      if (uv) cols[8] = cols[9] = pu[0][1];
      return 2;
    }
    return 0;
  }
  WK(pal_build_ops, nu);
  if (k == 0) {
    if (nu > 8) return 0;
    m = nu; for (int i = 0; i < m; i++) { cen[i][0] = pu[i][0]; cen[i][1] = pu[i][1]; }
  } else {
    if (nu <= k) return 0;
    m = k;
    // Each palette size uses a prefix of the same seed sequence.
    // Keep work estimates comparable to the existing feedback calibration.
    WK(pal_build_ops, nu * m * PALETTE_PAIR(uv));
    const int weighted = g_sample_depth > 8 && E.lossless;
    if (!palette_seed_count) {
      int first = 0;
      for (int i = 0; i < nu; i++) {
        if (pcnt[i] > pcnt[first]) first = i;
        palette_seed_distance[i] = 1 << 30;
        // Logarithmic weights favor frequent colors while still keeping distant colors.
        if (weighted) palette_seed_weight[i] = 32 - __builtin_clz((unsigned)pcnt[i]);
      }
      palette_seed_index[palette_seed_count++] = first;
    }
    while (palette_seed_count < m) {
      const int *last = pu[palette_seed_index[palette_seed_count - 1]];
      int best = 0, best_score = -1;
      for (int p = 0; p < nu; p++) {
        const int da = pu[p][0] - last[0], db = pu[p][1] - last[1];
        const int dist = da * da + db * db;
        if (dist < palette_seed_distance[p]) palette_seed_distance[p] = dist;
        const int score = weighted ? palette_seed_distance[p] * palette_seed_weight[p] : palette_seed_distance[p];
        if (score > best_score) { best_score = score; best = p; }
      }
      palette_seed_index[palette_seed_count++] = best;
    }
    for (int i = 0; i < m; i++) {
      const int *seed = pu[palette_seed_index[i]];
      cen[i][0] = seed[0];
      cen[i][1] = seed[1];
    }
    const int iterations = BLOCK_COUNT(pit, ptag_x, ptag_y, ilog2(ptag_n) - 2);
    for (int it = 0; it < iterations; it++) {
      WK(pal_build_ops, nu * m * PALETTE_PAIR(uv));
      int sum[8][2] = {{0}}, cnt[8] = {0};
      if (!uv) {
#ifdef __wasm_simd128__
        uint8_t order[8];
        v128_t limits = luma_cluster_limits(cen, m, order);
        for (int p = 0; p < nu; p++) {
          int a = pu[p][0];
          int match = wasm_i16x8_bitmask(wasm_i16x8_le(wasm_i16x8_splat(a), limits));
          int bi = order[__builtin_ctz((unsigned)match)];
          sum[bi][0] += a * pcnt[p]; cnt[bi] += pcnt[p];
        }
#else
        int c0[8]; for (int q = 0; q < m; q++) c0[q] = cen[q][0];
        for (int p = 0; p < nu; p++) {
          int bi = 0, bd = 1 << 30, a = pu[p][0];
          for (int q = 0; q < m; q++) { int d0 = a - c0[q], d = d0 * d0; if (d < bd) { bd = d; bi = q; } }
          sum[bi][0] += a * pcnt[p]; cnt[bi] += pcnt[p];
        }
#endif
        int same = 1;
        for (int q = 0; q < m; q++) if (cnt[q]) { int v = (sum[q][0] + cnt[q] / 2) / cnt[q]; same &= v == cen[q][0]; cen[q][0] = v; }
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_THREE_PRICE)
        if ((same || it + 1 == iterations) && E.budget_floor && ptag_n <= 16 &&
            (E.quality <= 44 || (E.quality >= 54 && E.quality <= 66) || E.quality >= 76))
          prefer_cached_centers(cen, sum, cnt, m, 0, E.quality <= 44 ? 5.0f : 8.0f);
#endif
        if (same) break;                             // centres fixed: every further iteration repeats this one
        continue;
      }
#ifdef __wasm_simd128__
      int16_t pairs[16];
      for (int q = 0; q < 8; q++) {
        pairs[2 * q] = (int16_t)(q < m ? cen[q][0] : 16384);
        pairs[2 * q + 1] = (int16_t)(q < m ? cen[q][1] : 16384);
      }
      const uv_palette_lanes centers = uv_lanes(pairs);
      for (int p = 0; p < nu; p++) {
        const int u = pu[p][0], v = pu[p][1];
        const int bi = nearest_uv_lanes(centers, u, v);
        sum[bi][0] += u * pcnt[p]; sum[bi][1] += v * pcnt[p]; cnt[bi] += pcnt[p];
      }
#else
      for (int p = 0; p < nu; p++) {
        int bi = 0, bd = 1 << 30;
        for (int q = 0; q < m; q++) { int d0 = pu[p][0] - cen[q][0], d1 = pu[p][1] - cen[q][1], d = d0 * d0 + d1 * d1; if (d < bd) { bd = d; bi = q; } }
        sum[bi][0] += pu[p][0] * pcnt[p]; sum[bi][1] += pu[p][1] * pcnt[p]; cnt[bi] += pcnt[p];
      }
#endif
      int same = 1;
      for (int q = 0; q < m; q++) if (cnt[q]) {
        int v0 = (sum[q][0] + cnt[q] / 2) / cnt[q], v1 = (sum[q][1] + cnt[q] / 2) / cnt[q];
        same &= v0 == cen[q][0] && v1 == cen[q][1]; cen[q][0] = v0; cen[q][1] = v1;
      }
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_THREE_PRICE)
      constexpr int cache_entry_bits = 6;
      if ((same || it + 1 == iterations) && E.budget_floor && E.quality >= 76 && ptag_n <= 16)
        prefer_cached_centers(cen, sum, cnt, m, 1, cache_entry_bits);
#endif
      if (same) break;                               // centres fixed: every further iteration repeats this one
    }
  }
  for (int i = 1; i < m; i++) {                      // sort by first component
    int a0 = cen[i][0], a1 = cen[i][1], j = i - 1;
    while (j >= 0 && (cen[j][0] > a0 || (cen[j][0] == a0 && cen[j][1] > a1))) { cen[j + 1][0] = cen[j][0]; cen[j + 1][1] = cen[j][1]; j--; }
    cen[j + 1][0] = a0; cen[j + 1][1] = a1;
  }
  int m2 = 0;
  // Lossless UV palettes can signal equal U values with different V values.
  // Preserve the 8-bit approximate search and allow equal U for wide centers.
  const int allow_equal_u = uv && E.lossless && (k == 0 || g_sample_depth > 8);
  for (int i = 0; i < m; i++) {
    int v0 = cen[i][0];
    if (!allow_equal_u && m2 && v0 <= cols[m2 - 1]) {
      v0 = cols[m2 - 1] + 1;
      if (v0 >= (1 << g_sample_depth)) continue;
    }
    cols[m2] = v0; if (uv) cols[8 + m2] = cen[i][1];
    m2++;
  }
  return m2 >= 2 ? m2 : 0;
}
static float pal_est;   // rough lower bound of the colour-map bits of the last pal_map_fill

static inline void update_palette_map_estimate(int uv, int x, int y, int n) {
  const int height = PALETTE_ROWS(n);
#ifdef TINY_THREE_PRICE
  if (E.aux && !E.lossless)   // the colour search prices maps exactly
#else
  if (!E.lossless)
#endif
    pal_est = palette_map_transitions(uv, x, y, n) * 1.0f + n * height * 0.03f;
}

// The prepared colours and their byte-sized indices are independent of sample width.
#ifndef TINY_WIDE_LOSSLESS
// Keep one emitted fill routine in the 8-bit module.
TINY_WASM_NOINLINE
#endif
static void pal_map_fill_prepared(int uv, int x, int y, int n, const pal_sample_t *cols, int m) {
  const int height = PALETTE_ROWS(n);
  uint8_t nb[128];
#ifdef __wasm_simd128__
  if (!uv) {
    // Sorted luma centers meet at their integer midpoints. A value
    // exactly at a midpoint belongs to the lower palette index.
    int16_t limit[8];
    for (int i = 0; i < 8; i++) limit[i] = (1 << g_sample_depth) - 1;
    for (int q = 1; q < m; ++q) limit[q - 1] = (cols[q - 1] + cols[q]) >> 1;
    const v128_t boundaries = wasm_v128_load(limit);
    for (int u = 0; u < pnu; ++u) {
      const v128_t color = wasm_i16x8_splat(pu[u][0]);
      nb[u] = (uint8_t)__builtin_popcount(wasm_i16x8_bitmask(wasm_i16x8_gt(color, boundaries)));
    }
  } else {
    int16_t pairs[16];
    for (int q = 0; q < 8; q++) {
      pairs[2 * q] = (int16_t)(q < m ? cols[q] : 16384);
      pairs[2 * q + 1] = (int16_t)(q < m ? cols[8 + q] : 16384);
    }
    const uv_palette_lanes centers = uv_lanes(pairs);
    for (int u = 0; u < pnu; u++) nb[u] = (uint8_t)nearest_uv_lanes(centers, pu[u][0], pu[u][1]);
  }
#else
  for (int u = 0; u < pnu; u++) {        // nearest colour once per distinct value
    int bi = 0, bd = 1 << 30;
    for (int q = 0; q < m; q++) {
      int d0 = pu[u][0] - cols[q], d1 = uv ? pu[u][1] - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    nb[u] = (uint8_t)bi;
  }
#endif
#ifdef __wasm_simd128__
  if (pnu <= 32) {
    const int use_high = pnu > 16;
    const int padded = use_high ? 32 : 16;
    memset(nb + pnu, 0, padded - pnu);
    const v128_t low = wasm_v128_load(nb);
    const v128_t high = use_high ? wasm_v128_load(nb + 16) : wasm_i8x16_splat(0);
    for (int r = 0; r < height; r++) {
      uint8_t *dst = &E.pm[uv][y + r][x];
      const uint8_t *src = pidx + r * n;
      const int step = n == 8 ? 8 : 16;
      for (int c = 0; c < n; c += step) {
        const v128_t indices = n == 8 ? wasm_v128_load64_zero(src + c) : wasm_v128_load(src + c);
        v128_t values = wasm_i8x16_swizzle(low, indices);
        if (use_high) {
          const v128_t next = wasm_i8x16_sub(indices, wasm_i8x16_splat(16));
          values = wasm_v128_or(values, wasm_i8x16_swizzle(high, next));
        }
        if (n == 8) wasm_v128_store64_lane(dst + c, values, 0);
        else wasm_v128_store(dst + c, values);
      }
    }
    update_palette_map_estimate(uv, x, y, n);
    return;
  }
#endif
  for (int r = 0; r < height; r++) {
    uint8_t *dst = &E.pm[uv][y + r][x];
    const uint8_t *src = pidx + r * n;
    for (int c = 0; c < n; c++) dst[c] = nb[src[c]];
  }
  update_palette_map_estimate(uv, x, y, n);
}

template<typename Sample>
static void pal_map_fill_samples(const Sample (*source)[FH][FW], int uv, int x, int y, int n,
                                 const pal_sample_t *cols, int m) {
  const int height = PALETTE_ROWS(n);
  int ch = 0;
  for (int r = 0; r < height; r++) for (int c = 0; c < n; c++) {
    int bi = 0, bd = 1 << 30;
    int a = source[uv ? 1 : 0][y + r][x + c], b = uv ? source[2][y + r][x + c] : 0;
    for (int q = 0; q < m; q++) {
      int d0 = a - cols[q], d1 = uv ? b - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    E.pm[uv][y + r][x + c] = (uint8_t)bi;
    if (!E.lossless && c && r && bi != E.pm[uv][y + r][x + c - 1] && bi != E.pm[uv][y + r - 1][x + c]) ch++;
  }
  if (!E.lossless) pal_est = ch * 1.0f + n * height * 0.03f;
}

static TINY_TP_SIZE void pal_map_fill(int uv, int x, int y, int n, const pal_sample_t *cols, int m) {
  const int height = PALETTE_ROWS(n);
#ifndef TINY_THREE_PRICE
  WK(pal_fill_px, n * height);
#endif
  if (pnu > 0 && ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n) {
#ifdef TINY_THREE_PRICE
    WK(pal_fill_px, (pnu <= 32 ? n * height / 4 : 3 * n * height / 2) >> !E.lossless);   // up to 32 colours are looked up 16 pixels at a time; lossless prices are fitted to the full count
#endif
    pal_map_fill_prepared(uv, x, y, n, cols, m);
    return;
  }
#ifdef TINY_THREE_PRICE
  WK(pal_fill_px, n * height);
#endif
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10) {
    pal_map_fill_samples(wide_source, uv, x, y, n, cols, m);
    return;
  }
#endif
  pal_map_fill_samples(E.src, uv, x, y, n, cols, m);
}
#ifdef TINY_THREE_PRICE
// ---- Luma palettes of every size (three-price colour frames).
// The block's distinct luma values, sorted, with running sums: any interval's pixel count, mean and squared
// error follow from two entries. Merging the two neighbouring intervals that add the least squared error, down
// from one per value, gives a starting palette of every size in one pass; a few nearest-colour rounds on the
// interval bounds then finish each size without looking at the pixels again.
struct PaletteSizes {
  int values, sorted[128], count[129], sum[129], square[129];
  uint32_t occupied[33];                              // the values, a bit each
  uint8_t before[33];                                 // how many of them the words before hold
  uint8_t seed[9][9];                                 // seed[m]: the m + 1 bounds of the m intervals

  // How many values are no larger than v.
  int rank(int v) const { const unsigned next = unsigned(v + 1); return before[next >> 5] + __builtin_popcount(occupied[next >> 5] & ((1u << (next & 31)) - 1)); }
  TINY_WASM_SIZE void prepare() {
    values = pnu;
    WK(pal_build_ops, 8 * pnu);
    const int groups = 1 << (g_sample_depth - 5);
    int weight[1024];
    memset(occupied, 0, sizeof occupied);
    for (int i = 0; i < pnu; ++i) {
      const unsigned value = pu[i][0];
      occupied[value >> 5] |= 1u << (value & 31);
      weight[value] = pcnt[i];
    }
    count[0] = sum[0] = square[0] = 0;
    int i = 0;
    for (int group = 0; group < groups; ++group) {
      before[group] = uint8_t(i);
      for (uint32_t remaining = occupied[group]; remaining; remaining &= remaining - 1, ++i) {
        const int value = 32 * group + __builtin_ctz(remaining), pixels = weight[value];
        sorted[i] = value;
        count[i + 1] = count[i] + pixels;
        sum[i + 1] = sum[i] + pixels * value;
        square[i + 1] = square[i] + pixels * value * value;
      }
    }
    before[groups] = uint8_t(i);
    if (pnu <= 8) for (int i = 0; i <= pnu; ++i) seed[pnu][i] = (uint8_t)i;
  }

  // Seeds the sizes down to the smallest whose squared error stays within the limit and returns that size, 9
  // when no palette of up to 8 colours does.
  TINY_WASM_SIZE int merge(float limit) {
    uint8_t bound[129 + 16];
    float cost[128 + 4];
    for (int i = 0; i <= pnu; ++i) bound[i] = (uint8_t)i;
    const auto merge_cost = [&](int i) {              // intervals i and i + 1
      const int a = bound[i], b = bound[i + 1], c = bound[i + 2];
      const float wa = float(count[b] - count[a]), wb = float(count[c] - count[b]);
      const float d = (sum[c] - sum[b]) / wb - (sum[b] - sum[a]) / wa;
      return d * d * (wa * wb / (wa + wb));
    };
    for (int i = 0; i + 1 < pnu; ++i) cost[i] = merge_cost(i);
    float error = 0;
    for (int m = pnu; m >= 2; --m) {
      if (m <= 8) memcpy(seed[m], bound, m + 1);
      if (m == 2) return 2;
      int best = 0;
#ifdef __wasm_simd128__
      cost[m - 1] = cost[m] = cost[m + 1] = 1e30f;    // a whole vector of them
      v128_t least = wasm_v128_load(cost);
      for (int i = 4; i + 1 < m; i += 4) least = wasm_f32x4_pmin(least, wasm_v128_load(cost + i));
      least = wasm_f32x4_pmin(least, wasm_i32x4_shuffle(least, least, 2, 3, 0, 1));
      least = wasm_f32x4_pmin(least, wasm_i32x4_shuffle(least, least, 1, 0, 3, 2));
      int same;
      while (!(same = wasm_i32x4_bitmask(wasm_f32x4_eq(least, wasm_v128_load(cost + best))))) best += 4;
      best += __builtin_ctz(same);
#else
      for (int i = 1; i + 1 < m; ++i) if (cost[i] < cost[best]) best = i;
#endif
      WK(pal_build_ops, 13 * m / 8 + 13);
      error += cost[best];
      if (error > limit) return m <= 8 ? m : 9;
#ifdef __wasm_simd128__
      for (int i = best + 1; i < m; i += 16) wasm_v128_store(bound + i, wasm_v128_load(bound + i + 1));
      for (int i = best; i + 2 < m; i += 4) wasm_v128_store(cost + i, wasm_v128_load(cost + i + 1));
#else
      for (int i = best + 1; i < m; ++i) bound[i] = bound[i + 1];
      for (int i = best; i + 2 < m; ++i) cost[i] = cost[i + 1];
#endif
      if (best) cost[best - 1] = merge_cost(best - 1);
      if (best + 2 < m) cost[best] = merge_cost(best);
    }
    return 2;
  }

  // The neighbours' colours this block uses, at most eight, the least used dropped first. Returns their number, 0 when
  // fewer than two are used, and the squared error in `error`.
  TINY_TP_SIZE int reuse(const pal_sample_t *cache, int cached, pal_sample_t *cols, int &error) const {
    int uses[16], m = cached;
    pal_sample_t colors[16];
    memcpy(colors, cache, sizeof colors);
    for (;;) {
      error = 0;
      for (int q = 0, a = 0, b; q < m; ++q, a = b) {
        b = q + 1 < m ? rank((colors[q] + colors[q + 1]) >> 1) : values;
        const int c = colors[q];
        uses[q] = count[b] - count[a];
        error += square[b] - square[a] - c * (2 * (sum[b] - sum[a]) - c * uses[q]);
      }
      WK(pal_build_ops, 6 * m);
      int least = 0;
      for (int q = 1; q < m; ++q) if (uses[q] < uses[least]) least = q;
      if (m <= 8 && uses[least]) break;
      if (--m < 2) return 0;
      for (int q = least; q < m; ++q) colors[q] = colors[q + 1];
    }
    memcpy(cols, colors, 8 * sizeof(pal_sample_t));
    return m;
  }

  // The palette of m colours: sets cols and returns its squared error; sets the map when that error
  // is below the limit.
  TINY_WASM_SIZE TINY_WASM_NOINLINE int build(int x, int y, int n, int m, float limit, int rounds, const pal_sample_t *cache, int cached,
            pal_sample_t *cols) const {
    int bound[9], center[8];
    for (int q = 0; q <= m; ++q) bound[q] = seed[m][q];
    WK(pal_build_ops, 24 * m);
    const auto assign = [&]() {                       // a value halfway between two colours takes the lower one
      for (int q = 1, i = 0; q < m; ++q) {
        const int limit = (center[q - 1] + center[q]) >> 1;
        const int below = rank(limit);
        if (below > i) i = below;
        bound[q] = i;
      }
    };
    for (int round = 0;; ++round) {
      bool same = round > 0;
      for (int q = 0; q < m; ++q) {
        const int w = count[bound[q + 1]] - count[bound[q]];
        if (!w) continue;
        const int c = (sum[bound[q + 1]] - sum[bound[q]] + w / 2) / w;
        same &= c == center[q];
        center[q] = c;
      }
      if (same || round == rounds) break;
      WK(pal_build_ops, 16 * m);
      assign();
    }
    // A colour of a neighbouring palette costs a flag instead of a coded value.
    if (cached) {
      WK(pal_build_ops, 2 * cached * m);
      const float saved = 6 * E.lambda;
      for (int q = 0; q < m; ++q) {
        const int w = count[bound[q + 1]] - count[bound[q]], s = sum[bound[q + 1]] - sum[bound[q]];
        const int own = center[q], low = q ? center[q - 1] : -1, high = q + 1 < m ? center[q + 1] : 256;
        int best = own, best_error = 1 << 30;
        for (int j = 0; j < cached; ++j) {
          const int c = cache[j];
          if (c <= low || c >= high) continue;
          const int error = (c - own) * (w * (c + own) - 2 * s);
          if (error < best_error) { best_error = error; best = c; }
        }
        if (best_error < saved) center[q] = best;
      }
    }
    assign();
    int error = 0;
    for (int q = 0; q < m; ++q) {
      const int a = bound[q], b = bound[q + 1], c = center[q];
      cols[q] = (pal_sample_t)c;
      error += square[b] - square[a] - c * (2 * (sum[b] - sum[a]) - c * (count[b] - count[a]));
    }
    if ((float)error < limit) pal_map_fill(0, x, y, n, cols, m);
    return error;
  }
};

// The exact price of a map, in bits.
static TINY_WASM_NOINLINE float palette_map_bits(int uv, int x, int y, int n, int m) {
  const int height = PALETTE_ROWS(n);
  sink_t map = {0, 0};
  WK(palette_rank_px, n * height);
  pal_map(&map, uv, x, y, n, m);
  return map.cost * (1.0f / 256);
}

// The price of a map entry and of the three entries it is context for.
static inline int palette_code(const uint8_t *at, int stride) {
  return pal_contexts[at[-1]][at[-stride]][at[-stride - 1]][at[0]];
}
static TINY_WASM_SIZE __attribute__((noinline)) int palette_edge_rate(const uint16_t *rates, const uint8_t *at, int stride,
                                                                      int r, int c, int n) {
  const int height = PALETTE_ROWS(n);
  int sum = 0;
  for (int i = 0; i < 4; ++i) {
    const int row = r + (i >> 1), column = c + (i & 1);
    if (row == height || column == n || !(row + column)) continue;
    const uint8_t *q = at + (i >> 1) * stride + (i & 1);
    sum += rates[!row ? pal_promote(q[0], q[-1]) : !column ? pal_promote(q[0], q[-stride]) : palette_code(q, stride)];
  }
  return sum;
}

// Lower a map's rate-distortion cost entry by entry: an entry takes the index of a neighbour where the bits
// that saves, in its own symbol and in the three it is context for, are worth more than the error it adds.
// Returns whether any entry changed. Works on a copy with a margin that repeats the outer entries, so every
// entry has four neighbours.
static TINY_WASM_NOINLINE bool smooth_palette_map(int uv, int x, int y, int n, const pal_sample_t *cols, int m, bool exact) {
  const int height = PALETTE_ROWS(n);
  init_pal_contexts();
  const uint16_t *rates = pal_map_rate_table(uv, m, uv ? E.mc.pal_uv_color[m - 2] : E.mc.pal_y_color[m - 2]);
  const int64_t lambda = int64_t(E.lambda * 4);        // in 1/1024 squared error per 1/256 bit
  if (exact) {
    // Every entry is free of error now: when even the closest two colours differ by more than four symbols can
    // ever cost, nothing can move.
    int dearest = 0, closest = 1 << 30;
    for (int i = 0; i < 40; ++i) if (i % 8 < m && rates[i] > dearest) dearest = rates[i];
    for (int i = 0; i < m; ++i) for (int j = 0; j < i; ++j) {
      const int d = cols[i] - cols[j], e = uv ? cols[8 + i] - cols[8 + j] : 0;
      if (d * d + e * e < closest) closest = d * d + e * e;
    }
    if (int64_t(closest) << 10 >= lambda * 4 * dearest) return false;
  }
  bool changed = false;
  constexpr int stride = 80;
  static uint8_t map[66 * stride];
  uint8_t *const first = map + stride + 8;
  for (int r = 0; r < height; ++r) {
    uint8_t *row = first + r * stride;
    memcpy(row, &E.pm[uv][y + r][x], n);
    row[-1] = row[0]; row[n] = row[n - 1];
  }
  memcpy(first - stride, first, n);
  memcpy(first + height * stride, first + (height - 1) * stride, n);
  unsigned looked = 0, tried = 0;
  for (int r = 0; r < height; ++r) for (int c0 = 0; c0 < n; c0 += 8) {
    uint8_t *at = first + r * stride + c0;
    const auto word = [](const uint8_t *from) { uint64_t w; memcpy(&w, from, 8); return w; };
    const uint64_t here = word(at);
    if (here == word(at - 1) && here == word(at + 1) && here == word(at - stride) && here == word(at + stride)) continue;
    for (int c = c0; c < c0 + 8; ++c, ++at) {
      const int own = *at, left = at[-1], up = at[-stride], right = at[1], down = at[stride];
      if (left == own && up == own && right == own && down == own) continue;
      ++looked;
      const auto rate = [&]() -> int {
        if (!r || !c || r + 1 == height || c + 1 == n) return palette_edge_rate(rates, at, stride, r, c, n);
        return rates[palette_code(at, stride)] + rates[palette_code(at + 1, stride)] +
               rates[palette_code(at + stride, stride)] + rates[palette_code(at + stride + 1, stride)];
      };
      const int a = E.src[uv ? 1 : 0][y + r][x + c], b = E.src[2][y + r][x + c];
      const auto error = [&](int q) {
        const int d = a - cols[q], e = uv ? b - cols[8 + q] : 0;
        return int64_t(d * d + e * e) << 10;
      };
      int64_t best = error(own) + lambda * rate();
      const int near[4] = {left, up, right, down};
      int chosen = own;
      for (int i = 0; i < 4; ++i) {
        const int q = near[i];
        if (q == own || (i && q == left) || (i > 1 && q == up) || (i > 2 && q == right)) continue;
        const int64_t added = error(q);
        if (added >= best) continue;                  // dearer than the entry now, before any bit
        ++tried;
        *at = (uint8_t)q;
        const int64_t cost = added + lambda * rate();
        if (cost < best) { best = cost; chosen = q; }
      }
      changed |= chosen != own;
      *at = (uint8_t)chosen;
    }
  }
  for (int r = 0; r < height; ++r) memcpy(&E.pm[uv][y + r][x], first + r * stride, n);
  WK(palette_smooth, n * height / 4 + 5 * looked + 4 * tried);
  return changed;
}


// Put each coded colour back on the mean of the pixels that now use it, or on a colour of a neighbouring
// block's palette where the flag that costs instead of a value outweighs the error.
static TINY_WASM_SIZE TINY_WASM_NOINLINE void recentre_palette(int uv, int x, int y, int n, pal_sample_t *cols, int m, const pal_sample_t *cache, int cached) {
  const int height = PALETTE_ROWS(n);
  int sum[2][8] = {}, count[8] = {};
  WK(sad_px, 5 * (1 + uv) * n * height / 2);
  for (int r = 0; r < height; ++r) {
    const uint8_t *map = &E.pm[uv][y + r][x], *from = &E.src[uv][y + r][x], *v = &E.src[2][y + r][x];
    for (int c = 0; c < n; ++c) { sum[0][map[c]] += from[c]; ++count[map[c]]; }
    if (uv) for (int c = 0; c < n; ++c) sum[1][map[c]] += v[c];
  }
  const float value_bits = 6 * E.lambda;
  for (int q = 0; q < m; ++q) if (count[q]) {
    const int low = q ? cols[q - 1] : -1, high = q + 1 < m ? cols[q + 1] : 256;
    int best = 0;
    float least = 0;
    for (int i = -2; i < cached; ++i) {               // the colour as it is, the mean, the neighbours' colours
      const int c = i == -2 ? cols[q] : i == -1 ? (sum[0][q] + count[q] / 2) / count[q] : cache[i];
      if (c <= low || c >= high) continue;
      float cost = (float)(c * (count[q] * c - 2 * sum[0][q])) + value_bits;
      for (int j = 0; j < cached; ++j) if (cache[j] == c) cost = (float)(c * (count[q] * c - 2 * sum[0][q]));
      if (i == -2 || cost < least) { least = cost; best = c; }
    }
    cols[q] = (pal_sample_t)best;
    if (uv) cols[8 + q] = (pal_sample_t)((sum[1][q] + count[q] / 2) / count[q]);
  }
}

static TINY_WASM_NOINLINE int chroma_palette_error(int x, int y, int n, const pal_sample_t *cols) {
  const int height = PALETTE_ROWS(n);
  int error = 0;
  for (int r = 0; r < height; ++r) for (int c = 0; c < n; ++c) {
    const int q = E.pm[1][y + r][x + c];
    const int du = E.src[1][y + r][x + c] - cols[q], dv = E.src[2][y + r][x + c] - cols[8 + q];
    error += du * du + dv * dv;
  }
  return error;
}
// How much of the prepared block its eight commonest colours cover, in eighths: the class of its search.
static TINY_WASM_NOINLINE TINY_WASM_SIZE int palette_search_class(int n) {
  if (pnu <= 8) return 7;
  WK(pal_build_ops, 4 * pnu);
  return top_palette_count<8>(pcnt, pnu) * 8 / (n * PALETTE_ROWS(n));
}
// The best palette of a prepared block, 0 when the map of none costs less than the limit. Palettes are ranked by squared
// error and exact map bits: the residual only moves cost from one to the other, so the order holds and the transform
// trial is needed for the best alone. `ranked`: that cost. The map is left in E.pm; finish_palette() completes the palette.
static bool best_palette_exact;
static TINY_WASM_SIZE TINY_WASM_NOINLINE int best_palette(int uv, int x, int y, int n, float limit, pal_sample_t *best_cols, float &ranked) {
  const int height = PALETTE_ROWS(n);
  static const uint8_t ks[8] = {0, 3, 5, 8, 4, 6, 2, 7};   // chroma: exact colours, then clusters; the last four when they pay
  static uint8_t best_map[64 * 64];
  static PaletteSizes sizes;
  pal_sample_t cache[16], cols[16] = {};
  const int cached = plane_cache(uv, x, y, cache);
  int best_m = 0, seen = 1, size = 0;
  float best = 1e30f;
  bool exact = false;
  const auto color_bits = [&](int m) {
    sink_t colors = {0, 0};
    WK(pal_build_ops, 2 * m * (cached + 4) << uv);
    pal_colors(&colors, cache, cached, cols, m, uv ? 0 : 1, 8);
    if (uv) pal_colors_v(&colors, cols + 8, m, 8);
    return colors.cost * (1.0f / 256);
  };
  if (!uv) sizes.prepare();
  LeafOffer size_offer(size_trial, 0, 0, x, y, 0); float before = 0;
  for (int i = 0;; ++i) {
    int m, error = 0;
    if (uv) {
      if (i == 4) {
        size_offer = LeafOffer(size_trial, best >= limit ? 0 : 1 + trial_class((tuning::three_price::log2_16(int64_t(limit)) - tuning::three_price::log2_16(int64_t(best))) >> 3), before = best < limit ? best : limit, x, y, n);
        if (E.aux || !tp_blocks.active || !size_offer.pays(x, y, n)) break;
      }
      if (i == 8) { size_offer.learn(before - best); break; }
      m = pal_build(1, ks[i], cols);
      if (seen >> m & 1) continue;
      seen |= 1 << m;
      pal_map_fill(1, x, y, n, cols, m);
    } else {
      // Luma: the exact palette first, which bounds what fewer colours may cost, then the sizes in rising order.
      if (i == 0 && pnu > 8) continue;
      if (i == 1) size = sizes.merge(2 * (2 * limit < best ? 2 * limit : best));
      m = i ? size++ : pnu;
      if (m > 8 || (i && m == pnu)) break;
      error = sizes.build(x, y, n, m, best, E.settings->pit, cache, i ? cached : 0, cols);
      if ((float)error >= best) continue;
    }
    float bits = E.lambda * palette_map_bits(uv, x, y, n, m);
    if (bits < best && bits < limit) bits += E.lambda * color_bits(m);   // the map alone may be too dear already
    if (bits >= best || bits >= limit) {
      if (uv || !i) continue;
      break;                                          // more colours cost more bits: no larger size can win
    }
    if (uv) {
      WK(sad_px, 2 * n * height);
      error = chroma_palette_error(x, y, n, cols);
    }
    if ((float)error + bits < best) {
      best = (float)error + bits; best_m = m; exact = !error;
      memcpy(best_cols, cols, (8 << uv) * sizeof(pal_sample_t));
      copy_palette_map(best_map, n, &E.pm[uv][y][x], FW, n);
    }
  }
  // Colours already in the neighbours' palettes are signalled in a bit each.
  if (!uv && cached >= 2) {
    int error;
    const int m = sizes.reuse(cache, cached, cols, error);
    if (m && (float)error < best) {
      pal_map_fill(0, x, y, n, cols, m);
      const float bits = E.lambda * (palette_map_bits(0, x, y, n, m) + color_bits(m));
      if ((float)error + bits < best && bits < limit) {
        best = (float)error + bits; best_m = m; exact = !error;
        memcpy(best_cols, cols, 8 * sizeof(pal_sample_t));
        copy_palette_map(best_map, n, &E.pm[0][y][x], FW, n);
      }
    }
  }
  if (best_m) copy_palette_map(&E.pm[uv][y][x], FW, best_map, n, n);
  best_palette_exact = exact; ranked = best;
  return best_m;
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void finish_palette(int uv, int x, int y, int n, pal_sample_t *cols, int m) {
  if (!smooth_palette_map(uv, x, y, n, cols, m, best_palette_exact) && best_palette_exact) return;
  pal_sample_t cache[16];
  const int cached = plane_cache(uv, x, y, cache);
  recentre_palette(uv, x, y, n, cols, m, cache, cached);
}
// What a byte saved in the block by a palette is worth in the file. A block above 8x8 that takes one stays whole and spares
// its parts the question, and where the blocks above and to the left use palettes, those to come reuse the colours.
// Measured at equal work on 104 tiles that no table was fitted to: 0.8 to 1.1, 1.5 to 2 and 1 to 2.5 do about as well.
static TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer palette_step(unsigned kind, int cls, float cost, int x, int y, int n) {
  LeafOffer offer(LeafTrial(kind), cls, cost, x, y, n);
  if (cost >= 1e29f) offer.trial = nullptr;   // nothing else codes the block: every step is taken, and none learns
  offer.weight = (n > 8 ? 2.0f : 1.0f) + 1.5f * palette_context(mi_lvl, x, y);
  offer.returns = &tp_palette_returns[kind < palette_search_trial ? kind - palette_trial : kind - palette_search_trial + 2][n > 8];
  return offer;
}
// The offer of a palette, before its colours are counted and again before the search. No palette costs less than about
// five bytes, and what is dear per pixel leaves more to win than its size says: luma by the root of that, chroma in proportion.
static TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer palette_offer_of(LeafTrial kind, int uv, int cls, float cost, int x, int y, int n) {
  LeafOffer offer = palette_step(kind + uv, cls, cost, x, y, n);
  float dear = offer.bytes / float(4 * n);
  dear = dear < 1.0f / 32 ? 1.0f / 32 : dear > 16 ? 16 : dear;
  offer.bytes = offer.bytes > 5 ? (offer.bytes - 5) * (uv ? dear : __builtin_sqrtf(dear)) : 0;
  return offer;
}
// Whether to smooth and code the ranked palette. The class: its cost over the block's, in quarter octaves from a half.
static TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer palette_code_offer(int uv, float ranked, float limit, float cost, int x, int y, int n) {
  const int64_t a = int64_t(ranked) + 1, b = int64_t(limit) + 1;
  return palette_step(palette_code_trial + uv, (tuning::three_price::log2_16(uint64_t(a)) - tuning::three_price::log2_16(uint64_t(b)) + 16) >> 2, cost, x, y, n);
}
#endif
template<typename Sample>
static TINY_TP_SIZE void pal_pred(int plane, int x, int y, int n, const blk_t *b, Sample *pred) {
  const int height = PALETTE_ROWS(n);
  const pal_sample_t *col = b->pc + plane * 8;
#if defined(__wasm_simd128__) && !defined(TINY_WIDE_LOSSLESS)
  if constexpr (sizeof(Sample) == 1) {
    if (n >= 8) {
      const v128_t colors = wasm_v128_load64_zero(col);
      for (int r = 0; r < height; ++r) {
        const uint8_t *map = &E.pm[plane != 0][y + r][x];
        if (n == 8) {
          const v128_t pixels = wasm_i8x16_swizzle(colors, wasm_v128_load64_zero(map));
          wasm_v128_store64_lane(pred + r * n, pixels, 0);
        } else {
          for (int c = 0; c < n; c += 16) {
            const v128_t pixels = wasm_i8x16_swizzle(colors, wasm_v128_load(map + c));
            wasm_v128_store(pred + r * n + c, pixels);
          }
        }
      }
      return;
    }
  }
#endif
  for (int r = 0; r < height; r++) for (int c = 0; c < n; c++) pred[r * n + c] = col[E.pm[plane != 0][y + r][x + c]];
}

// ================================================================ block coding (decision pass)
static const uint8_t intra_ctx[13] = {0, 1, 2, 3, 4, 4, 4, 4, 3, 0, 1, 2, 0};

// out[r*N + l] = (g) * sum_i in[r*rs + i*is] * M[i*ms + l], N compile-time, accumulated in increasing i (same rounding as the plain loops;
// adding the +-0 products the old code skipped never changes a sum that starts at +0).
typedef float v4u __attribute__((vector_size(16), aligned(4)));
#define MM_ROWS(N) \
static void mm_rows##N(const float *in, int rs, int is, const float *M, int ms, float *out, float g) { \
  for (int r = 0; r < N; r++) { \
    v4 acc[N / 4]; \
    for (int j = 0; j < N / 4; j++) acc[j] = (v4){0, 0, 0, 0}; \
    for (int i = 0; i < N; i++) { \
      float x = in[r * rs + i * is]; v4 xv = {x, x, x, x}; const v4u *m = (const v4u *)(M + i * ms); \
      for (int j = 0; j < N / 4; j++) acc[j] += xv * m[j]; \
    } \
    for (int j = 0; j < N / 4; j++) { if (g != 0.0f) acc[j] *= (v4){g, g, g, g}; *(v4u *)(out + r * N + 4 * j) = acc[j]; } \
  } \
}
MM_ROWS(4) MM_ROWS(8) MM_ROWS(16)

static const uint8_t mode_tx[13] = {TX_DCT, TX_ADST_DCT, TX_DCT_ADST, TX_DCT, TX_ADST_ADST, TX_ADST_DCT, TX_DCT_ADST, TX_DCT_ADST, TX_ADST_DCT,
                                    TX_ADST_ADST, TX_ADST_DCT, TX_DCT_ADST, TX_ADST_ADST};   // transform type implied by an intra mode
static int uv_txtype(int uvmode, int lg) { return uvmode == UV_CFL || lg >= 5 ? TX_DCT : mode_tx[uvmode]; }   // chroma: implied by the uv mode
static int g_ftx = -1;    // code_plane: force this transform type (chroma of a directional uv mode)

// residual -> coefficients, levels (libaom layout). Returns eob (in scan order).
static float q_err;      // squared coefficient-domain error of the last quantise() call
static float q_cf[32 * 32], q_st[2];   // its coefficients and (DC, AC) quantiser steps, for rdoq()
#ifdef TINY_THREE_PRICE
// Coefficient scale of a transform type: one axis of each kind for the line types.
static inline float transform_gain(int type, int t) {
  return line_type(type) ? __builtin_sqrtf(gain_id[t] * gain_dct[t]) : type == TX_IDTX ? gain_id[t] : gain_dct[t];
}
#endif
static int quantise(const float *res, int lg, int type, int16_t *lev, int dc_q, int ac_q) {
  int n = 1 << lg, t = lg - 2, eob = 0;
  WK(tx_px, n * n); WK(fmm_ops, type == TX_IDTX ? n * n : type == TX_DCT && lg >= 3 ? 0 : 2 * n * n * n);
  float *coef = q_cf;
  if (type == TX_IDTX) {
    float g = gain_id[t];
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) coef[c * n + r] = res[r * n + c] * g;
  } else if (type == TX_DCT && lg >= 3) {
    fdct2d_lee(res, lg, coef, gain_dct[t]);
  } else {
    float tmp[32 * 32];
    float g = gain_dct[t];
    int vadst = type == TX_ADST_DCT || type == TX_ADST_ADST, hadst = type == TX_DCT_ADST || type == TX_ADST_ADST;
    const float *Mh = hadst ? &admT[t][0][0] : &dctmT[t][0][0], *Mv = vadst ? &admT[t][0][0] : &dctmT[t][0][0];
    int msh = hadst ? 16 : 32, msv = vadst ? 16 : 32;
#ifdef TINY_THREE_PRICE
    if (line_type(type)) {   // the other axis passes through
      static float identity[64];
      for (int i = 0; i < 64; i += 9) identity[i] = 1;
      g = transform_gain(type, t);
      if (type == TX_V_DCT) { Mh = identity; msh = 8; } else { Mv = identity; msv = 8; }
    }
#endif
    // rows (horizontal transform): tmp[r][k] = sum_i res[r][i] * M[i][k]; columns (vertical): coef[k][l] = g * sum_r tmp[r][k] * M[r][l]
    switch (n) {
      case 4: mm_rows4(res, 4, 1, Mh, msh, tmp, 0); mm_rows4(tmp, 1, 4, Mv, msv, coef, g); break;
      case 8: mm_rows8(res, 8, 1, Mh, msh, tmp, 0); mm_rows8(tmp, 1, 8, Mv, msv, coef, g); break;
      default: mm_rows16(res, 16, 1, Mh, msh, tmp, 0); mm_rows16(tmp, 1, 16, Mv, msv, coef, g); break;
    }
  }
  int shift = lg == 5;
  const uint16_t *scan = scan_tab[t];
  float f5 = shift ? E.settings->f5 : 1.0f, rdc = 1.0f / (dc_q * f5), rac = 1.0f / (ac_q * f5), qdc = dc_q * f5, qac = ac_q * f5;
  (void)scan;
  float qe = 0, qr = E.settings->qr;
  q_st[0] = qdc; q_st[1] = qac;
  {   // DC
    float c0 = coef[0], a = c0 < 0 ? -c0 : c0;
    int l = (int)(a * rdc + qr);
    lev[0] = (int16_t)(c0 < 0 ? -l : l);
    float d = a - l * qdc; qe = d * d;
  }
  // Compute levels and squared errors in vector lanes. Accumulate errors in coefficient order to keep the exact rounding.
  const uint16_t *isc = iscan_tab[t];
  int nn = n * n, em = lev[0] ? 1 : 0;
  {
    typedef int v4i __attribute__((vector_size(16)));
    typedef short v4s __attribute__((vector_size(8), aligned(2)));
    typedef unsigned short v4us __attribute__((vector_size(8), aligned(2)));
    typedef float v4f_u __attribute__((vector_size(16), aligned(4)));
    v4 vrac = {rac, rac, rac, rac}, vqr = {qr, qr, qr, qr}, vqac = {qac, qac, qac, qac};
    v4i vem = {0, 0, 0, 0}, one = {1, 1, 1, 1};
    int p0 = 4;                                         // the first four (DC lane + 3) are handled with the DC lane masked out below
    {
      v4 c = *(const v4f_u *)coef, a = (v4)((v4i)c & 0x7fffffff);
      v4i l = __builtin_convertvector(a * vrac + vqr, v4i), sg = (v4i)c >> 31;
      v4i lv = (l ^ sg) - sg;
      v4s ls = __builtin_convertvector(lv, v4s);
      int16_t keep = lev[0]; *(v4s *)lev = ls; lev[0] = keep;
      v4 d = a - __builtin_convertvector(l, v4) * vqac;
      v4 error = d * d;
      qe += error[1]; qe += error[2]; qe += error[3];
      v4i m = (__builtin_convertvector(*(const v4us *)isc, v4i) + one) & (l != 0);
      m[0] = 0;                                         // DC was handled above
      vem = m;
    }
    for (int pos = p0; pos < nn; pos += 4) {
      v4 c = *(const v4f_u *)(coef + pos), a = (v4)((v4i)c & 0x7fffffff);
      v4i l = __builtin_convertvector(a * vrac + vqr, v4i), sg = (v4i)c >> 31;
      v4i lv = (l ^ sg) - sg;
      *(v4s *)(lev + pos) = __builtin_convertvector(lv, v4s);
      v4 d = a - __builtin_convertvector(l, v4) * vqac;
      v4 error = d * d;
      qe += error[0]; qe += error[1]; qe += error[2]; qe += error[3];
      v4i m = (__builtin_convertvector(*(const v4us *)(isc + pos), v4i) + one) & (l != 0);
      v4i gt = m > vem;
      vem = (m & gt) | (vem & ~gt);
    }
    for (int i = 0; i < 4; i++) em = vem[i] > em ? vem[i] : em;
  }
  q_err = qe;
  eob = em;
#ifdef TINY_THREE_PRICE
  if (line_type(type) && eob) for (eob = nn; !lev[line_position(eob - 1, lg, type)]; ) --eob;
#endif
  return eob;
}

// Rate-distortion optimised quantisation (greedy, after libaom's av1_optimize_txb): walks the levels of the last quantise() in reverse
// scan order and lowers a level by one where dist + lam * rate drops (CDF costs in the real contexts; the neighbours later in the scan
// are final), then moves the end of block back over up to P.rqe non-zero levels where that pays. lam: coefficient-domain squared error
// per 1/256 bit. Updates q_err; q_rate = estimated coefficient rate (eob, levels, signs; contexts of the walk).
static int q_rate;
static int eob_tab[4][2][24];
#ifndef TINY_THREE_PRICE
static uint8_t eob_index[1025];
#endif

static void init_eob_index(void) {
  for (int e = 1; e <= 1024; e++) {
    int token = e < 3 ? e : 33 - __builtin_clz(e - 1);
    int bits = eob_bits[token];
    int extra = bits ? ((e - eob_start[token]) >> (bits - 1)) & 1 : 0;
    eob_index[e] = (uint8_t)(2 * token + extra);
  }
}
static TINY_TP_SIZE void eob_tab_init(void) {
  rdoq_tables_ready = 0;
#ifdef TINY_THREE_PRICE
  memset(end_prices, 0, sizeof end_prices);
#endif
  for (int t = 0; t < 4; ++t) for (int pt = 0; pt < 2; ++pt) {
    const cdf_t *cdf = eob_cdf(t + 2, pt);
    int *table = eob_tab[t][pt];
    // The first two tokens have no extra bit and use only their even slots.
    table[2] = sym_cost(cdf, 0);
    table[4] = sym_cost(cdf, 1);
    for (int token = 3; token <= 2 * t + 5; ++token) {
      const cdf_t *extra = E.cc.eob_extra[t][pt][token - 3];
      const int prefix = sym_cost(cdf, token - 1) + 256 * (eob_bits[token] - 1);
      table[2 * token] = prefix + sym_cost(extra, 0);
      table[2 * token + 1] = prefix + sym_cost(extra, 1);
    }
  }
}
static inline int eob_c(int t, int pt, int e) {
  return eob_tab[t][pt][eob_index[e]];
}
// Precomputed zigzag offset counts price the zeros without walking them
// individually. Only the terminal unit level is present in their contexts.
static int zero_run_price(int t, int keep, int end, const rdoq_costs *cost) {
  const uint16_t (*prefix)[3] = zero_run_base[t - 2];
  const int dc = prefix[end][0] - prefix[keep][0];
  const int low = prefix[end][1] - prefix[keep][1];
  const int middle = prefix[end][2] - prefix[keep][2];
  const int high = end - keep - dc - low - middle;
  int price = dc * cost->base[0][0] + low * cost->base[1][0] +
      middle * cost->base[6][0] + high * cost->base[21][0];
  const int lg = t + 2, n = 1 << lg;
  const uint32_t *metadata = coeff_scan[t];
  const int terminal = coeff_position(metadata[end]);
  const int row = terminal & (n - 1), col = terminal >> lg;
  static constexpr int dr[5] = {1, 0, 1, 2, 0};
  static constexpr int dc_offset[5] = {0, 1, 1, 0, 2};
  for (int i = 0; i < 5; ++i) {
    const int r = row - dr[i], c = col - dc_offset[i];
    if (r < 0 || c < 0) continue;
    const int scan_index = iscan_tab[t][c * n + r];
    if (scan_index < keep) continue;
    const int base = coeff_base_offset(metadata[scan_index]);
    price += cost->base[base + 1][0] - cost->base[base][0];
  }
  return price;
}

static int rdoq(int16_t *lev, int lg, int pt, int eob, float lam, int tail_limit) {
  int t = lg - 2, n = 1 << lg, S_ = n + 4, nn = n * n;
  WK(rdoq_coef, eob);
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_STATS)
  prefix_rdoq_work += eob;
#endif
  if (eob == 1) {
    const int l = abs(lev[0]);
    const cdf_t *base = E.cc.base_eob[t][pt][0];
    const cdf_t *br = E.cc.br[t][pt][0];
    const int base_cost = sym_cost(base, (l > 3 ? 3 : l) - 1);
    int rate = base_cost + 256 + (l > 2 ? br_cost(br, l) : 0);
    if (l > 1) {
      const float a = __builtin_fabsf(q_cf[0]), step = q_st[0];
      const float error = a - l * step, delta = step * (step + 2 * error);
      if (l < 3 || delta < lam * 2048) {
        const int k = l - 1;
        const int candidate = (k < 3 ? sym_cost(base, k - 1) : base_cost) + 256 +
                              (k > 2 ? br_cost(br, k) : 0);
        if (delta + lam * (candidate - rate) < 0) {
          q_err += delta;
          rate = candidate;
          lev[0] = (int16_t)(lev[0] < 0 ? -k : k);
        }
      }
    }
    q_rate = rate + eob_c(t, pt, 1);
    return 1;
  }
  const uint16_t *scan = scan_tab[t];
  const uint32_t *metadata = coeff_scan[t];
  CoefCtx *cc = &E.cc;
  rdoq_costs *costs = rdoq_cost_table(t, pt);
  cdf_t (*br)[5] = cc->br[t][pt];
  int tot = 0, best_eob = eob, ec0 = eob_c(t, pt, eob), br_ = 0;
  int tail_nz = 0, test_tail = 0;
  float qe = q_err, tail_dist = 0, best = 0, bd = 0;
  int first = eob - 1;
  // A terminal unit coefficient cannot be decremented. Seed its context and charge the zeros below it as
  // a group before resuming the ordinary reverse scan.
  if (lg >= 4 && eob >= 16) {
    const int last = scan[first];
    if (abs(lev[last]) == 1 && !lev[scan[first - 1]]) {
      int keep = first - 1;
      while (keep && !lev[scan[keep - 1]]) --keep;
      if (first - keep >= 6) {
        const int ctx = first <= nn / 8 ? 1 : first <= nn / 4 ? 2 : 3;
        tot = costs->last[ctx][0] + 256 + zero_run_price(t, keep, first, costs);
        lvq[coeff_level_index(metadata[first])] = 1 | (1 << 12);
        if (tail_limit > 0) {
          const float a = __builtin_fabsf(q_cf[last]), error = a - q_st[1];
          tail_dist = a * a - error * error;
          tail_nz = 1;
        }
        test_tail = tail_nz < tail_limit;
        first = keep - 1;
      }
    }
  }
  const auto step = [&](int c, bool estimate_tail) __attribute__((always_inline)) {
    const unsigned info = metadata[c], offset = coeff_level_index(info);
    int pos = coeff_position(info), l = abs(lev[pos]), last = c == eob - 1;
    uint16_t *q = lvq + offset;
    const uint16_t *bc;
    if (last) bc = costs->last[c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3];
    else {
      int mag = (q[1] + q[S_] + q[S_ + 1] + q[2] + q[2 * S_]) >> 12;
      bc = costs->base[c ? ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + coeff_base_offset(info) : 0];
    }
    const bool extend_tail = estimate_tail && c > 0 && tail_nz < tail_limit;
    if (!l) {
      tot += bc[0];
      if (estimate_tail) test_tail = extend_tail;
      return;
    }
    const uint16_t *brc = NULL;
    if (l > 2) {
      int ctx = br_mag(q, S_) + coeff_br_offset(info);
      brc = rdoq_br_table(costs, br[ctx], ctx);
    }
    float a = __builtin_fabsf(q_cf[pos]), st = q_st[pos != 0], e1 = a - l * st, dd = st * (st + 2 * e1);
    int b1 = bc[(l > 3 ? 3 : l) - last], r1 = b1 + 256 + (l > 2 ? rdoq_br_cost(brc, l) : 0);
    if (l > last && (l < 3 || dd < lam * 2048)) {
      int k = l - 1, b = k < 3 ? bc[k - last] : b1, r = b + (k ? 256 : 0) + (k > 2 ? rdoq_br_cost(brc, k) : 0);
      if (dd + lam * (r - r1) < 0) { qe += dd; e1 += st; r1 = r; b1 = b; l = k; lev[pos] = (int16_t)(lev[pos] < 0 ? -k : k); }
    }
    if (l) {
      *q = (uint16_t)((l > 63 ? 63 : l) | ((l > 3 ? 3 : l) << 12));
      // The coefficients after c have already been optimized: tot is their rate, exactly what ending at c
      // removes. Test c as the new last coefficient before adding its own rate.
      // The new EOB and last-level prices are nonnegative. They
      // cannot rescue a candidate that loses even with both at zero.
      if (estimate_tail && test_tail && (lam < 0 || tail_dist - lam * (ec0 + tot + b1) < best)) {
        int end = c + 1;
        int ctx = c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3;
        int dr = eob_c(t, pt, end) - ec0 - tot + costs->last[ctx][(l > 3 ? 3 : l) - 1] - b1;
        float J = tail_dist + lam * dr;
        if (J < best) { best = J; best_eob = end; bd = tail_dist; br_ = dr; }
      }
      if (extend_tail) { tail_dist += a * a - e1 * e1; tail_nz++; }
    }
    tot += r1;
    if (estimate_tail) test_tail = extend_tail;
  };
  int c = first;
  for (; c >= 0 && (test_tail || (c > 0 && tail_nz < tail_limit)); --c)
    step(c, true);
  // All remaining coefficients use the ordinary level comparison once
  // the existing end-of-block search has used its full tail allowance.
  for (; c >= 0; --c) step(c, false);
  clear_coeff_contexts(metadata, n, eob);
  for (int c = best_eob; c < eob; c++) lev[scan[c]] = 0;
  eob = best_eob;
  q_err = qe + bd; q_rate = tot + ec0 + br_;
  return eob;
}

static inline int dc_delta(int level, int dc_q, int lg) {
  int dc = ((abs(level) * dc_q) & 0xffffff) >> (lg == 5);
  int input = clampi(level < 0 ? -dc : dc, -32768, 32767);
  int horizontal = (cospi_tab[32] * input + 2048) >> 12;
  int sh = -inv_shift0[lg - 2];
  if (sh) horizontal = (horizontal + (1 << (sh - 1))) >> sh;
  int vertical = (cospi_tab[32] * horizontal + 2048) >> 12;
  return (vertical + 8) >> 4;
}


template <int N>
__attribute__((noinline)) static inline void idct_two(v4i dc, v4i first, v4i *output) {
  const v4i input[N] = {dc, first};
  if constexpr (N == 8) v_idct8_b(input, output, 12, 0);
  else if constexpr (N == 16) v_idct16_b(input, output, 12, 0);
  else v_idct32_b(input, output, 12, 0);
}

static inline int dequant_sparse_level(int level, int step, int shift) {
  const int magnitude = ((abs(level) * step) & 0xffffff) >> shift;
  return clampi(level < 0 ? -magnitude : magnitude, -32768, 32767);
}

// At most the low two frequencies on either axis can be nonzero.
// Use the codec's exact integer transforms, allowing the compiler to
// eliminate the stages whose inputs are known to be zero.
template <int N, int Shift>
static void inv_dct_corner_add(const int16_t *lev, int dcq, int acq, uint8_t *dst, int stride) {
  constexpr int dequant_shift = N == 32;
  const v4i dc = {dequant_sparse_level(lev[0], dcq, dequant_shift),
                  dequant_sparse_level(lev[1], acq, dequant_shift), 0, 0};
  const v4i first = {dequant_sparse_level(lev[N], acq, dequant_shift),
                     dequant_sparse_level(lev[N + 1], acq, dequant_shift), 0, 0};
  v4i horizontal[N], vertical[N];
  idct_two<N>(dc, first, horizontal);
  constexpr int bias = 1 << (Shift - 1);
  const v4i rounding = {bias, bias, bias, bias};
  for (int c = 0; c < N; c += 4) {
    const v4i left = __builtin_shufflevector(horizontal[c], horizontal[c + 1], 0, 4, 1, 5);
    const v4i right = __builtin_shufflevector(horizontal[c + 2], horizontal[c + 3], 0, 4, 1, 5);
    const v4i row0 = vclamp((__builtin_shufflevector(left, right, 0, 1, 4, 5) + rounding) >> Shift, -32768, 32767);
    const v4i row1 = vclamp((__builtin_shufflevector(left, right, 2, 3, 6, 7) + rounding) >> Shift, -32768, 32767);
    idct_two<N>(row0, row1, vertical);
    for (int r = 0; r < N; ++r) {
      uint8_t *row = dst + r * stride + c;
      add_row4(row, vertical[r]);
    }
  }
  WK(itx_px, N * N);
}

static void dequant_recon(const int16_t *lev, int eob, int lg, int type, int dc_q, int ac_q, uint8_t *dst, int ds) {
  int n = 1 << lg, shift = lg == 5;
  if (eob == 1 && type == TX_DCT) {
    // With only DC, both inverse DCT passes reduce to one rounded
    // cosine product and the reconstructed residual is spatially uniform.
    int delta = dc_delta(lev[0], dc_q, lg);
    WK(itx_px, n * n);
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++)
      dst[r * ds + c] = (uint8_t)clampi(dst[r * ds + c] + delta, 0, 255);
    return;
  }
  // The fifth scan position is (1,1). Its earlier (0,2) position must be zero for this corner to cover the block.
  if (type == TX_DCT && (lg == 3 || lg == 4) && eob >= 2 && (eob <= 3 || (eob == 5 && !lev[2]))) {
    if (lg == 3) inv_dct_corner_add<8, 1>(lev, dc_q, ac_q, dst, ds);
    else inv_dct_corner_add<16, 2>(lev, dc_q, ac_q, dst, ds);
    return;
  }
  int32_t dq[32 * 32];
  for (int pos = 0; pos < n * n; pos++) {
    int a = abs(lev[pos]);
    int v = ((a * (pos == 0 ? dc_q : ac_q)) & 0xffffff) >> shift;
    dq[pos] = lev[pos] < 0 ? -v : v;
  }
  inv_txfm_add(dq, type, lg, n, dst, ds);
}

static inline int alpha_constrained(int p) { return E.aux && !E.lossless && p == 0; }
// Integral image in 4x4 cells: exact endpoint occupancy, no per-trial scan.
static unsigned alpha_endpoints[(SB4+1)*(SB4+1)];   // of the superblock in the window
static void alpha_endpoint_prep(void) {
  const int stride=SB4+1;
  memset(alpha_endpoints,0,sizeof alpha_endpoints);
  for (int y=0;y<SB4;++y) {
    unsigned row=0;
    for (int x=0;x<SB4;++x) {
      unsigned count=0;
      for (int r=0;r<4;++r) for (int c=0;c<4;++c) {
        const int a=E.src[0][SBY+4*y+r][SBX+4*x+c];
        count += a==0 || a==255;
      }
      row+=count;
      alpha_endpoints[(y+1)*stride+x+1]=alpha_endpoints[y*stride+x+1]+row;
    }
  }
}
static inline int alpha_has_endpoints(int x,int y,int n) {
  const int stride=SB4+1, a=sb_x(x)/4, b=sb_y(y)/4, h=n/4;
  return alpha_endpoints[(b+h)*stride+a+h] + alpha_endpoints[b*stride+a] !=
         alpha_endpoints[(b+h)*stride+a] + alpha_endpoints[b*stride+a+h];
}
static TINY_TP_APART int alpha_endpoint_errors(int x, int y, int n, const uint8_t *dst, int stride) {
  int errors = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    const int a = E.src[0][y+r][x+c];
    errors += (a == 0 || a == 255) && a != dst[r*stride+c];
  }
  return errors;
}
static TINY_TP_SIZE TINY_TP_APART int alpha_distortion(int x, int y, int n, const uint8_t *dst, int stride) {
  int cost = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    const int a = E.src[0][y+r][x+c], d = a - dst[r*stride+c];
    cost += d*d + ((a == 0 || a == 255) && d ? alpha_endpoint_penalty : 0);
  }
  return cost;
}
static int sse_block(int p, int x, int y, int n) {
  WK(sad_px, n * n);
  int s = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]; s += d * d; }
  return s;
}
static TINY_TP_SIZE void put_pred(int p, int x, int y, int n, const uint8_t *pred) {
#ifdef __wasm_simd128__
  if (n == 8) {
    for (int r = 0; r < 8; ++r)
      wasm_v128_store64_lane(&E.rec[p][y + r][x], wasm_v128_load64_zero(pred + 8 * r), 0);
    return;
  }
  if (n == 4) {
    for (int r = 0; r < 4; ++r)
      wasm_v128_store32_lane(&E.rec[p][y + r][x], wasm_v128_load32_zero(pred + 4 * r), 0);
    return;
  }
  if (n == 16 || n == 32) {
    for (int r = 0; r < n; ++r)
      for (int c = 0; c < n; c += 16)
        wasm_v128_store(&E.rec[p][y + r][x + c], wasm_v128_load(pred + r * n + c));
    return;
  }
#endif
  for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], pred + r * n, n);
}

static float flog2(float x) {                     // x >= 1
  union { float f; uint32_t u; } v = {x};
  int e = (int)(v.u >> 23) - 127;
  v.u = (v.u & 0x7fffff) | 0x3f800000;
  float m = v.f - 1.0f;
  return e + m * (1.3466f - 0.3466f * m);
}
// Coefficient-rate model fitted to the real coder (corr > 0.98): bits from eob / non-zero count / magnitudes.
static TINY_TP_APART float proxy_bits(int chroma, int idtx, const int16_t *lev, int cnt, int eob) {
  int nnz = 0, sa = 0, l2 = 0;
  for (int i = 0; i < cnt; i++) { int a = abs(lev[i]); nnz += a != 0; sa += a; l2 += a > 1; }
  float lsa = flog2(1.0f + sa), leob = flog2(eob + 1.0f), r;
  if (idtx) r = 15.7f - 0.72f * nnz + 2.28f * nnz * flog2(1.0f + (float)sa / nnz) + 0.918f * eob;
  else if (chroma) r = -2.236f + 3.037f * nnz + 3.677f * lsa + 0.234f * eob + 1.131f * l2 - 0.354f * leob;
  else r = 8.984f + 3.124f * nnz + 3.454f * lsa + 0.365f * eob + 1.918f * l2 - 5.68f * leob;
  return r < 2.0f ? 2.0f : r;
}

static int g_norec;        // 1: code_plane evaluates only (no reconstruction written to E.rec; also selects the rate model, see below)
static int g_nowr;         // 1: like g_norec for the E.rec writes only (caller reconstructs with recon_to)
// Reconstruction of a coded block (prediction + dequantised residual) into dst (n x n, stride n).
static void recon_to(int p, uint8_t *dst, int lg, const uint8_t *pred, const int16_t *lev, int eob, int tx) {
  int n = 1 << lg;
  memcpy(dst, pred, n * n);
  if (eob) dequant_recon(lev, eob, lg, tx, E.dcq, p ? E.uv_acq : E.acq, dst, n);
}

#ifdef TINY_THREE_PRICE
// Keep the decoder's references at eight bits. Only the transform target
// needs the fractional part of the source, once per 64x64 superblock.
struct TransformTarget {
  float weight;
  v4 samples[3][64][16];

  static v4 pixels(const uint8_t *src) {
    typedef unsigned char bytes __attribute__((vector_size(4)));
    bytes row;
    __builtin_memcpy(&row, src, sizeof(row));
    return __builtin_convertvector(row, v4);
  }

  // Measure the chroma mixed difference before rounding any of the
  // four pixels. Subtracting green cancels the achromatic component.
  // These are the same fixed-point BT.601 coefficients as encode_rgba.
  static unsigned fine_chroma(int x, int y) {
    unsigned count = 0;
    for (int r = y + 3; r < y + 64; r += 8) for (int c = x + 3; c < x + 64; c += 8) {
      const uint8_t *a = rgba_at(c, r);
      const uint8_t *b = a + 2 * sizeof window_rgba[0];
      const auto diff = [&](int k) { return a[k] - a[k+8] - b[k] + b[k+8]; };
      const int g = diff(1), rg = diff(0) - g, bg = diff(2) - g;
      const int uv = abs(32768*bg - 11059*rg) + abs(32768*rg - 5329*bg);
      count += uv > 0 && uv < 6 * 65536;
    }
    return count;
  }

  void prepare(int x, int y, float share) {
    weight = 0;
    if (!share) return;
    weight = share;
    WK(sad_px, 2 * 64 * 64);   // costs about two error passes over the superblock
    for (int r = 0; r < 64; ++r) for (int c = 0; c < 64; c += 4) {
      typedef unsigned words __attribute__((vector_size(16)));
      words rgba;
      __builtin_memcpy(&rgba, rgba_at(x + c, y + r), sizeof(rgba));
      const v4 red = __builtin_convertvector(rgba & 255u, v4);
      const v4 green = __builtin_convertvector((rgba >> 8) & 255u, v4);
      const v4 blue = __builtin_convertvector((rgba >> 16) & 255u, v4);
      const v4 luma = .299f * red + .587f * green + .114f * blue;
      // Least-squares inverse of the two BT.601 chroma columns. Defer
      // subtraction of the reconstructed Y until the luma trial is known.
      const v4 u = 128.f - .04303654f * red - .08448984f * green + .54792551f * blue;
      const v4 v = 128.f + .57060105f * red - .28008297f * green - .05439426f * blue;
      const v4 src_y = pixels(&E.src[0][y+r][x+c]);
      const v4 src_u = pixels(&E.src[1][y+r][x+c]);
      const v4 src_v = pixels(&E.src[2][y+r][x+c]);
      samples[0][r][c/4] = src_y + share * (luma - src_y);
      samples[1][r][c/4] = src_u + share * (u - src_u);
      samples[2][r][c/4] = src_v + share * (v - src_v);
    }
  }

  // The target of a subsampled plane is its source: its error is weighed without the other planes'.
  bool covers(int p) const { return weight > 0 && !(p && ss_x); }

  // Use the same target for transform costs, reconstructed pixels and
  // the all-zero alternative. A null residual requests just the error.
  TINY_WASM_NOINLINE float error(int p, int x, int y, int n, const uint8_t *pred, float *res, int *peak, int rows = 0) const {
    if (!rows) rows = n;
    WK(sad_px, n * rows);
    const float slope = weight * (p == 1 ? .42039913f : .23612382f);
    typedef int lanes __attribute__((vector_size(16)));
    v4 energy = {};
    lanes maximum = {};
    for (int r = 0; r < rows; ++r) for (int c = 0; c < n; c += 4) {
      v4 target = samples[p][sb_y(y) + r][(sb_x(x) + c) / 4];
      if (p) target -= slope * pixels(&E.rec[0][y+r][x+c]);
      const v4 d = target - pixels(pred + r*n + c);
      energy += d * d;
      if (res) {
        __builtin_memcpy(res + r*n + c, &d, sizeof(d));
        // Only luma may try the identity transform. Absolute floats
        // have the same order as their nonnegative integer bit patterns.
        if (!p) {
          const lanes a = (lanes)d & 0x7fffffff, gt = a > maximum;
          maximum = (a & gt) | (maximum & ~gt);
        }
      }
    }
    if (peak && !p) {
      const v4 magnitude = (v4)maximum;
      for (int i = 0; i < 4; ++i) if (magnitude[i] > *peak) *peak = int(magnitude[i]) + 1;
    }
    return energy[0] + energy[1] + energy[2] + energy[3];
  }
};
static TransformTarget target;
#endif
// Codes one plane block with the given prediction. Tries DCT (and IDTX when allowed), keeps the best.
// Writes the reconstruction, fills lev/eob/txtype and returns J = SSE + lambda * bits.
#ifdef TINY_CPP_FEEDBACK
// Blocks are square but for the chroma of 4:2:2: `rows` is their height, 0 where it is the width.
#ifdef TINY_THREE_PRICE
#define TINY_ROWS(rows) , rows
#define TINY_HEIGHT (rows ? rows : n)
#else
#define TINY_ROWS(rows)
#define TINY_HEIGHT n
#endif
static int prediction_sse(int p, int x, int y, int n, const uint8_t *pred TINY_ROWS(int rows = 0));
#endif
static int squared_error(int p, int x, int y, int n, const uint8_t *pred TINY_ROWS(int rows = 0));
// 4x4 IDTX is spatially separable: one coefficient controls one sample.
// Exact integer reconstruction, matching the two identity passes.
static TINY_TP_APART int alpha_idtx4_delta(int level, int q) {
  int v = clampi(level * q, -32768, 32767);
  v = round_shift((int64_t)v * NewSqrt2, NewSqrt2Bits);
  v = clampi(v, -32768, 32767);
  v = round_shift((int64_t)v * NewSqrt2, NewSqrt2Bits);
  return (v + 8) >> 4;
}

static int alpha_idtx4_repair(int x, int y, const uint8_t *pred, int16_t *lev) {
  int eob = 0;
  for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c) {
    const int i = 4*r+c, pos = 4*c+r;
    const int a = E.src[0][y+r][x+c], d = a-pred[i];
    const int q = pos ? E.acq : E.dcq;
    // Start at nearest level and move outward only as far as clipping
    // requires. A zero residual stays zero at an already exact endpoint.
    int l = (abs(d)*8 + q/2)/q;
    if (d < 0) l = -l;
    if (a == 0) {
      while (pred[i]+alpha_idtx4_delta(l,q)>0) --l;
      while (l<0 && pred[i]+alpha_idtx4_delta(l+1,q)<=0) ++l;
    } else if (a == 255) {
      while (pred[i]+alpha_idtx4_delta(l,q)<255) ++l;
      while (l>0 && pred[i]+alpha_idtx4_delta(l-1,q)>=255) --l;
    }
    lev[pos]=(int16_t)l;
    if (l && iscan_tab[0][pos]+1>eob) eob=iscan_tab[0][pos]+1;
  }
  return eob;
}


// The identity shortcut only needs to know whether every sample is below
// the quantizer cutoff. Check that threshold if the transform can use it.
static inline bool residual_peak_below(const float *res, int count, float gain, float cutoff) {
#ifdef __wasm_simd128__
  const v128_t factor = wasm_f32x4_splat(gain);
  const v128_t limit = wasm_f32x4_splat(cutoff);
  for (int i = 0; i < count; i += 4) {
    const v128_t scaled = wasm_f32x4_mul(wasm_f32x4_abs(wasm_v128_load(res + i)), factor);
    if (!wasm_i32x4_all_true(wasm_f32x4_lt(scaled, limit))) return false;
  }
#else
  for (int i = 0; i < count; ++i)
    if (!(__builtin_fabsf(res[i]) * gain < cutoff)) return false;
#endif
  return true;
}

#ifdef TINY_THREE_PRICE
// The line transform likelier to suit a residual: along the axis on which it changes less from pixel to pixel. The
// trial's class is how much less, in half octaves; its size counts double, so that 4x4 blocks have a place too.
static TINY_WASM_SIZE TINY_WASM_NOINLINE int line_transform(int n, const float *residual, int &straight) {
  float down = 1, across = 1;
  WK(sad_px, 2 * n * n);
  for (int i = 0; i < n * n; ++i) {
    if (i >= n) down += __builtin_fabsf(residual[i] - residual[i - n]);
    if (i % n) across += __builtin_fabsf(residual[i] - residual[i - 1]);
  }
  straight = (tuning::three_price::log2_16(int64_t(down)) - tuning::three_price::log2_16(int64_t(across))) >> 2;
  const bool vertical = straight < 0;
  if (vertical) straight = -straight;
  return vertical ? TX_V_DCT : TX_H_DCT;
}
static int line_class;       // the class of the line trial just bought, -1 without one
static float luma_offer;   // the block's luma cost so far, for the trials of its winning mode
// What the transform being priced has to beat, set by the search loops for one call of code_plane.
static float finish_rival = 1e30f;
static float take_rival() { const float rival = finish_rival; finish_rival = 1e30f; return rival; }
#include "finish.inc"
#include "rank.inc"
#endif
#ifdef TINY_THREE_PRICE
// Alpha samples of 0 and 255 have to come out exact, by clipping. Coded as they are they mostly do.
// `alpha_bias` pushes their residuals outward, for the blocks where they do not.
static int alpha_bias;
#define code_plane code_plane_once
#endif
static float code_plane(int p, int x, int y, int n, const uint8_t *pred, int16_t *lev, int *eob_out, int *txtype,
                        int ymode, int allow_idtx, int skip_ctx) {
#ifndef TINY_THREE_PRICE
  const int alpha_bias = alpha_bias16;
#endif
  const int plane_acq = p ? E.uv_acq : E.acq;
  int lg = ilog2(n);
#ifdef TINY_THREE_PRICE
  const float rival = take_rival();
#endif
  WK(cp, 1); WK(cp_px, n * n);
#ifndef TINY_THREE_PRICE
  if (n == 4 && E.tiny_transform_setup_cost) WK(cp4, 1);
#endif
  float res[32 * 32];
  int ei = 0;
#ifdef __wasm_simd128__
  v128_t energy = wasm_i32x4_splat(0);
  if (n == 4) {
    // Pack all four rows so energy and peak take only two vector reductions.
    const uint8_t *src = &E.src[p][y][x];
    v128_t rows = wasm_v128_load32_zero(src);
    rows = wasm_v128_load32_lane(src + FW, rows, 1);
    rows = wasm_v128_load32_lane(src + 2 * FW, rows, 2);
    rows = wasm_v128_load32_lane(src + 3 * FW, rows, 3);
    const v128_t estimated = wasm_v128_load(pred);
    const v128_t lower = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(rows),
                                        wasm_u16x8_extend_low_u8x16(estimated));
    const v128_t upper = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(rows),
                                        wasm_u16x8_extend_high_u8x16(estimated));
    energy = wasm_i32x4_add(wasm_i32x4_dot_i16x8(lower, lower),
                           wasm_i32x4_dot_i16x8(upper, upper));
    wasm_v128_store(res, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(lower)));
    wasm_v128_store(res + 4, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(lower)));
    wasm_v128_store(res + 8, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(upper)));
    wasm_v128_store(res + 12, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(upper)));
  } else {
    for (int r = 0; r < n; r++) {
      const uint8_t *src = &E.src[p][y + r][x];
      const uint8_t *pr = pred + r * n;
      float *row = res + r * n;
      for (int c = 0; c < n; c += 8) {
        const v128_t a = wasm_v128_load64_zero(src + c);
        const v128_t b = wasm_v128_load64_zero(pr + c);
        const v128_t d = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(a), wasm_u16x8_extend_low_u8x16(b));
        energy = wasm_i32x4_add(energy, wasm_i32x4_dot_i16x8(d, d));
        wasm_v128_store(row + c, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(d)));
        wasm_v128_store(row + c + 4, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(d)));
      }
    }
  }
  int32_t lanes[4];
  wasm_v128_store(lanes, energy);
  for (int i = 0; i < 4; i++) ei += lanes[i];
#else
  for (int r = 0; r < n; r++) {
    const uint8_t *sp = &E.src[p][y + r][x];
    for (int c = 0; c < n; c++) { int d = sp[c] - pred[r * n + c]; res[r * n + c] = (float)d; ei += d * d; }
  }
#endif
  // Bias all endpoint residuals in nonconstant blocks, even when prediction
  // is exact. Constant, exactly predicted blocks retain zero residuals.
  const int constrained = alpha_constrained(p);
  const int optimized_alpha = constrained && alpha_even_work >= 2;
  const int has_endpoints = constrained && (!optimized_alpha || alpha_has_endpoints(x,y,n));
  const int endpoint_bias = has_endpoints ? (E.acq * alpha_bias + 15) / 16 : 0;
  int mixed = 0;
  if (endpoint_bias) {
    const int first = E.src[p][y][x];
    for (int r = 0; r < n && !mixed; r++) for (int c = 0; c < n; c++)
      if (E.src[p][y+r][x+c] != first) { mixed = 1; break; }
  }
  if (endpoint_bias) {
    ei = 0;
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
      const int a = E.src[p][y + r][x + c];
      int d = (int)res[r * n + c];
      if (d || mixed) d += a == 0 ? -endpoint_bias : a == 255 ? endpoint_bias : 0;
      res[r * n + c] = (float)d;
      ei += d * d;
    }
  }
  float residual_sse = (float)ei;
#ifdef TINY_THREE_PRICE
  int target_peak = 0;
  const bool covered = target.covers(p);
  if (covered) residual_sse = target.error(p, x, y, n, pred, res, &target_peak);
#endif
  float bestJ = 1e30f, best_sse = 0; int best_type = TX_DCT;
  uint8_t best_alpha4[16];
  int16_t alternate[32 * 32];
#ifdef TINY_THREE_PRICE
  int types[8], ntypes = 0;
#else
  int types[5], ntypes = 0;
#endif
#ifdef TINY_THREE_PRICE
  int line_straight = 0;
  if (g_ftx == TX_LINE) {
    types[ntypes++] = line_transform(n, res, line_straight);
    if (!LeafOffer(line_trial, line_straight, luma_offer, x, y, 2 * n).pays(x, y, 2 * n)) return 1e30f;
    line_class = line_straight;
  } else
#endif
  if (g_ftx >= 0) types[ntypes++] = g_ftx;
  else if (allow_idtx == 2) types[ntypes++] = TX_IDTX;
#ifdef TINY_THREE_PRICE
  else if (allow_idtx == 3) for (; ntypes < 7; ++ntypes) types[ntypes] = ntypes < 4 ? ntypes : ntypes + 5;   // all
#endif
  else {
    types[ntypes++] = TX_DCT;
    if (p == 0 && lg <= 4 && E.settings->adst >= 2 && !E.lossless) { types[ntypes++] = TX_ADST_DCT; types[ntypes++] = TX_DCT_ADST; types[ntypes++] = TX_ADST_ADST; }
    else if (p == 0 && lg <= 4 && E.settings->adst && !E.lossless && mode_tx[ymode] != TX_DCT) types[ntypes++] = mode_tx[ymode];
    if (allow_idtx == 1 && lg <= E.settings->ilg) types[ntypes++] = TX_IDTX;
  }
  int mask = 0;
  for (int i = 0; i < ntypes; i++) mask |= types[i] == TX_IDTX ? 2 : 1;
#ifdef TINY_THREE_PRICE
  if (!constrained && !E.lossless && (p || lg == 2) && residual_hopeless(p, lg, residual_sse, skip_ctx)) mask = 0;
#endif
  {
    float e = 0;
    if (ei <= (1 << 24)) e = residual_sse;               // every partial float sum of these integers is exact: same value as the sequential float loop
    else for (int i = 0; i < n * n; i++) e += res[i] * res[i];
    float qm = (E.dcq < plane_acq ? E.dcq : plane_acq) * (lg == 5 ? 2.0f : 1.0f) * (1.0f - E.settings->qr);
    float gd = gain_dct[lg - 2], gi = gain_id[lg - 2];
    if ((!(mask & 1) || e * gd * gd < qm * qm * 0.98f) &&
        (!(mask & 2) ||
#ifdef TINY_THREE_PRICE
         (covered ? float(target_peak) * gi < qm * 0.98f :
#endif
         residual_peak_below(res, n * n, gi, qm * 0.98f)
#ifdef TINY_THREE_PRICE
         )
#endif
        ) &&
        !(constrained && n == 4 && alpha_endpoint_errors(x,y,n,pred,n))) {   // every coefficient quantises to zero
      float sse = constrained ? (float)alpha_distortion(x, y, n, pred, n) : ei > (1 << 24) ? (float)(int)(e + 0.5f) : e;
      memset(lev, 0, n * n * 2);
      WK(txb_cost, 1);
      const int rate = sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 1);
      if (!g_norec && !g_nowr) put_pred(p, x, y, n, pred);
      *eob_out = 0; *txtype = TX_DCT;
      return sse + E.lambda * rate * (1.0f / 256);
    }
  }
  int rqon = E.settings->rq > 0 && !E.lossless;              // rate-distortion optimised quantisation of every transform type tried
#ifdef TINY_THREE_PRICE
  // The identity transform pays where the residual is a few isolated spikes: the class is its peak energy over its mean.
  int spikes = 0;
  if (!p && mask & 2 && n >= 8 && tp_blocks.active) {
    int peak = target_peak;
    if (!covered) for (int i = 0; i < n * n; ++i) { const int a = abs(int(res[i])); peak = a > peak ? a : peak; }
    spikes = trial_class(31 - __builtin_clz(1 + unsigned(float(peak) * peak * (n * n) / (ei + 1.0f))) - 2);
  }
  if (allow_idtx == 2 && !LeafOffer(identity_trial, spikes, luma_offer, x, y, n).pays(x, y, n)) return 1e30f;
#endif
#ifdef TINY_THREE_PRICE
  LeafOffer line_offer(line_trial, 0, 0, x, y, 0);
#endif
  for (int ti = 0; ti < ntypes; ti++) {
    // The first transform always wins initially. Only later trials need scratch space.
    int16_t *tmp = ti == 0 ? lev : alternate;
    int type = types[ti];
#ifdef TINY_THREE_PRICE
    const bool offered = ti && type == TX_IDTX;
    const float before = bestJ < 1e29f ? bestJ : rival;   // no type may have been finished yet: see FinishOffer
    LeafOffer offer(identity_trial, spikes, offered ? before : 0, x, y, n);
    if (offered && !offer.pays(x, y, n)) continue;
#endif
    int eob = quantise(res, lg, type, tmp, E.dcq, plane_acq);
#ifdef TINY_THREE_PRICE
    float gg = transform_gain(type, lg - 2);
#else
    float gg = type == TX_IDTX ? gain_id[lg - 2] : gain_dct[lg - 2];
#endif
    int rq = eob && rqon;
    float coefficient_rate_weight = E.settings->rq;
#ifdef TINY_CPP_FEEDBACK
    if (p > 0 && E.budget_floor) coefficient_rate_weight *= 1.0f + E.chroma_rate_increase;
#endif
#ifdef TINY_THREE_PRICE
    // Before its levels are refined, a transform that already looks dearer than its rival has to be worth the work.
    FinishOffer finish;
    if (rq && !constrained && tp_blocks.active) {
      finish = FinishOffer(rival < bestJ ? rival : bestJ, residual_sse, q_err / (gg * gg), tmp, p, 2 * lg, type, eob);
      if (!finish.pays(x, y, n)) { if (!ti) *eob_out = 0; continue; }
    }
    if (rq && line_type(type)) {
      WK(txb_coef, eob);
      q_rate = coefficient_rate(tmp, lg, lg, p > 0, type, eob, E.lambda * coefficient_rate_weight * gg * gg * (1.0f / 256),
                         BLOCK_COUNT(rqe, x, y, lg - 2), q_cf, q_st, q_err);
    } else
#endif
    if (rq) eob = rdoq(tmp, lg, p > 0, eob, E.lambda * coefficient_rate_weight * gg * gg * (1.0f / 256),
                       BLOCK_COUNT(rqe, x, y, lg - 2));
    float sse = q_err / (gg * gg);
    uint8_t alpha4[16];
    if (lg == 5 && !constrained && !eob) sse = residual_sse;   // the prediction itself
    else if (lg == 5 || constrained) {                  // measure actual clipped reconstruction for biased alpha
      uint8_t cur[32 * 32];
      for (int r = 0; r < n; r++) memcpy(cur + r * n, pred + r * n, n);
      if (eob) dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, cur, n);
      if (optimized_alpha && n == 4) memcpy(alpha4,cur,16);
#ifdef TINY_THREE_PRICE
      if (covered) sse = target.error(p, x, y, n, cur, nullptr, nullptr); else
#endif
      if (optimized_alpha && has_endpoints) {
        sse = (float)alpha_distortion(x,y,n,cur,n);
      } else {
        sse = (float)(constrained && !optimized_alpha ? alpha_distortion(x,y,n,cur,n) : squared_error(p, x, y, n, cur));
      }
    }
#ifdef TINY_CPP_FEEDBACK
    if (p > 0 && E.budget_floor && E.transform_setup_cost && !E.block_work_limited && n <= 16 && type == TX_DCT && eob == 1) {
      // The chroma block has one uniform residual. Compare its rounded,
      // clipped reconstruction rather than the transform's squared error.
      uint8_t candidate[16 * 16];
      memcpy(candidate, pred, n * n);
      dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, candidate, n);
#ifdef TINY_THREE_PRICE
      if (covered) sse = target.error(p, x, y, n, candidate, nullptr, nullptr); else
#endif
      sse = float(prediction_sse(p, x, y, n, candidate));
    }
#endif
    float bits;
    if (rq) bits = (q_rate + txb_head(p, lg, type, ymode, skip_ctx)) * (1.0f / 256);   // rdoq's own rate estimate
    else if (eob == 0 || !E.settings->px || (ntypes == 1 && !(E.settings->pxc && p > 0 && lg >= E.settings->pxc) && !(E.settings->pxm && g_norec))) {
      sink_t k = {0, 0};
      code_txb(&k, p, lg, tmp, eob, type, ymode, skip_ctx, 0);
      bits = k.cost * (1.0f / 256);
    } else bits = proxy_bits(p > 0, type == TX_IDTX, tmp, n * n, eob);   // only used to pick the transform type
    float J = sse + E.lambda * bits;
#ifdef TINY_THREE_PRICE
    finish.learn(J);
#endif
    if (J < bestJ) {
      bestJ = J; best_type = type; *eob_out = eob;
      if (ti) memcpy(lev, tmp, n * n * 2);
      best_sse = sse;
      if (optimized_alpha && n == 4) memcpy(best_alpha4,alpha4,16);
    }
#ifdef TINY_THREE_PRICE
    if (offered) offer.learn(before - J);
    if (line_type(type) && ti) line_offer.learn(before - J);
    if (ti + 1 == ntypes && !line_type(type) && lg == 2 && allow_idtx == 1 && !p && *eob_out && tp_blocks.active) {
      int straight;
      const int line = line_transform(n, res, straight);
      line_offer = LeafOffer(line_trial, straight, bestJ, x, y, 2 * n);
      if (line_offer.pays(x, y, 2 * n)) types[ntypes++] = line;
    }
#endif
  }
  if (ntypes > 1 && E.settings->px && *eob_out && !rqon) {            // exact rate for the chosen type
    sink_t k = {0, 0};
    code_txb(&k, p, lg, lev, *eob_out, best_type, ymode, skip_ctx, 0);
    bestJ = best_sse + E.lambda * k.cost * (1.0f / 256);
  }
  if (rqon && !constrained && *eob_out && (residual_sse < bestJ || E.lambda < 0)) {
    // Prediction SSE bounds the cost of an all-zero residual when lambda
    // is nonnegative. Check the full cost before any eligibility scan.
    const float skip_cost = residual_sse +
        E.lambda * sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 1) * (1.0f / 256);
    if (skip_cost < bestJ) {
      int max_nonzero = BLOCK_COUNT(rqz, x, y, lg - 2);
#ifdef TINY_CPP_FEEDBACK
      // At low effort the shortlist leaves fewer alternatives. Keep the
      // exact skip comparison even when the chosen residual has more levels.
#ifdef TINY_THREE_PRICE
      if (cheap_policy())
#else
      if (E.lossy_cutback > 0 && dith(E.lossy_cutback, x, y, lg - 2))
#endif
        max_nonzero = n * n;
#endif
      int nonzero = 0;
      if (max_nonzero < n * n)
        for (int i = 0; i < n * n && nonzero <= max_nonzero; ++i) nonzero += lev[i] != 0;
      if (nonzero <= max_nonzero) {
        bestJ = skip_cost;
        *eob_out = 0;
        best_type = TX_DCT;
        memset(lev, 0, n * n * 2);
      }
    }
  }
  // A minimum-size leaf must always have a valid candidate, regardless of
  // transform shortlist or RDOQ. Larger invalid leaves can be subdivided.
  if (constrained && n == 4) {
    uint8_t cur[16];
    if (optimized_alpha) memcpy(cur,best_alpha4,16);
    else recon_to(p,cur,lg,pred,lev,*eob_out,best_type);
    if (has_endpoints && alpha_endpoint_errors(x,y,n,cur,n)) {
#ifdef TINY_THREE_PRICE
      if (!alpha_bias) return float(alpha_endpoint_penalty);
#endif
      *eob_out = alpha_idtx4_repair(x,y,pred,lev);
      best_type = TX_IDTX;
      recon_to(p,cur,lg,pred,lev,*eob_out,best_type);
      sink_t k = {0,0};
      code_txb(&k,p,lg,lev,*eob_out,best_type,ymode,skip_ctx,0);
      bestJ = alpha_distortion(x,y,n,cur,n) + E.lambda*k.cost*(1.0f/256);
    }
    if (optimized_alpha) {
      *txtype=best_type;
      if (!g_norec && !g_nowr) put_pred(p,x,y,n,cur);
      return bestJ;
    }
  }
  *txtype = best_type;
  if (g_norec || g_nowr) return bestJ;
  put_pred(p, x, y, n, pred);
  if (*eob_out) dequant_recon(lev, *eob_out, lg, best_type, E.dcq, plane_acq, &E.rec[p][y][x], FW);
  return bestJ;
}
#ifdef TINY_THREE_PRICE
#undef code_plane
static float code_plane(int p, int x, int y, int n, const uint8_t *pred, int16_t *lev, int *eob_out, int *txtype,
                        int ymode, int allow_idtx, int skip_ctx) {
  const float cost = code_plane_once(p, x, y, n, pred, lev, eob_out, txtype, ymode, allow_idtx, skip_ctx);
  if (!alpha_constrained(p) || cost < alpha_endpoint_penalty || cost > 1e29f) return cost;
  alpha_bias = alpha_bias16;
  const float biased = code_plane_once(p, x, y, n, pred, lev, eob_out, txtype, ymode, allow_idtx, skip_ctx);
  alpha_bias = 0;
  return biased;
}
#endif

// 64x64 luma block: DCT64, only the 32x32 low-frequency corner is coded. Returns J (real reconstruction SSE + rate); rec in E.rec.

static int round_signed6(int v) { return v >= 0 ? (v + 32) >> 6 : -((-v + 32) >> 6); }

// CfL: chroma prediction from the reconstructed luma of this block (4:4:4).
template<typename Sample>
static void cfl_ac_samples(const Sample (*luma)[FW], int x, int y, int n, int16_t *ac) {
#ifdef __wasm_simd128__
  if (n == 4) {
    v128_t row[4];
    for (int r = 0; r < 4; ++r) {
      const Sample *samples = luma[y + r] + x;
      row[r] = sizeof(Sample) == 1
          ? wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(samples))
          : wasm_v128_load64_zero(samples);
    }
    const v128_t first = wasm_i64x2_shuffle(row[0], row[1], 0, 2);
    const v128_t second = wasm_i64x2_shuffle(row[2], row[3], 0, 2);
    const v128_t pair = wasm_i16x8_add(first, second);
    const v128_t sums = wasm_u32x4_extadd_pairwise_u16x8(pair);
    const int sum = wasm_i32x4_extract_lane(sums, 0) + wasm_i32x4_extract_lane(sums, 1) +
                    wasm_i32x4_extract_lane(sums, 2) + wasm_i32x4_extract_lane(sums, 3);
    // The Q3 average of sixteen samples is (8 * sum + 8) / 16.
    const v128_t mean = wasm_i16x8_splat((sum + 1) >> 1);
    wasm_v128_store(ac, wasm_i16x8_sub(wasm_i16x8_shl(first, 3), mean));
    wasm_v128_store(ac + 8, wasm_i16x8_sub(wasm_i16x8_shl(second, 3), mean));
    return;
  }
#endif
  int sum = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) sum += luma[y + r][x + c] << 3;
  int avg = (sum + (n * n >> 1)) >> (2 * ilog2(n));
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) ac[r * n + c] = (int16_t)((luma[y + r][x + c] << 3) - avg);
}
// The same for a w x h chroma block that begins at luma position (x, y), from the mean luma of each sample's pixels.
static TINY_WASM_SIZE void cfl_ac_chroma(int x, int y, int w, int h, int16_t *ac) {
  typedef uint8_t v8b __attribute__((vector_size(8))); typedef uint16_t v8u __attribute__((vector_size(16))); typedef uint16_t v4u __attribute__((vector_size(8), aligned(2)));
  int sum = 0;
  for (int r = 0; r < h; ++r) for (int c = 0; c < w; c += 4) {
    const auto row = [&](int below) {   // four samples: each 16-bit lane holds a pixel and its right neighbour
      v8b px; memcpy(&px, &E.rec[0][y + (r << ss_y) + below][x + (c << ss_x)], 8);
      const v4u pairs = (v4u)px;
      return ss_x ? (pairs & 255) + (pairs >> 8) : (v4u)__builtin_shufflevector(px, (v8b){}, 0, 8, 1, 9, 2, 10, 3, 11);
    };
    v4u v = row(0);
    if (ss_y) v += row(1);
    v <<= 3 - ss_x - ss_y;
    *(v4u *)(ac + r * w + c) = v;
    sum += v[0] + v[1] + v[2] + v[3];
  }
  const int16_t mean = int16_t((sum + (w * h >> 1)) >> ilog2(w * h));
  for (int i = 0; i < w * h; i += 4) *(v4u *)(ac + i) -= uint16_t(mean);
}
static void cfl_ac(int x, int y, int n, int16_t *ac) {
  cfl_ac_samples(E.rec[0], x, y, n, ac);
}
// Compare a candidate prediction against the source without changing reconstruction.
static int prediction_sse(int p, int x, int y, int n, const uint8_t *pred TINY_ROWS(int rows)) {
  WK(sad_px, n * TINY_HEIGHT);
  return alpha_constrained(p) ? alpha_distortion(x, y, n, pred, n) : squared_error(p, x, y, n, pred TINY_ROWS(rows));
}
static TINY_WASM_NOINLINE int squared_error(int p, int x, int y, int n, const uint8_t *pred TINY_ROWS(int rows)) {
#ifdef __wasm_simd128__
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 0; r < TINY_HEIGHT; r++) {
    const uint8_t *src = &E.src[p][y + r][x];
    const uint8_t *row = pred + r * n;
    for (int c = 0; c < n; c += 8) {
      v128_t a = n == 4 ? wasm_v128_load32_zero(src + c) : wasm_v128_load64_zero(src + c);
      v128_t b = n == 4 ? wasm_v128_load32_zero(row + c) : wasm_v128_load64_zero(row + c);
      v128_t d = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(a), wasm_u16x8_extend_low_u8x16(b));
      sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(d, d));
    }
  }
  return wasm_i32x4_extract_lane(sum, 0) + wasm_i32x4_extract_lane(sum, 1) +
         wasm_i32x4_extract_lane(sum, 2) + wasm_i32x4_extract_lane(sum, 3);
#else
  int sum = 0;
  for (int r = 0; r < TINY_HEIGHT; r++) for (int c = 0; c < n; c++) {
    int d = E.src[p][y + r][x + c] - pred[r * n + c];
    sum += d * d;
  }
  return sum;
#endif
}

template<typename Sample>
static TINY_TP_SIZE TINY_TP_APART void cfl_predict_samples(const Sample *dc, const int16_t *ac, int n, int alpha, int max_sample, Sample *dst) {
  WK(cfl_px, n * n);
#ifdef __wasm_simd128__
  if (sizeof *dst == 1) {
    // Luma AC is in [-2040, 2040] and alpha is in [-16, 16].
    // Products and the rounding bias fit in signed 16-bit lanes.
    const v128_t va = wasm_i16x8_splat(alpha), bias = wasm_i16x8_splat(32);
    for (int i = 0; i < n * n; i += 16) {
      const v128_t d = wasm_v128_load(dc + i);
      v128_t lo = wasm_i16x8_mul(va, wasm_v128_load(ac + i));
      v128_t hi = wasm_i16x8_mul(va, wasm_v128_load(ac + i + 8));
      // round_signed6 is (v + 32 - (v < 0)) >> 6.
      lo = wasm_i16x8_shr(wasm_i16x8_add(lo, wasm_i16x8_add(bias, wasm_i16x8_shr(lo, 15))), 6);
      hi = wasm_i16x8_shr(wasm_i16x8_add(hi, wasm_i16x8_add(bias, wasm_i16x8_shr(hi, 15))), 6);
      const v128_t p0 = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(d), lo);
      const v128_t p1 = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(d), hi);
      wasm_v128_store(dst + i, wasm_u8x16_narrow_i16x8(p0, p1));
    }
  } else {
    // Q15 multiplication by alpha * 512 is division by 64.
    // Round the magnitude and restore its sign to match round_signed6.
    const v128_t scaled_alpha = wasm_i16x8_splat(alpha * 512);
    const v128_t magnitude = wasm_i16x8_abs(scaled_alpha);
    const v128_t zero = wasm_i16x8_splat(0), upper = wasm_i16x8_splat(max_sample);
    for (int i = 0; i < n * n; i += 8) {
      const v128_t luma = wasm_v128_load(ac + i);
      const v128_t base = wasm_v128_load(dc + i);
      const v128_t sign = wasm_i16x8_shr(wasm_v128_xor(luma, scaled_alpha), 15);
      const v128_t rounded = wasm_i16x8_q15mulr_sat(wasm_i16x8_abs(luma), magnitude);
      const v128_t offset = wasm_i16x8_sub(wasm_v128_xor(rounded, sign), sign);
      const v128_t prediction = wasm_i16x8_add(base, offset);
      wasm_v128_store(dst + i, wasm_i16x8_min(wasm_i16x8_max(prediction, zero), upper));
    }
  }
#else
  for (int i = 0; i < n * n; i++) dst[i] = clampi(dc[i] + round_signed6(alpha * ac[i]), 0, max_sample);
#endif
}

static void cfl_pred(const uint8_t *dc, const int16_t *ac, int n, int alpha, uint8_t *dst) {
  cfl_predict_samples(dc, ac, n, alpha, 255, dst);
}

#ifdef __wasm_simd128__
static inline int sum_i32x4(v128_t v) {
  return wasm_i32x4_extract_lane(v, 0) + wasm_i32x4_extract_lane(v, 1) +
         wasm_i32x4_extract_lane(v, 2) + wasm_i32x4_extract_lane(v, 3);
}
#endif

// CfL luma AC is centered, with a range of at most 2040. Its squared
// sum is bounded by 32*32*(1020*1020 + 1), so signed 32-bit dots suffice.
static void cfl_moments(int p, int x, int y, int n, const uint8_t *dc, const int16_t *ac,
                        long *cross, long *variance, long *error TINY_ROWS(int rows = 0)) {
#ifdef __wasm_simd128__
  v128_t xy = wasm_i32x4_splat(0), xx = xy, ee = xy;
  for (int r = 0; r < TINY_HEIGHT; ++r) {
    const uint8_t *src = &E.src[p][y + r][x];
    for (int c = 0; c < n; c += 8) {
      const int i = r * n + c;
      const v128_t luma = n == 4 ? wasm_v128_load64_zero(ac + i) : wasm_v128_load(ac + i);
      const v128_t base = n == 4 ? wasm_v128_load32_zero(dc + i) : wasm_v128_load64_zero(dc + i);
      const v128_t original = n == 4 ? wasm_v128_load32_zero(src + c) : wasm_v128_load64_zero(src + c);
      const v128_t diff = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(original),
                                         wasm_u16x8_extend_low_u8x16(base));
      xy = wasm_i32x4_add(xy, wasm_i32x4_dot_i16x8(diff, luma));
      if (p == 1) xx = wasm_i32x4_add(xx, wasm_i32x4_dot_i16x8(luma, luma));
      ee = wasm_i32x4_add(ee, wasm_i32x4_dot_i16x8(diff, diff));
    }
  }
  *cross = sum_i32x4(xy);
  if (p == 1) *variance = sum_i32x4(xx);
  *error = sum_i32x4(ee);
#else
  long xy = 0, xx = 0, ee = 0;
  for (int r = 0; r < TINY_HEIGHT; ++r) for (int c = 0; c < n; ++c) {
    const int i = r * n + c;
    const int diff = E.src[p][y + r][x + c] - dc[i];
    xy += diff * ac[i];
    if (p == 1) xx += ac[i] * ac[i];
    ee += diff * diff;
  }
  *cross = xy;
  if (p == 1) *variance = xx;
  *error = ee;
#endif
}

// On WASM long is 32 bits. The moments of a 32x32 block fit, but
// scaling the cross product by 64 or either error by 100 may overflow.
static int cfl_slope(long cross, long variance) {
  if (!variance) return 0;
  const long rounding = cross >= 0 ? variance / 2 : -variance / 2;
  return clampi((int)(((int64_t)cross * 64 + rounding) / variance), -16, 16);
}

static bool cfl_over_limit(long error, long reference, int percent) {
  return (int64_t)error * 100 > (int64_t)reference * percent;
}

// Materialize and score a CfL candidate in one pass. Charge the same
// predictor and score visits so the search controller keeps its budget.
#ifdef TINY_THREE_PRICE
// Chroma detail finer than 2x2: four times the squared deviation of both planes from their 2x2 means.
static int64_t chroma_detail(int x, int y, int n TINY_ROWS(int rows)) {
  WK(sad_px, 2 * n * TINY_HEIGHT);
#ifdef __wasm_simd128__
  // Each lane scores one 2x2 group. Even the full 32x32 score fits in int32_t.
  v128_t power = wasm_i32x4_splat(0);
  for (int p = 1; p < 3; ++p) {
    for (int r = 0; r < TINY_HEIGHT; r += 2) {
      const uint8_t *top = &E.src[p][y + r][x], *bottom = &E.src[p][y + r + 1][x];
      for (int c = 0; c < n; c += 8) {
        const v128_t a = wasm_u16x8_extend_low_u8x16(n == 4
            ? wasm_v128_load32_zero(top + c) : wasm_v128_load64_zero(top + c));
        const v128_t b = wasm_u16x8_extend_low_u8x16(n == 4
            ? wasm_v128_load32_zero(bottom + c) : wasm_v128_load64_zero(bottom + c));
        const v128_t squares = wasm_i32x4_add(wasm_i32x4_dot_i16x8(a, a), wasm_i32x4_dot_i16x8(b, b));
        const v128_t sums = wasm_u32x4_extadd_pairwise_u16x8(wasm_i16x8_add(a, b));
        power = wasm_i32x4_add(power,
            wasm_i32x4_sub(wasm_i32x4_shl(squares, 2), wasm_i32x4_mul(sums, sums)));
      }
    }
  }
  return sum_i32x4(power);
#else
  int64_t detail = 0;
  for (int p = 1; p < 3; ++p)
    for (int r = 0; r < TINY_HEIGHT; r += 2) {
      const uint8_t *a = &E.src[p][y + r][x], *b = &E.src[p][y + r + 1][x];
      int row = 0;   // n <= 32: at most 16 quads of 4 x 4 x 255^2 / 2
      for (int c = 0; c < n; c += 2) {
        const int v0 = a[c], v1 = a[c + 1], v2 = b[c], v3 = b[c + 1], sum = v0 + v1 + v2 + v3;
        row += 4 * (v0 * v0 + v1 * v1 + v2 * v2 + v3 * v3) - sum * sum;
      }
      detail += row;
    }
  return detail;
#endif
}
#endif
static int cfl_predict_sse(int p, int x, int y, int n, const uint8_t *dc,
                           const int16_t *ac, int alpha, uint8_t *dst TINY_ROWS(int rows = 0)) {
  WK(cfl_px, n * TINY_HEIGHT); WK(sad_px, n * TINY_HEIGHT);
#ifdef __wasm_simd128__
  const v128_t scale = wasm_i16x8_splat(alpha);
  const v128_t bias = wasm_i16x8_splat(32);
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 0; r < TINY_HEIGHT; ++r) {
    const uint8_t *src = &E.src[p][y + r][x];
    for (int c = 0; c < n; c += 8) {
      const int i = r * n + c;
      const v128_t luma = n == 4 ? wasm_v128_load64_zero(ac + i) : wasm_v128_load(ac + i);
      const v128_t base = n == 4 ? wasm_v128_load32_zero(dc + i) : wasm_v128_load64_zero(dc + i);
      const v128_t original = n == 4 ? wasm_v128_load32_zero(src + c) : wasm_v128_load64_zero(src + c);
      const v128_t product = wasm_i16x8_mul(scale, luma);
      const v128_t rounded = wasm_i16x8_shr(
          wasm_i16x8_add(product, wasm_i16x8_add(bias, wasm_i16x8_shr(product, 15))), 6);
      const v128_t pred = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(base), rounded);
      const v128_t clipped = wasm_u8x16_narrow_i16x8(pred, pred);
      if (n == 4) wasm_v128_store32_lane(dst + i, clipped, 0);
      else wasm_v128_store64_lane(dst + i, clipped, 0);
      const v128_t delta = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(original),
                                          wasm_u16x8_extend_low_u8x16(clipped));
      sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(delta, delta));
    }
  }
  return sum_i32x4(sum);
#else
  int sum = 0;
  for (int r = 0; r < TINY_HEIGHT; ++r) for (int c = 0; c < n; ++c) {
    const int i = r * n + c;
    const int pred = clampi(dc[i] + round_signed6(alpha * ac[i]), 0, 255);
    dst[i] = (uint8_t)pred;
    const int delta = E.src[p][y + r][x + c] - pred;
    sum += delta * delta;
  }
  return sum;
#endif
}

#ifdef __wasm_simd128__
// Gather a 4x4 plane block in row order.
static inline v128_t load_cfl4(const uint8_t (&plane)[FH][FW], int x, int y) {
  v128_t block = wasm_v128_load32_zero(&plane[y][x]);
  block = wasm_v128_load32_lane(&plane[y + 1][x], block, 1);
  block = wasm_v128_load32_lane(&plane[y + 2][x], block, 2);
  return wasm_v128_load32_lane(&plane[y + 3][x], block, 3);
}

struct CflFit {
  long cross[2], error[2], variance;
  int mean;
};

// The DC planes are constant. Accumulate moments against uncentered luma,
// then subtract the same rounded mean used by the ordinary predictor.
template <bool Small>
static CflFit fit_both_chroma(int x, int y, int n, int u0, int v0, uint8_t *packed_luma) {
  const v128_t udc = wasm_i16x8_splat(u0), vdc = wasm_i16x8_splat(v0);
  v128_t lum = wasm_i32x4_splat(0), lum2 = lum;
  v128_t usum = lum, vsum = lum, ucross = lum, vcross = lum, uerr = lum, verr = lum;
  const auto accumulate = [&](v128_t luma, v128_t source_u, v128_t source_v) {
    const v128_t du = wasm_i16x8_sub(source_u, udc);
    const v128_t dv = wasm_i16x8_sub(source_v, vdc);
    lum = wasm_i32x4_add(lum, wasm_i32x4_extadd_pairwise_i16x8(luma));
    lum2 = wasm_i32x4_add(lum2, wasm_i32x4_dot_i16x8(luma, luma));
    usum = wasm_i32x4_add(usum, wasm_i32x4_extadd_pairwise_i16x8(du));
    vsum = wasm_i32x4_add(vsum, wasm_i32x4_extadd_pairwise_i16x8(dv));
    ucross = wasm_i32x4_add(ucross, wasm_i32x4_dot_i16x8(du, luma));
    vcross = wasm_i32x4_add(vcross, wasm_i32x4_dot_i16x8(dv, luma));
    uerr = wasm_i32x4_add(uerr, wasm_i32x4_dot_i16x8(du, du));
    verr = wasm_i32x4_add(verr, wasm_i32x4_dot_i16x8(dv, dv));
  };
  if constexpr (Small) {
    const v128_t luma = load_cfl4(E.rec[0], x, y);
    const v128_t u = load_cfl4(E.src[1], x, y);
    const v128_t v = load_cfl4(E.src[2], x, y);
    accumulate(wasm_u16x8_extend_low_u8x16(luma), wasm_u16x8_extend_low_u8x16(u), wasm_u16x8_extend_low_u8x16(v));
    accumulate(wasm_u16x8_extend_high_u8x16(luma), wasm_u16x8_extend_high_u8x16(u), wasm_u16x8_extend_high_u8x16(v));
    wasm_v128_store(packed_luma, luma);
  } else {
    for (int r = 0; r < n; ++r) {
      const uint8_t *reconstructed = &E.rec[0][y + r][x];
      const uint8_t *src_u = &E.src[1][y + r][x], *src_v = &E.src[2][y + r][x];
      for (int c = 0; c < n; c += 8) {
        const v128_t luma = wasm_v128_load64_zero(reconstructed + c);
        const v128_t u = wasm_v128_load64_zero(src_u + c);
        const v128_t v = wasm_v128_load64_zero(src_v + c);
        accumulate(wasm_u16x8_extend_low_u8x16(luma), wasm_u16x8_extend_low_u8x16(u), wasm_u16x8_extend_low_u8x16(v));
        wasm_v128_store64_lane(packed_luma + r * n + c, luma, 0);
      }
    }
  }
  const int luma_sum = sum_i32x4(lum), count = n * n;
  const int average = (luma_sum * 8 + (count >> 1)) >> (2 * ilog2(n));
  // Unsigned intermediates may wrap, but the centered squared sum is
  // bounded by count * (1020*1020 + 1), so the final result is exact.
  const uint32_t offset = uint32_t(average);
  const uint32_t variance = 64u * uint32_t(sum_i32x4(lum2)) -
      16u * offset * uint32_t(luma_sum) + offset * offset * uint32_t(count);
  return {{8 * sum_i32x4(ucross) - average * sum_i32x4(usum),
           8 * sum_i32x4(vcross) - average * sum_i32x4(vsum)},
          {sum_i32x4(uerr), sum_i32x4(verr)}, (long)variance, average};
}

static inline v128_t center_cfl_luma(v128_t raw, v128_t average) {
  return wasm_i16x8_sub(wasm_i16x8_shl(wasm_u16x8_extend_low_u8x16(raw), 3), average);
}

static void materialize_centered_luma(const uint8_t *packed_luma, int n, int average, int16_t *ac) {
  const v128_t offset = wasm_i16x8_splat(average);
  for (int i = 0; i < n * n; i += 16) {
    const v128_t raw = wasm_v128_load(packed_luma + i);
    wasm_v128_store(ac + i, center_cfl_luma(raw, offset));
    const v128_t high = wasm_i16x8_sub(wasm_i16x8_shl(wasm_u16x8_extend_high_u8x16(raw), 3), offset);
    wasm_v128_store(ac + i + 8, high);
  }
}

// A packet contains 16 adjacent packed luma pixels. Gather chroma from
// four 4-sample rows, two 8-sample rows, or one contiguous row segment.
template<int N>
static inline v128_t load_cfl_packet(const uint8_t (&plane)[FH][FW],
                                     int x, int y, int row, int column) {
  if constexpr (N == 4) {
    return load_cfl4(plane, x, y);
  } else if constexpr (N == 8) {
    const v128_t first = wasm_v128_load64_zero(&plane[y + row][x]);
    return wasm_v128_load64_lane(&plane[y + row + 1][x], first, 1);
  } else {
    return wasm_v128_load(&plane[y + row][x + column]);
  }
}

static inline v128_t cfl_packet_prediction(v128_t luma, v128_t offset,
                                          v128_t scale, v128_t base, v128_t bias) {
  const v128_t centered = wasm_i16x8_sub(wasm_i16x8_shl(luma, 3), offset);
  const v128_t product = wasm_i16x8_mul(centered, scale);
  const v128_t correction = wasm_i16x8_shr(product, 15);
  const v128_t rounded = wasm_i16x8_shr(wasm_i16x8_add(product, wasm_i16x8_add(bias, correction)), 6);
  return wasm_i16x8_add(base, rounded);
}

template<int N>
static TINY_WASM_NOINLINE int cfl_sse_packets(const uint8_t (&plane)[FH][FW], int x, int y,
                                             int dc, const uint8_t *luma, int average,
                                             int alpha, uint8_t *dst) {
  const v128_t offset = wasm_i16x8_splat(average), scale = wasm_i16x8_splat(alpha);
  const v128_t base = wasm_i16x8_splat(dc), bias = wasm_i16x8_splat(32);
  v128_t total = wasm_i32x4_splat(0);
  for (int i = 0; i < N * N; i += 16) {
    const v128_t pixels = wasm_v128_load(luma + i);
    const v128_t source = load_cfl_packet<N>(plane, x, y, i / N, i % N);
    const v128_t low = cfl_packet_prediction(wasm_u16x8_extend_low_u8x16(pixels), offset, scale, base, bias);
    const v128_t high = cfl_packet_prediction(wasm_u16x8_extend_high_u8x16(pixels), offset, scale, base, bias);
    const v128_t predicted = wasm_u8x16_narrow_i16x8(low, high);
    wasm_v128_store(dst + i, predicted);
    const v128_t error_low = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(source), wasm_u16x8_extend_low_u8x16(predicted));
    const v128_t error_high = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(source), wasm_u16x8_extend_high_u8x16(predicted));
    total = wasm_i32x4_add(total, wasm_i32x4_add(wasm_i32x4_dot_i16x8(error_low, error_low),
                                                   wasm_i32x4_dot_i16x8(error_high, error_high)));
  }
  return sum_i32x4(total);
}

// Score a single slope from the packed luma used by the shared fit.
static int cfl_sse_with_luma_bytes(int p, int x, int y, int n, int dc, const uint8_t *packed_luma,
                                  int average, int alpha, uint8_t *dst) {
  WK(cfl_px, n * n);
  WK(sad_px, n * n);
  if (n == 4) return cfl_sse_packets<4>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
  if (n == 8) return cfl_sse_packets<8>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
  if (n == 16) return cfl_sse_packets<16>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
  return cfl_sse_packets<32>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
}

#endif

typedef struct { float J; int bits; } cost_t;

// tx_depth of an intra block > 4x4 (TX_MODE_SELECT only). txw: luma transform width per 4x4 cell of the coded neighbours
// (libaom get_tx_size_context: neighbour transform at least as wide / high as this block's largest transform).
static void tx_depth_sym(sink_t *k, uint8_t (*txw)[MI], int x, int y, int n, int depth) {
  if (!g_txsel || n == 4) return;
  int cat = ilog2(n) - 3;
  int ctx = (has_above(y) && tx_above(txw[(y >> 2) - 1][x >> 2]) >= n) + (has_left(x) && tx_left(txw[y >> 2][(x >> 2) - 1]) >= n);
  S(k, E.mc.tx_size[cat][ctx], depth, cat ? 3 : 2);
}
#ifdef __wasm_simd128__
static inline v128_t sad_pairs(v128_t a, v128_t b) {
  v128_t diff = wasm_i8x16_sub(wasm_u8x16_max(a, b), wasm_u8x16_min(a, b));
  return wasm_u32x4_extadd_pairwise_u16x8(wasm_u16x8_extadd_pairwise_u8x16(diff));
}
#endif

static TINY_TP_SIZE int sad_pred(int x, int y, int n, const uint8_t *pred) {
  WK(sad_px, n * n);
#ifdef __wasm_simd128__
  const uint8_t *src = (const uint8_t *)&E.src[0] + y * FW + x;
  v128_t sums = wasm_i32x4_splat(0);
  if (n == 4) {
    v128_t rows = wasm_v128_load32_zero(src);
    rows = wasm_v128_load32_lane(src + FW, rows, 1);
    rows = wasm_v128_load32_lane(src + 2 * FW, rows, 2);
    rows = wasm_v128_load32_lane(src + 3 * FW, rows, 3);
    sums = sad_pairs(rows, wasm_v128_load(pred));
  } else if (n == 8) {
    for (int r = 0; r < 8; r += 2) {
      v128_t rows = wasm_v128_load64_zero(src + r * FW);
      rows = wasm_v128_load64_lane(src + (r + 1) * FW, rows, 1);
      sums = wasm_i32x4_add(sums, sad_pairs(rows, wasm_v128_load(pred + r * 8)));
    }
  } else {
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c += 16) {
      v128_t a = wasm_v128_load(&E.src[0][y + r][x + c]);
      v128_t b = wasm_v128_load(pred + r * n + c);
      sums = wasm_i32x4_add(sums, sad_pairs(a, b));
    }
  }
  return wasm_i32x4_extract_lane(sums, 0) + wasm_i32x4_extract_lane(sums, 1) +
         wasm_i32x4_extract_lane(sums, 2) + wasm_i32x4_extract_lane(sums, 3);
#else
  int s = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) s += abs(E.src[0][y + r][x + c] - pred[r * n + c]);
  return s;
#endif
}

static bool constant_edges(const edges_t *edges, int n);
static void count_constant_prediction(const edges_t *edges, int n, int mode, int delta);

// All modes for this 8x8 transform split use the same four source blocks.
struct SplitModeSad {
  edges_t *edges;
  int x, y;
#ifdef __wasm_simd128__
  v128_t source[4];
#endif
  int flat_sad[4];
  SplitEdgeCache cache[4];

  SplitModeSad(edges_t *e, int xx, int yy) : edges(e), x(xx), y(yy) {
    for (int i = 0; i < 4; ++i) {
      const int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
      edges[i].kept = &cache[i];
      flat_sad[i] = -1;
#ifdef __wasm_simd128__
      v128_t a = wasm_v128_load32_zero(&E.src[0][sy][sx]);
      a = wasm_v128_load32_lane(&E.src[0][sy + 1][sx], a, 1);
      a = wasm_v128_load32_lane(&E.src[0][sy + 2][sx], a, 2);
      source[i] = wasm_v128_load32_lane(&E.src[0][sy + 3][sx], a, 3);
      if (constant_edges(edges + i, 4))
        flat_sad[i] = sum_i32x4(sad_pairs(source[i], wasm_i8x16_splat(edges[i].above[0])));
#else
      if (constant_edges(edges + i, 4)) {
        int value = 0;
        for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c)
          value += abs(E.src[0][sy + r][sx + c] - edges[i].above[0]);
        flat_sad[i] = value;
      }
#endif
    }
  }

#ifdef TINY_THREE_PRICE
  const bool transformed = tp_blocks.active;
#else
  static constexpr bool transformed = false;
#endif
  int score(int mode, int delta) const {
    int score = 0;
    for (int i = 0; i < 4; ++i) {
      if (flat_sad[i] >= 0 && !transformed) {
        count_constant_prediction(edges + i, 4, mode, delta);
        WK(sad_px, 16);
        score += flat_sad[i];
        continue;
      }
      uint8_t predicted[16];
      predict_e(edges + i, 4, mode, delta, predicted);
#ifdef TINY_THREE_PRICE
      if (transformed) { score += transformed_difference(0, x + (i & 1) * 4, y + (i >> 1) * 4, 4, 4, predicted); continue; }
#endif
#ifdef __wasm_simd128__
      WK(sad_px, 16);
      score += sum_i32x4(sad_pairs(source[i], wasm_v128_load(predicted)));
#else
      score += sad_pred(x + (i & 1) * 4, y + (i >> 1) * 4, 4, predicted);
#endif
    }
    return score;
  }
};
static const uint8_t txb_skip_ctx4[5][5] = {{1, 2, 2, 2, 3}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {3, 5, 5, 5, 6}};

// filter_intra_mode_info (after palette_mode_info): blocks up to 32x32 with DC_PRED and no luma palette, when enabled
static void fi_syntax(sink_t *k, int n, const blk_t *t) {
  if (!g_fion || t->ymode != DC_PRED || t->pn[0] || n > 32) return;
  S(k, E.fi_cdf[n == 4 ? 0 : n == 8 ? 1 : n == 16 ? 2 : 3], t->fi ? 1 : 0, 2);
  if (t->fi) S(k, E.fim_cdf, t->fi - 1, 5);
}
static void cfl_alpha_symbols(sink_t *k, int js, int idx) {
  const int su = (js + 1) / 3, sv = (js + 1) % 3;
  S(k, E.mc.cfl_sign, js, 8);
  if (su) S(k, E.mc.cfl_alpha[js - 2], idx >> 4, 16);
  if (sv) S(k, E.mc.cfl_alpha[sv * 3 + su - 3], idx & 15, 16);
}
// Mode-info bits for a leaf (decision pass, uses the CDF state at superblock start and neighbour modes).
static TINY_WASM_SIZE int mode_bits_cached(int x, int y, int n, const blk_t *t, int luma_map_cost) {
  sink_t k = {0, 0};
  int x4 = x >> 2, y4 = y >> 2, ymode = t->ymode;
  int am = has_above(y) ? E.mi_ymode[y4 - 1][x4] : DC_PRED, lm = has_left(x) ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
  int sc = (has_above(y) ? E.mi_skip[y4 - 1][x4] : 0) + (has_left(x) ? E.mi_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], t->skip, 2);
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], ymode, 13);
  if (n >= 8 && is_directional(ymode)) S(&k, E.mc.angle_delta[ymode - 1], t->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;
  const bool chroma = !E.mono && has_chroma(x, y, n);
  if (chroma) S(&k, E.mc.uv[cfl_ok][ymode], t->uvmode, cfl_ok ? 14 : 13);
  if (chroma && t->uvmode == UV_CFL) cfl_alpha_symbols(&k, t->cfl_js, t->cfl_idx);
  if (!E.mono && n >= 8 && is_directional(t->uvmode)) S(&k, E.mc.angle_delta[t->uvmode - 1], t->uad + 3, 7);
  pal_info(&k, mi_lvl, x, y, n, t);
  fi_syntax(&k, n, t);
  if (luma_map_cost < 0) pal_map(&k, 0, x, y, n, t->pn[0]);
  else k.cost += luma_map_cost;
  chroma_pal_map(&k, x, y, n, t->pn[1]);
  tx_depth_sym(&k, E.mi_tx, x, y, n, t->txsp);
  return k.cost;
}

static int mode_bits(int x, int y, int n, const blk_t *t) {
  return mode_bits_cached(x, y, n, t, -1);
}

// Reuse syntax prices across the leaf trials that use DC chroma and no
// palettes or filter intra. The neighbour and CDF state stay fixed until
// the leaf is chosen.
struct PlainModeCost {
  const cdf_t *luma;
  const cdf_t *depth;
  int common;
  int dc_mode_extra = -1;
  int x, y, n;
  bool cfl_ok;

  PlainModeCost(int xx, int yy, int width) : x(xx), y(yy), n(width) {
    const int x4 = x >> 2, y4 = y >> 2;
    const int above = has_above(y) ? E.mi_ymode[y4 - 1][x4] : DC_PRED;
    const int left = has_left(x) ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
    luma = E.mc.kf_y[intra_ctx[above]][intra_ctx[left]];
    const int skip_ctx = (has_above(y) ? E.mi_skip[y4 - 1][x4] : 0) + (has_left(x) ? E.mi_skip[y4][x4 - 1] : 0);
    common = sym_cost(E.mc.skip[skip_ctx], n == 64);
    if (n >= 8 && !E.mono) common += sym_cost(E.mc.pal_uv_mode[0], 0);
    cfl_ok = E.lossless ? n == 4 : n <= 32;
    depth = nullptr;
    if (g_txsel && n != 4) {
      const int ctx = (has_above(y) && tx_above(E.mi_tx[y4 - 1][x4]) >= n) + (has_left(x) && tx_left(E.mi_tx[y4][x4 - 1]) >= n);
      depth = E.mc.tx_size[ilog2(n) - 3][ctx];
    }
  }

  int price(int mode, int angle, int split = 0) {
    int bits = common + sym_cost(luma, mode);
    if (!E.mono && has_chroma(x, y, n)) bits += sym_cost(E.mc.uv[cfl_ok][mode], DC_PRED);
    if (depth) bits += sym_cost(depth, split);
    if (mode == DC_PRED) {
      if (dc_mode_extra < 0) {
        dc_mode_extra = 0;
        if (n >= 8) dc_mode_extra += sym_cost(E.mc.pal_y_mode[2 * (ilog2(n) - 3)][palette_context(mi_lvl, x, y)], 0);
        if (g_fion && n <= 32)
          dc_mode_extra += sym_cost(E.fi_cdf[ilog2(n) - 2], 0);
      }
      bits += dc_mode_extra;
    } else if (n >= 8 && is_directional(mode)) {
      bits += sym_cost(E.mc.angle_delta[mode - 1], angle + 3);
    }
    return bits;
  }
};

static void set_mi(int x, int y, int n, int skip, int ymode, int txw) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) { E.mi_skip[(y >> 2) + r][(x >> 2) + c] = skip; E.mi_ymode[(y >> 2) + r][(x >> 2) + c] = ymode; E.mi_tx[(y >> 2) + r][(x >> 2) + c] = txw; }
}



#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix);

// The ordinary search holds work back for later candidates at high quality; the priced options decide at every quality.
static inline bool reserves_candidates() {
#ifdef TINY_THREE_PRICE
  return false;
#else
  return E.reserve_candidates;
#endif
}

static bool candidate_affordable(double work) {
#ifdef TINY_THREE_PRICE
  (void)work;
  return !tp_blocks.active || !E.block_work_limited;   // the block's option, priced by mu, decides
#else
  return !E.budget_floor || measured_work(tuning::tile_work_mix) + work <=
      (reserves_candidates() ? E.candidate_work_deadline : E.block_work_deadline);
#endif
}
#endif

#if defined(__wasm_simd128__)
// The same 8x8 to 64x64 stencil supplies the directional structure
// tensor and the partition activity. Exclude the last column in both
// directions, including on the right edge of the frame.
struct GradientTensor {
  int xx, yy, xy;
  // Every integer prefix of the scalar float sums is exact through
  // 2^24. The sum of absolute cross products is bounded by (xx + yy)/2.
  bool exact() const { return xx <= (1 << 24) && yy <= (1 << 24); }
};

template<bool tensor>
static inline auto gradient_sums(int x, int y, int n) {
  v128_t xx = wasm_i32x4_splat(0), yy = xx, xy = xx;
  const v128_t mask = wasm_i16x8_make(-1, -1, -1, -1, -1, -1, -1, 0);
  for (int r = 0; r < n - 1; ++r) {
    const uint8_t *row = &E.src[0][y + r][x];
    for (int c = 0; c < n; c += 8) {
      const v128_t a = wasm_u16x8_load8x8(row + c);
      const v128_t b = wasm_u16x8_load8x8(&E.src[0][y + r + 1][x + c]);
      v128_t dy = wasm_i16x8_sub(b, a);
      v128_t right;
      if (c + 8 == n) {
        right = wasm_i16x8_shuffle(a, a, 1, 2, 3, 4, 5, 6, 7, 7);
        dy = wasm_v128_and(dy, mask);
      } else right = wasm_u16x8_load8x8(row + c + 1);
      const v128_t dx = wasm_i16x8_sub(right, a);
      if constexpr (tensor) {
        xx = wasm_i32x4_add(xx, wasm_i32x4_dot_i16x8(dx, dx));
        yy = wasm_i32x4_add(yy, wasm_i32x4_dot_i16x8(dy, dy));
        xy = wasm_i32x4_add(xy, wasm_i32x4_dot_i16x8(dx, dy));
      } else {
        const v128_t delta = wasm_i16x8_add(wasm_i16x8_abs(dx), wasm_i16x8_abs(dy));
        xx = wasm_i32x4_add(xx, wasm_i32x4_extadd_pairwise_i16x8(delta));
      }
    }
  }
  if constexpr (tensor) return GradientTensor{sum_i32x4(xx), sum_i32x4(yy), sum_i32x4(xy)};
  else return sum_i32x4(xx);
}

// The luma search always scores the three smooth predictors and Paeth.
// Generate and score them together while the top edge is in registers.
static void score_smooth_paeth(const edges_t *ed, int x, int y, int n,
                                uint8_t dst[4][64 * 64], int sad[4]) {
  static_assert(SMOOTH_V_PRED == SMOOTH_PRED + 1 && SMOOTH_H_PRED == SMOOTH_PRED + 2 &&
                PAETH_PRED == SMOOTH_PRED + 3 && UV_CFL == PAETH_PRED + 1);
  WK(pred, 4); WK(pred_px, 4 * n * n); WK(sad_px, 4 * n * n);
  const uint8_t *weights = sm_w + n - 4;
  const v128_t corner = wasm_i16x8_splat(ed->above[0]);
  const int tr = ed->above[n], bl = ed->left[n];
  for (int c = 0; c < n; c += 8) {
    const int *a = ed->above + 1 + c;
    const v128_t top = wasm_i16x8_narrow_i32x4(wasm_v128_load(a), wasm_v128_load(a + 4));
    const v128_t delta = wasm_i16x8_sub(top, corner);
    const v128_t pl = wasm_i16x8_abs(delta);
    const v128_t w = wasm_u16x8_load8x8(weights + c);
    const v128_t vertical = wasm_i16x8_sub(top, wasm_i16x8_splat(bl));
    v128_t sums[4] = {};  // At most 64 rows times 255 per lane.
    for (int r = 0; r < n; r++) {
      const int side = ed->left[r + 1];
      const v128_t left = wasm_i16x8_splat(side);
      const v128_t diff = wasm_i16x8_sub(left, corner);
      const v128_t pa = wasm_i16x8_abs(diff);
      const v128_t pt = wasm_i16x8_abs(wasm_i16x8_add(delta, diff));
      const v128_t use_left = wasm_i16x8_le(pl, wasm_i16x8_min(pa, pt));
      const v128_t other = wasm_v128_bitselect(top, corner, wasm_i16x8_le(pa, pt));
      const v128_t paeth = wasm_v128_bitselect(left, other, use_left);
      // The two unrounded axis predictions are at most 255*256.
      // Rounded average adds one, so use 128 + 127 to get the exact
      // 2-D bias of 256. Restore the extra unit for horizontal alone.
      const v128_t v = wasm_i16x8_add(wasm_i16x8_splat(256 * bl + 128),
                         wasm_i16x8_mul(wasm_i16x8_splat(weights[r]), vertical));
      const v128_t h = wasm_i16x8_add(wasm_i16x8_splat(256 * tr + 127),
                         wasm_i16x8_mul(w, wasm_i16x8_splat(side - tr)));
      const v128_t p[4] = {
        wasm_u16x8_shr(wasm_u16x8_avgr(v, h), 8), wasm_u16x8_shr(v, 8),
        wasm_u16x8_shr(wasm_i16x8_add(h, wasm_i16x8_splat(1)), 8), paeth
      };
      const v128_t src = wasm_u16x8_load8x8(&E.src[0][y + r][x + c]);
      for (int i = 0; i < 4; ++i) {
        wasm_v128_store64_lane(dst[i] + r * n + c, wasm_u8x16_narrow_i16x8(p[i], p[i]), 0);
        sums[i] = wasm_i16x8_add(sums[i], wasm_i16x8_abs(wasm_i16x8_sub(p[i], src)));
      }
    }
    for (int i = 0; i < 4; ++i)
      sad[i] += sum_i32x4(wasm_u32x4_extadd_pairwise_u16x8(sums[i]));
  }
}
#endif


// Only the adjacent samples contribute to DC. Leave the extended
// reference arrays and directional filters for an actual angle search.
static TINY_TP_SIZE TINY_TP_APART void predict_dc(int p, int x, int y, int n, uint8_t *dst) {
  int sum = 0;
  if (has_left(x)) for (int r = y; r < y + n; ++r) sum += E.rec[p][r][x - 1];
  if (has_above(y)) for (int c = x; c < x + n; ++c) sum += E.rec[p][y - 1][c];
  const int shift = ilog2(n) + (has_left(x) && has_above(y));
  const int value = has_left(x) || has_above(y) ? (sum + (1 << (shift - 1))) >> shift : 128;
  WK(pred, 1); WK(pred_px, n * n);
  memset(dst, value, n * n);
}

// Chroma in a skipped 64x64 block uses four 32x32 transforms. An
// internal edge is just a copy of the previous DC value. Keep the four
// values until palette selection instead of materializing two planes.
static TINY_TP_SIZE TINY_TP_APART int chroma_dc32(int p, int x, int y, int sub, uint8_t dc[4]) {
  int sum = 0;
  if (sub & 1) sum += 32 * dc[sub - 1];
  else if (has_left(x)) for (int r = y; r < y + 32; ++r) sum += E.rec[p][r][x - 1];
  if (sub & 2) sum += 32 * dc[sub - 2];
  else if (has_above(y)) for (int c = x; c < x + 32; ++c) sum += E.rec[p][y - 1][c];
  const int value = has_left(x) && has_above(y) ? (sum + 32) >> 6 : has_left(x) || has_above(y) ? (sum + 16) >> 5 : 128;
  dc[sub] = (uint8_t)value;
  WK(pred, 1); WK(pred_px, 32 * 32); WK(sad_px, 32 * 32);
#ifdef __wasm_simd128__
  const v128_t base = wasm_i16x8_splat(value);
  v128_t error = wasm_i32x4_splat(0);
  for (int r = y; r < y + 32; ++r) for (int c = x; c < x + 32; c += 16) {
    const v128_t src = wasm_v128_load(&E.src[p][r][c]);
    const v128_t lo = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(src), base);
    const v128_t hi = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(src), base);
    error = wasm_i32x4_add(error, wasm_i32x4_dot_i16x8(lo, lo));
    error = wasm_i32x4_add(error, wasm_i32x4_dot_i16x8(hi, hi));
  }
  return sum_i32x4(error);
#else
  int error = 0;
  for (int r = y; r < y + 32; ++r) for (int c = x; c < x + 32; ++c) {
    int d = E.src[p][r][c] - value;
    error += d * d;
  }
  return error;
#endif
}


static bool constant_edges(const edges_t *edges, int n) {
  const int value = edges->above[0];
  if (edges->above[1] != value || edges->left[1] != value ||
      edges->above[n] != value || edges->left[n] != value ||
      edges->above[2 * n] != value || edges->left[2 * n] != value)
    return false;
#ifdef __wasm_simd128__
  const v128_t expected = wasm_i32x4_splat(value);
  for (int i = 1; i <= 2 * n; i += 4) {
    const v128_t above = wasm_v128_xor(wasm_v128_load(edges->above + i), expected);
    const v128_t left = wasm_v128_xor(wasm_v128_load(edges->left + i), expected);
    if (wasm_v128_any_true(wasm_v128_or(above, left))) return false;
  }
#else
  for (int i = 2; i < 2 * n; ++i)
    if (edges->above[i] != value || edges->left[i] != value) return false;
#endif
  return true;
}

// Preserve the direction filter cache and search work charges when
// several predictors are known to produce the same constant block.
static void count_constant_prediction(const edges_t *edges, int n, int mode, int delta) {
  WK(pred, 1); WK(pred_px, n * n);
  if (!is_directional(mode) || ((mode == V_PRED || mode == H_PRED) && !delta)) return;
  WK(pred_dir_px, n * n);
  if (!g_ief_on) return;
  const int angle = mode_angle[mode] + 3 * delta;
  if (angle == 90 || angle == 180) return;
  const bool above = angle < 180, left = angle > 90;
  if ((!above && !edges->hl) || (!left && !edges->ha)) return;
  if (above) dir_edge(edges, 0, left, angle - 90, n, 255);
  if (left) dir_edge(edges, 1, above, angle - 180, n, 255);
}


// Encodes the leaf block at (x,y) with size n = 4 << lvl. Returns J.
static uint8_t best_pm[2][64 * 64];   // the winning luma and chroma palette maps of the block being searched

#ifdef TINY_THREE_PRICE
constexpr bool chroma_palette_needs_luma() { return false; }   // the price decides
#else
static bool chroma_palette_needs_luma() { return E.settings->uvp; }
#endif
#ifdef TINY_THREE_PRICE
#include "rect_tx.inc"
#endif
// Chroma of a block whose luma is decided and reconstructed: fills b's chroma fields, writes reconstruction and
// coefficients, returns the cost beyond the luma search's (which priced the mode bits of plain DC chroma).
#ifdef TINY_THREE_PRICE
static TINY_TP_APART TINY_WASM_SIZE void cfl_signal(const int *alpha, int &js, int &idx) {
  const auto sign = [](int a) { return a ? a < 0 ? 1 : 2 : 0; };
  const auto size = [](int a) { return a ? abs(a) - 1 : 0; };
  js = sign(alpha[0]) * 3 + sign(alpha[1]) - 1; idx = size(alpha[0]) << 4 | size(alpha[1]);
}
#endif
struct chroma_trial_t {
  const uint8_t *pred[2];
  int16_t lev[2][32 * 32];
  int eob[2], tx[2];
#ifdef TINY_THREE_PRICE
  float cost[2];
  uint64_t samples[2], coding[2], priced[2];
  uint32_t coefficients[2];
#endif

  // Codes both residuals against the predictions; the reconstruction is not written. A plane predicted as in the
  // trial `done` keeps that trial's levels and cost, and is charged the same work, so the controller decides as if
  // it had been coded again.
  // `tall`: the block, where its sides differ.
#ifdef TINY_THREE_PRICE
  TINY_WASM_NOINLINE float code(int x, int y, int n, const chroma_trial_t *done, const RectBlock *tall, float limit = 1e30f) {   // limit: what it has to beat
    const int rows = tall ? tall->h : n;
#else
  TINY_WASM_NOINLINE float code(int x, int y, int n, const chroma_trial_t *done) {
#endif
    float J = 0;
    g_nowr = 1;
    for (int p = 0; p < 2; p++) {
#ifdef TINY_THREE_PRICE
      if (done && done->pred[p] == pred[p]) {
        eob[p] = done->eob[p]; tx[p] = done->tx[p];
        memcpy(lev[p], done->lev[p], n * rows * 2);
        sample_work += done->samples[p]; coding_work += done->coding[p]; tp_work += done->priced[p];
        prefix_rdoq_work += done->coefficients[p]; ++transform_calls;
        J += done->cost[p];
#ifdef TINY_THREE_PRICE
        cost[p] = done->cost[p];
#endif
        continue;
      }
      if (limit < 1e29f) finish_rival = limit - J;
      samples[p] = sample_work; coding[p] = coding_work; priced[p] = tp_work; coefficients[p] = prefix_rdoq_work;
      if (tall) {
        const int type = g_ftx < 0 ? int(TX_DCT) : g_ftx;
        RectResidual coded;
        rect_code(p + 1, *tall, pred[p], DC_PRED, &type, 1, coded);
        eob[p] = coded.eob; tx[p] = coded.type; cost[p] = coded.cost;
        memcpy(lev[p], coded.lev, n * rows * 2);
        J += cost[p];
      } else
      J += cost[p] = code_plane(p + 1, x, y, n, pred[p], lev[p], &eob[p], &tx[p], DC_PRED, 0, 7);
      samples[p] = sample_work - samples[p]; coding[p] = coding_work - coding[p]; priced[p] = tp_work - priced[p];
      coefficients[p] = prefix_rdoq_work - coefficients[p];
#else
      J += code_plane(p + 1, x, y, n, pred[p], lev[p], &eob[p], &tx[p], DC_PRED, 0, 7);
#endif
    }
    g_nowr = 0;
    return J;
  }
};
// `merge`: cost before the chroma, cost beside the block and the cost to beat. A merge that loses writes nothing but
// its palette map, and is charged the work it leaves out, so that the prices stay as they are.
#ifdef TINY_THREE_PRICE
#include "slow.inc"
#endif
// (lx, ly) and ln are the block's luma position and size; x, y, n and h its chroma's.
static TINY_WASM_SIZE float eval_chroma(int lx, int ly, int lvl, blk_t *b, const float *merge = nullptr) {
  const int ln = 4 << lvl;
#ifdef TINY_THREE_PRICE
  const int bx = lx & (ss_x ? ~7 : ~0), by = ly & (ss_y ? ~7 : ~0);   // where the chroma's pixels begin
  const int x = plane_x(1, bx), y = plane_y(1, by), n = ln >> ss_x > 4 ? ln >> ss_x : 4, h = ln >> ss_y > 4 ? ln >> ss_y : 4, lg = ilog2(n);
  const RectBlock tall_block = RectBlock(bx, by, lvl).chroma(), *const tall = h != n ? &tall_block : nullptr;
  const auto chroma_edges = [&](int p, edges_t &edges) { if (tall) rect_edges(*tall, p, x, y, n, h, 0, edges); else get_edges(p, x, y, n, &edges); };
#define TINY_TALL , tall
#else
  const int bx = lx, by = ly, x = lx, y = ly, n = ln, h = n, lg = lvl + 2;
#define TINY_TALL
#endif
  uint8_t pred[64 * 64];
#ifdef TINY_THREE_PRICE
  uint8_t slope_pixels[2][32 * 32];
#endif
  // ---- chroma: DC or CfL
  float Jc = 0; int uvmode = DC_PRED, cfl_js = 0, cfl_idx = 0;
  float c_dir = 1e30f; int dir_m = 0, dir_a = 0;
  if (E.mono || !has_chroma(lx, ly, ln)) {   // alpha: no chroma planes (held at 128 in E.src and E.rec): nothing to search, nothing coded
    b->eob[1] = b->eob[2] = 0;
  } else {
    uint8_t pred_dc[2][32 * 32], pred_dir[2][32 * 32];
    chroma_trial_t dc, cfl, dir, *won = &dc;
    dir.eob[0] = dir.eob[1] = 0;
    uint8_t rec_dc[2][4];
    float J_dc = 0;
#ifdef TINY_THREE_PRICE
    const bool priced = tp_blocks.active && ln <= 32 && !E.grey;
    int dc_defer = (E.settings->ucs > 0 || priced) && ln <= 32 && !E.grey; long ucs_dc = 0, ucs_cfl = -1;   // ultra: DC chroma coded only when CfL's prediction does not win clearly
#else
    int dc_defer = E.settings->ucs > 0 && ln <= 32 && !E.grey; long ucs_dc = 0, ucs_cfl = -1;   // ultra: DC chroma coded only when CfL's prediction does not win clearly
#endif
    if (ln == 64) {   // chroma is predicted only
      for (int p = 1; p < 3; p++) {
        for (int sub = 0; sub < 4; sub++) {
          int sx = (sub & 1) * 32, sy = (sub >> 1) * 32;
          if (ss_x && (sx >= n || sy >= h)) continue;
          J_dc += (float)chroma_dc32(p, x + sx, y + sy, sub, rec_dc[p - 1]);
        }
      }
    } else {
      for (int p = 1; p < 3; p++) {
#ifdef TINY_THREE_PRICE
        if (tall) {
          edges_t edges; chroma_edges(p, edges);
          predict_e(&edges, n, DC_PRED, 0, pred_dc[p - 1]);
        } else
#endif
        predict_dc(p, x, y, n, pred_dc[p - 1]);
        dc.pred[p - 1] = pred_dc[p - 1];
        dc.eob[p - 1] = 1;
      }
      if (!dc_defer) J_dc = dc.code(x, y, n, nullptr TINY_TALL);
#ifdef TINY_THREE_PRICE
      if (priced) {   // a DC residual that quantizes to nothing needs no other predictor
        const float step = float(E.dcq < E.uv_acq ? E.dcq : E.uv_acq) * (lg == 5 && !tall ? 2.0f : 1.0f) * (1.0f - E.settings->qr) / (tall ? 8 : gain_dct[lg - 2]);
        const auto vanishes = [&](int p) { return float(prediction_sse(p, x, y, n, pred_dc[p - 1] TINY_ROWS(h))) < step * step * 0.98f; };
        if (vanishes(1) && vanishes(2)) { dc_defer = 0; J_dc = dc.code(x, y, n, nullptr TINY_TALL); }
      }
#endif
    }
    float J_cfl = 1e30f;
    int alpha_sel[2] = {0, 0};
    uint8_t predictors[3][32 * 32];
    uint8_t *scratch = predictors[2];
    int skip_cfl = E.settings->cs && dc.eob[0] == 0 && dc.eob[1] == 0;
    // At coarse quantization DC can round both chroma residuals to zero
    // even when reconstructed luma predicts their gradients well.
    if (skip_cfl && E.speed_choices && E.cfl_dc_trial_share > 0)
      skip_cfl = !dith(E.cfl_dc_trial_share, lx, ly, lvl);
    if (ln <= 32 && !E.grey && !skip_cfl) {
      int16_t ac[32 * 32];
      J_cfl = 0;
      long s_dc = 0, s_cfl = 0, sxx = 0;
#ifdef __wasm_simd128__
      uint8_t packed_luma[32 * 32];
      const CflFit fit = ss_x ? CflFit{} : n == 4
          ? fit_both_chroma<true>(x, y, n, pred_dc[0][0], pred_dc[1][0], packed_luma)
          : fit_both_chroma<false>(x, y, n, pred_dc[0][0], pred_dc[1][0], packed_luma);
      sxx = fit.variance;
      bool centered = ss_x;
      if (centered) cfl_ac_chroma(bx, by, n, h, ac);
#else
      if (ss_x) cfl_ac_chroma(bx, by, n, h, ac); else cfl_ac(x, y, n, ac);
#endif
      int radius = dith(E.settings->cfr, lx, ly, lvl);
#ifdef TINY_CPP_FEEDBACK
      if (radius && E.budget_floor) {
        // Each extra slope visits both chroma planes twice, to predict and
        // score each sample. Always test the fitted slope itself.
        const double extra_work = tuning::operation_work(
            8.0 * n * h * radius, 0, tuning::tile_work_mix);
        if (!candidate_affordable(extra_work))
          radius = 0;
      }
#endif
      for (int p = 1; p < 3; p++) {
        const uint8_t *flat = pred_dc[p - 1];
        int bestA = 0, bestS = 1 << 30;
        long sxy, s0;
#ifdef __wasm_simd128__
        sxy = fit.cross[p - 1];
        s0 = fit.error[p - 1];
        if (ss_x) cfl_moments(p, x, y, n, flat, ac, &sxy, &sxx, &s0 TINY_ROWS(h));
#else
        cfl_moments(p, x, y, n, flat, ac, &sxy, &sxx, &s0 TINY_ROWS(h));
#endif
        const int est = cfl_slope(sxy, sxx);
        const int first = clampi(est - radius, -16, 16);
        const int last = clampi(est + radius, -16, 16);
        uint8_t *best = predictors[p - 1];
#ifdef __wasm_simd128__
        if (!sxx) {
          // A constant luma block predicts DC at every alpha, including
          // when the first slope wins an exact prediction-error tie.
          WK(cfl_px, (last - first + 1) * n * h);
          WK(sad_px, (last - first + 1) * n * h);
          bestS = (int)s0;
          bestA = first;
          best = pred_dc[p - 1];
        } else {
          if (!centered && last > first) {
            materialize_centered_luma(packed_luma, n, fit.mean, ac);
            centered = true;
          }
#endif
          for (int a = first; a <= last; ++a) {
            if (!a) {   // slope zero is the DC predictor
              WK(cfl_px, n * h); WK(sad_px, n * h);
              if (s0 < bestS) { bestS = (int)s0; bestA = 0; }
              continue;
            }
#ifdef __wasm_simd128__
            const int s = centered ? cfl_predict_sse(p, x, y, n, flat, ac, a, scratch TINY_ROWS(h))
                : cfl_sse_with_luma_bytes(p, x, y, n, flat[0], packed_luma, fit.mean, a, scratch);
#else
            const int s = cfl_predict_sse(p, x, y, n, flat, ac, a, scratch TINY_ROWS(h));
#endif
            if (s < bestS) {
              bestS = s;
              bestA = a;
              uint8_t *previous = best;
              best = scratch;
              scratch = previous;
            }
          }
#ifdef __wasm_simd128__
        }
#endif
        alpha_sel[p - 1] = bestA;
        s_dc += s0;
        s_cfl += bestS;
        cfl.pred[p - 1] = bestA ? best : flat;
      }
      ucs_dc = s_dc; ucs_cfl = s_cfl;
#ifdef TINY_THREE_PRICE
      bool usable = !cfl_over_limit(s_cfl, s_dc, E.settings->cg) && (alpha_sel[0] || alpha_sel[1]);
      // The predictor with the better prospects is coded first, the other one bought: the class is how far CfL's
      // squared error lies below DC's, in quarter octaves.
      const int below = (tuning::three_price::log2_16(s_dc + 1) - tuning::three_price::log2_16(s_cfl + 1)) >> 2;
      if (priced && dc_defer && !(usable && below >= 4)) {
        dc_defer = 0; J_dc = dc.code(x, y, n, nullptr TINY_TALL);
        if (E.settings->cs && !dc.eob[0] && !dc.eob[1]) usable = false;
      }
      LeafOffer cfl_offer(cfl_trial, below, priced && !dc_defer ? J_dc : 0, lx, ly, ln);
      const bool cfl_second = priced && !dc_defer;
      if (cfl_second && usable) usable = cfl_offer.pays(lx, ly, ln);
      if (!usable) {
#else
      if (cfl_over_limit(s_cfl, s_dc, E.settings->cg) || (!alpha_sel[0] && !alpha_sel[1])) {
#endif
        J_cfl = 1e30f;  // Joint sign (0,0) is invalid and needs no transform evaluation.
      } else {
        J_cfl = cfl.code(x, y, n, dc_defer ? nullptr : &dc TINY_TALL);
        int su = alpha_sel[0] == 0 ? 0 : alpha_sel[0] < 0 ? 1 : 2, sv = alpha_sel[1] == 0 ? 0 : alpha_sel[1] < 0 ? 1 : 2;
        cfl_js = su * 3 + sv - 1;
        cfl_idx = ((abs(alpha_sel[0]) ? abs(alpha_sel[0]) - 1 : 0) << 4) | (abs(alpha_sel[1]) ? abs(alpha_sel[1]) - 1 : 0);
#ifdef TINY_THREE_PRICE
        if (cfl_second) cfl_offer.learn(J_dc - J_cfl);
#endif
      }
    }
#ifdef TINY_THREE_PRICE
    if (priced && dc_defer) {
      LeafOffer offer(dc_trial, J_cfl < 1e29f ? (tuning::three_price::log2_16(ucs_dc + 1) - tuning::three_price::log2_16(ucs_cfl + 1)) / 8 - 2 : 0, J_cfl, lx, ly, ln);
      if (J_cfl >= 1e29f || offer.pays(lx, ly, ln)) {
        J_dc = dc.code(x, y, n, J_cfl < 1e29f ? &cfl : nullptr TINY_TALL);
        if (J_cfl < 1e29f) offer.learn(J_cfl - J_dc);
      } else J_dc = 1e30f;
    } else
#endif
    if (dc_defer) {
      bool skip_dc = J_cfl < 1e29f && !cfl_over_limit(ucs_cfl, ucs_dc, E.settings->ucs);
#ifdef TINY_THREE_PRICE
      // Squared error does not say what a residual costs. Blurred chroma (JPEG sources) leaves DC a smooth
      // residual that a few coefficients repair, while CfL's is luma texture it copied in. DC is skipped
      // only when the chroma's own detail explains a quarter of CfL's error.
      if (skip_dc) skip_dc = chroma_detail(x, y, n TINY_ROWS(h)) >= ucs_cfl;
#endif
      J_dc = skip_dc ? 1e30f : dc.code(x, y, n, J_cfl < 1e29f ? &cfl : nullptr TINY_TALL);
    }
    blk_t tb = {0}; tb.ymode = b->ymode; tb.ad = b->ad; tb.pn[0] = b->pn[0]; memcpy(tb.pc, b->pc, 8 * sizeof(pal_sample_t));
    tb.uvmode = DC_PRED;
    // Chroma candidates leave the selected luma palette map and CDFs unchanged.
    sink_t luma_map = {0, 0};
    pal_map(&luma_map, 0, lx, ly, ln, b->pn[0]);
    float mb_dc = E.lambda * mode_bits_cached(lx, ly, ln, &tb, luma_map.cost) / 256.0f, c_dc = J_dc + mb_dc;
    float c_cfl = 1e30f;
    if (ln <= 32 && J_cfl < 1e29f) { tb.uvmode = UV_CFL; tb.cfl_js = (uint8_t)cfl_js; tb.cfl_idx = (uint8_t)cfl_idx; c_cfl = J_cfl + E.lambda * mode_bits_cached(lx, ly, ln, &tb, luma_map.cost) / 256.0f; }
    // ---- directional chroma (V / H with angle delta, or the luma mode): lines whose chroma CfL cannot follow (blurred JPEG chroma).
    // Prediction SSE picks one candidate (for blocks whose DC chroma left a residual).
    bool chroma_from_luma = false;
#ifdef TINY_CPP_FEEDBACK
    // Existing luma direction and angle supply one cheap chroma candidate
    // when budget pressure has cut the usual directional search.
    chroma_from_luma = E.budget_floor && !E.settings->uvd && ln <= 16 && is_directional(b->ymode);
#endif
#ifdef TINY_THREE_PRICE
    // The options that leave the scan out are offered it. The class: how far the better one of plain V and H lies below the
    // predictors at hand in squared error, in half octaves.
    const float c_plain = c_dc < c_cfl ? c_dc : c_cfl;
    LeafOffer direction_offer(direction_trial, 7, c_plain - mb_dc, lx, ly, ln);
    bool direction_paid = priced && !E.settings->uvd && ln >= 8 && (dc.eob[0] || dc.eob[1]) && direction_offer.pays(lx, ly, ln);
    if (direction_paid) {
      int error[2] = {};
      for (int p = 1; p < 3; ++p) {
        edges_t edges; chroma_edges(p, edges);
        for (int i = 0; i < 2; ++i) { predict_e(&edges, n, i ? H_PRED : V_PRED, 0, pred); error[i] += prediction_sse(p, x, y, n, pred, h); }
        if (ucs_cfl < 0) ucs_dc += prediction_sse(p, x, y, n, pred_dc[p - 1], h);
      }
      using tuning::three_price::log2_16;
      const long plain = ucs_cfl >= 0 && ucs_cfl < ucs_dc ? ucs_cfl : ucs_dc;
      const int below = (log2_16(uint64_t(plain) + 1) - log2_16(uint64_t(error[0] < error[1] ? error[0] : error[1]) + 1) + 16) >> 3;
      const uint64_t start = direction_offer.start;
      direction_offer = LeafOffer(direction_trial, below, c_plain - mb_dc, lx, ly, ln);
      direction_offer.start = start;
      direction_paid = direction_offer.pays(lx, ly, ln);
    }
    chroma_from_luma |= direction_paid;
#endif
    if ((E.settings->uvd || chroma_from_luma) && ln >= 8 && ln <= 32 && (dc.eob[0] || dc.eob[1])) {
      edges_t edc[2];
      long bs = 0;
      for (int p = 1; p < 3; p++) bs += prediction_sse(p, x, y, n, pred_dc[p - 1] TINY_ROWS(h));
      long bs_dc = bs;
      // worth an RD evaluation only when a candidate cuts the DC prediction error to uvr of it, and the DC error is at least
      // g_uve per pixel (thresholds from logged candidates: see RESULTS.md)
      bs = bs_dc < (long)(E.settings->uve * 2 * n * h) ? 0 : (long)(bs_dc * E.settings->uvr);
#ifdef TINY_THREE_PRICE
      if (direction_paid) { bs = bs_dc; chroma_from_luma = false; }   // all of its directions
#endif
#ifdef TINY_DEV
      if (E.settings->uvlog) bs = bs_dc * 15 / 16;
#endif
#ifdef TINY_THREE_PRICE
      if (bs > 0) for (int p = 1; p < 3; p++) chroma_edges(p, edc[p - 1]);
#else
      if (bs > 0) for (int p = 1; p < 3; p++) get_edges(p, x, y, n, &edc[p - 1]);
#endif
      int bm = -1, ba = 0;
#ifdef TINY_CPP_FEEDBACK
      // Keep both chroma directions and the winning luma mode. A coarser
      // angle scan leaves more of the shared budget for other searches.
      const bool coarse_angles =
          (!E.block_work_limited && E.chroma_angle_share > 0 && dith(E.chroma_angle_share, lx, ly, lvl)) ||
          (reserves_candidates() && !candidate_affordable(tuning::operation_work(32.0 * n * h, 0, tuning::tile_work_mix)));
      const int angle_step = coarse_angles ? 3 : 1;
#endif
      for (int ci = chroma_from_luma ? 2 : 0; ci < 3; ci++) {
        int m = ci == 0 ? V_PRED : ci == 1 ? H_PRED : b->ymode;
        if (ci == 2 && !chroma_from_luma && (!is_directional(m) || m == V_PRED || m == H_PRED)) break;
        for (int a = ci < 2 ? -3 : b->ad; a <= (ci < 2 ? 3 : b->ad);
#ifdef TINY_CPP_FEEDBACK
             a += angle_step
#else
             a++
#endif
        ) {
          long s2 = 0;
          for (int p = 1; p < 3 && s2 < bs; p++) {
            predict_e(&edc[p - 1], n, m, a, pred);
            s2 += prediction_sse(p, x, y, n, pred TINY_ROWS(h));
          }
          if (s2 < bs) { bs = s2; bm = m; ba = a; }
        }
      }
      if (bm >= 0) {
        for (int p = 0; p < 2; p++) {
          predict_e(&edc[p], n, bm, ba, pred_dir[p]);
          dir.pred[p] = pred_dir[p];
        }
        g_ftx = uv_txtype(bm, h > n ? lg + 1 : lg);
#ifdef TINY_THREE_PRICE
        blk_t t = tb; t.uvmode = (uint8_t)bm; t.uad = (int8_t)ba;
        const float mode_cost = E.lambda * mode_bits_cached(lx, ly, ln, &t, luma_map.cost) / 256.0f;
        const float J = dir.code(x, y, n, nullptr, tall, (c_dc < c_cfl ? c_dc : c_cfl) - mode_cost);
        g_ftx = -1;
        c_dir = J + mode_cost;
#else
        const float J = dir.code(x, y, n, nullptr);
        g_ftx = -1;
        blk_t t = tb; t.uvmode = (uint8_t)bm; t.uad = (int8_t)ba;
        c_dir = J + E.lambda * mode_bits_cached(lx, ly, ln, &t, luma_map.cost) / 256.0f;
#endif
        dir_m = bm; dir_a = ba;
#ifdef TINY_DEV
        if (E.settings->uvlog) { float o = c_dc < c_cfl ? c_dc : c_cfl; fprintf(stderr, "UVD %d %ld %ld %d %d %g %g %d %d %d\n", n, bs_dc, bs, dc.eob[0], dc.eob[1], c_dir, o, g_photo, bm == b->ymode, ba); }
        if (E.settings->uvlog && (bs > bs_dc * E.settings->uvr || bs_dc < (long)(E.settings->uve * 2 * n * h))) c_dir = 1e30f;   // logged only: keep the shipped decision
#endif
      }
    }
#ifdef TINY_THREE_PRICE
    if (direction_paid) direction_offer.learn(c_plain - c_dir);
    if (priced) {
      const float best = c_dc < c_cfl ? c_dc < c_dir ? c_dc : c_dir : c_cfl < c_dir ? c_cfl : c_dir;
      const chroma_trial_t &from = best == c_dc ? dc : best == c_cfl ? cfl : dir;
      const ChromaChoice other = chroma_modes(x, y, n, tall, ln >= 8, tb, best - mb_dc, from, c_dc - best, dir, pred_dir);
      if (other.mode >= 0) { c_dir = other.cost + mb_dc; dir_m = other.mode; dir_a = other.angle; }
    }
#endif
    // ---- chroma palette candidates
    float c_pal = 1e30f; int best_pn1 = 0; pal_sample_t best_upc[16] = {0};
    uint8_t pal_pixels[2][2][64 * 64]; chroma_trial_t pal[2]; int kept = 0;   // the best palette so far, and the one being tried
#ifdef TINY_THREE_PRICE
    const float uv_before = (c_dc < c_cfl ? c_dc < c_dir ? c_dc : c_dir : c_cfl < c_dir ? c_cfl : c_dir);
    // The class: how much of the block its cells' four commonest colours cover, and whether luma took a palette.
    const uint64_t palette_start = tp_work;
    const bool uv_possible = n >= 8 && !E.grey && (c_dc < c_cfl ? c_dc : c_cfl) > E.lambda * E.settings->pmin;
    LeafOffer uv_offer = !uv_possible ? LeafOffer() : palette_offer_of(palette_trial, 1, tp_blocks.active ? tp_features->share(tuning::three_price::palette, sb_x(lx), sb_y(ly), ln) / 2 + 4 * (b->pn[0] != 0) : 0, uv_before - mb_dc, lx, ly, ln);
    const bool uv_paid = uv_possible && uv_offer.pays(lx, ly, ln);
    const auto height = [&](bool set) { palette_height = set && tall ? h : 0; };
    height(uv_paid);
    if (uv_paid)
#endif
    if (n >= 8 && !E.grey && (c_dc < c_cfl ? c_dc : c_cfl) - J_dc * 0 > E.lambda * E.settings->pmin && (!chroma_palette_needs_luma() || b->pn[0]) && pal_prep(1, x, y, n)) {
#ifdef TINY_THREE_PRICE
      LeafOffer search = palette_offer_of(palette_search_trial, 1, palette_search_class(n), uv_before - mb_dc, lx, ly, ln);
      const float limit = c_dc < c_cfl ? c_dc : c_cfl;
      float ranked;
      best_pn1 = search.pays(lx, ly, ln) ? best_palette(1, x, y, n, limit, best_upc, ranked) : -1;
      const bool searched = best_pn1 >= 0;
      LeafOffer code = palette_code_offer(1, best_pn1 > 0 ? ranked : limit, limit, uv_before - mb_dc, lx, ly, ln);
      const bool coded = best_pn1 > 0 && code.pays(lx, ly, ln);
      if (!coded) best_pn1 = 0;
      if (best_pn1) finish_palette(1, x, y, n, best_upc, best_pn1);
      height(false);
      if (best_pn1) {
        blk_t t = tb; t.uvmode = DC_PRED; t.cfl_js = t.cfl_idx = 0; t.pn[1] = (uint8_t)best_pn1; memcpy(t.pc + 8, best_upc, sizeof best_upc);
        const float mode_cost = E.lambda * mode_bits_cached(lx, ly, ln, &t, luma_map.cost) / 256.0f;
        if (mode_cost < c_dc && mode_cost < c_cfl && mode_cost < c_dir) {
          float J = 0;
          for (int p = 0; p < 2; p++) {
            uint8_t *pixels = pal_pixels[0][p];
            height(true);
            pal_pred(p + 1, x, y, n, &t, pixels);
            height(false);
            pal[0].pred[p] = pixels;
            if (ln == 64) J += (float)prediction_sse(p + 1, x, y, n, pixels TINY_ROWS(h));
          }
          if (ln < 64) J = pal[0].code(x, y, n, nullptr TINY_TALL);
          c_pal = J + mode_cost;
        }
      }
      if (coded) code.learn(uv_before - c_pal);
      if (searched) search.learn(uv_before - c_pal);
#else
      static const uint8_t ks[4] = {0, 3, 5, 8}; int seen = 0;
      for (int ki = 0; ki < 4; ki++) {
        pal_sample_t cols[16] = {0}; int m = pal_build(1, ks[ki], cols);
        if (!m || (seen >> m & 1)) continue;
        seen |= 1 << m;
        pal_map_fill(1, x, y, n, cols, m);
        if (E.settings->pg && E.lambda * pal_est > (c_dc < c_cfl ? c_dc : c_cfl) - mb_dc) continue;
        blk_t t = tb; t.uvmode = DC_PRED; t.cfl_js = t.cfl_idx = 0; t.pn[1] = (uint8_t)m; memcpy(t.pc + 8, cols, 16 * sizeof(pal_sample_t));
        const float mode_cost = E.lambda * mode_bits_cached(lx, ly, ln, &t, luma_map.cost) / 256.0f;
        if (E.lambda >= 0 &&
            (mode_cost >= c_pal || mode_cost >= c_dc || mode_cost >= c_cfl || mode_cost >= c_dir))
          continue;
        chroma_trial_t &trial = pal[!kept];
        float J = 0;
        for (int p = 0; p < 2; p++) {
          uint8_t *pixels = pal_pixels[!kept][p];
          pal_pred(p + 1, x, y, n, &t, pixels);
          trial.pred[p] = pixels;
          if (ln == 64) J += (float)prediction_sse(p + 1, x, y, n, pixels);
        }
        if (ln < 64) J = trial.code(x, y, n, nullptr);
        J += mode_cost;
        if (J < c_pal) {
          c_pal = J; best_pn1 = m; memcpy(best_upc, cols, 16 * sizeof(pal_sample_t)); kept = !kept;
          copy_palette_map(best_pm[1], n, &E.pm[1][y][x], FW, n);
        }
      }
#endif
    }
#ifdef TINY_THREE_PRICE
    height(false);
    if (uv_paid) uv_offer.learn(uv_before - c_pal);
    if (!E.lossless) tp_palette_work += tp_work - palette_start;
#endif
    if (best_pn1 && c_pal < c_dc && c_pal < c_cfl && c_pal < c_dir) {
      Jc = c_pal - mb_dc;   // only the incremental mode bits count
      won = &pal[kept];
      b->pn[1] = (uint8_t)best_pn1; memcpy(b->pc + 8, best_upc, 16 * sizeof(pal_sample_t));
#ifndef TINY_THREE_PRICE
      copy_palette_map(&E.pm[1][y][x], FW, best_pm[1], n, n);
#endif
    } else if (ln < 64 && c_dir < c_dc && c_dir < c_cfl) {
      uvmode = dir_m; Jc = c_dir - mb_dc;
      won = &dir;
    } else if (ln < 64 && c_cfl < c_dc) {
      uvmode = UV_CFL; Jc = c_cfl - mb_dc;
#ifdef TINY_THREE_PRICE
      if (priced && !ss_x) {   // slopes gain nothing at equal work where chroma is subsampled
        Jc -= cfl_slopes(x, y, n, pred_dc, alpha_sel, cfl, slope_pixels);
        cfl_signal(alpha_sel, cfl_js, cfl_idx);
      }
#endif
      won = &cfl;
    } else Jc = J_dc;
    if (merge && merge[0] + Jc + merge[1] >= merge[2]) {
      WK(itx_px, n * h * ((won->eob[0] != 0) + (won->eob[1] != 0)));
      return Jc;
    }
    for (int p = 1; p < 3; p++) {
#ifdef TINY_THREE_PRICE
      if (tall && ln < 64) {
        rect_reconstruct(p, *tall, won->pred[p - 1], won->lev[p - 1], won->eob[p - 1], won->tx[p - 1]);
        b->eob[p] = (int16_t)won->eob[p - 1];
        continue;
      }
#endif
      if (ln < 64) {
        recon_to(p, pred, lg, won->pred[p - 1], won->lev[p - 1], won->eob[p - 1], won->tx[p - 1]);
        put_pred(p, x, y, n, pred);
        memcpy(qcoef(p, lx & (ss_x ? ~7 : ~0), ly & (ss_y ? ~7 : ~0)), won->lev[p - 1], n * n * 2);
        b->eob[p] = (int16_t)won->eob[p - 1];
        continue;
      }
      b->eob[p] = 0;
      if (won != &dc) {
        put_pred(p, x, y, n, won->pred[p - 1]);
        if (h > n) put_pred(p, x, y + n, n, won->pred[p - 1] + n * n);
      } else for (int r = 0; r < h; r++) for (int c = 0; c < 2 >> ss_x; c++)
        memset(&E.rec[p][y + r][x + 32 * c], rec_dc[p - 1][r / 32 * 2 + c], 32);
    }
  }
  b->uvmode = (uint8_t)uvmode; b->cfl_js = (uint8_t)cfl_js; b->cfl_idx = (uint8_t)cfl_idx; b->uad = (int8_t)(is_directional(uvmode) ? dir_a : 0);
  return Jc;
}

#ifdef TINY_THREE_PRICE
// What four 4x4 transforms promise an 8x8 block: the share of the residual's energy in the quarter that has most of it.
static TINY_WASM_SIZE int small_split_class(int x, int y, const uint8_t *pred) {
  int sum = 1, peak = 0;
  WK(sad_px, 64);
  for (int i = 0; i < 4; ++i) {
    int e = 0;
    for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c) {
      const int at = (i / 2 * 4 + r) * 8 + i % 2 * 4 + c, d = E.src[0][y + at / 8][x + at % 8] - pred[at];
      e += d * d;
    }
    sum += e; if (e > peak) peak = e;
  }
  return (43 * peak / sum - 11) / 4;   // from a quarter to all of it, in steps of 3/32
}
#endif
static TINY_WASM_SIZE float eval_leaf(int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2;
  WK(leaf, 1);
#ifdef TINY_THREE_PRICE
  if (n <= 16)   // in real time larger ones cost nothing per pixel beyond what their kernels count
#endif
  WK(leaf_px, n * n);
  blk_t *b = &E.bl[bl_index(lvl, x, y)];
  uint8_t pred[64 * 64];
  float bestJ = 1e30f;
  int16_t *qy = qcoef(0, x, y);
  // ---- luma: shortlist modes by SAD, evaluate the best few with the full RD loop
  struct { int sad, mode, ad; } cand[13]; int nc = 0;
  int dir_ok[13]; for (int m = 0; m < 13; m++) dir_ok[m] = 1;
  const int dr = BLOCK_COUNT(dr, x, y, lvl);
  if (dr && n >= 8) {                               // keep only the directional modes closest to the dominant edge
    float gxx = 0, gyy = 0, gxy = 0;
#ifdef __wasm_simd128__
    const auto energy = gradient_sums<true>(x, y, n);
    if (energy.exact()) { gxx = energy.xx; gyy = energy.yy; gxy = energy.xy; }
    else   // Preserve the original accumulation order if a prefix can round.
#endif
    for (int r = 0; r < n - 1; r++) for (int c = 0; c < n - 1; c++) {
      float dx = (float)(E.src[0][y + r][x + c + 1] - E.src[0][y + r][x + c]), dy = (float)(E.src[0][y + r + 1][x + c] - E.src[0][y + r][x + c]);
      gxx += dx * dx; gyy += dy * dy; gxy += dx * dy;
    }
    float d = gxx - gyy, s = fsqrt(d * d + 4 * gxy * gxy), vx = d + s, vy = 2 * gxy;
    if (vx == 0 && vy == 0) vx = 1;
    float ex = -vy, ey = vx;                           // edge direction (perpendicular to the gradient)
    static const float dv[13][2] = {{0,0},{0,1},{1,0},{-1,1},{1,1},{.42f,1},{1,.42f},{1,-.42f},{-.42f,1},{0,0},{0,0},{0,0},{0,0}};
    // Lengths of the fixed direction vectors, rounded exactly as fsqrt.
    static const float lengths[] = {
      1.0f, 1.0f, 0x1.6a09e6p+0f, 0x1.6a09e6p+0f,
      0x1.15a9a4p+0f, 0x1.15a9a4p+0f, 0x1.15a9a4p+0f, 0x1.15a9a4p+0f,
    };
    float sc[13];
    for (int m = 1; m < 9; m++) {
      const float score = (ex * dv[m][0] + ey * dv[m][1]) / lengths[m - 1];
      sc[m] = score < 0 ? -score : score;
    }
    for (int m = 1; m < 9; m++) { int better = 0; for (int q = 1; q < 9; q++) if (sc[q] > sc[m]) better++; dir_ok[m] = better < dr; }
  }
  edges_t edy; get_edges(0, x, y, n, &edy);
  static uint8_t cpred[13][64 * 64], apred[64 * 64], bpred[64 * 64];   // scan predictions, reused by the RD picks
  PlainModeCost plain_mode_cost(x, y, n);
  const bool flat = constant_edges(&edy, n);
#ifdef TINY_THREE_PRICE
  const bool by_transform = tp_blocks.active && !flat && n < 64;
#endif
  if (flat) {
    // Every mode produces the corner value, including filtered directions.
    memset(pred, edy.above[0], n * n);
    const int sad = sad_pred(x, y, n, pred);
    for (int m = 0; m < 13; ++m) {
      if (!dir_ok[m]) continue;
      count_constant_prediction(&edy, n, m, 0);
      cand[nc].sad = sad; cand[nc].mode = m; cand[nc].ad = 0; ++nc;
    }
    WK(sad_px, (nc - 1) * n * n);
  } else for (int m = 0; m < 13; m++) {
    if (!dir_ok[m]) continue;
#ifdef __wasm_simd128__
    if (m == SMOOTH_PRED && n >= 8) {
      int scores[4] = {};
      score_smooth_paeth(&edy, x, y, n, cpred + m, scores);
#ifdef TINY_THREE_PRICE
      if (by_transform) for (int i = 0; i < 4; ++i) scores[i] = transformed_difference(0, x, y, n, n, cpred[m + i]);
#endif
      for (int i = 0; i < 4; ++i) { cand[nc].sad = scores[i]; cand[nc].mode = m + i; cand[nc].ad = 0; ++nc; }
      break;
    }
#endif
    predict_e(&edy, n, m, 0, cpred[m]);
#ifdef TINY_THREE_PRICE
    if (by_transform) cand[nc].sad = transformed_difference(0, x, y, n, n, cpred[m]); else
#endif
    cand[nc].sad = sad_pred(x, y, n, cpred[m]);
    cand[nc].mode = m; cand[nc].ad = 0; nc++;
  }
#ifdef TINY_THREE_PRICE
  // Ranked by prediction error and the rate of the mode itself, in units of absolute error: sqrt(lambda) per bit.
  int mode_rate[13] = {};
  if (tp_blocks.active) {
    static float of, root;   // lambda changes once per frame
    if (of != E.lambda) { of = E.lambda; root = fsqrt(of); }
    const float per_bit = root * (1.0f / 256);
    const int above = has_above(y) ? E.mi_ymode[(y >> 2) - 1][x >> 2] : DC_PRED, left = has_left(x) ? E.mi_ymode[y >> 2][(x >> 2) - 1] : DC_PRED;
    const cdf_t *cdf = E.mc.kf_y[intra_ctx[above]][intra_ctx[left]];
    for (int i = 0; i < nc; ++i) {
      const int m = cand[i].mode;
      mode_rate[m] = int((by_transform ? RANK_BITS * .5f : 1) * per_bit * (sym_cost(cdf, m) + (n >= 8 && is_directional(m) ? 512 : 0)));   // two bits for the angle
      cand[i].sad += mode_rate[m];
    }
  }
#endif
  int K = E.settings->k;
#ifdef TINY_CPP_FEEDBACK
  const bool cheap_partition = E.child_transform_search == ChildTransformSearch::CheapPartition;
  if (cheap_partition) K = 1;
#endif
  if (E.settings->linear_work != 0 || E.settings->k_fraction != 0) {
    const tuning::BlockKey block = {(uint32_t)frame_x(x), (uint32_t)frame_y(y), (uint32_t)lvl};
    const double trials = K + (double)E.settings->k_fraction +
                          E.settings->linear_work / tuning::luma_trial_cost;
    K = tuning::round_trials(trials, block);
  }
  blk_t bestb = *b; float bestY = 1e30f; uint8_t rec_y[64 * 64]; int16_t q_y[32 * 32]; int eob_y = 0, ytx = 0;
#ifdef TINY_CPP_FEEDBACK
#ifdef TINY_THREE_PRICE
  const bool allow_extra = tp_blocks.active && n >= 8 && n < 64;   // modes beyond the usual ones, each at its price
#else
  const bool allow_extra = n < 64 && !E.block_work_limited && E.luma_quota.available();
#endif
  for (int pick = 0; (pick < K + 3 || allow_extra) && pick < nc; pick++) {
    bool extra = false;
    // The cap applies past the block's own trials (K SAD-ranked and the first forced mode): a larger K
    // extends the search, it never displaces a trial the block would otherwise run.
    if (pick >= K + 1 && reserves_candidates() && E.budget_floor) {
      const double area = n * n;
      const double work = tuning::operation_work(12 * area + E.transform_setup_cost,
                                                 area, tuning::tile_work_mix);
      if (!candidate_affordable(work)) break;
    }
#else
  for (int pick = 0; pick < K + 3 && pick < nc; pick++) {
#endif
    int bi = pick;
    if (pick < K) { for (int i = pick + 1; i < nc; i++) if (cand[i].sad < cand[bi].sad) bi = i; }
    else {                                                     // extra candidates: forced modes the SAD ranking left out
      bi = -1;
#ifdef TINY_CPP_FEEDBACK
      if (cheap_partition) break;
      if (pick < K + 3)
#endif
      for (int i = pick; i < nc; i++) if (n >= E.settings->xn && (FORCED_MODES >> cand[i].mode & 1)) { bi = i; break; }
#ifdef TINY_CPP_FEEDBACK
      // Keep the normal shortlist and forced trials. Spend on one mode
      // that would otherwise go untested, using the best ranked SAD as reference.
      if (bi < 0 && allow_extra && K > 0) {
        int next = pick;
        for (int i = pick + 1; i < nc; ++i) if (cand[i].sad < cand[next].sad) next = i;
#ifdef TINY_THREE_PRICE
        extra = true;
#else
        extra = E.luma_quota.offer(n * n, cand[0].sad, cand[next].sad, E.dcq);
#endif
        if (extra) bi = next;
      }
#endif
      if (bi < 0) break;
    }
    if (bi != pick) { typeof(cand[0]) t = cand[bi]; cand[bi] = cand[pick]; cand[pick] = t; }
    int m = cand[pick].mode, ad = 0;
    const uint8_t *selected_prediction = flat ? pred : cpred[m];
#ifdef TINY_THREE_PRICE
    // A further mode: the class is how far its SAD lies above the best, in quarter octaves.
    LeafOffer offer(extra ? further_mode_trial : mode_trial, pick ? (tuning::three_price::log2_16(cand[pick].sad + 1) - tuning::three_price::log2_16(cand[0].sad + 1)) >> 2 : 0, pick ? bestY : 0, x, y, n);
    if (pick && !offer.pays(x, y, n)) { if (extra) break; continue; }   // the ones behind it promise less
    const float before = bestY;
#endif
    if (n >= 8 && is_directional(m)
#ifdef TINY_CPP_FEEDBACK
        && !cheap_policy()
#endif
    ) {
      if (flat) {
        for (int a = -3; a <= 3; ++a) if (a) count_constant_prediction(&edy, n, m, a);
        WK(sad_px, 6 * n * n);
      }
      int bs = cand[pick].sad;
#ifdef TINY_THREE_PRICE
      bs -= mode_rate[m];
#endif
      if (!flat) {
        // Keep the winning prediction in its buffer while the other
        // buffer receives the next angle.
        uint8_t *scratch = apred;
        for (int a = -3; a <= 3; ++a) if (a) {
          predict_e(&edy, n, m, a, scratch);
#ifdef TINY_THREE_PRICE
          const int sad = by_transform ? transformed_difference(0, x, y, n, n, scratch) : sad_pred(x, y, n, scratch);
#else
          const int sad = sad_pred(x, y, n, scratch);
#endif
          if (sad < bs) {
            bs = sad;
            ad = a;
            selected_prediction = scratch;
            scratch = scratch == apred ? pred : apred;
          }
        }
      }
    }
    float J;
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    if (n == 64) {                                  // 64x64 blocks are prediction only
      J = (float)prediction_sse(0, x, y, n, selected_prediction);
    } else {
#ifdef TINY_THREE_PRICE
      finish_rival = bestY - E.lambda * plain_mode_cost.price(m, ad) * (1.0f / 256);
#endif
      g_norec = 1; J = code_plane(0, x, y, n, selected_prediction, lev, &eob, &tx, m, E.settings->ts ? 0 : 1, 0); g_norec = 0;
    }
    const int mb = plain_mode_cost.price(m, ad);
    J += E.lambda * mb * (1.0f / 256);
    if (J < bestY) {
      bestY = J; bestb.ymode = m; bestb.ad = ad; eob_y = eob; ytx = tx; memcpy(bpred, selected_prediction, (size_t)n * n);
      if (n < 64) memcpy(q_y, lev, n * n * 2);
    }
#ifdef TINY_THREE_PRICE
    if (pick) offer.learn(before - J);
#endif
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_THREE_PRICE)
    if (extra) break;
#endif
  }
  if (E.settings->ts && n < 64 && ilog2(n) <= E.settings->ilg && bestY < 1e29f) {      // second stage: identity transform for the winning mode
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
#ifdef TINY_THREE_PRICE
    luma_offer = bestY;
    finish_rival = bestY - E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
#endif
    g_norec = 1; float J = code_plane(0, x, y, n, bpred, lev, &eob, &tx, bestb.ymode, 2, 0); g_norec = 0;
    J += E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
    if (J < bestY) {
      bestY = J; eob_y = eob; ytx = tx;
      memcpy(q_y, lev, n * n * 2);
    }
  }
#ifdef TINY_THREE_PRICE
  // The winner's transform type. An intra residual grows away from the edge it was predicted from, which an
  // ADST along that axis follows and a DCT does not. The mode search tries the DCT (or the mode's own type);
  // here the residual's energy in the halves near and far from the edges picks one alternative.
  if (tp_blocks.active && (n == 8 || n == 16) && bestY < 1e29f && eob_y) {
    PricedTrial &trial = tp_type_trial[n == 16];
    const float offered = bestY / (8 * E.lambda);
    if (trial.pays(offered / 2, x, y, lvl)) {
      const uint64_t start = tp_work;
      const float before = bestY;
      const int h2 = n >> 1; int e[2][2] = {{0, 0}, {0, 0}};
      WK(sad_px, n * n);
      for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
        const int d = E.src[0][y + r][x + c] - bpred[r * n + c];
        e[r >= h2][c >= h2] += d * d;
      }
      const int top = e[0][0] + e[0][1], bottom = e[1][0] + e[1][1], left = e[0][0] + e[1][0], right = e[0][1] + e[1][1];
      const bool v = bottom > top, hz = right > left;
      const int type = v && hz ? TX_ADST_ADST : v ? TX_ADST_DCT : hz ? TX_DCT_ADST : TX_DCT;
      if (type != ytx) {
        int16_t lev[32 * 32]; int eob = 0, tx = 0;
        finish_rival = bestY - E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
        g_ftx = type; g_norec = 1; float J = code_plane(0, x, y, n, bpred, lev, &eob, &tx, bestb.ymode, 0, 0); g_norec = 0; g_ftx = -1;
        J += E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
        if (J < bestY) { bestY = J; eob_y = eob; ytx = tx; memcpy(q_y, lev, n * n * 2); }
        trial.learn(offered, (before - bestY) / (8 * E.lambda), start);
      }
    }
  }
  if (tp_blocks.active && n <= 8 && bestY < 1e29f && eob_y) {
    int16_t lev[64]; int eob = 0, tx = 0;
    const uint64_t start = tp_work;
    luma_offer = bestY; line_class = -1;
    g_ftx = TX_LINE; g_norec = 1; finish_rival = bestY - E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
    const float J = code_plane(0, x, y, n, bpred, lev, &eob, &tx, bestb.ymode, 0, 0) +
                    E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
    g_norec = 0; g_ftx = -1;
    if (line_class >= 0) { LeafOffer offer(line_trial, line_class, bestY, x, y, 2 * n); offer.start = start; offer.learn(bestY - J); }
    if (J < bestY) { bestY = J; eob_y = eob; ytx = tx; memcpy(q_y, lev, n * n * 2); }
  }
#endif
  // ---- 8x8 luma as four 4x4 transform blocks (tx_depth 1): each predicted from the reconstruction of the previous ones
  int best_txsp = 0, eob4_b[4] = {0}, tt4_b[4] = {0};
  const int sub = n >> 1;
#ifdef TINY_CPP_FEEDBACK
  // A long unsplit coefficient scan can justify trying the same luma mode
  // with smaller transforms even when feedback cut the ordinary split search.
  const bool split_probe = !E.block_work_limited && g_txsel && n == 8 && E.split_probe_share > 0 &&
      E.speed_choices && E.child_transform_search == ChildTransformSearch::Normal &&
      !transform_split_enabled(E.settings->txs, g_photo) &&
      eob_y >= 12 && dith(E.split_probe_share, x, y, lvl) &&
      // Four small transforms and their coefficient decisions must fit.
      candidate_affordable(1500);
#endif
#ifdef TINY_THREE_PRICE
  const bool split16 = n == 16 && tp_blocks.active && bestY < 1e29f && tp_split_trial.pays(bestY / (16 * E.lambda), x, y, lvl, true);
  const float unsplit = bestY; const uint64_t split_start = tp_work;
  // The options that leave the split of an 8x8 block out are offered it.
  const bool offered_split = n == 8 && tp_blocks.active && g_txsel && bestY < 1e29f && eob_y && !cheap_partition &&
      !split_probe && E.child_transform_search == ChildTransformSearch::Normal && !transform_split_enabled(E.settings->txs, g_photo);
  LeafOffer small_offer(small_split_trial, offered_split ? small_split_class(x, y, bpred) : 0, bestY, x, y, n);
  const bool split8 = offered_split && small_offer.pays(x, y, n), split_same_mode = split16 || split8;
  const bool more_split_modes = split8 && E.settings->txs && small_offer.extends(TP_MORE_MODES, x, y, n);
#else
  constexpr bool split16 = false, split_same_mode = false, more_split_modes = false;
#endif
  if (g_txsel && (n == 8 || split16) && bestY < 1e29f
#ifdef TINY_CPP_FEEDBACK
      && !cheap_partition
#endif
      && (split_same_mode || !E.speed_choices || transform_split_enabled(E.settings->txs, g_photo)
#ifdef TINY_CPP_FEEDBACK
          || split_probe || E.child_transform_search != ChildTransformSearch::Normal
#endif
      )
  ) {
    g_eox = x; g_eoy = y;
    int ext_a = has_above(y) && !E.mi_skip[(y >> 2) - 1][x >> 2], ext_l = has_left(x) && !E.mi_skip[y >> 2][(x >> 2) - 1];   // neighbour coefficient context (approximation)
    // candidates: the winning 8x8 mode, then the best g_txk - 1 others of an open-loop ranking (the 4x4 predictions use the
    // source as the not yet reconstructed neighbours), directional ones with their best angle delta
    int sm[16], sa[16], ns = 1;
    sm[0] = bestb.ymode; sa[0] = bestb.ad;
    const int txk =
#ifdef TINY_CPP_FEEDBACK
        ((split_same_mode && !more_split_modes) || split_probe || E.child_transform_search == ChildTransformSearch::BestMode) ? 1 :
#endif
        BLOCK_COUNT(txk, x, y, lvl);
    if (txk > 1
#ifdef TINY_CPP_FEEDBACK
        && (!reserves_candidates() || candidate_affordable(2200))
#endif
    ) {
      for (int r = 0; r < 8; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], 8);
      edges_t e4[4];
      for (int i = 0; i < 4; i++) get_edges(0, x + (i & 1) * 4, y + (i >> 1) * 4, 4, &e4[i]);
      const SplitModeSad mode_sad(e4, x, y);
      int os[13], om[13];
#ifdef TINY_THREE_PRICE
      const auto rate = [&](int m) { return tp_blocks.active ? int(rank_rate(E.lambda * plain_mode_cost.price(m, 0, 1) / 256.0f)) : 0; };
#else
      const auto rate = [](int) { return 0; };
#endif
      for (int m = 0; m < 13; m++) { os[m] = mode_sad.score(m, 0) + rate(m); om[m] = m; }
      for (int k2 = 0; k2 < 13 && ns < txk; k2++) {
        int bi = k2; for (int i = k2 + 1; i < 13; i++) if (os[i] < os[bi]) bi = i;
        int t = os[bi]; os[bi] = os[k2]; os[k2] = t; t = om[bi]; om[bi] = om[k2]; om[k2] = t;
        int m = om[k2], ad = 0;
        if (E.settings->txa && is_directional(m)) { int bs = os[k2] - rate(m); for (int a = -3; a <= 3; a++) if (a) { int s = mode_sad.score(m, a); if (s < bs) { bs = s; ad = a; } } }
        if (m == sm[0] && ad == sa[0]) continue;
        sm[ns] = m; sa[ns++] = ad;
      }
    }
#ifdef TINY_THREE_PRICE
    small_offer.start = tp_work;   // it learns from its first mode alone
    float split_cost = 1e30f, before_types = 0; int split_pick = 0;
    ChildOffer child_offer;
    for (int ci = 0; ci <= ns; ci++) {   // the last round: every type, for the split that came closest
      if (ci == 1 && split8) small_offer.learn(unsplit - bestY);
      if (ci == ns) {
        if (split16) tp_split_trial.learn(unsplit / (8 * E.lambda), (unsplit - bestY) / (8 * E.lambda), split_start);
        if (n != 8 || !tp_blocks.active || E.aux || split_cost >= 1e30f || bestY <= 0) break;
        child_offer.set(split_cost > bestY ? split_cost : bestY, bestY);
        if (!child_offer.pays(x, y)) break;
        before_types = bestY; sm[ns] = sm[split_pick]; sa[ns] = sa[split_pick];
      }
#else
    for (int ci = 0; ci < ns; ci++) {
#endif
#ifdef TINY_CPP_FEEDBACK
      if (ci && reserves_candidates() && !candidate_affordable(2200)) break;
#endif
      int m = sm[ci], ad = sa[ci];
      const float mode_cost = E.lambda * plain_mode_cost.price(m, ad, 1) * (1.0f / 256);
#ifdef TINY_THREE_PRICE
      const int child_types = ci == ns ? 3 : split16 ? 0 : 1;
#else
      const int child_types = split16 ? 0 : 1;
#endif
      float J = 0; int16_t lv4[256]; int e4[4], t4[4], cul[4];
      int i = 0;
      for (; i < 4; i++) {
        // The remaining transforms cannot reduce a candidate's cost.
        if (E.lambda >= 0 && J + mode_cost >= bestY) break;
        int sx = x + (i & 1) * sub, sy = y + (i >> 1) * sub;
        uint8_t p4[64]; predict(0, sx, sy, sub, m, ad, p4);
        int top = i & 2 ? cul[i - 2] : ext_a, left = i & 1 ? cul[i - 1] : ext_l;
#ifdef TINY_THREE_PRICE
        finish_rival = bestY - J - mode_cost;
#endif
        J += code_plane(0, sx, sy, sub, p4, lv4 + sub * sub * i, &e4[i], &t4[i], m, child_types, txb_skip_ctx4[top][left]);   // writes E.rec (needed by the next 4x4)
        // The last transform has no following neighbour in this split.
        if (i < 3) {
          const int16_t *levels = lv4 + sub * sub * i;
          const uint16_t *scan = scan_tab[lvl - 1];
          int sum = 0;
          for (int j = 0; j < e4[i] && sum < 4; ++j) sum += abs(levels[line_type(t4[i]) ? line_position(j, lvl + 1, t4[i]) : scan[j]]);
          cul[i] = sum > 4 ? 4 : sum;
        }
      }
#ifdef TINY_THREE_PRICE
      if (i && ci < ns && J * 4 / i + mode_cost < split_cost) { split_cost = J * 4 / i + mode_cost; split_pick = ci; }
#endif
      if (i != 4) continue;
      J += mode_cost;
      if (J < bestY) {
        bestY = J; bestb.ymode = m; bestb.ad = ad; best_txsp = 1;
        eob_y = e4[0] | e4[1] | e4[2] | e4[3]; ytx = TX_DCT;
        for (int i = 0; i < 4; i++) { eob4_b[i] = e4[i]; tt4_b[i] = t4[i]; }
        memcpy(q_y, lv4, n * n * 2);
        for (int r = 0; r < n; r++) memcpy(&rec_y[r * n], &E.rec[0][y + r][x], n);
      }
    }
    g_eox = -1;
#ifdef TINY_THREE_PRICE
    if (before_types > 0) child_offer.learn(before_types - bestY);
#endif
  }
  // ---- luma palette candidates (DC_PRED only)
  int best_pn0 = 0; pal_sample_t best_pc[24] = {0};
#ifdef TINY_THREE_PRICE
  // The class: how much of the block its cells' four commonest colours cover, in eighths.
  const uint64_t palette_start = tp_work;
  const bool palette_possible = n >= 8 && bestY > E.lambda * E.settings->pmin;
  LeafOffer palette_offer = !palette_possible ? LeafOffer() : palette_offer_of(palette_trial, 0, tp_blocks.active ? tp_features->share(tuning::three_price::palette, sb_x(x), sb_y(y), n) : 0, bestY, x, y, n);
  const float palette_before = bestY;
  const bool palette_paid = palette_possible && palette_offer.pays(x, y, n);
  if (palette_paid)
#endif
  if (n >= 8 && bestY > E.lambda * E.settings->pmin && pal_prep(0, x, y, n) && pnu <= E.settings->pnmax) {
#ifdef TINY_THREE_PRICE
    LeafOffer search = palette_offer_of(palette_search_trial, 0, palette_search_class(n), bestY, x, y, n), code = search;
    bool coded = false, searched = false;
#endif
    static const uint8_t ksA[] = {0, 2, 3, 4, 6, 8}, ksB[] = {0, 3, 5, 8},
                     ksC[] = {0, 4, 8}, ksD[] = {0, 5};
    int palette_cap = E.settings->pa, kvm = E.settings->kv;
#ifndef TINY_THREE_PRICE
    if (cheap_policy() && dith(E.palette_search_share, x, y, lvl)) {
      kvm = E.budget_floor->kv;
      if (pnu > 16 && top_palette_count(pcnt, pnu) * 5 >= 2 * n * n)
        palette_cap = E.budget_floor->pa;
    }
#endif
    if (!kvm) {
      int level = dith(E.settings->pld, x, y, lvl);
#ifndef TINY_THREE_PRICE
      if (g_lowcol && level < 1) level = 1;
#endif
      kvm = level >= 2 ? 3 : level == 1 ? 2 : 0;
    }
    const uint8_t *ks = kvm == 1 ? ksA : kvm == 2 ? ksC : kvm == 3 ? ksD : ksB;
    int seen = 0;
    int nks = kvm == 1 ? 6 : kvm == 2 ? 3 : kvm == 3 ? 2 : 4, only = -1;
    int sw_m = 0; float sw_est = 0; pal_sample_t sw_cols[8];   // the screen winner, reused below
    static uint8_t sw_map[32 * 32];
#ifdef TINY_THREE_PRICE
    // Blocks with more colours than the cap keep the loop below, where nothing is left to try.
    if (pnu > 1 && (pnu <= 8 || pnu <= palette_cap)) {
      searched = search.pays(x, y, n);
      float ranked;
      sw_m = searched ? best_palette(0, x, y, n, bestY, sw_cols, ranked) : 0;
      if (sw_m) {
        code = palette_code_offer(0, ranked, bestY, bestY, x, y, n);
        coded = code.pays(x, y, n);
        if (coded) finish_palette(0, x, y, n, sw_cols, sw_m); else sw_m = 0;
      }
      only = 0; nks = sw_m > 0;
    } else
#endif
    if (n < 64 && dith(E.settings->pscr, x, y, lvl)) {   // screen (on a g_pscr fraction of blocks): prediction SSE + estimated map / colour bits, only the winner is coded
      float bs = 1e30f; int sn = 0;
      for (int ki = 0; ki < nks; ki++) {
        if (ks[ki] && pnu_cur > palette_cap) break;
        pal_sample_t cols[24] = {0}; int m = pal_build(0, ks[ki], cols);
        if (!m || (sn >> m & 1)) continue;
        sn |= 1 << m;
        pal_map_fill(0, x, y, n, cols, m);
        blk_t t = {0}; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8 * sizeof(pal_sample_t)); pal_pred(0, x, y, n, &t, pred);
        float sc = (float)prediction_sse(0, x, y, n, pred) + E.lambda * (3 * pal_est + 8 * m);
        if (sc < bs) {
          bs = sc;
          only = ki;
          sw_m = m;
          sw_est = pal_est;
          memcpy(sw_cols, cols, 8 * sizeof(pal_sample_t));
          copy_palette_map(sw_map, n, &E.pm[0][y][x], FW, n);
        }
      }
    }
    for (int ki = 0; ki < nks; ki++) {
      if (ks[ki] && pnu_cur > palette_cap) break;
      if (only >= 0 && ki != only) continue;
      pal_sample_t cols[24] = {0}; int m;
      if (only >= 0) {
        m = sw_m;
        memcpy(cols, sw_cols, 8 * sizeof(pal_sample_t));
        pal_est = sw_est;
#ifndef TINY_THREE_PRICE   // there the search leaves its map in place
        copy_palette_map(&E.pm[0][y][x], FW, sw_map, n, n);
#endif
      }
      else {
        m = pal_build(0, ks[ki], cols);
        if (!m || (seen >> m & 1)) continue;
        seen |= 1 << m;
        pal_map_fill(0, x, y, n, cols, m);
      }
      if (E.settings->pg && E.lambda * pal_est > bestY) continue;
      blk_t t = {0}; t.ymode = DC_PRED; t.uvmode = DC_PRED; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8 * sizeof(pal_sample_t));
      t.skip = n == 64;
      const float mode_cost = E.lambda * mode_bits(x, y, n, &t) * (1.0f / 256);
      // With nonnegative rates, signaling alone is a lower bound on the
      // total cost. A candidate that cannot win needs no transform trial.
      if (E.lambda >= 0 && mode_cost >= bestY) continue;
      pal_pred(0, x, y, n, &t, pred);
      float J; int16_t lev[32 * 32]; int eob = 0, tx = 0;
      if (n == 64) { J = (float)prediction_sse(0, x, y, n, pred); }
      else { g_nowr = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, DC_PRED, 1, 0); g_nowr = 0; }
      J += mode_cost;
      if (J < bestY) {
        bestY = J; bestb.ymode = DC_PRED; bestb.ad = 0; eob_y = eob; ytx = tx; best_pn0 = m; memcpy(best_pc, cols, 8 * sizeof(pal_sample_t)); best_txsp = 0;
        memcpy(bpred, pred, n * n);
        copy_palette_map(best_pm[0], n, &E.pm[0][y][x], FW, n);
        if (n < 64) memcpy(q_y, lev, n * n * 2);
      }
    }
    if (best_pn0) copy_palette_map(&E.pm[0][y][x], FW, best_pm[0], n, n);
#ifdef TINY_THREE_PRICE
    if (coded) code.learn(palette_before - bestY);
    if (searched) search.learn(palette_before - bestY);
#endif
  }
#ifdef TINY_THREE_PRICE
  if (!E.lossless) tp_palette_work += tp_work - palette_start;
  if (palette_paid) palette_offer.learn(palette_before - bestY);
#endif
  // An unsplit candidate does not feed another prediction until it wins.
  if (n == 64) put_pred(0, x, y, n, bpred);
  else if (best_txsp) put_pred(0, x, y, n, rec_y);
  else {
    put_pred(0, x, y, n, bpred);
    if (eob_y) dequant_recon(q_y, eob_y, lg, ytx, E.dcq, E.acq, &E.rec[0][y][x], FW);
  }
  if (n < 64) memcpy(qy, q_y, n * n * 2);
  b->pn[0] = (uint8_t)best_pn0; b->pn[1] = 0; memcpy(b->pc, best_pc, 8 * sizeof(pal_sample_t));
  b->ymode = bestb.ymode; b->ad = bestb.ad; b->eob[0] = (int16_t)eob_y; b->txtype = (uint8_t)ytx;
  b->txsp = (uint8_t)best_txsp; for (int i = 0; i < 4; i++) { b->eob4[i] = (int16_t)eob4_b[i]; b->tt4[i] = (uint8_t)tt4_b[i]; }
#ifdef TINY_THREE_PRICE
  // The 16x16 merge reads this cost only for palette-free 8x8 luma leaves.
  if (n == 8 && tp_blocks.active && g_txsel && !E.mono && !b->pn[0]) {
    b->luma_cost = bestY - E.lambda * plain_mode_cost.price(b->ymode, b->ad, b->txsp) * (1.0f / 256);
  }
#endif
  const float Jc = eval_chroma(x, y, lvl, b);
  b->skip = (b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0);
  if (n == 64) b->skip = 1;
  bestJ = bestY + Jc;
  // The partition stop tests only need a maximum for coefficient-free
  // blocks or when the optional max-error stop limit is enabled.
  if (lvl != E.settings->ml &&
      (E.settings->spm > 0 || (E.settings->et > 0 && b->skip && !b->pn[0] && !b->pn[1]))) {
    int max_error = 0;
    for (int p = 0; p < 3; ++p) for (int r = 0; r < n >> shift_y(p); ++r) for (int c = 0; c < n >> shift_x(p); ++c) {
      const int error = abs(E.src[p][plane_y(p, y) + r][plane_x(p, x) + c] - E.rec[p][plane_y(p, y) + r][plane_x(p, x) + c]);
      if (error > max_error) max_error = error;
    }
    E.last_sse = (float)max_error;
  }
  set_mi(x, y, n, b->skip, b->ymode, block_tx_record(*b, n));
  return bestJ;
}
// ================================================================ lossless (alpha) coding
// libaom's 4x4 Walsh-Hadamard pair (av1_fwht4x4_c / av1_highbd_iwht4x4_16_add_c); levels = coefficient / 4.
#ifdef __wasm_simd128__
// Each pass grows the magnitude by at most 5x. The 10-bit bound of
// 25 * 1023 fits in signed 16-bit lanes.
static inline void wht_butterfly(v128_t *a, v128_t *b, v128_t *c, v128_t *d) {
  const v128_t sum = wasm_i16x8_add(*a, *b), diff = wasm_i16x8_sub(*d, *c);
  const v128_t e = wasm_i16x8_shr(wasm_i16x8_sub(sum, diff), 1);
  const v128_t out_b = wasm_i16x8_sub(e, *b), out_c = wasm_i16x8_sub(e, *c);
  *a = wasm_i16x8_sub(sum, out_c);
  *b = out_c;
  *c = wasm_i16x8_add(diff, out_b);
  *d = out_b;
}

static inline void fwht4_vectors(v128_t a, v128_t b, v128_t c, v128_t d, int16_t *lev) {
  wht_butterfly(&a, &b, &c, &d);

  const v128_t ab = wasm_i16x8_shuffle(a, b, 0, 8, 1, 9, 2, 10, 3, 11);
  const v128_t cd = wasm_i16x8_shuffle(c, d, 0, 8, 1, 9, 2, 10, 3, 11);
  a = wasm_i16x8_shuffle(ab, cd, 0, 1, 8, 9, 0, 1, 8, 9);
  b = wasm_i16x8_shuffle(ab, cd, 2, 3, 10, 11, 2, 3, 10, 11);
  c = wasm_i16x8_shuffle(ab, cd, 4, 5, 12, 13, 4, 5, 12, 13);
  d = wasm_i16x8_shuffle(ab, cd, 6, 7, 14, 15, 6, 7, 14, 15);
  wht_butterfly(&a, &b, &c, &d);
  wasm_v128_store(lev, wasm_i64x2_shuffle(a, b, 0, 2));
  wasm_v128_store(lev + 8, wasm_i64x2_shuffle(c, d, 0, 2));
}
#else

static void fwht4(const int *res, int16_t *lev) {            // res: 4x4 raster (stride 4), lev: libaom layout
  int out[16];
  for (int i = 0; i < 4; i++) {
    int a = res[0 * 4 + i], b = res[1 * 4 + i], c = res[2 * 4 + i], d = res[3 * 4 + i], e;
    a += b; d = d - c; e = (a - d) >> 1; b = e - b; c = e - c; a -= c; d += b;
    out[i * 4 + 0] = a; out[i * 4 + 1] = c; out[i * 4 + 2] = d; out[i * 4 + 3] = b;
  }
  for (int i = 0; i < 4; i++) {
    int a = out[4 * 0 + i], b = out[4 * 1 + i], c = out[4 * 2 + i], d = out[4 * 3 + i], e;
    a += b; d -= c; e = (a - d) >> 1; b = e - b; c = e - c; a -= c; d += b;
    lev[4 * 0 + i] = (int16_t)a; lev[4 * 1 + i] = (int16_t)c; lev[4 * 2 + i] = (int16_t)d; lev[4 * 3 + i] = (int16_t)b;
  }
}
#endif

#ifdef __wasm_simd128__
template<typename Sample>
static inline v128_t load_lossless_row4(const Sample *row) {
  return sizeof(Sample) == 1 ? wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(row))
                             : wasm_v128_load64_zero(row);
}
#endif

template<typename Sample>
static inline void residual_wht4(const Sample (*src)[FW], int x, const Sample *pred, int16_t *levels) {
  TP_WK(ll_test, 1);
#ifdef __wasm_simd128__
  v128_t delta[4];
  for (int r = 0; r < 4; r++) {
    const v128_t samples = load_lossless_row4(src[r] + x);
    const v128_t prediction = load_lossless_row4(pred + r * 4);
    delta[r] = wasm_i16x8_sub(samples, prediction);
  }
  fwht4_vectors(delta[0], delta[1], delta[2], delta[3], levels);
#else
  int delta[16];
  for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++)
    delta[r * 4 + c] = src[r][x + c] - pred[r * 4 + c];
  fwht4(delta, levels);
#endif
}

// Build a lossless palette residual directly from four rows of map indices.
template<typename Sample>
static TINY_TP_APART inline int palette_wht4(const Sample (*source)[FW], int uv, int x, int y,
                               const pal_sample_t *colors, int16_t *levels) {
  TP_WK(ll_test, 1);
#ifdef __wasm_simd128__
  const v128_t table = sizeof(pal_sample_t) == 1 ? wasm_v128_load64_zero(colors) : wasm_v128_load(colors);
  v128_t delta[4];
  v128_t nonzero = wasm_i32x4_splat(0);
  for (int r = 0; r < 4; r++) {
    const v128_t index = wasm_v128_load32_zero(&E.pm[uv][y + r][x]);
    v128_t prediction;
    if (sizeof(pal_sample_t) == 1) {
      prediction = wasm_u16x8_extend_low_u8x16(wasm_i8x16_swizzle(table, index));
    } else {
      // Expand each index i to byte offsets 2*i and 2*i+1 for the 16-bit lookup.
      const v128_t pairs = wasm_u16x8_extend_low_u8x16(index);
      const v128_t bytes = wasm_v128_or(wasm_i16x8_mul(pairs, wasm_i16x8_splat(0x0202)),
                                        wasm_i16x8_splat(0x0100));
      prediction = wasm_i8x16_swizzle(table, bytes);
    }
    const v128_t samples = load_lossless_row4(&source[y + r][x]);
    delta[r] = wasm_i16x8_sub(samples, prediction);
    nonzero = wasm_v128_or(nonzero, delta[r]);
  }
  if (!wasm_i64x2_extract_lane(nonzero, 0)) {
    memset(levels, 0, 16 * sizeof(*levels));
    return 0;
  }
  fwht4_vectors(delta[0], delta[1], delta[2], delta[3], levels);
#else
  int delta[16], nonzero = 0;
  for (int r = 0; r < 4; r++) {
    const Sample *row = &source[y + r][x];
    const uint8_t *index = &E.pm[uv][y + r][x];
    for (int c = 0; c < 4; c++) {
      delta[r * 4 + c] = row[c] - colors[index[c]];
      nonzero |= delta[r * 4 + c];
    }
  }
  if (!nonzero) {
    memset(levels, 0, 16 * sizeof(*levels));
    return 0;
  }
  fwht4(delta, levels);
#endif
  return 1;
}

// The byte narrowing preserves zero versus nonzero. A mask of the
// reordered lanes then identifies the last nonzero scan position.
static inline int wht_eob(const int16_t *levels) {
#ifdef __wasm_simd128__
  const v128_t packed = wasm_i8x16_narrow_i16x8(wasm_v128_load(levels), wasm_v128_load(levels + 8));
  const v128_t ordered = wasm_i8x16_swizzle(packed, wasm_v128_load(scan4_bytes));
  const unsigned mask = wasm_i8x16_bitmask(wasm_i8x16_ne(ordered, wasm_i8x16_splat(0)));
  return mask ? 32 - __builtin_clz(mask) : 0;
#else
  for (int c = 15; c >= 0; c--) if (levels[scan_tab[0][c]]) return c + 1;
  return 0;
#endif
}

// Each nonzero magnitude contributes 2 + floor(log2(magnitude)) before scaling.
static inline int wht_trial_estimate(const int16_t *levels) {
#ifdef __wasm_simd128__
  const v128_t lo = wasm_i16x8_abs(wasm_v128_load(levels));
  const v128_t hi = wasm_i16x8_abs(wasm_v128_load(levels + 8));
  const v128_t nibble = wasm_i8x16_splat(15);
  // Estimate each absolute level from its highest nonzero nibble.
  const v128_t log2_nibble = wasm_i8x16_make(0, 2, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5);
  const v128_t low = wasm_i8x16_shuffle(lo, hi, 0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30);
  const v128_t high = wasm_i8x16_shuffle(lo, hi, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31);
  const v128_t high_byte = wasm_i8x16_ne(high, wasm_i8x16_splat(0));
  const v128_t byte = wasm_v128_bitselect(high, low, high_byte);
  const v128_t high_bits = wasm_u8x16_shr(byte, 4);
  const v128_t high_nibble = wasm_i8x16_ne(high_bits, wasm_i8x16_splat(0));
  const v128_t index = wasm_v128_bitselect(high_bits, wasm_v128_and(byte, nibble), high_nibble);
  v128_t bits = wasm_i8x16_swizzle(log2_nibble, index);
  bits = wasm_i8x16_add(bits, wasm_v128_and(high_byte, wasm_i8x16_splat(8)));
  bits = wasm_i8x16_add(bits, wasm_v128_and(high_nibble, wasm_i8x16_splat(4)));
  const v128_t pairs = wasm_u16x8_extadd_pairwise_u8x16(bits);
  const v128_t sums = wasm_u32x4_extadd_pairwise_u16x8(pairs);
  return 512 * sum_i32x4(sums);
#else
  int bits = 0;
  for (int i = 0; i < 16; ++i) {
    const int v = abs(levels[i]);
    if (v) bits += 33 - __builtin_clz((unsigned)v);
  }
  return 512 * bits;
#endif
}

// Filter intra prediction of a 4x4 block (spec 7.11.2.3): two 4x2 patches per row pair, each pixel a 7-tap filter of
// the patch's top-left, four above and two left neighbours (libaom av1_filter_intra_taps).
static const int8_t fi_taps[5][8][7] = {
  {{-6, 10, 0, 0, 0, 12, 0}, {-5, 2, 10, 0, 0, 9, 0}, {-3, 1, 1, 10, 0, 7, 0}, {-3, 1, 1, 2, 10, 5, 0}, {-4, 6, 0, 0, 0, 2, 12}, {-3, 2, 6, 0, 0, 2, 9}, {-3, 2, 2, 6, 0, 2, 7}, {-3, 1, 2, 2, 6, 3, 5}},
  {{-10, 16, 0, 0, 0, 10, 0}, {-6, 0, 16, 0, 0, 6, 0}, {-4, 0, 0, 16, 0, 4, 0}, {-2, 0, 0, 0, 16, 2, 0}, {-10, 16, 0, 0, 0, 0, 10}, {-6, 0, 16, 0, 0, 0, 6}, {-4, 0, 0, 16, 0, 0, 4}, {-2, 0, 0, 0, 16, 0, 2}},
  {{-8, 8, 0, 0, 0, 16, 0}, {-8, 0, 8, 0, 0, 16, 0}, {-8, 0, 0, 8, 0, 16, 0}, {-8, 0, 0, 0, 8, 16, 0}, {-4, 4, 0, 0, 0, 0, 16}, {-4, 0, 4, 0, 0, 0, 16}, {-4, 0, 0, 4, 0, 0, 16}, {-4, 0, 0, 0, 4, 0, 16}},
  {{-2, 8, 0, 0, 0, 10, 0}, {-1, 3, 8, 0, 0, 6, 0}, {-1, 2, 3, 8, 0, 4, 0}, {0, 1, 2, 3, 8, 2, 0}, {-1, 4, 0, 0, 0, 3, 10}, {-1, 3, 4, 0, 0, 4, 6}, {-1, 2, 3, 4, 0, 4, 4}, {-1, 2, 2, 3, 4, 3, 3}},
  {{-12, 14, 0, 0, 0, 14, 0}, {-10, 0, 14, 0, 0, 12, 0}, {-9, 0, 0, 14, 0, 11, 0}, {-8, 0, 0, 0, 14, 10, 0}, {-10, 12, 0, 0, 0, 0, 14}, {-9, 1, 12, 0, 0, 0, 12}, {-8, 0, 0, 12, 0, 1, 11}, {-7, 0, 0, 1, 12, 1, 9}}};
// Filter intra tries the first g_fik entries of a ranked list: Paeth, DC, then V/H/D157 (filter modes 1/2/3) in the order
// they win after the best regular mode on hillshade alpha.
static const uint8_t fi_ord[13][3] = {{3, 2, 1}, {1, 3, 2}, {2, 3, 1}, {2, 1, 3}, {3, 1, 2}, {1, 3, 2}, {3, 2, 1},
                                      {2, 3, 1}, {1, 2, 3}, {3, 1, 2}, {2, 3, 1}, {1, 3, 2}, {2, 1, 3}};
// Largest step between neighbouring pixels of the 4x4 block at (x, y) with its above row and left column.
template<typename Sample>
static int fi_step(const edges_t *e, const Sample (*source)[FW], int x, int y) {
  int g[5][5], mx = 0;
  for (int r = 0; r < 5; r++) for (int c = 0; c < 5; c++) g[r][c] = r == 0 ? e->above[c] : c == 0 ? e->left[r] : source[y + r - 1][x + c - 1];
  for (int r = 0; r < 5; r++) for (int c = 0; c < 5; c++) {
    if (c < 4) { int d = abs(g[r][c + 1] - g[r][c]); if (d > mx) mx = d; }
    if (r < 4) { int d = abs(g[r + 1][c] - g[r][c]); if (d > mx) mx = d; }
  }
  return mx;
}
template<typename Sample>
static void fi_pred(const edges_t *ed, int fm, int max_sample, Sample *dst) {
  static int16_t tt[5][7][8]; static int init;   // taps transposed so the 8 outputs of a patch vectorise
  if (!init) { for (int m = 0; m < 5; m++) for (int i = 0; i < 7; i++) for (int o = 0; o < 8; o++) tt[m][i][o] = fi_taps[m][o][i]; init = 1; }
  int p[7] = {ed->above[0], ed->above[1], ed->above[2], ed->above[3], ed->above[4], ed->left[1], ed->left[2]};
  for (int h = 0; h < 2; h++) {
    int16_t s[8] = {0};
    for (int i = 0; i < 7; i++) for (int o = 0; o < 8; o++) s[o] += tt[fm][i][o] * p[i];
    for (int o = 0; o < 8; o++) { int v = (s[o] + 8) >> 4; dst[h * 8 + o] = v < 0 ? 0 : v > max_sample ? max_sample : v; }   // == Round2Signed after the clamp
    p[0] = ed->left[2]; for (int i = 0; i < 4; i++) p[1 + i] = dst[4 + i]; p[5] = ed->left[3]; p[6] = ed->left[4];
  }
}

// A flat plane needs no palette if its reconstructed edges already
// predict the same DC value for every 4x4 transform in this block.
template<typename Sample>
static int ll_flat_uv_dc(int x, int y, int n, int midpoint, const Sample (*recon)[FH][FW]) {
  for (int p = 1; p < 3; p++) {
    const int value = pu[0][p - 1];
    if (!has_left(x) && !has_above(y) && value != midpoint) return 0;
    if (has_above(y)) for (int c = 0; c < n; c++)
      if (recon[p][y - 1][x + c] != value) return 0;
    if (has_left(x)) for (int r = 0; r < n; r++)
      if (recon[p][y + r][x - 1] != value) return 0;
  }
  return 1;
}

// Palette trials keep one contiguous coefficient block per 4x4 transform.
static TINY_TP_SIZE TINY_WASM_NOINLINE void commit_palette_levels(int plane, int x, int y, int n, const int16_t *levels) {
  const int units = n / 4;
  if (levels) {
    for (int r = 0; r < units; ++r) for (int c = 0; c < units; ++c) {
      memcpy(qcoef(plane, x + c * 4, y + r * 4), levels, 16 * sizeof(*levels));
      levels += 16;
    }
  } else {
    // An aligned square is contiguous in Morton order.
    memset(qcoef(plane, x, y), 0, (size_t)n * n * sizeof(*levels));
  }
}

// Lossless chroma for a luma palette block larger than 4x4. Use DC when
// it predicts both planes exactly, otherwise search joint U/V palettes.
// Return chroma cost in 1/256-bit units and set *exact for zero residual;
// return a negative cost when no candidate is available.
template<typename Sample>
static int ll_uv_pal(int x, int y, int n, int midpoint, blk_t *t, int *exact,
                     const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  int nu = pal_prep(1, x, y, n), u = n >> 2;
  if (nu < 1) return -1;
  if (nu == 1 && ll_flat_uv_dc(x, y, n, midpoint, recon)) {
    for (int p = 1; p < 3; p++) {
      commit_palette_levels(p, x, y, n, NULL);
      if (source != recon)
        for (int r = 0; r < n; r++)
          memcpy(&recon[p][y + r][x], &source[p][y + r][x], n * sizeof(Sample));
    }
    *exact = 1;
    return t->skip ? 0 : 2 * u * u * sym_cost(E.cc.txb_skip[0][10], 1);
  }
  static uint8_t bmap[64 * 64]; static int16_t blv[2][64 * 64], lv[2][64 * 64];
  int best = 1 << 30, bex = 0, bm = 0; pal_sample_t bcols[16] = {0};
  // Luma and both prediction modes are fixed. Only the UV palette changes.
  const cdf_t *uv_palette_mode = E.mc.pal_uv_mode[t->pn[0] > 0];
  const int flag_delta = sym_cost(uv_palette_mode, 1) - sym_cost(uv_palette_mode, 0);
  const int bctx = 2 * (ilog2(n) - 3);
  pal_sample_t cache[16];
  const int nc = pal_cache(mi_lvl, x, y, 1, cache);
  static const uint8_t ks[5] = {0, 2, 4, 6, 8};
  for (int ki = 0; ki < 5; ki++) {
    if (nu == 1 && ki) break;
    if (nu > 1 && (ks[ki] == 0 ? nu > 8 : nu <= ks[ki])) continue;
    pal_sample_t cols[16] = {0};
    const int m = pal_build(1, ks[ki], cols);
    if (!m) continue;
    pal_map_fill(1, x, y, n, cols, m);
    sink_t rate = {0, flag_delta};
    pal_uv_entries(&rate, bctx, cache, nc, cols, m);
    pal_map(&rate, 1, x, y, n, m);
    int bits = rate.cost, ex = 1;
    if (ks[ki] == 0) {
      // The exact palette contains every source pair, so all WHTs are zero.
      bits += 2 * u * u * 64;
    } else {
      for (int p = 1; p < 3 && bits < best; p++) {
        for (int r4 = 0; r4 < u && bits < best; r4++) for (int c4 = 0; c4 < u && bits < best; c4++) {
          int16_t *l = lv[p - 1] + (r4 * u + c4) * 16;
          if (!palette_wht4(source[p], 1, x + c4 * 4, y + r4 * 4, cols + (p - 1) * 8, l)) {
            bits += 64;   // ~ a quarter bit for the all-zero flag
            continue;
          }
          ex = 0;
          int eob = wht_eob(l);
          sink_t ks2 = {0, 0}; code_txb(&ks2, p, 2, l, eob, TX_DCT, DC_PRED, 10, 0); bits += ks2.cost;
        }
      }
    }
    if (bits < best) {
      best = bits; bex = ex; bm = m; memcpy(bcols, cols, 16 * sizeof(pal_sample_t));
      copy_palette_map(bmap, n, &E.pm[1][y][x], FW, n);
      if (!ex) for (int p = 0; p < 2; ++p)
        memcpy(blv[p], lv[p], (size_t)n * n * sizeof(int16_t));
    }
  }
  if (!bm) return -1;
  t->uvmode = DC_PRED; t->pn[1] = (uint8_t)bm; memcpy(t->pc + 8, bcols, 16 * sizeof(pal_sample_t));
  copy_palette_map(&E.pm[1][y][x], FW, bmap, n, n);
  for (int p = 1; p < 3; p++) {
    commit_palette_levels(p, x, y, n, bex ? NULL : blv[p - 1]);
    if (source != recon)
      for (int r = 0; r < n; r++)
        memcpy(&recon[p][y + r][x], &source[p][y + r][x], n * sizeof(Sample));
  }
  *exact = bex;
  return best;
}

#ifdef TINY_THREE_PRICE
// Lossless colour: how many modes of a 4x4 block are priced exactly, best estimate first; set per frame from the speed.
static int lossless_mode_trials = 6, lossless_mode_gap;   // and how far behind the best an estimate may be, 1/256 bit

// Chroma mode of a 4x4 block: the 13 intra modes and chroma from luma at the least-squares slopes are ranked by the
// estimated bits of their levels, then the best few priced exactly. Writes levels, eob, uvmode and the reconstruction;
// returns the chroma bits beyond those of DC chroma in mode_bits(t) (1/256 units).
template<typename Sample>
static int ll_uv4(int x, int y, int midpoint, blk_t *b,
                  const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  struct Candidate { int16_t levels[2][16]; int mode, header, estimate; } list[14], *chosen = list;
  edges_t ed[2];
  Sample pred[16], dc[2] = {};
  const cdf_t *uv_modes = E.mc.uv[1][b->ymode];
  const int dc_mode_cost = sym_cost(uv_modes, DC_PRED);
  int count = 0, least = 1 << 30;
  for (int p = 0; p < 2; ++p) get_prediction_edges(recon[p + 1], x, y, 4, midpoint, 0, &ed[p]);
  for (int m = 0; m < 13; ++m) {
    Candidate &c = list[count++];
    c.mode = m;
    c.estimate = c.header = sym_cost(uv_modes, m) - dc_mode_cost;
    for (int p = 0; p < 2; ++p) {
      predict_intra(&ed[p], 4, m, 0, midpoint, 0, pred);
      if (m == DC_PRED) dc[p] = pred[0];
      residual_wht4(source[p + 1] + y, x, pred, c.levels[p]);
      c.estimate += wht_trial_estimate(c.levels[p]);
    }
    if (c.estimate < least) least = c.estimate;
  }
  if (E.settings->llcfl && least > 4 * 256) {   // the CfL syntax alone takes about four bits
    int16_t ac[16];
    cfl_ac_samples(recon[0], x, y, 4, ac);
    int energy = 0, alpha[2] = {};
    for (int i = 0; i < 16; ++i) energy += ac[i] * ac[i];
    if (energy) for (int p = 0; p < 2; ++p) {
      int product = 0;
      for (int i = 0; i < 16; ++i) product += (source[p + 1][y + i / 4][x + i % 4] - dc[p]) * ac[i];
      alpha[p] = clampi(int(((int64_t)product * 64 + (product >= 0 ? energy / 2 : -energy / 2)) / energy), -16, 16);
    }
    if (alpha[0] || alpha[1]) {
      Candidate &c = list[count++];
      const auto sign = [](int a) { return a ? 1 + (a > 0) : 0; };
      const auto size = [](int a) { return a ? abs(a) - 1 : 0; };
      b->cfl_js = uint8_t(sign(alpha[0]) * 3 + sign(alpha[1]) - 1);
      b->cfl_idx = uint8_t(size(alpha[0]) << 4 | size(alpha[1]));
      sink_t k = {0, sym_cost(uv_modes, UV_CFL) - dc_mode_cost};
      cfl_alpha_symbols(&k, b->cfl_js, b->cfl_idx);
      c.mode = UV_CFL;
      c.estimate = c.header = k.cost;
      for (int p = 0; p < 2; ++p) {
        Sample flat[16];
        fill_prediction(flat, 16, dc[p]);
        cfl_predict_samples(flat, ac, 4, alpha[p], 2 * midpoint - 1, pred);
        residual_wht4(source[p + 1] + y, x, pred, c.levels[p]);
        c.estimate += wht_trial_estimate(c.levels[p]);
      }
    }
  }
  if (count > 13 && list[13].estimate < least) least = list[13].estimate;
  int best = 1 << 30;
  for (int i = 0; i < count && i < lossless_mode_trials; ++i) {
    Candidate *c = nullptr;   // the least estimate not priced yet
    for (int j = 0; j < count; ++j) if (list[j].estimate != 1 << 30 && (!c || list[j].estimate < c->estimate)) c = &list[j];
    if (c->estimate > least + lossless_mode_gap) break;
    c->estimate = 1 << 30;
    sink_t k = {0, c->header};
    for (int p = 0; p < 2 && k.cost < best; ++p)
      code_txb(&k, p + 1, 2, c->levels[p], wht_eob(c->levels[p]), TX_DCT, c->mode, 7, 0);
    if (k.cost < best) { best = k.cost; chosen = c; }
  }
  b->uvmode = (uint8_t)chosen->mode;
  for (int p = 1; p < 3; ++p) {
    memcpy(qcoef(p, x, y), chosen->levels[p - 1], 32); b->eob[p] = (int16_t)wht_eob(chosen->levels[p - 1]);
    if (source != recon)
      for (int r = 0; r < 4; r++) memcpy(&recon[p][y + r][x], &source[p][y + r][x], 4 * sizeof(Sample));
  }
  return best;
}
#else
typedef struct {
  int16_t levels[16];
  int alpha, bits, eob;
} cfl_trial_t;

// Only trial generation needs sample-width-specific arithmetic.
#ifdef TINY_WIDE_LOSSLESS
TINY_WASM_NOINLINE
#endif
static int select_lossless_cfl(const cfl_trial_t trials[2][5], const int count[2], const int cheapest[2],
                               int joint, int cfl_mode_rate, int best, int *mode, blk_t *block,
                               int16_t levels[2][16], int eob[2]) {
  // The joint sign symbol changes the cost of both magnitude symbols.
  // Charge those bits before choosing the pair of lossless predictors.
  const int u_begin = joint ? 0 : cheapest[0], u_end = joint ? count[0] : cheapest[0] + 1;
  const int v_begin = joint ? 0 : cheapest[1], v_end = joint ? count[1] : cheapest[1] + 1;
  for (int i = u_begin; i < u_end; ++i) {
    const int u_rate = cfl_mode_rate + trials[0][i].bits;
    if (u_rate + trials[1][cheapest[1]].bits >= best) continue;
    for (int j = v_begin; j < v_end; ++j) {
      const cfl_trial_t *u = &trials[0][i], *v = &trials[1][j];
      const int au = u->alpha, av = v->alpha;
      if (!au && !av) continue;
      int rate = u_rate + v->bits;
      if (rate >= best) continue;
      const int su = au == 0 ? 0 : au < 0 ? 1 : 2, sv = av == 0 ? 0 : av < 0 ? 1 : 2;
      const int js = su * 3 + sv - 1;
      const int idx = ((au ? abs(au) - 1 : 0) << 4) | (av ? abs(av) - 1 : 0);
      sink_t k = {0, 0};
      cfl_alpha_symbols(&k, js, idx);
      rate += k.cost;
      if (rate < best) {
        best = rate;
        *mode = UV_CFL;
        memcpy(levels[0], u->levels, sizeof levels[0]);
        memcpy(levels[1], v->levels, sizeof levels[1]);
        eob[0] = u->eob;
        eob[1] = v->eob;
        block->cfl_js = (uint8_t)js;
        block->cfl_idx = (uint8_t)idx;
      }
    }
  }
  return best;
}

// Lossless colour: chroma mode of a 4x4 block (13 intra modes, one 4x4 WHT per plane). Writes levels, eob, uvmode and
// the reconstruction; returns the chroma bits beyond those of DC chroma in mode_bits(t) (1/256 units).

template<typename Sample>
static int ll_uv4(int x, int y, int midpoint, blk_t *b,
                  const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  edges_t ed[2];
  get_prediction_edges(recon[1], x, y, 4, midpoint, 0, &ed[0]);
  get_prediction_edges(recon[2], x, y, 4, midpoint, 0, &ed[1]);
  // At 4x4, ordinary UV modes only change the UV mode symbol.
  const cdf_t *uv_modes = E.mc.uv[1][b->ymode];
  const int dc_mode_cost = sym_cost(uv_modes, DC_PRED);
  int best = 1 << 30, bm = DC_PRED;
  int16_t lv[2][16], blv[2][16]; int beob[2] = {0, 0};
  const int search_cfl = E.settings->llcfl;
  struct {
    Sample color;
    int16_t levels[16];
    int eob, cost;
  } dc[2];
  for (int m = 0; m < 13; m++) {
    int bits = sym_cost(uv_modes, m) - dc_mode_cost, eob[2];
    for (int p = 1; p < 3 && bits < best; p++) {
      Sample pred[16];
      predict_intra(&ed[p - 1], 4, m, 0, midpoint, 0, pred);
      // Other intra modes can produce the exact same samples as DC.
      // The lossless coefficient syntax is independent of the intra mode.
      int same_dc = 0;
      if (m != DC_PRED) {
#ifdef __wasm_simd128__
        const v128_t dc_value = sizeof(Sample) == 1 ? wasm_i8x16_splat(dc[p - 1].color)
                                                     : wasm_i16x8_splat(dc[p - 1].color);
        v128_t delta = wasm_v128_xor(wasm_v128_load(pred), dc_value);
        if (sizeof(Sample) == 2)
          delta = wasm_v128_or(delta, wasm_v128_xor(wasm_v128_load(pred + 8), dc_value));
        same_dc = !wasm_v128_any_true(delta);
#else
        same_dc = 1;
        for (int i = 0; i < 16; ++i) same_dc &= pred[i] == dc[p - 1].color;
#endif
      }
      if (same_dc) {
        memcpy(lv[p - 1], dc[p - 1].levels, sizeof dc[p - 1].levels);
        bits += dc[p - 1].cost;
        eob[p - 1] = dc[p - 1].eob;
        continue;
      }
      residual_wht4(source[p] + y, x, pred, lv[p - 1]);
      int e = wht_eob(lv[p - 1]);
      sink_t k = {0, 0};
      code_txb(&k, p, 2, lv[p - 1], e, TX_DCT, m, 7, 0);
      bits += k.cost;
      eob[p - 1] = e;
      if (m == DC_PRED) {
        dc[p - 1].color = pred[0];
        memcpy(dc[p - 1].levels, lv[p - 1], sizeof dc[p - 1].levels);
        dc[p - 1].eob = e;
        dc[p - 1].cost = k.cost;
      }
    }
    if (bits < best) { best = bits; bm = m; memcpy(blv, lv, sizeof lv); beob[0] = eob[0]; beob[1] = eob[1]; }
  }
  if (search_cfl) {
    cfl_trial_t trials[2][5];
    int count[2] = {0, 0}, cheapest[2] = {0, 0};
#ifdef TINY_WIDE_LOSSLESS
    const bool joint = explicit_lossless_search;
#else
    const bool joint = false;
#endif
    int16_t ac[16];
    cfl_ac_samples(recon[0], x, y, 4, ac);
#ifdef __wasm_simd128__
    const v128_t ac_top = wasm_v128_load(ac), ac_bottom = wasm_v128_load(ac + 8);
    // Both moments fit in signed 32 bits for 10-bit samples.
    const int sxx = sum_i32x4(wasm_i32x4_add(wasm_i32x4_dot_i16x8(ac_top, ac_top),
                                             wasm_i32x4_dot_i16x8(ac_bottom, ac_bottom)));
#else
    int sxx = 0;
    for (int i = 0; i < 16; i++) sxx += ac[i] * ac[i];
#endif
    for (int p = 1; p < 3; ++p) {
      const int uv = p - 1;
      Sample base[16], pred[16];
      fill_prediction(base, 16, dc[uv].color);
      int est = 0;
      if (sxx) {
#ifdef __wasm_simd128__
        const v128_t top = wasm_i64x2_shuffle(load_lossless_row4(source[p][y] + x),
                                               load_lossless_row4(source[p][y + 1] + x), 0, 2);
        const v128_t bottom = wasm_i64x2_shuffle(load_lossless_row4(source[p][y + 2] + x),
                                                  load_lossless_row4(source[p][y + 3] + x), 0, 2);
        const v128_t dc_value = wasm_i16x8_splat(dc[uv].color);
        const int sxy = sum_i32x4(wasm_i32x4_add(
            wasm_i32x4_dot_i16x8(wasm_i16x8_sub(top, dc_value), ac_top),
            wasm_i32x4_dot_i16x8(wasm_i16x8_sub(bottom, dc_value), ac_bottom)));
#else
        int sxy = 0;
        for (int i = 0; i < 16; ++i)
          sxy += (source[p][y + i / 4][x + i % 4] - dc[uv].color) * ac[i];
#endif
        const int rounding = sxy >= 0 ? sxx / 2 : -sxx / 2;
        const int slope = sizeof(Sample) == 1 ? (sxy * 64 + rounding) / sxx :
            (int)(((int64_t)sxy * 64 + rounding) / sxx);
        est = clampi(slope, -16, 16);
      }
      const int candidates[] = {est - 1, est, est + 1, 8, 0};
      for (int j = 0; j < (joint ? 5 : 4); ++j) {
        const int alpha = candidates[j];
        if (alpha < -16 || alpha > 16 || (j >= 3 && abs(alpha - est) <= 1)) continue;
        cfl_trial_t *trial = &trials[uv][count[uv]];
        trial->alpha = alpha;
        if (alpha && sxx) {
          cfl_predict_samples(base, ac, 4, alpha, 2 * midpoint - 1, pred);
          residual_wht4(source[p] + y, x, pred, trial->levels);
          trial->eob = wht_eob(trial->levels);
          sink_t k = {0, 0};
          code_txb(&k, p, 2, trial->levels, trial->eob, TX_DCT, UV_CFL, 7, 0);
          trial->bits = k.cost;
        } else {
          memcpy(trial->levels, dc[uv].levels, sizeof trial->levels);
          trial->eob = dc[uv].eob;
          trial->bits = dc[uv].cost;
        }
        if (trial->bits < trials[uv][cheapest[uv]].bits) cheapest[uv] = count[uv];
        ++count[uv];
      }
    }

    const int cfl_mode_rate = sym_cost(uv_modes, UV_CFL) - dc_mode_cost;
    best = select_lossless_cfl(trials, count, cheapest, joint, cfl_mode_rate,
                               best, &bm, b, blv, beob);
  }
  b->uvmode = (uint8_t)bm;
  for (int p = 1; p < 3; p++) {
    memcpy(qcoef(p, x, y), blv[p - 1], 32); b->eob[p] = (int16_t)beob[p - 1];
    if (source != recon)
      for (int r = 0; r < 4; r++) memcpy(&recon[p][y + r][x], &source[p][y + r][x], 4 * sizeof(Sample));
  }
  return best;
}

#endif   // TINY_THREE_PRICE
#ifdef TINY_WIDE_LOSSLESS
TINY_WASM_NOINLINE TINY_WASM_SIZE
#endif
static float choose_lossless_luma_mode(int x, int y, blk_t *b, const int16_t levs[18][16],
                                       const int est[18], const int mb[18], int ord[18], int nc,
                                       int skip_delta) {
  float bestJ = 1e30f;
  int nm = nc;
#ifdef TINY_THREE_PRICE
  const int mode_trials = lossless_mode_trials < nc ? lossless_mode_trials : nc;   // in order, for the gap
#else
  const int mode_trials = BLOCK_COUNT(llt, x, y, 0);
#endif
#ifdef TINY_THREE_PRICE
  {
#else
  if (mode_trials > 0 && mode_trials < nc) {
#endif
    for (int i = 0; i < mode_trials; i++) for (int j = i + 1; j < nc; j++) if (est[ord[j]] < est[ord[i]]) { int t = ord[i]; ord[i] = ord[j]; ord[j] = t; }
    nm = mode_trials;
  }
  for (int i = 0; i < nm; i++) {
    int m = ord[i];
#ifdef TINY_THREE_PRICE
    if (est[m] > est[ord[0]] + lossless_mode_gap) break;
#else
    if (est[m] == (1 << 30)) continue;
#endif
    const int16_t *lev = levs[m];
    int eob = wht_eob(lev);
    sink_t k = {0, 0};
    int ym = m < 13 ? m : DC_PRED, fi = m < 13 ? 0 : m - 12;
    code_txb(&k, 0, 2, lev, eob, TX_DCT, ym, 0, 0);
    const int header = mb[m] + (eob ? 0 : skip_delta);
    float J = E.lambda * (k.cost + header) * (1.0f / 256);
    if (J < bestJ) { bestJ = J; b->ymode = (uint8_t)ym; b->fi = (uint8_t)fi; b->eob[0] = (int16_t)eob; b->skip = eob == 0; memcpy(qcoef(0, x, y), lev, 32); }
  }
  return bestJ;
}

template<typename Sample>
static float ll_block4(int x, int y, int midpoint, blk_t *b,
                       const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  // 4x4 intra: all 13 modes. With g_llt > 0 only the g_llt modes with the smallest estimate (mode bits + ~2 bits per
  // significant level bit) are costed exactly.
  Sample pred[16];
  edges_t ed;
  get_prediction_edges(recon[0], x, y, 4, midpoint, 0, &ed);
  int nc = 13;
#ifndef TINY_THREE_PRICE
  if (g_fion) {   // filter intra (13..17: DC_PRED with filter mode 0..4) only on smooth blocks: no step >= g_fis among the pixels and edges
    int mx = fi_step(&ed, source[0], x, y);
    if (mx > 0 && mx < E.settings->fis) nc = 18;   // flat blocks: every mode already predicts exactly
  }
#endif
  int16_t levs[18][16]; int est[18], mb[18], ord[18], fmask = 31;
  // The 4x4 lossless header has no palette, angle delta or transform split.
  // Its neighboring modes and skip context are shared by every trial.
  const int x4 = x >> 2, y4 = y >> 2;
  const int am = has_above(y) ? E.mi_ymode[y4 - 1][x4] : DC_PRED;
  const int lm = has_left(x) ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
  const int sc = (has_above(y) ? E.mi_skip[y4 - 1][x4] : 0) + (has_left(x) ? E.mi_skip[y4][x4 - 1] : 0);
  const cdf_t *y_modes = E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]];
  const int skip_cost = sym_cost(E.mc.skip[sc], 0);
  const int skip_delta = sym_cost(E.mc.skip[sc], 1) - skip_cost;
  for (int m = 0; m < 13; m++) {
    mb[m] = skip_cost + sym_cost(y_modes, m);
    if (!E.mono) mb[m] += sym_cost(E.mc.uv[1][m], DC_PRED);
  }
  if (g_fion) mb[DC_PRED] += sym_cost(E.fi_cdf[0], 0);
  // Flat block (pixels and every edge sample the predictors read equal): all modes predict it exactly, so only the
  // mode bits differ (80-94 % of the 4x4 calls on most alpha layers).
  int v0 = source[0][y][x], flat = 1;
  for (int i = 0; i < 9 && flat; i++) flat = ed.above[i] == v0 && (i == 0 || ed.left[i] == v0);
  for (int r = 0; r < 4 && flat; r++) for (int c = 0; c < 4; c++) if (source[0][y + r][x + c] != v0) { flat = 0; break; }
  if (flat) {
    nc = 13; memset(levs, 0, sizeof levs[0] * 13);
    for (int m = 0; m < 13; m++) { est[m] = mb[m]; ord[m] = m; }
  }
  int gskip = 0;   // gradient-direction gate (g_gdr: ratio x10, 0 off): skip the H family on vertical-ish blocks and vice versa
#ifndef TINY_THREE_PRICE
  if (!flat && E.settings->gdr) {
    int gx = 0, gy = 0;
    for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) { int v = source[0][y + r][x + c];
      gx += abs(v - (c ? source[0][y + r][x + c - 1] : ed.left[r + 1])); gy += abs(v - (r ? source[0][y + r - 1][x + c] : ed.above[c + 1])); }
    if ((gx + 1) * 10 > E.settings->gdr * (gy + 1)) gskip = 1 << H_PRED | 1 << D157_PRED | 1 << D203_PRED | 1 << SMOOTH_V_PRED;
    else if ((gy + 1) * 10 > E.settings->gdr * (gx + 1)) gskip = 1 << V_PRED | 1 << D113_PRED | 1 << D67_PRED | 1 << SMOOTH_H_PRED;
  }
#endif
  if (!flat)
  for (int m = 0; m < nc; m++) {
    if (m < 13 && (gskip >> m & 1)) { est[m] = 1 << 30; mb[m] = 0; ord[m] = m; continue; }
#ifndef TINY_THREE_PRICE
    if (m == 13) {
      int z = 0, br = 0; for (int q = 0; q < 13 && !z; q++) { z = est[q] == mb[q]; if (est[q] < est[br]) br = q; }
      if (z) { nc = 13; break; }
      const int filter_trials = BLOCK_COUNT(fik, x, y, 0);
      fmask = filter_trials >= 2 ? 17 : 16; for (int i = 0; i < filter_trials - 2; i++) fmask |= 1 << fi_ord[br][i];
    }
    if (m >= 13 && !(fmask >> (m - 13) & 1)) { est[m] = 1 << 30; ord[m] = m; continue; }
#endif
#ifdef TINY_THREE_PRICE
    predict_intra(&ed, 4, m, 0, midpoint, 0, pred);
#else
    if (m < 13) predict_intra(&ed, 4, m, 0, midpoint, 0, pred); else fi_pred(&ed, m - 13, 2 * midpoint - 1, pred);
#endif
    residual_wht4(source[0] + y, x, pred, levs[m]);
#ifndef TINY_THREE_PRICE
    if (m >= 13) mb[m] = mb[DC_PRED] - sym_cost(E.fi_cdf[0], 0) + sym_cost(E.fi_cdf[0], 1) + sym_cost(E.fim_cdf, m - 13);
#endif
    const int e = wht_trial_estimate(levs[m]);
    est[m] = mb[m] + e; ord[m] = m;
  }
  float bestJ = choose_lossless_luma_mode(x, y, b, levs, est, mb, ord, nc, skip_delta);
  // CfL predicts chroma from this block's reconstructed luma, which is exact.
  if (source != recon)
    for (int r = 0; r < 4; r++) memcpy(&recon[0][y + r][x], &source[0][y + r][x], 4 * sizeof(Sample));
  if (!E.mono) { bestJ += E.lambda * ll_uv4(x, y, midpoint, b, source, recon) * (1.0f / 256); b->skip = b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0; }
  set_mi(x, y, 4, b->skip, b->ymode, 4);
  return bestJ;
}

// Whether every coded sample next to a block has this value.
template<typename Sample>
static TINY_WASM_SIZE bool continues_flat(int x, int y, int n, const Sample (*recon)[FW], int value) {
  const bool left = has_left(x), above = has_above(y);
  for (int i = 0; i < n; ++i)
    if ((left && recon[y + i][x - 1] != value) || (above && recon[y - 1][x + i] != value)) return false;
  return left || above;
}

// Lossless leaves use intra prediction at 4x4 and palettes at larger sizes.
// A palette can predict all samples exactly or use 4x4 residuals for the differences.
template<typename Sample>
static TINY_WASM_SIZE float eval_ll_samples(int x, int y, int lvl, int midpoint,
                             const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  WK(ll_px, (4 << lvl) * (4 << lvl));
  int n = 4 << lvl;
  blk_t *b = &E.bl[bl_index(lvl, x, y)];
  memset(b, 0, sizeof *b);
  b->lvl = (uint8_t)lvl;
  if (lvl > 0) {
#ifndef TINY_THREE_PRICE
    const int patience = BLOCK_COUNT(llk, x, y, lvl);
#endif
    // Palette blocks: the palette is the prediction and exact 4x4 WHT residuals (raster order) fix the pixels it misses,
    // so antialiased alpha (a few dominant levels plus edge ramps) costs a 2..8 entry palette and small residuals.
    // Candidates: the exact palette (<= 8 distinct values, no residual) and k-means palettes of k = 2..min(8, nu - 1) on
    // blocks up to 16x16 (g_llm; larger ones gain 0.2%), stopping after g_llk sizes that do not improve the best.
    int nu = pal_prep(0, x, y, n), km = E.settings->llr && lvl <= E.settings->llm;
#ifndef TINY_THREE_PRICE
    if (km && E.settings->lld) {      // smooth ramps (no step between neighbours, e.g. hillshade): intra prediction wins, skip k-means
      int mx = 0;
      for (int r = 0; r < n && mx < E.settings->lld; r++) for (int c = 0; c < n; c++) {
        int v = source[0][y + r][x + c], dx = c ? v - source[0][y + r][x + c - 1] : 0, dy = r ? v - source[0][y + r - 1][x + c] : 0;
        dx = dx < 0 ? -dx : dx; dy = dy < 0 ? -dy : dy; if (dx > mx) mx = dx; if (dy > mx) mx = dy;
      }
      km = mx >= E.settings->lld;
    }
#endif
    if (nu == 1 && E.aux && continues_flat(x, y, n, recon[0], source[0][y][x])) {
      // One value that the neighbours continue: DC prediction is exact, without a palette map to code.
      if (source != recon)
        for (int r = 0; r < n; r++) memcpy(&recon[0][y + r][x], &source[0][y + r][x], n * sizeof(Sample));
      b->skip = 1;   // ymode 0: DC_PRED
      set_mi(x, y, n, 1, DC_PRED, n);
      return E.lambda * mode_bits(x, y, n, b) * (1.0f / 256);
    }
    if (nu < 1 || (nu > 8 && !km)) return 1e30f;
    static uint8_t best_map[64 * 64]; static int16_t lv[64 * 64], best_lv[64 * 64];
    float bestJ = 1e30f; blk_t best = {0}; int u = n >> 2;
#ifdef TINY_THREE_PRICE
    uint64_t further_start = tp_work;
#endif
    int kmax = km ? (nu - 1 < 8 ? nu - 1 : 8) : 0, worse = 0;
#ifdef TINY_THREE_PRICE
    // Beyond 8 colours the largest palettes usually win: from 8 down. Fewer colours start with the exact palette.
    const int step = nu > 8 ? -1 : 1;
    for (int k = nu > 8 ? kmax : 0; k <= kmax && k != 1; k = k ? k + step : 2) {
#else
    for (int k = nu <= 8 ? 0 : 2; k <= kmax; k = k ? k + 1 : 2) {
#endif
      pal_sample_t cols[24] = {0};
#ifdef TINY_THREE_PRICE
      // Once a size has not improved on the one before, every further one is an offer of its own.
      const bool further = worse;
      if (further && !tp_further_sizes[lvl - 1].pays(1, x, y, lvl)) break;
      further_start = tp_work;
      const float before = bestJ;
#endif
      const int m = pal_build(0, k, cols);
      if (!m) continue;
      pal_map_fill(0, x, y, n, cols, m);
      // An exact palette contains all source values. Each k-means
      // candidate has fewer entries than distinct source values.
      const int has_residual = k != 0;
      blk_t t = {0}; t.lvl = (uint8_t)lvl; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8 * sizeof(pal_sample_t)); t.ymode = DC_PRED; t.skip = !has_residual;
      int mb = mode_bits(x, y, n, &t), bits = 0, lim = bestJ < 1e29f ? (int)(bestJ * 256 / E.lambda) + 1 : 1 << 30;   // stop once worse than the best
      if (has_residual && mb < lim) {
        uint8_t ca[16] = {0}, cl[16] = {0};          // in-block neighbour levels (block edges approximated as 0)
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int16_t *l = lv + (r4 * u + c4) * 16;
          const int nonzero = palette_wht4(source[0], 0, x + c4 * 4, y + r4 * 4, cols, l);
          int eob = nonzero ? wht_eob(l) : 0;
          sink_t ks = {0, 0};
          int cul = code_txb(&ks, 0, 2, l, eob, TX_DCT, DC_PRED, txb_skip_ctx4[ca[c4] > 4 ? 4 : ca[c4]][cl[r4] > 4 ? 4 : cl[r4]], 0);
          ca[c4] = cl[r4] = (uint8_t)(cul & 7); bits += ks.cost;
          if (mb + bits >= lim) { r4 = u; break; }
        }
      }
      float J = mb + bits >= lim ? 1e30f : E.lambda * (bits + mb) * (1.0f / 256);
#ifdef TINY_THREE_PRICE
      if (further) tp_further_sizes[lvl - 1].learn(4, (before - J) / (2 * E.lambda), further_start);
      if (J >= bestJ) { worse += k >= 2; continue; }
#else
      if (J >= bestJ) { if (k >= 2 && patience && ++worse >= patience) break; continue; }
      worse = 0;
#endif
      {
        bestJ = J; best = t;
        copy_palette_map(best_map, n, &E.pm[0][y][x], FW, n);
        if (!t.skip) memcpy(best_lv, lv, (size_t)n * n * 2);
      }
    }
    if (bestJ >= 1e30f) return 1e30f;
    int lskip = best.skip;
    copy_palette_map(&E.pm[0][y][x], FW, best_map, n, n);   // the winner's map: later candidates overwrote it, and the chroma mode bits read it
    if (!E.mono) {   // lossless colour: chroma palette + residual (the luma palette map in E.pm[0] is not touched)
      int ex = 0, cb = ll_uv_pal(x, y, n, midpoint, &best, &ex, source, recon);
      if (cb < 0) return 1e30f;
      bestJ += E.lambda * cb * (1.0f / 256); best.skip = lskip && ex;
    }
    *b = best;
    if (source != recon)
      for (int r = 0; r < n; r++)
        memcpy(&recon[0][y + r][x], &source[0][y + r][x], n * sizeof(Sample));
    if (!lskip || !b->skip) commit_palette_levels(0, x, y, n, lskip ? NULL : best_lv);
    set_mi(x, y, n, b->skip, DC_PRED, n);
    return bestJ;
  }
  return ll_block4(x, y, midpoint, b, source, recon);
}

static TINY_TP_SIZE TINY_TP_APART float eval_ll(int x, int y, int lvl) {
#ifdef TINY_WIDE_LOSSLESS
  // Lossless prediction can read the source as reconstruction once the
  // existing partition traversal has made the neighboring samples available.
  if (g_sample_depth == 10) return eval_ll_samples(x, y, lvl, 512, wide_source, wide_source);
#endif
  return eval_ll_samples(x, y, lvl, 128, E.src, E.rec);
}
// ================================================================ frame source and statistics
// The frame is read one superblock at a time through the caller's tiny_source, in raster order, once per pass: a first
// pass gathers the statistics that decide frame-wide settings in fixed-size aggregates, the second one encodes.
// Neither the reader nor the statistics keep anything that grows with the frame.
enum FrameSamples { SamplesYcc, SamplesGbr, SamplesGrey, SamplesAlpha, SamplesWideGbr, SamplesWideYcgco, SamplesWideAlpha };
struct FrameInput {
  const tiny_source *source;
  FrameSamples samples;
  bool fill_hidden;        // colour under fully transparent pixels is free: continue the visible colour beside it
  bool translucent;        // the source has transparency
};
static FrameInput frame_input;
#ifndef TINY_THREE_PRICE
static unsigned window_opacity;   // sum of squared alpha over every fourth pixel and row of the superblock, before filling
#endif

static inline int clamp8(int v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
static inline int visible_width(void) { return frame_w - sb_left < 64 ? frame_w - sb_left : 64; }
static inline int visible_height(void) { return frame_h - sb_top < 64 ? frame_h - sb_top : 64; }

// Reads superblocks in raster order into window_rgba with one pixel more on every side; the frame's edges are repeated.
// Hidden pixels take the last visible pixel of their row (a leading run the first one), rows without any the nearest
// row that has some. Rows are looked up as the bands advance, so this needs state for one band of superblocks only.
struct SuperblockReader {
  struct Search { int previous, from, next; };   // last visible row so far; the first one at or after `from` is `next`
  Search search, band_search;
  int rows[66];              // the frame row that supplies each row of the window; frame_h: no visible pixel at all
  uint32_t carry[66];        // the pixel left of the window's superblock, after filling

  static TINY_WASM_SIZE bool first_visible(int y, uint32_t *pixel) {
    uint32_t chunk[64];
    for (int x = 0; x < frame_w; x += 64) {
      const int n = frame_w - x < 64 ? frame_w - x : 64;
      frame_input.source->read(frame_input.source->context, x, y, n, 1, (uint8_t *)chunk, sizeof chunk);
      for (int i = 0; i < n; ++i) if (chunk[i] >> 24) { *pixel = chunk[i]; return true; }
    }
    return false;
  }
  TINY_WASM_SIZE int next_visible(int y) {
    uint32_t pixel;
    if (y < search.from || y > search.next) {
      search.from = search.next = y;
      while (search.next < frame_h && !first_visible(search.next, &pixel)) ++search.next;
    }
    return search.next;
  }
  TINY_WASM_SIZE void start_band(void) {
    if (sb_top == 0) band_search = {-1, 0, -1};
    search = band_search;
    for (int r = 0; r < 66; ++r) {
      const int y = sb_top - 1 + r;
      if (r == 64) band_search = search;   // the next band starts with this row
      if (y < 0 || y >= frame_h) { rows[r] = -1; continue; }
      const int next = next_visible(y);
      if (next == y) search.previous = y;
      const int previous = search.previous;
      rows[r] = previous >= 0 && (next == frame_h || y - previous <= next - y) ? previous : next;
      if (r && rows[r] == rows[r - 1]) carry[r] = carry[r - 1];
      else if (rows[r] == frame_h) carry[r] = ~0u;
      else first_visible(rows[r], &carry[r]);
    }
  }
  TINY_WASM_SIZE void load(void) {
#ifndef TINY_THREE_PRICE
    window_opacity = 0;
#endif
    const auto *source = frame_input.source;
    const int height = visible_height(), width = visible_width();
    const int top = sb_top ? -1 : 0, bottom = sb_top + height < frame_h ? height + 1 : height;
    const int left = sb_left ? -1 : 0, right = sb_left + width < frame_w ? width + 1 : width;
    if (!frame_input.fill_hidden) {
      source->read(source->context, sb_left + left, sb_top + top, right - left, bottom - top,
                   window_rgba[1 + top] + 4 * (1 + left), sizeof window_rgba[0]);
    } else {
      if (sb_left == 0) start_band();
      for (int r = top; r < bottom; ++r) {
        uint8_t *row = window_rgba[1 + r] + 4;
        uint32_t last = carry[1 + r], *const pixel = (uint32_t *)row;
        if (left) pixel[-1] = last;
        if (rows[1 + r] == frame_h) memset(row, 255, 4 * right);
        else {
          source->read(source->context, sb_left, rows[1 + r], right, 1, row, sizeof window_rgba[0]);
#ifndef TINY_THREE_PRICE
          if (rows[1 + r] == sb_top + r && r >= 0 && r < height && !(r & 3)) add_opacity(row, width);
#endif
          for (int c = 0; c < right; ++c) {
            if (pixel[c] >> 24) last = pixel[c]; else pixel[c] = last;
            if (c == 63) carry[1 + r] = last;
          }
        }
      }
    }
#ifndef TINY_THREE_PRICE
    if (!frame_input.fill_hidden && frame_input.translucent)
      for (int r = 0; r < height; r += 4) add_opacity(window_rgba[1 + r] + 4, width);
#endif
    // Repeat the frame's edges.
    for (int r = top; r < bottom; ++r) {
      uint32_t *const pixel = (uint32_t *)window_rgba[1 + r] + 1;
      if (!left) pixel[-1] = pixel[0];
      for (int c = right; c < 65; ++c) pixel[c] = pixel[right - 1];
    }
    if (!top) memcpy(window_rgba[0], window_rgba[1], sizeof window_rgba[0]);
    for (int r = bottom; r < 65; ++r) memcpy(window_rgba[1 + r], window_rgba[bottom], sizeof window_rgba[0]);
  }
#ifndef TINY_THREE_PRICE
  static TINY_WASM_SIZE void add_opacity(const uint8_t *row, int width) {
    for (int c = 0; c < width; c += 4) window_opacity += unsigned(row[4 * c + 3]) * row[4 * c + 3];
  }
#endif
};

#ifdef TINY_WIDE_LOSSLESS
struct LosslessColorSample { int y, u, v; };
static LosslessColorSample ycgco_re(const uint8_t *pixel) {
  const int co = int(pixel[0]) - pixel[2], t = pixel[2] + (co >> 1);
  const int cg = int(pixel[1]) - t;
  return {t + (cg >> 1), cg + 512, co + 512};
}
static inline int expand_10bit(int value) { return 4 * value + (value > 42) + (value > 127) + (value > 212); }   // round(value * 1023 / 255)

// Out of line, like the other loops over every pixel here: the callers are compiled for size.
static TINY_WASM_NOINLINE void convert_ycgco(const uint8_t *__restrict rgba, uint16_t *const wide[3], uint8_t *const sample[3], int count) {
  uint16_t *const __restrict a = wide[0], *const __restrict b = wide[1], *const __restrict c = wide[2];
  uint8_t *const __restrict sa = sample[0], *const __restrict sb = sample[1], *const __restrict sc = sample[2];
#pragma clang loop vectorize_width(8) interleave(disable)
  for (int i = 0; i < count; ++i) {
    const int16_t red = rgba[4 * i], green = rgba[4 * i + 1], blue = rgba[4 * i + 2];
    const int16_t co = red - blue, t = blue + int16_t(co >> 1), cg = green - t, y = t + int16_t(cg >> 1);   // ycgco_re()
    const uint16_t u = cg + 512, v = co + 512;
    a[i] = y; b[i] = u; c[i] = v;
    sa[i] = y; sb[i] = u >> 2; sc[i] = v >> 2;
  }
}
static TINY_WASM_SIZE void convert_wide(const uint8_t *rgba, uint16_t *const wide[3], uint8_t *const sample[3], int count) {
  // The 8-bit samples keep the scale of the frame-level content heuristics.
  const int samples = frame_input.samples;
  if (samples == SamplesWideYcgco) { convert_ycgco(rgba, wide, sample, count); return; }
  for (int p = 0; p < (samples == SamplesWideAlpha ? 1 : 3); ++p) {
    const int channel = samples == SamplesWideAlpha ? 3 : (p + 1) % 3;
    for (int i = 0; i < count; ++i) {
      const int value = expand_10bit(rgba[4 * i + channel]);
      wide[p][i] = value;
      sample[p][i] = p ? value >> 2 : rgba[4 * i + channel];
    }
  }
}
#endif

// A row of 4 * groups RGBA pixels -> the coded planes. Colour is BT.601 full range, in 16.16 fixed point.
static TINY_WASM_NOINLINE void convert_bt601(const uint8_t *rgba, uint8_t *const plane[3], int groups) {
  uint8_t *const __restrict luma = plane[0], *const __restrict cb = plane[1], *const __restrict cr = plane[2];
#ifdef __wasm_simd128__
  // Each lane holds one RGBA pixel. The scalar code below in the same integers: products of (red, blue) pairs in
  // 16-bit factors, negated where a factor is 32768.
  for (int i = 0; i < 4 * groups; i += 4) {
    const v128_t pixels = wasm_v128_load(rgba + 4 * i);
    const v128_t red_blue = wasm_v128_and(pixels, wasm_i32x4_splat(0xff00ff));
    const v128_t green = wasm_v128_and(wasm_u32x4_shr(pixels, 8), wasm_i32x4_splat(255));
    const auto plane_sample = [&](int by_green, int by_red, int by_blue, int offset) {   // offset - (red, blue) + green
      return wasm_i32x4_shr(wasm_i32x4_sub(wasm_i32x4_add(wasm_i32x4_mul(green, wasm_i32x4_splat(by_green)), wasm_i32x4_splat(offset)),
                                           wasm_i32x4_dot_i16x8(red_blue, wasm_i32x4_splat((by_red & 65535) | by_blue * 65536))), 16);
    };
    const v128_t y = plane_sample(38470, -19595, -7471, 32768);
    const v128_t u = plane_sample(-21709, 11059, -32768, (128 << 16) + 32768);
    const v128_t v = plane_sample(-27439, -32768, 5329, (128 << 16) + 32768);
    const v128_t samples = wasm_u8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(y, u), wasm_i16x8_narrow_i32x4(v, v));
    wasm_v128_store32_lane(luma + i, samples, 0);
    wasm_v128_store32_lane(cb + i, samples, 1);
    wasm_v128_store32_lane(cr + i, samples, 2);
  }
#else
  for (int i = 0; i < 4 * groups; ++i) {
    const int r = rgba[4 * i], g = rgba[4 * i + 1], b = rgba[4 * i + 2];
    luma[i] = clamp8((19595 * r + 38470 * g + 7471 * b + 32768) >> 16);
    cb[i] = clamp8(((-11059 * r - 21709 * g + 32768 * b + 32768) >> 16) + 128);
    cr[i] = clamp8(((32768 * r - 27439 * g - 5329 * b + 32768) >> 16) + 128);
  }
#endif
}

struct KeptSource {
  int index;
#ifndef TINY_THREE_PRICE
  unsigned opacity;
#endif
  uint8_t rgba[66][4 * 68], plane[3][66][68];
};
// What the frame needs again of its last 16 superblocks: the residuals a lossless one replays (body5.inc), or the loaded
// source of a lossy one, whose second pass finds all of a frame of up to 16 superblocks here.
struct ReplayBlock {
  int x, y;
  int16_t qc[3][64 * 64];
  uint8_t pm[2][64 * 64];
  blk_t bl[BL_COUNT];
  uint8_t split[BL_COUNT];
  uint32_t baseline[SB4][SB4];
};
enum { REPLAY_GROUP = 16 };
static union {
#ifdef TINY_WIDE_LOSSLESS
  ReplayBlock replay[REPLAY_GROUP];
#endif
  KeptSource source[16];
} superblock_store;
static bool keep_source;
static TINY_WASM_SIZE void copy_kept(KeptSource &kept, bool restore) {
  const auto copy = [=](void *slot, void *live, size_t n) TINY_WASM_SIZE { restore ? memcpy(live, slot, n) : memcpy(slot, live, n); };
#ifndef TINY_THREE_PRICE
  copy(&kept.opacity, &window_opacity, sizeof window_opacity);
#endif
  copy(kept.rgba, window_rgba, sizeof window_rgba);
  for (int p = 0; p < 3; ++p) for (int r = 0; r < 66; ++r) copy(kept.plane[p][r], &E.src[p][SBY - 1 + r][SBX - 1], 68);
}

static TINY_WASM_NOINLINE void copy_channel(const uint8_t *rgba, int channel, uint8_t *out, int groups) {
#ifdef __wasm_simd128__
  const v128_t bytes = wasm_i32x4_splat(0x0c080400 + channel * 0x01010101);
  for (int i = 0; i < 4 * groups; i += 4) wasm_v128_store32_lane(out + i, wasm_i8x16_swizzle(wasm_v128_load(rgba + 4 * i), bytes), 0);
#else
  for (int i = 0; i < 4 * groups; ++i) out[i] = rgba[4 * i + channel];
#endif
}
static TINY_WASM_SIZE void convert_row(const uint8_t *rgba, uint8_t *const plane[3], int groups) {
  const int samples = frame_input.samples;
  if (samples == SamplesAlpha) copy_channel(rgba, 3, plane[0], groups);
  else if (samples == SamplesGbr || samples == SamplesGrey) {
    copy_channel(rgba, 1, plane[0], groups);
    for (int p = 1; p < 3; ++p)
      if (samples == SamplesGrey) memset(plane[p], 128, 4 * groups); else copy_channel(rgba, 4 - 2 * p, plane[p], groups);
  } else convert_bt601(rgba, plane, groups);
}

// Loads the superblock at (sb_left, sb_top) into E.src (and wide_source).
static TINY_WASM_SIZE void load_source(SuperblockReader &reader) {
  KeptSource &kept = superblock_store.source[superblock_index() % 16];
  if (keep_source && kept.index == superblock_index()) { copy_kept(kept, true); return; }
  reader.load();
  for (int r = 0; r < 66; ++r) {
    uint8_t *const plane[3] = {&E.src[0][SBY - 1 + r][SBX - 1], &E.src[1][SBY - 1 + r][SBX - 1], &E.src[2][SBY - 1 + r][SBX - 1]};
#ifdef TINY_WIDE_LOSSLESS
    if (g_sample_depth == 10) {
      uint16_t *const wide[3] = {&wide_source[0][SBY - 1 + r][SBX - 1], &wide_source[1][SBY - 1 + r][SBX - 1], &wide_source[2][SBY - 1 + r][SBX - 1]};
      convert_wide(window_rgba[r], wide, plane, 66);
      continue;
    }
#endif
    convert_row(window_rgba[r], plane, 17);
  }
  if (keep_source) { kept.index = superblock_index(); copy_kept(kept, false); }
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10 && sb_top && sb_left + 64 < frame_w) {
    // The source also serves as the reconstruction: prediction reaches 64 pixels past the superblock in the row above.
    uint8_t above[64 * 4], unused[3][64];
    const int x = sb_left + 64, n = frame_w - x < 64 ? frame_w - x : 64;
    frame_input.source->read(frame_input.source->context, x, sb_top - 1, n, 1, above, sizeof above);
    for (int c = n; c < 64; ++c) memcpy(above + 4 * c, above + 4 * (n - 1), 4);
    uint16_t *const wide[3] = {&wide_source[0][SBY - 1][SBX + 64], &wide_source[1][SBY - 1][SBX + 64], &wide_source[2][SBY - 1][SBX + 64]};
    uint8_t *const sample[3] = {unused[0], unused[1], unused[2]};
    convert_wide(above, wide, sample, 64);
  }
#endif
}

// ---- Statistics of the first pass
// Positions first, first + stride, ... below `end`.
static inline int64_t positions(int first, int stride, int end) { return end <= first ? 0 : (end - first + stride - 1) / stride; }

struct FrameStats {
  bool grey;
  int64_t smooth_blocks, blocks;                  // lossless: 4x4 blocks with small but not zero steps
  int64_t chroma, soft, flat, hard;               // |U - 128| + |V - 128|; neighbour steps of 1..3, 0, 48+
  double colours;                                 // distinct colours per 65536 pixels
  int64_t noise_triples, noise_first, noise_second;   // alpha
  int64_t strong_chroma, flat_samples, small_edges, strong_edges, luma_edges;
  int64_t endpoints[3];                           // samples at the ends of their range
  unsigned score_low, score_high; int64_t score_sum;
  float visibility_mean;
};
struct StatsWanted { bool blocks, colours, noise, edges, endpoints, scores, content, visibility; unsigned range_cap;
  int64_t neutral, flat, hard;                    // the photo decision needs `soft` below this chroma, else flat and hard steps up to these
};

// The number of distinct colours grows with the area, near the photo threshold by its 3/4 power (measured on crops of
// 63 map and photo tiles). Counts are taken per 16 superblocks, the area the thresholds were fitted on, and averaged.
struct ColourCounter {
  uint8_t seen[1 << 17];
  unsigned superblocks, distinct; int64_t pixels; double sum, weight;
  void reset() { sum = weight = 0; clear(); }
  void clear() { memset(seen, 0, sizeof seen); superblocks = distinct = 0; pixels = 0; }
  TINY_TP_APART void close() {
    if (!pixels) return;
    const double area = double(pixels) / 65536, quarter = __builtin_sqrt(__builtin_sqrt(area));
    sum += area == 1 ? distinct : distinct * quarter;   // area x (distinct / area^(3/4))
    weight += area;
  }
  TINY_WASM_NOINLINE void add(int w, int h) {
    if (superblocks == 16) { close(); clear(); }
    enum { PLANE = sizeof E.src[0] };
    for (int r = 0; r < h; ++r) for (const uint8_t *p = &E.src[0][SBY + r][SBX], *end = p + w; p < end; ++p) {
      const unsigned v = (p[0] * 0x9E3779B1u ^ p[PLANE] * 0x85EBCA6Bu ^ p[2 * PLANE] * 0xC2B2AE35u) >> 15;
      distinct += !seen[v]; seen[v] = 1;
    }
    ++superblocks; pixels += w * h;
  }
  double mean() { close(); return weight ? sum / weight : 0; }
};
static ColourCounter colour_counter;

#ifndef TINY_THREE_PRICE
// How much an 8x8 cell's luma range counts for a superblock's share of the search, each capped so a few extreme ranges
// cannot dominate the allocation.
static TINY_WASM_SIZE unsigned superblock_score(unsigned range_cap) {
  unsigned score = 0, cells = 0;
  for (int y = 0; y < visible_height(); y += 8) for (int x = 0; x < visible_width(); x += 8, ++cells) {
    uint8_t lo = 255, hi = 0;
    for (int r = 0; r < 8; ++r) for (int c = 0; c < 8; ++c) {
      const uint8_t v = E.src[0][SBY + y + r][SBX + x + c];
      lo = v < lo ? v : lo; hi = v > hi ? v : hi;
    }
    const unsigned range = hi - lo;
    score += range < range_cap ? range : range_cap;
  }
  return score * 64 / cells;
}
#endif
// Lossless samples at the ends of their range, per plane.
static TINY_WASM_SIZE void count_endpoints(int64_t (&count)[3], int w, int h) {
  const auto add = [&](const auto &planes, int maximum) {
    for (int p = 0; p < (E.aux ? 1 : 3); ++p) {
      int n = 0;
      for (int r = SBY; r < SBY + h; ++r) {
        const auto *row = &planes[p][r][SBX];
        for (int c = 0; c < w; ++c) n += (row[c] == 0) | (row[c] == maximum);
      }
      count[p] += n;
    }
  };
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10) { add(wide_source, 1023); return; }
#endif
  add(E.src, 255);
}
#ifndef TINY_THREE_PRICE
static TINY_WASM_SIZE float superblock_visibility(void) {
  const int samples = ((visible_width() + 3) / 4) * ((visible_height() + 3) / 4);
  return window_opacity * (1.0f / (samples * 255 * 255));
}
#endif

#ifdef TINY_THREE_PRICE
// Features and content of recent superblocks. The second pass finds a frame of 16 superblocks here as the first one left
// it; in a larger frame it measures them again. The results are the same.
enum { MEASURED = 16 };
static struct { int key; tuning::three_price::Features table; } feature_cache[MEASURED];
static TINY_TP_APART const tuning::three_price::Features &superblock_features(void) {
  const int index = superblock_index();
  auto &slot = feature_cache[index % MEASURED];
  if (slot.key != index) {
    slot.key = index;
    slot.table.compute(&E.src[0][SBY][SBX], &E.src[1][SBY][SBX], &E.src[2][SBY][SBX], FW,
                       visible_width(), visible_height(), sb_left > 0, sb_top > 0);
  }
  return slot.table;
}

// Calibration: the features of an aligned block of the last encoded 256x256 tile (n a power of two, 8 to 64).
extern "C" void tiny_tp_block_features(int x, int y, int n, int32_t *out) {
  feature_cache[(y >> 6) * 4 + (x >> 6)].table.block(x & 63, y & 63, n, out);
}

// Local content looks at the 3x3 superblocks around each one. Raw measurements are kept for four rows: all of a frame up to
// 256 pixels high from the first pass; in a higher one the second pass measures again, one row ahead.
enum { CONTENT_ROWS = 4 };
static tuning::RawContent raw_content[CONTENT_ROWS][MAX_FRAME_WIDTH / 64];
static void measure_content(void) {
  const uint8_t *const plane[3] = {&E.src[0][SBY][SBX], &E.src[1][SBY][SBX], &E.src[2][SBY][SBX]};
  tuning::measure_superblock(plane, FW, visible_width(), visible_height(), raw_content[sb_top / 64 % CONTENT_ROWS][sb_left / 64]);
}
static SuperblockReader ahead_reader;
// Content of the superblock about to be coded; call before loading it.
static TINY_WASM_SIZE tuning::LocalContent superblock_content(void) {
  const int left = sb_left, top = sb_top, column = left / 64, row = top / 64;
  if (left == 0 && sb_rows() > CONTENT_ROWS) {
    for (sb_top = top ? top + 64 : 0; sb_top <= top + 64 && sb_top < frame_h; sb_top += 64)
      for (sb_left = 0; sb_left < frame_w; sb_left += 64) { load_source(ahead_reader); measure_content(); }
    sb_left = left; sb_top = top;
  }
  const tuning::RawContent *near[9];
  int count = 0;
  for (int y = row - 1; y <= row + 1; ++y) for (int x = column - 1; x <= column + 1; ++x)
    if (x >= 0 && y >= 0 && x < sb_columns() && y < sb_rows()) near[count++] = &raw_content[y % CONTENT_ROWS][x];
  return tuning::local_content(raw_content[row % CONTENT_ROWS][column], near, count);
}
#endif

static SuperblockReader frame_reader;
#ifdef TINY_THREE_PRICE
// Replaces the superblock's full chroma, which the statistics want, by the samples that are coded, at the plane's top left
// corner. (-1, 5, 5, -1) / 8 in each halved direction: decoders interpolate between the samples, and this loses less to that
// than the mean of two pixels does. A pixel is read before a sample takes its place.
static TINY_WASM_SIZE void subsample_source(void) {
  typedef int16_t v8s __attribute__((vector_size(16))); typedef uint16_t v8u __attribute__((vector_size(16), aligned(1))); typedef uint8_t v8b_t __attribute__((vector_size(8)));
  const int shift = 3 + 3 * ss_y; const int16_t half = int16_t(1 << (shift - 1));
  for (int p = 1; p < 3; ++p) for (int r = 0; r < 64 >> ss_y; ++r) for (int c = 0; c < 32; c += 8) {
    const auto row = [&](int i) {   // eight sums: each 16-bit lane holds a sample and its right neighbour
      const uint8_t *from = &E.src[p][SBY + (r << ss_y) + i][SBX + 2 * c - 1];
      const v8u a = *(const v8u *)from, b = *(const v8u *)(from + 2);
      return (v8s)(5 * ((a >> 8) + (b & 255)) - (a & 255) - (b >> 8));
    };
    v8s sum = row(0);
    if (ss_y) sum = 5 * (sum + row(1)) - row(-1) - row(2);
    sum = (sum + half) >> shift;
    sum &= sum > 0; v8s over = sum > 255; sum = (sum & ~over) | (over & 255);
    const auto bytes = __builtin_convertvector(sum, v8b_t);
    memcpy(&E.src[p][SBY + r][SBX + c], &bytes, 8);
  }
}
#endif

static TINY_WASM_NOINLINE int chroma_deviation(const uint8_t (*plane)[FW], int w, int h) {
  int sum = 0;
  for (int r = SBY; r < SBY + h; ++r) {
    uint16_t row = 0;
#pragma clang loop interleave(disable)
    for (int c = SBX; c < SBX + w; ++c) row += uint8_t(plane[r][c] > 128 ? plane[r][c] - 128 : 128 - plane[r][c]);
    sum += row;
  }
  return sum;
}
// Luma steps from each of the superblock's first w x h samples to the one `step` further.
static TINY_WASM_NOINLINE void count_steps(FrameStats &s, int step, int w, int h) {
  int soft = 0, flat = 0, hard = 0;
  for (int r = 0; r < h; ++r) {
    const uint8_t *a = &E.src[0][SBY + r][SBX], *b = a + step;
    uint8_t row_soft = 0, row_flat = 0, row_hard = 0;   // at most 64 each
#pragma clang loop interleave(disable)
    for (int c = 0; c < w; ++c) {
      const uint8_t d = a[c] > b[c] ? a[c] - b[c] : b[c] - a[c];
      row_soft += uint8_t(d - 1) < 3; row_flat += d == 0; row_hard += d >= 48;
    }
    soft += row_soft; flat += row_flat; hard += row_hard;
  }
  s.soft += soft; s.flat += flat; s.hard += hard;
}

// The first pass. Calls each(stats) for every superblock while it is loaded.
template<class Each>
static TINY_WASM_SIZE void measure_frame(FrameStats &s, const StatsWanted &want, const Each &each) {
  s = {};
  s.grey = true;
  if (want.colours) colour_counter.reset();
  keep_source = !E.lossless && sb_columns() * sb_rows() <= 16;
  if (keep_source) for (auto &kept : superblock_store.source) kept.index = -1;
#ifdef TINY_THREE_PRICE
  if (want.content) for (auto &slot : feature_cache) slot.key = -1;
#endif
  for (sb_top = 0; sb_top < frame_h; sb_top += 64) for (sb_left = 0; sb_left < frame_w; sb_left += 64) {
    load_source(frame_reader);
    const int w = visible_width(), h = visible_height();
    const auto &src = E.src;
    // Neighbours one step right and down exist inside the frame only.
    const int across = sb_left + w < frame_w ? w : w - 1, down = sb_top + h < frame_h ? h : h - 1;
    if (!E.aux) {
      const int chroma = chroma_deviation(src[1], w, h) + chroma_deviation(src[2], w, h);
      s.grey &= !chroma;
      s.chroma += chroma;
    }
    if (want.blocks && (w & h) == 64 && uniform(&src[0][SBY - 1][SBX - 1], 64, 65) && uniform(&src[0][SBY - 1][SBX], 64, 65))
      s.blocks += (sb_top ? 16 : 15) * (sb_left ? 16 : 15);
    else if (want.blocks) for (int y = sb_top ? 0 : 4; y < h; y += 4) for (int x = sb_left ? 0 : 4; x < w; x += 4) {
      int mx = 0;
      for (int r = -1; r < 4; r++) for (int c = -1; c < 4; c++) {
        const int v = src[0][SBY + y + r][SBX + x + c];
        if (c < 3) { int d = abs(src[0][SBY + y + r][SBX + x + c + 1] - v); if (d > mx) mx = d; }
        if (r < 3) { int d = abs(src[0][SBY + y + r + 1][SBX + x + c] - v); if (d > mx) mx = d; }
      }
      s.smooth_blocks += mx > 0 && mx < E.settings->fis;
      ++s.blocks;
    }
    if (want.colours) {
      colour_counter.add(w, h);
      if (s.chroma < want.neutral || (s.flat < want.flat && s.hard < want.hard)) {
        count_steps(s, 1, across, h);
        count_steps(s, FW, w, down);
      }
    }
    if (want.noise) for (int y = 1; y < down; y += 2) for (int x = 1; x < across; x += 2) {
      const uint8_t *p = &src[0][SBY + y][SBX + x];
      const int a = *p;
      if (a == 0 || a == 255) continue;
      for (int axis = 0; axis < 2; ++axis) {
        const int b = p[axis ? -FW : -1], c = p[axis ? FW : 1];
        if (b == 0 || b == 255 || c == 0 || c == 255) continue;
        ++s.noise_triples;
        s.noise_first += abs(a - b) + abs(a - c);
        s.noise_second += abs(b + c - 2 * a);
      }
    }
    if (want.edges) for (int y = SBY + 1; y < SBY + h; y += 4) for (int x = SBX + 1; x < SBX + w; x += 4) {
      const int l = src[0][y][x], dx = abs(l - src[0][y][x - 1]), dy = abs(l - src[0][y - 1][x]);
      s.luma_edges += (dx >= 16) + (dy >= 16);
#ifndef TINY_THREE_PRICE   // only the ordinary build places its search by these
      const int u = src[1][y][x], v = src[2][y][x], edge = dx > dy ? dx : dy;
      s.strong_chroma += abs(src[1][y][x + 1] - u) + abs(src[2][y][x + 1] - v) > 24;
      s.strong_chroma += abs(src[1][y + 1][x] - u) + abs(src[2][y + 1][x] - v) > 24;
      s.flat_samples += edge == 0;
      s.small_edges += edge > 3 && edge < 20;
      s.strong_edges += edge >= 28;
#endif
    }
    if (want.endpoints) count_endpoints(s.endpoints, w, h);
#ifndef TINY_THREE_PRICE   // only the ordinary build places its search by these
    if (want.scores) {
      const unsigned score = superblock_score(want.range_cap);
      if (superblock_index() == 0 || score < s.score_low) s.score_low = score;
      if (score > s.score_high) s.score_high = score;
      s.score_sum += score;
    }
    if (want.visibility) s.visibility_mean += superblock_visibility();
#else
    if (want.content) measure_content();
#endif
    each();
  }
  if (want.colours) s.colours = colour_counter.mean();
#ifndef TINY_THREE_PRICE
  s.visibility_mean /= sb_columns() * sb_rows();
#endif
}
// ================================================================ partition decision

static int part_ctx_dec(int x, int y, int lvl) {
  int x4 = x >> 2, y4 = y >> 2;
  int ab = has_above(y) && level_above(mi_lvl[y4 - 1][x4]) < lvl, lf = has_left(x) && level_left(mi_lvl[y4][x4 - 1]) < lvl;
  return (lvl - 1) * 4 + lf * 2 + ab;
}
static void set_lvl(int x, int y, int n, int lvl) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) mi_lvl[(y >> 2) + r][(x >> 2) + c] = lvl;
}

static int coarse_ok(int x, int y, int n) {
  int mn = 255, mx = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int v = E.src[0][y + r][x + c]; if (v < mn) mn = v; if (v > mx) mx = v; }
#ifdef TINY_THREE_PRICE
  tp_whole_trial.range = mx - mn;
#endif
  if (mx - mn <= E.settings->rng) return 1;
#ifdef TINY_THREE_PRICE
  // A 32x32 block whose luma spans 2.5 quantiser steps leaves few coefficients, a smaller block one that spans 3: one
  // transform is the likely winner.
  if (!E.lossless && !E.aux && n <= 32 && 16 * (mx - mn) <= (n == 32 ? 5 : 6) * E.acq) return 1;
  int nu = tp_blocks.active && !concentrated_palette_sample(0, x, y, n, TP_PALETTE_COVERAGE) ? 0 : pal_prep(0, x, y, n);
  return nu >= 2 && nu <= E.settings->pnu;
#else
  int nu = pal_prep(0, x, y, n);
  return nu >= 2 && nu <= (g_lowcol || !E.settings->pnl ? E.settings->pnu : 10);   // pnl: the 16-value whole-block try only pays on palette-quantised tiles
#endif
}

// Stop gate (g_sge): a block whose smooth source areas would keep visible error in the unsplit result must be searched further:
// that error shows as plateaus and stray texture where nothing masks it. Textured areas keep the early stop.
static int stop_gate(int x, int y, int n) {
  if (E.settings->sge <= 0) return 0;
  int b = E.settings->sgb, bb = b * b;
  for (int by = 0; by < n; by += b) for (int bx = 0; bx < n; bx += b) {
    int mn = 255, mx = 0; long se = 0, s1 = 0, s2 = 0, es[3] = {0, 0, 0};
    for (int r = 0; r < b; r++) for (int c = 0; c < b; c++) {
      int v = E.src[0][y + by + r][x + bx + c]; mn = v < mn ? v : mn; mx = v > mx ? v : mx; s1 += v; s2 += v * v;
      for (int p = 0; p < 3; p++) if (stored(p, r, c)) { int d = E.src[p][plane_y(p, y + by + r)][plane_x(p, x + bx + c)] - E.rec[p][plane_y(p, y + by + r)][plane_x(p, x + bx + c)]; se += d * d; es[p] += d; }
    }
    if (mx - mn > E.settings->sgr) continue;
    float e = E.settings->sgd ? (float)(es[0] * es[0] + (es[1] * es[1] + es[2] * es[2]) * (1 << (ss_x + ss_y))) / bb : (float)se;
    float var = ((float)s2 - (float)s1 * s1 / bb) / bb;
    if (e > E.settings->sge * stored_planes() * bb + E.settings->sgf * var * stored_planes() * bb) return 1;
  }
  return 0;
}

static TINY_TP_SIZE float activity(int x, int y, int n) {
#ifdef __wasm_simd128__
  if (n >= 8) return gradient_sums<false>(x, y, n) * 16 / (n * n);
#endif
  int s = 0;
  for (int r = 0; r < n - 1; r++) for (int c = 0; c < n - 1; c++) {
    int v = E.src[0][y + r][x + c];
    s += abs(E.src[0][y + r][x + c + 1] - v) + abs(E.src[0][y + r + 1][x + c] - v);
  }
  return s * 16 / (n * n);          // x16 fixed point mean gradient
}

#ifdef TINY_DEV
#include <time.h>
#include <stdio.h>

static int ncol(int x, int y, int n) {   // distinct RGB colours in a block (n <= 64)
  static uint32_t seen[4096]; int k = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    uint32_t v = E.src[0][y + r][x + c] | E.src[1][y + r][x + c] << 8 | E.src[2][y + r][x + c] << 16, i;
    for (i = 0; i < (uint32_t)k && seen[i] != v; i++) ;
    if (i == (uint32_t)k && k < 4096) seen[k++] = v;
  }
  return k;
}
#endif
// ramp skip (ultra): a 16 px block whose source is mostly a gentle ramp (quiet 3x3 range <= 14 and 1 <= |dx| + |dy| <= 8) with enough range would band as one
// block, so its whole-block try is skipped and only its children are searched. g_rpk = ramp share per 256 px (0 = off), g_rpq = minimum range x 8 / quantiser step.
#ifdef TINY_THREE_PRICE
// Asked only for blocks about to be tried whole. All arithmetic stays in 8 bits, so each loop over a row is a few
// byte vector operations.
static bool ramp_block(int x, int y) {
  enum { n = 16 };
  uint8_t mn[n + 2][n], mx[n + 2][n];   // row-wise 3-pixel min / max of the source; outside the frame the window repeats the edge pixels
  uint8_t ramps[n] = {0}, low[n], high[n];   // per column
  const auto least = [](uint8_t a, uint8_t b) { return a < b ? a : b; };
  const auto most = [](uint8_t a, uint8_t b) { return a > b ? a : b; };
  memset(low, 255, sizeof low); memset(high, 0, sizeof high);
  for (int r = 0; r < n + 2; r++) {
    const uint8_t *s = &E.src[0][y - 1 + r][x - 1];
#pragma clang loop unroll(disable)
    for (int c = 0; c < n; c++) {
      mn[r][c] = least(least(s[c], s[c + 1]), s[c + 2]);
      mx[r][c] = most(most(s[c], s[c + 1]), s[c + 2]);
    }
  }
  for (int r = 0; r < n; r++) {
    const uint8_t *s = &E.src[0][y + r][x - 1], *u = s - FW, *d = s + FW;
#pragma clang loop unroll(disable)
    for (int c = 0; c < n; c++) {
      const uint8_t lo = least(least(mn[r][c], mn[r + 1][c]), mn[r + 2][c]), hi = most(most(mx[r][c], mx[r + 1][c]), mx[r + 2][c]);
      const uint8_t dx = most(s[c], s[c + 2]) - least(s[c], s[c + 2]), dy = most(u[c + 1], d[c + 1]) - least(u[c + 1], d[c + 1]);
      const uint8_t g = least(dx, 9) + least(dy, 9);   // the sum of the differences, exact up to 8
      ramps[c] += (uint8_t(hi - lo) <= 14) & (g >= 1) & (g <= 8);
      low[c] = least(low[c], s[c + 1]); high[c] = most(high[c], s[c + 1]);
    }
  }
  int ramp = 0, lo = 255, hi = 0;
  for (int c = 0; c < n; c++) { ramp += ramps[c]; lo = least(lo, low[c]); hi = most(hi, high[c]); }
  return ramp >= E.settings->rpk && (hi - lo) * 8 >= E.settings->rpq * E.acq;
}
#else
static uint8_t g_rc8[FH / 8][FW / 8], g_mn8[FH / 8][FW / 8], g_mx8[FH / 8][FW / 8];   // per 8x8 cell of the superblock: ramp pixels, source luma min / max
static void ramp_prep(void) {
  // All arithmetic stays in 8 bits, so each loop over a row is a few byte vector operations. Rows and columns -1..64 of the
  // superblock are read; outside the frame the window repeats the edge pixels.
  static uint8_t mn[66][64], mx[66][64];   // row-wise 3-pixel min / max
  const auto least = [](uint8_t a, uint8_t b) { return a < b ? a : b; };
  const auto most = [](uint8_t a, uint8_t b) { return a > b ? a : b; };
  for (int r = 0; r < 66; r++) {
    const uint8_t *s = &E.src[0][SBY - 1 + r][SBX - 1];
#pragma clang loop interleave(disable)
    for (int c = 0; c < 64; c++) {
      mn[r][c] = least(least(s[c], s[c + 1]), s[c + 2]);
      mx[r][c] = most(most(s[c], s[c + 1]), s[c + 2]);
    }
  }
  for (int cy = 0; cy < 8; cy++) {
    uint8_t ramps[64] = {0}, low[64], high[64];   // per column of the cell row
    memset(low, 255, sizeof low); memset(high, 0, sizeof high);
    for (int r = 8 * cy; r < 8 * cy + 8; r++) {
      const uint8_t *s = &E.src[0][SBY + r][SBX - 1], *u = s - FW, *d = s + FW;
#pragma clang loop interleave(disable)
      for (int c = 0; c < 64; c++) {
        const uint8_t lo = least(least(mn[r][c], mn[r + 1][c]), mn[r + 2][c]), hi = most(most(mx[r][c], mx[r + 1][c]), mx[r + 2][c]);
        const uint8_t dx = most(s[c], s[c + 2]) - least(s[c], s[c + 2]), dy = most(u[c + 1], d[c + 1]) - least(u[c + 1], d[c + 1]);
        const uint8_t g = least(dx, 9) + least(dy, 9);   // the sum of the differences, exact up to 8
        ramps[c] += (uint8_t(hi - lo) <= 14) & (g >= 1) & (g <= 8);
        low[c] = least(low[c], s[c + 1]); high[c] = most(high[c], s[c + 1]);
      }
    }
    for (int cx = 0; cx < 8; cx++) {
      uint8_t a = 0, lo = 255, hi = 0;
#pragma clang loop vectorize(disable) unroll(disable)
      for (int c = 8 * cx; c < 8 * cx + 8; c++) { a += ramps[c]; lo = least(lo, low[c]); hi = most(hi, high[c]); }
      const int y = SBY / 8 + cy, x = SBX / 8 + cx;
      g_rc8[y][x] = a; g_mn8[y][x] = lo; g_mx8[y][x] = hi;
    }
  }
}
#endif
#ifndef TINY_THREE_PRICE
// Fine luma steps can favor four intra leaves over one palette.
static int lossless_ramp_split(int x, int y) {
  int fine = 0, sharp = 0;
  for (int r = 0; r < 7; r += 2) {
    for (int c = 0; c < 7; c += 2) {
      const int value = E.src[0][y + r][x + c];
      const int down = abs(value - E.src[0][y + r + 1][x + c]);
      const int right = abs(value - E.src[0][y + r][x + c + 1]);
      fine += (down > 0 && down <= 8) + (right > 0 && right <= 8);
      sharp += (down > 24) + (right > 24);
    }
  }
  return fine >= 12 && sharp <= 4;
}
#endif

static float decide(int x, int y, int lvl);
#ifdef TP_SPLIT_LOG
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>
struct SplitLog { int x, y, lvl; bool copy, stopped; float cost, error, result; int64_t own, work; int extra[4]; };
static SplitLog split_log = {0, 0, -1};
#endif
static uint32_t search_draw(int x, int y, int lvl);
#ifdef TINY_THREE_PRICE
// A block already coded as four 8x8 leaves, tried as one 16x16 block with four 8x8 luma transforms: chroma gets
// one 16x16 transform and the modes are sent once. This is the shape of a chroma-subsampled JPEG macroblock,
// whose chroma an 8x8 transform cannot follow. Leaves that share a non-directional mode predict the same way
// inside the larger block, so their luma stays as it is; otherwise it is coded again with the commonest such
// mode. Returns the cost. Luma and chroma reconstruction and coefficients, and the block, may be overwritten.
static float eval_merged(int x, int y, int lvl, float split_cost, float none_cost) {
  const float limit = split_cost - none_cost;
  const int n = 4 << lvl, h = n >> 1;
  const blk_t *leaf[4];
  int votes[13] = {0};
  float luma = 0;
  for (int i = 0; i < 4; ++i) {
    const int cx = x + (i & 1) * h, cy = y + (i >> 1) * h, at = bl_index(lvl - 1, cx, cy);
    leaf[i] = &E.bl[at];
    if (E.split[at] || leaf[i]->pn[0]) return 1e30f;
    luma += leaf[i]->luma_cost;
    if (!is_directional(leaf[i]->ymode)) ++votes[leaf[i]->ymode];
  }
  int mode = DC_PRED;
  for (int m = 9; m < 13; ++m) if (votes[m] > votes[mode]) mode = m;
  if (!votes[mode]) return 1e30f;
  blk_t merged = {0};
  merged.ymode = mode; merged.txsp = 1; merged.uvmode = DC_PRED;
  float cost = E.lambda * mode_bits(x, y, n, &merged) * (1.0f / 256);
  const float offered = (limit - cost - luma) / (8 * E.lambda);
  if (offered <= 0) return 1e30f;
  bool same = true;
  for (int i = 0; i < 4; ++i) same = same && !leaf[i]->txsp && leaf[i]->ymode == mode;
  PricedTrial &trial = tp_merge_trial[!same];
  if (!trial.pays(offered, x, y, lvl)) return 1e30f;
  const uint64_t start = tp_work;
  // Rejected offers leave the children untouched. A losing trial writes the chroma palette map, and the luma if it
  // coded that again.
  static uint8_t recon[16 * 16];
  static int16_t levels[16 * 16];
  static uint8_t map[16 * 16];   // the leaves' chroma palette indices
  if (!same) {
    for (int r = 0; r < n; ++r) memcpy(&recon[r * n], &E.rec[0][y + r][x], n);
    memcpy(levels, qcoef(0, x, y), sizeof levels);
  }
  keep_palette_map(map, 1, x, y, n, false);
  blk_t *b = &E.bl[bl_index(lvl, x, y)];
  const blk_t own = *b;
  for (int i = 0; i < 4; ++i) {
    const int cx = x + (i & 1) * h, cy = y + (i >> 1) * h;
    if (same) { cost += leaf[i]->luma_cost; merged.eob4[i] = leaf[i]->eob[0]; merged.tt4[i] = leaf[i]->txtype; }
    else if (cost < limit) {
      uint8_t pr[64]; int eob, type;
      if (mode == DC_PRED) predict_dc(0, cx, cy, h, pr);
      else predict(0, cx, cy, h, mode, 0, pr);
      cost += code_plane(0, cx, cy, h, pr, qcoef(0, cx, cy), &eob, &type, mode, 0, 0);
      merged.eob4[i] = eob; merged.tt4[i] = type;
    }
    merged.eob[0] |= merged.eob4[i];
  }
  if (cost < limit) {
    *b = merged;
    const float merge[3] = {cost, none_cost, split_cost};
    cost += eval_chroma(x, y, lvl, b, merge);
    b->skip = b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0;
  }
  trial.learn(offered, (limit - cost) / (8 * E.lambda), start);
  if (cost + none_cost >= split_cost) {
    *b = own;
    keep_palette_map(map, 1, x, y, n, true);
    if (!same) {
      for (int r = 0; r < n; ++r) memcpy(&E.rec[0][y + r][x], &recon[r * n], n);
      memcpy(qcoef(0, x, y), levels, sizeof levels);
    }
  }
  return cost;
}
#endif
// Largest error a skipped block may have for its split to go untried: the setting's level, and never less
// than a fifth of a quantizer step, so it keeps its meaning when the steps are coarse.
static inline int accurate_error() {
#ifdef TINY_THREE_PRICE
  const int in_steps = E.acq / 40;   // acq: eighths of a level
  return in_steps > E.settings->et ? in_steps : E.settings->et;
#else
  return E.settings->et;
#endif
}
#ifdef TINY_THREE_PRICE
// Whether an error too small to see one by one leaves something to code: a mean, over the block or a quarter of it, that a
// DC coefficient of that size would carry (half a step or more). A flat sky three levels off is not accurate.
static TINY_WASM_NOINLINE TINY_WASM_SIZE bool offset_left(int x, int y, int n) {
  const int h = n >> 1;
  for (int p = 0; p < (E.mono ? 1 : 3); ++p) {
    int all = 0; WK(sad_px, n * n);
    for (int q = 0; q < 4; ++q) {
      const int bx = x + (q & 1) * h, by = y + (q >> 1) * h; int sum = 0;
      for (int r = 0; r < h; ++r) for (int c = 0; c < h; ++c) sum += E.src[p][by + r][bx + c] - E.rec[p][by + r][bx + c];
      if (16 * abs(sum) >= E.dcq * h) return true;
      all += sum;
    }
    if (16 * abs(all) >= E.dcq * n) return true;
  }
  return false;
}
#endif
#ifdef TINY_THREE_PRICE
#include "whole64.inc"
#endif
#ifdef TINY_THREE_PRICE
// What the blocks so far cost against the forecast, in sixteenths of an octave: a content it misjudges, it misjudges throughout.
static struct {
  int forecast; float sum, count;
  TINY_TP_SIZE TINY_TP_APART void learn(float bytes) {
    const int e = tuning::three_price::log2_16(uint64_t(bytes * 16) + 1) - 64 - forecast;
    sum = sum * 0.9f + float(e < -64 ? -64 : e > 64 ? 64 : e); count = count * 0.9f + 1;
  }
  int correction() const { return int(sum / (count + 1)); }
} whole64_level;
static bool whole64_done;       // the 64x64 block at hand was searched whole before its quarters
static float whole64_planned;   // the work the plan expects of it, with the option chosen for it
static float whole64_first(int x, int y, int range, bool wanted);
static float search_whole64(int x, int y, float limit, float bytes);
static float finish_leaf64(int x, int y, float cost);
#endif
static TINY_WASM_SIZE float decide_block(int x, int y, int lvl) {
  int n = 4 << lvl, idx = bl_index(lvl, x, y);
#ifdef TINY_CPP_FEEDBACK
  bool floor_split_bought = false;
#ifdef TINY_THREE_PRICE
  constexpr bool minimum_eight = false;   // the price, not a quality window, decides what splits
#else
  const bool minimum_eight = E.budget_floor &&
      E.quality >= 54 && E.quality <= 66;
#endif
#endif
  int try_none;
#ifdef TINY_THREE_PRICE
  bool whole = false;   // tried whole as a priced trial
  PricedTrial *palette = NULL;
#endif
  if (E.lossless) {
#ifndef TINY_THREE_PRICE
    try_none = lvl == 0 || pal_prep(0, x, y, n) > 0;
#else
    // Beyond 8 colours a palette leaves pixels out, which are coded too: a trial with a price. If it is not bought,
    // counting stops at the ninth colour.
    if (lvl) palette = &tp_approximate_palette[lvl > 1];
    exact_palettes_only = palette && !palette->pays(1, x, y, lvl);
    const int colours = lvl ? pal_prep(0, x, y, n) : 1;
    try_none = colours > 0;
    if (colours <= 8) palette = NULL;
#endif
  } else {
#ifdef TINY_THREE_PRICE
    try_none = lvl <= E.settings->ml || lvl < (tp_blocks.active && !E.aux ? 2 : E.settings->cl) || coarse_ok(x, y, n);
#else
    try_none = lvl <= E.settings->ml || lvl < (PH(ph_part) ? 2 : E.settings->cl) || coarse_ok(x, y, n);
#endif
    if (lvl == 3 && E.settings->a32 > 0 && !try_none && activity(x, y, n) <= E.settings->a32 * 16) try_none = 1;
#ifdef TINY_CPP_FEEDBACK
    if (!try_none && lvl == 3 && E.spare_parent_trials && !E.block_work_limited &&
        activity(x, y, n) <= 2 * E.acq) {
      const double area = n * n;
      const double trial_work = tuning::operation_work(24 * area, 3 * area, tuning::tile_work_mix);
      if (candidate_affordable(trial_work)) {
        --E.spare_parent_trials;
        try_none = 1;
      }
    }
#endif
    if (try_none && lvl >= E.settings->al && lvl > E.settings->ml && activity(x, y, n) > E.settings->a2 * 16) try_none = 0;
#ifdef TINY_THREE_PRICE
    if (E.settings->rpk > 0 && lvl == 2 && try_none && lvl > E.settings->ml && ramp_block(x, y)) try_none = 0;
    else if (lvl == 2 && !try_none && tp_blocks.active && tp_whole_trial.pays(x, y) && !(E.settings->rpk > 0 && ramp_block(x, y)))
      whole = try_none = 1;
#else
    if (E.settings->rpk > 0 && lvl == 2 && try_none && lvl > E.settings->ml) {   // ramp skip: no whole-block try on a ramp-heavy 16 px block
      int rc = 0, lo = 255, hi = 0;
      for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) { int cy = (y >> 3) + i, cx = (x >> 3) + j; rc += g_rc8[cy][cx]; lo = g_mn8[cy][cx] < lo ? g_mn8[cy][cx] : lo; hi = g_mx8[cy][cx] > hi ? g_mx8[cy][cx] : hi; }
      rc = rc * 256 / (n * n);
      if (rc >= E.settings->rpk && (hi - lo) * 8 >= E.settings->rpq * E.acq) try_none = 0;
    }
#endif
  }
#ifdef TINY_CPP_FEEDBACK
  if (minimum_eight && lvl == 1) try_none = 1;
#endif
#ifdef TINY_THREE_PRICE
  const uint64_t tp_eval_start = tp_work, tp_palette_start = tp_palette_work;
  for (auto &step : tp_palette_returns) for (auto &size : step) size.block = 0;
#endif
#ifdef TINY_THREE_PRICE
  const float bytes64 = lvl == 4 && tp_blocks.active && !E.lossless && !E.aux ? whole64_first(x, y, tp_whole_trial.range, try_none) : 0;
  const bool whole64 = bytes64 > 0;
  if (whole64) try_none = 1;
  if (lvl == 4) whole64_done = whole64;
  float jn = !try_none ? 1e30f : E.lossless ? eval_ll(x, y, lvl) : whole64 ? search_whole64(x, y, 1e30f, bytes64) : eval_leaf(x, y, lvl);
  if (lvl == 4 && try_none && !whole64 && tp_blocks.active && !E.lossless && !E.aux) jn = finish_leaf64(x, y, jn);
  if (whole64) whole64_level.learn(jn / (8 * E.lambda));
#else
  float jn = try_none ? (E.lossless ? eval_ll(x, y, lvl) : eval_leaf(x, y, lvl)) : 1e30f;
#endif
#ifdef TINY_THREE_PRICE
  // The forecast of a split's work scales with this. A palette the whole block tried says nothing about the children's work.
  const int64_t tp_own_work = int64_t((tp_work - tp_eval_start - (tp_palette_work - tp_palette_start)) >> 12);
  if (whole) tp_whole_trial.tried(tp_own_work);
#endif
  const int bad_alpha_parent = try_none && alpha_constrained(0) &&
      alpha_endpoint_errors(x, y, n, &E.rec[0][y][x], FW);
#ifdef TINY_CPP_FEEDBACK
  if (minimum_eight && lvl == 1 && try_none) {
    const blk_t &parent = E.bl[idx];
    // When luma already has four separate transforms, preserve a
    // joint chroma palette or CfL predictor over the 8x8 block.
    if (!E.block_work_limited && (parent.pn[0] || parent.pn[1])) {
#ifndef TINY_THREE_PRICE   // there the block's option decides, and no deadline is set
      // Reserve the scheduled share for the unvisited 8x8 cells in the
      // superblock. Only already-available work can buy the four children.
      const unsigned bx = sb_x(x) / 8, by = sb_y(y) / 8;
      unsigned order = 0;
      for (unsigned bit = 0; bit < 3; ++bit)
        order |= (((bx >> bit) & 1) | (((by >> bit) & 1) << 1)) << (2 * bit);
      const double reserve = E.superblock_work_allowance * (63 - order) / 64;
      const double trial_work = tuning::operation_work(1152, 640, tuning::tile_work_mix);
      if (measured_work(tuning::tile_work_mix) + reserve + trial_work <= E.block_work_deadline)
#endif
      {
        const int bits = mode_bits(x, y, n, &parent);
        constexpr int minimum_bits = 64;
        floor_split_bought = bits > minimum_bits * 256;
      }
    }
    // An 8x8 floor can preserve a shared chroma prediction. Give the
    // luma partition its own choice when the block has no chroma signal.
    bool neutral_chroma = E.mono;
    if (!E.mono && !parent.pn[1] &&
        !parent.eob[1] && !parent.eob[2] && parent.uvmode == DC_PRED) {
      neutral_chroma = true;
      for (int r = 0; r < n && neutral_chroma; ++r)
        for (int c = 0; c < n; ++c)
          if (E.src[1][y + r][x + c] != 128 || E.src[2][y + r][x + c] != 128) {
            neutral_chroma = false;
            break;
          }
    }
    if (!neutral_chroma && !floor_split_bought) {
      E.split[idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
  if (lvl == 0 || (lvl <= (E.lossless ? 0 : E.settings->ml) && !bad_alpha_parent)) { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; }
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_THREE_PRICE)
  if (lvl == 1 && try_none && !E.mono && E.block_work_limited && E.quality <= 44) {
    // After using the allocation, keep the 8x8 parent while preserving
    // its independently selected split transform.
    E.split[idx] = 0;
    set_lvl(x, y, n, lvl);
    return jn;
  }
#endif
#ifdef TINY_THREE_PRICE
  const bool exact_split = E.lossless && lvl == 1 && jn < 1e29f;   // four 4x4 leaves instead of an 8x8 palette
  PricedTrial &split_trial = tp_exact_split[trial_class(exact_split ? 26 - __builtin_clz(unsigned(jn) | 1) : 0)];
  float lasts = 1;   // of what the split saves: half when a palette around the block is about to win, nothing when it is far ahead
  if (exact_split) {
    const auto &race = tp_race[2];
    if (race.whole > 0) lasts = race.sum + jn * 0.9f >= race.whole ? 0 : (race.sum + jn) * 4 > race.whole * (race.child + 1) ? 0.5f : 1;
  }
  if (exact_split && !split_trial.pays(lasts * jn / (8 * E.lambda), x, y, lvl, true)) {
    E.split[idx] = 0;
    set_lvl(x, y, n, lvl);
    return jn;
  }
#else
  if (E.lossless && lvl == 1 && jn < 1e29f) {
    const int stop_for_tile = E.settings->llsf && !g_llsm;
    const int check_local_ramp = stop_for_tile && g_sample_depth > 8 && !E.aux &&
        jn >= 120 && !E.bl[idx].skip && lossless_ramp_split(x, y);
    bool try_palette_split = false;
#ifdef TINY_WIDE_LOSSLESS
    const blk_t *parent = &E.bl[idx];
    // A costly 8x8 palette can lose to four intra blocks, including 4x4 CfL.
    // Tiles with a small source palette rarely repay the extra search.
    try_palette_split = explicit_lossless_search && !E.aux && !E.mono && !g_lowcol &&
        jn >= 120 && !parent->skip && (parent->pn[0] || parent->pn[1]);
#endif
    if (!try_palette_split && (jn < E.settings->lls || (stop_for_tile && !check_local_ramp))) {
      E.split[idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
  // accurate skip block: stop. Not for palette blocks: a palette is accurate almost by construction but its colour map can
  // cost far more than the split (flat areas with a few stray pixels or faint lines: up to 2x the bytes at equal PSNR).
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
  if (!E.lossless && try_none && !bad_alpha_parent) { blk_t *bb = &E.bl[idx]; if (E.settings->et > 0 && bb->skip && E.last_sse <= accurate_error() && !bb->pn[0] && !bb->pn[1]
#ifdef TINY_THREE_PRICE
      && !offset_left(x, y, n)
#endif
      ) { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; } }
#ifdef TINY_CPP_FEEDBACK
  const bool check_palette_rate = try_none && lvl == 2 && E.split_probe_share > 0 &&
      (E.bl[idx].pn[0] || E.bl[idx].pn[1]) &&
      dith(E.split_probe_share, x, y, lvl);
  auto child_search = ChildTransformSearch::Normal;
  const auto can_stop = [&](long sse, float cutoff_distance = 0, float unsplit_bpp = 0) {
    if (E.block_work_limited) {
      // Retain only the near-cutoff split when its parent is already
      // expensive. The reduced transform search still prices the children.
      if (lvl == 2 &&
          cutoff_distance <= 0.75f && unsplit_bpp >= 1.25f) {
        child_search = ChildTransformSearch::BestMode;
        return false;
      }
      return true;
    }
    // Check costly parents near the learned cutoff with one transform
    // mode per child. The fixed stop gate supplies no learned score.
    if (lvl == 2 && cutoff_distance <= E.split_score_margin && unsplit_bpp >= 1.25f) {
      child_search = ChildTransformSearch::BestMode;
      return false;
    }
    // Keep the partition and its child transform searches together if the
    // unsplit palette already costs roughly a bit per pixel.
    if (check_palette_rate && jn - sse >= E.lambda * n * n * 0.9f) {
      child_search = ChildTransformSearch::PolicyModes;
      return false;
    }
    return true;
  };
#endif
  const int block_local_stop = E.settings->sm == 2;
  const int photo_stop = !block_local_stop && PH(ph_part);
#ifdef TINY_THREE_PRICE
  const bool priced_split = tp_blocks.active && try_none && !bad_alpha_parent && E.lambda > 0 && tp_own_work > 0;
#endif
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
#ifdef TINY_THREE_PRICE
  // These stops know no price and take the image for a photograph or a map. The measured, priced stop below decides alone;
  // they remain for a forced configuration (calibration).
  if (tp_force >= 0) {
#endif
  if (!E.lossless && try_none && !bad_alpha_parent && lvl == (photo_stop ? 1 : 2) &&
      (photo_stop ? E.settings->smp > -50 : E.settings->sm)) {
    int h = n >> 1; long se = 0, qx = 0; float qmu[4], mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h; long qs = 0; float m = 0;
      for (int r = 0; r < h; r++) for (int c = 0; c < h; c++) {
        int v = E.src[0][oy + r][ox + c]; m += v; var += (float)v * v;
#ifndef TINY_THREE_PRICE
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + c] - E.rec[p][oy + r][ox + c]; qs += d * d; }
#endif
      }
#ifdef TINY_THREE_PRICE
      for (int p = 0; p < 3; p++) for (int r = 0; r < h >> shift_y(p); r++) for (int c = 0; c < h >> shift_x(p); c++) { int d = E.src[p][plane_y(p, oy) + r][plane_x(p, ox) + c] - E.rec[p][plane_y(p, oy) + r][plane_x(p, ox) + c]; qs += d * d; }
#endif
      qmu[i] = m / (h * h); mu += m; se += qs; qx = qs > qx ? qs : qx;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    float q = (float)E.acq * (1.0f / 8);
    float f[6] = {se / (q * q * n * n * stored_planes() / 12.0f), (jn - se) / E.lambda / (n * n), activity(x, y, n), se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0, jn};
    static const float wm[7] = {5.9280f, -0.3580f, -0.4645f, 7.2614f, 3.6878f, 0.5922f, -8.4552f},   // fitted on map tiles
                       wp[7] = {-6.2368f, 1.8480f, -0.1794f, 3.5993f, 3.2912f, 0.1435f, -4.1278f};  // fitted on photo tiles
    const float *w = photo_stop ? wp : wm;
    float sc = w[6]; for (int i = 0; i < 6; i++) sc += w[i] * 0.6931f * flog2(1 + (f[i] < 0 ? -f[i] : f[i]));
    const float cutoff = photo_stop ? E.settings->smp :
#ifndef TINY_THREE_PRICE
                         !block_local_stop && g_lowcol ? E.settings->sml :
#endif
                         E.settings->smt;
    if (sc < cutoff && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se, cutoff - sc, f[1])
#endif
    ) {
      { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; }
    }
  }
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
  if (!E.lossless && !photo_stop && try_none && !bad_alpha_parent && lvl >= 1 && lvl <= E.settings->spl && (lvl == 1 ? E.settings->sp8 : E.settings->sp) && (lvl != 2 || !E.settings->sm)) {     // good-enough block: do not search smaller partitions
    long se = 0;
    for (int p = 0; p < 3; p++) for (int r = 0; r < n >> shift_y(p); r++) for (int c = 0; c < n >> shift_x(p); c++) { int d = E.src[p][plane_y(p, y) + r][plane_x(p, x) + c] - E.rec[p][plane_y(p, y) + r][plane_x(p, x) + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    if ((float)se * 100.0f <= (lvl == 1 ? E.settings->sp8 : E.settings->sp) * q * q * (n * n) * stored_planes() / 12.0f && (E.settings->spm <= 0 || E.last_sse <= E.settings->spm * q) && (E.settings->spa <= 0 || activity(x, y, n) <= E.settings->spa * 16) && (E.settings->spr <= 0 || lvl == 1 || jn - (float)se <= E.settings->spr * E.lambda * (n * n)) && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se)
#endif
    ) {
      { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; }
    }
  }
#ifdef TINY_THREE_PRICE
  }
#endif
  int pc = part_ctx_dec(x, y, lvl), nsym = lvl == 1 ? 4 : 10;
  sink_t k = {0, 0};
  S(&k, E.mc.partition[pc], 0, nsym);
  jn += E.lambda * k.cost / 256.0f;
#ifdef TINY_THREE_PRICE
  int64_t tp_split_model_saving = 0, tp_split_model_work = 0; int tp_split_error = 0;
  bool tp_split_tally = false;
  int16_t tp_kind[tuning::three_price::feature_count] = {};
  // Measured split stop (three_price.hpp): stop when saving < mu x work.
  if (priced_split && !E.lossless) {
    namespace tp = tuning::three_price;
    const int64_t cost_q16 = int64_t(jn / (8 * E.lambda) * 65536.0f);
    const int64_t at = tp_blocks.price * tp::dither.q16[search_draw(x, y, lvl) >> (tuning::activation_bits - 6)] >> 16;
    int32_t f[tp::feature_count];
    tp_features->block(sb_x(x), sb_y(y), n, f);
    int64_t squares = 0, cells[64] = {}; int32_t quarter[4] = {};
    for (int p = 0; p < stored_planes(); p++) for (int r = 0; r < n >> shift_y(p); r++) for (int c = 0; c < n >> shift_x(p); c++) {
      const int d = E.src[p][plane_y(p, y) + r][plane_x(p, x) + c] - E.rec[p][plane_y(p, y) + r][plane_x(p, x) + c]; squares += d * d;
      if (whole64) cells[(r << shift_y(p) >> 3) * 8 + (c << shift_x(p) >> 3)] += d * d;
      if (!p) quarter[(r >= n / 2) * 2 + (c >= n / 2)] += d * d;
    }
    int extra[4]; tp::residual_shape(quarter, n * n, E.bl[idx].pn[0] > 0, extra);
    // In per cent, a twentieth more, over 4: sixteenths of an octave below that.
    const float error = float(squares) * 64 * 1200 / (float(E.acq) * E.acq * (n * n) * stored_planes());
    const int exact = whole64 ? tp::log2_16(uint64_t(E.bl[idx].eob[0]) + 1) : error < 3.95f ? tp::log2_16(uint64_t((error + 0.05f) * 65536)) - 18 * 16 : 0;
    tp_split_error = tp::log2_16(uint64_t((error + 0.05f) * 65536));
    const int price = tp::price_log2(tp_blocks.price);
    const int64_t work_base = !whole64 ? tp_own_work : whole64_planned > 1024 ? int64_t(whole64_planned) : 1024;
    const tp::SplitReturn &saving_model = whole64 ? tp::split_saving64 : tp::split_saving_model[lvl - 1], &work_model = whole64 ? tp::split_work64 : tp::split_work_model[lvl - 1];
    int es = tp::split_log2(&saving_model, f, 1, E.qidx, cost_q16, work_base, exact, price) + tp::more_log2(saving_model, extra);
    const int ew = tp::split_log2(&work_model, f, 1, E.qidx, cost_q16, work_base, exact, price) + tp::more_log2(work_model, extra);
    if (whole64) {
      int64_t excess = 0;
      for (int64_t cell : cells) if (cell * 32 > squares) excess += cell - squares / 32;
      es += tp::split_excess64_q16 * (tp::log2_16(uint64_t((float(excess) / jn + 0.02f) * 65536)) - 256) >> 16;
    }
    tp::log_densities(f, tp_kind);
    const int learned = tp_split_loop[whole64 ? 2 : lvl == 4].correction(tp_kind, lvl, tp_split_error);
    int e = es - ew + tp::split_bias_sixteenths + (lvl == 4 ? tp::split_bias64_sixteenths : 0) + learned;
    e = e < -24 * 16 ? -24 * 16 : e > 6 * 16 ? 6 * 16 : e;
    const int64_t share = tp::scale_exp2(65536, e);
    tp_split_model_saving = tp::scale_exp2(cost_q16, es);
    tp_split_model_work = tp::scale_exp2(work_base, ew);
    tp_split_tally = cost_q16 < (int64_t(f[0]) << 17);   // a penalised unsplit (beyond 2 bytes per pixel) teaches nothing
    const int64_t priced_saving = cost_q16 * share, priced_work = at * work_base;   // Q32 bytes
    // A split is tried with probability min(1, share / split_floor): where work is nearly free its price no longer
    // screens out the splits that hardly pay, yet they would take most of the time.
    // Relative to the block's own cost, so it holds for a 300-byte tile as for a 30 KB one (an absolute
    // byte floor dropped every split of the smallest tiles), and drawn per block (independent of the price
    // dither) so the expected work stays continuous in the saving.
    const uint32_t floor_draw = uint32_t((uint64_t(tuning::hash(tuning::BlockKey{uint32_t(frame_x(x)), uint32_t(frame_y(y)), uint32_t(lvl) + 16},
                                                                tuning::Knob::linear_work)) * tp::split_floor(price)) >> 32);   // Q16, uniform from 0
    // The floor of a block searched whole is on the saving alone: its share of work is not on the scale of the others.
    const int64_t floored = whole64 ? tp::scale_exp2(65536, es + learned) : share;
    bool stop = priced_saving < priced_work || floored < int64_t(floor_draw);
    // Four times what was expected of a block searched whole: the forecast is not made for these, most are far better split.
    if (whole64 && cost_q16 >= 64 << 16 && jn >= bytes64 * 32 * E.lambda) stop = false;
#ifdef TP_SPLIT_LOG
    if (split_log.lvl == lvl && split_log.x == x && split_log.y == y) {
      split_log.stopped = stop; split_log.cost = float(cost_q16) / 65536; split_log.own = tp_own_work; split_log.error = error; memcpy(split_log.extra, extra, sizeof extra);
      if (split_log.copy) stop = !stop;
      split_log.lvl = -1;
    }
#endif
    if (stop) {
      // The children's work is saved, their gain given up.
      if (whole) tp_whole_trial.learn(float(tp_split_model_work) * float(tp_blocks.trial_price) * (1 / 4294967296.0f) - float(tp_split_model_saving) * (1 / 65536.0f));
      E.split[idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
#ifndef TINY_THREE_PRICE
  // Search a cheaper set of 8x8 children when a full split trial is
  // too expensive but the parent's cost can still repay a reduced trial.
  if (lvl == 2 && try_none && cheap_policy() &&
      E.split_work_price > 0 && E.lambda > 0) {
    const float full_trial_price = E.split_work_price * E.lambda * (n * n);
    if (jn < full_trial_price) {
      constexpr float cheap_trial_share = 0.25f;
      if (E.split_work_price > tuning::fast_color_trial_price && jn >= cheap_trial_share * full_trial_price) {
        child_search = ChildTransformSearch::CheapPartition;
      } else {
        E.split[idx] = 0;
        set_lvl(x, y, n, lvl);
        return jn;
      }
    }
  }
#endif
  // Children use lower levels in E.bl. Keep only the parent state
  // that those children can overwrite and the writer will consume.
  static uint8_t sr[5][3][64 * 64];
  static int16_t sq[5][3][64 * 64];
  static uint8_t spm[5][2][64 * 64];
#ifdef TINY_DEV
  const int planes = 3;   // Split diagnostics inspect all reconstructed planes.
#else
  const int planes = E.mono ? 1 : 3;
#endif
  const blk_t *parent = &E.bl[idx];
  // Wide lossless prediction uses the exact source as its reconstruction.
  const int save_recon = g_sample_depth == 8;
  if (try_none) {
    for (int p = 0; p < planes; p++) {
      if (save_recon)
        for (int r = 0; r < n >> shift_y(p); r++) memcpy(&sr[lvl][p][r * n], &E.rec[p][plane_y(p, y) + r][plane_x(p, x)], n >> shift_x(p));
      memcpy(sq[lvl][p], qcoef(p, x, y), n * n * 2 >> (p ? ss_x + ss_y : 0));
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      keep_palette_map(spm[lvl][q], q, x, y, n, false);
  }
  sink_t k2 = {0, 0};
  S(&k2, E.mc.partition[pc], 3, nsym);
  float js = E.lambda * k2.cost / 256.0f;
  int h = n >> 1;
  set_lvl(x, y, n, lvl - 1);   // children see neighbours at their own level; set by each child
#ifdef TINY_DEV
  struct timespec t0d, t1d; if (E.settings->slog) clock_gettime(CLOCK_MONOTONIC, &t0d);
#endif
#ifdef TINY_CPP_FEEDBACK
  const auto saved_transform_search = E.child_transform_search;
  if (child_search != ChildTransformSearch::Normal) E.child_transform_search = child_search;
#endif
#ifdef TINY_THREE_PRICE
  const uint64_t tp_split_start = tp_work;
  float palette_credit[6];
  for (int i = 0; i < 6; ++i) palette_credit[i] = tp_palette_returns[i][lvl > 1].block;
#if TP_PARENT_RATE
  if (tp_blocks.active && lvl >= 2) {
    // Parent cost: the block's coded cost against its modelled reference rate, relative to the tile's
    // mean ratio so far, scales the reference rate (and so every option's saving) of its children.
    // A block not tried whole passes its own scale on.
    int64_t scale = lvl < 4 ? tp_blocks.rate_scale[lvl] : 65536;
    const double model = double(tp_blocks.r_model[lvl]) / 65536;
    if (try_none && jn < 1e29f && E.lambda > 0 && model > 1) {
      const double real = jn / (8.0 * E.lambda);
      tp_blocks.real_sum += real; tp_blocks.model_sum += model;
      const double rel = (real / model) / (tp_blocks.real_sum / tp_blocks.model_sum);
      const double k = rel < 0.5 ? 0.5 : rel > 2 ? 2 : rel;
      scale = int64_t(k * 65536);
    }
    tp_blocks.rate_scale[lvl - 1] = scale;
  }
#endif
#endif
#ifdef TINY_THREE_PRICE
  rect_node[lvl].whole = try_none && !bad_alpha_parent && jn < 1e29f ? jn : 0;
#endif
  int children = 0;
  for (int i = 0; i < 4; i++) {
#ifdef TINY_DEV
    if (!E.settings->slog)   // the split log wants the full cost
#endif
    // The undecided children can only add rate and distortion. The existing
    // rollback below restores the parent if the split has already lost.
    if (try_none && !bad_alpha_parent && E.lambda >= 0 && js >= jn) break;
#ifdef TINY_THREE_PRICE
    if (tp_blocks.active || E.lossless) tp_race[lvl] = {try_none && !bad_alpha_parent && jn < 1e29f ? jn : 0, js, i};
#endif
#ifdef TINY_THREE_PRICE
    const float child = decide(x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
    js += child;
    rect_node[lvl].child[i] = child; rect_node[lvl].children = i + 1;
#else
    js += decide(x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
#endif
    children = i + 1;
  }
#ifdef TINY_THREE_PRICE
  // A palette is worth no more than the whole block's lead over the split: a block that is split anyway used none of it.
  // The children stop where they have lost: the rest is taken to cost as much.
  if (try_none && !E.lossless && children) {
    float lead = (js * 4 / children - jn) / (8 * E.lambda);
    if (lead < 0) lead = 0;
    for (int i = 0; i < 6; ++i) if (palette_credit[i] > lead) tp_palette_returns[i][lvl > 1].real -= palette_credit[i] - lead;
  }
  float rival = js * 4 / (children ? children : 1);
  if (exact_split) split_trial.learn(jn / (8 * E.lambda), (jn - js) / (8 * E.lambda), tp_split_start);
  // The children stop where they have lost: the rest is taken to cost as much.
  // Half of it lasts. Sixteen times both: the prior weighs two trials, for tiles differ so much.
  if (palette && children) palette->learn(16, (js * 4 / children - jn) / E.lambda, tp_own_work);
#else
  (void)children;
#endif
#ifdef TINY_CPP_FEEDBACK
  E.child_transform_search = saved_transform_search;
#endif
#ifdef TINY_THREE_PRICE
  if (tp_split_tally) {
    const float gain = jn - js;
    tp_split_loop[whole64 ? 2 : lvl == 4].tally(lvl, tp_split_error, tp_kind, gain > 0 ? int64_t(gain / (8 * E.lambda) * 65536.0f) : 0, tp_split_model_saving,
                        int64_t((tp_work - tp_split_start) >> 12), tp_split_model_work);
  }
#endif
#ifdef TINY_DEV
  if (E.settings->slog && try_none) {   // split-decision features vs outcome (dev only)
    clock_gettime(CLOCK_MONOTONIC, &t1d);
    long se = 0; for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - sr[lvl][p][r * n + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    int nc = ncol(x, y, n), qm = 0, qs = 0; long qse[4] = {0}; float qmu[4] = {0}, mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h, c = ncol(ox, oy, h); qm = c > qm ? c : qm; qs += c;
      for (int r = 0; r < h; r++) for (int cc = 0; cc < h; cc++) {
        int v = E.src[0][oy + r][ox + cc]; qmu[i] += v; mu += v; var += (float)v * v;
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + cc] - sr[lvl][p][(oy - y + r) * n + ox - x + cc]; qse[i] += d * d; }
      }
      qmu[i] /= h * h;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    long qx = 0; for (int i = 0; i < 4; i++) qx = qse[i] > qx ? qse[i] : qx;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    fprintf(stderr, "XF %d %.3f %.3f\n", qs, se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0);
    fprintf(stderr, "SPLIT %d %d %d %.4f %.4f %d %d %d %d %d %.1f %.1f %.1f\n", lvl, x, y, se / (q * q * n * n * 3 / 12.0f), (jn - se) / E.lambda / (n * n), (int)activity(x, y, n), nc, qm, parent->pn[0], parent->skip, jn, js,
            (t1d.tv_sec - t0d.tv_sec) * 1e6 + (t1d.tv_nsec - t0d.tv_nsec) * 1e-3);
  }
#endif
#ifdef TINY_THREE_PRICE
  // Four 8x8 blocks as one, against the better of split and whole block: a whole block that wins narrowly often loses to it.
  if (lvl == 2 && tp_blocks.active && g_txsel && !E.mono && children == 4 && !bad_alpha_parent && js < 1e29f) {
    const float none_cost = E.lambda * k.cost / 256.0f;
    const float least = jn < js ? jn : js, jm = eval_merged(x, y, lvl, least, none_cost) + none_cost;
    if (jm < rival) rival = jm;
    if (jm < least) {
      E.split[idx] = 0;
      const blk_t &b = E.bl[idx];
      set_mi(x, y, n, b.skip, b.ymode, block_tx_record(b, n));
      set_lvl(x, y, n, lvl);
      return jm;
    }
  }
  // Of the lead over a split that is known to the end half is real, over one that was broken off a seventh.
  if (whole) tp_whole_trial.learn((rival - jn) / (8 * E.lambda) * (children == 4 ? 0.5f : 0.15f));
#endif
  if (try_none && !bad_alpha_parent && jn <= js) {
    E.split[idx] = 0;
    for (int p = 0; p < planes; p++) {
      if (save_recon)
        for (int r = 0; r < n >> shift_y(p); r++) memcpy(&E.rec[p][plane_y(p, y) + r][plane_x(p, x)], &sr[lvl][p][r * n], n >> shift_x(p));
      memcpy(qcoef(p, x, y), sq[lvl][p], n * n * 2 >> (p ? ss_x + ss_y : 0));
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      keep_palette_map(spm[lvl][q], q, x, y, n, true);
    set_mi(x, y, n, parent->skip, parent->ymode, block_tx_record(*parent, n));
    set_lvl(x, y, n, lvl);
    return jn;
  }
  E.split[idx] = 1;
  return js;
}


#ifdef TINY_THREE_PRICE
#include "rect.inc"
#endif

static uint32_t search_draw(int x, int y, int lvl) {
  const tuning::BlockKey key{uint32_t(frame_x(x)), uint32_t(frame_y(y)), uint32_t(lvl)};
  return tuning::hash(key, tuning::Knob::linear_work) >> (32 - tuning::activation_bits);
}

static unsigned block_work_score(int x, int y, int size) {
  using tuning::block_work_bias;
  const unsigned luma = tuning::local_edge_score(E.src[0], x, y, size);
  if (E.mono) return block_work_bias.luma_edge * luma;
  const unsigned chroma = tuning::local_edge_score(E.src[1], x, y, size) +
                          tuning::local_edge_score(E.src[2], x, y, size);
  return block_work_bias.luma_edge * luma + block_work_bias.chroma_edge * chroma;
}

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix);
#endif

// Blocks at the right and bottom edge: one that crosses the coded frame is always split, and quarters beyond it do not exist.
static inline bool outside_frame(int x, int y) { return frame_x(x) >= coded_w() || frame_y(y) >= coded_h(); }
static inline bool crosses_frame(int x, int y, int lvl) {
  const int n = 4 << lvl;
  return frame_x(x) + n > coded_w() || frame_y(y) + n > coded_h();
}
// The split of a crossing block. Where the lower or the right half lies outside, AV1 codes one bit with the summed
// probability of the partitions that divide the block that way, without adaptation; where both do, nothing.
static TINY_WASM_SIZE void edge_split(sink_t *k, cdf_t *partition, int x, int y, int lvl) {
  const int h = 2 << lvl;
  const bool rows = !outside_frame(x, y + h), columns = !outside_frame(x + h, y);
  if (rows && columns) { S(k, partition, 3, 10); return; }
  if (!rows && !columns) return;
  static const uint8_t vertical[6] = {2, 3, 4, 6, 7, 9}, horizontal[6] = {1, 3, 4, 5, 6, 8};
  cdf_t split[2] = {0, 0};   // inverse CDF of (no split, split)
  for (const int v : columns ? vertical : horizontal) split[0] += partition[v - 1] - partition[v];
  if (k->rc) rc_sym(k->rc, 1, split, 2); else k->cost += sym_cost(split, 1);
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE float decide_crossing(int x, int y, int lvl) {
  sink_t k = {0, 0};
  edge_split(&k, E.mc.partition[part_ctx_dec(x, y, lvl)], x, y, lvl);
  float cost = E.lambda * k.cost / 256.0f;
#ifdef TINY_THREE_PRICE
  // Its quarters have no parent block to follow.
  tp_blocks.rate_scale[lvl - 1] = lvl < 4 ? tp_blocks.rate_scale[lvl] : 65536;
  tp_blocks.parent_choice[lvl] = ~0u;
#endif
  const int h = 2 << lvl;
  for (int i = 0; i < 4; i++) {
    const int bx = x + (i & 1) * h, by = y + (i >> 1) * h;
    if (!outside_frame(bx, by)) cost += decide(bx, by, lvl - 1);
  }
  E.split[bl_index(lvl, x, y)] = 1;
  return cost;
}

#ifdef TP_SPLIT_LOG
static TINY_WASM_SIZE float decide_once(int x, int y, int lvl);
// Calibration: every block from level TP_SPLIT_LOG on (1: 8x8, 4: 64x64) is coded by a copy of the process too, which stops where this one splits and splits
// where it stops. One line each: level, qindex, bytes, work and error of the whole block, bytes the split saves, work it adds, features, log2 of
// the price of work in sixteenths, residual_shape().
static float decide(int x, int y, int lvl) {
  if (!tp_blocks.active || E.lossless || E.aux || lvl < TP_SPLIT_LOG || split_log.copy) return decide_once(x, y, lvl);
  static SplitLog *copy = (SplitLog *)mmap(0, sizeof(SplitLog), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  const uint64_t start = tp_work;
  copy->own = 0;
  const pid_t child = fork();
  if (!child) {
    split_log = {x, y, lvl, true};
    const float cost = decide_once(x, y, lvl);
    split_log.result = cost; split_log.work = int64_t(tp_work - start) >> 12; *copy = split_log; _exit(0);
  }
  waitpid(child, NULL, 0);
  const SplitLog other = *copy;
  const float cost = decide_once(x, y, lvl);
  if (other.own) {
    const int64_t more = (int64_t(tp_work - start) >> 12) - other.work;
    int32_t f[tuning::three_price::feature_count];
    tp_features->block(sb_x(x), sb_y(y), 4 << lvl, f);
    fprintf(stderr, "TPS %d %d %.4f %lld %.3f %.4f %lld", lvl, E.qidx, other.cost, (long long)other.own, other.error,
            (other.stopped ? cost - other.result : other.result - cost) / (8 * E.lambda), (long long)(other.stopped ? -more : more));
    for (int v : f) fprintf(stderr, " %d", v);
    fprintf(stderr, " %d %d %d %d %d\n", tuning::three_price::price_log2(tp_blocks.price), other.extra[0], other.extra[1], other.extra[2], other.extra[3]);
  }
  return cost;
}
#define decide decide_once
#endif
static TINY_WASM_SIZE float decide(int x, int y, int lvl) {
  if (crosses_frame(x, y, lvl)) return decide_crossing(x, y, lvl);
#ifdef TINY_CPP_FEEDBACK
#ifndef TINY_THREE_PRICE
  if (E.alpha_budget_floor && measured_work(tuning::tile_work_mix) >= E.alpha_work_deadline &&
      dith(E.alpha_cutback, x, y, lvl)) {
    const auto *previous = E.settings;
    E.settings = E.alpha_budget_floor;
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
    return cost;
  }
#endif
#endif
#ifdef TINY_THREE_PRICE
  // Three-price block decision, at every partition depth: the option with the least dR + mu dW for
  // this block's own features, and every live proposal whose priced saving beats its priced work.
  // 4x4 leaves keep their parent's choice. mu is dithered per block by half an octave either way, so
  // the share of blocks taking each option moves continuously with mu (time sharing between options).
  if (tp_blocks.active && lvl >= 1) {
    namespace tp = tuning::three_price;
    const tp::Model &m = *tp_blocks.model;
    int32_t f[tp::feature_count];
    tp_features->block(sb_x(x), sb_y(y), 4 << lvl, f);
    const int64_t at = tp_blocks.price * tp::dither.q16[search_draw(x, y, lvl) >> (tuning::activation_bits - 6)] >> 16;
    int64_t r_ref = tp::dot(m.r0, f), w_ref = tp::dot(m.w0, f);
    if (r_ref < 0) r_ref = 0;
    if (w_ref < 0) w_ref = 0;
#if TP_PARENT_RATE
    tp_blocks.r_model[lvl] = r_ref;
    if (lvl < 4) r_ref = r_ref * tp_blocks.rate_scale[lvl] >> 16;
#endif
    if (lvl == 2) {
      tp_whole_trial.block_bytes = float(r_ref) * (1 / 4294967296.0f);
      tp_whole_trial.block_units = float(w_ref) * (1 / 4294967296.0f) + 1;
    }
    // Coupling: an option other than the parent block's costs kappa x the block's priced reference rate,
    // the neighbour spillover a per-block saving does not see (a block coded unlike its surroundings also
    // degrades their prediction and contexts). The superblock has no parent.
    const unsigned parent = lvl < 4 ? tp_blocks.parent_choice[lvl + 1] : ~0u;
    const int64_t coupling = lvl < 4 ? (r_ref >> 16) * tp::coupling_q16 : 0;
    unsigned best = 0;
    int64_t best_cost = parent != 0 ? coupling : 0, best_r = 0, best_w = 0;
    for (unsigned o = 1; o < tp_blocks.count; ++o) {
      const int64_t r = tp::delta(m.dr[o], f, r_ref, 2 * lvl + 4), w = tp::delta(m.dw[o], f, w_ref, 2 * lvl + 4);
      const int64_t cost = tp::lagrangian(at, r, w) + (o != parent ? coupling : 0);
      if (cost < best_cost) { best_cost = cost; best = o; best_r = r; best_w = w; }
    }
    const auto *previous = E.settings;
    const float previous_probe = E.split_probe_share, previous_angle = E.chroma_angle_share;
    tiny_settings tuned;
    E.settings = &tp_blocks.option[best];
    if constexpr (tp::proposal_prices.live != 0) {
      // saving x rate against priced work price x work fraction x work, both Q32 bytes
      const int64_t rate = r_ref + best_r, work = w_ref + best_w;
      const int64_t priced_rate = rate >> 16, priced_work = (at * (work >> 32)) >> 16;
      bool copied = false;
      for (uint32_t live = tp::proposal_prices.live; live; live &= live - 1) {
        const unsigned p = __builtin_ctz(live);
        if (priced_rate * tp_blocks.proposal_saving[p] > priced_work * tp_blocks.proposal_work[p]) {
          if (!copied) { tuned = *E.settings; copied = true; E.settings = &tuned; }
          tp::apply_proposal(tuned, p);
        }
      }
    }
    tp_blocks.parent_choice[lvl] = best;
    if (lvl == 4) whole64_planned = float((w_ref + best_w) >> 32);
    const tp::Config chosen = tp::config(tp::options.config[best]);
    const double extras = chosen.extras;
    E.split_probe_share = float(tp_blocks.probe_share * extras);
    E.chroma_angle_share = float(tp_blocks.angle_share * extras);
    // The work-gated trials (spare parent trials, bought 8x8 floor splits, reserved candidates) belong to
    // the option, not to a deadline: options without extras run limited, as the stock search does once
    // its allowance is spent; mu decides which blocks buy them.
    const bool previous_limited = E.block_work_limited;
    E.block_work_limited = tp::limited(chosen);
    const bool divisible = lvl && !E.lossless && !E.aux;
    if (divisible) open_node(x, y, lvl);
    float cost = decide_block(x, y, lvl);
    if (divisible) cost = decide_rect(x, y, lvl, cost);
    if (divisible && lvl == 4 && !whole64_done) whole64_level.learn(cost / (8 * E.lambda));
    if (divisible && lvl == 4 && !whole64_done) cost = offer_whole64(x, y, cost);
    E.settings = previous;
    E.split_probe_share = previous_probe;
    E.chroma_angle_share = previous_angle;
    E.block_work_limited = previous_limited;
    return cost;
  }
  if (tp_blocks.active) return decide_block(x, y, lvl);
#endif
  if (E.speed_choices) {
    const auto *previous = E.settings;
#ifdef TINY_CPP_FEEDBACK
    const bool previous_limit = E.block_work_limited;
#ifdef TINY_THREE_PRICE
    // Only a forced configuration (calibration) gets here with a floor.
    if (tp_force >= 0 && E.budget_floor && reserves_candidates()) E.block_work_limited = false;
#else
    if (E.budget_floor && reserves_candidates()) {
      const int end_cell = morton(sb_x(x) >> 2, sb_y(y) >> 2) + (1 << (2 * lvl));
      const double unvisited = (256 - end_cell) / 256.0;
      E.candidate_work_deadline = E.block_work_deadline - 0.38 * E.superblock_work_allowance * unvisited;
      E.block_work_limited = measured_work(tuning::tile_work_mix) >= E.block_work_deadline;
    }
    if (E.budget_floor &&
        (E.block_work_limited || (!reserves_candidates() &&
         measured_work(tuning::tile_work_mix) >= E.block_work_deadline))) {
      E.block_work_limited = true;
      E.settings = E.cheap_budget_floor && dith(E.lossy_cutback, x, y, lvl)
          ? E.cheap_budget_floor : E.budget_floor;
      const float cost = decide_block(x, y, lvl);
      E.settings = previous;
      if (reserves_candidates()) E.block_work_limited = previous_limit;
      return cost;
    }
#endif
#endif
    const uint32_t own = search_draw(x, y, lvl);
    E.settings = E.speed_choices->select(own);
    if (tuning::block_work_bias.enabled() && !E.lossless && !E.aux) {
      const int size = 4 << lvl, peer_x = x ^ size;
      const uint32_t peer = search_draw(peer_x, y, lvl);
      // Use a low bit for a symmetric half-sample of pairs without
      // excluding pairs that straddle the median search threshold.
      if (((own ^ peer) & 1) == 0) {
        const auto *peer_settings = E.speed_choices->select(peer);
        if (peer_settings != E.settings &&
            tuning::place_block_work(own, peer, block_work_score(x, y, size),
                                     block_work_score(peer_x, y, size)) != own)
          E.settings = peer_settings;
      }
    }
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
#ifdef TINY_CPP_FEEDBACK
    if (reserves_candidates()) E.block_work_limited = previous_limit;
#endif
    return cost;
  }
  return decide_block(x, y, lvl);
}
#ifdef TP_SPLIT_LOG
#undef decide
#endif

// ================================================================ decision stats (TINY_STATS / TINY_DEV builds only)
// Counts what the write pass actually coded, per frame kind (0 = colour, 1 = alpha). Pure bookkeeping: compiled out of the
// shipped modules, and the bitstream does not depend on it. Field names in order: tiny_stats_names() (comma-separated).
#ifdef TINY_STATS
#define TS_QUOTA X(luma_quota_spent) X(luma_quota_trials)
#define TS_FIELDS X(bytes) X(qidx) X(photo) X(gphoto) X(lowcol) X(ncolours) X(ief) X(txsel) X(lf0) X(lf1) \
  X(cdef_y_pri) X(cdef_y_sec) X(cdef_uv_pri) X(cdef_uv_sec) X(blk4) X(blk8) X(blk16) X(blk32) X(blk64) X(skip) \
  X(pal_y) X(pal_uv) X(cfl) X(uv_dir) X(uv_dc) X(uv_smooth) X(uv_paeth) X(y_dc) X(y_dir) X(y_smooth) X(y_paeth) X(angle_delta) \
  X(uv_angle_delta) X(tx4split) X(tx_dct) X(tx_adst_dct) X(tx_dct_adst) X(tx_adst_adst) X(tx_idtx) X(tx_other) X(nz_y) X(nz_uv) TS_QUOTA
#define X(n) TS_##n,
enum { TS_FIELDS TS_N };
#undef X
#define X(n) #n ","
static const char ts_names[] = TS_FIELDS;
#undef X
static int tiny_st[2][TS_N];
int *tiny_stats(void) { return &tiny_st[0][0]; }
int tiny_stats_count(void) { return TS_N; }
const char *tiny_stats_names(void) { return ts_names; }
void tiny_stats_reset(void) { memset(tiny_st, 0, sizeof tiny_st); memset(tiny_wk, 0, sizeof tiny_wk); }
#define X(n) #n ","
static const char wk_names[] = WK_FIELDS;
#undef X
uint64_t *tiny_work(void) { return tiny_wk; }            // work counters of the encodes since tiny_stats_reset (av1_head.inc)
int tiny_work_count(void) { return WK_N; }
const char *tiny_work_names(void) { return wk_names; }
static void ts_tx(int *s, int t) { s[t == TX_DCT ? TS_tx_dct : t == TX_ADST_DCT ? TS_tx_adst_dct : t == TX_DCT_ADST ? TS_tx_dct_adst : t == TX_ADST_ADST ? TS_tx_adst_adst : t == TX_IDTX ? TS_tx_idtx : TS_tx_other]++; }
static void ts_block(const blk_t *b, int lvl) {
  int *s = tiny_st[E.aux];
  s[TS_blk4 + lvl]++; s[TS_skip] += b->skip; s[TS_pal_y] += b->pn[0] > 0; s[TS_pal_uv] += b->pn[1] > 0;
  s[TS_y_dc] += b->ymode == DC_PRED; s[TS_y_dir] += is_directional(b->ymode); s[TS_y_paeth] += b->ymode == PAETH_PRED;
  s[TS_y_smooth] += b->ymode >= SMOOTH_PRED && b->ymode <= SMOOTH_H_PRED; s[TS_angle_delta] += is_directional(b->ymode) && b->ad;
  if (!E.mono) {
    s[TS_cfl] += b->uvmode == UV_CFL; s[TS_uv_dc] += b->uvmode == DC_PRED; s[TS_uv_dir] += is_directional(b->uvmode);
    s[TS_uv_smooth] += b->uvmode >= SMOOTH_PRED && b->uvmode <= SMOOTH_H_PRED; s[TS_uv_paeth] += b->uvmode == PAETH_PRED;
    s[TS_uv_angle_delta] += is_directional(b->uvmode) && b->uad;
  }
  s[TS_tx4split] += b->txsp;
  if (b->skip) return;
  if (b->txsp) { for (int i = 0; i < 4; i++) if (b->eob4[i] > 0) { ts_tx(s, b->tt4[i]); s[TS_nz_y]++; } }
  else if (b->eob[0] > 0) { ts_tx(s, b->txtype); s[TS_nz_y]++; }
  if (!E.mono) for (int p = 1; p < 3; p++) {
    s[TS_nz_uv] += b->eob[p] > 0;
  }
}
#endif

// ================================================================ write pass
static uint8_t w_skip[MIH][MI], w_ymode[MIH][MI], w_tx[MIH][MI];
static uint8_t w_aec[3][MI], w_lec[3][MIH];      // above / left entropy contexts per 4-px cell

#ifdef TINY_WIDE_LOSSLESS
static bool writing_endpoint_trial;

static TINY_TP_APART void inverse_wht_lift(int a, int c, int d, int b, int *out, int stride) {
  a += c;
  d -= b;
  const int e = (a - d) >> 1;
  b = e - b;
  c = e - c;
  out[0] = a - b;
  out[stride] = b;
  out[2 * stride] = c;
  out[3 * stride] = d + c;
}

static void inverse_wht4(const int16_t *levels, int *residual) {
  int columns[16];
  for (int i = 0; i < 4; ++i)
    inverse_wht_lift(levels[i], levels[4 + i], levels[8 + i], levels[12 + i], columns + i, 4);
  for (int i = 0; i < 4; ++i) {
    const int *column = columns + 4 * i;
    inverse_wht_lift(column[0], column[1], column[2], column[3], residual + i, 4);
  }
}

static TINY_TP_SIZE TINY_TP_APART void forward_endpoint_wht(const int *residual, int16_t *levels) {
#ifdef __wasm_simd128__
  v128_t rows[4];
  for (int r = 0; r < 4; ++r) {
    const int *row = residual + 4 * r;
    rows[r] = wasm_i16x8_make(row[0], row[1], row[2], row[3], 0, 0, 0, 0);
  }
  fwht4_vectors(rows[0], rows[1], rows[2], rows[3], levels);
#else
  fwht4(residual, levels);
#endif
}

static TINY_TP_SIZE TINY_WASM_NOINLINE int write_clipped_txb(sink_t *writer, int plane, unsigned lower, unsigned upper,
                                              const int16_t *levels, int eob, int mode, int skip_ctx, int sign_ctx) {
  const unsigned endpoints = lower | upper;

  int original[16], current[16];
  inverse_wht4(levels, original);
  memcpy(current, original, sizeof current);
  int16_t best[16], trial[16];
  memcpy(best, levels, sizeof best);
  sink_t initial = {nullptr, 0};
  code_txb(&initial, plane, 2, levels, eob, TX_DCT, mode, skip_ctx, sign_ctx);
  int best_cost = initial.cost, best_eob = eob;

  // The decoder clips the prediction plus residual to the sample range.
  // At an endpoint the residual can move outward without changing the sample.
  const auto evaluate = [&]() {
    int decoded[16];
    inverse_wht4(trial, decoded);
    for (unsigned i = 0; i < 16; ++i) {
      const unsigned bit = 1u << i;
      const int change = decoded[i] - original[i];
      if ((change < 0 && !(lower & bit)) || (change > 0 && !(upper & bit))) return;
    }
    const int last = wht_eob(trial);
    sink_t rate = {nullptr, 0};
    code_txb(&rate, plane, 2, trial, last, TX_DCT, mode, skip_ctx, sign_ctx);
    if (rate.cost >= best_cost) return;
    best_cost = rate.cost;
    best_eob = last;
    memcpy(best, trial, sizeof best);
    memcpy(current, decoded, sizeof current);
  };

  memcpy(trial, best, sizeof trial);
  for (int i = 1; i < 16; ++i) if (abs(trial[i]) <= 2) trial[i] = 0;
  evaluate();
  for (int i = 15; i >= 0; --i) {
    if (!best[i] || abs(best[i]) > 8) continue;
    memcpy(trial, best, sizeof trial);
    trial[i] = 0;
    evaluate();
  }

  for (int step = 1; step <= 2; ++step) {
    for (unsigned bits = endpoints; bits; bits &= bits - 1) {
      const unsigned pixel = __builtin_ctz(bits);
      int residual[16];
      memcpy(residual, current, sizeof residual);
      residual[pixel] += (upper >> pixel & 1u) ? step : -step;
      forward_endpoint_wht(residual, trial);
      evaluate();
    }
  }
  return code_txb(writer, plane, 2, best, best_eob, TX_DCT, mode, skip_ctx, sign_ctx);
}

template<typename Sample>
static int write_endpoint_txb(sink_t *writer, int plane, const Sample (*source)[FW], int x, int y,
                              const int16_t *levels, int eob, int mode, int skip_ctx, int sign_ctx) {
  const int max_sample = (1 << g_sample_depth) - 1;
  unsigned lower = 0, upper = 0;
#ifdef __wasm_simd128__
  const v128_t zero = wasm_i16x8_splat(0), maximum = wasm_i16x8_splat(max_sample);
  for (unsigned r = 0; r < 4; ++r) {
    const v128_t row = load_lossless_row4(source[y + r] + x);
    lower |= (wasm_i16x8_bitmask(wasm_i16x8_eq(row, zero)) & 15u) << (4 * r);
    upper |= (wasm_i16x8_bitmask(wasm_i16x8_eq(row, maximum)) & 15u) << (4 * r);
  }
#else
  for (unsigned r = 0; r < 4; ++r) for (unsigned c = 0; c < 4; ++c) {
    const int value = source[y + r][x + c];
    lower |= unsigned(value == 0) << (4 * r + c);
    upper |= unsigned(value == max_sample) << (4 * r + c);
  }
#endif
  if (!(lower | upper)) return code_txb(writer, plane, 2, levels, eob, TX_DCT, mode, skip_ctx, sign_ctx);
  return write_clipped_txb(writer, plane, lower, upper, levels, eob, mode, skip_ctx, sign_ctx);
}

#endif

static TINY_TP_APART int write_lossless_txb(sink_t *writer, int plane, int x, int y, const int16_t *levels,
                              int eob, int mode, int skip_ctx, int sign_ctx) {
#ifdef TINY_WIDE_LOSSLESS
  if (writing_endpoint_trial && eob) {
    if (g_sample_depth == 10)
      return write_endpoint_txb(writer, plane, wide_source[plane], x, y, levels, eob, mode, skip_ctx, sign_ctx);
    return write_endpoint_txb(writer, plane, E.src[plane], x, y, levels, eob, mode, skip_ctx, sign_ctx);
  }
#else
  (void)x;
  (void)y;
#endif
  return code_txb(writer, plane, 2, levels, eob, TX_DCT, mode, skip_ctx, sign_ctx);
}

#ifdef TINY_WIDE_LOSSLESS
static const cdf_t lossless_segment_defaults[3][9] = {
  {27146, 24875, 16675, 14535, 4959, 4395, 235, 0, 0},
  {18494, 14538, 10211, 7833, 2788, 1917, 424, 0, 0},
  {5241, 4281, 4045, 3878, 371, 121, 89, 0, 0},
};
static cdf_t lossless_segment_cdf[3][9];
static uint8_t lossless_segments[MIH][MI];
static uint32_t identity_baseline_bits[MIH][MI];
static bool record_identity_baseline;

static uint32_t lossless_rate_position(const rc_t *rc) {
  return uint32_t(rc->n) * 2048 + rc->cnt * 256 - int(256 * flog2((float)rc->rng));
}

static int lossless_identity_direction(const blk_t *block) {
  // Filter intra selects its own direction for the transform type CDF.
  static const uint8_t directions[] = {DC_PRED, V_PRED, H_PRED, D157_PRED, DC_PRED};
  return block->fi ? directions[block->fi - 1] : block->ymode;
}

static int lossless_dc_sign(int above, int left) {
  return ((above >> 3) == 2) - ((above >> 3) == 1) +
         ((left >> 3) == 2) - ((left >> 3) == 1);
}

static TINY_TP_SIZE int lossless_identity_candidate(int x, int y, int n, const blk_t *block,
                                        const cdf_t *segment, int predicted, int16_t *levels, int &sign) {
  if (block->skip || n > 16 || (n != 4 && !block->pn[0])) return 0;
  const int x4 = x / 4, y4 = y / 4, units = n / 4, lg = ilog2(n);
  const int baseline = identity_baseline_bits[y4][x4] + sym_cost(segment, predicted != 0);
  sink_t candidate = {nullptr, sym_cost(segment, predicted != 1)};

  int dc = 0;
  for (int i = 0; i < units; ++i) dc += lossless_dc_sign(w_aec[0][x4 + i], w_lec[0][y4 + i]);
  sign = dc < 0 ? 1 : dc > 0 ? 2 : 0;

  // At qindex 1 the 8-bit dequantizers are both 8. IDTX at sizes 4,
  // 8, and 16 reconstructs the supplied integer residuals exactly.
  if (n == 4) {
    const int16_t *wht = qcoef(0, x, y);
    int residual[16];
    inverse_wht4(wht, residual);
    for (int r = 0; r < 4; ++r)
      for (int c = 0; c < 4; ++c) levels[c * 4 + r] = (int16_t)residual[r * 4 + c];
  } else {
    for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c)
      levels[c * n + r] = (int16_t)(E.src[0][y + r][x + c] - block->pc[E.pm[0][y + r][x + c]]);
  }

  int eob = n * n;
  const auto *scan = scan_tab[lg - 2];
  while (eob && !levels[scan[eob - 1]]) --eob;
  if (!eob) return 0;
  E.lossless = false;
  const int direction = lossless_identity_direction(block);
  int bound = candidate.cost + txb_head(0, lg, TX_IDTX, direction, 0) + eob_cost(lg, 0, eob);
  // AC signs and Golomb escapes are literal bits. Exclude a candidate
  // once those bits alone cost more than the available WHT estimate.
  for (int i = 0; i < eob && bound < baseline; ++i) {
    const int value = abs(levels[scan[i]]);
    if (value && i != 0) bound += 256;
    if (value > 14) bound += 256 * (2 * ilog2(value - 14) + 1);
  }
  if (bound < baseline)
    code_txb(&candidate, 0, lg, levels, eob, TX_IDTX, direction, 0, sign);
  E.lossless = true;
  return bound < baseline && candidate.cost < baseline ? eob : 0;
}
#endif

#ifdef TINY_THREE_PRICE
#include "filter_trial.hpp"
static int cdef_index = -1;   // to be written with the superblock's first coded block; -1: none (left)
// The decided block at (x, y) of the superblock and its size as a level.
static TINY_WASM_SIZE const blk_t &leaf(int x, int y, int &lvl) {
  for (lvl = 4;; --lvl) {
    const int at = bl_index(lvl, x, y), start = -(4 << lvl);
    if (E.split[at] > 1) return rect_block(x, y, split_cell(lvl, E.split[at]));
    if (!lvl || !(E.split[at] || crosses_frame(SBX + ((x - SBX) & start), SBY + ((y - SBY) & start), lvl))) return E.bl[at];
  }
}
// The superblock's CDEF index, from up to eight coded 8x8 cells. They keep away from its edges, where the filter reaches
// samples that are not decided yet; steps of 17 spread them over the 6x6 cells left.
static TINY_WASM_SIZE int choose_cdef(const fhdr_t &f) {
  using namespace filter_trial;
  int change = 0, taken = 0;
  for (int i = 0, at = 7; i < 36 && taken < 8; ++i, at = (at + 17) % 36) {
    const int cx = 8 + at % 6 * 8, cy = 8 + at / 6 * 8, x = SBX + cx, y = SBY + cy;
    int lvl;
    if (cx + 10 > visible_width() || cy + 10 > visible_height() || leaf(x, y, lvl).skip) continue;
    ++taken;
    const int planes = E.mono || E.grey ? 1 : 3;
    int strength = f.cdef_y_pri;
    static const uint8_t halved[8] = {7, 0, 2, 4, 5, 6, 6, 6};   // the direction where only the width is halved
    const int dir = strength | f.cdef_uv_pri ? direction(&E.rec[0][y][x], strength) : 0, chroma_dir = ss_x > ss_y ? halved[dir] : dir;
    for (int p = 0; p < planes; ++p)
      change += error_change(&E.rec[p][plane_y(p, y)][plane_x(p, x)], &E.src[p][plane_y(p, y)][plane_x(p, x)], p ? 8 >> ss_x : 8, p ? 8 >> ss_y : 8, p ? f.cdef_uv_pri : strength, p ? f.cdef_uv_sec : f.cdef_y_sec,
                             f.damping_minus_3 + (p ? 2 : 3), !(p ? f.cdef_uv_pri : f.cdef_y_pri) ? 0 : p ? chroma_dir : dir);
    WK(sad_px, 130 + 100 * planes);
  }
  return change > 0;
}
#include "restore.inc"
#endif

#ifdef TINY_THREE_PRICE
// Coefficients and contexts of one transform block of w x h samples at (x, y) in plane p; a skipped block only clears the contexts.
// `context`: the first of the all-zero flag's contexts for chroma, below 0 for a luma block's further split transforms.
static TINY_WASM_SIZE void write_plane(sink_t *k, int p, int x, int y, int w, int h, const int16_t *lev, int eob, int type, int ymode, bool skip, int context) {
  uint8_t *const a = &w_aec[p][x >> 2], *const l = &w_lec[p][y >> 2];
  int sign = 0, top = 0, left = 0, state = 0;
  const auto count = [&](const uint8_t *c, int n, int &any) { for (int j = 0; j < n; ++j) { const int s = c[j] >> 3; sign += s == 1 ? -1 : s == 2; any |= p ? c[j] != 0 : c[j] & 7; } };
  if (!skip) {
    count(a, w >> 2, top); count(l, h >> 2, left);
    const int dctx = sign < 0 ? 1 : sign ? 2 : 0;
    context = context < 0 ? txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left] : p ? context + top + left : 0;
    state = E.lossless ? write_lossless_txb(k, p, x, y, lev, eob, ymode, context, dctx)
          : w == h ? code_txb(k, p, ilog2(w), lev, eob, type, ymode, context, dctx)
                   : code_coefficients(k, p, ilog2(w), ilog2(h), lev, eob, type, ymode, context, dctx);
  }
  memset(a, state, w >> 2); memset(l, state, h >> 2);
}
// Chroma of a block: transforms end at 32 samples, so a larger area is a row or a column of them, or both.
static TINY_WASM_SIZE void write_chroma(sink_t *k, const RectBlock &c, int p, const blk_t &b) {
  const int w = c.w > 32 ? 32 : c.w, h = c.h > 32 ? 32 : c.h, across = c.w / w, parts = across * (c.h / h);
  for (int i = 0; i < parts; ++i) {
    const int16_t *lev = c.levels(p) + i * w * h;
    int eob = b.eob[p];
    if (parts > 1 && eob) for (eob = 1024; eob && !lev[scan_tab[3][eob - 1]];) --eob;
    write_plane(k, p, c.x + i % across * 32, c.y + i / across * 32, w, h, lev, eob, uv_txtype(b.uvmode, c.longest() > 5 ? 5 : c.longest()), b.ymode, b.skip, parts > 1 ? 10 : 7);
  }
}
#endif

static TINY_WASM_SIZE void write_block(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2, idx = bl_index(lvl, x, y), x4 = x >> 2, y4 = y >> 2, u = n >> 2;
  blk_t *b = &E.bl[idx];
  sink_t k = {rc, 0};
  int sc = (has_above(y) ? w_skip[y4 - 1][x4] : 0) + (has_left(x) ? w_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], b->skip, 2);
#ifdef TINY_THREE_PRICE
  if (!b->skip && cdef_index >= 0) { BIT(&k, cdef_index); cdef_index = -1; }
#endif
#ifdef TINY_WIDE_LOSSLESS
  int16_t identity_levels[16 * 16];
  int identity_eob = 0, identity_sign = 0;
  if (writing_identity_trial) {
    const int above = has_above(y) ? lossless_segments[y4 - 1][x4] : -1;
    const int left = has_left(x) ? lossless_segments[y4][x4 - 1] : -1;
    const int corner = has_left(x) && has_above(y) ? lossless_segments[y4 - 1][x4 - 1] : -1;
    const int context = corner < 0 ? 0 : left == above && left == corner ? 2 : 1;
    const int predicted = above < 0 ? (left < 0 ? 0 : left) : (left < 0 || corner == above) ? above : left;
    cdf_t *segment = lossless_segment_cdf[context];
    identity_eob = lossless_identity_candidate(x, y, n, b, segment, predicted, identity_levels, identity_sign);
    // AV1 infers the segment for skipped blocks from their neighbours.
    const int chosen = b->skip ? predicted : identity_eob != 0;
    if (!b->skip) S(&k, segment, chosen != predicted, 8);
    for (int r = 0; r < u; ++r) memset(&lossless_segments[y4 + r][x4], chosen, u);
  }
#endif
  if (g_dq_pending) {   // delta_qindex: the first block of a superblock (none when that block is a skipped 64x64)
    g_dq_pending = 0;
    if (!(lvl == 4 && b->skip)) {
      int d = g_dq_sb - g_dq_cur, a = d < 0 ? -d : d; g_dq_cur = g_dq_sb;
      S(&k, g_dq_cdf, a < 3 ? a : 3, 4);
      if (a >= 3) { int v = a - 1, rb = 31 - __builtin_clz(v); for (int i = 2; i >= 0; i--) BIT(&k, (rb - 1) >> i & 1); for (int i = rb - 1; i >= 0; i--) BIT(&k, v >> i & 1); }
      if (a) BIT(&k, d < 0);
    }
  }
  int am = has_above(y) ? w_ymode[y4 - 1][x4] : DC_PRED, lm = has_left(x) ? w_ymode[y4][x4 - 1] : DC_PRED;
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], b->ymode, 13);
  if (n >= 8 && is_directional(b->ymode)) S(&k, E.mc.angle_delta[b->ymode - 1], b->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;   // lossless 4:4:4: CfL only where the chroma residual is 4x4
  if (!E.mono && has_chroma(x, y, n)) S(&k, E.mc.uv[cfl_ok][b->ymode], b->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && has_chroma(x, y, n) && b->uvmode == UV_CFL) cfl_alpha_symbols(&k, b->cfl_js, b->cfl_idx);
  if (!E.mono && n >= 8 && is_directional(b->uvmode)) S(&k, E.mc.angle_delta[b->uvmode - 1], b->uad + 3, 7);
  pal_info(&k, w_lvl, x, y, n, b);
  fi_syntax(&k, n, b);
  pal_maps(&k, x, y, n, b);
  tx_depth_sym(&k, w_tx, x, y, n, b->txsp);
#ifdef TINY_THREE_PRICE
  const bool skipped = b->skip;
#else
  constexpr bool skipped = false;
#endif
#ifdef TINY_WIDE_LOSSLESS
  const bool record_rate = record_identity_baseline && !b->skip && n <= 16 && (n == 4 || b->pn[0]);
  const uint32_t start_rate = record_rate ? lossless_rate_position(rc) : 0;
  if (identity_eob) {
    E.lossless = false;
    const int state = code_txb(&k, 0, lg, identity_levels, identity_eob, TX_IDTX,
                               lossless_identity_direction(b), 0, identity_sign);
    E.lossless = true;
    memset(w_aec[0] + x4, state, u);
    memset(w_lec[0] + y4, state, u);
  } else
#endif
#ifndef TINY_THREE_PRICE
  if (!b->skip)
#endif
  {
    for (int p = 0; p < (E.mono || !has_chroma(x, y, n) ? 1 : 3); p++) {
      if (E.lossless && n > 4 && !skipped) {           // lossless palette block with residual: 4x4 WHT blocks in raster order
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int cx = x4 + c4, cy = y4 + r4;
          const int16_t *lev = qcoef(p, cx * 4, cy * 4);
          int eob = wht_eob(lev);
#ifdef TINY_THREE_PRICE
          write_plane(&k, p, cx * 4, cy * 4, 4, 4, lev, eob, 0, b->ymode, false, p ? 10 : -1);   // chroma: block larger than its transform
#else
          uint8_t *a = &w_aec[p][cx], *l = &w_lec[p][cy];
          int sa = *a >> 3, sl = *l >> 3, dcs = (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
          int top = *a & 7, left = *l & 7;
          int sctx = p ? 10 + (*a != 0) + (*l != 0) : txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left];   // chroma: block larger than its transform
          int cul = write_lossless_txb(&k, p, cx * 4, cy * 4, lev, eob, b->ymode, sctx,
                                      dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          *a = cul; *l = cul;
#endif
        }
        continue;
      }
#ifdef TINY_THREE_PRICE
      if (p && (ss_x || n == 64)) write_chroma(&k, RectBlock(ss_x ? x & ~7 : x, ss_y ? y & ~7 : y, lvl).chroma(), p, *b);
      else if (!p && b->txsp && !skipped) for (int i = 0; i < 4; ++i) {   // luma as four transform blocks
        const int h = n >> 1, cx = x + (i & 1) * h, cy = y + (i >> 1) * h;
        write_plane(&k, 0, cx, cy, h, h, qcoef(0, cx, cy), b->eob4[i], b->tt4[i], b->ymode, false, -1);
      } else write_plane(&k, p, x, y, n, n, qcoef(p, x, y), b->eob[p], p ? uv_txtype(b->uvmode, lg) : b->txtype, b->ymode, skipped, 7);
    }
  }
#else
      if (p == 0 && b->txsp) {                        // luma of an 8x8 block as four 4x4 transform blocks (raster order)
        for (int i = 0; i < 4; i++) {
          const int h4 = u >> 1;
          int cx = x4 + (i & 1) * h4, cy = y4 + (i >> 1) * h4;
          uint8_t *a = &w_aec[0][cx], *l = &w_lec[0][cy];
          int dcs = 0, top = 0, left = 0;
          for (int j = 0; j < h4; ++j) {
            int sa = a[j] >> 3, sl = l[j] >> 3;
            dcs += (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
            top |= a[j] & 7; left |= l[j] & 7;
          }
          int cul = code_txb(&k, 0, lg - 1, qcoef(0, cx * 4, cy * 4), b->eob4[i], b->tt4[i], b->ymode, txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left], dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          for (int j = 0; j < h4; ++j) a[j] = l[j] = cul;
        }
        continue;
      }
      const int16_t *lev = qcoef(p, x, y);
      uint8_t *a = &w_aec[p][x4], *l = &w_lec[p][y4];
      int dcs = 0;
      for (int i = 0; i < u; i++) { int sa = a[i] >> 3, sl = l[i] >> 3; dcs += (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0); }
      int dctx = dcs < 0 ? 1 : dcs == 0 ? 0 : 2;
      int sctx = 0;
      if (p > 0) { int aa = 0, ll = 0; for (int i = 0; i < u; i++) { aa |= a[i] != 0; ll |= l[i] != 0; } sctx = 7 + aa + ll; }
      int cul = E.lossless ? write_lossless_txb(&k, p, x, y, lev, b->eob[p], b->ymode, sctx, dctx)
                           : code_txb(&k, p, lg, lev, b->eob[p], p == 0 ? b->txtype : uv_txtype(b->uvmode, lg),
                                      b->ymode, sctx, dctx);
      for (int i = 0; i < u; i++) { a[i] = cul; l[i] = cul; }
    }
  } else {
    for (int p = 0; p < 3; p++) for (int i = 0; i < u; i++) { w_aec[p][x4 + i] = 0; w_lec[p][y4 + i] = 0; }
  }
#endif
#ifdef TINY_WIDE_LOSSLESS
  if (record_rate) identity_baseline_bits[y4][x4] = lossless_rate_position(rc) - start_rate;
#endif
#ifdef TINY_STATS
#ifdef TINY_WIDE_LOSSLESS
  if (!writing_endpoint_trial && !writing_identity_trial)
#endif
  ts_block(b, lvl);
#endif
  for (int r = 0; r < u; r++) for (int c = 0; c < u; c++) { w_lvl[y4 + r][x4 + c] = lvl; w_skip[y4 + r][x4 + c] = b->skip; w_ymode[y4 + r][x4 + c] = b->ymode; w_tx[y4 + r][x4 + c] = block_tx_record(*b, n); }
}

#ifdef TINY_THREE_PRICE
#include "rect_write.inc"
#endif
static TINY_WASM_SIZE void write_tree(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, idx = bl_index(lvl, x, y);
  if (lvl == 0) { write_block(rc, x, y, 0); return; }
  const bool crossing = crosses_frame(x, y, lvl);
  int x4 = x >> 2, y4 = y >> 2;
  int ab = has_above(y) && level_above(w_lvl[y4 - 1][x4]) < lvl, lf = has_left(x) && level_left(w_lvl[y4][x4 - 1]) < lvl;
  int pc = (lvl - 1) * 4 + lf * 2 + ab;
#ifdef TINY_THREE_PRICE
  if (E.split[idx] > 1) {
    sink_t k = {rc, 0};
    S(&k, E.mc.partition[pc], rect_partition(E.split[idx]), lvl == 1 ? 4 : 10);
    for (int part = 0; part < rect_parts(E.split[idx]); ++part) write_rect(rc, RectBlock(x, y, lvl, E.split[idx], part));
    return;
  }
#endif
  int sp = crossing || E.split[idx];
  sink_t k = {rc, 0};
  if (crossing) edge_split(&k, E.mc.partition[pc], x, y, lvl);
  else S(&k, E.mc.partition[pc], sp ? 3 : 0, lvl == 1 ? 4 : 10);
  if (!sp) { write_block(rc, x, y, lvl); return; }
  int h = n >> 1;
  for (int i = 0; i < 4; i++) {
    const int bx = x + (i & 1) * h, by = y + (i >> 1) * h;
    if (!crossing || !outside_frame(bx, by)) write_tree(rc, bx, by, lvl - 1);
  }
}

static TINY_WASM_NARROW_SIZE void reset_tree_writer(int bucket) {
  memset(w_aec, 0, sizeof w_aec);
  memset(w_lec, 0, sizeof w_lec);
  memset(w_skip, 0, sizeof w_skip);
  memset(w_ymode, 0, sizeof w_ymode);
  memset(w_tx, 0, sizeof w_tx);
  memset(w_lvl, 0, sizeof w_lvl);
  memcpy(&E.mc, &def_mc, sizeof E.mc);
  memcpy(&E.cc, &def_cc[bucket], sizeof E.cc);
  static const cdf_t filter_defaults[] = {28147, 24902, 20360, 10425};
  static const cdf_t mode_defaults[] = {23819, 19992, 15557, 3210, 0, 0};
  memset(E.fi_cdf, 0, sizeof E.fi_cdf);
  for (int i = 0; i < 4; ++i) E.fi_cdf[i][0] = filter_defaults[i];
  memcpy(E.fim_cdf, mode_defaults, sizeof E.fim_cdf);
}

// ================================================================ rolling window
// What the row of superblocks above leaves behind, per frame column: the reconstruction's bottom row, and per 4x4 cell
// the block state the next row reads as context. The left neighbours stay in the window.
static uint8_t line_rec[3][MAX_FRAME_WIDTH + 128];
enum { MAX_CELLS = MAX_FRAME_WIDTH / 4 };
struct WriterLine { uint8_t skip[MAX_CELLS], ymode[MAX_CELLS], tx[MAX_CELLS], lvl[MAX_CELLS], aec[3][MAX_CELLS], palette[MAX_CELLS], segment[MAX_CELLS]; };
static WriterLine main_line;
static WriterLine *writer_line = &main_line;

template<typename T>
static void shift_columns(T (*plane)[FW], int last = SBX + 63) {   // the last superblock's right column and top corner become the left neighbours
  for (int r = SBY - 1; r < SBY + 64; ++r) plane[r][SBX - 1] = plane[r][last];
}
static TINY_WASM_SIZE void enter_cells(uint8_t (*cells)[MI], const uint8_t *line) {
  for (int r = SBY / 4 - 1; r < SBY / 4 + SB4; ++r) cells[r][SBX / 4 - 1] = cells[r][SBX / 4 + SB4 - 1];
  memcpy(&cells[SBY / 4 - 1][SBX / 4], line + sb_left / 4, SB4);
}
static TINY_WASM_SIZE void leave_cells(const uint8_t (*cells)[MI], uint8_t *line) {
  memcpy(line + sb_left / 4, &cells[SBY / 4 + SB4 - 1][SBX / 4], SB4);
}
// Contexts of the entropy coder at the superblock (sb_left, sb_top), for the frame or for a trial stream.
static TINY_WASM_SIZE void enter_writer(void) {
  WriterLine &line = *writer_line;
  enter_cells(w_skip, line.skip); enter_cells(w_ymode, line.ymode); enter_cells(w_tx, line.tx); enter_cells(w_lvl, line.lvl);
#ifdef TINY_WIDE_LOSSLESS
  if (writing_identity_trial) enter_cells(lossless_segments, line.segment);
#endif
  for (int p = 0; p < 3; ++p) memcpy(w_aec[p] + SBX / 4, line.aec[p] + (sb_left >> shift_x(p)) / 4, SB4);
  memcpy(above_palette + SBX / 4, line.palette + sb_left / 4, SB4);
  if (sb_left == 0) memset(w_lec, 0, sizeof w_lec);
}
static TINY_WASM_SIZE void leave_writer(void) {
  WriterLine &line = *writer_line;
  leave_cells(w_skip, line.skip); leave_cells(w_ymode, line.ymode); leave_cells(w_tx, line.tx); leave_cells(w_lvl, line.lvl);
#ifdef TINY_WIDE_LOSSLESS
  if (writing_identity_trial) leave_cells(lossless_segments, line.segment);
#endif
  for (int p = 0; p < 3; ++p) memcpy(line.aec[p] + (sb_left >> shift_x(p)) / 4, w_aec[p] + SBX / 4, SB4 >> shift_x(p));
  for (int c = SBX / 4; c < SBX / 4 + SB4; ++c)
    line.palette[c - SBX / 4 + sb_left / 4] = blk_at(w_lvl, c, SBY / 4 + SB4 - 1)->pn[0] > 0;
  // Read all records first: blk_at takes the left ones from left_blocks.
  for (int r = SBY / 4; r < SBY / 4 + SB4; ++r) left_blocks[r] = *blk_at(w_lvl, SBX / 4 + SB4 - 1, r);
}
static TINY_WASM_SIZE void enter_superblock(int x, int y) {
  place_superblock(x, y);
  ptag_uv = -1;   // the prepared palette block belongs to the last superblock's coordinates
  for (int p = 0; p < (E.mono ? 1 : 3); ++p) {
    shift_columns(E.rec[p], plane_x(p, SBX + 63));
    memcpy(&E.rec[p][SBY - 1][SBX], line_rec[p] + (x >> shift_x(p)), 128);
  }
  enter_cells(E.mi_skip, main_line.skip); enter_cells(E.mi_ymode, main_line.ymode); enter_cells(E.mi_tx, main_line.tx);
  enter_cells(mi_lvl, main_line.lvl);
  enter_writer();
  load_source(frame_reader);
}
static TINY_WASM_SIZE void leave_superblock(void) {
  for (int p = 0; p < (E.mono ? 1 : 3); ++p) memcpy(line_rec[p] + (sb_left >> shift_x(p)), &E.rec[p][plane_y(p, SBY + 63)][SBX], 64 >> shift_x(p));
  leave_writer();
#ifdef TINY_KEEP_RECON
  if (g_sample_depth == 8) for (int p = 0; p < (E.mono ? 1 : 3); ++p) {   // smaller planes keep the stride
    const int sx = shift_x(p), sy = shift_y(p);
    for (int r = 0; r < (visible_height() + sy) >> sy; ++r)
      memcpy(kept_recon[E.aux] + ((size_t)p * frame_h + (sb_top >> sy) + r) * frame_w + (sb_left >> sx), &E.rec[p][SBY + r][SBX], (visible_width() + sx) >> sx);
  }
#endif
}

#ifdef TINY_WIDE_LOSSLESS
// Alternative codings of a lossless frame: the same decisions written again, with residuals moved outward at the sample
// range's ends or with identity transforms. The decisions of the last superblocks are kept until the group is full, then
// every trial writes the group with its own coder, contexts and line state, so memory does not depend on the frame.
static ReplayBlock (&replay_group)[REPLAY_GROUP] = superblock_store.replay;
static unsigned replay_count;
struct LosslessTrial {
  bool active, identity;
#ifdef TINY_THREE_PRICE
  uint64_t work;   // spent on writing it
#endif
  rc_t rc;
  WriterLine line;
  ModeCtx mc; CoefCtx cc;
  cdf_t fi_cdf[4][3], fim_cdf[6], segment_cdf[3][9];
  uint8_t skip[MIH][MI], ymode[MIH][MI], tx[MIH][MI], lvl[MIH][MI], segments[MIH][MI], lec[3][MIH];
  blk_t left[MIH];
  decltype(rdoq_tables) tables;
  unsigned tables_ready;
};
static LosslessTrial lossless_trials[2];

static TINY_WASM_SIZE void swap_writer(LosslessTrial &t) {
  swap_state(E.mc, t.mc); swap_state(E.cc, t.cc); swap_state(E.fi_cdf, t.fi_cdf); swap_state(E.fim_cdf, t.fim_cdf);
  swap_state(w_skip, t.skip); swap_state(w_ymode, t.ymode); swap_state(w_tx, t.tx); swap_state(w_lvl, t.lvl);
  swap_state(w_lec, t.lec); swap_state(left_blocks, t.left);
  if (t.identity) {
    swap_state(lossless_segments, t.segments); swap_state(lossless_segment_cdf, t.segment_cdf);
    // The identity trial prices its candidates with tables of its own coder; the endpoint trial uses the frame's.
    swap_state(rdoq_tables, t.tables); swap_state(rdoq_tables_ready, t.tables_ready);
  }
}
// Expects the frame's writer state freshly reset.
static TINY_WASM_SIZE void start_lossless_trial(LosslessTrial &t, bool identity) {
  const auto keep = [](auto &to, const auto &from) { memcpy(&to, &from, sizeof to); };
  memset(&t.line, 0, sizeof t.line);
  t.active = true;
#ifdef TINY_THREE_PRICE
  t.work = 0;
#endif
  t.identity = identity;
  rc_init(&t.rc);
  keep(t.mc, E.mc); keep(t.cc, E.cc); keep(t.fi_cdf, E.fi_cdf); keep(t.fim_cdf, E.fim_cdf);
  keep(t.skip, w_skip); keep(t.ymode, w_ymode); keep(t.tx, w_tx); keep(t.lvl, w_lvl); keep(t.lec, w_lec);
  memset(t.segments, 0, sizeof t.segments);
  keep(t.segment_cdf, lossless_segment_defaults);
  t.tables_ready = 0;
}
static TINY_WASM_SIZE void record_replay(void) {
  ReplayBlock &r = replay_group[replay_count++];
  r.x = sb_left; r.y = sb_top;
  memcpy(r.qc, E.qc, sizeof r.qc);
  for (int p = 0; p < 2; ++p) copy_palette_map(r.pm[p], 64, &E.pm[p][SBY][SBX], FW, 64);
  memcpy(r.bl, E.bl, sizeof r.bl);
  memcpy(r.split, E.split, sizeof r.split);
  for (int i = 0; i < SB4; ++i) memcpy(r.baseline[i], &identity_baseline_bits[SBY / 4 + i][SBX / 4], sizeof r.baseline[i]);
}
// Writes the kept superblocks into every trial. A trial that reaches `limit` bytes cannot win any more.
static TINY_WASM_SIZE void replay_superblocks(size_t limit) {
  const bool recording = record_identity_baseline;
  record_identity_baseline = false;
  const int left = sb_left, top = sb_top;
#if !defined(TINY_STATS) || defined(TINY_THREE_PRICE)
  const auto samples = sample_work, coding = coding_work;   // the search's work limits do not see the trials
#ifdef TINY_THREE_PRICE
  const auto units = tp_work;
#endif
#endif
  for (LosslessTrial &t : lossless_trials) {
    if (!t.active) continue;
#ifdef TINY_THREE_PRICE
    const uint64_t start = tp_work;
#endif
    writing_identity_trial = t.identity;
    writing_endpoint_trial = !t.identity;
    swap_writer(t);
    writer_line = &t.line;
    for (unsigned i = 0; i < replay_count && t.rc.n < limit; ++i) {
      const ReplayBlock &r = replay_group[i];
      place_superblock(r.x, r.y);
      memcpy(E.qc, r.qc, sizeof r.qc);
      for (int p = 0; p < 2; ++p) copy_palette_map(&E.pm[p][SBY][SBX], FW, r.pm[p], 64, 64);
      memcpy(E.bl, r.bl, sizeof r.bl);
      memcpy(E.split, r.split, sizeof r.split);
      for (int k = 0; k < SB4; ++k) memcpy(&identity_baseline_bits[SBY / 4 + k][SBX / 4], r.baseline[k], sizeof r.baseline[k]);
      load_source(frame_reader);
      enter_writer();
      write_tree(&t.rc, SBX, SBY, 4);
      leave_writer();
    }
#ifdef TINY_THREE_PRICE
    t.work += tp_work - start;
#endif
    if (t.rc.n >= limit) { t.active = false; tiny_output_drop(t.rc); }
    swap_writer(t);
  }
  writer_line = &main_line;
  writing_identity_trial = writing_endpoint_trial = false;
  record_identity_baseline = recording;
  replay_count = 0;
  sb_left = left; sb_top = top;
#if !defined(TINY_STATS) || defined(TINY_THREE_PRICE)
  sample_work = samples; coding_work = coding;
#ifdef TINY_THREE_PRICE
  tp_work = units;
#endif
#endif
}
// Only the smallest coding goes on when the space left could run out before the next group is written: another
// coding of 16 superblocks takes at most 25 chunks. The frame's own coder keeps counting, its contexts steer the search.
static TINY_TP_SIZE void thin_lossless_trials(rc_t &rc) {
  ByteStream *all[3] = {&rc, &lossless_trials[0].rc, &lossless_trials[1].rc}, *best = nullptr;
  bool alive[3] = {!rc.lost, lossless_trials[0].active, lossless_trials[1].active};
  unsigned count = 0;
  for (int i = 0; i < 3; ++i) if (alive[i]) { ++count; if (!best || all[i]->n < best->n) best = all[i]; }
  if (count < 2 || tiny_output.count - tiny_output.used >= 25 * count) return;
  for (int i = 0; i < 3; ++i) if (alive[i] && all[i] != best) {
    tiny_output_drop(*all[i]);
    if (i) lossless_trials[i - 1].active = false;
  }
}
#endif

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix) {
#ifdef TINY_THREE_PRICE
  (void)mix;
  return double(tp_work) / 4096;   // exact: the counter sum is an integer in Q12
#elif defined(TINY_STATS)
  const auto samples = tiny_wk[WK_pred_px] + tiny_wk[WK_edge_px] + tiny_wk[WK_tx_px] +
    tiny_wk[WK_fdct_lee] + tiny_wk[WK_fmm_ops] + tiny_wk[WK_itx_px] + tiny_wk[WK_cfl_px] +
    tiny_wk[WK_sad_px] + tiny_wk[WK_pal_prep_px] + tiny_wk[WK_pal_build_ops] + tiny_wk[WK_pal_fill_px] +
    768 * tiny_wk[WK_leaf] + E.transform_setup_cost * tiny_wk[WK_cp] +
    E.tiny_transform_setup_cost * tiny_wk[WK_cp4];
  const auto coding = tiny_wk[WK_rdoq_coef] + tiny_wk[WK_pal_map_px] + tiny_wk[WK_txb_coef] +
    tiny_wk[WK_rc_sym] + tiny_wk[WK_br];
  return tuning::operation_work(samples, coding, mix);
#else
  return tuning::operation_work(sample_work + uint64_t(E.transform_setup_cost) * transform_calls +
                                uint64_t(E.tiny_transform_setup_cost) * tiny_transform_calls,
                                coding_work, mix);
#endif
}
#endif

// ================================================================ frame driver

// Defensive invariant check: never emit an invalid alpha frame (fully transparent and opaque samples are exact).
static bool alpha_exact;

// Encodes frame_input (4:4:4) into an OBU stream. Returns size.
#ifdef TINY_THREE_PRICE
static tuning::three_price::Model tp_model;
static FrameStats tp_stats;   // colour's, when tiny_tp_plan() has measured it
static bool tp_measured;

// The first pass over a frame whose search is priced.
static TINY_WASM_SIZE void measure_lossy(FrameStats &stats) {
  const int64_t steps = int64_t(frame_w - 1) * frame_h + int64_t(frame_w) * (frame_h - 1);   // between neighbours
  StatsWanted want = {};
  want.content = true;
  want.colours = E.aux || E.settings->photo || E.settings->ief == 2;
  if (!E.aux) {
    want.neutral = (int64_t)(E.settings->gcd * frame_w * frame_h);
    want.flat = (int64_t)(E.settings->afl * steps);
    want.hard = (int64_t)(E.settings->abg * steps);
  }
  tp_ctl.gather(sb_columns() * sb_rows(), E.aux);
  measure_frame(stats, want, [] { tp_ctl.add(superblock_index(), superblock_features()); });
}
static int subsampling, coded_subsampling;   // for the next images; of the last colour frame
extern "C" void tiny_subsample(int mode) { subsampling = mode; }
static void set_subsampling(bool colour) { ss_x = colour && subsampling != TINY_444; ss_y = colour && subsampling == TINY_420; }
extern "C" int tiny_subsampled(void) { return coded_subsampling; }
// What the same choices take with fewer chroma samples: 7/8 of 4:4:4's work in 4:2:0, 15/16 in 4:2:2 (work at equal prices on 29
// photo tiles, settings 1 to .5). Only the time target follows it.
static int64_t sampled_work(int64_t work) { return work * (16 - ss_x - ss_y) >> 4; }
static double effort_setting = -1;   // three_price.hpp; below 0: speed alone
static bool effort_alone;
extern "C" void tiny_effort(double effort, int alone) { effort_setting = effort; effort_alone = effort >= 0 && alone; }
// `spent`: work of an exact alpha frame coded before, off the budget. `keep_price`: colour set it.
static TINY_WASM_SIZE void start_controller(double speed, int64_t spent, bool keep_price) {
  namespace tp = tuning::three_price;
  // Effort alone has a price and no target.
  const int64_t budget = effort_alone ? 0 : sampled_work(tp::budget(speed) * (int64_t(frame_w) * frame_h) / 65536);
  const int price = tp::effort_exponent(speed);
  tp_ctl.dearest = effort_setting >= 0 ? tp::effort_exponent(effort_setting) : tp::price_end;
  tp_ctl.cheapest = (price < tp_ctl.dearest ? price : tp_ctl.dearest) - 80;
  tp_ctl.start(tp_model, tp::calibration.option_count, budget - spent, keep_price);
}
#endif

#ifdef TINY_THREE_PRICE
// Lossless has no controller: the price of work follows from the setting alone.
static int lossless_price_exponent(double speed) { return -176 - int(144 * (1 - speed)); }
#endif
#ifdef TINY_THREE_PRICE
// The error a bit must save, relative to the squared DC step, that belongs to a quantizer. From qindex 152 up it rises to
// twice as much at 252: with coarse steps the coefficients that are left are few and dear.
static TINY_WASM_SIZE float relative_price(int qindex) { return 0.0286f * (qindex > 152 ? float(qindex - 52) / 100 : 1); }
struct ErrorPrice { int qindex; float lambda; };   // lambda: before the setting `lam`
// The one front end of the quality scale: dB -> price of a bit in squared error -> the quantizer that goes with that price.
// The price is continuous; between two quantizers it does the rest. Everything else in the encoder follows from the two.
static TINY_TP_APART TINY_WASM_SIZE ErrorPrice error_price(tiny_quality quality) {
  if (!dc_q[0]) fill_quantizers();   // every encode comes by here before it needs them
  if (tiny_exact(quality)) return {0, 1};
  constexpr double octave = 2.46, one = 55.0;   // dB per factor 2; where the price is 1
  double e = (one - quality.db) / octave;
  e = e < 0.87 ? 0.87 : e > 16.66 ? 16.66 : e;   // of the finest and the coarsest quantizer
  const float lambda = float(tuning::exp2_delta(e));
  const auto usual = [](int i) { return relative_price(i) * dc_q[i] * dc_q[i]; };
  int i = 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
  while (i < 255 && usual(i) * usual(i + 1) < lambda * lambda) ++i;
  return {i, lambda};
}
int tiny_qindex(tiny_quality quality) { return error_price(quality).qindex; }
#endif
static TINY_WASM_SIZE long encode_frame(int alpha, int identity, tiny_quality quality, tiny_frame *out,
                         const double *speed,
                         int color_filter_adjustment, double alpha_work, double *frame_work,
                         bool check_palette_edges) {
  E.settings = &base_settings;
  tiny_settings frame_settings;
  E.speed_choices = NULL;
#ifdef TINY_THREE_PRICE
  target.weight = 0;
#endif
#ifdef TINY_THREE_PRICE
  const ErrorPrice price = error_price(quality);
  E.qidx = price.qindex;
  E.cfl_dc_trial_share = float(tuning::Ramp{0, 1, {100, 140}}(E.qidx));
#else
  E.cfl_dc_trial_share = float(tuning::Ramp{1, 0, {44, 60}}(quality));
#endif
#ifdef TINY_CPP_FEEDBACK
  E.budget_floor = nullptr;
#ifndef TINY_THREE_PRICE
  E.cheap_budget_floor = nullptr;
  E.tiny_transform_setup_cost = 0;
#endif
  E.alpha_budget_floor = nullptr;
  E.spare_parent_trials = 0;
  E.transform_setup_cost = 0;
#ifndef TINY_THREE_PRICE
  E.reserve_candidates = false;
#endif
  E.chroma_rate_increase = 0;
  E.block_work_limited = false;
#endif
  ptag_uv = -1;   // new frame: no prepared palette block
  static int tables_ready;
  if (!tables_ready) {
#ifdef TINY_STATS
    uint64_t wk0[WK_N]; memcpy(wk0, tiny_wk, sizeof wk0);   // one-time table set-up is not counted (first encode = later ones)
#endif
    init_costs();
    init_transforms();
    init_iscan();
    init_eob_index();
    unpack_cdfs();
    tables_ready = 1;
#ifdef TINY_STATS
    memcpy(tiny_wk, wk0, sizeof wk0);
#endif
  }
#ifdef TINY_THREE_PRICE
  tp_work = 0;
  memset(tp_race, 0, sizeof tp_race);   // the last image's: blocks cut by the edge skip levels and would read them
#elif defined(TINY_CPP_FEEDBACK) && !defined(TINY_STATS)
  sample_work = coding_work = 0;
  prefix_rdoq_work = 0;
  transform_calls = tiny_transform_calls = 0;
#endif
#ifdef TINY_CPP_FEEDBACK
  const double initial_work = frame_work ? measured_work(tuning::tile_work_mix) : 0;
#else
  (void)alpha_work;
  (void)frame_work;
#endif
#ifndef TINY_THREE_PRICE
  WK(frames, 1);
#endif
  alpha_exact = true;
  // alpha: monochrome frame, lossless by default, else lossy through the normal search with the two absent
  // chroma planes held at 128, so every chroma candidate codes nothing and costs nothing (no chroma syntax is written).
#ifdef TINY_THREE_PRICE
  set_subsampling(!alpha && !identity && tiny_lossy(quality));
#endif
  E.aux = alpha; E.lossless = tiny_exact(quality);   // colour: lossless needs the identity matrix (tiny_encode_rgba)
#ifndef TINY_THREE_PRICE
  E.quality = quality;
  int q = ((100 - quality) * 63 + 50) / 100;
  E.qidx = E.lossless ? 0 : quantizer_to_qindex(q) > 1 ? quantizer_to_qindex(q) : 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
#endif
  E.dcq = dc_q[E.qidx]; E.acq = ac_q[E.qidx];
  E.uv_ac_delta = 0; E.uv_acq = E.acq;
#ifdef TINY_THREE_PRICE
  E.lambda = E.lossless ? 1.0f : price.lambda * E.settings->lam;   // SSE per bit
#else
  E.lambda = E.lossless ? 1.0f : 0.0286f * E.dcq * E.dcq * E.settings->lam;      // SSE per bit
#endif
  // First pass: what the whole frame looks like.
  FrameStats stats;
  StatsWanted want = {};
  want.blocks = E.lossless;
  want.colours = !alpha && (E.settings->photo || E.settings->ief == 2);
  want.noise = alpha && !E.lossless;
  want.edges = !alpha;
#ifdef TINY_THREE_PRICE
  want.edges = check_palette_edges;
#endif
#ifdef TINY_WIDE_LOSSLESS
  want.endpoints = explicit_lossless_search && E.lossless;
#endif
#ifndef TINY_THREE_PRICE
  want.scores = !alpha && !E.lossless;
  want.range_cap = 4 * (E.acq / 8 + 1);
  want.visibility = frame_input.translucent && !alpha;
#endif
  for (int p = 0; p < 3; ++p) { memset(E.src[p], 128, sizeof E.src[p]); memset(E.rec[p], 128, sizeof E.rec[p]); }
  const int64_t steps = int64_t(frame_w - 1) * frame_h + int64_t(frame_w) * (frame_h - 1);   // between neighbours
  want.neutral = (int64_t)(E.settings->gcd * frame_w * frame_h);
  want.flat = (int64_t)(E.settings->afl * steps);
  want.hard = (int64_t)(E.settings->abg * steps);
#ifdef TINY_THREE_PRICE
  if (!alpha && tp_measured) {
    tp_measured = false;
    stats = tp_stats;
    keep_source = sb_columns() * sb_rows() <= 16;
  } else if (speed && !E.lossless) measure_lossy(stats);
  else
#endif
  measure_frame(stats, want, [] {});
  const int64_t frame_pixels = int64_t(frame_w) * frame_h;
  // Work budgets and counts fitted on 256x256 tiles scale with the pixels.
  const double frame_area = double(frame_pixels) / 65536;
  const int64_t edge_samples = positions(1, 4, frame_w) * positions(1, 4, frame_h);
  // Broad luma steps favor the exact palette or a split into smaller
  // blocks. Keep approximate palettes for smooth tiles and alpha layers.
  // Require at least one strong step in eight sampled directions.
  if (check_palette_edges && stats.luma_edges * 8 >= 2 * edge_samples) {
    frame_settings = *E.settings;
    frame_settings.llr = 0;
    E.settings = &frame_settings;
  }
  E.grey = stats.grey;   // grey colour frame (R = G = B: both chroma planes exactly 128): DC chroma is exact, other chroma modes cannot win
  E.mono = alpha || (g_sample_depth == 8 && !identity && E.settings->gmono && E.grey);
#ifdef TINY_THREE_PRICE
  if (E.mono) set_subsampling(false);
  if (!alpha) coded_subsampling = ss_x + ss_y;
  WK(frames, alpha ? frame_pixels / 4 : frame_pixels);
#endif
  memset(&main_line, 0, sizeof main_line);
  int bucket = E.qidx <= 20 ? 0 : E.qidx <= 60 ? 1 : E.qidx <= 120 ? 2 : 3;
  reset_tree_writer(bucket);
  g_fion = 0;
  g_llsm = 0;
  if (E.lossless) {   // filter intra only on frames with enough smooth, non-flat 4x4 blocks (hillshade-like alpha);
    // elsewhere its per-block flag costs time and saves nothing
    g_llsm = stats.blocks && stats.smooth_blocks * 1000 >= stats.blocks * E.settings->fif; g_fion = E.settings->fi && g_llsm;
#ifdef TINY_THREE_PRICE
    g_fion = 0;   // its flag costs as much as it saves
#endif
  }
  bytes_t o = {0};
#ifndef TINY_THREE_PRICE
  g_photo = 0;
  g_lowcol = 0;
#endif
#ifdef TINY_STATS
  memset(tiny_st[alpha], 0, sizeof tiny_st[alpha]);
#endif
  int nu = 0;
  if (!alpha && (E.settings->photo || E.settings->ief == 2)) {      // count distinct colours: maps have a few thousand, photographs tens of thousands
    nu = int(stats.colours);
    // Greyscale tiles have at most 256 colours, so the colour count cannot tell a scanned / shaded relief from a flat map:
    // there, photo coding when the luma has many soft steps (1..3 levels) between neighbours. Fitted on forced photo / map
    // encodes of 1016 tiles (cartography decides): chroma deviation < g_gcd, soft-step share > g_gsoft.
    int gphoto = 0;
    if (E.settings->gsoft > 0 && stats.chroma < want.neutral)
      gphoto = stats.soft > (int64_t)(E.settings->gsoft * steps);
    // Aerial photographs of forest, fields, snow or water can have fewer colours than the photo threshold, yet code far
    // better as photos (-11 % at equal PSNR at effort 0, -37 % at effort 2). Unlike maps of the same colour count they have
    // almost no exactly equal neighbours (maps: flat fills; aerial: sensor and JPEG noise) and almost no steps of 48+ luma
    // levels (maps: lines, text, outlines). Both shares are needed: shaded-relief maps have few hard steps but many flat runs,
    // scanned maps few flat runs but many hard steps. Fitted on 1016 tiles: no map tile has both shares below 1.38x the thresholds (nearest: shaded glacier on IGN Plan,
    // 0.21 flat), aerial tiles are at <= 0.11 flat (one at 0.16), <= 0.04 hard steps.
    int aphoto = 0;
    if (E.settings->photo && E.settings->afl > 0 && !gphoto && nu > E.settings->anu && nu <= E.settings->photo && stats.chroma >= want.neutral) {
      aphoto = stats.flat < want.flat && stats.hard < want.hard;
#ifdef TINY_DEV
      if (E.settings->slog == 2) fprintf(stderr, "AER %d %.4f %.4f %.3f %d\n", nu, (float)stats.flat / steps, (float)stats.hard / steps, (float)stats.chroma / frame_pixels, aphoto);
#endif
    }
#ifdef TINY_STATS
    tiny_st[0][TS_gphoto] = gphoto; tiny_st[0][TS_ncolours] = nu;
#endif
#ifndef TINY_THREE_PRICE
    if (E.settings->photo) {
      g_photo = nu > E.settings->photo || gphoto || aphoto;
      g_lowcol = nu <= 300;                 // palette-quantised source (e.g. OpenTopoMap): fewer palette candidates are enough
    }
#endif
    nu = gphoto || aphoto ? 1 << 30 : nu;   // greyscale and low-colour aerial photo tiles also get the intra edge filter
  }
  tuning::SearchSettings choices;
#ifndef TINY_THREE_PRICE
  // Measure unstructured, non-endpoint alpha texture. For white noise the
  // mean absolute second difference is close to twice the first; ramps
  // have almost zero second difference. Exclude endpoint triples so that
  // antialiased masks retain their normal search allocation.
  double alpha_search_speed;
  if (speed && alpha && !E.lossless && alpha_even_work && alpha_even_work < 5 && *speed < 1) {
    const double rough = stats.noise_first ? double(stats.noise_second)/stats.noise_first : 0;
    const double activity = stats.noise_triples ? double(stats.noise_first)/ (2*stats.noise_triples) : 0;
    const int64_t sampled = positions(1, 2, frame_w - 1) * positions(1, 2, frame_h - 1);
    const double coverage = sampled ? double(stats.noise_triples)/(2*sampled) : 0;
    const double noise = tuning::Ramp{0,1,{0.55,0.82}}(rough) *
                         tuning::Ramp{0,1,{1.5,4.0}}(activity) *
                         tuning::Ramp{0,1,{0.50,0.90}}(coverage);
    // Preserve the public speed ordering, but taper the optional work on
    // noisy planes toward the fast policy. Mandatory repair is unchanged.
    const double taper = alpha_even_work == 3 ? 0.65 : alpha_even_work == 4 ? 0.45 : 0.85;
    alpha_search_speed = *speed + noise * taper * (1-*speed);
    speed = &alpha_search_speed;
  }
#endif
#ifdef TINY_THREE_PRICE
  // Lossy search is placed by the three-price path; the block-local best policy is one of its options.
  const bool three_price = speed && !E.lossless;
  if (speed) {
#ifdef TINY_THREE_PRICE
    // The lossy options start from the fast settings; lossless uses the full ones, and buys its trials.
    static constexpr tuning::SearchAllocation start[] = {tuning::lossy_search(1.0), tuning::lossless_search(0.0)};
    choices.prepare(*E.settings, start[E.lossless]);
#else
    choices.prepare(*E.settings, tuning::search_allocation(E.lossless, three_price ? 1 : alpha ? 0 : *speed));
#endif
#else
  // The credit changes the budget. The feedback ramp uses the public speed.
  const double feedback_speed = speed ? *speed : 1;
  double best_budget_speed;
  if (speed && !E.lossless && !E.aux) {
    best_budget_speed = tuning::best_search_budget_speed(*speed, E.quality);
    speed = &best_budget_speed;
  }
  const auto best_mix = speed && !E.lossless && !E.aux
      ? tuning::best_search_mix(*speed) : tuning::BestSearchMix{speed ? *speed : 1, 0};
  tiny_settings tuned_best;
  if (best_mix.tuned_share > 0) tuned_best = tuning::resolve_block_local_best(*E.settings);
  if (speed) {
    choices.prepare(*E.settings, tuning::search_allocation(E.lossless, best_mix.stock_speed));
    if (best_mix.tuned_share > 0) choices.mix_local_best(tuned_best, best_mix.tuned_share);
#endif
#ifdef TINY_TUNABLE
    // Development-only measurements: isolate donor and recipient costs at
    // the original public speed. No noise remapping in kernel-only mode 5.
    if (alpha && !E.lossless && alpha_even_work == 5 && alpha_exchange_probe) {
      for (unsigned i=0;i<=choices.count;++i) {
        auto &p=choices.values[i];
        if (alpha_exchange_probe & 1) {
          p.dr=1; p.k=1; p.k_fraction=0; p.txk=1; p.xm=0; p.pxs=0;
        }
        if (alpha_exchange_probe & 2) tuning::set_partition(p,3);
        if (alpha_exchange_probe & 4) p.rqe=16;
        if (alpha_exchange_probe & 8) { p.pit=5; p.pld=0; p.pscr=0; }
      }
    }
#endif
    E.settings = &choices.values[0];
    if (choices.count) E.speed_choices = &choices;
  }
#ifdef TINY_CPP_FEEDBACK
  const unsigned superblocks = sb_columns() * sb_rows();
#ifdef TINY_THREE_PRICE
  // Shares of the choices that depend on how coarse the quantizer is.
  const double coarse = tuning::Ramp{0, 1, {100, 152}}(E.qidx);
  const double coarse_parent_trials = tuning::Ramp{0, 4, {120, 141}}(E.qidx);
  const double fine = tuning::Ramp{1, 0, {56, 85}}(E.qidx);
#else
  const double lower_quality = tuning::Ramp{1, 0, {40, 60}}(E.quality);
  const double low_quality_parent_share = tuning::Ramp{1, 0, {44, 56}}(E.quality);
  const double high_quality_parent_share = tuning::Ramp{0, 1, {66, 78}}(E.quality);
  const double low_quality_trials = E.quality < 47 ? 4 : 2;
  constexpr int mid_quality_chroma_ac_offset = 8;
  constexpr int high_quality_chroma_ac_offset = 8;
  E.reserve_candidates = E.quality >= 76;
#endif
  E.child_transform_search = ChildTransformSearch::Normal;
#ifdef TINY_THREE_PRICE
  // Coding choices that follow the quantizer keep their full-strength form at every budget; only the search
  // placement depends on speed.
  const double transform_setup_share = three_price
      ? tuning::Ramp{1, 0, {111, 136}}(E.qidx) * tuning::Ramp{0, 1, {66, 91}}(E.qidx) : 0;
  const unsigned parent_trial_limit = unsigned(coarse_parent_trials + 2 * fine + 3 * transform_setup_share + 0.5);
  E.transform_setup_cost = unsigned(256 * transform_setup_share + 0.5);
  E.chroma_rate_increase = float(0.1 * fine);
  const double coefficient_rate_weight = 0.86 - 0.05 * coarse;
  const double coefficient_search = tuning::Ramp{1, 0, {152, 200}}(E.qidx);
  E.split_score_margin = E.split_probe_share = E.chroma_angle_share = 0;
  if (three_price) {
    const double chroma_ac_offset = 8 * (transform_setup_share + fine);
    if (!E.mono && chroma_ac_offset > 0) {
      E.uv_ac_delta = int(chroma_ac_offset + 0.5);
      E.uv_acq = ac_q[clampi(E.qidx + E.uv_ac_delta, 0, 255)];
    }
    E.split_score_margin = float(tuning::Ramp{1.1f, 0, {50, 131}}(E.qidx));
    E.split_probe_share = float(coarse);
    E.chroma_angle_share = float(tuning::Ramp{1, 0, {100, 126}}(E.qidx));
  }
#else
  double coherent_filter_strength = 0;
  const bool tile_budget = work_feedback_mode == tuning::WorkFeedbackMode::TileBudget;
  const double feedback_strength = speed ? tuning::Ramp{0, 1, {0.52, 0.56}}(feedback_speed) : 0;
  const double lossy_price = speed && tile_budget && !E.lossless && !E.aux
      ? tuning::lossy_search.at(*speed).price : 0;
  E.lossy_cutback = float(tuning::lossy_cutback_share(lossy_price));
  const bool use_feedback = work_feedback_mode != tuning::WorkFeedbackMode::Off &&
                            !E.lossless && !E.aux && feedback_strength > 0 &&
                            (*speed < 1 || E.lossy_cutback > 0);
  const auto feedback_work_mix = tile_budget ? tuning::tile_work_mix : tuning::portable_work_mix;
  const double requested_speed = use_feedback ? *speed : 1;
  const double transform_setup_share = use_feedback && tile_budget
      ? tuning::Ramp{0, 1, {46, 56}}(E.quality) * tuning::Ramp{1, 0, {64, 74}}(E.quality)
      : 0;
  const double spare_parents = low_quality_trials * low_quality_parent_share + 2 * high_quality_parent_share +
                                3 * transform_setup_share;
  const unsigned parent_trial_limit = unsigned(feedback_strength * spare_parents + 0.5);
  E.transform_setup_cost = unsigned(256 * feedback_strength * transform_setup_share + 0.5);
  E.tiny_transform_setup_cost = unsigned(64 * feedback_strength * lower_quality + 0.5);
  const double chroma_ac_offset = mid_quality_chroma_ac_offset * transform_setup_share +
                                  high_quality_chroma_ac_offset * high_quality_parent_share;
  if (use_feedback && tile_budget && !E.mono && chroma_ac_offset > 0) {
    E.uv_ac_delta = int(feedback_strength * chroma_ac_offset + 0.5);
    E.uv_acq = ac_q[clampi(E.qidx + E.uv_ac_delta, 0, 255)];
  }
  E.chroma_rate_increase = float(0.1 * feedback_strength * high_quality_parent_share);
  const double coefficient_rate_weight = 0.86 - 0.05 * lower_quality;
  const double coefficient_search = use_feedback && tile_budget
      ? tuning::Ramp{1, 0, {0.78 + 0.02 * lower_quality, 0.86}}(requested_speed) *
        tuning::Ramp{0, 1, {20, 40}}(E.quality) * feedback_strength
      : 0;
  E.split_score_margin = use_feedback && tile_budget
      ? float(feedback_strength * tuning::Ramp{0, 1.1f, {48, 80}}(E.quality))
      : 0;
  E.split_probe_share = use_feedback && tile_budget
      ? float(tuning::Ramp{1, 0, {0.82, 0.88}}(requested_speed) *
              lower_quality * feedback_strength)
      : 0;
  E.chroma_angle_share = use_feedback && tile_budget
      ? float(tuning::Ramp{1, 0, {0.82, 0.88}}(requested_speed) *
              tuning::Ramp{0, 1, {50, 60}}(E.quality) * feedback_strength)
      : 0;
  double budget_speed = requested_speed;
#ifndef TINY_THREE_PRICE   // these reach the ordinary search and filters only
  if (use_feedback && tile_budget && !E.mono && transform_setup_share > 0 && edge_samples) {
    // Transfer optional work around a fixed chroma-edge density.
    // This uses source samples and the existing logarithmic work scale.
    const double share = double(stats.strong_chroma) / (2 * edge_samples);
    const double transfer = (share - 1.0 / 24) * 12 * transform_setup_share;
    const double bounded = transfer < -0.20 ? -0.20 : transfer > 0.25 ? 0.25 : transfer;
    const double extra = tuning::exp2_delta((1 - requested_speed) * tuning::speed_log_span) - 1;
    budget_speed = 1 - tuning::cost_log2(1 + extra * (1 + feedback_strength * bounded)) / tuning::speed_log_span;
  }
  if (use_feedback && tile_budget && E.quality > 66 && edge_samples) {
    // Reserve additional search for coherent fills and edges, where
    // another partition or predictor may replace substantial residual.
    const double sample_count = double(edge_samples);
    const auto flat = stats.flat_samples, small_edges = stats.small_edges, strong_edges = stats.strong_edges;
    if (E.quality >= 76 && E.quality <= 86 && !color_filter_adjustment)
      coherent_filter_strength = tuning::Ramp{0, 1, {0.030, 0.055}}(
          (flat / sample_count) * (strong_edges / sample_count));
    const double quality_share = tuning::Ramp{0, 1, {66, 76}}(E.quality);
    constexpr double edge_budget_gain = 1.8;
    const double transfer = edge_budget_gain * quality_share *
        (0.42 * (flat / sample_count - 0.40) - 0.36 * (small_edges / sample_count - 0.20));
    const double bounded = transfer < -0.26 ? -0.26 : transfer > 0.26 ? 0.26 : transfer;
    const double extra = tuning::exp2_delta((1 - budget_speed) * tuning::speed_log_span) - 1;
    budget_speed = 1 - tuning::cost_log2(1 + extra * (1 + feedback_strength * bounded)) /
        tuning::speed_log_span;
  }
#endif
  tuning::WorkFeedback feedback(superblocks, requested_speed);
  const auto color_budget = tuning::fast_color_budget(alpha_work / frame_area, E.lossy_cutback, lossy_price);
  E.palette_search_share = color_budget.palette_search_share;
  E.split_work_price = color_budget.split_work_price;
  tuning::TileWorkFeedback tile_feedback(superblocks, budget_speed, color_budget.reference_work * frame_area);
  const auto &local_base = *E.settings;
  tuning::SearchSettings local_choices;
  tuning::SearchSettings budget_floor;
  tiny_settings cheap_budget_floor;
  if (use_feedback && tile_budget && block_rate_feedback) {
    budget_floor.prepare(local_base, tuning::search_allocation(false, 1.0));
    E.budget_floor = &budget_floor.values[0];
    if (E.lossy_cutback > 0) {
      cheap_budget_floor = *E.budget_floor;
      cheap_budget_floor.ml = 1;
      cheap_budget_floor.rqe = 2;
      cheap_budget_floor.dr = 1;
      cheap_budget_floor.pa = 16;
      cheap_budget_floor.kv = 3;
      // Reuse the CfL residual when it is likely to beat DC. Spend
      // the saved transform work on the lower split trial price.
      cheap_budget_floor.ucs = E.split_work_price > tuning::fast_color_trial_price ? 85 : 0;
      cheap_budget_floor.cs = 1;
      E.cheap_budget_floor = &cheap_budget_floor;
    }
  }
#endif
#endif
#ifdef TINY_THREE_PRICE
  namespace tp = tuning::three_price;
  const tiny_settings &local_base = *E.settings;
  static tiny_settings tp_option[tp::max_options];
  tiny_settings tp_forced;
  const float tp_probe_share = E.split_probe_share, tp_angle_share = E.chroma_angle_share;
  tp_blocks.active = false;
  tp_blocks.real_sum = tp_blocks.model_sum = 0;
  // Priors (measured on map tiles and photos): share of the offered bytes saved, work units per trial.
  tp_merge_trial[0].reset(0.4f, 600); tp_merge_trial[1].reset(0.4f, 1000);
  tp_type_trial[0].reset(0.01f, 80); tp_type_trial[1].reset(0.01f, 250);
  tp_split_trial.reset(0.01f, 400);
  reset_leaf_trials(); reset_rect_trials(); finish_trial.reset(); slope_trial.reset(); uv_screen.reset(); uv_code.reset(); child_trial.reset(); tp_whole_trial.reset();
  lossless_mode_gap = 256 * (16 + int(40 * (speed ? 1 - *speed : 1)));
  lossless_mode_trials = !speed ? 6 : *speed > 0.95 ? 5 : *speed > 0.6 ? 6 : *speed > 0.2 ? 8 : 14;
  if (E.lossless) {
    memset(tp_sb_kind, 0, sizeof tp_sb_kind);
    // What an approximate palette of an 8x8 and of a 16x16 block saves, and its work, measured. Tiles differ a hundredfold,
    // the blocks of one tile little.
    tp_approximate_palette[0].reset(E.aux ? 9 : 7, E.aux ? 540 : 1150);
    tp_approximate_palette[1].reset(E.aux ? 4.6f : 3.8f, E.aux ? 1400 : 3300);
    // By octaves of the palette's bits, from 32 on: the share it saves and its work, measured.
    static constexpr uint8_t saved[8] = {37, 38, 70, 77, 118, 100, 100, 100}, cost[8] = {8, 10, 11, 13, 21, 25, 25, 25};
    for (int i = 0; i < 8; ++i) tp_exact_split[i].reset(saved[i] * 0.001f, 100 * cost[i]);
    for (auto &trial : tp_further_sizes) trial.reset(0.1f, 300);
    // Beside lossy colour the price that colour paid; else what it typically pays at this speed.
    tp_blocks.trial_price = alpha && tp_measured ? tp_ctl.price : speed ? tp::price_q32(lossless_price_exponent(*speed)) : 0;
  }
  if (three_price) {
    tp_last_class = E.mono;
    tp::Features::grey = E.mono;
    tp_ctl.totals(tp_last_features);
    tp::interpolate(tp_model, E.qidx, tp_blocks.proposal_work, tp_blocks.proposal_saving);
    const double extra_coefficients = coefficient_search * (1 - transform_setup_share);
    const auto resolve = [&](tiny_settings &s, tp::Config c) {
      s = local_base;
      if (c.kind == 2) s = tuning::resolve_block_local_best(local_base);
      else {
        tuning::set_search_defaults(s);
        tuning::set_partition(s, c.partition);
        s.sp8 = 40;   // every level takes the strict good-enough stop at 8x8
        tuning::set_chroma_palette(s, c.chroma);
        tuning::set_luma_transform(s, c.luma);
        tuning::set_lossless(s, tuning::lossless_work.samples.segments);
      }
      s.rng = 24;   // the full coarse range: a dearer level never drops trials of a cheaper one
      if (c.kind == 1) {   // the cheap search: an ordinary option, priced by mu like every other
        s.ml = 1; s.dr = 1; s.pa = 16; s.kv = 3; s.ucs = 0; s.cs = 1;
      }
      if (c.extras && extra_coefficients > 0) {
        s.rq = float(0.80 + (coefficient_rate_weight - 0.80) * extra_coefficients);
        s.qr = float(0.55 + (0.58 - 0.55) * extra_coefficients);
        s.rqe = 8 + int(8 * extra_coefficients + 0.5);
      }
      s.cfr = 0;   // the fitted CfL slope: neighbours with less squared error cost more bits than they save
      s.tp_cheap = c.kind == 1;
    };
    for (unsigned i = 0; i < tp::calibration.option_count; ++i) resolve(tp_option[i], tp::config(tp::options.config[i]));
    if (tp_force >= 0) {
      resolve(tp_forced, tp::config(unsigned(tp_force)));
      for (uint32_t m = tp_force_mask; m; m &= m - 1) tp::apply_proposal(tp_forced, __builtin_ctz(m));
    }
    tp_blocks.count = tp::calibration.option_count;
    tp_blocks.model = &tp_model;
    tp_blocks.option = tp_option;
    tp_blocks.probe_share = tp_probe_share;
    tp_blocks.angle_share = tp_angle_share;
    E.budget_floor = &tp_option[0];
  }
#endif
  g_txsel = !E.lossless && (E.settings->txs == 2 || (E.settings->txs == 1 && g_photo) || (E.settings->txs == 3 && !g_photo));
  if (!E.lossless)
    for (unsigned i = 1; i <= choices.count; ++i)
      if (transform_split_enabled(choices.values[i].txs, g_photo)) g_txsel = 1;
#ifndef TINY_THREE_PRICE
  // With the full coefficient adjustment, keep the original frame syntax
  // unless the lower-quality split probe needs it enabled.
  if (use_feedback && (coefficient_search < 1 || E.split_probe_share > 0)) g_txsel = 1;
#else
  if (three_price) g_txsel = 1;   // options with and without transform-size search share the frame syntax
  const float frame_lambda = E.lambda;
#endif
  g_ief_on = E.lossless ? 0 : E.settings->ief == 2 ? !alpha && nu > E.settings->iefc : E.settings->ief;   // lossless 4x4 prediction does not model the edge filter
#ifdef TINY_THREE_PRICE
  restored = false;
#endif
  seq_header(&o, frame_w, frame_h, E.mono, identity);
#ifdef TINY_THREE_PRICE
  fhdr_t f = {.qidx = E.qidx, .sct = 1, .txsel = g_txsel, .dq = E.settings->aq > 0 && !E.lossless && E.qidx > 0};
#else
  // Post-filter strengths fade out at high quality, where the quantiser keeps the detail they would smooth (CDEF sweep on
  // 26 tiles, PSNR + glyph + ringing: primary strength helps up to ~q60 and hurts from ~q80, secondary up to ~q80).
  int fq = E.settings->fq ? E.quality : 0;
  int pri_s = fq <= 75 ? 6 : fq <= 80 ? 3 : 0;   // sixths of the base strength (kept up to q75: less ringing there)
  int sec_m = fq <= 80 ? 3 : fq <= 85 ? 2 : fq <= 90 ? 1 : 0, lf_s = fq <= 80 ? 6 : fq <= 90 ? 3 : 0;
  fhdr_t f = {.qidx = E.qidx, .lf0 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .lf1 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .sct = 1, .cdef_y_pri = (PH(ph_cdef) ? E.settings->pyp : E.settings->ypri) * pri_s / 6, .cdef_y_sec = ((PH(ph_cdef) ? E.settings->pys : E.settings->ysec) < sec_m ? (PH(ph_cdef) ? E.settings->pys : E.settings->ysec) : sec_m), .cdef_uv_pri = (PH(ph_cdef) ? E.settings->puvp : E.settings->uvpri) * pri_s / 6, .cdef_uv_sec = ((PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) < sec_m ? (PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) : sec_m), .txsel = g_txsel, .dq = E.settings->aq > 0 && !E.lossless && E.qidx > 0};
  f.lf_uv = f.lf0;
#ifdef TINY_CPP_FEEDBACK
  const bool opacity_aq = frame_input.translucent && E.split_work_price > tuning::fast_color_trial_price && E.qidx > 0;
  if (opacity_aq) {
    f.dq = true;
  }
  if (E.budget_floor) {
    if (E.quality >= 76 && (f.lf0 || f.lf1)) {
      // Keep the filter fields present and avoid blurring coded lines.
      constexpr int deblock_reduction = 4;
      f.lf0 = clampi(f.lf0 - deblock_reduction, 1, 63);
      f.lf1 = clampi(f.lf1 - deblock_reduction, 1, 63);
    }
    if (E.quality >= 54 && E.quality <= 66 && color_filter_adjustment && (f.lf0 || f.lf1)) {
      f.lf0 = clampi(f.lf0 + color_filter_adjustment, 1, 63);
      f.lf1 = clampi(f.lf1 + color_filter_adjustment, 1, 63);
    }
    f.lf_uv = f.lf0;
    // Favor more primary smoothing at coarse quantization and fade it
    // sooner where the quantizer retains fine detail.
    const int coarse_boost = int(4 * feedback_strength * low_quality_parent_share + 0.5);
    const int fine_luma_drop = int(2 * feedback_strength * high_quality_parent_share + 0.5);
    f.cdef_y_pri = clampi(f.cdef_y_pri + coarse_boost - fine_luma_drop, 0, 15);
    const int chroma_boost = E.quality >= 54 && E.quality <= 66 ? 1 : 0;
    f.cdef_uv_pri = clampi(f.cdef_uv_pri + coarse_boost + chroma_boost, 0, 15);
    if (E.quality >= 76 && E.quality <= 86) {
      const int luma_loop_boost = int(3 * coherent_filter_strength + 0.5);
      const int chroma_loop_reduction = int(2 * coherent_filter_strength + 0.5);
      const int cdef_adjustment = int(coherent_filter_strength + 0.5);
      if (f.lf0 || f.lf1) {
        f.lf0 = clampi(f.lf0 + luma_loop_boost, 1, 63);
        f.lf1 = clampi(f.lf1 + luma_loop_boost, 1, 63);
        f.lf_uv = clampi(f.lf_uv - chroma_loop_reduction, 1, 63);
      }
      f.cdef_y_pri = clampi(clampi(f.cdef_y_pri + color_filter_adjustment, 0, 15) + cdef_adjustment, 0, 15);
      f.cdef_y_sec = clampi(f.cdef_y_sec + cdef_adjustment, 0, 3);
      f.cdef_uv_pri = clampi(clampi(f.cdef_uv_pri + 2, 0, 15) - cdef_adjustment, 0, 15);
    }
  }
  if (best_mix.tuned_share > 0) {
    const int target = 4 * lf_s / 6;
    const auto level = [&](int stock) {
      return int(stock + best_mix.tuned_share * (target - stock) + 0.5);
    };
    f.lf0 = level(f.lf0);
    f.lf1 = level(f.lf1);
    f.lf_uv = level(f.lf_uv);
  }
#endif
#endif
#ifdef TINY_THREE_PRICE
  if (three_price) {
    // One setting per quantizer for the whole frame: nothing about the content is decided per image.
    const tuning::FrameFilters filters = tuning::frame_filters(E.qidx);
    f.lf0 = f.lf1 = f.lf_uv = filters.loop;
    f.cdef_y_pri = filters.primary; f.cdef_y_sec = filters.secondary;
    f.cdef_uv_pri = filters.chroma_primary; f.cdef_uv_sec = filters.chroma_secondary;
    f.damping_minus_3 = filters.damping - 3;
    // With coarser steps CDEF helps nearly everywhere, and the choice would not earn its bit.
    f.cdef_choice = E.qidx <= 140 && !alpha && !E.lossless && (f.cdef_y_pri | f.cdef_y_sec | f.cdef_uv_pri | f.cdef_uv_sec);
  }
#endif
#ifdef TINY_STATS
  { int *st = tiny_st[alpha]; st[TS_qidx] = E.qidx; st[TS_photo] = g_photo;
#ifndef TINY_THREE_PRICE
    st[TS_lowcol] = g_lowcol;
#endif
    st[TS_ief] = g_ief_on; st[TS_txsel] = g_txsel;
    int w = E.qidx > 0, wc = w && !E.mono;   // the loop filter / CDEF levels the frame header actually carries
    st[TS_lf0] = w * f.lf0; st[TS_lf1] = w * f.lf1; st[TS_cdef_y_pri] = w * f.cdef_y_pri; st[TS_cdef_y_sec] = w * f.cdef_y_sec; st[TS_cdef_uv_pri] = wc * f.cdef_uv_pri; st[TS_cdef_uv_sec] = wc * f.cdef_uv_sec; }
#endif
  // The final alpha samples must match the unfiltered reconstruction.
  if (alpha && !E.lossless) {
    f.lf0 = f.lf1 = f.lf_uv = 0;
    f.cdef_y_pri = f.cdef_y_sec = f.cdef_uv_pri = f.cdef_uv_sec = 0;
  }
  bitw_t b = {0};
  f.uv_ac_delta = E.uv_ac_delta;
#ifdef TINY_KEEP_RECON
  if (tiny_no_filters) f.lf0 = f.lf1 = f.lf_uv = f.cdef_y_pri = f.cdef_y_sec = f.cdef_uv_pri = f.cdef_uv_sec = 0;
#endif
  frame_header(&b, &f, E.mono);
  bits_align(&b);
  rc_t rc; rc_init(&rc);
#ifdef TINY_THREE_PRICE
  const bool restoring = three_price && !alpha && !E.lossless
#ifdef TINY_KEEP_RECON
      && !tiny_no_filters
#endif
      ;
#endif
#ifdef TINY_WIDE_LOSSLESS
  record_identity_baseline = explicit_lossless_search && E.lossless && E.mono &&
      g_sample_depth == 8
#ifndef TINY_THREE_PRICE
      && (!E.aux || !g_llsm)
#endif
      ;
#endif
#ifdef TINY_TRACE
  trace_f = fopen("/tmp/enc_trace.txt", "w");
#endif
  g_dq_cur = E.qidx; g_dq_pending = 0;
  { static const cdf_t dq0[5] = {4608, 648, 91, 0, 0}; memcpy(g_dq_cdf, dq0, sizeof dq0); }
#ifndef TINY_THREE_PRICE
  int use_ramp = E.settings->rpk > 0;
  if (speed) {
    for (unsigned i = 1; i <= choices.count; ++i) use_ramp |= choices.values[i].rpk > 0;
    use_ramp = !E.lossless && use_ramp;
  }
#ifdef TINY_CPP_FEEDBACK
  if (use_feedback) use_ramp = 1;
#endif
#endif
#ifdef TINY_CPP_FEEDBACK
  const double mean_superblock = double(frame_pixels) / superblocks;
  int64_t coded_pixels = 0;
#ifndef TINY_THREE_PRICE
  // A superblock's part in the optional search follows its luma ranges against the frame's mean.
  double allotted_extra_shares = 0;
  const double score_mean = double(stats.score_sum) / superblocks;
  const double score_tilt = 0.3 / (stats.score_high - stats.score_low + 64);
  E.luma_quota = {};
  if (speed && !E.lossless && !E.aux) E.luma_quota.budget = unsigned(luma_trial_quota * frame_area);
#endif
#endif
#ifdef TINY_CPP_FEEDBACK
#ifndef TINY_THREE_PRICE
  tiny_settings alpha_budget_floor;
  const bool alpha_budget = work_feedback_mode == tuning::WorkFeedbackMode::TileBudget;
  E.alpha_cutback = speed && alpha_budget && E.aux && E.lossless
      ? float(tuning::search_cutback_share(true, *speed)) : 0;
  if (E.alpha_cutback > 0) {
    alpha_budget_floor = *E.settings;
    alpha_budget_floor.llm = 1;
    alpha_budget_floor.llk = 1;
    alpha_budget_floor.llt = frame_work ? 1 : 2;
    E.alpha_budget_floor = &alpha_budget_floor;
  }
  const double alpha_work_start = E.alpha_budget_floor ? measured_work(tuning::tile_work_mix) : 0;
  const double alpha_work_budget = tuning::alpha_search_budget(E.alpha_cutback, frame_work != NULL) * frame_area;
  const double frame_work_start = E.budget_floor ? measured_work(feedback_work_mix) : 0;
  const double base_block_work = color_budget.reference_work * frame_area / superblocks;
  const double target_extra = 0.8 * (tuning::exp2_delta((1 - budget_speed)*tuning::speed_log_span) - 1);
  // Retain the tile's measured work redistribution at the requested deadline.
  const double deadline_extra = feedback_speed > requested_speed && best_mix.tuned_share > 0
      ? target_extra * (tuning::work_multiplier(feedback_speed) - 1) /
          (tuning::work_multiplier(requested_speed) - 1)
      : target_extra;
  double available_budget = 1.0;
#if !defined(TINY_STATS)
  const bool low_quality_probe = E.budget_floor && E.quality < 47;
  const bool mid_quality_probe = E.budget_floor && E.quality >= 54 && E.quality <= 66;
#endif
#endif
#endif
#ifdef TINY_THREE_PRICE
  const double frame_work_start = E.budget_floor ? measured_work(tuning::tile_work_mix) : 0;
  for (auto &loop : tp_split_loop) loop.reset();
  if (three_price) {
    // The image's budget covers both frames. Required coding still runs below it.
    start_controller(*speed, int64_t(alpha_work), alpha);
  }
#endif
#ifdef TINY_WIDE_LOSSLESS
  const bool identity_allowed = record_identity_baseline;
  replay_count = 0;
  lossless_trials[0].active = lossless_trials[1].active = false;
  if (explicit_lossless_search && E.lossless) {
    // Sparse endpoints rarely repay a second entropy pass.
    const int64_t endpoints = stats.endpoints[0] + (E.mono || (g_sample_depth == 10 && !identity) ? 0 : stats.endpoints[1] + stats.endpoints[2]);
    if (endpoints * 256 >= frame_pixels) start_lossless_trial(lossless_trials[0], false);
    if (identity_allowed) start_lossless_trial(lossless_trials[1], true);
  }
#ifdef TINY_THREE_PRICE
  // A few superblocks tell what another coding saves; it goes on while that pays for its work.
  unsigned group = 2;
  bool replaying = lossless_trials[0].active || lossless_trials[1].active;
#else
  const unsigned group = REPLAY_GROUP;
  const bool replaying = lossless_trials[0].active || lossless_trials[1].active;
#endif
#endif
  for (int sy = 0; sy < frame_h; sy += 64) for (int sx = 0; sx < frame_w; sx += 64) {
#ifdef TINY_WIDE_LOSSLESS
    if (replaying && replay_count == group) {
      replay_superblocks(~size_t(0)); thin_lossless_trials(rc);
#ifdef TINY_THREE_PRICE
      const bool judged = rc.n >= 256;   // nearly empty superblocks say nothing
      if (judged) group = REPLAY_GROUP;
      if (judged && !rc.lost) for (LosslessTrial &t : lossless_trials)
        if (t.active && float(int64_t(rc.n) - int64_t(t.rc.n)) * 4294967296.0f <= float(tp_blocks.trial_price) * float(t.work >> 12)) { t.active = false; tiny_output_drop(t.rc); }
      if (!lossless_trials[1].active) record_identity_baseline = false;
      replaying = lossless_trials[0].active || lossless_trials[1].active || rc.lost;
#endif
    }
#endif
#ifdef TINY_THREE_PRICE
    tuning::LocalContent content;
    if (three_price) { sb_left = sx; sb_top = sy; content = superblock_content(); }
#endif
    enter_superblock(sx, sy);
#ifdef TINY_CPP_FEEDBACK
#ifndef TINY_THREE_PRICE
    if (E.luma_quota.budget) E.luma_quota.next_superblock(superblocks);
#endif
    const unsigned index = superblock_index();
    // Superblocks in units of the mean one: the budgets follow the visible pixels.
    const double part = visible_width() * visible_height() / mean_superblock, done = double(coded_pixels) / mean_superblock;
    coded_pixels += visible_width() * visible_height();
#ifndef TINY_THREE_PRICE
    double extra_work_share = 1;
    if (use_feedback && tile_budget)
      extra_work_share = 1 + score_tilt * (superblock_score(want.range_cap) - score_mean);
#endif
#ifdef TINY_THREE_PRICE
    if (three_price && index >= superblocks - tp_hidden_tail) {
      const int whole = bl_index(4, SBX, SBY);
      const int last = crosses_frame(SBX, SBY, 4) ? BL_COUNT - 1 : whole;
      for (int i = whole; i <= last; ++i) { E.split[i] = 0; E.bl[i] = {}; E.bl[i].skip = 1; }
      if (restoring) restoration::superblock(rc, f, false);
      write_tree(&rc, SBX, SBY, 4);
      leave_superblock();
#ifdef TINY_KEEP_RECON
      if (index < unsigned(tiny_recon_superblocks)) tiny_recon_superblocks = index;
#endif
      continue;
    }
#endif
#ifndef TINY_THREE_PRICE
    if (E.alpha_budget_floor)
      E.alpha_work_deadline = alpha_work_start + alpha_work_budget * (done + part) / superblocks;
#endif
#if !defined(TINY_STATS) && !defined(TINY_THREE_PRICE)
    if ((low_quality_probe || mid_quality_probe) && index == 2) {
      const double planned = base_block_work * (done + target_extra * allotted_extra_shares);
      const double coding_fraction = tuning::operation_work(0, coding_work, tuning::tile_work_mix) / planned;
      const double residual_fraction = tuning::operation_work(0, prefix_rdoq_work, tuning::tile_work_mix) / planned;
      const double tiny_setup_fraction = tuning::operation_work(
          64.0 * tiny_transform_calls, 0, tuning::tile_work_mix) / planned;
      const double pressure = low_quality_probe ?
          .60 * residual_fraction / .15 + .15 * coding_fraction / .25 +
          .25 * tiny_setup_fraction / .025 :
          0.8 * (residual_fraction / 0.17) + 0.2 * (coding_fraction / 0.32);
      const double change = (low_quality_probe ? .75 : .9) * (1 - pressure);
      const double minimum = low_quality_probe ? -.31 : -.42;
      const double maximum = low_quality_probe ? .32 : .33;
      available_budget = 1 + (change < minimum ? minimum : change > maximum ? maximum : change);
    }
#endif
#ifdef TINY_THREE_PRICE
#ifdef TINY_TP_SB_STATS
    int64_t tp_sb_start = 0;
#endif
    size_t tp_sb_bytes = 0;
    if (three_price) {
      tp_features = &superblock_features();
#ifdef TINY_TP_SB_STATS
      tp_sb_start = int64_t(tp_work >> 12);
#endif
      // A speed policy is in force (the block gates read E.settings, not "no policy = full search");
      // decide() takes the three-price branch before it would consult these choices.
      static tuning::SearchSettings tp_policy;
      tp_policy.count = 0;
      tp_policy.values[0] = tp_force >= 0 ? tp_forced : tp_option[0];
      E.speed_choices = &tp_policy;
      E.block_work_limited = false;
      if (tp_force >= 0) {
        const double extras = tp::config(unsigned(tp_force)).extras;
        E.settings = &tp_forced;
        E.split_probe_share = float(tp_probe_share * extras);
        E.chroma_angle_share = float(tp_angle_share * extras);
        E.block_work_limited = tp::limited(tp::config(unsigned(tp_force)));
        E.budget_floor = &tp_forced;   // the stock path's limited-block floor is the forced option itself
        E.spare_parent_trials = E.block_work_limited ? 0 : parent_trial_limit;
      } else {
        tp_blocks.active = true;
        tp_blocks.price = tp_ctl.price;
        tp_blocks.trial_price = tp_ctl.price;
        E.settings = &tp_option[0];
        // Spare parent trials are work-gated: only blocks whose option is not limited take them.
        E.spare_parent_trials = parent_trial_limit;
      }
      tp_sb_bytes = rc.n;
    }
#else
    double start_work = 0;
    if (use_feedback) {
      local_choices.count = 0;
      double local_speed;
      if (tile_budget) {
        const double share = extra_work_share * available_budget;
        local_speed = tile_feedback.speed(done, share, allotted_extra_shares - done);
        allotted_extra_shares += share * part;
      } else {
        local_speed = feedback.speed(index);
      }
      if (feedback_strength < 1)
        local_speed = requested_speed + feedback_strength * (local_speed - requested_speed);
      local_choices.prepare(local_base, tuning::search_allocation(
          false, local_speed + (best_mix.stock_speed - requested_speed)));
      const double extra_coefficient_search = coefficient_search * (1 - transform_setup_share);
      if (extra_coefficient_search > 0) {
        for (unsigned i = 0; i <= local_choices.count; ++i) {
          auto &policy = local_choices.values[i];
          policy.rq = float(0.80 + (coefficient_rate_weight - 0.80) * extra_coefficient_search);
          policy.qr = float(0.55 + (0.58 - 0.55) * extra_coefficient_search);
          policy.rqe = 8 + int(8 * extra_coefficient_search + 0.5);
        }
      }
      if (tile_budget && local_speed > requested_speed) {
        // When the budget tightens, retain full RD comparisons for more of
        // the existing palette candidates. The same counter budget pays for
        // those trials and can reduce other search on following superblocks.
        const double reduction = (local_speed - requested_speed) / 0.05;
        const float screening = reduction < 1 ? float(1 - reduction) : 0;
        for (unsigned i = 0; i <= local_choices.count; ++i)
          local_choices.values[i].pscr *= screening;
      }
      if (best_mix.tuned_share > 0) local_choices.mix_local_best(tuned_best, best_mix.tuned_share);
      E.settings = &local_choices.values[0];
      E.speed_choices = &local_choices;
      start_work = measured_work(feedback_work_mix);
      if (E.budget_floor && index >= 2) {
        // Banked work can buy additional full RD trials. The ordinary
        // candidate deadline still reserves work for unvisited blocks.
        const double last_share = extra_work_share * available_budget;
        const double planned = base_block_work *
            (done + target_extra * (allotted_extra_shares - last_share * part));
        const double used = (start_work - frame_work_start) / planned;
        const double allowance = tuning::Ramp{2, 0, {0.45, 0.85}}(used);
        const int extra = int(allowance + 0.5);
        for (unsigned i = 0; i <= local_choices.count; ++i) {
          auto &policy = local_choices.values[i];
          if (E.quality <= 44) {
            // Use the existing block hash to sample a fractional count.
            const double budget = tuning::Ramp{3, 0, {0.45, 0.85}}(used);
            const double luma_count = policy.k + policy.k_fraction + budget;
            const double split_count = policy.txk + policy.txk_fraction + 0.5 * budget;
            policy.k = int(luma_count);
            policy.k_fraction = float(luma_count - policy.k);
            policy.txk = int(split_count);
            policy.txk_fraction = float(split_count - policy.txk);
          } else {
            policy.k += extra;
            policy.txk += extra / 2;
          }
        }
      }
      if (E.budget_floor) {
        const double share = extra_work_share * available_budget;
        const double local_limit = start_work + base_block_work * part * (1 + deadline_extra * share);
        E.superblock_work_allowance = base_block_work * part * (1 + deadline_extra * share);
        const double cumulative_limit = frame_work_start +
            base_block_work * (done + part + deadline_extra * allotted_extra_shares);
        E.block_work_deadline = block_rate_feedback == 1 ? local_limit : cumulative_limit;
        if (feedback_strength < 1)
          E.block_work_deadline += tuning::lossy_tile_budget_reference * frame_area * (1 - feedback_strength) / feedback_strength;
        E.block_work_limited = false;
        // Spend an undershoot on up to two low-gradient parent trials.
        E.spare_parent_trials = local_speed + 0.01 < requested_speed ? parent_trial_limit : 0;
      }
    }
#endif
#endif
    if (alpha && !E.lossless && alpha_even_work >= 2) alpha_endpoint_prep();
#ifndef TINY_THREE_PRICE
    if (use_ramp) ramp_prep();
#endif
    int qs = E.qidx;
    bool superblock_quantizer = false;
#ifndef TINY_THREE_PRICE
    if (opacity_aq) {
      // Compositing onto a fixed background scales color squared error by
      // alpha squared. Sample that weight per superblock to allocate bits.
      const float delta = 15 * flog2((stats.visibility_mean + .15f) / (superblock_visibility() + .15f));
      qs = clampi(E.qidx + clampi((int)(delta + (delta >= 0 ? .5f : -.5f)), -14, 24), 1, 255);
      superblock_quantizer = true;
    } else
#endif
    if (E.settings->aq > 0 && !E.lossless) {   // smooth gradients band and block visibly at the error a busy block hides: spend more bits there
      int ns = 0, nb = 0;
      for (int by = SBY; by < SBY + visible_height(); by += 8) for (int bx = SBX; bx < SBX + visible_width(); bx += 8, nb++) {
        int s = 0, s2 = 0;
        for (int r = 0; r < 8; r++) for (int c = 0; c < 8; c++) { int v = E.src[0][by + r][bx + c]; s += v; s2 += v * v; }
        float var = (s2 - (float)s * s / 64) / 64; ns += var > 0.5f && var < E.settings->aqv;
      }
      qs = E.qidx - (int)(E.settings->aq * ns / nb + 0.5f); if (qs < 1) qs = 1;
      superblock_quantizer = true;
    }
    if (superblock_quantizer) {
      E.uv_acq = ac_q[clampi(qs + E.uv_ac_delta, 0, 255)];
      E.dcq = dc_q[qs]; E.acq = ac_q[qs]; E.lambda = 0.0286f * E.dcq * E.dcq * E.settings->lam; g_dq_sb = qs; g_dq_pending = 1;
    }
#ifdef TINY_THREE_PRICE
    if (three_price) {
      const auto &cell = content;
      int32_t features[tuning::three_price::feature_count];
      tp_features->block(0, 0, 64, features);
      tuning::three_price::log_densities(features, tp_sb_kind);
      for (int i = 0; i < 2; ++i) { tp_merge_trial[i].approach(); tp_type_trial[i].approach(); }
      tp_split_trial.approach();
      for (auto &kind : tp_leaf_trials) for (auto &size : kind) for (auto &trial : size) trial.approach();
      for (auto &trial : rect_trials) trial.approach();
      for (auto &step : tp_palette_returns) for (auto &size : step) size.fade();
      tp_whole_trial.fade();
      for (auto &trial : further_trials) trial.approach();
      // Start from the frame or AQ value so the adjustment never accumulates.
      E.lambda = (superblock_quantizer ? E.lambda : frame_lambda) * tuning::rate_weight(cell, qs);
      // Rounding only blurs samples converted from RGB: planes stored as G, B, R are exact and have another formula.
      // Skip the RGB reads when even 64 supporting samples give zero weight.
      const float share = !E.grey && frame_input.samples == SamplesYcc && cell.precision_share(qs, 64) > 0
          ? cell.precision_share(qs, TransformTarget::fine_chroma(SBX, SBY)) : 0;
      target.prepare(SBX, SBY, share);
    }
    if (E.settings->rq > 0 || tp_blocks.active) eob_tab_init();
#else
    if (E.settings->rq > 0) eob_tab_init();
#endif
    else rdoq_tables_ready = 0;
    pal_map_rates_ready = 0;
#ifdef TINY_THREE_PRICE
    if (ss_x && !E.mono) subsample_source();
#endif
    decide(SBX, SBY, 4);
#ifdef TINY_THREE_PRICE
    learn_rects(SBX, SBY);
    if (f.cdef_choice) cdef_index = choose_cdef(f);
    if (restoring) restoration::superblock(rc, f, true);
#endif
    write_tree(&rc, SBX, SBY, 4);
#ifdef TINY_THREE_PRICE
    cdef_index = -1;   // nothing was coded
#endif
    if (alpha && !E.lossless) {   // blocks outside the frame are not coded
      const int cell = crosses_frame(SBX, SBY, 4) ? 8 : 64;
      for (int y = SBY; y < SBY + visible_height(); y += cell) for (int x = SBX; x < SBX + visible_width(); x += cell)
        alpha_exact = alpha_exact && !alpha_endpoint_errors(x, y, cell, &E.rec[0][y][x], FW);
    }
    leave_superblock();
#ifdef TINY_WIDE_LOSSLESS
    if (replaying) {
      record_replay();
    }
#endif
#ifdef TINY_CPP_FEEDBACK
#ifdef TINY_THREE_PRICE
    if (three_price) {
#ifdef TINY_TP_SB_STATS
      if (!E.aux) {
        int64_t *st = tp_sb_stats[index & 15], sse = 0;
        st[0] = int64_t(tp_work >> 12) - tp_sb_start; st[1] = int64_t(rc.n - tp_sb_bytes);
        for (int p = 0; p < 3; ++p) for (int y = SBY; y < SBY + 64; ++y) for (int x = SBX; x < SBX + 64; ++x) {
          const int d = E.src[p][y][x] - E.rec[p][y][x]; sse += d * d;
        }
        st[2] = sse;
        int32_t f[tp::feature_count];
        tp_features->block(0, 0, 64, f);
        for (unsigned k = 0; k < tp::feature_count; ++k) st[3 + k] = f[k];
      }
#endif
      tp_blocks.active = false;
    }
#else
    if (use_feedback) {
      const double work = measured_work(feedback_work_mix) - start_work;
      if (tile_budget) tile_feedback.observe(work);
      else feedback.observe(index, work);
    }
#endif
#endif
  }
#ifdef TINY_THREE_PRICE
  if (restored) {   // the headers again, with restoration
    o = {}; seq_header(&o, frame_w, frame_h, E.mono, identity);
    b = {}; frame_header(&b, &f, E.mono); bits_align(&b);
  }
#endif
  rc_finish(&rc);
#ifdef TINY_THREE_PRICE
  if (three_price) tp_last_work = alpha_work + measured_work(tuning::tile_work_mix);
#endif
#ifdef TINY_WIDE_LOSSLESS
  record_identity_baseline = false;
  if (replaying) replay_superblocks(rc.lost ? ~size_t(0) : rc.n);
#endif
  const auto obu_size = [](size_t payload) {   // with one byte of type and at least one of length
    size_t size = payload + 2;
    for (size_t length = payload >> 7; length; length >>= 7) ++size;
    return size;
  };
  rc_t *best = &rc;
  size_t best_size = obu_size(b.b.n + rc.n);
#ifdef TINY_WIDE_LOSSLESS
  if (replaying && rc.n != 0) for (LosslessTrial &t : lossless_trials) {
    if (!t.active || (t.identity && rc.n < 256)) continue;
    bitw_t header = {0};
    writing_identity_trial = t.identity;
    frame_header(&header, &f, E.mono);
    bits_align(&header);
    writing_identity_trial = false;
    rc_finish(&t.rc);
    const size_t size = obu_size(header.b.n + t.rc.n);
    if (!rc.lost && (t.rc.n >= rc.n || size >= best_size)) continue;
    best = &t.rc; best_size = size; b = header;
  }
  for (LosslessTrial &t : lossless_trials) if (t.active && best != &t.rc) tiny_output_drop(t.rc);
#endif
  if (best != &rc) tiny_output_drop(rc);
  obu_header(&o, 6, b.b.n + best->n);
  memcpy(out->head, o.buf, o.n);
  memcpy(out->head + o.n, b.b.buf, b.b.n);
  out->head_size = o.n + b.b.n;
  out->data = *best;
#ifdef TINY_STATS
  tiny_st[alpha][TS_bytes] = (int)out->size();
  tiny_st[alpha][TS_luma_quota_spent] = E.luma_quota.spent;
  tiny_st[alpha][TS_luma_quota_trials] = E.luma_quota.trials;
#endif
#ifdef TINY_CPP_FEEDBACK
  if (frame_work) *frame_work = measured_work(tuning::tile_work_mix) - initial_work;
#endif
  E.settings = NULL;
  E.speed_choices = NULL;
  return tiny_output.exceeded ? TAVIF_OVER_LIMIT : (long)out->size();
}

int tiny_share_alpha_budget(double speed) {
#ifdef TINY_THREE_PRICE
  (void)speed;
  return 1;   // alpha is searched first and charged to the tile budget
#endif
  return work_feedback_mode == tuning::WorkFeedbackMode::TileBudget &&
         block_rate_feedback && tuning::search_cutback_share(false, speed) > 0;
}

static void set_input(const FrameInput &input) {
  frame_input = input;
  frame_w = input.source->width;
  frame_h = input.source->height;
#ifdef TINY_KEEP_RECON
  tiny_recon_superblocks = sb_columns() * sb_rows();
  const int alpha = input.samples == SamplesAlpha || input.samples == SamplesWideAlpha;
  kept_recon[alpha] = (uint8_t *)realloc(kept_recon[alpha], (size_t)frame_w * frame_h * 3);
  memset(kept_recon[alpha], 128, (size_t)frame_w * frame_h * 3);
#endif
}

#ifdef TINY_THREE_PRICE
static bool lossy_gbr;   // lossy colour as G, B, R planes (rgb_is_smaller() in tavif.c)
void tiny_lossy_gbr(int on) { lossy_gbr = on; }
int tiny_subsample_requested(void) { return subsampling; }

// Before the frames of an image are coded. A lossy alpha frame shares its budget and price with colour, which is coded
// first: its cells join the plan. A lossless one is coded first and buys its trials at the price colour starts with, so
// colour is measured here and not again in its own frame.
TINY_WASM_SIZE void tiny_tp_plan(const tiny_source *source, int opaque, int fill_hidden, tiny_quality quality, tiny_quality alpha_quality, const double *speed) {
  namespace tp = tuning::three_price;
  tp_last_work = 0;
  tp_measured = false;
  memset(tp_ctl.pixels, 0, sizeof tp_ctl.pixels);
  tp_ctl.price = 0;
  const bool alpha = tiny_lossy(alpha_quality);
  if (opaque || !speed || (!alpha && tiny_exact(quality))) return;
  if (alpha) quality = alpha_quality;
  set_input({source, alpha ? SamplesAlpha : lossy_gbr ? SamplesGbr : SamplesYcc, !alpha && fill_hidden, true});
  E.settings = &base_settings;
  E.aux = alpha; E.lossless = 0;
  for (auto &plane : E.src) memset(plane, 128, sizeof plane);
  measure_lossy(tp_stats);
  tp::Features::grey = alpha || (g_sample_depth == 8 && E.settings->gmono && tp_stats.grey);
  set_subsampling(!tp::Features::grey);
  tp::interpolate(tp_model, error_price(quality).qindex, tp_blocks.proposal_work, tp_blocks.proposal_saving);
  if (alpha) { tp_ctl.model_cells(tp_model, tp::calibration.option_count); return; }
  tp_measured = true;
  start_controller(*speed, 0, false);
}
#endif

long tiny_encode_alpha(const tiny_source *source, tiny_quality quality, tiny_frame *out, const double *speed, double *frame_work) {
  set_input({source, SamplesAlpha, false, true});
#ifdef TINY_THREE_PRICE
  const double colour_work = tiny_lossy(quality) ? tp_last_work : 0;   // lossy alpha comes last
#else
  constexpr double colour_work = 0;
#endif
  const long n = encode_frame(1, 0, quality, out, speed, 0, colour_work, frame_work, false);
  return n > 0 && tiny_lossy(quality) && !alpha_exact ? -1 : n;
}

int tiny_mono(void) { return E.mono; }
void tiny_grey_mono(int on) { base_settings.gmono = on; }   // last encode was monochrome (alpha, or a grey colour frame with gmono)

// ================================================================ public API
static int g_ident;
int tiny_ident(void) { return g_ident; }   // 1: the last colour frame used the identity matrix (G, B, R planes)

static TINY_WASM_SIZE bool grey_source(const tiny_source *source) {
  bool grey = true;
  tuning::visit_blocks(source, [&](const uint8_t *pixel, int stride, int, int, int w, int h) TINY_WASM_SIZE {
    unsigned difference = 0;
    for (int r = 0; r < h; ++r, pixel += stride)
      for (int c = 0; c < w; ++c) difference |= (pixel[4 * c] ^ pixel[4 * c + 1]) | (pixel[4 * c] ^ pixel[4 * c + 2]);
    return grey = !difference;
  });
  return grey;
}

// RGBA -> BT.601 full-range YCbCr 4:4:4, then encode. Lossless colour tiles use the
// identity matrix (Y = G, Cb = B, Cr = R, exact), grey tiles (R = G = B) the BT.601 planes (Y = grey, chroma 128, exact).
long tiny_encode_rgba_search(const tiny_source *source, int translucent, int fill_hidden, tiny_quality quality, tiny_frame *out,
                             const double *speed, int color_filter_adjustment, double alpha_work) {
  const bool lossless = tiny_exact(quality);
  g_ident = lossless && !grey_source(source);
#ifdef TINY_THREE_PRICE
  if (!lossless && lossy_gbr) {
    g_ident = 1;
    set_input({source, SamplesGbr, fill_hidden != 0, translucent != 0});
    return encode_frame(0, 1, quality, out, speed, color_filter_adjustment, alpha_work, NULL, false);
  }
#endif
  set_input({source, !lossless ? SamplesYcc : g_ident ? SamplesGbr : SamplesGrey, fill_hidden != 0, translucent != 0});
  return encode_frame(0, g_ident, quality, out, speed, color_filter_adjustment, alpha_work, NULL,
                      speed && g_ident && !translucent);
}
#ifdef TINY_KEEP_RECON
const uint8_t *tiny_recon(int alpha) { return kept_recon[alpha]; }   // three planes of width x height samples
#endif
#ifdef TINY_DEV
#include <stdio.h>
void tiny_dump_recon(const char *path) {
  FILE *f = fopen(path, "wb");
  fwrite(kept_recon[0], 1, (size_t)frame_w * frame_h * 3, f);
  fclose(f);
}
void tiny_print_gains(void) { for (int t = 0; t < 4; t++) printf("n=%d gain_dct=%f gain_id=%f\n", 4 << t, gain_dct[t], gain_id[t]); printf("dcq=%d acq=%d lambda=%f qidx=%d\n", E.dcq, E.acq, E.lambda, E.qidx); }
#endif

#ifdef TINY_WIDE_LOSSLESS
// Small counts recur across all six sampled difference histograms.
static constexpr struct LosslessCountCosts {
  double bits[64]{};
  constexpr LosslessCountCosts() {
    for (unsigned n = 2; n < sizeof bits / sizeof bits[0]; n++)
      bits[n] = n * tuning::cost_log2(n);
  }
} lossless_count_costs;

template<unsigned N>
static void accumulate_difference_cost(double &cost, const unsigned (&counts)[N]) {
  for (unsigned n : counts) {
    if (n > 1) {
      cost -= n < sizeof lossless_count_costs.bits / sizeof lossless_count_costs.bits[0]
          ? lossless_count_costs.bits[n] : n * tuning::cost_log2(n);
    }
  }
}

static TINY_WASM_SIZE int decorrelate_lossless_color(const tiny_source *source) {
  // Eight-bit RGB and lifting luma differences are in [-255, 255].
  // Differences between reversible chroma samples can reach +/-510.
  unsigned rgb[3][511] = {}, luma[511] = {}, chroma[2][1021] = {};
  unsigned palette[64] = {};
  unsigned colors = 0;
  tuning::visit_blocks(source, [&](const uint8_t *pixel, int stride, int left, int top, int w, int h) TINY_WASM_SIZE {
    for (int y = 0; top + y + 1 < source->height && y < h; y += 4) for (int x = 0; left + x + 1 < source->width && x < w; x += 4) {
      const uint8_t *a = pixel + y * stride + 4 * x, *b = a + stride;
      if (colors <= 32) {
        const unsigned rgb_key = (1u << 24) | (unsigned(a[0]) << 16) | (unsigned(a[1]) << 8) | a[2];
        unsigned slot = (rgb_key * 2654435761u) >> 26;
        while (palette[slot] && palette[slot] != rgb_key) slot = (slot + 1) & 63;
        if (!palette[slot]) {
          palette[slot] = rgb_key;
          ++colors;
        }
      }
      for (int p = 0; p < 3; ++p) ++rgb[p][int(b[p]) - a[p] + 255];
      const auto left = ycgco_re(a), right = ycgco_re(b);
      ++luma[right.y - left.y + 255];
      ++chroma[0][right.u - left.u + 510];
      ++chroma[1][right.v - left.v + 510];
    }
    return true;
  });
  // A small source palette favors the compact 8-bit representation.
  if (colors <= 32) return TINY_LOSSLESS_GBR8;

  // The normalization term is the same for both representations.
  double rgb_cost = 0, ycgco_cost = 0;
  for (const auto &plane : rgb) accumulate_difference_cost(rgb_cost, plane);
  accumulate_difference_cost(ycgco_cost, luma);
  for (const auto &plane : chroma) accumulate_difference_cost(ycgco_cost, plane);
  return ycgco_cost < rgb_cost ? TINY_LOSSLESS_YCGCO_RE10 : TINY_LOSSLESS_GBR8;
}

TINY_WASM_SIZE int tiny_choose_lossless_color(const tiny_source *source) {
  return grey_source(source) ? TINY_LOSSLESS_GBR8 : decorrelate_lossless_color(source);
}

long tiny_encode_wide_lossless(const tiny_source *source, int alpha, int color, tiny_frame *out, const double *speed) {
  const int identity = !alpha && color == TINY_LOSSLESS_GBR10;
  set_input({source, alpha ? SamplesWideAlpha : identity ? SamplesWideGbr : SamplesWideYcgco, false, true});
  wide_chroma_re = !alpha && !identity;
  g_sample_depth = 10;
  const long result = encode_frame(alpha, identity,
#ifdef TINY_THREE_PRICE
                                   {0, 1},
#else
                                   100,
#endif
                                   out, speed, 0, 0, NULL, false);
  g_sample_depth = 8;
  return result;
}
#endif
