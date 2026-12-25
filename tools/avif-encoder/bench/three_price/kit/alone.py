#!/usr/bin/env python3
"""Whether a file, or the work it takes, depends on the picture coded before it in the same process. It must not.

  alone.py BENCH TILES [--q 10,30,60,90] [--s 1,.8,.5,0] [--subsample 444,420]

BENCH from kit/bench.sh, TILES a list like all.txt. Codes every tile in a process of its own and all of them in a row (four rows, one per
core), and compares files and counted work. The work differs first: a stale value can cost a trial without changing the file.
Exit code 1 if anything differs. 91 tiles, two qualities, one setting and mode: some seconds. Heavy: run it through `bq.py exec`."""
import concurrent.futures, json, os, subprocess, sys, tempfile

def option(args, name, value):
  if name in args: i = args.index(name); value = args[i + 1]; del args[i:i + 2]
  return value
def encode(bench, lines, q, s, mode):
  with tempfile.TemporaryDirectory() as d:
    with open(d + '/list', 'w') as f: f.writelines(lines)
    env = {k: v for k, v in os.environ.items() if not k.startswith('TP_')}
    r = subprocess.run([bench, d + '/list', q, s, '1', d], env={**env, 'TP_SUBSAMPLE': mode, 'TP_WITH_EFFORT': s}, capture_output=True, text=True, stdin=subprocess.DEVNULL)
    if r.returncode: sys.exit(r.stderr[-500:])
    out = {}
    for o in map(json.loads, (l for l in r.stdout.splitlines() if l[:1] == '{')):
      with open(o['file'], 'rb') as f: out[o['id'], o['q']] = f.read(), o['work']
    return out

def main():
  args = sys.argv[1:]; qs, speeds, modes = option(args, '--q', '10,30,60,90'), option(args, '--s', '1,.8,.5,0'), option(args, '--subsample', '444,420')
  if len(args) != 2: sys.exit(__doc__)
  bench = os.path.abspath(args[0]); lines = [l if l.endswith('\n') else l + '\n' for l in open(args[1]) if l.strip()]; row = (len(lines) + 3) // 4; bad = 0
  with concurrent.futures.ThreadPoolExecutor(4) as pool:
    for mode in modes.split(','):
      for s in speeds.split(','):
        alone, rows = {}, {}
        for part in pool.map(lambda l: encode(bench, [l], qs, s, mode), lines): alone.update(part)
        for part in pool.map(lambda i: encode(bench, lines[i:i + row], qs, s, mode), range(0, len(lines), row)): rows.update(part)
        differ = [k for k in alone if alone[k] != rows.get(k)]; bad += len(differ)
        print(f'{mode} s{s}: {len(alone)} encodes, {len(differ)} depend on what came before')
        for k in differ[:5]: print(f'  {k[0]} q{k[1]:g}: {len(alone[k][0])} bytes, work {alone[k][1]} alone; {len(rows[k][0])}, {rows[k][1]} in a row' + ('' if alone[k][0] != rows[k][0] else ', same file'))
  sys.exit(bool(bad))
if __name__ == '__main__': main()
