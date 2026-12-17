// Feed the same 256px RGBA tiles to both WASM modules, alternating order.
// Run through compare.py. Use a Node version with process.threadCpuUsage().
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {createEncoder} from '../../src/offline/avif/fmavif.js'

const [directory,baseline,count,speed,rounds]=process.argv.slice(2)
const tiles=Array.from({length:Number(count)},(_,i)=>readFileSync(join(directory,i+'.rgba')))
const candidate=new URL('../../src/offline/avif/tiny-cpp.wasm',import.meta.url)
const codecs=await Promise.all([baseline,candidate].map(path=>
  createEncoder(readFileSync(path),{variant:'tiny-cpp'})))
function cpu(){
  const {user,system}=process.threadCpuUsage()
  return user+system
}
if(speed==='maps'){
  const qualities=Array.from({length:17},(_,i)=>62+i)
  for(const [i,tile] of tiles.entries()){
    for(const step of [20,35,50]){
      for(const [id,codec] of codecs.entries()){
        for(const quality of id?[70]:qualities){
          const bytes=await codec.encodeTile(tile,{quality,greyMono:false,speedTune:(100-step)/99})
          writeFileSync(join(directory,[i,step,quality,id,'avif'].join('.')),bytes)
        }
      }
    }
  }
  process.exit(0)
}
for(let i=0;i<20;i++)for(const codec of codecs)
  await codec.encodeTile(tiles[i%tiles.length],{quality:50,speedTune:Number(speed)})
for(let run=0;run<Number(rounds);run++){
  for(let quality=10;quality<=90;quality+=10){
    for(const id of run%2?[1,0]:[0,1]){
      const outputs=[],start=cpu()
      for(const tile of tiles)outputs.push(await codecs[id].encodeTile(tile,{quality,speedTune:Number(speed)}))
      console.log(quality,id,cpu()-start)
      if(!run)outputs.forEach((bytes,i)=>writeFileSync(join(directory,[i,quality,id,'avif'].join('.')),bytes))
    }
  }
}
