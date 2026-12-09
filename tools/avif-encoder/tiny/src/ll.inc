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
