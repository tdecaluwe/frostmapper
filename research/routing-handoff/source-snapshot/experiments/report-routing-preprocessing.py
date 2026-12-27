"""Join measured build stages to the query sweep and compute a four-axis front."""

import argparse
import csv
import json
from pathlib import Path
import re

from importlib import import_module

bench = import_module("benchmark-routing-pareto")


def stages_for(row, sweep, prep):
    name = row["name"]
    if name.startswith("raster-"):
        return []
    shape, rank = re.fullmatch(r"(.+)-r(\d+)-c\d+", name).groups()
    rank = int(rank)
    interval = shape.startswith(("i", "t"))
    if interval:
        side = int(re.match(r"[it](\d+)", shape).group(1))
        base = f"b{side}"
    else:
        base = "b192" if shape == "base" else shape

    def shortcut(side):
        source = prep if side == "b192" else sweep
        return ("shortcut", source / f"{side}-build.time")

    if base.startswith("mix"):
        stages = [shortcut("b192"), shortcut("b96"), ("assembly", prep / f"{base}-assembly.time")]
    else:
        stages = [shortcut(base)]

    if rank:
        direct = base == "b192" or (base == "b256" and rank == 2)
        folder = prep if direct else sweep
        suffix = "" if direct else "-prep"
        stages.append(("landmark", folder / f"{base}-r{rank}{suffix}.time"))
    if interval:
        stages.append(("interval", sweep / f"{shape}-build.time"))
    return stages


def read_stage(path):
    f = bench.fields(path.read_text())
    cpu = float(f["user_s"]) + float(f["sys_s"])
    return cpu, float(f["wall_s"]), int(f["peak_kib"])


def frontier(rows, columns):
    def tuple_for(row):
        return tuple(row[column] for column in columns)

    cost = [tuple_for(row) for row in rows]
    return {
        row["name"] for row, c in zip(rows, cost)
        if not any(other != c and all(a <= b for a, b in zip(other, c)) for other in cost)
    }


def build_report(sweep, prep, output, reference):
    output.mkdir(parents=True, exist_ok=True)
    rows = {}
    measured = {}
    for origin, folder in (("screening", sweep), ("quiet repeat", sweep / "confirmed")):
        for filename in sorted(folder.glob("*.json")):
            bench.verify(filename.with_suffix(".log"), reference)
            row = json.loads(filename.read_text())
            row["query_timing_source"] = origin
            rows[row["name"]] = row

    for row in rows.values():
        stages = stages_for(row, sweep, prep)
        times = []
        for kind, path in stages:
            key = (kind, path)
            if key not in measured:
                measured[key] = read_stage(path)
            times.append((kind, *measured[key]))
        row["query_cpu_s"] = row["user_s"] + row["sys_s"]
        row["preprocess_cpu_s"] = sum(stage[1] for stage in times)
        row["preprocess_wall_s_sum"] = sum(stage[2] for stage in times)
        row["preprocess_peak_kib"] = max((stage[3] for stage in times), default=0)
        row["preprocess_reuse_cpu_s"] = sum(stage[1] for stage in times if stage[0] != "shortcut")
        row["stages"] = "; ".join(path.stem for _, path in stages)

    base = ["index_bytes", "peak_kib", "query_cpu_s"]
    old = frontier(rows.values(), base)
    full = frontier(rows.values(), [*base, "preprocess_cpu_s"])
    reuse = frontier(rows.values(), [*base, "preprocess_reuse_cpu_s"])
    columns = [
        "name", "side", "cache_mib", "index_bytes", "peak_kib", "query_cpu_s", "wall_s",
        "preprocess_cpu_s", "preprocess_wall_s_sum", "preprocess_peak_kib", "preprocess_reuse_cpu_s",
        "front_3d", "front_4d", "front_4d_reuse", "query_timing_source", "visits", "stages",
    ]
    with (output / "pareto-with-preprocessing.csv").open("w", newline="") as file:
        writer = csv.DictWriter(file, columns)
        writer.writeheader()
        for name, row in sorted(rows.items()):
            row.update(front_3d=name in old, front_4d=name in full, front_4d_reuse=name in reuse)
            writer.writerow({
                k: round(row[k], 6) if isinstance(row[k], float) else row[k] for k in columns
            })
    with (output / "measured-preprocessing-stages.csv").open("w", newline="") as file:
        writer = csv.writer(file)
        writer.writerow(("stage", "measurement", "cpu_seconds", "wall_seconds", "peak_kib"))
        for (kind, path), (cpu, wall, peak) in sorted(measured.items()):
            writer.writerow((kind, path.name, round(cpu, 6), round(wall, 6), peak))
    print(f"{len(rows)} configurations, {len(old)} three-axis, {len(full)} fresh-build four-axis, "
          f"{len(reuse)} reused-shortcut four-axis")
    print("Added to the fresh-build front:", ", ".join(sorted(full - old)) or "none")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sweep", type=Path)
    parser.add_argument("prep", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("reference", type=Path)
    args = parser.parse_args()
    build_report(args.sweep, args.prep, args.output, args.reference)
