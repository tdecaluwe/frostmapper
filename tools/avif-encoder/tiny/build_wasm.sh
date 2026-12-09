#!/bin/sh
# Freestanding wasm build of the tiny encoder (clang + wasm-ld only, no libc, no Emscripten).
# usage: tiny/build_wasm.sh [out.wasm]
#   CPP=1: compile the encoder as C++, keeping the WASM ABI and allocator in C.
#   STATS=1: settings + decision-stats build for bench/logrun.py (fm_config / fm_stats exports; never for dist/)
set -e
cd "$(dirname "$0")"
if [ "${CPP:-0}" = 1 ]; then
  OUT="${1:-../dist/tiny-cpp.wasm}"
  set -- -DTINY_CPP_TUNING -Wl,--export=fm_encode_tuned ${STATS:+-Wl,--export=fm_encode_transition -Wl,--export=fm_speed_stage_count -Wl,--export=fm_speed_stage_name} -fno-exceptions -fno-rtti -x c++ src/av1.c src/tavif.c -x c src/wasm_api.c
else
  OUT="${1:-../dist/tiny.wasm}"
  set -- src/av1.c src/tavif.c src/wasm_api.c
fi
clang --target=wasm32 ${OPT:--O2 -flto} -ffreestanding -fno-builtin-malloc -fno-builtin-free -fno-builtin-calloc -fno-builtin-realloc \
  -nostdlib -mbulk-memory -msimd128 -Wno-unused-command-line-argument \
  -fvisibility=hidden -fno-math-errno -ffp-contract=off \
  -Wl,--no-entry -Wl,--export=fm_alloc -Wl,--export=fm_dealloc -Wl,--export=fm_encode -Wl,--export=fm_result -Wl,--export=fm_release -Wl,--export=fm_grey_mono \
  -Wl,--initial-memory=8388608 -Wl,--max-memory=67108864 -Wl,-z,stack-size=1048576 -Wl,--stack-first -Wl,--gc-sections -Wl,--strip-all \
  ${STATS:+-DTINY_STATS -Wl,--export=fm_config_buf -Wl,--export=fm_config -Wl,--export=fm_stats -Wl,--export=fm_stats_count -Wl,--export=fm_stats_names -Wl,--export=fm_work -Wl,--export=fm_work_count -Wl,--export=fm_work_names} \
  $EXTRA -I src/fs -I src "$@" -o "$OUT"
ls -l "$OUT"
gzip -9cn "$OUT" | wc -c | xargs echo "gzip bytes:"
