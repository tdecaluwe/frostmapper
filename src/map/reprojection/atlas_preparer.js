// TEMPORARY bridge: prepares contour atlases (geo/contour_atlas.js) on the
// current worker pool (prepare → stages through onUpdate, then the complete
// atlas data) with a localStorage cache, until the cache and map packages
// own both.
import {get,getTransform} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../projections/index.js?v=antarctica-v1'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
import {PoolExecutor} from '../../workers/pool_executor.js'
import {ContourAtlas} from '../../../geo/contour_atlas.js'
import {DistortionField} from '../../../geo/distortion_field.js'

// The cache's revision: a change rebuilds every cached atlas.
const CACHE_PREFIX = 'frostmapper:contour-atlas:v16:'
// The highest source zoom an atlas covers.
const MAX_SOURCE_ZOOM = 20
// One executor per pool: it answers the pool's executor topics.
const executors = new WeakMap()

export class AtlasPreparer {
  pending = new Map()
  #pool

  constructor({pool = null} = {}) {
    this.#pool = pool
  }

  get executor() {
    const pool = this.#pool ??= workerPool()
    if (!executors.has(pool)) executors.set(pool, new PoolExecutor(pool))
    return executors.get(pool)
  }

  /** The atlas data of a projection pair: cached, or built (stages through onUpdate(data, stage)). */
  prepare(targetCode, sourceCode, coordinate = 'target', steps = 4, onUpdate = () => {}) {
    const source = sourceCode === DistortionField.GROUND ? DistortionField.GROUND : get(sourceCode)
    let field, fieldData
    try {
      field = new DistortionField(get(targetCode), source, {coordinate, transforms: getTransform, definitions: PROJECTION_STRINGS})
      fieldData = field.toData()
    } catch (error) {
      return Promise.reject(error)
    }
    const key = `${CACHE_PREFIX}${coordinate}:steps=${steps}:${fieldData.targetDefinition}:${fieldData.sourceDefinition}`
    // A cached atlas is used only if it was built of exactly this field
    // (projections and their definitions) with these settings.
    const identity = JSON.stringify(fieldData)
    const valid = data => ContourAtlas.readable(data) && data.steps === steps && data.maxStep === MAX_SOURCE_ZOOM * steps
      && JSON.stringify(data.field) === identity
    const deliver = (data, stage, listeners) => {
      for (const listener of listeners) try { listener(data, stage) } catch (error) { console.error('Contour atlas update callback failed:', error) }
    }
    // ?rebuildAtlas=1 ignores a cached atlas (diagnosing a faulty one).
    const rebuild = new URL(globalThis.location?.href ?? 'http://localhost/').searchParams.get('rebuildAtlas') === '1'
    try {
      const cached = rebuild ? null : localStorage.getItem(key)
      if (cached) {
        const data = JSON.parse(cached)
        if (valid(data)) { deliver(data, 'complete', [onUpdate]); return Promise.resolve(data) }
        localStorage.removeItem(key)
      }
    } catch {}
    if (this.pending.has(key)) {
      const entry = this.pending.get(key)
      entry.listeners.add(onUpdate)
      return entry.promise
    }
    const entry = {listeners: new Set([onUpdate])}
    entry.promise = this.#build(field, steps, (data, stage) => deliver(data, stage, entry.listeners)).then(data => {
      try { localStorage.setItem(key, JSON.stringify(data)) } catch {}
      return data
    }).finally(() => this.pending.delete(key))
    this.pending.set(key, entry)
    return entry.promise
  }

  async #build(field, steps, publish) {
    let last = null
    for await (const atlas of ContourAtlas.fromField(field, {executor: this.executor, steps})) {
      last = atlas.toData()
      publish(last, atlas.stage)
    }
    return last
  }
}
