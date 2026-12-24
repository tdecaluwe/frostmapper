# source this. ENC: tools/avif-encoder of the checkout; BQ_HOME: state of the benchmark queue; WORK: a scratch directory
: "${ENC:?}" "${BQ_HOME:?}" "${WORK:?}"; export ENC BQ_HOME WORK; WHO=${WHO:-slow}; HERE=${HERE:-$(cd "$(dirname "$0")" && pwd)}
export REF_CURVE=${REF_CURVE:-$HERE/ref_curve.jsonl}; mkdir -p "$WORK/r" "$WORK/tmp"; export TMPDIR=$WORK/tmp; cd "$WORK"
bq() { python3 "$ENC/bench/three_price/bq.py" "$@"; }
# run NAME BIN QUALITIES SETTINGS [K=V..]: effort alone, tiles in $TL. runs: the same in speed mode
run() { n=$1; b=$2; q=$3; s=$4; shift 4; [ -s r/$n.j ] || env TP_EFFORT=1 "$@" python3 "$ENC/bench/three_price/bq.py" run ./$b "$TL" $q $s r/$n.j --who $WHO > r/$n.log 2>&1; }
runs() { n=$1; b=$2; q=$3; s=$4; shift 4; [ -s r/$n.j ] || env "$@" python3 "$ENC/bench/three_price/bq.py" run ./$b "$TL" $q $s r/$n.j --who $WHO > r/$n.log 2>&1; }
