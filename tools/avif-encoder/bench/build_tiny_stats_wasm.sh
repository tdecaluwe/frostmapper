#!/bin/sh
# Build the standalone Tiny statistics benchmark program.
# usage: bench/build_tiny_stats_wasm.sh out.wasm
set -e
if [ "$#" -ne 1 ]; then
  echo "usage: $0 out.wasm" >&2
  exit 2
fi
case "$1" in
  /*) output=$1 ;;
  *) output=$PWD/$1 ;;
esac
cd "$(dirname "$0")/../tiny"
exec sh wasm_build.sh stats "$output"
