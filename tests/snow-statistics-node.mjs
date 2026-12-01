// The numeric season statistics (annual-seasons.js) against the original
// summarizeAnnualSeasons, on random winters: complete, provisional, unknown
// depths, snow-free winters, leap winters, several windows.
import assert from 'node:assert/strict'
import {summarizeAnnualSeasons,yearCodec,seasonDays} from '../src/map/snow-season/annual-seasons.js'
import {summarizeAnnualSeasons as original} from './helpers/annual-seasons-original.mjs'

let seed=11;const random=()=>(seed=(Math.imul(seed,1664525)+1013904223)>>>0)/2**32
const pick=(a,b)=>a+Math.floor(random()*(b-a+1))
function winter(year,style){
 const days=seasonDays(year),certain=random()<.15?pick(0,4):5,intervals=[]
 let parent=random()<style.bare?[0,0]:[pick(style.start[0],style.start[1]),Math.min(days,pick(style.end[0],style.end[1]))].sort((a,b)=>a-b)
 for(let level=0;level<5;level++){
  if(level>=certain){intervals.push([parent[0],parent[0]]);continue}
  intervals.push(parent)
  const width=parent[1]-parent[0],a=pick(0,Math.floor(width/3)),b=pick(0,Math.floor(width/3))
  parent=[parent[0]+a,Math.max(parent[0]+a,parent[1]-b)]
 }
 return {words:yearCodec(year).encode(intervals),known:certain}
}
const styles=[{bare:.02,start:[50,70],end:[230,250]},{bare:.3,start:[0,200],end:[150,366]},{bare:0,start:[0,3],end:[362,366]},{bare:.6,start:[170,190],end:[175,200]}]
let cases=0
for(const firstEndYear of [1999,2004,2006])for(const years of [1,7,20,31])for(let trial=0;trial<300;trial++){
 const style=styles[trial%styles.length],data=new Uint8Array(years*8),known=new Uint8Array(years)
 for(let y=0;y<years;y++){const w=winter(firstEndYear+y,style);data.set(w.words,y*8);known[y]=w.known}
 const cohort={firstEndYear,years},mask=trial%3===0?null:Math.floor(random()*2**years)>>>0
 for(const depth of [0,5,20]){
  assert.deepEqual(summarizeAnnualSeasons({data,known},cohort,depth,mask),original({data,known},cohort,depth,mask),`${firstEndYear}+${years} trial ${trial} depth ${depth}`)
  cases++
 }
}
console.log(JSON.stringify({passed:[`statistics equal the original on ${cases} random cases`]}))
