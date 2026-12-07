// Tiny single-purpose AV1 intra-frame encoder (still pictures, 8-bit, 4:4:4 / monochrome).
// SPDX-License-Identifier: BSD-2-Clause
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "av1.h"
#ifdef TINY_CPP_TUNING
#include "search_tune.hpp"
#endif
#if defined(TINY_DEV) && !defined(TINY_STATS)
#define TINY_STATS                         // dev builds carry the decision stats and per-tool switches
#endif
// Work counters (TINY_STATS builds only; WK() compiles to nothing in the shipped modules): calls / pixels / operations of the
// hot kernels, summed over the frames of one encode (colour + alpha). A deterministic, load-independent measure of how much
// work an encode did; bench/logcost.py fits native instruction counts (callgrind Ir) to them (bench/cost_model.json).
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
  X(txb_cost) X(txb_coef) X(rc_sym) X(br)
#define X(n) WK_##n,
enum { WK_FIELDS WK_N };
#undef X
static uint64_t tiny_wk[WK_N];
#define WK(f, v) (tiny_wk[WK_##f] += (uint64_t)(v))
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
  static const cdf_t half[3] = {16384, 0, 0};
  rc_sym(r, bit, half, 2);
}
static size_t rc_done(rc_t *r, uint8_t **out) {
  uint32_t m = 0x3FFF, l = r->low;
  uint32_t e = ((l + m) & ~m) | (m + 1);
  int c = r->cnt, s = c + 10;
  if (s > 0) {
    uint32_t n = ((uint32_t)1 << (c + 16)) - 1;
    do { rc_out(r, e >> (c + 16)); e &= n; s -= 8; c -= 8; n >>= 8; } while (s > 0);
  }
  uint8_t *o = (uint8_t *)malloc(r->n + 1);
  unsigned carry = 0;
  for (size_t i = r->n; i-- > 0;) { carry += r->pre[i]; o[i] = (uint8_t)carry; carry >>= 8; }
  *out = o;
  return r->n;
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
static void obu(bytes_t *out, int type, const uint8_t *p, size_t n) {
  bput(out, type << 3 | 2);
  size_t v = n;
  do { int b = v & 0x7f; v >>= 7; bput(out, b | (v ? 0x80 : 0)); } while (v);
  for (size_t i = 0; i < n; i++) bput(out, p[i]);
}

// enable_intra_edge_filter: 0 off, 1 on, 2 auto = on for photographic colour tiles (> g_iefc distinct colours; it costs
// bytes on line-art maps, whose sharp edges the smoothing blurs). g_ief_on is the per-stream decision (sequence header
// bit + the matching edge filter / upsampling in prediction).
static int g_ief = 2, g_iefc = 11000, g_ief_on;
static int g_fi = 1, g_fion, g_llsm, g_fis = 16, g_fif = 250, g_fik = 3, g_gdr = 20;   // g_fik: filter intra modes tried, first 1..5 entries of fi_ord (Paeth, DC, then ranked)
// filter intra in lossless (alpha) frames, on smooth non-flat 4x4 blocks below step g_fis, in frames where those are >= g_fif per mille of the blocks; on in this frame
static void seq_header(bytes_t *out, int w, int h, int mono) {
  bitw_t b = {0};
  bits(&b, mono ? 0 : 1, 3); bits(&b, 1, 1); bits(&b, 1, 1); bits(&b, 0, 5);   // profile, still, reduced, level
  bits(&b, 7, 4); bits(&b, 7, 4); bits(&b, w - 1, 8); bits(&b, h - 1, 8);
  bits(&b, 0, 1); bits(&b, g_fion, 1); bits(&b, g_ief_on, 1);    // 128 SB, filter intra, intra edge filter
  bits(&b, 0, 1); bits(&b, 1, 1); bits(&b, 0, 1);           // superres, cdef, restoration
  bits(&b, 0, 1);                                           // high_bitdepth
  if (mono) bits(&b, 1, 1);                                 // mono_chrome (profile 0 only)
  bits(&b, 1, 1); bits(&b, 1, 8); bits(&b, 13, 8); bits(&b, mono ? 2 : 6, 8);  // colour description
  bits(&b, 1, 1);                                           // full range
  if (!mono) bits(&b, 0, 1);                                // separate_uv_delta_q
  bits(&b, 0, 1);                                           // film grain
  bits_trailing(&b);
  obu(out, 1, b.b.buf, b.b.n);
  free(b.b.buf);
}

typedef struct { int qidx, lf0, lf1, sct, cdef_y_pri, cdef_y_sec, cdef_uv_pri, cdef_uv_sec, txsel, dq; } fhdr_t;

static void frame_header(bitw_t *b, const fhdr_t *f, int mono) {
  bits(b, 0, 1);                       // disable_cdf_update
  bits(b, f->sct, 1);                  // allow_screen_content_tools
  if (f->sct) bits(b, 0, 1);           // force_integer_mv
  bits(b, 0, 1);                       // render_and_frame_size_different
  if (f->sct) bits(b, 0, 1);           // allow_intrabc
  bits(b, 1, 1); bits(b, 0, 1); bits(b, 0, 1);  // uniform tiles, no col / row split
  bits(b, f->qidx, 8);
  bits(b, 0, 1);                       // DeltaQYDc
  if (!mono) { bits(b, 0, 1); bits(b, 0, 1); }   // DeltaQUDc, DeltaQUAc
  bits(b, 0, 1);                       // using_qmatrix
  bits(b, 0, 1);                       // segmentation
  if (f->qidx > 0) bits(b, f->dq, 1);  // delta_q_present
  if (f->qidx > 0 && f->dq) { bits(b, 0, 2); bits(b, 0, 1); }   // delta_q_res 0 (steps of 1), delta_lf_present 0
  if (f->qidx > 0) {                   // not coded-lossless
    bits(b, f->lf0, 6); bits(b, f->lf1, 6);
    if (!mono && (f->lf0 || f->lf1)) { bits(b, f->lf0, 6); bits(b, f->lf0, 6); }
    bits(b, 0, 3); bits(b, 0, 1);      // sharpness, delta enabled
    bits(b, 0, 2); bits(b, 0, 2);      // cdef damping-3, cdef_bits
    bits(b, f->cdef_y_pri, 4); bits(b, f->cdef_y_sec, 2);
    if (!mono) { bits(b, f->cdef_uv_pri, 4); bits(b, f->cdef_uv_sec, 2); }
    bits(b, f->txsel, 1);              // tx_mode_select (0: largest transform per block, 1: per-block tx_depth)
  }
  bits(b, 0, 1);                       // reduced_tx_set
}

