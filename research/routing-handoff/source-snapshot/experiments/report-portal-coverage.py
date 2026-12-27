"""Summarize the retained-summary coverage and missing-tile experiments."""

import argparse
import csv
from pathlib import Path
from statistics import mean


def fields(line):
    return dict(token.split("=", 1) for token in line.split())


def rows_for(directory):
    for path in sorted(directory.glob("*.log")):
        lines = path.read_text().splitlines()
        if len(lines) != 15:
            raise ValueError(f"Incomplete configuration {path}")
        header = fields(lines[0])
        kind, states, layout, percent, *extra = path.stem.split("-")
        retained = int(header.get("retained_tiles", header["tiles"]))
        area = int(header["tiles"])
        fine_bytes = int(header["fine_bytes"])
        unknown_bytes = int(header.get("unknown_fine_bytes", 0))
        records = [fields(s) for s in lines[1:13]]
        if [int(r["pair"]) for r in records] != list(range(12)):
            raise ValueError(f"Unexpected route IDs in {path}")
        fallback = extra[0] if extra else "hub" if kind == "hub" else "horizontal"
        row = dict(model=path.stem, states=int(states), layout=layout, fallback=fallback,
                   requested_coverage_pct=int(percent), cached_tiles=retained, total_tiles=area,
                   retained_bytes=int(header["packed_bytes"]), fine_bytes=fine_bytes,
                   fine_bytes_on_uncached_tiles=unknown_bytes,
                   bytes_per_cached_tile=int(header["packed_bytes"]) / retained if retained else 0,
                   graph_arcs=int(header["edges"]), build_wall_ms=float(header["build_wall_ms"]),
                   query_wall_ms=float(fields(lines[13])["query_wall_ms"]),
                   peak_rss_kib=int(fields(lines[14])["peak_kib"]))
        for name, routes in (("all", records), ("hut", records[6:10])):
            for i, slack in enumerate((0, 5, 10)):
                skipped = mean(int(r[f"bytes{i}"]) for r in routes)
                skipped_uncached = mean(int(r.get(f"unknown_bytes{i}", 0)) for r in routes)
                row[f"{name}_bytes_pruned_pct_u{slack}"] = 100 * skipped / fine_bytes
                row[f"{name}_tiles_pruned_pct_u{slack}"] = 100 * mean(
                    int(r[f"tiles{i}"]) for r in routes
                ) / area
                row[f"{name}_uncached_bytes_pruned_pct_u{slack}"] = (
                    100 * skipped_uncached / unknown_bytes if unknown_bytes else ""
                )
        yield row


def plot(records, path):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    figure, axes = plt.subplots(1, 2, figsize=(9.4, 4.2), sharey=True)
    for ax, slack in zip(axes, (0, 10)):
        for states, color in ((64, "#147987"), (128, "#d27827"), (256, "#5a5797")):
            family = [r for r in records if r["states"] == states and r["model"].startswith("coverage-")]
            for layout, line, marker in (("cluster", "-", "o"), ("spread", "--", "s")):
                points = sorted(
                    (r for r in family if r["layout"] == layout or r["requested_coverage_pct"] in (0, 100)),
                    key=lambda r: r["requested_coverage_pct"],
                )
                ax.plot([r["requested_coverage_pct"] for r in points],
                        [r[f"hut_bytes_pruned_pct_u{slack}"] for r in points],
                        linestyle=line, marker=marker, color=color, markersize=4,
                        label=f"{states} states · {layout}")
        ax.set_title("Optimal incumbent" if slack == 0 else "Incumbent 10% above optimum")
        ax.set_xlabel("Tiles with retained summaries (%)")
        ax.set_xlim(0, 100)
        ax.set_ylim(0, 100)
        ax.grid(alpha=.23)
    axes[0].set_ylabel("Fine terrain bytes ruled out (%)")
    handles, labels = axes[0].get_legend_handles_labels()
    figure.legend(handles, labels, loc="lower center", ncol=3, frameon=False,
                  bbox_to_anchor=(.5, .003), fontsize=9)
    figure.tight_layout(rect=(0, .16, 1, 1))
    figure.savefig(path, dpi=180)
    plt.close(figure)


def write_csv(path, records):
    with path.open("w", newline="") as stream:
        writer = csv.DictWriter(stream, fieldnames=records[0])
        writer.writeheader()
        writer.writerows(records)


def frontier(records):
    for layout in ("cluster", "spread"):
        eligible = [r for r in records if r["layout"] == layout or r["requested_coverage_pct"] in (0, 100)]
        for route_set in ("all", "hut"):
            for slack in (0, 5, 10):
                score = f"{route_set}_bytes_pruned_pct_u{slack}"
                best = -1
                for row in sorted(eligible, key=lambda r: (r["retained_bytes"], -r[score])):
                    if row[score] > best + 1e-10:
                        yield dict(frontier_layout=layout, route_set=route_set,
                                   incumbent_above_optimum_pct=slack, bytes_pruned_pct=row[score], **row)
                        best = row[score]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("output", type=Path)
    parser.add_argument("logs", type=Path, nargs="+")
    parser.add_argument("--plot", type=Path)
    parser.add_argument("--frontier", type=Path)
    args = parser.parse_args()
    records = [row for source in args.logs for row in rows_for(source)]
    if not records:
        raise ValueError("No completed coverage logs")
    write_csv(args.output, records)
    if args.plot:
        plot(records, args.plot)
    if args.frontier:
        write_csv(args.frontier, list(frontier(records)))


if __name__ == "__main__":
    main()
