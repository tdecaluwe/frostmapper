// PROTOTYPE stress test: BezierSurface over synthetic fields (smooth, bumps,
// tiny feature, singularities, holes, throws, periodic, noisy, jumps, steep,
// cracks, all-null, Infinity, an erratic disc, oscillations, a kink, a
// spike, a singular point at a fine tolerance). For each field and tolerance: build time,
// evaluations, passes, unresolved leaves (of them noise-limited: their count
// and area, in resolution units², apart), and error against the true field at
// 20,000 seeded random points (max, 99.9 %, over tolerance, lost, spurious,
// and the distance of lost/spurious points to the domain boundary as a
// fraction of the extent).
// Each case runs in a child process (killed after TIMEOUT ms, default 60 s).
// env: FIELD (name, or comma-separated names), TOL (comma-separated
// tolerances), BEZIER_MODULE, POINTS (default 20000), TIMEOUT (ms), HEAP (MB).
// osc (minutes) runs only when FIELD names it.
// Run: node tests/prototypes/bezier_surface_stress.mjs
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
// BEZIER_MODULE: an alternative module path (absolute) exporting BezierSurface.
const {BezierSurface} = await import(process.env.BEZIER_MODULE ?? '../../core/bezier_surface.js')

const smooth = ([x, y]) => Math.sin(3 * x) * Math.cos(2 * y) + x * y
const gauss = (x, y, cx, cy, r, h) => h * Math.exp(-((x - cx) ** 2 + (y - cy) ** 2) / (r * r))
const unit = [0, 0, 1, 1]
const pointDistance = (cx, cy) => ([x, y]) => Math.hypot(x - cx, y - cy)

// name → {extent, periodicX, at (as given to the surface), truth (defaults
// to at; NaN/null/throw = undefined), boundary (distance to the true domain
// boundary, in field units), note}
const FIELDS = {
  smooth: {at: smooth},
  bumps: {at: ([x, y]) => 2 * x - y + gauss(x, y, .3, .4, .08, 1.5) + gauss(x, y, .7, .6, .05, -1.2) + gauss(x, y, .52, .21, .02, .6)},
  tiny: {at: ([x, y]) => x + gauss(x, y, .61, .37, .004, 1), note: 'feature r .004 may be missed'},
  logsing: {extent: [-1, -1, 1, 1], at: ([x, y]) => 2 * Math.log2(Math.hypot(x - .1, y + .2) + 1e-9), boundary: pointDistance(.1, -.2)},
  gridsing: {at: ([x, y]) => Math.log2(Math.hypot(x - .5, y - .5)), boundary: pointDistance(.5, .5)},
  holes: {
    at: ([x, y]) => Math.hypot(x - .5, y - .5) < .15 || x + y > 1.7 ? NaN : 3 * x + Math.sin(9 * y),
    boundary: ([x, y]) => Math.min(Math.abs(Math.hypot(x - .5, y - .5) - .15), Math.abs(x + y - 1.7) / Math.SQRT2),
  },
  throws: {
    at: ([x, y]) => { if (x > .8 && y > .8) throw Error('outside'); return 4 * y + x * x },
    boundary: ([x, y]) => x > .8 && y > .8 ? Math.min(x - .8, y - .8) : Math.hypot(Math.max(0, .8 - x), Math.max(0, .8 - y)),
  },
  periodic: {extent: [-180, -80, 180, 80], periodicX: true, at: ([x, y]) => Math.sin(x * Math.PI / 90) * 1.5 + y / 40},
  noisy7: {at: p => smooth(p) + (Math.random() * 2 - 1) * 1e-7, truth: smooth, note: 'uniform noise 1e-7'},
  noisy4: {at: p => smooth(p) + (Math.random() * 2 - 1) * 1e-4, truth: smooth, note: 'uniform noise 1e-4'},
  jump: {at: ([x, y]) => x + (y > .5 + .1 * Math.sin(6 * x) ? 1 : 0), note: 'discontinuous'},
  steep: {at: ([x]) => 50 * Math.tanh((x - .5) * 200)},
  crack: {at: ([x, y]) => Math.abs(x - .5) < 1e-4 ? null : smooth([x, y]), boundary: ([x]) => Math.abs(Math.abs(x - .5) - 1e-4), note: 'null stripe 2e-4 wide'},
  allnull: {at: () => null, boundary: () => 0, note: 'all null'},
  erratic: {
    at: ([x, y]) => smooth([x, y]) + (Math.hypot(x - .4, y - .6) < .05 ? 10 * Math.sin(1e7 * x * y) : 0),
    truth: ([x, y]) => Math.hypot(x - .4, y - .6) < .05 ? NaN : smooth([x, y]),
    boundary: ([x, y]) => Math.abs(Math.hypot(x - .4, y - .6) - .05),
    note: 'erratic disc r .05 (amplitude 10)',
  },
  // Resolvable oscillations (2-D), refined to depth 9–10, not stalled.
  osc: {at: ([x, y]) => 3 * Math.sin(600 * x + 400 * y * y), note: 'resolvable oscillation', tolerances: [.01], heap: 3000, timeout: 900000, slow: true},
  osc2: {at: ([x, y]) => Math.sin(200 * x) * Math.sin(150 * y)},
  kink: {at: ([x, y]) => smooth([x, y]) + .5 * Math.abs(x - .5), note: 'C0 kink .5 along x=.5'},
  spike: {at: ([x, y]) => smooth([x, y]) + (Math.abs(x - .5) < 5e-6 ? .0013 : 0), note: '+.0013 strip 1e-5 wide at x=.5'},
  lowsing: {extent: [-1, -1, 1, 1], at: ([x, y]) => 2 * Math.log2(Math.hypot(x - .1, y + .2) + 1e-9), boundary: pointDistance(.1, -.2), tolerances: [1e-4], note: 'logsing at 1e-4'},
  infinity: {at: ([x, y]) => x < .2 && y < .2 ? Infinity : smooth([x, y]), boundary: ([x, y]) => x < .2 && y < .2 ? Math.min(.2 - x, .2 - y) : Math.hypot(Math.max(0, x - .2), Math.max(0, y - .2)), note: 'Infinity for x,y<.2'},
}
const TOLERANCES = (process.env.TOL ?? '.01,.003,.001').split(',').map(Number)
const POINTS = +(process.env.POINTS ?? 20000)
const TIMEOUT = +(process.env.TIMEOUT ?? 60000)

// Mulberry32: seeded random points, identical for every case.
const random = seed => () => {
  seed = (seed + 0x6D2B79F5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const defined = (f, p) => {
  let v
  try { v = f(p) } catch { return null }
  return Number.isFinite(v) ? v : null
}

function runCase(name, tolerance) {
  const def = FIELDS[name], extent = def.extent ?? unit
  const field = {extent, periodicX: !!def.periodicX, at: def.at}
  const t0 = performance.now()
  const surface = BezierSurface.fromField(field, {tolerance})
  const ms = performance.now() - t0, s = surface.stats
  const truth = def.truth ?? def.at, rnd = random(12345), width = extent[2] - extent[0]
  const errors = []
  let over = 0, lost = 0, spurious = 0, maxError = 0, worstAt = null
  const lostDistance = [], spuriousDistance = []
  const t1 = performance.now()
  for (let i = 0; i < POINTS; i++) {
    const u = rnd(), v = rnd(), p = [extent[0] + u * width, extent[1] + v * (extent[3] - extent[1])]
    const a = surface.atNormalized(u, v), b = defined(truth, p)
    const sa = a === null || a === undefined ? null : a
    if (sa !== null && !Number.isFinite(sa)) { spurious++; continue }
    if (sa === null && b !== null) { lost++; if (def.boundary) lostDistance.push(def.boundary(p) / width) }
    else if (sa !== null && b === null) { spurious++; if (def.boundary) spuriousDistance.push(def.boundary(p) / width) }
    else if (sa !== null) {
      const e = Math.abs(sa - b)
      errors.push(e)
      if (e > tolerance) over++
      if (e > maxError) { maxError = e; worstAt = [+u.toFixed(5), +v.toFixed(5)] }
    }
  }
  const atMs = performance.now() - t1
  errors.sort((x, y) => x - y)
  const q = errors.length ? errors[Math.min(errors.length - 1, Math.floor(.999 * errors.length))] : 0
  const maxOf = a => a.length ? Math.max(...a) : null
  return {
    name, tolerance, ms: Math.round(ms), atMs: Math.round(atMs), evaluations: s.evaluations, byKind: s.byKind,
    passes: s.passes, rough: s.rough, unresolved: s.unresolved, unresolvedArea: s.unresolvedArea, noisy: s.noisy, noisyArea: s.noisyArea, maxDepth: s.maxDepth, nodes: s.nodes, patches: s.patches, cuts: s.cuts,
    noise: s.noise, stepRatio: s.stepRatio, noiseLimited: s.noiseLimited,
    compared: errors.length, max: maxError, p999: q, over, worstAt, lost, spurious,
    lostDistMax: maxOf(lostDistance), spuriousDistMax: maxOf(spuriousDistance),
  }
}

if (process.env.STRESS_CHILD) {
  const [name, tol] = process.env.STRESS_CHILD.split('|')
  try {
    console.log(JSON.stringify(runCase(name, +tol)))
  } catch (e) {
    console.log(JSON.stringify({name, tolerance: +tol, crash: `${e.name}: ${e.message}`}))
  }
} else {
  const names = process.env.FIELD ? process.env.FIELD.split(',') : Object.keys(FIELDS).filter(name => !FIELDS[name].slow)
  const self = fileURLToPath(import.meta.url), g = x => x === null || x === undefined ? '-' : x.toPrecision(2)
  console.log('field     tol    build_ms  evals  (vertex/grad/interior/boundary)  passes depth unres/rough noisy(area)    max      p99.9    over  lost spur  lostDist spurDist')
  for (const name of names) {
    if (!FIELDS[name]) { console.log(`unknown field ${name}`); continue }
    for (const tolerance of FIELDS[name].tolerances ?? TOLERANCES) {
      const t0 = performance.now()
      const out = spawnSync(process.execPath, [`--max-old-space-size=${process.env.HEAP ?? FIELDS[name].heap ?? 4096}`, self], {env: {...process.env, STRESS_CHILD: `${name}|${tolerance}`}, timeout: FIELDS[name].timeout ?? TIMEOUT, encoding: 'utf8'})
      const wall = Math.round(performance.now() - t0)
      const line = out.stdout?.trim().split('\n').pop()
      let r = null
      try { r = JSON.parse(line) } catch {}
      const head = `${name.padEnd(9)} ${String(tolerance).padEnd(6)}`
      if (out.error?.code === 'ETIMEDOUT' || out.signal) { console.log(`${head} TIMEOUT/KILLED after ${wall} ms (${out.signal ?? out.error?.code})`); continue }
      if (!r) { console.log(`${head} FAILED (exit ${out.status}): ${(out.stderr || '').trim().split('\n').slice(0, 4).join(' | ')}`); continue }
      if (r.crash) { console.log(`${head} CRASH: ${r.crash} (${wall} ms)`); continue }
      const k = r.byKind
      console.log(`${head} ${String(r.ms).padStart(8)} ${String(r.evaluations).padStart(7)} (${k.vertex}/${k.gradient}/${k.interior}/${k.boundary}) ${String(r.passes).padStart(4)} ${String(r.maxDepth).padStart(5)} ${String(r.unresolved).padStart(5)}/${String(r.rough ?? '-').padEnd(5)} ${`${r.noisy ?? '-'}(${g(r.noisyArea)})`.padEnd(14)} ${g(r.max).padEnd(8)} ${g(r.p999).padEnd(8)} ${String(r.over).padStart(4)} ${String(r.lost).padStart(5)} ${String(r.spurious).padStart(4)}  ${g(r.lostDistMax).padEnd(8)} ${g(r.spuriousDistMax)}${r.noiseLimited ? ' NOISE-LIMITED' : ''}${r.over ? ` worst@${r.worstAt}` : ''}${FIELDS[name].note ? `  [${FIELDS[name].note}]` : ''}`)
    }
  }
}
