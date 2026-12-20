#!/bin/sh
# usage: ir_bench.sh BIN LIST QUALITIES SPEEDS OUTDIR OUT.jsonl  -- per-encode instruction counts (callgrind),
# written as "ms" = millions of instructions so evaluate.py compares at matched instruction count.
B=$1; L=$2; Q=$3; SP=$4; D=$5; OUT=$6
mkdir -p $D/ir; rm -f $D/ir/*; split -n r/4 -d -a1 $L $D/ir/part
for i in 0 1 2 3; do
  ( valgrind --tool=callgrind --collect-atstart=no --toggle-collect=tavif_encode_tuned --dump-after=tavif_encode_tuned \
      --callgrind-out-file=$D/ir/cg$i.%p $B $D/ir/part$i $Q $SP 1 $D 100 > $D/ir/out$i.jsonl 2>/dev/null ) &
done
wait
python3 - "$D" "$OUT" <<'PY'
import sys, json, glob, re
D, out = sys.argv[1], sys.argv[2]
rows = []
for i in range(4):
  lines = [json.loads(l) for l in open(f'{D}/ir/out{i}.jsonl') if l.startswith('{')]
  dumps = sorted(glob.glob(f'{D}/ir/cg{i}.*.*'), key=lambda p: int(p.rsplit('.', 1)[1]))[1:]   # first: warm-up
  assert len(dumps) == len(lines), (i, len(dumps), len(lines))
  for r, p in zip(lines, dumps):
    r['ir'] = int(re.search(r'^summary: (\d+)', open(p).read(), re.M).group(1)); r['ms'] = r['ir'] / 1e6
    rows.append(r)
open(out, 'w').write(''.join(json.dumps(r) + '\n' for r in rows))
print(len(rows), 'encodes')
PY
