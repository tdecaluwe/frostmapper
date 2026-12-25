#!/bin/sh
# Size sweep of the tiny encoder: every stream is decoded by libaom and compared (see size_check.cpp).
#   AOM_INCLUDE=dir with aom/aom_decoder.h  AOM_LIB="libaom.a or -laom"  [CXX=..] [SANITIZE=1] [FLAGS="-DTINY_THREE_PRICE ..."]
#   bench/test_sizes.sh [size_check arguments]
# CXX=clang++ also checks the encoder's own CDEF; FLAGS="-DWITH_DAV1D .." with AOM_LIB="-laom -ldav1d" also compares dav1d.
# Without arguments: every edge case up to 129 pixels, then larger and extreme shapes with fewer settings.
set -eu
here=$(cd "$(dirname "$0")" && pwd); src=$here/../tiny/src
bin=$(mktemp -d); trap 'rm -rf "$bin"' EXIT
opt="-O2"; [ -z "${SANITIZE:-}" ] || { opt="-O1 -g -fsanitize=address,undefined"; export ASAN_OPTIONS=detect_leaks=0; }
"${CXX:-g++}" $opt -std=gnu++20 -w -fpermissive -fno-exceptions -fno-rtti -DTINY_RECON ${FLAGS:-} -I "$src" -I "${AOM_INCLUDE:-/usr/include}" \
  -x c++ "$src/av1.c" "$src/tavif.c" "$here/size_check.cpp" -x none ${AOM_LIB:--laom} -lm -lpthread -o "$bin/size_check"
if [ $# -gt 0 ]; then "$bin/size_check" "$@"; exit; fi
"$bin/size_check" --sizes 1x1,1x2,2x1,3x3,4x4,5x5,7x7,8x8,9x9,15x15,16x16,17x17,31x31,32x32,33x33,63x63,64x64,65x65,1x65,65x1,3x130,130x3,127x127,128x128,129x129
"$bin/size_check" --q 45,80,100 --s 0.5,1 --sizes 255x255,256x256,257x257,320x200,40x300,511x511,512x512,513x513,1024x70,70x1024
"$bin/size_check" --q 60,100 --s 1 --sizes 1x5000,4096x1,4096x65,4090x3,9x4000,640x1200
