// TEMPORARY: the contour engine is still the one in src/, until it is ported
// class by class. It has no OpenLayers or proj4 imports.
import {CompactContourAtlas} from '../../src/map/reprojection/compact-contours.js'
import {ScaleField} from './field/scale_field.js'
import {AtlasDefinition} from './atlas/atlas_definition.js'
import {InlineExecutor} from '../work/inline_executor.js'

/**
 * Contour lines of a scalar field over a plane, at fixed steps (`steps`
 * levels per unit), as cubic Bézier curves, with the queries made on them.
 * Coordinates are normalized to the atlas extent ([0, 1]², x periodic when
 * `periodicX`).
 *
 * The data is plain (structured-cloneable, JSON-safe): toData() and
 * fromData() move an atlas between workers and caches.
 */
export class ContourAtlas {
  static DATA_VERSIONS = [1, 2, 3]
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
    if (!ContourAtlas.DATA_VERSIONS.includes(data?.version) || !Array.isArray(data.extent) || !Array.isArray(data.paths)) throw Error('Invalid contour atlas')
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

  toData() {
    return this.data
  }

  static fromData(data, info) {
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
   * @param options.executor where spread level work runs (only with a
   *   `descriptor`, from which other workers rebuild the field)
   * @see FieldContourBuilder for the remaining options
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
      const task = {module: import.meta.url, name: 'FieldContourBuilder', method: 'build', payload: {descriptor, options}}
      for await (const {data, stage, complete} of executor.stream(task, {priority: 'interactive', affinity: `atlas/${descriptor.key}`, pinned: true})) {
        yield ContourAtlas.fromData(data, {stage, complete})
      }
      return
    }
    const setup = distortionSetup(target, source, descriptor, transforms)
    yield* ContourAtlas.fromField(setup.field, {...options, ...setup.options, descriptor, executor})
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
 * Builds a ContourAtlas from a field, stage by stage (the contour engine's
 * passes). A stage refines the engine's mesh, extracts every level, and
 * publishes them together. When a stage's levels are expected to take long
 * and the executor has several workers, they are spread over them: each
 * gets the mesh and some levels (extractLevels), and rebuilds the field
 * from the build's descriptor.
 */
export class FieldContourBuilder {
  /** A stage whose levels are expected to take less than this is cheaper to finish in place than to spread. */
  static SPREAD_AFTER_MS = 300
  /** Chunks of levels per worker, interleaved so similarly expensive neighbouring levels land in different chunks. */
  static CHUNKS_PER_WORKER = 2
  /** Engines holding another build's mesh kept per worker, for its later chunks. */
  static MAX_EXTRACTORS = 2

  #engine
  #executor
  #descriptor
  #meta
  #context
  #levelMs = null
  #published = 0

  /**
   * @param field at(p) → number | null, or a function p → number | null
   * @param options.executor runs spread level work (default: in-process)
   * @param options.descriptor plain data from which a worker rebuilds the
   *   field (fieldFromDescriptor); without it, levels are never spread
   * @param options.meta properties added to every published atlas's data
   * @param options.context the work context, when the build runs as a task
   * @param options.extent, periodicX, steps, minZoom, maxZoom, tolerance,
   *   visibility, and engine options
   */
  constructor(field, {executor = new InlineExecutor(), descriptor = null, meta = {}, context = null,
    extent, periodicX = false, steps = 4, minZoom = -AtlasDefinition.MAX_SOURCE_ZOOM, maxZoom = AtlasDefinition.MAX_SOURCE_ZOOM, tolerance = .01, visibility = {}, ...engineOptions} = {}) {
    const sample = typeof field === 'function' ? p => field(p) ?? NaN : p => field.at(p) ?? NaN
    this.#engine = new CompactContourAtlas({...engineOptions, visibility, sample, extent, steps, minZoom, maxZoom, tolerance, periodicX})
    this.#executor = executor
    this.#descriptor = descriptor
    this.#meta = meta
    this.#context = context
  }

  /** Yields one ContourAtlas per stage; the last one has `complete` set. */
  async *stages() {
    const engine = this.#engine
    try {
      for (;;) {
        const started = performance.now(), stage = engine.beginPass()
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
              engine.stats.omittedComponents += extracted.omittedComponents
            }
          }
          if (!extracted) {
            const local = performance.now()
            extracted = FieldContourBuilder.#extract(engine, stage.steps)
            this.#levelMs = performance.now() - local
          }
          results = extracted.results
        }
        const published = engine.finishPass(stage, results)
        Object.assign(published.atlas, this.#meta)
        yield new ContourAtlas(published.atlas, {stage: published.stage, complete: published.done, stats: published.stats})
        if (published.done) return
        this.#published++
        // Refinement after the first stage is background work.
        this.#context?.setPriority?.('background')
      }
    } finally {
      engine.dispose()
    }
  }

  // A stage's levels in a few chunks per worker, in one request; null when
  // the levels cannot be spread (the build then extracts them itself).
  async #spread(stage) {
    const executor = this.#executor
    if (!this.#descriptor || !executor.remote || executor.concurrency < 2) return null
    const steps = stage.steps, count = Math.min(steps.length, executor.concurrency * FieldContourBuilder.CHUNKS_PER_WORKER)
    const mesh = this.#engine.meshState(), pass = this.#engine.pass, descriptor = this.#descriptor
    const tasks = Array.from({length: count}, (_, i) => ({
      module: import.meta.url, name: 'FieldContourBuilder', method: 'extractLevels',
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

  static #extract(engine, steps) {
    const omitted = engine.stats.omittedComponents, results = []
    for (const step of steps) {
      const result = engine.levelResult(step)
      results.push(result)
      if (result.reason) break
    }
    return {results, omittedComponents: engine.stats.omittedComponents - omitted}
  }

  // --- Work methods (run by an executor) --------------------------------

  /**
   * Builds a distortion atlas where the task runs, yielding plain stage
   * data {data, stage, complete}. Its levels are spread through the
   * context's executor. Needs context.projection(code),
   * context.transforms(from, to) and context.definitions.
   */
  static async *build({descriptor, options = {}}, context) {
    const builder = FieldContourBuilder.#fromDescriptor(descriptor, context, {...options, executor: context.executor, context})
    const key = `contour-atlas:building:${descriptor.key}`
    // Level chunks of this build landing on this worker use its engine.
    context.cache.set(key, builder.#engine)
    try {
      for await (const atlas of builder.stages()) yield {data: atlas.toData(), stage: atlas.stage, complete: atlas.complete}
    } finally {
      context.cache.delete(key)
    }
  }

  /** Extracts some levels of a stage, with the stage's mesh: {results, omittedComponents, ms}. */
  static extractLevels({descriptor, pass, mesh, steps}, context) {
    const started = performance.now()
    const extracted = FieldContourBuilder.#extract(FieldContourBuilder.#extractor(descriptor, pass, mesh, context), steps)
    extracted.ms = performance.now() - started
    return extracted
  }

  // An engine holding `pass`'s mesh: the building one on its own worker,
  // otherwise one per build (the most recent few).
  static #extractor(descriptor, pass, mesh, context) {
    const building = context.cache.get(`contour-atlas:building:${descriptor.key}`)
    if (building) return building
    let extractors = context.cache.get('contour-atlas:extractors')
    if (!extractors) context.cache.set('contour-atlas:extractors', extractors = new Map())
    let entry = extractors.get(descriptor.key)
    if (!entry) {
      entry = {engine: FieldContourBuilder.#fromDescriptor(descriptor, context).#engine, pass: null}
      extractors.set(descriptor.key, entry)
      while (extractors.size > FieldContourBuilder.MAX_EXTRACTORS) {
        const [key, old] = extractors.entries().next().value
        old.engine.dispose()
        extractors.delete(key)
      }
    }
    if (entry.pass !== pass) {
      entry.engine.loadMeshState(mesh)
      entry.pass = pass
    }
    return entry.engine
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
