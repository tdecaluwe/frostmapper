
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
#ifdef __wasm_simd128__
    {
      // Scan positions fit in 16 bits. Keep the two batches of four
      // errors in their original accumulation order.
      v128_t end = wasm_i16x8_splat(0);
      const auto error_sum = [&](v128_t coefficients, v128_t levels) {
        const v128_t diff = wasm_f32x4_sub(coefficients, wasm_f32x4_mul(wasm_f32x4_convert_i32x4(levels), vqac));
        const v128_t error = wasm_f32x4_mul(diff, diff);
        qe += wasm_f32x4_extract_lane(error, 0);
        qe += wasm_f32x4_extract_lane(error, 1);
        qe += wasm_f32x4_extract_lane(error, 2);
        qe += wasm_f32x4_extract_lane(error, 3);
      };
      for (; p0 + 8 <= nn; p0 += 8) {
        const v128_t c0 = wasm_v128_load(coef + p0), c1 = wasm_v128_load(coef + p0 + 4);
        const v128_t a0 = wasm_f32x4_abs(c0), a1 = wasm_f32x4_abs(c1);
        const v128_t scaled0 = wasm_f32x4_add(wasm_f32x4_mul(a0, vrac), vqr);
        const v128_t scaled1 = wasm_f32x4_add(wasm_f32x4_mul(a1, vrac), vqr);
        // Truncation toward zero lets us restore the sign before conversion.
        const v128_t signed0 = wasm_i32x4_trunc_sat_f32x4(wasm_v128_xor(scaled0, wasm_v128_xor(c0, a0)));
        const v128_t signed1 = wasm_i32x4_trunc_sat_f32x4(wasm_v128_xor(scaled1, wasm_v128_xor(c1, a1)));
        const v128_t packed = wasm_i8x16_shuffle(signed0, signed1, 0,1,4,5,8,9,12,13,16,17,20,21,24,25,28,29);
        wasm_v128_store(lev + p0, packed);
        error_sum(c0, signed0);
        error_sum(c1, signed1);
        const v128_t zero = wasm_i32x4_splat(0);
        const v128_t mask = wasm_i16x8_narrow_i32x4(wasm_i32x4_ne(signed0, zero), wasm_i32x4_ne(signed1, zero));
        const v128_t positions = wasm_v128_load(isc + p0);
        end = wasm_u16x8_max(end, wasm_v128_and(mask, positions));
      }
      // The zero scan position belongs to DC, so zero here means an empty lane.
      end = wasm_i16x8_sub(end, wasm_i16x8_ne(end, wasm_i16x8_splat(0)));
      vem = wasm_i32x4_max(vem, wasm_u32x4_extend_low_u16x8(end));
      vem = wasm_i32x4_max(vem, wasm_u32x4_extend_high_u16x8(end));
    }
#endif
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
  for (int t = 0; t < 4; ++t) for (int pt = 0; pt < 2; ++pt) {
    const cdf_t *cdf = eob_cdf(t + 2, pt);
    int *table = eob_tab[t][pt];
    // The first two tokens have no extra bit and use only their even slots.
    table[2] = sym_cost(cdf, 0);
    table[4] = sym_cost(cdf, 1);
    for (int token = 3; token <= 2 * t + 5; ++token) {
      const cdf_t *extra = E.cc.eob_extra[t][pt][token - 3];
      const int prefix = sym_cost(cdf, token - 1) + 256 * (eob_bits[token] - 1);
      table[2 * token] = prefix + sym_cost(extra, 0);
      table[2 * token + 1] = prefix + sym_cost(extra, 1);
    }
  }
}
static inline int eob_c(int t, int pt, int e) {
  return eob_tab[t][pt][eob_index[e]];
}
// Precomputed zigzag offset counts price the zeros without walking them
// individually. Only the terminal unit level is present in their contexts.
static int zero_run_price(int t, int keep, int end, const rdoq_costs *cost) {
  const uint16_t (*prefix)[3] = zero_run_base[t - 2];
  const int dc = prefix[end][0] - prefix[keep][0];
  const int low = prefix[end][1] - prefix[keep][1];
  const int middle = prefix[end][2] - prefix[keep][2];
  const int high = end - keep - dc - low - middle;
  int price = dc * cost->base[0][0] + low * cost->base[1][0] +
      middle * cost->base[6][0] + high * cost->base[21][0];
  const int lg = t + 2, n = 1 << lg;
  const uint32_t *metadata = coeff_scan[t];
  const int terminal = coeff_position(metadata[end]);
  const int row = terminal & (n - 1), col = terminal >> lg;
  static constexpr int dr[5] = {1, 0, 1, 2, 0};
  static constexpr int dc_offset[5] = {0, 1, 1, 0, 2};
  for (int i = 0; i < 5; ++i) {
    const int r = row - dr[i], c = col - dc_offset[i];
    if (r < 0 || c < 0) continue;
    const int scan_index = iscan_tab[t][c * n + r];
    if (scan_index < keep) continue;
    const int base = coeff_base_offset(metadata[scan_index]);
    price += cost->base[base + 1][0] - cost->base[base][0];
  }
  return price;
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
  int tail_nz = 0, test_tail = 0;
  float qe = q_err, tail_dist = 0, best = 0, bd = 0;
  int first = eob - 1;
  // A terminal unit coefficient cannot be decremented. Seed its context and charge the zeros below it as
  // a group before resuming the ordinary reverse scan.
  if (lg >= 4 && eob >= 16) {
    const int last = scan[first];
    if (abs(lev[last]) == 1 && !lev[scan[first - 1]]) {
      int keep = first - 1;
      while (keep && !lev[scan[keep - 1]]) --keep;
      if (first - keep >= 6) {
        const int ctx = first <= nn / 8 ? 1 : first <= nn / 4 ? 2 : 3;
        tot = costs->last[ctx][0] + 256 + zero_run_price(t, keep, first, costs);
        lvq[coeff_level_index(metadata[first])] = 1 | (1 << 12);
        if (tail_limit > 0) {
          const float a = __builtin_fabsf(q_cf[last]), error = a - q_st[1];
          tail_dist = a * a - error * error;
          tail_nz = 1;
        }
        test_tail = tail_nz < tail_limit;
        first = keep - 1;
      }
    }
  }
  const auto step = [&](int c, bool estimate_tail) __attribute__((always_inline)) {
    const unsigned info = metadata[c], offset = coeff_level_index(info);
    int pos = coeff_position(info), l = abs(lev[pos]), last = c == eob - 1;
    uint16_t *q = lvq + offset;
    const uint16_t *bc;
    if (last) bc = costs->last[c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3];
    else {
      int mag = (q[1] + q[S_] + q[S_ + 1] + q[2] + q[2 * S_]) >> 12;
      bc = costs->base[c ? ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + coeff_base_offset(info) : 0];
    }
    const bool extend_tail = estimate_tail && c > 0 && tail_nz < tail_limit;
    if (!l) {
      tot += bc[0];
      if (estimate_tail) test_tail = extend_tail;
      return;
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
    if (l) {
      *q = (uint16_t)((l > 63 ? 63 : l) | ((l > 3 ? 3 : l) << 12));
      // The coefficients after c have already been optimized: tot is their rate, exactly what ending at c
      // removes. Test c as the new last coefficient before adding its own rate.
      // The new EOB and last-level prices are nonnegative. They
      // cannot rescue a candidate that loses even with both at zero.
      if (estimate_tail && test_tail && (lam < 0 || tail_dist - lam * (ec0 + tot + b1) < best)) {
        int end = c + 1;
        int ctx = c == 0 ? 0 : c <= nn / 8 ? 1 : c <= nn / 4 ? 2 : 3;
        int dr = eob_c(t, pt, end) - ec0 - tot + costs->last[ctx][(l > 3 ? 3 : l) - 1] - b1;
        float J = tail_dist + lam * dr;
        if (J < best) { best = J; best_eob = end; bd = tail_dist; br_ = dr; }
      }
      if (extend_tail) { tail_dist += a * a - e1 * e1; tail_nz++; }
    }
    tot += r1;
    if (estimate_tail) test_tail = extend_tail;
  };
  int c = first;
  for (; c >= 0 && (test_tail || (c > 0 && tail_nz < tail_limit)); --c)
    step(c, true);
  // All remaining coefficients use the ordinary level comparison once
  // the existing end-of-block search has used its full tail allowance.
  for (; c >= 0; --c) step(c, false);
  clear_coeff_contexts(metadata, n, eob);
  for (int c = best_eob; c < eob; c++) lev[scan[c]] = 0;
  eob = best_eob;
  q_err = qe + bd; q_rate = tot + ec0 + br_;
  return eob;
}

static inline int dc_delta(int level, int dc_q, int lg) {
  int dc = ((abs(level) * dc_q) & 0xffffff) >> (lg == 5);
  int input = clampi(level < 0 ? -dc : dc, -32768, 32767);
  int horizontal = (cospi_tab[32] * input + 2048) >> 12;
  int sh = -inv_shift0[lg - 2];
  if (sh) horizontal = (horizontal + (1 << (sh - 1))) >> sh;
  int vertical = (cospi_tab[32] * horizontal + 2048) >> 12;
  return (vertical + 8) >> 4;
}


template <int N>
static inline void idct_two(v4i dc, v4i first, v4i *output) {
  const v4i input[N] = {dc, first};
  if constexpr (N == 8) v_idct8_b(input, output, 12, 0);
  else if constexpr (N == 16) v_idct16_b(input, output, 12, 0);
  else v_idct32_b(input, output, 12, 0);
}

static inline int dequant_sparse_level(int level, int step, int shift) {
  const int magnitude = ((abs(level) * step) & 0xffffff) >> shift;
  return clampi(level < 0 ? -magnitude : magnitude, -32768, 32767);
}

// At most the low two frequencies on either axis can be nonzero.
// Use the codec's exact integer transforms, allowing the compiler to
// eliminate the stages whose inputs are known to be zero.
template <int N, int Shift>
static void inv_dct_corner_add(const int16_t *lev, int dcq, int acq, uint8_t *dst, int stride) {
  constexpr int dequant_shift = N == 32;
  const v4i dc = {dequant_sparse_level(lev[0], dcq, dequant_shift),
                  dequant_sparse_level(lev[1], acq, dequant_shift), 0, 0};
  const v4i first = {dequant_sparse_level(lev[N], acq, dequant_shift),
                     dequant_sparse_level(lev[N + 1], acq, dequant_shift), 0, 0};
  v4i horizontal[N], vertical[N];
  idct_two<N>(dc, first, horizontal);
  constexpr int bias = 1 << (Shift - 1);
  const v4i rounding = {bias, bias, bias, bias};
  for (int c = 0; c < N; c += 4) {
    const v4i left = __builtin_shufflevector(horizontal[c], horizontal[c + 1], 0, 4, 1, 5);
    const v4i right = __builtin_shufflevector(horizontal[c + 2], horizontal[c + 3], 0, 4, 1, 5);
    const v4i row0 = vclamp((__builtin_shufflevector(left, right, 0, 1, 4, 5) + rounding) >> Shift, -32768, 32767);
    const v4i row1 = vclamp((__builtin_shufflevector(left, right, 2, 3, 6, 7) + rounding) >> Shift, -32768, 32767);
    idct_two<N>(row0, row1, vertical);
    for (int r = 0; r < N; ++r) {
      uint8_t *row = dst + r * stride + c;
      add_row4(row, vertical[r]);
    }
  }
  WK(itx_px, N * N);
}

#ifdef __wasm_simd128__
static inline v128_t dequant_vector(v128_t values, v128_t weights, int shift) {
  const v128_t signs = wasm_i32x4_shr(values, 31);
  const v128_t product = wasm_i32x4_mul(wasm_i32x4_abs(values), weights);
  const v128_t scaled = wasm_u32x4_shr(wasm_v128_and(product, wasm_i32x4_splat(0xffffff)), shift);
  return wasm_i32x4_sub(wasm_v128_xor(scaled, signs), signs);
}

// The two passes share the same inverse with zero inputs above frequency 7.
static TINY_WASM_NOINLINE void idct32_low8(const v4i *values, v4i *out) {
  v4i input[32] = {};
  for (int i = 0; i < 8; ++i) input[i] = values[i];
  v_idct32_b(input, out, 12, 0);
}

static TINY_WASM_NOINLINE void inverse_dct32_low8(const int16_t *lev, int dcq, int acq, uint8_t *dst, int stride) {
  constexpr int n = 32, groups = 2;
  v4i horizontal[groups][n], vertical[n];
  for (int g = 0; g < groups; ++g) {
    v4i frequencies[8];
    for (int c = 0; c < 8; ++c) {
      const int pos = c * n + 4 * g;
      const v128_t values = wasm_i32x4_extend_low_i16x8(wasm_v128_load64_zero(lev + pos));
      const v4i weights = {c || g ? acq : dcq, acq, acq, acq};
      frequencies[c] = vclamp(dequant_vector(values, weights, 1), -32768, 32767);
    }
    idct32_low8(frequencies, horizontal[g]);
  }
  const v4i round = {2, 2, 2, 2};
  for (int c = 0; c < n; c += 4) {
    v4i column[8];
    for (int g = 0; g < groups; ++g) {
      const v4i a = horizontal[g][c], b = horizontal[g][c + 1];
      const v4i d = horizontal[g][c + 2], e = horizontal[g][c + 3];
      const v4i ab0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), ab1 = __builtin_shufflevector(a, b, 2, 6, 3, 7);
      const v4i de0 = __builtin_shufflevector(d, e, 0, 4, 1, 5), de1 = __builtin_shufflevector(d, e, 2, 6, 3, 7);
      column[4*g]     = vclamp((__builtin_shufflevector(ab0, de0, 0, 1, 4, 5) + round) >> 2, -32768, 32767);
      column[4*g + 1] = vclamp((__builtin_shufflevector(ab0, de0, 2, 3, 6, 7) + round) >> 2, -32768, 32767);
      column[4*g + 2] = vclamp((__builtin_shufflevector(ab1, de1, 0, 1, 4, 5) + round) >> 2, -32768, 32767);
      column[4*g + 3] = vclamp((__builtin_shufflevector(ab1, de1, 2, 3, 6, 7) + round) >> 2, -32768, 32767);
    }
    idct32_low8(column, vertical);
    for (int r = 0; r < n; ++r) add_row4(dst + r * stride + c, vertical[r]);
  }
  WK(itx_px, n * n);
}
#endif

static void dequant_recon(const int16_t *lev, int eob, int lg, int type, int dc_q, int ac_q, uint8_t *dst, int ds) {
  int n = 1 << lg, shift = lg == 5;
  if (eob == 1 && type == TX_DCT) {
    // With only DC, both inverse DCT passes reduce to one rounded
    // cosine product and the reconstructed residual is spatially uniform.
    int delta = dc_delta(lev[0], dc_q, lg);
    WK(itx_px, n * n);
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++)
      dst[r * ds + c] = (uint8_t)clampi(dst[r * ds + c] + delta, 0, 255);
    return;
  }
  // The fifth scan position is (1,1). Its earlier (0,2) position must be zero for this corner to cover the block.
  if (type == TX_DCT && lg >= 3 && eob >= 2 && (eob <= 3 || (eob == 5 && !lev[2]))) {
    if (lg == 3) inv_dct_corner_add<8, 1>(lev, dc_q, ac_q, dst, ds);
    else if (lg == 4) inv_dct_corner_add<16, 2>(lev, dc_q, ac_q, dst, ds);
    else inv_dct_corner_add<32, 2>(lev, dc_q, ac_q, dst, ds);
    return;
  }
#ifdef __wasm_simd128__
  // The first 36 zigzag entries stay inside the 8x8 frequency corner.
  if (lg == 5 && type == TX_DCT && eob <= 36) {
    inverse_dct32_low8(lev, dc_q, ac_q, dst, ds);
    return;
  }
#endif
  int32_t dq[32 * 32];
#ifdef __wasm_simd128__
  const v128_t ac = wasm_i32x4_splat(ac_q);
  for (int i = 0; i < n * n; i += 8) {
    const v128_t packed = wasm_v128_load(lev + i);
    wasm_v128_store(dq + i, dequant_vector(wasm_i32x4_extend_low_i16x8(packed), ac, shift));
    wasm_v128_store(dq + i + 4, dequant_vector(wasm_i32x4_extend_high_i16x8(packed), ac, shift));
  }
  const int dc = ((abs(lev[0]) * dc_q) & 0xffffff) >> shift;
  dq[0] = lev[0] < 0 ? -dc : dc;
#else
  for (int pos = 0; pos < n * n; pos++) {
    int a = abs(lev[pos]);
    int v = ((a * (pos == 0 ? dc_q : ac_q)) & 0xffffff) >> shift;
    dq[pos] = lev[pos] < 0 ? -v : v;
  }
#endif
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
#ifdef __wasm_simd128__
  if (n == 8) {
    for (int r = 0; r < 8; ++r)
      wasm_v128_store64_lane(&E.rec[p][y + r][x], wasm_v128_load64_zero(pred + 8 * r), 0);
    return;
  }
  if (n == 4) {
    for (int r = 0; r < 4; ++r)
      wasm_v128_store32_lane(&E.rec[p][y + r][x], wasm_v128_load32_zero(pred + 4 * r), 0);
    return;
  }
  if (n == 16 || n == 32) {
    for (int r = 0; r < n; ++r)
      for (int c = 0; c < n; c += 16)
        wasm_v128_store(&E.rec[p][y + r][x + c], wasm_v128_load(pred + r * n + c));
    return;
  }
#endif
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

#ifdef TINY_THREE_PRICE
// Keep the decoder's references at eight bits. Only the transform target
// needs the fractional part of the source, once per 64x64 superblock.
struct TransformTarget {
  float weight;
  v4 samples[3][64][16];

  static v4 pixels(const uint8_t *src) {
    typedef unsigned char bytes __attribute__((vector_size(4)));
    bytes row;
    __builtin_memcpy(&row, src, sizeof(row));
    return __builtin_convertvector(row, v4);
  }

  // Measure the chroma mixed difference before rounding any of the
  // four pixels. Subtracting green cancels the achromatic component.
  // These are the same fixed-point BT.601 coefficients as encode_rgba.
  static unsigned fine_chroma(int x, int y) {
    unsigned count = 0;
    for (int r = y + 3; r < y + 64; r += 8) for (int c = x + 3; c < x + 64; c += 8) {
      const uint8_t *a = E.source_rgba + 4 * (r * FW + c);
      const uint8_t *b = a + 8 * FW;
      const auto diff = [&](int k) { return a[k] - a[k+8] - b[k] + b[k+8]; };
      const int g = diff(1), rg = diff(0) - g, bg = diff(2) - g;
      const int uv = abs(32768*bg - 11059*rg) + abs(32768*rg - 5329*bg);
      count += uv > 0 && uv < 6 * 65536;
    }
    return count;
  }

  void prepare(int x, int y, float share) {
    weight = 0;
    if (!share) return;
    weight = share;
    WK(sad_px, 2 * 64 * 64);   // costs about two error passes over the superblock
    for (int r = 0; r < 64; ++r) for (int c = 0; c < 64; c += 4) {
      typedef unsigned words __attribute__((vector_size(16)));
      words rgba;
      __builtin_memcpy(&rgba, E.source_rgba + 4 * ((y + r) * FW + x + c), sizeof(rgba));
      const v4 red = __builtin_convertvector(rgba & 255u, v4);
      const v4 green = __builtin_convertvector((rgba >> 8) & 255u, v4);
      const v4 blue = __builtin_convertvector((rgba >> 16) & 255u, v4);
      const v4 luma = .299f * red + .587f * green + .114f * blue;
      // Least-squares inverse of the two BT.601 chroma columns. Defer
      // subtraction of the reconstructed Y until the luma trial is known.
      const v4 u = 128.f - .04303654f * red - .08448984f * green + .54792551f * blue;
      const v4 v = 128.f + .57060105f * red - .28008297f * green - .05439426f * blue;
      const v4 src_y = pixels(&E.src[0][y+r][x+c]);
      const v4 src_u = pixels(&E.src[1][y+r][x+c]);
      const v4 src_v = pixels(&E.src[2][y+r][x+c]);
      samples[0][r][c/4] = src_y + share * (luma - src_y);
      samples[1][r][c/4] = src_u + share * (u - src_u);
      samples[2][r][c/4] = src_v + share * (v - src_v);
    }
  }

  // Use the same target for transform costs, reconstructed pixels and
  // the all-zero alternative. A null residual requests just the error.
  float error(int p, int x, int y, int n, const uint8_t *pred, float *res, int *peak) const {
    WK(sad_px, n * n);
    const float slope = weight * (p == 1 ? .42039913f : .23612382f);
    typedef int lanes __attribute__((vector_size(16)));
    v4 energy = {};
    lanes maximum = {};
    for (int r = 0; r < n; ++r) for (int c = 0; c < n; c += 4) {
      v4 target = samples[p][(y & 63) + r][((x & 63) + c) / 4];
      if (p) target -= slope * pixels(&E.rec[0][y+r][x+c]);
      const v4 d = target - pixels(pred + r*n + c);
      energy += d * d;
      if (res) {
        __builtin_memcpy(res + r*n + c, &d, sizeof(d));
        // Only luma may try the identity transform. Absolute floats
        // have the same order as their nonnegative integer bit patterns.
        if (!p) {
          const lanes a = (lanes)d & 0x7fffffff, gt = a > maximum;
          maximum = (a & gt) | (maximum & ~gt);
        }
      }
    }
    if (peak && !p) {
      const v4 magnitude = (v4)maximum;
      for (int i = 0; i < 4; ++i) if (magnitude[i] > *peak) *peak = int(magnitude[i]) + 1;
    }
    return energy[0] + energy[1] + energy[2] + energy[3];
  }
};
static TransformTarget target;
#endif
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


// The identity shortcut only needs to know whether every sample is below
// the quantizer cutoff. Check that threshold if the transform can use it.
static inline bool residual_peak_below(const float *res, int count, float gain, float cutoff) {
#ifdef __wasm_simd128__
  const v128_t factor = wasm_f32x4_splat(gain);
  const v128_t limit = wasm_f32x4_splat(cutoff);
  for (int i = 0; i < count; i += 4) {
    const v128_t scaled = wasm_f32x4_mul(wasm_f32x4_abs(wasm_v128_load(res + i)), factor);
    if (!wasm_i32x4_all_true(wasm_f32x4_lt(scaled, limit))) return false;
  }
#else
  for (int i = 0; i < count; ++i)
    if (!(__builtin_fabsf(res[i]) * gain < cutoff)) return false;
#endif
  return true;
}

static int reconstructed_sse(int p, int x, int y, int n, const uint8_t *pixels) {
#ifdef __wasm_simd128__
  if (n == 32) {
    v128_t sum = wasm_i32x4_splat(0);
    for (int r = 0; r < 32; ++r) {
      const uint8_t *src = &E.src[p][y + r][x];
      const uint8_t *row = pixels + r * 32;
      for (int c = 0; c < 32; c += 16) {
        const v128_t a = wasm_v128_load(src + c);
        const v128_t b = wasm_v128_load(row + c);
        const v128_t difference = wasm_i8x16_sub(wasm_u8x16_max(a, b), wasm_u8x16_min(a, b));
        const v128_t lo = wasm_u16x8_extend_low_u8x16(difference);
        const v128_t hi = wasm_u16x8_extend_high_u8x16(difference);
        sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(lo, lo));
        sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(hi, hi));
      }
    }
    return wasm_i32x4_extract_lane(sum, 0) + wasm_i32x4_extract_lane(sum, 1) +
           wasm_i32x4_extract_lane(sum, 2) + wasm_i32x4_extract_lane(sum, 3);
  }
#endif
  int sum = 0;
  for (int r = 0; r < n; ++r) {
    for (int c = 0; c < n; ++c) {
      const int difference = E.src[p][y + r][x + c] - pixels[r * n + c];
      sum += difference * difference;
    }
  }
  return sum;
}

static float code_plane(int p, int x, int y, int n, const uint8_t *pred, int16_t *lev, int *eob_out, int *txtype,
                        int ymode, int allow_idtx, int skip_ctx, uint8_t *measured = nullptr) {
  const int plane_acq = p ? E.uv_acq : E.acq;
  int lg = ilog2(n);
  WK(cp, 1); WK(cp_px, n * n);
#ifdef TINY_CPP_FEEDBACK
  if (n == 4 && E.tiny_transform_setup_cost) WK(cp4, 1);
#endif
  float res[32 * 32];
  int ei = 0;
#ifdef TINY_THREE_PRICE
  // Up to 16x16, integer residual energy cannot exceed 2^24.
  // The fractional target supplies the residual and its energy.
  if (!(target.weight > 0 && n <= 16 && !alpha_constrained(p))) {
#endif
#ifdef __wasm_simd128__
  v128_t energy = wasm_i32x4_splat(0);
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
        wasm_v128_store(row + c, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_low_i16x8(d)));
        wasm_v128_store(row + c + 4, wasm_f32x4_convert_i32x4(wasm_i32x4_extend_high_i16x8(d)));
      }
    }
  }
  int32_t lanes[4];
  wasm_v128_store(lanes, energy);
  for (int i = 0; i < 4; i++) ei += lanes[i];
#else
  for (int r = 0; r < n; r++) {
    const uint8_t *sp = &E.src[p][y + r][x];
    for (int c = 0; c < n; c++) { int d = sp[c] - pred[r * n + c]; res[r * n + c] = (float)d; ei += d * d; }
  }
#endif
#ifdef TINY_THREE_PRICE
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
    ei = 0;
    for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
      const int a = E.src[p][y + r][x + c];
      int d = (int)res[r * n + c];
      if (d || mixed) d += a == 0 ? -endpoint_bias : a == 255 ? endpoint_bias : 0;
      res[r * n + c] = (float)d;
      ei += d * d;
    }
  }
  float residual_sse = (float)ei;
#ifdef TINY_THREE_PRICE
  int target_peak = 0;
  if (target.weight > 0) residual_sse = target.error(p, x, y, n, pred, res, &target_peak);
#endif
  float bestJ = 1e30f, best_sse = 0; int best_type = TX_DCT;
  uint8_t best_alpha4[16];
  int16_t alternate[32 * 32];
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
    float e = 0;
    if (ei <= (1 << 24)) e = residual_sse;               // every partial float sum of these integers is exact: same value as the sequential float loop
    else for (int i = 0; i < n * n; i++) e += res[i] * res[i];
    float qm = (E.dcq < plane_acq ? E.dcq : plane_acq) * (lg == 5 ? 2.0f : 1.0f) * (1.0f - E.settings->qr);
    float gd = gain_dct[lg - 2], gi = gain_id[lg - 2];
    if ((!(mask & 1) || e * gd * gd < qm * qm * 0.98f) &&
        (!(mask & 2) ||
#ifdef TINY_THREE_PRICE
         (target.weight > 0 ? float(target_peak) * gi < qm * 0.98f :
#endif
         residual_peak_below(res, n * n, gi, qm * 0.98f)
#ifdef TINY_THREE_PRICE
         )
#endif
        ) &&
        !(constrained && n == 4 && alpha_endpoint_errors(x,y,n,pred,n))) {   // every coefficient quantises to zero
      float sse = constrained ? (float)alpha_distortion(x, y, n, pred, n) : ei > (1 << 24) ? (float)(int)(e + 0.5f) : e;
      memset(lev, 0, n * n * 2);
      WK(txb_cost, 1);
      const int rate = sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 1);
      if (!g_norec && !g_nowr) put_pred(p, x, y, n, pred);
      *eob_out = 0; *txtype = TX_DCT;
      return sse + E.lambda * rate * (1.0f / 256);
    }
  }
  uint8_t trial_pixels[32 * 32];
  uint8_t *const reusable = lg == 5 ? measured : nullptr;
  int rqon = E.settings->rq > 0 && !E.lossless;              // rate-distortion optimised quantisation of every transform type tried
  for (int ti = 0; ti < ntypes; ti++) {
    // The first transform always wins initially. Only later trials need scratch space.
    int16_t *tmp = ti == 0 ? lev : alternate;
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
    if (lg == 5 && !constrained && !eob) sse = residual_sse;   // the prediction itself
    else if (lg == 5 || constrained) {                  // measure actual clipped reconstruction for biased alpha
      uint8_t *const cur = reusable && ntypes == 1 ? reusable : trial_pixels;
      memcpy(cur, pred, n * n);
      if (eob) dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, cur, n);
      if (optimized_alpha && n == 4) memcpy(alpha4,cur,16);
#ifdef TINY_THREE_PRICE
      if (target.weight > 0) sse = target.error(p, x, y, n, cur, nullptr, nullptr); else
#endif
      if (optimized_alpha && has_endpoints) {
        sse = (float)alpha_distortion(x,y,n,cur,n);
      } else {
        sse = (float)(constrained && !optimized_alpha ? alpha_distortion(x, y, n, cur, n)
                                                       : reconstructed_sse(p, x, y, n, cur));
      }
    }
#ifdef TINY_CPP_FEEDBACK
    if (p > 0 && E.budget_floor && E.transform_setup_cost && !E.block_work_limited && n <= 16 && type == TX_DCT && eob == 1) {
      // The chroma block has one uniform residual. Compare its rounded,
      // clipped reconstruction rather than the transform's squared error.
      uint8_t candidate[16 * 16];
      memcpy(candidate, pred, n * n);
      dequant_recon(tmp, eob, lg, type, E.dcq, plane_acq, candidate, n);
#ifdef TINY_THREE_PRICE
      if (target.weight > 0) sse = target.error(p, x, y, n, candidate, nullptr, nullptr); else
#endif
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
      if (ti) memcpy(lev, tmp, n * n * 2);
      best_sse = sse;
      if (reusable && ntypes != 1 && eob) memcpy(reusable, trial_pixels, 32 * 32);
      if (optimized_alpha && n == 4) memcpy(best_alpha4,alpha4,16);
    }
  }
  if (ntypes > 1 && E.settings->px && *eob_out && !rqon) {            // exact rate for the chosen type
    sink_t k = {0, 0};
    code_txb(&k, p, lg, lev, *eob_out, best_type, ymode, skip_ctx, 0);
    bestJ = best_sse + E.lambda * k.cost * (1.0f / 256);
  }
  if (rqon && !constrained && *eob_out && (residual_sse < bestJ || E.lambda < 0)) {
    // Prediction SSE bounds the cost of an all-zero residual when lambda
    // is nonnegative. Check the full cost before any eligibility scan.
    const float skip_cost = residual_sse +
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

// On WASM long is 32 bits. The moments of a 32x32 block fit, but
// scaling the cross product by 64 or either error by 100 may overflow.
static int cfl_slope(long cross, long variance) {
  if (!variance) return 0;
  const long rounding = cross >= 0 ? variance / 2 : -variance / 2;
  return clampi((int)(((int64_t)cross * 64 + rounding) / variance), -16, 16);
}

static bool cfl_over_limit(long error, long reference, int percent) {
  return (int64_t)error * 100 > (int64_t)reference * percent;
}

// Materialize and score a CfL candidate in one pass. Charge the same
// predictor and score visits so the search controller keeps its budget.
#ifdef TINY_THREE_PRICE
// Chroma detail finer than 2x2: four times the squared deviation of both planes from their 2x2 means.
static int64_t chroma_detail(int x, int y, int n) {
  WK(sad_px, 2 * n * n);
#ifdef __wasm_simd128__
  // Each lane scores one 2x2 group. Even the full 32x32 score fits in int32_t.
  v128_t power = wasm_i32x4_splat(0);
  for (int p = 1; p < 3; ++p) {
    for (int r = 0; r < n; r += 2) {
      const uint8_t *top = &E.src[p][y + r][x], *bottom = &E.src[p][y + r + 1][x];
      for (int c = 0; c < n; c += 8) {
        const v128_t a = wasm_u16x8_extend_low_u8x16(n == 4
            ? wasm_v128_load32_zero(top + c) : wasm_v128_load64_zero(top + c));
        const v128_t b = wasm_u16x8_extend_low_u8x16(n == 4
            ? wasm_v128_load32_zero(bottom + c) : wasm_v128_load64_zero(bottom + c));
        const v128_t squares = wasm_i32x4_add(wasm_i32x4_dot_i16x8(a, a), wasm_i32x4_dot_i16x8(b, b));
        const v128_t sums = wasm_u32x4_extadd_pairwise_u16x8(wasm_i16x8_add(a, b));
        power = wasm_i32x4_add(power,
            wasm_i32x4_sub(wasm_i32x4_shl(squares, 2), wasm_i32x4_mul(sums, sums)));
      }
    }
  }
  return sum_i32x4(power);
#else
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
#endif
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

#ifdef __wasm_simd128__
// Gather a 4x4 plane block in row order.
static inline v128_t load_cfl4(const uint8_t (&plane)[FH][FW], int x, int y) {
  v128_t block = wasm_v128_load32_zero(&plane[y][x]);
  block = wasm_v128_load32_lane(&plane[y + 1][x], block, 1);
  block = wasm_v128_load32_lane(&plane[y + 2][x], block, 2);
  return wasm_v128_load32_lane(&plane[y + 3][x], block, 3);
}

struct CflFit {
  long cross[2], error[2], variance;
  int mean;
};

// The DC planes are constant. Accumulate moments against uncentered luma,
// then subtract the same rounded mean used by the ordinary predictor.
template <bool Small>
static CflFit fit_both_chroma(int x, int y, int n, int u0, int v0, uint8_t *packed_luma) {
  const v128_t udc = wasm_i16x8_splat(u0), vdc = wasm_i16x8_splat(v0);
  v128_t lum = wasm_i32x4_splat(0), lum2 = lum;
  v128_t usum = lum, vsum = lum, ucross = lum, vcross = lum, uerr = lum, verr = lum;
  const auto accumulate = [&](v128_t luma, v128_t source_u, v128_t source_v) {
    const v128_t du = wasm_i16x8_sub(source_u, udc);
    const v128_t dv = wasm_i16x8_sub(source_v, vdc);
    lum = wasm_i32x4_add(lum, wasm_i32x4_extadd_pairwise_i16x8(luma));
    lum2 = wasm_i32x4_add(lum2, wasm_i32x4_dot_i16x8(luma, luma));
    usum = wasm_i32x4_add(usum, wasm_i32x4_extadd_pairwise_i16x8(du));
    vsum = wasm_i32x4_add(vsum, wasm_i32x4_extadd_pairwise_i16x8(dv));
    ucross = wasm_i32x4_add(ucross, wasm_i32x4_dot_i16x8(du, luma));
    vcross = wasm_i32x4_add(vcross, wasm_i32x4_dot_i16x8(dv, luma));
    uerr = wasm_i32x4_add(uerr, wasm_i32x4_dot_i16x8(du, du));
    verr = wasm_i32x4_add(verr, wasm_i32x4_dot_i16x8(dv, dv));
  };
  if constexpr (Small) {
    const v128_t luma = load_cfl4(E.rec[0], x, y);
    const v128_t u = load_cfl4(E.src[1], x, y);
    const v128_t v = load_cfl4(E.src[2], x, y);
    accumulate(wasm_u16x8_extend_low_u8x16(luma), wasm_u16x8_extend_low_u8x16(u), wasm_u16x8_extend_low_u8x16(v));
    accumulate(wasm_u16x8_extend_high_u8x16(luma), wasm_u16x8_extend_high_u8x16(u), wasm_u16x8_extend_high_u8x16(v));
    wasm_v128_store(packed_luma, luma);
  } else {
    for (int r = 0; r < n; ++r) {
      const uint8_t *reconstructed = &E.rec[0][y + r][x];
      const uint8_t *src_u = &E.src[1][y + r][x], *src_v = &E.src[2][y + r][x];
      for (int c = 0; c < n; c += 8) {
        const v128_t luma = wasm_v128_load64_zero(reconstructed + c);
        const v128_t u = wasm_v128_load64_zero(src_u + c);
        const v128_t v = wasm_v128_load64_zero(src_v + c);
        accumulate(wasm_u16x8_extend_low_u8x16(luma), wasm_u16x8_extend_low_u8x16(u), wasm_u16x8_extend_low_u8x16(v));
        wasm_v128_store64_lane(packed_luma + r * n + c, luma, 0);
      }
    }
  }
  const int luma_sum = sum_i32x4(lum), count = n * n;
  const int average = (luma_sum * 8 + (count >> 1)) >> (2 * ilog2(n));
  // Unsigned intermediates may wrap, but the centered squared sum is
  // bounded by count * (1020*1020 + 1), so the final result is exact.
  const uint32_t offset = uint32_t(average);
  const uint32_t variance = 64u * uint32_t(sum_i32x4(lum2)) -
      16u * offset * uint32_t(luma_sum) + offset * offset * uint32_t(count);
  return {{8 * sum_i32x4(ucross) - average * sum_i32x4(usum),
           8 * sum_i32x4(vcross) - average * sum_i32x4(vsum)},
          {sum_i32x4(uerr), sum_i32x4(verr)}, (long)variance, average};
}

static inline v128_t center_cfl_luma(v128_t raw, v128_t average) {
  return wasm_i16x8_sub(wasm_i16x8_shl(wasm_u16x8_extend_low_u8x16(raw), 3), average);
}

static void materialize_centered_luma(const uint8_t *packed_luma, int n, int average, int16_t *ac) {
  const v128_t offset = wasm_i16x8_splat(average);
  for (int i = 0; i < n * n; i += 16) {
    const v128_t raw = wasm_v128_load(packed_luma + i);
    wasm_v128_store(ac + i, center_cfl_luma(raw, offset));
    const v128_t high = wasm_i16x8_sub(wasm_i16x8_shl(wasm_u16x8_extend_high_u8x16(raw), 3), offset);
    wasm_v128_store(ac + i + 8, high);
  }
}

// A packet contains 16 adjacent packed luma pixels. Gather chroma from
// four 4-sample rows, two 8-sample rows, or one contiguous row segment.
template<int N>
static inline v128_t load_cfl_packet(const uint8_t (&plane)[FH][FW],
                                     int x, int y, int row, int column) {
  if constexpr (N == 4) {
    return load_cfl4(plane, x, y);
  } else if constexpr (N == 8) {
    const v128_t first = wasm_v128_load64_zero(&plane[y + row][x]);
    return wasm_v128_load64_lane(&plane[y + row + 1][x], first, 1);
  } else {
    return wasm_v128_load(&plane[y + row][x + column]);
  }
}

static inline v128_t cfl_packet_prediction(v128_t luma, v128_t offset,
                                          v128_t scale, v128_t base, v128_t bias) {
  const v128_t centered = wasm_i16x8_sub(wasm_i16x8_shl(luma, 3), offset);
  const v128_t product = wasm_i16x8_mul(centered, scale);
  const v128_t correction = wasm_i16x8_shr(product, 15);
  const v128_t rounded = wasm_i16x8_shr(wasm_i16x8_add(product, wasm_i16x8_add(bias, correction)), 6);
  return wasm_i16x8_add(base, rounded);
}

template<int N>
static TINY_WASM_NOINLINE int cfl_sse_packets(const uint8_t (&plane)[FH][FW], int x, int y,
                                             int dc, const uint8_t *luma, int average,
                                             int alpha, uint8_t *dst) {
  const v128_t offset = wasm_i16x8_splat(average), scale = wasm_i16x8_splat(alpha);
  const v128_t base = wasm_i16x8_splat(dc), bias = wasm_i16x8_splat(32);
  v128_t total = wasm_i32x4_splat(0);
  for (int i = 0; i < N * N; i += 16) {
    const v128_t pixels = wasm_v128_load(luma + i);
    const v128_t source = load_cfl_packet<N>(plane, x, y, i / N, i % N);
    const v128_t low = cfl_packet_prediction(wasm_u16x8_extend_low_u8x16(pixels), offset, scale, base, bias);
    const v128_t high = cfl_packet_prediction(wasm_u16x8_extend_high_u8x16(pixels), offset, scale, base, bias);
    const v128_t predicted = wasm_u8x16_narrow_i16x8(low, high);
    wasm_v128_store(dst + i, predicted);
    const v128_t error_low = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(source), wasm_u16x8_extend_low_u8x16(predicted));
    const v128_t error_high = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(source), wasm_u16x8_extend_high_u8x16(predicted));
    total = wasm_i32x4_add(total, wasm_i32x4_add(wasm_i32x4_dot_i16x8(error_low, error_low),
                                                   wasm_i32x4_dot_i16x8(error_high, error_high)));
  }
  return sum_i32x4(total);
}

// Score a single slope from the packed luma used by the shared fit.
static int cfl_sse_with_luma_bytes(int p, int x, int y, int n, int dc, const uint8_t *packed_luma,
                                  int average, int alpha, uint8_t *dst) {
  WK(cfl_px, n * n);
  WK(sad_px, n * n);
  if (n == 4) return cfl_sse_packets<4>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
  if (n == 8) return cfl_sse_packets<8>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
  if (n == 16) return cfl_sse_packets<16>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
  return cfl_sse_packets<32>(E.src[p], x, y, dc, packed_luma, average, alpha, dst);
}

#endif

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

static bool constant_edges(const edges_t *edges, int n);
template<bool SplitPreview = false>
static void count_constant_prediction(const edges_t *edges, int n, int mode, int delta,
                                      SplitEdgeCache *local = nullptr);

// All modes for this 8x8 transform split use the same four source blocks.
struct SplitModeSad {
  const edges_t *edges;
  int x, y;
#ifdef __wasm_simd128__
  v128_t source[4];
#endif
  int flat_sad[4];
  SplitEdgeCache cache[4];

  SplitModeSad(const edges_t *e, int xx, int yy) : edges(e), x(xx), y(yy) {
    for (int i = 0; i < 4; ++i) {
      const int sx = x + (i & 1) * 4, sy = y + (i >> 1) * 4;
      flat_sad[i] = -1;
#ifdef __wasm_simd128__
      v128_t a = wasm_v128_load32_zero(&E.src[0][sy][sx]);
      a = wasm_v128_load32_lane(&E.src[0][sy + 1][sx], a, 1);
      a = wasm_v128_load32_lane(&E.src[0][sy + 2][sx], a, 2);
      source[i] = wasm_v128_load32_lane(&E.src[0][sy + 3][sx], a, 3);
      if (constant_edges(edges + i, 4))
        flat_sad[i] = sum_i32x4(sad_pairs(source[i], wasm_i8x16_splat(edges[i].above[0])));
#else
      if (constant_edges(edges + i, 4)) {
        int value = 0;
        for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c)
          value += abs(E.src[0][sy + r][sx + c] - edges[i].above[0]);
        flat_sad[i] = value;
      }
#endif
    }
  }

  int score(int mode, int delta) {
    int score = 0;
    for (int i = 0; i < 4; ++i) {
      if (flat_sad[i] >= 0) {
        count_constant_prediction<true>(edges + i, 4, mode, delta, &cache[i]);
        WK(sad_px, 16);
        score += flat_sad[i];
        continue;
      }
      uint8_t predicted[16];
      predict_intra<uint8_t, true>(edges + i, 4, mode, delta, 128, g_ief_on, predicted, &cache[i]);
#ifdef __wasm_simd128__
      WK(sad_px, 16);
      score += sum_i32x4(sad_pairs(source[i], wasm_v128_load(predicted)));
#else
      score += sad_pred(x + (i & 1) * 4, y + (i >> 1) * 4, 4, predicted);
#endif
    }
    return score;
  }
};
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

// Reuse syntax prices across the leaf trials that use DC chroma and no
// palettes or filter intra. The neighbour and CDF state stay fixed until
// the leaf is chosen.
struct PlainModeCost {
  const cdf_t *luma;
  const cdf_t *depth;
  int common;
  int dc_mode_extra = -1;
  int x, y, n;
  bool cfl_ok;

  PlainModeCost(int xx, int yy, int width) : x(xx), y(yy), n(width) {
    const int x4 = x >> 2, y4 = y >> 2;
    const int above = y4 ? E.mi_ymode[y4 - 1][x4] : DC_PRED;
    const int left = x4 ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
    luma = E.mc.kf_y[intra_ctx[above]][intra_ctx[left]];
    const int skip_ctx = (y4 ? E.mi_skip[y4 - 1][x4] : 0) + (x4 ? E.mi_skip[y4][x4 - 1] : 0);
    common = sym_cost(E.mc.skip[skip_ctx], n == 64);
    if (n >= 8 && !E.mono) common += sym_cost(E.mc.pal_uv_mode[0], 0);
    cfl_ok = E.lossless ? n == 4 : n <= 32;
    depth = nullptr;
    if (g_txsel && n != 4) {
      const int ctx = (y4 && E.mi_tx[y4 - 1][x4] >= n) + (x4 && E.mi_tx[y4][x4 - 1] >= n);
      depth = E.mc.tx_size[ilog2(n) - 3][ctx];
    }
  }

  int price(int mode, int angle, int split = 0) {
    int bits = common + sym_cost(luma, mode);
    if (!E.mono) bits += sym_cost(E.mc.uv[cfl_ok][mode], DC_PRED);
    if (depth) bits += sym_cost(depth, split);
    if (mode == DC_PRED) {
      if (dc_mode_extra < 0) {
        dc_mode_extra = 0;
        const int x4 = x >> 2, y4 = y >> 2;
        if (n >= 8) {
          const int ctx = (y4 && blk_at(mi_lvl, x4, y4 - 1)->pn[0]) +
                          (x4 && blk_at(mi_lvl, x4 - 1, y4)->pn[0]);
          dc_mode_extra += sym_cost(E.mc.pal_y_mode[2 * (ilog2(n) - 3)][ctx], 0);
        }
        if (g_fion && n <= 32)
          dc_mode_extra += sym_cost(E.fi_cdf[ilog2(n) - 2], 0);
      }
      bits += dc_mode_extra;
    } else if (n >= 8 && is_directional(mode)) {
      bits += sym_cost(E.mc.angle_delta[mode - 1], angle + 3);
    }
    return bits;
  }
};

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

#if defined(__wasm_simd128__)
// The same 8x8 to 64x64 stencil supplies the directional structure
// tensor and the partition activity. Exclude the last column in both
// directions, including on the right edge of the frame.
struct GradientTensor {
  int xx, yy, xy;
  // Every integer prefix of the scalar float sums is exact through
  // 2^24. The sum of absolute cross products is bounded by (xx + yy)/2.
  bool exact() const { return xx <= (1 << 24) && yy <= (1 << 24); }
};

template<bool tensor>
static inline auto gradient_sums(int x, int y, int n) {
  v128_t xx = wasm_i32x4_splat(0), yy = xx, xy = xx;
  const v128_t mask = wasm_i16x8_make(-1, -1, -1, -1, -1, -1, -1, 0);
  for (int r = 0; r < n - 1; ++r) {
    const uint8_t *row = &E.src[0][y + r][x];
    for (int c = 0; c < n; c += 8) {
      const v128_t a = wasm_u16x8_load8x8(row + c);
      const v128_t b = wasm_u16x8_load8x8(&E.src[0][y + r + 1][x + c]);
      v128_t dy = wasm_i16x8_sub(b, a);
      v128_t right;
      if (c + 8 == n) {
        right = wasm_i16x8_shuffle(a, a, 1, 2, 3, 4, 5, 6, 7, 7);
        dy = wasm_v128_and(dy, mask);
      } else right = wasm_u16x8_load8x8(row + c + 1);
      const v128_t dx = wasm_i16x8_sub(right, a);
      if constexpr (tensor) {
        xx = wasm_i32x4_add(xx, wasm_i32x4_dot_i16x8(dx, dx));
        yy = wasm_i32x4_add(yy, wasm_i32x4_dot_i16x8(dy, dy));
        xy = wasm_i32x4_add(xy, wasm_i32x4_dot_i16x8(dx, dy));
      } else {
        const v128_t delta = wasm_i16x8_add(wasm_i16x8_abs(dx), wasm_i16x8_abs(dy));
        xx = wasm_i32x4_add(xx, wasm_i32x4_extadd_pairwise_i16x8(delta));
      }
    }
  }
  if constexpr (tensor) return GradientTensor{sum_i32x4(xx), sum_i32x4(yy), sum_i32x4(xy)};
  else return sum_i32x4(xx);
}

// The luma search always scores the three smooth predictors and Paeth.
// Generate and score them together while the top edge is in registers.
static void score_smooth_paeth(const edges_t *ed, int x, int y, int n,
                                uint8_t dst[4][64 * 64], int sad[4]) {
  static_assert(SMOOTH_V_PRED == SMOOTH_PRED + 1 && SMOOTH_H_PRED == SMOOTH_PRED + 2 &&
                PAETH_PRED == SMOOTH_PRED + 3 && UV_CFL == PAETH_PRED + 1);
  WK(pred, 4); WK(pred_px, 4 * n * n); WK(sad_px, 4 * n * n);
  const uint8_t *weights = sm_w + n - 4;
  const v128_t corner = wasm_i16x8_splat(ed->above[0]);
  const int tr = ed->above[n], bl = ed->left[n];
  for (int c = 0; c < n; c += 8) {
    const int *a = ed->above + 1 + c;
    const v128_t top = wasm_i16x8_narrow_i32x4(wasm_v128_load(a), wasm_v128_load(a + 4));
    const v128_t delta = wasm_i16x8_sub(top, corner);
    const v128_t pl = wasm_i16x8_abs(delta);
    const v128_t w = wasm_u16x8_load8x8(weights + c);
    const v128_t vertical = wasm_i16x8_sub(top, wasm_i16x8_splat(bl));
    v128_t sums[4] = {};  // At most 64 rows times 255 per lane.
    for (int r = 0; r < n; r++) {
      const int side = ed->left[r + 1];
      const v128_t left = wasm_i16x8_splat(side);
      const v128_t diff = wasm_i16x8_sub(left, corner);
      const v128_t pa = wasm_i16x8_abs(diff);
      const v128_t pt = wasm_i16x8_abs(wasm_i16x8_add(delta, diff));
      const v128_t use_left = wasm_i16x8_le(pl, wasm_i16x8_min(pa, pt));
      const v128_t other = wasm_v128_bitselect(top, corner, wasm_i16x8_le(pa, pt));
      const v128_t paeth = wasm_v128_bitselect(left, other, use_left);
      // The two unrounded axis predictions are at most 255*256.
      // Rounded average adds one, so use 128 + 127 to get the exact
      // 2-D bias of 256. Restore the extra unit for horizontal alone.
      const v128_t v = wasm_i16x8_add(wasm_i16x8_splat(256 * bl + 128),
                         wasm_i16x8_mul(wasm_i16x8_splat(weights[r]), vertical));
      const v128_t h = wasm_i16x8_add(wasm_i16x8_splat(256 * tr + 127),
                         wasm_i16x8_mul(w, wasm_i16x8_splat(side - tr)));
      const v128_t p[4] = {
        wasm_u16x8_shr(wasm_u16x8_avgr(v, h), 8), wasm_u16x8_shr(v, 8),
        wasm_u16x8_shr(wasm_i16x8_add(h, wasm_i16x8_splat(1)), 8), paeth
      };
      const v128_t src = wasm_u16x8_load8x8(&E.src[0][y + r][x + c]);
      for (int i = 0; i < 4; ++i) {
        wasm_v128_store64_lane(dst[i] + r * n + c, wasm_u8x16_narrow_i16x8(p[i], p[i]), 0);
        sums[i] = wasm_i16x8_add(sums[i], wasm_i16x8_abs(wasm_i16x8_sub(p[i], src)));
      }
    }
    for (int i = 0; i < 4; ++i)
      sad[i] += sum_i32x4(wasm_u32x4_extadd_pairwise_u16x8(sums[i]));
  }
}
#endif


// Only the adjacent samples contribute to DC. Leave the extended
// reference arrays and directional filters for an actual angle search.
static void predict_dc(int p, int x, int y, int n, uint8_t *dst) {
  int sum = 0;
  if (x) for (int r = y; r < y + n; ++r) sum += E.rec[p][r][x - 1];
  if (y) for (int c = x; c < x + n; ++c) sum += E.rec[p][y - 1][c];
  const int shift = ilog2(n) + (x && y);
  const int value = x || y ? (sum + (1 << (shift - 1))) >> shift : 128;
  WK(pred, 1); WK(pred_px, n * n);
  memset(dst, value, n * n);
}

// Chroma in a skipped 64x64 block uses four 32x32 transforms. An
// internal edge is just a copy of the previous DC value. Keep the four
// values until palette selection instead of materializing two planes.
static int chroma_dc32(int p, int x, int y, int sub, uint8_t dc[4]) {
  int sum = 0;
  if (sub & 1) sum += 32 * dc[sub - 1];
  else if (x) for (int r = y; r < y + 32; ++r) sum += E.rec[p][r][x - 1];
  if (sub & 2) sum += 32 * dc[sub - 2];
  else if (y) for (int c = x; c < x + 32; ++c) sum += E.rec[p][y - 1][c];
  const int value = x && y ? (sum + 32) >> 6 : x || y ? (sum + 16) >> 5 : 128;
  dc[sub] = (uint8_t)value;
  WK(pred, 1); WK(pred_px, 32 * 32); WK(sad_px, 32 * 32);
#ifdef __wasm_simd128__
  const v128_t base = wasm_i16x8_splat(value);
  v128_t error = wasm_i32x4_splat(0);
  for (int r = y; r < y + 32; ++r) for (int c = x; c < x + 32; c += 16) {
    const v128_t src = wasm_v128_load(&E.src[p][r][c]);
    const v128_t lo = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(src), base);
    const v128_t hi = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(src), base);
    error = wasm_i32x4_add(error, wasm_i32x4_dot_i16x8(lo, lo));
    error = wasm_i32x4_add(error, wasm_i32x4_dot_i16x8(hi, hi));
  }
  return sum_i32x4(error);
#else
  int error = 0;
  for (int r = y; r < y + 32; ++r) for (int c = x; c < x + 32; ++c) {
    int d = E.src[p][r][c] - value;
    error += d * d;
  }
  return error;
#endif
}


static bool constant_edges(const edges_t *edges, int n) {
  const int value = edges->above[0];
  if (edges->above[1] != value || edges->left[1] != value ||
      edges->above[n] != value || edges->left[n] != value ||
      edges->above[2 * n] != value || edges->left[2 * n] != value)
    return false;
#ifdef __wasm_simd128__
  const v128_t expected = wasm_i32x4_splat(value);
  for (int i = 1; i <= 2 * n; i += 4) {
    const v128_t above = wasm_v128_xor(wasm_v128_load(edges->above + i), expected);
    const v128_t left = wasm_v128_xor(wasm_v128_load(edges->left + i), expected);
    if (wasm_v128_any_true(wasm_v128_or(above, left))) return false;
  }
#else
  for (int i = 2; i < 2 * n; ++i)
    if (edges->above[i] != value || edges->left[i] != value) return false;
#endif
  return true;
}

// Preserve the direction filter cache and search work charges when
// several predictors are known to produce the same constant block.
template<bool SplitPreview>
static void count_constant_prediction(const edges_t *edges, int n, int mode, int delta, SplitEdgeCache *local) {
  WK(pred, 1); WK(pred_px, n * n);
  if (!is_directional(mode) || ((mode == V_PRED || mode == H_PRED) && !delta)) return;
  WK(pred_dir_px, n * n);
  if (!g_ief_on) return;
  const int angle = mode_angle[mode] + 3 * delta;
  if (angle == 90 || angle == 180) return;
  const bool above = angle < 180, left = angle > 90;
  if ((!above && !edges->hl) || (!left && !edges->ha)) return;
  if (above) dir_edge<SplitPreview>(edges, 0, left, angle - 90, n, 255, local);
  if (left) dir_edge<SplitPreview>(edges, 1, above, angle - 180, n, 255, local);
}


// Encodes the leaf block at (x,y) with size n = 4 << lvl. Returns J.
static uint8_t best_pm[2][64 * 64];   // the winning luma and chroma palette maps of the block being searched

#if defined(TINY_THREE_PRICE) && !defined(TINY_STATS) && !defined(TINY_WK_PROFILE)
// The recorded trial is also charged when DC and CfL share a transform.
struct ChromaTrialWork {
  uint64_t samples, coding, priced;
  uint32_t coefficients;

  void begin() {
    samples = sample_work;
    coding = coding_work;
    priced = tp_work;
    coefficients = prefix_rdoq_work;
  }
  void finish() {
    samples = sample_work - samples;
    coding = coding_work - coding;
    priced = tp_work - priced;
    coefficients = prefix_rdoq_work - coefficients;
  }
  void add(int n) const {
    sample_work += samples;
    coding_work += coding;
    tp_work += priced;
    prefix_rdoq_work += coefficients;
    ++transform_calls;
    if (n == 4 && E.tiny_transform_setup_cost) ++tiny_transform_calls;
  }
};
#endif

// Chroma of a block whose luma is decided and reconstructed: fills b's chroma fields, writes reconstruction and
// coefficients, returns the cost beyond the luma search's (which priced the mode bits of plain DC chroma).
#if defined(TINY_THREE_PRICE) && !defined(TINY_STATS) && !defined(TINY_WK_PROFILE)
#define CHOSEN_DC_LEVELS dc_levels
#define CHOSEN_CFL_LEVELS cfl_levels
#else
#define CHOSEN_DC_LEVELS lev_dc
#define CHOSEN_CFL_LEVELS lev_cfl
#endif
#ifdef TINY_THREE_PRICE
struct ChromaCeiling {
  float prefix, partition, incumbent;
};

static TINY_WASM_NOINLINE float eval_chroma(int x, int y, int lvl, blk_t *b,
                                           const ChromaCeiling *ceiling = nullptr) {
#else
static float eval_chroma(int x, int y, int lvl, blk_t *b) {
#endif
  const int n = 4 << lvl, lg = lvl + 2;
  uint8_t pred[64 * 64];
  // ---- chroma: DC or CfL
  float Jc = 0; int uvmode = DC_PRED, cfl_js = 0, cfl_idx = 0;
  float c_dir = 1e30f; int dir_m = 0, dir_a = 0;
#ifdef TINY_THREE_PRICE
  const auto omit_output = [&](float gain, const int *eob) {
    // Use the partition comparison's accumulation order. Preserve
    // the original work estimate for a rejected merge.
    if (ceiling && (ceiling->prefix + gain) + ceiling->partition >= ceiling->incumbent) {
      WK(itx_px, n * n * ((eob[0] != 0) + (eob[1] != 0)));
      return true;
    }
    return false;
  };
#else
  const auto omit_output = [](float, const int *) { return false; };
#endif
  if (E.mono) {   // alpha: no chroma planes (held at 128 in E.src and E.rec): nothing to search, nothing coded
    b->eob[1] = b->eob[2] = 0;
  } else {
    int16_t lev_dc[2][32 * 32]; int eob_dc[2]; int tx_dc[2];
    uint8_t rec_dc[2][4];
    float J_dc = 0;
#if defined(TINY_THREE_PRICE) && !defined(TINY_STATS) && !defined(TINY_WK_PROFILE)
    ChromaTrialWork dc_work[2];
    float dc_price[2];
    // Both modes use the same chroma transform when one CfL slope is zero.
    const int16_t *dc_levels[2] = {lev_dc[0], lev_dc[1]};
#endif
    int dc_defer = E.settings->ucs > 0 && n <= 32 && !E.grey; long ucs_dc = 0, ucs_cfl = -1;   // ultra: DC chroma coded only when CfL's prediction does not win clearly
    uint8_t pred_dc[2][32 * 32];
    if (n == 64) {
      for (int p = 1; p < 3; p++) {
        for (int sub = 0; sub < 4; sub++) {
          int sx = (sub & 1) * 32, sy = (sub >> 1) * 32;
          J_dc += (float)chroma_dc32(p, x + sx, y + sy, sub, rec_dc[p - 1]);
        }
      }
    } else {
      for (int p = 1; p < 3; p++) {
        uint8_t *dc = pred_dc[p - 1];
        predict_dc(p, x, y, n, dc);
        if (dc_defer) { eob_dc[p - 1] = 1; continue; }
#if defined(TINY_THREE_PRICE) && !defined(TINY_STATS) && !defined(TINY_WK_PROFILE)
        dc_work[p - 1].begin();
        g_nowr = 1;
        const float cost = code_plane(p, x, y, n, dc, lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7);
        g_nowr = 0;
        J_dc += cost;
        dc_work[p - 1].finish();
        dc_price[p - 1] = cost;
#else
        g_nowr = 1; J_dc += code_plane(p, x, y, n, dc, lev_dc[p - 1], &eob_dc[p - 1], &tx_dc[p - 1], DC_PRED, 0, 7); g_nowr = 0;
#endif
      }
    }
    float J_cfl = 1e30f;
    int16_t lev_cfl[2][32 * 32]; int eob_cfl[2]; int tx_cfl[2]; int alpha_sel[2] = {0, 0};
#if defined(TINY_THREE_PRICE) && !defined(TINY_STATS) && !defined(TINY_WK_PROFILE)
    const int16_t *cfl_levels[2] = {lev_cfl[0], lev_cfl[1]};
#endif
    uint8_t predictors[3][32 * 32];
    uint8_t *ppx[2], *scratch = predictors[2];
    int skip_cfl = E.settings->cs && eob_dc[0] == 0 && eob_dc[1] == 0;
    // At coarse quantization DC can round both chroma residuals to zero
    // even when reconstructed luma predicts their gradients well.
    if (skip_cfl && E.speed_choices && E.cfl_dc_trial_share > 0)
      skip_cfl = !dith(E.cfl_dc_trial_share, x, y, lvl);
    if (n <= 32 && !E.grey && !skip_cfl) {
      int16_t ac[32 * 32];
      J_cfl = 0;
      long s_dc = 0, s_cfl = 0, sxx = 0;
#ifdef __wasm_simd128__
      uint8_t packed_luma[32 * 32];
      const CflFit fit = n == 4
          ? fit_both_chroma<true>(x, y, n, pred_dc[0][0], pred_dc[1][0], packed_luma)
          : fit_both_chroma<false>(x, y, n, pred_dc[0][0], pred_dc[1][0], packed_luma);
      sxx = fit.variance;
      bool centered = false;
#else
      cfl_ac(x, y, n, ac);
#endif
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
#ifdef __wasm_simd128__
        sxy = fit.cross[p - 1];
        s0 = fit.error[p - 1];
#else
        cfl_moments(p, x, y, n, dc, ac, &sxy, &sxx, &s0);
#endif
        const int est = cfl_slope(sxy, sxx);
        const int first = clampi(est - radius, -16, 16);
        const int last = clampi(est + radius, -16, 16);
        uint8_t *best = predictors[p - 1];
#ifdef __wasm_simd128__
        if (!sxx) {
          // A constant luma block predicts DC at every alpha, including
          // when the first slope wins an exact prediction-error tie.
          WK(cfl_px, (last - first + 1) * n * n);
          WK(sad_px, (last - first + 1) * n * n);
          bestS = (int)s0;
          bestA = first;
          best = pred_dc[p - 1];
        } else {
          if (!centered && last > first) {
            materialize_centered_luma(packed_luma, n, fit.mean, ac);
            centered = true;
          }
#endif
          for (int a = first; a <= last; ++a) {
            if (!a) {   // slope zero is the DC predictor
              WK(cfl_px, n * n); WK(sad_px, n * n);
              if (s0 < bestS) { bestS = (int)s0; bestA = 0; }
              continue;
            }
#ifdef __wasm_simd128__
            const int s = centered ? cfl_predict_sse(p, x, y, n, dc, ac, a, scratch)
                : cfl_sse_with_luma_bytes(p, x, y, n, dc[0], packed_luma, fit.mean, a, scratch);
#else
            const int s = cfl_predict_sse(p, x, y, n, dc, ac, a, scratch);
#endif
            if (s < bestS) {
              bestS = s;
              bestA = a;
              uint8_t *previous = best;
              best = scratch;
              scratch = previous;
            }
          }
#ifdef __wasm_simd128__
        }
#endif
        alpha_sel[p - 1] = bestA;
        s_dc += s0;
        s_cfl += bestS;
        ppx[p - 1] = bestA ? best : pred_dc[p - 1];
      }
      ucs_dc = s_dc; ucs_cfl = s_cfl;
      if (cfl_over_limit(s_cfl, s_dc, E.settings->cg) || (!alpha_sel[0] && !alpha_sel[1])) {
        J_cfl = 1e30f;  // Joint sign (0,0) is invalid and needs no transform evaluation.
      } else {
        for (int p = 1; p < 3; p++) {
#if defined(TINY_THREE_PRICE) && !defined(TINY_STATS) && !defined(TINY_WK_PROFILE)

          if (!dc_defer && !alpha_sel[p - 1]) {
            // Replay the original logical work so the effort controller
            // makes the same decisions for later blocks.
            dc_work[p - 1].add(n);
            J_cfl += dc_price[p - 1];
            eob_cfl[p - 1] = eob_dc[p - 1];
            tx_cfl[p - 1] = tx_dc[p - 1];
            cfl_levels[p - 1] = lev_dc[p - 1];
            continue;
          }
          if (dc_defer && !alpha_sel[p - 1]) dc_work[p - 1].begin();
          g_nowr = 1;
          const float cost = code_plane(p, x, y, n, ppx[p - 1], lev_cfl[p - 1], &eob_cfl[p - 1], &tx_cfl[p - 1], DC_PRED, 0, 7);
          g_nowr = 0;
          J_cfl += cost;
          if (dc_defer && !alpha_sel[p - 1]) {
            dc_work[p - 1].finish();
            dc_price[p - 1] = cost;
          }
#else
          g_nowr = 1;
          J_cfl += code_plane(p, x, y, n, ppx[p - 1], lev_cfl[p - 1], &eob_cfl[p - 1], &tx_cfl[p - 1], DC_PRED, 0, 7);
          g_nowr = 0;
#endif
        }
        int su = alpha_sel[0] == 0 ? 0 : alpha_sel[0] < 0 ? 1 : 2, sv = alpha_sel[1] == 0 ? 0 : alpha_sel[1] < 0 ? 1 : 2;
        cfl_js = su * 3 + sv - 1;
        cfl_idx = ((abs(alpha_sel[0]) ? abs(alpha_sel[0]) - 1 : 0) << 4) | (abs(alpha_sel[1]) ? abs(alpha_sel[1]) - 1 : 0);
      }
    }
    if (dc_defer) {
      bool skip_dc = J_cfl < 1e29f && !cfl_over_limit(ucs_cfl, ucs_dc, E.settings->ucs);
#ifdef TINY_THREE_PRICE
      // Squared error does not say what a residual costs. Blurred chroma (JPEG sources) leaves DC a smooth
      // residual that a few coefficients repair, while CfL's is luma texture it copied in. DC is skipped
      // only when the chroma's own detail explains a quarter of CfL's error.
      if (skip_dc) skip_dc = chroma_detail(x, y, n) >= ucs_cfl;
#endif
      if (skip_dc) J_dc = 1e30f;
      else for (int p = 1; p < 3; p++) {
#if defined(TINY_THREE_PRICE) && !defined(TINY_STATS) && !defined(TINY_WK_PROFILE)
        if (J_cfl < 1e29f && !alpha_sel[p - 1]) {
          dc_work[p - 1].add(n);
          J_dc += dc_price[p - 1];
          eob_dc[p - 1] = eob_cfl[p - 1];
          tx_dc[p - 1] = tx_cfl[p - 1];
          dc_levels[p - 1] = lev_cfl[p - 1];
          continue;
        }
#endif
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
      edges_t edc[2];
      long bs = 0;
      for (int p = 1; p < 3; p++) bs += prediction_sse(p, x, y, n, pred_dc[p - 1]);
      long bs_dc = bs;
      // worth an RD evaluation only when a candidate cuts the DC prediction error to uvr of it, and the DC error is at least
      // g_uve per pixel (thresholds from logged candidates: see RESULTS.md)
      bs = bs_dc < (long)(E.settings->uve * 2 * n * n) ? 0 : (long)(bs_dc * E.settings->uvr);
#ifdef TINY_DEV
      if (E.settings->uvlog) bs = bs_dc * 15 / 16;
#endif
      if (bs > 0) for (int p = 1; p < 3; p++) get_edges(p, x, y, n, &edc[p - 1]);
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

#ifdef TINY_THREE_PRICE
    const float prior = (c_dc < c_cfl ? (c_dc < c_dir ? c_dc : c_dir) : (c_cfl < c_dir ? c_cfl : c_dir));
    bool optional_uv = false;
    float uv_offer = 0;
    const uint64_t uv_start = tp_work;
    if (tp_uv_palette_mode && tp_blocks.active && !E.grey && n >= 8 && n <= 16 &&
        E.settings->uvp && !b->pn[0] && E.lambda > 0) {
      // The exact decision compares finished chroma candidates at local
      // rates. This offer is only a prediction of possible savings.
      const float available = (prior - mb_dc) / (8 * E.lambda);
      if (available > E.settings->pmin / 8 &&
          (tp_uv_palette_mode == 1 || tp_uv_palette_mode == 4 ||
           tp_chroma_palette_offer.pays(available / 3, x, y, lvl))) {
        uv_offer = available / 3;
        optional_uv = true;
        ++tp_uv_palette_trials;
      }
    }
#else
    constexpr bool optional_uv = false;
#endif
    if (n >= 8 && !E.grey && (c_dc < c_cfl ? c_dc : c_cfl) - J_dc * 0 > E.lambda * E.settings->pmin &&
        (!E.settings->uvp || b->pn[0] || optional_uv) && pal_prep(1, x, y, n)) {
      static const uint8_t ks[4] = {0, 3, 5, 8}; int seen = 0;
#ifndef TINY_THREE_PRICE
      constexpr int tries = 4;
#else
      int tries = 4;
      pal_sample_t uv_cols[16]; static uint8_t uv_map[64 * 64]; int uv_m = 0; bool uv_exact = false;
      const bool ranked = E.settings->tp_palettes && !optional_uv;
      if (optional_uv) tries = 1;
      if (ranked) {
        // As for luma: the sizes are ranked by squared error and map bits, and the best alone is transformed.
        const float limit = c_dc < c_cfl ? c_dc : c_cfl;
        float best = 1e30f;
        for (int ki = 0; ki < 4; ki++) {
          pal_sample_t cols[16] = {0}; const int m = pal_build(1, ks[ki], cols);
          if (!m || (seen >> m & 1)) continue;
          seen |= 1 << m;
          pal_map_fill(1, x, y, n, cols, m);
          const float bits = E.lambda * (palette_map_bits(1, x, y, n, m) + 10 * m);
          if (bits >= best || bits >= limit) continue;
          int error = 0;
          WK(sad_px, 2 * n * n);
          for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
            const int q = E.pm[1][y + r][x + c];
            const int du = E.src[1][y + r][x + c] - cols[q], dv = E.src[2][y + r][x + c] - cols[8 + q];
            error += du * du + dv * dv;
          }
          if ((float)error + bits < best) {
            best = (float)error + bits; uv_m = m; uv_exact = !error;
            memcpy(uv_cols, cols, sizeof uv_cols);
            copy_palette_map(uv_map, n, &E.pm[1][y][x], FW, n);
          }
        }
        tries = uv_m ? 1 : 0;
      }
#endif
      for (int ki = 0; ki < tries; ki++) {
        pal_sample_t cols[16] = {0}; int m;
#ifdef TINY_THREE_PRICE
        if (ranked) {
          m = uv_m; pal_est = 0;
          memcpy(cols, uv_cols, sizeof uv_cols);
          copy_palette_map(&E.pm[1][y][x], FW, uv_map, n, n);
          pal_sample_t cache[16];
          const bool moved = smooth_palette_map(1, x, y, n, cols, m, uv_exact);
          if (moved || !uv_exact) recentre_palette(1, x, y, n, cols, m, cache, pal_cache(mi_lvl, x, y, 1, cache));
        } else
#endif
        {
          m = pal_build(1, optional_uv ? (pnu <= 8 ? 0 : 5) : ks[ki], cols, optional_uv);
          if (!m || (seen >> m & 1)) continue;
          seen |= 1 << m;
          pal_map_fill(1, x, y, n, cols, m);
        }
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

#ifdef TINY_THREE_PRICE
          else if (optional_uv && tp_uv_palette_mode >= 3) {
            memcpy(pp2[p - 1], pred, n * n);
            J += target.weight > 0 ? target.error(p, x, y, n, pred, nullptr, nullptr) :
                                    (float)prediction_sse(p, x, y, n, pred);
            J += E.lambda * sym_cost(E.cc.txb_skip[lg - 2][7], 1) * (1.0f / 256);
            tx[p - 1] = TX_DCT;
          }
#endif
          else { memcpy(pp2[p - 1], pred, n * n); g_nowr = 1; J += code_plane(p, x, y, n, pred, lev[p - 1], &eob[p - 1], &tx[p - 1], DC_PRED, 0, 7); g_nowr = 0; }
        }
        J += mode_cost;
        if (J < c_pal) {
          c_pal = J; best_pn1 = m; memcpy(best_upc, cols, 16 * sizeof(pal_sample_t));
          for (int p = 1; p < 3; p++) {
            eob_pal[p - 1] = eob[p - 1];
            if (n < 64) { if (eob[p - 1]) memcpy(lev_pal[p - 1], lev[p - 1], n * n * 2); memcpy(best_pal_pixels[p - 1], pp2[p - 1], n * n); tx_pal[p - 1] = tx[p - 1]; }
            else for (int r = 0; r < n; r++) memcpy(&best_pal_pixels[p - 1][r * n], &E.rec[p][y + r][x], n);
          }
          copy_palette_map(best_pm[1], n, &E.pm[1][y][x], FW, n);
        }
      }
    }

#ifdef TINY_THREE_PRICE
    if (optional_uv) {
      const bool won = best_pn1 && c_pal < prior;
      tp_chroma_palette_offer.learn(uv_offer, won ? (prior - c_pal) / (8 * E.lambda) : 0, uv_start);
      if (won) ++tp_uv_palette_wins;
    }
#endif
    if (best_pn1 && c_pal < c_dc && c_pal < c_cfl && c_pal < c_dir) {
      uvmode = DC_PRED; Jc = c_pal - mb_dc;   // only the incremental mode bits count
      if (omit_output(Jc, eob_pal)) return Jc;
      for (int p = 1; p < 3; p++) {
        if (n < 64) {
          recon_to(p, pred, lg, best_pal_pixels[p - 1], lev_pal[p - 1], eob_pal[p - 1], tx_pal[p - 1]);
          put_pred(p, x, y, n, pred);
          if (eob_pal[p - 1]) memcpy(qcoef(p, x, y), lev_pal[p - 1], n * n * 2);
        } else put_pred(p, x, y, n, best_pal_pixels[p - 1]);
        b->eob[p] = (int16_t)(n < 64 ? eob_pal[p - 1] : 0);
      }
      b->pn[1] = (uint8_t)best_pn1; memcpy(b->pc + 8, best_upc, 16 * sizeof(pal_sample_t));
      copy_palette_map(&E.pm[1][y][x], FW, best_pm[1], n, n);
    } else if (n < 64 && c_dir < c_dc && c_dir < c_cfl) {
      uvmode = dir_m; Jc = c_dir - mb_dc;
      if (omit_output(Jc, eob_dir)) return Jc;
      for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, pred_dir[p - 1], lev_dir[p - 1], eob_dir[p - 1], tx_dir[p - 1]);
        put_pred(p, x, y, n, pred);
        if (eob_dir[p - 1]) memcpy(qcoef(p, x, y), lev_dir[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_dir[p - 1];
      }
    } else if (n < 64 && c_cfl < c_dc) {
      uvmode = UV_CFL; Jc = c_cfl - mb_dc;
      if (omit_output(Jc, eob_cfl)) return Jc;
      for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, ppx[p - 1], CHOSEN_CFL_LEVELS[p - 1], eob_cfl[p - 1], tx_cfl[p - 1]);
        put_pred(p, x, y, n, pred);
        if (eob_cfl[p - 1]) memcpy(qcoef(p, x, y), CHOSEN_CFL_LEVELS[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_cfl[p - 1];
      }
    } else {
      Jc = J_dc;
      if (omit_output(Jc, eob_dc)) return Jc;
      if (n == 64) for (int p = 1; p < 3; p++) {
        for (int r = 0; r < n; r++) for (int c = 0; c < 2; c++)
          memset(&E.rec[p][y + r][x + 32 * c], rec_dc[p - 1][r / 32 * 2 + c], 32);
        b->eob[p] = 0;
      }
      else for (int p = 1; p < 3; p++) {
        recon_to(p, pred, lg, pred_dc[p - 1], CHOSEN_DC_LEVELS[p - 1], eob_dc[p - 1], tx_dc[p - 1]);
          put_pred(p, x, y, n, pred);
        if (eob_dc[p - 1]) memcpy(qcoef(p, x, y), CHOSEN_DC_LEVELS[p - 1], n * n * 2);
        b->eob[p] = (int16_t)eob_dc[p - 1];
      }
    }
  }
  b->uvmode = (uint8_t)uvmode; b->cfl_js = (uint8_t)cfl_js; b->cfl_idx = (uint8_t)cfl_idx; b->uad = (int8_t)(is_directional(uvmode) ? dir_a : 0);
  return Jc;
}
#undef CHOSEN_DC_LEVELS
#undef CHOSEN_CFL_LEVELS

#if defined(TINY_THREE_PRICE) && defined(__wasm_simd128__)
template<int Size>
static inline void transform_quadrants(int x, int y, const uint8_t *pred,
                                       int &top, int &bottom, int &left, int &right) {
  constexpr int half = Size / 2;
  const auto accum = [&](int start) {
    auto lo = wasm_i32x4_splat(0), hi = lo;
    for (int r = start; r < start + half; ++r) {
      const auto load = [](const uint8_t *row) {
        if constexpr (Size == 8) return wasm_v128_load64_zero(row);
        return wasm_v128_load(row);
      };
      const auto source = load(&E.src[0][y + r][x]), prediction = load(pred + r * Size);
      const auto dl = wasm_i16x8_sub(wasm_u16x8_extend_low_u8x16(source), wasm_u16x8_extend_low_u8x16(prediction));
      lo = wasm_i32x4_add(lo, wasm_i32x4_dot_i16x8(dl, dl));
      if constexpr (Size == 16) {
        const auto dh = wasm_i16x8_sub(wasm_u16x8_extend_high_u8x16(source), wasm_u16x8_extend_high_u8x16(prediction));
        hi = wasm_i32x4_add(hi, wasm_i32x4_dot_i16x8(dh, dh));
      }
    }
    if constexpr (Size == 16)
      return wasm_i32x4_add(wasm_i32x4_shuffle(lo, hi, 0, 4, 1, 5), wasm_i32x4_shuffle(lo, hi, 2, 6, 3, 7));
    return wasm_i32x4_add(wasm_i32x4_shuffle(lo, lo, 0, 2, 0, 2), wasm_i32x4_shuffle(lo, lo, 1, 3, 1, 3));
  };
  const auto upper = accum(0), lower = accum(half);
  // For 16x16, each side has two lanes. For 8x8 the second pair
  // duplicates the first and only the first pair is needed.
  if constexpr (Size == 16) {
    top = sum_i32x4(upper);
    bottom = sum_i32x4(lower);
    const auto both = wasm_i32x4_add(upper, lower);
    left = wasm_i32x4_extract_lane(both, 0) + wasm_i32x4_extract_lane(both, 2);
    right = wasm_i32x4_extract_lane(both, 1) + wasm_i32x4_extract_lane(both, 3);
  } else {
    top = wasm_i32x4_extract_lane(upper, 0) + wasm_i32x4_extract_lane(upper, 1);
    bottom = wasm_i32x4_extract_lane(lower, 0) + wasm_i32x4_extract_lane(lower, 1);
    const auto both = wasm_i32x4_add(upper, lower);
    left = wasm_i32x4_extract_lane(both, 0);
    right = wasm_i32x4_extract_lane(both, 1);
  }
}
#endif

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
#ifdef __wasm_simd128__
    const auto energy = gradient_sums<true>(x, y, n);
    if (energy.exact()) { gxx = energy.xx; gyy = energy.yy; gxy = energy.xy; }
    else   // Preserve the original accumulation order if a prefix can round.
#endif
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
  PlainModeCost plain_mode_cost(x, y, n);
  const bool flat = constant_edges(&edy, n);
  if (flat) {
    // Every mode produces the corner value, including filtered directions.
    memset(pred, edy.above[0], n * n);
    const int sad = sad_pred(x, y, n, pred);
    for (int m = 0; m < 13; ++m) {
      if (!dir_ok[m]) continue;
      count_constant_prediction(&edy, n, m, 0);
      cand[nc].sad = sad; cand[nc].mode = m; cand[nc].ad = 0; ++nc;
    }
    WK(sad_px, (nc - 1) * n * n);
  } else for (int m = 0; m < 13; m++) {
    if (!dir_ok[m]) continue;
#ifdef __wasm_simd128__
    if (m == SMOOTH_PRED && n >= 8) {
      int scores[4] = {};
      score_smooth_paeth(&edy, x, y, n, cpred + m, scores);
      for (int i = 0; i < 4; ++i) { cand[nc].sad = scores[i]; cand[nc].mode = m + i; cand[nc].ad = 0; ++nc; }
      break;
    }
#endif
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
  // Scoring a 32x32 transform already reconstructs it to measure pixel error.
  uint8_t one32[32 * 32], other32[32 * 32];
  uint8_t *measured = n == 32 ? one32 : nullptr;
  uint8_t *winning32 = other32;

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
    const uint8_t *selected_prediction = flat ? pred : cpred[m];
    if (n >= 8 && is_directional(m)
#ifdef TINY_CPP_FEEDBACK
        && !cheap_policy()
#endif
    ) {
      if (flat) {
        for (int a = -3; a <= 3; ++a) if (a) count_constant_prediction(&edy, n, m, a);
        WK(sad_px, 6 * n * n);
      }
      int bs = cand[pick].sad;
      if (!flat) {
        // Keep the winning prediction in its buffer while the other
        // buffer receives the next angle.
        uint8_t *scratch = apred;
        for (int a = -3; a <= 3; ++a) if (a) {
          predict_e(&edy, n, m, a, scratch);
          const int sad = sad_pred(x, y, n, scratch);
          if (sad < bs) {
            bs = sad;
            ad = a;
            selected_prediction = scratch;
            scratch = scratch == apred ? pred : apred;
          }
        }
      }
    }
    float J;
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    if (n == 64) {                                  // 64x64 blocks are prediction only
      J = (float)prediction_sse(0, x, y, n, selected_prediction);
    } else {
      g_norec = 1; J = code_plane(0, x, y, n, selected_prediction, lev, &eob, &tx, m, E.settings->ts ? 0 : 1, 0, measured); g_norec = 0;
    }
    const int mb = plain_mode_cost.price(m, ad);
    J += E.lambda * mb * (1.0f / 256);
    if (J < bestY) {
      bestY = J; bestb.ymode = m; bestb.ad = ad; eob_y = eob; ytx = tx;
      if (measured && eob) {
        uint8_t *swap = winning32;
        winning32 = measured;
        measured = swap;
      }
      memcpy(bpred, selected_prediction, (size_t)n * n);
      if (n < 64 && eob) memcpy(q_y, lev, n * n * 2);
    }
#ifdef TINY_CPP_FEEDBACK
    if (extra) break;
#endif
  }
  if (E.settings->ts && n < 64 && ilog2(n) <= E.settings->ilg && bestY < 1e29f) {      // second stage: identity transform for the winning mode
    int16_t lev[32 * 32]; int eob = 0, tx = 0;
    g_norec = 1; float J = code_plane(0, x, y, n, bpred, lev, &eob, &tx, bestb.ymode, 2, 0, measured); g_norec = 0;
    J += E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
    if (J < bestY) {
      bestY = J; eob_y = eob; ytx = tx;
      if (measured && eob) {
        uint8_t *swap = winning32;
        winning32 = measured;
        measured = swap;
      }
      if (eob) memcpy(q_y, lev, n * n * 2);
    }
  }
#ifdef TINY_THREE_PRICE
  // The winner's transform type. An intra residual grows away from the edge it was predicted from, which an
  // ADST along that axis follows and a DCT does not. The mode search tries the DCT (or the mode's own type);
  // here the residual's energy in the halves near and far from the edges picks one alternative.
  if (tp_blocks.active && (n == 8 || n == 16) && bestY < 1e29f && eob_y) {
    PricedTrial &trial = tp_type_trial[n == 16];
    const float offered = bestY / (8 * E.lambda);
    if (trial.pays(offered / 2, x, y, lvl)) {
      const uint64_t start = tp_work;
      const float before = bestY;
      int top, bottom, left, right;
      WK(sad_px, n * n);
#ifdef __wasm_simd128__
      if (n == 8) transform_quadrants<8>(x, y, bpred, top, bottom, left, right);
      else transform_quadrants<16>(x, y, bpred, top, bottom, left, right);
#else
      const int h2 = n >> 1; int e[2][2] = {{0, 0}, {0, 0}};
      for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
        const int d = E.src[0][y + r][x + c] - bpred[r * n + c];
        e[r >= h2][c >= h2] += d * d;
      }
      top = e[0][0] + e[0][1]; bottom = e[1][0] + e[1][1];
      left = e[0][0] + e[1][0]; right = e[0][1] + e[1][1];
#endif
      const bool v = bottom > top, hz = right > left;
      const int type = v && hz ? TX_ADST_ADST : v ? TX_ADST_DCT : hz ? TX_DCT_ADST : TX_DCT;
      if (type != ytx) {
        int16_t lev[32 * 32]; int eob = 0, tx = 0;
        g_ftx = type; g_norec = 1; float J = code_plane(0, x, y, n, bpred, lev, &eob, &tx, bestb.ymode, 0, 0); g_norec = 0; g_ftx = -1;
        J += E.lambda * plain_mode_cost.price(bestb.ymode, bestb.ad) * (1.0f / 256);
        if (J < bestY) {
          bestY = J; eob_y = eob; ytx = tx;
          if (eob) memcpy(q_y, lev, n * n * 2);
        }
        trial.learn(offered, (before - bestY) / (8 * E.lambda), start);
      }
    }
  }
#endif
  // ---- 8x8 luma as four 4x4 transform blocks (tx_depth 1): each predicted from the reconstruction of the previous ones
  int best_txsp = 0, eob4_b[4] = {0}, tt4_b[4] = {0};
  const int sub = n >> 1;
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
#ifdef TINY_THREE_PRICE
  const bool split16 = n == 16 && tp_blocks.active && bestY < 1e29f && tp_split_trial.pays(bestY / (16 * E.lambda), x, y, lvl);
  const float unsplit = bestY; const uint64_t split_start = tp_work;
#else
  constexpr bool split16 = false;
#endif
  if (g_txsel && (n == 8 || split16) && bestY < 1e29f
#ifdef TINY_CPP_FEEDBACK
      && !cheap_partition
#endif
      && (split16 || !E.speed_choices || transform_split_enabled(E.settings->txs, g_photo)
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
        (split16 || split_probe || E.child_transform_search == ChildTransformSearch::BestMode) ? 1 :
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
      SplitModeSad mode_sad(e4, x, y);
      int os[13], om[13];
      for (int m = 0; m < 13; m++) { os[m] = mode_sad.score(m, 0); om[m] = m; }
      for (int k2 = 0; k2 < 13 && ns < txk; k2++) {
        int bi = k2; for (int i = k2 + 1; i < 13; i++) if (os[i] < os[bi]) bi = i;
        int t = os[bi]; os[bi] = os[k2]; os[k2] = t; t = om[bi]; om[bi] = om[k2]; om[k2] = t;
        int m = om[k2], ad = 0;
        if (E.settings->txa && is_directional(m)) { int bs = os[k2]; for (int a = -3; a <= 3; a++) if (a) { int s = mode_sad.score(m, a); if (s < bs) { bs = s; ad = a; } } }
        if (m == sm[0] && ad == sa[0]) continue;
        sm[ns] = m; sa[ns++] = ad;
      }
    }
    for (int ci = 0; ci < ns; ci++) {
#ifdef TINY_CPP_FEEDBACK
      if (ci && E.reserve_candidates && !candidate_affordable(2200)) break;
#endif
      int m = sm[ci], ad = sa[ci];
      const float mode_cost = E.lambda * plain_mode_cost.price(m, ad, 1) * (1.0f / 256);
      float J = 0; int16_t lv4[256]; int e4[4], t4[4], cul[4];
      int i = 0;
      for (; i < 4; i++) {
        // The remaining transforms cannot reduce a candidate's cost.
        if (E.lambda >= 0 && J + mode_cost >= bestY) break;
        int sx = x + (i & 1) * sub, sy = y + (i >> 1) * sub;
        uint8_t p4[64]; predict(0, sx, sy, sub, m, ad, p4);
        int top = i & 2 ? cul[i - 2] : ext_a, left = i & 1 ? cul[i - 1] : ext_l;
        J += code_plane(0, sx, sy, sub, p4, lv4 + sub * sub * i, &e4[i], &t4[i], m, split16 ? 0 : 1, txb_skip_ctx4[top][left]);   // writes E.rec (needed by the next 4x4)
        // The last transform has no following neighbour in this split.
        if (i < 3) {
          const int16_t *levels = lv4 + sub * sub * i;
          const uint16_t *scan = scan_tab[lvl - 1];
          int sum = 0;
          for (int j = 0; j < e4[i] && sum < 4; ++j) sum += abs(levels[scan[j]]);
          cul[i] = sum > 4 ? 4 : sum;
        }
      }
      if (i != 4) continue;
      J += mode_cost;
      if (J < bestY) {
        bestY = J; bestb.ymode = m; bestb.ad = ad; best_txsp = 1;
        eob_y = e4[0] | e4[1] | e4[2] | e4[3]; ytx = TX_DCT;
        for (int i = 0; i < 4; i++) { eob4_b[i] = e4[i]; tt4_b[i] = t4[i]; }
        if (eob_y) memcpy(q_y, lv4, n * n * 2);
        for (int r = 0; r < n; r++) memcpy(&rec_y[r * n], &E.rec[0][y + r][x], n);
      }
    }
    g_eox = -1;
#ifdef TINY_THREE_PRICE
    if (split16) tp_split_trial.learn(unsplit / (8 * E.lambda), (unsplit - bestY) / (8 * E.lambda), split_start);
#endif
  }
  // ---- luma palette candidates (DC_PRED only)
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
    int sw_m = 0; float sw_est = 0; pal_sample_t sw_cols[8];   // the screen winner, reused below
#ifndef TINY_THREE_PRICE
    static uint8_t sw_map[32 * 32];
#else
    static uint8_t sw_map[64 * 64];
    static PaletteSizes sizes; pal_sample_t cache[16]; int cached = 0; bool sw_exact = false;
    if (E.settings->tp_palettes && pnu > 1 && (pnu <= 8 || pnu <= palette_cap)) {
      // Every size, ranked by squared error and exact map bits: the residual only moves cost from one to the
      // other, so the order holds and the transform trial is needed for the best alone.
      sizes.prepare();
      cached = pal_cache(mi_lvl, x, y, 0, cache);
      float best = 1e30f;
      nks = 0;
      const auto rank = [&](int m) {                  // false when no larger size can win
        pal_sample_t cols[24] = {0};
        const int error = sizes.build(x, y, n, m, best, E.settings->pit, cache, m == pnu ? 0 : cached, cols);
        if ((float)error >= best) return true;
        const float bits = E.lambda * (palette_map_bits(0, x, y, n, m) + 4 * m), cost = (float)error + bits;
        // More colours cost more map bits: once those alone lose, so does every larger size.
        if (bits >= best || bits >= bestY) return false;
        if (cost < best) {
          best = cost; sw_m = m; sw_est = 0; only = 0; nks = 1;
          sw_exact = !error;
          memcpy(sw_cols, cols, 8 * sizeof(pal_sample_t));
          copy_palette_map(sw_map, n, &E.pm[0][y][x], FW, n);
        }
        return true;
      };
      float limit = 4 * bestY;
      if (pnu <= 8) {                                 // the exact palette bounds what fewer colours may cost
        rank(pnu);
        if (limit > 2 * best) limit = 2 * best;
      }
      const int most = pnu <= 8 ? pnu - 1 : 8;
      for (int m = sizes.merge(limit); m <= most && rank(m); ++m) {}
    } else
#endif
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
#ifdef TINY_THREE_PRICE
        if (E.settings->tp_palettes) {
          const bool moved = smooth_palette_map(0, x, y, n, cols, m, sw_exact);
          if (moved || !sw_exact) recentre_palette(0, x, y, n, cols, m, cache, cached);
        }
#endif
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
      else { g_nowr = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, DC_PRED, 1, 0, measured); g_nowr = 0; }
      J += mode_cost;
      if (J < bestY) {
        bestY = J; bestb.ymode = DC_PRED; bestb.ad = 0; eob_y = eob; ytx = tx;
        if (measured && eob) {
          uint8_t *swap = winning32;
          winning32 = measured;
          measured = swap;
        }
        best_pn0 = m; memcpy(best_pc, cols, 8 * sizeof(pal_sample_t)); best_txsp = 0;
        memcpy(bpred, pred, n * n);
        copy_palette_map(best_pm[0], n, &E.pm[0][y][x], FW, n);
        if (n < 64 && eob) memcpy(q_y, lev, n * n * 2);
      }
    }
    if (best_pn0) copy_palette_map(&E.pm[0][y][x], FW, best_pm[0], n, n);
  }
  // An unsplit candidate does not feed another prediction until it wins.
  if (n == 64) put_pred(0, x, y, n, bpred);
  else {
    if (measured && eob_y && !best_txsp) {
      // This reconstruction was already calculated to score the winner.
      // Preserve the work estimate used to price the existing search.
      WK(itx_px, n * n);
      put_pred(0, x, y, n, winning32);
    } else if (best_txsp) {
      put_pred(0, x, y, n, rec_y);
    } else {
      put_pred(0, x, y, n, bpred);
      if (eob_y)
        dequant_recon(q_y, eob_y, lg, ytx, E.dcq, E.acq, &E.rec[0][y][x], FW);
    }
  }
  // The chosen EOB is authoritative, so an empty result needs no storage.
  if (n < 64 && eob_y) memcpy(qy, q_y, n * n * 2);
  b->pn[0] = (uint8_t)best_pn0; b->pn[1] = 0; memcpy(b->pc, best_pc, 8 * sizeof(pal_sample_t));
  b->ymode = bestb.ymode; b->ad = bestb.ad; b->eob[0] = (int16_t)eob_y; b->txtype = (uint8_t)ytx;
  b->txsp = (uint8_t)best_txsp; for (int i = 0; i < 4; i++) { b->eob4[i] = (int16_t)eob4_b[i]; b->tt4[i] = (uint8_t)tt4_b[i]; }
#ifdef TINY_THREE_PRICE
  // The 16x16 merge reads this cost only for palette-free 8x8 luma leaves.
  if (n == 8 && tp_blocks.active && g_txsel && !E.mono && !b->pn[0]) {
    b->luma_cost = bestY - E.lambda * plain_mode_cost.price(b->ymode, b->ad, b->txsp) * (1.0f / 256);
  }
#endif
  const float Jc = eval_chroma(x, y, lvl, b);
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
  set_mi(x, y, n, b->skip, b->ymode, b->txsp ? n >> 1 : n);
  return bestJ;
}
