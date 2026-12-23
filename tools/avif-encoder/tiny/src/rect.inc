#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute push(__attribute__((minsize, noinline)), apply_to = function)
#endif
// ================================================================ 16x8 and 8x16 blocks (three-price colour frames)
// A 16x16 node as two halves, one above the other (wide) or side by side (tall). Plain scalar code.
struct RectScan { uint8_t pos[128], base[128], br[128], near[5], end; };   // near: the neighbours contexts look at (the first three for ranges)
static RectScan rect_scans[2][3];                           // [tall][2D, V_DCT, H_DCT]; positions are column * height + row
static const RectScan &rect_scan(bool tall, int type) { return rect_scans[tall][type == TX_V_DCT ? 1 : type == TX_H_DCT ? 2 : 0]; }
static void init_rect(void) {
  if (rect_scans[0][0].pos[127]) return;
  for (int tall = 0; tall < 2; ++tall) {
    const int w = tall ? 8 : 16, h = 24 - w;
    int i = 0;
    for (int d = 0; d < w + h - 1; ++d) for (int k = 0; k <= d; ++k) {   // each diagonal starts on the shorter side's edge
      const int col = tall ? d - k : k, row = d - col;
      if (col >= w || row >= h) continue;
      const int along = tall ? row : col, across = tall ? col : row;
      RectScan &s = rect_scans[tall][0];
      s.pos[i] = uint8_t(col * h + row);
      s.base[i] = !i ? 0 : along < 2 ? (tall ? 11 : 16) : along + across < 4 && across < 2 ? 6 : 21;
      s.br[i] = !i ? 0 : row < 2 && col < 2 ? 7 : 14;
      ++i;
    }
    const uint8_t next = uint8_t(h + 4), two[5] = {1, next, uint8_t(next + 1), 2, uint8_t(2 * next)};
    memcpy(rect_scans[tall][0].near, two, 5);
    for (int across = 0; across < 2; ++across) {   // V_DCT by rows, H_DCT by columns
      RectScan &s = rect_scans[tall][1 + across];
      const int step = across ? next : 1, line = across ? h : w;
      const uint8_t near[5] = {1, next, uint8_t(2 * step), uint8_t(3 * step), uint8_t(4 * step)};
      memcpy(s.near, near, 5); s.end = 1;
      for (int c = 0; c < 128; ++c) {
        const int f = c / line, a = c % line;
        s.pos[c] = uint8_t(across ? f * h + a : a * h + f);
        s.base[c] = uint8_t(f > 1 ? 36 : 26 + 5 * f); s.br[c] = !c ? 0 : f ? 14 : 7;
      }
    }
  }
}
struct RectLevels {   // absolute levels with a margin of zeros
  uint8_t at[20 * 12 + 80] = {};
  const RectScan &s;
  int h;
  RectLevels(const RectScan &s, int h) : s(s), h(h) {}
  uint8_t *cell(int c) { return at + s.pos[c] / h * (h + 4) + s.pos[c] % h; }
  int base(int c) {
    if (!c && !s.end) return 0;
    return magnitude(cell(c)) + s.base[c];
  }
  int magnitude(const uint8_t *q) const {
    int m = 1;
    for (int d : s.near) m += q[d] > 3 ? 3 : q[d];
    m >>= 1;
    return m > 4 ? 4 : m;
  }
  int range(int c) {
    const uint8_t *q = cell(c);
    const int m = (q[s.near[0]] + q[s.near[1]] + q[s.near[2]] + 1) >> 1;
    return (m > 6 ? 6 : m) + s.br[c];
  }
  void set(int c, int level) { *cell(c) = uint8_t(level > 63 ? 63 : level); }
};
static int rect_last_context(int c) { return !c ? 0 : c <= 16 ? 1 : c <= 32 ? 2 : 3; }

static int rect_type_symbol(int type) { return line_type(type) ? type - 8 : type == TX_IDTX ? 0 : type == TX_DCT ? 1 : type == TX_ADST_ADST ? 4 : type == TX_ADST_DCT ? 5 : 6; }
static void rect_end(sink_t *k, int pt, int line, int eob) {
  CoefCtx &cc = E.cc;
  const int token = eob < 3 ? eob : 33 - __builtin_clz(eob - 1), bits = eob_bits[token], extra = eob - eob_start[token];
  S(k, cc.eob128[pt][line], token - 1, 8);
  if (bits) S(k, cc.eob_extra[2][pt][token - 3], extra >> (bits - 1) & 1, 2);
  for (int i = bits - 2; i >= 0; --i) BIT(k, extra >> i & 1);
}
// Codes or prices one 16x8 / 8x16 transform block; returns the context byte for its neighbours, as code_txb().
static int rect_txb(sink_t *k, int plane, bool tall, const int16_t *lev, int eob, int type, int ymode, int skip_ctx, int dcs_ctx) {
  CoefCtx &cc = E.cc;
  const int pt = plane > 0, h = tall ? 16 : 8;
  S(k, cc.txb_skip[2][skip_ctx], eob == 0, 2);
  if (!eob) return 0;
  WK(txb_coef, eob);
  if (!plane) S(k, E.mc.intra_ext_tx[1][1][ymode], rect_type_symbol(type), 7);
  const RectScan &s = rect_scan(tall, type);
  rect_end(k, pt, s.end, eob);
  RectLevels levels(s, h);
  for (int c = eob - 1; c >= 0; --c) {
    const int level = abs(lev[s.pos[c]]), low = level > 3 ? 3 : level;
    if (c == eob - 1) S(k, cc.base_eob[2][pt][rect_last_context(c)], low - 1, 3);
    else S(k, cc.base[2][pt][levels.base(c)], low, 4);
    if (level > 2) {
      cdf_t *cdf = cc.br[2][pt][levels.range(c)];
      if (!k->rc) WK(br, 1);
      for (int i = 0, r = level - 3; i < 4; ++i, r -= 3) { S(k, cdf, r > 3 ? 3 : r, 4); if (r < 3) break; }
    }
    levels.set(c, level);
  }
  int sum = 0;
  for (int c = 0; c < eob; ++c) {
    const int v = lev[s.pos[c]], level = abs(v);
    sum += level;
    if (!level) continue;
    if (!c) S(k, cc.dc_sign[pt][dcs_ctx], v < 0, 2); else BIT(k, v < 0);
    if (level > 14) write_golomb(k, level - 15);
  }
  return (sum > 7 ? 7 : sum) | (lev[0] < 0 ? 1 : lev[0] > 0 ? 2 : 0) << 3;
}
// Rate-distortion optimised levels, the counterpart of rdoq(): lowers levels and moves the end back where that pays.
static int rect_optimize(int16_t *lev, bool tall, int type, int pt, int eob, float lam, int tail_limit, const float *coef, const float *steps, float &error, int &rate) {
  CoefCtx &cc = E.cc;
  const RectScan &s = rect_scan(tall, type);
  RectLevels levels(s, tall ? 16 : 8);
  const auto end_cost = [&](int end) { sink_t k = {0, 0}; rect_end(&k, pt, s.end, end); return k.cost; };
  WK(rdoq_coef, eob);
  int total = 0, best_end = eob, best_rate = 0, nonzero = 0;
  float best = 0, tail = 0, best_tail = 0;
  const int whole = end_cost(eob);
  for (int c = eob - 1; c >= 0; --c) {
    const int pos = s.pos[c], last = c == eob - 1;
    int level = abs(lev[pos]);
    const cdf_t *base = last ? cc.base_eob[2][pt][rect_last_context(c)] : cc.base[2][pt][levels.base(c)];
    if (!level) { total += sym_cost(base, 0); continue; }
    const cdf_t *range = level > 2 ? cc.br[2][pt][levels.range(c)] : nullptr;
    const auto price = [&](int l) { return sym_cost(base, (l > 3 ? 3 : l) - last) + (l ? 256 : 0) + (l > 2 ? br_cost(range, l) : 0); };
    int bits = price(level);
    const float a = __builtin_fabsf(coef[pos]), step = steps[pos != 0];
    float off = a - level * step;
    const float more = step * (step + 2 * off);
    if (level > last && (level < 3 || more < lam * 2048)) {
      const int lower = price(level - 1);
      if (more + lam * (lower - bits) < 0) {
        error += more; off += step; bits = lower; --level;
        lev[pos] = int16_t(lev[pos] < 0 ? -level : level);
      }
    }
    if (level && nonzero && nonzero <= tail_limit) {
      const int low = level > 3 ? 3 : level;
      const int ending = sym_cost(cc.base_eob[2][pt][rect_last_context(c)], low - 1) - sym_cost(base, low);
      const int change = end_cost(c + 1) - whole - total + ending;
      if (tail + lam * change < best) { best = tail + lam * change; best_end = c + 1; best_tail = tail; best_rate = change; }
    }
    if (level) { tail += a * a - off * off; ++nonzero; }
    levels.set(c, level);
    total += bits;
  }
  for (int c = best_end; c < eob; ++c) lev[s.pos[c]] = 0;
  error += best_tail;
  rate = total + whole + best_rate;
  return best_end;
}

// ---- transforms
static bool vertical_adst(int type) { return type == TX_ADST_DCT || type == TX_ADST_ADST; }
static bool horizontal_adst(int type) { return type == TX_DCT_ADST || type == TX_ADST_ADST; }
static void rect_forward(const float *res, bool tall, int type, float *coef) {
  const int w = tall ? 8 : 16, h = 24 - w, tw = ilog2(w) - 2, th = ilog2(h) - 2;
  WK(tx_px, w * h);
  if (type == TX_IDTX) { for (int r = 0; r < h; ++r) for (int c = 0; c < w; ++c) coef[c * h + r] = 8 * res[r * w + c]; return; }
  const float *mh = horizontal_adst(type) ? &admT[tw][0][0] : &dctmT[tw][0][0], *mv = vertical_adst(type) ? &admT[th][0][0] : &dctmT[th][0][0];
  const int sh = horizontal_adst(type) ? 16 : 32, sv = vertical_adst(type) ? 16 : 32;
  float rows[128] = {}, columns[128] = {};   // row by row: after the horizontal pass, after both
  for (int r = 0; r < h; ++r) {
    if (type == TX_V_DCT) { memcpy(rows + r * w, res + r * w, w * sizeof(float)); continue; }
    for (int i = 0; i < w; ++i) for (int k = 0; k < w; ++k) rows[r * w + k] += res[r * w + i] * mh[i * sh + k];
  }
  if (type == TX_H_DCT) memcpy(columns, rows, w * h * sizeof(float));
  else for (int l = 0; l < h; ++l) for (int r = 0; r < h; ++r) for (int k = 0; k < w; ++k) columns[l * w + k] += rows[r * w + k] * mv[r * sv + l];
  for (int k = 0; k < w; ++k) for (int l = 0; l < h; ++l) coef[k * h + l] = 8 * columns[l * w + k];
}
static void rect_inverse_add(const int16_t *lev, bool tall, int type, int dc_q, int ac_q, uint8_t *dst, int stride) {   // as inv_txfm_add()
  const int w = tall ? 8 : 16, h = 24 - w, tw = ilog2(w) - 2, th = ilog2(h) - 2, groups = h >> 2;
  WK(itx_px, w * h);
  const bool id = type == TX_IDTX;
  const vf1d rows = id || type == TX_V_DCT ? v_iid_f[tw] : horizontal_adst(type) ? v_iadst_f[tw] : v_idct_f[tw];
  const vf1d columns = id || type == TX_H_DCT ? v_iid_f[th] : vertical_adst(type) ? v_iadst_f[th] : v_idct_f[th];
  v4i half[32 * 2], in[16], out[16];   // half[c * groups + g]: column c of rows 4g to 4g + 3
  for (int g = 0; g < groups; ++g) {
    for (int c = 0; c < w; ++c) {
      for (int i = 0; i < 4; ++i) {
        const int pos = c * h + 4 * g + i, m = (abs(lev[pos]) * (pos ? ac_q : dc_q)) & 0xffffff;
        in[c][i] = lev[pos] < 0 ? -m : m;
      }
      in[c] = (vclamp(in[c], -32768, 32767) * 2896 + 2048) >> 12;   // sides of 2:1 scale by 1 / sqrt 2
    }
    rows(in, out);
    for (int c = 0; c < w; ++c) half[c * groups + g] = vclamp((out[c] + 1) >> 1, -32768, 32767);
  }
  for (int c = 0; c < w; c += 4) {
    for (int r = 0; r < h; ++r) in[r] = (v4i){half[c * groups + (r >> 2)][r & 3], half[(c + 1) * groups + (r >> 2)][r & 3], half[(c + 2) * groups + (r >> 2)][r & 3], half[(c + 3) * groups + (r >> 2)][r & 3]};
    columns(in, out);
    for (int r = 0; r < h; ++r) add_row4(dst + r * stride + c, out[r]);
  }
}

// ---- one half and its prediction
struct RectBlock {
  int nx, ny;   // the node
  bool tall;
  int part, x, y, w, h;
  RectBlock(int nx, int ny, bool tall, int part) : nx(nx), ny(ny), tall(tall), part(part),
    x(nx + (tall ? 8 * part : 0)), y(ny + (tall ? 0 : 8 * part)), w(tall ? 8 : 16), h(tall ? 16 : 8) {}
  // Is the pixel decoded when the transform at 4x4 cell `cut` (raster order) of this half is predicted?
  bool decoded(int px, int py, int cut) const {
    if (frame_x(px) < 0 || frame_y(py) < 0 || frame_x(px) >= coded_w() || frame_y(py) >= coded_h()) return false;
    if (px >= nx && px < nx + 16 && py >= ny && py < ny + 16) {
      const int other = (tall ? px - nx : py - ny) >> 3;
      return other < part || (other == part && ((py - y) >> 2) * (w >> 2) + ((px - x) >> 2) < cut);
    }
    const int ix = sb_x(px), iy = sb_y(py);
    if (iy < 0 || iy >= 64) return iy < 0;
    if (ix < 0 || ix >= 64) return ix < 0;
    return morton(ix >> 2, iy >> 2) < morton(sb_x(nx) >> 2, sb_y(ny) >> 2);
  }
};
struct RectEdges { int above[34], left[34], ha, hl, smooth; };   // index 0: the corner
static void rect_edges(const RectBlock &b, int p, int x, int y, int w, int h, int cut, RectEdges &e) {
  const auto *plane = E.rec[p];
  const int ha = has_above(y), hl = has_left(x);
  e.ha = ha; e.hl = hl;
  e.smooth = !p && ((has_above(b.y) && is_smooth_mode(E.mi_ymode[(b.y >> 2) - 1][b.x >> 2])) || (has_left(b.x) && is_smooth_mode(E.mi_ymode[b.y >> 2][(b.x >> 2) - 1])));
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
static void rect_predict(const RectEdges &e, int w, int h, int mode, int ad, uint8_t *dst) {
  const int *A = e.above + 1, *L = e.left + 1;
  WK(pred, 1); WK(pred_px, w * h);
  const auto each = [&](auto &&value) { for (int r = 0; r < h; ++r) for (int c = 0; c < w; ++c) dst[r * w + c] = uint8_t(value(r, c)); };
  const uint8_t *wr = sm_w + h - 4, *wc = sm_w + w - 4;
  if (mode == DC_PRED) {
    int sum = 0, count = 0;
    if (e.ha) { for (int i = 0; i < w; ++i) sum += A[i]; count += w; }
    if (e.hl) { for (int i = 0; i < h; ++i) sum += L[i]; count += h; }
    memset(dst, count ? (sum + (count >> 1)) / count : 128, w * h);
  } else if (mode == PAETH_PRED) {
    const int tl = e.above[0];
    each([&](int r, int c) {
      const int base = A[c] + L[r] - tl, pl = abs(base - L[r]), pa = abs(base - A[c]), pt = abs(base - tl);
      return pl <= pa && pl <= pt ? L[r] : pa <= pt ? A[c] : tl;
    });
  } else if (mode == SMOOTH_PRED) {
    each([&](int r, int c) { return (wr[r] * A[c] + (256 - wr[r]) * L[h - 1] + wc[c] * L[r] + (256 - wc[c]) * A[w - 1] + 256) >> 9; });
  } else if (mode == SMOOTH_V_PRED) {
    each([&](int r, int c) { return (wr[r] * A[c] + (256 - wr[r]) * L[h - 1] + 128) >> 8; });
  } else if (mode == SMOOTH_H_PRED) {
    each([&](int r, int c) { return (wc[c] * L[r] + (256 - wc[c]) * A[w - 1] + 128) >> 8; });
  } else {
    const int angle = mode_angle[mode] + 3 * ad;
    if (angle == 90) { each([&](int, int c) { return A[c]; }); return; }
    if (angle == 180) { each([&](int r, int) { return L[r]; }); return; }
    WK(pred_dir_px, w * h);
    const bool above = angle < 180, left = angle > 90;
    if ((!above && !e.hl) || (!left && !e.ha)) { memset(dst, left ? (e.ha ? A[0] : 129) : (e.hl ? L[0] : 127), w * h); return; }
    int store[2][72]; const int *edge[2]; int up[2] = {0, 0};
    for (int side = 0; side < 2; ++side) {
      if (side ? !left : !above) continue;
      const int *src = side ? e.left : e.above;
      const int own = side ? h : w, count = own + (left && above ? 0 : w + h - own), delta = angle - (side ? 180 : 90);
      int *buf = store[side] + 2;
      memcpy(buf - 1, src, (w + h + 1) * sizeof(int));
      if (g_ief_on) {
        if (left && above && w + h >= 24) buf[-1] = (e.left[1] * 5 + e.above[0] * 6 + e.above[1] * 5 + 8) >> 4;
        const int strength = (side ? e.hl : e.ha) ? edge_strength((w + h) / 2, delta, e.smooth) : 0;
        if (strength) edge_filter(buf - 1, src, count + 1, strength);
        up[side] = edge_upsample((w + h) / 2, delta, e.smooth);
        if (up[side]) edge_up(buf, count, 255);
      }
      edge[side] = buf;
    }
    const int dx = angle < 90 ? dr_deriv[angle] : angle < 180 ? dr_deriv[180 - angle] : 0, dy = angle > 180 ? dr_deriv[270 - angle] : angle > 90 ? dr_deriv[angle - 90] : 0;
    const auto between = [](const int *p, int pos, int u) {   // pos: in 1/64 samples
      const int base = pos >> (6 - u), shift = ((pos * (1 << u)) & 63) >> 1;
      return (p[base] * (32 - shift) + p[base + 1] * shift + 16) >> 5;
    };
    if (!left) each([&](int r, int c) { const int pos = (r + 1) * dx + (c << 6), end = (w + h - 1) << up[0]; return (pos >> (6 - up[0])) >= end ? edge[0][end] : between(edge[0], pos, up[0]); });
    else if (!above) each([&](int r, int c) { const int pos = (c + 1) * dy + (r << 6), end = (w + h - 1) << up[1]; return (pos >> (6 - up[1])) >= end ? edge[1][end] : between(edge[1], pos, up[1]); });
    else each([&](int r, int c) {
      const int pos = (c << 6) - (r + 1) * dx;
      return pos >= -64 ? between(edge[0], pos, up[0]) : between(edge[1], (r << 6) - (c + 1) * dy, up[1]);
    });
  }
}

// ---- search
struct RectResidual { int16_t lev[128]; int eob, type; float cost; };
static int rect_sse(int p, const RectBlock &b, const uint8_t *pred) {
  WK(sad_px, b.w * b.h);
  int s = 0;
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) { const int d = E.src[p][b.y + r][b.x + c] - pred[r * b.w + c]; s += d * d; }
  return s;
}
// The best of the given transform types for a prediction: squared error plus lambda x bits.
static void rect_code(int p, const RectBlock &b, const uint8_t *pred, int ymode, const int *types, int count, RectResidual &best) {
  float res[128], sse;
  const int ac = p ? E.uv_acq : E.acq;
  WK(cp, 1);
  int whole = 0;
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) { const int d = E.src[p][b.y + r][b.x + c] - pred[r * b.w + c]; res[r * b.w + c] = float(d); whole += d * d; }
  sse = float(whole);
  if (target.weight > 0) sse = target.error(p, b.x, b.y, b.w, pred, res, nullptr, b.h);
  const int skip_ctx = p ? 7 : 0;
  const float empty = sse + E.lambda * sym_cost(E.cc.txb_skip[2][skip_ctx], 1) / 256.0f;
  best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, sizeof best.lev);
  const float dead = (E.dcq < ac ? E.dcq : ac) * (1.0f - E.settings->qr);
  if (sse * 64 < dead * dead * 0.98f) return;
  best.cost = 1e30f;
  const float steps[2] = {float(E.dcq), float(ac)};
  for (int i = 0; i < count; ++i) {
    float coef[128];
    int16_t lev[128];
    rect_forward(res, b.tall, types[i], coef);
    int eob = 0; float error = 0;
    const RectScan &s = rect_scan(b.tall, types[i]);
    for (int c = 0; c < 128; ++c) {
      const int pos = s.pos[c]; const float a = __builtin_fabsf(coef[pos]), step = steps[pos != 0];
      const int l = int(a / step + E.settings->qr);
      lev[pos] = int16_t(coef[pos] < 0 ? -l : l);
      const float d = a - l * step; error += d * d;
      if (l) eob = c + 1;
    }
    float weight = E.settings->rq;
    if (p && E.budget_floor) weight *= 1.0f + E.chroma_rate_increase;
    int rate = 0;
    if (eob && weight > 0) eob = rect_optimize(lev, b.tall, types[i], p > 0, eob, E.lambda * weight / 4, BLOCK_COUNT(rqe, b.x, b.y, 2), coef, steps, error, rate);   // 64 / 256
    sink_t k = {0, 0};
    rect_txb(&k, p, b.tall, lev, eob, types[i], ymode, skip_ctx, 0);
    const float cost = error / 64 + E.lambda * k.cost / 256.0f;
    if (cost < best.cost) { best.cost = cost; best.eob = eob; best.type = eob ? types[i] : TX_DCT; memcpy(best.lev, lev, sizeof lev); }
  }
  if (best.eob && empty < best.cost) { best.eob = 0; best.type = TX_DCT; best.cost = empty; memset(best.lev, 0, sizeof best.lev); }
}
static void rect_reconstruct(int p, const RectBlock &b, const uint8_t *pred, const RectResidual &r) {
  for (int i = 0; i < b.h; ++i) memcpy(&E.rec[p][b.y + i][b.x], pred + i * b.w, b.w);
  if (r.eob) rect_inverse_add(r.lev, b.tall, r.type, E.dcq, p ? E.uv_acq : E.acq, &E.rec[p][b.y][b.x], FW);
  memcpy(qcoef(p, b.nx, b.ny) + 128 * b.part, r.lev, sizeof r.lev);
}

// The mode syntax between the skip flag (and what follows it) and the coefficients, for search and writer.
static void rect_mode_info(sink_t *k, const uint8_t (*L)[MI], const uint8_t (*ymodes)[MI], uint8_t (*tx)[MI], const RectBlock &b, const blk_t &t) {
  const int x = b.x, y = b.y, x4 = x >> 2, y4 = y >> 2;
  const int above = has_above(y) ? ymodes[y4 - 1][x4] : DC_PRED, left = has_left(x) ? ymodes[y4][x4 - 1] : DC_PRED;
  S(k, E.mc.kf_y[intra_ctx[above]][intra_ctx[left]], t.ymode, 13);
  if (is_directional(t.ymode)) S(k, E.mc.angle_delta[t.ymode - 1], t.ad + 3, 7);
  if (!E.mono) {
    S(k, E.mc.uv[1][t.ymode], t.uvmode, 14);
    if (t.uvmode == UV_CFL) cfl_alpha_symbols(k, t.cfl_js, t.cfl_idx);
    if (is_directional(t.uvmode)) S(k, E.mc.angle_delta[t.uvmode - 1], t.uad + 3, 7);
  }
  palette_height = b.h;
  pal_info(k, L, x, y, b.w, &t);
  pal_maps(k, x, y, b.w, &t);
  palette_height = 0;
  if (g_txsel) {
    const int ctx = (has_above(y) && tx_above(tx[y4 - 1][x4]) >= b.w) + (has_left(x) && tx_left(tx[y4][x4 - 1]) >= b.h);
    S(k, E.mc.tx_size[1][ctx], t.txsp, 3);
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

// What the node already knows: the whole block and the 8x8 blocks under this half, where they were tried.
enum : uint8_t { rect_untried = 255 };
static int rect_sources(const RectBlock &b, const blk_t *(&from)[3]) {
  int count = 0;
  const auto add = [&](const blk_t &t) { if (t.ymode != rect_untried) from[count++] = &t; };
  for (int i = 0; i < 2; ++i) add(E.bl[bl_index(1, b.x + (b.tall ? 0 : 8 * i), b.y + (b.tall ? 8 * i : 0))]);
  add(E.bl[bl_index(2, b.nx, b.ny)]);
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
  WK(pal_fill_px, 128);
  for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) {
    int least = 1 << 30, q = 0;
    const int u = E.src[uv][b.y + r][b.x + c], v = uv ? E.src[2][b.y + r][b.x + c] : 0;
    for (int k = 0; k < m; ++k) { const int du = u - all[k].u, dv = uv ? v - all[k].v : 0, d = du * du + dv * dv; if (d < least) { least = d; q = k; } }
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
// Runs try_one(colours, count) for the whole block's palette, the two 8x8 blocks' together and, asked for, a search of its own.
template<typename Try> static void rect_palettes(int uv, const RectBlock &b, const blk_t *const *from, int count, float limit, Try &&try_one) {
  for (int i = 0; i < 2; ++i) {
    pal_sample_t cols[16] = {};
    const int children = count - (count && from[count - 1] == &E.bl[bl_index(2, b.nx, b.ny)]);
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
  uint8_t at[128];
  void keep(int uv, const RectBlock &b) { for (int r = 0; r < b.h; ++r) memcpy(at + r * b.w, &E.pm[uv][b.y + r][b.x], b.w); }
  void put(int uv, const RectBlock &b) const { for (int r = 0; r < b.h; ++r) memcpy(&E.pm[uv][b.y + r][b.x], at + r * b.w, b.w); }
};

static float rect_chroma(const RectBlock &b, blk_t &t, const blk_t *const *from, int count, float limit) {
  const float base = rect_mode_cost(b, t);   // plain DC chroma, already charged
  uint8_t dc[2][128], trial[2][128], best_pred[2][128];
  RectResidual own[2], best[2];
  static const int dct[1] = {TX_DCT};
  RectEdges e[2];
  float cost = 0; int sse_dc = 0;
  for (int p = 1; p < 3; ++p) {
    rect_edges(b, p, b.x, b.y, b.w, b.h, 0, e[p - 1]);
    rect_predict(e[p - 1], b.w, b.h, DC_PRED, 0, dc[p - 1]);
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
    int ac[128], sum = 0, xx = 0, alpha[2];
    for (int r = 0; r < b.h; ++r) for (int c = 0; c < b.w; ++c) sum += ac[r * b.w + c] = E.rec[0][b.y + r][b.x + c] << 3;
    for (int &v : ac) { v -= (sum + 64) >> 7; xx += v * v; }
    const int radius = dith(E.settings->cfr, b.x, b.y, 2);
    int sse_cfl = 0;
    for (int p = 1; p < 3; ++p) {
      int xy = 0;
      for (int i = 0; i < 128; ++i) xy += ac[i] * (E.src[p][b.y + i / b.w][b.x + i % b.w] - dc[p - 1][i]);
      const int fit = cfl_slope(xy, xx);
      int least = 1 << 30;
      for (int a = clampi(fit - radius, -16, 16); a <= clampi(fit + radius, -16, 16); ++a) {
        uint8_t pr[128];
        WK(cfl_px, 128);
        for (int i = 0; i < 128; ++i) pr[i] = uint8_t(clampi(dc[p - 1][i] + round_signed6(a * ac[i]), 0, 255));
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
    const int type[1] = {uv_txtype(turned->uvmode, 3)};
    for (int p = 0; p < 2; ++p) { rect_predict(e[p], b.w, b.h, turned->uvmode, turned->uad, trial[p]); rect_code(p + 1, b, trial[p], t.ymode, type, 1, own[p]); J += own[p].cost; }
    blk_t c = plain; c.uvmode = turned->uvmode; c.uad = turned->uad;
    offer(c, J);
  }
  if (cost > E.lambda * E.settings->pmin) {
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

// Luma cut into 8x8 (depth 1) or 4x4 (depth 2) transforms, each predicted from the ones before it.
struct RectCut { int16_t lev[128]; int eob[8], type[8]; uint8_t rec[128]; };
static float rect_cut(const RectBlock &b, const blk_t &t, float limit, RectCut &out) {
  float J = rect_mode_cost(b, t);
  const int n = 16 >> t.txsp, across = b.w / n;
  int state[8];
  for (int i = 0; i < 128 / (n * n); ++i) {
    if (J >= limit) return 1e30f;
    const int c = i % across, r = i / across, x = b.x + c * n, y = b.y + r * n;
    RectEdges e; uint8_t pr[64];
    int8_t cell = 0;
    // Cells before this transform in raster order of transforms: count whole transforms, then compare per cell.
    cell = int8_t(n == 4 ? i : b.tall ? 4 * r : 2 * c);
    rect_edges(b, 0, x, y, n, n, cell, e);
    rect_predict(e, n, n, t.ymode, t.ad, pr);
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
  blk_t &out = rect_blocks[rect_node(b.nx, b.ny)][b.part];
  blk_t best = {};
  WK(leaf, 1); WK(leaf_px, 128);
  const blk_t *from[3];
  const int count = rect_sources(b, from);
  RectEdges e;
  rect_edges(b, 0, b.x, b.y, b.w, b.h, 0, e);
  float cost = 1e30f;
  RectResidual residual, trial;
  uint8_t chosen[128], pr[128];
  bool cut_children = false;
  blk_t offered[4]; int offers = 0;
  for (int i = 0; i < count; ++i) {
    cut_children |= from[i]->txsp && from[i] != &E.bl[bl_index(2, b.nx, b.ny)];
    if (from[i]->pn[0]) continue;
    bool seen = false;
    for (int k = 0; k < offers; ++k) seen |= offered[k].ymode == from[i]->ymode && offered[k].ad == from[i]->ad;
    if (!seen) { offered[offers] = {}; offered[offers].ymode = from[i]->ymode; offered[offers++].ad = from[i]->ad; }
  }
  if (!offers) offered[offers++] = {};   // plain DC
  for (int i = 0; i < offers; ++i) {
    int types[4] = {TX_DCT}, n = 1;
    for (int k = 0; k < count; ++k) if (!from[k]->txsp && from[k]->eob[0]) {
      bool seen = false;
      for (int j = 0; j < n; ++j) seen |= types[j] == from[k]->txtype;
      if (!seen) types[n++] = from[k]->txtype;
    }
    rect_predict(e, b.w, b.h, offered[i].ymode, offered[i].ad, pr);
    const float mode_cost = rect_mode_cost(b, offered[i]);
    if (mode_cost >= cost) continue;
    rect_code(0, b, pr, offered[i].ymode, types, n, trial);
    if (trial.cost + mode_cost < cost) { cost = trial.cost + mode_cost; best = offered[i]; residual = trial; memcpy(chosen, pr, sizeof pr); }
  }
  bool cut = false;
  static RectCut cuts, tried;
  if (g_txsel && residual.eob) {
    const blk_t uncut = best;
    for (int depth = 1; depth <= (cut_children ? 2 : 1); ++depth) {
      blk_t t = uncut; t.txsp = uint8_t(depth);
      const float J = rect_cut(b, t, cost, tried);
      if (J < cost) { cost = J; best = t; cut = true; cuts = tried; }
    }
  }
  if (cost > E.lambda * E.settings->pmin) {
    RectMap map;
    rect_palettes(0, b, from, count, cost, [&](const pal_sample_t *cols, int m) {
      blk_t t = {}; t.pn[0] = uint8_t(m); memcpy(t.pc, cols, 8 * sizeof *cols);
      const float mode_cost = rect_mode_cost(b, t);
      if (mode_cost >= cost) return;
      palette_height = b.h; pal_pred(0, b.x, b.y, b.w, &t, pr); palette_height = 0;
      const int types[2] = {TX_DCT, TX_IDTX};
      rect_code(0, b, pr, DC_PRED, types, 2, trial);
      if (trial.cost + mode_cost < cost) { cost = trial.cost + mode_cost; best = t; residual = trial; memcpy(chosen, pr, sizeof pr); cut = false; map.keep(0, b); }
    });
    if (best.pn[0]) map.put(0, b);
  }
  if (cut) {
    for (int i = 0; i < (128 >> (8 - 2 * best.txsp)); ++i) { best.eob4[i] = int16_t(cuts.eob[i]); best.tt4[i] = uint8_t(cuts.type[i]); best.eob[0] |= int16_t(cuts.eob[i]); }
    memcpy(qcoef(0, b.nx, b.ny) + 128 * b.part, cuts.lev, sizeof cuts.lev);
    for (int r = 0; r < b.h; ++r) memcpy(&E.rec[0][b.y + r][b.x], cuts.rec + r * b.w, b.w);
  } else {
    best.eob[0] = int16_t(residual.eob); best.txtype = uint8_t(residual.type);
    rect_reconstruct(0, b, chosen, residual);
  }
  if (cost < limit && !E.mono) cost += rect_chroma(b, best, from, count, limit - cost);
  best.skip = !best.eob[0] && !best.eob[1] && !best.eob[2];
  out = best;
  rect_fill(E.mi_skip, b, best.skip); rect_fill(E.mi_ymode, b, best.ymode);
  rect_fill(E.mi_tx, b, best.txsp ? 16 >> best.txsp : b.tall ? TX_TALL : TX_WIDE); rect_fill(mi_lvl, b, b.tall ? LVL_TALL : LVL_WIDE);
  return cost;
}

// What a search of the node may overwrite.
struct NodeState {
  uint8_t rec[3][256], map[2][256], cells[4][16];
  int16_t levels[3][256];
  blk_t halves[2];
  void copy(int x, int y, bool restore) {
    const auto move = [&](void *kept, void *live, size_t n) { restore ? memcpy(live, kept, n) : memcpy(kept, live, n); };
    for (int p = 0; p < 3; ++p) {
      for (int r = 0; r < 16; ++r) move(rec[p] + 16 * r, &E.rec[p][y + r][x], 16);
      move(levels[p], qcoef(p, x, y), sizeof levels[p]);
    }
    for (int q = 0; q < 2; ++q) for (int r = 0; r < 16; ++r) move(map[q] + 16 * r, &E.pm[q][y + r][x], 16);
    uint8_t (*const live[4])[MI] = {E.mi_skip, E.mi_ymode, E.mi_tx, mi_lvl};
    for (int i = 0; i < 4; ++i) for (int r = 0; r < 4; ++r) move(cells[i] + 4 * r, &live[i][(y >> 2) + r][x >> 2], 4);
    move(halves, rect_blocks[rect_node(x, y)], sizeof halves);
  }
};
// Before the node's own search: nothing under it has been tried yet.
static void open_node(int x, int y) {
  for (int i = 0; i < 4; ++i) E.bl[bl_index(1, x + 8 * (i & 1), y + 8 * (i >> 1))].ymode = rect_untried;
  E.bl[bl_index(2, x, y)].ymode = rect_untried;
}
// Expected yield of the trial: by how much the luma changes along rows against columns (which also picks the direction)
// and by what the block costs so far; quarter octaves below 1 per byte of that cost, and the work per 8x8 block.
static constexpr uint8_t rect_yield[4][8] = {{51, 39, 29, 25, 23, 25, 28, 30}, {38, 44, 29, 24, 22, 24, 26, 28}, {38, 44, 28, 24, 22, 22, 24, 27}, {43, 39, 27, 20, 19, 20, 21, 24}};
static constexpr uint16_t rect_units[8] = {49, 132, 224, 400, 666, 1009, 1406, 2026};
static PricedTrial rect_trials[4][8];
static TINY_WASM_SIZE void reset_rect_trials(void) {
  for (int b = 0; b < 4; ++b) for (int c = 0; c < 8; ++c)
    rect_trials[b][c].reset(tuning::three_price::scale_exp2(1 << 20, -4 * rect_yield[b][c]) * (1.0f / (1 << 20)), 4 * rect_units[c]);
}
static float decide_rect(int x, int y, float cost) {
  init_rect();
  if (cost >= 1e29f || !tp_blocks.active) return cost;
  WK(sad_px, 256);
  int along = 1, across = 1;   // the sum of absolute steps in a row, in a column
  for (int r = 0; r < 16; ++r) for (int c = 0; c < 16; ++c) {
    const uint8_t *s = &E.src[0][y + r][x + c];
    if (c) along += abs(s[0] - s[-1]);
    if (r) across += abs(s[0] - (&E.src[0][y + r - 1][x + c])[0]);
  }
  const int ratio = tuning::three_price::log2_16(along) - tuning::three_price::log2_16(across);   // sixteenths of an octave
  const int tall = ratio > 0, band = abs(ratio) >> 2 > 3 ? 3 : abs(ratio) >> 2;
  const float whole = cost, bytes = cost / (8 * E.lambda);
  const int density = trial_class(tuning::three_price::log2_16(uint64_t(bytes * 8) + 1) / 16 - 3);   // octaves of bits per pixel
  PricedTrial &trial = rect_trials[band][density];
  if (!trial.pays(bytes * 0.5f, x, y, 2)) return cost;   // half of what a leaf-level trial saves lasts (PricedTrial)
  const uint64_t start = tp_work;
  const int idx = bl_index(2, x, y);
  static NodeState kept;
  kept.copy(x, y, false);
  float J = E.lambda * sym_cost(E.mc.partition[part_ctx_dec(x, y, 2)], 1 + tall) / 256.0f;
  for (int part = 0; part < 2 && J < cost; ++part) J += eval_rect(RectBlock(x, y, tall, part), cost - J);
  if (J < cost) { cost = J; E.split[idx] = uint8_t(2 + tall); }
  else kept.copy(x, y, true);
  ptag_uv = -1;
  trial.learn(bytes, (whole - cost) / (8 * E.lambda), start);
  return cost;
}
#if defined(__wasm__) && defined(__clang__) && !defined(TINY_BENCH_BUILD)
#pragma clang attribute pop
#endif
