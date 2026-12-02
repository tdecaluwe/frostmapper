// ContourAtlas.query against a scan of every curve: for random extents,
// including across a periodic seam, exactly the curves (and seam copies)
// whose control polygon's bounds meet the extent (within the domain), with their steps, levels
// and shifted coordinates.
import assert from 'node:assert/strict'
import {ContourAtlas} from '../../geo/contour_atlas.js'
import {BezierPath} from '../../core/bezier_path.js'

const bump = (x, y, cx, cy, r, h) => h * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r))
const fields = {
  bumps: {extent: [0, 0, 1, 1], sample: ([x, y]) => 2 * x - y + bump(x, y, .3, .4, .08, 1.5) - bump(x, y, .7, .6, .05, 1.2) + bump(x, y, .52, .21, .02, .6)},
  periodic: {extent: [-180, -80, 180, 80], periodicX: true, sample: ([x, y]) => Math.sin(x * Math.PI / 90) * 1.5 + y / 40},
}
let random = 1
const next = () => (random = random * 48271 % 2147483647) / 2147483647
// Seam copies are shifted in two steps (copy, then world): equal to ~1e-15.
const round = values => values.map(v => Math.round(v * 1e12) / 1e12)
const key = (step, level, curve, bounds) => JSON.stringify([step, level, round(curve), round(bounds)])
const meets = (b, [minX, minY, maxX, maxY]) => b[0] <= maxX && b[2] >= minX && b[1] <= maxY && b[3] >= minY

// Every curve of the atlas once, with the bounds of its control points.
const curvesOf = atlas => atlas.data.paths.flatMap(({step, points}) => [...new BezierPath(points).curves()].map(curve => {
  const xs = curve.filter((_, i) => i % 2 === 0), ys = curve.filter((_, i) => i % 2 === 1)
  return {step, curve: [...curve], bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]}
}))
const scan = (atlas, curves, extent) => {
  // Curves lie in the domain (control polygons may not): an extent beyond
  // it meets none.
  const found = []
  if (extent[3] < 0 || extent[1] > 1) return found
  if (!atlas.periodicX) {
    if (extent[2] < 0 || extent[0] > 1) return found
    for (const c of curves) if (meets(c.bounds, extent)) found.push(key(c.step, c.step / atlas.steps, c.curve, c.bounds))
    return found
  }
  for (const c of curves) for (let shift = Math.ceil(extent[0] - c.bounds[2]); shift <= Math.floor(extent[2] - c.bounds[0]); shift++) {
    const bounds = [c.bounds[0] + shift, c.bounds[1], c.bounds[2] + shift, c.bounds[3]]
    if (meets(bounds, extent)) found.push(key(c.step, c.step / atlas.steps, c.curve.map((v, i) => i % 2 ? v : v + shift), bounds))
  }
  return found
}

let queries = 0, hits = 0
for (const [name, {sample, ...field}] of Object.entries(fields)) {
  let atlas
  for await (atlas of ContourAtlas.fromField(sample, {...field, minZoom: -6, maxZoom: 6}));
  const curves = curvesOf(atlas)
  for (let i = 0; i < 400; i++) {
    const x = next() * 3 - 1, y = next() * 1.2 - .1, w = next() * .6, h = next() * .6, extent = [x, y, x + w, y + h]
    const found = atlas.query(extent).map(s => key(s.step, s.level, s.curve, s.bounds)).sort()
    assert.deepEqual(found, scan(atlas, curves, extent).sort(), `${name} ${extent}`)
    queries++; hits += found.length
  }
}
console.log(`ContourAtlas.query matches a scan of every curve in ${queries} queries (${hits} curves found)`)
