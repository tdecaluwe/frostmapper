// Pool job (src/workers/pool.js): the distortion spline of a projection pair
// (TriangularSpline of a DistortionField in target coordinates, spline/),
// built on this worker from the field's data, with the band masks of the
// coarsest levels of the target's tile grid at `ratio` (band-planner.js;
// each level at most the spline's own size in memory), returned as typed
// arrays, transferred to the page.
import {get,PROJECTION_STRINGS} from '../projections/worker-index.js?v=tags-aligned-v1'
import {getTransform} from 'https://esm.sh/ol@10.6.1/proj.js'
import {createForProjection} from 'https://esm.sh/ol@10.6.1/tilegrid.js'
import {DistortionField} from '../../../geo/distortion_field.js'
import {distortionSplineField} from '../../../geo/distortion_spline_field.js'
import {TriangularSpline} from '../../../spline/index.js'
import {precomputeMasks} from './band-planner.js?v=spline-v1'

export async function run({field,tolerance,masks:request}){
 const distortion=DistortionField.fromData(field,{projection:get,transforms:getTransform,definitions:PROJECTION_STRINGS})
 if(!distortion)throw Error('Unreadable distortion field data')
 let start=performance.now()
 const spline=TriangularSpline.build(distortionSplineField(distortion),{tolerance}),data=spline.toData()
 data.buildMs=performance.now()-start
 let masks=null
 if(request){start=performance.now();masks=precomputeMasks(spline,createForProjection(get(field.target)),{...request,budget:spline.bytes});masks.ms=performance.now()-start}
 return {result:{spline:data,masks},transfer:[...TriangularSpline.transferables(data),...(masks?[masks.tiles.buffer,masks.rows.buffer]:[])]}
}
