// TEMPORARY bridge: prepares contour atlases with the new tree
// (geo/contour_atlas.js) on the current worker pool, with the
// ContourAtlasPreparer's contract (prepare → stages through onUpdate, then
// the complete atlas data) and its localStorage cache, until the cache and
// map packages own both.
import {get} from 'ol/proj.js'
import {PROJECTION_STRINGS} from '../projections/index.js?v=antarctica-v1'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
import {PoolExecutor} from '../../workers/pool_executor.js'
import {ContourAtlas} from '../../../geo/contour_atlas.js'
import {AtlasDefinition} from '../../../geo/atlas_definition.js'

const CACHE_PREFIX = `frostmapper:contour-atlas:${AtlasDefinition.VERSION}:`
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

  static cacheKey(targetDefinition, sourceDefinition, coordinate, steps = 4) {
    return `${CACHE_PREFIX}${coordinate}:steps=${steps}:${targetDefinition}:${sourceDefinition}`
  }

  /** The atlas data of a projection pair: cached, or built (stages through onUpdate(data, stage)). */
  prepare(targetCode, sourceCode, coordinate = 'target', steps = 4, onUpdate = () => {}) {
    const targetDefinition = AtlasDefinition.of(PROJECTION_STRINGS, targetCode), sourceDefinition = AtlasDefinition.of(PROJECTION_STRINGS, sourceCode)
    if (!targetDefinition || !sourceDefinition) return Promise.reject(Error('Unsupported contour projection'))
    const key = AtlasPreparer.cacheKey(targetDefinition, sourceDefinition, coordinate, steps)
    // A cached atlas is used only if it was built for exactly these
    // definitions and settings.
    const valid = data => ContourAtlas.readable(data) && data.target === targetCode && data.source === sourceCode && data.steps === steps
      && data.coordinateProjection === (coordinate === 'source' ? sourceCode : targetCode) && data.targetDefinition === targetDefinition
      && data.sourceDefinition === sourceDefinition && data.highestSourceZoom === AtlasDefinition.MAX_SOURCE_ZOOM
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
    entry.promise = this.#build(targetCode, sourceCode, coordinate, steps, (data, stage) => deliver(data, stage, entry.listeners)).then(data => {
      try { localStorage.setItem(key, JSON.stringify(data)) } catch {}
      return data
    }).finally(() => this.pending.delete(key))
    this.pending.set(key, entry)
    return entry.promise
  }

  async #build(targetCode, sourceCode, coordinate, steps, publish) {
    const source = sourceCode === AtlasDefinition.GROUND ? AtlasDefinition.GROUND : get(sourceCode)
    let last = null
    for await (const atlas of ContourAtlas.fromDistortion(get(targetCode), source, {executor: this.executor, coordinate, steps, definitions: PROJECTION_STRINGS})) {
      last = atlas.toData()
      publish(last, atlas.stage)
    }
    return last
  }
}
