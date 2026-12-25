#!/bin/sh
# Benchmark WASM of any revision of the tiny encoder: one set of flags for all of them, so timings compare the code alone.
# The shipped modules have their own flags (tiny/build_wasm.sh). Never compare a benchmark build with a shipped one.
# usage: build_bench_wasm.sh TINY_SRC_DIR OUT.wasm [extra flags, such as -DTINY_THREE_PRICE]
#   With wide lossless, as it will ship (-DTINY_NO_WIDE_LOSSLESS for the 8-bit encoder); no size or inlining marks, function names kept for profiles.
set -eu
src=$1; out=$2; shift 2
objects=$(mktemp -d); trap 'rm -rf "$objects"' EXIT
flags="--target=wasm32 -O2 -flto -ffreestanding -fno-builtin-malloc -fno-builtin-free -fno-builtin-calloc -fno-builtin-realloc
  -nostdlib -mbulk-memory -msimd128 -fvisibility=hidden -fno-math-errno -ffp-contract=off
  -DTINY_CPP_TUNING -DTINY_BENCH_BUILD -DTINY_MAX_MEMORY=122552320 -I $src/fs -I $src"
for unit in av1 tavif; do
  "${CC:-clang}" $flags "$@" -w -x c++ -fno-exceptions -fno-rtti -c "$src/$unit.c" -o "$objects/$unit.o"
done
"${CC:-clang}" $flags "$@" -w -x c -c "$src/wasm_api.c" -o "$objects/api.o"
"${WASM_LD:-wasm-ld}" --no-entry --export-if-defined=fm_encode_tuned --export-if-defined=fm_encode_db --export=fm_alloc --export=fm_dealloc --export=fm_result --export=fm_release \
  --export=fm_grey_mono --export-if-defined=fm_effort --export-if-defined=fm_subsample --initial-memory=8388608 --max-memory=122552320 -z stack-size=1048576 --stack-first --gc-sections --strip-debug \
  "$objects"/*.o -o "$out"
