import {Serializable} from './serializable.js'

/**
 * The base of every scalar field over a plane (abstract: derived classes
 * implement at(), serialize() and deserialize()): its value at a point, where it is defined,
 * and how it is seen. What ContourAtlas.fromField contours, knowing nothing
 * else about it.
 *
 *   at(p)       the value at p (plane coordinates), or null where undefined
 *   extent      the plane's extent [minX, minY, maxX, maxY]
 *   periodicX   whether x wraps around the extent (a cylinder)
 *   visibility  how a patch of the plane is seen, for pruning patches too
 *               small to see: {project (plane → display), resolutionAtZoom,
 *               worldWidth (display)}; see ContourVisibility
 *
 * A field is rebuilt from its data on another worker, so work on it can be
 * spread: toData() names the class's module, and AbstractField.revive() imports it
 * there and calls the class's fromData(data, context), with the context of
 * the worker (its projections, say). A derived class sets
 *
 *   static MODULE = import.meta.url
 *   static TYPE = '…', VERSION
 *
 * and implements serialize() and static deserialize(data, context).
 */
export class AbstractField extends Serializable() {
  /** The module that exports the class (its import.meta.url). */
  static MODULE = null

  extent = null
  periodicX = false
  visibility = null

  constructor() {
    super()
    if (new.target === AbstractField) throw Error('AbstractField is abstract: construct a derived field')
  }

  /** The value at `point`, or null where the field is undefined. */
  at(point) {
    throw Error(`${this.constructor.name} must implement at()`)
  }

  /** Tagged plain data, with the module and export that read it back. */
  toData() {
    const {MODULE, name} = this.constructor
    if (!MODULE) throw Error(`${name} has no MODULE`)
    return {module: MODULE, name, ...super.toData()}
  }

  /** The field `data` describes (from a field's toData()), rebuilt here. */
  static async revive(data, context = {}) {
    const Class = (await import(data.module))[data.name]
    if (!(Class?.prototype instanceof AbstractField)) throw Error(`No field ${data.name} in ${data.module}`)
    const field = Class.fromData(data, context)
    if (!field) throw Error(`Unreadable ${data.name} data`)
    return field
  }
}
