#!/usr/bin/env python3
"""Turns results/pareto.json into tiny/RESULTS.md (tiny interpolated to libaom q75 size) and a per-provider frontier table."""
import json, os, numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, '..', 'results', 'pareto.json')))
keys = ['psnr', 'ssim', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'text_ssim', 'glyph_flip', 'ms_med']
out = ['# Tiny AV1 tile encoder vs libaom (wasm)\n',
       'Both run in Node/V8 wasm; decoded with libavif; 12 stratified tiles per provider. `tiny` is interpolated along its quality curve to the libaom q75 file size.',
       '`text_ssim` / `glyph_flip` are measured on stroke-dense regions (labels, numbers): local SSIM and % of stroke pixels that flip between dark/light/background after encoding.\n',
       '| provider | metric | libaom q75 | tiny @ same size |', '|---|---|---|---|']
fr = ['\n## Frontier (size % of original / PSNR / glyph_flip % / median ms)\n', '| provider | q | libaom | tiny |', '|---|---|---|---|']
for prov in ['kartverket', 'swisstopo', 'ign', 'otm']:
    L, T = d[prov]['libaom'], d[prov]['tiny']
    qs = sorted(T, key=int); pct = [T[q]['pct'] for q in qs]; tgt = L['75']['pct']
    at = lambda k: float(np.interp(tgt, pct, [T[q].get(k, 0) for q in qs]))
    for k in keys:
        if k in L['75']: out.append(f"| {prov} | {k} | {L['75'][k]:.3g} | {at(k):.3g} |")
    b = float(np.interp(L['75']['psnr'], [T[q]['psnr'] for q in qs], pct))
    out.append(f"| {prov} | bytes @ equal PSNR (% of original) | {tgt:.1f} | {b:.1f} ({(b / tgt - 1) * 100:+.1f}%) |")
    for q in qs:
        if q in L:
            f = lambda r: f"{r['pct']:.1f} / {r['psnr']:.2f} / {r.get('glyph_flip', 0):.2f} / {r['ms_med']:.0f}"
            fr.append(f"| {prov} | {q} | {f(L[q])} | {f(T[q])} |")
open(os.path.join(HERE, '..', 'tiny', 'RESULTS.md'), 'w').write('\n'.join(out + fr) + '\n')
print('\n'.join(out + fr))
