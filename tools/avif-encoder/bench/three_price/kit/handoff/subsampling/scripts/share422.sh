#!/bin/sh
# share422.sh: gzip bytes of the module base / with the patch / with 4:2:0 alone.
cd "$SUB_WORK"; F=-DTINY_THREE_PRICE
echo "base $(sh "$SUB_HERE/build.sh" wasm "$SUB_BASE" base_tp $F)"; echo "both modes $(sh "$SUB_HERE/build.sh" wasm "$SUB_NEW" new_tp $F)"
rm -rf tmp/only; cp -r "$SUB_NEW" tmp/only; python3 - tmp/only/tiny/src/ <<'PY'
import sys
def rep(f, *pairs):
  s = open(sys.argv[1] + f).read()
  for a, b in pairs: assert s.count(a) == 1, (f, a); s = s.replace(a, b)
  open(sys.argv[1] + f, 'w').write(s)
rep('body1.inc', ('static int ss_x, ss_y;', 'static int ss_x;\n#define ss_y ss_x'))
rep('body4.inc', (', *const tall = h != n ? &tall_block : nullptr;', ', *const tall = nullptr;'), (', h = ln >> ss_y > 4 ? ln >> ss_y : 4, lg', ', h = n, lg'))
rep('body5.inc', ('ss_x = colour && subsampling != TINY_444; ss_y = colour && subsampling == TINY_420;', 'ss_x = colour && subsampling == TINY_420;'),
    ('ss_x > ss_y ? halved[dir] : dir', 'dir'), ('c.h > 32 ? 2 : 1', '1'))
PY
(cd tmp/only && sh tiny/build_av1.sh > /dev/null); echo "4:2:0 alone $(sh "$SUB_HERE/build.sh" wasm "$SUB_WORK/tmp/only" only_tp $F)"; rm -rf tmp/only
