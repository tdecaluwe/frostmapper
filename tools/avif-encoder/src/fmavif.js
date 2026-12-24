// Tiny loader for fmavif.wasm (standalone wasm, no Emscripten JS runtime).
// SPDX-License-Identifier: BSD-2-Clause
//
//   const enc = await createEncoder()
//   const avif = await enc.encodeTile(imageData.data, {quality: 75, keepRatio: 90, originalBytes})
//
// Options: quality (0..100, default 75), alphaQuality (default 100 = lossless), keepRatio and
// originalBytes (encodeTile returns null = "keep the original" unless the AVIF is at most keepRatio %
// of originalBytes), width/height (default 256), greyMono (tiny only, default true: code tiles with R = G = B everywhere
// as monochrome AVIF: -0.3 % bytes, -3..4 % encode time on them; false if a browser cannot decode 4:0:0 AVIF). Everything else (speed 7, screen tuning, 4:4:4,
// BT.601, PSNR tuning, CDEF) is fixed in the module, which is profile-split to the code that
// configuration executes and has libaom's slower-speed decision tables zeroed (see ../README.md).
// speedTune (Tiny): a logarithmic budget from 1x Ultra's work at 1 to 100x at 0.
// The C++ build defaults to s50 on the numbered scale and holds at full activation below its saturation point.
// The three-price build defaults to 1 and pairs every lossy speedTune with the same effort; effort: null is speedTune alone,
// effort without speedTune is effort alone.
// Tiny quality 100 preserves RGBA, including RGB under zero alpha.
// losslessColor optionally overrides automatic color selection in wide Tiny at quality 100:
// 'auto', 'gbr8', 'ycgco-re10', or 'gbr10'. Preserves RGB beneath zero alpha.
// The three-price build takes no quality but dB: db (default 38.5) and alphaDb (default: alpha stays exact), any number, more
// is better. It is what a hard tile gets; easy ones come out higher. lossless: true keeps every RGBA value. A slider of 0 to
// 100 belongs to the caller: 20 + slider * 0.28 covers what is useful.
// Returns Uint8Array | null.
//
// A three-price build in two parts (../tiny/PARTS.md): the first encodes everything, the later one adds slow searches.
//   const enc = await createEncoder(first, {variant: 'tiny', later})   // nothing is fetched for `later` yet
//   enc.loadLater()                                                    // on demand; resolves once the encoder is complete
//   await enc.encodeTile(pixels, {speedTune: 0, complete: true})       // waits for the later part, rejects if it cannot load
// `later`: a URL, a Response, bytes or a WebAssembly.Module; a page can compile it once and give it to every worker, also as
// loadLater(module). Until it is there, and if it fails, encodes go on with the first part. A failed load can be repeated.

const BUILDS = new Map([
  ['libaom', new URL('../dist/fmavif.wasm', import.meta.url)],
  ['tiny-cpp', new URL('../dist/tiny-cpp.wasm', import.meta.url)],
  ['tiny-wide', new URL('../dist/tiny-wide.wasm', import.meta.url)],
  ['tiny', new URL('../dist/tiny-wide.wasm', import.meta.url)],
])
const KEPT_MEMORY = 16 << 20
const DEFAULT_SPEED_TUNE = (100 - 50) / 99
const LOSSLESS_COLORS = new Map([['auto', 0], ['gbr8', 1], ['ycgco-re10', 2], ['gbr10', 3]])

async function compile(source) {
  if (source instanceof WebAssembly.Module) return source
  if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) return WebAssembly.compile(source)
  const response = source instanceof Response ? source : await fetch(source)
  if (!response.ok) throw new Error(`fmavif: WASM request failed (HTTP ${response.status})`)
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

export async function createEncoder(source, {variant = 'libaom', later} = {}) {
  const url = BUILDS.get(variant)
  if (!url) throw new Error(`fmavif: unknown encoder variant "${variant}"`)
  const module = await compile(source ?? url)
  let x, laterPart, loading
  // The later part fills the function table of the instance it is given and offers its searches: parts of other builds do not link.
  const attach = part => new WebAssembly.Instance(part, {e: x})
  const fresh = () => {
    x = instantiate(module)
    if (laterPart) attach(laterPart)
  }
  fresh()
  const priced = typeof x.fm_encode_db === 'function', tuned = priced || typeof x.fm_encode_tuned === 'function'
  if (variant !== 'libaom' && !tuned) throw new Error('fmavif: Tiny requires the speedTune WASM ABI')
  const uniform = new Map() // RGBA colour of a uniform tile -> encoded bytes (deterministic)
  return {
    get exports() { return x }, // for tooling (profiling)
    loadLater(source = later) {
      return loading ??= (async () => {
        if (!source) throw new Error('fmavif: no later part was given')
        const part = await compile(source)
        attach(part) // encodes are synchronous, so this falls between two of them
        laterPart = part
        uniform.clear()
      })().catch(e => {
        loading = undefined
        throw e instanceof WebAssembly.LinkError ? new Error('fmavif: the later part belongs to another build', {cause: e}) : e
      })
    },
    async encodeTile(rgba, options = {}) {
      const {quality = 75, alphaQuality = 100, db = 38.5, alphaDb, lossless = false, keepRatio = 0, originalBytes = 0, width = 256, height = 256, greyMono = true, speedTune, effort, losslessColor, complete = false} = options
      if (complete) await this.loadLater()
      if (priced && (!Number.isFinite(db) || (alphaDb !== undefined && !Number.isFinite(alphaDb)) || (options.quality !== undefined && options.db === undefined && !lossless)))
        throw new Error('fmavif: this build takes its quality in dB (db, alphaDb) or lossless: true')
      if (!priced && (options.db !== undefined || alphaDb !== undefined || lossless) && options.quality === undefined)
        throw new Error('fmavif: db, alphaDb and lossless require the three-price build')
      const exact = priced ? lossless : quality === 100
      if (effort != null && (!(effort >= 0 && effort <= 1) || exact || !priced))
        throw new Error('fmavif: effort requires the three-price build, a number from 0 to 1 and a lossy quality')
      const speed = speedTune ?? effort ?? (priced ? 1 : tuned ? DEFAULT_SPEED_TUNE : undefined)
      // Speed brings the same effort along, unless effort is null. Below 0: none.
      const price = exact ? -1 : effort === undefined ? speed : effort ?? -1
      const alone = effort != null && speedTune === undefined
      if (speed !== undefined && (!tuned ||
          !Number.isFinite(speed) || speed < 0 || speed > 1 ||
          (!priced && (!Number.isInteger(quality) || quality < 0 || quality > 100))))
        throw new Error('fmavif: speedTune requires the C++ build, a number from 0 to 1, and integer quality from 0 to 100')
      let colorMode
      if (losslessColor !== undefined) {
        colorMode = LOSSLESS_COLORS.get(losslessColor)
        if (colorMode === undefined || typeof x.fm_encode_lossless !== 'function' ||
            !exact)
          throw new Error('fmavif: losslessColor requires the wide Tiny build and a lossless encode')
      }
      if (!ArrayBuffer.isView(rgba) || rgba.BYTES_PER_ELEMENT !== 1)
        throw new Error('fmavif: expected a byte array of RGBA pixels')
      const pixelCount = width * height
      if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
          !Number.isSafeInteger(pixelCount * 4) || rgba.byteLength !== pixelCount * 4)
        throw new Error('fmavif: bad tile dimensions or pixel buffer size')
      // The tiny encoders write one AV1 tile: up to 4096 pixels wide and 2304 blocks of 64x64 pixels.
      if (variant !== 'libaom' && (width > 4096 || height > 65536 ||
          Math.ceil(width / 64) * Math.ceil(height / 64) > 2304))
        throw new Error(`fmavif: tiny encoders do not support ${width}×${height} pixels (at most 4096 wide and 4096×2304 in all)`)

      const aq = tuned && exact ? 100 : alphaQuality
      const scale = priced ? exact ? 'exact' : `${db}dB:${alphaDb}` : `${quality}:${aq}`
      const key = uniformPixel(rgba, pixelCount)
      const cacheKey = key === undefined ? undefined : `${key}:${width}x${height}:${scale}:${greyMono ? 1 : 0}:${speed ?? 'preset'}${priced ? `e${price}${alone ? '' : '+'}` : ''}${colorMode === undefined ? '' : `:color${colorMode}`}`
      const cached = uniform.get(cacheKey)
      if (cached) return keep(cached, originalBytes, keepRatio)?.slice() ?? null
      let out
      try {
        const input = x.fm_alloc(rgba.byteLength)
        if (!input) throw new Error('fmavif: pixel buffer allocation failed')
        new Uint8Array(x.memory.buffer, input, rgba.byteLength)
          .set(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.byteLength))
        x.fm_grey_mono?.(greyMono ? 1 : 0)
        if (priced) x.fm_effort(price, alone ? 1 : 0)
        let n
        if (colorMode !== undefined) n = x.fm_encode_lossless(input, width, height, speed, colorMode)
        else if (priced) n = x.fm_encode_db(input, width, height, db, alphaDb ?? 0, exact ? 1 : alphaDb === undefined ? 2 : 0, speed)
        else if (tuned) n = x.fm_encode_tuned(input, width, height, quality, aq, speed)
        else n = x.fm_encode(input, width, height, quality, aq)
        x.fm_dealloc(input)
        const result = x.fm_result()
        if (n === -2) throw new Error(`fmavif: unsupported size ${width}×${height}`)
        if (n === -3) throw new Error(`fmavif: ${width}×${height} pixels need more than the encoder's memory limit`)
        if (n <= 0 || !result) throw new Error('fmavif: encode failed')
        out = new Uint8Array(x.memory.buffer, result, n).slice()
        x.fm_release()
        // WASM memory never shrinks: after a large image go on with a fresh instance instead of holding its memory.
        if (tuned && x.memory.buffer.byteLength > KEPT_MEMORY) fresh()
      } catch (e) {
        fresh() // a trap leaves the instance unusable
        throw e
      }
      if (cacheKey !== undefined) {
        if (uniform.size === 64) uniform.delete(uniform.keys().next().value)
        uniform.set(cacheKey, out.slice()) // callers may transfer `out`
      }
      return keep(out, originalBytes, keepRatio)
    },
  }
}

function uniformPixel(rgba, pixelCount) {
  if (rgba.byteOffset % 4 === 0) {
    const pixels = new Uint32Array(rgba.buffer, rgba.byteOffset, pixelCount)
    const color = pixels[0]
    for (let i = 1; i < pixelCount; i++) if (pixels[i] !== color) return undefined
    return color
  }
  const view = new DataView(rgba.buffer, rgba.byteOffset, rgba.byteLength)
  // Use the same byte order as Uint32Array so aligned and unaligned views share the cache.
  const color = view.getUint32(0, littleEndian)
  for (let i = 4; i < rgba.byteLength; i += 4)
    if (view.getUint32(i, littleEndian) !== color) return undefined
  return color
}

const littleEndian = new Uint8Array(new Uint32Array([1]).buffer)[0] === 1

// keepRatio: return null (keep the original file) unless the AVIF is at most that % of it.
function keep(out, originalBytes, keepRatio) {
  if (keepRatio > 0 && originalBytes > 0 && out.length * 100 > originalBytes * keepRatio) return null
  return out
}
