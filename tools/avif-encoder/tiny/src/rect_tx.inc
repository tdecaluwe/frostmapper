#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute push(__attribute__((minsize, noinline)), apply_to = function)
#endif
// ================================================================ transform blocks with sides of different length (three-price build)
// Of the shapes in rect.inc, and the chroma of any block that subsampling makes tall. Plain scalar code.
enum { RECT_AREA = 2048 };
// Transforms with a side of 64 and one of 32, in whole64.inc: they load with the search.
static void rect_forward64(const float *res, int lw, int lh, float *coef);
static void rect_inverse64(const int16_t *lev, int lw, int lh, int dc_q, int ac_q, uint8_t *dst, int stride);
// ---- transforms
static bool vertical_adst(int type) { return type == TX_ADST_DCT || type == TX_ADST_ADST; }
static bool horizontal_adst(int type) { return type == TX_DCT_ADST || type == TX_ADST_ADST; }
// One axis of w x h values, four lanes at a time: the columns where they are, or then the rows, turned as coefficients are stored.
// `kind`: 0 DCT, 1 ADST, -1 as they are.
static void rect_pass(const float *from, int lw, int lh, int kind, bool rows, float *to) {
  const int w = 1 << lw, h = 1 << lh, n = rows ? w : h, t = (rows ? lw : lh) - 2, lanes = rows ? h : w;
  const bool fast = kind == 0 && t > 0;
  for (int r = 0; r < lanes; r += 4) {
    v4 in[32], out[32];
    if (rows) for (int c = 0; c < w; c += 4) {
      const v4fu *const a = (const v4fu *)(from + r * w + c); const int row = w >> 2;
      TR4(a[0], a[row], a[2 * row], a[3 * row], in[c], in[c + 1], in[c + 2], in[c + 3])
    } else for (int k = 0; k < h; ++k) in[k] = *(const v4fu *)(from + k * w + r);
    if (fast) (t == 1 ? lee4_8 : t == 2 ? lee4_16 : lee4_32)(in, out);
    for (int k = 0; k < n; ++k) {
      v4 sum = {};
      if (fast) sum = out[k] * lee_scale[t][k];
      else if (kind < 0) sum = in[k];
      else for (int i = 0; i < n; ++i) sum += in[i] * (kind ? admT[t][i & 15][k & 15] : dctmT[t][i][k]);
      *(v4fu *)(to + k * lanes + r) = rows ? sum * 8 : sum;
    }
  }
}
static void rect_forward(const float *res, int lw, int lh, int type, float *coef) {   // 8 x an orthonormal transform
  if (lw > 5 || lh > 5) { rect_forward64(res, lw, lh, coef); return; }
  float half[1024];
  WK(tx_px, 1 << (lw + lh));
  rect_pass(res, lw, lh, type == TX_IDTX || type == TX_H_DCT ? -1 : vertical_adst(type), false, half);
  rect_pass(half, lw, lh, type == TX_IDTX || type == TX_V_DCT ? -1 : horizontal_adst(type), true, coef);
}
static void rect_inverse_add(const int16_t *lev, int lw, int lh, int type, int dc_q, int ac_q, uint8_t *dst, int stride) {
  if (lw > 5 || lh > 5) { rect_inverse64(lev, lw, lh, dc_q, ac_q, dst, stride); return; }
  int32_t in[1024];
  for (int i = 0; i < 1 << (lw + lh); ++i) {
    in[i] = dequant_sparse_level(lev[i], i ? ac_q : dc_q, lw + lh > 8);
    if ((lw + lh) & 1) in[i] = (in[i] * 2896 + 2048) >> 12;   // sides of 2:1 scale by 1 / sqrt 2
  }
  inv_txfm_add(in, type, lw, 1 << lw, dst, stride, lh);
}

// ---- one block and its prediction
static int rect_parts(int split) { return split > TALL_HALVES ? 4 : 2; }
static int rect_partition(int split) { return split > TALL_HALVES ? split + 4 : split - 1; }   // PARTITION_HORZ, _VERT, _HORZ_4, _VERT_4
struct RectBlock {
  int nx, ny, lvl, split, part;   // the node, and which part of it; split 0: all
  int lw, lh, w, h, x, y;         // in a plane
  int sx = 0, sy = 0;             // its subsampling
  RectBlock(int nx, int ny, int lvl, int split, int part) : nx(nx), ny(ny), lvl(lvl), split(split), part(part) {
    const int c = split_cell(lvl, split);
    lw = c >> 3 & 7; lh = c & 7; w = 1 << lw; h = 1 << lh;
    x = nx + (tall() ? w * part : 0); y = ny + (tall() ? 0 : h * part);
  }
  RectBlock(int nx, int ny, int lvl) : nx(nx), ny(ny), lvl(lvl), split(0), part(0), lw(lvl + 2), lh(lvl + 2), w(4 << lvl), h(4 << lvl), x(nx), y(ny) {}
  // Where the chroma planes have fewer samples, sides of 4 share theirs with the block before: it comes with the second one.
  bool coloured() const { return !E.mono && has_chroma(x, y, w, h); }
  RectBlock chroma() const {
    RectBlock c = *this;
    c.sx = ss_x; c.sy = ss_y;
    c.lw = lw - ss_x > 2 ? lw - ss_x : 2; c.lh = lh - ss_y > 2 ? lh - ss_y : 2; c.w = 1 << c.lw; c.h = 1 << c.lh;
    c.x = plane_x(1, ss_x ? x & ~7 : x); c.y = plane_y(1, ss_y ? y & ~7 : y);
    return c;
  }
  bool tall() const { return split & 1; }
  bool quarter() const { return split > TALL_HALVES; }
  bool angles() const { return lw + lh > 5; }   // the format has angle offsets from 8x8 on
  bool inner = false;   // one of several transforms of a chroma block
  bool palettes() const { return lw > 2 && lh > 2 && longest() < 6; }   // tried; the format has them for 16x4 and 4x16 as well
  int cell() const { return rect_cell(lw, lh); }
  int tx_record(const blk_t &t) const { return with_smooth_chroma(t.txsp ? cut(t.txsp) : cell(), t); }
  int longest() const { return lw > lh ? lw : lh; }
  // Width of the square luma transforms of a depth, 0 where there are none (quarters pass through halves first).
  int cut(int depth) const {
    const int less = depth - 1 - quarter(), n = less < 0 ? 0 : (w < h ? w : h) >> less;
    return n < 4 ? 0 : n;
  }
  blk_t &record() const { return rect_block(x, y, cell()); }
  int16_t *levels(int p) const { return qcoef(p, nx, ny) + (x - plane_x(p, nx)) * h + (y - plane_y(p, ny)) * w; }
  // Is the plane's sample decoded when the transform at 4x4 cell `at` (raster order) of this part is predicted?
  bool decoded(int px, int py, int at) const {
    px = SBX + (px - SBX) * (1 << sx); py = SBY + (py - SBY) * (1 << sy);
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
  e.ft = smooth_neighbour(p, b.x, b.y);
  for (int i = 0; i < w; ++i) e.above[1 + i] = ha ? plane[y - 1][x + i] : hl ? plane[y][x - 1] : 127;
  for (int i = 0; i < h; ++i) e.left[1 + i] = hl ? plane[y + i][x - 1] : ha ? plane[y - 1][x] : 129;
  e.above[0] = e.left[0] = ha && hl ? plane[y - 1][x - 1] : ha ? plane[y - 1][x] : hl ? plane[y][x - 1] : 128;
  const int right = ((coded_w() - frame_x(SBX + (x - SBX) * (1 << b.sx))) >> b.sx) - w, below = ((coded_h() - frame_y(SBY + (y - SBY) * (1 << b.sy))) >> b.sy) - h;
  int more = ha && b.decoded(x + w, y - 1, cut) ? clampi(right, 0, w) : 0, down = hl && b.decoded(x - 1, y + h, cut) ? clampi(below, 0, h) : 0;
  for (int i = 0; i < h; ++i) e.above[1 + w + i] = i < more ? plane[y - 1][x + w + i] : e.above[w + more];
  for (int i = 0; i < w; ++i) e.left[1 + h + i] = i < down ? plane[y + h + i][x - 1] : e.left[h + down];
}
// ---- search
// Buffers fit the largest shape; most blocks are far smaller, so copies move only `area` of them.
struct RectResidual {
  int16_t lev[RECT_AREA]; int eob, type; float cost;
  void keep(const RectResidual &o, int area) { eob = o.eob; type = o.type; cost = o.cost; memcpy(lev, o.lev, area * sizeof *lev); }
};
static int rect_sse(int p, const RectBlock &b, const uint8_t *pred) {
  WK(sad_px, b.w * b.h);
  return squared_error(p, b.x, b.y, b.w, pred, b.h);
}
// The best of the given transform types for a prediction: squared error plus lambda x bits.
// Work beside the counted kernels, in units (three_price_work.inc): per transform tried, per search for palettes, per trial
// for keeping the node. From modelled time against counted work of whole trials (28 tiles).
static void rect_work(int units) { tp_work += uint64_t(units) << 12; }
// The bits before a block's levels: whether there are any, and their transform's type (see code_coefficients).
static TINY_WASM_SIZE int rect_head(int p, int lw, int lh, int eob, int type, int ymode, int skip_ctx) {
  sink_t k = {0, 0};
  const int least = lw < lh ? lw : lh;
  S(&k, E.cc.txb_skip[tx_context(lw, lh)][skip_ctx], eob == 0, 2);
  if (eob && !p && lw <= 4 && lh <= 4) {
    const int lines = least < 4 ? 2 : 0;
    const int symbol = line_type(type) ? type - 8 : type == TX_IDTX ? 0 : type == TX_DCT ? 1 : lines + (type == TX_ADST_ADST ? 2 : type == TX_ADST_DCT ? 3 : 4);
    S(&k, E.mc.intra_ext_tx[lines ? 1 : 2][least - 2][ymode], symbol, 5 + lines);
  }
  return k.cost;
}
static void rect_code(int p, const RectBlock &b, const uint8_t *pred, int ymode, const int *types, int count, RectResidual &best) {
  const float rival = take_rival();
  if (already_lost(rival)) { best.eob = 0; best.type = TX_DCT; best.cost = 1e30f; return; }
  float res[RECT_AREA], sse;
  const int ac = p ? E.uv_acq : E.acq;
  WK(cp, 1);
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; c += 4) {
    v4b s, q; memcpy(&s, &E.src[p][b.y + r][b.x + c], 4); memcpy(&q, pred + r * b.w + c, 4);
    *(v4fu *)(res + r * b.w + c) = __builtin_convertvector(s, v4) - __builtin_convertvector(q, v4);
  }
  sse = float(squared_error(p, b.x, b.y, b.w, pred, b.h));
  if (target.covers(p)) sse = target.error(p, b.x, b.y, b.w, pred, res, nullptr, b.h);
  const int skip_ctx = p ? b.inner ? 10 : 7 : 0, coded = b.w * b.h >> (b.longest() > 5);   // of 64 frequencies the lowest 32
  const float empty = sse + E.lambda * sym_cost(E.cc.txb_skip[tx_context(b.lw, b.lh)][skip_ctx], 1) / 256.0f;
  best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, b.w * b.h * 2);
  const float dead = (E.dcq < ac ? E.dcq : ac) * (1.0f - E.settings->qr);
  if (sse * 64 < dead * dead * 0.98f || residual_hopeless(p, b.lw, b.lh, sse, skip_ctx)) return;
  best.cost = 1e30f;
  const float steps[2] = {float(E.dcq), float(ac)};
  for (int i = 0; i < count; ++i) {
    rect_work(16 + (b.w * b.h >> 2));
    float coef[RECT_AREA];
    int16_t lev[RECT_AREA];
    rect_forward(res, b.lw, b.lh, types[i], coef);
    float error = 0;
    const TxScan &s = tx_scan(b.lw, b.lh, types[i]);
    // Levels and errors, and the end: the last place in the scan of any level.
    typedef uint16_t v4us __attribute__((vector_size(8), aligned(2)));
    typedef int16_t v4ss __attribute__((vector_size(8), aligned(2)));
    v4fu errors = {}, kept = {}, step = {steps[0], steps[1], steps[1], steps[1]}; v4i end = {};
    const float qr = E.settings->qr;
    for (int k = 0; k < coded; k += 4) {
      const v4fu v = *(const v4fu *)(coef + k), a = (v4fu)((v4i)v & 0x7fffffff);
      const v4i l = __builtin_convertvector(a / step + qr, v4i), sign = (v4i)v >> 31;
      const v4fu d = a - __builtin_convertvector(l, v4fu) * step; errors += d * d; kept += v * v;
      *(v4ss *)(lev + k) = __builtin_convertvector((l ^ sign) - sign, v4ss);
      const v4i place = __builtin_convertvector(*(const v4us *)(s.order + k), v4i) & (l != 0);
      end = place > end ? place : end;
      step = {steps[1], steps[1], steps[1], steps[1]};
    }
    int eob = 0;
    for (int i = 0; i < 4; ++i) { error += errors[i]; if (end[i] > eob) eob = end[i]; }
    if (b.longest() > 5) { const float lost = sse * 64 - (kept[0] + kept[1] + kept[2] + kept[3]); if (lost > 0) error += lost; }
    float weight = E.settings->rq;
    if (p && E.budget_floor) weight *= 1.0f + E.chroma_rate_increase;
    FinishOffer finish;   // of 64x32 only the lower 32x32 frequencies are coded
    if (eob && weight > 0) finish = FinishOffer(rival < best.cost ? rival : best.cost, sse, error / 64, lev, p, b.lw + b.lh - (b.longest() > 5), types[i], eob);
    if (!finish.pays(b.x, b.y, b.longest() > 4 ? 32 : 16)) continue;
    // The refinement returns the bits of the levels it leaves; only without it they are counted again.
    int rate = 0;
    const bool refined = eob && weight > 0;
    if (refined) rate = coefficient_rate(lev, b.lw, b.lh, p > 0, types[i], eob, E.lambda * weight / 4, BLOCK_COUNT(rqe, b.x, b.y, b.lvl), coef, steps, error);   // 64 / 256
    if (refined) rate += rect_head(p, b.lw, b.lh, eob, types[i], ymode, skip_ctx);
    else { sink_t k = {0, 0}; code_coefficients(&k, p, b.lw, b.lh, lev, eob, types[i], ymode, skip_ctx, 0); rate = k.cost; }
    const float cost = error / 64 + E.lambda * rate / 256.0f;
    finish.learn(cost);
    if (cost < best.cost) { best.cost = cost; best.eob = eob; best.type = eob ? types[i] : TX_DCT; memcpy(best.lev, lev, coded * sizeof *lev); }
  }
  if (best.eob && empty < best.cost) { best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, b.w * b.h * 2); }
}
static void rect_reconstruct(int p, const RectBlock &b, const uint8_t *pred, const int16_t *lev, int eob, int type) {
  for (int i = 0; i < b.h; ++i) memcpy(&E.rec[p][b.y + i][b.x], pred + i * b.w, b.w);
  if (eob) rect_inverse_add(lev, b.lw, b.lh, type, E.dcq, p ? E.uv_acq : E.acq, &E.rec[p][b.y][b.x], FW);
  memcpy(b.levels(p), lev, b.w * b.h * sizeof *lev);
}

#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute pop
#endif
