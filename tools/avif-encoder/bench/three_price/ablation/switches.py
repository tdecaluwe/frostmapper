# switches.py SRC: puts the switches of README.md into a COPY of tiny/src (of e2ec9e0c). Then run build_av1.sh and build with -DABL=ABL_<NAME>;
# -DABL=0 is the encoder itself. A place that is not found prints MISS. switches.py SRC names: the names.
import sys,re,os
D=sys.argv[1]
NAMES='''NONE DEBLOCK CDEF CDEFBIT WIENER CFL SLOPES PALY PALUV PAL PALRES CACHE VDELTA SMOOTHMAP SPLIT8 SPLIT16 MERGE RCUT TXSPLIT ADST IDTX LINE TYPES CHILD HALVES QUARTERS HALF64 RECT W64ALL W64RES ANGLE SLANT SMOOTH PAETH DIRECT RDOQ ROUND ADAPT EDGE FINISH HOPELESS SATD MOREMODES MOREUV WEIGHT GBR PRECISION UVQ LLPAL LLAPPROX LLSIZES LLSPLIT LLCFL LLIDENT LLEND LLYCG LLGBR LLGBR10 LLTRIALS'''.split()
if len(sys.argv)>2 and sys.argv[2]=='names': print(' '.join(NAMES[1:])); sys.exit()
F={}
def rd(f):
    if f not in F: F[f]=open(os.path.join(D,f)).read()
    return F[f]
def r(f,a,b,n=1):
    s=rd(f)
    if s.count(a)!=n: print('MISS',f,s.count(a),a[:110]); return
    F[f]=s.replace(a,b)
head='''#ifndef ABL
#define ABL 0
#endif
#define OFF(k) (ABL == ABL_##k)
enum { %s };
'''%', '.join('ABL_'+n for n in NAMES)
r('av1_head.inc','#include "av1.h"','#include "av1.h"\n#include "ablation.hpp"') if '#include "av1.h"' in rd('av1_head.inc') else print('head?')
T='tavif.c'
r(T,'  return cost[0] < .9f * cost[1];','  return !OFF(GBR) && cost[0] < .9f * cost[1];')
r(T,'#include "av1.h"','#include "av1.h"\n#include "ablation.hpp"')
B='body5.inc'
r(B,'    f.lf0 = f.lf1 = f.lf_uv = filters.loop;','    f.lf0 = f.lf1 = f.lf_uv = OFF(DEBLOCK) ? 0 : filters.loop;')
r(B,'    f.damping_minus_3 = filters.damping - 3;','    f.damping_minus_3 = filters.damping - 3;\n    if (OFF(CDEF)) f.cdef_y_pri = f.cdef_y_sec = f.cdef_uv_pri = f.cdef_uv_sec = 0;')
r(B,'f.cdef_choice = E.qidx <= 140 &&','f.cdef_choice = !OFF(CDEFBIT) && !OFF(CDEF) && E.qidx <= 140 &&')
r(B,'  const bool restoring = three_price &&','  const bool restoring = !OFF(WIENER) && three_price &&')
r(B,'      s.cfr = 0;','      if (OFF(RDOQ)) { s.rq = 0; s.qr = .35f; }\n      if (OFF(ROUND)) s.qr = .5f;\n      s.cfr = 0;')
r(B,'  g_ief_on = E.lossless ? 0 :','  g_ief_on = E.lossless || OFF(EDGE) ? 0 :')
r(B,'''    if (E.settings->rq > 0 || tp_blocks.active) eob_tab_init();
#else''','''    static ModeCtx abl_mc, abl_mc0; static CoefCtx abl_cc, abl_cc0;
    if (OFF(ADAPT)) {   // the search prices with the tables the frame starts with
      if (!sx && !sy) { large_contexts(); memcpy(&abl_mc0, &E.mc, sizeof E.mc); memcpy(&abl_cc0, &E.cc, sizeof E.cc); }
      memcpy(&abl_mc, &E.mc, sizeof E.mc); memcpy(&abl_cc, &E.cc, sizeof E.cc);
      memcpy(&E.mc, &abl_mc0, sizeof E.mc); memcpy(&E.cc, &abl_cc0, sizeof E.cc);
    }
    if (E.settings->rq > 0 || tp_blocks.active) eob_tab_init();
#else''')
r(B,'    decide(SBX, SBY, 4);\n','    decide(SBX, SBY, 4);\n    if (OFF(ADAPT)) { memcpy(&E.mc, &abl_mc, sizeof E.mc); memcpy(&E.cc, &abl_cc, sizeof E.cc); }\n')
r(B,'''    if (endpoints * 256 >= frame_pixels) start''','''    if (!OFF(LLEND) && endpoints * 256 >= frame_pixels) start''')
r(B,'    if (identity_allowed) start_lossless_trial','    if (!OFF(LLIDENT) && identity_allowed) start_lossless_trial')
r(B,'exact_palettes_only = palette && !palette->pays','exact_palettes_only = palette && (OFF(LLAPPROX) || !palette->pays')
r(B,'!palette->pays(1, x, y, lvl);','!palette->pays(1, x, y, lvl));')
r(B,'  if (exact_split && !split_trial.pays(','  if (exact_split && (OFF(LLSPLIT) || !split_trial.pays(')
r(B,'lasts * jn / (8 * E.lambda), x, y, lvl, true)) {','lasts * jn / (8 * E.lambda), x, y, lvl, true))) {')
r(B,'  const float bytes64 = lvl == 4','  if (OFF(W64ALL) && lvl == 4 && !E.lossless && !E.aux) try_none = 0;\n  const float bytes64 = !OFF(W64ALL) && !OFF(W64RES) && lvl == 4')
r(B,'  const float limit = split_cost - none_cost;','  if (OFF(MERGE) || OFF(TXSPLIT)) return 1e30f;\n  const float limit = split_cost - none_cost;')
r(B,'!E.grey && frame_input.samples == SamplesYcc ? precision_share','!OFF(PRECISION) && !E.grey && frame_input.samples == SamplesYcc ? precision_share')
W='whole64_search.inc'
r(W,'  if (!split || cost >= 1e29f) return cost;','  if (OFF(W64ALL) || OFF(W64RES) || !split || cost >= 1e29f) return cost;')
r(W,'  blk_t &b = E.bl[bl_index(4, x, y)];\n  if (!b.pn[0])','  if (OFF(W64RES)) return cost;\n  blk_t &b = E.bl[bl_index(4, x, y)];\n  if (!b.pn[0])')
r(W,'list[count++] = {score(m, 0), uint8_t(m), 0};','list[count++] = {mode_off(m) ? 1 << 29 : score(m, 0), uint8_t(m), 0};')
r(W,'    if (!angles || !oblique) return;','    if (OFF(ANGLE) || OFF(DIRECT) || !angles || !oblique) return;')
Fi='finish.inc'
r(Fi,'return units == 0 || TP_FINISH_ALL ||','return units == 0 || OFF(FINISH) || TP_FINISH_ALL ||')
r(Fi,'  if (sse > 8 * E.lambda || !tp_blocks.active) return false;','  if (OFF(HOPELESS) || sse > 8 * E.lambda || !tp_blocks.active) return false;')
S='slow.inc'
r(S,'  const int lg = 31 - __builtin_clz(n);\n  float won = 0; int mean = 0;','  if (OFF(SLOPES)) return 0;\n  const int lg = 31 - __builtin_clz(n);\n  float won = 0; int mean = 0;')
r(S,'  if (best <= 0) return choice;','  if (OFF(MOREUV) || best <= 0) return choice;')
r(S,'    list[count++] = {error + E.lambda * bits / 256.0f,','    list[count++] = {mode_off(m) ? 1e30f : error + E.lambda * bits / 256.0f,')
r(S,'  if (angles) {\n    int direction','  if (angles && !OFF(ANGLE) && !OFF(DIRECT)) {\n    int direction')
r(S,'    const auto c = list[next]; list[next] = list[k];','    const auto c = list[next]; list[next] = list[k];\n    if (c.score >= 1e29f) break;')
R='rect.inc'
r(R,'  if (cfl) from_luma();','  if (OFF(CFL)) cfl = false;\n  if (cfl) from_luma();')
r(R,'if (!cfl && b.longest() < 6) from_luma();','if (!OFF(CFL) && !cfl && b.longest() < 6) from_luma();')
r(R,'if (further.pays(FURTHER_CHROMA','if (!OFF(MOREUV) && further.pays(FURTHER_CHROMA')
r(R,'    uint32_t todo = 0x1ffe;','    uint32_t todo = 0x1ffe & ~modes_off();')
r(R,'  if (b.palettes() && area.palettes() &&','  if (!OFF(PALUV) && !OFF(PAL) && b.palettes() && area.palettes() &&')
r(R,'  if (b.palettes() && cost > E.lambda','  if (!OFF(PALY) && !OFF(PAL) && b.palettes() && cost > E.lambda')
r(R,'finish_rival = cost - J; rect_code(p + 1, area, trial[p], t.ymode, dct, 1, own[p]); J += own[p].cost; }\n      if (offer(c, J)) map','finish_rival = cost - J; rect_code(p + 1, area, trial[p], t.ymode, dct, OFF(PALRES) ? 0 : 1, own[p]); J += own[p].cost; }\n      if (offer(c, J)) map')
r(R,'types, b.longest() < 5 ? 2 : 1, trial);','types, OFF(PALRES) ? 0 : b.longest() < 5 ? 2 : 1, trial);')
r(R,'if (further.pays(FURTHER_MODES','if (!OFF(MOREMODES) && further.pays(FURTHER_MODES')
r(R,'  if (g_txsel && residual.eob && further','  if (!OFF(RCUT) && !OFF(TXSPLIT) && g_txsel && residual.eob && further')
r(R,'  if (cost >= 1e29f || !tp_blocks.active) return cost;\n#ifdef TP_RECT_LOG','  if (OFF(RECT) || cost >= 1e29f || !tp_blocks.active) return cost;\n#ifdef TP_RECT_LOG')
r(R,'if (!(s & 1) || ss_x <= ss_y) {   // 4:2:2','if ((!(s & 1) || ss_x <= ss_y) && !(OFF(HALVES) && s < 2 && lvl < 4) && !(OFF(QUARTERS) && s > 1) && !(OFF(HALF64) && lvl == 4)) {   // 4:2:2')
RS='rect_search.inc'
r(RS,': 0x1fff & ~l.modes;',': 0x1fff & ~l.modes & ~modes_off();')
r(RS,'    if (direction || !b.angles()','    if (OFF(ANGLE) || direction || !b.angles()')
RT='rect_tx.inc'
r(RT,'  best.cost = 1e30f;\n  const float steps','  if (!count) return;\n  best.cost = 1e30f;\n  const float steps')
r(RT,'  for (int i = 0; i < count; ++i) {\n','  for (int i = 0; i < count; ++i) {\n    if (!p && type_off(types[i])) continue;\n')
P='pal.inc'
r(P,'  for (int i = 0; i < nc && j < n; ++i) {\n    const Sample value = cache[i];','  for (int i = 0; !OFF(CACHE) && i < nc && j < n; ++i) {\n    const Sample value = cache[i];')
r(P,'  if (2 + depth + (bits + 1) * (n - 1) - zero < depth * n) {','  if (!OFF(VDELTA) && 2 + depth + (bits + 1) * (n - 1) - zero < depth * n) {')
r(P,'    if (cached) {\n      WK(pal_build_ops, 2 * cached * m);','    if (cached && !OFF(CACHE)) {\n      WK(pal_build_ops, 2 * cached * m);')
r(P,'  if (!smooth_palette_map(uv, x, y, n, cols, m, best_palette_exact) && best_palette_exact) return;','  if ((OFF(SMOOTHMAP) || !smooth_palette_map(uv, x, y, n, cols, m, best_palette_exact)) && best_palette_exact) return;')
r(P,'  recentre_palette(uv, x, y, n, cols, m, cache, cached);','  recentre_palette(uv, x, y, n, cols, m, cache, OFF(CACHE) ? 0 : cached);')
r(R,'  recentre_palette(uv, b.x, b.y, b.w, cols, kept, cache, cached);','  recentre_palette(uv, b.x, b.y, b.w, cols, kept, cache, OFF(CACHE) ? 0 : cached);')
r(P,'if (E.aux || !tp_blocks.active || !size_offer','if (E.aux || !tp_blocks.active || !size_offer') 
Q='body4.inc'
r(Q,'  int mask = 0;\n  for (int i = 0; i < ntypes; i++) mask','''  if (!p && ABL && !E.lossless) {
    int kept = 0;
    for (int i = 0; i < ntypes; ++i) if (!type_off(types[i])) types[kept++] = types[i];
    ntypes = kept;
    if (!ntypes) { *eob_out = 0; return 1e30f; }
  }
  int mask = 0;
  for (int i = 0; i < ntypes; i++) mask''')
r(Q,'    if (ti + 1 == ntypes && !line_type(type)','    if (!type_off(TX_V_DCT) && ti + 1 == ntypes && !line_type(type)')
r(Q,'      bool usable = !cfl_over_limit','      bool usable = !OFF(CFL) && !cfl_over_limit')
r(Q,'    if ((E.settings->uvd || chroma_from_luma) && ln >= 8','    if (!OFF(DIRECT) && (E.settings->uvd || chroma_from_luma) && ln >= 8')
r(Q,'        for (int a = ci < 2 ? -3 : b->ad; a <= (ci < 2 ? 3 : b->ad);','        for (int a = ci < 2 ? (OFF(ANGLE) ? 0 : -3) : b->ad; a <= (ci < 2 ? (OFF(ANGLE) ? 0 : 3) : b->ad);')
r(Q,'    const bool uv_possible = n >= 8 &&','    const bool uv_possible = !OFF(PALUV) && !OFF(PAL) && n >= 8 &&')
r(Q,'          if (ln < 64) J = pal[0].code(x, y, n, nullptr TINY_TALL);','''          if (OFF(PALRES) && ln < 64) for (int p = 0; p < 2; ++p) {
            pal[0].cost[p] = float(prediction_sse(p + 1, x, y, n, pal[0].pred[p] TINY_ROWS(h))) + E.lambda * sym_cost(E.cc.txb_skip[tall ? tx_context(tall->lw, tall->lh) : lg - 2][7], 1) / 256.0f;
            pal[0].eob[p] = 0; pal[0].tx[p] = TX_DCT; memset(pal[0].lev[p], 0, n * h * 2); J += pal[0].cost[p];
          } else
          if (ln < 64) J = pal[0].code(x, y, n, nullptr TINY_TALL);''')
r(Q,'  // Ranked by prediction error and the rate of the mode itself','  if (ABL) { int kept = 0; for (int i = 0; i < nc; ++i) if (!mode_off(cand[i].mode)) cand[kept++] = cand[i]; nc = kept; }\n  // Ranked by prediction error and the rate of the mode itself')
r(Q,'const bool by_transform = tp_blocks.active &&','const bool by_transform = !OFF(SATD) && tp_blocks.active &&')
r(Q,'const bool allow_extra = tp_blocks.active &&','const bool allow_extra = !OFF(MOREMODES) && tp_blocks.active &&')
r(Q,'    if (n >= 8 && is_directional(m)\n','    if (!OFF(ANGLE) && n >= 8 && is_directional(m)\n')
r(Q,'  if (tp_blocks.active && (n == 8 || n == 16) && bestY','  if (!type_off(TX_ADST_ADST) && tp_blocks.active && (n == 8 || n == 16) && bestY')
r(Q,'  if (tp_blocks.active && n <= 8 && bestY','  if (!type_off(TX_V_DCT) && tp_blocks.active && n <= 8 && bestY')
r(Q,'  const bool split16 = n == 16 &&','  const bool split16 = !OFF(SPLIT16) && !OFF(TXSPLIT) && n == 16 &&')
r(Q,'  const bool offered_split = n == 8 &&','  const bool offered_split = !OFF(SPLIT8) && !OFF(TXSPLIT) && n == 8 &&')
r(Q,'  if (g_txsel && (n == 8 || split16) && bestY','  if (g_txsel && !(n == 8 && (OFF(SPLIT8) || OFF(TXSPLIT))) && (n == 8 || split16) && bestY')
r(Q,'        int m = om[k2], ad = 0;\n        if (E.settings->txa &&','        int m = om[k2], ad = 0;\n        if (mode_off(m)) continue;\n        if (!OFF(ANGLE) && E.settings->txa &&')
r(Q,'        if (!child_offer.pays(x, y)) break;','        if (OFF(CHILD) || !child_offer.pays(x, y)) break;')
r(Q,'  const bool palette_possible = n >= 8 &&','  const bool palette_possible = !OFF(PALY) && !OFF(PAL) && n >= 8 &&')
r(Q,'      else { g_nowr = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, DC_PRED, 1, 0); g_nowr = 0; }','      else if (OFF(PALRES)) { J = float(prediction_sse(0, x, y, n, pred)) + E.lambda * sym_cost(E.cc.txb_skip[lg - 2][0], 1) / 256.0f; memset(lev, 0, n * n * 2); }\n      else { g_nowr = 1; J = code_plane(0, x, y, n, pred, lev, &eob, &tx, DC_PRED, 1, 0); g_nowr = 0; }')
K='ll.inc'
r(K,'  const int search_cfl = E.settings->llcfl;','  const int search_cfl = !OFF(LLCFL) && E.settings->llcfl;')
r(K,'  for (int m = 0; m < 13; m++) {\n    int bits = sym_cost(uv_modes, m)','  for (int m = 0; m < 13; m++) {\n    if (mode_off(m)) continue;\n    int bits = sym_cost(uv_modes, m)')
r(K,'  int gskip = 0;','  int gskip = int(modes_off());')
r(K,'      if (further && !tp_further_sizes','      if (further && OFF(LLSIZES)) break;\n      if (further && !tp_further_sizes')
r(K,'  if (lvl > 0) {\n#ifndef TINY_THREE_PRICE\n    const int patience','  if (lvl > 0) {\n    if (OFF(LLPAL)) return 1e30f;\n#ifndef TINY_THREE_PRICE\n    const int patience')
r(B,'    if (!E.mono && chroma_ac_offset > 0) {','    if (!OFF(UVQ) && !E.mono && chroma_ac_offset > 0) {')
r(K,'if (E.settings->llcfl && least','if (!OFF(LLCFL) && E.settings->llcfl && least')
r(K,'  for (int m = 0; m < 13; ++m) {\n    Candidate &c','  for (int m = 0; m < 13; ++m) {\n    if (mode_off(m)) continue;\n    Candidate &c')
r(B,'if (f.cdef_choice) cdef_index','if (!OFF(CDEFBIT) && !OFF(CDEF) && f.cdef_choice) cdef_index')
r(Q,'int rqon = E.settings->rq > 0','int rqon = !OFF(RDOQ) && E.settings->rq > 0')
r(RT,'float weight = E.settings->rq;','float weight = OFF(RDOQ) ? 0 : E.settings->rq;')
r(B,'bool replaying = lossless_trials[0].active || lossless_trials[1].active;','bool replaying = !OFF(LLTRIALS) && (lossless_trials[0].active || lossless_trials[1].active);',2)
r(B,'replaying = lossless_trials[0].active || lossless_trials[1].active || rc.lost;','replaying = !OFF(LLTRIALS) && (lossless_trials[0].active || lossless_trials[1].active || rc.lost);')
r(B,'  if (writing_endpoint_trial && eob) {','  if (!OFF(LLEND) && !OFF(LLTRIALS) && writing_endpoint_trial && eob) {')
r(B,'  if (writing_identity_trial) {\n','  if (!OFF(LLIDENT) && !OFF(LLTRIALS) && writing_identity_trial) {\n')
r(B,'if (!OFF(LLEND) && endpoints','if (!OFF(LLEND) && !OFF(LLTRIALS) && endpoints')
r(B,'if (!OFF(LLIDENT) && identity_allowed','if (!OFF(LLIDENT) && !OFF(LLTRIALS) && identity_allowed')
open(os.path.join(D,'ablation.hpp'),'w').write('#pragma once\n'+head+'''static inline unsigned modes_off() { return OFF(SLANT) ? 0x1f8 : OFF(SMOOTH) ? 0xe00 : OFF(PAETH) ? 0x1000 : OFF(DIRECT) ? 0x1fe : 0; }
static inline bool mode_off(int m) { return modes_off() >> m & 1; }
static inline bool type_off(int t) { return OFF(TYPES) ? t != 0 : OFF(ADST) ? t >= 1 && t <= 3 : OFF(IDTX) ? t == 9 : OFF(LINE) ? t > 9 : false; }
''')
# lossless colour choice, in the public part of av1.c
s=open(os.path.join(D,'av1.c')).read()
m=re.search(r'TINY_WASM_SIZE int tiny_choose_lossless_color\(const tiny_source \*source\) \{\n',s)
s=s[:m.end()]+'''  if (OFF(LLYCG) || OFF(LLGBR) || OFF(LLGBR10)) {
    const int chosen = abl_choose(source);
    if (OFF(LLYCG) && chosen == TINY_LOSSLESS_YCGCO_RE10) return TINY_LOSSLESS_GBR8;
    if (OFF(LLGBR) && chosen == TINY_LOSSLESS_GBR8) return TINY_LOSSLESS_YCGCO_RE10;
    if (OFF(LLGBR10) && chosen == TINY_LOSSLESS_GBR10) return TINY_LOSSLESS_GBR8;
    return chosen;
  }
  return abl_choose(source);
}
'''+''+s[m.end():]
# move the original body to abl_choose
i=s.index('TINY_WASM_SIZE int tiny_choose_lossless_color'); wrap_end=s.index('  return abl_choose(source);\n}\n',i)+len('  return abl_choose(source);\n}\n')
w=s[i:wrap_end]; rest=s[wrap_end:]
e=rest.index('\n}\n')+3
s=s[:i]+'static TINY_WASM_SIZE int abl_choose(const tiny_source *source) {\n'+rest[:e]+w+rest[e:]
F['av1.c']=s
for f,t in F.items(): open(os.path.join(D,f),'w').write(t)
