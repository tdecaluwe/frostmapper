# libaom 3.15.3 (fmavif-cli, shipped configuration but speed/quality) under callgrind on the held-out tiles.
S=/tmp/claude-0/s/595657644601/scratchpad; D=$S/irq_aom; cd $D; mkdir -p out cg
# cpu-used 0 and 1 take ~70 s per encode under callgrind: wall-clock only (bm9).
for q in 40 50 60 70 80 90; do for sp in 2 3 4 5 6 7 8 9; do [ "$(cat $D/cg/q${q}s${sp}.txt 2>/dev/null | wc -l)" = 26 ] || echo "$q $sp"; done; done | xargs -P 4 -n 2 sh $D/job.sh
python3 - <<'PY'
import glob, re, json, os
S='/tmp/claude-0/s/595657644601/scratchpad'; D=S+'/irq_aom'
ids=[l.split()[0] for l in open(S+'/ir_tiles.txt')]
rows=[]
for q in (40,50,60,70,80,90):
  for sp in range(2, 10):
    dumps=sorted(glob.glob(f'{D}/cg/q{q}s{sp}.*.*'), key=lambda p:int(p.rsplit('.',1)[1]))
    outs=[l.split() for l in open(f'{D}/cg/q{q}s{sp}.txt')]
    assert len(dumps)==len(outs)==len(ids), (q,sp,len(dumps),len(outs))
    for i,(o,p) in zip(ids,zip(outs,dumps)):
      ir=int(re.search(r'^summary: (\d+)', open(p).read(), re.M).group(1))
      rows.append(dict(id=i,q=q,s=sp,bytes=int(o[1]),ms=ir/1e6,ir=ir,file=o[0]))
open(D+'/aom.jsonl','w').write(''.join(json.dumps(r)+'\n' for r in rows)); print(len(rows),'encodes')
PY
