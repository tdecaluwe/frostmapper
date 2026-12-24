#!/bin/sh
# usage: bench.sh ENCODER_SRC_DIR OUT [flags]   native bench of the three-price build with the WASM SIMD paths (SIMDe on SSE4.2): counts, --ir and scoring go through it
set -e; K=$(cd "$(dirname "$0")" && pwd); src=$1; out=$2; shift 2; t=$(mktemp -d); mkdir -p "$t/s"; trap 'rm -rf "$t"' EXIT
printf '#define SIMDE_ENABLE_NATIVE_ALIASES\n#include "wasm/simd128.h"\n' > "$t/s/wasm_simd128.h"
TMPDIR=$t clang++ -O2 -std=gnu++17 -w -fno-exceptions -fno-rtti -DTINY_THREE_PRICE -DTINY_BENCH -D__wasm_simd128__ -msse4.2 "$@" -isystem "$t/s" -isystem "$K/simde" -I "$src" -x c++ "$src/av1.c" "$src/tavif.c" "${DRV:-$K/../bench_driver.cpp}" -lm -o "$out"
