// Distortion splines of projection pairs (TriangularSpline of a DistortionField,
// spline/), each held by its own worker (remote-spline.js): the worker reads it
// from IndexedDB, where later visits find it at once, or builds it and stores
// it (spline-host.js), and plans band masks with it; the page gets a
// RemoteSpline. A cached spline is used only if it was built of exactly this
// field (projections and their definitions) at this tolerance.
import {get,getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../projections/index.js?v=arctic-imagery-v1'
import {registerStorageOwner} from '../storage/layers.js?v=spline-v2'
import {precacheFiles} from '../../offline/register.js?v=offline-check-v1'
import {DistortionField} from '../../../geo/distortion_field.js'
import {RemoteSpline} from './remote-spline.js?v=band-worker-v2'

const WORKER=new URL('./spline-worker.js?v=terrain-cache-reads-v1',import.meta.url)
const STORE={database:'frostmapper-reprojection',store:'splines',maximum:8}
// The cache's revision: a change rebuilds every cached spline (and drops every cached tile).
const CACHE_PREFIX='distortion-spline:v22'
// Plans of the expensive blocks of tiles (spline-host.js, band-lattice.js), in the splines' store under
// their own prefix (with the splines' revision), the dearest to plan kept.
const TILES={...STORE,prefix:`band-tile:v5:${CACHE_PREFIX}`,maximum:Infinity}
// listed in the cached-data overview (the splines' store holds both)
registerStorageOwner({id:'distortion-splines',label:'Distortion splines',stores:[{database:STORE.database,store:STORE.store}]})
// The localStorage keys of an older cache (contour atlases), removed on first use.
const OLD_PREFIX='frostmapper:contour-atlas:'
const TOLERANCE=.003

export class SplinePreparer{
 pending=new Map()
 #createWorker

 /** @param {Object} options createWorker(): a worker running spline-worker.js (tests run spline-host.js in process). */
 constructor({createWorker=()=>new Worker(WORKER,{type:'module'})}={}){this.#createWorker=createWorker}

 /** The spline of a projection pair (a RemoteSpline in `coordinate`'s plane), once its worker holds it. */
 prepare(targetCode,sourceCode,coordinate='target'){
  const source=sourceCode===DistortionField.GROUND?DistortionField.GROUND:get(sourceCode)
  let fieldData
  try{fieldData=new DistortionField(get(targetCode),source,{coordinate,transforms:getTransform,definitions:PROJECTION_STRINGS}).toData()}
  catch(error){return Promise.reject(error)}
  const key=`${coordinate}:${TOLERANCE}:${fieldData.targetDefinition}:${fieldData.sourceDefinition}`
  if(this.pending.has(key))return this.pending.get(key)
  const promise=this.#load(key,fieldData).finally(()=>this.pending.delete(key))
  this.pending.set(key,promise)
  return promise
 }

 async #load(key,field){
  removeOldAtlases()
  // ?rebuildSpline=1 ignores a cached spline (diagnosing a faulty one).
  const rebuild=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('rebuildSpline')==='1'
  const spline=new RemoteSpline({worker:this.#createWorker()})
  try{await spline.init({key,field,tolerance:TOLERANCE,rebuild,store:{...STORE,prefix:CACHE_PREFIX},tiles:TILES})}
  catch(error){spline.dispose();throw error}
  // The worker's modules, so it starts offline too.
  spline.resources().then(precacheFiles,()=>{})
  return spline
 }
}

// Frees the older cache's localStorage space (up to a few MB per projection pair).
let oldAtlasesRemoved=false
function removeOldAtlases(){
 if(oldAtlasesRemoved)return
 oldAtlasesRemoved=true
 try{for(let i=localStorage.length-1;i>=0;i--){const key=localStorage.key(i);if(key?.startsWith(OLD_PREFIX))localStorage.removeItem(key)}}catch{}
}
