// Tiny single-purpose AV1 intra-frame encoder (still pictures, 8-bit, 4:4:4 / monochrome).
// SPDX-License-Identifier: BSD-2-Clause
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include "ctx.h"
#include "defaults.h"
#include "av1.h"

// ---------------------------------------------------------------- bit writer / range coder
typedef struct { uint8_t *buf; size_t n, cap; } bytes_t;
static void bput(bytes_t *b, int v) {
  if (b->n == b->cap) { b->cap = b->cap ? b->cap * 2 : 4096; b->buf = realloc(b->buf, b->cap); }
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
  if (r->n == r->cap) { r->cap = r->cap ? r->cap * 2 : 4096; r->pre = realloc(r->pre, r->cap * 2); }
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
  uint8_t *o = malloc(r->n + 1);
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

static void seq_header(bytes_t *out, int w, int h, int mono) {
  bitw_t b = {0};
  bits(&b, mono ? 0 : 1, 3); bits(&b, 1, 1); bits(&b, 1, 1); bits(&b, 0, 5);   // profile, still, reduced, level
  bits(&b, 7, 4); bits(&b, 7, 4); bits(&b, w - 1, 8); bits(&b, h - 1, 8);
  bits(&b, 0, 1); bits(&b, 0, 1); bits(&b, 0, 1);           // 128 SB, filter intra, intra edge filter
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

typedef struct { int qidx, lf0, lf1, sct, cdef_y_pri, cdef_y_sec, cdef_uv_pri, cdef_uv_sec; } fhdr_t;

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
  if (f->qidx > 0) bits(b, 0, 1);      // delta_q_present
  if (f->qidx > 0) {                   // not coded-lossless
    bits(b, f->lf0, 6); bits(b, f->lf1, 6);
    if (!mono && (f->lf0 || f->lf1)) { bits(b, f->lf0, 6); bits(b, f->lf0, 6); }
    bits(b, 0, 3); bits(b, 0, 1);      // sharpness, delta enabled
    bits(b, 0, 2); bits(b, 0, 2);      // cdef damping-3, cdef_bits
    bits(b, f->cdef_y_pri, 4); bits(b, f->cdef_y_sec, 2);
    if (!mono) { bits(b, f->cdef_uv_pri, 4); bits(b, f->cdef_uv_sec, 2); }
    bits(b, 0, 1);                     // tx_mode_select = 0 (largest)
  }
  bits(b, 0, 1);                       // reduced_tx_set
}

// One encoded still image -> low-overhead OBU stream (sequence header + frame), no temporal delimiter.
long tiny_encode_flat(int w, int h, int qidx, uint8_t **out) {
  bytes_t o = {0};
  seq_header(&o, w, h, 0);
  fhdr_t f = {.qidx = qidx};
  bitw_t b = {0};
  frame_header(&b, &f, 0);
  bits_align(&b);
  ModeCtx *mc = malloc(sizeof *mc);
  memcpy(mc, def_mode, sizeof *mc);
  rc_t rc; rc_init(&rc);
  int sbs = (w + 63) / 64, sbr = (h + 63) / 64;
  uint8_t above_part[64] = {0}, left_part[64] = {0};  // partition ctx per 4px (unused here: all 64x64)
  (void)above_part; (void)left_part;
  for (int sy = 0; sy < sbr; sy++) for (int sx = 0; sx < sbs; sx++) {
    // partition ctx for a 64x64 block: bsl=3 -> 12 + left*2 + above, with above/left = bit 3 of ctx arrays (all 0)
    put(&rc, mc->partition[12], 0, 10);
    int sctx = (sx > 0) + (sy > 0);                 // above/left skip flags (all 1)
    put(&rc, mc->skip[sctx], 1, 2);
    put(&rc, mc->kf_y[0][0], 0, 13);                // DC_PRED
    put(&rc, mc->uv[0][0], 0, 13);                  // UV_DC (cfl not allowed at 64x64)
  }
  uint8_t *tile; size_t tn = rc_done(&rc, &tile);
  for (size_t i = 0; i < tn; i++) bput(&b.b, tile[i]);
  obu(&o, 6, b.b.buf, b.b.n);
  free(b.b.buf); free(tile); free(mc); free(rc.pre);
  *out = o.buf;
  return (long)o.n;
}
