import {FieldSampler} from './field_sampler.js'
import {FloatTable} from './float_table.js'

const finite = Number.isFinite

// A typed array on a resizable buffer (pages committed as written; views of
// it stay valid as it grows), of `length` elements at most.
const growable = (Type, length) => new Type(new ArrayBuffer(0, {maxByteLength: length * Type.BYTES_PER_ELEMENT}))
// Grows it to hold `length` elements, by a sixteenth at least (in place:
// no copy, so little slack is needed).
const ensure = (array, length) => {
  const b = array.buffer, bytes = length * array.BYTES_PER_ELEMENT
  if (bytes > b.byteLength) b.resize(Math.min(b.maxByteLength, Math.max(bytes, Math.ceil(b.byteLength * 1.0625 / 4096) * 4096)))
}
// A point's position along a grid line through a, b: x (y if vertical).
const position = (a, b, p) => a[0] === b[0] ? p[1] : p[0]

/**
 * Where a sampled field ends or jumps along triangle edges, and the
 * triangles' parts it leaves: bisection on edges (shared by domain
 * boundaries, the field defined at one end only, and two-sided jumps, both
 * ends defined), the cut points' data, and the clipping of a triangle into
 * pieces with their chords. Works on a FieldSampler's grid; how finely is
 * a `ruler`'s business ({units(dx, dy), span(dx, dy, u)}: lengths in
 * resolution units, and the grid length along a direction that is u units).
 *
 * Every result is kept per edge (both triangles sharing it get the same
 * point and data, so a surface built on them stays continuous across the
 * cut) and its samples per grid line (an edge on the same line, a child's
 * half side, starts from the tightest bracket they give).
 */
export class EdgeCutter {
  // Grid lines (by key → id; only those with samples or brackets): per
  // line its boundary samples (position along it, value), a list in the
  // order taken (first, last; per sample the next, -1 ending it); its jump
  // brackets [{p0, f0, d0, p1, f1, d1, J}] (few: by id, where there are).
  lines = new FloatTable(2, Int32Array)
  lineCount = 0
  lineFirst = growable(Int32Array, 2 ** 28)
  lineLast = growable(Int32Array, 2 ** 28)
  sampleAt = growable(Float64Array, 2 ** 28)
  sampleValue = growable(Float64Array, 2 ** 28)
  sampleNext = growable(Int32Array, 2 ** 28)
  samples = 0
  lineJumps = new Map()
  // Cuts: grid keys (a, b) (defined → undefined) → its index: per cut its
  // position t on a→b and its data's: ≥ 0 a cut point's (4 doubles from
  // there in cutData), else -1 − the vertex slot of a's data (the vertex's
  // own: the boundary at a itself).
  cuts = new FloatTable(2, Int32Array)
  cutT = growable(Float64Array, 2 ** 28)
  cutRef = growable(Float64Array, 2 ** 28)
  cutCount = 0
  // A cut point (x wrapped, y) → its data's offset in cutData: [f, ∂x, ∂y,
  // the forward differences' step (0: a copy of other data)].
  cutPoints = new FloatTable(2, Int32Array)
  cutData = growable(Float64Array, 4 * 2 ** 28)
  cutDataLength = 0
  // Jumps: grid keys (lower first) → the index of {t, da, db, J} | null in jumpRecords.
  jumps = new FloatTable(2, Int32Array)
  jumpRecords = []
  // Where the builder sets it (the smoothness given), exact(p, size): whether
  // a cut point p of a cell of `size` takes stencils exact on quartics; and
  // the stencils its cut points took (see stencilsAt()).
  exact = null
  stencils = new Map()

  /** @param sampler a FieldSampler (its stats count cuts and jumps) */
  constructor(sampler) {
    this.sampler = sampler
    this.stats = sampler.stats
  }

  /** Gives back its memory (at once); it is not used after. */
  release() {
    for (const t of [this.lines, this.cuts, this.cutPoints, this.jumps]) t.release()
    for (const a of [this.lineFirst, this.lineLast, this.sampleAt, this.sampleValue, this.sampleNext, this.cutT, this.cutRef, this.cutData]) a.buffer.transfer(0)
    this.lines = this.cuts = this.cutPoints = this.jumps = this.lineJumps = this.jumpRecords = this.stencils = null
  }

  // The line through grid points a, b: its id.
  #line(a, b) {
    const [k0, k1] = EdgeCutter.#lineKey(a, b)
    let l = this.lines.get(k0, k1)
    if (l === undefined) {
      this.lines.set(k0, k1, l = this.lineCount++)
      ensure(this.lineFirst, l + 1)
      ensure(this.lineLast, l + 1)
      this.lineFirst[l] = this.lineLast[l] = -1
    }
    return l
  }

  // Calls visit(position, value) for each of line l's samples, in the order taken.
  #samples(l, visit) {
    const at = this.sampleAt, value = this.sampleValue, next = this.sampleNext
    for (let i = this.lineFirst[l]; i >= 0; i = next[i]) visit(at[i], value[i])
  }

  // A sample of line l at a position: a new one appended (as a Map would).
  #addSample(l, t, v) {
    const at = this.sampleAt, next = this.sampleNext
    for (let i = this.lineFirst[l]; i >= 0; i = next[i]) if (at[i] === t) { this.sampleValue[i] = v; return }
    const i = this.samples++
    ensure(this.sampleAt, i + 1); ensure(this.sampleValue, i + 1); ensure(this.sampleNext, i + 1)
    this.sampleAt[i] = t
    this.sampleValue[i] = v
    this.sampleNext[i] = -1
    if (this.lineLast[l] >= 0) this.sampleNext[this.lineLast[l]] = i
    else this.lineFirst[l] = i
    this.lineLast[l] = i
  }

  // Its key: the direction (reduced, x first positive) and offset.
  static #lineKey(a, b) {
    let dx = b[0] - a[0], dy = b[1] - a[1]
    const gcd = (m, n) => n ? gcd(n, m % n) : Math.abs(m), g = gcd(dx, dy)
    dx /= g; dy /= g
    if (dx < 0 || (dx === 0 && dy < 0)) { dx = -dx; dy = -dy }
    // Exact: a cell's edges are at most 2^25 long in x (the grid's 2^26),
    // the offset an integer within 2^52.
    return [dx * 2 ** 28 + dy + 2 ** 27, dx * a[1] - dy * a[0] + 0]
  }


  /**
   * The boundary samples taken strictly between grid points a and b, on
   * their line: calls visit(u, value), u the position along a→b (0…1).
   */
  samplesBetween(a, b, visit) {
    const line = this.lines.get(...EdgeCutter.#lineKey(a, b))
    if (line === undefined) return
    const ta = position(a, b, a), tb = position(a, b, b)
    this.#samples(line, (t, f) => { if ((t - ta) * (t - tb) < 0) visit((t - ta) / (tb - ta), f) })
  }

  /**
   * The domain's boundary on the edge from defined a (data da) to undefined
   * b: {p, d}, its point (x unwrapped to a's side) and data. Bisection to a
   * quarter unit of `ruler` (along the edge, grid units at least one); an
   * edge on the same line as an earlier one starts from the tightest bracket
   * they give, else from where the edge crosses a guide chord (the
   * parent's), searching outwards in doubling steps: the boundary is near
   * it. The cut point's gradient by forward differences (a stencil would
   * reach across the boundary), at cutStep()'s step for a cell of `size`.
   */
  cut(a, da, b, size, ruler, guide) {
    const sampler = this.sampler, N = sampler.N
    const ka = sampler.key(a[0], a[1]), kb = sampler.key(b[0], b[1])
    let c = this.cuts.get(ka, kb)
    const at = t => [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])]
    if (c === undefined) {
      const precision = ruler.span(b[0] - a[0], b[1] - a[1], 1 / 4)
      const line = this.#line(a, b), ta = position(a, b, a), tb = position(a, b, b), length = Math.hypot(b[0] - a[0], b[1] - a[1])
      const probe = t => {
        const p = at(t), v = sampler.sample(p[0] / N, p[1] / N, 'boundary')
        this.#addSample(line, position(a, b, p), v)
        return v
      }
      let lo = 0, hi = 1, f = da[0]
      // A supplied boundary curve crossing a→b gives the cut (its first
      // crossing from a): the defined end there, stepped back towards a
      // while undefined; no bisection.
      const curve = this.curves ? this.curves.crossings(a, b) : []
      if (curve.length) {
        let t = curve[0][0], v = probe(t), back = precision / length
        while (!finite(v) && t > 0) { t = Math.max(0, t - back); back *= 2; v = t > 0 ? probe(t) : da[0] }
        lo = t; f = t > 0 ? v : da[0]; hi = lo
        this.stats.curveCuts++
      }
      const between = []
      this.#samples(line, (t, v) => { if ((t - ta) * (t - tb) < 0) between.push([(t - ta) / (tb - ta), v]) })
      between.sort((p, q) => p[0] - q[0])
      if (hi > lo) for (const [u, v] of between) {
        if (!finite(v)) { hi = u; break }
        lo = u; f = v
      }
      const guess = hi > lo && !between.length && guide ? EdgeCutter.#crossing(a, b, guide) : null
      if (guess !== null && length > 2 * precision) {
        let step = precision / length
        const v = probe(guess)
        if (finite(v)) {
          lo = guess, f = v
          for (let t = lo + step; t < hi; t = lo + (step *= 2)) {
            const w = probe(t)
            if (!finite(w)) { hi = t; break }
            lo = t, f = w
          }
        } else {
          hi = guess
          for (let t = hi - step; t > lo; t = hi - (step *= 2)) {
            const w = probe(t)
            if (finite(w)) { lo = t, f = w; break }
            hi = t
          }
        }
      }
      while ((hi - lo) * length > precision) {
        const mid = (lo + hi) / 2, v = probe(mid)
        if (finite(v)) { lo = mid; f = v } else hi = mid
      }
      // Shared by the edges on the line that find it.
      let ref
      if (lo === 0) ref = this.#dataRef(da)
      else {
        const p = at(lo), px = sampler.wrap(p[0])
        ref = this.cutPoints.get(px, p[1])
        if (ref === undefined) {
          const h = this.cutStep(size, a, da, p, f)
          // (Where the smoothness is given around it (`exact`, the
          // builder's), as on a curve: stencils exact on quartics, which the
          // clipped leaf's certificate needs.)
          ref = curve.length || this.exact?.(p, size) ? this.#curveCut(p, f, h, size, da, !curve.length) : this.#store([f, ...sampler.gradient(p[0], p[1], f, h, da)], h)
          this.cutPoints.set(px, p[1], ref)
        }
      }
      c = this.cutCount++
      ensure(this.cutT, c + 1); ensure(this.cutRef, c + 1)
      this.cutT[c] = lo
      this.cutRef[c] = ref
      this.cuts.set(ka, kb, c)
      this.stats.cuts++
    }
    return {p: at(this.cutT[c]), d: this.#data(this.cutRef[c])}
  }

  // Vertex data d as a reference (see cuts): its slot when it is a slot's
  // own (the vertex as it ends up, as steady() may change it), else a copy.
  #dataRef(d) {
    const vd = this.sampler.vd
    return d.buffer === vd.buffer ? -1 - (d.byteOffset - vd.byteOffset) / 24 : this.#store(d)
  }

  // A cut point on a supplied curve (or, `bisected`, one found by bisection
  // where the smoothness is given): its partials from stencils exact on
  // quartics (FieldSampler.partial(): the vertices' own), the spacing the
  // largest of size/8, size/16, ... (down to the forward step h) at which one
  // fits in the domain; stored with the step of a forward difference of the
  // same noise gain (2/h = Σ|w|/s). An axis no stencil fits takes the forward
  // difference (stats.curveCutsForward, stats.exactCutsForward: its h → 0
  // model is then an assumption, docs/bezier-surface.md §4.2). Where both
  // axes have stencils, `stencils` keeps them (data offset → [index, spacing]
  // per axis): the clipped leaf's certificate reads them.
  #curveCut(p, f, h, size, da, bisected = false) {
    const sampler = this.sampler, g = [0, 0], used = []
    let step = Infinity, forward = false
    for (const axis of [1, 2]) {
      let q = null, at = 0
      for (let s = size / 8; !q && s >= h; s /= 2) {
        q = sampler.partial(p[0], p[1], f, axis, s)
        if (q) step = Math.min(step, 2 * s / FieldSampler.stencilGain(q.stencil)), at = s
      }
      if (q) g[axis - 1] = q.g, used.push(q.stencil, at)
      else {
        forward = true
        const d = sampler.difference(p[0], p[1], f, axis, h)
        g[axis - 1] = d ? d.g : da[axis]
        step = Math.min(step, h)
      }
    }
    if (forward) this.stats[bisected ? 'exactCutsForward' : 'curveCutsForward']++
    else if (bisected) this.stats.exactCuts++
    const ref = this.#store([f, g[0], g[1]], step)
    if (!forward && this.exact) this.stencils.set(ref, used)
    return ref
  }

  /**
   * The stencils a cut point's data (its offset in cutData) came from: per
   * axis (x, y) [index (FieldSampler's STENCILS), spacing], or undefined
   * (a forward difference, a copy; recorded where `exact` is set only).
   */
  stencilsAt(offset) {
    return this.stencils.get(offset)
  }

  #store(d, h = 0) {
    const o = this.cutDataLength
    ensure(this.cutData, o + 4)
    this.cutData[o] = d[0]; this.cutData[o + 1] = d[1]; this.cutData[o + 2] = d[2]; this.cutData[o + 3] = h
    this.cutDataLength = o + 4
    return o
  }

  /** The step of the cut point at (x, y)'s forward differences, or undefined (not a cut point). */
  cutStepAt(x, y) {
    const ref = this.cutPoints.get(this.sampler.wrap(x), y)
    return ref === undefined ? undefined : this.cutData[ref + 3]
  }

  /**
   * The noise bound of a forward difference's step (grid units) for a cell
   * of `size` at noise σ (the global noise where larger), in [the small
   * step, size/4]. A step h gives the cell's patches a gradient gain of
   * about size/h (in half cell sizes: FieldSampler.LEBESGUE_SLOPE of Λ per
   * unit), so noise a = NOISE_SPREAD·σ adds LEBESGUE_SLOPE·(size/h)·a to the
   * cell's roughness B. Kept within half of what leaves the cell acceptable
   * (noiseLimit·B ≤ tolerance / 2): h ≥ 2·noiseLimit·LEBESGUE_SLOPE·a·size /
   * tolerance. Where σ is the global noise of a clean field, this is below
   * the small step, which is kept.
   */
  noiseStep(size, sigma) {
    const sampler = this.sampler, a = FieldSampler.NOISE_SPREAD * Math.max(sigma, this.stats.noise)
    return Math.min(size / 4, Math.max(sampler.ratio * size, 2 * sampler.noiseLimit * FieldSampler.LEBESGUE_SLOPE * a * size / sampler.tolerance))
  }

  // The step (grid units) of the forward differences of a cut point p
  // (value f) on the edge from a (data da), for a cell of `size`. Its
  // gradient is off by |f''|·h/2 (truncation) plus 2a/h (noise a =
  // NOISE_SPREAD·σ, σ the sampler's local one or the global noise): their sum
  // is least at h = 2·(a/|f''|)^½ (f'' from how far f is off da's tangent
  // plane: free). The noise bound (noiseStep()), but not beyond that optimum,
  // nor below the small step or above size/4.
  cutStep(size, a, da, p, f) {
    const sampler = this.sampler, lo = sampler.ratio * size, noise = FieldSampler.NOISE_SPREAD * Math.max(sampler.local, this.stats.noise)
    const need = this.noiseStep(size, sampler.local)
    if (!(need > lo)) return lo
    const dx = p[0] - a[0], dy = p[1] - a[1], r2 = dx * dx + dy * dy
    const curvature = r2 > 0 ? 2 * Math.abs(f - da[0] - da[1] * dx - da[2] * dy) / r2 : 0
    const best = curvature > 0 ? 2 * Math.sqrt(noise / curvature) : Infinity
    return Math.min(size / 4, Math.max(lo, Math.min(need, best)))
  }

  // The data a reference points at.
  #data(ref) {
    if (ref >= 0) return this.cutData.subarray(ref, ref + 3)
    const v = -1 - ref
    return this.sampler.vd.subarray(3 * v, 3 * v + 3)
  }

  /**
   * A jump on the edge a→b (both defined, data da, db): {t, da, db, J}, its
   * point a + t·(b − a) with the data on a's side and on b's side there,
   * and its size; or null. Shared by the edge's two triangles (and found
   * once).
   */
  jump(a, da, b, db, size, ruler) {
    const sampler = this.sampler, ka = sampler.key(a[0], a[1]), kb = sampler.key(b[0], b[1]), flip = ka > kb, lo = flip ? kb : ka, hi = flip ? ka : kb
    const j = this.jumps.get(lo, hi)
    let c = j === undefined ? undefined : this.jumpRecords[j]
    if (c === undefined) {
      const before = this.stats.evaluations
      const precision = ruler.span(b[0] - a[0], b[1] - a[1], 1 / 4)
      c = flip ? this.#findJump(b, db, a, da, size, precision) : this.#findJump(a, da, b, db, size, precision)
      // A verdict that took no samples is not kept: it is as cheap to find
      // again, and there are millions of them (every edge of a fine field).
      if (c || this.stats.evaluations > before) {
        this.jumps.set(lo, hi, this.jumpRecords.length)
        this.jumpRecords.push(c)
      }
      if (c) this.stats.jumps++
    }
    if (!c) return null
    return flip ? {t: 1 - c.t, da: c.db, db: c.da, J: c.J} : c
  }

  // The gradient at p (value f) on one side of a jump of size J, whose own
  // side is towards `away` (a direction): each difference is taken away
  // from the jump (a stencil would reach across it), and checked against
  // the side's vertex gradient `ref` (a step across the jump changes by
  // about J); the other way if not, else ref's.
  #sideGradient(p, f, h, away, ref, J) {
    const sampler = this.sampler, N = sampler.N, out = [f, ref[1], ref[2]]
    for (const axis of [1, 2]) {
      let s = Math.sign(away[axis - 1]) || 1
      for (let attempt = 0; attempt < 2; attempt++, s = -s) {
        const qx = p[0] + (axis === 1 ? s * h : 0), qy = p[1] + (axis === 2 ? s * h : 0)
        if (!sampler.inside(qx, qy)) continue
        const w = sampler.sample(qx / N, qy / N, 'jump')
        if (finite(w) && Math.abs(w - f - s * h * ref[axis]) <= J / 2) { out[axis] = s * (w - f) / h; break }
      }
    }
    return out
  }

  // Finds a jump on edge a→b: the endpoints' values differ by more than the
  // Hermite edge's gradients explain (no evaluation), and bisecting the
  // edge (keeping the half whose change its endpoints' gradients explain
  // least) keeps that unexplained change above the tolerance, in one half
  // only (the other's explained), and not shrinking (by at most 30 % over
  // the last two halvings), down to a bracket within `precision`: a steep
  // but smooth front shrinks it by half per halving once the bracket is
  // within the front, a logarithmic point by n−2 / n (n halvings from the
  // point's distance) once the bracket nears it. It starts from the
  // narrowest jump bracket already found along the edge's line.
  #findJump(a, da, b, db, size, precision) {
    const sampler = this.sampler, tolerance = sampler.tolerance
    const ex = b[0] - a[0], ey = b[1] - a[1], length = Math.hypot(ex, ey)
    const at = t => [a[0] + t * ex, a[1] + t * ey]
    const [k0, k1] = EdgeCutter.#lineKey(a, b), pa = position(a, b, a), span = position(a, b, b) - pa
    let lo = 0, hi = 1, fl = da[0], fh = db[0], known = null
    for (const r of this.lineJumps.get(this.lines.get(k0, k1)) ?? []) {
      let t0 = (r.p0 - pa) / span, t1 = (r.p1 - pa) / span, f0 = r.f0, f1 = r.f1, d0 = r.d0, d1 = r.d1
      if (t0 > t1) [t0, t1, f0, f1, d0, d1] = [t1, t0, f1, f0, d1, d0]
      if (t0 >= 0 && t1 <= 1 && t1 - t0 < hi - lo) lo = t0, hi = t1, fl = f0, fh = f1, known = {d0, d1, J: r.J}
    }
    const along = d => d[1] * ex + d[2] * ey
    let slope
    if (!known) {
      // The endpoints' values differ by more than the tolerance and than
      // the gradients account for along the edge, and than they differ: a
      // jump does not show in either side's gradient (and its sides' agree);
      // a smooth front does (an erratic field's differ at random).
      const explains = (ga, gb) => {
        const r = Math.abs(db[0] - da[0] - (ga + gb) / 2)
        return !(r > tolerance && r > (Math.abs(ga) + Math.abs(gb)) / 2 && r > 4 * Math.abs(ga - gb))
      }
      if (explains(along(da), along(db))) {
        // Unless an end's gradient came from a stencil across a jump: its
        // change half the edge's or more, and 8 times the other's (an
        // erratic field: both alike), and with the other's gradient the
        // edge is a jump, or (a jump next to the end, not on the edge) the
        // other's explains the edge closely while its own is far off.
        // Checked (once).
        const df = db[0] - da[0], scale = Math.abs(df), ca = sampler.stepChange(a), cb = sampler.stepChange(b)
        const loud = (c, other, g, h) => c > Math.max(scale / 2, tolerance) && c > 8 * other
          && (!explains(h, h) || Math.abs(df - h) <= Math.max(tolerance, scale / 4) && Math.abs(g - h) > 4 * Math.max(tolerance, scale))
        if (loud(ca, cb, along(da), along(db))) sampler.steady(a, scale)
        else if (loud(cb, ca, along(db), along(da))) sampler.steady(b, scale)
        else return null
        if (explains(along(da), along(db))) return null
      }
      slope = (along(da) + along(db)) / 2
    } else slope = (along(known.d0) + along(known.d1)) / 2
    const residual = (l, f0, h, f1) => Math.abs(f1 - f0 - (h - l) * slope)
    const probe = t => { const p = at(t); return sampler.sample(p[0] / sampler.N, p[1] / sampler.N, 'jump') }
    const history = [residual(lo, fl, hi, fh)]
    let steps = 0
    while ((hi - lo) * length > precision || !known && steps < 2) {
      if ((hi - lo) * length < precision / 8) return null
      const mid = (lo + hi) / 2, fm = probe(mid)
      if (!finite(fm)) return null
      const r0 = residual(lo, fl, mid, fm), r1 = residual(mid, fm, hi, fh)
      if (r0 >= r1) hi = mid, fh = fm
      else lo = mid, fl = fm
      const r = Math.max(r0, r1), n = history.push(r)
      steps++
      if (!(r > tolerance)) return null
      // A jump is in one half: the other's change is explained (an erratic
      // field leaves both unexplained).
      if (Math.min(r0, r1) > r / 2) return null
      if (n >= 3 && r < .5 * history[n - 3]) return null
    }
    const n = history.length
    if (!known && !(n >= 3 && history[n - 1] >= .7 * history[n - 3])) return null
    const J = history[n - 1], h = sampler.ratio * size
    const pl = at(lo), ph = at(hi), mid = (lo + hi) / 2, pm = at(mid)
    const dl = lo === 0 ? da : known && known.d0 ? known.d0 : this.#sideGradient(pl, fl, h, [-ex, -ey], da, J)
    const dh = hi === 1 ? db : known && known.d1 ? known.d1 : this.#sideGradient(ph, fh, h, [ex, ey], db, J)
    if (!known || steps) {
      const line = this.#line(a, b)
      if (!this.lineJumps.has(line)) this.lineJumps.set(line, [])
      this.lineJumps.get(line).push({p0: pa + lo * span, f0: fl, d0: dl, p1: pa + hi * span, f1: fh, d1: dh, J})
    }
    const extend = (d, p) => [d[0] + d[1] * (pm[0] - p[0]) + d[2] * (pm[1] - p[1]), d[1], d[2]]
    return {t: mid, da: extend(dl, pl), db: extend(dh, ph), J}
  }

  /**
   * A triangle T's defined part, with vertex data D, as pieces [{P, D, J}]
   * (clipped at the boundary, and split along a jump: each side from its
   * own data; J: the jump's size, on pieces next to one) and its chords
   * {p, q, inside, jump} (the boundary as clipped; a jump's with `jump`, the
   * data of both sides at its ends [{p, d: [near side's, far side's]}];
   * inside: a vertex on side 0 for a boundary, side 1's vertex for a jump).
   * `size`: the cell's, for the cut points' gradient step.
   */
  clip(T, D, size, ruler, guide) {
    const ok = D.map(d => finite(d[0]))
    if (!ok[0] && !ok[1] && !ok[2]) return {pieces: [], chords: []}
    // Jumps on the edges between defined vertices: a vertex on its own
    // (both its edges cut, or the cut edge's end when the third vertex is
    // undefined) is side 1, the others side 0. Any other pattern: none.
    const jumps = [null, null, null], side = ok.map(o => o ? 0 : -1)
    let count = 0
    for (let i = 0; i < 3; i++) {
      const j = (i + 1) % 3
      if (ok[i] && ok[j] && (jumps[i] = this.jump(T[i], D[i], T[j], D[j], size, ruler))) count++
    }
    let lone = -1
    if (count === 2) lone = jumps[0] && jumps[1] ? 1 : jumps[1] && jumps[2] ? 2 : 0
    else if (count === 1 && !(ok[0] && ok[1] && ok[2])) lone = (jumps.findIndex(Boolean) + 1) % 3
    if (lone < 0) jumps.fill(null), count = 0
    else side[lone] = 1
    if (!count && ok[0] && ok[1] && ok[2]) return {pieces: [{P: T, D}], chords: []}
    const pieces = [], cuts = [], marks = []
    for (const s of count ? [0, 1] : [0]) {
      const polygon = []
      for (let i = 0; i < 3; i++) {
        const j = (i + 1) % 3
        if (side[i] === s) polygon.push({p: T[i], d: D[i]})
        if (side[i] === side[j] || side[i] !== s && side[j] !== s) continue
        if (side[i] < 0 || side[j] < 0) {
          const c = ok[i] ? this.cut(T[i], D[i], T[j], size, ruler, guide) : this.cut(T[j], D[j], T[i], size, ruler, guide)
          polygon.push(c)
          cuts.push(c.p)
        } else {
          const c = jumps[i], p = [T[i][0] + c.t * (T[j][0] - T[i][0]), T[i][1] + c.t * (T[j][1] - T[i][1])]
          polygon.push({p, d: side[i] === s ? c.da : c.db, J: c.J})
          if (s === 0) marks.push({p, d: side[i] === 0 ? [c.da, c.db] : [c.db, c.da]})
        }
      }
      for (let i = 1; i + 1 < polygon.length; i++) {
        const q = [polygon[0], polygon[i], polygon[i + 1]]
        const area = (q[1].p[0] - q[0].p[0]) * (q[2].p[1] - q[0].p[1]) - (q[2].p[0] - q[0].p[0]) * (q[1].p[1] - q[0].p[1])
        const J = Math.max(0, ...q.map(x => x.J ?? 0))
        if (area !== 0) pieces.push({P: q.map(x => x.p), D: q.map(x => x.d), J})
      }
    }
    const chords = []
    if (cuts.length) chords.push({p: cuts[0], q: cuts[1], inside: T[ok.indexOf(true)], jump: null})
    if (marks.length === 2) chords.push({p: marks[0].p, q: marks[1].p, inside: T[lone], jump: marks})
    return {pieces, chords}
  }

  /**
   * Whether the domain's boundary strays from any of `chords` by more than
   * the allowance (half a unit of `ruler` across the chord, grid units at
   * least one) at its midpoint: defined beyond it (by the allowance plus
   * the cuts' own precision, a quarter unit: a cut is on the defined side),
   * or undefined within it. Two evaluations per chord at most: what the
   * chords do not show, between their cuts (a corner, a lobe). A jump's
   * chord: whether either side reaches beyond it so (the field there nearer
   * that side's value, extrapolated from the chord's ends, than the
   * other's); two. Sampled through the cache: a cell decided again with
   * the same chords asks for the same points.
   */
  bulges(chords, ruler) {
    const sampler = this.sampler
    for (const chord of chords) {
      const {p, q, inside} = chord, dx = q[0] - p[0], dy = q[1] - p[1], length = Math.hypot(dx, dy)
      if (ruler.units(dx, dy) <= 1 || length <= 2) continue
      const m = [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2]
      // The unit normal away from the defined vertex (a jump's: side 1's).
      let nx = -dy / length, ny = dx / length
      if (nx * (inside[0] - m[0]) + ny * (inside[1] - m[1]) > 0) nx = -nx, ny = -ny
      const allowance = ruler.span(nx, ny, 1 / 2), out = allowance + ruler.span(nx, ny, 1 / 4)
      if (!chord.jump) {
        const ox = m[0] + out * nx, oy = m[1] + out * ny
        if (sampler.inside(ox, oy) && finite(sampler.value(ox, oy, 'boundary'))) return true
        const ix = m[0] - allowance * nx, iy = m[1] - allowance * ny
        if (sampler.inside(ix, iy) && !finite(sampler.value(ix, iy, 'boundary'))) return true
        continue
      }
      // Side s's value at (x, y): the mean of its extrapolations from the ends.
      const predict = (s, x, y) => chord.jump.reduce((sum, {p, d}) => sum + d[s][0] + d[s][1] * (x - p[0]) + d[s][2] * (y - p[1]), 0) / 2
      // Beyond the chord away from side 1's vertex is side 0, and vice versa.
      for (const [sign, s] of [[1, 0], [-1, 1]]) {
        const ox = m[0] + sign * out * nx, oy = m[1] + sign * out * ny
        if (!sampler.inside(ox, oy)) continue
        const v = sampler.value(ox, oy, 'jump')
        if (finite(v) && Math.abs(v - predict(1 - s, ox, oy)) < Math.abs(v - predict(s, ox, oy))) return true
      }
    }
    return false
  }

  // Where edge a→b first crosses one of the chords (t in (0, 1)), or null.
  static #crossing(a, b, chords) {
    let best = null
    const ex = b[0] - a[0], ey = b[1] - a[1]
    for (const {p: c, q: d} of chords) {
      const sx = d[0] - c[0], sy = d[1] - c[1], den = ex * sy - ey * sx
      if (!den) continue
      const qx = c[0] - a[0], qy = c[1] - a[1], t = (qx * sy - qy * sx) / den, u = (qx * ey - qy * ex) / den
      if (t > 0 && t < 1 && u >= 0 && u <= 1 && (best === null || t < best)) best = t
    }
    return best
  }
}
