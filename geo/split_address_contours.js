import {QuadtreeMesh} from '../core/quadtree_mesh.js'
import {PolylineGraph} from '../core/polyline_graph.js'
import {BezierPath} from '../core/bezier_path.js'
import {CapacityError, TopologyError} from '../core/errors.js'
import {ContourBudgetError, ContourPassBudgetError} from './errors.js'
import {ContourVisibility} from './contour_visibility.js'
import {ContourAtlas} from './contour_atlas.js'
import {DistortionField} from './distortion_field.js'

const finite = Number.isFinite
const GOLDEN = .6180339887498949
const SEED_BASE = 2 ** 50
const box = e => Math.max(e[2] - e[0], e[3] - e[1])

/**
 * PROTOTYPE: the contours of a distortion field, with the mesh split over
 * two address spaces. The atlas's plane (plane 0) is meshed where the field
 * is on one side of a seam level s, the other plane (plane 1) where it is on
 * the other side: each part is addressed in whichever plane spreads its
 * contours out more, so neither mesh needs deep refinement. s lies halfway
 * between two levels, so no contour crosses the seam, and each level is
 * marched on one plane only. Each mesh sees the field clamped to s beyond
 * the seam (flat there, so its intervals skip it).
 *
 * Only the addressing is split. Each mesh's values (and its extremum
 * searches) are evaluated in its own plane, with no transform; a plane-1
 * vertex is located in the atlas's plane (one transform, cached) only when
 * a triangle is marched, as if straight between the located vertices.
 * Where a mesh's defined values all lie on the seam, its undefined ones are
 * beyond it too: no boundary to refine or clip. Everything else
 * (crossings, fitting, gradients, validation, visibility of components)
 * works in the atlas's plane on the field itself, as FieldContourBuilder.
 *
 * Graph vertices are keyed by one number per mesh edge, with no pair hash:
 * a grid edge by its midpoint on the doubled grid, an edge from an
 * extremum seed by the seed and its other end, a boundary chord by its
 * triangle. With each plane's depth limited (planeMaxDepth ≤ 20), every key
 * fits a double.
 *
 * Limitations (it is a prototype): in-process only, no spreading over
 * workers, the balanced stages only; ground is not supported. A loop split
 * by a cut of plane 1 (the extent edge of a folded projection) is closed
 * again where its ends meet in the atlas's plane.
 */
export class SplitAddressContourBuilder {
  /**
   * @param target, source the projections (OpenLayers projections qualify)
   * @param options.coordinate the atlas's plane: 'source' or 'target'
   * @param options.transforms, definitions as DistortionField
   * @param options.seam the level s (default: from the planes' sizes), moved halfway between levels
   * @param options.planeMaxDepth each plane's deepest refinement (≤ 20)
   * and ContourAtlas.fromField's steps, minZoom, maxZoom, tolerance and budgets
   */
  constructor(target, source, {
    coordinate = 'source', transforms, definitions = {}, seam = null, planeMaxDepth = 18,
    steps = 4, minZoom = -Infinity, maxZoom = Infinity, highestZoom = 20, tolerance = .01,
    maxNodes = 65533, cacheSize = 65536, maxVertices = 4096, rootIterations = 56, extrema = true, maxPathVertices = Math.min(2048, maxVertices),
    maxSamplesPerPass = 4000000, maxSamplesPerComponent = 100000, maxOutputCurves = 65536, maxExtremumSeeds = 512, minPatchPixels = 10,
  } = {}) {
    if (!(Number.isInteger(planeMaxDepth) && planeMaxDepth >= 1 && planeMaxDepth <= 20)) throw Error('Invalid plane depth')
    const other = DistortionField.coordinate(coordinate) === 'source' ? 'target' : 'source'
    const own = new DistortionField(target, source, {coordinate, transforms, definitions})
    const far = new DistortionField(target, source, {coordinate: other, transforms, definitions})
    const ownProjection = coordinate === 'source' ? source : target, otherProjection = coordinate === 'source' ? target : source
    let s = seam ?? (coordinate === 'target' ? 1 : -1) * Math.log2(box(otherProjection.getExtent()) / box(ownProjection.getExtent()))
    this.seam = s = (Math.floor(s * steps) + .5) / steps
    // The atlas's plane keeps the side above s in source coordinates (where
    // the target plane crowds contours), below it in target coordinates.
    this.ownAbove = coordinate === 'source'
    minZoom = Math.max(minZoom, -highestZoom)
    maxZoom = Math.min(maxZoom, highestZoom)
    Object.assign(this, {steps, tolerance, maxSamplesPerPass, maxSamplesPerComponent, maxOutputCurves, maxPathVertices, rootIterations, extrema: !!extrema})
    this.minStep = Math.ceil(minZoom * steps)
    this.maxStep = Math.floor(maxZoom * steps)
    this.extent = own.extent.slice()
    this.periodicX = own.periodicX
    this.passes = [
      {stage: 'coarse', minimumDepth: 4, maxDepth: 8, boundaryDepth: 5, tolerance: .3, fitToleranceMultiplier: 4, rootIterations: 28},
      {stage: 'medium', minimumDepth: 5, maxDepth: 14, boundaryDepth: 7, tolerance: .1, fitToleranceMultiplier: 2},
      {stage: 'fine', minimumDepth: 6, maxDepth: 25, boundaryDepth: 9, tolerance: .05, fitToleranceMultiplier: 1},
    ].map(p => ({...p, maxDepth: Math.min(p.maxDepth, planeMaxDepth), boundaryDepth: Math.min(p.boundaryDepth, planeMaxDepth)}))
    this.N = 2 ** (Math.max(...this.passes.map(p => p.maxDepth)) + 1)
    // Seed edge keys: seed index × slots + the other end's slot (grid key, or
    // grid keys + seed index), doubled for the plane: within 2^53.
    this.slots = (this.N + 1) ** 2 + 2 * maxExtremumSeeds
    if (2 * maxExtremumSeeds * this.slots * 2 >= 2 ** 53) throw Error('Seed edge keys exceed a double')
    this.stats = {samples: 0, cacheHits: 0, transforms: 0, seam: s}
    this.#sample = p => own.at(p) ?? NaN
    this.#farSample = p => far.at(p) ?? NaN
    this.#cacheSize = cacheSize
    this.#toOwn = transforms(otherProjection, ownProjection)
    const plane = (index, field) => ({
      index, extent: field.extent.slice(), periodicX: field.periodicX, above: (index === 0) === this.ownAbove,
      mesh: new QuadtreeMesh({N: this.N, periodicX: field.periodicX, maxNodes, maxSeeds: maxExtremumSeeds}),
      visibility: new ContourVisibility({extent: field.extent, highestZoom, minPatchPixels, ...field.visibility}),
      cache: new Map(), locations: new Map(), seedLocations: new Map(), levels: 0,
    })
    this.#planes = [plane(0, own), plane(1, far)]
    this.visibility = this.#planes[0].visibility
    this.#graph = new PolylineGraph(maxVertices)
    if (this.visibility.enabled) {
      this.#brackets = new Float64Array(maxVertices * 6)
      this.#refined = new Uint8Array(maxVertices)
    }
  }

  pass = 0
  complete = false
  data = null
  visibilitySamples = 0
  passVisibilitySamples = 0

  #sample
  #farSample
  #toOwn
  #cacheSize
  #planes
  #passSamples = 0
  #passLimit = Infinity
  #componentStart = null
  #componentLimit = Infinity
  #graph
  // The level's graph vertices by edge key.
  #ids = new Map()
  #brackets = null
  #refined = null
  #rootIterations = 56
  #cuts = new Map()
  #anchors = new Map()

  /** Yields one ContourAtlas per stage; the last one is complete. */
  async *stages() {
    try {
      for (;;) {
        const stage = this.#beginPass()
        const results = stage.meshReady && !stage.reason ? stage.steps.map(step => this.#levelResult(step)) : []
        const published = this.#finishPass(stage, results)
        yield new ContourAtlas(published.atlas, {stage: published.stage, complete: published.done, stats: published.stats})
        if (published.done) return
      }
    } finally {
      this.#release()
    }
  }

  // --- Passes -----------------------------------------------------------

  get #currentPass() {
    return this.passes[this.pass] || {}
  }

  get #fittingTolerance() {
    return this.tolerance * (this.#currentPass.fitToleranceMultiplier ?? 1)
  }

  #beginPass() {
    const pass = this.passes[this.pass], start = performance.now()
    this.#resetPassStats()
    let reason = null, meshReady = false
    try {
      for (const plane of this.#planes) {
        const before = this.stats.samples
        this.#refine(plane, pass)
        plane.meshSamples = this.stats.samples - before
      }
      meshReady = true
    } catch (error) {
      if (!(error instanceof ContourBudgetError || error instanceof CapacityError)) throw error
      reason = error.message
    }
    const steps = []
    for (let step = this.minStep; step <= this.maxStep; step++) steps.push(step)
    return {pass, start, reason, meshReady, steps}
  }

  #resetPassStats() {
    const stats = this.stats
    this.passVisibilitySamples = 0
    for (const key of ['scaleStoppedSearches', 'visibilityStoppedSearches', 'visibilityLimitedCells', 'visibilitySkippedExtrema', 'invisibleComponents',
      'unknownVisibilityComponents', 'omittedComponents', 'omittedLevels', 'maxSampledError', 'reusedLevels']) stats[key] = 0
    stats.omitReasons = {}
    this.#passSamples = 0
    this.#passLimit = this.maxSamplesPerPass
    this.#componentLimit = this.maxSamplesPerComponent
    for (const plane of this.#planes) plane.levels = 0
  }

  #levelResult(step) {
    try {
      return {step, paths: this.#extract(step)}
    } catch (error) {
      if (error instanceof ContourPassBudgetError) return {step, reason: error.message}
      if (error instanceof ContourBudgetError || error instanceof CapacityError || error instanceof TopologyError) return {step, omitted: true}
      throw error
    }
  }

  #finishPass({pass, start, reason, meshReady}, results) {
    const paths = [], previousLevels = new Map()
    let curveCount = 0
    for (const path of this.data?.paths || []) {
      if (!previousLevels.has(path.step)) previousLevels.set(path.step, [])
      previousLevels.get(path.step).push(path)
    }
    for (const result of results) {
      if (result.reason) { reason ??= result.reason; break }
      if (result.omitted) { this.stats.omittedLevels++; continue }
      let levelPaths = result.paths
      const previous = previousLevels.get(result.step)
      if (previous && previous.length > levelPaths.length) {
        const worst = this.#reusable(previous, result.step / this.steps)
        if (worst !== null) {
          levelPaths = previous
          this.stats.reusedLevels++
          this.stats.maxSampledError = Math.max(this.stats.maxSampledError, worst)
        }
      }
      const count = levelPaths.reduce((n, p) => n + new BezierPath(p.points).count, 0)
      if (curveCount + count > this.maxOutputCurves) { this.stats.omittedLevels++; continue }
      paths.push(...levelPaths)
      curveCount += count
    }
    const retained = !!reason && !!this.data
    const data = retained ? this.data : {
      version: 4, orientation: 'high-left', extent: this.extent.slice(), steps: this.steps, minStep: this.minStep, maxStep: this.maxStep,
      periodicX: this.periodicX, quality: {stage: pass.stage, sampledAcceptanceTolerance: this.#fittingTolerance, termination: reason || 'pass-complete'},
      paths: meshReady ? paths : [],
    }
    data.curveFitting = {method: 'adaptive-implicit', continuity: 'G1', tolerance: this.#fittingTolerance, certified: false}
    this.data = data
    this.pass++
    this.complete = !!reason || this.pass === this.passes.length
    const [p0, p1] = this.#planes
    const stats = {
      ...this.stats, termination: reason || 'pass-complete', retainedPreviousAtlas: retained, visibilitySamples: this.visibilitySamples,
      passSamples: this.#passSamples, elapsedMs: performance.now() - start,
      nodes: [p0.mesh.nodes, p1.mesh.nodes], levels: [p0.levels, p1.levels], depthLimited: [p0.depthLimited, p1.depthLimited],
      maxDepth: [p0.maxDepth, p1.maxDepth], meshSamples: [p0.meshSamples, p1.meshSamples], extremumSeeds: [p0.mesh.seedCount, p1.mesh.seedCount],
    }
    return {stage: pass.stage, atlas: data, done: this.complete, stats}
  }

  #reusable(paths, level) {
    const target = this.#fittingTolerance
    let worst = 0
    for (const p of paths) for (const point of new BezierPath(p.points).samples()) {
      const error = Math.abs(this.#direct(...point) - level)
      if (!finite(error) || error > target) return null
      worst = Math.max(worst, error)
    }
    if (this.visibility.enabled) for (const p of paths) {
      if (!this.#visible(new BezierPath(p.points).samples(), level)) return null
    }
    return worst
  }

  // --- Field ------------------------------------------------------------

  #evaluate(point, sample = this.#sample) {
    if (this.#passSamples >= this.#passLimit) throw new ContourPassBudgetError('Pass sample limit reached')
    if (this.#componentStart !== null && this.#passSamples - this.#componentStart >= this.#componentLimit) throw new ContourBudgetError('Component sample limit reached')
    this.#passSamples++
    this.stats.samples++
    try {
      return sample(point)
    } catch (error) {
      if (error instanceof ContourBudgetError) throw error
      return NaN
    }
  }

  // The field at a normalized point of the atlas's plane, unclamped.
  #direct(x, y) {
    if (this.periodicX) x -= Math.floor(x)
    const e = this.extent, v = this.#evaluate([e[0] + x * (e[2] - e[0]), e[1] + y * (e[3] - e[1])])
    return finite(v) ? v : NaN
  }

  // A value clamped to the plane's side of the seam.
  #clamp(plane, v) {
    return Number.isNaN(v) ? NaN : plane.above ? Math.max(v, this.seam) : Math.min(v, this.seam)
  }

  // A grid point of a plane in the atlas's plane (normalized; x unwrapped
  // later), or null where the transform fails or leaves the atlas's plane.
  #locate(plane, gx, gy) {
    const N = this.N
    if (plane.index === 0) return [gx / N, gy / N]
    if (plane.periodicX) gx = ((gx % N) + N) % N
    const e = plane.extent, o = this.extent
    this.stats.transforms++
    let q
    try { q = this.#toOwn([e[0] + gx / N * (e[2] - e[0]), e[1] + gy / N * (e[3] - e[1])], undefined, 2) } catch { return null }
    if (!q || !finite(q[0]) || !finite(q[1])) return null
    const u = (q[0] - o[0]) / (o[2] - o[0]), v = (q[1] - o[1]) / (o[3] - o[1])
    if (v < 0 || v > 1 || (!this.periodicX && (u < 0 || u > 1))) return null
    return [u, v]
  }

  // The clamped field at a plane's point (grid coordinates, uncached),
  // evaluated in that plane: no transform.
  #planeValue(plane, gx, gy) {
    const N = this.N
    if (plane.index === 0) return this.#clamp(plane, this.#direct(gx / N, gy / N))
    if (plane.periodicX) gx = ((gx % N) + N) % N
    const e = plane.extent, v = this.#evaluate([e[0] + gx / N * (e[2] - e[0]), e[1] + gy / N * (e[3] - e[1])], this.#farSample)
    return finite(v) ? this.#clamp(plane, v) : NaN
  }

  // A plane's point (grid coordinates, uncached), located: [u, v, clamped
  // value], the value NaN where it cannot be located or is undefined.
  #planeSample(plane, gx, gy) {
    const loc = this.#locate(plane, gx, gy)
    return loc ? [loc[0], loc[1], this.#clamp(plane, this.#direct(loc[0], loc[1]))] : [NaN, NaN, NaN]
  }

  // A plane's mesh value at a grid point (cached), evaluated in that plane.
  #value(plane, x, y) {
    const N = this.N
    if (plane.periodicX) x = ((x % N) + N) % N
    const key = y * (N + 1) + x, cache = plane.cache
    const hit = cache.get(key)
    if (hit !== undefined) {
      this.stats.cacheHits++
      return hit
    }
    const value = this.#planeValue(plane, x, y)
    if (cache.size >= this.#cacheSize) cache.delete(cache.keys().next().value)
    cache.set(key, value)
    return value
  }

  // A mesh point of a plane in the atlas's plane: [u, v, value], the value
  // NaN where it has no location. Only marched vertices are located (once,
  // cached).
  #own(plane, p) {
    if (plane.index === 0) return [p[0] / this.N, p[1] / this.N, p[2]]
    let loc
    if (p[3] !== undefined) {
      loc = plane.seedLocations.get(p[3])
      if (loc === undefined) plane.seedLocations.set(p[3], loc = this.#locate(plane, p[0], p[1]))
    } else {
      const N = this.N, x = plane.periodicX ? ((p[0] % N) + N) % N : p[0], key = p[1] * (N + 1) + x
      loc = plane.locations.get(key)
      if (loc === undefined) {
        loc = this.#locate(plane, p[0], p[1])
        if (plane.locations.size >= this.#cacheSize) plane.locations.delete(plane.locations.keys().next().value)
        plane.locations.set(key, loc)
      }
    }
    return loc ? [loc[0], loc[1], p[2]] : [NaN, NaN, NaN]
  }

  #charge = () => this.#chargeVisibility()

  #chargeVisibility() {
    if (this.passVisibilitySamples >= this.maxSamplesPerPass) throw new ContourPassBudgetError('Pass visibility evaluation limit reached')
    this.passVisibilitySamples++
    this.visibilitySamples++
  }

  #visible(points, level) {
    return this.visibility.visible(points, level, this.#charge)
  }

  #discoverable(points, level, visibility = this.visibility) {
    return visibility.discoverable(points, level, this.#charge)
  }

  // --- Mesh -------------------------------------------------------------

  // As FieldContourBuilder's, per plane; a cell touching the seam (a value
  // clamped to s) is split only when its values span a level, so the
  // clamp's kink is not refined.
  #refine(plane, pass) {
    const mesh = plane.mesh, steps = this.steps, s = this.seam, N = this.N
    const tolerance = (pass.tolerance ?? this.tolerance) / steps
    let depthLimited = 0, maxDepth = 0
    mesh.refine((node, x, y, size, depth) => {
      maxDepth = Math.max(maxDepth, depth)
      const h = size / 2
      const coords = [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x + h, y], [x + size, y + h], [x + h, y + size], [x, y + h], [x + h, y + h]]
      const v = coords.map(p => this.#value(plane, ...p)), valid = v.filter(finite)
      const mixed = valid.length > 0 && valid.length < 9 && !valid.every(x => x === s)
      let error = 0
      if (valid.length === 9) {
        const deviations = [v[4] - (v[0] + v[1]) / 2, v[5] - (v[1] + v[2]) / 2, v[6] - (v[2] + v[3]) / 2, v[7] - (v[3] + v[0]) / 2, v[8] - (v[0] + v[1] + v[2] + v[3]) / 4]
        error = Math.max(...deviations.map(Math.abs))
      }
      const lo = valid.length ? Math.min(...valid) : NaN, hi = valid.length ? Math.max(...valid) : NaN
      const clamped = valid.includes(s), spansLevel = Math.floor(hi * steps) >= Math.ceil(lo * steps)
      const visible = depth < pass.minimumDepth || !valid.length || !plane.visibility.enabled
        || this.#discoverable(coords.map(p => [p[0] / N, p[1] / N]), hi + tolerance, plane.visibility)
      if (!visible) this.stats.visibilityLimitedCells++
      const wanted = (mixed && (depth < pass.boundaryDepth || hi - lo > .25 / steps)) || error > tolerance
      const shouldSplit = depth < pass.minimumDepth || (visible && wanted && (!clamped || spansLevel))
      if (shouldSplit && depth >= pass.maxDepth) depthLimited++
      mesh.setInterval(node, mixed ? -Infinity : valid.length ? lo - tolerance : Infinity, mixed ? Infinity : valid.length ? hi + tolerance : -Infinity)
      return shouldSplit && depth < pass.maxDepth
    })
    if (this.extrema) this.#findExtrema(plane, pass)
    mesh.intervals((node, x, y, size) => {
      const center = mesh.center(node, x, y, size), values = [center[2] ?? this.#value(plane, center[0], center[1])]
      for (let side = 0; side < 4; side++) for (const p of mesh.edgePoints(x, y, size, side)) values.push(p[2] ?? this.#value(plane, ...p))
      const valid = values.filter(finite), mixed = valid.length && valid.length < values.length && !valid.every(x => x === s)
      return [mixed ? -Infinity : valid.length ? Math.min(...valid) - tolerance : Infinity, mixed ? Infinity : valid.length ? Math.max(...valid) + tolerance : -Infinity]
    })
    plane.depthLimited = depthLimited
    plane.maxDepth = maxDepth
  }

  #findExtrema(plane, pass) {
    const {steps, N} = this, mesh = plane.mesh
    mesh.walk((node, x, y, size, depth) => {
      if (mesh.seedsFull) { this.#omitSeed(); return false }
      if (!mesh.isLeaf(node)) return true
      if (plane.visibility.enabled) {
        const h = size / 2, values = [this.#value(plane, x, y), this.#value(plane, x + size, y), this.#value(plane, x, y + size), this.#value(plane, x + size, y + size), this.#value(plane, x + h, y + h)].filter(finite)
        if (values.length && !this.#discoverable([[x / N, y / N], [(x + size) / N, y / N], [(x + size) / N, (y + size) / N], [x / N, (y + size) / N]], Math.max(...values) + .25 / steps, plane.visibility)) {
          this.stats.visibilitySkippedExtrema++
          return false
        }
      }
      if (depth >= pass.maxDepth - 1 && !this.#seedEdges(plane, x, y, size)) return false
      this.#seedCenter(plane, node, x, y, size)
      return false
    })
  }

  #omitSeed() {
    this.stats.omittedExtremumSeeds = (this.stats.omittedExtremumSeeds || 0) + 1
  }

  #addSeed(plane, point) {
    const seed = plane.mesh.addSeed(point)
    if (!seed) this.#omitSeed()
    return seed
  }

  #seedEdges(plane, x, y, size) {
    const mesh = plane.mesh, steps = this.steps
    for (let side = 0; side < 4; side++) {
      const edge = mesh.gridEdgePoints(x, y, size, side)
      for (let i = 0; i < edge.length - 1; i++) {
        if (mesh.seedsFull) return false
        const p = edge[i], q = edge[i + 1]
        if (mesh.edgeSearched(p, q)) continue
        mesh.setEdgeSeed(p, q, null)
        const pv = this.#value(plane, ...p), qv = this.#value(plane, ...q)
        if (!finite(pv) || !finite(qv)) continue
        for (const sign of [1, -1]) {
          const seed = this.#edgeExtremum(plane, p, q, sign), bound = sign === 1 ? Math.min(pv, qv) : Math.max(pv, qv)
          if (finite(seed[2]) && sign * (bound - seed[2]) > .002 / steps) {
            const created = this.#addSeed(plane, seed)
            if (created) mesh.setEdgeSeed(p, q, created)
            break
          }
        }
      }
    }
    return true
  }

  #edgeExtremum(plane, p, q, sign) {
    const {steps, minStep, maxStep, N} = this
    const f = t => this.#planeValue(plane, p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]))
    let a = 0, b = 1, c = b - (b - a) * GOLDEN, d = a + (b - a) * GOLDEN, fc = f(c), fd = f(d)
    for (let i = 0; i < 24; i++) {
      if ((sign === 1 && Math.min(fc, fd) < minStep / steps - .001 / steps) || (sign === -1 && Math.max(fc, fd) > maxStep / steps + .001 / steps)) {
        this.stats.scaleStoppedSearches++
        break
      }
      if (sign === 1 && plane.visibility.enabled && i % 4 === 0 && finite(fc) && finite(fd)) {
        const region = []
        for (let j = 0; j <= 4; j++) {
          const t = a + (b - a) * j / 4
          region.push([(p[0] + t * (q[0] - p[0])) / N, (p[1] + t * (q[1] - p[1])) / N])
        }
        if (!this.#discoverable(region, Math.min(fc, fd), plane.visibility)) {
          this.stats.visibilityStoppedSearches++
          break
        }
      }
      if (sign * fc < sign * fd) { b = d; d = c; fd = fc; c = b - (b - a) * GOLDEN; fc = f(c) }
      else { a = c; c = d; fc = fd; d = a + (b - a) * GOLDEN; fd = f(d) }
    }
    const t = sign * fc < sign * fd ? c : d, value = sign * fc < sign * fd ? fc : fd
    return [p[0] + t * (q[0] - p[0]), p[1] + t * (q[1] - p[1]), value]
  }

  #seedCenter(plane, node, x, y, size) {
    const mesh = plane.mesh, {steps, minStep, maxStep, N} = this, h = size / 2
    if (mesh.centerSearched(node)) return
    mesh.setCenterSeed(node, null)
    const v = this.#value(plane, x + h, y + h), corners = [this.#value(plane, x, y), this.#value(plane, x + size, y), this.#value(plane, x, y + size), this.#value(plane, x + size, y + size)]
    if (!finite(v) || !corners.every(finite)) return
    const sign = v < Math.min(...corners) ? 1 : v > Math.max(...corners) ? -1 : 0
    if (!sign) return
    let best = [x + h, y + h, v], step = h / 2
    for (let i = 0; i < 80 && step > size * 1e-5; i++) {
      if ((sign === 1 && best[2] < minStep / steps - .001 / steps) || (sign === -1 && best[2] > maxStep / steps + .001 / steps)) {
        this.stats.scaleStoppedSearches++
        break
      }
      if (sign === 1 && plane.visibility.enabled && i % 4 === 0) {
        const r = step * 2, region = [[-r, -r], [r, -r], [r, r], [-r, r]].map(([dx, dy]) => [(best[0] + dx) / N, (best[1] + dy) / N])
        if (!this.#discoverable(region, best[2], plane.visibility)) {
          this.stats.visibilityStoppedSearches++
          break
        }
      }
      let improved = false
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]]) {
        const px = best[0] + dx * step, py = best[1] + dy * step
        if (px <= x || px >= x + size || py <= y || py >= y + size) continue
        const value = this.#planeValue(plane, px, py)
        if (finite(value) && sign * (value - best[2]) < 0) { best = [px, py, value]; improved = true }
      }
      if (!improved) step /= 2
    }
    if (sign * (v - best[2]) > .002 / steps) {
      const created = this.#addSeed(plane, best)
      if (created) mesh.setCenterSeed(node, created)
    }
  }

  // --- Marching triangles -------------------------------------------------

  // The graph key of a plane's mesh edge p–q: one number, no hash. Grid
  // edges: the midpoint on the doubled grid (even keys); boundary chords:
  // their triangle (odd keys); edges from seeds: negative.
  #edgeKey(plane, p, q) {
    const N = this.N, mesh = plane.mesh
    if (p[3] === undefined && q[3] === undefined) {
      let mx = p[0] + q[0]
      if (plane.periodicX) mx = ((mx % (2 * N)) + 2 * N) % (2 * N)
      return (((p[1] + q[1]) * (2 * N + 1) + mx) * 2 + plane.index) * 2
    }
    const slot = r => r[3] === undefined ? mesh.vertexKey(r) : (N + 1) ** 2 + (-r[3] - SEED_BASE)
    let a = slot(p), b = slot(q)
    if (a < b) [a, b] = [b, a]
    // a is a seed's slot (seeds' slots are the largest).
    return -1 - (((a - (N + 1) ** 2) * this.slots + b) * 2 + plane.index)
  }

  #chordKey(plane, serial) {
    return (serial * 2 + plane.index) * 2 + 1
  }

  // Adds a plane triangle's crossings of `level` to the graph, as
  // FieldContourBuilder's #march, with its vertices located in the atlas's
  // plane (and x unwrapped there).
  #march(plane, points, level, serial) {
    const crossings = [], boundaryPoints = [], mesh = plane.mesh, N = this.N
    const at = points.map(p => this.#own(plane, p))
    if (this.periodicX) for (const a of at.slice(1)) if (finite(a[0]) && finite(at[0][0])) a[0] += Math.round(at[0][0] - a[0])
    const unwrap = (r, near) => this.periodicX && finite(near[0]) ? [r[0] + Math.round(near[0] - r[0]), r[1], r[2]] : r
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3, p = points[i], q = points[j], a = at[i], b = at[j]
      if (!finite(a[2]) && !finite(b[2])) continue
      const key = this.#edgeKey(plane, p, q), keys = [mesh.vertexKey(p), mesh.vertexKey(q)]
      if (finite(a[2]) !== finite(b[2])) {
        const aValid = finite(a[2])
        let cut = this.#cuts.get(key)
        if (!cut) {
          cut = this.#clip(plane, aValid ? p : q, aValid ? q : p)
          this.#cuts.set(key, cut)
        }
        cut = unwrap(cut, aValid ? a : b)
        boundaryPoints.push(cut)
        const id = this.#root(aValid ? a : cut, aValid ? cut : b, level, false, key, keys)
        if (id >= 0) crossings.push(id)
      } else {
        // On plane 1's extent edge (a cut of the plane): an end of an open path.
        const edge = plane.index === 1
          && ((p[1] === q[1] && (p[1] === 0 || p[1] === N)) || (!plane.periodicX && p[0] === q[0] && (p[0] === 0 || p[0] === N)))
        const id = this.#root(a, b, level, edge, key, keys)
        if (id >= 0) crossings.push(id)
      }
    }
    if (boundaryPoints.length === 2) {
      const key = this.#chordKey(plane, serial)
      const id = this.#root(boundaryPoints[0], unwrap(boundaryPoints[1], boundaryPoints[0]), level, true, key, [key, key])
      if (id >= 0) {
        crossings.push(id)
        const anchor = at.find(r => finite(r[2]))
        this.#anchors.set(id, [anchor[0], anchor[1]])
      }
    }
    const graph = this.#graph
    if (crossings.length === 2) graph.connect(...crossings)
    else if (crossings.length === 4) {
      graph.connect(crossings[0], crossings[1])
      graph.connect(crossings[2], crossings[3])
    } else if (crossings.length !== 0) throw new TopologyError(`Unresolved boundary topology: ${crossings.length}`)
  }

  #wrap(x) {
    return this.periodicX ? ((x % 1) + 1) % 1 : x
  }

  // The crossing of `level` on segment a–b (normalized points of the
  // atlas's plane with values), found once per edge key and level; the ends
  // in a canonical order (by their mesh keys) so both sides solve alike.
  #root(a, b, level, boundary, key, [ka, kb]) {
    if (ka > kb) [a, b] = [b, a]
    const [ax, ay, av] = a, [bx, by, bv] = b
    if (!finite(av) || !finite(bv) || (av >= level) === (bv >= level)) return -1
    const found = this.#ids.get(key)
    if (found !== undefined) return found
    const t = (level - av) / (bv - av)
    let x = ax + t * (bx - ax), y = ay + t * (by - ay)
    if (!this.#brackets) [x, y] = this.#solveRoot(ax, ay, bx, by, av, bv, level)
    const id = this.#graph.add(key, 0, this.#wrap(x), y, boundary)
    this.#ids.set(key, id)
    if (this.#brackets) {
      this.#brackets.set([ax, ay, bx, by, av, bv], id * 6)
      this.#refined[id] = 0
    }
    return id
  }

  #solveRoot(ax, ay, bx, by, av, bv, level) {
    let ga = av - level, gb = bv - level, side = 0, t = ga / (ga - gb), x = ax + t * (bx - ax), y = ay + t * (by - ay)
    for (let i = 0; i < this.#rootIterations; i++) {
      const g = this.#direct(x, y) - level
      if (!finite(g) || Math.abs(g) < .001 / this.steps) break
      if ((g >= 0) === (ga >= 0)) { ax = x; ay = y; ga = g; if (side === 1) gb /= 2; side = 1 }
      else { bx = x; by = y; gb = g; if (side === -1) ga /= 2; side = -1 }
      if (Math.abs(bx - ax) + Math.abs(by - ay) < 1e-15) break
      t = Math.max(.001, Math.min(.999, ga / (ga - gb)))
      x = ax + t * (bx - ax)
      y = ay + t * (by - ay)
    }
    return [x, y]
  }

  #refineRoot(id, level) {
    if (!this.#brackets || this.#refined[id]) return
    const i = id * 6, b = this.#brackets, [x, y] = this.#solveRoot(b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], level)
    this.#graph.move(id, this.#wrap(x), y)
    this.#refined[id] = 1
  }

  #snapInside(id) {
    const anchor = this.#anchors.get(id), graph = this.#graph
    if (!anchor) return
    let x = graph.xs[id], y = graph.ys[id]
    if (finite(this.#direct(x, y))) return
    let ax = anchor[0], ay = anchor[1]
    if (this.periodicX) ax += Math.round(x - ax)
    for (let i = 0; i < 40; i++) {
      const mx = (ax + x) / 2, my = (ay + y) / 2
      if (finite(this.#direct(mx, my))) { ax = mx; ay = my } else { x = mx; y = my }
    }
    graph.move(id, this.#wrap(ax), ay)
  }

  // The domain boundary on a plane's segment valid–invalid, located:
  // [u, v, value]. Bisected in the plane's grid coordinates with the field
  // the mesh sees there (no transforms), then located; where the end is
  // invalid only for want of a location, bisected on located points.
  #clip(plane, valid, invalid) {
    let a = valid.slice(0, 2), b = invalid.slice(0, 2), value = NaN
    for (let i = 0; i < 32; i++) {
      const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2, v = this.#planeValue(plane, x, y)
      if (finite(v)) { a = [x, y]; value = v } else b = [x, y]
    }
    const loc = finite(value) && this.#locate(plane, a[0], a[1])
    if (loc) return [loc[0], loc[1], value]
    a = valid.slice(0, 2)
    b = invalid.slice(0, 2)
    let found = null
    for (let i = 0; i < 32; i++) {
      const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2, r = this.#planeSample(plane, x, y)
      if (finite(r[2])) { a = [x, y]; found = r } else b = [x, y]
    }
    return found ?? this.#own(plane, [...valid.slice(0, 2), valid[2] ?? this.#value(plane, valid[0], valid[1]), valid[3]])
  }

  // --- Levels -----------------------------------------------------------

  #omit(reason) {
    this.stats.omittedComponents++
    this.stats.omitReasons[reason] = (this.stats.omitReasons[reason] || 0) + 1
  }

  // One level's paths, marched on the plane meshing its side of the seam.
  #extract(step) {
    const level = step / this.steps, graph = this.#graph
    const plane = this.#planes[(level > this.seam) === this.ownAbove ? 0 : 1]
    plane.levels++
    graph.reset()
    this.#ids.clear()
    this.#anchors.clear()
    this.#rootIterations = this.#currentPass.rootIterations ?? this.rootIterations
    plane.mesh.triangles(level, (x, y) => this.#value(plane, x, y), (points, serial) => this.#march(plane, points, level, serial))
    const paths = []
    let outputCurves = 0
    for (const first of graph.starts()) {
      this.#componentStart = this.#passSamples
      let path = null
      try {
        path = this.#component(first, step)
      } catch (error) {
        if (!(error instanceof ContourBudgetError) || error instanceof ContourPassBudgetError) throw error
        this.#omit('budget')
      } finally {
        this.#componentStart = null
      }
      if (!path) continue
      const count = new BezierPath(path.points).count
      if (outputCurves + count > this.maxOutputCurves) throw new ContourBudgetError('Level output curve limit reached')
      outputCurves += count
      paths.push(path)
    }
    this.stats.maxGraphVertices = Math.max(this.stats.maxGraphVertices || 0, graph.vertices)
    return paths
  }

  #component(first, step) {
    const level = step / this.steps, visibility = this.visibility
    const traced = this.#trace(first, level)
    if (!traced) return null
    const {points, closed} = traced
    if (!this.#discoverable(points, level)) { this.stats.invisibleComponents++; return null }
    const path = this.#fit(points, closed, level)
    if (!path) { this.#omit('fit'); return null }
    const patchPixels = visibility.enabled ? visibility.pixels(path.samples(), level, this.#charge) : null
    if (visibility.enabled && patchPixels < visibility.minPatchPixels) { this.stats.invisibleComponents++; return null }
    if (visibility.enabled && !finite(patchPixels)) this.stats.unknownVisibilityComponents++
    const measured = this.#measure(path, level)
    if (measured === null) return null
    this.stats.maxSampledError = Math.max(this.stats.maxSampledError || 0, measured)
    if (!this.#orient(path)) { this.#omit('orientation'); return null }
    return {
      step, closed, quality: {sampledMaxError: measured, visibilityZoom: visibility.zoom(level), patchPixels: finite(patchPixels) ? patchPixels : null},
      periodic: closed && Math.abs(points.at(-1)[0] - points[0][0]) > .5, points: path.points,
    }
  }

  #trace(first, level) {
    const graph = this.#graph, order = graph.order
    let {count, closed} = graph.walk(first)
    if (count < 2) return null
    if (count > this.maxPathVertices) { this.#omit('vertices'); return null }
    if (this.#brackets) {
      const b = this.#brackets
      const envelope = (function* () {
        for (let i = 0; i < count; i++) {
          const k = order[i] * 6
          for (let j = 0; j <= 4; j++) {
            const t = j / 4
            yield [b[k] + t * (b[k + 2] - b[k]), b[k + 1] + t * (b[k + 3] - b[k + 1])]
          }
        }
      })()
      if (!this.#discoverable(envelope, level)) { this.stats.invisibleComponents++; return null }
      for (let i = 0; i < count; i++) this.#refineRoot(order[i], level)
    }
    for (let i = 0; i < count; i++) if (graph.boundary[order[i]]) this.#snapInside(order[i])
    const points = []
    let lastX = graph.xs[order[0]]
    for (let i = 0; i < count; i++) {
      const id = order[i]
      let x = graph.xs[id]
      if (this.periodicX) x += Math.round(lastX - x)
      points.push([x, graph.ys[id]])
      lastX = x
    }
    const onEdge = id => graph.boundary[id] || graph.ys[id] === 0 || graph.ys[id] === 1 || (!this.periodicX && (graph.xs[id] === 0 || graph.xs[id] === 1))
    // Ends on a cut of plane 1 that meet in the atlas's plane: a loop the
    // cut split in that plane.
    if (!closed && count > 2 && graph.boundary[order[0]] && graph.boundary[order[count - 1]]
      && Math.hypot(points[0][0] - points[count - 1][0], points[0][1] - points[count - 1][1]) < 1e-7) {
      points[count - 1] = points[0].slice()
      closed = true
    }
    if (!closed && (!onEdge(order[0]) || !onEdge(order[count - 1]))) { this.#omit('danglingEnd'); return null }
    return {points, closed}
  }

  #measure(path, level) {
    const target = this.#fittingTolerance
    let measured = 0
    for (let i = 0; i < path.count; i++) {
      if (!path.finite(i)) { this.#omit('nonFinite'); return null }
      for (let j = 0; j <= 16; j++) {
        const error = Math.abs(this.#direct(...path.point(i, j / 16)) - level)
        if (!finite(error) || error > target) { this.#omit('validation'); return null }
        measured = Math.max(measured, error)
      }
    }
    return measured
  }

  #orient(path) {
    let vote = 0
    const n = path.count
    for (let k = 0; k < Math.min(n, 16); k++) {
      const i = Math.floor(k * n / Math.min(n, 16))
      for (const t of [.23, .51, .79]) {
        const [dx, dy] = path.derivative(i, t), length = Math.hypot(dx, dy)
        if (!length) continue
        const m = path.point(i, t), eps = Math.max(Number.EPSILON * 2, Math.min(length * .05, 1e-6))
        const l = this.#direct(m[0] - dy / length * eps, m[1] + dx / length * eps), r = this.#direct(m[0] + dy / length * eps, m[1] - dx / length * eps)
        if (finite(l) && finite(r) && Math.abs(l - r) > 1e-7) vote += Math.sign(l - r)
      }
    }
    if (vote === 0) return false
    if (vote < 0) path.reverse()
    return true
  }

  #fit(points, closed, level) {
    try {
      return this.#fitCurves(points, closed, level)
    } catch (error) {
      if (!(error instanceof ContourBudgetError)) throw error
      this.stats.unresolvedComponents = (this.stats.unresolvedComponents || 0) + 1
      return null
    }
  }

  // FieldContourBuilder's #fitCurves, unchanged.
  #fitCurves(input, closed, level) {
    const tolerance = this.#fittingTolerance, maxSegments = this.maxPathVertices
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const p of input) {
      minX = Math.min(minX, p[0])
      maxX = Math.max(maxX, p[0])
      minY = Math.min(minY, p[1])
      maxY = Math.max(maxY, p[1])
    }
    const scale = Math.hypot(maxX - minX, maxY - minY), spacing = scale * .005, points = [input[0]]
    for (let i = 1; i < input.length - 1; i++) if (Math.hypot(input[i][0] - points.at(-1)[0], input[i][1] - points.at(-1)[1]) > spacing) points.push(input[i])
    if (points.length > 1 && Math.hypot(input.at(-1)[0] - points.at(-1)[0], input.at(-1)[1] - points.at(-1)[1]) <= spacing) points.pop()
    points.push(input.at(-1))
    const tangent = this.#tangents(points, closed, scale), last = points.length - 1, result = []
    let emitted = 0
    const halves = (first, mid, end, depth) => {
      const size = points.length
      fit(first, mid, depth + 1)
      const added = points.length - size
      fit(mid + added, end + added, depth + 1)
    }
    const fit = (first, end, depth = 0) => {
      if (emitted >= maxSegments) throw new ContourBudgetError('Implicit curve output budget exhausted')
      const a = points[first], b = points[end], u = tangent(a), v = tangent(b), chord = Math.hypot(b[0] - a[0], b[1] - a[1])
      let arc = 0
      for (let i = first + 1; i <= end; i++) arc += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1])
      if ((end - first > 32 || arc > chord * 2.5) && (first + end) >> 1 > first) return halves(first, (first + end) >> 1, end, depth)
      let h = chord / 3, k = chord / 3, c
      const curve = () => BezierPath.fromTangents(a, u, h, b, v, k)
      for (let iteration = 0; iteration < 8; iteration++) {
        c = curve()
        const rows = [], errors = []
        for (const t of [1 / 3, 2 / 3]) {
          const p = c.point(0, t), e = this.#direct(...p) - level, g = this.#gradient(p, Math.max(chord * .0001, Number.EPSILON * 4))
          const [, B, C] = BezierPath.basis(t)
          errors.push(e)
          rows.push([B * (g[0] * u[0] + g[1] * u[1]), -C * (g[0] * v[0] + g[1] * v[1])])
        }
        if (Math.max(...errors.map(Math.abs)) < tolerance * .1) break
        const det = rows[0][0] * rows[1][1] - rows[0][1] * rows[1][0]
        if (!finite(det) || Math.abs(det) < 1e-30) break
        const dh = (errors[0] * rows[1][1] - errors[1] * rows[0][1]) / det, dk = (rows[0][0] * errors[1] - rows[1][0] * errors[0]) / det
        if (!finite(dh + dk)) break
        h = Math.max(chord * .01, Math.min(arc, h - dh))
        k = Math.max(chord * .01, Math.min(arc, k - dk))
      }
      c = curve()
      let valid = true, worst = 0, at = .5
      for (let j = 1; j < 16; j++) {
        const e = Math.abs(this.#direct(...c.point(0, j / 16)) - level)
        if (!finite(e)) { valid = false; break }
        if (e > worst) { worst = e; at = j / 16 }
      }
      valid &&= worst <= tolerance * .5
      if (valid) {
        const ga = this.#gradient(a, Math.max(scale * .001, Number.EPSILON * 4)), expected = Math.sign(u[0] * ga[1] - u[1] * ga[0])
        for (const t of [.23, .51, .79]) {
          const g = this.#gradient(c.point(0, t), Math.max(scale * .001, Number.EPSILON * 4)), [dx, dy] = c.derivative(0, t)
          if (expected * (dx * g[1] - dy * g[0]) < 0) { valid = false; break }
        }
      }
      if (valid) {
        emitted++
        result.push(c.points)
        return
      }
      if (end - first > 1) return halves(first, (first + end) >> 1, end, depth)
      if (depth >= 6 || chord < Number.EPSILON * 8) throw new ContourBudgetError('Implicit curve could not meet sampled accuracy target')
      let p = c.point(0, at)
      for (let j = 0; j < 12; j++) {
        const e = this.#direct(...p) - level
        if (!finite(e) || Math.abs(e) < tolerance * .1) break
        const g = this.#gradient(p, Math.max(chord * .01, Number.EPSILON * 4)), n = g[0] ** 2 + g[1] ** 2
        if (!(n > 0) || !finite(n)) break
        const d = Math.min(1, chord * .5 / (Math.abs(e) / Math.sqrt(n)))
        p = [p[0] - d * e * g[0] / n, p[1] - d * e * g[1] / n]
      }
      const g = this.#gradient(p, Math.max(chord * .001, Number.EPSILON * 4)), n = Math.hypot(...g)
      let t = n ? [-g[1] / n, g[0] / n] : u
      if (t[0] * (b[0] - a[0]) + t[1] * (b[1] - a[1]) < 0) t = t.map(x => -x)
      points.splice(end, 0, p)
      tangent.set(p, t)
      halves(first, end, end + 1, depth)
    }
    const chunks = []
    for (let i = 0; i < last; i += 32) chunks.push([i, Math.min(last, i + 32)])
    for (let i = chunks.length - 1; i >= 0; i--) {
      const before = result.length
      fit(...chunks[i])
      chunks[i] = result.splice(before)
    }
    const output = chunks.flat()
    this.#smoothJoins(output, closed, level, tolerance)
    return BezierPath.fromCurves(output)
  }

  #gradient(p, h) {
    return [(this.#direct(p[0] + h, p[1]) - this.#direct(p[0] - h, p[1])) / (2 * h), (this.#direct(p[0], p[1] + h) - this.#direct(p[0], p[1] - h)) / (2 * h)]
  }

  // The unit tangent at a thinned point, computed when a span first ends
  // there (most points never do): along the level (perpendicular to the
  // gradient), in the direction of travel between the point's original
  // neighbours; the chord direction where the gradient vanishes. A closed
  // component's ends share one. tangent.set(p, t) records an inserted knot's.
  #tangents(points, closed, scale) {
    const base = points.slice(), last = base.length - 1, index = new Map(base.map((p, i) => [p, i])), known = new Map()
    const delta = [base[last][0] - base[0][0], base[last][1] - base[0][1]]
    const compute = i => {
      const p = base[i]
      const a = i ? base[i - 1] : closed ? [base[last - 1][0] - delta[0], base[last - 1][1] - delta[1]] : p
      const b = i < last ? base[i + 1] : closed ? [base[1][0] + delta[0], base[1][1] + delta[1]] : p
      let dx = b[0] - a[0], dy = b[1] - a[1]
      const g = this.#gradient(p, Math.max(scale * .001, Number.EPSILON * 4)), n = Math.hypot(...g)
      if (n > 0 && finite(n)) {
        let x = -g[1] / n, y = g[0] / n
        if (x * dx + y * dy < 0) { x = -x; y = -y }
        dx = x
        dy = y
      }
      const length = Math.hypot(dx, dy)
      return length ? [dx / length, dy / length] : [0, 0]
    }
    const tangent = p => {
      let t = known.get(p)
      if (t) return t
      const i = index.get(p)
      t = closed && i === last ? tangent(base[0]) : compute(i)
      known.set(p, t)
      return t
    }
    tangent.set = (p, t) => known.set(p, t)
    return tangent
  }

  #smoothJoins(curves, closed, level, tolerance) {
    for (let i = closed ? 0 : 1; i < curves.length; i++) {
      const before = (i + curves.length - 1) % curves.length, aligned = BezierPath.alignJoin(curves[before], curves[i])
      if (!aligned) continue
      let safe = true
      for (const c of aligned) for (const t of [.125, .375, .625, .875]) {
        const e = Math.abs(this.#direct(...new BezierPath(c).point(0, t)) - level)
        if (!finite(e) || e > tolerance) safe = false
      }
      if (safe) [curves[before], curves[i]] = aligned
    }
  }

  // --- Lifetime ---------------------------------------------------------

  #release() {
    for (const plane of this.#planes) {
      plane.cache.clear()
      plane.locations.clear()
      plane.seedLocations.clear()
      plane.mesh.release()
      plane.visibility.release()
    }
    this.#graph.release()
    this.#ids.clear()
    this.#cuts.clear()
    this.#anchors.clear()
    this.#sample = null
    this.#toOwn = null
  }
}
