# bld.sh TREE OUT [flags] : native three-price bench build
. "$(dirname "$0")/env.sh"; t=$1; o=$2; shift 2; sh "$t/tiny/build_av1.sh" && sh "$t/bench/three_price/build.sh" "$t/tiny/src" "$o" -DTINY_THREE_PRICE "$@"
