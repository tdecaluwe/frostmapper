"""Prepare mixed shortcut archives or select columns from a portal landmark file."""

import argparse
import math
import struct
from pathlib import Path

import numpy as np


MIXED_MAGIC = 0x34504D4F43524D46


class Archive:
    def __init__(self, path):
        self.file = path.open("rb")
        magic, self.width, self.side = struct.unpack("<3Q", self.file.read(24))
        if magic != 0x33504D4F43524D46:
            raise ValueError(f"Expected regular predictive archive: {path}")
        self.signature = self.file.read(24)
        self.across = math.ceil((self.width - 1) / self.side)
        self.records = []
        for _ in range(self.across**2):
            (length,) = struct.unpack("<I", self.file.read(4))
            self.records.append((self.file.tell(), length))
            self.file.seek(length, 1)
        if self.file.tell() != path.stat().st_size:
            raise ValueError(f"Invalid archive size: {path}")

    def copy(self, index, output):
        x, y = index % self.across * self.side, index // self.across * self.side
        x1, y1 = min(x + self.side, self.width - 1), min(y + self.side, self.width - 1)
        offset, length = self.records[index]
        self.file.seek(offset)
        output.write(struct.pack("<5I", x, y, x1, y1, length))
        block = self.file.read(length)
        if len(block) != length:
            raise ValueError("Truncated source tile")
        output.write(block)


def mix(coarse_path, fine_path, output_path, fraction):
    coarse, fine = Archive(coarse_path), Archive(fine_path)
    if not (
        coarse.width == fine.width
        and coarse.side == 2 * fine.side
        and coarse.signature == fine.signature
        and 0 <= fraction <= 1
    ):
        raise ValueError("Mixed archives require the same terrain and metric, with a 2:1 side ratio")
    children = []
    for parent in range(len(coarse.records)):
        x, y = 2 * (parent % coarse.across), 2 * (parent // coarse.across)
        children.append(
            [yy * fine.across + xx
             for yy in range(y, min(y + 2, fine.across))
             for xx in range(x, min(x + 2, fine.across))]
        )
    # Packed bytes are a repeatable proxy for the amount of adjacency scanned
    # per loaded record. Prioritize the parents with the cheapest splits.
    priority = sorted(
        range(len(children)),
        key=lambda p: sum(fine.records[c][1] + 20 for c in children[p])
        / (coarse.records[p][1] + 20),
    )
    candidates = [p for p in priority if len(children[p]) > 1]
    split = set(candidates[: round(len(candidates) * fraction)])
    count = len(children) + sum(len(children[p]) - 1 for p in split)
    with output_path.open("wb") as output:
        output.write(struct.pack("<3Q", MIXED_MAGIC, coarse.width, fine.side))
        output.write(coarse.signature)
        output.write(struct.pack("<I", count))
        for p, child_tiles in enumerate(children):
            if p in split:
                for child in child_tiles:
                    fine.copy(child, output)
            else:
                coarse.copy(p, output)
    print(f"parent_tiles={len(children)} split_parents={len(split)} leaf_tiles={count}")


def landmarks(source, output, indices):
    with source.open("rb") as file:
        magic, portals, count = struct.unpack("<3Q", file.read(24))
        if magic not in {0x314C54524F504D46, 0x324C54524F504D46}:
            raise ValueError("Unexpected portal landmark format")
        if len(set(indices)) != len(indices) or any(i < 0 or i >= count for i in indices):
            raise ValueError("Invalid or repeated landmark index")
        profile = file.read(24) if magic == 0x324C54524F504D46 else b""
        heights = file.read(4 * portals)
        lower = np.fromfile(file, dtype="<u8", count=portals * count).reshape(portals, count)
        delta = np.fromfile(file, dtype="<u2", count=portals * count).reshape(portals, count)
    with output.open("wb") as file:
        file.write(struct.pack("<3Q", magic, portals, len(indices)))
        file.write(profile)
        file.write(heights)
        lower[:, indices].tofile(file)
        delta[:, indices].tofile(file)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="mode", required=True)
    mixed = modes.add_parser("mix")
    mixed.add_argument("coarse", type=Path)
    mixed.add_argument("fine", type=Path)
    mixed.add_argument("output", type=Path)
    mixed.add_argument("fraction", type=float)
    subset = modes.add_parser("landmarks")
    subset.add_argument("source", type=Path)
    subset.add_argument("output", type=Path)
    subset.add_argument("indices", type=int, nargs="+")
    args = parser.parse_args()
    if args.mode == "mix":
        mix(args.coarse, args.fine, args.output, args.fraction)
    else:
        landmarks(args.source, args.output, args.indices)
