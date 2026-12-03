// Tiny loader for fmavif.wasm (standalone wasm, no Emscripten JS runtime).
// SPDX-License-Identifier: BSD-2-Clause
//
//   const enc = await createEncoder(new URL('fmavif.wasm', import.meta.url))
//   const avif = await enc.encodeTile(imageData.data, {quality: 75, keepRatio: 90, originalBytes})
//
// Options: quality (0..100, default 75), alphaQuality (default 100 = lossless), keepRatio and
// originalBytes (encodeTile returns null = "keep the original" unless the AVIF is at most keepRatio %
// of originalBytes), width/height (default 256). Everything else (speed 7, screen tuning, 4:4:4,
// BT.601, PSNR tuning, CDEF) is fixed in the module, which is profile-split to the code that
// configuration executes and has libaom's slower-speed decision tables zeroed (see ../README.md).
// Returns Uint8Array | null.

async function compile(source) {
  if (source instanceof WebAssembly.Module) return source
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return WebAssembly.compile(source)
  const response = source instanceof Response ? source : await fetch(source)
  if (WebAssembly.compileStreaming && response.headers.get('content-type') === 'application/wasm')
    return WebAssembly.compileStreaming(response)
  return WebAssembly.compile(await response.arrayBuffer())
}

function instantiate(module) {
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
  // Functions split off the lean module (never executed on the verified corpus) trap here.
  const placeholder = new Proxy({}, {get: () => () => { throw new Error('fmavif: code outside the lean module reached') }})
  const imports = {}
  for (const {module: m} of WebAssembly.Module.imports(module))
    imports[m] ??= m === 'env' ? env : m === 'placeholder' ? placeholder : wasi
  const instance = new WebAssembly.Instance(module, imports)
  memory = instance.exports.memory
  instance.exports._initialize?.()
  return instance.exports
}

export async function createEncoder(source = new URL('fmavif.wasm', import.meta.url)) {
  const module = await compile(source)
  let x = instantiate(module)
  const uniform = new Map() // RGBA colour of a uniform tile -> encoded bytes (deterministic)
  return {
    get exports() { return x }, // for tooling (profiling)
    async encodeTile(rgba, options = {}) {
      const {quality = 75, alphaQuality = 100, keepRatio = 0, originalBytes = 0, width = 256, height = 256} = options
      if (rgba.length !== width * height * 4) throw new Error('fmavif: bad pixel buffer size')
      const px = new Uint32Array(rgba.buffer, rgba.byteOffset, width * height)
      let same = true
      for (let i = 1, c = px[0]; i < px.length; i++) if (px[i] !== c) { same = false; break }
      const key = same && `${px[0]}:${width}x${height}:${quality}:${alphaQuality}`
      if (key && uniform.has(key)) return keep(uniform.get(key).slice(), originalBytes, keepRatio)
      let out
      try {
        const input = x.fm_alloc(rgba.length)
        new Uint8Array(x.memory.buffer, input, rgba.length).set(rgba)
        const n = x.fm_encode(input, width, height, quality, alphaQuality)
        x.fm_dealloc(input)
        if (n < 0) throw new Error('fmavif: encode failed')
        out = new Uint8Array(x.memory.buffer, x.fm_result(), n).slice()
        x.fm_release()
      } catch (e) {
        x = instantiate(module) // a trap leaves the instance unusable
        throw e
      }
      if (key) { if (uniform.size > 64) uniform.clear(); uniform.set(key, out.slice()) } // callers may transfer `out`
      return keep(out, originalBytes, keepRatio)
    },
  }
}

// keepRatio: return null (keep the original file) unless the AVIF is at most that % of it.
function keep(out, originalBytes, keepRatio) {
  if (keepRatio > 0 && originalBytes > 0 && out.length * 100 > originalBytes * keepRatio) return null
  return out
}
