// Sizes and CPU times of each format on the collected winters. Every
// decoder returns the packed words (what levels.js holds in memory) and is
// checked against the input. "+deflate" is deflate-raw (zlib level 6, as
// CompressionStream) on top of the format's bytes.
import fs from 'node:fs';import zlib from 'node:zlib'
import {CELLS,L,cellsOf,packedOf} from './model.mjs'
import * as ctx from './context-codec.mjs'
import * as en from './enumerative.mjs'
import * as blk from './block.mjs'
import {setShift} from './coders.mjs'
const {yearCodec,winterWordBytes}=await import('../../../src/map/snow-season/annual-seasons.js?v=snow-levels-v2')
const {packWinterWords,unpackWinterWords}=await import('../../../src/map/snow-season/packed-winter.js?v=snow-levels-v1')
import {SAMPLE} from './collect.mjs'
const DIR=new URL('./winters/',import.meta.url).pathname
const winters=SAMPLE.map(([cx,cy,,year])=>`${cx}-${cy}-${year}.bin`).map(f=>{const b=fs.readFileSync(DIR+f);return {name:f,year:+f.split('-')[2].slice(0,4),packed:new Uint32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length))}})
if(winters.length!==12)throw new Error('Run collect.mjs first')
const only=process.argv[2]?new RegExp(process.argv[2]):null
const bytesOf=p=>new Uint8Array(p.buffer,p.byteOffset,p.byteLength)

// AC (current codec): its words + a quality byte plane.
const acBytes=winterWordBytes()
const ac={
  encode:(p,w)=>{const {data,quality}=unpackWinterWords(w.year,p);const out=new Uint8Array(data.length+quality.length);out.set(data);out.set(quality,data.length);return out},
  decode:(b,w)=>packWinterWords(w.year,{data:b.subarray(0,CELLS*acBytes),quality:b.subarray(CELLS*acBytes)})
}
// planar: each field a u16 plane (the packed words transposed), quality bytes
const planar={
  encode:p=>{const {v,q}=cellsOf(p),out=new Uint8Array(CELLS*21),dv=new DataView(out.buffer);for(let j=0;j<10;j++)for(let c=0;c<CELLS;c++)dv.setUint16(2*(j*CELLS+c),v[c*10+j],true);out.set(q,CELLS*20);return out},
  decode:b=>{const dv=new DataView(b.buffer,b.byteOffset),v=new Uint16Array(CELLS*10);for(let j=0;j<10;j++)for(let c=0;c<CELLS;c++)v[c*10+j]=dv.getUint16(2*(j*CELLS+c),true);return packedOf({v,q:b.slice(CELLS*20)})}
}
const formats=[
  ['packed (current)',{encode:p=>bytesOf(p).slice(),decode:b=>new Uint32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length))}],
  ['planar u16 fields',planar],
  ['AC f64 (current codec)',ac],
  ['enumerative u64 (integer AC)',en],
  ['block 8x8 (random access)',{encode:p=>blk.encode(p,{B:8}),decode:blk.decode}],
  ['block 4x4 (random access)',{encode:p=>blk.encode(p,{B:4}),decode:blk.decode}],
  ['context + range coder',{encode:p=>ctx.encode(p,{backend:'rc'}),decode:b=>ctx.decode(b,{backend:'rc'})}],
  ['context + rANS',{encode:p=>ctx.encode(p,{backend:'rans'}),decode:b=>ctx.decode(b,{backend:'rans'})}],
  ['context + rANS, 8 strips',{encode:p=>ctx.encode(p,{backend:'rans',strips:8}),decode:b=>ctx.decode(b,{backend:'rans',strips:8})}],
  ['context + rANS, 37 strips',{encode:p=>ctx.encode(p,{backend:'rans',strips:37}),decode:b=>ctx.decode(b,{backend:'rans',strips:37})}],
]
const time=(f,reps)=>{f();const t=performance.now();for(let i=0;i<reps;i++)f();return (performance.now()-t)/reps}
const rows=[]
for(const [name,fmt] of formats){
  if(only&&!only.test(name))continue
  let size=0,dsize=0,te=0,td=0,tde=0,tdd=0
  for(const w of winters){
    const enc=fmt.encode(w.packed,w),dec=fmt.decode(enc,w)
    if(dec.length!==w.packed.length||dec.some((x,i)=>x!==w.packed[i]))throw new Error(`${name}: round trip failed on ${w.name}`)
    const def=zlib.deflateRawSync(enc)
    const back=new Uint8Array(zlib.inflateRawSync(def));if(back.some((x,i)=>x!==enc[i]))throw new Error('inflate')
    size+=enc.length;dsize+=def.length
    const reps=3
    te+=time(()=>fmt.encode(w.packed,w),reps);td+=time(()=>fmt.decode(enc,w),reps)
    tde+=time(()=>zlib.deflateRawSync(fmt.encode(w.packed,w)),reps);tdd+=time(()=>fmt.decode(new Uint8Array(zlib.inflateRawSync(def)),w),reps)
  }
  const n=winters.length
  rows.push({name,size,dsize,te:te/n,td:td/n,tde:tde/n,tdd:tdd/n})
  console.log(name.padEnd(30),String(size).padStart(8),String(dsize).padStart(8),'| enc',(te/n).toFixed(2),'dec',(td/n).toFixed(2),'| +deflate enc',(tde/n).toFixed(2),'dec',(tdd/n).toFixed(2))
}
fs.writeFileSync(new URL('./results.json',import.meta.url),JSON.stringify(rows,null,1))
