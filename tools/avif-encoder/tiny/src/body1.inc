
// ================================================================ frame constants / state
#define FW 256
#define FH 256
#define MI 64                       // 4x4 cells per side
enum { DC_PRED, V_PRED, H_PRED, D45_PRED, D135_PRED, D113_PRED, D157_PRED, D203_PRED, D67_PRED,
       SMOOTH_PRED, SMOOTH_V_PRED, SMOOTH_H_PRED, PAETH_PRED, UV_CFL = 13 };
enum { TX_DCT = 0, TX_ADST_DCT = 1, TX_DCT_ADST = 2, TX_ADST_ADST = 3, TX_IDTX = 9 };   // first = vertical (column) transform, second = horizontal

typedef struct {
  uint8_t lvl, skip, ymode, uvmode, txtype, cfl_js, cfl_idx; int8_t ad;
  uint8_t pn[2], pc[24];                // palette sizes (Y, UV) and colours (Y[8], U[8], V[8])
  int16_t eob[3];
  int16_t eob64[2][4];                 // chroma of a 64x64 block: four 32x32 transform blocks per plane
} blk_t;

typedef struct {
  uint8_t src[3][FH][FW], rec[3][FH][FW];
  uint8_t pm[2][FH][FW];                // palette colour-index maps (Y, UV)
  int16_t qc[3][MI * MI * 16];          // quantised levels, libaom layout (pos = col * n + row), morton-addressed
  blk_t bl[5][MI * MI];                 // block record per level (4<<lvl pixels), index (y/s)*(FW/s)+(x/s)
  uint8_t split[5][MI * MI];            // partition decision at level
  ModeCtx mc; CoefCtx cc;
  int qidx, dcq, acq;
  float lambda, last_sse;
  int mono, lossless;                   // alpha frame: luma only, qidx 0
  // decision-pass neighbourhood
  uint8_t mi_skip[MI][MI], mi_ymode[MI][MI];
} enc_t;
static enc_t E;
static uint8_t mi_lvl[MI][MI], w_lvl[MI][MI];   // block level per 4x4 cell (decision / write pass)

// tunable encoder parameters (defaults = shipped values; the dev CLI can override them)
static int g_pxm = 0;
static int g_t64 = 0;     // experimental 64x64 luma transform (off: streams are not yet decodable)
static float g_a64 = 0, g_a32 = 0, g_f5 = 0.5f;
static float g_f64 = 0.25f;
static struct { float lam, qr, q1; int lf, cdef_ypri, cdef_ysec, cdef_uvpri, cdef_uvsec, k, ml, cl, rng, pnu, ilg, uvp, pf, px, dr, pa, al, a2, pg, kv, ts, cs, pxl, cg, sp, sp8, spl, photo, adst, pyp, pys, puvp, plf, pxc, pit; float et, pmin, spm, mw; int xm, pxs, xn, puvs; float spa; } P = {0.06f, 0.42f, 0.0f, 0, 12, 3, 6, 2, 2, 0, 3, 8, 10, 4, 0, 1, 1, 3, 128, 9, 99, 1, 0, 1, 1, 5, 1000, 0, 40, 2, 11000, 1, 1, 1, 0, 6, 0, 5, 1, 40, 0, 0, 0, 1, 8, 0};
void tiny_effort(int e);
void tiny_param(const char *name, double v) {
  if (!strcmp(name, "effort")) tiny_effort((int)v); else if (!strcmp(name, "lam")) P.lam = v; else if (!strcmp(name, "qr")) P.qr = v; else if (!strcmp(name, "lf")) P.lf = v;
  else if (!strcmp(name, "ypri")) P.cdef_ypri = v; else if (!strcmp(name, "ysec")) P.cdef_ysec = v;
  else if (!strcmp(name, "uvpri")) P.cdef_uvpri = v; else if (!strcmp(name, "uvsec")) P.cdef_uvsec = v; else if (!strcmp(name, "k")) P.k = v; else if (!strcmp(name, "et")) P.et = v; else if (!strcmp(name, "pmin")) P.pmin = v; else if (!strcmp(name, "ml")) P.ml = v; else if (!strcmp(name, "cl")) P.cl = v; else if (!strcmp(name, "rng")) P.rng = v; else if (!strcmp(name, "pnu")) P.pnu = v; else if (!strcmp(name, "ilg")) P.ilg = v; else if (!strcmp(name, "uvp")) P.uvp = v; else if (!strcmp(name, "pf")) P.pf = v; else if (!strcmp(name, "px")) P.px = v; else if (!strcmp(name, "dr")) P.dr = v; else if (!strcmp(name, "pa")) P.pa = v; else if (!strcmp(name, "al")) P.al = v; else if (!strcmp(name, "a2")) P.a2 = v; else if (!strcmp(name, "pg")) P.pg = v; else if (!strcmp(name, "kv")) P.kv = v; else if (!strcmp(name, "ts")) P.ts = v; else if (!strcmp(name, "pxl")) P.pxl = v; else if (!strcmp(name, "cs")) P.cs = v; else if (!strcmp(name, "cg")) P.cg = v; else if (!strcmp(name, "photo")) P.photo = v; else if (!strcmp(name, "q1")) P.q1 = v; else if (!strcmp(name, "t64")) g_t64 = (int)v; else if (!strcmp(name, "f64")) g_f64 = v; else if (!strcmp(name, "a64")) g_a64 = v; else if (!strcmp(name, "pxm")) g_pxm = (int)v; else if (!strcmp(name, "a32")) g_a32 = v; else if (!strcmp(name, "f5")) g_f5 = v; else if (!strcmp(name, "spm")) P.spm = v; else if (!strcmp(name, "pit")) P.pit = v; else if (!strcmp(name, "pxc")) P.pxc = v; else if (!strcmp(name, "plf")) P.plf = v; else if (!strcmp(name, "pyp")) P.pyp = v; else if (!strcmp(name, "pys")) P.pys = v; else if (!strcmp(name, "puvp")) P.puvp = v; else if (!strcmp(name, "adst")) P.adst = v; else if (!strcmp(name, "sp8")) P.sp8 = v; else if (!strcmp(name, "sp")) P.sp = v; else if (!strcmp(name, "spl")) P.spl = v; else if (!strcmp(name, "xm")) P.xm = (int)v; else if (!strcmp(name, "mw")) P.mw = v; else if (!strcmp(name, "xn")) P.xn = (int)v; else if (!strcmp(name, "puvs")) P.puvs = (int)v; else if (!strcmp(name, "pxs")) P.pxs = (int)v; else if (!strcmp(name, "spa")) P.spa = v;
}

static inline int morton(int x4, int y4) {
  int m = 0;
  for (int i = 0; i < 6; i++) m |= ((x4 >> i & 1) << (2 * i)) | ((y4 >> i & 1) << (2 * i + 1));
  return m;
}
static inline int16_t *qcoef(int p, int x, int y) { return E.qc[p] + morton(x >> 2, y >> 2) * 16; }
static inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
static inline int ilog2(int v) { return 31 - __builtin_clz(v); }

// ================================================================ bit cost
static uint16_t cost_tab[1025];       // -log2(p/1024) in 1/16 bit... (see init_costs)
static void init_costs(void) {
  // cost in 1/256 bit units of probability p/1024, computed with an integer log2 (no libm).
  for (int i = 1; i <= 1024; i++) {
    // log2(1024/i) with 8 fractional bits via repeated squaring
    double v = 1024.0 / i;               // >= 1
    int ip = 0;
    while (v >= 2.0) { v *= 0.5; ip++; }
    int frac = 0;
    for (int b = 0; b < 8; b++) { v *= v; frac <<= 1; if (v >= 2.0) { v *= 0.5; frac |= 1; } }
    cost_tab[i] = (uint16_t)(ip * 256 + frac);
  }
  cost_tab[0] = cost_tab[1];
}
static inline int sym_cost(const cdf_t *icdf, int s) {   // 1/256 bit
  int hi = s > 0 ? icdf[s - 1] : 32768, lo = icdf[s];
  int p = hi - lo;
  return cost_tab[(p + 16) >> 5];   // cost_tab[0] == cost_tab[1]
}

// A sink either writes symbols (adapting the CDFs) or accumulates their cost.
typedef struct { rc_t *rc; int cost; } sink_t;
#ifdef TINY_TRACE
#include <stdio.h>
static FILE *trace_f;
#endif
static inline void S(sink_t *k, cdf_t *cdf, int v, int n) {
#ifdef TINY_TRACE
  if (k->rc && trace_f) fprintf(trace_f, "%d n=%d v=%d bits=%.2f\n", (int)k->rc->n, n, v, sym_cost(cdf, v) / 256.0);
#endif
  if (k->rc) put(k->rc, cdf, v, n); else k->cost += sym_cost(cdf, v);
}
static inline void BIT(sink_t *k, int b) { if (k->rc) rc_literal_bit(k->rc, b); else k->cost += 256; }

// ================================================================ quantiser / transforms
static const uint8_t q_to_qidx_hi[2] = {249, 255};
static int quantizer_to_qindex(int q) { return q < 62 ? q * 4 : q_to_qidx_hi[q - 62]; }

static float gain_dct[5], gain_id[4];       // coefficient scale so that inverse(coef) ~ residual
static int g_photo, g_lowcol;                           // photographic tile: no palette, no CDEF
static float dctm[4][32][32], dctmT[4][32][32], admT[3][16][16];               // orthonormal DCT-II matrices (N = 4,8,16,32)

static int cos_idx(int i) {                  // cos(i*pi/128) * 4096, any integer i
  i &= 255;
  if (i > 128) i = 256 - i;
  if (i > 64) return -cospi_tab[128 - i];
  return i == 64 ? 0 : cospi_tab[i];
}
static float fsqrt(float x) { float r = x > 1 ? x : 1; for (int i = 0; i < 20; i++) r = 0.5f * (r + x / r); return r; }

typedef void (*tf1d)(const int32_t *, int32_t *, int8_t, const int8_t *);
static const tf1d idct_f[4] = {av1_idct4, av1_idct8, av1_idct16, av1_idct32};
static const tf1d iadst_f[3] = {av1_iadst4, av1_iadst8, av1_iadst16};
static const tf1d iid_f[4] = {av1_iidentity4_c, av1_iidentity8_c, av1_iidentity16_c, av1_iidentity32_c};
static const int8_t inv_shift0[4] = {0, -1, -2, -2};
static const int8_t stage_range24[20] = {24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24};

// Inverse 2-D transform of libaom-layout coefficients, added to dst (n x n, stride FW).
static void inv_txfm_add(const int32_t *coef, int type, int lg, int n, uint8_t *dst) {
  int32_t buf[32 * 32], tin[32], tout[32];
  int tl = lg - 2;
  tf1d f = type == TX_IDTX ? iid_f[tl] : idct_f[tl], fc = f;
  if (type == TX_ADST_DCT || type == TX_ADST_ADST) fc = iadst_f[tl];       // vertical
  if (type == TX_DCT_ADST || type == TX_ADST_ADST) f = iadst_f[tl];         // horizontal
  for (int r = 0; r < n; r++) {
    int nz = 0;
    for (int c = 0; c < n; c++) { tin[c] = clampi(coef[c * n + r], -32768, 32767); nz |= tin[c]; }
    if (!nz) { for (int c = 0; c < n; c++) buf[r * n + c] = 0; continue; }     // an all-zero row stays zero
    f(tin, tout, 12, stage_range24);
    for (int c = 0; c < n; c++) {
      int sh = -inv_shift0[tl];
      buf[r * n + c] = sh ? (tout[c] + (1 << (sh - 1))) >> sh : tout[c];
    }
  }
  for (int c = 0; c < n; c++) {
    for (int r = 0; r < n; r++) tin[r] = clampi(buf[r * n + c], -32768, 32767);
    fc(tin, tout, 12, stage_range24);
    for (int r = 0; r < n; r++) {
      int v = (tout[r] + 8) >> 4;
      dst[r * FW + c] = (uint8_t)clampi(dst[r * FW + c] + v, 0, 255);
    }
  }
}


// Inverse 64x64 DCT of the 32x32 low-frequency coefficients (libaom layout coef[c * 32 + r]), added to dst (stride FW).
static void inv_txfm64_add(const int32_t *coef, uint8_t *dst) {
  static int32_t buf[64 * 64];
  int32_t tin[64], tout[64];
  for (int r = 0; r < 32; r++) {
    int nz = 0;
    for (int c = 0; c < 32; c++) { tin[c] = clampi(coef[c * 32 + r], -32768, 32767); nz |= tin[c]; }
    if (!nz) { for (int c = 0; c < 64; c++) buf[r * 64 + c] = 0; continue; }
    for (int c = 32; c < 64; c++) tin[c] = 0;
    av1_idct64(tin, tout, 12, stage_range24);
    for (int c = 0; c < 64; c++) buf[r * 64 + c] = (tout[c] + 2) >> 2;
  }
  for (int i = 32 * 64; i < 64 * 64; i++) buf[i] = 0;
  for (int c = 0; c < 64; c++) {
    for (int r = 0; r < 64; r++) tin[r] = clampi(buf[r * 64 + c], -32768, 32767);
    av1_idct64(tin, tout, 12, stage_range24);
    for (int r = 0; r < 64; r++) dst[r * FW + c] = (uint8_t)clampi(dst[r * FW + c] + ((tout[r] + 8) >> 4), 0, 255);
  }
}

static float lee_c[7][32];                  // 1 / (2 cos((2i+1) pi / 2N)) for N = 2^lg
static float lee_scale[5][64];              // orthonormal DCT-II scale per output index
// Lee's fast unnormalised DCT-II: X[k] = sum x[n] cos((2n+1) k pi / 2N)
static void lee_dct(const float *x, float *X, int N, int lg) {
  if (N == 1) { X[0] = x[0]; return; }
  float a[16], b[16], A[16], B[17];
  int h = N >> 1;
  for (int i = 0; i < h; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[lg][i]; }
  lee_dct(a, A, h, lg - 1); lee_dct(b, B, h, lg - 1); B[h] = 0;
  for (int k = 0; k < h; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; }
}
typedef float v4 __attribute__((vector_size(16)));
// Lee's DCT-II on four independent signals at once (one per vector lane).
static void lee_dct4(const v4 *x, v4 *X, int N, int lg) {
  if (N == 1) { X[0] = x[0]; return; }
  v4 a[32], b[32], A[32], B[33];
  int h = N >> 1;
  for (int i = 0; i < h; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[lg][i]; }
  lee_dct4(a, A, h, lg - 1); lee_dct4(b, B, h, lg - 1); B[h] = (v4){0, 0, 0, 0};
  for (int k = 0; k < h; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; }
}
// Orthonormal 2-D DCT * g, transposed layout coef[k * n + l] (k = horizontal, l = vertical frequency). n >= 8.
static void fdct2d_lee(const float *res, int lg, float *coef, float g) {
  int n = 1 << lg, t = lg - 2;
  float tmp[64 * 64];
  v4 in[64], out[64];
  for (int r0 = 0; r0 < n; r0 += 4) {
    for (int i = 0; i < n; i++) in[i] = (v4){res[r0 * n + i], res[(r0 + 1) * n + i], res[(r0 + 2) * n + i], res[(r0 + 3) * n + i]};
    lee_dct4(in, out, n, lg);
    for (int k = 0; k < n; k++) { float sc = lee_scale[t][k]; v4 o = out[k] * sc; tmp[r0 * n + k] = o[0]; tmp[(r0 + 1) * n + k] = o[1]; tmp[(r0 + 2) * n + k] = o[2]; tmp[(r0 + 3) * n + k] = o[3]; }
  }
  for (int k0 = 0; k0 < n; k0 += 4) {
    for (int r = 0; r < n; r++) in[r] = (v4){tmp[r * n + k0], tmp[r * n + k0 + 1], tmp[r * n + k0 + 2], tmp[r * n + k0 + 3]};
    lee_dct4(in, out, n, lg);
    for (int l = 0; l < n; l++) { v4 o = out[l] * (lee_scale[t][l] * g); coef[k0 * n + l] = o[0]; coef[(k0 + 1) * n + l] = o[1]; coef[(k0 + 2) * n + l] = o[2]; coef[(k0 + 3) * n + l] = o[3]; }
  }
}
static void init_transforms(void) {
  for (int lg = 1; lg <= 6; lg++) for (int i = 0; i < (1 << (lg - 1)); i++) lee_c[lg][i] = 1.0f / (2.0f * cos_idx((2 * i + 1) * 64 / (1 << lg)) * (1.0f / 4096));
  for (int t = 0; t < 5; t++) for (int k = 0; k < (4 << t); k++) lee_scale[t][k] = fsqrt(k ? 2.0f / (4 << t) : 1.0f / (4 << t));
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    for (int k = 0; k < n; k++)
      for (int i = 0; i < n; i++) {
        int idx = (2 * i + 1) * k * (64 / n);
        float sc = fsqrt(k ? 2.0f / n : 1.0f / n);
        dctm[t][k][i] = cos_idx(idx) * (1.0f / 4096) * sc;
        dctmT[t][i][k] = dctm[t][k][i];
      }
  }
  for (int t = 0; t < 3; t++) {                // ADST basis from the real inverse transform (unit-norm rows)
    int n = 4 << t;
    for (int k = 0; k < n; k++) {
      int32_t in[16] = {0}, out[16];
      in[k] = 1 << 14;
      iadst_f[t](in, out, 12, stage_range24);
      float nn = 0;
      for (int i = 0; i < n; i++) nn += (float)out[i] * (float)out[i];
      nn = fsqrt(nn);
      for (int i = 0; i < n; i++) admT[t][i][k] = (float)out[i] / nn;
    }
  }
  // calibrate gains with the real inverse transform
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    int32_t coef[32 * 32] = {0};
    uint8_t d[FH * FW];
    for (int type = 0; type < 2; type++) {
      memset(d, 128, sizeof d);
      coef[0] = type ? 128 : 2048;
      inv_txfm_add(coef, type ? TX_IDTX : TX_DCT, t + 2, n, d);   // t + 2 = log2(n)
      // DC impulse: dct -> flat n*n block of value v = V / (G * n);  identity -> single pixel V / G'
      float v = (float)(d[0] - 128);
      if (type == 0) gain_dct[t] = 2048.0f / (v * n);
      else gain_id[t] = 128.0f / v;
      coef[0] = 0;
    }
  }
  {                                           // 64x64 DCT (32x32 low-frequency coefficients)
    int32_t coef[32 * 32] = {0}; uint8_t d[FH * FW];
    memset(d, 128, sizeof d); coef[0] = 2048;
    inv_txfm64_add(coef, d);
    gain_dct[4] = 2048.0f / ((float)(d[0] - 128) * 64);
  }
}
