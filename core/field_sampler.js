import {FloatTable} from './float_table.js'

const finite = Number.isFinite

// Vertex gradients: 4th-order stencils at this fraction of the finest cell
// using the vertex (error ~ s⁴f⁽⁵⁾, noise amplified about once), mostly on
// points sampled anyway (neighbouring vertices, interior points).
const SPACING = 1 / 2
// Per stencil: offsets t (in spacings), weights w (per spacing); the two
// 2nd-order differences it is the Richardson combination of, inner a and
// outer b: their gap is the stencil's consistency (noise, a jump or detail
// between its nodes shows there, not in a smooth field).
const STENCILS = [
  // central, nodes ±s, ±2s
  {t: [-2, -1, 1, 2], w: [1 / 12, -8 / 12, 8 / 12, -1 / 12], a: [0, -1 / 2, 1 / 2, 0], b: [-1 / 4, 0, 0, 1 / 4]},
  // central, nodes ±s/2, ±s
  {t: [-1, -.5, .5, 1], w: [1 / 6, -4 / 3, 4 / 3, -1 / 6], a: [0, -1, 1, 0], b: [-1 / 2, 0, 0, 1 / 2]},
  // central, nodes ±s/4, ±s
  {t: [-1, -.25, .25, 1], w: [1 / 30, -32 / 15, 32 / 15, -1 / 30], a: [0, -2, 2, 0], b: [-1 / 2, 0, 0, 1 / 2]},
  // one-sided at spacing s/2, forward and backward (near the domain's end)
  {t: [0, .5, 1, 1.5, 2], w: [-25 / 6, 8, -6, 8 / 3, -1 / 2], a: [-3, 4, -1, 0, 0], b: [-3 / 2, 0, 2, 0, -1 / 2]},
  {t: [0, -.5, -1, -1.5, -2], w: [25 / 6, -8, 6, -8 / 3, 1 / 2], a: [3, -4, 1, 0, 0], b: [3 / 2, 0, -2, 0, 1 / 2]},
]
// Vertex flags.
const BLIND = 1, STEADY = 2

// A typed array on a resizable buffer (pages committed as written; views of
// it stay valid as it grows), of `length` elements at most.
const growable = (Type, length) => new Type(new ArrayBuffer(0, {maxByteLength: length * Type.BYTES_PER_ELEMENT}))
// Grows it to hold `length` elements, by a sixteenth at least (in place:
// no copy, so little slack is needed).
const ensure = (array, length) => {
  const b = array.buffer, bytes = length * array.BYTES_PER_ELEMENT
  if (bytes > b.byteLength) b.resize(Math.min(b.maxByteLength, Math.max(bytes, Math.ceil(b.byteLength * 1.0625 / 4096) * 4096)))
}

/**
 * A field sampled on an integer grid (0…N per axis over its extent; x wraps
 * when periodic): evaluations (counted, by kind), their cache, stencil
 * gradients and the vertex data [f, ∂x, ∂y] (per grid unit) a surface of
 * Hermite patches rests on. Undefined (the field null, throwing or not
 * finite) is NaN.
 *
 * The field's noise is measured at construction (third differences at 16
 * points): it sets the forward differences' step (`ratio` of a cell).
 */
export class FieldSampler {
  // Forward differences (boundary cut points, and vertices too close to the
  // domain's end for any stencil): the step is this fraction of the cell
  // (truncation error ~ ratio·size²·f'' / 2, far below the patch's), enlarged
  // for a noisy field.
  static STEP_RATIO = 2 ** -10

  // Grid key → field value (NaN: undefined), but at a vertex: its slot's
  // value (see value()).
  values = new FloatTable()
  offGrid = new FloatTable(2)   // (x wrapped, y) off the grid → field value
  vertices = new FloatTable()   // grid key → its current vertex slot
  // Vertex slots (one per estimate: a vertex estimated again for a finer
  // cell gets a new one, and data handed out before keeps its values):
  // data [f, ∂x, ∂y] per grid unit, the cell size it was estimated for (its
  // exponent), its stencils' gaps per axis, flags; its forward-difference
  // steps per axis (2·slot + axis − 1 → step; few: only those taken).
  slots = 0
  steadied = []                 // x, y of each vertex steady() changed
  vd = growable(Float64Array, 3 * 2 ** 28)
  vsize = growable(Uint8Array, 2 ** 28)
  vgap = growable(Float64Array, 2 ** 29)
  vflag = growable(Uint8Array, 2 ** 28)
  vstep = new FloatTable()

  /**
   * @param field at(point) → number | null (may throw), extent, periodicX
   * @param N the grid's size
   * @param tolerance the value error a vertex's data may contribute to (an eighth of it)
   * @param stats counters: evaluations, byKind, vertices; noise, stepRatio, noiseLimited are set
   */
  constructor(field, {N, tolerance, stats}) {
    Object.assign(this, {field, N, tolerance, stats})
    this.extent = field.extent.slice()
    this.periodicX = !!field.periodicX
    this.#measureNoise()
  }

  /** The field at normalized (u, v): NaN where undefined. Counted. */
  sample(u, v, kind) {
    if (this.periodicX) u -= Math.floor(u)
    const e = this.extent, s = this.stats
    s.evaluations++
    s.byKind[kind]++
    let value
    try { value = this.field.at([e[0] + u * (e[2] - e[0]), e[1] + v * (e[3] - e[1])]) } catch { value = null }
    return finite(value) ? value : NaN
  }

  /** The field at a grid point (x, y) (not cached). */
  sampleAt(x, y, kind) {
    return this.sample(x / this.N, y / this.N, kind)
  }

  wrap(x) {
    return this.periodicX ? ((x % this.N) + this.N) % this.N : x
  }

  /** A grid point's key (exact: N² < 2^53). */
  key(x, y) {
    return y * (this.N + 1) + this.wrap(x)
  }

  /** The field at a point in grid coordinates (cached). */
  value(x, y, kind) {
    const grid = Number.isInteger(x) && Number.isInteger(y)
    let v = grid ? this.#cached(this.key(x, y)) : this.offGrid.get(this.wrap(x), y)
    if (v === undefined) {
      v = this.sample(x / this.N, y / this.N, kind)
      if (grid) this.values.set(this.key(x, y), 0, v)
      else this.offGrid.set(this.wrap(x), y, v)
    }
    return v
  }

  /** The cached field at a point (undefined if never sampled). */
  peek(x, y) {
    return Number.isInteger(x) && Number.isInteger(y) ? this.#cached(this.key(x, y)) : this.offGrid.get(this.wrap(x), y)
  }

  // The cached field at a grid key: a vertex's is its slot's value (kept
  // once).
  #cached(k) {
    const v = this.values.get(k)
    if (v !== undefined) return v
    const slot = this.vertices.get(k)
    return slot === undefined ? undefined : this.vd[3 * slot]
  }

  /** Whether a grid point is within the extent (x wraps when periodic). */
  inside(x, y) {
    return (this.periodicX || (x >= 0 && x <= this.N)) && y >= 0 && y <= this.N
  }

  // The noise: third differences (σ·√20) at 16 points, with a step far below
  // any feature; the largest. It sets the forward differences' step (noise ε
  // moves a patch by about ε/(3·ratio): at most tolerance / 8); a field
  // noisier than half the tolerance cannot be represented to it (reported).
  #measureNoise() {
    let noise = 0
    for (let i = 0; i < 16; i++) {
      const u = (i % 4 + .5) / 4, v = (Math.floor(i / 4) + .5) / 4, d = 2 ** -30
      const f = [0, 1, 2, 3].map(k => this.sample(u + k * d, v, 'noise'))
      if (f.every(finite)) noise = Math.max(noise, Math.abs(f[3] - 3 * f[2] + 3 * f[1] - f[0]) / Math.sqrt(20))
    }
    let ratio = Math.max(FieldSampler.STEP_RATIO, 8 * noise / (3 * this.tolerance))
    if (ratio > 1 / 4) ratio = 1 / 4
    Object.assign(this.stats, {noise, stepRatio: ratio, noiseLimited: 2 * noise > this.tolerance || ratio === 1 / 4})
    this.ratio = ratio
  }

  /**
   * The gradient (per grid unit) at a point with value f, step h (grid
   * units): forward differences, backward where the field or the extent
   * ends (x wraps when periodic); `fallback`'s component where both fail.
   */
  gradient(x, y, f, h, fallback) {
    return [1, 2].map(axis => this.difference(x, y, f, axis, h)?.g ?? (fallback ? fallback[axis] : 0))
  }

  /** One partial by a forward difference at step h, backward where the field or the extent ends: {g, h: the step, signed}, or null. */
  difference(x, y, f, axis, h) {
    return this.oneSided(x, y, f, axis, h) ?? this.oneSided(x, y, f, axis, -h)
  }

  /** One partial by a one-sided difference at a signed step: {g, h}, or null. */
  oneSided(x, y, f, axis, step) {
    const qx = axis === 1 ? x + step : x, qy = axis === 2 ? y + step : y
    const a = this.inside(qx, qy) ? this.sample(qx / this.N, qy / this.N, 'gradient') : NaN
    return finite(a) ? {g: (a - f) / step, h: step} : null
  }

  // One partial derivative (per grid unit) at (x, y), value f, from the
  // stencil at spacing s needing the fewest new samples (then the most
  // accurate): {g, gap: |inner - outer| per grid unit, nodes: [offset,
  // value] in order}; null if none applies (the domain or the extent ends
  // within it).
  partial(x, y, f, axis, s) {
    const at = t => axis === 1 ? [x + t, y] : [x, y + t]
    const ranked = []
    for (let i = 0; i < STENCILS.length; i++) {
      let missing = 0, bad = false
      for (const k of STENCILS[i].t) {
        if (k === 0) continue
        const [px, py] = at(k * s)
        if (!this.inside(px, py)) { bad = true; break }
        const v = this.peek(px, py)
        if (v === undefined) missing++
        else if (!finite(v)) { bad = true; break }
      }
      if (!bad) ranked.push([missing, i])
    }
    ranked.sort((a, b) => a[0] - b[0] || a[1] - b[1])
    for (const [, i] of ranked) {
      const {t, w, a, b} = STENCILS[i]
      let d = 0, da = 0, db = 0, ok = true
      const nodes = t.includes(0) ? [] : [[0, f]]
      for (let j = 0; j < t.length; j++) {
        const v = t[j] === 0 ? f : this.value(...at(t[j] * s), 'gradient')
        if (!finite(v)) { ok = false; break }
        d += w[j] * v
        da += a[j] * v
        db += b[j] * v
        nodes.push([t[j] * s, v])
      }
      if (ok) return {g: d / s, gap: Math.abs(da - db) / s, nodes: nodes.sort((m, n) => m[0] - n[0])}
    }
    return null
  }

  // The typical slope between stencil nodes [offset, value] (in order): the
  // median of their intervals' (one across a jump is an outlier).
  static #typical(nodes) {
    const slopes = []
    for (let i = 1; i < nodes.length; i++) slopes.push((nodes[i][1] - nodes[i - 1][1]) / (nodes[i][0] - nodes[i - 1][0]))
    slopes.sort((a, b) => a - b)
    const m = slopes.length / 2
    return slopes.length % 2 ? slopes[Math.floor(m)] : (slopes[m - 1] + slopes[m]) / 2
  }

  // Whether stencil nodes [offset, value] (in order) step: the change
  // between them a slope g does not explain is mostly (3/4) in one interval.
  static #jumped(nodes, g) {
    let total = 0, top = 0
    for (let i = 1; i < nodes.length; i++) {
      const r = Math.abs(nodes[i][1] - nodes[i - 1][1] - g * (nodes[i][0] - nodes[i - 1][0]))
      total += r
      if (r > top) top = r
    }
    return top >= 3 / 4 * total
  }

  /**
   * Vertex data [f, ∂x, ∂y] at a grid point, for the finest cell (size)
   * using it so far: estimated again for each finer one (a stencil's error
   * falls as s⁴, and its nodes are mostly that cell's data points). Near
   * the domain's or the extent's end the stencil shrinks.
   *
   * A gradient error δ moves the cell's edge control points by δ·size/3,
   * kept under tolerance / 8: a budget of 3·tolerance / (8·size). A
   * stencil's error is within 3 times its gap (a jump or noise between its
   * nodes, detail finer than its spacing included). Over budget, and the
   * stencil looking as if it crossed a jump (the change between its nodes
   * that their typical slope does not explain in one interval between them,
   * 3/4 of it or more), a forward difference at the small step is taken
   * (and, if that does not serve, a backward one: the vertex may be on the
   * jump), and used if it confirms it (with its slope, the same). Where the
   * field is merely not smooth on the cell's scale (a singular point, a
   * front, a crease, noise), that change is spread over the intervals, and
   * the stencil's slope, an average on that scale, fits the cell's edges
   * better than the point's own: kept (the cell fails on its own data). No
   * stencil fitting: the forward difference. Neither (the field undefined
   * around the vertex): 0, and the vertex is blind.
   */
  vertex(x, y, size) {
    const k = this.key(x, y), old = this.vertices.get(k)
    if (old !== undefined && !(this.cellSize(old) > size)) return this.vd.subarray(3 * old, 3 * old + 3)
    const f = this.value(x, y, 'vertex')
    if (old === undefined) this.stats.vertices++
    const v = this.slots++
    ensure(this.vd, 3 * this.slots); ensure(this.vsize, this.slots); ensure(this.vgap, 2 * this.slots); ensure(this.vflag, this.slots)
    const d = this.vd.subarray(3 * v, 3 * v + 3)
    d[0] = NaN
    this.vsize[v] = Math.log2(size)
    if (finite(f)) {
      d[0] = f
      const s = SPACING * size
      for (const axis of [1, 2]) {
        let p = null
        for (let k = 0; p === null && k < 4; k++) p = this.partial(x, y, f, axis, s / 2 ** k)
        if (p) this.vgap[2 * v + axis - 1] = p.gap
        if (p && p.gap * size <= this.tolerance / 8) { d[axis] = p.g; continue }
        if (p && !FieldSampler.#jumped(p.nodes, FieldSampler.#typical(p.nodes))) { d[axis] = p.g; continue }
        const h = this.ratio * size, serves = q => q && (!p || FieldSampler.#jumped(p.nodes, q.g))
        let q = this.oneSided(x, y, f, axis, h)
        if (!serves(q)) q = this.oneSided(x, y, f, axis, -h) ?? q
        if (serves(q)) { d[axis] = q.g; if (q.h) this.vstep.set(2 * v + axis - 1, 0, q.h) } else if (p) d[axis] = p.g
        else { d[axis] = 0; this.vflag[v] |= BLIND }
      }
    }
    this.vertices.set(k, 0, v)
    // Its value is the slot's from now on.
    this.values.delete(k)
    return d
  }

  /**
   * Gives back the caches and the vertices' estimation data (at once): what
   * is left is each vertex's slot and data (slot(), vd).
   */
  dropCaches() {
    if (!this.values) return
    for (const t of [this.values, this.offGrid, this.vstep]) t.clear()
    for (const a of [this.vsize, this.vgap, this.vflag]) a.buffer.transfer(0)
    // Nothing may read them after: a read throws (no evaluation is ever
    // taken again for want of a value given back).
    this.values = this.offGrid = this.vstep = this.vsize = this.vgap = this.vflag = this.steadied = null
  }

  /** Gives back all its memory (at once); it is not used after. */
  release() {
    this.dropCaches()
    this.vertices.clear()
    this.vd.buffer.transfer(0)
    this.vertices = this.vd = null
  }

  /** The cell size a slot was estimated for (a power of two). */
  cellSize(slot) {
    return 2 ** this.vsize[slot]
  }

  /** A slot's forward-difference step along an axis (1: x, 2: y), signed; 0 if a stencil served. */
  step(slot, axis) {
    return this.vstep.get(2 * slot + axis - 1) ?? 0
  }

  /** The current vertex slot at a grid point (see vertex()), or -1. */
  slot(x, y) {
    return this.vertices.get(this.key(x, y)) ?? -1
  }

  /** Whether a slot's gradient is unknown (the field undefined around it). */
  blind(slot) {
    return (this.vflag[slot] & BLIND) !== 0
  }

  /**
   * How much a vertex's forward differences changed over their step, the
   * larger (its stencils, consistent, cross no jump: 0).
   */
  stepChange(p) {
    const v = this.slot(p[0], p[1]), d = this.vd
    return v >= 0 && finite(d[3 * v]) ? Math.max(Math.abs(d[3 * v + 1] * this.step(v, 1)), Math.abs(d[3 * v + 2] * this.step(v, 2))) : 0
  }

  /**
   * A vertex's gradient next to a jump (checked once): a difference taken
   * across the jump (its step changing by half `scale`, the edge's change,
   * or more) is taken the other way instead when that is less steep. The
   * points whose data this changed are listed in `steadied`.
   */
  steady(p, scale) {
    const v = this.slot(p[0], p[1]), d = this.vd
    if (v < 0 || this.vflag[v] & STEADY || !finite(d[3 * v])) return
    this.vflag[v] |= STEADY
    const N = this.N
    for (const axis of [1, 2]) {
      const h = this.step(v, axis), g = d[3 * v + axis], change = Math.abs(g * h)
      if (!(change > scale / 2 && change > this.tolerance)) continue
      const qx = p[0] - (axis === 1 ? h : 0), qy = p[1] - (axis === 2 ? h : 0)
      if (!this.inside(qx, qy)) continue
      const w = this.sample(qx / N, qy / N, 'jump')
      if (finite(w) && Math.abs(d[3 * v] - w) < change / 2) { d[3 * v + axis] = (d[3 * v] - w) / h; this.steadied.push(p[0], p[1]) }
    }
  }
}
