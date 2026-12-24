# full.sh LIST372 IRLIST BIN.. : both readings of the setting on all tiles, and modelled ms (irn_BIN_SETTING.j)
. "$(dirname "$0")/env.sh"; TL=$1; I=$2; shift 2; Q=20,40,60,80
for b in "$@"; do run fe_$b $b $Q 1,0.8,0.5,0 & runs fs_$b $b $Q 1,0.8,0.5,0 & for s in 1 0.8 0.5 0; do n=irn_${b}_$s
  [ -s r/$n.j ] || env TP_EFFORT=1 python3 "$ENC/bench/three_price/bq.py" run ./$b "$I" 30,75 $s r/$n.j --ir --who $WHO > r/$n.log 2>&1 & done; done; wait
