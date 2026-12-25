// The self-guided filter, the other kind of loop restoration: the sample plus shares of its difference from two smoothed pictures, of
// windows of 5x5 and 3x3 samples, which leave edges alone. Offered after the Wiener filter, for what it saves beyond that.
// One entry, fit_guided(); the stream's side is code_guided().
struct Guided { uint8_t set; int8_t share[2]; };   // of the 5x5 picture, of the sample itself; 128 in all
// Strengths of both windows for the sets of the format; 0: without that window.
static constexpr uint16_t guided_strength[16][2] = {{140, 3236}, {112, 2158}, {93, 1618}, {80, 1438}, {70, 1295}, {58, 1177}, {47, 1079}, {37, 996},
                                                    {30, 925}, {25, 863}, {0, 2589}, {0, 1618}, {0, 1177}, {0, 925}, {56, 0}, {22, 0}};
static constexpr int8_t guided_least[2] = {-96, -32};
static TINY_WASM_SIZE int code_guided(rc_t *rc, int p, const Guided &g) {   // written, and then the next one's reference, where there is a coder
  if (rc) for (int i = 3; i >= 0; --i) rc_literal_bit(rc, g.set >> i & 1);
  int count = 4;
  for (int i = 0; i < 2; ++i) {
    if (guided_strength[g.set][i]) count += code_near(rc, 4, guided_least[i], 128, g.share[i], guided_reference[p][i]);
    if (rc) guided_reference[p][i] = g.share[i];
  }
  return count;
}
// Of the windows around each sample, one more on every side: samples x sum of squares - square of the sum, and the sum.
enum { GUIDED_ROWS = 64 + ABOVE + 2, GUIDED_WIDTH = 72 };
static int32_t spread[2][GUIDED_ROWS][GUIDED_WIDTH], scratch[2][GUIDED_ROWS + 4][GUIDED_WIDTH];
static int16_t sums[2][GUIDED_ROWS][GUIDED_WIDTH];
static int16_t part[2][64 + ABOVE][64];   // 16 x (smoothed picture - sample)
static inline wide load(const int32_t *p) { wide v; __builtin_memcpy(&v, p, 16); return v; }
static inline void store(int32_t *p, wide v) { __builtin_memcpy(p, &v, 16); }
typedef int16_t quarter __attribute__((vector_size(8)));
static inline wide widened(const int16_t *p) { quarter q; __builtin_memcpy(&q, p, 8); return __builtin_convertvector(q, wide); }
static inline void narrowed(int16_t *p, wide v) { const quarter q = __builtin_convertvector(v, quarter); __builtin_memcpy(p, &q, 8); }
template <int reach> static TINY_WASM_NOINLINE void window_sums(int rows, int columns) {
  int32_t (*const squares)[GUIDED_WIDTH] = scratch[0], (*const line)[GUIDED_WIDTH] = scratch[1];   // of one row of the window
  constexpr int size = (2 * reach + 1) * (2 * reach + 1);
  for (int y = 2 - reach; y < rows + 4 + reach; ++y) for (int x = 0; x < columns; x += 4) {
    wide a = {}, b = {};
#pragma clang loop unroll(full)
    for (int d = 2 - reach; d <= 2 + reach; ++d) {
      const wide v = widened(decoded[y] + x + d);
      a += v * v; b += v;
    }
    store(squares[y] + x, a); store(line[y] + x, b);
  }
  for (int y = 0; y < rows + 2; y += reach) for (int x = 0; x < columns; x += 4) {   // of the 5x5 windows, every other row is used
    wide a = {}, b = {};
#pragma clang loop unroll(full)
    for (int d = 2 - reach; d <= 2 + reach; ++d) { a += load(squares[y + d] + x); b += load(line[y + d] + x); }
    store(spread[reach - 1][y] + x, a * size - b * b); narrowed(sums[reach - 1][y] + x, b + 128 * size);
  }
}
template <int reach> static TINY_WASM_NOINLINE void smooth_picture(int strength, int rows, int span, int16_t (*out)[64]) {
  int32_t (*const weight)[GUIDED_WIDTH] = scratch[0], (*const mean)[GUIDED_WIDTH] = scratch[1];   // of the sample, of 256; of the rest x 256
  constexpr int size = (2 * reach + 1) * (2 * reach + 1), one = (4096 + size / 2) / size;
  typedef uint32_t bits __attribute__((vector_size(16)));
  for (int y = 0; y < rows + 2; y += reach) for (int x = 0; x < span + 2; x += 4) {
    const wide z = (wide)(((bits)load(spread[reach - 1][y] + x) * uint32_t(strength) + (1u << 19)) >> 20);
    wide a = __builtin_convertvector(__builtin_convertvector((z << 8) + (z >> 1), four) / __builtin_convertvector(z + 1, four), wide);
    a = z > 254 ? wide{} + 256 : z < 1 ? wide{} + 1 : a;
    store(weight[y] + x, a); store(mean[y] + x, (wide)(((bits)((256 - a) * widened(sums[reach - 1][y] + x)) * uint32_t(one) + 2048) >> 12));
  }
  for (int y = 0; y < rows; ++y) for (int x = 0; x < span; x += 4) {
    const auto around = [&](const int32_t (*m)[GUIDED_WIDTH]) {   // row y + 1, column x + 1 is the sample's own
      const auto across = [&](int row, int side, int middle) { const int32_t *const s = m[row] + x; return (load(s) + load(s + 2)) * side + load(s + 1) * middle; };
      if (reach == 1) return across(y, 3, 4) + across(y + 1, 4, 4) + across(y + 2, 3, 4);
      return y & 1 ? across(y + 1, 5, 6) * 2 : across(y, 5, 6) + across(y + 2, 5, 6);
    };
    const wide v = widened(decoded[y + 3] + x + 3) + 128;
    narrowed(out[y] + x, ((around(weight) * v + around(mean) + 256) >> 9) - (v << 4));
  }
}
// The best filter for the samples gathered in `decoded`: returns the bytes it saves with its bits paid. `rival`: what the Wiener filter saves.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float fit_guided(int p, const Region &r, float scale, float rival, Guided &best) {
  static constexpr uint8_t order[5] = {0, 4, 9, 13, 15};   // of the gain of all sixteen these keep 89 %, the first alone 54 %
  const int rows = r.bottom - r.top, span = 64 >> r.half;
  float saved = -1e9f, first_saved = 0, hope = 0;
  const float later = float((SET_UNITS * 3) >> 2 * r.half);
  uint64_t start = 0;
  spend(SMOOTH_UNITS >> 2 * r.half);
  window_sums<2>(rows, span + 4); window_sums<1>(rows, span + 4);
  for (int i = 0; i < 5; ++i) {
    if (i == 1) {   // what the others add, from how the first compares (182 tiles); all of it lasts, not half as pays() takes it
      const float ahead = saved - rival, near = 1 + ahead * (1.0f / 3);
      hope = ahead > 0 ? 1.4f : near > 0 ? 1.2f * near * near : 0; first_saved = saved > rival ? saved : rival; start = tp_work;
      if (!guided_more.pays(hope * 2, later, SBX + p * 4, SBY, 64)) return saved;
    }
    const int set = order[i];
    const uint16_t *const strength = guided_strength[set];
    spend(SET_UNITS >> (2 * r.half + (!strength[0] || !strength[1])));
    if (strength[0]) smooth_picture<2>(strength[0], rows, span, part[0]); else memset(part[0], 0, sizeof part[0]);
    if (strength[1]) smooth_picture<1>(strength[1], rows, span, part[1]); else memset(part[1], 0, sizeof part[1]);
    float sum[5] = {};   // products of the two differences and the error
    for (int y = 0; y < rows; ++y) {
      wide s[5] = {};
      for (int x = 0; x < span; x += 8) {
        const lanes in = load(inside + x), a = load(part[0][y] + x) & in, b = load(part[1][y] + x) & in, e = ((load(source[y] + x) - load(decoded[y + 3] + x + 3)) << 4) & in;
        s[0] += dot(a, a); s[1] += dot(a, b); s[2] += dot(b, b); s[3] += dot(a, e); s[4] += dot(b, e);
      }
#pragma clang loop unroll(full)
      for (int k = 0; k < 5; ++k) sum[k] += float(sum4(s[k]));
    }
    const float whole = sum[0] * sum[2] - sum[1] * sum[1];
    const auto nearest = [](float v, int low, int high) { return v > float(low) ? v < float(high) ? int(v + 256.5f) - 256 : high : low; };
    Guided g = {uint8_t(set), {0, 0}};
    int other = 0;   // the share of the 3x3 picture
    if (strength[0]) g.share[0] = int8_t(nearest(strength[1] ? whole > 0 ? 128 * (sum[3] * sum[2] - sum[4] * sum[1]) / whole : 0 : 128 * sum[3] / (sum[0] + 1), -96, 31));
    if (strength[1]) {
      other = nearest((128 * sum[4] - sum[1] * float(g.share[0])) / (sum[2] + 1), 33 - g.share[0], 160 - g.share[0]);
      g.share[1] = int8_t(128 - g.share[0] - other);
    } else g.share[1] = int8_t(clampi(128 - g.share[0], -32, 95));
    // Rounded and cut off as the decoder does: on maps that decides between sets.
    const int16_t first = g.share[0], third = int16_t(other);
    const lanes shares = {first, third, first, third, first, third, first, third};
    float total = 0;
    for (int y = 0; y < rows; ++y) {
      wide old_error = {}, new_error = {};
      for (int x = 0; x < span; x += 8) {
        const lanes a = load(part[0][y] + x), b = load(part[1][y] + x), was = load(decoded[y + 3] + x + 3), to = load(source[y] + x), in = load(inside + x);
        const wide low = (dot(low_pairs(a, b), shares) + 1024) >> 11, high = (dot(high_pairs(a, b), shares) + 1024) >> 11;
        const lanes v = was + __builtin_shufflevector((lanes)low, (lanes)high, 0, 2, 4, 6, 8, 10, 12, 14);
        const lanes d = (was - to) & in, e = (filter_trial::smaller(filter_trial::larger(v, lanes{} - int16_t(128)), lanes{} + int16_t(127)) - to) & in;
        old_error += dot(d, d); new_error += dot(e, e);
      }
      total += float(sum4(old_error - new_error));
    }
    const float s = total * scale - float(code_guided(nullptr, p, g)) * 0.125f;
    if (s > saved) { saved = s; best = g; }
  }
  guided_more.learn(hope, later, saved > first_saved ? saved - first_saved : 0, start);
  return saved;
}
