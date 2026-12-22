#!/bin/sh
# Regression checks for the native and WebAssembly chroma-from-luma kernels.
set -eu
cd "$(dirname "$0")"
src=../tiny/src
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT

"${CXX:-clang++}" -O2 -std=gnu++17 -Wno-psabi -ftrapv -DTINY_THREE_PRICE -DTINY_NO_WIDE_LOSSLESS \
  test_cfl.cpp -o "$out/native"
"$out/native"

compile() {
  "${CC:-clang}" --target=wasm32 -O2 -flto -ffreestanding -fno-builtin \
    -nostdlib -mbulk-memory -msimd128 -fvisibility=hidden \
    -DTINY_THREE_PRICE -DTINY_NO_WIDE_LOSSLESS -I "$src/fs" -I "$src" -c "$@"
}
compile -fno-exceptions -fno-rtti test_cfl.cpp -o "$out/check.o"
compile -x c++ -fno-exceptions -fno-rtti "$src/tavif.c" -o "$out/tavif.o"
compile "$src/wasm_api.c" -o "$out/runtime.o"
"${WASM_LD:-wasm-ld}" --no-entry --export=tiny_check_cfl --gc-sections -z stack-size=1048576 \
  "$out/check.o" "$out/tavif.o" "$out/runtime.o" -o "$out/check.wasm"
node -e 'const fs = require("node:fs");
  const module = new WebAssembly.Module(fs.readFileSync(process.argv[1]));
  process.exitCode = new WebAssembly.Instance(module).exports.tiny_check_cfl();' "$out/check.wasm"
echo 'CfL regression checks passed on native and WebAssembly.'
