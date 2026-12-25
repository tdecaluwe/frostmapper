// ================================================================ further search inside a block with sides of different length
// What the modes and transform types of the squares leave to gain. Priced trials, one call per block each: the other
// transform types of the best luma mode, luma modes nobody offered, chroma modes nobody offered. Two more price what is not
// ranked: luma cut into square transforms, and searching palettes where no block around has one. Modes are ranked by
// transformed difference and the first few coded.
enum RectFurther { FURTHER_TYPES, FURTHER_MODES, FURTHER_CHROMA, FURTHER_CUT, FURTHER_PALETTE, FURTHER_KINDS };
struct RectLuma { blk_t best; RectResidual residual; uint8_t pred[RECT_AREA]; float cost; uint32_t modes, types; };   // modes, types: tried, a bit each

static constexpr uint8_t rect_tried_types[7] = {TX_DCT, TX_ADST_DCT, TX_DCT_ADST, TX_ADST_ADST, TX_IDTX, TX_V_DCT, TX_H_DCT};
static TINY_WASM_SIZE TINY_WASM_NOINLINE void rect_further_types(const RectBlock &b, RectLuma &l) {
  int types[7], n = 0;
  for (int t : rect_tried_types) if (!(l.types >> t & 1) && !(line_type(t) && b.lw + b.lh == 8)) types[n++] = t;   // of all types, 0 to 15, only these occur
  RectResidual trial;
  const float mode_cost = rect_mode_cost(b, l.best);
  if (!n) return;
  finish_rival = l.cost - mode_cost;
  rect_code(0, b, l.pred, l.best.ymode, types, n, trial);
  if (trial.cost + mode_cost < l.cost) { l.cost = trial.cost + mode_cost; l.residual.keep(trial, b.w * b.h); }
}
// The `count` best of the modes in `todo` by transformed difference and rate over the given planes.
template <class Rate> static TINY_WASM_SIZE int rect_rank(const RectBlock &b, const edges_t *e, int first, int planes, uint32_t todo, int count, uint8_t *ranked, const Rate &rate, int direction = 0) {   // `direction`: its angles, not modes
  int error[8], n = 0;
  uint8_t pred[RECT_AREA];
  for (; todo; todo &= todo - 1) {
    const int m = __builtin_ctz(todo);
    int s = int(rank_rate(rate(m)));
    for (int p = 0; p < planes; ++p) { predict_e(e + p, b.w, direction ? direction : m, direction ? m - 3 : 0, pred); s += transformed_difference(first + p, b.x, b.y, b.w, b.h, pred); }
    int at = n < count ? n++ : count;
    for (; at && error[at - 1] > s; --at) if (at < count) { error[at] = error[at - 1]; ranked[at] = ranked[at - 1]; }
    if (at < count) { error[at] = s; ranked[at] = uint8_t(m); }
  }
  return n;
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE void rect_further_modes(const RectBlock &b, const edges_t &e, RectLuma &l, int count) {
  uint8_t ranked[8], pred[RECT_AREA];
  RectResidual trial;
  for (int direction = 0;;) {   // the modes, then the angles of the best one
    const auto candidate = [&](int m) { blk_t t = {}; t.ymode = uint8_t(direction ? direction : m); t.ad = int8_t(direction ? m - 3 : 0); return t; };
    const uint32_t todo = direction ? 0x7f & ~(1u << (l.best.ad + 3)) : 0x1fff & ~l.modes;
    const int n = rect_rank(b, &e, 0, 1, todo, count, ranked, [&](int m) { return rect_mode_cost(b, candidate(m)); }, direction);
    const int types[2] = {TX_DCT, l.residual.type};
    for (int i = 0; i < n; ++i) {
      const blk_t t = candidate(ranked[i]);
      const float mode_cost = rect_mode_cost(b, t);
      if (mode_cost >= l.cost) continue;
      predict_e(&e, b.w, t.ymode, t.ad, pred);
      finish_rival = l.cost - mode_cost;
      rect_code(0, b, pred, t.ymode, types, types[1] == TX_DCT ? 1 : 2, trial);
      if (trial.cost + mode_cost < l.cost) { l.cost = trial.cost + mode_cost; l.best = t; l.residual.keep(trial, b.w * b.h); memcpy(l.pred, pred, b.w * b.h); }
    }
    if (direction || !b.angles() || !is_directional(l.best.ymode)) return;
    direction = l.best.ymode;
  }
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE float rect_further_chroma(const RectBlock &b, const RectBlock &area, const edges_t *e, int ymode, uint32_t todo, int count, uint8_t &mode, RectResidual (&best)[2], uint8_t (&pred)[2][RECT_AREA], const blk_t &plain) {
  uint8_t ranked[8], pr[2][RECT_AREA];
  RectResidual own[2];
  float least = 1e30f;
  const int n = rect_rank(area, e, 1, 2, todo, count, ranked, [&](int m) { blk_t c = plain; c.uvmode = uint8_t(m); return rect_mode_cost(b, c); });
  for (int i = 0; i < n; ++i) {
    blk_t c = plain; c.uvmode = ranked[i];
    float J = rect_mode_cost(b, c);
    const int type[1] = {uv_txtype(ranked[i], area.longest())};
    for (int p = 0; p < 2; ++p) { predict_e(&e[p], area.w, ranked[i], 0, pr[p]); if (i) finish_rival = least - J; rect_code(p + 1, area, pr[p], ymode, type, 1, own[p]); J += own[p].cost; }
    if (J < least) { least = J; mode = ranked[i]; for (int p = 0; p < 2; ++p) { best[p].keep(own[p], area.w * area.h); memcpy(pred[p], pr[p], area.w * area.h); } }
  }
  return least;
}

// ---- their price. Expected saving in quarter octaves below 1 per byte of the plane's cost so far, by the shape (halves of
// 8x8, 16x16, 32x32, quarters of 16x16, 32x32) and octaves of bits per pixel; work in units per 128 pixels. Fitted on 72
// tiles. One level per kind of trial corrects them by what the tile's trials bring.
static constexpr uint8_t further_yield[FURTHER_KINDS][5][8] = {{{80, 40, 58, 31, 19, 16, 15, 16}, {80, 39, 26, 22, 20, 17, 17, 18}, {80, 39, 28, 23, 20, 17, 16, 17}, {80, 57, 30, 22, 19, 17, 16, 18}, {80, 39, 28, 23, 20, 17, 16, 17}},
  {{20, 20, 23, 16, 16, 16, 18, 18}, {36, 22, 20, 23, 24, 23, 23, 24}, {21, 23, 23, 23, 24, 25, 28, 31}, {20, 37, 22, 18, 19, 20, 21, 21}, {18, 17, 18, 18, 19, 21, 24, 27}},
  {{10, 18, 17, 15, 14, 14, 15, 17}, {22, 20, 18, 18, 21, 22, 22, 24}, {22, 22, 22, 24, 28, 29, 32, 38}, {20, 22, 18, 16, 17, 17, 18, 20}, {21, 19, 19, 19, 21, 23, 26, 31}},
  {{30, 28, 26, 25, 25, 25, 24, 23}, {30, 27, 26, 26, 25, 23, 21, 20}, {29, 27, 23, 20, 18, 16, 11, 6}, {29, 27, 25, 25, 26, 26, 23, 16}, {29, 26, 25, 23, 20, 18, 14, 9}},
  {{44, 56, 56, 54, 51, 49, 49, 49}, {44, 56, 56, 54, 51, 49, 49, 49}, {44, 56, 56, 54, 51, 49, 49, 49}, {44, 56, 56, 54, 51, 49, 49, 49}, {44, 56, 56, 54, 51, 49, 49, 49}}};
static constexpr uint16_t further_units[FURTHER_KINDS][8] = {{20, 286, 347, 627, 1098, 1559, 2145, 2862}, {225, 306, 382, 561, 789, 1000, 1206, 1441}, {587, 864, 1030, 1181, 1326, 1512, 1698, 2043},
  {77, 111, 134, 180, 251, 330, 448, 458}, {257, 257, 270, 330, 350, 350, 350, 350}};
static constexpr float further_keep[FURTHER_KINDS] = {0.13f, 0.28f, 0.5f, 0.12f, 0.5f};   // see rect_keep
static PricedTrial further_trials[FURTHER_KINDS];
static TINY_WASM_SIZE void reset_further_trials(void) { for (auto &trial : further_trials) trial.reset(1, 64); }
struct FurtherOffer {
  RectFurther kind; float gain, units, before; uint64_t start;
  // `cost`: of what the trial would improve; `spent`: of the whole block so far; `limit`: where the block has lost.
  TINY_WASM_SIZE TINY_WASM_NOINLINE bool pays(RectFurther k, const RectBlock &b, float cost, float spent, float limit) {
    if (!(cost > 0)) return false;
    const int shape = b.lvl == 4 ? 2 : b.split > TALL_HALVES ? b.lvl + 1 : b.lvl - 1, area = b.lw + b.lh;
    const float bytes = cost / (8 * E.lambda);
    const int density = trial_class(tuning::three_price::log2_16(uint64_t(bytes * 8) + 1) / 16 + 5 - area);
    kind = k; before = cost;
    gain = bytes * tuning::three_price::scale_exp2(1 << 20, -4 * further_yield[k][shape][density]) * (1.0f / (1 << 20));
    units = float(further_units[k][density]) * float(1 << area) * (1.0f / 128);
    if (k != FURTHER_CUT && spent - gain * 8 * E.lambda >= limit) return false;   // the rectangle has lost even with it
    start = tp_work;
    return further_trials[k].pays(gain * further_keep[k] * 64 / units, b.x, b.y, b.lvl);
  }
  TINY_WASM_SIZE TINY_WASM_NOINLINE void learn(float after) {
    further_trials[kind].learn(gain * rect_lesson, (before - after) / (8 * E.lambda) * rect_lesson, int64_t(float((tp_work - start) >> 12) * 64 / units));
  }
};
