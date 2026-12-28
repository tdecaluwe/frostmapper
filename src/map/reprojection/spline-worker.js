// Entry of a remote spline's dedicated worker (remote-spline.js): one per
// projection pair, holding its distortion spline (spline-host.js). Workers
// get no import map: OpenLayers comes from its pinned URL.
import {IndexedDBStore} from '../../tiles/stores.js?v=terrain-cache-reads-v1'
import {SplineHost} from './spline-host.js?v=band-floor-v1'

const host=new SplineHost({
 post:(message,transfer=[])=>self.postMessage(message,transfer),
 store:location=>new IndexedDBStore(location),
 // Only to build a spline (a warm start reads it).
 projections:async()=>{
  const [{get,PROJECTION_STRINGS},{getTransform}]=await Promise.all([import('../projections/worker-index.js?v=tags-aligned-v1'),import('https://esm.sh/ol@10.6.1/proj.js')])
  return {projection:get,transforms:getTransform,definitions:PROJECTION_STRINGS}
 }
})
self.addEventListener('message',event=>{
 const message=event.data
 // The modules this worker loaded, for the offline cache (the page's own
 // resource timing does not list a worker's imports).
 if(message.type==='resources'){self.postMessage({type:'resources',id:message.id,data:[self.location.href,...performance.getEntriesByType('resource').map(entry=>entry.name)]});return}
 host.receive(message)
})
