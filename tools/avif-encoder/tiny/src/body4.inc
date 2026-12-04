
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

// residual -> coefficients, levels (libaom layout). Returns eob (in scan order).
static float q_err;      // squared coefficient-domain error of the last quantise() call
static int quantise(const float *res, int lg, int type, int16_t *lev, int dc_q, int ac_q) {
  int n = 1 << lg, t = lg - 2, eob = 0;
  float coef[32 * 32];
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
  float f5 = shift ? g_f5 : 1.0f, rdc = 1.0f / (dc_q * f5), rac = 1.0f / (ac_q * f5), qdc = dc_q * f5, qac = ac_q * f5;
  (void)scan;
  float qe = 0, qr = P.qr;
  {   // DC
    float c0 = coef[0], a = c0 < 0 ? -c0 : c0;
    int l = (int)(a * rdc + qr);
    lev[0] = (int16_t)(c0 < 0 ? -l : l);
    float d = a - l * qdc; qe = d * d;
  }
  // Pass 1 (explicitly vectorised, no sequential dependence): levels, squared errors, last non-zero scan position.
  static float d2[32 * 32];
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
      *(v4f_u *)d2 = d * d;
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
      *(v4f_u *)(d2 + pos) = d * d;
      v4i m = (__builtin_convertvector(*(const v4us *)(isc + pos), v4i) + one) & (l != 0);
      v4i gt = m > vem;
      vem = (m & gt) | (vem & ~gt);
    }
    for (int i = 0; i < 4; i++) em = vem[i] > em ? vem[i] : em;
  }
  // Pass 2: the error sum keeps the original sequential order (bit-exact)
  for (int pos = 1; pos < nn; pos++) qe += d2[pos];
  q_err = qe;
  eob = em;
  return eob;
}

static void dequant_recon(const int16_t *lev, int lg, int type, int dc_q, int ac_q, uint8_t *dst, int ds) {
  int n = 1 << lg, shift = lg == 5;
  int32_t dq[32 * 32];
  for (int pos = 0; pos < n * n; pos++) {
    int a = abs(lev[pos]);
    int v = ((a * (pos == 0 ? dc_q : ac_q)) & 0xffffff) >> shift;
    dq[pos] = lev[pos] < 0 ? -v : v;
  }
  inv_txfm_add(dq, type, lg, n, dst, ds);
}

static int sse_block(int p, int x, int y, int n) {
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
static void recon_to(uint8_t *dst, int lg, const uint8_t *pred, const int16_t *lev, int eob, int tx) {
  int n = 1 << lg;
  memcpy(dst, pred, n * n);
  if (eob) dequant_recon(lev, lg, tx, E.dcq, E.acq, dst, n);
}

// Codes one plane block with the given prediction. Tries DCT (and IDTX when allowed), keeps the best.
// Writes the reconstruction, fills lev/eob/txtype and returns J = SSE + lambda * bits.
static float code_plane(int p, int x, int y, int n, const uint8_t *pred, int16_t *lev, int *eob_out, int *txtype,
                        int ymode, int allow_idtx, int skip_ctx) {
  int lg = ilog2(n);
  float res[32 * 32];
  int ei = 0, mri = 0;                              // integer energy / peak of the residual (exact; used below when the float sum would not round)
  for (int r = 0; r < n; r++) {
    const uint8_t *sp = &E.src[p][y + r][x];
    for (int c = 0; c < n; c++) { int d = sp[c] - pred[r * n + c]; res[r * n + c] = (float)d; ei += d * d; int a = d < 0 ? -d : d; mri = a > mri ? a : mri; }
  }
  float bestJ = 1e30f, best_sse = 0; int best_type = TX_DCT;
  int16_t tmp[32 * 32];
  static const uint8_t mode_tx[13] = {TX_DCT, TX_ADST_DCT, TX_DCT_ADST, TX_DCT, TX_ADST_ADST, TX_ADST_DCT, TX_DCT_ADST, TX_DCT_ADST, TX_ADST_DCT,
                                      TX_ADST_ADST, TX_ADST_DCT, TX_DCT_ADST, TX_ADST_ADST};
  int types[5], ntypes = 0;
  if (allow_idtx == 2) types[ntypes++] = TX_IDTX;
  else {
    types[ntypes++] = TX_DCT;
    if (p == 0 && lg <= 4 && P.adst >= 2 && !E.lossless) { types[ntypes++] = TX_ADST_DCT; types[ntypes++] = TX_DCT_ADST; types[ntypes++] = TX_ADST_ADST; }
    else if (p == 0 && lg <= 4 && P.adst && !E.lossless && mode_tx[ymode] != TX_DCT) types[ntypes++] = mode_tx[ymode];
    if (allow_idtx == 1 && lg <= P.ilg) types[ntypes++] = TX_IDTX;
  }
  int mask = 0;
  for (int i = 0; i < ntypes; i++) mask |= types[i] == TX_IDTX ? 2 : 1;
  {
    float e = 0, mr = (float)mri;
    if (ei <= (1 << 24)) e = (float)ei;               // every partial float sum of these integers is exact: same value as the sequential float loop
    else for (int i = 0; i < n * n; i++) e += res[i] * res[i];
    float qm = (E.dcq < E.acq ? E.dcq : E.acq) * (lg == 5 ? 2.0f : 1.0f) * (1.0f - P.qr);
    float gd = gain_dct[lg - 2], gi = gain_id[lg - 2];
    if ((!(mask & 1) || e * gd * gd < qm * qm * 0.98f) && (!(mask & 2) || mr * gi < qm * 0.98f)) {   // every coefficient quantises to zero
      int sse = (int)(e + 0.5f);
      memset(lev, 0, n * n * 2);
      sink_t k = {0, 0};
      code_txb(&k, p, lg, lev, 0, TX_DCT, ymode, skip_ctx, 0);
      if (!g_norec && !g_nowr) put_pred(p, x, y, n, pred);
      *eob_out = 0; *txtype = TX_DCT;
      return sse + E.lambda * k.cost * (1.0f / 256);
    }
  }
  for (int ti = 0; ti < ntypes; ti++) {
    int type = types[ti];
    int eob = quantise(res, lg, type, tmp, E.dcq, E.acq);
    float gg = type == TX_IDTX ? gain_id[lg - 2] : gain_dct[lg - 2];
    float sse = q_err / (gg * gg);
    if (lg == 5) {                                   // 32x32 dequantisation scaling differs: measure the real reconstruction
      uint8_t cur[FH * FW];
      for (int r = 0; r < n; r++) memcpy(cur + r * FW, pred + r * n, n);
      if (eob) dequant_recon(tmp, lg, type, E.dcq, E.acq, cur, FW);
      int s2 = 0;
      for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - cur[r * FW + c]; s2 += d * d; }
      sse = (float)s2;
    }
    float bits;
    if (eob == 0 || !P.px || (ntypes == 1 && !(P.pxc && p > 0 && lg >= P.pxc) && !(g_pxm && g_norec))) {
      sink_t k = {0, 0};
      code_txb(&k, p, lg, tmp, eob, type, ymode, skip_ctx, 0);
      bits = k.cost * (1.0f / 256);
    } else bits = proxy_bits(p > 0, type == TX_IDTX, tmp, n * n, eob);   // only used to pick the transform type
    float J = sse + E.lambda * bits;
    if (J < bestJ) {
      bestJ = J; best_type = type; *eob_out = eob;
      memcpy(lev, tmp, n * n * 2);
      best_sse = sse;
    }
  }
  if (ntypes > 1 && P.px && *eob_out) {            // exact rate for the chosen type
    sink_t k = {0, 0};
    code_txb(&k, p, lg, lev, *eob_out, best_type, ymode, skip_ctx, 0);
    bestJ = best_sse + E.lambda * k.cost * (1.0f / 256);
  }
  *txtype = best_type;
  if (g_norec || g_nowr) return bestJ;
  put_pred(p, x, y, n, pred);
  if (*eob_out) dequant_recon(lev, lg, best_type, E.dcq, E.acq, &E.rec[p][y][x], FW);
  return bestJ;
}


// 64x64 luma block: DCT64, only the 32x32 low-frequency corner is coded. Returns J (real reconstruction SSE + rate); rec in E.rec.
static float code_plane64(int x, int y, const uint8_t *pred, int16_t *lev, int *eob_out, int ymode, int skip_ctx) {
  static float res[64 * 64], coef[64 * 64];
  for (int r = 0; r < 64; r++) for (int c = 0; c < 64; c++) res[r * 64 + c] = (float)(E.src[0][y + r][x + c] - pred[r * 64 + c]);
  fdct2d_lee(res, 6, coef, gain_dct[4]);
  float rdc = 1.0f / (E.dcq * g_f64), rac = 1.0f / (E.acq * g_f64), qr = P.qr;
  int eob = 0; const uint16_t *isc = iscan_tab[3];
  for (int k = 0; k < 32; k++) for (int l = 0; l < 32; l++) {
    float c = coef[k * 64 + l], a = c < 0 ? -c : c;
    int v = (int)(a * (k + l ? rac : rdc) + qr);
    lev[k * 32 + l] = (int16_t)(c < 0 ? -v : v);
    if (v) { int m = isc[k * 32 + l] + 1; if (m > eob) eob = m; }
  }
  sink_t kk = {0, 0};
  code_txb(&kk, 0, 6, lev, eob, TX_DCT, ymode, skip_ctx, 0);
  uint8_t cur[FH * FW];
  for (int r = 0; r < 64; r++) memcpy(cur + r * FW, pred + r * 64, 64);
  if (eob) {
    int32_t dq[32 * 32];
    for (int pos = 0; pos < 1024; pos++) { int a = abs(lev[pos]); int v = ((a * (pos == 0 ? E.dcq : E.acq)) & 0xffffff) >> 2; dq[pos] = lev[pos] < 0 ? -v : v; }
    inv_txfm64_add(dq, cur);
  }
  int s2 = 0;
  for (int r = 0; r < 64; r++) for (int c = 0; c < 64; c++) { int d = E.src[0][y + r][x + c] - cur[r * FW + c]; s2 += d * d; memcpy(&E.rec[0][y + r][x + c], &cur[r * FW + c], 1); }
  *eob_out = eob;
  return s2 + E.lambda * kk.cost * (1.0f / 256);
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

// tx_depth of an intra block > 4x4 (TX_MODE_SELECT only). txw: luma transform width per 4x4 cell of the coded neighbours
// (libaom get_tx_size_context: neighbour transform at least as wide / high as this block's largest transform).
static void tx_depth_sym(sink_t *k, uint8_t (*txw)[MI], int x, int y, int n, int depth) {
  if (!g_txsel || n == 4) return;
  int cat = ilog2(n) - 3;
  int ctx = (y > 0 && txw[(y >> 2) - 1][x >> 2] >= n) + (x > 0 && txw[y >> 2][(x >> 2) - 1] >= n);
  S(k, E.mc.tx_size[cat][ctx], depth, cat ? 3 : 2);
}
// SAD of the four 4x4 predictions of an 8x8 block from edge samples gathered once (open loop).
static int sad4x4s(const edges_t *e4, int x, int y, int m, int a) {
  int s = 0;
  for (int i = 0; i < 4; i++) {
    uint8_t p4[16]; int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
    predict_e(&e4[i], 4, m, a, p4);
    for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) s += abs(E.src[0][sy + r][sx + c] - p4[r * 4 + c]);
  }
  return s;
}
static const uint8_t txb_skip_ctx4[5][5] = {{1, 2, 2, 2, 3}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {3, 5, 5, 5, 6}};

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
  if (!E.mono) S(&k, E.mc.uv[cfl_ok][ymode], t->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && t->uvmode == UV_CFL) {
    int js = t->cfl_js, su = (js + 1) / 3, sv = (js + 1) % 3;
    S(&k, E.mc.cfl_sign, js, 8);
    if (su) S(&k, E.mc.cfl_alpha[js + 1 - 3], t->cfl_idx >> 4, 16);
    if (sv) S(&k, E.mc.cfl_alpha[sv * 3 + su - 3], t->cfl_idx & 15, 16);
  }
  pal_info(&k, mi_lvl, x, y, n, t);
  pal_maps(&k, x, y, n, t);
  tx_depth_sym(&k, E.mi_tx, x, y, n, t->txsp);
  return k.cost;
}

static void set_mi(int x, int y, int n, int skip, int ymode, int txw) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) { E.mi_skip[(y >> 2) + r][(x >> 2) + c] = skip; E.mi_ymode[(y >> 2) + r][(x >> 2) + c] = ymode; E.mi_tx[(y >> 2) + r][(x >> 2) + c] = txw; }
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
  struct { int sad, mode, ad; } cand[13]; int nc = 0;
  int dir_ok[13]; for (int m = 0; m < 13; m++) dir_ok[m] = 1;
  if (P.dr && n >= 8) {                               // keep only the directional modes closest to the dominant edge
    float gxx = 0, gyy = 0, gxy = 0;
    for (int r = 0; r < n - 1; r++) for (int c = 0; c < n - 1; c++) {
      float dx = (float)(E.src[0][y + r][x + c + 1] - E.src[0][y + r][x + c]), dy = (float)(E.src[0][y + r + 1][x + c] - E.src[0][y + r][x + c]);
      gxx += dx * dx; gyy += dy * dy; gxy += dx * dy;
    }
    float d = gxx - gyy, s = fsqrt(d * d + 4 * gxy * gxy), vx = d + s, vy = 2 * gxy;
    if (vx == 0 && vy == 0) vx = 1;
    float ex = -vy, ey = vx;                           // edge direction (perpendicular to the gradient)
    static const float dv[13][2] = {{0,0},{0,1},{1,0},{-1,1},{1,1},{.42f,1},{1,.42f},{1,-.42f},{-.42f,1},{0,0},{0,0},{0,0},{0,0}};
    float sc[13]; int ndir = 0;
    for (int m = 1; m < 9; m++) { float l = fsqrt(dv[m][0] * dv[m][0] + dv[m][1] * dv[m][1]), dt = (ex * dv[m][0] + ey * dv[m][1]) / l; sc[m] = dt < 0 ? -dt : dt; }
    for (int m = 1; m < 9; m++) { int better = 0; for (int q = 1; q < 9; q++) if (sc[q] > sc[m]) better++; dir_ok[m] = better < P.dr; }
    (void)ndir;
  }
  edges_t edy; get_edges(0, x, y, n, &edy);
  for (int m = 0; m < 13; m++) {
    if (!dir_ok[m]) continue;
    predict_e(&edy, n, m, 0, pred);
    cand[nc].sad = sad_pred(x, y, n, pred); cand[nc].mode = m; cand[nc].ad = 0; nc++;
  }
  int K = P.k;
  uint8_t save_rec[3][64 * 64]; int16_t save_q[3][64 * 64];
  for (int r = 0; r < n; r++) memcpy(&save_rec[0][r * n], &E.rec[0][y + r][x], n);
  blk_t bestb = *b; float bestY = 1e30f; uint8_t rec_y[64 * 64]; int16_t q_y[32 * 32]; int eob_y = 0, ytx = 0;
  for (int pick = 0; pick < K + 3 && pick < nc; pick++) {
    int bi = pick;
    if (pick < K) { for (int i = pick + 1; i < nc; i++) if (cand[i].sad < cand[bi].sad) bi = i; }
    else {                                                     // extra candidates: forced modes the SAD ranking left out
      bi = -1;
      for (int i = pick; i < nc; i++) if (n >= P.xn && ((g_photo ? P.pxs : P.xm) >> cand[i].mode & 1)) { bi = i; break; }
      if (bi < 0) break;
    }
    if (bi != pick) { typeof(cand[0]) t = cand[bi]; cand[bi] = cand[pick]; cand[pick] = t; }
    int m = cand[pick].mode, ad = 0;
    if (n >= 8 && is_directional(m)) {
      int bs = cand[pick].sad;
      for (int a = -3; a <= 3; a++) if (a) { predict_e(&edy, n, m, a, pred); int s = sad_pred(x, y, n, pred); if (s < bs) { bs = s; ad = a; } }
    }
    predict_e(&edy, n, m, ad, pred);
    float J;
    int16_t lev[32 * 32]; int eob = 0, tx = 0; static int16_t lev64[32 * 32];
    if (n == 64) {
      J = g_t64 ? code_plane64(x, y, pred, lev64, &eob, m, 0) : (put_pred(0, x, y, n, pred), (float)sse_block(0, x, y, n));
    } else {
      g_norec = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, m, P.ts ? 0 : 1, 0); g_norec = 0;
    }
    blk_t tm = {0}; tm.ymode = (uint8_t)m; tm.ad = (int8_t)ad; tm.uvmode = DC_PRED; tm.skip = n == 64 && !eob;
    int mb = mode_bits(x, y, n, &tm);
    J += E.lambda * mb * (1.0f / 256);
    if (J < bestY) {
      bestY = J; bestb.ymode = m; bestb.ad = ad; eob_y = eob; ytx = tx;
      if (n < 64) { recon_to(rec_y, lg, pred, lev, eob, tx); memcpy(q_y, lev, n * n * 2); }
      else { for (int r = 0; r < n; r++) memcpy(&rec_y[r * n], &E.rec[0][y + r][x], n); if (g_t64) memcpy(q_y, lev64, 32 * 32 * 2); }
    }
    if (n == 64) for (int r = 0; r < n; r++) memcpy(&E.rec[0][y + r][x], &save_rec[0][r * n], n);   // undo (only the 64x64 path writes E.rec here)
  }
  if (P.ts && n < 64 && ilog2(n) <= P.ilg && bestY < 1e29f) {      // second stage: identity transform for the winning mode
    predict_e(&edy, n, bestb.ymode, bestb.ad, pred);
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    g_norec = 1; float J = code_plane(0, x, y, n, pred, lev, &eob, &tx, bestb.ymode, 2, 0); g_norec = 0;
    blk_t tm = {0}; tm.ymode = bestb.ymode; tm.ad = bestb.ad; tm.uvmode = DC_PRED;
    J += E.lambda * mode_bits(x, y, n, &tm) * (1.0f / 256);
    if (J < bestY) {
      bestY = J; eob_y = eob; ytx = tx;
      recon_to(rec_y, lg, pred, lev, eob, tx);
      memcpy(q_y, lev, n * n * 2);
    }
  }
  // ---- 8x8 luma as four 4x4 transform blocks (tx_depth 1): each predicted from the reconstruction of the previous ones
  int best_txsp = 0, eob4_b[4] = {0}, tt4_b[4] = {0};
  if (g_txsel && n == 8 && bestY < 1e29f) {
    g_eox = x; g_eoy = y;
    int ext_a = y > 0 && !E.mi_skip[(y >> 2) - 1][x >> 2], ext_l = x > 0 && !E.mi_skip[y >> 2][(x >> 2) - 1];   // neighbour coefficient context (approximation)
    // candidates: the winning 8x8 mode, then the best g_txk - 1 others of an open-loop ranking (the 4x4 predictions use the
    // source as the not yet reconstructed neighbours), directional ones with their best angle delta
    int sm[16], sa[16], ns = 1;
    sm[0] = bestb.ymode; sa[0] = bestb.ad;
    if (g_txk > 1) {
      for (int r = 0; r < 8; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], 8);
      edges_t e4[4];
      for (int i = 0; i < 4; i++) get_edges(0, x + (i & 1) * 4, y + (i >> 1) * 4, 4, &e4[i]);
      int os[13], om[13];
      for (int m = 0; m < 13; m++) { os[m] = sad4x4s(e4, x, y, m, 0); om[m] = m; }
      for (int k2 = 0; k2 < 13 && ns < g_txk; k2++) {
        int bi = k2; for (int i = k2 + 1; i < 13; i++) if (os[i] < os[bi]) bi = i;
        int t = os[bi]; os[bi] = os[k2]; os[k2] = t; t = om[bi]; om[bi] = om[k2]; om[k2] = t;
        int m = om[k2], ad = 0;
        if (g_txa && is_directional(m)) { int bs = os[k2]; for (int a = -3; a <= 3; a++) if (a) { int s = sad4x4s(e4, x, y, m, a); if (s < bs) { bs = s; ad = a; } } }
        if (m == sm[0] && ad == sa[0]) continue;
        sm[ns] = m; sa[ns++] = ad;
      }
    }
    for (int ci = 0; ci < ns; ci++) {
      int m = sm[ci], ad = sa[ci];
      float J = 0; int16_t lv4[64]; int e4[4], t4[4], cul[4];
      for (int i = 0; i < 4; i++) {
        int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
        uint8_t p4[16]; predict(0, sx, sy, 4, m, ad, p4);
        int top = i & 2 ? cul[i - 2] : ext_a, left = i & 1 ? cul[i - 1] : ext_l;
        J += code_plane(0, sx, sy, 4, p4, lv4 + 16 * i, &e4[i], &t4[i], m, 1, txb_skip_ctx4[top][left]);   // writes E.rec (needed by the next 4x4)
        int s = 0; for (int j = 0; j < 16; j++) s += abs(lv4[16 * i + j]);
        cul[i] = s > 4 ? 4 : s;
      }
      blk_t tm = {0}; tm.ymode = (uint8_t)m; tm.ad = (int8_t)ad; tm.uvmode = DC_PRED; tm.txsp = 1;
      J += E.lambda * mode_bits(x, y, n, &tm) * (1.0f / 256);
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
  if (n >= 8 && bestY > E.lambda * P.pmin && pal_prep(0, x, y, n)) {
    static const int ksA[6] = {0, 2, 3, 4, 6, 8}, ksB[6] = {0, 3, 5, 8, 0, 0}, ksC[6] = {0, 4, 8, 0, 0, 0}, ksD[6] = {0, 5, 0, 0, 0, 0}; int kvm = P.kv ? P.kv : g_lowcol ? 2 : 0; const int *ks = kvm == 1 ? ksA : kvm == 2 ? ksC : kvm == 3 ? ksD : ksB; int seen = 0;
    for (int ki = 0; ki < (kvm == 1 ? 6 : kvm == 2 ? 3 : kvm == 3 ? 2 : 4); ki++) {
      if (ks[ki] && pnu_cur > P.pa) break;
      uint8_t cols[24] = {0}; int m = pal_build(0, ks[ki], cols);
      if (!m || (seen >> m & 1)) continue;
      seen |= 1 << m;
      pal_map_fill(0, x, y, n, cols, m);
      if (P.pg && E.lambda * pal_est > bestY) continue;
      blk_t t = {0}; t.ymode = DC_PRED; t.uvmode = DC_PRED; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8);
      pal_pred(0, x, y, n, &t, pred);
      float J; int16_t lev[32 * 32]; int eob = 0, tx = 0; static int16_t lev64p[32 * 32];
      if (n == 64) { if (g_t64) J = code_plane64(x, y, pred, lev64p, &eob, DC_PRED, 0); else { put_pred(0, x, y, n, pred); J = (float)sse_block(0, x, y, n); } }
      else { g_nowr = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, DC_PRED, 1, 0); g_nowr = 0; }
      t.skip = n == 64 && !eob;
      J += E.lambda * mode_bits(x, y, n, &t) * (1.0f / 256);
      if (J < bestY) {
        bestY = J; bestb.ymode = DC_PRED; bestb.ad = 0; eob_y = eob; ytx = tx; best_pn0 = m; memcpy(best_pc, cols, 8); best_txsp = 0;
        if (n < 64) recon_to(rec_y, lg, pred, lev, eob, tx); else for (int r = 0; r < n; r++) memcpy(&rec_y[r * n], &E.rec[0][y + r][x], n);
        for (int r = 0; r < n; r++) memcpy(&best_pm[0][r * n], &E.pm[0][y + r][x], n);
        if (n < 64) memcpy(q_y, lev, n * n * 2); else if (g_t64) memcpy(q_y, lev64p, 32 * 32 * 2);
      }
      if (n == 64) for (int r = 0; r < n; r++) memcpy(&E.rec[0][y + r][x], &save_rec[0][r * n], n);
    }
    if (best_pn0) for (int r = 0; r < n; r++) memcpy(&E.pm[0][y + r][x], &best_pm[0][r * n], n);
  }
  put_pred(0, x, y, n, rec_y);
  if (n < 64) memcpy(qy, q_y, n * n * 2); else if (g_t64) memcpy(qy, q_y, 32 * 32 * 2);
  b->pn[0] = (uint8_t)best_pn0; b->pn[1] = 0; memcpy(b->pc, best_pc, 8);
  b->ymode = bestb.ymode; b->ad = bestb.ad; b->eob[0] = (int16_t)eob_y; b->txtype = (uint8_t)ytx;
  b->txsp = (uint8_t)best_txsp; for (int i = 0; i < 4; i++) { b->eob4[i] = (int16_t)eob4_b[i]; b->tt4[i] = (uint8_t)tt4_b[i]; }
  // ---- chroma: DC or CfL
  float Jc = 0; int uvmode = DC_PRED, cfl_js = 0, cfl_idx = 0;
  int16_t lev_dc[2][32 * 32]; int eob_dc[2]; int tx_dc[2];
  uint8_t rec_dc[2][64 * 64];
  float J_dc = 0; edges_t edc[2];
  static int16_t lev64c[2][4][1024]; int eob64c[2][4] = {{0}};
  if (n == 64) {
    for (int p = 1; p < 3; p++) {
      for (int sub = 0; sub < 4; sub++) {
        int sx = (sub & 1) * 32, sy = (sub >> 1) * 32, tx64;
        uint8_t pp[32 * 32]; predict(p, x + sx, y + sy, 32, DC_PRED, 0, pp);
        if (g_t64) J_dc += code_plane(p, x + sx, y + sy, 32, pp, lev64c[p - 1][sub], &eob64c[p - 1][sub], &tx64, DC_PRED, 0, 10);
        else { put_pred(p, x + sx, y + sy, 32, pp); J_dc += (float)sse_block(p, x + sx, y + sy, 32); }
      }
      for (int r = 0; r < n; r++) memcpy(&rec_dc[p - 1][r * n], &E.rec[p][y + r][x], n);
    }
  } else {
    for (int p = 1; p < 3; p++) {
      get_edges(p, x, y, n, &edc[p - 1]);
      predict_e(&edc[p - 1], n, DC_PRED, 0, pred);
      g_nowr = 1; J_dc += code_plane(p, x, y, n, pred, lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7); g_nowr = 0;
      recon_to(rec_dc[p - 1], lg, pred, lev_dc[p - 1], eob_dc[p - 1], tx_dc[p - 1]);
    }
  }
  float J_cfl = 1e30f;
  int16_t lev_cfl[2][32 * 32]; int eob_cfl[2]; int tx_cfl[2]; uint8_t rec_cfl[2][64 * 64]; int alpha_sel[2] = {0, 0};
  if (n <= 32 && !(P.cs && eob_dc[0] == 0 && eob_dc[1] == 0)) {
    int ac[32 * 32]; cfl_ac(x, y, n, ac);
    J_cfl = 0;
    uint8_t ppx[2][32 * 32]; long s_dc = 0, s_cfl = 0;
    for (int p = 1; p < 3; p++) {
      uint8_t dc[32 * 32]; predict_e(&edc[p - 1], n, DC_PRED, 0, dc);
      int bestA = 0, bestS = 1 << 30;
      long sxy = 0, sxx = 0, s0 = 0;
      for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - dc[r * n + c]; s0 += d * d; sxy += (long)d * ac[r * n + c]; sxx += (long)ac[r * n + c] * ac[r * n + c]; }
      int est = sxx ? (int)((sxy * 64 + (sxy >= 0 ? sxx / 2 : -sxx / 2)) / sxx) : 0;
      est = clampi(est, -16, 16);
      for (int a = clampi(est - 1, -16, 16); a <= clampi(est + 1, -16, 16); a++) {
        uint8_t pp[32 * 32]; cfl_pred(dc, ac, n, a, pp);
        int s = 0;
        for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - pp[r * n + c]; s += d * d; }
        if (s < bestS) { bestS = s; bestA = a; }
      }
      alpha_sel[p - 1] = bestA; s_dc += s0; s_cfl += bestS;
      cfl_pred(dc, ac, n, bestA, ppx[p - 1]);
    }
    if (s_cfl * 100 > s_dc * P.cg) { J_cfl = 1e30f; alpha_sel[0] = alpha_sel[1] = 0; }
    else for (int p = 1; p < 3; p++) {
      g_nowr = 1; J_cfl += code_plane(p, x, y, n, ppx[p - 1], lev_cfl[p - 1], &eob_cfl[p - 1], &tx_cfl[p - 1], DC_PRED, 0, 7); g_nowr = 0;
      recon_to(rec_cfl[p - 1], lg, ppx[p - 1], lev_cfl[p - 1], eob_cfl[p - 1], tx_cfl[p - 1]);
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
  if (n >= 8 && (c_dc < c_cfl ? c_dc : c_cfl) - J_dc * 0 > E.lambda * P.pmin && (!P.uvp || b->pn[0]) && pal_prep(1, x, y, n)) {
    static const int ks[4] = {0, 3, 5, 8}; int seen = 0;
    for (int ki = 0; ki < 4; ki++) {
      uint8_t cols[16] = {0}; int m = pal_build(1, ks[ki], cols);
      if (!m || (seen >> m & 1)) continue;
      seen |= 1 << m;
      pal_map_fill(1, x, y, n, cols, m);
      if (P.pg && E.lambda * pal_est > (c_dc < c_cfl ? c_dc : c_cfl) - (c_dc - J_dc)) continue;
      blk_t t = tb; t.uvmode = DC_PRED; t.cfl_js = t.cfl_idx = 0; t.pn[1] = (uint8_t)m; memcpy(t.pc + 8, cols, 16);
      float J = 0; int16_t lev[2][32 * 32]; int eob[2] = {0, 0}, tx[2]; uint8_t pp2[2][32 * 32];
      for (int p = 1; p < 3; p++) {
        pal_pred(p, x, y, n, &t, pred);
        if (n == 64) { put_pred(p, x, y, n, pred); J += (float)sse_block(p, x, y, n); }
        else { memcpy(pp2[p - 1], pred, n * n); g_nowr = 1; J += code_plane(p, x, y, n, pred, lev[p - 1], &eob[p - 1], &tx[p - 1], DC_PRED, 0, 7); g_nowr = 0; }
      }
      J += E.lambda * mode_bits(x, y, n, &t) / 256.0f;
      if (J < c_pal) {
        c_pal = J; best_pn1 = m; memcpy(best_upc, cols, 16);
        for (int p = 1; p < 3; p++) {
          eob_pal[p - 1] = eob[p - 1];
          if (n < 64) { memcpy(lev_pal[p - 1], lev[p - 1], n * n * 2); recon_to(rec_pal[p - 1], lg, pp2[p - 1], lev[p - 1], eob[p - 1], tx[p - 1]); }
          else for (int r = 0; r < n; r++) memcpy(&rec_pal[p - 1][r * n], &E.rec[p][y + r][x], n);
        }
        for (int r = 0; r < n; r++) memcpy(&best_pm[1][r * n], &E.pm[1][y + r][x], n);
      }
    }
  }
  if (best_pn1 && c_pal < c_dc && c_pal < c_cfl) {
    uvmode = DC_PRED; Jc = c_pal - (c_dc - J_dc);   // only the incremental mode bits count
    for (int p = 1; p < 3; p++) {
      put_pred(p, x, y, n, rec_pal[p - 1]);
      if (n < 64) memcpy(qcoef(p, x, y), lev_pal[p - 1], n * n * 2);
      b->eob[p] = (int16_t)(n < 64 ? eob_pal[p - 1] : 0);
      if (n == 64) memset(b->eob64[p - 1], 0, sizeof b->eob64[0]);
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
    if (n == 64) {
      for (int p = 1; p < 3; p++) {
        put_pred(p, x, y, n, rec_dc[p - 1]);
        int any = 0;
        for (int sub = 0; sub < 4; sub++) { b->eob64[p - 1][sub] = (int16_t)eob64c[p - 1][sub]; any |= eob64c[p - 1][sub]; memcpy(qcoef(p, x, y) + sub * 1024, lev64c[p - 1][sub], 1024 * 2); }
        b->eob[p] = (int16_t)any;
      }
    }
    else for (int p = 1; p < 3; p++) {
      put_pred(p, x, y, n, rec_dc[p - 1]);
      memcpy(qcoef(p, x, y), lev_dc[p - 1], n * n * 2);
      b->eob[p] = (int16_t)eob_dc[p - 1];
    }
  }
  b->uvmode = (uint8_t)uvmode; b->cfl_js = (uint8_t)cfl_js; b->cfl_idx = (uint8_t)cfl_idx;
  b->skip = (b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0);
  if (n == 64 && !g_t64) b->skip = 1;
  bestJ = bestY + Jc;
  { int mx = 0; for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = abs(E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]); if (d > mx) mx = d; } E.last_sse = (float)mx; }
  set_mi(x, y, n, b->skip, b->ymode, b->txsp ? 4 : n);
  (void)save_q; (void)lg;
  return bestJ;
}
