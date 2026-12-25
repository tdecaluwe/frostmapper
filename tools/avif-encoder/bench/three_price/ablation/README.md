# What each tool of the three-price encoder brings

Measured on e2ec9e0c, 25 December 2026: one tool switched off at a time, prices and forecasts not fitted again. Written to order a port, so it asks what
an encoder without the tool loses, not what the tool could bring after tuning.

- **Pictures**: 52 map tiles of 256x256 (4 of each of 13 layers), 4 Kodak tiles (4:4:4), 12 crops of film and game frames of 512x384 (4:2:0).
- **Numbers**: % more bytes without the tool, at equal PSNR (on the slope of the picture's own curve between neighbouring qualities, at most .25 per dB)
  and equal counted work (the difference in work converted at the encoder's own exchange between its settings). Each quality weighs the same. Four numbers: settings 1 / .8 / .5 / 0.
- **gzip**: bytes the WebAssembly module (149 332) shrinks without the code; · where the switch leaves the code in or it is under 160. Parts share code: they do not add up.
- **Noise**: .1 on maps, .4 on Kodak and film. nve-steep has steps of 10 to 20 dB between neighbouring qualities: its numbers, large for palettes and GBR, give a direction only.

## Lossy

| off | switch | maps 10–40 | maps 50–60 | Kodak 10–40 | film 10–40 | gzip |
|---|---|---|---|---|---|---|
| palettes, all | PAL | 7.8 / 7.3 / 7.4 / 7.3 | 16.6 / 14.4 / 13.0 / 12.6 | 0.0 / 0.0 / -0.3 / 0.1 | 0.0 / 0.1 / 0.0 / 0.0 | 7838 |
| luma palettes | PALY | 5.3 / 4.7 / 4.4 / 4.3 | 12.4 / 10.0 / 8.7 / 7.9 | 0.0 / 0.1 / -0.2 / 0.2 | 0.0 / 0.1 / 0.0 / 0.1 | 2010 |
| chroma palettes | PALUV | 4.7 / 4.3 / 4.4 / 4.3 | 11.0 / 9.2 / 8.6 / 8.4 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 1083 |
| chroma from luma | CFL | 3.1 / 3.1 / 3.1 / 3.0 | 5.5 / 5.1 / 5.4 / 5.3 | 0.6 / 0.3 / 0.3 / 0.5 | 2.2 / 1.8 / 1.4 / 1.2 | 1305 |
| trellis (levels chosen by rate), with its rounding | RDOQ | 3.5 / 2.6 / 2.2 / 1.8 | 2.8 / 2.4 / 1.8 / 1.7 | 5.7 / 3.1 / 2.7 / 2.6 | 5.2 / 5.1 / 3.8 / 3.3 | 3435 |
| G, B, R planes where they are smaller | GBR | 3.5 / 3.2 / 3.3 / 3.1 | 4.1 / 4.3 / 4.4 / 4.4 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | · |
| directional modes, all 8 | DIRECT | 0.8 / 1.3 / 2.5 / 3.4 | 0.9 / 1.0 / 2.1 / 2.5 | 1.4 / 2.4 / 4.1 / 5.5 | 1.5 / 3.6 / 6.5 / 7.5 | 1046 |
| the 6 oblique directions | SLANT | 0.8 / 1.1 / 2.2 / 3.0 | 0.7 / 0.8 / 1.6 / 2.0 | 0.5 / 1.2 / 2.5 / 3.3 | 0.9 / 2.7 / 4.1 / 5.0 | 167 |
| CDEF | CDEF | 2.0 / 1.3 / 1.0 / 0.8 | 1.4 / 0.9 / 0.7 / 0.6 | 5.9 / 3.0 / 2.2 / 1.6 | 4.6 / 2.7 / 1.9 / 1.4 | 1367 |
| angle steps of 3 degrees | ANGLE | 0.5 / 0.8 / 1.7 / 2.4 | 0.6 / 0.6 / 1.1 / 1.4 | 0.4 / 1.2 / 2.8 / 3.8 | -0.1 / 2.2 / 4.1 / 4.8 | 1048 |
| colours reused from neighbouring palettes | CACHE | 1.4 / 1.6 / 1.5 / 1.3 | 1.8 / 1.7 / 1.3 / 1.2 | 0.0 / 0.0 / 0.1 / 0.1 | 0.0 / 0.0 / 0.0 / 0.0 | 346 |
| search prices that follow the coder | ADAPT | 0.5 / 0.9 / 1.3 / 1.4 | 0.8 / 1.0 / 1.2 / 1.1 | 0.2 / 0.3 / 0.4 / 0.4 | 0.4 / 0.1 / 0.6 / 0.8 | · |
| rectangles, all | RECT | -0.1 / 0.1 / 0.7 / 1.9 | -0.1 / 0.0 / 0.3 / 1.0 | 0.0 / 0.3 / 1.8 / 4.2 | 0.0 / 1.1 / 1.9 / 3.0 | 9520 |
| transform types other than DCT | TYPES | 0.0 / 0.2 / 0.9 / 1.3 | 0.1 / 0.2 / 1.1 / 1.8 | 0.2 / 0.8 / 1.9 / 2.5 | 0.0 / -0.2 / 0.9 / 1.5 | 477 |
| Wiener restoration | WIENER | 0.0 / 1.1 / 1.0 / 1.0 | 0.0 / 0.5 / 0.7 / 0.6 | 0.0 / 0.2 / 0.2 / 0.4 | 0.0 / 0.1 / 0.4 / 0.5 | 5494 |
| halves of 8x8 to 32x32 | HALVES | 0.0 / 0.1 / 0.7 / 1.3 | -0.1 / 0.0 / 0.3 / 0.9 | 0.0 / 0.3 / 1.5 / 2.2 | 0.0 / 0.5 / 0.7 / 1.4 | · |
| deblocking | DEBLOCK | 0.4 / 0.4 / 0.3 / 0.2 | 0.2 / 0.2 / 0.1 / 0.1 | 1.1 / 1.0 / 0.5 / 0.4 | 2.0 / 1.6 / 1.2 / 1.0 | · |
| transform smaller than the block, all | TXSPLIT | 0.2 / -0.1 / 0.4 / 0.6 | 0.9 / 0.7 / 0.6 / 1.0 | 0.0 / 0.2 / 0.2 / 1.2 | 0.1 / 0.2 / 0.3 / 0.8 | 4723 |
| ADST and its mixtures | ADST | 0.0 / 0.1 / 0.6 / 0.7 | 0.0 / 0.0 / 0.4 / 0.7 | 0.0 / 0.5 / 0.9 / 1.7 | 0.0 / -0.1 / 0.9 / 1.3 | 259 |
| modes ranked by transformed difference (off: SAD) | SATD | 0.8 / 0.1 / 0.1 / 0.1 | 0.3 / 0.1 / 0.1 / 0.0 | 2.0 / 0.1 / 0.1 / 0.3 | 1.3 / 0.2 / 0.3 / 0.0 | · |
| 3 smooth modes | SMOOTH | 0.1 / -0.1 / 0.2 / 0.5 | -0.1 / -0.2 / 0.1 / 0.3 | 0.2 / -0.3 / 0.5 / 0.4 | 1.9 / 0.6 / 1.5 / 1.7 | 169 |
| 64x64 whole | W64ALL | 0.3 / 0.3 / 0.3 / 0.3 | 0.2 / 0.1 / 0.0 / -0.1 | 0.0 / 0.0 / 0.0 / 0.0 | 1.4 / 1.0 / 0.8 / 1.0 | 2341 |
| V/H DCT, ADST | LINE | 0.1 / 0.2 / 0.3 / 0.4 | 0.0 / 0.4 / 0.5 / 0.6 | 0.1 / 0.3 / 0.1 / 0.7 | 0.0 / 0.0 / 0.0 / -0.1 | 225 |
| residual on palette blocks | PALRES | 0.1 / 0.2 / 0.6 / 0.7 | -0.1 / 0.2 / 0.4 / 0.3 | 0.0 / 0.0 / 0.0 / 0.1 | 0.0 / 0.0 / -0.1 / 0.0 | · |
| further chroma modes | MOREUV | 0.0 / 0.0 / 0.3 / 0.7 | 0.0 / 0.0 / 0.2 / 0.4 | 0.0 / 0.0 / 0.2 / 1.1 | 0.0 / -0.1 / 0.4 / 0.9 | 1674 |
| smoothed palette maps | SMOOTHMAP | -0.1 / 0.4 / 0.6 / 0.6 | -0.8 / 0.0 / 0.3 / 0.4 | 0.0 / 0.2 / -0.1 / 0.2 | 0.0 / 0.0 / 0.0 / 0.0 | 1061 |
| 16x16 as four transforms | SPLIT16 | 0.2 / 0.0 / 0.1 / 0.1 | 0.6 / 0.0 / 0.0 / 0.0 | 0.0 / 0.3 / 0.2 / 0.4 | 0.1 / 0.5 / 0.6 / 0.5 | 233 |
| quarters | QUARTERS | 0.0 / 0.0 / 0.1 / 0.4 | 0.0 / 0.0 / 0.0 / 0.1 | 0.0 / 0.0 / 0.2 / 1.1 | 0.0 / -0.1 / 0.1 / 0.5 | · |
| further luma modes | MOREMODES | 0.0 / 0.0 / 0.1 / 0.5 | 0.0 / 0.0 / 0.0 / 0.2 | 0.0 / 0.0 / -0.1 / 0.8 | 0.0 / -0.1 / 0.1 / 0.6 | 593 |
| 64x64 with a residual | W64RES | 0.0 / 0.0 / 0.0 / 0.1 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 1.2 / 0.8 / 0.8 / 1.0 | 5727 |
| rectangles as several transforms | RCUT | 0.0 / 0.0 / 0.1 / 0.3 | 0.0 / 0.0 / 0.0 / 0.2 | 0.0 / 0.1 / 0.2 / 0.6 | 0.0 / 0.1 / 0.3 / 0.5 | 483 |
| leaving a trial before its end | FINISH | 0.1 / 0.2 / 0.1 / 0.0 | 0.0 / 0.3 / 0.1 / 0.0 | 0.0 / 0.4 / 0.5 / -0.1 | 0.0 / 0.2 / 0.1 / 0.0 | · |
| Paeth | PAETH | 0.1 / 0.0 / 0.2 / 0.1 | 0.2 / 0.2 / 0.2 / 0.0 | 0.4 / 0.0 / 0.2 / 0.3 | -0.2 / 0.0 / 0.0 / 0.1 | · |
| 8x8 as four 4x4 | SPLIT8 | 0.0 / 0.0 / 0.2 / 0.4 | 0.0 / 0.0 / 0.2 / 0.6 | 0.0 / -0.2 / -0.2 / 0.5 | 0.0 / -0.3 / -0.4 / -0.1 | 1616 |
| V palettes as differences | VDELTA | 0.1 / 0.1 / 0.1 / 0.1 | 0.2 / 0.2 / 0.1 / 0.1 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 171 |
| four 8x8 as one 16x16 | MERGE | 0.0 / 0.0 / 0.0 / 0.0 | 0.2 / 0.4 / 0.2 / 0.1 | 0.1 / -0.2 / 0.0 / 0.0 | 0.0 / 0.0 / 0.1 / -0.1 | 1575 |
| leaving out hopeless residuals | HOPELESS | 0.1 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 0.1 / 0.2 / 0.1 / 0.0 | 0.1 / -0.1 / 0.0 / 0.0 | · |
| types for the parts of a split | CHILD | 0.0 / 0.0 / 0.0 / 0.1 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / -0.2 / 0.2 | 0.0 / 0.0 / 0.1 / 0.1 | 260 |
| halves of 64x64 | HALF64 | 0.0 / 0.0 / -0.1 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.1 / 0.0 / 0.0 | 0.0 / 0.0 / 0.4 / 0.4 | · |
| CDEF on or off per superblock | CDEFBIT | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.1 / 0.1 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 1337 |
| walk over CfL slopes | SLOPES | 0.0 / 0.0 / -0.1 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.2 | 0.0 / 0.0 / 0.0 / 0.0 | 667 |
| coarser chroma quantiser | UVQ | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / -0.1 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | · |
| target without RGB rounding | PRECISION | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 1304 |
| identity transform | IDTX | 0.0 / -0.1 / 0.0 / 0.0 | 0.0 / -0.1 / 0.0 / 0.1 | 0.1 / 0.0 / 0.0 / 0.1 | 0.0 / -0.2 / -0.1 / 0.0 | · |
| rounding other than one half | ROUND | 0.0 / 0.0 / -0.1 / 0.0 | 0.0 / 0.0 / 0.0 / 0.0 | 0.0 / -0.5 / -0.2 / 0.2 | -0.2 / 0.2 / 0.0 / 0.0 | · |
| intra edge filter | EDGE | 0.0 / 0.0 / -0.1 / -0.1 | 0.0 / 0.0 / 0.0 / 0.1 | 0.0 / -0.6 / -1.0 / -0.9 | 0.3 / -0.1 / -0.4 / -0.2 | 2207 |

Per layer, qualities 10 to 40, mean of the four settings:

| off | bas | ch-relief | ch-winter | ign | ign-ortho | ign-slopes | kartverket | kv-grey | mapterhorn | ngi | nve-steep | otm | swisstopo |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| PAL | 4.8 | -0.1 | 2.5 | 5.1 | -0.2 | 1.1 | 7.0 | 2.5 | 27.9 | 7.3 | 33.1 | 3.5 | 2.2 |
| PALY | 4.8 | -0.1 | 2.5 | 5.0 | -0.2 | 1.6 | 6.3 | 2.5 | 6.8 | 4.7 | 20.8 | 3.5 | 2.2 |
| PALUV | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | -0.3 | 1.8 | 0.0 | 21.8 | 4.3 | 29.7 | 0.5 | 0.0 |
| CFL | 0.4 | 0.0 | 0.8 | 9.6 | 0.0 | 4.6 | 7.8 | 0.0 | 5.4 | 2.2 | 0.1 | 7.6 | 1.4 |
| RDOQ | 0.5 | 4.4 | 2.8 | 2.5 | 5.2 | 1.1 | 2.0 | 0.7 | 5.7 | 2.4 | -0.1 | 3.3 | 2.6 |
| GBR | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 0.0 | 8.8 | 0.0 | 33.6 | 0.0 | 0.0 |
| DIRECT | -0.3 | 0.5 | 6.9 | 2.1 | 0.2 | 1.2 | 3.5 | 2.0 | 0.9 | 2.0 | -0.4 | 2.2 | 5.2 |
| SLANT | 0.0 | 0.7 | 6.4 | 2.1 | 0.3 | 0.2 | 2.8 | 1.8 | 0.7 | 1.8 | -0.2 | 1.5 | 4.5 |
| CDEF | 0.3 | 1.3 | 3.6 | 0.8 | 1.4 | 0.3 | 0.8 | 0.7 | 2.5 | 1.4 | 0.0 | 0.4 | 3.4 |
| ANGLE | 0.0 | 0.5 | 3.8 | 2.2 | 0.2 | 0.1 | 2.3 | 1.5 | 0.6 | 1.4 | 0.0 | 1.5 | 3.4 |
| CACHE | 1.5 | 0.0 | 0.7 | 1.1 | 0.0 | 1.9 | 2.2 | 2.8 | 3.7 | 1.8 | 1.8 | 0.9 | 0.5 |
| ADAPT | 0.2 | 0.2 | 0.9 | 0.5 | 0.4 | 0.5 | 1.0 | 0.3 | 7.6 | 0.5 | 0.2 | 0.5 | 0.8 |
| RECT | 0.2 | 0.5 | 0.6 | 0.9 | 0.5 | 0.0 | 1.0 | 0.2 | 2.7 | 1.0 | -0.4 | 1.1 | 0.3 |
| TYPES | -0.1 | 0.5 | 1.7 | 0.5 | 0.3 | 0.2 | 0.5 | 0.7 | 0.8 | 0.4 | -0.2 | 0.8 | 1.7 |
| WIENER | 0.0 | 0.2 | 3.2 | 0.3 | 0.0 | 0.3 | 0.9 | 0.0 | 0.4 | 1.7 | 0.0 | 0.2 | 2.9 |
| HALVES | 0.3 | 0.3 | 0.3 | 0.8 | 0.3 | 0.1 | 0.6 | 0.1 | 2.4 | 0.7 | -0.1 | 0.8 | 0.3 |
| DEBLOCK | 0.2 | 0.5 | 0.7 | 0.1 | 0.3 | 0.1 | 0.0 | 0.1 | 0.7 | 0.4 | 0.0 | 0.2 | 0.7 |
| ADST | 0.1 | 0.6 | 1.0 | 0.4 | 0.4 | 0.1 | 0.1 | 0.1 | 0.5 | 0.3 | -0.1 | 0.2 | 1.0 |
| PALRES | 0.0 | 0.0 | -0.1 | -0.2 | -0.1 | -0.1 | 0.1 | -0.1 | 5.7 | 0.2 | 0.0 | 0.0 | -0.2 |
| SMOOTHMAP | 0.9 | -0.1 | 0.4 | 0.6 | -0.1 | -0.1 | 1.7 | 0.3 | 0.1 | 1.3 | -1.8 | 1.1 | 0.3 |

### What follows

- **Order for a port**: palettes with the colour cache and GBR planes, trellis, CfL, CDEF, directional modes (V, H and the oblique ones, then angle steps), prices that follow the coder,
  deblocking, transform types, halves, Wiener, the rest. At setting 1 the last four bring almost nothing: work is too dear there to buy them.
- **The intra edge filter does not pay**, for 2.2 KB. On all 364 tiles (qualities 10 to 80) the files are .02 / .01 / -.01 % larger without it at settings 1 / .5 / 0, for .4 / 1.7 / 2.1 % less work; 242 tiles do not change.
- **Within noise everywhere**: identity transform, rounding offsets, coarser chroma quantiser, CDEF per superblock (1.3 KB), CfL slope walk (.7 KB), merging four 8x8 (1.6 KB; .2 at 50–60). Not checked on the 364 tiles.
- **64x64 with a residual** (5.7 KB) is for film only, about 1 %.
- **The trellis is underpriced**: without it real WebAssembly time falls by 11 % at setting .5 (17 map tiles, control 0 %), counted work by 1 %. Its true gain at .5 is some .3 below the table.
  For rectangles both agree: -21 and -22 %.

## Lossless

Quality 100, % more bytes; the settings differ little. Time: modelled WebAssembly time on 14 tiles, at 1 / .5 / 0.

| off | switch | maps 1 / .5 / 0 | Kodak | time | gzip |
|---|---|---|---|---|---|
| palettes | LLPAL | 26.9 / 27.2 / 27.2 | 0 | +5 / -30 / -27 | 2627 |
| YCgCo-Re (off: GBR) | LLYCG | 11.5 / 11.6 / 11.6 | 11.9 | +13 / -6 / -11 | · |
| GBR (off: YCgCo-Re) | LLGBR | 9.5 / 9.6 / 9.6 | 0 | +5 / 0 / +1 | · |
| palettes with a residual, beyond 8 colours | LLAPPROX | 8.3 / 8.7 / 8.7 | 0 | -12 / -43 / -40 | · |
| 4x4 leaves where an 8x8 palette fits | LLSPLIT | 4.2 / 4.0 / 4.0 | 11.8 | +7 / -24 / -36 | 222 |
| colour cache | CACHE | 1.8 / 1.8 / 1.7 | 0 | 0 / 0 / -1 | 346 |
| directional modes | DIRECT | 1.4 / 1.3 / 1.4 | 2.2 | -6 / -8 / -16 | · |
| the 6 oblique ones | SLANT | 1.1 / 1.1 / 1.1 | 1.4 | +1 / -4 / -11 | · |
| chroma from luma | LLCFL | .8 / .6 / .6 | 0 | +1 / 0 / 0 | 1414 |
| further palette sizes | LLSIZES | .2 / .6 / .6 | 0 | -2 / -14 / -14 | 195 |
| 3 smooth modes | SMOOTH | .5 / .5 / .5 | 1.3 | +1 / 0 / -5 | · |
| both second streams | LLTRIALS | .3 / .3 / .3 | 0 | -8 / -9 / -9 | 3857 |
| Paeth | PAETH | 0 | 0 | 0 | · |

The largest per layer: palettes nve-steep 193, mapterhorn 55, bas 39, kv-grey 16, ngi 14, ign-slopes 13, otm 11; YCgCo-Re bas 36, ngi 23, swisstopo 21, ch-winter 20, ign-ortho 18; GBR mapterhorn 61, nve-steep 36,
ign-slopes 21; CfL ign 4.5, kartverket 2.8; the second streams (chosen for the whole frame: identity segments, end points) ign-slopes 2.5, kv-grey 1.3, elsewhere 0.
Filter intra is not part of the three-price build. 10-bit GBR is never chosen by the automatic colour choice.

## Again

`switches.py` changes a copy of `tiny/src`; then `build_av1.sh`, and `-DABL=ABL_CDEF` for the benchmark or the module. With `-DABL=0` the files equal the encoder's (8 tiles, 3 qualities, settings 1 and 0).
Lossy runs need the setting twice: as the speed and as `TP_WITH_EFFORT`. With the speed left at 1 the encoder does about half the work of setting .5.
