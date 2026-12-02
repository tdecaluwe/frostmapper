#!/usr/bin/env python3
"""Find the functions the lean module can replace by no-ops with byte-identical output.

    python3 stub_search.py WORKDIR

WORKDIR needs: n.lean.wasm (named module, tables already zeroed), n.prof (execution profile of it),
n.prim.wasm (its split primary with names, for the list of executed functions), libaom.a path in LIBAOM,
ref.json (stub_check.mjs make). Trials run the whole corpus (a stride-8 sample missed a rare path).
Excluded by file: bitstream writing, entropy coder/tables, token coding, public API (never stubbed on
the strength of a corpus alone). Writes WORKDIR/stubs.lst.
"""
import os, re, subprocess, sys, itertools
from concurrent.futures import ThreadPoolExecutor
import wasm_sizes as W
O = sys.argv[1]; LIBAOM = os.environ['LIBAOM']
H = os.path.dirname(os.path.abspath(__file__))
FEAT = ['--enable-simd', '--enable-bulk-memory', '--enable-nontrapping-float-to-int', '--enable-sign-ext', '--enable-mutable-globals']
SPLIT = os.environ.get('WASM_SPLIT', 'wasm-split')
EXCLUDE = re.compile(r'bitstream|entropy|entenc|bitwriter|binary_codes|encodetxb|cx_iface|odintrin|av1_cx|aom_dsp_rtcd|txfm')

owner, cur = {}, None
for line in subprocess.run(['llvm-nm', '--defined-only', LIBAOM], capture_output=True, text=True).stdout.splitlines():
  if line.endswith(':') and '.o' in line: cur = line[:-1].replace('.c.o', '.c'); continue
  p = line.split()
  if len(p) == 3 and cur: owner.setdefault(p[2], cur)
_, _, funcs = W.analyse(f'{O}/n.prim.wasm')
by_file = {}
for n, s, z in funcs:
  f = owner.get(n)
  if f and not EXCLUDE.search(f): by_file.setdefault(f, []).append((n, z))
print(sum(len(v) for v in by_file.values()), 'candidate functions in', len(by_file), 'files', flush=True)

counter = itertools.count()
def test(names):
  if not names: return True
  i = next(counter); lst, prim = f'{O}/t{i}.lst', f'{O}/t{i}.wasm'
  open(lst, 'w').write('\n'.join(names) + '\n')
  try:
    subprocess.run([SPLIT, '--split', f'{O}/n.lean.wasm', f'--profile={O}/n.prof', f'--split-funcs=@{lst}', '-o1', prim,
                    '-o2', f'{O}/t{i}.sec.wasm', '--placeholdermap', *FEAT, '-g'], check=True, capture_output=True)
    r = subprocess.run(['node', f'{H}/stub_check.mjs', 'check', prim, f'{O}/ref.json', prim + '.placeholders', lst, '1'],
                       capture_output=True, text=True)
    return r.returncode == 0
  finally:
    for x in (lst, prim, prim + '.placeholders', f'{O}/t{i}.sec.wasm'):
      if os.path.exists(x): os.remove(x)

def maximal(base, names):
  """largest subset of names that passes together with `base` (greedy bisection)."""
  if not names: return []
  if test(base + names): return list(names)
  if len(names) == 1: return []
  h = len(names) // 2
  a = maximal(base, names[:h])
  b = maximal(base + a, names[h:])
  return a + b

with ThreadPoolExecutor(os.cpu_count()) as ex:
  per_file = dict(zip(by_file, ex.map(lambda f: maximal([], [n for n, _ in by_file[f]]), by_file)))
for f, ok in sorted(per_file.items(), key=lambda kv: -len(kv[1])):
  print(f'{f:28s} {len(ok):3d}/{len(by_file[f]):3d} stubbable alone', flush=True)
acc = []
for f in per_file:                      # interactions: add files one by one, shrinking on failure
  acc += maximal(acc, per_file[f])
gz = {n: z for v in by_file.values() for n, z in v}
open(f'{O}/stubs.lst', 'w').write('\n'.join(acc) + '\n')
print('stubs', len(acc), 'functions,', sum(gz[n] for n in acc), 'bytes gz of function bodies', flush=True)
