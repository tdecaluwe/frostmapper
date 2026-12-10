// toData() / fromData(): the data is structured-cloneable and its buffers transferable; the copy answers at(),
// certified() and locate() exactly as the original, holds no builder (no certificates, no check). A spline clipped
// by a domain of curves or polygons carries the domain in its data; one clipped by a predicate (domain.inside) needs
// the predicate again.
import assert from 'node:assert/strict'
import {MessageChannel, receiveMessageOnPort} from 'node:worker_threads'
import {TriangularSpline} from '../../spline/index.js'
import {jump, discCurves, discPolygon, discInside} from './fields.mjs'

let seed = 11
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const same = (a, b, E, n = 20000) => {
  for (let i = 0; i < n; i++) {
    const p = [E[0] + random() * (E[2] - E[0]), E[1] + random() * (E[3] - E[1])]
    assert.equal(b.at(p), a.at(p)); assert.equal(b.certified(p), a.certified(p)); assert.equal(b.locate(...p), a.locate(...p))
  }
  for (let i = 0; i < a.vxy.length; i += 2) { const p = [a.vxy[i], a.vxy[i + 1]]; assert.equal(b.at(p), a.at(p)) } // mesh vertices
}

{ // jump: bands about the jump (null there) survive the trip
  const s = TriangularSpline.build(jump)
  assert.equal(s.certificates, undefined); assert.equal(s.check, undefined)
  const data = s.toData(), copy = TriangularSpline.fromData(structuredClone(data))
  same(s, copy, [0, 0, 1, 1])
  assert.deepEqual(copy.stats, s.stats); assert.equal(copy.bytes, s.bytes)
  assert.equal(s.at([.3, .5 + .1 * Math.sin(1.8)]), null, 'on the jump: null')
  assert.equal(s.at([1.5, .5]), null, 'outside the extent: null')
  // transferred through a port: the original's buffers are detached, the received copy still answers
  const fresh = TriangularSpline.build(jump).toData(), list = TriangularSpline.transferables(fresh)
  assert.ok(list.length > 5 && list.every(b => b instanceof ArrayBuffer))
  const {port1, port2} = new MessageChannel()
  port1.postMessage(fresh, list)
  assert.equal(fresh.vxy.byteLength, 0, 'transferred')
  const got = TriangularSpline.fromData(receiveMessageOnPort(port2).message)
  same(s, got, [0, 0, 1, 1], 5000)
  port1.close()
}
for (const [name, field] of [['curves', discCurves], ['polygons', discPolygon]]) { // the domain travels in the data
  const s = TriangularSpline.build(field), data = s.toData()
  assert.equal(data.clip.kind, 'domain', name)
  const copy = TriangularSpline.fromData(structuredClone(data))
  same(s, copy, [0, 0, 1, 1])
  assert.equal(copy.at([.05, .05]), null, `${name}: outside the disc`)
}
{ // a predicate does not: fromData needs it again
  const s = TriangularSpline.build(discInside), data = s.toData()
  assert.equal(data.clip.kind, 'inside')
  assert.throws(() => TriangularSpline.fromData(structuredClone(data)), /pass \{inside\}/)
  same(s, TriangularSpline.fromData(structuredClone(data), {inside: discInside.domain.inside}), [0, 0, 1, 1], 5000)
  assert.equal(s.at([.05, .05]), null, 'outside the disc')
  assert.notEqual(s.at([.5, .5]), null)
}
{ // no field needed for an unclipped spline, and none for a domain-clipped one: fromData takes the data alone
  assert.equal(TriangularSpline.build(jump).toData().clip, null)
}
console.log('spline data: ok')
