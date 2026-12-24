// Trials of the slow settings: one call per block each, with their tables and what they learn. Nothing here is needed
// to encode, and nothing outside depends on more than the calls.

// ---- CfL slopes. The fitted slopes have the least squared error, not the least cost: each is moved on while the slope
// next to it is cheaper, first towards none, then away from it.
// Quarter octaves: the gain below 1 per byte of the plane, and the work; by direction, block size and bits per pixel.
static constexpr uint8_t slope_yield[2][4][8] = {
  {{10, 16, 22, 24, 22, 21, 22, 22}, {13, 22, 25, 24, 24, 26, 25, 23}, {21, 28, 29, 25, 25, 27, 29, 29}, {26, 29, 27, 26, 23, 25, 25, 26}},
  {{14, 21, 27, 27, 22, 24, 24, 24}, {25, 29, 29, 25, 24, 22, 27, 25}, {29, 30, 27, 23, 19, 24, 24, 30}, {28, 27, 25, 23, 25, 25, 25, 25}}},
  slope_units[4][8] = {{18, 19, 19, 20, 21, 22, 20, 20}, {23, 24, 25, 26, 27, 28, 29, 25}, {30, 31, 32, 33, 34, 35, 36, 37}, {38, 39, 40, 41, 41, 42, 43, 44}};
static ForecastTrial slope_trial;
static TINY_WASM_NOINLINE TINY_WASM_SIZE float cfl_slopes(int x, int y, int n, const uint8_t (*flat)[32 * 32], int *alpha, chroma_trial_t &cfl, uint8_t (*pixels)[32 * 32]) {
  const int lg = 31 - __builtin_clz(n);
  float won = 0; int mean = 0;
  for (int i = 0; i < n * n; ++i) mean += E.rec[0][y + (i >> lg)][x + (i & (n - 1))];
  mean = (8 * mean + (n * n >> 1)) >> (2 * lg);
  const auto quarters = [](int v) { return tuning::three_price::scale_exp2(1 << 20, 4 * v) * (1.0f / (1 << 20)); };
  const auto signal_cost = [&](int p, int a) {
    const int own = alpha[p]; int js, idx;
    alpha[p] = a; cfl_signal(alpha, js, idx); alpha[p] = own;
    sink_t k = {0, 0}; cfl_alpha_symbols(&k, js, idx);
    return E.lambda * k.cost * (1.0f / 256);
  };
  uint8_t pred[32 * 32]; int16_t lev[32 * 32];
  // One way per walk, also past none: two slopes of the same cost cannot take turns.
  for (int p = 0; p < 2; ++p) for (int out = 0, moved = 0; out < 2 && !moved; ++out) for (const int way = (alpha[p] > 0) == (out != 0) ? 1 : -1;;) {
    const int own = alpha[p], next = own + way;
    if (abs(next) > 16 || (!next && !alpha[!p])) break;
    const float bytes = cfl.cost[p] / (8 * E.lambda);
    if (bytes <= 0) break;
    const int density = trial_class(tuning::three_price::log2_16(uint64_t(bytes * 8) + 1) / 16 - lg + 1);
    const float gain = bytes * quarters(-slope_yield[out][lg - 2][density]), units = quarters(slope_units[lg - 2][density]);
    if (!slope_trial.pays(gain, units, x, y, n)) break;
    const uint64_t start = tp_work;
    WK(cfl_px, n * n);
    for (int i = 0; i < n * n; ++i) pred[i] = uint8_t(clampi(flat[p][i] + round_signed6(next * (8 * E.rec[0][y + (i >> lg)][x + (i & (n - 1))] - mean)), 0, 255));
    int eob, tx;
    g_nowr = 1; finish_rival = cfl.cost[p] + signal_cost(p, own) - signal_cost(p, next);
    const float cost = code_plane(p + 1, x, y, n, pred, lev, &eob, &tx, DC_PRED, 0, 7);
    g_nowr = 0;
    const float saved = (cfl.cost[p] - cost) + (signal_cost(p, own) - signal_cost(p, next));   // 0 for a tie
    tp_work += (tp_work - start) * 10 / 16;   // a trial takes 1.6 times the time of its counted work
    slope_trial.learn(gain, units, (saved > 0 ? saved : 0) / (8 * E.lambda), start);
    if (saved <= 0) break;
    moved = 1; alpha[p] = next; won += saved;
    cfl.cost[p] = cost; cfl.eob[p] = eob; cfl.tx[p] = tx; memcpy(cfl.lev[p], lev, n * n * 2);
    memcpy(pixels[p], pred, n * n); cfl.pred[p] = pixels[p];
  }
  return won;
}

// ---- Chroma modes. The usual search knows vertical, horizontal and the luma mode, all by a threshold. This ranks every
// mode, and the angles of the best direction, by prediction error and signal, and codes the first ones that promise a gain.
// Quarter octaves, by size (4 to 32): the screen by how far another chroma mode beat DC; coding by the promise, the last two for a second mode
// (close to the first, or not); its work by bits per pixel. From all offers taken on 91 tiles at the price of setting .3.
static constexpr uint8_t uv_screen_yield[4][4] = {{10, 12, 16, 17}, {16, 17, 21, 25}, {19, 22, 28, 33}, {23, 27, 35, 35}},
  uv_screen_units[4] = {31, 37, 43, 51},
  uv_code_yield[4][8] = {{10, 9, 11, 16, 20, 33, 26, 28}, {16, 14, 15, 20, 24, 35, 32, 33}, {19, 18, 19, 22, 27, 40, 38, 38}, {24, 19, 21, 26, 38, 54, 41, 45}},
  uv_code_units[4][8] = {{20, 21, 22, 23, 24, 25, 26, 23}, {22, 25, 26, 28, 29, 30, 31, 32}, {27, 32, 33, 34, 36, 37, 38, 39}, {29, 40, 42, 43, 44, 44, 45, 46}};
// Later blocks lose more of these gains than of others. Without this, settings 1 to .8 lose; from .6 on it matters little.
static constexpr float uv_lasting = .25f;
static ForecastTrial uv_screen, uv_code;
struct ChromaChoice { float cost; int mode, angle; };   // cost: without the rest of the block's mode bits
// `angles`: of luma blocks from 8x8 on. `t`: the block as DC would code it. `best`: the cheapest chroma so far, `from` its trial, `over` DC's cost above it.
static TINY_WASM_NOINLINE TINY_WASM_SIZE ChromaChoice chroma_modes(int x, int y, int n, const RectBlock *tall, bool angles, blk_t t, float best, const chroma_trial_t &from, float over, chroma_trial_t &won, uint8_t (*pixels)[32 * 32]) {
  ChromaChoice choice = {best, -1, 0};
  const int lg = 31 - __builtin_clz(n), s = lg - 2, h = tall ? tall->h : n;
  const auto quarters = [](int v) { return tuning::three_price::scale_exp2(1 << 20, 4 * v) * (1.0f / (1 << 20)); };
  if (best <= 0) return choice;
  float bytes = best / (8 * E.lambda);
  // The class: how clearly chroma from luma or a direction beat DC already.
  const int ahead = over <= 0 ? 0 : over < best * .1f ? 1 : over < best * .3f ? 2 : 3;
  const float gain = bytes * quarters(-uv_screen_yield[s][ahead]), units = quarters(uv_screen_units[s]);
  if (!uv_screen.pays(gain * uv_lasting, units, x, y, n)) return choice;
  const uint64_t start = tp_work;
  edges_t edges[2];
  float known = 0;   // the squared error of the best prediction
  for (int p = 0; p < 2; ++p) {
    if (tall) rect_edges(*tall, p + 1, x, y, n, h, 0, edges[p]); else get_edges(p + 1, x, y, n, &edges[p]);
    known += float(prediction_sse(p + 1, x, y, n, from.pred[p], h));
  }
  static uint8_t shown[2][32 * 32];
  struct { float score; int8_t mode, angle; } list[18]; int count = 0;
  const cdf_t *modes = E.mc.uv[1][t.ymode];
  const auto add = [&](int m, int a) {
    int error = 0, bits = sym_cost(modes, m) - sym_cost(modes, DC_PRED);
    if (angles && is_directional(m)) bits += sym_cost(E.mc.angle_delta[m - 1], a + 3);
    if (angles) bits -= sym_cost(E.mc.pal_uv_mode[t.pn[0] != 0], 0);
    for (int p = 0; p < 2; ++p) { predict_e(&edges[p], n, m, a, shown[p]); error += prediction_sse(p + 1, x, y, n, shown[p], h); }
    list[count++] = {error + E.lambda * bits / 256.0f, int8_t(m), int8_t(a)};
  };
  for (int m = 1; m < 13; ++m) add(m, 0);
  if (angles) {
    int direction = 0;
    for (int i = 1; i < 8; ++i) if (list[i].score < list[direction].score) direction = i;
    for (int a = -3; a <= 3; ++a) if (a) add(direction + 1, a);
  }
  for (int k = 0; k < 2; ++k) {
    int next = k;
    for (int i = k + 1; i < count; ++i) if (list[i].score < list[next].score) next = i;
    const auto c = list[next]; list[next] = list[k];
    // The class: the gain in prediction error, against the cost to beat; the second is held against the first.
    const float hope = (c.score - known) / choice.cost;
    const int promise = k ? 6 + (c.score - known > choice.cost * .02f) : hope < -1 ? 0 : hope < -.5f ? 1 : hope < -.1f ? 2 : hope < 0 ? 3 : hope < .3f ? 4 : 5;
    bytes = choice.cost / (8 * E.lambda);
    const int density = trial_class(tuning::three_price::log2_16(uint64_t(bytes > 0 ? bytes * 8 : 0) + 1) / 16 - lg + 1 - (tall != nullptr));
    const float code_gain = bytes * quarters(-uv_code_yield[s][promise]), code_units = quarters(uv_code_units[s][density]);
    if (!uv_code.pays(code_gain * uv_lasting, code_units, x, y, n)) break;
    const uint64_t code_start = tp_work;
    static uint8_t tried[2][32 * 32]; static chroma_trial_t one;
    for (int p = 0; p < 2; ++p) { predict_e(&edges[p], n, c.mode, c.angle, tried[p]); one.pred[p] = tried[p]; }
    int bits = sym_cost(modes, c.mode) - sym_cost(modes, DC_PRED);
    if (angles && is_directional(c.mode)) bits += sym_cost(E.mc.angle_delta[c.mode - 1], c.angle + 3);
    if (angles) bits -= sym_cost(E.mc.pal_uv_mode[t.pn[0] != 0], 0);
    g_ftx = uv_txtype(c.mode, tall ? lg + 1 : lg);
    const float cost = one.code(x, y, n, nullptr, tall, choice.cost - E.lambda * bits / 256.0f) + E.lambda * bits / 256.0f, saved = choice.cost - cost;
    g_ftx = -1;
    uv_code.learn(code_gain, code_units, (saved > 0 ? saved : 0) / (8 * E.lambda), code_start);
    known = c.score;
    if (saved <= 0) continue;
    choice = {cost, c.mode, c.angle};
    won = one; memcpy(pixels, tried, sizeof tried);
    for (int p = 0; p < 2; ++p) won.pred[p] = pixels[p];
  }
  uv_screen.learn(gain, units, (best - choice.cost) / (8 * E.lambda), start);
  return choice;
}

// ---- The four transforms of a split 8x8 block with every type (code_plane's allow_idtx 3): the split loop's last round. On split
// 16x16 blocks this gains nothing at equal work.
// Quarter octaves: gain below 1 per byte of the block, by distance of the split; work by bits per pixel.
static constexpr uint8_t child_yield[8] = {25, 25, 27, 32, 38, 45, 43, 53}, child_units[8] = {23, 26, 30, 33, 36, 39, 40, 36};
static constexpr float child_lasting = .4f;   // as uv_lasting
static ForecastTrial child_trial;
struct ChildOffer {
  float gain, units; uint64_t start;
  TINY_WASM_NOINLINE TINY_WASM_SIZE void set(float split, float best) {   // split: the split block's cost, estimated where its coding was stopped
    const auto quarters = [](int v) { return tuning::three_price::scale_exp2(1 << 20, 4 * v) * (1.0f / (1 << 20)); };
    const float bytes = best / (8 * E.lambda);
    const float over = (split - best) / best * 128;
    const int behind = trial_class(tuning::three_price::log2_16(uint64_t(over < 1e6f ? over : 1e6f) + 1) / 16 + (split > best)),
      density = trial_class(tuning::three_price::log2_16(uint64_t(bytes * 8) + 1) / 16 - 2);
    gain = bytes * quarters(-child_yield[behind]); units = quarters(child_units[density]); start = tp_work;
  }
  bool pays(int x, int y) const { return child_trial.pays(gain * child_lasting, units, x, y, 8); }
  void learn(float saved) const { child_trial.learn(gain, units, saved / (8 * E.lambda), start); }
};
