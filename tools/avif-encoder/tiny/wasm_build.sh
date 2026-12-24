#!/bin/sh
# Compile the encoder library and link it into the requested WASM program.
set -eu
case "$1" in
  public) driver=src/wasm_api.c; instrumentation= ;;
  stats) driver=../bench/tiny_stats_wasm.c; instrumentation=-DTINY_STATS ;;
  *) exit 2 ;;
esac
wide_flags=
# The fixed part of the memory limit in src/av1.h, and the limit of a 4096x2304 image (checked in wasm_runtime.inc).
case "${WIDE:-1}" in
  1) output=${2:-../dist/tiny-wide.wasm}; initial_memory=5767168; max_memory=122552320 ;;
  0) output=${2:-../dist/tiny-cpp.wasm}; initial_memory=4194304; max_memory=104464384; wide_flags=-DTINY_NO_WIDE_LOSSLESS ;;
  *) echo "WIDE must be 0 or 1" >&2; exit 2 ;;
esac
object_dir=$(mktemp -d)
trap 'rm -rf "$object_dir"' EXIT
compile() {
  "${CC:-clang}" --target=wasm32 ${OPT:--O2 -flto} -ffreestanding -fno-builtin-malloc -fno-builtin-free -fno-builtin-calloc -fno-builtin-realloc \
    -nostdlib -mbulk-memory -msimd128 -fvisibility=hidden -fno-math-errno -ffp-contract=off \
    $instrumentation $wide_flags ${EXTRA:-} -I src/fs -I src -c "$@"
}
for unit in av1 tavif; do
  compile -x c++ -fno-exceptions -fno-rtti "src/$unit.c" -o "$object_dir/$unit.o"
done
"${LLVM_AR:-llvm-ar}" rcs "$object_dir/encoder.a" "$object_dir/av1.o" "$object_dir/tavif.o"
compile "-DTINY_MAX_MEMORY=$max_memory" "$driver" -o "$object_dir/driver.o"
set -- --no-entry --export-if-defined=fm_encode_tuned --export-if-defined=fm_encode_db --export=fm_alloc --export=fm_dealloc --export=fm_result --export=fm_release --export=fm_grey_mono --export-if-defined=fm_effort --export-if-defined=fm_subsample \
  --initial-memory="$initial_memory" --max-memory="$max_memory" -z stack-size=1048576 --stack-first --gc-sections --strip-all --compress-relocations
if [ "${WIDE:-1}" = 1 ]; then
  set -- "$@" --export=fm_encode_lossless
fi
"${WASM_LD:-wasm-ld}" "$@" --whole-archive "$object_dir/encoder.a" --no-whole-archive "$object_dir/driver.o" -o "$output"
ls -l "$output"
gzip -9cn "$output" | wc -c | xargs echo "gzip bytes:"
