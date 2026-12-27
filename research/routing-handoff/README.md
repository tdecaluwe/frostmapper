# Frostmapper routing research handoff

[Continuation prompt](CONTINUATION-PROMPT.md)

The production target is end-to-end JavaScript in a static browser app. That includes reading terrain tiles, generating and caching lower bounds, pruning, and verifying the exact fine-graph route. It needs to work on a phone without a routing server or an offline world index. The native programs here are reference implementations and benchmark evidence for a JavaScript port.

## What is here

- [Progressive portal report](results/Frostmapper-progressive-portals.pdf) and [source and raw results](results/Frostmapper-progressive-portals-and-data.zip). The leading hut-scale candidate used a 68-state, 16-bit base and directly refined promising tiles with independently readable 260-state records.
- [Cache coverage report](results/Frostmapper-portal-coverage.pdf), [raw results](results/Frostmapper-portal-coverage-and-data.zip), and [retained-storage budgets](results/portal-retention/encoded-halving-budgets.csv). These cover sparse cache behavior, conservative fallbacks, and the measured Pareto front.
- [Earlier routing study](results/Frostmapper-routing-study.pdf), [coarse-to-fine measurements](results/Frostmapper-coarse-to-fine.pdf), and [streamed routing measurements](results/Frostmapper-streamed-routing.pdf).
- [Browser benchmark](browser-benchmark/dist/index.html) and [terrain extract downloader](terrain-downloader/dist/index.html). The browser benchmark has a JavaScript fine-grid solver and optional WebGPU bounds. The progressive portal solver and its on-device summary construction are the next JavaScript work.
- [Historical routing worktree](source-snapshot/) and [earlier patch series](patches/). This snapshot comes from an older partial checkout. It contains the working versions of the routing, terrain, and benchmark changes. Use it to compare and port changes onto current Frostmapper. The patch series contains overlapping stages of the research.
- [Fixture metadata and reference results](fixtures/). The input is the 8 m, 6,251 × 6,251 Tafjordfjella raster. Preparation instructions and source extract checksum are in the [terrain benchmark notes](source-snapshot/docs/tafjordfjella-routing-benchmark.md).

The branch carries code, documentation, results, and small reference files. The large Mapterhorn extracts, raw raster, browser terrain chunks, and compiled native indexes are separate reproducible inputs. The saved browser manifests are provided for inspection in the fixtures directory.

## Run the existing browser benchmark locally

Run these commands from the handoff directory with the prepared NumPy raster and its matching JSON metadata. The Python and NumPy commands regenerate the **historical benchmark fixtures**. The browser benchmark reads the resulting files and runs the search in JavaScript.

```sh
python browser-benchmark/encode-terrain.py tafjordfjella-8m.npy browser-benchmark/dist/terrain
python browser-benchmark/encode-sorted-tiles.py tafjordfjella-8m.npy browser-benchmark/dist/terrain-tiles-v1
python -m http.server 8000 --directory browser-benchmark/dist
```

Open the local server on a modern browser. The standalone extract downloader is also served over HTTP. The browser benchmark needs a secure context for WebGPU, such as localhost or HTTPS. For the native reproduction commands and expected shortcut and fine-terrain archives, see the [progressive portal runbook](source-snapshot/docs/tafjordfjella-progressive-portals.md).

The browser prototype runs the original benchmark profile. The native progressive results are screening measurements with supplied incumbents. The next milestone is a phone measurement of progressive JavaScript routing from raw terrain with actual network requests, memory use, and exact-route verification.
