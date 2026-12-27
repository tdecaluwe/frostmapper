import {distanceCost, doublingGrade, steepnessSurcharge} from './cost.js?v=presets-v2'
import {corridorProgress, directLeg, groundDistance} from './routing.js?v=routing-bounds-v1'

const MAX_TRACE_STEPS = 1024

// Samples along the straight segment a–b at fraction t: in the field's
// pixels where it offers them (route-job.js), else along the geodesic.
function pixelSegment(field, a, b) {
 const [ax, ay] = a, [bx, by] = b
 const width = field.pixelWidth
 const x = bx - ax > width / 2 ? bx - width : ax - bx > width / 2 ? bx + width : bx
 return {
  bounds: () => field.segmentBounds?.(ax, ay, x, by),
  sample: t => field.samplePixel(ax + (x - ax) * t, ay + (by - ay) * t),
 }
}

export function makeEdgeScorer(corridor, field, weights) {
 const {traceSpacing, heights, grades} = field
 const fast = Boolean(field.samplePixel)
 const pixels = fast ? corridor.nodes.map(field.toPixel) : null
 const terrainThreshold = doublingGrade(weights.terrain)
 const travelCost = distanceCost(weights)
 const startHeight = heights[corridor.start], finishHeight = heights[corridor.end]
 const reference = index => startHeight + corridorProgress(corridor, index) * (finishHeight - startHeight)
 const terrainPenalty = grade => weights.terrain ? steepnessSurcharge(grade, terrainThreshold) : 0
 const penaltyAt = (height, grade, reference) => weights.traverse
  ? Math.abs(height - reference)
  : terrainPenalty(grade)

 return (i, j, reserve = () => true, limit = Infinity) => {
  const a = corridor.nodes[i], b = corridor.nodes[j]
  const length = fast ? groundDistance(a, b) : directLeg(a, b, 1).length
  if (!length) return null
  const count = Math.ceil(length / traceSpacing)
  if (count > MAX_TRACE_STEPS || !reserve(count)) return null
  const step = length / count
  const segment = fast ? pixelSegment(field, pixels[i], pixels[j]) : null
  if (segment && !weights.traverse) {
   const bounds = segment.bounds()
   if (bounds) {
    const grade = bounds.minimumGrade
    const penalty = terrainPenalty(grade)
    const change = Math.abs(heights[j] - heights[i])
    // Discard only strict losers. Leave a margin for interpolation and sum roundoff.
    const optimistic = (length + weights.elevation * change) * (1 + penalty)
    if (optimistic > limit + 1e-9 * optimistic) return null
    if (Number.isFinite(bounds.uniformGrade)) return {cost: travelCost(length, 0, terrainPenalty(bounds.uniformGrade)), length}
   }
  }
  const at = fast ? null : directLeg(a, b, 1).at
  const between = segment?.sample ?? (t => field.sample(at(t)))
  const start = weights.traverse ? reference(i) : 0, end = weights.traverse ? reference(j) : 0
  let lastHeight = heights[i], cost = 0
  let lastPenalty = penaltyAt(lastHeight, grades[i], start)
  for (let n = 1; n <= count; n++) {
   const t = n / count
   const next = n === count ? {height: heights[j], grade: grades[j]} : between(t)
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

// Score straight segments between any two points (not only grid nodes), as
// makeEdgeScorer. Traverse references follow the point's progress along
// the corridor's axis.
export function makeSegmentScorer(corridor, field, weights) {
 const {traceSpacing} = field, fast = Boolean(field.samplePixel)
 const terrainThreshold = doublingGrade(weights.terrain)
 const travelCost = distanceCost(weights)
 const origin = corridor.nodes[corridor.start], finish = corridor.nodes[corridor.end]
 const startHeight = field.heights[corridor.start], finishHeight = field.heights[corridor.end]
 const scale = Math.cos(origin[1] * Math.PI / 180)
 const axis = [(finish[0] - origin[0]) * scale, finish[1] - origin[1]], axisLength = axis[0] ** 2 + axis[1] ** 2
 const progress = ([lon, lat]) => axisLength
  ? Math.max(0, Math.min(1, ((lon - origin[0]) * scale * axis[0] + (lat - origin[1]) * axis[1]) / axisLength)) : 0
 const penaltyAt = (value, t) => weights.traverse
  ? Math.abs(value.height - (startHeight + t * (finishHeight - startHeight)))
  : weights.terrain ? steepnessSurcharge(value.grade, terrainThreshold) : 0
 let samples = 0
 const score = (a, b) => {
  const length = fast ? groundDistance(a, b) : directLeg(a, b, 1).length
  if (!length) return {cost: 0, length: 0}
  const count = Math.ceil(length / traceSpacing)
  if (count > MAX_TRACE_STEPS * 8) return null
  samples += count + 1
  const segment = fast ? pixelSegment(field, field.toPixel(a), field.toPixel(b)) : null
  const uniformGrade = weights.traverse ? NaN : segment?.bounds()?.uniformGrade
  if (Number.isFinite(uniformGrade)) {
   const penalty = weights.terrain ? steepnessSurcharge(uniformGrade, terrainThreshold) : 0
   return {cost: travelCost(length, 0, penalty), length}
  }
  const at = fast ? null : directLeg(a, b, 1).at
  const along = segment?.sample ?? (t => field.sample(at(t)))
  const step = length / count, ta = progress(a), tb = progress(b)
  let last = along(0)
  if (!last) return null
  let lastPenalty = penaltyAt(last, ta), cost = 0
  for (let n = 1; n <= count; n++) {
   const t = n / count, next = along(t)
   if (!next) return null
   const nextPenalty = penaltyAt(next, ta + (tb - ta) * t)
   const mean = (lastPenalty + nextPenalty) / 2
   cost += weights.traverse ? step * mean : travelCost(step, Math.abs(next.height - last.height), mean)
   last = next
   lastPenalty = nextPenalty
  }
  return Number.isFinite(cost) ? {cost, length} : null
 }
 score.samples = () => samples
 return score
}

const SAMPLE_BUDGET = 4_000_000
const RELAX_ITERATIONS = 30
const STRAIGHT = 0.05 // metres: a point this close to its neighbours' line is dropped
const SMOOTHING_ALLOWANCE = 0.01 // smoothing may raise the leg's cost by at most 1%

// Two passes over the grid path:
// 1. Coarse: string pulling. From each anchor, the farthest later point the
//    straight line reaches no dearer than the path (doubling, then halving,
//    the jump), which removes the grid's 45° staircase.
//    Never dearer than the grid path.
// 2. Fine: smoothing. Points every few metres move halfway to the midpoint
//    of their neighbours, rounding corners into curves and ironing out small
//    zigzags; a move may raise the cost while the leg stays within
//    SMOOTHING_ALLOWANCE of its cost after string pulling. Then points on
//    straight stretches are dropped.
export function refineLeg(path, field, corridor, weights) {
 if (path.length <= 2) return path
 const score = makeSegmentScorer(corridor, field, weights)
 const pulled = pullString(path, score)
 const smooth = relax(pulled, score, Math.max(2 * field.traceSpacing, Math.min(corridor.spacing ?? 10, 10)))
 // Draw longer geodesic segments faithfully even in curved map projections.
 return smooth.flatMap((point, i) => {
  if (!i) return [point]
  const a = smooth[i - 1]
  const steps = Math.max(1, Math.ceil(directLeg(a, point, 1).length / 1000))
  return directLeg(a, point, steps).points.slice(1)
 })
}

function pullString(path, score) {
 // Cost of the path itself from its start, edge by edge.
 const prefix = new Float64Array(path.length)
 for (let i = 1; i < path.length; i++) {
  const edge = score(path[i - 1], path[i])
  if (!edge) return path // A gap in the elevation samples: keep the grid path.
  prefix[i] = prefix[i - 1] + edge.cost
 }
 const last = path.length - 1
 const reaches = (i, j) => {
  if (j === i + 1) return true
  if (score.samples() > SAMPLE_BUDGET) return false
  const segment = score(path[i], path[j])
  return segment !== null && segment.cost <= prefix[j] - prefix[i] + 1e-9 * Math.max(1, prefix[j])
 }
 const result = [path[0]]
 for (let i = 0; i < last;) {
  let j
  if (reaches(i, last)) j = last
  else {
   let good = i + 1, step = 1
   while (good + step <= last && reaches(i, good + step)) { good += step; step *= 2 }
   let bad = Math.min(last, good + step)
   while (bad - good > 1) {
    const middle = (good + bad) >> 1
    if (reaches(i, middle)) good = middle
    else bad = middle
   }
   j = good
  }
  result.push(path[j])
  i = j
 }
 return result
}

function relax(path, score, spacing) {
 // Points at most `spacing` apart, keeping every vertex.
 const points = [path[0]]
 for (let i = 1; i < path.length; i++) {
  const {length, at} = directLeg(path[i - 1], path[i], 1)
  const steps = Math.max(1, Math.ceil(length / spacing))
  for (let k = 1; k < steps; k++) points.push(at(k / steps))
  points.push(path[i])
 }
 if (points.length <= 2) return points
 const costs = new Float64Array(points.length - 1)
 for (let i = 0; i + 1 < points.length; i++) {
  const edge = score(points[i], points[i + 1])
  if (!edge) return path
  costs[i] = edge.cost
 }
 let total = costs.reduce((a, b) => a + b, 0)
 const ceiling = total * (1 + SMOOTHING_ALLOWANCE)
 for (let iteration = 0; iteration < RELAX_ITERATIONS && score.samples() < SAMPLE_BUDGET; iteration++) {
  let moved = 0
  // Alternate odd and even points so each move sees settled neighbours.
  for (const parity of [1, 2]) {
   for (let i = parity; i < points.length - 1; i += 2) {
    const a = points[i - 1], p = points[i], b = points[i + 1]
    const candidate = [p[0] + ((a[0] + b[0]) / 2 - p[0]) / 2, p[1] + ((a[1] + b[1]) / 2 - p[1]) / 2]
    const shift = directLeg(p, candidate, 1).length
    if (shift < 0.01) continue
    const before = score(a, candidate), after = before && score(candidate, b)
    if (!after) continue
    const old = costs[i - 1] + costs[i]
    const change = before.cost + after.cost - old
    if (change > 1e-9 * Math.max(1, old) && total + change > ceiling) continue
    total += change
    points[i] = candidate
    costs[i - 1] = before.cost
    costs[i] = after.cost
    moved = Math.max(moved, shift)
   }
  }
  if (moved < 0.05) break
 }
 // Drop points on straight stretches.
 const kept = [points[0]]
 for (let i = 1; i < points.length - 1; i++) {
  const a = kept.at(-1), p = points[i], b = points[i + 1]
  if (offLine(a, p, b) > STRAIGHT) kept.push(p)
 }
 kept.push(points.at(-1))
 return kept
}

// Distance in metres from p to the line a–b (local plane).
function offLine(a, p, b) {
 const scale = Math.cos(p[1] * Math.PI / 180) * 111320, metres = q => [(q[0] - a[0]) * scale, (q[1] - a[1]) * 110540]
 const [bx, by] = metres(b), [px, py] = metres(p), length = Math.hypot(bx, by)
 return length ? Math.abs(bx * py - by * px) / length : Math.hypot(px, py)
}
