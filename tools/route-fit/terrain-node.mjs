// Terrarium tiles for planner runs in Node: fetched once, kept in a disk
// cache directory, decoded with a minimal PNG reader (8-bit RGB/RGBA).
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import {terrariumUrl} from '../../src/map/terrain/elevation.js'
import {terrariumElevation} from '../../src/map/terrain/slope.js'

function decodePng(bytes) {
 let offset = 8, width, height, channels, data = []
 while (offset < bytes.length) {
  const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8)
  const body = bytes.subarray(offset + 8, offset + 8 + length)
  if (type === 'IHDR') {
   width = body.readUInt32BE(0); height = body.readUInt32BE(4)
   if (body[8] !== 8 || body[12]) throw Error('Unsupported PNG')
   channels = {2: 3, 6: 4}[body[9]]
   if (!channels) throw Error('Unsupported PNG colour type')
  } else if (type === 'IDAT') data.push(body)
  offset += 12 + length
 }
 const raw = zlib.inflateSync(Buffer.concat(data)), stride = width * channels
 const out = new Uint8Array(width * height * channels)
 for (let y = 0; y < height; y++) {
  const filter = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
  for (let x = 0; x < stride; x++) {
   const a = x >= channels ? out[y * stride + x - channels] : 0
   const b = y ? out[(y - 1) * stride + x] : 0
   const c = y && x >= channels ? out[(y - 1) * stride + x - channels] : 0
   let v = row[x]
   if (filter === 1) v += a
   else if (filter === 2) v += b
   else if (filter === 3) v += (a + b) >> 1
   else if (filter === 4) {const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c}
   out[y * stride + x] = v & 255
  }
 }
 return {width, height, channels, pixels: out}
}

export function nodeTileLoader(directory) {
 fs.mkdirSync(directory, {recursive: true})
 const decoded = new Map(), pending = new Map()
 return function loadTile(z, x, y) {
  const n = 2 ** z
  x = ((x % n) + n) % n; y = Math.max(0, Math.min(n - 1, y))
  const key = `${z}/${x}/${y}`
  if (decoded.has(key)) return Promise.resolve(decoded.get(key))
  if (!pending.has(key)) pending.set(key, (async () => {
   const file = path.join(directory, `${z}-${x}-${y}.png`)
   let bytes
   if (fs.existsSync(file)) bytes = fs.readFileSync(file)
   else {
    for (let attempt = 0; ; attempt++) {
     try {
      const response = await fetch(terrariumUrl(key))
      if (!response.ok) throw Error(`HTTP ${response.status}`)
      bytes = Buffer.from(await response.arrayBuffer()); break
     } catch (error) { if (attempt > 3) throw error; await new Promise(r => setTimeout(r, 1000 * 2 ** attempt)) }
    }
    fs.writeFileSync(file, bytes)
   }
   const {pixels, channels} = decodePng(bytes)
   const heights = new Float32Array(256 * 256)
   for (let i = 0; i < heights.length; i++) heights[i] = channels === 4 && !pixels[i * 4 + 3] ? NaN
    : terrariumElevation(pixels[i * channels], pixels[i * channels + 1], pixels[i * channels + 2])
   decoded.set(key, heights)
   if (decoded.size > 4000) decoded.delete(decoded.keys().next().value)
   pending.delete(key)
   return heights
  })())
  return pending.get(key)
 }
}
