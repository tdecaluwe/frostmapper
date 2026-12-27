"""Summarize every retention run and extract actual-disk budget and Pareto tables."""

import argparse
import csv
from pathlib import Path
from statistics import mean, median


def values(line):
    return {key: float(value) for key, value in
            (token.split("=", 1) for token in line.split())}


def load_runs(source, exact_bytes):
    runs = []
    routes = []
    for path in sorted(source.glob("*.log")):
        if not path.name.startswith(("abs-", "both-", "mixed-", "patch-")):
            continue
        lines = path.read_text().splitlines()
        if len(lines) != 15:
            raise ValueError(f"Incomplete benchmark {path}")
        header = values(lines[0])
        records = [values(line) for line in lines[1:13]]
        if [row["pair"] for row in records] != list(range(12)):
            raise ValueError(f"Unexpected route IDs in {path}")
        run = dict(model=path.stem, **header, **values(lines[13]), **values(lines[14]))
        run["packed_bytes_per_tile"] = header["packed_bytes"] / header["tiles"]
        run["raw_bytes_per_tile"] = header["raw_bytes"] / header["tiles"]
        run["median_global_bound_ratio"] = median(row["lower_ratio"] for row in records)
        for label, subset in (("all", records), ("hut", records[6:10])):
            for index, slack in enumerate((0, 5, 10)):
                run[f"{label}_bytes_pruned_pct_u{slack}"] = (
                    100 * mean(row[f"bytes{index}"] for row in subset) / header["fine_bytes"]
                )
                run[f"{label}_tiles_pruned_pct_u{slack}"] = (
                    100 * mean(row[f"tiles{index}"] for row in subset) / header["tiles"]
                )
        runs.append(run)
        routes.extend(dict(model=path.stem, **row) for row in records)
    exact = next(row for row in runs if row["model"] == "abs-1024-64")
    sparse = dict(exact, model="sparse-exact", raw_bytes=exact_bytes,
                  packed_bytes=exact_bytes,
                  raw_bytes_per_tile=exact_bytes / exact["tiles"],
                  packed_bytes_per_tile=exact_bytes / exact["tiles"],
                  build_wall_ms="", query_wall_ms="", peak_kib="", cpu_ms="")
    runs.append(sparse)
    routes.extend(dict(row, model="sparse-exact") for row in
                  list(routes) if row["model"] == exact["model"])
    return sorted(runs, key=lambda row: (row["packed_bytes_per_tile"], row["model"])), routes


def save(rows, path):
    with path.open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=rows[0].keys())
        writer.writeheader()
        writer.writerows(rows)


def front(runs, column):
    best = -1
    result = []
    order = sorted(runs, key=lambda row: (row["packed_bytes_per_tile"], -row[column]))
    for row in order:
        if row[column] > best + 1e-10:
            result.append(row)
            best = row[column]
    return result


def budget_table(runs):
    result = []
    for exponent in range(6, 23):
        budget = 2 ** exponent
        fits = [row for row in runs if row["packed_bytes_per_tile"] <= budget]
        record = {"budget_B_per_tile": budget}
        for scope in ("all", "hut"):
            for slack in (0, 5, 10):
                column = f"{scope}_bytes_pruned_pct_u{slack}"
                row = max(fits, key=lambda r: (r[column], -r["packed_bytes_per_tile"]))
                record[f"{scope}_u{slack}_model"] = row["model"]
                record[f"{scope}_u{slack}_B_per_tile"] = row["packed_bytes_per_tile"]
                record[f"{scope}_u{slack}_bytes_pruned_pct"] = row[column]
        result.append(record)
    return result


def ladder(runs):
    shapes = [(1024, 64), (1024, 32), (1024, 16)]
    shapes.extend((states, bits) for states in (512, 256, 128, 64, 32, 16, 8)
                  for bits in (32, 16))
    models = {row["model"]: row for row in runs}
    return [dict(nominal_raw_B_per_tile=2 ** (22 - i), **models[f"abs-{states}-{bits}"])
            for i, (states, bits) in enumerate(shapes)]


def plot(runs, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    figure, axes = plt.subplots(2, 2, figsize=(10.4, 6.9), sharex=True, sharey=True)
    for ax, (scope, slack) in zip(axes.flat, (("all", 0), ("hut", 0), ("all", 10), ("hut", 10))):
        column = f"{scope}_bytes_pruned_pct_u{slack}"
        for prefix, color, label in (("patch", "#728395", "Elevation ranges"),
                                     ("abs", "#167a8d", "Absolute portals"),
                                     ("both", "#d98228", "Absolute + excess"),
                                     ("mixed", "#a15582", "Portals + patch ranges"),
                                     ("sparse", "#25713b", "Sparse exact")):
            xs = [r for r in runs if r["model"].startswith(prefix)]
            ax.scatter([max(4, r["packed_bytes_per_tile"]) for r in xs],
                       [r[column] for r in xs], s=19, color=color, label=label, zorder=3)
        frontier = front(runs, column)
        ax.step([max(4, r["packed_bytes_per_tile"]) for r in frontier],
                [r[column] for r in frontier], where="post", color="#263248",
                linewidth=1.15, alpha=.72, label="Measured Pareto front")
        ax.set_xscale("log", base=2)
        ax.set_ylim(0, 104)
        ax.grid(alpha=.22)
        ax.set_title(f"{'All 12 routes' if scope == 'all' else 'Four hut-scale routes'}"
                     f" · {'optimal incumbent' if slack == 0 else '10% above optimal'}")
        ax.set_xticks([4, 64, 1024, 16384, 262144],
                      ["0 B*", "64 B", "1 KiB", "16 KiB", "256 KiB"])
    handles, labels = axes[0, 0].get_legend_handles_labels()
    figure.legend(handles, labels, loc="lower center", ncol=3, frameon=False,
                  bbox_to_anchor=(.5, .008))
    figure.supxlabel("Mean retained payload per tile  ·  *zero plotted at 4 bytes", y=.109)
    figure.supylabel("Compressed fine terrain ruled out (%)", x=.019)
    figure.tight_layout(rect=(.04, .14, 1, 1))
    figure.savefig(path, dpi=180)
    plt.close(figure)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("logs", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--sparse-archive", type=Path, required=True)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    # The exact sparse archive stores the same graph used by the binary64 summary.
    runs, routes = load_runs(args.logs, args.sparse_archive.stat().st_size + 625 * 8)
    save(runs, args.output / "configurations.csv")
    save(routes, args.output / "by-route.csv")
    save(ladder(runs), args.output / "nominal-halving-ladder.csv")
    save(budget_table(runs), args.output / "encoded-halving-budgets.csv")
    frontiers = [dict(scope=scope, incumbent_above_optimum_pct=slack, **row)
                 for scope in ("all", "hut") for slack in (0, 5, 10)
                 for row in front(runs, f"{scope}_bytes_pruned_pct_u{slack}")]
    save(frontiers, args.output / "pareto-frontiers.csv")
    plot(runs, args.output / "frontier.png")


if __name__ == "__main__":
    main()
