#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute push(__attribute__((minsize, noinline)), apply_to = function)
#endif
// ================================================================ transform blocks with sides of different length (three-price build)
// Of the shapes in rect.inc, and the chroma of any block that subsampling makes tall. Plain scalar code.
enum { RECT_AREA = 512 };
// ---- transforms
static bool vertical_adst(int type) { return type == TX_ADST_DCT || type == TX_ADST_ADST; }
static bool horizontal_adst(int type) { return type == TX_DCT_ADST || type == TX_ADST_ADST; }
// The rounding of 4:4:4's luma is that of plain matrix products; subsampled chroma takes the fast transform.
static void lee4_side4(const v4 *x, v4 *X) { lee4_4(x, X); }
static void rect_forward(const float *res, int lw, int lh, int type, float *coef, bool fast) {   // 8 x an orthonormal transform
  static void (*const lee[4])(const v4 *, v4 *) = {lee4_side4, lee4_8, lee4_16, lee4_32};
  const int w = 1 << lw, h = 1 << lh, tw = lw - 2, th = lh - 2;
  WK(tx_px, w * h);
  if (type == TX_IDTX) { for (int r = 0; r < h; ++r) for (int c = 0; c < w; ++c) coef[c * h + r] = 8 * res[r * w + c]; return; }
  // One axis after the other, four lines at a time. Between them the lines are turned, so that both read along the vectors.
  float turned[RECT_AREA];
  const auto axis = [&](const float *from, int step, int n, int t, bool adst, bool pass, v4 *out) {
    if (!pass && fast && !adst) {
      v4 in[32];
      for (int i = 0; i < n; ++i) in[i] = *(const v4fu *)(from + i * step);
      lee[t](in, out);
      for (int k = 0; k < n; ++k) out[k] *= lee_scale[t][k];
      return;
    }
    const float *m = adst ? &admT[t][0][0] : &dctmT[t][0][0]; const int row = adst ? 16 : 32;
    for (int k = 0; k < n; ++k) {
      v4 sum = {};
      if (pass) sum = *(const v4fu *)(from + k * step);
      else for (int i = 0; i < n; ++i) sum += *(const v4fu *)(from + i * step) * m[i * row + k];
      out[k] = sum;
    }
  };
  v4 out[32];
  for (int r = 0; r < h; r += 4) {
    float lines[4 * 32];
    for (int c = 0; c < w; c += 4) {
      const float *a = res + r * w + c; v4fu *q = (v4fu *)(lines + 4 * c);
      TR4(*(const v4fu *)a, *(const v4fu *)(a + w), *(const v4fu *)(a + 2 * w), *(const v4fu *)(a + 3 * w), q[0], q[1], q[2], q[3])
    }
    axis(lines, 4, w, tw, horizontal_adst(type), type == TX_V_DCT, out);
    for (int k = 0; k < w; ++k) *(v4fu *)(turned + k * h + r) = out[k];
  }
  for (int k = 0; k < w; k += 4) {
    float lines[4 * 32];
    for (int r = 0; r < h; r += 4) {
      const float *a = turned + k * h + r; v4fu *q = (v4fu *)(lines + 4 * r);
      TR4(*(const v4fu *)a, *(const v4fu *)(a + h), *(const v4fu *)(a + 2 * h), *(const v4fu *)(a + 3 * h), q[0], q[1], q[2], q[3])
    }
    axis(lines, 4, h, th, vertical_adst(type), type == TX_H_DCT, out);
    for (int l = 0; l < h; l += 4) {
      float *to = coef + k * h + l;
      TR4(out[l] * 8, out[l + 1] * 8, out[l + 2] * 8, out[l + 3] * 8, *(v4fu *)to, *(v4fu *)(to + h), *(v4fu *)(to + 2 * h), *(v4fu *)(to + 3 * h))
    }
  }
}
static void rect_inverse_add(const int16_t *lev, int lw, int lh, int type, int dc_q, int ac_q, uint8_t *dst, int stride) {
  int32_t in[RECT_AREA];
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
  bool palettes() const { return lw > 2 && lh > 2; }   // tried; the format has them for 16x4 and 4x16 as well
  int cell() const { return rect_cell(lw, lh); }
  int longest() const { return lw > lh ? lw : lh; }
  // Width of the square luma transforms of a depth, 0 where there are none (quarters pass through halves first).
  int cut(int depth) const {
    const int n = (w < h ? w : h) >> (depth - 1 - quarter());
    return !depth || (quarter() && depth < 2) || n < 4 ? 0 : n;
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
  e.ft = !p && ((has_above(b.y) && is_smooth_mode(E.mi_ymode[(b.y >> 2) - 1][b.x >> 2])) || (has_left(b.x) && is_smooth_mode(E.mi_ymode[b.y >> 2][(b.x >> 2) - 1])));
  for (int i = 0; i < w; ++i) e.above[1 + i] = ha ? plane[y - 1][x + i] : hl ? plane[y][x - 1] : 127;
  for (int i = 0; i < h; ++i) e.left[1 + i] = hl ? plane[y + i][x - 1] : ha ? plane[y - 1][x] : 129;
  e.above[0] = e.left[0] = ha && hl ? plane[y - 1][x - 1] : ha ? plane[y - 1][x] : hl ? plane[y][x - 1] : 128;
  const int right = ((coded_w() - frame_x(SBX + (x - SBX) * (1 << b.sx))) >> b.sx) - w, below = ((coded_h() - frame_y(SBY + (y - SBY) * (1 << b.sy))) >> b.sy) - h;
  int more = ha && b.decoded(x + w, y - 1, cut) ? clampi(right, 0, w) : 0, down = hl && b.decoded(x - 1, y + h, cut) ? clampi(below, 0, h) : 0;
  for (int i = 0; i < h; ++i) e.above[1 + w + i] = i < more ? plane[y - 1][x + w + i] : e.above[w + more];
  for (int i = 0; i < w; ++i) e.left[1 + h + i] = i < down ? plane[y + h + i][x - 1] : e.left[h + down];
}
// ---- search
struct RectResidual { int16_t lev[RECT_AREA]; int eob, type; float cost; };
static int rect_sse(int p, const RectBlock &b, const uint8_t *pred) {
  WK(sad_px, b.w * b.h);
  return squared_error(p, b.x, b.y, b.w, pred, b.h);
}
// The best of the given transform types for a prediction: squared error plus lambda x bits.
// Work beside the counted kernels, in units (three_price_work.inc): per transform tried, per search for palettes, per trial
// for keeping the node. From modelled time against counted work of whole trials (28 tiles).
static void rect_work(int units) { tp_work += uint64_t(units) << 12; }
static void rect_code(int p, const RectBlock &b, const uint8_t *pred, int ymode, const int *types, int count, RectResidual &best) {
  float res[RECT_AREA], sse;
  const int ac = p ? E.uv_acq : E.acq;
  WK(cp, 1);
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; c += 4) {
    v4b s, q; memcpy(&s, &E.src[p][b.y + r][b.x + c], 4); memcpy(&q, pred + r * b.w + c, 4);
    *(v4fu *)(res + r * b.w + c) = __builtin_convertvector(s, v4) - __builtin_convertvector(q, v4);
  }
  sse = float(squared_error(p, b.x, b.y, b.w, pred, b.h));
  if (target.covers(p)) sse = target.error(p, b.x, b.y, b.w, pred, res, nullptr, b.h);
  const int skip_ctx = p ? 7 : 0;
  const float empty = sse + E.lambda * sym_cost(E.cc.txb_skip[tx_context(b.lw, b.lh)][skip_ctx], 1) / 256.0f;
  best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, b.w * b.h * 2);
  const float dead = (E.dcq < ac ? E.dcq : ac) * (1.0f - E.settings->qr);
  if (sse * 64 < dead * dead * 0.98f) return;
  best.cost = 1e30f;
  const float steps[2] = {float(E.dcq), float(ac)};
  for (int i = 0; i < count; ++i) {
    rect_work(16 + (b.w * b.h >> 2));
    float coef[RECT_AREA];
    int16_t lev[RECT_AREA];
    rect_forward(res, b.lw, b.lh, types[i], coef, b.sx);
    int eob = 0; float error = 0;
    const TxScan &s = tx_scan(b.lw, b.lh, types[i]);
    v4fu errors = {}; v4i any = {};
    for (int k = 0; k < b.w * b.h; k += 4) {
      v4fu step = {steps[1], steps[1], steps[1], steps[1]}; if (!k) step[0] = steps[0];
      const v4fu v = *(const v4fu *)(coef + k), a = v < 0 ? -v : v;
      const v4i l = __builtin_convertvector(a / step + E.settings->qr, v4i), z = v < 0 ? -l : l;
      const v4fu d = a - __builtin_convertvector(l, v4fu) * step; errors += d * d; any |= l;
      for (int i = 0; i < 4; ++i) lev[k + i] = int16_t(z[i]);
    }
    for (int i = 0; i < 4; ++i) error += errors[i];
    if (any[0] | any[1] | any[2] | any[3]) for (eob = b.w * b.h; !lev[s.pos[eob - 1]];) --eob;
    float weight = E.settings->rq;
    if (p && E.budget_floor) weight *= 1.0f + E.chroma_rate_increase;
    if (eob && weight > 0) coefficient_rate(lev, b.lw, b.lh, p > 0, types[i], eob, E.lambda * weight / 4, BLOCK_COUNT(rqe, b.x, b.y, b.lvl), coef, steps, error);   // 64 / 256
    sink_t k = {0, 0};
    code_coefficients(&k, p, b.lw, b.lh, lev, eob, types[i], ymode, skip_ctx, 0);
    const float cost = error / 64 + E.lambda * k.cost / 256.0f;
    if (cost < best.cost) { best.cost = cost; best.eob = eob; best.type = eob ? types[i] : TX_DCT; memcpy(best.lev, lev, b.w * b.h * sizeof *lev); }
  }
  if (best.eob && empty < best.cost) { best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, b.w * b.h * 2); }
}
static void rect_reconstruct(int p, const RectBlock &b, const uint8_t *pred, const RectResidual &r) {
  for (int i = 0; i < b.h; ++i) memcpy(&E.rec[p][b.y + i][b.x], pred + i * b.w, b.w);
  if (r.eob) rect_inverse_add(r.lev, b.lw, b.lh, r.type, E.dcq, p ? E.uv_acq : E.acq, &E.rec[p][b.y][b.x], FW);
  memcpy(b.levels(p), r.lev, b.w * b.h * sizeof *r.lev);
}

#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute pop
#endif
