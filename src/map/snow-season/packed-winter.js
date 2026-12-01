// One winter of a chunk in memory, for any number of nested ranges R (one
// per snow depth): per cell the number of known ranges (quality, enough bits
// for 0..R) and the 2R endpoints of the nested intervals as 9-bit fields
// (days from Sep 1 of that winter, as the stored codec holds them), in
// order s0..s(R-1), e(R-1)..e0, packed back to back into 32-bit words:
//
//   bit 0: quality | endpoint 0 | endpoint 1 | ...   (a field may span two words)
//
// For the five depths: 3 + 90 bits in three words, 12 bytes per cell
// against 9 stored. Reading one range is a shift or two; packing decodes the
// stored words once, and unpacking re-encodes them exactly with the winter's
// codec.
import {yearCodec,winterWordBytes,SNOW_RANGES} from './annual-seasons.js?v=snow-incremental-v1'

const DAY_BITS=9,DAY_MASK=(1<<DAY_BITS)-1
const layouts=new Map()
/** Where a cell's fields sit for `ranges` nested ranges: {ranges, words (per
 * cell), qualityMask, start[r], end[r]: {word, shift, split}}. */
export function winterLayout(ranges=SNOW_RANGES){
 if(!layouts.has(ranges)){
  if(!Number.isInteger(ranges)||ranges<1||ranges>100)throw new RangeError('Unsupported number of ranges')
  const qualityBits=Math.ceil(Math.log2(ranges+1)),field=f=>{const bit=qualityBits+DAY_BITS*f;return {word:bit>>>5,shift:bit&31,split:(bit&31)+DAY_BITS>32}}
  layouts.set(ranges,{ranges,words:Math.ceil((qualityBits+2*ranges*DAY_BITS)/32),qualityMask:(1<<qualityBits)-1,
   start:Array.from({length:ranges},(_,r)=>field(r)),end:Array.from({length:ranges},(_,r)=>field(2*ranges-1-r))})
 }
 return layouts.get(ranges)
}
/** One 9-bit field of the cell whose words start at `at`. */
export function readField(packed,at,{word,shift,split}){
 const w=at+word
 return (split?(packed[w]>>>shift)|(packed[w+1]<<(32-shift)):packed[w]>>>shift)&DAY_MASK
}
function writeField(packed,at,{word,shift,split},value){
 packed[at+word]|=value<<shift
 if(split)packed[at+word+1]|=value>>>(32-shift)
}

/** {data: the stored codec words, quality: one byte per cell} → Uint32Array */
export function packWinter(year,{data,quality},{cells=quality.length,ranges=SNOW_RANGES}={}){
 const codec=yearCodec(year,ranges),bytes=winterWordBytes(ranges),layout=winterLayout(ranges),packed=new Uint32Array(cells*layout.words)
 if(codec.days>DAY_MASK+1)throw new RangeError('Winter too long for 9-bit days')
 const endpoints=new Uint16Array(2*ranges)
 for(let cell=0;cell<cells;cell++){
  codec.decodeInto(data,cell*bytes,endpoints);const at=cell*layout.words
  for(let r=0;r<ranges;r++){writeField(packed,at,layout.start[r],endpoints[2*r]);writeField(packed,at,layout.end[r],endpoints[2*r+1])}
  packed[at]|=quality[cell]
 }
 return packed
}
/** The stored form back: the same words and quality packWinter was given. */
export function unpackWinter(year,packed,{ranges=SNOW_RANGES,cells=packed.length/winterLayout(ranges).words}={}){
 const codec=yearCodec(year,ranges),bytes=winterWordBytes(ranges),layout=winterLayout(ranges)
 const data=new Uint8Array(cells*bytes),quality=new Uint8Array(cells),intervals=Array.from({length:ranges},()=>[0,0])
 for(let cell=0;cell<cells;cell++){
  const at=cell*layout.words
  for(let r=0;r<ranges;r++){intervals[r][0]=readField(packed,at,layout.start[r]);intervals[r][1]=readField(packed,at,layout.end[r])}
  codec.encodeInto(intervals,data,cell*bytes);quality[cell]=packed[at]&layout.qualityMask
 }
 return {data,quality}
}
/** Number of known ranges of a cell. */
export const winterQuality=(packed,cell,ranges=SNOW_RANGES)=>{const layout=winterLayout(ranges);return packed[cell*layout.words]&layout.qualityMask}
/** A cell's interval r: start and end (exclusive) offsets from Sep 1 of the
 * winter; equal for no run. */
export const winterStart=(packed,cell,r,ranges=SNOW_RANGES)=>{const layout=winterLayout(ranges);return readField(packed,cell*layout.words,layout.start[r])}
export const winterEnd=(packed,cell,r,ranges=SNOW_RANGES)=>{const layout=winterLayout(ranges);return readField(packed,cell*layout.words,layout.end[r])}
