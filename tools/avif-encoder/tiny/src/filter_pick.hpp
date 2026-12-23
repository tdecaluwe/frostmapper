// SPDX-License-Identifier: BSD-2-Clause
#ifndef TINY_FILTER_PICK_HPP
#define TINY_FILTER_PICK_HPP

#include <stdint.h>
#include <string.h>
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif

// The decoder's in-loop filters (AV1 specification 7.14 and 7.15) for 8-bit planes, to measure what a frame's
// strengths do to the squared error of its finished reconstruction instead of predicting it from the content.
// Integers only; a sample or a cell per vector lane, so native and WebAssembly builds share one source.
namespace tuning {

template<class V> [[gnu::always_inline]] inline V lane_min(V a, V b) { const V m = V(a < b); return (a & m) | (b & ~m); }
template<class V> [[gnu::always_inline]] inline V lane_max(V a, V b) { const V m = V(a > b); return (a & m) | (b & ~m); }
template<class V> [[gnu::always_inline]] inline V lane_gap(V a, V b) { return lane_max(a, b) - lane_min(a, b); }

// ---- Deblocking: four samples of a horizontal edge ----
typedef int16_t edge_lanes __attribute__((vector_size(8)));

template<int Reach, bool Doubled>   // Reach samples change on each side; the taps beside the centre weigh two like it
[[gnu::always_inline]] inline void deblock_smooth(const edge_lanes *px, edge_lanes *out) {
  constexpr int shift = Reach == 6 ? 4 : 3;
  const auto at = [&](int i) { return px[i < -Reach - 1 ? -Reach - 1 : i > Reach ? Reach : i]; };
  edge_lanes box = at(-2 * Reach);
  for (int j = 1; j <= 2 * Reach; ++j) box += at(j - 2 * Reach);
  for (int i = -Reach; i < Reach; ++i) {
    edge_lanes sum = box + at(i) + (1 << (shift - 1));
    if (Doubled) sum += at(i - 1) + at(i + 1);
    out[i] = sum >> shift;
    box += at(i + 1 + Reach) - at(i - Reach);
  }
}

// `s` is the first sample below the edge, `size` the smaller transform beside it (luma 16 stands for all larger).
inline void deblock_edge(uint8_t *s, int stride, int size, int level, bool chroma) {
  const int reach = size < 8 ? 2 : chroma ? 3 : size < 16 ? 4 : 7;
  edge_lanes rows[14], *px = rows + 7;
  for (int i = -reach; i < reach; ++i) {
    typedef uint8_t bytes __attribute__((vector_size(4)));
    bytes row;
    memcpy(&row, s + i * stride, 4);
    px[i] = __builtin_convertvector(row, edge_lanes);
  }
  const auto any = [](edge_lanes mask) { uint64_t bits; memcpy(&bits, &mask, 8); return bits != 0; };
  edge_lanes varied = px[-reach] ^ px[0];
  for (int i = 1 - reach; i < reach; ++i) varied |= px[i] ^ px[0];
  if (!any(varied)) return;   // nothing to smooth
  const edge_lanes step = lane_gap(px[-1], px[0]);
  const edge_lanes inner = lane_max(lane_gap(px[-2], px[-1]), lane_gap(px[1], px[0]));
  edge_lanes rough = inner;
  if (size >= 8) rough = lane_max(rough, lane_max(lane_gap(px[-3], px[-2]), lane_gap(px[2], px[1])));
  if (size >= 8 && !chroma) rough = lane_max(rough, lane_max(lane_gap(px[-4], px[-3]), lane_gap(px[3], px[2])));
  const edge_lanes keep = edge_lanes(rough <= int16_t(level)) &
      edge_lanes(step * 2 + (lane_gap(px[-2], px[1]) >> 1) <= int16_t(2 * (level + 2) + level));
  if (!any(keep)) return;
  edge_lanes flat = {}, wide = {}, out[14], *o = out + 7;
  for (int i = -reach; i < reach; ++i) o[i] = px[i];
  if (size >= 8) {
    edge_lanes spread = lane_max(inner, lane_max(lane_gap(px[-3], px[-1]), lane_gap(px[2], px[0])));
    if (!chroma) spread = lane_max(spread, lane_max(lane_gap(px[-4], px[-1]), lane_gap(px[3], px[0])));
    flat = keep & edge_lanes(spread <= 1);
    if (size >= 16 && !chroma && any(flat)) {
      edge_lanes far = {};
      for (int i = 4; i < 7; ++i) far = lane_max(far, lane_max(lane_gap(px[-1 - i], px[-1]), lane_gap(px[i], px[0])));
      wide = flat & edge_lanes(far <= 1);
    }
  }
  const auto merge = [&](edge_lanes mask, const edge_lanes *from, int n) {
    for (int i = -n; i < n; ++i) o[i] = (from[i] & mask) | (o[i] & ~mask);
  };
  edge_lanes trial[14], *t = trial + 7;
  int touched = 0;
  if (any(keep & ~flat)) {
    const auto clamp = [](edge_lanes v) { return lane_max(lane_min(v, edge_lanes{} + int16_t(127)), edge_lanes{} - int16_t(128)); };
    const edge_lanes uneven = edge_lanes(inner > int16_t(level >> 4));
    const edge_lanes f = clamp((clamp(px[-2] - px[1]) & uneven) + 3 * (px[0] - px[-1]));
    const edge_lanes a = clamp(f + 4) >> 3, b = clamp(f + 3) >> 3, half = ((a + 1) >> 1) & ~uneven;
    t[-2] = clamp(px[-2] - 128 + half) + 128; t[-1] = clamp(px[-1] - 128 + b) + 128;
    t[0] = clamp(px[0] - 128 - a) + 128; t[1] = clamp(px[1] - 128 - half) + 128;
    merge(keep & ~flat, t, touched = 2);
  }
  if (any(flat & ~wide)) {
    if (chroma) deblock_smooth<2, true>(px, t); else deblock_smooth<3, false>(px, t);
    const int n = chroma ? 2 : 3;
    merge(flat & ~wide, t, n);
    touched = n > touched ? n : touched;
  }
  if (any(wide)) { deblock_smooth<6, true>(px, t); merge(wide, t, touched = 6); }
  for (int i = -touched; i < touched; ++i) {
    typedef uint8_t bytes __attribute__((vector_size(4)));
    const bytes row = __builtin_convertvector(o[i], bytes);
    memcpy(s + i * stride, &row, 4);
  }
}

// Interleaving the two halves of an 8x8 block rotates its index bits by one; three times swap rows and columns.
template<int Size>
inline void transpose_plane(const uint8_t (&from)[Size][Size], uint8_t (&to)[Size][Size]) {
  typedef uint8_t pair __attribute__((vector_size(16)));
  for (int y = 0; y < Size; y += 8) for (int x = 0; x < Size; x += 8) {
    pair v[4];
    for (int r = 0; r < 8; ++r) memcpy((uint8_t *)v + 8 * r, &from[y + r][x], 8);
    for (int turn = 0; turn < 3; ++turn) {
      const pair a = v[0], b = v[1], c = v[2], d = v[3];
      v[0] = __builtin_shufflevector(a, c, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23);
      v[1] = __builtin_shufflevector(a, c, 8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31);
      v[2] = __builtin_shufflevector(b, d, 0, 16, 1, 17, 2, 18, 3, 19, 4, 20, 5, 21, 6, 22, 7, 23);
      v[3] = __builtin_shufflevector(b, d, 8, 24, 9, 25, 10, 26, 11, 27, 12, 28, 13, 29, 14, 30, 15, 31);
    }
    for (int r = 0; r < 8; ++r) memcpy(&to[x + r][y], (uint8_t *)v + 8 * r, 8);
  }
}

// Deblock a raster prefix of superblocks in place, first vertically, then horizontally.
// width(row, column) is the power-of-two transform width at a 4x4 cell.
// Returns the number of 4-sample edges.
template<int Size, class TransformWidth>
inline int deblock_plane(uint8_t (&plane)[Size][Size], int level, bool chroma,
                         int superblocks, const TransformWidth &width) {
  static_assert(Size % 64 == 0);
  static uint8_t turned[Size][Size];
  if (!superblocks) return 0;
  const int full_rows = 16 * (superblocks / (Size / 64));
  const int partial_columns = 16 * (superblocks % (Size / 64));
  int edges = 0;
  for (int pass = 0; pass < 2; ++pass) {
    if (!pass) transpose_plane(plane, turned); else transpose_plane(turned, plane);
    auto &at = pass ? plane : turned;
    for (int r = 1; r < Size / 4; ++r) {
      // Keep both sides of the edge inside the materialized superblock prefix.
      const int end = pass ? (r < full_rows ? Size / 4 : r < full_rows + 16 ? partial_columns : 0)
                           : full_rows + (r < partial_columns ? 16 : 0);
      for (int c = 0; c < end; ++c) {
        const int size = pass ? width(r, c) : width(c, r);
        if ((r * 4) & (size - 1)) continue;
        const int before = pass ? width(r - 1, c) : width(c, r - 1);
        deblock_edge(&at[r * 4][c * 4], Size, before < size ? before : size, level, chroma);
        ++edges;
      }
    }
  }
  return edges;
}

// ---- CDEF: an 8x8 cell ----
typedef int16_t cell_lanes __attribute__((vector_size(128)));

[[gnu::always_inline]] inline cell_lanes load_cell(const uint8_t *px, int stride) {
  typedef uint8_t bytes __attribute__((vector_size(64)));
  bytes v;
  for (int r = 0; r < 8; ++r) memcpy((uint8_t *)&v + 8 * r, px + r * stride, 8);
  return __builtin_convertvector(v, cell_lanes);
}

#ifdef __wasm_simd128__
static inline int cdef_sum(v128_t x) {
  return wasm_i32x4_extract_lane(x, 0) + wasm_i32x4_extract_lane(x, 1) +
         wasm_i32x4_extract_lane(x, 2) + wasm_i32x4_extract_lane(x, 3);
}
#endif

[[gnu::always_inline]] inline int cell_error(cell_lanes a, cell_lanes b) {
  const cell_lanes difference = a - b;
#ifdef __wasm_simd128__
  v128_t chunks[8];
  memcpy(chunks, &difference, sizeof chunks);
  v128_t sum = wasm_i32x4_splat(0);
  for (const auto chunk : chunks)
    sum = wasm_i32x4_add(sum, wasm_i32x4_dot_i16x8(chunk, chunk));
  return cdef_sum(sum);
#else
  int16_t d[64];
  memcpy(d, &difference, sizeof d);
  int sum = 0;
  for (int i = 0; i < 64; ++i) sum += d[i] * d[i];
  return sum;
#endif
}

#ifdef __wasm_simd128__
struct CdefLines {
  v128_t lower = wasm_i16x8_splat(0);
  v128_t upper = wasm_i16x8_splat(0);

  template<int Offset>
  void add(v128_t row) {
    const v128_t zero = wasm_i16x8_splat(0);
    lower = wasm_i16x8_add(lower, wasm_i16x8_shuffle(zero, row, 8 - Offset, 9 - Offset, 10 - Offset, 11 - Offset,
                                                               12 - Offset, 13 - Offset, 14 - Offset, 15 - Offset));
    if constexpr (Offset != 0)
      upper = wasm_i16x8_add(upper, wasm_i16x8_shuffle(row, zero, 8 - Offset, 9 - Offset, 10 - Offset, 11 - Offset,
                                                                12 - Offset, 13 - Offset, 14 - Offset, 15 - Offset));
  }
};

static inline int cdef_line_cost(const CdefLines &lines, const int32_t (&weights)[16]) {
  const auto weight_square = [](v128_t a, const int32_t *weight) {
    return wasm_i32x4_mul(wasm_i32x4_mul(a, a), wasm_v128_load(weight));
  };
  const v128_t first = wasm_i32x4_add(weight_square(wasm_i32x4_extend_low_i16x8(lines.lower), weights),
                                     weight_square(wasm_i32x4_extend_high_i16x8(lines.lower), weights + 4));
  const v128_t second = wasm_i32x4_add(weight_square(wasm_i32x4_extend_low_i16x8(lines.upper), weights + 8),
                                      weight_square(wasm_i32x4_extend_high_i16x8(lines.upper), weights + 12));
  return cdef_sum(wasm_i32x4_add(first, second));
}

// A row contributes to each diagonal's line sums at a fixed offset.
// The shallow directions combine adjacent pixels, or adjacent rows, in pairs.
template<int Row>
static inline int cdef_row(const uint8_t *px, int stride, CdefLines *lines, v128_t &columns, v128_t &pairs) {
  const v128_t values = wasm_i16x8_sub(wasm_u16x8_load8x8(px + Row * stride), wasm_i16x8_splat(128));
  const v128_t zero = wasm_i16x8_splat(0);
  columns = wasm_i16x8_add(columns, values);
  lines[0].add<Row>(values);
  lines[4].add<Row>(wasm_i16x8_shuffle(values, values, 7, 6, 5, 4, 3, 2, 1, 0));

  const v128_t half = wasm_i32x4_extadd_pairwise_i16x8(values);
  const v128_t grouped = wasm_i16x8_narrow_i32x4(half, zero);
  lines[1].add<Row>(grouped);
  lines[3].add<Row>(wasm_i16x8_shuffle(grouped, grouped, 3, 2, 1, 0, 4, 5, 6, 7));

  if constexpr (Row % 2 == 0) pairs = values;
  else {
    pairs = wasm_i16x8_add(pairs, values);
    lines[5].add<3 - Row / 2>(pairs);
    lines[7].add<Row / 2>(pairs);
  }
  const int row_sum = cdef_sum(half);
  return row_sum * row_sum;
}

static inline int cdef_direction_simd(const uint8_t *px, int stride, int &contrast) {
  // Each line's weight is 840 divided by its number of pixels.
  static constexpr int32_t diagonal[16] = {840, 420, 280, 210, 168, 140, 120, 105, 120, 140, 168, 210, 280, 420, 840, 0};
  static constexpr int32_t shallow[16] = {420, 210, 140, 105, 105, 105, 105, 105, 140, 210, 420, 0, 0, 0, 0, 0};
  CdefLines lines[8];
  v128_t columns = wasm_i16x8_splat(0), pairs;
  int horizontal = 0;
  horizontal += cdef_row<0>(px, stride, lines, columns, pairs);
  horizontal += cdef_row<1>(px, stride, lines, columns, pairs);
  horizontal += cdef_row<2>(px, stride, lines, columns, pairs);
  horizontal += cdef_row<3>(px, stride, lines, columns, pairs);
  horizontal += cdef_row<4>(px, stride, lines, columns, pairs);
  horizontal += cdef_row<5>(px, stride, lines, columns, pairs);
  horizontal += cdef_row<6>(px, stride, lines, columns, pairs);
  horizontal += cdef_row<7>(px, stride, lines, columns, pairs);
  const int cost[8] = {
    cdef_line_cost(lines[0], diagonal), cdef_line_cost(lines[1], shallow),
    105 * horizontal, cdef_line_cost(lines[3], shallow),
    cdef_line_cost(lines[4], diagonal), cdef_line_cost(lines[5], shallow),
    105 * cdef_sum(wasm_i32x4_dot_i16x8(columns, columns)), cdef_line_cost(lines[7], shallow)
  };
  int best = 0;
  for (int d = 1; d < 8; ++d) if (cost[d] > cost[best]) best = d;
  contrast = (cost[best] - cost[(best + 4) & 7]) >> 10;
  return best;
}
#endif

// Dominant direction (0..7) of a cell and its contrast against the orthogonal one.
inline int cdef_direction(const uint8_t *px, int stride, int &contrast) {
#ifdef __wasm_simd128__
  return cdef_direction_simd(px, stride, contrast);
#else
  static constexpr int weight[9] = {0, 840, 420, 280, 210, 168, 140, 120, 105};
  int partial[8][15]{}, cost[8]{};
  for (int i = 0; i < 8; ++i) for (int j = 0; j < 8; ++j) {
    const int v = px[i * stride + j] - 128;
    partial[0][i + j] += v;
    partial[1][i + j / 2] += v;
    partial[2][i] += v;
    partial[3][3 + i - j / 2] += v;
    partial[4][7 + i - j] += v;
    partial[5][3 - i / 2 + j] += v;
    partial[6][j] += v;
    partial[7][i / 2 + j] += v;
  }
  const auto sq = [](int v) { return v * v; };
  for (int i = 0; i < 8; ++i) { cost[2] += sq(partial[2][i]); cost[6] += sq(partial[6][i]); }
  cost[2] *= weight[8]; cost[6] *= weight[8];
  for (int d = 0; d < 8; d += 4) {
    for (int i = 0; i < 7; ++i) cost[d] += (sq(partial[d][i]) + sq(partial[d][14 - i])) * weight[i + 1];
    cost[d] += sq(partial[d][7]) * weight[8];
  }
  for (int d = 1; d < 8; d += 2) {
    for (int j = 0; j < 5; ++j) cost[d] += sq(partial[d][3 + j]);
    cost[d] *= weight[8];
    for (int j = 0; j < 3; ++j) cost[d] += (sq(partial[d][j]) + sq(partial[d][10 - j])) * weight[2 * j + 2];
  }
  int best = 0;
  for (int d = 1; d < 8; ++d) if (cost[d] > cost[best]) best = d;
  contrast = (cost[best] - cost[(best + 4) & 7]) >> 10;
  return best;
#endif
}

// The strengths tried, as coded in the frame header (secondary 3 means 4), off first. Chosen greedily from all 32
// pairs on 188 tiles x 6 qualities: these five stay within 0.015 dB of the best of all.
struct CdefStrength { int primary, secondary; };
inline constexpr CdefStrength cdef_strengths[] = {{0, 0}, {2, 0}, {2, 1}, {8, 1}, {15, 3}};
inline constexpr int cdef_strength_count = sizeof(cdef_strengths) / sizeof(cdef_strengths[0]);

// Coded cells measured per frame. On 119 tiles 112 lose 0.02 % against measuring all of them, 64 lose 0.05 %.
inline constexpr int cdef_sample_cells = 112;

struct FilterErrors {
  int64_t sum[cdef_strength_count];
  int best() const {
    int b = 0;
    for (int i = 1; i < cdef_strength_count; ++i) if (sum[i] < sum[b]) b = i;
    return b;
  }
  int64_t least() const { return sum[best()]; }
};

constexpr int whole_log2(int v) { return 31 - __builtin_clz(unsigned(v)); }

// Adds a cell's squared error under every strength. The cell lies at least two samples inside the plane.
// `contrast` scales the luma primary strength; pass -1 for chroma.
inline void cdef_errors(const uint8_t *rec, const uint8_t *src, int stride, int direction, int contrast, int damping,
                        FilterErrors &errors) {
  static constexpr int8_t step[8][2][2] = {{{-1, 1}, {-2, 2}}, {{0, 1}, {-1, 2}}, {{0, 1}, {0, 2}}, {{0, 1}, {1, 2}},
                                           {{1, 1}, {2, 2}},   {{1, 0}, {2, 1}},  {{1, 0}, {2, 0}}, {{1, 0}, {2, -1}}};
  const cell_lanes centre = load_cell(rec, stride), source = load_cell(src, stride);
  // Taps along the direction, then 45 degrees to either side: differences to the centre and the range spanned.
  cell_lanes size[3][4], sign[3][4], least = centre, most = centre;
  for (int g = 0; g < 3; ++g) for (int k = 0; k < 4; ++k) {
    const auto &s = step[(direction + (g == 0 ? 0 : g == 1 ? 2 : 6)) & 7][k / 2];
    const int offset = s[0] * stride + s[1];
    const cell_lanes v = load_cell(rec + (k & 1 ? -offset : offset), stride), d = v - centre;
    sign[g][k] = d >> 15;
    size[g][k] = (d ^ sign[g][k]) - sign[g][k];
    least = lane_min(least, v);
    most = lane_max(most, v);
  }
  const cell_lanes range = most - least;
  uint64_t words[16], varied = 0;
  memcpy(words, &range, sizeof words);
  for (const uint64_t w : words) varied |= w;
  if (!varied) {   // nothing to filter
    const int e = cell_error(source, centre);
    for (auto &sum : errors.sum) sum += e;
    return;
  }
  const auto weigh = [&](int g, int strength, int near, int far) {
    const int s = damping - whole_log2(strength), shift = s > 0 ? s : 0;
    cell_lanes sum = {};
    for (int k = 0; k < 4; ++k) {
      const cell_lanes room = lane_min(lane_max(int16_t(strength) - (size[g][k] >> shift), cell_lanes{}), size[g][k]);
      const int16_t weight = k < 2 ? near : far;
      sum += ((room ^ sign[g][k]) - sign[g][k]) * weight;
    }
    return sum;
  };
  cell_lanes first = {}, second = {};
  CdefStrength have = {0, 0};
  int applied = 0;
  // The unfiltered entry compares the centre samples directly.
  static_assert(cdef_strengths[0].primary == 0 && cdef_strengths[0].secondary == 0);
  errors.sum[0] += cell_error(source, centre);
  for (int i = 1; i < cdef_strength_count; ++i) {
    const auto want = cdef_strengths[i];
    if (want.primary != have.primary) {
      applied = want.primary;
      if (contrast >= 0) {
        const int level = contrast >> 6 ? whole_log2(contrast >> 6) : 0;
        applied = contrast ? (applied * (4 + (level < 12 ? level : 12)) + 8) >> 4 : 0;
      }
      first = applied ? weigh(0, applied, applied & 1 ? 3 : 4, applied & 1 ? 3 : 2) : cell_lanes{};
    }
    if (want.secondary != have.secondary) {
      const int strength = want.secondary == 3 ? 4 : want.secondary;
      second = strength ? weigh(1, strength, 2, 1) + weigh(2, strength, 2, 1) : cell_lanes{};
    }
    have = want;
    const cell_lanes change = first + second, v = centre + ((change + int16_t(8) + (change >> 15)) >> 4);
    // Either tap group alone is a weighted average within the sample
    // range. AV1 clips only when both groups contribute.
    errors.sum[i] += cell_error(source, applied && want.secondary ? lane_min(lane_max(v, least), most) : v);
  }
}

} // namespace tuning
#endif
