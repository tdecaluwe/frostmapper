// EdgeCutter: a boundary located to its precision and shared by the edges
// that meet it (an edge on the same line starts from the samples taken);
// a jump told from a steep front; a triangle clipped into pieces and chords.
import assert from 'node:assert/strict'
import {EdgeCutter} from '../../core/edge_cutter.js'
import {FieldSampler} from '../../core/field_sampler.js'

const N = 2 ** 20
const stats = () => ({evaluations: 0, byKind: {vertex: 0, gradient: 0, interior: 0, boundary: 0, jump: 0, noise: 0}, vertices: 0, cuts: 0, jumps: 0})
// A ruler of k units per grid unit, isotropic.
const ruler = k => ({units: (dx, dy) => k * Math.hypot(dx, dy), span: (dx, dy, u) => Math.max(u / k, 1)})
const setup = (at, tolerance = 1e-3) => {
  const sampler = new FieldSampler({extent: [0, 0, 1, 1], at}, {N, tolerance, stats: stats()})
  return [sampler, new EdgeCutter(sampler)]
}

// A boundary at x = .3 + .1y: found within a quarter unit (here 64 grid units).
{
  const bound = y => .3 + .1 * y
  const [s, cutter] = setup(([x, y]) => x < bound(y) ? x + y : null)
  const r = ruler(1 / 256), a = [0, N / 2], b = [N / 2, N / 2], da = s.vertex(...a, N / 2)
  const c = cutter.cut(a, da, b, N / 2, r, null)
  const tx = bound(.5) * N
  assert.ok(c.p[0] <= tx && tx - c.p[0] <= 64, `cut at ${c.p[0]}, boundary ${tx}`)
  assert.ok(Math.abs(c.d[0] - (c.p[0] / N + .5)) < 1e-12)
  // the same edge again: no evaluation, the same point; a half edge on the
  // same line: fewer evaluations than a fresh bisection
  const before = s.stats.evaluations
  assert.deepEqual(cutter.cut(a, da, b, N / 2, r, null), c)
  assert.equal(s.stats.evaluations, before)
  const m = [N / 4, N / 2], dm = s.vertex(...m, N / 4)
  const half = cutter.cut(m, dm, b, N / 4, r, null)
  assert.ok(Math.abs(half.p[0] - c.p[0]) <= 64)
  assert.ok(s.stats.evaluations - before < 12, `half edge took ${s.stats.evaluations - before}`)
  // samples on the line between two grid points
  let seen = 0
  cutter.samplesBetween(a, b, (u, f) => { assert.ok(u > 0 && u < 1); seen++ })
  assert.ok(seen > 5)
}

// A jump of 1 along x = .5 + ε is found (to its precision), with each
// side's data; a steep but smooth front (tanh) is not a jump.
{
  const [s, cutter] = setup(([x]) => x + (x > .5 + 3e-5 ? 1 : 0))
  const a = [N / 4, N / 2], b = [3 * N / 4, N / 2], r = ruler(1 / 256)
  const j = cutter.jump(a, s.vertex(...a, N / 2), b, s.vertex(...b, N / 2), N / 2, r)
  assert.ok(j, 'jump found')
  const x = (a[0] + j.t * (b[0] - a[0])) / N
  assert.ok(Math.abs(x - (.5 + 3e-5)) < 256 / N, `jump at ${x}`)
  assert.ok(Math.abs(j.J - 1) < .01 && Math.abs(j.db[0] - j.da[0] - 1) < .01)
  // flipped edge: the same verdict, mirrored
  const back = cutter.jump(b, s.vertex(...b, N / 2), a, s.vertex(...a, N / 2), N / 2, r)
  assert.equal(back.t, 1 - j.t)
  assert.equal(s.stats.jumps, 1)
  const [s2, front] = setup(([x]) => Math.tanh((x - .5) * 30))
  assert.equal(front.jump(a, s2.vertex(...a, N / 2), b, s2.vertex(...b, N / 2), N / 2, r), null)
}

// Clipping: one undefined vertex leaves a quadrilateral (two pieces) and a
// chord between the two cuts; all defined: the triangle itself.
{
  const [s, cutter] = setup(([x, y]) => x < .8 ? x - y : NaN)
  const T = [[N / 2, N / 2], [N, N / 2], [N / 2, N]], D = T.map(p => s.vertex(...p, N / 2))
  const {pieces, chords} = cutter.clip(T, D, N / 2, ruler(1 / 256), null)
  assert.equal(pieces.length, 2)
  assert.equal(chords.length, 1)
  for (const p of [chords[0].p, chords[0].q]) assert.ok(Math.abs(p[0] / N - .8) < 1e-3)
  assert.deepEqual(chords[0].inside, T[0])
  const area = pieces.reduce((sum, {P}) => sum + Math.abs((P[1][0] - P[0][0]) * (P[2][1] - P[0][1]) - (P[2][0] - P[0][0]) * (P[1][1] - P[0][1])) / 2, 0)
  const total = (N / 2) ** 2 / 2, cut = (N * .2) ** 2 / 2
  assert.ok(Math.abs(area - (total - cut)) / total < 1e-3)
  const inside = [[0, 0], [N / 4, 0], [0, N / 4]]
  assert.deepEqual(cutter.clip(inside, inside.map(p => s.vertex(...p, N / 4)), N / 4, ruler(1 / 256), null).pieces[0].P, inside)
  // a chord the domain bulges beyond (a corner between the cuts)
  assert.equal(cutter.bulges(chords, ruler(1 / 256)), false)
}
console.log('edge cutter ok')
