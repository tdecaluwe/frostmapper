#!/usr/bin/env python3
"""Compressed size of each function and table of the three-price WASM: what gzip saves when it is left out.
usage: size_table.py [AVIF_ENCODER_DIR] [--top 60] [--rows FILE]

A function's body is replaced by a trap, a table's bytes by zeros, in the finished module, and all of it compressed again. Shares
overlap (repeated code costs little), so they do not add up. `raw` is the size before compression."""
import argparse, os, re, shutil, subprocess, sys, tempfile, zlib
from concurrent.futures import ProcessPoolExecutor
a = argparse.ArgumentParser(usage=__doc__); a.add_argument('dir', nargs='?', default=os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../..'))
a.add_argument('--top', type=int, default=60); a.add_argument('--rows'); a = a.parse_args()
def uleb(b, i):
  v = s = 0
  while True:
    v |= (b[i] & 127) << s; s += 7; i += 1
    if b[i - 1] < 128: return v, i
def enc(v):
  o = bytearray()
  while True:
    o.append(v & 127 | (128 if v > 127 else 0)); v >>= 7
    if not v: return bytes(o)
def gz(b): c = zlib.compressobj(9, 8, 31, 8); return len(c.compress(b) + c.flush())   # the gzip program is up to 1.2 KB off, at random
def sections(b):
  i = 8
  while i < len(b):
    n, j = uleb(b, i + 1); yield b[i], i, j, j + n; i = j + n
def bodies(b, lo):
  n, i = uleb(b, lo); out = []
  for _ in range(n): size, j = uleb(b, i); out.append((i, j, j + size)); i = j + size
  return out
with tempfile.TemporaryDirectory() as tmp:
  shutil.copytree(os.path.join(a.dir, 'tiny'), tmp + '/tiny'); script = tmp + '/tiny/wasm_build.sh'; text = open(script).read()
  env = {**os.environ, 'EXTRA': '-DTINY_THREE_PRICE ' + os.environ.get('EXTRA', '')}
  def build(name, flags):
    open(script, 'w').write(text.replace('--strip-all --compress-relocations', flags)); subprocess.run(['sh', tmp + '/tiny/build_wasm.sh', tmp + name], check=True, stdout=subprocess.DEVNULL, env=env); return open(tmp + name, 'rb').read()
  plain = build('/plain.wasm', '--strip-all --compress-relocations'); named = build('/named.wasm', f'--strip-debug -Map={tmp}/map'); layout = open(tmp + '/map').read()
names, imports = {}, 0
for kind, start, lo, hi in sections(named):
  if kind == 0:
    n, i = uleb(named, lo)
    if named[i:i + n] != b'name': continue
    i += n
    while i < hi:
      sub = named[i]; n, i = uleb(named, i + 1); end = i + n
      if sub == 1:
        count, i = uleb(named, i)
        for _ in range(count): at, i = uleb(named, i); n, i = uleb(named, i); names[at] = named[i:i + n].decode(); i += n
      i = end
code = next(s for s in sections(plain) if s[0] == 10); data = next(s for s in sections(plain) if s[0] == 11); whole = gz(plain)
def rebuilt(section, body): return plain[:section[1]] + bytes([section[0]]) + enc(len(body)) + body + plain[section[3]:]
def without_function(f):
  first, lo, hi = f; body = plain[code[2]:first] + b'\x03\x00\x00\x0b' + plain[hi:code[3]]
  return whole - gz(rebuilt(code, body))
# data segments: address -> place in the file
segments = []; n, i = uleb(plain, data[2])
for _ in range(n):
  flag, i = uleb(plain, i); assert flag == 0 and plain[i] == 0x41; v = s = 0; i += 1
  while True:
    c = plain[i]; i += 1; v |= (c & 127) << s; s += 7
    if c < 128: break
  assert plain[i] == 0x0b; size, i = uleb(plain, i + 1); segments.append((v, size, i)); i += size
def without_table(t):
  b = bytearray(plain); found = 0
  for at, size, place in segments:
    lo, hi = max(at, t[0]), min(at + size, t[0] + t[1])
    if lo < hi: b[place + lo - at:place + hi - at] = bytes(hi - lo); found += hi - lo
  return whole - gz(bytes(b)), found
tables = {}
for line in layout.splitlines():
  m = re.match(r'\s*([0-9a-f]+)\s+([0-9a-f-]+)\s+([0-9a-f]+)\s+(\S.*)$', line)
  if m and m[1] != '-' and '(' not in m[4][:1]:
    at, size, name = int(m[1], 16), int(m[3], 16), m[4].strip()
    if any(at < s + n and at + size > s for s, n, _ in segments) and not name.startswith('.') and '.o:' not in name and 'lto.tmp' not in name and size: tables[name] = (at, size)
functions = bodies(plain, code[2])
demangle = dict(zip(names.values(), subprocess.run(['c++filt', *names.values()], capture_output=True, text=True).stdout.split('\n'))) if shutil.which('c++filt') else {}
with ProcessPoolExecutor() as pool:
  saved = list(pool.map(without_function, functions, chunksize=4)); zeroed = list(pool.map(without_table, tables.values(), chunksize=4))
rows = [(s, f[2] - f[1], 'code', demangle.get(names.get(k + imports), names.get(k + imports, f'#{k}'))) for k, (f, s) in enumerate(zip(functions, saved))]
rows += [(s, found, 'table', name) for name, (s, found) in zip(tables, zeroed) if found]
rows.sort(key=lambda r: -r[0])
print(f'whole: {whole} bytes gzip, code {code[3] - code[2]} raw, {len(functions)} functions; data {data[3] - data[2]} raw')
for s, raw, kind, name in rows[:a.top]: print(f'{s:6d} {raw:7d} {kind:5s} {name[:110]}')
if a.rows: open(a.rows, 'w').writelines(f'{s}\t{raw}\t{kind}\t{name}\n' for s, raw, kind, name in rows)
