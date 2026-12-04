
// ================================================================ coefficient coding
static const uint16_t *scan_tab[4] = {scan4, scan8, scan16, scan32};
static uint16_t iscan_tab[4][1024];
static uint16_t cp_ix[4][1024];     // per scan index: index into the padded level array, base-context offset, coeff_br context offset
static int8_t cp_nz[4][1024];
static uint8_t cp_br[4][1024];
static uint16_t lvq[36 * 36];       // padded level array shared by code_txb_cost (all zero between calls)
static const int8_t *nzoff_tab[4] = {nzoff4, nzoff8, nzoff16, nzoff32};
static void init_iscan(void) {
  for (int t = 0; t < 4; t++) for (int i = 0; i < (16 << (2 * t)); i++) iscan_tab[t][scan_tab[t][i]] = (uint16_t)i;
  for (int t = 0; t < 4; t++) {
    int n = 4 << t, S_ = n + 4;
    for (int c = 0; c < n * n; c++) {
      int pos = scan_tab[t][c], row = pos & (n - 1), col = pos >> (t + 2);
      cp_ix[t][c] = (uint16_t)(col * S_ + row); cp_nz[t][c] = nzoff_tab[t][pos];
      cp_br[t][c] = (uint8_t)(pos == 0 ? 0 : (row < 2 && col < 2) ? 7 : 14);
    }
  }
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
  int lge = lg > 5 ? 5 : lg, te = lge - 2, n = 1 << lge;      // 64-point transforms code only their 32x32 low-frequency corner
  CoefCtx *cc = &E.cc;
  S(k, cc->txb_skip[txs][skip_ctx], eob == 0, 2);
  if (eob == 0) return 0;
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
  const uint16_t *scan = scan_tab[te];
  const int8_t *nzo = nzoff_tab[te];
  int S_ = n + 4;
  uint8_t lv[36 * 36], l3[36 * 36];
  memset(lv, 0, (size_t)S_ * (n + 4)); memset(l3, 0, (size_t)S_ * (n + 4));
  for (int c = 0; c < eob; c++) { int pos = scan[c]; int a = abs(lev[pos]); int ix = (pos >> lge) * S_ + (pos & (n - 1)); lv[ix] = a > 63 ? 63 : a; l3[ix] = a > 3 ? 3 : a; }
  for (int c = eob - 1; c >= 0; c--) {
    int pos = scan[c], row = pos & (n - 1), col = pos >> lge, level = abs(lev[pos]);
    int *dummy = 0; (void)dummy;
    const uint8_t *q = lv + col * S_ + row;
    if (c == eob - 1) {
      int ctx = c == 0 ? 0 : c <= (n * n) / 8 ? 1 : c <= (n * n) / 4 ? 2 : 3;
      S(k, cc->base_eob[txs][pt][ctx], (level > 3 ? 3 : level) - 1, 3);
    } else {
      int ctx;
      if (pos == 0) ctx = 0;
      else {
        const uint8_t *q3 = l3 + col * S_ + row;
        int mag = q3[1] + q3[S_] + q3[S_ + 1] + q3[2] + q3[2 * S_];
        ctx = ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + nzo[pos];
      }
      S(k, cc->base[txs][pt][ctx], level > 3 ? 3 : level, 4);
    }
    if (level > 2) {
      int mag = q[1] + q[S_] + q[S_ + 1];
      mag = (mag + 1) >> 1; if (mag > 6) mag = 6;
      int ctx = pos == 0 ? mag : (row < 2 && col < 2) ? mag + 7 : mag + 14;
      cdf_t *cdf = cc->br[txs > 3 ? 3 : txs][pt][ctx];   // libaom: AOMMIN(txs_ctx, TX_32X32)
      int base_range = level - 3;
      for (int idx = 0; idx < 12; idx += 3) {
        int kk = base_range - idx; if (kk > 3) kk = 3;
        S(k, cdf, kk, 4);
        if (kk < 3) break;
      }
    }
  }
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

// Cost-only version of code_txb (no range coder): same symbols in the same order, accumulated in a local.
static int code_txb_cost(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                         int skip_ctx, int dcs_ctx) {
  int t = lg - 2, pt = plane > 0, txs = t;
  int lge = lg > 5 ? 5 : lg, te = lge - 2, n = 1 << lge;
  CoefCtx *cc = &E.cc;
  int cost = sym_cost(cc->txb_skip[txs][skip_ctx], eob == 0);
  if (eob == 0) { k->cost += cost; return 0; }
  if (plane == 0 && lg <= 4 && !E.lossless) {
    int set = lg == 4 ? 2 : 1, o = lg == 4 ? 0 : 2;
    int sym = txtype == TX_IDTX ? 0 : txtype == TX_DCT ? 1 : txtype == TX_ADST_ADST ? 2 + o : txtype == TX_ADST_DCT ? 3 + o : 4 + o;
    cost += sym_cost(E.mc.intra_ext_tx[set][t][ymode], sym);
  }
  int pt_tok = 1;
  while (pt_tok < 11 && eob >= eob_start[pt_tok + 1]) pt_tok++;
  int extra = eob - eob_start[pt_tok];
  switch (lg) {
    case 2: cost += sym_cost(cc->eob16[pt][0], pt_tok - 1); break;
    case 3: cost += sym_cost(cc->eob64[pt][0], pt_tok - 1); break;
    case 4: cost += sym_cost(cc->eob256[pt][0], pt_tok - 1); break;
    default: cost += sym_cost(cc->eob1024[pt][0], pt_tok - 1); break;
  }
  int nb = eob_bits[pt_tok];
  if (nb > 0) cost += sym_cost(cc->eob_extra[txs][pt][pt_tok - 3], (extra >> (nb - 1)) & 1) + 256 * (nb - 1);
  const uint16_t *scan = scan_tab[te], *ixt = cp_ix[te];
  const int8_t *nzt = cp_nz[te];
  const uint8_t *brt = cp_br[te];
  int S_ = n + 4;
  // Every context neighbour of a coefficient (right / below) comes later in the scan (checked for all four scans), so the level array
  // is filled on the fly while walking the scan backwards: only the non-zero levels are written.
  cdf_t (*base)[5] = cc->base[txs][pt];
  cdf_t (*br)[5] = cc->br[txs][pt];
  int cul = 0, nnz = 0;
  for (int c = eob - 1; c >= 0; c--) {
    int level = abs(lev[scan[c]]);
    const uint16_t *q = lvq + ixt[c];
    int lc = level > 3 ? 3 : level;
    if (c == eob - 1) {
      int ctx = c == 0 ? 0 : c <= (n * n) / 8 ? 1 : c <= (n * n) / 4 ? 2 : 3;
      cost += sym_cost(cc->base_eob[txs][pt][ctx], lc - 1);
    } else {
      int ctx = 0;
      if (c) {
        int mag = (q[1] + q[S_] + q[S_ + 1] + q[2] + q[2 * S_]) >> 12;
        ctx = ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + nzt[c];
      }
      cost += sym_cost(base[ctx], lc);
    }
    if (level) {
      cul += level; nnz++;
      lvq[ixt[c]] = (uint16_t)((level > 63 ? 63 : level) | (lc << 12));
      if (level > 2) {
        int mag = ((q[1] + q[S_] + q[S_ + 1]) & 0xfff);
        mag = (mag + 1) >> 1; if (mag > 6) mag = 6;
        const cdf_t *cdf = br[mag + brt[c]];
        int base_range = level - 3;
        for (int idx = 0; idx < 12; idx += 3) {
          int kk = base_range - idx; if (kk > 3) kk = 3;
          cost += sym_cost(cdf, kk);
          if (kk < 3) break;
        }
        if (level > 14) { int x = level - 15 + 1, len = 32 - __builtin_clz(x); cost += 256 * (2 * len - 1); }
      }
    }
  }
  for (int c = 0; c < eob; c++) lvq[ixt[c]] = 0;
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
