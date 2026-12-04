#!/usr/bin/env python3
"""results/pareto.json -> tiny/RESULTS.md. Tiny tiers are interpolated along their quality curve to libaom's q75 size."""
import json, os, numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, '..', 'results', 'pareto.json')))
keys = ['psnr', 'ssim', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'text_ssim', 'glyph_flip', 'ms_med']
tiers = ['tiny', 'tiny-fast']
out = ['# Tiny AV1 tile encoder vs libaom (wasm)\n',
       'Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier, `tiny-fast` = fast tier; both interpolated to the libaom q75 file size.',
       '`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).\n',
       '| provider | metric | libaom q75 | tiny | tiny-fast |', '|---|---|---|---|---|']
fr = ['\n## Frontier: size % of original / PSNR / glyph_flip % / median ms\n', '| provider | q | libaom | tiny | tiny-fast |', '|---|---|---|---|---|']
for prov in ['kartverket', 'swisstopo', 'ign', 'otm']:
    L = d[prov]['libaom']; tgt = L['75']['pct']
    def at(T, k):
        qs = sorted(T, key=int); return float(np.interp(tgt, [T[q]['pct'] for q in qs], [T[q].get(k, 0) for q in qs]))
    def iso(T):
        qs = sorted(T, key=int); return float(np.interp(L['75']['psnr'], [T[q]['psnr'] for q in qs], [T[q]['pct'] for q in qs]))
    for k in keys:
        out.append(f"| {prov} | {k} | {L['75'][k]:.3g} | " + ' | '.join(f"{at(d[prov][t], k):.3g}" for t in tiers) + ' |')
    out.append(f"| {prov} | size % at equal PSNR | {tgt:.1f} | " + ' | '.join(f"{iso(d[prov][t]):.1f} ({(iso(d[prov][t]) / tgt - 1) * 100:+.1f}%)" for t in tiers) + ' |')
    for q in sorted(L, key=int):
        f = lambda r: f"{r['pct']:.1f} / {r['psnr']:.2f} / {r.get('glyph_flip', 0):.2f} / {r['ms_med']:.0f}"
        fr.append(f"| {prov} | {q} | {f(L[q])} | " + ' | '.join(f(d[prov][t][q]) for t in tiers) + ' |')
open(os.path.join(HERE, '..', 'tiny', 'RESULTS.md'), 'w').write('\n'.join(out + fr) + '\n')
print('\n'.join(out + fr))
