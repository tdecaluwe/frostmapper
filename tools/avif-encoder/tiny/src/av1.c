// Tiny single-purpose AV1 intra-frame encoder (still pictures, 8-bit, 4:4:4 / monochrome).
// SPDX-License-Identifier: BSD-2-Clause
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "av1.h"
#include "settings.h"
#if defined(TINY_DEV) && !defined(TINY_STATS)
#define TINY_STATS                         // dev builds carry the decision stats and per-tool switches
#endif
#ifdef TINY_CPP_TUNING
#include "speed_policy.hpp"
#include "photo_policy.hpp"
#include "block_work.hpp"
#define TINY_CPP_FEEDBACK
#include "luma_trial_quota.hpp"
#include "work_feedback.hpp"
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
//   txb_cost: code_txb_cost calls; txb_coef: scan positions of code_txb_cost + code_txb_wr; rc_sym: range-coder symbols;
//   br: br_cost calls.
#ifdef TINY_STATS
#define WK_FIELDS X(frames) X(leaf) X(leaf_px) X(ll_px) X(pred) X(pred_px) X(pred_dir_px) X(edge_px) X(cp) X(cp_px) X(tx_px) \
  X(fdct_lee) X(fmm_ops) X(rdoq_coef) X(itx_px) X(cfl_px) X(sad_px) X(pal_prep_px) X(pal_build_ops) X(pal_fill_px) X(pal_map_px) \
  X(txb_cost) X(txb_coef) X(rc_sym) X(br) X(cp4)
#define X(n) WK_##n,
enum { WK_FIELDS WK_N };
#undef X
static uint64_t tiny_wk[WK_N];
#define WK(f, v) (tiny_wk[WK_##f] += (uint64_t)(v))
#elif defined(TINY_CPP_FEEDBACK)
enum class WorkCounter { Off, Samples, Coding, LeafSetup, Transform, TinyTransform };
static constexpr WorkCounter wk_leaf = WorkCounter::LeafSetup;
static constexpr WorkCounter wk_cp = WorkCounter::Transform;
static constexpr WorkCounter wk_cp4 = WorkCounter::TinyTransform;
#define WK_SAMPLE_FIELDS X(pred_px) X(edge_px) X(tx_px) X(fdct_lee) X(fmm_ops) \
  X(itx_px) X(cfl_px) X(sad_px) X(pal_prep_px) X(pal_build_ops) X(pal_fill_px)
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
#define WK(f, v) ((void)(wk_##f == WorkCounter::Samples ? sample_work += (uint64_t)(v) : \
                         wk_##f == WorkCounter::Coding ? coding_work += (uint64_t)(v) : \
                         wk_##f == WorkCounter::LeafSetup ? sample_work += 768 * (uint64_t)(v) : \
                         wk_##f == WorkCounter::Transform ? transform_calls += (uint32_t)(v) : \
                         wk_##f == WorkCounter::TinyTransform ? tiny_transform_calls += (uint32_t)(v) : 0))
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
typedef struct { uint8_t *buf; size_t n, cap; } bytes_t;
static void bput(bytes_t *b, int v) {
  if (b->n == b->cap) { b->cap = b->cap ? b->cap * 2 : 4096; b->buf = (uint8_t *)realloc(b->buf, b->cap); }
  b->buf[b->n++] = (uint8_t)v;
}

typedef struct { bytes_t b; int acc, nacc; } bitw_t;
static void bits(bitw_t *w, unsigned v, int n) {
  for (int i = n - 1; i >= 0; i--) {
    w->acc = w->acc << 1 | (v >> i & 1);
    if (++w->nacc == 8) { bput(&w->b, w->acc); w->acc = w->nacc = 0; }
  }
}
static void bits_align(bitw_t *w) { while (w->nacc) bits(w, 0, 1); }
static void bits_trailing(bitw_t *w) { bits(w, 1, 1); bits_align(w); }

typedef struct { uint16_t *pre; size_t n, cap; uint32_t low; uint32_t rng; int cnt; } rc_t;
static void rc_init(rc_t *r) { memset(r, 0, sizeof *r); r->rng = 0x8000; r->cnt = -9; }
static void rc_out(rc_t *r, unsigned v) {
  if (r->n == r->cap) { r->cap = r->cap ? r->cap * 2 : 4096; r->pre = (uint16_t *)realloc(r->pre, r->cap * 2); }
  r->pre[r->n++] = (uint16_t)v;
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
}
static void rc_literal_bit(rc_t *r, int bit) {  // equiprobable bit
  WK(rc_sym, 1);
  const uint32_t upper = ((r->rng >> 8) << 7) + 4;
  const uint32_t lower = r->rng - upper;
  rc_norm(r, r->low + (bit ? lower : 0), bit ? upper : lower);
}
static void rc_finish(rc_t *r) {
  uint32_t m = 0x3FFF, l = r->low;
  uint32_t e = ((l + m) & ~m) | (m + 1);
  int c = r->cnt, s = c + 10;
  if (s > 0) {
    uint32_t n = ((uint32_t)1 << (c + 16)) - 1;
    do { rc_out(r, e >> (c + 16)); e &= n; s -= 8; c -= 8; n >>= 8; } while (s > 0);
  }
}

static void rc_copy(const rc_t *r, uint8_t *out) {
  unsigned carry = 0;
  for (size_t i = r->n; i-- > 0;) {
    carry += r->pre[i];
    out[i] = (uint8_t)carry;
    carry >>= 8;
  }
}

static void adapt(cdf_t *cdf, int val, int nsyms) {
  int count = cdf[nsyms], rate = 4 + (count >> 4) + (nsyms > 3);
  for (int i = 0; i < nsyms - 1; i++) {
    if (i < val) cdf[i] += (32768 - cdf[i]) >> rate; else cdf[i] -= cdf[i] >> rate;
  }
  cdf[nsyms] += count < 32;
}
// Symbol with CDF adaptation.
static void put(rc_t *r, cdf_t *cdf, int val, int nsyms) { rc_sym(r, val, cdf, nsyms); adapt(cdf, val, nsyms); }

// ---------------------------------------------------------------- frame
static void obu_header(bytes_t *out, int type, size_t size) {
  bput(out, type << 3 | 2);
  do { int b = size & 0x7f; size >>= 7; bput(out, b | (size ? 0x80 : 0)); } while (size);
}

static void obu(bytes_t *out, int type, const uint8_t *p, size_t n) {
  obu_header(out, type, n);
  for (size_t i = 0; i < n; i++) bput(out, p[i]);
}

// enable_intra_edge_filter: 0 off, 1 on, 2 auto = on for photographic colour tiles (> g_iefc distinct colours; it costs
// bytes on line-art maps, whose sharp edges the smoothing blurs). g_ief_on is the per-stream decision (sequence header
// bit + the matching edge filter / upsampling in prediction).
static int g_ief_on, g_fion, g_llsm;
// filter intra in lossless (alpha) frames, on smooth non-flat 4x4 blocks below step g_fis, in frames where those are >= g_fif per mille of the blocks; on in this frame
static void seq_header(bytes_t *out, int w, int h, int mono, int identity) {
  bitw_t b = {0};
  bits(&b, mono ? 0 : 1, 3); bits(&b, 1, 1); bits(&b, 1, 1); bits(&b, 0, 5);   // profile, still, reduced, level
  bits(&b, 7, 4); bits(&b, 7, 4); bits(&b, w - 1, 8); bits(&b, h - 1, 8);
  bits(&b, 0, 1); bits(&b, g_fion, 1); bits(&b, g_ief_on, 1);    // 128 SB, filter intra, intra edge filter
  bits(&b, 0, 1); bits(&b, 1, 1); bits(&b, 0, 1);           // superres, cdef, restoration
  bits(&b, 0, 1);                                           // high_bitdepth
  if (mono) bits(&b, 1, 1);                                 // mono_chrome (profile 0 only)
  bits(&b, 1, 1); bits(&b, 1, 8); bits(&b, 13, 8); bits(&b, mono ? 2 : identity ? 0 : 6, 8);  // colour description
  if (!identity) bits(&b, 1, 1);                            // identity RGB implies full range
  if (!mono) bits(&b, 0, 1);                                // separate_uv_delta_q
  bits(&b, 0, 1);                                           // film grain
  bits_trailing(&b);
  obu(out, 1, b.b.buf, b.b.n);
  free(b.b.buf);
}

typedef struct { int qidx, lf0, lf1, lf_uv, sct, cdef_y_pri, cdef_y_sec, cdef_uv_pri, cdef_uv_sec, txsel, dq, uv_ac_delta, damping_minus_3; } fhdr_t;

static void frame_header(bitw_t *b, const fhdr_t *f, int mono) {
  bits(b, 0, 1);                       // disable_cdf_update
  bits(b, f->sct, 1);                  // allow_screen_content_tools
  if (f->sct) bits(b, 0, 1);           // force_integer_mv
  bits(b, 0, 1);                       // render_and_frame_size_different
  if (f->sct) bits(b, 0, 1);           // allow_intrabc
  bits(b, 1, 1); bits(b, 0, 1); bits(b, 0, 1);  // uniform tiles, no col / row split
  bits(b, f->qidx, 8);
  bits(b, 0, 1);                       // DeltaQYDc
  if (!mono) {
    bits(b, 0, 1);  // DeltaQUDc
    bits(b, f->uv_ac_delta != 0, 1);
    if (f->uv_ac_delta) bits(b, (unsigned)f->uv_ac_delta & 127, 7);
  }
  bits(b, 0, 1);                       // using_qmatrix
  bits(b, 0, 1);                       // segmentation
  if (f->qidx > 0) bits(b, f->dq, 1);  // delta_q_present
  if (f->qidx > 0 && f->dq) { bits(b, 0, 2); bits(b, 0, 1); }   // delta_q_res 0 (steps of 1), delta_lf_present 0
  if (f->qidx > 0) {                   // not coded-lossless
    bits(b, f->lf0, 6); bits(b, f->lf1, 6);
    if (!mono && (f->lf0 || f->lf1)) { bits(b, f->lf_uv, 6); bits(b, f->lf_uv, 6); }
    bits(b, 0, 3); bits(b, 0, 1);      // sharpness, delta enabled
    bits(b, f->damping_minus_3, 2); bits(b, 0, 2);  // single CDEF preset
    bits(b, f->cdef_y_pri, 4); bits(b, f->cdef_y_sec, 2);
    if (!mono) { bits(b, f->cdef_uv_pri, 4); bits(b, f->cdef_uv_sec, 2); }
    bits(b, f->txsel, 1);              // tx_mode_select (0: largest transform per block, 1: per-block tx_depth)
  }
  bits(b, 0, 1);                       // reduced_tx_set
}


// ================================================================ frame constants / state
#define FW 256
#define FH 256
#define MI 64                       // 4x4 cells per side
enum { DC_PRED, V_PRED, H_PRED, D45_PRED, D135_PRED, D113_PRED, D157_PRED, D203_PRED, D67_PRED,
       SMOOTH_PRED, SMOOTH_V_PRED, SMOOTH_H_PRED, PAETH_PRED, UV_CFL = 13 };
enum { TX_DCT = 0, TX_ADST_DCT = 1, TX_DCT_ADST = 2, TX_ADST_ADST = 3, TX_IDTX = 9 };   // first = vertical (column) transform, second = horizontal

#ifdef TINY_CPP_FEEDBACK
enum class ChildTransformSearch { Normal, BestMode, PolicyModes, CheapPartition };
#endif

typedef struct {
  uint8_t lvl, skip, ymode, uvmode, txtype, cfl_js, cfl_idx; int8_t ad, uad;   // uad: chroma angle delta (directional uv mode)
  uint8_t pn[2], pc[24];                // palette sizes (Y, UV) and colours (Y[8], U[8], V[8])
  uint8_t txsp, tt4[4];                 // 8x8 block with luma split into four 4x4 transforms (tx_depth 1): their tx types
  int16_t eob4[4];                     //   and eobs (raster = morton order)
  int16_t eob[3];
  uint8_t fi;                          // filter intra mode + 1 (lossless 4x4 DC blocks), 0 = none
} blk_t;

typedef struct {
  uint8_t src[3][FH][FW], rec[3][FH][FW];
  uint8_t pm[2][FH][FW];                // palette colour-index maps (Y, UV)
  int16_t qc[3][MI * MI * 16];          // quantised levels, libaom layout (pos = col * n + row), morton-addressed
  blk_t bl[5][MI * MI];                 // block record per level (4<<lvl pixels), index (y/s)*(FW/s)+(x/s)
  uint8_t split[5][MI * MI];            // partition decision at level
  ModeCtx mc; CoefCtx cc;
  cdf_t fi_cdf[4][3], fim_cdf[6];       // use_filter_intra (4x4..32x32), filter_intra_mode
  const tiny_settings *settings;
#ifdef TINY_CPP_TUNING
  const tuning::SearchSettings *speed_choices;
  tuning::PhotoTrialBudget dc_budget;
  float cfl_dc_trial_share;
#ifdef TINY_CPP_FEEDBACK
  const uint8_t *source_rgba;
  float dc_reuse[FH/32][FW/32], dc_trial_bits;
  tuning::LumaTrialQuota luma_quota;
  float split_probe_share;
  float split_score_margin;
  float chroma_angle_share;
  ChildTransformSearch child_transform_search;
  const tiny_settings *budget_floor, *cheap_budget_floor, *alpha_budget_floor;
  float lossy_cutback, alpha_cutback, palette_search_share, split_work_price;
  double alpha_work_deadline;
  double block_work_deadline;
  double candidate_work_deadline;
  bool reserve_candidates;
  double superblock_work_allowance;
  unsigned spare_parent_trials;
  unsigned transform_setup_cost;
  unsigned tiny_transform_setup_cost;
  float chroma_rate_increase;
  bool block_work_limited;
  tuning::PartitionSearch partition;
  tuning::PhotoTrialBudget photo_budget;
  float edge_share, sparse, palette_skip, cfl_weight, cfl_ac_price;
#endif
#endif
  int qidx, dcq, acq, uv_acq, uv_ac_delta, quality;
  float lambda, last_sse;
  int mono, lossless, grey, aux;   // aux: alpha frame (mono is also set for grey colour frames coded as monochrome)                   // alpha frame: luma only, qidx 0
  // decision-pass neighbourhood
  uint8_t mi_skip[MI][MI], mi_ymode[MI][MI], mi_tx[MI][MI];   // mi_tx: luma transform width per 4x4 cell (tx_size context)
} enc_t;
static enc_t E;
static uint8_t mi_lvl[MI][MI], w_lvl[MI][MI];   // block level per 4x4 cell (decision / write pass)

// Frame state derived from the active settings.
static int g_txsel;
static int g_dq_cur, g_dq_sb, g_dq_pending;
static cdf_t g_dq_cdf[5];
#ifdef TINY_STATS
#define PH(key) (E.settings->key < 0 ? g_photo : E.settings->key)
#else
#define PH(key) g_photo
#endif

#ifdef TINY_CPP_TUNING
#define BLOCK_COUNT(key, x, y, level) \
  tuning::sample_count(E.settings->key, E.settings->key##_fraction, tuning::Knob::key, \
                       {(uint32_t)(x), (uint32_t)(y), (uint32_t)(level)})
#else
#define BLOCK_COUNT(key, x, y, level) E.settings->key
#endif

// The legacy API configures the next encode. Tuned encodes use their own
// resolved settings object, which is read-only for the duration of the frame.
static tiny_settings base_settings = {
#include "settings_init.inc"
};

#ifdef TINY_CPP_TUNING
void tiny_reset_search(void) {
  tuning::set_search_defaults(base_settings);
  tuning::set_partition(base_settings, 0);
  tuning::set_chroma_palette(base_settings, 0);
  tuning::set_luma_transform(base_settings, 0);
  tuning::set_lossless(base_settings, 0);
}

static int transform_split_enabled(int txs, int photo) {
  return txs == 2 || (txs == 1 && photo) || (txs == 3 && !photo);
}

tiny_settings tiny_resolve_settings(const tiny_tune &tune) {
  auto settings = base_settings;
  tuning::apply(settings, tune);
  return settings;
}
#endif

#if defined(TINY_CPP_TUNING) && defined(TINY_STATS)
static unsigned luma_trial_quota;
static int block_rate_feedback = 2;
static tuning::WorkFeedbackMode work_feedback_mode;
#endif
#if defined(TINY_CPP_TUNING) && !defined(TINY_STATS)
static constexpr unsigned luma_trial_quota = 0;
static constexpr int block_rate_feedback = 2;
static constexpr auto work_feedback_mode = tuning::WorkFeedbackMode::TileBudget;
#endif

void tiny_param(const char *name, double v) {
#if defined(TINY_CPP_TUNING) && defined(TINY_STATS)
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
#ifndef TINY_CPP_TUNING
  if (!strcmp(name, "effort")) {
    tiny_effort((int)v);
    return;
  }
#endif
#define TINY_SET_Core(type, key) if (!strcmp(name, #key)) { base_settings.key = (type)v; return; }
#define TINY_SET_Legacy TINY_SET_Core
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
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) TINY_SET_##scope(type, key)
#include "tuning.def"
#undef TINY_KNOB
#undef TINY_SET_Debug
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
static inline int16_t *qcoef(int p, int x, int y) { return E.qc[p] + morton(x >> 2, y >> 2) * 16; }
static inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
// Continuous knobs over discrete settings: v = 1.3 gives step 1 on 70 % and step 2 on 30 % of the blocks, chosen by a hash of
// the block position (deterministic, spatially uncorrelated), so size and time move smoothly with v.
static inline int dith(float v, int x, int y, int lvl) {
  int b = (int)v; float f = v - (float)b;
  uint32_t h = ((uint32_t)x * 73856093u ^ (uint32_t)y * 19349663u ^ (uint32_t)lvl * 83492791u) * 2654435761u;
  return b + ((float)(h >> 16) < f * 65536.0f);
}
static inline int ilog2(int v) { return 31 - __builtin_clz(v); }

// ================================================================ bit cost
static uint16_t cost_tab[1025];       // -log2(p/1024) in 1/16 bit... (see init_costs)
static void init_costs(void) {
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
#if defined(TINY_TRACE) || defined(TINY_DEV)
#include <stdio.h>
#endif
#ifdef TINY_TRACE
static FILE *trace_f;
#endif
static inline void S(sink_t *k, cdf_t *cdf, int v, int n) {
#ifdef TINY_TRACE
  if (k->rc && trace_f) fprintf(trace_f, "%d n=%d v=%d bits=%.2f\n", (int)k->rc->n, n, v, sym_cost(cdf, v) / 256.0);
#endif
  if (k->rc) put(k->rc, cdf, v, n); else k->cost += sym_cost(cdf, v);
}
static inline void BIT(sink_t *k, int b) { if (k->rc) rc_literal_bit(k->rc, b); else k->cost += 256; }

// ================================================================ quantiser / transforms
static const uint8_t q_to_qidx_hi[2] = {249, 255};
static int quantizer_to_qindex(int q) { return q < 62 ? q * 4 : q_to_qidx_hi[q - 62]; }

static float gain_dct[4], gain_id[4];       // coefficient scale so that inverse(coef) ~ residual
static int g_photo, g_lowcol;                           // photographic tile and low-colour flags
// Only the candidate itself is discrete. Use separate block draws for
// unrelated tools so that one sample never switches a whole preset.
static inline int sample_share(float share, int x, int y, int lvl) {
  // At the endpoints spatial rounding is exact without hashing.
  return share >= 1 || (share > 0 && dith(share, x, y, lvl));
}
static inline int local_trial(int fallback, int x, int y, int lvl, int salt) {
#ifdef TINY_CPP_FEEDBACK
  if (E.edge_share >= 0) return sample_share(E.edge_share, x, y, lvl + salt);
#endif
  return fallback;
}
static inline float palette_density(void) {
#ifdef TINY_CPP_FEEDBACK
  if (E.edge_share >= 0) return E.sparse;
#endif
  return (float)g_lowcol;
}
static float dctm[4][32][32], dctmT[4][32][32], admT[3][16][16];               // orthonormal DCT-II matrices (N = 4,8,16,32)

static int cos_idx(int i) {                  // cos(i*pi/128) * 4096, any integer i
  i &= 255;
  if (i > 128) i = 256 - i;
  if (i > 64) return -cospi_tab[128 - i];
  return i == 64 ? 0 : cospi_tab[i];
}
static float fsqrt(float x) { float r = x > 1 ? x : 1; for (int i = 0; i < 20; i++) r = 0.5f * (r + x / r); return r; }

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
    uint8_t *row = dst + r * stride;
#ifdef __wasm_simd128__
    v128_t px = wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(row)));
    v128_t values = wasm_i32x4_add(px, (vertical[r] + 8) >> 4);
    v128_t narrow = wasm_i16x8_narrow_i32x4(values, values);
    wasm_v128_store32_lane(row, wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
#else
    v4b px;
    memcpy(&px, row, 4);
    v4i values = vclamp(__builtin_convertvector(px, v4i) + ((vertical[r] + 8) >> 4), 0, 255);
    px = __builtin_convertvector(values, v4b);
    memcpy(row, &px, 4);
#endif
  }
}

// Inverse 2-D transform of libaom-layout coefficients, added to dst (n x n, stride ds).
static void inv_txfm_add(const int32_t *coef, int type, int lg, int n, uint8_t *dst, int ds) {
  WK(itx_px, n * n);
  if (lg == 2 && type == TX_DCT) {
    inv_dct4_add(coef, dst, ds);
    return;
  }
  v4i buf[32 * 8], tin[32], tout[32];       // buf[c * ng + g]: row-pass output of column c for rows 4g..4g+3 (one per lane)
  int tl = lg - 2, ng = n >> 2;
  vf1d f = type == TX_IDTX ? v_iid_f[tl] : v_idct_f[tl], fc = f;
  if (type == TX_ADST_DCT || type == TX_ADST_ADST) fc = v_iadst_f[tl];       // vertical
  if (type == TX_DCT_ADST || type == TX_ADST_ADST) f = v_iadst_f[tl];         // horizontal
  int sh = -inv_shift0[tl];
  v4i rnd = {0, 0, 0, 0}; if (sh) rnd += 1 << (sh - 1);
  for (int g = 0; g < ng; g++) {
    v4i nz = {0, 0, 0, 0};
    for (int c = 0; c < n; c++) { v4i v = vclamp(*(const v4iu *)(coef + c * n + 4 * g), -32768, 32767); tin[c] = v; nz |= v; }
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
    for (int r = 0; r < n; r++) {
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
static void fdct2d_lee(const float *res, int lg, float *coef, float g) {
  int n = 1 << lg, t = lg - 2;
  WK(fdct_lee, n * n * lg);
  void (*lf)(const v4 *, v4 *) = lg == 3 ? lee4_8 : lg == 4 ? lee4_16 : lee4_32;
  static float tmp[32 * 32];
  v4 in[64], out[64];
  for (int r0 = 0; r0 < n; r0 += 4) {
    for (int i = 0; i < n; i += 4) {
      v4 a = *(const v4fu *)(res + r0 * n + i), b = *(const v4fu *)(res + (r0 + 1) * n + i);
      v4 c = *(const v4fu *)(res + (r0 + 2) * n + i), d = *(const v4fu *)(res + (r0 + 3) * n + i);
      TR4(a, b, c, d, in[i], in[i + 1], in[i + 2], in[i + 3])
    }
    lf(in, out);
    for (int k = 0; k < n; k += 4) {
      v4 a = out[k] * lee_scale[t][k], b = out[k + 1] * lee_scale[t][k + 1], c = out[k + 2] * lee_scale[t][k + 2], d = out[k + 3] * lee_scale[t][k + 3];
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(tmp + r0 * n + k) = q0; *(v4fu *)(tmp + (r0 + 1) * n + k) = q1; *(v4fu *)(tmp + (r0 + 2) * n + k) = q2; *(v4fu *)(tmp + (r0 + 3) * n + k) = q3;
    }
  }
  for (int k0 = 0; k0 < n; k0 += 4) {
    for (int r = 0; r < n; r++) in[r] = *(const v4fu *)(tmp + r * n + k0);
    lf(in, out);
    for (int l = 0; l < n; l += 4) {
      v4 a = out[l] * (lee_scale[t][l] * g), b = out[l + 1] * (lee_scale[t][l + 1] * g), c = out[l + 2] * (lee_scale[t][l + 2] * g), d = out[l + 3] * (lee_scale[t][l + 3] * g);
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(coef + k0 * n + l) = q0; *(v4fu *)(coef + (k0 + 1) * n + l) = q1; *(v4fu *)(coef + (k0 + 2) * n + l) = q2; *(v4fu *)(coef + (k0 + 3) * n + l) = q3;
    }
  }
}
static void init_transforms(void) {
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
      int32_t in[16] = {0}, out[16];
      in[k] = 1 << 14;
      iadst_f[t](in, out, 12, stage_range24);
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
    uint8_t d[FH * FW];
    for (int type = 0; type < 2; type++) {
      memset(d, 128, sizeof d);
      coef[0] = type ? 128 : 2048;
      inv_txfm_add(coef, type ? TX_IDTX : TX_DCT, t + 2, n, d, FW);   // t + 2 = log2(n)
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
  if (px < 0 || py < 0 || px >= FW || py >= FH) return 0;
  int sbr = py >> 6, cbr = by >> 6;
  if (sbr != cbr) return sbr < cbr;
  int sbc = px >> 6, cbc = bx >> 6;
  if (sbc != cbc) return sbc < cbc;
  return morton((px & 63) >> 2, (py & 63) >> 2) < morton((bx & 63) >> 2, (by & 63) >> 2);
}

// edge samples: above[-1..2n-1], left[-1..2n-1] (index +1); ft = intra edge filter type (above / left block uses a SMOOTH mode)
typedef struct { int above[130], left[130], ha, hl, ft; unsigned gen; } edges_t;
static unsigned g_egen;
static int g_eox = -1, g_eoy;   // block origin while predicting the 4x4 transform blocks of a split 8x8 (filter type comes from the block's neighbours)
static int is_smooth_mode(int m) { return m >= SMOOTH_PRED && m <= SMOOTH_H_PRED; }
static void get_edges(int p, int x, int y, int n, edges_t *ed) {
  uint8_t (*r)[FW] = E.rec[p];
  int *above = ed->above, *left = ed->left;
  int ha = y > 0, hl = x > 0;
  int har = ha && decoded(x + n, y - 1, x, y), hbl = hl && decoded(x - 1, y + n, x, y);
  ed->ha = ha; ed->hl = hl; ed->gen = ++g_egen;
  int ox = g_eox >= 0 ? g_eox : x, oy = g_eox >= 0 ? g_eoy : y;
  ed->ft = !p && ((oy > 0 && is_smooth_mode(E.mi_ymode[(oy >> 2) - 1][ox >> 2])) || (ox > 0 && is_smooth_mode(E.mi_ymode[oy >> 2][(ox >> 2) - 1])));   // chroma: from the neighbours' uv modes (never smooth)
  int base = 128;
  for (int i = 0; i < n; i++) above[1 + i] = ha ? r[y - 1][x + i] : hl ? r[y][x - 1] : base - 1;
  for (int i = n; i < 2 * n; i++)
    above[1 + i] = (ha && har) ? r[y - 1][x + i] : ha ? r[y - 1][x + n - 1] : hl ? r[y][x - 1] : base - 1;
  for (int i = 0; i < n; i++) left[1 + i] = hl ? r[y + i][x - 1] : ha ? r[y - 1][x] : base + 1;
  for (int i = n; i < 2 * n; i++)
    left[1 + i] = (hl && hbl) ? r[y + i][x - 1] : hl ? r[y + n - 1][x - 1] : ha ? r[y - 1][x] : base + 1;
  int tl = (ha && hl) ? r[y - 1][x - 1] : ha ? r[y - 1][x] : hl ? r[y][x - 1] : base;
  above[0] = left[0] = tl;
}

// ---- intra edge filter / upsampling (spec 7.11.2.9-11; libaom av1_filter_intra_edge / av1_upsample_intra_edge)
static int edge_strength(int n, int delta, int type) {    // square blocks: blk_wh = 2n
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
// Output the filtered edge directly from the source, with the adjusted
// corner as the left padding. The first (corner) sample stays unchanged.
static void edge_filter(int *p, const int *src, int sz, int strength) {
  WK(edge_px, sz);
  int e[136];
  e[1] = e[2] = p[0];
  memcpy(e + 3, src + 1, (sz - 1) * sizeof(int));
  e[sz + 2] = e[sz + 3] = src[sz - 1];
#ifdef __wasm_simd128__
  // sz minus the corner is one or two block widths, always divisible by four.
  typedef int edge4 __attribute__((vector_size(16), aligned(4)));
  for (int i = 1; i < sz; i += 4) {
    const edge4 pair = *(const edge4 *)(e + i + 1) + *(const edge4 *)(e + i + 3);
    const edge4 center = *(const edge4 *)(e + i + 2);
    edge4 value;
    if (strength == 3) {
      const edge4 outer = *(const edge4 *)(e + i) + *(const edge4 *)(e + i + 4);
      value = (outer + 2 * (pair + center) + 4) >> 3;
    } else if (strength == 2) {
      value = (5 * pair + 6 * center + 8) >> 4;
    } else {
      value = (pair + 2 * center + 2) >> 2;
    }
    *(edge4 *)(p + i) = value;
  }
#else
  static const int ker[3][5] = {{0, 4, 8, 4, 0}, {0, 5, 6, 5, 0}, {2, 4, 4, 4, 2}};
  const int *k = ker[strength - 1];
  for (int i = 1; i < sz; i++) p[i] = (k[0] * e[i] + k[1] * e[i + 1] + k[2] * e[i + 2] + k[3] * e[i + 3] + k[4] * e[i + 4] + 8) >> 4;
#endif
}
static void edge_up(int *p, int sz) {                      // p[-1..sz-1] -> p[-2..2sz-2]
  WK(edge_px, sz);
  int in[24];
  in[0] = in[1] = p[-1];
  for (int i = 0; i < sz; i++) in[i + 2] = p[i];
  in[sz + 2] = p[sz - 1];
  p[-2] = in[0];
  for (int i = 0; i < sz; i++) {
    int s = (-in[i] + 9 * in[i + 1] + 9 * in[i + 2] - in[i + 3] + 8) >> 4;
    p[2 * i - 1] = s < 0 ? 0 : s > 255 ? 255 : s;
    p[2 * i] = in[i + 2];
  }
}

static const int dr_deriv[90] = {0,0,0,1023,0,0,547,0,0,372,0,0,0,0,273,0,0,215,0,0,178,0,0,151,0,0,132,0,0,116,0,0,102,0,0,0,90,0,0,80,0,0,71,0,0,64,0,0,57,0,0,51,0,0,45,0,0,0,40,0,0,35,0,0,31,0,0,27,0,0,23,0,0,19,0,0,15,0,0,0,0,11,0,0,7,0,0,3,0,0};
static const int mode_angle[13] = {0, 90, 180, 45, 135, 113, 157, 203, 67, 0, 0, 0, 0};

static int is_directional(int m) { return m >= V_PRED && m <= D67_PRED; }

// Filtered / upsampled copy of one edge (side 0 above, 1 left) for a directional prediction, cached per block:
// the result depends only on (zone 2 or not, strength, upsampling), which the mode / angle-delta search repeats.
static int g_ec[2][16][136]; static unsigned g_ec_gen, g_ec_valid[2];
static const int *dir_edge(const edges_t *ed, int side, int z2, int delta, int n) {
  const int *src = side ? ed->left : ed->above;
  int corner = z2 && 2 * n >= 24;
  int st = (side ? ed->hl : ed->ha) ? edge_strength(n, delta, ed->ft) : 0, up = edge_upsample(n, delta, ed->ft);
  if (!corner && !st && !up) return src + 1;
  if (g_ec_gen != ed->gen) { g_ec_gen = ed->gen; g_ec_valid[0] = g_ec_valid[1] = 0; }
  int key = z2 * 8 + st * 2 + up;
  int *buf = g_ec[side][key] + 2;                          // buf[-2..]
  if (!(g_ec_valid[side] >> key & 1)) {
    g_ec_valid[side] |= 1u << key;
    const int count = z2 ? n : 2 * n;
    buf[-1] = corner ? (ed->left[1] * 5 + ed->above[0] * 6 + ed->above[1] * 5 + 8) >> 4 : src[0];
    if (st) edge_filter(buf - 1, src, count + 1, st);
    else memcpy(buf, src + 1, count * sizeof(int));
    if (up) edge_up(buf, count);
  }
  return buf;
}

// Directional zones 1-3 from (possibly filtered / upsampled) edges a[-2..], l[-2..]. Inlined with constant ua / ul so the
// common no-upsampling case keeps plain shifts.
static inline __attribute__((always_inline)) void dr_zones(const int *a, const int *l, int n, int angle, int dx, int dy, int ua, int ul, uint8_t *dst) {
#ifdef __wasm_simd128__
  if (angle == 45 || angle == 135) {
    // Exact diagonals have zero fractional shift and no upsampling.
    // Each prediction row is a window into the same two edge lengths.
    uint8_t line[129];
    for (int i = 0; i < n; i += 4) {
      const v128_t top = wasm_v128_load(a + i);
      v128_t other = wasm_v128_load((angle == 45 ? a + n : l) + i);
      if (angle == 135) other = wasm_i32x4_shuffle(other, other, 3, 2, 1, 0);
      const v128_t pair = wasm_i16x8_narrow_i32x4(top, other);
      const v128_t packed = wasm_u8x16_narrow_i16x8(pair, pair);
      wasm_v128_store32_lane(line + (angle == 45 ? 0 : n + 1) + i, packed, 0);
      wasm_v128_store32_lane(line + (angle == 45 ? n + i : n - i - 4), packed, 1);
    }
    if (angle == 135) {
      // Leave one space between left and top for the corner.
      line[n] = a[-1];
    }
    for (int r = 0; r < n; ++r)
      memcpy(dst + r * n, line + (angle == 45 ? r + 1 : n - r), n);
    return;
  }
#endif
  if (angle < 90) {                     // z1: above row, going right
    const int maxbx = (2 * n - 1) << ua, fb = 6 - ua, inc = 1 << ua;
    for (int r = 0; r < n; r++) {
      const int pos = (r + 1) * dx;
      const int shift = ((pos << ua) & 63) >> 1;
      int base = pos >> fb;
      int count = (maxbx - base + inc - 1) >> ua;
      count = count < 0 ? 0 : count > n ? n : count;
      uint8_t *row = dst + r * n;
      for (int c = 0; c < count; c++, base += inc)
        row[c] = (uint8_t)((a[base] * (32 - shift) + a[base + 1] * shift + 16) >> 5);
      if (count < n) memset(row + count, a[maxbx], n - count);
    }
  } else if (angle < 180) {             // z2: both edges
    const int fbx = 6 - ua, fby = 6 - ul, inc = 1 << ua;
    for (int r = 0; r < n; r++) {
      uint8_t *row = dst + r * n;
      const int edge_distance = (r + 1) * dx;
      // Above is usable when c * 64 - edge_distance >= -64.
      int left_count = (edge_distance - 1) >> 6;
      if (left_count > n) left_count = n;
      int pos_y = (r << 6) - dy;
      for (int c = 0; c < left_count; ++c, pos_y -= dy) {
        const int base = pos_y >> fby;
        const int shift = ((pos_y * (1 << ul)) & 63) >> 1;
        row[c] = (uint8_t)((l[base] * (32 - shift) + l[base + 1] * shift + 16) >> 5);
      }
      const int pos_x = (left_count << 6) - edge_distance;
      const int shift = ((pos_x * inc) & 63) >> 1;
      int base = pos_x >> fbx;
      for (int c = left_count; c < n; ++c, base += inc)
        row[c] = (uint8_t)((a[base] * (32 - shift) + a[base + 1] * shift + 16) >> 5);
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
        for (int r = 0; r < n; r += 4) {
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
          const v128_t columns = wasm_u8x16_narrow_i16x8(left, right);
          const v128_t pixels = wasm_i8x16_shuffle(columns, columns,
              0,4,8,12,1,5,9,13,2,6,10,14,3,7,11,15);
          uint8_t *row = dst + r * n + c;
          wasm_v128_store32_lane(row, pixels, 0);
          wasm_v128_store32_lane(row + n, pixels, 1);
          wasm_v128_store32_lane(row + 2 * n, pixels, 2);
          wasm_v128_store32_lane(row + 3 * n, pixels, 3);
        }
      }
      return;
    }
#endif
    int maxby = (n + n - 1) << ul, fb = 6 - ul, inc = 1 << ul;
    for (int c = 0; c < n; c++) {
      int pos = (c + 1) * dy, base = pos >> fb, sh = ((pos << ul) & 63) >> 1;
      int count = (maxby - base + inc - 1) >> ul;
      count = count < 0 ? 0 : count > n ? n : count;
      int r = 0;
      for (; r < count; r++, base += inc) {
        const int first = l[base];
        dst[r * n + c] = (uint8_t)(first + (((l[base + 1] - first) * sh + 16) >> 5));
      }
      for (; r < n; r++) dst[r * n + c] = (uint8_t)l[maxby];
    }
  }
}

// Predicts an n x n block into dst (stride n).
static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst);
static void predict(int p, int x, int y, int n, int mode, int ad, uint8_t *dst) {
  edges_t ed;
  get_edges(p, x, y, n, &ed);
  predict_e(&ed, n, mode, ad, dst);
}
// Same prediction from edge samples gathered once for the block (they lie outside it, so they do not change while its modes are tried).
static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst) {
  const int *above = ed->above, *left = ed->left;
  int ha = ed->ha, hl = ed->hl;
  const int *A = above + 1, *L = left + 1;
  int lg = ilog2(n);
  WK(pred, 1); WK(pred_px, n * n);
  if (mode == DC_PRED) {
    int v;
    if (ha && hl) { int s = n; for (int i = 0; i < n; i++) s += A[i] + L[i]; v = s >> (lg + 1); }
    else if (ha) { int s = n >> 1; for (int i = 0; i < n; i++) s += A[i]; v = s >> lg; }
    else if (hl) { int s = n >> 1; for (int i = 0; i < n; i++) s += L[i]; v = s >> lg; }
    else v = 128;
    memset(dst, v, n * n);
  } else if (mode == V_PRED && ad == 0) {
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c];
  } else if (mode == H_PRED && ad == 0) {
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r];
  } else if (mode == PAETH_PRED) {
    int tl = above[0];
#ifdef __wasm_simd128__
    v128_t corner = wasm_i32x4_splat(tl);
    for (int r = 0; r < n; r++) {
      v128_t side = wasm_i32x4_splat(L[r]);
      v128_t pa = wasm_i32x4_abs(wasm_i32x4_sub(side, corner));
      for (int c = 0; c < n; c += 4) {
        v128_t top = wasm_v128_load(A + c);
        v128_t pl = wasm_i32x4_abs(wasm_i32x4_sub(top, corner));
        v128_t pt = wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_add(top, side), wasm_i32x4_add(corner, corner)));
        v128_t choose_left = wasm_v128_and(wasm_i32x4_le(pl, pa), wasm_i32x4_le(pl, pt));
        v128_t value = wasm_v128_bitselect(side, wasm_v128_bitselect(top, corner, wasm_i32x4_le(pa, pt)), choose_left);
        v128_t narrow = wasm_i16x8_narrow_i32x4(value, value);
        wasm_v128_store32_lane(dst + r * n + c, wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
      }
    }
#else
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
      int base = A[c] + L[r] - tl;
      int pl = abs(base - L[r]), pa = abs(base - A[c]), pt = abs(base - tl);
      dst[r * n + c] = (pl <= pa && pl <= pt) ? L[r] : (pa <= pt) ? A[c] : tl;
    }
#endif
  } else if (mode == SMOOTH_PRED) {
    const uint8_t *w = sm_w + n - 4;
    int bl = L[n - 1], tr = A[n - 1];
    for (int r = 0; r < n; r++) {
      int hv = w[r], lh = L[r] - tr, bias = (256 - hv) * bl + 256 * tr + 256;
      for (int c = 0; c < n; c++) dst[r * n + c] = (uint8_t)((hv * A[c] + w[c] * lh + bias) >> 9);
    }
  } else if (mode == SMOOTH_V_PRED) {
    const uint8_t *w = sm_w + n - 4;
    int bl = L[n - 1];
    for (int r = 0; r < n; r++) {
      int hv = w[r], bias = (256 - hv) * bl + 128;
      for (int c = 0; c < n; c++) dst[r * n + c] = (uint8_t)((hv * A[c] + bias) >> 8);
    }
  } else if (mode == SMOOTH_H_PRED) {
    const uint8_t *w = sm_w + n - 4;
    int tr = A[n - 1], bias = 256 * tr + 128;
    for (int r = 0; r < n; r++) {
      int lh = L[r] - tr;
      for (int c = 0; c < n; c++) dst[r * n + c] = (uint8_t)((w[c] * lh + bias) >> 8);
    }
  } else {  // directional
    WK(pred_dir_px, n * n);
    int angle = mode_angle[mode] + 3 * ad;
    int dx = 0, dy = 0;
    if (angle < 90) dx = dr_deriv[angle];
    else if (angle > 90 && angle < 180) { dx = dr_deriv[180 - angle]; dy = dr_deriv[angle - 90]; }
    else if (angle > 180) dy = dr_deriv[270 - angle];
    if (angle == 90) { for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c]; return; }
    if (angle == 180) { for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r]; return; }
    int need_a = angle < 180, need_l = angle > 90;
    if ((!need_a && !hl) || (!need_l && !ha)) {          // libaom: the only needed edge is missing -> flat block
      memset(dst, need_l ? (ha ? A[0] : 129) : (hl ? L[0] : 127), n * n);
      return;
    }
    const int *a = above + 1, *l = left + 1;
    int ua = 0, ul = 0;
    if (g_ief_on) {
      int z2 = need_a && need_l;
      if (need_a) { ua = edge_upsample(n, angle - 90, ed->ft); a = dir_edge(ed, 0, z2, angle - 90, n); }
      if (need_l) { ul = edge_upsample(n, angle - 180, ed->ft); l = dir_edge(ed, 1, z2, angle - 180, n); }
    }
    if (ua | ul) dr_zones(a, l, n, angle, dx, dy, ua, ul, dst);
    else dr_zones(a, l, n, angle, dx, dy, 0, 0, dst);
  }
}
// ================================================================ coefficient coding
static uint16_t scan_tab[4][1024];  // default (zig-zag) scan of each square transform size, filled by init_iscan
#ifdef __wasm_simd128__
static uint8_t scan4_bytes[16];
#endif
static uint16_t iscan_tab[4][1024];
#if defined(TINY_CPP_TUNING) && defined(__wasm_simd128__)
static uint16_t zero_run_base[2][1025][3];
#endif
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

static void init_iscan(void) {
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
#if defined(TINY_CPP_TUNING) && defined(__wasm_simd128__)
      if (t >= 2) {
        uint16_t (*counts)[3] = zero_run_base[t - 2];
        counts[c + 1][0] = counts[c][0] + (base == 0);
        counts[c + 1][1] = counts[c][1] + (base == 1);
        counts[c + 1][2] = counts[c][2] + (base == 6);
      }
#endif
    }
  }
}
// Default CDFs, unpacked once from defaults.h (rows stored without their closing 0 and counter, an all-zero row as 0).
static ModeCtx def_mc;
static CoefCtx def_cc[4];
static const uint16_t *unpack_rows(const uint16_t *p, cdf_t *d, const uint16_t (*shape)[2], int nf) {
  for (int f = 0; f < nf; f++) for (int r = 0, w = shape[f][1]; r < shape[f][0]; r++, d += w) {
    int n = *p ? w - 2 : 1;
    memset(d, 0, (size_t)w * sizeof *d); memcpy(d, p, (size_t)n * sizeof *d); p += n;
  }
  return p;
}
static void unpack_cdfs(void) {
  const uint16_t *p = unpack_rows(def_cdfs, (cdf_t *)&def_mc, mode_shape, sizeof mode_shape / sizeof *mode_shape);
  for (int b = 0; b < 4; b++) p = unpack_rows(p, (cdf_t *)&def_cc[b], coef_shape, sizeof coef_shape / sizeof *coef_shape);
}
static const int eob_start[12] = {0, 1, 2, 3, 5, 9, 17, 33, 65, 129, 257, 513};
static const int eob_bits[12] = {0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9};

static void write_golomb(sink_t *k, int level) {
  int x = level + 1, len = 0;
  for (int i = x; i; i >>= 1) len++;
  for (int i = 0; i < len - 1; i++) BIT(k, 0);
  for (int i = len - 1; i >= 0; i--) BIT(k, (x >> i) & 1);
}

// Codes one transform block's coefficients (tx class 2D). `lev` holds signed levels in libaom layout.
// Returns the entropy-context byte (cul_level | dc_sign << 3) for the neighbours.
static int code_txb_wr(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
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

// Cost (1/256 bit) of the end-of-block position (eob >= 1).
static int eob_cost(int lg, int pt, int eob) {
  CoefCtx *cc = &E.cc;
  int pt_tok = eob < 3 ? eob : 33 - __builtin_clz(eob - 1), nb = eob_bits[pt_tok];
  const cdf_t *cd = lg == 2 ? cc->eob16[pt][0] : lg == 3 ? cc->eob64[pt][0] : lg == 4 ? cc->eob256[pt][0] : cc->eob1024[pt][0];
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
    int sym = txtype == TX_IDTX ? 0 : txtype == TX_DCT ? 1 : txtype == TX_ADST_ADST ? 2 + o : txtype == TX_ADST_DCT ? 3 + o : 4 + o;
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
static rdoq_costs rdoq_tables[4][2];
static unsigned rdoq_tables_ready;

static rdoq_costs *rdoq_cost_table(int t, int pt) {
  rdoq_costs *costs = &rdoq_tables[t][pt];
  unsigned bit = 1u << (2 * t + pt);
  if (!(rdoq_tables_ready & bit)) {
    for (int ctx = 0; ctx < 42; ctx++)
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

// Cost-only version of code_txb (no range coder): same symbols in the same order, accumulated in a local.
static int code_txb_cost(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                         int skip_ctx, int dcs_ctx) {
  int t = lg - 2, pt = plane > 0, txs = t;
  int n = 1 << lg;
  CoefCtx *cc = &E.cc;
  WK(txb_cost, 1); WK(txb_coef, eob);
  if (eob == 0) { k->cost += sym_cost(cc->txb_skip[txs][skip_ctx], 1); return 0; }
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
static int code_txb(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                    int skip_ctx, int dcs_ctx) {
  return k->rc ? code_txb_wr(k, plane, lg, lev, eob, txtype, ymode, skip_ctx, dcs_ctx) : code_txb_cost(k, plane, lg, lev, eob, txtype, ymode, skip_ctx, dcs_ctx);
}
// ================================================================ palette mode
static int ceil_log2i(int x) { return x < 2 ? 0 : 32 - __builtin_clz(x - 1); }
static void lit(sink_t *k, int v, int nbits) { for (int i = nbits - 1; i >= 0; i--) BIT(k, v >> i & 1); }
static void write_uniform(sink_t *k, int n, int v) {
  int l = 32 - __builtin_clz(n), m = (1 << l) - n;
  if (l == 0) return;
  if (v < m) lit(k, v, l - 1); else { lit(k, m + ((v - m) >> 1), l - 1); lit(k, (v - m) & 1, 1); }
}
static blk_t *blk_at(const uint8_t (*L)[MI], int x4, int y4) {
  int lv = L[y4][x4], n4 = 1 << lv;
  return &E.bl[lv][(y4 / n4) * (MI / n4) + (x4 / n4)];
}
static void cache_add(uint8_t *c, int *n, int v) { if (*n > 0 && c[*n - 1] == v) return; c[(*n)++] = (uint8_t)v; }
// merged, sorted colour cache of the above (not across a superblock row) and left neighbours
static int pal_cache(const uint8_t (*L)[MI], int x, int y, int plane, uint8_t *cache) {
  int x4 = x >> 2, y4 = y >> 2;
  const blk_t *a = (y4 & 15) ? blk_at(L, x4, y4 - 1) : 0, *l = x4 ? blk_at(L, x4 - 1, y4) : 0;
  int pl = plane != 0, an = a ? a->pn[pl] : 0, ln = l ? l->pn[pl] : 0, n = 0;
  if (!an && !ln) return 0;
  const uint8_t *ac = a ? a->pc + plane * 8 : 0, *lc = l ? l->pc + plane * 8 : 0;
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
static void delta_colors(sink_t *k, const int *col, int num, int min_val) {
  if (num <= 0) return;
  lit(k, col[0], 8);
  if (num == 1) return;
  int d[8], maxd = 0;
  for (int i = 1; i < num; i++) { d[i - 1] = col[i] - col[i - 1]; if (d[i - 1] > maxd) maxd = d[i - 1]; }
  int bits = ceil_log2i(maxd + 1 - min_val); if (bits < 5) bits = 5;
  int range = 256 - col[0] - min_val;
  lit(k, bits - 5, 2);
  for (int i = 0; i < num - 1; i++) {
    lit(k, d[i] - min_val, bits);
    range -= d[i];
    int b2 = ceil_log2i(range); if (b2 < bits) bits = b2;
  }
}
// cache flags + delta-coded remainder for a sorted colour list
static void pal_colors(sink_t *k, const uint8_t *cache, int nc, const uint8_t *col, int n, int min_val) {
  uint8_t found[16] = {0}; int in[8] = {0}, nin = 0, out[8], no = 0;
  for (int i = 0; i < nc && nin < n; i++)
    for (int j = 0; j < n; j++) if (col[j] == cache[i]) { in[j] = 1; found[i] = 1; nin++; break; }
  for (int i = 0; i < n; i++) if (!in[i]) out[no++] = col[i];
  nin = 0;
  for (int i = 0; i < nc && nin < n; i++) { BIT(k, found[i]); nin += found[i]; }
  delta_colors(k, out, no, min_val);
}
static void pal_colors_v(sink_t *k, const uint8_t *v, int n) {
  int maxd = 0, zero = 0;
  for (int i = 1; i < n; i++) {
    int a = abs(v[i] - v[i - 1]), d = a < 256 - a ? a : 256 - a;
    if (d > maxd) maxd = d;
    if (!d) zero++;
  }
  int bits = ceil_log2i(maxd + 1); if (bits < 4) bits = 4;
  if (2 + 8 + (bits + 1) * (n - 1) - zero < 8 * n) {
    BIT(k, 1); lit(k, bits - 4, 2); lit(k, v[0], 8);
    for (int i = 1; i < n; i++) {
      if (v[i] == v[i - 1]) { lit(k, 0, bits); continue; }
      int d = abs(v[i] - v[i - 1]), sg = v[i] < v[i - 1];
      if (d <= 256 - d) { lit(k, d, bits); BIT(k, sg); } else { lit(k, 256 - d, bits); BIT(k, !sg); }
    }
  } else { BIT(k, 0); for (int i = 0; i < n; i++) lit(k, v[i], 8); }
}
static const int8_t pal_ctx_lut[9] = {-1, -1, 0, -1, -1, 4, 3, 2, 1};
// context and (re-ordered) index of the colour at (r,c) of an n x n map
static int pal_color_ctx(const uint8_t *map, int stride, int r, int c, int m, int *idx) {
  (void)m;
  // distinct neighbour colours with their scores (left 2, top-left 1, top 2), ordered by score desc, colour asc
  int col[3], sc[3], d = 0, cur = map[r * stride + c];
  if (c && r) {                                    // interior pixel with three identical neighbours: one colour with score 5
    int a0 = map[r * stride + c - 1];
    if (map[(r - 1) * stride + c - 1] == a0 && map[(r - 1) * stride + c] == a0) { *idx = cur == a0 ? 0 : cur < a0 ? cur + 1 : cur; return pal_ctx_lut[5]; }
  }
  if (c) { col[0] = map[r * stride + c - 1]; sc[0] = 2; d = 1; }
  if (c && r) {
    int v = map[(r - 1) * stride + c - 1], i = 0;
    while (i < d && col[i] != v) i++;
    if (i < d) sc[i] += 1; else { col[d] = v; sc[d] = 1; d++; }
  }
  if (r) {
    int v = map[(r - 1) * stride + c], i = 0;
    while (i < d && col[i] != v) i++;
    if (i < d) sc[i] += 2; else { col[d] = v; sc[d] = 2; d++; }
  }
  for (int i = 1; i < d; i++) {
    int s_ = sc[i], c_ = col[i], j = i - 1;
    while (j >= 0 && (sc[j] < s_ || (sc[j] == s_ && col[j] > c_))) { sc[j + 1] = sc[j]; col[j + 1] = col[j]; j--; }
    sc[j + 1] = s_; col[j + 1] = c_;
  }
  int below = 0, id = -1;
  for (int i = 0; i < d; i++) { if (col[i] == cur) id = i; below += col[i] < cur; }
  *idx = id >= 0 ? id : d + cur - below;
  int s0 = d > 0 ? sc[0] : 0, s1 = d > 1 ? sc[1] : 0, s2 = d > 2 ? sc[2] : 0;
  return pal_ctx_lut[s0 + s1 * 2 + s2 * 2];
}
// Context and promoted index depend only on four three-bit palette indices.
static uint8_t pal_contexts[8][8][8][8];

static void init_pal_contexts(void) {
  static int ready;
  if (ready) return;
  for (int left = 0; left < 8; left++) for (int top = 0; top < 8; top++)
    for (int diagonal = 0; diagonal < 8; diagonal++) for (int current = 0; current < 8; current++) {
      uint8_t map[4] = {(uint8_t)diagonal, (uint8_t)top, (uint8_t)left, (uint8_t)current};
      int index;
      int context = pal_color_ctx(map, 2, 1, 1, 8, &index);
      pal_contexts[left][top][diagonal][current] = (uint8_t)((context << 3) | index);
    }
  ready = 1;
}

static inline int pal_promote(int current, int neighbor) {
  return current == neighbor ? 0 : current + (current < neighbor);
}

static void pal_map_code(sink_t *k, int uv, int x, int y, int n, int m) {
  WK(pal_map_px, n * n);
  init_pal_contexts();
  const uint8_t (*rows)[FW] = E.pm[uv] + y;
  write_uniform(k, m, rows[0][x]);
  cdf_t (*cdf)[9] = uv ? E.mc.pal_uv_color[m - 2] : E.mc.pal_y_color[m - 2];
  if (!k->rc) {
    // Decision-time CDFs are fixed. Row order keeps reads contiguous and
    // produces the same integer sum as the range coder's diagonal scan.
    uint16_t costs[5][8];
    for (int ctx = 0; ctx < 5; ctx++)
      for (int i = 0; i < m; i++) costs[ctx][i] = (uint16_t)sym_cost(cdf[ctx], i);
    int sum = 0;
    for (int c = x + 1; c < x + n; c++)
      sum += costs[0][pal_promote(rows[0][c], rows[0][c - 1])];
    for (int r = 1; r < n; r++) {
      const uint8_t *row = rows[r], *above = rows[r - 1];
      sum += costs[0][pal_promote(row[x], above[x])];
      for (int c = x + 1; c < x + n; c++) {
        int code = pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]];
        sum += costs[code >> 3][code & 7];
      }
    }
    k->cost += sum;
    return;
  }
  for (int kk = 1; kk < 2 * n - 1; kk++)
    for (int j = kk < n - 1 ? kk : n - 1; j >= (kk - n + 1 > 0 ? kk - n + 1 : 0); j--) {
      int r = kk - j, c = x + j;
      int code;
      if (!r) code = pal_promote(rows[0][c], rows[0][c - 1]);
      else if (!j) code = pal_promote(rows[r][c], rows[r - 1][c]);
      else code = pal_contexts[rows[r][c - 1]][rows[r - 1][c]][rows[r - 1][c - 1]][rows[r][c]];
      S(k, cdf[code >> 3], code & 7, m);
    }
}
// palette syntax of one block: flags, sizes, colours (phase 0) and colour maps (phase 1)
static void pal_info(sink_t *k, const uint8_t (*L)[MI], int x, int y, int n, const blk_t *b) {
  if (n < 8) return;
  int x4 = x >> 2, y4 = y >> 2, bctx = 2 * (ilog2(n) - 3);
  if (b->ymode == DC_PRED) {
    int ctx = 0;
    if (y4) ctx += blk_at(L, x4, y4 - 1)->pn[0] > 0;
    if (x4) ctx += blk_at(L, x4 - 1, y4)->pn[0] > 0;
    S(k, E.mc.pal_y_mode[bctx][ctx], b->pn[0] > 0, 2);
    if (b->pn[0]) {
      S(k, E.mc.pal_y_size[bctx], b->pn[0] - 2, 7);
      uint8_t cache[16]; int nc = pal_cache(L, x, y, 0, cache);
      pal_colors(k, cache, nc, b->pc, b->pn[0], 1);
    }
  }
  if (!E.mono && b->uvmode == DC_PRED) {
    S(k, E.mc.pal_uv_mode[b->pn[0] > 0], b->pn[1] > 0, 2);
    if (b->pn[1]) {
      S(k, E.mc.pal_uv_size[bctx], b->pn[1] - 2, 7);
      uint8_t cache[16]; int nc = pal_cache(L, x, y, 1, cache);
      pal_colors(k, cache, nc, b->pc + 8, b->pn[1], 0);
      pal_colors_v(k, b->pc + 16, b->pn[1]);
    }
  }
}
static int pal_log2tab[9] = {0, 0, 256, 406, 512, 594, 662, 720, 768};   // log2(m) in 1/256 bit
// decision-time estimate of a colour map's bits (no context modelling)
static void pal_map_est(sink_t *k, int uv, int x, int y, int n, int m) {
  int ch = 0;
  for (int r = 1; r < n; r++) {                    // row 0 and column 0 never count
    const uint8_t *row = &E.pm[uv][y + r][x], *up = row - FW;
    int s = 0;
    for (int c = 1; c < n; c++) s += (row[c] != row[c - 1]) & (row[c] != up[c]);
    ch += s;
  }
  k->cost += ch * 279 + (int)(ch * 1.455f * pal_log2tab[m]) + (n * n - ch) * 58 + 17 * 256;
}
static void pal_map(sink_t *k, int uv, int x, int y, int n, int m) {
  if (n < 8 || !m) return;
  if (E.settings->pf && !k->rc) pal_map_est(k, uv, x, y, n, m);
  else pal_map_code(k, uv, x, y, n, m);
}

static void pal_maps(sink_t *k, int x, int y, int n, const blk_t *b) {
  pal_map(k, 0, x, y, n, b->pn[0]);
  pal_map(k, 1, x, y, n, b->pn[1]);
}

// ---------------------------------------------------------------- encoder side
// Distinct (Y) or (U,V) values of the block with pixel counts; nu = 0 when too many to be worth a palette.
static int pu[128][2], pcnt[128], pnu, pnu_cur;
// Index plus one leaves zero as the empty slot. Put luma in the low
// byte so an entire luma lookup fits in 256 contiguous bytes.
static uint8_t ptab[65536];
static uint8_t pidx[64 * 64];             // unique-colour index of every pixel of the prepared block
static int ptag_uv = -1, ptag_x, ptag_y, ptag_n;
#ifdef TINY_CPP_TUNING
static int top_four_palette_count(const int *counts, unsigned distinct) {
  int top[4]{};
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
  return top[0] + top[1] + top[2] + top[3];
}

// Screen photo blocks on a regular 4x4 sample before building a full histogram.
static bool concentrated_palette_sample(int uv, int x, int y, int n, float coverage) {
  unsigned colors[16], distinct = 0;
  int counts[16]{};
  const int stride = n / 4;
  WK(pal_prep_px, 16);
  for (int r = stride / 2; r < n; r += stride) {
    for (int c = stride / 2; c < n; c += stride) {
      unsigned color = E.src[uv ? 1 : 0][y + r][x + c];
      if (uv) color = (color << 8) | E.src[2][y + r][x + c];
      unsigned i = 0;
      while (i < distinct && colors[i] != color) ++i;
      if (i == distinct) colors[distinct++] = color;
      ++counts[i];
    }
  }
  return top_four_palette_count(counts, distinct) >= coverage * 16;
}
#endif

static int pal_prep(int uv, int x, int y, int n) {
#ifdef TINY_CPP_FEEDBACK
  const int skip_palette = E.edge_share >= 0 ? sample_share(E.palette_skip, x, y, ilog2(n) + 11) : PH(ph_pal);
#else
  const int skip_palette = PH(ph_pal);
#endif
  if (skip_palette) {
#ifdef TINY_CPP_TUNING
#ifdef TINY_STATS
    if (E.settings->ph_pal >= 0) return 0;
#endif
    if (E.lossless || E.aux || !(E.settings->p4 > 0)) return 0;
#else
    return 0;
#endif
  }
  if (ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n) { pnu_cur = pnu; return pnu; }   // same block again (partition check, then leaf): its state is still here
#ifdef TINY_CPP_TUNING
  if (skip_palette && !concentrated_palette_sample(uv, x, y, n, E.settings->p4)) {
    ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n;
    pnu = pnu_cur = 0;
    return 0;
  }
#endif
  WK(pal_prep_px, n * n);
  int nu = 0, ok = 1;
  for (int r = 0; r < n && ok; r++) for (int c = 0; c < n; c++) {
    int a = E.src[uv ? 1 : 0][y + r][x + c], b = uv ? E.src[2][y + r][x + c] : 0, key = b << 8 | a, t = ptab[key] - 1;
    if (t < 0) {
      if (nu == 128) { ok = 0; break; }
      t = nu; ptab[key] = (uint8_t)(nu + 1); pu[nu][0] = a; pu[nu][1] = b; pcnt[nu] = 0; nu++;
    }
    pcnt[t]++; pidx[r * n + c] = (uint8_t)t;
  }
  for (int i = 0; i < nu; i++) ptab[pu[i][1] << 8 | pu[i][0]] = 0;
  pnu = ok ? nu : 0; pnu_cur = pnu;
  ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n;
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
  int16_t limits[8] = {255, 255, 255, 255, 255, 255, 255, 255};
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
  uint8_t cache[16];
  const int cached = pal_cache(mi_lvl, ptag_x, ptag_y, plane, cache);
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

// Builds a palette from the prepared distinct values. k = 0: exact colour set (<= 8 distinct),
// else weighted k-means with k clusters. Returns the number of colours (0 = unusable).
static int pal_build(int uv, int k, uint8_t *cols) {
  int nu = pnu, cen[8][2], m;
  if (nu < 2) return 0;
  WK(pal_build_ops, nu);
  if (k == 0) {
    if (nu > 8) return 0;
    m = nu; for (int i = 0; i < m; i++) { cen[i][0] = pu[i][0]; cen[i][1] = pu[i][1]; }
  } else {
    if (nu <= k) return 0;
    m = k;
    int c0 = 0; for (int i = 1; i < nu; i++) if (pcnt[i] > pcnt[c0]) c0 = i;
    cen[0][0] = pu[c0][0]; cen[0][1] = pu[c0][1];
    // Cache each colour's nearest-centre distance as centres are added.
    WK(pal_build_ops, nu * m * (uv ? 2 : 1));
    int dmin[128];
    for (int p = 0; p < nu; p++) dmin[p] = 1 << 30;
    for (int i = 1; i < m; i++) {
      int best = 0, bd = -1, a = cen[i - 1][0], b = cen[i - 1][1];
      for (int p = 0; p < nu; p++) {
        int da = pu[p][0] - a, db = pu[p][1] - b;
        int dist = da * da + db * db;
        if (dist < dmin[p]) dmin[p] = dist;
        if (dmin[p] > bd) { bd = dmin[p]; best = p; }
      }
      cen[i][0] = pu[best][0]; cen[i][1] = pu[best][1];
    }
    const int iterations = BLOCK_COUNT(pit, ptag_x, ptag_y, ilog2(ptag_n) - 2);
    for (int it = 0; it < iterations; it++) {
      WK(pal_build_ops, nu * m * (uv ? 2 : 1));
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
#ifdef TINY_CPP_FEEDBACK
        if ((same || it + 1 == iterations) && E.budget_floor && ptag_n <= 16 &&
            (E.quality <= 44 || (E.quality >= 54 && E.quality <= 66) || E.quality >= 76))
          prefer_cached_centers(cen, sum, cnt, m, 0, E.quality <= 44 ? 5.0f : 8.0f);
#endif
        if (same) break;                             // centres fixed: every further iteration repeats this one
        continue;
      }
#ifdef __wasm_simd128__
      // all centres at once; the lowest index among equal minima wins, as in the scalar loop
      int ca[8], cb[8];
      for (int q = 0; q < 8; q++) { ca[q] = q < m ? cen[q][0] : 16384; cb[q] = q < m ? cen[q][1] : 16384; }
      v128_t a0 = wasm_v128_load(ca), a1 = wasm_v128_load(ca + 4), b0 = wasm_v128_load(cb), b1 = wasm_v128_load(cb + 4);
      for (int p = 0; p < nu; p++) {
        v128_t u = wasm_i32x4_splat(pu[p][0]), v = wasm_i32x4_splat(pu[p][1]);
        v128_t e0 = wasm_i32x4_sub(u, a0), f0 = wasm_i32x4_sub(v, b0), e1 = wasm_i32x4_sub(u, a1), f1 = wasm_i32x4_sub(v, b1);
        v128_t d0 = wasm_i32x4_add(wasm_i32x4_mul(e0, e0), wasm_i32x4_mul(f0, f0)), d1 = wasm_i32x4_add(wasm_i32x4_mul(e1, e1), wasm_i32x4_mul(f1, f1));
        v128_t mn = wasm_i32x4_min(d0, d1);
        mn = wasm_i32x4_min(mn, wasm_i32x4_shuffle(mn, mn, 2, 3, 0, 1));
        mn = wasm_i32x4_min(mn, wasm_i32x4_shuffle(mn, mn, 1, 0, 3, 2));
        int bi = __builtin_ctz((unsigned)(wasm_i32x4_bitmask(wasm_i32x4_eq(d0, mn)) | wasm_i32x4_bitmask(wasm_i32x4_eq(d1, mn)) << 4));
        sum[bi][0] += pu[p][0] * pcnt[p]; sum[bi][1] += pu[p][1] * pcnt[p]; cnt[bi] += pcnt[p];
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
#ifdef TINY_CPP_FEEDBACK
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
  for (int i = 0; i < m; i++) {
    int v0 = cen[i][0];
    if (m2 && v0 <= cols[m2 - 1]) { v0 = cols[m2 - 1] + 1; if (v0 > 255) continue; }
    cols[m2] = (uint8_t)v0; if (uv) cols[8 + m2] = (uint8_t)cen[i][1];
    m2++;
  }
  return m2 >= 2 ? m2 : 0;
}
// nearest-colour map into E.pm; returns the squared error
static float pal_est;   // rough lower bound of the colour-map bits of the last pal_map_fill
static void pal_map_fill(int uv, int x, int y, int n, const uint8_t *cols, int m) {
  WK(pal_fill_px, n * n);
  int ch = 0;
  uint8_t nb[128];
  const int fast = pnu > 0 && ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n;
#ifdef __wasm_simd128__
  if (fast && !uv) {
    // Sorted luma centers meet at their integer midpoints. A value
    // exactly at a midpoint belongs to the lower palette index.
    int16_t limit[8] = {255, 255, 255, 255, 255, 255, 255, 255};
    for (int q = 1; q < m; ++q) limit[q - 1] = (cols[q - 1] + cols[q]) >> 1;
    const v128_t boundaries = wasm_v128_load(limit);
    for (int u = 0; u < pnu; ++u) {
      const v128_t color = wasm_i16x8_splat(pu[u][0]);
      nb[u] = (uint8_t)__builtin_popcount(wasm_i16x8_bitmask(wasm_i16x8_gt(color, boundaries)));
    }
  } else
#endif
  if (fast) for (int u = 0; u < pnu; u++) {        // nearest colour once per distinct value
    int bi = 0, bd = 1 << 30;
    for (int q = 0; q < m; q++) {
      int d0 = pu[u][0] - cols[q], d1 = uv ? pu[u][1] - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    nb[u] = (uint8_t)bi;
  }
  if (fast) {                                      // every pixel's colour was prepared by pal_prep: table lookups only
    for (int r = 0; r < n; r++) {
      uint8_t *row = &E.pm[uv][y + r][x]; const uint8_t *up = row - FW, *pi = pidx + r * n;
      int bi = nb[pi[0]]; row[0] = (uint8_t)bi;
      if (r) for (int c = 1; c < n; c++) { int v = nb[pi[c]]; row[c] = (uint8_t)v; ch += (v != bi) & (v != up[c]); bi = v; }
      else for (int c = 1; c < n; c++) row[c] = nb[pi[c]];
    }
    pal_est = ch * 1.0f + n * n * 0.03f;
    return;
  }
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    int bi = 0, bd = 1 << 30;
    int a = E.src[uv ? 1 : 0][y + r][x + c], b = uv ? E.src[2][y + r][x + c] : 0;
    for (int q = 0; q < m; q++) {
      int d0 = a - cols[q], d1 = uv ? b - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    E.pm[uv][y + r][x + c] = (uint8_t)bi;
    if ((c && bi != E.pm[uv][y + r][x + c - 1]) && (r && bi != E.pm[uv][y + r - 1][x + c])) ch++;
  }
  pal_est = ch * 1.0f + n * n * 0.03f;
}
static void pal_pred(int plane, int x, int y, int n, const blk_t *b, uint8_t *pred) {
  const uint8_t *col = b->pc + plane * 8;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) pred[r * n + c] = col[E.pm[plane != 0][y + r][x + c]];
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
  return eob;
}

// Rate-distortion optimised quantisation (greedy, after libaom's av1_optimize_txb): walks the levels of the last quantise() in reverse
// scan order and lowers a level by one where dist + lam * rate drops (CDF costs in the real contexts; the neighbours later in the scan
// are final), then moves the end of block back over up to P.rqe non-zero levels where that pays. lam: coefficient-domain squared error
// per 1/256 bit. Updates q_err; q_rate = estimated coefficient rate (eob, levels, signs; contexts of the walk).
static int q_rate;
static int eob_tab[4][2][24];
static uint8_t eob_index[1025];

static void init_eob_index(void) {
  for (int e = 1; e <= 1024; e++) {
    int token = e < 3 ? e : 33 - __builtin_clz(e - 1);
    int bits = eob_bits[token];
    int extra = bits ? ((e - eob_start[token]) >> (bits - 1)) & 1 : 0;
    eob_index[e] = (uint8_t)(2 * token + extra);
  }
}
static void eob_tab_init(void) {
  rdoq_tables_ready = 0;
  for (int t = 0; t < 4; t++) for (int pt = 0; pt < 2; pt++) for (int k = 1; k <= 2 * t + 5; k++) for (int b = 0; b < 2; b++)
    eob_tab[t][pt][2 * k + b] = eob_cost(t + 2, pt, eob_start[k] + (eob_bits[k] ? b << (eob_bits[k] - 1) : 0));
}
static inline int eob_c(int t, int pt, int e) {
  return eob_tab[t][pt][eob_index[e]];
}
#if defined(TINY_CPP_TUNING) && defined(__wasm_simd128__)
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
#endif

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
#if defined(TINY_CPP_TUNING) && defined(__wasm_simd128__)
  // The terminal unit coefficient cannot be decremented. Seed its
  // context and charge the following zeros as a group before resuming
  // the ordinary reverse scan.
  if (lg >= 4 && eob >= 16) {
    const int last = scan[first];
    if (abs(lev[last]) == 1 && !lev[scan[first - 1]]) {
      int keep = first - 1;
      while (keep && !lev[scan[keep - 1]]) --keep;
      const int gap = first - keep;
      if (gap >= 6) {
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
#endif
  for (int c = first; c >= 0; c--) {
    const unsigned info = metadata[c], offset = coeff_level_index(info);
    int pos = coeff_position(info), l = abs(lev[pos]), last = c == eob - 1;
    uint16_t *q = lvq + offset;
    const uint16_t *bc;
    if (last) bc = costs->last[c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3];
    else {
      int mag = (q[1] + q[S_] + q[S_ + 1] + q[2] + q[2 * S_]) >> 12;
      bc = costs->base[c ? ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + coeff_base_offset(info) : 0];
    }
    int extend_tail = c > 0 && tail_nz < tail_limit;
    if (!l) {
      tot += bc[0];
      test_tail = extend_tail;
      continue;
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
      // tot includes every symbol after c and excludes c itself. Until
      // the tail limit is reached this is precisely the rate to remove.
      if (test_tail) {
        int end = c + 1;
        int ctx = c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3;
        int dr = eob_c(t, pt, end) - ec0 - tot + costs->last[ctx][(l > 3 ? 3 : l) - 1] - b1;
        float J = tail_dist + lam * dr;
        if (J < best) { best = J; best_eob = end; bd = tail_dist; br_ = dr; }
      }
      if (extend_tail) { tail_dist += a * a - e1 * e1; tail_nz++; }
    }
    tot += r1;
    test_tail = extend_tail;
  }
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

#if defined(TINY_CPP_TUNING) && defined(__wasm_simd128__)
template <int N>
static inline void idct_two(v4i dc, v4i first, v4i *output) {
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
      const v128_t px = wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(row)));
      const v4i sum = (v4i)px + ((vertical[r] + 8) >> 4);
      const v128_t q = wasm_i16x8_narrow_i32x4(sum, sum);
      wasm_v128_store32_lane(row, wasm_u8x16_narrow_i16x8(q, q), 0);
    }
  }
  WK(itx_px, N * N);
}
#endif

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
#if defined(TINY_CPP_TUNING) && defined(__wasm_simd128__)
  // The fifth scan position is (1,1). Its earlier (0,2) position
  // must be zero for this low-frequency corner to cover the block.
  if (type == TX_DCT && lg >= 3 && eob >= 2 &&
      (eob <= 3 || (eob == 5 && !lev[2]))) {
    if (lg == 3) inv_dct_corner_add<8, 1>(lev, dc_q, ac_q, dst, ds);
    else if (lg == 4) inv_dct_corner_add<16, 2>(lev, dc_q, ac_q, dst, ds);
    else inv_dct_corner_add<32, 2>(lev, dc_q, ac_q, dst, ds);
    return;
  }
#endif
  int32_t dq[32 * 32];
  for (int pos = 0; pos < n * n; pos++) {
    int a = abs(lev[pos]);
    int v = ((a * (pos == 0 ? dc_q : ac_q)) & 0xffffff) >> shift;
    dq[pos] = lev[pos] < 0 ? -v : v;
  }
  inv_txfm_add(dq, type, lg, n, dst, ds);
}

static int sse_block(int p, int x, int y, int n) {
  WK(sad_px, n * n);
  int s = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]; s += d * d; }
  return s;
}
static void put_pred(int p, int x, int y, int n, const uint8_t *pred) {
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
static float proxy_bits(int chroma, int idtx, const int16_t *lev, int cnt, int eob) {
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

#ifdef TINY_CPP_FEEDBACK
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
      const uint8_t *a = E.source_rgba + 4 * (r * FW + c);
      const uint8_t *b = a + 8 * FW;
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
    for (int r = 0; r < 64; ++r) for (int c = 0; c < 64; c += 4) {
      typedef unsigned words __attribute__((vector_size(16)));
      words rgba;
      __builtin_memcpy(&rgba, E.source_rgba + 4 * ((y + r) * FW + x + c), sizeof(rgba));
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

  // Use the same target for transform costs, reconstructed pixels and
  // the all-zero alternative. A null residual requests just the error.
  float error(int p, int x, int y, int n, const uint8_t *pred, float *res, int *peak) const {
    const float slope = weight * (p == 1 ? .42039913f : .23612382f);
    typedef int lanes __attribute__((vector_size(16)));
    v4 energy = {};
    lanes maximum = {};
    for (int r = 0; r < n; ++r) for (int c = 0; c < n; c += 4) {
      v4 target = samples[p][(y & 63) + r][((x & 63) + c) / 4];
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

// Compare packed pixels against the source. The caller accounts for the work.
static int block_sse(int p, int x, int y, int n, const uint8_t *pred) {
#ifdef __wasm_simd128__
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 0; r < n; r++) {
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
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    int d = E.src[p][y + r][x + c] - pred[r * n + c];
    sum += d * d;
  }
  return sum;
#endif
}

static inline void integer_residual(int p, int x, int y, int n, const uint8_t *pred,
                                    float *res, int *energy_out, int *peak_out) {
  int ei = 0, mri = 0;
#ifdef __wasm_simd128__
  v128_t energy = wasm_i32x4_splat(0);
  v128_t peak = wasm_i16x8_splat(0);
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
    peak = wasm_i16x8_max(wasm_i16x8_abs(lower), wasm_i16x8_abs(upper));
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
        peak = wasm_i16x8_max(peak, wasm_i16x8_abs(d));
        wasm_v128_store(row + c, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(d)));
        wasm_v128_store(row + c + 4, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(d)));
      }
    }
  }
  int32_t lanes[4];
  int16_t peaks[8];
  wasm_v128_store(lanes, energy);
  wasm_v128_store(peaks, peak);
  for (int i = 0; i < 4; i++) ei += lanes[i];
  for (int i = 0; i < 8; i++) if (peaks[i] > mri) mri = peaks[i];
#else
  for (int r = 0; r < n; r++) {
    const uint8_t *sp = &E.src[p][y + r][x];
    for (int c = 0; c < n; c++) { int d = sp[c] - pred[r * n + c]; res[r * n + c] = (float)d; ei += d * d; int a = d < 0 ? -d : d; mri = a > mri ? a : mri; }
  }
#endif
  *energy_out = ei;
  *peak_out = mri;
}

// Codes one plane block with the given prediction. Tries DCT (and IDTX when allowed), keeps the best.
// Writes the reconstruction, fills lev/eob/txtype and returns J = SSE + lambda * bits.
#ifdef TINY_CPP_FEEDBACK
static int prediction_sse(int p, int x, int y, int n, const uint8_t *pred);
#endif
static float code_plane(int p, int x, int y, int n, const uint8_t *pred, int16_t *lev, int *eob_out, int *txtype,
                        int ymode, int allow_idtx, int skip_ctx) {
  const int plane_acq = p ? E.uv_acq : E.acq;
  int lg = ilog2(n);
  WK(cp, 1); WK(cp_px, n * n);
#ifdef TINY_CPP_FEEDBACK
  if (n == 4 && E.tiny_transform_setup_cost) WK(cp4, 1);
#endif
  float res[32 * 32];
  int ei = 0, mri = 0;  // Integer residual energy and peak preserve the scalar rounding below.
  float residual_sse;
#ifdef TINY_CPP_FEEDBACK
  if (target.weight > 0) {
    residual_sse = target.error(p, x, y, n, pred, res, &mri);
  } else
#endif
  {
    integer_residual(p, x, y, n, pred, res, &ei, &mri);
    residual_sse = (float)ei;
  }
  float bestJ = 1e30f, best_sse = 0; int best_type = TX_DCT;
  int16_t alternate[32 * 32];
  int types[5], ntypes = 0;
  if (g_ftx >= 0) types[ntypes++] = g_ftx;
  else if (allow_idtx == 2) types[ntypes++] = TX_IDTX;
  else {
    types[ntypes++] = TX_DCT;
    if (p == 0 && lg <= 4 && E.settings->adst >= 2 && !E.lossless) { types[ntypes++] = TX_ADST_DCT; types[ntypes++] = TX_DCT_ADST; types[ntypes++] = TX_ADST_ADST; }
    else if (p == 0 && lg <= 4 && E.settings->adst && !E.lossless && mode_tx[ymode] != TX_DCT) types[ntypes++] = mode_tx[ymode];
    if (allow_idtx == 1 && lg <= E.settings->ilg) types[ntypes++] = TX_IDTX;
  }
  int mask = 0;
  for (int i = 0; i < ntypes; i++) mask |= types[i] == TX_IDTX ? 2 : 1;
  {
    float e = 0, mr = (float)mri;
    if (ei <= (1 << 24)) e = residual_sse;               // every partial float sum of these integers is exact: same value as the sequential float loop
    else for (int i = 0; i < n * n; i++) e += res[i] * res[i];
    float qm = (E.dcq < plane_acq ? E.dcq : plane_acq) * (lg == 5 ? 2.0f : 1.0f) * (1.0f - E.settings->qr);
    float gd = gain_dct[lg - 2], gi = gain_id[lg - 2];
    if ((!(mask & 1) || e * gd * gd < qm * qm * 0.98f) && (!(mask & 2) || mr * gi < qm * 0.98f)) {   // every coefficient quantises to zero
      float sse = ei > (1 << 24) ? (float)(int)(e + 0.5f) : e;
      memset(lev, 0, n * n * 2);
      WK(txb_cost, 1);
      const int rate = sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 1);
      if (!g_norec && !g_nowr) put_pred(p, x, y, n, pred);
      *eob_out = 0; *txtype = TX_DCT;
      return sse + E.lambda * rate * (1.0f / 256);
    }
  }
  int rqon = E.settings->rq > 0 && !E.lossless;              // rate-distortion optimised quantisation of every transform type tried
  for (int ti = 0; ti < ntypes; ti++) {
    // The first transform always wins initially. Only later trials need scratch space.
    int16_t *tmp = ti == 0 ? lev : alternate;
    int type = types[ti];
    int eob = quantise(res, lg, type, tmp, E.dcq, plane_acq);
    float gg = type == TX_IDTX ? gain_id[lg - 2] : gain_dct[lg - 2];
    int rq = eob && rqon;
    float coefficient_rate_weight = E.settings->rq;
#ifdef TINY_CPP_FEEDBACK
    if (p > 0 && E.budget_floor) coefficient_rate_weight *= 1.0f + E.chroma_rate_increase;
#endif
    if (rq) eob = rdoq(tmp, lg, p > 0, eob, E.lambda * coefficient_rate_weight * gg * gg * (1.0f / 256),
                       BLOCK_COUNT(rqe, x, y, lg - 2));
    float sse = q_err / (gg * gg);
    if (lg == 5) {                                   // 32x32 dequantisation scaling differs: measure the real reconstruction
      sse = residual_sse;
      if (eob) {
        uint8_t cur[32 * 32];
        memcpy(cur, pred, n * n);
        dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, cur, n);
#ifdef TINY_CPP_FEEDBACK
        if (target.weight > 0) sse = target.error(p, x, y, n, cur, nullptr, nullptr);
        else
#endif
          sse = (float)block_sse(p, x, y, n, cur);
      }
    }
#ifdef TINY_CPP_FEEDBACK
    if (p > 0 && E.budget_floor && E.transform_setup_cost && !E.block_work_limited && n <= 16 && type == TX_DCT && eob == 1) {
      // The chroma block has one uniform residual. Compare its rounded,
      // clipped reconstruction rather than the transform's squared error.
      uint8_t candidate[16 * 16];
      memcpy(candidate, pred, n * n);
      dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, candidate, n);
      if (target.weight > 0) {
        WK(sad_px, n * n);
        sse = target.error(p, x, y, n, candidate, nullptr, nullptr);
      } else sse = float(prediction_sse(p, x, y, n, candidate));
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
    if (J < bestJ) {
      bestJ = J; best_type = type; *eob_out = eob;
      if (ti) memcpy(lev, tmp, n * n * sizeof(*lev));
      best_sse = sse;
    }
  }
  if (ntypes > 1 && E.settings->px && *eob_out && !rqon) {            // exact rate for the chosen type
    sink_t k = {0, 0};
    code_txb(&k, p, lg, lev, *eob_out, best_type, ymode, skip_ctx, 0);
    bestJ = best_sse + E.lambda * k.cost * (1.0f / 256);
  }
  if (rqon && *eob_out && (residual_sse < bestJ || E.lambda < 0)) {
    // Prediction SSE bounds the cost of an all-zero residual when lambda
    // is nonnegative. Check the full cost before any eligibility scan.
    const float skip_cost = residual_sse +
        E.lambda * sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 1) * (1.0f / 256);
    if (skip_cost < bestJ) {
      int max_nonzero = BLOCK_COUNT(rqz, x, y, lg - 2);
#ifdef TINY_CPP_FEEDBACK
      // At low effort the shortlist leaves fewer alternatives. Keep the
      // exact skip comparison even when the chosen residual has more levels.
      if (E.lossy_cutback > 0 && dith(E.lossy_cutback, x, y, lg - 2))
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
  *txtype = best_type;
  if (g_norec || g_nowr) return bestJ;
  put_pred(p, x, y, n, pred);
  if (*eob_out) dequant_recon(lev, *eob_out, lg, best_type, E.dcq, plane_acq, &E.rec[p][y][x], FW);
  return bestJ;
}


// 64x64 luma block: DCT64, only the 32x32 low-frequency corner is coded. Returns J (real reconstruction SSE + rate); rec in E.rec.

static int round_signed6(int v) { return v >= 0 ? (v + 32) >> 6 : -((-v + 32) >> 6); }

// CfL: chroma prediction from the reconstructed luma of this block (4:4:4).
static void cfl_ac(int x, int y, int n, int16_t *ac) {
  int sum = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) sum += E.rec[0][y + r][x + c] << 3;
  int avg = (sum + (n * n >> 1)) >> (2 * ilog2(n));
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) ac[r * n + c] = (int16_t)((E.rec[0][y + r][x + c] << 3) - avg);
}
// Compare a candidate prediction against the source without changing reconstruction.
static int prediction_sse(int p, int x, int y, int n, const uint8_t *pred) {
  WK(sad_px, n * n);
  return block_sse(p, x, y, n, pred);
}

static void cfl_pred(const uint8_t *dc, const int16_t *ac, int n, int alpha, uint8_t *dst) {
  WK(cfl_px, n * n);
#ifdef __wasm_simd128__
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
#else
  for (int i = 0; i < n * n; i++) dst[i] = (uint8_t)clampi(dc[i] + round_signed6(alpha * ac[i]), 0, 255);
#endif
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
                        long *cross, long *variance, long *error) {
#ifdef __wasm_simd128__
  v128_t xy = wasm_i32x4_splat(0), xx = xy, ee = xy;
  for (int r = 0; r < n; ++r) {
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
  for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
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
static int cfl_predict_sse(int p, int x, int y, int n, const uint8_t *dc,
                           const int16_t *ac, int alpha, uint8_t *dst) {
  WK(cfl_px, n * n); WK(sad_px, n * n);
#ifdef __wasm_simd128__
  const v128_t scale = wasm_i16x8_splat(alpha);
  const v128_t bias = wasm_i16x8_splat(32);
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 0; r < n; ++r) {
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
  for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
    const int i = r * n + c;
    const int pred = clampi(dc[i] + round_signed6(alpha * ac[i]), 0, 255);
    dst[i] = (uint8_t)pred;
    const int delta = E.src[p][y + r][x + c] - pred;
    sum += delta * delta;
  }
  return sum;
#endif
}

typedef struct { float J; int bits; } cost_t;

// tx_depth of an intra block > 4x4 (TX_MODE_SELECT only). txw: luma transform width per 4x4 cell of the coded neighbours
// (libaom get_tx_size_context: neighbour transform at least as wide / high as this block's largest transform).
static void tx_depth_sym(sink_t *k, uint8_t (*txw)[MI], int x, int y, int n, int depth) {
  if (!g_txsel || n == 4) return;
  int cat = ilog2(n) - 3;
  int ctx = (y > 0 && txw[(y >> 2) - 1][x >> 2] >= n) + (x > 0 && txw[y >> 2][(x >> 2) - 1] >= n);
  S(k, E.mc.tx_size[cat][ctx], depth, cat ? 3 : 2);
}
#ifdef __wasm_simd128__
static inline v128_t sad_pairs(v128_t a, v128_t b) {
  v128_t diff = wasm_i8x16_sub(wasm_u8x16_max(a, b), wasm_u8x16_min(a, b));
  return wasm_u32x4_extadd_pairwise_u16x8(wasm_u16x8_extadd_pairwise_u8x16(diff));
}
#endif

static int sad_pred(int x, int y, int n, const uint8_t *pred) {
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

// SAD of the four 4x4 predictions of an 8x8 block from edge samples gathered once (open loop).
static int sad4x4s(const edges_t *e4, int x, int y, int m, int a) {
  int s = 0;
  for (int i = 0; i < 4; i++) {
    uint8_t p4[16]; int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
    predict_e(&e4[i], 4, m, a, p4);
    s += sad_pred(sx, sy, 4, p4);
  }
  return s;
}
static const uint8_t txb_skip_ctx4[5][5] = {{1, 2, 2, 2, 3}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {3, 5, 5, 5, 6}};

// filter_intra_mode_info (after palette_mode_info): blocks up to 32x32 with DC_PRED and no luma palette, when enabled
static void fi_syntax(sink_t *k, int n, const blk_t *t) {
  if (!g_fion || t->ymode != DC_PRED || t->pn[0] || n > 32) return;
  S(k, E.fi_cdf[n == 4 ? 0 : n == 8 ? 1 : n == 16 ? 2 : 3], t->fi ? 1 : 0, 2);
  if (t->fi) S(k, E.fim_cdf, t->fi - 1, 5);
}
// Mode-info bits for a leaf (decision pass, uses the CDF state at superblock start and neighbour modes).
static int mode_bits_cached(int x, int y, int n, const blk_t *t, int luma_map_cost) {
  sink_t k = {0, 0};
  int x4 = x >> 2, y4 = y >> 2, ymode = t->ymode;
  int am = y > 0 ? E.mi_ymode[y4 - 1][x4] : DC_PRED, lm = x > 0 ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
  int sc = (y > 0 ? E.mi_skip[y4 - 1][x4] : 0) + (x > 0 ? E.mi_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], t->skip, 2);
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], ymode, 13);
  if (n >= 8 && is_directional(ymode)) S(&k, E.mc.angle_delta[ymode - 1], t->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;
  if (!E.mono) S(&k, E.mc.uv[cfl_ok][ymode], t->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && t->uvmode == UV_CFL) {
    int js = t->cfl_js, su = (js + 1) / 3, sv = (js + 1) % 3;
    S(&k, E.mc.cfl_sign, js, 8);
    if (su) S(&k, E.mc.cfl_alpha[js + 1 - 3], t->cfl_idx >> 4, 16);
    if (sv) S(&k, E.mc.cfl_alpha[sv * 3 + su - 3], t->cfl_idx & 15, 16);
  }
  if (!E.mono && n >= 8 && is_directional(t->uvmode)) S(&k, E.mc.angle_delta[t->uvmode - 1], t->uad + 3, 7);
  pal_info(&k, mi_lvl, x, y, n, t);
  fi_syntax(&k, n, t);
  if (luma_map_cost < 0) pal_map(&k, 0, x, y, n, t->pn[0]);
  else k.cost += luma_map_cost;
  pal_map(&k, 1, x, y, n, t->pn[1]);
  tx_depth_sym(&k, E.mi_tx, x, y, n, t->txsp);
  return k.cost;
}

static int mode_bits(int x, int y, int n, const blk_t *t) {
  return mode_bits_cached(x, y, n, t, -1);
}

static void set_mi(int x, int y, int n, int skip, int ymode, int txw) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) { E.mi_skip[(y >> 2) + r][(x >> 2) + c] = skip; E.mi_ymode[(y >> 2) + r][(x >> 2) + c] = ymode; E.mi_tx[(y >> 2) + r][(x >> 2) + c] = txw; }
}


static void dc64(int x, int y) {
  for (int p = 1; p < 3; p++) for (int sy = 0; sy < 2; sy++) for (int sx = 0; sx < 2; sx++) {
    uint8_t pp[32 * 32]; predict(p, x + sx * 32, y + sy * 32, 32, DC_PRED, 0, pp);
    put_pred(p, x + sx * 32, y + sy * 32, 32, pp);
  }
}

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix);

static bool candidate_affordable(double work) {
  return !E.budget_floor || measured_work(tuning::tile_work_mix) + work <=
      (E.reserve_candidates ? E.candidate_work_deadline : E.block_work_deadline);
}
#endif

#if defined(__wasm_simd128__) && defined(TINY_CPP_FEEDBACK)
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
static void chroma_dc(int p, int x, int y, int n, uint8_t *dst) {
  int sum = 0;
  if (x) for (int r = y; r < y + n; ++r) sum += E.rec[p][r][x - 1];
  if (y) for (int c = x; c < x + n; ++c) sum += E.rec[p][y - 1][c];
  const int shift = ilog2(n) + (x && y);
  const int value = x || y ? (sum + (1 << (shift - 1))) >> shift : 128;
  WK(pred, 1); WK(pred_px, n * n);
  memset(dst, value, n * n);
}

// Chroma in a skipped 64x64 block uses four 32x32 transforms. An
// internal edge is just a copy of the previous DC value. Keep the four
// values until palette selection instead of materializing two planes.
static int chroma_dc32(int p, int x, int y, int sub, uint8_t dc[4]) {
  int sum = 0;
  if (sub & 1) sum += 32 * dc[sub - 1];
  else if (x) for (int r = y; r < y + 32; ++r) sum += E.rec[p][r][x - 1];
  if (sub & 2) sum += 32 * dc[sub - 2];
  else if (y) for (int c = x; c < x + 32; ++c) sum += E.rec[p][y - 1][c];
  const int value = x && y ? (sum + 32) >> 6 : x || y ? (sum + 16) >> 5 : 128;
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

// Encodes the leaf block at (x,y) with size n = 4 << lvl. Returns J.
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
  if (above) dir_edge(edges, 0, left, angle - 90, n);
  if (left) dir_edge(edges, 1, above, angle - 180, n);
}

static float eval_leaf(int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2;
  WK(leaf, 1); WK(leaf_px, n * n);
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  uint8_t pred[64 * 64];
  float bestJ = 1e30f;
  int16_t *qy = qcoef(0, x, y);
  // Fund the larger prediction trials by dropping identity transforms.
#ifdef TINY_CPP_FEEDBACK
  const int try_identity = !sample_share(E.partition.skip_identity, x, y, lvl);
#else
  const int try_identity = 1;
#endif
  // ---- luma: shortlist modes by SAD, evaluate the best few with the full RD loop
  struct { int sad, mode, ad; } cand[13]; int nc = 0;
  int dir_ok[13]; for (int m = 0; m < 13; m++) dir_ok[m] = 1;
  const int dr = BLOCK_COUNT(dr, x, y, lvl);
  if (dr && n >= 8) {                               // keep only the directional modes closest to the dominant edge
    float gxx = 0, gyy = 0, gxy = 0;
#if defined(__wasm_simd128__) && defined(TINY_CPP_FEEDBACK)
    const auto energy = gradient_sums<true>(x, y, n);
    if (energy.exact()) {
      gxx = energy.xx; gyy = energy.yy; gxy = energy.xy;
    } else
#endif
    {
      // Preserve the original accumulation order if a prefix can round.
      for (int r = 0; r < n - 1; r++) for (int c = 0; c < n - 1; c++) {
        float dx = (float)(E.src[0][y + r][x + c + 1] - E.src[0][y + r][x + c]);
        float dy = (float)(E.src[0][y + r + 1][x + c] - E.src[0][y + r][x + c]);
        gxx += dx * dx; gyy += dy * dy; gxy += dx * dy;
      }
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
  const bool flat = constant_edges(&edy, n);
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
  } else {
    for (int m = 0; m < 13; m++) {
      if (!dir_ok[m]) continue;
#if defined(__wasm_simd128__) && defined(TINY_CPP_FEEDBACK)
      if (m == SMOOTH_PRED && n >= 8) {
        int scores[4] = {};
        score_smooth_paeth(&edy, x, y, n, cpred + m, scores);
        for (int i = 0; i < 4; ++i) {
          cand[nc].sad = scores[i]; cand[nc].mode = m + i; cand[nc].ad = 0; ++nc;
        }
        break;
      }
#endif
      predict_e(&edy, n, m, 0, cpred[m]);
      cand[nc].sad = sad_pred(x, y, n, cpred[m]); cand[nc].mode = m; cand[nc].ad = 0; nc++;
    }
  }
  int K = E.settings->k;
#ifdef TINY_CPP_FEEDBACK
  const bool cheap_partition = E.child_transform_search == ChildTransformSearch::CheapPartition;
  if (cheap_partition) K = 1;
#endif
#ifdef TINY_CPP_TUNING
  if (E.settings->linear_work != 0 || E.settings->k_fraction != 0) {
    const tuning::BlockKey block = {(uint32_t)x, (uint32_t)y, (uint32_t)lvl};
    const double trials = K + (double)E.settings->k_fraction +
                          E.settings->linear_work / tuning::luma_trial_cost;
    K = tuning::round_trials(trials, block);
  }
#endif
  blk_t bestb = *b; float bestY = 1e30f; uint8_t rec_y[64 * 64]; int16_t q_y[32 * 32]; int eob_y = 0, ytx = 0;
#ifdef TINY_CPP_FEEDBACK
  const bool allow_extra = n < 64 && !E.block_work_limited && E.luma_quota.available();
  for (int pick = 0; (pick < K + 3 || allow_extra) && pick < nc; pick++) {
    bool extra = false;
    if (pick >= 2 && E.reserve_candidates && E.budget_floor) {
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
      if (n >= E.settings->xn) {
        const int mask = local_trial(PH(ph_xm), x, y, lvl, 17) ? E.settings->pxs : E.settings->xm;
        for (int i = pick; i < nc; i++) if (mask >> cand[i].mode & 1) { bi = i; break; }
      }
#ifdef TINY_CPP_FEEDBACK
      // Keep the normal shortlist and forced trials. Spend on one mode
      // that would otherwise go untested, using the best ranked SAD as reference.
      if (bi < 0 && allow_extra && K > 0) {
        int next = pick;
        for (int i = pick + 1; i < nc; ++i) if (cand[i].sad < cand[next].sad) next = i;
        extra = E.luma_quota.offer(n * n, cand[0].sad, cand[next].sad, E.dcq);
        if (extra) bi = next;
      }
#endif
      if (bi < 0) break;
    }
    if (bi != pick) { typeof(cand[0]) t = cand[bi]; cand[bi] = cand[pick]; cand[pick] = t; }
    int m = cand[pick].mode, ad = 0;
    if (n >= 8 && is_directional(m)
#ifdef TINY_CPP_FEEDBACK
        && E.settings != E.cheap_budget_floor
#endif
    ) {
      if (flat) {
        for (int a = -3; a <= 3; ++a)
          if (a) count_constant_prediction(&edy, n, m, a);
        WK(sad_px, 6 * n * n);
      } else {
        int bs = cand[pick].sad;
        for (int a = -3; a <= 3; a++) if (a) { predict_e(&edy, n, m, a, apred); int s = sad_pred(x, y, n, apred); if (s < bs) { bs = s; ad = a; memcpy(pred, apred, (size_t)n * n); } }
      }
    }
    if (!flat && !ad) memcpy(pred, cpred[m], (size_t)n * n);
    float J;
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    if (n == 64) {                                  // 64x64 blocks are prediction only
      J = (float)prediction_sse(0, x, y, n, pred);
    } else {
      g_norec = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, m, E.settings->ts ? 0 : try_identity, 0); g_norec = 0;
    }
    blk_t tm = {0}; tm.ymode = (uint8_t)m; tm.ad = (int8_t)ad; tm.uvmode = DC_PRED; tm.skip = n == 64;
    int mb = mode_bits(x, y, n, &tm);
    J += E.lambda * mb * (1.0f / 256);
    if (J < bestY) {
      bestY = J; bestb.ymode = m; bestb.ad = ad; eob_y = eob; ytx = tx; memcpy(bpred, pred, (size_t)n * n);
      if (n < 64) memcpy(q_y, lev, n * n * 2);
    }
#ifdef TINY_CPP_FEEDBACK
    if (extra) break;
#endif
  }
  if (try_identity && E.settings->ts && n < 64 && ilog2(n) <= E.settings->ilg && bestY < 1e29f) {      // second stage: identity transform for the winning mode
    memcpy(pred, bpred, (size_t)n * n);
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    g_norec = 1; float J = code_plane(0, x, y, n, pred, lev, &eob, &tx, bestb.ymode, 2, 0); g_norec = 0;
    blk_t tm = {0}; tm.ymode = bestb.ymode; tm.ad = bestb.ad; tm.uvmode = DC_PRED;
    J += E.lambda * mode_bits(x, y, n, &tm) * (1.0f / 256);
    if (J < bestY) {
      bestY = J; eob_y = eob; ytx = tx;
      memcpy(q_y, lev, n * n * 2);
    }
  }
  // ---- 8x8 luma as four 4x4 transform blocks (tx_depth 1): each predicted from the reconstruction of the previous ones
  int best_txsp = 0, eob4_b[4] = {0}, tt4_b[4] = {0};
#ifdef TINY_CPP_FEEDBACK
  // A long unsplit coefficient scan can justify trying the same luma mode
  // with smaller transforms even when feedback cut the ordinary split search.
  const bool split_probe = !E.block_work_limited && g_txsel && n == 8 && E.split_probe_share > 0 &&
      E.speed_choices && E.child_transform_search == ChildTransformSearch::Normal &&
      !transform_split_enabled(E.settings->txs, local_trial(g_photo, x, y, lvl, 23)) &&
      eob_y >= 12 && dith(E.split_probe_share, x, y, lvl) &&
      // Four small transforms and their coefficient decisions must fit.
      candidate_affordable(1500);
#endif
  if (g_txsel && n == 8 && bestY < 1e29f
#ifdef TINY_CPP_TUNING
#ifdef TINY_CPP_FEEDBACK
      && !cheap_partition
#endif
      && (!E.speed_choices || transform_split_enabled(E.settings->txs, local_trial(g_photo, x, y, lvl, 23))
#ifdef TINY_CPP_FEEDBACK
          || split_probe || E.child_transform_search != ChildTransformSearch::Normal
#endif
      )
#endif
  ) {
    g_eox = x; g_eoy = y;
    int ext_a = y > 0 && !E.mi_skip[(y >> 2) - 1][x >> 2], ext_l = x > 0 && !E.mi_skip[y >> 2][(x >> 2) - 1];   // neighbour coefficient context (approximation)
    // candidates: the winning 8x8 mode, then the best g_txk - 1 others of an open-loop ranking (the 4x4 predictions use the
    // source as the not yet reconstructed neighbours), directional ones with their best angle delta
    int sm[16], sa[16], ns = 1;
    sm[0] = bestb.ymode; sa[0] = bestb.ad;
    const int txk =
#ifdef TINY_CPP_FEEDBACK
        (split_probe || E.child_transform_search == ChildTransformSearch::BestMode) ? 1 :
#endif
        BLOCK_COUNT(txk, x, y, lvl);
    if (txk > 1
#ifdef TINY_CPP_FEEDBACK
        && (!E.reserve_candidates || candidate_affordable(2200))
#endif
    ) {
      for (int r = 0; r < 8; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], 8);
      edges_t e4[4];
      for (int i = 0; i < 4; i++) get_edges(0, x + (i & 1) * 4, y + (i >> 1) * 4, 4, &e4[i]);
      int os[13], om[13];
      for (int m = 0; m < 13; m++) { os[m] = sad4x4s(e4, x, y, m, 0); om[m] = m; }
      for (int k2 = 0; k2 < 13 && ns < txk; k2++) {
        int bi = k2; for (int i = k2 + 1; i < 13; i++) if (os[i] < os[bi]) bi = i;
        int t = os[bi]; os[bi] = os[k2]; os[k2] = t; t = om[bi]; om[bi] = om[k2]; om[k2] = t;
        int m = om[k2], ad = 0;
        if (E.settings->txa && is_directional(m)) { int bs = os[k2]; for (int a = -3; a <= 3; a++) if (a) { int s = sad4x4s(e4, x, y, m, a); if (s < bs) { bs = s; ad = a; } } }
        if (m == sm[0] && ad == sa[0]) continue;
        sm[ns] = m; sa[ns++] = ad;
      }
    }
    for (int ci = 0; ci < ns; ci++) {
#ifdef TINY_CPP_FEEDBACK
      if (ci && E.reserve_candidates && !candidate_affordable(2200)) break;
#endif
      int m = sm[ci], ad = sa[ci];
      blk_t tm = {0}; tm.ymode = (uint8_t)m; tm.ad = (int8_t)ad; tm.uvmode = DC_PRED; tm.txsp = 1;
      const float mode_cost = E.lambda * mode_bits(x, y, n, &tm) * (1.0f / 256);
      float J = 0; int16_t lv4[64]; int e4[4], t4[4], cul[4];
      int i = 0;
      for (; i < 4; i++) {
        // The remaining transforms cannot reduce a candidate's cost.
        if (E.lambda >= 0 && J + mode_cost >= bestY) break;
        int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
        uint8_t p4[16]; predict(0, sx, sy, 4, m, ad, p4);
        int top = i & 2 ? cul[i - 2] : ext_a, left = i & 1 ? cul[i - 1] : ext_l;
        J += code_plane(0, sx, sy, 4, p4, lv4 + 16 * i, &e4[i], &t4[i], m, try_identity, txb_skip_ctx4[top][left]);   // writes E.rec (needed by the next 4x4)
        int s = 0; for (int j = 0; j < 16; j++) s += abs(lv4[16 * i + j]);
        cul[i] = s > 4 ? 4 : s;
      }
      if (i != 4) continue;
      J += mode_cost;
      if (J < bestY) {
        bestY = J; bestb.ymode = m; bestb.ad = ad; best_txsp = 1;
        eob_y = e4[0] | e4[1] | e4[2] | e4[3]; ytx = TX_DCT;
        for (int i = 0; i < 4; i++) { eob4_b[i] = e4[i]; tt4_b[i] = t4[i]; }
        memcpy(q_y, lv4, sizeof lv4);
        for (int r = 0; r < n; r++) memcpy(&rec_y[r * n], &E.rec[0][y + r][x], n);
      }
    }
    g_eox = -1;
  }
  // ---- luma palette candidates (DC_PRED only)
  static uint8_t best_pm[2][64 * 64];
  int best_pn0 = 0; uint8_t best_pc[24] = {0};
  if (n >= 8 && bestY > E.lambda * E.settings->pmin && pal_prep(0, x, y, n) && pnu <= E.settings->pnmax) {
    static const int ksA[] = {0, 2, 3, 4, 6, 8}, ksB[] = {0, 3, 5, 8},
                     ksC[] = {0, 4, 8}, ksD[] = {0, 5};
    int palette_cap = E.settings->pa, kvm = E.settings->kv;
#ifdef TINY_CPP_FEEDBACK
    if (E.settings == E.cheap_budget_floor && dith(E.palette_search_share, x, y, lvl)) {
      kvm = E.budget_floor->kv;
      if (pnu > 16 && top_four_palette_count(pcnt, pnu) * 5 >= 2 * n * n)
        palette_cap = E.budget_floor->pa;
    }
#endif
    if (!kvm) {
      int level = dith(E.settings->pld, x, y, lvl);
      if (level < 1 && sample_share(palette_density(), x, y, lvl + 31)) level = 1;
      kvm = level >= 2 ? 3 : level == 1 ? 2 : 0;
    }
    const int *ks = kvm == 1 ? ksA : kvm == 2 ? ksC : kvm == 3 ? ksD : ksB;
    int seen = 0;
    int nks = kvm == 1 ? 6 : kvm == 2 ? 3 : kvm == 3 ? 2 : 4, only = -1;
    int sw_m = 0; float sw_est = 0; uint8_t sw_cols[8]; static uint8_t sw_map[32 * 32];   // the screen winner, reused below
    if (n < 64 && dith(E.settings->pscr, x, y, lvl)) {   // screen (on a g_pscr fraction of blocks): prediction SSE + estimated map / colour bits, only the winner is coded
      float bs = 1e30f; int sn = 0;
      for (int ki = 0; ki < nks; ki++) {
        if (ks[ki] && pnu_cur > palette_cap) break;
        uint8_t cols[24] = {0}; int m = pal_build(0, ks[ki], cols);
        if (!m || (sn >> m & 1)) continue;
        sn |= 1 << m;
        pal_map_fill(0, x, y, n, cols, m);
        blk_t t = {0}; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8); pal_pred(0, x, y, n, &t, pred);
        float sc = (float)prediction_sse(0, x, y, n, pred) + E.lambda * (3 * pal_est + 8 * m);
        if (sc < bs) { bs = sc; only = ki; sw_m = m; sw_est = pal_est; memcpy(sw_cols, cols, 8); for (int r = 0; r < n; r++) memcpy(&sw_map[r * n], &E.pm[0][y + r][x], n); }
      }
    }
    for (int ki = 0; ki < nks; ki++) {
      if (ks[ki] && pnu_cur > palette_cap) break;
      if (only >= 0 && ki != only) continue;
      uint8_t cols[24] = {0}; int m;
      if (only >= 0) { m = sw_m; memcpy(cols, sw_cols, 8); pal_est = sw_est; for (int r = 0; r < n; r++) memcpy(&E.pm[0][y + r][x], &sw_map[r * n], n); }
      else {
        m = pal_build(0, ks[ki], cols);
        if (!m || (seen >> m & 1)) continue;
        seen |= 1 << m;
        pal_map_fill(0, x, y, n, cols, m);
      }
      if (E.settings->pg && E.lambda * pal_est > bestY) continue;
      blk_t t = {0}; t.ymode = DC_PRED; t.uvmode = DC_PRED; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8);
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
        bestY = J; bestb.ymode = DC_PRED; bestb.ad = 0; eob_y = eob; ytx = tx; best_pn0 = m; memcpy(best_pc, cols, 8); best_txsp = 0;
        memcpy(bpred, pred, n * n);
        for (int r = 0; r < n; r++) memcpy(&best_pm[0][r * n], &E.pm[0][y + r][x], n);
        if (n < 64) memcpy(q_y, lev, n * n * 2);
      }
    }
    if (best_pn0) for (int r = 0; r < n; r++) memcpy(&E.pm[0][y + r][x], &best_pm[0][r * n], n);
  }
  // An unsplit candidate does not feed another prediction until it wins.
  if (n == 64) put_pred(0, x, y, n, bpred);
  else {
    if (!best_txsp) recon_to(0, rec_y, lg, bpred, q_y, eob_y, ytx);
    put_pred(0, x, y, n, rec_y);
  }
  if (n < 64) memcpy(qy, q_y, n * n * 2);
  b->pn[0] = (uint8_t)best_pn0; b->pn[1] = 0; memcpy(b->pc, best_pc, 8);
  b->ymode = bestb.ymode; b->ad = bestb.ad; b->eob[0] = (int16_t)eob_y; b->txtype = (uint8_t)ytx;
  b->txsp = (uint8_t)best_txsp; for (int i = 0; i < 4; i++) { b->eob4[i] = (int16_t)eob4_b[i]; b->tt4[i] = (uint8_t)tt4_b[i]; }
  // ---- chroma: DC or CfL
  float Jc = 0; int uvmode = DC_PRED, cfl_js = 0, cfl_idx = 0;
  float c_dir = 1e30f; int dir_m = 0, dir_a = 0;
  if (E.mono) {   // alpha: no chroma planes (held at 128 in E.src and E.rec): nothing to search, nothing coded
    b->eob[1] = b->eob[2] = 0;
  } else {
    int16_t lev_dc[2][32 * 32]; int eob_dc[2]; int tx_dc[2];
    uint8_t rec_dc[2][4];
    float J_dc = 0;
    // The fast search can defer DC until the fitted CfL slope is known.
    int dc_defer = E.settings->ucs > 0 && n <= 32 && !E.grey;
    bool bypass_dc = false;
#ifdef TINY_CPP_FEEDBACK
    bool try_dc = false;
#endif
    uint8_t pred_dc[2][32 * 32];
    if (n == 64) {
      for (int p = 1; p < 3; p++) {
        for (int sub = 0; sub < 4; sub++) {
          int sx = (sub & 1) * 32, sy = (sub >> 1) * 32;
          J_dc += (float)chroma_dc32(p, x + sx, y + sy, sub, rec_dc[p - 1]);
        }
      }
    } else {
      for (int p = 1; p < 3; p++) {
        uint8_t *dc = pred_dc[p - 1];
        chroma_dc(p, x, y, n, dc);
        if (dc_defer) { eob_dc[p - 1] = 1; continue; }
        g_nowr = 1; J_dc += code_plane(p, x, y, n, dc, lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7); g_nowr = 0;
      }
    }
    float J_cfl = 1e30f;
    int16_t lev_cfl[2][32 * 32]; int eob_cfl[2]; int tx_cfl[2]; int alpha_sel[2] = {0, 0};
    uint8_t predictors[3][32 * 32];
    uint8_t *ppx[2], *scratch = predictors[2];
    long dc_error = -1, cfl_error = 0;
    // Normalize the high-energy adjustments by at least 16x16 samples.
    // A short, sharp transition in a small block gives weak evidence of
    // sustained error. 4096 per sample is a quarter-scale RMS difference.
    const int support = n < 16 ? 256 : n * n;
    int skip_cfl = n <= 32 && E.settings->cs && eob_dc[0] == 0 && eob_dc[1] == 0;
#ifdef TINY_CPP_TUNING
    // At coarse quantization DC can round both chroma residuals to zero
    // even when reconstructed luma predicts their gradients well.
    if (skip_cfl && E.speed_choices && E.cfl_dc_trial_share > 0)
      skip_cfl = !dith(E.cfl_dc_trial_share, x, y, lvl);
#endif
    if (n <= 32 && !E.grey && !skip_cfl) {
      int16_t ac[32 * 32]; cfl_ac(x, y, n, ac);
      J_cfl = 0;
      long s_dc = 0, s_cfl = 0, sxx = 0;
      int radius = dith(E.settings->cfr, x, y, lvl);
#ifdef TINY_CPP_FEEDBACK
      if (radius && E.budget_floor) {
        // Each extra slope visits both chroma planes twice, to predict and
        // score each sample. Always test the fitted slope itself.
        const double extra_work = tuning::operation_work(
            8.0 * n * n * radius, 0, tuning::tile_work_mix);
        if (!candidate_affordable(extra_work))
          radius = 0;
      }
#endif
      for (int p = 1; p < 3; p++) {
        const uint8_t *dc = pred_dc[p - 1];
        int bestA = 0, bestS = 1 << 30;
        long sxy, s0;
        cfl_moments(p, x, y, n, dc, ac, &sxy, &sxx, &s0);
        const int est = cfl_slope(sxy, sxx);
        // At large offsets, clipping can make a steeper slope look
        // cheaper in pixel SSE while adding high-frequency residuals.
        // Keep the linear fit and progressively spend fewer trials on
        // its neighbours. The configured search radius is still the cap.
        int span = radius;
        if (span && s0 > 4096 * support) {
          const float energy = s0 / (float)support;
          span = energy >= 8192 ? 0 : dith(span * (8192 - energy) / 4096, x, y, lvl + p);
        }
        const int first = clampi(est - span, -16, 16);
        const int last = clampi(est + span, -16, 16);
        uint8_t *best = predictors[p - 1];
        for (int a = first; a <= last; ++a) {
          // Slope zero is the existing DC predictor. Keep its original
          // position in the search so ties favor the same slope.
          if (!a) {
            WK(cfl_px, n * n); WK(sad_px, n * n);
            if (s0 < bestS) { bestS = (int)s0; bestA = 0; }
            continue;
          }
          const int s = cfl_predict_sse(p, x, y, n, dc, ac, a, scratch);
          if (s < bestS) {
            bestS = s;
            bestA = a;
            uint8_t *previous = best;
            best = scratch;
            scratch = previous;
          }
        }
        alpha_sel[p - 1] = bestA;
        s_dc += s0;
        s_cfl += bestS;
        ppx[p - 1] = bestA ? best : pred_dc[p - 1];
      }
      dc_error = s_dc;
      cfl_error = s_cfl;
      bypass_dc = dc_defer && (int64_t)s_cfl * 100 <= (int64_t)s_dc * E.settings->ucs;
      const bool poor_cfl = cfl_over_limit(s_cfl, s_dc, E.settings->cg);
      bool reject = poor_cfl || (!alpha_sel[0] && !alpha_sel[1]);
      if (!reject) {
        int su = alpha_sel[0] == 0 ? 0 : alpha_sel[0] < 0 ? 1 : 2, sv = alpha_sel[1] == 0 ? 0 : alpha_sel[1] < 0 ? 1 : 2;
        cfl_js = su * 3 + sv - 1;
        cfl_idx = ((abs(alpha_sel[0]) ? abs(alpha_sel[0]) - 1 : 0) << 4) | (abs(alpha_sel[1]) ? abs(alpha_sel[1]) - 1 : 0);
#ifdef TINY_CPP_FEEDBACK
        // When the fast path would skip coding DC, charge CfL for its
        // mode, joint sign and magnitudes before committing a transform.
        if (dc_defer && (E.cfl_weight > 0 || (bypass_dc && E.cfl_ac_price > 0))) {
          const auto &uv = E.mc.uv[1][b->ymode];
          int bits = sym_cost(uv, UV_CFL) - sym_cost(uv, DC_PRED) + sym_cost(E.mc.cfl_sign, cfl_js);
          if (su) bits += sym_cost(E.mc.cfl_alpha[cfl_js - 2], cfl_idx >> 4);
          if (sv) bits += sym_cost(E.mc.cfl_alpha[sv * 3 + su - 3], cfl_idx & 15);
          const long gain = s_dc - s_cfl;
          // At fine quantization both modes can code the AC residual.
          // Estimate the bits saved from its fractional energy reduction.
          // With a near-perfect fit this charge falls to zero. Leave a
          // scheduled comparison of both transforms to the actual RD costs.
          float price = E.cfl_ac_price * s_cfl / (n * n);
          if (E.cfl_weight > 0) {
            // At coarse quantization penalize a weak fit more heavily.
            const float penalty = 1.2f + float(tuning::Ramp{1, 0, {.10, .55}}(double(gain) / (s_dc + 128)));
            price = E.cfl_weight * penalty * E.lambda;
          }
          const float cost = price * bits / 256.f;
          reject = gain < cost;
          // A close proxy decision leaves some of the CfL syntax cost
          // recoverable by coding DC. Price both chroma transforms before
          // asking for the exact comparison, even on the fast path.
          if (!reject && bypass_dc && E.cfl_ac_price > 0 && cost > 0) {
            const double saving = tuning::dc_trial_saving(bits, gain, cost, E.cfl_ac_price);
            const double work = tuning::dc_trial_work(n, E.transform_setup_cost);
            try_dc = E.dc_budget.offer(work, saving);
            if (try_dc) bypass_dc = false;
          }
        }
#endif
      }
      if (reject) {
        J_cfl = 1e30f;
      } else {
        for (int p = 1; p < 3; p++) {
          g_nowr = 1;
          J_cfl += code_plane(p, x, y, n, ppx[p - 1], lev_cfl[p - 1], &eob_cfl[p - 1], &tx_cfl[p - 1], DC_PRED, 0, 7);
          g_nowr = 0;
        }
      }
    }
    if (dc_defer) {
#ifdef TINY_CPP_FEEDBACK
      const double start = try_dc ? measured_work(tuning::tile_work_mix) : 0;
#endif
      if (J_cfl < 1e29f && bypass_dc) J_dc = 1e30f;
      else for (int p = 1; p < 3; p++) {
        g_nowr = 1; J_dc += code_plane(p, x, y, n, pred_dc[p - 1], lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7); g_nowr = 0;
      }
#ifdef TINY_CPP_FEEDBACK
      if (try_dc) E.dc_budget.spend(measured_work(tuning::tile_work_mix) - start);
#endif
    }
    blk_t tb = {0}; tb.ymode = b->ymode; tb.ad = b->ad; tb.pn[0] = b->pn[0]; memcpy(tb.pc, b->pc, 8);
    tb.uvmode = DC_PRED;
    // Chroma candidates leave the selected luma palette map and CDFs unchanged.
    sink_t luma_map = {0, 0};
    pal_map(&luma_map, 0, x, y, n, b->pn[0]);
    float mb_dc = E.lambda * mode_bits_cached(x, y, n, &tb, luma_map.cost) / 256.0f, c_dc = J_dc + mb_dc;
    float c_cfl = 1e30f;
    if (n <= 32 && J_cfl < 1e29f) { tb.uvmode = UV_CFL; tb.cfl_js = (uint8_t)cfl_js; tb.cfl_idx = (uint8_t)cfl_idx; c_cfl = J_cfl + E.lambda * mode_bits_cached(x, y, n, &tb, luma_map.cost) / 256.0f; }
    // Directional predictors can copy residual colour errors into later
    // blocks. When both transforms were scored, charge CfL for a large
    // remaining offset in proportion to its measured coding cost.
    if (E.settings->uvd && c_cfl < c_dc && c_dc < 1e29f &&
        cfl_error > 4096 * support && dc_error > 8192 * support) {
      const float weight = dc_error / (8192.f * support) - 1;
      c_cfl += (weight > 1 ? 1 : weight) * (cfl_error - 4096 * support) /
               (8192.f * support) * J_cfl;
    }
    // ---- directional chroma (V / H with angle delta, or the luma mode): lines whose chroma CfL cannot follow (blurred JPEG chroma).
    // Prediction SSE picks one candidate (for blocks whose DC chroma left a residual).
    int16_t lev_dir[2][32 * 32]; int eob_dir[2] = {0, 0}; uint8_t pred_dir[2][32 * 32]; int tx_dir[2];
    bool chroma_from_luma = false;
#ifdef TINY_CPP_FEEDBACK
    // Existing luma direction and angle supply one cheap chroma candidate
    // when budget pressure has cut the usual directional search.
    chroma_from_luma = E.budget_floor && !E.settings->uvd && n <= 16 && is_directional(b->ymode);
#endif
    if ((E.settings->uvd || chroma_from_luma) && n >= 8 && n <= 32 && (eob_dc[0] || eob_dc[1])) {
      long bs = dc_error;
      if (bs < 0) {
        bs = 0;
        for (int p = 1; p < 3; p++) bs += prediction_sse(p, x, y, n, pred_dc[p - 1]);
      } else {
        WK(sad_px, 2 * n * n);  // Already measured while fitting CfL.
      }
      long bs_dc = bs;
      // worth an RD evaluation only when a candidate cuts the DC prediction error to uvr of it, and the DC error is at least
      // g_uve per pixel (thresholds from logged candidates: see RESULTS.md)
      bs = bs_dc < (long)(E.settings->uve * 2 * n * n) ? 0 : (long)(bs_dc * E.settings->uvr);
#ifdef TINY_DEV
      if (E.settings->uvlog) bs = bs_dc * 15 / 16;
#endif
      edges_t edc[2];
      if (bs > 0) for (int p = 1; p < 3; ++p) get_edges(p, x, y, n, &edc[p - 1]);
      int bm = -1, ba = 0;
#ifdef TINY_CPP_FEEDBACK
      // Keep both chroma directions and the winning luma mode. A coarser
      // angle scan leaves more of the shared budget for other searches.
      const bool thin_angles = sample_share(E.partition.coarse_angle, x, y, lvl + 19);
      const bool coarse_angles = thin_angles ||
          (!E.block_work_limited && E.chroma_angle_share > 0 && dith(E.chroma_angle_share, x, y, lvl)) ||
          (E.reserve_candidates && !candidate_affordable(tuning::operation_work(32.0 * n * n, 0, tuning::tile_work_mix)));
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
            s2 += prediction_sse(p, x, y, n, pred);
          }
          if (s2 < bs) { bs = s2; bm = m; ba = a; }
        }
      }
#ifdef TINY_CPP_FEEDBACK
      if (coarse_angles && (bm == V_PRED || bm == H_PRED) && abs(ba) == 3 &&
          E.photo_budget.active && !E.block_work_limited && E.lambda > 0) {
        const double work = tuning::photo_chroma_refinement_work(n * n);
        const double bits = (bs_dc - bs) * 0.05 / E.lambda;
        if (E.photo_budget.offer(work, bits) && candidate_affordable(work)) {
          const double start = measured_work(tuning::tile_work_mix);
          // The coarse winner is at an endpoint. Check the two omitted
          // interior offsets nearest it, then use the normal RD trial.
          const int endpoint = ba;
          for (int step = 1; step <= 2; ++step) {
            const int a = endpoint > 0 ? endpoint - step : endpoint + step;
            long score = 0;
            for (int p = 1; p < 3 && score < bs; ++p) {
              predict_e(&edc[p - 1], n, bm, a, pred);
              score += prediction_sse(p, x, y, n, pred);
            }
            if (score < bs) { bs = score; ba = a; }
          }
          E.photo_budget.spend(measured_work(tuning::tile_work_mix) - start);
        }
      }
#endif
      if (bm >= 0) {
        float J = 0;
        g_ftx = uv_txtype(bm, lg);
        for (int p = 1; p < 3; p++) {
          uint8_t *pp = pred_dir[p - 1];
          predict_e(&edc[p - 1], n, bm, ba, pp);
          g_nowr = 1; J += code_plane(p, x, y, n, pp, lev_dir[p - 1], &eob_dir[p - 1], &tx_dir[p - 1], DC_PRED, 0, 7); g_nowr = 0;
        }
        g_ftx = -1;
        blk_t t = tb; t.uvmode = (uint8_t)bm; t.uad = (int8_t)ba;
        c_dir = J + E.lambda * mode_bits_cached(x, y, n, &t, luma_map.cost) / 256.0f; dir_m = bm; dir_a = ba;
#ifdef TINY_DEV
        if (E.settings->uvlog) { float o = c_dc < c_cfl ? c_dc : c_cfl; fprintf(stderr, "UVD %d %ld %ld %d %d %g %g %d %d %d\n", n, bs_dc, bs, eob_dc[0], eob_dc[1], c_dir, o, g_photo, bm == b->ymode, ba); }
        if (E.settings->uvlog && (bs > bs_dc * E.settings->uvr || bs_dc < (long)(E.settings->uve * 2 * n * n))) c_dir = 1e30f;   // logged only: keep the shipped decision
#endif
      }
    }
    // ---- chroma palette candidates
    float c_pal = 1e30f; int best_pn1 = 0; uint8_t best_upc[16] = {0};
    int16_t lev_pal[2][32 * 32]; int eob_pal[2] = {0, 0}; uint8_t best_pal_pixels[2][64 * 64]; int tx_pal[2];
    if (n >= 8 && !E.grey && (c_dc < c_cfl ? c_dc : c_cfl) - J_dc * 0 > E.lambda * E.settings->pmin && (!E.settings->uvp || b->pn[0]) && pal_prep(1, x, y, n)) {
      static const int ks[4] = {0, 3, 5, 8}; int seen = 0;
      for (int ki = 0; ki < 4; ki++) {
        uint8_t cols[16] = {0}; int m = pal_build(1, ks[ki], cols);
        if (!m || (seen >> m & 1)) continue;
        seen |= 1 << m;
        pal_map_fill(1, x, y, n, cols, m);
        // The first palette contains the exact chroma colours. When
        // luma also uses a palette, a close fit can still leave repeated
        // colour errors on the reference edges. Allow up to one bit per
        // pixel for preserving the colours, bounded by the prediction
        // error copied across n rows. A perfect fit pays nothing.
        if (!ki && E.settings->uvd && b->pn[0] && c_cfl < c_dc && c_cfl < c_dir) {
          const float gain = (dc_error - cfl_error) / (float)support;
          const float weight = gain < 4096 ? 0 : gain > 16384 ? 1 : (gain - 4096) / 12288;
          const float cost = weight * E.lambda * (n * n);
          c_cfl += cost < n * (float)cfl_error ? cost : n * (float)cfl_error;
        }
        if (E.settings->pg && E.lambda * pal_est > (c_dc < c_cfl ? c_dc : c_cfl) - mb_dc) continue;
        blk_t t = tb; t.uvmode = DC_PRED; t.cfl_js = t.cfl_idx = 0; t.pn[1] = (uint8_t)m; memcpy(t.pc + 8, cols, 16);
        const float mode_cost = E.lambda * mode_bits_cached(x, y, n, &t, luma_map.cost) / 256.0f;
        if (E.lambda >= 0 &&
            (mode_cost >= c_pal || mode_cost >= c_dc || mode_cost >= c_cfl || mode_cost >= c_dir))
          continue;
        float J = 0; int16_t lev[2][32 * 32]; int eob[2] = {0, 0}, tx[2]; uint8_t pp2[2][32 * 32];
        for (int p = 1; p < 3; p++) {
          pal_pred(p, x, y, n, &t, pred);
          if (n == 64) { put_pred(p, x, y, n, pred); J += (float)sse_block(p, x, y, n); }
          else { memcpy(pp2[p - 1], pred, n * n); g_nowr = 1; J += code_plane(p, x, y, n, pred, lev[p - 1], &eob[p - 1], &tx[p - 1], DC_PRED, 0, 7); g_nowr = 0; }
        }
        J += mode_cost;
        if (J < c_pal) {
          c_pal = J; best_pn1 = m; memcpy(best_upc, cols, 16);
          for (int p = 1; p < 3; p++) {
            eob_pal[p - 1] = eob[p - 1];
            if (n < 64) { memcpy(lev_pal[p - 1], lev[p - 1], n * n * 2); memcpy(best_pal_pixels[p - 1], pp2[p - 1], n * n); tx_pal[p - 1] = tx[p - 1]; }
            else for (int r = 0; r < n; r++) memcpy(&best_pal_pixels[p - 1][r * n], &E.rec[p][y + r][x], n);
          }
          for (int r = 0; r < n; r++) memcpy(&best_pm[1][r * n], &E.pm[1][y + r][x], n);
        }
      }
    }
    if (best_pn1 && c_pal < c_dc && c_pal < c_cfl && c_pal < c_dir) {
      uvmode = DC_PRED; Jc = c_pal - mb_dc;   // only the incremental mode bits count
      for (int p = 1; p < 3; p++) {
        if (n < 64) {
          recon_to(p, pred, lg, best_pal_pixels[p - 1], lev_pal[p - 1], eob_pal[p - 1], tx_pal[p - 1]);
          put_pred(p, x, y, n, pred);
          memcpy(qcoef(p, x, y), lev_pal[p - 1], n * n * 2);
        } else put_pred(p, x, y, n, best_pal_pixels[p - 1]);
        b->eob[p] = (int16_t)(n < 64 ? eob_pal[p - 1] : 0);
      }
      b->pn[1] = (uint8_t)best_pn1; memcpy(b->pc + 8, best_upc, 16);
      for (int r = 0; r < n; r++) memcpy(&E.pm[1][y + r][x], &best_pm[1][r * n], n);
    } else if (n < 64 && c_dir < c_dc && c_dir < c_cfl) {
      uvmode = dir_m; Jc = c_dir - mb_dc;
      for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, pred_dir[p - 1], lev_dir[p - 1], eob_dir[p - 1], tx_dir[p - 1]);
        put_pred(p, x, y, n, pred);
        memcpy(qcoef(p, x, y), lev_dir[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_dir[p - 1];
      }
    } else if (n < 64 && c_cfl < c_dc) {
      uvmode = UV_CFL; Jc = c_cfl - mb_dc;
      for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, ppx[p - 1], lev_cfl[p - 1], eob_cfl[p - 1], tx_cfl[p - 1]);
        put_pred(p, x, y, n, pred);
        memcpy(qcoef(p, x, y), lev_cfl[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_cfl[p - 1];
      }
    } else {
      Jc = J_dc;
      if (n == 64) for (int p = 1; p < 3; p++) {
        for (int r = 0; r < 64; ++r) {
          const uint8_t *row = rec_dc[p - 1] + 2 * (r >> 5);
          memset(&E.rec[p][y + r][x], row[0], 32);
          memset(&E.rec[p][y + r][x + 32], row[1], 32);
        }
        b->eob[p] = 0;
      }
      else for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, pred_dc[p - 1], lev_dc[p - 1], eob_dc[p - 1], tx_dc[p - 1]);
          put_pred(p, x, y, n, pred);
        memcpy(qcoef(p, x, y), lev_dc[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_dc[p - 1];
      }
    }
  }
  b->uvmode = (uint8_t)uvmode; b->cfl_js = (uint8_t)cfl_js; b->cfl_idx = (uint8_t)cfl_idx; b->uad = (int8_t)(is_directional(uvmode) ? dir_a : 0);
  b->skip = (b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0);
  if (n == 64) b->skip = 1;
  bestJ = bestY + Jc;
  // The partition stop tests only need a maximum for coefficient-free
  // blocks or when the optional max-error stop limit is enabled.
  if (lvl != E.settings->ml &&
      (E.settings->spm > 0 || (E.settings->et > 0 && b->skip && !b->pn[0] && !b->pn[1]))) {
    int max_error = 0;
    for (int p = 0; p < 3; ++p) for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
      const int error = abs(E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]);
      if (error > max_error) max_error = error;
    }
    E.last_sse = (float)max_error;
  }
  set_mi(x, y, n, b->skip, b->ymode, b->txsp ? 4 : n);
  return bestJ;
}
// ================================================================ lossless (alpha) coding
// libaom's 4x4 Walsh-Hadamard pair (av1_fwht4x4_c / av1_highbd_iwht4x4_16_add_c); levels = coefficient / 4.
#ifdef __wasm_simd128__
static inline void wht_butterfly(v128_t *a, v128_t *b, v128_t *c, v128_t *d) {
  const v128_t sum = wasm_i32x4_add(*a, *b), diff = wasm_i32x4_sub(*d, *c);
  const v128_t e = wasm_i32x4_shr(wasm_i32x4_sub(sum, diff), 1);
  const v128_t out_b = wasm_i32x4_sub(e, *b), out_c = wasm_i32x4_sub(e, *c);
  *a = wasm_i32x4_sub(sum, out_c);
  *b = out_c;
  *c = wasm_i32x4_add(diff, out_b);
  *d = out_b;
}
#endif

static void fwht4(const int *res, int16_t *lev) {            // res: 4x4 raster (stride 4), lev: libaom layout
#ifdef __wasm_simd128__
  v128_t a = wasm_v128_load(res), b = wasm_v128_load(res + 4);
  v128_t c = wasm_v128_load(res + 8), d = wasm_v128_load(res + 12);
  wht_butterfly(&a, &b, &c, &d);

  const v128_t ab0 = wasm_i32x4_shuffle(a, b, 0, 4, 1, 5);
  const v128_t ab1 = wasm_i32x4_shuffle(a, b, 2, 6, 3, 7);
  const v128_t cd0 = wasm_i32x4_shuffle(c, d, 0, 4, 1, 5);
  const v128_t cd1 = wasm_i32x4_shuffle(c, d, 2, 6, 3, 7);
  a = wasm_i32x4_shuffle(ab0, cd0, 0, 1, 4, 5);
  b = wasm_i32x4_shuffle(ab0, cd0, 2, 3, 6, 7);
  c = wasm_i32x4_shuffle(ab1, cd1, 0, 1, 4, 5);
  d = wasm_i32x4_shuffle(ab1, cd1, 2, 3, 6, 7);
  wht_butterfly(&a, &b, &c, &d);
  wasm_v128_store(lev, wasm_i16x8_narrow_i32x4(a, b));
  wasm_v128_store(lev + 8, wasm_i16x8_narrow_i32x4(c, d));
#else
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
#endif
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
static int fi_step(const edges_t *e, int x, int y) {
  int g[5][5], mx = 0;
  for (int r = 0; r < 5; r++) for (int c = 0; c < 5; c++) g[r][c] = r == 0 ? e->above[c] : c == 0 ? e->left[r] : E.src[0][y + r - 1][x + c - 1];
  for (int r = 0; r < 5; r++) for (int c = 0; c < 5; c++) {
    if (c < 4) { int d = abs(g[r][c + 1] - g[r][c]); if (d > mx) mx = d; }
    if (r < 4) { int d = abs(g[r + 1][c] - g[r][c]); if (d > mx) mx = d; }
  }
  return mx;
}
static void fi_pred(const edges_t *ed, int fm, uint8_t *dst) {   // ed: above[0] = top-left, above[1 + i], left[1 + i]
  static int16_t tt[5][7][8]; static int init;   // taps transposed so the 8 outputs of a patch vectorise
  if (!init) { for (int m = 0; m < 5; m++) for (int i = 0; i < 7; i++) for (int o = 0; o < 8; o++) tt[m][i][o] = fi_taps[m][o][i]; init = 1; }
  int p[7] = {ed->above[0], ed->above[1], ed->above[2], ed->above[3], ed->above[4], ed->left[1], ed->left[2]};
  for (int h = 0; h < 2; h++) {
    int16_t s[8] = {0};
    for (int i = 0; i < 7; i++) for (int o = 0; o < 8; o++) s[o] += tt[fm][i][o] * p[i];
    for (int o = 0; o < 8; o++) { int v = (s[o] + 8) >> 4; dst[h * 8 + o] = (uint8_t)(v < 0 ? 0 : v > 255 ? 255 : v); }   // == Round2Signed after the clamp
    p[0] = ed->left[2]; for (int i = 0; i < 4; i++) p[1 + i] = dst[4 + i]; p[5] = ed->left[3]; p[6] = ed->left[4];
  }
}

// Lossless colour (identity matrix, 4:4:4): chroma of a palette block larger than 4x4. A joint U/V palette is the
// prediction (independent of the neighbours, so the 4x4 WHT residuals in raster order need no per-transform intra
// prediction). Fills t->pn[1] / pc, E.pm[1] and the chroma levels; returns the chroma bits (1/256 units, mode bits
// included) and sets *exact when no chroma residual is left; < 0: no usable palette (more than 128 U/V pairs).
static int ll_uv_pal(int x, int y, int n, blk_t *t, int *exact) {
  int nu = pal_prep(1, x, y, n), u = n >> 2;
  if (nu < 1) return -1;
  static uint8_t bmap[64 * 64]; static int16_t blv[2][64 * 64], lv[2][64 * 64];
  int best = 1 << 30, bex = 0, bm = 0; uint8_t bcols[16] = {0};
  int base = mode_bits(x, y, n, t);
  static const int ks[5] = {0, 2, 4, 6, 8};
  for (int ki = 0; ki < 5; ki++) {
    uint8_t cols[16] = {0}; int m;
    if (nu == 1) {   // one U/V pair: palettes have at least two entries
      if (ki) break;
      int a = pu[0][0], v = pu[0][1];
      cols[0] = (uint8_t)(a < 255 ? a : 254); cols[1] = (uint8_t)(cols[0] + 1); cols[8] = cols[9] = (uint8_t)v; m = 2;
    } else {
      if (ks[ki] == 0 ? nu > 8 : nu <= ks[ki]) continue;
      m = pal_build(1, ks[ki], cols);
    }
    if (!m) continue;
    pal_map_fill(1, x, y, n, cols, m);
    blk_t tc = *t; tc.uvmode = DC_PRED; tc.pn[1] = (uint8_t)m; memcpy(tc.pc + 8, cols, 16);
    int bits = mode_bits(x, y, n, &tc) - base, ex = 1;
    for (int p = 1; p < 3 && bits < best; p++) {
      uint8_t pred[64 * 64]; pal_pred(p, x, y, n, &tc, pred);
      for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
        int res[16], nz = 0; int16_t *l = lv[p - 1] + (r4 * u + c4) * 16;
        for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) { int d = E.src[p][y + r4 * 4 + r][x + c4 * 4 + c] - pred[(r4 * 4 + r) * n + c4 * 4 + c]; res[r * 4 + c] = d; nz |= d; }
        if (!nz) { memset(l, 0, 32); bits += 64; continue; }   // ~ a quarter bit for the all-zero flag
        ex = 0; fwht4(res, l);
        int eob = wht_eob(l);
        sink_t ks2 = {0, 0}; code_txb(&ks2, p, 2, l, eob, TX_DCT, DC_PRED, 10, 0); bits += ks2.cost;
      }
    }
    if (bits < best) {
      best = bits; bex = ex; bm = m; memcpy(bcols, cols, 16);
      for (int r = 0; r < n; r++) memcpy(bmap + r * n, &E.pm[1][y + r][x], n);
      memcpy(blv[0], lv[0], (size_t)n * n * 2); memcpy(blv[1], lv[1], (size_t)n * n * 2);
    }
  }
  if (!bm) return -1;
  t->uvmode = DC_PRED; t->pn[1] = (uint8_t)bm; memcpy(t->pc + 8, bcols, 16);
  for (int r = 0; r < n; r++) memcpy(&E.pm[1][y + r][x], bmap + r * n, n);
  for (int p = 1; p < 3; p++) {
    for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) memcpy(qcoef(p, x + c4 * 4, y + r4 * 4), blv[p - 1] + (r4 * u + c4) * 16, 32);
    for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], &E.src[p][y + r][x], n);
  }
  *exact = bex;
  return best;
}

// Lossless colour: chroma mode of a 4x4 block (13 intra modes, one 4x4 WHT per plane). Writes levels, eob, uvmode and
// the reconstruction; returns the chroma bits beyond those of DC chroma in mode_bits(t) (1/256 units).

static int ll_uv4(int x, int y, blk_t *b) {
  edges_t ed[2]; get_edges(1, x, y, 4, &ed[0]); get_edges(2, x, y, 4, &ed[1]);
  blk_t t = *b; t.uvmode = DC_PRED; int base = mode_bits(x, y, 4, &t), best = 1 << 30, bm = DC_PRED;
  int16_t lv[2][16], blv[2][16]; int beob[2] = {0, 0};
  for (int m = 0; m < 13; m++) {
    t.uvmode = (uint8_t)m; int bits = mode_bits(x, y, 4, &t) - base, eob[2];
    for (int p = 1; p < 3 && bits < best; p++) {
      uint8_t pred[16]; int res[16]; predict_e(&ed[p - 1], 4, m, 0, pred);
      for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) res[r * 4 + c] = E.src[p][y + r][x + c] - pred[r * 4 + c];
      fwht4(res, lv[p - 1]);
      int e = wht_eob(lv[p - 1]);
      sink_t k = {0, 0}; code_txb(&k, p, 2, lv[p - 1], e, TX_DCT, m, 7, 0); bits += k.cost; eob[p - 1] = e;
    }
    if (bits < best) { best = bits; bm = m; memcpy(blv, lv, sizeof lv); beob[0] = eob[0]; beob[1] = eob[1]; }
  }
  if (E.settings->llcfl) {   // CfL: chroma = DC + alpha * (luma - mean), exact luma here, so alpha = 1 is a per-pixel subtract-green
    int16_t ac[16]; cfl_ac(x, y, 4, ac); int al[2], ab[2], ae[2]; int16_t cl[2][16];
    for (int p = 1; p < 3; p++) {
      uint8_t dc[16], pp[16]; int res[16]; predict_e(&ed[p - 1], 4, DC_PRED, 0, dc); ab[p - 1] = 1 << 30; al[p - 1] = 0;
      long sxy = 0, sxx = 0;   // least-squares alpha (1/8 units), then its neighbours and 8 (= luma difference copied)
      for (int i = 0; i < 16; i++) { int d = E.src[p][y + i / 4][x + i % 4] - dc[i]; sxy += (long)d * ac[i]; sxx += (long)ac[i] * ac[i]; }
      int est = clampi(sxx ? (int)((sxy * 64 + (sxy >= 0 ? sxx / 2 : -sxx / 2)) / sxx) : 0, -16, 16), cand[4] = {est - 1, est, est + 1, 8};
      for (int j = 0; j < 4; j++) {
        int a = cand[j]; if (a < -16 || a > 16 || (j == 3 && a >= est - 1 && a <= est + 1)) continue;
        cfl_pred(dc, ac, 4, a, pp); int16_t l[16];
        for (int i = 0; i < 16; i++) res[i] = E.src[p][y + i / 4][x + i % 4] - pp[i];
        fwht4(res, l); int e = wht_eob(l);
        sink_t k = {0, 0}; code_txb(&k, p, 2, l, e, TX_DCT, UV_CFL, 7, 0);
        if (k.cost < ab[p - 1]) { ab[p - 1] = k.cost; al[p - 1] = a; ae[p - 1] = e; memcpy(cl[p - 1], l, 32); }
      }
    }
    if (al[0] || al[1]) {
      int su = al[0] == 0 ? 0 : al[0] < 0 ? 1 : 2, sv = al[1] == 0 ? 0 : al[1] < 0 ? 1 : 2;
      t.uvmode = UV_CFL; t.cfl_js = (uint8_t)(su * 3 + sv - 1);
      t.cfl_idx = (uint8_t)(((al[0] ? abs(al[0]) - 1 : 0) << 4) | (al[1] ? abs(al[1]) - 1 : 0));
      int bits = mode_bits(x, y, 4, &t) - base + ab[0] + ab[1];
      if (bits < best) { best = bits; bm = UV_CFL; memcpy(blv, cl, sizeof cl); beob[0] = ae[0]; beob[1] = ae[1]; b->cfl_js = t.cfl_js; b->cfl_idx = t.cfl_idx; }
    }
  }
  b->uvmode = (uint8_t)bm;
  for (int p = 1; p < 3; p++) {
    memcpy(qcoef(p, x, y), blv[p - 1], 32); b->eob[p] = (int16_t)beob[p - 1];
    for (int r = 0; r < 4; r++) memcpy(&E.rec[p][y + r][x], &E.src[p][y + r][x], 4);
  }
  return best;
}

// Leaf evaluation for the lossless frame: 4x4 blocks code the exact residual, larger blocks only exist as
// exact palettes (<= 8 distinct values, zero residual). Returns J = lambda * bits (distortion is zero).
static float eval_ll(int x, int y, int lvl) {
  WK(ll_px, (4 << lvl) * (4 << lvl));
  int n = 4 << lvl;
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  memset(b, 0, sizeof *b);
  b->lvl = (uint8_t)lvl;
  if (lvl > 0) {
    const int patience = BLOCK_COUNT(llk, x, y, lvl);
    // Palette blocks: the palette is the prediction and exact 4x4 WHT residuals (raster order) fix the pixels it misses,
    // so antialiased alpha (a few dominant levels plus edge ramps) costs a 2..8 entry palette and small residuals.
    // Candidates: the exact palette (<= 8 distinct values, no residual) and k-means palettes of k = 2..min(8, nu - 1) on
    // blocks up to 16x16 (g_llm; larger ones gain 0.2%), stopping after g_llk sizes that do not improve the best.
    int nu = pal_prep(0, x, y, n), km = E.settings->llr && lvl <= E.settings->llm;
    if (km && E.settings->lld) {      // smooth ramps (no step between neighbours, e.g. hillshade): intra prediction wins, skip k-means
      int mx = 0;
      for (int r = 0; r < n && mx < E.settings->lld; r++) for (int c = 0; c < n; c++) {
        int v = E.src[0][y + r][x + c], dx = c ? v - E.src[0][y + r][x + c - 1] : 0, dy = r ? v - E.src[0][y + r - 1][x + c] : 0;
        dx = dx < 0 ? -dx : dx; dy = dy < 0 ? -dy : dy; if (dx > mx) mx = dx; if (dy > mx) mx = dy;
      }
      km = mx >= E.settings->lld;
    }
    if (nu < 1 || (nu > 8 && !km)) return 1e30f;
    static uint8_t best_map[64 * 64]; static int16_t lv[64 * 64], best_lv[64 * 64];
    float bestJ = 1e30f; blk_t best = {0}; int u = n >> 2;
    int kmax = km ? (nu - 1 < 8 ? nu - 1 : 8) : 0, worse = 0;
    for (int k = nu <= 8 ? 0 : 2; k <= kmax; k = k ? k + 1 : 2) {
      uint8_t cols[24] = {0}; int m;
      if (k == 0 && nu == 1) { int v = pu[0][0]; if (v < 255) { cols[0] = (uint8_t)v; cols[1] = (uint8_t)(v + 1); } else { cols[0] = 254; cols[1] = 255; } m = 2; }
      else m = pal_build(0, k, cols);
      if (!m) continue;
      pal_map_fill(0, x, y, n, cols, m);
      // An exact palette contains all source values. Each k-means
      // candidate has fewer entries than distinct source values.
      const int has_residual = k != 0;
      blk_t t = {0}; t.lvl = (uint8_t)lvl; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8); t.ymode = DC_PRED; t.skip = !has_residual;
      int mb = mode_bits(x, y, n, &t), bits = 0, lim = bestJ < 1e29f ? (int)(bestJ * 256 / E.lambda) + 1 : 1 << 30;   // stop once worse than the best
      if (has_residual && mb < lim) {
        uint8_t ca[16] = {0}, cl[16] = {0};          // in-block neighbour levels (block edges approximated as 0)
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int res[16]; int16_t *l = lv + (r4 * u + c4) * 16;
          const int px = x + c4 * 4, py = y + r4 * 4;
          for (int r = 0; r < 4; ++r) {
            const uint8_t *src = &E.src[0][py + r][px];
            const uint8_t *map = &E.pm[0][py + r][px];
            for (int c = 0; c < 4; ++c) res[r * 4 + c] = src[c] - cols[map[c]];
          }
          fwht4(res, l);
          int eob = wht_eob(l);
          sink_t ks = {0, 0};
          int cul = code_txb(&ks, 0, 2, l, eob, TX_DCT, DC_PRED, txb_skip_ctx4[ca[c4] > 4 ? 4 : ca[c4]][cl[r4] > 4 ? 4 : cl[r4]], 0);
          ca[c4] = cl[r4] = (uint8_t)(cul & 7); bits += ks.cost;
          if (mb + bits >= lim) { r4 = u; break; }
        }
      }
      float J = mb + bits >= lim ? 1e30f : E.lambda * (bits + mb) * (1.0f / 256);
      if (J >= bestJ) { if (k >= 2 && patience && ++worse >= patience) break; continue; }
      worse = 0;
      {
        bestJ = J; best = t;
        for (int r = 0; r < n; r++) memcpy(best_map + r * n, &E.pm[0][y + r][x], n);
        if (!t.skip) memcpy(best_lv, lv, (size_t)n * n * 2);
      }
    }
    if (bestJ >= 1e30f) return 1e30f;
    int lskip = best.skip;
    for (int r = 0; r < n; r++) memcpy(&E.pm[0][y + r][x], best_map + r * n, n);   // the winner's map: later candidates overwrote it, and the chroma mode bits read it
    if (!E.mono) {   // lossless colour: chroma palette + residual (the luma palette map in E.pm[0] is not touched)
      int ex = 0, cb = ll_uv_pal(x, y, n, &best, &ex);
      if (cb < 0) return 1e30f;
      bestJ += E.lambda * cb * (1.0f / 256); best.skip = lskip && ex;
    }
    *b = best;
    for (int r = 0; r < n; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], n);
    if (!lskip) for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) memcpy(qcoef(0, x + c4 * 4, y + r4 * 4), best_lv + (r4 * u + c4) * 16, 32);
    else if (!b->skip) for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) memset(qcoef(0, x + c4 * 4, y + r4 * 4), 0, 32);
    set_mi(x, y, n, b->skip, DC_PRED, n);
    return bestJ;
  }
  // 4x4 intra: all 13 modes. With g_llt > 0 only the g_llt modes with the smallest estimate (mode bits + ~2 bits per
  // significant level bit) are costed exactly.
  float bestJ = 1e30f; uint8_t pred[16]; edges_t ed; get_edges(0, x, y, 4, &ed);
  int nc = 13;
  if (g_fion) {   // filter intra (13..17: DC_PRED with filter mode 0..4) only on smooth blocks: no step >= g_fis among the pixels and edges
    int mx = fi_step(&ed, x, y);
    if (mx > 0 && mx < E.settings->fis) nc = 18;   // flat blocks: every mode already predicts exactly
  }
  int16_t levs[18][16]; int est[18], mb[18], ord[18], nm = nc, fmask = 31;
  // Flat block (pixels and every edge sample the predictors read equal): all modes predict it exactly, so only the
  // mode bits differ (80-94 % of the 4x4 calls on most alpha layers).
  int v0 = E.src[0][y][x], flat = 1;
  for (int i = 0; i < 9 && flat; i++) flat = ed.above[i] == v0 && (i == 0 || ed.left[i] == v0);
  for (int r = 0; r < 4 && flat; r++) for (int c = 0; c < 4; c++) if (E.src[0][y + r][x + c] != v0) { flat = 0; break; }
  if (flat) {
    nc = 13; memset(levs, 0, sizeof levs[0] * 13);
    for (int m = 0; m < 13; m++) { blk_t t = {0}; t.ymode = (uint8_t)m; mb[m] = mode_bits(x, y, 4, &t); est[m] = mb[m]; ord[m] = m; }
  }
  int gskip = 0;   // gradient-direction gate (g_gdr: ratio x10, 0 off): skip the H family on vertical-ish blocks and vice versa
  if (!flat && E.settings->gdr) {
    int gx = 0, gy = 0;
    for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) { int v = E.src[0][y + r][x + c];
      gx += abs(v - (c ? E.src[0][y + r][x + c - 1] : ed.left[r + 1])); gy += abs(v - (r ? E.src[0][y + r - 1][x + c] : ed.above[c + 1])); }
    if ((gx + 1) * 10 > E.settings->gdr * (gy + 1)) gskip = 1 << H_PRED | 1 << D157_PRED | 1 << D203_PRED | 1 << SMOOTH_V_PRED;
    else if ((gy + 1) * 10 > E.settings->gdr * (gx + 1)) gskip = 1 << V_PRED | 1 << D113_PRED | 1 << D67_PRED | 1 << SMOOTH_H_PRED;
  }
  if (!flat)
  for (int m = 0; m < nc; m++) {
    if (m < 13 && (gskip >> m & 1)) { est[m] = 1 << 30; mb[m] = 0; ord[m] = m; continue; }
    if (m == 13) {
      int z = 0, br = 0; for (int q = 0; q < 13 && !z; q++) { z = est[q] == mb[q]; if (est[q] < est[br]) br = q; }
      if (z) { nc = nm = 13; break; }
      const int filter_trials = BLOCK_COUNT(fik, x, y, lvl);
      fmask = filter_trials >= 2 ? 17 : 16; for (int i = 0; i < filter_trials - 2; i++) fmask |= 1 << fi_ord[br][i];
    }
    if (m >= 13 && !(fmask >> (m - 13) & 1)) { est[m] = 1 << 30; ord[m] = m; continue; }
    if (m < 13) predict_e(&ed, 4, m, 0, pred); else fi_pred(&ed, m - 13, pred);
    int res[16];
    for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) res[r * 4 + c] = E.src[0][y + r][x + c] - pred[r * 4 + c];
    fwht4(res, levs[m]);
    if (m < 13) { blk_t t = {0}; t.ymode = (uint8_t)m; t.skip = 0; mb[m] = mode_bits(x, y, 4, &t); }
    else mb[m] = mb[DC_PRED] - sym_cost(E.fi_cdf[0], 0) + sym_cost(E.fi_cdf[0], 1) + sym_cost(E.fim_cdf, m - 13);
    int e = 0; for (int c = 0; c < 16; c++) { int v = levs[m][c] < 0 ? -levs[m][c] : levs[m][c]; if (v) e += 256 * 2 * (33 - __builtin_clz((unsigned)v)); }
    est[m] = mb[m] + e; ord[m] = m;
  }
  const int mode_trials = BLOCK_COUNT(llt, x, y, lvl);
  if (mode_trials > 0 && mode_trials < nc) {
    for (int i = 0; i < mode_trials; i++) for (int j = i + 1; j < nc; j++) if (est[ord[j]] < est[ord[i]]) { int t = ord[i]; ord[i] = ord[j]; ord[j] = t; }
    nm = mode_trials;
  }
  for (int i = 0; i < nm; i++) {
    int m = ord[i]; const int16_t *lev = levs[m];
    int eob = wht_eob(lev);
    sink_t k = {0, 0};
    int ym = m < 13 ? m : DC_PRED, fi = m < 13 ? 0 : m - 12;
    code_txb(&k, 0, 2, lev, eob, TX_DCT, ym, 0, 0);
    blk_t t = {0}; t.ymode = (uint8_t)ym; t.fi = (uint8_t)fi; t.skip = eob == 0;
    float J = E.lambda * (k.cost + (eob ? mb[m] : mode_bits(x, y, 4, &t))) * (1.0f / 256);
    if (J < bestJ) { bestJ = J; b->ymode = (uint8_t)ym; b->fi = (uint8_t)fi; b->eob[0] = (int16_t)eob; b->skip = eob == 0; memcpy(qcoef(0, x, y), lev, 32); }
  }
  // CfL predicts chroma from this block's reconstructed luma, which is exact.
  for (int r = 0; r < 4; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], 4);
  if (!E.mono) { bestJ += E.lambda * ll_uv4(x, y, b) * (1.0f / 256); b->skip = b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0; }
  set_mi(x, y, 4, b->skip, b->ymode, 4);
  return bestJ;
}

// ================================================================ partition decision

static int part_ctx_dec(int x, int y, int lvl) {
  int x4 = x >> 2, y4 = y >> 2;
  int ab = y > 0 && mi_lvl[y4 - 1][x4] < lvl, lf = x > 0 && mi_lvl[y4][x4 - 1] < lvl;
  return (lvl - 1) * 4 + lf * 2 + ab;
}
static void set_lvl(int x, int y, int n, int lvl) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) mi_lvl[(y >> 2) + r][(x >> 2) + c] = lvl;
}

static int coarse_ok(int x, int y, int n) {
  int mn = 255, mx = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int v = E.src[0][y + r][x + c]; if (v < mn) mn = v; if (v > mx) mx = v; }
  if (mx - mn <= E.settings->rng) return 1;
  int nu = pal_prep(0, x, y, n);
  return nu >= 2 && nu <= (!E.settings->pnl ? E.settings->pnu : 10 + palette_density() * (E.settings->pnu - 10));   // pnl: the 16-value whole-block try only pays on palette-quantised tiles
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
      for (int p = 0; p < 3; p++) { int d = E.src[p][y + by + r][x + bx + c] - E.rec[p][y + by + r][x + bx + c]; se += d * d; es[p] += d; }
    }
    if (mx - mn > E.settings->sgr) continue;
    float e = E.settings->sgd ? (float)(es[0] * es[0] + es[1] * es[1] + es[2] * es[2]) / bb : (float)se;
    float var = ((float)s2 - (float)s1 * s1 / bb) / bb;
    if (e > E.settings->sge * 3 * bb + E.settings->sgf * var * 3 * bb) return 1;
  }
  return 0;
}

static float activity(int x, int y, int n) {
#if defined(__wasm_simd128__) && defined(TINY_CPP_FEEDBACK)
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
static uint8_t g_rc8[FH / 8][FW / 8], g_mn8[FH / 8][FW / 8], g_mx8[FH / 8][FW / 8];   // per 8x8 cell: ramp pixels, source luma min / max
static void ramp_prep(void) {
  static uint8_t mn[FH][FW], mx[FH][FW], rp[FH][FW];
  for (int r = 0; r < FH; r++) {                   // separable 3x3 min / max: rows (edges clamped)
    const uint8_t *s = E.src[0][r];
    mn[r][0] = s[0] < s[1] ? s[0] : s[1]; mx[r][0] = s[0] > s[1] ? s[0] : s[1];
    for (int c = 1; c < FW - 1; c++) { int a = s[c - 1], b = s[c], d = s[c + 1], lo = a < b ? a : b, hi = a > b ? a : b; mn[r][c] = (uint8_t)(lo < d ? lo : d); mx[r][c] = (uint8_t)(hi > d ? hi : d); }
    mn[r][FW - 1] = s[FW - 2] < s[FW - 1] ? s[FW - 2] : s[FW - 1]; mx[r][FW - 1] = s[FW - 2] > s[FW - 1] ? s[FW - 2] : s[FW - 1];
  }
  for (int r = 0; r < FH; r++) {
    const uint8_t *n0 = mn[r > 0 ? r - 1 : 0], *n1 = mn[r], *n2 = mn[r < FH - 1 ? r + 1 : FH - 1], *x0 = mx[r > 0 ? r - 1 : 0], *x1 = mx[r], *x2 = mx[r < FH - 1 ? r + 1 : FH - 1];
    const uint8_t *s = E.src[0][r], *u = E.src[0][r > 0 ? r - 1 : 0], *d = E.src[0][r < FH - 1 ? r + 1 : FH - 1];
    for (int c = 0; c < FW; c++) {
      int lo = n0[c] < n1[c] ? n0[c] : n1[c], hi = x0[c] > x1[c] ? x0[c] : x1[c]; lo = lo < n2[c] ? lo : n2[c]; hi = hi > x2[c] ? hi : x2[c];
      int c0 = c > 0 ? c - 1 : 0, c1 = c < FW - 1 ? c + 1 : FW - 1, g = abs(s[c1] - s[c0]) + abs(d[c] - u[c]);
      rp[r][c] = (uint8_t)((hi - lo <= 14) & (g >= 1) & (g <= 8));
    }
    if (!(r & 7)) for (int j = 0; j < FW / 8; j++) { g_rc8[r >> 3][j] = 0; g_mn8[r >> 3][j] = 255; g_mx8[r >> 3][j] = 0; }
    for (int j = 0; j < FW / 8; j++) {
      int a = 0, lo = g_mn8[r >> 3][j], hi = g_mx8[r >> 3][j];
      for (int c = 8 * j; c < 8 * j + 8; c++) { a += rp[r][c]; lo = s[c] < lo ? s[c] : lo; hi = s[c] > hi ? s[c] : hi; }
      g_rc8[r >> 3][j] += (uint8_t)a; g_mn8[r >> 3][j] = (uint8_t)lo; g_mx8[r >> 3][j] = (uint8_t)hi;
    }
  }
}
#ifdef TINY_CPP_FEEDBACK
// One DC level has finer spatial precision in a 32x32 transform than
// in the smaller transforms providing its predictor. Measure how much
// of that predictor came from a newly coded, uniform DC displacement.
static float dc_reference(int x4, int y4) {
  const int width = 4 << mi_lvl[y4][x4];
  if (width >= 32 || E.mi_skip[y4][x4]) return 0;
  const blk_t *b = blk_at(mi_lvl, x4, y4);
  float energy = 0;
  for (int p = 0; p < 3; ++p) {
    if (b->eob[p] != 1 || (!p && (b->txsp || b->txtype != TX_DCT)) ||
        (p && uv_txtype(b->uvmode, mi_lvl[y4][x4] + 2) != TX_DCT)) continue;
    const int level = qcoef(p, (4*x4) & -width, (4*y4) & -width)[0];
    energy += level * level;
  }
  return (1 - width / 32.f) * energy / (energy + 16*16);
}

// With a constant predictor the difference between two squared errors
// depends only on the source mean. Account for rounding to RGB *before*
// comparing plane subsets. One extra level can help one channel while
// making another worse.
static float dc_rgb_error(int l, int u, int v, const int sum[3]) {
  u -= 128; v -= 128;
  const int r = 16 * clampi(l + ((91881*v + 32768) >> 16), 0, 255) - sum[0];
  const int g = 16 * clampi(l + ((32768 - 22554*u - 46802*v) >> 16), 0, 255) - sum[1];
  const int b = 16 * clampi(l + ((116130*u + 32768) >> 16), 0, 255) - sum[2];
  return (r*r + g*g + b*b) * (1024.f / (16*16*3));
}

// An accurate skip can repeat a one-level error through many subsequent
// DC predictions. Reprice the zero residual without another transform.
static float refine_dc_skip(int x, int y, blk_t *b, float j) {
  const int cx = x/4, cy = y/4, bx = x/32, by = y/32;
  // A corrected reference remains available while its samples are
  // copied. A split or a new non-skip prediction breaks that chain.
  float &reuse = E.dc_reuse[by][bx];
  const float left = x && mi_lvl[cy][cx-1] == 3 ? E.dc_reuse[by][bx-1] : 0;
  const float top = y && mi_lvl[cy-1][cx] == 3 ? E.dc_reuse[by-1][bx] : 0;
  reuse = left + top < 1 ? left + top : 1;
  if (!E.last_sse || b->ymode != DC_PRED || b->uvmode != DC_PRED) return j;
  float fresh = 0;
  for (int i = 0; i < 8; ++i) {
    if (x) fresh += dc_reference(cx-1, cy+i);
    if (y) fresh += dc_reference(cx+i, cy-1);
  }
  fresh /= x && y ? 16 : 8;
  const float weight = fresh > reuse ? fresh : reuse;
  if (!weight) return j;

  int base[3], shift[3]{}, rate[3]{}, gain[3]{}, choices = 0;
  for (int p = 0; p < 3; ++p) {
    base[p] = E.rec[p][y][x];
    int sum = 0;
    for (int r = y+2; r < y+32; r += 4) for (int c = x+2; c < x+32; c += 4)
      sum += E.src[p][r][c] - base[p];
    if (abs(sum) <= 32) continue;
    const int delta = clampi(base[p] + dc_delta(sum < 0 ? -1 : 1, E.dcq, 5), 0, 255) - base[p];
    if (delta * (2*sum - 64*delta) <= 0) continue;
    // Confirm the sampled gain against every source pixel on this plane.
    sum = 0;
    for (int r = y; r < y+32; ++r) for (int c = x; c < x+32; ++c)
      sum += E.src[p][r][c] - base[p];
    gain[p] = delta * (2*sum - 1024*delta);
    if (gain[p] <= 0) continue;
    shift[p] = delta;
    choices |= 1 << p;
    const int pt = p > 0;
    rate[p] = txb_head(p, 5, TX_DCT, DC_PRED, p ? 7 : 0) + eob_cost(5, pt, 1)
            + sym_cost(E.cc.base_eob[3][pt][0], 0) + sym_cost(E.cc.dc_sign[pt][0], delta < 0);
  }
  if (!choices) return j;

  int rgb[3]{};
  float local = 0, repeats = 0;
  for (int dy = 0; dy <= 32 && y+dy < FH; dy += 32) for (int dx = 0; dx <= 32 && x+dx < FW; dx += 32) {
    int matches = 0;
    for (int r = y+dy+4; r < y+dy+32; r += 8) for (int c = x+dx+4; c < x+dx+32; c += 8) {
      int diff = 0;
      for (int p = 0; p < 3; ++p) {
        diff |= E.src[p][r][c] - (base[p] + shift[p]);
        if (!dx && !dy) rgb[p] += E.source_rgba[4*(r*FW+c)+p];
      }
      matches += diff == 0;
    }
    const float fraction = matches / 16.f;
    if (dx || dy) repeats += fraction * fraction;
    else local = fraction;
  }
  reuse *= local;
  // Discount isolated matches. Repeated predictions can affect both
  // outgoing edges. Reserve one squared RGB level for rounding drift.
  const float span = local * repeats * repeats * (weight < .5f ? 2*weight : 1);
  const float before = dc_rgb_error(base[0], base[1], base[2], rgb);
  if (span * (before - 1024.f/3) <= E.lambda * E.dc_trial_bits) return j;
  const int sc = (y && E.mi_skip[cy-1][cx]) + (x && E.mi_skip[cy][cx-1]);
  // Charge the full non-skip syntax for this trial. Do not spend a
  // speculative credit from the skip CDF before it adapts.
  const int header = sym_cost(E.mc.skip[sc], 0);
  float best = 0;
  int pick = 0;
  for (int mask = choices; mask; mask = (mask-1) & choices) {
    const float after = dc_rgb_error(base[0] + (mask & 1 ? shift[0] : 0),
                                     base[1] + (mask & 2 ? shift[1] : 0),
                                     base[2] + (mask & 4 ? shift[2] : 0), rgb);
    int cost = header;
    for (int p = 0; p < 3; ++p)
      cost += mask & (1 << p) ? rate[p] : sym_cost(E.cc.txb_skip[3][p ? 7 : 0], 1);
    const float saving = span * (before - after - 1024.f/3) - E.lambda * (cost / 256.f + E.dc_trial_bits);
    if (saving > best) { best = saving; pick = mask; }
  }
  if (!pick) return j;
  // Return only this block's YUV cost to the partition comparison.
  // The original leaf already paid the three empty transform symbols.
  j += E.lambda * (header - sym_cost(E.mc.skip[sc], 1)) / 256;
  for (int p = 0; p < 3; ++p) if (pick & (1 << p)) {
    j += E.lambda * (rate[p] - sym_cost(E.cc.txb_skip[3][p ? 7 : 0], 1)) / 256 - gain[p];
    qcoef(p, x, y)[0] = shift[p] < 0 ? -1 : 1;
    b->eob[p] = 1;
    for (int r = y; r < y+32; ++r) memset(&E.rec[p][r][x], base[p] + shift[p], 32);
  }
  reuse = local;
  b->skip = 0;
  set_mi(x, y, 32, 0, DC_PRED, 32);
  return j;
}

// Once the partition is final, a flat top or left edge can supply both
// chroma planes for a skipped superblock. V/H with angle delta zero
// copies that pair into all four transforms. This needs no residual.
static void refine_chroma_skip(int x, int y, blk_t *b, const uint8_t *rgba) {
  if (!b->skip || b->pn[1] || b->uvmode != DC_PRED) return;
  const cdf_t *uv = E.mc.uv[0][b->ymode];  // CfL unavailable at 64x64
  float best = 0;
  int best_u = 0, best_v = 0;
  for (int mode = V_PRED; mode <= H_PRED; ++mode) {
    const int xx = x - (mode == H_PRED), yy = y - (mode == V_PRED);
    if (xx < 0 || yy < 0) continue;
    const int u = E.rec[1][yy][xx], v = E.rec[2][yy][xx];
    int changed = 0;
    for (int sub = 0; sub < 4; ++sub) {
      const int sx = x + (sub & 1)*32, sy = y + (sub >> 1)*32;
      if (E.rec[1][sy][sx] != u || E.rec[2][sy][sx] != v) changed |= 1 << sub;
    }
    if (!changed) continue;
    bool uniform = true;
    for (int i = 1; i < 64; ++i) {
      const int r = yy + (mode == H_PRED ? i : 0), c = xx + (mode == V_PRED ? i : 0);
      if (E.rec[1][r][c] != u || E.rec[2][r][c] != v) { uniform = false; break; }
    }
    if (!uniform) continue;

    // Compare sampled RGB errors after compositing. Use the original
    // opacity even where invisible colors were filled from nearby pixels.
    // A one-level chroma shift can change R or B by two and G by
    // one, for five squared RGB levels. Reserve that much for rounding
    // and scale the risk of propagating the remaining chroma error
    // with its squared distance from this candidate.
    float gain = 0;
    for (int sub = 0; sub < 4; ++sub) {
      if (!(changed & (1 << sub))) continue;
      const int sx = x + (sub & 1)*32, sy = y + (sub >> 1)*32;
      const int old_u = E.rec[1][sy][sx], old_v = E.rec[2][sy][sx];
      float delta = 0;
      for (int r = sy+4; r < sy+32; r += 8) for (int c = sx+4; c < sx+32; c += 8) {
        const uint8_t *src = rgba + 4*(r*FW+c);
        const int rgb[3] = {16*src[0], 16*src[1], 16*src[2]};
        const int l = E.rec[0][r][c];
        const float opacity = src[3] / 255.f;
        const int du = u - E.src[1][r][c], dv = v - E.src[2][r][c];
        const float saving = dc_rgb_error(l, old_u, old_v, rgb) - dc_rgb_error(l, u, v, rgb);
        delta += opacity * opacity * (saving - (5 + 5*(du*du + dv*dv)) * (1024.f/3));
      }
      // One mode is shared. Reject a gain that sacrifices a quadrant.
      if (delta < 0) { gain = 0; break; }
      gain += delta / 16;
    }
    if (gain <= 0) continue;
    const int bits = sym_cost(uv, mode) + sym_cost(E.mc.angle_delta[mode-1], 3)
                   - sym_cost(uv, DC_PRED) - sym_cost(E.mc.pal_uv_mode[b->pn[0] > 0], 0);
    gain -= E.lambda * (bits / 256.f + E.dc_trial_bits);
    if (gain > best) { best = gain; b->uvmode = mode; best_u = u; best_v = v; }
  }
  if (best > 0) for (int r = y; r < y+64; ++r) {
    memset(&E.rec[1][r][x], best_u, 64);
    memset(&E.rec[2][r][x], best_v, 64);
  }
}
#endif

static float decide(int x, int y, int lvl);
static float decide_block(int x, int y, int lvl) {
  int n = 4 << lvl, idx = (y / n) * (FW / n) + (x / n);
#ifdef TINY_CPP_FEEDBACK
  if (lvl == 3) E.dc_reuse[y/32][x/32] = 0;
  bool floor_split_bought = false;
  const bool minimum_eight = E.budget_floor &&
      E.quality >= 54 && E.quality <= 66;
#endif
  const int coarse_level = local_trial(PH(ph_part), x, y, lvl, 37) ? 2 : E.settings->cl;
  int try_none = lvl <= E.settings->ml || lvl < coarse_level || coarse_ok(x, y, n);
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
  if (E.lossless) try_none = lvl == 0 || (pal_prep(0, x, y, n) >= 1 && (pnu <= 8 || (E.settings->llr && lvl <= E.settings->llm)));
  if (!E.lossless && try_none && lvl >= E.settings->al && lvl > E.settings->ml && activity(x, y, n) > E.settings->a2 * 16) try_none = 0;
  if (E.settings->rpk > 0 && lvl == 2 && !E.lossless && try_none && lvl > E.settings->ml) {   // ramp skip: no whole-block try on a ramp-heavy 16 px block
    int rc = 0, lo = 255, hi = 0;
    for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) { int cy = (y >> 3) + i, cx = (x >> 3) + j; rc += g_rc8[cy][cx]; lo = g_mn8[cy][cx] < lo ? g_mn8[cy][cx] : lo; hi = g_mx8[cy][cx] > hi ? g_mx8[cy][cx] : hi; }
    rc = rc * 256 / (n * n);
    if (rc >= E.settings->rpk && (hi - lo) * 8 >= E.settings->rpq * E.acq) try_none = 0;
  }
#ifdef TINY_CPP_FEEDBACK
  if (minimum_eight && lvl == 1) try_none = 1;
  // A parent already on the shortlist costs no additional trial.
  const bool keep_parent = (lvl == 1 || lvl == 2) &&
      sample_share(try_none ? E.partition.stop : E.partition.parent, x, y, lvl);
  if (keep_parent || (lvl == 3 && !try_none && sample_share(E.partition.large, x, y, lvl)))
    try_none = 1;
#endif
  float jn = try_none ? (E.lossless ? eval_ll(x, y, lvl) : eval_leaf(x, y, lvl)) : 1e30f;
#ifdef TINY_CPP_FEEDBACK
  // An 8px prediction can still select four 4px luma transforms.
  double split_start = -1;
  if (keep_parent && (lvl == 1 || E.bl[lvl][idx].eob[0] <= dith(E.partition.stop_eob, x, y, lvl))) {
    constexpr double split_work = tuning::photo_split_trial_work;
    if (lvl == 2 && !E.block_work_limited && E.lambda > 0 &&
        E.settings != E.cheap_budget_floor && E.photo_budget.available(split_work) &&
        candidate_affordable(split_work)) {
      // The variation between quadrant means estimates how much luma
      // distortion separate child predictors could remove.
      int sum = 0, squares = 0;
      for (int dy = 0; dy < 16; dy += 8) for (int dx = 0; dx < 16; dx += 8) {
        int error = 0;
        for (int r = dy + 2; r < dy + 8; r += 4) for (int c = dx + 2; c < dx + 8; c += 4)
          error += E.src[0][y + r][x + c] - E.rec[0][y + r][x + c];
        sum += error;
        squares += error * error;
      }
      WK(sad_px, 16);
      const double bits = (4 * squares - sum * sum) / E.lambda;
      if (E.photo_budget.offer(split_work, bits))
        split_start = measured_work(tuning::tile_work_mix);
    }
    if (split_start < 0) {
      E.split[lvl][idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
  if (minimum_eight && lvl == 1 && try_none) {
    const blk_t &parent = E.bl[lvl][idx];
    // When luma already has four separate transforms, preserve a
    // joint chroma palette or CfL predictor over the 8x8 block.
    if (!E.block_work_limited && (parent.pn[0] || parent.pn[1])) {
      // Reserve the scheduled share for the unvisited 8x8 cells in the
      // superblock. Only already-available work can buy the four children.
      const unsigned bx = (x & 63) / 8, by = (y & 63) / 8;
      unsigned order = 0;
      for (unsigned bit = 0; bit < 3; ++bit)
        order |= (((bx >> bit) & 1) | (((by >> bit) & 1) << 1)) << (2 * bit);
      const double reserve = E.superblock_work_allowance * (63 - order) / 64;
      const double trial_work = tuning::operation_work(1152, 640, tuning::tile_work_mix);
      if (measured_work(tuning::tile_work_mix) + reserve + trial_work <= E.block_work_deadline) {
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
      E.split[lvl][idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
#ifdef TINY_CPP_FEEDBACK
  if (split_start < 0)
#endif
  if (lvl <= (E.lossless ? 0 : E.settings->ml)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
#ifdef TINY_CPP_FEEDBACK
  if (lvl == 1 && try_none && !E.mono && E.block_work_limited && E.quality <= 44) {
    // After using the allocation, keep the 8x8 parent while preserving
    // its independently selected split transform.
    E.split[lvl][idx] = 0;
    set_lvl(x, y, n, lvl);
    return jn;
  }
#endif
  // lossless: an 8x8 palette below g_lls bits, or any 8x8 palette when g_llsf and the frame has no smooth ramps (g_llsm), is almost never beaten by four 4x4 blocks: skip the split
  if (E.lossless && lvl == 1 && jn < 1e29f && (jn < E.settings->lls || (E.settings->llsf && !g_llsm))) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  // accurate skip block: stop. Not for palette blocks: a palette is accurate almost by construction but its colour map can
  // cost far more than the split (flat areas with a few stray pixels or faint lines: up to 2x the bytes at equal PSNR).
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought && split_start < 0)
#endif
  if (!E.lossless && try_none) {
    blk_t *bb = &E.bl[lvl][idx];
    if (E.settings->et > 0 && bb->skip && E.last_sse <= E.settings->et && !bb->pn[0] && !bb->pn[1]) {
      E.split[lvl][idx] = 0;
      set_lvl(x, y, n, lvl);
#ifdef TINY_CPP_FEEDBACK
      if (lvl == 3 && E.source_rgba && !E.mono) return refine_dc_skip(x, y, bb, jn);
#endif
      return jn;
    }
  }
#ifdef TINY_CPP_FEEDBACK
  const bool check_palette_rate = try_none && lvl == 2 && E.split_probe_share > 0 &&
      (E.bl[lvl][idx].pn[0] || E.bl[lvl][idx].pn[1]) &&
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
  const int stop_at_eight = !block_local_stop && local_trial(PH(ph_part), x, y, lvl, 43);
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought && split_start < 0)
#endif
  if (!E.lossless && try_none && lvl == (stop_at_eight ? 1 : 2) &&
      (stop_at_eight ? E.settings->smp > -50 : E.settings->sm)) {
    int h = n >> 1; long se = 0, qx = 0; float qmu[4], mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h; long qs = 0; float m = 0;
      for (int r = 0; r < h; r++) for (int c = 0; c < h; c++) {
        int v = E.src[0][oy + r][ox + c]; m += v; var += (float)v * v;
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + c] - E.rec[p][oy + r][ox + c]; qs += d * d; }
      }
      qmu[i] = m / (h * h); mu += m; se += qs; qx = qs > qx ? qs : qx;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    float q = (float)E.acq * (1.0f / 8);
    float f[6] = {se / (q * q * n * n * 3 / 12.0f), (jn - se) / E.lambda / (n * n), activity(x, y, n), se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0, jn};
    static const float wm[7] = {5.9280f, -0.3580f, -0.4645f, 7.2614f, 3.6878f, 0.5922f, -8.4552f},   // fitted on map tiles
                       wp[7] = {-6.2368f, 1.8480f, -0.1794f, 3.5993f, 3.2912f, 0.1435f, -4.1278f};  // fitted on photo tiles
    const float *w = stop_at_eight ? wp : wm;
    float sc = w[6]; for (int i = 0; i < 6; i++) sc += w[i] * 0.6931f * flog2(1 + (f[i] < 0 ? -f[i] : f[i]));
    const float cutoff = stop_at_eight ? E.settings->smp :
                         block_local_stop ? E.settings->smt : E.settings->smt + palette_density() * (E.settings->sml - E.settings->smt);
    if (sc < cutoff && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se, cutoff - sc, f[1])
#endif
    ) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  }
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought && split_start < 0)
#endif
  if (!E.lossless && !stop_at_eight && try_none && lvl >= 1 && lvl <= E.settings->spl && (lvl == 1 ? E.settings->sp8 : E.settings->sp) && (lvl != 2 || !E.settings->sm)) {     // good-enough block: do not search smaller partitions
    long se = 0;
    for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    if ((float)se * 100.0f <= (lvl == 1 ? E.settings->sp8 : E.settings->sp) * q * q * (n * n) * 3 / 12.0f && (E.settings->spm <= 0 || E.last_sse <= E.settings->spm * q) && (E.settings->spa <= 0 || activity(x, y, n) <= E.settings->spa * 16) && (E.settings->spr <= 0 || lvl == 1 || jn - (float)se <= E.settings->spr * E.lambda * (n * n)) && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se)
#endif
    ) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  }
  int pc = part_ctx_dec(x, y, lvl), nsym = lvl == 1 ? 4 : 10;
  sink_t k = {0, 0};
  S(&k, E.mc.partition[pc], 0, nsym);
  jn += E.lambda * k.cost / 256.0f;
#ifdef TINY_CPP_FEEDBACK
  // Search a cheaper set of 8x8 children when a full split trial is
  // too expensive but the parent's cost can still repay a reduced trial.
  if (lvl == 2 && try_none && E.settings == E.cheap_budget_floor &&
      E.split_work_price > 0 && E.lambda > 0) {
    const float full_trial_price = E.split_work_price * E.lambda * (n * n);
    if (jn < full_trial_price) {
      constexpr float cheap_trial_share = 0.25f;
      if (E.split_work_price > tuning::fast_color_trial_price && jn >= cheap_trial_share * full_trial_price) {
        child_search = ChildTransformSearch::CheapPartition;
      } else {
        E.split[lvl][idx] = 0;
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
  const blk_t *parent = &E.bl[lvl][idx];
  if (try_none) {
    for (int p = 0; p < planes; p++) {
      for (int r = 0; r < n; r++) memcpy(&sr[lvl][p][r * n], &E.rec[p][y + r][x], n);
      memcpy(sq[lvl][p], qcoef(p, x, y), n * n * 2);
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      for (int r = 0; r < n; r++) memcpy(&spm[lvl][q][r * n], &E.pm[q][y + r][x], n);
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
  const bool photo_budget_active = E.photo_budget.active;
  if (split_start >= 0) E.photo_budget.active = false;
  if (child_search != ChildTransformSearch::Normal) E.child_transform_search = child_search;
#endif
  for (int i = 0; i < 4; i++) {
#ifndef TINY_DEV
    // The undecided children can only add rate and distortion. The existing
    // rollback below restores the parent if the split has already lost.
    if (try_none && E.lambda >= 0 && js >= jn) break;
#endif
    js += decide(x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
  }
#ifdef TINY_CPP_FEEDBACK
  E.child_transform_search = saved_transform_search;
  E.photo_budget.active = photo_budget_active;
  if (split_start >= 0)
    E.photo_budget.spend(measured_work(tuning::tile_work_mix) - split_start);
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
  if (try_none && jn <= js) {
    E.split[lvl][idx] = 0;
    for (int p = 0; p < planes; p++) {
      for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], &sr[lvl][p][r * n], n);
      memcpy(qcoef(p, x, y), sq[lvl][p], n * n * 2);
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      for (int r = 0; r < n; r++) memcpy(&E.pm[q][y + r][x], &spm[lvl][q][r * n], n);
    set_mi(x, y, n, parent->skip, parent->ymode, parent->txsp ? 4 : n);
    set_lvl(x, y, n, lvl);
    return jn;
  }
  E.split[lvl][idx] = 1;
  return js;
}

#ifdef TINY_CPP_TUNING
static uint32_t search_draw(int x, int y, int lvl) {
  const tuning::BlockKey key{uint32_t(x), uint32_t(y), uint32_t(lvl)};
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
#endif

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix);
#endif

static float decide(int x, int y, int lvl) {
#ifdef TINY_CPP_TUNING
#ifdef TINY_CPP_FEEDBACK
  if (E.alpha_budget_floor && measured_work(tuning::tile_work_mix) >= E.alpha_work_deadline &&
      dith(E.alpha_cutback, x, y, lvl)) {
    const auto *previous = E.settings;
    E.settings = E.alpha_budget_floor;
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
    return cost;
  }
#endif
  if (E.speed_choices) {
    const auto *previous = E.settings;
#ifdef TINY_CPP_FEEDBACK
    const bool previous_limit = E.block_work_limited;
    if (E.budget_floor && E.reserve_candidates) {
      const int end_cell = morton((x & 63) >> 2, (y & 63) >> 2) + (1 << (2 * lvl));
      const double unvisited = (256 - end_cell) / 256.0;
      E.candidate_work_deadline = E.block_work_deadline - 0.38 * E.superblock_work_allowance * unvisited;
      E.block_work_limited = measured_work(tuning::tile_work_mix) >= E.block_work_deadline;
    }
    if (E.budget_floor &&
        (E.block_work_limited || (!E.reserve_candidates &&
         measured_work(tuning::tile_work_mix) >= E.block_work_deadline))) {
      E.block_work_limited = true;
      E.settings = E.cheap_budget_floor && dith(E.lossy_cutback, x, y, lvl)
          ? E.cheap_budget_floor : E.budget_floor;
      const float cost = decide_block(x, y, lvl);
      E.settings = previous;
      if (E.reserve_candidates) E.block_work_limited = previous_limit;
      return cost;
    }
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
    if (E.reserve_candidates) E.block_work_limited = previous_limit;
#endif
    return cost;
  }
#endif
  return decide_block(x, y, lvl);
}

// ================================================================ decision stats (TINY_STATS / TINY_DEV builds only)
// Counts what the write pass actually coded, per frame kind (0 = colour, 1 = alpha). Pure bookkeeping: compiled out of the
// shipped modules, and the bitstream does not depend on it. Field names in order: tiny_stats_names() (comma-separated).
#ifdef TINY_STATS
#ifdef TINY_CPP_TUNING
#define TS_QUOTA X(luma_quota_spent) X(luma_quota_trials) X(photo_trial_work) X(photo_trials)
#else
#define TS_QUOTA
#endif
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
static uint8_t w_skip[MI][MI], w_ymode[MI][MI], w_tx[MI][MI];
static uint8_t w_aec[3][MI], w_lec[3][MI];       // above / left entropy contexts per 4-px cell

static void write_block(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2, idx = (y / n) * (FW / n) + (x / n), x4 = x >> 2, y4 = y >> 2, u = n >> 2;
  blk_t *b = &E.bl[lvl][idx];
  sink_t k = {rc, 0};
  int sc = (y > 0 ? w_skip[y4 - 1][x4] : 0) + (x > 0 ? w_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], b->skip, 2);
  if (g_dq_pending) {   // delta_qindex: the first block of a superblock (none when that block is a skipped 64x64)
    g_dq_pending = 0;
    if (!(lvl == 4 && b->skip)) {
      int d = g_dq_sb - g_dq_cur, a = d < 0 ? -d : d; g_dq_cur = g_dq_sb;
      S(&k, g_dq_cdf, a < 3 ? a : 3, 4);
      if (a >= 3) { int v = a - 1, rb = 31 - __builtin_clz(v); for (int i = 2; i >= 0; i--) BIT(&k, (rb - 1) >> i & 1); for (int i = rb - 1; i >= 0; i--) BIT(&k, v >> i & 1); }
      if (a) BIT(&k, d < 0);
    }
  }
  int am = y > 0 ? w_ymode[y4 - 1][x4] : DC_PRED, lm = x > 0 ? w_ymode[y4][x4 - 1] : DC_PRED;
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], b->ymode, 13);
  if (n >= 8 && is_directional(b->ymode)) S(&k, E.mc.angle_delta[b->ymode - 1], b->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;   // lossless 4:4:4: CfL only where the chroma residual is 4x4
  if (!E.mono) S(&k, E.mc.uv[cfl_ok][b->ymode], b->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && b->uvmode == UV_CFL) {
    int js = b->cfl_js, su = (js + 1) / 3, sv = (js + 1) % 3;
    S(&k, E.mc.cfl_sign, js, 8);
    if (su) S(&k, E.mc.cfl_alpha[js + 1 - 3], b->cfl_idx >> 4, 16);
    if (sv) S(&k, E.mc.cfl_alpha[sv * 3 + su - 3], b->cfl_idx & 15, 16);
  }
  if (!E.mono && n >= 8 && is_directional(b->uvmode)) S(&k, E.mc.angle_delta[b->uvmode - 1], b->uad + 3, 7);
  pal_info(&k, w_lvl, x, y, n, b);
  fi_syntax(&k, n, b);
  pal_maps(&k, x, y, n, b);
  tx_depth_sym(&k, w_tx, x, y, n, b->txsp);
  if (!b->skip) {
    for (int p = 0; p < (E.mono ? 1 : 3); p++) {
      if (E.lossless && n > 4) {           // lossless palette block with residual: 4x4 WHT blocks in raster order
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int cx = x4 + c4, cy = y4 + r4;
          const int16_t *lev = qcoef(p, cx * 4, cy * 4);
          int eob = wht_eob(lev);
          uint8_t *a = &w_aec[p][cx], *l = &w_lec[p][cy];
          int sa = *a >> 3, sl = *l >> 3, dcs = (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
          int top = *a & 7, left = *l & 7;
          int sctx = p ? 10 + (*a != 0) + (*l != 0) : txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left];   // chroma: block larger than its transform
          int cul = code_txb(&k, p, 2, lev, eob, TX_DCT, b->ymode, sctx, dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          *a = cul; *l = cul;
        }
        continue;
      }
      if (p == 0 && b->txsp) {                        // luma of an 8x8 block as four 4x4 transform blocks (raster order)
        for (int i = 0; i < 4; i++) {
          int cx = x4 + (i & 1), cy = y4 + (i >> 1);
          uint8_t *a = &w_aec[0][cx], *l = &w_lec[0][cy];
          int sa = *a >> 3, sl = *l >> 3, dcs = (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
          int top = *a & 7, left = *l & 7;
          int cul = code_txb(&k, 0, 2, qcoef(0, cx * 4, cy * 4), b->eob4[i], b->tt4[i], b->ymode, txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left], dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          *a = cul; *l = cul;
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
      int cul = code_txb(&k, p, lg, lev, b->eob[p], p == 0 ? b->txtype : E.lossless ? TX_DCT : uv_txtype(b->uvmode, lg), b->ymode, sctx, dctx);
      for (int i = 0; i < u; i++) { a[i] = cul; l[i] = cul; }
    }
  } else {
    for (int p = 0; p < 3; p++) for (int i = 0; i < u; i++) { w_aec[p][x4 + i] = 0; w_lec[p][y4 + i] = 0; }
  }
#ifdef TINY_STATS
  ts_block(b, lvl);
#endif
  for (int r = 0; r < u; r++) for (int c = 0; c < u; c++) { w_lvl[y4 + r][x4 + c] = lvl; w_skip[y4 + r][x4 + c] = b->skip; w_ymode[y4 + r][x4 + c] = b->ymode; w_tx[y4 + r][x4 + c] = b->txsp ? 4 : n; }
}

static void write_tree(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, idx = (y / n) * (FW / n) + (x / n);
  if (lvl == 0) { write_block(rc, x, y, 0); return; }
  int x4 = x >> 2, y4 = y >> 2;
  int ab = y > 0 && w_lvl[y4 - 1][x4] < lvl, lf = x > 0 && w_lvl[y4][x4 - 1] < lvl;
  int pc = (lvl - 1) * 4 + lf * 2 + ab;
  int sp = E.split[lvl][idx];
  sink_t k = {rc, 0};
  S(&k, E.mc.partition[pc], sp ? 3 : 0, lvl == 1 ? 4 : 10);
  if (!sp) { write_block(rc, x, y, lvl); return; }
  int h = n >> 1;
  for (int i = 0; i < 4; i++) write_tree(rc, x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
}

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix) {
#ifdef TINY_STATS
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

// Encodes E.src[0..2] (4:4:4, 256x256) into an OBU stream. Returns size.
static long encode_frame(int alpha, int identity, int quality, uint8_t **out,
                         const tiny_settings *settings, const double *speed,
                         int color_filter_adjustment, double alpha_work, double *frame_work, const uint8_t *rgba_alpha,
                         const uint8_t *source_rgba, unsigned hidden_tail) {
  E.settings = settings ? settings : &base_settings;
#ifdef TINY_CPP_TUNING
  E.speed_choices = NULL;
  E.cfl_dc_trial_share = float(tuning::Ramp{1, 0, {44, 60}}(quality));
#ifdef TINY_CPP_FEEDBACK
  E.cfl_weight = E.cfl_ac_price = 0;
  target.weight = 0;
  E.dc_budget = {};
  E.partition = {};
  E.photo_budget = {};
  E.edge_share = -1; E.sparse = 0;
  E.budget_floor = nullptr;
  E.cheap_budget_floor = nullptr;
  E.alpha_budget_floor = nullptr;
  E.spare_parent_trials = 0;
  E.transform_setup_cost = 0;
  E.tiny_transform_setup_cost = 0;
  E.reserve_candidates = false;
  E.chroma_rate_increase = 0;
  E.block_work_limited = false;
#endif
#else
  (void)speed;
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
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_STATS)
  sample_work = coding_work = 0;
  prefix_rdoq_work = 0;
  transform_calls = tiny_transform_calls = 0;
#endif
#ifdef TINY_CPP_FEEDBACK
  const double initial_work = frame_work ? measured_work(tuning::tile_work_mix) : 0;
#else
  (void)alpha_work;
  (void)frame_work;
  (void)rgba_alpha;
  (void)hidden_tail;
#endif
  WK(frames, 1);
  // alpha: monochrome frame, lossless at quality 100 (default), else lossy through the normal search with the two absent
  // chroma planes held at 128, so every chroma candidate codes nothing and costs nothing (no chroma syntax is written).
  E.aux = alpha; E.lossless = quality >= 100; E.quality = quality;   // colour: lossless needs the identity matrix (tiny_encode_rgba)
  E.grey = 1;   // grey colour frame (R = G = B: both chroma planes exactly 128): DC chroma is exact, other chroma modes cannot win
  if (!alpha) for (int p = 1; p < 3 && E.grey; p++) for (int r = 0; r < FH && E.grey; r++) for (int c = 0; c < FW; c++) if (E.src[p][r][c] != 128) { E.grey = 0; break; }
  E.mono = alpha || (!identity && E.settings->gmono && E.grey);
  if (E.mono && !E.lossless) for (int p = 1; p < 3; p++) { memset(E.src[p], 128, sizeof E.src[p]); memset(E.rec[p], 128, sizeof E.rec[p]); }
  int q = ((100 - quality) * 63 + 50) / 100;
  E.qidx = E.lossless ? 0 : quantizer_to_qindex(q) > 1 ? quantizer_to_qindex(q) : 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
  E.dcq = dc_q[E.qidx]; E.acq = ac_q[E.qidx];
  E.uv_ac_delta = 0; E.uv_acq = E.acq;
  E.lambda = E.lossless ? 1.0f : 0.0286f * E.dcq * E.dcq * E.settings->lam;      // SSE per bit
  memset(w_aec, 0, sizeof w_aec); memset(w_lec, 0, sizeof w_lec); memset(w_skip, 0, sizeof w_skip); memset(w_ymode, 0, sizeof w_ymode); memset(w_tx, 0, sizeof w_tx); memset(E.mi_tx, 0, sizeof E.mi_tx);
  memset(w_lvl, 0, sizeof w_lvl); memset(E.mi_skip, 0, sizeof E.mi_skip); memset(E.mi_ymode, 0, sizeof E.mi_ymode);
  int bucket = E.qidx <= 20 ? 0 : E.qidx <= 60 ? 1 : E.qidx <= 120 ? 2 : 3;
  memcpy(&E.mc, &def_mc, sizeof E.mc);
  g_fion = 0;
  g_llsm = 0;
  if (E.lossless) {   // filter intra only on frames with enough smooth, non-flat 4x4 blocks (hillshade-like alpha);
    int ns = 0, nb = 0;       // elsewhere its per-block flag costs time and saves nothing
    for (int y = 4; y < FH; y += 4) for (int x = 4; x < FW; x += 4, nb++) {
      int mx = 0;
      for (int r = -1; r < 4; r++) for (int c = -1; c < 4; c++) {
        int v = E.src[0][y + r][x + c];
        if (c < 3) { int d = abs(E.src[0][y + r][x + c + 1] - v); if (d > mx) mx = d; }
        if (r < 3) { int d = abs(E.src[0][y + r + 1][x + c] - v); if (d > mx) mx = d; }
      }
      ns += mx > 0 && mx < E.settings->fis;
    }
    g_llsm = ns * 1000 >= nb * E.settings->fif; g_fion = E.settings->fi && g_llsm;
  }
  { static const cdf_t fi0[4] = {28147, 24902, 20360, 10425}, fim0[6] = {23819, 19992, 15557, 3210, 0, 0};   // libaom defaults
    for (int i = 0; i < 4; i++) { E.fi_cdf[i][0] = fi0[i]; E.fi_cdf[i][1] = E.fi_cdf[i][2] = 0; } memcpy(E.fim_cdf, fim0, sizeof fim0); }
  memcpy(&E.cc, &def_cc[bucket], sizeof E.cc);
  bytes_t o = {0};
  g_photo = 0; g_lowcol = 0;
#ifdef TINY_STATS
  memset(tiny_st[alpha], 0, sizeof tiny_st[alpha]);
#endif
  int nu = 0;
#ifdef TINY_CPP_FEEDBACK
  const float frame_lambda = E.lambda;
  const bool local_content = speed && !E.lossless && !alpha;
  tuning::LocalContent content[(FW / 64) * (FH / 64)];
  double edge_share = 0;
  if (local_content) {
    tuning::measure_content(E.src, content);
    // Only the two syntax flags below need a shared decision. Never feed
    // this average back into prediction, palette or partition search.
    for (const auto &cell : content) edge_share += cell.prediction_share();
    edge_share /= (FW / 64) * (FH / 64);
  } else
#endif
  if (!alpha && (E.settings->photo || E.settings->ief == 2)) {      // count distinct colours: maps have a few thousand, photographs tens of thousands
    static uint8_t seen[1 << 17]; memset(seen, 0, sizeof seen);
    for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
      unsigned h = ((unsigned)E.src[0][r][c] * 0x9E3779B1u ^ (unsigned)E.src[1][r][c] * 0x85EBCA6Bu ^ (unsigned)E.src[2][r][c] * 0xC2B2AE35u) >> 15;
      if (!seen[h]) { seen[h] = 1; nu++; }
    }
    // Greyscale tiles have at most 256 colours, so the colour count cannot tell a scanned / shaded relief from a flat map:
    // there, photo coding when the luma has many soft steps (1..3 levels) between neighbours. Fitted on forced photo / map
    // encodes of 1016 tiles (cartography decides): chroma deviation < g_gcd, soft-step share > g_gsoft.
    int gphoto = 0; long cd = 0;
    for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) cd += abs(E.src[1][r][c] - 128) + abs(E.src[2][r][c] - 128);
    if (E.settings->gsoft > 0) {
      long soft = 0;
      if (cd < (long)(E.settings->gcd * FW * FH)) {
        for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
          if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
          if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
        }
        gphoto = soft > (long)(E.settings->gsoft * 2 * FW * (FH - 1));
      }
    }
    // Aerial photographs of forest, fields, snow or water can have fewer colours than the photo threshold, yet code far
    // better as photos (-11 % at equal PSNR at effort 0, -37 % at effort 2). Unlike maps of the same colour count they have
    // almost no exactly equal neighbours (maps: flat fills; aerial: sensor and JPEG noise) and almost no steps of 48+ luma
    // levels (maps: lines, text, outlines). Both shares are needed: shaded-relief maps have few hard steps but many flat runs,
    // scanned maps few flat runs but many hard steps. Fitted on 1016 tiles: no map tile has both shares below 1.38x the thresholds (nearest: shaded glacier on IGN Plan,
    // 0.21 flat), aerial tiles are at <= 0.11 flat (one at 0.16), <= 0.04 hard steps.
    int aphoto = 0;
    if (E.settings->photo && E.settings->afl > 0 && !gphoto && nu > E.settings->anu && nu <= E.settings->photo && cd >= (long)(E.settings->gcd * FW * FH)) {
      long flat = 0, big = 0, np = 2L * FW * (FH - 1), fl = (long)(E.settings->afl * np), bg = (long)(E.settings->abg * np);
      for (int r = 0; r < FH && flat < fl && big < bg; r++) for (int c = 0; c < FW; c++) {   // stops as soon as either share is too high (maps: within a few rows)
        if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
        if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
      }
      aphoto = flat < fl && big < bg;
#ifdef TINY_DEV
      if (E.settings->slog == 2) fprintf(stderr, "AER %d %.4f %.4f %.3f %d\n", nu, (float)flat / np, (float)big / np, (float)cd / (FW * FH), aphoto);
#endif
    }
#ifdef TINY_STATS
    tiny_st[0][TS_gphoto] = gphoto; tiny_st[0][TS_ncolours] = nu;
#endif
    if (E.settings->photo) {
      g_photo = nu > E.settings->photo || gphoto || aphoto;
      g_lowcol = nu <= 300;                 // palette-quantised source (e.g. OpenTopoMap): fewer palette candidates are enough
    }
    nu = gphoto || aphoto ? 1 << 30 : nu;   // greyscale and low-colour aerial photo tiles also get the intra edge filter
  }
#ifdef TINY_CPP_TUNING
  tuning::SearchSettings choices;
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
    E.settings = &choices.values[0];
    if (choices.count) E.speed_choices = &choices;
  }
#endif
#ifdef TINY_CPP_FEEDBACK
  const bool tile_budget = work_feedback_mode == tuning::WorkFeedbackMode::TileBudget;
  const double feedback_strength = speed ? tuning::Ramp{0, 1, {0.52, 0.56}}(feedback_speed) : 0;
  const double lossy_price = speed && tile_budget && !E.lossless && !E.aux
      ? tuning::lossy_search.at(*speed).price : 0;
  E.lossy_cutback = float(tuning::lossy_cutback_share(lossy_price));
  const bool use_feedback = work_feedback_mode != tuning::WorkFeedbackMode::Off &&
                            !E.lossless && !E.aux && feedback_strength > 0 &&
                            (*speed < 1 || E.lossy_cutback > 0);
  const auto feedback_work_mix = tile_budget ? tuning::tile_work_mix : tuning::portable_work_mix;
  constexpr unsigned superblocks = (FW / 64) * (FH / 64);
  static_assert(superblocks >= 4);
  const double requested_speed = use_feedback ? *speed : 1;
  const double lower_quality = tuning::Ramp{1, 0, {40, 60}}(E.quality);
  const double transform_setup_share = use_feedback && tile_budget
      ? tuning::Ramp{0, 1, {46, 56}}(E.quality) * tuning::Ramp{1, 0, {64, 74}}(E.quality)
      : 0;
  const double low_quality_parent_share = tuning::Ramp{1, 0, {44, 56}}(E.quality);
  const double high_quality_parent_share = tuning::Ramp{0, 1, {66, 78}}(E.quality);
  const double low_quality_trials = E.quality < 47 ? 4 : 2;
  const double spare_parents = low_quality_trials * low_quality_parent_share + 2 * high_quality_parent_share +
                                3 * transform_setup_share;
  const unsigned parent_trial_limit = unsigned(feedback_strength * spare_parents + 0.5);
  E.transform_setup_cost = unsigned(256 * feedback_strength * transform_setup_share + 0.5);
  E.tiny_transform_setup_cost = unsigned(64 * feedback_strength * lower_quality + 0.5);
  E.reserve_candidates = E.quality >= 76;
  constexpr int mid_quality_chroma_ac_offset = 8;
  constexpr int high_quality_chroma_ac_offset = 8;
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
  E.child_transform_search = ChildTransformSearch::Normal;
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
  double coherent_filter_strength = 0;
  if (use_feedback && tile_budget && !E.mono && transform_setup_share > 0) {
    unsigned strong_chroma = 0;
    for (int y = 1; y < FH; y += 4) for (int x = 1; x < FW; x += 4) {
      const int u = E.src[1][y][x], v = E.src[2][y][x];
      strong_chroma += abs(E.src[1][y][x + 1] - u) + abs(E.src[2][y][x + 1] - v) > 24;
      strong_chroma += abs(E.src[1][y + 1][x] - u) + abs(E.src[2][y + 1][x] - v) > 24;
    }
    // Transfer optional work around a fixed chroma-edge density.
    // This uses source samples and the existing logarithmic work scale.
    const double share = double(strong_chroma) / (2 * (FW / 4) * (FH / 4));
    const double transfer = (share - 1.0 / 24) * 12 * transform_setup_share;
    const double bounded = transfer < -0.20 ? -0.20 : transfer > 0.25 ? 0.25 : transfer;
    const double extra = tuning::exp2_delta((1 - requested_speed) * tuning::speed_log_span) - 1;
    budget_speed = 1 - tuning::cost_log2(1 + extra * (1 + feedback_strength * bounded)) / tuning::speed_log_span;
  }
  if (use_feedback && tile_budget && E.quality > 66) {
    // Reserve additional search for coherent fills and edges, where
    // another partition or predictor may replace substantial residual.
    unsigned flat = 0, small_edges = 0, strong_edges = 0;
    for (int y = 1; y < FH; y += 4) for (int x = 1; x < FW; x += 4) {
      const int v = E.src[0][y][x];
      const int dx = abs(v - E.src[0][y][x - 1]);
      const int dy = abs(v - E.src[0][y - 1][x]);
      const int edge = dx > dy ? dx : dy;
      flat += edge == 0;
      small_edges += edge > 3 && edge < 20;
      strong_edges += edge >= 28;
    }
    constexpr double sample_count = (FW / 4) * (FH / 4);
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
  tuning::WorkFeedback feedback(superblocks, requested_speed);
  const auto color_budget = tuning::fast_color_budget(alpha_work, E.lossy_cutback, lossy_price);
  // The stock search saturates at high effort. Cap the work transfer
  // near that end so credit cannot grow without corresponding savings.
  const double photo_trial_credit = speed && local_content
      ? tuning::photo_reinvestment * color_budget.reference_work / superblocks *
          tuning::work_multiplier(feedback_speed > .45 ? feedback_speed : .45)
      : 0;
  const double photo_price = photo_trial_credit > 0 ? tuning::lossy_search.at(feedback_speed).price : 0;
  const double photo_trial_price = tuning::photo_marginal_price(photo_price, feedback_speed);
  E.source_rgba = local_content ? source_rgba : nullptr;
  E.dc_trial_bits = float(photo_trial_price * tuning::operation_work(256, 0, tuning::tile_work_mix));
  E.palette_search_share = color_budget.palette_search_share;
  E.split_work_price = color_budget.split_work_price;
  tuning::TileWorkFeedback tile_feedback(superblocks, budget_speed, color_budget.reference_work);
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
  int header_preference = g_photo;
  int edge_filter = !alpha && nu > E.settings->iefc;
#ifdef TINY_CPP_FEEDBACK
  if (local_content) {
    header_preference = edge_share > .5;
    edge_filter = edge_share > .5;
  }
#endif
  g_txsel = !E.lossless && (E.settings->txs == 2 || (E.settings->txs == 1 && header_preference) || (E.settings->txs == 3 && !header_preference));
#ifdef TINY_CPP_TUNING
  if (!E.lossless)
    for (unsigned i = 1; i <= choices.count; ++i)
      if (transform_split_enabled(choices.values[i].txs, header_preference)) g_txsel = 1;
#endif
#ifdef TINY_CPP_FEEDBACK
  // With the full coefficient adjustment, keep the original frame syntax
  // unless the lower-quality split probe needs it enabled.
  if (use_feedback && (coefficient_search < 1 || E.split_probe_share > 0)) g_txsel = 1;
#endif
  g_ief_on = E.lossless ? 0 : E.settings->ief == 2 ? edge_filter : E.settings->ief;   // lossless 4x4 prediction does not model the edge filter
  seq_header(&o, FW, FH, E.mono, identity);
  // Post-filter strengths fade out at high quality, where the quantiser keeps the detail they would smooth (CDEF sweep on
  // 26 tiles, PSNR + glyph + ringing: primary strength helps up to ~q60 and hurts from ~q80, secondary up to ~q80).
  int fq = E.settings->fq ? E.quality : 0;
  int pri_s = fq <= 75 ? 6 : fq <= 80 ? 3 : 0;   // sixths of the base strength (kept up to q75: less ringing there)
  int sec_m = fq <= 80 ? 3 : fq <= 85 ? 2 : fq <= 90 ? 1 : 0, lf_s = fq <= 80 ? 6 : fq <= 90 ? 3 : 0;
  fhdr_t f = {.qidx = E.qidx, .lf0 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .lf1 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .sct = 1, .cdef_y_pri = (PH(ph_cdef) ? E.settings->pyp : E.settings->ypri) * pri_s / 6, .cdef_y_sec = ((PH(ph_cdef) ? E.settings->pys : E.settings->ysec) < sec_m ? (PH(ph_cdef) ? E.settings->pys : E.settings->ysec) : sec_m), .cdef_uv_pri = (PH(ph_cdef) ? E.settings->puvp : E.settings->uvpri) * pri_s / 6, .cdef_uv_sec = ((PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) < sec_m ? (PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) : sec_m), .txsel = g_txsel, .dq = E.settings->aq > 0 && !E.lossless && E.qidx > 0};
  f.lf_uv = f.lf0;
#ifdef TINY_CPP_FEEDBACK
  int visibility_qdelta[superblocks]{};
  const bool opacity_aq = alpha_work > 0 && rgba_alpha && E.split_work_price > tuning::fast_color_trial_price && E.qidx > 0;
  if (opacity_aq) {
    // Compositing onto a fixed background scales color squared error by
    // alpha squared. Sample that weight per superblock to allocate bits.
    float visibility[superblocks], mean = 0;
    unsigned sb = 0;
    for (int y = 0; y < FH; y += 64) for (int x = 0; x < FW; x += 64) {
      unsigned sum = 0;
      for (int r = y; r < y + 64; r += 4) for (int c = x; c < x + 64; c += 4) {
        const unsigned alpha = rgba_alpha[4 * (r * FW + c) + 3];
        sum += alpha * alpha;
      }
      visibility[sb] = sum * (1.0f / (256 * 255 * 255));
      mean += visibility[sb++];
    }
    mean /= superblocks;
    for (unsigned i = 0; i < superblocks; ++i) {
      const float delta = 15 * flog2((mean + .15f) / (visibility[i] + .15f));
      visibility_qdelta[i] = clampi((int)(delta + (delta >= 0 ? .5f : -.5f)), -14, 24);
    }
    f.dq = true;
  }
  if (!local_content && E.budget_floor) {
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
#endif
#ifdef TINY_CPP_TUNING
  if (!local_content && best_mix.tuned_share > 0) {
    const int target = 4 * lf_s / 6;
    const auto level = [&](int stock) {
      return int(stock + best_mix.tuned_share * (target - stock) + 0.5);
    };
    f.lf0 = level(f.lf0);
    f.lf1 = level(f.lf1);
    f.lf_uv = level(f.lf_uv);
  }
#endif
#ifdef TINY_CPP_FEEDBACK
  if (local_content) {
    // One AV1 filter preset for the frame. Blend continuous local targets
    // before quantizing any strength or damping field.
    const auto edge = tuning::edge_filters(E.qidx, feedback_strength, best_mix.tuned_share);
    tuning::FilterTargets sum{};
    // Flat regions contribute less evidence for the frame-wide filter.
    double weight = 0;
    for (const auto &cell : content) {
      weight += cell.filter_weight();
      sum.add(edge, tuning::gradient_filters(E.qidx, cell.texture), cell);
    }
    const auto level = [weight](double value) { return int(value / weight + .5); };
    f.lf0 = f.lf1 = level(sum.loop);
    f.lf_uv = level(sum.chroma_loop);
    f.cdef_y_pri = level(sum.primary);
    f.cdef_uv_pri = level(sum.chroma_primary);
    f.cdef_y_sec = level(sum.secondary);
    f.cdef_uv_sec = level(sum.chroma_secondary);
    f.damping_minus_3 = level(sum.damping_minus_3);
  }
#endif
#ifdef TINY_STATS
  { int *st = tiny_st[alpha]; st[TS_qidx] = E.qidx; st[TS_photo] = g_photo; st[TS_lowcol] = g_lowcol; st[TS_ief] = g_ief_on; st[TS_txsel] = g_txsel;
    int w = E.qidx > 0, wc = w && !E.mono;   // the loop filter / CDEF levels the frame header actually carries
    st[TS_lf0] = w * f.lf0; st[TS_lf1] = w * f.lf1; st[TS_cdef_y_pri] = w * f.cdef_y_pri; st[TS_cdef_y_sec] = w * f.cdef_y_sec; st[TS_cdef_uv_pri] = wc * f.cdef_uv_pri; st[TS_cdef_uv_sec] = wc * f.cdef_uv_sec; }
#endif
  bitw_t b = {0};
  f.uv_ac_delta = E.uv_ac_delta;
  frame_header(&b, &f, E.mono);
  bits_align(&b);
  rc_t rc; rc_init(&rc);
#ifdef TINY_TRACE
  trace_f = fopen("/tmp/enc_trace.txt", "w");
#endif
  memset(mi_lvl, 0xff, sizeof mi_lvl);
  g_dq_cur = E.qidx; g_dq_pending = 0;
  { static const cdf_t dq0[5] = {4608, 648, 91, 0, 0}; memcpy(g_dq_cdf, dq0, sizeof dq0); }
  int use_ramp = E.settings->rpk > 0;
#ifdef TINY_CPP_TUNING
  if (speed) {
    for (unsigned i = 1; i <= choices.count; ++i) use_ramp |= choices.values[i].rpk > 0;
    use_ramp = !E.lossless && use_ramp;
  }
#endif
#ifdef TINY_CPP_FEEDBACK
  if (use_feedback) use_ramp = 1;
#endif
  if (use_ramp) ramp_prep();
#ifdef TINY_CPP_FEEDBACK
  double extra_work_shares[superblocks];
  double allotted_extra_shares = 0;
  if (use_feedback && tile_budget) {
    // Reuse the ramp prepass's per-cell luma ranges. Cap each cell's
    // contribution so a few extreme ranges cannot dominate the allocation.
    const unsigned range_cap = 4 * (E.acq / 8 + 1);
    unsigned scores[superblocks], low = 0, high = 0, sum = 0;
    for (unsigned i = 0; i < superblocks; ++i) {
      const unsigned bx = (i % (FW / 64)) * 8, by = (i / (FW / 64)) * 8;
      unsigned score = 0;
      for (unsigned r = by; r < by + 8; ++r) for (unsigned c = bx; c < bx + 8; ++c) {
        const unsigned range = g_mx8[r][c] - g_mn8[r][c];
        score += range < range_cap ? range : range_cap;
      }
      if (i == 0 || score < low) low = score;
      if (score > high) high = score;
      scores[i] = score;
      sum += score;
    }
    const double mean = double(sum) / superblocks;
    const double tilt = 0.3 / (high - low + 64);
    for (unsigned i = 0; i < superblocks; ++i)
      extra_work_shares[i] = 1 + tilt * (scores[i] - mean);
  }
  E.luma_quota = {};
  if (speed && !E.lossless && !E.aux) E.luma_quota.budget = luma_trial_quota;
#endif
#ifdef TINY_CPP_FEEDBACK
  tiny_settings alpha_budget_floor;
  E.alpha_cutback = speed && tile_budget && E.aux && E.lossless
      ? float(tuning::search_cutback_share(true, *speed)) : 0;
  if (E.alpha_cutback > 0) {
    alpha_budget_floor = *E.settings;
    alpha_budget_floor.llm = 1;
    alpha_budget_floor.llk = 1;
    alpha_budget_floor.llt = frame_work ? 1 : 2;
    E.alpha_budget_floor = &alpha_budget_floor;
  }
  const double alpha_work_start = E.alpha_budget_floor ? measured_work(tuning::tile_work_mix) : 0;
  const double alpha_work_budget = tuning::alpha_search_budget(E.alpha_cutback, frame_work != NULL);
  const double frame_work_start = E.budget_floor ? measured_work(feedback_work_mix) : 0;
  const double base_block_work = color_budget.reference_work / superblocks;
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
  for (int sy = 0; sy < FH; sy += 64) for (int sx = 0; sx < FW; sx += 64) {
#ifdef TINY_CPP_FEEDBACK
    if (E.luma_quota.budget) E.luma_quota.next_superblock((FW / 64) * (FH / 64));
    const unsigned index = (sy / 64) * (FW / 64) + sx / 64;
    // A fully transparent suffix with lossless alpha has zero visible
    // distortion. No subsequent visible block can use its reconstruction.
    if (index >= superblocks - hidden_tail) {
      E.split[4][index] = 0;
      blk_t &block = E.bl[4][index];
      block = {};
      block.skip = 1;
      write_tree(&rc, sx, sy, 4);
      continue;
    }
    if (E.alpha_budget_floor)
      E.alpha_work_deadline = alpha_work_start + alpha_work_budget * (index + 1) / superblocks;
#if !defined(TINY_STATS)
    if ((low_quality_probe || mid_quality_probe) && index == 2) {
      const double planned = base_block_work * (index + target_extra * allotted_extra_shares);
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
    const double refinement_share = local_content
        ? tuning::Ramp{0, 1, {.50, .85}}(content[index].gradient_weight) : 0;
    const double transfer = E.budget_floor ? refinement_share * feedback_strength : 0;
    double start_work = 0;
    if (use_feedback) {
      local_choices.count = 0;
      double local_speed;
      if (tile_budget) {
        const double share = extra_work_shares[index] * available_budget;
        local_speed = tile_feedback.speed(index, share, allotted_extra_shares - index);
        allotted_extra_shares += share;
      } else {
        local_speed = feedback.speed(index);
      }
      if (feedback_strength < 1)
        local_speed = requested_speed + feedback_strength * (local_speed - requested_speed);
      // Use part of the stock search budget for local refinement trials.
      // The requested deadline continues to price both kinds of work.
      local_choices.prepare(local_base, tuning::search_allocation(
          false, local_speed + (best_mix.stock_speed - requested_speed) + (.008 - .002 * E.lossy_cutback) * transfer));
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
        const double last_share = extra_work_shares[index] * available_budget;
        const double planned = base_block_work *
            (index + target_extra * (allotted_extra_shares - last_share));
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
        const double share = extra_work_shares[index] * available_budget;
        const double local_limit = start_work + base_block_work * (1 + deadline_extra * share);
        E.superblock_work_allowance = base_block_work * (1 + deadline_extra * share);
        const double cumulative_limit = frame_work_start +
            base_block_work * (index + 1 + deadline_extra * allotted_extra_shares);
        E.block_work_deadline = block_rate_feedback == 1 ? local_limit : cumulative_limit;
        if (feedback_strength < 1)
          E.block_work_deadline += tuning::lossy_tile_budget_reference * (1 - feedback_strength) / feedback_strength;
        E.block_work_limited = false;
        // Spend an undershoot on up to two low-gradient parent trials.
        E.spare_parent_trials = local_speed + 0.01 < requested_speed ? parent_trial_limit : 0;
      }
    }
#endif
    if (sx == 0) { memset(w_lec, 0, sizeof w_lec); }
    int qs = E.qidx;
    bool superblock_quantizer = false;
#ifdef TINY_CPP_FEEDBACK
    if (opacity_aq) {
      qs = clampi(E.qidx + visibility_qdelta[index], 1, 255);
      superblock_quantizer = true;
    } else
#endif
    if (E.settings->aq > 0 && !E.lossless) {   // smooth gradients band and block visibly at the error a busy block hides: spend more bits there
      int ns = 0, nb = 0;
      for (int by = sy; by < sy + 64 && by < FH; by += 8) for (int bx = sx; bx < sx + 64 && bx < FW; bx += 8, nb++) {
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
#ifdef TINY_CPP_FEEDBACK
    if (local_content) {
      const auto &cell = content[index];
      E.edge_share = cell.prediction_share();
      E.partition = tuning::partition_search(cell, qs, feedback_speed, photo_price);
      E.cfl_weight = float(cell.chroma_cost() * tuning::Ramp{0, 1, {112, 185}}(qs));
      E.cfl_ac_price = cell.cfl_ac_price(qs);
      if (E.source_rgba && !E.grey) {
        // Skip the RGB reads when even 64 supporting samples give zero weight.
        const float share = cell.precision_share(qs, 64) > 0
            ? cell.precision_share(qs, TransformTarget::fine_chroma(sx, sy)) : 0;
        target.prepare(sx, sy, share);
      }
      // Only the fine-scale DC shortcut can draw on the work saved by
      // deferring chroma edge preparation. Cap carry at two superblocks.
      E.dc_budget.next_superblock(photo_trial_credit,
          E.cfl_ac_price / tuning::LocalContent::ac_scale, photo_trial_price);
      // The local rate adjustment replaces the fast-path charge where
      // both would otherwise reward the same large prediction.
      const float residual_rate = .40f * E.partition.stop * E.partition.stop +
          float((.20 - .15 * E.lossy_cutback) * transfer * (1 - E.partition.stop));
      // Start from the frame or AQ value so the adjustment never accumulates.
      E.lambda = (superblock_quantizer ? E.lambda : frame_lambda) * (1 + .55f * cell.pressure + residual_rate);
      E.sparse = cell.sparse;
      E.palette_skip = E.edge_share + (1 - E.edge_share) * .65f * cell.pressure;
      const double trial_share = refinement_share * E.partition.stop + (1 - E.partition.stop) * transfer;
      if (trial_share > 0 || E.photo_budget.active)
        E.photo_budget.next_superblock(photo_trial_credit, trial_share, photo_trial_price);
    }
#endif
    if (E.settings->rq > 0) eob_tab_init();
    else rdoq_tables_ready = 0;
    decide(sx, sy, 4);
#ifdef TINY_CPP_FEEDBACK
    if (local_content && !E.grey && E.source_rgba && !E.split[4][index])
      refine_chroma_skip(sx, sy, &E.bl[4][index], rgba_alpha ? rgba_alpha : E.source_rgba);
#endif
    write_tree(&rc, sx, sy, 4);
#ifdef TINY_CPP_FEEDBACK
    if (use_feedback) {
      const double work = measured_work(feedback_work_mix) - start_work;
      if (tile_budget) tile_feedback.observe(work);
      else feedback.observe(index, work);
    }
#endif
  }
  rc_finish(&rc);
  const size_t payload_size = b.b.n + rc.n;
  obu_header(&o, 6, payload_size);
  const size_t frame_size = o.n + payload_size;
  uint8_t *frame = (uint8_t *)realloc(o.buf, frame_size);
  if (frame) {
    memcpy(frame + o.n, b.b.buf, b.b.n);
    // Resolve the range-coder carry into the final frame payload.
    rc_copy(&rc, frame + o.n + b.b.n);
    o.n = frame_size;
  } else {
    free(o.buf);
    o.n = 0;
  }
  free(b.b.buf);
  free(rc.pre);
#ifdef TINY_STATS
  tiny_st[alpha][TS_bytes] = (int)o.n;
#ifdef TINY_CPP_TUNING
  tiny_st[alpha][TS_luma_quota_spent] = E.luma_quota.spent;
  tiny_st[alpha][TS_luma_quota_trials] = E.luma_quota.trials;
  tiny_st[alpha][TS_photo_trial_work] = int(E.photo_budget.spent + E.dc_budget.spent);
  tiny_st[alpha][TS_photo_trials] = E.photo_budget.trials + E.dc_budget.trials;
#endif
#endif
#ifdef TINY_CPP_FEEDBACK
  if (frame_work) *frame_work = measured_work(tuning::tile_work_mix) - initial_work;
#endif
  *out = frame;
  E.settings = NULL;
#ifdef TINY_CPP_TUNING
  E.speed_choices = NULL;
#endif
  return frame ? (long)o.n : -1;
}

long tiny_encode_settings(int alpha, int quality, uint8_t **out, const tiny_settings *settings) {
  return encode_frame(alpha, 0, quality, out, settings, NULL, 0, 0, NULL, NULL, NULL, 0);
}

#ifdef TINY_CPP_TUNING
int tiny_share_alpha_budget(double speed) {
  return work_feedback_mode == tuning::WorkFeedbackMode::TileBudget &&
         block_rate_feedback && tuning::search_cutback_share(false, speed) > 0;
}

long tiny_encode_search(int alpha, int quality, uint8_t **out, const double *speed,
                        double *frame_work) {
  return encode_frame(alpha, 0, quality, out, NULL, speed, 0, 0, frame_work, NULL, NULL, 0);
}
#endif

long tiny_encode(int alpha, int quality, uint8_t **out) {
  return tiny_encode_settings(alpha, quality, out, NULL);
}

long tiny_encode_planes(int quality, uint8_t **out) { return tiny_encode(0, quality, out); }
int tiny_mono(void) { return E.mono; }
void tiny_grey_mono(int on) { base_settings.gmono = on; }   // last encode was monochrome (alpha, or a grey colour frame with gmono)

#ifndef TINY_CPP_TUNING
// Effort presets (native sweep, equal-PSNR size vs 0 = old best; see RESULTS.md).
//  0 = best: full partition search (defaults; a32 = 0 skips the forced 32x32 try, dr = 3 keeps more directional modes).
//  1 = balanced: stop splitting blocks that are already good enough (sp 20) and, from 16x16 up, cheap (spr 0.75 bits/pixel), one SAD-ranked mode, no identity/exact-rate refinement.
//  16x16 blocks (tiers 1-2) stop by a learned score (g_sm): predicted split gain per search time from error, rate, activity, error imbalance and quadrant structure.
//  2 = fast: same with a looser stop (sp 40). 3 = ultra (see tiny_effort). Photo tiles are barely affected (the early stop is for palette-style maps only).
//  The 4x4-transform split of 8x8 blocks tries the winning mode plus 2 (effort 0) / 1 (effort >= 1) open-loop ranked modes.
//  All tiers: rdoq (rq = lambda scale, 0 = off; qr 0.55 rounding before it, 0.42 without), eob trim over up to rqe = 8 non-zero levels,
//  whole-block drop at <= rqz = 2 (BD-rate -1..-2.2 %, +15..40 % time).
//  All tiers: exact colour-map rate for palette candidates (pf 0; the estimate was off 2-3x on large sparse / busy maps) and
//  coarse blocks tried up to pnu = 16 distinct luma values (anti-aliased lines on palette-quantised maps). Directional chroma
//  (uvd) in all tiers; the fast tier screens it per block (uvr 0.2, uve 4: from 475k logged candidates and a 72-tile
//  interleaved sweep it keeps the whole size gain, -0.95%, at +5.4% time instead of +8.6%; in tiers 0-1 the screen saved
//  ~1% time for +0.3% size, so they keep the loose 0.5 screen). Gating pnu to low-colour tiles: no measurable time saving.
static void set_effort(tiny_settings *settings, int e) {
  settings->llt = e >= 2 ? 2 : e >= 1 ? 3 : 4;   // lossless 4x4: exactly costed intra modes (279 alpha tiles: +0.15 / +0.05 / +0.02 % bytes, -21 / -19 / -16 % time)
  settings->uvp = 0; settings->pscr = 0; settings->ucs = 0; settings->cfr = 1; settings->pit = 5;
  settings->pld = e >= 1 ? 1 : 0;   // palette ladder {exact, 4, 8} (26 profile tiles: fast -4.4 % time +0.08 % bytes, balanced -4.3 % / +0.12 %, best -2.9 % / +0.10 %: below best's own time/size slope)
  settings->fi = 1; settings->fik = e >= 2 ? 1 : 3 - e;   // filter intra modes tried on smooth lossless 4x4 (fi_ord); hillshade alpha k 1/2/3: -1.5/-2.0/-2.3 % bytes, +6..9/+11..12/+13..17 % time
  settings->gdr = e >= 2 ? 12 : e >= 1 ? 15 : 20;   // lossless 4x4: skip the H / V mode family when one gradient is > g_gdr/10 x the other (hillshade alpha: -3 / -5 / -7 % time, +0.00 / +0.03 / +0.12 % bytes)
  settings->rq = 0.8f; settings->qr = 0.55f; settings->rqe = 8; settings->rqz = 2; settings->pf = 0; settings->pnu = 16; settings->uvd = 1; settings->uvr = e >= 2 ? 0.2f : 0.5f; settings->uve = e >= 2 ? 4 : 0; settings->pnl = 0;
  settings->dr = 3; settings->a32 = 0; settings->sp = 0; settings->sp8 = 40; settings->k = 2; settings->ts = 1; settings->txk = 3; settings->px = 1; settings->cs = 1; settings->et = 1; settings->rng = 8; settings->adst = 1; settings->txs = 2; settings->spr = 0; settings->sm = 0; settings->smp = -99;   // effort 0: no learned stop on photo tiles either (= the static defaults the best build always shipped with)
  if (e >= 1) { settings->dr = 2; settings->k = 1; settings->txk = 2; settings->ts = 0; settings->px = 0; settings->cs = 0; settings->et = 2; settings->rng = 24; settings->adst = 0; settings->sp8 = 100; settings->sp = e >= 2 ? 40 : 20; settings->sm = 1; settings->smt = e >= 2 ? -1.55f : -3.1f; settings->sml = e >= 2 ? -2.3f : -3.1f; settings->smp = e >= 2 ? -1.1f : -1.5f; /* thresholds chosen with the full metric set (ringing, text, stray) at equal size */ if (e >= 2) settings->txs = 3; else settings->spr = 0.75f; }
  // 3 = ultra (fast plus: chroma palette only on luma-palette blocks, no 4x4 transform split, no directional chroma, loosest
  // learned stop, palette and DC-chroma screens). 26 profile tiles vs fast: -32 % time (cost model), +4.0 % bytes at equal PSNR.
  settings->rpk = e >= 3 ? 102 : 0; settings->rpq = 2.0f;
  if (e >= 3) { settings->uvp = 1; settings->txs = 0; settings->uvd = 0; settings->smt = settings->sml = settings->smp = 0; settings->pscr = 1; settings->ucs = 90; settings->cfr = 0; settings->pit = 2; }   // cfr 0 + pit 2: -3.1 % time, +0.0 % bytes
}

void tiny_effort(int e) { set_effort(&base_settings, e); }
#endif

// ================================================================ public API
uint8_t *tiny_plane(int p) { return &E.src[p][0][0]; }
static inline int clamp8(int v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
static int g_ident;
int tiny_ident(void) { return g_ident; }   // 1: the last colour frame used the identity matrix (G, B, R planes)
// RGBA (opaque assumed) -> BT.601 full-range YCbCr 4:4:4, then encode. Quality 100 is lossless: colour tiles use the
// identity matrix (Y = G, Cb = B, Cr = R, exact), grey tiles (R = G = B) the BT.601 planes (Y = grey, chroma 128, exact).
static long encode_rgba(const uint8_t *rgba, int quality, uint8_t **out,
                        const tiny_settings *settings, const double *speed, int color_filter_adjustment, double alpha_work,
                        const uint8_t *rgba_alpha, unsigned hidden_tail) {
  int grey = 1;
  if (quality >= 100)
    for (int i = 0; i < FW * FH && grey; i++) grey = rgba[4 * i] == rgba[4 * i + 1] && rgba[4 * i] == rgba[4 * i + 2];
  g_ident = quality >= 100 && !grey;
  if (g_ident) {
    for (int y = 0; y < FH; y++) for (int x = 0; x < FW; x++) { const uint8_t *p = rgba + 4 * (y * FW + x); E.src[0][y][x] = p[1]; E.src[1][y][x] = p[2]; E.src[2][y][x] = p[0]; }
    return encode_frame(0, g_ident, quality, out, settings, speed, color_filter_adjustment, alpha_work, NULL, rgba_alpha, rgba, hidden_tail);
  }
#ifdef __wasm_simd128__
  const v128_t byte_mask = wasm_i32x4_splat(255);
  const v128_t rounding = wasm_i32x4_splat(32768);
  const v128_t chroma_center = wasm_i32x4_splat(128);
  uint8_t *dst_y = (uint8_t *)&E.src[0];
  uint8_t *dst_u = (uint8_t *)&E.src[1];
  uint8_t *dst_v = (uint8_t *)&E.src[2];
  // Each lane holds one RGBA pixel. Keep the scalar BT.601 coefficients,
  // rounding and clipping in the same integer domains.
  for (unsigned i = 0; i < FW * FH; i += 4) {
    const v128_t pixels = wasm_v128_load(rgba + 4 * i);
    const v128_t red = wasm_v128_and(pixels, byte_mask);
    const v128_t green = wasm_v128_and(wasm_u32x4_shr(pixels, 8), byte_mask);
    const v128_t blue = wasm_v128_and(wasm_u32x4_shr(pixels, 16), byte_mask);
    const v128_t red_green_y = wasm_i32x4_add(wasm_i32x4_mul(red, wasm_i32x4_splat(19595)),
                                             wasm_i32x4_mul(green, wasm_i32x4_splat(38470)));
    const v128_t red_green_u = wasm_i32x4_add(wasm_i32x4_mul(red, wasm_i32x4_splat(-11059)),
                                             wasm_i32x4_mul(green, wasm_i32x4_splat(-21709)));
    const v128_t red_green_v = wasm_i32x4_add(wasm_i32x4_shl(red, 15),
                                             wasm_i32x4_mul(green, wasm_i32x4_splat(-27439)));
    const v128_t y = wasm_i32x4_shr(wasm_i32x4_add(red_green_y,
        wasm_i32x4_add(wasm_i32x4_mul(blue, wasm_i32x4_splat(7471)), rounding)), 16);
    const v128_t u = wasm_i32x4_add(chroma_center, wasm_i32x4_shr(wasm_i32x4_add(red_green_u,
        wasm_i32x4_add(wasm_i32x4_shl(blue, 15), rounding)), 16));
    const v128_t v = wasm_i32x4_add(chroma_center, wasm_i32x4_shr(wasm_i32x4_add(red_green_v,
        wasm_i32x4_add(wasm_i32x4_mul(blue, wasm_i32x4_splat(-5329)), rounding)), 16));
    const v128_t yu = wasm_i16x8_narrow_i32x4(y, u);
    const v128_t vv = wasm_i16x8_narrow_i32x4(v, v);
    const v128_t samples = wasm_u8x16_narrow_i16x8(yu, vv);
    wasm_v128_store32_lane(dst_y + i, samples, 0);
    wasm_v128_store32_lane(dst_u + i, samples, 1);
    wasm_v128_store32_lane(dst_v + i, samples, 2);
  }
#else
  for (int y = 0; y < FH; y++) for (int x = 0; x < FW; x++) {
    const uint8_t *p = rgba + 4 * (y * FW + x);
    int r = p[0], g = p[1], bl = p[2];
    E.src[0][y][x] = clamp8((19595 * r + 38470 * g + 7471 * bl + 32768) >> 16);
    E.src[1][y][x] = clamp8(((-11059 * r - 21709 * g + 32768 * bl + 32768) >> 16) + 128);
    E.src[2][y][x] = clamp8(((32768 * r - 27439 * g - 5329 * bl + 32768) >> 16) + 128);
  }
#endif
  return encode_frame(0, 0, quality, out, settings, speed, color_filter_adjustment, alpha_work, NULL, rgba_alpha, rgba, hidden_tail);
}
long tiny_encode_rgba_settings(const uint8_t *rgba, int quality, uint8_t **out, const tiny_settings *settings) {
  return encode_rgba(rgba, quality, out, settings, NULL, 0, 0, NULL, 0);
}
#ifdef TINY_CPP_TUNING
long tiny_encode_rgba_search(const uint8_t *rgba, int quality, uint8_t **out,
                             const double *speed, int color_filter_adjustment, double alpha_work,
                             const uint8_t *rgba_alpha, unsigned hidden_tail) {
  return encode_rgba(rgba, quality, out, NULL, speed, color_filter_adjustment, alpha_work, rgba_alpha, hidden_tail);
}
#endif
long tiny_encode_rgba(const uint8_t *rgba, int quality, uint8_t **out) {
  return tiny_encode_rgba_settings(rgba, quality, out, NULL);
}
#ifdef TINY_DEV
#include <stdio.h>
void tiny_dump_recon(const char *path) {
  FILE *f = fopen(path, "wb");
  for (int p = 0; p < 3; p++) fwrite(E.rec[p], 1, FW * FH, f);
  fclose(f);
}
void tiny_print_gains(void) { for (int t = 0; t < 4; t++) printf("n=%d gain_dct=%f gain_id=%f\n", 4 << t, gain_dct[t], gain_id[t]); printf("dcq=%d acq=%d lambda=%f qidx=%d\n", E.dcq, E.acq, E.lambda, E.qidx); }
#endif
