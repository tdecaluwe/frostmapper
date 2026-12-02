// The formats compared on the CPU and the timing loop, shared by bench.mjs
// (Node, zlib) and the hosted benchmark page (CompressionStream). Every
// decoder returns the packed words (what levels.js holds in memory) and is
// checked against the input. "+deflate" is deflate-raw on the format's bytes.
import {CELLS,cellsOf,packedOf} from './model.mjs'
import * as ctx from './context-codec.mjs'
import * as en from './enumerative.mjs'
import * as blk from './block.mjs'
import {winterWordBytes,seasonDays} from '../../../src/map/snow-season/annual-seasons.js?v=snow-levels-v2'
import {ArithmeticIntervalCodec} from '../../../src/map/snow-season/arithmetic-interval-codec.js'
import {packWinterWords,unpackWinterWords} from '../../../src/map/snow-season/packed-winter.js?v=snow-levels-v1'

const bytesOf=p=>new Uint8Array(p.buffer,p.byteOffset,p.byteLength)
// AC: the reference arithmetic codec's words + a quality byte plane.
const acBytes=winterWordBytes(),acCodecs=new Map()
const acCodec=year=>{const days=seasonDays(year)+1;if(!acCodecs.has(days))acCodecs.set(days,new ArithmeticIntervalCodec(5,days));return acCodecs.get(days)}
const ac={
  encode:(p,w)=>{const {data,quality}=unpackWinterWords(w.year,p,{codec:acCodec(w.year)});const out=new Uint8Array(data.length+quality.length);out.set(data);out.set(quality,data.length);return out},
  decode:(b,w)=>packWinterWords(w.year,{data:b.subarray(0,CELLS*acBytes),quality:b.subarray(CELLS*acBytes)},{codec:acCodec(w.year)})
}
// planar: each field a u16 plane (the packed words transposed), quality bytes
const planar={
  encode:p=>{const {v,q}=cellsOf(p),out=new Uint8Array(CELLS*21),dv=new DataView(out.buffer);for(let j=0;j<10;j++)for(let c=0;c<CELLS;c++)dv.setUint16(2*(j*CELLS+c),v[c*10+j],true);out.set(q,CELLS*20);return out},
  decode:b=>{const dv=new DataView(b.buffer,b.byteOffset),v=new Uint16Array(CELLS*10);for(let j=0;j<10;j++)for(let c=0;c<CELLS;c++)v[c*10+j]=dv.getUint16(2*(j*CELLS+c),true);return packedOf({v,q:b.slice(CELLS*20)})}
}
export const FORMATS=[
  ['packed (current)',{encode:p=>bytesOf(p).slice(),decode:b=>new Uint32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length))}],
  ['planar u16 fields',planar],
  ['AC f64 (reference codec)',ac],
  ['enumerative u64 (integer AC)',en],
  ['block 8x8 (random access)',{encode:p=>blk.encode(p,{B:8}),decode:blk.decode}],
  ['block 4x4 (random access)',{encode:p=>blk.encode(p,{B:4}),decode:blk.decode}],
  ['context + range coder',{encode:p=>ctx.encode(p,{backend:'rc'}),decode:b=>ctx.decode(b,{backend:'rc'})}],
  ['context + rANS',{encode:p=>ctx.encode(p,{backend:'rans'}),decode:b=>ctx.decode(b,{backend:'rans'})}],
  ['context + rANS, 8 strips',{encode:p=>ctx.encode(p,{backend:'rans',strips:8}),decode:b=>ctx.decode(b,{backend:'rans',strips:8})}],
  ['context + rANS, 37 strips',{encode:p=>ctx.encode(p,{backend:'rans',strips:37}),decode:b=>ctx.decode(b,{backend:'rans',strips:37})}],
]

/** winters: [{year, packed}]; deflate/inflate: Uint8Array → (Promise of)
 * Uint8Array. → one row per format: total bytes and deflated bytes over the
 * winters, mean ms per winter for encode (te), decode (td), encode +
 * deflate (tde) and inflate + decode (tdd), and whether every round trip
 * was exact. */
export async function runCpuBenchmark({winters,deflate,inflate,reps=3,only=null,progress=()=>{},onRow=()=>{}}){
  const rows=[]
  const time=async(f,n)=>{await f();const t=performance.now();for(let i=0;i<n;i++)await f();return (performance.now()-t)/n}
  for(const [name,fmt] of FORMATS){
    if(only&&!only.test(name))continue
    progress(`CPU: ${name}`);await new Promise(r=>setTimeout(r,0))
    let size=0,dsize=0,te=0,td=0,tde=0,tdd=0,exact=true
    for(const w of winters){
      const enc=fmt.encode(w.packed,w),dec=fmt.decode(enc,w)
      if(dec.length!==w.packed.length||dec.some((x,i)=>x!==w.packed[i]))exact=false
      const def=await deflate(enc),back=await inflate(def)
      if(back.length!==enc.length||back.some((x,i)=>x!==enc[i]))exact=false
      size+=enc.length;dsize+=def.length
      te+=await time(()=>fmt.encode(w.packed,w),reps);td+=await time(()=>fmt.decode(enc,w),reps)
      tde+=await time(async()=>deflate(fmt.encode(w.packed,w)),reps);tdd+=await time(async()=>fmt.decode(await inflate(def),w),reps)
    }
    const n=winters.length,row={name,size,dsize,te:te/n,td:td/n,tde:tde/n,tdd:tdd/n,exact}
    rows.push(row);onRow(row)
  }
  return rows
}
