#!/usr/bin/env python3
"""Check the public Tiny ABI and standalone benchmark settings isolation."""
import argparse
import os
from pathlib import Path
import subprocess
import tempfile

import numpy as np
from PIL import Image
from logrun import NodeWorker

HERE = Path(__file__).resolve().parent
TINY = HERE.parent / 'tiny'


def build(directory, wide, stats=False):
  out = directory / f'{"stats" if stats else "public"}-{wide}.wasm'
  script = HERE / 'build_tiny_stats_wasm.sh' if stats else TINY / 'build_wasm.sh'
  subprocess.run(['sh', script, out], env=dict(os.environ, WIDE=str(wide)), check=True)
  return str(out)


def encode_all(wasm, settings, tiles, speeds, order, stats):
  worker = NodeWorker()
  results = {}
  try:
    for key in set(order):
      for speed in speeds:
        worker.call(cmd='add', key=f'{key}/{speed}', wasm=wasm, settings=settings[key], speed=speed)
    for tile in tiles:
      worker.call(cmd='tile', rgba=tile)
      for speed in speeds:
        for quality in (65, 75, 100):
          for key in order:
            result = worker.call(cmd='enc', key=f'{key}/{speed}', q=quality, aq=100)
            value = (result['sha'], result['work']) if stats else result['sha']
            prior = results.setdefault((key, tile, speed, quality), value)
            assert prior == value, (key, tile, speed, quality)
  finally:
    worker.close()
  return results


def main():
  ap = argparse.ArgumentParser()
  ap.add_argument('--tiles', type=int, choices=range(1, 4), default=3)
  args = ap.parse_args()
  with tempfile.TemporaryDirectory(prefix='tiny-logleak-') as name:
    directory = Path(name)
    y, x = np.indices((256, 256))
    fixtures = [
      (x // 32 * 32, y // 32 * 32, (x + y) // 32 * 16, np.full_like(x, 255)),
      (x, y, (x + y) % 256, np.full_like(x, 255)),
      ((x * 7) % 256, y // 16 * 16, (x + y) % 256, (x + y) % 256),
    ]
    tiles = []
    for i, rgba in enumerate(fixtures[:args.tiles]):
      path = directory / f'{i}.rgba'
      np.stack(rgba, axis=-1).astype(np.uint8).tofile(path)
      tiles.append(str(path))

    defaults = {'default': '', 'photo': 'ph_pal=1,ph_part=1', 'map': 'ph_pal=0,ph_part=0'}
    speeds = (0.8, 1)
    for wide in (1, 0):
      public = build(directory, wide)
      stats = build(directory, wide, stats=True)
      subprocess.run(['node', '--input-type=module', '-e', '''
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createEncoder} from './src/fmavif.js'
const [publicPath, statsPath, wide, ...tiles] = process.argv.slice(1)
for (const path of [publicPath, statsPath]) {
  const wasm = new WebAssembly.Module(fs.readFileSync(path))
  const names = new Set(WebAssembly.Module.exports(wasm).map(({name}) => name))
  assert(names.has('fm_encode_tuned') || names.has('fm_encode_db'))
  assert(!names.has('fm_encode'))
  assert.equal(names.has('fm_encode_lossless'), wide === '1')
  assert.equal(names.has('fm_config'), path === statsPath)
}
const encoder = await createEncoder(fs.readFileSync(publicPath), {
  variant: wide === '1' ? 'tiny' : 'tiny-cpp',
})
for (const tile of tiles) {
  const rgba = fs.readFileSync(tile)
  const avif = await encoder.encodeTile(rgba, {quality: 100, speedTune: 0.9})
  const lowAlpha = await encoder.encodeTile(rgba, {quality: 100, alphaQuality: 40, speedTune: 0.9})
  assert.deepEqual(avif, lowAlpha)
  if (wide === '1') {
    const auto = await encoder.encodeTile(rgba, {quality: 100, losslessColor: 'auto', speedTune: 0.9})
    assert.deepEqual(avif, auto)
  }
  fs.writeFileSync(tile + '.avif', avif)
}
''', public, stats, str(wide), *tiles], cwd=HERE.parent, check=True)
      for tile in tiles:
        with Image.open(tile + '.avif') as image:
          assert image.convert('RGBA').tobytes() == Path(tile).read_bytes(), (wide, tile)

      encode_all(public, defaults, tiles, speeds, ['default', 'default'], False)
      order = ['default', 'photo', 'map', 'default', 'map', 'photo', 'default']
      interleaved = encode_all(stats, defaults, tiles, speeds, order, True)
      for key in defaults:
        fresh = encode_all(stats, defaults, tiles, speeds, [key], True)
        assert fresh == {k: v for k, v in interleaved.items() if k[0] == key}, key
      print(f'WIDE={wide}: public ABI, lossless RGBA, repeat determinism and stats settings isolation passed')


if __name__ == '__main__':
  main()
