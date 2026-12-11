// A TriangularSpline that also answers where its value is low and how large that low region is, without saying
// anything about what the value means (a renderer reads it as a zoom, but the surface knows only values and areas).
import {TriangularSpline} from './triangular_spline.js'

export class LevelSpline extends TriangularSpline {
  #tree = null

  // The merge tree of the sublevel sets {s <= v} over the leaves: a leaf joins at the lowest control of its patch(es)
  // (a bound: from there its whole triangle counts), and joins the regions of its neighbours that are already in.
  // Nodes 0 … NL − 1 are the leaves (index = leaf index), the nodes after them the merges. Per node its level (the
  // level at which it appears), its area (of the region it stands for, constant until its parent), its parent, and
  // 2^k-th ancestors for the lookup. Leaves with no patch are not in it.
  #build() {
    const NL = this.leafCount, ct = this.ct, nb = this.nb, c = new Float64Array(6)
    const level = new Float64Array(2 * NL), area = new Float64Array(2 * NL), parent = new Int32Array(2 * NL).fill(-1)
    const lo = new Float64Array(NL).fill(Infinity)
    for (let i = 0; i < NL; i++) {
      const {first, pieces} = this.leafEntries(i)
      if (first < 0) continue
      for (let e = first; e < first + Math.max(1, pieces); e++) for (let k = 10 * e; k < 10 * e + 10; k++) if (ct[k] < lo[i]) lo[i] = ct[k]
      this.leafCorners(i, c); area[i] = Math.abs((c[2] - c[0]) * (c[5] - c[1]) - (c[4] - c[0]) * (c[3] - c[1])) / 2; level[i] = lo[i]
    }
    const order = []; for (let i = 0; i < NL; i++) if (lo[i] < Infinity) order.push(i)
    order.sort((a, b) => lo[a] - lo[b] || a - b)
    const set = new Int32Array(NL).fill(-1), top = new Int32Array(NL) // union-find over leaves; the node on top of a set's root
    const find = x => { while (set[x] !== x) { set[x] = set[set[x]]; x = set[x] } return x }
    let nodes = NL
    for (const v of order) {
      set[v] = v; top[v] = v
      for (let e = 0; e < 3; e++) {
        const u = nb[3 * v + e]; if (u < 0 || set[u] < 0) continue
        const a = find(v), b = find(u); if (a === b) continue
        const w = nodes++
        parent[top[a]] = w; parent[top[b]] = w; area[w] = area[top[a]] + area[top[b]]; level[w] = lo[v]
        set[b] = a; top[a] = w
      }
    }
    // 2^k-th ancestors, k < K (K: enough for the deepest node)
    let K = 1; { const depth = new Int32Array(nodes); let deepest = 0
      for (let n = nodes - 1; n >= 0; n--) { depth[n] = parent[n] < 0 ? 0 : depth[parent[n]] + 1; if (depth[n] > deepest) deepest = depth[n] }
      while ((1 << K) <= deepest) K++ }
    const up = [parent.subarray(0, nodes)]
    for (let k = 1; k < K; k++) { const prev = up[k - 1], next = new Int32Array(nodes); for (let n = 0; n < nodes; n++) next[n] = prev[n] < 0 ? -1 : prev[prev[n]]; up.push(next) }
    const index = new Map(); for (let i = 0; i < NL; i++) index.set(this.id[i], i)
    return this.#tree = {lo, level, area, parent, up, index}
  }

  /**
   * The lowest level v such that the connected region {s <= v} holding (x, y) has an area of at least `area`
   * (the extent's units squared): how fine the value gets in a region too small to matter below it. A region is
   * made of whole leaves, a leaf joining at the lowest control of its patch (a bound: it counts a leaf's whole
   * triangle from there). If the whole connected domain is smaller than `area`, the highest level it joins at.
   * null where the surface has no value at (x, y). The same answer for the same point whatever the caller's tile
   * or zoom; a lookup in a merge tree built on first use.
   */
  sublevelFloor(x, y, area) {
    const E = this.extent
    if (!(x >= E[0] && x <= E[2] && y >= E[1] && y <= E[3])) return null
    const T = this.#tree ?? this.#build(), leaf = T.index.get(this.locate(x, y))
    if (leaf === undefined || T.lo[leaf] === Infinity) return null
    let n = leaf
    if (T.area[n] >= area) return T.level[n]
    // the highest ancestor still below `area` (areas grow up the tree), then its parent
    for (let k = T.up.length - 1; k >= 0; k--) { const p = T.up[k][n]; if (p >= 0 && T.area[p] < area) n = p }
    const p = T.parent[n]
    return p < 0 ? T.level[n] : T.level[p]
  }
}
