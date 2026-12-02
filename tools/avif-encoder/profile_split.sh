#!/usr/bin/env bash
# Makes dist/fmavif.wasm, the lean module, from dist/fmavif-full.wasm:
#  1. zero the encoder-decision neural-net tables listed in src/lean-tables.txt (they only
#     steer partition / transform pruning at libaom's slower speeds; zeros gzip to nothing),
#  2. wasm-split off every function the shipped speed-7 presets never execute.
# Needs the tile cache (bench/fetch_tiles.py) and the emsdk + link map from build.sh.
# dist/fmavif-full.wasm stays untouched as the fallback for any other option.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
B="${BUILD_DIR:-$ROOT/.cache/avif-build}"
export PATH="$B/emsdk/upstream/bin:$PATH"
FEAT=(--enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals)
cd "$HERE/dist"
python3 "$HERE/bench/zero_data.py" "$B/fmavif-full.map" fmavif-full.wasm "$B/lean.wasm" @"$HERE/src/lean-tables.txt"
wasm-split --instrument "$B/lean.wasm" -o "$B/instr.wasm" "${FEAT[@]}"
node "$HERE/bench/profile.mjs" "$B/instr.wasm" "$B/fmavif.prof"
wasm-split --split "$B/lean.wasm" --profile="$B/fmavif.prof" -o1 fmavif.wasm -o2 "$B/fmavif.secondary.wasm" "${FEAT[@]}"
ls -l fmavif.wasm fmavif-full.wasm
for f in fmavif.wasm fmavif-full.wasm; do echo "$f gzip: $(gzip -9c $f | wc -c)"; done
