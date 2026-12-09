import {ContourAtlas} from './contour_atlas.js'
import {DistortionField} from './distortion_field.js'

const box = e => Math.max(e[2] - e[0], e[3] - e[1])
const lerp = (a, b, t) => a + (b - a) * t

/**
 * PROTOTYPE: the contours of a distortion field from two planes. Each part
 * of the map is contoured in whichever plane (source or target) spreads its
 * contours out more, so that neither needs deep refinement where the other
 * would.
 *
 * The seam between the parts is the level set d = s of the field itself,
 * with s halfway between two contour levels, so no contour crosses it: each
 * lies wholly on one side. The planes therefore need no shared mesh. Each is
 * contoured on its own, with the field clamped to s on the other side (flat
 * there, so the builder skips it), and the other plane's contours are mapped
 * into the atlas's plane.
 *
 * The other plane spreads contours more where the linear scale from the
 * atlas's plane to it, relative to the planes' sizes, exceeds 1:
 *
 *   coordinate 'target': other plane where d > log2(size(source) / size(target))
 *   coordinate 'source': other plane where d < -log2(size(target) / size(source))
 *
 * Limitations (it is a prototype): ground is not supported; the other plane
 * must see every point of the atlas's plane where the field is clamped (its
 * contours cannot come from anywhere else); mapped curves are not validated
 * against the field, only against the transform: pulled back into the
 * other plane, a mapped curve stays within `mapTolerance` of the curve it
 * came from, so it is about as accurate as there, wherever the plane it is
 * mapped into crowds it.
 */
export class DualPlaneContours {
  /**
   * @param target, source the projections (OpenLayers projections qualify)
   * @param options.coordinate the atlas's plane: 'source' or 'target'
   * @param options.transforms, definitions as DistortionField
   * @param options.seam the level s (default: from the planes' sizes), moved halfway between levels
   * @param options.mapTolerance the largest error of a mapped curve, pulled back into the other plane (its normalized coordinates)
   * @param options.* ContourAtlas.fromField options, for both planes
   * @returns {atlas, stats}
   */
  static async build(target, source, {coordinate = 'source', transforms, definitions = {}, seam = null, mapTolerance = 1e-6, steps = 4, ...options} = {}) {
    const other = DistortionField.coordinate(coordinate) === 'source' ? 'target' : 'source'
    const own = new DistortionField(target, source, {coordinate, transforms, definitions})
    const far = new DistortionField(target, source, {coordinate: other, transforms, definitions})
    const ownPlane = coordinate === 'source' ? source : target, otherPlane = coordinate === 'source' ? target : source
    // Which side of s the other plane takes: above it (sign 1) or below it (sign -1).
    const sign = coordinate === 'target' ? 1 : -1
    let s = seam ?? sign * Math.log2(box(otherPlane.getExtent()) / box(ownPlane.getExtent()))
    s = (Math.floor(s * steps) + .5) / steps
    const clamped = (field, side) => ({
      extent: field.extent, periodicX: field.periodicX, visibility: field.visibility,
      at: p => {
        const v = field.at(p)
        return v === null ? null : side > 0 ? Math.min(v, s) : Math.max(v, s)
      },
    })
    const build = async field => {
      const t0 = performance.now()
      let atlas
      for await (atlas of ContourAtlas.fromField(field, {steps, ...options}));
      return {atlas, ms: performance.now() - t0}
    }
    // The atlas's plane keeps the side the other plane does not take.
    const ownBuild = await build(clamped(own, sign))
    const otherBuild = await build(clamped(far, -sign))
    const t0 = performance.now()
    const mapper = new PlaneMapper(far.extent, own.extent, far.periodicX, own.periodicX, transforms(otherPlane, ownPlane), transforms(ownPlane, otherPlane), mapTolerance)
    const mapped = []
    for (const path of otherBuild.atlas.data.paths) {
      for (const piece of mapper.path(path.points)) {
        DualPlaneContours.#orient(piece, own, path.step / steps)
        const n = piece.points.length
        const closed = piece.closed
        mapped.push({
          step: path.step, closed, periodic: closed && Math.abs(piece.points[n - 2] - piece.points[0]) > .5,
          quality: {...path.quality, mapped: true}, points: piece.points,
        })
      }
    }
    const data = {...ownBuild.atlas.data, paths: [...ownBuild.atlas.data.paths, ...mapped].sort((a, b) => a.step - b.step), field: undefined}
    return {
      atlas: new ContourAtlas(data),
      stats: {
        seam: s, ownMs: ownBuild.ms, otherMs: otherBuild.ms, mapMs: performance.now() - t0,
        ownSamples: ownBuild.atlas.stats.samples, otherSamples: otherBuild.atlas.stats.samples,
        ownPaths: ownBuild.atlas.data.paths.length, otherPaths: otherBuild.atlas.data.paths.length, mappedPaths: mapped.length,
        transforms: mapper.calls, droppedCurves: mapper.dropped, chords: mapper.chords,
      },
    }
  }

  // Makes a mapped path run with higher values on its left: the mapping can
  // reverse orientation. Probes the field just left of the middle curve.
  static #orient(piece, field, level) {
    const p = piece.points, count = (p.length - 2) / 6, i = count >> 1, k = 6 * i
    const at = t => [0, 1].map(j => {
      const c = [p[k + j], p[k + 2 + j], p[k + 4 + j], p[k + 6 + j]], u = 1 - t
      return u ** 3 * c[0] + 3 * u * u * t * c[1] + 3 * u * t * t * c[2] + t ** 3 * c[3]
    })
    const a = at(.45), b = at(.55), m = at(.5), dx = b[0] - a[0], dy = b[1] - a[1], n = Math.hypot(dx, dy)
    if (!n) return
    const e = field.extent, probe = h => {
      const x = m[0] - dy / n * h, y = m[1] + dx / n * h
      return field.at([e[0] + (x - Math.floor(x)) * (e[2] - e[0]), e[1] + y * (e[3] - e[1])])
    }
    for (const h of [1e-6, 1e-5, 1e-4]) {
      const left = probe(h), right = probe(-h)
      if (left === null || right === null || left === right) continue
      if (left < right) DualPlaneContours.#reverse(p)
      return
    }
  }

  static #reverse(p) {
    for (let i = 0, j = p.length - 2; i < j; i += 2, j -= 2) {
      [p[i], p[j]] = [p[j], p[i]];
      [p[i + 1], p[j + 1]] = [p[j + 1], p[i + 1]]
    }
  }
}

/**
 * Maps cubic Bézier paths from one plane's normalized coordinates into
 * another's through a transform: ends mapped, handles carried by the
 * transform's Jacobian, curves halved until the mapped curve meets the
 * curve within the tolerance once pulled back (through `back`, into the
 * from-plane, where the tolerance applies). A curve the transform fails on (or
 * maps outside the plane's y range) is dropped, breaking its path.
 */
class PlaneMapper {
  /** How many times a curve is halved at most. */
  static MAX_DEPTH = 10
  /** The longest chord kept at MAX_DEPTH (normalized): longer is a jump. */
  static MAX_CHORD = 1e-4

  calls = 0
  dropped = 0
  chords = 0

  constructor(fromExtent, toExtent, fromPeriodicX, periodicX, transform, back, tolerance) {
    Object.assign(this, {fromExtent, toExtent, fromPeriodicX, periodicX, transform, back, tolerance})
  }

  // A to-plane point (normalized), pulled back into the from-plane (normalized); null where it fails.
  #pull(x, y) {
    this.calls++
    const a = this.fromExtent, b = this.toExtent
    let q
    try { q = this.back([lerp(b[0], b[2], x - (this.periodicX ? Math.floor(x) : 0)), lerp(b[1], b[3], y)], undefined, 2) } catch { return null }
    if (!q || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) return null
    return [(q[0] - a[0]) / (a[2] - a[0]), (q[1] - a[1]) / (a[3] - a[1])]
  }

  // A point in normalized coordinates, mapped; null where it fails.
  #map(x, y) {
    this.calls++
    const a = this.fromExtent, b = this.toExtent
    let q
    try { q = this.transform([lerp(a[0], a[2], x), lerp(a[1], a[3], y)], undefined, 2) } catch { return null }
    if (!q || !Number.isFinite(q[0]) || !Number.isFinite(q[1])) return null
    const u = (q[0] - b[0]) / (b[2] - b[0]), v = (q[1] - b[1]) / (b[3] - b[1])
    if (v < -1e-9 || v > 1 + 1e-9 || (!this.periodicX && (u < -1e-9 || u > 1 + 1e-9))) return null
    return [u, v]
  }

  // The Jacobian applied to direction d at point p (central differences).
  #carry(p, d, q) {
    const n = Math.hypot(d[0], d[1])
    if (!n) return [0, 0]
    const h = Math.min(1e-7, n / 4), ux = d[0] / n, uy = d[1] / n
    const a = this.#map(p[0] - ux * h, p[1] - uy * h), b = this.#map(p[0] + ux * h, p[1] + uy * h)
    if (!a || !b) return null
    const dx = b[0] - a[0], dy = b[1] - a[1]
    return [this.#unwrap(dx) * n / (2 * h), dy * n / (2 * h)]
  }

  #unwrap(dx) {
    return this.periodicX ? dx - Math.round(dx) : dx
  }

  // Cubic c (8 numbers, from-plane), mapped: a list of cubics, null marking a break.
  #curve(c, depth = 0) {
    const p0 = [c[0], c[1]], p3 = [c[6], c[7]]
    const a = this.#map(...p0), b = this.#map(...p3)
    const da = a && this.#carry(p0, [c[2] - c[0], c[3] - c[1]]), db = b && this.#carry(p3, [c[6] - c[4], c[7] - c[5]])
    if (a && b && da && db) {
      const bx = a[0] + this.#unwrap(b[0] - a[0])
      const out = [a[0], a[1], a[0] + da[0], a[1] + da[1], bx - db[0], b[1] - db[1], bx, b[1]]
      if (this.#fits(c, out)) return [out]
      // Still not within tolerance this small: keep the chord (counted),
      // unless it is long, a jump (an interruption of the to-plane): a break.
      if (depth >= PlaneMapper.MAX_DEPTH && Math.hypot(bx - a[0], b[1] - a[1]) < PlaneMapper.MAX_CHORD) { this.chords++; return [[a[0], a[1], lerp(a[0], bx, 1 / 3), lerp(a[1], b[1], 1 / 3), lerp(a[0], bx, 2 / 3), lerp(a[1], b[1], 2 / 3), bx, b[1]]] }
    }
    if (depth >= PlaneMapper.MAX_DEPTH) { this.dropped++; return [null] }
    const [l, r] = PlaneMapper.#split(c)
    return [...this.#curve(l, depth + 1), ...this.#curve(r, depth + 1)]
  }

  #fits(c, out) {
    for (const t of [.25, .5, .75]) {
      const u = 1 - t, w = [u ** 3, 3 * u * u * t, 3 * u * t * t, t ** 3]
      const x = w[0] * out[0] + w[1] * out[2] + w[2] * out[4] + w[3] * out[6], y = w[0] * out[1] + w[1] * out[3] + w[2] * out[5] + w[3] * out[7]
      const q = this.#pull(x, y)
      if (!q) return false
      let dx = q[0] - (w[0] * c[0] + w[1] * c[2] + w[2] * c[4] + w[3] * c[6])
      if (this.fromPeriodicX) dx -= Math.round(dx)
      if (Math.hypot(dx, q[1] - (w[0] * c[1] + w[1] * c[3] + w[2] * c[5] + w[3] * c[7])) > this.tolerance) return false
    }
    return true
  }

  static #split(c) {
    const m = (i, j) => [(c[i] + c[j]) / 2, (c[i + 1] + c[j + 1]) / 2]
    const p01 = m(0, 2), p12 = m(2, 4), p23 = m(4, 6)
    const a = [(p01[0] + p12[0]) / 2, (p01[1] + p12[1]) / 2], b = [(p12[0] + p23[0]) / 2, (p12[1] + p23[1]) / 2], mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]
    return [[c[0], c[1], ...p01, ...a, ...mid], [...mid, ...b, ...p23, c[6], c[7]]]
  }

  // A path's points (flat), mapped: its pieces {points, closed}, x unwrapped along each.
  *path(points) {
    const count = (points.length - 2) / 6, closed = points[0] === points.at(-2) && points[1] === points.at(-1)
    const pieces = []
    let current = null, breaks = 0
    for (let i = 0; i < count; i++) {
      for (const cubic of this.#curve(points.slice(6 * i, 6 * i + 8))) {
        if (!cubic) { breaks++; if (current) pieces.push(current); current = null; continue }
        if (current) {
          // Join exactly, x lifted to continue the piece.
          const shift = Math.round(current.at(-2) - cubic[0])
          for (let j = 0; j < 8; j += 2) cubic[j] += shift
          cubic[0] = current.at(-2); cubic[1] = current.at(-1)
          current.push(...cubic.slice(2))
        } else current = cubic.slice()
      }
    }
    if (current) pieces.push(current)
    if (!pieces.length) return
    if (closed && !breaks) {
      // The same point mapped twice: end exactly where it starts (a whole turn on when periodic).
      const piece = pieces[0]
      piece[piece.length - 2] = piece[0] + Math.round(piece.at(-2) - piece[0])
      piece[piece.length - 1] = piece[1]
      yield {points: piece, closed: true}
      return
    }
    if (closed && pieces.length > 1) {
      // A closed path broken somewhere: its last piece continues into its first.
      const last = pieces.pop(), first = pieces[0], shift = Math.round(last.at(-2) - first[0])
      if (Math.abs(last.at(-2) - (first[0] + shift)) < 1e-12 && Math.abs(last.at(-1) - first[1]) < 1e-12) {
        pieces[0] = [...last, ...first.slice(2).map((v, j) => j % 2 ? v : v + shift)]
      } else pieces.push(last)
    }
    for (const piece of pieces) yield {points: piece, closed: false}
  }
}
