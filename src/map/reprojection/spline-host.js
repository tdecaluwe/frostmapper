// Worker side of a remote distortion spline (remote-spline.js, the page's
// side; spline-worker.js, the worker): holds one projection pair's
// TriangularSpline (spline/) and answers band-span requests (band-mask.js)
// with typed arrays transferred to the page, so the page never plans a mask.
//
// The spline is read from IndexedDB (the cache SplinePreparer names: a record
// of exactly this field at this tolerance) or built here and cached, so the
// worker that built it keeps it and its arrays exist once. The page sends a
// few requests at a time, most needed first, so its own queue decides (and
// drops what is stale).
//
// A tile with expensive parts is planned from blocks of the pixel lattice it
// lies on (band-lattice.js: the same blocks whatever tile, source or size
// asks): the blocks whose plan is expensive (BLOCK_WORK: entries meeting the
// block, by its rows) are read from IndexedDB (the tile store the page names)
// or computed and stored there, by the spline's key and fingerprint, the
// codec's version, the steps, minArea and the block's place in its lattice,
// encoded by band-codec.js (the stored form only). Whatever else the tile needs is computed. Tiles with
// no expensive block are planned whole and never cached. The page always gets
// plain spans, transferred. The page's BandPlanner keeps finished spans in
// memory.
//
// Messages in:  init {key, field, tolerance, rebuild, store, tiles}
//               spans {id, extent, width, height, steps} · copy {id}
// Messages out: ready {info} · failed {error}
//               spans {id, spans, ms, source} · copy {id, data} · error {id, error}
//
// What only a build needs (the projections, the field) is loaded only for a
// build: a warm start loads the spline, the mask planner and the stores.
import {TriangularSpline,LevelSpline} from '../../../spline/index.js'
import {bandSpans,candidateCount} from './band-mask.js?v=level-floor-v1'
import {encodeBands,decodeBands,BAND_CODEC_VERSION} from './band-codec.js'
import {BLOCK,latticeOf,blocksOf,joinBlocks} from './band-lattice.js'

// The work from which a tile counts as expensive, and is cached:
// candidateCount · height/256 (entries meeting the tile, scaled by its rows).
// Measured (band-codec's measurements, bandSpans): tiles at or above 10 take
// 57 µs at p10 and 137 µs at p50; those below, 4 µs at p50.
export const EXPENSIVE_WORK=10
export const isExpensive=(candidates,height)=>candidates*height/256>=EXPENSIVE_WORK
// A block (BLOCK × BLOCK pixels) is stored from BLOCK_WORK, its work being candidates·BLOCK/256 as a tile's: measured on
// the Grieger spline, a block of 2 to 4 takes 31 µs to plan and 3 µs to decode (4 to 10: 47 and 4; 10 to 20: 73 and 7;
// 20 and more: 237 and 18), tens to hundreds of bytes stored. Of 108 corner tiles at 256 and 512 pixels (zooms 2–12) it
// stores 471 blocks (30 KB, about the old whole-tile cache's total with keys) and reads 73 tiles back 3.3× faster than
// planning them; from 4: 184 blocks, 61 tiles, 2×; from 8: 67 blocks, 27 tiles.
// The store keeps BLOCK_BYTES of blocks, by their cost against disuse. A block's cost is its encoded size: the planner's
// time goes into the runs it produces (log-log correlation with measured plan times of 1,500 blocks of the Grieger
// spline: 0.85, against 0.70 for the entries meeting the block, 0.56 for their rows, 0.79 for the spans), and it is
// known exactly once the block is planned, with no timer (browsers coarsen those).
export const BLOCK_WORK=2,BLOCK_BYTES=100000
/** The blocks kept: at most BLOCK_BYTES of them (the encoded blocks, not their keys), weighed by what planning one again costs (store.js, by 'cost') against disuse. */
export const keepDearest=(store,bytes=BLOCK_BYTES)=>store.setPolicy('band',{bytes,by:'cost'})

// A short name for what a block key must say (the spline's key, long, and its fingerprint; the codec, steps, minArea
// and lattice): 53 bits of a string hash, so every record's key is the name and the block's place.
const tagOf=text=>{let a=0xdeadbeef,b=0x41c6ce57;for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);a=Math.imul(a^c,2654435761);b=Math.imul(b^c,1597334677)}a=Math.imul(a^a>>>16,2246822507)^Math.imul(b^b>>>13,3266489909);b=Math.imul(b^b>>>16,2246822507)^Math.imul(a^a>>>13,3266489909);return (4294967296*(2097151&b)+(a>>>0)).toString(36)}

export class SplineHost{
 /**
  * @param {Object} options post(message, transfer), store(location) → a store
  *   with get/put/touch (IndexedDBStore), and projections() → a promise of
  *   what DistortionField.fromData needs: {projection(code), transforms,
  *   definitions}.
  */
 constructor({post,store,projections}){
  Object.assign(this,{post,openStore:store,projections})
  this.spline=null;this.ready=null;this.tiles=null
 }
 receive(message){
  if(message.type==='init'){this.ready??=this.init(message).then(info=>this.post({type:'ready',info}),error=>this.post({type:'failed',error:String(error?.stack||error)}));return this.ready}
  if(message.type==='spans')return this.answer(message.id,()=>this.spans(message))
  // A copy for the page's debug views: cloned, not transferred (toData()
  // shares arrays with the spline, which must stay whole).
  if(message.type==='copy')return this.answer(message.id,()=>[{type:'copy',id:message.id,data:this.spline.toData()},[]])
 }
 async answer(id,work){
  if(!this.spline){this.post({type:'error',id,error:'Spline not ready'});return}
  let reply
  try{reply=await work()}catch(error){this.post({type:'error',id,error:String(error?.stack||error)});return}
  this.post(...reply)
 }
 // A tile's plan: computed, or (an expensive tile) joined from its blocks, the expensive ones read from
 // IndexedDB or computed and stored. ms: this worker's own time (not the wait for IndexedDB).
 async spans({id,extent,width,height,steps,minArea=0}){
  const start=performance.now()
  minArea=Number(minArea.toPrecision(9)) // tiles agree on it to the digits the key names
  const lattice=this.tiles&&isExpensive(candidateCount(this.spline,extent),height)?latticeOf(extent,width,height):null
  const plan=lattice&&await this.blocks(lattice,steps,minArea)
  let ms=plan?plan.ms:0,spans
  if(plan){const joined=performance.now();spans=joinBlocks(lattice,plan.parts);ms+=performance.now()-joined}
  else spans=bandSpans(this.spline,extent,width,height,steps,minArea)
  return [{type:'spans',id,spans,ms:plan?ms:performance.now()-start,source:plan?.source??'computed'},spans?[spans.buffer]:[]]
 }
 // The plans of a tile's blocks: [{bi, bj, spans}] (a part is a block, or a row's neighbouring cheap blocks from the first), with the worker's own time and where they came from. A block is
 // stored from BLOCK_WORK.
 // Null when no block is expensive: the tile is planned whole.
 async blocks(lattice,steps,minArea){
  const blocks=blocksOf(lattice),{spline,tiles}=this
  let start=performance.now(),ms=0
  const work=blocks.map(block=>candidateCount(spline,block.extent)*BLOCK/256)
  if(!work.some(w=>w>=BLOCK_WORK))return null
  const prefix=tagOf(`${this.tag}/c${BAND_CODEC_VERSION}/${steps}/${minArea}/${lattice.key}/${BLOCK}`)
  const keys=blocks.map((block,i)=>work[i]>=BLOCK_WORK?`${prefix}/${block.bi},${block.bj}`:null)
  ms+=performance.now()-start
  const records=await Promise.all(keys.map(key=>key&&tiles.get(key).catch(()=>null)))
  start=performance.now()
  let computed=0,run=null
  const parts=[],cheap=()=>{ // a row's neighbouring cheap blocks, planned as one
   if(!run)return
   const {first,last}=run,extent=[first.extent[0],first.extent[1],last.extent[2],first.extent[3]]
   parts.push({bi:first.bi,bj:first.bj,spans:bandSpans(spline,extent,(last.bi-first.bi+1)*BLOCK,BLOCK,steps,minArea)});run=null
  }
  blocks.forEach((block,i)=>{
   const record=records[i],key=keys[i]
   if(!key){if(run&&run.first.bj===block.bj&&run.last.bi+1===block.bi)run.last=block;else{cheap();run={first:block,last:block}};return}
   cheap()
   if(record?.value instanceof Uint8Array){tiles.touch(key,'band');parts.push({bi:block.bi,bj:block.bj,spans:decodeBands(record.value)});return}
   computed++
   const spans=bandSpans(spline,block.extent,BLOCK,BLOCK,steps,minArea),bytes=encodeBands(spans,BLOCK,BLOCK)
   tiles.put(key,{version:BAND_CODEC_VERSION,value:bytes,bytes:Math.max(1,bytes.byteLength),cost:bytes.byteLength},{owner:'band'}).catch(error=>console.warn('Band block not cached:',error))
   parts.push({bi:block.bi,bj:block.bj,spans})
  })
  cheap()
  return {parts,ms:ms+performance.now()-start,source:computed?'computed':'disk'}
 }
 /** The spline of `field` at `tolerance`: cached under `key`, or built and cached. */
 async init({key,field,tolerance,rebuild=false,store:location=null,tiles=null}){
  const identity=JSON.stringify(field),store=location?this.openStore(location):null
  this.key=key;this.tiles=tiles?this.openStore(tiles):null
  if(this.tiles)keepDearest(this.tiles)
  const cached=rebuild||!store?null:await store.get(key).catch(()=>null)
  // A cached spline this code cannot read (another data version) is rebuilt.
  if(cached?.value&&JSON.stringify(cached.value.field)===identity){
   try{this.spline=LevelSpline.fromData(cached.value.spline);store.touch(key);return this.info('cache')}catch{}
  }
  const [{DistortionField},{distortionSplineField},context]=await Promise.all([import('../../../geo/distortion_field.js'),import('../../../geo/distortion_spline_field.js'),this.projections()])
  const distortion=DistortionField.fromData(field,context)
  if(!distortion)throw Error('Unreadable distortion field data')
  const start=performance.now()
  const data=TriangularSpline.build(distortionSplineField(distortion),{tolerance}).toData()
  data.buildMs=performance.now()-start
  // As a warm start reads it: the same spline either way.
  this.spline=LevelSpline.fromData(data)
  if(store){
   const bytes=TriangularSpline.transferables(data).reduce((sum,buffer)=>sum+buffer.byteLength,0)
   // Not awaited: the page need not wait for the write (it clones the arrays).
   store.put(key,{version:1,value:{field,spline:data},bytes}).catch(error=>console.warn('Distortion spline not cached:',error))
  }
  return this.info('built')
 }
 // Its fingerprint (?splineInfo=1 shows it): leaves, entries, a checksum of
 // its controls, and how long it took to build.
 info(origin){
  const spline=this.spline,ct=spline.ct;let sum=0
  for(let i=0;i<ct.length;i++)sum=(sum+Math.round(ct[i]*1e6)%1000000007*(i%1000+1))%1000000007
  // Cached tiles belong to this very spline (a rebuilt one has its own).
  this.checksum=sum;this.tag=tagOf(`${this.key}|${sum}`)
  return {origin,leaves:spline.leafCount,entries:ct.length/10,checksum:sum,buildMs:spline.data.buildMs??null,bytes:spline.bytes,extent:[...spline.extent]}
 }
}
