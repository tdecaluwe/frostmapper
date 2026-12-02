#!/usr/bin/env bash
# Reproducible build of the single-purpose AVIF encoder (libaom + fmavif.c -> wasm).
#
#   tools/avif-encoder/build.sh            # work dir: $BUILD_DIR (default .cache/avif-build)
#   tools/avif-encoder/build.sh native     # also build the native benchmark CLI
#
# Pinned: emsdk 4.0.10 (emscripten 4.0.10), libaom 3.15.3 (BSD-2-Clause, sha256 below).
# Outputs: dist/fmavif-full.wasm (unsplit) and, when a profile exists
# (src/fmavif.prof, made by profile_split.sh), dist/fmavif.wasm (primary).
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
B="${BUILD_DIR:-$ROOT/.cache/avif-build}"
EMSDK_VERSION=4.0.10
AOM_VERSION=3.15.3
AOM_SHA256=12c01dc731ed7b5a999e28120b45bf58a002ba3435a4ba2cfbc1e084a27c9c04
mkdir -p "$B" "$HERE/dist"
cd "$B"

if [ ! -d emsdk ]; then
  git clone --quiet https://github.com/emscripten-core/emsdk.git
fi
if [ ! -d "emsdk/upstream/emscripten" ]; then
  (cd emsdk && ./emsdk install "$EMSDK_VERSION" && ./emsdk activate "$EMSDK_VERSION")
fi
# shellcheck disable=SC1091
source emsdk/emsdk_env.sh >/dev/null 2>&1
emcc --version | head -1 | grep -q "$EMSDK_VERSION" || { echo "wrong emscripten version"; exit 1; }

if [ ! -d "libaom-$AOM_VERSION" ]; then
  curl -sfLO "https://storage.googleapis.com/aom-releases/libaom-$AOM_VERSION.tar.gz"
  echo "$AOM_SHA256  libaom-$AOM_VERSION.tar.gz" | sha256sum -c -
  tar xzf "libaom-$AOM_VERSION.tar.gz"
fi

# Encoder only: no decoder, no high bit depth, no threads, no tools/tests/docs.
# NEON intrinsics are used for SIMD: Emscripten maps them to wasm SIMD128
# (-mfpu=neon with -msimd128), so no assembly and no x86 paths are involved.
AOM_FLAGS=(
  -DCMAKE_BUILD_TYPE=Release -DAOM_TARGET_CPU=arm64 -DCONFIG_RUNTIME_CPU_DETECT=0
  -DENABLE_NEON_DOTPROD=0 -DENABLE_NEON_I8MM=0 -DENABLE_SVE=0 -DENABLE_SVE2=0
  -DCONFIG_AV1_DECODER=0 -DCONFIG_AV1_HIGHBITDEPTH=0 -DCONFIG_MULTITHREAD=0
  -DCONFIG_REALTIME_ONLY=0 -DCONFIG_QUANT_MATRIX=0 -DCONFIG_WEBM_IO=0 -DCONFIG_LIBYUV=0
  -DCONFIG_TUNE_VMAF=0 -DCONFIG_TUNE_BUTTERAUGLI=0 -DCONFIG_INSPECTION=0
  -DCONFIG_DENOISE=0 -DCONFIG_SALIENCY_MAP=0 -DCONFIG_AV1_TEMPORAL_DENOISING=0
  -DENABLE_DOCS=0 -DENABLE_EXAMPLES=0 -DENABLE_TESTS=0 -DENABLE_TOOLS=0 -DENABLE_TESTDATA=0
)
WASM_CFLAGS="-msimd128 -mfpu=neon -Oz -sSUPPORT_LONGJMP=0 -DNDEBUG"
if [ ! -f wasm/libaom.a ]; then
  emcmake cmake -S "libaom-$AOM_VERSION" -B wasm -G Ninja "${AOM_FLAGS[@]}" \
    -DCMAKE_C_FLAGS_RELEASE="$WASM_CFLAGS" -DCMAKE_CXX_FLAGS_RELEASE="$WASM_CFLAGS" >/dev/null
  ninja -C wasm aom
fi

SRC="$HERE/src"
LINK=(--no-entry -sSTANDALONE_WASM -sFILESYSTEM=0 -sALLOW_MEMORY_GROWTH=1 -sINITIAL_MEMORY=16MB -sSTACK_SIZE=1MB
      -sEXPORTED_FUNCTIONS=_fm_alloc,_fm_dealloc,_fm_encode,_fm_result,_fm_release)
emcc -Oz -msimd128 -mfpu=neon -sSUPPORT_LONGJMP=0 -I "libaom-$AOM_VERSION" -I wasm \
  "$SRC/fmavif.c" "$SRC/wasm_api.c" wasm/libaom.a -o "$HERE/dist/fmavif-full.wasm" "${LINK[@]}" -Wl,-Map,"$B/fmavif-full.map"
ls -l "$HERE/dist/fmavif-full.wasm"

if [ "${1:-}" = native ]; then
  cmake -S "libaom-$AOM_VERSION" -B native -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCONFIG_AV1_DECODER=0 -DCONFIG_AV1_HIGHBITDEPTH=0 -DCONFIG_MULTITHREAD=0 -DCONFIG_QUANT_MATRIX=0 -DCONFIG_WEBM_IO=0 \
    -DCONFIG_LIBYUV=0 -DCONFIG_TUNE_VMAF=0 -DCONFIG_DENOISE=0 -DENABLE_DOCS=0 -DENABLE_EXAMPLES=0 \
    -DENABLE_TESTS=0 -DENABLE_TOOLS=0 >/dev/null
  ninja -C native aom
  mkdir -p "$B/bin"
  gcc -O2 -I "libaom-$AOM_VERSION" -I native -o "$B/bin/fmavif-cli" "$SRC/fmavif.c" "$SRC/cli.c" native/libaom.a -lm
  echo "native CLI: $B/bin/fmavif-cli  (export FMAVIF_CLI=that path for the benchmarks)"
fi
