// Encoder worker: holds every encoder and times them interleaved per tile.
// SPDX-License-Identifier: BSD-2-Clause
//   {type: 'init', encoders: [{name, wasm}]}                    -> {type: 'ready', names} | {type: 'error'}
//   {type: 'tile', id, rgba, qualities, rounds}                -> {type: 'done', id, results: {name: {q: {ms, avif|error}}}}
// Every round runs all (encoder, quality) jobs for the tile in a rotating order, so a change in machine load hits all
// encoders alike; the reported time is the best of the rounds, the AVIF the one from the first successful run.
import {createEncoder} from '../../src/fmavif.js'

let encs = [], options
self.onmessage = async ({data}) => {
  try {
    if (data.type === 'init') {
      ({options} = await import('../quality_scale.mjs'))   // it awaits its table: imported above, the first message would be lost
      encs = []
      for (const e of data.encoders) encs.push({name: e.name, speedTune: e.speedTune, enc: await createEncoder(new URL(e.wasm, self.location.href))})
      // warm up (JIT tiers, memory growth) on a synthetic tile
      const warm = new Uint8ClampedArray(256 * 256 * 4)
      for (let i = 0; i < warm.length; i += 4) { warm[i] = (i >> 2) & 255; warm[i + 1] = (i >> 10) & 255; warm[i + 2] = 128; warm[i + 3] = 255 }
      for (const e of encs) await e.enc.encodeTile(warm, {...options(75), speedTune: e.speedTune})
      self.postMessage({type: 'ready', names: encs.map(e => e.name)})
      return
    }
    if (data.type === 'tile') {
      const rgba = new Uint8ClampedArray(data.rgba), jobs = []
      for (const e of encs) for (const q of data.qualities) jobs.push({e, q})
      const res = Object.fromEntries(encs.map(e => [e.name, {}]))
      for (let r = 0; r < data.rounds; r++)
        for (let k = 0; k < jobs.length; k++) {
          const {e, q} = jobs[(k + r * 3 + data.id) % jobs.length], slot = res[e.name][q] ??= {ms: Infinity}
          try {
            const t0 = performance.now(), out = await e.enc.encodeTile(rgba, {...options(q), speedTune: e.speedTune}), ms = performance.now() - t0
            slot.ms = Math.min(slot.ms, ms)
            if (!slot.avif) slot.avif = out.slice().buffer
          } catch (err) { slot.error = String(err?.message ?? err) }
        }
      const transfer = []
      for (const e of Object.values(res)) for (const s of Object.values(e)) if (s.avif) transfer.push(s.avif)
      self.postMessage({type: 'done', id: data.id, results: res}, transfer)
    }
  } catch (err) { self.postMessage({type: 'error', id: data.id, error: String(err?.message ?? err)}) }
}
