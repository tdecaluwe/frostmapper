// ================================================================ coefficients of any transform size (three-price build)
// Scan of a transform size and class with each place's context offsets, built on first use. Positions are column * height + row.
struct TxScan {
  uint16_t *pos;
  uint8_t *base, *br;   // offsets of the base and range contexts
  uint8_t near[5];      // the neighbours contexts look at (the first three for ranges), in TxLevels
  bool line;            // transformed along one axis: runs across the lines of equal frequency
};
static TINY_WASM_SIZE TINY_WASM_NOINLINE const TxScan &tx_scan(int lw, int lh, int type) {
  if (lw + lh == 12) lw = lh = 5;   // 64x64 is coded as 32x32
  static TxScan scans[5][5][3];
  static uint8_t store[4 * (2 * 1024 + 16 + 64 + 256 + 1024 + 2 * (32 + 64 + 128 + 256 + 512) + 2 * (16 + 64 + 2 * (32 + 64 + 128)))], *next_free = store;
  TxScan &s = scans[lw - 2][lh - 2][type == TX_V_DCT ? 1 : type == TX_H_DCT ? 2 : 0];
  if (s.pos) return s;
  const bool square = lw == lh, upright = lh > lw;   // offsets follow the real shape, everything else the corner coded
  if (lw > 5) lw = 5;
  if (lh > 5) lh = 5;
  const int w = 1 << lw, h = 1 << lh, size = w * h;
  s.pos = (uint16_t *)next_free; s.base = next_free + 2 * size; s.br = s.base + size; next_free += 4 * size;
  s.line = line_type(type);
  const int across = type == TX_H_DCT, column = h + 4, step = across ? column : 1, line = across ? h : w;
  int i = 0;
  for (int d = 0; !s.line && d < w + h - 1; ++d) for (int k = 0; k <= d; ++k) {   // each diagonal starts on the shorter side's edge
    const int col = h > w ? d - k : k, row = d - col;
    if (col < w && row < h) s.pos[i++] = uint16_t(col * h + row);
  }
  for (int c = 0; c < size; ++c) {
    if (s.line) s.pos[c] = uint16_t(across ? c : c % line * h + c / line);
    else if (w == h) s.pos[c] = scan_tab[lw - 2][c];
    const int col = s.pos[c] >> lh, row = s.pos[c] & (h - 1), f = c / line, along = upright ? row : col, other = upright ? col : row;
    s.base[c] = uint8_t(s.line ? f > 1 ? 36 : 26 + 5 * f : !c ? 0 : !square && along < 2 ? (upright ? 11 : 16) : square && along + other < 2 ? 1 : along + other < 4 && (square || other < 2) ? 6 : 21);
    s.br[c] = uint8_t(!c ? 0 : (s.line ? !f : row < 2 && col < 2) ? 7 : 14);
  }
  const uint8_t near[5] = {1, uint8_t(column), uint8_t(s.line ? 2 * step : column + 1), uint8_t(s.line ? 3 * step : 2), uint8_t(s.line ? 4 * step : 2 * column)};
  memcpy(s.near, near, 5);
  return s;
}
struct TxLevels {   // absolute levels with a margin of zeros
  uint8_t at[36 * 36 + 80];
  const TxScan &s;
  int lh, eighth;
  TxLevels(const TxScan &s, int lw, int lh) : s(s), lh(lh), eighth(1 << (lw + lh - 3)) { memset(at, 0, ((1 << lw) + 4) * ((1 << lh) + 4) + 80); }
  uint8_t *cell(int c) { const int p = s.pos[c]; return at + p + (p >> lh) * 4; }
  int base(int c) {
    if (!c && !s.line) return 0;
    const uint8_t *q = cell(c); int m = 1;
    for (int d : s.near) m += q[d] > 3 ? 3 : q[d];
    return (m > 9 ? 4 : m >> 1) + s.base[c];
  }
  int range(int c) {
    const uint8_t *q = cell(c);
    const int m = (q[s.near[0]] + q[s.near[1]] + q[s.near[2]] + 1) >> 1;
    return (m > 6 ? 6 : m) + s.br[c];
  }
  int last(int c) const { return !c ? 0 : c <= eighth ? 1 : c <= 2 * eighth ? 2 : 3; }
  void set(int c, int level) { *cell(c) = uint8_t(level > 63 ? 63 : level); }
};
static int tx_context(int lw, int lh) { return (lw + lh - 3) >> 1; }   // 64x64: 4, though coded like 32x32 and with its range contexts
static TINY_WASM_SIZE TINY_WASM_NOINLINE void code_end(sink_t *k, int pt, int t, int lw, int lh, int line, int eob) {
  CoefCtx &cc = E.cc;
  const int token = eob < 3 ? eob : 33 - __builtin_clz(eob - 1), bits = eob_bits[token], extra = eob - eob_start[token];
  cdf_t *const ends[7] = {cc.eob16[pt][line], cc.eob32[pt][line], cc.eob64[pt][line], cc.eob128[pt][line], cc.eob256[pt][line], cc.eob512[pt][0], cc.eob1024[pt][0]};
  S(k, ends[lw + lh - 4], token - 1, lw + lh + 1);
  if (bits) S(k, cc.eob_extra[t][pt][token - 3], extra >> (bits - 1) & 1, 2);
  for (int i = bits - 2; i >= 0; --i) BIT(k, extra >> i & 1);
}
// Codes or prices one transform block. `lev` holds signed levels. Returns the entropy-context byte (cul_level | dc_sign << 3)
// for the neighbours.
static TINY_WASM_SIZE TINY_WASM_NOINLINE int code_coefficients(sink_t *k, int plane, int lw, int lh, const int16_t *lev, int eob, int type, int ymode, int skip_ctx, int dcs_ctx) {
  CoefCtx &cc = E.cc;
  const int pt = plane > 0, t = tx_context(lw, lh), rw = lw, rh = lh;
  if (lw > 5) lw = 5;
  if (lh > 5) lh = 5;
  const int least = lw < lh ? lw : lh;
  S(k, cc.txb_skip[t][skip_ctx], eob == 0, 2);
  if (!eob) return 0;
  WK(txb_coef, eob);
  if (!plane && lw <= 4 && lh <= 4 && !E.lossless) {   // luma type: IDTX, DCT, (V_DCT, H_DCT,) ADST_ADST, ADST_DCT, DCT_ADST; 32: DCT only
    const int lines = least < 4 ? 2 : 0;               // not for 16x16
    const int symbol = line_type(type) ? type - 8 : type == TX_IDTX ? 0 : type == TX_DCT ? 1 : lines + (type == TX_ADST_ADST ? 2 : type == TX_ADST_DCT ? 3 : 4);
    S(k, E.mc.intra_ext_tx[lines ? 1 : 2][least - 2][ymode], symbol, 5 + lines);
  }
  const TxScan &s = tx_scan(rw, rh, type);
  code_end(k, pt, t, lw, lh, s.line, eob);
  TxLevels levels(s, lw, lh);
  for (int c = eob - 1; c >= 0; --c) {
    const int level = abs(lev[s.pos[c]]), low = level > 3 ? 3 : level;
    if (c == eob - 1) S(k, cc.base_eob[t][pt][levels.last(c)], low - 1, 3);
    else S(k, cc.base[t][pt][levels.base(c)], low, 4);
    if (level > 2) {
      cdf_t *cdf = cc.br[t > 3 ? 3 : t][pt][levels.range(c)];
      if (!k->rc) WK(br, 1);
      for (int i = 0, r = level - 3; i < 4; ++i, r -= 3) { S(k, cdf, r > 3 ? 3 : r, 4); if (r < 3) break; }
    }
    levels.set(c, level);
  }
  int sum = 0;
  for (int c = 0; c < eob; ++c) {
    const int v = lev[s.pos[c]], level = abs(v);
    sum += level;
    if (!level) continue;
    if (!c) S(k, cc.dc_sign[pt][dcs_ctx], v < 0, 2); else BIT(k, v < 0);
    if (level > 14) write_golomb(k, level - 15);
  }
  return (sum > 7 ? 7 : sum) | (lev[0] < 0 ? 1 : lev[0] > 0 ? 2 : 0) << 3;
}
// Rate of a block's coefficients (eob, levels, signs), in 1/256 bit. With a multiplier above 0 the levels are first lowered
// and the end moved back where that pays, as rdoq() does; `error` follows the squared error.
static TINY_WASM_SIZE TINY_WASM_NOINLINE int coefficient_rate(int16_t *lev, int lw, int lh, int pt, int type, int &eob, float lam, int tail_limit,
                                                              const float *coef, const float *steps, float &error) {
  const int t = tx_context(lw, lh);
  const TxScan &s = tx_scan(lw, lh, type);
  if (lw > 5) lw = 5;
  if (lh > 5) lh = 5;
  rdoq_costs *costs = rdoq_cost_table(t, pt);
  if (!(costs->br_ready >> 31)) {   // the contexts rdoq() has no use for, filled on first use
    for (int ctx = 11; ctx < 41; ctx = ctx == 20 ? 26 : ctx + 1)
      for (int i = 0; i < 4; ++i) costs->base[ctx][i] = (uint16_t)sym_cost(E.cc.base[t][pt][ctx], i);
    costs->br_ready |= 1u << 31;
  }
  cdf_t (*br)[5] = E.cc.br[t > 3 ? 3 : t][pt];
  const auto end_cost = [&](int end) { sink_t k = {0, 0}; code_end(&k, pt, t, lw, lh, s.line, end); return k.cost; };
  if (lam > 0) WK(rdoq_coef, eob);
  TxLevels levels(s, lw, lh);
  int total = 0, best_end = eob, best_rate = 0, nonzero = 0;
  float best = 0, tail = 0, best_tail = 0;
  const int whole = end_cost(eob);
  for (int c = eob - 1; c >= 0; --c) {
    const int pos = s.pos[c], last = c == eob - 1;
    int level = abs(lev[pos]);
    const uint16_t *base = last ? costs->last[levels.last(c)] : costs->base[levels.base(c)];
    if (!level) { total += base[0]; continue; }
    const uint16_t *range = nullptr;
    if (level > 2) { const int ctx = levels.range(c); range = rdoq_br_table(costs, br[ctx], ctx); }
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
        const int low = level > 3 ? 3 : level;
        const int change = end_cost(c + 1) - whole - total + costs->last[levels.last(c)][low - 1] - base[low];
        if (tail + lam * change < best) { best = tail + lam * change; best_end = c + 1; best_tail = tail; best_rate = change; }
      }
      if (level) { tail += a * a - off * off; ++nonzero; }
    }
    levels.set(c, level);
    total += bits;
  }
  for (int c = best_end; c < eob; ++c) lev[s.pos[c]] = 0;
  eob = best_end; error += best_tail;
  return total + whole + best_rate;
}
