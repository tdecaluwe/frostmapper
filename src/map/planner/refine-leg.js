import {distanceCost, doublingGrade, steepnessSurcharge} from './cost.js?v=route-scorer-combined-v1'
import {corridorProgress, directLeg, groundDistance} from './routing.js?v=route-scorer-combined-v1'

const MAX_TRACE_STEPS = 1024
const wrap = lon => ((lon + 540) % 360) - 180

// Samples along the straight segment a–b at fraction t: in the field's
// pixels where it offers them (route-job.js), else along the geodesic.
function segmentSampler(field, a, b, pixels, sample, block) {
 if (field.samplePixel) {
  const [[ax, ay], [bx, by]] = pixels ?? [field.toPixel(a), field.toPixel(b)]
  const width = field.pixelWidth
  let dx = bx - ax
  if (dx > width / 2) dx -= width
  if (dx < -width / 2) dx += width
  const dy=by-ay
  if(field.prepareSegmentBlock?.(ax,ay,dx,dy,block))
   return t=>field.sampleSegmentBlock(ax+dx*t,ay+dy*t,block,sample)
  return t => field.samplePixel(ax + dx * t, ay + dy * t, sample)
 }
 const {at} = directLeg(a, b, 1)
 return t => field.sample(at(t))
}

export function makeEdgeScorer(corridor, field, weights) {
 const {traceSpacing, heights, grades} = field
 const fast = Boolean(field.samplePixel)
 const pixels = fast ? corridor.nodes.map(field.toPixel) : null
 // The pixel sampler can reuse its result within one synchronous score.
 const sample = {}, block = {}
 const terrainThreshold = doublingGrade(weights.terrain)
 const travelCost = distanceCost(weights)
 const boundedCost = field.boundedHeights && weights.track === 0
  ? distanceCost(weights, true) : travelCost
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
  const exceeds = cost => cost > limit && cost - limit > 1e-12 * cost
  if (!weights.traverse && exceeds(length + weights.elevation * Math.abs(heights[i] - heights[j]))) return null
  const count = Math.ceil(length / traceSpacing)
  if (count > MAX_TRACE_STEPS || !reserve(count)) return null
  const step = length / count
  // The change between two finite interpolated Float32 heights is below
  // 2^130. At this step length, multiplying by 100 and dividing is finite.
  const stepCost = step >= 2 ** -800 ? boundedCost : travelCost
  const between = count > 1 ? segmentSampler(field, a, b, pixels && [pixels[i], pixels[j]], sample, block) : null
  const start = weights.traverse ? reference(i) : 0, end = weights.traverse ? reference(j) : 0
  let lastHeight = heights[i], cost = 0
  let lastPenalty = penaltyAt(lastHeight, grades[i], start)
  for (let n = 1; n <= count; n++) {
   const t = n / count
   const next = n === count ? {height: heights[j], grade: grades[j]} : between(t)
   if (!next) return null
   const nextPenalty = penaltyAt(next.height, next.grade, start + (end - start) * t)
   const mean = (lastPenalty + nextPenalty) / 2
   cost += weights.traverse ? step * mean : stepCost(step, Math.abs(next.height - lastHeight), mean)
   if (exceeds(cost)) return null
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
 // The pixel sampler can reuse its result within one synchronous score.
 const sample = {}, block = {}
 const terrainThreshold = doublingGrade(weights.terrain)
 const travelCost = distanceCost(weights)
 const boundedCost = field.boundedHeights && weights.track === 0
  ? distanceCost(weights, true) : travelCost
 const origin = corridor.nodes[corridor.start], finish = corridor.nodes[corridor.end]
 const startHeight = field.heights[corridor.start], finishHeight = field.heights[corridor.end]
 const scale = Math.cos(origin[1] * Math.PI / 180)
 const axis = [wrap(finish[0] - origin[0]) * scale, finish[1] - origin[1]], axisLength = axis[0] ** 2 + axis[1] ** 2
 const progress = ([lon, lat]) => axisLength
  ? Math.max(0, Math.min(1, (wrap(lon - origin[0]) * scale * axis[0] + (lat - origin[1]) * axis[1]) / axisLength)) : 0
 const penaltyAt = (value, t) => weights.traverse
  ? Math.abs(value.height - (startHeight + t * (finishHeight - startHeight)))
  : weights.terrain ? steepnessSurcharge(value.grade, terrainThreshold) : 0
 let samples = 0
 const score = (a,b,limit=Infinity) => {
  const length = fast ? groundDistance(a, b) : directLeg(a, b, 1).length
  if (!length) return {cost: 0, length: 0}
  const count = Math.ceil(length / traceSpacing)
  if (count > MAX_TRACE_STEPS * 8) return null
  samples += count + 1
  const step = length / count
  // The change between two finite interpolated Float32 heights is below
  // 2^130. At this step length, multiplying by 100 and dividing is finite.
  const stepCost = step >= 2 ** -800 ? boundedCost : travelCost
  const ta = weights.traverse ? progress(a) : 0, tb = weights.traverse ? progress(b) : 0
  const along = segmentSampler(field, a, b, null, sample, block)
  // All additions are nonnegative for the supported cost functions. A
  // partial sum strictly above the original ceiling cannot pass reaches().
  const bounded=field.sparseShortcut&&Number.isFinite(limit)&&
   (weights.traverse||Number.isFinite(weights.elevation)&&weights.elevation>=0)
  const last = along(0)
  if (!last) return null
  let lastPenalty = penaltyAt(last, ta), lastHeight = last.height, cost = 0
  for (let n = 1; n <= count; n++) {
   if(bounded&&cost>limit)return null
   const t = n / count, next = along(t)
   if (!next) return null
   const nextPenalty = penaltyAt(next, ta + (tb - ta) * t)
   const mean = (lastPenalty + nextPenalty) / 2
   cost += weights.traverse ? step * mean : stepCost(step, Math.abs(next.height - lastHeight), mean)
   lastHeight = next.height
   lastPenalty = nextPenalty
  }
  return Number.isFinite(cost) ? {cost, length} : null
 }
 score.reset = value => {samples=value}
 score.samples = () => samples
 return score
}

const SAMPLE_BUDGET = 4_000_000
const RELAX_ITERATIONS = 30
const DEFER_RELAX_MISSING_TILES = 4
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
 return refine(path, field, corridor, weights, () => false).next().value
}

export async function refineLegInWorker(path, field, corridor, weights, pause, cancelled, deferRelaxation=false) {
 let deadline = performance.now() + 12
 const run=field.resumePixels?refineWithCoverage:refine
 const work = run(path, field, corridor, weights, () => pause && performance.now() >= deadline, deferRelaxation)
 for (let step = work.next(); ; step = work.next()) {
  if (step.done) return step.value
  if(step.value)await step.value
  else await pause()
  if (cancelled()) return null
  deadline = performance.now() + 12
 }
}

function* refine(path, field, corridor, weights, checkpoint, deferRelaxation=false) {
 if (path.length <= 2) return path
 const score = makeSegmentScorer(corridor, field, weights)
 const pulled = yield* pullString(path, score, checkpoint)
 // A trial already missing several tiles cannot provide the final path.
 // Leave the misses for the caller's existing recovery pass.
 if(deferRelaxation && field.missedTiles>=DEFER_RELAX_MISSING_TILES)return null
 const smooth = yield* relax(pulled, score, Math.max(2 * field.traceSpacing, Math.min(corridor.spacing ?? 10, 10)), checkpoint)
 // Draw longer geodesic segments faithfully even in curved map projections.
 return smooth.flatMap((point, i) => {
  if (!i) return [point]
  const a = smooth[i - 1]
  const steps = Math.max(1, Math.ceil(directLeg(a, point, 1).length / 1000))
  return directLeg(a, point, steps).points.slice(1)
 })
}

function* pullString(path, score, checkpoint) {
 // Cost of the path itself from its start, edge by edge.
 const prefix = new Float64Array(path.length)
 for (let i = 1; i < path.length; i++) {
  if (checkpoint()) yield
  const edge = score(path[i - 1], path[i])
  if (!edge) return path // A gap in the elevation samples: keep the grid path.
  prefix[i] = prefix[i - 1] + edge.cost
 }
 const last = path.length - 1
 const reaches = (i, j) => {
  if (j === i + 1) return true
  if (score.samples() > SAMPLE_BUDGET) return false
  const limit=prefix[j]-prefix[i]+1e-9*Math.max(1,prefix[j])
  const segment = score(path[i], path[j],limit)
  return segment !== null && segment.cost <= limit
 }
 const result = [path[0]]
 for (let i = 0; i < last;) {
  if (checkpoint()) yield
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

function* relax(path, score, spacing, checkpoint, beforeRelax) {
 // Points at most `spacing` apart, keeping every vertex.
 const points = [path[0]]
 for (let i = 1; i < path.length; i++) {
  if (checkpoint()) yield
  const {length, at} = directLeg(path[i - 1], path[i], 1)
  const steps = Math.max(1, Math.ceil(length / spacing))
  for (let k = 1; k < steps; k++) points.push(at(k / steps))
  points.push(path[i])
 }
 if(beforeRelax)yield beforeRelax(points)
 if (points.length <= 2) return points
 const costs = new Float64Array(points.length - 1)
 for (let i = 0; i + 1 < points.length; i++) {
  if (checkpoint()) yield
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
    if (checkpoint()) yield
    const a = points[i - 1], p = points[i], b = points[i + 1]
    const candidate = [wrap(p[0] + (wrap(a[0] - p[0]) + wrap(b[0] - p[0])) / 4), p[1] + ((a[1] + b[1]) / 2 - p[1]) / 2]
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

function* refineWithCoverage(path, field, corridor, weights, checkpoint) {
 if (path.length <= 2) return path
 const scorer=makeSegmentScorer(corridor,field,weights)
 function score(a,b){
  const reserved=scorer.samples()
  try{return scorer(a,b)}
  catch(error){
   const reply=field.resumePixels(error,a,b)
   if(!reply)throw error
   if(reply.blocked)return null
   scorer.reset(reserved)
   return reply
  }
 }
 score.samples=scorer.samples
 const pulled = yield* pullStringSparse(path, score, checkpoint)
 const spacing=Math.max(2*field.traceSpacing,Math.min(corridor.spacing??10,10))
 const budget=scorer.samples()
 let smooth
 try{
  smooth=yield* relax(pulled,scorer,spacing,checkpoint,field.beforeRelax)
 }catch(error){
  if(!field.isDeferred(error))throw error
  scorer.reset(budget)
  yield field.restoreFinalBounds()
  smooth=yield* relax(pulled,scorer,spacing,checkpoint)
 }
 // Draw longer geodesic segments faithfully even in curved map projections.
 return smooth.flatMap((point, i) => {
  if (!i) return [point]
  const a = smooth[i - 1]
  const steps = Math.max(1, Math.ceil(directLeg(a, point, 1).length / 1000))
  return directLeg(a, point, steps).points.slice(1)
 })
}

function* pullStringSparse(path, score, checkpoint) {
 // Cost of the path itself from its start, edge by edge.
 const prefix = new Float64Array(path.length)
 for (let i = 1; i < path.length; i++) {
  if (checkpoint()) yield
  let edge = score(path[i - 1], path[i])
  while(edge?.pending){yield edge.pending; edge=score(path[i - 1], path[i])}
  if (!edge) return path // A gap in the elevation samples: keep the grid path.
  prefix[i] = prefix[i - 1] + edge.cost
 }
 const last = path.length - 1
 const reaches = function* (i, j) {
  if (j === i + 1) return true
  if (score.samples() > SAMPLE_BUDGET) return false
  let segment = score(path[i], path[j])
  while(segment?.pending){yield segment.pending; segment=score(path[i], path[j])}
  return segment !== null && segment.cost <= prefix[j] - prefix[i] + 1e-9 * Math.max(1, prefix[j])
 }
 const result = [path[0]]
 for (let i = 0; i < last;) {
  if (checkpoint()) yield
  let j
  if (yield* reaches(i, last)) j = last
  else {
   let good = i + 1, step = 1
   while (good + step <= last && (yield* reaches(i, good + step))) { good += step; step *= 2 }
   let bad = Math.min(last, good + step)
   while (bad - good > 1) {
    const middle = (good + bad) >> 1
    if (yield* reaches(i, middle)) good = middle
    else bad = middle
   }
   j = good
  }
  result.push(path[j])
  i = j
 }
 return result
}

// Distance in metres from p to the line a–b (local plane).
function offLine(a, p, b) {
 const scale = Math.cos(p[1] * Math.PI / 180) * 111320, metres = q => [wrap(q[0] - a[0]) * scale, (q[1] - a[1]) * 110540]
 const [bx, by] = metres(b), [px, py] = metres(p), length = Math.hypot(bx, by)
 return length ? Math.abs(bx * py - by * px) / length : Math.hypot(px, py)
}
