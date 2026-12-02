import {ContourVisibility} from './contour_visibility.js'
import {FieldSampler} from './field_sampler.js'
import {QuadtreeMesh} from './quadtree_mesh.js'
import {ContourGraph} from './contour_graph.js'
import {FieldCurveFitter} from './field_curve_fitter.js'
import {CubicBezier} from '../../geometry/cubic_bezier.js'
import {ContourBudgetError, ContourPassBudgetError, ContourTopologyError} from '../../errors.js'

const finite = Number.isFinite

/**
 * Contours a scalar field at fixed steps (`steps` levels per unit, between
 * minZoom and maxZoom units), within fixed memory and work budgets. Each
 * pass of the schedule refines a conforming quadtree mesh (QuadtreeMesh),
 * then extracts every level: the level's crossings of the mesh triangles
 * form a graph (ContourGraph) whose paths are fitted with cubics against
 * the field itself (FieldCurveFitter), validated by sampling, and oriented
 * with higher values on the left. Coordinates and periodicity belong to the
 * caller; the field's undefined points bound its domain.
 *
 * A pass in three steps, so levels can be extracted elsewhere (other
 * engines holding the same mesh, see meshState): beginPass refines the
 * mesh, levelResult extracts one level, finishPass publishes them in step
 * order. Components and levels that cannot be resolved within their
 * budgets are left out and counted; a pass interrupted by a pass budget
 * never replaces a previous publication.
 */
export class ContourEngine {
  /**
   * The refinement schedule: one publication per entry. Accuracy
   * multipliers are independent of the stage index.
   * @param preset 'balanced' (coarse, medium, fine), 'responsive' and 'fast'
   *   (with a preview first), 'progressive' (with visibility offsets)
   * @param preview, coarse, medium overrides of those stages
   */
  static passes({preset = 'balanced', steps = 4, preview = {}, coarse = {}, medium = {}} = {}) {
    if (!['responsive', 'fast', 'balanced', 'progressive'].includes(preset)) throw Error('Unknown contour preset')
    const passes = [
      {stage: 'coarse', minimumDepth: 4, maxDepth: 8, boundaryDepth: 5, tolerance: .3, fitToleranceMultiplier: 4, rootIterations: 28, visibilityZoomOffset: preset === 'progressive' ? 4 : 0, ...coarse},
      {stage: 'medium', minimumDepth: 5, maxDepth: 14, boundaryDepth: 7, tolerance: .1, fitToleranceMultiplier: 2, visibilityZoomOffset: preset === 'progressive' ? 2 : 0, ...medium},
      {stage: 'fine', minimumDepth: 6, maxDepth: 25, boundaryDepth: 9, tolerance: .05, fitToleranceMultiplier: 1},
    ]
    if (['responsive', 'fast'].includes(preset)) {
      passes.unshift({
        stage: 'preview', minimumDepth: 3, maxDepth: 6, boundaryDepth: 4, meshTolerance: .15, fitToleranceMultiplier: 8, rootIterations: 56, extrema: false,
        levelStride: preset === 'fast' ? steps : 1, sampleBudget: 150000, componentSampleBudget: 5000, onBudget: 'continue', ...preview,
      })
    }
    return passes
  }

  pass = 0
  complete = false
  disposed = false
  data = null
  visibilitySamples = 0
  passVisibilitySamples = 0
  #sampler
  #mesh
  #graph

  /**
   * @param sample point (in `extent` coordinates) → value; NaN outside the domain
   * @param extent, periodicX the field's plane
   * @param steps, minZoom, maxZoom (or minScale) the levels: steps per unit
   * @param tolerance accepted field error of the final stage
   * @param preset, preview, coarse, medium, passes the schedule (see passes())
   * @param visibility ContourVisibility options (project, resolutionAtZoom, worldWidth…)
   * and budgets: maxNodes, cacheSize, maxVertices, maxPathVertices,
   * rootIterations, extrema, highestZoom, maxSamplesPerPass,
   * maxSamplesPerComponent, maxOutputCurves, maxExtremumSeeds, maxLevels,
   * minPatchPixels
   */
  constructor({
    sample, extent = [0, 0, 1, 1], steps = 4, minZoom = -20, maxZoom = 20, periodicX = false,
    preset = 'balanced', preview, coarse, medium, passes = ContourEngine.passes({preset, steps, preview, coarse, medium}),
    maxNodes = 65533, cacheSize = 32768, maxVertices = 4096, rootIterations = 56, extrema = true, maxPathVertices = Math.min(2048, maxVertices),
    highestZoom = 20, tolerance = .01, maxSamplesPerPass = 4000000, maxSamplesPerComponent = 100000, maxOutputCurves = 65536,
    maxExtremumSeeds = 512, maxLevels = 4096, minScale = null, minPatchPixels = 10, visibility = {},
  } = {}) {
    if (minScale !== null) {
      if (!finite(minScale)) throw Error('Invalid minimum scale')
      minZoom = minScale
    }
    if (!finite(highestZoom) || highestZoom < 0) throw Error('Invalid highest supported zoom')
    minZoom = Math.max(minZoom, -highestZoom)
    maxZoom = Math.min(maxZoom, highestZoom)
    if (typeof sample !== 'function' || extent.length !== 4 || !extent.every(finite) || !(extent[2] > extent[0] && extent[3] > extent[1])) throw Error('Invalid field or extent')
    if (!finite(tolerance) || tolerance <= 0 || !Number.isInteger(steps) || steps < 1 || !finite(minZoom) || !finite(maxZoom) || minZoom > maxZoom) throw Error('Invalid logarithmic ladder')
    if (!Number.isInteger(maxNodes) || maxNodes < 5 || !Number.isInteger(maxVertices) || maxVertices < 16 || !Number.isInteger(cacheSize) || cacheSize < 16 || (cacheSize & (cacheSize - 1))) throw Error('Invalid workspace capacity')
    if (!Number.isInteger(rootIterations) || rootIterations < 0 || rootIterations > 64 || !passes.length || passes.some(p => !Number.isInteger(p.maxDepth) || p.maxDepth < 1 || p.maxDepth > 25
      || !Number.isInteger(p.minimumDepth) || p.minimumDepth < 0 || p.minimumDepth > p.maxDepth || !Number.isInteger(p.boundaryDepth) || p.boundaryDepth < 0 || p.boundaryDepth > p.maxDepth
      || !((p.tolerance ?? (p.toleranceMultiplier ?? 1)) > 0) || !finite(p.tolerance ?? (p.toleranceMultiplier ?? 1)))) throw Error('Invalid refinement schedule')
    for (const p of passes) {
      if (p.visibilityZoomOffset !== undefined && (!finite(p.visibilityZoomOffset) || p.visibilityZoomOffset < 0)) throw Error('Invalid visibility zoom offset')
      for (const key of ['fitTolerance', 'fitToleranceMultiplier', 'meshTolerance']) if (p[key] !== undefined && (!finite(p[key]) || p[key] <= 0)) throw Error('Invalid pass accuracy')
      for (const key of ['sampleBudget', 'componentSampleBudget', 'levelStride']) if (p[key] !== undefined && (!Number.isSafeInteger(p[key]) || p[key] < 1)) throw Error('Invalid pass work limit')
      if (p.rootIterations !== undefined && (!Number.isInteger(p.rootIterations) || p.rootIterations < 0 || p.rootIterations > 64)) throw Error('Invalid pass root iterations')
      if (p.extrema !== undefined && typeof p.extrema !== 'boolean') throw Error('Invalid pass extrema option')
      if (p.onBudget !== undefined && !['stop', 'continue'].includes(p.onBudget)) throw Error('Invalid pass budget policy')
    }
    if (!Number.isInteger(maxPathVertices) || maxPathVertices < 4 || maxPathVertices > maxVertices) throw Error('Invalid path workspace capacity')
    for (const n of [maxSamplesPerPass, maxSamplesPerComponent, maxOutputCurves, maxExtremumSeeds, maxLevels]) if (!Number.isSafeInteger(n) || n < 1) throw Error('Invalid work limit')
    Object.assign(this, {maxSamplesPerPass, maxSamplesPerComponent, maxOutputCurves, maxPathVertices, rootIterations})
    this.visibility = new ContourVisibility({extent, highestZoom, minPatchPixels, ...visibility})
    this.extent = extent.slice()
    this.steps = steps
    this.tolerance = tolerance
    this.minStep = Math.ceil(minZoom * steps)
    this.maxStep = Math.floor(maxZoom * steps)
    this.periodicX = !!periodicX
    if (this.maxStep - this.minStep + 1 > maxLevels) throw Error('Contour ladder exceeds level limit')
    this.passes = passes.map(p => ({...p}))
    const N = 2 ** (Math.max(...passes.map(p => p.maxDepth)) + 1)
    this.stats = {samples: 0, cacheHits: 0, nodes: 1, workspaceBytes: 0}
    this.#sampler = new FieldSampler({sample, extent: this.extent, N, periodicX: this.periodicX, cacheSize, stats: this.stats})
    this.#mesh = new QuadtreeMesh({
      sampler: this.#sampler, N, periodicX: this.periodicX, maxNodes, maxExtremumSeeds, extrema: !!extrema, stats: this.stats,
      ladder: {steps, minStep: this.minStep, maxStep: this.maxStep, tolerance}, visibility: this.visibility,
      visible: (points, level, safety) => this.#visible(points, level, safety),
    })
    this.#graph = new ContourGraph({sampler: this.#sampler, mesh: this.#mesh, N, periodicX: this.periodicX, steps, maxVertices, bracketed: this.visibility.enabled})
    this.stats.workspaceBytes = this.#sampler.byteLength + this.#mesh.byteLength + this.#graph.byteLength + this.#graph.bracketByteLength
  }

  get currentPass() {
    return this.passes[this.pass] || {}
  }

  /** The current pass's accepted field error. */
  get fittingTolerance() {
    return this.currentPass.fitTolerance ?? this.tolerance * (this.currentPass.fitToleranceMultiplier ?? (this.pass === 0 ? 4 : this.pass === 1 ? 2 : 1))
  }

  get passSampleLimit() {
    return this.currentPass.sampleBudget ?? this.maxSamplesPerPass
  }

  get componentSampleLimit() {
    return this.currentPass.componentSampleBudget ?? this.maxSamplesPerComponent
  }

  #chargeVisibility() {
    if (this.passVisibilitySamples >= this.passSampleLimit) throw new ContourPassBudgetError('Pass visibility evaluation limit reached')
    this.passVisibilitySamples++
    this.visibilitySamples++
  }

  #visible(points, level, safety = 1) {
    return this.visibility.visible(points, level, () => this.#chargeVisibility(), safety)
  }

  // --- Passes -----------------------------------------------------------

  /** A whole pass in place: {stage, atlas, done, stats}. */
  next() {
    const pass = this.beginPass()
    const results = pass.meshReady && !pass.reason ? this.extractLevels(pass.steps) : []
    return this.finishPass(pass, results)
  }

  /** Refines the mesh: {pass, start, reason, meshReady, steps}, or null when complete. */
  beginPass() {
    if (this.disposed) throw Error('Atlas disposed')
    if (this.complete) return null
    const pass = this.passes[this.pass], start = performance.now()
    this.#resetPassStats()
    let reason = null, meshReady = false
    try {
      this.#mesh.refine(pass)
      meshReady = true
    } catch (error) {
      if (!(error instanceof ContourBudgetError)) throw error
      reason = error.message
    }
    const stride = pass.levelStride ?? 1, steps = []
    for (let step = Math.ceil(this.minStep / stride) * stride; step <= this.maxStep; step += stride) steps.push(step)
    return {pass, start, reason, meshReady, steps}
  }

  #resetPassStats() {
    const pass = this.passes[this.pass], stats = this.stats
    this.visibility.zoomOffset = pass.visibilityZoomOffset ?? 0
    stats.sampleBudget = this.passSampleLimit
    stats.componentSampleBudget = this.componentSampleLimit
    this.passVisibilitySamples = 0
    stats.scaleStoppedSearches = 0
    stats.visibilityStoppedSearches = 0
    stats.visibilityLimitedCells = 0
    stats.visibilitySkippedExtrema = 0
    stats.invisibleComponents = 0
    stats.unknownVisibilityComponents = 0
    this.#sampler.beginPass(this.passSampleLimit, this.componentSampleLimit)
    stats.omittedComponents = 0
    stats.omitReasons = {}
    stats.omittedLevels = 0
    stats.maxSampledError = 0
    stats.reusedLevels = 0
  }

  /** {step, paths} or {step, omitted: true} per step; a pass-wide budget stops the list. */
  extractLevels(steps) {
    const results = []
    for (const step of steps) {
      const result = this.levelResult(step)
      results.push(result)
      if (result.reason) break
    }
    return results
  }

  levelResult(step) {
    try {
      return {step, paths: this.#extract(step)}
    } catch (error) {
      if (error instanceof ContourPassBudgetError) return {step, reason: error.message}
      if (error instanceof ContourBudgetError || error instanceof ContourTopologyError) return {step, omitted: true}
      throw error
    }
  }

  /** Publishes a pass's levels: {stage, atlas, done, stats}. */
  finishPass({pass, start, reason, meshReady}, results) {
    const sampler = this.#sampler, paths = []
    let curveCount = 0
    const previousLevels = new Map()
    for (const path of this.data?.paths || []) {
      if (!previousLevels.has(path.step)) previousLevels.set(path.step, [])
      previousLevels.get(path.step).push(path)
    }
    for (const result of results.slice().sort((a, b) => a.step - b.step)) {
      if (result.reason) { reason ??= result.reason; continue }
      if (result.omitted) { this.stats.omittedLevels++; continue }
      const step = result.step
      let levelPaths = result.paths
      const previous = previousLevels.get(step), target = this.fittingTolerance
      // Keep a previously published complete level if discovery regresses and
      // its geometry still meets the NEW pass's sampled accuracy requirement.
      if (previous && previous.length > levelPaths.length) {
        let valid = true, worst = 0
        outer: for (const p of previous) for (const c of p.curves) for (let j = 0; j <= 16; j++) {
          const error = Math.abs(sampler.direct(...CubicBezier.point(c, j / 16)) - step / this.steps)
          if (!finite(error) || error > target) { valid = false; break outer }
          worst = Math.max(worst, error)
        }
        if (valid && this.visibility.enabled) for (const p of previous) {
          const samples = (function* () { for (const c of p.curves) for (let j = 0; j <= 16; j++) yield CubicBezier.point(c, j / 16) })()
          if (!this.#visible(samples, step / this.steps)) { valid = false; break }
        }
        if (valid) {
          levelPaths = previous
          this.stats.reusedLevels++
          this.stats.maxSampledError = Math.max(this.stats.maxSampledError, worst)
        }
      }
      const count = levelPaths.reduce((n, p) => n + p.curves.length, 0)
      if (curveCount + count > this.maxOutputCurves) { this.stats.omittedLevels++; continue }
      paths.push(...levelPaths)
      curveCount += count
    }
    // A pass interrupted by a work limit never replaces a previous publication.
    const retained = !!reason && !!this.data
    const v = this.visibility
    const quality = {
      certified: false, minScale: this.minStep / this.steps, minPatchPixels: v.minPatchPixels, visibilityPruning: 'sampled-envelope',
      visibilityHighestZoom: v.highestZoom, visibilityZoomOffset: v.zoomOffset, effectiveVisibilityHighestZoom: Math.max(0, v.highestZoom - v.zoomOffset),
      visibilityMetric: 'target-axis-span', unknownVisibilityComponents: this.stats.unknownVisibilityComponents, discovery: 'stencil-and-local-extremum-search',
      requestedTolerance: this.tolerance, sampledAcceptanceTolerance: this.fittingTolerance, levelStride: pass.levelStride ?? 1, stage: pass.stage,
      sampledMaxError: this.stats.maxSampledError, reusedLevels: this.stats.reusedLevels, omittedComponents: this.stats.omittedComponents,
      omittedLevels: this.stats.omittedLevels, discoveryLimited: !!this.stats.omittedExtremumSeeds, termination: reason || 'pass-complete',
    }
    const data = retained ? this.data : {
      version: 3, orientation: 'high-left', extent: this.extent.slice(), steps: this.steps, minStep: this.minStep, maxStep: this.maxStep,
      periodicX: this.periodicX, quality, paths: meshReady ? paths : [],
    }
    this.data = data
    this.pass++
    this.complete = (!!reason && pass.onBudget !== 'continue') || this.pass === this.passes.length
    this.stats.termination = reason || 'pass-complete'
    this.stats.retainedPreviousAtlas = retained
    const stats = {...this.stats, visibilitySamples: this.visibilitySamples, passVisibilitySamples: this.passVisibilitySamples, passSamples: sampler.passSamples, elapsedMs: performance.now() - start}
    if (this.complete) this.release()
    data.curveFitting = {method: 'adaptive-implicit', continuity: 'G1', tolerance: data.quality.sampledAcceptanceTolerance, certified: false}
    return {stage: pass.stage, atlas: data, done: this.complete, stats}
  }

  // --- Levels -----------------------------------------------------------

  #omit(reason) {
    this.stats.omittedComponents++
    this.stats.omitReasons[reason] = (this.stats.omitReasons[reason] || 0) + 1
  }

  #extract(step) {
    const level = step / this.steps, graph = this.#graph, sampler = this.#sampler, visibility = this.visibility
    graph.reset()
    graph.rootIterations = this.currentPass.rootIterations ?? this.rootIterations
    this.#mesh.triangles(level, (points, serial) => graph.triangle(points, level, serial))
    const paths = []
    let outputCurves = 0
    const follow = first => {
      const {count, closed} = graph.walk(first), order = graph.order
      if (count < 2) return
      if (count > this.maxPathVertices) { this.#omit('vertices'); return }
      if (graph.rootBrackets) {
        const envelope = (function* () {
          for (let i = 0; i < count; i++) {
            const b = graph.rootBrackets, k = order[i] * 6
            for (let j = 0; j <= 4; j++) {
              const t = j / 4
              yield [b[k] + t * (b[k + 2] - b[k]), b[k + 1] + t * (b[k + 3] - b[k + 1])]
            }
          }
        })()
        if (!this.#visible(envelope, level, visibility.discoverySafety)) { this.stats.invisibleComponents++; return }
        for (let i = 0; i < count; i++) graph.refineRoot(order[i], level)
      }
      for (let i = 0; i < count; i++) {
        const id = order[i]
        if (graph.boundary[id]) graph.snapInside(id)
      }
      const points = []
      let lastX = graph.xs[order[0]]
      for (let i = 0; i < count; i++) {
        const id = order[i]
        let x = graph.xs[id]
        if (this.periodicX) x += Math.round(lastX - x)
        points.push([x, graph.ys[id]])
        lastX = x
      }
      const firstId = order[0], lastId = order[count - 1]
      const onEdge = id => graph.boundary[id] || graph.ys[id] === 0 || graph.ys[id] === 1 || (!this.periodicX && (graph.xs[id] === 0 || graph.xs[id] === 1))
      if (!closed && (!onEdge(firstId) || !onEdge(lastId))) { this.#omit('danglingEnd'); return }
      if (!this.#visible(points, level, visibility.discoverySafety)) { this.stats.invisibleComponents++; return }
      const curves = this.#fit(points, closed, level)
      if (!curves) { this.#omit('fit'); return }
      const display = (function* () { for (const c of curves) for (let j = 0; j <= 16; j++) yield CubicBezier.point(c, j / 16) })()
      const patchPixels = visibility.enabled ? visibility.pixels(display, level, () => this.#chargeVisibility()) : null
      if (visibility.enabled && patchPixels < visibility.minPatchPixels) { this.stats.invisibleComponents++; return }
      if (visibility.enabled && !finite(patchPixels)) this.stats.unknownVisibilityComponents++
      const target = this.fittingTolerance
      let measured = 0
      for (const c of curves) {
        if (!c.every(finite)) { this.#omit('nonFinite'); return }
        for (let j = 0; j <= 16; j++) {
          const v = sampler.direct(...CubicBezier.point(c, j / 16)), error = Math.abs(v - level)
          if (!finite(error) || error > target) { this.#omit('validation'); return }
          measured = Math.max(measured, error)
        }
      }
      this.stats.maxSampledError = Math.max(this.stats.maxSampledError || 0, measured)
      // Orient the whole connected path coherently. Never reverse individual
      // cubic segments: that would break the path's continuity. Use multiple
      // well-separated normal probes: a single probe near a critical point
      // can be dominated by coordinate rounding.
      let oriented = false, vote = 0
      for (let k = 0; k < Math.min(curves.length, 16); k++) {
        const curve = curves[Math.floor(k * curves.length / Math.min(curves.length, 16))]
        for (const t of [.23, .51, .79]) {
          const u = 1 - t
          const dx = 3 * (u * u * (curve[2] - curve[0]) + 2 * u * t * (curve[4] - curve[2]) + t * t * (curve[6] - curve[4]))
          const dy = 3 * (u * u * (curve[3] - curve[1]) + 2 * u * t * (curve[5] - curve[3]) + t * t * (curve[7] - curve[5]))
          const length = Math.hypot(dx, dy)
          if (!length) continue
          const m = CubicBezier.point(curve, t), eps = Math.max(Number.EPSILON * 2, Math.min(length * .05, 1e-6))
          const l = sampler.direct(m[0] - dy / length * eps, m[1] + dx / length * eps), r = sampler.direct(m[0] + dy / length * eps, m[1] - dx / length * eps)
          if (finite(l) && finite(r) && Math.abs(l - r) > 1e-7) { vote += Math.sign(l - r); oriented = true }
        }
      }
      if (!oriented || vote === 0) { this.#omit('orientation'); return }
      if (vote < 0) {
        curves.reverse()
        for (let i = 0; i < curves.length; i++) {
          const c = curves[i]
          curves[i] = [c[6], c[7], c[4], c[5], c[2], c[3], c[0], c[1]]
        }
      }
      if (outputCurves + curves.length > this.maxOutputCurves) throw new ContourBudgetError('Level output curve limit reached')
      outputCurves += curves.length
      paths.push({
        step, closed, quality: {sampledMaxError: measured, visibilityZoom: visibility.zoom(level), patchPixels: finite(patchPixels) ? patchPixels : null},
        orientation: oriented ? 'high-left' : undefined, periodic: closed && Math.abs(points.at(-1)[0] - points[0][0]) > .5, orientations: curves.map(() => oriented), curves,
      })
    }
    for (const first of graph.starts()) {
      sampler.beginComponent()
      try {
        follow(first)
      } catch (error) {
        if (!(error instanceof ContourBudgetError)) throw error
        if (error instanceof ContourPassBudgetError || error.message === 'Level output curve limit reached') throw error
        this.#omit('budget')
      } finally {
        sampler.endComponent()
      }
    }
    this.stats.maxGraphVertices = Math.max(this.stats.maxGraphVertices || 0, graph.vertices)
    return paths
  }

  // Fits a traced component; a component that cannot be fitted within its
  // budgets is left out (a budget alone does not establish noise).
  #fit(points, closed, level) {
    try {
      return FieldCurveFitter.fit(points, closed, level, {sample: (x, y) => this.#sampler.direct(x, y), tolerance: this.fittingTolerance, maxSegments: this.maxPathVertices})
    } catch (error) {
      if (!(error instanceof ContourBudgetError)) throw error
      this.stats.unresolvedComponents = (this.stats.unresolvedComponents || 0) + 1
      return null
    }
  }

  // --- State ------------------------------------------------------------

  /** The refined mesh and extremum seeds (transferable), for engines that extract levels of this pass. */
  meshState() {
    return {pass: this.pass, ...this.#mesh.state()}
  }

  loadMeshState(state) {
    this.pass = state.pass
    this.#mesh.loadState(state)
    this.#resetPassStats()
  }

  release() {
    this.#sampler.release()
    this.#mesh.release()
    this.#graph.release()
    this.visibility.project = null
    this.visibility.resolutionAtZoom = null
  }

  dispose() {
    this.release()
    this.data = null
    this.disposed = true
  }
}
