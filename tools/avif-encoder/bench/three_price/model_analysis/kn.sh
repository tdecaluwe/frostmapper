# kn.sh OUT CONFIG knob=val ...  one run each (2 in parallel), reference first
o=$1; c=$2; shift 2; mkdir -p op/kn_$o; : > op/kn_$o.jsonl
one(){ mkdir -p "op/kn_$o/$2"; KN="$1" TP_LIST=$c:0 ./bench_kn ext_tiles.txt 40,60,80 1 1 "op/kn_$o/$2" 100 2>/dev/null | sed "s/^{/{\"v\":\"$2\",/" > "op/kn_$o/$2.j"; }
one "" ref & for k in "$@"; do one "$k" "$k" & [ $(jobs -r | wc -l) -ge 2 ] && wait -n; done; wait
cat op/kn_$o/*.j > op/kn_$o.jsonl; SCORE_PROCS=2 python3 /home/user/fm/tools/avif-encoder/bench/three_price/score.py op/kn_$o.jsonl latir/rgba > op/kn_${o}_s.jsonl; rm -rf op/kn_$o; python3 vcmp.py op/kn_${o}_s.jsonl ref
