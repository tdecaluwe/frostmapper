
// ================================================================ partition decision

static int part_ctx_dec(int x, int y, int lvl) {
  int x4 = x >> 2, y4 = y >> 2;
  int ab = y > 0 && mi_lvl[y4 - 1][x4] < lvl, lf = x > 0 && mi_lvl[y4][x4 - 1] < lvl;
  return (lvl - 1) * 4 + lf * 2 + ab;
}
static void set_lvl(int x, int y, int n, int lvl) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) mi_lvl[(y >> 2) + r][(x >> 2) + c] = lvl;
}

static int coarse_ok(int x, int y, int n) {
  int mn = 255, mx = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int v = E.src[0][y + r][x + c]; if (v < mn) mn = v; if (v > mx) mx = v; }
  if (mx - mn <= E.settings->rng) return 1;
  int nu = pal_prep(0, x, y, n);
  return nu >= 2 && nu <= (g_lowcol || !E.settings->pnl ? E.settings->pnu : 10);   // pnl: the 16-value whole-block try only pays on palette-quantised tiles
}

// Stop gate (g_sge): a block whose smooth source areas would keep visible error in the unsplit result must be searched further:
// that error shows as plateaus and stray texture where nothing masks it. Textured areas keep the early stop.
static int stop_gate(int x, int y, int n) {
  if (E.settings->sge <= 0) return 0;
  int b = E.settings->sgb, bb = b * b;
  for (int by = 0; by < n; by += b) for (int bx = 0; bx < n; bx += b) {
    int mn = 255, mx = 0; long se = 0, s1 = 0, s2 = 0, es[3] = {0, 0, 0};
    for (int r = 0; r < b; r++) for (int c = 0; c < b; c++) {
      int v = E.src[0][y + by + r][x + bx + c]; mn = v < mn ? v : mn; mx = v > mx ? v : mx; s1 += v; s2 += v * v;
      for (int p = 0; p < 3; p++) { int d = E.src[p][y + by + r][x + bx + c] - E.rec[p][y + by + r][x + bx + c]; se += d * d; es[p] += d; }
    }
    if (mx - mn > E.settings->sgr) continue;
    float e = E.settings->sgd ? (float)(es[0] * es[0] + es[1] * es[1] + es[2] * es[2]) / bb : (float)se;
    float var = ((float)s2 - (float)s1 * s1 / bb) / bb;
    if (e > E.settings->sge * 3 * bb + E.settings->sgf * var * 3 * bb) return 1;
  }
  return 0;
}

static float activity(int x, int y, int n) {
  int s = 0;
  for (int r = 0; r < n - 1; r++) for (int c = 0; c < n - 1; c++) {
    int v = E.src[0][y + r][x + c];
    s += abs(E.src[0][y + r][x + c + 1] - v) + abs(E.src[0][y + r + 1][x + c] - v);
  }
  return s * 16 / (n * n);          // x16 fixed point mean gradient
}

#ifdef TINY_DEV
#include <time.h>
#include <stdio.h>

static int ncol(int x, int y, int n) {   // distinct RGB colours in a block (n <= 64)
  static uint32_t seen[4096]; int k = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    uint32_t v = E.src[0][y + r][x + c] | E.src[1][y + r][x + c] << 8 | E.src[2][y + r][x + c] << 16, i;
    for (i = 0; i < (uint32_t)k && seen[i] != v; i++) ;
    if (i == (uint32_t)k && k < 4096) seen[k++] = v;
  }
  return k;
}
#endif
// ramp skip (ultra): a 16 px block whose source is mostly a gentle ramp (quiet 3x3 range <= 14 and 1 <= |dx| + |dy| <= 8) with enough range would band as one
// block, so its whole-block try is skipped and only its children are searched. g_rpk = ramp share per 256 px (0 = off), g_rpq = minimum range x 8 / quantiser step.
static uint8_t g_rc8[FH / 8][FW / 8], g_mn8[FH / 8][FW / 8], g_mx8[FH / 8][FW / 8];   // per 8x8 cell: ramp pixels, source luma min / max
static void ramp_prep(void) {
  static uint8_t mn[FH][FW], mx[FH][FW], rp[FH][FW];
  for (int r = 0; r < FH; r++) {                   // separable 3x3 min / max: rows (edges clamped)
    const uint8_t *s = E.src[0][r];
    mn[r][0] = s[0] < s[1] ? s[0] : s[1]; mx[r][0] = s[0] > s[1] ? s[0] : s[1];
    for (int c = 1; c < FW - 1; c++) { int a = s[c - 1], b = s[c], d = s[c + 1], lo = a < b ? a : b, hi = a > b ? a : b; mn[r][c] = (uint8_t)(lo < d ? lo : d); mx[r][c] = (uint8_t)(hi > d ? hi : d); }
    mn[r][FW - 1] = s[FW - 2] < s[FW - 1] ? s[FW - 2] : s[FW - 1]; mx[r][FW - 1] = s[FW - 2] > s[FW - 1] ? s[FW - 2] : s[FW - 1];
  }
  for (int r = 0; r < FH; r++) {
    const uint8_t *n0 = mn[r > 0 ? r - 1 : 0], *n1 = mn[r], *n2 = mn[r < FH - 1 ? r + 1 : FH - 1], *x0 = mx[r > 0 ? r - 1 : 0], *x1 = mx[r], *x2 = mx[r < FH - 1 ? r + 1 : FH - 1];
    const uint8_t *s = E.src[0][r], *u = E.src[0][r > 0 ? r - 1 : 0], *d = E.src[0][r < FH - 1 ? r + 1 : FH - 1];
    for (int c = 0; c < FW; c++) {
      int lo = n0[c] < n1[c] ? n0[c] : n1[c], hi = x0[c] > x1[c] ? x0[c] : x1[c]; lo = lo < n2[c] ? lo : n2[c]; hi = hi > x2[c] ? hi : x2[c];
      int c0 = c > 0 ? c - 1 : 0, c1 = c < FW - 1 ? c + 1 : FW - 1, g = abs(s[c1] - s[c0]) + abs(d[c] - u[c]);
      rp[r][c] = (uint8_t)((hi - lo <= 14) & (g >= 1) & (g <= 8));
    }
    if (!(r & 7)) for (int j = 0; j < FW / 8; j++) { g_rc8[r >> 3][j] = 0; g_mn8[r >> 3][j] = 255; g_mx8[r >> 3][j] = 0; }
    for (int j = 0; j < FW / 8; j++) {
      int a = 0, lo = g_mn8[r >> 3][j], hi = g_mx8[r >> 3][j];
      for (int c = 8 * j; c < 8 * j + 8; c++) { a += rp[r][c]; lo = s[c] < lo ? s[c] : lo; hi = s[c] > hi ? s[c] : hi; }
      g_rc8[r >> 3][j] += (uint8_t)a; g_mn8[r >> 3][j] = (uint8_t)lo; g_mx8[r >> 3][j] = (uint8_t)hi;
    }
  }
}
static float decide(int x, int y, int lvl);
static float decide_block(int x, int y, int lvl) {
  int n = 4 << lvl, idx = (y / n) * (FW / n) + (x / n);
  int try_none = lvl <= E.settings->ml || lvl < (PH(ph_part) ? 2 : E.settings->cl) || coarse_ok(x, y, n);
  if (lvl == 3 && E.settings->a32 > 0 && !try_none && activity(x, y, n) <= E.settings->a32 * 16) try_none = 1;
  if (E.lossless) try_none = lvl == 0 || (pal_prep(0, x, y, n) >= 1 && (pnu <= 8 || (E.settings->llr && lvl <= E.settings->llm)));
  if (!E.lossless && try_none && lvl >= E.settings->al && lvl > E.settings->ml && activity(x, y, n) > E.settings->a2 * 16) try_none = 0;
  if (E.settings->rpk > 0 && lvl == 2 && !E.lossless && try_none && lvl > E.settings->ml) {   // ramp skip: no whole-block try on a ramp-heavy 16 px block
    int rc = 0, lo = 255, hi = 0;
    for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) { int cy = (y >> 3) + i, cx = (x >> 3) + j; rc += g_rc8[cy][cx]; lo = g_mn8[cy][cx] < lo ? g_mn8[cy][cx] : lo; hi = g_mx8[cy][cx] > hi ? g_mx8[cy][cx] : hi; }
    rc = rc * 256 / (n * n);
    if (rc >= E.settings->rpk && (hi - lo) * 8 >= E.settings->rpq * E.acq) try_none = 0;
  }
  float jn = try_none ? (E.lossless ? eval_ll(x, y, lvl) : eval_leaf(x, y, lvl)) : 1e30f;
  if (lvl == (E.lossless ? 0 : E.settings->ml)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  // lossless: an 8x8 palette below g_lls bits, or any 8x8 palette when g_llsf and the frame has no smooth ramps (g_llsm), is almost never beaten by four 4x4 blocks: skip the split
  if (E.lossless && lvl == 1 && jn < 1e29f && (jn < E.settings->lls || (E.settings->llsf && !g_llsm))) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  // accurate skip block: stop. Not for palette blocks: a palette is accurate almost by construction but its colour map can
  // cost far more than the split (flat areas with a few stray pixels or faint lines: up to 2x the bytes at equal PSNR).
  if (!E.lossless && try_none) { blk_t *bb = &E.bl[lvl][idx]; if (E.settings->et > 0 && bb->skip && E.last_sse <= E.settings->et && !bb->pn[0] && !bb->pn[1]) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; } }
  if ((PH(ph_part) ? E.settings->smp > -50 : E.settings->sm) && !E.lossless && try_none && lvl == (PH(ph_part) ? 1 : 2)) {   // learned stop (maps: 16x16, photos: 8x8): predicted split gain per unit of search time
    int h = n >> 1; long se = 0, qx = 0; float qmu[4], mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h; long qs = 0; float m = 0;
      for (int r = 0; r < h; r++) for (int c = 0; c < h; c++) {
        int v = E.src[0][oy + r][ox + c]; m += v; var += (float)v * v;
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + c] - E.rec[p][oy + r][ox + c]; qs += d * d; }
      }
      qmu[i] = m / (h * h); mu += m; se += qs; qx = qs > qx ? qs : qx;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    float q = (float)E.acq * (1.0f / 8);
    float f[6] = {se / (q * q * n * n * 3 / 12.0f), (jn - se) / E.lambda / (n * n), activity(x, y, n), se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0, jn};
    static const float wm[7] = {5.9280f, -0.3580f, -0.4645f, 7.2614f, 3.6878f, 0.5922f, -8.4552f},   // fitted on map tiles
                       wp[7] = {-6.2368f, 1.8480f, -0.1794f, 3.5993f, 3.2912f, 0.1435f, -4.1278f};  // fitted on photo tiles
    const float *w = PH(ph_part) ? wp : wm;
    float sc = w[6]; for (int i = 0; i < 6; i++) sc += w[i] * 0.6931f * flog2(1 + (f[i] < 0 ? -f[i] : f[i]));
    if (sc < (PH(ph_part) ? E.settings->smp : g_lowcol ? E.settings->sml : E.settings->smt) && !stop_gate(x, y, n)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  }
  if (!E.lossless && !PH(ph_part) && try_none && lvl >= 1 && lvl <= E.settings->spl && (lvl == 1 ? E.settings->sp8 : E.settings->sp) && (lvl != 2 || !E.settings->sm)) {     // good-enough block: do not search smaller partitions
    long se = 0;
    for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    if ((float)se * 100.0f <= (lvl == 1 ? E.settings->sp8 : E.settings->sp) * q * q * (n * n) * 3 / 12.0f && (E.settings->spm <= 0 || E.last_sse <= E.settings->spm * q) && (E.settings->spa <= 0 || activity(x, y, n) <= E.settings->spa * 16) && (E.settings->spr <= 0 || lvl == 1 || jn - (float)se <= E.settings->spr * E.lambda * (n * n)) && !stop_gate(x, y, n)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  }
  int pc = part_ctx_dec(x, y, lvl), nsym = lvl == 1 ? 4 : 10;
  sink_t k = {0, 0};
  S(&k, E.mc.partition[pc], 0, nsym);
  jn += E.lambda * k.cost / 256.0f;
  // snapshot the NONE result
  static uint8_t sr[5][3][64 * 64]; static int16_t sq[5][3][64 * 64];
  for (int p = 0; p < 3; p++) {
    for (int r = 0; r < n; r++) memcpy(&sr[lvl][p][r * n], &E.rec[p][y + r][x], n);
    memcpy(sq[lvl][p], qcoef(p, x, y), n * n * 2);
  }
  blk_t save_b = E.bl[lvl][idx];
  static uint8_t spm[5][2][64 * 64];
  for (int q = 0; q < 2; q++) for (int r = 0; r < n; r++) memcpy(&spm[lvl][q][r * n], &E.pm[q][y + r][x], n);
  uint8_t svs[16][16], svy[16][16], svt[16][16]; // mi arrays of the area (up to 64x64 = 16x16 cells)
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) { svs[r][c] = E.mi_skip[(y >> 2) + r][(x >> 2) + c]; svy[r][c] = E.mi_ymode[(y >> 2) + r][(x >> 2) + c]; svt[r][c] = E.mi_tx[(y >> 2) + r][(x >> 2) + c]; }
  sink_t k2 = {0, 0};
  S(&k2, E.mc.partition[pc], 3, nsym);
  float js = E.lambda * k2.cost / 256.0f;
  int h = n >> 1;
  set_lvl(x, y, n, lvl - 1);   // children see neighbours at their own level; set by each child
#ifdef TINY_DEV
  struct timespec t0d, t1d; if (E.settings->slog) clock_gettime(CLOCK_MONOTONIC, &t0d);
#endif
  for (int i = 0; i < 4; i++) js += decide(x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
#ifdef TINY_DEV
  if (E.settings->slog && try_none) {   // split-decision features vs outcome (dev only)
    clock_gettime(CLOCK_MONOTONIC, &t1d);
    long se = 0; for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - sr[lvl][p][r * n + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    int nc = ncol(x, y, n), qm = 0, qs = 0; long qse[4] = {0}; float qmu[4] = {0}, mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h, c = ncol(ox, oy, h); qm = c > qm ? c : qm; qs += c;
      for (int r = 0; r < h; r++) for (int cc = 0; cc < h; cc++) {
        int v = E.src[0][oy + r][ox + cc]; qmu[i] += v; mu += v; var += (float)v * v;
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + cc] - sr[lvl][p][(oy - y + r) * n + ox - x + cc]; qse[i] += d * d; }
      }
      qmu[i] /= h * h;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    long qx = 0; for (int i = 0; i < 4; i++) qx = qse[i] > qx ? qse[i] : qx;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    fprintf(stderr, "XF %d %.3f %.3f\n", qs, se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0);
    fprintf(stderr, "SPLIT %d %d %d %.4f %.4f %d %d %d %d %d %.1f %.1f %.1f\n", lvl, x, y, se / (q * q * n * n * 3 / 12.0f), (jn - se) / E.lambda / (n * n), (int)activity(x, y, n), nc, qm, save_b.pn[0], save_b.skip, jn, js,
            (t1d.tv_sec - t0d.tv_sec) * 1e6 + (t1d.tv_nsec - t0d.tv_nsec) * 1e-3);
  }
#endif
  if (jn <= js) {
    E.split[lvl][idx] = 0;
    for (int p = 0; p < 3; p++) {
      for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], &sr[lvl][p][r * n], n);
      memcpy(qcoef(p, x, y), sq[lvl][p], n * n * 2);
    }
    E.bl[lvl][idx] = save_b;
    for (int q = 0; q < 2; q++) for (int r = 0; r < n; r++) memcpy(&E.pm[q][y + r][x], &spm[lvl][q][r * n], n);
    for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) { E.mi_skip[(y >> 2) + r][(x >> 2) + c] = svs[r][c]; E.mi_ymode[(y >> 2) + r][(x >> 2) + c] = svy[r][c]; E.mi_tx[(y >> 2) + r][(x >> 2) + c] = svt[r][c]; }
    set_lvl(x, y, n, lvl);
    return jn;
  }
  E.split[lvl][idx] = 1;
  return js;
}

static float decide(int x, int y, int lvl) {
#ifdef TINY_CPP_TUNING
  if (E.activation) {
    const auto *previous = E.settings;
    const tuning::BlockKey key{(uint32_t)x, (uint32_t)y, (uint32_t)lvl};
    E.settings = (tuning::hash(key, tuning::Knob::linear_work) >> 24) < E.activation
                   ? E.expensive : E.inexpensive;
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
    return cost;
  }
#endif
  return decide_block(x, y, lvl);
}

// ================================================================ decision stats (TINY_STATS / TINY_DEV builds only)
// Counts what the write pass actually coded, per frame kind (0 = colour, 1 = alpha). Pure bookkeeping: compiled out of the
// shipped modules, and the bitstream does not depend on it. Field names in order: tiny_stats_names() (comma-separated).
#ifdef TINY_STATS
#define TS_FIELDS X(bytes) X(qidx) X(photo) X(gphoto) X(lowcol) X(ncolours) X(ief) X(txsel) X(lf0) X(lf1) \
  X(cdef_y_pri) X(cdef_y_sec) X(cdef_uv_pri) X(cdef_uv_sec) X(blk4) X(blk8) X(blk16) X(blk32) X(blk64) X(skip) \
  X(pal_y) X(pal_uv) X(cfl) X(uv_dir) X(uv_dc) X(uv_smooth) X(uv_paeth) X(y_dc) X(y_dir) X(y_smooth) X(y_paeth) X(angle_delta) \
  X(uv_angle_delta) X(tx4split) X(tx_dct) X(tx_adst_dct) X(tx_dct_adst) X(tx_adst_adst) X(tx_idtx) X(tx_other) X(nz_y) X(nz_uv) X(speed_class)
#define X(n) TS_##n,
enum { TS_FIELDS TS_N };
#undef X
#define X(n) #n ","
static const char ts_names[] = TS_FIELDS;
#undef X
static int tiny_st[2][TS_N];
int *tiny_stats(void) { return &tiny_st[0][0]; }
int tiny_stats_count(void) { return TS_N; }
const char *tiny_stats_names(void) { return ts_names; }
void tiny_stats_reset(void) { memset(tiny_st, 0, sizeof tiny_st); memset(tiny_wk, 0, sizeof tiny_wk); }
#define X(n) #n ","
static const char wk_names[] = WK_FIELDS;
#undef X
uint64_t *tiny_work(void) { return tiny_wk; }            // work counters of the encodes since tiny_stats_reset (av1_head.inc)
int tiny_work_count(void) { return WK_N; }
const char *tiny_work_names(void) { return wk_names; }
static void ts_tx(int *s, int t) { s[t == TX_DCT ? TS_tx_dct : t == TX_ADST_DCT ? TS_tx_adst_dct : t == TX_DCT_ADST ? TS_tx_dct_adst : t == TX_ADST_ADST ? TS_tx_adst_adst : t == TX_IDTX ? TS_tx_idtx : TS_tx_other]++; }
static void ts_block(const blk_t *b, int lvl) {
  int *s = tiny_st[E.aux];
  s[TS_blk4 + lvl]++; s[TS_skip] += b->skip; s[TS_pal_y] += b->pn[0] > 0; s[TS_pal_uv] += b->pn[1] > 0;
  s[TS_y_dc] += b->ymode == DC_PRED; s[TS_y_dir] += is_directional(b->ymode); s[TS_y_paeth] += b->ymode == PAETH_PRED;
  s[TS_y_smooth] += b->ymode >= SMOOTH_PRED && b->ymode <= SMOOTH_H_PRED; s[TS_angle_delta] += is_directional(b->ymode) && b->ad;
  if (!E.mono) {
    s[TS_cfl] += b->uvmode == UV_CFL; s[TS_uv_dc] += b->uvmode == DC_PRED; s[TS_uv_dir] += is_directional(b->uvmode);
    s[TS_uv_smooth] += b->uvmode >= SMOOTH_PRED && b->uvmode <= SMOOTH_H_PRED; s[TS_uv_paeth] += b->uvmode == PAETH_PRED;
    s[TS_uv_angle_delta] += is_directional(b->uvmode) && b->uad;
  }
  s[TS_tx4split] += b->txsp;
  if (b->skip) return;
  if (b->txsp) { for (int i = 0; i < 4; i++) if (b->eob4[i] > 0) { ts_tx(s, b->tt4[i]); s[TS_nz_y]++; } }
  else if (b->eob[0] > 0) { ts_tx(s, b->txtype); s[TS_nz_y]++; }
  if (!E.mono) for (int p = 1; p < 3; p++) {
    s[TS_nz_uv] += b->eob[p] > 0;
  }
}
#endif

// ================================================================ write pass
static uint8_t w_skip[MI][MI], w_ymode[MI][MI], w_tx[MI][MI];
static uint8_t w_aec[3][MI], w_lec[3][MI];       // above / left entropy contexts per 4-px cell

static void write_block(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2, idx = (y / n) * (FW / n) + (x / n), x4 = x >> 2, y4 = y >> 2, u = n >> 2;
  blk_t *b = &E.bl[lvl][idx];
  sink_t k = {rc, 0};
  int sc = (y > 0 ? w_skip[y4 - 1][x4] : 0) + (x > 0 ? w_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], b->skip, 2);
  if (g_dq_pending) {   // delta_qindex: the first block of a superblock (none when that block is a skipped 64x64)
    g_dq_pending = 0;
    if (!(lvl == 4 && b->skip)) {
      int d = g_dq_sb - g_dq_cur, a = d < 0 ? -d : d; g_dq_cur = g_dq_sb;
      S(&k, g_dq_cdf, a < 3 ? a : 3, 4);
      if (a >= 3) { int v = a - 1, rb = 31 - __builtin_clz(v); for (int i = 2; i >= 0; i--) BIT(&k, (rb - 1) >> i & 1); for (int i = rb - 1; i >= 0; i--) BIT(&k, v >> i & 1); }
      if (a) BIT(&k, d < 0);
    }
  }
  int am = y > 0 ? w_ymode[y4 - 1][x4] : DC_PRED, lm = x > 0 ? w_ymode[y4][x4 - 1] : DC_PRED;
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], b->ymode, 13);
  if (n >= 8 && is_directional(b->ymode)) S(&k, E.mc.angle_delta[b->ymode - 1], b->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;   // lossless 4:4:4: CfL only where the chroma residual is 4x4
  if (!E.mono) S(&k, E.mc.uv[cfl_ok][b->ymode], b->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && b->uvmode == UV_CFL) {
    int js = b->cfl_js, su = (js + 1) / 3, sv = (js + 1) % 3;
    S(&k, E.mc.cfl_sign, js, 8);
    if (su) S(&k, E.mc.cfl_alpha[js + 1 - 3], b->cfl_idx >> 4, 16);
    if (sv) S(&k, E.mc.cfl_alpha[sv * 3 + su - 3], b->cfl_idx & 15, 16);
  }
  if (!E.mono && n >= 8 && is_directional(b->uvmode)) S(&k, E.mc.angle_delta[b->uvmode - 1], b->uad + 3, 7);
  pal_info(&k, w_lvl, x, y, n, b);
  fi_syntax(&k, n, b);
  pal_maps(&k, x, y, n, b);
  tx_depth_sym(&k, w_tx, x, y, n, b->txsp);
  if (!b->skip) {
    for (int p = 0; p < (E.mono ? 1 : 3); p++) {
      if (E.lossless && n > 4) {           // lossless palette block with residual: 4x4 WHT blocks in raster order
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int cx = x4 + c4, cy = y4 + r4;
          const int16_t *lev = qcoef(p, cx * 4, cy * 4);
          int eob = 0; for (int c = 0; c < 16; c++) if (lev[scan_tab[0][c]]) eob = c + 1;
          uint8_t *a = &w_aec[p][cx], *l = &w_lec[p][cy];
          int sa = *a >> 3, sl = *l >> 3, dcs = (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
          int top = *a & 7, left = *l & 7;
          int sctx = p ? 10 + (*a != 0) + (*l != 0) : txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left];   // chroma: block larger than its transform
          int cul = code_txb(&k, p, 2, lev, eob, TX_DCT, b->ymode, sctx, dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          *a = cul; *l = cul;
        }
        continue;
      }
      if (p == 0 && b->txsp) {                        // luma of an 8x8 block as four 4x4 transform blocks (raster order)
        for (int i = 0; i < 4; i++) {
          int cx = x4 + (i & 1), cy = y4 + (i >> 1);
          uint8_t *a = &w_aec[0][cx], *l = &w_lec[0][cy];
          int sa = *a >> 3, sl = *l >> 3, dcs = (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
          int top = *a & 7, left = *l & 7;
          int cul = code_txb(&k, 0, 2, qcoef(0, cx * 4, cy * 4), b->eob4[i], b->tt4[i], b->ymode, txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left], dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          *a = cul; *l = cul;
        }
        continue;
      }
      const int16_t *lev = qcoef(p, x, y);
      uint8_t *a = &w_aec[p][x4], *l = &w_lec[p][y4];
      int dcs = 0;
      for (int i = 0; i < u; i++) { int sa = a[i] >> 3, sl = l[i] >> 3; dcs += (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0); }
      int dctx = dcs < 0 ? 1 : dcs == 0 ? 0 : 2;
      int sctx = 0;
      if (p > 0) { int aa = 0, ll = 0; for (int i = 0; i < u; i++) { aa |= a[i] != 0; ll |= l[i] != 0; } sctx = 7 + aa + ll; }
      int cul = code_txb(&k, p, lg, lev, b->eob[p], p == 0 ? b->txtype : E.lossless ? TX_DCT : uv_txtype(b->uvmode, lg), b->ymode, sctx, dctx);
      for (int i = 0; i < u; i++) { a[i] = cul; l[i] = cul; }
    }
  } else {
    for (int p = 0; p < 3; p++) for (int i = 0; i < u; i++) { w_aec[p][x4 + i] = 0; w_lec[p][y4 + i] = 0; }
  }
#ifdef TINY_STATS
  ts_block(b, lvl);
#endif
  for (int r = 0; r < u; r++) for (int c = 0; c < u; c++) { w_lvl[y4 + r][x4 + c] = lvl; w_skip[y4 + r][x4 + c] = b->skip; w_ymode[y4 + r][x4 + c] = b->ymode; w_tx[y4 + r][x4 + c] = b->txsp ? 4 : n; }
}

static void write_tree(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, idx = (y / n) * (FW / n) + (x / n);
  if (lvl == 0) { write_block(rc, x, y, 0); return; }
  int x4 = x >> 2, y4 = y >> 2;
  int ab = y > 0 && w_lvl[y4 - 1][x4] < lvl, lf = x > 0 && w_lvl[y4][x4 - 1] < lvl;
  int pc = (lvl - 1) * 4 + lf * 2 + ab;
  int sp = E.split[lvl][idx];
  sink_t k = {rc, 0};
  S(&k, E.mc.partition[pc], sp ? 3 : 0, lvl == 1 ? 4 : 10);
  if (!sp) { write_block(rc, x, y, lvl); return; }
  int h = n >> 1;
  for (int i = 0; i < 4; i++) write_tree(rc, x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
}

// ================================================================ frame driver

// Encodes E.src[0..2] (4:4:4, 256x256) into an OBU stream. Returns size.
static long encode_frame(int alpha, int quality, uint8_t **out, const tiny_settings *settings, const tiny_search *search) {
  E.settings = settings ? settings : &base_settings;
#ifdef TINY_CPP_TUNING
  // Median modeled cost of one extra luma trial per eligible leaf across
  // the calibration tiles. This converts a tile-level request to an effort target.
  E.activation = 0;
  E.mode_trials = E.settings->k + (double)E.settings->k_fraction + E.settings->linear_work / tuning::luma_trial_cost;
#else
  (void)search;
#endif
  ptag_uv = -1;   // new frame: no prepared palette block
  static int tables_ready;
  if (!tables_ready) {
#ifdef TINY_STATS
    uint64_t wk0[WK_N]; memcpy(wk0, tiny_wk, sizeof wk0);   // one-time table set-up is not counted (first encode = later ones)
#endif
    init_costs();
    init_transforms();
    init_iscan();
    init_eob_index();
    unpack_cdfs();
    tables_ready = 1;
#ifdef TINY_STATS
    memcpy(tiny_wk, wk0, sizeof wk0);
#endif
  }
  WK(frames, 1);
  // alpha: monochrome frame, lossless at quality 100 (default), else lossy through the normal search with the two absent
  // chroma planes held at 128, so every chroma candidate codes nothing and costs nothing (no chroma syntax is written).
  E.aux = alpha; E.lossless = quality >= 100; E.quality = quality;   // colour: lossless needs the identity matrix (tiny_encode_rgba)
  E.grey = 1;   // grey colour frame (R = G = B: both chroma planes exactly 128): DC chroma is exact, other chroma modes cannot win
  if (!alpha) for (int p = 1; p < 3 && E.grey; p++) for (int r = 0; r < FH && E.grey; r++) for (int c = 0; c < FW; c++) if (E.src[p][r][c] != 128) { E.grey = 0; break; }
  E.mono = alpha || (E.settings->gmono && E.grey);
  if (E.mono && !E.lossless) for (int p = 1; p < 3; p++) { memset(E.src[p], 128, sizeof E.src[p]); memset(E.rec[p], 128, sizeof E.rec[p]); }
  int q = ((100 - quality) * 63 + 50) / 100;
  E.qidx = E.lossless ? 0 : quantizer_to_qindex(q) > 1 ? quantizer_to_qindex(q) : 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
  E.dcq = dc_q[E.qidx]; E.acq = ac_q[E.qidx];
  E.lambda = E.lossless ? 1.0f : 0.0286f * E.dcq * E.dcq * E.settings->lam;      // SSE per bit
  memset(w_aec, 0, sizeof w_aec); memset(w_lec, 0, sizeof w_lec); memset(w_skip, 0, sizeof w_skip); memset(w_ymode, 0, sizeof w_ymode); memset(w_tx, 0, sizeof w_tx); memset(E.mi_tx, 0, sizeof E.mi_tx);
  memset(w_lvl, 0, sizeof w_lvl); memset(E.mi_skip, 0, sizeof E.mi_skip); memset(E.mi_ymode, 0, sizeof E.mi_ymode);
  int bucket = E.qidx <= 20 ? 0 : E.qidx <= 60 ? 1 : E.qidx <= 120 ? 2 : 3;
  memcpy(&E.mc, &def_mc, sizeof E.mc);
  g_fion = 0;
  g_llsm = 0;
  if (E.lossless) {   // filter intra only on frames with enough smooth, non-flat 4x4 blocks (hillshade-like alpha);
    int ns = 0, nb = 0;       // elsewhere its per-block flag costs time and saves nothing
    for (int y = 4; y < FH; y += 4) for (int x = 4; x < FW; x += 4, nb++) {
      int mx = 0;
      for (int r = -1; r < 4; r++) for (int c = -1; c < 4; c++) {
        int v = E.src[0][y + r][x + c];
        if (c < 3) { int d = abs(E.src[0][y + r][x + c + 1] - v); if (d > mx) mx = d; }
        if (r < 3) { int d = abs(E.src[0][y + r + 1][x + c] - v); if (d > mx) mx = d; }
      }
      ns += mx > 0 && mx < E.settings->fis;
    }
    g_llsm = ns * 1000 >= nb * E.settings->fif; g_fion = E.settings->fi && g_llsm;
  }
  { static const cdf_t fi0[4] = {28147, 24902, 20360, 10425}, fim0[6] = {23819, 19992, 15557, 3210, 0, 0};   // libaom defaults
    for (int i = 0; i < 4; i++) { E.fi_cdf[i][0] = fi0[i]; E.fi_cdf[i][1] = E.fi_cdf[i][2] = 0; } memcpy(E.fim_cdf, fim0, sizeof fim0); }
  memcpy(&E.cc, &def_cc[bucket], sizeof E.cc);
  bytes_t o = {0};
  g_photo = 0; g_lowcol = 0;
#ifdef TINY_STATS
  memset(tiny_st[alpha], 0, sizeof tiny_st[alpha]);
#endif
  int nu = 0;
  if (!alpha && (E.settings->photo || E.settings->ief == 2)) {      // count distinct colours: maps have a few thousand, photographs tens of thousands
    static uint8_t seen[1 << 17]; memset(seen, 0, sizeof seen);
    for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
      unsigned h = ((unsigned)E.src[0][r][c] * 0x9E3779B1u ^ (unsigned)E.src[1][r][c] * 0x85EBCA6Bu ^ (unsigned)E.src[2][r][c] * 0xC2B2AE35u) >> 15;
      if (!seen[h]) { seen[h] = 1; nu++; }
    }
    // Greyscale tiles have at most 256 colours, so the colour count cannot tell a scanned / shaded relief from a flat map:
    // there, photo coding when the luma has many soft steps (1..3 levels) between neighbours. Fitted on forced photo / map
    // encodes of 1016 tiles (cartography decides): chroma deviation < g_gcd, soft-step share > g_gsoft.
    int gphoto = 0; long cd = 0;
    for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) cd += abs(E.src[1][r][c] - 128) + abs(E.src[2][r][c] - 128);
    if (E.settings->gsoft > 0) {
      long soft = 0;
      if (cd < (long)(E.settings->gcd * FW * FH)) {
        for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
          if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
          if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
        }
        gphoto = soft > (long)(E.settings->gsoft * 2 * FW * (FH - 1));
      }
    }
    // Aerial photographs of forest, fields, snow or water can have fewer colours than the photo threshold, yet code far
    // better as photos (-11 % at equal PSNR at effort 0, -37 % at effort 2). Unlike maps of the same colour count they have
    // almost no exactly equal neighbours (maps: flat fills; aerial: sensor and JPEG noise) and almost no steps of 48+ luma
    // levels (maps: lines, text, outlines). Both shares are needed: shaded-relief maps have few hard steps but many flat runs,
    // scanned maps few flat runs but many hard steps. Fitted on 1016 tiles: no map tile has both shares below 1.38x the thresholds (nearest: shaded glacier on IGN Plan,
    // 0.21 flat), aerial tiles are at <= 0.11 flat (one at 0.16), <= 0.04 hard steps.
    int aphoto = 0;
    if (E.settings->photo && E.settings->afl > 0 && !gphoto && nu > E.settings->anu && nu <= E.settings->photo && cd >= (long)(E.settings->gcd * FW * FH)) {
      long flat = 0, big = 0, np = 2L * FW * (FH - 1), fl = (long)(E.settings->afl * np), bg = (long)(E.settings->abg * np);
      for (int r = 0; r < FH && flat < fl && big < bg; r++) for (int c = 0; c < FW; c++) {   // stops as soon as either share is too high (maps: within a few rows)
        if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
        if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
      }
      aphoto = flat < fl && big < bg;
#ifdef TINY_DEV
      if (E.settings->slog == 2) fprintf(stderr, "AER %d %.4f %.4f %.3f %d\n", nu, (float)flat / np, (float)big / np, (float)cd / (FW * FH), aphoto);
#endif
    }
#ifdef TINY_STATS
    tiny_st[0][TS_gphoto] = gphoto; tiny_st[0][TS_ncolours] = nu;
#endif
    if (E.settings->photo) {
      g_photo = nu > E.settings->photo || gphoto || aphoto;
      g_lowcol = nu <= 300;                 // palette-quantised source (e.g. OpenTopoMap): fewer palette candidates are enough
    }
    nu = gphoto || aphoto ? 1 << 30 : nu;   // greyscale and low-colour aerial photo tiles also get the intra edge filter
  }
#ifdef TINY_CPP_TUNING
  tiny_settings low, high;
  if (search) {
    using tuning::Content;
    const auto content = E.lossless ? Content::Lossless : g_photo ? (E.grey ? Content::Relief : Content::Photo) :
                         alpha ? Content::Map : nu <= 8 ? Content::Flat : nu <= 32 ? Content::Sparse :
                         g_lowcol ? Content::Palette : Content::Map;
#ifdef TINY_STATS
    tiny_st[alpha][TS_speed_class] = int(content);
#endif
    auto plan =
#ifdef TINY_STATS
        search->stage >= 0 ? tuning::transition(search->stage, search->share) :
#endif
        tuning::speed_plan(content, search->step);
    if (plan.share == 256) plan = {plan.high, plan.high, 0};
    low = *E.settings;
    tuning::set_policy(low, plan.low, set_effort);
    E.inexpensive = &low;
    E.settings = &low;
    E.activation = plan.share;
    if (E.activation) {
      high = low;
      tuning::set_policy(high, plan.high, set_effort);
      E.expensive = &high;
    }
  }
#endif
  g_txsel = !E.lossless && (E.settings->txs == 2 || (E.settings->txs == 1 && g_photo) || (E.settings->txs == 3 && !g_photo));
#ifdef TINY_CPP_TUNING
  if (E.activation && !E.lossless && transform_split_enabled(E.expensive->txs, g_photo)) g_txsel = 1;
#endif
  g_ief_on = E.lossless ? 0 : E.settings->ief == 2 ? !alpha && nu > E.settings->iefc : E.settings->ief;   // lossless 4x4 prediction does not model the edge filter
  seq_header(&o, FW, FH, E.mono);
  // Post-filter strengths fade out at high quality, where the quantiser keeps the detail they would smooth (CDEF sweep on
  // 26 tiles, PSNR + glyph + ringing: primary strength helps up to ~q60 and hurts from ~q80, secondary up to ~q80).
  int fq = E.settings->fq ? E.quality : 0;
  int pri_s = fq <= 75 ? 6 : fq <= 80 ? 3 : 0;   // sixths of the base strength (kept up to q75: less ringing there)
  int sec_m = fq <= 80 ? 3 : fq <= 85 ? 2 : fq <= 90 ? 1 : 0, lf_s = fq <= 80 ? 6 : fq <= 90 ? 3 : 0;
  fhdr_t f = {.qidx = E.qidx, .lf0 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .lf1 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .sct = 1, .cdef_y_pri = (PH(ph_cdef) ? E.settings->pyp : E.settings->ypri) * pri_s / 6, .cdef_y_sec = ((PH(ph_cdef) ? E.settings->pys : E.settings->ysec) < sec_m ? (PH(ph_cdef) ? E.settings->pys : E.settings->ysec) : sec_m), .cdef_uv_pri = (PH(ph_cdef) ? E.settings->puvp : E.settings->uvpri) * pri_s / 6, .cdef_uv_sec = ((PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) < sec_m ? (PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) : sec_m), .txsel = g_txsel, .dq = E.settings->aq > 0 && !E.lossless && E.qidx > 0};
#ifdef TINY_STATS
  { int *st = tiny_st[alpha]; st[TS_qidx] = E.qidx; st[TS_photo] = g_photo; st[TS_lowcol] = g_lowcol; st[TS_ief] = g_ief_on; st[TS_txsel] = g_txsel;
    int w = E.qidx > 0, wc = w && !E.mono;   // the loop filter / CDEF levels the frame header actually carries
    st[TS_lf0] = w * f.lf0; st[TS_lf1] = w * f.lf1; st[TS_cdef_y_pri] = w * f.cdef_y_pri; st[TS_cdef_y_sec] = w * f.cdef_y_sec; st[TS_cdef_uv_pri] = wc * f.cdef_uv_pri; st[TS_cdef_uv_sec] = wc * f.cdef_uv_sec; }
#endif
  bitw_t b = {0};
  frame_header(&b, &f, E.mono);
  bits_align(&b);
  rc_t rc; rc_init(&rc);
#ifdef TINY_TRACE
  trace_f = fopen("/tmp/enc_trace.txt", "w");
#endif
  memset(mi_lvl, 0xff, sizeof mi_lvl);
  g_dq_cur = E.qidx; g_dq_pending = 0;
  { static const cdf_t dq0[5] = {4608, 648, 91, 0, 0}; memcpy(g_dq_cdf, dq0, sizeof dq0); }
  int use_ramp = E.settings->rpk > 0;
#ifdef TINY_CPP_TUNING
  if (search) use_ramp = !E.lossless && (use_ramp || (E.activation && E.expensive->rpk > 0));
#endif
  if (use_ramp) ramp_prep();
  for (int sy = 0; sy < FH; sy += 64) for (int sx = 0; sx < FW; sx += 64) {
    if (sx == 0) { memset(w_lec, 0, sizeof w_lec); }
    if (E.settings->aq > 0 && !E.lossless) {   // smooth gradients band and block visibly at the error a busy block hides: spend more bits there
      int ns = 0, nb = 0;
      for (int by = sy; by < sy + 64 && by < FH; by += 8) for (int bx = sx; bx < sx + 64 && bx < FW; bx += 8, nb++) {
        int s = 0, s2 = 0;
        for (int r = 0; r < 8; r++) for (int c = 0; c < 8; c++) { int v = E.src[0][by + r][bx + c]; s += v; s2 += v * v; }
        float var = (s2 - (float)s * s / 64) / 64; ns += var > 0.5f && var < E.settings->aqv;
      }
      int qs = E.qidx - (int)(E.settings->aq * ns / nb + 0.5f); if (qs < 1) qs = 1;
      E.dcq = dc_q[qs]; E.acq = ac_q[qs]; E.lambda = 0.0286f * E.dcq * E.dcq * E.settings->lam; g_dq_sb = qs; g_dq_pending = 1;
    }
    if (E.settings->rq > 0) eob_tab_init();
    decide(sx, sy, 4);
    write_tree(&rc, sx, sy, 4);
  }
  uint8_t *tile; size_t tn = rc_done(&rc, &tile);
  for (size_t i = 0; i < tn; i++) bput(&b.b, tile[i]);
  obu(&o, 6, b.b.buf, b.b.n);
  free(b.b.buf); free(tile); free(rc.pre);
#ifdef TINY_STATS
  tiny_st[alpha][TS_bytes] = (int)o.n;
#endif
  *out = o.buf;
  E.settings = NULL;
#ifdef TINY_CPP_TUNING
  E.expensive = NULL;
  E.inexpensive = NULL;
  E.activation = 0;
#endif
  return (long)o.n;
}

long tiny_encode_settings(int alpha, int quality, uint8_t **out, const tiny_settings *settings) {
  return encode_frame(alpha, quality, out, settings, NULL);
}

#ifdef TINY_CPP_TUNING
long tiny_encode_search(int alpha, int quality, uint8_t **out, const tiny_search *search) {
  return encode_frame(alpha, quality, out, NULL, search);
}
#endif

long tiny_encode(int alpha, int quality, uint8_t **out) {
  return tiny_encode_settings(alpha, quality, out, NULL);
}

long tiny_encode_planes(int quality, uint8_t **out) { return tiny_encode(0, quality, out); }
int tiny_mono(void) { return E.mono; }
void tiny_grey_mono(int on) { base_settings.gmono = on; }   // last encode was monochrome (alpha, or a grey colour frame with gmono)

// Effort presets (native sweep, equal-PSNR size vs 0 = old best; see RESULTS.md).
//  0 = best: full partition search (defaults; a32 = 0 skips the forced 32x32 try, dr = 3 keeps more directional modes).
//  1 = balanced: stop splitting blocks that are already good enough (sp 20) and, from 16x16 up, cheap (spr 0.75 bits/pixel), one SAD-ranked mode, no identity/exact-rate refinement.
//  16x16 blocks (tiers 1-2) stop by a learned score (g_sm): predicted split gain per search time from error, rate, activity, error imbalance and quadrant structure.
//  2 = fast: same with a looser stop (sp 40). 3 = ultra (see tiny_effort). Photo tiles are barely affected (the early stop is for palette-style maps only).
//  The 4x4-transform split of 8x8 blocks tries the winning mode plus 2 (effort 0) / 1 (effort >= 1) open-loop ranked modes.
//  All tiers: rdoq (rq = lambda scale, 0 = off; qr 0.55 rounding before it, 0.42 without), eob trim over up to rqe = 8 non-zero levels,
//  whole-block drop at <= rqz = 2 (BD-rate -1..-2.2 %, +15..40 % time).
//  All tiers: exact colour-map rate for palette candidates (pf 0; the estimate was off 2-3x on large sparse / busy maps) and
//  coarse blocks tried up to pnu = 16 distinct luma values (anti-aliased lines on palette-quantised maps). Directional chroma
//  (uvd) in all tiers; the fast tier screens it per block (uvr 0.2, uve 4: from 475k logged candidates and a 72-tile
//  interleaved sweep it keeps the whole size gain, -0.95%, at +5.4% time instead of +8.6%; in tiers 0-1 the screen saved
//  ~1% time for +0.3% size, so they keep the loose 0.5 screen). Gating pnu to low-colour tiles: no measurable time saving.
static void set_effort(tiny_settings *settings, int e) {
  settings->llt = e >= 2 ? 2 : e >= 1 ? 3 : 4;   // lossless 4x4: exactly costed intra modes (279 alpha tiles: +0.15 / +0.05 / +0.02 % bytes, -21 / -19 / -16 % time)
  settings->uvp = 0; settings->pscr = 0; settings->ucs = 0; settings->cfr = 1; settings->pit = 5;
  settings->pld = e >= 1 ? 1 : 0;   // palette ladder {exact, 4, 8} (26 profile tiles: fast -4.4 % time +0.08 % bytes, balanced -4.3 % / +0.12 %, best -2.9 % / +0.10 %: below best's own time/size slope)
  settings->fi = 1; settings->fik = e >= 2 ? 1 : 3 - e;   // filter intra modes tried on smooth lossless 4x4 (fi_ord); hillshade alpha k 1/2/3: -1.5/-2.0/-2.3 % bytes, +6..9/+11..12/+13..17 % time
  settings->gdr = e >= 2 ? 12 : e >= 1 ? 15 : 20;   // lossless 4x4: skip the H / V mode family when one gradient is > g_gdr/10 x the other (hillshade alpha: -3 / -5 / -7 % time, +0.00 / +0.03 / +0.12 % bytes)
  settings->rq = 0.8f; settings->qr = 0.55f; settings->rqe = 8; settings->rqz = 2; settings->pf = 0; settings->pnu = 16; settings->uvd = 1; settings->uvr = e >= 2 ? 0.2f : 0.5f; settings->uve = e >= 2 ? 4 : 0; settings->pnl = 0;
  settings->dr = 3; settings->a32 = 0; settings->sp = 0; settings->sp8 = 40; settings->k = 2; settings->ts = 1; settings->txk = 3; settings->px = 1; settings->cs = 1; settings->et = 1; settings->rng = 8; settings->adst = 1; settings->txs = 2; settings->spr = 0; settings->sm = 0; settings->smp = -99;   // effort 0: no learned stop on photo tiles either (= the static defaults the best build always shipped with)
  if (e >= 1) { settings->dr = 2; settings->k = 1; settings->txk = 2; settings->ts = 0; settings->px = 0; settings->cs = 0; settings->et = 2; settings->rng = 24; settings->adst = 0; settings->sp8 = 100; settings->sp = e >= 2 ? 40 : 20; settings->sm = 1; settings->smt = e >= 2 ? -1.55f : -3.1f; settings->sml = e >= 2 ? -2.3f : -3.1f; settings->smp = e >= 2 ? -1.1f : -1.5f; /* thresholds chosen with the full metric set (ringing, text, stray) at equal size */ if (e >= 2) settings->txs = 3; else settings->spr = 0.75f; }
  // 3 = ultra (fast plus: chroma palette only on luma-palette blocks, no 4x4 transform split, no directional chroma, loosest
  // learned stop, palette and DC-chroma screens). 26 profile tiles vs fast: -32 % time (cost model), +4.0 % bytes at equal PSNR.
  settings->rpk = e >= 3 ? 102 : 0; settings->rpq = 2.0f;
  if (e >= 3) { settings->uvp = 1; settings->txs = 0; settings->uvd = 0; settings->smt = settings->sml = settings->smp = 0; settings->pscr = 1; settings->ucs = 90; settings->cfr = 0; settings->pit = 2; }   // cfr 0 + pit 2: -3.1 % time, +0.0 % bytes
}

void tiny_effort(int e) { set_effort(&base_settings, e); }
