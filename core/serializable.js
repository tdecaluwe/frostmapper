/**
 * Gives a class a plain-data form (structured-cloneable, JSON-safe) that
 * moves between workers and caches:
 *
 *   class DistortionField extends Serializable() {
 *     static TYPE = 'distortion-field'
 *     static VERSION = 1
 *     serialize() { … }                 // → plain object
 *     static deserialize(data, …) { … } // → instance
 *   }
 *
 * toData() tags the data with the class's TYPE and VERSION; fromData()
 * returns null for data it cannot read (another type, or a version not in
 * READS), so the caller rebuilds. Data written before it was tagged (no
 * `type`) is read when its version is readable.
 */
export const Serializable = (Base = class {}) => class extends Base {
  /** The data's type tag, e.g. 'distortion-field'. */
  static TYPE = null
  /** The format version written. */
  static VERSION = 1
  /** The format versions read (default: VERSION only). */
  static get READS() {
    return [this.VERSION]
  }

  /** The instance as tagged plain data. A class may write an older version for data it read in that version. */
  toData() {
    const {TYPE, VERSION} = this.constructor
    return {type: TYPE, version: VERSION, ...this.serialize()}
  }

  /** Whether `data` is this class's, in a version it reads. */
  static readable(data) {
    return !!data && (data.type ?? this.TYPE) === this.TYPE && this.READS.includes(data.version)
  }

  /** The instance from `data`, or null when it is not readable. */
  static fromData(data, ...args) {
    return this.readable(data) ? this.deserialize(data, ...args) : null
  }

  serialize() {
    throw Error(`${this.constructor.name} must implement serialize()`)
  }

  static deserialize() {
    throw Error(`${this.name} must implement deserialize()`)
  }
}
