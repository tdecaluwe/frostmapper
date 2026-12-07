#!/bin/sh
# Freestanding wasm build of the tiny encoder (clang + wasm-ld only, no libc, no Emscripten).
# usage: tiny/build_wasm.sh [out.wasm]
#   CPP_TUNING=1: link the experimental C++ policy and export fm_encode_speed.
#   STATS=1: settings + decision-stats build for bench/logrun.py (fm_config / fm_stats exports; never for dist/)
set -e
cd "$(dirname "$0")"
default_out=../dist/tiny.wasm
if [ "${CPP_TUNING:-0}" = 1 ]; then
  default_out=../dist/tiny-cpp.wasm
  obj_dir=$(mktemp -d)
  trap 'rm -rf "$obj_dir"' EXIT
  "${CXX:-clang++}" --target=wasm32 ${OPT:--O2 -flto} -std=c++17 -ffreestanding \
    -fno-exceptions -fno-rtti -fvisibility=hidden -ffp-contract=off \
    -mbulk-memory -msimd128 ${STATS:+-DTINY_STATS} $EXTRA -c src/tune.cpp -o "$obj_dir/tune.o"
  set -- "${1:-$default_out}" "$obj_dir/tune.o" -DTINY_CPP_TUNING -Wl,--export=fm_encode_speed
fi
OUT="${1:-$default_out}"
if [ "$#" -gt 0 ]; then shift; fi
"${CC:-clang}" --target=wasm32 ${OPT:--O2 -flto} -ffreestanding -fno-builtin-malloc -fno-builtin-free -fno-builtin-calloc -fno-builtin-realloc \
  -nostdlib -mbulk-memory -msimd128 -Wno-unused-command-line-argument \
  -fvisibility=hidden -fno-math-errno -ffp-contract=off \
  -Wl,--no-entry -Wl,--export=fm_alloc -Wl,--export=fm_dealloc -Wl,--export=fm_encode -Wl,--export=fm_result -Wl,--export=fm_release -Wl,--export=fm_grey_mono \
  -Wl,--initial-memory=8388608 -Wl,--max-memory=67108864 -Wl,-z,stack-size=1048576 -Wl,--stack-first -Wl,--gc-sections -Wl,--strip-all \
  ${STATS:+-DTINY_STATS -Wl,--export=fm_config_buf -Wl,--export=fm_config -Wl,--export=fm_stats -Wl,--export=fm_stats_count -Wl,--export=fm_stats_names -Wl,--export=fm_work -Wl,--export=fm_work_count -Wl,--export=fm_work_names} \
  $EXTRA -I src/fs -I src src/av1.c src/tavif.c src/wasm_api.c "$@" -o "$OUT"
ls -l "$OUT"
gzip -9cn "$OUT" | wc -c | xargs echo "gzip bytes:"
