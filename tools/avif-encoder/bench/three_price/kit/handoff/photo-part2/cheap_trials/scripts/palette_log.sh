#!/bin/sh
# Logs every palette trial that is bought. usage: palette_log.sh BIN TILES OUT [qualities] [settings]
# BIN: bench_driver.cpp built from a tree with palette_log.patch, with -DTINY_THREE_PRICE -include stdio.h
# TILES: lines "id path.rgba [WxH]". WORK: folder for temporary files (default: a new one). One process per encode, because the
# driver warms up on the first tile: its first encode appears twice in the log.
set -e
bin=$(realpath "$1"); tiles=$2; out=$3; qs=${4:-40 60 80}; ss=${5:-1 .75}
work=${WORK:-$(mktemp -d)}; mkdir -p "$work/files"; : > "$out"
while read -r id rest; do for q in $qs; do for s in $ss; do
  echo "$id $rest" > "$work/list"; echo "T $id $q $s" >> "$out"
  TP_WITH_EFFORT=$s "$bin" "$work/list" $q $s 1 "$work/files" 100 2>&1 >/dev/null | awk '/^PAL/' >> "$out" || true
done; done; done < "$tiles"
