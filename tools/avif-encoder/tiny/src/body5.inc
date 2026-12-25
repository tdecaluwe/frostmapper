// ================================================================ partition decision

static int part_ctx_dec(int x, int y, int lvl) {
  int x4 = x >> 2, y4 = y >> 2;
  int ab = has_above(y) && level_above(mi_lvl[y4 - 1][x4]) < lvl, lf = has_left(x) && level_left(mi_lvl[y4][x4 - 1]) < lvl;
  return (lvl - 1) * 4 + lf * 2 + ab;
}
static void set_lvl(int x, int y, int n, int lvl) {
  for (int r = 0; r < n >> 2; r++) for (int c = 0; c < n >> 2; c++) mi_lvl[(y >> 2) + r][(x >> 2) + c] = lvl;
}

static int coarse_ok(int x, int y, int n) {
  int mn = 255, mx = 0;
  for (int r = 0; r < n; r++) for (int c = 0; c < n; c++) { int v = E.src[0][y + r][x + c]; if (v < mn) mn = v; if (v > mx) mx = v; }
#ifdef TINY_THREE_PRICE
  tp_whole_trial.range = mx - mn;
#endif
  if (mx - mn <= E.settings->rng) return 1;
#ifdef TINY_THREE_PRICE
  // A 32x32 block whose luma spans 2.5 quantiser steps leaves few coefficients, a smaller block one that spans 3: one
  // transform is the likely winner.
  if (!E.lossless && !E.aux && n <= 32 && 16 * (mx - mn) <= (n == 32 ? 5 : 6) * E.acq) return 1;
  int nu = tp_blocks.active && !concentrated_palette_sample(0, x, y, n, TP_PALETTE_COVERAGE) ? 0 : pal_prep(0, x, y, n);
  return nu >= 2 && nu <= E.settings->pnu;
#else
  int nu = pal_prep(0, x, y, n);
  return nu >= 2 && nu <= (g_lowcol || !E.settings->pnl ? E.settings->pnu : 10);   // pnl: the 16-value whole-block try only pays on palette-quantised tiles
#endif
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
      for (int p = 0; p < 3; p++) if (stored(p, r, c)) { int d = E.src[p][plane_y(p, y + by + r)][plane_x(p, x + bx + c)] - E.rec[p][plane_y(p, y + by + r)][plane_x(p, x + bx + c)]; se += d * d; es[p] += d; }
    }
    if (mx - mn > E.settings->sgr) continue;
    float e = E.settings->sgd ? (float)(es[0] * es[0] + (es[1] * es[1] + es[2] * es[2]) * (1 << (ss_x + ss_y))) / bb : (float)se;
    float var = ((float)s2 - (float)s1 * s1 / bb) / bb;
    if (e > E.settings->sge * stored_planes() * bb + E.settings->sgf * var * stored_planes() * bb) return 1;
  }
  return 0;
}

static TINY_TP_SIZE float activity(int x, int y, int n) {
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
#ifdef TINY_THREE_PRICE
// Asked only for blocks about to be tried whole. All arithmetic stays in 8 bits, so each loop over a row is a few
// byte vector operations.
static bool ramp_block(int x, int y) {
  enum { n = 16 };
  uint8_t mn[n + 2][n], mx[n + 2][n];   // row-wise 3-pixel min / max of the source; outside the frame the window repeats the edge pixels
  uint8_t ramps[n] = {0}, low[n], high[n];   // per column
  const auto least = [](uint8_t a, uint8_t b) { return a < b ? a : b; };
  const auto most = [](uint8_t a, uint8_t b) { return a > b ? a : b; };
  memset(low, 255, sizeof low); memset(high, 0, sizeof high);
  for (int r = 0; r < n + 2; r++) {
    const uint8_t *s = &E.src[0][y - 1 + r][x - 1];
#pragma clang loop unroll(disable)
    for (int c = 0; c < n; c++) {
      mn[r][c] = least(least(s[c], s[c + 1]), s[c + 2]);
      mx[r][c] = most(most(s[c], s[c + 1]), s[c + 2]);
    }
  }
  for (int r = 0; r < n; r++) {
    const uint8_t *s = &E.src[0][y + r][x - 1], *u = s - FW, *d = s + FW;
#pragma clang loop unroll(disable)
    for (int c = 0; c < n; c++) {
      const uint8_t lo = least(least(mn[r][c], mn[r + 1][c]), mn[r + 2][c]), hi = most(most(mx[r][c], mx[r + 1][c]), mx[r + 2][c]);
      const uint8_t dx = most(s[c], s[c + 2]) - least(s[c], s[c + 2]), dy = most(u[c + 1], d[c + 1]) - least(u[c + 1], d[c + 1]);
      const uint8_t g = least(dx, 9) + least(dy, 9);   // the sum of the differences, exact up to 8
      ramps[c] += (uint8_t(hi - lo) <= 14) & (g >= 1) & (g <= 8);
      low[c] = least(low[c], s[c + 1]); high[c] = most(high[c], s[c + 1]);
    }
  }
  int ramp = 0, lo = 255, hi = 0;
  for (int c = 0; c < n; c++) { ramp += ramps[c]; lo = least(lo, low[c]); hi = most(hi, high[c]); }
  return ramp >= E.settings->rpk && (hi - lo) * 8 >= E.settings->rpq * E.acq;
}
#else
static uint8_t g_rc8[FH / 8][FW / 8], g_mn8[FH / 8][FW / 8], g_mx8[FH / 8][FW / 8];   // per 8x8 cell of the superblock: ramp pixels, source luma min / max
static void ramp_prep(void) {
  // All arithmetic stays in 8 bits, so each loop over a row is a few byte vector operations. Rows and columns -1..64 of the
  // superblock are read; outside the frame the window repeats the edge pixels.
  static uint8_t mn[66][64], mx[66][64];   // row-wise 3-pixel min / max
  const auto least = [](uint8_t a, uint8_t b) { return a < b ? a : b; };
  const auto most = [](uint8_t a, uint8_t b) { return a > b ? a : b; };
  for (int r = 0; r < 66; r++) {
    const uint8_t *s = &E.src[0][SBY - 1 + r][SBX - 1];
#pragma clang loop interleave(disable)
    for (int c = 0; c < 64; c++) {
      mn[r][c] = least(least(s[c], s[c + 1]), s[c + 2]);
      mx[r][c] = most(most(s[c], s[c + 1]), s[c + 2]);
    }
  }
  for (int cy = 0; cy < 8; cy++) {
    uint8_t ramps[64] = {0}, low[64], high[64];   // per column of the cell row
    memset(low, 255, sizeof low); memset(high, 0, sizeof high);
    for (int r = 8 * cy; r < 8 * cy + 8; r++) {
      const uint8_t *s = &E.src[0][SBY + r][SBX - 1], *u = s - FW, *d = s + FW;
#pragma clang loop interleave(disable)
      for (int c = 0; c < 64; c++) {
        const uint8_t lo = least(least(mn[r][c], mn[r + 1][c]), mn[r + 2][c]), hi = most(most(mx[r][c], mx[r + 1][c]), mx[r + 2][c]);
        const uint8_t dx = most(s[c], s[c + 2]) - least(s[c], s[c + 2]), dy = most(u[c + 1], d[c + 1]) - least(u[c + 1], d[c + 1]);
        const uint8_t g = least(dx, 9) + least(dy, 9);   // the sum of the differences, exact up to 8
        ramps[c] += (uint8_t(hi - lo) <= 14) & (g >= 1) & (g <= 8);
        low[c] = least(low[c], s[c + 1]); high[c] = most(high[c], s[c + 1]);
      }
    }
    for (int cx = 0; cx < 8; cx++) {
      uint8_t a = 0, lo = 255, hi = 0;
#pragma clang loop vectorize(disable) unroll(disable)
      for (int c = 8 * cx; c < 8 * cx + 8; c++) { a += ramps[c]; lo = least(lo, low[c]); hi = most(hi, high[c]); }
      const int y = SBY / 8 + cy, x = SBX / 8 + cx;
      g_rc8[y][x] = a; g_mn8[y][x] = lo; g_mx8[y][x] = hi;
    }
  }
}
#endif
#ifndef TINY_THREE_PRICE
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
#endif

static float decide(int x, int y, int lvl);
#ifdef TP_SPLIT_LOG
#include <sys/mman.h>
#include <sys/wait.h>
#include <unistd.h>
struct SplitLog { int x, y, lvl; bool copy, stopped; float cost, error, result; int64_t own, work; int extra[4]; };
static SplitLog split_log = {0, 0, -1};
#endif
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
    const int cx = x + (i & 1) * h, cy = y + (i >> 1) * h, at = bl_index(lvl - 1, cx, cy);
    leaf[i] = &E.bl[at];
    if (E.split[at] || leaf[i]->pn[0]) return 1e30f;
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
  // Rejected offers leave the children untouched. A losing trial writes the chroma palette map, and the luma if it
  // coded that again.
  static uint8_t recon[16 * 16];
  static int16_t levels[16 * 16];
  static uint8_t map[16 * 16];   // the leaves' chroma palette indices
  if (!same) {
    for (int r = 0; r < n; ++r) memcpy(&recon[r * n], &E.rec[0][y + r][x], n);
    memcpy(levels, qcoef(0, x, y), sizeof levels);
  }
  keep_palette_map(map, 1, x, y, n, false);
  blk_t *b = &E.bl[bl_index(lvl, x, y)];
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
    const float merge[3] = {cost, none_cost, split_cost};
    cost += eval_chroma(x, y, lvl, b, merge);
    b->skip = b->eob[0] == 0 && b->eob[1] == 0 && b->eob[2] == 0;
  }
  trial.learn(offered, (limit - cost) / (8 * E.lambda), start);
  if (cost + none_cost >= split_cost) {
    *b = own;
    keep_palette_map(map, 1, x, y, n, true);
    if (!same) {
      for (int r = 0; r < n; ++r) memcpy(&E.rec[0][y + r][x], &recon[r * n], n);
      memcpy(qcoef(0, x, y), levels, sizeof levels);
    }
  }
  return cost;
}
#endif
// Largest error a skipped block may have for its split to go untried: the setting's level, and never less
// than a fifth of a quantizer step, so it keeps its meaning when the steps are coarse.
static inline int accurate_error() {
#ifdef TINY_THREE_PRICE
  const int in_steps = E.acq / 40;   // acq: eighths of a level
  return in_steps > E.settings->et ? in_steps : E.settings->et;
#else
  return E.settings->et;
#endif
}
#ifdef TINY_THREE_PRICE
// Whether an error too small to see one by one leaves something to code: a mean, over the block or a quarter of it, that a
// DC coefficient of that size would carry (half a step or more). A flat sky three levels off is not accurate.
static TINY_WASM_NOINLINE TINY_WASM_SIZE bool offset_left(int x, int y, int n) {
  const int h = n >> 1;
  for (int p = 0; p < (E.mono ? 1 : 3); ++p) {
    int all = 0; WK(sad_px, n * n);
    for (int q = 0; q < 4; ++q) {
      const int bx = x + (q & 1) * h, by = y + (q >> 1) * h; int sum = 0;
      for (int r = 0; r < h; ++r) for (int c = 0; c < h; ++c) sum += E.src[p][by + r][bx + c] - E.rec[p][by + r][bx + c];
      if (16 * abs(sum) >= E.dcq * h) return true;
      all += sum;
    }
    if (16 * abs(all) >= E.dcq * n) return true;
  }
  return false;
}
#endif
#ifdef TINY_THREE_PRICE
#include "whole64.inc"
#endif
#ifdef TINY_THREE_PRICE
// What the blocks so far cost against the forecast, in sixteenths of an octave: a content it misjudges, it misjudges throughout.
static struct {
  int forecast; float sum, count;
  TINY_TP_SIZE TINY_TP_APART void learn(float bytes) {
    const int e = tuning::three_price::log2_16(uint64_t(bytes * 16) + 1) - 64 - forecast;
    sum = sum * 0.9f + float(e < -64 ? -64 : e > 64 ? 64 : e); count = count * 0.9f + 1;
  }
  int correction() const { return int(sum / (count + 1)); }
} whole64_level;
static bool whole64_done;       // the 64x64 block at hand was searched whole before its quarters
static float whole64_planned;   // the work the plan expects of it, with the option chosen for it
static float whole64_first(int x, int y, int range, bool wanted);
static float search_whole64(int x, int y, float limit, float bytes);
static float finish_leaf64(int x, int y, float cost);
#endif
static TINY_WASM_SIZE float decide_block(int x, int y, int lvl) {
  int n = 4 << lvl, idx = bl_index(lvl, x, y);
#ifdef TINY_CPP_FEEDBACK
  bool floor_split_bought = false;
#ifdef TINY_THREE_PRICE
  constexpr bool minimum_eight = false;   // the price, not a quality window, decides what splits
#else
  const bool minimum_eight = E.budget_floor &&
      E.quality >= 54 && E.quality <= 66;
#endif
#endif
  int try_none;
#ifdef TINY_THREE_PRICE
  bool whole = false;   // tried whole as a priced trial
  PricedTrial *palette = NULL;
#endif
  if (E.lossless) {
#ifndef TINY_THREE_PRICE
    try_none = lvl == 0 || pal_prep(0, x, y, n) > 0;
#else
    // Beyond 8 colours a palette leaves pixels out, which are coded too: a trial with a price. If it is not bought,
    // counting stops at the ninth colour.
    if (lvl) palette = &tp_approximate_palette[lvl > 1];
    exact_palettes_only = palette && !palette->pays(1, x, y, lvl);
    const int colours = lvl ? pal_prep(0, x, y, n) : 1;
    try_none = colours > 0;
    if (colours <= 8) palette = NULL;
#endif
  } else {
#ifdef TINY_THREE_PRICE
    try_none = lvl <= E.settings->ml || lvl < (tp_blocks.active && !E.aux ? 2 : E.settings->cl) || coarse_ok(x, y, n);
#else
    try_none = lvl <= E.settings->ml || lvl < (PH(ph_part) ? 2 : E.settings->cl) || coarse_ok(x, y, n);
#endif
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
#ifdef TINY_THREE_PRICE
    if (E.settings->rpk > 0 && lvl == 2 && try_none && lvl > E.settings->ml && ramp_block(x, y)) try_none = 0;
    else if (lvl == 2 && !try_none && tp_blocks.active && tp_whole_trial.pays(x, y) && !(E.settings->rpk > 0 && ramp_block(x, y)))
      whole = try_none = 1;
#else
    if (E.settings->rpk > 0 && lvl == 2 && try_none && lvl > E.settings->ml) {   // ramp skip: no whole-block try on a ramp-heavy 16 px block
      int rc = 0, lo = 255, hi = 0;
      for (int i = 0; i < 2; i++) for (int j = 0; j < 2; j++) { int cy = (y >> 3) + i, cx = (x >> 3) + j; rc += g_rc8[cy][cx]; lo = g_mn8[cy][cx] < lo ? g_mn8[cy][cx] : lo; hi = g_mx8[cy][cx] > hi ? g_mx8[cy][cx] : hi; }
      rc = rc * 256 / (n * n);
      if (rc >= E.settings->rpk && (hi - lo) * 8 >= E.settings->rpq * E.acq) try_none = 0;
    }
#endif
  }
#ifdef TINY_CPP_FEEDBACK
  if (minimum_eight && lvl == 1) try_none = 1;
#endif
#ifdef TINY_THREE_PRICE
  const uint64_t tp_eval_start = tp_work, tp_palette_start = tp_palette_work;
  for (auto &step : tp_palette_returns) for (auto &size : step) size.block = 0;
#endif
#ifdef TINY_THREE_PRICE
  const float bytes64 = lvl == 4 && tp_blocks.active && !E.lossless && !E.aux ? whole64_first(x, y, tp_whole_trial.range, try_none) : 0;
  const bool whole64 = bytes64 > 0;
  if (whole64) try_none = 1;
  if (lvl == 4) whole64_done = whole64;
  float jn = !try_none ? 1e30f : E.lossless ? eval_ll(x, y, lvl) : whole64 ? search_whole64(x, y, 1e30f, bytes64) : eval_leaf(x, y, lvl);
  if (lvl == 4 && try_none && !whole64 && tp_blocks.active && !E.lossless && !E.aux) jn = finish_leaf64(x, y, jn);
  if (whole64) whole64_level.learn(jn / (8 * E.lambda));
#else
  float jn = try_none ? (E.lossless ? eval_ll(x, y, lvl) : eval_leaf(x, y, lvl)) : 1e30f;
#endif
#ifdef TINY_THREE_PRICE
  // The forecast of a split's work scales with this. A palette the whole block tried says nothing about the children's work.
  const int64_t tp_own_work = int64_t((tp_work - tp_eval_start - (tp_palette_work - tp_palette_start)) >> 12);
  if (whole) tp_whole_trial.tried(tp_own_work);
#endif
  const int bad_alpha_parent = try_none && alpha_constrained(0) &&
      alpha_endpoint_errors(x, y, n, &E.rec[0][y][x], FW);
#ifdef TINY_CPP_FEEDBACK
  if (minimum_eight && lvl == 1 && try_none) {
    const blk_t &parent = E.bl[idx];
    // When luma already has four separate transforms, preserve a
    // joint chroma palette or CfL predictor over the 8x8 block.
    if (!E.block_work_limited && (parent.pn[0] || parent.pn[1])) {
#ifndef TINY_THREE_PRICE   // there the block's option decides, and no deadline is set
      // Reserve the scheduled share for the unvisited 8x8 cells in the
      // superblock. Only already-available work can buy the four children.
      const unsigned bx = sb_x(x) / 8, by = sb_y(y) / 8;
      unsigned order = 0;
      for (unsigned bit = 0; bit < 3; ++bit)
        order |= (((bx >> bit) & 1) | (((by >> bit) & 1) << 1)) << (2 * bit);
      const double reserve = E.superblock_work_allowance * (63 - order) / 64;
      const double trial_work = tuning::operation_work(1152, 640, tuning::tile_work_mix);
      if (measured_work(tuning::tile_work_mix) + reserve + trial_work <= E.block_work_deadline)
#endif
      {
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
      E.split[idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
  if (lvl == 0 || (lvl <= (E.lossless ? 0 : E.settings->ml) && !bad_alpha_parent)) { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; }
#if defined(TINY_CPP_FEEDBACK) && !defined(TINY_THREE_PRICE)
  if (lvl == 1 && try_none && !E.mono && E.block_work_limited && E.quality <= 44) {
    // After using the allocation, keep the 8x8 parent while preserving
    // its independently selected split transform.
    E.split[idx] = 0;
    set_lvl(x, y, n, lvl);
    return jn;
  }
#endif
#ifdef TINY_THREE_PRICE
  const bool exact_split = E.lossless && lvl == 1 && jn < 1e29f;   // four 4x4 leaves instead of an 8x8 palette
  PricedTrial &split_trial = tp_exact_split[trial_class(exact_split ? 26 - __builtin_clz(unsigned(jn) | 1) : 0)];
  float lasts = 1;   // of what the split saves: half when a palette around the block is about to win, nothing when it is far ahead
  if (exact_split) {
    const auto &race = tp_race[2];
    if (race.whole > 0) lasts = race.sum + jn * 0.9f >= race.whole ? 0 : (race.sum + jn) * 4 > race.whole * (race.child + 1) ? 0.5f : 1;
  }
  if (exact_split && !split_trial.pays(lasts * jn / (8 * E.lambda), x, y, lvl, true)) {
    E.split[idx] = 0;
    set_lvl(x, y, n, lvl);
    return jn;
  }
#else
  if (E.lossless && lvl == 1 && jn < 1e29f) {
    const int stop_for_tile = E.settings->llsf && !g_llsm;
    const int check_local_ramp = stop_for_tile && g_sample_depth > 8 && !E.aux &&
        jn >= 120 && !E.bl[idx].skip && lossless_ramp_split(x, y);
    bool try_palette_split = false;
#ifdef TINY_WIDE_LOSSLESS
    const blk_t *parent = &E.bl[idx];
    // A costly 8x8 palette can lose to four intra blocks, including 4x4 CfL.
    // Tiles with a small source palette rarely repay the extra search.
    try_palette_split = explicit_lossless_search && !E.aux && !E.mono && !g_lowcol &&
        jn >= 120 && !parent->skip && (parent->pn[0] || parent->pn[1]);
#endif
    if (!try_palette_split && (jn < E.settings->lls || (stop_for_tile && !check_local_ramp))) {
      E.split[idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
  // accurate skip block: stop. Not for palette blocks: a palette is accurate almost by construction but its colour map can
  // cost far more than the split (flat areas with a few stray pixels or faint lines: up to 2x the bytes at equal PSNR).
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
  if (!E.lossless && try_none && !bad_alpha_parent) { blk_t *bb = &E.bl[idx]; if (E.settings->et > 0 && bb->skip && E.last_sse <= accurate_error() && !bb->pn[0] && !bb->pn[1]
#ifdef TINY_THREE_PRICE
      && !offset_left(x, y, n)
#endif
      ) { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; } }
#ifdef TINY_CPP_FEEDBACK
  const bool check_palette_rate = try_none && lvl == 2 && E.split_probe_share > 0 &&
      (E.bl[idx].pn[0] || E.bl[idx].pn[1]) &&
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
#ifdef TINY_THREE_PRICE
  const bool priced_split = tp_blocks.active && try_none && !bad_alpha_parent && E.lambda > 0 && tp_own_work > 0;
#endif
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
#ifdef TINY_THREE_PRICE
  // These stops know no price and take the image for a photograph or a map. The measured, priced stop below decides alone;
  // they remain for a forced configuration (calibration).
  if (tp_force >= 0) {
#endif
  if (!E.lossless && try_none && !bad_alpha_parent && lvl == (photo_stop ? 1 : 2) &&
      (photo_stop ? E.settings->smp > -50 : E.settings->sm)) {
    int h = n >> 1; long se = 0, qx = 0; float qmu[4], mu = 0, var = 0;
    for (int i = 0; i < 4; i++) {
      int ox = x + (i & 1) * h, oy = y + (i >> 1) * h; long qs = 0; float m = 0;
      for (int r = 0; r < h; r++) for (int c = 0; c < h; c++) {
        int v = E.src[0][oy + r][ox + c]; m += v; var += (float)v * v;
#ifndef TINY_THREE_PRICE
        for (int p = 0; p < 3; p++) { int d = E.src[p][oy + r][ox + c] - E.rec[p][oy + r][ox + c]; qs += d * d; }
#endif
      }
#ifdef TINY_THREE_PRICE
      for (int p = 0; p < 3; p++) for (int r = 0; r < h >> shift_y(p); r++) for (int c = 0; c < h >> shift_x(p); c++) { int d = E.src[p][plane_y(p, oy) + r][plane_x(p, ox) + c] - E.rec[p][plane_y(p, oy) + r][plane_x(p, ox) + c]; qs += d * d; }
#endif
      qmu[i] = m / (h * h); mu += m; se += qs; qx = qs > qx ? qs : qx;
    }
    mu /= n * n; var = var / (n * n) - mu * mu;
    float bv = 0; for (int i = 0; i < 4; i++) bv += (qmu[i] - mu) * (qmu[i] - mu);
    float q = (float)E.acq * (1.0f / 8);
    float f[6] = {se / (q * q * n * n * stored_planes() / 12.0f), (jn - se) / E.lambda / (n * n), activity(x, y, n), se ? (float)qx / se : 0.25f, var > 1 ? bv / 4 / var : 0, jn};
    static const float wm[7] = {5.9280f, -0.3580f, -0.4645f, 7.2614f, 3.6878f, 0.5922f, -8.4552f},   // fitted on map tiles
                       wp[7] = {-6.2368f, 1.8480f, -0.1794f, 3.5993f, 3.2912f, 0.1435f, -4.1278f};  // fitted on photo tiles
    const float *w = photo_stop ? wp : wm;
    float sc = w[6]; for (int i = 0; i < 6; i++) sc += w[i] * 0.6931f * flog2(1 + (f[i] < 0 ? -f[i] : f[i]));
    const float cutoff = photo_stop ? E.settings->smp :
#ifndef TINY_THREE_PRICE
                         !block_local_stop && g_lowcol ? E.settings->sml :
#endif
                         E.settings->smt;
    if (sc < cutoff && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se, cutoff - sc, f[1])
#endif
    ) {
      { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; }
    }
  }
#ifdef TINY_CPP_FEEDBACK
  if (!floor_split_bought)
#endif
  if (!E.lossless && !photo_stop && try_none && !bad_alpha_parent && lvl >= 1 && lvl <= E.settings->spl && (lvl == 1 ? E.settings->sp8 : E.settings->sp) && (lvl != 2 || !E.settings->sm)) {     // good-enough block: do not search smaller partitions
    long se = 0;
    for (int p = 0; p < 3; p++) for (int r = 0; r < n >> shift_y(p); r++) for (int c = 0; c < n >> shift_x(p); c++) { int d = E.src[p][plane_y(p, y) + r][plane_x(p, x) + c] - E.rec[p][plane_y(p, y) + r][plane_x(p, x) + c]; se += d * d; }
    float q = (float)E.acq * (1.0f / 8);
    if ((float)se * 100.0f <= (lvl == 1 ? E.settings->sp8 : E.settings->sp) * q * q * (n * n) * stored_planes() / 12.0f && (E.settings->spm <= 0 || E.last_sse <= E.settings->spm * q) && (E.settings->spa <= 0 || activity(x, y, n) <= E.settings->spa * 16) && (E.settings->spr <= 0 || lvl == 1 || jn - (float)se <= E.settings->spr * E.lambda * (n * n)) && !stop_gate(x, y, n)
#ifdef TINY_CPP_FEEDBACK
        && can_stop(se)
#endif
    ) {
      { E.split[idx] = 0; set_lvl(x, y, n, lvl); return jn; }
    }
  }
#ifdef TINY_THREE_PRICE
  }
#endif
  int pc = part_ctx_dec(x, y, lvl), nsym = lvl == 1 ? 4 : 10;
  sink_t k = {0, 0};
  S(&k, E.mc.partition[pc], 0, nsym);
  jn += E.lambda * k.cost / 256.0f;
#ifdef TINY_THREE_PRICE
  int64_t tp_split_model_saving = 0, tp_split_model_work = 0; int tp_split_error = 0;
  bool tp_split_tally = false;
  int16_t tp_kind[tuning::three_price::feature_count] = {};
  // Measured split stop (three_price.hpp): stop when saving < mu x work.
  if (priced_split && !E.lossless) {
    namespace tp = tuning::three_price;
    const int64_t cost_q16 = int64_t(jn / (8 * E.lambda) * 65536.0f);
    const int64_t at = tp_blocks.price * tp::dither.q16[search_draw(x, y, lvl) >> (tuning::activation_bits - 6)] >> 16;
    int32_t f[tp::feature_count];
    tp_features->block(sb_x(x), sb_y(y), n, f);
    int64_t squares = 0, cells[64] = {}; int32_t quarter[4] = {};
    for (int p = 0; p < stored_planes(); p++) for (int r = 0; r < n >> shift_y(p); r++) for (int c = 0; c < n >> shift_x(p); c++) {
      const int d = E.src[p][plane_y(p, y) + r][plane_x(p, x) + c] - E.rec[p][plane_y(p, y) + r][plane_x(p, x) + c]; squares += d * d;
      if (whole64) cells[(r << shift_y(p) >> 3) * 8 + (c << shift_x(p) >> 3)] += d * d;
      if (!p) quarter[(r >= n / 2) * 2 + (c >= n / 2)] += d * d;
    }
    int extra[4]; tp::residual_shape(quarter, n * n, E.bl[idx].pn[0] > 0, extra);
    // In per cent, a twentieth more, over 4: sixteenths of an octave below that.
    const float error = float(squares) * 64 * 1200 / (float(E.acq) * E.acq * (n * n) * stored_planes());
    const int exact = whole64 ? tp::log2_16(uint64_t(E.bl[idx].eob[0]) + 1) : error < 3.95f ? tp::log2_16(uint64_t((error + 0.05f) * 65536)) - 18 * 16 : 0;
    tp_split_error = tp::log2_16(uint64_t((error + 0.05f) * 65536));
    const int price = tp::price_log2(tp_blocks.price);
    const int64_t work_base = !whole64 ? tp_own_work : whole64_planned > 1024 ? int64_t(whole64_planned) : 1024;
    const tp::SplitReturn &saving_model = whole64 ? tp::split_saving64 : tp::split_saving_model[lvl - 1], &work_model = whole64 ? tp::split_work64 : tp::split_work_model[lvl - 1];
    int es = tp::split_log2(&saving_model, f, 1, E.qidx, cost_q16, work_base, exact, price) + tp::more_log2(saving_model, extra);
    const int ew = tp::split_log2(&work_model, f, 1, E.qidx, cost_q16, work_base, exact, price) + tp::more_log2(work_model, extra);
    if (whole64) {
      int64_t excess = 0;
      for (int64_t cell : cells) if (cell * 32 > squares) excess += cell - squares / 32;
      es += tp::split_excess64_q16 * (tp::log2_16(uint64_t((float(excess) / jn + 0.02f) * 65536)) - 256) >> 16;
    }
    tp::log_densities(f, tp_kind);
    const int learned = tp_split_loop[whole64 ? 2 : lvl == 4].correction(tp_kind, lvl, tp_split_error);
    int e = es - ew + tp::split_bias_sixteenths + (lvl == 4 ? tp::split_bias64_sixteenths : 0) + learned;
    e = e < -24 * 16 ? -24 * 16 : e > 6 * 16 ? 6 * 16 : e;
    const int64_t share = tp::scale_exp2(65536, e);
    tp_split_model_saving = tp::scale_exp2(cost_q16, es);
    tp_split_model_work = tp::scale_exp2(work_base, ew);
    tp_split_tally = cost_q16 < (int64_t(f[0]) << 17);   // a penalised unsplit (beyond 2 bytes per pixel) teaches nothing
    const int64_t priced_saving = cost_q16 * share, priced_work = at * work_base;   // Q32 bytes
    // A split is tried with probability min(1, share / split_floor): where work is nearly free its price no longer
    // screens out the splits that hardly pay, yet they would take most of the time.
    // Relative to the block's own cost, so it holds for a 300-byte tile as for a 30 KB one (an absolute
    // byte floor dropped every split of the smallest tiles), and drawn per block (independent of the price
    // dither) so the expected work stays continuous in the saving.
    const uint32_t floor_draw = uint32_t((uint64_t(tuning::hash(tuning::BlockKey{uint32_t(frame_x(x)), uint32_t(frame_y(y)), uint32_t(lvl) + 16},
                                                                tuning::Knob::linear_work)) * tp::split_floor(price)) >> 32);   // Q16, uniform from 0
    // The floor of a block searched whole is on the saving alone: its share of work is not on the scale of the others.
    const int64_t floored = whole64 ? tp::scale_exp2(65536, es + learned) : share;
    bool stop = priced_saving < priced_work || floored < int64_t(floor_draw);
    // Four times what was expected of a block searched whole: the forecast is not made for these, most are far better split.
    if (whole64 && cost_q16 >= 64 << 16 && jn >= bytes64 * 32 * E.lambda) stop = false;
#ifdef TP_SPLIT_LOG
    if (split_log.lvl == lvl && split_log.x == x && split_log.y == y) {
      split_log.stopped = stop; split_log.cost = float(cost_q16) / 65536; split_log.own = tp_own_work; split_log.error = error; memcpy(split_log.extra, extra, sizeof extra);
      if (split_log.copy) stop = !stop;
      split_log.lvl = -1;
    }
#endif
    if (stop) {
      // The children's work is saved, their gain given up.
      if (whole) tp_whole_trial.learn(float(tp_split_model_work) * float(tp_blocks.trial_price) * (1 / 4294967296.0f) - float(tp_split_model_saving) * (1 / 65536.0f));
      E.split[idx] = 0;
      set_lvl(x, y, n, lvl);
      return jn;
    }
  }
#endif
#ifndef TINY_THREE_PRICE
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
        E.split[idx] = 0;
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
  const blk_t *parent = &E.bl[idx];
  // Wide lossless prediction uses the exact source as its reconstruction.
  const int save_recon = g_sample_depth == 8;
  if (try_none) {
    for (int p = 0; p < planes; p++) {
      if (save_recon)
        for (int r = 0; r < n >> shift_y(p); r++) memcpy(&sr[lvl][p][r * n], &E.rec[p][plane_y(p, y) + r][plane_x(p, x)], n >> shift_x(p));
      memcpy(sq[lvl][p], qcoef(p, x, y), n * n * 2 >> (p ? ss_x + ss_y : 0));
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      keep_palette_map(spm[lvl][q], q, x, y, n, false);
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
  float palette_credit[6];
  for (int i = 0; i < 6; ++i) palette_credit[i] = tp_palette_returns[i][lvl > 1].block;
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
  int children = 0;
  for (int i = 0; i < 4; i++) {
#ifdef TINY_DEV
    if (!E.settings->slog)   // the split log wants the full cost
#endif
    // The undecided children can only add rate and distortion. The existing
    // rollback below restores the parent if the split has already lost.
    if (try_none && !bad_alpha_parent && E.lambda >= 0 && js >= jn) break;
#ifdef TINY_THREE_PRICE
    if (tp_blocks.active || E.lossless) tp_race[lvl] = {try_none && !bad_alpha_parent && jn < 1e29f ? jn : 0, js, i};
#endif
    js += decide(x + (i & 1) * h, y + (i >> 1) * h, lvl - 1);
    children = i + 1;
  }
#ifdef TINY_THREE_PRICE
  // A palette is worth no more than the whole block's lead over the split: a block that is split anyway used none of it.
  // The children stop where they have lost: the rest is taken to cost as much.
  if (try_none && !E.lossless && children) {
    float lead = (js * 4 / children - jn) / (8 * E.lambda);
    if (lead < 0) lead = 0;
    for (int i = 0; i < 6; ++i) if (palette_credit[i] > lead) tp_palette_returns[i][lvl > 1].real -= palette_credit[i] - lead;
  }
  float rival = js * 4 / (children ? children : 1);
  if (exact_split) split_trial.learn(jn / (8 * E.lambda), (jn - js) / (8 * E.lambda), tp_split_start);
  // The children stop where they have lost: the rest is taken to cost as much.
  // Half of it lasts. Sixteen times both: the prior weighs two trials, for tiles differ so much.
  if (palette && children) palette->learn(16, (js * 4 / children - jn) / E.lambda, tp_own_work);
#else
  (void)children;
#endif
#ifdef TINY_CPP_FEEDBACK
  E.child_transform_search = saved_transform_search;
#endif
#ifdef TINY_THREE_PRICE
  if (tp_split_tally) {
    const float gain = jn - js;
    tp_split_loop[whole64 ? 2 : lvl == 4].tally(lvl, tp_split_error, tp_kind, gain > 0 ? int64_t(gain / (8 * E.lambda) * 65536.0f) : 0, tp_split_model_saving,
                        int64_t((tp_work - tp_split_start) >> 12), tp_split_model_work);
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
  // Four 8x8 blocks as one, against the better of split and whole block: a whole block that wins narrowly often loses to it.
  if (lvl == 2 && tp_blocks.active && g_txsel && !E.mono && children == 4 && !bad_alpha_parent && js < 1e29f) {
    const float none_cost = E.lambda * k.cost / 256.0f;
    const float least = jn < js ? jn : js, jm = eval_merged(x, y, lvl, least, none_cost) + none_cost;
    if (jm < rival) rival = jm;
    if (jm < least) {
      E.split[idx] = 0;
      const blk_t &b = E.bl[idx];
      set_mi(x, y, n, b.skip, b.ymode, block_tx_record(b, n));
      set_lvl(x, y, n, lvl);
      return jm;
    }
  }
  // Of the lead over a split that is known to the end half is real, over one that was broken off a seventh.
  if (whole) tp_whole_trial.learn((rival - jn) / (8 * E.lambda) * (children == 4 ? 0.5f : 0.15f));
#endif
  if (try_none && !bad_alpha_parent && jn <= js) {
    E.split[idx] = 0;
    for (int p = 0; p < planes; p++) {
      if (save_recon)
        for (int r = 0; r < n >> shift_y(p); r++) memcpy(&E.rec[p][plane_y(p, y) + r][plane_x(p, x)], &sr[lvl][p][r * n], n >> shift_x(p));
      memcpy(qcoef(p, x, y), sq[lvl][p], n * n * 2 >> (p ? ss_x + ss_y : 0));
    }
    for (int q = 0; q < 2; q++) if (parent->pn[q])
      keep_palette_map(spm[lvl][q], q, x, y, n, true);
    set_mi(x, y, n, parent->skip, parent->ymode, block_tx_record(*parent, n));
    set_lvl(x, y, n, lvl);
    return jn;
  }
  E.split[idx] = 1;
  return js;
}


#ifdef TINY_THREE_PRICE
#include "rect.inc"
#endif

static uint32_t search_draw(int x, int y, int lvl) {
  const tuning::BlockKey key{uint32_t(frame_x(x)), uint32_t(frame_y(y)), uint32_t(lvl)};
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

// Blocks at the right and bottom edge: one that crosses the coded frame is always split, and quarters beyond it do not exist.
static inline bool outside_frame(int x, int y) { return frame_x(x) >= coded_w() || frame_y(y) >= coded_h(); }
static inline bool crosses_frame(int x, int y, int lvl) {
  const int n = 4 << lvl;
  return frame_x(x) + n > coded_w() || frame_y(y) + n > coded_h();
}
// The split of a crossing block. Where the lower or the right half lies outside, AV1 codes one bit with the summed
// probability of the partitions that divide the block that way, without adaptation; where both do, nothing.
static TINY_WASM_SIZE void edge_split(sink_t *k, cdf_t *partition, int x, int y, int lvl) {
  const int h = 2 << lvl;
  const bool rows = !outside_frame(x, y + h), columns = !outside_frame(x + h, y);
  if (rows && columns) { S(k, partition, 3, 10); return; }
  if (!rows && !columns) return;
  static const uint8_t vertical[6] = {2, 3, 4, 6, 7, 9}, horizontal[6] = {1, 3, 4, 5, 6, 8};
  cdf_t split[2] = {0, 0};   // inverse CDF of (no split, split)
  for (const int v : columns ? vertical : horizontal) split[0] += partition[v - 1] - partition[v];
  if (k->rc) rc_sym(k->rc, 1, split, 2); else k->cost += sym_cost(split, 1);
}
static TINY_WASM_SIZE TINY_WASM_NOINLINE float decide_crossing(int x, int y, int lvl) {
  sink_t k = {0, 0};
  edge_split(&k, E.mc.partition[part_ctx_dec(x, y, lvl)], x, y, lvl);
  float cost = E.lambda * k.cost / 256.0f;
#ifdef TINY_THREE_PRICE
  // Its quarters have no parent block to follow.
  tp_blocks.rate_scale[lvl - 1] = lvl < 4 ? tp_blocks.rate_scale[lvl] : 65536;
  tp_blocks.parent_choice[lvl] = ~0u;
#endif
  const int h = 2 << lvl;
  for (int i = 0; i < 4; i++) {
    const int bx = x + (i & 1) * h, by = y + (i >> 1) * h;
    if (!outside_frame(bx, by)) cost += decide(bx, by, lvl - 1);
  }
  E.split[bl_index(lvl, x, y)] = 1;
  return cost;
}

#ifdef TP_SPLIT_LOG
static TINY_WASM_SIZE float decide_once(int x, int y, int lvl);
// Calibration: every block from level TP_SPLIT_LOG on (1: 8x8, 4: 64x64) is coded by a copy of the process too, which stops where this one splits and splits
// where it stops. One line each: level, qindex, bytes, work and error of the whole block, bytes the split saves, work it adds, features, log2 of
// the price of work in sixteenths, residual_shape().
static float decide(int x, int y, int lvl) {
  if (!tp_blocks.active || E.lossless || E.aux || lvl < TP_SPLIT_LOG || split_log.copy) return decide_once(x, y, lvl);
  static SplitLog *copy = (SplitLog *)mmap(0, sizeof(SplitLog), PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  const uint64_t start = tp_work;
  copy->own = 0;
  const pid_t child = fork();
  if (!child) {
    split_log = {x, y, lvl, true};
    const float cost = decide_once(x, y, lvl);
    split_log.result = cost; split_log.work = int64_t(tp_work - start) >> 12; *copy = split_log; _exit(0);
  }
  waitpid(child, NULL, 0);
  const SplitLog other = *copy;
  const float cost = decide_once(x, y, lvl);
  if (other.own) {
    const int64_t more = (int64_t(tp_work - start) >> 12) - other.work;
    int32_t f[tuning::three_price::feature_count];
    tp_features->block(sb_x(x), sb_y(y), 4 << lvl, f);
    fprintf(stderr, "TPS %d %d %.4f %lld %.3f %.4f %lld", lvl, E.qidx, other.cost, (long long)other.own, other.error,
            (other.stopped ? cost - other.result : other.result - cost) / (8 * E.lambda), (long long)(other.stopped ? -more : more));
    for (int v : f) fprintf(stderr, " %d", v);
    fprintf(stderr, " %d %d %d %d %d\n", tuning::three_price::price_log2(tp_blocks.price), other.extra[0], other.extra[1], other.extra[2], other.extra[3]);
  }
  return cost;
}
#define decide decide_once
#endif
static TINY_WASM_SIZE float decide(int x, int y, int lvl) {
  if (crosses_frame(x, y, lvl)) return decide_crossing(x, y, lvl);
#ifdef TINY_CPP_FEEDBACK
#ifndef TINY_THREE_PRICE
  if (E.alpha_budget_floor && measured_work(tuning::tile_work_mix) >= E.alpha_work_deadline &&
      dith(E.alpha_cutback, x, y, lvl)) {
    const auto *previous = E.settings;
    E.settings = E.alpha_budget_floor;
    const float cost = decide_block(x, y, lvl);
    E.settings = previous;
    return cost;
  }
#endif
#endif
#ifdef TINY_THREE_PRICE
  // Three-price block decision, at every partition depth: the option with the least dR + mu dW for
  // this block's own features, and every live proposal whose priced saving beats its priced work.
  // 4x4 leaves keep their parent's choice. mu is dithered per block by half an octave either way, so
  // the share of blocks taking each option moves continuously with mu (time sharing between options).
  if (tp_blocks.active && lvl >= 1) {
    namespace tp = tuning::three_price;
    const tp::Model &m = *tp_blocks.model;
    int32_t f[tp::feature_count];
    tp_features->block(sb_x(x), sb_y(y), 4 << lvl, f);
    const int64_t at = tp_blocks.price * tp::dither.q16[search_draw(x, y, lvl) >> (tuning::activation_bits - 6)] >> 16;
    int64_t r_ref = tp::dot(m.r0, f), w_ref = tp::dot(m.w0, f);
    if (r_ref < 0) r_ref = 0;
    if (w_ref < 0) w_ref = 0;
#if TP_PARENT_RATE
    tp_blocks.r_model[lvl] = r_ref;
    if (lvl < 4) r_ref = r_ref * tp_blocks.rate_scale[lvl] >> 16;
#endif
    if (lvl == 2) {
      tp_whole_trial.block_bytes = float(r_ref) * (1 / 4294967296.0f);
      tp_whole_trial.block_units = float(w_ref) * (1 / 4294967296.0f) + 1;
    }
    // Coupling: an option other than the parent block's costs kappa x the block's priced reference rate,
    // the neighbour spillover a per-block saving does not see (a block coded unlike its surroundings also
    // degrades their prediction and contexts). The superblock has no parent.
    const unsigned parent = lvl < 4 ? tp_blocks.parent_choice[lvl + 1] : ~0u;
    const int64_t coupling = lvl < 4 ? (r_ref >> 16) * tp::coupling_q16 : 0;
    unsigned best = 0;
    int64_t best_cost = parent != 0 ? coupling : 0, best_r = 0, best_w = 0;
    for (unsigned o = 1; o < tp_blocks.count; ++o) {
      const int64_t r = tp::delta(m.dr[o], f, r_ref, 2 * lvl + 4), w = tp::delta(m.dw[o], f, w_ref, 2 * lvl + 4);
      const int64_t cost = tp::lagrangian(at, r, w) + (o != parent ? coupling : 0);
      if (cost < best_cost) { best_cost = cost; best = o; best_r = r; best_w = w; }
    }
    const auto *previous = E.settings;
    const float previous_probe = E.split_probe_share, previous_angle = E.chroma_angle_share;
    tiny_settings tuned;
    E.settings = &tp_blocks.option[best];
    if constexpr (tp::proposal_prices.live != 0) {
      // saving x rate against priced work price x work fraction x work, both Q32 bytes
      const int64_t rate = r_ref + best_r, work = w_ref + best_w;
      const int64_t priced_rate = rate >> 16, priced_work = (at * (work >> 32)) >> 16;
      bool copied = false;
      for (uint32_t live = tp::proposal_prices.live; live; live &= live - 1) {
        const unsigned p = __builtin_ctz(live);
        if (priced_rate * tp_blocks.proposal_saving[p] > priced_work * tp_blocks.proposal_work[p]) {
          if (!copied) { tuned = *E.settings; copied = true; E.settings = &tuned; }
          tp::apply_proposal(tuned, p);
        }
      }
    }
    tp_blocks.parent_choice[lvl] = best;
    if (lvl == 4) whole64_planned = float((w_ref + best_w) >> 32);
    const tp::Config chosen = tp::config(tp::options.config[best]);
    const double extras = chosen.extras;
    E.split_probe_share = float(tp_blocks.probe_share * extras);
    E.chroma_angle_share = float(tp_blocks.angle_share * extras);
    // The work-gated trials (spare parent trials, bought 8x8 floor splits, reserved candidates) belong to
    // the option, not to a deadline: options without extras run limited, as the stock search does once
    // its allowance is spent; mu decides which blocks buy them.
    const bool previous_limited = E.block_work_limited;
    E.block_work_limited = tp::limited(chosen);
    const bool divisible = lvl && !E.lossless && !E.aux;
    if (divisible) open_node(x, y, lvl);
    float cost = decide_block(x, y, lvl);
    if (divisible) cost = decide_rect(x, y, lvl, cost);
    if (divisible && (lvl == 2 || lvl == 3)) cost = late_whole(x, y, lvl, cost);
    if (divisible && lvl == 4 && !whole64_done) whole64_level.learn(cost / (8 * E.lambda));
    if (divisible && lvl == 4 && !whole64_done) cost = offer_whole64(x, y, cost);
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
#ifdef TINY_THREE_PRICE
    // Only a forced configuration (calibration) gets here with a floor.
    if (tp_force >= 0 && E.budget_floor && reserves_candidates()) E.block_work_limited = false;
#else
    if (E.budget_floor && reserves_candidates()) {
      const int end_cell = morton(sb_x(x) >> 2, sb_y(y) >> 2) + (1 << (2 * lvl));
      const double unvisited = (256 - end_cell) / 256.0;
      E.candidate_work_deadline = E.block_work_deadline - 0.38 * E.superblock_work_allowance * unvisited;
      E.block_work_limited = measured_work(tuning::tile_work_mix) >= E.block_work_deadline;
    }
    if (E.budget_floor &&
        (E.block_work_limited || (!reserves_candidates() &&
         measured_work(tuning::tile_work_mix) >= E.block_work_deadline))) {
      E.block_work_limited = true;
      E.settings = E.cheap_budget_floor && dith(E.lossy_cutback, x, y, lvl)
          ? E.cheap_budget_floor : E.budget_floor;
      const float cost = decide_block(x, y, lvl);
      E.settings = previous;
      if (reserves_candidates()) E.block_work_limited = previous_limit;
      return cost;
    }
#endif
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
    if (reserves_candidates()) E.block_work_limited = previous_limit;
#endif
    return cost;
  }
  return decide_block(x, y, lvl);
}
#ifdef TP_SPLIT_LOG
#undef decide
#endif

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
static uint8_t w_skip[MIH][MI], w_ymode[MIH][MI], w_tx[MIH][MI];
static uint8_t w_aec[3][MI], w_lec[3][MIH];      // above / left entropy contexts per 4-px cell

#ifdef TINY_WIDE_LOSSLESS
static bool writing_endpoint_trial;

static TINY_TP_APART void inverse_wht_lift(int a, int c, int d, int b, int *out, int stride) {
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

static TINY_TP_SIZE TINY_TP_APART void forward_endpoint_wht(const int *residual, int16_t *levels) {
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

static TINY_TP_SIZE TINY_WASM_NOINLINE int write_clipped_txb(sink_t *writer, int plane, unsigned lower, unsigned upper,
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

static TINY_TP_APART int write_lossless_txb(sink_t *writer, int plane, int x, int y, const int16_t *levels,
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
static uint8_t lossless_segments[MIH][MI];
static uint32_t identity_baseline_bits[MIH][MI];
static bool record_identity_baseline;

static uint32_t lossless_rate_position(const rc_t *rc) {
  return uint32_t(rc->n) * 2048 + rc->cnt * 256 - int(256 * flog2((float)rc->rng));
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

static TINY_TP_SIZE int lossless_identity_candidate(int x, int y, int n, const blk_t *block,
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

#ifdef TINY_THREE_PRICE
#include "filter_trial.hpp"
static int cdef_index = -1;   // to be written with the superblock's first coded block; -1: none (left)
// The decided block at (x, y) of the superblock and its size as a level.
static TINY_WASM_SIZE const blk_t &leaf(int x, int y, int &lvl) {
  for (lvl = 4;; --lvl) {
    const int at = bl_index(lvl, x, y), start = -(4 << lvl);
    if (E.split[at] > 1) return rect_block(x, y, split_cell(lvl, E.split[at]));
    if (!lvl || !(E.split[at] || crosses_frame(SBX + ((x - SBX) & start), SBY + ((y - SBY) & start), lvl))) return E.bl[at];
  }
}
// The superblock's CDEF index, from up to eight coded 8x8 cells. They keep away from its edges, where the filter reaches
// samples that are not decided yet; steps of 17 spread them over the 6x6 cells left.
static TINY_WASM_SIZE int choose_cdef(const fhdr_t &f) {
  using namespace filter_trial;
  int change = 0, taken = 0;
  for (int i = 0, at = 7; i < 36 && taken < 8; ++i, at = (at + 17) % 36) {
    const int cx = 8 + at % 6 * 8, cy = 8 + at / 6 * 8, x = SBX + cx, y = SBY + cy;
    int lvl;
    if (cx + 10 > visible_width() || cy + 10 > visible_height() || leaf(x, y, lvl).skip) continue;
    ++taken;
    const int planes = E.mono || E.grey ? 1 : 3;
    int strength = f.cdef_y_pri;
    static const uint8_t halved[8] = {7, 0, 2, 4, 5, 6, 6, 6};   // the direction where only the width is halved
    const int dir = strength | f.cdef_uv_pri ? direction(&E.rec[0][y][x], strength) : 0, chroma_dir = ss_x > ss_y ? halved[dir] : dir;
    for (int p = 0; p < planes; ++p)
      change += error_change(&E.rec[p][plane_y(p, y)][plane_x(p, x)], &E.src[p][plane_y(p, y)][plane_x(p, x)], p ? 8 >> ss_x : 8, p ? 8 >> ss_y : 8, p ? f.cdef_uv_pri : strength, p ? f.cdef_uv_sec : f.cdef_y_sec,
                             f.damping_minus_3 + (p ? 2 : 3), !(p ? f.cdef_uv_pri : f.cdef_y_pri) ? 0 : p ? chroma_dir : dir);
    WK(sad_px, 130 + 100 * planes);
  }
  return change > 0;
}
#include "restore.inc"
#endif

#ifdef TINY_THREE_PRICE
// Coefficients and contexts of one transform block of w x h samples at (x, y) in plane p; a skipped block only clears the contexts.
// `context`: the first of the all-zero flag's contexts for chroma, below 0 for a luma block's further split transforms.
static TINY_WASM_SIZE void write_plane(sink_t *k, int p, int x, int y, int w, int h, const int16_t *lev, int eob, int type, int ymode, bool skip, int context) {
  uint8_t *const a = &w_aec[p][x >> 2], *const l = &w_lec[p][y >> 2];
  int sign = 0, top = 0, left = 0, state = 0;
  const auto count = [&](const uint8_t *c, int n, int &any) { for (int j = 0; j < n; ++j) { const int s = c[j] >> 3; sign += s == 1 ? -1 : s == 2; any |= p ? c[j] != 0 : c[j] & 7; } };
  if (!skip) {
    count(a, w >> 2, top); count(l, h >> 2, left);
    const int dctx = sign < 0 ? 1 : sign ? 2 : 0;
    context = context < 0 ? txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left] : p ? context + top + left : 0;
    state = E.lossless ? write_lossless_txb(k, p, x, y, lev, eob, ymode, context, dctx)
          : w == h ? code_txb(k, p, ilog2(w), lev, eob, type, ymode, context, dctx)
                   : code_coefficients(k, p, ilog2(w), ilog2(h), lev, eob, type, ymode, context, dctx);
  }
  memset(a, state, w >> 2); memset(l, state, h >> 2);
}
// Chroma of a block: transforms end at 32 samples, so a larger area is a row or a column of them, or both.
static TINY_WASM_SIZE void write_chroma(sink_t *k, const RectBlock &c, int p, const blk_t &b) {
  const int w = c.w > 32 ? 32 : c.w, h = c.h > 32 ? 32 : c.h, across = c.w / w, parts = across * (c.h / h);
  for (int i = 0; i < parts; ++i) {
    const int16_t *lev = c.levels(p) + i * w * h;
    int eob = b.eob[p];
    if (parts > 1 && eob) for (eob = 1024; eob && !lev[scan_tab[3][eob - 1]];) --eob;
    write_plane(k, p, c.x + i % across * 32, c.y + i / across * 32, w, h, lev, eob, uv_txtype(b.uvmode, c.longest() > 5 ? 5 : c.longest()), b.ymode, b.skip, parts > 1 ? 10 : 7);
  }
}
#endif

static TINY_WASM_SIZE void write_block(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, lg = lvl + 2, idx = bl_index(lvl, x, y), x4 = x >> 2, y4 = y >> 2, u = n >> 2;
  blk_t *b = &E.bl[idx];
  sink_t k = {rc, 0};
  int sc = (has_above(y) ? w_skip[y4 - 1][x4] : 0) + (has_left(x) ? w_skip[y4][x4 - 1] : 0);
  S(&k, E.mc.skip[sc], b->skip, 2);
#ifdef TINY_THREE_PRICE
  if (!b->skip && cdef_index >= 0) { BIT(&k, cdef_index); cdef_index = -1; }
#endif
#ifdef TINY_WIDE_LOSSLESS
  int16_t identity_levels[16 * 16];
  int identity_eob = 0, identity_sign = 0;
  if (writing_identity_trial) {
    const int above = has_above(y) ? lossless_segments[y4 - 1][x4] : -1;
    const int left = has_left(x) ? lossless_segments[y4][x4 - 1] : -1;
    const int corner = has_left(x) && has_above(y) ? lossless_segments[y4 - 1][x4 - 1] : -1;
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
  int am = has_above(y) ? w_ymode[y4 - 1][x4] : DC_PRED, lm = has_left(x) ? w_ymode[y4][x4 - 1] : DC_PRED;
  S(&k, E.mc.kf_y[intra_ctx[am]][intra_ctx[lm]], b->ymode, 13);
  if (n >= 8 && is_directional(b->ymode)) S(&k, E.mc.angle_delta[b->ymode - 1], b->ad + 3, 7);
  int cfl_ok = E.lossless ? n == 4 : n <= 32;   // lossless 4:4:4: CfL only where the chroma residual is 4x4
  if (!E.mono && has_chroma(x, y, n)) S(&k, E.mc.uv[cfl_ok][b->ymode], b->uvmode, cfl_ok ? 14 : 13);
  if (!E.mono && has_chroma(x, y, n) && b->uvmode == UV_CFL) cfl_alpha_symbols(&k, b->cfl_js, b->cfl_idx);
  if (!E.mono && n >= 8 && is_directional(b->uvmode)) S(&k, E.mc.angle_delta[b->uvmode - 1], b->uad + 3, 7);
  pal_info(&k, w_lvl, x, y, n, b);
  fi_syntax(&k, n, b);
  pal_maps(&k, x, y, n, b);
  tx_depth_sym(&k, w_tx, x, y, n, b->txsp);
#ifdef TINY_THREE_PRICE
  const bool skipped = b->skip;
#else
  constexpr bool skipped = false;
#endif
#ifdef TINY_WIDE_LOSSLESS
  const bool record_rate = record_identity_baseline && !b->skip && n <= 16 && (n == 4 || b->pn[0]);
  const uint32_t start_rate = record_rate ? lossless_rate_position(rc) : 0;
  if (identity_eob) {
    E.lossless = false;
    const int state = code_txb(&k, 0, lg, identity_levels, identity_eob, TX_IDTX,
                               lossless_identity_direction(b), 0, identity_sign);
    E.lossless = true;
    memset(w_aec[0] + x4, state, u);
    memset(w_lec[0] + y4, state, u);
  } else
#endif
#ifndef TINY_THREE_PRICE
  if (!b->skip)
#endif
  {
    for (int p = 0; p < (E.mono || !has_chroma(x, y, n) ? 1 : 3); p++) {
      if (E.lossless && n > 4 && !skipped) {           // lossless palette block with residual: 4x4 WHT blocks in raster order
        for (int r4 = 0; r4 < u; r4++) for (int c4 = 0; c4 < u; c4++) {
          int cx = x4 + c4, cy = y4 + r4;
          const int16_t *lev = qcoef(p, cx * 4, cy * 4);
          int eob = wht_eob(lev);
#ifdef TINY_THREE_PRICE
          write_plane(&k, p, cx * 4, cy * 4, 4, 4, lev, eob, 0, b->ymode, false, p ? 10 : -1);   // chroma: block larger than its transform
#else
          uint8_t *a = &w_aec[p][cx], *l = &w_lec[p][cy];
          int sa = *a >> 3, sl = *l >> 3, dcs = (sa == 1 ? -1 : sa == 2 ? 1 : 0) + (sl == 1 ? -1 : sl == 2 ? 1 : 0);
          int top = *a & 7, left = *l & 7;
          int sctx = p ? 10 + (*a != 0) + (*l != 0) : txb_skip_ctx4[top > 4 ? 4 : top][left > 4 ? 4 : left];   // chroma: block larger than its transform
          int cul = write_lossless_txb(&k, p, cx * 4, cy * 4, lev, eob, b->ymode, sctx,
                                      dcs < 0 ? 1 : dcs == 0 ? 0 : 2);
          *a = cul; *l = cul;
#endif
        }
        continue;
      }
#ifdef TINY_THREE_PRICE
      if (p && (ss_x || n == 64)) write_chroma(&k, RectBlock(ss_x ? x & ~7 : x, ss_y ? y & ~7 : y, lvl).chroma(), p, *b);
      else if (!p && b->txsp && !skipped) for (int i = 0; i < 4; ++i) {   // luma as four transform blocks
        const int h = n >> 1, cx = x + (i & 1) * h, cy = y + (i >> 1) * h;
        write_plane(&k, 0, cx, cy, h, h, qcoef(0, cx, cy), b->eob4[i], b->tt4[i], b->ymode, false, -1);
      } else write_plane(&k, p, x, y, n, n, qcoef(p, x, y), b->eob[p], p ? uv_txtype(b->uvmode, lg) : b->txtype, b->ymode, skipped, 7);
    }
  }
#else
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
#endif
#ifdef TINY_WIDE_LOSSLESS
  if (record_rate) identity_baseline_bits[y4][x4] = lossless_rate_position(rc) - start_rate;
#endif
#ifdef TINY_STATS
#ifdef TINY_WIDE_LOSSLESS
  if (!writing_endpoint_trial && !writing_identity_trial)
#endif
  ts_block(b, lvl);
#endif
  for (int r = 0; r < u; r++) for (int c = 0; c < u; c++) { w_lvl[y4 + r][x4 + c] = lvl; w_skip[y4 + r][x4 + c] = b->skip; w_ymode[y4 + r][x4 + c] = b->ymode; w_tx[y4 + r][x4 + c] = block_tx_record(*b, n); }
}

#ifdef TINY_THREE_PRICE
#include "rect_write.inc"
#endif
static TINY_WASM_SIZE void write_tree(rc_t *rc, int x, int y, int lvl) {
  int n = 4 << lvl, idx = bl_index(lvl, x, y);
  if (lvl == 0) { write_block(rc, x, y, 0); return; }
  const bool crossing = crosses_frame(x, y, lvl);
  int x4 = x >> 2, y4 = y >> 2;
  int ab = has_above(y) && level_above(w_lvl[y4 - 1][x4]) < lvl, lf = has_left(x) && level_left(w_lvl[y4][x4 - 1]) < lvl;
  int pc = (lvl - 1) * 4 + lf * 2 + ab;
#ifdef TINY_THREE_PRICE
  if (E.split[idx] > 1) {
    sink_t k = {rc, 0};
    S(&k, E.mc.partition[pc], rect_partition(E.split[idx]), lvl == 1 ? 4 : 10);
    for (int part = 0; part < rect_parts(E.split[idx]); ++part) write_rect(rc, RectBlock(x, y, lvl, E.split[idx], part));
    return;
  }
#endif
  int sp = crossing || E.split[idx];
  sink_t k = {rc, 0};
  if (crossing) edge_split(&k, E.mc.partition[pc], x, y, lvl);
  else S(&k, E.mc.partition[pc], sp ? 3 : 0, lvl == 1 ? 4 : 10);
  if (!sp) { write_block(rc, x, y, lvl); return; }
  int h = n >> 1;
  for (int i = 0; i < 4; i++) {
    const int bx = x + (i & 1) * h, by = y + (i >> 1) * h;
    if (!crossing || !outside_frame(bx, by)) write_tree(rc, bx, by, lvl - 1);
  }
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

// ================================================================ rolling window
// What the row of superblocks above leaves behind, per frame column: the reconstruction's bottom row, and per 4x4 cell
// the block state the next row reads as context. The left neighbours stay in the window.
static uint8_t line_rec[3][MAX_FRAME_WIDTH + 128];
enum { MAX_CELLS = MAX_FRAME_WIDTH / 4 };
struct WriterLine { uint8_t skip[MAX_CELLS], ymode[MAX_CELLS], tx[MAX_CELLS], lvl[MAX_CELLS], aec[3][MAX_CELLS], palette[MAX_CELLS], segment[MAX_CELLS]; };
static WriterLine main_line;
static WriterLine *writer_line = &main_line;

template<typename T>
static void shift_columns(T (*plane)[FW], int last = SBX + 63) {   // the last superblock's right column and top corner become the left neighbours
  for (int r = SBY - 1; r < SBY + 64; ++r) plane[r][SBX - 1] = plane[r][last];
}
static TINY_WASM_SIZE void enter_cells(uint8_t (*cells)[MI], const uint8_t *line) {
  for (int r = SBY / 4 - 1; r < SBY / 4 + SB4; ++r) cells[r][SBX / 4 - 1] = cells[r][SBX / 4 + SB4 - 1];
  memcpy(&cells[SBY / 4 - 1][SBX / 4], line + sb_left / 4, SB4);
}
static TINY_WASM_SIZE void leave_cells(const uint8_t (*cells)[MI], uint8_t *line) {
  memcpy(line + sb_left / 4, &cells[SBY / 4 + SB4 - 1][SBX / 4], SB4);
}
// Contexts of the entropy coder at the superblock (sb_left, sb_top), for the frame or for a trial stream.
static TINY_WASM_SIZE void enter_writer(void) {
  WriterLine &line = *writer_line;
  enter_cells(w_skip, line.skip); enter_cells(w_ymode, line.ymode); enter_cells(w_tx, line.tx); enter_cells(w_lvl, line.lvl);
#ifdef TINY_WIDE_LOSSLESS
  if (writing_identity_trial) enter_cells(lossless_segments, line.segment);
#endif
  for (int p = 0; p < 3; ++p) memcpy(w_aec[p] + SBX / 4, line.aec[p] + (sb_left >> shift_x(p)) / 4, SB4);
  memcpy(above_palette + SBX / 4, line.palette + sb_left / 4, SB4);
  if (sb_left == 0) memset(w_lec, 0, sizeof w_lec);
}
static TINY_WASM_SIZE void leave_writer(void) {
  WriterLine &line = *writer_line;
  leave_cells(w_skip, line.skip); leave_cells(w_ymode, line.ymode); leave_cells(w_tx, line.tx); leave_cells(w_lvl, line.lvl);
#ifdef TINY_WIDE_LOSSLESS
  if (writing_identity_trial) leave_cells(lossless_segments, line.segment);
#endif
  for (int p = 0; p < 3; ++p) memcpy(line.aec[p] + (sb_left >> shift_x(p)) / 4, w_aec[p] + SBX / 4, SB4 >> shift_x(p));
  for (int c = SBX / 4; c < SBX / 4 + SB4; ++c)
    line.palette[c - SBX / 4 + sb_left / 4] = blk_at(w_lvl, c, SBY / 4 + SB4 - 1)->pn[0] > 0;
  // Read all records first: blk_at takes the left ones from left_blocks.
  for (int r = SBY / 4; r < SBY / 4 + SB4; ++r) left_blocks[r] = *blk_at(w_lvl, SBX / 4 + SB4 - 1, r);
}
static TINY_WASM_SIZE void enter_superblock(int x, int y) {
  place_superblock(x, y);
  ptag_uv = -1;   // the prepared palette block belongs to the last superblock's coordinates
  for (int p = 0; p < (E.mono ? 1 : 3); ++p) {
    shift_columns(E.rec[p], plane_x(p, SBX + 63));
    memcpy(&E.rec[p][SBY - 1][SBX], line_rec[p] + (x >> shift_x(p)), 128);
  }
  enter_cells(E.mi_skip, main_line.skip); enter_cells(E.mi_ymode, main_line.ymode); enter_cells(E.mi_tx, main_line.tx);
  enter_cells(mi_lvl, main_line.lvl);
  enter_writer();
  load_source(frame_reader);
}
static TINY_WASM_SIZE void leave_superblock(void) {
  for (int p = 0; p < (E.mono ? 1 : 3); ++p) memcpy(line_rec[p] + (sb_left >> shift_x(p)), &E.rec[p][plane_y(p, SBY + 63)][SBX], 64 >> shift_x(p));
  leave_writer();
#ifdef TINY_KEEP_RECON
  if (g_sample_depth == 8) for (int p = 0; p < (E.mono ? 1 : 3); ++p) {   // smaller planes keep the stride
    const int sx = shift_x(p), sy = shift_y(p);
    for (int r = 0; r < (visible_height() + sy) >> sy; ++r)
      memcpy(kept_recon[E.aux] + ((size_t)p * frame_h + (sb_top >> sy) + r) * frame_w + (sb_left >> sx), &E.rec[p][SBY + r][SBX], (visible_width() + sx) >> sx);
    if (!E.aux) for (int r = 0; r < 64 >> sy; ++r) if ((sb_top >> sy) + r < tiny_cdef.rows >> sy)
      memcpy(tiny_cdef.plane[p] + ((sb_top >> sy) + r) * tiny_cdef.stride + (sb_left >> sx), &E.rec[p][SBY + r][SBX], ((visible_width() + 7) & ~7) >> sx);
  }
#endif
}

#ifdef TINY_WIDE_LOSSLESS
// Alternative codings of a lossless frame: the same decisions written again, with residuals moved outward at the sample
// range's ends or with identity transforms. The decisions of the last superblocks are kept until the group is full, then
// every trial writes the group with its own coder, contexts and line state, so memory does not depend on the frame.
static ReplayBlock (&replay_group)[REPLAY_GROUP] = superblock_store.replay;
static unsigned replay_count;
struct LosslessTrial {
  bool active, identity;
#ifdef TINY_THREE_PRICE
  uint64_t work;   // spent on writing it
#endif
  rc_t rc;
  WriterLine line;
  ModeCtx mc; CoefCtx cc;
  cdf_t fi_cdf[4][3], fim_cdf[6], segment_cdf[3][9];
  uint8_t skip[MIH][MI], ymode[MIH][MI], tx[MIH][MI], lvl[MIH][MI], segments[MIH][MI], lec[3][MIH];
  blk_t left[MIH];
  decltype(rdoq_tables) tables;
  unsigned tables_ready;
};
static LosslessTrial lossless_trials[2];

static TINY_WASM_SIZE void swap_writer(LosslessTrial &t) {
  swap_state(E.mc, t.mc); swap_state(E.cc, t.cc); swap_state(E.fi_cdf, t.fi_cdf); swap_state(E.fim_cdf, t.fim_cdf);
  swap_state(w_skip, t.skip); swap_state(w_ymode, t.ymode); swap_state(w_tx, t.tx); swap_state(w_lvl, t.lvl);
  swap_state(w_lec, t.lec); swap_state(left_blocks, t.left);
  if (t.identity) {
    swap_state(lossless_segments, t.segments); swap_state(lossless_segment_cdf, t.segment_cdf);
    // The identity trial prices its candidates with tables of its own coder; the endpoint trial uses the frame's.
    swap_state(rdoq_tables, t.tables); swap_state(rdoq_tables_ready, t.tables_ready);
  }
}
// Expects the frame's writer state freshly reset.
static TINY_WASM_SIZE void start_lossless_trial(LosslessTrial &t, bool identity) {
  const auto keep = [](auto &to, const auto &from) { memcpy(&to, &from, sizeof to); };
  memset(&t.line, 0, sizeof t.line);
  t.active = true;
#ifdef TINY_THREE_PRICE
  t.work = 0;
#endif
  t.identity = identity;
  rc_init(&t.rc);
  keep(t.mc, E.mc); keep(t.cc, E.cc); keep(t.fi_cdf, E.fi_cdf); keep(t.fim_cdf, E.fim_cdf);
  keep(t.skip, w_skip); keep(t.ymode, w_ymode); keep(t.tx, w_tx); keep(t.lvl, w_lvl); keep(t.lec, w_lec);
  memset(t.segments, 0, sizeof t.segments);
  keep(t.segment_cdf, lossless_segment_defaults);
  t.tables_ready = 0;
}
static TINY_WASM_SIZE void record_replay(void) {
  ReplayBlock &r = replay_group[replay_count++];
  r.x = sb_left; r.y = sb_top;
  memcpy(r.qc, E.qc, sizeof r.qc);
  for (int p = 0; p < 2; ++p) copy_palette_map(r.pm[p], 64, &E.pm[p][SBY][SBX], FW, 64);
  memcpy(r.bl, E.bl, sizeof r.bl);
  memcpy(r.split, E.split, sizeof r.split);
  for (int i = 0; i < SB4; ++i) memcpy(r.baseline[i], &identity_baseline_bits[SBY / 4 + i][SBX / 4], sizeof r.baseline[i]);
}
// Writes the kept superblocks into every trial. A trial that reaches `limit` bytes cannot win any more.
static TINY_WASM_SIZE void replay_superblocks(size_t limit) {
  const bool recording = record_identity_baseline;
  record_identity_baseline = false;
  const int left = sb_left, top = sb_top;
#if !defined(TINY_STATS) || defined(TINY_THREE_PRICE)
  const auto samples = sample_work, coding = coding_work;   // the search's work limits do not see the trials
#ifdef TINY_THREE_PRICE
  const auto units = tp_work;
#endif
#endif
  for (LosslessTrial &t : lossless_trials) {
    if (!t.active) continue;
#ifdef TINY_THREE_PRICE
    const uint64_t start = tp_work;
#endif
    writing_identity_trial = t.identity;
    writing_endpoint_trial = !t.identity;
    swap_writer(t);
    writer_line = &t.line;
    for (unsigned i = 0; i < replay_count && t.rc.n < limit; ++i) {
      const ReplayBlock &r = replay_group[i];
      place_superblock(r.x, r.y);
      memcpy(E.qc, r.qc, sizeof r.qc);
      for (int p = 0; p < 2; ++p) copy_palette_map(&E.pm[p][SBY][SBX], FW, r.pm[p], 64, 64);
      memcpy(E.bl, r.bl, sizeof r.bl);
      memcpy(E.split, r.split, sizeof r.split);
      for (int k = 0; k < SB4; ++k) memcpy(&identity_baseline_bits[SBY / 4 + k][SBX / 4], r.baseline[k], sizeof r.baseline[k]);
      load_source(frame_reader);
      enter_writer();
      write_tree(&t.rc, SBX, SBY, 4);
      leave_writer();
    }
#ifdef TINY_THREE_PRICE
    t.work += tp_work - start;
#endif
    if (t.rc.n >= limit) { t.active = false; tiny_output_drop(t.rc); }
    swap_writer(t);
  }
  writer_line = &main_line;
  writing_identity_trial = writing_endpoint_trial = false;
  record_identity_baseline = recording;
  replay_count = 0;
  sb_left = left; sb_top = top;
#if !defined(TINY_STATS) || defined(TINY_THREE_PRICE)
  sample_work = samples; coding_work = coding;
#ifdef TINY_THREE_PRICE
  tp_work = units;
#endif
#endif
}
// Only the smallest coding goes on when the space left could run out before the next group is written: another
// coding of 16 superblocks takes at most 25 chunks. The frame's own coder keeps counting, its contexts steer the search.
static TINY_TP_SIZE void thin_lossless_trials(rc_t &rc) {
  ByteStream *all[3] = {&rc, &lossless_trials[0].rc, &lossless_trials[1].rc}, *best = nullptr;
  bool alive[3] = {!rc.lost, lossless_trials[0].active, lossless_trials[1].active};
  unsigned count = 0;
  for (int i = 0; i < 3; ++i) if (alive[i]) { ++count; if (!best || all[i]->n < best->n) best = all[i]; }
  if (count < 2 || tiny_output.count - tiny_output.used >= 25 * count) return;
  for (int i = 0; i < 3; ++i) if (alive[i] && all[i] != best) {
    tiny_output_drop(*all[i]);
    if (i) lossless_trials[i - 1].active = false;
  }
}
#endif

#ifdef TINY_CPP_FEEDBACK
static double measured_work(tuning::WorkMix mix) {
#ifdef TINY_THREE_PRICE
  (void)mix;
  return double(tp_work) / 4096;   // exact: the counter sum is an integer in Q12
#elif defined(TINY_STATS)
  const auto samples = tiny_wk[WK_pred_px] + tiny_wk[WK_edge_px] + tiny_wk[WK_tx_px] +
    tiny_wk[WK_fdct_lee] + tiny_wk[WK_fmm_ops] + tiny_wk[WK_itx_px] + tiny_wk[WK_cfl_px] +
    tiny_wk[WK_sad_px] + tiny_wk[WK_pal_prep_px] + tiny_wk[WK_pal_build_ops] + tiny_wk[WK_pal_fill_px] +
    768 * tiny_wk[WK_leaf] + E.transform_setup_cost * tiny_wk[WK_cp] +
    E.tiny_transform_setup_cost * tiny_wk[WK_cp4];
  const auto coding = tiny_wk[WK_rdoq_coef] + tiny_wk[WK_pal_map_px] + tiny_wk[WK_txb_coef] +
    tiny_wk[WK_rc_sym] + tiny_wk[WK_br];
  return tuning::operation_work(samples, coding, mix);
#else
  return tuning::operation_work(sample_work + uint64_t(E.transform_setup_cost) * transform_calls +
                                uint64_t(E.tiny_transform_setup_cost) * tiny_transform_calls,
                                coding_work, mix);
#endif
}
#endif

// ================================================================ frame driver

// Defensive invariant check: never emit an invalid alpha frame (fully transparent and opaque samples are exact).
static bool alpha_exact;

// Encodes frame_input (4:4:4) into an OBU stream. Returns size.
#ifdef TINY_THREE_PRICE
static tuning::three_price::Model tp_model;
static FrameStats tp_stats;   // colour's, when tiny_tp_plan() has measured it
static bool tp_measured;

// The first pass over a frame whose search is priced.
static TINY_WASM_SIZE void measure_lossy(FrameStats &stats) {
  const int64_t steps = int64_t(frame_w - 1) * frame_h + int64_t(frame_w) * (frame_h - 1);   // between neighbours
  StatsWanted want = {};
  want.content = true;
  want.colours = E.aux || E.settings->photo || E.settings->ief == 2;
  if (!E.aux) {
    want.neutral = (int64_t)(E.settings->gcd * frame_w * frame_h);
    want.flat = (int64_t)(E.settings->afl * steps);
    want.hard = (int64_t)(E.settings->abg * steps);
  }
  tp_ctl.gather(sb_columns() * sb_rows(), E.aux);
  measure_frame(stats, want, [] { tp_ctl.add(superblock_index(), superblock_features()); });
}
static int subsampling, coded_subsampling;   // for the next images; of the last colour frame
extern "C" void tiny_subsample(int mode) { subsampling = mode; }
static void set_subsampling(bool colour) { ss_x = colour && subsampling != TINY_444; ss_y = colour && subsampling == TINY_420; }
extern "C" int tiny_subsampled(void) { return coded_subsampling; }
// What the same choices take with fewer chroma samples: 7/8 of 4:4:4's work in 4:2:0, 15/16 in 4:2:2 (work at equal prices on 29
// photo tiles, settings 1 to .5). Only the time target follows it.
static int64_t sampled_work(int64_t work) { return work * (16 - ss_x - ss_y) >> 4; }
static double effort_setting = -1;   // three_price.hpp; below 0: speed alone
static bool effort_alone;
extern "C" void tiny_effort(double effort, int alone) { effort_setting = effort; effort_alone = effort >= 0 && alone; }
// `spent`: work of an exact alpha frame coded before, off the budget. `keep_price`: colour set it.
static TINY_WASM_SIZE void start_controller(double speed, int64_t spent, bool keep_price) {
  namespace tp = tuning::three_price;
  // Effort alone has a price and no target.
  const int64_t budget = effort_alone ? 0 : sampled_work(tp::budget(speed) * (int64_t(frame_w) * frame_h) / 65536);
  const int price = tp::effort_exponent(speed);
  tp_ctl.dearest = effort_setting >= 0 ? tp::effort_exponent(effort_setting) : tp::price_end;
  tp_ctl.cheapest = (price < tp_ctl.dearest ? price : tp_ctl.dearest) - 80;
  tp_ctl.start(tp_model, tp::calibration.option_count, budget - spent, keep_price);
}
#endif

#ifdef TINY_THREE_PRICE
// Lossless has no controller: the price of work follows from the setting alone.
static int lossless_price_exponent(double speed) { return -176 - int(144 * (1 - speed)); }
#endif
#ifdef TINY_THREE_PRICE
// The error a bit must save, relative to the squared DC step, that belongs to a quantizer. From qindex 152 up it rises to
// twice as much at 252: with coarse steps the coefficients that are left are few and dear.
static TINY_WASM_SIZE float relative_price(int qindex) { return 0.0286f * (qindex > 152 ? float(qindex - 52) / 100 : 1); }
struct ErrorPrice { int qindex; float lambda; };   // lambda: before the setting `lam`
// The one front end of the quality scale: dB -> price of a bit in squared error -> the quantizer that goes with that price.
// The price is continuous; between two quantizers it does the rest. Everything else in the encoder follows from the two.
static TINY_TP_APART TINY_WASM_SIZE ErrorPrice error_price(tiny_quality quality) {
  if (!dc_q[0]) fill_quantizers();   // every encode comes by here before it needs them
  if (tiny_exact(quality)) return {0, 1};
  constexpr double octave = 2.46, one = 55.0;   // dB per factor 2; where the price is 1
  double e = (one - quality.db) / octave;
  e = e < 0.87 ? 0.87 : e > 16.66 ? 16.66 : e;   // of the finest and the coarsest quantizer
  const float lambda = float(tuning::exp2_delta(e));
  const auto usual = [](int i) { return relative_price(i) * dc_q[i] * dc_q[i]; };
  int i = 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
  while (i < 255 && usual(i) * usual(i + 1) < lambda * lambda) ++i;
  return {i, lambda};
}
int tiny_qindex(tiny_quality quality) { return error_price(quality).qindex; }
#endif
static TINY_WASM_SIZE long encode_frame(int alpha, int identity, tiny_quality quality, tiny_frame *out,
                         const double *speed,
                         int color_filter_adjustment, double alpha_work, double *frame_work,
                         bool check_palette_edges) {
  E.settings = &base_settings;
  tiny_settings frame_settings;
  E.speed_choices = NULL;
#ifdef TINY_THREE_PRICE
  target.weight = 0;
#endif
#ifdef TINY_THREE_PRICE
  const ErrorPrice price = error_price(quality);
  E.qidx = price.qindex;
  E.cfl_dc_trial_share = float(tuning::Ramp{0, 1, {100, 140}}(E.qidx));
#else
  E.cfl_dc_trial_share = float(tuning::Ramp{1, 0, {44, 60}}(quality));
#endif
#ifdef TINY_CPP_FEEDBACK
  E.budget_floor = nullptr;
#ifndef TINY_THREE_PRICE
  E.cheap_budget_floor = nullptr;
  E.tiny_transform_setup_cost = 0;
#endif
  E.alpha_budget_floor = nullptr;
  E.spare_parent_trials = 0;
  E.transform_setup_cost = 0;
#ifndef TINY_THREE_PRICE
  E.reserve_candidates = false;
#endif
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
#ifdef TINY_THREE_PRICE
  tp_work = 0;
  memset(tp_race, 0, sizeof tp_race);   // the last image's: blocks cut by the edge skip levels and would read them
#elif defined(TINY_CPP_FEEDBACK) && !defined(TINY_STATS)
  sample_work = coding_work = 0;
  prefix_rdoq_work = 0;
  transform_calls = tiny_transform_calls = 0;
#endif
#ifdef TINY_CPP_FEEDBACK
  const double initial_work = frame_work ? measured_work(tuning::tile_work_mix) : 0;
#else
  (void)alpha_work;
  (void)frame_work;
#endif
  WK(frames, 1);
  alpha_exact = true;
  // alpha: monochrome frame, lossless by default, else lossy through the normal search with the two absent
  // chroma planes held at 128, so every chroma candidate codes nothing and costs nothing (no chroma syntax is written).
#ifdef TINY_THREE_PRICE
  set_subsampling(!alpha && !identity && tiny_lossy(quality));
#endif
  E.aux = alpha; E.lossless = tiny_exact(quality);   // colour: lossless needs the identity matrix (tiny_encode_rgba)
#ifndef TINY_THREE_PRICE
  E.quality = quality;
  int q = ((100 - quality) * 63 + 50) / 100;
  E.qidx = E.lossless ? 0 : quantizer_to_qindex(q) > 1 ? quantizer_to_qindex(q) : 1;   // qindex 0 without lossless coding is invalid (decoders treat it as lossless)
#endif
  E.dcq = dc_q[E.qidx]; E.acq = ac_q[E.qidx];
  E.uv_ac_delta = 0; E.uv_acq = E.acq;
#ifdef TINY_THREE_PRICE
  E.lambda = E.lossless ? 1.0f : price.lambda * E.settings->lam;   // SSE per bit
#else
  E.lambda = E.lossless ? 1.0f : 0.0286f * E.dcq * E.dcq * E.settings->lam;      // SSE per bit
#endif
  // First pass: what the whole frame looks like.
  FrameStats stats;
  StatsWanted want = {};
  want.blocks = E.lossless;
  want.colours = !alpha && (E.settings->photo || E.settings->ief == 2);
  want.noise = alpha && !E.lossless;
  want.edges = !alpha;
#ifdef TINY_THREE_PRICE
  want.edges = check_palette_edges;
#endif
#ifdef TINY_WIDE_LOSSLESS
  want.endpoints = explicit_lossless_search && E.lossless;
#endif
#ifndef TINY_THREE_PRICE
  want.scores = !alpha && !E.lossless;
  want.range_cap = 4 * (E.acq / 8 + 1);
  want.visibility = frame_input.translucent && !alpha;
#endif
  for (int p = 0; p < 3; ++p) { memset(E.src[p], 128, sizeof E.src[p]); memset(E.rec[p], 128, sizeof E.rec[p]); }
  const int64_t steps = int64_t(frame_w - 1) * frame_h + int64_t(frame_w) * (frame_h - 1);   // between neighbours
  want.neutral = (int64_t)(E.settings->gcd * frame_w * frame_h);
  want.flat = (int64_t)(E.settings->afl * steps);
  want.hard = (int64_t)(E.settings->abg * steps);
#ifdef TINY_THREE_PRICE
  if (!alpha && tp_measured) {
    tp_measured = false;
    stats = tp_stats;
    keep_source = sb_columns() * sb_rows() <= 16;
  } else if (speed && !E.lossless) measure_lossy(stats);
  else
#endif
  measure_frame(stats, want, [] {});
  const int64_t frame_pixels = int64_t(frame_w) * frame_h;
  // Work budgets and counts fitted on 256x256 tiles scale with the pixels.
  const double frame_area = double(frame_pixels) / 65536;
  const int64_t edge_samples = positions(1, 4, frame_w) * positions(1, 4, frame_h);
  // Broad luma steps favor the exact palette or a split into smaller
  // blocks. Keep approximate palettes for smooth tiles and alpha layers.
  // Require at least one strong step in eight sampled directions.
  if (check_palette_edges && stats.luma_edges * 8 >= 2 * edge_samples) {
    frame_settings = *E.settings;
    frame_settings.llr = 0;
    E.settings = &frame_settings;
  }
  E.grey = stats.grey;   // grey colour frame (R = G = B: both chroma planes exactly 128): DC chroma is exact, other chroma modes cannot win
  E.mono = alpha || (g_sample_depth == 8 && !identity && E.settings->gmono && E.grey);
#ifdef TINY_THREE_PRICE
  if (E.mono) set_subsampling(false);
  if (!alpha) coded_subsampling = ss_x + ss_y;
#endif
  memset(&main_line, 0, sizeof main_line);
  int bucket = E.qidx <= 20 ? 0 : E.qidx <= 60 ? 1 : E.qidx <= 120 ? 2 : 3;
  reset_tree_writer(bucket);
  g_fion = 0;
  g_llsm = 0;
  if (E.lossless) {   // filter intra only on frames with enough smooth, non-flat 4x4 blocks (hillshade-like alpha);
    // elsewhere its per-block flag costs time and saves nothing
    g_llsm = stats.blocks && stats.smooth_blocks * 1000 >= stats.blocks * E.settings->fif; g_fion = E.settings->fi && g_llsm;
#ifdef TINY_THREE_PRICE
    g_fion = 0;   // its flag costs as much as it saves
#endif
  }
  bytes_t o = {0};
#ifndef TINY_THREE_PRICE
  g_photo = 0;
  g_lowcol = 0;
#endif
#ifdef TINY_STATS
  memset(tiny_st[alpha], 0, sizeof tiny_st[alpha]);
#endif
  int nu = 0;
  if (!alpha && (E.settings->photo || E.settings->ief == 2)) {      // count distinct colours: maps have a few thousand, photographs tens of thousands
    nu = int(stats.colours);
    // Greyscale tiles have at most 256 colours, so the colour count cannot tell a scanned / shaded relief from a flat map:
    // there, photo coding when the luma has many soft steps (1..3 levels) between neighbours. Fitted on forced photo / map
    // encodes of 1016 tiles (cartography decides): chroma deviation < g_gcd, soft-step share > g_gsoft.
    int gphoto = 0;
    if (E.settings->gsoft > 0 && stats.chroma < want.neutral)
      gphoto = stats.soft > (int64_t)(E.settings->gsoft * steps);
    // Aerial photographs of forest, fields, snow or water can have fewer colours than the photo threshold, yet code far
    // better as photos (-11 % at equal PSNR at effort 0, -37 % at effort 2). Unlike maps of the same colour count they have
    // almost no exactly equal neighbours (maps: flat fills; aerial: sensor and JPEG noise) and almost no steps of 48+ luma
    // levels (maps: lines, text, outlines). Both shares are needed: shaded-relief maps have few hard steps but many flat runs,
    // scanned maps few flat runs but many hard steps. Fitted on 1016 tiles: no map tile has both shares below 1.38x the thresholds (nearest: shaded glacier on IGN Plan,
    // 0.21 flat), aerial tiles are at <= 0.11 flat (one at 0.16), <= 0.04 hard steps.
    int aphoto = 0;
    if (E.settings->photo && E.settings->afl > 0 && !gphoto && nu > E.settings->anu && nu <= E.settings->photo && stats.chroma >= want.neutral) {
      aphoto = stats.flat < want.flat && stats.hard < want.hard;
#ifdef TINY_DEV
      if (E.settings->slog == 2) fprintf(stderr, "AER %d %.4f %.4f %.3f %d\n", nu, (float)stats.flat / steps, (float)stats.hard / steps, (float)stats.chroma / frame_pixels, aphoto);
#endif
    }
#ifdef TINY_STATS
    tiny_st[0][TS_gphoto] = gphoto; tiny_st[0][TS_ncolours] = nu;
#endif
#ifndef TINY_THREE_PRICE
    if (E.settings->photo) {
      g_photo = nu > E.settings->photo || gphoto || aphoto;
      g_lowcol = nu <= 300;                 // palette-quantised source (e.g. OpenTopoMap): fewer palette candidates are enough
    }
#endif
    nu = gphoto || aphoto ? 1 << 30 : nu;   // greyscale and low-colour aerial photo tiles also get the intra edge filter
  }
  tuning::SearchSettings choices;
#ifndef TINY_THREE_PRICE
  // Measure unstructured, non-endpoint alpha texture. For white noise the
  // mean absolute second difference is close to twice the first; ramps
  // have almost zero second difference. Exclude endpoint triples so that
  // antialiased masks retain their normal search allocation.
  double alpha_search_speed;
  if (speed && alpha && !E.lossless && alpha_even_work && alpha_even_work < 5 && *speed < 1) {
    const double rough = stats.noise_first ? double(stats.noise_second)/stats.noise_first : 0;
    const double activity = stats.noise_triples ? double(stats.noise_first)/ (2*stats.noise_triples) : 0;
    const int64_t sampled = positions(1, 2, frame_w - 1) * positions(1, 2, frame_h - 1);
    const double coverage = sampled ? double(stats.noise_triples)/(2*sampled) : 0;
    const double noise = tuning::Ramp{0,1,{0.55,0.82}}(rough) *
                         tuning::Ramp{0,1,{1.5,4.0}}(activity) *
                         tuning::Ramp{0,1,{0.50,0.90}}(coverage);
    // Preserve the public speed ordering, but taper the optional work on
    // noisy planes toward the fast policy. Mandatory repair is unchanged.
    const double taper = alpha_even_work == 3 ? 0.65 : alpha_even_work == 4 ? 0.45 : 0.85;
    alpha_search_speed = *speed + noise * taper * (1-*speed);
    speed = &alpha_search_speed;
  }
#endif
#ifdef TINY_THREE_PRICE
  // Lossy search is placed by the three-price path; the block-local best policy is one of its options.
  const bool three_price = speed && !E.lossless;
  if (speed) {
#ifdef TINY_THREE_PRICE
    // The lossy options start from the fast settings; lossless uses the full ones, and buys its trials.
    static constexpr tuning::SearchAllocation start[] = {tuning::lossy_search(1.0), tuning::lossless_search(0.0)};
    choices.prepare(*E.settings, start[E.lossless]);
#else
    choices.prepare(*E.settings, tuning::search_allocation(E.lossless, three_price ? 1 : alpha ? 0 : *speed));
#endif
#else
  // The credit changes the budget. The feedback ramp uses the public speed.
  const double feedback_speed = speed ? *speed : 1;
  double best_budget_speed;
  if (speed && !E.lossless && !E.aux) {
    best_budget_speed = tuning::best_search_budget_speed(*speed, E.quality);
    speed = &best_budget_speed;
  }
  const auto best_mix = speed && !E.lossless && !E.aux
      ? tuning::best_search_mix(*speed) : tuning::BestSearchMix{speed ? *speed : 1, 0};
  tiny_settings tuned_best;
  if (best_mix.tuned_share > 0) tuned_best = tuning::resolve_block_local_best(*E.settings);
  if (speed) {
    choices.prepare(*E.settings, tuning::search_allocation(E.lossless, best_mix.stock_speed));
    if (best_mix.tuned_share > 0) choices.mix_local_best(tuned_best, best_mix.tuned_share);
#endif
#ifdef TINY_TUNABLE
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
#endif
    E.settings = &choices.values[0];
    if (choices.count) E.speed_choices = &choices;
  }
#ifdef TINY_CPP_FEEDBACK
  const unsigned superblocks = sb_columns() * sb_rows();
#ifdef TINY_THREE_PRICE
  // Shares of the choices that depend on how coarse the quantizer is.
  const double coarse = tuning::Ramp{0, 1, {100, 152}}(E.qidx);
  const double coarse_parent_trials = tuning::Ramp{0, 4, {120, 141}}(E.qidx);
  const double fine = tuning::Ramp{1, 0, {56, 85}}(E.qidx);
#else
  const double lower_quality = tuning::Ramp{1, 0, {40, 60}}(E.quality);
  const double low_quality_parent_share = tuning::Ramp{1, 0, {44, 56}}(E.quality);
  const double high_quality_parent_share = tuning::Ramp{0, 1, {66, 78}}(E.quality);
  const double low_quality_trials = E.quality < 47 ? 4 : 2;
  constexpr int mid_quality_chroma_ac_offset = 8;
  constexpr int high_quality_chroma_ac_offset = 8;
  E.reserve_candidates = E.quality >= 76;
#endif
  E.child_transform_search = ChildTransformSearch::Normal;
#ifdef TINY_THREE_PRICE
  // Coding choices that follow the quantizer keep their full-strength form at every budget; only the search
  // placement depends on speed.
  const double transform_setup_share = three_price
      ? tuning::Ramp{1, 0, {111, 136}}(E.qidx) * tuning::Ramp{0, 1, {66, 91}}(E.qidx) : 0;
  const unsigned parent_trial_limit = unsigned(coarse_parent_trials + 2 * fine + 3 * transform_setup_share + 0.5);
  E.transform_setup_cost = unsigned(256 * transform_setup_share + 0.5);
  E.chroma_rate_increase = float(0.1 * fine);
  const double coefficient_rate_weight = 0.86 - 0.05 * coarse;
  const double coefficient_search = tuning::Ramp{1, 0, {152, 200}}(E.qidx);
  E.split_score_margin = E.split_probe_share = E.chroma_angle_share = 0;
  if (three_price) {
    const double chroma_ac_offset = 8 * (transform_setup_share + fine);
    if (!E.mono && chroma_ac_offset > 0) {
      E.uv_ac_delta = int(chroma_ac_offset + 0.5);
      E.uv_acq = ac_q[clampi(E.qidx + E.uv_ac_delta, 0, 255)];
    }
    E.split_score_margin = float(tuning::Ramp{1.1f, 0, {50, 131}}(E.qidx));
    E.split_probe_share = float(coarse);
    E.chroma_angle_share = float(tuning::Ramp{1, 0, {100, 126}}(E.qidx));
  }
#else
  double coherent_filter_strength = 0;
  const bool tile_budget = work_feedback_mode == tuning::WorkFeedbackMode::TileBudget;
  const double feedback_strength = speed ? tuning::Ramp{0, 1, {0.52, 0.56}}(feedback_speed) : 0;
  const double lossy_price = speed && tile_budget && !E.lossless && !E.aux
      ? tuning::lossy_search.at(*speed).price : 0;
  E.lossy_cutback = float(tuning::lossy_cutback_share(lossy_price));
  const bool use_feedback = work_feedback_mode != tuning::WorkFeedbackMode::Off &&
                            !E.lossless && !E.aux && feedback_strength > 0 &&
                            (*speed < 1 || E.lossy_cutback > 0);
  const auto feedback_work_mix = tile_budget ? tuning::tile_work_mix : tuning::portable_work_mix;
  const double requested_speed = use_feedback ? *speed : 1;
  const double transform_setup_share = use_feedback && tile_budget
      ? tuning::Ramp{0, 1, {46, 56}}(E.quality) * tuning::Ramp{1, 0, {64, 74}}(E.quality)
      : 0;
  const double spare_parents = low_quality_trials * low_quality_parent_share + 2 * high_quality_parent_share +
                                3 * transform_setup_share;
  const unsigned parent_trial_limit = unsigned(feedback_strength * spare_parents + 0.5);
  E.transform_setup_cost = unsigned(256 * feedback_strength * transform_setup_share + 0.5);
  E.tiny_transform_setup_cost = unsigned(64 * feedback_strength * lower_quality + 0.5);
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
#ifndef TINY_THREE_PRICE   // these reach the ordinary search and filters only
  if (use_feedback && tile_budget && !E.mono && transform_setup_share > 0 && edge_samples) {
    // Transfer optional work around a fixed chroma-edge density.
    // This uses source samples and the existing logarithmic work scale.
    const double share = double(stats.strong_chroma) / (2 * edge_samples);
    const double transfer = (share - 1.0 / 24) * 12 * transform_setup_share;
    const double bounded = transfer < -0.20 ? -0.20 : transfer > 0.25 ? 0.25 : transfer;
    const double extra = tuning::exp2_delta((1 - requested_speed) * tuning::speed_log_span) - 1;
    budget_speed = 1 - tuning::cost_log2(1 + extra * (1 + feedback_strength * bounded)) / tuning::speed_log_span;
  }
  if (use_feedback && tile_budget && E.quality > 66 && edge_samples) {
    // Reserve additional search for coherent fills and edges, where
    // another partition or predictor may replace substantial residual.
    const double sample_count = double(edge_samples);
    const auto flat = stats.flat_samples, small_edges = stats.small_edges, strong_edges = stats.strong_edges;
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
#endif
  tuning::WorkFeedback feedback(superblocks, requested_speed);
  const auto color_budget = tuning::fast_color_budget(alpha_work / frame_area, E.lossy_cutback, lossy_price);
  E.palette_search_share = color_budget.palette_search_share;
  E.split_work_price = color_budget.split_work_price;
  tuning::TileWorkFeedback tile_feedback(superblocks, budget_speed, color_budget.reference_work * frame_area);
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
#endif
#ifdef TINY_THREE_PRICE
  namespace tp = tuning::three_price;
  const tiny_settings &local_base = *E.settings;
  static tiny_settings tp_option[tp::max_options];
  tiny_settings tp_forced;
  const float tp_probe_share = E.split_probe_share, tp_angle_share = E.chroma_angle_share;
  tp_blocks.active = false;
  tp_blocks.real_sum = tp_blocks.model_sum = 0;
  // Priors (measured on map tiles and photos): share of the offered bytes saved, work units per trial.
  tp_merge_trial[0].reset(0.4f, 600); tp_merge_trial[1].reset(0.4f, 1000);
  tp_type_trial[0].reset(0.01f, 80); tp_type_trial[1].reset(0.01f, 250);
  tp_split_trial.reset(0.01f, 400);
  reset_leaf_trials(); reset_rect_trials(); finish_trial.reset(); slope_trial.reset(); uv_screen.reset(); uv_code.reset(); child_trial.reset(); tp_whole_trial.reset();
  lossless_mode_gap = 256 * (16 + int(40 * (speed ? 1 - *speed : 1)));
  lossless_mode_trials = !speed ? 6 : *speed > 0.95 ? 5 : *speed > 0.6 ? 6 : *speed > 0.2 ? 8 : 14;
  if (E.lossless) {
    memset(tp_sb_kind, 0, sizeof tp_sb_kind);
    // What an approximate palette of an 8x8 and of a 16x16 block saves, and its work, measured. Tiles differ a hundredfold,
    // the blocks of one tile little.
    tp_approximate_palette[0].reset(E.aux ? 9 : 7, E.aux ? 540 : 1150);
    tp_approximate_palette[1].reset(E.aux ? 4.6f : 3.8f, E.aux ? 1400 : 3300);
    // By octaves of the palette's bits, from 32 on: the share it saves and its work, measured.
    static constexpr uint8_t saved[8] = {37, 38, 70, 77, 118, 100, 100, 100}, cost[8] = {8, 10, 11, 13, 21, 25, 25, 25};
    for (int i = 0; i < 8; ++i) tp_exact_split[i].reset(saved[i] * 0.001f, 100 * cost[i]);
    for (auto &trial : tp_further_sizes) trial.reset(0.1f, 300);
    // Beside lossy colour the price that colour paid; else what it typically pays at this speed.
    tp_blocks.trial_price = alpha && tp_measured ? tp_ctl.price : speed ? tp::price_q32(lossless_price_exponent(*speed)) : 0;
  }
  if (three_price) {
    tp_last_class = E.mono;
    tp::Features::grey = E.mono;
    tp_ctl.totals(tp_last_features);
    tp::interpolate(tp_model, E.qidx, tp_blocks.proposal_work, tp_blocks.proposal_saving);
    const double extra_coefficients = coefficient_search * (1 - transform_setup_share);
    const auto resolve = [&](tiny_settings &s, tp::Config c) {
      s = local_base;
      if (c.kind == 2) s = tuning::resolve_block_local_best(local_base);
      else {
        tuning::set_search_defaults(s);
        tuning::set_partition(s, c.partition);
        s.sp8 = 40;   // every level takes the strict good-enough stop at 8x8
        tuning::set_chroma_palette(s, c.chroma);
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
    };
    for (unsigned i = 0; i < tp::calibration.option_count; ++i) resolve(tp_option[i], tp::config(tp::options.config[i]));
    if (tp_force >= 0) {
      resolve(tp_forced, tp::config(unsigned(tp_force)));
      for (uint32_t m = tp_force_mask; m; m &= m - 1) tp::apply_proposal(tp_forced, __builtin_ctz(m));
    }
    tp_blocks.count = tp::calibration.option_count;
    tp_blocks.model = &tp_model;
    tp_blocks.option = tp_option;
    tp_blocks.probe_share = tp_probe_share;
    tp_blocks.angle_share = tp_angle_share;
    E.budget_floor = &tp_option[0];
  }
#endif
  g_txsel = !E.lossless && (E.settings->txs == 2 || (E.settings->txs == 1 && g_photo) || (E.settings->txs == 3 && !g_photo));
  if (!E.lossless)
    for (unsigned i = 1; i <= choices.count; ++i)
      if (transform_split_enabled(choices.values[i].txs, g_photo)) g_txsel = 1;
#ifndef TINY_THREE_PRICE
  // With the full coefficient adjustment, keep the original frame syntax
  // unless the lower-quality split probe needs it enabled.
  if (use_feedback && (coefficient_search < 1 || E.split_probe_share > 0)) g_txsel = 1;
#else
  if (three_price) g_txsel = 1;   // options with and without transform-size search share the frame syntax
  const float frame_lambda = E.lambda;
#endif
  g_ief_on = E.lossless ? 0 : E.settings->ief == 2 ? !alpha && nu > E.settings->iefc : E.settings->ief;   // lossless 4x4 prediction does not model the edge filter
#ifdef TINY_THREE_PRICE
  restored = false;
#endif
  seq_header(&o, frame_w, frame_h, E.mono, identity);
#ifdef TINY_THREE_PRICE
  fhdr_t f = {.qidx = E.qidx, .sct = 1, .txsel = g_txsel, .dq = E.settings->aq > 0 && !E.lossless && E.qidx > 0};
#else
  // Post-filter strengths fade out at high quality, where the quantiser keeps the detail they would smooth (CDEF sweep on
  // 26 tiles, PSNR + glyph + ringing: primary strength helps up to ~q60 and hurts from ~q80, secondary up to ~q80).
  int fq = E.settings->fq ? E.quality : 0;
  int pri_s = fq <= 75 ? 6 : fq <= 80 ? 3 : 0;   // sixths of the base strength (kept up to q75: less ringing there)
  int sec_m = fq <= 80 ? 3 : fq <= 85 ? 2 : fq <= 90 ? 1 : 0, lf_s = fq <= 80 ? 6 : fq <= 90 ? 3 : 0;
  fhdr_t f = {.qidx = E.qidx, .lf0 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .lf1 = (PH(ph_lf) ? E.settings->plf : E.settings->lf) * lf_s / 6, .sct = 1, .cdef_y_pri = (PH(ph_cdef) ? E.settings->pyp : E.settings->ypri) * pri_s / 6, .cdef_y_sec = ((PH(ph_cdef) ? E.settings->pys : E.settings->ysec) < sec_m ? (PH(ph_cdef) ? E.settings->pys : E.settings->ysec) : sec_m), .cdef_uv_pri = (PH(ph_cdef) ? E.settings->puvp : E.settings->uvpri) * pri_s / 6, .cdef_uv_sec = ((PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) < sec_m ? (PH(ph_cdef) ? E.settings->puvs : E.settings->uvsec) : sec_m), .txsel = g_txsel, .dq = E.settings->aq > 0 && !E.lossless && E.qidx > 0};
  f.lf_uv = f.lf0;
#ifdef TINY_CPP_FEEDBACK
  const bool opacity_aq = frame_input.translucent && E.split_work_price > tuning::fast_color_trial_price && E.qidx > 0;
  if (opacity_aq) {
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
  if (best_mix.tuned_share > 0) {
    const int target = 4 * lf_s / 6;
    const auto level = [&](int stock) {
      return int(stock + best_mix.tuned_share * (target - stock) + 0.5);
    };
    f.lf0 = level(f.lf0);
    f.lf1 = level(f.lf1);
    f.lf_uv = level(f.lf_uv);
  }
#endif
#endif
#ifdef TINY_THREE_PRICE
  if (three_price) {
    // One setting per quantizer for the whole frame: nothing about the content is decided per image.
    const tuning::FrameFilters filters = tuning::frame_filters(E.qidx);
    f.lf0 = f.lf1 = f.lf_uv = filters.loop;
    f.cdef_y_pri = filters.primary; f.cdef_y_sec = filters.secondary;
    f.cdef_uv_pri = filters.chroma_primary; f.cdef_uv_sec = filters.chroma_secondary;
    f.damping_minus_3 = filters.damping - 3;
    // With coarser steps CDEF helps nearly everywhere, and the choice would not earn its bit.
    f.cdef_choice = E.qidx <= 140 && !alpha && !E.lossless && (f.cdef_y_pri | f.cdef_y_sec | f.cdef_uv_pri | f.cdef_uv_sec);
  }
#endif
#ifdef TINY_STATS
  { int *st = tiny_st[alpha]; st[TS_qidx] = E.qidx; st[TS_photo] = g_photo;
#ifndef TINY_THREE_PRICE
    st[TS_lowcol] = g_lowcol;
#endif
    st[TS_ief] = g_ief_on; st[TS_txsel] = g_txsel;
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
#ifdef TINY_KEEP_RECON
  if (tiny_no_filters) f.lf0 = f.lf1 = f.lf_uv = 0;
  if (tiny_no_filters == 1) f.cdef_y_pri = f.cdef_y_sec = f.cdef_uv_pri = f.cdef_uv_sec = 0;
  if (!alpha) {
    tiny_cdef.damping = f.damping_minus_3 + 3;
    const uint8_t own[4] = {uint8_t(f.cdef_y_pri), uint8_t(f.cdef_y_sec), uint8_t(f.cdef_uv_pri), uint8_t(f.cdef_uv_sec)};
    memset(tiny_cdef.strengths, 0, sizeof tiny_cdef.strengths);   // the second setting: none
    memcpy(tiny_cdef.strengths[0], own, 4);
  }
#endif
  frame_header(&b, &f, E.mono);
  bits_align(&b);
  rc_t rc; rc_init(&rc);
#ifdef TINY_THREE_PRICE
  const bool restoring = three_price && !alpha && !E.lossless
#ifdef TINY_KEEP_RECON
      && !tiny_no_filters
#endif
      ;
#endif
#ifdef TINY_WIDE_LOSSLESS
  record_identity_baseline = explicit_lossless_search && E.lossless && E.mono &&
      g_sample_depth == 8
#ifndef TINY_THREE_PRICE
      && (!E.aux || !g_llsm)
#endif
      ;
#endif
#ifdef TINY_TRACE
  trace_f = fopen("/tmp/enc_trace.txt", "w");
#endif
  g_dq_cur = E.qidx; g_dq_pending = 0;
  { static const cdf_t dq0[5] = {4608, 648, 91, 0, 0}; memcpy(g_dq_cdf, dq0, sizeof dq0); }
#ifndef TINY_THREE_PRICE
  int use_ramp = E.settings->rpk > 0;
  if (speed) {
    for (unsigned i = 1; i <= choices.count; ++i) use_ramp |= choices.values[i].rpk > 0;
    use_ramp = !E.lossless && use_ramp;
  }
#ifdef TINY_CPP_FEEDBACK
  if (use_feedback) use_ramp = 1;
#endif
#endif
#ifdef TINY_CPP_FEEDBACK
  const double mean_superblock = double(frame_pixels) / superblocks;
  int64_t coded_pixels = 0;
#ifndef TINY_THREE_PRICE
  // A superblock's part in the optional search follows its luma ranges against the frame's mean.
  double allotted_extra_shares = 0;
  const double score_mean = double(stats.score_sum) / superblocks;
  const double score_tilt = 0.3 / (stats.score_high - stats.score_low + 64);
  E.luma_quota = {};
  if (speed && !E.lossless && !E.aux) E.luma_quota.budget = unsigned(luma_trial_quota * frame_area);
#endif
#endif
#ifdef TINY_CPP_FEEDBACK
#ifndef TINY_THREE_PRICE
  tiny_settings alpha_budget_floor;
  const bool alpha_budget = work_feedback_mode == tuning::WorkFeedbackMode::TileBudget;
  E.alpha_cutback = speed && alpha_budget && E.aux && E.lossless
      ? float(tuning::search_cutback_share(true, *speed)) : 0;
  if (E.alpha_cutback > 0) {
    alpha_budget_floor = *E.settings;
    alpha_budget_floor.llm = 1;
    alpha_budget_floor.llk = 1;
    alpha_budget_floor.llt = frame_work ? 1 : 2;
    E.alpha_budget_floor = &alpha_budget_floor;
  }
  const double alpha_work_start = E.alpha_budget_floor ? measured_work(tuning::tile_work_mix) : 0;
  const double alpha_work_budget = tuning::alpha_search_budget(E.alpha_cutback, frame_work != NULL) * frame_area;
  const double frame_work_start = E.budget_floor ? measured_work(feedback_work_mix) : 0;
  const double base_block_work = color_budget.reference_work * frame_area / superblocks;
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
#endif
#ifdef TINY_THREE_PRICE
  const double frame_work_start = E.budget_floor ? measured_work(tuning::tile_work_mix) : 0;
  for (auto &loop : tp_split_loop) loop.reset();
  if (three_price) {
    // The image's budget covers both frames. Required coding still runs below it.
    start_controller(*speed, int64_t(alpha_work), alpha);
  }
#endif
#ifdef TINY_WIDE_LOSSLESS
  const bool identity_allowed = record_identity_baseline;
  replay_count = 0;
  lossless_trials[0].active = lossless_trials[1].active = false;
  if (explicit_lossless_search && E.lossless) {
    // Sparse endpoints rarely repay a second entropy pass.
    const int64_t endpoints = stats.endpoints[0] + (E.mono || (g_sample_depth == 10 && !identity) ? 0 : stats.endpoints[1] + stats.endpoints[2]);
    if (endpoints * 256 >= frame_pixels) start_lossless_trial(lossless_trials[0], false);
    if (identity_allowed) start_lossless_trial(lossless_trials[1], true);
  }
#ifdef TINY_THREE_PRICE
  // A few superblocks tell what another coding saves; it goes on while that pays for its work.
  unsigned group = 2;
  bool replaying = lossless_trials[0].active || lossless_trials[1].active;
#else
  const unsigned group = REPLAY_GROUP;
  const bool replaying = lossless_trials[0].active || lossless_trials[1].active;
#endif
#endif
  for (int sy = 0; sy < frame_h; sy += 64) for (int sx = 0; sx < frame_w; sx += 64) {
#ifdef TINY_WIDE_LOSSLESS
    if (replaying && replay_count == group) {
      replay_superblocks(~size_t(0)); thin_lossless_trials(rc);
#ifdef TINY_THREE_PRICE
      const bool judged = rc.n >= 256;   // nearly empty superblocks say nothing
      if (judged) group = REPLAY_GROUP;
      if (judged && !rc.lost) for (LosslessTrial &t : lossless_trials)
        if (t.active && float(int64_t(rc.n) - int64_t(t.rc.n)) * 4294967296.0f <= float(tp_blocks.trial_price) * float(t.work >> 12)) { t.active = false; tiny_output_drop(t.rc); }
      if (!lossless_trials[1].active) record_identity_baseline = false;
      replaying = lossless_trials[0].active || lossless_trials[1].active || rc.lost;
#endif
    }
#endif
#ifdef TINY_THREE_PRICE
    tuning::LocalContent content;
    if (three_price) { sb_left = sx; sb_top = sy; content = superblock_content(); }
#endif
    enter_superblock(sx, sy);
#ifdef TINY_CPP_FEEDBACK
#ifndef TINY_THREE_PRICE
    if (E.luma_quota.budget) E.luma_quota.next_superblock(superblocks);
#endif
    const unsigned index = superblock_index();
    // Superblocks in units of the mean one: the budgets follow the visible pixels.
    const double part = visible_width() * visible_height() / mean_superblock, done = double(coded_pixels) / mean_superblock;
    coded_pixels += visible_width() * visible_height();
#ifndef TINY_THREE_PRICE
    double extra_work_share = 1;
    if (use_feedback && tile_budget)
      extra_work_share = 1 + score_tilt * (superblock_score(want.range_cap) - score_mean);
#endif
#ifdef TINY_THREE_PRICE
    if (three_price && index >= superblocks - tp_hidden_tail) {
      const int whole = bl_index(4, SBX, SBY);
      const int last = crosses_frame(SBX, SBY, 4) ? BL_COUNT - 1 : whole;
      for (int i = whole; i <= last; ++i) { E.split[i] = 0; E.bl[i] = {}; E.bl[i].skip = 1; }
      if (restoring) restoration::superblock(rc, f, false);
      write_tree(&rc, SBX, SBY, 4);
      leave_superblock();
#ifdef TINY_KEEP_RECON
      if (index < unsigned(tiny_recon_superblocks)) tiny_recon_superblocks = index;
#endif
      continue;
    }
#endif
#ifndef TINY_THREE_PRICE
    if (E.alpha_budget_floor)
      E.alpha_work_deadline = alpha_work_start + alpha_work_budget * (done + part) / superblocks;
#endif
#if !defined(TINY_STATS) && !defined(TINY_THREE_PRICE)
    if ((low_quality_probe || mid_quality_probe) && index == 2) {
      const double planned = base_block_work * (done + target_extra * allotted_extra_shares);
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
#ifdef TINY_THREE_PRICE
#ifdef TINY_TP_SB_STATS
    int64_t tp_sb_start = 0;
#endif
    size_t tp_sb_bytes = 0;
    if (three_price) {
      tp_features = &superblock_features();
#ifdef TINY_TP_SB_STATS
      tp_sb_start = int64_t(tp_work >> 12);
#endif
      // A speed policy is in force (the block gates read E.settings, not "no policy = full search");
      // decide() takes the three-price branch before it would consult these choices.
      static tuning::SearchSettings tp_policy;
      tp_policy.count = 0;
      tp_policy.values[0] = tp_force >= 0 ? tp_forced : tp_option[0];
      E.speed_choices = &tp_policy;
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
        tp_blocks.active = true;
        tp_blocks.price = tp_ctl.price;
        tp_blocks.trial_price = tp_ctl.price;
        E.settings = &tp_option[0];
        // Spare parent trials are work-gated: only blocks whose option is not limited take them.
        E.spare_parent_trials = parent_trial_limit;
      }
      tp_sb_bytes = rc.n;
    }
#else
    double start_work = 0;
    if (use_feedback) {
      local_choices.count = 0;
      double local_speed;
      if (tile_budget) {
        const double share = extra_work_share * available_budget;
        local_speed = tile_feedback.speed(done, share, allotted_extra_shares - done);
        allotted_extra_shares += share * part;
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
        const double last_share = extra_work_share * available_budget;
        const double planned = base_block_work *
            (done + target_extra * (allotted_extra_shares - last_share * part));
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
        const double share = extra_work_share * available_budget;
        const double local_limit = start_work + base_block_work * part * (1 + deadline_extra * share);
        E.superblock_work_allowance = base_block_work * part * (1 + deadline_extra * share);
        const double cumulative_limit = frame_work_start +
            base_block_work * (done + part + deadline_extra * allotted_extra_shares);
        E.block_work_deadline = block_rate_feedback == 1 ? local_limit : cumulative_limit;
        if (feedback_strength < 1)
          E.block_work_deadline += tuning::lossy_tile_budget_reference * frame_area * (1 - feedback_strength) / feedback_strength;
        E.block_work_limited = false;
        // Spend an undershoot on up to two low-gradient parent trials.
        E.spare_parent_trials = local_speed + 0.01 < requested_speed ? parent_trial_limit : 0;
      }
    }
#endif
#endif
    if (alpha && !E.lossless && alpha_even_work >= 2) alpha_endpoint_prep();
#ifndef TINY_THREE_PRICE
    if (use_ramp) ramp_prep();
#endif
    int qs = E.qidx;
    bool superblock_quantizer = false;
#ifndef TINY_THREE_PRICE
    if (opacity_aq) {
      // Compositing onto a fixed background scales color squared error by
      // alpha squared. Sample that weight per superblock to allocate bits.
      const float delta = 15 * flog2((stats.visibility_mean + .15f) / (superblock_visibility() + .15f));
      qs = clampi(E.qidx + clampi((int)(delta + (delta >= 0 ? .5f : -.5f)), -14, 24), 1, 255);
      superblock_quantizer = true;
    } else
#endif
    if (E.settings->aq > 0 && !E.lossless) {   // smooth gradients band and block visibly at the error a busy block hides: spend more bits there
      int ns = 0, nb = 0;
      for (int by = SBY; by < SBY + visible_height(); by += 8) for (int bx = SBX; bx < SBX + visible_width(); bx += 8, nb++) {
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
      const auto &cell = content;
      int32_t features[tuning::three_price::feature_count];
      tp_features->block(0, 0, 64, features);
      tuning::three_price::log_densities(features, tp_sb_kind);
      for (int i = 0; i < 2; ++i) { tp_merge_trial[i].approach(); tp_type_trial[i].approach(); }
      tp_split_trial.approach();
      for (auto &kind : tp_leaf_trials) for (auto &size : kind) for (auto &trial : size) trial.approach();
      for (auto &trial : rect_trials) trial.approach();
      for (auto &step : tp_palette_returns) for (auto &size : step) size.fade();
      tp_whole_trial.fade();
      for (auto &trial : further_trials) trial.approach();
      // Start from the frame or AQ value so the adjustment never accumulates.
      E.lambda = (superblock_quantizer ? E.lambda : frame_lambda) * tuning::rate_weight(cell, qs);
      // Rounding only blurs samples converted from RGB: planes stored as G, B, R are exact and have another formula.
      // Skip the RGB reads when even 64 supporting samples give zero weight.
      const float share = !E.grey && frame_input.samples == SamplesYcc && cell.precision_share(qs, 64) > 0
          ? cell.precision_share(qs, TransformTarget::fine_chroma(SBX, SBY)) : 0;
      target.prepare(SBX, SBY, share);
    }
    if (E.settings->rq > 0 || tp_blocks.active) eob_tab_init();
#else
    if (E.settings->rq > 0) eob_tab_init();
#endif
    else rdoq_tables_ready = 0;
    pal_map_rates_ready = 0;
#ifdef TINY_THREE_PRICE
    if (ss_x && !E.mono) subsample_source();
#endif
    decide(SBX, SBY, 4);
#ifdef TINY_THREE_PRICE
    if (f.cdef_choice) cdef_index = choose_cdef(f);
#endif
#ifdef TINY_KEEP_RECON
    if (!alpha) {
#ifdef TINY_THREE_PRICE
      if (cdef_index > 0) tiny_cdef.index[index] = uint8_t(cdef_index);
#endif
      for (int y = 0; y < 64 && sb_top + y < tiny_cdef.rows; y += 4) for (int x = 0; x < 64 && sb_left + x < tiny_cdef.stride; x += 4)
        tiny_cdef.skip[(sb_top + y) / 4 * (tiny_cdef.stride / 4) + (sb_left + x) / 4] = E.mi_skip[(SBY + y) >> 2][(SBX + x) >> 2];
    }
#endif
#ifdef TINY_THREE_PRICE
    if (restoring) restoration::superblock(rc, f, true);
#endif
    write_tree(&rc, SBX, SBY, 4);
#ifdef TINY_THREE_PRICE
    cdef_index = -1;   // nothing was coded
#endif
    if (alpha && !E.lossless) {   // blocks outside the frame are not coded
      const int cell = crosses_frame(SBX, SBY, 4) ? 8 : 64;
      for (int y = SBY; y < SBY + visible_height(); y += cell) for (int x = SBX; x < SBX + visible_width(); x += cell)
        alpha_exact = alpha_exact && !alpha_endpoint_errors(x, y, cell, &E.rec[0][y][x], FW);
    }
    leave_superblock();
#ifdef TINY_WIDE_LOSSLESS
    if (replaying) {
      record_replay();
    }
#endif
#ifdef TINY_CPP_FEEDBACK
#ifdef TINY_THREE_PRICE
    if (three_price) {
#ifdef TINY_TP_SB_STATS
      if (!E.aux) {
        int64_t *st = tp_sb_stats[index & 15], sse = 0;
        st[0] = int64_t(tp_work >> 12) - tp_sb_start; st[1] = int64_t(rc.n - tp_sb_bytes);
        for (int p = 0; p < 3; ++p) for (int y = SBY; y < SBY + 64; ++y) for (int x = SBX; x < SBX + 64; ++x) {
          const int d = E.src[p][y][x] - E.rec[p][y][x]; sse += d * d;
        }
        st[2] = sse;
        int32_t f[tp::feature_count];
        tp_features->block(0, 0, 64, f);
        for (unsigned k = 0; k < tp::feature_count; ++k) st[3 + k] = f[k];
      }
#endif
      tp_blocks.active = false;
    }
#else
    if (use_feedback) {
      const double work = measured_work(feedback_work_mix) - start_work;
      if (tile_budget) tile_feedback.observe(work);
      else feedback.observe(index, work);
    }
#endif
#endif
  }
#ifdef TINY_THREE_PRICE
  if (restored) {   // the headers again, with restoration
    o = {}; seq_header(&o, frame_w, frame_h, E.mono, identity);
    b = {}; frame_header(&b, &f, E.mono); bits_align(&b);
  }
#endif
  rc_finish(&rc);
#ifdef TINY_THREE_PRICE
  if (three_price) tp_last_work = alpha_work + measured_work(tuning::tile_work_mix) - frame_work_start;
#endif
#ifdef TINY_WIDE_LOSSLESS
  record_identity_baseline = false;
  if (replaying) replay_superblocks(rc.lost ? ~size_t(0) : rc.n);
#endif
  const auto obu_size = [](size_t payload) {   // with one byte of type and at least one of length
    size_t size = payload + 2;
    for (size_t length = payload >> 7; length; length >>= 7) ++size;
    return size;
  };
  rc_t *best = &rc;
  size_t best_size = obu_size(b.b.n + rc.n);
#ifdef TINY_WIDE_LOSSLESS
  if (replaying && rc.n != 0) for (LosslessTrial &t : lossless_trials) {
    if (!t.active || (t.identity && rc.n < 256)) continue;
    bitw_t header = {0};
    writing_identity_trial = t.identity;
    frame_header(&header, &f, E.mono);
    bits_align(&header);
    writing_identity_trial = false;
    rc_finish(&t.rc);
    const size_t size = obu_size(header.b.n + t.rc.n);
    if (!rc.lost && (t.rc.n >= rc.n || size >= best_size)) continue;
    best = &t.rc; best_size = size; b = header;
  }
  for (LosslessTrial &t : lossless_trials) if (t.active && best != &t.rc) tiny_output_drop(t.rc);
#endif
  if (best != &rc) tiny_output_drop(rc);
  obu_header(&o, 6, b.b.n + best->n);
  memcpy(out->head, o.buf, o.n);
  memcpy(out->head + o.n, b.b.buf, b.b.n);
  out->head_size = o.n + b.b.n;
  out->data = *best;
#ifdef TINY_STATS
  tiny_st[alpha][TS_bytes] = (int)out->size();
  tiny_st[alpha][TS_luma_quota_spent] = E.luma_quota.spent;
  tiny_st[alpha][TS_luma_quota_trials] = E.luma_quota.trials;
#endif
#ifdef TINY_CPP_FEEDBACK
  if (frame_work) *frame_work = measured_work(tuning::tile_work_mix) - initial_work;
#ifdef TINY_THREE_PRICE
  if (frame_work && E.lossless) *frame_work *= lossless_work_scale;
#endif
#endif
  E.settings = NULL;
  E.speed_choices = NULL;
  return tiny_output.exceeded ? TAVIF_OVER_LIMIT : (long)out->size();
}

int tiny_share_alpha_budget(double speed) {
#ifdef TINY_THREE_PRICE
  (void)speed;
  return 1;   // alpha is searched first and charged to the tile budget
#endif
  return work_feedback_mode == tuning::WorkFeedbackMode::TileBudget &&
         block_rate_feedback && tuning::search_cutback_share(false, speed) > 0;
}

static void set_input(const FrameInput &input) {
  frame_input = input;
  frame_w = input.source->width;
  frame_h = input.source->height;
#ifdef TINY_KEEP_RECON
  tiny_recon_superblocks = sb_columns() * sb_rows();
  const int alpha = input.samples == SamplesAlpha || input.samples == SamplesWideAlpha;
  kept_recon[alpha] = (uint8_t *)realloc(kept_recon[alpha], (size_t)frame_w * frame_h * 3);
  memset(kept_recon[alpha], 128, (size_t)frame_w * frame_h * 3);
  if (!alpha) {
    const int stride = tiny_cdef.stride = (frame_w + 7) & ~7, rows = tiny_cdef.rows = (frame_h + 7) & ~7;
    for (auto &plane : tiny_cdef.plane) { plane = (uint8_t *)realloc(plane, (size_t)stride * rows); memset(plane, 128, (size_t)stride * rows); }
    tiny_cdef.skip = (uint8_t *)realloc(tiny_cdef.skip, (size_t)stride * rows / 16); memset(tiny_cdef.skip, 1, (size_t)stride * rows / 16);
    tiny_cdef.index = (uint8_t *)realloc(tiny_cdef.index, (size_t)sb_columns() * sb_rows()); memset(tiny_cdef.index, 0, (size_t)sb_columns() * sb_rows());
  }
#endif
}

#ifdef TINY_THREE_PRICE
static bool lossy_gbr;   // lossy colour as G, B, R planes (rgb_is_smaller() in tavif.c)
void tiny_lossy_gbr(int on) { lossy_gbr = on; }
int tiny_subsample_requested(void) { return subsampling; }

// Before the frames of an image are coded. A lossy alpha frame shares its budget and price with colour, which is coded
// first: its cells join the plan. A lossless one is coded first and buys its trials at the price colour starts with, so
// colour is measured here and not again in its own frame.
TINY_WASM_SIZE void tiny_tp_plan(const tiny_source *source, int opaque, int fill_hidden, tiny_quality quality, tiny_quality alpha_quality, const double *speed) {
  namespace tp = tuning::three_price;
  tp_last_work = 0;
  tp_measured = false;
  memset(tp_ctl.pixels, 0, sizeof tp_ctl.pixels);
  tp_ctl.price = 0;
  const bool alpha = tiny_lossy(alpha_quality);
  if (opaque || !speed || (!alpha && tiny_exact(quality))) return;
  if (alpha) quality = alpha_quality;
  set_input({source, alpha ? SamplesAlpha : lossy_gbr ? SamplesGbr : SamplesYcc, !alpha && fill_hidden, true});
  E.settings = &base_settings;
  E.aux = alpha; E.lossless = 0;
  for (auto &plane : E.src) memset(plane, 128, sizeof plane);
  measure_lossy(tp_stats);
  tp::Features::grey = alpha || (g_sample_depth == 8 && E.settings->gmono && tp_stats.grey);
  set_subsampling(!tp::Features::grey);
  tp::interpolate(tp_model, error_price(quality).qindex, tp_blocks.proposal_work, tp_blocks.proposal_saving);
  if (alpha) { tp_ctl.model_cells(tp_model, tp::calibration.option_count); return; }
  tp_measured = true;
  start_controller(*speed, 0, false);
}
#endif

long tiny_encode_alpha(const tiny_source *source, tiny_quality quality, tiny_frame *out, const double *speed, double *frame_work) {
  set_input({source, SamplesAlpha, false, true});
#ifdef TINY_THREE_PRICE
  const double colour_work = tiny_lossy(quality) ? tp_last_work : 0;   // lossy alpha comes last
#else
  constexpr double colour_work = 0;
#endif
  const long n = encode_frame(1, 0, quality, out, speed, 0, colour_work, frame_work, false);
  return n > 0 && tiny_lossy(quality) && !alpha_exact ? -1 : n;
}

int tiny_mono(void) { return E.mono; }
void tiny_grey_mono(int on) { base_settings.gmono = on; }   // last encode was monochrome (alpha, or a grey colour frame with gmono)
