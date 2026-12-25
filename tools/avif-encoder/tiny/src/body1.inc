
// ================================================================ frame constants / state
// The search and the writer see a window of the frame: the current 64x64 superblock with the row above it (64 pixels further
// to the right for prediction) and the column left of it. Block coordinates (x, y) are window coordinates, with the
// superblock at (SBX, SBY), so strides and addresses are compile-time constants and the state does not grow with the frame.
#define FW 256                      // window stride and height in pixels
#define FH 80
#define MI (FW / 4)                 // the same in 4x4 cells
#define MIH (FH / 4)
enum { SBX = 16, SBY = 8, SB4 = 16 /* cells per superblock side */ };
enum { MAX_FRAME_WIDTH = 4096 };    // of one tile: per-column state is sized for it
static int frame_w = 256, frame_h = 256;
static int sb_left, sb_top;         // frame position of the superblock in the window
static int left_edge, top_edge;     // window coordinates have neighbours past these: 0, at the frame's edges the superblock's own
static inline int sb_columns(void) { return (frame_w + 63) >> 6; }
static inline int sb_rows(void) { return (frame_h + 63) >> 6; }
// Blocks cover the frame rounded up to 8 pixels; the source's last row and column fill the remainder.
static inline int coded_w(void) { return (frame_w + 7) & ~7; }
static inline int coded_h(void) { return (frame_h + 7) & ~7; }
#if defined(TINY_DEV) || defined(TINY_RECON)
#define TINY_KEEP_RECON
int tiny_recon_superblocks;         // how many of the last frame have one: hidden superblocks at the end do not
static uint8_t *kept_recon[2];      // [alpha]: the last frame's planes before the in-loop filters, for checks
int tiny_no_filters;                // 1: signal no in-loop filters, so a decoder's output must equal tiny_recon()
#endif
static inline int superblock_index(void) { return (sb_top >> 6) * sb_columns() + (sb_left >> 6); }
// frame_x / frame_y give the position in the frame, sb_x / sb_y the one inside the superblock.
static inline int frame_x(int x) { return x - SBX + sb_left; }
static inline int frame_y(int y) { return y - SBY + sb_top; }
static inline int sb_x(int x) { return x - SBX; }
static inline int sb_y(int y) { return y - SBY; }
// Chroma subsampling of the frame being coded, as shifts. The chroma planes keep the window's origin and stride: plane_x()
// and plane_y() give the sample of plane p that covers the luma position.
#ifdef TINY_THREE_PRICE
static int ss_x, ss_y;
static inline int shift_x(int p) { return p ? ss_x : 0; }
static inline int shift_y(int p) { return p ? ss_y : 0; }
static inline int plane_x(int p, int x) { return p ? SBX + ((x - SBX) >> ss_x) : x; }
static inline int plane_y(int p, int y) { return p ? SBY + ((y - SBY) >> ss_y) : y; }
// Does plane p store a sample at this offset from an even luma position?
static inline bool stored(int p, int r, int c) { return !p || !((r & ss_y) | (c & ss_x)); }
static inline float stored_planes(void) { return 1 + 2.0f / (1 << (ss_x + ss_y)); }   // samples per pixel
// Where chroma has fewer samples, the chroma of blocks with a side of 4 comes with the last of those that share it.
static inline bool has_chroma(int x, int y, int w, int h) { return (w > 4 || !ss_x || x & 4) && (h > 4 || !ss_y || y & 4); }
static inline bool has_chroma(int x, int y, int n) { return has_chroma(x, y, n, n); }
static inline int large_chroma() { return 4 >> (ss_x + ss_y); }   // 32x32 transforms per chroma plane of a 64x64 block
#else
enum { ss_x = 0, ss_y = 0 };
#define shift_x(p) 0
#define shift_y(p) 0
#define plane_x(p, x) (x)
#define plane_y(p, y) (y)
#define stored(p, r, c) true
#define stored_planes() 3
#define has_chroma(...) true
#endif
// Whether a w x h block has one value, w a multiple of 8.
template<typename Sample>
static TINY_WASM_NOINLINE TINY_WASM_SIZE bool uniform(const Sample *first, int w, int h) {
  const uint64_t value = *first * (~uint64_t(0) / Sample(~0));
  for (int r = 0; r < h; ++r, first += FW) for (int c = 0; c < w; c += 8 / sizeof(Sample)) {
    uint64_t samples;
    memcpy(&samples, first + c, sizeof samples);
    if (samples != value) return false;
  }
  return true;
}

static inline bool has_left(int x) { return x > left_edge; }
static inline bool has_above(int y) { return y > top_edge; }
static inline void place_superblock(int x, int y) {
  sb_left = x; sb_top = y;
  left_edge = x ? 0 : SBX; top_edge = y ? 0 : SBY;
}
// Block record of the aligned block of 4 << lvl pixels at (x, y): 256 + 64 + 16 + 4 + 1 records, large blocks first.
enum { BL_COUNT = 341 };
static inline int bl_index(int lvl, int x, int y) {
  static const uint8_t first[5] = {85, 21, 5, 1, 0};
  return first[lvl] + ((sb_y(y) >> (lvl + 2)) << (4 - lvl)) + (sb_x(x) >> (lvl + 2));
}
enum { DC_PRED, V_PRED, H_PRED, D45_PRED, D135_PRED, D113_PRED, D157_PRED, D203_PRED, D67_PRED,
       SMOOTH_PRED, SMOOTH_V_PRED, SMOOTH_H_PRED, PAETH_PRED, UV_CFL = 13 };
enum { TX_DCT = 0, TX_ADST_DCT = 1, TX_DCT_ADST = 2, TX_ADST_ADST = 3, TX_IDTX = 9, TX_V_DCT = 10, TX_H_DCT = 11,
       TX_LINE = 12 };   // the likelier of the two before it   // first = vertical (column) transform, second = horizontal

#ifdef TINY_CPP_FEEDBACK
enum class ChildTransformSearch { Normal, BestMode, PolicyModes, CheapPartition };
#endif

#ifdef TINY_THREE_PRICE
enum { RECT_CUTS = 8 };   // a 16x8 or 32x16 block has up to eight luma transforms
#else
enum { RECT_CUTS = 4 };
#endif
typedef struct {
  uint8_t lvl, skip, ymode, uvmode, txtype, cfl_js, cfl_idx; int8_t ad, uad;   // uad: chroma angle delta (directional uv mode)
  uint8_t pn[2];                       // palette sizes (Y, UV)
  pal_sample_t pc[24];                 // palette colours (Y[8], U[8], V[8])
  uint8_t txsp, tt4[RECT_CUTS];                 // 8x8 block with luma split into four 4x4 transforms (tx_depth 1): their tx types
  int16_t eob4[RECT_CUTS];                     //   and eobs (raster = morton order)
  int16_t eob[3];
  uint8_t fi;                          // filter intra mode + 1 (lossless 4x4 DC blocks), 0 = none
#ifdef TINY_THREE_PRICE
  float luma_cost;                     // luma distortion + lambda x coefficient bits (no mode bits)
#endif
} blk_t;

typedef struct {
  uint8_t src[3][FH][FW], rec[3][FH][FW];
  uint8_t pm[2][FH][FW];                // palette colour-index maps (Y, UV)
  int16_t qc[3][64 * 64];               // quantised levels, libaom layout (pos = col * n + row), morton-addressed
  blk_t bl[BL_COUNT];                   // block record per level (4<<lvl pixels), see bl_index
  uint8_t split[BL_COUNT];              // partition decision at level
  ModeCtx mc; CoefCtx cc;
  cdf_t fi_cdf[4][3], fim_cdf[6];       // use_filter_intra (4x4..32x32), filter_intra_mode
  const tiny_settings *settings;
  const tuning::SearchSettings *speed_choices;
  float cfl_dc_trial_share;
#ifdef TINY_CPP_FEEDBACK
  tuning::LumaTrialQuota luma_quota;
  float split_probe_share;
  float split_score_margin;
  float chroma_angle_share;
  ChildTransformSearch child_transform_search;
  const tiny_settings *budget_floor, *alpha_budget_floor;
  float alpha_cutback;
  double alpha_work_deadline;
#ifndef TINY_THREE_PRICE
  bool reserve_candidates;
#endif
  unsigned spare_parent_trials;
  unsigned transform_setup_cost;
#ifndef TINY_THREE_PRICE   // the ordinary build's work feedback
  const tiny_settings *cheap_budget_floor;
  float lossy_cutback, palette_search_share, split_work_price;
  double block_work_deadline;
  double candidate_work_deadline;
  double superblock_work_allowance;
  unsigned tiny_transform_setup_cost;
#endif
  float chroma_rate_increase;
#ifdef TINY_THREE_PRICE
#endif
  bool block_work_limited;
#endif
  int qidx, dcq, acq, uv_acq, uv_ac_delta;
#ifndef TINY_THREE_PRICE
  int quality;
#endif
  float lambda, last_sse;
  int mono, lossless, grey, aux;   // aux: alpha frame (mono is also set for grey colour frames coded as monochrome)                   // alpha frame: luma only, qidx 0
  // decision-pass neighbourhood
  uint8_t mi_skip[MIH][MI], mi_ymode[MIH][MI], mi_tx[MIH][MI];   // mi_tx: luma transform width per 4x4 cell (tx_size context)
} enc_t;
static enc_t E;
alignas(16) static uint8_t window_rgba[66][4 * 68];   // the source pixels of the superblock, with one more on every side
static inline const uint8_t *rgba_at(int x, int y) { return window_rgba[sb_y(y) + 1] + 4 * (sb_x(x) + 1); }
#ifdef TINY_WIDE_LOSSLESS
static uint16_t wide_source[3][FH][FW];   // window
static int wide_chroma_re;
#endif
static uint8_t mi_lvl[MIH][MI], w_lvl[MIH][MI];   // block level per 4x4 cell (decision / write pass)
static blk_t left_blocks[MIH];                    // block records along the left edge of the superblock, per 4x4 row
#ifdef TINY_THREE_PRICE
// Blocks with sides of different length: a node of 8x8 to 32x32 in two halves or four quarters, one above the other (wide)
// or side by side (tall). Their 4x4 cells hold both sides (log2, with the top bit set) as level and, uncut, as transform
// size; contexts compare widths upwards and heights to the left. E.split: 1 four squares, else a RectSplit.
enum RectSplit { WIDE_HALVES = 2, TALL_HALVES, WIDE_QUARTERS, TALL_QUARTERS };
static inline int rect_cell(int lw, int lh) { return 128 | lw << 3 | lh; }
static blk_t rect_blocks[256];                    // by the block's first 4x4 cell in the superblock
static TINY_TP_APART inline blk_t &rect_block(int x, int y, int cell) {   // that holds the pixel
  const int lw = cell >> 3 & 7, lh = cell & 7;
  return rect_blocks[(sb_y(y) >> lh << lh >> 2) * 16 + (sb_x(x) >> lw << lw >> 2)];
}
static inline int split_cell(int lvl, int split) {
  const int less = split > TALL_HALVES ? 2 : 1, tall = split & 1;
  return rect_cell(lvl + 2 - (tall ? less : 0), lvl + 2 - (tall ? 0 : less));
}
static inline int level_above(int v) { return v & 128 ? (v >> 3 & 7) - 2 : v; }
static inline int level_left(int v) { return v & 128 ? (v & 7) - 2 : v; }
static inline int tx_above(int v) { return v & 128 ? 1 << (v >> 3 & 7) : v; }
static inline int tx_left(int v) { return v & 128 ? 1 << (v & 7) : v; }
// The same records say whether the block's chroma has a smooth mode, for the edge filter of its neighbours' chroma: in bit 6
// beside a cell's shape, in bit 0 of a width (always a multiple of four).
static inline int tx_smooth_chroma(int v) { return v & (v & 128 ? 64 : 1); }
#else
#define level_above(v) (v)
#define level_left(v) (v)
#define tx_above(v) (v)
#define tx_left(v) (v)
#endif
static uint8_t above_palette[MI];                 // whether the 4x4 cell above the superblock has a luma palette

// Frame state derived from the active settings.
static int g_txsel;
static int g_dq_cur, g_dq_sb, g_dq_pending;
static cdf_t g_dq_cdf[5];
#ifdef TINY_THREE_PRICE
static constexpr int g_photo = 0;                       // no choice hangs on the kind of image
#else
static int g_photo;                                     // photographic tile
static int g_lowcol;                                    // tile of few colours
#endif
#ifdef TINY_STATS
#define PH(key) (E.settings->key < 0 ? g_photo : E.settings->key)
#else
#define PH(key) g_photo
#endif
#ifdef TINY_THREE_PRICE   // luma modes tried although the ranking left them out
#define FORCED_MODES E.settings->pxs
#else
#define FORCED_MODES (PH(ph_xm) ? E.settings->pxs : E.settings->xm)
#endif

#define BLOCK_COUNT(key, x, y, level) \
  tuning::sample_count(E.settings->key, E.settings->key##_fraction, tuning::Knob::key, \
                       {(uint32_t)frame_x(x), (uint32_t)frame_y(y), (uint32_t)(level)})

// Benchmark overrides update the base settings before the speed policy resolves each frame.
static tiny_settings base_settings = {
#include "settings_init.inc"
};

void tiny_reset_search(void) {
  tuning::set_search_defaults(base_settings);
  tuning::set_partition(base_settings, 0);
  tuning::set_chroma_palette(base_settings, 0);
  tuning::set_luma_transform(base_settings, 0);
  tuning::set_lossless(base_settings, 0);
}

static int transform_split_enabled(int txs, int photo) {
#ifdef TINY_THREE_PRICE
  (void)photo;
  return txs == 2;   // else the block is offered the split
#else
  return txs == 2 || (txs == 1 && photo) || (txs == 3 && !photo);
#endif
}

#if defined(TINY_STATS)
static unsigned luma_trial_quota;
static int block_rate_feedback = 2;
static tuning::WorkFeedbackMode work_feedback_mode;
#endif
#if !defined(TINY_STATS)
static constexpr unsigned luma_trial_quota = 0;
static constexpr int block_rate_feedback = 2;
static constexpr auto work_feedback_mode = tuning::WorkFeedbackMode::TileBudget;
#endif

static int alpha_endpoint_penalty = 65536;
#ifdef TINY_THREE_PRICE
// Calibration hooks: force one joint configuration for every superblock (-1: controller), and
// report the last tile's measured work in budget units.
static int tp_force = -1;
static double tp_last_work;
static int tp_last_class = -1;
extern "C" int tiny_tp_last_class(void) { return tp_last_class; }
static uint32_t tp_force_mask;
extern "C" void tiny_tp_force(int config) { tp_force = config; }
extern "C" void tiny_tp_force_mask(uint32_t mask) { tp_force_mask = mask; }
extern "C" double tiny_tp_last_work(void) { return tp_last_work; }
#ifdef TINY_WK_PROFILE
extern "C" uint64_t *tiny_wk_profile(void) { return tiny_wk_prof; }
extern "C" int tiny_wk_profile_count(void) { return WKP_N; }
#endif
extern "C" double tiny_tp_budget(double speed) { return double(tuning::three_price::budget(speed)); }
// Per-block state of the colour frame being coded: decide() reads it at every partition depth.
struct ThreePriceBlocks {
  bool active;
  unsigned count;                                   // options
  const tuning::three_price::Model *model;
  const tuning::three_price::Features *features;
  const tiny_settings *option;                      // resolved settings of each option
  int64_t price;                                    // of work: Q32 bytes per unit, the same for every block
  int64_t trial_price;                              // the same, and set for exact frames too, which have no options
  int32_t proposal_work[tuning::three_price::proposal_count + 1], proposal_saving[tuning::three_price::proposal_count + 1];   // Q16
  float probe_share, angle_share;                   // extras at full strength
  unsigned parent_choice[5];                       // the option of the enclosing block at each depth
  // Parent cost: each depth's modelled reference rate (Q16 bytes) and the rate scale its children take
  // from the parent's coded cost (Q16); the tile's sums of coded and modelled parent cost.
  int64_t r_model[5];
  int64_t rate_scale[5];
  double real_sum, model_sum;
};
static ThreePriceBlocks tp_blocks;
static uint32_t search_draw(int x, int y, int lvl);
// An optional trial, bought where it is expected to pay. What a trial saved per byte it could have saved and
// what it cost are measured on the tile as it is coded, starting from a prior; a block runs the trial when the
// expected saving beats the expected work at the block's dithered mu, like every option and split. Trials inside
// a leaf count .8 of it: that much of what they save at setting 1 belongs to leaves that are still in the final partition. Slower
// settings keep less, .4 at .5 and .25 at 0, but there the weight changes nothing at equal work, nor does knowing that the
// block's surroundings are about to lose.
#ifndef TP_TRIAL_NEAR
#define TP_TRIAL_NEAR 16
#endif
// What superblocks taught holds for superblocks like them only: away from the mean features of the
// superblocks that ran trials, the learnt yield returns to the prior.
static int16_t tp_sb_kind[tuning::three_price::feature_count];   // the current superblock's features, log2 densities in sixteenths
// The split loops being searched, per level: the cost of the block whole (0: not known), of the blocks before this one, its number.
static struct { float whole, sum; int child; } tp_race[5];
static struct { float whole, child[4]; int children; } rect_node[5];   // what the open node of each level cost whole and in quarters
struct PricedTrial {
  float saved, offered, work, count, prior, near;   // prior: saving per byte and unit; near: weight of the lessons here
  float seen[tuning::three_price::feature_count], seen_count;
  void reset(float yield, float units) { *this = {}; offered = 32; saved = yield * offered; count = 8; work = units * count; prior = yield / units; near = 1; }   // as much weight as 8 trials, 32 bytes
  TINY_WASM_NOINLINE TINY_WASM_SIZE void approach() {
    if (!seen_count) { near = 1; return; }
    constexpr int n = tuning::three_price::feature_count;
    constexpr float half = float(TP_TRIAL_NEAR) * TP_TRIAL_NEAR * (n - 1);
    float far = 0;
    for (int i = 1; i < n; ++i) { const float d = tp_sb_kind[i] - seen[i] / seen_count; far += d * d; }
    near = half / (half + far);
  }
  float yield() const { return prior + near * (saved * count / (offered * work) - prior); }
  // A trial that is not run teaches nothing: once a few poor results put the expected saving below the price, the
  // estimate could never recover and the rest of the tile went without. With `explore`, one block in 16, chosen by
  // the dither's cheapest draws, pays 1/32 of the price, so the estimate keeps following the content.
  TINY_WASM_NOINLINE TINY_WASM_SIZE bool pays(float bytes, int x, int y, int lvl, bool explore = false) const {
    const unsigned draw = search_draw(x, y, lvl) >> (tuning::activation_bits - 6);
    const int64_t at = tp_blocks.trial_price * tuning::three_price::dither.q16[draw] >> (explore && draw < 4 ? 21 : 16);
    return bytes > 0 && bytes * yield() * 4294967296.0f > float(at);
  }
  void learn(float bytes, float gain, uint64_t start) { learn(bytes, gain, int64_t((tp_work - start) >> 12)); }
  TINY_WASM_NOINLINE TINY_WASM_SIZE void learn(float bytes, float gain, int64_t units) {
    offered += bytes; saved += gain > 0 ? gain : 0; work += float(units); count += 1;
    for (int i = 1; i < tuning::three_price::feature_count; ++i) seen[i] += tp_sb_kind[i];
    seen_count += 1; approach();
  }
};
// Trials whose gain is forecast from the block, in bytes and in work: one level per kind, learned from the tile.
struct ForecastTrial {
  static constexpr float lesson = 8;   // the weight of a trial: a tile starts as if it had seen gains of 8 bytes
  PricedTrial level;
  void reset() { level.reset(1, 64); }
  bool pays(float gain, float units, int x, int y, int n) const { return level.pays(gain * 32 / units, x, y, 31 - __builtin_clz(n) - 2); }   // half of a gain lasts
  TINY_WASM_NOINLINE TINY_WASM_SIZE void learn(float gain, float units, float saved, uint64_t start) {
    level.learn(gain * lesson, saved * lesson, int64_t(float((tp_work - start) >> 12) * 64 / units));
  }
};
static PricedTrial tp_merge_trial[2];   // four 8x8 blocks as one 16x16: luma kept, luma coded again
static PricedTrial tp_type_trial[2];    // the winning mode's other transform type: 8x8, 16x16
static PricedTrial tp_split_trial;      // a 16x16 block's luma as four 8x8 transforms
// Lossless alpha: approximate palettes of 16x16 blocks, and the palette sizes after the first that brought nothing. What
// they save is not in proportion to the block's cost, so an offer counts as one byte and the yield is bytes per trial.
static PricedTrial tp_approximate_palette[2], tp_further_sizes[4], tp_exact_split[8];
// The trials inside a leaf beyond its first luma mode and first chroma predictor. How much of a block's cost one
// saves differs a hundredfold between blocks and shows beforehand in a quantity the block has at hand (its class),
// so each kind, block size and class has its own expectation: a compile-time prior (three_price_trials.inc,
// fitted by bench/three_price/fit_trials.py), corrected by what the tile's own trials bring.
enum LeafTrial : unsigned { identity_trial, mode_trial, cfl_trial, dc_trial, palette_trial, chroma_palette_trial, line_trial, size_trial, further_mode_trial, direction_trial, small_split_trial,
  // A palette trial is bought in three steps, each when the one before has shown what is left to win: counting the colours
  // (palette_trial), searching sizes and maps, and smoothing and coding the best one. The next kind is chroma's in each.
  palette_search_trial, chroma_palette_search_trial, palette_code_trial, chroma_palette_code_trial, leaf_trial_kinds };
#include "three_price_trials.inc"
static PricedTrial tp_leaf_trials[leaf_trial_kinds][4][8];
// What the tile's palette trials returned against their forecast, by step, plane and 8x8 or larger: a content where they
// fail does so in every class, and each class alone would need too many failures to learn it. It starts as if it had seen the
// forecast come true for 8 bytes and two trials of the mean size: against 8 bytes alone three failures on large blocks ended all
// palettes of a tile, for up to 4 dB at low qualities.
struct PaletteReturns {
  float real, forecast, tries;   // bytes
  float block;   // of real: what the block being decided added
  float factor() const {
    const float prior = 8 + (tries > 0 ? 2 * forecast / tries : 0);
    return (prior + real) / (prior + forecast);
  }
  void fade() { real *= 0.97f; forecast *= 0.97f; tries *= 0.97f; }   // per superblock
};
static PaletteReturns tp_palette_returns[6][2];
static TINY_WASM_SIZE void reset_leaf_trials(void) {
  const int *const knot = leaf_trial_knots;
  const int i = E.qidx < knot[1], span = knot[i] - knot[i + 1];
  const int t = E.qidx > knot[0] ? 0 : E.qidx < knot[2] ? span : knot[i] - E.qidx;
  const auto at = [&](const auto (&curve)[3], int scale) { return (curve[i] * (span - t) + curve[i + 1] * t) * scale / span; };
  for (unsigned k = 0; k < leaf_trial_kinds; ++k) for (unsigned s = 0; s < 4; ++s) for (unsigned c = 0; c < 8; ++c) {
    const int level = at(leaf_trial_level[k][s], 4) - 4 * leaf_trial_yield[k][s][c];   // sixteenths of an octave
    tp_leaf_trials[k][s][c].reset(tuning::three_price::scale_exp2(1 << 20, level) * (1.0f / (1 << 20)),
                                  float(at(leaf_trial_work[k], 1) << (2 * s)) / (k == cfl_trial || k == dc_trial || k == direction_trial || k == chroma_palette_trial || k == chroma_palette_search_trial || k == chroma_palette_code_trial ? 1 << (ss_x + ss_y) : 1));
  }
  memset(tp_palette_returns, 0, sizeof tp_palette_returns);
}
static inline int trial_class(int v) { return v < 0 ? 0 : v > 7 ? 7 : v; }
// One offer: `cost` is what the block costs without the trial (squared error plus lambda x bits).
static uint64_t tp_palette_work;   // spent on lossy palette trials
#ifndef TP_MORE_MODES
#define TP_MORE_MODES 0.25f
#endif
struct LeafOffer {
  PricedTrial *trial;
  PaletteReturns *returns = nullptr;
  float bytes, weight; uint64_t start;   // weight: what a saving here is worth in the file. See PricedTrial, for palettes
                                         // see palette_weight.
#ifdef TP_TRIAL_LOG
  int id[4];
#endif
  LeafOffer() : trial(nullptr), bytes(0), weight(0), start(0) {}   // nothing to try
  TINY_WASM_NOINLINE TINY_WASM_SIZE LeafOffer(LeafTrial kind, int cls, float cost, int x, int y, int n) : trial(nullptr), bytes(cost / (8 * E.lambda)), weight(kind == further_mode_trial ? 0.2f : 0.8f), start(tp_work) {   // what a further mode saves, other trials would mostly have found
    // A wrong 0 or 255 in alpha is priced out of reach: beyond two bytes per pixel the cost says nothing about bytes.
    if (E.aux && bytes > 2 * n * n) bytes = 2 * n * n;
    if (tp_blocks.active && n >= 8) trial = &tp_leaf_trials[kind][31 - __builtin_clz(n) - 3][trial_class(cls)];
#ifdef TP_TRIAL_LOG
    id[0] = kind; id[1] = n; id[2] = trial_class(cls); id[3] = E.qidx;
#endif
  }
  TINY_WASM_NOINLINE TINY_WASM_SIZE bool pays(int x, int y, int n) const {
#ifdef TP_TRIAL_LOG   // 2: buys every step of a palette, the rest as usual
    if (TP_TRIAL_LOG < 2 || id[0] == palette_trial || id[0] == chroma_palette_trial || id[0] >= palette_search_trial) return true;
#endif
    return !trial || trial->pays(bytes * (returns ? weight * returns->factor() : weight), x, y, 31 - __builtin_clz(n) - 2);
  }
  // Whether more of the same trial would pay at this share of its saving.
  bool extends(float share, int x, int y, int n) const { return trial && trial->pays(bytes * weight * share, x, y, 31 - __builtin_clz(n) - 2); }
  TINY_WASM_NOINLINE TINY_WASM_SIZE void learn(float saved) {   // in the units of `cost`
    if (!trial || (E.aux && saved >= alpha_endpoint_penalty)) return;   // it repaired such a sample
    if (bytes > 1e6f) return;   // offered against nothing: no measure of a saving
    const float gain = saved / (8 * E.lambda);
    if (returns) {
      const float forecast = bytes * trial->yield() * trial->work / trial->count;
      returns->forecast += forecast < 64 ? forecast : 64;
      returns->tries += 1;
      const float real = gain < 0 ? 0 : gain < 64 ? gain : 64;
      returns->real += real;
      returns->block += real;
    }
    trial->learn(bytes, gain, start);
#ifdef TP_TRIAL_LOG
    fprintf(stderr, "TPT %d %d %d %d %.3f %.3f %d\n", id[0], id[1], id[2], id[3], bytes, saved > 0 ? saved / (8 * E.lambda) : 0, int((tp_work - start) >> 12));
#endif
  }
};
static tuning::three_price::SplitLoop tp_split_loop[3];   // [1]: of 64x64 blocks, whose saving is too uneven to teach the smaller ones; [2]: of those search_whole64() took
static tuning::three_price::Controller tp_ctl;   // the image's price controller
static const tuning::three_price::Features *tp_features;   // of the superblock being coded
// Whether a 16x16 block is tried whole before it is split. What the try brings beyond the split and the blocks merged from
// it falls with the range of the luma and grows with the share of flat pixels, and differs widely between images: that is learnt.
struct WholeTrial {
  float block_bytes, block_units;   // the block at hand: modelled rate and work
  int range;                        // its luma's
  float real, forecast;   // bytes the tries seemed to bring, and were expected to
  float work, units;      // their work, and that of the reference search of their blocks
  float seeming;          // the forecast for the block at hand
  void reset() { *this = {}; work = 7.2f; units = 8; }
  TINY_WASM_NOINLINE TINY_WASM_SIZE bool pays(int x, int y) {
    // Per 10,000 bytes of the block, by half octaves of the range in quantiser steps, and the multiple by quarters of flat
    // pixels (in eighths): what a try brings, measured by coding blocks both ways, and what it seems to bring to the encoder.
    static constexpr uint8_t brings[7] = {188, 144, 107, 105, 39, 28, 10}, flat_brings[4] = {8, 29, 32, 40};
    static constexpr uint8_t seems[7] = {203, 169, 150, 121, 71, 54, 51}, flat_seems[4] = {8, 15, 18, 21};
    int32_t f[tuning::three_price::feature_count];
    tp_features->block(sb_x(x), sb_y(y), 16, f);
    int flat = f[tuning::three_price::flat] >> 6, at = ((tuning::three_price::log2_16(range) - tuning::three_price::log2_16(E.acq) + 48) >> 3) - 3;
    if (flat > 3) flat = 3;
    at = at < 0 ? 0 : at > 6 ? 6 : at;
    const float bytes = block_bytes * (1 / 80000.0f);
    seeming = bytes * (seems[at] * flat_seems[flat]);
    if (seeming > 64) seeming = 64;
    const unsigned draw = search_draw(x, y, 2) >> (tuning::activation_bits - 6);
    const float price = float(tp_blocks.trial_price) * (1 / 4294967296.0f) * tuning::three_price::dither.q16[draw] * (0.5f / 65536);
    // One block in 64 pays a 32nd of the price, so that the image can change its mind; four more a quarter before the first
    // tries, and fewer with each.
    const float part = !draw ? 1 / 32.0f : float(draw - 1) * (units - 6) < 8 ? 0.25f : 1;
    return bytes * (brings[at] * flat_brings[flat]) * (4 + real) * units > (4 + forecast) * work * price * block_units * part;
  }
  void tried(int64_t own) { forecast += seeming; work += float(own) / block_units; units += 1; }
  void learn(float bytes) { real += bytes < 0 ? 0 : bytes < 64 ? bytes : 64; }
  void fade() { real *= 0.97f; forecast *= 0.97f; }   // per superblock
};
static WholeTrial tp_whole_trial;
static int32_t tp_last_features[tuning::three_price::feature_count];
// The last colour tile's feature sums (calibration: tile totals are the sums of the block terms).
extern "C" const int32_t *tiny_tp_features(void) { return tp_last_features; }
extern "C" int tiny_tp_feature_count(void) { return tuning::three_price::feature_count; }
// Calibration at the granularity the decisions use: the last colour tile's per-superblock work (units),
// bytes, colour SSE and features, recorded as each superblock is written (bookkeeping only).
#ifdef TINY_TP_SB_STATS
static int64_t tp_sb_stats[16][3 + tuning::three_price::feature_count];
extern "C" const int64_t *tiny_tp_sb_stats(void) { return &tp_sb_stats[0][0]; }
#endif
#endif
// Bias measured in sixteenths of the AC quantizer; dev CLI can sweep it.
static int alpha_bias16 = 2;
static int alpha_even_work = 1;
static int alpha_exchange_probe = 0;
void tiny_param(const char *name, double v) {
  if (!strcmp(name, "alpha_even_work")) { alpha_even_work = v < 0 ? 0 : v > 5 ? 5 : (int)v; return; }
  if (!strcmp(name, "alpha_exchange_probe")) { alpha_exchange_probe = v < 0 ? 0 : v > 15 ? 15 : (int)v; return; }
  if (!strcmp(name, "alpha_bias16")) { alpha_bias16 = v < 0 ? 0 : v > 8 ? 8 : (int)v; return; }
  if (!strcmp(name, "alpha_endpoint_penalty")) { alpha_endpoint_penalty = v < 0 ? 0 : v > 65536 ? 65536 : (int)v; return; }
#if defined(TINY_STATS)
  if (!strcmp(name, "work_feedback")) {
    using tuning::WorkFeedbackMode;
    work_feedback_mode = v == 2 ? WorkFeedbackMode::TileBudget :
                         v > 0 ? WorkFeedbackMode::Relative : WorkFeedbackMode::Off;
    return;
  }
  if (!strcmp(name, "luma_trial_quota")) {
    const auto max = tuning::LumaTrialQuota::maximum;
    luma_trial_quota = !(v > 0) ? 0 : v >= max ? max : unsigned(v);
    return;
  }
#endif
#define TINY_SET_Core(type, key) if (!strcmp(name, #key)) { base_settings.key = (type)v; return; }
#define TINY_SET_Legacy TINY_SET_Fixed
#ifdef TINY_STATS
#define TINY_SET_Stats TINY_SET_Core
#else
#define TINY_SET_Stats(type, key)
#endif
#ifdef TINY_DEV
#define TINY_SET_Debug TINY_SET_Core
#else
#define TINY_SET_Debug(type, key)
#endif
#ifdef TINY_TUNABLE
#define TINY_SET_Fixed TINY_SET_Core
#else
#define TINY_SET_Fixed(type, key)
#endif
#define TINY_KNOB(type, key, initial, op, scope, min, max, name, mapping, unit) TINY_SET_##scope(type, key)
#include "tuning.def"
#undef TINY_KNOB
#undef TINY_SET_Debug
#undef TINY_SET_Fixed
#undef TINY_SET_Stats
#undef TINY_SET_Legacy
#undef TINY_SET_Core
}

// Spread the six bits of a 4x4 cell coordinate into alternating positions.
static inline unsigned spread_cell(unsigned cell) {
  cell = (cell | (cell << 4)) & 0x0f0f;
  cell = (cell | (cell << 2)) & 0x3333;
  return (cell | (cell << 1)) & 0x5555;
}
static inline int morton(int x4, int y4) {
  return spread_cell(x4) | (spread_cell(y4) << 1);
}
static inline int16_t *qcoef(int p, int x, int y) { return E.qc[p] + (morton(sb_x(x) >> 2, sb_y(y) >> 2) * 16 >> (p ? ss_x + ss_y : 0)); }   // of the block at luma position (x, y)
static inline int clampi(int v, int lo, int hi) { return v < lo ? lo : v > hi ? hi : v; }
// Continuous knobs over discrete settings: v = 1.3 gives step 1 on 70 % and step 2 on 30 % of the blocks, chosen by a hash of
// the block position (deterministic, spatially uncorrelated), so size and time move smoothly with v.
static inline int dith(float v, int x, int y, int lvl) {
  int b = (int)v; float f = v - (float)b;
  uint32_t h = ((uint32_t)frame_x(x) * 73856093u ^ (uint32_t)frame_y(y) * 19349663u ^ (uint32_t)lvl * 83492791u) * 2654435761u;
  return b + ((float)(h >> 16) < f * 65536.0f);
}
#ifdef TINY_CPP_FEEDBACK
// The cheap-floor search policy. The three-price path carries it as a flagged vertex; the legacy
// controller identifies its single floor copy by address.
static inline bool cheap_policy(void) {
#ifdef TINY_THREE_PRICE
  return E.settings->tp_cheap;
#else
  return E.settings == E.cheap_budget_floor;
#endif
}
#endif
#ifdef TINY_THREE_PRICE
static unsigned tp_hidden_tail;   // trailing superblocks no visible pixel can depend on
void tiny_tp_hidden_tail(unsigned n) { tp_hidden_tail = n; }
#endif
static inline int ilog2(int v) { return 31 - __builtin_clz(v); }

// ================================================================ bit cost
static uint16_t cost_tab[1025];       // -log2(p/1024) in 1/16 bit... (see init_costs)
static TINY_TP_SIZE void init_costs(void) {
  // cost in 1/256 bit units of probability p/1024, computed with an integer log2 (no libm).
  for (int i = 1; i <= 1024; i++) {
    // log2(1024/i) with 8 fractional bits via repeated squaring
    double v = 1024.0 / i;               // >= 1
    int ip = 0;
    while (v >= 2.0) { v *= 0.5; ip++; }
    int frac = 0;
    for (int b = 0; b < 8; b++) { v *= v; frac <<= 1; if (v >= 2.0) { v *= 0.5; frac |= 1; } }
    cost_tab[i] = (uint16_t)(ip * 256 + frac);
  }
  cost_tab[0] = cost_tab[1];
}
static inline int sym_cost(const cdf_t *icdf, int s) {   // 1/256 bit
  int hi = s > 0 ? icdf[s - 1] : 32768, lo = icdf[s];
  int p = hi - lo;
  return cost_tab[(p + 16) >> 5];   // cost_tab[0] == cost_tab[1]
}

// A sink either writes symbols (adapting the CDFs) or accumulates their cost.
typedef struct { rc_t *rc; int cost; } sink_t;
#ifdef TINY_TRACE
static FILE *trace_f;
#endif
static inline __attribute__((always_inline)) void S(sink_t *k, cdf_t *cdf, int v, int n) {
#ifdef TINY_TRACE
  if (k->rc && trace_f) fprintf(trace_f, "%d n=%d v=%d bits=%.2f\n", (int)k->rc->n, n, v, sym_cost(cdf, v) / 256.0);
#endif
  if (k->rc) put(k->rc, cdf, v, n); else k->cost += sym_cost(cdf, v);
}
static inline void BIT(sink_t *k, int b) { if (k->rc) rc_literal_bit(k->rc, b); else k->cost += 256; }

// ================================================================ quantiser / transforms
#ifndef TINY_THREE_PRICE
static const uint8_t q_to_qidx_hi[2] = {249, 255};
static int quantizer_to_qindex(int q) { return q < 62 ? q * 4 : q_to_qidx_hi[q - 62]; }
#endif

static float gain_dct[4], gain_id[4];       // coefficient scale so that inverse(coef) ~ residual
static float dctm[4][32][32], dctmT[4][32][32], admT[3][16][16];               // orthonormal DCT-II matrices (N = 4,8,16,32)

static TINY_TP_APART int cos_idx(int i) {                  // cos(i*pi/128) * 4096, any integer i
  i &= 255;
  if (i > 128) i = 256 - i;
  if (i > 64) return -cospi_tab[128 - i];
  return i == 64 ? 0 : cospi_tab[i];
}
static float fsqrt(float x) { float r = x > 1 ? x : 1; for (int i = 0; i < 20; i++) { const float next = 0.5f * (r + x / r); if (next == r) break; r = next; } return r; }

typedef void (*tf1d)(const int32_t *, int32_t *, int8_t, const int8_t *);
static const tf1d idct_f[4] = {av1_idct4, av1_idct8, av1_idct16, av1_idct32};
static const tf1d iadst_f[3] = {av1_iadst4, av1_iadst8, av1_iadst16};
static const tf1d iid_f[4] = {av1_iidentity4_c, av1_iidentity8_c, av1_iidentity16_c, av1_iidentity32_c};
static const int8_t inv_shift0[4] = {0, -1, -2, -2};
static const int8_t stage_range24[20] = {24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24, 24};

// 4-lane inverse transforms: lane i of every v4i is an independent signal (four rows or four columns at once).
#include "txfm4.inc"
typedef void (*vf1d)(const v4i *, v4i *);
static void v_iadst4(const v4i *in, v4i *out) {          // libaom's 4-point ADST works in 64 bits: run it per lane
  for (int l = 0; l < 4; l++) {
    int32_t a[4] = {in[0][l], in[1][l], in[2][l], in[3][l]}, b[4];
    av1_iadst4(a, b, 12, stage_range24);
    for (int i = 0; i < 4; i++) out[i][l] = b[i];
  }
}
// identity transforms; inputs are clamped to 16 bits, so the 32-bit products below equal the 64-bit ones
static void v_iid4(const v4i *in, v4i *out) { for (int i = 0; i < 4; i++) out[i] = (in[i] * NewSqrt2 + 2048) >> 12; }
static void v_iid8(const v4i *in, v4i *out) { for (int i = 0; i < 8; i++) out[i] = in[i] * 2; }
static void v_iid16(const v4i *in, v4i *out) { for (int i = 0; i < 16; i++) out[i] = (in[i] * (2 * NewSqrt2) + 2048) >> 12; }
static void v_iid32(const v4i *in, v4i *out) { for (int i = 0; i < 32; i++) out[i] = in[i] * 4; }
static const vf1d v_idct_f[4] = {v_idct4, v_idct8, v_idct16, v_idct32};
static const vf1d v_iadst_f[3] = {v_iadst4, v_iadst8, v_iadst16};
static const vf1d v_iid_f[4] = {v_iid4, v_iid8, v_iid16, v_iid32};
static inline v4i vclamp(v4i v, int lo, int hi) {
  v4i l = {lo, lo, lo, lo}, h = {hi, hi, hi, hi};
  v4i m = v < l; v = (l & m) | (v & ~m);
  m = v > h; return (h & m) | (v & ~m);
}

// Adds four rounded residuals to one row of four pixels.
static inline void add_row4(uint8_t *row, v4i residual) {
#ifdef __wasm_simd128__
  v128_t px = wasm_u32x4_extend_low_u16x8(wasm_u16x8_extend_low_u8x16(wasm_v128_load32_zero(row)));
  v128_t values = wasm_i32x4_add(px, (residual + 8) >> 4);
  v128_t narrow = wasm_i16x8_narrow_i32x4(values, values);
  wasm_v128_store32_lane(row, wasm_u8x16_narrow_i16x8(narrow, narrow), 0);
#else
  v4b px;
  memcpy(&px, row, 4);
  v4i values = vclamp(__builtin_convertvector(px, v4i) + ((residual + 8) >> 4), 0, 255);
  px = __builtin_convertvector(values, v4b);
  memcpy(row, &px, 4);
#endif
}

// The common 4x4 DCT uses a single four-lane group in each pass and
// has no intermediate shift. Keep it out of the generic transform loops.
static void inv_dct4_add(const int32_t *coef, uint8_t *dst, int stride) {
  v4i input[4], horizontal[4], vertical[4];
  for (int i = 0; i < 4; i++) input[i] = vclamp(*(const v4iu *)(coef + 4 * i), -32768, 32767);
  v_idct4(input, horizontal);
  v4i a = horizontal[0], b = horizontal[1], c = horizontal[2], d = horizontal[3];
  v4i ab0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), ab1 = __builtin_shufflevector(a, b, 2, 6, 3, 7);
  v4i cd0 = __builtin_shufflevector(c, d, 0, 4, 1, 5), cd1 = __builtin_shufflevector(c, d, 2, 6, 3, 7);
  input[0] = vclamp(__builtin_shufflevector(ab0, cd0, 0, 1, 4, 5), -32768, 32767);
  input[1] = vclamp(__builtin_shufflevector(ab0, cd0, 2, 3, 6, 7), -32768, 32767);
  input[2] = vclamp(__builtin_shufflevector(ab1, cd1, 0, 1, 4, 5), -32768, 32767);
  input[3] = vclamp(__builtin_shufflevector(ab1, cd1, 2, 3, 6, 7), -32768, 32767);
  v_idct4(input, vertical);
  for (int r = 0; r < 4; r++) {
    add_row4(dst + r * stride, vertical[r]);
  }
}

// Inverse 2-D transform of libaom-layout coefficients, added to dst (n x n, stride ds).
// Three-price: of n x 2^lh where lh is given.
#ifdef TINY_THREE_PRICE
static void inv_txfm_add(const int32_t *coef, int type, int lg, int n, uint8_t *dst, int ds, int lh = 0) {
  if (!lh) lh = lg;
  const int h = 1 << lh;
#else
static void inv_txfm_add(const int32_t *coef, int type, int lg, int n, uint8_t *dst, int ds) {
  const int h = n, lh = lg;
#endif
  WK(itx_px, n * h);
  if (lg == 2 && h == n && type == TX_DCT) {
    inv_dct4_add(coef, dst, ds);
    return;
  }
  v4i buf[32 * 8], tin[32], tout[32];       // buf[c * ng + g]: row-pass output of column c for rows 4g..4g+3 (one per lane)
  int tl = lg - 2, ng = h >> 2, tv = lh - 2;
  vf1d f = type == TX_IDTX ? v_iid_f[tl] : v_idct_f[tl], fc = tv == tl ? f : type == TX_IDTX ? v_iid_f[tv] : v_idct_f[tv];
#ifdef TINY_THREE_PRICE
  if (type == TX_V_DCT) f = v_iid_f[tl];
  if (type == TX_H_DCT) fc = v_iid_f[tv];
#endif
  if (type == TX_ADST_DCT || type == TX_ADST_ADST) fc = v_iadst_f[tv];       // vertical
  if (type == TX_DCT_ADST || type == TX_ADST_ADST) f = v_iadst_f[tl];         // horizontal
  int sh = tv == tl ? -inv_shift0[tl] : lg + lh < 6 ? 0 : lg + lh == 8 ? 2 : 1;
  v4i rnd = {0, 0, 0, 0}; if (sh) rnd += 1 << (sh - 1);
  for (int g = 0; g < ng; g++) {
    v4i nz = {0, 0, 0, 0};
    for (int c = 0; c < n; c++) { v4i v = vclamp(*(const v4iu *)(coef + c * h + 4 * g), -32768, 32767); tin[c] = v; nz |= v; }
    if (!(nz[0] | nz[1] | nz[2] | nz[3])) { for (int c = 0; c < n; c++) buf[c * ng + g] = (v4i){0, 0, 0, 0}; continue; }   // all-zero rows stay zero
    f(tin, tout);
    for (int c = 0; c < n; c++) buf[c * ng + g] = (tout[c] + rnd) >> sh;
  }
  for (int c0 = 0; c0 < n; c0 += 4) {
    for (int g = 0; g < ng; g++) {          // 4x4 transpose: lane = column, vector index = row
      v4i a = buf[(c0 + 0) * ng + g], b = buf[(c0 + 1) * ng + g], c = buf[(c0 + 2) * ng + g], d = buf[(c0 + 3) * ng + g];
      v4i t0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), t1 = __builtin_shufflevector(a, b, 2, 6, 3, 7);
      v4i t2 = __builtin_shufflevector(c, d, 0, 4, 1, 5), t3 = __builtin_shufflevector(c, d, 2, 6, 3, 7);
      tin[4 * g + 0] = vclamp(__builtin_shufflevector(t0, t2, 0, 1, 4, 5), -32768, 32767);
      tin[4 * g + 1] = vclamp(__builtin_shufflevector(t0, t2, 2, 3, 6, 7), -32768, 32767);
      tin[4 * g + 2] = vclamp(__builtin_shufflevector(t1, t3, 0, 1, 4, 5), -32768, 32767);
      tin[4 * g + 3] = vclamp(__builtin_shufflevector(t1, t3, 2, 3, 6, 7), -32768, 32767);
    }
    fc(tin, tout);
    for (int r = 0; r < h; r++) {
      uint8_t *d = dst + r * ds + c0;
      v4b px; memcpy(&px, d, 4);
      v4i v = vclamp(__builtin_convertvector(px, v4i) + ((tout[r] + 8) >> 4), 0, 255);
      px = __builtin_convertvector(v, v4b);
      memcpy(d, &px, 4);
    }
  }
}



static float lee_c[7][32];                  // 1 / (2 cos((2i+1) pi / 2N)) for N = 2^lg
static float lee_scale[5][64];              // orthonormal DCT-II scale per output index
// Lee's fast unnormalised DCT-II: X[k] = sum x[n] cos((2n+1) k pi / 2N)
static void lee_dct(const float *x, float *X, int N, int lg) {
  if (N == 1) { X[0] = x[0]; return; }
  float a[16], b[16], A[16], B[17];
  int h = N >> 1;
  for (int i = 0; i < h; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[lg][i]; }
  lee_dct(a, A, h, lg - 1); lee_dct(b, B, h, lg - 1); B[h] = 0;
  for (int k = 0; k < h; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; }
}
typedef float v4 __attribute__((vector_size(16)));
// Lee's DCT-II on four independent signals at once (one per vector lane). Size-specialised, fully unrolled copies (N = 2..32) for the
// forward transforms of 8x8..32x32 blocks; the generic recursive version serves the experimental 64-point transform.
static void lee_dct4(const v4 *x, v4 *X, int N, int lg) {
  if (N == 1) { X[0] = x[0]; return; }
  v4 a[32], b[32], A[32], B[33];
  int h = N >> 1;
  for (int i = 0; i < h; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[lg][i]; }
  lee_dct4(a, A, h, lg - 1); lee_dct4(b, B, h, lg - 1); B[h] = (v4){0, 0, 0, 0};
  for (int k = 0; k < h; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; }
}
#define LEE_FN(N, LG, H, ATTR) \
  static ATTR void lee4_##N(const v4 *x, v4 *X) { \
    v4 a[N / 2], b[N / 2], A[N / 2], B[N / 2 + 1]; \
    for (int i = 0; i < N / 2; i++) { a[i] = x[i] + x[N - 1 - i]; b[i] = (x[i] - x[N - 1 - i]) * lee_c[LG][i]; } \
    lee4_##H(a, A); lee4_##H(b, B); B[N / 2] = (v4){0, 0, 0, 0}; \
    for (int k = 0; k < N / 2; k++) { X[2 * k] = A[k]; X[2 * k + 1] = B[k] + B[k + 1]; } \
  }
#define INL inline __attribute__((always_inline))
static INL void lee4_1(const v4 *x, v4 *X) { X[0] = x[0]; }
LEE_FN(2, 1, 1, INL) LEE_FN(4, 2, 2, INL) LEE_FN(8, 3, 4, __attribute__((noinline))) LEE_FN(16, 4, 8, __attribute__((noinline))) LEE_FN(32, 5, 16, __attribute__((noinline)))
typedef float v4fu __attribute__((vector_size(16), aligned(4)));
#define TR4(a, b, c, d, r0, r1, r2, r3) { \
  v4 t0 = __builtin_shufflevector(a, b, 0, 4, 1, 5), t1 = __builtin_shufflevector(a, b, 2, 6, 3, 7); \
  v4 t2 = __builtin_shufflevector(c, d, 0, 4, 1, 5), t3 = __builtin_shufflevector(c, d, 2, 6, 3, 7); \
  r0 = __builtin_shufflevector(t0, t2, 0, 1, 4, 5); r1 = __builtin_shufflevector(t0, t2, 2, 3, 6, 7); \
  r2 = __builtin_shufflevector(t1, t3, 0, 1, 4, 5); r3 = __builtin_shufflevector(t1, t3, 2, 3, 6, 7); }
// Orthonormal 2-D DCT * g, transposed layout coef[k * n + l] (k = horizontal, l = vertical frequency). n >= 8.
// Three-price: 16 and 32 points share a body (size and transform 0 here, given on the call); 8 points are the busiest.
template <int size, void (*fixed)(const v4 *, v4 *)>
static TINY_WASM_NOINLINE void fdct2d_lee_fixed(const float *res, float *coef, float g, int given = 0, void (*any)(const v4 *, v4 *) = 0) {
  constexpr int most = size ? size : 32;
  const int n = size ? size : given, t = n == 8 ? 1 : n == 16 ? 2 : 3;
  void (*const transform)(const v4 *, v4 *) = size ? fixed : any;
  alignas(16) static float tmp[most * most];
  v4 in[most], out[most];
  // The orthonormal scale is constant across all nonzero frequencies.
  const float first_dc = lee_scale[t][0], first_ac = lee_scale[t][1];
  const float second_dc = first_dc * g, second_ac = first_ac * g;
  for (int r0 = 0; r0 < n; r0 += 4) {
    for (int i = 0; i < n; i += 4) {
      v4 a = *(const v4fu *)(res + r0 * n + i), b = *(const v4fu *)(res + (r0 + 1) * n + i);
      v4 c = *(const v4fu *)(res + (r0 + 2) * n + i), d = *(const v4fu *)(res + (r0 + 3) * n + i);
      TR4(a, b, c, d, in[i], in[i + 1], in[i + 2], in[i + 3])
    }
    transform(in, out);
    for (int k = 0; k < n; k += 4) {
      v4 a = out[k] * (k ? first_ac : first_dc), b = out[k + 1] * first_ac,
         c = out[k + 2] * first_ac, d = out[k + 3] * first_ac;
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(tmp + r0 * n + k) = q0; *(v4fu *)(tmp + (r0 + 1) * n + k) = q1; *(v4fu *)(tmp + (r0 + 2) * n + k) = q2; *(v4fu *)(tmp + (r0 + 3) * n + k) = q3;
    }
  }
  for (int k0 = 0; k0 < n; k0 += 4) {
    for (int r = 0; r < n; r++) in[r] = *(const v4fu *)(tmp + r * n + k0);
    transform(in, out);
    for (int l = 0; l < n; l += 4) {
      v4 a = out[l] * (l ? second_ac : second_dc), b = out[l + 1] * second_ac,
         c = out[l + 2] * second_ac, d = out[l + 3] * second_ac;
      v4 q0, q1, q2, q3;
      TR4(a, b, c, d, q0, q1, q2, q3)
      *(v4fu *)(coef + k0 * n + l) = q0; *(v4fu *)(coef + (k0 + 1) * n + l) = q1; *(v4fu *)(coef + (k0 + 2) * n + l) = q2; *(v4fu *)(coef + (k0 + 3) * n + l) = q3;
    }
  }
}

static void fdct2d_lee(const float *res, int lg, float *coef, float g) {
  WK(fdct_lee, (1 << (2 * lg)) * lg);
  if (lg == 3) fdct2d_lee_fixed<8, lee4_8>(res, coef, g);
#ifdef TINY_THREE_PRICE
  else fdct2d_lee_fixed<0, nullptr>(res, coef, g, 1 << lg, lg == 4 ? lee4_16 : lee4_32);
#else
  else if (lg == 4) fdct2d_lee_fixed<16, lee4_16>(res, coef, g);
  else fdct2d_lee_fixed<32, lee4_32>(res, coef, g);
#endif
}

static TINY_TP_SIZE void init_transforms(void) {
  for (int lg = 1; lg <= 6; lg++) for (int i = 0; i < (1 << (lg - 1)); i++) lee_c[lg][i] = 1.0f / (2.0f * cos_idx((2 * i + 1) * 64 / (1 << lg)) * (1.0f / 4096));
  for (int t = 0; t < 5; t++) for (int k = 0; k < (4 << t); k++) lee_scale[t][k] = fsqrt(k ? 2.0f / (4 << t) : 1.0f / (4 << t));
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    for (int k = 0; k < n; k++)
      for (int i = 0; i < n; i++) {
        int idx = (2 * i + 1) * k * (64 / n);
        float sc = fsqrt(k ? 2.0f / n : 1.0f / n);
        dctm[t][k][i] = cos_idx(idx) * (1.0f / 4096) * sc;
        dctmT[t][i][k] = dctm[t][k][i];
      }
  }
  for (int t = 0; t < 3; t++) {                // ADST basis from the real inverse transform (unit-norm rows)
    int n = 4 << t;
    for (int k = 0; k < n; k++) {
#ifdef TINY_THREE_PRICE
      v4i signal[16] = {}, answer[16];   // the vector transforms give the same: no scalar ones only for this
      signal[k][0] = 1 << 14;
      v_iadst_f[t](signal, answer);
      int out[16]; for (int i = 0; i < n; ++i) out[i] = answer[i][0];
#else
      int32_t in[16] = {0}, out[16];
      in[k] = 1 << 14;
      iadst_f[t](in, out, 12, stage_range24);
#endif
      float nn = 0;
      for (int i = 0; i < n; i++) nn += (float)out[i] * (float)out[i];
      nn = fsqrt(nn);
      for (int i = 0; i < n; i++) admT[t][i][k] = (float)out[i] / nn;
    }
  }
  // calibrate gains with the real inverse transform
  for (int t = 0; t < 4; t++) {
    int n = 4 << t;
    int32_t coef[32 * 32] = {0};
    constexpr int stride = 32;
    uint8_t d[stride * stride];
    for (int type = 0; type < 2; type++) {
      memset(d, 128, sizeof d);
      coef[0] = type ? 128 : 2048;
      inv_txfm_add(coef, type ? TX_IDTX : TX_DCT, t + 2, n, d, stride);   // t + 2 = log2(n)
      // DC impulse: dct -> flat n*n block of value v = V / (G * n);  identity -> single pixel V / G'
      float v = (float)(d[0] - 128);
      if (type == 0) gain_dct[t] = 2048.0f / (v * n);
      else gain_id[t] = 128.0f / v;
      coef[0] = 0;
    }
  }
}
