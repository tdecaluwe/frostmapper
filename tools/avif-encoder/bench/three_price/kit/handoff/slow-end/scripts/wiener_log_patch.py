# wiener_log_patch.py TREE : logs every unit; with LRZERO=1 the taps are written as zero (same decisions, no filtering)
import sys
p=sys.argv[1]+'/tiny/src/restore.inc'; s=open(p).read()
def r(a,b):
  global s
  assert s.count(a)==1,(a,s.count(a)); s=s.replace(a,b)
r("    put(to, flag_cdf, unit[p].used, 2);",'''    put(to, flag_cdf, unit[p].used, 2);
    fprintf(stderr, "LRU %d %d %d %d %.3f %.4f %d %d\\n", sb_left, sb_top, p, unit[p].used, predicted[p], 1 / (8 * E.lambda), 0, E.qidx);
    if (getenv("LRZERO")) unit[p].taps = {};''')
r("    unit[p].used = saved > TP_RESTORE","    predicted[p] = raw_gain;\n    unit[p].used = saved > TP_RESTORE")
r("  Unit unit[3] = {};","  Unit unit[3] = {}; float predicted[3] = {};")
r("static TINY_WASM_SIZE TINY_WASM_NOINLINE float fit(","static float raw_gain;\nstatic TINY_WASM_SIZE TINY_WASM_NOINLINE float fit(")
r("{1.0f, 0.7f}, already[2] = {0.03f, 0}","{1, 1}, already[2] = {0, 0}")
a="  const float gain = measure(p, reach, area, best, before);\n"; r(a,a+"  raw_gain = gain / (8 * E.lambda);\n")
open(p,'w').write(s); print('wz ok')
