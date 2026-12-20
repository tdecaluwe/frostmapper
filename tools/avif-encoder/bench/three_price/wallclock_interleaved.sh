# Wall-clock comparison: baseline and TP alternate tile by tile in two streams (same machine conditions).
# usage: edit S, the binaries and lists, then sh wallclock_interleaved.sh; score.py and evaluate.py as for ir_bench.sh.
S=/tmp/claude-0/s/595657644601/scratchpad; cd $S
# baseline and TP alternate tile by tile in each stream, so both see the same machine conditions
run() {
  i=$1; : > bm7/base$i.jsonl; : > bm7/tp$i.jsonl
  while read line; do
    echo "$line" > bm7/one$i.txt
    ./bench_ship bm7/one$i.txt 40,50,60,70,80,90 1,0.9,0.81,0.75,0.65,0.6,0.56,0.5,0.3 2 bm7/base 100 >> bm7/base$i.jsonl 2>/dev/null
    ./bench_chk5 bm7/one$i.txt 40,50,60,70,80,90 1,0.95,0.9,0.85,0.8,0.7,0.6,0.5,0.4,0.2,0 2 bm7/tp 100 >> bm7/tp$i.jsonl 2>/dev/null
  done < bm7/list$i
}
run 0 & run 1 & wait
echo done
