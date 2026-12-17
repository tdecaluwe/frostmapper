"""Compare the bundled WASM with a baseline on opaque centre crops.

Requires Node 24.6+, NumPy, Pillow, PyAV and SciPy. Example from repo root:
git show a0b1df0:src/offline/avif/tiny-cpp.wasm > baseline.wasm
python tools/avif-encoder/compare.py baseline.wasm kodak/*.png
"""
import argparse
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import av
import numpy as np
from PIL import Image
from scipy.interpolate import PchipInterpolator


def decode(path):
    with av.open(str(path)) as container:
        container.streams.video[0].codec_context.thread_count = 1
        frame = next(container.decode(video=0))
        assert frame.width == frame.height == 256
        y = np.frombuffer(frame.planes[0], np.uint8).reshape(256, -1)[:, :256].copy()
        return y, frame.to_ndarray(format="rgb24")


def psnr(source, decoded):
    mse = np.mean((source - decoded) ** 2)
    return 10 * np.log10(255**2 / max(mse, 1e-10))


def bd_rate(scores, sizes):
    # Integrate log file size only over the common decoded PSNR interval.
    low, high = max(scores[:, 0]), min(scores[:, -1])
    if high <= low or np.any(np.diff(scores) <= 0):
        raise ValueError("BD-rate needs increasing PSNR curves with overlapping ranges")
    areas = [PchipInterpolator(x, np.log(y)).integrate(low, high)
             for x, y in zip(scores, sizes)]
    return 100 * np.expm1((areas[1] - areas[0]) / (high - low))


def bd_psnr(scores, sizes):
    # Compare PSNR at matched bytes over the common log-size interval.
    x = np.log(sizes)
    low, high = max(x[:, 0]), min(x[:, -1])
    if high <= low or np.any(np.diff(x) <= 0):
        return np.nan
    areas = [PchipInterpolator(rate, score).integrate(low, high)
             for rate, score in zip(x, scores)]
    return (areas[1] - areas[0]) / (high - low)


def compare(args, directory):
    sources = []
    for i, path in enumerate(args.images):
        with Image.open(path) as image:
            if min(image.size) < 256:
                raise ValueError(f"{path} is too small")
            x, y = image.width // 2 - 128, image.height // 2 - 128
            tile = image.crop((x, y, x + 256, y + 256)).convert("RGBA")
            if tile.getchannel("A").getextrema() != (255, 255):
                raise ValueError(f"{path} is not opaque")
            (directory / f"{i}.rgba").write_bytes(tile.tobytes())
            rgb = np.asarray(tile, dtype=np.int32)[:, :, :3]
            luma = (rgb @ [19595, 38470, 7471] + 32768) >> 16
            sources.append((luma, rgb))

    result = subprocess.check_output([
        "node", Path(__file__).with_suffix(".mjs"), directory, args.baseline,
        str(len(sources)), str(args.speed), str(args.rounds)], text=True)
    time = np.zeros(2)
    for line in result.splitlines():
        quality, codec, micros = map(int, line.split())
        time[codec] += micros

    rates, gains, changes = [], [], []
    for i, source in enumerate(sources):
        scores = np.empty((2, 2, 9))
        sizes = np.empty((2, 9))
        for codec in range(2):
            for j, quality in enumerate(range(10, 100, 10)):
                path = directory / f"{i}.{quality}.{codec}.avif"
                sizes[codec, j] = path.stat().st_size
                for m, decoded in enumerate(decode(path)):
                    scores[m, codec, j] = psnr(source[m], decoded)
        rates.append([bd_rate(metric, sizes) for metric in scores])
        gains.append([bd_psnr(metric, sizes) for metric in scores])
        changes.append(100 * (sizes[1] / sizes[0] - 1))
        print(f"{args.images[i]}  Y {rates[-1][0]:+.2f}%  RGB {rates[-1][1]:+.2f}%")
    print("Mean BD-rate [Y RGB] (%)", np.mean(rates, axis=0).round(3))
    gains = np.asarray(gains)
    valid = np.isfinite(gains)
    count = valid.sum(axis=0)
    mean = np.divide(np.nansum(gains, axis=0), count, out=np.full(2, np.nan), where=count > 0)
    print("Mean BD-PSNR [Y RGB] (dB)", mean.round(4), "matched crops", count, "of", len(gains))
    print("Largest same-quality size change (%)", round(np.max(changes), 3))
    print("Thread CPU change (%)", round(100 * (time[1] / time[0] - 1), 2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("images", nargs="+", type=Path)
    parser.add_argument("--speed", type=float, default=50 / 99)
    parser.add_argument("--rounds", type=int, default=4)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("--rounds must be positive")
    with TemporaryDirectory() as temp:
        compare(args, Path(temp))
