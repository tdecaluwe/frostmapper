#!/usr/bin/env python3
"""Per-symbol trial behind src/lean-tables.txt.

    python3 lean_trial.py WORKDIR

WORKDIR holds qm0.wasm (a full build) and qm0.map (its -Wl,-Map link map). Every initialised libaom
table >= 256 B is zeroed on its own (zero_data.py) and the module's output is compared with the
unmodified one on a 1-in-14 sample of the corpus (compare_modules.mjs, provider presets). Writes
WORKDIR/trial.json {ok, bad}. The shipped list is then chosen by hand from `ok`: encoder-decision
tables only, never entropy/scan tables (see README).
"""
import json, os, re, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
O = sys.argv[1]
H = os.path.dirname(os.path.abspath(__file__))
syms = []
for l in open(f'{O}/qm0.map'):
  m = re.match(r'\s+([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+\S+\(([^)]+)\):\(\.(rodata|data)\.([^)]+)\)', l)
  if m and int(m[2], 16) >= 256: syms.append(f'{m[3]}:{m[5]}')
os.makedirs(f'{O}/trial', exist_ok=True)

def trial(ic):
  i, c = ic; t = f'{O}/trial/{i}.wasm'
  r = subprocess.run(['python3', f'{H}/zero_data.py', f'{O}/qm0.map', f'{O}/qm0.wasm', t, c], capture_output=True, text=True).stdout
  n = int(r.split()[1])
  if n == 0: os.remove(t); return (c, 0, None)
  out = subprocess.run(['node', f'{H}/compare_modules.mjs', f'{O}/qm0.wasm', t, '14'], capture_output=True, text=True,
                       env=dict(os.environ, CLEAN='0')).stdout
  os.remove(t)
  return (c, n, 'different 0' in out)

with ThreadPoolExecutor(os.cpu_count()) as ex: res = list(ex.map(trial, enumerate(syms)))
json.dump(dict(ok=[(c, n) for c, n, p in res if p], bad=[(c, n) for c, n, p in res if p is False]), open(f'{O}/trial.json', 'w'))
print('zeroable', sum(1 for *_, p in res if p), 'needed', sum(1 for *_, p in res if p is False))
