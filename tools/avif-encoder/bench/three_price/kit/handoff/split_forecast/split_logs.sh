#!/bin/sh
# split_logs.sh ENCODER_SRC_DIR LIST OUT_DIR [QUALITIES] [SETTINGS] [LEVEL]   the logs fit_split.py reads.
# LIST: a picture list as bench_driver takes it. Every block is coded with and without its split by a copy of the process, so
# this takes many times an encode. LEVEL 1 logs all sizes, 4 the 64x64 blocks only (cheap enough for all 364 tiles).
set -e; H=$(cd "$(dirname "$0")/../../.." && pwd); src=$1; list=$2; out=$3; q=${4:-10,20,40,80}; settings=${5:-1 .8 .5 .25}; level=${6:-1}
mkdir -p "$out/files"; N=$(nproc)
DRV=$H/bench_driver.cpp sh "$H/kit/bench.sh" "$src" "$out/log.bin" -DTP_SPLIT_LOG=$level -include stdio.h -I "$H" -I "$H/.."
i=0; while [ $i -lt $N ]; do awk "NR % $N == $i" "$list" > "$out/part$i.txt"; i=$((i + 1)); done
for s in $settings; do
  i=0; while [ $i -lt $N ]; do
    [ -s "$out/part$i.txt" ] && TP_WITH_EFFORT=$s "$out/log.bin" "$out/part$i.txt" "$q" "$s" 1 "$out/files" 100 > "$out/log${level}_${s}_$i" 2>&1 &
    i=$((i + 1))
  done; wait
done
grep -c ^TPS "$out"/log${level}_*
