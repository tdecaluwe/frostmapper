// Web Worker wrapper around fmavif.js.
// SPDX-License-Identifier: BSD-2-Clause
//
//   const worker = new Worker(new URL('worker.js', import.meta.url), {type: 'module'})
//   worker.postMessage({type: 'init', variant: 'tiny', wasm: urlOrModuleOrBytes})  // optional, async
//   worker.postMessage({id, type: 'later', wasm})     // a build in two parts: attach the later part -> {id, complete: true}
//   worker.postMessage({id, type: 'encode', rgba /* ArrayBuffer */, preset: 'kartverket',
//                       originalBytes: 37000}, [rgba])
//   -> {id, avif: ArrayBuffer | null, ms}        null = "keep the original file"
//
// Errors come back as {id, error: string}. The pixel buffer is transferred in
// and is not returned.
import {createEncoder} from './fmavif.js'
import {PRESETS} from './presets.js'

let encoder
function ready({wasm, variant, later}) {
  encoder ??= createEncoder(wasm, {variant, later}).catch(error => {
    encoder = undefined
    throw error
  })
  return encoder
}

self.onmessage = async ({data}) => {
  const {id, type} = data ?? {}
  try {
    if (type === 'init') {
      await ready(data)
      self.postMessage({id, ready: true})
      return
    }
    if (type === 'later') {
      if (!encoder) throw new Error('fmavif: the later part needs an encoder first')
      await (await encoder).loadLater(data.wasm)
      self.postMessage({id, complete: true})
      return
    }
    if (type !== 'encode') throw new Error(`fmavif: unknown worker message "${type}"`)
    const enc = await ready(data)
    const options = {...(PRESETS[data.preset] ?? PRESETS.default), ...data.options,
      originalBytes: data.originalBytes ?? 0}
    const t0 = performance.now()
    const avif = await enc.encodeTile(new Uint8ClampedArray(data.rgba), options)
    const ms = performance.now() - t0
    self.postMessage({id, avif: avif && avif.buffer, ms}, avif ? [avif.buffer] : [])
  } catch (e) {
    self.postMessage({id, error: String(e?.message ?? e)})
  }
}
