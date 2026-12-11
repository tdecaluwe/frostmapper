// Band masks straight from the distortion spline (a TriangularSpline, spline/):
//
// bandSpans(spline, extent, width, height, steps) → Int32Array [x, y, width,
// band, …] per pixel row, or null when no pixel of the tile has a value.
//
// The band of a pixel is floor(steps·s(c)), s the spline at the pixel centre c,
// as spline.at(c) gives it. An entry is a leaf triangle with its cubic patch,
// or one piece of a leaf clipped by the domain's edge. Per tile: the entries
// whose box meets it (a grid index). Per entry, its range over the tile: the
// hull of its 10 Bézier controls and, for an entry reaching beyond the tile,
// the hulls of the patch restricted to the tile's two half-triangles (blossoms
// at the tile corners). All ranges in one band, and no hole or clipped leaf
// meeting the tile: one span per row. Otherwise per entry and pixel row:
//  1. scanline: corners sorted by y, two phases of rows, each between two edges; the row's run of pixel centres
//     inside the triangle, [k0, k1), from the edges' x at the row centre (each edge evaluated from its upper end,
//     the same expression in both triangles sharing it, so the runs tile the row; half-open on x and on the row's
//     centre y, so a centre on a shared edge goes to one side);
//  2. the patch restricted to the row is a 1-D cubic. Per phase, along the left edge (or the tile's left border
//     where the edge lies outside the tile), the row's Taylor coefficients are polynomials in the row index, set up
//     once per phase; per row: Horner in the row index, a shift to k0, and the run's Bézier controls over [k0, k1];
//  3. its hull in one band: the whole run is that band. Monotone controls:
//     each level's crossing by Newton to half a pixel, then the first centre
//     past it, checked by evaluating the centres beside it. Otherwise split at
//     the middle pixel boundary (de Casteljau); one pixel is its centre's band.
// Every decision is a centre's evaluated value against a level, or a hull that
// bounds it, so a pixel can differ from floor(steps·at(c)) only where s(c) is
// within rounding of a level.
//
// Slivers (inside a clipped leaf, beyond its pieces) follow at()'s rule per
// pixel: the piece with the largest least barycentric, extrapolated.
//
// Pixels with no value (out or unresolved leaves, beyond the extent) take the
// band of the nearest valued pixel to their left in the row (else to their
// right); a row with none takes the nearest row's. Such pixels have no source
// imagery, so a neighbour's band draws nothing there and adds no layer. at()
// is also null where the spline's clip or a jump band nulls it; the mask
// ignores both: they null values, never change them.

// Per spline: its entries' corners and hulls, a grid index, and scratch buffers.
const prepared = new WeakMap()

function prepare(spline) {
  // the entries' controls (ct) and barycentric maps (aff) are read as at() reads them; the mesh through the accessors
  const {extent: E, aff: A, ct: C} = spline, NL = spline.leafCount, NE = C.length / 10
  const P = new Float64Array(6 * NE), BOX = new Float64Array(4 * NE), LO = new Float64Array(NE), HI = new Float64Array(NE)
  const entries = [], hosts = [], holes = []
  const boxOf = (Q, o) => [Math.min(Q[o], Q[o + 2], Q[o + 4]), Math.min(Q[o + 1], Q[o + 3], Q[o + 5]), Math.max(Q[o], Q[o + 2], Q[o + 4]), Math.max(Q[o + 1], Q[o + 3], Q[o + 5])]
  for (let i = 0; i < NL; i++) {
    const {first, pieces} = spline.leafEntries(i)
    if (first < 0) { holes.push(...boxOf(spline.leafCorners(i), 0)); continue }
    if (!pieces) { spline.leafCorners(i, P, 6 * first); entries.push(first); continue }
    // a clipped leaf: its pieces' corners from their barycentric maps (l1 = a0 + a1 x + a2 y, l2 = b0 + b1 x + b2 y)
    const e = []
    for (let j = first; j < first + pieces; j++) {
      const q = 6 * j, a0 = A[q], a1 = A[q + 1], a2 = A[q + 2], b0 = A[q + 3], b1 = A[q + 4], b2 = A[q + 5], det = a1 * b2 - a2 * b1
      const corner = (k, l1, l2) => { P[6 * j + 2 * k] = (b2 * (l1 - a0) - a2 * (l2 - b0)) / det; P[6 * j + 2 * k + 1] = (a1 * (l2 - b0) - b1 * (l1 - a0)) / det }
      corner(0, 0, 0); corner(1, 1, 0); corner(2, 0, 1)
      entries.push(j); e.push(j)
    }
    const Q = spline.leafCorners(i)
    hosts.push({e, P: Q, box: boxOf(Q, 0)})
  }
  for (const i of entries) {
    const b = boxOf(P, 6 * i); BOX.set(b, 4 * i)
    let lo = Infinity, hi = -Infinity
    for (let k = 10 * i; k < 10 * i + 10; k++) { const v = C[k]; if (v < lo) lo = v; if (v > hi) hi = v }
    LO[i] = lo; HI[i] = hi
  }
  // Grid index over the extent, about one entry per cell (√n per axis): per cell the entries whose box meets it.
  const n = entries.length, G = Math.max(1, Math.ceil(Math.sqrt(n))), gx = G / (E[2] - E[0]), gy = G / (E[3] - E[1])
  const cell = (v, o, s) => Math.min(G - 1, Math.max(0, Math.floor((v - o) * s)))
  const start = new Int32Array(G * G + 1)
  const each = f => { for (const i of entries) { const i0 = cell(BOX[4 * i], E[0], gx), i1 = cell(BOX[4 * i + 2], E[0], gx), j0 = cell(BOX[4 * i + 1], E[1], gy), j1 = cell(BOX[4 * i + 3], E[1], gy)
    for (let j = j0; j <= j1; j++) for (let k = i0; k <= i1; k++) f(j * G + k, i) } }
  each(c => start[c + 1]++)
  for (let c = 0; c < G * G; c++) start[c + 1] += start[c]
  const list = new Int32Array(start[G * G]), fill = start.slice(0, G * G)
  each((c, i) => { list[fill[c]++] = i })
  return {P, C, A, BOX, LO, HI, entries: Int32Array.from(entries), extent: E, G, gx, gy, start, list, hosts, holes: Float64Array.from(holes),
    stamp: new Int32Array(NE), epoch: 0, cand: new Int32Array(64), TLO: new Float64Array(64), THI: new Float64Array(64),
    segS: new Int32Array(1024), segE: new Int32Array(1024), segB: new Int32Array(1024), segN: new Int32Array(1024),
    head: new Int32Array(64), hostHead: new Int32Array(64), rowFirst: new Int32Array(64), order: new Int32Array(64),
    slot: new Int32Array(64), slotRow: new Int32Array(64), slotEpoch: 0, gapX: new Int32Array(64), gapB: new Int32Array(64), out: new Int32Array(4 * 512)}
}

// Entries whose box meets the extent (each once), in S.cand[0..count).
function candidates(S, [l, b, r, t]) {
  const E = S.extent, G = S.G
  if (r < E[0] || l > E[2] || t < E[1] || b > E[3]) return 0
  const i0 = Math.max(0, Math.min(G - 1, Math.floor((l - E[0]) * S.gx))), i1 = Math.max(0, Math.min(G - 1, Math.floor((r - E[0]) * S.gx)))
  const j0 = Math.max(0, Math.min(G - 1, Math.floor((b - E[1]) * S.gy))), j1 = Math.max(0, Math.min(G - 1, Math.floor((t - E[1]) * S.gy)))
  const ep = ++S.epoch, BOX = S.BOX, st = S.stamp, list = S.list, start = S.start; let m = 0
  for (let j = j0; j <= j1; j++) for (let k = i0; k <= i1; k++) { const c = j * G + k
    for (let q = start[c]; q < start[c + 1]; q++) { const i = list[q]; if (st[i] === ep) continue; st[i] = ep
      if (BOX[4 * i] > r || BOX[4 * i + 2] < l || BOX[4 * i + 1] > t || BOX[4 * i + 3] < b) continue
      if (m === S.cand.length) { const g = new Int32Array(2 * m); g.set(S.cand); S.cand = g }
      S.cand[m++] = i } }
  return m
}

// The run [RUN[0], RUN[1]) of pixel centres on row centre line y inside the triangle (x0,y0)(x1,y1)(x2,y2) (pixel
// coordinates), clipped to [0, width); RUNX: the line's crossings of the triangle.
const RUN = new Int32Array(2), RUNX = new Float64Array(2)
function rowRun(x0, y0, x1, y1, x2, y2, y, width) {
  let xl = Infinity, xr = -Infinity
  // each edge from its upper end: the same expression in both triangles sharing it
  const edge = (ax, ay, bx, by) => { if ((ay <= y) === (by <= y)) return; const x = ay < by ? ax + (y - ay) * ((bx - ax) / (by - ay)) : bx + (y - by) * ((ax - bx) / (ay - by)); if (x < xl) xl = x; if (x > xr) xr = x }
  edge(x0, y0, x1, y1); edge(x1, y1, x2, y2); edge(x2, y2, x0, y0)
  RUN[0] = Math.max(0, Math.ceil(xl - .5)); RUN[1] = Math.min(width, Math.ceil(xr - .5)); RUNX[0] = xl; RUNX[1] = xr
}

// The extent's edges, closed as at() closes them (it takes points on an edge, and within 1e-12 of the extent's size
// beyond it, as on the edge): the pixel row or column whose centre is there, or -1, and the line it is planned on.
// Runs are half-open, so without this a centre on the extent's bottom or right edge would have no entry.
const EDGE = {xl: 0, xr: 0, yt: 0, yb: 0, kL: -1, kR: -1, rT: -1, rB: -1}
function extentEdges(E, left, top, sx, sy, width, height) {
  const tx = 1e-12 * (E[2] - E[0]) * sx, ty = 1e-12 * (E[3] - E[1]) * sy
  const xl = EDGE.xl = (E[0] - left) * sx, xr = EDGE.xr = (E[2] - left) * sx, yt = EDGE.yt = (top - E[3]) * sy, yb = EDGE.yb = (top - E[1]) * sy
  const kL = Math.ceil(xl - tx - .5), kR = Math.ceil(xr - .5), rT = Math.ceil(yt - ty - .5), rB = Math.ceil(yb - .5)
  EDGE.kL = kL >= 0 && kL < width && kL + .5 < xl ? kL : -1
  EDGE.kR = kR >= 0 && kR < width && kR + .5 <= xr + tx ? kR : -1
  EDGE.rT = rT >= 0 && rT < height && rT + .5 < yt ? rT : -1
  EDGE.rB = rB >= 0 && rB < height && rB + .5 <= yb + ty ? rB : -1
}
// the line row `row` is planned on: its centre, or on the extent's edge (just inside the bottom one: runs are open there)
const lineY = row => row === EDGE.rT ? EDGE.yt : row === EDGE.rB ? EDGE.yb - 1e-9 : row + .5
// rows [ROWS[0], ROWS[1]) of a triangle spanning pixel y in [miny, maxy]
const ROWS = new Int32Array(2)
function rowRange(miny, maxy, height) {
  let r0 = Math.max(0, Math.ceil(miny - .5)), r1 = Math.min(height, Math.ceil(maxy - .5))
  if (EDGE.rT >= 0 && miny <= EDGE.yt) r0 = Math.min(r0, EDGE.rT)
  if (EDGE.rB >= 0 && maxy >= EDGE.yb) r1 = Math.max(r1, EDGE.rB + 1)
  ROWS[0] = r0; ROWS[1] = r1
}
// rowRun on the planned line of `row`, the run widened to the edge columns where the triangle reaches the extent's edge
function edgeRun(x0, y0, x1, y1, x2, y2, row, width) {
  rowRun(x0, y0, x1, y1, x2, y2, lineY(row), width)
  if (EDGE.kL >= 0 && RUNX[0] <= EDGE.xl) RUN[0] = Math.min(RUN[0], EDGE.kL)
  if (EDGE.kR >= 0 && RUNX[1] >= EDGE.xr) RUN[1] = Math.max(RUN[1], EDGE.kR + 1)
}

/**
 * A bound on how much of the domain has a value of at most v (a finer zoom than
 * v calls for), for every v: a table over [lo, hi] (the spline's range) of n + 1
 * levels, area[i] the summed area of the pieces whose hull reaches down to level
 * lo + i (hi - lo) / n. A piece with a value of at most v has a hull reaching v,
 * so the sum is an upper bound on the area of {s <= v} (the extent's units
 * squared): the most pixels any viewport, at any zoom, can have in the bands
 * from v down. The pieces: each entry's patch cut into quarters (blossoming, as
 * the tile hulls) until its hull spans at most `spread` (the bound is exact to
 * that much of the value) or `depth`.
 */
export function areaAtMost(spline, n = 1024, spread = 1 / 16, depth = 24) {
  let S = prepared.get(spline)
  if (!S) prepared.set(spline, S = prepare(spline))
  const {P, C, LO, HI, entries} = S
  let lo = Infinity, hi = -Infinity
  for (const e of entries) { if (LO[e] < lo) lo = LO[e]; if (HI[e] > hi) hi = HI[e] }
  const area = new Float64Array(n + 1), dx = (hi - lo) / n
  if (!(dx > 0)) return {lo: 0, hi: 0, area: new Float64Array(1)}
  const bin = v => Math.min(n, Math.max(0, Math.ceil((v - lo) / dx)))
  const stack = []
  for (const e of entries) {
    const q = 6 * e, a = Math.abs((P[q + 2] - P[q]) * (P[q + 5] - P[q + 1]) - (P[q + 4] - P[q]) * (P[q + 3] - P[q + 1])) / 2
    stack.push([1, 0, 0, 0, 1, 0, 0, 0, 1, 0])
    while (stack.length) {
      const T = stack.pop(), d = T[9]
      restrict(C, 10 * e, T, 0, 3, 6)
      let l = Infinity, h = -Infinity
      for (let k = 0; k < 10; k++) { const v = SUB[k]; if (v < l) l = v; if (v > h) h = v }
      if (h - l <= spread || d >= depth) { area[bin(l)] += a / 4 ** d; continue }
      const m = (i, j) => [(T[i] + T[j]) / 2, (T[i + 1] + T[j + 1]) / 2, (T[i + 2] + T[j + 2]) / 2], ab = m(0, 3), bc = m(3, 6), ca = m(6, 0), c = d + 1
      stack.push([...T.slice(0, 3), ...ab, ...ca, c], [...ab, ...T.slice(3, 6), ...bc, c], [...ca, ...bc, ...T.slice(6, 9), c], [...ab, ...bc, ...ca, c])
    }
  }
  for (let i = 1; i <= n; i++) area[i] += area[i - 1]
  return {lo, hi, area}
}

/** How many entries (leaf triangles or pieces of clipped ones) meet the tile `extent`: what planning its mask costs
 * grows with (spline-host.js caches the masks of tiles with many). */
export function candidateCount(spline, extent) {
  let S = prepared.get(spline)
  if (!S) prepared.set(spline, S = prepare(spline))
  return candidates(S, extent)
}

/** Packed spans [x, y, width, band, …] of the tile `extent` (spline coordinates) at width × height pixels, or null
 * where no pixel has a value. */
export function bandSpans(spline, extent, width, height, steps) {
  let S = prepared.get(spline)
  if (!S) prepared.set(spline, S = prepare(spline))
  const [left, bottom, right, top] = extent, sx = width / (right - left), sy = height / (top - bottom)
  const m = candidates(S, extent)
  if (!m) return null
  const P = S.P, C = S.C, LO = S.LO, HI = S.HI, cand = S.cand
  // Per candidate, its range over the tile (TLO, THI). Uniform tile: every range in one band, and nothing without a
  // value or with a sliver meets the tile: one span per row.
  if (S.TLO.length < m) { S.TLO = new Float64Array(2 * m); S.THI = new Float64Array(2 * m) }
  const TLO = S.TLO, THI = S.THI
  let tileBand = NaN
  for (let q = 0; q < m; q++) { const i = cand[q]; let lo = LO[i], hi = HI[i]
    if (Math.floor(lo * steps) !== Math.floor(hi * steps) && (S.BOX[4 * i] < left || S.BOX[4 * i + 2] > right || S.BOX[4 * i + 1] < bottom || S.BOX[4 * i + 3] > top)) {
      tileHull(S, i, left, bottom, right, top); if (HULL[0] > lo) lo = HULL[0]; if (HULL[1] < hi) hi = HULL[1] }
    TLO[q] = lo; THI[q] = hi
    const b = Math.floor(lo * steps); tileBand = q === 0 || tileBand === b ? (b === Math.floor(hi * steps) ? b : NaN) : NaN }
  uniform: if (tileBand === tileBand) {
    const E = S.extent; if (left < E[0] || right > E[2] || bottom < E[1] || top > E[3]) break uniform
    const H = S.holes; for (let o = 0; o < H.length; o += 4) if (!(H[o] > right || H[o + 2] < left || H[o + 1] > top || H[o + 3] < bottom)) break uniform
    for (const h of S.hosts) { const b = h.box; if (!(b[0] > right || b[2] < left || b[1] > top || b[3] < bottom)) break uniform }
    const out = new Int32Array(4 * height)
    for (let row = 0, o = 0; row < height; row++, o += 4) { out[o + 1] = row; out[o + 2] = width; out[o + 3] = tileBand }
    return out
  }
  extentEdges(S.extent, left, top, sx, sy, width, height)
  if (S.head.length < height) { S.head = new Int32Array(height); S.hostHead = new Int32Array(height); S.rowFirst = new Int32Array(height) }
  const head = S.head, hostHead = S.hostHead; head.fill(-1, 0, height)
  // Runs per row: linked lists (head, segN) of [segS, segE) with band segB.
  let nseg = 0
  const grow = () => { for (const k of ['segS', 'segE', 'segB', 'segN']) { const g = new Int32Array(2 * nseg); g.set(S[k]); S[k] = g } }
  const push = (row, k0, k1, band) => {
    if (nseg === S.segS.length) grow()
    S.segS[nseg] = k0; S.segE[nseg] = k1; S.segB[nseg] = band; S.segN[nseg] = head[row]; head[row] = nseg++
  }
  for (let q = 0; q < m; q++) {
    const i = cand[q], o = 6 * i
    // corners in pixel coordinates (x right, y down)
    const x0 = (P[o] - left) * sx, y0 = (top - P[o + 1]) * sy, x1 = (P[o + 2] - left) * sx, y1 = (top - P[o + 3]) * sy, x2 = (P[o + 4] - left) * sx, y2 = (top - P[o + 5]) * sy
    const miny = Math.min(y0, y1, y2), maxy = Math.max(y0, y1, y2)
    // rows [n0, n1) by their centres; rowRange adds the extent's edge rows (planned row by row, below)
    const n0 = Math.max(0, Math.ceil(miny - .5)), n1 = Math.min(height, Math.ceil(maxy - .5))
    rowRange(miny, maxy, height)
    const r0 = ROWS[0], r1 = ROWS[1]
    if (r0 >= r1) continue
    const ub = Math.floor(TLO[q] * steps), uniform = ub === Math.floor(THI[q] * steps)
    const kL = EDGE.kL, kR = EDGE.kR, exl = EDGE.xl, exr = EDGE.xr
    // corners sorted by y: A (top), B, C (bottom); rows [ceil(yA-.5), ceil(yB-.5)) between edges AB and AC, then
    // [ceil(yB-.5), ceil(yC-.5)) between BC and AC. Edge x at a row: from its upper end, the same expression for both
    // triangles sharing it (the runs tile the row).
    let xA = x0, yA = y0, xB = x1, yB = y1, xC = x2, yC = y2, sw
    if (yB < yA) { sw = xA; xA = xB; xB = sw; sw = yA; yA = yB; yB = sw }
    if (yC < yB) { sw = xB; xB = xC; xC = sw; sw = yB; yB = yC; yC = sw }
    if (yB < yA) { sw = xA; xA = xB; xB = sw; sw = yA; yA = yB; yB = sw }
    const kAC = (xC - xA) / (yC - yA), kAB = (xB - xA) / (yB - yA), kBC = (xC - xB) / (yC - yB)
    const rMid = Math.min(height, Math.max(n0, Math.ceil(yB - .5)))
    const acLeft = xA + (yB - yA) * kAC < xB // AC is the left edge in both phases
    if (uniform) {
      for (let row = n0; row < n1; row++) { const y = row + .5, xac = xA + (y - yA) * kAC, xo = row < rMid ? xA + (y - yA) * kAB : xB + (y - yB) * kBC
        const xl = acLeft ? xac : xo, xr = acLeft ? xo : xac
        let k0 = Math.max(0, Math.ceil(xl - .5)), k1 = Math.min(width, Math.ceil(xr - .5))
        if (kL >= 0 && xl <= exl) k0 = Math.min(k0, kL); if (kR >= 0 && xr >= exr) k1 = Math.max(k1, kR + 1)
        if (k0 < k1) push(row, k0, k1, ub) }
      for (let e = 0; e < 2; e++) { const row = e ? EDGE.rB : EDGE.rT; if (row < r0 || row >= r1 || row >= n0 && row < n1) continue
        edgeRun(x0, y0, x1, y1, x2, y2, row, width); if (RUN[0] < RUN[1]) push(row, RUN[0], RUN[1], ub) }
      continue
    }
    // barycentrics l1, l2 as affine functions of the pixel position (l0 = 1 - l1 - l2)
    const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
    const a1x = (y2 - y0) / det, a1y = -(x2 - x0) / det, a2x = -(y1 - y0) / det, a2y = (x1 - x0) / det
    const c = 10 * i
    // power form in (s, t) = (l1, l2): p = Σ m_jk s^j t^k (from the Bernstein controls), and its derivatives along
    // the row (q1, q2) = d(l1, l2)/dx: Dp (quadratic: n..), D²p/2 (linear: r..), D³p/6 (constant: g3)
    const c300 = C[c], c210 = C[c + 1], c201 = C[c + 2], c120 = C[c + 3], c111 = C[c + 4], c102 = C[c + 5], c030 = C[c + 6], c021 = C[c + 7], c012 = C[c + 8], c003 = C[c + 9]
    const m10 = 3 * (c210 - c300), m01 = 3 * (c201 - c300), m20 = 3 * (c300 - 2 * c210 + c120), m11 = 6 * (c300 - c210 - c201 + c111), m02 = 3 * (c300 - 2 * c201 + c102)
    const m30 = c030 - 3 * c120 + 3 * c210 - c300, m03 = c003 - 3 * c102 + 3 * c201 - c300
    const m21 = 3 * (c021 - 2 * c111 + c201 - c120 + 2 * c210 - c300), m12 = 3 * (c012 - 2 * c111 + c210 - c102 + 2 * c201 - c300)
    const q1 = a1x, q2 = a2x
    const n00 = q1 * m10 + q2 * m01, n10 = 2 * q1 * m20 + q2 * m11, n01 = q1 * m11 + 2 * q2 * m02, n20 = 3 * q1 * m30 + q2 * m21, n11 = 2 * (q1 * m21 + q2 * m12), n02 = q1 * m12 + 3 * q2 * m03
    const r00 = (q1 * n10 + q2 * n01) / 2, r10 = (2 * q1 * n20 + q2 * n11) / 2, r01 = (q1 * n11 + 2 * q2 * n02) / 2, g3 = (q1 * r10 + q2 * r01) / 3
    // Per phase: along the left edge, at row ra + u, the row's Taylor coefficients at the edge point are polynomials
    // in u: D0 (cubic), D1 (quadratic), D2 (linear), D3 = g3, set up once per phase. Per row: Horner in u, a shift to
    // the run start k0, and the run's Bézier controls over [k0, k1].
    for (let ph = 0; ph < 2; ph++) {
      const ra = ph ? rMid : n0, rb = ph ? n1 : rMid
      if (ra >= rb) continue
      // left edge: the line through (ex, ey) with slope ek (x per row)
      let ex = acLeft || !ph ? xA : xB, ey = acLeft || !ph ? yA : yB, ek = acLeft ? kAC : ph ? kBC : kAB
      // a left edge outside the tile on all the phase's rows: expand along the tile's left border instead (runs start
      // there; a far expansion point would cost accuracy in the shift)
      if (ex + (ra + .5 - ey) * ek < 0 && ex + (rb - .5 - ey) * ek < 0) { ex = 0; ek = 0 }
      const yS = ra + .5, xS = ex + (yS - ey) * ek, dx = xS - x0, dy = yS - y0
      const s0 = a1x * dx + a1y * dy, t0 = a2x * dx + a2y * dy, e1 = a1x * ek + a1y, e2 = a2x * ek + a2y
      // the cubic P(s, t) along (e1, e2) from (s0, t0)
      const Ps = m10 + s0 * (2 * m20 + 3 * m30 * s0 + 2 * m21 * t0) + t0 * (m11 + m12 * t0), Pt = m01 + s0 * (m11 + m21 * s0 + 2 * m12 * t0) + t0 * (2 * m02 + 3 * m03 * t0)
      const Pss = 2 * m20 + 6 * m30 * s0 + 2 * m21 * t0, Pst = m11 + 2 * m21 * s0 + 2 * m12 * t0, Ptt = 2 * m02 + 2 * m12 * s0 + 6 * m03 * t0
      const A0 = c300 + s0 * (m10 + s0 * (m20 + m30 * s0 + m21 * t0) + t0 * (m11 + m12 * t0)) + t0 * (m01 + t0 * (m02 + m03 * t0))
      const A1 = Ps * e1 + Pt * e2, A2 = (Pss * e1 * e1 + 2 * Pst * e1 * e2 + Ptt * e2 * e2) / 2, A3 = e1 * e1 * (m30 * e1 + m21 * e2) + e2 * e2 * (m12 * e1 + m03 * e2)
      // the quadratic Q (the row derivative) along (e1, e2)
      const B0 = n00 + s0 * (n10 + n20 * s0 + n11 * t0) + t0 * (n01 + n02 * t0)
      const B1 = (n10 + 2 * n20 * s0 + n11 * t0) * e1 + (n01 + n11 * s0 + 2 * n02 * t0) * e2, B2 = n20 * e1 * e1 + n11 * e1 * e2 + n02 * e2 * e2
      // the linear R
      const R0 = r00 + r10 * s0 + r01 * t0, R1 = r10 * e1 + r01 * e2
      for (let row = ra; row < rb; row++) {
        const y = row + .5, xac = xA + (y - yA) * kAC, xo = ph ? xB + (y - yB) * kBC : xA + (y - yA) * kAB
        const xl = acLeft ? xac : xo, xr = acLeft ? xo : xac
        let k0 = Math.max(0, Math.ceil(xl - .5)), k1 = Math.min(width, Math.ceil(xr - .5))
        if (kL >= 0 && xl <= exl) k0 = Math.min(k0, kL); if (kR >= 0 && xr >= exr) k1 = Math.max(k1, kR + 1)
        if (k0 >= k1) continue
        const u = row - ra, D0 = A0 + u * (A1 + u * (A2 + u * A3)), D1 = B0 + u * (B1 + u * B2), D2 = R0 + u * R1
        // shift to the run start k0 (h from the polynomials' own edge point)
        const h = k0 - (xS + u * ek), n = k1 - k0
        const g0 = D0 + h * (D1 + h * (D2 + h * g3)), G1 = (D1 + h * (2 * D2 + 3 * g3 * h)) * n, G2 = (D2 + 3 * g3 * h) * n * n, G3 = g3 * n * n * n
        runBands(row, k0, k1, g0, G1, G2, G3, steps, push)
      }
    }
    // the extent's edge rows outside [n0, n1): on their own line, the Taylor coefficients at the run's start
    for (let e = 0; e < 2; e++) {
      const row = e ? EDGE.rB : EDGE.rT; if (row < r0 || row >= r1 || row >= n0 && row < n1) continue
      edgeRun(x0, y0, x1, y1, x2, y2, row, width)
      const k0 = RUN[0], k1 = RUN[1]; if (k0 >= k1) continue
      const dy = lineY(row) - y0, ax = k0 - x0, s = a1x * ax + a1y * dy, t = a2x * ax + a2y * dy, n = k1 - k0
      const g0 = c300 + s * (m10 + s * (m20 + m30 * s + m21 * t) + t * (m11 + m12 * t)) + t * (m01 + t * (m02 + m03 * t))
      runBands(row, k0, k1, g0, (n00 + s * (n10 + n20 * s + n11 * t) + t * (n01 + n02 * t)) * n, (r00 + r10 * s + r01 * t) * n * n, g3 * n * n * n, steps, push)
    }
  }
  // Slivers: per clipped leaf meeting the tile and per row, the leaf's run (a second per-row list, band = host
  // index); the pixels of it no piece covers are evaluated in the row pass below.
  hostHead.fill(-1, 0, height)
  const hosts = S.hosts
  for (let h = 0; h < hosts.length; h++) {
    const b = hosts[h].box
    if (b[0] > right || b[2] < left || b[1] > top || b[3] < bottom) continue
    const p = hosts[h].P, x0 = (p[0] - left) * sx, y0 = (top - p[1]) * sy, x1 = (p[2] - left) * sx, y1 = (top - p[3]) * sy, x2 = (p[4] - left) * sx, y2 = (top - p[5]) * sy
    rowRange(Math.min(y0, y1, y2), Math.max(y0, y1, y2), height)
    for (let row = ROWS[0]; row < ROWS[1]; row++) { edgeRun(x0, y0, x1, y1, x2, y2, row, width); if (RUN[0] >= RUN[1]) continue
      if (nseg === S.segS.length) grow()
      S.segS[nseg] = RUN[0]; S.segE[nseg] = RUN[1]; S.segB[nseg] = h; S.segN[nseg] = hostHead[row]; hostHead[row] = nseg++ }
  }
  // Rows: runs sorted by start and merged; gaps: sliver pixels evaluated, the rest carried.
  let out = S.out, len = 0
  const segS = S.segS, segE = S.segE, segB = S.segB, segN = S.segN
  const emit = (x, y, w, band) => {
    if (len + 4 > out.length) { const g = new Int32Array(2 * out.length); g.set(out); out = S.out = g }
    if (len && out[len - 3] === y && out[len - 1] === band && out[len - 4] + out[len - 2] === x) { out[len - 2] += w; return }
    out[len] = x; out[len + 1] = y; out[len + 2] = w; out[len + 3] = band; len += 4
  }
  // sliver pixels of a row, in a small list (gapX, gapB) merged in order with the runs
  let gapX = S.gapX, gapB = S.gapB, ng = 0
  const gapPixel = (k, band) => { if (ng === gapX.length) { let g = new Int32Array(2 * ng); g.set(gapX); gapX = S.gapX = g; g = new Int32Array(2 * ng); g.set(gapB); gapB = S.gapB = g } gapX[ng] = k; gapB[ng++] = band }
  // the gap [g0, g1) of a row: per pixel a clipped leaf covers, its sliver band
  const gap = (row, g0, g1) => {
    for (let s = hostHead[row]; s >= 0; s = segN[s]) {
      const h0 = Math.max(g0, segS[s]), h1 = Math.min(g1, segE[s])
      for (let k = h0; k < h1; k++) gapPixel(k, sliverBand(S, hosts[segB[s]].e, left + (k + .5) / sx, top - lineY(row) / sy, steps))
    }
  }
  let order = S.order
  const rowFirst = S.rowFirst
  for (let row = 0; row < height; row++) {
    let k = 0
    for (let s = head[row]; s >= 0; s = segN[s]) { if (k === order.length) { const g = new Int32Array(2 * k); g.set(order); order = S.order = g } order[k++] = s }
    if (k * k <= width) { // insertion sort by start
      for (let a = 1; a < k; a++) { const v = order[a], key = segS[v]; let b = a - 1; while (b >= 0 && segS[order[b]] > key) { order[b + 1] = order[b]; b-- } order[b + 1] = v }
    } else { // chains per start pixel, read back in x order (O(k + width))
      if (S.slot.length < width) { S.slot = new Int32Array(width); S.slotRow = new Int32Array(width) }
      const slot = S.slot, stamp = S.slotRow, ep = ++S.slotEpoch
      for (let a = k - 1; a >= 0; a--) { const v = order[a], x0 = segS[v]; segN[v] = stamp[x0] === ep ? slot[x0] : -1; stamp[x0] = ep; slot[x0] = v }
      // runs tile the row: jump from a start to the run's end (an overlap from rounding at a shared edge starts one
      // pixel before it; a gap is walked pixel by pixel)
      let a = 0, x0 = 0
      while (a < k && x0 < width) {
        if (x0 > 0 && stamp[x0 - 1] === ep) x0--
        if (stamp[x0] === ep) { stamp[x0] = 0; let e = x0 + 1; for (let v = slot[x0]; v >= 0; v = segN[v]) { order[a++] = v; if (segE[v] > e) e = segE[v] } x0 = e } else x0++
      }
      k = a
    }
    ng = 0
    if (hostHead[row] >= 0) {
      let x = 0; for (let a = 0; a < k; a++) { const s = order[a]; if (segS[s] > x) gap(row, x, segS[s]); x = Math.max(x, segE[s]) } if (x < width) gap(row, x, width)
      // by x (several clipped leaves on a row)
      for (let a = 1; a < ng; a++) { const gx = gapX[a], gb = gapB[a]; let b = a - 1; while (b >= 0 && gapX[b] > gx) { gapX[b + 1] = gapX[b]; gapB[b + 1] = gapB[b]; b-- } gapX[b + 1] = gx; gapB[b + 1] = gb }
    }
    if (!k && !ng) { rowFirst[row] = -1; continue }
    rowFirst[row] = len
    // runs and sliver pixels merged by position; uncovered pixels carry the band to their left (at the row start: right)
    let x = 0, a = 0, g = 0
    const put = (s0, s1, band) => {
      if (s1 <= x) return
      s0 = Math.max(s0, x)
      if (s0 > x) emit(x, row, s0 - x, len && out[len - 3] === row ? out[len - 1] : band)
      emit(s0, row, s1 - s0, band); x = s1
    }
    while (a < k || g < ng) {
      if (g < ng && (a >= k || gapX[g] < segS[order[a]])) { put(gapX[g], gapX[g] + 1, gapB[g]); g++ }
      else { const s = order[a++]; put(segS[s], segE[s], segB[s]) }
    }
    if (x < width) emit(x, row, width - x, out[len - 1])
  }
  // Rows with no value: the nearest row's band (whole row).
  let any = false
  for (let row = 0; row < height; row++) if (rowFirst[row] >= 0) { any = true; break }
  if (!any) return null
  let full = len
  for (let row = 0; row < height; row++) if (rowFirst[row] < 0) {
    let near = -1
    for (let d = 1; d < height; d++) { if (row - d >= 0 && rowFirst[row - d] >= 0) { near = row - d; break } if (row + d < height && rowFirst[row + d] >= 0) { near = row + d; break } }
    if (full + 4 > out.length) { const g = new Int32Array(2 * out.length); g.set(out); out = S.out = g }
    out[full] = 0; out[full + 1] = row; out[full + 2] = width; out[full + 3] = out[rowFirst[near] + 3]; full += 4
  }
  return out.slice(0, full)
}

// HULL = [min, max] of the controls of entry i's patch restricted to the two half-triangles of the box [l, b, r, t]
// (blossoms at the box corners).
const HULL = new Float64Array(2), TQ = new Float64Array(12), SUB = new Float64Array(10), HALVES = [[0, 3, 9], [3, 6, 9]]
function tileHull(S, i, l, b, r, t) {
  const P = S.P, C = S.C, o = 6 * i, c = 10 * i, x0 = P[o], y0 = P[o + 1], x1 = P[o + 2], y1 = P[o + 3], x2 = P[o + 4], y2 = P[o + 5]
  const det = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
  const bary = (px, py, k) => { const l1 = ((px - x0) * (y2 - y0) - (x2 - x0) * (py - y0)) / det, l2 = ((x1 - x0) * (py - y0) - (px - x0) * (y1 - y0)) / det; TQ[k] = 1 - l1 - l2; TQ[k + 1] = l1; TQ[k + 2] = l2 }
  bary(l, t, 0); bary(r, t, 3); bary(r, b, 6); bary(l, b, 9) // corners TL TR BR BL
  let lo = Infinity, hi = -Infinity
  for (const [p, q, s] of HALVES) {
    restrict(C, c, TQ, p, q, s)
    for (let k = 0; k < 10; k++) { const v = SUB[k]; if (v < lo) lo = v; if (v > hi) hi = v }
  }
  HULL[0] = lo; HULL[1] = hi
}
// SUB = the controls of the patch (controls C[c..c+9]) over the triangle whose corners have barycentrics Q[p..],
// Q[q..], Q[s..]: three de Casteljau steps (blossoming)
const N6 = [new Float64Array(6), new Float64Array(6), new Float64Array(6)], N3 = [new Float64Array(3), new Float64Array(3), new Float64Array(3), new Float64Array(3)]
function restrict(C, c, Q, p, q, s) {
  const c300 = C[c], c210 = C[c + 1], c201 = C[c + 2], c120 = C[c + 3], c111 = C[c + 4], c102 = C[c + 5], c030 = C[c + 6], c021 = C[c + 7], c012 = C[c + 8], c003 = C[c + 9]
  const step3 = (u0, u1, u2, out) => { out[0] = u0 * c300 + u1 * c210 + u2 * c201; out[1] = u0 * c210 + u1 * c120 + u2 * c111; out[2] = u0 * c201 + u1 * c111 + u2 * c102
    out[3] = u0 * c120 + u1 * c030 + u2 * c021; out[4] = u0 * c111 + u1 * c021 + u2 * c012; out[5] = u0 * c102 + u1 * c012 + u2 * c003 }
  const step2 = (n, u0, u1, u2, out) => { out[0] = u0 * n[0] + u1 * n[1] + u2 * n[2]; out[1] = u0 * n[1] + u1 * n[3] + u2 * n[4]; out[2] = u0 * n[2] + u1 * n[4] + u2 * n[5] }
  const step1 = (n, u0, u1, u2) => u0 * n[0] + u1 * n[1] + u2 * n[2]
  const [A, B, D] = N6, [AA, BB, DD, AB] = N3
  step3(Q[p], Q[p + 1], Q[p + 2], A); step3(Q[q], Q[q + 1], Q[q + 2], B); step3(Q[s], Q[s + 1], Q[s + 2], D)
  step2(A, Q[p], Q[p + 1], Q[p + 2], AA); step2(B, Q[q], Q[q + 1], Q[q + 2], BB); step2(D, Q[s], Q[s + 1], Q[s + 2], DD); step2(A, Q[q], Q[q + 1], Q[q + 2], AB)
  SUB[0] = step1(AA, Q[p], Q[p + 1], Q[p + 2]); SUB[1] = step1(AA, Q[q], Q[q + 1], Q[q + 2]); SUB[2] = step1(AA, Q[s], Q[s + 1], Q[s + 2])
  SUB[3] = step1(BB, Q[p], Q[p + 1], Q[p + 2]); SUB[4] = step1(AB, Q[s], Q[s + 1], Q[s + 2]); SUB[5] = step1(DD, Q[p], Q[p + 1], Q[p + 2])
  SUB[6] = step1(BB, Q[q], Q[q + 1], Q[q + 2]); SUB[7] = step1(BB, Q[s], Q[s + 1], Q[s + 2]); SUB[8] = step1(DD, Q[q], Q[q + 1], Q[q + 2]); SUB[9] = step1(DD, Q[s], Q[s + 1], Q[s + 2])
}

// at()'s sliver rule at (px, py) in a clipped leaf of pieces `e`: the piece with the largest least barycentric
// (the first on a tie), extrapolated; barycentrics from the pieces' own affine maps, as at() takes them.
function sliverBand(S, e, px, py, steps) {
  const A = S.A
  let best = -1, bm = -Infinity, B0 = 0, B1 = 0, B2 = 0
  for (const i of e) { const o = 6 * i, l1 = A[o] + A[o + 1] * px + A[o + 2] * py, l2 = A[o + 3] + A[o + 4] * px + A[o + 5] * py, l0 = 1 - l1 - l2
    const mm = Math.min(l0, l1, l2); if (mm > bm) { bm = mm; best = i; B0 = l0; B1 = l1; B2 = l2 } }
  return Math.floor(cubicAt(S.C, 10 * best, B0, B1, B2) * steps)
}
const cubicAt = (C, c, l0, l1, l2) => l0 * l0 * l0 * C[c] + 3 * l0 * l0 * (l1 * C[c + 1] + l2 * C[c + 2]) + 3 * l0 * (l1 * l1 * C[c + 3] + 2 * l1 * l2 * C[c + 4] + l2 * l2 * C[c + 5]) + l1 * l1 * l1 * C[c + 6] + 3 * l1 * l1 * l2 * C[c + 7] + 3 * l1 * l2 * l2 * C[c + 8] + l2 * l2 * l2 * C[c + 9]

// A run's bands from its Taylor coefficients at k0 (G_k = g_k n^k): its Bézier controls; hull in one band → one run.
function runBands(row, k0, k1, g0, G1, G2, G3, steps, push) {
  const d1 = g0 + G1 / 3, d2 = g0 + (2 * G1 + G2) / 3, d3 = g0 + G1 + G2 + G3
  const lo = Math.min(g0, d1, d2, d3), hi = Math.max(g0, d1, d2, d3), b = Math.floor(lo * steps)
  if (b === Math.floor(hi * steps)) push(row, k0, k1, b)
  else if (g0 <= d1 && d1 <= d2 && d2 <= d3) monotone(row, k0, k1, g0, d1, d2, d3, true, steps, push)
  else if (g0 >= d1 && d1 >= d2 && d2 >= d3) monotone(row, k0, k1, g0, d1, d2, d3, false, steps, push)
  else resolve(row, k0, k1, g0, d1, d2, d3, steps, push)
}

// The 1-D cubic (Bézier d0..d3 over pixel boundaries [k0, k1]) on the centres k0+.5 .. k1-.5: hull in one band →
// one run; monotone controls → monotone(); else split at the middle boundary (de Casteljau).
function resolve(row, k0, k1, d0, d1, d2, d3, steps, push) {
  const lo = Math.min(d0, d1, d2, d3), hi = Math.max(d0, d1, d2, d3), b = Math.floor(lo * steps)
  if (b === Math.floor(hi * steps)) { push(row, k0, k1, b); return }
  const n = k1 - k0
  if (n === 1) { push(row, k0, k1, Math.floor((d0 + 3 * (d1 + d2) + d3) / 8 * steps)); return }
  const up = d0 <= d1 && d1 <= d2 && d2 <= d3
  if (up || (d0 >= d1 && d1 >= d2 && d2 >= d3)) { monotone(row, k0, k1, d0, d1, d2, d3, up, steps, push); return }
  const km = (k0 + k1) >> 1, t = (km - k0) / n, u = 1 - t
  const e0 = u * d0 + t * d1, e1 = u * d1 + t * d2, e2 = u * d2 + t * d3, f0 = u * e0 + t * e1, f1 = u * e1 + t * e2, g = u * f0 + t * f1
  resolve(row, k0, km, d0, e0, f0, g, steps, push)
  resolve(row, km, k1, g, f1, e2, d3, steps, push)
}

// A monotone 1-D cubic (Bézier d0..d3 over pixel boundaries [k0, k1]): runs between its level crossings. Each
// crossing by Newton (from the secant, kept in its bracket) to half a pixel, then the first centre past it, checked
// against the centres beside it.
function monotone(row, k0, k1, d0, d1, d2, d3, up, steps, push) {
  const n = k1 - k0
  // power form in t = (x - k0) / n, times steps; centre k at t = (k - k0 + .5) / n
  const c0 = d0 * steps, c1 = 3 * (d1 - d0) * steps, c2 = 3 * (d2 - 2 * d1 + d0) * steps, c3 = (d3 - 3 * (d2 - d1) - d0) * steps
  let x = k0, tc = .5 / n, cur = Math.floor(((c3 * tc + c2) * tc + c1) * tc + c0)
  tc = (k1 - k0 - .5) / n; const last = Math.floor(((c3 * tc + c2) * tc + c1) * tc + c0)
  while (cur !== last) {
    const L = up ? cur + 1 : cur
    let ta = (x - k0 + .5) / n, tb = (k1 - k0 - .5) / n
    const fa = ((c3 * ta + c2) * ta + c1) * ta + c0 - L, fb = ((c3 * tb + c2) * tb + c1) * tb + c0 - L
    let tt = ta + (tb - ta) * fa / (fa - fb)
    if (!(tt > ta && tt < tb)) tt = (ta + tb) / 2
    for (;;) {
      const f = ((c3 * tt + c2) * tt + c1) * tt + c0 - L, df = (3 * c3 * tt + 2 * c2) * tt + c1
      if ((f < 0) === up) ta = tt; else tb = tt
      let nt = tt - f / df
      if (!(nt > ta && nt < tb)) nt = (ta + tb) / 2
      const done = Math.abs(nt - tt) * n < .5 || (tb - ta) * n < .5
      tt = nt; if (done) break
    }
    let k = Math.min(k1 - 1, Math.max(x + 1, Math.ceil(tt * n + k0 - .5)))
    for (;;) { const t = (k - k0 + .5) / n; if (Math.floor(((c3 * t + c2) * t + c1) * t + c0) === cur) k++; else break } // past it
    for (; k - 1 > x;) { const t = (k - 1 - k0 + .5) / n; if (Math.floor(((c3 * t + c2) * t + c1) * t + c0) !== cur) k--; else break } // not before it
    push(row, x, k, cur); x = k; tc = (k - k0 + .5) / n; cur = Math.floor(((c3 * tc + c2) * tc + c1) * tc + c0)
  }
  push(row, x, k1, cur)
}
