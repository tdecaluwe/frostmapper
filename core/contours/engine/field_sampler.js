import {PairHash} from '../../structs/pair_hash.js'
import {ContourBudgetError, ContourPassBudgetError} from '../../errors.js'

const finite = Number.isFinite

/**
 * Evaluates a contour engine's field, within its sample budgets. Points are
 * addressed on the engine's integer grid (0…N in both axes, value()) or in
 * normalized coordinates ([0, 1]², direct()); grid values are cached.
 *
 * Budgets: a pass may take `passLimit` samples (ContourPassBudgetError), a
 * component `componentLimit` from beginComponent() (ContourBudgetError).
 */
export class FieldSampler {
  passSamples = 0
  componentStart = null
  passLimit = Infinity
  componentLimit = Infinity

  /**
   * @param sample point (in `extent` coordinates) → value
   * @param extent the field's extent
   * @param N grid points per axis (a power of two)
   * @param periodicX whether x wraps at N (grid) or 1 (normalized)
   * @param cacheSize grid value cache slots (a power of two)
   * @param stats the engine's statistics: samples, cacheHits, evaluationFailures
   */
  constructor({sample, extent, N, periodicX, cacheSize, stats}) {
    this.sample = sample
    this.extent = extent
    this.N = N
    this.stride = N + 1
    this.periodicX = periodicX
    this.stats = stats
    this.keys = new Float64Array(cacheSize)
    this.keys.fill(-1)
    this.values = new Float64Array(cacheSize)
    this.mask = cacheSize - 1
  }

  get byteLength() {
    return this.keys.byteLength + this.values.byteLength
  }

  /** Starts a pass's budget. */
  beginPass(passLimit, componentLimit) {
    this.passSamples = 0
    this.passLimit = passLimit
    this.componentLimit = componentLimit
  }

  beginComponent() {
    this.componentStart = this.passSamples
  }

  endComponent() {
    this.componentStart = null
  }

  /** The field at a point of its extent, NaN where undefined; charged to the budgets. */
  evaluate(point) {
    if (this.passSamples >= this.passLimit) throw new ContourPassBudgetError('Pass sample limit reached')
    if (this.componentStart !== null && this.passSamples - this.componentStart >= this.componentLimit) throw new ContourBudgetError('Component sample limit reached')
    this.passSamples++
    this.stats.samples++
    try {
      return this.sample(point)
    } catch (error) {
      if (error instanceof ContourBudgetError) throw error
      this.stats.evaluationFailures = (this.stats.evaluationFailures || 0) + 1
      return NaN
    }
  }

  /** The field at grid point (x, y), cached. */
  value(x, y) {
    if (this.periodicX) x = ((x % this.N) + this.N) % this.N
    const key = y * this.stride + x, slot = PairHash.of(x, y) & this.mask
    if (this.keys[slot] === key) {
      this.stats.cacheHits++
      return this.values[slot]
    }
    const e = this.extent, v = this.evaluate([e[0] + x / this.N * (e[2] - e[0]), e[1] + y / this.N * (e[3] - e[1])])
    this.keys[slot] = key
    this.values[slot] = finite(v) ? v : NaN
    return this.values[slot]
  }

  /** The field at normalized point (x, y), uncached. */
  direct(x, y) {
    if (this.periodicX) x -= Math.floor(x)
    const e = this.extent, v = this.evaluate([e[0] + x * (e[2] - e[0]), e[1] + y * (e[3] - e[1])])
    return finite(v) ? v : NaN
  }

  release() {
    this.keys = null
    this.values = null
    this.sample = null
  }
}
