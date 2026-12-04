#!/usr/bin/env python3
"""Compares the tiny AV1 encoder with the libaom presets at equal file size.

    python3 tiny_eval.py --provider kartverket [--per-terrain 4] [--qs 55,60,...]

Both encoders are decoded with the same decoder (ffmpeg) and converted with the same YUV->RGB
function, so only the encoders differ. Sizes: tiny = OBU bytes + 270 (the AVIF container of an
opaque tile), baseline = real AVIF file. Only opaque tiles are used (the tiny encoder has no alpha yet).
"""
import argparse, os, subprocess, sys, tempfile
from concurrent.futures import ProcessPoolExecutor
import numpy as np
import common as C, metrics as M
from sweep_native import agg, iso

TINY_CLI = os.environ.get('TINY_CLI', '/tmp/tiny_cli')
OVERHEAD = 270


def decode_yuv(path, fmt):
  r = subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', *(['-f', 'obu'] if fmt == 'obu' else []), '-i', path,
                      '-f', 'rawvideo', '-pix_fmt', 'yuv444p', '-'], capture_output=True, check=True)
  return np.frombuffer(r.stdout, np.uint8).reshape(3, 256, 256).astype(np.float64)


def yuv_to_rgba(yuv):
  y, cb, cr = yuv[0], yuv[1] - 128, yuv[2] - 128
  rgb = np.stack([y + 1.402 * cr, y - 0.344136 * cb - 0.714136 * cr, y + 1.772 * cb], -1)
  out = np.zeros((256, 256, 4), np.uint8)
  out[..., :3] = np.clip(np.rint(rgb), 0, 255)
  out[..., 3] = 255
  return out


def job(a):
  which, tile, q = a
  rgba = C.load_rgba(tile)
  with tempfile.TemporaryDirectory() as d:
    if which == 'tiny':
      src = os.path.join(d, 'in.rgba'); rgba.tofile(src)
      o = os.path.join(d, 'o.obu')
      subprocess.run([TINY_CLI, src, str(q), o], check=True, capture_output=True)
      size = os.path.getsize(o) - 2 + OVERHEAD
      yuv = decode_yuv(o, 'obu')
    else:
      data, _ = C.native_encode(rgba, dict(quality=q))
      p = os.path.join(d, 'a.avif'); open(p, 'wb').write(data)
      size = len(data); yuv = decode_yuv(p, 'avif')
  m = M.evaluate(rgba, yuv_to_rgba(yuv))
  m['psnr'] = min(m['psnr'], 60.0)
  m.update(bytes=size, ms=0.0, orig=tile['bytes'])
  return which, q, m


def main():
  ap = argparse.ArgumentParser()
  ap.add_argument('--provider', required=True)
  ap.add_argument('--per-terrain', type=int, default=4)
  ap.add_argument('--qs', default='55,60,65,70,75,80,85,90')
  ap.add_argument('--base-q', type=int, default=75)
  a = ap.parse_args()
  tiles = [t for t in C.subset(C.manifest(a.provider), per_terrain=a.per_terrain) if C.load_rgba(t)[..., 3].min() == 255]
  qs = [int(x) for x in a.qs.split(',')]
  tasks = [(w, t, q) for w in ('base', 'tiny') for q in qs for t in tiles]
  print(f'{a.provider}: {len(tiles)} opaque tiles, {len(tasks)} encodes', file=sys.stderr)
  rows = {}
  with ProcessPoolExecutor(os.cpu_count()) as ex:
    for w, q, m in ex.map(job, tasks, chunksize=4):
      rows.setdefault(w, {}).setdefault(q, []).append(m)
  curves = {w: {q: agg(r) for q, r in qq.items()} for w, qq in rows.items()}
  tgt = curves['base'][a.base_q]['pct']
  print(f'\n== {a.provider}: at the size of libaom q{a.base_q} ({tgt:.1f}% of original) ==')
  print(f"{'':10s} {'pct':>6s} {'psnr':>6s} {'ssim':>7s} {'de99':>6s} {'lineDE':>6s} {'edgeR':>6s} {'ring':>6s} {'stray%':>7s}")
  for w in ('base', 'tiny'):
    r = iso(curves[w], tgt)
    print(f"{w:10s} {r['pct']:6.1f} {r['psnr']:6.2f} {r['ssim']:7.4f} {r['de_p99']:6.2f} {r['line_de']:6.2f} {r['edge_ret']:6.3f} {r['ringing']:6.3f} {r['stray']:7.4f}")
  # size ratio at equal PSNR
  for w in ('base', 'tiny'):
    print(w, ' '.join(f"q{q}:{c['pct']:.1f}%/{c['psnr']:.2f}dB" for q, c in sorted(curves[w].items())))


if __name__ == '__main__':
  main()
