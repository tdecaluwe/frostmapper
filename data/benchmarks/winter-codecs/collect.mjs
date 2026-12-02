// Collects the benchmark's winters from the NVE seNorge archive with the
// app's own collection code (collect-job.js) and stores each chunk-winter's
// packed words as winters/<cx>-<cy>-<year>.bin (148 KB each, not committed).
//   SAMPLE: four chunks × three winters, for the codec comparison (bench.mjs)
//   CHUNK:  all 20 winters of the cohort for one chunk (gpu.html)
// About 18 MB is downloaded per chunk-winter, one request at a time.
// Usage: node collect.mjs [sample|chunk|all]
import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
export const SAMPLE=[[1,9,'Sunnmøre'],[3,12,'Oslo'],[8,3,'Finnmark'],[3,9,'Røros']].flatMap(([cx,cy,name])=>[2018,2020,2023].map(year=>[cx,cy,name,year]))
export const CHUNK=Array.from({length:20},(_,i)=>[1,9,'Sunnmøre',2006+i])
if(import.meta.url===pathToFileURL(process.argv[1]).href){
  const {collectWinter}=await import('../../../src/map/snow-season/collect-job.js')
  const {packWinter}=await import('../../../src/map/snow-season/packed-winter.js?v=snow-levels-v1')
  const which=process.argv[2]??'all',list=[...(which!=='chunk'?SAMPLE:[]),...(which!=='sample'?CHUNK:[])]
  const dir=new URL('./winters/',import.meta.url);fs.mkdirSync(dir,{recursive:true})
  const sleep=ms=>new Promise(r=>setTimeout(r,ms))
  const download=async url=>{for(let attempt=0;;attempt++){const r=await fetch(url);if(r.ok){const b=await r.arrayBuffer();await sleep(500);return b}if(attempt>3)throw new Error(`HTTP ${r.status}`);await sleep(5000*(attempt+1))}}
  for(const [cx,cy,name,year] of list){
    const file=new URL(`${cx}-${cy}-${year}.bin`,dir);if(fs.existsSync(file))continue
    const winter=await collectWinter(cx,cy,year,{download})
    fs.writeFileSync(file,Buffer.from(packWinter(winter,{cells:12321,ranges:5}).buffer))
    console.log(name,cx,cy,year)
  }
}
