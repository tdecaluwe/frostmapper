#!/bin/sh
# dev: concatenates the include fragments into src/av1.c (single translation unit)
cd "$(dirname "$0")/src" && python3 - <<'PY'
s=open('av1.c').read()
tail=s[s.index('// ================================================================ public API'):]
body=''.join(open(f).read() for f in ['av1_head.inc','body1.inc','body2.inc','body3.inc','pal.inc','body4.inc','ll.inc','frame.inc','body5.inc'])
open('av1.c','w').write(body+'\n'+tail)
PY
