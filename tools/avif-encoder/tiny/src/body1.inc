
// ================================================================ frame constants / state
#define FW 256
#define FH 256
#define MI 64                       // 4x4 cells per side
enum { DC_PRED, V_PRED, H_PRED, D45_PRED, D135_PRED, D113_PRED, D157_PRED, D203_PRED, D67_PRED,
       SMOOTH_PRED, SMOOTH_V_PRED, SMOOTH_H_PRED, PAETH_PRED, UV_CFL = 13 };
enum { TX_DCT = 0, TX_ADST_DCT = 1, TX_DCT_ADST = 2, TX_ADST_ADST = 3, TX_IDTX = 9 };   // first = vertical (column) transform, second = horizontal

typedef struct {
  uint8_t lvl, skip, ymode, uvmode, txtype, cfl_js, cfl_idx; int8_t ad, uad;   // uad: chroma angle delta (directional uv mode)
  uint8_t pn[2], pc[24];                // palette sizes (Y, UV) and colours (Y[8], U[8], V[8])
  uint8_t txsp, tt4[4];                 // 8x8 block with luma split into four 4x4 transforms (tx_depth 1): their tx types
  int16_t eob4[4];                     //   and eobs (raster = morton order)
  int16_t eob[3];
  uint8_t fi;                          // filter intra mode + 1 (lossless 4x4 DC blocks), 0 = none
} blk_t;

typedef struct {
  uint8_t src[3][FH][FW], rec[3][FH][FW];
  uint8_t pm[2][FH][FW];                // palette colour-index maps (Y, UV)
  int16_t qc[3][MI * MI * 16];          // quantised levels, libaom layout (pos = col * n + row), morton-addressed
  blk_t bl[5][MI * MI];                 // block record per level (4<<lvl pixels), index (y/s)*(FW/s)+(x/s)
  uint8_t split[5][MI * MI];            // partition decision at level
  ModeCtx mc; CoefCtx cc;
  cdf_t fi_cdf[4][3], fim_cdf[6];       // use_filter_intra (4x4..32x32), filter_intra_mode
  int qidx, dcq, acq, quality;
  float lambda, last_sse;
  int mono, lossless, grey, aux;   // aux: alpha frame (mono is also set for grey colour frames coded as monochrome)                   // alpha frame: luma only, qidx 0
  // decision-pass neighbourhood
  uint8_t mi_skip[MI][MI], mi_ymode[MI][MI], mi_tx[MI][MI];   // mi_tx: luma transform width per 4x4 cell (tx_size context)
} enc_t;
static enc_t E;
static uint8_t mi_lvl[MI][MI], w_lvl[MI][MI];   // block level per 4x4 cell (decision / write pass)

// tunable encoder parameters (defaults = shipped values; the dev CLI can override them)
static int g_pxm = 0;
static int g_txsel;       // frame uses TX_MODE_SELECT (every block > 4x4 codes tx_depth)
static int g_slog;   // dev: log split decisions
static int g_uvlog;  // dev: log directional chroma candidates (stderr)
static int g_sm = 0; static float g_smt = -1.85f, g_sml = -1.85f, g_smp = -99;   // g_sml: palette-quantised (low-colour) map tiles   // g_smp: photo-tile threshold (<= -50: off)   // learned 16x16 early stop (on/off, threshold)
static float g_pld = 0;   // palette size ladder step 0..2 (continuous, dithered): 0 = {exact, 3, 5, 8} (low-colour tiles {exact, 4, 8}), 1 = {exact, 4, 8}, 2 = {exact, 5}
static float g_cfr = 1;   // CfL alpha search radius around the least-squares estimate (0..1, dithered)
static float g_pnmax = 128;   // ultra: no luma palette search on blocks with more than g_pnmax distinct luma values
static float g_sge = 0, g_sgr = 6; static int g_sgb = 4, g_sgd = 0; static float g_sgf = 0; static int g_sgx = 0, g_sgs = 2, g_sgk = 0, g_sgn = 1, g_sgm = 0, g_sgc = 0, g_sgv = 0, g_force = -1, g_bdt = 0, g_bdn = 1, g_bdq = 14, g_bdm = 12;   // bdt: band-detector veto, map threshold (eighth levels; 0 off), bdn: marked pixels needed, bdq: quiet source range, bdm: step margin (Q4)   // sgc: a vetoed stop searches one split level only (children stop at once); sgv: veto fired; g_force: level that must stop   // sgx: refuse an early stop when the reconstruction has a neighbour step >= sgx grey levels (luma) larger than the source step there while the source step is <= sgs (an added band edge on a smooth gradient; 0: off)   // sgf: threshold grows with the cell's source variance (texture masks); sgd: count only the cell's mean error (plateaus)   // stop gate: early stops are refused when a smooth 4x4 of the source (g_sgb x g_sgb cell, luma range <= g_sgr) carries visible error (MSE per sample > g_sge; 0: gate off)
static float g_pscr = 0, g_ucs = 0;   // ultra screens: on a g_pscr fraction (0..1, dithered) of blocks, luma palette candidates ranked by prediction SSE + 3 x map-bit estimate, only the winner coded; DC chroma not coded when CfL prediction SSE <= g_ucs % of DC's (0: off)
static float g_aq = 0, g_aqv = 24;   // smooth-area quantiser (AV1 delta-q): superblock qindex - aq x share of its 8x8 luma blocks that are smooth but
// not flat (0.5 < variance < aqv). Off: on 40 map tiles (ultra, lf 8) aq 12..40 is -0.3..-1.1 % bytes at equal SSIMULACRA2 and mixed on
// Butteraugli max; at equal size the smoother fills cost detail elsewhere (no visible net gain on the blocking crops).
static int g_dq_cur, g_dq_sb, g_dq_pending;   // delta-q state: decoder's current qindex, this superblock's, delta not yet coded
static cdf_t g_dq_cdf[5];
static int g_fq = 1, g_llcfl = 1;   // g_llcfl: CfL candidate on lossless 4x4 chroma; g_fq: post-filter (CDEF, deblocking) strengths fade out with quality (0: fixed strengths)
static int g_gmono = 1;  // grey colour frames (R = G = B) coded as monochrome AV1 (profile 0, no chroma planes)
static int g_llr = 1, g_llt = 4;     // lossless: palette blocks with 4x4 WHT residuals (else exact palettes only)
static int g_llk = 2, g_llm = 2, g_lld = 16, g_lls = 60, g_llsf = 1;   // lossless palette+residual: stop after g_llk palette sizes that do not improve (0: try all); largest level (2 = 16x16); k-means only on blocks with a step >= g_lld between neighbours
static int g_uvd = 1;     // directional chroma modes (V / H with angle delta, or the luma mode) next to DC, CfL and palette
static float g_uvr = 0.5f, g_uve = 0;   // directional chroma screen: best candidate's prediction SSE <= uvr x DC's, DC SSE >= uve per pixel
static float g_gcd = 0.5f, g_gsoft = 0.22f;   // greyscale photo test (see tiny_encode)
static float g_afl = 0.15f, g_abg = 0.07f; static int g_anu = 2000;   // aerial photo test for colour tiles below the colour-count threshold (see tiny_encode)
static int g_pnl = 0;     // 1: whole blocks with up to pnu (else 10) luma values only on low-colour tiles
static float g_spr = 0;   // early stop also needs the block's rate below g_spr bits/pixel (0 = off)
static int g_txs = 2, g_txk = 3, g_txa = 1; static int g_nodir = 0;   // nodir: no directional luma modes in blocks >= nodir px (dev; 0 off)   // TX_MODE_SELECT: 0 off, 1 photo tiles only, 2 all tiles, 3 map tiles only (fast tier); g_txk = luma modes tried with the 4x4 split, g_txa: angle delta search for them
static float g_a32 = 0, g_f5 = 0.5f;
// lf 8: deblocking on map tiles (free for the encoder). 40 tiles, every effort: -0.3..-0.8 % bytes at equal SSIMULACRA2, -0.1..-2.3 % at equal
// Butteraugli max, PSNR neutral, ringing and glyph flips slightly lower. Photo tiles keep plf.
static struct { float lam, qr, q1; int lf, cdef_ypri, cdef_ysec, cdef_uvpri, cdef_uvsec, k, ml, cl, rng, pnu, ilg, uvp, pf, px, dr, pa, al, a2, pg, kv, ts, cs, pxl, cg, sp, sp8, spl, photo, adst, pyp, pys, puvp, plf, pxc, pit; float et, pmin, spm, mw; int xm, pxs, xn, puvs; float spa, rq; int rqe, rqz; } P = {0.06f, 0.55f, 0.0f, 8, 12, 3, 6, 2, 2, 0, 3, 8, 16, 4, 0, 0, 1, 3, 128, 9, 99, 1, 0, 1, 1, 5, 1000, 0, 40, 2, 11000, 1, 1, 1, 0, 6, 0, 5, 1, 40, 0, 0, 0, 1, 8, 0, 0, 0.8f, 8, 2};
// Per-tool photo-mode switches. Shipped builds: every tool follows g_photo. Stats builds (TINY_STATS, bench/logrun.py):
// ph_lf / ph_cdef / ph_pal / ph_part / ph_xm = 0 or 1 force that tool's map / photo behaviour, -1 (default) follows g_photo.
enum { PH_LF, PH_CDEF, PH_PAL, PH_PART, PH_XM, PH_N };
#ifdef TINY_STATS
static int g_ph[PH_N] = {-1, -1, -1, -1, -1};
#define PH(i) (g_ph[i] < 0 ? g_photo : g_ph[i])
#else
#define PH(i) g_photo
#endif
void tiny_effort(int e);
void tiny_param(const char *name, double v) {
  if (!strcmp(name, "effort")) tiny_effort((int)v); else if (!strcmp(name, "llr")) g_llr = (int)v; else if (!strcmp(name, "llk")) g_llk = (int)v; else if (!strcmp(name, "llm")) g_llm = (int)v; else if (!strcmp(name, "lld")) g_lld = (int)v; else if (!strcmp(name, "lls")) g_lls = (int)v; else if (!strcmp(name, "llsf")) g_llsf = (int)v; else if (!strcmp(name, "llt")) g_llt = (int)v; else if (!strcmp(name, "gmono")) g_gmono = (int)v; else if (!strcmp(name, "fi")) g_fi = (int)v; else if (!strcmp(name, "fis")) g_fis = (int)v; else if (!strcmp(name, "fif")) g_fif = (int)v; else if (!strcmp(name, "fik")) g_fik = (int)v; else if (!strcmp(name, "gdr")) g_gdr = (int)v; else if (!strcmp(name, "uvd")) g_uvd = (int)v; else if (!strcmp(name, "uvr")) g_uvr = v; else if (!strcmp(name, "uve")) g_uve = v; else if (!strcmp(name, "pnl")) g_pnl = (int)v; else if (!strcmp(name, "gcd")) g_gcd = v; else if (!strcmp(name, "gsoft")) g_gsoft = v; else if (!strcmp(name, "afl")) g_afl = v; else if (!strcmp(name, "abg")) g_abg = v; else if (!strcmp(name, "anu")) g_anu = (int)v; else if (!strcmp(name, "txs")) g_txs = (int)v; else if (!strcmp(name, "spr")) g_spr = v; else if (!strcmp(name, "sm")) g_sm = (int)v; else if (!strcmp(name, "fq")) g_fq = (int)v; else if (!strcmp(name, "llcfl")) g_llcfl = (int)v; else if (!strcmp(name, "pscr")) g_pscr = v; else if (!strcmp(name, "pld")) g_pld = v; else if (!strcmp(name, "pnmax")) g_pnmax = v; else if (!strcmp(name, "cfr")) g_cfr = v; else if (!strcmp(name, "ucs")) g_ucs = v; else if (!strcmp(name, "smt")) g_smt = v; else if (!strcmp(name, "smp")) g_smp = v; else if (!strcmp(name, "sml")) g_sml = v; else if (!strcmp(name, "sge")) g_sge = v; else if (!strcmp(name, "sgr")) g_sgr = v; else if (!strcmp(name, "sgb")) g_sgb = (int)v; else if (!strcmp(name, "sgd")) g_sgd = (int)v; else if (!strcmp(name, "sgf")) g_sgf = v; else if (!strcmp(name, "sgx")) g_sgx = (int)v; else if (!strcmp(name, "sgs")) g_sgs = (int)v; else if (!strcmp(name, "sgk")) g_sgk = (int)v; else if (!strcmp(name, "sgn")) g_sgn = (int)v; else if (!strcmp(name, "sgm")) g_sgm = (int)v; else if (!strcmp(name, "sgc")) g_sgc = (int)v; else if (!strcmp(name, "bdt")) g_bdt = (int)v; else if (!strcmp(name, "bdn")) g_bdn = (int)v; else if (!strcmp(name, "bdq")) g_bdq = (int)v; else if (!strcmp(name, "bdm")) g_bdm = (int)v;
#ifdef TINY_STATS
  else if (!strcmp(name, "aq")) g_aq = v; else if (!strcmp(name, "aqv")) g_aqv = v;
  else if (!strcmp(name, "ph_lf")) g_ph[PH_LF] = (int)v; else if (!strcmp(name, "ph_cdef")) g_ph[PH_CDEF] = (int)v; else if (!strcmp(name, "ph_pal")) g_ph[PH_PAL] = (int)v;
  else if (!strcmp(name, "ph_part")) g_ph[PH_PART] = (int)v; else if (!strcmp(name, "ph_xm")) g_ph[PH_XM] = (int)v;
#endif
#ifdef TINY_DEV
  else if (!strcmp(name, "slog")) g_slog = (int)v;
  else if (!strcmp(name, "uvlog")) g_uvlog = (int)v;
#endif
 else if (!strcmp(name, "txk")) g_txk = (int)v; else if (!strcmp(name, "txa")) g_txa = (int)v; else if (!strcmp(name, "nodir")) g_nodir = (int)v; else if (!strcmp(name, "lam")) P.lam = v; else if (!strcmp(name, "qr")) P.qr = v; else if (!strcmp(name, "lf")) P.lf = v;
  else if (!strcmp(name, "ypri")) P.cdef_ypri = v; else if (!strcmp(name, "ysec")) P.cdef_ysec = v;
  else if (!strcmp(name, "uvpri")) P.cdef_uvpri = v; else if (!strcmp(name, "uvsec")) P.cdef_uvsec = v; else if (!strcmp(name, "k")) P.k = v; else if (!strcmp(name, "et")) P.et = v; else if (!strcmp(name, "pmin")) P.pmin = v; else if (!strcmp(name, "ml")) P.ml = v; else if (!strcmp(name, "cl")) P.cl = v; else if (!strcmp(name, "rng")) P.rng = v; else if (!strcmp(name, "pnu")) P.pnu = v; else if (!strcmp(name, "ilg")) P.ilg = v; else if (!strcmp(name, "uvp")) P.uvp = v; else if (!strcmp(name, "pf")) P.pf = v; else if (!strcmp(name, "px")) P.px = v; else if (!strcmp(name, "dr")) P.dr = v; else if (!strcmp(name, "pa")) P.pa = v; else if (!strcmp(name, "al")) P.al = v; else if (!strcmp(name, "a2")) P.a2 = v; else if (!strcmp(name, "pg")) P.pg = v; else if (!strcmp(name, "kv")) P.kv = v; else if (!strcmp(name, "ts")) P.ts = v; else if (!strcmp(name, "pxl")) P.pxl = v; else if (!strcmp(name, "cs")) P.cs = v; else if (!strcmp(name, "cg")) P.cg = v; else if (!strcmp(name, "photo")) P.photo = v; else if (!strcmp(name, "q1")) P.q1 = v; else if (!strcmp(name, "pxm")) g_pxm = (int)v; else if (!strcmp(name, "a32")) g_a32 = v; else if (!strcmp(name, "f5")) g_f5 = v; else if (!strcmp(name, "spm")) P.spm = v; else if (!strcmp(name, "pit")) P.pit = v; else if (!strcmp(name, "pxc")) P.pxc = v; else if (!strcmp(name, "plf")) P.plf = v; else if (!strcmp(name, "pyp")) P.pyp = v; else if (!strcmp(name, "pys")) P.pys = v; else if (!strcmp(name, "puvp")) P.puvp = v; else if (!strcmp(name, "adst")) P.adst = v; else if (!strcmp(name, "sp8")) P.sp8 = v; else if (!strcmp(name, "sp")) P.sp = v; else if (!strcmp(name, "spl")) P.spl = v; else if (!strcmp(name, "xm")) P.xm = (int)v; else if (!strcmp(name, "mw")) P.mw = v; else if (!strcmp(name, "xn")) P.xn = (int)v; else if (!strcmp(name, "puvs")) P.puvs = (int)v; else if (!strcmp(name, "pxs")) P.pxs = (int)v; else if (!strcmp(name, "spa")) P.spa = v; else if (!strcmp(name, "ief")) g_ief = (int)v; else if (!strcmp(name, "iefc")) g_iefc = (int)v; else if (!strcmp(name, "rq")) P.rq = v; else if (!strcmp(name, "rqe")) P.rqe = (int)v; else if (!strcmp(name, "rqz")) P.rqz = (int)v;
}

// Spread the six bits of a 4x4 cell coordinate into alternating positions.
static inline unsigned spread_cell(unsigned cell) {
  cell = (cell | (cell << 4)) & 0x0f0f;
  cell = (cell | (cell << 2)) & 0x3333;
  return (cell | (cell << 1)) & 0x5555;
}
static inline int morton(int x4, int y4) {
  return spread_cell(x4) | (spread_cell(y4) << 1);
}
static inline int16_t *qcoef(int p, int x, int y) { return E.qc[p] + morton(x >> 2, y >> 2) * 16; }
static inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
// Continuous knobs over discrete settings: v = 1.3 gives step 1 on 70 % and step 2 on 30 % of the blocks, chosen by a hash of
// the block position (deterministic, spatially uncorrelated), so size and time move smoothly with v.
static inline int dith(float v, int x, int y, int lvl) {
  int b = (int)v; float f = v - (float)b;
  uint32_t h = ((uint32_t)x * 73856093u ^ (uint32_t)y * 19349663u ^ (uint32_t)lvl * 83492791u) * 2654435761u;
  return b + ((float)(h >> 16) < f * 65536.0f);
}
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
#if defined(TINY_TRACE) || defined(TINY_DEV)
#include <stdio.h>
#endif
#ifdef TINY_TRACE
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

static float gain_dct[4], gain_id[4];       // coefficient scale so that inverse(coef) ~ residual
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

// 4-lane inverse transforms: lane i of every v4i is an independent signal (four rows or four columns at once).
#include "txfm4.inc"
typedef void (*vf1d)(const v4i *, v4i *);
static void v_iadst4(const v4i *in, v4i *out) {          // libaom's 4-point ADST works in 64 bits: run it per lane
  for (int l = 0; l < 4; l++) {
    int32_t a[4] = {in[0][l], in[1][l], in[2][l], in[3][l]}, b[4];
    av1_iadst4(a, b, 12, stage_range24);
    for (int i = 0; i < 4; i++) out[i][l] = b[i];
  }
}
// identity transforms; inputs are clamped to 16 bits, so the 32-bit products below equal the 64-bit ones
static void v_iid4(const v4i *in, v4i *out) { for (int i = 0; i < 4; i++) out[i] = (in[i] * NewSqrt2 + 2048) >> 12; }
static void v_iid8(const v4i *in, v4i *out) { for (int i = 0; i < 8; i++) out[i] = in[i] * 2; }
static void v_iid16(const v4i *in, v4i *out) { for (int i = 0; i < 16; i++) out[i] = (in[i] * (2 * NewSqrt2) + 2048) >> 12; }
static void v_iid32(const v4i *in, v4i *out) { for (int i = 0; i < 32; i++) out[i] = in[i] * 4; }
static const vf1d v_idct_f[4] = {v_idct4, v_idct8, v_idct16, v_idct32};
static const vf1d v_iadst_f[3] = {v_iadst4, v_iadst8, v_iadst16};
static const vf1d v_iid_f[4] = {v_iid4, v_iid8, v_iid16, v_iid32};
static inline v4i vclamp(v4i v, int lo, int hi) {
  v4i l = {lo, lo, lo, lo}, h = {hi, hi, hi, hi};
  v4i m = v < l; v = (l & m) | (v & ~m);
  m = v > h; return (h & m) | (v & ~m);
}

// The common 4x4 DCT uses a single four-lane group in each pass and
// has no intermediate shift. Keep it out of the generic transform loops.
static void inv_dct4_add(const int32_t *coef, uint8_t *dst, int stride) {
  v4i input[4], horizontal[4], vertical[4];
  for (int i = 0; i < 4; i++) input[i] = vclamp(*(const v4iu *)(coef + 4 * i), -32768, 32767);
  v_idct4(input, horizontal);
  v4i a = horizontal[0], b = horizontal[1], c = horizontal[2], d = horizontal[3];
  v4i ab0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), ab1 = __builtin_shufflevector(a, b, 2, 6, 3, 7);
  v4i cd0 = __builtin_shufflevector(c, d, 0, 4, 1, 5), cd1 = __builtin_shufflevector(c, d, 2, 6, 3, 7);
  input[0] = vclamp(__builtin_shufflevector(ab0, cd0, 0, 1, 4, 5), -32768, 32767);
  input[1] = vclamp(__builtin_shufflevector(ab0, cd0, 2, 3, 6, 7), -32768, 32767);
  input[2] = vclamp(__builtin_shufflevector(ab1, cd1, 0, 1, 4, 5), -32768, 32767);
  input[3] = vclamp(__builtin_shufflevector(ab1, cd1, 2, 3, 6, 7), -32768, 32767);
  v_idct4(input, vertical);
  for (int r = 0; r < 4; r++) {
    uint8_t *row = dst + r * stride;
#ifdef __wasm_simd128__
    v128_t px = wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(row)));
    v128_t values = wasm_i32x4_add(px, (vertical[r] + 8) >> 4);
    v128_t narrow = wasm_i16x8_narrow_i32x4(values, values);
    wasm_v128_store32_lane(row, wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
#else
    v4b px;
    memcpy(&px, row, 4);
    v4i values = vclamp(__builtin_convertvector(px, v4i) + ((vertical[r] + 8) >> 4), 0, 255);
    px = __builtin_convertvector(values, v4b);
    memcpy(row, &px, 4);
#endif
  }
}

// Inverse 2-D transform of libaom-layout coefficients, added to dst (n x n, stride ds).
static void inv_txfm_add(const int32_t *coef, int type, int lg, int n, uint8_t *dst, int ds) {
  WK(itx_px, n * n);
  if (lg == 2 && type == TX_DCT) {
    inv_dct4_add(coef, dst, ds);
    return;
  }
  v4i buf[32 * 8], tin[32], tout[32];       // buf[c * ng + g]: row-pass output of column c for rows 4g..4g+3 (one per lane)
  int tl = lg - 2, ng = n >> 2;
  vf1d f = type == TX_IDTX ? v_iid_f[tl] : v_idct_f[tl], fc = f;
  if (type == TX_ADST_DCT || type == TX_ADST_ADST) fc = v_iadst_f[tl];       // vertical
  if (type == TX_DCT_ADST || type == TX_ADST_ADST) f = v_iadst_f[tl];         // horizontal
  int sh = -inv_shift0[tl];
  v4i rnd = {0, 0, 0, 0}; if (sh) rnd += 1 << (sh - 1);
  for (int g = 0; g < ng; g++) {
    v4i nz = {0, 0, 0, 0};
    for (int c = 0; c < n; c++) { v4i v = vclamp(*(const v4iu *)(coef + c * n + 4 * g), -32768, 32767); tin[c] = v; nz |= v; }
    if (!(nz[0] | nz[1] | nz[2] | nz[3])) { for (int c = 0; c < n; c++) buf[c * ng + g] = (v4i){0, 0, 0, 0}; continue; }   // all-zero rows stay zero
    f(tin, tout);
    for (int c = 0; c < n; c++) buf[c * ng + g] = (tout[c] + rnd) >> sh;
  }
  for (int c0 = 0; c0 < n; c0 += 4) {
    for (int g = 0; g < ng; g++) {          // 4x4 transpose: lane = column, vector index = row
      v4i a = buf[(c0 + 0) * ng + g], b = buf[(c0 + 1) * ng + g], c = buf[(c0 + 2) * ng + g], d = buf[(c0 + 3) * ng + g];
      v4i t0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), t1 = __builtin_shufflevector(a, b, 2, 6, 3, 7);
      v4i t2 = __builtin_shufflevector(c, d, 0, 4, 1, 5), t3 = __builtin_shufflevector(c, d, 2, 6, 3, 7);
      tin[4 * g + 0] = vclamp(__builtin_shufflevector(t0, t2, 0, 1, 4, 5), -32768, 32767);
      tin[4 * g + 1] = vclamp(__builtin_shufflevector(t0, t2, 2, 3, 6, 7), -32768, 32767);
      tin[4 * g + 2] = vclamp(__builtin_shufflevector(t1, t3, 0, 1, 4, 5), -32768, 32767);
      tin[4 * g + 3] = vclamp(__builtin_shufflevector(t1, t3, 2, 3, 6, 7), -32768, 32767);
    }
    fc(tin, tout);
    for (int r = 0; r < n; r++) {
      uint8_t *d = dst + r * ds + c0;
      v4b px; memcpy(&px, d, 4);
      v4i v = vclamp(__builtin_convertvector(px, v4i) + ((tout[r] + 8) >> 4), 0, 255);
      px = __builtin_convertvector(v, v4b);
      memcpy(d, &px, 4);
    }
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
// Lee's DCT-II on four independent signals at once (one per vector lane). Size-specialised, fully unrolled copies (N = 2..32) for the
// forward transforms of 8x8..32x32 blocks; the generic recursive version serves the experimental 64-point transform.
static void lee_dct4(const v4 *x, v4 *X, int N, int lg) {
  if (N == 1) { X[0] = x[0]; return; }
  v4 a[32], b[32], A[32], B[33];
  int h = N >> 1;
  for (int i = 0; i < h; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[lg][i]; }
  lee_dct4(a, A, h, lg - 1); lee_dct4(b, B, h, lg - 1); B[h] = (v4){0, 0, 0, 0};
  for (int k = 0; k < h; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; }
}
#define LEE_FN(N, LG, H, ATTR) \
  static ATTR void lee4_##N(const v4 *x, v4 *X) { \
    v4 a[N / 2], b[N / 2], A[N / 2], B[N / 2 + 1]; \
    for (int i = 0; i < N / 2; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[LG][i]; } \
    lee4_##H(a, A); lee4_##H(b, B); B[N / 2] = (v4){0, 0, 0, 0}; \
    for (int k = 0; k < N / 2; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; } \
  }
#define INL inline __attribute__((always_inline))
static INL void lee4_1(const v4 *x, v4 *X) { X[0] = x[0]; }
LEE_FN(2, 1, 1, INL) LEE_FN(4, 2, 2, INL) LEE_FN(8, 3, 4, __attribute__((noinline))) LEE_FN(16, 4, 8, __attribute__((noinline))) LEE_FN(32, 5, 16, __attribute__((noinline)))
typedef float v4fu __attribute__((vector_size(16), aligned(4)));
#define TR4(a, b, c, d, r0, r1, r2, r3) { \
  v4 t0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), t1 = __builtin_shufflevector(a, b, 2, 6, 3, 7); \
  v4 t2 = __builtin_shufflevector(c, d, 0, 4, 1, 5), t3 = __builtin_shufflevector(c, d, 2, 6, 3, 7); \
  r0 = __builtin_shufflevector(t0, t2, 0, 1, 4, 5); r1 = __builtin_shufflevector(t0, t2, 2, 3, 6, 7); \
  r2 = __builtin_shufflevector(t1, t3, 0, 1, 4, 5); r3 = __builtin_shufflevector(t1, t3, 2, 3, 6, 7); }
// Orthonormal 2-D DCT * g, transposed layout coef[k * n + l] (k = horizontal, l = vertical frequency). n >= 8.
static void fdct2d_lee(const float *res, int lg, float *coef, float g) {
  int n = 1 << lg, t = lg - 2;
  WK(fdct_lee, n * n * lg);
  void (*lf)(const v4 *, v4 *) = lg == 3 ? lee4_8 : lg == 4 ? lee4_16 : lee4_32;
  static float tmp[32 * 32];
  v4 in[64], out[64];
  for (int r0 = 0; r0 < n; r0 += 4) {
    for (int i = 0; i < n; i += 4) {
      v4 a = *(const v4fu *)(res + r0 * n + i), b = *(const v4fu *)(res + (r0 + 1) * n + i);
      v4 c = *(const v4fu *)(res + (r0 + 2) * n + i), d = *(const v4fu *)(res + (r0 + 3) * n + i);
      TR4(a, b, c, d, in[i], in[i + 1], in[i + 2], in[i + 3])
    }
    lf(in, out);
    for (int k = 0; k < n; k += 4) {
      v4 a = out[k] * lee_scale[t][k], b = out[k + 1] * lee_scale[t][k + 1], c = out[k + 2] * lee_scale[t][k + 2], d = out[k + 3] * lee_scale[t][k + 3];
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(tmp + r0 * n + k) = q0; *(v4fu *)(tmp + (r0 + 1) * n + k) = q1; *(v4fu *)(tmp + (r0 + 2) * n + k) = q2; *(v4fu *)(tmp + (r0 + 3) * n + k) = q3;
    }
  }
  for (int k0 = 0; k0 < n; k0 += 4) {
    for (int r = 0; r < n; r++) in[r] = *(const v4fu *)(tmp + r * n + k0);
    lf(in, out);
    for (int l = 0; l < n; l += 4) {
      v4 a = out[l] * (lee_scale[t][l] * g), b = out[l + 1] * (lee_scale[t][l + 1] * g), c = out[l + 2] * (lee_scale[t][l + 2] * g), d = out[l + 3] * (lee_scale[t][l + 3] * g);
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(coef + k0 * n + l) = q0; *(v4fu *)(coef + (k0 + 1) * n + l) = q1; *(v4fu *)(coef + (k0 + 2) * n + l) = q2; *(v4fu *)(coef + (k0 + 3) * n + l) = q3;
    }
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
      inv_txfm_add(coef, type ? TX_IDTX : TX_DCT, t + 2, n, d, FW);   // t + 2 = log2(n)
      // DC impulse: dct -> flat n*n block of value v = V / (G * n);  identity -> single pixel V / G'
      float v = (float)(d[0] - 128);
      if (type == 0) gain_dct[t] = 2048.0f / (v * n);
      else gain_id[t] = 128.0f / v;
      coef[0] = 0;
    }
  }
}
