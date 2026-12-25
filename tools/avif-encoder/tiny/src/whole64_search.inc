// ================================================================ the search of a 64x64 block with one transform per plane
// The luma modes are ranked by transformed difference and rate, and the first is coded, and predicted only; chroma is DC. Where
// the bytes at stake pay for it at the price of work: the six oblique directions, the angles of the best direction, the second
// mode, the same for chroma.
// A colour frame's block is searched before its quarters where whole64_first() expects few bytes of it, elsewhere after them as
// a priced trial, offer_whole64().
struct Ranked { int score; uint8_t mode; int8_t angle; };
struct RankedModes {
  Ranked list[13 + 6];
  int count = 0;
  template <class Score> TINY_WASM_SIZE void fill(const Score &score, int modes, bool oblique, bool angles) {
    for (int m = 0; m < modes; ++m) if (oblique || m <= H_PRED || m >= SMOOTH_PRED) list[count++] = {score(m, 0), uint8_t(m), 0};
    if (!angles || !oblique) return;
    int best = 1;
    for (int m = 2; m < 9; ++m) if (list[m].score < list[best].score) best = m;
    for (int a = -3; a <= 3; ++a) if (a) list[count++] = {score(best, a), uint8_t(best), int8_t(a)};
  }
  TINY_TP_SIZE TINY_TP_APART Ranked next() {   // each once, the best first
    int best = 0;
    for (int i = 1; i < count; ++i) if (list[i].score < list[best].score) best = i;
    const Ranked r = list[best];
    list[best] = list[--count];
    return r;
  }
};
static NodeState node_kept;   // of the node at hand, while a trial overwrites it

static int16_t levels64[3][4][32 * 32];   // of what the search holds best
// Each extension saves nearly a hundredth of the bytes (film, setting .5), the two of chroma together twice that, the oblique
// directions half: with them setting 1 took 11 % more time on film at the lowest rates and saved nothing.
static TINY_TP_SIZE TINY_TP_APART bool worth64(float bytes, float share, float units) { return bytes * share * 4294967296.0f > float(tp_blocks.trial_price) * units; }
static TINY_TP_SIZE TINY_TP_APART float chroma_empty64() {
  const int parts = large_chroma();
  return E.mono ? 0 : 2 * parts * E.lambda * (1.0f / 256) * sym_cost(E.cc.txb_skip[3][parts > 1 ? 10 : 7], 1);
}
// A block with any residual says so, and then for every transform whether it has one: the cost of both if none has.
static TINY_TP_SIZE TINY_TP_APART float flags64(int x, int y) {
  const cdf_t *skip = E.mc.skip[(has_above(y) ? E.mi_skip[(y >> 2) - 1][x >> 2] : 0) + (has_left(x) ? E.mi_skip[y >> 2][(x >> 2) - 1] : 0)];
  return E.lambda * (1.0f / 256) * (sym_cost(skip, 0) - sym_cost(skip, 1) + sym_cost(E.cc.txb_skip[4][0], 1)) + chroma_empty64();
}
// Chroma's mode, its levels in levels64 and its reconstruction in place. `flags`: flags64(), 0 if luma has a residual. Returns
// what it costs beyond the block's modes with DC chroma.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float chroma64(int x, int y, blk_t &best, float flags, float bytes) {
  static uint8_t pred[32 * 32], chroma[2][64 * 64];
  static int16_t trial[2][4][32 * 32];
  const int parts = large_chroma(), context = parts > 1 ? 10 : 7, w = 64 >> ss_x, h = 64 >> ss_y;
  const float scale = E.lambda * (1.0f / 256), chroma_empty = chroma_empty64();
  const auto part = [&](int i, int &bx, int &by) TINY_TP_SIZE { bx = plane_x(1, x) + (ss_x ? 0 : (i & 1) * 32); by = plane_y(1, y) + (ss_x ? i : i >> 1) * 32; };
  const float known = scale * mode_bits(x, y, 64, &best);
  const auto chroma_rate = [&](int m, int a) TINY_TP_SIZE { blk_t c = best; c.uvmode = uint8_t(m); c.uad = int8_t(a); return scale * mode_bits(x, y, 64, &c) - known; };
  const bool more = !E.grey && worth64(bytes, 0.016f, 4000);
  RankedModes modes;
  modes.fill([&](int m, int a) TINY_TP_SIZE {
    int s = int(rank_rate(chroma_rate(m, a)));
    for (int p = 1; p < 3; ++p) for (int i = 0; i < parts; ++i) { int bx, by; part(i, bx, by); predict(p, bx, by, 32, m, a, pred); s += transformed_difference(p, bx, by, 32, 32, pred); }
    return s;
  }, more ? 13 : 1, true, more);
  float least = 1e30f;
  for (int k = 0; k < 2 && modes.count; ++k) {
    const Ranked r = modes.next();
    const float rate = chroma_rate(r.mode, r.angle);
    for (int coded = 0; coded < (E.grey ? 1 : 2); ++coded) {
      float J = rate + (coded ? flags - (flags ? chroma_empty : 0) : flags ? 0 : chroma_empty);
      int eobs[2] = {0, 0};
      for (int p = 0; p < 2; ++p) for (int i = 0; i < parts && J < least; ++i) {   // each predicted from what the ones before it left
        int bx, by, eob, type;
        part(i, bx, by);
        predict(p + 1, bx, by, 32, r.mode, r.angle, pred);
        if (!coded) { put_pred(p + 1, bx, by, 32, pred); J += float(prediction_sse(p + 1, bx, by, 32, pred)); continue; }
        const uint64_t start = tp_work;
        J += code_plane(p + 1, bx, by, 32, pred, trial[p][i], &eob, &type, DC_PRED, 0, context);
        recount(start, 25, 40);
        eobs[p] |= eob;
      }
      if (J >= least || (coded && !(eobs[0] | eobs[1]))) continue;
      least = J;
      best.uvmode = r.mode; best.uad = r.angle;
      for (int p = 0; p < 2; ++p) {
        best.eob[p + 1] = int16_t(eobs[p]);
        if (eobs[p]) memcpy(levels64[p + 1], trial[p], parts * sizeof trial[p][0]);
        for (int i = 0; i < h; ++i) memcpy(chroma[p] + i * w, &E.rec[p + 1][plane_y(1, y) + i][plane_x(1, x)], w);
      }
    }
  }
  for (int p = 0; p < 2; ++p) for (int i = 0; i < h; ++i) memcpy(&E.rec[p + 1][plane_y(1, y) + i][plane_x(1, x)], chroma[p] + i * w, w);
  return least;
}
// As eval_leaf() leaves it for the stop that takes a block without residual if no sample is far off.
static TINY_TP_SIZE TINY_TP_APART void note_largest_error64(int x, int y) {
  int largest = 0;
  for (int p = 0; p < 3; ++p) for (int r = 0; r < 64 >> shift_y(p); ++r) for (int c = 0; c < 64 >> shift_x(p); ++c) {
    const int error = abs(E.src[p][plane_y(p, y) + r][plane_x(p, x) + c] - E.rec[p][plane_y(p, y) + r][plane_x(p, x) + c]);
    if (error > largest) largest = error;
  }
  E.last_sse = float(largest);
}
// Leaves everything as it was unless the block costs less than `limit`, what the search of its parts found, 1e30 if there was
// none. `bytes`: what it is expected to cost.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float search_whole64(int x, int y, float limit, float bytes) {
  static uint8_t pred[64 * 64], rec[64 * 64], luma[64 * 64];
  static int16_t trial[32 * 32];
  const float scale = E.lambda * (1.0f / 256);
  const int parts = large_chroma();
  const float luma_empty = scale * sym_cost(E.cc.txb_skip[4][0], 1);
  float flags = flags64(x, y);
  const bool over = limit < 1e29f;
  large_contexts();
  blk_t t = {}, best = {};
  t.skip = 1;
  edges_t e;
  get_edges(0, x, y, 64, &e);
  const auto luma_rate = [&](int m, int a) TINY_TP_SIZE { t.ymode = uint8_t(m); t.ad = int8_t(a); return scale * mode_bits(x, y, 64, &t); };
  RankedModes ranked;
  ranked.fill([&](int m, int a) TINY_TP_SIZE { predict_e(&e, 64, m, a, pred); return transformed_difference(0, x, y, 64, 64, pred) + int(rank_rate(luma_rate(m, a))); }, 13, worth64(bytes, 0.004f, 1000), worth64(bytes, 0.008f, 1100));
  float cost = 1e30f;
  for (int k = 0, coded = worth64(bytes, 0.008f, 3000) ? 2 : 1; k < coded; ++k) {
    const Ranked r = ranked.next();
    const float rate = luma_rate(r.mode, r.angle);
    if (rate >= cost) continue;
    predict_e(&e, 64, r.mode, r.angle, pred);
    const float error = float(prediction_sse(0, x, y, 64, pred)), smallest = float(E.dcq < E.acq ? E.dcq : E.acq) * (1 - E.settings->qr);
    int eob = 0;
    float J = error + rate;
    const float with = error * 64 < smallest * smallest ? 1e30f   // less energy than the smallest coefficient
                                                       : code_plane64(x, y, pred, trial, eob, rec) + rate + flags - luma_empty;
    if (with < J) J = with; else eob = 0;
    if (J >= cost) continue;
    cost = J; best = t; best.eob[0] = int16_t(eob);
    memcpy(luma, eob ? rec : pred, sizeof luma);
    if (eob) memcpy(levels64[0][0], trial, sizeof trial);
  }
  if (cost >= limit) return limit;
  best.txtype = TX_DCT;
  if (best.eob[0]) flags = 0;
  if (over) { rect_work(1650); node_kept.copy(x, y, 4, false); }
  put_pred(0, x, y, 64, luma);
  if (!E.mono) cost += chroma64(x, y, best, flags, bytes);
  if (cost >= limit) { rect_work(1650); node_kept.copy(x, y, 4, true); return limit; }
  for (int p = 0; p < 3; ++p) if (best.eob[p]) memcpy(qcoef(p, x, y), levels64[p], (p ? parts : 1) * sizeof levels64[p][0]);
  best.skip = !(best.eob[0] | best.eob[1] | best.eob[2]);
  E.bl[bl_index(4, x, y)] = best; E.split[bl_index(4, x, y)] = 0;
  if (best.skip) note_largest_error64(x, y);
  set_mi(x, y, 64, best.skip, best.ymode, block_tx_record(best, 64));
  set_lvl(x, y, 64, 4);
  return cost;
}

// A block that went to eval_leaf() for its palettes: planes without one are only predicted so far. Without the chroma's residual a
// block of few greys and many colours lost all of them, 10 dB on single tiles. Returns the block's new cost.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float finish_leaf64(int x, int y, float cost) {
  blk_t &b = E.bl[bl_index(4, x, y)];
  if (!b.pn[0]) return search_whole64(x, y, cost, cost / (8 * E.lambda));
  if (E.mono || E.grey || b.pn[1]) return cost;
  for (int p = 1; p < 3; ++p) for (int r = 0; r < 64 >> ss_y; ++r) for (int c = 0; c < 64 >> ss_x; ++c) {
    const int d = E.src[p][plane_y(1, y) + r][plane_x(1, x) + c] - E.rec[p][plane_y(1, y) + r][plane_x(1, x) + c];
    cost -= float(d * d);
  }
  large_contexts();
  cost += chroma64(x, y, b, flags64(x, y), cost / (8 * E.lambda));
  for (int p = 1; p < 3; ++p) if (b.eob[p]) memcpy(qcoef(p, x, y), levels64[p], large_chroma() * sizeof levels64[p][0]);
  b.skip = !(b.eob[1] | b.eob[2]);
  set_mi(x, y, 64, b.skip, b.ymode, block_tx_record(b, 64));
  return cost;
}

static TINY_WASM_SIZE TINY_WASM_NOINLINE bool flat_chroma64(int x, int y) {   // as the luma of a flat block
  for (int p = 1; p < 3 && !E.mono; ++p) {
    int low = 255, high = 0;
    for (int r = 0; r < 64 >> ss_y; ++r) for (int c = 0; c < 64 >> ss_x; ++c) {
      const int v = E.src[p][plane_y(1, y) + r][plane_x(1, x) + c];
      low = v < low ? v : low; high = v > high ? v : high;
    }
    if (high - low > E.settings->rng) return false;
  }
  return true;
}
// The bytes expected of a block that is to be searched whole before its quarters, else 0.
static TINY_WASM_SIZE TINY_WASM_NOINLINE float whole64_first(int x, int y, int range, bool wanted) {
  int32_t f[tuning::three_price::feature_count];
  tp_features->block(sb_x(x), sb_y(y), 64, f);
  whole64_level.forecast = tuning::three_price::split_log2(&tuning::three_price::whole64_bytes, f, 1, E.qidx, int64_t(range + 1) << 28, 1, 0, 0);
  const int e = whole64_level.forecast + whole64_level.correction();
  // Up to 32 bytes: at 64 the block costs more time than it saves at fast settings.
  if (wanted) return range <= E.settings->rng && flat_chroma64(x, y) ? 4 : 0;   // flat; else for a palette
  return e < 16 * 5 ? tuning::three_price::scale_exp2(256, e) * (1 / 256.0f) : 0;
}

// The trial after the quarters or halves. What it saves, in quarter octaves below 1 per byte of the node's cost so far, by how
// the node is split (into quarters of which none or one, two or three, or all four are one block; into halves) and octaves of
// bytes from 8; and its work. Fitted on the same blocks.
static constexpr uint8_t whole64_yield[4][8] = {{20, 24, 28, 33, 38, 42, 60, 60}, {20, 24, 28, 33, 37, 42, 46, 60}, {6, 13, 18, 24, 29, 36, 41, 60}, {15, 20, 26, 31, 35, 38, 40, 60}};
static constexpr uint16_t whole64_units[8] = {12800, 13500, 14300, 15300, 15600, 15600, 15000, 14000};
static ForecastTrial whole64_trial;
static TINY_WASM_SIZE TINY_WASM_NOINLINE float offer_whole64(int x, int y, float cost) {
  const int split = E.split[bl_index(4, x, y)];
  if (!split || cost >= 1e29f) return cost;
  int kind = 3;
  if (split == 1) {
    int whole = 0;
    for (int i = 0; i < 4; ++i) whole += !E.split[bl_index(3, x + (i & 1) * 32, y + (i >> 1) * 32)];
    kind = whole > 3 ? 2 : whole > 1;
  }
  const float bytes = cost / (8 * E.lambda);
  const int octave = trial_class(tuning::three_price::log2_16(uint64_t(bytes) + 1) / 16 - 3);
  const float gain = bytes * tuning::three_price::scale_exp2(1 << 20, -4 * whole64_yield[kind][octave]) * (1.0f / (1 << 20)), units = whole64_units[octave];
  if (!whole64_trial.pays(gain, units, x, y, 64)) return cost;
  const uint64_t start = tp_work;
  const float symbol = E.lambda * sym_cost(E.mc.partition[part_ctx_dec(x, y, 4)], 0) / 256.0f;
  const float now = search_whole64(x, y, cost - symbol, bytes) + symbol;
  whole64_trial.learn(gain, units, (cost - now) / (8 * E.lambda), start);
  return now;
}
