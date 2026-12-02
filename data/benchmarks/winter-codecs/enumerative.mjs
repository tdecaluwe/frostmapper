// The uniform model of the arithmetic codec, exactly: the rank of a cell's
// nondecreasing 10 endpoints (0..366) among all such sequences, in the
// combinatorial number system. Integers only: 64-bit ranks as u32 pairs,
// binomials from a table. Fixed 8 bytes per cell (63.6 bits), independent
// records, so any cell decodes alone (a shader can decode one pixel).
// Quality: a separate nibble plane. Record r: words 2r (high), 2r+1 (low),
// stored big-endian. The rank is of the reversed, mirrored sequence
// (366 - e0, ..., 366 - s0), so the first decisions (season start) are its
// most significant bits, as in the arithmetic codec: neighbouring cells then
// share leading bytes, which deflate finds (467 KB instead of 552 KB on the
// sample with little-endian ranks of the plain sequence).
import {CELLS,FIELDS,cellsOf,packedOf} from './model.mjs'
export const MAX_VALUE=366,TOP=MAX_VALUE+FIELDS // b_j = a_j + j < TOP
// BINOM_HI/LO[k*TOP+n] = C(n, k+1), k = 0..9
export const BINOM_HI=new Uint32Array(FIELDS*TOP),BINOM_LO=new Uint32Array(FIELDS*TOP)
{
  for(let k=0;k<FIELDS;k++)for(let n=0;n<TOP;n++){
    let c=1n;for(let i=0;i<k+1;i++)c=c*BigInt(n-i)/BigInt(i+1);if(n<k+1)c=0n
    BINOM_HI[k*TOP+n]=Number(c>>32n);BINOM_LO[k*TOP+n]=Number(c&0xFFFFFFFFn)
  }
}
export function encode(packed){
  const {v,q}=cellsOf(packed),words=new Uint32Array(2*CELLS),quality=new Uint8Array((CELLS+1)>>1)
  for(let c=0;c<CELLS;c++){
    let hi=0,lo=0
    for(let j=0;j<FIELDS;j++){
      const b=MAX_VALUE-v[c*FIELDS+FIELDS-1-j]+j,i=j*TOP+b
      lo+=BINOM_LO[i];hi+=BINOM_HI[i];if(lo>=0x100000000){lo-=0x100000000;hi++}
    }
    words[2*c]=hi;words[2*c+1]=lo;quality[c>>1]|=q[c]<<((c&1)*4)
  }
  const out=new Uint8Array(words.byteLength+quality.length),dv=new DataView(out.buffer);words.forEach((w,i)=>dv.setUint32(4*i,w));out.set(quality,words.byteLength);return out
}
/** The record words of a stored winter (big-endian bytes). */
export const recordWords=bytes=>{const dv=new DataView(bytes.buffer,bytes.byteOffset),w=new Uint32Array(2*CELLS);for(let i=0;i<w.length;i++)w[i]=dv.getUint32(4*i);return w}
/** One record → 10 endpoints into out (the shader's loop). */
export function decodeRecord(hi,lo,out,at){
  let upper=TOP // b_j < upper
  for(let j=FIELDS-1;j>=0;j--){
    // largest b in [j, upper) with C(b, j+1) <= rank
    let low=j,high=upper-1;const row=j*TOP
    while(low<high){
      const mid=(low+high+1)>>>1,h=BINOM_HI[row+mid]
      if(h<hi||(h===hi&&BINOM_LO[row+mid]<=lo))low=mid;else high=mid-1
    }
    const h=BINOM_HI[row+low],l=BINOM_LO[row+low]
    hi-=h;if(lo<l){lo=lo+0x100000000-l;hi--}else lo-=l
    out[at+FIELDS-1-j]=MAX_VALUE-(low-j);upper=low
  }
}
export function decode(bytes){
  const words=recordWords(bytes),v=new Uint16Array(CELLS*FIELDS),q=new Uint8Array(CELLS)
  for(let c=0;c<CELLS;c++){decodeRecord(words[2*c],words[2*c+1],v,c*FIELDS);q[c]=(bytes[8*CELLS+(c>>1)]>>((c&1)*4))&15}
  return packedOf({v,q})
}
