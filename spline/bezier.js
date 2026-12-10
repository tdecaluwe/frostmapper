// Cubic Bernstein–Bézier triangles whose data are LINEAR FUNCTIONALS of samples: per vertex its value and gradient (own
// stencil, or a cubic-exact fit over its ring where it has none), per triangle its centre value (the centroid's sample,
// or a fit). betaOf: the dense control functionals; controlFunctionals: the same as sparse maps.
export const TRI = [] // (i, j, k), i + j + k = 3, Bernstein index order
for (let i = 3; i >= 0; i--) for (let j = 3 - i; j >= 0; j--) TRI.push([i, j, 3 - i - j])
const FACT = [1, 1, 2, 6]
const bern = (l0, l1, l2) => TRI.map(([i, j, k]) => 6 / (FACT[i] * FACT[j] * FACT[k]) * l0 ** i * l1 ** j * l2 ** k)
const ID = TRI.reduce((m, [i, j, k], n) => (m[i * 16 + j * 4 + k] = n, m), {})
const idx = (i, j, k) => ID[i * 16 + j * 4 + k]
function solve(A, b) { // dense Gaussian elimination with partial pivoting; A n×n (array of rows), returns x or null
  const n = A.length, M = A.map((r, i) => [...r, ...(Array.isArray(b[0]) ? b[i] : [b[i]])]), m = M[0].length
  let scale = 0
  for (const r of A) for (const v of r) scale = Math.max(scale, Math.abs(v))
  for (let c = 0; c < n; c++) {
    let p = c
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r
    if (!(Math.abs(M[p][c]) > 1e-11 * scale)) return null
    if (p !== c) [M[p], M[c]] = [M[c], M[p]]
    for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; if (f) for (let k = c; k < m; k++) M[r][k] -= f * M[c][k] }
  }
  return M.map((r, i) => r.slice(n).map(v => v / r[i]))
}
// cubic-exact functional (value or gradient at q) over nodes, weights minimising Σ w_i² ρ_i, ρ_i = |s_i|⁴ (whitened offsets)
// kind: 'v' (value), 'g' (gradient: returns [wx, wy]). Returns null when not unisolvent.
export function cubicFunctional(qx, qy, xs, ys, kind, rhoIn = null) {
  const n = xs.length
  if (n < 10) return null
  let cxx = 0, cxy = 0, cyy = 0
  for (let i = 0; i < n; i++) { const dx = xs[i] - qx, dy = ys[i] - qy; cxx += dx * dx; cxy += dx * dy; cyy += dy * dy }
  cxx /= n; cxy /= n; cyy /= n
  // W = C^{-1/2} via eigen-decomposition
  const tr = cxx + cyy, det = cxx * cyy - cxy * cxy, disc = Math.sqrt(Math.max(0, tr * tr / 4 - det))
  const l1 = tr / 2 + disc, l2 = tr / 2 - disc
  if (!(l2 > 1e-30 * l1)) return null
  const th = .5 * Math.atan2(2 * cxy, cxx - cyy), c = Math.cos(th), s = Math.sin(th)
  const a1 = 1 / Math.sqrt(l1), a2 = 1 / Math.sqrt(l2)
  // s = W d, W = R diag(a) Rᵀ with R columns (c, s), (−s, c)
  const W = [[c * c * a1 + s * s * a2, c * s * (a1 - a2)], [c * s * (a1 - a2), s * s * a1 + c * c * a2]]
  const S = new Array(n), rho = new Array(n)
  for (let i = 0; i < n; i++) { const dx = xs[i] - qx, dy = ys[i] - qy, u = W[0][0] * dx + W[0][1] * dy, v = W[1][0] * dx + W[1][1] * dy; S[i] = [u, v]; rho[i] = (u * u + v * v) ** 2 + 1e-9 }
  if (rhoIn) { let m = 0; for (let i = 0; i < n; i++) m = Math.max(m, rhoIn[i]); for (let i = 0; i < n; i++) rho[i] = rhoIn[i] + 1e-6 * m * rho[i] + 1e-300 }
  const mono = ([u, v]) => [1, u, v, u * u, u * v, v * v, u ** 3, u * u * v, u * v * v, v ** 3]
  const A = S.map(mono)
  // Gram G = Aᵀ D⁻¹ A (10×10); w = D⁻¹ A G⁻¹ e
  const G = Array.from({length: 10}, () => new Array(10).fill(0))
  for (let i = 0; i < n; i++) { const r = A[i], d = 1 / rho[i]; for (let a = 0; a < 10; a++) for (let b = a; b < 10; b++) G[a][b] += r[a] * r[b] * d }
  for (let a = 0; a < 10; a++) for (let b = 0; b < a; b++) G[a][b] = G[b][a]
  const E = kind === 'v' ? [[1], ...Array(9).fill([0])] : [[0, 0], [1, 0], [0, 1], ...Array(7).fill([0, 0])]
  const Y = solve(G, E)
  if (!Y) return null
  const m = E[0].length, w = Array.from({length: m}, () => new Float64Array(n))
  for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) { let t = 0; for (let a = 0; a < 10; a++) t += A[i][a] * Y[a][j]; w[j][i] = t / rho[i] }
  // exactness check (residual) in whitened coordinates
  for (let j = 0; j < m; j++) for (let a = 0; a < 10; a++) { let t = 0, z = 0; for (let i = 0; i < n; i++) { t += w[j][i] * A[i][a]; z += Math.abs(w[j][i] * A[i][a]) } const r = Math.abs(t - E[a][j]) / (1 + z); if (r > 1e-9) return null }
  if (kind === 'v') return w[0]
  // ∂/∂x = W00 ∂/∂u + W10 ∂/∂v, ∂/∂y = W01 ∂/∂u + W11 ∂/∂v
  const gx = new Float64Array(n), gy = new Float64Array(n)
  for (let i = 0; i < n; i++) { gx[i] = W[0][0] * w[0][i] + W[1][0] * w[1][i]; gy[i] = W[0][1] * w[0][i] + W[1][1] * w[1][i] }
  return [gx, gy]
}

// Bézier controls of a triangle (v0, v1, v2) as sparse functionals: Map node → coefficient, per control (TRI order).
// fn(v) = {f: Map, gx: Map, gy: Map} vertex functionals; centre: Map (value at the centroid).
export function controlFunctionals(P, fnv, centre) {
  const ctl = TRI.map(() => new Map())
  const addTo = (m, src, a) => { for (const [k, w] of src) m.set(k, (m.get(k) ?? 0) + a * w) }
  const corner = [idx(3, 0, 0), idx(0, 3, 0), idx(0, 0, 3)]
  for (let i = 0; i < 3; i++) {
    addTo(ctl[corner[i]], fnv[i].f, 1)
    for (const j of [0, 1, 2]) if (j !== i) {
      const e = [0, 0, 0]; e[i] = 2; e[j] = 1
      const c = ctl[idx(...e)], dx = (P[j][0] - P[i][0]) / 3, dy = (P[j][1] - P[i][1]) / 3
      addTo(c, fnv[i].f, 1); addTo(c, fnv[i].gx, dx); addTo(c, fnv[i].gy, dy)
    }
  }
  // b111 = (27 c − Σ corners − 3 Σ edge controls) / 6
  const mid = ctl[idx(1, 1, 1)]
  addTo(mid, centre, 27 / 6)
  for (let n = 0; n < 10; n++) { if (n === idx(1, 1, 1)) continue; const [i, j, k] = TRI[n]; const w = (i === 3 || j === 3 || k === 3) ? 1 : 3; addTo(mid, ctl[n], -w / 6) }
  return ctl
}

// fast control functionals: nodes [{id,x,y}] given; local index by position in nodes; returns beta (N×10, TRI order)
// g: per vertex {li (local indices of its gradient nodes), gx, gy}; vl: local index of each vertex; cl/cw: centre nodes, weights
const ECOL = [[-1, 1, 2], [3, -1, 7], [5, 8, -1]], CCOL = [0, 6, 9]
export function betaOf(P, N, vl, g, cl, cw) {
  const B = new Array(N * 10).fill(.5).fill(0) // a plain double array (a typed array is allocated off the heap: slower here)
  // vl[i]: the corner's node, or {li, w} a value functional (a corner with no sample: extrapolated, cubic-exact)
  const addV = (i, col) => { const v = vl[i]; if (typeof v === 'number') B[v * 10 + col] += 1; else for (let q = 0; q < v.li.length; q++) B[v.li[q] * 10 + col] += v.w[q] }
  for (let i = 0; i < 3; i++) {
    addV(i, CCOL[i])
    for (let j = 0; j < 3; j++) if (j !== i) {
      const col = ECOL[i][j], dx = (P[j][0] - P[i][0]) / 3, dy = (P[j][1] - P[i][1]) / 3, gi = g[i]
      addV(i, col)
      for (let q = 0; q < gi.li.length; q++) B[gi.li[q] * 10 + col] += gi.gx[q] * dx + gi.gy[q] * dy
    }
  }
  for (let k = 0; k < N; k++) { const o = k * 10; B[o + 4] = -(B[o] + B[o + 6] + B[o + 9]) / 6 - (B[o + 1] + B[o + 2] + B[o + 3] + B[o + 5] + B[o + 7] + B[o + 8]) / 2 }
  for (let q = 0; q < cl.length; q++) B[cl[q] * 10 + 4] += 27 / 6 * cw[q]
  return B
}
// evaluate a cubic Bézier triangle at barycentric (l0, l1, l2); b: 10 controls in TRI order
export function evalBez(b, l0, l1, l2) {
  const B = bern(l0, l1, l2); let s = 0; for (let i = 0; i < 10; i++) s += B[i] * b[i]; return s
}
