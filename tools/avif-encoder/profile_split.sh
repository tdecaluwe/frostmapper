#!/usr/bin/env bash
# Splits dist/fmavif-full.wasm into a primary module (functions the shipped
# presets execute) -> dist/fmavif.wasm. Needs the tile cache from
# bench/fetch_tiles.py and the emsdk from build.sh. The full module stays as the
# lazy fallback for options outside the presets.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
B="${BUILD_DIR:-$ROOT/.cache/avif-build}"
export PATH="$B/emsdk/upstream/bin:$PATH"
FEAT=(--enable-simd --enable-bulk-memory --enable-nontrapping-float-to-int --enable-sign-ext --enable-mutable-globals)
cd "$HERE/dist"
wasm-split --instrument fmavif-full.wasm -o "$B/instr.wasm" "${FEAT[@]}"
node "$HERE/bench/profile.mjs" "$B/instr.wasm" "$B/fmavif.prof"
wasm-split --split fmavif-full.wasm --profile="$B/fmavif.prof" -o1 fmavif.wasm -o2 "$B/fmavif.secondary.wasm" "${FEAT[@]}"
ls -l fmavif.wasm fmavif-full.wasm
for f in fmavif.wasm fmavif-full.wasm; do echo "$f gzip: $(gzip -9c $f | wc -c)"; done
