import {ResolutionMetric} from '../core/resolution_metric.js'

/**
 * Whether a contour patch is large enough to see at its zoom. Visibility is
 * measured in the displayed projection, through `project` (atlas extent
 * coordinates → display coordinates); it uses projection evaluations only,
 * no field derivatives.
 *
 * A contour of level l (≤ 0, relative to the finest) is shown at zoom
 * highestZoom − zoomOffset + l, clamped to [0, highestZoom − zoomOffset];
 * a builder lowers zoomOffset stage by stage to admit smaller patches.
 */
export class ContourVisibility {
  /**
   * @param options.minPatchPixels the smallest visible patch, in display pixels (0: everything is visible)
   * @param options.highestZoom the zoom of the finest level
   * @param options.extent the atlas extent [minX, minY, maxX, maxY]
   * @param options.project atlas extent coordinates → display coordinates
   * @param options.resolutionAtZoom zoom → display units per pixel
   * @param options.worldWidth the display's world width, for unwrapping x across a seam (0: none)
   * @param options.discoverySafety how much larger than measured a patch may be while it is still being discovered (≥ 1)
   * @param options.zoomOffset how many zooms below highestZoom the finest level is shown
   */
  constructor({
    minPatchPixels = 10,
    highestZoom = 20,
    extent = [0, 0, 1, 1],
    project = p => p,
    resolutionAtZoom = z => Math.max(extent[2] - extent[0], extent[3] - extent[1]) / 256 / 2 ** z,
    worldWidth = 0,
    discoverySafety = 2,
    zoomOffset = 0,
  } = {}) {
    const nonNegative = x => Number.isFinite(x) && x >= 0
    const valid = nonNegative(minPatchPixels) && nonNegative(highestZoom) && nonNegative(zoomOffset) && nonNegative(worldWidth)
      && Number.isFinite(discoverySafety) && discoverySafety >= 1
      && extent?.length === 4 && [...extent].every(Number.isFinite) && extent[2] > extent[0] && extent[3] > extent[1]
      && typeof project === 'function' && typeof resolutionAtZoom === 'function'
    if (!valid) throw Error('Invalid contour visibility settings')
    Object.assign(this, {minPatchPixels, highestZoom, project, resolutionAtZoom, worldWidth, discoverySafety, zoomOffset, extent: [...extent]})
    this.enabled = minPatchPixels > 0
  }

  /** The zoom at which a contour of `level` (≤ 0, relative to the finest) is shown. */
  zoom(level) {
    const maximum = Math.max(0, this.highestZoom - this.zoomOffset)
    return Math.max(0, Math.min(maximum, maximum + level))
  }

  /** Display resolution at a level's zoom, or NaN if unknown. */
  resolution(level) {
    try {
      const r = this.resolutionAtZoom(this.zoom(level))
      return Number.isFinite(r) && r > 0 ? r : NaN
    } catch {
      return NaN
    }
  }

  /**
   * Size in display pixels of the points' bounding box (normalized atlas
   * coordinates). Periodic paths stay lifted; projected x is unwrapped along
   * the sequence. Unknown (a failed projection): Infinity, i.e. visible.
   * `charge()` is called once per projected point.
   */
  pixels(points, level, charge = () => {}) {
    const resolution = this.resolution(level)
    if (!Number.isFinite(resolution)) return Infinity
    const [x0, y0, x1, y1] = this.extent, width = this.worldWidth
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, lastX = null
    for (const p of points) {
      charge()
      let v
      try { v = this.project([x0 + p[0] * (x1 - x0), y0 + p[1] * (y1 - y0)]) } catch { return Infinity }
      if (!v?.every(Number.isFinite)) return Infinity
      let x = v[0]
      if (width > 0 && lastX !== null) x += Math.round((lastX - x) / width) * width
      lastX = x
      minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, v[1]); maxY = Math.max(maxY, v[1])
    }
    return Math.max(maxX - minX, maxY - minY) / resolution
  }

  /** Whether the points' patch is visible (always, when disabled); `safety` enlarges it. */
  visible(points, level, charge, safety = 1) {
    return !this.enabled || this.pixels(points, level, charge) * safety >= this.minPatchPixels
  }

  /** Whether a patch still being discovered may be visible: visible() with discoverySafety. */
  discoverable(points, level, charge) {
    return this.visible(points, level, charge, this.discoverySafety)
  }

  /**
   * The resolution metric (see ResolutionMetric) of `field` seen as a map
   * with these settings (default: the field's visibility): the contour of
   * value v is shown at zoom(v), so a plane step d is |J·d| / resolution(v)
   * pixels long, M = JᵀJ / resolution(v)², J the Jacobian of `project` (by
   * finite differences at relativeStep of the extent, seams unwrapped by
   * worldWidth, folds one-sided). Its levels are [−highestZoom,
   * highestZoom]: values above are shown at highestZoom's zoom, a value
   * below (or not a number) needs no detail (M = 0). The step is below the
   * leaves a map refines to and far above the projections' own error.
   */
  static metric(field, {visibility = field.visibility, relativeStep = 2 ** -20} = {}) {
    const extent = field.extent, view = new ContourVisibility({extent, ...visibility})
    const step = relativeStep * Math.max(extent[2] - extent[0], extent[3] - extent[1])
    const local = ResolutionMetric.pointMap(p => view.project(p), {step, worldWidth: view.worldWidth})
    const ladder = view.highestZoom, zero = [0, 0, 0]
    const metric = (point, value) => {
      const level = Math.min(value, ladder)
      if (!(level >= -ladder)) return zero
      const r = view.resolution(level)
      if (!Number.isFinite(r)) return null
      const T = local(point)
      if (!T) return null
      const s = 1 / (r * r)
      return [T[0] * s, T[1] * s, T[2] * s]
    }
    metric.levels = [-ladder, ladder]
    return metric
  }

  /** Drops the projection functions (and what they hold). */
  release() {
    this.project = null
    this.resolutionAtZoom = null
  }
}
