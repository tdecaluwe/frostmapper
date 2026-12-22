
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

static const uint8_t mode_tx[13] = {TX_DCT, TX_ADST_DCT, TX_DCT_ADST, TX_DCT, TX_ADST_ADST, TX_ADST_DCT, TX_DCT_ADST, TX_DCT_ADST, TX_ADST_DCT,
                                    TX_ADST_ADST, TX_ADST_DCT, TX_DCT_ADST, TX_ADST_ADST};   // transform type implied by an intra mode
static int uv_txtype(int uvmode, int lg) { return uvmode == UV_CFL || lg >= 5 ? TX_DCT : mode_tx[uvmode]; }   // chroma: implied by the uv mode
static int g_ftx = -1;    // code_plane: force this transform type (chroma of a directional uv mode)

// residual -> coefficients, levels (libaom layout). Returns eob (in scan order).
static float q_err;      // squared coefficient-domain error of the last quantise() call
static float q_cf[32 * 32], q_st[2];   // its coefficients and (DC, AC) quantiser steps, for rdoq()
static int quantise(const float *res, int lg, int type, int16_t *lev, int dc_q, int ac_q) {
  int n = 1 << lg, t = lg - 2, eob = 0;
  WK(tx_px, n * n); WK(fmm_ops, type == TX_IDTX ? n * n : type == TX_DCT && lg >= 3 ? 0 : 2 * n * n * n);
  float *coef = q_cf;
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
  float f5 = shift ? E.settings->f5 : 1.0f, rdc = 1.0f / (dc_q * f5), rac = 1.0f / (ac_q * f5), qdc = dc_q * f5, qac = ac_q * f5;
  (void)scan;
  float qe = 0, qr = E.settings->qr;
  q_st[0] = qdc; q_st[1] = qac;
  {   // DC
    float c0 = coef[0], a = c0 < 0 ? -c0 : c0;
    int l = (int)(a * rdc + qr);
    lev[0] = (int16_t)(c0 < 0 ? -l : l);
    float d = a - l * qdc; qe = d * d;
  }
  // Compute levels and squared errors in vector lanes. Accumulate errors in coefficient order to keep the exact rounding.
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
      v4 error = d * d;
      qe += error[1]; qe += error[2]; qe += error[3];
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
      v4 error = d * d;
      qe += error[0]; qe += error[1]; qe += error[2]; qe += error[3];
      v4i m = (__builtin_convertvector(*(const v4us *)(isc + pos), v4i) + one) & (l != 0);
      v4i gt = m > vem;
      vem = (m & gt) | (vem & ~gt);
    }
    for (int i = 0; i < 4; i++) em = vem[i] > em ? vem[i] : em;
  }
  q_err = qe;
  eob = em;
  return eob;
}

// Rate-distortion optimised quantisation (greedy, after libaom's av1_optimize_txb): walks the levels of the last quantise() in reverse
// scan order and lowers a level by one where dist + lam * rate drops (CDF costs in the real contexts; the neighbours later in the scan
// are final), then moves the end of block back over up to P.rqe non-zero levels where that pays. lam: coefficient-domain squared error
// per 1/256 bit. Updates q_err; q_rate = estimated coefficient rate (eob, levels, signs; contexts of the walk).
static int q_rate;
static int eob_tab[4][2][24];
static uint8_t eob_index[1025];

static void init_eob_index(void) {
  for (int e = 1; e <= 1024; e++) {
    int token = e < 3 ? e : 33 - __builtin_clz(e - 1);
    int bits = eob_bits[token];
    int extra = bits ? ((e - eob_start[token]) >> (bits - 1)) & 1 : 0;
    eob_index[e] = (uint8_t)(2 * token + extra);
  }
}
static void eob_tab_init(void) {
  rdoq_tables_ready = 0;
  for (int t = 0; t < 4; t++) for (int pt = 0; pt < 2; pt++) for (int k = 1; k <= 2 * t + 5; k++) for (int b = 0; b < 2; b++)
    eob_tab[t][pt][2 * k + b] = eob_cost(t + 2, pt, eob_start[k] + (eob_bits[k] ? b << (eob_bits[k] - 1) : 0));
}
static inline int eob_c(int t, int pt, int e) {
  return eob_tab[t][pt][eob_index[e]];
}
static int rdoq(int16_t *lev, int lg, int pt, int eob, float lam, int tail_limit) {
  int t = lg - 2, n = 1 << lg, S_ = n + 4, nn = n * n;
  WK(rdoq_coef, eob);
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_STATS)
  prefix_rdoq_work += eob;
#endif
  if (eob == 1) {
    const int l = abs(lev[0]);
    const cdf_t *base = E.cc.base_eob[t][pt][0];
    const cdf_t *br = E.cc.br[t][pt][0];
    const int base_cost = sym_cost(base, (l > 3 ? 3 : l) - 1);
    int rate = base_cost + 256 + (l > 2 ? br_cost(br, l) : 0);
    if (l > 1) {
      const float a = __builtin_fabsf(q_cf[0]), step = q_st[0];
      const float error = a - l * step, delta = step * (step + 2 * error);
      if (l < 3 || delta < lam * 2048) {
        const int k = l - 1;
        const int candidate = (k < 3 ? sym_cost(base, k - 1) : base_cost) + 256 +
                              (k > 2 ? br_cost(br, k) : 0);
        if (delta + lam * (candidate - rate) < 0) {
          q_err += delta;
          rate = candidate;
          lev[0] = (int16_t)(lev[0] < 0 ? -k : k);
        }
      }
    }
    q_rate = rate + eob_c(t, pt, 1);
    return 1;
  }
  const uint16_t *scan = scan_tab[t];
  const uint32_t *metadata = coeff_scan[t];
  CoefCtx *cc = &E.cc;
  rdoq_costs *costs = rdoq_cost_table(t, pt);
  cdf_t (*br)[5] = cc->br[t][pt];
  int tot = 0, best_eob = eob, ec0 = eob_c(t, pt, eob), br_ = 0;
  int tail_rate = 0, tail_nz = 0, test_tail = 0;
  float qe = q_err, tail_dist = 0, best = 0, bd = 0;
  for (int c = eob - 1; c >= 0; c--) {
    const unsigned info = metadata[c], offset = coeff_level_index(info);
    int pos = coeff_position(info), l = abs(lev[pos]), last = c == eob - 1;
    uint16_t *q = lvq + offset;
    const uint16_t *bc;
    if (last) bc = costs->last[c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3];
    else {
      int mag = (q[1] + q[S_] + q[S_ + 1] + q[2] + q[2 * S_]) >> 12;
      bc = costs->base[c ? ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + coeff_base_offset(info) : 0];
    }
    int extend_tail = c > 0 && tail_nz < tail_limit;
    if (!l) {
      tot += bc[0];
      if (extend_tail) tail_rate += bc[0];
      test_tail = extend_tail;
      continue;
    }
    const uint16_t *brc = NULL;
    if (l > 2) {
      int ctx = br_mag(q, S_) + coeff_br_offset(info);
      brc = rdoq_br_table(costs, br[ctx], ctx);
    }
    float a = __builtin_fabsf(q_cf[pos]), st = q_st[pos != 0], e1 = a - l * st, dd = st * (st + 2 * e1);
    int b1 = bc[(l > 3 ? 3 : l) - last], r1 = b1 + 256 + (l > 2 ? rdoq_br_cost(brc, l) : 0);
    if (l > last && (l < 3 || dd < lam * 2048)) {
      int k = l - 1, b = k < 3 ? bc[k - last] : b1, r = b + (k ? 256 : 0) + (k > 2 ? rdoq_br_cost(brc, k) : 0);
      if (dd + lam * (r - r1) < 0) { qe += dd; e1 += st; r1 = r; b1 = b; l = k; lev[pos] = (int16_t)(lev[pos] < 0 ? -k : k); }
    }
    tot += r1;
    if (l) {
      *q = (uint16_t)((l > 63 ? 63 : l) | ((l > 3 ? 3 : l) << 12));
      // The coefficients after c have already been optimized. Test c as
      // the new last coefficient before adding it to the removable tail.
      if (test_tail) {
        int end = c + 1;
        int ctx = c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3;
        int dr = eob_c(t, pt, end) - ec0 - tail_rate + costs->last[ctx][(l > 3 ? 3 : l) - 1] - b1;
        float J = tail_dist + lam * dr;
        if (J < best) { best = J; best_eob = end; bd = tail_dist; br_ = dr; }
      }
      if (extend_tail) { tail_dist += a * a - e1 * e1; tail_nz++; }
    }
    if (extend_tail) tail_rate += r1;
    test_tail = extend_tail;
  }
  clear_coeff_contexts(metadata, n, eob);
  for (int c = best_eob; c < eob; c++) lev[scan[c]] = 0;
  eob = best_eob;
  q_err = qe + bd; q_rate = tot + ec0 + br_;
  return eob;
}

static void dequant_recon(const int16_t *lev, int eob, int lg, int type, int dc_q, int ac_q, uint8_t *dst, int ds) {
  int n = 1 << lg, shift = lg == 5;
  if (eob == 1 && type == TX_DCT) {
    // With only DC, both inverse DCT passes reduce to one rounded
    // cosine product and the reconstructed residual is spatially uniform.
    int dc = ((abs(lev[0]) * dc_q) & 0xffffff) >> shift;
    int input = clampi(lev[0] < 0 ? -dc : dc, -32768, 32767);
    int horizontal = (cospi_tab[32] * input + 2048) >> 12;
    int sh = -inv_shift0[lg - 2];
    if (sh) horizontal = (horizontal + (1 << (sh - 1))) >> sh;
    int vertical = (cospi_tab[32] * horizontal + 2048) >> 12;
    int delta = (vertical + 8) >> 4;
    WK(itx_px, n * n);
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++)
      dst[r * ds + c] = (uint8_t)clampi(dst[r * ds + c] + delta, 0, 255);
    return;
  }
  int32_t dq[32 * 32];
  for (int pos = 0; pos < n * n; pos++) {
    int a = abs(lev[pos]);
    int v = ((a * (pos == 0 ? dc_q : ac_q)) & 0xffffff) >> shift;
    dq[pos] = lev[pos] < 0 ? -v : v;
  }
  inv_txfm_add(dq, type, lg, n, dst, ds);
}

static inline int alpha_constrained(int p) { return E.aux && !E.lossless && p == 0; }
// Integral image in 4x4 cells: exact endpoint occupancy, no per-trial scan.
static unsigned alpha_endpoints[(FH/4+1)*(FW/4+1)];
static void alpha_endpoint_prep(void) {
  const int stride=FW/4+1;
  memset(alpha_endpoints,0,sizeof alpha_endpoints);
  for (int y=0;y<FH/4;++y) {
    unsigned row=0;
    for (int x=0;x<FW/4;++x) {
      unsigned count=0;
      for (int r=0;r<4;++r) for (int c=0;c<4;++c) {
        const int a=E.src[0][4*y+r][4*x+c];
        count += a==0 || a==255;
      }
      row+=count;
      alpha_endpoints[(y+1)*stride+x+1]=alpha_endpoints[y*stride+x+1]+row;
    }
  }
}
static inline int alpha_has_endpoints(int x,int y,int n) {
  const int stride=FW/4+1, a=x/4, b=y/4, h=n/4;
  return alpha_endpoints[(b+h)*stride+a+h] + alpha_endpoints[b*stride+a] !=
         alpha_endpoints[(b+h)*stride+a] + alpha_endpoints[b*stride+a+h];
}
static int alpha_endpoint_errors(int x, int y, int n, const uint8_t *dst, int stride) {
  int errors = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    const int a = E.src[0][y+r][x+c];
    errors += (a == 0 || a == 255) && a != dst[r*stride+c];
  }
  return errors;
}
static int alpha_distortion(int x, int y, int n, const uint8_t *dst, int stride) {
  int cost = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    const int a = E.src[0][y+r][x+c], d = a - dst[r*stride+c];
    cost += d*d + ((a == 0 || a == 255) && d ? alpha_endpoint_penalty : 0);
  }
  return cost;
}
static int sse_block(int p, int x, int y, int n) {
  WK(sad_px, n * n);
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
static void recon_to(int p, uint8_t *dst, int lg, const uint8_t *pred, const int16_t *lev, int eob, int tx) {
  int n = 1 << lg;
  memcpy(dst, pred, n * n);
  if (eob) dequant_recon(lev, eob, lg, tx, E.dcq, p ? E.uv_acq : E.acq, dst, n);
}

// Codes one plane block with the given prediction. Tries DCT (and IDTX when allowed), keeps the best.
// Writes the reconstruction, fills lev/eob/txtype and returns J = SSE + lambda * bits.
#ifdef TINY_CPP_FEEDBACK
static int prediction_sse(int p, int x, int y, int n, const uint8_t *pred);
#endif
// 4x4 IDTX is spatially separable: one coefficient controls one sample.
// Exact integer reconstruction, matching the two identity passes.
static int alpha_idtx4_delta(int level, int q) {
  int v = clampi(level * q, -32768, 32767);
  v = round_shift((int64_t)v * NewSqrt2, NewSqrt2Bits);
  v = clampi(v, -32768, 32767);
  v = round_shift((int64_t)v * NewSqrt2, NewSqrt2Bits);
  return (v + 8) >> 4;
}

static int alpha_idtx4_repair(int x, int y, const uint8_t *pred, int16_t *lev) {
  int eob = 0;
  for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c) {
    const int i = 4*r+c, pos = 4*c+r;
    const int a = E.src[0][y+r][x+c], d = a-pred[i];
    const int q = pos ? E.acq : E.dcq;
    // Start at nearest level and move outward only as far as clipping
    // requires. A zero residual stays zero at an already exact endpoint.
    int l = (abs(d)*8 + q/2)/q;
    if (d < 0) l = -l;
    if (a == 0) {
      while (pred[i]+alpha_idtx4_delta(l,q)>0) --l;
      while (l<0 && pred[i]+alpha_idtx4_delta(l+1,q)<=0) ++l;
    } else if (a == 255) {
      while (pred[i]+alpha_idtx4_delta(l,q)<255) ++l;
      while (l>0 && pred[i]+alpha_idtx4_delta(l-1,q)>=255) --l;
    }
    lev[pos]=(int16_t)l;
    if (l && iscan_tab[0][pos]+1>eob) eob=iscan_tab[0][pos]+1;
  }
  return eob;
}

static float code_plane(int p, int x, int y, int n, const uint8_t *pred, int16_t *lev, int *eob_out, int *txtype,
                        int ymode, int allow_idtx, int skip_ctx) {
  const int plane_acq = p ? E.uv_acq : E.acq;
  int lg = ilog2(n);
  WK(cp, 1); WK(cp_px, n * n);
#ifdef TINY_CPP_FEEDBACK
  if (n == 4 && E.tiny_transform_setup_cost) WK(cp4, 1);
#endif
  float res[32 * 32];
  int ei = 0, mri = 0;  // Integer residual energy and peak preserve the scalar rounding below.
#ifdef __wasm_simd128__
  v128_t energy = wasm_i32x4_splat(0);
  v128_t peak = wasm_i16x8_splat(0);
  if (n == 4) {
    // Pack all four rows so energy and peak take only two vector reductions.
    const uint8_t *src = &E.src[p][y][x];
    v128_t rows = wasm_v128_load32_zero(src);
    rows = wasm_v128_load32_lane(src + FW, rows, 1);
    rows = wasm_v128_load32_lane(src + 2 * FW, rows, 2);
    rows = wasm_v128_load32_lane(src + 3 * FW, rows, 3);
    const v128_t estimated = wasm_v128_load(pred);
    const v128_t lower = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(rows),
                                        wasm_u16x8_extend_low_u8x16(estimated));
    const v128_t upper = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(rows),
                                        wasm_u16x8_extend_high_u8x16(estimated));
    energy = wasm_i32x4_add(wasm_i32x4_dot_i16x8(lower, lower),
                           wasm_i32x4_dot_i16x8(upper, upper));
    peak = wasm_i16x8_max(wasm_i16x8_abs(lower), wasm_i16x8_abs(upper));
    wasm_v128_store(res, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(lower)));
    wasm_v128_store(res + 4, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(lower)));
    wasm_v128_store(res + 8, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(upper)));
    wasm_v128_store(res + 12, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(upper)));
  } else {
    for (int r = 0; r < n; r++) {
      const uint8_t *src = &E.src[p][y + r][x];
      const uint8_t *pr = pred + r * n;
      float *row = res + r * n;
      for (int c = 0; c < n; c += 8) {
        const v128_t a = wasm_v128_load64_zero(src + c);
        const v128_t b = wasm_v128_load64_zero(pr + c);
        const v128_t d = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(a), wasm_u16x8_extend_low_u8x16(b));
        energy = wasm_i32x4_add(energy, wasm_i32x4_dot_i16x8(d, d));
        peak = wasm_i16x8_max(peak, wasm_i16x8_abs(d));
        wasm_v128_store(row + c, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(d)));
        wasm_v128_store(row + c + 4, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(d)));
      }
    }
  }
  int32_t lanes[4];
  int16_t peaks[8];
  wasm_v128_store(lanes, energy);
  wasm_v128_store(peaks, peak);
  for (int i = 0; i < 4; i++) ei += lanes[i];
  for (int i = 0; i < 8; i++) if (peaks[i] > mri) mri = peaks[i];
#else
  for (int r = 0; r < n; r++) {
    const uint8_t *sp = &E.src[p][y + r][x];
    for (int c = 0; c < n; c++) { int d = sp[c] - pred[r * n + c]; res[r * n + c] = (float)d; ei += d * d; int a = d < 0 ? -d : d; mri = a > mri ? a : mri; }
  }
#endif
  // Bias all endpoint residuals in nonconstant blocks, even when prediction
  // is exact. Constant, exactly predicted blocks retain zero residuals.
  const int constrained = alpha_constrained(p);
  const int optimized_alpha = constrained && alpha_even_work >= 2;
  const int has_endpoints = constrained && (!optimized_alpha || alpha_has_endpoints(x,y,n));
  const int endpoint_bias = has_endpoints ? (E.acq * alpha_bias16 + 15) / 16 : 0;
  int mixed = 0;
  if (endpoint_bias) {
    const int first = E.src[p][y][x];
    for (int r = 0; r < n && !mixed; r++) for (int c = 0; c < n; c++)
      if (E.src[p][y+r][x+c] != first) { mixed = 1; break; }
  }
  if (endpoint_bias) {
    ei = 0; mri = 0;
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
      const int a = E.src[p][y + r][x + c];
      int d = (int)res[r * n + c];
      if (d || mixed) d += a == 0 ? -endpoint_bias : a == 255 ? endpoint_bias : 0;
      res[r * n + c] = (float)d;
      ei += d * d;
      if (abs(d) > mri) mri = abs(d);
    }
  }
  float bestJ = 1e30f, best_sse = 0; int best_type = TX_DCT;
  uint8_t best_alpha4[16];
  int16_t tmp[32 * 32];
  int types[5], ntypes = 0;
  if (g_ftx >= 0) types[ntypes++] = g_ftx;
  else if (allow_idtx == 2) types[ntypes++] = TX_IDTX;
  else {
    types[ntypes++] = TX_DCT;
    if (p == 0 && lg <= 4 && E.settings->adst >= 2 && !E.lossless) { types[ntypes++] = TX_ADST_DCT; types[ntypes++] = TX_DCT_ADST; types[ntypes++] = TX_ADST_ADST; }
    else if (p == 0 && lg <= 4 && E.settings->adst && !E.lossless && mode_tx[ymode] != TX_DCT) types[ntypes++] = mode_tx[ymode];
    if (allow_idtx == 1 && lg <= E.settings->ilg) types[ntypes++] = TX_IDTX;
  }
  int mask = 0;
  for (int i = 0; i < ntypes; i++) mask |= types[i] == TX_IDTX ? 2 : 1;
  {
    float e = 0, mr = (float)mri;
    if (ei <= (1 << 24)) e = (float)ei;               // every partial float sum of these integers is exact: same value as the sequential float loop
    else for (int i = 0; i < n * n; i++) e += res[i] * res[i];
    float qm = (E.dcq < plane_acq ? E.dcq : plane_acq) * (lg == 5 ? 2.0f : 1.0f) * (1.0f - E.settings->qr);
    float gd = gain_dct[lg - 2], gi = gain_id[lg - 2];
    if ((!(mask & 1) || e * gd * gd < qm * qm * 0.98f) && (!(mask & 2) || mr * gi < qm * 0.98f) &&
        !(constrained && n == 4 && alpha_endpoint_errors(x,y,n,pred,n))) {   // every coefficient quantises to zero
      int sse = constrained ? alpha_distortion(x, y, n, pred, n) : (int)(e + 0.5f);
      memset(lev, 0, n * n * 2);
      WK(txb_cost, 1);
      const int rate = sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 1);
      if (!g_norec && !g_nowr) put_pred(p, x, y, n, pred);
      *eob_out = 0; *txtype = TX_DCT;
      return sse + E.lambda * rate * (1.0f / 256);
    }
  }
  int rqon = E.settings->rq > 0 && !E.lossless;              // rate-distortion optimised quantisation of every transform type tried
  for (int ti = 0; ti < ntypes; ti++) {
    int type = types[ti];
    int eob = quantise(res, lg, type, tmp, E.dcq, plane_acq);
    float gg = type == TX_IDTX ? gain_id[lg - 2] : gain_dct[lg - 2];
    int rq = eob && rqon;
    float coefficient_rate_weight = E.settings->rq;
#ifdef TINY_CPP_FEEDBACK
    if (p > 0 && E.budget_floor) coefficient_rate_weight *= 1.0f + E.chroma_rate_increase;
#endif
    if (rq) eob = rdoq(tmp, lg, p > 0, eob, E.lambda * coefficient_rate_weight * gg * gg * (1.0f / 256),
                       BLOCK_COUNT(rqe, x, y, lg - 2));
    float sse = q_err / (gg * gg);
    uint8_t alpha4[16];
    if (lg == 5 || constrained) {                  // measure actual clipped reconstruction for biased alpha
      uint8_t cur[32 * 32];
      for (int r = 0; r < n; r++) memcpy(cur + r * n, pred + r * n, n);
      if (eob) dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, cur, n);
      if (optimized_alpha && n == 4) memcpy(alpha4,cur,16);
      if (optimized_alpha && has_endpoints) {
        sse = (float)alpha_distortion(x,y,n,cur,n);
      } else {
        int s2 = 0;
        for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - cur[r * n + c]; s2 += d * d; }
        sse = (float)(constrained && !optimized_alpha ? alpha_distortion(x,y,n,cur,n) : s2);
      }
    }
#ifdef TINY_CPP_FEEDBACK
    if (p > 0 && E.budget_floor && E.transform_setup_cost && !E.block_work_limited && n <= 16 && type == TX_DCT && eob == 1) {
      // The chroma block has one uniform residual. Compare its rounded,
      // clipped reconstruction rather than the transform's squared error.
      uint8_t candidate[16 * 16];
      memcpy(candidate, pred, n * n);
      dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, candidate, n);
      sse = float(prediction_sse(p, x, y, n, candidate));
    }
#endif
    float bits;
    if (rq) bits = (q_rate + txb_head(p, lg, type, ymode, skip_ctx)) * (1.0f / 256);   // rdoq's own rate estimate
    else if (eob == 0 || !E.settings->px || (ntypes == 1 && !(E.settings->pxc && p > 0 && lg >= E.settings->pxc) && !(E.settings->pxm && g_norec))) {
      sink_t k = {0, 0};
      code_txb(&k, p, lg, tmp, eob, type, ymode, skip_ctx, 0);
      bits = k.cost * (1.0f / 256);
    } else bits = proxy_bits(p > 0, type == TX_IDTX, tmp, n * n, eob);   // only used to pick the transform type
    float J = sse + E.lambda * bits;
    if (J < bestJ) {
      bestJ = J; best_type = type; *eob_out = eob;
      memcpy(lev, tmp, n * n * 2);
      best_sse = sse;
      if (optimized_alpha && n == 4) memcpy(best_alpha4,alpha4,16);
    }
  }
  if (ntypes > 1 && E.settings->px && *eob_out && !rqon) {            // exact rate for the chosen type
    sink_t k = {0, 0};
    code_txb(&k, p, lg, lev, *eob_out, best_type, ymode, skip_ctx, 0);
    bestJ = best_sse + E.lambda * k.cost * (1.0f / 256);
  }
  if (rqon && !constrained && *eob_out && ((float)ei < bestJ || E.lambda < 0)) {
    // Prediction SSE bounds the cost of an all-zero residual when lambda
    // is nonnegative. Check the full cost before any eligibility scan.
    const float skip_cost = (float)ei +
        E.lambda * sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 1) * (1.0f / 256);
    if (skip_cost < bestJ) {
      int max_nonzero = BLOCK_COUNT(rqz, x, y, lg - 2);
#ifdef TINY_CPP_FEEDBACK
      // At low effort the shortlist leaves fewer alternatives. Keep the
      // exact skip comparison even when the chosen residual has more levels.
#ifdef TINY_THREE_PRICE
      if (cheap_policy())
#else
      if (E.lossy_cutback > 0 && dith(E.lossy_cutback, x, y, lg - 2))
#endif
        max_nonzero = n * n;
#endif
      int nonzero = 0;
      if (max_nonzero < n * n)
        for (int i = 0; i < n * n && nonzero <= max_nonzero; ++i) nonzero += lev[i] != 0;
      if (nonzero <= max_nonzero) {
        bestJ = skip_cost;
        *eob_out = 0;
        best_type = TX_DCT;
        memset(lev, 0, n * n * 2);
      }
    }
  }
  // A minimum-size leaf must always have a valid candidate, regardless of
  // transform shortlist or RDOQ. Larger invalid leaves can be subdivided.
  if (constrained && n == 4) {
    uint8_t cur[16];
    if (optimized_alpha) memcpy(cur,best_alpha4,16);
    else recon_to(p,cur,lg,pred,lev,*eob_out,best_type);
    if (has_endpoints && alpha_endpoint_errors(x,y,n,cur,n)) {
      *eob_out = alpha_idtx4_repair(x,y,pred,lev);
      best_type = TX_IDTX;
      recon_to(p,cur,lg,pred,lev,*eob_out,best_type);
      sink_t k = {0,0};
      code_txb(&k,p,lg,lev,*eob_out,best_type,ymode,skip_ctx,0);
      bestJ = alpha_distortion(x,y,n,cur,n) + E.lambda*k.cost*(1.0f/256);
    }
    if (optimized_alpha) {
      *txtype=best_type;
      if (!g_norec && !g_nowr) put_pred(p,x,y,n,cur);
      return bestJ;
    }
  }
  *txtype = best_type;
  if (g_norec || g_nowr) return bestJ;
  put_pred(p, x, y, n, pred);
  if (*eob_out) dequant_recon(lev, *eob_out, lg, best_type, E.dcq, plane_acq, &E.rec[p][y][x], FW);
  return bestJ;
}


// 64x64 luma block: DCT64, only the 32x32 low-frequency corner is coded. Returns J (real reconstruction SSE + rate); rec in E.rec.

static int round_signed6(int v) { return v >= 0 ? (v + 32) >> 6 : -((-v + 32) >> 6); }

// CfL: chroma prediction from the reconstructed luma of this block (4:4:4).
template<typename Sample>
static void cfl_ac_samples(const Sample (*luma)[FW], int x, int y, int n, int16_t *ac) {
#ifdef __wasm_simd128__
  if (n == 4) {
    v128_t row[4];
    for (int r = 0; r < 4; ++r) {
      const Sample *samples = luma[y + r] + x;
      row[r] = sizeof(Sample) == 1
          ? wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(samples))
          : wasm_v128_load64_zero(samples);
    }
    const v128_t first = wasm_i64x2_shuffle(row[0], row[1], 0, 2);
    const v128_t second = wasm_i64x2_shuffle(row[2], row[3], 0, 2);
    const v128_t pair = wasm_i16x8_add(first, second);
    const v128_t sums = wasm_u32x4_extadd_pairwise_u16x8(pair);
    const int sum = wasm_i32x4_extract_lane(sums, 0) + wasm_i32x4_extract_lane(sums, 1) +
                    wasm_i32x4_extract_lane(sums, 2) + wasm_i32x4_extract_lane(sums, 3);
    // The Q3 average of sixteen samples is (8 * sum + 8) / 16.
    const v128_t mean = wasm_i16x8_splat((sum + 1) >> 1);
    wasm_v128_store(ac, wasm_i16x8_sub(wasm_i16x8_shl(first, 3), mean));
    wasm_v128_store(ac + 8, wasm_i16x8_sub(wasm_i16x8_shl(second, 3), mean));
    return;
  }
#endif
  int sum = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) sum += luma[y + r][x + c] << 3;
  int avg = (sum + (n * n >> 1)) >> (2 * ilog2(n));
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) ac[r * n + c] = (int16_t)((luma[y + r][x + c] << 3) - avg);
}
static void cfl_ac(int x, int y, int n, int16_t *ac) {
  cfl_ac_samples(E.rec[0], x, y, n, ac);
}
// Compare a candidate prediction against the source without changing reconstruction.
static int prediction_sse(int p, int x, int y, int n, const uint8_t *pred) {
  WK(sad_px, n * n);
  if (alpha_constrained(p)) return alpha_distortion(x, y, n, pred, n);
#ifdef __wasm_simd128__
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 0; r < n; r++) {
    const uint8_t *src = &E.src[p][y + r][x];
    const uint8_t *row = pred + r * n;
    for (int c = 0; c < n; c += 8) {
      v128_t a = n == 4 ? wasm_v128_load32_zero(src + c) : wasm_v128_load64_zero(src + c);
      v128_t b = n == 4 ? wasm_v128_load32_zero(row + c) : wasm_v128_load64_zero(row + c);
      v128_t d = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(a), wasm_u16x8_extend_low_u8x16(b));
      sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(d, d));
    }
  }
  return wasm_i32x4_extract_lane(sum, 0) + wasm_i32x4_extract_lane(sum, 1) +
         wasm_i32x4_extract_lane(sum, 2) + wasm_i32x4_extract_lane(sum, 3);
#else
  int sum = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    int d = E.src[p][y + r][x + c] - pred[r * n + c];
    sum += d * d;
  }
  return sum;
#endif
}

template<typename Sample>
static void cfl_predict_samples(const Sample *dc, const int16_t *ac, int n, int alpha, int max_sample, Sample *dst) {
  WK(cfl_px, n * n);
#ifdef __wasm_simd128__
  if (sizeof *dst == 1) {
    // Luma AC is in [-2040, 2040] and alpha is in [-16, 16].
    // Products and the rounding bias fit in signed 16-bit lanes.
    const v128_t va = wasm_i16x8_splat(alpha), bias = wasm_i16x8_splat(32);
    for (int i = 0; i < n * n; i += 16) {
      const v128_t d = wasm_v128_load(dc + i);
      v128_t lo = wasm_i16x8_mul(va, wasm_v128_load(ac + i));
      v128_t hi = wasm_i16x8_mul(va, wasm_v128_load(ac + i + 8));
      // round_signed6 is (v + 32 - (v < 0)) >> 6.
      lo = wasm_i16x8_shr(wasm_i16x8_add(lo, wasm_i16x8_add(bias, wasm_i16x8_shr(lo, 15))), 6);
      hi = wasm_i16x8_shr(wasm_i16x8_add(hi, wasm_i16x8_add(bias, wasm_i16x8_shr(hi, 15))), 6);
      const v128_t p0 = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(d), lo);
      const v128_t p1 = wasm_i16x8_add(wasm_u16x8_extend_high_u8x16(d), hi);
      wasm_v128_store(dst + i, wasm_u8x16_narrow_i16x8(p0, p1));
    }
  } else {
    // Q15 multiplication by alpha * 512 is division by 64.
    // Round the magnitude and restore its sign to match round_signed6.
    const v128_t scaled_alpha = wasm_i16x8_splat(alpha * 512);
    const v128_t magnitude = wasm_i16x8_abs(scaled_alpha);
    const v128_t zero = wasm_i16x8_splat(0), upper = wasm_i16x8_splat(max_sample);
    for (int i = 0; i < n * n; i += 8) {
      const v128_t luma = wasm_v128_load(ac + i);
      const v128_t base = wasm_v128_load(dc + i);
      const v128_t sign = wasm_i16x8_shr(wasm_v128_xor(luma, scaled_alpha), 15);
      const v128_t rounded = wasm_i16x8_q15mulr_sat(wasm_i16x8_abs(luma), magnitude);
      const v128_t offset = wasm_i16x8_sub(wasm_v128_xor(rounded, sign), sign);
      const v128_t prediction = wasm_i16x8_add(base, offset);
      wasm_v128_store(dst + i, wasm_i16x8_min(wasm_i16x8_max(prediction, zero), upper));
    }
  }
#else
  for (int i = 0; i < n * n; i++) dst[i] = clampi(dc[i] + round_signed6(alpha * ac[i]), 0, max_sample);
#endif
}

static void cfl_pred(const uint8_t *dc, const int16_t *ac, int n, int alpha, uint8_t *dst) {
  cfl_predict_samples(dc, ac, n, alpha, 255, dst);
}

#ifdef __wasm_simd128__
static inline int sum_i32x4(v128_t v) {
  return wasm_i32x4_extract_lane(v, 0) + wasm_i32x4_extract_lane(v, 1) +
         wasm_i32x4_extract_lane(v, 2) + wasm_i32x4_extract_lane(v, 3);
}
#endif

// CfL luma AC is centered, with a range of at most 2040. Its squared
// sum is bounded by 32*32*(1020*1020 + 1), so signed 32-bit dots suffice.
static void cfl_moments(int p, int x, int y, int n, const uint8_t *dc, const int16_t *ac,
                        long *cross, long *variance, long *error) {
#ifdef __wasm_simd128__
  v128_t xy = wasm_i32x4_splat(0), xx = xy, ee = xy;
  for (int r = 0; r < n; ++r) {
    const uint8_t *src = &E.src[p][y + r][x];
    for (int c = 0; c < n; c += 8) {
      const int i = r * n + c;
      const v128_t luma = n == 4 ? wasm_v128_load64_zero(ac + i) : wasm_v128_load(ac + i);
      const v128_t base = n == 4 ? wasm_v128_load32_zero(dc + i) : wasm_v128_load64_zero(dc + i);
      const v128_t original = n == 4 ? wasm_v128_load32_zero(src + c) : wasm_v128_load64_zero(src + c);
      const v128_t diff = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(original),
                                         wasm_u16x8_extend_low_u8x16(base));
      xy = wasm_i32x4_add(xy, wasm_i32x4_dot_i16x8(diff, luma));
      if (p == 1) xx = wasm_i32x4_add(xx, wasm_i32x4_dot_i16x8(luma, luma));
      ee = wasm_i32x4_add(ee, wasm_i32x4_dot_i16x8(diff, diff));
    }
  }
  *cross = sum_i32x4(xy);
  if (p == 1) *variance = sum_i32x4(xx);
  *error = sum_i32x4(ee);
#else
  long xy = 0, xx = 0, ee = 0;
  for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
    const int i = r * n + c;
    const int diff = E.src[p][y + r][x + c] - dc[i];
    xy += diff * ac[i];
    if (p == 1) xx += ac[i] * ac[i];
    ee += diff * diff;
  }
  *cross = xy;
  if (p == 1) *variance = xx;
  *error = ee;
#endif
}

// Materialize and score a CfL candidate in one pass. Charge the same
// predictor and score visits so the search controller keeps its budget.
#ifdef TINY_THREE_PRICE
// Chroma detail finer than 2x2: four times the squared deviation of both planes from their 2x2 means.
static int64_t chroma_detail(int x, int y, int n) {
  WK(sad_px, 2 * n * n);
  int64_t detail = 0;
  for (int p = 1; p < 3; ++p)
    for (int r = 0; r < n; r += 2) {
      const uint8_t *a = &E.src[p][y + r][x], *b = &E.src[p][y + r + 1][x];
      int row = 0;   // n <= 32: at most 16 quads of 4 x 4 x 255^2 / 2
      for (int c = 0; c < n; c += 2) {
        const int v0 = a[c], v1 = a[c + 1], v2 = b[c], v3 = b[c + 1], sum = v0 + v1 + v2 + v3;
        row += 4 * (v0 * v0 + v1 * v1 + v2 * v2 + v3 * v3) - sum * sum;
      }
      detail += row;
    }
  return detail;
}
#endif
static int cfl_predict_sse(int p, int x, int y, int n, const uint8_t *dc,
                           const int16_t *ac, int alpha, uint8_t *dst) {
  WK(cfl_px, n * n); WK(sad_px, n * n);
#ifdef __wasm_simd128__
  const v128_t scale = wasm_i16x8_splat(alpha);
  const v128_t bias = wasm_i16x8_splat(32);
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 0; r < n; ++r) {
    const uint8_t *src = &E.src[p][y + r][x];
    for (int c = 0; c < n; c += 8) {
      const int i = r * n + c;
      const v128_t luma = n == 4 ? wasm_v128_load64_zero(ac + i) : wasm_v128_load(ac + i);
      const v128_t base = n == 4 ? wasm_v128_load32_zero(dc + i) : wasm_v128_load64_zero(dc + i);
      const v128_t original = n == 4 ? wasm_v128_load32_zero(src + c) : wasm_v128_load64_zero(src + c);
      const v128_t product = wasm_i16x8_mul(scale, luma);
      const v128_t rounded = wasm_i16x8_shr(
          wasm_i16x8_add(product, wasm_i16x8_add(bias, wasm_i16x8_shr(product, 15))), 6);
      const v128_t pred = wasm_i16x8_add(wasm_u16x8_extend_low_u8x16(base), rounded);
      const v128_t clipped = wasm_u8x16_narrow_i16x8(pred, pred);
      if (n == 4) wasm_v128_store32_lane(dst + i, clipped, 0);
      else wasm_v128_store64_lane(dst + i, clipped, 0);
      const v128_t delta = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(original),
                                          wasm_u16x8_extend_low_u8x16(clipped));
      sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(delta, delta));
    }
  }
  return sum_i32x4(sum);
#else
  int sum = 0;
  for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
    const int i = r * n + c;
    const int pred = clampi(dc[i] + round_signed6(alpha * ac[i]), 0, 255);
    dst[i] = (uint8_t)pred;
    const int delta = E.src[p][y + r][x + c] - pred;
    sum += delta * delta;
  }
  return sum;
#endif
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
#ifdef __wasm_simd128__
static inline v128_t sad_pairs(v128_t a, v128_t b) {
  v128_t diff = wasm_i8x16_sub(wasm_u8x16_max(a, b), wasm_u8x16_min(a, b));
  return wasm_u32x4_extadd_pairwise_u16x8(wasm_u16x8_extadd_pairwise_u8x16(diff));
}
#endif

static int sad_pred(int x, int y, int n, const uint8_t *pred) {
  WK(sad_px, n * n);
#ifdef __wasm_simd128__
  const uint8_t *src = (const uint8_t *)&E.src[0] + y * FW + x;
  v128_t sums = wasm_i32x4_splat(0);
  if (n == 4) {
    v128_t rows = wasm_v128_load32_zero(src);
    rows = wasm_v128_load32_lane(src + FW, rows, 1);
    rows = wasm_v128_load32_lane(src + 2 * FW, rows, 2);
    rows = wasm_v128_load32_lane(src + 3 * FW, rows, 3);
    sums = sad_pairs(rows, wasm_v128_load(pred));
  } else if (n == 8) {
    for (int r = 0; r < 8; r += 2) {
      v128_t rows = wasm_v128_load64_zero(src + r * FW);
      rows = wasm_v128_load64_lane(src + (r + 1) * FW, rows, 1);
      sums = wasm_i32x4_add(sums, sad_pairs(rows, wasm_v128_load(pred + r * 8)));
    }
  } else {
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c += 16) {
      v128_t a = wasm_v128_load(&E.src[0][y + r][x + c]);
      v128_t b = wasm_v128_load(pred + r * n + c);
      sums = wasm_i32x4_add(sums, sad_pairs(a, b));
    }
  }
  return wasm_i32x4_extract_lane(sums, 0) + wasm_i32x4_extract_lane(sums, 1) +
         wasm_i32x4_extract_lane(sums, 2) + wasm_i32x4_extract_lane(sums, 3);
#else
  int s = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) s += abs(E.src[0][y + r][x + c] - pred[r * n + c]);
  return s;
#endif
}

// SAD of the four 4x4 predictions of an 8x8 block from edge samples gathered once (open loop).
static int sad4x4s(const edges_t *e4, int x, int y, int m, int a) {
  int s = 0;
  for (int i = 0; i < 4; i++) {
    uint8_t p4[16]; int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
    predict_e(&e4[i], 4, m, a, p4);
    s += sad_pred(sx, sy, 4, p4);
  }
  return s;
}
static const uint8_t txb_skip_ctx4[5][5] = {{1, 2, 2, 2, 3}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {2, 4, 4, 4, 5}, {3, 5, 5, 5, 6}};

// filter_intra_mode_info (after palette_mode_info): blocks up to 32x32 with DC_PRED and no luma palette, when enabled
static void fi_syntax(sink_t *k, int n, const blk_t *t) {
  if (!g_fion || t->ymode != DC_PRED || t->pn[0] || n > 32) return;
  S(k, E.fi_cdf[n == 4 ? 0 : n == 8 ? 1 : n == 16 ? 2 : 3], t->fi ? 1 : 0, 2);
  if (t->fi) S(k, E.fim_cdf, t->fi - 1, 5);
}
static void cfl_alpha_symbols(sink_t *k, int js, int idx) {
  const int su = (js + 1) / 3, sv = (js + 1) % 3;
  S(k, E.mc.cfl_sign, js, 8);
  if (su) S(k, E.mc.cfl_alpha[js - 2], idx >> 4, 16);
  if (sv) S(k, E.mc.cfl_alpha[sv * 3 + su - 3], idx & 15, 16);
}
// Mode-info bits for a leaf (decision pass, uses the CDF state at superblock start and neighbour modes).
static TINY_WASM_SIZE int mode_bits_cached(int x, int y, int n, const blk_t *t, int luma_map_cost) {
  sink_t k = {0, 0};
  int x4 = x >> 2, y4 = y >> 2, ymode = t->ymode;
  int am = y > 0 ? E.mi_ymode[y4 - 1][x4] : DC_PRED, lm = x > 0 ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
  int sc = (y > 0 ? E.mi_skip[y4 - 1][x4] : 0) + (x > 0 ? E.mi_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], t->skip, 2);
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], ymode, 13);
  if (n >= 8 && is_directional(ymode)) S(&k, E.mc.angle_delta[ymode - 1], t->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;
  if (!E.mono) S(&k, E.mc.uv[cfl_ok][ymode], t->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && t->uvmode == UV_CFL) cfl_alpha_symbols(&k, t->cfl_js, t->cfl_idx);
  if (!E.mono && n >= 8 && is_directional(t->uvmode)) S(&k, E.mc.angle_delta[t->uvmode - 1], t->uad + 3, 7);
  pal_info(&k, mi_lvl, x, y, n, t);
  fi_syntax(&k, n, t);
  if (luma_map_cost < 0) pal_map(&k, 0, x, y, n, t->pn[0]);
  else k.cost += luma_map_cost;
  pal_map(&k, 1, x, y, n, t->pn[1]);
  tx_depth_sym(&k, E.mi_tx, x, y, n, t->txsp);
  return k.cost;
}

static int mode_bits(int x, int y, int n, const blk_t *t) {
  return mode_bits_cached(x, y, n, t, -1);
}

static void set_mi(int x, int y, int n, int skip, int ymode, int txw) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) { E.mi_skip[(y >> 2) + r][(x >> 2) + c] = skip; E.mi_ymode[(y >> 2) + r][(x >> 2) + c] = ymode; E.mi_tx[(y >> 2) + r][(x >> 2) + c] = txw; }
}


static void dc64(int x, int y) {
  for (int p = 1; p < 3; p++) for (int sy = 0; sy < 2; sy++) for (int sx = 0; sx < 2; sx++) {
    uint8_t pp[32 * 32]; predict(p, x + sx * 32, y + sy * 32, 32, DC_PRED, 0, pp);
    put_pred(p, x + sx * 32, y + sy * 32, 32, pp);
  }
}

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix);

static bool candidate_affordable(double work) {
#ifdef TINY_THREE_PRICE
  if (tp_blocks.active) return !E.block_work_limited;   // the block's option, priced by mu, decides
#endif
  return !E.budget_floor || measured_work(tuning::tile_work_mix) + work <=
      (E.reserve_candidates ? E.candidate_work_deadline : E.block_work_deadline);
}
#endif

// Encodes the leaf block at (x,y) with size n = 4 << lvl. Returns J.
static float eval_leaf(int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2;
  WK(leaf, 1); WK(leaf_px, n * n);
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  uint8_t pred[64 * 64];
  float bestJ = 1e30f;
  int16_t *qy = qcoef(0, x, y);
  // ---- luma: shortlist modes by SAD, evaluate the best few with the full RD loop
  struct { int sad, mode, ad; } cand[13]; int nc = 0;
  int dir_ok[13]; for (int m = 0; m < 13; m++) dir_ok[m] = 1;
  const int dr = BLOCK_COUNT(dr, x, y, lvl);
  if (dr && n >= 8) {                               // keep only the directional modes closest to the dominant edge
    float gxx = 0, gyy = 0, gxy = 0;
    for (int r = 0; r < n - 1; r++) for (int c = 0; c < n - 1; c++) {
      float dx = (float)(E.src[0][y + r][x + c + 1] - E.src[0][y + r][x + c]), dy = (float)(E.src[0][y + r + 1][x + c] - E.src[0][y + r][x + c]);
      gxx += dx * dx; gyy += dy * dy; gxy += dx * dy;
    }
    float d = gxx - gyy, s = fsqrt(d * d + 4 * gxy * gxy), vx = d + s, vy = 2 * gxy;
    if (vx == 0 && vy == 0) vx = 1;
    float ex = -vy, ey = vx;                           // edge direction (perpendicular to the gradient)
    static const float dv[13][2] = {{0,0},{0,1},{1,0},{-1,1},{1,1},{.42f,1},{1,.42f},{1,-.42f},{-.42f,1},{0,0},{0,0},{0,0},{0,0}};
    // Lengths of the fixed direction vectors, rounded exactly as fsqrt.
    static const float lengths[] = {
      1.0f, 1.0f, 0x1.6a09e6p+0f, 0x1.6a09e6p+0f,
      0x1.15a9a4p+0f, 0x1.15a9a4p+0f, 0x1.15a9a4p+0f, 0x1.15a9a4p+0f,
    };
    float sc[13];
    for (int m = 1; m < 9; m++) {
      const float score = (ex * dv[m][0] + ey * dv[m][1]) / lengths[m - 1];
      sc[m] = score < 0 ? -score : score;
    }
    for (int m = 1; m < 9; m++) { int better = 0; for (int q = 1; q < 9; q++) if (sc[q] > sc[m]) better++; dir_ok[m] = better < dr; }
  }
  edges_t edy; get_edges(0, x, y, n, &edy);
  static uint8_t cpred[13][64 * 64], apred[64 * 64], bpred[64 * 64];   // scan predictions, reused by the RD picks
  for (int m = 0; m < 13; m++) {
    if (!dir_ok[m]) continue;
    predict_e(&edy, n, m, 0, cpred[m]);
    cand[nc].sad = sad_pred(x, y, n, cpred[m]); cand[nc].mode = m; cand[nc].ad = 0; nc++;
  }
  int K = E.settings->k;
#ifdef TINY_CPP_FEEDBACK
  const bool cheap_partition = E.child_transform_search == ChildTransformSearch::CheapPartition;
  if (cheap_partition) K = 1;
#endif
  if (E.settings->linear_work != 0 || E.settings->k_fraction != 0) {
    const tuning::BlockKey block = {(uint32_t)x, (uint32_t)y, (uint32_t)lvl};
    const double trials = K + (double)E.settings->k_fraction +
                          E.settings->linear_work / tuning::luma_trial_cost;
    K = tuning::round_trials(trials, block);
  }
  blk_t bestb = *b; float bestY = 1e30f; uint8_t rec_y[64 * 64]; int16_t q_y[32 * 32]; int eob_y = 0, ytx = 0;
#ifdef TINY_CPP_FEEDBACK
  const bool allow_extra = n < 64 && !E.block_work_limited && E.luma_quota.available();
  for (int pick = 0; (pick < K + 3 || allow_extra) && pick < nc; pick++) {
    bool extra = false;
    // The cap applies past the block's own trials (K SAD-ranked and the first forced mode): a larger K
    // extends the search, it never displaces a trial the block would otherwise run.
    if (pick >= K + 1 && E.reserve_candidates && E.budget_floor) {
      const double area = n * n;
      const double work = tuning::operation_work(12 * area + E.transform_setup_cost,
                                                 area, tuning::tile_work_mix);
      if (!candidate_affordable(work)) break;
    }
#else
  for (int pick = 0; pick < K + 3 && pick < nc; pick++) {
#endif
    int bi = pick;
    if (pick < K) { for (int i = pick + 1; i < nc; i++) if (cand[i].sad < cand[bi].sad) bi = i; }
    else {                                                     // extra candidates: forced modes the SAD ranking left out
      bi = -1;
#ifdef TINY_CPP_FEEDBACK
      if (cheap_partition) break;
      if (pick < K + 3)
#endif
      for (int i = pick; i < nc; i++) if (n >= E.settings->xn && ((PH(ph_xm) ? E.settings->pxs : E.settings->xm) >> cand[i].mode & 1)) { bi = i; break; }
#ifdef TINY_CPP_FEEDBACK
      // Keep the normal shortlist and forced trials. Spend on one mode
      // that would otherwise go untested, using the best ranked SAD as reference.
      if (bi < 0 && allow_extra && K > 0) {
        int next = pick;
        for (int i = pick + 1; i < nc; ++i) if (cand[i].sad < cand[next].sad) next = i;
        extra = E.luma_quota.offer(n * n, cand[0].sad, cand[next].sad, E.dcq);
        if (extra) bi = next;
      }
#endif
      if (bi < 0) break;
    }
    if (bi != pick) { typeof(cand[0]) t = cand[bi]; cand[bi] = cand[pick]; cand[pick] = t; }
    int m = cand[pick].mode, ad = 0;
    if (n >= 8 && is_directional(m)
#ifdef TINY_CPP_FEEDBACK
        && !cheap_policy()
#endif
    ) {
      int bs = cand[pick].sad;
      for (int a = -3; a <= 3; a++) if (a) { predict_e(&edy, n, m, a, apred); int s = sad_pred(x, y, n, apred); if (s < bs) { bs = s; ad = a; memcpy(pred, apred, (size_t)n * n); } }
    }
    if (!ad) memcpy(pred, cpred[m], (size_t)n * n);
    float J;
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    if (n == 64) {                                  // 64x64 blocks are prediction only
      J = (float)prediction_sse(0, x, y, n, pred);
    } else {
      g_norec = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, m, E.settings->ts ? 0 : 1, 0); g_norec = 0;
    }
    blk_t tm = {0}; tm.ymode = (uint8_t)m; tm.ad = (int8_t)ad; tm.uvmode = DC_PRED; tm.skip = n == 64;
    int mb = mode_bits(x, y, n, &tm);
    J += E.lambda * mb * (1.0f / 256);
    if (J < bestY) {
      bestY = J; bestb.ymode = m; bestb.ad = ad; eob_y = eob; ytx = tx; memcpy(bpred, pred, (size_t)n * n);
      if (n < 64) memcpy(q_y, lev, n * n * 2);
    }
#ifdef TINY_CPP_FEEDBACK
    if (extra) break;
#endif
  }
  if (E.settings->ts && n < 64 && ilog2(n) <= E.settings->ilg && bestY < 1e29f) {      // second stage: identity transform for the winning mode
    memcpy(pred, bpred, (size_t)n * n);
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    g_norec = 1; float J = code_plane(0, x, y, n, pred, lev, &eob, &tx, bestb.ymode, 2, 0); g_norec = 0;
    blk_t tm = {0}; tm.ymode = bestb.ymode; tm.ad = bestb.ad; tm.uvmode = DC_PRED;
    J += E.lambda * mode_bits(x, y, n, &tm) * (1.0f / 256);
    if (J < bestY) {
      bestY = J; eob_y = eob; ytx = tx;
      memcpy(q_y, lev, n * n * 2);
    }
  }
  // ---- 8x8 luma as four 4x4 transform blocks (tx_depth 1): each predicted from the reconstruction of the previous ones
  int best_txsp = 0, eob4_b[4] = {0}, tt4_b[4] = {0};
#ifdef TINY_CPP_FEEDBACK
  // A long unsplit coefficient scan can justify trying the same luma mode
  // with smaller transforms even when feedback cut the ordinary split search.
  const bool split_probe = !E.block_work_limited && g_txsel && n == 8 && E.split_probe_share > 0 &&
      E.speed_choices && E.child_transform_search == ChildTransformSearch::Normal &&
      !transform_split_enabled(E.settings->txs, g_photo) &&
      eob_y >= 12 && dith(E.split_probe_share, x, y, lvl) &&
      // Four small transforms and their coefficient decisions must fit.
      candidate_affordable(1500);
#endif
  if (g_txsel && n == 8 && bestY < 1e29f
#ifdef TINY_CPP_FEEDBACK
      && !cheap_partition
#endif
      && (!E.speed_choices || transform_split_enabled(E.settings->txs, g_photo)
#ifdef TINY_CPP_FEEDBACK
          || split_probe || E.child_transform_search != ChildTransformSearch::Normal
#endif
      )
  ) {
    g_eox = x; g_eoy = y;
    int ext_a = y > 0 && !E.mi_skip[(y >> 2) - 1][x >> 2], ext_l = x > 0 && !E.mi_skip[y >> 2][(x >> 2) - 1];   // neighbour coefficient context (approximation)
    // candidates: the winning 8x8 mode, then the best g_txk - 1 others of an open-loop ranking (the 4x4 predictions use the
    // source as the not yet reconstructed neighbours), directional ones with their best angle delta
    int sm[16], sa[16], ns = 1;
    sm[0] = bestb.ymode; sa[0] = bestb.ad;
    const int txk =
#ifdef TINY_CPP_FEEDBACK
        (split_probe || E.child_transform_search == ChildTransformSearch::BestMode) ? 1 :
#endif
        BLOCK_COUNT(txk, x, y, lvl);
    if (txk > 1
#ifdef TINY_CPP_FEEDBACK
        && (!E.reserve_candidates || candidate_affordable(2200))
#endif
    ) {
      for (int r = 0; r < 8; r++) memcpy(&E.rec[0][y + r][x], &E.src[0][y + r][x], 8);
      edges_t e4[4];
      for (int i = 0; i < 4; i++) get_edges(0, x + (i & 1) * 4, y + (i >> 1) * 4, 4, &e4[i]);
      int os[13], om[13];
      for (int m = 0; m < 13; m++) { os[m] = sad4x4s(e4, x, y, m, 0); om[m] = m; }
      for (int k2 = 0; k2 < 13 && ns < txk; k2++) {
        int bi = k2; for (int i = k2 + 1; i < 13; i++) if (os[i] < os[bi]) bi = i;
        int t = os[bi]; os[bi] = os[k2]; os[k2] = t; t = om[bi]; om[bi] = om[k2]; om[k2] = t;
        int m = om[k2], ad = 0;
        if (E.settings->txa && is_directional(m)) { int bs = os[k2]; for (int a = -3; a <= 3; a++) if (a) { int s = sad4x4s(e4, x, y, m, a); if (s < bs) { bs = s; ad = a; } } }
        if (m == sm[0] && ad == sa[0]) continue;
        sm[ns] = m; sa[ns++] = ad;
      }
    }
    for (int ci = 0; ci < ns; ci++) {
#ifdef TINY_CPP_FEEDBACK
      if (ci && E.reserve_candidates && !candidate_affordable(2200)) break;
#endif
      int m = sm[ci], ad = sa[ci];
      blk_t tm = {0}; tm.ymode = (uint8_t)m; tm.ad = (int8_t)ad; tm.uvmode = DC_PRED; tm.txsp = 1;
      const float mode_cost = E.lambda * mode_bits(x, y, n, &tm) * (1.0f / 256);
      float J = 0; int16_t lv4[64]; int e4[4], t4[4], cul[4];
      int i = 0;
      for (; i < 4; i++) {
        // The remaining transforms cannot reduce a candidate's cost.
        if (E.lambda >= 0 && J + mode_cost >= bestY) break;
        int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
        uint8_t p4[16]; predict(0, sx, sy, 4, m, ad, p4);
        int top = i & 2 ? cul[i - 2] : ext_a, left = i & 1 ? cul[i - 1] : ext_l;
        J += code_plane(0, sx, sy, 4, p4, lv4 + 16 * i, &e4[i], &t4[i], m, 1, txb_skip_ctx4[top][left]);   // writes E.rec (needed by the next 4x4)
        int s = 0; for (int j = 0; j < 16; j++) s += abs(lv4[16 * i + j]);
        cul[i] = s > 4 ? 4 : s;
      }
      if (i != 4) continue;
      J += mode_cost;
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
  int best_pn0 = 0; pal_sample_t best_pc[24] = {0};
  if (n >= 8 && bestY > E.lambda * E.settings->pmin && pal_prep(0, x, y, n) && pnu <= E.settings->pnmax) {
    static const uint8_t ksA[] = {0, 2, 3, 4, 6, 8}, ksB[] = {0, 3, 5, 8},
                     ksC[] = {0, 4, 8}, ksD[] = {0, 5};
    int palette_cap = E.settings->pa, kvm = E.settings->kv;
#ifdef TINY_CPP_FEEDBACK
    if (cheap_policy() && dith(E.palette_search_share, x, y, lvl)) {
      kvm = E.budget_floor->kv;
      if (pnu > 16 && top_four_palette_count(pcnt, pnu) * 5 >= 2 * n * n)
        palette_cap = E.budget_floor->pa;
    }
#endif
    if (!kvm) {
      int level = dith(E.settings->pld, x, y, lvl);
      if (g_lowcol && level < 1) level = 1;
      kvm = level >= 2 ? 3 : level == 1 ? 2 : 0;
    }
    const uint8_t *ks = kvm == 1 ? ksA : kvm == 2 ? ksC : kvm == 3 ? ksD : ksB;
    int seen = 0;
    int nks = kvm == 1 ? 6 : kvm == 2 ? 3 : kvm == 3 ? 2 : 4, only = -1;
    int sw_m = 0; float sw_est = 0; pal_sample_t sw_cols[8]; static uint8_t sw_map[32 * 32];   // the screen winner, reused below
    if (n < 64 && dith(E.settings->pscr, x, y, lvl)) {   // screen (on a g_pscr fraction of blocks): prediction SSE + estimated map / colour bits, only the winner is coded
      float bs = 1e30f; int sn = 0;
      for (int ki = 0; ki < nks; ki++) {
        if (ks[ki] && pnu_cur > palette_cap) break;
        pal_sample_t cols[24] = {0}; int m = pal_build(0, ks[ki], cols);
        if (!m || (sn >> m & 1)) continue;
        sn |= 1 << m;
        pal_map_fill(0, x, y, n, cols, m);
        blk_t t = {0}; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8 * sizeof(pal_sample_t)); pal_pred(0, x, y, n, &t, pred);
        float sc = (float)prediction_sse(0, x, y, n, pred) + E.lambda * (3 * pal_est + 8 * m);
        if (sc < bs) {
          bs = sc;
          only = ki;
          sw_m = m;
          sw_est = pal_est;
          memcpy(sw_cols, cols, 8 * sizeof(pal_sample_t));
          copy_palette_map(sw_map, n, &E.pm[0][y][x], FW, n);
        }
      }
    }
    for (int ki = 0; ki < nks; ki++) {
      if (ks[ki] && pnu_cur > palette_cap) break;
      if (only >= 0 && ki != only) continue;
      pal_sample_t cols[24] = {0}; int m;
      if (only >= 0) {
        m = sw_m;
        memcpy(cols, sw_cols, 8 * sizeof(pal_sample_t));
        pal_est = sw_est;
        copy_palette_map(&E.pm[0][y][x], FW, sw_map, n, n);
      }
      else {
        m = pal_build(0, ks[ki], cols);
        if (!m || (seen >> m & 1)) continue;
        seen |= 1 << m;
        pal_map_fill(0, x, y, n, cols, m);
      }
      if (E.settings->pg && E.lambda * pal_est > bestY) continue;
      blk_t t = {0}; t.ymode = DC_PRED; t.uvmode = DC_PRED; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8 * sizeof(pal_sample_t));
      t.skip = n == 64;
      const float mode_cost = E.lambda * mode_bits(x, y, n, &t) * (1.0f / 256);
      // With nonnegative rates, signaling alone is a lower bound on the
      // total cost. A candidate that cannot win needs no transform trial.
      if (E.lambda >= 0 && mode_cost >= bestY) continue;
      pal_pred(0, x, y, n, &t, pred);
      float J; int16_t lev[32 * 32]; int eob = 0, tx = 0;
      if (n == 64) { J = (float)prediction_sse(0, x, y, n, pred); }
      else { g_nowr = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, DC_PRED, 1, 0); g_nowr = 0; }
      J += mode_cost;
      if (J < bestY) {
        bestY = J; bestb.ymode = DC_PRED; bestb.ad = 0; eob_y = eob; ytx = tx; best_pn0 = m; memcpy(best_pc, cols, 8 * sizeof(pal_sample_t)); best_txsp = 0;
        memcpy(bpred, pred, n * n);
        copy_palette_map(best_pm[0], n, &E.pm[0][y][x], FW, n);
        if (n < 64) memcpy(q_y, lev, n * n * 2);
      }
    }
    if (best_pn0) copy_palette_map(&E.pm[0][y][x], FW, best_pm[0], n, n);
  }
  // An unsplit candidate does not feed another prediction until it wins.
  if (n == 64) put_pred(0, x, y, n, bpred);
  else {
    if (!best_txsp) recon_to(0, rec_y, lg, bpred, q_y, eob_y, ytx);
    put_pred(0, x, y, n, rec_y);
  }
  if (n < 64) memcpy(qy, q_y, n * n * 2);
  b->pn[0] = (uint8_t)best_pn0; b->pn[1] = 0; memcpy(b->pc, best_pc, 8 * sizeof(pal_sample_t));
  b->ymode = bestb.ymode; b->ad = bestb.ad; b->eob[0] = (int16_t)eob_y; b->txtype = (uint8_t)ytx;
  b->txsp = (uint8_t)best_txsp; for (int i = 0; i < 4; i++) { b->eob4[i] = (int16_t)eob4_b[i]; b->tt4[i] = (uint8_t)tt4_b[i]; }
  // ---- chroma: DC or CfL
  float Jc = 0; int uvmode = DC_PRED, cfl_js = 0, cfl_idx = 0;
  float c_dir = 1e30f; int dir_m = 0, dir_a = 0;
  if (E.mono) {   // alpha: no chroma planes (held at 128 in E.src and E.rec): nothing to search, nothing coded
    b->eob[1] = b->eob[2] = 0;
  } else {
    int16_t lev_dc[2][32 * 32]; int eob_dc[2]; int tx_dc[2];
    uint8_t rec_dc[2][64 * 64];
    float J_dc = 0; edges_t edc[2];
    int dc_defer = E.settings->ucs > 0 && n <= 32 && !E.grey; long ucs_dc = 0, ucs_cfl = -1;   // ultra: DC chroma coded only when CfL's prediction does not win clearly
    uint8_t pred_dc[2][32 * 32];
    if (n == 64) {
      for (int p = 1; p < 3; p++) {
        for (int sub = 0; sub < 4; sub++) {
          int sx = (sub & 1) * 32, sy = (sub >> 1) * 32;
          uint8_t pp[32 * 32]; predict(p, x + sx, y + sy, 32, DC_PRED, 0, pp);
          put_pred(p, x + sx, y + sy, 32, pp); J_dc += (float)sse_block(p, x + sx, y + sy, 32);
        }
        for (int r = 0; r < n; r++) memcpy(&rec_dc[p - 1][r * n], &E.rec[p][y + r][x], n);
      }
    } else {
      for (int p = 1; p < 3; p++) {
        get_edges(p, x, y, n, &edc[p - 1]);
        uint8_t *dc = pred_dc[p - 1];
        predict_e(&edc[p - 1], n, DC_PRED, 0, dc);
        if (dc_defer) { eob_dc[p - 1] = 1; continue; }
        g_nowr = 1; J_dc += code_plane(p, x, y, n, dc, lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7); g_nowr = 0;
      }
    }
    float J_cfl = 1e30f;
    int16_t lev_cfl[2][32 * 32]; int eob_cfl[2]; int tx_cfl[2]; int alpha_sel[2] = {0, 0};
    uint8_t predictors[3][32 * 32];
    uint8_t *ppx[2], *scratch = predictors[2];
    int skip_cfl = E.settings->cs && eob_dc[0] == 0 && eob_dc[1] == 0;
    // At coarse quantization DC can round both chroma residuals to zero
    // even when reconstructed luma predicts their gradients well.
    if (skip_cfl && E.speed_choices && E.cfl_dc_trial_share > 0)
      skip_cfl = !dith(E.cfl_dc_trial_share, x, y, lvl);
    if (n <= 32 && !E.grey && !skip_cfl) {
      int16_t ac[32 * 32]; cfl_ac(x, y, n, ac);
      J_cfl = 0;
      long s_dc = 0, s_cfl = 0, sxx = 0;
      int radius = dith(E.settings->cfr, x, y, lvl);
#ifdef TINY_CPP_FEEDBACK
      if (radius && E.budget_floor) {
        // Each extra slope visits both chroma planes twice, to predict and
        // score each sample. Always test the fitted slope itself.
        const double extra_work = tuning::operation_work(
            8.0 * n * n * radius, 0, tuning::tile_work_mix);
        if (!candidate_affordable(extra_work))
          radius = 0;
      }
#endif
      for (int p = 1; p < 3; p++) {
        const uint8_t *dc = pred_dc[p - 1];
        int bestA = 0, bestS = 1 << 30;
        long sxy, s0;
        cfl_moments(p, x, y, n, dc, ac, &sxy, &sxx, &s0);
        int est = 0;
        if (sxx) {
          const long rounding = sxy >= 0 ? sxx / 2 : -sxx / 2;
#ifdef TINY_CPP_FEEDBACK
          if (E.budget_floor)
            est = (int)(((int64_t)sxy * 64 + rounding) / sxx);
          else
#endif
            est = (int)((sxy * 64 + rounding) / sxx);
        }
        est = clampi(est, -16, 16);
        const int first = clampi(est - radius, -16, 16);
        const int last = clampi(est + radius, -16, 16);
        uint8_t *best = predictors[p - 1];
        for (int a = first; a <= last; ++a) {
          const int s = cfl_predict_sse(p, x, y, n, dc, ac, a, scratch);
          if (s < bestS) {
            bestS = s;
            bestA = a;
            uint8_t *previous = best;
            best = scratch;
            scratch = previous;
          }
        }
        alpha_sel[p - 1] = bestA;
        s_dc += s0;
        s_cfl += bestS;
        ppx[p - 1] = best;
      }
      ucs_dc = s_dc; ucs_cfl = s_cfl;
      // The products can exceed 32 bits on WASM. Use the wider
      // comparison in the adaptive policy while preserving endpoint bytes.
      const bool poor_cfl =
#ifdef TINY_CPP_FEEDBACK
          E.budget_floor ? (int64_t)s_cfl * 100 > (int64_t)s_dc * E.settings->cg :
#endif
          s_cfl * 100 > s_dc * E.settings->cg;
      if (poor_cfl || (!alpha_sel[0] && !alpha_sel[1])) {
        J_cfl = 1e30f;  // Joint sign (0,0) is invalid and needs no transform evaluation.
      } else {
        for (int p = 1; p < 3; p++) {
          g_nowr = 1;
          J_cfl += code_plane(p, x, y, n, ppx[p - 1], lev_cfl[p - 1], &eob_cfl[p - 1], &tx_cfl[p - 1], DC_PRED, 0, 7);
          g_nowr = 0;
        }
        int su = alpha_sel[0] == 0 ? 0 : alpha_sel[0] < 0 ? 1 : 2, sv = alpha_sel[1] == 0 ? 0 : alpha_sel[1] < 0 ? 1 : 2;
        cfl_js = su * 3 + sv - 1;
        cfl_idx = ((abs(alpha_sel[0]) ? abs(alpha_sel[0]) - 1 : 0) << 4) | (abs(alpha_sel[1]) ? abs(alpha_sel[1]) - 1 : 0);
      }
    }
    if (dc_defer) {
      bool skip_dc = J_cfl < 1e29f && (int64_t)ucs_cfl * 100 <= ucs_dc * E.settings->ucs;
#ifdef TINY_THREE_PRICE
      // Squared error does not say what a residual costs. Blurred chroma (JPEG sources) leaves DC a smooth
      // residual that a few coefficients repair, while CfL's is luma texture it copied in. DC is skipped
      // only when the chroma's own detail explains a quarter of CfL's error.
      if (skip_dc) skip_dc = chroma_detail(x, y, n) >= ucs_cfl;
#endif
      if (skip_dc) J_dc = 1e30f;
      else for (int p = 1; p < 3; p++) {
        g_nowr = 1; J_dc += code_plane(p, x, y, n, pred_dc[p - 1], lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7); g_nowr = 0;
      }
    }
    blk_t tb = {0}; tb.ymode = b->ymode; tb.ad = b->ad; tb.pn[0] = b->pn[0]; memcpy(tb.pc, b->pc, 8 * sizeof(pal_sample_t));
    tb.uvmode = DC_PRED;
    // Chroma candidates leave the selected luma palette map and CDFs unchanged.
    sink_t luma_map = {0, 0};
    pal_map(&luma_map, 0, x, y, n, b->pn[0]);
    float mb_dc = E.lambda * mode_bits_cached(x, y, n, &tb, luma_map.cost) / 256.0f, c_dc = J_dc + mb_dc;
    float c_cfl = 1e30f;
    if (n <= 32 && J_cfl < 1e29f) { tb.uvmode = UV_CFL; tb.cfl_js = (uint8_t)cfl_js; tb.cfl_idx = (uint8_t)cfl_idx; c_cfl = J_cfl + E.lambda * mode_bits_cached(x, y, n, &tb, luma_map.cost) / 256.0f; }
    // ---- directional chroma (V / H with angle delta, or the luma mode): lines whose chroma CfL cannot follow (blurred JPEG chroma).
    // Prediction SSE picks one candidate (for blocks whose DC chroma left a residual).
    int16_t lev_dir[2][32 * 32]; int eob_dir[2] = {0, 0}; uint8_t pred_dir[2][32 * 32]; int tx_dir[2];
    bool chroma_from_luma = false;
#ifdef TINY_CPP_FEEDBACK
    // Existing luma direction and angle supply one cheap chroma candidate
    // when budget pressure has cut the usual directional search.
    chroma_from_luma = E.budget_floor && !E.settings->uvd && n <= 16 && is_directional(b->ymode);
#endif
    if ((E.settings->uvd || chroma_from_luma) && n >= 8 && n <= 32 && (eob_dc[0] || eob_dc[1])) {
      long bs = 0;
      for (int p = 1; p < 3; p++) bs += prediction_sse(p, x, y, n, pred_dc[p - 1]);
      long bs_dc = bs;
      // worth an RD evaluation only when a candidate cuts the DC prediction error to uvr of it, and the DC error is at least
      // g_uve per pixel (thresholds from logged candidates: see RESULTS.md)
      bs = bs_dc < (long)(E.settings->uve * 2 * n * n) ? 0 : (long)(bs_dc * E.settings->uvr);
#ifdef TINY_DEV
      if (E.settings->uvlog) bs = bs_dc * 15 / 16;
#endif
      int bm = -1, ba = 0;
#ifdef TINY_CPP_FEEDBACK
      // Keep both chroma directions and the winning luma mode. A coarser
      // angle scan leaves more of the shared budget for other searches.
      const bool coarse_angles =
          (!E.block_work_limited && E.chroma_angle_share > 0 && dith(E.chroma_angle_share, x, y, lvl)) ||
          (E.reserve_candidates && !candidate_affordable(tuning::operation_work(32.0 * n * n, 0, tuning::tile_work_mix)));
      const int angle_step = coarse_angles ? 3 : 1;
#endif
      for (int ci = chroma_from_luma ? 2 : 0; ci < 3; ci++) {
        int m = ci == 0 ? V_PRED : ci == 1 ? H_PRED : b->ymode;
        if (ci == 2 && !chroma_from_luma && (!is_directional(m) || m == V_PRED || m == H_PRED)) break;
        for (int a = ci < 2 ? -3 : b->ad; a <= (ci < 2 ? 3 : b->ad);
#ifdef TINY_CPP_FEEDBACK
             a += angle_step
#else
             a++
#endif
        ) {
          long s2 = 0;
          for (int p = 1; p < 3 && s2 < bs; p++) {
            predict_e(&edc[p - 1], n, m, a, pred);
            s2 += prediction_sse(p, x, y, n, pred);
          }
          if (s2 < bs) { bs = s2; bm = m; ba = a; }
        }
      }
      if (bm >= 0) {
        float J = 0;
        g_ftx = uv_txtype(bm, lg);
        for (int p = 1; p < 3; p++) {
          uint8_t *pp = pred_dir[p - 1];
          predict_e(&edc[p - 1], n, bm, ba, pp);
          g_nowr = 1; J += code_plane(p, x, y, n, pp, lev_dir[p - 1], &eob_dir[p - 1], &tx_dir[p - 1], DC_PRED, 0, 7); g_nowr = 0;
        }
        g_ftx = -1;
        blk_t t = tb; t.uvmode = (uint8_t)bm; t.uad = (int8_t)ba;
        c_dir = J + E.lambda * mode_bits_cached(x, y, n, &t, luma_map.cost) / 256.0f; dir_m = bm; dir_a = ba;
#ifdef TINY_DEV
        if (E.settings->uvlog) { float o = c_dc < c_cfl ? c_dc : c_cfl; fprintf(stderr, "UVD %d %ld %ld %d %d %g %g %d %d %d\n", n, bs_dc, bs, eob_dc[0], eob_dc[1], c_dir, o, g_photo, bm == b->ymode, ba); }
        if (E.settings->uvlog && (bs > bs_dc * E.settings->uvr || bs_dc < (long)(E.settings->uve * 2 * n * n))) c_dir = 1e30f;   // logged only: keep the shipped decision
#endif
      }
    }
    // ---- chroma palette candidates
    float c_pal = 1e30f; int best_pn1 = 0; pal_sample_t best_upc[16] = {0};
    int16_t lev_pal[2][32 * 32]; int eob_pal[2] = {0, 0}; uint8_t best_pal_pixels[2][64 * 64]; int tx_pal[2];
    if (n >= 8 && !E.grey && (c_dc < c_cfl ? c_dc : c_cfl) - J_dc * 0 > E.lambda * E.settings->pmin && (!E.settings->uvp || b->pn[0]) && pal_prep(1, x, y, n)) {
      static const uint8_t ks[4] = {0, 3, 5, 8}; int seen = 0;
      for (int ki = 0; ki < 4; ki++) {
        pal_sample_t cols[16] = {0}; int m = pal_build(1, ks[ki], cols);
        if (!m || (seen >> m & 1)) continue;
        seen |= 1 << m;
        pal_map_fill(1, x, y, n, cols, m);
        if (E.settings->pg && E.lambda * pal_est > (c_dc < c_cfl ? c_dc : c_cfl) - mb_dc) continue;
        blk_t t = tb; t.uvmode = DC_PRED; t.cfl_js = t.cfl_idx = 0; t.pn[1] = (uint8_t)m; memcpy(t.pc + 8, cols, 16 * sizeof(pal_sample_t));
        const float mode_cost = E.lambda * mode_bits_cached(x, y, n, &t, luma_map.cost) / 256.0f;
        if (E.lambda >= 0 &&
            (mode_cost >= c_pal || mode_cost >= c_dc || mode_cost >= c_cfl || mode_cost >= c_dir))
          continue;
        float J = 0; int16_t lev[2][32 * 32]; int eob[2] = {0, 0}, tx[2]; uint8_t pp2[2][32 * 32];
        for (int p = 1; p < 3; p++) {
          pal_pred(p, x, y, n, &t, pred);
          if (n == 64) { put_pred(p, x, y, n, pred); J += (float)sse_block(p, x, y, n); }
          else { memcpy(pp2[p - 1], pred, n * n); g_nowr = 1; J += code_plane(p, x, y, n, pred, lev[p - 1], &eob[p - 1], &tx[p - 1], DC_PRED, 0, 7); g_nowr = 0; }
        }
        J += mode_cost;
        if (J < c_pal) {
          c_pal = J; best_pn1 = m; memcpy(best_upc, cols, 16 * sizeof(pal_sample_t));
          for (int p = 1; p < 3; p++) {
            eob_pal[p - 1] = eob[p - 1];
            if (n < 64) { memcpy(lev_pal[p - 1], lev[p - 1], n * n * 2); memcpy(best_pal_pixels[p - 1], pp2[p - 1], n * n); tx_pal[p - 1] = tx[p - 1]; }
            else for (int r = 0; r < n; r++) memcpy(&best_pal_pixels[p - 1][r * n], &E.rec[p][y + r][x], n);
          }
          copy_palette_map(best_pm[1], n, &E.pm[1][y][x], FW, n);
        }
      }
    }
    if (best_pn1 && c_pal < c_dc && c_pal < c_cfl && c_pal < c_dir) {
      uvmode = DC_PRED; Jc = c_pal - mb_dc;   // only the incremental mode bits count
      for (int p = 1; p < 3; p++) {
        if (n < 64) {
          recon_to(p, pred, lg, best_pal_pixels[p - 1], lev_pal[p - 1], eob_pal[p - 1], tx_pal[p - 1]);
          put_pred(p, x, y, n, pred);
          memcpy(qcoef(p, x, y), lev_pal[p - 1], n * n * 2);
        } else put_pred(p, x, y, n, best_pal_pixels[p - 1]);
        b->eob[p] = (int16_t)(n < 64 ? eob_pal[p - 1] : 0);
      }
      b->pn[1] = (uint8_t)best_pn1; memcpy(b->pc + 8, best_upc, 16 * sizeof(pal_sample_t));
      copy_palette_map(&E.pm[1][y][x], FW, best_pm[1], n, n);
    } else if (n < 64 && c_dir < c_dc && c_dir < c_cfl) {
      uvmode = dir_m; Jc = c_dir - mb_dc;
      for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, pred_dir[p - 1], lev_dir[p - 1], eob_dir[p - 1], tx_dir[p - 1]);
        put_pred(p, x, y, n, pred);
        memcpy(qcoef(p, x, y), lev_dir[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_dir[p - 1];
      }
    } else if (n < 64 && c_cfl < c_dc) {
      uvmode = UV_CFL; Jc = c_cfl - mb_dc;
      for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, ppx[p - 1], lev_cfl[p - 1], eob_cfl[p - 1], tx_cfl[p - 1]);
        put_pred(p, x, y, n, pred);
        memcpy(qcoef(p, x, y), lev_cfl[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_cfl[p - 1];
      }
    } else {
      Jc = J_dc;
      if (n == 64) for (int p = 1; p < 3; p++) { put_pred(p, x, y, n, rec_dc[p - 1]); b->eob[p] = 0; }
      else for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, pred_dc[p - 1], lev_dc[p - 1], eob_dc[p - 1], tx_dc[p - 1]);
          put_pred(p, x, y, n, pred);
        memcpy(qcoef(p, x, y), lev_dc[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_dc[p - 1];
      }
    }
  }
  b->uvmode = (uint8_t)uvmode; b->cfl_js = (uint8_t)cfl_js; b->cfl_idx = (uint8_t)cfl_idx; b->uad = (int8_t)(is_directional(uvmode) ? dir_a : 0);
  b->skip = (b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0);
  if (n == 64) b->skip = 1;
  bestJ = bestY + Jc;
  // The partition stop tests only need a maximum for coefficient-free
  // blocks or when the optional max-error stop limit is enabled.
  if (lvl != E.settings->ml &&
      (E.settings->spm > 0 || (E.settings->et > 0 && b->skip && !b->pn[0] && !b->pn[1]))) {
    int max_error = 0;
    for (int p = 0; p < 3; ++p) for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
      const int error = abs(E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]);
      if (error > max_error) max_error = error;
    }
    E.last_sse = (float)max_error;
  }
  set_mi(x, y, n, b->skip, b->ymode, b->txsp ? 4 : n);
  return bestJ;
}
