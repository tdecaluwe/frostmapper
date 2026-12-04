// FieldSampler: its stencils are exact on polynomials of degree ≤ 4 (central
// and, at the extent's end, one-sided); values are cached; noise sets the
// difference step; jumps and undefined neighbourhoods are handled.
import assert from 'node:assert/strict'
import {FieldSampler} from '../../core/field_sampler.js'

const N = 2 ** 20
const stats = () => ({evaluations: 0, byKind: {vertex: 0, gradient: 0, interior: 0, boundary: 0, jump: 0, noise: 0}, vertices: 0})
const sampler = (at, extent = [0, 0, 1, 1], tolerance = 1e-3) => new FieldSampler({extent, at}, {N, tolerance, stats: stats()})

// A quartic: every stencil is exact (to rounding), its gap that of the
// 2nd-order differences (≈ 0 only for a quadratic).
const quartic = ([x, y]) => 1 + 2 * x - y + 3 * x * x * y - x ** 4 + 2 * y ** 4 - x * y * y * y
const grad = ([x, y]) => [2 + 6 * x * y - 4 * x ** 3 - y ** 3, -1 + 3 * x * x + 8 * y ** 3 - 3 * x * y * y]
{
  const s = sampler(quartic)
  for (const [x, y, size] of [[N / 2, N / 4, N / 16], [N / 8, 3 * N / 8, N / 64], [0, N / 2, N / 16], [N, N, N / 16], [N / 2, 0, N / 32]]) {
    const d = s.vertex(x, y, size), g = grad([x / N, y / N])
    assert.equal(d[0], quartic([x / N, y / N]))
    assert.ok(Math.abs(d[1] * N - g[0]) < 1e-9 && Math.abs(d[2] * N - g[1]) < 1e-9, `gradient at ${x},${y}: ${d[1] * N},${d[2] * N} vs ${g}`)
    // the data is per grid unit, estimated again only for a finer cell
    const before = s.stats.evaluations
    assert.deepEqual(s.vertex(x, y, size), d)
    assert.deepEqual(s.vertex(x, y, 2 * size), d)
    assert.equal(s.stats.evaluations, before)
  }
  // a quadratic: the stencils' 2nd-order differences agree (gap ≈ 0)
  const q = sampler(([x, y]) => 3 * x * x - x * y + y)
  q.vertex(N / 2, N / 2, N / 8)
  const r = q.slot(N / 2, N / 2)
  assert.ok(q.vgap[2 * r] < 1e-12 && q.vgap[2 * r + 1] < 1e-12)
  assert.equal(q.blind(r), false)
  // estimated again for a finer cell: a new slot; data handed out before keeps its values
  const before = q.vertex(N / 2, N / 2, N / 8), copy = [...before]
  q.vertex(N / 2, N / 2, N / 32)
  assert.notEqual(q.slot(N / 2, N / 2), r)
  assert.deepEqual([...before], copy)
}

// Cache: value() samples once; peek() never.
{
  const s = sampler(([x, y]) => x + y)
  assert.equal(s.peek(3, 4), undefined)
  assert.equal(s.value(3, 4, 'vertex'), (3 + 4) / N)
  assert.equal(s.value(3, 4, 'vertex'), (3 + 4) / N)
  assert.equal(s.peek(3, 4), (3 + 4) / N)
  assert.equal(s.value(3.5, 4, 'interior'), 7.5 / N)
  assert.equal(s.stats.evaluations, 64 + 2)
  assert.deepEqual(s.stats.byKind, {vertex: 1, gradient: 0, interior: 1, boundary: 0, jump: 0, noise: 64})
}

// Undefined (null, NaN, throws, Infinity) is NaN; a vertex with no defined
// neighbour is blind; one at the domain's edge falls back to one side.
{
  const s = sampler(([x]) => { if (x > .5) throw Error('out'); return x < .25 ? null : 2 * x })
  assert.ok(Number.isNaN(s.value(N, 0, 'vertex')))
  assert.ok(Number.isNaN(s.value(0, 0, 'vertex')))
  const d = s.vertex(N / 2, N / 2, N / 16)
  assert.ok(Math.abs(d[1] * N - 2) < 1e-9 && Math.abs(d[2] * N) < 1e-9)
  const iso = sampler(([x, y]) => Math.hypot(x - .5, y - .5) < 1e-6 ? 1 : null)
  iso.vertex(N / 2, N / 2, N / 16)
  assert.equal(iso.blind(iso.slot(N / 2, N / 2)), true)
}

// Noise: measured (third differences), it enlarges the difference step.
{
  let seed = 3
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const quiet = sampler(([x, y]) => Math.sin(x + y))
  assert.equal(quiet.ratio, FieldSampler.STEP_RATIO)
  assert.equal(quiet.stats.noiseLimited, false)
  const noisy = sampler(([x, y]) => Math.sin(x + y) + (rnd() - .5) * 2e-4)
  assert.ok(noisy.stats.noise > 1e-5 && noisy.ratio > FieldSampler.STEP_RATIO)
  assert.equal(noisy.stats.noiseLimited, true)
}

// Across a jump the stencil is replaced by a one-sided difference that does
// not cross it.
{
  const s = sampler(([x]) => x + (x > .5 + 1e-4 ? 1 : 0))
  const d = s.vertex(N / 2, N / 2, N / 16)
  assert.ok(Math.abs(d[1] * N - 1) < 1e-6, `slope ${d[1] * N}`)
  assert.notEqual(s.vstep[2 * s.slot(N / 2, N / 2)], 0)
}
console.log('field sampler ok')
