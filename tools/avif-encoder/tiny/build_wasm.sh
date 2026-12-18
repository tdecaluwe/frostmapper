#!/bin/sh
# Build the public freestanding WASM encoder.
# usage: tiny/build_wasm.sh [out.wasm]
#   WIDE=0 builds the 8-bit-only encoder.
set -e
cd "$(dirname "$0")"
if [ -n "${STATS:-}" ]; then
  echo "Build the benchmark with bench/build_tiny_stats_wasm.sh" >&2
  exit 1
fi
exec sh wasm_build.sh public "${1:-}"
