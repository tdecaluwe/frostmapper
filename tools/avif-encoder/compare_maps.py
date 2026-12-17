"""Estimate q70 size changes at matched RGB PSNR on 256px maps.

Use a separate set of tiles after freezing encoder settings. Requires Node,
NumPy and Pillow with AVIF decoding. Run once per provider.
"""
import argparse
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np
from PIL import Image


def composite(image):
    white = Image.new("RGBA", image.size, "white")
    return np.asarray(Image.alpha_composite(white, image).convert("RGB"), dtype=float)


def estimate(directory, index, speed, source):
    def measure(quality, codec=0):
        path = directory / f"{index}.{speed}.{quality}.{codec}.avif"
        with Image.open(path) as image:
            error = source - composite(image.convert("RGBA"))
        mse = np.mean(error ** 2)
        return 10 * np.log10(65025 / max(mse, 1e-10)), path.stat().st_size

    target, size = measure(70, 1)
    score, baseline = measure(70)
    if target == score:
        return size, baseline
    # Stay on the nearest segment. Do not extrapolate on a flat curve.
    direction = 2 if target > score else -2
    for step in range(1, 5):
        other, amount = measure(70 + direction * step)
        if min(score, other) <= target <= max(score, other):
            fraction = (target - score) / (other - score)
            return size, baseline * (amount / baseline) ** fraction
        score, baseline = other, amount
    return None


def compare(directory, args):
    sources = []
    for i, path in enumerate(args.images):
        with Image.open(path) as image:
            if image.size != (256, 256):
                raise ValueError(f"{path} must be 256x256")
            tile = image.convert("RGBA")
            (directory / f"{i}.rgba").write_bytes(tile.tobytes())
            sources.append(composite(tile))
    subprocess.run(["node", Path(__file__).with_name("compare.mjs"), directory,
                    args.baseline, str(len(sources)), "maps"], check=True)
    results = []
    for i, source in enumerate(sources):
        for speed in (20, 35, 50):
            pair = estimate(directory, i, speed, source)
            if pair is None:
                print(args.images[i], speed, "outside baseline interval")
                continue
            results.append(pair)
            print(args.images[i], speed, f"{100 * (pair[0] / pair[1] - 1):+.3f}%")
    if not results:
        raise ValueError("No matching PSNR intervals")
    candidate, reference = np.asarray(results).T
    print("Matched", len(results), "of", 3 * len(sources))
    print("Total change (%)", 100 * (candidate.sum() / reference.sum() - 1))
    print("Largest change (%)", 100 * (max(candidate / reference) - 1))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("images", nargs="+", type=Path)
    with TemporaryDirectory() as temp:
        compare(Path(temp), parser.parse_args())
