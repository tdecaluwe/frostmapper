// The domain's boundary curves a field supplies (field.boundary(), see
// SurfaceBuilder and docs/bezier-surface.md §1, §3.14), sampled once into
// polylines in grid coordinates (x unwrapped along a component when periodic),
// each oriented with the domain on its left.
//
// A curve is {at(t) → [x, y] plane coordinates or null, t0 < t1, closed,
// inside, bend}: `inside` +1 if the domain is on the left of increasing t, −1
// on the right (absent: found by probing the field); `bend(ta, tb, pa, pb)` an
// upper bound on |p''| (plane units per t²) over [ta, tb], given the curve's
// points pa, pb there (absent or null: none known).
//
// With a bend bound, every chord is certified: a curve with |p''| ≤ M on
// [ta, tb] is within M·(t − ta)(tb − t)/2 ≤ M·(tb − ta)²/8 of its chord
// (docs/proofs/curves/), and the chord is accepted when that is within the
// allowance (a quarter unit of the resolution metric in every direction, at
// both ends) or the chord, so widened, misses the build rectangle. Vertices
// are curve evaluations (no bisection), spaced near the largest certified
// step. The curve must be defined on all of [t0, t1] (no null), as a finite
// bound implies; a null there voids the certificate (the curve is sampled
// as without one). A chord ends at each of the curve's `breaks` (corners),
// so `bend` is only asked about intervals between two of them.
//
// Without a bound, a chord's parameter midpoint is evaluated and the chord
// kept when the midpoint is within the allowance of it (a heuristic: no finite
// set of samples certifies a sagitta, docs/bezier-surface.md §5.10); runs of
// null parameters end a piece, their ends found by bisection in t. Such a
// component, and every leaf it crosses, counts as uncertified.
//
// Each piece is checked against the field: on its two sides, at a quarter,
// half and three quarters of its vertices (two evaluations each, four
// allowances off the chord), the first pair reading defined on one side and
// undefined on the other decides. A piece whose given `inside` it
// contradicts is dropped; without `inside`, it gives the side, and a piece
// no pair decides is dropped.

const finite = Number.isFinite
// Bucket side of the segment index (grid units).
const BUCKET = 2 ** 16
// The first step of a certified march: this fraction of the parameter range.
const FIRST_STEP = 1 / 64
// A step is grown at most this much after an accepted chord.
const GROWTH = 2
// The uncertified sampling's starting parameters per curve.
const HEURISTIC_START = 256

export class BoundaryCurves {
  // Components: {xs, ys, closed, wrap (x shift of a periodic loop), id, certified, band (grid units)}.
  components = []
  // Segment index: bucket key → [component, index, x shift]...
  buckets = new Map()
  stats = {components: 0, closed: 0, open: 0, vertices: 0, curveEvaluations: 0, probeEvaluations: 0, certified: 0, uncertified: 0, rejected: 0, band: 0}

  /**
   * @param sampler a FieldSampler (its grid N, periodicX, inside(); probes counted as kind 'boundary')
   * @param allowance (x, y) → the chord's allowance at a grid point (grid units, ≥ 1)
   */
  constructor(sampler, allowance) {
    this.sampler = sampler
    this.N = sampler.N
    this.periodicX = sampler.periodicX
    this.allowance = allowance
  }

  /**
   * Samples the curves. toGrid: plane → grid coordinates (affine); scale: a
   * bound on how much it lengthens a plane vector (grid units per plane unit).
   */
  supply(curves, toGrid, scale) {
    for (const curve of curves) {
      if (!(curve && typeof curve.at === 'function' && curve.t1 > curve.t0)) continue
      const certified = typeof curve.bend === 'function' ? this.#certified(curve, toGrid, scale) : null
      const pieces = certified ?? this.#heuristic(curve, toGrid)
      for (const p of pieces) this.#add(p, curve, !!certified)
    }
  }

  #point(at, t, toGrid) {
    this.stats.curveEvaluations++
    let p
    try { p = at(t) } catch { p = null }
    if (!p || !finite(p[0]) || !finite(p[1])) return null
    return [p, toGrid(p)]
  }

  // Each point near its predecessor (periodic x).
  #unwrap(g, ref) {
    if (!this.periodicX || !ref) return g
    return [g[0] - this.N * Math.round((g[0] - ref[0]) / this.N), g[1]]
  }

  // Whether the chord a, b widened by s misses the build rectangle.
  #outside(a, b, s) {
    const N = this.N
    if (Math.max(a[1], b[1]) + s < 0 || Math.min(a[1], b[1]) - s > N) return true
    return !this.periodicX && (Math.max(a[0], b[0]) + s < 0 || Math.min(a[0], b[0]) - s > N)
  }

  // The certified march: one piece, or null (a null point, or no step certified).
  #certified({at, t0, t1, closed = false, bend, breaks = []}, toGrid, scale) {
    const span = t1 - t0
    let ta = t0, A = this.#point(at, t0, toGrid)
    if (!A) return null
    const xs = [A[1][0]], ys = [A[1][1]]
    // A chord never spans a break (a corner: p'' is bounded on each side only).
    const stops = [...breaks.filter(b => b > t0 && b < t1), t1].sort((a, b) => a - b)
    let G = A[1], step = span * FIRST_STEP, band = 0, k = 0
    while (ta < t1) {
      while (stops[k] <= ta) k++
      const tb = Math.min(stops[k], ta + step), B = this.#point(at, tb, toGrid)
      if (!B) return null
      let M
      try { M = bend(ta, tb, A[0], B[0]) } catch { M = Infinity }
      const GB = this.#unwrap(B[1], G), s = finite(M) && M >= 0 ? M * (tb - ta) ** 2 / 8 * scale : Infinity
      const allow = Math.min(this.allowance(G[0], G[1]), this.allowance(GB[0], GB[1]))
      const inside = s <= allow
      if (!inside && !(finite(s) && this.#outside(G, GB, s))) {
        if (tb - ta <= 1e-12 * span) return null
        step = (tb - ta) * (finite(s) ? Math.min(.5, Math.max(1 / 8, .9 * Math.sqrt(allow / s))) : 1 / 4)
        continue
      }
      if (inside) band = Math.max(band, s)
      xs.push(GB[0]); ys.push(GB[1])
      step = (tb - ta) * Math.min(GROWTH, s > 0 ? .9 * Math.sqrt(allow / s) : GROWTH)
      ta = tb; A = B; G = GB
    }
    return [{xs, ys, loop: closed, band}]
  }

  // Without a bound (see above): pieces of the defined runs.
  #heuristic({at, t0, t1, closed = false, breaks = []}, toGrid) {
    const span = t1 - t0, pieces = []
    let cur = null
    const ev = t => { const r = this.#point(at, t, toGrid); return r && r[1] }
    const begin = (t, P) => { cur = {xs: [P[0]], ys: [P[1]], ta: t, tb: t, band: Infinity}; pieces.push(cur) }
    const emit = (t, P) => { cur.xs.push(P[0]); cur.ys.push(P[1]); cur.tb = t }
    const last = () => [cur.xs[cur.xs.length - 1], cur.ys[cur.ys.length - 1]]
    // The run's start between tb (defined, B) and lo (undefined): bisection, then chords to B.
    const start = (lo, tb, B) => {
      let hi = tb, Bk = B
      const back = []
      for (let k = 0; k < 60 && hi - lo > 1e-15 * span; k++) {
        const m = (lo + hi) / 2, P = ev(m)
        if (P) { back.push([m, this.#unwrap(P, Bk)]); hi = m; Bk = back[back.length - 1][1] } else lo = m
      }
      back.reverse()
      if (!back.length) return begin(tb, B)
      begin(back[0][0], back[0][1])
      for (let i = 1; i < back.length; i++) chord(back[i - 1][0], back[i - 1][1], back[i][0], back[i][1])
      chord(back[back.length - 1][0], back[back.length - 1][1], tb, this.#unwrap(B, back[back.length - 1][1]))
    }
    // The run's end between ta (defined, A) and tb (undefined).
    const end = (ta, A, tb) => {
      for (let k = 0; k < 60 && tb - ta > 1e-15 * span; k++) {
        const tm = (ta + tb) / 2, M = ev(tm)
        if (M) { const U = this.#unwrap(M, A); chord(ta, A, tm, U); ta = tm; A = U } else tb = tm
      }
    }
    const chord = (ta, A, tb, B, depth = 0) => {
      const dx = B[0] - A[0], dy = B[1] - A[1], L = Math.hypot(dx, dy)
      const allow = Math.min(this.allowance(A[0], A[1]), this.allowance(B[0], B[1]))
      if (L <= allow) return emit(tb, B)
      const tm = (ta + tb) / 2
      if (tb - ta <= 1e-13 * span || depth > 60) return begin(tb, B)
      const M0 = ev(tm)
      if (!M0) { end(ta, A, tm); start(tm, tb, B); return }
      const M = this.#unwrap(M0, A), u = ((M[0] - A[0]) * dx + (M[1] - A[1]) * dy) / (L * L)
      const dev = Math.abs((M[0] - A[0]) * dy - (M[1] - A[1]) * dx) / L
      if (dev <= allow && u > 0 && u < 1) { emit(tm, M); emit(tb, B); return }
      chord(ta, A, tm, M, depth + 1)
      chord(tm, last(), tb, this.#unwrap(B, last()), depth + 1)
    }
    const ts = new Set()
    for (let k = 0; k <= HEURISTIC_START; k++) ts.add(t0 + span * k / HEURISTIC_START)
    for (const b of breaks) if (b > t0 && b < t1) ts.add(b)
    const T = [...ts].sort((a, b) => a - b)
    let prevT = T[0], prev = ev(prevT)
    if (prev) begin(prevT, prev)
    for (let i = 1; i < T.length; i++) {
      const t = T[i], P = ev(t)
      if (prev && P) chord(prevT, last(), t, this.#unwrap(P, last()))
      else if (prev && !P) { end(prevT, last(), t); cur = null }
      else if (!prev && P) start(prevT, t, P)
      prevT = t; prev = P
    }
    // A closed curve: its last piece runs on into its first.
    let loop = false
    if (closed && pieces.length && pieces[0].ta === T[0] && pieces[pieces.length - 1].tb === T[T.length - 1]) {
      if (pieces.length === 1) loop = true
      else {
        const first = pieces.shift(), lastP = pieces[pieces.length - 1]
        const sh = this.periodicX ? this.N * Math.round((lastP.xs[lastP.xs.length - 1] - first.xs[0]) / this.N) : 0
        for (let i = 1; i < first.xs.length; i++) { lastP.xs.push(first.xs[i] + sh); lastP.ys.push(first.ys[i]) }
      }
    }
    return pieces.map(p => ({xs: p.xs, ys: p.ys, loop, band: Infinity}))
  }

  #add({xs, ys, loop, band}, curve, certified) {
    const st = this.stats
    if (xs.length < 2) return
    let wrap = 0
    if (loop) {
      // Closed: the last vertex is the first (a period away when periodic).
      wrap = this.periodicX ? this.N * Math.round((xs[xs.length - 1] - xs[0]) / this.N) : 0
      xs[xs.length - 1] = xs[0] + wrap; ys[ys.length - 1] = ys[0]
    }
    const given = curve.inside === 1 || curve.inside === -1 ? curve.inside : 0
    let side = given
    const seen = this.#probe(xs, ys, given)
    if (given ? seen === -given : !seen) { st.rejected++; return }
    if (!given) side = seen
    if (side < 0) { xs = xs.slice().reverse(); ys = ys.slice().reverse(); wrap = -wrap }
    const c = {xs, ys, closed: loop, wrap, id: this.components.length, certified, band}
    this.components.push(c)
    st.components++
    if (loop) st.closed++; else st.open++
    if (certified) st.certified++, st.band = Math.max(st.band, band)
    else st.uncertified++
    st.vertices += xs.length
    this.#index(c)
  }

  // The side the field is defined on: +1 left of the polyline, −1 right, 0
  // unseen. With `given`, the first conclusive probe pair (a contradiction
  // shows at once); without, the same.
  #probe(xs, ys, given) {
    const n = xs.length
    for (const f of [.5, .25, .75]) {
      const i = Math.min(n - 2, Math.max(0, Math.floor(f * (n - 1))))
      const A = [xs[i], ys[i]], B = [xs[i + 1], ys[i + 1]], L = Math.hypot(B[0] - A[0], B[1] - A[1])
      if (!L) continue
      const P = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2], nl = [-(B[1] - A[1]) / L, (B[0] - A[0]) / L]
      const d = 4 * this.allowance(P[0], P[1])
      const l = [P[0] + d * nl[0], P[1] + d * nl[1]], r = [P[0] - d * nl[0], P[1] - d * nl[1]]
      if (!this.sampler.inside(l[0], l[1]) || !this.sampler.inside(r[0], r[1])) continue
      const dl = this.#defined(l), dr = this.#defined(r)
      if (dl && !dr) return 1
      if (!dl && dr) return -1
    }
    return 0
  }

  #defined(p) {
    this.stats.probeEvaluations += 1
    return finite(this.sampler.sample(p[0] / this.N, p[1] / this.N, 'boundary'))
  }

  // --- Index and queries ---

  #index(c) {
    const N = this.N
    for (let i = 0; i + 1 < c.xs.length; i++) {
      const ax = c.xs[i], ay = c.ys[i], bx = c.xs[i + 1], by = c.ys[i + 1], shifts = [0]
      if (this.periodicX) {
        shifts[0] = -Math.floor(Math.min(ax, bx) / N) * N
        if (Math.max(ax, bx) + shifts[0] > N) shifts.push(shifts[0] - N)
      }
      for (const o of shifts) {
        const x0 = Math.min(ax, bx) + o, x1 = Math.max(ax, bx) + o, y0 = Math.min(ay, by), y1 = Math.max(ay, by)
        for (let j = Math.floor(y0 / BUCKET); j <= Math.floor(y1 / BUCKET); j++) for (let k = Math.floor(x0 / BUCKET); k <= Math.floor(x1 / BUCKET); k++) {
          const key = j * 4096 + k + 2048
          let b = this.buckets.get(key)
          if (!b) this.buckets.set(key, b = [])
          b.push(c.id, i, o)
        }
      }
    }
  }

  /** Segments meeting the closed rectangle: [{ax, ay, bx, by, c, i, o}] (x shifted by o). */
  segmentsInRect(x0, y0, x1, y1) {
    const out = [], seen = new Set()
    for (let j = Math.floor(y0 / BUCKET); j <= Math.floor(y1 / BUCKET); j++) for (let k = Math.floor(x0 / BUCKET); k <= Math.floor(x1 / BUCKET); k++) {
      const b = this.buckets.get(j * 4096 + k + 2048)
      if (!b) continue
      for (let m = 0; m < b.length; m += 3) {
        const key = b[m] * 1e9 + b[m + 1] * 4 + (b[m + 2] > 0 ? 1 : b[m + 2] < 0 ? 2 : 0)
        if (seen.has(key)) continue
        seen.add(key)
        const c = this.components[b[m]], i = b[m + 1], o = b[m + 2]
        const s = {ax: c.xs[i] + o, ay: c.ys[i], bx: c.xs[i + 1] + o, by: c.ys[i + 1], c: b[m], i, o}
        if (segRect(s, x0, y0, x1, y1)) out.push(s)
      }
    }
    return out
  }

  /** Crossings of segment a→b (grid points) by the curves: sorted [t, sign]. */
  crossings(a, b) {
    const N = this.N, base = this.periodicX ? -Math.floor(Math.min(a[0], b[0]) / N) * N : 0
    const x0 = Math.min(a[0], b[0]), x1 = Math.max(a[0], b[0]), y0 = Math.min(a[1], b[1]), y1 = Math.max(a[1], b[1])
    const out = []
    for (const k of this.periodicX && x1 + base > N ? [base, base - N] : [base]) {
      for (const s of this.segmentsInRect(x0 + k, y0, x1 + k, y1)) {
        const r = segSeg(a[0] + k, a[1], b[0] + k, b[1], s.ax, s.ay, s.bx, s.by)
        if (r) out.push(r)
      }
    }
    out.sort((p, q) => p[0] - q[0])
    // (A crossing at a vertex two segments share, counted once.)
    return out.filter((r, i) => i === 0 || r[0] - out[i - 1][0] > 1e-12)
  }

  /**
   * Whether grid point (gx, gy) is inside by the segments segs of a leaf
   * (x0, y0, x1, y1): the rule BezierSurface.at() applies (the nearest point
   * of their parts in the leaf; the side of it; at a vertex, its wedge).
   */
  insideAt(segs, x0, y0, x1, y1, gx, gy) {
    let best = Infinity, bs = null, bt = 0, bend = false
    for (const s of segs) {
      const r = clipRect(s.ax, s.ay, s.bx, s.by, x0, y0, x1, y1)
      if (!r) continue
      const dx = s.bx - s.ax, dy = s.by - s.ay, l2 = dx * dx + dy * dy
      let t = l2 ? ((gx - s.ax) * dx + (gy - s.ay) * dy) / l2 : 0
      t = Math.max(r[0], Math.min(r[1], t))
      const d = Math.hypot(gx - s.ax - t * dx, gy - s.ay - t * dy)
      if (d < best) best = d, bs = s, bt = t, bend = (t === r[0] && r[0] > 0) || (t === r[1] && r[1] < 1)
    }
    if (!bs) return true
    const left = (px, py, qx, qy) => (qx - px) * (gy - py) - (qy - py) * (gx - px) > 0
    const L = left(bs.ax, bs.ay, bs.bx, bs.by)
    if (bend || (bt > 0 && bt < 1)) return L
    const c = this.components[bs.c], v = bt <= 0 ? bs.i : bs.i + 1
    if (v - 1 < 0 || v + 1 >= c.xs.length) return L
    const o = bs.o, px = c.xs[v - 1] + o, py = c.ys[v - 1], vx = c.xs[v] + o, vy = c.ys[v], nx = c.xs[v + 1] + o, ny = c.ys[v + 1]
    const L1 = left(px, py, vx, vy), L2 = left(vx, vy, nx, ny)
    return (vx - px) * (ny - vy) - (vy - py) * (nx - vx) > 0 ? L1 && L2 : L1 || L2
  }

  /** The curves as one array (x, y grid units; NaN, NaN after each component). */
  flat() {
    let n = 0
    for (const c of this.components) n += c.xs.length + 1
    const a = new Float64Array(2 * n)
    let k = 0
    for (const c of this.components) {
      for (let i = 0; i < c.xs.length; i++) a[k++] = c.xs[i], a[k++] = c.ys[i]
      a[k++] = NaN; a[k++] = NaN
    }
    return a
  }
}

// Liang–Barsky: the part [t0, t1] of segment a→b in the closed rectangle, or null.
export const clipRect = (ax, ay, bx, by, x0, y0, x1, y1) => {
  let t0 = 0, t1 = 1
  const dx = bx - ax, dy = by - ay
  for (let k = 0; k < 4; k++) {
    const p = k === 0 ? -dx : k === 1 ? dx : k === 2 ? -dy : dy, q = k === 0 ? ax - x0 : k === 1 ? x1 - ax : k === 2 ? ay - y0 : y1 - ay
    if (p === 0) { if (q < 0) return null; continue }
    const r = q / p
    if (p < 0) { if (r > t1) return null; if (r > t0) t0 = r }
    else { if (r < t0) return null; if (r < t1) t1 = r }
  }
  return [t0, t1]
}

/** Whether segment s ({ax, ay, bx, by}) meets the closed rectangle. */
export const segRect = (s, x0, y0, x1, y1) => clipRect(s.ax, s.ay, s.bx, s.by, x0, y0, x1, y1) !== null

// Where segment a→b crosses segment c→d: [t on ab, sign (+1: cd crosses ab
// from right to left)], or null.
const segSeg = (ax, ay, bx, by, cx, cy, dx, dy) => {
  const rx = bx - ax, ry = by - ay, sx = dx - cx, sy = dy - cy, den = rx * sy - ry * sx
  if (den === 0) return null
  const t = ((cx - ax) * sy - (cy - ay) * sx) / den, u = ((cx - ax) * ry - (cy - ay) * rx) / den
  if (t < 0 || t > 1 || u < 0 || u > 1) return null
  return [t, den > 0 ? 1 : -1]
}
