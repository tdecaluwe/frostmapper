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
 '* `dist/tiny.wasm` (best, effort 0): full partition search, 8x8 transform split, palette, CfL, intra edge filter on photo tiles. Smaller than libaom speed 7 at equal PSNR on the map layers and faster than it everywhere; swisstopo is the one layer where libaom s7 is still slightly smaller.',
 '* `dist/tiny-bal.wasm` (effort 1): one SAD-ranked mode per block; stops splitting blocks that are both accurate and cheap (`spr`).',
 '* `dist/tiny-fast.wasm` (effort 2): looser early stop on distortion alone and no 4x4 transform split on photo tiles; the fastest tier, largest on IGN (dense text) where the skipped 16x16 -> 8x8 search matters most.',
 '* Photo tiles (swisstopo) are detected by distinct-colour count (> 11000): deblocking on, CDEF tuned, edge filter on. Text metrics (`text_ssim`, `glyph_flip`) and ringing are reported at libaom\'s q75 file size in the first table.']
open(os.path.join(HERE, '..', 'tiny', 'RESULTS.md'), 'w').write('\n'.join(out + fr + notes) + '\n')
print('\n'.join(out + fr))
