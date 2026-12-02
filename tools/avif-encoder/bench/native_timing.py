#!/usr/bin/env python3
"""Single-thread native encode time per provider with each provider's preset (same libaom + fmavif.c)."""
import json, subprocess, numpy as np
import common as C
import parity_presets as P
res = {}
for p in C.PROVIDERS:
  ms = [C.native_encode(C.load_rgba(t), dict(P.preset(p), keep_ratio=0))[1] for t in C.manifest(p)]
  res[p] = dict(median=float(np.median(ms)), p90=float(np.percentile(ms, 90)), max=float(max(ms)), n=len(ms))
  print(p, {k: round(v, 1) for k, v in res[p].items()})
json.dump(res, open(C.RESULTS + '/native-timing.json', 'w'), indent=1)
