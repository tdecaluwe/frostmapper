// SPDX-License-Identifier: BSD-2-Clause
// The encoder in two parts (tiny/PARTS.md) against the single module: node bench/test_parts.mjs FIRST LATER SINGLE [OTHER_FIRST] [FILES_DIR]
// OTHER_FIRST: a first part of another build, which must refuse LATER. FILES_DIR: writes the first part's files for a decoder check.
import assert from 'node:assert/strict'
import {readFileSync, writeFileSync} from 'node:fs'
import {createEncoder} from '../src/fmavif.js'
import {picture} from './parts_picture.mjs'

const [first, later, single, other] = await Promise.all(process.argv.slice(2, 6).map(f => WebAssembly.compile(readFileSync(f))))
const files = process.argv[6], variant = 'tiny'
const make = (module, options) => createEncoder(module, {variant, ...options}), encode = (e, p, o) => e.encodeTile(p.rgba, {...p, ...o}).then(Buffer.from)

// Complete: the single module's files. The first part alone: valid files (decoded by test_parts.sh), the same ones where no search is missing.
const whole = await make(single), alone = await make(first), both = await make(first, {later})
await both.loadLater()
const cases = []
for (const [width, height] of [[1, 1], [3, 130], [16, 16], [65, 33], [200, 120], [256, 256]])
  for (const alpha of [false, true])
    for (const [name, options] of [['lossless', {lossless: true}], ['1', {db: 38}], ['.7', {db: 34, speedTune: .7}], ['0', {db: 42, speedTune: 0}], ['alpha', {db: 38, alphaDb: 36, speedTune: .5}]])
      if (name !== 'alpha' || alpha) cases.push([picture(width, height, alpha), name, options])
let differ = 0
for (const [p, name, options] of cases) {
  const what = `${p.width}x${p.height} ${name}${p.alpha ? ' transparent' : ''}`, expected = await encode(whole, p, options), got = await encode(alone, p, options)
  assert((await encode(both, p, options)).equals(expected), `both parts differ from the single module: ${what}`)
  assert.equal(got.toString('latin1', 4, 12), 'ftypavif', what)
  if (options.lossless) assert(got.equals(expected), `lossless must not need the later part: ${what}`)
  differ += !got.equals(expected)
  if (files) { writeFileSync(`${files}/${what.replaceAll(' ', '_')}.avif`, got); writeFileSync(`${files}/${what.replaceAll(' ', '_')}.rgba`, p.rgba) }
}
assert(differ > 3, 'no case needed the later part: the comparison shows nothing')

// Loading: on demand, between encodes, once; waiting for it; again after a trap and after a dropped instance.
const tile = picture(256, 256, false), slow = {db: 42, speedTune: 0}, complete = await encode(whole, tile, slow), partial = await encode(alone, tile, slow)
assert(!partial.equals(complete))
{
  const e = await make(first, {later}), before = encode(e, tile, slow), load = e.loadLater(), waiting = encode(e, tile, {...slow, complete: true})
  assert.equal(e.loadLater(), load, 'one load at a time')
  assert((await before).equals(partial)); assert((await waiting).equals(complete)); await load
  const table = x => Object.values(x).find(v => v instanceof WebAssembly.Table)
  let x = e.exports; for (let i = table(x).length; --i > 0;) table(x).set(i, null)
  await assert.rejects(encode(e, tile, slow), WebAssembly.RuntimeError)
  assert.notEqual(e.exports, x); assert((await encode(e, tile, slow)).equals(complete), 'after a trap')
  x = e.exports; const large = picture(1600, 1100, false); await encode(e, large, {db: 34})
  assert.notEqual(e.exports, x, 'a large image must drop its instance'); assert((await encode(e, tile, slow)).equals(complete), 'after a dropped instance')
}
// A failed load leaves the first part working and can be repeated.
{
  const e = await make(other ?? first, {later: other ? later : new Uint8Array(9)})
  await assert.rejects(encode(e, tile, {...slow, complete: true}), other ? /another build/ : WebAssembly.CompileError)
  assert((await encode(e, tile, slow)).equals(partial)); await assert.rejects(e.loadLater())
  if (!other) { await e.loadLater(later); assert((await encode(e, tile, slow)).equals(complete)) }
  await assert.rejects((await make(first)).loadLater(), /no later part/)
}
console.log(`${cases.length} encodes with both parts equal the single module's; ${differ} of them differ with the first part alone; loading: ok`)
