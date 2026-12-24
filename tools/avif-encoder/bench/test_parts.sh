#!/bin/sh
# Build the encoder in two parts and check it: the split, Node, Chromium (playwright), and a decoder (Pillow) on the first part's files.
set -eu
here=$(cd "$(dirname "$0")" && pwd); t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; mkdir "$t/files"
sh "$here/../tiny/build_parts.sh" "$t" & a=$!
EXTRA=-DTINY_THREE_PRICE sh "$here/../tiny/build_wasm.sh" "$t/single.wasm" >/dev/null & b=$!
OPT="-O1 -flto" sh "$here/../tiny/build_parts.sh" "$t/other" >/dev/null & c=$!
EXTRA="-DTINY_THREE_PRICE -DTINY_PARTS=1" LINK=--emit-relocs sh "$here/../tiny/build_wasm.sh" "$t/linked.wasm" >/dev/null & d=$!
for p in $a $b $c $d; do wait $p; done
set -- "$t/tiny-first.wasm" "$t/tiny-later.wasm" "$t/single.wasm"
python3 "$here/test_split.py" "$t/linked.wasm" & a=$!
node "$here/test_parts_browser.cjs" "$@" & b=$!
node "$here/test_parts.mjs" "$@" "$t/other/tiny-first.wasm" "$t/files" && python3 - "$t/files" <<'PY' & c=$!
import glob, sys, numpy as np
from PIL import Image
files = sorted(glob.glob(sys.argv[1] + '/*.avif')); worst = 99
for f in files:
  a = np.asarray(Image.open(f).convert('RGBA')); b = np.fromfile(f[:-4] + 'rgba', np.uint8).reshape(a.shape)
  if '_lossless' in f: assert (a == b).all(), f
  else:
    if '_alpha' not in f: assert (a[..., 3] == b[..., 3]).all(), f
    seen = b[..., 3] > 0   # colour under transparent pixels is free
    if seen.any(): worst = min(worst, 10 * np.log10(65025 / max(1e-9, ((a[seen][:, :3].astype(float) - b[seen][:, :3]) ** 2).mean())))
assert files and worst > 28, worst
print(f'the first part alone: {len(files)} files decoded, lossless and transparency exact, lossy at least {worst:.1f} dB')
PY
for p in $a $b $c; do wait $p; done
