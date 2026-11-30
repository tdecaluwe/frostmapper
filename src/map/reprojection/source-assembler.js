import Tile from 'ol/Tile.js'
import TileState from 'ol/TileState.js'

// OpenLayers limits target-tile loads, but each assembled tile can start many
// source images. Share a separate queue across all map sources.
class SourceLoadQueue {
 constructor(limit=16){this.limit=limit;this.active=0;this.pending=[];this.queued=new WeakSet()}
 add(tile,start){
  if(this.queued.has(tile)||tile.getState()!==TileState.IDLE)return
  this.queued.add(tile);this.pending.push({tile,start});this.drain()
 }
 drain(){
  while(this.active<this.limit&&this.pending.length){
   const {tile,start}=this.pending.shift()
   if(tile.getState()!==TileState.IDLE){this.queued.delete(tile);continue}
   this.active++
   let finished=false
   const done=()=>{
    if(finished)return
    const state=tile.getState()
    if(state!==TileState.LOADED&&state!==TileState.ERROR&&state!==TileState.EMPTY)return
    finished=true
    tile.removeEventListener('change',done);this.queued.delete(tile);this.active--;this.drain()
   }
   tile.addEventListener('change',done)
   try{start()}catch(error){tile.removeEventListener('change',done);this.queued.delete(tile);this.active--;this.drain();throw error}
   done()
  }
 }
}
const sourceLoads=new SourceLoadQueue()
function queueLoad(tile){
 const start=tile.load.bind(tile)
 tile.load=function(){sourceLoads.add(tile,start)}
 return tile
}
function eachBandSpan(spans,callback){
 if(ArrayBuffer.isView(spans)){for(let i=0;i<spans.length;i+=4)callback(spans[i],spans[i+1],spans[i+2],spans[i+3]);return}
 for(const span of spans)callback(span.x,span.y,span.width,span.band)
}

// A small per-source LRU. Eviction only drops our reference: a tile may still
// be in use by a ReprojTile or another assembled source tile.
class TilePool {
 constructor(limit){this.limit=limit;this.entries=new Map()}
 // Pooled assembled tiles are retained while pooled (see AssembledZoomTile).
 get(key,create){
  if(this.entries.has(key)){const value=this.entries.get(key);this.entries.delete(key);if(value.getState()!==TileState.ERROR){this.entries.set(key,value);return value}value.drop?.()}
  const value=create();value.retain?.();this.entries.set(key,value)
  if(this.entries.size>this.limit){const oldest=this.entries.keys().next().value;this.entries.get(oldest).drop?.();this.entries.delete(oldest)}
  return value
 }
 clear(){for(const value of this.entries.values())value.drop?.();this.entries.clear()}
}

const spanIdentities=new WeakMap()
let nextSpanIdentity=0
function spanIdentity(spans){if(!spanIdentities.has(spans))spanIdentities.set(spans,++nextSpanIdentity);return spanIdentities.get(spans)}

// By default the first image waits for every zoom in the mask. Publishing the
// initial zoom first (`progressive`) shows a homogeneous-zoom image per tile,
// i.e. a visible tile grid, before the contours appear.
export class AssembledZoomTile extends Tile {
 constructor(coord,parents,spans,extent,grid,width,height,options,fallback,initialZoom=parents.values().next().value?.zoom??coord[0],{progressive=false,reload=null,retryDelays=[2000,8000]}={}){
  super(coord,TileState.IDLE,options);this.progressive=progressive;this.reload=reload;this.retryDelays=retryDelays;this.retries=0;this.retryTimer=null;this.retrying=false;this.parents=parents;this.spans=spans;this.extent=extent;this.grid=grid;this.width=width;this.height=height;this.canvas=null;this.listeners=[];this.fallback=fallback;this.initialZoom=initialZoom;this.baseZoom=Math.min(...[...parents.values()].map(parent=>parent.zoom));this.initiallyComplete=false;this.refinementStarted=false;this.refined=false;this.waitingForFirstImage=false
 }
 getImage(){return this.canvas}
 // Owners (the pool, and each reprojected tile using this one) retain it; the
 // last drop frees the canvas at once. Canvases left to garbage collection
 // count against iOS Safari's total canvas memory limit until collected, and
 // past that limit new canvases are not drawn (blank, stale or garbage tiles).
 retain(){this.references=(this.references??0)+1}
 drop(){if(--this.references<=0)this.free()}
 free(){if(this.canvas){this.canvas.width=0;this.canvas.height=0;this.canvas=null}this.release()}
 load(){
  if(this.state!==TileState.IDLE)return
  this.state=TileState.LOADING;this.changed()
  // OpenLayers ReprojTile snapshots source images once they report LOADED.
  // Progressive tiles load the zoom selected by the supervisor first and
  // refine afterwards; otherwise every band zoom loads before the first image.
  this.initiallyComplete=[...this.parents.values()].every(({tile})=>this.settled(tile))
  for(const {tile} of this.parents.values())this.listen(tile)
  if(!this.progressive){
   this.waitingForFirstImage=true
   for(const {tile} of this.parents.values())if(tile.getState()===TileState.IDLE)tile.load()
   this.update();return
  }
  for(const parent of this.parents.values())if((this.initiallyComplete||parent.zoom===this.initialZoom)&&parent.tile.getState()===TileState.IDLE)parent.tile.load()
  this.update()
 }
 settled(tile){const state=tile.getState();return state===TileState.LOADED||state===TileState.ERROR||state===TileState.EMPTY}
 listen(tile){if(this.listeners.some(([existing])=>existing===tile))return;const listener=()=>this.update();tile.addEventListener('change',listener);this.listeners.push([tile,listener])}
 unlisten(){for(const [tile,listener] of this.listeners)tile.removeEventListener('change',listener);this.listeners=[]}
 update(){
  if(this.state===TileState.LOADING){
   if(this.waitingForFirstImage){
    if([...this.parents.values()].some(({tile})=>!this.settled(tile)))return
    if(!this.loadedParents().length&&this.fallback){
     const parent=this.fallback();this.fallback=null
     if(parent){this.parents.set('emergency',parent);this.baseZoom=Math.min(this.baseZoom,parent.zoom);this.listen(parent.tile);if(parent.tile.getState()===TileState.IDLE)parent.tile.load();if(!this.settled(parent.tile))return}
    }
    const loaded=this.loadedParents();this.unlisten()
    if(!loaded.length){this.state=[...this.parents.values()].some(({tile})=>tile.getState()===TileState.ERROR)?TileState.ERROR:TileState.EMPTY;this.changed();return}
    this.render(loaded);this.refined=true;this.state=TileState.LOADED;this.changed();return
   }
   const initial=this.zoomParents(this.initialZoom)
   if(initial.some(({tile})=>!this.settled(tile)))return
   if(!initial.some(({tile})=>tile.getState()===TileState.LOADED)&&this.fallback){
    const parent=this.fallback();this.fallback=null
    if(parent){this.parents.set('emergency',parent);this.initialZoom=parent.zoom;this.baseZoom=Math.min(this.baseZoom,parent.zoom);this.listen(parent.tile);if(parent.tile.getState()===TileState.IDLE)parent.tile.load();if(!this.settled(parent.tile))return}
   }
   const loaded=this.loadedParents()
   if(!loaded.length){
    const pending=[...this.parents.values()].filter(({tile})=>!this.settled(tile))
    if(pending.length){this.waitingForFirstImage=true;for(const {tile} of pending)if(tile.getState()===TileState.IDLE)tile.load();return}
    this.unlisten();this.state=[...this.parents.values()].some(({tile})=>tile.getState()===TileState.ERROR)?TileState.ERROR:TileState.EMPTY;this.changed();return
   }
   if(this.initiallyComplete){this.render(loaded);this.refined=true;this.unlisten()}
   else this.render(loaded)
   this.state=TileState.LOADED;this.changed()
   if(!this.initiallyComplete)this.startRefinement()
   return
  }
  if(this.retrying){
   if([...this.parents.values()].some(({tile})=>!this.settled(tile)))return
   this.retrying=false;this.unlisten();this.render(this.loadedParents());this.changed();this.scheduleRetry();return
  }
  if(this.state!==TileState.LOADED||!this.refinementStarted||this.refined)return
  const parents=[...this.parents.values()].filter(parent=>parent.zoom!==this.initialZoom)
  if(parents.some(({tile})=>!this.settled(tile)))return
  this.render(this.loadedParents());this.refined=true;this.unlisten();this.changed()
 }
 // A failed source image (e.g. a rate-limited or timed-out request) would
 // otherwise leave the coarse base, or an emergency zoom, across its whole
 // area for good. Retry failed images a few times; a successful retry
 // re-renders this tile and its change event refreshes dependent
 // reprojections through their refresh queue.
 scheduleRetry(){
  if(!this.reload||this.retryTimer!==null||this.retrying||this.state!==TileState.LOADED||this.retries>=this.retryDelays.length)return
  if(![...this.parents.values()].some(({tile})=>tile.getState()===TileState.ERROR))return
  this.retryTimer=setTimeout(()=>{
   this.retryTimer=null;if(this.state!==TileState.LOADED)return
   this.retries++;this.retrying=true
   for(const [key,parent] of this.parents){
    if(parent.tile.getState()!==TileState.ERROR)continue
    const tile=this.reload(parent);this.parents.set(key,{...parent,tile});this.listen(tile)
    if(tile.getState()===TileState.IDLE)tile.load()
   }
   this.update()
  },this.retryDelays[this.retries])
 }
 changed(){super.changed();if(this.state===TileState.LOADED&&this.refined)this.scheduleRetry()}
 zoomParents(zoom){return [...this.parents.values()].filter(parent=>parent.zoom===zoom)}
 loadedParents(){return [...this.parents.values()].filter(({tile})=>tile.getState()===TileState.LOADED)}
 startRefinement(){
  if(this.refinementStarted)return
  this.refinementStarted=true
  for(const parent of this.parents.values())if(parent.zoom!==this.initialZoom&&parent.tile.getState()===TileState.IDLE)parent.tile.load()
  this.update()
 }
 render(loaded){
  // Re-renders (refinement, retries) reuse the tile's canvas.
  const canvas=this.canvas??document.createElement('canvas')
  if(canvas.width!==this.width||canvas.height!==this.height){canvas.width=this.width;canvas.height=this.height}
  const ctx=canvas.getContext('2d'),[left,bottom,right,top]=this.extent
  ctx.clearRect(0,0,this.width,this.height)
  ctx.imageSmoothingEnabled=this.interpolate
  const draw=(zoom,{tile,coord},masked)=>{
   if(tile.getState()!==TileState.LOADED)return
   const image=tile.getImage(),parent=this.grid.getTileCoordExtent(coord),pw=parent[2]-parent[0],ph=parent[3]-parent[1]
   const a=Math.max(left,parent[0]),b=Math.max(bottom,parent[1]),c=Math.min(right,parent[2]),d=Math.min(top,parent[3])
   if(a>=c||b>=d)return
   const sx=(a-parent[0])/pw*image.width,sy=(parent[3]-d)/ph*image.height,sw=(c-a)/pw*image.width,sh=(d-b)/ph*image.height
   const dx=(a-left)/(right-left)*this.width,dy=(top-d)/(top-bottom)*this.height,dw=(c-a)/(right-left)*this.width,dh=(d-b)/(top-bottom)*this.height
   ctx.save()
   if(masked){ctx.beginPath();if(ArrayBuffer.isView(this.spans)){for(let i=0;i<this.spans.length;i+=4)if(this.spans[i+3]===zoom)ctx.rect(this.spans[i],this.spans[i+1],this.spans[i+2],1)}else for(const span of this.spans)if(span.zoom===zoom)ctx.rect(span.x,span.y,span.width,span.height||1);ctx.clip()}
   // A loaded detail image replaces the coarse classification, including its
   // transparent pixels (e.g. terrain below the steepness threshold). Clearing
   // only its clipped footprint also preserves neighboring parents and leaves
   // the fallback intact when a detail tile failed to load.
   if(masked)ctx.clearRect(dx,dy,dw,dh)
   ctx.drawImage(image,sx,sy,sw,sh,dx,dy,dw,dh);ctx.restore()
  }
  const ordered=loaded.sort((a,b)=>a.zoom-b.zoom)
  // Start with a complete coarse image so invalid contour samples or open
  // paths at a projection cut cannot leave transparent holes in the tile.
  if(ordered.length){const lowest=ordered[0].zoom;for(const parent of ordered)if(parent.zoom===lowest)draw(parent.zoom,parent,false)}
  for(const parent of ordered)if(parent.zoom!==ordered[0].zoom)draw(parent.zoom,parent,true)
  this.canvas=canvas
 }
 release(){clearTimeout(this.retryTimer);this.retryTimer=null;this.reload=null;this.unlisten();this.parents.clear();super.release()}
}

// Compatibility for consumers of the earlier source assembler prototype.
export {AssembledZoomTile as AssembledSourceTile}

// Supplies ordinary source images or masked, upscaled ancestor images to an
// otherwise unchanged ReprojTile. Both caches are local to one tile source.
export class SourceTileAssembler {
 constructor(source,{maxParents=128,maxAssembled=64}={}){this.source=source;this.parents=new TilePool(maxParents);this.assembled=new TilePool(maxAssembled)}
 getTile(z,x,y,pixelRatio,projection,{spans,complete=true,reference,steps=4,zoomForBand=null,zoomLookup=null,minimumZoom=z,maximumZoom=minimumZoom+2,original,cacheKey,parentCacheKey=cacheKey}){
  const source=this.source,grid=source.getTileGridForProjection(projection),coord=[z,x,y]
  if(source.getGutter()!==0)return original.call(source,z,x,y,pixelRatio,projection)
  const normalized=source.getTileCoordForTileUrlFunction(coord,projection)
  if(!normalized)return original.call(source,z,x,y,pixelRatio,projection)
  const extent=grid.getTileCoordExtent(normalized),tileSize=grid.getTileSize(z),size=typeof tileSize==='number'?[tileSize,tileSize]:tileSize
  const ratio=source.getTilePixelRatio(pixelRatio),width=Math.round(size[0]*ratio),height=Math.round(size[1]*ratio)
  if(width<=0||height<=0||width*height>262144)return original.call(source,z,x,y,pixelRatio,projection)
  if(!spans)return original.call(source,z,x,y,pixelRatio,projection)
  // Spans are identified by object: a completed plan is one cached array,
  // while each partial read is a fresh view and is never shared.
  const key=`${cacheKey}|${reference}|${minimumZoom}|${maximumZoom}|${z}/${normalized[1]}/${normalized[2]}|${width}|${height}|spans:${spanIdentity(spans)}`
  return this.assembled.get(key,()=>{
   const min=grid.getMinZoom(),spanCount=ArrayBuffer.isView(spans)?spans.length/4:spans.length,painted=new Int32Array(spanCount*4),counts=new Map()
   let i=0
   eachBandSpan(spans,(x,y,w,band)=>{const lookupIndex=band-(zoomLookup?.minBand??0),desired=zoomLookup&&lookupIndex>=0&&lookupIndex<zoomLookup.zooms.length?zoomLookup.zooms[lookupIndex]:zoomForBand?zoomForBand(band):reference-Math.round(band/steps),zoom=Math.max(min,minimumZoom,Math.min(grid.getMaxZoom(),maximumZoom,desired));painted[i]=x;painted[i+1]=y;painted[i+2]=w;painted[i+3]=zoom;counts.set(zoom,(counts.get(zoom)||0)+w);i+=4})
   let levels=complete?[...counts.keys()].sort((a,b)=>a-b):[]
   if(levels.length>3){
    let best=levels[0],weight=-1
    for(const low of levels){let sum=0;for(let candidate=low;candidate<low+3;candidate++)sum+=counts.get(candidate)||0;if(sum>weight){weight=sum;best=low}}
    counts.clear();for(let i=0;i<painted.length;i+=4){const zoom=painted[i+3]=Math.max(best,Math.min(best+2,painted[i+3]));counts.set(zoom,(counts.get(zoom)||0)+painted[i+2])}
    levels=[...counts.keys()].sort((a,b)=>a-b)
   }
   const parents=new Map(),fallbackZoom=Math.min(z,minimumZoom)
   const requestedZooms=complete?[fallbackZoom,z,...levels]:[z]
   for(const zoom of [...new Set(requestedZooms)]){
    const range=grid.getTileRangeForExtentAndZ(extent,zoom)
    if((range.maxX-range.minX+1)*(range.maxY-range.minY+1)>16)return this.parent(z,normalized[1],normalized[2],pixelRatio,projection,original,parentCacheKey)
    for(let px=range.minX;px<=range.maxX;px++)for(let py=range.minY;py<=range.maxY;py++){
     const parentCoord=[zoom,px,py]
     parents.set(`${zoom}/${px}/${py}`,{zoom,coord:parentCoord,tile:this.parent(zoom,px,py,pixelRatio,projection,original,parentCacheKey)})
    }
   }
   const fallback=complete&&fallbackZoom>min?()=>{
    const zoom=fallbackZoom-1,parentCoord=grid.getTileCoordForCoordAndZ([(extent[0]+extent[2])/2,(extent[1]+extent[3])/2],zoom)
    return {zoom,coord:parentCoord,tile:this.parent(zoom,parentCoord[1],parentCoord[2],pixelRatio,projection,original,parentCacheKey)}
   }:null
   const reload=parent=>({...parent,tile:this.parent(parent.zoom,parent.coord[1],parent.coord[2],pixelRatio,projection,original,parentCacheKey)}).tile
   const tile=new AssembledZoomTile(coord,parents,painted,extent,grid,width,height,source.tileOptions,fallback,z,{reload});tile.key=source.getKey();return tile
  })
 }
 parent(z,x,y,pixelRatio,projection,original,cacheKey){
  const coord=this.source.getTileCoordForTileUrlFunction([z,x,y],projection)
  if(!coord)return original.call(this.source,z,x,y,pixelRatio,projection)
  const key=`${cacheKey}|${z}/${coord[1]}/${coord[2]}|${pixelRatio}`
  return this.parents.get(key,()=>queueLoad(original.call(this.source,z,coord[1],coord[2],pixelRatio,projection)))
 }
 clear(){this.parents.clear();this.assembled.clear()}
}
