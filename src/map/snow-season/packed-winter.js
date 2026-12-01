// One winter of a chunk in memory: per cell the ten endpoints of the five
// nested depth intervals (s0..s4, e4..e0: days from Sep 1 of that winter, as
// the 8-byte codec words hold them) as 9-bit fields, and the number of known
// depths (quality, 3 bits), in three 32-bit words:
//
//   word 0: s0 s1 s2 quality   word 1: s3 s4 e4 e0(low 5 bits)
//   word 2: e3 e2 e1 e0(high 4 bits)
//
// 12 bytes per cell against 9 stored (word + quality). Reading one depth's
// interval is a few shifts; packing decodes the words once, and unpacking
// re-encodes them exactly with the winter's codec.
import {yearCodec} from './annual-seasons.js?v=snow-incremental-v1'

const MASK=0x1ff,WORDS=3
// Field f's word and shift, for f = 0..8 (endpoints in codec order: s0..s4,
// e4..e1); e0 (field 9) is split.
const word=f=>Math.floor(f/3),shift=f=>9*(f%3)

/** {data: 8 bytes per cell, quality: one byte per cell} → Uint32Array */
export function packWinter(year,{data,quality},cells=quality.length){
 const codec=yearCodec(year),packed=new Uint32Array(cells*WORDS)
 for(let cell=0;cell<cells;cell++){
  const intervals=codec.decode(data.subarray(cell*8,cell*8+8)),at=cell*WORDS
  for(let level=0;level<5;level++){
   const [s,e]=intervals[level],f=9-level
   packed[at+word(level)]|=s<<shift(level)
   if(level)packed[at+word(f)]|=e<<shift(f)
   else{packed[at+1]|=(e&31)<<27;packed[at+2]|=(e>>>5)<<27}
  }
  packed[at]|=quality[cell]<<27
 }
 return packed
}

/** The stored form back: the same words and quality packWinter was given. */
export function unpackWinter(year,packed,cells=packed.length/WORDS){
 const codec=yearCodec(year),data=new Uint8Array(cells*8),quality=new Uint8Array(cells)
 const intervals=Array.from({length:5},()=>[0,0])
 for(let cell=0;cell<cells;cell++){
  for(let level=0;level<5;level++){intervals[level][0]=winterStart(packed,cell,level);intervals[level][1]=winterEnd(packed,cell,level)}
  data.set(codec.encode(intervals),cell*8);quality[cell]=winterQuality(packed,cell)
 }
 return {data,quality}
}

/** Number of known depth levels of a cell (0–5). */
export const winterQuality=(packed,cell)=>(packed[cell*WORDS]>>>27)&7
/** A cell's interval at depth level 0–4: start and end (exclusive) offsets
 * from Sep 1 of the winter; equal for no run. */
export const winterStart=(packed,cell,level)=>(packed[cell*WORDS+word(level)]>>>shift(level))&MASK
export function winterEnd(packed,cell,level){
 const at=cell*WORDS
 if(level)return (packed[at+word(9-level)]>>>shift(9-level))&MASK
 return (packed[at+1]>>>27)|(((packed[at+2]>>>27)&15)<<5)
}
