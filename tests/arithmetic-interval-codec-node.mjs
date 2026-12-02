// The reference arithmetic interval codec (src/map/snow-season/
// arithmetic-interval-codec.js) against
// its original implementation (helpers/interval-codec-original.mjs): the same
// bytes and the same intervals for random nested intervals, 1–100 ranges and
// winters of 365–367 boundaries; decodeInto at offsets among other records.
import assert from 'node:assert/strict'
import {ArithmeticIntervalCodec as NestedIntervalCodec} from '../src/map/snow-season/arithmetic-interval-codec.js'
import {NestedIntervalCodec as Original} from './helpers/interval-codec-original.mjs'

let seed=13;const random=()=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32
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
let cases=0
for(const ranges of [1,2,3,4,5,6,7,8,9,10,12,16,24,32,64,100])for(const days of [365,366,367]){
 const codec=new NestedIntervalCodec(ranges,days),original=new Original(ranges,days),count=ranges<=10?3000:300
 assert.equal(codec.byteLength,original.byteLength);assert.equal(codec.tail,original.tail)
 const records=[],buffer=new Uint8Array(count*codec.byteLength)
 for(let i=0;i<count;i++){
  const intervals=nested(ranges,days),bytes=original.encode(intervals)
  assert.deepEqual(codec.encode(intervals),bytes,`${ranges} ranges, ${days}: encode`)
  codec.encodeInto(intervals,buffer,i*codec.byteLength)
  assert.deepEqual(codec.decode(bytes),original.decode(bytes),`${ranges} ranges, ${days}: decode`)
  assert.deepEqual(codec.decode(bytes),intervals)
  records.push(intervals);cases++
 }
 // Records back to back: each decodes from its offset, whatever follows it.
 const out=new Uint16Array(2*ranges)
 records.forEach((intervals,i)=>{
  assert.deepEqual(buffer.subarray(i*codec.byteLength,(i+1)*codec.byteLength),original.encode(intervals))
  codec.decodeInto(buffer,i*codec.byteLength,out);assert.deepEqual([...out],intervals.flat(),`${ranges} ranges, ${days}: record ${i} in place`)
 })
}
console.log(JSON.stringify({passed:[`encode and decode equal the original on ${cases} random records`]}))
