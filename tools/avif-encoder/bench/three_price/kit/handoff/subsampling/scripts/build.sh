#!/bin/sh
# build.sh TREE NAME [flags]: native benchmark with the WASM SIMD paths (SIMDe) -> $SUB_WORK/bin/NAME.   TREE: tools/avif-encoder
# build.sh wasm TREE NAME [flags]: module, prints gzip bytes. With -DTINY_THREE_PRICE the build in question; without, the ordinary one.
set -e
if [ "$1" = wasm ]; then
  tree=$2; name=$3; shift 3; tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  (cd "$tree/tiny" && TMPDIR=$tmp EXTRA="$*" sh build_wasm.sh "$SUB_WORK/bin/$name.wasm" > /dev/null)
  gzip -9cn "$SUB_WORK/bin/$name.wasm" | wc -c; exit
fi
tree=$1; name=$2; shift 2; shim=$(mktemp -d); trap 'rm -rf "$shim"' EXIT
printf '#define SIMDE_ENABLE_NATIVE_ALIASES\n#include "wasm/simd128.h"\n' > "$shim/wasm_simd128.h"
clang++ -O2 -std=gnu++17 -w -fno-exceptions -fno-rtti -DTINY_THREE_PRICE -DTINY_BENCH -D__wasm_simd128__ -msse4.2 "$@" \
  -isystem "$shim" -I "${SUB_SIMDE:?}" -I "$tree/tiny/src" -x c++ "$tree/tiny/src/av1.c" "$tree/tiny/src/tavif.c" "$tree/bench/three_price/bench_driver.cpp" -lm -o "$SUB_WORK/bin/$name"
