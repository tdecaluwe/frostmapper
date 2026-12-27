// Bounds on the decoded height and grade raster, independent of route weights.
export const ROUTING_BLOCK = 16
const BLOCKS = 256 / ROUTING_BLOCK

export function summarizeRoutingTile({heights, grades}) {
 const bounds = new Float32Array(BLOCKS * BLOCKS * 3)
 for (let y = 0; y < BLOCKS; y++) for (let x = 0; x < BLOCKS; x++) {
  const first = y * ROUTING_BLOCK * 256 + x * ROUTING_BLOCK
  const height = heights[first], grade = grades[first]
  let minimum = Infinity, uniform = Number.isFinite(height) && Number.isFinite(grade)
  for (let dy = 0; dy < ROUTING_BLOCK; dy++) for (let dx = 0; dx < ROUTING_BLOCK; dx++) {
   const i = first + dy * 256 + dx, g = grades[i]
   minimum = Math.min(minimum, Number.isFinite(g) ? g : 0)
   uniform &&= heights[i] === height && g === grade
  }
  const i = (y * BLOCKS + x) * 3
  bounds[i] = minimum
  bounds[i + 1] = uniform ? height : NaN
  bounds[i + 2] = uniform ? grade : NaN
 }
 return bounds
}
