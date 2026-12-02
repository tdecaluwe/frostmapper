// Spatial context model coded with an adaptive binary coder (range coder or
// rANS). Raster order within `strips` independent horizontal strips (each
// its own coder and model, decodable in parallel).
//
// Per cell: copy? (left / up / up-left / up-right equal as a whole), else
// quality (3-bit tree on the left neighbour's quality), then the 2q fields it
// carries, each as residual from max(MED of neighbours, previous field):
// zero?, sign, Exp-Golomb class (unary), mantissa (top bit modelled).
import {N,CELLS,FIELDS,CODED,cellsOf,packedOf,neighbours,sameCell,copyContext,predict,fillImplied,checkImplied,CONTEXTS} from './model.mjs'
import {RangeEncoder,RangeDecoder,RansEncoder,RansDecoder} from './coders.mjs'

const COPY=0,COPY_N=4*4,QUALITY=COPY_N,QUALITY_N=7*8,FIELD=QUALITY+QUALITY_N,PER=1+1+12+12,MODELS=FIELD+CONTEXTS*PER
const backends={rc:[RangeEncoder,RangeDecoder],rans:[RansEncoder,RansDecoder]}
const stripRows=(strips,k)=>[Math.floor(k*N/strips),Math.floor((k+1)*N/strips)]

function codeResidual(enc,base,r){
  enc.bit(base,r===0?1:0);if(r===0)return
  enc.bit(base+1,r<0?1:0)
  const m=Math.abs(r);let k=31-Math.clz32(m) // m in [2^k, 2^(k+1))
  for(let i=0;i<k;i++)enc.bit(base+2+Math.min(i,11),1)
  if(k<12)enc.bit(base+2+Math.min(k,11),0)
  if(k>0){const top=(m>>>(k-1))&1;enc.bit(base+14+Math.min(k,11),top);for(let i=k-2;i>=0;i--)enc.raw((m>>>i)&1)}
}
function decodeResidual(dec,base){
  if(dec.bit(base))return 0
  const neg=dec.bit(base+1);let k=0
  while(k<12&&dec.bit(base+2+Math.min(k,11)))k++
  let m=1
  if(k>0){m=(m<<1)|dec.bit(base+14+Math.min(k,11));for(let i=k-2;i>=0;i--)m=(m<<1)|dec.raw()}
  return neg?-m:m
}

export function encode(packed,{backend='rc',strips=1}={}){
  const cells=cellsOf(packed);checkImplied(cells)
  const {v,q}=cells,parts=[],nb=new Int32Array(4),pc=new Int32Array(2)
  for(let k=0;k<strips;k++){
    const [top,bottom]=stripRows(strips,k),enc=new backends[backend][0](MODELS)
    for(let c=top*N;c<bottom*N;c++){
      neighbours(q,c,top,nb)
      // sea cells (quality 0) are neighbours too for copying
      const x=c%N,y=(c-x)/N,cand=[x?c-1:-1,y>top?c-N:-1,x&&y>top?c-N-1:-1,y>top&&x<N-1?c-N+1:-1]
      const cc=copyContext(v,q,nb)*4
      let copy=-1;for(let i=0;i<4;i++)if(cand[i]>=0&&sameCell(v,q,cand[i],c)){copy=i;break}
      enc.bit(COPY+cc,copy>=0?1:0)
      if(copy>=0){enc.bit(COPY+cc+1,copy>>1);enc.bit(COPY+cc+2+(copy>>1),copy&1);continue}
      const qc=QUALITY+(x?q[c-1]:6)*8;let node=1
      for(let b=2;b>=0;b--){const bit=(q[c]>>b)&1;enc.bit(qc+node,bit);node=node*2+bit}
      let lb=0,prev=0
      for(const j of CODED[q[c]]){
        predict(v,c,j,lb,prev,nb,pc)
        const val=v[c*FIELDS+j],r=val-pc[0]
        codeResidual(enc,FIELD+pc[1]*PER,r);prev=r;lb=val
      }
    }
    parts.push(enc.finish())
  }
  // header: strip byte lengths (u32), then strips (each padded to even)
  const lengths=parts.map(p=>p.length+(p.length&1)),total=4*strips+lengths.reduce((a,b)=>a+b,0),out=new Uint8Array(total),dv=new DataView(out.buffer)
  let at=4*strips;parts.forEach((p,k)=>{dv.setUint32(4*k,lengths[k],true);out.set(p,at);at+=lengths[k]})
  return out
}

export function decode(bytes,{backend='rc',strips=1}={}){
  const v=new Uint16Array(CELLS*FIELDS),q=new Uint8Array(CELLS),nb=new Int32Array(4),pc=new Int32Array(2),dv=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength)
  let at=4*strips
  for(let k=0;k<strips;k++){
    const [top,bottom]=stripRows(strips,k),dec=new backends[backend][1](MODELS,bytes,at);at+=dv.getUint32(4*k,true)
    for(let c=top*N;c<bottom*N;c++){
      neighbours(q,c,top,nb)
      const x=c%N,y=(c-x)/N,cand=[x?c-1:-1,y>top?c-N:-1,x&&y>top?c-N-1:-1,y>top&&x<N-1?c-N+1:-1]
      const cc=copyContext(v,q,nb)*4
      if(dec.bit(COPY+cc)){
        const hi=dec.bit(COPY+cc+1),src=cand[hi*2+dec.bit(COPY+cc+2+hi)]
        q[c]=q[src];v.copyWithin(c*FIELDS,src*FIELDS,src*FIELDS+FIELDS);neighbours(q,c,top,nb);continue
      }
      const qc=QUALITY+(x?q[c-1]:6)*8;let node=1
      for(let b=0;b<3;b++)node=node*2+dec.bit(qc+node)
      q[c]=node-8
      let lb=0,prev=0
      for(const j of CODED[q[c]]){
        predict(v,c,j,lb,prev,nb,pc)
        const r=decodeResidual(dec,FIELD+pc[1]*PER),val=pc[0]+r
        v[c*FIELDS+j]=val;prev=r;lb=val
      }
      fillImplied(v,c,q[c])
    }
  }
  return packedOf({v,q})
}
