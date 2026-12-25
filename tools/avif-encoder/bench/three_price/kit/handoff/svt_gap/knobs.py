"""Research switches for a copy of tiny/src of 2a78d244 (D), read from the environment; without any the files are the same."""
D='/home/user/w/s_gapx/'; p=D+'av1.c'; s=open(p).read()
def r(a,b):
  global s
  assert s.count(a)==1,(a,s.count(a)); s=s.replace(a,b)
h=D+'local_content.hpp'; t=open(h).read()
def q(a,b):
  global t
  assert t.count(a)==1,(a,t.count(a)); t=t.replace(a,b)
q('// The frame\'s deblocking level','inline double xk(const char *n, double d) { const char *s = getenv(n); return s ? atof(s) : d; }\ninline float x_rq = 1, x_luv = 1;\n// The frame\'s deblocking level')
q('  return {mix(0) > 0 ? mix(0) : 0, mix(1), mix(2), mix(3), mix(4), mix(5)};','''  FrameFilters f = {mix(0) > 0 ? mix(0) : 0, mix(1), mix(2), mix(3), mix(4), mix(5)};
  const auto cap = [](double v, int top) { const int k = int(v + .5); return k < 0 ? 0 : k > top ? top : k; };
  f.loop = cap(f.loop * xk("X_LF", 1), 63); f.primary = cap(f.primary * xk("X_CP", 1), 15); f.secondary = cap(f.secondary * xk("X_CS", 1), 3);
  f.chroma_primary = cap(f.chroma_primary * xk("X_UP", 1), 15); f.chroma_secondary = cap(f.chroma_secondary * xk("X_US", 1), 3);
  return f;''')
t='#include <stdlib.h>\n'+t; open(h,'w').write(t)
r('  const bool restoring = three_price && !alpha && !E.lossless','  const bool restoring = three_price && !alpha && !E.lossless && tuning::xk("X_LR", 1) > 0')
r('    f.lf0 = f.lf1 = f.lf_uv = filters.loop;','    f.lf0 = f.lf1 = f.lf_uv = filters.loop; if (getenv("X_LFUV")) f.lf_uv = int(f.lf_uv * atof(getenv("X_LFUV")) + .5);')
r('    float coefficient_rate_weight = E.settings->rq;','    float coefficient_rate_weight = E.settings->rq * (p ? tuning::x_luv : 1) * tuning::x_rq;')
r('tuning::rate_weight(cell, qs);','float((1 + (tuning::rate_weight(cell, qs) - 1) * x_rw) * x_lam); if (x_log) fprintf(stderr, "RW %d %.3f\\n", E.qidx, tuning::rate_weight(cell, qs));')
r('  const float frame_lambda = E.lambda;\n','  const float frame_lambda = E.lambda;\n  static const float x_rw = tuning::xk("X_RW", 1), x_lam = tuning::xk("X_LAM", 1), x_log = tuning::xk("X_LOG", 0); tuning::x_rq = tuning::xk("X_RQ", 1); tuning::x_luv = tuning::xk("X_RQUV", 1);\n')
r('''    if (!E.mono && chroma_ac_offset > 0) {
      E.uv_ac_delta = int(chroma_ac_offset + 0.5);''','''    if (!E.mono && (chroma_ac_offset > 0 || getenv("X_UVQ"))) {
      E.uv_ac_delta = int(chroma_ac_offset + tuning::xk("X_UVQ", 0) + 64.5) - 64;''')
i=s.index('f.cdef_choice = E.qidx <= 140'); j=s.index(';',i)   # filter settings given outright, and printed
s=s[:j+1]+'\n'+r'''    if (const char *a = getenv("X_ABS")) { int v[6]; sscanf(a, "%d,%d,%d,%d,%d,%d", v, v + 1, v + 2, v + 3, v + 4, v + 5);
      f.lf0 = f.lf1 = f.lf_uv = v[0]; f.damping_minus_3 = v[1] - 3; f.cdef_y_pri = v[2]; f.cdef_y_sec = v[3]; f.cdef_uv_pri = v[4]; f.cdef_uv_sec = v[5]; f.cdef_choice = 0; }
    if (getenv("X_NOCH")) f.cdef_choice = 0;
    if (tuning::xk("X_LOG", 0)) fprintf(stderr, "FILT %d %d %d %d %d %d %d\n", E.qidx, f.lf0, f.damping_minus_3 + 3, f.cdef_y_pri, f.cdef_y_sec, f.cdef_uv_pri, f.cdef_uv_sec);'''+s[j+1:]
open(p,'w').write(s)
