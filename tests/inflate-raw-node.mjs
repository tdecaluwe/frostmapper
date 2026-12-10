// The synchronous raw-DEFLATE decoder (src/map/reprojection/inflate-raw.js)
// against zlib's deflateRaw at several levels and strategies (stored, fixed
// and dynamic blocks; short and long matches) and the CompressionStream's
// output: the same bytes back. Truncated or mis-sized input throws.
import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import {inflateRaw} from '../src/map/reprojection/inflate-raw.js'

let seed = 1; const random = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296 }
const OPTIONS = [{level: 9}, {level: 1}, {level: 0}, {strategy: zlib.constants.Z_FIXED}, {strategy: zlib.constants.Z_HUFFMAN_ONLY}, {strategy: zlib.constants.Z_RLE}]
let streams = 0
for (let t = 0; t < 1500; t++) {
  // random bytes over a random alphabet, with copies at random distances
  const length = Math.floor(random() ** 2 * 200000), bytes = new Uint8Array(length), alphabet = 1 + Math.floor(random() * 256)
  for (let k = 0; k < length;) {
    if (random() < .3 && k > 10) { const d = 1 + Math.floor(random() * Math.min(k, 40000)), n = Math.min(length - k, 3 + Math.floor(random() * 300)); for (let j = 0; j < n; j++, k++) bytes[k] = bytes[k - d] }
    else bytes[k++] = Math.floor(random() * alphabet)
  }
  for (const options of OPTIONS) { assert.deepEqual(inflateRaw(zlib.deflateRawSync(bytes, options), length), bytes, `stream ${t} ${JSON.stringify(options)}`); streams++ }
}
for (let t = 0; t < 100; t++) {
  const bytes = new Uint8Array(Math.floor(random() * 50000)).map(() => Math.floor(random() * 8))
  const deflated = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer())
  assert.deepEqual(inflateRaw(deflated, bytes.length), bytes); streams++
}
const hello = zlib.deflateRawSync(Buffer.from('hello'))
assert.equal(new TextDecoder().decode(inflateRaw(hello, 5)), 'hello')
for (const [input, size] of [[new Uint8Array([7]), 5], [new Uint8Array(0), 5], [hello.subarray(0, 3), 5], [hello, 4], [hello, 6]]) assert.throws(() => inflateRaw(input, size))
console.log(`inflateRaw: ${streams} streams equal to their input; bad input throws`)
