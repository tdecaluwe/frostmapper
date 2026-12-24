# dectime.sh DYUV LIST_A LIST_B : decode time of two lists of .avif files (same tiles), alternating; run it through bq.py exec
for r in 1 2 3 4 5; do for l in "$2" "$3"; do n=$(($(wc -l < "$l")*12)); s=$(date +%s%N); for i in 1 2 3 4 5 6 7 8 9 10 11 12; do cat "$l"; done | "$1" > /dev/null; e=$(date +%s%N); echo "$l $(((e-s)/n/1000)) us/file"; done; done
