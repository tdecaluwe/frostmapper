import {distanceCost, doublingGrade, steepnessSurcharge} from './cost.js?v=terrain-routing-v1'
import {directLeg} from './routing.js?v=terrain-routing-v1'

const LOOK_AHEAD = 16
const MAX_TRACE_STEPS = 256
const SHORTCUT_SAMPLE_BUDGET = 150_000

export function refineLeg(path, field, corridor, weights) {
 if (path.length <= 2) return path
 const {sample, traceSpacing, heights} = field
 const terrainThreshold = doublingGrade(weights.terrain)
 const travelCost = distanceCost(weights)

 // Use the same waypoint elevation profile as the grid search for Traverse.
 const progress = weights.traverse ? new Map(corridor.nodes.map((point, i) =>
  [point, Math.floor(i / corridor.rows) / (corridor.columns - 1)])) : null
 const startHeight = heights[corridor.start], finishHeight = heights[corridor.end]
 const reference = point => startHeight + progress.get(point) * (finishHeight - startHeight)
 const ends = path.map(sample)
 let shortcutSamples = 0

 const score = (i, j) => {
  const a = path[i], b = path[j]
  const {length, at} = directLeg(a, b, 1)
  if (!length) return null
  const count = Math.ceil(length / traceSpacing)
  if (count > MAX_TRACE_STEPS) return null
  if (j > i + 1) {
   if (shortcutSamples + count > SHORTCUT_SAMPLE_BUDGET) return null
   shortcutSamples += count
  }
  const step = length / count
  const start = progress ? reference(a) : 0, end = progress ? reference(b) : 0
  const terrainPenalty = grade => weights.terrain ? steepnessSurcharge(grade, terrainThreshold) : 0
  const penaltyAt = (result, t) => weights.traverse
   ? Math.abs(result.height - (start + (end - start) * t))
   : terrainPenalty(result.grade)

  let last = ends[i], cost = 0
  if (!last) return null
  let lastPenalty = penaltyAt(last, 0)
  for (let n = 1; n <= count; n++) {
   const t = n / count
   const next = n === count ? ends[j] : sample(at(t))
   if (!next) return null
   const nextPenalty = penaltyAt(next, t)
   const mean = (lastPenalty + nextPenalty) / 2
   cost += weights.traverse ? step * mean : travelCost(step, Math.abs(next.height - last.height), mean)
   last = next
   lastPenalty = nextPenalty
  }
  return Number.isFinite(cost) ? {cost, length} : null
 }

 // The original route is always an option. The shortest subsequence under
 // the same sampled cost can keep switchbacks and skip grid-induced corners.
 const costs = new Float64Array(path.length).fill(Infinity)
 const lengths = new Float64Array(path.length).fill(Infinity)
 const previous = new Int32Array(path.length).fill(-1)
 costs[0] = lengths[0] = 0
 for (let i = 0; i < path.length - 1; i++) {
  if (!Number.isFinite(costs[i])) continue
  const last = Math.min(path.length - 1, i + LOOK_AHEAD)
  if (i === 0 && last < path.length - 1) relax(i, path.length - 1)
  for (let j = i + 1; j <= last; j++) relax(i, j)
 }
 function relax(i, j) {
  const segment = score(i, j)
  if (!segment) return
  const cost = costs[i] + segment.cost, length = lengths[i] + segment.length
  const tolerance = 1e-9 * Math.max(1, cost)
  if (cost > costs[j] + tolerance ||
      (Math.abs(cost - costs[j]) <= tolerance && length >= lengths[j] - 1e-7)) return
  costs[j] = cost
  lengths[j] = length
  previous[j] = i
 }

 const last = path.length - 1
 // A gap in the high-density samples leaves the existing route available.
 if (previous[last] < 0) return path
 const refined = []
 for (let i = last; i >= 0; i = previous[i]) refined.push(path[i])
 refined.reverse()
 // Draw longer geodesic segments faithfully even in curved map projections.
 return refined.flatMap((point, i) => {
  if (!i) return [point]
  const a = refined[i - 1]
  const steps = Math.max(1, Math.ceil(directLeg(a, point, 1).length / 1000))
  return directLeg(a, point, steps).points.slice(1)
 })
}
