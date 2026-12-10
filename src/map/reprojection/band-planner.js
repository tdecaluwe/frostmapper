import {bandSpans} from './band-mask.js?v=spline-v1'

// Plans tile band masks synchronously, on demand, while a tile is built, from
// the distortion spline (band-mask.js), so a tile is always built from its
// final mask. Masks are cached (LRU) by key. A tile with no valued pixel has
// no mask (null): the caller reprojects it as a whole. The masks of the
// coarsest grid levels, the slowest to plan, come precomputed with the spline
// (precomputeMasks, on the worker) where a tile matches one exactly.
export class BandPlanner {
 constructor({cacheSize=8192}={}){this.cache=new Map();this.cacheSize=cacheSize}
 /** Packed spans [x,y,width,band,…] of a tile, or null; `key` names the spline and the tile. */
 plan(spline,key,{extent,width,height,steps}){
  if(this.cache.has(key)){const spans=this.cache.get(key);this.cache.delete(key);this.cache.set(key,spans);return spans}
  let spans=null
  try{
   const index=spline.masks?.steps===steps?precomputedIndex(spline.masks).get(tileKey(extent,width,height)):undefined
   spans=index===undefined?bandSpans(spline,extent,width,height,steps):unpack(spline.masks,index)
  }catch(error){console.error('Band plan failed:',error)}
  this.cache.set(key,spans)
  while(this.cache.size>this.cacheSize)this.cache.delete(this.cache.keys().next().value)
  return spans
 }
}

// Precomputed masks: per tile TILE numbers in `tiles` (extent, width, height,
// offset into `rows`, span count; a count of 0: no mask), and per tile its
// rows in `rows`, top down. Spans cover each row once, left to right, so a
// row is its span count then (width, band + BAND_OFFSET) per span, or 0 for
// a row equal to the one above.
const TILE=8,BAND_OFFSET=0x8000
const tileKey=(extent,width,height)=>`${width}x${height}/${extent.join(',')}`
const indexes=new WeakMap()
function precomputedIndex(masks){
 let index=indexes.get(masks)
 if(!index){
  index=new Map();const t=masks.tiles
  for(let i=0;i<t.length;i+=TILE)index.set(tileKey([t[i],t[i+1],t[i+2],t[i+3]],t[i+4],t[i+5]),i)
  indexes.set(masks,index)
 }
 return index
}
function unpack({tiles,rows},i){
 const height=tiles[i+5],count=tiles[i+7]
 if(!count)return null
 const spans=new Int32Array(4*count)
 for(let y=0,r=tiles[i+6],o=0,previous=0;y<height;y++){
  const n=rows[r++]
  if(n===0){spans.copyWithin(o,previous,o);for(let k=o+1,end=2*o-previous;k<end;k+=4)spans[k]=y;const length=o-previous;previous=o;o+=length;continue}
  previous=o
  for(let k=0,x=0;k<n;k++,o+=4){const w=rows[r++];spans[o]=x;spans[o+1]=y;spans[o+2]=w;spans[o+3]=rows[r++]-BAND_OFFSET;x+=w}
 }
 return spans
}

/** The masks of every tile of `grid`'s levels 0, 1, … at `ratio` pixels per
  * tile pixel, as BandPlanner reads them: {steps, levels, tiles, rows} (typed
  * arrays). Levels are added while one level's masks take at most `budget`
  * bytes (the first that would take more is left out, so later ones too). */
export function precomputeMasks(spline,grid,{ratio,steps,budget}){
 const tiles=[],rows=[];let levels=0
 for(let z=grid.getMinZoom();z<=grid.getMaxZoom();z++,levels++){
  const range=grid.getFullTileRange(z),size=grid.getTileSize(z),[width,height]=(Array.isArray(size)?size:[size,size]).map(s=>Math.round(s*ratio))
  const tileStart=tiles.length,rowStart=rows.length,over=()=>8*(tiles.length-tileStart)+2*(rows.length-rowStart)>budget
  for(let x=range.minX;x<=range.maxX&&!over();x++)for(let y=range.minY;y<=range.maxY&&!over();y++){
   const extent=grid.getTileCoordExtent([z,x,y]),spans=bandSpans(spline,extent,width,height,steps)
   tiles.push(...extent,width,height,rows.length,spans?spans.length/4:0)
   if(spans)packRows(spans,rows)
  }
  if(over()){tiles.length=tileStart;rows.length=rowStart;break}
 }
 return {steps,levels,tiles:Float64Array.from(tiles),rows:Uint16Array.from(rows)}
}
function packRows(spans,rows){
 let start=0,previous=-1
 while(start<spans.length){
  const y=spans[start+1];let end=start;while(end<spans.length&&spans[end+1]===y)end+=4
  if(previous>=0&&end-start===start-previous&&sameRow(spans,previous,start))rows.push(0)
  else{rows.push((end-start)/4);for(let k=start;k<end;k+=4)rows.push(spans[k+2],spans[k+3]+BAND_OFFSET)}
  previous=start;start=end
 }
}
function sameRow(spans,a,b){
 for(let k=0;k<b-a;k+=4)if(spans[a+k]!==spans[b+k]||spans[a+k+2]!==spans[b+k+2]||spans[a+k+3]!==spans[b+k+3])return false
 return true
}
