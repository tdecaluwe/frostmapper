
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
  if (mx - mn <= P.rng) return 1;
  int nu = pal_prep(0, x, y, n);
  return nu >= 2 && nu <= (g_lowcol || !g_pnl ? P.pnu : 10);   // pnl: the 16-value whole-block try only pays on palette-quantised tiles
}

// Stop gate (g_sge): a block whose smooth source areas would keep visible error in the unsplit result must be searched further:
// that error shows as plateaus and stray texture where nothing masks it. Textured areas keep the early stop.
// band detector on a candidate block (+3 px of the coded neighbourhood above / left): an output step on a quiet source that is
// larger than the source step and than the output's own steps 2 px further out, coherent in sign along the edge (4 of 5)
static uint8_t g_quiet[FH][FW];
static int band_veto(int x, int y, int n) {
  int x0 = x >= 3 ? x - 3 : 0, y0 = y >= 3 ? y - 3 : 0, W = x + n - x0, H = y + n - y0, cnt = 0;
  static int16_t st[67][67];
  #define QT(r, c) g_quiet[y0 + (r)][x0 + (c)]
  static const int D[4][5] = {{0, 1, 1, 0, 0}, {1, 0, 0, 1, 0}, {1, 1, 1, -1, 1}, {1, -1, 1, 1, 1}};   // normal (dy,dx), tangent (dy,dx), diagonal
  for (int k = 0; k < 4; k++) {
    int ny = D[k][0], nx = D[k][1], ty = D[k][2], tx = D[k][3], dg = D[k][4];
    for (int r = 0; r < H; r++) for (int c = 0; c < W; c++) {
      st[r][c] = 0;
      int ra = r - 3 * ny, ca = c - 3 * nx, rb = r + 3 * ny, cb = c + 3 * nx;
      if (ra < 0 || rb < 0 || ra >= H || rb >= H || ca < 0 || cb < 0 || ca >= W || cb >= W || !QT(r, c)) continue;
      #define RC(rr, cc) (16 * E.rec[0][y0 + (rr)][x0 + (cc)])
      #define SC(rr, cc) (16 * E.src[0][y0 + (rr)][x0 + (cc)])
      int d = RC(r + ny, c + nx) - RC(r - ny, c - nx), s = SC(r + ny, c + nx) - SC(r - ny, c - nx);
      int fl = abs(RC(r + 3 * ny, c + 3 * nx) - RC(r + ny, c + nx)) + abs(RC(r - ny, c - nx) - RC(r - 3 * ny, c - 3 * nx));
      int a1 = abs(d) - abs(s), a2 = abs(d) - (fl + 1) / 2, e = (a1 < a2 ? a1 : a2) - g_bdm; if (e < 0) e = 0;
      st[r][c] = (int16_t)(d >= 0 ? e : -e);
      #undef RC
      #undef SC
    }
    for (int r = 0; r < H; r++) for (int c = 0; c < W; c++) {
      if (!st[r][c] || (y0 + r < y && x0 + c < x)) continue;   // a marked centre, touching the block (its rows or columns)
      int sum = 0, mass = 0, sup = 0, ok = 1;
      for (int j = -2; j <= 2 && ok; j++) {
        int rr = r + j * ty, cc = c + j * tx; if (rr < 0 || cc < 0 || rr >= H || cc >= W) { ok = 0; break; }
        int v = st[rr][cc]; sum += v; mass += abs(v); sup += v != 0;
      }
      if (!ok || sup < 4 || 4 * abs(sum) < 3 * mass) continue;
      int sc = abs(sum); if (dg) sc = (3 * sc) >> 2; sc = (sc + 5) / 10;
      if (sc >= g_bdt && ++cnt >= g_bdn) return 1;
    }
  }
  #undef QT
  return 0;
}
static void quiet_prep(void) {   // per frame: source 3x3 luma range <= bdq
  for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
    int lo = 255, hi = 0;
    for (int dr = -1; dr <= 1; dr++) for (int dc = -1; dc <= 1; dc++) {
      int rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= FH || cc >= FW) continue;
      int v = E.src[0][rr][cc]; lo = v < lo ? v : lo; hi = v > hi ? v : hi;
    }
    g_quiet[r][c] = hi - lo <= g_bdq;
  }
}
static int stop_gate(int x, int y, int n) {
  if (g_bdt > 0 && n >= g_sgm && band_veto(x, y, n)) { g_sgv = 1; return 1; }
  if (g_sgx > 0 && n >= g_sgm) {   // sgm: only blocks of at least sgm px are checked; added step on a smooth source; sgk: the reconstruction must also be flat (|step| <= 1) one pixel before and after (an isolated band edge); sgn: steps needed to refuse
    int cnt = 0;
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) for (int h = 0; h < 2; h++) {
      int dy = h ? 1 : 0, dx = h ? 0 : 1, r1 = r + dy, c1 = c + dx;
      if (r1 >= n || c1 >= n) continue;
      int ds = E.src[0][y + r1][x + c1] - E.src[0][y + r][x + c], dr = E.rec[0][y + r1][x + c1] - E.rec[0][y + r][x + c];
      if (abs(ds) > g_sgs || abs(dr) - abs(ds) < g_sgx) continue;
      if (g_sgk) {
        int r0 = r - dy, c0 = c - dx, r2 = r1 + dy, c2 = c1 + dx;
        if (r0 >= 0 && c0 >= 0 && abs(E.rec[0][y + r][x + c] - E.rec[0][y + r0][x + c0]) > g_sgk) continue;
        if (r2 < n && c2 < n && abs(E.rec[0][y + r2][x + c2] - E.rec[0][y + r1][x + c1]) > g_sgk) continue;
      }
      if (++cnt >= g_sgn) { g_sgv = 1; return 1; }
    }
  }
  if (g_sge <= 0) return 0;
  int b = g_sgb, bb = b * b;
  for (int by = 0; by < n; by += b) for (int bx = 0; bx < n; bx += b) {
    int mn = 255, mx = 0; long se = 0, s1 = 0, s2 = 0, es[3] = {0, 0, 0};
    for (int r = 0; r < b; r++) for (int c = 0; c < b; c++) {
      int v = E.src[0][y + by + r][x + bx + c]; mn = v < mn ? v : mn; mx = v > mx ? v : mx; s1 += v; s2 += v * v;
      for (int p = 0; p < 3; p++) { int d = E.src[p][y + by + r][x + bx + c] - E.rec[p][y + by + r][x + bx + c]; se += d * d; es[p] += d; }
    }
    if (mx - mn > g_sgr) continue;
    float e = g_sgd ? (float)(es[0] * es[0] + es[1] * es[1] + es[2] * es[2]) / bb : (float)se;
    float var = ((float)s2 - (float)s1 * s1 / bb) / bb;
    if (e > g_sge * 3 * bb + g_sgf * var * 3 * bb) return 1;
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
static float decide(int x, int y, int lvl) {
  int n = 4 << lvl, idx = (y / n) * (FW / n) + (x / n);
  int try_none = lvl <= P.ml || lvl < (PH(PH_PART) ? 2 : P.cl) || coarse_ok(x, y, n);
  if (lvl == 3 && g_a32 > 0 && !try_none && activity(x, y, n) <= g_a32 * 16) try_none = 1;
  if (E.lossless) try_none = lvl == 0 || (pal_prep(0, x, y, n) >= 1 && (pnu <= 8 || (g_llr && lvl <= g_llm)));
  if (!E.lossless && try_none && lvl >= P.al && lvl > P.ml && activity(x, y, n) > P.a2 * 16) try_none = 0;
  float jn = try_none ? (E.lossless ? eval_ll(x, y, lvl) : eval_leaf(x, y, lvl)) : 1e30f;
  if (lvl == (E.lossless ? 0 : P.ml)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  // lossless: an 8x8 palette below g_lls bits, or any 8x8 palette when g_llsf and the frame has no smooth ramps (g_llsm), is almost never beaten by four 4x4 blocks: skip the split
  if (E.lossless && lvl == 1 && jn < 1e29f && (jn < g_lls || (g_llsf && !g_llsm))) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  if (g_force == lvl && try_none && !E.lossless) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }   // parent's stop was vetoed with sgc: one level only
  g_sgv = 0;
  // accurate skip block: stop. Not for palette blocks: a palette is accurate almost by construction but its colour map can
  // cost far more than the split (flat areas with a few stray pixels or faint lines: up to 2x the bytes at equal PSNR).
  if (!E.lossless && try_none) { blk_t *bb = &E.bl[lvl][idx]; if (P.et > 0 && bb->skip && E.last_sse <= P.et && !bb->pn[0] && !bb->pn[1]) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; } }
  if ((PH(PH_PART) ? g_smp > -50 : g_sm) && !E.lossless && try_none && lvl == (PH(PH_PART) ? 1 : 2)) {   // learned stop (maps: 16x16, photos: 8x8): predicted split gain per unit of search time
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
    const float *w = PH(PH_PART) ? wp : wm;
    float sc = w[6]; for (int i = 0; i < 6; i++) sc += w[i] * 0.6931f * flog2(1 + (f[i] < 0 ? -f[i] : f[i]));
    if (sc < (PH(PH_PART) ? g_smp : g_lowcol ? g_sml : g_smt) && !stop_gate(x, y, n)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  }
  if (!E.lossless && !PH(PH_PART) && try_none && lvl >= 1 && lvl <= P.spl && (lvl == 1 ? P.sp8 : P.sp) && (lvl != 2 || !g_sm)) {     // good-enough block: do not search smaller partitions
    long se = 0;
    for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    if ((float)se * 100.0f <= (lvl == 1 ? P.sp8 : P.sp) * q * q * (n * n) * 3 / 12.0f && (P.spm <= 0 || E.last_sse <= P.spm * q) && (P.spa <= 0 || activity(x, y, n) <= P.spa * 16) && (g_spr <= 0 || lvl == 1 || jn - (float)se <= g_spr * E.lambda * (n * n)) && !stop_gate(x, y, n)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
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
  struct timespec t0d, t1d; if (g_slog) clock_gettime(CLOCK_MONOTONIC, &t0d);
#endif
  int fsave = g_force; if (g_sgc && g_sgv) g_force = lvl - 1;
  for (int i = 0; i < 4; i++) js += decide(x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
  g_force = fsave;
#ifdef TINY_DEV
  if (g_slog && try_none) {   // split-decision features vs outcome (dev only)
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

// ================================================================ decision stats (TINY_STATS / TINY_DEV builds only)
// Counts what the write pass actually coded, per frame kind (0 = colour, 1 = alpha). Pure bookkeeping: compiled out of the
// shipped modules, and the bitstream does not depend on it. Field names in order: tiny_stats_names() (comma-separated).
#ifdef TINY_STATS
#define TS_FIELDS X(bytes) X(qidx) X(photo) X(gphoto) X(lowcol) X(ncolours) X(ief) X(txsel) X(lf0) X(lf1) \
  X(cdef_y_pri) X(cdef_y_sec) X(cdef_uv_pri) X(cdef_uv_sec) X(blk4) X(blk8) X(blk16) X(blk32) X(blk64) X(skip) \
  X(pal_y) X(pal_uv) X(cfl) X(uv_dir) X(uv_dc) X(uv_smooth) X(uv_paeth) X(y_dc) X(y_dir) X(y_smooth) X(y_paeth) X(angle_delta) \
  X(uv_angle_delta) X(tx4split) X(tx_dct) X(tx_adst_dct) X(tx_dct_adst) X(tx_adst_adst) X(tx_idtx) X(tx_other) X(nz_y) X(nz_uv)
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
long tiny_encode(int alpha, int quality, uint8_t **out) {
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
  E.mono = alpha || (g_gmono && E.grey);
  if (E.mono && !E.lossless) for (int p = 1; p < 3; p++) { memset(E.src[p], 128, sizeof E.src[p]); memset(E.rec[p], 128, sizeof E.rec[p]); }
  int q = ((100 - quality) * 63 + 50) / 100;
  E.qidx = E.lossless ? 0 : quantizer_to_qindex(q) > 1 ? quantizer_to_qindex(q) : 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
  E.dcq = dc_q[E.qidx]; E.acq = ac_q[E.qidx];
  E.lambda = E.lossless ? 1.0f : 0.0286f * E.dcq * E.dcq * P.lam;      // SSE per bit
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
      ns += mx > 0 && mx < g_fis;
    }
    g_llsm = ns * 1000 >= nb * g_fif; g_fion = g_fi && g_llsm;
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
  if (!alpha && (P.photo || g_ief == 2)) {      // count distinct colours: maps have a few thousand, photographs tens of thousands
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
    if (g_gsoft > 0) {
      long soft = 0;
      if (cd < (long)(g_gcd * FW * FH)) {
        for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
          if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
          if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
        }
        gphoto = soft > (long)(g_gsoft * 2 * FW * (FH - 1));
      }
    }
    // Aerial photographs of forest, fields, snow or water can have fewer colours than the photo threshold, yet code far
    // better as photos (-11 % at equal PSNR at effort 0, -37 % at effort 2). Unlike maps of the same colour count they have
    // almost no exactly equal neighbours (maps: flat fills; aerial: sensor and JPEG noise) and almost no steps of 48+ luma
    // levels (maps: lines, text, outlines). Both shares are needed: shaded-relief maps have few hard steps but many flat runs,
    // scanned maps few flat runs but many hard steps. Fitted on 1016 tiles: no map tile has both shares below 1.38x the thresholds (nearest: shaded glacier on IGN Plan,
    // 0.21 flat), aerial tiles are at <= 0.11 flat (one at 0.16), <= 0.04 hard steps.
    int aphoto = 0;
    if (P.photo && g_afl > 0 && !gphoto && nu > g_anu && nu <= P.photo && cd >= (long)(g_gcd * FW * FH)) {
      long flat = 0, big = 0, np = 2L * FW * (FH - 1), fl = (long)(g_afl * np), bg = (long)(g_abg * np);
      for (int r = 0; r < FH && flat < fl && big < bg; r++) for (int c = 0; c < FW; c++) {   // stops as soon as either share is too high (maps: within a few rows)
        if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
        if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
      }
      aphoto = flat < fl && big < bg;
#ifdef TINY_DEV
      if (g_slog == 2) fprintf(stderr, "AER %d %.4f %.4f %.3f %d\n", nu, (float)flat / np, (float)big / np, (float)cd / (FW * FH), aphoto);
#endif
    }
#ifdef TINY_STATS
    tiny_st[0][TS_gphoto] = gphoto; tiny_st[0][TS_ncolours] = nu;
#endif
    if (P.photo) {
      g_photo = nu > P.photo || gphoto || aphoto;
      g_lowcol = nu <= 300;                 // palette-quantised source (e.g. OpenTopoMap): fewer palette candidates are enough
    }
    nu = gphoto || aphoto ? 1 << 30 : nu;   // greyscale and low-colour aerial photo tiles also get the intra edge filter
  }
  g_txsel = !E.lossless && (g_txs == 2 || (g_txs == 1 && g_photo) || (g_txs == 3 && !g_photo));
  g_ief_on = E.lossless ? 0 : g_ief == 2 ? !alpha && nu > g_iefc : g_ief;   // lossless 4x4 prediction does not model the edge filter
  seq_header(&o, FW, FH, E.mono);
  // Post-filter strengths fade out at high quality, where the quantiser keeps the detail they would smooth (CDEF sweep on
  // 26 tiles, PSNR + glyph + ringing: primary strength helps up to ~q60 and hurts from ~q80, secondary up to ~q80).
  int fq = g_fq ? E.quality : 0;
  int pri_s = fq <= 75 ? 6 : fq <= 80 ? 3 : 0;   // sixths of the base strength (kept up to q75: less ringing there)
  int sec_m = fq <= 80 ? 3 : fq <= 85 ? 2 : fq <= 90 ? 1 : 0, lf_s = fq <= 80 ? 6 : fq <= 90 ? 3 : 0;
  fhdr_t f = {.sct = 1,  .qidx = E.qidx, .lf0 = (PH(PH_LF) ? P.plf : P.lf) * lf_s / 6, .lf1 = (PH(PH_LF) ? P.plf : P.lf) * lf_s / 6, .cdef_y_pri = (PH(PH_CDEF) ? P.pyp : P.cdef_ypri) * pri_s / 6, .cdef_y_sec = ((PH(PH_CDEF) ? P.pys : P.cdef_ysec) < sec_m ? (PH(PH_CDEF) ? P.pys : P.cdef_ysec) : sec_m), .cdef_uv_pri = (PH(PH_CDEF) ? P.puvp : P.cdef_uvpri) * pri_s / 6, .cdef_uv_sec = ((PH(PH_CDEF) ? P.puvs : P.cdef_uvsec) < sec_m ? (PH(PH_CDEF) ? P.puvs : P.cdef_uvsec) : sec_m), .txsel = g_txsel, .dq = g_aq > 0 && !E.lossless && E.qidx > 0};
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
  if (g_bdt > 0) quiet_prep();
  { static const cdf_t dq0[5] = {4608, 648, 91, 0, 0}; memcpy(g_dq_cdf, dq0, sizeof dq0); }
  for (int sy = 0; sy < FH; sy += 64) for (int sx = 0; sx < FW; sx += 64) {
    if (sx == 0) { memset(w_lec, 0, sizeof w_lec); }
    if (g_aq > 0 && !E.lossless) {   // smooth gradients band and block visibly at the error a busy block hides: spend more bits there
      int ns = 0, nb = 0;
      for (int by = sy; by < sy + 64 && by < FH; by += 8) for (int bx = sx; bx < sx + 64 && bx < FW; bx += 8, nb++) {
        int s = 0, s2 = 0;
        for (int r = 0; r < 8; r++) for (int c = 0; c < 8; c++) { int v = E.src[0][by + r][bx + c]; s += v; s2 += v * v; }
        float var = (s2 - (float)s * s / 64) / 64; ns += var > 0.5f && var < g_aqv;
      }
      int qs = E.qidx - (int)(g_aq * ns / nb + 0.5f); if (qs < 1) qs = 1;
      E.dcq = dc_q[qs]; E.acq = ac_q[qs]; E.lambda = 0.0286f * E.dcq * E.dcq * P.lam; g_dq_sb = qs; g_dq_pending = 1;
    }
    if (P.rq > 0) eob_tab_init();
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
  return (long)o.n;
}

long tiny_encode_planes(int quality, uint8_t **out) { return tiny_encode(0, quality, out); }
int tiny_mono(void) { return E.mono; }
void tiny_grey_mono(int on) { g_gmono = on; }   // last encode was monochrome (alpha, or a grey colour frame with gmono)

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
void tiny_effort(int e) {
  g_llt = e >= 2 ? 2 : e >= 1 ? 3 : 4;   // lossless 4x4: exactly costed intra modes (279 alpha tiles: +0.15 / +0.05 / +0.02 % bytes, -21 / -19 / -16 % time)
  P.uvp = 0; g_pscr = 0; g_ucs = 0; g_cfr = 1; P.pit = 5;
  g_pld = e >= 1 ? 1 : 0;   // palette ladder {exact, 4, 8} (26 profile tiles: fast -4.4 % time +0.08 % bytes, balanced -4.3 % / +0.12 %, best -2.9 % / +0.10 %: below best's own time/size slope)
  g_fi = 1; g_fik = e >= 2 ? 1 : 3 - e;   // filter intra modes tried on smooth lossless 4x4 (fi_ord); hillshade alpha k 1/2/3: -1.5/-2.0/-2.3 % bytes, +6..9/+11..12/+13..17 % time
  g_gdr = e >= 2 ? 12 : e >= 1 ? 15 : 20;   // lossless 4x4: skip the H / V mode family when one gradient is > g_gdr/10 x the other (hillshade alpha: -3 / -5 / -7 % time, +0.00 / +0.03 / +0.12 % bytes)
  P.rq = 0.8f; P.qr = 0.55f; P.rqe = 8; P.rqz = 2; P.pf = 0; P.pnu = 16; g_uvd = 1; g_uvr = e >= 2 ? 0.2f : 0.5f; g_uve = e >= 2 ? 4 : 0; g_pnl = 0;
  P.dr = 3; g_a32 = 0; P.sp = 0; P.sp8 = 40; P.k = 2; P.ts = 1; g_txk = 3; P.px = 1; P.cs = 1; P.et = 1; P.rng = 8; P.adst = 1; g_txs = 2; g_spr = 0; g_sm = 0; g_smp = -99;   // effort 0: no learned stop on photo tiles either (= the static defaults the best build always shipped with)
  if (e >= 1) { P.dr = 2; P.k = 1; g_txk = 2; P.ts = 0; P.px = 0; P.cs = 0; P.et = 2; P.rng = 24; P.adst = 0; P.sp8 = 100; P.sp = e >= 2 ? 40 : 20; g_sm = 1; g_smt = e >= 2 ? -1.55f : -3.1f; g_sml = e >= 2 ? -2.3f : -3.1f; g_smp = e >= 2 ? -1.1f : -1.5f; /* thresholds chosen with the full metric set (ringing, text, stray) at equal size */ if (e >= 2) g_txs = 3; else g_spr = 0.75f; }
  // 3 = ultra (fast plus: chroma palette only on luma-palette blocks, no 4x4 transform split, no directional chroma, loosest
  // learned stop, palette and DC-chroma screens). 26 profile tiles vs fast: -32 % time (cost model), +4.0 % bytes at equal PSNR.
  if (e >= 3) { P.uvp = 1; g_txs = 0; g_uvd = 0; g_smt = g_sml = g_smp = 0; g_pscr = 1; g_ucs = 90; g_cfr = 0; P.pit = 2; }   // cfr 0 + pit 2: -3.1 % time, +0.0 % bytes
}
