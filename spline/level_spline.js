// A TriangularSpline that also answers where its value is low and how large that low region is, without saying
// anything about what the value means (a renderer reads it as a zoom, but the surface knows only values and areas).
import {TriangularSpline} from './triangular_spline.js'

const MEMOS = 8

export class LevelSpline extends TriangularSpline {
  #levels = null // per leaf index: the lowest control of its patch(es) (Infinity: no patch) and its triangle's area
  #memos = new Map() // area -> Float64Array per leaf: the answered levels (NaN: not yet)
  #mark = null; #stamp = 0; #heap = {k: [], v: []}; #taken = [] // leaves taken by the last flood, each with the running level

  #prepare() {
    if (this.#levels) return this.#levels
    const NL = this.leafCount, lo = new Float64Array(NL).fill(Infinity), area = new Float64Array(NL), c = new Float64Array(6), ct = this.ct
    for (let i = 0; i < NL; i++) {
      const {first, pieces} = this.leafEntries(i)
      if (first < 0) continue
      for (let e = first; e < first + Math.max(1, pieces); e++) for (let k = 10 * e; k < 10 * e + 10; k++) if (ct[k] < lo[i]) lo[i] = ct[k]
      this.leafCorners(i, c); area[i] = Math.abs((c[2] - c[0]) * (c[5] - c[1]) - (c[4] - c[0]) * (c[3] - c[1])) / 2
    }
    const index = new Map(); for (let i = 0; i < NL; i++) index.set(this.id[i], i)
    this.#mark = new Int32Array(NL)
    return this.#levels = {lo, area, index}
  }

  /**
   * The lowest level v such that the connected region {s <= v} holding (x, y) has an area of at least `area`
   * (the extent's units squared): how fine the value gets in a region too small to matter below it. A region is
   * made of whole leaves, a leaf joining at the lowest control of its patch (a bound: it counts a leaf's whole
   * triangle from there). If the whole connected domain is smaller than `area`, the highest level it joins at.
   * null where the surface has no value at (x, y). The same answer for the same point whatever the caller's tile
   * or zoom; answers are kept per leaf and `area` (the last few areas), a flood settling every leaf it passes that it can.
   */
  sublevelFloor(x, y, area) {
    const E = this.extent
    if (!(x >= E[0] && x <= E[2] && y >= E[1] && y <= E[3])) return null
    const {lo, area: leafArea, index} = this.#prepare(), seed = index.get(this.locate(x, y))
    if (seed === undefined || lo[seed] === Infinity) return null
    let memo = this.#memos.get(area)
    if (memo) { this.#memos.delete(area); this.#memos.set(area, memo) }
    else { memo = new Float64Array(this.leafCount).fill(NaN); this.#memos.set(area, memo); if (this.#memos.size > MEMOS) this.#memos.delete(this.#memos.keys().next().value) }
    if (memo[seed] === memo[seed]) return memo[seed]
    // flood from the seed, always taking the lowest neighbour next: when the total first reaches `area`, nothing
    // reachable below the level just taken is left out. Every leaf taken before the running level reached its final
    // value L joined the seed's region below L, where it is too small and at L it is not: its answer is L too (all
    // of them, if the whole connected domain stays below `area`), so one flood settles them all.
    const nb = this.nb, mark = this.#mark, stamp = ++this.#stamp, {k: hk, v: hv} = this.#heap, taken = this.#taken
    hk.length = hv.length = taken.length = 0
    let total = leafArea[seed], level = lo[seed]; mark[seed] = stamp
    const push = (key, v) => { let i = hk.length; hk.push(key); hv.push(v); while (i) { const p = (i - 1) >> 1; if (hk[p] <= key) break; hk[i] = hk[p]; hv[i] = hv[p]; i = p } hk[i] = key; hv[i] = v }
    const pop = () => { const key = hk[0], v = hv[0], lk = hk.pop(), lv = hv.pop(), m = hk.length
      if (m) { let i = 0; for (;;) { let c = 2 * i + 1; if (c >= m) break; if (c + 1 < m && hk[c + 1] < hk[c]) c++; if (hk[c] >= lk) break; hk[i] = hk[c]; hv[i] = hv[c]; i = c } hk[i] = lk; hv[i] = lv }
      return v }
    const add = t => { for (let e = 0; e < 3; e++) { const n = nb[3 * t + e]; if (n >= 0 && mark[n] !== stamp && lo[n] !== Infinity) { mark[n] = stamp; push(lo[n], n) } } }
    add(seed)
    while (total < area && hk.length) { const t = pop(); if (lo[t] > level) level = lo[t]; taken.push(t, level); total += leafArea[t]; add(t) }
    const whole = total < area
    for (let i = 0; i < taken.length; i += 2) if (whole || taken[i + 1] < level) memo[taken[i]] = level
    return memo[seed] = level
  }
}
