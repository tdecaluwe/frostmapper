# chroma modes: a screen of all by prediction error, then the most promising coded
import sys,os
P=sys.argv[1]+'/tiny/src/'
def sub(f,*ab):
  s=open(P+f).read()
  for a,b in ab:
    assert s.count(a)==1,(f,s.count(a),a[:90]); s=s.replace(a,b)
  open(P+f,'w').write(s)
LOG=os.environ.get('LOG5')
T=open('uv.tab').read() if os.path.exists('uv.tab') else 'static constexpr uint8_t uv_screen_yield[4][4] = {}, uv_screen_units[4] = {}, uv_code_yield[4][8] = {}, uv_code_units[4][8] = {};\n'
code='''
// ---- Chroma modes. The usual search knows vertical, horizontal and the luma mode, all by a threshold. This ranks every
// mode, and the angles of the best direction, by prediction error and signal, and codes the first ones that promise a gain.
'''+T+'''static ForecastTrial uv_screen, uv_code;
struct ChromaChoice { float cost; int mode, angle; };   // cost: without the rest of the block's mode bits
// `t`: the block as DC would code it. `best`: the cheapest chroma so far, `known` its squared error of prediction, `over` DC's cost above it.
static TINY_WASM_NOINLINE TINY_WASM_SIZE ChromaChoice chroma_modes(int x, int y, int n, blk_t t, float best, float known, float over, chroma_trial_t &won, uint8_t (*pixels)[32 * 32]) {
  ChromaChoice choice = {best, -1, 0};
  const int lg = 31 - __builtin_clz(n), s = lg - 2;
  const auto quarters = [](int v) { return tuning::three_price::scale_exp2(1 << 20, 4 * v) * (1.0f / (1 << 20)); };
  if (best <= 0) return choice;
  float bytes = best / (8 * E.lambda);
  // The class: how clearly chroma from luma or a direction beat DC already.
  const int ahead = over <= 0 ? 0 : over < best * .1f ? 1 : over < best * .3f ? 2 : 3;
  const float gain = bytes * quarters(-uv_screen_yield[s][ahead]), units = quarters(uv_screen_units[s]);
  if (!SCREEN_PAYS) return choice;
  const uint64_t start = tp_work;
  edges_t edges[2];
  for (int p = 0; p < 2; ++p) get_edges(p + 1, x, y, n, &edges[p]);
  static uint8_t shown[2][32 * 32];
  struct { float score; int8_t mode, angle; } list[18]; int count = 0;
  const cdf_t *modes = E.mc.uv[1][t.ymode];
  const auto add = [&](int m, int a) {
    int error = 0, bits = sym_cost(modes, m) - sym_cost(modes, DC_PRED);
    if (n >= 8 && is_directional(m)) bits += sym_cost(E.mc.angle_delta[m - 1], a + 3);
    if (n >= 8) bits -= sym_cost(E.mc.pal_uv_mode[t.pn[0] != 0], 0);
    for (int p = 0; p < 2; ++p) { predict_e(&edges[p], n, m, a, shown[p]); error += prediction_sse(p + 1, x, y, n, shown[p]); }
    list[count++] = {error + E.lambda * bits / 256.0f, int8_t(m), int8_t(a)};
  };
  for (int m = 1; m < 13; ++m) add(m, 0);
  if (n >= 8) {
    int direction = 0;
    for (int i = 1; i < 8; ++i) if (list[i].score < list[direction].score) direction = i;
    for (int a = -3; a <= 3; ++a) if (a) add(direction + 1, a);
  }
  for (int k = 0; k < 2; ++k) {
    int next = k;
    for (int i = k + 1; i < count; ++i) if (list[i].score < list[next].score) next = i;
    const auto c = list[next]; list[next] = list[k];
    // The class: the gain in prediction error, against the cost to beat; the second is held against the first.
    const float hope = (c.score - known) / choice.cost;
    const int promise = k ? 6 + (c.score - known > choice.cost * .02f) : hope < -1 ? 0 : hope < -.5f ? 1 : hope < -.1f ? 2 : hope < 0 ? 3 : hope < .3f ? 4 : 5;
    bytes = choice.cost / (8 * E.lambda);
    const int density = trial_class(tuning::three_price::log2_16(uint64_t(bytes > 0 ? bytes * 8 : 0) + 1) / 16 - lg + 1);
    const float code_gain = bytes * quarters(-uv_code_yield[s][promise]), code_units = quarters(uv_code_units[s][density]);
    if (!CODE_PAYS) break;
    const uint64_t code_start = tp_work;
    static uint8_t tried[2][32 * 32]; static chroma_trial_t one;
    for (int p = 0; p < 2; ++p) { predict_e(&edges[p], n, c.mode, c.angle, tried[p]); one.pred[p] = tried[p]; }
    int bits = sym_cost(modes, c.mode) - sym_cost(modes, DC_PRED);
    if (n >= 8 && is_directional(c.mode)) bits += sym_cost(E.mc.angle_delta[c.mode - 1], c.angle + 3);
    if (n >= 8) bits -= sym_cost(E.mc.pal_uv_mode[t.pn[0] != 0], 0);
    g_ftx = uv_txtype(c.mode, lg);
    const float cost = one.code(x, y, n) + E.lambda * bits / 256.0f, saved = choice.cost - cost;
    g_ftx = -1;
    uv_code.learn(code_gain, code_units, (saved > 0 ? saved : 0) / (8 * E.lambda), code_start);
    CODE_LOG
    known = c.score;
    if (saved <= 0) continue;
    choice = {cost, c.mode, c.angle};
    won = one; memcpy(pixels, tried, sizeof tried);
    for (int p = 0; p < 2; ++p) won.pred[p] = pixels[p];
  }
  uv_screen.learn(gain, units, (best - choice.cost) / (8 * E.lambda), start);
  SCREEN_LOG
  return choice;
}
'''
code=code.replace('SCREEN_PAYS','true' if LOG else 'uv_screen.pays(gain, units, x, y, n)').replace('CODE_PAYS','true' if LOG else 'uv_code.pays(code_gain, code_units, x, y, n)')
code=code.replace('    CODE_LOG\n','    fprintf(stderr, "UVT %d %d %d %d %.3f %.3f %d\\n", s, int(E.lambda), promise, density, bytes, saved / (8 * E.lambda), int((tp_work - code_start) >> 12));\n' if LOG else '')
code=code.replace('  SCREEN_LOG\n','  fprintf(stderr, "UVS %d %d %d 0 %.3f %.3f %d\\n", s, int(E.lambda), ahead, best / (8 * E.lambda), (best - choice.cost) / (8 * E.lambda), int((tp_work - start) >> 12));\n' if LOG else '')
open(P+'slow.inc','a').write(code)
s=open(P+'body5.inc').read(); a='slope_trial.reset();'; assert s.count(a)==1
open(P+'body5.inc','w').write(s.replace(a,a+' uv_screen.reset(); uv_code.reset();'))
sub('body4.inc',('    // ---- chroma palette candidates\n','''#ifdef TINY_THREE_PRICE
    if (priced && n <= 32 && !E.grey) {
      const float best = c_dc < c_cfl ? c_dc < c_dir ? c_dc : c_dir : c_cfl < c_dir ? c_cfl : c_dir;
      const chroma_trial_t &from = best == c_dc ? dc : best == c_cfl ? cfl : dir;
      const ChromaChoice other = chroma_modes(x, y, n, tb, best - mb_dc, float(prediction_sse(1, x, y, n, from.pred[0]) + prediction_sse(2, x, y, n, from.pred[1])), c_dc - best, dir, pred_dir);
      if (other.mode >= 0) { c_dir = other.cost + mb_dc; dir_m = other.mode; dir_a = other.angle; }
    }
#endif
    // ---- chroma palette candidates
'''))
