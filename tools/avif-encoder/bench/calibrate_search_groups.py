#!/usr/bin/env python3
"""Emit paired search-group work and PSNR measurements from a native stats CLI."""
import argparse
import csv
import json
import os
import re
import subprocess
import sys
import tempfile
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np

SAMPLE_COUNTERS = (
    'pred_px edge_px tx_px fdct_lee fmm_ops itx_px cfl_px sad_px '
    'pal_prep_px pal_build_ops pal_fill_px'
).split()
CODING_COUNTERS = 'rdoq_coef pal_map_px txb_coef rc_sym br'.split()


def search_ladders():
    source = Path(__file__).resolve().parents[1] / 'tiny/src/search_groups.hpp'
    groups = {}
    for line in source.read_text().splitlines():
        if match := re.match(r'#define (\w+)_LEVELS\(F\)', line):
            group = groups.setdefault(match[1].lower(), {})
        if match := re.match(r'  F\((\w+), ([^)]+)\)', line):
            group[match[1]] = [value.removesuffix('f') for value in match[2].split(', ')]
    return groups


def measure_tile(job):
    cli, path, groups = job
    rgba = np.fromfile(path, np.uint8).reshape(256 * 256, 4)
    # A single opaque colour item per trial. Measure auxiliary alpha separately.
    alpha = rgba[:, 3:4].astype(float)
    rgb = np.rint((rgba[:, :3] * alpha + 255 * (255 - alpha)) / 255)
    layer = path.stem.split('__', 1)[0]
    rows = []
    with tempfile.TemporaryDirectory() as directory:
        work = Path(directory)
        opaque = work / 'opaque.rgba'
        np.column_stack((rgb, np.full(len(rgb), 255))).astype(np.uint8).tofile(opaque)
        dest = work / 'encoded.avif'

        def trial(group, level, quality):
            is_alpha = group == 'lossless'
            # Isolate a ladder against the level-zero settings of every other group.
            overrides = [
                f'{key}={levels[level if name == group else 0]}'
                for name, knobs in groups.items()
                for key, levels in knobs.items()
            ]
            env = os.environ.copy()
            for key in ('TINY_ALPHA', 'TINY_AVIF', 'TINY_SPEED', 'TINY_CG', 'TINY_GAINS'):
                env.pop(key, None)
            env.update(TINY=','.join(overrides), TINY_STATS='1')
            env['TINY_ALPHA' if is_alpha else 'TINY_AVIF'] = '1'
            result = subprocess.run(
                [cli, path if is_alpha else opaque, str(quality), dest],
                env=env, capture_output=True, check=True,
            )
            stats = json.loads(result.stderr.splitlines()[-1])
            work = dict(zip(stats['work_names'], stats['work'], strict=True))
            psnr = None
            if not is_alpha:
                decoded = subprocess.check_output([
                    'ffmpeg', '-v', 'error', '-threads', '1', '-i', dest,
                    '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-',
                ])
                error = rgb - np.frombuffer(decoded, np.uint8).reshape(rgb.shape)
                psnr = 10 * np.log10(255**2 / max(np.mean(error**2), 1e-5))
            rows.append(dict(
                layer=layer, tile=path.stem, group=group, level=level, q=quality,
                bytes=dest.stat().st_size, psnr=psnr,
                samples=sum(work[key] for key in SAMPLE_COUNTERS),
                coding=sum(work[key] for key in CODING_COUNTERS), cpu_ms=stats['cpu_ms'],
            ))

        for quality in (65, 75, 85):
            trial('base', 0, quality)
            for group in ('partition', 'chroma_palette', 'luma_transform'):
                for level in range(1, 4):
                    trial(group, level, quality)
        if np.any(alpha != 255):
            for level in range(3):
                trial('lossless', level, 100)
    return rows


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('cli', type=Path)
    parser.add_argument('tiles', type=Path)
    parser.add_argument('--jobs', type=int, default=1)
    args = parser.parse_args()
    tiles = sorted(args.tiles.glob('*.rgba'))
    if not tiles:
        parser.error('the tile directory contains no .rgba files')
    groups = search_ladders()
    jobs = [(args.cli.resolve(), tile, groups) for tile in tiles]
    writer = None
    with ProcessPoolExecutor(args.jobs) as pool:
        for rows in pool.map(measure_tile, jobs):
            if writer is None:
                writer = csv.DictWriter(sys.stdout, fieldnames=rows[0])
                writer.writeheader()
            writer.writerows(rows)


if __name__ == '__main__':
    main()
