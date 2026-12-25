// SPDX-License-Identifier: BSD-2-Clause
// Loop restoration: per 64x64 unit and plane a Wiener filter or the self-guided one of guided.inc, priced trials like any other. They are fitted to the decided
// superblock, with CDEF applied (deblocking changes too little to matter), on samples whose whole neighbourhood lies
// inside, so no second picture is kept.
// The stream carries a flag per unit only when some unit is filtered. Which it will be is not known while the first ones
// are written, so until the first purchase the symbols are noted as well, with the flags between them: a purchase codes them
// again. Once the notes are full, a second range coder goes on with them.
namespace restoration {
static constexpr int8_t least[3] = {-5, -23, -17}, most[3] = {10, 8, 46}, start[3] = {3, -7, 15};   // taps at distance 3, 2, 1
// Work: of a whole unit, but LUMA and CHROMA of the first fit; the second one takes half as much again. KEEP of a superblock.
enum { KEEP_UNITS = 75, ERROR_UNITS = 24, GATHER_UNITS = 320, MEASURE_UNITS = 210, LUMA_UNITS = 520, CHROMA_UNITS = 255, CELL_UNITS = 3, FILTER_UNITS = 13 };
enum { SMOOTH_UNITS = 1150, SET_UNITS = 1750 };   // of the self-guided filter, for a whole unit: window sums, one set
static constexpr float NOTE_UNITS = 0.15f, NOTING_UNITS = 0.2f;   // of a symbol coded again, and of noting it
static void spend(int units) { tp_work += uint64_t(units) << 12; }
enum { FIT_ROWS = 0x66 };   // of eight, odd and even ones alike: photographs with once subsampled chroma differ between them
struct Taps { int8_t at[2][3]; };   // vertical, horizontal
// What is left of a fitted gain in the decoded picture, by luma and chroma: colours leave the RGB range and are cut off there.
static constexpr float lasting[2] = {1, 0.75f}, guided_halved = 0.35f;   // the self-guided filter's part of it with 4:2:0 chroma, measured
static bool offered;
static float found;                 // bytes filters could have saved so far
static float hoped, upkeep;         // what they were expected to save beyond their trials, and what being ready for them cost, in bytes
static float flag_bits;             // what the flags written so far cost
static cdf_t flag_cdf[4];           // none, Wiener, self-guided
static Taps reference[3];
static int8_t guided_reference[3][2];
static PricedTrial trial[2], guided_trial[2];        // luma, chroma
static ForecastTrial guided_more;   // the self-guided filter's later sets
// What offering `bytes` is expected to leave once the trial's work is paid.
static TINY_WASM_SIZE float worth(const PricedTrial &t, float bytes, float price) {
  const float left = bytes * t.saved / t.offered - price * t.work / t.count;
  return left > 0 ? left : 0;
}
static rc_t flagged;                // the coder with flags, behind the notes
enum : uint32_t { NOTES = 1 << 18 };
static uint32_t note[NOTES], notes, notes_charged;   // NOTES + 1: coded already
static void code_note(uint32_t v) {   // as rc_sym; 512 stands for 32768 >> 6
  const uint32_t rng = flagged.rng, part = rng >> 8, rest = 4 * (v & 15), from = v >> 13, inner = (part * from >> 1) + rest + 4;
  const uint32_t upper = from < 512 ? inner : rng;
  rc_norm(&flagged, flagged.low + rng - upper, upper - (part * (v >> 4 & 511) >> 1) - rest);
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void code_notes(void) {
  if (notes > NOTES) return;
  for (uint32_t i = 0; i < notes; ++i) code_note(note[i]);
  notes = NOTES + 1;
}

static TINY_WASM_SIZE void reset(void) {
  offered = true; flag_bits = 0;
  flag_cdf[0] = 32768 - 9413; flag_cdf[1] = 32768 - 22581; flag_cdf[2] = flag_cdf[3] = 0;
  for (auto &g : guided_reference) { g[0] = -32; g[1] = 31; }
  for (Taps &r : reference) for (auto &pass : r.at) for (int i = 0; i < 3; ++i) pass[i] = start[i];
  // What a unit's filter saves of its error's price, by quality: brightness gains while little of it is coded, colour later.
  static const uint8_t knot[4] = {200, 152, 100, 52}, share[2][4] = {{19, 16, 3, 1}, {11, 29, 33, 36}};   // thousandths
  static const uint8_t guided_share[2][4] = {{1, 7, 9, 19}, {1, 7, 11, 5}};
  int i = 0;
  while (i < 2 && E.qidx < knot[i + 1]) ++i;
  const float at = float(clampi(knot[i] - E.qidx, 0, knot[i] - knot[i + 1])) / float(knot[i] - knot[i + 1]);
  for (int p = 0; p < 2; ++p) guided_trial[p].reset((guided_share[p][i] + (guided_share[p][i + 1] - guided_share[p][i]) * at) * 0.001f, float(SMOOTH_UNITS + SET_UNITS * 2));
  guided_more.reset();
  for (int p = 0; p < 2; ++p) trial[p].reset((share[p][i] + (share[p][i + 1] - share[p][i]) * at) * 0.001f, float((p ? CHROMA_UNITS : LUMA_UNITS) * 2 + ERROR_UNITS + GATHER_UNITS + MEASURE_UNITS + 48 * FILTER_UNITS));
  found = hoped = upkeep = 0;
}
// The bits of one number against its reference; written where there is a coder.
static TINY_WASM_SIZE TINY_WASM_NOINLINE int code_near(rc_t *rc, int k, int low, int n, int value, int ref) {   // one of n values from `low` on
  int v = value - low, r = ref - low, count = 0;
  if (2 * r > n) { v = n - 1 - v; r = n - 1 - r; }
  v = v > 2 * r ? v : v >= r ? 2 * (v - r) : 2 * (r - v) - 1;
  const auto literal = [&](int bits_value, int bits) {
    count += bits;
    if (rc) while (bits--) rc_literal_bit(rc, bits_value >> bits & 1);
  };
  for (int round = 0, base = 0;; ++round) {
    const int width = k + (round ? round - 1 : 0), size = 1 << width;
    if (n <= base + 3 * size) {
      const int left = n - base, w = 32 - __builtin_clz(left), short_codes = (1 << w) - left;
      v -= base;
      if (v < short_codes) literal(v, w - 1); else literal(v + short_codes, w);
      return count;
    }
    const bool more = v >= base + size;
    literal(more, 1);
    if (!more) { literal(v - base, width); return count; }
    base += size;
  }
}
static TINY_WASM_SIZE int code_taps(rc_t *rc, int p, const Taps &t) {
  int count = 0;
  for (int pass = 0; pass < 2; ++pass) for (int i = p > 0; i < 3; ++i) count += code_near(rc, i + 1, least[i], most[i] - least[i] + 1, t.at[pass][i], reference[p].at[pass][i]);
  return count;
}
// 4:2:2 chroma is left out: a unit would span two superblocks, and the second is not decided when the filter is written.
static int plane_count(void) { return E.mono || ss_x > ss_y ? 1 : 3; }
// A unit starts eight rows above its superblock; those rows are kept from the superblocks above. What lies right and below
// is not decided yet: there, as the decoder does at the frame's edges, the last sample is repeated.
enum { ABOVE = 8 };
static uint8_t above[2][3][ABOVE][MAX_FRAME_WIDTH + 128];   // decoded, source
static uint8_t smoothed_above[(MAX_FRAME_WIDTH + 128) / 64];   // which of the last row's cells CDEF filters
struct Region { int top, bottom, width, height, half; };   // in the plane's samples; height: of the superblock; half: 4:2:0 chroma
// Whether CDEF filters the cell at (x, y) of the superblock.
static TINY_WASM_SIZE TINY_WASM_NOINLINE bool smoothed(int x, int y) { int lvl; return !leaf(SBX + x, SBY + y, lvl).skip; }
static TINY_WASM_SIZE void keep_rows(bool smooth) {
  int cells = 0;
  if (smooth) for (int x = 0; x < visible_width(); x += 8) cells |= smoothed(x, 56) << (x >> 3);
  smoothed_above[sb_left >> 6] = uint8_t(cells);
  for (int p = 0; p < plane_count(); ++p) for (int y = 0; y < ABOVE; ++y) {
    const int from = SBY + (64 >> shift_y(p)) - ABOVE + y;
    memcpy(above[0][p][y] + (sb_left >> shift_x(p)), &E.rec[p][from][SBX], 64 >> shift_x(p));
    memcpy(above[1][p][y] + (sb_left >> shift_x(p)), &E.src[p][from][SBX], 64 >> shift_x(p));
  }
}
static TINY_WASM_SIZE Region region(int p) {
  const int s = shift_y(p), w = (visible_width() + s) >> s, h = (visible_height() + s) >> s;
  const Region r = {sb_top ? -ABOVE >> s : 0, sb_top + visible_height() == frame_h ? h : (64 - ABOVE) >> s, w, h, s};
  return w < 8 || r.bottom - r.top < 8 ? Region{} : r;
}
typedef filter_trial::row lanes;
using filter_trial::wide; using filter_trial::dot; using filter_trial::sum4; using filter_trial::low_pairs; using filter_trial::high_pairs;
static inline lanes load(const int16_t *p) { return filter_trial::load(p); }
static inline void store(int16_t *p, lanes v) { __builtin_memcpy(p, &v, 16); }
// The unit's samples less 128, with three more on every side, and its source. Loops run over the full width of a unit; `inside`
// clears what lies past a narrow frame.
static int16_t raw[64 + ABOVE + 6][80], decoded[64 + ABOVE + 6][80], source[64 + ABOVE][64], inside[64];   // decoded: raw, or after CDEF
static inline lanes load(const uint8_t *p) { return filter_trial::load(p) - int16_t(128); }
static TINY_WASM_SIZE TINY_WASM_NOINLINE void gather(int p, const Region &r) {
  const int width = r.width, below = r.height - 1, span = 64 >> r.half, left = sb_left >> r.half;
  for (int x = 0; x < 64; ++x) inside[x] = x < width ? -1 : 0;
  for (int y = r.top - 3; y < r.bottom + 3; ++y) {
    const int at = clampi(y, r.top, below);
    const uint8_t *s = at < 0 ? above[0][p][ABOVE + at] + left : &E.rec[p][SBY + at][SBX];
    int16_t *const to = raw[y - r.top + 3] + 3;
    for (int x = 0; x < span; x += 8) store(to + x, load(s + x));
    // Of the superblock to the left, the window keeps one column.
    for (int k = 0; k < 3; ++k) { to[k - 3] = int16_t(at < 0 || !sb_left ? to[0] : s[-1] - 128); to[width + k] = to[width - 1]; }
    memcpy(decoded[y - r.top + 3], to - 3, sizeof raw[0]);
    if (y < r.top || y >= r.bottom) continue;
    s = y < 0 ? above[1][p][ABOVE + y] + left : &E.src[p][SBY + y][SBX];
    for (int x = 0; x < span; x += 8) store(source[y - r.top] + x, load(s + x));
  }
}
// Applies CDEF to the gathered samples, but for the last of a narrow frame's.
static int8_t cell_direction[9][8];   // -1: not filtered
static uint8_t cell_primary[9][8];    // luma's strength there
static TINY_WASM_SIZE TINY_WASM_NOINLINE void find_cells(const fhdr_t &f, const Region &r, bool smooth) {
  int count = 0;
  for (int cy = 0; cy < 9; ++cy) for (int cx = 0; cx < 8; ++cx) {
    const int x = 8 * cx, y = r.top + 8 * cy;
    cell_direction[cy][cx] = -1;
    if (x + 8 > visible_width() || y + 8 > r.bottom || !(y < 0 ? smoothed_above[sb_left >> 6] >> cx & 1 : smooth && smoothed(x, y))) continue;
    int strength = f.cdef_y_pri;
    cell_direction[cy][cx] = !(f.cdef_y_pri | f.cdef_uv_pri) ? 0 : y < 0 ? filter_trial::direction(&above[0][0][0][sb_left + x], strength, sizeof above[0][0][0]) :
                                                                   filter_trial::direction(&E.rec[0][SBY + y][SBX + x], strength);
    cell_primary[cy][cx] = uint8_t(strength); ++count;
  }
  spend(count * CELL_UNITS);
}
// The rows of cells the filter is fitted to: a third of the unit. The rest follow only for a filter that looks worth it.
static bool fitted(int cy, const Region &r) { return cy % 3 == 1 || r.bottom - r.top < 16 >> r.half; }
static TINY_WASM_SIZE TINY_WASM_NOINLINE void smooth_samples(int p, const fhdr_t &f, const Region &r, bool first) {
  int count = 0;
  for (int cy = 0; cy < 9; ++cy) if (fitted(cy, r) == first) for (int cx = 0; cx < 8; ++cx) {
    const int dir = cell_direction[cy][cx];
    if (dir < 0) continue;
    ++count;
    const int size = 8 >> r.half;
    filter_trial::filter_cell(raw[size * cy + 3] + size * cx + 3, decoded[size * cy + 3] + size * cx + 3, 80, p ? f.cdef_uv_pri : cell_primary[cy][cx],
                              p ? f.cdef_uv_sec : f.cdef_y_sec, f.damping_minus_3 + (p ? 2 : 3), (p ? f.cdef_uv_pri : f.cdef_y_pri) ? dir : 0, size, size);
  }
  spend(count * FILTER_UNITS >> r.half);
}
// The squared error of the superblock's part of the unit, from every fifth row.
static TINY_WASM_SIZE float error(int p) {
  const int s = shift_y(p), width = (visible_width() + s) >> s, height = (visible_height() + s) >> s;
  int total = 0, rows = 0;
  for (int y = 2; y < height; y += 5, ++rows) {
    const uint8_t *const a = &E.rec[p][SBY + y][SBX], *const b = &E.src[p][SBY + y][SBX];
    wide sum = {};
    for (int x = 0; x + 8 <= width; x += 8) { const lanes d = load(a + x) - load(b + x); sum += dot(d, d); }
    total += sum4(sum);
  }
  spend(ERROR_UNITS >> 2 * s);
  return float(total) * float(height) / float(rows ? rows : 1);
}
// By how much the filter lowers the squared error of the whole unit.
static TINY_WASM_NOINLINE float measure(const Region &r, const Taps &t) {
  const int span = 64 >> r.half;
  float total = 0;
  lanes tap[2][4];
  for (int pass = 0; pass < 2; ++pass) {
    int centre = 128;
    for (int d = 1; d < 4; ++d) { tap[pass][d] = lanes{} + int16_t(t.at[pass][3 - d]); centre -= 2 * t.at[pass][3 - d]; }
    tap[pass][0] = lanes{} + int16_t(centre);
  }
  for (int y = 0; y < r.bottom - r.top; ++y) {
    const int16_t (*const row)[80] = decoded + y + 3;
    int16_t down[80];
    for (int x = 0; x < span + 8; x += 8)   // an extreme filter may wrap here, the same in every build
      store(down + x, load(row[0] + x) * tap[0][0] + (load(row[-1] + x) + load(row[1] + x)) * tap[0][1] +
                      (load(row[-2] + x) + load(row[2] + x)) * tap[0][2] + (load(row[-3] + x) + load(row[3] + x)) * tap[0][3]);
    wide old_error = {}, new_error = {};
    for (int x = 0; x < span; x += 8) {
      const int16_t *s = down + x + 3;
      wide sum[2] = {dot(low_pairs(load(s), lanes{}), tap[1][0]) + 8192, dot(high_pairs(load(s), lanes{}), tap[1][0]) + 8192};
#pragma clang loop unroll(full)
      for (int d = 1; d < 4; ++d) {
        sum[0] += dot(low_pairs(load(s - d), load(s + d)), tap[1][d]);
        sum[1] += dot(high_pairs(load(s - d), load(s + d)), tap[1][d]);
      }
      lanes v = __builtin_shufflevector((lanes)(sum[0] >> 14), (lanes)(sum[1] >> 14), 0, 2, 4, 6, 8, 10, 12, 14);
      v = filter_trial::smaller(filter_trial::larger(v, lanes{} - int16_t(128)), lanes{} + int16_t(127));
      const lanes to = load(source[y] + x), in = load(inside + x), was = (load(row[0] + x + 3) - to) & in, is = (v - to) & in;
      old_error += dot(was, was); new_error += dot(is, is);
    }
    total += float(sum4(old_error - new_error));
  }
  spend(MEASURE_UNITS >> 2 * r.half);
  return total;
}
struct Pairs { uint8_t at[136]; };
constexpr Pairs make_pairs() {   // of slots, those within two samples first
  Pairs p{}; int n = 0;
  for (int far = 0; far < 2; ++far) for (int a = 0; a < 16; ++a) for (int b = a; b < 16; ++b)
    if (int((a & 3) == 3 || (b & 3) == 3 || a > 11 || b > 11) == far) p.at[n++] = uint8_t(a << 4 | b);
  return p;
}
static constexpr Pairs pairs = make_pairs();
// Sums of products of the error (slot 0) and of the second differences at up to 3 samples, taken in one direction or both: slot
// 4 i + j is i across and j down.
static TINY_WASM_NOINLINE void correlate(int reach, const Region &r, bool first, float (&sum)[16][16]) {   // adds to sum[a][b], a <= b
  const int span = 64 >> r.half;
  for (int y = 0; y + r.half < r.bottom - r.top; ++y) {
    if (fitted(y >> (3 - r.half), r) != first || !(FIT_ROWS >> (y & 7) & 1)) continue;
    lanes slot[16][8];
    for (int part = 0; part <= r.half; ++part) {   // two rows of half the width at once
      y += part;
      const int16_t (*const row)[80] = decoded + y + 3;
      int16_t down[4][80];
      for (int d = 1; d <= reach; ++d) for (int x = 0; x < span + 8; x += 8) store(down[d] + x, load(row[-d] + x) + load(row[d] + x) - load(row[0] + x) * 2);
      for (int j = 0; j <= reach; ++j) {
        const int16_t *const from = (j ? down[j] : row[0]) + 3;
        for (int x = 0, at = 4 * part; x < span; x += 8, ++at) {
          const lanes s = load(from + x), in = load(inside + x);
          slot[j][at] = (j ? s : load(source[y] + x) - s) & in;
          slot[4 + j][at] = (load(from + x - 1) + load(from + x + 1) - s * 2) & in;
          slot[8 + j][at] = (load(from + x - 2) + load(from + x + 2) - s * 2) & in;
          if (reach > 2) slot[12 + j][at] = (load(from + x - 3) + load(from + x + 3) - s * 2) & in;
        }
      }
    }
    for (const uint8_t *pair = pairs.at, *end = pair + (reach > 2 ? 136 : 45); pair < end; ++pair) {
      const int a = *pair >> 4, b = *pair & 15;
      wide total = {};
#pragma clang loop unroll(full)
      for (int x = 0; x < 8; ++x) total += dot(slot[a][x], slot[b][x]);
      sum[a][b] += float(sum4(total));
    }
  }
}
typedef float four __attribute__((vector_size(16)));
// The squared error left with the taps of both directions, as a quadratic form in those of the pass across. `other`: the taps down.
static TINY_WASM_NOINLINE void reduce(const float (&sum)[16][16], const float *other, float (&m)[4][4]) {
  const four w = {other[0], other[1], other[2], other[3]}, first = {-1, other[1], other[2], other[3]};
  for (int a = 0; a < 4; ++a) {
    const four u = a ? w : first;
#pragma clang loop unroll(full)
    for (int b = 0; b < 4; ++b) {
      four v[4]; memcpy(v, sum[4 * a] + 4 * b, 16); memcpy(v + 1, sum[4 * a + 1] + 4 * b, 16); memcpy(v + 2, sum[4 * a + 2] + 4 * b, 16); memcpy(v + 3, sum[4 * a + 3] + 4 * b, 16);
      const four t = (v[0] * u[0] + v[1] * u[1] + v[2] * u[2] + v[3] * u[3]) * (b ? w : first);
      m[a][b] = t[0] + t[1] + t[2] + t[3];
    }
  }
}
static TINY_WASM_SIZE void solve(float (&m)[4][4], float *out) {   // least error; out[0] stays 1. Absent slots give 0
#pragma clang loop unroll(full)
  for (int i = 1; i < 4; ++i) {
    m[i][i] += 1;
#pragma clang loop unroll(full)
    for (int k = i + 1; k < 4; ++k) {
      const float f = m[k][i] / m[i][i];
#pragma clang loop unroll(full)
      for (int c = 0; c < 4; ++c) m[k][c] -= f * m[i][c];
    }
  }
  out[3] = -m[3][0] / m[3][3];
  out[2] = -(m[2][0] + m[2][3] * out[3]) / m[2][2];
  out[1] = -(m[1][0] + m[1][2] * out[2] + m[1][3] * out[3]) / m[1][1];
}
static TINY_WASM_SIZE float error_left(const float (&sum)[16][16], const Taps &t) {
  float v[4] = {1}, h[4] = {1}, m[4][4], total = 0;
  for (int d = 1; d < 4; ++d) { v[d] = t.at[0][3 - d] / 128.0f; h[d] = t.at[1][3 - d] / 128.0f; }
  reduce(sum, v, m);
  for (int a = 0; a < 4; ++a) total += h[a] * (h[0] * m[a][0] + h[1] * m[a][1] + h[2] * m[a][2] + h[3] * m[a][3]);
  return total;
}
// The best filter for the sums, or the last one used; returns the bytes it saves with its taps paid. scale: of the sums, to bytes.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float solve_unit(int p, float (&sum)[16][16], float scale, Taps &best) {
  float turned[16][16], taps[2][4] = {{1}, {1}}, m[4][4];   // turned: with across and down exchanged
  for (int a = 0; a < 16; ++a) for (int b = 0; b < a; ++b) sum[a][b] = sum[b][a];
  for (int a = 0; a < 16; ++a) for (int b = 0; b < 16; ++b) turned[a][b] = sum[a >> 2 | (a & 3) << 2][b >> 2 | (b & 3) << 2];
  Taps tried[2] = {{}, reference[p]};
  for (int round = 0; round < 3; ++round) for (int pass = 1; pass >= 0; --pass) {
    reduce(pass ? sum : turned, taps[!pass], m);
    solve(m, taps[pass]);
    for (int d = 1; d < 4; ++d) {   // within what can be coded
      const float low = least[3 - d] / 128.0f, high = most[3 - d] / 128.0f, v = taps[pass][d] = taps[pass][d] < low ? low : taps[pass][d] > high ? high : taps[pass][d];
      tried[0].at[pass][3 - d] = int8_t(int(v * 128 + 128.5f) - 128);
    }
  }
  if (p) tried[1].at[0][0] = tried[1].at[1][0] = 0;
  float saved = -1e9f;
  for (const Taps &t : tried) {
    const float s = (sum[0][0] - error_left(sum, t)) * scale - code_taps(nullptr, p, t) * 0.125f;
    if (s > saved) { saved = s; best = t; }
  }
  return saved;
}
// How far decoded[] is: gathered, CDEF on the rows of the first fit, on all.
enum Samples { NOTHING, GATHERED, PART, ALL };
static Samples samples;
static TINY_WASM_SIZE TINY_WASM_NOINLINE void prepare(int p, const fhdr_t &f, const Region &area, Samples until) {
  if (samples < GATHERED) { gather(p, area); spend(GATHER_UNITS >> 2 * area.half); samples = GATHERED; }
  for (; samples < until; samples = Samples(samples + 1)) smooth_samples(p, f, area, samples == GATHERED);
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE float fit(int p, const fhdr_t &f, const Region &area, Taps &best) {
  float sum[16][16] = {};
  const float scale = lasting[p > 0] / (8 * E.lambda);
  const int cells = (area.bottom - area.top) >> (3 - area.half), units = p ? CHROMA_UNITS >> 2 * area.half : LUMA_UNITS;
  for (int first = 1; first >= 0; --first) {
    prepare(p, f, area, first ? PART : ALL);
    correlate(p ? 2 : 3, area, first, sum);
    spend(first ? units : units + units / 2);
    const float saved = solve_unit(p, sum, scale * float(area.bottom - area.top) / float((4 >> area.half) * (first ? cells < 2 ? 1 : (cells + 1) / 3 : cells)), best);
    if (saved <= 0) return saved;
  }
  // A photograph's border or a line of text in the rows not summed can cost more than all the rest gains.
  return measure(area, best) * scale - code_taps(nullptr, p, best) * 0.125f;
}
#include "guided.inc"
struct Unit { int kind; Taps taps; Guided guided; };   // kind: 0 none, 1 Wiener, 2 self-guided
static TINY_WASM_SIZE void give_up(rc_t &rc) { rc.noted = false; tiny_output_drop(flagged); offered = false; }
// Decides the superblock's units and writes them.
static TINY_WASM_SIZE TINY_WASM_NOINLINE void decide_units(rc_t &rc, const fhdr_t &f, bool coded, bool smooth) {
  const auto units = [](int size, int unit) { return size < unit ? 1 : (size + unit / 2) / unit; };
  const auto absent = [&](int half) { return sb_left / 64 >= units((frame_w + half) >> half, 64 >> half) || sb_top / 64 >= units((frame_h + half) >> half, 64 >> half); };
  // Of an odd number of pixels, chroma can have one unit more.
  const int column = sb_left / 64, line = sb_top / 64, columns = units(frame_w, 64), lines = units(frame_h, 64), planes = plane_count(), first = absent(0);
  if (first && (planes < 3 || absent(ss_y))) return;
  if (!sb_left && !sb_top) { rc_init(&flagged); rc.noted = true; notes = notes_charged = 0; }
  if (!restored && tiny_output.count - tiny_output.used < 6) {   // no space for two streams (as thin_lossless_trials)
    give_up(rc); return;
  }
  const float price = float(tp_blocks.trial_price) * (1.0f / 4294967296.0f);
  // A credit: a frame can begin with sky. The larger it is, the longer the wait for units that promise something.
  if (!sb_left && !sb_top) hoped = worth(trial[0], 200, price) * float(columns * lines) * (1.0f / 32);
  if (rc.noted) {
    const float units = float(notes - notes_charged) * NOTING_UNITS;
    notes_charged = notes; tp_work += uint64_t(units * 4096); upkeep += price * (units + 3 * ERROR_UNITS + KEEP_UNITS);
  }
  Unit unit[3] = {};
  const Region luma = region(0), chroma = region(planes - 1);
  const bool whole = coded && luma.width && chroma.width;
  float gain = 0;
  const auto kind_bits = [](int kind) { return flog2(32768.0f / float((kind ? flag_cdf[kind - 1] : 32768) - flag_cdf[kind] + 3)); };   // 3: the coder's least, for a kind long unused
  const float bits_no = kind_bits(0);
  bool cells = false;
  float bytes[3] = {};   // an offer: what the unit's error costs
  if (whole) for (int p = first; p < planes; ++p) { bytes[p] = error(p) / (8 * E.lambda); hoped += worth(trial[p > 0], bytes[p], price) + worth(guided_trial[p > 0], bytes[p], price); }
  // Being ready for a first purchase costs time at every symbol: that ends when it has cost more than the filters promised.
  if (!restored && line * columns + column >= 2 && upkeep > hoped) { give_up(rc); return; }
  if (whole) for (int p = first; p < planes; ++p) {
    float saved = 0;
    samples = NOTHING;
    for (int kind = 1; kind < 3; ++kind) {   // the second for what it saves beyond the first
      PricedTrial &t = (kind == 1 ? trial : guided_trial)[p > 0];
      const uint64_t begin = tp_work;
      const float offer = saved > 0 ? bytes[p] * 0.4f : bytes[p];   // where the first saves, the second adds less
      if (!t.pays(offer, SBX + p * 4, SBY, 4, true)) continue;
      if (!cells) { find_cells(f, luma, smooth); cells = true; }
      const Region &area = p ? chroma : luma;
      if (kind == 2) prepare(p, f, area, ALL);
      const float own = (kind == 1 ? fit(p, f, area, unit[p].taps) : fit_guided(p, area, (chroma.half ? guided_halved : 1) * lasting[p > 0] / (8 * E.lambda), saved, unit[p].guided)) - (kind_bits(kind) - bits_no) * 0.125f;
      const float more = own > saved ? own - saved : 0;
      if (more > 0) { unit[p].kind = kind; saved = own; }
      t.learn(offer, more, begin);
    }
    gain += saved;
  }
  if (!restored) {
    // The first purchase pays for the flags so far and for coding the notes. The units to come share this: they are taken to save
    // what those so far could have.
    found += gain;
    const int done = line * columns + column + 1;
    const float later = done < columns * lines ? found * (columns * lines - done) / done : 0;
    const float again = price * float(notes > NOTES ? 0 : notes) * NOTE_UNITS;
    if (gain > (flag_bits + (planes - first) * bits_no) * 0.125f && gain + later > (flag_bits + (planes - first) * bits_no) * 0.125f + again) restored = true;
    else for (Unit &u : unit) u.kind = 0;
    if (restored) { tp_work += uint64_t(float(notes) * (NOTE_UNITS * 4096)); code_notes(); tiny_output_drop(rc); rc = flagged; }
  }
  for (int p = first; p < planes; ++p) {
    const int kind = unit[p].kind;
    flag_bits += kind_bits(kind);
    if (restored) rc_sym(&rc, kind, flag_cdf, 3); else rc_note(kind, flag_cdf, 3);
    adapt(flag_cdf, kind, 3);
    if (kind == 1) { code_taps(&rc, p, unit[p].taps); reference[p] = unit[p].taps; }
    if (kind == 2) code_guided(&rc, p, unit[p].guided);
  }
}
// Called for every superblock, decided but not written; `coded`: not left out as transparent. The frame's headers are written
// again where this leaves `restored` set.
static TINY_WASM_NOINLINE TINY_WASM_SIZE void superblock(rc_t &rc, const fhdr_t &f, bool coded) {
  if (!sb_left && !sb_top) reset();
  if (!offered) return;
  const bool smooth = coded && (f.cdef_y_pri | f.cdef_y_sec | f.cdef_uv_pri | f.cdef_uv_sec) && !(f.cdef_choice && cdef_index == 1);
  decide_units(rc, f, coded, smooth);
  if (!restored && rc.noted && sb_left + 64 >= frame_w && sb_top + 64 >= frame_h) give_up(rc);
  if (offered) { keep_rows(smooth); spend(KEEP_UNITS); }
}
} // namespace restoration
static TINY_WASM_NOINLINE void rc_note(int s, const cdf_t *icdf, int nsyms) {
  using namespace restoration;
  const uint32_t v = (s > 0 ? icdf[s - 1] >> 6 : 512) << 13 | (icdf[s] >> 6) << 4 | (nsyms - 1 - s);
  if (notes == NOTES) code_notes();
  if (notes < NOTES) note[notes++] = v; else code_note(v);
}
