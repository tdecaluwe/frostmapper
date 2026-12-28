import {computeRoutingField} from './routing-terrain.js?v=route-source-decode-v1'
import {slopeFieldSteps} from '../terrain/slope.js?v=route-window-cover-v1'

export const protocol = 1

export async function run({input, z, y, blocks}, ctx) {
 let deadline = performance.now() + 12
 const pause = async () => {
  if (performance.now() < deadline) return
  await ctx.yield()
  deadline = performance.now() + 12
 }
 let result
 if (blocks) result = await computeRoutingField(input, z, y, blocks, pause)
 else {
  const work = slopeFieldSteps(input, z, y)
  let step = work.next()
  while (!step.done) {
   await pause()
   step = work.next()
  }
  result = step.value
 }
 return {result, transfer: [result.heights.buffer, result.grades.buffer]}
}
