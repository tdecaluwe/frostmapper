# gz.sh TREE.. : gzip size of the three-price module; checksum of the ordinary one (must equal the base's)
. "$(dirname "$0")/env.sh"; for t in "$@"; do (cd "$t/tiny"; EXTRA=-DTINY_THREE_PRICE sh build_wasm.sh "$TMPDIR/tp.wasm" | tail -1; sh build_wasm.sh "$TMPDIR/or.wasm" | tail -1; echo "$t: three-price $(gzip -9c "$TMPDIR/tp.wasm" | wc -c) B gzip, ordinary $(cksum < "$TMPDIR/or.wasm")"); done
