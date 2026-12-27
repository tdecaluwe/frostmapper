"""Aggregate the native progressive portal experiment and draw its storage/pruning curves."""

import argparse
from collections import defaultdict
import csv
from pathlib import Path
from statistics import mean


def read_rows(source):
    groups = defaultdict(dict)
    for path in sorted(source.glob("*.csv")):
        for row in csv.DictReader(path.open()):
            records = groups[row["policy"]]
            pair = int(row["pair"])
            if pair in records and any(row[k] != records[pair][k] for k in row if k != "wall_ms"):
                raise ValueError(f"Inconsistent duplicate result for {row['policy']} route {pair}")
            records[pair] = row
    for name, records in groups.items():
        if set(records) != set(range(12)):
            raise ValueError(f"Incomplete 12-route policy {name}")
    return groups


def verify(groups):
    def byte_counts(row):
        return tuple(int(row[f"bytes{s}"]) for s in (0, 5, 10))

    for pair in range(12):
        for states in (36, 68, 132, 260):
            tiers = [byte_counts(groups[f"uniform-{states}-{width}"][pair]) for width in (16, 24, 32)]
            if any(list(col) != sorted(col) for col in zip(*tiers)):
                raise ValueError(f"Precision refinement lost pruning for route {pair}, {states} states")
        reference = byte_counts(groups["uniform-68-16"][pair])
        if byte_counts(groups["base-68"][pair]) != reference:
            raise ValueError(f"Base screening changed for route {pair}")
        for kind in ("adaptive", "adaptive-pruned"):
            for pct in (10, 25, 50, 100):
                tiers = [reference] + [byte_counts(groups[f"{kind}-{pct}-{s}"][pair]) for s in (132, 260)]
                if any(list(col) != sorted(col) for col in zip(*tiers)):
                    raise ValueError(f"Spatial refinement lost pruning for route {pair}, {kind}-{pct}")


def summarize(groups, tiles, fine_bytes):
    for name, records in groups.items():
        all_routes = [records[i] for i in range(12)]
        huts = all_routes[6:10]
        report = {"policy": name, "routes": len(all_routes)}
        for scope, routes in (("all", all_routes), ("hut", huts)):
            quote = lambda key: mean(float(r[key]) for r in routes)
            report[f"{scope}_summary_bytes"] = quote("summary_bytes")
            report[f"{scope}_summary_bytes_per_tile"] = quote("summary_bytes") / tiles
            report[f"{scope}_refinement_records"] = quote("opened_layers")
            report[f"{scope}_query_total_ms"] = sum(float(r["wall_ms"]) for r in routes)
            for slack in (0, 5, 10):
                report[f"{scope}_bytes_pruned_pct_u{slack}"] = 100 * quote(f"bytes{slack}") / fine_bytes
                report[f"{scope}_tiles_pruned_pct_u{slack}"] = 100 * quote(f"tiles{slack}") / tiles
        yield report


def chart(rows, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    figure, axes = plt.subplots(1, 2, figsize=(9.6, 4.5), sharex=True)
    styles = (
        ("uniform", "Uniform", "#177887", "o"),
        ("adaptive", "Two spatial passes", "#a85e91", "s"),
        ("adaptive-pruned", "Two passes with tile exclusions", "#836326", "P"),
        ("adaptive-jump", "Direct refinement, corridor first", "#3059a4", "D"),
        ("adaptive-near", "Direct refinement, near threshold", "#c34b39", "^"),
    )
    for ax, scope in zip(axes, ("hut", "all")):
        xkey, ykey = f"{scope}_summary_bytes_per_tile", f"{scope}_bytes_pruned_pct_u0"
        for key, title, color, marker in styles:
            points = [r for r in rows if r["policy"].rsplit("-", 2)[0] == key]
            ax.scatter([r[xkey] / 1024 for r in points], [r[ykey] for r in points],
                       label=title, color=color, marker=marker, s=32, alpha=.78)
        frontier = []
        for row in sorted(rows, key=lambda r: (r[xkey], -r[ykey])):
            if not frontier or row[ykey] > frontier[-1][ykey]:
                frontier.append(row)
        ax.step([r[xkey] / 1024 for r in frontier], [r[ykey] for r in frontier],
                where="post", color="#273447", alpha=.45, linewidth=1, label="Measured frontier")
        ax.set_xscale("log", base=2)
        ax.set_xlabel("Mean summary payload per footprint tile (KiB)")
        ax.set_title("Four hut-scale routes" if scope == "hut" else "All twelve routes")
        ax.set_ylim(20, 101)
        ax.grid(alpha=.22)
    axes[0].set_ylabel("Fine terrain bytes ruled out (%)")
    handles, labels = axes[0].get_legend_handles_labels()
    figure.legend(handles, labels, loc="lower center", ncol=3, frameon=False, fontsize=8)
    figure.tight_layout(rect=(0,.13,1,1))
    figure.savefig(path, dpi=185)
    plt.close(figure)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("logs", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--tiles", type=int, required=True)
    parser.add_argument("--fine-bytes", type=int, required=True)
    parser.add_argument("--plot", type=Path)
    args = parser.parse_args()
    groups = read_rows(args.logs)
    verify(groups)
    rows = list(summarize(groups, args.tiles, args.fine_bytes))
    with args.output.open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=rows[0])
        writer.writeheader()
        writer.writerows(rows)
    if args.plot:
        chart(rows, args.plot)


if __name__ == "__main__":
    main()
