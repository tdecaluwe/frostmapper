// The nested interval codec (src/map/snow-season/interval-codec.js): records
// equal an independent BigInt rank of the mirrored endpoints, have the size of
// the reference arithmetic codec's, decode back for 1–100 ranges and winters
// of 365–367 boundaries (also in place among other records), sort like their
// endpoint sequences and reject ranks past the last record.
import assert from 'node:assert/strict'
import {NestedIntervalCodec} from '../src/map/snow-season/interval-codec.js'
import {ArithmeticIntervalCodec} from '../src/map/snow-season/arithmetic-interval-codec.js'

let seed=29;const random=()=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32
const pick=(a,b)=>a+Math.floor(random()*(b-a+1))
function nested(ranges,days){
 const kind=random()
 let parent=kind<.05?[0,days-1]:kind<.1?[pick(0,days-1),0].map((v,i,a)=>i?a[0]:v):[pick(0,days>>1),pick(days>>1,days-1)]
 const intervals=[]
 for(let r=0;r<ranges;r++){
  intervals.push(parent)
  const width=parent[1]-parent[0],a=pick(0,Math.floor(width/(random()<.5?3:12))),b=pick(0,Math.floor(width/(random()<.5?3:12)))
  parent=random()<.1?[parent[0]+a,parent[0]+a]:[parent[0]+a,Math.max(parent[0]+a,parent[1]-b)]
 }
 return intervals
}
const choose=(m,k)=>{if(k>m)return 0n;let c=1n;for(let i=0n;i<BigInt(k);i++)c=c*(BigInt(m)-i)/(i+1n);return c}
// the definition, independently: rank of the mirrored sequence, big-endian, padded
function reference(intervals,days,byteLength,bitLength){
 const a=[...intervals.map(i=>i[0]),...intervals.map(i=>i[1]).reverse()],n=a.length
 let rank=0n;for(let j=0;j<n;j++)rank+=choose(days-1-a[n-1-j]+j,j+1)
 let v=rank<<BigInt(8*byteLength-bitLength);const out=new Uint8Array(byteLength)
 for(let b=byteLength-1;b>=0;b--){out[b]=Number(v&255n);v>>=8n}
 return out
}
const sequence=intervals=>[...intervals.map(i=>i[0]),...intervals.map(i=>i[1]).reverse()]
let cases=0
for(const ranges of [1,2,3,4,5,6,7,8,9,10,12,16,24,32,64,100])for(const days of [365,366,367]){
 const codec=new NestedIntervalCodec(ranges,days),arithmetic=new ArithmeticIntervalCodec(ranges,days),count=ranges<=10?2000:150
 assert.equal(codec.byteLength,arithmetic.byteLength,`${ranges} ranges, ${days}: size`);assert.equal(codec.bitLength,arithmetic.bitLength)
 assert.equal(codec.bitLength,(choose(days-1+2*ranges,2*ranges)-1n).toString(2).length)
 const records=[],buffer=new Uint8Array(count*codec.byteLength+7)
 for(let i=0;i<count;i++){
  const intervals=nested(ranges,days),bytes=codec.encode(intervals)
  assert.deepEqual(bytes,reference(intervals,days,codec.byteLength,codec.bitLength),`${ranges} ranges, ${days}: encode`)
  assert.deepEqual(codec.decode(bytes),intervals,`${ranges} ranges, ${days}: decode`)
  codec.encodeInto(intervals,buffer,i*codec.byteLength)
  records.push(intervals);cases++
 }
 buffer.fill(0xA5,count*codec.byteLength) // whatever follows the last record
 const out=new Uint16Array(2*ranges)
 records.forEach((intervals,i)=>{codec.decodeInto(buffer,i*codec.byteLength,out);assert.deepEqual([...out],intervals.flat(),`${ranges} ranges, ${days}: record ${i} in place`)})
 // Records sort as their sequences do, the first endpoints first, larger endpoints lower.
 const sorted=[...records].sort((x,y)=>{const a=sequence(x),b=sequence(y);for(let i=0;i<a.length;i++)if(a[i]!==b[i])return b[i]-a[i];return 0})
 for(let i=1;i<sorted.length;i++){
  const p=codec.encode(sorted[i-1]),q=codec.encode(sorted[i])
  let cmp=0;for(let b=0;b<p.length&&!cmp;b++)cmp=p[b]-q[b]
  assert.ok(cmp<=0,`${ranges} ranges, ${days}: order`)
 }
}
// The first and the last record of five depths, and one past the last.
{
 const codec=new NestedIntervalCodec(5,366)
 assert.deepEqual([...codec.encode(Array.from({length:5},()=>[365,365]))],[0,0,0,0,0,0,0,0])
 const lastRecord=choose(365+10,10)-1n,bytes=new Uint8Array(8);let v=lastRecord;for(let b=7;b>=0;b--){bytes[b]=Number(v&255n);v>>=8n}
 assert.deepEqual(codec.decode(bytes),Array.from({length:5},()=>[0,0]))
 v=lastRecord+1n;for(let b=7;b>=0;b--){bytes[b]=Number(v&255n);v>>=8n}
 assert.throws(()=>codec.decode(bytes),/Invalid interval record/)
}
console.log(JSON.stringify({passed:[`encode equals the BigInt rank and decodes back on ${cases} random records`,'records sort like their endpoint sequences','ranks past the last record are rejected']}))
