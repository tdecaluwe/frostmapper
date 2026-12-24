#!/bin/sh
# build_parts.sh ENCODER_DIR OUT_DIR [ENTRIES..]: one.wasm (single module), p1.wasm and p2.wasm .. from one link (prototype.patch applied).
# ENTRIES: per later part a comma-separated list of regular expressions for its entry functions. Prints gzip sizes; -v lists functions.
set -eu
dir=$(cd "$1" && pwd) out=$(mkdir -p "$2" && cd "$2" && pwd); shift 2; [ $# -gt 0 ] || set -- decide_rect,open_node,reset_rect_trials
sh "$dir/tiny/build_av1.sh"; export EXTRA="-DTINY_THREE_PRICE ${EXTRA:-}"
sh "$dir/tiny/build_wasm.sh" "$out/one.wasm"
REL=--emit-relocs sh "$dir/tiny/build_wasm.sh" "$out/rel.wasm" >/dev/null
python3 "$dir/tiny/split_wasm.py" "$out/rel.wasm" "$out/p" "$@"
