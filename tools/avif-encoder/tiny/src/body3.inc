// ================================================================ coefficient coding
static uint16_t scan_tab[4][1024];  // default (zig-zag) scan of each square transform size, filled by init_iscan
#ifdef __wasm_simd128__
static uint8_t scan4_bytes[16], coeff4_base_offsets[16], coeff4_br_offsets[16];
#endif
static uint16_t iscan_tab[4][1024];
// The scan position, padded level index and two context offsets fit
// in one word. A reverse scan needs all four for each nonzero level.
static uint32_t coeff_scan[4][1024];
static uint16_t lvq[36 * 36];  // Padded context levels, zero between calls.

static inline unsigned coeff_position(uint32_t info) { return info & 1023; }
static inline unsigned coeff_level_index(uint32_t info) { return (info >> 10) & 2047; }
static inline unsigned coeff_base_offset(uint32_t info) { return (info >> 21) & 31; }
static inline unsigned coeff_br_offset(uint32_t info) { return info >> 26; }

static inline void clear_coeff_contexts(const uint32_t *scan, int n, int eob) {
  const size_t stride = n + 4;
  if (eob > n * n / 4) memset(lvq, 0, stride * stride * sizeof(*lvq));
  else for (int c = 0; c < eob; ++c) lvq[coeff_level_index(scan[c])] = 0;
}

// Zero coefficients per context offset (0 / 1 / 6; the rest is 21) before each scan position, 16x16 and 32x32.
static uint16_t zero_run_base[2][1025][3];
static void init_iscan(void) {
  // The default scans zig-zag over anti-diagonals; the context offset depends on min(row, 4) and min(col, 4) only.
  static const int8_t off[5][5] = {{0, 1, 6, 6, 21}, {1, 6, 6, 21, 21}, {6, 6, 21, 21, 21}, {6, 21, 21, 21, 21}, {21, 21, 21, 21, 21}};
  for (int t = 0; t < 4; t++) {
    int n = 4 << t, i = 0;
    for (int d = 0; d < 2 * n - 1; d++) for (int k = 0; k < n; k++) {
      int a = d & 1 ? d - k : k, b = d - a;
      if (a >= 0 && a < n && b >= 0 && b < n) scan_tab[t][i++] = (uint16_t)(a * n + b);
    }
  }
#ifdef __wasm_simd128__
  for (int i = 0; i < 16; i++) scan4_bytes[i] = (uint8_t)scan_tab[0][i];
#endif
  for (int t = 0; t < 4; t++) for (int i = 0; i < (16 << (2 * t)); i++) iscan_tab[t][scan_tab[t][i]] = (uint16_t)i;
  for (int t = 0; t < 4; t++) {
    int n = 4 << t, S_ = n + 4;
    for (int c = 0; c < n * n; c++) {
      int pos = scan_tab[t][c], row = pos & (n - 1), col = pos >> (t + 2);
      const unsigned index = col * S_ + row;
      const unsigned base = off[col < 4 ? col : 4][row < 4 ? row : 4];
      const unsigned br = pos == 0 ? 0 : (row < 2 && col < 2) ? 7 : 14;
      coeff_scan[t][c] = (unsigned)pos | index << 10 | base << 21 | br << 26;
      if (t >= 2) {
        uint16_t (*counts)[3] = zero_run_base[t - 2];
        counts[c + 1][0] = counts[c][0] + (base == 0);
        counts[c + 1][1] = counts[c][1] + (base == 1);
        counts[c + 1][2] = counts[c][2] + (base == 6);
      }
#ifdef __wasm_simd128__
      if (!t) {
        coeff4_base_offsets[pos] = (uint8_t)base;
        coeff4_br_offsets[pos] = (uint8_t)br;
      }
#endif
    }
  }
}
// Default CDFs, unpacked once from default_cdfs.h (written by gen/pack_cdfs.py, which holds the same model).
// A value is predicted from the row above in its field, or from the same row of the coefficient bucket before, moved by
// the difference of the entries to the left. The error's bit length (unary, adaptive, by the length before it), sign and
// lower bits go through a binary range coder.
static ModeCtx def_mc;
static CoefCtx def_cc[4];
struct CdfUnpacker {
  struct Bit { int p, seen; } length[2][8][16], empty[2];   // p: chance of a 1 in 1/65536, less one half
  const uint8_t *in = packed_cdfs;
  uint32_t range = 0, code = 0;

  void refill() { while (range < 1u << 24) { range <<= 8; code = code << 8 | *in++; } }

  TINY_WASM_SIZE TINY_WASM_NOINLINE int bit(Bit &m) {
    refill();
    const uint32_t bound = (range >> 16) * (m.p + 32768);
    const int one = code < bound;
    if (one) range = bound; else { range -= bound; code -= bound; }
    m.p = clampi(m.p + (one * 65535 - 32768 - m.p) * 5 / (5 * m.seen + 8), 1024 - 32768, 64512 - 32768);
    m.seen += m.seen < 30;
    return one;
  }

  TINY_WASM_SIZE TINY_WASM_NOINLINE void rows(cdf_t *d, const uint16_t (*shape)[2], int fields, int bucket) {
    static const cdf_t none[17] = {};
    int was_empty = 0;
    for (int f = 0; f < fields; f++) for (int r = 0, w = shape[f][1]; r < shape[f][0]; r++, d += w) {
      if ((was_empty = bit(empty[was_empty]))) continue;
      const cdf_t *near = bucket ? d - bucket : r ? d - w : none;
      for (int i = 0, last = 8; i < w - 2; i++) {
        const int top = i ? d[i - 1] : 32768, guess = clampi(near[i] + (i ? top - near[i - 1] : 0), 0, top);
        int size = 0;
        while (bit(length[i > 0][last >> 1][size])) size++;
        last = size;
        // The size - 1 bits below the leading one, then the sign, all equally likely.
        refill();
        range >>= size;
        const int low = (int)(code / range), error = (low >> 1) + (1 << size >> 1);
        code -= low * range;
        d[i] = (cdf_t)(low & 1 ? guess - error : guess + error);
      }
    }
  }
};
static TINY_WASM_SIZE void unpack_cdfs(void) {
  CdfUnpacker u = {};
  for (int i = 0; i < 4; i++) u.code = u.code << 8 | *u.in++;
  u.range = ~0u;
  u.rows((cdf_t *)&def_mc, mode_shape, sizeof mode_shape / sizeof *mode_shape, 0);
  for (int b = 0; b < 4; b++)
    u.rows((cdf_t *)&def_cc[b], coef_shape, sizeof coef_shape / sizeof *coef_shape, b ? sizeof(CoefCtx) / sizeof(cdf_t) : 0);
}
static const uint16_t eob_start[12] = {0, 1, 2, 3, 5, 9, 17, 33, 65, 129, 257, 513};
static const uint8_t eob_bits[12] = {0, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9};

static void write_golomb(sink_t *k, int level) {
  int x = level + 1, len = 0;
  for (int i = x; i; i >>= 1) len++;
  for (int i = 0; i < len - 1; i++) BIT(k, 0);
  for (int i = len - 1; i >= 0; i--) BIT(k, (x >> i) & 1);
}

// Blocks transformed along one axis only (V_DCT, H_DCT; 4x4 and 8x8). The scan runs across the lines of equal frequency,
// and both directions share their contexts once a coefficient is named by its frequency and its place on the line.
#ifdef TINY_THREE_PRICE
static inline bool line_type(int type) { return type >= TX_V_DCT; }
#else
static constexpr bool line_type(int) { return false; }
#endif
static inline int line_position(int c, int lg, int type) {
  return type == TX_H_DCT ? c : (c & ((1 << lg) - 1)) << lg | c >> lg;
}
#ifdef TINY_THREE_PRICE
struct LineLevels {
  uint8_t levels[13 * 9] = {};
  int lg, stride;                             // a zero column and four zero rows follow the block
  explicit LineLevels(int lg) : lg(lg), stride((1 << lg) + 1) {}
  uint8_t *at(int c) { return levels + (c >> lg) * stride + (c & ((1 << lg) - 1)); }
  TINY_WASM_SIZE TINY_WASM_NOINLINE int base_context(int c) {
    const uint8_t *q = at(c); int mag = 1;
    for (int i = 0; i < 5; ++i) { const int next = q[i ? i * stride : 1]; mag += next > 3 ? 3 : next; }
    const int frequency = c >> lg;
    return 26 + 5 * (frequency > 2 ? 2 : frequency) + (mag > 9 ? 4 : mag >> 1);
  }
  TINY_WASM_SIZE TINY_WASM_NOINLINE int range_context(int c) {
    const uint8_t *q = at(c);
    const int mag = (q[1] + q[stride] + q[2 * stride] + 1) >> 1;
    return (mag > 6 ? 6 : mag) + (!c ? 0 : c >> lg ? 14 : 7);
  }
  TINY_WASM_SIZE TINY_WASM_NOINLINE int last_context(int c) const { const int n2 = 1 << 2 * lg; return !c ? 0 : c <= n2 / 8 ? 1 : c <= n2 / 4 ? 2 : 3; }
  void set(int c, int level) { *at(c) = (uint8_t)(level > 63 ? 63 : level); }
};
#endif

// Codes one transform block's coefficients (tx class 2D). `lev` holds signed levels in libaom layout.
// Returns the entropy-context byte (cul_level | dc_sign << 3) for the neighbours.
static TINY_WASM_SIZE int code_txb_wr(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                       int skip_ctx, int dcs_ctx) {
  int t = lg - 2, pt = plane > 0, txs = t;
  int n = 1 << lg;
  CoefCtx *cc = &E.cc;
  const bool line = line_type(txtype);
  S(k, cc->txb_skip[txs][skip_ctx], eob == 0, 2);
  if (eob == 0) return 0;
  WK(txb_coef, eob);
  if (plane == 0 && lg <= 4 && !E.lossless) {   // luma tx type (intra sets), lg 5 = DCT only
    int set = lg == 4 ? 2 : 1;
    // symbol index: DTT4_IDTX_1DDCT (<=8x8): DCT 1, IDTX 0; DTT4_IDTX (16x16): DCT 1, IDTX 0
    int o = lg == 4 ? 0 : 2;     // set 1 (<= 8x8): IDTX, DCT, V_DCT, H_DCT, ADST_ADST, ADST_DCT, DCT_ADST; set 2 (16x16): IDTX, DCT, ADST_ADST, ADST_DCT, DCT_ADST
    int sym = line_type(txtype) ? txtype - 8 : txtype == TX_IDTX ? 0 : txtype == TX_DCT ? 1 : txtype == TX_ADST_ADST ? 2 + o : txtype == TX_ADST_DCT ? 3 + o : 4 + o;
    int nsyms = lg == 4 ? 5 : 7;
    S(k, E.mc.intra_ext_tx[set][t][ymode], sym, nsyms);
  }
  int pt_tok = 1;
  while (pt_tok < 11 && eob >= eob_start[pt_tok + 1]) pt_tok++;
  int extra = eob - eob_start[pt_tok];
  switch (lg) {
    case 2: S(k, cc->eob16[pt][line], pt_tok - 1, 5); break;
    case 3: S(k, cc->eob64[pt][line], pt_tok - 1, 7); break;
    case 4: S(k, cc->eob256[pt][0], pt_tok - 1, 9); break;
    default: S(k, cc->eob1024[pt][0], pt_tok - 1, 11); break;
  }
  int nb = eob_bits[pt_tok];
  if (nb > 0) {
    int sh = nb - 1;
    S(k, cc->eob_extra[txs][pt][pt_tok - 3], (extra >> sh) & 1, 2);
    for (int i = 1; i < nb; i++) BIT(k, (extra >> (nb - 1 - i)) & 1);
  }
  const uint16_t *scan = scan_tab[t];
  const uint32_t *metadata = coeff_scan[t];
  const int stride = n + 4;
#ifdef TINY_THREE_PRICE
  if (line) {
    LineLevels levels(lg);
    for (int c = eob - 1; c >= 0; --c) {
      const int level = abs(lev[line_position(c, lg, txtype)]), base_level = level > 3 ? 3 : level;
      if (c == eob - 1) S(k, cc->base_eob[txs][pt][levels.last_context(c)], base_level - 1, 3);
      else S(k, cc->base[txs][pt][levels.base_context(c)], base_level, 4);
      if (level > 2) {
        cdf_t *cdf = cc->br[txs][pt][levels.range_context(c)];
        for (int idx = 0, base_range = level - 3; idx < 12; idx += 3) {
          int kk = base_range - idx; if (kk > 3) kk = 3;
          S(k, cdf, kk, 4);
          if (kk < 3) break;
        }
      }
      levels.set(c, level);
    }
  } else
#endif
  for (int c = eob - 1; c >= 0; --c) {
    const unsigned info = metadata[c];
    const int level = abs(lev[coeff_position(info)]);
    const int base_level = level > 3 ? 3 : level;
    uint16_t *q = lvq + coeff_level_index(info);
    if (c == eob - 1) {
      const int ctx = c == 0 ? 0 : c <= (n * n) / 8 ? 1 : c <= (n * n) / 4 ? 2 : 3;
      S(k, cc->base_eob[txs][pt][ctx], base_level - 1, 3);
    } else {
      const int mag = (q[1] + q[stride] + q[stride + 1] + q[2] + q[2 * stride]) >> 12;
      const int rounded = (mag + 1) >> 1;
      const int ctx = c ? (rounded > 4 ? 4 : rounded) + coeff_base_offset(info) : 0;
      S(k, cc->base[txs][pt][ctx], base_level, 4);
    }
    if (level) {
      *q = (uint16_t)((level > 63 ? 63 : level) | (base_level << 12));
      if (level > 2) {
        int mag = (((q[1] + q[stride] + q[stride + 1]) & 0xfff) + 1) >> 1;
        const int ctx = (mag > 6 ? 6 : mag) + coeff_br_offset(info);
        cdf_t *cdf = cc->br[txs][pt][ctx];
        int base_range = level - 3;
        for (int idx = 0; idx < 12; idx += 3) {
          int kk = base_range - idx; if (kk > 3) kk = 3;
          S(k, cdf, kk, 4);
          if (kk < 3) break;
        }
      }
    }
  }
  if (!line) clear_coeff_contexts(metadata, n, eob);
  int cul = 0;
  for (int c = 0; c < eob; c++) {
    int pos = line ? line_position(c, lg, txtype) : scan[c], v = lev[pos], level = abs(v);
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

static const cdf_t *eob_cdf(int lg, int pt) {
  const CoefCtx *cc = &E.cc;
  return lg == 2 ? cc->eob16[pt][0] : lg == 3 ? cc->eob64[pt][0] : lg == 4 ? cc->eob256[pt][0] : cc->eob1024[pt][0];
}

// Cost (1/256 bit) of the end-of-block position (eob >= 1).
static int eob_cost(int lg, int pt, int eob) {
  const CoefCtx *cc = &E.cc;
  int pt_tok = eob < 3 ? eob : 33 - __builtin_clz(eob - 1), nb = eob_bits[pt_tok];
  const cdf_t *cd = eob_cdf(lg, pt);
  int c = sym_cost(cd, pt_tok - 1);
  if (nb > 0) c += sym_cost(cc->eob_extra[lg - 2][pt][pt_tok - 3], ((eob - eob_start[pt_tok]) >> (nb - 1)) & 1) + 256 * (nb - 1);
  return c;
}
// coeff_br symbols (+ Golomb remainder) of a level > 2; br_mag: its context magnitude from the packed level array (see code_txb_cost)
static int br_cost(const cdf_t *cdf, int level) {
  WK(br, 1);
  int c = 0;
  for (int i = 0, r = level - 3; i < 4; i++, r -= 3) { c += sym_cost(cdf, r > 3 ? 3 : r); if (r < 3) break; }
  if (level > 14) c += 256 * (2 * (32 - __builtin_clz(level - 14)) - 1);
  return c;
}
static inline int br_mag(const uint16_t *q, int S_) { int m = (((q[1] + q[S_] + q[S_ + 1]) & 0xfff) + 1) >> 1; return m > 6 ? 6 : m; }

// Cost of a non-empty block's txb_skip and transform type symbols.
static int txb_head(int plane, int lg, int txtype, int ymode, int skip_ctx) {
  int c = sym_cost(E.cc.txb_skip[lg - 2][skip_ctx], 0);
  if (plane == 0 && lg <= 4 && !E.lossless) {
    int set = lg == 4 ? 2 : 1, o = lg == 4 ? 0 : 2;
    int sym = line_type(txtype) ? txtype - 8 : txtype == TX_IDTX ? 0 : txtype == TX_DCT ? 1 : txtype == TX_ADST_ADST ? 2 + o : txtype == TX_ADST_DCT ? 3 + o : 4 + o;
    c += sym_cost(E.mc.intra_ext_tx[set][lg - 2][ymode], sym);
  }
  return c;
}
// The write pass adapts CDFs after the superblock decision. Cache the
// decision costs lazily for each transform size and plane type.
typedef struct {
  uint16_t base[42][4];
  uint16_t last[4][3];
  uint16_t br[21][13];
  unsigned br_ready;
} rdoq_costs;
static rdoq_costs rdoq_tables[4][2];
static unsigned rdoq_tables_ready;

static rdoq_costs *rdoq_cost_table(int t, int pt) {
  rdoq_costs *costs = &rdoq_tables[t][pt];
  unsigned bit = 1u << (2 * t + pt);
  if (!(rdoq_tables_ready & bit)) {
    // The square scan uses offsets 0/1/6/21 with at most four added to a non-DC offset.
    for (int ctx = 0; ctx < 26; ctx = ctx == 10 ? 21 : ctx + 1)
      for (int i = 0; i < 4; i++) costs->base[ctx][i] = (uint16_t)sym_cost(E.cc.base[t][pt][ctx], i);
    for (int ctx = 0; ctx < 4; ctx++)
      for (int i = 0; i < 3; i++) costs->last[ctx][i] = (uint16_t)sym_cost(E.cc.base_eob[t][pt][ctx], i);
    costs->br_ready = 0;
    rdoq_tables_ready |= bit;
  }
  return costs;
}

static const uint16_t *rdoq_br_table(rdoq_costs *costs, const cdf_t *cdf, int ctx) {
  uint16_t *table = costs->br[ctx];
  unsigned bit = 1u << ctx;
  if (!(costs->br_ready & bit)) {
    int first = sym_cost(cdf, 0), second = sym_cost(cdf, 1);
    int third = sym_cost(cdf, 2), continuation = sym_cost(cdf, 3);
    for (int i = 0; i < 4; i++) {
      int cost = i * continuation;
      table[3 * i] = (uint16_t)(cost + first);
      table[3 * i + 1] = (uint16_t)(cost + second);
      table[3 * i + 2] = (uint16_t)(cost + third);
    }
    table[12] = (uint16_t)(4 * continuation);
    costs->br_ready |= bit;
  }
  return table;
}

static inline int rdoq_br_cost(const uint16_t *table, int level) {
  WK(br, 1);
  if (level <= 14) return table[level - 3];
  return table[12] + 256 * (2 * (32 - __builtin_clz(level - 14)) - 1);
}

#ifdef __wasm_simd128__
// Lossless WHT trials supply all 16 coefficients, with zeros beyond eob.
// Each context uses only neighbours later in the scan, so compute all contexts
// together without filling or clearing the scalar level buffer.
static TINY_WASM_NOINLINE int lossless_txb4_cost(sink_t *k, int plane, const int16_t *lev, int eob, int skip_ctx, int dcs_ctx) {
  static const uint8_t right[16] = {1, 2, 3, 16, 5, 6, 7, 16, 9, 10, 11, 16, 13, 14, 15, 16};
  static const uint8_t below[16] = {4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 16, 16, 16};
  static const uint8_t diagonal[16] = {5, 6, 7, 16, 9, 10, 11, 16, 13, 14, 15, 16, 16, 16, 16, 16};
  static const uint8_t right2[16] = {2, 3, 16, 16, 6, 7, 16, 16, 10, 11, 16, 16, 14, 15, 16, 16};
  static const uint8_t below2[16] = {8, 9, 10, 11, 12, 13, 14, 15, 16, 16, 16, 16, 16, 16, 16, 16};
  const v128_t a = wasm_i16x8_abs(wasm_v128_load(lev));
  const v128_t b = wasm_i16x8_abs(wasm_v128_load(lev + 8));
  const v128_t three = wasm_i16x8_splat(3), cap = wasm_i16x8_splat(63), one = wasm_i8x16_splat(1);
  const v128_t base = wasm_u8x16_narrow_i16x8(wasm_i16x8_min(a, three), wasm_i16x8_min(b, three));
  const v128_t br = wasm_u8x16_narrow_i16x8(wasm_i16x8_min(a, cap), wasm_i16x8_min(b, cap));
  const v128_t r = wasm_v128_load(right), d = wasm_v128_load(below), rd = wasm_v128_load(diagonal);
  v128_t base_mag = wasm_i8x16_add(wasm_i8x16_swizzle(base, r), wasm_i8x16_swizzle(base, d));
  base_mag = wasm_i8x16_add(base_mag, wasm_i8x16_swizzle(base, rd));
  base_mag = wasm_i8x16_add(base_mag, wasm_i8x16_swizzle(base, wasm_v128_load(right2)));
  base_mag = wasm_i8x16_add(base_mag, wasm_i8x16_swizzle(base, wasm_v128_load(below2)));
  base_mag = wasm_u8x16_min(wasm_u8x16_shr(wasm_i8x16_add(base_mag, one), 1), wasm_i8x16_splat(4));
  v128_t br_mag = wasm_i8x16_add(wasm_i8x16_swizzle(br, r), wasm_i8x16_swizzle(br, d));
  br_mag = wasm_i8x16_add(br_mag, wasm_i8x16_swizzle(br, rd));
  br_mag = wasm_u8x16_min(wasm_u8x16_shr(wasm_i8x16_add(br_mag, one), 1), wasm_i8x16_splat(6));
  uint8_t base_ctx[16], br_ctx[16];
  wasm_v128_store(base_ctx, wasm_i8x16_add(base_mag, wasm_v128_load(coeff4_base_offsets)));
  wasm_v128_store(br_ctx, wasm_i8x16_add(br_mag, wasm_v128_load(coeff4_br_offsets)));
  base_ctx[0] = 0;

  WK(txb_cost, 1); WK(txb_coef, eob);
  const int pt = plane > 0;
  rdoq_costs *costs = rdoq_cost_table(0, pt);
  cdf_t (*br_cdf)[5] = E.cc.br[0][pt];
  int cul = 0, nnz = 0;
  int cost = sym_cost(E.cc.txb_skip[0][skip_ctx], 0) + eob_cost(2, pt, eob);
  for (int c = eob - 1; c >= 0; c--) {
    const int pos = scan4_bytes[c];
    const int level = abs(lev[pos]), capped = level > 3 ? 3 : level;
    if (c == eob - 1) {
      const int ctx = c == 0 ? 0 : c <= 2 ? 1 : c <= 4 ? 2 : 3;
      cost += costs->last[ctx][capped - 1];
    } else cost += costs->base[base_ctx[pos]][capped];
    cul += level;
    nnz += level != 0;
    if (level > 2) {
      const int ctx = br_ctx[pos];
      cost += rdoq_br_cost(rdoq_br_table(costs, br_cdf[ctx], ctx), level);
    }
  }
  const int dc = lev[0];
  cost += 256 * nnz;
  if (dc) cost += sym_cost(E.cc.dc_sign[pt][dcs_ctx], dc < 0) - 256;
  k->cost += cost;
  return (cul > 7 ? 7 : cul) | ((dc < 0 ? 1 : dc > 0 ? 2 : 0) << 3);
}
#endif

#ifdef TINY_THREE_PRICE
// Rate of a line-transformed block's coefficients (eob, levels, signs), in 1/256 bit. With a multiplier above 0 the levels
// are first lowered and the end moved back where that pays, as rdoq() does; `error` follows the squared error.
static TINY_WASM_SIZE TINY_WASM_NOINLINE int line_rate(int16_t *lev, int lg, int pt, int type, int &eob, float lam, int tail_limit,
                                                        const float *coef, const float *steps, float &error) {
  const int t = lg - 2;
  rdoq_costs *costs = rdoq_cost_table(t, pt);
  if (!(costs->br_ready >> 31)) {   // the contexts of the line scan, filled on first use
    for (int ctx = 26; ctx < 41; ++ctx)
      for (int i = 0; i < 4; ++i) costs->base[ctx][i] = (uint16_t)sym_cost(E.cc.base[t][pt][ctx], i);
    costs->br_ready |= 1u << 31;
  }
  cdf_t (*br)[5] = E.cc.br[t][pt];
  const cdf_t *ends = lg == 2 ? E.cc.eob16[pt][1] : E.cc.eob64[pt][1];
  const auto end_cost = [&](int end) {
    const int token = end < 3 ? end : 33 - __builtin_clz(end - 1), bits = eob_bits[token];
    int c = sym_cost(ends, token - 1);
    if (bits) c += sym_cost(E.cc.eob_extra[t][pt][token - 3], ((end - eob_start[token]) >> (bits - 1)) & 1) + 256 * (bits - 1);
    return c;
  };
  WK(txb_coef, eob); if (lam > 0) WK(rdoq_coef, eob);
  LineLevels levels(lg);
  int total = 0, best_end = eob, best_rate = 0, nonzero = 0;
  float best = 0, tail = 0, best_tail = 0;
  const int whole = end_cost(eob);
  for (int c = eob - 1; c >= 0; --c) {
    const int pos = line_position(c, lg, type), last = c == eob - 1;
    int level = abs(lev[pos]);
    const uint16_t *base = last ? costs->last[levels.last_context(c)] : costs->base[levels.base_context(c)];
    if (!level) { total += base[0]; continue; }
    const uint16_t *range = nullptr;
    if (level > 2) { const int ctx = levels.range_context(c); range = rdoq_br_table(costs, br[ctx], ctx); }
    const auto rate = [&](int l) { return base[(l > 3 ? 3 : l) - last] + (l ? 256 : 0) + (l > 2 ? rdoq_br_cost(range, l) : 0); };
    int bits = rate(level);
    if (lam > 0) {
      const float a = __builtin_fabsf(coef[pos]), step = steps[pos != 0];
      float off = a - level * step;
      const float more = step * (step + 2 * off);
      if (level > last && (level < 3 || more < lam * 2048)) {
        const int lower = rate(level - 1);
        if (more + lam * (lower - bits) < 0) {
          error += more; off += step; bits = lower; --level;
          lev[pos] = (int16_t)(lev[pos] < 0 ? -level : level);
        }
      }
      if (level && nonzero && nonzero <= tail_limit) {      // end here instead?
        const int ending = costs->last[levels.last_context(c)][(level > 3 ? 3 : level) - 1] - base[level > 3 ? 3 : level];
        const int change = end_cost(c + 1) - whole - total + ending;
        if (tail + lam * change < best) { best = tail + lam * change; best_end = c + 1; best_tail = tail; best_rate = change; }
      }
      if (level) { tail += a * a - off * off; ++nonzero; }
    }
    levels.set(c, level);
    total += bits;
  }
  for (int c = best_end; c < eob; ++c) lev[line_position(c, lg, type)] = 0;
  eob = best_end; error += best_tail;
  return total + whole + best_rate;
}

#endif

// Cost-only version of code_txb (no range coder): same symbols in the same order, accumulated in a local.
static TINY_WASM_NOINLINE int code_txb_cost(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                         int skip_ctx, int dcs_ctx) {
  int t = lg - 2, pt = plane > 0, txs = t;
  int n = 1 << lg;
  CoefCtx *cc = &E.cc;
  WK(txb_cost, 1); WK(txb_coef, eob);
  if (eob == 0) { k->cost += sym_cost(cc->txb_skip[txs][skip_ctx], 1); return 0; }
#ifdef TINY_THREE_PRICE
  if (line_type(txtype)) {
    float unused = 0; int cul = 0;
    k->cost += txb_head(plane, lg, txtype, ymode, skip_ctx) + line_rate(const_cast<int16_t *>(lev), lg, pt, txtype, eob, 0, 0, nullptr, nullptr, unused);
    for (int i = 0; i < n * n; ++i) cul += abs(lev[i]);
    if (lev[0]) k->cost += sym_cost(cc->dc_sign[pt][dcs_ctx], lev[0] < 0) - 256;
    return (cul > 7 ? 7 : cul) | (lev[0] < 0 ? 1 : lev[0] > 0 ? 2 : 0) << 3;
  }
#endif
  int cost = txb_head(plane, lg, txtype, ymode, skip_ctx) + eob_cost(lg, pt, eob);
  const uint32_t *metadata = coeff_scan[t];
  int S_ = n + 4;
  // Every context neighbour of a coefficient (right / below) comes later in the scan (checked for all four scans), so the level array
  // is filled on the fly while walking the scan backwards: only the non-zero levels are written.
  rdoq_costs *costs = rdoq_cost_table(t, pt);
  cdf_t (*br)[5] = cc->br[txs][pt];
  int cul = 0, nnz = 0;
  for (int c = eob - 1; c >= 0; c--) {
    const unsigned info = metadata[c], offset = coeff_level_index(info);
    int level = abs(lev[coeff_position(info)]);
    uint16_t *q = lvq + offset;
    int lc = level > 3 ? 3 : level;
    if (c == eob - 1) {
      int ctx = c == 0 ? 0 : c <= (n * n) / 8 ? 1 : c <= (n * n) / 4 ? 2 : 3;
      cost += costs->last[ctx][lc - 1];
    } else {
      int ctx = 0;
      if (c) {
        int mag = (q[1] + q[S_] + q[S_ + 1] + q[2] + q[2 * S_]) >> 12;
        ctx = ((mag + 1) >> 1 > 4 ? 4 : (mag + 1) >> 1) + coeff_base_offset(info);
      }
      cost += costs->base[ctx][lc];
    }
    if (level) {
      cul += level; nnz++;
      *q = (uint16_t)((level > 63 ? 63 : level) | (lc << 12));
      if (level > 2) {
        const int ctx = br_mag(q, S_) + coeff_br_offset(info);
        cost += rdoq_br_cost(rdoq_br_table(costs, br[ctx], ctx), level);
      }
    }
  }
  clear_coeff_contexts(metadata, n, eob);
  int dc = lev[0];
  cost += 256 * nnz;                       // sign bits (the DC sign below is context coded instead of a raw bit)
  if (dc) cost += sym_cost(cc->dc_sign[pt][dcs_ctx], dc < 0) - 256;
  k->cost += cost;
  cul = cul > 7 ? 7 : cul;
  cul |= (dc < 0 ? 1 : dc > 0 ? 2 : 0) << 3;
  return cul;
}
static TINY_WASM_SIZE int code_txb(sink_t *k, int plane, int lg, const int16_t *lev, int eob, int txtype, int ymode,
                    int skip_ctx, int dcs_ctx) {
  if (k->rc) return code_txb_wr(k, plane, lg, lev, eob, txtype, ymode, skip_ctx, dcs_ctx);
#ifdef __wasm_simd128__
  if (E.lossless && lg == 2 && eob >= 8) return lossless_txb4_cost(k, plane, lev, eob, skip_ctx, dcs_ctx);
#endif
  return code_txb_cost(k, plane, lg, lev, eob, txtype, ymode, skip_ctx, dcs_ctx);
}
