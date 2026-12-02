// Tiny loader for fmavif.wasm (standalone wasm, no Emscripten JS runtime).
// SPDX-License-Identifier: BSD-2-Clause
//
//   const enc = await createEncoder(new URL('fmavif.wasm', import.meta.url),
//                                   {full: new URL('fmavif-full.wasm', import.meta.url)})
//   const avif = await enc.encodeTile(imageData.data, {quality: 75})   // Uint8Array | null
//
// fmavif.wasm is the lean primary module: profile-split (only functions the shipped
// presets execute) and with the encoder-decision neural-net tables of libaom's
// slower speeds zeroed (see ../README.md). It is valid only for the options in
// `leanOk` below (speed 7 with screen tuning, as in the presets). Anything else is
// routed to `full`, the unmodified module, which is fetched on first use; if a
// lean call still reaches a split-out function it throws NeedsFull internally and
// the encoder retries on `full`.
//
// encodeTile returns null when `keepRatio` is set and the AVIF would not be at
// least that much smaller than `originalBytes` (keep the original file).

const OPTION_NAMES = ['quality', 'alphaQuality', 'speed', 'matrix', 'subsample', 'tuneScreen',
  'intrabc', 'palette', 'sharpness', 'deltaqMode', 'chromaDeltaq', 'aqMode', 'tune', 'cdef', 'keepRatio']
const DEFAULTS = {quality: 75, alphaQuality: 100, speed: 7, matrix: 6, subsample: 0, tuneScreen: 1,
  intrabc: 0, palette: -1, sharpness: 0, deltaqMode: -1, chromaDeltaq: -1, aqMode: -1, tune: 1,
  cdef: -1, keepRatio: 0}

async function compile(source) {
  if (source instanceof WebAssembly.Module) return source
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return WebAssembly.compile(source)
  const response = source instanceof Response ? source : await fetch(source)
  if (WebAssembly.compileStreaming && response.headers.get('content-type') === 'application/wasm')
    return WebAssembly.compileStreaming(response)
  return WebAssembly.compile(await response.arrayBuffer())
}

class NeedsFull extends Error {}

// Options the lean module was verified for (byte-identical to the full module on the corpus).
const leanOk = o => o.speed === 7 && o.tuneScreen === 1 && !o.intrabc && o.palette < 0 && !o.sharpness &&
  o.deltaqMode < 0 && o.chromaDeltaq < 0 && o.aqMode < 0

function instantiate(module, noops) {
  let memory
  const fail = () => { throw new Error('fmavif: unsupported system call') }
  const wasi = new Proxy({
    fd_write(fd, iov, iovcnt, nwritten) { // discard stdio, report bytes written
      const v = new DataView(memory.buffer); let n = 0
      for (let i = 0; i < iovcnt; i++) {
        const len = v.getUint32(iov + 8 * i + 4, true); n += len
        if (globalThis.FMAVIF_DEBUG && fd === 2)
          console.error(new TextDecoder().decode(new Uint8Array(memory.buffer, v.getUint32(iov + 8 * i, true), len)).trimEnd())
      }
      v.setUint32(nwritten, n, true); return 0
    },
    environ_sizes_get(count, size) { const v = new DataView(memory.buffer); v.setUint32(count, 0, true); v.setUint32(size, 0, true); return 0 },
    environ_get() { return 0 },
    proc_exit(code) { throw new Error(`fmavif: exit(${code})`) },
  }, {get: (t, k) => t[k] ?? (() => 52 /* ENOSYS */)})
  // Built with -sSUPPORT_LONGJMP=0: setjmp returns 0, longjmp (libaom's error
  // path, e.g. out of memory) traps; the instance is then recreated.
  const env = new Proxy({emscripten_notify_memory_growth() {}, setjmp: () => 0,
    longjmp() { throw new Error('fmavif: libaom internal error') }}, {get: (t, k) => t[k] ?? fail})
  const placeholder = new Proxy({}, {get: (_, k) => noops?.has(k) ? () => 0 : () => { throw new NeedsFull('split function reached') }})
  const imports = {}
  for (const {module: m} of WebAssembly.Module.imports(module))
    imports[m] ??= m === 'env' ? env : m === 'placeholder' ? placeholder : wasi
  const instance = new WebAssembly.Instance(module, imports)
  memory = instance.exports.memory
  instance.exports._initialize?.()
  return instance.exports
}

export async function createEncoder(source = new URL('fmavif.wasm', import.meta.url), {full, noops} = {}) {
  let module = await compile(source)
  let x = instantiate(module, noops)
  let fullLoaded = false
  const useFull = async () => {
    if (fullLoaded) return
    fullLoaded = true
    module = await compile(full)
    x = instantiate(module)
  }
  const uniform = new Map() // RGBA colour of a uniform tile -> encoded bytes (deterministic)
  return {
    get module() { return module },
    get exports() { return x }, // for tooling (profiling)
    async encodeTile(rgba, options = {}) {
      const {width = 256, height = 256, originalBytes = 0} = options
      const opts = OPTION_NAMES.map(k => options[k] ?? DEFAULTS[k])
      const ctl = (options.ctl ?? []).flat() // experiments: [[AV1E_id, value], ...]
      if (full && !fullLoaded && !leanOk({...DEFAULTS, ...options})) await useFull()
      if (rgba.length !== width * height * 4) throw new Error('fmavif: bad pixel buffer size')
      const px = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height)
      let same = true
      for (let i = 1, c = px[0]; i < px.length; i++) if (px[i] !== c) { same = false; break }
      const key = same && `${px[0]}:${width}x${height}:${opts}:${ctl}`
      if (key && uniform.has(key)) return keep(uniform.get(key).slice(), originalBytes, opts.at(-1))
      let out
      try {
        const input = x.fm_alloc(rgba.length), o = x.fm_alloc(4 * (opts.length + ctl.length))
        new Uint8Array(x.memory.buffer, input, rgba.length).set(rgba)
        new Int32Array(x.memory.buffer, o, opts.length + ctl.length).set([...opts.slice(0, -1), ...ctl, opts.at(-1)])
        // keep_ratio is applied here so the uniform-tile cache stays valid.
        const n = x.fm_encode(input, width, height, o, opts.length - 1 + ctl.length, 0)
        x.fm_dealloc(input); x.fm_dealloc(o)
        if (n < 0) throw new Error('fmavif: encode failed')
        out = new Uint8Array(x.memory.buffer, x.fm_result(), n).slice()
        x.fm_release()
      } catch (e) {
        if (e instanceof NeedsFull && full && !fullLoaded) {
          await useFull()
          return this.encodeTile(rgba, options)
        }
        x = instantiate(module, noops) // a trap leaves the instance unusable
        throw e
      }
      if (key) { if (uniform.size > 64) uniform.clear(); uniform.set(key, out.slice()) } // callers may transfer `out`
      return keep(out, originalBytes, opts.at(-1))
    },
  }
}

function keep(out, originalBytes, keepRatio) {
  if (keepRatio > 0 && originalBytes > 0 && out.length * 100 > originalBytes * keepRatio) return null
  return out
}
