
// ================================================================ block coding (decision pass)
static const uint8_t intra_ctx[13] = {0, 1, 2, 3, 4, 4, 4, 4, 3, 0, 1, 2, 0};

// residual -> coefficients, levels (libaom layout). Returns eob (in scan order).
static int quantise(const float *res, int lg, int type, int16_t *lev, int dc_q, int ac_q) {
  int n = 1 << lg, t = lg - 2, eob = 0;
  float coef[32 * 32];
  if (type == TX_IDTX) {
    float g = gain_id[t];
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) coef[c * n + r] = res[r * n + c] * g;
  } else {
    float tmp[32 * 32];
    for (int r = 0; r < n; r++) for (int k = 0; k < n; k++) {
      float s = 0; for (int c = 0; c < n; c++) s += res[r * n + c] * dctm[t][k][c];
      tmp[r * n + k] = s;
    }
    float g = gain_dct[t];
    for (int l = 0; l < n; l++) for (int k = 0; k < n; k++) {
      float s = 0; for (int r = 0; r < n; r++) s += dctm[t][l][r] * tmp[r * n + k];
      coef[k * n + l] = s * g;
    }
  }
  int shift = lg == 5;
  const uint16_t *scan = scan_tab[t];
  for (int pos = 0; pos < n * n; pos++) {
    float q = (pos == 0 ? dc_q : ac_q) * (shift ? 2.0f : 1.0f);   // 32x32: dequant divides by 2
    float a = coef[pos] < 0 ? -coef[pos] : coef[pos];
    int l = (int)(a / q + P.qr);
    lev[pos] = (int16_t)(coef[pos] < 0 ? -l : l);
  }
  for (int c = 0; c < n * n; c++) if (lev[scan[c]]) eob = c + 1;
  return eob;
}

static void dequant_recon(const int16_t *lev, int lg, int type, int dc_q, int ac_q, uint8_t *dst /*stride FW*/) {
  int n = 1 << lg, shift = lg == 5;
  int32_t dq[32 * 32];
  for (int pos = 0; pos < n * n; pos++) {
    int a = abs(lev[pos]);
    int v = ((a * (pos == 0 ? dc_q : ac_q)) & 0xffffff) >> shift;
    dq[pos] = lev[pos] < 0 ? -v : v;
  }
  inv_txfm_add(dq, type, lg, n, dst);
}

static int sse_block(int p, int x, int y, int n) {
  int s = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]; s += d * d; }
  return s;
}
static void put_pred(int p, int x, int y, int n, const uint8_t *pred) {
  for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], pred + r * n, n);
}

// Codes one plane block with the given prediction. Tries DCT (and IDTX when allowed), keeps the best.
// Writes the reconstruction, fills lev/eob/txtype and returns J = SSE + lambda * bits.
static float code_plane(int p, int x, int y, int n, const uint8_t *pred, int16_t *lev, int *eob_out, int *txtype,
                        int ymode, int allow_idtx, int skip_ctx) {
  int lg = ilog2(n);
  float res[32 * 32];
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) res[r * n + c] = (float)(E.src[p][y + r][x + c] - pred[r * n + c]);
  float bestJ = 1e30f; int best_type = TX_DCT;
  int16_t tmp[32 * 32]; uint8_t rec_best[32 * 32];
  int ntypes = allow_idtx && lg <= 4 ? 2 : 1;
  for (int ti = 0; ti < ntypes; ti++) {
    int type = ti ? TX_IDTX : TX_DCT;
    int eob = quantise(res, lg, type, tmp, E.dcq, E.acq);
    uint8_t cur[FH * FW];   // reconstruction scratch with stride FW (only n x n used)
    for (int r = 0; r < n; r++) memcpy(cur + r * FW, pred + r * n, n);
    if (eob) dequant_recon(tmp, lg, type, E.dcq, E.acq, cur);
    int sse = 0;
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - cur[r * FW + c]; sse += d * d; }
    sink_t k = {0, 0};
    code_txb(&k, p, lg, tmp, eob, type, ymode, skip_ctx, 0);
    float J = sse + E.lambda * k.cost * (1.0f / 256);
    if (J < bestJ) {
      bestJ = J; best_type = type; *eob_out = eob;
      memcpy(lev, tmp, n * n * 2);
      for (int r = 0; r < n; r++) memcpy(rec_best + r * n, cur + r * FW, n);
    }
  }
  *txtype = best_type;
  put_pred(p, x, y, n, rec_best);
  return bestJ;
}

static int round_signed6(int v) { return v >= 0 ? (v + 32) >> 6 : -((-v + 32) >> 6); }

// CfL: chroma prediction from the reconstructed luma of this block (4:4:4).
static void cfl_ac(int x, int y, int n, int *ac) {
  int sum = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) sum += E.rec[0][y + r][x + c] << 3;
  int avg = (sum + (n * n >> 1)) >> (2 * ilog2(n));
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) ac[r * n + c] = (E.rec[0][y + r][x + c] << 3) - avg;
}
static void cfl_pred(const uint8_t *dc, const int *ac, int n, int alpha, uint8_t *dst) {
  for (int i = 0; i < n * n; i++) dst[i] = (uint8_t)clampi(dc[i] + round_signed6(alpha * ac[i]), 0, 255);
}

typedef struct { float J; int bits; } cost_t;

// Mode-info bits for a leaf (decision pass, uses the CDF state at superblock start and neighbour modes).
static int mode_bits(int x, int y, int n, const blk_t *t) {
  sink_t k = {0, 0};
  int x4 = x >> 2, y4 = y >> 2, ymode = t->ymode;
  int am = y > 0 ? E.mi_ymode[y4 - 1][x4] : DC_PRED, lm = x > 0 ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
  int sc = (y > 0 ? E.mi_skip[y4 - 1][x4] : 0) + (x > 0 ? E.mi_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], t->skip, 2);
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], ymode, 13);
  if (n >= 8 && is_directional(ymode)) S(&k, E.mc.angle_delta[ymode - 1], t->ad + 3, 7);
  int cfl_ok = n <= 32;
  S(&k, E.mc.uv[cfl_ok][ymode], t->uvmode, cfl_ok ? 14 : 13);
  if (t->uvmode == UV_CFL) {
    int js = t->cfl_js, su = (js + 1) / 3, sv = (js + 1) % 3;
    S(&k, E.mc.cfl_sign, js, 8);
    if (su) S(&k, E.mc.cfl_alpha[js + 1 - 3], t->cfl_idx >> 4, 16);
    if (sv) S(&k, E.mc.cfl_alpha[sv * 3 + su - 3], t->cfl_idx & 15, 16);
  }
  pal_info(&k, mi_lvl, x, y, n, t);
  pal_maps(&k, x, y, n, t);
  return k.cost;
}

static void set_mi(int x, int y, int n, int skip, int ymode) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) { E.mi_skip[(y >> 2) + r][(x >> 2) + c] = skip; E.mi_ymode[(y >> 2) + r][(x >> 2) + c] = ymode; }
}

static int sad_pred(int x, int y, int n, const uint8_t *pred) {
  int s = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) s += abs(E.src[0][y + r][x + c] - pred[r * n + c]);
  return s;
}

static void dc64(int x, int y) {
  for (int p = 1; p < 3; p++) for (int sy = 0; sy < 2; sy++) for (int sx = 0; sx < 2; sx++) {
    uint8_t pp[32 * 32]; predict(p, x + sx * 32, y + sy * 32, 32, DC_PRED, 0, pp);
    put_pred(p, x + sx * 32, y + sy * 32, 32, pp);
  }
}

// Encodes the leaf block at (x,y) with size n = 4 << lvl. Returns J.
static float eval_leaf(int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2;
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  uint8_t pred[64 * 64];
  float bestJ = 1e30f;
  int16_t *qy = qcoef(0, x, y);
  // ---- luma: shortlist modes by SAD, evaluate the best few with the full RD loop
  struct { int sad, mode, ad; } cand[13 * 7]; int nc = 0;
  for (int m = 0; m < 13; m++) {
    int nad = (n >= 8 && is_directional(m)) ? 7 : 1;
    for (int a = 0; a < nad; a++) {
      int ad = nad == 7 ? a - 3 : 0;
      predict(0, x, y, n, m, ad, pred);
      cand[nc].sad = sad_pred(x, y, n, pred) + (m != DC_PRED) * 0; cand[nc].mode = m; cand[nc].ad = ad; nc++;
    }
  }
  int K = P.k;
  uint8_t save_rec[3][64 * 64]; int16_t save_q[3][64 * 64];
  for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) memcpy(&save_rec[p][r * n], &E.rec[p][y + r][x], n);
  blk_t bestb = *b; float bestY = 1e30f; uint8_t rec_y[64 * 64]; int16_t q_y[32 * 32]; int eob_y = 0, ytx = 0;
  for (int pick = 0; pick < K && pick < nc; pick++) {
    int bi = pick;
    for (int i = pick + 1; i < nc; i++) if (cand[i].sad < cand[bi].sad) bi = i;
    if (bi != pick) { typeof(cand[0]) t = cand[bi]; cand[bi] = cand[pick]; cand[pick] = t; }
    int m = cand[pick].mode, ad = cand[pick].ad;
    predict(0, x, y, n, m, ad, pred);
    float J;
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    if (n == 64) {                                  // skip-only block
      put_pred(0, x, y, n, pred);
      J = (float)sse_block(0, x, y, n);
    } else {
      J = code_plane(0, x, y, n, pred, lev, &eob, &tx, m, 1, 0);
    }
    blk_t tm = {0}; tm.ymode = (uint8_t)m; tm.ad = (int8_t)ad; tm.uvmode = DC_PRED;
    int mb = mode_bits(x, y, n, &tm);
    J += E.lambda * mb * (1.0f / 256);
    if (J < bestY) {
      bestY = J; bestb.ymode = m; bestb.ad = ad; eob_y = eob; ytx = tx;
      for (int r = 0; r < n; r++) memcpy(&rec_y[r * n], &E.rec[0][y + r][x], n);
      if (n < 64) memcpy(q_y, lev, n * n * 2);
    }
    for (int r = 0; r < n; r++) memcpy(&E.rec[0][y + r][x], &save_rec[0][r * n], n);   // undo
  }
  // ---- luma palette candidates (DC_PRED only)
  static uint8_t best_pm[2][64 * 64];
  int best_pn0 = 0; uint8_t best_pc[24] = {0};
  if (n >= 8) {
    static const int ks[6] = {0, 2, 3, 4, 6, 8}; int seen = 0;
    for (int ki = 0; ki < 6; ki++) {
      uint8_t cols[24] = {0}; int m = pal_build(0, x, y, n, ks[ki], cols);
      if (!m || (seen >> m & 1)) continue;
      seen |= 1 << m;
      pal_map_fill(0, x, y, n, cols, m);
      blk_t t = {0}; t.ymode = DC_PRED; t.uvmode = DC_PRED; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8);
      pal_pred(0, x, y, n, &t, pred);
      float J; int16_t lev[32 * 32]; int eob = 0, tx = 0;
      if (n == 64) { put_pred(0, x, y, n, pred); J = (float)sse_block(0, x, y, n); }
      else J = code_plane(0, x, y, n, pred, lev, &eob, &tx, DC_PRED, 1, 0);
      J += E.lambda * mode_bits(x, y, n, &t) * (1.0f / 256);
      if (J < bestY) {
        bestY = J; bestb.ymode = DC_PRED; bestb.ad = 0; eob_y = eob; ytx = tx; best_pn0 = m; memcpy(best_pc, cols, 8);
        for (int r = 0; r < n; r++) { memcpy(&rec_y[r * n], &E.rec[0][y + r][x], n); memcpy(&best_pm[0][r * n], &E.pm[0][y + r][x], n); }
        if (n < 64) memcpy(q_y, lev, n * n * 2);
      }
      for (int r = 0; r < n; r++) memcpy(&E.rec[0][y + r][x], &save_rec[0][r * n], n);
    }
    if (best_pn0) for (int r = 0; r < n; r++) memcpy(&E.pm[0][y + r][x], &best_pm[0][r * n], n);
  }
  put_pred(0, x, y, n, rec_y);
  if (n < 64) memcpy(qy, q_y, n * n * 2);
  b->pn[0] = (uint8_t)best_pn0; b->pn[1] = 0; memcpy(b->pc, best_pc, 8);
  b->ymode = bestb.ymode; b->ad = bestb.ad; b->eob[0] = (int16_t)eob_y; b->txtype = (uint8_t)ytx;
  // ---- chroma: DC or CfL
  float Jc = 0; int uvmode = DC_PRED, cfl_js = 0, cfl_idx = 0;
  int16_t lev_dc[2][32 * 32]; int eob_dc[2]; int tx_dc[2];
  uint8_t rec_dc[2][64 * 64];
  float J_dc = 0;
  if (n == 64) {
    dc64(x, y);
    for (int p = 1; p < 3; p++) J_dc += (float)sse_block(p, x, y, 64);
    b->eob[1] = b->eob[2] = 0;
  } else {
    for (int p = 1; p < 3; p++) {
      predict(p, x, y, n, DC_PRED, 0, pred);
      J_dc += code_plane(p, x, y, n, pred, lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7);
      for (int r = 0; r < n; r++) memcpy(&rec_dc[p - 1][r * n], &E.rec[p][y + r][x], n);
      for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], &save_rec[p][r * n], n);
    }
  }
  float J_cfl = 1e30f;
  int16_t lev_cfl[2][32 * 32]; int eob_cfl[2]; int tx_cfl[2]; uint8_t rec_cfl[2][64 * 64]; int alpha_sel[2] = {0, 0};
  if (n <= 32) {
    int ac[32 * 32]; cfl_ac(x, y, n, ac);
    J_cfl = 0;
    for (int p = 1; p < 3; p++) {
      uint8_t dc[32 * 32]; predict(p, x, y, n, DC_PRED, 0, dc);
      int bestA = 0, bestS = 1 << 30;
      for (int a = -16; a <= 16; a++) {
        uint8_t pp[32 * 32]; cfl_pred(dc, ac, n, a, pp);
        int s = 0;
        for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - pp[r * n + c]; s += d * d; }
        if (s < bestS) { bestS = s; bestA = a; }
      }
      alpha_sel[p - 1] = bestA;
      uint8_t pp[32 * 32]; cfl_pred(dc, ac, n, bestA, pp);
      J_cfl += code_plane(p, x, y, n, pp, lev_cfl[p - 1], &eob_cfl[p - 1], &tx_cfl[p - 1], DC_PRED, 0, 7);
      for (int r = 0; r < n; r++) memcpy(&rec_cfl[p - 1][r * n], &E.rec[p][y + r][x], n);
      for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], &save_rec[p][r * n], n);
    }
    if (alpha_sel[0] == 0 && alpha_sel[1] == 0) J_cfl = 1e30f;   // joint sign (0,0) is invalid
    else {
      int su = alpha_sel[0] == 0 ? 0 : alpha_sel[0] < 0 ? 1 : 2, sv = alpha_sel[1] == 0 ? 0 : alpha_sel[1] < 0 ? 1 : 2;
      cfl_js = su * 3 + sv - 1;
      cfl_idx = ((abs(alpha_sel[0]) ? abs(alpha_sel[0]) - 1 : 0) << 4) | (abs(alpha_sel[1]) ? abs(alpha_sel[1]) - 1 : 0);
    }
  }
  blk_t tb = {0}; tb.ymode = b->ymode; tb.ad = b->ad; tb.pn[0] = b->pn[0]; memcpy(tb.pc, b->pc, 8);
  tb.uvmode = DC_PRED;
  float c_dc = J_dc + E.lambda * mode_bits(x, y, n, &tb) / 256.0f;
  float c_cfl = 1e30f;
  if (n <= 32 && J_cfl < 1e29f) { tb.uvmode = UV_CFL; tb.cfl_js = (uint8_t)cfl_js; tb.cfl_idx = (uint8_t)cfl_idx; c_cfl = J_cfl + E.lambda * mode_bits(x, y, n, &tb) / 256.0f; }
  // ---- chroma palette candidates
  float c_pal = 1e30f; int best_pn1 = 0; uint8_t best_upc[16] = {0};
  int16_t lev_pal[2][32 * 32]; int eob_pal[2] = {0, 0}; uint8_t rec_pal[2][64 * 64];
  if (n >= 8) {
    static const int ks[6] = {0, 2, 3, 4, 6, 8}; int seen = 0;
    for (int ki = 0; ki < 6; ki++) {
      uint8_t cols[16] = {0}; int m = pal_build(1, x, y, n, ks[ki], cols);
      if (!m || (seen >> m & 1)) continue;
      seen |= 1 << m;
      pal_map_fill(1, x, y, n, cols, m);
      blk_t t = tb; t.uvmode = DC_PRED; t.cfl_js = t.cfl_idx = 0; t.pn[1] = (uint8_t)m; memcpy(t.pc + 8, cols, 16);
      float J = 0; int16_t lev[2][32 * 32]; int eob[2] = {0, 0}, tx[2];
      for (int p = 1; p < 3; p++) {
        pal_pred(p, x, y, n, &t, pred);
        if (n == 64) { put_pred(p, x, y, n, pred); J += (float)sse_block(p, x, y, n); }
        else J += code_plane(p, x, y, n, pred, lev[p - 1], &eob[p - 1], &tx[p - 1], DC_PRED, 0, 7);
      }
      J += E.lambda * mode_bits(x, y, n, &t) / 256.0f;
      if (J < c_pal) {
        c_pal = J; best_pn1 = m; memcpy(best_upc, cols, 16);
        for (int p = 1; p < 3; p++) {
          eob_pal[p - 1] = eob[p - 1];
          if (n < 64) memcpy(lev_pal[p - 1], lev[p - 1], n * n * 2);
          for (int r = 0; r < n; r++) memcpy(&rec_pal[p - 1][r * n], &E.rec[p][y + r][x], n);
        }
        for (int r = 0; r < n; r++) memcpy(&best_pm[1][r * n], &E.pm[1][y + r][x], n);
      }
      if (n < 64) for (int p = 1; p < 3; p++) for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], &save_rec[p][r * n], n);
    }
  }
  if (best_pn1 && c_pal < c_dc && c_pal < c_cfl) {
    uvmode = DC_PRED; Jc = c_pal - (c_dc - J_dc);   // only the incremental mode bits count
    for (int p = 1; p < 3; p++) {
      put_pred(p, x, y, n, rec_pal[p - 1]);
      if (n < 64) memcpy(qcoef(p, x, y), lev_pal[p - 1], n * n * 2);
      b->eob[p] = (int16_t)(n < 64 ? eob_pal[p - 1] : 0);
    }
    b->pn[1] = (uint8_t)best_pn1; memcpy(b->pc + 8, best_upc, 16);
    for (int r = 0; r < n; r++) memcpy(&E.pm[1][y + r][x], &best_pm[1][r * n], n);
  } else if (n < 64 && c_cfl < c_dc) {
    uvmode = UV_CFL; Jc = c_cfl - (c_dc - J_dc);
    for (int p = 1; p < 3; p++) {
      put_pred(p, x, y, n, rec_cfl[p - 1]);
      memcpy(qcoef(p, x, y), lev_cfl[p - 1], n * n * 2);
      b->eob[p] = (int16_t)eob_cfl[p - 1];
    }
  } else {
    Jc = J_dc;
    if (n == 64) { if (best_pn1) dc64(x, y); }
    else for (int p = 1; p < 3; p++) {
      put_pred(p, x, y, n, rec_dc[p - 1]);
      memcpy(qcoef(p, x, y), lev_dc[p - 1], n * n * 2);
      b->eob[p] = (int16_t)eob_dc[p - 1];
    }
  }
  b->uvmode = (uint8_t)uvmode; b->cfl_js = (uint8_t)cfl_js; b->cfl_idx = (uint8_t)cfl_idx;
  b->skip = (b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0);
  if (n == 64) b->skip = 1;
  bestJ = bestY + Jc;
  set_mi(x, y, n, b->skip, b->ymode);
  (void)save_q; (void)lg;
  return bestJ;
}
