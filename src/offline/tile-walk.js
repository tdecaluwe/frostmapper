import {INSIDE,OUTSIDE,HIDDEN} from './tile-region.js?v=occlusion-v3'

// Walks a tile region (tile-region.js) zoom by zoom. Only PARTIAL tiles are
// classified further: a tile INSIDE the region contributes its whole subtree
// (a rectangle at every deeper zoom) without visiting it, so the work grows
// with the region's outline, not its area.
//
// HIDDEN tiles (under an opaque layer above, see tile-region.js) are walked
// through like PARTIAL ones but neither counted nor listed.
//
// All grids used offline are quadtrees (each tile has the 2×2 tiles below it).

const yieldToEventLoop=()=>new Promise(resolve=>setTimeout(resolve,0))
const SLICE_MS=12

/** Creates a cooperative time slicer: `await tick()` yields every few ms. */
function slicer(signal){
 let start=performance.now()
 return async()=>{
  if(performance.now()-start<SLICE_MS)return
  await yieldToEventLoop();start=performance.now()
  if(signal?.aborted)throw signal.reason??new DOMException('Aborted','AbortError')
 }
}

function startTiles(region){
 const z=region.minZoom,range=region.rangeAt(z)??region.grid.getTileRangeForExtentAndZ(region.extent,z),tiles=[]
 for(let x=range.minX;x<=range.maxX;x++)for(let y=range.minY;y<=range.maxY;y++)tiles.push([z,x,y])
 return tiles
}

/** Number of tiles in the region over all its zooms. Exact while at most
 * `budget` tiles need classifying; beyond that, the remaining zooms are
 * extrapolated from the last complete one (how many children of an edge
 * tile are inside, and how many on the edge again). */
export async function countTiles(region,{budget=60000,signal}={}){
 const tick=slicer(signal),levels=[]
 let edge=[],inside=0,work=0,z=region.minZoom
 const edgeTile=(z,x,y,state)=>{const tile=[z,x,y];if(state===HIDDEN)tile.hidden=true;return tile}
 for(const [tz,x,y] of startTiles(region)){const state=region.classify(tz,x,y);work++;if(state===INSIDE)inside++;else if(state!==OUTSIDE)edge.push(edgeTile(tz,x,y,state))}
 let ratios=null
 for(;;){
  levels.push({z,inside,edge:edge.filter(tile=>!tile.hidden).length})
  if(z>=region.maxZoom||(!edge.length&&!inside))break
  if(work+edge.length*4>budget)break
  const next=[];let newInside=0
  for(const [pz,px,py] of edge){
   for(let dx=0;dx<2;dx++)for(let dy=0;dy<2;dy++){
    const x=px*2+dx,y=py*2+dy,state=region.classify(pz+1,x,y);work++
    if(state===INSIDE)newInside++;else if(state!==OUTSIDE)next.push(edgeTile(pz+1,x,y,state))
   }
   await tick()
  }
  ratios=edge.length?{inside:newInside/edge.length,edge:next.length/edge.length}:{inside:0,edge:0}
  inside=inside*4+newInside;edge=next;z++
 }
 let total=levels.reduce((sum,level)=>sum+level.inside+level.edge,0),exact=z>=region.maxZoom||(!edge.length&&!inside)
 if(!exact){
  // Inside tiles quadruple; edge tiles follow the last measured ratios
  // (about 2× per zoom for a smooth outline, more for a ragged coast).
  const r=ratios??{inside:2,edge:2};let e=edge.filter(tile=>!tile.hidden).length
  for(let level=z+1;level<=region.maxZoom;level++){inside=inside*4+e*r.inside;e*=r.edge;total+=inside+e}
 }
 return {total:Math.round(total),exact}
}

/** Every tile of the region as [z,x,y], zoom by zoom (coarse first). */
export async function*regionTiles(region,{signal}={}){
 const tick=slicer(signal),roots=[]
 let edge=[]
 const visit=(z,x,y,list)=>{const state=region.classify(z,x,y);if(state===INSIDE)roots.push([z,x,y]);else if(state!==OUTSIDE){const tile=[z,x,y];if(state===HIDDEN)tile.hidden=true;list.push(tile)}return state}
 for(const [z,x,y] of startTiles(region))visit(z,x,y,edge)
 for(let z=region.minZoom;z<=region.maxZoom;z++){
  for(const root of roots){
   const scale=2**(z-root[0])
   for(let x=root[1]*scale;x<(root[1]+1)*scale;x++)for(let y=root[2]*scale;y<(root[2]+1)*scale;y++){yield [z,x,y];await tick()}
  }
  const next=[]
  for(const tile of edge){
   const [ez,x,y]=tile
   if(!tile.hidden)yield [ez,x,y]
   if(z<region.maxZoom)for(let dx=0;dx<2;dx++)for(let dy=0;dy<2;dy++)visit(z+1,x*2+dx,y*2+dy,next)
   await tick()
  }
  edge=next
 }
}

/** Stored tiles of the region, using the stored-tile index (tile-index.js):
 * subtrees without stored tiles are skipped. Returns the count, or yields
 * the tiles when `list` is set (for clearing). */
export async function countStored(region,index,{signal}={}){
 let count=0
 for await (const entry of storedWalk(region,index,{signal,list:false}))count+=entry
 return count
}
export async function*storedTiles(region,index,{signal}={}){yield*storedWalk(region,index,{signal,list:true})}

async function*storedWalk(region,index,{signal,list}){
 const tick=slicer(signal)
 let edge=startTiles(region).filter(([z,x,y])=>index.has(z,x,y)||index.hasBelow(z,x,y))
 for(let z=region.minZoom;z<=region.maxZoom&&edge.length;z++){
  const next=[]
  for(const [tz,x,y] of edge){
   const state=region.classify(tz,x,y)
   if(state===OUTSIDE)continue
   if(state===INSIDE){
    // The whole subtree: stored tiles in its rectangle at every deeper zoom.
    for(let level=tz;level<=region.maxZoom;level++){
     const scale=2**(level-tz),minX=x*scale,minY=y*scale,maxX=minX+scale-1,maxY=minY+scale-1
     if(list)yield*index.tilesInRect(level,minX,minY,maxX,maxY)
     else yield index.countRect(level,minX,minY,maxX,maxY)
     await tick()
    }
    continue
   }
   if(state!==HIDDEN&&index.has(tz,x,y))yield list?[tz,x,y]:1
   if(tz<region.maxZoom&&index.hasBelow(tz,x,y))for(let dx=0;dx<2;dx++)for(let dy=0;dy<2;dy++){const cx=x*2+dx,cy=y*2+dy;if(index.has(tz+1,cx,cy)||index.hasBelow(tz+1,cx,cy))next.push([tz+1,cx,cy])}
   await tick()
  }
  edge=next
 }
}
