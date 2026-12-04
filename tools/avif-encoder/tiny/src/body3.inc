
// ================================================================ coefficient coding
static const uint16_t *scan_tab[4] = {scan4, scan8, scan16, scan32};
static uint16_t iscan_tab[4][1024];
static void init_iscan(void) { for (int t = 0; t < 4; t++) for (int i = 0; i < (16 << (2 * t)); i++) iscan_tab[t][scan_tab[t][i]] = (uint16_t)i; }
static const int8_t *nzoff_tab[4] = {nzoff4, nzoff8, nzoff16, nzoff32};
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
static int code_txb(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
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
