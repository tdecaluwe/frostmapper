import {decodeTerrarium} from '../terrain/elevation.js?v=route-normal-rolling64default-v1'

export const protocol = 1

// A bare VP8L image has no animation, colour profile, or orientation
// metadata. Other containers keep the existing canvas decode.
function isBareLosslessWebP(bytes) {
 if (!(bytes instanceof ArrayBuffer) || bytes.byteLength < 25) return false
 const header = new DataView(bytes)
 const chunk = header.getUint32(16, true)
 return header.getUint32(0) === 0x52494646 && header.getUint32(4, true) + 8 === bytes.byteLength &&
  header.getUint32(8) === 0x57454250 && header.getUint32(12) === 0x5650384c &&
  chunk >= 5 && 20 + chunk + (chunk & 1) === bytes.byteLength && header.getUint8(20) === 0x2f
}

async function decodeLosslessWebP(bytes, ctx) {
 const Decoder = globalThis.ImageDecoder
 if (!Decoder || !isBareLosslessWebP(bytes)) return null
 try {
  const decoder = new Decoder({data: bytes, type: 'image/webp', colorSpaceConversion: 'none'})
  try {
   const {image} = await ctx.wait(decoder.decode())
   try {
    const {format, displayWidth: size, displayHeight} = image
    if (displayHeight !== size || !['RGBA', 'RGBX', 'BGRA', 'BGRX'].includes(format)) return null
    const rgba = new Uint8Array(image.allocationSize())
    const [{offset, stride}] = await ctx.wait(image.copyTo(rgba))
    const reversed = format.startsWith('BG')
    const red = reversed ? 2 : 0, blue = reversed ? 0 : 2
    const hasAlpha = format.endsWith('A')
    const heights = new Float32Array(size * size)
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
     const src = offset + y * stride + 4 * x, dst = y * size + x
     const alpha = hasAlpha ? rgba[src + 3] : 255
     if (alpha === 255) heights[dst] = (rgba[src + red] * 65536 + rgba[src + 1] * 256 + rgba[src + blue] - 8388608) / 256
     else if (alpha === 0) heights[dst] = NaN
     // A canvas can round partially transparent RGB during premultiplication.
     else return null
    }
    return {heights, size}
   } finally { image.close() }
  } finally { decoder.close() }
 } catch {
  ctx.signal.throwIfAborted()
  return null
 }
}

export async function run({z, x, y}, ctx) {
 const {png, key: resolved} = await ctx.request('elevation-tile', {z, x, y, owner: 'routing'})
 const pixels = await decodeLosslessWebP(png, ctx) ?? await decodeTerrarium(png, {wait: ctx.wait})
 return {result: {pixels, resolved}, transfer: [pixels.heights.buffer]}
}
