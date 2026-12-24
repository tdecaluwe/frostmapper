// ================================================================ 64x64 blocks with a residual (three-price colour frames)
// Everything behind the one call search_whole64(), so that it can be loaded later: without it such blocks are predicted only.
// The rest of the encoder needs to know no more than how to write them (code_coefficients(), write_block()).
// Luma is one 64-point transform of which the 32x32 low-frequency corner is coded, in the layout of a 32x32 one: horizontal
// frequency * 32 + vertical frequency. Chroma transforms end at 32x32: four a plane, two in 4:2:2, one in 4:2:0.
#include "large_cdfs.h"
LEE_FN(64, 6, 32, TINY_WASM_SIZE __attribute__((noinline)))
constexpr float gain_dct64 = 2;   // the inverse returns half of the orthonormal coefficient, and a quantiser step counts a quarter

// Work, in units of three_price_work.inc. The kernels here are counted by the call, and what shared code counts in a block of
// this size is corrected: `share` 32nds of what was counted since `start`, and `units`. From the modelled time of each step
// (28 tiles, crops of 10 clips) at 10.5 ns a unit, what the rest of the encoder takes.
static TINY_WASM_SIZE void recount(uint64_t start, int share, int units) { tp_work = start + ((tp_work - start) * unsigned(share) >> 5) + (uint64_t(units) << 12); }

static TINY_WASM_SIZE TINY_WASM_NOINLINE void fdct64(const float *res, float *coef) {
  alignas(16) static float tmp[64 * 32];
  static v4 in[64], out[64];
  constexpr float dc = 0.125f, ac = 0.1767767f;   // orthonormal
  rect_work(620);
  for (int r = 0; r < 64; r += 4) {
    for (int i = 0; i < 64; i += 4) {
      const v4 a = *(const v4fu *)(res + r * 64 + i), b = *(const v4fu *)(res + r * 64 + 64 + i);
      const v4 c = *(const v4fu *)(res + r * 64 + 128 + i), d = *(const v4fu *)(res + r * 64 + 192 + i);
      TR4(a, b, c, d, in[i], in[i + 1], in[i + 2], in[i + 3])
    }
    lee4_64(in, out);
    for (int k = 0; k < 32; k += 4) {
      const v4 a = out[k] * (k ? ac : dc), b = out[k + 1] * ac, c = out[k + 2] * ac, d = out[k + 3] * ac;
      v4 q[4];
      TR4(a, b, c, d, q[0], q[1], q[2], q[3])
      for (int j = 0; j < 4; ++j) *(v4fu *)(tmp + (r + j) * 32 + k) = q[j];
    }
  }
  for (int k = 0; k < 32; k += 4) {
    for (int r = 0; r < 64; ++r) in[r] = *(const v4fu *)(tmp + r * 32 + k);
    lee4_64(in, out);
    for (int l = 0; l < 32; l += 4) {
      const v4 a = out[l] * ((l ? ac : dc) * gain_dct64), b = out[l + 1] * (ac * gain_dct64), c = out[l + 2] * (ac * gain_dct64), d = out[l + 3] * (ac * gain_dct64);
      v4 q[4];
      TR4(a, b, c, d, q[0], q[1], q[2], q[3])
      for (int j = 0; j < 4; ++j) *(v4fu *)(coef + (k + j) * 32 + l) = q[j];
    }
  }
}

// Four 64-point inverse transforms of which only the first 32 inputs are not zero. The even inputs go through the 32-point
// one, as in the decoder; the odd ones through the butterflies of the AV1 specification (7.13.2.3).
static TINY_WASM_SIZE TINY_WASM_NOINLINE void v_idct64(const v4i *in, v4i *out) {
  v4i even[32], odd[32], half[32];
  const auto reverse = [](int bits, int v) { int r = 0; while (bits--) { r = r << 1 | (v & 1); v >>= 1; } return r; };
  const auto rotate = [&](int a, int b, int angle, bool swap) {   // places 32 to 63 of the specification
    v4i &p = odd[a - 32], &q = odd[b - 32];
    const int c = cos_idx(angle), s = cos_idx(angle - 64);
    const v4i vc = {c, c, c, c}, vs = {s, s, s, s}, x = p, y = q;
    (swap ? q : p) = hb4(vc, x, -vs, y, 12);
    (swap ? p : q) = hb4(vs, x, vc, y, 12);
  };
  const auto sum = [&](int a, int b, bool swap) {
    v4i &p = odd[(swap ? b : a) - 32], &q = odd[(swap ? a : b) - 32];
    const v4i x = p, y = q;
    p = x + y; q = x - y;
  };
  const v4i none = {0, 0, 0, 0};
  for (int i = 0; i < 16; ++i) { even[i] = in[2 * i]; even[16 + i] = none; }
  v_idct32(even, half);
  for (int i = 0; i < 32; ++i) { const int k = 2 * reverse(5, i) + 1; odd[i] = k < 32 ? in[k] : none; }
  for (int i = 0; i < 16; ++i) rotate(32 + i, 63 - i, 63 - 4 * reverse(4, i), false);
  for (int i = 0; i < 16; ++i) sum(32 + 2 * i, 33 + 2 * i, i & 1);
  for (int i = 0; i < 4; ++i) for (int j = 0; j < 2; ++j) rotate(62 - 4 * i - j, 33 + 4 * i + j, 60 - 16 * reverse(2, i) + 64 * j, true);
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 2; ++j) sum(32 + 4 * i + j, 35 + 4 * i - j, i & 1);
  for (int i = 0; i < 2; ++i) for (int j = 0; j < 4; ++j) rotate(61 - 8 * i - j, 34 + 8 * i + j, 56 - 32 * i + (j >> 1) * 64, true);
  for (int i = 0; i < 4; ++i) for (int j = 0; j < 4; ++j) sum(32 + 8 * i + j, 39 + 8 * i - j, i & 1);
  for (int i = 0; i < 8; ++i) rotate(59 - i, 36 + i, i < 4 ? 48 : 112, true);
  for (int i = 0; i < 8; ++i) { sum(32 + i, 47 - i, false); sum(48 + i, 63 - i, true); }
  for (int i = 0; i < 8; ++i) rotate(55 - i, 40 + i, 32, true);
  for (int i = 0; i < 32; ++i) { out[i] = half[i] + odd[31 - i]; out[63 - i] = half[i] - odd[31 - i]; }
}

static TINY_WASM_SIZE void dequant_recon64(const int16_t *lev, uint8_t *dst, int stride) {
  static v4i between[64][8];
  v4i in[32], out[64];
  int filled = 0;
  const v4i two = {2, 2, 2, 2};
  for (int g = 0; g < 8; ++g) {
    v4i any = {0, 0, 0, 0};
    for (int c = 0; c < 32; ++c) {
      v4i v;
      for (int i = 0; i < 4; ++i) { const int at = c * 32 + 4 * g + i; v[i] = lev[at] ? dequant_sparse_level(lev[at], at ? E.acq : E.dcq, 2) : 0; }
      in[c] = v; any |= v;
    }
    if (!(any[0] | any[1] | any[2] | any[3])) { for (auto &column : between) column[g] = any; continue; }
    ++filled;
    v_idct64(in, out);
    for (int c = 0; c < 64; ++c) between[c][g] = vclamp((out[c] + two) >> 2, -32768, 32767);
  }
  rect_work(530 + 100 * filled);
  for (int c = 0; c < 64; c += 4) {
    for (int g = 0; g < 8; ++g) {
      v4 q[4];
      TR4(v4(between[c][g]), v4(between[c + 1][g]), v4(between[c + 2][g]), v4(between[c + 3][g]), q[0], q[1], q[2], q[3])   // same bits
      for (int i = 0; i < 4; ++i) in[4 * g + i] = v4i(q[i]);
    }
    v_idct64(in, out);
    for (int r = 0; r < 64; ++r) add_row4(dst + r * stride + c, out[r]);
  }
}


// 64x32 and 32x64. With a side of 64 the 32 lowest frequencies along it are kept: coef[k * min(h, 32) + l]. 8 x an orthonormal one.
static TINY_WASM_SIZE TINY_WASM_NOINLINE void rect_forward64(const float *res, int lw, int lh, float *coef) {
  const int w = 1 << lw, h = 1 << lh;
  static float rows[64 * 32]; v4 in[64], out[64];
  constexpr float dc = 0.125f, ac = 0.1767767f;
  for (int r = 0; r < h; r += 4) {
    for (int i = 0; i < w; ++i) in[i] = (v4){res[r * w + i], res[(r + 1) * w + i], res[(r + 2) * w + i], res[(r + 3) * w + i]};
    (w == 64 ? lee4_64 : lee4_32)(in, out);
    for (int k = 0; k < 32; ++k) for (int j = 0; j < 4; ++j) rows[(r + j) * 32 + k] = out[k][j] * (w == 64 ? k ? ac : dc : lee_scale[3][k]);
  }
  for (int k = 0; k < 32; k += 4) {
    for (int r = 0; r < h; ++r) in[r] = *(const v4fu *)(rows + r * 32 + k);
    (h == 64 ? lee4_64 : lee4_32)(in, out);
    for (int l = 0; l < 32; ++l) for (int j = 0; j < 4; ++j) coef[(k + j) * 32 + l] = 8 * out[l][j] * (h == 64 ? l ? ac : dc : lee_scale[3][l]);
  }
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void rect_inverse64(const int16_t *lev, int lw, int lh, int dc_q, int ac_q, uint8_t *dst, int stride) {
  const int w = 1 << lw, h = 1 << lh, groups = h >> 2;
  WK(itx_px, w * h);
  v4i half[RECT_AREA / 4] = {}, in[64] = {}, out[64];   // half[c * groups + g]: column c of rows 4g to 4g + 3
  for (int g = 0; g < 8; ++g) {
    for (int c = 0; c < 32; ++c) {
      for (int i = 0; i < 4; ++i) { const int at = c * 32 + 4 * g + i; in[c][i] = dequant_sparse_level(lev[at], at ? ac_q : dc_q, 2); }
      in[c] = (vclamp(in[c], -32768, 32767) * 2896 + 2048) >> 12;   // sides of 2:1 scale by 1 / sqrt 2
    }
    (w == 64 ? (vf1d)v_idct64 : v_idct_f[3])(in, out);
    for (int c = 0; c < w; ++c) half[c * groups + g] = vclamp((out[c] + 1) >> 1, -32768, 32767);
  }
  for (int c = 0; c < w; c += 4) {
    for (int r = 0; r < h; ++r) in[r] = (v4i){half[c * groups + (r >> 2)][r & 3], half[(c + 1) * groups + (r >> 2)][r & 3], half[(c + 2) * groups + (r >> 2)][r & 3], half[(c + 3) * groups + (r >> 2)][r & 3]};
    (h == 64 ? (vf1d)v_idct64 : v_idct_f[3])(in, out);
    for (int r = 0; r < h; ++r) add_row4(dst + r * stride + c, out[r]);
  }
}

// The contexts only a transform with a side of 64 uses start each frame empty. No frame codes one before it has tried one.
static TINY_WASM_SIZE void large_contexts(void) {
  if (E.cc.base[4][0][0][0]) return;
  struct Rows { cdf_t last[4][4], base[26][5]; };
  static Rows defaults[4];
  if (!defaults[0].base[0][0]) {
    static const uint16_t shape[][2] = {{4, 4}, {26, 5}};
    CdfUnpacker u = {};
    u.in = packed_large_cdfs; u.range = ~0u;
    for (int i = 0; i < 4; ++i) u.code = u.code << 8 | *u.in++;
    for (int i = 0; i < 4; ++i) u.rows((cdf_t *)&defaults[i], shape, 2, i ? sizeof(Rows) / sizeof(cdf_t) : 0);
  }
  const Rows &rows = defaults[E.qidx <= 20 ? 0 : E.qidx <= 60 ? 1 : E.qidx <= 120 ? 2 : 3];
  memcpy(E.cc.base_eob[4][0], rows.last, sizeof rows.last);
  memcpy(E.cc.base[4][0], rows.base, sizeof rows.base);
}

// Codes the residual of a predicted 64x64 luma block as one transform. Returns the squared error and the coefficients' price;
// `rec` receives the reconstruction.
static TINY_WASM_SIZE float code_plane64(int x, int y, const uint8_t *pred, int16_t *lev, int &eob, uint8_t *rec) {
  static float res[64 * 64];
  if (target.weight > 0) { int peak = 0; target.error(0, x, y, 64, pred, res, &peak); }
  else {
    WK(sad_px, 64 * 64);
    for (int r = 0; r < 64; ++r) for (int c = 0; c < 64; ++c) res[r * 64 + c] = float(int(E.src[0][y + r][x + c]) - pred[r * 64 + c]);
  }
  fdct64(res, q_cf);
  q_st[0] = E.dcq * 0.25f; q_st[1] = E.acq * 0.25f;
  float error = 0;
  eob = 0;
  for (int c = 0; c < 1024; ++c) {
    const int at = scan_tab[3][c];
    const float a = __builtin_fabsf(q_cf[at]), step = q_st[c != 0];
    const int level = int(a / step + E.settings->qr);
    lev[at] = int16_t(q_cf[at] < 0 ? -level : level);
    error += (a - level * step) * (a - level * step);
    if (level) eob = c + 1;
  }
  if (!eob) return 1e30f;
  memcpy(rec, pred, 64 * 64);
  const float scale = E.lambda * (1.0f / 256);
  uint64_t start = tp_work;
  const int rate = coefficient_rate(lev, 6, 6, 0, TX_DCT, eob, scale * E.settings->rq * gain_dct64 * gain_dct64, BLOCK_COUNT(rqe, x, y, 4), q_cf, q_st, error);
  recount(start, 23, 200);   // and what quantising took
  if (!eob) return 1e30f;
  dequant_recon64(lev, rec, 64);
  return float(prediction_sse(0, x, y, 64, rec)) + scale * (rate + txb_head(0, 6, TX_DCT, 0, 0));
}

// Whether trying a 64x64 block whole before its quarters is worth its price. What it saves of the block's modelled size falls
// with its range in quantiser steps, here in half octaves from 1.4 steps up (quarter octaves below 1; outcomes of 20000 blocks
// of maps and video frames). Wins are too rare for a tile's own trials to correct that. The size is that of all planes, so the
// plane with the widest range counts: elevation tiles are flat in luma where chroma takes thousands of bytes.
static TINY_WASM_SIZE bool whole64_pays(int x, int y) {
  static const uint8_t yield[8] = {29, 35, 35, 35, 35, 39, 49, 54};
  int range = block_range;
  for (int p = 0;; ++p) {
    const int octaves = (tuning::three_price::log2_16(16 * range + 1) - tuning::three_price::log2_16(E.acq)) >> 3;
    PricedTrial trial;
    trial.reset(tuning::three_price::scale_exp2(1 << 20, -4 * yield[trial_class(octaves - 3)]) * (1.0f / (1 << 20)), 400 * 64);
    if (!trial.pays(float(tp_blocks.r_model[4]) * (1.0f / 4294967296.0f), x, y, 4)) return false;
    if (p == (E.grey || E.mono ? 0 : 2)) return true;
    int low = 255, high = 0;
    const int w = 64 >> ss_x, h = 64 >> ss_y;
    WK(sad_px, w * h);
    for (int r = 0; r < h; ++r) for (int c = 0; c < w; ++c) {
      const int v = E.src[p + 1][plane_y(1, y) + r][plane_x(1, x) + c];
      low = v < low ? v : low; high = v > high ? v : high;
    }
    range = high - low > range ? high - low : range;
  }
}

// Back to predicted chroma.
static TINY_WASM_SIZE void dc64(int x, int y) {
  for (int p = 1; p < 3; p++) for (int i = 0; i < large_chroma(); ++i) {
    const int cx = SBX + (i & 1 && !ss_x ? 32 : 0), cy = SBY + 32 * (i >> !ss_x);
    uint8_t pp[32 * 32]; predict(p, cx, cy, 32, DC_PRED, 0, pp);
    put_pred(p, cx, cy, 32, pp);
  }
}

// `cost`: of the block as eval_leaf() left it, predicted only, or 1e30 where that was not tried: then it is, if the price allows.
// Adds the residual of each plane where that costs less.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float search_whole64(int x, int y, float cost) {
  if (cost >= 1e29f) {
    if (!whole64_pays(x, y)) return cost;
    residual_wanted = true;
    const uint64_t start = tp_work;
    cost = eval_leaf(x, y, 4);
    recount(start, 11, 570);   // most modes of so large a block are flat; the state kept while the quarters are searched
    residual_wanted = false;
  }
  blk_t *b = &E.bl[bl_index(4, x, y)];
  const float scale = E.lambda * (1.0f / 256);
  const cdf_t *skip = E.mc.skip[(has_above(y) ? E.mi_skip[(y >> 2) - 1][x >> 2] : 0) + (has_left(x) ? E.mi_skip[y >> 2][(x >> 2) - 1] : 0)];
  const int parts = large_chroma(), context = parts > 1 ? 10 : 7;
  const auto part = [&](int i, int &bx, int &by) { bx = plane_x(1, x) + (ss_x ? 0 : (i & 1) * 32); by = plane_y(1, y) + (ss_x ? i : i >> 1) * 32; };
  // A block with any residual says so, and then for every transform whether it has one.
  float flags = scale * (sym_cost(skip, 0) - sym_cost(skip, 1) + sym_cost(E.cc.txb_skip[4][0], 1) + (E.mono ? 0 : 2 * parts * sym_cost(E.cc.txb_skip[3][context], 1)));
  static int16_t levels[2][4][32 * 32];
  const auto copy = [&](uint8_t *kept) { for (int r = 0; r < 64; ++r) memcpy(kept + r * 64, &E.rec[0][y + r][x], 64); };
  if (!b->pn[0]) {
    static uint8_t pred[64 * 64], rec[64 * 64];
    copy(pred);
    const float plain = float(prediction_sse(0, x, y, 64, pred)), smallest = float(E.dcq < E.acq ? E.dcq : E.acq) * (1 - E.settings->qr);
    int eob = 0;
    if (plain * 64 >= smallest * smallest) {   // else it has less energy than the smallest coefficient
      large_contexts();
      const float with = code_plane64(x, y, pred, levels[0][0], eob, rec) + flags - scale * sym_cost(E.cc.txb_skip[4][0], 1);
      if (with < plain) {
        cost += with - plain; flags = 0;
        b->eob[0] = int16_t(eob); b->txtype = TX_DCT;
        memcpy(qcoef(0, x, y), levels[0][0], sizeof levels[0][0]);
        put_pred(0, x, y, 64, rec);
      }
    }
  }
  if (!E.grey && !E.mono && !b->pn[1]) {   // each transform is predicted from what the ones before it left
    float plain = 0;
    for (int p = 1; p < 3; ++p) for (int i = 0; i < parts; ++i) {
      int bx, by; uint8_t pred[32 * 32];
      part(i, bx, by);
      for (int r = 0; r < 32; ++r) memcpy(pred + r * 32, &E.rec[p][by + r][bx], 32);
      plain += float(prediction_sse(p, bx, by, 32, pred));
    }
    float with = flags - 2 * parts * scale * sym_cost(E.cc.txb_skip[3][context], 1);
    int coded[2] = {0, 0};
    for (int p = 0; p < 2; ++p) for (int i = 0; i < parts && with < plain; ++i) {
      int bx, by, eob, type;
      part(i, bx, by);
      uint8_t pred[32 * 32];
      predict_dc(p + 1, bx, by, 32, pred);
      const uint64_t start = tp_work;
      with += code_plane(p + 1, bx, by, 32, pred, levels[p][i], &eob, &type, DC_PRED, 0, context);
      recount(start, 25, 40);
      coded[p] |= eob;
    }
    if (with < plain && (coded[0] | coded[1])) {
      cost += with - plain;
      for (int p = 0; p < 2; ++p) {
        b->eob[p + 1] = int16_t(coded[p]);
        memcpy(qcoef(p + 1, x, y), levels[p], parts * sizeof levels[p][0]);
      }
    } else dc64(x, y);
  }
  if (b->eob[0] || b->eob[1] || b->eob[2]) { b->skip = 0; set_mi(x, y, 64, 0, b->ymode, block_tx_record(*b, 64)); }
  return cost;
}
