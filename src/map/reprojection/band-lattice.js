// A tile's band plan as blocks of a pixel lattice: the cacheable unit that
// does not depend on the tile.
//
// The band of a pixel is a function of its centre alone (band-mask.js: the
// field's band, raised to the floor of its region), so tiles sharing a pixel
// size and the phase of their pixel boundaries share every pixel they cover.
// Whatever grid, source or size cuts the tiles, their pixels are the cells of
// one lattice per (pixel size, phase), cut into BLOCK × BLOCK blocks, and a
// tile's plan is its blocks' plans cropped and joined. A block is named by the
// lattice and its place in it, and the lattice is a function of the surface's
// plane alone, so the blocks worth keeping (the dense ones) can be listed
// without any tile.
//
//   latticeOf(extent, width, height) → the lattice a tile's pixels are cells of
//   blocksOf(lattice)                → the blocks meeting the tile: [{bi, bj, extent}]
//   joinBlocks(lattice, parts)       → the tile's spans from its blocks' spans
//
// Pixel boundaries sit at (i + φ/PHASES)·p along x and (−n + ψ/PHASES)·p along y, for integers i, n
// (rows count down); the phases are rounded to 1/PHASES of a pixel, p to nine digits: tiles
// that agree to that share a lattice (and so, to that, their pixels).
// BLOCK: whole tiles take a few blocks (fewer joins and reads), while cheap neighbours are planned as one; at 64 the
// calls and the codec's fixed costs made a tile 30% dearer, at 256 a block holds too much that is cheap.
// What makes the lattice independent of the pixels, apart from their size: pixel ratios are multiples of 1/4
// (reprojectionPixelRatio, refreshable-tile-source.js), so a zoom has at most a few pixel sizes (3 on a pixel ratio
// 1 screen, 5 on 2, 1 on 3), and tiles of any size lie on the same lattice of each.
export const BLOCK = 128
const PHASES = 1024

/** The lattice of the tile `extent` at width × height pixels: {p, phi, psi, x0, y0, width, height, key}, where
 * the tile's pixel (0, 0) is the lattice's cell (x0, y0) (rows count down from the top); null for non-square pixels. */
export function latticeOf(extent, width, height) {
  const [left, bottom, right, top] = extent, p = Number(((right - left) / width).toPrecision(9))
  if (!(p > 0) || Math.abs((top - bottom) / height / p - 1) > 1e-6) return null
  const u = Math.round(left / p * PHASES), v = Math.round(top / p * PHASES), x0 = Math.floor(u / PHASES), top0 = Math.floor(v / PHASES)
  const phi = u - x0 * PHASES, psi = v - top0 * PHASES
  return {p, phi, psi, x0, y0: -top0, width, height, key: `${p}/${phi}/${psi}`}
}

/** The extent of block (bi, bj) of the lattice (spline coordinates). */
export function blockExtent(lattice, bi, bj) {
  const {p, phi, psi} = lattice, left = (bi * BLOCK + phi / PHASES) * p, top = (psi / PHASES - bj * BLOCK) * p
  return [left, top - BLOCK * p, left + BLOCK * p, top]
}

/** The blocks meeting the tile, rows of blocks from the top: [{bi, bj, extent}]. */
export function blocksOf(lattice) {
  const {x0, y0, width, height} = lattice, blocks = []
  for (let bj = Math.floor(y0 / BLOCK); bj <= Math.floor((y0 + height - 1) / BLOCK); bj++)
    for (let bi = Math.floor(x0 / BLOCK); bi <= Math.floor((x0 + width - 1) / BLOCK); bi++) blocks.push({bi, bj, extent: blockExtent(lattice, bi, bj)})
  return blocks
}

/** The tile's spans [x, y, width, band, …] from `parts`, [{bi, bj, spans}] in the order blocksOf gives (spans:
 * bandSpans of the block's extent at BLOCK × BLOCK, null: no value): the blocks cropped to the tile, a row's runs
 * of one band joined across the blocks' edges. Null where no block has a value. Pixels with no value carry
 * their block's nearest row, as in bandSpans, and may differ from a plan made for the whole tile. */
export function joinBlocks(lattice, parts) {
  const {x0, y0, width, height} = lattice
  let bound = 0; for (const {spans} of parts) if (spans) bound += spans.length
  if (!bound) return null
  const out = new Int32Array(bound), tail = new Int32Array(height).fill(-1); let n = 0
  for (const {bi, bj, spans} of parts) {
    if (!spans) continue
    const dx = bi * BLOCK - x0, dy = bj * BLOCK - y0
    for (let i = 0; i < spans.length; i += 4) {
      const y = spans[i + 1] + dy; if (y < 0 || y >= height) continue
      const a = Math.max(0, spans[i] + dx), b = Math.min(width, spans[i] + spans[i + 2] + dx); if (a >= b) continue
      const t = tail[y], band = spans[i + 3]
      if (t >= 0 && out[t] + out[t + 2] === a && out[t + 3] === band) { out[t + 2] += b - a; continue }
      out[n] = a; out[n + 1] = y; out[n + 2] = b - a; out[n + 3] = band; tail[y] = n; n += 4
    }
  }
  return n ? out.slice(0, n) : null
}
