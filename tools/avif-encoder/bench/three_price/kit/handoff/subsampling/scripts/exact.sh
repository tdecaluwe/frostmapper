#!/bin/sh
# exact.sh build [san]   size_check of the patched tree -> bin/size_check[_san]
# exact.sh short MODE [san]   a minute; MODE 1 = 4:2:2, 2 = 4:2:0
# exact.sh full          the matrix, both modes, 34 jobs through the queue (about 6 core-minutes by estimate)
# Every stream is decoded by libaom and compared with the encoder's own reconstruction, filters off; and once more with filters.
. "$SUB_HERE/env.sh"; cd "$SUB_WORK"
s=${3:+_$3}; tile() { sed -n "$1p" L1 | cut -d' ' -f2; }
A="$(tile 14) 256 256"; B="$(tile 11) 256 256"; P="${SUB_LARGE:-$(tile 18)} $([ -n "${SUB_LARGE:-}" ] && echo 768 512 || echo 256 256)"   # two maps, a photo
case $1 in
build)
  # Plain: the WASM SIMD paths through SIMDe where SUB_SIMDE is set. san: the scalar paths.
  shim=$(mktemp -d); trap 'rm -rf "$shim"' EXIT; printf '#define SIMDE_ENABLE_NATIVE_ALIASES\n#include "wasm/simd128.h"\n' > "$shim/wasm_simd128.h"
  c="${CXX:-g++} -O2 -fpermissive"; [ -z "${SUB_SIMDE:-}" ] || c="clang++ -O2 -D__wasm_simd128__ -msse4.2 -isystem $shim -I $SUB_SIMDE"
  [ -z "${2:-}" ] || c="${CXX:-g++} -O1 -g -fsanitize=address,undefined -fpermissive"
  $c -std=gnu++20 -w -fno-exceptions -fno-rtti -DTINY_RECON -DTINY_THREE_PRICE -DTINY_NO_WIDE_LOSSLESS -I "$SUB_NEW/tiny/src" -I "${SUB_AOM_INCLUDE:-/usr/include}" \
    -x c++ "$SUB_NEW/tiny/src/av1.c" "$SUB_NEW/tiny/src/tavif.c" "$SUB_NEW/bench/size_check.cpp" -x none ${SUB_AOM_LIB:--laom} -lm -lpthread -o bin/size_check${2:+_$2};;
short)
  r() { m=$1; shift; ASAN_OPTIONS=detect_leaks=0 bin/size_check$s --subsample "$m" "$@" 2>&1 | grep -v largest | tail -5 | cut -c1-140; }
  r "$2" --sizes 1x1,1x2,5x5,7x7,9x9,17x17,33x33,65x65,3x130,130x3 --rgba $P --q 20,60,85 --s 0,0.6,1
  r "$2" --sizes 129x127 --rgba $P --q 20,45,60,75,90 --s 0,0.5,0.8,1
  r "$2" --sizes 256x200 --rgba $A --q 30,60,80 --s 0,0.5,1 --content photo,alpha
  r "$2" --sizes 256x200 --rgba $B --q 30,60,80 --s 0,0.5,1 --content photo,alpha;;
full)
  rm -f r/mx_*
  for m in 2 1; do
    j() { n=$1; shift; queued 10 timeout 1500 bin/size_check --subsample $m "$@" > r/mx_${m}_$n 2>&1 & }
    for s in 0 0.5 1; do
      j a$s --sizes 1x1,1x2,2x1,3x3,4x4,5x5,7x7,8x8,9x9,15x15,16x16,17x17,31x31,32x32,33x33,63x63,64x64,65x65,1x65,65x1,3x130,130x3,17x100,12x20 --rgba $P --q 20,45,60,85,99 --s $s
      j b$s --sizes 127x127,128x128,129x129,40x300,300x24 --rgba $A --q 30,60,80 --s $s
      j c$s --sizes 255x255,256x256,257x257,320x200 --rgba $B --q 30,60 --s $s
      j d$s --sizes 255x255,256x256,257x257,320x200 --rgba $A --q 45,80 --s $s
      j g$s --sizes 255x255,256x256,257x257,320x200 --rgba $P --q 15,40,70,92 --s $s --content photo,alpha,hidden
    done
    j e --sizes 511x513,1024x70,70x1024 --rgba $A --q 45,75 --s 0.7 --content photo,palette,alpha,grey
    j f --sizes 1x5000,4096x1,4096x65,4090x3,9x4000 --rgba $P --q 45,75 --s 1,0.6 --content photo,palette,alpha,mask
  done; wait
  grep -h FAIL r/mx_* | sort | uniq -c | sort -rn | head -20
  for f in r/mx_*; do tail -1 "$f"; done | awk '/failures/ {e += $1; f += $3; n++} END {print n + 0 " of 34 jobs finished, " e + 0 " encodes, " f + 0 " failures"}';;
esac
