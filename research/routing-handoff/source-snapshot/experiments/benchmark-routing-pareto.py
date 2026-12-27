"""Measure complete routing batches and report the sampled CPU/disk/RSS frontier."""

import argparse
import csv
import json
import math
import os
from pathlib import Path
import re
import time


def fields(line):
    return dict(re.findall(r"(\w+)=([^ ]+)", line.strip()))


def routes(path):
    return [fields(line) for line in path.read_text().splitlines() if line.startswith("pair=")]


def verify(path, reference):
    actual, expected = routes(path), routes(reference)
    if len(actual) != 12 or len(expected) != 12:
        raise ValueError(f"Expected all twelve routes: {path}")
    for a, b in zip(actual, expected):
        if (any(a[k] != b[k] for k in ("pair", "start", "goal"))
                or not math.isclose(float(a["cost"]), float(b["cost"]), rel_tol=1e-10)):
            raise ValueError(f"Reference mismatch in {path}, pair {a['pair']}")
    return actual


def run(args):
    prefix = args.output / args.name
    args.output.mkdir(parents=True, exist_ok=True)
    index = [file for file in [args.shortcuts, args.landmarks, args.intervals] if file is not None]
    for path in [args.raster, *index]:
        with path.open("rb") as source:
            while source.read(4 << 20):
                pass
    command = [str(args.binary), str(args.raster), str(args.width), str(args.side),
               str(args.shortcuts or "-")]
    if args.intervals is not None:
        command.extend([str(args.intervals), "query", "12"])
    else:
        command.append(args.mode)
    env = dict(os.environ, OMP_NUM_THREADS="1", FROSTMAPPER_CACHE_MIB=str(args.cache))
    if args.landmarks is None:
        env.pop("FROSTMAPPER_PORTAL_BOUNDS", None)
    else:
        env["FROSTMAPPER_PORTAL_BOUNDS"] = str(args.landmarks)
    logfile = prefix.with_suffix(".log")
    with logfile.open("w") as log:
        start = time.monotonic()
        pid = os.posix_spawn(
            str(args.binary), command, env,
            file_actions=[(os.POSIX_SPAWN_DUP2, log.fileno(), fd) for fd in (1, 2)],
        )
        _, status, usage = os.wait4(pid, 0)
        wall = time.monotonic() - start
    if os.waitstatus_to_exitcode(status) != 0:
        raise RuntimeError(f"Routing failed. See {logfile}")
    verified = verify(logfile, args.reference)
    result = {
        "name": args.name, "index_bytes": sum(path.stat().st_size for path in index),
        "peak_kib": usage.ru_maxrss, "user_s": usage.ru_utime, "sys_s": usage.ru_stime,
        "wall_s": wall, "visits": sum(int(row["index_nodes"]) for row in verified),
        "cache_mib": args.cache, "side": args.side, "command": command,
    }
    prefix.with_suffix(".json").write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result), flush=True)


def frontier(rows):
    def cost(row):
        return row["index_bytes"], row["peak_kib"], row["user_s"] + row["sys_s"]

    return [
        row for row in rows
        if not any(
            all(a <= b for a, b in zip(cost(other), cost(row))) and cost(other) != cost(row)
            for other in rows
        )
    ]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    subs = parser.add_subparsers(dest="action", required=True)
    single = subs.add_parser("run")
    single.add_argument("output", type=Path)
    single.add_argument("name")
    single.add_argument("binary", type=Path)
    single.add_argument("raster", type=Path)
    single.add_argument("reference", type=Path)
    single.add_argument("--width", type=int, default=6251)
    single.add_argument("--side", type=int, default=192)
    single.add_argument("--cache", type=int, default=48)
    single.add_argument("--shortcuts", type=Path)
    single.add_argument("--landmarks", type=Path)
    single.add_argument("--intervals", type=Path)
    single.add_argument("--mode", default="query")
    listing = subs.add_parser("frontier")
    listing.add_argument("output", type=Path)
    listing.add_argument("--csv", type=Path)
    listing.add_argument("--prefer", type=Path, help="Use isolated repeats in place of matching screening runs")
    args = parser.parse_args()
    if args.action == "run":
        run(args)
    else:
        by_name = {}
        for directory in (args.output, args.prefer):
            if directory is not None:
                for path in directory.glob("*.json"):
                    row = json.loads(path.read_text())
                    by_name[row["name"]] = row
        cases = list(by_name.values())
        optimal = frontier(cases)
        if args.csv:
            with args.csv.open("w", newline="") as file:
                writer = csv.writer(file)
                writer.writerow(("configuration", "side", "cache_mib", "index_bytes", "peak_kib",
                                 "cpu_seconds", "wall_seconds", "visits", "on_frontier"))
                for row in sorted(cases, key=lambda r: r["name"]):
                    writer.writerow((row["name"], row["side"], row["cache_mib"], row["index_bytes"],
                                     row["peak_kib"], round(row["user_s"] + row["sys_s"], 6),
                                     round(row["wall_s"], 6), row["visits"], row in optimal))
        for row in sorted(optimal, key=lambda r: (r["index_bytes"], r["peak_kib"])):
            print(f'{row["name"]:<24} {row["index_bytes"]/2**20:8.2f} MiB disk  '
                  f'{row["peak_kib"]/1024:8.2f} MiB RSS  '
                  f'{row["user_s"]+row["sys_s"]:7.2f} CPU s  {row["wall_s"]:7.2f} wall s')
