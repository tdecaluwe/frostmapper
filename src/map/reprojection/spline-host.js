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
// Tiles whose plan is expensive (isExpensive: entries meeting the tile, by
// its height) are cached in IndexedDB (the tile store the page names, keyed
// by the spline's key and fingerprint, the codec's version and the tile's
// extent, size and steps), encoded by band-codec.js (the stored form only).
// The page always gets plain spans, transferred: the worker decodes a stored
// tile itself. Cheap tiles are planned every time and never cached. The
// page's BandPlanner keeps finished spans in memory.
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

// The work from which a tile counts as expensive, and is cached:
// candidateCount · height/256 (entries meeting the tile, scaled by its rows).
// Measured (band-codec's measurements, bandSpans): tiles at or above 10 take
// 57 µs at p10 and 137 µs at p50; those below, 4 µs at p50.
export const EXPENSIVE_WORK=10
export const isExpensive=(candidates,height)=>candidates*height/256>=EXPENSIVE_WORK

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
 // A tile's plan: computed, or (expensive tiles) read from IndexedDB.
 // ms: this worker's own time (not the wait for IndexedDB).
 async spans({id,extent,width,height,steps,minArea=0}){
  let start=performance.now(),ms=0,spans=null,source='computed'
  if(this.tiles&&isExpensive(candidateCount(this.spline,extent),height)){
   const key=`${this.key}|${this.checksum}|c${BAND_CODEC_VERSION}|${width}x${height}/${steps}/${minArea}/${extent.join(',')}`
   ms+=performance.now()-start
   const record=await this.tiles.get(key).catch(()=>null)
   start=performance.now()
   if(record?.value instanceof Uint8Array){spans=decodeBands(record.value);source='disk';this.tiles.touch(key)}
   else{
    spans=bandSpans(this.spline,extent,width,height,steps,minArea)
    const stored=encodeBands(spans,width,height)
    this.tiles.put(key,{version:BAND_CODEC_VERSION,value:stored,bytes:Math.max(1,stored.byteLength)}).catch(error=>console.warn('Band tile not cached:',error))
   }
  }else spans=bandSpans(this.spline,extent,width,height,steps,minArea)
  return [{type:'spans',id,spans,ms:ms+performance.now()-start,source},spans?[spans.buffer]:[]]
 }
 /** The spline of `field` at `tolerance`: cached under `key`, or built and cached. */
 async init({key,field,tolerance,rebuild=false,store:location=null,tiles=null}){
  const identity=JSON.stringify(field),store=location?this.openStore(location):null
  this.key=key;this.tiles=tiles?this.openStore(tiles):null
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
  this.checksum=sum
  return {origin,leaves:spline.leafCount,entries:ct.length/10,checksum:sum,buildMs:spline.data.buildMs??null,bytes:spline.bytes,extent:[...spline.extent]}
 }
}
