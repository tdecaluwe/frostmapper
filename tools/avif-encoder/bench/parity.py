"""Compare wasm output (parity.mjs) with the native build of the same code, byte for byte."""
import os, sys
import common as C
from parity_presets import preset
out = sys.argv[1]
presets = {p: preset(p) for p in C.PROVIDERS}
same = bad = 0
for t in C.manifest():
  rgba = C.load_rgba(t)
  native, _ = C.native_encode(rgba, presets[t['provider']])
  wasm = open(os.path.join(out, C.tile_name(t) + '.avif'), 'rb').read()
  if native == wasm: same += 1
  else:
    bad += 1; print('DIFF', t['file'], len(native), len(wasm))
print(f'wasm == native for {same} tiles, differs for {bad}')
