// Speed (and a rough quality read) of slope estimators with and without
// smoothing, on real elevation tiles. Input: a Float32 mosaic of whole
// 256×256 elevation tiles (row-major, side given), e.g. from prepare.py.
//   node tools/slope-smoothing/bench.mjs <mosaic.f32> <side> <z> <tileX0> <tileY0> [outDir]
// Each method gets a padded tile (halo cut from the mosaic, not timed) and
// returns slope in degrees for the 256×256 centre.
import fs from 'node:fs'
import {SLOPE_HALO,groundSpacing,padHeights} from '../../src/map/terrain/slope.js'
import {DEG,methods} from './methods.js'

const [file,sideArg,zArg,x0Arg,y0Arg,outDir]=process.argv.slice(2)
const side=+sideArg,z=+zArg,tileX0=+x0Arg,tileY0=+y0Arg
const mosaic=new Float32Array(fs.readFileSync(file).buffer.slice(0))
const tilesPerSide=side/256

function padded(tx,ty,h){
 const n=256+2*h,out=new Float32Array(n*n)
 for(let y=0;y<n;y++)out.set(mosaic.subarray((ty*256-h+y)*side+tx*256-h,(ty*256-h+y)*side+tx*256-h+n),y*n)
 return out
}
const spacings=ty=>Float32Array.from({length:256},(_,y)=>groundSpacing(z,(tileY0+ty)*256+y))


// Benchmark tiles: all whose 16-pixel halo lies inside the mosaic.
const tiles=[];for(let ty=1;ty<tilesPerSide-1;ty++)for(let tx=1;tx<tilesPerSide-1;tx++)tiles.push([tx,ty])
const rounds=3,results=[]
{ // padHeights itself (the job's new step), 9 tiles → 258².
 const parts=tiles.map(([tx,ty])=>[-1,0,1].flatMap(dy=>[-1,0,1].map(dx=>padded(tx+dx,ty+dy,0))))
 for(const p of parts)padHeights(p,SLOPE_HALO)
 const t=performance.now();for(let r=0;r<10;r++)for(const p of parts)padHeights(p,SLOPE_HALO)
 console.log(`padHeights (halo ${SLOPE_HALO}): ${((performance.now()-t)/10/parts.length).toFixed(3)} ms/tile`)
}
const reference=new Map(),only=process.env.METHODS?new RegExp(process.env.METHODS):null
for(const m of methods){
 if(only&&m!==methods[0]&&!only.test(m.name))continue // METHODS=<regex>: the reference plus matches
 const inputs=tiles.map(([tx,ty])=>({u:padded(tx,ty,m.halo),s:spacings(ty),tx,ty}))
 const n=256+2*m.halo
 for(const i of inputs.slice(0,3))m.run(i.u,n,m.halo,i.s,{z,tileY:tileY0+i.ty}) // warm-up
 const times=[];let outputs
 for(let r=0;r<rounds;r++){
  outputs=[];const t=performance.now()
  for(const i of inputs)outputs.push(m.run(i.u,n,m.halo,i.s,{z,tileY:tileY0+i.ty}))
  times.push((performance.now()-t)/inputs.length)
 }
 times.sort((a,b)=>a-b)
 // Quality read: roughness = mean |Δ slope| between 4-neighbours; steep =
 // share of pixels ≥ 30°; band changes vs the current estimator.
 let rough=0,count=0,steep=0,changed=0
 const band=d=>d<15?-1:Math.min(6,Math.floor((d-15)/5))
 outputs.forEach((o,k)=>{
  if(!reference.has(k))reference.set(k,o)
  const ref=reference.get(k)
  for(let y=0;y<255;y++)for(let x=0;x<255;x++){const c=y*256+x;rough+=Math.abs(o[c+1]-o[c])+Math.abs(o[c+256]-o[c]);count+=2}
  for(let c=0;c<65536;c++){if(o[c]>=30)steep++;if(band(o[c])!==band(ref[c]))changed++}
 })
 const px=outputs.length*65536
 results.push({method:m.name,halo:m.halo,msPerTile:+times[1].toFixed(2),roughnessDeg:+(rough/count).toFixed(3),steepShare:+(steep/px).toFixed(4),bandChanged:+(changed/px).toFixed(4)})
 console.log(results.at(-1))
 if(outDir){fs.mkdirSync(outDir,{recursive:true});const k=Math.floor(outputs.length/2)
  fs.writeFileSync(`${outDir}/${m.name.replace(/[^a-z0-9]+/gi,'_')}.f32`,Buffer.from(outputs[k].buffer))}
}
console.table(results)
