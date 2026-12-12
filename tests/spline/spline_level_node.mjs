// LevelSpline.sublevelFloor against brute force: the lowest level at which the connected region {s <= v} holding a
// point has an area of at least A, over the leaves (a leaf joins at the lowest control of its patch).
import assert from 'node:assert/strict'
import {LevelSpline, TriangularSpline} from '../../spline/index.js'
import {steep} from './fields.mjs'

const s = LevelSpline.build(steep)
assert.ok(s instanceof LevelSpline && !(TriangularSpline.build(steep) instanceof LevelSpline), 'build/fromData make the class they are called on')
assert.ok(LevelSpline.fromData(s.toData()) instanceof LevelSpline)
const NL = s.leafCount, lo = new Float64Array(NL).fill(Infinity), area = new Float64Array(NL), c = new Float64Array(6)
for (let i = 0; i < NL; i++) {
  const {first, pieces} = s.leafEntries(i); if (first < 0) continue
  for (let e = first; e < first + Math.max(1, pieces); e++) for (let k = 10 * e; k < 10 * e + 10; k++) lo[i] = Math.min(lo[i], s.ct[k])
  s.leafCorners(i, c); area[i] = Math.abs((c[2] - c[0]) * (c[5] - c[1]) - (c[4] - c[0]) * (c[3] - c[1])) / 2
}
// brute force: for a seed leaf, over candidate levels (the leaves' lows, ascending) the region's area by flood
const brute = (seed, A) => {
  const levels = [...new Set(lo)].filter(v => v < Infinity).sort((a, b) => a - b)
  let best = levels[levels.length - 1]
  for (const v of levels) {
    if (lo[seed] > v) continue
    const seen = new Set([seed]), stack = [seed]; let total = 0
    while (stack.length) { const t = stack.pop(); total += area[t]; for (let e = 0; e < 3; e++) { const n = s.nb[3 * t + e]; if (n >= 0 && !seen.has(n) && lo[n] <= v) { seen.add(n); stack.push(n) } } }
    if (total >= A) { best = v; break }
  }
  return best
}
let checked = 0
{ // every leaf in random order, a flood settling others on the way: always the brute-force answer
  let seed = 7; const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
  const A = .003 * area.reduce((a, b) => a + b, 0), order = [...Array(NL).keys()].filter(i => lo[i] < Infinity).sort(() => random() - .5)
  const fresh = LevelSpline.fromData(s.toData())
  for (const i of order) { s.leafCorners(i, c); assert.equal(fresh.sublevelFloor((c[0] + c[2] + c[4]) / 3, (c[1] + c[3] + c[5]) / 3, A), brute(i, A), `leaf ${i} (random order)`); checked++ }
}
const total = area.reduce((a, b) => a + b, 0)
for (const share of [1e-4, 1e-3, .01, .1, .5, 2]) {
  const A = share * total
  for (let i = 0; i < NL; i += Math.max(1, Math.floor(NL / 40))) {
    if (lo[i] === Infinity) continue
    s.leafCorners(i, c); const x = (c[0] + c[2] + c[4]) / 3, y = (c[1] + c[3] + c[5]) / 3
    assert.equal(s.sublevelFloor(x, y, A), brute(i, A), `leaf ${i}, share ${share}`); checked++
    assert.equal(s.sublevelFloor(x, y, A), brute(i, A), 'memoised: the same')
  }
}
assert.equal(s.sublevelFloor(5, 5, 1), null, 'outside the extent: no value')
console.log(`sublevelFloor: ${checked} leaves x areas match the brute force`)
