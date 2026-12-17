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
    fixed = (size, baseline, target - score)
    if target == score:
        return fixed, baseline
    # Stay on the nearest segment. Do not extrapolate on a flat curve.
    direction = 1 if target > score else -1
    for step in range(1, 9):
        other, amount = measure(70 + direction * step)
        if min(score, other) <= target <= max(score, other):
            fraction = (target - score) / (other - score)
            return fixed, baseline * (amount / baseline) ** fraction
        score, baseline = other, amount
    return fixed, None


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
    dominated = 0
    for i, source in enumerate(sources):
        for speed in (20, 35, 50):
            (size, baseline, gain), match = estimate(directory, i, speed, source)
            dominated += size >= baseline and gain <= 0 and (size > baseline or gain < 0)
            print(args.images[i], f"s{speed}  q70 {size - baseline:+d} bytes  {gain:+.4f} dB",
                  end="  ")
            if match is None:
                print("outside baseline interval")
                continue
            results.append((size, match))
            print(f"matched {100 * (size / match - 1):+.3f}%")
    if not results:
        raise ValueError("No matching PSNR intervals")
    candidate, reference = np.asarray(results).T
    print("Worse at fixed q70 in bytes or PSNR, with no gain in the other", dominated)
    print("Matched", len(results), "of", 3 * len(sources))
    print("Total change (%)", 100 * (candidate.sum() / reference.sum() - 1))
    changes = 100 * (candidate / reference - 1)
    print("95th percentile change (%)", np.percentile(changes, 95))
    print("Largest change (%)", max(changes))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("baseline", type=Path)
    parser.add_argument("images", nargs="+", type=Path)
    with TemporaryDirectory() as temp:
        compare(Path(temp), parser.parse_args())
