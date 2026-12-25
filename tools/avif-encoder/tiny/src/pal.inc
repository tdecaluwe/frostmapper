#ifndef TP_PALETTE_COVERAGE
#define TP_PALETTE_COVERAGE 0.75f   // the share of 16 samples that four colours must cover
#endif
// ================================================================ palette mode
// Palette blocks are n pixels wide; a block with sides of different length sets its height for the time its palettes are handled.
#ifdef TINY_THREE_PRICE
static int palette_height;
#define PALETTE_ROWS(n) (palette_height ? palette_height : (n))
#else
#define PALETTE_ROWS(n) (n)
#endif
static int ceil_log2i(int x) { return x < 2 ? 0 : 32 - __builtin_clz(x - 1); }
static void lit(sink_t *k, int v, int nbits) { for (int i = nbits - 1; i >= 0; i--) BIT(k, v >> i & 1); }
static void write_uniform(sink_t *k, int n, int v) {
  int l = 32 - __builtin_clz(n), m = (1 << l) - n;
  if (l == 0) return;
  if (v < m) lit(k, v, l - 1); else { lit(k, m + ((v - m) >> 1), l - 1); lit(k, (v - m) & 1, 1); }
}
static blk_t *blk_at(const uint8_t (*L)[MI], int x4, int y4) {
  if (x4 < SBX / 4) return &left_blocks[y4];
#ifdef TINY_THREE_PRICE
  if (L[y4][x4] & 128) return &rect_block(x4 * 4, y4 * 4, L[y4][x4]);
#endif
  return &E.bl[bl_index(L[y4][x4], x4 * 4, y4 * 4)];
}
template<typename Sample>
static void cache_add(Sample *c, int *n, int v) { if (*n > 0 && c[*n - 1] == v) return; c[(*n)++] = v; }

template<typename Sample>
static int merge_palette_cache(const Sample *ac, int an, const Sample *lc, int ln, Sample *cache) {
  int n = 0;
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
// Merged, sorted cache of the left and above neighbors (within a superblock row).
static TINY_TP_SIZE int pal_cache(const uint8_t (*L)[MI], int x, int y, int plane, pal_sample_t *cache) {
  const int x4 = x >> 2, y4 = y >> 2, pl = plane != 0;
  const blk_t *above = sb_y(y) ? blk_at(L, x4, y4 - 1) : NULL;
  const blk_t *left = has_left(x) ? blk_at(L, x4 - 1, y4) : NULL;
  const pal_sample_t *ac = above ? above->pc + plane * 8 : NULL;
  const pal_sample_t *lc = left ? left->pc + plane * 8 : NULL;
  return merge_palette_cache(ac, above ? above->pn[pl] : 0, lc, left ? left->pn[pl] : 0, cache);
}
static int plane_cache(int plane, int x, int y, pal_sample_t *cache) {   // (x, y) in the plane
  return pal_cache(mi_lvl, plane ? SBX + (x - SBX) * (1 << ss_x) : x, plane ? SBY + (y - SBY) * (1 << ss_y) : y, plane, cache);
}
static void delta_colors(sink_t *k, const int *col, int num, int min_val, int depth) {
  if (num <= 0) return;
  lit(k, col[0], depth);
  if (num == 1) return;
  int d[8], maxd = 0;
  for (int i = 1; i < num; i++) { d[i - 1] = col[i] - col[i - 1]; if (d[i - 1] > maxd) maxd = d[i - 1]; }
  const int min_bits = depth - 3;
  int bits = ceil_log2i(maxd + 1 - min_val);
  if (bits < min_bits) bits = min_bits;
  int range = (1 << depth) - col[0] - min_val;
  lit(k, bits - min_bits, 2);
  for (int i = 0; i < num - 1; i++) {
    lit(k, d[i] - min_val, bits);
    range -= d[i];
    int b2 = ceil_log2i(range); if (b2 < bits) bits = b2;
  }
}
// cache flags + delta-coded remainder for a sorted colour list
template<typename Sample>
static TINY_TP_SIZE void pal_colors(sink_t *k, const Sample *cache, int nc, const Sample *col, int n, int min_val, int depth) {
  uint8_t found[16] = {0}; int in[8] = {0}, nin = 0, out[8], no = 0;
  // Both lists are sorted, so each cache position can advance one scan.
  int j = 0;
  for (int i = 0; i < nc && j < n; ++i) {
    const Sample value = cache[i];
    while (j < n && col[j] < value) ++j;
    if (j < n && col[j] == value) {
      in[j++] = 1; found[i] = 1; ++nin;
    }
  }
  for (int i = 0; i < n; i++) if (!in[i]) out[no++] = col[i];
  nin = 0;
  for (int i = 0; i < nc && nin < n; i++) { BIT(k, found[i]); nin += found[i]; }
  delta_colors(k, out, no, min_val, depth);
}
template<typename Sample>
static TINY_TP_SIZE void pal_colors_v(sink_t *k, const Sample *v, int n, int depth) {
  const int range = 1 << depth, min_bits = depth - 4;
  int maxd = 0, zero = 0;
  for (int i = 1; i < n; i++) {
    int a = abs(v[i] - v[i - 1]), d = a < range - a ? a : range - a;
    if (d > maxd) maxd = d;
    if (!d) zero++;
  }
  int bits = ceil_log2i(maxd + 1); if (bits < min_bits) bits = min_bits;
  if (2 + depth + (bits + 1) * (n - 1) - zero < depth * n) {
    BIT(k, 1); lit(k, bits - min_bits, 2); lit(k, v[0], depth);
    for (int i = 1; i < n; i++) {
      if (v[i] == v[i - 1]) { lit(k, 0, bits); continue; }
      int d = abs(v[i] - v[i - 1]), sg = v[i] < v[i - 1];
      if (d <= range - d) { lit(k, d, bits); BIT(k, sg); } else { lit(k, range - d, bits); BIT(k, !sg); }
    }
  } else { BIT(k, 0); for (int i = 0; i < n; i++) lit(k, v[i], depth); }
}
// Context and promoted index depend only on four three-bit palette indices.
static uint8_t pal_contexts[8][8][8][8];

static void init_pal_contexts(void) {
  static int ready;
  if (ready) return;
  for (int left = 0; left < 8; ++left) for (int top = 0; top < 8; ++top)
    for (int diagonal = 0; diagonal < 8; ++diagonal) {
      // Left and top contribute two votes each, and diagonal one.
      // Break ties by the lower palette index.
      int first, second = -1, third = -1, context;
      if (left == top) {
        first = left;
        if (diagonal == left) context = 4;
        else { second = diagonal; context = 3; }
      } else if (diagonal == left || diagonal == top) {
        first = diagonal;
        second = diagonal == left ? top : left;
        context = 2;
      } else {
        first = left < top ? left : top;
        second = left < top ? top : left;
        third = diagonal;
        context = 1;
      }
      int remaining = 1 + (second >= 0) + (third >= 0);
      for (int color = 0; color < 8; ++color) {
        const int index = color == first ? 0 : color == second ? 1 :
                          color == third ? 2 : remaining++;
        pal_contexts[left][top][diagonal][color] = uint8_t((context << 3) | index);
      }
    }
  ready = 1;
}

static inline int pal_promote(int current, int neighbor) {
  return current == neighbor ? 0 : current + (current < neighbor);
}

// Palette probabilities stay fixed while the current superblock is searched.
static unsigned pal_map_rates_ready;
static uint16_t pal_map_rates[2][7][5 * 8];

#ifdef __wasm_simd128__
static uint8_t binary_palette_rates[2][2][16];
#endif

static TINY_TP_SIZE TINY_TP_APART const uint16_t *pal_map_rate_table(int uv, int m, const cdf_t (*cdf)[9]) {
  const unsigned bit = 1u << (uv * 7 + m - 2);
  uint16_t *rates = pal_map_rates[uv][m - 2];
  if (!(pal_map_rates_ready & bit)) {
    for (int ctx = 0; ctx < 5; ctx++)
      for (int i = 0; i < m; i++) rates[ctx * 8 + i] = (uint16_t)sym_cost(cdf[ctx], i);
#ifdef __wasm_simd128__
    if (m == 2) {
      for (int i = 0; i < 16; i++) {
        const int code = pal_contexts[i & 1][(i >> 1) & 1][(i >> 2) & 1][i >> 3];
        const uint16_t rate = rates[code];
        binary_palette_rates[uv][0][i] = (uint8_t)rate;
        binary_palette_rates[uv][1][i] = (uint8_t)(rate >> 8);
      }
    }
#endif
    pal_map_rates_ready |= bit;
  }
  return rates;
}

#ifdef __wasm_simd128__
static inline v128_t binary_palette_indices(v128_t current, v128_t left,
                                            v128_t top, v128_t diagonal) {
  const v128_t row = wasm_v128_or(left, wasm_i16x8_shl(current, 3));
  const v128_t above = wasm_v128_or(wasm_i16x8_shl(top, 1), wasm_i16x8_shl(diagonal, 2));
  return wasm_v128_or(row, above);
}

static inline v128_t binary_palette_cost(v128_t low, v128_t high, v128_t indices) {
  const v128_t low_cost = wasm_u16x8_extadd_pairwise_u8x16(wasm_i8x16_swizzle(low, indices));
  const v128_t high_cost = wasm_u16x8_extadd_pairwise_u8x16(wasm_i8x16_swizzle(high, indices));
  return wasm_u32x4_extadd_pairwise_u16x8(wasm_i16x8_add(low_cost, wasm_i16x8_shl(high_cost, 8)));
}

static int binary_palette_interior_rate(const uint8_t (*rows)[FW], int x, int n, int uv) {
  const int height = PALETTE_ROWS(n);
  const v128_t low = wasm_v128_load(binary_palette_rates[uv][0]);
  const v128_t high = wasm_v128_load(binary_palette_rates[uv][1]);
  // An out-of-range index makes the swizzle return zero. The first
  // column is priced separately, as are the unused lanes for 8px maps.
  const v128_t unused = wasm_i64x2_make(16, n == 8 ? 0x1010101010101010LL : 0);
  v128_t sum = wasm_i32x4_splat(0);
  for (int r = 1; r < height; r++) {
    const uint8_t *row = rows[r] + x, *above = rows[r - 1] + x;
    const v128_t current = n == 8 ? wasm_v128_load64_zero(row) : wasm_v128_load(row);
    const v128_t top = n == 8 ? wasm_v128_load64_zero(above) : wasm_v128_load(above);
    const v128_t left = wasm_i8x16_shuffle(current, current, 15, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14);
    const v128_t diagonal = wasm_i8x16_shuffle(top, top, 15, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14);
    const v128_t indices = wasm_v128_or(binary_palette_indices(current, left, top, diagonal), unused);
    sum = wasm_i32x4_add(sum, binary_palette_cost(low, high, indices));
    for (int c = 16; c < n; c += 16) {
      const v128_t indices = binary_palette_indices(wasm_v128_load(row + c), wasm_v128_load(row + c - 1),
                                                    wasm_v128_load(above + c), wasm_v128_load(above + c - 1));
      sum = wasm_i32x4_add(sum, binary_palette_cost(low, high, indices));
    }
  }
  return wasm_i32x4_extract_lane(sum, 0) + wasm_i32x4_extract_lane(sum, 1) +
         wasm_i32x4_extract_lane(sum, 2) + wasm_i32x4_extract_lane(sum, 3);
}
#endif

#ifdef TINY_THREE_PRICE
// How often each symbol of a palette map occurs in each of the five contexts, eight entries a context.
static void palette_map_symbols(const uint8_t (*rows)[FW], int x, int n, int height, int m, int *seen) {
  memset(seen, 0, 5 * 8 * sizeof *seen);
  for (int c = x + 1; c < x + n; ++c) ++seen[pal_promote(rows[0][c], rows[0][c - 1])];
  for (int r = 1; r < height; ++r) ++seen[pal_promote(rows[r][x], rows[r - 1][x])];
#ifdef __wasm_simd128__
  if (m == 2) {   // the 16 patterns of an entry and its three neighbours, counted by symbol: contexts 2 to 4, common and rare
    const v128_t skip = n == 8 ? wasm_i64x2_make(0xff, -1) : wasm_i64x2_make(0xff, 0);
    int rare[3] = {}, all[3] = {};
    for (int r = 1; r < height; ++r) for (int c = 0; c < n; c += 16) {
      const uint8_t *row = rows[r] + x + c, *above = rows[r - 1] + x + c;
      const auto load = [&](const uint8_t *at) { return n == 8 ? wasm_v128_load64_zero(at) : wasm_v128_load(at); };
      const v128_t own = load(row), left = load(row - 1), top = load(above), diagonal = load(above - 1);
      const v128_t sides = wasm_i8x16_ne(left, top), corner = wasm_v128_andnot(wasm_i8x16_ne(diagonal, left), sides);
      // Where the sides differ, the diagonal's colour comes first, else the sides'.
      const v128_t first = wasm_v128_bitselect(diagonal, left, sides), odd = wasm_i8x16_ne(own, first);
      const v128_t off = c ? wasm_i32x4_splat(0) : skip;
      const unsigned valid = ~wasm_i8x16_bitmask(off) & 0xffff, two = wasm_i8x16_bitmask(sides) & valid,
                     three = wasm_i8x16_bitmask(corner) & valid, miss = wasm_i8x16_bitmask(odd) & valid;
      all[0] += __builtin_popcount(two); all[1] += __builtin_popcount(three); all[2] += __builtin_popcount(valid & ~two & ~three);
      rare[0] += __builtin_popcount(two & miss); rare[1] += __builtin_popcount(three & miss); rare[2] += __builtin_popcount(miss & ~two & ~three);
    }
    for (int i = 0; i < 3; ++i) { seen[8 * (i + 2)] += all[i] - rare[i]; seen[8 * (i + 2) + 1] += rare[i]; }
    return;
  }
#endif
  for (int r = 1; r < height; ++r) {
    const uint8_t *row = rows[r], *above = rows[r - 1];
    for (int c = x + 1; c < x + n; ++c) ++seen[pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]]];
  }
}
#endif
static uint64_t map_price_key[512];   // prices of 64x64 palette maps; kept from one image to the next
static int map_price[512];
#ifdef TINY_BENCH
extern "C" void tiny_bench_cold_start(void) { memset(map_price_key, 0, sizeof map_price_key); }
#endif
static void pal_map_code(sink_t *k, int uv, int x, int y, int n, int m) {
  const int height = PALETTE_ROWS(n);
  WK(pal_map_px, n * height);
  init_pal_contexts();
  const uint8_t (*rows)[FW] = E.pm[uv] + y;
  write_uniform(k, m, rows[0][x]);
  cdf_t (*cdf)[9] = uv ? E.mc.pal_uv_color[m - 2] : E.mc.pal_y_color[m - 2];
  if (!k->rc && n == 64) {
    // A 64x64 block is priced by prediction and mode bits alone, and its map is most of those bits. Over 4095
    // symbols the range coder's per-symbol CDF adaptation makes a flat map far cheaper than its first symbols'
    // probabilities say (frozen CDFs overcharged such maps by about a third and split them needlessly), so these
    // maps are priced as the coder codes them: same scan, same adaptation on a local copy. Smaller maps are
    // priced from their symbol counts below (three-price), or by the frozen CDFs. Identical maps recur (the same block priced again, flat
    // maps anywhere), so prices are cached by the map's content and the CDFs it starts from.
    uint64_t h = 0x9e3779b97f4a7c15ull * (uint64_t)(n * 16 + m * 2 + uv + 1);
    for (int i = 0; i < 5; i++)
      for (int s = 0; s <= m; s++) h = (h ^ cdf[i][s]) * 0xff51afd7ed558ccdull;   // entries and counter
    for (int r = 0; r < n; r++)
      for (int c = 0; c < n; c += 8) { uint64_t w; memcpy(&w, rows[r] + x + c, 8); h = (h ^ w) * 0xc4ceb9fe1a85ec53ull; h ^= h >> 29; }
    const int slot = (int)(h >> 55);
    if (map_price_key[slot] == h) { k->cost += map_price[slot]; return; }
    // Each context adapts only on its own symbols, so the map splits into five streams in scan order; each
    // stream is then replayed with its CDF in a register. lane 0 of the CDF holds the implicit 32768, lane
    // i + 1 entry i, lanes past m stay zero; adapt() moves lanes 1..s up and the rest down.
    static uint8_t codes[64 * 64], stream[5][64 * 64];
    for (int c = 1; c < n; c++) codes[c] = (uint8_t)pal_promote(rows[0][x + c], rows[0][x + c - 1]);
    for (int r = 1; r < n; r++) {
      const uint8_t *row = rows[r] + x, *above = rows[r - 1] + x;
      uint8_t *out = codes + r * 64;
      out[0] = (uint8_t)pal_promote(row[0], above[0]);
      for (int c = 1; c < n; c++) out[c] = pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]];
    }
    int len[5] = {0, 0, 0, 0, 0};
    for (int kk = 1; kk < 2 * n - 1; kk++) {
      const int j0 = kk < n - 1 ? kk : n - 1, j1 = kk - n + 1 > 0 ? kk - n + 1 : 0;
      const uint8_t *code = codes + (kk - j0) * 64 + j0;
      for (int j = j0; j >= j1; j--, code += 63) stream[*code >> 3][len[*code >> 3]++] = *code & 7;
    }
    typedef int16_t v8 __attribute__((vector_size(16)));
    typedef uint16_t v8u __attribute__((vector_size(16)));
    const v8 lane = {0, 1, 2, 3, 4, 5, 6, 7};
    const int base = 4 + (m > 3);
    int sum = 0;
    for (int ctx = 0; ctx < 5; ctx++) {
      const uint8_t *sym = stream[ctx];
      const int total = len[ctx];
      if (!total) continue;
      uint16_t w[16] __attribute__((aligned(16)));
      for (int s = 0; s < 16; s++) w[s] = !s ? 32768 : s < m ? cdf[ctx][s - 1] : 0;
      v8u v = *(v8u *)w;
      int cnt = cdf[ctx][m], i = 0;
      for (; i < total && cnt < 32; i++, cnt++) {   // the adaptation rate still changes with the count
        *(v8u *)w = v;
        const int s = sym[i], rate = base + (cnt >> 4);
        sum += cost_tab[(w[s] - w[s + 1] + 16) >> 5];
        const v8u up = (v8u)(lane <= (int16_t)s);
        v += (((32768 - v) >> rate) & up) - ((v >> rate) & ~up);
      }
      const int rate = base + 2;
      while (i < total) {   // a run of one symbol: its two bounding entries priced as scalars
        const int s = sym[i];
        *(v8u *)w = v;
        int hi = w[s], lo = w[s + 1];
        const v8u up = (v8u)(lane <= (int16_t)s);
        do {
          const int symbol_cost = cost_tab[(hi - lo + 16) >> 5], toward_high = (32768 - hi) >> rate, toward_low = lo >> rate;
          if (!(toward_high | toward_low)) {   // the nearest entries no longer move, so none does: the rest of the run costs the same each
            const int begin = i;
            while (++i < total && sym[i] == s) {}
            sum += (i - begin) * symbol_cost;
            break;
          }
          sum += symbol_cost; hi += toward_high; lo -= toward_low;
          v += (((32768 - v) >> rate) & up) - ((v >> rate) & ~up);
        } while (++i < total && sym[i] == s);
      }
    }
    map_price_key[slot] = h;
    map_price[slot] = sum;
    k->cost += sum;
    return;
  }
  if (!k->rc) {
    // Decision-time CDFs are fixed. Row order keeps reads contiguous and
    // produces the same integer sum as the range coder's diagonal scan.
#ifdef TINY_THREE_PRICE
    // The coder adapts to a map while it codes it, so tables that others taught badly make it dear only at first.
    // Priced as they stand, one noisy palette could price all later ones out of the picture. The excess over the map's own
    // entropy fades with the symbols of a context, and learning costs some bits. Fitted to replays: an error of 12 bits
    // instead of 74 on contexts of 256 symbols and more.
    // Luma only, and not in lossless files, whose trials are fitted to the plain price. Chroma maps priced so, or by an exact
    // replay, won blocks that made some pictures 1 to 2 % larger and gained nothing on average.
    const uint16_t *rates = pal_map_rate_table(uv, m, cdf);
    int seen[5 * 8];
    palette_map_symbols(rows, x, n, height, m, seen);
    float bits = 0;
    for (int ctx = 0; ctx < 5; ++ctx) {
      const int *of = seen + 8 * ctx, learnt = cdf[ctx][m];
      int total = 0, frozen = 0, own = 0;
      for (int i = 0; i < m; ++i) total += of[i], frozen += of[i] * rates[8 * ctx + i];
      if (!total) continue;
      if (E.lossless || uv) { bits += float(frozen); continue; }   // as the tables stand: see above
      for (int i = 0; i < m; ++i) if (of[i]) own += of[i] * cost_tab[(of[i] * 1024 + total / 2) / total];
      const float fade = 29 + 0.1f * float(learnt), excess = float(frozen > own ? frozen - own : 0);
      bits += float(own) + excess * fade / (fade + float(total)) + 0.247f * float((m - 1) * cost_tab[8 * 1024 / (8 + total)]);
    }
    k->cost += int(bits);
    return;
#else
    const uint16_t *costs = pal_map_rate_table(uv, m, cdf);
    int sum = 0;
    for (int c = x + 1; c < x + n; c++)
      sum += costs[pal_promote(rows[0][c], rows[0][c - 1])];
#ifdef __wasm_simd128__
    if (m == 2) {
      for (int r = 1; r < height; r++) sum += costs[pal_promote(rows[r][x], rows[r - 1][x])];
      k->cost += sum + binary_palette_interior_rate(rows, x, n, uv);
      return;
    }
#endif
    for (int r = 1; r < height; r++) {
      const uint8_t *row = rows[r], *above = rows[r - 1];
      sum += costs[pal_promote(row[x], above[x])];
      for (int c = x + 1; c < x + n; c++) {
        int code = pal_contexts[row[c - 1]][above[c]][above[c - 1]][row[c]];
        sum += costs[code];
      }
    }
    k->cost += sum;
    return;
#endif
  }
  for (int kk = 1; kk < n + height - 1; kk++)
    for (int j = kk < n - 1 ? kk : n - 1; j >= (kk - height + 1 > 0 ? kk - height + 1 : 0); j--) {
      int r = kk - j, c = x + j;
      int code;
      if (!r) code = pal_promote(rows[0][c], rows[0][c - 1]);
      else if (!j) code = pal_promote(rows[r][c], rows[r - 1][c]);
      else code = pal_contexts[rows[r][c - 1]][rows[r - 1][c]][rows[r - 1][c - 1]][rows[r][c]];
      S(k, cdf[code >> 3], code & 7, m);
    }
}
static void pal_uv_entries(sink_t *k, int bctx, const pal_sample_t *cache, int nc,
                           const pal_sample_t *colors, int m) {
  S(k, E.mc.pal_uv_size[bctx], m - 2, 7);
  pal_colors(k, cache, nc, colors, m, 0, g_sample_depth);
  pal_colors_v(k, colors + 8, m, g_sample_depth);
}
// How many of the blocks above and to the left use a luma palette.
static TINY_TP_SIZE TINY_TP_APART int palette_context(const uint8_t (*L)[MI], int x, int y) {
  const int x4 = x >> 2, y4 = y >> 2;
  int ctx = 0;
  if (has_above(y)) ctx += sb_y(y) ? blk_at(L, x4, y4 - 1)->pn[0] > 0 : above_palette[x4];
  if (has_left(x)) ctx += blk_at(L, x4 - 1, y4)->pn[0] > 0;
  return ctx;
}
// palette syntax of one block: flags, sizes, colours (phase 0) and colour maps (phase 1)
static TINY_TP_SIZE void pal_info(sink_t *k, const uint8_t (*L)[MI], int x, int y, int n, const blk_t *b) {
#ifdef TINY_THREE_PRICE
  const int bctx = ilog2(n * PALETTE_ROWS(n)) - 6;   // blocks of 64 samples and more
  if (bctx < 0) return;
#else
  if (n < 8) return;
  const int bctx = 2 * (ilog2(n) - 3);
#endif
  if (b->ymode == DC_PRED) {
    S(k, E.mc.pal_y_mode[bctx][palette_context(L, x, y)], b->pn[0] > 0, 2);
    if (b->pn[0]) {
      S(k, E.mc.pal_y_size[bctx], b->pn[0] - 2, 7);
      pal_sample_t cache[16]; int nc = pal_cache(L, x, y, 0, cache);
      pal_colors(k, cache, nc, b->pc, b->pn[0], 1, g_sample_depth);
    }
  }
  if (!E.mono && has_chroma(x, y, n, PALETTE_ROWS(n)) && b->uvmode == DC_PRED) {
    S(k, E.mc.pal_uv_mode[b->pn[0] > 0], b->pn[1] > 0, 2);
    if (b->pn[1]) {
      pal_sample_t cache[16];
      const int nc = pal_cache(L, x, y, 1, cache);
      pal_uv_entries(k, bctx, cache, nc, b->pc + 8, b->pn[1]);
    }
  }
}
static int pal_log2tab[9] = {0, 0, 256, 406, 512, 594, 662, 720, 768};   // log2(m) in 1/256 bit
static TINY_TP_SIZE TINY_WASM_NOINLINE int palette_map_transitions(int uv, int x, int y, int n) {
  const int height = PALETTE_ROWS(n);
  int ch = 0;
  for (int r = 1; r < height; r++) {                    // row 0 and column 0 never count
    const uint8_t *row = &E.pm[uv][y + r][x], *up = row - FW;
#ifdef __wasm_simd128__
    // Count interior pixels that differ from both left and above.
    const v128_t first = n == 8 ? wasm_v128_load64_zero(row) : wasm_v128_load(row);
    const v128_t top = n == 8 ? wasm_v128_load64_zero(up) : wasm_v128_load(up);
    const v128_t left = wasm_i8x16_shuffle(first, first, 0, 0, 1, 2, 3, 4, 5, 6,
                                                         7, 8, 9, 10, 11, 12, 13, 14);
    // Omit column zero and, for 8x8 blocks, the unused lanes.
    const unsigned first_mask = n == 8 ? 0xfeu : 0xfffeu;
    const v128_t first_changes = wasm_v128_and(wasm_i8x16_ne(first, left), wasm_i8x16_ne(first, top));
    ch += __builtin_popcount(wasm_i8x16_bitmask(first_changes) & first_mask);
    for (int c = 16; c < n; c += 16) {
      const v128_t center = wasm_v128_load(row + c);
      const v128_t changes = wasm_v128_and(wasm_i8x16_ne(center, wasm_v128_load(row + c - 1)),
                                           wasm_i8x16_ne(center, wasm_v128_load(up + c)));
      ch += __builtin_popcount(wasm_i8x16_bitmask(changes));
    }
#else
    for (int c = 1; c < n; c++) ch += (row[c] != row[c - 1]) & (row[c] != up[c]);
#endif
  }
  return ch;
}

// decision-time estimate of a colour map
static void pal_map_est(sink_t *k, int uv, int x, int y, int n, int m) {
  const int height = PALETTE_ROWS(n);
  const int ch = palette_map_transitions(uv, x, y, n);
  k->cost += ch * 279 + (int)(ch * 1.455f * pal_log2tab[m]) + (n * height - ch) * 58 + 17 * 256;
}
static TINY_WASM_SIZE void pal_map(sink_t *k, int uv, int x, int y, int n, int m) {
  if (n < 8 || !m) return;
  if (E.settings->pf && !k->rc) pal_map_est(k, uv, x, y, n, m);
  else pal_map_code(k, uv, x, y, n, m);
}

// Save and restore palette maps between the frame stride and a packed block.
static TINY_WASM_NOINLINE void copy_palette_map(uint8_t *dst, int dst_stride, const uint8_t *src,
                                              int src_stride, int n) {
  const int height = PALETTE_ROWS(n);
  for (int row = 0; row < height; ++row)
    memcpy(dst + row * dst_stride, src + row * src_stride, n);
}

// The chroma map of the block at luma position (x, y).
static void chroma_pal_map(sink_t *k, int x, int y, int n, int m) {
#ifdef TINY_THREE_PRICE
  const int kept = palette_height;
  palette_height = PALETTE_ROWS(n) >> ss_y;
#endif
  pal_map(k, 1, plane_x(1, x), plane_y(1, y), n >> ss_x, m);
#ifdef TINY_THREE_PRICE
  palette_height = kept;
#endif
}
static void pal_maps(sink_t *k, int x, int y, int n, const blk_t *b) {
  pal_map(k, 0, x, y, n, b->pn[0]);
  chroma_pal_map(k, x, y, n, b->pn[1]);
}
// The map of a square block: kept beside the window and put back.
static TINY_TP_APART void keep_palette_map(uint8_t *map, int q, int x, int y, int n, bool restore) {
  uint8_t *const live = &E.pm[q][plane_y(q, y)][plane_x(q, x)];
  const int w = q ? n >> ss_x : n;
#ifdef TINY_THREE_PRICE
  palette_height = q ? n >> ss_y : 0;
#endif
  if (restore) copy_palette_map(live, FW, map, w, w); else copy_palette_map(map, w, live, FW, w);
#ifdef TINY_THREE_PRICE
  palette_height = 0;
#endif
}

// ---------------------------------------------------------------- encoder side
// Distinct (Y) or (U,V) values of the block with pixel counts; nu = 0 when too many to be worth a palette.
#ifdef TINY_THREE_PRICE
static int pu[128 + 64][2], pcnt[128 + 64], pnu, pnu_cur;   // the limit is checked after every row
#else
static int pu[128][2], pcnt[128], pnu, pnu_cur;
#endif
#ifdef TINY_WIDE_LOSSLESS
static uint8_t ptab[512 * 512];
#else
static uint8_t ptab[256 * 256];
#endif
static uint8_t pidx[64 * 64];             // unique-colour index of every pixel of the prepared block
static int ptag_uv = -1, ptag_x, ptag_y, ptag_n, ptag_limit;
static int palette_seed_count, palette_seed_index[8];
static int palette_seed_distance[128], palette_seed_weight[128];
template<int N = 4>
static int top_palette_count(const int *counts, unsigned distinct) {
  int top[N]{};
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
  int sum = 0;
  for (int value : top) sum += value;
  return sum;
}

// Screen photo blocks on a regular 4x4 sample before building a full histogram.
static bool concentrated_palette_sample(int uv, int x, int y, int n, float coverage) {
  const int height = PALETTE_ROWS(n);
  unsigned colors[16], distinct = 0;
  int counts[16]{};
  const int stride = n / 4, down = height / 4;
#ifdef TINY_THREE_PRICE
  WK(pal_prep_px, 96);
#else
  WK(pal_prep_px, 16);
#endif
  for (int r = down / 2; r < height; r += down) {
    for (int c = stride / 2; c < n; c += stride) {
      unsigned color = E.src[uv ? 1 : 0][y + r][x + c];
      if (uv) color = (color << 8) | E.src[2][y + r][x + c];
      unsigned i = 0;
      while (i < distinct && colors[i] != color) ++i;
#ifdef TINY_THREE_PRICE
      if (i == distinct && distinct >= 4 + 16 * (1 - coverage)) return false;   // one more colour, and no four can cover enough of 16 samples
#endif
      if (i == distinct) colors[distinct++] = color;
      ++counts[i];
    }
  }
  return top_palette_count(counts, distinct) >= coverage * 16;
}

static inline int palette_slot(int uv, int chroma_re, int shift, int a, int b) {
  if (!uv) return a;
  // YCgCo-Re chroma occupies [257, 767]. GBR10 is 4 * byte plus
  // at most 3, so shifting recovers the original byte without collisions.
  return chroma_re ? (a - 256) * 512 + (b - 256) : ((a >> shift) << 8) | (b >> shift);
}

template<typename Sample>
static TINY_TP_SIZE TINY_TP_APART int pal_collect(const Sample (*source)[FH][FW], int uv, int x, int y, int n, int limit) {
  const int height = PALETTE_ROWS(n);
#ifndef TINY_THREE_PRICE
  WK(pal_prep_px, n * height);
#endif
  const int shift = sizeof(Sample) > 1 ? 2 : 0;
#ifdef TINY_WIDE_LOSSLESS
  const int chroma_re = shift && uv && wide_chroma_re;
#else
  const int chroma_re = 0;
#endif
  int nu = 0, ok = 1;
  if (!uv && n >= 8 && uniform(&source[0][y][x], n, PALETTE_ROWS(n))) {
    pu[0][0] = source[0][y][x]; pu[0][1] = 0;
    pcnt[0] = n * PALETTE_ROWS(n);
    memset(pidx, 0, n * PALETTE_ROWS(n));
    return 1;
  }
#ifdef TINY_THREE_PRICE
  // Whether a pixel's colour is new follows no pattern: no branch on it.
  memset(pcnt, 0, (limit + n) * sizeof *pcnt);
  int row = 0;
  for (; row < height && ok; ++row) {
    for (int c = 0; c < n; ++c) {
      const int a = source[uv ? 1 : 0][y + row][x + c], b = uv ? source[2][y + row][x + c] : 0;
      uint8_t *entry = &ptab[palette_slot(uv, chroma_re, shift, a, b)];
      const int known = *entry, t = known ? known : nu + 1;
      pu[nu][0] = a; pu[nu][1] = b;
      *entry = uint8_t(t);
      nu += !known;
      ++pcnt[t - 1];
      pidx[row * n + c] = uint8_t(t - 1);
    }
    ok = nu <= limit;
  }
  WK(pal_prep_px, n * row);
#else
  for (int r = 0; r < height && ok; r++) for (int c = 0; c < n; c++) {
    const int a = source[uv ? 1 : 0][y + r][x + c];
    const int b = uv ? source[2][y + r][x + c] : 0;
    uint8_t *entry = &ptab[palette_slot(uv, chroma_re, shift, a, b)];
    int t = *entry - 1;
    if (t < 0) {
      if (nu == limit) { ok = 0; break; }
      t = nu;
      *entry = (uint8_t)(nu + 1);
      pu[nu][0] = a;
      pu[nu][1] = b;
      pcnt[nu++] = 0;
    }
    pcnt[t]++;
    pidx[r * n + c] = (uint8_t)t;
  }
#endif
  // Clear the occupied entries even when the palette exceeded its limit.
  for (int i = 0; i < nu; i++) ptab[palette_slot(uv, chroma_re, shift, pu[i][0], pu[i][1])] = 0;
  return ok ? nu : 0;
}

#ifdef TINY_THREE_PRICE
static bool exact_palettes_only;   // of the lossless luma block at hand
#endif
static int pal_prep(int uv, int x, int y, int n) {
#ifndef TINY_THREE_PRICE   // there every palette is a priced trial, whatever the image
  if (PH(ph_pal)) {
#ifdef TINY_STATS
    if (E.settings->ph_pal >= 0) return 0;
#endif
    if (E.lossless || E.aux || !(E.settings->p4 > 0)) return 0;
  }
#endif
  // Where only exact luma palettes are allowed, the ninth color rules out the leaf.
#ifdef TINY_THREE_PRICE
  const int limit = !uv && E.lossless && (exact_palettes_only || !E.settings->llr || n > (4 << E.settings->llm)) ? 8 : 128;
#else
  const int limit = !uv && E.lossless && (!E.settings->llr || n > (4 << E.settings->llm)) ? 8 : 128;
#endif
  if (ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n && ptag_limit == limit) {
    pnu_cur = pnu;
    return pnu;
  }
  palette_seed_count = 0;
#ifndef TINY_THREE_PRICE
  if (PH(ph_pal) && !concentrated_palette_sample(uv, x, y, n, E.settings->p4)) {
    ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n; ptag_limit = limit;
    pnu = pnu_cur = 0;
    return 0;
  }
#endif
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10) pnu = pal_collect(wide_source, uv, x, y, n, limit);
  else
#endif
    pnu = pal_collect(E.src, uv, x, y, n, limit);
  pnu_cur = pnu;
  ptag_uv = uv; ptag_x = x; ptag_y = y; ptag_n = n; ptag_limit = limit;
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
  int16_t limits[8];
  for (int i = 0; i < 8; i++) limits[i] = (1 << g_sample_depth) - 1;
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
  pal_sample_t cache[16];
  const int cached = plane_cache(plane, ptag_x, ptag_y, cache);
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

#ifdef __wasm_simd128__
typedef struct { v128_t low, high; } uv_palette_lanes;

static inline uv_palette_lanes uv_lanes(const int16_t *pairs) {
  const uv_palette_lanes result = {wasm_v128_load(pairs), wasm_v128_load(pairs + 8)};
  return result;
}

static inline int nearest_uv_lanes(uv_palette_lanes centers, int u, int v) {
  // Each dot product sums the squared U and V differences for one center.
  const v128_t pair = wasm_i32x4_splat(u | (v << 16));
  const v128_t lo = wasm_i16x8_sub(pair, centers.low);
  const v128_t hi = wasm_i16x8_sub(pair, centers.high);
  const v128_t dl = wasm_i32x4_dot_i16x8(lo, lo);
  const v128_t dh = wasm_i32x4_dot_i16x8(hi, hi);
  v128_t minimum = wasm_i32x4_min(dl, dh);
  minimum = wasm_i32x4_min(minimum, wasm_i32x4_shuffle(minimum, minimum, 2, 3, 0, 1));
  minimum = wasm_i32x4_min(minimum, wasm_i32x4_shuffle(minimum, minimum, 1, 0, 3, 2));
  const unsigned ties = (unsigned)wasm_i32x4_bitmask(wasm_i32x4_eq(dl, minimum)) |
                        (unsigned)wasm_i32x4_bitmask(wasm_i32x4_eq(dh, minimum)) << 4;
  return __builtin_ctz(ties);
}
#endif

#ifdef TINY_THREE_PRICE
#define PALETTE_PAIR(uv) 1
#else
#define PALETTE_PAIR(uv) ((uv) ? 2 : 1)
#endif
// Builds a palette from the prepared distinct values. k = 0: exact colour set (<= 8 distinct),
// else weighted k-means with k clusters. Returns the number of colours (0 = unusable).
static int pal_build(int uv, int k, pal_sample_t *cols) {
  int nu = pnu, cen[8][2], m;
  if (nu < 2) {
    // AV1 palettes need at least two entries. An exact one-color
    // lossless palette gets one adjacent, unused entry.
    if (nu == 1 && !k && E.lossless) {
      const int max_sample = (1 << g_sample_depth) - 1;
      const int value = pu[0][0];
      cols[0] = value < max_sample ? value : max_sample - 1;
      cols[1] = cols[0] + 1;
      if (uv) cols[8] = cols[9] = pu[0][1];
      return 2;
    }
    return 0;
  }
  WK(pal_build_ops, nu);
  if (k == 0) {
    if (nu > 8) return 0;
    m = nu; for (int i = 0; i < m; i++) { cen[i][0] = pu[i][0]; cen[i][1] = pu[i][1]; }
  } else {
    if (nu <= k) return 0;
    m = k;
    // Each palette size uses a prefix of the same seed sequence.
    // Keep work estimates comparable to the existing feedback calibration.
    WK(pal_build_ops, nu * m * PALETTE_PAIR(uv));
    const int weighted = g_sample_depth > 8 && E.lossless;
    if (!palette_seed_count) {
      int first = 0;
      for (int i = 0; i < nu; i++) {
        if (pcnt[i] > pcnt[first]) first = i;
        palette_seed_distance[i] = 1 << 30;
        // Logarithmic weights favor frequent colors while still keeping distant colors.
        if (weighted) palette_seed_weight[i] = 32 - __builtin_clz((unsigned)pcnt[i]);
      }
      palette_seed_index[palette_seed_count++] = first;
    }
    while (palette_seed_count < m) {
      const int *last = pu[palette_seed_index[palette_seed_count - 1]];
      int best = 0, best_score = -1;
      for (int p = 0; p < nu; p++) {
        const int da = pu[p][0] - last[0], db = pu[p][1] - last[1];
        const int dist = da * da + db * db;
        if (dist < palette_seed_distance[p]) palette_seed_distance[p] = dist;
        const int score = weighted ? palette_seed_distance[p] * palette_seed_weight[p] : palette_seed_distance[p];
        if (score > best_score) { best_score = score; best = p; }
      }
      palette_seed_index[palette_seed_count++] = best;
    }
    for (int i = 0; i < m; i++) {
      const int *seed = pu[palette_seed_index[i]];
      cen[i][0] = seed[0];
      cen[i][1] = seed[1];
    }
    const int iterations = BLOCK_COUNT(pit, ptag_x, ptag_y, ilog2(ptag_n) - 2);
    for (int it = 0; it < iterations; it++) {
      WK(pal_build_ops, nu * m * PALETTE_PAIR(uv));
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
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_THREE_PRICE)
        if ((same || it + 1 == iterations) && E.budget_floor && ptag_n <= 16 &&
            (E.quality <= 44 || (E.quality >= 54 && E.quality <= 66) || E.quality >= 76))
          prefer_cached_centers(cen, sum, cnt, m, 0, E.quality <= 44 ? 5.0f : 8.0f);
#endif
        if (same) break;                             // centres fixed: every further iteration repeats this one
        continue;
      }
#ifdef __wasm_simd128__
      int16_t pairs[16];
      for (int q = 0; q < 8; q++) {
        pairs[2 * q] = (int16_t)(q < m ? cen[q][0] : 16384);
        pairs[2 * q + 1] = (int16_t)(q < m ? cen[q][1] : 16384);
      }
      const uv_palette_lanes centers = uv_lanes(pairs);
      for (int p = 0; p < nu; p++) {
        const int u = pu[p][0], v = pu[p][1];
        const int bi = nearest_uv_lanes(centers, u, v);
        sum[bi][0] += u * pcnt[p]; sum[bi][1] += v * pcnt[p]; cnt[bi] += pcnt[p];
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
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_THREE_PRICE)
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
  // Lossless UV palettes can signal equal U values with different V values.
  // Preserve the 8-bit approximate search and allow equal U for wide centers.
  const int allow_equal_u = uv && E.lossless && (k == 0 || g_sample_depth > 8);
  for (int i = 0; i < m; i++) {
    int v0 = cen[i][0];
    if (!allow_equal_u && m2 && v0 <= cols[m2 - 1]) {
      v0 = cols[m2 - 1] + 1;
      if (v0 >= (1 << g_sample_depth)) continue;
    }
    cols[m2] = v0; if (uv) cols[8 + m2] = cen[i][1];
    m2++;
  }
  return m2 >= 2 ? m2 : 0;
}
static float pal_est;   // rough lower bound of the colour-map bits of the last pal_map_fill

static inline void update_palette_map_estimate(int uv, int x, int y, int n) {
  const int height = PALETTE_ROWS(n);
#ifdef TINY_THREE_PRICE
  if (E.aux && !E.lossless)   // the colour search prices maps exactly
#else
  if (!E.lossless)
#endif
    pal_est = palette_map_transitions(uv, x, y, n) * 1.0f + n * height * 0.03f;
}

// The prepared colours and their byte-sized indices are independent of sample width.
#ifndef TINY_WIDE_LOSSLESS
// Keep one emitted fill routine in the 8-bit module.
TINY_WASM_NOINLINE
#endif
static void pal_map_fill_prepared(int uv, int x, int y, int n, const pal_sample_t *cols, int m) {
  const int height = PALETTE_ROWS(n);
  uint8_t nb[128];
#ifdef __wasm_simd128__
  if (!uv) {
    // Sorted luma centers meet at their integer midpoints. A value
    // exactly at a midpoint belongs to the lower palette index.
    int16_t limit[8];
    for (int i = 0; i < 8; i++) limit[i] = (1 << g_sample_depth) - 1;
    for (int q = 1; q < m; ++q) limit[q - 1] = (cols[q - 1] + cols[q]) >> 1;
    const v128_t boundaries = wasm_v128_load(limit);
    for (int u = 0; u < pnu; ++u) {
      const v128_t color = wasm_i16x8_splat(pu[u][0]);
      nb[u] = (uint8_t)__builtin_popcount(wasm_i16x8_bitmask(wasm_i16x8_gt(color, boundaries)));
    }
  } else {
    int16_t pairs[16];
    for (int q = 0; q < 8; q++) {
      pairs[2 * q] = (int16_t)(q < m ? cols[q] : 16384);
      pairs[2 * q + 1] = (int16_t)(q < m ? cols[8 + q] : 16384);
    }
    const uv_palette_lanes centers = uv_lanes(pairs);
    for (int u = 0; u < pnu; u++) nb[u] = (uint8_t)nearest_uv_lanes(centers, pu[u][0], pu[u][1]);
  }
#else
  for (int u = 0; u < pnu; u++) {        // nearest colour once per distinct value
    int bi = 0, bd = 1 << 30;
    for (int q = 0; q < m; q++) {
      int d0 = pu[u][0] - cols[q], d1 = uv ? pu[u][1] - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    nb[u] = (uint8_t)bi;
  }
#endif
#ifdef __wasm_simd128__
  if (pnu <= 32) {
    const int use_high = pnu > 16;
    const int padded = use_high ? 32 : 16;
    memset(nb + pnu, 0, padded - pnu);
    const v128_t low = wasm_v128_load(nb);
    const v128_t high = use_high ? wasm_v128_load(nb + 16) : wasm_i8x16_splat(0);
    for (int r = 0; r < height; r++) {
      uint8_t *dst = &E.pm[uv][y + r][x];
      const uint8_t *src = pidx + r * n;
      const int step = n == 8 ? 8 : 16;
      for (int c = 0; c < n; c += step) {
        const v128_t indices = n == 8 ? wasm_v128_load64_zero(src + c) : wasm_v128_load(src + c);
        v128_t values = wasm_i8x16_swizzle(low, indices);
        if (use_high) {
          const v128_t next = wasm_i8x16_sub(indices, wasm_i8x16_splat(16));
          values = wasm_v128_or(values, wasm_i8x16_swizzle(high, next));
        }
        if (n == 8) wasm_v128_store64_lane(dst + c, values, 0);
        else wasm_v128_store(dst + c, values);
      }
    }
    update_palette_map_estimate(uv, x, y, n);
    return;
  }
#endif
  for (int r = 0; r < height; r++) {
    uint8_t *dst = &E.pm[uv][y + r][x];
    const uint8_t *src = pidx + r * n;
    for (int c = 0; c < n; c++) dst[c] = nb[src[c]];
  }
  update_palette_map_estimate(uv, x, y, n);
}

template<typename Sample>
static void pal_map_fill_samples(const Sample (*source)[FH][FW], int uv, int x, int y, int n,
                                 const pal_sample_t *cols, int m) {
  const int height = PALETTE_ROWS(n);
  int ch = 0;
  for (int r = 0; r < height; r++) for (int c = 0; c < n; c++) {
    int bi = 0, bd = 1 << 30;
    int a = source[uv ? 1 : 0][y + r][x + c], b = uv ? source[2][y + r][x + c] : 0;
    for (int q = 0; q < m; q++) {
      int d0 = a - cols[q], d1 = uv ? b - cols[8 + q] : 0, d = d0 * d0 + d1 * d1;
      if (d < bd) { bd = d; bi = q; }
    }
    E.pm[uv][y + r][x + c] = (uint8_t)bi;
    if (!E.lossless && c && r && bi != E.pm[uv][y + r][x + c - 1] && bi != E.pm[uv][y + r - 1][x + c]) ch++;
  }
  if (!E.lossless) pal_est = ch * 1.0f + n * height * 0.03f;
}

static TINY_TP_SIZE void pal_map_fill(int uv, int x, int y, int n, const pal_sample_t *cols, int m) {
  const int height = PALETTE_ROWS(n);
#ifndef TINY_THREE_PRICE
  WK(pal_fill_px, n * height);
#endif
  if (pnu > 0 && ptag_uv == uv && ptag_x == x && ptag_y == y && ptag_n == n) {
#ifdef TINY_THREE_PRICE
    WK(pal_fill_px, (pnu <= 32 ? n * height / 4 : 3 * n * height / 2) >> !E.lossless);   // up to 32 colours are looked up 16 pixels at a time; lossless prices are fitted to the full count
#endif
    pal_map_fill_prepared(uv, x, y, n, cols, m);
    return;
  }
#ifdef TINY_THREE_PRICE
  WK(pal_fill_px, n * height);
#endif
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10) {
    pal_map_fill_samples(wide_source, uv, x, y, n, cols, m);
    return;
  }
#endif
  pal_map_fill_samples(E.src, uv, x, y, n, cols, m);
}
#ifdef TINY_THREE_PRICE
// ---- Luma palettes of every size (three-price colour frames).
// The block's distinct luma values, sorted, with running sums: any interval's pixel count, mean and squared
// error follow from two entries. Merging the two neighbouring intervals that add the least squared error, down
// from one per value, gives a starting palette of every size in one pass; a few nearest-colour rounds on the
// interval bounds then finish each size without looking at the pixels again.
struct PaletteSizes {
  int values, sorted[128], count[129], sum[129], square[129];
  uint32_t occupied[33];                              // the values, a bit each
  uint8_t before[33];                                 // how many of them the words before hold
  uint8_t seed[9][9];                                 // seed[m]: the m + 1 bounds of the m intervals

  // How many values are no larger than v.
  int rank(int v) const { const unsigned next = unsigned(v + 1); return before[next >> 5] + __builtin_popcount(occupied[next >> 5] & ((1u << (next & 31)) - 1)); }
  TINY_WASM_SIZE void prepare() {
    values = pnu;
    WK(pal_build_ops, 8 * pnu);
    const int groups = 1 << (g_sample_depth - 5);
    int weight[1024];
    memset(occupied, 0, sizeof occupied);
    for (int i = 0; i < pnu; ++i) {
      const unsigned value = pu[i][0];
      occupied[value >> 5] |= 1u << (value & 31);
      weight[value] = pcnt[i];
    }
    count[0] = sum[0] = square[0] = 0;
    int i = 0;
    for (int group = 0; group < groups; ++group) {
      before[group] = uint8_t(i);
      for (uint32_t remaining = occupied[group]; remaining; remaining &= remaining - 1, ++i) {
        const int value = 32 * group + __builtin_ctz(remaining), pixels = weight[value];
        sorted[i] = value;
        count[i + 1] = count[i] + pixels;
        sum[i + 1] = sum[i] + pixels * value;
        square[i + 1] = square[i] + pixels * value * value;
      }
    }
    before[groups] = uint8_t(i);
    if (pnu <= 8) for (int i = 0; i <= pnu; ++i) seed[pnu][i] = (uint8_t)i;
  }

  // Seeds the sizes down to the smallest whose squared error stays within the limit and returns that size, 9
  // when no palette of up to 8 colours does.
  TINY_WASM_SIZE int merge(float limit) {
    uint8_t bound[129 + 16];
    float cost[128 + 4];
    for (int i = 0; i <= pnu; ++i) bound[i] = (uint8_t)i;
    const auto merge_cost = [&](int i) {              // intervals i and i + 1
      const int a = bound[i], b = bound[i + 1], c = bound[i + 2];
      const float wa = float(count[b] - count[a]), wb = float(count[c] - count[b]);
      const float d = (sum[c] - sum[b]) / wb - (sum[b] - sum[a]) / wa;
      return d * d * (wa * wb / (wa + wb));
    };
    for (int i = 0; i + 1 < pnu; ++i) cost[i] = merge_cost(i);
    float error = 0;
    for (int m = pnu; m >= 2; --m) {
      if (m <= 8) memcpy(seed[m], bound, m + 1);
      if (m == 2) return 2;
      int best = 0;
#ifdef __wasm_simd128__
      cost[m - 1] = cost[m] = cost[m + 1] = 1e30f;    // a whole vector of them
      v128_t least = wasm_v128_load(cost);
      for (int i = 4; i + 1 < m; i += 4) least = wasm_f32x4_pmin(least, wasm_v128_load(cost + i));
      least = wasm_f32x4_pmin(least, wasm_i32x4_shuffle(least, least, 2, 3, 0, 1));
      least = wasm_f32x4_pmin(least, wasm_i32x4_shuffle(least, least, 1, 0, 3, 2));
      int same;
      while (!(same = wasm_i32x4_bitmask(wasm_f32x4_eq(least, wasm_v128_load(cost + best))))) best += 4;
      best += __builtin_ctz(same);
#else
      for (int i = 1; i + 1 < m; ++i) if (cost[i] < cost[best]) best = i;
#endif
      WK(pal_build_ops, 13 * m / 8 + 13);
      error += cost[best];
      if (error > limit) return m <= 8 ? m : 9;
#ifdef __wasm_simd128__
      for (int i = best + 1; i < m; i += 16) wasm_v128_store(bound + i, wasm_v128_load(bound + i + 1));
      for (int i = best; i + 2 < m; i += 4) wasm_v128_store(cost + i, wasm_v128_load(cost + i + 1));
#else
      for (int i = best + 1; i < m; ++i) bound[i] = bound[i + 1];
      for (int i = best; i + 2 < m; ++i) cost[i] = cost[i + 1];
#endif
      if (best) cost[best - 1] = merge_cost(best - 1);
      if (best + 2 < m) cost[best] = merge_cost(best);
    }
    return 2;
  }

  // The neighbours' colours this block uses, at most eight, the least used dropped first. Returns their number, 0 when
  // fewer than two are used, and the squared error in `error`.
  TINY_TP_SIZE int reuse(const pal_sample_t *cache, int cached, pal_sample_t *cols, int &error) const {
    int uses[16], m = cached;
    pal_sample_t colors[16];
    memcpy(colors, cache, sizeof colors);
    for (;;) {
      error = 0;
      for (int q = 0, a = 0, b; q < m; ++q, a = b) {
        b = q + 1 < m ? rank((colors[q] + colors[q + 1]) >> 1) : values;
        const int c = colors[q];
        uses[q] = count[b] - count[a];
        error += square[b] - square[a] - c * (2 * (sum[b] - sum[a]) - c * uses[q]);
      }
      WK(pal_build_ops, 6 * m);
      int least = 0;
      for (int q = 1; q < m; ++q) if (uses[q] < uses[least]) least = q;
      if (m <= 8 && uses[least]) break;
      if (--m < 2) return 0;
      for (int q = least; q < m; ++q) colors[q] = colors[q + 1];
    }
    memcpy(cols, colors, 8 * sizeof(pal_sample_t));
    return m;
  }

  // The palette of m colours: sets cols and returns its squared error; sets the map when that error
  // is below the limit.
  TINY_WASM_SIZE TINY_WASM_NOINLINE int build(int x, int y, int n, int m, float limit, int rounds, const pal_sample_t *cache, int cached,
            pal_sample_t *cols) const {
    int bound[9], center[8];
    for (int q = 0; q <= m; ++q) bound[q] = seed[m][q];
    WK(pal_build_ops, 24 * m);
    const auto assign = [&]() {                       // a value halfway between two colours takes the lower one
      for (int q = 1, i = 0; q < m; ++q) {
        const int limit = (center[q - 1] + center[q]) >> 1;
        const int below = rank(limit);
        if (below > i) i = below;
        bound[q] = i;
      }
    };
    for (int round = 0;; ++round) {
      bool same = round > 0;
      for (int q = 0; q < m; ++q) {
        const int w = count[bound[q + 1]] - count[bound[q]];
        if (!w) continue;
        const int c = (sum[bound[q + 1]] - sum[bound[q]] + w / 2) / w;
        same &= c == center[q];
        center[q] = c;
      }
      if (same || round == rounds) break;
      WK(pal_build_ops, 16 * m);
      assign();
    }
    // A colour of a neighbouring palette costs a flag instead of a coded value.
    if (cached) {
      WK(pal_build_ops, 2 * cached * m);
      const float saved = 6 * E.lambda;
      for (int q = 0; q < m; ++q) {
        const int w = count[bound[q + 1]] - count[bound[q]], s = sum[bound[q + 1]] - sum[bound[q]];
        const int own = center[q], low = q ? center[q - 1] : -1, high = q + 1 < m ? center[q + 1] : 256;
        int best = own, best_error = 1 << 30;
        for (int j = 0; j < cached; ++j) {
          const int c = cache[j];
          if (c <= low || c >= high) continue;
          const int error = (c - own) * (w * (c + own) - 2 * s);
          if (error < best_error) { best_error = error; best = c; }
        }
        if (best_error < saved) center[q] = best;
      }
    }
    assign();
    int error = 0;
    for (int q = 0; q < m; ++q) {
      const int a = bound[q], b = bound[q + 1], c = center[q];
      cols[q] = (pal_sample_t)c;
      error += square[b] - square[a] - c * (2 * (sum[b] - sum[a]) - c * (count[b] - count[a]));
    }
    if ((float)error < limit) pal_map_fill(0, x, y, n, cols, m);
    return error;
  }
};

// The exact price of a map, in bits.
static TINY_WASM_NOINLINE float palette_map_bits(int uv, int x, int y, int n, int m) {
  const int height = PALETTE_ROWS(n);
  sink_t map = {0, 0};
  WK(palette_rank_px, n * height);
  pal_map(&map, uv, x, y, n, m);
  return map.cost * (1.0f / 256);
}

// The price of a map entry and of the three entries it is context for.
static inline int palette_code(const uint8_t *at, int stride) {
  return pal_contexts[at[-1]][at[-stride]][at[-stride - 1]][at[0]];
}
static TINY_WASM_SIZE __attribute__((noinline)) int palette_edge_rate(const uint16_t *rates, const uint8_t *at, int stride,
                                                                      int r, int c, int n) {
  const int height = PALETTE_ROWS(n);
  int sum = 0;
  for (int i = 0; i < 4; ++i) {
    const int row = r + (i >> 1), column = c + (i & 1);
    if (row == height || column == n || !(row + column)) continue;
    const uint8_t *q = at + (i >> 1) * stride + (i & 1);
    sum += rates[!row ? pal_promote(q[0], q[-1]) : !column ? pal_promote(q[0], q[-stride]) : palette_code(q, stride)];
  }
  return sum;
}

// Lower a map's rate-distortion cost entry by entry: an entry takes the index of a neighbour where the bits
// that saves, in its own symbol and in the three it is context for, are worth more than the error it adds.
// Returns whether any entry changed. Works on a copy with a margin that repeats the outer entries, so every
// entry has four neighbours.
static TINY_WASM_NOINLINE bool smooth_palette_map(int uv, int x, int y, int n, const pal_sample_t *cols, int m, bool exact) {
  const int height = PALETTE_ROWS(n);
  init_pal_contexts();
  const uint16_t *rates = pal_map_rate_table(uv, m, uv ? E.mc.pal_uv_color[m - 2] : E.mc.pal_y_color[m - 2]);
  const int64_t lambda = int64_t(E.lambda * 4);        // in 1/1024 squared error per 1/256 bit
  if (exact) {
    // Every entry is free of error now: when even the closest two colours differ by more than four symbols can
    // ever cost, nothing can move.
    int dearest = 0, closest = 1 << 30;
    for (int i = 0; i < 40; ++i) if (i % 8 < m && rates[i] > dearest) dearest = rates[i];
    for (int i = 0; i < m; ++i) for (int j = 0; j < i; ++j) {
      const int d = cols[i] - cols[j], e = uv ? cols[8 + i] - cols[8 + j] : 0;
      if (d * d + e * e < closest) closest = d * d + e * e;
    }
    if (int64_t(closest) << 10 >= lambda * 4 * dearest) return false;
  }
  bool changed = false;
  constexpr int stride = 80;
  static uint8_t map[66 * stride];
  uint8_t *const first = map + stride + 8;
  for (int r = 0; r < height; ++r) {
    uint8_t *row = first + r * stride;
    memcpy(row, &E.pm[uv][y + r][x], n);
    row[-1] = row[0]; row[n] = row[n - 1];
  }
  memcpy(first - stride, first, n);
  memcpy(first + height * stride, first + (height - 1) * stride, n);
  unsigned looked = 0, tried = 0;
  for (int r = 0; r < height; ++r) for (int c0 = 0; c0 < n; c0 += 8) {
    uint8_t *at = first + r * stride + c0;
    const auto word = [](const uint8_t *from) { uint64_t w; memcpy(&w, from, 8); return w; };
    const uint64_t here = word(at);
    if (here == word(at - 1) && here == word(at + 1) && here == word(at - stride) && here == word(at + stride)) continue;
    for (int c = c0; c < c0 + 8; ++c, ++at) {
      const int own = *at, left = at[-1], up = at[-stride], right = at[1], down = at[stride];
      if (left == own && up == own && right == own && down == own) continue;
      ++looked;
      const auto rate = [&]() -> int {
        if (!r || !c || r + 1 == height || c + 1 == n) return palette_edge_rate(rates, at, stride, r, c, n);
        return rates[palette_code(at, stride)] + rates[palette_code(at + 1, stride)] +
               rates[palette_code(at + stride, stride)] + rates[palette_code(at + stride + 1, stride)];
      };
      const int a = E.src[uv ? 1 : 0][y + r][x + c], b = E.src[2][y + r][x + c];
      const auto error = [&](int q) {
        const int d = a - cols[q], e = uv ? b - cols[8 + q] : 0;
        return int64_t(d * d + e * e) << 10;
      };
      int64_t best = error(own) + lambda * rate();
      const int near[4] = {left, up, right, down};
      int chosen = own;
      for (int i = 0; i < 4; ++i) {
        const int q = near[i];
        if (q == own || (i && q == left) || (i > 1 && q == up) || (i > 2 && q == right)) continue;
        const int64_t added = error(q);
        if (added >= best) continue;                  // dearer than the entry now, before any bit
        ++tried;
        *at = (uint8_t)q;
        const int64_t cost = added + lambda * rate();
        if (cost < best) { best = cost; chosen = q; }
      }
      changed |= chosen != own;
      *at = (uint8_t)chosen;
    }
  }
  for (int r = 0; r < height; ++r) memcpy(&E.pm[uv][y + r][x], first + r * stride, n);
  WK(palette_smooth, n * height / 4 + 5 * looked + 4 * tried);
  return changed;
}


// Put each coded colour back on the mean of the pixels that now use it, or on a colour of a neighbouring
// block's palette where the flag that costs instead of a value outweighs the error.
static TINY_WASM_SIZE TINY_WASM_NOINLINE void recentre_palette(int uv, int x, int y, int n, pal_sample_t *cols, int m, const pal_sample_t *cache, int cached) {
  const int height = PALETTE_ROWS(n);
  int sum[2][8] = {}, count[8] = {};
  WK(sad_px, 5 * (1 + uv) * n * height / 2);
  for (int r = 0; r < height; ++r) {
    const uint8_t *map = &E.pm[uv][y + r][x], *from = &E.src[uv][y + r][x], *v = &E.src[2][y + r][x];
    for (int c = 0; c < n; ++c) { sum[0][map[c]] += from[c]; ++count[map[c]]; }
    if (uv) for (int c = 0; c < n; ++c) sum[1][map[c]] += v[c];
  }
  const float value_bits = 6 * E.lambda;
  for (int q = 0; q < m; ++q) if (count[q]) {
    const int low = q ? cols[q - 1] : -1, high = q + 1 < m ? cols[q + 1] : 256;
    int best = 0;
    float least = 0;
    for (int i = -2; i < cached; ++i) {               // the colour as it is, the mean, the neighbours' colours
      const int c = i == -2 ? cols[q] : i == -1 ? (sum[0][q] + count[q] / 2) / count[q] : cache[i];
      if (c <= low || c >= high) continue;
      float cost = (float)(c * (count[q] * c - 2 * sum[0][q])) + value_bits;
      for (int j = 0; j < cached; ++j) if (cache[j] == c) cost = (float)(c * (count[q] * c - 2 * sum[0][q]));
      if (i == -2 || cost < least) { least = cost; best = c; }
    }
    cols[q] = (pal_sample_t)best;
    if (uv) cols[8 + q] = (pal_sample_t)((sum[1][q] + count[q] / 2) / count[q]);
  }
}

static TINY_WASM_NOINLINE int chroma_palette_error(int x, int y, int n, const pal_sample_t *cols) {
  const int height = PALETTE_ROWS(n);
  int error = 0;
  for (int r = 0; r < height; ++r) for (int c = 0; c < n; ++c) {
    const int q = E.pm[1][y + r][x + c];
    const int du = E.src[1][y + r][x + c] - cols[q], dv = E.src[2][y + r][x + c] - cols[8 + q];
    error += du * du + dv * dv;
  }
  return error;
}
// How much of the prepared block its eight commonest colours cover, in eighths: the class of its search.
static TINY_WASM_NOINLINE TINY_WASM_SIZE int palette_search_class(int n) {
  if (pnu <= 8) return 7;
  WK(pal_build_ops, 4 * pnu);
  return top_palette_count<8>(pcnt, pnu) * 8 / (n * PALETTE_ROWS(n));
}
// The best palette of a prepared block, 0 when the map of none costs less than the limit. Palettes are ranked by squared
// error and exact map bits: the residual only moves cost from one to the other, so the order holds and the transform
// trial is needed for the best alone. `ranked`: that cost. The map is left in E.pm; finish_palette() completes the palette.
static bool best_palette_exact;
static TINY_WASM_SIZE TINY_WASM_NOINLINE int best_palette(int uv, int x, int y, int n, float limit, pal_sample_t *best_cols, float &ranked) {
  const int height = PALETTE_ROWS(n);
  static const uint8_t ks[8] = {0, 3, 5, 8, 4, 6, 2, 7};   // chroma: exact colours, then clusters; the last four when they pay
  static uint8_t best_map[64 * 64];
  static PaletteSizes sizes;
  pal_sample_t cache[16], cols[16] = {};
  const int cached = plane_cache(uv, x, y, cache);
  int best_m = 0, seen = 1, size = 0;
  float best = 1e30f;
  bool exact = false;
  const auto color_bits = [&](int m) {
    sink_t colors = {0, 0};
    WK(pal_build_ops, 2 * m * (cached + 4) << uv);
    pal_colors(&colors, cache, cached, cols, m, uv ? 0 : 1, 8);
    if (uv) pal_colors_v(&colors, cols + 8, m, 8);
    return colors.cost * (1.0f / 256);
  };
  if (!uv) sizes.prepare();
  LeafOffer size_offer(size_trial, 0, 0, x, y, 0); float before = 0;
  for (int i = 0;; ++i) {
    int m, error = 0;
    if (uv) {
      if (i == 4) {
        size_offer = LeafOffer(size_trial, best >= limit ? 0 : 1 + trial_class((tuning::three_price::log2_16(int64_t(limit)) - tuning::three_price::log2_16(int64_t(best))) >> 3), before = best < limit ? best : limit, x, y, n);
        if (E.aux || !tp_blocks.active || !size_offer.pays(x, y, n)) break;
      }
      if (i == 8) { size_offer.learn(before - best); break; }
      m = pal_build(1, ks[i], cols);
      if (seen >> m & 1) continue;
      seen |= 1 << m;
      pal_map_fill(1, x, y, n, cols, m);
    } else {
      // Luma: the exact palette first, which bounds what fewer colours may cost, then the sizes in rising order.
      if (i == 0 && pnu > 8) continue;
      if (i == 1) size = sizes.merge(2 * (2 * limit < best ? 2 * limit : best));
      m = i ? size++ : pnu;
      if (m > 8 || (i && m == pnu)) break;
      error = sizes.build(x, y, n, m, best, E.settings->pit, cache, i ? cached : 0, cols);
      if ((float)error >= best) continue;
    }
    float bits = E.lambda * palette_map_bits(uv, x, y, n, m);
    if (bits < best && bits < limit) bits += E.lambda * color_bits(m);   // the map alone may be too dear already
    if (bits >= best || bits >= limit) {
      if (uv || !i) continue;
      break;                                          // more colours cost more bits: no larger size can win
    }
    if (uv) {
      WK(sad_px, 2 * n * height);
      error = chroma_palette_error(x, y, n, cols);
    }
    if ((float)error + bits < best) {
      best = (float)error + bits; best_m = m; exact = !error;
      memcpy(best_cols, cols, (8 << uv) * sizeof(pal_sample_t));
      copy_palette_map(best_map, n, &E.pm[uv][y][x], FW, n);
    }
  }
  // Colours already in the neighbours' palettes are signalled in a bit each.
  if (!uv && cached >= 2) {
    int error;
    const int m = sizes.reuse(cache, cached, cols, error);
    if (m && (float)error < best) {
      pal_map_fill(0, x, y, n, cols, m);
      const float bits = E.lambda * (palette_map_bits(0, x, y, n, m) + color_bits(m));
      if ((float)error + bits < best && bits < limit) {
        best = (float)error + bits; best_m = m; exact = !error;
        memcpy(best_cols, cols, 8 * sizeof(pal_sample_t));
        copy_palette_map(best_map, n, &E.pm[0][y][x], FW, n);
      }
    }
  }
  if (best_m) copy_palette_map(&E.pm[uv][y][x], FW, best_map, n, n);
  best_palette_exact = exact; ranked = best;
  return best_m;
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void finish_palette(int uv, int x, int y, int n, pal_sample_t *cols, int m) {
  if (!smooth_palette_map(uv, x, y, n, cols, m, best_palette_exact) && best_palette_exact) return;
  pal_sample_t cache[16];
  const int cached = plane_cache(uv, x, y, cache);
  recentre_palette(uv, x, y, n, cols, m, cache, cached);
}
// What a byte saved in the block by a palette is worth in the file. A block above 8x8 that takes one stays whole and spares
// its parts the question, and where the blocks above and to the left use palettes, those to come reuse the colours.
// Measured at equal work on 104 tiles that no table was fitted to: 0.8 to 1.1, 1.5 to 2 and 1 to 2.5 do about as well.
static TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer palette_step(unsigned kind, int cls, float cost, int x, int y, int n) {
  LeafOffer offer(LeafTrial(kind), cls, cost, x, y, n);
  if (cost >= 1e29f) offer.trial = nullptr;   // nothing else codes the block: every step is taken, and none learns
  offer.weight = (n > 8 ? 2.0f : 1.0f) + 1.5f * palette_context(mi_lvl, x, y);
  offer.returns = &tp_palette_returns[kind < palette_search_trial ? kind - palette_trial : kind - palette_search_trial + 2][n > 8];
  return offer;
}
// The offer of a palette, before its colours are counted and again before the search. No palette costs less than about
// five bytes, and what is dear per pixel leaves more to win than its size says: luma by the root of that, chroma in proportion.
static TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer palette_offer_of(LeafTrial kind, int uv, int cls, float cost, int x, int y, int n) {
  LeafOffer offer = palette_step(kind + uv, cls, cost, x, y, n);
  float dear = offer.bytes / float(4 * n);
  dear = dear < 1.0f / 32 ? 1.0f / 32 : dear > 16 ? 16 : dear;
  offer.bytes = offer.bytes > 5 ? (offer.bytes - 5) * (uv ? dear : __builtin_sqrtf(dear)) : 0;
  return offer;
}
// Whether to smooth and code the ranked palette. The class: its cost over the block's, in quarter octaves from a half.
static TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer palette_code_offer(int uv, float ranked, float limit, float cost, int x, int y, int n) {
  const int64_t a = int64_t(ranked) + 1, b = int64_t(limit) + 1;
  return palette_step(palette_code_trial + uv, (tuning::three_price::log2_16(uint64_t(a)) - tuning::three_price::log2_16(uint64_t(b)) + 16) >> 2, cost, x, y, n);
}
#endif
template<typename Sample>
static TINY_TP_SIZE void pal_pred(int plane, int x, int y, int n, const blk_t *b, Sample *pred) {
  const int height = PALETTE_ROWS(n);
  const pal_sample_t *col = b->pc + plane * 8;
#if defined(__wasm_simd128__) && !defined(TINY_WIDE_LOSSLESS)
  if constexpr (sizeof(Sample) == 1) {
    if (n >= 8) {
      const v128_t colors = wasm_v128_load64_zero(col);
      for (int r = 0; r < height; ++r) {
        const uint8_t *map = &E.pm[plane != 0][y + r][x];
        if (n == 8) {
          const v128_t pixels = wasm_i8x16_swizzle(colors, wasm_v128_load64_zero(map));
          wasm_v128_store64_lane(pred + r * n, pixels, 0);
        } else {
          for (int c = 0; c < n; c += 16) {
            const v128_t pixels = wasm_i8x16_swizzle(colors, wasm_v128_load(map + c));
            wasm_v128_store(pred + r * n + c, pixels);
          }
        }
      }
      return;
    }
  }
#endif
  for (int r = 0; r < height; r++) for (int c = 0; c < n; c++) pred[r * n + c] = col[E.pm[plane != 0][y + r][x + c]];
}
