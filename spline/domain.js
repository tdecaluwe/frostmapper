// The domain of a field whose plane extends beyond where it is defined, from
// certified boundary curves (each closed, with a bend bound |c''| ≤
// bend(ta, tb) on [ta, tb]), or given as polygons. Each curve becomes a polyline whose
// chords stay within `allow` of the curve (Peano sagitta bend·h²/8); the band
// is the largest sagitta used. Tests:
//   outV(x, y)    the point is surely outside the domain (beyond the band):
//                 no sample needed;
//   outT(P)       the triangle is surely outside (all of it beyond the band);
//   crossEdge(p, q) where segment pq meets the polyline (parameters in [0, 1]);
//   meets(box, m) the box grown by m meets the polyline or holds a point
//                 outside.
// A curve without a bend bound is not used: no Domain (the builder then
// clips at null samples).

export class Domain {
  /**
   * The domain bounded by closed curves, or null where a curve is not certified. Each curve: {at(t) → [x, y],
   * t0, t1, closed: true, breaks?: [t…] (no chord spans one), bend(ta, tb, pa, pb) → a bound on |c''| over
   * [ta, tb], inside?: +1 / −1 (the domain is left / right of increasing t; else probed with field.at)}.
   * allow: the chord tolerance; field: {at, extent} for the side probes.
   */
  static fromCurves(curves, allow, field) {
    const polys = []
    let band = 0
    for (const c of curves) {
      if (typeof c.bend !== 'function' || !c.closed) return null
      const at = t => { const p = c.at(t); return p && p.every(Number.isFinite) ? p : null }
      const stops = [...(c.breaks ?? []), c.t1].filter(t => t > c.t0 && t <= c.t1).sort((a, b) => a - b)
      let ta = c.t0, pa = at(ta)
      if (!pa) return null
      const pts = [pa]
      let h = (c.t1 - c.t0) / 64
      for (const stop of stops) {
        while (ta < stop) {
          let tb = Math.min(stop, ta + h), pb = at(tb), M, s
          for (;;) {
            if (!pb) return null
            try { M = c.bend(ta, tb, pa, pb) } catch { M = Infinity }
            s = M * (tb - ta) ** 2 / 8
            if (s <= allow) break
            tb = ta + (tb - ta) / 2; pb = at(tb)
            if (tb - ta < (c.t1 - c.t0) * 1e-12) return null
          }
          band = Math.max(band, s)
          const dt = tb - ta
          pts.push(pb)
          ta = tb; pa = pb
          h = Math.max(Math.min(dt * 2, dt * Math.sqrt(allow / Math.max(s, 1e-300))), (c.t1 - c.t0) * 1e-9)
        }
      }
      if (Math.hypot(pts[0][0] - pts[pts.length - 1][0], pts[0][1] - pts[pts.length - 1][1]) <= allow) pts.pop()
      // the domain's side: inside = +1 left of increasing t
      let area = 0
      for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; area += p[0] * q[1] - q[0] * p[1] }
      let inside = c.inside ?? null
      if (inside === null) { // side probes: a chord's midpoint ± 4 allowances along its normal
        const f = p => { try { const v = field.at(p); return Number.isFinite(v) } catch { return false } }
        for (const fr of [.5, .25, .75]) {
          const i = Math.floor(fr * pts.length), a = pts[i], b = pts[(i + 1) % pts.length], dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy)
          if (!l) continue
          const m = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], o = 4 * Math.max(allow, band) / l
          const L = f([m[0] - dy * o, m[1] + dx * o]), R = f([m[0] + dy * o, m[1] - dx * o])
          if (L !== R) { inside = L ? 1 : -1; break }
        }
        // a curve wholly outside the field's extent has no point of the plane near it to
        // probe; its side is then the same over the whole extent, the one holding any sample
        if (inside === null) inside = farSide(field, pts, allow + band)
        if (inside === null) return null
      }
      // left of a CCW polygon is its interior
      polys.push({pts, interior: (area > 0) === (inside > 0)})
    }
    return new Domain(polys, band, allow)
  }

  /** polys: [{pts: [[x, y]…], interior}] (interior: the domain is the polygon's inside); band: the polyline's distance bound. */
  constructor(polys, band, allow) {
    this.allow = allow
    this.band = band
    this.polys = polys.map(({pts, interior}) => ({pts, interior, box: bbox(pts), yb: null, y0: 0, h: 0, nb: 0}))
    const segs = this.segs = []
    for (const P of this.polys) for (let i = 0; i < P.pts.length; i++) segs.push([P.pts[i], P.pts[(i + 1) % P.pts.length]])
    // acceleration only (same answers): per polygon, its edges bucketed by y (winding needs only edges spanning y); all
    // segments bucketed on a grid of cells grown by the margin (near() reads the point's cell)
    for (const P of this.polys) { const n = P.pts.length, nb = Math.max(1, Math.ceil(Math.sqrt(n))), y0 = P.box[1], h = (P.box[3] - P.box[1]) / nb || 1
      P.yb = Array.from({length: nb}, () => []); P.y0 = y0; P.h = h; P.nb = nb
      for (let i = 0; i < n; i++) { const a = P.pts[i], b = P.pts[(i + 1) % n], lo = Math.max(0, Math.min(nb - 1, Math.floor((Math.min(a[1], b[1]) - y0) / h))), hi = Math.max(0, Math.min(nb - 1, Math.floor((Math.max(a[1], b[1]) - y0) / h))); for (let k = lo; k <= hi; k++) P.yb[k].push(i) } }
    const margin = this.margin = band * (1 + 1e-9) + allow * 1e-9
    const SB = this.SB = bbox(segs.flat()), gn = this.gn = Math.max(1, Math.ceil(Math.sqrt(segs.length))), gw = this.gw = (SB[2] - SB[0]) / gn || 1, gh = this.gh = (SB[3] - SB[1]) / gn || 1, grid = this.grid = new Map()
    const gi = (v, o, w) => Math.max(0, Math.min(gn - 1, Math.floor((v - o) / w)))
    segs.forEach(([a, b], s) => { const i0 = gi(Math.min(a[0], b[0]) - margin, SB[0], gw), i1 = gi(Math.max(a[0], b[0]) + margin, SB[0], gw), j0 = gi(Math.min(a[1], b[1]) - margin, SB[1], gh), j1 = gi(Math.max(a[1], b[1]) + margin, SB[1], gh)
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) { const k = i * gn + j; let l = grid.get(k); if (!l) grid.set(k, l = []); l.push(s) } })
  }

  #wind(P, x, y) { if (y < P.box[1] || y > P.box[3]) return 0; let w = 0; const n = P.pts.length, k = Math.max(0, Math.min(P.nb - 1, Math.floor((y - P.y0) / P.h)))
    for (const i of P.yb[k]) { const a = P.pts[i], b = P.pts[(i + 1) % n]; if (a[1] <= y) { if (b[1] > y && cross(a, b, x, y) > 0) w++ } else if (b[1] <= y && cross(a, b, x, y) < 0) w-- }
    return w }
  #outsidePoly(x, y) { for (const P of this.polys) if ((this.#wind(P, x, y) !== 0) !== P.interior) return true; return false }
  #near(x, y, d) { const segs = this.segs
    if (d > this.margin) return segs.some(([a, b]) => dseg(x, y, a, b) <= d)
    const SB = this.SB, gn = this.gn
    if (x < SB[0] - d || x > SB[2] + d || y < SB[1] - d || y > SB[3] + d) return false
    const gi = (v, o, w) => Math.max(0, Math.min(gn - 1, Math.floor((v - o) / w)))
    const l = this.grid.get(gi(x, SB[0], this.gw) * gn + gi(y, SB[1], this.gh)); if (!l) return false
    for (const s of l) if (dseg(x, y, segs[s][0], segs[s][1]) <= d) return true
    return false }

  /** The point is surely outside the domain. */
  outV(x, y) { return this.#outsidePoly(x, y) && !this.#near(x, y, this.margin) }
  /** Triangle P is surely outside the domain (m = 0: outside the polygon; the domain's part in it, if any, lies within
   *  the band of the polyline). */
  outT(P, m = this.margin) {
    for (const [x, y] of P) if (!this.#outsidePoly(x, y)) return false
    const bx = bbox(P), margin = m
    for (const [a, b] of this.segs) {
      if (Math.max(a[0], b[0]) < bx[0] - margin || Math.min(a[0], b[0]) > bx[2] + margin || Math.max(a[1], b[1]) < bx[1] - margin || Math.min(a[1], b[1]) > bx[3] + margin) continue
      if (segTriDist(a, b, P) <= margin) return false
    }
    return true
  }
  /** The parameters (0…1 along p→q, sorted) where segment pq meets the polyline. */
  crossEdge(p, q) { const ts = [], x0 = Math.min(p[0], q[0]), x1 = Math.max(p[0], q[0]), y0 = Math.min(p[1], q[1]), y1 = Math.max(p[1], q[1])
    const rx = q[0] - p[0], ry = q[1] - p[1]
    for (const [a, b] of this.segs) { if (Math.max(a[0], b[0]) < x0 || Math.min(a[0], b[0]) > x1 || Math.max(a[1], b[1]) < y0 || Math.min(a[1], b[1]) > y1) continue
      const sx = b[0] - a[0], sy = b[1] - a[1], den = rx * sy - ry * sx; if (!den) continue
      const t = ((a[0] - p[0]) * sy - (a[1] - p[1]) * sx) / den, u = ((a[0] - p[0]) * ry - (a[1] - p[1]) * rx) / den
      if (t >= 0 && t <= 1 && u >= 0 && u <= 1) ts.push(t) }
    return ts.sort((a, b) => a - b) }
  /** Box b grown by m meets the polyline (Liang–Barsky per segment) or holds a point outside the polygon. */
  meets(b, m) { const x0 = b[0] - m, y0 = b[1] - m, x1 = b[2] + m, y1 = b[3] + m
    if (this.#outsidePoly(x0, y0) || this.#outsidePoly(x1, y1) || this.#outsidePoly(x0, y1) || this.#outsidePoly(x1, y0)) return true
    for (const [a, c] of this.segs) { if (Math.max(a[0], c[0]) < x0 || Math.min(a[0], c[0]) > x1 || Math.max(a[1], c[1]) < y0 || Math.min(a[1], c[1]) > y1) continue
      let t0 = 0, t1 = 1; const dx = c[0] - a[0], dy = c[1] - a[1]; let ok = true
      for (let k = 0; k < 4; k++) { const pp = k === 0 ? -dx : k === 1 ? dx : k === 2 ? -dy : dy, q = k === 0 ? a[0] - x0 : k === 1 ? x1 - a[0] : k === 2 ? a[1] - y0 : y1 - a[1]
        if (pp === 0) { if (q < 0) { ok = false; break } } else { const r = q / pp; if (pp < 0) { if (r > t1) { ok = false; break } if (r > t0) t0 = r } else { if (r < t0) { ok = false; break } if (r < t1) t1 = r } } }
      if (ok) return true }
    return false }

  /** Plain data (structured-cloneable; the point arrays transferable). */
  toData() { return {polys: this.polys.map(P => ({pts: Float64Array.from(P.pts.flat()), interior: P.interior})), band: this.band, allow: this.allow} }
  static fromData(d) {
    return new Domain(d.polys.map(P => { const pts = []; for (let i = 0; i < P.pts.length; i += 2) pts.push([P.pts[i], P.pts[i + 1]]); return {pts, interior: P.interior} }), d.band, d.allow) }
}

// +1 / −1: the side of increasing t (left / right) that holds the field's extent, for a closed polyline that keeps
// farther than m from the extent and a field defined somewhere on a 9 × 9 grid over it; else null
function farSide(field, pts, m) {
  const E = field.extent
  if (!Array.isArray(E)) return null
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]
    if (!(Math.max(a[0], b[0]) < E[0] - m || Math.min(a[0], b[0]) > E[2] + m || Math.max(a[1], b[1]) < E[1] - m || Math.min(a[1], b[1]) > E[3] + m)) return null }
  let defined = false
  for (let i = 0; i < 9 && !defined; i++) for (let j = 0; j < 9 && !defined; j++) { let v; try { v = field.at([E[0] + (i + .5) / 9 * (E[2] - E[0]), E[1] + (j + .5) / 9 * (E[3] - E[1])]) } catch { v = null } defined = Number.isFinite(v) }
  if (!defined) return null
  // winding of the extent's centre: inside the polygon (≠ 0) is left of a CCW / right of a CW one
  const x = (E[0] + E[2]) / 2, y = (E[1] + E[3]) / 2; let w = 0, area = 0
  for (let i = 0; i < pts.length; i++) { const a = pts[i], b = pts[(i + 1) % pts.length]; area += a[0] * b[1] - b[0] * a[1]
    if (a[1] <= y) { if (b[1] > y && cross(a, b, x, y) > 0) w++ } else if (b[1] <= y && cross(a, b, x, y) < 0) w-- }
  return (w !== 0) === (area > 0) ? 1 : -1
}

// Math.hypot(a, b) for two arguments, bitwise V8's (no allocation per call)
const hypot2 = (a, b) => { const x = Math.abs(a), y = Math.abs(b); if (x === Infinity || y === Infinity) return Infinity; if (x !== x || y !== y) return NaN
  const m = x > y ? x : y; if (m === 0) return 0; const p = x / m, q = y / m; return Math.sqrt(p * p + q * q) * m }
const bbox = P => { const b = [Infinity, Infinity, -Infinity, -Infinity]; for (const [x, y] of P) { b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y); b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y) } return b }
const cross = (a, b, x, y) => (b[0] - a[0]) * (y - a[1]) - (x - a[0]) * (b[1] - a[1])
function dseg(x, y, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], l2 = dx * dx + dy * dy
  const t = l2 ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / l2)) : 0
  return hypot2(x - a[0] - t * dx, y - a[1] - t * dy)
}
function segsCross(a, b, c, d) {
  const o = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]))
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b)
}
function segTriDist(a, b, P) {
  const inT = p => { const s = [0, 1, 2].map(i => Math.sign(cross(P[i], P[(i + 1) % 3], p[0], p[1]))); return s.every(v => v >= 0) || s.every(v => v <= 0) }
  if (inT(a) || inT(b)) return 0
  let d = Infinity
  for (let i = 0; i < 3; i++) {
    const p = P[i], q = P[(i + 1) % 3]
    if (segsCross(a, b, p, q)) return 0
    d = Math.min(d, dseg(a[0], a[1], p, q), dseg(b[0], b[1], p, q), dseg(p[0], p[1], a, b))
  }
  return d
}
