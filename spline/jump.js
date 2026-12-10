// Jumps: discontinuities of the field, handled on the leaves where K is
// unknown (no K bounds a field across a jump).
//  - detection per edge (no evaluation): the end values differ by more than τ,
//    than the end gradients account for along the edge, and than those
//    gradients differ (a smooth front shows in them; a jump does not);
//  - bisection to a bracket under a quarter resolution unit, keeping the half
//    whose change the gradients explain least; a jump stays unexplained (> τ)
//    in one half only and does not shrink (≥ .7 over two halvings), a smooth
//    front shrinks by half per halving: dropped. Brackets are kept per line
//    (an edge on the same line starts from the narrowest bracket it holds);
//  - a vertex whose gradient stencil reaches across the jump (its 4th
//    difference as large as the edge's change) gets one-sided stencils away
//    from it ("steadied"), per axis the side whose own 4th difference is
//    smaller, committed only where an edge's jump is then confirmed;
//  - a leaf with jumps on two edges: two-sided cuts. Per crossing edge two cut
//    vertices, one at each bracket end, each a sample of its own side with a
//    one-sided gradient away from the jump (shared by both triangles on the
//    edge: C⁰ per side). The lone corner's side is one piece, the other side
//    two; each piece an ordinary triangle (measured where K is unknown).
//    Between the sides, the band: the quad of the four cut points grown by
//    half a resolution unit, null in at() and skipped by the pieces' checks.
//    The leaf is accepted when every piece is and the band's middle shows no
//    bulge (the field just outside it on each side nearer that side's patch
//    than the other's), else refined.
// The builder calls leaf(t, P, vs), near(t, P), skip(t, x, y); the spline's
// at() reads the bands of the accepted jump leaves.
import {evalBez} from './bezier.js'
import {Tri, Grad, NOVT} from './records.js'

const BAND = .5 // the band's half-width beyond the cut quad, in resolution units

export class Jump {
  constructor(B) {
    this.B = B
    this.verdicts = new Map() // edge key → its bracket or null
    this.lines = new Map() // line key → brackets found on it
    this.cutIds = new Map() // edge key + side → cut vertex
    this.bands = new Map() // leaf → its band
    this.steadied = new Set()
    this.cand = new Map() // vertex → its one-sided candidate gradient (or null)
    this.cross = new Map() // crossings found (bracket middles), on a 64 × 64 grid of the extent
  }
  get unit() { return Math.sqrt(this.B.minLen2) }
  #lineKey(a, b) { const X = this.B.X, Y = this.B.Y; let dx = X[b] - X[a], dy = Y[b] - Y[a]; if (dx < 0 || dx === 0 && dy < 0) { dx = -dx; dy = -dy } const th = Math.atan2(dy, dx), c = -Math.sin(th) * X[a] + Math.cos(th) * Y[a]
    return Math.round(th * 1e9) + ',' + Math.round(c * 1e9) }
  // a vertex's 4th difference along axis ax at step s, nodes ks (null: a node outside or undefined)
  #d4(x, y, ax, s, ks) { const B = this.B, E = B.E
    const f = ks.map(k => { const p = x + (ax ? 0 : k * s), q = y + (ax ? k * s : 0); if (p < E[0] || p > E[2] || q < E[1] || q > E[3]) return null; return k ? B.sample(p, q) : B.sample(x, y) })
    return f.some(v => v === null) ? null : {d: Math.abs(f[0] - 4 * f[1] + 6 * f[2] - 4 * f[3] + f[4]), f} }
  // one-sided gradient at vertex v: per axis the side whose 4th difference is the smaller (prefer: more candidates per
  // axis; fallback: ref's component); nodes added as isolated points
  #sideGrad(v, s, ref, prefer) {
    const B = this.B, X = B.X, Y = B.Y, x = X[v], y = Y[v], m = new Map(), add = (id, wx, wy) => { const o = m.get(id) ?? [0, 0]; o[0] += wx; o[1] += wy; m.set(id, o) }
    const node = (p, q) => B.node(p, q, B.sample(p, q), true)
    for (let ax = 0; ax < 2; ax++) {
      const c = [1, -1].map(sg => ({sg, r: this.#d4(x, y, ax, s, [0, sg, 2 * sg, 3 * sg, 4 * sg])})).filter(o => o.r)
      if (prefer) c.push(...prefer(ax))
      c.sort((a, b) => a.r.d - b.r.d)
      const o = c[0]
      if (o && o.sg) { const w = [-11, 18, -9, 2].map(w => o.sg * w / (6 * s)); add(v, ax ? 0 : w[0], ax ? w[0] : 0)
        for (let k = 1; k <= 3; k++) { const id = node(x + (ax ? 0 : k * o.sg * s), y + (ax ? k * o.sg * s : 0)); add(id, ax ? 0 : w[k], ax ? w[k] : 0) } }
      else if (o && o.keep) for (let i = 0; i < o.keep.ids.length; i++) add(o.keep.ids[i], ax ? 0 : o.keep.gx[i], ax ? o.keep.gy[i] : 0)
      else { const g = B.grad(ref); if (!g.ids) return null; for (let i = 0; i < g.ids.length; i++) add(g.ids[i], ax ? 0 : g.gx[i], ax ? g.gy[i] : 0) }
    }
    const g = new Grad([...m.keys()], [...m.values()].map(o => o[0]), [...m.values()].map(o => o[1]), 0, 'jump'); g.fd = true; g.meas = true
    g.E = [Infinity, Infinity]; return g
  }
  // a cut vertex's gradient: per axis a forward difference at step h toward its own side's corner, kept where it agrees
  // with the corner's gradient within J/2 (a step across the jump changes by about J), else the other way, else the
  // corner's component. h: a sixteenth unit, enlarged where δ is (noise ε moves it by 2ε/h). Its error (~ f''·h/2) is
  // measured with the pieces, not bounded.
  #cutGrad(v, d, side, J) {
    const B = this.B, X = B.X, Y = B.Y, x = X[v], y = Y[v], m = new Map(), add = (id, wx, wy) => { const o = m.get(id) ?? [0, 0]; o[0] += wx; o[1] += wy; m.set(id, o) }, E = B.E
    const h = Math.max(this.unit / 16, 8 * B.delta / (3 * B.tau) * d), gr = B.grad(side), ref = gval(B, gr); if (!gr.ids || !ref) return null
    for (let ax = 0; ax < 2; ax++) {
      const away = Math.sign(ax ? Y[side] - y : X[side] - x) || 1; let done = false
      for (const sg of [away, -away]) {
        const p = x + (ax ? 0 : sg * h), q = y + (ax ? sg * h : 0); if (p < E[0] || p > E[2] || q < E[1] || q > E[3]) continue
        const w = B.sample(p, q); if (w === null || !(Math.abs(w - B.fv(v) - sg * h * ref[ax]) <= J / 2)) continue
        const id = B.node(p, q, w, true)
        add(v, ax ? 0 : -sg / h, ax ? -sg / h : 0); add(id, ax ? 0 : sg / h, ax ? sg / h : 0); done = true; break }
      if (!done) for (let i = 0; i < gr.ids.length; i++) add(gr.ids[i], ax ? 0 : gr.gx[i], ax ? gr.gy[i] : 0)
    }
    const g = new Grad([...m.keys()], [...m.values()].map(o => o[0]), [...m.values()].map(o => o[1]), 0, 'jump'); g.fd = true; g.meas = true
    g.E = [Infinity, Infinity]; return g
  }
  // steady: a measured vertex whose central stencil reaches across a jump (its 4th difference above τ and half the
  // edge's change, and 8 times a one-sided one's): one-sided stencils, a candidate only (kept per vertex)
  #steady(v, scale) {
    const B = this.B, cand = this.cand
    if (cand.has(v)) return cand.get(v); cand.set(v, null); const g = B.grad(v); if (!g.meas || !g.s) return null
    const x = B.X[v], y = B.Y[v]; let loud = false
    for (let ax = 0; ax < 2; ax++) { const r = this.#d4(x, y, ax, g.s[ax], [-2, -1, 0, 1, 2]); if (r && r.d > Math.max(B.tau, scale / 2)) loud = true }
    if (!loud) return null
    const ng = this.#sideGrad(v, Math.min(...g.s), v, ax => { const r = this.#d4(x, y, ax, g.s[ax], [-2, -1, 0, 1, 2]); return r ? [{keep: {ids: g.ids, gx: g.gx.map(w => ax ? 0 : w), gy: g.gy.map(w => ax ? w : 0)}, r: {d: r.d / 8}}] : [] })
    cand.set(v, ng); return ng
  }
  // committed (where an edge's jump is confirmed): the vertex's gradient replaced, its leaves decided again
  #commit(v) { const B = this.B, ng = this.cand.get(v); if (!ng || this.steadied.has(v)) return; this.steadied.add(v); B.gcache.set(v, ng)
    for (const t of B.vt[v]) { B.bcache.delete(t); B.push(t) } }
  // the edge a→b's jump: {lo, hi, fl, fh, J} (λ from a) or null
  #findJump(a, b) {
    const k = this.B.key(a, b); if (this.verdicts.has(k)) { const c = this.verdicts.get(k); return c && a > b ? flip(c) : c }
    const c = this.#find(Math.min(a, b), Math.max(a, b))
    this.verdicts.set(k, c)
    return c && a > b ? flip(c) : c
  }
  #cellOf(x, y) { const E = this.B.E; return [Math.floor((x - E[0]) / (E[2] - E[0]) * 64), Math.floor((y - E[1]) / (E[3] - E[1]) * 64)] }
  #addCross(p) { const [i, j] = this.#cellOf(p[0], p[1]), k = i * 4096 + j; if (!this.cross.has(k)) this.cross.set(k, []); this.cross.get(k).push(p) }
  #find(a, b) {
    const B = this.B, X = B.X, Y = B.Y, t0 = B.tau, ex = X[b] - X[a], ey = Y[b] - Y[a], length = Math.hypot(ex, ey), at = t => [X[a] + t * ex, Y[a] + t * ey]
    const da = B.fv(a), db = B.fv(b); if (da === null || db === null) return null
    const lk = this.#lineKey(a, b)
    let lo = 0, hi = 1, fl = da, fh = db, known = null
    for (const r of this.lines.get(lk) ?? []) { // a bracket on this line within the edge: start from the narrowest
      const t0b = ((r.p0[0] - X[a]) * ex + (r.p0[1] - Y[a]) * ey) / length ** 2, t1b = ((r.p1[0] - X[a]) * ex + (r.p1[1] - Y[a]) * ey) / length ** 2
      let u0 = t0b, u1 = t1b, f0 = r.f0, f1 = r.f1; if (u0 > u1) [u0, u1, f0, f1] = [u1, u0, f1, f0]
      if (u0 >= 0 && u1 <= 1 && u1 - u0 < hi - lo) { lo = u0; hi = u1; fl = f0; fh = f1; known = r }
    }
    let slope, pending = []
    if (!known) {
      const ga = B.gradValue(a), gb = B.gradValue(b); if (!ga || !gb) return null
      const along = g => g[0] * ex + g[1] * ey
      const explains = (ga, gb) => { const r = Math.abs(db - da - (ga + gb) / 2); return !(r > t0 && r > (Math.abs(ga) + Math.abs(gb)) / 2 && r > 4 * Math.abs(ga - gb)) }
      if (explains(along(ga), along(gb))) {
        // unless an end's gradient came from a stencil across the jump: steadied, and checked again (once)
        const scale = Math.abs(db - da); if (!(scale > t0)) return null
        const sa = this.#steady(a, scale), sb = this.#steady(b, scale); if (!sa && !sb) return null
        const ga2 = sa ? gval(B, sa) : ga, gb2 = sb ? gval(B, sb) : gb; if (!ga2 || !gb2 || explains(along(ga2), along(gb2))) return null
        slope = (along(ga2) + along(gb2)) / 2; pending = [sa && a, sb && b].filter(v => v !== null && v !== false)
      } else slope = (along(ga) + along(gb)) / 2
    } else slope = known.slope * length
    const residual = (l, f0, h, f1) => Math.abs(f1 - f0 - (h - l) * slope)
    const probe = t => { const p = at(t); return B.sample(p[0], p[1]) }
    const precision = this.unit / 4, history = [residual(lo, fl, hi, fh)]
    let steps = 0
    while ((hi - lo) * length > precision || !known && steps < 2) {
      if ((hi - lo) * length < precision / 8) return null
      const mid = (lo + hi) / 2, fm = probe(mid); if (fm === null) return null
      const r0 = residual(lo, fl, mid, fm), r1 = residual(mid, fm, hi, fh)
      if (r0 >= r1) { hi = mid; fh = fm } else { lo = mid; fl = fm }
      const r = Math.max(r0, r1), n = history.push(r); steps++
      if (!(r > t0)) return null
      if (Math.min(r0, r1) > r / 2) return null
      if (n >= 3 && r < .5 * history[n - 3]) return null
    }
    const n = history.length
    if (!known && !(n >= 3 && history[n - 1] >= .7 * history[n - 3])) return null
    const J = known && !steps ? known.J : history[n - 1]
    if (!known || steps) { if (!this.lines.has(lk)) this.lines.set(lk, []); this.lines.get(lk).push({p0: at(lo), f0: fl, p1: at(hi), f1: fh, J, slope: slope / length}) }
    this.#addCross(at((lo + hi) / 2))
    for (const v of pending) this.#commit(v)
    return {lo, hi, fl, fh, J}
  }
  // the cut vertex on edge a–b at the bracket's end on corner `side`'s side (a sample of that side; its gradient one-sided
  // away from the jump), shared by both triangles on the edge
  #cutVertex(a, b, side) {
    const B = this.B, X = B.X, Y = B.Y, a0 = Math.min(a, b), b0 = Math.max(a, b), c = this.verdicts.get(B.key(a, b)), l0 = side === a0 ? c.lo : c.hi, f = side === a0 ? c.fl : c.fh
    if (l0 === 0) return a0; if (l0 === 1) return b0
    const k = B.key(a, b) + ':' + side; let id = this.cutIds.get(k); if (id !== undefined) return id
    const x = X[a0] + l0 * (X[b0] - X[a0]), y = Y[a0] + l0 * (Y[b0] - Y[a0]) // (as bisection placed it: at(λ) from a0)
    id = B.node(x, y, f, true)
    const d = Math.hypot(B.X[side] - x, B.Y[side] - y)
    const g = this.#cutGrad(id, d, side, c.J); if (!g) return -1
    B.gcache.set(id, g); B.frozenG.add(id); this.cutIds.set(k, id); B.stats.jumpCuts = (B.stats.jumpCuts ?? 0) + 1
    return id
  }
  #evalPiece(p, x, y) { const B = this.B, Q = B.T[p].v.map(v => [B.X[v], B.Y[v]]), b = B.surfCtl(p)?.b; if (!b) return null
    const det = (Q[1][0] - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (Q[1][1] - Q[0][1]), l1 = ((x - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[2][0] - Q[0][0]) * (y - Q[0][1])) / det, l2 = ((Q[1][0] - Q[0][0]) * (y - Q[0][1]) - (x - Q[0][0]) * (Q[1][1] - Q[0][1])) / det
    return {v: evalBez(b, 1 - l1 - l2, l1, l2), m: Math.min(1 - l1 - l2, l1, l2)} }
  #nearest(ps, x, y) { let best = null; for (const p of ps) { const e = this.#evalPiece(p, x, y); if (e && (!best || e.m > best.m)) best = e } return best }

  /** A K-null leaf t with jumps on two of its edges: its pieces' record, or null (no such jump). */
  leaf(t, P, vs) {
    const B = this.B, X = B.X, Y = B.Y, st = B.stats
    if (B.T[t].piece || vs.some(v => !B.has(v))) return null
    const js = [0, 1, 2].map(i => this.#findJump(vs[i], vs[(i + 1) % 3]))
    const count = js.filter(Boolean).length; if (count !== 2) return null
    const li = js[0] && js[2] ? 0 : js[0] && js[1] ? 1 : 2 // the lone corner: on both cut edges
    const L = vs[li], A = vs[(li + 1) % 3], C = vs[(li + 2) % 3]
    const lA = this.#cutVertex(L, A, L), aA = this.#cutVertex(L, A, A), lC = this.#cutVertex(L, C, L), cC = this.#cutVertex(L, C, C)
    if ([lA, aA, lC, cC].some(v => v < 0)) return {bound: Infinity, knull: true, jumpFail: 'cut'}
    const pcs = [[L, lA, lC], [A, C, cC], [A, cC, aA]].filter(v => new Set(v).size === 3)
    const key = pcs.flat().join()
    if (B.T[t].pieceKey !== key) { B.T[t].pieceKey = key; B.T[t].pieces = pcs.map(v => { const id = B.T.length; const p = new Tri(v, [], B.T[t].depth, B.T[t].par); p.piece = true; p.jpiece = true; p.host = t; B.T.push(p); return id }) }
    const Q = [lA, aA, cC, lC].map(v => [X[v], Y[v]])
    const w = this.unit * BAND
    const or = Math.sign((Q[1][0] - Q[0][0]) * (Q[2][1] - Q[0][1]) - (Q[1][1] - Q[0][1]) * (Q[2][0] - Q[0][0])) || 1
    this.bands.set(t, {Q, w, or, box: [Math.min(...Q.map(p => p[0])) - w, Math.min(...Q.map(p => p[1])) - w, Math.max(...Q.map(p => p[0])) + w, Math.max(...Q.map(p => p[1])) + w]})
    // bulge: just outside the band (half a unit beyond each side's chord), at a half, a quarter and three quarters along
    // it, the field nearer its own side's patch than the other's (else the jump strays from the band there: refined).
    // Tested before the pieces' measured checks (both must pass; the bulge decides most failures for at most 6 probes);
    // the middle first: a curve of one bend sign strays farthest from its chord there
    { const side1 = B.T[t].pieces.filter(p => B.T[p].v.includes(L)), side0 = B.T[t].pieces.filter(p => !B.T[p].v.includes(L)), E = B.E
      const chord = (p, q) => { const dx = q[0] - p[0], dy = q[1] - p[1], l = Math.hypot(dx, dy); let nx = -dy / l, ny = dx / l; if (nx * (X[L] - p[0]) + ny * (Y[L] - p[1]) < 0) { nx = -nx; ny = -ny } return {p, dx, dy, nx, ny, l} }
      const c1 = chord(Q[0], Q[3]), c0 = chord(Q[1], Q[2]) // side 1: lA–lC, side 0: aA–cC
      if (side1.length && side0.length && c1.l > 0 && c0.l > 0) for (const fr of [1 / 2, 1 / 4, 3 / 4]) for (const [c, sg, own, other] of [[c1, 1, side1, side0], [c0, -1, side0, side1]]) {
        const o = w * (1 + 2 ** -20), x = c.p[0] + fr * c.dx + sg * o * c.nx, y = c.p[1] + fr * c.dy + sg * o * c.ny
        if (x < E[0] || x > E[2] || y < E[1] || y > E[3] || inBand(this.bands.get(t), x, y)) continue
        const f = B.sample(x, y), a = this.#nearest(own, x, y), b = this.#nearest(other, x, y); if (f === null || !a || !b) continue
        if (Math.abs(f - b.v) < Math.abs(f - a.v)) {
          // (the pieces' patches are kept for the children's convergence test, as the checks would have kept them)
          for (const p of B.T[t].pieces) if (!B.T[p].nokPatch) B.patchOnly(p)
          return {bound: Infinity, knull: true, jumpFail: 'bulge', pieces: B.T[t].pieces} } } }
    let bound = 0, est = 0
    for (const p of B.T[t].pieces) { const r = B.bound(p); if (r.out) continue
      if (!(r.bound <= B.tau)) return {bound: Infinity, knull: true, jumpFail: 'piece', pieces: B.T[t].pieces}
      // a measured piece skips the convergence test (its cut data is new): its bound is the measured acceptance's level,
      // τ/2, not 2·dev (the one-sided cut gradients carry no error bound)
      if (r.nok && r.bound < B.tau / 2) r.bound = B.tau / 2
      bound = Math.max(bound, r.bound); est = Math.max(est, r.est ?? 0) }
    st.jumpLeaves = (st.jumpLeaves ?? 0) + 1
    return {bound, nok: true, est, pieces: B.T[t].pieces, jump: true}
  }
  /** A leaf next to a jump: a jump piece, or within twice its longest edge of a crossing found (its gradients' stencils may reach across it). */
  near(t, P) { const B = this.B; if (B.T[t].jpiece) return true
    let L = 0; for (let i = 0; i < 3; i++) L = Math.max(L, Math.hypot(P[i][0] - P[(i + 1) % 3][0], P[i][1] - P[(i + 1) % 3][1]))
    const mx = (P[0][0] + P[1][0] + P[2][0]) / 3, my = (P[0][1] + P[1][1] + P[2][1]) / 3, [i0, j0] = this.#cellOf(mx - 2 * L, my - 2 * L), [i1, j1] = this.#cellOf(mx + 2 * L, my + 2 * L)
    if ((i1 - i0 + 1) * (j1 - j0 + 1) > 256) return this.cross.size > 0
    for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) for (const p of this.cross.get(i * 4096 + j) ?? []) if (Math.hypot(p[0] - mx, p[1] - my) <= 2 * L) return true
    return false }
  /** (x, y) is in the band of t's host leaf (the pieces' checks skip it). */
  skip(t, x, y) { const h = this.B.T[t].host ?? t, bd = this.bands.get(h); return bd ? inBand(bd, x, y) : false }
}

const flip = c => ({lo: 1 - c.hi, hi: 1 - c.lo, fl: c.fh, fh: c.fl, J: c.J})
const gval = (B, g) => { let gx = 0, gy = 0; for (let i = 0; i < g.ids.length; i++) { const f = B.fv(g.ids[i]); if (f === null) return null; gx += g.gx[i] * f; gy += g.gy[i] * f } return [gx, gy] }

/** Whether (x, y) is in band bd: {Q (4 corners), w (half-width), or (orientation), box}. */
export function inBand(bd, x, y) {
  if (x < bd.box[0] || x > bd.box[2] || y < bd.box[1] || y > bd.box[3]) return false
  const Q = bd.Q; let inside = true
  for (let i = 0; i < 4; i++) { const p = Q[i], q = Q[(i + 1) % 4], cr = (q[0] - p[0]) * (y - p[1]) - (q[1] - p[1]) * (x - p[0]); if (cr * bd.or < 0) inside = false }
  if (inside) return true
  for (let i = 0; i < 4; i++) { const p = Q[i], q = Q[(i + 1) % 4], dx = q[0] - p[0], dy = q[1] - p[1], l2 = dx * dx + dy * dy, u = l2 ? Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / l2)) : 0
    if (Math.hypot(x - p[0] - u * dx, y - p[1] - u * dy) <= bd.w) return true }
  return false
}
