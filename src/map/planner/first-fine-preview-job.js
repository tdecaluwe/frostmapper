import {makeCorridor,makeRefinementCorridor} from './routing.js?v=route-scorer-combined-v1'
import {MAX_TERRAIN_ZOOM,MAX_CORRIDOR_TILES,MAX_PREFIX_ROWS} from './terrain-grid.js?v=route-compulsory-cut-coarse-page-wave-v1'

export const protocol=1

// A bounded raw-image hint from two completed coarse paths. The live fine
// pass still picks its own zoom and uses its own native row plan.
export async function run({a,b,plans,minimumSpacing},ctx){
 let previous
 for(const {margins,cells} of plans){
  ctx.signal.throwIfAborted()
  const coarse=makeCorridor(a,b,margins)
  const path=cells.map(index=>coarse.nodes[index])
  if(path.some(point=>!point))return {result:null}
  const fine=makeRefinementCorridor(coarse,path,minimumSpacing)
  if(!fine)return {result:null}
  const plan=cornerSources(fine.nodes,MAX_TERRAIN_ZOOM)??cornerSources(fine.nodes,MAX_TERRAIN_ZOOM-1)
  if(!plan||previous&&plan.z!==previous.z)return {result:null}
  const keys=previous?plan.keys.filter(key=>previous.keys.has(key)):plan.keys
  previous={z:plan.z,keys:new Set(keys)}
  await ctx.yield()
 }
 if(!previous)return {result:null}
 return {result:{z:previous.z,keys:[...previous.keys].slice(-4).reverse()}}
}

function cornerSources(nodes,z){
 const size=256*2**z,width=2**z
 const tiles=new Set(),keys=new Set()
 for(const [lon,lat] of nodes){
  if(!Number.isFinite(lon)||!Number.isFinite(lat))return null
  if(Math.abs(lat)>85.05112878)continue
  const x=Math.floor((lon+180)/360*size-.5)
  const y=Math.floor(Math.max(0,Math.min(size-1,(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*size/2-.5)))
  for(const row of [y,Math.min(size-1,y+1)])for(const col of [x,x+1]){
   const wrapped=(col+size)%size,tx=Math.floor(wrapped/256),ty=Math.floor(row/256)
   tiles.add(ty*width+tx)
   if(tiles.size>MAX_CORRIDOR_TILES)return null
   // This centre pixel is required even before accounting for smoothing.
   if((row&511)>=MAX_PREFIX_ROWS)keys.add((z-1)+'/'+(tx>>1)+'/'+(ty>>1))
  }
 }
 return {z,keys:[...keys]}
}
