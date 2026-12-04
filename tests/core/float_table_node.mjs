// FloatTable against a Map: one- and two-double keys, growth, overwrites,
// negative and fractional second keys, absent keys.
import assert from 'node:assert/strict'
import {FloatTable} from '../../core/float_table.js'

let seed = 3
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647

for (const arity of [1, 2]) {
  const table = new FloatTable(arity), reference = new Map()
  for (let i = 0; i < 50000; i++) {
    const a = Math.floor(random() * 2 ** 40) + (random() < .1 ? .5 : 0), b = arity === 2 ? (random() - .5) * 2 ** 30 : 0
    const value = random() < .05 ? NaN : random()
    table.set(a, b, value)
    reference.set(`${a},${b}`, [a, b, value])
    if (i % 7 === 0) {
      const [qa, qb, qv] = [...reference.values()][Math.floor(random() * reference.size)]
      table.set(qa, qb, qv + 1)
      reference.set(`${qa},${qb}`, [qa, qb, qv + 1])
    }
  }
  assert.equal(table.size, reference.size)
  for (const [a, b, value] of reference.values()) assert.ok(Object.is(table.get(a, b), value))
  assert.equal(table.get(2 ** 41, 0), undefined)
  if (arity === 2) {
    const [a, b] = reference.values().next().value
    assert.equal(table.get(a, b + 1), undefined)
  }
  assert.ok(table.byteLength >= 16 * table.size)
}
console.log('float table ok')
