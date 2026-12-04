// node fool.mjs MODULE TOL CX CY R A: build steep, steep + b, steep - b (b = A phi((x-CX)/R) phi((y-CY)/R),
// phi(t) = (1 - t^2)^5 on |t| < 1); compare the sample sequences and the output at the bump's centre.
const [mod, tol, cx, cy, r, a] = process.argv.slice(2).map((v, i) => i ? +v : v)
const {BezierSurface} = await import(mod)
const g = ([x]) => 50 * Math.tanh((x - .5) * 200)
const phi = t => Math.abs(t) < 1 ? (1 - t * t) ** 5 : 0
const b = ([x, y]) => a * phi((x - cx) / r) * phi((y - cy) / r)
const run = sign => {
  const pts = [], f = p => { pts.push(p[0], p[1]); return g(p) + sign * b(p) }
  const s = BezierSurface.fromField({extent: [0, 0, 1, 1], at: f}, {tolerance: tol})
  let nz = 0; for (let i = 0; i < pts.length; i += 2) if (b([pts[i], pts[i + 1]]) !== 0) nz++
  return {pts, s, nz, out: s.at([cx, cy]), truth: f([cx, cy])}
}
const R = [0, 1, -1].map(run)
const same = (p, q) => p.length === q.length && p.every((v, i) => v === q[i])
for (const [i, sign] of [[0, 0], [1, 1], [2, -1]]) {
  const {pts, nz, out, truth} = R[i]
  console.log(`sign ${sign}: evaluations ${pts.length / 2}, samples where b != 0: ${nz}, same samples as g: ${same(pts, R[0].pts)}, s(c) = ${out}, f(c) = ${truth}, error ${Math.abs(out - truth).toExponential(3)}`)
}
