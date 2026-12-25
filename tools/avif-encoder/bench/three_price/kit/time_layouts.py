#!/usr/bin/env python3
"""Real WASM time of two or more encoders, over four memory layouts of each.
usage: time_layouts.py LIST BASE OTHER.. [--settings 1,.8,.5] [--qualities 20,60] [--rounds 10] [--cpus 1,3] [--rows FILE] [--tmp DIR]

LIST: lines `id path [WIDTHxHEIGHT]` of RGBA pixels, 256x256 without a size (tiles/*.txt of setup.sh); 16 tiles are enough. BASE, OTHER: tools/avif-encoder folders, which
are not changed. Each side is built with four stack sizes, which moves its data (.1 to .3 % on a quiet machine). All builds take turns on
each encode, in random order, one process per CPU. BASE always runs a second time as "control": the same code. On a shared
machine a disturbed run shows up to 2 % between them; such a run says nothing, and is marked. Repeat it.
Prints per setting: the mean over tiles and layouts of the change in time, each layout, the same for the tiles whose files have the
same size (there it is speed alone), and the change of the sums. --rows: a JSON line per encode with bytes and ms of BASE and each
OTHER (mean of the layouts). Exit code 2 when a setting was disturbed."""
import argparse, json, math, os, shutil, subprocess, tempfile
from concurrent.futures import ThreadPoolExecutor
STACKS = 1048576, 1049616, 1050672, 1052000
a = argparse.ArgumentParser(usage=__doc__); a.add_argument('list'); a.add_argument('sides', nargs='+'); a.add_argument('--settings', default='1,.8,.5'); a.add_argument('--qualities', default='20,60')
a.add_argument('--rounds', type=int, default=10); a.add_argument('--cpus', default='1,3'); a.add_argument('--rows'); a.add_argument('--tmp'); a = a.parse_args(); a.sides.insert(1, a.sides[0])
WORKER = r'''
import {readFileSync} from 'node:fs'
const {encode} = await import(process.argv[2]), {tiles, files, settings, qualities, rounds} = JSON.parse(readFileSync(process.argv[3], 'utf8'))
const X = files.map(f => new WebAssembly.Instance(new WebAssembly.Module(readFileSync(f)), {}).exports), J = []
for (const s of settings) for (const q of qualities) for (const [id, path, size] of tiles) { const [w, h] = (size ?? '256x256').split('x').map(Number); J.push({id, s, q, w, h, pixels: readFileSync(path).subarray(0, w * h * 4), ms: X.map(() => []), bytes: []}) }
let seed = 1; const random = n => (seed = seed * 48271 % 2147483647) % n
for (let r = -2; r < rounds; ++r) for (const j of J) {
  const order = X.map((_, v) => v)
  for (let k = order.length - 1; k > 0; --k) { const m = random(k + 1); [order[k], order[m]] = [order[m], order[k]] }
  for (const v of order) {
    const x = X[v], input = x.fm_alloc(j.pixels.length); new Uint8Array(x.memory.buffer, input, j.pixels.length).set(j.pixels)
    x.fm_grey_mono?.(1); x.fm_effort?.(j.s, 0)
    const start = process.hrtime.bigint(); j.bytes[v] = encode(x, input, j.w, j.h, j.q, 100, j.s); const ms = Number(process.hrtime.bigint() - start) / 1e6
    if (!(j.bytes[v] > 0)) throw new Error('encode failed')
    if (r >= 0) j.ms[v].push(ms)
    x.fm_dealloc(input); x.fm_release()
  }
}
const median = l => (l.sort((p, q) => p - q), (l[l.length >> 1] + l[l.length - 1 >> 1]) / 2)
console.log(JSON.stringify(J.map(({id, s, q, bytes, ms}) => ({id, s, q, bytes, ms: ms.map(median)}))))
'''
tmp = tempfile.mkdtemp(prefix='layouts', dir=a.tmp)
def build(job):
  side, k = job; tree = f'{tmp}/{side}_{k}'; shutil.copytree(a.sides[side] + '/tiny', tree + '/tiny'); script = tree + '/tiny/wasm_build.sh'; s = open(script).read()
  assert s.count('stack-size=1048576') == 1, 'wasm_build.sh has no stack-size=1048576'; open(script, 'w').write(s.replace('stack-size=1048576', f'stack-size={STACKS[k]}'))
  subprocess.run(['sh', tree + '/tiny/build_av1.sh'], check=True, stdout=subprocess.DEVNULL)
  subprocess.run(['sh', tree + '/tiny/build_wasm.sh', tree + '.wasm'], check=True, stdout=subprocess.DEVNULL, env={**os.environ, 'EXTRA': '-DTINY_THREE_PRICE ' + os.environ.get('EXTRA', '')}); return tree + '.wasm'
try:
  with ThreadPoolExecutor(os.cpu_count()) as e: files = list(e.map(build, [(s, k) for s in range(len(a.sides)) if s != 1 for k in range(4)])); files[4:4] = files[:4]
  # V8 shares the machine code of identical modules, which then stays warm in the caches: +.5 % for whoever has a twin. A name of its own for each.
  for i, f in enumerate(files):
    with open(f, 'rb') as m, open(f'{tmp}/{i}.wasm', 'wb') as o: o.write(m.read() + b'\0\4\3' + b'n%02d' % i)
  files = [f'{tmp}/{i}.wasm' for i in range(len(files))]
  tiles = [l.split()[:3] for l in open(a.list) if l.strip()]; cpus = a.cpus.split(','); open(tmp + '/worker.mjs', 'w').write(WORKER)
  scale = os.path.join(os.path.dirname(os.path.abspath(__file__)), '../../quality_scale.mjs')
  def run(i):
    json.dump(dict(tiles=tiles[i::len(cpus)], files=files, settings=[float(s) for s in a.settings.split(',')], qualities=[int(q) for q in a.qualities.split(',')], rounds=a.rounds), open(f'{tmp}/{i}.json', 'w'))
    return json.loads(subprocess.run(['taskset', '-c', cpus[i], 'node', tmp + '/worker.mjs', os.path.realpath(scale), f'{tmp}/{i}.json'], check=True, stdout=subprocess.PIPE).stdout)
  with ThreadPoolExecutor(len(cpus)) as e: R = [r for o in e.map(run, range(len(cpus))) for r in o]
finally: shutil.rmtree(tmp)
mean = lambda l: sum(l) / len(l) if l else math.nan
for r in R: r['side'] = [mean(r['ms'][4 * v:4 * v + 4]) for v in range(len(a.sides))]
disturbed = False
for s in sorted({r['s'] for r in R}, reverse=True):
  Q = [r for r in R if r['s'] == s]; log = lambda v, k, rows: 100 * mean([math.log(r['ms'][4 * v + k]) for r in rows]); base = mean([log(0, k, Q) for k in range(4)])
  print(f'setting {s:g}, {len(Q)} encodes. {a.sides[0]}: layouts', *['%+.2f' % (log(0, k, Q) - base) for k in range(4)])
  off = max(abs(log(1, k, Q) - log(0, k, Q)) for k in range(4)); bad = off > .4; disturbed |= bad
  if bad: print('  DISTURBED: the same code differs from itself by %.2f %%. Repeat this setting.' % off)
  for v in range(1, len(a.sides)):
    same = [r for r in Q if r['bytes'][4 * v] == r['bytes'][0]]; L = [log(v, k, Q) - base for k in range(4)]
    print('  %s: %+.2f %% (layouts %s)  same size %+.2f %% [%d]  sums %+.2f %%' % ('control' if v == 1 else a.sides[v], mean(L), ' '.join('%+.2f' % x for x in L), mean([log(v, k, same) - log(0, k, same) for k in range(4)]) if same else math.nan, len(same), 100 * (sum(r['side'][v] for r in Q) / sum(r['side'][0] for r in Q) - 1)))
if a.rows:
  with open(a.rows, 'w') as f: f.writelines(json.dumps(dict(id=r['id'], s=r['s'], q=r['q'], bytes=r['bytes'][:1] + r['bytes'][8::4], ms=[round(x, 3) for i, x in enumerate(r['side']) if i != 1])) + '\n' for r in R)
raise SystemExit(2 if disturbed else 0)
