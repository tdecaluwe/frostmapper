// Pool job (src/workers/pool.js): the distortion spline of a projection pair
// (TriangularSpline of a DistortionField in target coordinates, spline/),
// built on this worker from the field's data and returned as typed arrays,
// transferred to the page.
import {get,PROJECTION_STRINGS} from '../projections/worker-index.js?v=tags-aligned-v1'
import {getTransform} from 'https://esm.sh/ol@10.6.1/proj.js'
import {DistortionField} from '../../../geo/distortion_field.js'
import {distortionSplineField} from '../../../geo/distortion_spline_field.js'
import {TriangularSpline} from '../../../spline/index.js'

export async function run({field,tolerance}){
 const distortion=DistortionField.fromData(field,{projection:get,transforms:getTransform,definitions:PROJECTION_STRINGS})
 if(!distortion)throw Error('Unreadable distortion field data')
 const start=performance.now()
 const data=TriangularSpline.build(distortionSplineField(distortion),{tolerance}).toData()
 data.buildMs=performance.now()-start
 return {result:{spline:data},transfer:TriangularSpline.transferables(data)}
}
