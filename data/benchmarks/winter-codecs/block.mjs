// Random-access block packing, as texture compression does it: B×B blocks,
// each its own bit stream in one u32 word array, found by an offset table.
// A pixel decodes from its block's header and its own bits alone.
//
// Block: allLand (1) [+ land mask, B*B bits]; uniform quality (1) + 3 bits,
// or 3 bits per land cell; per field j: mode (1: gap from field j-1 of the
// same cell, 0: value), base (9), width (4); then per field, the land cells'
// (value or gap) - base in `width` bits, in cell order. Sea cells: all zero.
// Bit position of land cell i (its rank among land cells, by popcount of the
// mask) in field j: fieldStart[j] + i*width[j].
import {N,CELLS,FIELDS,cellsOf,packedOf} from './model.mjs'

class Bits{constructor(){this.w=[0];this.n=0}
  put(v,k){for(let i=k-1;i>=0;i--){if((this.n&31)===0&&this.n)this.w.push(0);this.w[this.w.length-1]|=((v>>>i)&1)<<(31-(this.n&31));this.n++}}}
const get=(W,pos,k)=>{let v=0;for(let i=0;i<k;i++,pos++)v=(v<<1)|((W[pos>>>5]>>>(31-(pos&31)))&1);return v}

export function encode(packed,{B=8}={}){
  const {v,q}=cellsOf(packed),nb=Math.ceil(N/B),bits=new Bits(),offsets=new Uint32Array(nb*nb)
  for(let by=0;by<nb;by++)for(let bx=0;bx<nb;bx++){
    offsets[by*nb+bx]=bits.n
    const cells=[];for(let y=by*B;y<Math.min(N,by*B+B);y++)for(let x=bx*B;x<Math.min(N,bx*B+B);x++)cells.push(y*N+x)
    const land=cells.filter(c=>q[c]>0),allLand=land.length===cells.length
    bits.put(allLand?1:0,1);if(!allLand)for(let i=0;i<B*B;i++)bits.put(i<cells.length&&q[cells[i]]>0?1:0,1)
    const uq=land.every(c=>q[c]===q[land[0]]);bits.put(uq?1:0,1)
    if(uq)bits.put(land.length?q[land[0]]:0,3);else for(const c of land)bits.put(q[c],3)
    const fields=[]
    for(let j=0;j<FIELDS;j++){
      let best=null
      for(const mode of j?[0,1]:[0]){
        const xs=land.map(c=>v[c*FIELDS+j]-(mode?v[c*FIELDS+j-1]:0))
        const base=xs.length?Math.min(...xs):0,span=xs.length?Math.max(...xs)-base:0,width=span?32-Math.clz32(span):0
        if(!best||width<best.width)best={mode,base,width,xs}
      }
      fields.push(best);bits.put(best.mode,1);bits.put(best.base,9);bits.put(best.width,4)
    }
    for(const f of fields)for(const x of f.xs)bits.put(x-f.base,f.width)
  }
  const words=Uint32Array.from(bits.w),out=new Uint8Array(4+offsets.byteLength+words.byteLength)
  new DataView(out.buffer).setUint32(0,B,true);out.set(new Uint8Array(offsets.buffer),4);out.set(new Uint8Array(words.buffer),4+offsets.byteLength)
  return out
}

/** One cell, as a shader would: returns quality, writes 10 endpoints. */
export function decodeCell(B,offsets,W,x,y,out,at){
  const nb=Math.ceil(N/B),bx=(x/B)|0,by=(y/B)|0,i=(y-by*B)*B+(x-bx*B)
  let pos=offsets[by*nb+bx],rank=i,cellsInBlock=Math.min(B,N-bx*B)*Math.min(B,N-by*B)
  const local=(y-by*B)*Math.min(B,N-bx*B)+(x-bx*B)
  let landCount=cellsInBlock
  if(!get(W,pos++,1)){
    if(!get(W,pos+local,1)){for(let j=0;j<FIELDS;j++)out[at+j]=0;return 0}
    rank=0;landCount=0;for(let k=0;k<cellsInBlock;k++){const b=get(W,pos+k,1);landCount+=b;if(k<local)rank+=b}
    pos+=B*B
  }else rank=local
  let quality
  if(get(W,pos++,1)){quality=get(W,pos,3);pos+=3}else{quality=get(W,pos+3*rank,3);pos+=3*landCount}
  let data=pos+FIELDS*14
  for(let j=0;j<FIELDS;j++){
    const mode=get(W,pos,1),base=get(W,pos+1,9),width=get(W,pos+10,4);pos+=14
    const x0=base+get(W,data+rank*width,width);data+=landCount*width
    out[at+j]=mode?out[at+j-1]+x0:x0
  }
  return quality
}
export function decode(bytes){
  const dv=new DataView(bytes.buffer,bytes.byteOffset),B=dv.getUint32(0,true),nb=Math.ceil(N/B)
  const offsets=new Uint32Array(bytes.buffer.slice(bytes.byteOffset+4,bytes.byteOffset+4+4*nb*nb)),W=new Uint32Array(bytes.buffer.slice(bytes.byteOffset+4+4*nb*nb,bytes.byteOffset+bytes.length))
  const v=new Uint16Array(CELLS*FIELDS),q=new Uint8Array(CELLS)
  for(let c=0;c<CELLS;c++)q[c]=decodeCell(B,offsets,W,c%N,(c/N)|0,v,c*FIELDS)
  return packedOf({v,q})
}
