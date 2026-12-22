"""Measure decoded colour in a textured field and across sharp boundaries.

Run with Node, NumPy and PyAV. The original corner bounds come from ff15d1f.
"""
import io
from pathlib import Path
import subprocess

import av
import numpy as np


def fixture():
    rng = 12345

    def sample():
        nonlocal rng
        rng = (rng * 1664525 + 1013904223) & 0xFFFFFFFF
        return rng >> 24

    tile = np.empty((256, 256, 4), dtype=np.uint8)
    for y in range(256):
        for x in range(256):
            level = 48 + (x + 3 * y) % 80 + sample() / 12
            tile[y, x] = (level + x / 4 + sample() / 40, level + sample() / 40,
                          level + y / 4 + sample() / 40, 255)
            if x >= 192 and y >= 192:
                tile[y, x] = (12, 50, 123, 255) if (x + 3 * y) % 43 < 3 else (240, 235, 215, 255)
    return tile


def encode(tile, speed, quality):
    script = """
        import {readFileSync} from 'node:fs'
        import {createEncoder} from './src/offline/avif/fmavif.js'
        const wasm = readFileSync('src/offline/avif/tiny-cpp.wasm')
        const codec = await createEncoder(wasm, {variant:'tiny-cpp'})
        const options = {quality:Number(process.argv[2]), greyMono:false, speedTune:(100-Number(process.argv[1]))/99}
        process.stdout.write(await codec.encodeTile(readFileSync(0), options))
    """
    return subprocess.check_output(
        ['node', '--input-type=module', '-e', script, str(speed), str(quality)],
        cwd=Path(__file__).resolve().parents[1], input=tile.tobytes())


def check_region(tile, x, y, bounds, quality=25, *, end_y=None):
    for speed, max_bytes, min_psnr in bounds:
        data = encode(tile, speed, quality)
        with av.open(io.BytesIO(data), format='avif') as container:
            frame = next(container.decode(video=0))
            rgb = frame.to_ndarray(format='rgb24')
        diff = rgb[y:end_y, x:].astype(float) - tile[y:end_y, x:, :3]
        mse = np.mean(diff**2)
        psnr = 10 * np.log10(255**2 / mse) if mse else np.inf
        print(f's{speed} q{quality} {len(data)} bytes, region ({x}, {y}) {psnr:.3f} dB')
        assert len(data) <= max_bytes and psnr >= min_psnr


if __name__ == '__main__':
    tile = fixture()
    check_region(tile, 192, 192, [(1, 1709, 40.09), (32, 1514, 40.10)])
    # A 16-pixel strip feeds a 32-pixel predictor, then whole superblocks.
    # Without DC refinement the fill measured 39.48 and 42.54 dB. Keep
    # both files within the original ff15d1f byte counts.
    tile[:, 144:] = (120, 80, 40, 255)
    check_region(tile, 144, 0, [(1, 1058, 44), (32, 912, 46)])

    # Fine colour differences above a horizontal boundary change which
    # predictors feed the constant rows below. Trying more 16x16 blocks
    # grew this file to 1923 bytes and dropped the fill to 47.46 dB.
    tile = fixture()
    y, x = np.indices((160, 256))
    green = tile[:160, :, 1].astype(int)
    tile[:160, :, 0] = green + x // 4 + (5*x + 3*y) % 3
    tile[:160, :, 2] = green + y // 4 + (7*x + 5*y) % 4
    tile[160:] = (180, 210, 220, 255)
    check_region(tile, 0, 160, [(8, 1900, 49)], quality=40)

    # The colour step bisects a 16x16 block. A merge based on luma
    # activity alone dropped the eight flat rows from 52.9 to 27.1 dB
    # at s1. Measuring the entire fill would dilute this error.
    tile[:] = (168, 210, 232, 255)
    y, x = np.indices(tile[200:].shape[:2])
    green = 190 + (x + 3*y) % 7
    tile[200:, :, 0] = green + 28 + (5*x + 3*y) % 3
    tile[200:, :, 1] = green
    tile[200:, :, 2] = green - 150 + (7*x + 5*y) % 4
    check_region(tile, 0, 192, [(1, 400, 50), (8, 350, 50)], quality=12, end_y=200)

    # Vary brightness by one level while holding chroma constant. A
    # different angle in the texture above the boundary can change the
    # reference colour copied through all 112 rows below. The failed
    # angular search scored 44.45 and 44.00 dB in these rows.
    tile = fixture().transpose(1, 0, 2).copy()
    y, x = np.indices(tile[144:].shape[:2])
    tile[144:, :, :3] = (72, 133, 150) + ((x + y) % 3 - 1)[..., None]
    check_region(tile, 0, 144, [(1, 2000, 46.5)], quality=40)
    check_region(tile, 0, 144, [(8, 1080, 45.5)], quality=30)

    # Luma and chroma follow the same slow variation but have independent
    # fine detail. A fitted slope can reduce prediction error while costing
    # more to code. Before fine-scale pricing, s8 used 32,541 bytes at
    # 45.689 dB. Keep the gain in both size and decoded RGB accuracy.
    y, x = np.indices(tile.shape[:2])
    rng = np.random.default_rng(17)
    low = 18 * np.sin(.13 * x) + 12 * np.cos(.17 * y)
    luma = 128 + low + rng.normal(0, 6, low.shape)
    colour = low / 5 + rng.normal(0, 1, low.shape)
    tile[:, :, :3] = np.stack([luma + colour, luma, luma - colour], axis=-1).round()
    check_region(tile, 0, 0, [(8, 32500, 45.70)], quality=95)

    # A visible 48x48 corner reaches exactly one 64x64 block including
    # the filter margin. Replicating the last visible column used to
    # spend bytes on horizontal stripes across the hidden area.
    tile.fill(0)
    seed = 7350
    for y in range(48):
        for x in range(256):
            seed = (seed * 1664525 + 1013904223) & 0xFFFFFFFF
            if x < 48:
                tile[y, x] = (seed >> 24, y, x, 255)
    tile[47, 47, 3] = 1
    visible = tile[:, :, 3] > 0
    for speed, limit in [(1, 1150), (32, 1140)]:
        data = encode(tile, speed, 25)
        with av.open(io.BytesIO(data), format='avif') as container:
            alpha = next(container.decode(video=1)).to_ndarray()
            assert np.array_equal(alpha, tile[:, :, 3])
        with av.open(io.BytesIO(data), format='avif') as container:
            rgb = next(container.decode(video=0)).to_ndarray(format='rgb24')
        diff = rgb[visible].astype(float) - tile[visible, :3]
        psnr = 10 * np.log10(255**2 / np.mean(diff**2))
        print(f's{speed} q25 {len(data)} bytes, visible corner {psnr:.3f} dB')
        assert len(data) <= limit and psnr >= 20.90

    # Strongly correlated luma and chroma stress the range of the CfL
    # slope and error calculations on 32x32 blocks. Check sharp transitions
    # and smooth gradients separately since they favour different residuals.
    y, x = np.indices(tile.shape[:2])
    tile[:, :, 3] = 255
    blue = np.where((x + y) % 32 < 16, 255, 0)
    tile[:, :, :3] = np.stack([255 - blue, 255 - blue, blue], axis=-1)
    check_region(tile, 0, 0, [(99, 1380, 47)], quality=15)

    # A repeated edge can copy a colour error through many later blocks.
    blue = np.where(x % 24 < 12, 255, 0)
    tile[:, :, :3] = np.stack([255 - blue, 255 - blue, blue], axis=-1)
    check_region(tile, 0, 0, [(50, 400, 52)], quality=15)

    # Alternating gradients give the same fitted slope but different DC
    # offsets on successive blocks. Clipping can hide a poor prediction.
    blue = np.floor(.5 + 255 * np.abs(x % 32 - 16) / 16)
    tile[:, :, :3] = np.stack([255 - blue, 255 - blue, blue], axis=-1)
    check_region(tile, 0, 0, [(99, 830, 48)], quality=85)

    radius = np.hypot(x - 124, y - 133)
    blue = np.floor(128 + 127.5 * np.cos(.17 * radius + .5))
    tile[:, :, :3] = np.stack([255 - blue, 255 - blue, blue], axis=-1)
    check_region(tile, 0, 0, [(99, 2450, 35.72)], quality=40)
