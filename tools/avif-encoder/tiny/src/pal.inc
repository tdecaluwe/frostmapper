// ================================================================ palette mode
static int ceil_log2i(int x) { return x < 2 ? 0 : 32 - __builtin_clz(x - 1); }
static void lit(sink_t *k, int v, int nbits) { for (int i = nbits - 1; i >= 0; i--) BIT(k, v >> i & 1); }
static void write_uniform(sink_t *k, int n, int v) {
  int l = 32 - __builtin_clz(n), m = (1 << l) - n;
  if (l == 0) return;
  if (v < m) lit(k, v, l - 1); else { lit(k, m + ((v - m) >> 1), l - 1); lit(k, (v - m) & 1, 1); }
}
static blk_t *blk_at(const uint8_t (*L)[MI], int x4, int y4) {
  int lv = L[y4][x4], n4 = 1 << lv;
  return &E.bl[lv][(y4 / n4) * (MI / n4) + (x4 / n4)];
}
static void cache_add(uint8_t *c, int *n, int v) { if (*n > 0 && c[*n - 1] == v) return; c[(*n)++] = (uint8_t)v; }
// merged, sorted colour cache of the above (not across a superblock row) and left neighbours
static int pal_cache(const uint8_t (*L)[MI], int x, int y, int plane, uint8_t *cache) {
  int x4 = x >> 2, y4 = y >> 2;
  const blk_t *a = (y4 & 15) ? blk_at(L, x4, y4 - 1) : 0, *l = x4 ? blk_at(L, x4 - 1, y4) : 0;
  int pl = plane != 0, an = a ? a->pn[pl] : 0, ln = l ? l->pn[pl] : 0, n = 0;
  if (!an && !ln) return 0;
  const uint8_t *ac = a ? a->pc + plane * 8 : 0, *lc = l ? l->pc + plane * 8 : 0;
  int ai = 0, li = 0;
  while (an > 0 && ln > 0) {
    int va = ac[ai], vl = lc[li];
    if (vl < va) { cache_add(cache, &n, vl); li++; ln--; }
    else { cache_add(cache, &n, va); ai++; an--; if (vl == va) { li++; ln--; } }
  }
  while (an-- > 0) cache_add(cache, &n, ac[ai++]);
  while (ln-- > 0) cache_add(cache, &n, lc[li++]);
  return n;
}
static void delta_colors(sink_t *k, const int *col, int num, int min_val) {
  if (num <= 0) return;
  lit(k, col[0], 8);
  if (num == 1) return;
  int d[8], maxd = 0;
  for (int i = 1; i < num; i++) { d[i - 1] = col[i] - col[i - 1]; if (d[i - 1] > maxd) maxd = d[i - 1]; }
  int bits = ceil_log2i(maxd + 1 - min_val); if (bits < 5) bits = 5;
  int range = 256 - col[0] - min_val;
  lit(k, bits - 5, 2);
  for (int i = 0; i < num - 1; i++) {
    lit(k, d[i] - min_val, bits);
    range -= d[i];
    int b2 = ceil_log2i(range); if (b2 < bits) bits = b2;
  }
}
// cache flags + delta-coded remainder for a sorted colour list
static void pal_colors(sink_t *k, const uint8_t *cache, int nc, const uint8_t *col, int n, int min_val) {
  uint8_t found[16] = {0}; int in[8] = {0}, nin = 0, out[8], no = 0;
  for (int i = 0; i < nc && nin < n; i++)
    for (int j = 0; j < n; j++) if (col[j] == cache[i]) { in[j] = 1; found[i] = 1; nin++; break; }
  for (int i = 0; i < n; i++) if (!in[i]) out[no++] = col[i];
  nin = 0;
  for (int i = 0; i < nc && nin < n; i++) { BIT(k, found[i]); nin += found[i]; }
  delta_colors(k, out, no, min_val);
}
static void pal_colors_v(sink_t *k, const uint8_t *v, int n) {
  int maxd = 0, zero = 0;
  for (int i = 1; i < n; i++) {
    int a = abs(v[i] - v[i - 1]), d = a < 256 - a ? a : 256 - a;
    if (d > maxd) maxd = d;
    if (!d) zero++;
  }
  int bits = ceil_log2i(maxd + 1); if (bits < 4) bits = 4;
  if (2 + 8 + (bits + 1) * (n - 1) - zero < 8 * n) {
    BIT(k, 1); lit(k, bits - 4, 2); lit(k, v[0], 8);
    for (int i = 1; i < n; i++) {
      if (v[i] == v[i - 1]) { lit(k, 0, bits); continue; }
      int d = abs(v[i] - v[i - 1]), sg = v[i] < v[i - 1];
      if (d <= 256 - d) { lit(k, d, bits); BIT(k, sg); } else { lit(k, 256 - d, bits); BIT(k, !sg); }
    }
  } else { BIT(k, 0); for (int i = 0; i < n; i++) lit(k, v[i], 8); }
}
static const int8_t pal_ctx_lut[9] = {-1, -1, 0, -1, -1, 4, 3, 2, 1};
// context and (re-ordered) index of the colour at (r,c) of an n x n map
static int pal_color_ctx(const uint8_t *map, int stride, int r, int c, int m, int *idx) {
  (void)m;
  // distinct neighbour colours with their scores (left 2, top-left 1, top 2), ordered by score desc, colour asc
  int col[3], sc[3], d = 0, cur = map[r * stride + c];
  if (c && r) {                                    // interior pixel with three identical neighbours: one colour with score 5
    int a0 = map[r * stride + c - 1];
    if (map[(r - 1) * stride + c - 1] == a0 && map[(r - 1) * stride + c] == a0) { *idx = cur == a0 ? 0 : cur < a0 ? cur + 1 : cur; return pal_ctx_lut[5]; }
  }
  if (c) { col[0] = map[r * stride + c - 1]; sc[0] = 2; d = 1; }
  if (c && r) {
    int v = map[(r - 1) * stride + c - 1], i = 0;
    while (i < d && col[i] != v) i++;
    if (i < d) sc[i] += 1; else { col[d] = v; sc[d] = 1; d++; }
  }
  if (r) {
    int v = map[(r - 1) * stride + c], i = 0;
    while (i < d && col[i] != v) i++;
    if (i < d) sc[i] += 2; else { col[d] = v; sc[d] = 2; d++; }
  }
  for (int i = 1; i < d; i++) {
    int s_ = sc[i], c_ = col[i], j = i - 1;
    while (j >= 0 && (sc[j] < s_ || (sc[j] == s_ && col[j] > c_))) { sc[j + 1] = sc[j]; col[j + 1] = col[j]; j--; }
    sc[j + 1] = s_; col[j + 1] = c_;
  }
  int below = 0, id = -1;
  for (int i = 0; i < d; i++) { if (col[i] == cur) id = i; below += col[i] < cur; }
  *idx = id >= 0 ? id : d + cur - below;
  int s0 = d > 0 ? sc[0] : 0, s1 = d > 1 ? sc[1] : 0, s2 = d > 2 ? sc[2] : 0;
  return pal_ctx_lut[s0 + s1 * 2 + s2 * 2];
}
// Context and promoted index depend only on four three-bit palette indices.
static uint8_t pal_contexts[8][8][8][8];

static void init_pal_contexts(void) {
  static int ready;
  if (ready) return;
  for (int left = 0; left < 8; left++) for (int top = 0; top < 8; top++)
    for (int diagonal = 0; diagonal < 8; diagonal++) for (int current = 0; current < 8; current++) {
      uint8_t map[4] = {(uint8_t)diagonal, (uint8_t)top, (uint8_t)left, (uint8_t)current};
      int index;
      int context = pal_color_ctx(map, 2, 1, 1, 8, &index);
      pal_contexts[left][top][diagonal][current] = (uint8_t)((context << 3) | index);
    }
  ready = 1;
}

static inline int pal_promote(int current, int neighbor) {
  return current == neighbor ? 0 : current + (current < neighbor);
}

static void pal_map_code(sink_t *k, int uv, int x, int y, int n, int m) {
  WK(pal_map_px, n * n);
  init_pal_contexts();
  const uint8_t (*rows)[FW] = E.pm[uv] + y;
  write_uniform(k, m, rows[0][x]);
  cdf_t (*cdf)[9] = uv ? E.mc.pal_uv_color[m - 2] : E.mc.pal_y_color[m - 2];
  if (!k->rc) {
    // Decision-time CDFs are fixed. Row order keeps reads contiguous and
    // produces the same integer sum as the range coder's diagonal scan.
    uint16_t costs[5][8];
    for (int ctx = 0; ctx < 5; ctx++)
      for (int i = 0; i < m; i++) costs[ctx][i] = (uint16_t)sym_cost(cdf[ctx], i);
    int sum = 0;
    for (int c = x + 1; c < x + n; c++)
      sum += costs[0][pal_promote(rows[0][c], rows[0][c - 1])];
    for (int r = 1; r < n; r++) {
      const uint8_t *row = rows[r], *above = rows[r - 1];
      sum += costs[0][pal_promote(row[x], above[x])];
      for (int c = x + 1; c < x + n; c++) {
        int code = pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]];
        sum += costs[code >> 3][code & 7];
      }
    }
    k->cost += sum;
    return;
  }
  for (int kk = 1; kk < 2 * n - 1; kk++)
    for (int j = kk < n - 1 ? kk : n - 1; j >= (kk - n + 1 > 0 ? kk - n + 1 : 0); j--) {
      int r = kk - j, c = x + j;
      int code;
      if (!r) code = pal_promote(rows[0][c], rows[0][c - 1]);
      else if (!j) code = pal_promote(rows[r][c], rows[r - 1][c]);
      else code = pal_contexts[rows[r][c - 1]][rows[r - 1][c]][rows[r - 1][c - 1]][rows[r][c]];
      S(k, cdf[code >> 3], code & 7, m);
    }
}
// palette syntax of one block: flags, sizes, colours (phase 0) and colour maps (phase 1)
static void pal_info(sink_t *k, const uint8_t (*L)[MI], int x, int y, int n, const blk_t *b) {
  if (n < 8) return;
  int x4 = x >> 2, y4 = y >> 2, bctx = 2 * (ilog2(n) - 3);
  if (b->ymode == DC_PRED) {
    int ctx = 0;
    if (y4) ctx += blk_at(L, x4, y4 - 1)->pn[0] > 0;
    if (x4) ctx += blk_at(L, x4 - 1, y4)->pn[0] > 0;
    S(k, E.mc.pal_y_mode[bctx][ctx], b->pn[0] > 0, 2);
    if (b->pn[0]) {
      S(k, E.mc.pal_y_size[bctx], b->pn[0] - 2, 7);
      uint8_t cache[16]; int nc = pal_cache(L, x, y, 0, cache);
      pal_colors(k, cache, nc, b->pc, b->pn[0], 1);
    }
  }
  if (!E.mono && b->uvmode == DC_PRED) {
    S(k, E.mc.pal_uv_mode[b->pn[0] > 0], b->pn[1] > 0, 2);
    if (b->pn[1]) {
      S(k, E.mc.pal_uv_size[bctx], b->pn[1] - 2, 7);
      uint8_t cache[16]; int nc = pal_cache(L, x, y, 1, cache);
      pal_colors(k, cache, nc, b->pc + 8, b->pn[1], 0);
      pal_colors_v(k, b->pc + 16, b->pn[1]);
    }
  }
}
static int pal_log2tab[9] = {0, 0, 256, 406, 512, 594, 662, 720, 768};   // log2(m) in 1/256 bit
// decision-time estimate of a colour map's bits (no context modelling)
static void pal_map_est(sink_t *k, int uv, int x, int y, int n, int m) {
  int ch = 0;
  for (int r = 1; r < n; r++) {                    // row 0 and column 0 never count
    const uint8_t *row = &E.pm[uv][y + r][x], *up = row - FW;
    int s = 0;
    for (int c = 1; c < n; c++) s += (row[c] != row[c - 1]) & (row[c] != up[c]);
    ch += s;
  }
  k->cost += ch * 279 + (int)(ch * 1.455f * pal_log2tab[m]) + (n * n - ch) * 58 + 17 * 256;
}
static void pal_map(sink_t *k, int uv, int x, int y, int n, int m) {
  if (n < 8 || !m) return;
  if (E.settings->pf && !k->rc) pal_map_est(k, uv, x, y, n, m);
  else pal_map_code(k, uv, x, y, n, m);
}

static void pal_maps(sink_t *k, int x, int y, int n, const blk_t *b) {
  pal_map(k, 0, x, y, n, b->pn[0]);
  pal_map(k, 1, x, y, n, b->pn[1]);
}

// ---------------------------------------------------------------- encoder side
// Distinct (Y) or (U,V) values of the block with pixel counts; nu = 0 when too many to be worth a palette.
static int pu[128][2], pcnt[128], pnu, pnu_cur;
static int16_t ptab[65536];
static uint8_t pidx[64 * 64];             // unique-colour index of every pixel of the prepared block
static int ptag_uv = -1, ptag_x, ptag_y, ptag_n;
#ifdef TINY_CPP_TUNING
static int top_four_palette_count(const int *counts, unsigned distinct) {
  int top[4]{};
  for (unsigned i = 0; i < distinct; ++i) {
    int count = counts[i];
    for (int &value : top) {
      if (count > value) {
        const int previous = value;
        value = count;
        count = previous;
      }
    }
  }
  return top[0] + top[1] + top[2] + top[3];
}

// Screen photo blocks on a regular 4x4 sample before building a full histogram.
static bool concentrated_palette_sample(int uv, int x, int y, int n, float coverage) {
  unsigned colors[16], distinct = 0;
  int counts[16]{};
  const int stride = n / 4;
  WK(pal_prep_px, 16);
  for (int r = stride / 2; r < n; r += stride) {
    for (int c = stride / 2; c < n; c += stride) {
      unsigned color = E.src[uv ? 1 : 0][y + r][x + c];
      if (uv) color = (color << 8) | E.src[2][y + r][x + c];
      unsigned i = 0;
      while (i < distinct && colors[i] != color) ++i;
      if (i == distinct) colors[distinct++] = color;
      ++counts[i];
    }
  }
  return top_four_palette_count(counts, distinct) >= coverage * 16;
}
#endif

static int pal_prep(int uv, int x, int y, int n) {
  if (PH(ph_pal)) {
#ifdef TINY_CPP_TUNING
#ifdef TINY_STATS
    if (E.settings->ph_pal >= 0) return 0;
#endif
    if (E.lossless || E.aux || !(E.settings->p4 > 0)) return 0;
#else
    return 0;
#endif
  }
  if (ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n) { pnu_cur = pnu; return pnu; }   // same block again (partition check, then leaf): its state is still here
#ifdef TINY_CPP_TUNING
  if (PH(ph_pal) && !concentrated_palette_sample(uv, x, y, n, E.settings->p4)) {
    ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n;
    pnu = pnu_cur = 0;
    return 0;
  }
#endif
  WK(pal_prep_px, n * n);
  static int init; if (!init) { memset(ptab, -1, sizeof ptab); init = 1; }
  int nu = 0, ok = 1;
  for (int r = 0; r < n && ok; r++) for (int c = 0; c < n; c++) {
    int a = E.src[uv ? 1 : 0][y + r][x + c], b = uv ? E.src[2][y + r][x + c] : 0, key = a << 8 | b, t = ptab[key];
    if (t < 0) {
      if (nu == 128) { ok = 0; break; }
      t = ptab[key] = (int16_t)nu; pu[nu][0] = a; pu[nu][1] = b; pcnt[nu] = 0; nu++;
    }
    pcnt[t]++; pidx[r * n + c] = (uint8_t)t;
  }
  for (int i = 0; i < nu; i++) ptab[pu[i][0] << 8 | pu[i][1]] = -1;
  pnu = ok ? nu : 0; pnu_cur = pnu;
  ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n;
  return pnu;
}
#ifdef __wasm_simd128__
// Integer midpoints define the nearest luma center. Keep original centroid
// order as the tie break, including when two centers have the same value.
static v128_t luma_cluster_limits(const int centers[8][2], int count, uint8_t order[8]) {
  unsigned sorted[8];
  for (int q = 0; q < count; q++) {
    unsigned key = ((unsigned)centers[q][0] << 3) | (unsigned)q;
    int i = q;
    while (i && sorted[i - 1] > key) { sorted[i] = sorted[i - 1]; i--; }
    sorted[i] = key;
  }
  int16_t limits[8] = {255, 255, 255, 255, 255, 255, 255, 255};
  int n = 0, previous = -1;
  for (int q = 0; q < count; q++) {
    int value = sorted[q] >> 3;
    int original = sorted[q] & 7;
    if (value == previous) continue;
    if (n) {
      int sum = previous + value;
      limits[n - 1] = (int16_t)((sum >> 1) - ((sum & 1) == 0 && order[n - 1] > original));
    }
    order[n++] = (uint8_t)original;
    previous = value;
  }
  return wasm_v128_load(limits);
}
#endif

#ifdef TINY_CPP_FEEDBACK
static void prefer_cached_centers(int cen[8][2], const int sum[8][2], const int cnt[8],
                                  int m, int plane, float saved_bits) {
  uint8_t cache[16];
  const int cached = pal_cache(mi_lvl, ptag_x, ptag_y, plane, cache);
  WK(pal_build_ops, cached * m);
  for (int q = 0; q < m && cached; ++q) {
    if (!cnt[q]) continue;
    const int original = cen[q][0];
    int best = original, best_error = 1 << 30;
    for (int j = 0; j < cached; ++j) {
      const int next = cache[j], delta = next - original;
      if (delta < -6 || delta > 6) continue;
      const int error = delta * (cnt[q] * (next + original) - 2 * sum[q][0]);
      if (error >= best_error) continue;
      bool duplicate = false;
      for (int i = 0; i < m; ++i) duplicate |= i != q && cen[i][0] == next;
      if (!duplicate) { best = next; best_error = error; }
    }
    if (best_error < saved_bits * E.lambda) cen[q][0] = best;
  }
}
#endif

// Builds a palette from the prepared distinct values. k = 0: exact colour set (<= 8 distinct),
// else weighted k-means with k clusters. Returns the number of colours (0 = unusable).
static int pal_build(int uv, int k, uint8_t *cols) {
  int nu = pnu, cen[8][2], m;
  if (nu < 2) return 0;
  WK(pal_build_ops, nu);
  if (k == 0) {
    if (nu > 8) return 0;
    m = nu; for (int i = 0; i < m; i++) { cen[i][0] = pu[i][0]; cen[i][1] = pu[i][1]; }
  } else {
    if (nu <= k) return 0;
    m = k;
    int c0 = 0; for (int i = 1; i < nu; i++) if (pcnt[i] > pcnt[c0]) c0 = i;
    cen[0][0] = pu[c0][0]; cen[0][1] = pu[c0][1];
    // Cache each colour's nearest-centre distance as centres are added.
    WK(pal_build_ops, nu * m * (uv ? 2 : 1));
    int dmin[128];
    for (int p = 0; p < nu; p++) dmin[p] = 1 << 30;
    for (int i = 1; i < m; i++) {
      int best = 0, bd = -1, a = cen[i - 1][0], b = cen[i - 1][1];
      for (int p = 0; p < nu; p++) {
        int da = pu[p][0] - a, db = pu[p][1] - b;
        int dist = da * da + db * db;
        if (dist < dmin[p]) dmin[p] = dist;
        if (dmin[p] > bd) { bd = dmin[p]; best = p; }
      }
      cen[i][0] = pu[best][0]; cen[i][1] = pu[best][1];
    }
    const int iterations = BLOCK_COUNT(pit, ptag_x, ptag_y, ilog2(ptag_n) - 2);
    for (int it = 0; it < iterations; it++) {
      WK(pal_build_ops, nu * m * (uv ? 2 : 1));
      int sum[8][2] = {{0}}, cnt[8] = {0};
      if (!uv) {
#ifdef __wasm_simd128__
        uint8_t order[8];
        v128_t limits = luma_cluster_limits(cen, m, order);
        for (int p = 0; p < nu; p++) {
          int a = pu[p][0];
          int match = wasm_i16x8_bitmask(wasm_i16x8_le(wasm_i16x8_splat(a), limits));
          int bi = order[__builtin_ctz((unsigned)match)];
          sum[bi][0] += a * pcnt[p]; cnt[bi] += pcnt[p];
        }
#else
        int c0[8]; for (int q = 0; q < m; q++) c0[q] = cen[q][0];
        for (int p = 0; p < nu; p++) {
          int bi = 0, bd = 1 << 30, a = pu[p][0];
          for (int q = 0; q < m; q++) { int d0 = a - c0[q], d = d0 * d0; if (d < bd) { bd = d; bi = q; } }
          sum[bi][0] += a * pcnt[p]; cnt[bi] += pcnt[p];
        }
#endif
        int same = 1;
        for (int q = 0; q < m; q++) if (cnt[q]) { int v = (sum[q][0] + cnt[q] / 2) / cnt[q]; same &= v == cen[q][0]; cen[q][0] = v; }
#ifdef TINY_CPP_FEEDBACK
        if ((same || it + 1 == iterations) && E.budget_floor && ptag_n <= 16 &&
            (E.quality <= 44 || (E.quality >= 54 && E.quality <= 66) || E.quality >= 76))
          prefer_cached_centers(cen, sum, cnt, m, 0, E.quality <= 44 ? 5.0f : 8.0f);
#endif
        if (same) break;                             // centres fixed: every further iteration repeats this one
        continue;
      }
#ifdef __wasm_simd128__
      // all centres at once; the lowest index among equal minima wins, as in the scalar loop
      int ca[8], cb[8];
      for (int q = 0; q < 8; q++) { ca[q] = q < m ? cen[q][0] : 16384; cb[q] = q < m ? cen[q][1] : 16384; }
      v128_t a0 = wasm_v128_load(ca), a1 = wasm_v128_load(ca + 4), b0 = wasm_v128_load(cb), b1 = wasm_v128_load(cb + 4);
      for (int p = 0; p < nu; p++) {
        v128_t u = wasm_i32x4_splat(pu[p][0]), v = wasm_i32x4_splat(pu[p][1]);
        v128_t e0 = wasm_i32x4_sub(u, a0), f0 = wasm_i32x4_sub(v, b0), e1 = wasm_i32x4_sub(u, a1), f1 = wasm_i32x4_sub(v, b1);
        v128_t d0 = wasm_i32x4_add(wasm_i32x4_mul(e0, e0), wasm_i32x4_mul(f0, f0)), d1 = wasm_i32x4_add(wasm_i32x4_mul(e1, e1), wasm_i32x4_mul(f1, f1));
        v128_t mn = wasm_i32x4_min(d0, d1);
        mn = wasm_i32x4_min(mn, wasm_i32x4_shuffle(mn, mn, 2, 3, 0, 1));
        mn = wasm_i32x4_min(mn, wasm_i32x4_shuffle(mn, mn, 1, 0, 3, 2));
        int bi = __builtin_ctz((unsigned)(wasm_i32x4_bitmask(wasm_i32x4_eq(d0, mn)) | wasm_i32x4_bitmask(wasm_i32x4_eq(d1, mn)) << 4));
        sum[bi][0] += pu[p][0] * pcnt[p]; sum[bi][1] += pu[p][1] * pcnt[p]; cnt[bi] += pcnt[p];
      }
#else
      for (int p = 0; p < nu; p++) {
        int bi = 0, bd = 1 << 30;
        for (int q = 0; q < m; q++) { int d0 = pu[p][0] - cen[q][0], d1 = pu[p][1] - cen[q][1], d = d0 * d0 + d1 * d1; if (d < bd) { bd = d; bi = q; } }
        sum[bi][0] += pu[p][0] * pcnt[p]; sum[bi][1] += pu[p][1] * pcnt[p]; cnt[bi] += pcnt[p];
      }
#endif
      int same = 1;
      for (int q = 0; q < m; q++) if (cnt[q]) {
        int v0 = (sum[q][0] + cnt[q] / 2) / cnt[q], v1 = (sum[q][1] + cnt[q] / 2) / cnt[q];
        same &= v0 == cen[q][0] && v1 == cen[q][1]; cen[q][0] = v0; cen[q][1] = v1;
      }
#ifdef TINY_CPP_FEEDBACK
      constexpr int cache_entry_bits = 6;
      if ((same || it + 1 == iterations) && E.budget_floor && E.quality >= 76 && ptag_n <= 16)
        prefer_cached_centers(cen, sum, cnt, m, 1, cache_entry_bits);
#endif
      if (same) break;                               // centres fixed: every further iteration repeats this one
    }
  }
  for (int i = 1; i < m; i++) {                      // sort by first component
    int a0 = cen[i][0], a1 = cen[i][1], j = i - 1;
    while (j >= 0 && (cen[j][0] > a0 || (cen[j][0] == a0 && cen[j][1] > a1))) { cen[j + 1][0] = cen[j][0]; cen[j + 1][1] = cen[j][1]; j--; }
    cen[j + 1][0] = a0; cen[j + 1][1] = a1;
  }
  int m2 = 0;
  for (int i = 0; i < m; i++) {
    int v0 = cen[i][0];
    if (m2 && v0 <= cols[m2 - 1]) { v0 = cols[m2 - 1] + 1; if (v0 > 255) continue; }
    cols[m2] = (uint8_t)v0; if (uv) cols[8 + m2] = (uint8_t)cen[i][1];
    m2++;
  }
  return m2 >= 2 ? m2 : 0;
}
// nearest-colour map into E.pm; returns the squared error
static float pal_est;   // rough lower bound of the colour-map bits of the last pal_map_fill
static void pal_map_fill(int uv, int x, int y, int n, const uint8_t *cols, int m) {
  WK(pal_fill_px, n * n);
  int ch = 0;
  uint8_t nb[128];
  const int fast = pnu > 0 && ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n;
#ifdef __wasm_simd128__
  if (fast && !uv) {
    // Sorted luma centers meet at their integer midpoints. A value
    // exactly at a midpoint belongs to the lower palette index.
    int16_t limit[8] = {255, 255, 255, 255, 255, 255, 255, 255};
    for (int q = 1; q < m; ++q) limit[q - 1] = (cols[q - 1] + cols[q]) >> 1;
    const v128_t boundaries = wasm_v128_load(limit);
    for (int u = 0; u < pnu; ++u) {
      const v128_t color = wasm_i16x8_splat(pu[u][0]);
      nb[u] = (uint8_t)__builtin_popcount(wasm_i16x8_bitmask(wasm_i16x8_gt(color, boundaries)));
    }
  } else
#endif
  if (fast) for (int u = 0; u < pnu; u++) {        // nearest colour once per distinct value
    int bi = 0, bd = 1 << 30;
    for (int q = 0; q < m; q++) {
      int d0 = pu[u][0] - cols[q], d1 = uv ? pu[u][1] - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    nb[u] = (uint8_t)bi;
  }
  if (fast) {                                      // every pixel's colour was prepared by pal_prep: table lookups only
    for (int r = 0; r < n; r++) {
      uint8_t *row = &E.pm[uv][y + r][x]; const uint8_t *up = row - FW, *pi = pidx + r * n;
      int bi = nb[pi[0]]; row[0] = (uint8_t)bi;
      if (r) for (int c = 1; c < n; c++) { int v = nb[pi[c]]; row[c] = (uint8_t)v; ch += (v != bi) & (v != up[c]); bi = v; }
      else for (int c = 1; c < n; c++) row[c] = nb[pi[c]];
    }
    pal_est = ch * 1.0f + n * n * 0.03f;
    return;
  }
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    int bi = 0, bd = 1 << 30;
    int a = E.src[uv ? 1 : 0][y + r][x + c], b = uv ? E.src[2][y + r][x + c] : 0;
    for (int q = 0; q < m; q++) {
      int d0 = a - cols[q], d1 = uv ? b - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    E.pm[uv][y + r][x + c] = (uint8_t)bi;
    if ((c && bi != E.pm[uv][y + r][x + c - 1]) && (r && bi != E.pm[uv][y + r - 1][x + c])) ch++;
  }
  pal_est = ch * 1.0f + n * n * 0.03f;
}
static void pal_pred(int plane, int x, int y, int n, const blk_t *b, uint8_t *pred) {
  const uint8_t *col = b->pc + plane * 8;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) pred[r * n + c] = col[E.pm[plane != 0][y + r][x + c]];
}
