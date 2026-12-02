#!/usr/bin/env python3
"""Zero initialised libaom tables that the shipped presets never read.

    python3 zero_data.py map.txt in.wasm out.wasm obj.c.o[:symbol] ...   (or @list.txt)

map.txt is the wasm-ld link map (-Wl,-Map); symbols are located by link address inside the
final module's active data segments (file offsets in the map predate wasm-opt). Zeroed data
gzips to almost nothing and the code that would read it is unchanged. Safe failure mode: a
table that is read makes the encoder take slightly different (still valid) decisions, so
bench/parity must show byte-identical output before a group is accepted.
"""
import re, sys

def uleb(d, i):
  v = s = 0
  while True:
    b = d[i]; i += 1; v |= (b & 0x7f) << s; s += 7
    if b < 0x80: return v, i

def sleb(d, i):
  v = s = 0
  while True:
    b = d[i]; i += 1; v |= (b & 0x7f) << s; s += 7
    if b < 0x80:
      if b & 0x40: v -= 1 << s
      return v, i

def segments(d):
  """[(vma, file_offset, size)] of active data segments."""
  i = 8
  while i < len(d):
    sid = d[i]; n, j = uleb(d, i + 1)
    if sid == 11:
      cnt, k = uleb(d, j); out = []
      for _ in range(cnt):
        flag, k = uleb(d, k)
        assert flag == 0, 'only active segments on memory 0 are supported'
        assert d[k] == 0x41, 'expected i32.const offset'
        vma, k = sleb(d, k + 1); assert d[k] == 0x0b; k += 1
        size, k = uleb(d, k); out.append((vma, k, size)); k += size
      return out
    i = j + n
  raise SystemExit('no data section')

mp, src, dst, *groups = sys.argv[1:]
groups = [l for g in groups for l in (open(g[1:]).read().split('\n') if g.startswith('@') else [g])
          if l.strip() and not l.startswith('#')]
want = [g.split(':', 1) + [None] for g in groups]
data = bytearray(open(src, 'rb').read())
segs = segments(data)
total = missed = 0
for line in open(mp):
  m = re.match(r'\s+([0-9a-f]+)\s+[0-9a-f]+\s+([0-9a-f]+)\s+\S+\(([^)]+)\):\(\.(rodata|data)\.([^)]+)\)', line)
  if not m: continue
  vma, size, obj, sym = int(m[1], 16), int(m[2], 16), m[3], m[5]
  if not any(obj == w[0] and (w[1] is None or w[1] == sym) for w in want): continue
  for sv, so, ss in segs:
    if sv <= vma and vma + size <= sv + ss:
      o = so + vma - sv; data[o:o + size] = bytes(size); total += size; break
  else: missed += 1
open(dst, 'wb').write(data)
print(f'zeroed {total} bytes ({missed} symbols not in an active segment)')
