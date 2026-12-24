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
  for (int p = 0; p < 2; ++p) for (int out = 0, moved = 0; out < 2 && !moved; ++out) for (;;) {
    const int own = alpha[p], next = own + ((own > 0) == (out != 0) ? 1 : -1);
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
    g_nowr = 1;
    const float cost = code_plane(p + 1, x, y, n, pred, lev, &eob, &tx, DC_PRED, 0, 7);
    g_nowr = 0;
    const float saved = cfl.cost[p] + signal_cost(p, own) - cost - signal_cost(p, next);
    tp_work += (tp_work - start) * 10 / 16;   // a trial takes 1.6 times the time of its counted work
    slope_trial.learn(gain, units, (saved > 0 ? saved : 0) / (8 * E.lambda), start);
    if (saved <= 0) break;
    moved = 1; alpha[p] = next; won += saved;
    cfl.cost[p] = cost; cfl.eob[p] = eob; cfl.tx[p] = tx; memcpy(cfl.lev[p], lev, n * n * 2);
    memcpy(pixels[p], pred, n * n); cfl.pred[p] = pixels[p];
  }
  return won;
}
