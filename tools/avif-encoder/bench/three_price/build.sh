#!/bin/sh
# usage: build.sh SRC_DIR OUT [extra flags]   native in-process bench driver for one encoder variant
set -e
src=$1; out=$2; shift 2
clang++ -O2 -std=gnu++17 -Wno-everything -fno-exceptions -fno-rtti -DTINY_NO_WIDE_LOSSLESS -DTINY_BENCH "$@" -I "$src" -x c++ "$src/av1.c" "$src/tavif.c" "$(dirname "$0")/bench_driver.cpp" -lm -o "$out"
