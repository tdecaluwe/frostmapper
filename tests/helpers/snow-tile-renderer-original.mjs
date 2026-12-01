// The snow worker's tile renderer (removed): the reference the snow levels
// are tested against.
import {CHUNK_CELLS,CHUNK_SIZE,hasCell,countCompletedYears} from './annual-chunk-codec-original.mjs'
import {depthIndex} from '../../src/map/snow-season/depths.js'
import {chunksForExtent,nativeCell,SNOW_RESOLUTIONS,displayTileExtent,inSnowDomain} from '../../src/map/snow-season/chunk-grid.js'
import {snowColor} from '../../src/map/snow-season/grid.js'
/** Worker-side aggregation; neither NVE fetching nor statistics enter OL's render loop. */
export async function renderSnowTile(store,{z,x,y,metric,minimumDepth=0,includeSeasonLengths=false},{signal}={}){
 depthIndex(minimumDepth)
 if(!Number.isInteger(z)||z<0||z>=SNOW_RESOLUTIONS.length||!Number.isInteger(x)||!Number.isInteger(y)||!['length','start','end'].includes(metric))throw new RangeError('Invalid snow display tile')
 const extent=displayTileExtent(z,x,y),resolution=SNOW_RESOLUTIONS[z],sums=new Float64Array(CHUNK_CELLS),counts=new Uint16Array(CHUNK_CELLS),scale=resolution/1000
 const lengthSums=includeSeasonLengths?(metric==='length'?sums:new Float64Array(CHUNK_CELLS)):null,lengthCounts=includeSeasonLengths?(metric==='length'?counts:new Uint16Array(CHUNK_CELLS)):null
 const partialCounts=new Uint16Array(CHUNK_CELLS),completionSums=new Float64Array(CHUNK_CELLS)
 let slice=performance.now()
 for(const {cx,cy} of chunksForExtent(extent)){
  signal?.throwIfAborted()
  const chunk=await store.getChunk(cx,cy)
  signal?.throwIfAborted()
  const loadedYears=countCompletedYears(chunk.completedYears),fraction=loadedYears/chunk.years
  for(let index=0;index<CHUNK_CELLS;index++){
   if((index&63)===0&&performance.now()-slice>=4){await new Promise(resolve=>setTimeout(resolve,0));signal?.throwIfAborted();slice=performance.now()}
   const complete=hasCell(chunk,index)
   if(!complete&&!loadedYears)continue
   const cell=nativeCell(cx,cy,index);if(!inSnowDomain(cell)||cell.x<extent[0]||cell.x>=extent[2]||cell.y<extent[1]||cell.y>=extent[3])continue
   const col=Math.floor((cell.x-extent[0])/resolution),row=Math.floor((extent[3]-cell.y)/resolution),i=row*CHUNK_SIZE+col
   if(includeSeasonLengths&&metric!=='length'){const days=store.value(chunk,index,'length',minimumDepth);if(Number.isFinite(days)){lengthSums[i]+=days;lengthCounts[i]++}}
   const value=store.value(chunk,index,metric,minimumDepth);if(value===null||!Number.isFinite(value))continue
   sums[i]+=value;counts[i]++
   if(!complete){partialCounts[i]++;completionSums[i]+=fraction}
  }
 }
 const pixels=new Uint8ClampedArray(CHUNK_CELLS*4),area=scale*scale
 let bands
 for(let i=0;i<CHUNK_CELLS;i++)if(counts[i]){
  const value=sums[i]/counts[i],color=snowColor({days:value},'length')
  // Start uses the same date scale with reversed palette.
  const rgb=metric==='start'?snowColor({days:365-value},'length'):color
  pixels.set(rgb,i*4);pixels[i*4+3]=Math.max(1,Math.round(255*counts[i]/area))
  if(partialCounts[i]){
   bands??=new Uint8Array(CHUNK_CELLS*2)
   const completeCount=counts[i]-partialCounts[i]
   bands[i*2]=completeCount+completionSums[i]>counts[i]/2+1e-9?2:1
   bands[i*2+1]=Math.round(255*(completeCount+partialCounts[i]/2)/area)
  }
 }
 if(includeSeasonLengths){pixels.seasonLengths=new Float32Array(CHUNK_CELLS).fill(NaN);for(let i=0;i<CHUNK_CELLS;i++)if(lengthCounts[i])pixels.seasonLengths[i]=lengthSums[i]/lengthCounts[i]}
 if(bands)pixels.bands=bands
 signal?.throwIfAborted();return pixels
}
