import ImageTile from 'ol/ImageTile.js'
import TileState from 'ol/TileState.js'

const settled=state=>state===TileState.LOADED||state===TileState.ERROR||state===TileState.EMPTY

// An OL image-tile identity with no canvas of its own. Payload lifetime follows
// the last shell, including shells retained by OL as stale/parent fallbacks.
// A shell can be retargeted to a rebuilt payload (e.g. once a contour plan it
// was built without completes). The current image stays visible until the
// replacement has loaded, so OL's tile cache entry never has to be discarded.
export class StepTile extends ImageTile {
 constructor(coord,key,payload,{onStale=null}={}){
  super(coord,payload.tile.getState(),'',null,()=>{},{transition:0})
  this.image_=null
  this.key=key;this.payload=null;this.pending=null;this.stale=false;this.onStale=onStale;this.unwatch=null
  this.forward=()=>{this.state=this.payload.tile.getState();this.changed()}
  this.settlePending=()=>this.adoptPending()
  this.attach(payload)
 }
 attach(payload){this.payload=payload;payload.tile.addEventListener('change',this.forward)}
 detach(){const payload=this.payload;payload.tile.removeEventListener('change',this.forward);this.payload=null;payload.release()}
 getImage(){
  if(this.stale&&this.payload&&this.state===TileState.LOADED)this.onStale?.(this)
  return this.payload?.tile.getImage()??null
 }
 load(){this.payload?.tile.load()}
 /** Marks the payload as superseded; the owner rebuilds it when it is drawn. */
 invalidate(){if(this.payload)this.stale=true}
 /** Replace this shell's payload with an already acquired one, once loaded. */
 retarget(payload){
  this.stale=false
  if(!this.payload||payload===this.payload||payload===this.pending){payload.release();return}
  this.dropPending()
  this.pending=payload;payload.tile.addEventListener('change',this.settlePending)
  if(payload.tile.getState()===TileState.IDLE)payload.tile.load()
  this.adoptPending()
 }
 adoptPending(){
  const pending=this.pending
  if(!pending||!settled(pending.tile.getState()))return
  pending.tile.removeEventListener('change',this.settlePending);this.pending=null
  // Keep a usable image rather than replacing it with a failed rebuild.
  if(pending.tile.getState()!==TileState.LOADED&&this.payload.tile.getState()===TileState.LOADED){pending.release();return}
  this.detach();this.attach(pending)
  this.state=pending.tile.getState();this.changed()
 }
 dropPending(){
  if(!this.pending)return
  this.pending.tile.removeEventListener('change',this.settlePending);this.pending.release();this.pending=null
 }
 watch(unwatch){this.unwatch?.();this.unwatch=unwatch}
 release(){
  if(!this.payload)return
  this.watch(null);this.dropPending();this.detach()
  super.release()
 }
}

function sameArray(a,b){return a===b||!!a&&!!b&&a.length===b.length&&a.every((value,i)=>value===b[i])}
const identities=new WeakMap()
let nextIdentity=0
function identity(tile){if(!identities.has(tile))identities.set(tile,++nextIdentity);return identities.get(tile)}
function describe(tile){
 if(!tile?.parents)return {id:identity(tile)}
 return {initialZoom:tile.initialZoom,spans:tile.spans,parents:[...tile.parents].map(([key,parent])=>`${key}:${identity(parent.tile)}`).sort()}
}
function sameSource(a,b){
 if(a.id||b.id)return a.id===b.id
 return a.initialZoom===b.initialZoom&&sameArray(a.spans,b.spans)&&sameArray(a.parents,b.parents)
}
function dependencies(tile){return (tile.sourceTiles_||[]).map(({tile,offset})=>({tile:describe(tile),offset}))}
function identical(a,b){
 return a.sourceZ===b.sourceZ&&a.stitchResolution===b.stitchResolution&&a.sources.length===b.sources.length&&a.sources.every((source,i)=>source.offset===b.sources[i].offset&&sameSource(source.tile,b.sources[i].tile))
}

export class StepTilePool {
 constructor(){this.entries=new Map()}
 /** Returns a referenced payload, sharing an identical one if it exists, or
  * null when the tile cannot be shared (no source tiles). */
 acquire(tile,spatialKey){
  if(!tile?.sourceTiles_?.length)return null
  const signature={sourceZ:tile.sourceZ_,stitchResolution:tile.sourceTileGrid_.getResolution(tile.sourceZ_),sources:dependencies(tile)}
  let entries=this.entries.get(spatialKey)
  if(!entries){entries=new Set();this.entries.set(spatialKey,entries)}
  let payload=[...entries].find(entry=>identical(entry.signature,signature))
  if(payload)tile.release()
  else {
   const shared=entries
   payload={tile,signature,references:0,release:()=>{
    if(--payload.references>0)return
    shared.delete(payload);if(!shared.size&&this.entries.get(spatialKey)===shared)this.entries.delete(spatialKey)
    payload.tile.release()
   }}
   entries.add(payload)
  }
  payload.references++
  return payload
 }
 wrap(tile,coord,key,spatialKey,options){
  const payload=this.acquire(tile,spatialKey)
  return payload?new StepTile(coord,key,payload,options):tile
 }
}
