#!/bin/sh
# Build the three-price encoder in two parts: a full encoder, and the slow searches that can be loaded later (PARTS.md).
# usage: tiny/build_parts.sh [OUT_DIR]   writes tiny-first.wasm and tiny-later.wasm; LIST=1 also lists the functions of the later part
set -eu
out=${1:-$(dirname "$0")/../dist}; mkdir -p "$out"; out=$(cd "$out" && pwd)
cd "$(dirname "$0")"
# The functions that start later work, and the flags that offer it.
later="decide_rect open_node reset_rect_trials shapes_for_sale"
linked=$(mktemp); trap 'rm -f "$linked"' EXIT
EXTRA="-DTINY_THREE_PRICE -DTINY_PARTS=1 ${EXTRA:-}" LINK=--emit-relocs sh build_wasm.sh "$linked" >/dev/null
python3 split_wasm.py ${LIST:+--list} "$linked" "$out/tiny-first.wasm" "$out/tiny-later.wasm" $later
size() { gzip -9cn "$1" | wc -c; }
first=$(size "$out/tiny-first.wasm") later=$(size "$out/tiny-later.wasm")
echo "gzip bytes: first part $first, later part $later, together $((first + later))"
