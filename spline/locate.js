// The insertion DAG's point location: from the root cell holding p down to the leaf, each step taking the first child
// whose closed triangle holds p, else the child p is least outside of. V: vertex coordinates (x, y per vertex); dv:
// per triangle id its 3 corner vertices; ks/kl: per triangle its children (kl[ks[t] .. ks[t + 1]]); roots: the n0 × n0
// start cells' two triangles each; E: the extent. Returns a triangle id (a leaf).
const orient = (ax, ay, bx, by, cx, cy) => (bx - ax) * (cy - ay) - (by - ay) * (cx - ax)

export function dagLocate(V, dv, ks, kl, roots, n0, E, px, py) {
  const i = Math.min(n0 - 1, Math.max(0, Math.floor((px - E[0]) * (n0 / (E[2] - E[0]))))), j = Math.min(n0 - 1, Math.max(0, Math.floor((py - E[1]) * (n0 / (E[3] - E[1])))))
  const r0 = (j * n0 + i) * 2, a = 2 * dv[3 * roots[r0]], c = 2 * dv[3 * roots[r0] + 2]
  let t = (V[c] - V[a]) * (py - V[a + 1]) - (V[c + 1] - V[a + 1]) * (px - V[a]) <= 0 ? roots[r0] : roots[r0 + 1]
  while (ks[t + 1] > ks[t]) {
    let best = -1, bo = -Infinity
    for (let k = ks[t]; k < ks[t + 1]; k++) {
      const u = kl[k], p = 2 * dv[3 * u], q = 2 * dv[3 * u + 1], r = 2 * dv[3 * u + 2]
      const m = Math.min(orient(V[p], V[p + 1], V[q], V[q + 1], px, py), orient(V[q], V[q + 1], V[r], V[r + 1], px, py), orient(V[r], V[r + 1], V[p], V[p + 1], px, py))
      if (m >= 0) { best = u; break }
      if (m > bo) { bo = m; best = u }
    }
    t = best
  }
  return t
}
