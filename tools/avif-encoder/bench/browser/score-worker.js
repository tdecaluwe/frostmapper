// Decode + score worker: decodes originals and AVIFs with this browser's own image decoders and computes the metrics.
// SPDX-License-Identifier: BSD-2-Clause
//   {type: 'decode', id, bytes, mime}            -> {type: 'decoded', id, rgba, nr (no-reference measures)} | {type: 'decoded', id, error}
//   {type: 'score', id, key, orig, avif}         -> {type: 'scored', id, key, metrics} | {..., error}
import {evaluate, noref} from './metrics.js'

async function decode(bytes, mime) {
  const bmp = await createImageBitmap(new Blob([bytes], {type: mime}), {colorSpaceConversion: 'none', premultiplyAlpha: 'none'})
  const cv = new OffscreenCanvas(bmp.width, bmp.height), ctx = cv.getContext('2d', {willReadFrequently: true})
  ctx.drawImage(bmp, 0, 0)
  const px = ctx.getImageData(0, 0, bmp.width, bmp.height)
  if (bmp.width !== 256 || bmp.height !== 256) throw new Error(`decoded ${bmp.width}x${bmp.height}`)
  return px.data
}

self.onmessage = async ({data}) => {
  try {
    if (data.type === 'decode') {
      const rgba = await decode(data.bytes, data.mime)
      const nr = noref(rgba)
      self.postMessage({type: 'decoded', id: data.id, rgba: rgba.buffer, nr}, [rgba.buffer])
    } else if (data.type === 'score') {
      const out = await decode(data.avif, 'image/avif')
      self.postMessage({type: 'scored', id: data.id, key: data.key, metrics: {...evaluate(new Uint8Array(data.orig), out), ...noref(out)}})
    }
  } catch (err) { self.postMessage({type: data.type === 'decode' ? 'decoded' : 'scored', id: data.id, key: data.key, error: String(err?.message ?? err)}) }
}
