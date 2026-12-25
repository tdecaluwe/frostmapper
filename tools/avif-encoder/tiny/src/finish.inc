// Finishing a transform: refining its levels by rate and distortion (rdoq) and counting their bits is most of the work of
// a trial, and most trials lose. Quantised levels already give an estimate of the final cost. Where that lies above the rival,
// the refinement is an offer like any other: what it can still win falls with the distance, its work is known from the
// number of coefficients.
static constexpr int finish_steps = 12;   // of an eighth octave between rival and estimate; beyond them nothing wins
static constexpr float finish_lasting = 2;   // the refinement settles its trial, so the gain counts in full
static ForecastTrial finish_trial;
#ifdef TP_FINISH_LOG
#define TP_FINISH_ALL 1
#else
#define TP_FINISH_ALL 0
#endif
// Mean saving per rival's cost in 65536ths, by block size (4 to 32; last: identity) and distance.
static constexpr uint16_t finish_gain[5][finish_steps] = {{2751, 1395, 588, 229, 91, 28, 6, 1, 0, 0, 0, 0},
  {1855, 790, 347, 188, 114, 69, 36, 15, 7, 2, 0, 0},
  {1909, 817, 365, 221, 195, 152, 90, 47, 12, 1, 0, 0},
  {2699, 1116, 551, 398, 341, 336, 284, 174, 94, 26, 40, 7},
  {2821, 903, 239, 71, 31, 16, 11, 6, 4, 5, 2, 1}};
// proxy_bits() of int16 levels, `count` a multiple of eight.
static TINY_WASM_NOINLINE TINY_WASM_SIZE float finish_bits(int chroma, int identity, const int16_t *lev, int count, int eob) {
  typedef unsigned v4su __attribute__((vector_size(16)));
  typedef short v8s __attribute__((vector_size(16)));
  v4i total = {}; v8s some = {}, large = {};
  for (int i = 0; i < count; i += 8) {
    v8s v; memcpy(&v, lev + i, 16);
    const v8s a = v < 0 ? -v : v;
    some -= a != 0; large -= a > 1;
    total += ((v4i)a & 0xffff) + (v4i)((v4su)a >> 16);
  }
  int nnz = 0, l2 = 0;
  for (int i = 0; i < 8; ++i) { nnz += some[i]; l2 += large[i]; }
  const float n = float(nnz), sum = float(total[0] + total[1] + total[2] + total[3]), lsa = flog2(1.0f + sum), leob = flog2(eob + 1.0f);
  const float r = identity ? 15.7f - 0.72f * n + 2.28f * n * flog2(1.0f + sum / n) + 0.918f * eob :
      chroma ? -2.236f + 3.037f * n + 3.677f * lsa + 0.234f * eob + 1.131f * l2 - 0.354f * leob :
      8.984f + 3.124f * n + 3.454f * lsa + 0.365f * eob + 1.918f * l2 - 5.68f * leob;
  return r < 2.0f ? 2.0f : r;
}
struct FinishOffer {
  float gain = 0, units = 0, rival = 0; uint64_t start = 0;   // units 0: no offer, the work is done
#ifdef TP_FINISH_LOG
  float estimate; int id[4];
#endif
  FinishOffer() {}
  TINY_WASM_NOINLINE TINY_WASM_SIZE FinishOffer(float against, float empty, float error, const int16_t *lev, int p, int area, int type, int eob) {   // area: log2 of the pixels
    if (against >= 1e29f || against <= 0 || empty < against || E.lambda <= 0) return;   // the first, or nothing coded at all may win
    const float cost = error + E.lambda * finish_bits(p > 0, type == TX_IDTX, lev, 1 << area, eob);
    WK(sad_px, 1 << area);
#ifdef TP_FINISH_LOG
    estimate = cost; id[0] = area >> 1; id[1] = p > 0; id[2] = type; id[3] = eob; rival = against; units = 1; return;
#endif
    if (cost <= against) return;
    const int above = int(8 * (flog2(cost) - flog2(against)));
    rival = against; start = tp_work;
    units = 1.2f * eob + 4;
    gain = above >= finish_steps ? 0 : against / (8 * E.lambda) * finish_gain[type == TX_IDTX ? 4 : (area + 1) / 2 - 2][above] * (1.0f / 65536);
  }
  bool pays(int x, int y, int n) const { return units == 0 || TP_FINISH_ALL || finish_trial.pays(gain * finish_lasting, units, x, y, n); }
  void learn(float J) const {
    if (units == 0) return;
#ifdef TP_FINISH_LOG
    fprintf(stderr, "FIN %d %d %d %d %d %.1f %.1f %.1f %.2f\n", id[0], id[1], id[2], id[3], E.qidx, rival, estimate, J, E.lambda); return;
#endif
    if (gain > 0) finish_trial.learn(gain, units, J < rival ? (rival - J) / (8 * E.lambda) : 0, start);
  }
};
// Whether a residual cannot pay, before any transform: its squared error is no more than what one level of 1 in the
// first place costs beyond a skipped block.
static inline bool residual_hopeless(int p, int lg, float sse, int skip_ctx) {
  if (sse > 8 * E.lambda || !tp_blocks.active) return false;
  const cdf_t *const skip = E.cc.txb_skip[lg - 2][skip_ctx];
  return sse * 256 <= E.lambda * (eob_cost(lg, p > 0, 1) + sym_cost(E.cc.base_eob[lg - 2][p > 0][0], 0) + 256 + sym_cost(skip, 0) - sym_cost(skip, 1));
}
