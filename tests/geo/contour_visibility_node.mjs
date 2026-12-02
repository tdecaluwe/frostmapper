// ContourVisibility (pixel sizes, zooms, seams, unknowns as visible) and its
// use by ContourAtlas builds: patches too small to see at their zoom are left
// out, whole loops at a time, and later stages with smaller visibility
// offsets add them without changing earlier publications.
import assert from 'node:assert/strict'
import {ContourVisibility} from '../../geo/contour_visibility.js'
import {ContourAtlas} from '../../geo/contour_atlas.js'

const visibility = new ContourVisibility({minPatchPixels: 10, resolutionAtZoom: z => 2 ** -z})
assert.equal(visibility.pixels([[0, 0], [10, 0]], -20), 10)
assert.equal(visibility.pixels([[0, 0], [10 / 32, 0]], -15), 10)
assert.ok(!visibility.visible([[0, 0], [9 / 32, 0]], -15))
const reduced = new ContourVisibility({highestZoom: 20, zoomOffset: 4, resolutionAtZoom: z => 2 ** -z})
assert.equal(reduced.zoom(-10), 6); assert.equal(reduced.zoom(3), 16); assert.equal(reduced.zoom(-20), 0)
const seam = new ContourVisibility({worldWidth: 1, resolutionAtZoom: () => .001})
assert.ok(Math.abs(seam.pixels([[.99, .5], [.01, .5]], 0) - 20) < 1e-10)
const scaled = new ContourVisibility({project: ([x, y]) => [100 * x, y], resolutionAtZoom: () => 1})
assert.equal(scaled.pixels([[0, 0], [.2, 0]], -20), 20)
assert.ok(new ContourVisibility({project: () => { throw Error('domain') }}).visible([[0, 0]], 0))
assert.ok(new ContourVisibility({resolutionAtZoom: () => { throw Error('domain') }}).visible([[0, 0]], 0))

const stages = async (sample, options) => { const out = []; for await (const atlas of ContourAtlas.fromField(sample, options)) out.push(atlas); return out }
const first = async (sample, options) => (await stages(sample, options))[0]
const sample = ([x, y]) => Math.max(Math.exp(-((x - .25) ** 2 + (y - .5) ** 2) / .00001), Math.exp(-((x - .75) ** 2 + (y - .5) ** 2) / .0025)) - .5
const options = {steps: 1, minScale: 0, maxZoom: 0, highestZoom: 0, tolerance: .0025, passes: [{stage: 'test', minimumDepth: 4, maxDepth: 9, boundaryDepth: 4, fitTolerance: .01}]}
assert.equal((await first(sample, {...options, minPatchPixels: 0})).data.paths.length, 2)
const filtered = await first(sample, {...options, minPatchPixels: 10})
assert.equal(filtered.data.paths.length, 1); assert.ok(filtered.data.paths[0].closed)
assert.equal(filtered.data.orientation, 'high-left'); assert.ok(filtered.stats.visibilityLimitedCells > 0)
assert.ok(filtered.stats.invisibleComponents > 0)
// The small bump (x = .25) is the one left out.
assert.ok(filtered.data.paths[0].points[0] > .5)
// The lowest scale is retained when its patch is large enough at zoom 0.
const broad = await first(([x, y]) => (x - .5) ** 2 + (y - .5) ** 2 - 20.1, {minScale: -20, maxZoom: -20, steps: 1, minPatchPixels: 10, passes: [{stage: 'test', minimumDepth: 3, maxDepth: 8, boundaryDepth: 3, meshTolerance: .05, fitTolerance: .01}]})
assert.equal(broad.data.paths.length, 1)
// The same small patch fails at level -20 / viewing zoom 0 but is visible
// at level -15 / viewing zoom 5; minScale does not shift the viewing rule.
for (const [level, expected] of [[-20, 0], [-15, 1]]) {
  const atlas = await first(([x, y]) => Math.exp(-((x - .5) ** 2 + (y - .5) ** 2) / .00001) - .5 + level, {minScale: level, maxZoom: level, steps: 1, minPatchPixels: 10, passes: options.passes})
  assert.equal(atlas.data.paths.length, expected)
  if (expected) { assert.equal(atlas.data.paths[0].quality.visibilityZoom, 5); assert.ok(atlas.data.paths[0].quality.patchPixels >= 10) }
}
// Later viewing zooms resume discovery and add the same patch without
// changing the scale/pixel limits or mutating the previous publication.
const staged = ContourAtlas.fromField(([x, y]) => Math.exp(-((x - .5) ** 2 + (y - .5) ** 2) / .00001) - .5 - 15, {minScale: -15, maxZoom: -15, steps: 1, minPatchPixels: 10,
  passes: [4, 2, 0].map(visibilityZoomOffset => ({...options.passes[0], visibilityZoomOffset, fitTolerance: .01}))})
const early = (await staged.next()).value, snapshot = JSON.stringify(early.data)
assert.equal(early.data.paths.length, 0)
const middle = (await staged.next()).value; assert.equal(middle.data.paths.length, 1); assert.equal(middle.data.paths[0].quality.visibilityZoom, 3)
const last = (await staged.next()).value; assert.equal(last.data.paths.length, 1); assert.equal(last.data.paths[0].quality.visibilityZoom, 5)
assert.equal(JSON.stringify(early.data), snapshot)
assert.equal((await first(([x, y]) => x + y, {minScale: 1, maxZoom: 2, minPatchPixels: 0, passes: options.passes})).data.minStep, 4)
assert.throws(() => ContourAtlas.fromField(sample, {passes: [{stage: 'invalid', minimumDepth: 1, maxDepth: 26, boundaryDepth: 1}]}))
for (const invalid of [{minPatchPixels: -1}, {minScale: NaN}, {visibility: {worldWidth: -1}}, {visibility: {discoverySafety: .5}}]) assert.throws(() => ContourAtlas.fromField(sample, invalid))
console.log('Visibility pixel sizes, zooms, seams and unknowns; atlas builds leave out small patches, whole loops at a time, and add them in later stages')
