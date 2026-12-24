#!/bin/sh
# usage: setup.sh WORK_DIR   prepares a fresh machine: tools, tiles, a bench of this checkout, and a short test run
set -e; K=$(cd "$(dirname "$0")" && pwd); W=$1; mkdir -p "$W/tiles" "$W/bq" "$W/tmp"
need=""; command -v clang++ >/dev/null || need="$need clang"; command -v wasm-ld >/dev/null || need="$need lld"; command -v valgrind >/dev/null || need="$need valgrind"
[ -z "$need" ] || { apt-get update -qq || true; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $need >/dev/null; }
python3 -c 'import numpy, PIL' 2>/dev/null || pip install -q numpy pillow
python3 -c 'from PIL import features; assert features.check("avif")' 2>/dev/null || pip install -q -U pillow
python3 "$K/get_tiles.py" "$W/tiles" &
sh "$K/bench.sh" "$K/../../../tiny/src" "$W/tip"; wait
head -3 "$W/tiles/quick.txt" > "$W/tiles/three.txt"
BQ_HOME="$W/bq" python3 "$K/../bq.py" run "$W/tip" "$W/tiles/three.txt" 60 1 "$W/test.j" --env TP_WITH_EFFORT=1 --who setup
cat "$W/test.j"; echo "ready: export BQ_HOME=$W/bq"
