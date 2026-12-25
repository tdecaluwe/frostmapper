// ================================================================ luma of 32x32 and 64x64 blocks in four transforms
// One mode for the whole block, and each quarter a transform type of its own, predicted from the ones before it: for blocks too
// smooth to be worth four modes, with some detail. A priced trial after all others of the node, in steps that are bought one by
// one: the mode the whole block took, or else the best ranked, with cosine transforms; if that comes close, with every type; then the
// modes ranked next; last chroma.
enum { CUT_INPUTS = 10 };
#include "cut_forecast.inc"
struct CutInputs {   // in sixteenths of an octave, or of one
  int16_t of[CUT_INPUTS];
  TINY_WASM_SIZE CutInputs(int x, int y, int lvl, float cost) {
    namespace tp = tuning::three_price;
    const auto log2 = [](float v) TINY_WASM_NOINLINE { return tp::log2_16(uint64_t(v * 65536) + 1024) - 256; };
    const auto &node = rect_node[lvl];
    const int n = 4 << lvl, split = E.split[bl_index(lvl, x, y)], bits = log2(cost / (E.lambda * float(n * n)));   // per pixel
    const float sum = node.child[0] + node.child[1] + node.child[2] + node.child[3];
    const bool both = node.children == 4 && node.whole > 0;
    const int race = both ? abs(log2(sum / node.whole)) : 0;
    WK(sad_px, n * n);
    int sse = 0;
    for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) { const int d = E.src[0][y + r][x + c] - E.rec[0][y + r][x + c]; sse += d * d; }
    int16_t *v = of;
    *v++ = 0; *v++ = int16_t(bits); *v++ = int16_t(bits > -48 ? bits + 48 : 0); *v++ = int16_t(bits > -16 ? bits + 16 : 0);
    *v++ = 16 * (split == 1); *v++ = 16 * (split > 1); *v++ = 16 * both; *v++ = int16_t(16 * (race > 16 ? 16 : race));
    *v++ = int16_t(log2(float(sse) / cost)); *v++ = int16_t(E.qidx >> 2);
  }
  TINY_TP_SIZE int forecast(const int8_t (&slope)[CUT_INPUTS], int constant) const {
    int e = 0;
    for (int i = 1; i < CUT_INPUTS; ++i) e += slope[i] * of[i];
    return (e >> 6) + constant;
  }
};
struct CutModes {   // by transformed difference and rate
  int score[13]; bool ranked = false;
  TINY_WASM_SIZE TINY_WASM_NOINLINE void rank(const RectBlock &b) {
    static uint8_t pr[32 * 32];
    const int n = b.w >> 1;
    blk_t t = {}; t.txsp = 1;
    for (int m = 0; m < 13; ++m) { t.ymode = uint8_t(m); score[m] = int(rank_rate(E.lambda * mode_bits(b.x, b.y, b.w, &t) * (1.0f / 256))); }
    for (int i = 0; i < 4; ++i) {
      const int x = b.x + (i & 1) * n, y = b.y + (i >> 1) * n;
      edges_t e;
      rect_edges(b, 0, x, y, n, n, ((i >> 1) * (b.w >> 2) + (i & 1)) * (n >> 2), e);
      for (int m = 0; m < 13; ++m) { predict_e(&e, n, m, 0, pr); score[m] += transformed_difference(0, x, y, n, n, pr); }
    }
    ranked = true;
  }
  TINY_WASM_SIZE TINY_WASM_NOINLINE void next(blk_t &t) {
    int best = 0;
    for (int m = 1; m < 13; ++m) if (score[m] < score[best]) best = m;
    t.ymode = uint8_t(best); t.ad = 0; score[best] = 1 << 30;
  }
};
static float cut_code(const RectBlock &b, const blk_t &t, float limit, bool all, RectCut &out) {
  if (!all) g_ftx = TX_DCT;
  const float J = rect_cut(b, t, E.lambda * mode_bits(b.x, b.y, b.w, &t) * (1.0f / 256), limit, all ? 3 : 0, out);
  g_ftx = -1;
  return J;
}
static TINY_WASM_SIZE bool cut_first(const RectBlock &b, blk_t &t, CutModes &modes) {   // the whole block's mode, if that was tried
  const blk_t &own = E.bl[bl_index(b.lvl, b.x, b.y)];
  const bool known = own.ymode < 13 && !own.pn[0];
  t = {}; t.txsp = 1;
  if (known) { t.ymode = own.ymode; t.ad = own.ad; }
  else { modes.rank(b); modes.next(t); }
  return known;
}
static TINY_WASM_SIZE void cut_next(const RectBlock &b, blk_t &t, CutModes &modes) {
  if (!modes.ranked) { modes.rank(b); if (!t.ad) modes.score[t.ymode] = 1 << 30; }
  modes.next(t);
}
// With the luma of `cut` in place: chroma, and the whole block's record. Returns what chroma costs.
static TINY_WASM_SIZE float cut_chroma(const RectBlock &b, blk_t &t, const RectCut &cut, float bytes) {
  t.eob[0] = 0;
  for (int k = 0; k < 4; ++k) { t.eob4[k] = int16_t(cut.eob[k]); t.tt4[k] = uint8_t(cut.type[k]); t.eob[0] |= t.eob4[k]; }
  if (!t.eob[0]) return 1e30f;
  for (int r = 0; r < b.h; ++r) memcpy(&E.rec[0][b.y + r][b.x], cut.rec + r * b.w, b.w);
  if (b.lvl < 4) return eval_chroma(b.x, b.y, b.lvl, &t);
  large_contexts();
  return E.mono ? 0 : chroma64(b.x, b.y, t, 0, bytes);
}
static TINY_WASM_SIZE void cut_state(const RectBlock &b, bool restore) { rect_work(b.lvl == 4 ? 1650 : 280); node_kept.copy(b.x, b.y, b.lvl, restore); }
#ifdef TP_CUT_LOG   // -DTP_CUT_LOG=1 -include stdio.h: every candidate of every node, for fit_cut.py; the encode stays as it is
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>
static struct { int x, y, lvl; char text[512]; } cut_log[8];
static int cut_log_count;
static void log_cut(const RectBlock &b, float cost) {
  static char *shared = (char *)mmap(NULL, 512, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  const pid_t child = fork();
  if (!child) {
    const float bytes = 1 / (8 * E.lambda);
    static RectCut cut, first;
    CutInputs in(b.x, b.y, b.lvl, cost);
    char *to = shared + sprintf(shared, "TPC %d %d %.10f %.4f", b.lvl, E.qidx, tp_blocks.trial_price / 4294967296.0, cost * bytes);
    for (int i = 1; i < CUT_INPUTS; ++i) to += sprintf(to, " %d", in.of[i]);
    node_kept.copy(b.x, b.y, b.lvl, false);
    blk_t t; CutModes modes; uint64_t start = tp_work;
    const auto units = [&] { const float u = float(tp_work - start) / 4096; start = tp_work; return u; };
    const bool known = cut_first(b, t, modes);   // whether it was known; ranking; the first mode: cosine, all; the next three: all; chroma
    float ranking = units();
    to += sprintf(to, " %d", known);
    for (int k = 0; k < 5; ++k) {
      if (k > 1) cut_next(b, t, modes);
      if (k == 2 && known) ranking = units(); else units();
      const float J = cut_code(b, t, 1e30f, k > 0, k == 1 ? first : cut) * bytes;
      to += sprintf(to, " %.4f %.0f", J, units());
      node_kept.copy(b.x, b.y, b.lvl, true);
    }
    blk_t own; CutModes again; cut_first(b, own, again); units(); first.eob[0] |= 1;
    const float J = cut_chroma(b, own, first, cost * bytes) * bytes;
    sprintf(to, " %.4f %.0f %.0f", J, units(), ranking);
    _exit(0);
  }
  waitpid(child, NULL, 0);
  auto &row = cut_log[cut_log_count++]; row.x = b.x; row.y = b.y; row.lvl = b.lvl; strcpy(row.text, shared);
}
static void print_cut_log(void) {   // last: whether the node is part of the superblock as coded
  for (int i = 0; i < cut_log_count; ++i) fprintf(stderr, "%s %d\n", cut_log[i].text, cut_log[i].lvl == 4 || E.split[bl_index(4, cut_log[i].x, cut_log[i].y)] == 1);
  cut_log_count = 0;
}
#endif
// From measurements at equal work: .8 gives half the gain at the setting .5, 1.6 loses at .8.
static constexpr float cut_keep = 1.2f, cut_floor = 1e-4f;
static TINY_WASM_SIZE TINY_WASM_NOINLINE float decide_cut(int x, int y, int lvl, float cost) {
  if (cost >= 1e29f || !tp_blocks.active || !g_txsel) return cost;
  const RectBlock b(x, y, lvl);
#ifdef TP_CUT_LOG
  log_cut(b, cost);
#endif
  if (lvl < 4 && tp_race[4].whole > 0 && tp_race[4].sum + cost >= tp_race[4].whole) return cost;   // the block around has won
  namespace tp = tuning::three_price;
  const int kind = lvl - 3;
  PricedTrial &trial = rect_trials[RECT_KINDS + kind];
  const float bytes = cost / (8 * E.lambda), pixels = float(b.w * b.h);
  // As for rectangles: a step must also promise `cut_floor` of the node's bytes for every unit per pixel; less is taken at random.
  const float floor = cut_floor * float(tuning::hash(tuning::BlockKey{uint32_t(frame_x(x)), uint32_t(frame_y(y)), uint32_t(lvl) + 48}, tuning::Knob::linear_work) >> 16) * (1 / 65536.0f);
  const auto pays = [&](float gain, float units) TINY_TP_SIZE { return gain * pixels > floor * bytes * units && trial.pays(gain * 64 * cut_keep / units, x, y, lvl); };
  if (!trial.pays(cut_most[kind] * 64 * cut_keep, x, y, lvl)) return cost;   // where work is dear, hardly any node promises enough to be looked at
  const auto of = [](int sixteenths) TINY_TP_SIZE { return tp::scale_exp2(int64_t(1) << 40, sixteenths) * (1.0f / float(int64_t(1) << 40)); };
  const CutInputs in(x, y, lvl, cost);
  rect_work(10);
  const float gain = bytes * of(in.forecast(cut_yield[kind], cut_constant[0][kind])), units = pixels * of(in.forecast(cut_units[kind], cut_constant[1][kind]));
  if (!pays(gain, units)) return cost;
  static RectCut tried, best;
  const uint64_t start = tp_work;
  // A step's saving, by how close the one before came to the node's cost.
  const auto worth = [&](const uint8_t (&quarters)[8], float J, float share, float work) TINY_TP_SIZE {
    return pays(bytes * share * of(-4 * quarters[trial_class((tp::log2_16(uint64_t(J / cost * 65536) + 1) - 232) >> 2)]), work);
  };
  cut_state(b, false);
  blk_t t; CutModes modes;
  cut_first(b, t, modes);
  uint64_t from = tp_work;
  const auto taken = [&] { return float((tp_work - from) >> 12); };
  float J = cut_code(b, t, cost * 2, false, best), all = taken();
  bool won = false;
  if (J < 1e29f && worth(cut_near[kind], J, 1, all * cut_more[kind] * (1 / 16.0f))) {
    if (lvl < 4) { from = tp_work; J = cut_code(b, t, cost * 1.5f, true, best); all = taken(); }   // 32x32 transforms have one type
    blk_t now = t;
    for (int k = 0; k < 3 && J < 1e29f && worth(cut_next_near[kind], J, cut_fade[kind][k] * (1 / 32.0f), all + (modes.ranked ? 0 : pixels * cut_ranking)); ++k) {
      cut_next(b, t, modes);
      const float other = cut_code(b, t, J < cost ? J : cost, true, tried);
      if (other < J) { J = other; now = t; best.keep(tried, b.w * b.h); }
    }
    if (J < cost) J += cut_chroma(b, now, best, bytes);
    won = J < cost;
    if (won) {
      const int idx = bl_index(lvl, x, y);
      if (lvl == 4) keep64(x, y, now);
      else { set_mi(x, y, b.w, 0, now.ymode, block_tx_record(now, b.w)); E.bl[idx] = now; }
      memcpy(qcoef(0, x, y), best.lev, b.w * b.h * sizeof *best.lev);
      E.split[idx] = 0; set_lvl(x, y, b.w, lvl);
    }
  }
  if (!won) cut_state(b, true);
  ptag_uv = -1;
  rect_lessons[rect_lesson_count++] = {gain, won ? (cost - J) / (8 * E.lambda) : 0, int(float((tp_work - start) >> 12) * 64 / units), uint8_t(RECT_KINDS + kind), uint8_t(lvl), uint8_t(sb_x(x)), uint8_t(sb_y(y))};
  return won ? J : cost;
}
