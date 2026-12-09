// BezierSurface's stored format (v5): what is stored is certified.
// - A field plus a large constant is certified as the field is: the values
//   are stored relative to an offset, every leaf charged what storing costs
//   (SurfaceBuilder #storageCharge()); at every certified leaf's pieces the
//   stored surface is within the tolerance (Float32 data was 4.9 τ off at
//   an offset of 1e4).
// - A coordinate-valued field (projected x in metres over a continent, at
//   0.1 m) stores what Float32 cannot hold as Float32 pairs, within τ.
// - The data round trip reads the same; data before v5 is not read.
import assert from 'node:assert/strict'
import {BezierSurface} from '../../core/bezier_surface.js'

let seed = 11
const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648
// The largest error over n random points of the extent (null skipped).
const worst = (S, f, extent, n = 20000) => {
  let max = 0
  for (let i = 0; i < n; i++) {
    const p = [extent[0] + random() * (extent[2] - extent[0]), extent[1] + random() * (extent[3] - extent[1])], v = S.at(p)
    if (v !== null) max = Math.max(max, Math.abs(v - f(p)))
  }
  return max
}

// Offsets: the surface does not depend on them (but for the field's own rounding).
{
  const waves = [[1, 7, 3, .2], [.5, -4, 9, 1.1], [.3, 11, 2, .4]], tau = 1e-3
  let K = 0
  for (let i = 0; i <= 5; i++) K = Math.max(K, waves.reduce((s, [a, kx, ky]) => s + a * Math.abs(kx) ** i * Math.abs(ky) ** (5 - i), 0))
  const base = ([x, y]) => waves.reduce((s, [a, kx, ky, ph]) => s + a * Math.sin(kx * x + ky * y + ph), 0)
  let leaves = null
  for (const offset of [0, 1e4, 1e6]) {
    const f = p => base(p) + offset, S = BezierSurface.fromField({extent: [0, 0, 1, 1], at: f}, {tolerance: tau, smoothness: K})
    assert.equal(S.stats.certified, S.stats.leaves, `all certified at ${offset}`)
    leaves ??= S.stats.leaves
    assert.equal(S.stats.leaves, leaves, `the same leaves at ${offset}`)
    const e = worst(S, f, [0, 0, 1, 1])
    assert.ok(e <= tau, `offset ${offset}: ${e / tau} τ`)
  }
}

// Projected x (metres) over a continent at 0.1 m: within τ, its data partly fine.
{
  const R = 6371008.8, D = Math.PI / 180, extent = [-25, 35, 45, 72], tau = .1
  const f = ([lon, lat]) => R * Math.cos(lat * D) * Math.sin((lon - 10) * D)
  const S = BezierSurface.fromField({extent, at: f}, {tolerance: tau, smoothness: R * D ** 5 * 32})
  assert.equal(S.stats.certified, S.stats.leaves)
  const e = worst(S, f, extent)
  assert.ok(e <= tau, `projected x: ${e / tau} τ`)
  // Round trip: the same values, bit for bit.
  const copy = BezierSurface.fromData(structuredClone(S.toData()))
  for (let i = 0; i < 2000; i++) { const p = [extent[0] + random() * 70, extent[1] + random() * 37]; assert.equal(copy.at(p), S.at(p)) }
  assert.equal(copy.toData().version, 5)
}

// Data before v5 is not read: fromData() gives null (the caller rebuilds), the constructor says why.
{
  const S = BezierSurface.fromField({extent: [0, 0, 1, 1], at: ([x, y]) => x * y}, {tolerance: 1e-3})
  const data = S.toData(), old = {...data, version: 4}
  delete old.offset
  assert.equal(BezierSurface.fromData(old), null)
  assert.throws(() => BezierSurface.deserialize(old), /data version 4 is not read \(only 5\)/)
  const untagged = {...old}
  delete untagged.version
  assert.throws(() => BezierSurface.deserialize(untagged), /data version before 5 is not read/)
}
console.log('bezier surface storage ok')
