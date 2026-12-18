#!/usr/bin/env python3
"""results/pareto.json -> tiny/RESULTS.md. Tiny tiers are interpolated along their quality curve to libaom's q75 size."""
import json, os, numpy as np
HERE = os.path.dirname(os.path.abspath(__file__))
d = json.load(open(os.path.join(HERE, '..', 'results', 'pareto.json')))
keys = ['psnr', 'ssim', 'de_p99', 'line_de', 'edge_ret', 'ringing', 'stray', 'text_ssim', 'glyph_flip', 'ms_med']
tiers = ['tiny', 'tiny-bal', 'tiny-fast']
out = ['# Tiny AV1 tile encoder vs libaom (wasm)\n',
       f'Node/V8 wasm, decoded with libavif, {d.get("_meta", {}).get("tiles", "all")} tiles, PSNR capped at 60 dB; times: median per-tile ms at q75, encoders interleaved, best of rounds (the ms row is the q75 time, not interpolated). `tiny` = best-compression tier (effort 0), `tiny-bal` = balanced (effort 1), `tiny-fast` = fast (effort 2); all interpolated to the libaom q75 file size.',
       '`text_ssim` / `glyph_flip`: local SSIM and % of stroke pixels that flip dark/light/background, on stroke-dense regions (labels, numbers).\n',
       '| provider | metric | libaom q75 | tiny | tiny-bal | tiny-fast |', '|---|---|---|---|---|---|']
fr = ['\n## Frontier: size % of original / PSNR / glyph_flip % / median ms\n', '| provider | q | libaom | tiny | tiny-bal | tiny-fast |', '|---|---|---|---|---|---|']
for prov in [p for p in ['kartverket', 'swisstopo', 'ign', 'otm'] if p in d]:
    L = d[prov]['libaom']; tgt = L['75']['pct']
    def at(T, k):
        if k == 'ms_med': return T['75'][k]
        qs = sorted(T, key=int); return float(np.interp(tgt, [T[q]['pct'] for q in qs], [T[q].get(k, 0) for q in qs]))
    def iso(T):
        qs = sorted(T, key=int); return float(np.interp(L['75']['psnr'], [T[q]['psnr'] for q in qs], [T[q]['pct'] for q in qs]))
    for k in keys:
        out.append(f"| {prov} | {k} | {L['75'][k]:.3g} | " + ' | '.join(f"{at(d[prov][t], k):.3g}" for t in tiers) + ' |')
    out.append(f"| {prov} | size % at equal PSNR | {tgt:.1f} | " + ' | '.join(f"{iso(d[prov][t]):.1f} ({(iso(d[prov][t]) / tgt - 1) * 100:+.1f}%)" for t in tiers) + ' |')
    for q in sorted(L, key=int):
        f = lambda r: f"{r['pct']:.1f} / {r['psnr']:.2f} / {r.get('glyph_flip', 0):.2f} / {f"{r['ms_med']:.0f}" if 'ms_med' in r else '–'}"
        fr.append(f"| {prov} | {q} | {f(L[q])} | " + ' | '.join(f(d[prov][t][q]) for t in tiers) + ' |')
notes = ['\n## Operating points\n',
 '* Current runs sample one Tiny module at speedTune 0, 0.8 and 1. The classic operating points below describe the archived measurements.',
 '* Classic best (historical): full partition search, 8x8 transform split, palette (exact colour-map rate), CfL, directional chroma, RDOQ, intra edge filter on photo tiles. Smallest at equal PSNR on every layer; slower than libaom speed 7 except on swisstopo.',
 '* Classic balanced (historical): one SAD-ranked mode per block; stops splitting blocks that are both accurate and cheap (`spr`), learned 16x16 stop. About libaom speed 7 time on the map layers and 0.6x on swisstopo, 5-6% smaller on the map layers.',
 '* Classic fast (historical): looser learned stop, no 4x4 transform split on photo tiles, directional chroma behind a per-block screen (chosen from logged candidates). 0.33-0.7x libaom time.',
 '* Photo tiles (swisstopo) are detected by distinct-colour count (> 11000): deblocking on, CDEF tuned, edge filter on. Text metrics (`text_ssim`, `glyph_flip`) and ringing are reported at libaom\'s q75 file size in the first table.',
 '* Aerial photographs with fewer colours (forest, fields, snow: 2000-11000) are photo tiles too when under 15% of neighbouring luma pixels are equal and under 7% differ by 48+ levels (maps have flat fills or hard lines). On the 1016 tiles no map tile is reclassified (all cartography output byte-identical); on ign-ortho / ch-aerial 22 / 13 of 32 tiles switch, per-tile size at equal PSNR -7.7 / -3.4% (best), -26.5 / -9.5% (fast), 0.7-0.8x time. A 64-tile aerial holdout (other areas, same services; 8 + 1 tiles switch): -2.4 / -0.2% (best), -10.3 / -0.6% (fast).',
 '* libaom here is the unstripped wasm build (`fmavif-full.wasm`): the shipped lean module traps on 6 of 2080 tile/quality pairs at q55, outside the shipped presets (q65/q75) it was profiled for.']
import sys
sys.path.insert(0, HERE); import common as C
ext = []
mp = os.path.join(HERE, '..', 'results', 'pareto_more.json')
if os.path.exists(mp):
    m = json.load(open(mp)); allp = {**{k: v for k, v in d.items() if not k.startswith('_')}, **{k: v for k, v in m.items() if not k.startswith('_')}}
    order = C.PROVIDERS + [p for p in C.CARTO_MORE + C.AERIAL if p in allp and p not in C.PROVIDERS]
    ext = ['\n## Extended map sample\n',
           f'All {sum(1 for _ in order)} layers, {m.get("_meta", {}).get("tiles", "?")} extra tiles (other styles of the same agencies, IGN SCAN 25 Touristique, NGI Belgium, the BAS Antarctic basemap, '
           'slope / hillshade layers and the app\'s own steepness rendering; aerial imagery as a tie-breaker only). Size at equal PSNR vs libaom speed 7 q75; '
           'median ms at q75; text and ringing metrics are deltas vs libaom at libaom\'s q75 file size (text_ssim higher = better, glyph_flip / ringing lower = better).\n',
           '| layer | class | tiles | libaom ms | tiny | tiny-bal | tiny-fast | Δtext_ssim (best/fast) | Δglyph_flip pp (best/fast) | Δringing (best/fast) |', '|---|---|---|---|---|---|---|---|---|---|']
    agg = {}
    for prov in order:
        P = allp[prov]; L = P['libaom']; tgt = L['75']['pct']
        def iso(T):
            qs = sorted(T, key=int); return float(np.interp(L['75']['psnr'], [T[q]['psnr'] for q in qs], [T[q]['pct'] for q in qs])) / tgt * 100 - 100
        def at(T, k):
            qs = sorted(T, key=int); return float(np.interp(tgt, [T[q]['pct'] for q in qs], [T[q].get(k, 0) for q in qs]))
        n = len(C.manifest(prov))
        cells = [f"{iso(P[t]):+.1f}% / {P[t]['75']['ms_med']:.0f}" for t in tiers]
        dt = lambda k, f: ' / '.join(f.format(at(P[t], k) - L['75'][k]) for t in ('tiny', 'tiny-fast'))
        ext.append(f"| {prov} | {C.kind(prov)} | {n} | {L['75']['ms_med']:.0f} | " + ' | '.join(cells) + f" | {dt('text_ssim', '{:+.4f}')} | {dt('glyph_flip', '{:+.2f}')} | {dt('ringing', '{:+.3f}')} |")
        for t in tiers: agg.setdefault((C.kind(prov), t), []).append((iso(P[t]), P[t]['75']['ms_med'] / L['75']['ms_med']))
    ext += ['', '| class | tier | mean size at equal PSNR | mean time vs libaom |', '|---|---|---|---|']
    for (k, t), v in agg.items(): ext.append(f'| {k} | {t} | {np.mean([a for a, _ in v]):+.1f}% | {np.mean([b for _, b in v]):.2f}x |')
open(os.path.join(HERE, '..', 'tiny', 'RESULTS.md'), 'w').write('\n'.join(out + fr + ext + notes) + '\n')
print('\n'.join(out + fr))
