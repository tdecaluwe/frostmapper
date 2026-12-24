#!/bin/sh
# shapes.sh: which blocks with sides of different length each mode chooses, with their chroma. Proof that a check covers them.
cd "$SUB_WORK"; rm -rf tmp/tree; cp -r "$SUB_NEW" tmp/tree
python3 - tmp/tree/tiny/src/rect_write.inc <<'PY'
import sys
p = sys.argv[1]; s = open(p).read(); a = '  const int side = t.skip'
assert s.count(a) == 1
open(p, 'w').write(s.replace(a, '''  { const char *uv = !b.coloured() ? "none" : t.pn[1] ? "palette" : t.uvmode == UV_CFL ? "cfl" : t.uvmode ? "angled+" : "dc";
    fprintf(stderr, "SHAPE %dx%d %s%s\\n", b.w, b.h, uv, b.coloured() && (t.eob[1] || t.eob[2]) ? " coef" : ""); }
''' + a))
PY
(cd tmp/tree && sh tiny/build_av1.sh > /dev/null); sh "$SUB_HERE/build.sh" "$SUB_WORK/tmp/tree" shapes || exit 1
mkdir -p tmp/shp
for m in 420 422 444; do echo "== $m"; TP_SUBSAMPLE=$m bin/shapes L1 25,60,85 0,.6 1 tmp/shp 2>&1 > /dev/null | grep ^SHAPE |
  awk '{n[$2]++; u[$2 " " $3]++; c[$2] += $4 == "coef"} END {for (k in n) {s = k " " n[k] " with coefficients " c[k]; for (i in u) {split(i, a, " "); if (a[1] == k) s = s " " a[2] ":" u[i]} print s}}' | sort -V; done
rm -rf tmp/shp tmp/tree
