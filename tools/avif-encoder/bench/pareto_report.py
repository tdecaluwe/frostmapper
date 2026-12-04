#!/usr/bin/env python3
"""results/pareto.json -> tiny/RESULTS.md. Tiny tiers are interpolated along their quality curve to libaom's q75 size."""
import json, os, numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, '..', 'results', 'pareto.json')))
keys = ['psnr', 'ssim', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'text_ssim', 'glyph_flip', 'ms_med']
tiers = ['tiny', 'tiny-bal', 'tiny-fast']
out = ['# Tiny AV1 tile encoder vs libaom (wasm)\n',
       'Node/V8 wasm, decoded with libavif, 12 stratified tiles per provider, PSNR capped at 60 dB. `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.',
       '`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).\n',
       '| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |', '|---|---|---|---|---|---|']
fr = ['\n## Frontier: size % of original / PSNR / glyph_flip % / median ms\n', '| provider | q | libaom | tiny | tiny-bal | tiny-fast |', '|---|---|---|---|---|---|']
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
notes = ['\n## Operating points\n',
 '* `dist/tiny.wasm` (best): full partition search. Smaller than libaom on Kartverket and OpenTopoMap, a few % larger on IGN and swisstopo, about 1.5-1.6x libaom time on the map layers.',
 '* `dist/tiny-fast.wasm` (`-DTINY_FAST`): stops splitting blocks that are already good enough; same time as libaom wasm on the map layers, 1-7% larger than the best tier.',
 '* swisstopo (photo tiles, detected by colour count; deblocking on, CDEF off): 1.4-1.5x faster than libaom wasm, about 5% larger at equal PSNR. ADST (mode default, ~0.5%) and an all-types search (-0.3%) do not explain the gap; libaom\'s shipped preset gives byte-identical files with rect/AB/1-to-4 partitions and rect transforms disabled, so those are not the cause either.',
 '* Sub-20 ms per tile is not reached by either tier.']
open(os.path.join(HERE, '..', 'tiny', 'RESULTS.md'), 'w').write('\n'.join(out + fr + notes) + '\n')
print('\n'.join(out + fr))
