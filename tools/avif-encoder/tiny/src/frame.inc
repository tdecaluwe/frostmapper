// ================================================================ frame source and statistics
// The frame is read one superblock at a time through the caller's tiny_source, in raster order, once per pass: a first
// pass gathers the statistics that decide frame-wide settings in fixed-size aggregates, the second one encodes.
// Neither the reader nor the statistics keep anything that grows with the frame.
enum FrameSamples { SamplesYcc, SamplesGbr, SamplesGrey, SamplesAlpha, SamplesWideGbr, SamplesWideYcgco, SamplesWideAlpha };
struct FrameInput {
  const tiny_source *source;
  FrameSamples samples;
  bool fill_hidden;        // colour under fully transparent pixels is free: continue the visible colour beside it
  bool translucent;        // the source has transparency
};
static FrameInput frame_input;
#ifndef TINY_THREE_PRICE
static unsigned window_opacity;   // sum of squared alpha over every fourth pixel and row of the superblock, before filling
#endif

static inline int clamp8(int v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
static inline int visible_width(void) { return frame_w - sb_left < 64 ? frame_w - sb_left : 64; }
static inline int visible_height(void) { return frame_h - sb_top < 64 ? frame_h - sb_top : 64; }

// Reads superblocks in raster order into window_rgba with one pixel more on every side; the frame's edges are repeated.
// Hidden pixels take the last visible pixel of their row (a leading run the first one), rows without any the nearest
// row that has some. Rows are looked up as the bands advance, so this needs state for one band of superblocks only.
struct SuperblockReader {
  struct Search { int previous, from, next; };   // last visible row so far; the first one at or after `from` is `next`
  Search search, band_search;
  int rows[66];              // the frame row that supplies each row of the window; frame_h: no visible pixel at all
  uint32_t carry[66];        // the pixel left of the window's superblock, after filling

  static TINY_WASM_SIZE bool first_visible(int y, uint32_t *pixel) {
    uint32_t chunk[64];
    for (int x = 0; x < frame_w; x += 64) {
      const int n = frame_w - x < 64 ? frame_w - x : 64;
      frame_input.source->read(frame_input.source->context, x, y, n, 1, (uint8_t *)chunk, sizeof chunk);
      for (int i = 0; i < n; ++i) if (chunk[i] >> 24) { *pixel = chunk[i]; return true; }
    }
    return false;
  }
  TINY_WASM_SIZE int next_visible(int y) {
    uint32_t pixel;
    if (y < search.from || y > search.next) {
      search.from = search.next = y;
      while (search.next < frame_h && !first_visible(search.next, &pixel)) ++search.next;
    }
    return search.next;
  }
  TINY_WASM_SIZE void start_band(void) {
    if (sb_top == 0) band_search = {-1, 0, -1};
    search = band_search;
    for (int r = 0; r < 66; ++r) {
      const int y = sb_top - 1 + r;
      if (r == 64) band_search = search;   // the next band starts with this row
      if (y < 0 || y >= frame_h) { rows[r] = -1; continue; }
      const int next = next_visible(y);
      if (next == y) search.previous = y;
      const int previous = search.previous;
      rows[r] = previous >= 0 && (next == frame_h || y - previous <= next - y) ? previous : next;
      if (r && rows[r] == rows[r - 1]) carry[r] = carry[r - 1];
      else if (rows[r] == frame_h) carry[r] = ~0u;
      else first_visible(rows[r], &carry[r]);
    }
  }
  TINY_WASM_SIZE void load(void) {
#ifndef TINY_THREE_PRICE
    window_opacity = 0;
#endif
    const auto *source = frame_input.source;
    const int height = visible_height(), width = visible_width();
    const int top = sb_top ? -1 : 0, bottom = sb_top + height < frame_h ? height + 1 : height;
    const int left = sb_left ? -1 : 0, right = sb_left + width < frame_w ? width + 1 : width;
    if (!frame_input.fill_hidden) {
      source->read(source->context, sb_left + left, sb_top + top, right - left, bottom - top,
                   window_rgba[1 + top] + 4 * (1 + left), sizeof window_rgba[0]);
    } else {
      if (sb_left == 0) start_band();
      for (int r = top; r < bottom; ++r) {
        uint8_t *row = window_rgba[1 + r] + 4;
        uint32_t last = carry[1 + r], *const pixel = (uint32_t *)row;
        if (left) pixel[-1] = last;
        if (rows[1 + r] == frame_h) memset(row, 255, 4 * right);
        else {
          source->read(source->context, sb_left, rows[1 + r], right, 1, row, sizeof window_rgba[0]);
#ifndef TINY_THREE_PRICE
          if (rows[1 + r] == sb_top + r && r >= 0 && r < height && !(r & 3)) add_opacity(row, width);
#endif
          for (int c = 0; c < right; ++c) {
            if (pixel[c] >> 24) last = pixel[c]; else pixel[c] = last;
            if (c == 63) carry[1 + r] = last;
          }
        }
      }
    }
#ifndef TINY_THREE_PRICE
    if (!frame_input.fill_hidden && frame_input.translucent)
      for (int r = 0; r < height; r += 4) add_opacity(window_rgba[1 + r] + 4, width);
#endif
    // Repeat the frame's edges.
    for (int r = top; r < bottom; ++r) {
      uint32_t *const pixel = (uint32_t *)window_rgba[1 + r] + 1;
      if (!left) pixel[-1] = pixel[0];
      for (int c = right; c < 65; ++c) pixel[c] = pixel[right - 1];
    }
    if (!top) memcpy(window_rgba[0], window_rgba[1], sizeof window_rgba[0]);
    for (int r = bottom; r < 65; ++r) memcpy(window_rgba[1 + r], window_rgba[bottom], sizeof window_rgba[0]);
  }
#ifndef TINY_THREE_PRICE
  static TINY_WASM_SIZE void add_opacity(const uint8_t *row, int width) {
    for (int c = 0; c < width; c += 4) window_opacity += unsigned(row[4 * c + 3]) * row[4 * c + 3];
  }
#endif
};

#ifdef TINY_WIDE_LOSSLESS
struct LosslessColorSample { int y, u, v; };
static LosslessColorSample ycgco_re(const uint8_t *pixel) {
  const int co = int(pixel[0]) - pixel[2], t = pixel[2] + (co >> 1);
  const int cg = int(pixel[1]) - t;
  return {t + (cg >> 1), cg + 512, co + 512};
}
static inline int expand_10bit(int value) { return 4 * value + (value > 42) + (value > 127) + (value > 212); }   // round(value * 1023 / 255)

// Out of line, like the other loops over every pixel here: the callers are compiled for size.
static TINY_WASM_NOINLINE void convert_ycgco(const uint8_t *__restrict rgba, uint16_t *const wide[3], uint8_t *const sample[3], int count) {
  uint16_t *const __restrict a = wide[0], *const __restrict b = wide[1], *const __restrict c = wide[2];
  uint8_t *const __restrict sa = sample[0], *const __restrict sb = sample[1], *const __restrict sc = sample[2];
#pragma clang loop vectorize_width(8) interleave(disable)
  for (int i = 0; i < count; ++i) {
    const int16_t red = rgba[4 * i], green = rgba[4 * i + 1], blue = rgba[4 * i + 2];
    const int16_t co = red - blue, t = blue + int16_t(co >> 1), cg = green - t, y = t + int16_t(cg >> 1);   // ycgco_re()
    const uint16_t u = cg + 512, v = co + 512;
    a[i] = y; b[i] = u; c[i] = v;
    sa[i] = y; sb[i] = u >> 2; sc[i] = v >> 2;
  }
}
static TINY_WASM_SIZE void convert_wide(const uint8_t *rgba, uint16_t *const wide[3], uint8_t *const sample[3], int count) {
  // The 8-bit samples keep the scale of the frame-level content heuristics.
  const int samples = frame_input.samples;
  if (samples == SamplesWideYcgco) { convert_ycgco(rgba, wide, sample, count); return; }
  for (int p = 0; p < (samples == SamplesWideAlpha ? 1 : 3); ++p) {
    const int channel = samples == SamplesWideAlpha ? 3 : (p + 1) % 3;
    for (int i = 0; i < count; ++i) {
      const int value = expand_10bit(rgba[4 * i + channel]);
      wide[p][i] = value;
      sample[p][i] = p ? value >> 2 : rgba[4 * i + channel];
    }
  }
}
#endif

// A row of 4 * groups RGBA pixels -> the coded planes. Colour is BT.601 full range, in 16.16 fixed point.
static TINY_WASM_NOINLINE void convert_bt601(const uint8_t *rgba, uint8_t *const plane[3], int groups) {
  uint8_t *const __restrict luma = plane[0], *const __restrict cb = plane[1], *const __restrict cr = plane[2];
#ifdef __wasm_simd128__
  // Each lane holds one RGBA pixel. The scalar code below in the same integers: products of (red, blue) pairs in
  // 16-bit factors, negated where a factor is 32768.
  for (int i = 0; i < 4 * groups; i += 4) {
    const v128_t pixels = wasm_v128_load(rgba + 4 * i);
    const v128_t red_blue = wasm_v128_and(pixels, wasm_i32x4_splat(0xff00ff));
    const v128_t green = wasm_v128_and(wasm_u32x4_shr(pixels, 8), wasm_i32x4_splat(255));
    const auto plane_sample = [&](int by_green, int by_red, int by_blue, int offset) {   // offset - (red, blue) + green
      return wasm_i32x4_shr(wasm_i32x4_sub(wasm_i32x4_add(wasm_i32x4_mul(green, wasm_i32x4_splat(by_green)), wasm_i32x4_splat(offset)),
                                           wasm_i32x4_dot_i16x8(red_blue, wasm_i32x4_splat((by_red & 65535) | by_blue * 65536))), 16);
    };
    const v128_t y = plane_sample(38470, -19595, -7471, 32768);
    const v128_t u = plane_sample(-21709, 11059, -32768, (128 << 16) + 32768);
    const v128_t v = plane_sample(-27439, -32768, 5329, (128 << 16) + 32768);
    const v128_t samples = wasm_u8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(y, u), wasm_i16x8_narrow_i32x4(v, v));
    wasm_v128_store32_lane(luma + i, samples, 0);
    wasm_v128_store32_lane(cb + i, samples, 1);
    wasm_v128_store32_lane(cr + i, samples, 2);
  }
#else
  for (int i = 0; i < 4 * groups; ++i) {
    const int r = rgba[4 * i], g = rgba[4 * i + 1], b = rgba[4 * i + 2];
    luma[i] = clamp8((19595 * r + 38470 * g + 7471 * b + 32768) >> 16);
    cb[i] = clamp8(((-11059 * r - 21709 * g + 32768 * b + 32768) >> 16) + 128);
    cr[i] = clamp8(((32768 * r - 27439 * g - 5329 * b + 32768) >> 16) + 128);
  }
#endif
}

struct KeptSource {
  int index;
#ifndef TINY_THREE_PRICE
  unsigned opacity;
#endif
  uint8_t rgba[66][4 * 68], plane[3][66][68];
};
// What the frame needs again of its last 16 superblocks: the residuals a lossless one replays (body5.inc), or the loaded
// source of a lossy one, whose second pass finds all of a frame of up to 16 superblocks here.
struct ReplayBlock {
  int x, y;
  int16_t qc[3][64 * 64];
  uint8_t pm[2][64 * 64];
  blk_t bl[BL_COUNT];
  uint8_t split[BL_COUNT];
  uint32_t baseline[SB4][SB4];
};
enum { REPLAY_GROUP = 16 };
static union {
#ifdef TINY_WIDE_LOSSLESS
  ReplayBlock replay[REPLAY_GROUP];
#endif
  KeptSource source[16];
} superblock_store;
static bool keep_source;
static TINY_WASM_SIZE void copy_kept(KeptSource &kept, bool restore) {
  const auto copy = [=](void *slot, void *live, size_t n) TINY_WASM_SIZE { restore ? memcpy(live, slot, n) : memcpy(slot, live, n); };
#ifndef TINY_THREE_PRICE
  copy(&kept.opacity, &window_opacity, sizeof window_opacity);
#endif
  copy(kept.rgba, window_rgba, sizeof window_rgba);
  for (int p = 0; p < 3; ++p) for (int r = 0; r < 66; ++r) copy(kept.plane[p][r], &E.src[p][SBY - 1 + r][SBX - 1], 68);
}

static TINY_WASM_NOINLINE void copy_channel(const uint8_t *rgba, int channel, uint8_t *out, int groups) {
#ifdef __wasm_simd128__
  const v128_t bytes = wasm_i32x4_splat(0x0c080400 + channel * 0x01010101);
  for (int i = 0; i < 4 * groups; i += 4) wasm_v128_store32_lane(out + i, wasm_i8x16_swizzle(wasm_v128_load(rgba + 4 * i), bytes), 0);
#else
  for (int i = 0; i < 4 * groups; ++i) out[i] = rgba[4 * i + channel];
#endif
}
static TINY_WASM_SIZE void convert_row(const uint8_t *rgba, uint8_t *const plane[3], int groups) {
  const int samples = frame_input.samples;
  if (samples == SamplesAlpha) copy_channel(rgba, 3, plane[0], groups);
  else if (samples == SamplesGbr || samples == SamplesGrey) {
    copy_channel(rgba, 1, plane[0], groups);
    for (int p = 1; p < 3; ++p)
      if (samples == SamplesGrey) memset(plane[p], 128, 4 * groups); else copy_channel(rgba, 4 - 2 * p, plane[p], groups);
  } else convert_bt601(rgba, plane, groups);
}

// Loads the superblock at (sb_left, sb_top) into E.src (and wide_source).
static TINY_WASM_SIZE void load_source(SuperblockReader &reader) {
  KeptSource &kept = superblock_store.source[superblock_index() % 16];
  if (keep_source && kept.index == superblock_index()) { copy_kept(kept, true); return; }
  reader.load();
  for (int r = 0; r < 66; ++r) {
    uint8_t *const plane[3] = {&E.src[0][SBY - 1 + r][SBX - 1], &E.src[1][SBY - 1 + r][SBX - 1], &E.src[2][SBY - 1 + r][SBX - 1]};
#ifdef TINY_WIDE_LOSSLESS
    if (g_sample_depth == 10) {
      uint16_t *const wide[3] = {&wide_source[0][SBY - 1 + r][SBX - 1], &wide_source[1][SBY - 1 + r][SBX - 1], &wide_source[2][SBY - 1 + r][SBX - 1]};
      convert_wide(window_rgba[r], wide, plane, 66);
      continue;
    }
#endif
    convert_row(window_rgba[r], plane, 17);
  }
  if (keep_source) { kept.index = superblock_index(); copy_kept(kept, false); }
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10 && sb_top && sb_left + 64 < frame_w) {
    // The source also serves as the reconstruction: prediction reaches 64 pixels past the superblock in the row above.
    uint8_t above[64 * 4], unused[3][64];
    const int x = sb_left + 64, n = frame_w - x < 64 ? frame_w - x : 64;
    frame_input.source->read(frame_input.source->context, x, sb_top - 1, n, 1, above, sizeof above);
    for (int c = n; c < 64; ++c) memcpy(above + 4 * c, above + 4 * (n - 1), 4);
    uint16_t *const wide[3] = {&wide_source[0][SBY - 1][SBX + 64], &wide_source[1][SBY - 1][SBX + 64], &wide_source[2][SBY - 1][SBX + 64]};
    uint8_t *const sample[3] = {unused[0], unused[1], unused[2]};
    convert_wide(above, wide, sample, 64);
  }
#endif
}

// ---- Statistics of the first pass
// Positions first, first + stride, ... below `end`.
static inline int64_t positions(int first, int stride, int end) { return end <= first ? 0 : (end - first + stride - 1) / stride; }

struct FrameStats {
  bool grey;
  int64_t smooth_blocks, blocks;                  // lossless: 4x4 blocks with small but not zero steps
  int64_t chroma, soft, flat, hard;               // |U - 128| + |V - 128|; neighbour steps of 1..3, 0, 48+
  double colours;                                 // distinct colours per 65536 pixels
  int64_t noise_triples, noise_first, noise_second;   // alpha
  int64_t strong_chroma, flat_samples, small_edges, strong_edges, luma_edges;
  int64_t endpoints[3];                           // samples at the ends of their range
  unsigned score_low, score_high; int64_t score_sum;
  float visibility_mean;
};
struct StatsWanted { bool blocks, colours, noise, edges, endpoints, scores, content, visibility; unsigned range_cap;
  int64_t neutral, flat, hard;                    // the photo decision needs `soft` below this chroma, else flat and hard steps up to these
};

// The number of distinct colours grows with the area, near the photo threshold by its 3/4 power (measured on crops of
// 63 map and photo tiles). Counts are taken per 16 superblocks, the area the thresholds were fitted on, and averaged.
struct ColourCounter {
  uint8_t seen[1 << 17];
  unsigned superblocks, distinct; int64_t pixels; double sum, weight;
  void reset() { sum = weight = 0; clear(); }
  void clear() { memset(seen, 0, sizeof seen); superblocks = distinct = 0; pixels = 0; }
  TINY_TP_APART void close() {
    if (!pixels) return;
    const double area = double(pixels) / 65536, quarter = __builtin_sqrt(__builtin_sqrt(area));
    sum += area == 1 ? distinct : distinct * quarter;   // area x (distinct / area^(3/4))
    weight += area;
  }
  TINY_WASM_NOINLINE void add(int w, int h) {
    if (superblocks == 16) { close(); clear(); }
    enum { PLANE = sizeof E.src[0] };
    for (int r = 0; r < h; ++r) for (const uint8_t *p = &E.src[0][SBY + r][SBX], *end = p + w; p < end; ++p) {
      const unsigned v = (p[0] * 0x9E3779B1u ^ p[PLANE] * 0x85EBCA6Bu ^ p[2 * PLANE] * 0xC2B2AE35u) >> 15;
      distinct += !seen[v]; seen[v] = 1;
    }
    ++superblocks; pixels += w * h;
  }
  double mean() { close(); return weight ? sum / weight : 0; }
};
static ColourCounter colour_counter;

#ifndef TINY_THREE_PRICE
// How much an 8x8 cell's luma range counts for a superblock's share of the search, each capped so a few extreme ranges
// cannot dominate the allocation.
static TINY_WASM_SIZE unsigned superblock_score(unsigned range_cap) {
  unsigned score = 0, cells = 0;
  for (int y = 0; y < visible_height(); y += 8) for (int x = 0; x < visible_width(); x += 8, ++cells) {
    uint8_t lo = 255, hi = 0;
    for (int r = 0; r < 8; ++r) for (int c = 0; c < 8; ++c) {
      const uint8_t v = E.src[0][SBY + y + r][SBX + x + c];
      lo = v < lo ? v : lo; hi = v > hi ? v : hi;
    }
    const unsigned range = hi - lo;
    score += range < range_cap ? range : range_cap;
  }
  return score * 64 / cells;
}
#endif
// Lossless samples at the ends of their range, per plane.
static TINY_WASM_SIZE void count_endpoints(int64_t (&count)[3], int w, int h) {
  const auto add = [&](const auto &planes, int maximum) {
    for (int p = 0; p < (E.aux ? 1 : 3); ++p) {
      int n = 0;
      for (int r = SBY; r < SBY + h; ++r) {
        const auto *row = &planes[p][r][SBX];
        for (int c = 0; c < w; ++c) n += (row[c] == 0) | (row[c] == maximum);
      }
      count[p] += n;
    }
  };
#ifdef TINY_WIDE_LOSSLESS
  if (g_sample_depth == 10) { add(wide_source, 1023); return; }
#endif
  add(E.src, 255);
}
#ifndef TINY_THREE_PRICE
static TINY_WASM_SIZE float superblock_visibility(void) {
  const int samples = ((visible_width() + 3) / 4) * ((visible_height() + 3) / 4);
  return window_opacity * (1.0f / (samples * 255 * 255));
}
#endif

#ifdef TINY_THREE_PRICE
// Features and content of recent superblocks. The second pass finds a frame of 16 superblocks here as the first one left
// it; in a larger frame it measures them again. The results are the same.
enum { MEASURED = 16 };
static struct { int key; tuning::three_price::Features table; } feature_cache[MEASURED];
static TINY_TP_APART const tuning::three_price::Features &superblock_features(void) {
  const int index = superblock_index();
  auto &slot = feature_cache[index % MEASURED];
  if (slot.key != index) {
    slot.key = index;
    slot.table.compute(&E.src[0][SBY][SBX], &E.src[1][SBY][SBX], &E.src[2][SBY][SBX], FW,
                       visible_width(), visible_height(), sb_left > 0, sb_top > 0);
  }
  return slot.table;
}

// Calibration: the features of an aligned block of the last encoded 256x256 tile (n a power of two, 8 to 64).
extern "C" void tiny_tp_block_features(int x, int y, int n, int32_t *out) {
  feature_cache[(y >> 6) * 4 + (x >> 6)].table.block(x & 63, y & 63, n, out);
}

// Local content looks at the 3x3 superblocks around each one. Raw measurements are kept for four rows: all of a frame up to
// 256 pixels high from the first pass; in a higher one the second pass measures again, one row ahead.
enum { CONTENT_ROWS = 4 };
static tuning::RawContent raw_content[CONTENT_ROWS][MAX_FRAME_WIDTH / 64];
static void measure_content(void) {
  const uint8_t *const plane[3] = {&E.src[0][SBY][SBX], &E.src[1][SBY][SBX], &E.src[2][SBY][SBX]};
  tuning::measure_superblock(plane, FW, visible_width(), visible_height(), raw_content[sb_top / 64 % CONTENT_ROWS][sb_left / 64]);
}
static SuperblockReader ahead_reader;
// Content of the superblock about to be coded; call before loading it.
static TINY_WASM_SIZE tuning::LocalContent superblock_content(void) {
  const int left = sb_left, top = sb_top, column = left / 64, row = top / 64;
  if (left == 0 && sb_rows() > CONTENT_ROWS) {
    for (sb_top = top ? top + 64 : 0; sb_top <= top + 64 && sb_top < frame_h; sb_top += 64)
      for (sb_left = 0; sb_left < frame_w; sb_left += 64) { load_source(ahead_reader); measure_content(); }
    sb_left = left; sb_top = top;
  }
  const tuning::RawContent *near[9];
  int count = 0;
  for (int y = row - 1; y <= row + 1; ++y) for (int x = column - 1; x <= column + 1; ++x)
    if (x >= 0 && y >= 0 && x < sb_columns() && y < sb_rows()) near[count++] = &raw_content[y % CONTENT_ROWS][x];
  return tuning::local_content(raw_content[row % CONTENT_ROWS][column], near, count);
}
#endif

static SuperblockReader frame_reader;
#ifdef TINY_THREE_PRICE
// Replaces the superblock's full chroma, which the statistics want, by the samples that are coded, at the plane's top left
// corner. (-1, 5, 5, -1) / 8 in each halved direction: decoders interpolate between the samples, and this loses less to that
// than the mean of two pixels does. A pixel is read before a sample takes its place.
static TINY_WASM_SIZE void subsample_source(void) {
  typedef int16_t v8s __attribute__((vector_size(16))); typedef uint16_t v8u __attribute__((vector_size(16), aligned(1))); typedef uint8_t v8b_t __attribute__((vector_size(8)));
  const int shift = 3 + 3 * ss_y; const int16_t half = int16_t(1 << (shift - 1));
  for (int p = 1; p < 3; ++p) for (int r = 0; r < 64 >> ss_y; ++r) for (int c = 0; c < 32; c += 8) {
    const auto row = [&](int i) {   // eight sums: each 16-bit lane holds a sample and its right neighbour
      const uint8_t *from = &E.src[p][SBY + (r << ss_y) + i][SBX + 2 * c - 1];
      const v8u a = *(const v8u *)from, b = *(const v8u *)(from + 2);
      return (v8s)(5 * ((a >> 8) + (b & 255)) - (a & 255) - (b >> 8));
    };
    v8s sum = row(0);
    if (ss_y) sum = 5 * (sum + row(1)) - row(-1) - row(2);
    sum = (sum + half) >> shift;
    sum &= sum > 0; v8s over = sum > 255; sum = (sum & ~over) | (over & 255);
    const auto bytes = __builtin_convertvector(sum, v8b_t);
    memcpy(&E.src[p][SBY + r][SBX + c], &bytes, 8);
  }
}
#endif

static TINY_WASM_NOINLINE int chroma_deviation(const uint8_t (*plane)[FW], int w, int h) {
  int sum = 0;
  for (int r = SBY; r < SBY + h; ++r) {
    uint16_t row = 0;
#pragma clang loop interleave(disable)
    for (int c = SBX; c < SBX + w; ++c) row += uint8_t(plane[r][c] > 128 ? plane[r][c] - 128 : 128 - plane[r][c]);
    sum += row;
  }
  return sum;
}
// Luma steps from each of the superblock's first w x h samples to the one `step` further.
static TINY_WASM_NOINLINE void count_steps(FrameStats &s, int step, int w, int h) {
  int soft = 0, flat = 0, hard = 0;
  for (int r = 0; r < h; ++r) {
    const uint8_t *a = &E.src[0][SBY + r][SBX], *b = a + step;
    uint8_t row_soft = 0, row_flat = 0, row_hard = 0;   // at most 64 each
#pragma clang loop interleave(disable)
    for (int c = 0; c < w; ++c) {
      const uint8_t d = a[c] > b[c] ? a[c] - b[c] : b[c] - a[c];
      row_soft += uint8_t(d - 1) < 3; row_flat += d == 0; row_hard += d >= 48;
    }
    soft += row_soft; flat += row_flat; hard += row_hard;
  }
  s.soft += soft; s.flat += flat; s.hard += hard;
}

// The first pass. Calls each(stats) for every superblock while it is loaded.
template<class Each>
static TINY_WASM_SIZE void measure_frame(FrameStats &s, const StatsWanted &want, const Each &each) {
  s = {};
  s.grey = true;
  if (want.colours) colour_counter.reset();
  keep_source = !E.lossless && sb_columns() * sb_rows() <= 16;
  if (keep_source) for (auto &kept : superblock_store.source) kept.index = -1;
#ifdef TINY_THREE_PRICE
  if (want.content) for (auto &slot : feature_cache) slot.key = -1;
#endif
  for (sb_top = 0; sb_top < frame_h; sb_top += 64) for (sb_left = 0; sb_left < frame_w; sb_left += 64) {
    load_source(frame_reader);
    const int w = visible_width(), h = visible_height();
    const auto &src = E.src;
    // Neighbours one step right and down exist inside the frame only.
    const int across = sb_left + w < frame_w ? w : w - 1, down = sb_top + h < frame_h ? h : h - 1;
    if (!E.aux) {
      const int chroma = chroma_deviation(src[1], w, h) + chroma_deviation(src[2], w, h);
      s.grey &= !chroma;
      s.chroma += chroma;
    }
    if (want.blocks && (w & h) == 64 && uniform(&src[0][SBY - 1][SBX - 1], 64, 65) && uniform(&src[0][SBY - 1][SBX], 64, 65))
      s.blocks += (sb_top ? 16 : 15) * (sb_left ? 16 : 15);
    else if (want.blocks) for (int y = sb_top ? 0 : 4; y < h; y += 4) for (int x = sb_left ? 0 : 4; x < w; x += 4) {
      int mx = 0;
      for (int r = -1; r < 4; r++) for (int c = -1; c < 4; c++) {
        const int v = src[0][SBY + y + r][SBX + x + c];
        if (c < 3) { int d = abs(src[0][SBY + y + r][SBX + x + c + 1] - v); if (d > mx) mx = d; }
        if (r < 3) { int d = abs(src[0][SBY + y + r + 1][SBX + x + c] - v); if (d > mx) mx = d; }
      }
      s.smooth_blocks += mx > 0 && mx < E.settings->fis;
      ++s.blocks;
    }
    if (want.colours) {
      colour_counter.add(w, h);
      if (s.chroma < want.neutral || (s.flat < want.flat && s.hard < want.hard)) {
        count_steps(s, 1, across, h);
        count_steps(s, FW, w, down);
      }
    }
    if (want.noise) for (int y = 1; y < down; y += 2) for (int x = 1; x < across; x += 2) {
      const uint8_t *p = &src[0][SBY + y][SBX + x];
      const int a = *p;
      if (a == 0 || a == 255) continue;
      for (int axis = 0; axis < 2; ++axis) {
        const int b = p[axis ? -FW : -1], c = p[axis ? FW : 1];
        if (b == 0 || b == 255 || c == 0 || c == 255) continue;
        ++s.noise_triples;
        s.noise_first += abs(a - b) + abs(a - c);
        s.noise_second += abs(b + c - 2 * a);
      }
    }
    if (want.edges) for (int y = SBY + 1; y < SBY + h; y += 4) for (int x = SBX + 1; x < SBX + w; x += 4) {
      const int l = src[0][y][x], dx = abs(l - src[0][y][x - 1]), dy = abs(l - src[0][y - 1][x]);
      s.luma_edges += (dx >= 16) + (dy >= 16);
#ifndef TINY_THREE_PRICE   // only the ordinary build places its search by these
      const int u = src[1][y][x], v = src[2][y][x], edge = dx > dy ? dx : dy;
      s.strong_chroma += abs(src[1][y][x + 1] - u) + abs(src[2][y][x + 1] - v) > 24;
      s.strong_chroma += abs(src[1][y + 1][x] - u) + abs(src[2][y + 1][x] - v) > 24;
      s.flat_samples += edge == 0;
      s.small_edges += edge > 3 && edge < 20;
      s.strong_edges += edge >= 28;
#endif
    }
    if (want.endpoints) count_endpoints(s.endpoints, w, h);
#ifndef TINY_THREE_PRICE   // only the ordinary build places its search by these
    if (want.scores) {
      const unsigned score = superblock_score(want.range_cap);
      if (superblock_index() == 0 || score < s.score_low) s.score_low = score;
      if (score > s.score_high) s.score_high = score;
      s.score_sum += score;
    }
    if (want.visibility) s.visibility_mean += superblock_visibility();
#else
    if (want.content) measure_content();
#endif
    each();
  }
  if (want.colours) s.colours = colour_counter.mean();
#ifndef TINY_THREE_PRICE
  s.visibility_mean /= sb_columns() * sb_rows();
#endif
}
