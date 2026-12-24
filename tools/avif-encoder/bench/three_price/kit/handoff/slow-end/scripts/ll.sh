# ll.sh BIN LIST : hashes of lossless files (colour and alpha) -> BIN.ll ; compare two with cmp
. "$(dirname "$0")/env.sh"; d=$WORK/tmp/ll_$1; mkdir -p "$d"; TP_EFFORT=1 ./$1 "$2" 100 0,.5,1 1 "$d" 100 >/dev/null; (cd "$d" && sha256sum *.avif) > $1.ll; wc -l $1.ll
