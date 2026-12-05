// ================================================================ lossless (alpha) coding
// libaom's 4x4 Walsh-Hadamard pair (av1_fwht4x4_c / av1_highbd_iwht4x4_16_add_c); levels = coefficient / 4.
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

// Leaf evaluation for the lossless frame: 4x4 blocks code the exact residual, larger blocks only exist as
// exact palettes (<= 8 distinct values, zero residual). Returns J = lambda * bits (distortion is zero).
static float eval_ll(int x, int y, int lvl) {
  WK(ll_px, (4 << lvl) * (4 << lvl));
  int n = 4 << lvl;
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  memset(b, 0, sizeof *b);
  b->lvl = (uint8_t)lvl;
  if (lvl > 0) {
    // Palette blocks: the palette is the prediction and exact 4x4 WHT residuals (raster order) fix the pixels it misses,
    // so antialiased alpha (a few dominant levels plus edge ramps) costs a 2..8 entry palette and small residuals.
    // Candidates: the exact palette (<= 8 distinct values, no residual) and k-means palettes of k = 2..min(8, nu - 1) on
    // blocks up to 16x16 (g_llm; larger ones gain 0.2%), stopping after g_llk sizes that do not improve the best.
    int nu = pal_prep(0, x, y, n), km = g_llr && lvl <= g_llm;
    if (km && g_lld) {      // smooth ramps (no step between neighbours, e.g. hillshade): intra prediction wins, skip k-means
      int mx = 0;
      for (int r = 0; r < n && mx < g_lld; r++) for (int c = 0; c < n; c++) {
        int v = E.src[0][y + r][x + c], dx = c ? v - E.src[0][y + r][x + c - 1] : 0, dy = r ? v - E.src[0][y + r - 1][x + c] : 0;
        dx = dx < 0 ? -dx : dx; dy = dy < 0 ? -dy : dy; if (dx > mx) mx = dx; if (dy > mx) mx = dy;
      }
      km = mx >= g_lld;
    }
    if (nu < 1 || (nu > 8 && !km)) return 1e30f;
    static uint8_t best_map[64 * 64], pred[64 * 64]; static int16_t lv[64 * 64], best_lv[64 * 64];
    float bestJ = 1e30f; blk_t best = {0}; int u = n >> 2;
    int kmax = km ? (nu - 1 < 8 ? nu - 1 : 8) : 0, worse = 0;
    for (int k = nu <= 8 ? 0 : 2; k <= kmax; k = k ? k + 1 : 2) {
      uint8_t cols[24] = {0}; int m;
      if (k == 0 && nu == 1) { int v = pu[0][0]; if (v < 255) { cols[0] = (uint8_t)v; cols[1] = (uint8_t)(v + 1); } else { cols[0] = 254; cols[1] = 255; } m = 2; }
      else m = pal_build(0, k, cols);
      if (!m) continue;
      pal_map_fill(0, x, y, n, cols, m);
      int sse = 0;   // nonzero: the palette leaves a residual
      for (int r = 0; r < n && !sse; r++) for (int c = 0; c < n; c++) if (cols[E.pm[0][y + r][x + c]] != E.src[0][y + r][x + c]) { sse = 1; break; }
      blk_t t = {0}; t.lvl = (uint8_t)lvl; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8); t.ymode = DC_PRED; t.skip = sse == 0;
      int mb = mode_bits(x, y, n, &t), bits = 0, lim = bestJ < 1e29f ? (int)(bestJ * 256 / E.lambda) + 1 : 1 << 30;   // stop once worse than the best
      if (sse && mb < lim) {
        pal_pred(0, x, y, n, &t, pred);
        uint8_t ca[16] = {0}, cl[16] = {0};          // in-block neighbour levels (block edges approximated as 0)
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int res[16]; int16_t *l = lv + (r4 * u + c4) * 16;
          for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) res[r * 4 + c] = E.src[0][y + r4 * 4 + r][x + c4 * 4 + c] - pred[(r4 * 4 + r) * n + c4 * 4 + c];
          fwht4(res, l);
          int eob = 0; for (int c = 0; c < 16; c++) if (l[scan_tab[0][c]]) eob = c + 1;
          sink_t ks = {0, 0};
          int cul = code_txb(&ks, 0, 2, l, eob, TX_DCT, DC_PRED, txb_skip_ctx4[ca[c4] > 4 ? 4 : ca[c4]][cl[r4] > 4 ? 4 : cl[r4]], 0);
          ca[c4] = cl[r4] = (uint8_t)(cul & 7); bits += ks.cost;
          if (mb + bits >= lim) { r4 = u; break; }
        }
      }
      float J = mb + bits >= lim ? 1e30f : E.lambda * (bits + mb) * (1.0f / 256);
      if (J >= bestJ) { if (k >= 2 && g_llk && ++worse >= g_llk) break; continue; }
      worse = 0;
      {
        bestJ = J; best = t;
        for (int r = 0; r < n; r++) memcpy(best_map + r * n, &E.pm[0][y + r][x], n);
        if (!t.skip) memcpy(best_lv, lv, (size_t)n * n * 2);
      }
    }
    if (bestJ >= 1e30f) return 1e30f;
    *b = best;
    for (int r = 0; r < n; r++) { memcpy(&E.pm[0][y + r][x], best_map + r * n, n); memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], n); }
    if (!b->skip) for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) memcpy(qcoef(0, x + c4 * 4, y + r4 * 4), best_lv + (r4 * u + c4) * 16, 32);
    set_mi(x, y, n, b->skip, DC_PRED, n);
    return bestJ;
  }
  // 4x4 intra: all 13 modes. With g_llt > 0 only the g_llt modes with the smallest estimate (mode bits + ~2 bits per
  // significant level bit) are costed exactly.
  float bestJ = 1e30f; uint8_t pred[16]; edges_t ed; get_edges(0, x, y, 4, &ed);
  int nc = 13;
  if (g_fion) {   // filter intra (13..17: DC_PRED with filter mode 0..4) only on smooth blocks: no step >= g_fis among the pixels and edges
    int mx = fi_step(&ed, x, y);
    if (mx > 0 && mx < g_fis) nc = 18;   // flat blocks: every mode already predicts exactly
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
  if (!flat && g_gdr) {
    int gx = 0, gy = 0;
    for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) { int v = E.src[0][y + r][x + c];
      gx += abs(v - (c ? E.src[0][y + r][x + c - 1] : ed.left[r + 1])); gy += abs(v - (r ? E.src[0][y + r - 1][x + c] : ed.above[c + 1])); }
    if ((gx + 1) * 10 > g_gdr * (gy + 1)) gskip = 1 << H_PRED | 1 << D157_PRED | 1 << D203_PRED | 1 << SMOOTH_V_PRED;
    else if ((gy + 1) * 10 > g_gdr * (gx + 1)) gskip = 1 << V_PRED | 1 << D113_PRED | 1 << D67_PRED | 1 << SMOOTH_H_PRED;
  }
  if (!flat)
  for (int m = 0; m < nc; m++) {
    if (m < 13 && (gskip >> m & 1)) { est[m] = 1 << 30; mb[m] = 0; ord[m] = m; continue; }
    if (m == 13) {
      int z = 0, br = 0; for (int q = 0; q < 13 && !z; q++) { z = est[q] == mb[q]; if (est[q] < est[br]) br = q; }
      if (z) { nc = nm = 13; break; }
      fmask = g_fik >= 2 ? 17 : 16; for (int i = 0; i < g_fik - 2; i++) fmask |= 1 << fi_ord[br][i];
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
  if (g_llt > 0 && g_llt < nc) {
    for (int i = 0; i < g_llt; i++) for (int j = i + 1; j < nc; j++) if (est[ord[j]] < est[ord[i]]) { int t = ord[i]; ord[i] = ord[j]; ord[j] = t; }
    nm = g_llt;
  }
  for (int i = 0; i < nm; i++) {
    int m = ord[i]; const int16_t *lev = levs[m];
    int eob = 0; for (int c = 0; c < 16; c++) if (lev[scan_tab[0][c]]) eob = c + 1;
    sink_t k = {0, 0};
    int ym = m < 13 ? m : DC_PRED, fi = m < 13 ? 0 : m - 12;
    code_txb(&k, 0, 2, lev, eob, TX_DCT, ym, 0, 0);
    blk_t t = {0}; t.ymode = (uint8_t)ym; t.fi = (uint8_t)fi; t.skip = eob == 0;
    float J = E.lambda * (k.cost + (eob ? mb[m] : mode_bits(x, y, 4, &t))) * (1.0f / 256);
    if (J < bestJ) { bestJ = J; b->ymode = (uint8_t)ym; b->fi = (uint8_t)fi; b->eob[0] = (int16_t)eob; b->skip = eob == 0; memcpy(qcoef(0, x, y), lev, 32); }
  }
  for (int r = 0; r < 4; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], 4);
  set_mi(x, y, 4, b->skip, b->ymode, 4);
  return bestJ;
}
