// Shared pieces for the prototypes: the cell view of a packed winter and
// the spatial model (copy flags + clamped MED prediction + contexts).
import {winterLayout,readField} from '../../../src/map/snow-season/packed-winter.js?v=snow-levels-v1'
export const N=111,CELLS=N*N,RANGES=5,FIELDS=10
export const L=winterLayout(RANGES)
const FIELD=Array.from({length:FIELDS},(_,j)=>j<RANGES?L.start[j]:L.end[FIELDS-1-j])

/** packed → {v: Uint16Array(CELLS*10) in sequence order s0..s4,e4..e0, q} */
export function cellsOf(packed){
  const v=new Uint16Array(CELLS*FIELDS),q=new Uint8Array(CELLS)
  for(let c=0;c<CELLS;c++){const at=c*L.words;q[c]=packed[at]&L.qualityMask;for(let j=0;j<FIELDS;j++)v[c*FIELDS+j]=readField(packed,at,FIELD[j])}
  return {v,q}
}
/** inverse of cellsOf */
export function packedOf({v,q}){
  const p=new Uint32Array(CELLS*L.words)
  for(let c=0;c<CELLS;c++){const at=c*L.words
    for(let j=0;j<FIELDS;j++){const {word,shift,split}=FIELD[j],x=v[c*FIELDS+j];p[at+word]|=x<<shift;if(split)p[at+word+1]|=x>>>(32-shift)}
    p[at]|=q[c]}
  return p
}
/** Fields a cell actually carries: with quality q only s0..s(q-1) and
 * e(q-1)..e0; the rest equal s(q-1) (0 when q=0). Checks the data obeys. */
export function codedFields(q){const f=[];for(let j=0;j<q;j++)f.push(j);for(let j=FIELDS-q;j<FIELDS;j++)f.push(j);return f}
export const CODED=Array.from({length:RANGES+1},(_,q)=>codedFields(q))
export function fillImplied(v,c,q){const base=c*FIELDS,fill=q?v[base+q-1]:0;for(let j=q;j<FIELDS-q;j++)v[base+j]=fill}
export function checkImplied({v,q}){for(let c=0;c<CELLS;c++){const base=c*FIELDS,fill=q[c]?v[base+q[c]-1]:0;for(let j=q[c];j<FIELDS-q[c];j++)if(v[base+j]!==fill)throw new Error('implied field mismatch')}}

const med=(a,b,c)=>c>=(a>b?a:b)?(a<b?a:b):c<=(a<b?a:b)?(a>b?a:b):a+b-c
export const bucket=r=>r===0?3:r>0?3+(r<2?1:r<4?2:3):3-(r>-2?1:r>-4?2:3) // 0..6
// Neighbours for a cell within rows [top, ...): left, up, up-left, up-right
// (-1 when outside, in another strip, or at sea).
export function neighbours(q,c,top,out){
  const x=c%N,y=(c-x)/N,up=y>top
  out[0]=x&&q[c-1]?c-1:-1;out[1]=up&&q[c-N]?c-N:-1;out[2]=x&&up&&q[c-N-1]?c-N-1:-1;out[3]=up&&x<N-1&&q[c-N+1]?c-N+1:-1
  return out
}
export function sameCell(v,q,a,b){if(q[a]!==q[b])return false;for(let j=0;j<FIELDS;j++)if(v[a*FIELDS+j]!==v[b*FIELDS+j])return false;return true}
// copy context: do left/up and left/up-left agree (0..3)
export function copyContext(v,q,nb){return (nb[0]>=0&&nb[1]>=0&&sameCell(v,q,nb[0],nb[1])?1:0)+(nb[0]>=0&&nb[2]>=0&&sameCell(v,q,nb[0],nb[2])?2:0)}
/** Prediction and context of field j of cell c given lower bound lb and the
 * previous residual. Writes [prediction, context] into out. */
export function predict(v,c,j,lb,prev,nb,out){
  const g=n=>n>=0?v[n*FIELDS+j]:-1
  let a=g(nb[0]),b=g(nb[1]),cc=g(nb[2]),d=g(nb[3])
  if(a<0)a=b>=0?b:d>=0?d:lb
  if(b<0)b=a;if(cc<0)cc=b;if(d<0)d=b
  let p=med(a,b,cc);if(p<lb)p=lb
  const grad=Math.abs(a-cc)+Math.abs(b-cc)+Math.abs(b-d)
  const gb=grad===0?0:grad<3?1:grad<8?2:grad<20?3:4
  out[0]=p;out[1]=(j*7+bucket(prev))*5+gb
  return out
}
export const CONTEXTS=FIELDS*7*5
