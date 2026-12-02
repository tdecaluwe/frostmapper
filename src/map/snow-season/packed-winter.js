// One winter of a chunk in memory, for any number of nested ranges R (one
// per snow depth): per cell the 2R endpoints of the nested intervals (days
// from Sep 1 of that winter, 0 … 366, nine bits each), in order
// s0..s(R-1), e(R-1)..e0, and the number of known ranges (quality, enough
// bits for 0..R), in bytes:
//
//   [low byte of endpoint 0] … [low byte of endpoint 2R-1] [tail]
//
// The tail holds bit 8 of each endpoint (endpoint f at bit f), then the
// quality, least significant bits first. For the five depths: 10 + 2 bytes,
// 12 per cell. Reading an endpoint is a byte and a bit. Winters are stored as
// these bytes, deflate-compressed (levels.js): with every endpoint's low
// byte at a byte boundary and a cell's bytes together, neighbouring cells
// that share endpoints share bytes, which deflate finds (4.8% smaller than
// 9-bit fields packed back to back on 12 real chunk-winters).
//
// packWinterWords/unpackWinterWords convert from and to the interval codec's
// records (interval-codec.js, 8 bytes per cell for five depths), kept for
// reference: deflate on these bytes is both smaller and much faster to read
// on real data. Another codec with the same interface can be given, such as
// the reference arithmetic codec (arithmetic-interval-codec.js).
import {yearCodec,winterWordBytes,SNOW_RANGES} from './annual-seasons.js?v=snow-levels-v2'

const DAY_MASK=511
const layouts=new Map()
/** Where a cell's fields sit for `ranges` nested ranges: {ranges, fields
 * (2R), bytes (per cell), qualityByte, qualityShift, qualityBits,
 * qualityMask, start[r], end[r]: field numbers}. */
export function winterLayout(ranges=SNOW_RANGES){
 if(!layouts.has(ranges)){
  if(!Number.isInteger(ranges)||ranges<1||ranges>100)throw new RangeError('Unsupported number of ranges')
  const fields=2*ranges,qualityBits=Math.ceil(Math.log2(ranges+1))
  layouts.set(ranges,{ranges,fields,bytes:fields+Math.ceil((fields+qualityBits)/8),
   qualityByte:fields+(fields>>>3),qualityShift:fields&7,qualityBits,qualityMask:(1<<qualityBits)-1,
   start:Array.from({length:ranges},(_,r)=>r),end:Array.from({length:ranges},(_,r)=>fields-1-r)})
 }
 return layouts.get(ranges)
}
/** Endpoint f of the cell whose bytes start at `at`. */
export function readField(cells,at,f,{fields}){return cells[at+f]|((cells[at+fields+(f>>>3)]>>>(f&7))&1)<<8}
function writeField(cells,at,f,{fields},value){
 cells[at+f]=value&255
 if(value>>>8)cells[at+fields+(f>>>3)]|=1<<(f&7)
}
/** Quality of the cell whose bytes start at `at`. */
export function readQuality(cells,at,{qualityByte,qualityShift,qualityBits,qualityMask}){
 const i=at+qualityByte
 return (qualityShift+qualityBits>8?cells[i]|cells[i+1]<<8:cells[i])>>>qualityShift&qualityMask
}
function writeQuality(cells,at,{qualityByte,qualityShift},quality){
 const v=quality<<qualityShift,i=at+qualityByte
 cells[i]|=v&255;if(v>>>8)cells[i+1]|=v>>>8
}

/** {endpoints: start0, end0, start1, end1, ... per cell (Uint16Array or
 * array), quality: known ranges per cell} → Uint8Array */
export function packWinter({endpoints,quality},{cells=quality.length,ranges=SNOW_RANGES}={}){
 const layout=winterLayout(ranges),packed=new Uint8Array(cells*layout.bytes)
 if(endpoints.length!==cells*2*ranges)throw new RangeError('Wrong number of winter endpoints')
 for(let cell=0;cell<cells;cell++){
  const at=cell*layout.bytes,from=cell*2*ranges
  for(let r=0;r<ranges;r++){
   const start=endpoints[from+2*r],end=endpoints[from+2*r+1]
   if(!(start<=end&&end<=DAY_MASK))throw new RangeError('Invalid winter interval')
   writeField(packed,at,layout.start[r],layout,start);writeField(packed,at,layout.end[r],layout,end)
  }
  if(quality[cell]>ranges)throw new RangeError('Invalid winter quality')
  writeQuality(packed,at,layout,quality[cell])
 }
 return packed
}

/** {data: interval codec records, quality} → Uint8Array (reference). */
export function packWinterWords(year,{data,quality},{cells=quality.length,ranges=SNOW_RANGES,codec=yearCodec(year,ranges)}={}){
 const bytes=winterWordBytes(ranges),layout=winterLayout(ranges),packed=new Uint8Array(cells*layout.bytes)
 if(codec.days>DAY_MASK+1)throw new RangeError('Winter too long for 9-bit days')
 const endpoints=new Uint16Array(2*ranges)
 for(let cell=0;cell<cells;cell++){
  codec.decodeInto(data,cell*bytes,endpoints);const at=cell*layout.bytes
  for(let r=0;r<ranges;r++){writeField(packed,at,layout.start[r],layout,endpoints[2*r]);writeField(packed,at,layout.end[r],layout,endpoints[2*r+1])}
  writeQuality(packed,at,layout,quality[cell])
 }
 return packed
}
/** The codec records back: the same records and quality packWinterWords was
 * given (reference). */
export function unpackWinterWords(year,packed,{ranges=SNOW_RANGES,cells=packed.length/winterLayout(ranges).bytes,codec=yearCodec(year,ranges)}={}){
 const bytes=winterWordBytes(ranges),layout=winterLayout(ranges)
 const data=new Uint8Array(cells*bytes),quality=new Uint8Array(cells),intervals=Array.from({length:ranges},()=>[0,0])
 for(let cell=0;cell<cells;cell++){
  const at=cell*layout.bytes
  for(let r=0;r<ranges;r++){intervals[r][0]=readField(packed,at,layout.start[r],layout);intervals[r][1]=readField(packed,at,layout.end[r],layout)}
  codec.encodeInto(intervals,data,cell*bytes);quality[cell]=readQuality(packed,at,layout)
 }
 return {data,quality}
}
/** Number of known ranges of a cell. */
export const winterQuality=(packed,cell,ranges=SNOW_RANGES)=>{const layout=winterLayout(ranges);return readQuality(packed,cell*layout.bytes,layout)}
/** A cell's interval r: start and end (exclusive) offsets from Sep 1 of the
 * winter; equal for no run. */
export const winterStart=(packed,cell,r,ranges=SNOW_RANGES)=>{const layout=winterLayout(ranges);return readField(packed,cell*layout.bytes,layout.start[r],layout)}
export const winterEnd=(packed,cell,r,ranges=SNOW_RANGES)=>{const layout=winterLayout(ranges);return readField(packed,cell*layout.bytes,layout.end[r],layout)}
