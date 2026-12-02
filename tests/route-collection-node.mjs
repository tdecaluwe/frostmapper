import assert from 'node:assert/strict'
import test from 'node:test'
import {RouteCollection, normalizeRoute, serializeRoute, reversedRoute, routeSummary, routesGPX, routeKey, legWeights, insertWaypoint, removeWaypoint} from '../src/map/planner/routes.js'

const weights = {elevation: 4, track: .9, terrain: .8, traverse: false}
const computed = () => ({
 id: 'a', name: 'Alpha', points: [[7, 62], [7.01, 62], [7.02, 62.01]], weights,
 paths: [[[7, 62], [7.005, 62], [7.01, 62]], [[7.01, 62], [7.02, 62.01]]],
 heights: [[100, 110, 120], [120, 100]], failed: [false, true],
})

test('saved routes keep their result only for the same waypoints and weights', () => {
 const route = normalizeRoute(computed())
 assert.equal(route.computedFor, routeKey(route))
 assert.equal(serializeRoute(route).paths, undefined, 'failed legs are computed again')
 route.failed = [false, false]
 const saved = serializeRoute(route)
 assert.deepEqual(saved.paths, computed().paths)
 route.points = route.points.slice(1)
 assert.equal(serializeRoute(route).paths, undefined)
 assert.equal(normalizeRoute({...computed(), paths: [[[7, 62]]]}).paths, null)
})

test('defaults fill missing names, styles and visibility', () => {
 const route = normalizeRoute({points: [[1, 2], ['x', 3]], style: {color: 'red', width: 99, dash: 'wavy'}}, 2)
 assert.equal(route.name, 'Route 3')
 assert.deepEqual(route.points, [[1, 2]])
 assert.match(route.style.color, /^#[0-9a-f]{6}$/i)
 assert.equal(route.style.width, 3)
 assert.equal(route.style.dash, 'solid')
 assert.equal(route.visible, true)
})

test('reversing flips waypoints, paths, heights and failed legs', () => {
 const route = normalizeRoute(computed())
 const reversed = reversedRoute(route)
 assert.deepEqual(reversed.points, [[7.02, 62.01], [7.01, 62], [7, 62]])
 assert.deepEqual(reversed.paths[0], [[7.02, 62.01], [7.01, 62]])
 assert.deepEqual(reversed.heights, [[100, 120], [120, 110, 100]])
 assert.deepEqual(reversed.failed, [true, false])
 assert.equal(reversed.computedFor, routeKey(reversed))
 assert.deepEqual(reversedRoute(reversed).paths, route.paths)
})

test('collection edits: add, rename, style, duplicate, reverse, remove', () => {
 const routes = new RouteCollection([computed()])
 const changes = []
 routes.subscribe(change => changes.push([change.type, change.id]))
 const added = routes.add({points: []})
 assert.equal(added.name, 'Route 2')
 assert.notEqual(added.style.color, routes.get('a').style.color)
 routes.rename('a', '  Day 1 ')
 assert.equal(routes.get('a').name, 'Day 1')
 assert.equal(routes.rename('a', '   '), null)
 routes.setStyle('a', {width: 6, dash: 'dotted'})
 assert.deepEqual([routes.get('a').style.width, routes.get('a').style.dash], [6, 'dotted'])
 routes.setStyle('a', {width: 5})
 assert.equal(routes.get('a').style.width, 3)
 const copy = routes.duplicate('a')
 assert.equal(copy.name, 'Day 1 (copy)')
 assert.equal(routes.list()[1], copy)
 assert.deepEqual(copy.paths, routes.get('a').paths)
 assert.notEqual(copy.points, routes.get('a').points)
 routes.reverse(copy.id)
 assert.deepEqual(copy.points[0], [7.02, 62.01])
 assert.deepEqual(routes.get('a').points[0], [7, 62])
 assert.equal(routes.duplicate('a').name, 'Day 1 (copy) (2)')
 routes.remove(added.id)
 assert.equal(routes.get(added.id), undefined)
 assert.deepEqual(changes.map(([type]) => type), ['add', 'update', 'update', 'update', 'add', 'geometry', 'add', 'remove'])
 assert.equal(routes.toJSON().length, 3)
})

test('groups keep collection order', () => {
 const routes = new RouteCollection([{id: 'x', group: 'Trek'}, {id: 'y'}, {id: 'z', group: 'Trek'}])
 assert.deepEqual([...routes.groups()].map(([group, list]) => [group, list.map(r => r.id)]), [['Trek', ['x', 'z']], [null, ['y']]])
})

test('summary: distance, ascent with a 3 m threshold, profile and GPX', () => {
 const route = normalizeRoute({...computed(), heights: [[100, 101, 120], [120, 100]]})
 const summary = routeSummary(route)
 assert.equal(summary.track.length, 4)
 assert.ok(Math.abs(summary.distance - 1750.4) < 1, summary.distance)
 assert.equal(summary.ascent, 20)
 assert.equal(summary.descent, 20)
 assert.deepEqual(summary.profile.elevation_m, [100, 101, 120, 100])
 assert.equal(routeSummary(normalizeRoute({...computed(), heights: undefined})).profile, null)
 const gpx = routesGPX([{...route, name: 'A & B'}])
 assert.match(gpx, /<name>A &amp; B<\/name><trkseg>/)
 assert.equal(gpx.match(/<trkpt/g).length, 4)
 assert.equal(gpx.match(/<rtept/g).length, 3)
})

const direct = {elevation: 0, track: 0, terrain: 0, traverse: false}
const PRESET_HIKING = {elevation: 4, track: .7, terrain: .76, traverse: false}
test('added waypoints give their new segments the active costs', () => {
 const own = {weights: direct, preset: 'direct'}, active = {weights: PRESET_HIKING, preset: 'hiking'}
 const route = normalizeRoute({points: [[0, 0], [1, 0], [2, 0], [3, 0]], weights, legCosts: [null, own, null]})
 assert.deepEqual(legWeights(route), [weights, direct, weights])
 // Inserted into a segment: both halves; at either end: the new segment.
 assert.deepEqual(insertWaypoint(route, 2, [1.5, 0], active).legCosts, [null, active, active, null])
 assert.deepEqual(insertWaypoint(route, 4, [4, 0], active).legCosts, [null, own, null, active])
 assert.deepEqual(insertWaypoint(route, 0, [-1, 0], active).legCosts, [active, null, own, null])
 assert.deepEqual(insertWaypoint({points: [], legCosts: []}, 0, [0, 0], active).legCosts, [])
 assert.deepEqual(insertWaypoint({points: [[0, 0]], legCosts: []}, 1, [1, 0], active).legCosts, [active])
 // Joining segments keeps the first's costs, or else the second's.
 assert.deepEqual(removeWaypoint(route, 1).legCosts, [own, null])
 assert.deepEqual(removeWaypoint(route, 2).legCosts, [null, own])
 assert.deepEqual(removeWaypoint(route, 0).legCosts, [own, null])
 assert.deepEqual(removeWaypoint(route, 3).legCosts, [null, own])
 // Reversed, saved and restored with the route; part of the result's key.
 assert.deepEqual(reversedRoute(route).legCosts, [null, own, null])
 const moved = normalizeRoute({...route, legCosts: [own, null, null]})
 assert.notEqual(routeKey(moved), routeKey(route))
 assert.deepEqual(normalizeRoute(serializeRoute(route)).legCosts, [null, own, null])
 assert.equal(serializeRoute(normalizeRoute({points: route.points, weights})).legCosts, undefined)
 // A segment with the route's costs written out has the same key.
 assert.equal(routeKey({...route, legCosts: [{weights, preset: null}, own, {weights, preset: null}]}), routeKey(route))
 const routes = new RouteCollection([route])
 assert.deepEqual(routes.duplicate(route.id).legCosts, [null, own, null])
})
