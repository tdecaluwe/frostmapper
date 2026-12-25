
// ================================================================ intra prediction
static const uint8_t sm_w[] = {  // smooth weights: bs 4 | 8 | 16 | 32 | 64 at offsets 0 | 4 | 12 | 28 | 60
  255, 149, 85, 64, 255, 197, 146, 105, 73, 50, 37, 32,
  255, 225, 196, 170, 145, 123, 102, 84, 68, 54, 43, 33, 26, 20, 17, 16,
  255, 240, 225, 210, 196, 182, 169, 157, 145, 133, 122, 111, 101, 92, 83, 74, 66, 59, 52, 45, 39, 34, 29, 25, 21, 17, 14, 12, 10, 9, 8, 8,
  255, 248, 240, 233, 225, 218, 210, 203, 196, 189, 182, 176, 169, 163, 156, 150, 144, 138, 133, 127, 121, 116, 111, 106, 101, 96, 91, 86, 82, 77, 73, 69,
  65, 61, 57, 54, 50, 47, 44, 41, 38, 35, 32, 29, 27, 25, 22, 20, 18, 16, 15, 13, 12, 10, 9, 8, 7, 6, 6, 5, 5, 4, 4, 4};

// Is the pixel at (px,py) already decoded when the block at (bx,by) of size s starts? (z-order, 64x64 superblocks)
static int decoded(int px, int py, int bx, int by) {
  if (frame_x(px) < 0 || frame_y(py) < 0 || frame_x(px) >= coded_w() || frame_y(py) >= coded_h()) return 0;
  px = sb_x(px); py = sb_y(py);
  if (py < 0 || py >= 64) return py < 0;
  if (px < 0 || px >= 64) return px < 0;
  return morton(px >> 2, py >> 2) < morton(sb_x(bx) >> 2, sb_y(by) >> 2);
}

// edge samples: above[-1..2n-1], left[-1..2n-1] (index +1); ft = intra edge filter type (above / left block uses a SMOOTH mode)
// The four source-reference blocks in an open-loop 8x8 split screen
// coexist until all their modes and angles have been ranked.
struct SplitEdgeCache {
  int samples[2][16][18];  // Eight samples, upsampled, with space for negative indices.
  unsigned valid[2] = {};
};
typedef struct {
  int above[130], left[130], ha, hl, ft; unsigned gen; SplitEdgeCache *kept;
#ifdef TINY_THREE_PRICE
  int height;   // of the predicted block, whose width is passed along
#endif
} edges_t;
#ifdef TINY_THREE_PRICE
static inline int edge_height(const edges_t *ed, int) { return ed->height; }
static inline int edge_mean(const edges_t *ed, int n) { return (n + ed->height) >> 1; }
#else
static inline int edge_height(const edges_t *, int n) { return n; }   // squares only
static inline int edge_mean(const edges_t *, int n) { return n; }
#endif
static unsigned g_egen;
static int g_eox = -1, g_eoy;   // block origin while predicting the 4x4 transform blocks of a split 8x8 (filter type comes from the block's neighbours)
static int is_smooth_mode(int m) { return m >= SMOOTH_PRED && m <= SMOOTH_H_PRED; }
#ifdef TINY_THREE_PRICE
// Whether a neighbour above or left of (x, y) has a smooth mode, in luma or chroma.
static TINY_TP_APART TINY_WASM_SIZE int smooth_neighbour(int p, int x, int y) {
  if (p) {   // subsampled: the cell whose block holds the colour
    const int r = (SBY + ((y - SBY) << ss_y)) >> 2, c = (SBX + ((x - SBX) << ss_x)) >> 2;
    return (has_above(y) && tx_smooth_chroma(E.mi_tx[r - 1][c | ss_x])) || (has_left(x) && tx_smooth_chroma(E.mi_tx[r | ss_y][c - 1]));
  }
  const int r = y >> 2, c = x >> 2;
  return (has_above(y) && is_smooth_mode(E.mi_ymode[r - 1][c])) || (has_left(x) && is_smooth_mode(E.mi_ymode[r][c - 1]));
}
static int with_smooth_chroma(int v, const blk_t &b) { return is_smooth_mode(b.uvmode) ? v | (v & 128 ? 64 : 1) : v; }
static int block_tx_record(const blk_t &b, int n) { return with_smooth_chroma(b.txsp ? n >> 1 : n, b); }
#else
#define block_tx_record(b, n) ((b).txsp ? (n) >> 1 : (n))
#endif
template<typename Sample>
static TINY_TP_SIZE inline void get_prediction_edges(const Sample (*plane)[FW], int x, int y, int n,
                                        int midpoint, int filter_type, edges_t *ed, int sx = 0, int sy = 0) {
#ifdef TINY_THREE_PRICE
  ed->height = n;
#endif
  const int ha = has_above(y), hl = has_left(x);
  const int fallback_above = hl ? plane[y][x - 1] : midpoint - 1;
  const int fallback_left = ha ? plane[y - 1][x] : midpoint + 1;
  ed->ha = ha;
  ed->hl = hl;
  for (int i = 0; i < n; i++) {
    ed->above[1 + i] = ha ? plane[y - 1][x + i] : fallback_above;
    ed->left[1 + i] = hl ? plane[y + i][x - 1] : fallback_left;
  }
  const int corner = (ha && hl) ? plane[y - 1][x - 1] :
      ha ? fallback_left : hl ? fallback_above : midpoint;
  ed->above[0] = ed->left[0] = corner;
  const auto luma_x = [=](int c) { return SBX + (c - SBX) * (1 << sx); };
  const auto luma_y = [=](int r) { return SBY + (r - SBY) * (1 << sy); };
  const int har = ed->ha && decoded(luma_x(x + n), luma_y(y - 1), luma_x(x), luma_y(y));
  const int hbl = ed->hl && decoded(luma_x(x - 1), luma_y(y + n), luma_x(x), luma_y(y));
  ed->gen = ++g_egen; ed->kept = nullptr;
  ed->ft = filter_type;
  // Past the coded frame the last sample repeats.
  const int right = ((coded_w() - frame_x(luma_x(x))) >> sx) - 1, down = ((coded_h() - frame_y(luma_y(y))) >> sy) - 1;
  for (int i = n; i < 2 * n; i++) {
    ed->above[1 + i] = har ? plane[y - 1][x + (i < right ? i : right)] : ed->above[n];
    ed->left[1 + i] = hbl ? plane[y + (i < down ? i : down)][x - 1] : ed->left[n];
  }
}

static TINY_TP_APART void get_edges(int p, int x, int y, int n, edges_t *ed) {
  const int ox = g_eox >= 0 ? g_eox : x, oy = g_eox >= 0 ? g_eoy : y;
#ifdef TINY_THREE_PRICE
  const int filter_type = smooth_neighbour(p, ox, oy);
#else
  const int filter_type = !p &&
      ((has_above(oy) && is_smooth_mode(E.mi_ymode[(oy >> 2) - 1][ox >> 2])) ||
       (has_left(ox) && is_smooth_mode(E.mi_ymode[oy >> 2][(ox >> 2) - 1])));
#endif
  get_prediction_edges(E.rec[p], x, y, n, 128, filter_type, ed, shift_x(p), shift_y(p));
}

// ---- intra edge filter / upsampling (spec 7.11.2.9-11; libaom av1_filter_intra_edge / av1_upsample_intra_edge)
static int edge_strength(int n, int delta, int type) {    // n: mean of the sides
  int d = abs(delta), wh = 2 * n, s = 0;
  if (!type) {
    if (wh <= 8) { if (d >= 56) s = 1; }
    else if (wh <= 16) { if (d >= 40) s = 1; }
    else if (wh <= 24) { if (d >= 8) s = 1; if (d >= 16) s = 2; if (d >= 32) s = 3; }
    else if (wh <= 32) { if (d >= 1) s = 1; if (d >= 4) s = 2; if (d >= 32) s = 3; }
    else if (d >= 1) s = 3;
  } else {
    if (wh <= 8) { if (d >= 40) s = 1; if (d >= 64) s = 2; }
    else if (wh <= 16) { if (d >= 20) s = 1; if (d >= 48) s = 2; }
    else if (wh <= 24) { if (d >= 4) s = 3; }
    else if (d >= 1) s = 3;
  }
  return s;
}
static int edge_upsample(int n, int delta, int type) { int d = abs(delta); return d && d < 40 && 2 * n <= (type ? 8 : 16); }
// p[0] (the adjusted corner) pads the left end and is kept; the other samples come straight from src.
static void edge_filter(int *p, const int *src, int sz, int strength) {
  WK(edge_px, sz);
  int e[136];
  e[1] = e[2] = p[0];
  memcpy(e + 3, src + 1, (sz - 1) * sizeof(int));
  e[sz + 2] = e[sz + 3] = src[sz - 1];
  // sz - 1 is one or two block widths, always a multiple of four.
  typedef int edge4 __attribute__((vector_size(16), aligned(4)));
  for (int i = 1; i < sz; i += 4) {
    const edge4 pair = *(const edge4 *)(e + i + 1) + *(const edge4 *)(e + i + 3);
    const edge4 center = *(const edge4 *)(e + i + 2);
    edge4 value;
    if (strength == 3) value = (*(const edge4 *)(e + i) + *(const edge4 *)(e + i + 4) + 2 * (pair + center) + 4) >> 3;
    else if (strength == 2) value = (5 * pair + 6 * center + 8) >> 4;
    else value = (pair + 2 * center + 2) >> 2;
    *(edge4 *)(p + i) = value;
  }
}
static void edge_up(int *p, int sz, int max_sample) {                      // p[-1..sz-1] -> p[-2..2sz-2]
  WK(edge_px, sz);
  int in[24];
  in[0] = in[1] = p[-1];
  for (int i = 0; i < sz; i++) in[i + 2] = p[i];
  in[sz + 2] = p[sz - 1];
  p[-2] = in[0];
#ifdef TINY_THREE_PRICE
  const v4i zero = {0, 0, 0, 0}, most = zero + max_sample;
  for (int i = 0; i < sz; i += 4) {   // sz is a multiple of four
    const v4i kept = *(const v4iu *)(in + i + 2);
    v4i s = (9 * (*(const v4iu *)(in + i + 1) + kept) - *(const v4iu *)(in + i) - *(const v4iu *)(in + i + 3) + 8) >> 4;
    s &= s > zero; s = (s & (s < most)) | (most & (s >= most));
    *(v4iu *)(p + 2 * i - 1) = __builtin_shufflevector(s, kept, 0, 4, 1, 5);
    *(v4iu *)(p + 2 * i + 3) = __builtin_shufflevector(s, kept, 2, 6, 3, 7);
  }
#else
  for (int i = 0; i < sz; i++) {
    int s = (-in[i] + 9 * in[i + 1] + 9 * in[i + 2] - in[i + 3] + 8) >> 4;
    p[2 * i - 1] = s < 0 ? 0 : s > max_sample ? max_sample : s;
    p[2 * i] = in[i + 2];
  }
#endif
}

static const uint16_t dr_deriv[90] = {0,0,0,1023,0,0,547,0,0,372,0,0,0,0,273,0,0,215,0,0,178,0,0,151,0,0,132,0,0,116,0,0,102,0,0,0,90,0,0,80,0,0,71,0,0,64,0,0,57,0,0,51,0,0,45,0,0,0,40,0,0,35,0,0,31,0,0,27,0,0,23,0,0,19,0,0,15,0,0,0,0,11,0,0,7,0,0,3,0,0};
static const uint8_t mode_angle[13] = {0, 90, 180, 45, 135, 113, 157, 203, 67, 0, 0, 0, 0};

static int is_directional(int m) { return m >= V_PRED && m <= D67_PRED; }

// Filtered / upsampled copy of one edge (side 0 above, 1 left) for a directional prediction, cached per block:
// the result depends only on (zone 2 or not, strength, upsampling), which the mode / angle-delta search repeats.
static int g_ec[2][16][136]; static unsigned g_ec_gen, g_ec_valid[2];
static TINY_TP_SIZE const int *dir_edge(const edges_t *ed, int side, int z2, int delta, int n, int max_sample) {
  const int *src = side ? ed->left : ed->above;
  const int mean = edge_mean(ed, n), corner = z2 && 2 * mean >= 24;
  int st = (side ? ed->hl : ed->ha) ? edge_strength(mean, delta, ed->ft) : 0, up = edge_upsample(mean, delta, ed->ft);
  if (!corner && !st && !up) return src + 1;
  if (g_ec_gen != ed->gen) { g_ec_gen = ed->gen; g_ec_valid[0] = g_ec_valid[1] = 0; }
  int key = z2 * 8 + st * 2 + up;
  SplitEdgeCache *const kept = ed->kept;
  int *buf = kept ? kept->samples[side][key] + 2 : g_ec[side][key] + 2;   // buf[-2..]
  const unsigned bit = 1u << key;
  if (!(g_ec_valid[side] & bit)) {
    g_ec_valid[side] |= bit;
    const int h = edge_height(ed, n), count = z2 ? (side ? h : n) : n + h;
    if (kept) {
      if (kept->valid[side] & bit) {
        // Charge the same work as the single-generation cache.
        if (st) WK(edge_px, count + 1);
        if (up) WK(edge_px, count);
        return buf;
      }
      kept->valid[side] |= bit;
    }
    buf[-1] = corner ? (ed->left[1] * 5 + ed->above[0] * 6 + ed->above[1] * 5 + 8) >> 4 : src[0];
    if (st) edge_filter(buf - 1, src, count + 1, st);
    else memcpy(buf, src + 1, count * sizeof(int));
    if (up) edge_up(buf, count, max_sample);
  }
  return buf;
}

template<typename Sample>
static inline void fill_prediction(Sample *dst, int count, int value) {
  if (sizeof *dst == 1) {
    memset(dst, value, count);
  } else {
    int i = 0;
#ifdef __wasm_simd128__
    const v128_t samples = wasm_i16x8_splat(value);
    for (; i + 8 <= count; i += 8) wasm_v128_store(dst + i, samples);
#endif
    for (; i < count; i++) dst[i] = value;
  }
}

// Directional zones 1-3 from (possibly filtered / upsampled) edges a[-2..], l[-2..]. Inlined with constant ua / ul so the
// common no-upsampling case keeps plain shifts.
template<typename Sample>
static inline __attribute__((always_inline)) void dr_zones(const int *a, const int *l, int n, int h, int angle, int dx, int dy, int ua, int ul, Sample *dst) {
  if (angle == 45 || angle == 135) {   // zero fractional shift and never upsampled
    Sample line[129];
    if (angle == 45) for (int i = 0; i < n + h; ++i) line[i] = (Sample)a[i];
    else {
      if (h == n) for (int i = 0; i < n; ++i) { line[n - 1 - i] = (Sample)l[i]; line[n + 1 + i] = (Sample)a[i]; }
      else {
        for (int i = 0; i < h; ++i) line[h - 1 - i] = (Sample)l[i];
        for (int i = 0; i < n; ++i) line[h + 1 + i] = (Sample)a[i];
      }
      line[h] = (Sample)a[-1];
    }
    if (angle == 45) line[n + h] = line[n + h - 1];
    for (int r = 0; r < h; ++r) memcpy(dst + r * n, line + (angle == 45 ? r + 1 : h - r), n * sizeof *dst);
    return;
  }
  if (angle < 90) {                     // z1: above row, going right
    const int maxbx = (n + h - 1) << ua, fb = 6 - ua, inc = 1 << ua;
    for (int r = 0; r < h; r++) {
      const int pos = (r + 1) * dx;
      const int shift = ((pos << ua) & 63) >> 1;
      int base = pos >> fb;
      int count = (maxbx - base + inc - 1) >> ua;
      count = count < 0 ? 0 : count > n ? n : count;
      Sample *row = dst + r * n;
      for (int c = 0; c < count; c++, base += inc)
        row[c] = ((a[base] * (32 - shift) + a[base + 1] * shift + 16) >> 5);
      if (count < n) fill_prediction(row + count, n - count, a[maxbx]);
    }
  } else if (angle < 180) {             // z2: both edges
    const int fbx = 6 - ua, fby = 6 - ul, inc = 1 << ua;
    for (int r = 0; r < h; r++) {
      Sample *row = dst + r * n;
      const int edge_distance = (r + 1) * dx;
      // Above is usable when c * 64 - edge_distance >= -64.
      int left_count = (edge_distance - 1) >> 6;
      if (left_count > n) left_count = n;
      int pos_y = (r << 6) - dy;
      for (int c = 0; c < left_count; ++c, pos_y -= dy) {
        const int base = pos_y >> fby;
        const int shift = ((pos_y * (1 << ul)) & 63) >> 1;
        row[c] = ((l[base] * (32 - shift) + l[base + 1] * shift + 16) >> 5);
      }
      const int pos_x = (left_count << 6) - edge_distance;
      const int shift = ((pos_x * inc) & 63) >> 1;
      int base = pos_x >> fbx;
      for (int c = left_count; c < n; ++c, base += inc)
        row[c] = ((a[base] * (32 - shift) + a[base + 1] * shift + 16) >> 5);
    }
  } else {                              // z3: left column, going down
#ifdef __wasm_simd128__
    if (!ul && dy < 64) {
      // Interpolate four rows at once and write a transposed 4-column group.
      for (int c = 0; c < n; c += 4) {
        const int *start[4];
        v128_t weight[4];
        for (int k = 0; k < 4; ++k) {
          const int pos = (c + k + 1) * dy;
          start[k] = l + (pos >> 6);
          weight[k] = wasm_i32x4_splat((pos & 63) >> 1);
        }
        for (int r = 0; r < h; r += 4) {
          v128_t col[4];
          for (int k = 0; k < 4; ++k) {
            const int *edge = start[k] + r;
            const v128_t first = wasm_v128_load(edge);
            const v128_t next = wasm_v128_load(edge + 1);
            col[k] = wasm_i32x4_add(first, wasm_i32x4_shr(
                wasm_i32x4_add(wasm_i32x4_mul(wasm_i32x4_sub(next, first), weight[k]),
                               wasm_i32x4_splat(16)), 5));
          }
          const v128_t left = wasm_i16x8_narrow_i32x4(col[0], col[1]);
          const v128_t right = wasm_i16x8_narrow_i32x4(col[2], col[3]);
          Sample *row = dst + r * n + c;
          if (sizeof *dst == 1) {
            const v128_t columns = wasm_u8x16_narrow_i16x8(left, right);
            const v128_t pixels = wasm_i8x16_shuffle(columns, columns,
                0,4,8,12,1,5,9,13,2,6,10,14,3,7,11,15);
            wasm_v128_store32_lane(row, pixels, 0);
            wasm_v128_store32_lane(row + n, pixels, 1);
            wasm_v128_store32_lane(row + 2 * n, pixels, 2);
            wasm_v128_store32_lane(row + 3 * n, pixels, 3);
          } else {
            const v128_t top = wasm_i16x8_shuffle(left, right, 0,4,8,12,1,5,9,13);
            const v128_t bottom = wasm_i16x8_shuffle(left, right, 2,6,10,14,3,7,11,15);
            wasm_v128_store64_lane(row, top, 0);
            wasm_v128_store64_lane(row + n, top, 1);
            wasm_v128_store64_lane(row + 2 * n, bottom, 0);
            wasm_v128_store64_lane(row + 3 * n, bottom, 1);
          }
        }
      }
      return;
    }
#endif
    int maxby = (n + h - 1) << ul, fb = 6 - ul, inc = 1 << ul;
    for (int c = 0; c < n; c++) {
      int pos = (c + 1) * dy, base = pos >> fb, sh = ((pos << ul) & 63) >> 1;
      int count = (maxby - base + inc - 1) >> ul;
      count = count < 0 ? 0 : count > h ? h : count;
      int r = 0;
      for (; r < count; r++, base += inc) {
        const int first = l[base];
        dst[r * n + c] = (first + (((l[base + 1] - first) * sh + 16) >> 5));
      }
      for (; r < h; r++) dst[r * n + c] = l[maxby];
    }
  }
}

#ifdef __wasm_simd128__
// 4x4 directional prediction: the two edge samples of every pixel and their weight depend on the direction and the
// upsampling alone, so they are worked out once.
struct Projection { uint8_t first[16], second[16], weight[16]; bool ready; };

static TINY_WASM_SIZE TINY_WASM_NOINLINE const Projection &projection_geometry(int mode, int delta, int angle, int dx, int dy, int ua, int ul) {
  static Projection tables[8][7][2][2];
  auto &table = tables[mode - V_PRED][delta + 3][ua][ul];
  if (table.ready) return table;
  for (int r = 0; r < 4; ++r) for (int c = 0; c < 4; ++c) {
    const bool mixed = angle > 90 && angle < 180;
    const int across = c * 64 - (r + 1) * dx;
    const bool left = angle > 180 || (mixed && across < -64);
    const int up = left ? ul : ua;
    const int pos = mixed ? (left ? r * 64 - (c + 1) * dy : across) :
                    left ? (c + 1) * dy + r * 64 : (r + 1) * dx + c * 64;
    const int base = pos >> (6 - up), last = 7 << up;
    const int origin = mixed ? (left ? 16 : 0) + 1 + up : 0;   // bytes 0-15: above, 16-31: left
    const int i = r * 4 + c;
    table.first[i] = origin + (!mixed && base >= last ? last : base);
    table.second[i] = origin + (!mixed && base >= last ? last : base + 1);
    table.weight[i] = ((pos * (1 << up)) & 63) >> 1;
  }
  table.ready = true;
  return table;
}

static inline v128_t packed_projection_edge(const int *edge, bool mixed, bool up) {
  if (mixed) {
    if (!up) {
      const auto values = wasm_i16x8_narrow_i32x4(wasm_v128_load(edge - 1), wasm_i32x4_splat(edge[3]));
      return wasm_u8x16_narrow_i16x8(values, values);
    }
    const auto first = wasm_i16x8_narrow_i32x4(wasm_v128_load(edge - 2), wasm_v128_load(edge + 2));
    return wasm_u8x16_narrow_i16x8(first, wasm_i16x8_splat(edge[6]));
  }
  const auto first = wasm_i16x8_narrow_i32x4(wasm_v128_load(edge), wasm_v128_load(edge + 4));
  if (!up) return wasm_u8x16_narrow_i16x8(first, first);
  const auto tail = wasm_v128_load32_lane(edge + 14, wasm_v128_load64_zero(edge + 12), 2);
  return wasm_u8x16_narrow_i16x8(first, wasm_i16x8_narrow_i32x4(wasm_v128_load(edge + 8), tail));
}

static TINY_WASM_NOINLINE void directional_projection(const int *a, const int *l, int mode, int delta,
                                            int angle, int dx, int dy, int ua, int ul, uint8_t *dst) {
  const bool mixed = angle > 90 && angle < 180;
  const auto &table = projection_geometry(mode, delta, angle, dx, dy, ua, ul);
  const v128_t edge = angle < 180 ? packed_projection_edge(a, mixed, ua) : packed_projection_edge(l, false, ul);
  const v128_t first_lookup = wasm_v128_load(table.first), second_lookup = wasm_v128_load(table.second);
  v128_t first = wasm_i8x16_swizzle(edge, first_lookup), second = wasm_i8x16_swizzle(edge, second_lookup);
  if (mixed) {   // a swizzle gives zero for indices outside its edge
    const v128_t left = packed_projection_edge(l, true, ul), offset = wasm_i8x16_splat(16);
    first = wasm_v128_or(first, wasm_i8x16_swizzle(left, wasm_i8x16_sub(first_lookup, offset)));
    second = wasm_v128_or(second, wasm_i8x16_swizzle(left, wasm_i8x16_sub(second_lookup, offset)));
  }
  const v128_t weights = wasm_v128_load(table.weight);
  const auto blend = [](v128_t a, v128_t b, v128_t w) {
    return wasm_i16x8_add(a, wasm_i16x8_q15mulr_sat(wasm_i16x8_sub(b, a), wasm_i16x8_shl(w, 10)));
  };
  wasm_v128_store(dst, wasm_u8x16_narrow_i16x8(
      blend(wasm_u16x8_extend_low_u8x16(first), wasm_u16x8_extend_low_u8x16(second), wasm_u16x8_extend_low_u8x16(weights)),
      blend(wasm_u16x8_extend_high_u8x16(first), wasm_u16x8_extend_high_u8x16(second), wasm_u16x8_extend_high_u8x16(weights))));
}
#endif

// Predicts an n x n block into dst (stride n).
static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst);
static void predict(int p, int x, int y, int n, int mode, int ad, uint8_t *dst) {
  edges_t ed;
  get_edges(p, x, y, n, &ed);
  predict_e(&ed, n, mode, ad, dst);
}
// Prediction math is shared between sample widths. SIMD stores pack the
// output to the selected width.
template<typename Sample>
static void predict_intra(const edges_t *ed, int n, int mode, int ad, int midpoint, int edge_filter_on, Sample *dst) {
  const int *above = ed->above, *left = ed->left;
  const int *A = above + 1, *L = left + 1;
  const int ha = ed->ha, hl = ed->hl;
  const int h = sizeof *dst == 1 ? edge_height(ed, n) : n;   // high bit depth: 4x4 without loss only
  WK(pred, 1); WK(pred_px, n * h);
  if (mode == DC_PRED) {
    const int lg = ilog2(n);
    int v;
#ifdef TINY_THREE_PRICE
    if (h != n) {
      const int count = (ha ? n : 0) + (hl ? h : 0);
      int s = count >> 1;
      if (ha) for (int i = 0; i < n; i++) s += A[i];
      if (hl) for (int i = 0; i < h; i++) s += L[i];
      v = count ? s / count : midpoint;
    } else
#endif
    if (ha && hl) { int s = n; for (int i = 0; i < n; i++) s += A[i] + L[i]; v = s >> (lg + 1); }
    else if (ha) { int s = n >> 1; for (int i = 0; i < n; i++) s += A[i]; v = s >> lg; }
    else if (hl) { int s = n >> 1; for (int i = 0; i < n; i++) s += L[i]; v = s >> lg; }
    else v = midpoint;
    fill_prediction(dst, n * h, v);
  } else if (mode == V_PRED && ad == 0) {
    for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c];
  } else if (mode == H_PRED && ad == 0) {
    for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r];
  } else if (mode == PAETH_PRED) {
    const int tl = ed->above[0];
#ifdef __wasm_simd128__
    v128_t corner = wasm_i32x4_splat(tl);
    for (int r = 0; r < h; r++) {
      v128_t side = wasm_i32x4_splat(L[r]);
      v128_t pa = wasm_i32x4_abs(wasm_i32x4_sub(side, corner));
      for (int c = 0; c < n; c += 4) {
        v128_t top = wasm_v128_load(A + c);
        v128_t pl = wasm_i32x4_abs(wasm_i32x4_sub(top, corner));
        v128_t pt = wasm_i32x4_abs(wasm_i32x4_sub(wasm_i32x4_add(top, side), wasm_i32x4_add(corner, corner)));
        v128_t choose_left = wasm_v128_and(wasm_i32x4_le(pl, pa), wasm_i32x4_le(pl, pt));
        v128_t value = wasm_v128_bitselect(side, wasm_v128_bitselect(top, corner, wasm_i32x4_le(pa, pt)), choose_left);
        v128_t narrow = wasm_i16x8_narrow_i32x4(value, value);
        if (sizeof *dst == 1)
          wasm_v128_store32_lane(dst + r * n + c, wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
        else
          wasm_v128_store64_lane(dst + r * n + c, narrow, 0);
      }
    }
#else
    for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) {
      int base = A[c] + L[r] - tl;
      int pl = abs(base - L[r]), pa = abs(base - A[c]), pt = abs(base - tl);
      dst[r * n + c] = (pl <= pa && pl <= pt) ? L[r] : (pa <= pt) ? A[c] : tl;
    }
#endif
  } else if (mode == SMOOTH_PRED) {
    const uint8_t *w = sm_w + n - 4, *down = sm_w + h - 4;
    int bl = L[h - 1], tr = A[n - 1];
    for (int r = 0; r < h; r++) {
      int hv = down[r], lh = L[r] - tr, bias = (256 - hv) * bl + 256 * tr + 256;
      for (int c = 0; c < n; c++) dst[r * n + c] = ((hv * A[c] + w[c] * lh + bias) >> 9);
    }
  } else if (mode == SMOOTH_V_PRED) {
    const uint8_t *w = sm_w + h - 4;
    int bl = L[h - 1];
    for (int r = 0; r < h; r++) {
      int hv = w[r], bias = (256 - hv) * bl + 128;
      for (int c = 0; c < n; c++) dst[r * n + c] = ((hv * A[c] + bias) >> 8);
    }
  } else if (mode == SMOOTH_H_PRED) {
    const uint8_t *w = sm_w + n - 4;
    int tr = A[n - 1], bias = 256 * tr + 128;
    for (int r = 0; r < h; r++) {
      int lh = L[r] - tr;
      for (int c = 0; c < n; c++) dst[r * n + c] = ((w[c] * lh + bias) >> 8);
    }
  } else {  // directional
    WK(pred_dir_px, n * h);
    int angle = mode_angle[mode] + 3 * ad;
    int dx = 0, dy = 0;
    if (angle < 90) dx = dr_deriv[angle];
    else if (angle > 90 && angle < 180) { dx = dr_deriv[180 - angle]; dy = dr_deriv[angle - 90]; }
    else if (angle > 180) dy = dr_deriv[270 - angle];
    if (angle == 90) { for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = A[c]; return; }
    if (angle == 180) { for (int r = 0; r < h; r++) for (int c = 0; c < n; c++) dst[r * n + c] = L[r]; return; }
    int need_a = angle < 180, need_l = angle > 90;
    if ((!need_a && !hl) || (!need_l && !ha)) {          // libaom: the only needed edge is missing -> flat block
      fill_prediction(dst, n * h, need_l ? (ha ? A[0] : midpoint + 1) : (hl ? L[0] : midpoint - 1));
      return;
    }
    const int *a = above + 1, *l = left + 1;
    int ua = 0, ul = 0;
    if (edge_filter_on) {
      int z2 = need_a && need_l;
      const int mean = edge_mean(ed, n);
      if (need_a) { ua = edge_upsample(mean, angle - 90, ed->ft); a = dir_edge(ed, 0, z2, angle - 90, n, 2 * midpoint - 1); }
      if (need_l) { ul = edge_upsample(mean, angle - 180, ed->ft); l = dir_edge(ed, 1, z2, angle - 180, n, 2 * midpoint - 1); }
    }
#ifdef __wasm_simd128__
    if constexpr (sizeof(*dst) == 1) {
      if (n == 4 && h == 4) {
        directional_projection(a, l, mode, ad, angle, dx, dy, ua, ul, dst);
        return;
      }
    }
    if constexpr (sizeof(*dst) == 1) {
    }
#endif
#if defined(TINY_THREE_PRICE) && defined(__wasm_simd128__)
    if constexpr (sizeof(*dst) == 2) {   // 4x4 without angle, filter or upsampling: the same places and weights as for 8 bits
      const bool mixed = need_a && need_l;
      const auto &table = projection_geometry(mode, 0, angle, dx, dy, 0, 0);
      const auto pack = [&](const int *e) { return wasm_i16x8_narrow_i32x4(wasm_v128_load(e - mixed), wasm_v128_load(e - mixed + 4)); };
      const v128_t edge = pack(need_a ? a : l), side = pack(l);
      const auto take = [&](const uint8_t *places) {   // eight samples; a swizzle gives zero for places outside its edge
        const v128_t at = wasm_i8x16_shl(wasm_v128_load64_zero(places), 1), pair = wasm_i8x16_add(wasm_i8x16_shuffle(at, at,
            0,0,1,1,2,2,3,3,4,4,5,5,6,6,7,7), wasm_i16x8_splat(256));
        const v128_t top = wasm_i8x16_swizzle(edge, pair);
        return mixed ? wasm_v128_or(top, wasm_i8x16_swizzle(side, wasm_i8x16_sub(pair, wasm_i8x16_splat(32)))) : top;
      };
      for (int i = 0; i < 16; i += 8) {
        const v128_t first = take(table.first + i), weight = wasm_i16x8_shl(wasm_u16x8_load8x8(table.weight + i), 10);
        wasm_v128_store(dst + i, wasm_i16x8_add(first, wasm_i16x8_q15mulr_sat(wasm_i16x8_sub(take(table.second + i), first), weight)));
      }
      return;
    }
#endif
    if (ua | ul) dr_zones(a, l, n, h, angle, dx, dy, ua, ul, dst);
    else dr_zones(a, l, n, h, angle, dx, dy, 0, 0, dst);
  }
}


static void predict_e(const edges_t *ed, int n, int mode, int ad, uint8_t *dst) {
  predict_intra(ed, n, mode, ad, 128, g_ief_on, dst);
}