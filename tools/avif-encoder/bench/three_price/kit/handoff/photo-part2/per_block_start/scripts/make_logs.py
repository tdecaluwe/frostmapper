#!/usr/bin/env python3
"""Log every palette trial. usage: make_logs.py LOG_BINARY LIST OUT [QUALITIES] [SETTING]
LIST: lines "id file.rgba [WxH]" (256x256 if no size). LOG_BINARY: see PART2.md. Default qualities 40,60,80, setting .8."""
import subprocess, sys, tempfile, os
binary, tiles, out = sys.argv[1:4]
Q = (sys.argv[4] if len(sys.argv) > 4 else '40,60,80').split(','); setting = sys.argv[5] if len(sys.argv) > 5 else '.8'
with tempfile.TemporaryDirectory() as d, open(out, 'w') as o:
  one = os.path.join(d, 'one.txt')
  for t in open(tiles):
    if not t.strip(): continue
    open(one, 'w').write(t)
    for q in Q:
      r = subprocess.run([binary, one, q, setting, '1', d], capture_output=True, text=True)
      if r.returncode: sys.exit(f'{t.split()[0]} q{q}: exit {r.returncode}')
      L = [x for x in r.stderr.splitlines() if x.startswith('TPT')]
      # The driver first encodes the tile once at quality 70 to warm its tables: keep the lines after the last change of
      # qindex. (So do not log quality 70.)
      k = len(L)
      while k and L[k - 1].split()[4] == L[-1].split()[4]: k -= 1
      o.write(''.join(f'{t.split()[0]} {q} {x[4:]}\n' for x in L[k:]))
