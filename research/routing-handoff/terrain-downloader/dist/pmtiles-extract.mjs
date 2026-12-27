export const SOURCE = 'https://download.mapterhorn.com/6-33-17.pmtiles'
export const BOUNDS = [7.045, 61.872, 8.015, 62.328]
const HEADER_SIZE = 127
const MAX_ROOT = 16384 - HEADER_SIZE

export function tileId(z, x, y) {
 let id = (4 ** z - 1) / 3
 for (let s = 2 ** (z - 1); s >= 1; s /= 2) {
  const rx = x & s, ry = y & s
  id += ((3 * rx) ^ ry) * s
  if (!ry) [x, y] = rx ? [s - 1 - y, s - 1 - x] : [y, x]
 }
 return id
}

export function directory(bytes) {
 let pos = 0
 const read = () => {
  let value = 0, scale = 1
  while (pos < bytes.length && scale <= 2 ** 49) {
   const octet = bytes[pos++]
   value += (octet & 127) * scale
   if (octet < 128) return value
   scale *= 128
  }
  throw Error('The source returned an invalid PMTiles index.')
 }
 const count = read()
 if (count > bytes.length) throw Error('The source returned an invalid PMTiles directory length.')
 const entries = Array.from({length: count}, () => ({}))
 let id = 0
 for (const entry of entries) entry.id = id += read()
 for (const entry of entries) entry.run = read()
 for (const entry of entries) entry.length = read()
 for (const [i, entry] of entries.entries()) {
  const offset = read(), prev = entries[i - 1]
  entry.offset = offset === 0 && prev ? prev.offset + prev.length : offset - 1
 }
 return entries
}

function encode(entries) {
 const bytes = []
 const write = value => {
  while (value >= 128) {
   bytes.push((value % 128) | 128)
   value = Math.floor(value / 128)
  }
  bytes.push(value)
 }
 write(entries.length)
 let previous = 0
 for (const entry of entries) {
  write(entry.id - previous)
  previous = entry.id
 }
 for (const entry of entries) write(entry.run)
 for (const entry of entries) write(entry.length)
 for (const [i, entry] of entries.entries()) {
  const prev = entries[i - 1]
  write(prev && prev.offset + prev.length === entry.offset ? 0 : entry.offset + 1)
 }
 return new Uint8Array(bytes)
}

const gzip = async bytes => new Uint8Array(await new Response(
 new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip')),
).arrayBuffer())

async function inflate(bytes, compression) {
 if (compression === 1) return bytes
 if (compression !== 2) throw Error('This archive uses an unsupported directory compression.')
 return new Uint8Array(await new Response(
  new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip')),
 ).arrayBuffer())
}

function tileIds(bounds, z) {
 const width = 2 ** z
 const x = lon => Math.floor((lon + 180) / 360 * width)
 const y = lat => Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * width / 2)
 const ids = []
 for (let j = y(bounds[3]); j <= y(bounds[1]); j++) {
  for (let i = x(bounds[0]); i <= x(bounds[2]); i++) ids.push(tileId(z, i, j))
 }
 return ids.sort((a, b) => a - b)
}

function find(entries, id) {
 let left = 0, right = entries.length
 while (left < right) {
  const mid = (left + right) >> 1
  if (entries[mid].id <= id) left = mid + 1
  else right = mid
 }
 const e = entries[left - 1]
 return e && (e.run === 0 || id - e.id < e.run) ? e : null
}

function sourceReader(url) {
 let identity
 return async (offset, length, signal) => {
  for (let attempt = 0; ; attempt++) {
   try {
    const response = await fetch(url, {signal, headers: {Range: `bytes=${offset}-${offset + length - 1}`}})
    if (response.status !== 206) {
     await response.body?.cancel()
     throw Error(`Mapterhorn did not return the requested byte range (HTTP ${response.status}).`)
    }
    const etag = response.headers.get('etag')
    if (identity && etag && identity !== etag) throw Error('Mapterhorn updated the archive. Reload and try again.')
    identity ??= etag
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length !== length) throw Error('Mapterhorn returned an incomplete byte range.')
    return bytes
   } catch (error) {
    if (signal?.aborted || attempt >= 2) throw error
    await new Promise(resolve => setTimeout(resolve, 350 * (attempt + 1)))
   }
  }
 }
}

export async function planExtract({
 zoom, bounds = BOUNDS, read = sourceReader(SOURCE), signal, onProgress = () => {},
}) {
 const raw = await read(0, HEADER_SIZE, signal)
 if (String.fromCharCode(...raw.slice(0, 7)) !== 'PMTiles' || raw[7] !== 3) throw Error('Mapterhorn did not return a PMTiles v3 archive.')
 const header = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
 const value = offset => Number(header.getBigUint64(offset, true))
 const compression = header.getUint8(97)
 const loadDir = async (offset, size) => directory(await inflate(await read(offset, size, signal), compression))
 const root = await loadDir(value(8), value(16))
 const leafBase = value(40), dataBase = value(56), dirs = new Map()
 const entries = [], ids = tileIds(bounds, zoom)
 let missing = 0
 for (const id of ids) {
  signal?.throwIfAborted()
  let entry = find(root, id)
  for (let depth = 0; entry?.run === 0; depth++) {
   if (depth === 4) throw Error('The archive directory nesting is unsupported.')
   if (!dirs.has(entry.offset)) {
    dirs.set(entry.offset, await loadDir(leafBase + entry.offset, entry.length))
    onProgress(dirs.size)
   }
   entry = find(dirs.get(entry.offset), id)
  }
  if (entry) entries.push({id, offset: entry.offset, length: entry.length, run: 1})
  else missing++
 }
 if (!entries.length) throw Error('No terrain tiles were found at this zoom.')
 const ranges = []
 let dataSize = 0
 const byOffset = [...entries].sort((a, b) => a.offset - b.offset)
 for (const entry of byOffset) {
  let group = ranges.at(-1)
  const end = entry.offset + entry.length
  if (!group || entry.offset > group.end + 4096 || (end - group.start > 1024 * 1024 && end > group.end)) {
   group = {start: entry.offset, end, output: dataSize}
   ranges.push(group)
   dataSize += end - entry.offset
  } else if (end > group.end) {
   dataSize += end - group.end
   group.end = end
  }
  entry.offset = group.output + entry.offset - group.start
 }
 const leaves = [], rootEntries = []
 let leafSize = 0
 let rootOut = await gzip(encode(entries))
 if (rootOut.length > MAX_ROOT) {
  for (let i = 0; i < entries.length; i += 256) {
   const leaf = await gzip(encode(entries.slice(i, i + 256)))
   rootEntries.push({id: entries[i].id, run: 0, length: leaf.length, offset: leafSize})
   leaves.push(leaf)
   leafSize += leaf.length
  }
  rootOut = await gzip(encode(rootEntries))
 }
 if (rootOut.length > MAX_ROOT) throw Error('The extract is too wide for the download index.')
 const meta = await gzip(new TextEncoder().encode(JSON.stringify({name: 'Tafjordfjella terrain', attribution: 'Mapterhorn', format: 'webp'})))
 const output = raw.slice()
 const out = new DataView(output.buffer)
 const set = (field, val) => out.setBigUint64(field, BigInt(val), true)
 set(8, HEADER_SIZE)
 set(16, rootOut.length)
 set(24, HEADER_SIZE + rootOut.length)
 set(32, meta.length)
 set(40, HEADER_SIZE + rootOut.length + meta.length)
 set(48, leafSize)
 set(56, HEADER_SIZE + rootOut.length + meta.length + leafSize)
 set(64, dataSize)
 set(72, entries.length)
 set(80, entries.length)
 set(88, new Set(entries.map(e => `${e.offset}:${e.length}`)).size)
 out.setUint8(96, 0)
 out.setUint8(97, 2)
 out.setUint8(100, zoom)
 out.setUint8(101, zoom)
 bounds.forEach((n, i) => out.setInt32(102 + 4 * i, Math.round(n * 1e7), true))
 out.setUint8(118, zoom)
 out.setInt32(119, Math.round((bounds[0] + bounds[2]) * 5e6), true)
 out.setInt32(123, Math.round((bounds[1] + bounds[3]) * 5e6), true)
 const prefix = [output, rootOut, meta, ...leaves]
 return {prefix, ranges, read, dataBase, count: entries.length, missing, zoom,
  size: dataSize + prefix.reduce((sum, bytes) => sum + bytes.length, 0)}
}

export async function writeExtract(plan, write, {signal, progress = () => {}} = {}) {
 let done = 0
 for (const chunk of plan.prefix) {
  signal?.throwIfAborted()
  await write(chunk)
  done += chunk.length
 }
 for (let i = 0; i < plan.ranges.length; i += 4) {
  const chunks = await Promise.all(plan.ranges.slice(i, i + 4).map(({start, end}) =>
   plan.read(plan.dataBase + start, end - start, signal)))
  for (const chunk of chunks) {
   signal?.throwIfAborted()
   await write(chunk)
   done += chunk.length
  }
  progress(done)
 }
}
