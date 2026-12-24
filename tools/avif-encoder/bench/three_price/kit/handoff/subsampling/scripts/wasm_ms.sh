#!/bin/sh
# wasm_ms.sh SETTING ROUNDS PROCESSES NAME:MODE ...   real ms of bin/NAME.wasm on list T1 at q45, both knobs at SETTING; MODE 0 4:4:4, 1 4:2:2, 2 4:2:0.
# Ratios to the first, with their standard error. One module per process: modules in one process speed each other up, by up to 2 %, and the
# more alike they are the more. 12 rounds and 12 processes tell .2 % apart. Leave the machine alone meanwhile.
s=$1 r=$2 n=$3; shift 3; i=0
while [ $i -lt "$n" ]; do for m; do
  node "$SUB_HERE/wasm_ms.mjs" "$SUB_NEW/bench/quality_scale.mjs" "$SUB_WORK/${T:-T1}" 45 "$s" "$r" "$m=$SUB_WORK/bin/${m%%:*}.wasm:${m##*:}" || exit 1
done; i=$((i+1)); done | python3 -c "
import sys,collections,numpy as np
d=collections.defaultdict(list)
for f in map(str.split,sys.stdin): d[f[0]].append((float(f[4]),float(f[7])))
first=np.array(next(iter(d.values())))
for k,v in d.items():
  a=np.array(v); x=np.log(a/first); e=x.std(0,ddof=1)/len(a)**.5; m=np.median(a,0); q=np.exp(np.median(x,0))
  print('%-16s setting $s  all %6.2f ms, x %.4f +- %.4f   photos %6.2f ms, x %.4f +- %.4f'%(k,m[0],q[0],e[0],m[1],q[1],e[1]))"
