// ================================================================ lossless (alpha) coding
// libaom's 4x4 Walsh-Hadamard pair (av1_fwht4x4_c / av1_highbd_iwht4x4_16_add_c); levels = coefficient / 4.
#ifdef __wasm_simd128__
// Each pass grows the magnitude by at most 5x. The 10-bit bound of
// 25 * 1023 fits in signed 16-bit lanes.
static inline void wht_butterfly(v128_t *a, v128_t *b, v128_t *c, v128_t *d) {
  const v128_t sum = wasm_i16x8_add(*a, *b), diff = wasm_i16x8_sub(*d, *c);
  const v128_t e = wasm_i16x8_shr(wasm_i16x8_sub(sum, diff), 1);
  const v128_t out_b = wasm_i16x8_sub(e, *b), out_c = wasm_i16x8_sub(e, *c);
  *a = wasm_i16x8_sub(sum, out_c);
  *b = out_c;
  *c = wasm_i16x8_add(diff, out_b);
  *d = out_b;
}

static inline void fwht4_vectors(v128_t a, v128_t b, v128_t c, v128_t d, int16_t *lev) {
  wht_butterfly(&a, &b, &c, &d);

  const v128_t ab = wasm_i16x8_shuffle(a, b, 0, 8, 1, 9, 2, 10, 3, 11);
  const v128_t cd = wasm_i16x8_shuffle(c, d, 0, 8, 1, 9, 2, 10, 3, 11);
  a = wasm_i16x8_shuffle(ab, cd, 0, 1, 8, 9, 0, 1, 8, 9);
  b = wasm_i16x8_shuffle(ab, cd, 2, 3, 10, 11, 2, 3, 10, 11);
  c = wasm_i16x8_shuffle(ab, cd, 4, 5, 12, 13, 4, 5, 12, 13);
  d = wasm_i16x8_shuffle(ab, cd, 6, 7, 14, 15, 6, 7, 14, 15);
  wht_butterfly(&a, &b, &c, &d);
  wasm_v128_store(lev, wasm_i64x2_shuffle(a, b, 0, 2));
  wasm_v128_store(lev + 8, wasm_i64x2_shuffle(c, d, 0, 2));
}
#else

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
#endif

#ifdef __wasm_simd128__
template<typename Sample>
static inline v128_t load_lossless_row4(const Sample *row) {
  return sizeof(Sample) == 1 ? wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(row))
                             : wasm_v128_load64_zero(row);
}
#endif

template<typename Sample>
static inline void residual_wht4(const Sample (*src)[FW], int x, const Sample *pred, int16_t *levels) {
#ifdef __wasm_simd128__
  v128_t delta[4];
  for (int r = 0; r < 4; r++) {
    const v128_t samples = load_lossless_row4(src[r] + x);
    const v128_t prediction = load_lossless_row4(pred + r * 4);
    delta[r] = wasm_i16x8_sub(samples, prediction);
  }
  fwht4_vectors(delta[0], delta[1], delta[2], delta[3], levels);
#else
  int delta[16];
  for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++)
    delta[r * 4 + c] = src[r][x + c] - pred[r * 4 + c];
  fwht4(delta, levels);
#endif
}

// Build a lossless palette residual directly from four rows of map indices.
template<typename Sample>
static inline int palette_wht4(const Sample (*source)[FW], int uv, int x, int y,
                               const pal_sample_t *colors, int16_t *levels) {
#ifdef __wasm_simd128__
  const v128_t table = sizeof(pal_sample_t) == 1 ? wasm_v128_load64_zero(colors) : wasm_v128_load(colors);
  v128_t delta[4];
  v128_t nonzero = wasm_i32x4_splat(0);
  for (int r = 0; r < 4; r++) {
    const v128_t index = wasm_v128_load32_zero(&E.pm[uv][y + r][x]);
    v128_t prediction;
    if (sizeof(pal_sample_t) == 1) {
      prediction = wasm_u16x8_extend_low_u8x16(wasm_i8x16_swizzle(table, index));
    } else {
      // Expand each index i to byte offsets 2*i and 2*i+1 for the 16-bit lookup.
      const v128_t pairs = wasm_u16x8_extend_low_u8x16(index);
      const v128_t bytes = wasm_v128_or(wasm_i16x8_mul(pairs, wasm_i16x8_splat(0x0202)),
                                        wasm_i16x8_splat(0x0100));
      prediction = wasm_i8x16_swizzle(table, bytes);
    }
    const v128_t samples = load_lossless_row4(&source[y + r][x]);
    delta[r] = wasm_i16x8_sub(samples, prediction);
    nonzero = wasm_v128_or(nonzero, delta[r]);
  }
  if (!wasm_i64x2_extract_lane(nonzero, 0)) {
    memset(levels, 0, 16 * sizeof(*levels));
    return 0;
  }
  fwht4_vectors(delta[0], delta[1], delta[2], delta[3], levels);
#else
  int delta[16], nonzero = 0;
  for (int r = 0; r < 4; r++) {
    const Sample *row = &source[y + r][x];
    const uint8_t *index = &E.pm[uv][y + r][x];
    for (int c = 0; c < 4; c++) {
      delta[r * 4 + c] = row[c] - colors[index[c]];
      nonzero |= delta[r * 4 + c];
    }
  }
  if (!nonzero) {
    memset(levels, 0, 16 * sizeof(*levels));
    return 0;
  }
  fwht4(delta, levels);
#endif
  return 1;
}

// The byte narrowing preserves zero versus nonzero. A mask of the
// reordered lanes then identifies the last nonzero scan position.
static inline int wht_eob(const int16_t *levels) {
#ifdef __wasm_simd128__
  const v128_t packed = wasm_i8x16_narrow_i16x8(wasm_v128_load(levels), wasm_v128_load(levels + 8));
  const v128_t ordered = wasm_i8x16_swizzle(packed, wasm_v128_load(scan4_bytes));
  const unsigned mask = wasm_i8x16_bitmask(wasm_i8x16_ne(ordered, wasm_i8x16_splat(0)));
  return mask ? 32 - __builtin_clz(mask) : 0;
#else
  for (int c = 15; c >= 0; c--) if (levels[scan_tab[0][c]]) return c + 1;
  return 0;
#endif
}

// Each nonzero magnitude contributes 2 + floor(log2(magnitude)) before scaling.
static inline int wht_trial_estimate(const int16_t *levels) {
#ifdef __wasm_simd128__
  const v128_t lo = wasm_i16x8_abs(wasm_v128_load(levels));
  const v128_t hi = wasm_i16x8_abs(wasm_v128_load(levels + 8));
  const v128_t nibble = wasm_i8x16_splat(15);
  // Estimate each absolute level from its highest nonzero nibble.
  const v128_t log2_nibble = wasm_i8x16_make(0, 2, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 5, 5, 5, 5);
  const v128_t low = wasm_i8x16_shuffle(lo, hi, 0, 2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30);
  const v128_t high = wasm_i8x16_shuffle(lo, hi, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31);
  const v128_t high_byte = wasm_i8x16_ne(high, wasm_i8x16_splat(0));
  const v128_t byte = wasm_v128_bitselect(high, low, high_byte);
  const v128_t high_bits = wasm_u8x16_shr(byte, 4);
  const v128_t high_nibble = wasm_i8x16_ne(high_bits, wasm_i8x16_splat(0));
  const v128_t index = wasm_v128_bitselect(high_bits, wasm_v128_and(byte, nibble), high_nibble);
  v128_t bits = wasm_i8x16_swizzle(log2_nibble, index);
  bits = wasm_i8x16_add(bits, wasm_v128_and(high_byte, wasm_i8x16_splat(8)));
  bits = wasm_i8x16_add(bits, wasm_v128_and(high_nibble, wasm_i8x16_splat(4)));
  const v128_t pairs = wasm_u16x8_extadd_pairwise_u8x16(bits);
  const v128_t sums = wasm_u32x4_extadd_pairwise_u16x8(pairs);
  return 512 * sum_i32x4(sums);
#else
  int bits = 0;
  for (int i = 0; i < 16; ++i) {
    const int v = abs(levels[i]);
    if (v) bits += 33 - __builtin_clz((unsigned)v);
  }
  return 512 * bits;
#endif
}

// Filter intra prediction of a 4x4 block (spec 7.11.2.3): two 4x2 patches per row pair, each pixel a 7-tap filter of
// the patch's top-left, four above and two left neighbours (libaom av1_filter_intra_taps).
static const int8_t fi_taps[5][8][7] = {
  {{-6, 10, 0, 0, 0, 12, 0}, {-5, 2, 10, 0, 0, 9, 0}, {-3, 1, 1, 10, 0, 7, 0}, {-3, 1, 1, 2, 10, 5, 0}, {-4, 6, 0, 0, 0, 2, 12}, {-3, 2, 6, 0, 0, 2, 9}, {-3, 2, 2, 6, 0, 2, 7}, {-3, 1, 2, 2, 6, 3, 5}},
  {{-10, 16, 0, 0, 0, 10, 0}, {-6, 0, 16, 0, 0, 6, 0}, {-4, 0, 0, 16, 0, 4, 0}, {-2, 0, 0, 0, 16, 2, 0}, {-10, 16, 0, 0, 0, 0, 10}, {-6, 0, 16, 0, 0, 0, 6}, {-4, 0, 0, 16, 0, 0, 4}, {-2, 0, 0, 0, 16, 0, 2}},
  {{-8, 8, 0, 0, 0, 16, 0}, {-8, 0, 8, 0, 0, 16, 0}, {-8, 0, 0, 8, 0, 16, 0}, {-8, 0, 0, 0, 8, 16, 0}, {-4, 4, 0, 0, 0, 0, 16}, {-4, 0, 4, 0, 0, 0, 16}, {-4, 0, 0, 4, 0, 0, 16}, {-4, 0, 0, 0, 4, 0, 16}},
  {{-2, 8, 0, 0, 0, 10, 0}, {-1, 3, 8, 0, 0, 6, 0}, {-1, 2, 3, 8, 0, 4, 0}, {0, 1, 2, 3, 8, 2, 0}, {-1, 4, 0, 0, 0, 3, 10}, {-1, 3, 4, 0, 0, 4, 6}, {-1, 2, 3, 4, 0, 4, 4}, {-1, 2, 2, 3, 4, 3, 3}},
  {{-12, 14, 0, 0, 0, 14, 0}, {-10, 0, 14, 0, 0, 12, 0}, {-9, 0, 0, 14, 0, 11, 0}, {-8, 0, 0, 0, 14, 10, 0}, {-10, 12, 0, 0, 0, 0, 14}, {-9, 1, 12, 0, 0, 0, 12}, {-8, 0, 0, 12, 0, 1, 11}, {-7, 0, 0, 1, 12, 1, 9}}};
// Filter intra tries the first g_fik entries of a ranked list: Paeth, DC, then V/H/D157 (filter modes 1/2/3) in the order
// they win after the best regular mode on hillshade alpha.
static const uint8_t fi_ord[13][3] = {{3, 2, 1}, {1, 3, 2}, {2, 3, 1}, {2, 1, 3}, {3, 1, 2}, {1, 3, 2}, {3, 2, 1},
                                      {2, 3, 1}, {1, 2, 3}, {3, 1, 2}, {2, 3, 1}, {1, 3, 2}, {2, 1, 3}};
// Largest step between neighbouring pixels of the 4x4 block at (x, y) with its above row and left column.
template<typename Sample>
static int fi_step(const edges_t *e, const Sample (*source)[FW], int x, int y) {
  int g[5][5], mx = 0;
  for (int r = 0; r < 5; r++) for (int c = 0; c < 5; c++) g[r][c] = r == 0 ? e->above[c] : c == 0 ? e->left[r] : source[y + r - 1][x + c - 1];
  for (int r = 0; r < 5; r++) for (int c = 0; c < 5; c++) {
    if (c < 4) { int d = abs(g[r][c + 1] - g[r][c]); if (d > mx) mx = d; }
    if (r < 4) { int d = abs(g[r + 1][c] - g[r][c]); if (d > mx) mx = d; }
  }
  return mx;
}
template<typename Sample>
static void fi_pred(const edges_t *ed, int fm, int max_sample, Sample *dst) {
  static int16_t tt[5][7][8]; static int init;   // taps transposed so the 8 outputs of a patch vectorise
  if (!init) { for (int m = 0; m < 5; m++) for (int i = 0; i < 7; i++) for (int o = 0; o < 8; o++) tt[m][i][o] = fi_taps[m][o][i]; init = 1; }
  int p[7] = {ed->above[0], ed->above[1], ed->above[2], ed->above[3], ed->above[4], ed->left[1], ed->left[2]};
  for (int h = 0; h < 2; h++) {
    int16_t s[8] = {0};
    for (int i = 0; i < 7; i++) for (int o = 0; o < 8; o++) s[o] += tt[fm][i][o] * p[i];
    for (int o = 0; o < 8; o++) { int v = (s[o] + 8) >> 4; dst[h * 8 + o] = v < 0 ? 0 : v > max_sample ? max_sample : v; }   // == Round2Signed after the clamp
    p[0] = ed->left[2]; for (int i = 0; i < 4; i++) p[1 + i] = dst[4 + i]; p[5] = ed->left[3]; p[6] = ed->left[4];
  }
}

// A flat plane needs no palette if its reconstructed edges already
// predict the same DC value for every 4x4 transform in this block.
template<typename Sample>
static int ll_flat_uv_dc(int x, int y, int n, int midpoint, const Sample (*recon)[FH][FW]) {
  for (int p = 1; p < 3; p++) {
    const int value = pu[0][p - 1];
    if (!x && !y && value != midpoint) return 0;
    if (y) for (int c = 0; c < n; c++)
      if (recon[p][y - 1][x + c] != value) return 0;
    if (x) for (int r = 0; r < n; r++)
      if (recon[p][y + r][x - 1] != value) return 0;
  }
  return 1;
}

// Palette trials keep one contiguous coefficient block per 4x4 transform.
static TINY_WASM_NOINLINE void commit_palette_levels(int plane, int x, int y, int n, const int16_t *levels) {
  const int units = n / 4;
  if (levels) {
    for (int r = 0; r < units; ++r) for (int c = 0; c < units; ++c) {
      memcpy(qcoef(plane, x + c * 4, y + r * 4), levels, 16 * sizeof(*levels));
      levels += 16;
    }
  } else {
    // An aligned square is contiguous in Morton order.
    memset(qcoef(plane, x, y), 0, (size_t)n * n * sizeof(*levels));
  }
}

// Lossless chroma for a luma palette block larger than 4x4. Use DC when
// it predicts both planes exactly, otherwise search joint U/V palettes.
// Return chroma cost in 1/256-bit units and set *exact for zero residual;
// return a negative cost when no candidate is available.
template<typename Sample>
static int ll_uv_pal(int x, int y, int n, int midpoint, blk_t *t, int *exact,
                     const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  int nu = pal_prep(1, x, y, n), u = n >> 2;
  if (nu < 1) return -1;
  if (nu == 1 && ll_flat_uv_dc(x, y, n, midpoint, recon)) {
    for (int p = 1; p < 3; p++) {
      commit_palette_levels(p, x, y, n, NULL);
      if (source != recon)
        for (int r = 0; r < n; r++)
          memcpy(&recon[p][y + r][x], &source[p][y + r][x], n * sizeof(Sample));
    }
    *exact = 1;
    return t->skip ? 0 : 2 * u * u * sym_cost(E.cc.txb_skip[0][10], 1);
  }
  static uint8_t bmap[64 * 64]; static int16_t blv[2][64 * 64], lv[2][64 * 64];
  int best = 1 << 30, bex = 0, bm = 0; pal_sample_t bcols[16] = {0};
  // Luma and both prediction modes are fixed. Only the UV palette changes.
  const cdf_t *uv_palette_mode = E.mc.pal_uv_mode[t->pn[0] > 0];
  const int flag_delta = sym_cost(uv_palette_mode, 1) - sym_cost(uv_palette_mode, 0);
  const int bctx = 2 * (ilog2(n) - 3);
  pal_sample_t cache[16];
  const int nc = pal_cache(mi_lvl, x, y, 1, cache);
  static const uint8_t ks[8] = {0, 2, 3, 4, 5, 6, 7, 8};
  for (int kv = 0; kv < 16; kv++) {
    const int ki = kv >> 1, var = kv & 1;
    if (var && (!E.settings->llcsc || !ks[ki] || !nc)) continue;
    if (nu == 1 && ki) break;
    if (nu > 1 && (ks[ki] == 0 ? nu > 8 : nu <= ks[ki])) continue;
    pal_sample_t cols[16] = {0};
    int m = pal_build(1, ks[ki], cols);
    if (!m) continue;
    if (var) {
      // swap U for a cached U nearby (V has no cache); keep pairs sorted by U and distinct
      bool changed = false;
      for (int q = 0; q < m; q++) {
        int bd = E.settings->llcsc + 1, bc = -1;
        for (int i = 0; i < nc; i++) { const int d = abs((int)cache[i] - (int)cols[q]); if (d < bd) { bd = d; bc = i; } }
        if (bc >= 0 && cache[bc] != cols[q]) { cols[q] = cache[bc]; changed = true; }
      }
      if (!changed) continue;
      for (int i = 1; i < m; i++) {
        const pal_sample_t u0 = cols[i], v0 = cols[8 + i]; int j = i - 1;
        while (j >= 0 && (cols[j] > u0 || (cols[j] == u0 && cols[8 + j] > v0))) { cols[j + 1] = cols[j]; cols[9 + j] = cols[8 + j]; j--; }
        cols[j + 1] = u0; cols[9 + j] = v0;
      }
      int w = 1;
      for (int i = 1; i < m; i++) if (cols[i] != cols[w - 1] || cols[8 + i] != cols[7 + w]) { cols[w] = cols[i]; cols[8 + w] = cols[8 + i]; w++; }
      m = w;
      if (m < 2) continue;
    }
    pal_map_fill(1, x, y, n, cols, m);
    sink_t rate = {0, flag_delta};
    pal_uv_entries(&rate, bctx, cache, nc, cols, m);
    pal_map(&rate, 1, x, y, n, m);
    int bits = rate.cost, ex = 1;
    if (ks[ki] == 0) {
      // The exact palette contains every source pair, so all WHTs are zero.
      bits += 2 * u * u * 64;
    } else {
      for (int p = 1; p < 3 && bits < best; p++) {
        for (int r4 = 0; r4 < u && bits < best; r4++) for (int c4 = 0; c4 < u && bits < best; c4++) {
          int16_t *l = lv[p - 1] + (r4 * u + c4) * 16;
          if (!palette_wht4(source[p], 1, x + c4 * 4, y + r4 * 4, cols + (p - 1) * 8, l)) {
            bits += 64;   // ~ a quarter bit for the all-zero flag
            continue;
          }
          ex = 0;
          int eob = wht_eob(l);
          sink_t ks2 = {0, 0}; code_txb(&ks2, p, 2, l, eob, TX_DCT, DC_PRED, 10, 0); bits += ks2.cost;
        }
      }
    }
    if (bits < best) {
      best = bits; bex = ex; bm = m; memcpy(bcols, cols, 16 * sizeof(pal_sample_t));
      copy_palette_map(bmap, n, &E.pm[1][y][x], FW, n);
      if (!ex) for (int p = 0; p < 2; ++p)
        memcpy(blv[p], lv[p], (size_t)n * n * sizeof(int16_t));
    }
  }
  if (!bm) return -1;
  t->uvmode = DC_PRED; t->pn[1] = (uint8_t)bm; memcpy(t->pc + 8, bcols, 16 * sizeof(pal_sample_t));
  copy_palette_map(&E.pm[1][y][x], FW, bmap, n, n);
  for (int p = 1; p < 3; p++) {
    commit_palette_levels(p, x, y, n, bex ? NULL : blv[p - 1]);
    if (source != recon)
      for (int r = 0; r < n; r++)
        memcpy(&recon[p][y + r][x], &source[p][y + r][x], n * sizeof(Sample));
  }
  *exact = bex;
  return best;
}

typedef struct {
  int16_t levels[16];
  int alpha, bits, eob;
} cfl_trial_t;

// Only trial generation needs sample-width-specific arithmetic.
#ifdef TINY_WIDE_LOSSLESS
TINY_WASM_NOINLINE
#endif
static int select_lossless_cfl(const cfl_trial_t trials[2][5], const int count[2], const int cheapest[2],
                               int joint, int cfl_mode_rate, int best, int *mode, blk_t *block,
                               int16_t levels[2][16], int eob[2]) {
  // The joint sign symbol changes the cost of both magnitude symbols.
  // Charge those bits before choosing the pair of lossless predictors.
  const int u_begin = joint ? 0 : cheapest[0], u_end = joint ? count[0] : cheapest[0] + 1;
  const int v_begin = joint ? 0 : cheapest[1], v_end = joint ? count[1] : cheapest[1] + 1;
  for (int i = u_begin; i < u_end; ++i) {
    const int u_rate = cfl_mode_rate + trials[0][i].bits;
    if (u_rate + trials[1][cheapest[1]].bits >= best) continue;
    for (int j = v_begin; j < v_end; ++j) {
      const cfl_trial_t *u = &trials[0][i], *v = &trials[1][j];
      const int au = u->alpha, av = v->alpha;
      if (!au && !av) continue;
      int rate = u_rate + v->bits;
      if (rate >= best) continue;
      const int su = au == 0 ? 0 : au < 0 ? 1 : 2, sv = av == 0 ? 0 : av < 0 ? 1 : 2;
      const int js = su * 3 + sv - 1;
      const int idx = ((au ? abs(au) - 1 : 0) << 4) | (av ? abs(av) - 1 : 0);
      sink_t k = {0, 0};
      cfl_alpha_symbols(&k, js, idx);
      rate += k.cost;
      if (rate < best) {
        best = rate;
        *mode = UV_CFL;
        memcpy(levels[0], u->levels, sizeof levels[0]);
        memcpy(levels[1], v->levels, sizeof levels[1]);
        eob[0] = u->eob;
        eob[1] = v->eob;
        block->cfl_js = (uint8_t)js;
        block->cfl_idx = (uint8_t)idx;
      }
    }
  }
  return best;
}

// Lossless colour: chroma mode of a 4x4 block (13 intra modes, one 4x4 WHT per plane). Writes levels, eob, uvmode and
// the reconstruction; returns the chroma bits beyond those of DC chroma in mode_bits(t) (1/256 units).

template<typename Sample>
static int ll_uv4(int x, int y, int midpoint, blk_t *b,
                  const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  edges_t ed[2];
  const int uv_filter = g_ief_on && edge_filter_type(E.mi_uvmode, x, y);
  get_prediction_edges(recon[1], x, y, 4, midpoint, uv_filter, &ed[0]);
  get_prediction_edges(recon[2], x, y, 4, midpoint, uv_filter, &ed[1]);
  // At 4x4, ordinary UV modes only change the UV mode symbol.
  const cdf_t *uv_modes = E.mc.uv[1][b->ymode];
  const int dc_mode_cost = sym_cost(uv_modes, DC_PRED);
  int best = 1 << 30, bm = DC_PRED;
  int16_t lv[2][16], blv[2][16]; int beob[2] = {0, 0};
  const int search_cfl = E.settings->llcfl;
  struct {
    Sample color;
    int16_t levels[16];
    int eob, cost;
  } dc[2];
  for (int m = 0; m < 13; m++) {
    int bits = sym_cost(uv_modes, m) - dc_mode_cost, eob[2];
    for (int p = 1; p < 3 && bits < best; p++) {
      Sample pred[16];
      predict_intra(&ed[p - 1], 4, m, 0, midpoint, g_ief_on, pred);
      // Other intra modes can produce the exact same samples as DC.
      // The lossless coefficient syntax is independent of the intra mode.
      int same_dc = 0;
      if (m != DC_PRED) {
#ifdef __wasm_simd128__
        const v128_t dc_value = sizeof(Sample) == 1 ? wasm_i8x16_splat(dc[p - 1].color)
                                                     : wasm_i16x8_splat(dc[p - 1].color);
        v128_t delta = wasm_v128_xor(wasm_v128_load(pred), dc_value);
        if (sizeof(Sample) == 2)
          delta = wasm_v128_or(delta, wasm_v128_xor(wasm_v128_load(pred + 8), dc_value));
        same_dc = !wasm_v128_any_true(delta);
#else
        same_dc = 1;
        for (int i = 0; i < 16; ++i) same_dc &= pred[i] == dc[p - 1].color;
#endif
      }
      if (same_dc) {
        memcpy(lv[p - 1], dc[p - 1].levels, sizeof dc[p - 1].levels);
        bits += dc[p - 1].cost;
        eob[p - 1] = dc[p - 1].eob;
        continue;
      }
      residual_wht4(source[p] + y, x, pred, lv[p - 1]);
      int e = wht_eob(lv[p - 1]);
      sink_t k = {0, 0};
      code_txb(&k, p, 2, lv[p - 1], e, TX_DCT, m, 7, 0);
      bits += k.cost;
      eob[p - 1] = e;
      if (m == DC_PRED) {
        dc[p - 1].color = pred[0];
        memcpy(dc[p - 1].levels, lv[p - 1], sizeof dc[p - 1].levels);
        dc[p - 1].eob = e;
        dc[p - 1].cost = k.cost;
      }
    }
    if (bits < best) { best = bits; bm = m; memcpy(blv, lv, sizeof lv); beob[0] = eob[0]; beob[1] = eob[1]; }
  }
  if (search_cfl) {
    cfl_trial_t trials[2][5];
    int count[2] = {0, 0}, cheapest[2] = {0, 0};
#ifdef TINY_WIDE_LOSSLESS
    const bool joint = explicit_lossless_search;
#else
    const bool joint = false;
#endif
    int16_t ac[16];
    cfl_ac_samples(recon[0], x, y, 4, ac);
#ifdef __wasm_simd128__
    const v128_t ac_top = wasm_v128_load(ac), ac_bottom = wasm_v128_load(ac + 8);
    // Both moments fit in signed 32 bits for 10-bit samples.
    const int sxx = sum_i32x4(wasm_i32x4_add(wasm_i32x4_dot_i16x8(ac_top, ac_top),
                                             wasm_i32x4_dot_i16x8(ac_bottom, ac_bottom)));
#else
    int sxx = 0;
    for (int i = 0; i < 16; i++) sxx += ac[i] * ac[i];
#endif
    for (int p = 1; p < 3; ++p) {
      const int uv = p - 1;
      Sample base[16], pred[16];
      fill_prediction(base, 16, dc[uv].color);
      int est = 0;
      if (sxx) {
#ifdef __wasm_simd128__
        const v128_t top = wasm_i64x2_shuffle(load_lossless_row4(source[p][y] + x),
                                               load_lossless_row4(source[p][y + 1] + x), 0, 2);
        const v128_t bottom = wasm_i64x2_shuffle(load_lossless_row4(source[p][y + 2] + x),
                                                  load_lossless_row4(source[p][y + 3] + x), 0, 2);
        const v128_t dc_value = wasm_i16x8_splat(dc[uv].color);
        const int sxy = sum_i32x4(wasm_i32x4_add(
            wasm_i32x4_dot_i16x8(wasm_i16x8_sub(top, dc_value), ac_top),
            wasm_i32x4_dot_i16x8(wasm_i16x8_sub(bottom, dc_value), ac_bottom)));
#else
        int sxy = 0;
        for (int i = 0; i < 16; ++i)
          sxy += (source[p][y + i / 4][x + i % 4] - dc[uv].color) * ac[i];
#endif
        const int rounding = sxy >= 0 ? sxx / 2 : -sxx / 2;
        const int slope = sizeof(Sample) == 1 ? (sxy * 64 + rounding) / sxx :
            (int)(((int64_t)sxy * 64 + rounding) / sxx);
        est = clampi(slope, -16, 16);
      }
      const int candidates[] = {est - 1, est, est + 1, 8, 0};
      for (int j = 0; j < (joint ? 5 : 4); ++j) {
        const int alpha = candidates[j];
        if (alpha < -16 || alpha > 16 || (j >= 3 && abs(alpha - est) <= 1)) continue;
        cfl_trial_t *trial = &trials[uv][count[uv]];
        trial->alpha = alpha;
        if (alpha && sxx) {
          cfl_predict_samples(base, ac, 4, alpha, 2 * midpoint - 1, pred);
          residual_wht4(source[p] + y, x, pred, trial->levels);
          trial->eob = wht_eob(trial->levels);
          sink_t k = {0, 0};
          code_txb(&k, p, 2, trial->levels, trial->eob, TX_DCT, UV_CFL, 7, 0);
          trial->bits = k.cost;
        } else {
          memcpy(trial->levels, dc[uv].levels, sizeof trial->levels);
          trial->eob = dc[uv].eob;
          trial->bits = dc[uv].cost;
        }
        if (trial->bits < trials[uv][cheapest[uv]].bits) cheapest[uv] = count[uv];
        ++count[uv];
      }
    }

    const int cfl_mode_rate = sym_cost(uv_modes, UV_CFL) - dc_mode_cost;
    best = select_lossless_cfl(trials, count, cheapest, joint, cfl_mode_rate,
                               best, &bm, b, blv, beob);
  }
  b->uvmode = (uint8_t)bm;
  for (int p = 1; p < 3; p++) {
    memcpy(qcoef(p, x, y), blv[p - 1], 32); b->eob[p] = (int16_t)beob[p - 1];
    if (source != recon)
      for (int r = 0; r < 4; r++) memcpy(&recon[p][y + r][x], &source[p][y + r][x], 4 * sizeof(Sample));
  }
  return best;
}

#ifdef TINY_WIDE_LOSSLESS
TINY_WASM_NOINLINE TINY_WASM_SIZE
#endif
static float choose_lossless_luma_mode(int x, int y, blk_t *b, const int16_t levs[18][16],
                                       const int est[18], const int mb[18], int ord[18], int nc,
                                       int skip_delta) {
  float bestJ = 1e30f;
  int nm = nc;
  const int mode_trials = BLOCK_COUNT(llt, x, y, 0);
  if (mode_trials > 0 && mode_trials < nc) {
    for (int i = 0; i < mode_trials; i++) for (int j = i + 1; j < nc; j++) if (est[ord[j]] < est[ord[i]]) { int t = ord[i]; ord[i] = ord[j]; ord[j] = t; }
    nm = mode_trials;
  }
  for (int i = 0; i < nm; i++) {
    int m = ord[i];
    if (est[m] == (1 << 30)) continue;
    const int16_t *lev = levs[m];
    int eob = wht_eob(lev);
    sink_t k = {0, 0};
    int ym = m < 13 ? m : DC_PRED, fi = m < 13 ? 0 : m - 12;
    code_txb(&k, 0, 2, lev, eob, TX_DCT, ym, 0, 0);
    const int header = mb[m] + (eob ? 0 : skip_delta);
    float J = E.lambda * (k.cost + header) * (1.0f / 256);
    if (J < bestJ) { bestJ = J; b->ymode = (uint8_t)ym; b->fi = (uint8_t)fi; b->eob[0] = (int16_t)eob; b->skip = eob == 0; memcpy(qcoef(0, x, y), lev, 32); }
  }
  return bestJ;
}

template<typename Sample>
static float ll_block4(int x, int y, int midpoint, blk_t *b,
                       const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  // 4x4 intra: all 13 modes. With g_llt > 0 only the g_llt modes with the smallest estimate (mode bits + ~2 bits per
  // significant level bit) are costed exactly.
  Sample pred[16];
  edges_t ed;
  get_prediction_edges(recon[0], x, y, 4, midpoint, g_ief_on && edge_filter_type(E.mi_ymode, x, y), &ed);
  int nc = 13;
  if (g_fion) {   // filter intra (13..17: DC_PRED with filter mode 0..4) only on smooth blocks: no step >= g_fis among the pixels and edges
    int mx = fi_step(&ed, source[0], x, y);
    if (mx > 0 && mx < E.settings->fis) nc = 18;   // flat blocks: every mode already predicts exactly
  }
  int16_t levs[18][16]; int est[18], mb[18], ord[18], fmask = 31;
  // The 4x4 lossless header has no palette, angle delta or transform split.
  // Its neighboring modes and skip context are shared by every trial.
  const int x4 = x >> 2, y4 = y >> 2;
  const int am = y4 ? E.mi_ymode[y4 - 1][x4] : DC_PRED;
  const int lm = x4 ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
  const int sc = (y4 ? E.mi_skip[y4 - 1][x4] : 0) + (x4 ? E.mi_skip[y4][x4 - 1] : 0);
  const cdf_t *y_modes = E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]];
  const int skip_cost = sym_cost(E.mc.skip[sc], 0);
  const int skip_delta = sym_cost(E.mc.skip[sc], 1) - skip_cost;
  for (int m = 0; m < 13; m++) {
    mb[m] = skip_cost + sym_cost(y_modes, m);
    if (!E.mono) mb[m] += sym_cost(E.mc.uv[1][m], DC_PRED);
  }
  if (g_fion) mb[DC_PRED] += sym_cost(E.fi_cdf[0], 0);
  // Flat block (pixels and every edge sample the predictors read equal): all modes predict it exactly, so only the
  // mode bits differ (80-94 % of the 4x4 calls on most alpha layers).
  int v0 = source[0][y][x], flat = 1;
  for (int i = 0; i < 9 && flat; i++) flat = ed.above[i] == v0 && (i == 0 || ed.left[i] == v0);
  for (int r = 0; r < 4 && flat; r++) for (int c = 0; c < 4; c++) if (source[0][y + r][x + c] != v0) { flat = 0; break; }
  if (flat) {
    nc = 13; memset(levs, 0, sizeof levs[0] * 13);
    for (int m = 0; m < 13; m++) { est[m] = mb[m]; ord[m] = m; }
  }
  int gskip = 0;   // gradient-direction gate (g_gdr: ratio x10, 0 off): skip the H family on vertical-ish blocks and vice versa
  if (!flat && E.settings->gdr) {
    int gx = 0, gy = 0;
    for (int r = 0; r < 4; r++) for (int c = 0; c < 4; c++) { int v = source[0][y + r][x + c];
      gx += abs(v - (c ? source[0][y + r][x + c - 1] : ed.left[r + 1])); gy += abs(v - (r ? source[0][y + r - 1][x + c] : ed.above[c + 1])); }
    if ((gx + 1) * 10 > E.settings->gdr * (gy + 1)) gskip = 1 << H_PRED | 1 << D157_PRED | 1 << D203_PRED | 1 << SMOOTH_V_PRED;
    else if ((gy + 1) * 10 > E.settings->gdr * (gx + 1)) gskip = 1 << V_PRED | 1 << D113_PRED | 1 << D67_PRED | 1 << SMOOTH_H_PRED;
  }
  if (!flat)
  for (int m = 0; m < nc; m++) {
    if (m < 13 && (gskip >> m & 1)) { est[m] = 1 << 30; mb[m] = 0; ord[m] = m; continue; }
    if (m == 13) {
      int z = 0, br = 0; for (int q = 0; q < 13 && !z; q++) { z = est[q] == mb[q]; if (est[q] < est[br]) br = q; }
      if (z) { nc = 13; break; }
      const int filter_trials = BLOCK_COUNT(fik, x, y, 0);
      fmask = filter_trials >= 2 ? 17 : 16; for (int i = 0; i < filter_trials - 2; i++) fmask |= 1 << fi_ord[br][i];
    }
    if (m >= 13 && !(fmask >> (m - 13) & 1)) { est[m] = 1 << 30; ord[m] = m; continue; }
    if (m < 13) predict_intra(&ed, 4, m, 0, midpoint, g_ief_on, pred); else fi_pred(&ed, m - 13, 2 * midpoint - 1, pred);
    residual_wht4(source[0] + y, x, pred, levs[m]);
    if (m >= 13) mb[m] = mb[DC_PRED] - sym_cost(E.fi_cdf[0], 0) + sym_cost(E.fi_cdf[0], 1) + sym_cost(E.fim_cdf, m - 13);
    const int e = wht_trial_estimate(levs[m]);
    est[m] = mb[m] + e; ord[m] = m;
  }
  float bestJ = choose_lossless_luma_mode(x, y, b, levs, est, mb, ord, nc, skip_delta);
  // CfL predicts chroma from this block's reconstructed luma, which is exact.
  if (source != recon)
    for (int r = 0; r < 4; r++) memcpy(&recon[0][y + r][x], &source[0][y + r][x], 4 * sizeof(Sample));
  const int joint = E.settings->lljc;
  if (!E.mono && joint > 1) {
    // The chroma mode symbol is coded in the luma mode's context: try the
    // cheapest luma modes together with their best chroma modes.
    int cm[18], cn = 0; float cj[18];
    for (int m = 0; m < nc; m++) {
      if (est[m] == (1 << 30)) continue;
      const int eob = wht_eob(levs[m]), ym = m < 13 ? m : DC_PRED;
      sink_t k = {0, 0};
      code_txb(&k, 0, 2, levs[m], eob, TX_DCT, ym, 0, 0);
      const float J = E.lambda * (k.cost + mb[m] + (eob ? 0 : skip_delta)) * (1.0f / 256);
      int i = cn < joint ? cn++ : joint;
      if (i == joint) { if (J >= cj[joint - 1]) continue; i = joint - 1; }
      while (i > 0 && cj[i - 1] > J) { cj[i] = cj[i - 1]; cm[i] = cm[i - 1]; --i; }
      cj[i] = J; cm[i] = m;
    }
    float best = 1e30f; int bmode = cm[0];
    for (int i = 0; i < cn; i++) {
      if (cj[i] >= best) break;
      b->ymode = (uint8_t)(cm[i] < 13 ? cm[i] : DC_PRED);
      const float J = cj[i] + E.lambda * ll_uv4(x, y, midpoint, b, source, recon) * (1.0f / 256);
      if (J < best) { best = J; bmode = cm[i]; }
    }
    const int eob = wht_eob(levs[bmode]);
    b->ymode = (uint8_t)(bmode < 13 ? bmode : DC_PRED); b->fi = (uint8_t)(bmode < 13 ? 0 : bmode - 12);
    b->eob[0] = (int16_t)eob; memcpy(qcoef(0, x, y), levs[bmode], 32);
    ll_uv4(x, y, midpoint, b, source, recon);
    bestJ = best; b->skip = b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0;
  } else
  if (!E.mono) { bestJ += E.lambda * ll_uv4(x, y, midpoint, b, source, recon) * (1.0f / 256); b->skip = b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0; }
  set_mi(x, y, 4, b->skip, b->ymode, 4);
  set_uvmi(x, y, 4, b->uvmode);
  return bestJ;
}

// Lossless intra blocks of 8x8 to 32x32: one luma mode (with an angle delta) and one chroma mode for the block's
// 4x4 WHT blocks, each predicted in raster order from the exact source (spec transform_block / BlockDecoded).
template<typename Sample>
static void ll_tx_edges(const Sample (*plane)[FW], int bx, int by, int n, int sx, int sy, int midpoint, edges_t *ed) {
  const int c = (sx - bx) >> 2, r = (sy - by) >> 2, u = n >> 2;
  const int ha = sy > 0, hl = sx > 0;
  const int fallback_above = hl ? plane[sy][sx - 1] : midpoint - 1;
  const int fallback_left = ha ? plane[sy - 1][sx] : midpoint + 1;
  ed->ha = ha; ed->hl = hl;
  for (int i = 0; i < 4; i++) {
    ed->above[1 + i] = ha ? plane[sy - 1][sx + i] : fallback_above;
    ed->left[1 + i] = hl ? plane[sy + i][sx - 1] : fallback_left;
  }
  ed->above[0] = ed->left[0] = (ha && hl) ? plane[sy - 1][sx - 1] : ha ? fallback_left : hl ? fallback_above : midpoint;
  // above right: the row above the block follows the block order; inside, earlier rows are complete; right of the block not yet
  const int har = ha && (r == 0 ? decoded(sx + 4, sy - 1, bx, by) : c + 1 < u);
  // below left: left of the block follows the block order; inside, later rows are not decoded yet
  const int hbl = hl && (c == 0 ? (r + 1 < u ? decoded(sx - 1, sy + 4, bx, by) : decoded(sx - 1, sy + 4, bx, by)) : 0);
  ed->gen = ++g_egen; ed->ft = 0;
  for (int i = 4; i < 8; i++) {
    ed->above[1 + i] = har ? plane[sy - 1][sx + i] : ed->above[4];
    ed->left[1 + i] = hbl ? plane[sy + i][sx - 1] : ed->left[4];
  }
}
struct ll8_cand { int16_t lev[3][64][16]; };
template<typename Sample>
static int ll8_levels(int p, int x, int y, int n, int midpoint, int mode, int ad, int fi,
                      const Sample (*source)[FH][FW], int16_t (*lev)[16]) {
  int est = 0;
  const int u = n >> 2;
  for (int i = 0; i < u * u; i++) {
    const int sx = x + (i % u) * 4, sy = y + (i / u) * 4;
    edges_t ed; Sample pred[16];
    ll_tx_edges(source[p], x, y, n, sx, sy, midpoint, &ed);
    if (fi) fi_pred(&ed, fi - 1, 2 * midpoint - 1, pred); else predict_intra(&ed, 4, mode, ad, midpoint, 0, pred);
    residual_wht4(source[p] + sy, sx, pred, lev[i]);
    est += wht_trial_estimate(lev[i]);
  }
  return est;
}
static int ll8_exact(int p, int n, int mode, const int16_t (*lev)[16]) {
  const int u = n >> 2;
  uint8_t ca[8] = {0}, cl[8] = {0};
  int bits = 0;
  for (int i = 0; i < u * u; i++) {
    const int c = i % u, r = i / u, eob = wht_eob(lev[i]);
    sink_t k = {0, 0};
    const int sctx = p ? 10 + (ca[c] != 0) + (cl[r] != 0) : txb_skip_ctx4[ca[c] > 4 ? 4 : ca[c]][cl[r] > 4 ? 4 : cl[r]];
    const int cul = code_txb(&k, p, 2, lev[i], eob, TX_DCT, mode, sctx, 0);
    ca[c] = cl[r] = (uint8_t)(p ? cul : (cul & 7));
    bits += k.cost;
  }
  return bits;
}
static uint8_t pal_saved_map[64 * 64];
static int16_t pal_saved_lev[2][64 * 64];
// Chroma intra for a block of 4x4 WHT blocks: one UV mode (and angle delta) for both planes. Returns the UV mode symbol,
// angle delta and coefficient bits; levels go to lev[1], lev[2].
template<typename Sample>
static int ll_uv_intra(int x, int y, int n, int midpoint, int ymode, const Sample (*source)[FH][FW],
                       uint8_t *uvmode, int8_t *uad, int16_t (*lev)[64][16]) {
  enum { NC = 61 };
  static int16_t cand[NC][2][64][16];
  const int u = n >> 2;
  const size_t plane_bytes = (size_t)u * u * 16 * sizeof(int16_t);
  const cdf_t *uv_modes = E.mc.uv[n == 4][ymode];
  int cm[NC], ca[NC], est[NC], order[NC], un = 0;
  for (int pass = 0; pass < 2; pass++) {
    int dirs[8], nd = 0;
    if (pass) {
      int ord8[8], no = 0;
      for (int c = 0; c < un; c++) if (is_directional(cm[c])) ord8[no++] = c;
      for (int i = 0; i < no; i++) for (int j = i + 1; j < no; j++) if (est[ord8[j]] < est[ord8[i]]) { int t = ord8[i]; ord8[i] = ord8[j]; ord8[j] = t; }
      nd = E.settings->ll8d < no ? E.settings->ll8d : no;
      for (int i = 0; i < nd; i++) dirs[i] = cm[ord8[i]];
    }
    for (int m = 0; m < 13; m++) for (int ad = -3; ad <= 3; ad++) {
      if (pass ? !ad : ad) continue;
      if (ad) { int hit = 0; for (int i = 0; i < nd; i++) hit |= dirs[i] == m; if (!hit) continue; }
      cm[un] = m; ca[un] = ad;
      est[un] = sym_cost(uv_modes, m) + (is_directional(m) ? sym_cost(E.mc.angle_delta[m - 1], ad + 3) : 0) +
                ll8_levels(1, x, y, n, midpoint, m, ad, 0, source, cand[un][0]) +
                ll8_levels(2, x, y, n, midpoint, m, ad, 0, source, cand[un][1]);
      order[un] = un; un++;
    }
  }
  const int k = E.settings->ll8k < un ? E.settings->ll8k : un;
  for (int i = 0; i < k; i++) for (int j = i + 1; j < un; j++) if (est[order[j]] < est[order[i]]) { int t = order[i]; order[i] = order[j]; order[j] = t; }
  int best = 1 << 30, bu = 0;
  for (int i = 0; i < k; i++) {
    const int c = order[i];
    const int bits = sym_cost(uv_modes, cm[c]) + (is_directional(cm[c]) ? sym_cost(E.mc.angle_delta[cm[c] - 1], ca[c] + 3) : 0) +
                     ll8_exact(1, n, cm[c], cand[c][0]) + ll8_exact(2, n, cm[c], cand[c][1]);
    if (bits < best) { best = bits; bu = c; }
  }
  *uvmode = (uint8_t)cm[bu]; *uad = (int8_t)ca[bu];
  memcpy(lev[1], cand[bu][0], plane_bytes);
  memcpy(lev[2], cand[bu][1], plane_bytes);
  return ll8_exact(1, n, cm[bu], lev[1]) + ll8_exact(2, n, cm[bu], lev[2]);
}
template<typename Sample>
static float ll_intra8(int x, int y, int lvl, int midpoint, float bound, const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  enum { NC = 66 };
  static ll8_cand cand[NC];
  static int16_t best_lev[3][64][16];
  const int n = 4 << lvl, u = n >> 2, units = u * u;
  const size_t plane_bytes = (size_t)units * 16 * sizeof(int16_t);
  int cm[NC], ca[NC], cf[NC], est[NC], nc = 0;
  const int x4 = x >> 2, y4 = y >> 2;
  const int am = y4 ? E.mi_ymode[y4 - 1][x4] : DC_PRED, lm = x4 ? E.mi_ymode[y4][x4 - 1] : DC_PRED;
  const cdf_t *y_modes = E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]];
  const cdf_t *fi_use = E.fi_cdf[n == 8 ? 1 : n == 16 ? 2 : 3];
  // base modes, then the angle deltas of the best few directional modes
  for (int pass = 0; pass < 2; pass++) {
    int dirs[8], nd = 0;
    if (pass) {
      int ord8[8], no = 0;
      for (int c = 0; c < nc; c++) if (is_directional(cm[c])) ord8[no++] = c;
      for (int i = 0; i < no; i++) for (int j = i + 1; j < no; j++) if (est[ord8[j]] < est[ord8[i]]) { int t = ord8[i]; ord8[i] = ord8[j]; ord8[j] = t; }
      nd = E.settings->ll8d < no ? E.settings->ll8d : no;
      for (int i = 0; i < nd; i++) dirs[i] = cm[ord8[i]];
    }
    for (int m = 0; m < 13; m++) for (int ad = -3; ad <= 3; ad++) {
      if (pass ? !ad : ad) continue;
      if (ad) { int hit = 0; for (int i = 0; i < nd; i++) hit |= dirs[i] == m; if (!hit) continue; }
      cm[nc] = m; ca[nc] = ad; cf[nc] = 0;
      est[nc] = sym_cost(y_modes, m) + (is_directional(m) ? sym_cost(E.mc.angle_delta[m - 1], ad + 3) : 0) +
                ll8_levels(0, x, y, n, midpoint, m, ad, 0, source, cand[nc].lev[0]);
      nc++;
    }
  }
  if (g_fion && n <= 32) for (int f = 1; f <= 5; f++) {
    cm[nc] = DC_PRED; ca[nc] = 0; cf[nc] = f;
    est[nc] = sym_cost(y_modes, DC_PRED) + sym_cost(fi_use, 1) + sym_cost(E.fim_cdf, f - 1) +
              ll8_levels(0, x, y, n, midpoint, DC_PRED, 0, f, source, cand[nc].lev[0]);
    nc++;
  }
  int order[NC]; for (int i = 0; i < nc; i++) order[i] = i;
  const int k = E.settings->ll8k < nc ? E.settings->ll8k : nc;
  for (int i = 0; i < k; i++) for (int j = i + 1; j < nc; j++) if (est[order[j]] < est[order[i]]) { int t = order[i]; order[i] = order[j]; order[j] = t; }
  int by = -1, bybits = 1 << 30;
  for (int i = 0; i < k; i++) {
    const int c = order[i];
    const int head = sym_cost(y_modes, cm[c]) + (is_directional(cm[c]) ? sym_cost(E.mc.angle_delta[cm[c] - 1], ca[c] + 3) : 0) +
                     (cf[c] ? sym_cost(fi_use, 1) + sym_cost(E.fim_cdf, cf[c] - 1) : 0);
    const int bits = head + ll8_exact(0, n, cm[c], cand[c].lev[0]);
    if (bits < bybits) { bybits = bits; by = c; }
  }
  if (E.lambda * bybits * (1.0f / 256) >= bound) return 1e30f;
  blk_t t = {0};
  t.lvl = (uint8_t)lvl; t.ymode = (uint8_t)cm[by]; t.ad = (int8_t)ca[by]; t.fi = (uint8_t)cf[by]; t.uvmode = DC_PRED;
  memcpy(best_lev[0], cand[by].lev[0], plane_bytes);
  int uvbits = 0;
  bool pal_restore_needed = false;
  if (!E.mono) {
    uvbits = ll_uv_intra(x, y, n, midpoint, t.ymode, source, &t.uvmode, &t.uad, best_lev);
    if (E.settings->llmix & 2) {
      // a chroma palette under the luma mode: ll_uv_pal commits maps and levels, so keep the committed block's state
      uint8_t *saved_map = pal_saved_map; int16_t (*saved_lev)[64 * 64] = pal_saved_lev;
      copy_palette_map(saved_map, n, &E.pm[1][y][x], FW, n);
      for (int p = 1; p < 3; p++) memcpy(saved_lev[p - 1], qcoef(p, x, y), (size_t)n * n * sizeof(int16_t));
      blk_t tp = t; int ex = 0;
      const int cb = ll_uv_pal(x, y, n, midpoint, &tp, &ex, source, recon);
      bool use_palette = false;
      if (cb >= 0) {
        blk_t ti = t;
        const int intra_total = mode_bits(x, y, n, &ti) + uvbits;
        tp.uvmode = DC_PRED; tp.uad = 0;
        blk_t tz = tp; tz.pn[1] = 0;
        const int palette_total = mode_bits(x, y, n, &tz) + cb;
        use_palette = palette_total < intra_total;
        if (use_palette) {
          t = tp;
          for (int p = 1; p < 3; p++) for (int i = 0; i < units; i++)
            memcpy(best_lev[p][i], qcoef(p, x + (i % u) * 4, y + (i / u) * 4), 32);
          uvbits = 0;
          for (int p = 1; p < 3; p++) uvbits += ll8_exact(p, n, DC_PRED, best_lev[p]);
          // the palette map and colour bits are part of mode_bits below
        }
      }
      if (!use_palette) {
        copy_palette_map(&E.pm[1][y][x], FW, saved_map, n, n);
        for (int p = 1; p < 3; p++) memcpy(qcoef(p, x, y), saved_lev[p - 1], (size_t)n * n * sizeof(int16_t));
      }
      pal_restore_needed = use_palette;
    }
  }
  int any = 0;
  for (int p = 0; p < (E.mono ? 1 : 3); p++) for (int i = 0; i < units; i++) any |= wht_eob(best_lev[p][i]) != 0;
  t.skip = !any;
  const int coef = t.skip ? 0 : ll8_exact(0, n, t.ymode, best_lev[0]) + uvbits;
  const float J = E.lambda * (mode_bits(x, y, n, &t) + coef) * (1.0f / 256);
  if (J >= bound) {
    if (pal_restore_needed) {
      copy_palette_map(&E.pm[1][y][x], FW, pal_saved_map, n, n);
      for (int p = 1; p < 3; p++) memcpy(qcoef(p, x, y), pal_saved_lev[p - 1], (size_t)n * n * sizeof(int16_t));
    }
    return 1e30f;
  }
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  *b = t;
  for (int p = 0; p < (E.mono ? 1 : 3); p++) {
    for (int i = 0; i < units; i++) memcpy(qcoef(p, x + (i % u) * 4, y + (i / u) * 4), best_lev[p][i], 32);
    if ((const void *)source != (const void *)recon)
      for (int r = 0; r < n; r++) memcpy(&recon[p][y + r][x], &source[p][y + r][x], n * sizeof(Sample));
  }
  set_mi(x, y, n, t.skip, t.ymode, n);
  set_uvmi(x, y, n, t.uvmode);
  return J;
}

// Lossless leaves use intra prediction at 4x4 and palettes at larger sizes.
// A palette can predict all samples exactly or use 4x4 residuals for the differences.
template<typename Sample>
static TINY_WASM_SIZE float eval_ll_palette(int x, int y, int lvl, int midpoint,
                             const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  WK(ll_px, (4 << lvl) * (4 << lvl));
  int n = 4 << lvl;
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  memset(b, 0, sizeof *b);
  b->lvl = (uint8_t)lvl;
  if (lvl > 0) {
    const int patience = BLOCK_COUNT(llk, x, y, lvl);
    // Palette blocks: the palette is the prediction and exact 4x4 WHT residuals (raster order) fix the pixels it misses,
    // so antialiased alpha (a few dominant levels plus edge ramps) costs a 2..8 entry palette and small residuals.
    // Candidates: the exact palette (<= 8 distinct values, no residual) and k-means palettes of k = 2..min(8, nu - 1) on
    // blocks up to 16x16 (g_llm; larger ones gain 0.2%), stopping after g_llk sizes that do not improve the best.
    int nu = pal_prep(0, x, y, n), km = E.settings->llr && lvl <= E.settings->llm;
    if (km && E.settings->lld) {      // smooth ramps (no step between neighbours, e.g. hillshade): intra prediction wins, skip k-means
      int mx = 0;
      for (int r = 0; r < n && mx < E.settings->lld; r++) for (int c = 0; c < n; c++) {
        int v = source[0][y + r][x + c], dx = c ? v - source[0][y + r][x + c - 1] : 0, dy = r ? v - source[0][y + r - 1][x + c] : 0;
        dx = dx < 0 ? -dx : dx; dy = dy < 0 ? -dy : dy; if (dx > mx) mx = dx; if (dy > mx) mx = dy;
      }
      km = mx >= E.settings->lld;
    }
    if (nu < 1 || (nu > 8 && !km)) return 1e30f;
    static uint8_t best_map[64 * 64]; static int16_t lv[64 * 64], best_lv[64 * 64];
    float bestJ = 1e30f; blk_t best = {0}; int u = n >> 2;
    int kmax = km ? (nu - 1 < 8 ? nu - 1 : 8) : 0, worse = 0;
    pal_sample_t pcache[16];
    const int npc = E.settings->llcs ? pal_cache(mi_lvl, x, y, 0, pcache) : 0;
    bool stop = false;
    for (int k = nu <= 8 ? 0 : 2; k <= kmax && !stop; k = k ? k + 1 : 2) {
      pal_sample_t base[24] = {0};
      const int m0 = pal_build(0, k, base);
      if (!m0) continue;
      for (int var = 0; var < (k && npc ? 2 : 1); var++) {
      pal_sample_t cols[24];
      memcpy(cols, base, sizeof cols);
      int m = m0;
      if (var) {
        // A cached colour costs about a bit; a new one a literal. Swap nearby centres for cached colours.
        bool changed = false;
        for (int q = 0; q < m; q++) {
          int bd = E.settings->llcs + 1, bc = -1;
          for (int i = 0; i < npc; i++) { const int d = abs((int)pcache[i] - (int)cols[q]); if (d < bd) { bd = d; bc = i; } }
          if (bc >= 0 && pcache[bc] != cols[q]) { cols[q] = pcache[bc]; changed = true; }
        }
        if (!changed) continue;
        for (int i = 1; i < m; i++) { const pal_sample_t v = cols[i]; int j = i - 1; while (j >= 0 && cols[j] > v) { cols[j + 1] = cols[j]; j--; } cols[j + 1] = v; }
        int w = 1; for (int i = 1; i < m; i++) if (cols[i] != cols[w - 1]) cols[w++] = cols[i];
        m = w;
        if (m < 2) continue;
      }
      pal_map_fill(0, x, y, n, cols, m);
      // An exact palette contains all source values. Each k-means
      // candidate has fewer entries than distinct source values.
      const int has_residual = k != 0;
      blk_t t = {0}; t.lvl = (uint8_t)lvl; t.pn[0] = (uint8_t)m; memcpy(t.pc, cols, 8 * sizeof(pal_sample_t)); t.ymode = DC_PRED; t.skip = !has_residual;
      int mb = mode_bits(x, y, n, &t), bits = 0, lim = bestJ < 1e29f ? (int)(bestJ * 256 / E.lambda) + 1 : 1 << 30;   // stop once worse than the best
      if (has_residual && mb < lim) {
        uint8_t ca[16] = {0}, cl[16] = {0};          // in-block neighbour levels (block edges approximated as 0)
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int16_t *l = lv + (r4 * u + c4) * 16;
          const int nonzero = palette_wht4(source[0], 0, x + c4 * 4, y + r4 * 4, cols, l);
          int eob = nonzero ? wht_eob(l) : 0;
          sink_t ks = {0, 0};
          int cul = code_txb(&ks, 0, 2, l, eob, TX_DCT, DC_PRED, txb_skip_ctx4[ca[c4] > 4 ? 4 : ca[c4]][cl[r4] > 4 ? 4 : cl[r4]], 0);
          ca[c4] = cl[r4] = (uint8_t)(cul & 7); bits += ks.cost;
          if (mb + bits >= lim) { r4 = u; break; }
        }
      }
      float J = mb + bits >= lim ? 1e30f : E.lambda * (bits + mb) * (1.0f / 256);
      if (J >= bestJ) { if (!var && k >= 2 && patience && ++worse >= patience) { stop = true; break; } continue; }
      worse = 0;
      {
        bestJ = J; best = t;
        copy_palette_map(best_map, n, &E.pm[0][y][x], FW, n);
        if (!t.skip) memcpy(best_lv, lv, (size_t)n * n * 2);
      }
      }
    }
    if (bestJ >= 1e30f) return 1e30f;
    int lskip = best.skip;
    copy_palette_map(&E.pm[0][y][x], FW, best_map, n, n);   // the winner's map: later candidates overwrote it, and the chroma mode bits read it
    if (!E.mono) {   // lossless colour: chroma palette + residual (the luma palette map in E.pm[0] is not touched)
      const blk_t luma_only = best;
      int ex = 0, cb = ll_uv_pal(x, y, n, midpoint, &best, &ex, source, recon);
      if ((E.settings->llmix & 1) && n <= 32) {
        // chroma intra (any UV mode, no UV palette) under the luma palette
        static int16_t uv_lev[3][64][16];
        blk_t ti = luma_only;
        const int uv_coef = ll_uv_intra(x, y, n, midpoint, DC_PRED, source, &ti.uvmode, &ti.uad, uv_lev);
        const int base = mode_bits(x, y, n, &luma_only);
        const int intra_extra = mode_bits(x, y, n, &ti) - base + uv_coef;
        if (cb < 0 || intra_extra < cb) {
          const int u = n >> 2;
          int eobs = 0;
          for (int p = 1; p < 3; p++) {
            for (int i = 0; i < u * u; i++) {
              memcpy(qcoef(p, x + (i % u) * 4, y + (i / u) * 4), uv_lev[p][i], 32);
              eobs |= wht_eob(uv_lev[p][i]);
            }
            if ((const void *)source != (const void *)recon)
              for (int r = 0; r < n; r++) memcpy(&recon[p][y + r][x], &source[p][y + r][x], n * sizeof(Sample));
          }
          best = ti; best.pn[1] = 0;
          cb = intra_extra; ex = !eobs;
        }
      }
      if (cb < 0) return 1e30f;
      bestJ += E.lambda * cb * (1.0f / 256); best.skip = lskip && ex;
    }
    *b = best;
    if (source != recon)
      for (int r = 0; r < n; r++)
        memcpy(&recon[0][y + r][x], &source[0][y + r][x], n * sizeof(Sample));
    if (!lskip || !b->skip) commit_palette_levels(0, x, y, n, lskip ? NULL : best_lv);
    set_mi(x, y, n, b->skip, DC_PRED, n);
    set_uvmi(x, y, n, b->uvmode);
    return bestJ;
  }
  return ll_block4(x, y, midpoint, b, source, recon);
}

template<typename Sample>
static float eval_ll_samples(int x, int y, int lvl, int midpoint,
                             const Sample (*source)[FH][FW], Sample (*recon)[FH][FW]) {
  float J = eval_ll_palette(x, y, lvl, midpoint, source, recon);
  // A palette needs two colours: single-colour blocks up to 32x32 use intra prediction at any octave.
  bool flat = false;
  if (lvl > E.settings->ll8m && lvl <= 3 && E.settings->ll8) {
    const int n = 4 << lvl;
    flat = true;
    for (int p = 0; p < (E.mono ? 1 : 3) && flat; p++) {
      const Sample v = source[p][y][x];
      for (int r = 0; r < n && flat; r++) for (int c = 0; c < n; c++) if (source[p][y + r][x + c] != v) { flat = false; break; }
    }
  }
  if (lvl >= 1 && (lvl <= E.settings->ll8m || flat) && E.settings->ll8) {
    const float ji = ll_intra8(x, y, lvl, midpoint, J, source, recon);
    if (ji < J) J = ji;
  }
  return J;
}

static float eval_ll(int x, int y, int lvl) {
#ifdef TINY_WIDE_LOSSLESS
  // Lossless prediction can read the source as reconstruction once the
  // existing partition traversal has made the neighboring samples available.
  if (g_sample_depth == 10) return eval_ll_samples(x, y, lvl, 512, wide_source, wide_source);
#endif
  return eval_ll_samples(x, y, lvl, 128, E.src, E.rec);
}
