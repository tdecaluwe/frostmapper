#!/usr/bin/env python3
"""Size breakdown of a .wasm built with --profiling-funcs (function names kept).

  python3 wasm_sizes.py module.wasm [libaom.a] [--top N]

Prints section sizes, the largest functions, and (with libaom.a) code size
grouped by the source file that defines each function.
"""
import collections, re, subprocess, sys, zlib

def uleb(d, i):
  v = s = 0
  while True:
    b = d[i]; i += 1; v |= (b & 0x7f) << s; s += 7
    if b < 0x80: return v, i

def sections(d):
  i = 8
  while i < len(d):
    sid = d[i]; n, j = uleb(d, i + 1)
    yield sid, d[j:j + n]
    i = j + n

def analyse(path):
  d = open(path, 'rb').read()
  names, bodies, nimports, secs, data_bytes = {}, [], 0, collections.Counter(), 0
  for sid, body in sections(d):
    if sid == 0:
      nl, k = uleb(body, 0); nm = body[k:k + nl].decode(); secs['custom:' + nm] += len(body)
      if nm == 'name':
        k += nl
        while k < len(body):
          sub = body[k]; sz, k = uleb(body, k + 1); end = k + sz
          if sub == 1:
            cnt, k = uleb(body, k)
            for _ in range(cnt):
              idx, k = uleb(body, k); ln, k = uleb(body, k); names[idx] = body[k:k + ln].decode(); k += ln
          k = end
      continue
    secs[{1: 'type', 2: 'import', 3: 'function', 4: 'table', 5: 'memory', 6: 'global', 7: 'export',
          9: 'elem', 10: 'code', 11: 'data', 12: 'datacount'}.get(sid, str(sid))] += len(body)
    if sid == 2:
      cnt, k = uleb(body, 0)
      for _ in range(cnt):
        for _ in range(2):
          ln, k = uleb(body, k); k += ln
        kind = body[k]; k += 1
        if kind == 0: nimports += 1; _, k = uleb(body, k)
        elif kind == 1: k += 1; f, k = uleb(body, k); _, k = uleb(body, k); k = (uleb(body, k)[1] if f & 1 else k)
        elif kind == 2: f, k = uleb(body, k); _, k = uleb(body, k); k = (uleb(body, k)[1] if f & 1 else k)
        elif kind == 3: k += 2
    if sid == 10:
      cnt, k = uleb(body, 0)
      for idx in range(cnt):
        sz, k2 = uleb(body, k); bodies.append((nimports + idx, body[k2:k2 + sz])); k = k2 + sz
  funcs = [(names.get(i, f'f{i}'), len(b), len(zlib.compress(b, 9))) for i, b in bodies]
  return d, secs, funcs

if __name__ == '__main__':
  args = [a for a in sys.argv[1:] if not a.startswith('--')]
  top = 25
  d, secs, funcs = analyse(args[0])
  print(f'{args[0]}: {len(d)} bytes, gzip -9 {len(zlib.compress(d, 9))}')
  for k, v in secs.most_common(): print(f'  {k:24s} {v:9d}')
  funcs.sort(key=lambda f: -f[1])
  print(f'functions: {len(funcs)}, code {sum(f[1] for f in funcs)}')
  for n, s, z in funcs[:top]: print(f'  {s:8d} {z:7d}z  {n}')
  if len(args) > 1:
    owner = {}
    cur = None
    for line in subprocess.run(['llvm-nm', '--defined-only', args[1]], capture_output=True, text=True).stdout.splitlines():
      if line.endswith(':') and '.o' in line: cur = line[:-1].replace('.c.o', '.c'); continue
      p = line.split()
      if len(p) == 3 and cur: owner.setdefault(p[2], cur)
    by = collections.Counter()
    for n, s, z in funcs: by[owner.get(n, '(other: libc/glue)')] += s
    print('code by source file:')
    for k, v in by.most_common(top): print(f'  {v:8d}  {k}')
    groups = collections.Counter()
    for n, s, z in funcs:
      o = owner.get(n, '')
      g = 'neon' if '_neon' in o else ('encoder' if 'encoder' in o else ('common' if o else 'other'))
      groups[g] += s
    print('groups:', dict(groups))
