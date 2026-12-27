"""Check compact index size, query costs, and visits against the extent benchmark."""
import argparse
import math
import re
import statistics
from pathlib import Path


def parse(log):
    routes = {}
    for line in log.read_text().splitlines():
        fields = dict(re.findall(r"([a-z_]+)=([^ ]+)", line))
        if "pair" in fields:
            routes[int(fields["pair"])] = fields
    return routes


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("terrain", "archive", "reference", "compact"):
        parser.add_argument(name, type=Path)
    parser.add_argument("--extra-index", action="append", type=Path, default=[])
    args = parser.parse_args()
    reference, compact = parse(args.reference), parse(args.compact)
    if set(reference) != set(compact) or len(reference) != 12:
        parser.error("expected the same 12 complete queries in both logs")
    for idx, row in reference.items():
        other = compact[idx]
        if row["start"] != other["start"] or row["goal"] != other["goal"]:
            parser.error(f"waypoints differ on pair {idx}")
        if not math.isclose(float(row["cost"]), float(other["cost"]), rel_tol=1e-10):
            parser.error(f"minimum route costs differ on pair {idx}")
    original_bytes = args.terrain.stat().st_size
    indexed_bytes = args.archive.stat().st_size + sum(path.stat().st_size for path in args.extra_index)
    base_nodes = sum(int(row["base_nodes"]) for row in reference.values())
    compact_nodes = sum(int(row["index_nodes"]) for row in compact.values())
    mean = statistics.fmean(1 - int(compact[idx]["index_nodes"]) / int(row["base_nodes"])
                            for idx, row in reference.items())
    base_time = sum(float(row["base_ms"]) for row in reference.values())
    compact_time = sum(float(row["index_ms"]) for row in compact.values())
    print(f"{len(reference)} minimum costs matched")
    print(f"Terrain {original_bytes:,} bytes; archive {indexed_bytes:,} bytes; "
          f"{1 - indexed_bytes / original_bytes:.2%} smaller")
    print(f"Node visits {base_nodes:,} -> {compact_nodes:,}; "
          f"aggregate reduction {1 - compact_nodes / base_nodes:.2%}; mean per route {mean:.2%}")
    print(f"Total query time {base_time / 1000:.2f} s -> {compact_time / 1000:.2f} s")
    if 2 * indexed_bytes > original_bytes:
        parser.error("archive exceeds half of the terrain download size")
