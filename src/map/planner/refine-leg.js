import {distanceCost, doublingGrade, steepnessSurcharge} from './cost.js?v=terrain-routing-v1'
import {corridorProgress, directLeg} from './routing.js?v=terrain-routing-v2'

const LOOK_AHEAD = 16
const MAX_TRACE_STEPS = 1024
const SHORTCUT_SAMPLE_BUDGET = 150_000

export function makeEdgeScorer(corridor, field, weights) {
 const {sample, traceSpacing, heights, grades} = field
 const terrainThreshold = doublingGrade(weights.terrain)
 const travelCost = distanceCost(weights)
 const startHeight = heights[corridor.start], finishHeight = heights[corridor.end]
 const reference = index => startHeight + corridorProgress(corridor, index) * (finishHeight - startHeight)
 const terrainPenalty = grade => weights.terrain ? steepnessSurcharge(grade, terrainThreshold) : 0
 const penaltyAt = (height, grade, reference) => weights.traverse
  ? Math.abs(height - reference)
  : terrainPenalty(grade)

 return (i, j, reserve = () => true) => {
  const a = corridor.nodes[i], b = corridor.nodes[j]
  const {length, at} = directLeg(a, b, 1)
  if (!length) return null
  const count = Math.ceil(length / traceSpacing)
  if (count > MAX_TRACE_STEPS || !reserve(count)) return null
  const step = length / count
  const start = weights.traverse ? reference(i) : 0, end = weights.traverse ? reference(j) : 0
  let lastHeight = heights[i], cost = 0
  let lastPenalty = penaltyAt(lastHeight, grades[i], start)
  for (let n = 1; n <= count; n++) {
   const t = n / count
   const next = n === count ? {height: heights[j], grade: grades[j]} : sample(at(t))
   if (!next) return null
   const nextPenalty = penaltyAt(next.height, next.grade, start + (end - start) * t)
   const mean = (lastPenalty + nextPenalty) / 2
   cost += weights.traverse ? step * mean : travelCost(step, Math.abs(next.height - lastHeight), mean)
   lastHeight = next.height
   lastPenalty = nextPenalty
  }
  return Number.isFinite(cost) ? {cost, length} : null
 }
}

export function refineLeg(path, field, corridor, weights) {
 if (path.length <= 2) return path
 const indices = new Map(corridor.nodes.map((point, i) => [point, i]))
 const pathIndices = path.map(point => indices.get(point))
 const score = makeEdgeScorer(corridor, field, weights)
 let shortcutSamples = 0
 const reserveShortcut = count => {
  if (shortcutSamples + count > SHORTCUT_SAMPLE_BUDGET) return false
  shortcutSamples += count
  return true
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
  const segment = score(pathIndices[i], pathIndices[j], j > i + 1 ? reserveShortcut : undefined)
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
