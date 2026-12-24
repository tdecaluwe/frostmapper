#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute push(__attribute__((minsize, noinline)), apply_to = function)
#endif
// ================================================================ blocks with sides of different length (three-price colour frames)
// See RectSplit. Plain scalar code.
enum { RECT_AREA = 2048 };
// ---- transforms
static bool vertical_adst(int type) { return type == TX_ADST_DCT || type == TX_ADST_ADST; }
static bool horizontal_adst(int type) { return type == TX_DCT_ADST || type == TX_ADST_ADST; }
// With a side of 64 the 32 lowest frequencies along it are kept: coef[k * min(h, 32) + l].
static void rect_forward64(const float *res, int lw, int lh, float *coef) {
  const int w = 1 << lw, h = 1 << lh, cw = w > 32 ? 32 : w, ch = h > 32 ? 32 : h;
  static float rows[64 * 32]; v4 in[64], out[64];
  constexpr float dc = 0.125f, ac = 0.1767767f;
  for (int r = 0; r < h; r += 4) {
    if (w == 64) {
      for (int i = 0; i < 64; ++i) in[i] = (v4){res[r * 64 + i], res[r * 64 + 64 + i], res[r * 64 + 128 + i], res[r * 64 + 192 + i]};
      lee4_64(in, out);
      for (int k = 0; k < 32; ++k) for (int j = 0; j < 4; ++j) rows[(r + j) * 32 + k] = out[k][j] * (k ? ac : dc);
    } else for (int j = r; j < r + 4; ++j) for (int k = 0; k < w; ++k) { float s = 0; for (int i = 0; i < w; ++i) s += res[j * w + i] * dctmT[lw - 2][i][k]; rows[j * cw + k] = s; }
  }
  for (int k = 0; k < cw; k += 4) {
    if (h == 64) {
      for (int r = 0; r < 64; ++r) in[r] = *(const v4fu *)(rows + r * cw + k);
      lee4_64(in, out);
      for (int l = 0; l < 32; ++l) out[l] = out[l] * (l ? ac : dc);
    } else for (int l = 0; l < h; ++l) { v4 s = {}; for (int r = 0; r < h; ++r) s = s + *(const v4fu *)(rows + r * cw + k) * dctmT[lh - 2][r][l]; out[l] = s; }
    for (int l = 0; l < ch; ++l) for (int j = 0; j < 4; ++j) coef[(k + j) * ch + l] = 8 * out[l][j];
  }
}
static void rect_forward(const float *res, int lw, int lh, int type, float *coef) {   // 8 x an orthonormal transform
  const int w = 1 << lw, h = 1 << lh, tw = lw - 2, th = lh - 2;
  WK(tx_px, w * h);
  if (lw > 5 || lh > 5) { rect_forward64(res, lw, lh, coef); return; }
  if (type == TX_IDTX) { for (int r = 0; r < h; ++r) for (int c = 0; c < w; ++c) coef[c * h + r] = 8 * res[r * w + c]; return; }
  const float *mh = horizontal_adst(type) ? &admT[tw][0][0] : &dctmT[tw][0][0], *mv = vertical_adst(type) ? &admT[th][0][0] : &dctmT[th][0][0];
  const int sh = horizontal_adst(type) ? 16 : 32, sv = vertical_adst(type) ? 16 : 32;
  float rows[RECT_AREA] = {}, columns[RECT_AREA] = {};   // row by row: after the horizontal pass, after both
  for (int r = 0; r < h; ++r) {
    if (type == TX_V_DCT) { memcpy(rows + r * w, res + r * w, w * sizeof(float)); continue; }
    for (int i = 0; i < w; ++i) for (int k = 0; k < w; k += 4) *(v4fu *)(rows + r * w + k) += res[r * w + i] * *(const v4fu *)(mh + i * sh + k);
  }
  if (type == TX_H_DCT) memcpy(columns, rows, w * h * sizeof(float));
  else for (int l = 0; l < h; ++l) for (int r = 0; r < h; ++r) for (int k = 0; k < w; k += 4) *(v4fu *)(columns + l * w + k) += *(v4fu *)(rows + r * w + k) * mv[r * sv + l];
  for (int k = 0; k < w; ++k) for (int l = 0; l < h; ++l) coef[k * h + l] = 8 * columns[l * w + k];
}
static void rect_inverse_add(const int16_t *lev, int lw, int lh, int type, int dc_q, int ac_q, uint8_t *dst, int stride) {   // as inv_txfm_add()
  const int w = 1 << lw, h = 1 << lh, tw = lw - 2, th = lh - 2, groups = h >> 2, cw = w > 32 ? 32 : w, ch = h > 32 ? 32 : h;
  const bool twice = (lw + lh) & 1;   // sides of 2:1 scale by 1 / sqrt 2
  const int large = lw + lh > 10 ? 2 : lw + lh > 8, shift = lw + lh < 6 ? 0 : lw + lh == 8 || lw + lh == 10 ? 2 : 1;
  WK(itx_px, w * h);
  const bool id = type == TX_IDTX;
  const vf1d rows = lw > 5 ? (vf1d)v_idct64 : id || type == TX_V_DCT ? v_iid_f[tw] : horizontal_adst(type) ? v_iadst_f[tw] : v_idct_f[tw];
  const vf1d columns = lh > 5 ? (vf1d)v_idct64 : id || type == TX_H_DCT ? v_iid_f[th] : vertical_adst(type) ? v_iadst_f[th] : v_idct_f[th];
  v4i half[RECT_AREA / 4] = {}, in[64] = {}, out[64];   // half[c * groups + g]: column c of rows 4g to 4g + 3
  for (int g = 0; g < ch >> 2; ++g) {
    for (int c = 0; c < cw; ++c) {
      for (int i = 0; i < 4; ++i) {
        const int pos = c * ch + 4 * g + i, m = ((abs(lev[pos]) * (pos ? ac_q : dc_q)) & 0xffffff) >> large;
        in[c][i] = lev[pos] < 0 ? -m : m;
      }
      in[c] = vclamp(in[c], -32768, 32767);
      if (twice) in[c] = (in[c] * 2896 + 2048) >> 12;
    }
    rows(in, out);
    for (int c = 0; c < w; ++c) half[c * groups + g] = vclamp((out[c] + (1 << shift >> 1)) >> shift, -32768, 32767);
  }
  for (int c = 0; c < w; c += 4) {
    for (int r = 0; r < h; ++r) in[r] = (v4i){half[c * groups + (r >> 2)][r & 3], half[(c + 1) * groups + (r >> 2)][r & 3], half[(c + 2) * groups + (r >> 2)][r & 3], half[(c + 3) * groups + (r >> 2)][r & 3]};
    columns(in, out);
    for (int r = 0; r < h; ++r) add_row4(dst + r * stride + c, out[r]);
  }
}

// ---- one block and its prediction
static int rect_parts(int split) { return split > TALL_HALVES ? 4 : 2; }
static int rect_partition(int split) { return split > TALL_HALVES ? split + 4 : split - 1; }   // PARTITION_HORZ, _VERT, _HORZ_4, _VERT_4
struct RectBlock {
  int nx, ny, lvl, split, part;   // the node, and which part of it
  int lw, lh, w, h, x, y;
  RectBlock(int nx, int ny, int lvl, int split, int part) : nx(nx), ny(ny), lvl(lvl), split(split), part(part) {
    const int c = split_cell(lvl, split);
    lw = c >> 3 & 7; lh = c & 7; w = 1 << lw; h = 1 << lh;
    x = nx + (tall() ? w * part : 0); y = ny + (tall() ? 0 : h * part);
  }
  bool tall() const { return split & 1; }
  bool quarter() const { return split > TALL_HALVES; }
  bool angles() const { return lw + lh > 5; }   // the format has angle offsets from 8x8 on
  bool inner = false;   // one of two transforms of a chroma block
  bool palettes() const { return longest() < 6 && lw > 2 && lh > 2; }   // tried; the format has them for 16x4 and 4x16 as well
  int cell() const { return rect_cell(lw, lh); }
  int longest() const { return lw > lh ? lw : lh; }
  // Width of the square luma transforms of a depth, 0 where there are none (quarters pass through halves first).
  int cut(int depth) const {
    if (depth < 1 + quarter()) return 0;
    const int n = (w < h ? w : h) >> (depth - 1 - quarter());
    return n < 4 ? 0 : n;
  }
  blk_t &record() const { return rect_block(x, y, cell()); }
  int16_t *levels(int p) const { return qcoef(p, nx, ny) + w * h * part; }
  // Is the pixel decoded when the transform at 4x4 cell `at` (raster order) of this part is predicted?
  bool decoded(int px, int py, int at) const {
    if (frame_x(px) < 0 || frame_y(py) < 0 || frame_x(px) >= coded_w() || frame_y(py) >= coded_h()) return false;
    const int n = 4 << lvl;
    if (px >= nx && px < nx + n && py >= ny && py < ny + n) {
      const int other = tall() ? (px - nx) >> lw : (py - ny) >> lh;
      return other < part || (other == part && ((py - y) >> 2) * (w >> 2) + ((px - x) >> 2) < at);
    }
    const int ix = sb_x(px), iy = sb_y(py);
    if (iy < 0 || iy >= 64) return iy < 0;
    if (ix < 0 || ix >= 64) return ix < 0;
    return morton(ix >> 2, iy >> 2) < morton(sb_x(nx) >> 2, sb_y(ny) >> 2);
  }
};
static void rect_edges(const RectBlock &b, int p, int x, int y, int w, int h, int cut, edges_t &e) {
  const auto *plane = E.rec[p];
  const int ha = has_above(y), hl = has_left(x);
  e.ha = ha; e.hl = hl; e.height = h; e.gen = ++g_egen; e.kept = nullptr;
  e.ft = !p && ((has_above(b.y) && is_smooth_mode(E.mi_ymode[(b.y >> 2) - 1][b.x >> 2])) || (has_left(b.x) && is_smooth_mode(E.mi_ymode[b.y >> 2][(b.x >> 2) - 1])));
  for (int i = 0; i < w; ++i) e.above[1 + i] = ha ? plane[y - 1][x + i] : hl ? plane[y][x - 1] : 127;
  for (int i = 0; i < h; ++i) e.left[1 + i] = hl ? plane[y + i][x - 1] : ha ? plane[y - 1][x] : 129;
  e.above[0] = e.left[0] = ha && hl ? plane[y - 1][x - 1] : ha ? plane[y - 1][x] : hl ? plane[y][x - 1] : 128;
  int more = ha && b.decoded(x + w, y - 1, cut) ? w : 0;
  if (more > coded_w() - frame_x(x) - w) more = coded_w() - frame_x(x) - w;
  for (int i = 0; i < h; ++i) e.above[1 + w + i] = i < more ? plane[y - 1][x + w + i] : e.above[w + (more > 0 ? (i < more ? i : more) : 0)];
  int down = hl && b.decoded(x - 1, y + h, cut) ? h : 0;
  if (down > coded_h() - frame_y(y) - h) down = coded_h() - frame_y(y) - h;
  for (int i = 0; i < w; ++i) e.left[1 + h + i] = i < down ? plane[y + h + i][x - 1] : e.left[h + (down > 0 ? (i < down ? i : down) : 0)];
}
// ---- search
struct RectResidual { int16_t lev[RECT_AREA]; int eob, type; float cost; };
static int rect_sse(int p, const RectBlock &b, const uint8_t *pred) {
  WK(sad_px, b.w * b.h);
  int s = 0;
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) { const int d = E.src[p][b.y + r][b.x + c] - pred[r * b.w + c]; s += d * d; }
  return s;
}
// The best of the given transform types for a prediction: squared error plus lambda x bits.
// Work beside the counted kernels, in units (three_price_work.inc): per transform tried, per search for palettes, per trial
// for keeping the node. From modelled time against counted work of whole trials (28 tiles).
static void rect_work(int units) { tp_work += uint64_t(units) << 12; }
static void rect_code(int p, const RectBlock &b, const uint8_t *pred, int ymode, const int *types, int count, RectResidual &best) {
  float res[RECT_AREA], sse;
  const int ac = p ? E.uv_acq : E.acq;
  WK(cp, 1);
  int whole = 0;
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) { const int d = E.src[p][b.y + r][b.x + c] - pred[r * b.w + c]; res[r * b.w + c] = float(d); whole += d * d; }
  sse = float(whole);
  if (target.weight > 0) sse = target.error(p, b.x, b.y, b.w, pred, res, nullptr, b.h);
  const int skip_ctx = p ? b.inner ? 10 : 7 : 0, coded = (b.w > 32 ? 32 : b.w) * (b.h > 32 ? 32 : b.h);
  const float empty = sse + E.lambda * sym_cost(E.cc.txb_skip[tx_context(b.lw, b.lh)][skip_ctx], 1) / 256.0f;
  best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, sizeof best.lev);
  const float dead = (E.dcq < ac ? E.dcq : ac) * (1.0f - E.settings->qr);
  if (sse * 64 < dead * dead * 0.98f) return;
  best.cost = 1e30f;
  const float steps[2] = {float(E.dcq), float(ac)};
  for (int i = 0; i < count; ++i) {
    rect_work(16 + (b.w * b.h >> 2));
    float coef[RECT_AREA];
    int16_t lev[RECT_AREA];
    rect_forward(res, b.lw, b.lh, types[i], coef);
    int eob = 0; float error = 0;
    const TxScan &s = tx_scan(b.lw, b.lh, types[i]);
    v4fu errors = {};
    float kept = 0;
    for (int k = 0; k < coded; k += 4) {
      if (b.longest() > 5) { const v4fu v = *(const v4fu *)(coef + k), s = v * v; kept += s[0] + s[1] + s[2] + s[3]; }
      v4fu step = {steps[1], steps[1], steps[1], steps[1]}; if (!k) step[0] = steps[0];
      const v4fu v = *(const v4fu *)(coef + k), a = v < 0 ? -v : v;
      const v4i l = __builtin_convertvector(a / step + E.settings->qr, v4i), z = v < 0 ? -l : l;
      const v4fu d = a - __builtin_convertvector(l, v4fu) * step; errors += d * d;
      for (int i = 0; i < 4; ++i) lev[k + i] = int16_t(z[i]);
    }
    for (int i = 0; i < 4; ++i) error += errors[i];
    if (b.longest() > 5) { const float lost = sse * 64 - kept; if (lost > 0) error += lost; }
    for (int c = coded; c-- && !eob;) if (lev[s.pos[c]]) eob = c + 1;
    float weight = E.settings->rq;
    if (p && E.budget_floor) weight *= 1.0f + E.chroma_rate_increase;
    if (eob && weight > 0) coefficient_rate(lev, b.lw, b.lh, p > 0, types[i], eob, E.lambda * weight / 4, BLOCK_COUNT(rqe, b.x, b.y, b.lvl), coef, steps, error);   // 64 / 256
    sink_t k = {0, 0};
    code_coefficients(&k, p, b.lw, b.lh, lev, eob, types[i], ymode, skip_ctx, 0);
    const float cost = error / 64 + E.lambda * k.cost / 256.0f;
    if (cost < best.cost) { best.cost = cost; best.eob = eob; best.type = eob ? types[i] : TX_DCT; memcpy(best.lev, lev, coded * sizeof *lev); }
  }
  if (best.eob && empty < best.cost) { best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, sizeof best.lev); }
}
static void rect_reconstruct(int p, const RectBlock &b, const uint8_t *pred, const RectResidual &r) {
  for (int i = 0; i < b.h; ++i) memcpy(&E.rec[p][b.y + i][b.x], pred + i * b.w, b.w);
  if (r.eob) rect_inverse_add(r.lev, b.lw, b.lh, r.type, E.dcq, p ? E.uv_acq : E.acq, &E.rec[p][b.y][b.x], FW);
  memcpy(b.levels(p), r.lev, b.w * b.h * sizeof *r.lev);
}

// The mode syntax between the skip flag (and what follows it) and the coefficients, for search and writer.
static void rect_mode_info(sink_t *k, const uint8_t (*L)[MI], const uint8_t (*ymodes)[MI], uint8_t (*tx)[MI], const RectBlock &b, const blk_t &t) {
  const int x = b.x, y = b.y, x4 = x >> 2, y4 = y >> 2;
  const int above = has_above(y) ? ymodes[y4 - 1][x4] : DC_PRED, left = has_left(x) ? ymodes[y4][x4 - 1] : DC_PRED;
  S(k, E.mc.kf_y[intra_ctx[above]][intra_ctx[left]], t.ymode, 13);
  if (is_directional(t.ymode) && b.angles()) S(k, E.mc.angle_delta[t.ymode - 1], t.ad + 3, 7);
  if (!E.mono) {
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
  const int cached = pal_cache(mi_lvl, b.x, b.y, uv, cache);
  recentre_palette(uv, b.x, b.y, b.w, cols, kept, cache, cached);
  return kept;
}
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
  const int m = ready ? best_palette(uv, b.x, b.y, b.w, limit, cols) : 0;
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
// Chroma of a half of a 64x64 block: two 32x32 transforms per plane, the second predicted from what the first left.
static float rect_chroma_large(const RectBlock &b, blk_t &t, const blk_t *const *from, int count) {
  const float base = rect_mode_cost(b, t);
  RectBlock s = b; s.inner = true; s.lw = s.lh = 5; s.w = s.h = 32;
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
        if (own.eob) rect_inverse_add(own.lev, 5, 5, TX_DCT, E.dcq, E.uv_acq, &E.rec[p][s.y][s.x], FW);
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
  if (b.lvl == 4) return rect_chroma_large(b, t, from, count);
  const float base = rect_mode_cost(b, t);   // plain DC chroma, already charged
  const int area = b.w * b.h;
  uint8_t dc[2][RECT_AREA], trial[2][RECT_AREA], best_pred[2][RECT_AREA];
  RectResidual own[2], best[2];
  static const int dct[1] = {TX_DCT};
  edges_t e[2];
  float cost = 0; int sse_dc = 0;
  for (int p = 1; p < 3; ++p) {
    rect_edges(b, p, b.x, b.y, b.w, b.h, 0, e[p - 1]);
    predict_e(&e[p - 1], b.w, DC_PRED, 0, dc[p - 1]);
    rect_code(p, b, dc[p - 1], t.ymode, dct, 1, best[p - 1]);
    cost += best[p - 1].cost; sse_dc += rect_sse(p, b, dc[p - 1]);
  }
  memcpy(best_pred, dc, sizeof dc);
  const blk_t plain = t;
  const bool empty = !best[0].eob && !best[1].eob;
  const auto offer = [&](const blk_t &c, float J) {
    J += rect_mode_cost(b, c) - base;
    if (J < cost) { cost = J; t = c; memcpy(best, own, sizeof own); memcpy(best_pred, trial, sizeof trial); return true; }
    return false;
  };
  bool cfl = false; const blk_t *turned = nullptr;
  for (int i = 0; i < count; ++i) { cfl |= from[i]->uvmode == UV_CFL; if (is_directional(from[i]->uvmode)) turned = from[i]; }
  if (cfl && (!empty || !E.settings->cs)) {   // chroma from luma
    int ac[RECT_AREA], sum = 0, xx = 0, alpha[2];
    for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) sum += ac[r * b.w + c] = E.rec[0][b.y + r][b.x + c] << 3;
    sum = (sum + area / 2) >> (b.lw + b.lh);
    for (int i = 0; i < area; ++i) { ac[i] -= sum; xx += ac[i] * ac[i]; }
    const int radius = dith(E.settings->cfr, b.x, b.y, b.lvl);
    int sse_cfl = 0;
    for (int p = 1; p < 3; ++p) {
      int xy = 0;
      for (int i = 0; i < area; ++i) xy += ac[i] * (E.src[p][b.y + i / b.w][b.x + i % b.w] - dc[p - 1][i]);
      const int fit = cfl_slope(xy, xx);
      int least = 1 << 30;
      for (int a = clampi(fit - radius, -16, 16); a <= clampi(fit + radius, -16, 16); ++a) {
        uint8_t pr[RECT_AREA];
        WK(cfl_px, area);
        for (int i = 0; i < area; ++i) pr[i] = uint8_t(clampi(dc[p - 1][i] + round_signed6(a * ac[i]), 0, 255));
        const int s = rect_sse(p, b, pr);
        if (s < least) { least = s; alpha[p - 1] = a; memcpy(trial[p - 1], pr, sizeof pr); }
      }
      sse_cfl += least;
    }
    if ((alpha[0] || alpha[1]) && !cfl_over_limit(sse_cfl, sse_dc, E.settings->cg)) {
      float J = 0;
      for (int p = 0; p < 2; ++p) { rect_code(p + 1, b, trial[p], t.ymode, dct, 1, own[p]); J += own[p].cost; }
      blk_t c = plain;
      const auto sign = [](int a) { return !a ? 0 : a < 0 ? 1 : 2; };
      c.uvmode = UV_CFL; c.cfl_js = uint8_t(sign(alpha[0]) * 3 + sign(alpha[1]) - 1);
      c.cfl_idx = uint8_t((alpha[0] ? abs(alpha[0]) - 1 : 0) << 4 | (alpha[1] ? abs(alpha[1]) - 1 : 0));
      offer(c, J);
    }
  }
  if (!empty && turned) {
    float J = 0;
    const int type[1] = {uv_txtype(turned->uvmode, b.longest())};
    const int8_t uad = b.angles() ? turned->uad : 0;
    for (int p = 0; p < 2; ++p) { predict_e(&e[p], b.w, turned->uvmode, uad, trial[p]); rect_code(p + 1, b, trial[p], t.ymode, type, 1, own[p]); J += own[p].cost; }
    blk_t c = plain; c.uvmode = turned->uvmode; c.uad = uad;
    offer(c, J);
  }
  FurtherOffer further;
  if (further.pays(FURTHER_CHROMA, b, cost, cost, limit)) {
    // The smooth modes would change the edge filter of angled chroma next to them.
    uint32_t todo = 1u << V_PRED | 1u << H_PRED | 0x1f8 | 1u << PAETH_PRED;
    if (turned && !turned->uad) todo &= ~(1u << turned->uvmode);
    blk_t c = plain;
    const float before = cost, J = rect_further_chroma(b, e, t.ymode, todo, 2, c.uvmode, own, trial, plain) - rect_mode_cost(b, c);
    offer(c, J);
    further.learn(cost < before ? cost : before);
  }
  if (b.palettes() && cost > E.lambda * E.settings->pmin) {
    RectMap map;
    rect_palettes(1, b, from, count, cost, [&](const pal_sample_t *cols, int m) {
      blk_t c = plain; c.uvmode = DC_PRED; c.pn[1] = uint8_t(m); memcpy(c.pc + 8, cols, 16 * sizeof *cols);
      if (rect_mode_cost(b, c) - base >= cost) return;
      float J = 0;
      palette_height = b.h;
      for (int p = 0; p < 2; ++p) pal_pred(p + 1, b.x, b.y, b.w, &c, trial[p]);
      palette_height = 0;
      for (int p = 0; p < 2; ++p) { rect_code(p + 1, b, trial[p], t.ymode, dct, 1, own[p]); J += own[p].cost; }
      if (offer(c, J)) map.keep(1, b);
    });
    if (t.pn[1]) map.put(1, b);
  }
  for (int p = 0; p < 2; ++p) { t.eob[p + 1] = int16_t(best[p].eob); rect_reconstruct(p + 1, b, best_pred[p], best[p]); }
  return cost;
}

// Luma cut into square transforms, each predicted from the ones before it.
struct RectCut { int16_t lev[RECT_AREA]; int eob[8], type[8]; uint8_t rec[RECT_AREA]; };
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
    rect_code(0, b, pr, offered[i].ymode, types, n, trial);
    if (trial.cost + mode_cost < cost) { cost = trial.cost + mode_cost; best = offered[i]; residual = trial; memcpy(chosen, pr, sizeof pr); }
    if (!offered[i].ad) l.modes |= 1u << offered[i].ymode;
    for (int j = 0; j < n; ++j) l.types |= 1u << types[j];
  }
  FurtherOffer further;
  if (further.pays(FURTHER_MODES, b, cost, cost, limit)) { rect_further_modes(b, e, l, 2); further.learn(cost); }
  if (b.longest() < 5 && further.pays(FURTHER_TYPES, b, cost, cost, limit)) { rect_further_types(b, l); further.learn(cost); }
  bool cut = false;
  static RectCut cuts, tried;
  if (g_txsel && residual.eob) {
    const blk_t uncut = best;
    for (int depth = 1; depth <= (cut_children || b.quarter() ? 2 : 1); ++depth) {
      if (!b.cut(depth)) continue;
      blk_t t = uncut; t.txsp = uint8_t(depth);
      const float J = rect_cut(b, t, cost, tried);
      if (J < cost) { cost = J; best = t; cut = true; cuts = tried; }
    }
  }
  if (b.palettes() && cost > E.lambda * E.settings->pmin) {
    RectMap map;
    rect_palettes(0, b, from, count, cost, [&](const pal_sample_t *cols, int m) {
      blk_t t = {}; t.pn[0] = uint8_t(m); memcpy(t.pc, cols, 8 * sizeof *cols);
      const float mode_cost = rect_mode_cost(b, t);
      if (mode_cost >= cost) return;
      palette_height = b.h; pal_pred(0, b.x, b.y, b.w, &t, pr); palette_height = 0;
      const int types[2] = {TX_DCT, TX_IDTX};
      rect_code(0, b, pr, DC_PRED, types, b.longest() < 5 ? 2 : 1, trial);
      if (trial.cost + mode_cost < cost) { cost = trial.cost + mode_cost; best = t; residual = trial; memcpy(chosen, pr, sizeof pr); cut = false; map.keep(0, b); }
    });
    if (best.pn[0]) map.put(0, b);
  }
  if (cut) {
    for (int i = 0; i < b.w * b.h / (b.cut(best.txsp) * b.cut(best.txsp)); ++i) { best.eob4[i] = int16_t(cuts.eob[i]); best.tt4[i] = uint8_t(cuts.type[i]); best.eob[0] |= int16_t(cuts.eob[i]); }
    memcpy(b.levels(0), cuts.lev, b.w * b.h * sizeof *cuts.lev);
    for (int r = 0; r < b.h; ++r) memcpy(&E.rec[0][b.y + r][b.x], cuts.rec + r * b.w, b.w);
  } else {
    best.eob[0] = int16_t(residual.eob); best.txtype = uint8_t(residual.type);
    rect_reconstruct(0, b, chosen, residual);
  }
  if (cost < limit && !E.mono) { const float luma = cost; cost += rect_chroma(b, best, from, count, limit - luma); }
  best.skip = !best.eob[0] && !best.eob[1] && !best.eob[2];
  out = best;
  rect_fill(E.mi_skip, b, best.skip); rect_fill(E.mi_ymode, b, best.ymode);
  rect_fill(E.mi_tx, b, best.txsp ? b.cut(best.txsp) : b.cell()); rect_fill(mi_lvl, b, b.cell());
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
      for (int r = 0; r < n; ++r) move(rec[p] + n * r, &E.rec[p][y + r][x], n);
      move(levels[p], qcoef(p, x, y), n * n * sizeof *levels[p]);
    }
    for (int q = 0; q < 2; ++q) for (int r = 0; r < n; ++r) move(map[q] + n * r, &E.pm[q][y + r][x], n);
    uint8_t (*const live[4])[MI] = {E.mi_skip, E.mi_ymode, E.mi_tx, mi_lvl};
    for (int i = 0; i < 4; ++i) for (int r = 0; r < m; ++r) move(cells[i] + m * r, &live[i][(y >> 2) + r][x >> 2], m);
    for (int r = 0; r < m; ++r) move(blocks + m * r, &rect_blocks[((sb_y(y) >> 2) + r) * 16 + (sb_x(x) >> 2)], m * sizeof *blocks);
  }
};
// Before the node's own search: nothing under it has been tried yet.
static void open_node(int x, int y, int lvl) {
  const int half = 2 << lvl;
  for (int i = 0; i < 4 && lvl > 1; ++i) E.bl[bl_index(lvl - 1, x + half * (i & 1), y + half * (i >> 1))].ymode = rect_untried;
  E.bl[bl_index(lvl, x, y)].ymode = rect_untried;
}
enum { RECT_KINDS = 6 };   // halves of 8x8, 16x16 and 32x32 nodes, quarters of 16x16 and 32x32, halves of 64x64 (its quarters bring nothing)
// Expected yield of a trial, in quarter octaves below 1 per byte of the node's cost so far: by shape and octaves of bits per
// pixel; added to it by how much the luma changes along rows against columns (which also picks the direction), and when
// some or all of the node is coded with palettes. The work per 8x8 block. Fitted on 82 tiles (q20 to 80).
static constexpr uint8_t rect_yield[RECT_KINDS][8] = {{25, 25, 25, 40, 30, 23, 21, 23}, {24, 24, 24, 16, 16, 19, 21, 25}, {19, 19, 19, 20, 23, 26, 32, 34}, {32, 32, 32, 37, 31, 29, 29, 37}, {32, 32, 32, 28, 29, 34, 39, 51}, {38, 20, 13, 13, 15, 18, 23, 39}};
static constexpr uint8_t rect_plain[4] = {5, 4, 3, 0}, rect_mapped[3] = {2, 0, 3};
static constexpr uint16_t rect_units[RECT_KINDS][8] = {{637, 637, 637, 1056, 1690, 2592, 3732, 5218}, {843, 843, 843, 1274, 1889, 2777, 3841, 5516}, {937, 937, 937, 1176, 1411, 1706, 2074, 2490}, {1163, 1163, 1163, 1125, 1634, 2378, 3324, 4499}, {940, 940, 940, 1139, 1520, 2052, 2566, 3102}, {60, 270, 330, 360, 365, 380, 440, 520}};
// What the tile's trials bring against that expectation, in bytes and in work: one level per kind for all classes, which
// starts as if trials had already met an expectation of 32 / rect_lesson bytes.
static PricedTrial rect_trials[RECT_KINDS];
// The share of a predicted saving that counts, the same for every shape, from size at equal work with .3, .45 and .65.
static constexpr float rect_keep = 0.65f;
// Modelled time per counted unit beyond what more work on the squares takes, in 32nds (fit_trial_work.py).
static constexpr uint8_t rect_extra[RECT_KINDS] = {13, 5, 5, 8, 9, 8};
static TINY_WASM_SIZE void reset_rect_trials(void) { for (auto &trial : rect_trials) trial.reset(1, 64); reset_further_trials(); }
// Against the larger blocks around: nothing lasts when the blocks inside one cost more than it already, half as much when
// they are about to.
static float rect_lasts(int lvl, float cost) {
  float sum = cost, done = 1, lasts = 64;
  for (int l = lvl + 1; l < 5; ++l) {
    const auto &race = tp_race[l];
    sum += race.sum; done = (float(race.child) + done) * 0.25f;   // of this block, what `sum` covers
    if (race.whole > 0 && sum >= race.whole) return 0;
    if (race.whole > 0 && sum > race.whole * done) lasts = 32;
  }
  return lasts;
}
static float decide_rect(int x, int y, int lvl, float cost) {
  if (cost >= 1e29f || !tp_blocks.active) return cost;
  const int n = 4 << lvl, idx = bl_index(lvl, x, y);
  int ratio = 0, band = -1, palettes = 0;   // the direction: known once some trial could pay
  bool saved = false;
  static NodeState kept;
  for (int thin = 0; thin < (lvl == 2 || lvl == 3 ? 2 : 1); ++thin) {   // halves, then quarters
    const int kind = lvl == 4 ? 5 : thin ? lvl + 1 : lvl - 1;
    PricedTrial &trial = rect_trials[kind];
    const float lasts = rect_lasts(lvl, cost);
    if (!lasts) break;
    const float whole = cost, bytes = cost / (8 * E.lambda);
    const int density = trial_class(tuning::three_price::log2_16(uint64_t(bytes * 8) + 1) / 16 + (lvl == 4 ? -4 : 1 - 2 * lvl));   // octaves of bits per pixel
    const float units = rect_units[kind][density] << 2 * (lvl - 1);
    int quarters = rect_yield[kind][density];
    const auto gain = [&] { return bytes * tuning::three_price::scale_exp2(1 << 20, -4 * quarters) * (1.0f / (1 << 20)); };
    const auto pays = [&] { return trial.pays(gain() * lasts * rect_keep / units, x, y, lvl); };
    if (band < 0) {
      if (!pays()) continue;   // even in the best case
      int count = 0;
      if (!E.split[idx]) palettes = E.bl[idx].pn[0] ? 2 : 0;
      else if (E.split[idx] == 1 && lvl > 1) {
        for (int i = 0; i < 4; ++i) { const int at = bl_index(lvl - 1, x + (i & 1) * n / 2, y + (i >> 1) * n / 2); count += !E.split[at] && E.bl[at].pn[0]; }
        palettes = !count ? 0 : count == 4 ? 2 : 1;
      }
      WK(sad_px, 2 * n * n);
      int along = 1, across = 1;   // the sum of absolute steps in a row, in a column
      for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c) {
        const uint8_t *s = &E.src[0][y + r][x + c];
        if (c) along += abs(s[0] - s[-1]);
        if (r) across += abs(s[0] - (&E.src[0][y + r - 1][x + c])[0]);
      }
      ratio = tuning::three_price::log2_16(along) - tuning::three_price::log2_16(across);   // sixteenths of an octave
      band = abs(ratio) >> 2 > 3 ? 3 : abs(ratio) >> 2;
    }
    quarters += rect_plain[band] + rect_mapped[palettes];
    if (!pays()) continue;
    const int split = WIDE_HALVES + (ratio > 0) + 2 * thin;
    const uint64_t start = tp_work;
    if (lvl == 4) large_contexts();
    if (!saved) { rect_work(21 + (n * n >> 2)); kept.copy(x, y, lvl, false); saved = true; }
    float J = E.lambda * sym_cost(E.mc.partition[part_ctx_dec(x, y, lvl)], rect_partition(split)) / 256.0f;
    for (int part = 0; part < rect_parts(split) && J < cost; ++part) J += eval_rect(RectBlock(x, y, lvl, split, part), cost - J);
    if (J < cost) { cost = J; E.split[idx] = uint8_t(split); saved = false; }
    else kept.copy(x, y, lvl, true);
    ptag_uv = -1;
    tp_work += (tp_work - start) * rect_extra[kind] >> 5;
    trial.learn(gain() * rect_lesson, (whole - cost) / (8 * E.lambda) * rect_lesson, int64_t(float((tp_work - start) >> 12) * 64 / units));
  }
  return cost;
}
#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute pop
#endif
