// SPDX-License-Identifier: BSD-2-Clause
// Loop restoration: a Wiener filter per unit of 256x256 pixels and plane. It is fitted to sums over the decided superblocks,
// with CDEF applied (deblocking changes too little to matter), so no second picture is kept.
// A unit's filter stands in the stream before its first superblock and is known after its last. Until then the symbols are only
// noted, with a mark where a unit begins; then the filters are solved and the notes coded. When the notes are full, the open
// units get the filter their superblocks so far ask for. One flag in the headers says whether any unit is filtered.
namespace restoration {
static constexpr int8_t least[3] = {-5, -23, -17}, most[3] = {10, 8, 46}, start[3] = {3, -7, 15};   // taps at distance 3, 2, 1
enum { ERROR_UNITS = 24, GATHER_UNITS = 200, KEEP_UNITS = 40, LUMA_UNITS = 43, CHROMA_UNITS = 21, CELL_UNITS = 3, FILTER_UNITS = 13 };   // work: of a plane, a plane, a plane, a row, a row, a cell, a cell
static TINY_TP_APART void spend(int units) { tp_work += uint64_t(units) << 12; }
struct Taps { int8_t at[2][3]; };   // vertical, horizontal
static cdf_t flag_cdf[3];
static Taps reference[3];
static PricedTrial trial[2];        // luma, chroma; of a superblock's sums
struct Unit {
  int plane, x, y, superblocks;     // superblocks: those in the sums; -1: given up
  float offered, work;              // what the error of these costs in bytes, what summing them took
  float pixels, summed, busy;       // their samples, those in the sums, those of these that are not flat
  float sum[16][16];
  bool used; Taps taps, before;     // before: the plane's last ones
};
enum : uint32_t { NOTES = 1 << 18, MARK = 1u << 31 };
enum { UNITS = 3 * (MAX_FRAME_WIDTH / 256) };
static uint32_t few_notes[NOTES], *note, notes, note_space;
static Unit unit[UNITS];
static int open, waiting, begun;    // units with their mark in the notes; those of them not given up; all so far
static int8_t current[3][MAX_FRAME_WIDTH / 256];   // the unit at each place, -1: written

static TINY_WASM_SIZE void reset(void) {
  flag_cdf[0] = 32768 - 11570; flag_cdf[1] = flag_cdf[2] = 0;
  for (Taps &r : reference) for (auto &pass : r.at) for (int i = 0; i < 3; ++i) pass[i] = start[i];
  // What a unit's filter saves of the price of the error in its sums, by quantizer: brightness gains while little of it is coded,
  // colour at every quality.
  static const uint8_t knot[4] = {200, 152, 100, 52}, share[2][4] = {{28, 28, 11, 4}, {15, 22, 20, 22}};   // thousandths
  int i = 0;
  while (i < 2 && E.qidx < knot[i + 1]) ++i;
  const float at = float(clampi(knot[i] - E.qidx, 0, knot[i] - knot[i + 1])) / float(knot[i] - knot[i + 1]);
  for (int p = 0; p < 2; ++p) trial[p].reset((share[p][i] + (share[p][i + 1] - share[p][i]) * at) * 0.001f, p ? 1100 : 1600);
  open = waiting = begun = 0; notes = 0; memset(current, -1, sizeof current);
}
// The bits of one tap against its reference; written where there is a coder.
static TINY_WASM_SIZE TINY_WASM_NOINLINE int code_tap(rc_t *rc, int i, int value, int ref) {
  const int n = most[i] - least[i] + 1;
  int v = value - least[i], r = ref - least[i], count = 0;
  if (2 * r > n) { v = n - 1 - v; r = n - 1 - r; }
  v = v > 2 * r ? v : v >= r ? 2 * (v - r) : 2 * (r - v) - 1;
  const auto literal = [&](int bits_value, int bits) {
    count += bits;
    if (rc) while (bits--) rc_literal_bit(rc, bits_value >> bits & 1);
  };
  for (int round = 0, base = 0;; ++round) {
    const int width = i + 1 + (round ? round - 1 : 0), size = 1 << width;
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
static TINY_WASM_SIZE int code_taps(rc_t *rc, int p, const Taps &t, const Taps &last) {
  int count = 0;
  for (int pass = 0; pass < 2; ++pass) for (int i = p > 0; i < 3; ++i) count += code_tap(rc, i, t.at[pass][i], last.at[pass][i]);
  return count;
}
static int plane_count(void) { return E.mono ? 1 : 3; }
typedef filter_trial::row lanes;
using filter_trial::wide; using filter_trial::dot; using filter_trial::sum4; using filter_trial::low_pairs; using filter_trial::high_pairs;
static inline lanes load(const int16_t *p) { return filter_trial::load(p); }
static inline void store(int16_t *p, lanes v) { __builtin_memcpy(p, &v, 16); }
// The filter reaches three samples to every side, and what lies right and below is not decided yet: the sums of a superblock
// start three samples up and left of it and end three short of its other sides, unless the frame ends there. For this the
// last KEPT rows of the superblocks above and columns of the one to the left are kept, with CDEF applied. No sample may be left
// out: an edge the fit has not seen can cost more than all the rest gains.
// Every third row is summed, another third in the next superblock: so all places in a block count alike, and a long edge is met.
enum { KEPT = 6, STEP = 3 };
struct Region { int width, height, half, left, top; };   // of the superblock in the plane's samples; what stands to the left and above
static TINY_WASM_SIZE Region region(int p) {
  const int sx = shift_x(p), sy = shift_y(p);
  return {(visible_width() + sx) >> sx, (visible_height() + sy) >> sy, sx, sb_left ? KEPT : 0, sb_top ? KEPT : 0};
}
// Samples less 128, the superblock's first one at [KEPT][KEPT].
typedef int16_t Samples[KEPT + 64 + 3][80];
static Samples raw, decoded, source;
static int16_t inside[72];          // clears columns that are not summed
static int8_t above[2][3][KEPT][MAX_FRAME_WIDTH + 128], beside[2][3][KEPT + 64][KEPT];   // decoded, source
static inline lanes load(const uint8_t *p) { return filter_trial::load(p) - int16_t(128); }
static TINY_WASM_SIZE TINY_WASM_NOINLINE void gather(int which, int p, const Region &r, Samples &to) {
  const uint8_t *const from = &(which ? E.src : E.rec)[p][SBY][SBX];
  const int left = sb_left >> r.half;
  for (int y = 0; y < KEPT + r.height + 3; ++y) {
    int16_t *const row = to[y] + KEPT;
    const int at = y < KEPT && !r.top ? KEPT : y < KEPT + r.height ? y : KEPT + r.height - 1;
    if (at < KEPT) for (int x = 0; x < r.width; ++x) row[x] = above[which][p][at][left + x];
    else for (int x = 0; x < 64 >> r.half; x += 8) store(row + x, load(from + (at - KEPT) * FW + x));
    for (int x = 0; x < KEPT; ++x) row[x - KEPT] = r.left ? int16_t(beside[which][p][at][x]) : row[0];
    for (int x = 0; x < 3; ++x) row[r.width + x] = row[r.width - 1];
  }
}
static TINY_WASM_NOINLINE void keep(int which, int p, const Region &r, const Samples *gathered) {
  const uint8_t *const from = &(which ? E.src : E.rec)[p][SBY][SBX];
  const int left = sb_left >> r.half, w = 64 >> r.half, h = 64 >> shift_y(p);
  const auto sample = [&](int y, int x) { return int8_t(gathered ? (*gathered)[KEPT + y][KEPT + x] : from[y * FW + x] - 128); };
  if (r.width == w) for (int x = 0; x < KEPT; ++x) {
    for (int y = 0; y < KEPT; ++y) beside[which][p][y][x] = above[which][p][y][left + w - KEPT + x];
    for (int y = 0; y < r.height; ++y) beside[which][p][KEPT + y][x] = sample(y, w - KEPT + x);
  }
  if (r.height == h) for (int y = 0; y < KEPT; ++y) for (int x = 0; x < r.width; ++x) above[which][p][y][left + x] = sample(h - KEPT + y, x);
}
// Applies CDEF to the gathered samples, but for the last of a narrow frame's.
static int8_t cell_direction[8][8];   // -1: not filtered
static uint8_t cell_primary[8][8];    // luma's strength there
static TINY_WASM_SIZE TINY_WASM_NOINLINE void find_cells(const fhdr_t &f, bool smooth) {
  int count = 0;
  for (int cy = 0; cy < 8; ++cy) for (int cx = 0; cx < 8; ++cx) {
    const int x = 8 * cx, y = 8 * cy; int lvl;
    cell_direction[cy][cx] = -1;
    if (!smooth || x + 8 > visible_width() || y + 8 > visible_height() || leaf(SBX + x, SBY + y, lvl).skip) continue;
    int strength = f.cdef_y_pri;
    cell_direction[cy][cx] = f.cdef_y_pri | f.cdef_uv_pri ? filter_trial::direction(&E.rec[0][SBY + y][SBX + x], strength) : 0;
    cell_primary[cy][cx] = uint8_t(strength); ++count;
  }
  spend(count * CELL_UNITS);
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void smooth_samples(int p, const fhdr_t &f) {
  int count = 0;
  const int w = 8 >> shift_x(p), h = 8 >> shift_y(p);
  static const int8_t halved[8] = {7, 0, 2, 4, 5, 6, 6, 6};
  memcpy(decoded, raw, sizeof raw);
  for (int cy = 0; cy < 8; ++cy) for (int cx = 0; cx < 8; ++cx) {
    const int dir = cell_direction[cy][cx];
    if (dir < 0) continue;
    ++count;
    filter_trial::filter_cell(raw[KEPT + h * cy] + KEPT + w * cx, decoded[KEPT + h * cy] + KEPT + w * cx, 80, p ? f.cdef_uv_pri : cell_primary[cy][cx],
                              p ? f.cdef_uv_sec : f.cdef_y_sec, f.damping_minus_3 + (p ? 2 : 3), (p ? f.cdef_uv_pri : f.cdef_y_pri) ? w < h ? halved[dir] : dir : 0, w, h);
  }
  spend(count * FILTER_UNITS * h >> 3);
}
// The squared error of the superblock, from every fifth row.
static TINY_WASM_SIZE float error(int p) {
  const int sx = shift_x(p), sy = shift_y(p), width = (visible_width() + sx) >> sx, height = (visible_height() + sy) >> sy;
  int total = 0, rows = 0;
  for (int y = 2; y < height; y += 5, ++rows) {
    const uint8_t *const a = &E.rec[p][SBY + y][SBX], *const b = &E.src[p][SBY + y][SBX];
    wide sum = {};
    for (int x = 0; x + 8 <= width; x += 8) { const lanes d = load(a + x) - load(b + x); sum += dot(d, d); }
    total += sum4(sum);
  }
  spend(ERROR_UNITS >> (sx + sy));
  return float(total) * float(height) / float(rows ? rows : 1);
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
// 4 i + j is i across and j down. Adds to sum[a][b], a <= b; counts the samples that are not flat.
static TINY_WASM_NOINLINE int correlate(int reach, const Region &r, Unit &u) {
  const int first_x = r.left ? 3 : KEPT, first = r.top ? 3 : KEPT;
  const int last = KEPT + r.height - (sb_top + visible_height() < frame_h ? 3 : 0), end = KEPT + r.width - (sb_left + visible_width() < frame_w ? 3 : 0) - first_x;
  const int vectors = (end + 7) >> 3, span = vectors * 8;   // up to nine, five of half a width
  int rows = 0;
  wide busy = {};
  for (int x = 0; x < 72; ++x) inside[x] = x < end ? -1 : 0;
  for (int y = first + (sb_left / 64 + 2 * (sb_top / 64)) % STEP; y < last; y += STEP) {
    lanes slot[16][10] = {}, any = {};
    for (int part = 0; part <= r.half; ++part) {   // two rows of half the width at once
      if (part) y += STEP;
      if (y >= last) break;
      ++rows;
      const int16_t (*const row)[80] = decoded + y;
      int16_t down[4][80];
      for (int d = 1; d <= reach; ++d) for (int x = 0; x < span + 8; x += 8) store(down[d] + x, load(row[-d] + first_x - 3 + x) + load(row[d] + first_x - 3 + x) - load(row[0] + first_x - 3 + x) * 2);
      for (int j = 0; j <= reach; ++j) {
        const int16_t *const from = j ? down[j] + 3 : row[0] + first_x;
        for (int x = 0, at = vectors * part; x < span; x += 8, ++at) {
          const lanes s = load(from + x), in = load(inside + x);
          slot[j][at] = (j ? s : load(source[y] + first_x + x) - s) & in;
          slot[4 + j][at] = (load(from + x - 1) + load(from + x + 1) - s * 2) & in;
          slot[8 + j][at] = (load(from + x - 2) + load(from + x + 2) - s * 2) & in;
          if (reach > 2) slot[12 + j][at] = (load(from + x - 3) + load(from + x + 3) - s * 2) & in;
        }
      }
    }
    for (int x = 0; x < 10; ++x) any -= (slot[1][x] | slot[2][x] | slot[4][x] | slot[8][x]) != 0;
    busy += dot(any, lanes{} + int16_t(1));
    for (const uint8_t *pair = pairs.at, *end = pair + (reach > 2 ? 136 : 45); pair < end; ++pair) {
      const int a = *pair >> 4, b = *pair & 15;
      wide total = {};
#pragma clang loop unroll(full)
      for (int x = 0; x < 8; ++x) total += dot(slot[a][x], slot[b][x]);
      if (vectors << r.half > 8) total += dot(slot[a][8], slot[b][8]) + dot(slot[a][9], slot[b][9]);
      u.sum[a][b] += float(sum4(total));
    }
  }
  u.busy += float(sum4(busy)); u.summed += float(rows * end); u.pixels += float(r.width * r.height);
  return rows;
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
// Decoded samples are whole numbers: rounding costs a twelfth of a squared step where the filter changes them by more, and the
// whole gain where by less. The mean square of the change is the gain.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float solve_unit(int p, float (&sum)[16][16], float busy, float scale, Taps &best) {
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
    const float g = sum[0][0] - error_left(sum, t), s = (g > 0 ? g * g / (busy * (1.0f / 12) + g) : g) * scale - code_taps(nullptr, p, t, reference[p]) * 0.125f;
    if (s > saved) { saved = s; best = t; }
  }
  return saved;
}
// Solves the open units and codes the notes.
static void code_note(rc_t *rc, uint32_t v) {   // as rc_sym; 512 stands for 32768 >> 6
  const uint32_t rng = rc->rng, part = rng >> 8, rest = 4 * (v & 15), from = v >> 13, inner = (part * from >> 1) + rest + 4;
  const uint32_t upper = from < 512 ? inner : rng;
  rc_norm(rc, rc->low + rng - upper, upper - (part * (v >> 4 & 511) >> 1) - rest);
}
// Large pictures have more symbols than the buffer holds: their notes lie at the end of the unused output space. A note has
// four bytes and becomes less than two, so the last two thirds of it never meet the output.
static TINY_WASM_SIZE void make_space(void) {
  const OutputSpace &o = tiny_output;
  const size_t chunks = o.count > o.fresh + 1 ? size_t(o.count - o.fresh - 1) * 2 / 3 : 0, room = chunks * (TINY_CHUNK / sizeof *note);
  note = room > NOTES ? (uint32_t *)(o.base + (o.count - chunks) * TINY_CHUNK) : few_notes;
  note_space = room > NOTES ? uint32_t(room) : uint32_t(NOTES);
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void write_units(rc_t &rc, bool more) {
  const float extra = flog2(float(32768 - flag_cdf[0]) / flag_cdf[0]);   // bits of a flag that is set
  bool any = false;
  for (int i = 0; i < open; ++i) {
    Unit &u = unit[i];
    const int p = u.plane;
    u.before = reference[p]; u.used = false;
    if (u.superblocks <= 0 || !(u.summed > 0)) continue;
    const float saved = solve_unit(p, u.sum, u.busy, u.pixels / (u.summed * 8 * E.lambda), u.taps) - extra * 0.125f;
    u.used = saved > 0;
    PricedTrial &t = trial[p > 0];
    t.offered += u.offered; t.saved += u.used ? saved : 0; t.work += u.work; t.count += float(u.superblocks);
    if (u.used) { reference[p] = u.taps; any = true; }
  }
  if (begun == open) restored = any | more;   // the first ones: with none to come, the flags can stay away
  rc.noted = false;
  for (uint32_t i = 0; i < notes; ++i) {
    if (!(note[i] & MARK)) { code_note(&rc, note[i]); continue; }
    if (!restored) continue;
    const Unit &u = unit[note[i] & 255];
    put(&rc, flag_cdf, u.used, 2);
    if (u.used) code_taps(&rc, u.plane, u.taps, u.before);
  }
  tp_work += uint64_t(notes) << 8;   // a sixteenth of a unit each
  notes = 0; open = waiting = 0; memset(current, -1, sizeof current);
}
// A unit is summed for as long as its superblocks promise to pay for it by their mean so far, and filtered only if all
// of them are in the sums.
static TINY_WASM_SIZE void add_superblock(int p, const fhdr_t &f, bool smooth, bool &cells, Unit *u, bool border) {
  const Region r = region(p);
  bool wanted = false;
  if (u) {
    u->offered += error(p) / (8 * E.lambda);
    wanted = trial[p > 0].pays(u->offered / float(u->superblocks + 1), SBX + u->x - sb_left + p * 4, SBY + u->y - sb_top, 4);   // one draw for the unit
    if (!wanted) { u->superblocks = -1; --waiting; }
  }
  if (wanted) {
    const uint64_t begin = tp_work;
    if (!cells) { find_cells(f, smooth); cells = true; }
    gather(0, p, r, raw); gather(1, p, r, source); smooth_samples(p, f);
    const int rows = correlate(p ? 2 : 3, r, *u);
    spend(((p ? CHROMA_UNITS : LUMA_UNITS) * rows + GATHER_UNITS * r.height / 64) >> r.half);
    ++u->superblocks; u->work += float((tp_work - begin) >> 12);
  }
  if (!wanted && !border) return;
  spend(KEEP_UNITS >> r.half);
  for (int which = 0; which < 2; ++which) keep(which, p, r, !wanted ? nullptr : which ? &source : &decoded);
}
// Called for every superblock, decided but not written; `coded`: not left out as transparent. The frame's headers are written
// again where this leaves `restored` set.
static TINY_WASM_NOINLINE TINY_WASM_SIZE void superblock(rc_t &rc, const fhdr_t &f, bool coded) {
  if (!sb_left && !sb_top) reset();
  const bool smooth = coded && (f.cdef_y_pri | f.cdef_y_sec | f.cdef_uv_pri | f.cdef_uv_sec) && !(f.cdef_choice && cdef_index == 1);
  const int column = sb_left / 64, line = sb_top / 64;
  bool cells = false, last = column + 1 == sb_columns();
  int total = 0;
  for (int p = 0; p < plane_count(); ++p) {
    // Sides of a unit in superblocks: chroma has units of 128x128 samples if both sides are halved, else of 256x256.
    const int sx = shift_x(p), sy = shift_y(p), side = sy ? 128 : 256, across = side >> (6 - sx), down = side >> (6 - sy);
    const auto units = [&](int size) { return size < side ? 1 : (size + side / 2) / side; };
    const int columns = units((frame_w + sx) >> sx), lines = units((frame_h + sy) >> sy);
    total += columns * lines;
    if (column % across == 0 && line % down == 0 && column / across < columns && line / down < lines) {
      if (open == UNITS || (rc.noted && notes == note_space)) write_units(rc, true);
      if (!rc.noted) make_space();
      rc.noted = true;
      note[notes++] = MARK | uint32_t(open);
      current[p][column / across] = int8_t(open);
      Unit &u = unit[open++]; ++waiting; ++begun;
      u = {}; u.plane = p; u.x = sb_left; u.y = sb_top;
    }
    const int place = column / across, at = current[p][place < columns ? place : columns - 1];
    // Of a unit that is given up, others may need the samples at its border.
    const bool alive = at >= 0 && unit[at].superblocks >= 0;
    add_superblock(p, f, smooth, cells, coded && alive ? &unit[at] : nullptr, alive || (column + 1) % across == 0 || (line + 1) % down == 0);
    last &= line + 1 == sb_rows() || ((line + 1) % down == 0 && (line + 1) / down < lines);
  }
  if (rc.noted && (last || !waiting)) write_units(rc, begun < total);   // with all given up there is nothing to wait for
}
} // namespace restoration
static TINY_WASM_NOINLINE void rc_note(rc_t *rc, int s, const cdf_t *icdf, int nsyms) {
  using namespace restoration;
  if (notes == note_space) { write_units(*rc, true); rc_sym(rc, s, icdf, nsyms); return; }
  note[notes++] = (s > 0 ? icdf[s - 1] >> 6 : 512) << 13 | (icdf[s] >> 6) << 4 | (nsyms - 1 - s);
}
