// node log.mjs MODULE FIELD TOL OUT: build with a logging field; write sample points (x y per line).
import {writeFileSync} from 'fs'
import {FIELDS} from '/tmp/claude-0/-home-user-frostmapper/8d2baaca-d916-52f9-89cf-ab3006b75ebd/scratchpad/aniso3/fields.mjs'
const [mod, f, t, out] = process.argv.slice(2)
const {BezierSurface} = await import(mod)
const def = FIELDS[f], pts = []
const s = BezierSurface.fromField({extent: def.extent ?? [0, 0, 1, 1], periodicX: !!def.periodicX, at: p => { pts.push(p[0], p[1]); return def.at(p) }}, {tolerance: +t})
writeFileSync(out, Float64Array.from(pts))
console.log(JSON.stringify({evaluations: s.stats.evaluations, logged: pts.length / 2, leaves: s.stats.leaves}))
