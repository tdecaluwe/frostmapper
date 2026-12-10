// Distortion splines of projection pairs (TriangularSpline of a DistortionField,
// spline/): built once per pair on the worker pool (spline-job.js), the typed
// arrays transferred here, and kept in IndexedDB so later visits load them at
// once. A cached spline is used only if it was built of exactly this field
// (projections and their definitions) at this tolerance. A target-plane
// spline comes with the band masks of the coarsest tile levels at this
// screen's density (band-planner.js), deflated per tile, kept so in memory and
// in IndexedDB; a tile planned at another density is planned directly.
import {get,getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../projections/index.js?v=antarctica-v1'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
import {IndexedDBStore} from '../../tiles/stores.js?v=tile-owners-v1'
import {MAX_REPROJECTION_PIXEL_RATIO} from './refreshable-tile-source.js?v=idle-cache-v3'
import {DistortionField} from '../../../geo/distortion_field.js'
import {MASK_FORMAT} from './band-planner.js?v=masks-v1'
import {TriangularSpline} from '../../../spline/index.js'

const JOB=new URL('./spline-job.js?v=masks-v1',import.meta.url).href
// The cache's revision: a change rebuilds every cached spline.
const CACHE_PREFIX='distortion-spline:v20'
// The localStorage keys of an older cache (contour atlases), removed on first use.
const OLD_PREFIX='frostmapper:contour-atlas:'
const TOLERANCE=.003

export class SplinePreparer{
 pending=new Map()
 #pool;#store

 constructor({pool=null,store=null}={}){this.#pool=pool;this.#store=store}

 get store(){return this.#store??=new IndexedDBStore({database:'frostmapper-reprojection',store:'splines',prefix:CACHE_PREFIX,maximum:8})}

 /** The spline of a projection pair (a TriangularSpline in `coordinate`'s plane): cached, or built on the pool. */
 prepare(targetCode,sourceCode,coordinate='target',steps=4){
  const source=sourceCode===DistortionField.GROUND?DistortionField.GROUND:get(sourceCode)
  let fieldData
  try{fieldData=new DistortionField(get(targetCode),source,{coordinate,transforms:getTransform,definitions:PROJECTION_STRINGS}).toData()}
  catch(error){return Promise.reject(error)}
  // The density of tiles of a coarser level than the view in its upper half
  // (reprojectionPixelRatio in refreshable-tile-source.js).
  const masks=coordinate==='target'?{ratio:Math.min(Math.max(1,globalThis.devicePixelRatio||1)*Math.SQRT2,MAX_REPROJECTION_PIXEL_RATIO),steps}:null
  const key=`${coordinate}:${TOLERANCE}:${fieldData.targetDefinition}:${fieldData.sourceDefinition}`
  if(this.pending.has(key))return this.pending.get(key)
  const promise=this.#load(key,fieldData,masks).finally(()=>this.pending.delete(key))
  this.pending.set(key,promise)
  return promise
 }

 async #load(key,field,masks){
  removeOldAtlases()
  const identity=JSON.stringify(field),store=this.store
  // ?rebuildSpline=1 ignores a cached spline (diagnosing a faulty one).
  const rebuild=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('rebuildSpline')==='1'
  const cached=rebuild?null:await store.get(key).catch(()=>null)
  // A cached spline this code cannot read (another data version) is rebuilt.
  if(cached?.value&&JSON.stringify(cached.value.field)===identity){try{const spline=withMasks(cached.value);store.touch(key);return spline}catch{}}
  const pool=this.#pool??=workerPool()
  const value=await pool.submit({module:JOB,payload:{field,tolerance:TOLERANCE,masks},priority:'interactive'}).promise
  const bytes=TriangularSpline.transferables(value.spline).reduce((sum,buffer)=>sum+buffer.byteLength,0)+(value.masks?maskBytes(value.masks):0)
  store.put(key,{version:1,value:{field,...value},bytes}).catch(error=>console.warn('Distortion spline not cached:',error))
  return withMasks(value)
 }
}

// Masks in another format (an older cached record) are not read: the record is rebuilt.
function withMasks({spline,masks}){
 if(masks&&(masks.format!==MASK_FORMAT||!(masks.data instanceof Uint8Array)||!(masks.index instanceof Uint32Array)||!(masks.tiles instanceof Float64Array)))throw Error('Precomputed masks in another format')
 const out=TriangularSpline.fromData(spline);out.masks=masks??null;return out
}
const maskBytes=masks=>masks.tiles.byteLength+masks.index.byteLength+masks.data.byteLength

// Frees the older cache's localStorage space (up to a few MB per projection pair).
let oldAtlasesRemoved=false
function removeOldAtlases(){
 if(oldAtlasesRemoved)return
 oldAtlasesRemoved=true
 try{for(let i=localStorage.length-1;i>=0;i--){const key=localStorage.key(i);if(key?.startsWith(OLD_PREFIX))localStorage.removeItem(key)}}catch{}
}
