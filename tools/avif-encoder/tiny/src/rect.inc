#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute push(__attribute__((minsize, noinline)), apply_to = function)
#endif
// ================================================================ blocks with sides of different length (three-price colour frames)
// See RectSplit. Plain scalar code.
// The mode syntax between the skip flag (and what follows it) and the coefficients, for search and writer.
static void rect_mode_info(sink_t *k, const uint8_t (*L)[MI], const uint8_t (*ymodes)[MI], uint8_t (*tx)[MI], const RectBlock &b, const blk_t &t) {
  const int x = b.x, y = b.y, x4 = x >> 2, y4 = y >> 2;
  const int above = has_above(y) ? ymodes[y4 - 1][x4] : DC_PRED, left = has_left(x) ? ymodes[y4][x4 - 1] : DC_PRED;
  S(k, E.mc.kf_y[intra_ctx[above]][intra_ctx[left]], t.ymode, 13);
  if (is_directional(t.ymode) && b.angles()) S(k, E.mc.angle_delta[t.ymode - 1], t.ad + 3, 7);
  if (b.coloured()) {
    S(k, E.mc.uv[b.longest() < 6][t.ymode], t.uvmode, b.longest() < 6 ? 14 : 13);
    if (t.uvmode == UV_CFL) cfl_alpha_symbols(k, t.cfl_js, t.cfl_idx);
    if (is_directional(t.uvmode) && b.angles()) S(k, E.mc.angle_delta[t.uvmode - 1], t.uad + 3, 7);
  }
  palette_height = b.h;
  pal_info(k, L, x, y, b.w, &t);
  pal_maps(k, x, y, b.w, &t);
  palette_height = 0;
  if (g_txsel) {
    const int ctx = (has_above(y) && tx_above(tx[y4 - 1][x4]) >= b.w) + (has_left(x) && tx_left(tx[y4][x4 - 1]) >= b.h);
    S(k, E.mc.tx_size[b.longest() - 3][ctx], t.txsp, b.longest() > 3 ? 3 : 2);
  }
}
static float rect_mode_cost(const RectBlock &b, const blk_t &t) {
  sink_t k = {0, 0};
  const int x4 = b.x >> 2, y4 = b.y >> 2;
  S(&k, E.mc.skip[(has_above(b.y) ? E.mi_skip[y4 - 1][x4] : 0) + (has_left(b.x) ? E.mi_skip[y4][x4 - 1] : 0)], t.skip, 2);
  rect_mode_info(&k, mi_lvl, E.mi_ymode, E.mi_tx, b, t);
  return E.lambda * k.cost / 256.0f;
}
template<typename Cells> static void rect_fill(Cells &cells, const RectBlock &b, int value) {
  for (int r = 0; r < b.h >> 2; ++r) memset(&cells[(b.y >> 2) + r][b.x >> 2], value, b.w >> 2);
}

// What the node already knows: the whole block and the squares under this part, where they were tried.
enum : uint8_t { rect_untried = 255 };
static int rect_sources(const RectBlock &b, const blk_t *(&from)[3]) {
  int count = 0;
  const auto add = [&](const blk_t &t) { if (t.ymode != rect_untried) from[count++] = &t; };
  for (int i = 0; i < 2 && b.lvl > 1; ++i) add(E.bl[bl_index(b.lvl - 1, b.x + (b.tall() ? 0 : i << (b.lvl + 1)), b.y + (b.tall() ? i << (b.lvl + 1) : 0))]);
  add(E.bl[bl_index(b.lvl, b.nx, b.ny)]);
  return count;
}
// The colours of the given blocks that this half uses, sorted and centred on it, with its map; 0 when there are none or too many.
static int rect_palette(int uv, const RectBlock &b, const blk_t *const *from, int count, pal_sample_t *cols) {
  struct { pal_sample_t u, v; } all[16];
  int m = 0;
  for (int i = 0; i < count; ++i) for (int q = 0; q < from[i]->pn[uv]; ++q) {
    const pal_sample_t u = from[i]->pc[(uv ? 8 : 0) + q], v = uv ? from[i]->pc[16 + q] : 0;
    int at = m;
    while (at && (all[at - 1].u > u || (all[at - 1].u == u && all[at - 1].v > v))) --at;
    if (at && all[at - 1].u == u && all[at - 1].v == v) continue;
    if (m == 16) return 0;
    for (int k = m++; k > at; --k) all[k] = all[k - 1];
    all[at] = {u, v};
  }
  if (m < 2) return 0;
  int used[16] = {}, kept = 0;
  WK(sad_px, b.w * b.h * m);
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) {
    int least = 1 << 30;   // distance, then index
    const int u = E.src[uv][b.y + r][b.x + c], v = uv ? E.src[2][b.y + r][b.x + c] : 0;
    for (int k = 0; k < m; ++k) { const int du = u - all[k].u, dv = uv ? v - all[k].v : 0, d = (du * du + dv * dv) << 4 | k; least = d < least ? d : least; }
    const int q = least & 15;
    E.pm[uv][b.y + r][b.x + c] = uint8_t(q); ++used[q];
  }
  int to[16];
  for (int q = 0; q < m; ++q) if (used[q]) { to[q] = kept; if (kept < 8) { cols[kept] = all[q].u; if (uv) cols[8 + kept] = all[q].v; } ++kept; }
  if (kept < 2 || kept > 8) return 0;
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) { uint8_t &q = E.pm[uv][b.y + r][b.x + c]; q = uint8_t(to[q]); }
  pal_sample_t cache[16];
  const int cached = plane_cache(uv, b.x, b.y, cache);
  recentre_palette(uv, b.x, b.y, b.w, cols, kept, cache, cached);
  return kept;
}
static bool rect_offers(int uv, const blk_t *const *from, int count) { bool any = false; for (int i = 0; i < count; ++i) any |= from[i]->pn[uv] > 0; return any; }
// Runs try_one(colours, count) for the whole block's palette, the two squares' together and, asked for, a search of its own.
template<typename Try> static void rect_palettes(int uv, const RectBlock &b, const blk_t *const *from, int count, float limit, Try &&try_one) {
  rect_work(40 + b.w * b.h);
  for (int i = 0; i < 2; ++i) {
    pal_sample_t cols[16] = {};
    const int children = count - (count && from[count - 1] == &E.bl[bl_index(b.lvl, b.nx, b.ny)]);
    palette_height = b.h;
    const int m = i ? rect_palette(uv, b, from, children, cols) : rect_palette(uv, b, from + children, count - children, cols);
    palette_height = 0;
    if (m) try_one(cols, m);
  }
  pal_sample_t cols[16] = {};
  palette_height = b.h; ptag_uv = -1;
  const bool ready = pal_prep(uv, b.x, b.y, b.w) && (uv || (pnu > 1 && pnu <= E.settings->pnmax && (pnu <= 8 || pnu <= E.settings->pa)));
  float ranked;
  const int m = ready ? best_palette(uv, b.x, b.y, b.w, limit, cols, ranked) : 0;
  if (m) finish_palette(uv, b.x, b.y, b.w, cols, m);
  palette_height = 0; ptag_uv = -1;
  if (m) try_one(cols, m);
}
struct RectMap {   // the kept palette's map, while other palettes use E.pm
  uint8_t at[RECT_AREA];
  void keep(int uv, const RectBlock &b) { for (int r = 0; r < b.h; ++r) memcpy(at + r * b.w, &E.pm[uv][b.y + r][b.x], b.w); }
  void put(int uv, const RectBlock &b) const { for (int r = 0; r < b.h; ++r) memcpy(&E.pm[uv][b.y + r][b.x], at + r * b.w, b.w); }
};

static constexpr float rect_lesson = 8;   // the weight of what trials bring: see rect_trials
#include "rect_search.inc"
// Chroma with a side of 64: two 32x32 transforms per plane, the second predicted from what the first left. Only 4:4:4 has it:
// 4:2:2 has no tall blocks, and where the rows are halved the plain function below does.
static float rect_chroma_large(const RectBlock &b, blk_t &t, const blk_t *const *from, int count) {
  const float base = rect_mode_cost(b, t);
  RectBlock s = b.chroma(); s.inner = true; s.lw = s.lh = 5; s.w = s.h = 32;
  static struct { int16_t lev[2][RECT_AREA]; uint8_t rec[2][RECT_AREA]; int eob[2]; } now, best;
  float cost = 1e30f; const blk_t plain = t;
  uint32_t seen = 0;
  for (int i = -1; i < count; ++i) {
    blk_t c = plain;
    if (i >= 0) { c.uvmode = from[i]->uvmode; c.uad = from[i]->uad; if (c.uvmode == UV_CFL) continue; }
    if (seen >> c.uvmode & 1) continue;
    seen |= 1u << c.uvmode;
    float J = rect_mode_cost(b, c) - base;
    for (int p = 1; p < 3 && J < cost; ++p) {
      now.eob[p - 1] = 0;
      for (int k = 0; k < 2; ++k) {
        s.x = b.x + (b.tall() ? 0 : 32 * k); s.y = b.y + (b.tall() ? 32 * k : 0);
        edges_t e; uint8_t pr[32 * 32]; RectResidual own; static const int type[1] = {TX_DCT};
        rect_edges(b, p, s.x, s.y, s.w, s.h, ((s.y - b.y) >> 2) * (b.w >> 2) + ((s.x - b.x) >> 2), e);
        predict_e(&e, s.w, c.uvmode, c.uad, pr);
        rect_code(p, s, pr, t.ymode, type, 1, own);
        put_pred(p, s.x, s.y, 32, pr);
        if (own.eob) dequant_recon(own.lev, own.eob, 5, TX_DCT, E.dcq, E.uv_acq, &E.rec[p][s.y][s.x], FW);
        memcpy(now.lev[p - 1] + k * 32 * 32, own.lev, 32 * 32 * sizeof *own.lev);
        now.eob[p - 1] |= own.eob; J += own.cost;
      }
      for (int r = 0; r < b.h; ++r) memcpy(now.rec[p - 1] + r * b.w, &E.rec[p][b.y + r][b.x], b.w);
    }
    if (J < cost) { cost = J; t = c; best = now; }
  }
  for (int p = 1; p < 3; ++p) {
    t.eob[p] = int16_t(best.eob[p - 1]);
    for (int r = 0; r < b.h; ++r) memcpy(&E.rec[p][b.y + r][b.x], best.rec[p - 1] + r * b.w, b.w);
    memcpy(b.levels(p), best.lev[p - 1], b.w * b.h * sizeof(int16_t));
  }
  return cost;
}
static float rect_chroma(const RectBlock &b, blk_t &t, const blk_t *const *from, int count, float limit) {
  if (b.chroma().longest() > 5) return rect_chroma_large(b, t, from, count);
  const float base = rect_mode_cost(b, t);   // plain DC chroma, already charged
  const RectBlock area = b.chroma();
  const int size = area.w * area.h;
  uint8_t dc[2][RECT_AREA], trial[2][RECT_AREA], best_pred[2][RECT_AREA];
  RectResidual own[2], best[2];
  static const int dct[1] = {TX_DCT};
  edges_t e[2];
  float cost = 0; int sse_dc = 0;
  for (int p = 1; p < 3; ++p) {
    rect_edges(area, p, area.x, area.y, area.w, area.h, 0, e[p - 1]);
    predict_e(&e[p - 1], area.w, DC_PRED, 0, dc[p - 1]);
    rect_code(p, area, dc[p - 1], t.ymode, dct, 1, best[p - 1]);
    cost += best[p - 1].cost; sse_dc += rect_sse(p, area, dc[p - 1]);
  }
  for (int p = 0; p < 2; ++p) memcpy(best_pred[p], dc[p], size);
  const blk_t plain = t;
  const bool empty = !best[0].eob && !best[1].eob;
  const auto offer = [&](const blk_t &c, float J) {
    J += rect_mode_cost(b, c) - base;
    if (J < cost) { cost = J; t = c; for (int p = 0; p < 2; ++p) { best[p].keep(own[p], size); memcpy(best_pred[p], trial[p], size); } return true; }
    return false;
  };
  bool cfl = false; const blk_t *turned = nullptr;
  for (int i = 0; i < count; ++i) { cfl |= from[i]->uvmode == UV_CFL && b.longest() < 6; if (is_directional(from[i]->uvmode)) turned = from[i]; }
  const auto from_luma = [&] {
    if (empty && E.settings->cs) return;
    int xx = 0, alpha[2];
    int16_t ac[RECT_AREA];
    cfl_ac_chroma(ss_x ? b.x & ~7 : b.x, ss_y ? b.y & ~7 : b.y, area.w, area.h, ac);
    for (int i = 0; i < size; ++i) xx += ac[i] * ac[i];
    const int radius = dith(E.settings->cfr, b.x, b.y, b.lvl);
    int sse_cfl = 0;
    for (int p = 1; p < 3; ++p) {
      int xy = 0;
      for (int i = 0; i < size; ++i) xy += ac[i] * (E.src[p][area.y + i / area.w][area.x + i % area.w] - dc[p - 1][i]);
      const int fit = cfl_slope(xy, xx);
      int least = 1 << 30;
      for (int a = clampi(fit - radius, -16, 16); a <= clampi(fit + radius, -16, 16); ++a) {
        uint8_t pr[RECT_AREA];
        WK(cfl_px, size);
        for (int i = 0; i < size; ++i) pr[i] = uint8_t(clampi(dc[p - 1][i] + round_signed6(a * ac[i]), 0, 255));
        const int s = rect_sse(p, area, pr);
        if (s < least) { least = s; alpha[p - 1] = a; memcpy(trial[p - 1], pr, size); }
      }
      sse_cfl += least;
    }
    if ((alpha[0] || alpha[1]) && !cfl_over_limit(sse_cfl, sse_dc, E.settings->cg)) {
      float J = 0;
      for (int p = 0; p < 2; ++p) { finish_rival = cost - J; rect_code(p + 1, area, trial[p], t.ymode, dct, 1, own[p]); J += own[p].cost; }
      blk_t c = plain;
      const auto sign = [](int a) { return !a ? 0 : a < 0 ? 1 : 2; };
      c.uvmode = UV_CFL; c.cfl_js = uint8_t(sign(alpha[0]) * 3 + sign(alpha[1]) - 1);
      c.cfl_idx = uint8_t((alpha[0] ? abs(alpha[0]) - 1 : 0) << 4 | (alpha[1] ? abs(alpha[1]) - 1 : 0));
      offer(c, J);
    }
  };
  if (cfl) from_luma();
  if (!empty && turned) {
    float J = 0;
    const int type[1] = {uv_txtype(turned->uvmode, area.longest())};
    const int8_t uad = b.angles() ? turned->uad : 0;
    for (int p = 0; p < 2; ++p) { predict_e(&e[p], area.w, turned->uvmode, uad, trial[p]); finish_rival = cost - J; rect_code(p + 1, area, trial[p], t.ymode, type, 1, own[p]); J += own[p].cost; }
    blk_t c = plain; c.uvmode = turned->uvmode; c.uad = uad;
    offer(c, J);
  }
  FurtherOffer further;
  if (further.pays(FURTHER_CHROMA, area, cost, cost, limit)) {
    const float before = cost;
    if (!cfl && b.longest() < 6) from_luma();
    uint32_t todo = 0x1ffe;   // all but DC
    if (turned && !turned->uad) todo &= ~(1u << turned->uvmode);
    blk_t c = plain;
    const float J = rect_further_chroma(b, area, e, t.ymode, todo, 2, c.uvmode, own, trial, plain) - rect_mode_cost(b, c);
    offer(c, J);
    further.learn(cost < before ? cost : before);
  }
  const bool palettes = rect_offers(1, from, count);
  if (b.palettes() && area.palettes() && cost > E.lambda * E.settings->pmin && (palettes || further.pays(FURTHER_PALETTE, area, cost, cost, limit))) {
    RectMap map; const float before = cost;
    rect_palettes(1, area, from, count, cost, [&](const pal_sample_t *cols, int m) {
      blk_t c = plain; c.uvmode = DC_PRED; c.pn[1] = uint8_t(m); memcpy(c.pc + 8, cols, 16 * sizeof *cols);
      if (rect_mode_cost(b, c) - base >= cost) return;
      float J = 0;
      palette_height = area.h;
      for (int p = 0; p < 2; ++p) pal_pred(p + 1, area.x, area.y, area.w, &c, trial[p]);
      palette_height = 0;
      for (int p = 0; p < 2; ++p) { finish_rival = cost - J; rect_code(p + 1, area, trial[p], t.ymode, dct, 1, own[p]); J += own[p].cost; }
      if (offer(c, J)) map.keep(1, area);
    });
    if (t.pn[1]) map.put(1, area);
    if (!palettes) further.learn(cost < before ? cost : before);
  }
  for (int p = 0; p < 2; ++p) { t.eob[p + 1] = int16_t(best[p].eob); rect_reconstruct(p + 1, area, best_pred[p], best[p].lev, best[p].eob, best[p].type); }
  return cost;
}

// Luma cut into square transforms, each predicted from the ones before it.
struct RectCut {
  int16_t lev[RECT_AREA]; int eob[8], type[8]; uint8_t rec[RECT_AREA];
  void keep(const RectCut &o, int area) { memcpy(lev, o.lev, area * sizeof *lev); memcpy(eob, o.eob, sizeof eob); memcpy(type, o.type, sizeof type); memcpy(rec, o.rec, area); }
};
static float rect_cut(const RectBlock &b, const blk_t &t, float limit, RectCut &out) {
  float J = rect_mode_cost(b, t);
  const int n = b.cut(t.txsp), across = b.w / n;
  int state[8];
  for (int i = 0; i < b.w * b.h / (n * n); ++i) {
    if (J >= limit) return 1e30f;
    const int c = i % across, r = i / across, x = b.x + c * n, y = b.y + r * n;
    edges_t e; uint8_t pr[1024];
    const int cell = (r * (b.w >> 2) + c) * (n >> 2);
    rect_edges(b, 0, x, y, n, n, cell, e);
    predict_e(&e, n, t.ymode, t.ad, pr);
    int above = 0, left = 0;
    if (r) above = state[i - across]; else if (has_above(y)) above = !E.mi_skip[(y >> 2) - 1][x >> 2];
    if (c) left = state[i - 1]; else if (has_left(x)) left = !E.mi_skip[y >> 2][(x >> 2) - 1];
    int16_t *lev = out.lev + i * n * n;
    finish_rival = limit - J;
    J += code_plane(0, x, y, n, pr, lev, &out.eob[i], &out.type[i], t.ymode, 1, txb_skip_ctx4[above][left]);
    int sum = 0; for (int j = 0; j < n * n; ++j) sum += abs(lev[j]);
    state[i] = sum > 4 ? 4 : sum;
  }
  if (J < limit) for (int r = 0; r < b.h; ++r) memcpy(out.rec + r * b.w, &E.rec[0][b.y + r][b.x], b.w);
  return J;
}

static float eval_rect(const RectBlock &b, float limit) {
  blk_t &out = b.record();
  static RectLuma l; l.best = {}; l.cost = 1e30f; l.modes = 0; l.types = 0;
  blk_t &best = l.best; float &cost = l.cost; RectResidual &residual = l.residual; uint8_t (&chosen)[RECT_AREA] = l.pred;
  WK(leaf, 1); WK(leaf_px, b.w * b.h);
  const blk_t *from[3];
  const int count = rect_sources(b, from);
  edges_t e;
  rect_edges(b, 0, b.x, b.y, b.w, b.h, 0, e);
  RectResidual trial;
  uint8_t pr[RECT_AREA];
  bool cut_children = false;
  blk_t offered[4]; int offers = 0;
  for (int i = 0; i < count; ++i) {
    cut_children |= from[i]->txsp && from[i] != &E.bl[bl_index(b.lvl, b.nx, b.ny)];
    if (from[i]->pn[0]) continue;
    bool seen = false;
    const int8_t ad = b.angles() ? from[i]->ad : 0;
    for (int k = 0; k < offers; ++k) seen |= offered[k].ymode == from[i]->ymode && offered[k].ad == ad;
    if (!seen) { offered[offers] = {}; offered[offers].ymode = from[i]->ymode; offered[offers++].ad = ad; }
  }
  if (!offers) offered[offers++] = {};   // plain DC
  for (int i = 0; i < offers; ++i) {
    int types[4] = {TX_DCT}, n = 1;
    for (int k = 0; k < count && b.longest() < 5; ++k) if (!from[k]->txsp && from[k]->eob[0]) {
      bool seen = false;
      for (int j = 0; j < n; ++j) seen |= types[j] == from[k]->txtype;
      if (!seen) types[n++] = from[k]->txtype;
    }
    predict_e(&e, b.w, offered[i].ymode, offered[i].ad, pr);
    const float mode_cost = rect_mode_cost(b, offered[i]);
    if (mode_cost >= cost) continue;
    if (i) finish_rival = cost - mode_cost;
    rect_code(0, b, pr, offered[i].ymode, types, n, trial);
    if (trial.cost + mode_cost < cost) { cost = trial.cost + mode_cost; best = offered[i]; residual.keep(trial, b.w * b.h); memcpy(chosen, pr, b.w * b.h); }
    if (!offered[i].ad) l.modes |= 1u << offered[i].ymode;
    for (int j = 0; j < n; ++j) l.types |= 1u << types[j];
  }
  FurtherOffer further;
  if (further.pays(FURTHER_MODES, b, cost, cost, limit)) { rect_further_modes(b, e, l, 2); further.learn(cost); }
  if (b.longest() < 5 && further.pays(FURTHER_TYPES, b, cost, cost, limit)) { rect_further_types(b, l); further.learn(cost); }
  bool cut = false;
  static RectCut cuts, tried;
  if (g_txsel && residual.eob && further.pays(FURTHER_CUT, b, cost, cost, limit)) {
    const blk_t uncut = best;
    for (int depth = 1; depth <= (cut_children || b.quarter() ? 2 : 1); ++depth) {
      if (!b.cut(depth)) continue;
      blk_t t = uncut; t.txsp = uint8_t(depth);
      const float J = rect_cut(b, t, cost, tried);
      if (J < cost) { cost = J; best = t; cut = true; cuts.keep(tried, b.w * b.h); }
    }
    further.learn(cost);
  }
  const bool palettes = rect_offers(0, from, count);
  if (b.palettes() && cost > E.lambda * E.settings->pmin && (palettes || further.pays(FURTHER_PALETTE, b, cost, cost, limit))) {
    RectMap map; const float before = cost;
    rect_palettes(0, b, from, count, cost, [&](const pal_sample_t *cols, int m) {
      blk_t t = {}; t.pn[0] = uint8_t(m); memcpy(t.pc, cols, 8 * sizeof *cols);
      const float mode_cost = rect_mode_cost(b, t);
      if (mode_cost >= cost) return;
      palette_height = b.h; pal_pred(0, b.x, b.y, b.w, &t, pr); palette_height = 0;
      const int types[2] = {TX_DCT, TX_IDTX};
      finish_rival = cost - mode_cost;
      rect_code(0, b, pr, DC_PRED, types, b.longest() < 5 ? 2 : 1, trial);
      if (trial.cost + mode_cost < cost) { cost = trial.cost + mode_cost; best = t; residual.keep(trial, b.w * b.h); memcpy(chosen, pr, b.w * b.h); cut = false; map.keep(0, b); }
    });
    if (best.pn[0]) map.put(0, b);
    if (!palettes) further.learn(cost < before ? cost : before);
  }
  if (cut) {
    for (int i = 0; i < b.w * b.h / (b.cut(best.txsp) * b.cut(best.txsp)); ++i) { best.eob4[i] = int16_t(cuts.eob[i]); best.tt4[i] = uint8_t(cuts.type[i]); best.eob[0] |= int16_t(cuts.eob[i]); }
    memcpy(b.levels(0), cuts.lev, b.w * b.h * sizeof *cuts.lev);
    for (int r = 0; r < b.h; ++r) memcpy(&E.rec[0][b.y + r][b.x], cuts.rec + r * b.w, b.w);
  } else {
    best.eob[0] = int16_t(residual.eob); best.txtype = uint8_t(residual.type);
    rect_reconstruct(0, b, chosen, residual.lev, residual.eob, residual.type);
  }
  if (cost < limit && b.coloured()) { const float luma = cost; cost += rect_chroma(b, best, from, count, limit - luma); }
  best.skip = !best.eob[0] && !best.eob[1] && !best.eob[2];
  out = best;
  rect_fill(E.mi_skip, b, best.skip); rect_fill(E.mi_ymode, b, best.ymode);
  rect_fill(E.mi_tx, b, b.tx_record(best)); rect_fill(mi_lvl, b, b.cell());
  return cost;
}

// What a search of the node may overwrite.
struct NodeState {
  uint8_t rec[3][4096], map[2][4096], cells[4][256];
  int16_t levels[3][4096];
  blk_t blocks[256];
  void copy(int x, int y, int lvl, bool restore) {
    const int n = 4 << lvl, m = 1 << lvl;
    const auto move = [&](void *kept, void *live, size_t n) { restore ? memcpy(live, kept, n) : memcpy(kept, live, n); };
    for (int p = 0; p < 3; ++p) {
      const int w = n >> shift_x(p), h = n >> shift_y(p), px = plane_x(p, x), py = plane_y(p, y);
      for (int r = 0; r < h; ++r) move(rec[p] + n * r, &E.rec[p][py + r][px], w);
      if (p < 2) for (int r = 0; r < h; ++r) move(map[p] + n * r, &E.pm[p][py + r][px], w);
      move(levels[p], qcoef(p, x, y), w * h * sizeof *levels[p]);
    }
    uint8_t (*const live[4])[MI] = {E.mi_skip, E.mi_ymode, E.mi_tx, mi_lvl};
    for (int i = 0; i < 4; ++i) for (int r = 0; r < m; ++r) move(cells[i] + m * r, &live[i][(y >> 2) + r][x >> 2], m);
    for (int r = 0; r < m; ++r) move(blocks + m * r, &rect_blocks[((sb_y(y) >> 2) + r) * 16 + (sb_x(x) >> 2)], m * sizeof *blocks);
  }
};
// Before the node's own search: nothing under it has been tried yet.
static void open_node(int x, int y, int lvl) {
  rect_node[lvl] = {};
  const int half = 2 << lvl;
  for (int i = 0; i < 4 && lvl > 1; ++i) E.bl[bl_index(lvl - 1, x + half * (i & 1), y + half * (i >> 1))].ymode = rect_untried;
  E.bl[bl_index(lvl, x, y)].ymode = rect_untried;
}
enum { RECT_KINDS = 6 };   // halves of 8x8, 16x16 and 32x32 nodes, quarters of 16x16 and 32x32, halves of 64x64 (its quarters bring nothing)
// What the node knows before a rectangle is tried, in sixteenths of an octave (or of one), those with steep slopes times 2, 4 or 16. From the search of its squares: bits
// per pixel, how close the race between whole and quarters was, how the quarters differ and agree, how close the block
// around is to losing (then nothing of the saving lasts). From its pixels: the error left, and how much the luma changes along
// rows against columns.
enum { RECT_NODE = 25, RECT_INPUTS = 33, RECT_ERROR = 4, RECT_ALONG = RECT_NODE, RECT_ACTIVITY = RECT_NODE + 6 };
#include "rect_forecast.inc"
// The sums of absolute steps along rows and down columns in the superblock above and left of every fourth pixel.
static int32_t rect_steps[2][17][17];
static bool rect_steps_ready;
static void sum_steps(int x, int y) {
  typedef uint8_t bytes __attribute__((vector_size(16)));
  typedef uint16_t halves __attribute__((vector_size(16)));
  typedef uint32_t words __attribute__((vector_size(16)));
  WK(sad_px, 2 * 64 * 64);
  const uint8_t *src = &E.src[0][y][x];
  for (int row = 0; row < 16; ++row) {
    int along = 0, across = 0;
    for (int c = 0; c < 64; c += 16) {
      words sums[2] = {};
      for (int r = 4 * row; r < 4 * row + 4; ++r) {
        bytes a, left, above;
        memcpy(&a, src + r * FW + c, 16);
        if (c) memcpy(&left, src + r * FW + c - 1, 16); else left = __builtin_shufflevector(a, a, 0, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14);
        memcpy(&above, src + (r ? r - 1 : 0) * FW + c, 16);
        const auto add = [&](words &sum, bytes b) {
          const halves d = (halves)(a > b ? a - b : b - a), pairs = (d & 0xff) + (d >> 8);
          sum += ((words)pairs & 0xffff) + ((words)pairs >> 16);
        };
        add(sums[0], left); add(sums[1], above);
      }
      for (int i = 0; i < 4; ++i) {
        const int at = (c >> 2) + i + 1;
        along += int(sums[0][i]); across += int(sums[1][i]);
        rect_steps[0][row + 1][at] = rect_steps[0][row][at] + along; rect_steps[1][row + 1][at] = rect_steps[1][row][at] + across;
      }
    }
  }
  rect_steps_ready = true;
}
struct RectInputs {
  int16_t of[2][RECT_INPUTS];   // for wide and for tall shapes
  void pair(int i, int across, int along) { of[0][i] = of[1][i + 1] = int16_t(across); of[1][i] = of[0][i + 1] = int16_t(along); }
  TINY_WASM_SIZE RectInputs(int x, int y, int lvl, float cost) {
    namespace tp = tuning::three_price;
    const float bytes = 1 / (8 * E.lambda);
    const auto log2 = [bytes](float v, int more = 1) TINY_WASM_NOINLINE { return tp::log2_16(uint64_t(v * bytes * 256) + more); };   // of 256ths of a byte
    const auto clip = [](int v, int low, int high) { return v < low ? low : v > high ? high : v; };
    const int n = 4 << lvl, idx = bl_index(lvl, x, y);
    const auto &node = rect_node[lvl];
    int16_t *v = of[0];
    const float sum = node.child[0] + node.child[1] + node.child[2] + node.child[3];
    const bool split = E.split[idx] == 1, all = node.children == 4, both = all && node.whole > 0;
    const int bits = clip(log2(cost * 32) - 32 * lvl - 64 - 160, -160, 1 << 14);
    const int race = both ? clip(abs(log2(sum) - log2(node.whole)), 0, 16) : 0;
    const auto &around = tp_race[lvl + 1];
    const bool known = around.whole > 0;
    const float so_far = around.sum + cost;
    const int trend = known ? clip(log2(so_far * 4 / float(around.child + 1)) - log2(around.whole), -32, 32) : 0;
    const float reached = known ? 16 * so_far / around.whole : 0;
    const int near = reached < 32 ? int(reached) : 32;
    *v++ = 0; *v++ = int16_t(bits); *v++ = int16_t(bits > 0 ? bits : 0); *v++ = int16_t(bits > 32 ? 4 * (bits - 32) : 0); *v++ = 0;
    *v++ = 16 * split; *v++ = 16 * both; *v++ = int16_t(16 * race); *v++ = int16_t(split ? 16 * race : 0); *v++ = 32 * (split && !both);
    *v++ = 32 * known; *v++ = int16_t(trend > 0 ? 4 * trend : 0); *v++ = int16_t(trend < 0 ? 4 * trend : 0); *v++ = int16_t(4 * near); *v++ = int16_t(near > 12 ? 4 * (near - 12) : 0);
    *v++ = int16_t(E.qidx >> 2);
    int32_t f[tp::feature_count]; int16_t density[tp::feature_count] = {};
    tp_features->block(sb_x(x), sb_y(y), n, f); tp::log_densities(f, density);
    for (unsigned i = 1; i < tp::feature_count; ++i) *v++ = int16_t(2 * density[i]);
    memcpy(of[1], of[0], sizeof of[0]);
    const auto apart = [&](int a, int b) { return all ? clip(abs(log2(node.child[a] + node.child[a ^ b], 128) - log2(node.child[3 - a] + node.child[(3 - a) ^ b], 128)), 0, 64) : 0; };
    pair(RECT_NODE + 2, apart(0, 1), apart(0, 2));
    const auto agree = [&](int a, int b) {   // quarters coded whole with the same mode
      if (!all || lvl < 2) return 0;
      const int one = bl_index(lvl - 1, x + (a & 1) * n / 2, y + (a >> 1) * n / 2), other = bl_index(lvl - 1, x + (b & 1) * n / 2, y + (b >> 1) * n / 2);
      return E.split[one] || E.split[other] || E.bl[one].ymode != E.bl[other].ymode ? 0 : 16;
    };
    pair(RECT_NODE + 4, agree(0, 1) + agree(2, 3), agree(0, 2) + agree(1, 3));
    if (!rect_steps_ready) sum_steps(x - sb_x(x), y - sb_y(y));
    int along[4], across[4];   // by quarter
    for (int i = 0; i < 4; ++i) {
      const int half = n >> 3, left = (sb_x(x) >> 2) + (i & 1) * half, top = (sb_y(y) >> 2) + (i >> 1) * half;
      const auto sum = [&](const int32_t (&of)[17][17]) { return of[top + half][left + half] - of[top][left + half] - of[top + half][left] + of[top][left]; };
      along[i] = sum(rect_steps[0]); across[i] = sum(rect_steps[1]);
    }
    const auto whole = [](int v) { return tp::log2_16(uint64_t(v)); };
    const int area = n * n, error = whole(sse_block(0, x, y, n) * 50 + area) - whole(area);
    of[0][RECT_ERROR] = of[1][RECT_ERROR] = int16_t(4 * (error < 160 ? error : 160));
    int ratio = whole(along[0] + along[1] + along[2] + along[3] + 1) - whole(across[0] + across[1] + across[2] + across[3] + 1);
    ratio = ratio < -32 ? -32 : ratio > 32 ? 32 : ratio;
    of[1][RECT_ALONG] = int16_t(ratio); of[0][RECT_ALONG] = int16_t(-ratio);
    of[1][RECT_ALONG + 1] = int16_t(ratio > 0 ? ratio : 0); of[0][RECT_ALONG + 1] = int16_t(ratio < 0 ? -ratio : 0);
    const auto uneven = [&](int b) {
      const auto busy = [&](int i) { return along[i] + across[i] + along[i ^ b] + across[i ^ b] + (area >> 2); };
      const int d = abs(whole(busy(0)) - whole(busy(3)));
      return d < 64 ? d : 64;
    };
    pair(RECT_ACTIVITY, uneven(1), uneven(2));
  }
  TINY_WASM_NOINLINE TINY_WASM_SIZE int forecast(const int8_t (&slope)[RECT_INPUTS], int constant, bool tall) const {   // sixteenths of an octave
    int e = 0;
    for (int i = 1; i < RECT_INPUTS; ++i) e += slope[i] * of[tall][i];
    return (e >> 6) + constant;
  }
  int saving(int kind, bool tall) const { return forecast(rect_yield[kind], rect_constant[0][kind], tall); }
  int work(int kind, bool tall) const { return forecast(rect_units[kind], rect_constant[1][kind], tall); }
};
// What the tile's trials bring against that expectation, in bytes and in work: one level per kind for all classes, which
// starts as if trials had already met an expectation of 32 / rect_lesson bytes.
static PricedTrial rect_trials[RECT_KINDS];
// The share of a predicted saving that counts.
#ifndef RECT_KEEP
#define RECT_KEEP 0.8f
#endif
static constexpr float rect_keep = RECT_KEEP;
#ifndef RECT_FLOOR
#define RECT_FLOOR 0.00002f
#endif
// Modelled time per counted unit beyond what more work on the squares takes, in 32nds (fit_trial_work.py).
static constexpr int8_t rect_extra[RECT_KINDS] = {11, 3, 4, 6, 7, -5};
static TINY_WASM_SIZE void reset_rect_trials(void) { for (auto &trial : rect_trials) trial.reset(1, 64); reset_further_trials(); }
#ifdef TP_RECT_LOG
static void print_rect_log(void);
#endif
// What a trial brought is known once the superblock is decided: nothing where a larger block won.
struct RectLesson { float forecast, saved; int units; uint8_t kind, lvl, x, y; };
static RectLesson rect_lessons[4 * (64 + 16 + 4)];
static int rect_lesson_count;
static TINY_WASM_SIZE void learn_rects(int x, int y) {
#ifdef TP_RECT_LOG
  print_rect_log();
#endif
  for (int i = 0; i < rect_lesson_count; ++i) {
    const RectLesson &l = rect_lessons[i];
    bool alive = true;
    for (int above = l.lvl + 1; above < 5; ++above) alive &= E.split[bl_index(above, x + l.x, y + l.y)] == 1;
    rect_trials[l.kind].learn(l.forecast * rect_lesson, alive ? l.saved * rect_lesson : 0, int64_t(l.units));
  }
  rect_lesson_count = 0; rect_steps_ready = false;
}
// The node's state before the first rectangle, back whenever one loses.
static NodeState rect_kept;
static TINY_WASM_NOINLINE TINY_WASM_SIZE float try_rect(int x, int y, int lvl, int kind, int split, float cost, bool &saved, int *outcome = nullptr) {   // outcome: as in rect_after
  const int idx = bl_index(lvl, x, y), parts = rect_parts(split);
  const uint64_t start = tp_work;
  if (lvl == 4) large_contexts();
  if (!saved) { rect_work(lvl == 4 ? 1650 : 21 + (4 << 2 * lvl)); rect_kept.copy(x, y, lvl, false); saved = true; }
  float J = E.lambda * sym_cost(E.mc.partition[part_ctx_dec(x, y, lvl)], rect_partition(split)) / 256.0f;
  int part = 0;
  for (; part < parts && J < cost; ++part) J += eval_rect(RectBlock(x, y, lvl, split, part), cost - J);
  if (outcome) *outcome = J < cost ? 2 : part == parts;
  if (J < cost) { cost = J; E.split[idx] = uint8_t(split); saved = false; }
  else { if (lvl == 4) rect_work(1650); rect_kept.copy(x, y, lvl, true); }
  ptag_uv = -1;
  tp_work += int64_t(tp_work - start) * rect_extra[kind] >> 5;
  return cost;
}
static TINY_WASM_NOINLINE TINY_WASM_SIZE float halves64(int x, int y, float cost) {
  PricedTrial &trial = rect_trials[RECT_KINDS - 1];
  const float bytes = cost / (8 * E.lambda), gain = halves64_forecast(x, y, bytes);
  static constexpr uint16_t work[8] = {64, 159, 191, 232, 261, 273, 295, 360};
  const float units = work[trial_class(tuning::three_price::log2_16(uint64_t(bytes * 8) + 1) / 16 - 4)] << 6;
  if (!trial.pays(gain * 64 * 0.65f / units, x, y, 4)) return cost;
  WK(sad_px, 2 * 64 * 64);
  int along = 1, across = 1;
  for (int r = 0; r < 64; ++r) for (int c = 0; c < 64; ++c) {
    const uint8_t *s = &E.src[0][y + r][x + c];
    if (c) along += abs(s[0] - s[-1]);
    if (r) across += abs(s[0] - s[-FW]);
  }
  const bool tall = tuning::three_price::log2_16(along) > tuning::three_price::log2_16(across);
  if (tall && ss_x > ss_y) return cost;   // 4:2:2 has no tall blocks
  const uint64_t start = tp_work;
  bool saved = false;
  const float after = try_rect(x, y, 4, RECT_KINDS - 1, WIDE_HALVES + tall, cost, saved);
  trial.learn(gain * rect_lesson, (cost - after) / (8 * E.lambda) * rect_lesson, int64_t(float((tp_work - start) >> 12) * 64 / units));
  return after;
}
#ifdef TP_RECT_LOG   // -DTP_RECT_LOG=1 -include stdio.h: every shape of every node, for fit_rect.py; the encode stays as it is
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>
static struct { int x, y, lvl; char text[640]; } rect_log[64 + 16 + 4];
static int rect_log_count;
static void log_rect(int x, int y, int lvl, float cost) {
  static char *shared = (char *)mmap(NULL, 640, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  const pid_t child = fork();
  if (!child) {
    RectInputs in(x, y, lvl, cost);
    const float bytes = 1 / (8 * E.lambda);
    char *to = shared + sprintf(shared, "TPR %d %.10f %.4f", lvl, tp_blocks.trial_price / 4294967296.0, cost * bytes);
    for (int tall = 0; tall < 2; ++tall) for (int i = tall ? RECT_NODE : 1; i < RECT_INPUTS; ++i) to += sprintf(to, " %d", in.of[tall][i]);
    for (int s = 0; s < 4; ++s) {   // saved, units, outcome
      bool saved = false; int outcome = 0; const uint64_t start = tp_work;
      if (lvl == 1 && s > 1) { to += sprintf(to, " 0 0 0"); continue; }
      const int8_t split = E.split[bl_index(lvl, x, y)];
      const float J = try_rect(x, y, lvl, s < 2 ? lvl - 1 : lvl + 1, WIDE_HALVES + s, cost, saved, &outcome);
      to += sprintf(to, " %.4f %.0f %d", (cost - J) * bytes, float(tp_work - start) / 4096, outcome);
      if (J < cost) { rect_kept.copy(x, y, lvl, true); E.split[bl_index(lvl, x, y)] = split; }
    }
    _exit(0);
  }
  waitpid(child, NULL, 0);
  auto &row = rect_log[rect_log_count++]; row.x = x; row.y = y; row.lvl = lvl; strcpy(row.text, shared);
}
static void print_rect_log(void) {   // last: whether the node is part of the superblock as coded
  for (int i = 0; i < rect_log_count; ++i) {
    bool alive = true;
    for (int above = rect_log[i].lvl + 1; above < 5; ++above) alive &= E.split[bl_index(above, rect_log[i].x, rect_log[i].y)] == 1;
    fprintf(stderr, "%s %d\n", rect_log[i].text, alive);
  }
  rect_log_count = 0;
}
#endif
static TINY_WASM_SIZE float decide_rect(int x, int y, int lvl, float cost) {
  if (cost >= 1e29f || !tp_blocks.active) return cost;
  if (lvl == 4) return halves64(x, y, cost);
#ifdef TP_RECT_LOG
  log_rect(x, y, lvl, cost);
#endif
  if (tp_race[lvl + 1].whole > 0 && tp_race[lvl + 1].sum + cost >= tp_race[lvl + 1].whole) return cost;   // the block around has won
  namespace tp = tuning::three_price;
  const int count = lvl == 1 ? 2 : 4;   // wide and tall halves, wide and tall quarters
  const auto kind_of = [&](int shape) { return shape < 2 ? lvl - 1 : lvl + 1; };
  const auto of = [](int sixteenths) { return tp::scale_exp2(int64_t(1) << 40, sixteenths) * (1.0f / float(int64_t(1) << 40)); };
  const float bytes = cost / (8 * E.lambda);
  // Few nodes promise more than this per unit, whatever their size: most need no closer look where work is dear.
  const float most = bytes * (64 * rect_keep / 80000);
  if (!rect_trials[kind_of(0)].pays(most, x, y, lvl) && !rect_trials[kind_of(count - 1)].pays(most, x, y, lvl)) return cost;
  RectInputs in(x, y, lvl, cost);
  rect_work(14);
  // Where work is nearly free its price no longer screens out trials that hardly pay: below this saving, as a share of the node's
  // cost for one unit per pixel, a trial is made at random only.
  const float floor = RECT_FLOOR * float(tuning::hash(tuning::BlockKey{uint32_t(frame_x(x)), uint32_t(frame_y(y)), uint32_t(lvl) + 32}, tuning::Knob::linear_work) >> 16) * (1 / 65536.0f);
  float gain[4] = {}, units[4], rate[4] = {};   // rate: with what the tile's trials taught
  for (int s = 0; s < count; ++s) if (!(s & 1) || ss_x <= ss_y) {   // 4:2:2 has no tall blocks
    gain[s] = bytes * of(in.saving(kind_of(s), s & 1)); units[s] = float(16 << 2 * lvl) * of(in.work(kind_of(s), s & 1));
    rate[s] = gain[s] / units[s] * rect_trials[kind_of(s)].yield();
  }
  bool saved = false;
  for (int tried = 0; tried < count; ++tried) {
    int s = 0;
    for (int i = 1; i < count; ++i) if (rate[i] > rate[s]) s = i;
    const int kind = kind_of(s);
    if (gain[s] * float(16 << 2 * lvl) <= floor * bytes * units[s] || !rect_trials[kind].pays(gain[s] * 64 * rect_keep / units[s], x, y, lvl)) break;
    const uint64_t start = tp_work;
    const float before = cost;
    int outcome = 0;
    cost = try_rect(x, y, lvl, kind, WIDE_HALVES + s, cost, saved, &outcome);
    rect_lessons[rect_lesson_count++] = {gain[s], (before - cost) / (8 * E.lambda), int(float((tp_work - start) >> 12) * 64 / units[s]), uint8_t(kind), uint8_t(lvl), uint8_t(sb_x(x)), uint8_t(sb_y(y))};
    rate[s] = 0;
    for (int i = 0; i < count; ++i) if (i != s) { const float left = rect_after[lvl - 1][(i ^ s) - 1][outcome]; gain[i] *= left; rate[i] *= left; }
  }
  return cost;
}
#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute pop
#endif
