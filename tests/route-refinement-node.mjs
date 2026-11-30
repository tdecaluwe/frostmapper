import assert from 'node:assert/strict'
import test from 'node:test'
import {PRESETS} from '../src/map/planner/cost.js'
import {refineLeg} from '../src/map/planner/refine-leg.js'

const start = [0, 0], corner = [.001, .0005], end = [.002, 0]
const path = [start, corner, end]
const corridor = {nodes: path, columns: 3, rows: 1, start: 0, end: 2}
const field = sample => ({heights: [0, 0, 0], traceSpacing: 3, sample})

test('refinement straightens a flat route without moving its waypoints', () => {
 const flat = field(() => ({height: 0, grade: 0}))
 assert.deepEqual(refineLeg(path, flat, corridor, PRESETS.hiking), [start, end])
 assert.deepEqual(refineLeg(path, flat, corridor, PRESETS.traverse), [start, end])
})

test('refinement retains the detour around a steep band between grid samples', () => {
 const steep = field(([lon, lat]) => ({
  height: 0,
  grade: Math.abs(lon - .001) < .0002 && Math.abs(lat) < .0002 ? 100 : 0,
 }))
 assert.deepEqual(refineLeg(path, steep, corridor, PRESETS.crosscountry), path)
})

test('refinement rejects a shortcut across missing elevation data', () => {
 const missing = field(([lon, lat]) =>
  Math.abs(lon - .001) < .0002 && Math.abs(lat) < .0002 ? null : {height: 0, grade: 0})
 assert.deepEqual(refineLeg(path, missing, corridor, PRESETS.hiking), path)
})
