import {computeRoutingField} from './routing-terrain.js?v=route-compulsory-cut-window-stage-cost-current-release-v1'
import {slopeFieldSteps} from '../terrain/slope.js?v=route-normal-rolling64default-v1'

export const protocol = 2

export async function run({input, z, y, blocks, packed}, ctx) {
 let deadline = performance.now() + 12
 const pause = async () => {
  if (performance.now() < deadline) return
  await ctx.yield()
  deadline = performance.now() + 12
 }
 let result
 if (blocks) result = await computeRoutingField(input, z, y, blocks, pause, packed)
 else {
  const work = slopeFieldSteps(input, z, y)
  let step = work.next()
  while (!step.done) {
   await pause()
   step = work.next()
  }
  result = step.value
 }
 const transfer = [result.heights.buffer, result.grades.buffer]
 if (result.blockOffsets) transfer.push(result.blockOffsets.buffer)
 return {result, transfer}
}
