# Wall-clock: baseline 1b314b1, TP 427296c and libaom 3.15.3 (fmavif-cli) alternate tile by tile in two
# streams, so all three see the same machine conditions. ms = best of 2 runs per encode.
S=/tmp/claude-0/s/595657644601/scratchpad; cd $S
aom() {  # line, stream
  id=$1; p=$2; i=$3
  for q in 40 50 60 70 80 90; do for sp in 4 5 6 7 8 9; do
    o=bm9/aom/${id}_${q}_${sp}.avif
    aom/fmavif-cli quality=$q speed=$sp $p 256x256 $o $p 256x256 $o | awk -v id=$id -v q=$q -v s=$sp -v f=$S/$o \
      'NR==1{a=$3;b=$2} NR==2{m=(a<$3?a:$3); printf "{\"id\":\"%s\",\"q\":%d,\"s\":%d,\"ms\":%.4f,\"bytes\":%d,\"file\":\"%s\"}\n",id,q,s,m,b,f}' >> bm9/aom$i.jsonl
  done; done
}
run() {
  i=$1; : > bm9/base$i.jsonl; : > bm9/tp$i.jsonl; : > bm9/aom$i.jsonl
  while read id p; do
    echo "$id $p" > bm9/one$i.txt
    ./bench_ship bm9/one$i.txt 40,50,60,70,80,90 1,0.9,0.81,0.75,0.65,0.6,0.56,0.5,0.3 2 bm9/base 100 >> bm9/base$i.jsonl 2>/dev/null
    ./bench_ext bm9/one$i.txt 40,50,60,70,80,90 1,0.95,0.9,0.85,0.8,0.7,0.6,0.5,0.4,0.2,0 2 bm9/tp 100 >> bm9/tp$i.jsonl 2>/dev/null
    aom $id $p $i
  done < bm9/list$i
}
run 0 & run 1 & wait
for e in base tp aom; do cat bm9/${e}0.jsonl bm9/${e}1.jsonl > bm9/$e.jsonl; SCORE_PROCS=4 python3 /home/user/fm/tools/avif-encoder/bench/three_price/score.py bm9/$e.jsonl latir/rgba > bm9/${e}_s.jsonl; done
echo done
