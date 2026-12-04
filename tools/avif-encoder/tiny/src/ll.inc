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

// Leaf evaluation for the lossless frame: 4x4 blocks code the exact residual, larger blocks only exist as
// exact palettes (<= 8 distinct values, zero residual). Returns J = lambda * bits (distortion is zero).
static float eval_ll(int x, int y, int lvl) {
  int n = 4 << lvl;
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  memset(b, 0, sizeof *b);
  b->lvl = (uint8_t)lvl;
  if (lvl > 0) {
    int nu = pal_prep(0, x, y, n);
    if (nu < 1 || nu > 8) return 1e30f;
    uint8_t cols[24] = {0}; int m;
    if (nu == 1) { int v = pu[0][0]; if (v < 255) { cols[0] = (uint8_t)v; cols[1] = (uint8_t)(v + 1); } else { cols[0] = 254; cols[1] = 255; } m = 2; }
    else m = pal_build(0, 0, cols);
    if (!m) return 1e30f;
    pal_map_fill(0, x, y, n, cols, m);
    b->pn[0] = (uint8_t)m; memcpy(b->pc, cols, 8); b->ymode = DC_PRED; b->skip = 1;
    for (int r = 0; r < n; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], n);
    float J = E.lambda * mode_bits(x, y, n, b) * (1.0f / 256);
    set_mi(x, y, n, 1, DC_PRED);
    return J;
  }
  float bestJ = 1e30f; uint8_t pred[16];
  for (int m = 0; m < 13; m++) {
    predict(0, x, y, 4, m, 0, pred);
    int res[16]; int16_t lev[16];
    for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) res[r * 4 + c] = E.src[0][y + r][x + c] - pred[r * 4 + c];
    fwht4(res, lev);
    for (int i = 0; i < 16; i++) lev[i] = (int16_t)(lev[i] / 4);
    int eob = 0; for (int c = 0; c < 16; c++) if (lev[scan4[c]]) eob = c + 1;
    sink_t k = {0, 0};
    code_txb(&k, 0, 2, lev, eob, TX_DCT, m, 0, 0);
    blk_t t = {0}; t.ymode = (uint8_t)m; t.skip = eob == 0;
    float J = E.lambda * (k.cost + mode_bits(x, y, 4, &t)) * (1.0f / 256);
    if (J < bestJ) { bestJ = J; b->ymode = (uint8_t)m; b->eob[0] = (int16_t)eob; b->skip = eob == 0; memcpy(qcoef(0, x, y), lev, 32); }
  }
  for (int r = 0; r < 4; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], 4);
  set_mi(x, y, 4, b->skip, b->ymode);
  return bestJ;
}
