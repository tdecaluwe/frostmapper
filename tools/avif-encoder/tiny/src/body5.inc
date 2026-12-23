
// ================================================================ partition decision

static int part_ctx_dec(int x, int y, int lvl) {
  int x4 = x >> 2, y4 = y >> 2;
  int ab = y > 0 && mi_lvl[y4 - 1][x4] < lvl, lf = x > 0 && mi_lvl[y4][x4 - 1] < lvl;
  return (lvl - 1) * 4 + lf * 2 + ab;
}
static void set_lvl(int x, int y, int n, int lvl) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) mi_lvl[(y >> 2) + r][(x >> 2) + c] = lvl;
}

static uint8_t g_rc8[FH / 8][FW / 8], g_mn8[FH / 8][FW / 8], g_mx8[FH / 8][FW / 8];   // per 8x8 cell: ramp pixels, source luma min / max
static bool ramp_ready;

static bool coarse_cached_range(int x, int y, int n, int limit) {
  int mn = 255, mx = 0;
  // Partition blocks are aligned to their width. The ramp prepass
  // has already measured the extrema of each constituent 8x8 cell.
  const int width = n / 8;
  for (int r = y / 8; r < y / 8 + width; ++r)
    for (int c = x / 8; c < x / 8 + width; ++c) {
      if (g_mn8[r][c] < mn) mn = g_mn8[r][c];
      if (g_mx8[r][c] > mx) mx = g_mx8[r][c];
    }
  return mx - mn <= limit;
}

static bool coarse_scalar_range(int x, int y, int n, int limit) {
  int mn = 255, mx = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    int v = E.src[0][y + r][x + c];
    if (v < mn) mn = v;
    if (v > mx) mx = v;
  }
  return mx - mn <= limit;
}

static int coarse_ok(int x, int y, int n) {
  const int limit = E.settings->rng;
  const bool in_range = ramp_ready && n >= 8 ? coarse_cached_range(x, y, n, limit)
                                             : coarse_scalar_range(x, y, n, limit);
  if (in_range) return 1;
  int nu = pal_prep(0, x, y, n);
  return nu >= 2 && nu <= (g_lowcol || !E.settings->pnl ? E.settings->pnu : 10);   // pnl: the 16-value whole-block try only pays on palette-quantised tiles
}

// Stop gate (g_sge): a block whose smooth source areas would keep visible error in the unsplit result must be searched further:
// that error shows as plateaus and stray texture where nothing masks it. Textured areas keep the early stop.
static int stop_gate(int x, int y, int n) {
  if (E.settings->sge <= 0) return 0;
  int b = E.settings->sgb, bb = b * b;
  for (int by = 0; by < n; by += b) for (int bx = 0; bx < n; bx += b) {
    int mn = 255, mx = 0; long se = 0, s1 = 0, s2 = 0, es[3] = {0, 0, 0};
    for (int r = 0; r < b; r++) for (int c = 0; c < b; c++) {
      int v = E.src[0][y + by + r][x + bx + c]; mn = v < mn ? v : mn; mx = v > mx ? v : mx; s1 += v; s2 += v * v;
      for (int p = 0; p < 3; p++) { int d = E.src[p][y + by + r][x + bx + c] - E.rec[p][y + by + r][x + bx + c]; se += d * d; es[p] += d; }
    }
    if (mx - mn > E.settings->sgr) continue;
    float e = E.settings->sgd ? (float)(es[0] * es[0] + es[1] * es[1] + es[2] * es[2]) / bb : (float)se;
    float var = ((float)s2 - (float)s1 * s1 / bb) / bb;
    if (e > E.settings->sge * 3 * bb + E.settings->sgf * var * 3 * bb) return 1;
  }
  return 0;
}

static float activity(int x, int y, int n) {
#ifdef __wasm_simd128__
  if (n >= 8) return gradient_sums<false>(x, y, n) * 16 / (n * n);
#endif
  int s = 0;
  for (int r = 0; r < n - 1; r++) for (int c = 0; c < n - 1; c++) {
    int v = E.src[0][y + r][x + c];
    s += abs(E.src[0][y + r][x + c + 1] - v) + abs(E.src[0][y + r + 1][x + c] - v);
  }
  return s * 16 / (n * n);          // x16 fixed point mean gradient
}

#ifdef TINY_DEV
#include <time.h>
#include <stdio.h>

static int ncol(int x, int y, int n) {   // distinct RGB colours in a block (n <= 64)
  static uint32_t seen[4096]; int k = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) {
    uint32_t v = E.src[0][y + r][x + c] | E.src[1][y + r][x + c] << 8 | E.src[2][y + r][x + c] << 16, i;
    for (i = 0; i < (uint32_t)k && seen[i] != v; i++) ;
    if (i == (uint32_t)k && k < 4096) seen[k++] = v;
  }
  return k;
}
#endif
// ramp skip (ultra): a 16 px block whose source is mostly a gentle ramp (quiet 3x3 range <= 14 and 1 <= |dx| + |dy| <= 8) with enough range would band as one
// block, so its whole-block try is skipped and only its children are searched. g_rpk = ramp share per 256 px (0 = off), g_rpq = minimum range x 8 / quantiser step.
#ifndef __wasm_simd128__
static void ramp_prep() {
  static uint8_t mn[FH][FW], mx[FH][FW], rp[FH][FW];
  for (int r = 0; r < FH; r++) {                   // separable 3x3 min / max: rows (edges clamped)
    const uint8_t *s = E.src[0][r];
    mn[r][0] = s[0] < s[1] ? s[0] : s[1]; mx[r][0] = s[0] > s[1] ? s[0] : s[1];
    for (int c = 1; c < FW - 1; c++) { int a = s[c - 1], b = s[c], d = s[c + 1], lo = a < b ? a : b, hi = a > b ? a : b; mn[r][c] = (uint8_t)(lo < d ? lo : d); mx[r][c] = (uint8_t)(hi > d ? hi : d); }
    mn[r][FW - 1] = s[FW - 2] < s[FW - 1] ? s[FW - 2] : s[FW - 1]; mx[r][FW - 1] = s[FW - 2] > s[FW - 1] ? s[FW - 2] : s[FW - 1];
  }
  for (int r = 0; r < FH; r++) {
    const uint8_t *n0 = mn[r > 0 ? r - 1 : 0], *n1 = mn[r], *n2 = mn[r < FH - 1 ? r + 1 : FH - 1], *x0 = mx[r > 0 ? r - 1 : 0], *x1 = mx[r], *x2 = mx[r < FH - 1 ? r + 1 : FH - 1];
    const uint8_t *s = E.src[0][r], *u = E.src[0][r > 0 ? r - 1 : 0], *d = E.src[0][r < FH - 1 ? r + 1 : FH - 1];
    for (int c = 0; c < FW; c++) {
      int lo = n0[c] < n1[c] ? n0[c] : n1[c], hi = x0[c] > x1[c] ? x0[c] : x1[c]; lo = lo < n2[c] ? lo : n2[c]; hi = hi > x2[c] ? hi : x2[c];
      int c0 = c > 0 ? c - 1 : 0, c1 = c < FW - 1 ? c + 1 : FW - 1, g = abs(s[c1] - s[c0]) + abs(d[c] - u[c]);
      rp[r][c] = (uint8_t)((hi - lo <= 14) & (g >= 1) & (g <= 8));
    }
    if (!(r & 7)) for (int j = 0; j < FW / 8; j++) { g_rc8[r >> 3][j] = 0; g_mn8[r >> 3][j] = 255; g_mx8[r >> 3][j] = 0; }
    for (int j = 0; j < FW / 8; j++) {
      int a = 0, lo = g_mn8[r >> 3][j], hi = g_mx8[r >> 3][j];
      for (int c = 8 * j; c < 8 * j + 8; c++) { a += rp[r][c]; lo = s[c] < lo ? s[c] : lo; hi = s[c] > hi ? s[c] : hi; }
      g_rc8[r >> 3][j] += (uint8_t)a; g_mn8[r >> 3][j] = (uint8_t)lo; g_mx8[r >> 3][j] = (uint8_t)hi;
    }
  }
}
#else
struct RampWindow {
  v128_t centre, left, right;
};

static inline RampWindow ramp_window(const uint8_t *row, int x) {
  const v128_t centre = wasm_v128_load(row + x);
  // Replicate the first and last sample at the frame edges.
  const v128_t left = x ? wasm_v128_load(row + x - 1) :
      wasm_i8x16_shuffle(centre, centre, 0,0,1,2,3,4,5,6,7,8,9,10,11,12,13,14);
  const v128_t right = x + 16 < FW ? wasm_v128_load(row + x + 1) :
      wasm_i8x16_shuffle(centre, centre, 1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,15);
  return {centre, left, right};
}

static inline v128_t ramp_absdiff(v128_t a, v128_t b) {
  return wasm_i8x16_sub(wasm_u8x16_max(a, b), wasm_u8x16_min(a, b));
}

static inline v128_t ramp_fold_halves(v128_t values, bool minimum) {
  const auto reduce = [minimum](v128_t a, v128_t b) {
    return minimum ? wasm_u8x16_min(a, b) : wasm_u8x16_max(a, b);
  };
  values = reduce(values, wasm_i8x16_shuffle(values, values, 4,5,6,7,0,1,2,3,12,13,14,15,8,9,10,11));
  values = reduce(values, wasm_i8x16_shuffle(values, values, 2,3,0,1,6,7,4,5,10,11,8,9,14,15,12,13));
  return reduce(values, wasm_i8x16_shuffle(values, values, 1,0,3,2,5,4,7,6,9,8,11,10,13,12,15,14));
}

static void ramp_prep() {
  static_assert(FW % 16 == 0 && FH % 8 == 0);
  static uint8_t horizontal_min[FH][FW], horizontal_max[FH][FW];
  for (int y = 0; y < FH; ++y) for (int x = 0; x < FW; x += 16) {
    const auto window = ramp_window(E.src[0][y], x);
    const v128_t lo = wasm_u8x16_min(window.centre, wasm_u8x16_min(window.left, window.right));
    const v128_t hi = wasm_u8x16_max(window.centre, wasm_u8x16_max(window.left, window.right));
    wasm_v128_store(&horizontal_min[y][x], lo);
    wasm_v128_store(&horizontal_max[y][x], hi);
  }
  for (int y = 0; y < FH; y += 8) for (int x = 0; x < FW; x += 16) {
    int ramp_left = 0, ramp_right = 0;
    v128_t low = wasm_i8x16_splat(-1), high = wasm_i8x16_splat(0);
    for (int r = y; r < y + 8; ++r) {
      const int above = r > 0 ? r - 1 : r;
      const int below = r + 1 < FH ? r + 1 : r;
      const auto window = ramp_window(E.src[0][r], x);
      const v128_t lo = wasm_u8x16_min(wasm_v128_load(&horizontal_min[r][x]),
          wasm_u8x16_min(wasm_v128_load(&horizontal_min[above][x]), wasm_v128_load(&horizontal_min[below][x])));
      const v128_t hi = wasm_u8x16_max(wasm_v128_load(&horizontal_max[r][x]),
          wasm_u8x16_max(wasm_v128_load(&horizontal_max[above][x]), wasm_v128_load(&horizontal_max[below][x])));
      const v128_t delta_x = ramp_absdiff(window.left, window.right);
      const v128_t delta_y = ramp_absdiff(wasm_v128_load(&E.src[0][above][x]), wasm_v128_load(&E.src[0][below][x]));
      // Saturation preserves the 1–8 threshold even on the strongest edge.
      const v128_t gradient = wasm_u8x16_add_sat(delta_x, delta_y);
      const v128_t slope = wasm_v128_and(wasm_i8x16_ne(gradient, wasm_i8x16_splat(0)),
                                       wasm_u8x16_le(gradient, wasm_i8x16_splat(8)));
      const v128_t smooth = wasm_u8x16_le(wasm_i8x16_sub(hi, lo), wasm_i8x16_splat(14));
      const unsigned mask = wasm_i8x16_bitmask(wasm_v128_and(slope, smooth));
      ramp_left += __builtin_popcount(mask & 255);
      ramp_right += __builtin_popcount(mask >> 8);
      low = wasm_u8x16_min(low, window.centre);
      high = wasm_u8x16_max(high, window.centre);
    }
    const v128_t lo = ramp_fold_halves(low, true), hi = ramp_fold_halves(high, false);
    g_rc8[y / 8][x / 8] = uint8_t(ramp_left);
    g_rc8[y / 8][x / 8 + 1] = uint8_t(ramp_right);
    g_mn8[y / 8][x / 8] = wasm_u8x16_extract_lane(lo, 0);
    g_mn8[y / 8][x / 8 + 1] = wasm_u8x16_extract_lane(lo, 8);
    g_mx8[y / 8][x / 8] = wasm_u8x16_extract_lane(hi, 0);
    g_mx8[y / 8][x / 8 + 1] = wasm_u8x16_extract_lane(hi, 8);
  }
}
#endif

// Fine luma steps can favor four intra leaves over one palette.
static int lossless_ramp_split(int x, int y) {
  int fine = 0, sharp = 0;
  for (int r = 0; r < 7; r += 2) {
    for (int c = 0; c < 7; c += 2) {
      const int value = E.src[0][y + r][x + c];
      const int down = abs(value - E.src[0][y + r + 1][x + c]);
      const int right = abs(value - E.src[0][y + r][x + c + 1]);
      fine += (down > 0 && down <= 8) + (right > 0 && right <= 8);
      sharp += (down > 24) + (right > 24);
    }
  }
  return fine >= 12 && sharp <= 4;
}

static float decide(int x, int y, int lvl);
static uint32_t search_draw(int x, int y, int lvl);
#ifdef TINY_THREE_PRICE
// A block already coded as four 8x8 leaves, tried as one 16x16 block with four 8x8 luma transforms: chroma gets
// one 16x16 transform and the modes are sent once. This is the shape of a chroma-subsampled JPEG macroblock,
// whose chroma an 8x8 transform cannot follow. Leaves that share a non-directional mode predict the same way
// inside the larger block, so their luma stays as it is; otherwise it is coded again with the commonest such
// mode. Returns the cost. Luma and chroma reconstruction and coefficients, and the block, may be overwritten.
static float eval_merged(int x, int y, int lvl, float split_cost, float none_cost) {
  const float limit = split_cost - none_cost;
  const int n = 4 << lvl, h = n >> 1;
  const blk_t *leaf[4];
  int votes[13] = {0};
  float luma = 0;
  for (int i = 0; i < 4; ++i) {
    const int cx = x + (i & 1) * h, cy = y + (i >> 1) * h, at = (cy / h) * (FW / h) + cx / h;
    leaf[i] = &E.bl[lvl - 1][at];
    if (E.split[lvl - 1][at] || leaf[i]->pn[0]) return 1e30f;
    luma += leaf[i]->luma_cost;
    if (!is_directional(leaf[i]->ymode)) ++votes[leaf[i]->ymode];
  }
  int mode = DC_PRED;
  for (int m = 9; m < 13; ++m) if (votes[m] > votes[mode]) mode = m;
  if (!votes[mode]) return 1e30f;
  blk_t merged = {0};
  merged.ymode = mode; merged.txsp = 1; merged.uvmode = DC_PRED;
  float cost = E.lambda * mode_bits(x, y, n, &merged) * (1.0f / 256);
  const float offered = (limit - cost - luma) / (8 * E.lambda);
  if (offered <= 0) return 1e30f;
  bool same = true;
  for (int i = 0; i < 4; ++i) same = same && !leaf[i]->txsp && leaf[i]->ymode == mode;
  PricedTrial &trial = tp_merge_trial[!same];
  if (!trial.pays(offered, x, y, lvl)) return 1e30f;
  const uint64_t start = tp_work;
  // Chroma reconstruction is published only on a win. Palette search
  // can still write temporary indices, and recoding replaces the luma.
  static uint8_t recon[16 * 16];
  static int16_t levels[16 * 16];
  static uint8_t map[16 * 16];
  if (!same) {
    for (int r = 0; r < n; ++r) memcpy(&recon[r * n], &E.rec[0][y + r][x], n);
    memcpy(levels, qcoef(0, x, y), sizeof levels);
  }
  copy_palette_map(map, n, &E.pm[1][y][x], FW, n);
  blk_t *b = &E.bl[lvl][(y / n) * (FW / n) + (x / n)];
  const blk_t own = *b;
  for (int i = 0; i < 4; ++i) {
    const int cx = x + (i & 1) * h, cy = y + (i >> 1) * h;
    if (same) { cost += leaf[i]->luma_cost; merged.eob4[i] = leaf[i]->eob[0]; merged.tt4[i] = leaf[i]->txtype; }
    else if (cost < limit) {
      uint8_t pr[64]; int eob, type;
      if (mode == DC_PRED) predict_dc(0, cx, cy, h, pr);
      else predict(0, cx, cy, h, mode, 0, pr);
      cost += code_plane(0, cx, cy, h, pr, qcoef(0, cx, cy), &eob, &type, mode, 0, 0);
      merged.eob4[i] = eob; merged.tt4[i] = type;
    }
    merged.eob[0] |= merged.eob4[i];
  }
  if (cost < limit) {
    *b = merged;
    const ChromaCeiling ceiling = {cost, none_cost, split_cost};
    cost += eval_chroma(x, y, lvl, b, &ceiling);
    b->skip = b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0;
  }
  trial.learn(offered, (limit - cost) / (8 * E.lambda), start);
  if (cost + none_cost >= split_cost) {
    *b = own;
    copy_palette_map(&E.pm[1][y][x], FW, map, n, n);
    if (!same) {
      for (int r = 0; r < n; ++r) memcpy(&E.rec[0][y + r][x], &recon[r * n], n);
      memcpy(qcoef(0, x, y), levels, sizeof levels);
    }
  }
  return cost;
}
#endif
static size_t parent_coeff_bytes(const blk_t &parent, int plane, int n) {
  // The writer reads no coefficients for an empty lossy transform.
  // Lossless palette blocks derive each WHT's EOB from its stored levels.
  if (!E.lossless && !(plane == 0 && parent.txsp)) {
    if (!parent.eob[plane]) return 0;
  }
  return n * n * sizeof(int16_t);
}

static TINY_WASM_SIZE float decide_block(int x, int y, int lvl) {
  int n = 4 << lvl, idx = (y / n) * (FW / n) + (x / n);
#ifdef TINY_CPP_FEEDBACK
  bool floor_split_bought = false;
  const bool minimum_eight = E.budget_floor &&
      E.quality >= 54 && E.quality <= 66;
#endif
  int try_none;
  if (E.lossless) {
    try_none = lvl == 0 || pal_prep(0, x, y, n) > 0;
  } else {
    try_none = lvl <= E.settings->ml || lvl < (PH(ph_part) ? 2 : E.settings->cl) || coarse_ok(x, y, n);
    if (lvl == 3 && E.settings->a32 > 0 && !try_none && activity(x, y, n) <= E.settings->a32 * 16) try_none = 1;
#ifdef TINY_CPP_FEEDBACK
    if (!try_none && lvl == 3 && E.spare_parent_trials && !E.block_work_limited &&
        activity(x, y, n) <= 2 * E.acq) {
      const double area = n * n;
      const double trial_work = tuning::operation_work(24 * area, 3 * area, tuning::tile_work_mix);
      if (candidate_affordable(trial_work)) {
        --E.spare_parent_trials;
        try_none = 1;
      }
    }
#endif
    if (try_none && lvl >= E.settings->al && lvl > E.settings->ml && activity(x, y, n) > E.settings->a2 * 16) try_none = 0;
    if (E.settings->rpk > 0 && lvl == 2 && try_none && lvl > E.settings->ml) {   // ramp skip: no whole-block try on a ramp-heavy 16 px block
      int rc = 0, lo = 255, hi = 0;
      for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) { int cy = (y >> 3) + i, cx = (x >> 3) + j; rc += g_rc8[cy][cx]; lo = g_mn8[cy][cx] < lo ? g_mn8[cy][cx] : lo; hi = g_mx8[cy][cx] > hi ? g_mx8[cy][cx] : hi; }
      rc = rc * 256 / (n * n);
      if (rc >= E.settings->rpk && (hi - lo) * 8 >= E.settings->rpq * E.acq) try_none = 0;
    }
  }
#ifdef TINY_CPP_FEEDBACK
  if (minimum_eight && lvl == 1) try_none = 1;
#endif
#ifdef TINY_THREE_PRICE
  const uint64_t tp_eval_start = tp_work;
#endif
  float jn = try_none ? (E.lossless ? eval_ll(x, y, lvl) : eval_leaf(x, y, lvl)) : 1e30f;
#ifdef TINY_THREE_PRICE
  const int64_t tp_own_work = int64_t((tp_work - tp_eval_start) >> 12);
#endif
  const int bad_alpha_parent = try_none && alpha_constrained(0) &&
      alpha_endpoint_errors(x, y, n, &E.rec[0][y][x], FW);
#ifdef TINY_CPP_FEEDBACK
  if (minimum_eight && lvl == 1 && try_none) {
    const blk_t &parent = E.bl[lvl][idx];
    // When luma already has four separate transforms, preserve a
    // joint chroma palette or CfL predictor over the 8x8 block.
    if (!E.block_work_limited && (parent.pn[0] || parent.pn[1])) {
      // Reserve the scheduled share for the unvisited 8x8 cells in the
      // superblock. Only already-available work can buy the four children.
      const unsigned bx = (x & 63) / 8, by = (y & 63) / 8;
      unsigned order = 0;
      for (unsigned bit = 0; bit < 3; ++bit)
        order |= (((bx >> bit) & 1) | (((by >> bit) & 1) << 1)) << (2 * bit);
      const double reserve = E.superblock_work_allowance * (63 - order) / 64;
      const double trial_work = tuning::operation_work(1152, 640, tuning::tile_work_mix);
      if (measured_work(tuning::tile_work_mix) + reserve + trial_work <= E.block_work_deadline) {
        const int bits = mode_bits(x, y, n, &parent);
        constexpr int minimum_bits = 64;
        floor_split_bought = bits > minimum_bits * 256;
      }
    }
    // An 8x8 floor can preserve a shared chroma prediction. Give the
    // luma partition its own choice when the block has no chroma signal.
    bool neutral_chroma = E.mono;
    if (!E.mono && !parent.pn[1] &&
        !parent.eob[1] && !parent.eob[2] && parent.uvmode == DC_PRED) {
      neutral_chroma = true;
      for (int r = 0; r < n && neutral_chroma; ++r)
        for (int c = 0; c < n; ++c)
          if (E.src[1][y + r][x + c] != 128 || E.src[2][y + r][x + c] != 128) {
            neutral_chroma = false;
            break;
          }
    }
    if (!neutral_chroma && !floor_split_bought) {
      E.split[lvl][idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
  if (lvl == 0 || (lvl <= (E.lossless ? 0 : E.settings->ml) && !bad_alpha_parent)) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
#ifdef TINY_CPP_FEEDBACK
  if (lvl == 1 && try_none && !E.mono && E.block_work_limited && E.quality <= 44) {
    // After using the allocation, keep the 8x8 parent while preserving
    // its independently selected split transform.
    E.split[lvl][idx] = 0;
    set_lvl(x, y, n, lvl);
    return jn;
  }
#endif
  if (E.lossless && lvl == 1 && jn < 1e29f) {
    const int stop_for_tile = E.settings->llsf && !g_llsm;
    const int check_local_ramp = stop_for_tile && g_sample_depth > 8 && !E.aux &&
        jn >= 120 && !E.bl[lvl][idx].skip && lossless_ramp_split(x, y);
    bool try_palette_split = false;
#ifdef TINY_WIDE_LOSSLESS
    const blk_t *parent = &E.bl[lvl][idx];
    // A costly 8x8 palette can lose to four intra blocks, including 4x4 CfL.
    // Tiles with a small source palette rarely repay the extra search.
    try_palette_split = explicit_lossless_search && !E.aux && !E.mono && !g_lowcol &&
        jn >= 120 && !parent->skip && (parent->pn[0] || parent->pn[1]);
#endif
    if (!try_palette_split && (jn < E.settings->lls || (stop_for_tile && !check_local_ramp))) {
      E.split[lvl][idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
  // accurate skip block: stop. Not for palette blocks: a palette is accurate almost by construction but its colour map can
  // cost far more than the split (flat areas with a few stray pixels or faint lines: up to 2x the bytes at equal PSNR).
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
  if (!E.lossless && try_none && !bad_alpha_parent) { blk_t *bb = &E.bl[lvl][idx]; if (E.settings->et > 0 && bb->skip && E.last_sse <= E.settings->et && !bb->pn[0] && !bb->pn[1]) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; } }
#ifdef TINY_CPP_FEEDBACK
  const bool check_palette_rate = try_none && lvl == 2 && E.split_probe_share > 0 &&
      (E.bl[lvl][idx].pn[0] || E.bl[lvl][idx].pn[1]) &&
      dith(E.split_probe_share, x, y, lvl);
  auto child_search = ChildTransformSearch::Normal;
  const auto can_stop = [&](long sse, float cutoff_distance = 0, float unsplit_bpp = 0) {
    if (E.block_work_limited) {
      // Retain only the near-cutoff split when its parent is already
      // expensive. The reduced transform search still prices the children.
      if (lvl == 2 &&
          cutoff_distance <= 0.75f && unsplit_bpp >= 1.25f) {
        child_search = ChildTransformSearch::BestMode;
        return false;
      }
      return true;
    }
    // Check costly parents near the learned cutoff with one transform
    // mode per child. The fixed stop gate supplies no learned score.
    if (lvl == 2 && cutoff_distance <= E.split_score_margin && unsplit_bpp >= 1.25f) {
      child_search = ChildTransformSearch::BestMode;
      return false;
    }
    // Keep the partition and its child transform searches together if the
    // unsplit palette already costs roughly a bit per pixel.
    if (check_palette_rate && jn - sse >= E.lambda * n * n * 0.9f) {
      child_search = ChildTransformSearch::PolicyModes;
      return false;
    }
    return true;
  };
#endif
  const int block_local_stop = E.settings->sm == 2;
  const int photo_stop = !block_local_stop && PH(ph_part);
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
#ifdef TINY_THREE_PRICE
  // The learned score knows neither price and grows with lambda, so at high quality it stops blocks whose children
  // pay. Block-local options have the measured, priced split stop below and use only that.
  if (!(tp_blocks.active && block_local_stop))
#endif
  if (!E.lossless && try_none && !bad_alpha_parent && lvl == (photo_stop ? 1 : 2) &&
      (photo_stop ? E.settings->smp > -50 : E.settings->sm)) {
    int h = n >> 1; long se = 0, qx = 0; float qmu[4], mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h; long qs = 0; float m = 0;
      for (int r = 0; r < h; r++) for (int c = 0; c < h; c++) {
        int v = E.src[0][oy + r][ox + c]; m += v; var += (float)v * v;
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + c] - E.rec[p][oy + r][ox + c]; qs += d * d; }
      }
      qmu[i] = m / (h * h); mu += m; se += qs; qx = qs > qx ? qs : qx;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    float q = (float)E.acq * (1.0f / 8);
    float f[6] = {se / (q * q * n * n * 3 / 12.0f), (jn - se) / E.lambda / (n * n), activity(x, y, n), se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0, jn};
    static const float wm[7] = {5.9280f, -0.3580f, -0.4645f, 7.2614f, 3.6878f, 0.5922f, -8.4552f},   // fitted on map tiles
                       wp[7] = {-6.2368f, 1.8480f, -0.1794f, 3.5993f, 3.2912f, 0.1435f, -4.1278f};  // fitted on photo tiles
    const float *w = photo_stop ? wp : wm;
    float sc = w[6]; for (int i = 0; i < 6; i++) sc += w[i] * 0.6931f * flog2(1 + (f[i] < 0 ? -f[i] : f[i]));
    const float cutoff = photo_stop ? E.settings->smp :
                         !block_local_stop && g_lowcol ? E.settings->sml : E.settings->smt;
    if (sc < cutoff && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se, cutoff - sc, f[1])
#endif
    ) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  }
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
  if (!E.lossless && !photo_stop && try_none && !bad_alpha_parent && lvl >= 1 && lvl <= E.settings->spl && (lvl == 1 ? E.settings->sp8 : E.settings->sp) && (lvl != 2 || !E.settings->sm)) {     // good-enough block: do not search smaller partitions
    long se = 0;
    for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - E.rec[p][y + r][x + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    if ((float)se * 100.0f <= (lvl == 1 ? E.settings->sp8 : E.settings->sp) * q * q * (n * n) * 3 / 12.0f && (E.settings->spm <= 0 || E.last_sse <= E.settings->spm * q) && (E.settings->spa <= 0 || activity(x, y, n) <= E.settings->spa * 16) && (E.settings->spr <= 0 || lvl == 1 || jn - (float)se <= E.settings->spr * E.lambda * (n * n)) && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se)
#endif
    ) { E.split[lvl][idx] = 0; set_lvl(x, y, n, lvl); return jn; }
  }
  int pc = part_ctx_dec(x, y, lvl), nsym = lvl == 1 ? 4 : 10;
  sink_t k = {0, 0};
  S(&k, E.mc.partition[pc], 0, nsym);
  jn += E.lambda * k.cost / 256.0f;
#ifdef TINY_THREE_PRICE
  int64_t tp_split_model_saving = 0, tp_split_model_work = 0;
  bool tp_split_tally = false;
  int16_t tp_kind[tuning::three_price::feature_count] = {};
  // Measured split tiers (three_price.hpp): stop when rho x saving < mu x work; search the children with
  // one transform mode while the saving is within 2^split_cheap_octaves of that; else the full trial.
  if (tp_blocks.active && try_none && !E.lossless && lvl >= 1 && E.lambda > 0 && tp_own_work > 0) {
    namespace tp = tuning::three_price;
    const int64_t cost_q16 = int64_t(jn / (8 * E.lambda) * 65536.0f);
    const int64_t at = tp_blocks.price * tp::dither.q16[search_draw(x, y, lvl) >> (tuning::activation_bits - 6)] >> 16;
    int32_t f[tp::feature_count];
    tp_features.block(x, y, n, f);
    const int es = tp::split_log2(tp::split_saving_model, f, lvl, int(E.quality), cost_q16);
    const int ew = tp::split_log2(tp::split_work_model, f, lvl, int(E.quality), cost_q16);
    tp::SplitLoop::kind(f, tp_kind);
    int e = es - ew + TP_SPLIT_BIAS_SIXTEENTHS + tp_split_loop.correction(tp_kind);
    e = e < -24 * 16 ? -24 * 16 : e > 6 * 16 ? 6 * 16 : e;
    const int64_t share = tp::scale_exp2(65536, e);
    tp_split_model_saving = tp::scale_exp2(cost_q16, es);
    tp_split_model_work = tp::scale_exp2(tp_own_work, ew);
    tp_split_tally = cost_q16 < (int64_t(f[0]) << 17);   // a penalised unsplit (beyond 2 bytes per pixel) teaches nothing
    const int64_t priced_saving = tp_blocks.rho * ((cost_q16 * share) >> 16), priced_work = at * tp_own_work;
    // A split is tried with probability min(1, share / 2 %), whatever the price of work: when work is free
    // (mu <= 0) a positive price no longer screens out the splits the savings loop has learnt not to pay.
    // Relative to the block's own cost, so it holds for a 300-byte tile as for a 30 KB one (an absolute
    // byte floor dropped every split of the smallest tiles), and drawn per block (independent of the price
    // dither) so the expected work stays continuous in the saving.
    const uint32_t floor_draw = uint32_t((uint64_t(tuning::hash(tuning::BlockKey{uint32_t(x), uint32_t(y), uint32_t(lvl) + 16},
                                                                tuning::Knob::linear_work)) * 1310) >> 32);   // Q16, uniform in [0, 2 %)
    if (priced_saving < priced_work || share < int64_t(floor_draw)) {
      E.split[lvl][idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
    // Scale the comparison's saving side so a work premium can be negative.
    if ((priced_saving >> tp::split_cheap_octaves) < priced_work) child_search = ChildTransformSearch::CheapPartition;
  }
#endif
#ifdef TINY_CPP_FEEDBACK
  // Search a cheaper set of 8x8 children when a full split trial is
  // too expensive but the parent's cost can still repay a reduced trial.
  if (lvl == 2 && try_none && cheap_policy() &&
      E.split_work_price > 0 && E.lambda > 0) {
    const float full_trial_price = E.split_work_price * E.lambda * (n * n);
    if (jn < full_trial_price) {
      constexpr float cheap_trial_share = 0.25f;
      if (E.split_work_price > tuning::fast_color_trial_price && jn >= cheap_trial_share * full_trial_price) {
        child_search = ChildTransformSearch::CheapPartition;
      } else {
        E.split[lvl][idx] = 0;
        set_lvl(x, y, n, lvl);
        return jn;
      }
    }
  }
#endif
  // Children use lower levels in E.bl. Keep only the parent state
  // that those children can overwrite and the writer will consume.
  static uint8_t sr[5][3][64 * 64];
  static int16_t sq[5][3][64 * 64];
  static uint8_t spm[5][2][64 * 64];
#ifdef TINY_DEV
  const int planes = 3;   // Split diagnostics inspect all reconstructed planes.
#else
  const int planes = E.mono ? 1 : 3;
#endif
  const blk_t *parent = &E.bl[lvl][idx];
  // Wide lossless prediction uses the exact source as its reconstruction.
  const int save_recon = g_sample_depth == 8;
  if (try_none) {
    for (int p = 0; p < planes; p++) {
      if (save_recon)
        for (int r = 0; r < n; r++) memcpy(&sr[lvl][p][r * n], &E.rec[p][y + r][x], n);
      const size_t coeff_bytes = parent_coeff_bytes(*parent, p, n);
      if (coeff_bytes)
        memcpy(sq[lvl][p], qcoef(p, x, y), coeff_bytes);
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      copy_palette_map(spm[lvl][q], n, &E.pm[q][y][x], FW, n);
  }
  sink_t k2 = {0, 0};
  S(&k2, E.mc.partition[pc], 3, nsym);
  float js = E.lambda * k2.cost / 256.0f;
  int h = n >> 1;
  set_lvl(x, y, n, lvl - 1);   // children see neighbours at their own level; set by each child
#ifdef TINY_DEV
  struct timespec t0d, t1d; if (E.settings->slog) clock_gettime(CLOCK_MONOTONIC, &t0d);
#endif
#ifdef TINY_CPP_FEEDBACK
  const auto saved_transform_search = E.child_transform_search;
  if (child_search != ChildTransformSearch::Normal) E.child_transform_search = child_search;
#endif
#ifdef TINY_THREE_PRICE
  const uint64_t tp_split_start = tp_work;
#if TP_PARENT_RATE
  if (tp_blocks.active && lvl >= 2) {
    // Parent cost: the block's coded cost against its modelled reference rate, relative to the tile's
    // mean ratio so far, scales the reference rate (and so every option's saving) of its children.
    // A block not tried whole passes its own scale on.
    int64_t scale = lvl < 4 ? tp_blocks.rate_scale[lvl] : 65536;
    const double model = double(tp_blocks.r_model[lvl]) / 65536;
    if (try_none && jn < 1e29f && E.lambda > 0 && model > 1) {
      const double real = jn / (8.0 * E.lambda);
      tp_blocks.real_sum += real; tp_blocks.model_sum += model;
      const double rel = (real / model) / (tp_blocks.real_sum / tp_blocks.model_sum);
      const double k = rel < 0.5 ? 0.5 : rel > 2 ? 2 : rel;
      scale = int64_t(k * 65536);
    }
    tp_blocks.rate_scale[lvl - 1] = scale;
  }
#endif
#endif
  for (int i = 0; i < 4; i++) {
#ifndef TINY_DEV
    // The undecided children can only add rate and distortion. The existing
    // rollback below restores the parent if the split has already lost.
    if (try_none && !bad_alpha_parent && E.lambda >= 0 && js >= jn) break;
#endif
    js += decide(x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
  }
#ifdef TINY_CPP_FEEDBACK
  E.child_transform_search = saved_transform_search;
#endif
#ifdef TINY_THREE_PRICE
  if (tp_split_tally) {
    const float gain = jn - js;
    tp_split_loop.tally(tp_kind, gain > 0 ? int64_t(gain / (8 * E.lambda) * 65536.0f) : 0, tp_split_model_saving,
                        int64_t((tp_work - tp_split_start) >> 12), tp_split_model_work);
  }
#endif
#ifdef TP_SPLIT_LOG
  if (tp_blocks.active && try_none && !E.lossless && lvl >= 1 && E.lambda > 0) {   // calibration: features, cost, outcome
    int32_t f[tuning::three_price::feature_count];
    tp_features.block(x, y, n, f);
    fprintf(stderr, "TPS %d %d %d %d %.3f %.3f %lld %lld", int(E.quality), lvl, x, y, jn / (8 * E.lambda), js >= 1e29f ? -1.0f : js / (8 * E.lambda),
            (long long)tp_own_work, (long long)((tp_work - tp_split_start) >> 12));
    for (unsigned i = 0; i < tuning::three_price::feature_count; ++i) fprintf(stderr, " %d", f[i]);
    fprintf(stderr, "\n");
  }
#endif
#ifdef TINY_DEV
  if (E.settings->slog && try_none) {   // split-decision features vs outcome (dev only)
    clock_gettime(CLOCK_MONOTONIC, &t1d);
    long se = 0; for (int p = 0; p < 3; p++) for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int d = E.src[p][y + r][x + c] - sr[lvl][p][r * n + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    int nc = ncol(x, y, n), qm = 0, qs = 0; long qse[4] = {0}; float qmu[4] = {0}, mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h, c = ncol(ox, oy, h); qm = c > qm ? c : qm; qs += c;
      for (int r = 0; r < h; r++) for (int cc = 0; cc < h; cc++) {
        int v = E.src[0][oy + r][ox + cc]; qmu[i] += v; mu += v; var += (float)v * v;
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + cc] - sr[lvl][p][(oy - y + r) * n + ox - x + cc]; qse[i] += d * d; }
      }
      qmu[i] /= h * h;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    long qx = 0; for (int i = 0; i < 4; i++) qx = qse[i] > qx ? qse[i] : qx;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    fprintf(stderr, "XF %d %.3f %.3f\n", qs, se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0);
    fprintf(stderr, "SPLIT %d %d %d %.4f %.4f %d %d %d %d %d %.1f %.1f %.1f\n", lvl, x, y, se / (q * q * n * n * 3 / 12.0f), (jn - se) / E.lambda / (n * n), (int)activity(x, y, n), nc, qm, parent->pn[0], parent->skip, jn, js,
            (t1d.tv_sec - t0d.tv_sec) * 1e6 + (t1d.tv_nsec - t0d.tv_nsec) * 1e-3);
  }
#endif
#ifdef TINY_THREE_PRICE
  if (lvl == 2 && tp_blocks.active && g_txsel && !E.mono && js < 1e29f && js < jn) {
    const float none_cost = E.lambda * k.cost / 256.0f;
    const float jm = eval_merged(x, y, lvl, js, none_cost) + none_cost;
    if (jm < js) {
      E.split[lvl][idx] = 0;
      const blk_t &b = E.bl[lvl][idx];
      set_mi(x, y, n, b.skip, b.ymode, h);
      set_lvl(x, y, n, lvl);
      return jm;
    }
  }
#endif
  if (try_none && !bad_alpha_parent && jn <= js) {
    E.split[lvl][idx] = 0;
    for (int p = 0; p < planes; p++) {
      if (save_recon)
        for (int r = 0; r < n; r++) memcpy(&E.rec[p][y + r][x], &sr[lvl][p][r * n], n);
      const size_t coeff_bytes = parent_coeff_bytes(*parent, p, n);
      if (coeff_bytes)
        memcpy(qcoef(p, x, y), sq[lvl][p], coeff_bytes);
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      copy_palette_map(&E.pm[q][y][x], FW, spm[lvl][q], n, n);
    set_mi(x, y, n, parent->skip, parent->ymode, parent->txsp ? n >> 1 : n);
    set_lvl(x, y, n, lvl);
    return jn;
  }
  E.split[lvl][idx] = 1;
  return js;
}


static uint32_t search_draw(int x, int y, int lvl) {
  const tuning::BlockKey key{uint32_t(x), uint32_t(y), uint32_t(lvl)};
  return tuning::hash(key, tuning::Knob::linear_work) >> (32 - tuning::activation_bits);
}

static unsigned block_work_score(int x, int y, int size) {
  using tuning::block_work_bias;
  const unsigned luma = tuning::local_edge_score(E.src[0], x, y, size);
  if (E.mono) return block_work_bias.luma_edge * luma;
  const unsigned chroma = tuning::local_edge_score(E.src[1], x, y, size) +
                          tuning::local_edge_score(E.src[2], x, y, size);
  return block_work_bias.luma_edge * luma + block_work_bias.chroma_edge * chroma;
}

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix);
#endif

static float decide(int x, int y, int lvl) {
#ifdef TINY_CPP_FEEDBACK
  if (E.alpha_budget_floor && measured_work(tuning::tile_work_mix) >= E.alpha_work_deadline &&
      dith(E.alpha_cutback, x, y, lvl)) {
    const auto *previous = E.settings;
    E.settings = E.alpha_budget_floor;
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
    return cost;
  }
#endif
#ifdef TINY_THREE_PRICE
  // Three-price block decision, at every partition depth: the option with the least rho dR + mu dW for
  // this block's own features, and every live proposal whose priced saving beats its priced work.
  // 4x4 leaves keep their parent's choice. mu is dithered per block by half an octave either way, so
  // the share of blocks taking each option moves continuously with mu (time sharing between options).
  if (tp_blocks.active && lvl >= 1) {
    namespace tp = tuning::three_price;
    const tp::Model &m = *tp_blocks.model;
    int32_t f[tp::feature_count];
    tp_features.block(x, y, 4 << lvl, f);
    const int64_t at = tp_blocks.price * tp::dither.q16[search_draw(x, y, lvl) >> (tuning::activation_bits - 6)] >> 16;
    int64_t r_ref = tp::dot(m.r0, f), w_ref = tp::dot(m.w0, f);
    if (r_ref < 0) r_ref = 0;
    if (w_ref < 0) w_ref = 0;
#if TP_PARENT_RATE
    tp_blocks.r_model[lvl] = r_ref;
    if (lvl < 4) r_ref = r_ref * tp_blocks.rate_scale[lvl] >> 16;
#endif
    // Coupling: an option other than the parent block's costs kappa x the block's priced reference rate,
    // the neighbour spillover a per-block saving does not see (a block coded unlike its surroundings also
    // degrades their prediction and contexts). The superblock has no parent.
    const unsigned parent = lvl < 4 ? tp_blocks.parent_choice[lvl + 1] : ~0u;
    const int64_t coupling = lvl < 4 ? (tp_blocks.rho * (r_ref >> 16)) * tp::coupling_q16 >> 16 : 0;
    unsigned best = 0;
    int64_t best_cost = parent != 0 ? coupling : 0, best_r = 0, best_w = 0;
    // The block is marginal when the dither decides it: some option beats the reference at the cheapest
    // dithered price and none does at the dearest. Its group is then set by position alone, so marginal
    // blocks compare like with like in the savings loop.
    const int64_t at_lo = tp_blocks.price * tp::dither.q16[0] >> 16, at_hi = tp_blocks.price * tp::dither.q16[63] >> 16;
    bool alt_lo = false, alt_hi = false;
    for (unsigned o = 1; o < tp_blocks.count; ++o) {
      const int64_t r = tp::delta(m.dr[o], f, r_ref, 2 * lvl + 4), w = tp::delta(m.dw[o], f, w_ref, 2 * lvl + 4);
      const int64_t cost = tp::lagrangian(tp_blocks.rho_o[o], at, r, w) + (o != parent ? coupling : 0);
      if (cost < best_cost) { best_cost = cost; best = o; best_r = r; best_w = w; }
      const int64_t ref_cost = parent != 0 ? coupling : 0, own = o != parent ? coupling : 0;
      alt_lo |= tp::lagrangian(tp_blocks.rho_o[o], at_lo, r, w) + own < ref_cost;
      alt_hi |= tp::lagrangian(tp_blocks.rho_o[o], at_hi, r, w) + own < ref_cost;
    }
    const auto *previous = E.settings;
    const float previous_probe = E.split_probe_share, previous_angle = E.chroma_angle_share;
    tiny_settings tuned;
    E.settings = &tp_blocks.option[best];
    if constexpr (tp::proposal_prices.live != 0) {
      // priced saving rho x saving x rate against priced work price x work fraction x work, both Q32 bytes
      const int64_t rate = r_ref + best_r, work = w_ref + best_w;
      const int64_t priced_rate = (tp_blocks.rho * (rate >> 16)) >> 16, priced_work = (at * (work >> 32)) >> 16;
      bool copied = false;
      for (uint32_t live = tp::proposal_prices.live; live; live &= live - 1) {
        const unsigned p = __builtin_ctz(live);
        if (priced_rate * tp_blocks.proposal_saving[p] > priced_work * tp_blocks.proposal_work[p]) {
          if (!copied) { tuned = *E.settings; copied = true; E.settings = &tuned; }
          tuning::apply(tuned, tp::proposals[p].tune);
        }
      }
    }
    {   // the prediction the savings loop checks once this block's leaves are coded
      const int n = 4 << lvl, at_idx = (y / n) * (256 / n) + (x / n);
      tp_blocks.chosen[lvl][at_idx] = uint8_t(best);
      tp_blocks.parent_choice[lvl] = best;
      tp_blocks.marginal[lvl][at_idx] = alt_lo && !alt_hi;
      tp_blocks.r_ref[lvl][at_idx] = int32_t(r_ref >> 16);
      tp_blocks.r_delta[lvl][at_idx] = int32_t(best_r >> 16);
    }
    const tp::Config chosen = tp::config(tp::calibration.option[best]);
    const double extras = chosen.extras;
    E.split_probe_share = float(tp_blocks.probe_share * extras);
    E.chroma_angle_share = float(tp_blocks.angle_share * extras);
    // The work-gated trials (spare parent trials, bought 8x8 floor splits, reserved candidates) belong to
    // the option, not to a deadline: options without extras run limited, as the stock search does once
    // its allowance is spent; mu decides which blocks buy them.
    const bool previous_limited = E.block_work_limited;
    E.block_work_limited = tp::limited(chosen);
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
    E.split_probe_share = previous_probe;
    E.chroma_angle_share = previous_angle;
    E.block_work_limited = previous_limited;
    return cost;
  }
  if (tp_blocks.active) return decide_block(x, y, lvl);
#endif
  if (E.speed_choices) {
    const auto *previous = E.settings;
#ifdef TINY_CPP_FEEDBACK
    const bool previous_limit = E.block_work_limited;
    if (E.budget_floor && E.reserve_candidates) {
      const int end_cell = morton((x & 63) >> 2, (y & 63) >> 2) + (1 << (2 * lvl));
      const double unvisited = (256 - end_cell) / 256.0;
      E.candidate_work_deadline = E.block_work_deadline - 0.38 * E.superblock_work_allowance * unvisited;
      E.block_work_limited = measured_work(tuning::tile_work_mix) >= E.block_work_deadline;
    }
    if (E.budget_floor &&
        (E.block_work_limited || (!E.reserve_candidates &&
         measured_work(tuning::tile_work_mix) >= E.block_work_deadline))) {
      E.block_work_limited = true;
      E.settings = E.cheap_budget_floor && dith(E.lossy_cutback, x, y, lvl)
          ? E.cheap_budget_floor : E.budget_floor;
      const float cost = decide_block(x, y, lvl);
      E.settings = previous;
      if (E.reserve_candidates) E.block_work_limited = previous_limit;
      return cost;
    }
#endif
    const uint32_t own = search_draw(x, y, lvl);
    E.settings = E.speed_choices->select(own);
    if (tuning::block_work_bias.enabled() && !E.lossless && !E.aux) {
      const int size = 4 << lvl, peer_x = x ^ size;
      const uint32_t peer = search_draw(peer_x, y, lvl);
      // Use a low bit for a symmetric half-sample of pairs without
      // excluding pairs that straddle the median search threshold.
      if (((own ^ peer) & 1) == 0) {
        const auto *peer_settings = E.speed_choices->select(peer);
        if (peer_settings != E.settings &&
            tuning::place_block_work(own, peer, block_work_score(x, y, size),
                                     block_work_score(peer_x, y, size)) != own)
          E.settings = peer_settings;
      }
    }
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
#ifdef TINY_CPP_FEEDBACK
    if (E.reserve_candidates) E.block_work_limited = previous_limit;
#endif
    return cost;
  }
  return decide_block(x, y, lvl);
}

// ================================================================ decision stats (TINY_STATS / TINY_DEV builds only)
// Counts what the write pass actually coded, per frame kind (0 = colour, 1 = alpha). Pure bookkeeping: compiled out of the
// shipped modules, and the bitstream does not depend on it. Field names in order: tiny_stats_names() (comma-separated).
#ifdef TINY_STATS
#define TS_QUOTA X(luma_quota_spent) X(luma_quota_trials)
#define TS_FIELDS X(bytes) X(qidx) X(photo) X(gphoto) X(lowcol) X(ncolours) X(ief) X(txsel) X(lf0) X(lf1) \
  X(cdef_y_pri) X(cdef_y_sec) X(cdef_uv_pri) X(cdef_uv_sec) X(blk4) X(blk8) X(blk16) X(blk32) X(blk64) X(skip) \
  X(pal_y) X(pal_uv) X(cfl) X(uv_dir) X(uv_dc) X(uv_smooth) X(uv_paeth) X(y_dc) X(y_dir) X(y_smooth) X(y_paeth) X(angle_delta) \
  X(uv_angle_delta) X(tx4split) X(tx_dct) X(tx_adst_dct) X(tx_dct_adst) X(tx_adst_adst) X(tx_idtx) X(tx_other) X(nz_y) X(nz_uv) TS_QUOTA
#define X(n) TS_##n,
enum { TS_FIELDS TS_N };
#undef X
#define X(n) #n ","
static const char ts_names[] = TS_FIELDS;
#undef X
static int tiny_st[2][TS_N];
int *tiny_stats(void) { return &tiny_st[0][0]; }
int tiny_stats_count(void) { return TS_N; }
const char *tiny_stats_names(void) { return ts_names; }
void tiny_stats_reset(void) { memset(tiny_st, 0, sizeof tiny_st); memset(tiny_wk, 0, sizeof tiny_wk); }
#define X(n) #n ","
static const char wk_names[] = WK_FIELDS;
#undef X
uint64_t *tiny_work(void) { return tiny_wk; }            // work counters of the encodes since tiny_stats_reset (av1_head.inc)
int tiny_work_count(void) { return WK_N; }
const char *tiny_work_names(void) { return wk_names; }
static void ts_tx(int *s, int t) { s[t == TX_DCT ? TS_tx_dct : t == TX_ADST_DCT ? TS_tx_adst_dct : t == TX_DCT_ADST ? TS_tx_dct_adst : t == TX_ADST_ADST ? TS_tx_adst_adst : t == TX_IDTX ? TS_tx_idtx : TS_tx_other]++; }
static void ts_block(const blk_t *b, int lvl) {
  int *s = tiny_st[E.aux];
  s[TS_blk4 + lvl]++; s[TS_skip] += b->skip; s[TS_pal_y] += b->pn[0] > 0; s[TS_pal_uv] += b->pn[1] > 0;
  s[TS_y_dc] += b->ymode == DC_PRED; s[TS_y_dir] += is_directional(b->ymode); s[TS_y_paeth] += b->ymode == PAETH_PRED;
  s[TS_y_smooth] += b->ymode >= SMOOTH_PRED && b->ymode <= SMOOTH_H_PRED; s[TS_angle_delta] += is_directional(b->ymode) && b->ad;
  if (!E.mono) {
    s[TS_cfl] += b->uvmode == UV_CFL; s[TS_uv_dc] += b->uvmode == DC_PRED; s[TS_uv_dir] += is_directional(b->uvmode);
    s[TS_uv_smooth] += b->uvmode >= SMOOTH_PRED && b->uvmode <= SMOOTH_H_PRED; s[TS_uv_paeth] += b->uvmode == PAETH_PRED;
    s[TS_uv_angle_delta] += is_directional(b->uvmode) && b->uad;
  }
  s[TS_tx4split] += b->txsp;
  if (b->skip) return;
  if (b->txsp) { for (int i = 0; i < 4; i++) if (b->eob4[i] > 0) { ts_tx(s, b->tt4[i]); s[TS_nz_y]++; } }
  else if (b->eob[0] > 0) { ts_tx(s, b->txtype); s[TS_nz_y]++; }
  if (!E.mono) for (int p = 1; p < 3; p++) {
    s[TS_nz_uv] += b->eob[p] > 0;
  }
}
#endif

// ================================================================ write pass
static uint8_t w_skip[MI][MI], w_ymode[MI][MI], w_tx[MI][MI];
static uint8_t w_aec[3][MI], w_lec[3][MI];       // above / left entropy contexts per 4-px cell

#ifdef TINY_WIDE_LOSSLESS
static bool writing_endpoint_trial;

template<typename Sample>
static bool enough_lossless_endpoints(const Sample (*source)[FH][FW], int planes, int max_sample) {
  // Sparse endpoints rarely repay a second entropy pass. Count only coded planes.
  constexpr unsigned minimum_endpoints = 256;
  unsigned endpoints = 0;
  for (int p = 0; p < planes; ++p) for (int r = 0; r < FH; ++r) {
    const Sample *row = source[p][r];
#ifdef __wasm_simd128__
    if constexpr (sizeof(Sample) == 1) {
      const v128_t zero = wasm_i8x16_splat(0), maximum = wasm_i8x16_splat(max_sample);
      for (int x = 0; x < FW; x += 16) {
        const v128_t values = wasm_v128_load(row + x);
        const v128_t match = wasm_v128_or(wasm_i8x16_eq(values, zero), wasm_i8x16_eq(values, maximum));
        endpoints += __builtin_popcount(wasm_i8x16_bitmask(match));
      }
    } else {
      const v128_t zero = wasm_i16x8_splat(0), maximum = wasm_i16x8_splat(max_sample);
      for (int x = 0; x < FW; x += 8) {
        const v128_t values = wasm_v128_load(row + x);
        const v128_t match = wasm_v128_or(wasm_i16x8_eq(values, zero), wasm_i16x8_eq(values, maximum));
        endpoints += __builtin_popcount(wasm_i16x8_bitmask(match));
      }
    }
#else
    for (int x = 0; x < FW; ++x) endpoints += row[x] == 0 || row[x] == max_sample;
#endif
    if (endpoints >= minimum_endpoints) return true;
  }
  return false;
}

static void inverse_wht_lift(int a, int c, int d, int b, int *out, int stride) {
  a += c;
  d -= b;
  const int e = (a - d) >> 1;
  b = e - b;
  c = e - c;
  out[0] = a - b;
  out[stride] = b;
  out[2 * stride] = c;
  out[3 * stride] = d + c;
}

static void inverse_wht4(const int16_t *levels, int *residual) {
  int columns[16];
  for (int i = 0; i < 4; ++i)
    inverse_wht_lift(levels[i], levels[4 + i], levels[8 + i], levels[12 + i], columns + i, 4);
  for (int i = 0; i < 4; ++i) {
    const int *column = columns + 4 * i;
    inverse_wht_lift(column[0], column[1], column[2], column[3], residual + i, 4);
  }
}

static void forward_endpoint_wht(const int *residual, int16_t *levels) {
#ifdef __wasm_simd128__
  v128_t rows[4];
  for (int r = 0; r < 4; ++r) {
    const int *row = residual + 4 * r;
    rows[r] = wasm_i16x8_make(row[0], row[1], row[2], row[3], 0, 0, 0, 0);
  }
  fwht4_vectors(rows[0], rows[1], rows[2], rows[3], levels);
#else
  fwht4(residual, levels);
#endif
}

static TINY_WASM_NOINLINE int write_clipped_txb(sink_t *writer, int plane, unsigned lower, unsigned upper,
                                              const int16_t *levels, int eob, int mode, int skip_ctx, int sign_ctx) {
  const unsigned endpoints = lower | upper;

  int original[16], current[16];
  inverse_wht4(levels, original);
  memcpy(current, original, sizeof current);
  int16_t best[16], trial[16];
  memcpy(best, levels, sizeof best);
  sink_t initial = {nullptr, 0};
  code_txb(&initial, plane, 2, levels, eob, TX_DCT, mode, skip_ctx, sign_ctx);
  int best_cost = initial.cost, best_eob = eob;

  // The decoder clips the prediction plus residual to the sample range.
  // At an endpoint the residual can move outward without changing the sample.
  const auto evaluate = [&]() {
    int decoded[16];
    inverse_wht4(trial, decoded);
    for (unsigned i = 0; i < 16; ++i) {
      const unsigned bit = 1u << i;
      const int change = decoded[i] - original[i];
      if ((change < 0 && !(lower & bit)) || (change > 0 && !(upper & bit))) return;
    }
    const int last = wht_eob(trial);
    sink_t rate = {nullptr, 0};
    code_txb(&rate, plane, 2, trial, last, TX_DCT, mode, skip_ctx, sign_ctx);
    if (rate.cost >= best_cost) return;
    best_cost = rate.cost;
    best_eob = last;
    memcpy(best, trial, sizeof best);
    memcpy(current, decoded, sizeof current);
  };

  memcpy(trial, best, sizeof trial);
  for (int i = 1; i < 16; ++i) if (abs(trial[i]) <= 2) trial[i] = 0;
  evaluate();
  for (int i = 15; i >= 0; --i) {
    if (!best[i] || abs(best[i]) > 8) continue;
    memcpy(trial, best, sizeof trial);
    trial[i] = 0;
    evaluate();
  }

  for (int step = 1; step <= 2; ++step) {
    for (unsigned bits = endpoints; bits; bits &= bits - 1) {
      const unsigned pixel = __builtin_ctz(bits);
      int residual[16];
      memcpy(residual, current, sizeof residual);
      residual[pixel] += (upper >> pixel & 1u) ? step : -step;
      forward_endpoint_wht(residual, trial);
      evaluate();
    }
  }
  return code_txb(writer, plane, 2, best, best_eob, TX_DCT, mode, skip_ctx, sign_ctx);
}

template<typename Sample>
static int write_endpoint_txb(sink_t *writer, int plane, const Sample (*source)[FW], int x, int y,
                              const int16_t *levels, int eob, int mode, int skip_ctx, int sign_ctx) {
  const int max_sample = (1 << g_sample_depth) - 1;
  unsigned lower = 0, upper = 0;
#ifdef __wasm_simd128__
  const v128_t zero = wasm_i16x8_splat(0), maximum = wasm_i16x8_splat(max_sample);
  for (unsigned r = 0; r < 4; ++r) {
    const v128_t row = load_lossless_row4(source[y + r] + x);
    lower |= (wasm_i16x8_bitmask(wasm_i16x8_eq(row, zero)) & 15u) << (4 * r);
    upper |= (wasm_i16x8_bitmask(wasm_i16x8_eq(row, maximum)) & 15u) << (4 * r);
  }
#else
  for (unsigned r = 0; r < 4; ++r) for (unsigned c = 0; c < 4; ++c) {
    const int value = source[y + r][x + c];
    lower |= unsigned(value == 0) << (4 * r + c);
    upper |= unsigned(value == max_sample) << (4 * r + c);
  }
#endif
  if (!(lower | upper)) return code_txb(writer, plane, 2, levels, eob, TX_DCT, mode, skip_ctx, sign_ctx);
  return write_clipped_txb(writer, plane, lower, upper, levels, eob, mode, skip_ctx, sign_ctx);
}

#endif

static int write_lossless_txb(sink_t *writer, int plane, int x, int y, const int16_t *levels,
                              int eob, int mode, int skip_ctx, int sign_ctx) {
#ifdef TINY_WIDE_LOSSLESS
  if (writing_endpoint_trial && eob) {
    if (g_sample_depth == 10)
      return write_endpoint_txb(writer, plane, wide_source[plane], x, y, levels, eob, mode, skip_ctx, sign_ctx);
    return write_endpoint_txb(writer, plane, E.src[plane], x, y, levels, eob, mode, skip_ctx, sign_ctx);
  }
#else
  (void)x;
  (void)y;
#endif
  return code_txb(writer, plane, 2, levels, eob, TX_DCT, mode, skip_ctx, sign_ctx);
}

#ifdef TINY_WIDE_LOSSLESS
static const cdf_t lossless_segment_defaults[3][9] = {
  {27146, 24875, 16675, 14535, 4959, 4395, 235, 0, 0},
  {18494, 14538, 10211, 7833, 2788, 1917, 424, 0, 0},
  {5241, 4281, 4045, 3878, 371, 121, 89, 0, 0},
};
static cdf_t lossless_segment_cdf[3][9];
static uint8_t lossless_segments[MI][MI];
static uint32_t identity_baseline_bits[MI][MI];
static bool record_identity_baseline;

static int lossless_rate_position(const rc_t *rc) {
  return int(rc->n * 2048) + rc->cnt * 256 - int(256 * flog2((float)rc->rng));
}

static int lossless_identity_direction(const blk_t *block) {
  // Filter intra selects its own direction for the transform type CDF.
  static const uint8_t directions[] = {DC_PRED, V_PRED, H_PRED, D157_PRED, DC_PRED};
  return block->fi ? directions[block->fi - 1] : block->ymode;
}

static int lossless_dc_sign(int above, int left) {
  return ((above >> 3) == 2) - ((above >> 3) == 1) +
         ((left >> 3) == 2) - ((left >> 3) == 1);
}

static int lossless_identity_candidate(int x, int y, int n, const blk_t *block,
                                        const cdf_t *segment, int predicted, int16_t *levels, int &sign) {
  if (block->skip || n > 16 || (n != 4 && !block->pn[0])) return 0;
  const int x4 = x / 4, y4 = y / 4, units = n / 4, lg = ilog2(n);
  const int baseline = identity_baseline_bits[y4][x4] + sym_cost(segment, predicted != 0);
  sink_t candidate = {nullptr, sym_cost(segment, predicted != 1)};

  int dc = 0;
  for (int i = 0; i < units; ++i) dc += lossless_dc_sign(w_aec[0][x4 + i], w_lec[0][y4 + i]);
  sign = dc < 0 ? 1 : dc > 0 ? 2 : 0;

  // At qindex 1 the 8-bit dequantizers are both 8. IDTX at sizes 4,
  // 8, and 16 reconstructs the supplied integer residuals exactly.
  if (n == 4) {
    const int16_t *wht = qcoef(0, x, y);
    int residual[16];
    inverse_wht4(wht, residual);
    for (int r = 0; r < 4; ++r)
      for (int c = 0; c < 4; ++c) levels[c * 4 + r] = (int16_t)residual[r * 4 + c];
  } else {
    for (int r = 0; r < n; ++r) for (int c = 0; c < n; ++c)
      levels[c * n + r] = (int16_t)(E.src[0][y + r][x + c] - block->pc[E.pm[0][y + r][x + c]]);
  }

  int eob = n * n;
  const auto *scan = scan_tab[lg - 2];
  while (eob && !levels[scan[eob - 1]]) --eob;
  if (!eob) return 0;
  E.lossless = false;
  const int direction = lossless_identity_direction(block);
  int bound = candidate.cost + txb_head(0, lg, TX_IDTX, direction, 0) + eob_cost(lg, 0, eob);
  // AC signs and Golomb escapes are literal bits. Exclude a candidate
  // once those bits alone cost more than the available WHT estimate.
  for (int i = 0; i < eob && bound < baseline; ++i) {
    const int value = abs(levels[scan[i]]);
    if (value && i != 0) bound += 256;
    if (value > 14) bound += 256 * (2 * ilog2(value - 14) + 1);
  }
  if (bound < baseline)
    code_txb(&candidate, 0, lg, levels, eob, TX_IDTX, direction, 0, sign);
  E.lossless = true;
  return bound < baseline && candidate.cost < baseline ? eob : 0;
}
#endif

static TINY_WASM_SIZE void write_block(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2, idx = (y / n) * (FW / n) + (x / n), x4 = x >> 2, y4 = y >> 2, u = n >> 2;
  blk_t *b = &E.bl[lvl][idx];
  sink_t k = {rc, 0};
  int sc = (y > 0 ? w_skip[y4 - 1][x4] : 0) + (x > 0 ? w_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], b->skip, 2);
#ifdef TINY_WIDE_LOSSLESS
  int16_t identity_levels[16 * 16];
  int identity_eob = 0, identity_sign = 0;
  if (writing_identity_trial) {
    const int above = y4 ? lossless_segments[y4 - 1][x4] : -1;
    const int left = x4 ? lossless_segments[y4][x4 - 1] : -1;
    const int corner = x4 && y4 ? lossless_segments[y4 - 1][x4 - 1] : -1;
    const int context = corner < 0 ? 0 : left == above && left == corner ? 2 : 1;
    const int predicted = above < 0 ? (left < 0 ? 0 : left) : (left < 0 || corner == above) ? above : left;
    cdf_t *segment = lossless_segment_cdf[context];
    identity_eob = lossless_identity_candidate(x, y, n, b, segment, predicted, identity_levels, identity_sign);
    // AV1 infers the segment for skipped blocks from their neighbours.
    const int chosen = b->skip ? predicted : identity_eob != 0;
    if (!b->skip) S(&k, segment, chosen != predicted, 8);
    for (int r = 0; r < u; ++r) memset(&lossless_segments[y4 + r][x4], chosen, u);
  }
#endif
  if (g_dq_pending) {   // delta_qindex: the first block of a superblock (none when that block is a skipped 64x64)
    g_dq_pending = 0;
    if (!(lvl == 4 && b->skip)) {
      int d = g_dq_sb - g_dq_cur, a = d < 0 ? -d : d; g_dq_cur = g_dq_sb;
      S(&k, g_dq_cdf, a < 3 ? a : 3, 4);
      if (a >= 3) { int v = a - 1, rb = 31 - __builtin_clz(v); for (int i = 2; i >= 0; i--) BIT(&k, (rb - 1) >> i & 1); for (int i = rb - 1; i >= 0; i--) BIT(&k, v >> i & 1); }
      if (a) BIT(&k, d < 0);
    }
  }
  int am = y > 0 ? w_ymode[y4 - 1][x4] : DC_PRED, lm = x > 0 ? w_ymode[y4][x4 - 1] : DC_PRED;
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], b->ymode, 13);
  if (n >= 8 && is_directional(b->ymode)) S(&k, E.mc.angle_delta[b->ymode - 1], b->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;   // lossless 4:4:4: CfL only where the chroma residual is 4x4
  if (!E.mono) S(&k, E.mc.uv[cfl_ok][b->ymode], b->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && b->uvmode == UV_CFL) cfl_alpha_symbols(&k, b->cfl_js, b->cfl_idx);
  if (!E.mono && n >= 8 && is_directional(b->uvmode)) S(&k, E.mc.angle_delta[b->uvmode - 1], b->uad + 3, 7);
  pal_info(&k, w_lvl, x, y, n, b);
  fi_syntax(&k, n, b);
  pal_maps(&k, x, y, n, b);
  tx_depth_sym(&k, w_tx, x, y, n, b->txsp);
#ifdef TINY_WIDE_LOSSLESS
  const bool record_rate = record_identity_baseline && !b->skip && n <= 16 && (n == 4 || b->pn[0]);
  const int start_rate = record_rate ? lossless_rate_position(rc) : 0;
  if (identity_eob) {
    E.lossless = false;
    const int state = code_txb(&k, 0, lg, identity_levels, identity_eob, TX_IDTX,
                               lossless_identity_direction(b), 0, identity_sign);
    E.lossless = true;
    memset(w_aec[0] + x4, state, u);
    memset(w_lec[0] + y4, state, u);
  } else
#endif
  if (!b->skip) {
    for (int p = 0; p < (E.mono ? 1 : 3); p++) {
      if (E.lossless && n > 4) {           // lossless palette block with residual: 4x4 WHT blocks in raster order
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int cx = x4 + c4, cy = y4 + r4;
          const int16_t *lev = qcoef(p, cx * 4, cy * 4);
          int eob = wht_eob(lev);
          uint8_t *a = &w_aec[p][cx], *l = &w_lec[p][cy];
          int sa = *a >> 3, sl = *l >> 3, dcs = (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
          int top = *a & 7, left = *l & 7;
          int sctx = p ? 10 + (*a != 0) + (*l != 0) : txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left];   // chroma: block larger than its transform
          int cul = write_lossless_txb(&k, p, cx * 4, cy * 4, lev, eob, b->ymode, sctx,
                                      dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          *a = cul; *l = cul;
        }
        continue;
      }
      if (p == 0 && b->txsp) {                        // luma of an 8x8 block as four 4x4 transform blocks (raster order)
        for (int i = 0; i < 4; i++) {
          const int h4 = u >> 1;
          int cx = x4 + (i & 1) * h4, cy = y4 + (i >> 1) * h4;
          uint8_t *a = &w_aec[0][cx], *l = &w_lec[0][cy];
          int dcs = 0, top = 0, left = 0;
          for (int j = 0; j < h4; ++j) {
            int sa = a[j] >> 3, sl = l[j] >> 3;
            dcs += (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
            top |= a[j] & 7; left |= l[j] & 7;
          }
          int cul = code_txb(&k, 0, lg - 1, qcoef(0, cx * 4, cy * 4), b->eob4[i], b->tt4[i], b->ymode, txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left], dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          for (int j = 0; j < h4; ++j) a[j] = l[j] = cul;
        }
        continue;
      }
      const int16_t *lev = qcoef(p, x, y);
      uint8_t *a = &w_aec[p][x4], *l = &w_lec[p][y4];
      int dcs = 0;
      for (int i = 0; i < u; i++) { int sa = a[i] >> 3, sl = l[i] >> 3; dcs += (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0); }
      int dctx = dcs < 0 ? 1 : dcs == 0 ? 0 : 2;
      int sctx = 0;
      if (p > 0) { int aa = 0, ll = 0; for (int i = 0; i < u; i++) { aa |= a[i] != 0; ll |= l[i] != 0; } sctx = 7 + aa + ll; }
      int cul = E.lossless ? write_lossless_txb(&k, p, x, y, lev, b->eob[p], b->ymode, sctx, dctx)
                           : code_txb(&k, p, lg, lev, b->eob[p], p == 0 ? b->txtype : uv_txtype(b->uvmode, lg),
                                      b->ymode, sctx, dctx);
      for (int i = 0; i < u; i++) { a[i] = cul; l[i] = cul; }
    }
  } else {
    for (int p = 0; p < 3; p++) for (int i = 0; i < u; i++) { w_aec[p][x4 + i] = 0; w_lec[p][y4 + i] = 0; }
  }
#ifdef TINY_WIDE_LOSSLESS
  if (record_rate) identity_baseline_bits[y4][x4] = lossless_rate_position(rc) - start_rate;
#endif
#ifdef TINY_STATS
#ifdef TINY_WIDE_LOSSLESS
  if (!writing_endpoint_trial && !writing_identity_trial)
#endif
  ts_block(b, lvl);
#endif
  for (int r = 0; r < u; r++) for (int c = 0; c < u; c++) { w_lvl[y4 + r][x4 + c] = lvl; w_skip[y4 + r][x4 + c] = b->skip; w_ymode[y4 + r][x4 + c] = b->ymode; w_tx[y4 + r][x4 + c] = b->txsp ? n >> 1 : n; }
}

static TINY_WASM_SIZE void write_tree(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, idx = (y / n) * (FW / n) + (x / n);
  if (lvl == 0) { write_block(rc, x, y, 0); return; }
#ifdef TINY_THREE_PRICE
  // Savings loop: a coded leaf (an 8x8 block's 4x4 split counts as the 8x8) reports its bits against
  // the prediction of the option it ran.
  if (tp_blocks.writing && (lvl == 1 || !E.split[lvl][idx])) {
    const auto tell = [](const rc_t *r) { return int64_t(r->n) * 8 + r->cnt; };
    const int64_t start = tell(rc);
    tp_blocks.writing = false;
    write_tree(rc, x, y, lvl);
    tp_blocks.writing = true;
    tp_ctl_tally(lvl, idx, tell(rc) - start);
    return;
  }
#endif
  int x4 = x >> 2, y4 = y >> 2;
  int ab = y > 0 && w_lvl[y4 - 1][x4] < lvl, lf = x > 0 && w_lvl[y4][x4 - 1] < lvl;
  int pc = (lvl - 1) * 4 + lf * 2 + ab;
  int sp = E.split[lvl][idx];
  sink_t k = {rc, 0};
  S(&k, E.mc.partition[pc], sp ? 3 : 0, lvl == 1 ? 4 : 10);
  if (!sp) { write_block(rc, x, y, lvl); return; }
  int h = n >> 1;
  for (int i = 0; i < 4; i++) write_tree(rc, x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
}

static TINY_WASM_NARROW_SIZE void reset_tree_writer(int bucket) {
  memset(w_aec, 0, sizeof w_aec);
  memset(w_lec, 0, sizeof w_lec);
  memset(w_skip, 0, sizeof w_skip);
  memset(w_ymode, 0, sizeof w_ymode);
  memset(w_tx, 0, sizeof w_tx);
  memset(w_lvl, 0, sizeof w_lvl);
  memcpy(&E.mc, &def_mc, sizeof E.mc);
  memcpy(&E.cc, &def_cc[bucket], sizeof E.cc);
  static const cdf_t filter_defaults[] = {28147, 24902, 20360, 10425};
  static const cdf_t mode_defaults[] = {23819, 19992, 15557, 3210, 0, 0};
  memset(E.fi_cdf, 0, sizeof E.fi_cdf);
  for (int i = 0; i < 4; ++i) E.fi_cdf[i][0] = filter_defaults[i];
  memcpy(E.fim_cdf, mode_defaults, sizeof E.fim_cdf);
}

#ifdef TINY_WIDE_LOSSLESS
static void try_lossless_frame(bytes_t *frame, size_t sequence_size, const bytes_t *header,
                               const rc_t *original, bool use_identity) {
  // The original frame is already packed. Reuse its range-coder buffer
  // and keep a replay only if the complete frame is smaller.
  rc_t trial;
  rc_init(&trial);
  trial.pre = original->pre;
  trial.cap = original->n;
  trial.bounded = true;
  reset_tree_writer(0);
  writing_identity_trial = use_identity;
  writing_endpoint_trial = !use_identity;
  if (use_identity) {
    memset(lossless_segments, 0, sizeof lossless_segments);
    memcpy(lossless_segment_cdf, lossless_segment_defaults, sizeof lossless_segment_cdf);
    rdoq_tables_ready = 0;
  }
  for (int y = 0; y < FH && trial.n < trial.cap; y += 64) {
    memset(w_lec, 0, sizeof w_lec);
    for (int x = 0; x < FW && trial.n < trial.cap; x += 64) write_tree(&trial, x, y, 4);
  }
  writing_identity_trial = writing_endpoint_trial = false;
  rc_finish(&trial);
  if (trial.n >= original->n) return;

  const size_t payload = header->n + trial.n;
  size_t obu_size = payload + 2;  // one byte OBU type and at least one byte of length
  for (size_t length = payload >> 7; length != 0; length >>= 7) ++obu_size;
  if (sequence_size + obu_size >= frame->n) return;
  frame->n = sequence_size;
  obu_header(frame, 6, payload);
  memcpy(frame->buf + frame->n, header->buf, header->n);
  rc_copy(&trial, frame->buf + frame->n + header->n);
  frame->n += payload;
}
#endif

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix) {
#ifdef TINY_STATS
  const auto samples = tiny_wk[WK_pred_px] + tiny_wk[WK_edge_px] + tiny_wk[WK_tx_px] +
    tiny_wk[WK_fdct_lee] + tiny_wk[WK_fmm_ops] + tiny_wk[WK_itx_px] + tiny_wk[WK_cfl_px] +
    tiny_wk[WK_sad_px] + tiny_wk[WK_pal_prep_px] + tiny_wk[WK_pal_build_ops] + tiny_wk[WK_pal_fill_px] +
    768 * tiny_wk[WK_leaf] + E.transform_setup_cost * tiny_wk[WK_cp] +
    E.tiny_transform_setup_cost * tiny_wk[WK_cp4];
  const auto coding = tiny_wk[WK_rdoq_coef] + tiny_wk[WK_pal_map_px] + tiny_wk[WK_txb_coef] +
    tiny_wk[WK_rc_sym] + tiny_wk[WK_br];
  return tuning::operation_work(samples, coding, mix);
#elif defined(TINY_THREE_PRICE)
  (void)mix;
  return double(tp_work) / 4096;   // exact: the counter sum is an integer in Q12
#else
  return tuning::operation_work(sample_work + uint64_t(E.transform_setup_cost) * transform_calls +
                                uint64_t(E.tiny_transform_setup_cost) * tiny_transform_calls,
                                coding_work, mix);
#endif
}
#endif

// ================================================================ frame driver

// Encodes E.src[0..2] (4:4:4, 256x256) into an OBU stream. Returns size.
static TINY_WASM_SIZE long encode_frame(int alpha, int identity, int quality, uint8_t **out,
                         const double *speed,
                         int color_filter_adjustment, double alpha_work, double *frame_work,
                         const uint8_t *rgba_alpha, int skip_luma_palette_residuals) {
  E.settings = &base_settings;
  tiny_settings frame_settings;
  if (skip_luma_palette_residuals) {
    frame_settings = *E.settings;
    frame_settings.llr = 0;
    E.settings = &frame_settings;
  }
  E.speed_choices = NULL;
#ifdef TINY_THREE_PRICE
  E.source_rgba = nullptr;
  target.weight = 0;
#endif
  E.cfl_dc_trial_share = float(tuning::Ramp{1, 0, {44, 60}}(quality));
#ifdef TINY_CPP_FEEDBACK
  E.budget_floor = nullptr;
  E.cheap_budget_floor = nullptr;
  E.alpha_budget_floor = nullptr;
  E.spare_parent_trials = 0;
  E.transform_setup_cost = 0;
  E.tiny_transform_setup_cost = 0;
  E.reserve_candidates = false;
  E.chroma_rate_increase = 0;
  E.block_work_limited = false;
#endif
  ptag_uv = -1;   // new frame: no prepared palette block
  static int tables_ready;
  if (!tables_ready) {
#ifdef TINY_STATS
    uint64_t wk0[WK_N]; memcpy(wk0, tiny_wk, sizeof wk0);   // one-time table set-up is not counted (first encode = later ones)
#endif
    init_costs();
    init_transforms();
    init_iscan();
    init_eob_index();
    unpack_cdfs();
    tables_ready = 1;
#ifdef TINY_STATS
    memcpy(tiny_wk, wk0, sizeof wk0);
#endif
  }
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_STATS)
  sample_work = coding_work = 0;
  prefix_rdoq_work = 0;
  transform_calls = tiny_transform_calls = 0;
#ifdef TINY_THREE_PRICE
  tp_work = 0;
#endif
#endif
#ifdef TINY_CPP_FEEDBACK
  const double initial_work = frame_work ? measured_work(tuning::tile_work_mix) : 0;
#else
  (void)alpha_work;
  (void)frame_work;
  (void)rgba_alpha;
#endif
  WK(frames, 1);
  // alpha: monochrome frame, lossless at quality 100 (default), else lossy through the normal search with the two absent
  // chroma planes held at 128, so every chroma candidate codes nothing and costs nothing (no chroma syntax is written).
  E.aux = alpha; E.lossless = quality >= 100; E.quality = quality;   // colour: lossless needs the identity matrix (tiny_encode_rgba)
  E.grey = 1;   // grey colour frame (R = G = B: both chroma planes exactly 128): DC chroma is exact, other chroma modes cannot win
  if (!alpha) for (int p = 1; p < 3 && E.grey; p++) for (int r = 0; r < FH && E.grey; r++) for (int c = 0; c < FW; c++) if (E.src[p][r][c] != 128) { E.grey = 0; break; }
  E.mono = alpha || (g_sample_depth == 8 && !identity && E.settings->gmono && E.grey);
  if (alpha && !E.lossless && alpha_even_work >= 2) alpha_endpoint_prep();
  if (E.mono && !E.lossless) for (int p = 1; p < 3; p++) { memset(E.src[p], 128, sizeof E.src[p]); memset(E.rec[p], 128, sizeof E.rec[p]); }
  int q = ((100 - quality) * 63 + 50) / 100;
  E.qidx = E.lossless ? 0 : quantizer_to_qindex(q) > 1 ? quantizer_to_qindex(q) : 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
  E.dcq = dc_q[E.qidx]; E.acq = ac_q[E.qidx];
  E.uv_ac_delta = 0; E.uv_acq = E.acq;
  E.lambda = E.lossless ? 1.0f : 0.0286f * E.dcq * E.dcq * E.settings->lam;      // SSE per bit
  memset(E.mi_tx, 0, sizeof E.mi_tx); memset(E.mi_skip, 0, sizeof E.mi_skip); memset(E.mi_ymode, 0, sizeof E.mi_ymode);
  int bucket = E.qidx <= 20 ? 0 : E.qidx <= 60 ? 1 : E.qidx <= 120 ? 2 : 3;
  reset_tree_writer(bucket);
  g_fion = 0;
  g_llsm = 0;
  if (E.lossless) {   // filter intra only on frames with enough smooth, non-flat 4x4 blocks (hillshade-like alpha);
    int ns = 0, nb = 0;       // elsewhere its per-block flag costs time and saves nothing
    for (int y = 4; y < FH; y += 4) for (int x = 4; x < FW; x += 4, nb++) {
      int mx = 0;
      for (int r = -1; r < 4; r++) for (int c = -1; c < 4; c++) {
        int v = E.src[0][y + r][x + c];
        if (c < 3) { int d = abs(E.src[0][y + r][x + c + 1] - v); if (d > mx) mx = d; }
        if (r < 3) { int d = abs(E.src[0][y + r + 1][x + c] - v); if (d > mx) mx = d; }
      }
      ns += mx > 0 && mx < E.settings->fis;
    }
    g_llsm = ns * 1000 >= nb * E.settings->fif; g_fion = E.settings->fi && g_llsm;
  }
  bytes_t o = {0};
  g_photo = 0; g_lowcol = 0;
#ifdef TINY_STATS
  memset(tiny_st[alpha], 0, sizeof tiny_st[alpha]);
#endif
  int nu = 0;
#ifdef TINY_THREE_PRICE
  int tp_tile_colours = 0;
#endif
  if (!alpha && (E.settings->photo || E.settings->ief == 2)) {      // count distinct colours: maps have a few thousand, photographs tens of thousands
    static uint8_t seen[1 << 17]; memset(seen, 0, sizeof seen);
    for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
      unsigned h = ((unsigned)E.src[0][r][c] * 0x9E3779B1u ^ (unsigned)E.src[1][r][c] * 0x85EBCA6Bu ^ (unsigned)E.src[2][r][c] * 0xC2B2AE35u) >> 15;
      if (!seen[h]) { seen[h] = 1; nu++; }
    }
    // Greyscale tiles have at most 256 colours, so the colour count cannot tell a scanned / shaded relief from a flat map:
    // there, photo coding when the luma has many soft steps (1..3 levels) between neighbours. Fitted on forced photo / map
    // encodes of 1016 tiles (cartography decides): chroma deviation < g_gcd, soft-step share > g_gsoft.
    int gphoto = 0; long cd = 0;
    for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) cd += abs(E.src[1][r][c] - 128) + abs(E.src[2][r][c] - 128);
    if (E.settings->gsoft > 0) {
      long soft = 0;
      if (cd < (long)(E.settings->gcd * FW * FH)) {
        for (int r = 0; r < FH; r++) for (int c = 0; c < FW; c++) {
          if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
          if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); soft += d >= 1 && d <= 3; }
        }
        gphoto = soft > (long)(E.settings->gsoft * 2 * FW * (FH - 1));
      }
    }
    // Aerial photographs of forest, fields, snow or water can have fewer colours than the photo threshold, yet code far
    // better as photos (-11 % at equal PSNR at effort 0, -37 % at effort 2). Unlike maps of the same colour count they have
    // almost no exactly equal neighbours (maps: flat fills; aerial: sensor and JPEG noise) and almost no steps of 48+ luma
    // levels (maps: lines, text, outlines). Both shares are needed: shaded-relief maps have few hard steps but many flat runs,
    // scanned maps few flat runs but many hard steps. Fitted on 1016 tiles: no map tile has both shares below 1.38x the thresholds (nearest: shaded glacier on IGN Plan,
    // 0.21 flat), aerial tiles are at <= 0.11 flat (one at 0.16), <= 0.04 hard steps.
    int aphoto = 0;
    if (E.settings->photo && E.settings->afl > 0 && !gphoto && nu > E.settings->anu && nu <= E.settings->photo && cd >= (long)(E.settings->gcd * FW * FH)) {
      long flat = 0, big = 0, np = 2L * FW * (FH - 1), fl = (long)(E.settings->afl * np), bg = (long)(E.settings->abg * np);
      for (int r = 0; r < FH && flat < fl && big < bg; r++) for (int c = 0; c < FW; c++) {   // stops as soon as either share is too high (maps: within a few rows)
        if (c + 1 < FW) { int d = abs(E.src[0][r][c + 1] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
        if (r + 1 < FH) { int d = abs(E.src[0][r + 1][c] - E.src[0][r][c]); flat += d == 0; big += d >= 48; }
      }
      aphoto = flat < fl && big < bg;
#ifdef TINY_DEV
      if (E.settings->slog == 2) fprintf(stderr, "AER %d %.4f %.4f %.3f %d\n", nu, (float)flat / np, (float)big / np, (float)cd / (FW * FH), aphoto);
#endif
    }
#ifdef TINY_STATS
    tiny_st[0][TS_gphoto] = gphoto; tiny_st[0][TS_ncolours] = nu;
#endif
    if (E.settings->photo) {
      g_photo = nu > E.settings->photo || gphoto || aphoto;
      g_lowcol = nu <= 300;                 // palette-quantised source (e.g. OpenTopoMap): fewer palette candidates are enough
    }
#ifdef TINY_THREE_PRICE
    tp_tile_colours = nu;
#endif
    nu = gphoto || aphoto ? 1 << 30 : nu;   // greyscale and low-colour aerial photo tiles also get the intra edge filter
  }
  tuning::SearchSettings choices;
  // Measure unstructured, non-endpoint alpha texture. For white noise the
  // mean absolute second difference is close to twice the first; ramps
  // have almost zero second difference. Exclude endpoint triples so that
  // antialiased masks retain their normal search allocation.
  double alpha_search_speed;
  if (speed && alpha && !E.lossless && alpha_even_work && alpha_even_work < 5 && *speed < 1) {
    unsigned triples = 0, first = 0, second = 0;
    for (int y = 1; y < FH-1; y += 2) for (int x = 1; x < FW-1; x += 2) {
      const int a = E.src[0][y][x];
      if (a == 0 || a == 255) continue;
      for (int axis = 0; axis < 2; ++axis) {
        const int b = E.src[0][y-axis][x-(1-axis)];
        const int c = E.src[0][y+axis][x+(1-axis)];
        if (b == 0 || b == 255 || c == 0 || c == 255) continue;
        ++triples;
        first += abs(a-b)+abs(a-c);
        second += abs(b+c-2*a);
      }
    }
    const double rough = first ? double(second)/first : 0;
    const double activity = triples ? double(first)/ (2*triples) : 0;
    const double coverage = double(triples)/(2*(FW/2-1)*(FH/2-1));
    const double noise = tuning::Ramp{0,1,{0.55,0.82}}(rough) *
                         tuning::Ramp{0,1,{1.5,4.0}}(activity) *
                         tuning::Ramp{0,1,{0.50,0.90}}(coverage);
    // Preserve the public speed ordering, but taper the optional work on
    // noisy planes toward the fast policy. Mandatory repair is unchanged.
    const double taper = alpha_even_work == 3 ? 0.65 : alpha_even_work == 4 ? 0.45 : 0.85;
    alpha_search_speed = *speed + noise * taper * (1-*speed);
    speed = &alpha_search_speed;
  }
  // The credit changes the budget. The feedback ramp uses the public speed.
  const double feedback_speed = speed ? *speed : 1;
  double best_budget_speed;
  if (speed && !E.lossless && !E.aux) {
    best_budget_speed = tuning::best_search_budget_speed(*speed, E.quality);
    speed = &best_budget_speed;
  }
#ifdef TINY_THREE_PRICE
  // Lossy colour search is placed by the three-price path; the block-local best policy is one of its vertices.
  const bool three_price = speed && !E.lossless && !E.aux;
  const auto best_mix = three_price ? tuning::BestSearchMix{1, 0}
      : speed && !E.lossless && !E.aux ? tuning::best_search_mix(*speed) : tuning::BestSearchMix{speed ? *speed : 1, 0};
#else
  const auto best_mix = speed && !E.lossless && !E.aux
      ? tuning::best_search_mix(*speed) : tuning::BestSearchMix{speed ? *speed : 1, 0};
#endif
  tiny_settings tuned_best;
  if (best_mix.tuned_share > 0) tuned_best = tuning::resolve_block_local_best(*E.settings);
  if (speed) {
    choices.prepare(*E.settings, tuning::search_allocation(E.lossless, best_mix.stock_speed));
    if (best_mix.tuned_share > 0) choices.mix_local_best(tuned_best, best_mix.tuned_share);
    // Development-only measurements: isolate donor and recipient costs at
    // the original public speed. No noise remapping in kernel-only mode 5.
    if (alpha && !E.lossless && alpha_even_work == 5 && alpha_exchange_probe) {
      for (unsigned i=0;i<=choices.count;++i) {
        auto &p=choices.values[i];
        if (alpha_exchange_probe & 1) {
          p.dr=1; p.k=1; p.k_fraction=0; p.txk=1; p.xm=0; p.pxs=0;
        }
        if (alpha_exchange_probe & 2) tuning::set_partition(p,3);
        if (alpha_exchange_probe & 4) p.rqe=16;
        if (alpha_exchange_probe & 8) { p.pit=5; p.pld=0; p.pscr=0; }
      }
    }
    E.settings = &choices.values[0];
    if (choices.count) E.speed_choices = &choices;
  }
#ifdef TINY_CPP_FEEDBACK
  const bool tile_budget = work_feedback_mode == tuning::WorkFeedbackMode::TileBudget;
#ifdef TINY_THREE_PRICE
  // Quality-dependent coding choices keep their full-strength form at every budget; only the
  // search placement depends on speed.
  const double feedback_strength = three_price ? 1 : speed ? tuning::Ramp{0, 1, {0.52, 0.56}}(feedback_speed) : 0;
  const double lossy_price = !three_price && speed && tile_budget && !E.lossless && !E.aux
      ? tuning::lossy_search.at(*speed).price : 0;
  E.lossy_cutback = float(tuning::lossy_cutback_share(lossy_price));
  const bool use_feedback = three_price;
#else
  const double feedback_strength = speed ? tuning::Ramp{0, 1, {0.52, 0.56}}(feedback_speed) : 0;
  const double lossy_price = speed && tile_budget && !E.lossless && !E.aux
      ? tuning::lossy_search.at(*speed).price : 0;
  E.lossy_cutback = float(tuning::lossy_cutback_share(lossy_price));
  const bool use_feedback = work_feedback_mode != tuning::WorkFeedbackMode::Off &&
                            !E.lossless && !E.aux && feedback_strength > 0 &&
                            (*speed < 1 || E.lossy_cutback > 0);
#endif
  const auto feedback_work_mix = tile_budget ? tuning::tile_work_mix : tuning::portable_work_mix;
  constexpr unsigned superblocks = (FW / 64) * (FH / 64);
  static_assert(superblocks >= 4);
#ifdef TINY_THREE_PRICE
  // Frame-level shares at their full values; each path vertex switches its extras on or off.
  const double requested_speed = use_feedback ? 0.5 : 1;
#else
  const double requested_speed = use_feedback ? *speed : 1;
#endif
  const double lower_quality = tuning::Ramp{1, 0, {40, 60}}(E.quality);
  const double transform_setup_share = use_feedback && tile_budget
      ? tuning::Ramp{0, 1, {46, 56}}(E.quality) * tuning::Ramp{1, 0, {64, 74}}(E.quality)
      : 0;
  const double low_quality_parent_share = tuning::Ramp{1, 0, {44, 56}}(E.quality);
  const double high_quality_parent_share = tuning::Ramp{0, 1, {66, 78}}(E.quality);
  const double low_quality_trials = E.quality < 47 ? 4 : 2;
  const double spare_parents = low_quality_trials * low_quality_parent_share + 2 * high_quality_parent_share +
                                3 * transform_setup_share;
  const unsigned parent_trial_limit = unsigned(feedback_strength * spare_parents + 0.5);
  E.transform_setup_cost = unsigned(256 * feedback_strength * transform_setup_share + 0.5);
  E.tiny_transform_setup_cost = unsigned(64 * feedback_strength * lower_quality + 0.5);
  E.reserve_candidates = E.quality >= 76;
  constexpr int mid_quality_chroma_ac_offset = 8;
  constexpr int high_quality_chroma_ac_offset = 8;
  const double chroma_ac_offset = mid_quality_chroma_ac_offset * transform_setup_share +
                                  high_quality_chroma_ac_offset * high_quality_parent_share;
  if (use_feedback && tile_budget && !E.mono && chroma_ac_offset > 0) {
    E.uv_ac_delta = int(feedback_strength * chroma_ac_offset + 0.5);
    E.uv_acq = ac_q[clampi(E.qidx + E.uv_ac_delta, 0, 255)];
  }
  E.chroma_rate_increase = float(0.1 * feedback_strength * high_quality_parent_share);
  const double coefficient_rate_weight = 0.86 - 0.05 * lower_quality;
  const double coefficient_search = use_feedback && tile_budget
      ? tuning::Ramp{1, 0, {0.78 + 0.02 * lower_quality, 0.86}}(requested_speed) *
        tuning::Ramp{0, 1, {20, 40}}(E.quality) * feedback_strength
      : 0;
  E.child_transform_search = ChildTransformSearch::Normal;
  E.split_score_margin = use_feedback && tile_budget
      ? float(feedback_strength * tuning::Ramp{0, 1.1f, {48, 80}}(E.quality))
      : 0;
  E.split_probe_share = use_feedback && tile_budget
      ? float(tuning::Ramp{1, 0, {0.82, 0.88}}(requested_speed) *
              lower_quality * feedback_strength)
      : 0;
  E.chroma_angle_share = use_feedback && tile_budget
      ? float(tuning::Ramp{1, 0, {0.82, 0.88}}(requested_speed) *
              tuning::Ramp{0, 1, {50, 60}}(E.quality) * feedback_strength)
      : 0;
  double budget_speed = requested_speed;
  double coherent_filter_strength = 0;
  if (use_feedback && tile_budget && !E.mono && transform_setup_share > 0) {
    unsigned strong_chroma = 0;
    for (int y = 1; y < FH; y += 4) for (int x = 1; x < FW; x += 4) {
      const int u = E.src[1][y][x], v = E.src[2][y][x];
      strong_chroma += abs(E.src[1][y][x + 1] - u) + abs(E.src[2][y][x + 1] - v) > 24;
      strong_chroma += abs(E.src[1][y + 1][x] - u) + abs(E.src[2][y + 1][x] - v) > 24;
    }
    // Transfer optional work around a fixed chroma-edge density.
    // This uses source samples and the existing logarithmic work scale.
    const double share = double(strong_chroma) / (2 * (FW / 4) * (FH / 4));
    const double transfer = (share - 1.0 / 24) * 12 * transform_setup_share;
    const double bounded = transfer < -0.20 ? -0.20 : transfer > 0.25 ? 0.25 : transfer;
    const double extra = tuning::exp2_delta((1 - requested_speed) * tuning::speed_log_span) - 1;
    budget_speed = 1 - tuning::cost_log2(1 + extra * (1 + feedback_strength * bounded)) / tuning::speed_log_span;
  }
  if (use_feedback && tile_budget && E.quality > 66) {
    // Reserve additional search for coherent fills and edges, where
    // another partition or predictor may replace substantial residual.
    unsigned flat = 0, small_edges = 0, strong_edges = 0;
    for (int y = 1; y < FH; y += 4) for (int x = 1; x < FW; x += 4) {
      const int v = E.src[0][y][x];
      const int dx = abs(v - E.src[0][y][x - 1]);
      const int dy = abs(v - E.src[0][y - 1][x]);
      const int edge = dx > dy ? dx : dy;
      flat += edge == 0;
      small_edges += edge > 3 && edge < 20;
      strong_edges += edge >= 28;
    }
    constexpr double sample_count = (FW / 4) * (FH / 4);
    if (E.quality >= 76 && E.quality <= 86 && !color_filter_adjustment)
      coherent_filter_strength = tuning::Ramp{0, 1, {0.030, 0.055}}(
          (flat / sample_count) * (strong_edges / sample_count));
    const double quality_share = tuning::Ramp{0, 1, {66, 76}}(E.quality);
    constexpr double edge_budget_gain = 1.8;
    const double transfer = edge_budget_gain * quality_share *
        (0.42 * (flat / sample_count - 0.40) - 0.36 * (small_edges / sample_count - 0.20));
    const double bounded = transfer < -0.26 ? -0.26 : transfer > 0.26 ? 0.26 : transfer;
    const double extra = tuning::exp2_delta((1 - budget_speed) * tuning::speed_log_span) - 1;
    budget_speed = 1 - tuning::cost_log2(1 + extra * (1 + feedback_strength * bounded)) /
        tuning::speed_log_span;
  }
  tuning::WorkFeedback feedback(superblocks, requested_speed);
  const auto color_budget = tuning::fast_color_budget(alpha_work, E.lossy_cutback, lossy_price);
  E.palette_search_share = color_budget.palette_search_share;
  E.split_work_price = color_budget.split_work_price;
  tuning::TileWorkFeedback tile_feedback(superblocks, budget_speed, color_budget.reference_work);
  const auto &local_base = *E.settings;
  tuning::SearchSettings local_choices;
  tuning::SearchSettings budget_floor;
  tiny_settings cheap_budget_floor;
  if (use_feedback && tile_budget && block_rate_feedback) {
    budget_floor.prepare(local_base, tuning::search_allocation(false, 1.0));
    E.budget_floor = &budget_floor.values[0];
    if (E.lossy_cutback > 0) {
      cheap_budget_floor = *E.budget_floor;
      cheap_budget_floor.ml = 1;
      cheap_budget_floor.rqe = 2;
      cheap_budget_floor.dr = 1;
      cheap_budget_floor.pa = 16;
      cheap_budget_floor.kv = 3;
      // Reuse the CfL residual when it is likely to beat DC. Spend
      // the saved transform work on the lower split trial price.
      cheap_budget_floor.ucs = E.split_work_price > tuning::fast_color_trial_price ? 85 : 0;
      cheap_budget_floor.cs = 1;
      E.cheap_budget_floor = &cheap_budget_floor;
    }
  }
#endif
#ifdef TINY_THREE_PRICE
  namespace tp = tuning::three_price;
  static tp::Model tp_model;
  static tiny_settings tp_option[tp::max_options];
  tiny_settings tp_forced;
  const float tp_probe_share = E.split_probe_share, tp_angle_share = E.chroma_angle_share;
  int64_t tp_frame_budget = 0;
  tp_blocks.active = false;
  tp_blocks.real_sum = tp_blocks.model_sum = 0;
  // Priors (measured on map tiles and photos): share of the offered bytes saved, work units per trial.
  tp_merge_trial[0].reset(0.4f, 600); tp_merge_trial[1].reset(0.4f, 1000);
  tp_type_trial[0].reset(0.01f, 80); tp_type_trial[1].reset(0.01f, 250);
  tp_split_trial.reset(0.01f, 400);
  tp_chroma_palette_offer.reset(0.05f, 440);
  if (three_price) {
    tp_last_class = E.mono;
    tp_features.compute(E.src, E.mono, tp_tile_colours);
    tp_features.block(0, 0, 256, tp_last_features);
    tp::interpolate(tp_model, E.quality, tp_blocks.proposal_work, tp_blocks.proposal_saving);
    const double extra_coefficients = coefficient_search * (1 - transform_setup_share);
    const auto resolve = [&](tiny_settings &s, tp::Config c) {
      s = local_base;
      if (c.kind == 2) s = tuning::resolve_block_local_best(local_base);
      else {
        tuning::set_search_defaults(s);
        tuning::set_partition(s, c.partition);
        s.sp8 = 40;   // every level takes the strict good-enough stop at 8x8
        tuning::set_chroma_palette(s, c.chroma);
        s.uvp = c.kind == 1;   // only the cheapest search ties a chroma palette to a luma palette
        tuning::set_luma_transform(s, c.luma);
        tuning::set_lossless(s, tuning::lossless_work.samples.segments);
      }
      s.rng = 24;   // the full coarse range: a dearer level never drops trials of a cheaper one
      if (c.kind == 1) {   // the cheap search: an ordinary option, priced by mu like every other
        s.ml = 1; s.dr = 1; s.pa = 16; s.kv = 3; s.ucs = 0; s.cs = 1;
      }
      if (c.extras && extra_coefficients > 0) {
        s.rq = float(0.80 + (coefficient_rate_weight - 0.80) * extra_coefficients);
        s.qr = float(0.55 + (0.58 - 0.55) * extra_coefficients);
        s.rqe = 8 + int(8 * extra_coefficients + 0.5);
      }
      s.cfr = 0;   // the fitted CfL slope: neighbours with less squared error cost more bits than they save
      s.tp_cheap = c.kind == 1;
      s.tp_palettes = 1;
    };
    for (unsigned i = 0; i < tp::calibration.option_count; ++i) resolve(tp_option[i], tp::config(tp::calibration.option[i]));
    if (tp_force >= 0) {
      resolve(tp_forced, tp::config(unsigned(tp_force)));
      for (uint32_t m = tp_force_mask; m; m &= m - 1) tuning::apply(tp_forced, tp::proposals[__builtin_ctz(m)].tune);
    }
    tp_blocks.count = tp::calibration.option_count;
    tp_blocks.model = &tp_model;
    tp_blocks.features = &tp_features;
    tp_blocks.option = tp_option;
    tp_blocks.probe_share = tp_probe_share;
    tp_blocks.angle_share = tp_angle_share;
    E.budget_floor = &tp_option[0];
    E.cheap_budget_floor = nullptr;
    E.lossy_cutback = 0;
    E.palette_search_share = 0;
    E.split_work_price = 0;
    // The tile budget less the alpha frame's measured work. Required coding still runs below it.
    tp_frame_budget = tp::budget(feedback_speed) - int64_t(alpha_work);
  }
#endif
  g_txsel = !E.lossless && (E.settings->txs == 2 || (E.settings->txs == 1 && g_photo) || (E.settings->txs == 3 && !g_photo));
  if (!E.lossless)
    for (unsigned i = 1; i <= choices.count; ++i)
      if (transform_split_enabled(choices.values[i].txs, g_photo)) g_txsel = 1;
#ifdef TINY_CPP_FEEDBACK
  // With the full coefficient adjustment, keep the original frame syntax
  // unless the lower-quality split probe needs it enabled.
  if (use_feedback && (coefficient_search < 1 || E.split_probe_share > 0)) g_txsel = 1;
#ifdef TINY_THREE_PRICE
  if (three_price) g_txsel = 1;   // vertices with and without transform-size search share the frame syntax
#endif
#endif
#ifdef TINY_THREE_PRICE
  // What each superblock looks like: how much is continuous tone, how busy it is, which small differences
  // quantization will erase. It sets the in-loop filters, the rate multiplier and the transform target.
  tuning::LocalContent content[(FW / 64) * (FH / 64)];
  const float frame_lambda = E.lambda;
  if (three_price) {
    tuning::measure_content(E.src, content);
    E.source_rgba = tp_source_rgba;
  }
#endif
  g_ief_on = E.lossless ? 0 : E.settings->ief == 2 ? !alpha && nu > E.settings->iefc : E.settings->ief;   // lossless 4x4 prediction does not model the edge filter
  seq_header(&o, FW, FH, E.mono, identity);
  // Post-filter strengths fade out at high quality, where the quantiser keeps the detail they would smooth (CDEF sweep on
  // 26 tiles, PSNR + glyph + ringing: primary strength helps up to ~q60 and hurts from ~q80, secondary up to ~q80).
  int fq = E.settings->fq ? E.quality : 0;
  int pri_s = fq <= 75 ? 6 : fq <= 80 ? 3 : 0;   // sixths of the base strength (kept up to q75: less ringing there)
  int sec_m = fq <= 80 ? 3 : fq <= 85 ? 2 : fq <= 90 ? 1 : 0, lf_s = fq <= 80 ? 6 : fq <= 90 ? 3 : 0;
  fhdr_t f = {.qidx = E.qidx, .lf0 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .lf1 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .sct = 1, .cdef_y_pri = (PH(ph_cdef) ? E.settings->pyp : E.settings->ypri) * pri_s / 6, .cdef_y_sec = ((PH(ph_cdef) ? E.settings->pys : E.settings->ysec) < sec_m ? (PH(ph_cdef) ? E.settings->pys : E.settings->ysec) : sec_m), .cdef_uv_pri = (PH(ph_cdef) ? E.settings->puvp : E.settings->uvpri) * pri_s / 6, .cdef_uv_sec = ((PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) < sec_m ? (PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) : sec_m), .txsel = g_txsel, .dq = E.settings->aq > 0 && !E.lossless && E.qidx > 0};
  f.lf_uv = f.lf0;
#ifdef TINY_CPP_FEEDBACK
  int visibility_qdelta[superblocks]{};
  const bool opacity_aq = rgba_alpha && E.split_work_price > tuning::fast_color_trial_price && E.qidx > 0;
  if (opacity_aq) {
    // Compositing onto a fixed background scales color squared error by
    // alpha squared. Sample that weight per superblock to allocate bits.
    float visibility[superblocks], mean = 0;
    unsigned sb = 0;
    for (int y = 0; y < FH; y += 64) for (int x = 0; x < FW; x += 64) {
      unsigned sum = 0;
      for (int r = y; r < y + 64; r += 4) for (int c = x; c < x + 64; c += 4) {
        const unsigned alpha = rgba_alpha[4 * (r * FW + c) + 3];
        sum += alpha * alpha;
      }
      visibility[sb] = sum * (1.0f / (256 * 255 * 255));
      mean += visibility[sb++];
    }
    mean /= superblocks;
    for (unsigned i = 0; i < superblocks; ++i) {
      const float delta = 15 * flog2((mean + .15f) / (visibility[i] + .15f));
      visibility_qdelta[i] = clampi((int)(delta + (delta >= 0 ? .5f : -.5f)), -14, 24);
    }
    f.dq = true;
  }
  if (E.budget_floor) {
    if (E.quality >= 76 && (f.lf0 || f.lf1)) {
      // Keep the filter fields present and avoid blurring coded lines.
      constexpr int deblock_reduction = 4;
      f.lf0 = clampi(f.lf0 - deblock_reduction, 1, 63);
      f.lf1 = clampi(f.lf1 - deblock_reduction, 1, 63);
    }
    if (E.quality >= 54 && E.quality <= 66 && color_filter_adjustment && (f.lf0 || f.lf1)) {
      f.lf0 = clampi(f.lf0 + color_filter_adjustment, 1, 63);
      f.lf1 = clampi(f.lf1 + color_filter_adjustment, 1, 63);
    }
    f.lf_uv = f.lf0;
    // Favor more primary smoothing at coarse quantization and fade it
    // sooner where the quantizer retains fine detail.
    const int coarse_boost = int(4 * feedback_strength * low_quality_parent_share + 0.5);
    const int fine_luma_drop = int(2 * feedback_strength * high_quality_parent_share + 0.5);
    f.cdef_y_pri = clampi(f.cdef_y_pri + coarse_boost - fine_luma_drop, 0, 15);
    const int chroma_boost = E.quality >= 54 && E.quality <= 66 ? 1 : 0;
    f.cdef_uv_pri = clampi(f.cdef_uv_pri + coarse_boost + chroma_boost, 0, 15);
    if (E.quality >= 76 && E.quality <= 86) {
      const int luma_loop_boost = int(3 * coherent_filter_strength + 0.5);
      const int chroma_loop_reduction = int(2 * coherent_filter_strength + 0.5);
      const int cdef_adjustment = int(coherent_filter_strength + 0.5);
      if (f.lf0 || f.lf1) {
        f.lf0 = clampi(f.lf0 + luma_loop_boost, 1, 63);
        f.lf1 = clampi(f.lf1 + luma_loop_boost, 1, 63);
        f.lf_uv = clampi(f.lf_uv - chroma_loop_reduction, 1, 63);
      }
      f.cdef_y_pri = clampi(clampi(f.cdef_y_pri + color_filter_adjustment, 0, 15) + cdef_adjustment, 0, 15);
      f.cdef_y_sec = clampi(f.cdef_y_sec + cdef_adjustment, 0, 3);
      f.cdef_uv_pri = clampi(clampi(f.cdef_uv_pri + 2, 0, 15) - cdef_adjustment, 0, 15);
    }
  }
#endif
  if (best_mix.tuned_share > 0) {
    const int target = 4 * lf_s / 6;
    const auto level = [&](int stock) {
      return int(stock + best_mix.tuned_share * (target - stock) + 0.5);
    };
    f.lf0 = level(f.lf0);
    f.lf1 = level(f.lf1);
    f.lf_uv = level(f.lf_uv);
  }
#ifdef TINY_THREE_PRICE
  if (three_price) {
    const tuning::FilterTargets frame = {double(f.lf0), double(f.lf_uv), double(f.cdef_y_pri), double(f.cdef_uv_pri),
                                         double(f.cdef_y_sec), double(f.cdef_uv_sec), 0};
    tuning::FilterTargets sum{};
    double weight = 0;
    for (const auto &cell : content) {
      weight += cell.filter_weight();
      sum.add(frame, tuning::gradient_filters(E.qidx, cell.texture), cell);
    }
    const auto level = [weight](double value) { return int(value / weight + .5); };
    f.lf0 = f.lf1 = level(sum.loop);
    f.lf_uv = level(sum.chroma_loop);
    f.cdef_y_pri = level(sum.primary);
    f.cdef_uv_pri = level(sum.chroma_primary);
    f.cdef_y_sec = level(sum.secondary);
    f.cdef_uv_sec = level(sum.chroma_secondary);
    f.damping_minus_3 = level(sum.damping_minus_3);
  }
#endif
#ifdef TINY_STATS
  { int *st = tiny_st[alpha]; st[TS_qidx] = E.qidx; st[TS_photo] = g_photo; st[TS_lowcol] = g_lowcol; st[TS_ief] = g_ief_on; st[TS_txsel] = g_txsel;
    int w = E.qidx > 0, wc = w && !E.mono;   // the loop filter / CDEF levels the frame header actually carries
    st[TS_lf0] = w * f.lf0; st[TS_lf1] = w * f.lf1; st[TS_cdef_y_pri] = w * f.cdef_y_pri; st[TS_cdef_y_sec] = w * f.cdef_y_sec; st[TS_cdef_uv_pri] = wc * f.cdef_uv_pri; st[TS_cdef_uv_sec] = wc * f.cdef_uv_sec; }
#endif
  // The final alpha samples must match the unfiltered reconstruction.
  if (alpha && !E.lossless) {
    f.lf0 = f.lf1 = f.lf_uv = 0;
    f.cdef_y_pri = f.cdef_y_sec = f.cdef_uv_pri = f.cdef_uv_sec = 0;
  }
  bitw_t b = {0};
  f.uv_ac_delta = E.uv_ac_delta;
  frame_header(&b, &f, E.mono);
  bits_align(&b);
  rc_t rc; rc_init(&rc);
#ifdef TINY_WIDE_LOSSLESS
  record_identity_baseline = explicit_lossless_search && E.lossless && E.mono &&
      g_sample_depth == 8 && (!E.aux || !g_llsm);
#endif
#ifdef TINY_TRACE
  trace_f = fopen("/tmp/enc_trace.txt", "w");
#endif
  memset(mi_lvl, 0xff, sizeof mi_lvl);
  g_dq_cur = E.qidx; g_dq_pending = 0;
  { static const cdf_t dq0[5] = {4608, 648, 91, 0, 0}; memcpy(g_dq_cdf, dq0, sizeof dq0); }
  int use_ramp = E.settings->rpk > 0;
  if (speed) {
    for (unsigned i = 1; i <= choices.count; ++i) use_ramp |= choices.values[i].rpk > 0;
    use_ramp = !E.lossless && use_ramp;
  }
#ifdef TINY_CPP_FEEDBACK
  if (use_feedback) use_ramp = 1;
#endif
  ramp_ready = use_ramp;
  if (use_ramp) ramp_prep();
#ifdef TINY_CPP_FEEDBACK
  double extra_work_shares[superblocks];
  double allotted_extra_shares = 0;
  if (use_feedback && tile_budget) {
    // Reuse the ramp prepass's per-cell luma ranges. Cap each cell's
    // contribution so a few extreme ranges cannot dominate the allocation.
    const unsigned range_cap = 4 * (E.acq / 8 + 1);
    unsigned scores[superblocks], low = 0, high = 0, sum = 0;
    for (unsigned i = 0; i < superblocks; ++i) {
      const unsigned bx = (i % (FW / 64)) * 8, by = (i / (FW / 64)) * 8;
      unsigned score = 0;
      for (unsigned r = by; r < by + 8; ++r) for (unsigned c = bx; c < bx + 8; ++c) {
        const unsigned range = g_mx8[r][c] - g_mn8[r][c];
        score += range < range_cap ? range : range_cap;
      }
      if (i == 0 || score < low) low = score;
      if (score > high) high = score;
      scores[i] = score;
      sum += score;
    }
    const double mean = double(sum) / superblocks;
    const double tilt = 0.3 / (high - low + 64);
    for (unsigned i = 0; i < superblocks; ++i)
      extra_work_shares[i] = 1 + tilt * (scores[i] - mean);
  }
  E.luma_quota = {};
  if (speed && !E.lossless && !E.aux) E.luma_quota.budget = luma_trial_quota;
#endif
#ifdef TINY_CPP_FEEDBACK
  tiny_settings alpha_budget_floor;
  E.alpha_cutback = speed && tile_budget && E.aux && E.lossless
      ? float(tuning::search_cutback_share(true, *speed)) : 0;
  if (E.alpha_cutback > 0) {
    alpha_budget_floor = *E.settings;
    alpha_budget_floor.llm = 1;
    alpha_budget_floor.llk = 1;
    alpha_budget_floor.llt = frame_work ? 1 : 2;
    E.alpha_budget_floor = &alpha_budget_floor;
  }
  const double alpha_work_start = E.alpha_budget_floor ? measured_work(tuning::tile_work_mix) : 0;
  const double alpha_work_budget = tuning::alpha_search_budget(E.alpha_cutback, frame_work != NULL);
  const double frame_work_start = E.budget_floor ? measured_work(feedback_work_mix) : 0;
  const double base_block_work = color_budget.reference_work / superblocks;
  const double target_extra = 0.8 * (tuning::exp2_delta((1 - budget_speed)*tuning::speed_log_span) - 1);
  // Retain the tile's measured work redistribution at the requested deadline.
  const double deadline_extra = feedback_speed > requested_speed && best_mix.tuned_share > 0
      ? target_extra * (tuning::work_multiplier(feedback_speed) - 1) /
          (tuning::work_multiplier(requested_speed) - 1)
      : target_extra;
  double available_budget = 1.0;
#if !defined(TINY_STATS)
  const bool low_quality_probe = E.budget_floor && E.quality < 47;
  const bool mid_quality_probe = E.budget_floor && E.quality >= 54 && E.quality <= 66;
#endif
#endif
#ifdef TINY_THREE_PRICE
  const int64_t tp_frame_start = int64_t(tp_work >> 12);
  tp_split_loop.reset();
  if (three_price) {
    tp_ctl.start(tp_model, tp::calibration.option_count, tp_features, tp_frame_budget);
    tp_ctl.speed_budget = tp::budget(feedback_speed);
  }
#endif
  for (int sy = 0; sy < FH; sy += 64) for (int sx = 0; sx < FW; sx += 64) {
#ifdef TINY_CPP_FEEDBACK
    if (E.luma_quota.budget) E.luma_quota.next_superblock((FW / 64) * (FH / 64));
    const unsigned index = (sy / 64) * (FW / 64) + sx / 64;
#ifdef TINY_THREE_PRICE
    if (three_price && index >= superblocks - tp_hidden_tail) {
      E.split[4][index] = 0;
      blk_t &block = E.bl[4][index];
      block = {};
      block.skip = 1;
      write_tree(&rc, sx, sy, 4);
      continue;
    }
#endif
    if (E.alpha_budget_floor)
      E.alpha_work_deadline = alpha_work_start + alpha_work_budget * (index + 1) / superblocks;
#if !defined(TINY_STATS)
    if ((low_quality_probe || mid_quality_probe) && index == 2) {
      const double planned = base_block_work * (index + target_extra * allotted_extra_shares);
      const double coding_fraction = tuning::operation_work(0, coding_work, tuning::tile_work_mix) / planned;
      const double residual_fraction = tuning::operation_work(0, prefix_rdoq_work, tuning::tile_work_mix) / planned;
      const double tiny_setup_fraction = tuning::operation_work(
          64.0 * tiny_transform_calls, 0, tuning::tile_work_mix) / planned;
      const double pressure = low_quality_probe ?
          .60 * residual_fraction / .15 + .15 * coding_fraction / .25 +
          .25 * tiny_setup_fraction / .025 :
          0.8 * (residual_fraction / 0.17) + 0.2 * (coding_fraction / 0.32);
      const double change = (low_quality_probe ? .75 : .9) * (1 - pressure);
      const double minimum = low_quality_probe ? -.31 : -.42;
      const double maximum = low_quality_probe ? .32 : .33;
      available_budget = 1 + (change < minimum ? minimum : change > maximum ? maximum : change);
    }
#endif
    double start_work = 0;
#ifdef TINY_THREE_PRICE
    int64_t tp_sb_work = 0, tp_sb_rate = 0, tp_sb_start = 0;
    size_t tp_sb_bytes = 0;
    if (three_price) {
      start_work = measured_work(tuning::tile_work_mix);
      tp_sb_start = int64_t(tp_work >> 12);
      E.block_work_deadline = 1e300;   // no deadline and no fallback: an overrun only raises mu for what follows
      // A speed policy is in force (the block gates read E.settings, not "no policy = full search");
      // decide() takes the three-price branch before it would consult these choices.
      static tuning::SearchSettings tp_policy;
      tp_policy.count = 0;
      tp_policy.values[0] = tp_force >= 0 ? tp_forced : tp_option[0];
      E.speed_choices = &tp_policy;
      E.superblock_work_allowance = 0;
      E.block_work_limited = false;
      if (tp_force >= 0) {
        const double extras = tp::config(unsigned(tp_force)).extras;
        E.settings = &tp_forced;
        E.split_probe_share = float(tp_probe_share * extras);
        E.chroma_angle_share = float(tp_angle_share * extras);
        E.block_work_limited = tp::limited(tp::config(unsigned(tp_force)));
        E.budget_floor = &tp_forced;   // the stock path's limited-block floor is the forced option itself
        E.spare_parent_trials = E.block_work_limited ? 0 : parent_trial_limit;
      } else {
        tp_ctl.plan(4 * index, tp_sb_start - tp_frame_start);
        tp_ctl.modelled(index, tp_sb_work, tp_sb_rate);
        tp_blocks.active = true;
        tp_blocks.price = tp_ctl.price;
        tp_blocks.rho = tp_ctl.saving_rho();
        for (unsigned o = 0; o < tp::max_options; ++o) tp_blocks.rho_o[o] = tp_ctl.saving_rho(o);
        E.settings = &tp_option[0];
        // Spare parent trials are work-gated: only blocks whose option is not limited take them.
        E.spare_parent_trials = parent_trial_limit;
      }
      tp_sb_bytes = rc.n;
    } else
#endif
    if (use_feedback) {
      local_choices.count = 0;
      double local_speed;
      if (tile_budget) {
        const double share = extra_work_shares[index] * available_budget;
        local_speed = tile_feedback.speed(index, share, allotted_extra_shares - index);
        allotted_extra_shares += share;
      } else {
        local_speed = feedback.speed(index);
      }
      if (feedback_strength < 1)
        local_speed = requested_speed + feedback_strength * (local_speed - requested_speed);
      local_choices.prepare(local_base, tuning::search_allocation(
          false, local_speed + (best_mix.stock_speed - requested_speed)));
      const double extra_coefficient_search = coefficient_search * (1 - transform_setup_share);
      if (extra_coefficient_search > 0) {
        for (unsigned i = 0; i <= local_choices.count; ++i) {
          auto &policy = local_choices.values[i];
          policy.rq = float(0.80 + (coefficient_rate_weight - 0.80) * extra_coefficient_search);
          policy.qr = float(0.55 + (0.58 - 0.55) * extra_coefficient_search);
          policy.rqe = 8 + int(8 * extra_coefficient_search + 0.5);
        }
      }
      if (tile_budget && local_speed > requested_speed) {
        // When the budget tightens, retain full RD comparisons for more of
        // the existing palette candidates. The same counter budget pays for
        // those trials and can reduce other search on following superblocks.
        const double reduction = (local_speed - requested_speed) / 0.05;
        const float screening = reduction < 1 ? float(1 - reduction) : 0;
        for (unsigned i = 0; i <= local_choices.count; ++i)
          local_choices.values[i].pscr *= screening;
      }
      if (best_mix.tuned_share > 0) local_choices.mix_local_best(tuned_best, best_mix.tuned_share);
      E.settings = &local_choices.values[0];
      E.speed_choices = &local_choices;
      start_work = measured_work(feedback_work_mix);
      if (E.budget_floor && index >= 2) {
        // Banked work can buy additional full RD trials. The ordinary
        // candidate deadline still reserves work for unvisited blocks.
        const double last_share = extra_work_shares[index] * available_budget;
        const double planned = base_block_work *
            (index + target_extra * (allotted_extra_shares - last_share));
        const double used = (start_work - frame_work_start) / planned;
        const double allowance = tuning::Ramp{2, 0, {0.45, 0.85}}(used);
        const int extra = int(allowance + 0.5);
        for (unsigned i = 0; i <= local_choices.count; ++i) {
          auto &policy = local_choices.values[i];
          if (E.quality <= 44) {
            // Use the existing block hash to sample a fractional count.
            const double budget = tuning::Ramp{3, 0, {0.45, 0.85}}(used);
            const double luma_count = policy.k + policy.k_fraction + budget;
            const double split_count = policy.txk + policy.txk_fraction + 0.5 * budget;
            policy.k = int(luma_count);
            policy.k_fraction = float(luma_count - policy.k);
            policy.txk = int(split_count);
            policy.txk_fraction = float(split_count - policy.txk);
          } else {
            policy.k += extra;
            policy.txk += extra / 2;
          }
        }
      }
      if (E.budget_floor) {
        const double share = extra_work_shares[index] * available_budget;
        const double local_limit = start_work + base_block_work * (1 + deadline_extra * share);
        E.superblock_work_allowance = base_block_work * (1 + deadline_extra * share);
        const double cumulative_limit = frame_work_start +
            base_block_work * (index + 1 + deadline_extra * allotted_extra_shares);
        E.block_work_deadline = block_rate_feedback == 1 ? local_limit : cumulative_limit;
        if (feedback_strength < 1)
          E.block_work_deadline += tuning::lossy_tile_budget_reference * (1 - feedback_strength) / feedback_strength;
        E.block_work_limited = false;
        // Spend an undershoot on up to two low-gradient parent trials.
        E.spare_parent_trials = local_speed + 0.01 < requested_speed ? parent_trial_limit : 0;
      }
    }
#endif
    if (sx == 0) { memset(w_lec, 0, sizeof w_lec); }
    int qs = E.qidx;
    bool superblock_quantizer = false;
#ifdef TINY_CPP_FEEDBACK
    if (opacity_aq) {
      qs = clampi(E.qidx + visibility_qdelta[index], 1, 255);
      superblock_quantizer = true;
    } else
#endif
    if (E.settings->aq > 0 && !E.lossless) {   // smooth gradients band and block visibly at the error a busy block hides: spend more bits there
      int ns = 0, nb = 0;
      for (int by = sy; by < sy + 64 && by < FH; by += 8) for (int bx = sx; bx < sx + 64 && bx < FW; bx += 8, nb++) {
        int s = 0, s2 = 0;
        for (int r = 0; r < 8; r++) for (int c = 0; c < 8; c++) { int v = E.src[0][by + r][bx + c]; s += v; s2 += v * v; }
        float var = (s2 - (float)s * s / 64) / 64; ns += var > 0.5f && var < E.settings->aqv;
      }
      qs = E.qidx - (int)(E.settings->aq * ns / nb + 0.5f); if (qs < 1) qs = 1;
      superblock_quantizer = true;
    }
    if (superblock_quantizer) {
      E.uv_acq = ac_q[clampi(qs + E.uv_ac_delta, 0, 255)];
      E.dcq = dc_q[qs]; E.acq = ac_q[qs]; E.lambda = 0.0286f * E.dcq * E.dcq * E.settings->lam; g_dq_sb = qs; g_dq_pending = 1;
    }
#ifdef TINY_THREE_PRICE
    if (three_price) {
      const auto &cell = content[index];
      // Start from the frame or AQ value so the adjustment never accumulates.
      E.lambda = (superblock_quantizer ? E.lambda : frame_lambda) * tuning::rate_weight(cell, qs);
      // Skip the RGB reads when even 64 supporting samples give zero weight.
      const float share = !E.grey && cell.precision_share(qs, 64) > 0
          ? cell.precision_share(qs, TransformTarget::fine_chroma(sx, sy)) : 0;
      target.prepare(sx, sy, share);
    }
    if (E.settings->rq > 0 || tp_blocks.active) eob_tab_init();
#else
    if (E.settings->rq > 0) eob_tab_init();
#endif
    else rdoq_tables_ready = 0;
    pal_map_rates_ready = 0;
    decide(sx, sy, 4);
#ifdef TINY_THREE_PRICE
    tp_blocks.writing = tp_blocks.active;
#endif
    write_tree(&rc, sx, sy, 4);
#ifdef TINY_THREE_PRICE
    tp_blocks.writing = false;
#endif
#ifdef TINY_CPP_FEEDBACK
#ifdef TINY_THREE_PRICE
    if (three_price) {
      if (tp_force < 0)
      {
        tp_ctl.observe(int64_t(tp_work >> 12) - tp_sb_start, tp_sb_work, int64_t(rc.n - tp_sb_bytes), tp_sb_rate);
        tp_ctl.correct_savings();
      }
#ifdef TINY_TP_SB_STATS
      if (!E.aux) {
        int64_t *st = tp_sb_stats[index], sse = 0;
        st[0] = int64_t(tp_work >> 12) - tp_sb_start; st[1] = int64_t(rc.n - tp_sb_bytes);
        for (int p = 0; p < 3; ++p) for (int y = sy; y < sy + 64; ++y) for (int x = sx; x < sx + 64; ++x) {
          const int d = E.src[p][y][x] - E.rec[p][y][x]; sse += d * d;
        }
        st[2] = sse;
        int32_t f[tp::feature_count];
        tp_features.block(sx, sy, 64, f);
        for (unsigned k = 0; k < tp::feature_count; ++k) st[3 + k] = f[k];
      }
#endif
      tp_blocks.active = false;
    } else
#endif
    if (use_feedback) {
      const double work = measured_work(feedback_work_mix) - start_work;
      if (tile_budget) tile_feedback.observe(work);
      else feedback.observe(index, work);
    }
#endif
  }
  rc_finish(&rc);
#ifdef TINY_THREE_PRICE
  if (three_price) {
    // The frame's filter strengths, measured: the finished reconstruction runs through the decoder's own filters,
    // without and with deblocking, and the strengths with the least squared error on a sample of cells go in the header.
    // CDEF leaves cells without coefficients alone, so the sample is a fixed number of the others, those with the
    // smallest position hash; one in eight of the untouched ones tells what deblocking does there.
    // Only cells inside their superblock count: an edge changes six samples at most, so the outer edges of the
    // superblock do not reach such a cell or the two samples around it, and it can be measured without the neighbours.
    const int planes = E.mono ? 1 : 3;
    const auto uncoded = [](int x, int y) {
      const int r = y / 4, c = x / 4;
      return w_skip[r][c] & w_skip[r + 1][c] & w_skip[r][c + 1] & w_skip[r + 1][c + 1];
    };
    const auto inside = [](int v) { return (v & 63) >= 8 && (v & 63) < 56; };
    // The completely hidden tail is written as skipped DC blocks without
    // storing reconstruction. It has no samples to score or deblock here.
    const int filter_superblocks = superblocks - tp_hidden_tail;
    const auto filter_width = [&](int y) {
      const int end = 64 * (filter_superblocks - (y / 64) * (FW / 64));
      return end < FW - 8 ? end : FW - 8;
    };
    int coded = 0;
    bool full = false;
    uint64_t sample[tuning::cdef_sample_cells];   // position hash, then position, so the choice has no ties
    const auto replace_sample = [&](int at, uint64_t key) {
      // Only a full sample is a heap. Under its cap every coded cell is
      // measured in the original order, without any extra comparisons.
      for (int child = 2 * at + 1; child < tuning::cdef_sample_cells; child = 2 * at + 1) {
        if (child + 1 < tuning::cdef_sample_cells && sample[child + 1] > sample[child]) ++child;
        if (sample[child] <= key) break;
        sample[at] = sample[child];
        at = child;
      }
      sample[at] = key;
    };
    for (int y = 8; y < FH - 8; y += 8) {
      if (!inside(y)) continue;
      for (int x = 8, end = filter_width(y); x < end; x += 8) {
        if (!inside(x) || uncoded(x, y)) continue;
        uint32_t hash = uint32_t(x) * 73856093u ^ uint32_t(y) * 19349663u;
        hash = (hash ^ hash >> 15) * 0x2c1b3c6du; hash = (hash ^ hash >> 12) * 0x297a2d39u; hash ^= hash >> 15;
        const uint64_t key = uint64_t(hash) << 32 | uint32_t(y) << 16 | uint32_t(x);
        const int slot = coded++;
        if (slot < tuning::cdef_sample_cells) {
          sample[slot] = key;
          continue;
        }
        if (!full) {
          for (int i = tuning::cdef_sample_cells / 2 - 1; i >= 0; --i) replace_sample(i, sample[i]);
          full = true;
        }
        if (key < sample[0]) replace_sample(0, key);
      }
    }
    const int taken = coded < tuning::cdef_sample_cells ? coded : tuning::cdef_sample_cells;
    tuning::FilterErrors errors[2][2]{};   // [deblocked][chroma]
    int64_t still[2][2]{};
    const int deblocked = f.lf0 > 0;
#ifdef __wasm_simd128__
    struct CellProbe {
      // Twelve rows include the two-pixel CDEF halo. The four
      // extra columns loaded by SIMD can only prevent reuse.
      v128_t rows[12];
      tuning::FilterErrors error;

      void save(const uint8_t (&plane)[FH][FW], int x, int y) {
        for (int r = 0; r < 12; ++r)
          rows[r] = wasm_v128_load(&plane[y+r-2][x-2]);
      }

      bool matches(const uint8_t (&plane)[FH][FW], int x, int y) const {
        for (int r = 0; r < 12; ++r)
          if (wasm_v128_any_true(wasm_v128_xor(rows[r], wasm_v128_load(&plane[y+r-2][x-2]))))
            return false;
        return true;
      }
    };
    CellProbe probes[tuning::cdef_sample_cells][3];
    int directions[tuning::cdef_sample_cells], contrasts[tuning::cdef_sample_cells];
#endif
    for (int on = 0; on <= deblocked; ++on) {
      if (on) {
        int edges = tuning::deblock_plane(E.rec[0], f.lf0, false, filter_superblocks, [](int r, int c) { return int(w_tx[r][c]); });
        if (f.lf_uv) for (int p = 1; p < planes; ++p)
          edges += tuning::deblock_plane(E.rec[p], f.lf_uv, true, filter_superblocks, [](int r, int c) { return 4 << (w_lvl[r][c] < 3 ? w_lvl[r][c] : 3); });
        WK(sad_px, 56 * edges);   // instructions per edge as samples of a squared error
      }
      for (int y = 8; y < FH - 8; y += 8) {
        if (!inside(y)) continue;
        // Only columns satisfying (x / 8 + 3 * (y / 8)) mod 8 == 0 are sampled.
        const int first = ((-3 * (y / 8)) & 7) * 8;
        if (!inside(first)) continue;
        for (int x = first, end = filter_width(y); x < end; x += 64)
          if (uncoded(x, y))
            for (int p = 0; p < planes; ++p) still[on][p > 0] += 8 * sse_block(p, x, y, 8);
      }
      for (int i = 0; i < taken; ++i) {
        const int y = uint32_t(sample[i]) >> 16, x = sample[i] & 0xffff;
        int contrast;
#ifdef __wasm_simd128__
        const bool same_luma = on && probes[i][0].matches(E.rec[0],x,y);
        const int direction = same_luma ? directions[i] : tuning::cdef_direction(&E.rec[0][y][x], FW, contrast);
        if (same_luma) contrast = contrasts[i];
        if (!on && deblocked) { directions[i] = direction; contrasts[i] = contrast; }
        for (int p = 0; p < planes; ++p) {
          const uint8_t *decoded = &E.rec[p][y][x];
          const uint8_t *source = &E.src[p][y][x];
          const int damping = f.damping_minus_3 + 3 - (p > 0);
          const bool compare_plane = !p || f.lf_uv;
          if (!deblocked) {
            tuning::cdef_errors(decoded, source, FW, direction, p ? -1 : contrast, damping, errors[0][p > 0]);
            continue;
          }
          if (!on) {
            if (compare_plane) probes[i][p].save(E.rec[p],x,y);
            probes[i][p].error = {};
            tuning::cdef_errors(decoded, source, FW, direction, p ? -1 : contrast, damping, probes[i][p].error);
            for (int k = 0; k < tuning::cdef_strength_count; ++k)
              errors[0][p > 0].sum[k] += probes[i][p].error.sum[k];
            continue;
          }
          // Chroma also uses the direction found in the luma cell.
          const bool reuse = p == 0 ? same_luma :
              direction == directions[i] && (!compare_plane || probes[i][p].matches(E.rec[p],x,y));
          if (reuse) {
            for (int k = 0; k < tuning::cdef_strength_count; ++k)
              errors[1][p > 0].sum[k] += probes[i][p].error.sum[k];
          } else
            tuning::cdef_errors(decoded, source, FW, direction, p ? -1 : contrast, damping, errors[1][p > 0]);
        }
#else
        const int direction = tuning::cdef_direction(&E.rec[0][y][x], FW, contrast);
        for (int p = 0; p < planes; ++p)
          tuning::cdef_errors(&E.rec[p][y][x], &E.src[p][y][x], FW, direction, p ? -1 : contrast, f.damping_minus_3 + 3 - (p > 0), errors[on][p > 0]);
#endif
        WK(sad_px, 64 * 16 * planes);
      }
    }
    const auto error = [&](int on, int uv) { return still[on][uv] + (taken ? errors[on][uv].least() * coded / taken : 0); };
    int luma = deblocked, chroma = deblocked;
    if (deblocked) {   // chroma is deblocked only where luma is
      chroma = error(1, 1) <= error(0, 1);
      if (error(0, 0) + error(0, 1) < error(1, 0) + error(chroma, 1)) luma = chroma = 0;
    }
    if (!luma) f.lf0 = f.lf1 = 0;
    if (!chroma) f.lf_uv = 0;
    const auto y_strength = tuning::cdef_strengths[errors[luma][0].best()], uv_strength = tuning::cdef_strengths[errors[chroma][1].best()];
    f.cdef_y_pri = y_strength.primary; f.cdef_y_sec = y_strength.secondary;
    f.cdef_uv_pri = uv_strength.primary; f.cdef_uv_sec = uv_strength.secondary;
    free(b.b.buf); b = {0};
    frame_header(&b, &f, E.mono);
    bits_align(&b);
  }
  if (three_price) tp_last_work = alpha_work + measured_work(tuning::tile_work_mix) - frame_work_start;
#endif
#ifdef TINY_WIDE_LOSSLESS
  const bool identity_allowed = record_identity_baseline;
  record_identity_baseline = false;
  const size_t sequence_size = o.n;
#endif
  const size_t payload_size = b.b.n + rc.n;
  obu_header(&o, 6, payload_size);
  const size_t frame_size = o.n + payload_size;
  uint8_t *frame = (uint8_t *)realloc(o.buf, frame_size);
  if (frame) {
    memcpy(frame + o.n, b.b.buf, b.b.n);
    // Resolve the range-coder carry into the final frame payload.
    rc_copy(&rc, frame + o.n + b.b.n);
    o.n = frame_size;
#ifdef TINY_WIDE_LOSSLESS
    if (explicit_lossless_search && E.lossless && rc.n != 0) {
      // YCgCo-Re chroma never reaches the 10-bit endpoints.
      const int planes = E.mono || (g_sample_depth == 10 && !identity) ? 1 : 3;
      const bool enough = g_sample_depth == 10 ? enough_lossless_endpoints(wide_source, planes, 1023)
                                               : enough_lossless_endpoints(E.src, planes, 255);
      bytes_t candidate = {frame, frame_size, frame_size};
      if (enough) try_lossless_frame(&candidate, sequence_size, &b.b, &rc, false);
      if (identity_allowed && rc.n >= 256) {
        bitw_t segmented = {0};
        writing_identity_trial = true;
        frame_header(&segmented, &f, E.mono);
        bits_align(&segmented);
        writing_identity_trial = false;
        try_lossless_frame(&candidate, sequence_size, &segmented.b, &rc, true);
        free(segmented.b.buf);
      }
      o.n = candidate.n;
    }
#endif
  } else {
    free(o.buf);
    o.n = 0;
  }
  free(b.b.buf);
  free(rc.pre);
#ifdef TINY_STATS
  tiny_st[alpha][TS_bytes] = (int)o.n;
  tiny_st[alpha][TS_luma_quota_spent] = E.luma_quota.spent;
  tiny_st[alpha][TS_luma_quota_trials] = E.luma_quota.trials;
#endif
#ifdef TINY_CPP_FEEDBACK
  if (frame_work) *frame_work = measured_work(tuning::tile_work_mix) - initial_work;
#endif
  *out = frame;
  E.settings = NULL;
  E.speed_choices = NULL;
  return frame ? (long)o.n : -1;
}

// Defensive invariant check: never emit an invalid alpha frame.
static int alpha_endpoints_exact(void) {
  for (int y = 0; y < FH; y++) for (int x = 0; x < FW; x++) {
    const int a = E.src[0][y][x];
    if ((a == 0 || a == 255) && E.rec[0][y][x] != a) return 0;
  }
  return 1;
}

int tiny_share_alpha_budget(double speed) {
#ifdef TINY_THREE_PRICE
  (void)speed;
  return 1;   // alpha is searched first and charged to the tile budget
#endif
  return work_feedback_mode == tuning::WorkFeedbackMode::TileBudget &&
         block_rate_feedback && tuning::search_cutback_share(false, speed) > 0;
}

long tiny_encode_search(int alpha, int quality, uint8_t **out, const double *speed,
                        double *frame_work) {
  long n = encode_frame(alpha, 0, quality, out, speed, 0, 0, frame_work, NULL, 0);
  if (n > 0 && alpha && quality < 100 && !alpha_endpoints_exact()) {
    free(*out); *out = NULL;
    return -1;
  }
  return n;
}

int tiny_mono(void) { return E.mono; }
void tiny_grey_mono(int on) { base_settings.gmono = on; }   // last encode was monochrome (alpha, or a grey colour frame with gmono)
