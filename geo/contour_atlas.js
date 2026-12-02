import {Serializable} from '../core/serializable.js'
import {QuadtreeMesh} from '../core/quadtree_mesh.js'
import {PolylineGraph} from '../core/polyline_graph.js'
import {BezierCurve} from '../core/bezier_curve.js'
import {PairHash} from '../core/pair_hash.js'
import {InlineExecutor} from '../core/inline_executor.js'
import {CapacityError, TopologyError} from '../core/errors.js'
import {ContourBudgetError, ContourPassBudgetError} from './errors.js'
import {ContourVisibility} from './contour_visibility.js'
import {ScaleField} from './scale_field.js'
import {AtlasDefinition} from './atlas_definition.js'

const finite = Number.isFinite
const GOLDEN = .6180339887498949

/**
 * Contour lines of a scalar field over a plane, at fixed steps (`steps`
 * levels per unit), as cubic Bézier curves, with the queries made on them.
 * Coordinates are normalized to the atlas extent ([0, 1]², x periodic when
 * `periodicX`).
 *
 * The data is plain (structured-cloneable, JSON-safe): toData() and
 * fromData() move an atlas between workers and caches.
 */
export class ContourAtlas extends Serializable() {
  static TYPE = 'contour-atlas'
  static VERSION = 3
  static READS = [1, 2, 3]
  static INDEX_SIZE = 32

  #cells = null
  #segments = null

  /**
   * @param data the atlas data (see toData)
   * @param info.stage the name of the build stage this atlas is
   * @param info.complete whether no later stage refines it
   * @param info.stats build statistics, where known
   */
  constructor(data, {stage = null, complete = true, stats = null} = {}) {
    super()
    if (!ContourAtlas.READS.includes(data?.version) || !Array.isArray(data.extent) || !Array.isArray(data.paths)) throw Error('Invalid contour atlas')
    this.data = data
    this.stage = stage
    this.complete = complete
    this.stats = stats
    this.steps = data.steps ?? (data.paths.some(path => path.step === undefined && path.quarter !== undefined) ? 4 : 1)
  }

  get periodicX() {
    return !!this.data.periodicX
  }

  get paths() {
    return this.data.paths
  }

  // The data keeps the version it was built or read in.
  serialize() {
    return this.data
  }

  static deserialize(data, info) {
    return new ContourAtlas(data, info)
  }

  // --- Factories --------------------------------------------------------

  /**
   * Builds the contours of `field` (an object with at(p) → number | null,
   * or a function p → number | null), yielding one ContourAtlas per stage;
   * each is complete, and later ones refine it. Stopping the iteration
   * abandons the build.
   *
   * @param options.extent the plane's extent (the field's coordinates)
   * @param options.periodicX whether x wraps around the extent
   * @param options.steps, minZoom, maxZoom the levels: steps per unit
   * @param options.tolerance accepted field error of the final stage
   * @param options.preset, preview, coarse, medium, passes the stages
   * @param options.visibility ContourVisibility options (project, resolutionAtZoom, worldWidth…)
   * @param options.executor where spread level work runs (only with a
   *   `descriptor`, from which other workers rebuild the field)
   * and budgets: maxNodes, cacheSize, maxVertices, maxPathVertices,
   * rootIterations, extrema, highestZoom, maxSamplesPerPass,
   * maxSamplesPerComponent, maxOutputCurves, maxExtremumSeeds, maxLevels,
   * minPatchPixels. Invalid options throw here, before the first stage.
   */
  static fromField(field, options = {}) {
    return new FieldContourBuilder(field, options).stages()
  }

  /**
   * The contours of the distortion between two projections (ScaleField):
   * at each point, how many zoom levels the source is from the target.
   * With a remote executor the whole build runs there; stages arrive as
   * they are built.
   *
   * @param target the view projection
   * @param source the tile source projection, or AtlasDefinition.GROUND
   * @param options.coordinate 'target' or 'source': the atlas plane
   * @param options.definitions PROJ strings by code (atlas identity, and
   *   how other workers recreate the projections)
   * @param options.transforms (from, to) → transform function, locally
   */
  static async *fromDistortion(target, source, {executor = new InlineExecutor(), coordinate = 'target', steps = 4, definitions = {}, transforms, ...options} = {}) {
    const descriptor = distortionDescriptor(target, source, {coordinate, steps, definitions})
    if (executor.remote) {
      executor.warm?.(import.meta.url)
      const task = {module: import.meta.url, name: 'ContourAtlas', method: 'build', payload: {descriptor, options}}
      for await (const {data, stage, complete} of executor.stream(task, {priority: 'interactive', affinity: `atlas/${descriptor.key}`, pinned: true})) {
        yield ContourAtlas.fromData(data, {stage, complete})
      }
      return
    }
    const setup = distortionSetup(target, source, descriptor, transforms)
    yield* ContourAtlas.fromField(setup.field, {...options, ...setup.options, descriptor, executor})
  }

  // --- Work methods (run by an executor) --------------------------------

  /**
   * Builds a distortion atlas where the task runs, yielding plain stage
   * data {data, stage, complete}. Its levels are spread through the
   * context's executor. Needs context.projection(code),
   * context.transforms(from, to) and context.definitions.
   */
  static build(payload, context) {
    return FieldContourBuilder.build(payload, context)
  }

  /** Extracts some levels of a build's stage, with the stage's mesh: {results, omittedComponents, ms}. */
  static extractLevels(payload, context) {
    return FieldContourBuilder.extractLevels(payload, context)
  }

  // --- Queries ----------------------------------------------------------

  /**
   * The curve segments whose bounds meet `extent` (normalized coordinates;
   * for periodic atlases any x, the copies shifted into it): objects
   * {step, level, curve, oriented, originId, copyShift, bounds}.
   */
  query(extent) {
    if (!this.periodicX) return this.queryCanonical(extent)
    const [minX, minY, maxX, maxY] = extent, seen = new Set(), result = []
    for (let world = Math.floor(minX); world <= Math.floor(maxX); world++) {
      for (const s of this.queryCanonical([Math.max(0, minX - world), minY, Math.min(1, maxX - world), maxY])) {
        const key = `${s.originId}:${s.copyShift + world}`
        if (seen.has(key)) continue
        seen.add(key)
        result.push(world ? {...s, curve: s.curve.map((v, i) => i % 2 ? v : v + world), bounds: s.bounds.map((v, i) => i % 2 ? v : v + world)} : s)
      }
    }
    return result
  }

  /** As query(), within the canonical extent [0, 1]² only. */
  queryCanonical(extent) {
    const [minX, minY, maxX, maxY] = extent
    if (maxX < 0 || minX > 1 || maxY < 0 || minY > 1) return []
    this.#index()
    const [x0, y0, x1, y1] = this.#cellRange(extent), ids = new Set(), result = []
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) for (const id of this.#cells.get(y * ContourAtlas.INDEX_SIZE + x) || []) ids.add(id)
    for (const id of ids) {
      const s = this.#segments[id], b = s.bounds
      if (b[0] <= maxX && b[2] >= minX && b[1] <= maxY && b[3] >= minY) result.push(s)
    }
    return result
  }

  #cellRange(extent) {
    const size = ContourAtlas.INDEX_SIZE
    return extent.map(value => Math.max(0, Math.min(size - 1, Math.floor(value * size))))
  }

  // The spatial index, built on the first query: atlases that are only
  // passed along (worker stages, caches) are never indexed.
  #index() {
    if (this.#cells) return
    const data = this.data, size = ContourAtlas.INDEX_SIZE
    this.#cells = new Map()
    this.#segments = []
    let originals = 0
    for (const path of data.paths) for (let index = 0; index < path.curves.length; index++) {
      const input = path.curves[index], originId = originals++
      // Periodic paths stay continuous in an unwrapped chart. Index copies of
      // each curve in the canonical tile so BOTH sides of the seam are visible.
      const minX = Math.min(input[0], input[2], input[4], input[6]), maxX = Math.max(input[0], input[2], input[4], input[6])
      const first = data.periodicX ? Math.ceil(-maxX) : 0, last = data.periodicX ? Math.floor(1 - minX) : 0
      for (let shift = first; shift <= last; shift++) {
        const curve = shift ? input.map((v, i) => i % 2 ? v : v + shift) : input
        const xs = [curve[0], curve[2], curve[4], curve[6]], ys = [curve[1], curve[3], curve[5], curve[7]]
        const step = path.step ?? (path.quarter === undefined ? 0 : (this.steps === 4 ? path.quarter : path.quarter / 4)), level = step / this.steps
        const oriented = path.orientations ? path.orientations[index] === true : path.orientation === 'high-left'
        const segment = {step, level, curve, oriented, originId, copyShift: shift, bounds: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]}
        const id = this.#segments.push(segment) - 1
        const [x0, y0, x1, y1] = this.#cellRange(segment.bounds)
        for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
          const key = y * size + x
          if (!this.#cells.has(key)) this.#cells.set(key, [])
          this.#cells.get(key).push(id)
        }
      }
    }
  }
}

/**
 * Builds a ContourAtlas from a field, stage by stage, within fixed memory
 * and work budgets (private to this module: ContourAtlas.fromField).
 *
 * A stage refines a conforming quadtree mesh (QuadtreeMesh) where the field
 * bends or its domain ends, and searches it for extrema; then extracts every
 * level: the level's crossings of the mesh triangles are joined into a
 * PolylineGraph, whose polylines are fitted with cubics against the field
 * itself, validated by sampling, and oriented with higher values on the
 * left. A stage's levels are published together, in step order. Components
 * and levels that cannot be resolved within their budgets are left out and
 * counted; a stage interrupted by a pass budget never replaces a previous
 * publication.
 *
 * When a stage's levels are expected to take long and the executor has
 * several workers, they are spread over them: each gets the mesh and some
 * levels (extractLevels), and rebuilds the field from the build's
 * descriptor. Grid coordinates are integers 0…N per axis; normalized ones
 * [0, 1]².
 */
class FieldContourBuilder {
  /** A stage whose levels are expected to take less than this is cheaper to finish in place than to spread. */
  static SPREAD_AFTER_MS = 300
  /** Chunks of levels per worker, interleaved so similarly expensive neighbouring levels land in different chunks. */
  static CHUNKS_PER_WORKER = 2
  /** Builders holding another build's mesh kept per worker, for its later chunks. */
  static MAX_EXTRACTORS = 2

  /**
   * The stages: one publication per entry. Accuracy multipliers are
   * independent of the stage index.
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

  #executor
  #descriptor
  #meta
  #context
  #levelMs = null
  #published = 0

  // The field, and its grid value cache.
  #sample
  #cacheKeys
  #cacheValues
  #cacheMask
  #passSamples = 0
  #passLimit = Infinity
  #componentStart = null
  #componentLimit = Infinity

  #mesh
  // The level being extracted: its graph, and root brackets when roots are
  // refined lazily (visibility enabled), so invisible components cost no solves.
  #graph
  #brackets = null
  #refined = null
  #rootIterations = 56
  // Mesh edges cut at the domain boundary (level-independent: kept for every
  // level and pass), and the valid points boundary chords are pulled toward.
  #cuts = new Map()
  #anchors = new Map()

  /**
   * @param field at(p) → number | null, or a function p → number | null
   * @param options.executor runs spread level work (default: in-process)
   * @param options.descriptor plain data from which a worker rebuilds the
   *   field (#fromDescriptor); without it, levels are never spread
   * @param options.meta properties added to every published atlas's data
   * @param options.context the work context, when the build runs as a task
   * and the options of ContourAtlas.fromField
   */
  constructor(field, {
    executor = new InlineExecutor(), descriptor = null, meta = {}, context = null,
    extent = [0, 0, 1, 1], steps = 4, minZoom = -AtlasDefinition.MAX_SOURCE_ZOOM, maxZoom = AtlasDefinition.MAX_SOURCE_ZOOM, periodicX = false,
    preset = 'balanced', preview, coarse, medium, passes = FieldContourBuilder.passes({preset, steps, preview, coarse, medium}),
    maxNodes = 65533, cacheSize = 32768, maxVertices = 4096, rootIterations = 56, extrema = true, maxPathVertices = Math.min(2048, maxVertices),
    highestZoom = 20, tolerance = .01, maxSamplesPerPass = 4000000, maxSamplesPerComponent = 100000, maxOutputCurves = 65536,
    maxExtremumSeeds = 512, maxLevels = 4096, minScale = null, minPatchPixels = 10, visibility = {},
  } = {}) {
    const sample = typeof field === 'function' ? p => field(p) ?? NaN : p => field.at(p) ?? NaN
    if (minScale !== null) {
      if (!finite(minScale)) throw Error('Invalid minimum scale')
      minZoom = minScale
    }
    if (!finite(highestZoom) || highestZoom < 0) throw Error('Invalid highest supported zoom')
    minZoom = Math.max(minZoom, -highestZoom)
    maxZoom = Math.min(maxZoom, highestZoom)
    FieldContourBuilder.#validate({extent, tolerance, steps, minZoom, maxZoom, maxNodes, maxVertices, cacheSize, rootIterations, passes, maxPathVertices, limits: [maxSamplesPerPass, maxSamplesPerComponent, maxOutputCurves, maxExtremumSeeds, maxLevels]})
    Object.assign(this, {maxSamplesPerPass, maxSamplesPerComponent, maxOutputCurves, maxPathVertices, rootIterations, extrema: !!extrema})
    this.visibility = new ContourVisibility({extent, highestZoom, minPatchPixels, ...visibility})
    this.extent = extent.slice()
    this.steps = steps
    this.tolerance = tolerance
    this.minStep = Math.ceil(minZoom * steps)
    this.maxStep = Math.floor(maxZoom * steps)
    this.periodicX = !!periodicX
    if (this.maxStep - this.minStep + 1 > maxLevels) throw Error('Contour ladder exceeds level limit')
    this.passes = passes.map(p => ({...p}))
    this.N = 2 ** (Math.max(...passes.map(p => p.maxDepth)) + 1)
    this.stats = {samples: 0, cacheHits: 0, nodes: 1, workspaceBytes: 0}
    this.#sample = sample
    this.#cacheKeys = new Float64Array(cacheSize).fill(-1)
    this.#cacheValues = new Float64Array(cacheSize)
    this.#cacheMask = cacheSize - 1
    this.#mesh = new QuadtreeMesh({N: this.N, periodicX: this.periodicX, maxNodes, maxSeeds: maxExtremumSeeds})
    this.#graph = new PolylineGraph(maxVertices)
    if (this.visibility.enabled) {
      this.#brackets = new Float64Array(maxVertices * 6)
      this.#refined = new Uint8Array(maxVertices)
    }
    this.stats.workspaceBytes = this.#cacheKeys.byteLength + this.#cacheValues.byteLength + this.#mesh.byteLength + this.#graph.byteLength
      + (this.#brackets?.byteLength || 0) + (this.#refined?.byteLength || 0)
    this.#executor = executor
    this.#descriptor = descriptor
    this.#meta = meta
    this.#context = context
  }

  // Throws on invalid options.
  static #validate({extent, tolerance, steps, minZoom, maxZoom, maxNodes, maxVertices, cacheSize, rootIterations, passes, maxPathVertices, limits}) {
    if (extent.length !== 4 || !extent.every(finite) || !(extent[2] > extent[0] && extent[3] > extent[1])) throw Error('Invalid field or extent')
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
    for (const n of limits) if (!Number.isSafeInteger(n) || n < 1) throw Error('Invalid work limit')
  }

  /** Yields one ContourAtlas per stage; the last one has `complete` set. */
  async *stages() {
    try {
      for (;;) {
        const started = performance.now(), stage = this.#beginPass()
        let results = []
        if (stage.meshReady && !stage.reason) {
          const refined = performance.now()
          let extracted = null
          // Expected level work: the previous stage's (measured, summed over
          // the workers when spread); for the first stage, its mesh time.
          if ((this.#levelMs ?? refined - started) >= FieldContourBuilder.SPREAD_AFTER_MS) {
            extracted = await this.#spread(stage)
            if (extracted) {
              this.#levelMs = extracted.workMs
              this.stats.omittedComponents += extracted.omittedComponents
            }
          }
          if (!extracted) {
            const local = performance.now()
            extracted = this.#extractLevels(stage.steps)
            this.#levelMs = performance.now() - local
          }
          results = extracted.results
        }
        const published = this.#finishPass(stage, results)
        Object.assign(published.atlas, this.#meta)
        yield new ContourAtlas(published.atlas, {stage: published.stage, complete: published.done, stats: published.stats})
        if (published.done) return
        this.#published++
        // Refinement after the first stage is background work.
        this.#context?.setPriority?.('background')
      }
    } finally {
      this.#dispose()
    }
  }

  // A stage's levels in a few chunks per worker, in one request; null when
  // the levels cannot be spread (the build then extracts them itself).
  async #spread(stage) {
    const executor = this.#executor
    if (!this.#descriptor || !executor.remote || executor.concurrency < 2) return null
    const steps = stage.steps, count = Math.min(steps.length, executor.concurrency * FieldContourBuilder.CHUNKS_PER_WORKER)
    const mesh = this.#meshState(), pass = this.pass, descriptor = this.#descriptor
    const tasks = Array.from({length: count}, (_, i) => ({
      module: import.meta.url, name: 'ContourAtlas', method: 'extractLevels',
      payload: {descriptor, pass, mesh, steps: steps.filter((step, j) => j % count === i)},
    }))
    const chunks = await executor.runAll(tasks, {priority: this.#published ? 'background' : 'interactive'})
    const results = []
    let omittedComponents = 0, workMs = 0
    for (const chunk of chunks) {
      results.push(...chunk.results)
      omittedComponents += chunk.omittedComponents
      workMs += chunk.ms
    }
    return {results, omittedComponents, workMs}
  }

  // {step, paths} or {step, omitted: true} per step; a pass-wide budget
  // stops the list. With the components the levels left out.
  #extractLevels(steps) {
    const omitted = this.stats.omittedComponents, results = []
    for (const step of steps) {
      const result = this.#levelResult(step)
      results.push(result)
      if (result.reason) break
    }
    return {results, omittedComponents: this.stats.omittedComponents - omitted}
  }

  // --- Work methods (ContourAtlas.build, ContourAtlas.extractLevels) ----

  static async *build({descriptor, options = {}}, context) {
    const builder = FieldContourBuilder.#fromDescriptor(descriptor, context, {...options, executor: context.executor, context})
    const key = `contour-atlas:building:${descriptor.key}`
    // Level chunks of this build landing on this worker use this builder.
    context.cache.set(key, builder)
    try {
      for await (const atlas of builder.stages()) yield {data: atlas.toData(), stage: atlas.stage, complete: atlas.complete}
    } finally {
      context.cache.delete(key)
    }
  }

  static extractLevels({descriptor, pass, mesh, steps}, context) {
    const started = performance.now()
    const extracted = FieldContourBuilder.#extractor(descriptor, pass, mesh, context).#extractLevels(steps)
    extracted.ms = performance.now() - started
    return extracted
  }

  // A builder holding `pass`'s mesh: the building one on its own worker,
  // otherwise one per build (the most recent few).
  static #extractor(descriptor, pass, mesh, context) {
    const building = context.cache.get(`contour-atlas:building:${descriptor.key}`)
    if (building) return building
    let extractors = context.cache.get('contour-atlas:extractors')
    if (!extractors) context.cache.set('contour-atlas:extractors', extractors = new Map())
    let entry = extractors.get(descriptor.key)
    if (!entry) {
      entry = {builder: FieldContourBuilder.#fromDescriptor(descriptor, context), pass: null}
      extractors.set(descriptor.key, entry)
      while (extractors.size > FieldContourBuilder.MAX_EXTRACTORS) {
        const [key, old] = extractors.entries().next().value
        old.builder.#dispose()
        extractors.delete(key)
      }
    }
    if (entry.pass !== pass) {
      entry.builder.#loadMeshState(mesh)
      entry.pass = pass
    }
    return entry.builder
  }

  static #fromDescriptor(descriptor, context, options = {}) {
    const definitions = context.definitions ?? {}
    if (AtlasDefinition.of(definitions, descriptor.target) !== descriptor.targetDefinition || AtlasDefinition.of(definitions, descriptor.source) !== descriptor.sourceDefinition) {
      throw Error('Projection definition changed while preparing the atlas')
    }
    const target = context.projection(descriptor.target)
    const source = descriptor.source === AtlasDefinition.GROUND ? AtlasDefinition.GROUND : context.projection(descriptor.source)
    const setup = distortionSetup(target, source, descriptor, context.transforms)
    return new FieldContourBuilder(setup.field, {...options, ...setup.options, descriptor})
  }

  // --- Passes -----------------------------------------------------------

  get #currentPass() {
    return this.passes[this.pass] || {}
  }

  // The current pass's accepted field error.
  get #fittingTolerance() {
    return this.#currentPass.fitTolerance ?? this.tolerance * (this.#currentPass.fitToleranceMultiplier ?? (this.pass === 0 ? 4 : this.pass === 1 ? 2 : 1))
  }

  get #passSampleLimit() {
    return this.#currentPass.sampleBudget ?? this.maxSamplesPerPass
  }

  get #componentSampleLimit() {
    return this.#currentPass.componentSampleBudget ?? this.maxSamplesPerComponent
  }

  // Refines the mesh: {pass, start, reason, meshReady, steps}.
  #beginPass() {
    if (this.disposed) throw Error('Atlas disposed')
    const pass = this.passes[this.pass], start = performance.now()
    this.#resetPassStats()
    let reason = null, meshReady = false
    try {
      this.#refine(pass)
      meshReady = true
    } catch (error) {
      if (!(error instanceof ContourBudgetError || error instanceof CapacityError)) throw error
      reason = error.message
    }
    const stride = pass.levelStride ?? 1, steps = []
    for (let step = Math.ceil(this.minStep / stride) * stride; step <= this.maxStep; step += stride) steps.push(step)
    return {pass, start, reason, meshReady, steps}
  }

  #resetPassStats() {
    const pass = this.passes[this.pass], stats = this.stats
    this.visibility.zoomOffset = pass.visibilityZoomOffset ?? 0
    stats.sampleBudget = this.#passSampleLimit
    stats.componentSampleBudget = this.#componentSampleLimit
    this.passVisibilitySamples = 0
    stats.scaleStoppedSearches = 0
    stats.visibilityStoppedSearches = 0
    stats.visibilityLimitedCells = 0
    stats.visibilitySkippedExtrema = 0
    stats.invisibleComponents = 0
    stats.unknownVisibilityComponents = 0
    this.#passSamples = 0
    this.#passLimit = this.#passSampleLimit
    this.#componentLimit = this.#componentSampleLimit
    stats.omittedComponents = 0
    stats.omitReasons = {}
    stats.omittedLevels = 0
    stats.maxSampledError = 0
    stats.reusedLevels = 0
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

  // Publishes a pass's levels: {stage, atlas, done, stats}.
  #finishPass({pass, start, reason, meshReady}, results) {
    const paths = []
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
      // Keep a previously published complete level if discovery regresses and
      // its geometry still meets the NEW pass's sampled accuracy requirement.
      const previous = previousLevels.get(step)
      if (previous && previous.length > levelPaths.length) {
        const worst = this.#reusable(previous, step / this.steps)
        if (worst !== null) {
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
    const data = retained ? this.data : {
      version: 3, orientation: 'high-left', extent: this.extent.slice(), steps: this.steps, minStep: this.minStep, maxStep: this.maxStep,
      periodicX: this.periodicX, quality: this.#quality(pass, reason), paths: meshReady ? paths : [],
    }
    this.data = data
    this.pass++
    this.complete = (!!reason && pass.onBudget !== 'continue') || this.pass === this.passes.length
    this.stats.termination = reason || 'pass-complete'
    this.stats.retainedPreviousAtlas = retained
    const stats = {...this.stats, visibilitySamples: this.visibilitySamples, passVisibilitySamples: this.passVisibilitySamples, passSamples: this.#passSamples, elapsedMs: performance.now() - start}
    if (this.complete) this.#release()
    data.curveFitting = {method: 'adaptive-implicit', continuity: 'G1', tolerance: data.quality.sampledAcceptanceTolerance, certified: false}
    return {stage: pass.stage, atlas: data, done: this.complete, stats}
  }

  // The largest field error sampled along a previous pass's paths of
  // `level`, or null when they no longer meet the pass's tolerance or
  // visibility.
  #reusable(paths, level) {
    const target = this.#fittingTolerance
    let worst = 0
    for (const p of paths) for (const c of p.curves) for (let j = 0; j <= 16; j++) {
      const error = Math.abs(this.#direct(...BezierCurve.point(c, j / 16)) - level)
      if (!finite(error) || error > target) return null
      worst = Math.max(worst, error)
    }
    if (this.visibility.enabled) for (const p of paths) {
      const samples = (function* () { for (const c of p.curves) for (let j = 0; j <= 16; j++) yield BezierCurve.point(c, j / 16) })()
      if (!this.#visible(samples, level)) return null
    }
    return worst
  }

  // How a pass's atlas was built, published with it.
  #quality(pass, reason) {
    const v = this.visibility, stats = this.stats
    return {
      certified: false, minScale: this.minStep / this.steps, minPatchPixels: v.minPatchPixels, visibilityPruning: 'sampled-envelope',
      visibilityHighestZoom: v.highestZoom, visibilityZoomOffset: v.zoomOffset, effectiveVisibilityHighestZoom: Math.max(0, v.highestZoom - v.zoomOffset),
      visibilityMetric: 'target-axis-span', unknownVisibilityComponents: stats.unknownVisibilityComponents, discovery: 'stencil-and-local-extremum-search',
      requestedTolerance: this.tolerance, sampledAcceptanceTolerance: this.#fittingTolerance, levelStride: pass.levelStride ?? 1, stage: pass.stage,
      sampledMaxError: stats.maxSampledError, reusedLevels: stats.reusedLevels, omittedComponents: stats.omittedComponents,
      omittedLevels: stats.omittedLevels, discoveryLimited: !!stats.omittedExtremumSeeds, termination: reason || 'pass-complete',
    }
  }

  // --- Field ------------------------------------------------------------

  // The field at a point of its extent, NaN where undefined; charged to the
  // pass's and the current component's sample budgets.
  #evaluate(point) {
    if (this.#passSamples >= this.#passLimit) throw new ContourPassBudgetError('Pass sample limit reached')
    if (this.#componentStart !== null && this.#passSamples - this.#componentStart >= this.#componentLimit) throw new ContourBudgetError('Component sample limit reached')
    this.#passSamples++
    this.stats.samples++
    try {
      return this.#sample(point)
    } catch (error) {
      if (error instanceof ContourBudgetError) throw error
      this.stats.evaluationFailures = (this.stats.evaluationFailures || 0) + 1
      return NaN
    }
  }

  // The field at grid point (x, y), cached.
  #value(x, y) {
    if (this.periodicX) x = ((x % this.N) + this.N) % this.N
    const key = y * (this.N + 1) + x, slot = PairHash.of(x, y) & this.#cacheMask
    if (this.#cacheKeys[slot] === key) {
      this.stats.cacheHits++
      return this.#cacheValues[slot]
    }
    const e = this.extent, v = this.#evaluate([e[0] + x / this.N * (e[2] - e[0]), e[1] + y / this.N * (e[3] - e[1])])
    this.#cacheKeys[slot] = key
    this.#cacheValues[slot] = finite(v) ? v : NaN
    return this.#cacheValues[slot]
  }

  // The field at normalized point (x, y), uncached.
  #direct(x, y) {
    if (this.periodicX) x -= Math.floor(x)
    const e = this.extent, v = this.#evaluate([e[0] + x * (e[2] - e[0]), e[1] + y * (e[3] - e[1])])
    return finite(v) ? v : NaN
  }

  #chargeVisibility() {
    if (this.passVisibilitySamples >= this.#passSampleLimit) throw new ContourPassBudgetError('Pass visibility evaluation limit reached')
    this.passVisibilitySamples++
    this.visibilitySamples++
  }

  #visible(points, level, safety = 1) {
    return this.visibility.visible(points, level, () => this.#chargeVisibility(), safety)
  }

  // --- Mesh -------------------------------------------------------------

  // Splits cells where the field bends (a 9-point stencil) or its domain
  // ends, down to the pass's depths; searches extrema; then bounds every
  // leaf by the values of its whole conforming boundary.
  #refine(pass) {
    const mesh = this.#mesh, steps = this.steps
    const tolerance = pass.meshTolerance ?? (pass.tolerance ?? this.tolerance * (pass.toleranceMultiplier ?? 1)) / steps
    let depthLimited = 0
    mesh.refine((node, x, y, size, depth) => {
      const h = size / 2
      const coords = [[x, y], [x + size, y], [x + size, y + size], [x, y + size], [x + h, y], [x + size, y + h], [x + h, y + size], [x, y + h], [x + h, y + h]]
      const v = coords.map(p => this.#value(...p)), valid = v.filter(finite), mixed = valid.length > 0 && valid.length < 9
      let error = 0
      if (valid.length === 9) {
        const deviations = [v[4] - (v[0] + v[1]) / 2, v[5] - (v[1] + v[2]) / 2, v[6] - (v[2] + v[3]) / 2, v[7] - (v[3] + v[0]) / 2, v[8] - (v[0] + v[1] + v[2] + v[3]) / 4]
        error = Math.max(...deviations.map(Math.abs))
      }
      // Below the visibility threshold, stop discovering features contained
      // inside this cell. Existing crossing contours are still extracted/fitted.
      const visible = depth < pass.minimumDepth || !valid.length || !this.visibility.enabled
        || this.#visible(coords.map(p => [p[0] / this.N, p[1] / this.N]), Math.max(...valid) + tolerance, this.visibility.discoverySafety)
      if (!visible) this.stats.visibilityLimitedCells++
      const shouldSplit = depth < pass.minimumDepth || (visible && ((mixed && (depth < pass.boundaryDepth || Math.max(...valid) - Math.min(...valid) > .25 / steps)) || error > tolerance))
      if (shouldSplit && depth >= pass.maxDepth) depthLimited++
      mesh.setInterval(node, mixed ? -Infinity : valid.length ? Math.min(...valid) - tolerance : Infinity, mixed ? Infinity : valid.length ? Math.max(...valid) + tolerance : -Infinity)
      return shouldSplit && depth < pass.maxDepth
    })
    if (pass.extrema ?? this.extrema) this.#findExtrema(pass)
    else {
      mesh.clearSeeds()
      this.stats.extremumSeeds = 0
    }
    // Neighbor subdivision can expose an edge extremum outside a coarse
    // leaf's stencil range. Bounds must include the conforming boundary.
    mesh.intervals((node, x, y, size) => {
      const center = mesh.center(node, x, y, size), values = [center[2] ?? this.#value(center[0], center[1])]
      for (let side = 0; side < 4; side++) for (const p of mesh.edgePoints(x, y, size, side)) values.push(p[2] ?? this.#value(...p))
      const valid = values.filter(finite), mixed = valid.length && valid.length < values.length
      return [mixed ? -Infinity : valid.length ? Math.min(...valid) - tolerance : Infinity, mixed ? Infinity : valid.length ? Math.max(...valid) + tolerance : -Infinity]
    })
    this.stats.nodes = mesh.nodes
    this.stats.depthLimited = depthLimited
  }

  // Optimize only flagged deep cells and stencil-bracketed interior extrema.
  // Edge extrema are shared by BOTH cells, preserving mesh conformity.
  // Searches are kept across passes (null: searched, none found). A seed's
  // id is stable, so cached boundary cuts keyed by it stay valid.
  #findExtrema(pass) {
    const {steps, N} = this, mesh = this.#mesh
    mesh.walk((node, x, y, size, depth) => {
      if (mesh.seedsFull) { this.#omitSeed(); return false }
      if (!mesh.isLeaf(node)) return true
      if (this.visibility.enabled) {
        const h = size / 2, values = [this.#value(x, y), this.#value(x + size, y), this.#value(x, y + size), this.#value(x + size, y + size), this.#value(x + h, y + h)].filter(finite)
        if (values.length && !this.#visible([[x / N, y / N], [(x + size) / N, y / N], [(x + size) / N, (y + size) / N], [x / N, (y + size) / N]], Math.max(...values) + .25 / steps, this.visibility.discoverySafety)) {
          this.stats.visibilitySkippedExtrema++
          return false
        }
      }
      if (depth >= pass.maxDepth - 1 && !this.#seedEdges(x, y, size)) return false
      this.#seedCenter(node, x, y, size)
      return false
    })
    this.stats.extremumSeeds = mesh.seedCount
  }

  #omitSeed() {
    this.stats.omittedExtremumSeeds = (this.stats.omittedExtremumSeeds || 0) + 1
  }

  // A mesh seed at [x, y, value], or null (counted) when the mesh is full.
  #addSeed(point) {
    const seed = this.#mesh.addSeed(point)
    if (!seed) this.#omitSeed()
    return seed
  }

  // Seeds the extrema strictly inside a leaf's grid edge segments, each
  // segment searched once. False when the mesh's seeds ran out.
  #seedEdges(x, y, size) {
    const mesh = this.#mesh, steps = this.steps
    for (let side = 0; side < 4; side++) {
      const edge = mesh.gridEdgePoints(x, y, size, side)
      for (let i = 0; i < edge.length - 1; i++) {
        if (mesh.seedsFull) return false
        const p = edge[i], q = edge[i + 1]
        if (mesh.edgeSearched(p, q)) continue
        mesh.setEdgeSeed(p, q, null)
        const pv = this.#value(...p), qv = this.#value(...q)
        if (!finite(pv) || !finite(qv)) continue
        for (const sign of [1, -1]) {
          const seed = this.#edgeExtremum(p, q, sign), bound = sign === 1 ? Math.min(pv, qv) : Math.max(pv, qv)
          if (finite(seed[2]) && sign * (bound - seed[2]) > .002 / steps) {
            const created = this.#addSeed(seed)
            if (created) mesh.setEdgeSeed(p, q, created)
            break
          }
        }
      }
    }
    return true
  }

  // The minimum (sign 1) or maximum (-1) of the field on grid segment p–q,
  // by golden-section search: [x, y, value]. Stops early beyond the
  // ladder's levels, or where a minimum's surroundings are too small to see.
  #edgeExtremum(p, q, sign) {
    const {steps, minStep, maxStep, N} = this
    const f = t => this.#direct((p[0] + t * (q[0] - p[0])) / N, (p[1] + t * (q[1] - p[1])) / N)
    let a = 0, b = 1, c = b - (b - a) * GOLDEN, d = a + (b - a) * GOLDEN, fc = f(c), fd = f(d)
    for (let i = 0; i < 24; i++) {
      if ((sign === 1 && Math.min(fc, fd) < minStep / steps - .001 / steps) || (sign === -1 && Math.max(fc, fd) > maxStep / steps + .001 / steps)) {
        this.stats.scaleStoppedSearches++
        break
      }
      if (sign === 1 && this.visibility.enabled && i % 4 === 0 && finite(fc) && finite(fd)) {
        const region = []
        for (let j = 0; j <= 4; j++) {
          const t = a + (b - a) * j / 4
          region.push([(p[0] + t * (q[0] - p[0])) / N, (p[1] + t * (q[1] - p[1])) / N])
        }
        if (!this.#visible(region, Math.min(fc, fd), this.visibility.discoverySafety)) {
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

  // Seeds a leaf's interior extremum when its centre is below (or above)
  // all its corners: found by pattern search from the centre, searched once.
  #seedCenter(node, x, y, size) {
    const mesh = this.#mesh, {steps, minStep, maxStep, N} = this, h = size / 2
    if (mesh.centerSearched(node)) return
    mesh.setCenterSeed(node, null)
    const v = this.#value(x + h, y + h), corners = [this.#value(x, y), this.#value(x + size, y), this.#value(x, y + size), this.#value(x + size, y + size)]
    if (!finite(v) || !corners.every(finite)) return
    const sign = v < Math.min(...corners) ? 1 : v > Math.max(...corners) ? -1 : 0
    if (!sign) return
    let best = [x + h, y + h, v], step = h / 2
    for (let i = 0; i < 80 && step > size * 1e-5; i++) {
      if ((sign === 1 && best[2] < minStep / steps - .001 / steps) || (sign === -1 && best[2] > maxStep / steps + .001 / steps)) {
        this.stats.scaleStoppedSearches++
        break
      }
      if (sign === 1 && this.visibility.enabled && i % 4 === 0) {
        const r = step * 2, region = [[-r, -r], [r, -r], [r, r], [-r, r]].map(([dx, dy]) => [(best[0] + dx) / N, (best[1] + dy) / N])
        if (!this.#visible(region, best[2], this.visibility.discoverySafety)) {
          this.stats.visibilityStoppedSearches++
          break
        }
      }
      let improved = false
      for (const [dx, dy] of [[-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]]) {
        const px = best[0] + dx * step, py = best[1] + dy * step
        if (px <= x || px >= x + size || py <= y || py >= y + size) continue
        const value = this.#direct(px / N, py / N)
        if (finite(value) && sign * (value - best[2]) < 0) { best = [px, py, value]; improved = true }
      }
      if (!improved) step /= 2
    }
    if (sign * (v - best[2]) > .002 / steps) {
      const created = this.#addSeed(best)
      if (created) mesh.setCenterSeed(node, created)
    }
  }

  // The refined mesh and extremum seeds (transferable), for builders that
  // extract levels of this pass.
  #meshState() {
    return {pass: this.pass, ...this.#mesh.state()}
  }

  #loadMeshState(state) {
    this.pass = state.pass
    this.#mesh.loadState(state)
    this.#resetPassStats()
  }

  // --- Marching triangles -------------------------------------------------

  // Adds a mesh triangle's crossings of `level` ([x, y, value] grid points)
  // to the graph: a vertex where the level crosses an edge (found once per
  // edge and level, keyed by the edge's mesh points, so neighbouring
  // triangles share it), connected across the triangle. Where the field is
  // undefined, edges are cut at the domain boundary, and the chord between
  // two cuts can carry a crossing too.
  #march(points, level, serial) {
    const crossings = [], boundaryPoints = [], mesh = this.#mesh
    for (let i = 0; i < 3; i++) {
      const p = points[i], q = points[(i + 1) % 3]
      if (!finite(p[2]) && !finite(q[2])) continue
      if (finite(p[2]) !== finite(q[2])) {
        // The key stays that of the original mesh edge after boundary clipping.
        // The domain boundary does not depend on the level: cut each mesh edge
        // once and reuse it for every level and pass.
        const keys = [mesh.vertexKey(p), mesh.vertexKey(q)], pValid = finite(p[2])
        const cutKey = keys[0] < keys[1] ? `${keys[0]}:${keys[1]}` : `${keys[1]}:${keys[0]}`
        let cut = this.#cuts.get(cutKey)
        if (!cut) {
          cut = this.#clip(pValid ? p : q, pValid ? q : p)
          this.#cuts.set(cutKey, cut)
        }
        boundaryPoints.push(cut)
        const id = this.#root(pValid ? p : cut, pValid ? cut : q, level, false, keys)
        if (id >= 0) crossings.push(id)
      } else {
        const id = this.#root(p, q, level)
        if (id >= 0) crossings.push(id)
      }
    }
    if (boundaryPoints.length === 2) {
      const id = this.#root(boundaryPoints[0], boundaryPoints[1], level, true, [-serial - 1, -serial - 1])
      // The chord between two boundary cuts can leave a curved domain: keep a
      // valid vertex of this triangle to pull the endpoint back inside.
      if (id >= 0) {
        crossings.push(id)
        const anchor = points.find(p => finite(p[2]))
        this.#anchors.set(id, [anchor[0] / this.N, anchor[1] / this.N])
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

  // Canonical edge root: identical brackets and evaluation order on both
  // sides. A guarded secant prevents Newton jumping to another component.
  #root(p, q, level, boundary = false, customKeys = null) {
    let ka = customKeys?.[0] ?? this.#mesh.vertexKey(p), kb = customKeys?.[1] ?? this.#mesh.vertexKey(q)
    if (ka > kb) { [p, q] = [q, p]; [ka, kb] = [kb, ka] }
    const ax = p[0] / this.N, ay = p[1] / this.N, bx = q[0] / this.N, by = q[1] / this.N, av = p[2], bv = q[2]
    if (!finite(av) || !finite(bv) || (av >= level) === (bv >= level)) return -1
    // Root lookup first; expensive edge solves happen only once per level.
    const found = this.#graph.find(ka, kb)
    if (found >= 0) return found
    const t = (level - av) / (bv - av)
    let x = ax + t * (bx - ax), y = ay + t * (by - ay)
    if (!this.#brackets) [x, y] = this.#solveRoot(ax, ay, bx, by, av, bv, level)
    const id = this.#graph.add(ka, kb, this.#wrap(x), y, boundary)
    if (this.#brackets) {
      this.#brackets.set([ax, ay, bx, by, av, bv], id * 6)
      this.#refined[id] = 0
    }
    return id
  }

  #solveRoot(ax, ay, bx, by, av, bv, level) {
    // Illinois regula falsi: superlinear on smooth fields, always bracketed.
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

  // Solves a bracketed vertex's root (once).
  #refineRoot(id, level) {
    if (!this.#brackets || this.#refined[id]) return
    const i = id * 6, b = this.#brackets, [x, y] = this.#solveRoot(b[i], b[i + 1], b[i + 2], b[i + 3], b[i + 4], b[i + 5], level)
    this.#graph.move(id, this.#wrap(x), y)
    this.#refined[id] = 1
  }

  // Pulls a boundary vertex back inside the field's domain: bisects from an
  // invalid endpoint toward its triangle's valid vertex.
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

  // The domain boundary on segment valid–invalid (grid points).
  #clip(valid, invalid) {
    let a = valid.slice(), b = invalid.slice()
    for (let i = 0; i < 32; i++) {
      const x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2, v = this.#direct(x / this.N, y / this.N)
      if (finite(v)) a = [x, y, v]
      else b = [x, y, NaN]
    }
    return a
  }

  // --- Levels -----------------------------------------------------------

  #omit(reason) {
    this.stats.omittedComponents++
    this.stats.omitReasons[reason] = (this.stats.omitReasons[reason] || 0) + 1
  }

  // One level's paths: the graph of its crossings, walked; each component
  // traced, fitted, validated and oriented.
  #extract(step) {
    const level = step / this.steps, graph = this.#graph
    graph.reset()
    this.#anchors.clear()
    this.#rootIterations = this.#currentPass.rootIterations ?? this.rootIterations
    this.#mesh.triangles(level, (x, y) => this.#value(x, y), (points, serial) => this.#march(points, level, serial))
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
      if (outputCurves + path.curves.length > this.maxOutputCurves) throw new ContourBudgetError('Level output curve limit reached')
      outputCurves += path.curves.length
      paths.push(path)
    }
    this.stats.maxGraphVertices = Math.max(this.stats.maxGraphVertices || 0, graph.vertices)
    return paths
  }

  // The path of the component through graph vertex `first`, or null when it
  // is left out (counted) or too small to see.
  #component(first, step) {
    const level = step / this.steps, visibility = this.visibility
    const traced = this.#trace(first, level)
    if (!traced) return null
    const {points, closed} = traced
    if (!this.#visible(points, level, visibility.discoverySafety)) { this.stats.invisibleComponents++; return null }
    const curves = this.#fit(points, closed, level)
    if (!curves) { this.#omit('fit'); return null }
    const display = (function* () { for (const c of curves) for (let j = 0; j <= 16; j++) yield BezierCurve.point(c, j / 16) })()
    const patchPixels = visibility.enabled ? visibility.pixels(display, level, () => this.#chargeVisibility()) : null
    if (visibility.enabled && patchPixels < visibility.minPatchPixels) { this.stats.invisibleComponents++; return null }
    if (visibility.enabled && !finite(patchPixels)) this.stats.unknownVisibilityComponents++
    const measured = this.#measure(curves, level)
    if (measured === null) return null
    this.stats.maxSampledError = Math.max(this.stats.maxSampledError || 0, measured)
    if (!this.#orient(curves)) { this.#omit('orientation'); return null }
    return {
      step, closed, quality: {sampledMaxError: measured, visibilityZoom: visibility.zoom(level), patchPixels: finite(patchPixels) ? patchPixels : null},
      orientation: 'high-left', periodic: closed && Math.abs(points.at(-1)[0] - points[0][0]) > .5, orientations: curves.map(() => true), curves,
    }
  }

  // Walks the component through `first` into points (normalized, x
  // unwrapped along a periodic path): {points, closed}, or null when it is
  // left out or invisible. Bracketed roots are solved only once the
  // component's envelope is known to be visible.
  #trace(first, level) {
    const graph = this.#graph, {count, closed} = graph.walk(first), order = graph.order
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
      if (!this.#visible(envelope, level, this.visibility.discoverySafety)) { this.stats.invisibleComponents++; return null }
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
    // An open path ends on the domain boundary or the extent's edge.
    const onEdge = id => graph.boundary[id] || graph.ys[id] === 0 || graph.ys[id] === 1 || (!this.periodicX && (graph.xs[id] === 0 || graph.xs[id] === 1))
    if (!closed && (!onEdge(order[0]) || !onEdge(order[count - 1]))) { this.#omit('danglingEnd'); return null }
    return {points, closed}
  }

  // The largest field error sampled along the curves, or null (counted)
  // when one exceeds the pass's tolerance or is not finite.
  #measure(curves, level) {
    const target = this.#fittingTolerance
    let measured = 0
    for (const c of curves) {
      if (!c.every(finite)) { this.#omit('nonFinite'); return null }
      for (let j = 0; j <= 16; j++) {
        const error = Math.abs(this.#direct(...BezierCurve.point(c, j / 16)) - level)
        if (!finite(error) || error > target) { this.#omit('validation'); return null }
        measured = Math.max(measured, error)
      }
    }
    return measured
  }

  // Orients a path's curves with higher values on the left, reversing the
  // whole path (never single curves: that would break its continuity).
  // Votes over well-separated normal probes, since a single probe near a
  // critical point can be dominated by coordinate rounding. False when
  // undecided.
  #orient(curves) {
    let vote = 0
    for (let k = 0; k < Math.min(curves.length, 16); k++) {
      const curve = curves[Math.floor(k * curves.length / Math.min(curves.length, 16))]
      for (const t of [.23, .51, .79]) {
        const [dx, dy] = BezierCurve.derivative(curve, t), length = Math.hypot(dx, dy)
        if (!length) continue
        const m = BezierCurve.point(curve, t), eps = Math.max(Number.EPSILON * 2, Math.min(length * .05, 1e-6))
        const l = this.#direct(m[0] - dy / length * eps, m[1] + dx / length * eps), r = this.#direct(m[0] + dy / length * eps, m[1] - dx / length * eps)
        if (finite(l) && finite(r) && Math.abs(l - r) > 1e-7) vote += Math.sign(l - r)
      }
    }
    if (vote === 0) return false
    if (vote < 0) {
      curves.reverse()
      for (let i = 0; i < curves.length; i++) {
        const c = curves[i]
        curves[i] = [c[6], c[7], c[4], c[5], c[2], c[3], c[0], c[1]]
      }
    }
    return true
  }

  // Fits a traced component; a component that cannot be fitted within its
  // budgets is left out (a budget alone does not establish noise).
  #fit(points, closed, level) {
    try {
      return this.#fitCurves(points, closed, level)
    } catch (error) {
      if (!(error instanceof ContourBudgetError)) throw error
      this.stats.unresolvedComponents = (this.stats.unresolvedComponents || 0) + 1
      return null
    }
  }

  // Fits cubics directly to a traced component (normalized points; a
  // closed one repeats its first point), against the field itself: each
  // span is accepted by the field, or subdivided. ContourBudgetError beyond
  // maxPathVertices curves.
  #fitCurves(input, closed, level) {
    const tolerance = this.#fittingTolerance, maxSegments = this.maxPathVertices
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity
    for (const p of input) {
      minX = Math.min(minX, p[0])
      maxX = Math.max(maxX, p[0])
      minY = Math.min(minY, p[1])
      maxY = Math.max(maxY, p[1])
    }
    // Thin the points to a fraction of the component's size.
    const scale = Math.hypot(maxX - minX, maxY - minY), spacing = scale * .005, points = [input[0]]
    for (let i = 1; i < input.length - 1; i++) if (Math.hypot(input[i][0] - points.at(-1)[0], input[i][1] - points.at(-1)[1]) > spacing) points.push(input[i])
    points.push(input.at(-1))
    const tangents = this.#tangents(points, closed, scale), last = points.length - 1, result = []
    let emitted = 0
    // Fits points[first…end] (a span), or its halves; a span may insert
    // knots, so the second half is shifted by what the first one added.
    const halves = (first, mid, end, depth) => {
      const size = points.length
      fit(first, mid, depth + 1)
      const added = points.length - size
      fit(mid + added, end + added, depth + 1)
    }
    const fit = (first, end, depth = 0) => {
      if (emitted >= maxSegments) throw new ContourBudgetError(`Implicit curve output budget exhausted at level ${level}; component extent ${maxX - minX} x ${maxY - minY} normalized (diagonal ${scale})`)
      const a = points[first], b = points[end], u = tangents[first], v = tangents[end], chord = Math.hypot(b[0] - a[0], b[1] - a[1])
      let arc = 0
      for (let i = first + 1; i <= end; i++) arc += Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1])
      if ((end - first > 32 || arc > chord * 2.5) && (first + end) >> 1 > first) return halves(first, (first + end) >> 1, end, depth)
      // Handle lengths h, k along the end tangents: Newton on the field
      // error at t = 1/3 and 2/3.
      let h = chord / 3, k = chord / 3, c
      const curve = () => [...a, a[0] + u[0] * h, a[1] + u[1] * h, b[0] - v[0] * k, b[1] - v[1] * k, ...b]
      for (let iteration = 0; iteration < 8; iteration++) {
        c = curve()
        const rows = [], errors = []
        for (const t of [1 / 3, 2 / 3]) {
          const p = BezierCurve.point(c, t), e = this.#direct(...p) - level, g = this.#gradient(p, Math.max(chord * .0001, Number.EPSILON * 4))
          const B = 3 * (1 - t) ** 2 * t, C = 3 * (1 - t) * t * t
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
      // Accept: within half the tolerance at 15 samples, and turning the
      // same way as the field's gradient along its length.
      let valid = true, worst = 0, at = .5
      for (let j = 1; j < 16; j++) {
        const e = Math.abs(this.#direct(...BezierCurve.point(c, j / 16)) - level)
        if (!finite(e)) { valid = false; break }
        if (e > worst) { worst = e; at = j / 16 }
      }
      valid &&= worst <= tolerance * .5
      if (valid) {
        const ga = this.#gradient(a, Math.max(scale * .001, Number.EPSILON * 4)), expected = Math.sign(u[0] * ga[1] - u[1] * ga[0])
        for (const t of [.23, .51, .79]) {
          const g = this.#gradient(BezierCurve.point(c, t), Math.max(scale * .001, Number.EPSILON * 4)), [dx, dy] = BezierCurve.derivative(c, t)
          if (expected * (dx * g[1] - dy * g[0]) < 0) { valid = false; break }
        }
      }
      if (valid) {
        emitted++
        result.push(c)
        return
      }
      if (end - first > 1) return halves(first, (first + end) >> 1, end, depth)
      // Successful fits need depth 2 at most; failing fragments (near singular
      // points) would otherwise subdivide exponentially before giving up.
      if (depth >= 6 || chord < Number.EPSILON * 8) throw new ContourBudgetError('Implicit curve could not meet sampled accuracy target')
      // Insert a corrected knot only when a one-edge span fails validation.
      let p = BezierCurve.point(c, at)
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
      tangents.splice(end, 0, t)
      halves(first, end, end + 1, depth)
    }
    // Fit ranges right to left so insertion cannot invalidate unvisited indices.
    // Reversal is undone without reversing each segment's travel direction.
    const chunks = []
    for (let i = 0; i < last; i += 32) chunks.push([i, Math.min(last, i + 32)])
    for (let i = chunks.length - 1; i >= 0; i--) {
      const before = result.length
      fit(...chunks[i])
      chunks[i] = result.splice(before)
    }
    const output = chunks.flat()
    this.#smoothJoins(output, closed, level, tolerance)
    return output
  }

  // The field's central-difference gradient at normalized point p, step h.
  #gradient(p, h) {
    return [(this.#direct(p[0] + h, p[1]) - this.#direct(p[0] - h, p[1])) / (2 * h), (this.#direct(p[0], p[1] + h) - this.#direct(p[0], p[1] - h)) / (2 * h)]
  }

  // Unit tangents at the points: along the level (perpendicular to the
  // gradient), in the direction of travel; the chord direction where the
  // gradient vanishes. A closed component's ends share one.
  #tangents(points, closed, scale) {
    const last = points.length - 1, delta = [points[last][0] - points[0][0], points[last][1] - points[0][1]], tangents = []
    for (let i = 0; i <= last; i++) {
      const p = points[i]
      const a = i ? points[i - 1] : closed ? [points[last - 1][0] - delta[0], points[last - 1][1] - delta[1]] : p
      const b = i < last ? points[i + 1] : closed ? [points[1][0] + delta[0], points[1][1] + delta[1]] : p
      let dx = b[0] - a[0], dy = b[1] - a[1]
      const g = this.#gradient(p, Math.max(scale * .001, Number.EPSILON * 4)), n = Math.hypot(...g)
      if (n > 0 && finite(n)) {
        let x = -g[1] / n, y = g[0] / n
        if (x * dx + y * dy < 0) { x = -x; y = -y }
        dx = x
        dy = y
      }
      const length = Math.hypot(dx, dy)
      tangents.push(length ? [dx / length, dy / length] : [0, 0])
    }
    if (closed) tangents[last] = tangents[0]
    return tangents
  }

  // Harmonizes the rare join whose differently sized handles round to
  // noticeably different directions at coordinate precision limits, where
  // the field accepts it.
  #smoothJoins(curves, closed, level, tolerance) {
    for (let i = closed ? 0 : 1; i < curves.length; i++) {
      const a = curves[(i + curves.length - 1) % curves.length], b = curves[i]
      const u = [a[6] - a[4], a[7] - a[5]], v = [b[2] - b[0], b[3] - b[1]], n = Math.hypot(...u), m = Math.hypot(...v)
      if (!(n && m && (u[0] * v[0] + u[1] * v[1]) / (n * m) < .999999)) continue
      const dx = u[0] / n + v[0] / m, dy = u[1] / n + v[1] / m, f = Math.min(n, m) / Math.hypot(dx, dy)
      const grid = 2 ** (Math.floor(Math.log2(Math.max(Math.abs(a[6]), Math.abs(a[7]), Math.abs(b[0]), Math.abs(b[1]), Number.MIN_VALUE))) - 51)
      const rx = Math.round(dx * f / grid) * grid, ry = Math.round(dy * f / grid) * grid
      const ac = a.slice(), bc = b.slice()
      ac[4] = ac[6] - rx
      ac[5] = ac[7] - ry
      bc[2] = b[0] + rx
      bc[3] = b[1] + ry
      let safe = true
      for (const c of [ac, bc]) for (const t of [.125, .375, .625, .875]) {
        const e = Math.abs(this.#direct(...BezierCurve.point(c, t)) - level)
        if (!finite(e) || e > tolerance) safe = false
      }
      if (safe) {
        a[4] = ac[4]
        a[5] = ac[5]
        b[2] = bc[2]
        b[3] = bc[3]
      }
    }
  }

  // --- Lifetime ---------------------------------------------------------

  #release() {
    this.#cacheKeys = null
    this.#cacheValues = null
    this.#sample = null
    this.#mesh.release()
    this.#graph.release()
    this.#brackets = null
    this.#refined = null
    this.#cuts.clear()
    this.#anchors.clear()
    this.visibility.project = null
    this.visibility.resolutionAtZoom = null
  }

  #dispose() {
    if (this.disposed) return
    this.#release()
    this.data = null
    this.disposed = true
  }
}

// What identifies a distortion atlas, as plain data.
function distortionDescriptor(target, source, {coordinate, steps, definitions}) {
  const ground = source === AtlasDefinition.GROUND
  const targetCode = target.getCode(), sourceCode = ground ? AtlasDefinition.GROUND : source.getCode()
  const targetDefinition = AtlasDefinition.of(definitions, targetCode), sourceDefinition = AtlasDefinition.of(definitions, sourceCode)
  if (!targetDefinition || !sourceDefinition) throw Error('Unsupported contour projection')
  // Ground atlases (the ellipsoid as source) are always in target coordinates.
  const plane = coordinate === 'source' && !ground ? 'source' : 'target'
  return {
    kind: 'distortion', target: targetCode, source: sourceCode, coordinate: plane, steps, targetDefinition, sourceDefinition,
    key: `${plane}:steps=${steps}:${targetDefinition}:${sourceDefinition}`,
  }
}

// The field and engine options of a distortion atlas, and the properties
// its data carries.
function distortionSetup(target, source, descriptor, transforms) {
  const plane = descriptor.coordinate === 'source' ? source : target
  const extent = plane.getExtent()
  if (!extent) throw Error('Contour coordinate projection requires a finite extent')
  const field = new ScaleField(target, source, {transforms, coordinate: descriptor.coordinate})
  const targetExtent = target.getExtent(), toTarget = plane === target ? null : transforms(plane, target)
  // The field's domain (ScaleField) is where the atlas is needed; the
  // visibility only prunes contours too small to see at their zoom.
  const visibility = {
    project: toTarget ? p => toTarget(p, undefined, p.length) : p => p,
    resolutionAtZoom: z => (targetExtent ? Math.max(targetExtent[2] - targetExtent[0], targetExtent[3] - targetExtent[1]) : Math.max(extent[2] - extent[0], extent[3] - extent[1])) / 256 / 2 ** z,
    worldWidth: target.canWrapX() && targetExtent ? targetExtent[2] - targetExtent[0] : 0,
  }
  return {
    field,
    options: {
      extent, periodicX: plane.canWrapX(), steps: descriptor.steps, visibility,
      meta: {
        target: descriptor.target, source: descriptor.source, coordinateProjection: plane === target ? descriptor.target : descriptor.source,
        targetDefinition: descriptor.targetDefinition, sourceDefinition: descriptor.sourceDefinition, highestSourceZoom: AtlasDefinition.MAX_SOURCE_ZOOM,
      },
    },
  }
}
