import {computeRoutingField} from './routing-terrain.js?v=route-compulsory-cut-window-stage-cost-current-release-v1'

import {slopeField} from '../terrain/slope.js?v=route-normal-rolling64default-v1'

self.onmessage = async ({data: {id, input, z, y, blocks}}) => {
 try {
  const output = blocks ? await computeRoutingField(input, z, y, blocks) : slopeField(input, z, y)
  self.postMessage({id, output}, [output.heights.buffer, output.grades.buffer])
 } catch {
  self.postMessage({id, output: null})
 }
}
