"""Summarize the cold and warm node costs of the destination-bound benchmark."""
import argparse
import json
import re
import statistics
from pathlib import Path


def summary(log):
    rows = re.findall(r"base_nodes=(\d+) query_nodes=(\d+) base_ms=([\d.]+) query_ms=([\d.]+)", log)
    baseline = sum(int(base) for base, _, _, _ in rows)
    warm = sum(int(query) for _, query, _, _ in rows)
    prep = re.findall(r"destination_prep_nodes=(\d+) destination_prep_ms=([\d.]+)", log)
    preprocessed = sum(int(nodes) for nodes, _ in prep)
    return {
        "queries": len(rows),
        "destinations": len(prep),
        "baseline_nodes": baseline,
        "warm_nodes": warm,
        "preprocessing_nodes": preprocessed,
        "aggregate_warm_reduction": 1 - warm / baseline,
        "mean_per_query_reduction": statistics.fmean(1 - int(query) / int(base) for base, query, _, _ in rows),
        "aggregate_reduction_including_preprocessing": 1 - (warm + preprocessed) / baseline,
        "baseline_median_ms": statistics.median(float(ms) for _, _, ms, _ in rows),
        "warm_median_ms": statistics.median(float(ms) for _, _, _, ms in rows),
        "preprocessing_ms": [float(ms) for _, ms in prep],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("log", type=Path)
    parser.add_argument("--expect", type=int)
    args = parser.parse_args()
    result = summary(args.log.read_text())
    if args.expect is not None and args.expect != result["queries"]:
        parser.error(f"expected {args.expect} finished queries, found {result['queries']}")
    print(json.dumps(result, indent=2))
