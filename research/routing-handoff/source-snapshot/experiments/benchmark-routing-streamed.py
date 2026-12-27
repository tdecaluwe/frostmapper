"""Analyse cold-query range traces from routing-streamed.cpp."""
import argparse
import csv
import itertools
import math
from pathlib import Path
import re
import statistics
import struct

MIB = 2**20


def parse_record(path):
    return dict(re.findall(r"(\w+)=(\S+)", path.read_text()))


def read_directory(path):
    with path.open("rb") as f:
        magic, width, side, tiles, portals, landmarks, stride, quant, *metric = struct.unpack("<11Q", f.read(88))
        if magic != 0x314D5254534D46:
            raise ValueError("Unexpected pack format")
        pages = math.ceil(portals / stride)
        count = tiles * 2 + pages
        sizes = struct.unpack(f"<{count}I", f.read(4 * count))
    return 88 + 4 * count, (sizes[:tiles], sizes[tiles:tiles + pages], sizes[tiles + pages:])


def read_cases(directory, weight, costs):
    result = []
    for pair in range(12):
        stem = directory / f"{weight:g}-{pair:02}"
        row = parse_record(Path(str(stem) + ".log"))
        actual = float(row["cost"])
        bound = float(row.get("bound", weight))
        if not (1 - 1e-10 <= actual / costs[pair] <= bound + 1e-10):
            raise ValueError((directory, weight, pair, actual, costs[pair], bound))
        with Path(str(stem) + ".ranges.csv").open() as f:
            records = [(int(r["layer"]), int(r["record"])) for r in csv.DictReader(f)]
        result.append((row, records))
    return result


def transfer(records, spans, layers):
    keys = {(layer, index // spans[layer]) for layer, index in records}
    lengths = [0, 0, 0]
    for layer, group in keys:
        first = group * spans[layer]
        lengths[layer] += sum(layers[layer][first:first + spans[layer]])
    return lengths, len(keys)


def show(label, data):
    print(label, "bytes", round(statistics.median(x["mib"] for x in data), 2),
          "CPU", round(statistics.median(x["cpu_s"] for x in data), 2),
          "delay", round(statistics.median(x["modeled_s"] for x in data), 2),
          "requests", round(statistics.median(x["requests"] for x in data), 1))


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("work", type=Path)
parser.add_argument("reference", type=Path)
parser.add_argument("pack", nargs="+")
parser.add_argument("--rate", type=float, default=4.08, help="MiB/s")
parser.add_argument("--rtt-ms", type=float, default=35)
parser.add_argument("--weights", nargs="+", type=float, default=[1])
args = parser.parse_args()
costs = {int(p): float(c) for p, c in re.findall(
    r"^pair=(\d+).*?\bcost=(\S+)", args.reference.read_text(), re.M)}
detail = []
group_rows = []
for name in args.pack:
    directory, layers = read_directory(args.work / (name + ".pack"))
    span_choices = list(itertools.product((1, 2, 4, 8, 16), (1, 4, 16, 64, 256, len(layers[1])), (1, 2, 4)))
    for weight in args.weights:
        cases = read_cases(args.work / "measured" / name, weight, costs)
        for spans in span_choices:
            points = []
            for pair, (row, records) in enumerate(cases):
                layer_bytes, calls = transfer(records, spans, layers)
                mib = (directory + sum(layer_bytes)) / MIB
                cpu = float(row["cpu_ms"]) / 1000
                delay = float(row["wall_ms"]) / 1000 + mib / args.rate + (calls + 1) * args.rtt_ms / 1000
                values = dict(pack=name, weight=weight, spans="/".join(map(str, spans)), pair=pair,
                    mib=mib, cpu_s=cpu, modeled_s=delay, requests=calls + 1,
                    landmark_mib=layer_bytes[1]/MIB, fine_mib=layer_bytes[2]/MIB, shortcut_mib=layer_bytes[0]/MIB,
                    relative_error=float(row["cost"])/costs[pair]-1, guarantee=float(row.get("bound", weight)),
                    visits=int(row["visits"]))
                points.append(values)
            union, _ = transfer(itertools.chain.from_iterable(records for _,records in cases), spans, layers)
            group_rows.append(dict(pack=name, weight=weight, spans=points[0]["spans"],
                median_mib=statistics.median(x["mib"] for x in points),
                median_cpu_s=statistics.median(x["cpu_s"] for x in points),
                median_modeled_s=statistics.median(x["modeled_s"] for x in points),
                hut_median_modeled_s=statistics.median(x["modeled_s"] for x in points[6:10]),
                median_requests=statistics.median(x["requests"] for x in points),
                mean_modeled_s=statistics.mean(x["modeled_s"] for x in points),
                max_modeled_s=max(x["modeled_s"] for x in points),
                max_relative_error=max(x["relative_error"] for x in points),
                session_mib=(sum(union)+directory)/MIB))
            if spans in ((1, 1, 1), (4, 64, 1), (1, len(layers[1]), 1)):
                detail.extend(points)
                show((name, weight, spans), points)
        group = [r for r in group_rows if r["pack"] == name and r["weight"] == weight]
        print("fastest modeled", min(group, key=lambda r: r["median_modeled_s"]))

for name, rows in [("modeled-ranges.csv", group_rows), ("streamed-route-details.csv", detail)]:
    with (args.work / name).open("w") as f:
        result = csv.DictWriter(f, rows[0].keys())
        result.writeheader()
        result.writerows(rows)
