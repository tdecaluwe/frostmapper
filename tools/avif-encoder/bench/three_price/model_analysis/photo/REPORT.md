# Folding the photo work (cb69661) into the three-price encoder

(frozen on request before all variants finished; numbers are size at equal quality against src_R on kodak2 = 69 Kodak crops and the 119 development map tiles,
q 20,35,50,65,80,92 at s 1,0.8,0.6,0.35; held-out tiles and kodim01 not used)

## Inventory
| change (commit) | where | kind | in TP? | variant |
|---|---|---|---|---|
| local content measurement per 64x64 (1f5d22e..faf126d, a6dc63e) | photo_policy.hpp measure_content | measure | no equivalent | needed by most below |
| frame filter targets: deblock, CDEF, damping blended by local content | encode_frame | filter | TP forces deblock 4/2/0 by q | F1 (exact), F2 (starts from TP levels) |
| intra-edge-filter header bit from mean edge share instead of colour count | encode_frame | filter/syntax | TP: colour count > 11000 | I1 |
| lambda x (1 + .55 pressure) | superblock loop | RDO | none | P1 |
| lambda residual rate share | superblock loop | RDO | none | R1 (stop part), R2 (gradient part) |
| tile classes -> local draws: palette skip / forced modes / coarse level + stop / low-colour density | several | search scope | TP still has g_photo, g_lowcol | L1 / L2 / L12 / L16 |
| keep parent, skip identity, coarse chroma angles, try 64x64 parent | decide, eval_leaf | effort | duplicates TP split rule and options | S1 / S2 / S4 / S8 |
| photo share tuning, PhotoTrialBudget, budget transfer, bought 16->8 split (ecf42df, ff15d1f) | speed policy | effort | duplicates the TP controller; its hooks (block budget) do not exist in TP | not ported |
| fractional RGB->YUV transform targets (cb69661) | TransformTarget, code_plane | quality/RDO | none | T |
| CfL syntax price when DC deferred (cb69661) | eval_leaf chroma | RDO | none (TP has chroma_detail guard) | C1 |
| CfL at high contrast: 64-bit slope, smaller radius, uvd/palette penalties | eval_leaf | overflow/RDO | already widened; radius is 0 in TP | not ported |
| one-level DC on skipped 32x32 | decide | quality | none | DS |
| V/H chroma copy on skipped 64x64 | after decide | quality | none | UV |
| hidden transparent tail coded as skips (lossless alpha) | tavif.c, superblock loop | bytes + speed | none | HT |
| byte-identical speedups | several | speed | see own section | tp_speed |

## Results per idea (ALL = mean over all cells, objective = size% + 0.1*work%)
- **T fractional targets: fold in as is.** Kodak -1.14 % (q92 -4.8 %, q80 -1.3 %, q65 -0.8 %, nothing below q50), work +0.2 %. Maps -0.01 %, 90 % of
  files byte-identical, 0.0 % of cells >1 % worse; only ch-winter / ign-ortho / swisstopo / otm change at all. Worst Kodak cell kodim20_512_0 q80 +5 %: 1 kB sky tile at 43.5 dB.
- **F filters.** F1 (photo branch's exact blend): Kodak -2.03 %, maps lose on ign +0.21, kv-grey +0.18, ch-relief 7.5 % cells >1 % worse.
  F2 (blend starts from TP's own levels): Kodak -2.11 %, but relief tiles lose (ch-relief 14.6 %, bas 9.2 % of cells >1 % worse).
  Root cause: the blend weakens filters on shaded relief relative to *line-work* levels, while TP's level on those tiles is already the weak photo-class one, so it is reduced twice.
  F3 (only the gradient/photo part, relief part dropped): Kodak -2.11 % (q20 -4.7 %), maps -0.32 %, nine layers unchanged byte for byte or better, no layer worse. One tile (swisstopo_forest_16_34059) +3.3 % at q65: its deblock goes 6 -> 4. F4 = F3 never weakening deblock.
- **I1 intra edge filter bit: reject.** Kodak +0.00 %, maps +0.10 % (kartverket +0.48, kv-grey +0.43, ign +0.33).
- F4 vs F3: no difference (0.00 %), so F3, the simpler one, stays. The single q65 loss (swisstopo_forest_16_34059) is not deblocking but chroma CDEF (keeping TP's
  chroma strength there: -0.19 % on photo-like maps at q65, but +0.21 % at q80); the same tile gains 8-9 % at q20-35. Left as is.
  Each part of the filter target was reset to TP's value in turn (s1, q50/65/80): Kodak loses +0.05 luma deblock, +0.19 chroma deblock, +0.41 luma CDEF primary,
  +0.22 luma secondary, +0.03 chroma primary, +0.03 chroma secondary, +0.88 CDEF damping. No part is dead weight on Kodak; none hurts maps on average.
- **P1 lambda x (1 + .55 pressure): fold in (small).** Kodak -0.23 % (q20 -0.5 %), maps -0.05 %, no layer worse, 0.1 % of map cells >1 % worse, ign-ortho -0.35 %.
- **R1 lambda x (1 + .40 stop^2) (stop = locally measured share of superblocks where small gradients vanish under quantisation): fold in.** Kodak -0.77 % (q20 -2.6 %, q35 -1.5 %, q50 -0.35 %, finer: 0), work -1.1 %; maps -0.04 %, no layer worse.
- **R2 lambda x (1 + .20 refinement (1 - stop)): fold in.** Kodak -0.18 % (evenly over q), maps -0.05 %, no layer worse.

## Byte-identical speedups from cb69661 / ff15d1f in TP (tp_speed)
Ported: smaller edge filter reading from the source (native + WASM), exact 45/135 degree predictions by row copies, removable-tail rate = running total and grouped zero runs in rdoq,
first transform written straight to its destination, 32x32 eob=0 reuses the residual energy, constant luma edges scored once, DC chroma from adjacent samples only (edges built only when a directional chroma search runs),
four stored DC values for 64x64 chroma, slope 0 reuses the DC score, inverse DCT for the low 2x2 corner; WASM only: joint smooth/Paeth scoring, SIMD gradient sums.
Work counters are charged exactly as before, so decisions and bytes do not change: native 192/192 files identical to src_R, WASM 192/192 (32 tiles, q25/60/90, s1/0.5).
Callgrind, 8 tiles (1 Kodak, 7 layers) x q40/75, instructions inside the encode call:
| speed | src_R | with speedups | saving |
|---|---|---|---|
| s1 | 120.0 M per tile | 115.5 M | -3.8 % |
| s0.5 | 253.4 M | 240.5 M | -5.1 % |
WASM wall clock, 9 repeats on a loaded machine (indicative): s1 18.2 -> 17.2 ms, s0.5 49.0 -> 48.3 ms; -O3 instead of -O2 a further 1.5-7 % for 11 kB gzip.
- **DS one-level DC on skipped 32x32: not worth it.** All 4512 files byte-identical to src_R. Counted, not assumed: the port reaches 75/33/29 candidate blocks at q20/50/80 (s1, 119 map tiles)
  and all fail the gain test; the original cb69661 behaves the same on these tiles (0 refinements in 357 encodes). 150 lines for a case that does not occur here.
- **A1 = T + F3 + P1 + R1 + R2 together:** Kodak **-3.90 %** (q20 -7.2, q35 -4.9, q50 -2.1, q65 -1.8, q80 -2.6, q92 -4.8), work -1.2 %, 1.4 % of cells >1 % worse vs 88.6 % >1 % better.
  Maps **-0.44 %**: swisstopo -1.42, ch-winter -1.54, ign-ortho -1.23, ch-relief -0.99, the other eight layers within +-0.03 %; 0.7 % of cells >1 % worse, no tile worse than +0.02 % averaged over its q.
- Remaining weak spot of A1: q65 on aerial photos (ign-ortho +0.62, swisstopo +0.43; layer means stay -1.2/-1.4). Resetting single filter parts at s1 points at the chroma CDEF strength,
  which the photo curve sets to 2-3 at q65 where TP uses 1. **Mitigation:** curve points for chroma CDEF 2/3/4 -> 1/2/3 at qindex 76/100/128 (variant A5 vs A1): q65 ch-winter -0.25, swisstopo -0.35, ign-ortho -0.11,
  Kodak q65 -0.04, everything else unchanged. Adopted.
- **RB: the rate terms without their speed dependence.** The photo branch weights continuous tone fully only below speed ~0.51-0.56 (a ramp of its stock budget policy). Using it at every speed
  is better on both sets than R1+R2 (Kodak -1.04 % alone, against -0.77 and -0.18; maps -0.15 against -0.04 and -0.05; no layer worse) and makes the R2 term redundant. Adopted as
  lambda x (1 + .55 pressure + .40 max(vanishing, tone)^2). Side effect: at a given q, photos come out ~0.2 dB lower and ~4.6 % smaller; the gain is at equal quality.
- **UV chroma copy on skipped 64x64: not folded in.** 4 of 2256 files change (one nve-steep tile -2.4 % at q20/35 and one ngi cell -1.1 %), never a loss, 60 lines. Harmless, but the evidence is one tile. Optional.
- **HT hidden transparent tail as plain skips: fold in.** All files byte-identical in size and visible error; deterministic work -2.5 % on nve-steep (only layer with trailing fully transparent superblocks), 0 elsewhere.
- HT check: all 54 nve-steep outputs byte-identical with and without; callgrind -1.05 % on nve-steep (9 tiles, q60, s1+0.5).
- **C1 CfL syntax price: reject.** Kodak -0.05 % (noise: 1.6 % of cells >1 % worse, 2.8 % better), maps 0.00 %.
- **L1 local palette skip as in the photo branch: reject.** Kodak -0.41 %, but kv-grey +13.3 %, kartverket +1.4, ch-winter +1.2, swisstopo +1.0, ign +0.7 (it treats shaded relief as "no palette needed").
- **L2 local forced modes: reject.** Kodak -0.22 %, but ign-ortho +3.6 %, kv-grey +0.7, ch-winter +0.7, swisstopo +0.5.
  Mitigation under test: keep the tile class and only *add* photo treatment where the measured continuous-tone weight is high (U1 palette, U2 modes, U12 coarse level + stop rule).
- **L12 local coarse level + stop rule: reject.** Kodak +1.2 %, maps +1.3 % (ign-ortho +6.1, ch-winter +2.6, swisstopo +2.4). These interact with TP's fitted split rule and tables.
- **L16 local low-colour density: reject.** Kodak +0.02 %, maps 0.00 % (ch-relief +0.11, kv-grey -0.16, ngi cells +-5 %): no gain to pay for the change.
- S1 keep parent: reject, Kodak -0.01 %, maps 0.00 % (duplicates TP's split rule). S4 coarse chroma angles: reject, Kodak -0.05 %, maps 0.00 %.
- S2 skip identity transforms (unfinished, promising): Kodak -0.36 % (work -3.0 %), maps 0.00 %. S8 try 32x32 parents (unfinished, promising): Kodak -0.65 % (size -0.95, work +3.1 %; 7.9 % of cells >1 % worse), maps 0.00 %. Not in src_final.

## What the photo branch itself gains (own local slope, no work available, equal speed setting; versus a0b1df0)
cb69661: Kodak -6.1 %, but maps kv-grey +6.8, ign-ortho +5.6, kartverket +2.5, ch-winter +1.1, ign +1.0, swisstopo +0.8 %. First step 1f5d22e (filters, partition shortcuts): Kodak -2.2 %, maps no layer worse.
Only a0b1df0, 1f5d22e and cb69661 were measured; the steps in between were cut by the freeze.

## Frozen src_final
Contents: T, F3 with the chroma CDEF mitigation (A5), lambda term P1+RB, HT, byte-identical speedups. The transform target now also charges its real work (two error passes per superblock, one per block trial).
Kodak kodak2, exactly src_final (G3) vs src_R: -3.79 % objective, size -3.73 %, work -0.6 %; q20 -7.3, q35 -4.9, q50 -2.1, q65 -1.4, q80 -2.4, q92 -4.6; 1.9 % of cells >1 % worse, 85.9 % >1 % better.
**Maps for exactly src_final were NOT measured** (run stopped at the freeze). Nearest: A1 table above (R1+R2 instead of RB, no chroma CDEF mitigation, target work not charged).
RB beat R1+R2 when each ran alone, but not inside the combination: src_final vs A1 on Kodak is size +0.05 %, objective +0.12 % (mostly the newly charged work). Keeping RB rests on simplicity and the solo map numbers.
Callgrind (8 tiles, q40/75), src_final without HT vs src_R: s1 120.0 -> 117.6 M (-2.0 %), s0.5 253.4 -> 245.8 M (-3.0 %).
Checks: plain build 192/192 files identical to src_R's; WASM = native 192/192 for the three-price build; plain WASM 48/48 identical; final.diff applied to src_R reproduces src_final (av1.c tail separately in final_av1_tail.diff).
WASM size +7.2 kB gzip (three-price, 8 bit). Fitted tables not refitted.
Process note: one filter-component batch briefly ran 8 processes, above the agreed limit; its results are deterministic and unaffected.

## Unfinished
1. Maps for exactly src_final; dense q grid (16..94 step 6) to check the slope-based numbers, since lambda moves bytes and PSNR together; the 69 Kodak crops not used for choices (tools/kodakB.txt, control rows ready). Script: tools/queue5.sh.
2. S2 and S8 on top of src_final. 3. U1/U2/U12: photo treatment only added to the tile class (binaries built, never run).
4. RB against R1+R2 inside the combination. 5. Intermediate photo-branch steps. 6. UV chroma copy (optional).
