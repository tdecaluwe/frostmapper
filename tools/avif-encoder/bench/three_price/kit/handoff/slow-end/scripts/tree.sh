# tree.sh OUTDIR PATCH.. : a copy of tools/avif-encoder at 9f02195e with patches (absolute paths), av1.c generated
. "$(dirname "$0")/env.sh"; o=$1; shift; mkdir "$o" || exit 1; git -C "$ENC" archive 9f02195e . | tar -x -C "$o"
for p in "$@"; do patch -s -d "$o" -p3 < "$p" || exit 1; done; sh "$o/tiny/build_av1.sh"
