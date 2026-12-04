#!/usr/bin/env python3
"""Checks for the encode log (LOGGING.md):

1. dist identity: rebuilding the three tiers from the current source with build_wasm.sh's default flags gives the
   committed dist/*.wasm byte for byte (the stats hook and per-tool switches are compiled out).
2. stats build = shipped output: the STATS=1 build of each tier, with no settings, writes the same AVIF bytes as the
   plain build of the same flags (for OPT -O2 and -O2 -flto).
3. no config leak: in one logenc.mjs process, configs A, B0..B3, A, B3..B0, A interleaved (B1-B3 set the same parameter
   names and share one reconfigured instance; A and B0 have their own) give the same bytes as a fresh process running
   only that config; for the best tier (no per-encode tiny_effort) and the balanced tier. The work counters (fm_work) are
   compared too: same counts on every re-encode, in shared instances and fresh processes.
4. (demonstration) reconfiguring ONE instance A -> B -> A does leak when B sets a parameter A leaves at its default
   (tiny_effort does not reset photo / ief / iefc): the reason logrun.py never reconfigures an instance.

    python3 test_logleak.py [--tiles 6]
"""
import argparse, json, os, subprocess, sys, tempfile
import numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import common as C, logdb as L, logrun as R

TINY = os.path.join(HERE, '..', 'tiny'); DIST = os.path.join(HERE, '..', 'dist')
DIST_NAMES = {'best': 'tiny.wasm', 'bal': 'tiny-bal.wasm', 'fast': 'tiny-fast.wasm'}


def build(out, tier, stats=False, opt=None):
  env = dict(os.environ, EXTRA=L.TIERS[tier][1]); env.pop('STATS', None); env.pop('OPT', None)
  if stats: env['STATS'] = '1'
  if opt: env['OPT'] = opt
  subprocess.run(['sh', os.path.join(TINY, 'build_wasm.sh'), out], check=True, env=env, capture_output=True)
  return out


def encode_all(worker_jobs, tiles, qs, order, work=False):
  """worker_jobs: {key: (wasm, settings)}; order: list of keys per (tile, q) step. Returns {(key, tile, q): [sha]}
  (work=True: sha + the work counters)."""
  w = R.NodeWorker(); out = {}
  try:
    for k, (p, s) in worker_jobs.items(): w.call(cmd='add', key=k, wasm=p, settings=s)
    for ti, rp in enumerate(tiles):
      w.call(cmd='tile', rgba=rp)
      for q in qs:
        for k in order:
          r = w.call(cmd='enc', key=k, q=q, aq=100, out=None)
          out.setdefault((k, ti, q), []).append(r['sha'] + (':' + ','.join(map(str, r['work'])) if work else ''))
  finally: w.close()
  return out


def main():
  ap = argparse.ArgumentParser(); ap.add_argument('--tiles', type=int, default=6); a = ap.parse_args()
  ok = True; d = tempfile.mkdtemp(prefix='logleak-')
  subprocess.run(['sh', os.path.join(TINY, 'build_av1.sh')], check=True)
  # 1. dist identity
  for t, n in DIST_NAMES.items():
    same = open(build(os.path.join(d, n), t), 'rb').read() == open(os.path.join(DIST, n), 'rb').read()
    print(f'[1] dist {n}: {"byte-identical" if same else "DIFFERS"}'); ok &= same
  # tiles: map, photo, greyscale, alpha
  man = C.manifest(); want = ['kartverket', 'swisstopo', 'ign-shade', 'ngi', 'otm', 'ch-aerial', 'kv-grey', 'bas']
  tiles = []
  for p in want[:a.tiles]:
    lst = [t for t in man if t['provider'] == p and t['terrain'] != 'edge'] or [t for t in man if t['provider'] == p]
    rp = os.path.join(d, p + '.rgba'); np.asarray(C.load_rgba(lst[len(lst) // 3])).tofile(rp); tiles.append(rp)
  alpha = next(t for t in man if t['provider'] == 'kartverket' and t['terrain'] == 'edge' and C.load_rgba(t)[..., 3].min() < 255)
  rp = os.path.join(d, 'alpha.rgba'); np.asarray(C.load_rgba(alpha)).tofile(rp); tiles.append(rp)
  qs = [55, 75, 85]
  # 2. stats build = plain build
  for opt in ('-O2', '-O2 -flto'):
    for t in DIST_NAMES:
      plain = build(os.path.join(d, f'p-{t}.wasm'), t, opt=opt); st = build(os.path.join(d, f's-{t}.wasm'), t, True, opt)
      r = encode_all({'plain': (plain, ''), 'stats': (st, '')}, tiles, qs, ['plain', 'stats'])
      same = all(r[('plain', ti, q)] == r[('stats', ti, q)] for ti in range(len(tiles)) for q in qs)
      print(f'[2] {opt} {t}: stats build vs plain build, {len(tiles)} tiles x {len(qs)} q: {"identical" if same else "DIFFERENT"}'); ok &= same
  # 3. no leak across instances (A, B, A interleaved) and vs fresh processes
  for tier in ('best', 'bal'):   # best: no per-encode tiny_effort, so a shared instance relies on every name being overwritten
    st = build(os.path.join(d, f's-{tier}.wasm'), tier, True, L.OPT)
    cfgA = ''; cfgs = [('photo=1,ief=1,iefc=5', 'photo / ief / iefc'), (L.canon_settings(R.tool_settings(R.baselines(tier)['photo']))[0], 'photo baseline'),
                       (L.canon_settings(R.tool_settings((0, 1, 0, 1, 0, 1, 1, 0)))[0], 'mixed tool vector'), (L.canon_settings(R.tool_settings(R.baselines(tier)['map']))[0], 'map baseline')]
    jobs = {'A1': (st, cfgA), 'A2': (st, cfgA)}; order = ['A1']
    for i, (c, _) in enumerate(cfgs): jobs[f'B{i}'] = (st, c); order.append(f'B{i}')
    order += ['A2'] + order[::-1]
    r = encode_all(jobs, tiles, qs, order, work=True)
    fresh = {k: encode_all({k: v}, tiles, qs, [k], work=True) for k, v in jobs.items() if k != 'A2'}
    cells = [(ti, q) for ti in range(len(tiles)) for q in qs]
    sameA = all(len(set(r[('A1', ti, q)] + r[('A2', ti, q)] + fresh['A1'][('A1', ti, q)])) == 1 for ti, q in cells)
    print(f'[3] {tier}: A=defaults, A,B0..B3,A,B3..B0,A interleaved (B1-B3 share one reconfigured instance): A == fresh process: {"yes" if sameA else "NO (LEAK)"}'); ok &= sameA
    for i, (c, label) in enumerate(cfgs):
      k = f'B{i}'; same = all(len(set(r[(k, ti, q)] + fresh[k][(k, ti, q)])) == 1 for ti, q in cells)
      differs = sum(r[('A1', ti, q)][0] != r[(k, ti, q)][0] for ti, q in cells)
      print(f'[3] {tier}: B{i}={label}: interleaved == fresh process: {"yes" if same else "NO (LEAK)"}  (differs from A on {differs}/{len(cells)})'); ok &= same
  # 4. demonstration: reconfigure one instance
  js = r"""
import fs from 'fs'
const [wasm, rgba, ...cfgs] = process.argv.slice(2)
const x = new WebAssembly.Instance(new WebAssembly.Module(fs.readFileSync(wasm)), {}).exports
const tile = fs.readFileSync(rgba); const out = []
for (const c of cfgs) {
  const s = new TextEncoder().encode((c === '-' ? '' : c) + '\0'); new Uint8Array(x.memory.buffer, x.fm_config_buf(), s.length).set(s); x.fm_config()
  const p = x.fm_alloc(tile.length); new Uint8Array(x.memory.buffer, p, tile.length).set(tile)
  const n = x.fm_encode(p, 256, 256, 75, 100); out.push(n); x.fm_release()
}
console.log(JSON.stringify(out))"""
  jp = os.path.join(d, 'reconf.mjs'); open(jp, 'w').write(js)
  sizes = json.loads(subprocess.run(['node', jp, st, tiles[0], '-', 'photo=1,ief=1', '-'], capture_output=True, text=True, check=True).stdout)
  print(f'[4] one instance reconfigured A -> B -> A (expected to leak): sizes {sizes} -> {"leaks, as documented" if sizes[0] != sizes[2] else "no leak on this tile"}')
  print('ALL OK' if ok else 'FAILED'); sys.exit(0 if ok else 1)


if __name__ == '__main__':
  main()
