import {bandSpans} from './band-mask.js?v=spline-v1'
import {inflateRaw} from './inflate-raw.js?v=masks-v1'

// Plans tile band masks synchronously, on demand, while a tile is built, from
// the distortion spline (band-mask.js), so a tile is always built from its
// final mask. Masks are cached (LRU) by key. A tile with no valued pixel has
// no mask (null): the caller reprojects it as a whole. The masks of the
// coarsest grid levels, the slowest to plan, come precomputed with the spline
// (precomputeMasks, on the worker), kept deflated per tile, where a tile
// matches one exactly: it is then inflated instead of planned.
export class BandPlanner {
 constructor({cacheSize=8192}={}){this.cache=new Map();this.cacheSize=cacheSize}
 /** Packed spans [x,y,width,band,…] of a tile, or null; `key` names the spline and the tile. */
 plan(spline,key,{extent,width,height,steps}){
  if(this.cache.has(key)){const spans=this.cache.get(key);this.cache.delete(key);this.cache.set(key,spans);return spans}
  let spans=null
  try{
   const index=spline.masks?.format===MASK_FORMAT&&spline.masks.steps===steps?precomputedIndex(spline.masks).get(tileKey(extent,width,height)):undefined
   spans=index===undefined?bandSpans(spline,extent,width,height,steps):unpack(spline.masks,index)
  }catch(error){console.error('Band plan failed:',error)}
  this.cache.set(key,spans)
  while(this.cache.size>this.cacheSize)this.cache.delete(this.cache.keys().next().value)
  return spans
 }
}

// Precomputed masks, kept compressed: each tile's spans deflated on their
// own, so a tile is inflated (inflate-raw.js, synchronous) only when it is
// planned. Per tile: TILE numbers in `tiles` (extent, width, height) and
// INDEX in `index` (end of its bytes in `data`, its inflated size, its span
// count; a count of 0: no mask, no bytes). A tile's spans, inflated, are per
// span its width then its band (zigzag), each a varint, top row first, left
// to right: a span starts where the one before ends (the next row after a
// full one). One that does not (rows without spans, beyond the spline's
// extent) is preceded by 0 (no width), its row offset (zigzag) and its x.
export const MASK_FORMAT='deflated-spans-v1'
const TILE=6,INDEX=3
const tileKey=(extent,width,height)=>`${width}x${height}/${extent.join(',')}`
const indexes=new WeakMap()
function precomputedIndex(masks){
 let index=indexes.get(masks)
 if(!index){
  index=new Map();const t=masks.tiles
  for(let i=0,n=0;i<t.length;i+=TILE,n++)index.set(tileKey([t[i],t[i+1],t[i+2],t[i+3]],t[i+4],t[i+5]),n)
  indexes.set(masks,index)
 }
 return index
}
function unpack({tiles,index,data},n){
 const count=index[INDEX*n+2]
 if(!count)return null
 const start=n?index[INDEX*n-INDEX]:0
 return decodeSpans(inflateRaw(data.subarray(start,index[INDEX*n]),index[INDEX*n+1]),count,tiles[TILE*n+4])
}

const zigzag=v=>v<0?-2*v-1:2*v,unzigzag=z=>z&1?-(z+1)/2:z/2
function encodeSpans(spans,width){
 const out=[]
 const varint=v=>{while(v>127){out.push(v&127|128);v>>>=7}out.push(v)}
 for(let i=0,x=0,y=0;i<spans.length;i+=4){
  // a span not where the previous one ends (rows skipped): 0, then its row's offset and its x
  if(spans[i]!==x||spans[i+1]!==y){out.push(0);varint(zigzag(spans[i+1]-y));varint(spans[i]);x=spans[i];y=spans[i+1]}
  varint(spans[i+2]);varint(zigzag(spans[i+3]))
  x+=spans[i+2];if(x>=width){x=0;y++}
 }
 return Uint8Array.from(out)
}
function decodeSpans(bytes,count,width){
 const spans=new Int32Array(4*count)
 let i=0
 const varint=()=>{let v=0,shift=0,c;do{c=bytes[i++];v|=(c&127)<<shift;shift+=7}while(c&128);return v}
 for(let o=0,x=0,y=0;o<spans.length;o+=4){
  let w=varint()
  if(!w){y+=unzigzag(varint());x=varint();w=varint()}
  spans[o]=x;spans[o+1]=y;spans[o+2]=w;spans[o+3]=unzigzag(varint())
  x+=w;if(x>=width){x=0;y++}
 }
 return spans
}
async function deflate(bytes){
 const stream=new CompressionStream('deflate-raw'),writer=stream.writable.getWriter(),reader=stream.readable.getReader(),parts=[]
 writer.write(bytes);writer.close()
 for(;;){const {done,value}=await reader.read();if(done)break;parts.push(value)}
 return concat(parts)
}
const equalSpans=(a,b)=>a.length===b.length&&a.every((v,i)=>v===b[i])

/** The masks of `grid`'s levels 0, 1, … at `ratio` pixels per tile pixel, as
  * BandPlanner reads them: {format, steps, levels, tiles, index, data} (typed
  * arrays) and per level kept {z, tiles, bytes, planMs, decodeMs}. Levels are
  * added in order while both hold: (a) all kept levels take at most `budget`
  * bytes (compressed masks and their index), and (b) inflating the level's
  * masks, measured here on every tile, takes less time than planning them
  * did. The first level that fails either is left out, and so are the later
  * ones. Each kept mask is checked equal to its plan once inflated. */
export async function precomputeMasks(spline,grid,{ratio,steps,budget}){
 const tiles=[],index=[],parts=[],report=[];let end=0,stop=null
 const used=()=>8*tiles.length+4*index.length+end
 for(let z=grid.getMinZoom();z<=grid.getMaxZoom()&&!stop;z++){
  const range=grid.getFullTileRange(z),size=grid.getTileSize(z),[width,height]=(Array.isArray(size)?size:[size,size]).map(s=>Math.round(s*ratio))
  const at={tiles:tiles.length,index:index.length,parts:parts.length,end},level=[],coords=[]
  for(let x=range.minX;x<=range.maxX;x++)for(let y=range.minY;y<=range.maxY;y++)coords.push([x,y])
  let planMs=0
  // In chunks, so a level over the budget is given up early.
  for(let c=0;c<coords.length&&!stop;c+=CHUNK){
   const chunk=coords.slice(c,c+CHUNK).map(([x,y])=>{
    const extent=grid.getTileCoordExtent([z,x,y]),start=performance.now(),spans=bandSpans(spline,extent,width,height,steps)
    planMs+=performance.now()-start
    return {extent,spans,raw:spans&&encodeSpans(spans,width)}
   })
   const packed=await Promise.all(chunk.map(tile=>tile.raw&&deflate(tile.raw)))
   chunk.forEach((tile,k)=>{
    tiles.push(...tile.extent,width,height)
    if(tile.spans){parts.push(packed[k]);end+=packed[k].length}
    index.push(end,tile.raw?.length??0,tile.spans?tile.spans.length/4:0)
    level.push(tile.spans)
   })
   if(used()>budget)stop='budget'
  }
  if(!stop){
   // (b): every tile of the level inflated as BandPlanner does, timed, then checked.
   const masks={tiles:Float64Array.from(tiles.slice(at.tiles)),index:Uint32Array.from(index.slice(at.index),(v,i)=>i%INDEX?v:v-at.end),data:concat(parts.slice(at.parts))}
   const decoded=[],start=performance.now()
   for(let n=0;n<level.length;n++)decoded.push(unpack(masks,n))
   const decodeMs=performance.now()-start
   if(!level.every((spans,n)=>spans?decoded[n]&&equalSpans(spans,decoded[n]):decoded[n]===null))stop='mismatch'
   else if(decodeMs>=planMs)stop='slower'
   else report.push({z,tiles:level.length,bytes:used()-(8*at.tiles+4*at.index+at.end),planMs,decodeMs})
  }
  if(stop){tiles.length=at.tiles;index.length=at.index;parts.length=at.parts;end=at.end}
 }
 return {format:MASK_FORMAT,steps,levels:report.length,tiles:Float64Array.from(tiles),index:Uint32Array.from(index),data:concat(parts),report,stop}
}
const CHUNK=64
function concat(parts){
 const out=new Uint8Array(parts.reduce((sum,part)=>sum+part.length,0))
 for(let i=0,o=0;i<parts.length;o+=parts[i].length,i++)out.set(parts[i],o)
 return out
}
