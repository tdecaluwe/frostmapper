import {decodeTerrarium,sourceKeyOf,sourceUrl} from '../terrain/elevation.js?v=route-compulsory-cut-resample-aligned-release-v1'

export const protocol = 3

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

async function readPrefixBatch(reader, remaining) {
 const chunks=[]
 while(remaining>0){
  const {done,value}=await reader.read()
  if(done)return {done:true,chunks}
  chunks.push(value)
  remaining-=value.byteLength
 }
 return {done:false,chunks}
}

async function streamRows(key,rows,ctx) {
 const shallow=rows<=9
 const opened=await ctx.request(shallow?'route-stream-shallow-open':'route-stream-open',key)
 if(!opened)return null
 const abort=new AbortController()
 let reader,byteLength,target,closed=false
 const close=()=>{
  if(closed)return
  closed=true
  abort.abort()
  void reader?.cancel().catch(()=>{})
  ctx.notify('route-stream-close',opened.token)
 }
 try{
  const signal=AbortSignal.any([abort.signal,ctx.signal,AbortSignal.timeout(15000)])
  const url=new URL(sourceUrl(key))
  url.searchParams.set('frostmapper-route-stream','1')
  const response=fetch(url,{signal})
  const prepare=value=>{
   if(!value.ok||!value.body)return false
   byteLength=Number(value.headers.get('content-length'))
   if(!Number.isInteger(byteLength)||byteLength<25||byteLength>2*1024*1024)return false
   const proportional=Math.round(byteLength*rows/512*FIRST_FRACTION)
   target=Math.min(byteLength,Math.max(shallow?6144:4096,proportional))
   reader=value.body.getReader()
   return true
  }
  // Combine the header and small body read into one worker suspension.
  // Only I/O runs while suspended; decoding resumes in the job queue.
  let first
  if(shallow){
   first=await ctx.wait(response.then(value=>prepare(value)?readPrefixBatch(reader,target):null),true)
   if(!first)return null
  }else if(!prepare(await ctx.wait(response)))return null
  const decoder=new LosslessTerrainRows(rows)
  let consumed=0,promoteNext=shallow
  for(;;){
   const {done,chunks}=first??await ctx.wait(readPrefixBatch(reader,target-consumed),promoteNext)
   if(!first)promoteNext=false
   first=null
   for(const chunk of chunks)decoder.push(chunk)
   consumed=decoder.bytesRead
   const ready=decoder.hasRows()
   if(decoder.fileSize&&decoder.fileSize!==byteLength)return null
   if(ready){
    close()
    return decoder.finish()
   }
   if(done)return null
   if(consumed>=byteLength)return null
   target=Math.min(byteLength,consumed+BATCH_BYTES)
  }
 }finally{
  close()
 }
}
export async function run({z, x, y,rows}, ctx) {
 if(rows){
  const key=sourceKeyOf(z,x,y)
  try{
   const pixels=await streamRows(key,rows,ctx)
   if(pixels)return {result:{pixels,resolved:key},transfer:[pixels.heights.buffer]}
  }catch{ctx.signal.throwIfAborted()}
 }
 const {png, key: resolved} = await ctx.request('elevation-tile', {z, x, y, owner: 'routing'})
 const pixels = await decodeLosslessWebP(png, ctx) ?? await decodeTerrarium(png, {wait: ctx.wait})
 return {result: {pixels, resolved}, transfer: [pixels.heights.buffer]}
}

// Incremental decoder for the bare, 512-pixel lossless terrain profile.
// RFC 9649 §3. It emits only rows backed by completed entropy tokens.
const NEED_MORE = Symbol('more bytes')
const SIDE = 512
const LIMIT = 2 * 1024 * 1024
const LENGTH_ORDER = [17,18,0,1,2,3,4,5,16,6,7,8,9,10,11,12,13,14,15]
const PLANE = [
 0,1,1,0,1,1,-1,1,0,2,2,0,1,2,-1,2,2,1,-2,1,2,2,-2,2,0,3,3,0,
 1,3,-1,3,3,1,-3,1,2,3,-2,3,3,2,-3,2,0,4,4,0,1,4,-1,4,4,1,-4,1,
 3,3,-3,3,2,4,-2,4,4,2,-4,2,0,5,3,4,-3,4,4,3,-4,3,5,0,1,5,-1,5,
 5,1,-5,1,2,5,-2,5,5,2,-5,2,4,4,-4,4,3,5,-3,5,5,3,-5,3,0,6,6,0,
 1,6,-1,6,6,1,-6,1,2,6,-2,6,6,2,-6,2,4,5,-4,5,5,4,-5,4,3,6,-3,6,
 6,3,-6,3,0,7,7,0,1,7,-1,7,5,5,-5,5,7,1,-7,1,4,6,-4,6,6,4,-6,4,
 2,7,-2,7,7,2,-7,2,3,7,-3,7,7,3,-7,3,5,6,-5,6,6,5,-6,5,8,0,4,7,
 -4,7,7,4,-7,4,8,1,8,2,6,6,-6,6,8,3,5,7,-5,7,7,5,-7,5,8,4,6,7,
 -6,7,7,6,-7,6,8,5,7,7,-7,7,8,6,8,7,
]

function invalid(message) {
 throw new Error('Unsupported or invalid lossless terrain: ' + message)
}

class Bits {
 constructor() {
  this.bytes = new Uint8Array(16384)
  this.length = 0
  this.bit = 0
  this.end = 0
  this.tableEntries = 0
 }
 push(chunk) {
  const end = this.length + chunk.length
  if (end > LIMIT) invalid('compressed byte limit')
  if (end > this.bytes.length) {
   const larger = new Uint8Array(Math.min(LIMIT, Math.max(end, this.bytes.length * 2)))
   larger.set(this.bytes)
   this.bytes = larger
  }
  this.bytes.set(chunk, this.length)
  this.length = end
  this.end = Math.min(end, this.payloadEnd ?? end) * 8
 }
 peek() {
  const offset = this.bit >>> 3, b = this.bytes
  return (b[offset] | b[offset+1] << 8 | b[offset+2] << 16 | b[offset+3] << 24) >>> (this.bit & 7)
 }
 read(count) {
  if (this.bit + count > this.end) throw NEED_MORE
  const value = this.peek() & ((1 << count) - 1)
  this.bit += count
  return value
 }
}

function makeCode(lengths, bits) {
 const counts = new Uint16Array(16)
 let max = 0, leaves = 0, single = 0
 for (let symbol = 0; symbol < lengths.length; symbol++) {
  const depth = lengths[symbol]
  if (!depth) continue
  counts[depth]++
  leaves++
  single = symbol
  if (depth > max) max = depth
 }
 if (!leaves) invalid('empty prefix code')
 if (leaves === 1) return {single}
 const size = 1 << max
 const starts = new Uint16Array(16)
 let occupied = 0
 for (let depth = 1; depth <= max; depth++) {
  starts[depth] = occupied
  occupied = (occupied + counts[depth]) * 2
  if (occupied > 2 << depth) invalid('prefix code overfilled')
 }
 if (occupied !== size * 2) invalid('incomplete prefix code')
 bits.tableEntries += size
 if (bits.tableEntries > 524288) invalid('prefix table limit')
 const table = new Uint16Array(size)
 for (let symbol = 0; symbol < lengths.length; symbol++) {
  const depth = lengths[symbol]
  if (!depth) continue
  let canonical = starts[depth]++, reversed = 0
  for (let j = 0; j < depth; j++) {
   reversed = reversed * 2 + (canonical & 1)
   canonical >>>= 1
  }
  const value = (symbol << 4) | depth
  for (let slot = reversed; slot < size; slot += 1 << depth) table[slot] = value
 }
 return {table, mask:size-1}
}

function symbol(bits, code) {
 if (!code.table) return code.single
 const entry = code.table[bits.peek() & code.mask]
 const count = entry & 15
 if (bits.bit + count > bits.end) throw NEED_MORE
 bits.bit += count
 return entry >>> 4
}

function readCode(bits, alphabet) {
 const lengths = new Uint8Array(alphabet)
 if (bits.read(1)) {
  const count = bits.read(1)+1
  const first = bits.read(bits.read(1) ? 8 : 1)
  if (first >= alphabet) invalid('prefix symbol out of range')
  lengths[first] = 1
  if (count === 2) {
   const second = bits.read(8)
   if (second >= alphabet) invalid('prefix symbol out of range')
   lengths[second] = 1
  }
 } else {
  const metaLengths = new Uint8Array(19)
  const count = bits.read(4)+4
  for (let i = 0; i < count; i++) metaLengths[LENGTH_ORDER[i]] = bits.read(3)
  const meta = makeCode(metaLengths, bits)
  const symbols = bits.read(1) ? 2+bits.read(2+2*bits.read(3)) : alphabet
  if (symbols > alphabet) invalid('code count exceeds alphabet')
  let previous = 8, index = 0
  for (let i = 0; i < symbols && index < alphabet; i++) {
   const value = symbol(bits, meta)
   if (value < 16) {
    lengths[index++] = value
    if (value) previous = value
   } else {
    const count = value === 16 ? 3+bits.read(2) : value === 17 ? 3+bits.read(3) : 11+bits.read(7)
    if (index + count > alphabet) invalid('code length repeat exceeds alphabet')
    if (value === 16) lengths.fill(previous,index,index+count)
    index += count
   }
  }
 }
 return makeCode(lengths,bits)
}

function lzValue(bits, prefix) {
 if (prefix < 4) return prefix+1
 const extra = (prefix-2) >>> 1
 return ((2+(prefix&1)) << extra) + bits.read(extra) + 1
}

function ceilShift(value, shift) {
 return (value+(1<<shift)-1) >>> shift
}

function imageHeader(bits, width, height, spatial, retainedRows=height) {
 const cacheBits = bits.read(1) ? bits.read(4) : -1
 if (cacheBits === 0 || cacheBits > 11) invalid('color cache size')
 const cache = cacheBits < 0 ? null : new Int32Array(1 << cacheBits)
 let regionShift = 0, regionWidth = 0, map = null, groups = 1
 if (spatial && bits.read(1)) {
  regionShift = bits.read(3)+2
  regionWidth = ceilShift(width,regionShift)
  map = readAuxImage(bits,regionWidth,ceilShift(height,regionShift))
  for (let i = 0; i < map.length; i++) {
   map[i] = (map[i] >>> 8) & 65535
   groups = Math.max(groups,map[i]+1)
  }
  if (groups > 256) invalid('prefix region limit')
 }
 const codes = []
 for (let i = 0; i < groups; i++) {
  codes.push([
   readCode(bits,280+(cache?.length ?? 0)),
   readCode(bits,256), readCode(bits,256), readCode(bits,256), readCode(bits,40),
  ])
 }
 const distances = new Uint16Array(120)
 for (let i = 0; i < 120; i++) distances[i] = Math.max(1,PLANE[2*i] + PLANE[2*i+1]*width)
 return {width,height,cache,cacheShift:32-cacheBits,regionShift,regionWidth,map,codes,distances,
  output:new Int32Array(width*retainedRows), position:0}
}

function readPixels(bits, image, target) {
 const {width,cache,cacheShift,regionShift,regionWidth,map,codes,distances,output} = image
 let pos = image.position
 let token = bits.bit
 try {
  while (pos < target) {
   token = bits.bit
   const group = codes[map ? map[(Math.floor(pos/width) >>> regionShift)*regionWidth + (pos%width >>> regionShift)] : 0]
   const green = symbol(bits,group[0])
   if (green < 256) {
    const red = symbol(bits,group[1]), blue = symbol(bits,group[2]), alpha = symbol(bits,group[3])
    const pixel = (alpha << 24) | (red << 16) | (green << 8) | blue
    output[pos++] = pixel
    if (cache) cache[Math.imul(pixel,0x1e35a7bd) >>> cacheShift] = pixel
   } else if (green < 280) {
    const count = lzValue(bits,green-256)
    const rawDistance = lzValue(bits,symbol(bits,group[4]))
    const distance = rawDistance <= 120 ? distances[rawDistance-1] : rawDistance-120
    let end=pos+count
    if(distance>pos)invalid('backward reference range')
    if(end>output.length){
     if(end>width*image.height)invalid('backward reference range')
     end=output.length
    }
    for (; pos < end; pos++) {
     const pixel = output[pos-distance]
     output[pos] = pixel
     if (cache) cache[Math.imul(pixel,0x1e35a7bd) >>> cacheShift] = pixel
    }
   } else {
    output[pos++] = cache[green-280]
   }
  }
 } catch (error) {
  if (error !== NEED_MORE) throw error
  bits.bit = token
 }
 image.position = pos
 return pos >= target
}

function readAuxImage(bits,width,height) {
 const image = imageHeader(bits,width,height,false)
 if (!readPixels(bits,image,width*height)) throw NEED_MORE
 return image.output
}

function add(a,b) {
 return (((a&0x00ff00ff)+(b&0x00ff00ff))&0x00ff00ff) |
  (((a&0xff00ff00)+(b&0xff00ff00))&0xff00ff00)
}

function average(a,b) {
 return (a&b) + (((a^b)&0xfefefefe) >>> 1)
}

function clamp(value) {
 return value < 0 ? 0 : value > 255 ? 255 : value
}

function predictor(mode,left,up,upperLeft,upperRight) {
 switch(mode) {
 case 0:return 0xff000000
 case 1:return left
 case 2:return up
 case 3:return upperRight
 case 4:return upperLeft
 case 5:return average(average(left,upperRight),up)
 case 6:return average(left,upperLeft)
 case 7:return average(left,up)
 case 8:return average(upperLeft,up)
 case 9:return average(up,upperRight)
 case 10:return average(average(left,upperLeft),average(up,upperRight))
 case 11:{
  let toLeft = 0, toUp = 0
  for (let shift = 0; shift < 32; shift += 8) {
   const diagonal = (upperLeft >>> shift)&255
   toLeft += Math.abs(((up >>> shift)&255)-diagonal)
   toUp += Math.abs(((left >>> shift)&255)-diagonal)
  }
  return toLeft < toUp ? left : up
 }
 case 12:
 case 13:{
  let result = 0
  const basis = mode === 13 ? average(left,up) : left
  for (let shift = 0; shift < 32; shift += 8) {
   const value = (basis >>> shift)&255
   const diagonal = (upperLeft >>> shift)&255
   const delta = mode === 13 ? Math.trunc((value-diagonal)/2) : ((up >>> shift)&255)-diagonal
   result |= clamp(value+delta) << shift
  }
  return result
 }
 default:invalid('predictor outside profile')
 }
}

const signed = value => (value << 24) >> 24

function invert(pixels, width, rows, transforms) {
 for (let t = transforms.length-1; t >= 0; t--) {
  const {kind,lookup,shift,regionWidth,originalWidth} = transforms[t]
  if (kind === 3) {
   const expanded = new Int32Array(originalWidth*rows)
   const field = 8 >>> shift, mask = (1<<field)-1
   for (let y = 0; y < rows; y++) for (let x = 0; x < originalWidth; x++) {
    const packed = (pixels[y*width+(x>>>shift)] >>> 8)&255
    expanded[y*originalWidth+x] = lookup[(packed >>> ((x&((1<<shift)-1))*field))&mask] ?? 0
   }
   pixels = expanded
   width = originalWidth
  } else if (kind === 2) {
   for (let i = 0; i < pixels.length; i++) {
    const green = (pixels[i]>>>8)&255
    pixels[i] = add(pixels[i],green | (green<<16))
   }
  } else if (kind === 1) {
   for (let y = 0; y < rows; y++) for (let x = 0; x < width; x++) {
    const i = y*width+x, value = pixels[i], coefficients = lookup[(y>>>shift)*regionWidth+(x>>>shift)]
    const green = signed(value>>>8)
    const red = (value>>>16) + ((signed(coefficients)*green)>>5)
    const blue = value + ((signed(coefficients>>>8)*green)>>5) + ((signed(coefficients>>>16)*signed(red))>>5)
    pixels[i] = (value&0xff00ff00) | ((red&255)<<16) | (blue&255)
   }
  } else {
   for (let y = 0; y < rows; y++) for (let x = 0; x < width; x++) {
    const i = y*width+x
    const value = !y ? (x ? pixels[i-1] : 0xff000000) : !x ? pixels[i-width]
     : predictor((lookup[(y>>>shift)*regionWidth+(x>>>shift)]>>>8)&255,
      pixels[i-1],pixels[i-width],pixels[i-width-1],pixels[i-width+1])
    pixels[i] = add(pixels[i],value)
   }
  }
 }
 return pixels
}

class LosslessTerrainRows {
 #bits = new Bits()
 #image = null
 #transforms = null
 #fileSize = null
 #requested
 constructor(rows){this.#requested=rows}
 push(chunk) {
  this.#bits.push(chunk)
 }
 get bytesRead() {return this.#bits.length}
 get fileSize() {return this.#fileSize}
 hasRows() {
  const requested=this.#requested
  if(!Number.isInteger(requested)||requested<1||requested>SIDE)invalid('row request')
  if(!this.#image&&!this.#header())return false
  const {width}=this.#image
  if(readPixels(this.#bits,this.#image,requested*width))return true
  if(this.#bits.length>=this.#fileSize)invalid('incomplete entropy payload')
  return false
 }
 finish() {
  const {width,output}=this.#image,requested=this.#requested
  // No more rows will be read after this call, so transforms can reuse
  // the exact prefix buffer instead of copying the entropy output.
  const pixels=invert(output,width,requested,this.#transforms)
  const heights=new Float32Array(SIDE*requested)
  for (let i = 0; i < pixels.length; i++) {
   const rgb = pixels[i], alpha = rgb>>>24
   if (alpha === 255) heights[i] = ((rgb&0xffffff)-8388608)/256
   else if(alpha===0)heights[i]=NaN
   else invalid('partially transparent pixel')
  }
  return {heights,size:SIDE,validRows:requested}
 }
 #header() {
  const bits = this.#bits
  if (bits.length < 25) return false
  const header = new DataView(bits.bytes.buffer)
  const length = header.getUint32(16,true)
  this.#fileSize = 20 + length + (length&1)
  if (header.getUint32(0,true)!==0x46464952 || header.getUint32(8,true)!==0x50424557 ||
    header.getUint32(12,true)!==0x4c385056 || header.getUint8(20)!==0x2f ||
    header.getUint32(4,true)+8!==this.#fileSize || length<5 || this.#fileSize>LIMIT) invalid('bare VP8L container required')
  bits.payloadEnd = 20+length
  bits.end = Math.min(bits.payloadEnd,bits.length)*8
  if (bits.length > this.#fileSize) invalid('bytes after bare VP8L')
  bits.bit = 21*8
  bits.tableEntries = 0
  const transforms = []
  try {
   let width = bits.read(14)+1
   const height = bits.read(14)+1
   bits.read(1)
   if (width!==SIDE || height!==SIDE || bits.read(3)!==0) invalid('tile dimensions or version')
   let used = 0
   while (bits.read(1)) {
    const kind = bits.read(2)
    if (used & (1<<kind)) invalid('repeated transform')
    used |= 1<<kind
    if (kind < 2) {
     const shift = bits.read(3)+2, regionWidth = ceilShift(width,shift)
     const lookup = readAuxImage(bits,regionWidth,ceilShift(height,shift))
     transforms.push({kind,lookup,shift,regionWidth})
    } else if (kind === 3) {
     const size = bits.read(8)+1, lookup = readAuxImage(bits,size,1)
     for (let i = 1; i < size; i++) lookup[i] = add(lookup[i],lookup[i-1])
     const shift = size <= 2 ? 3 : size <= 4 ? 2 : size <= 16 ? 1 : 0
     transforms.push({kind,lookup,shift,originalWidth:width})
     width = ceilShift(width,shift)
    } else {
     transforms.push({kind})
    }
   }
   this.#image = imageHeader(bits,width,height,true,this.#requested)
   this.#transforms = transforms
   return true
  } catch (error) {
   if (error !== NEED_MORE) throw error
   if (bits.length >= this.#fileSize) invalid('incomplete header')
   return false
  }
 }
}

const BATCH_BYTES=8192
const FIRST_FRACTION=.63
