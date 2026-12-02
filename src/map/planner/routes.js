// The planner's routes as plain data, independent of the map: each route has
// waypoints, cost weights (the route's, and optionally its own per segment in
// `legCosts`), a style, and the result last computed for them (paths, heights
// and failed legs per leg, valid while `computedFor` matches).
// RouteCollection holds them in order and reports every change.
import {groundDistance} from './routing.js?v=terrain-routing-v2'

export const ROUTE_COLORS = ['#673ab7', '#b02a37', '#165dce', '#087b53', '#b05b00', '#ab286f', '#1f8a9e', '#6b7a1f']
export const DASHES = {solid: undefined, dashed: [8, 6], dotted: [1, 5]}
export const WIDTHS = [2, 3, 4, 6]

const round = value => Math.round(value * 1e6) / 1e6
const copyPoints = points => points.map(point => [point[0], point[1]])
const copyCost = cost => cost && typeof cost === 'object' && cost.weights && typeof cost.weights === 'object'
 ? {weights: {...cost.weights}, preset: typeof cost.preset === 'string' ? cost.preset : null} : null

/** Per leg: its own costs ({weights, preset}) or null for the route's. */
export function legCosts(route) {
 return Array.from({length: Math.max(0, route.points.length - 1)}, (_, i) => route.legCosts?.[i] ?? null)
}
/** The weights each leg is computed with. */
export function legWeights(route) {
 return legCosts(route).map(cost => cost?.weights ?? route.weights)
}
/** Identifies a computed result: the waypoints and each leg's weights. */
export const routeKey = route => JSON.stringify([route.points, legWeights(route)])
export const hasLegCosts = route => legCosts(route).some(Boolean)

/** Waypoint edits that keep segment costs with their segments: an inserted
 * waypoint splits its segment (both halves keep its costs); removing one
 * joins two segments, keeping the first's costs (or else the second's);
 * a waypoint added at the end starts a segment with the route's costs. */
export function insertWaypoint(route, index, point) {
 const points = route.points.slice(), costs = legCosts(route)
 points.splice(index, 0, point)
 if (index > 0 && index < route.points.length) costs.splice(index - 1, 0, costs[index - 1])
 else if (index === 0 && route.points.length) costs.unshift(null)
 else if (route.points.length) costs.push(null)
 return {points, legCosts: costs}
}
export function removeWaypoint(route, index) {
 const points = route.points.filter((_, i) => i !== index), costs = legCosts(route)
 if (index === 0) costs.shift()
 else if (index === route.points.length - 1) costs.pop()
 else costs.splice(index - 1, 2, costs[index - 1] ?? costs[index])
 return {points, legCosts: costs}
}

let counter = 0
export function newRouteId() {
 return `route-${Date.now().toString(36)}-${(counter++).toString(36)}`
}

/** A route from saved or seed data, with defaults for missing fields. */
export function normalizeRoute(data, index = 0) {
 const points = Array.isArray(data.points) ? data.points.filter(p => Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite)).map(([lon, lat]) => [lon, lat]) : []
 const style = data.style || {}
 const route = {
  id: typeof data.id === 'string' && data.id ? data.id : newRouteId(),
  name: typeof data.name === 'string' && data.name.trim() ? data.name.trim() : `Route ${index + 1}`,
  group: typeof data.group === 'string' && data.group ? data.group : null,
  points,
  weights: data.weights && typeof data.weights === 'object' ? {...data.weights} : null,
  preset: typeof data.preset === 'string' ? data.preset : null,
  legCosts: Array.from({length: Math.max(0, points.length - 1)}, (_, i) => copyCost(data.legCosts?.[i])),
  style: {
   color: /^#[0-9a-f]{6}$/i.test(style.color) ? style.color : ROUTE_COLORS[index % ROUTE_COLORS.length],
   width: WIDTHS.includes(style.width) ? style.width : 3,
   dash: style.dash in DASHES ? style.dash : 'solid',
  },
  visible: data.visible !== false,
  paths: null, heights: null, failed: null, computedFor: null,
 }
 if (Array.isArray(data.paths) && data.paths.length === Math.max(0, points.length - 1)) {
  route.paths = data.paths.map(copyPoints)
  route.heights = Array.isArray(data.heights) && data.heights.length === data.paths.length
   ? data.heights.map((list, i) => Array.isArray(list) && list.length === data.paths[i].length ? list.slice() : data.paths[i].map(() => null))
   : data.paths.map(path => path.map(() => null))
  route.failed = Array.isArray(data.failed) ? data.paths.map((_, i) => Boolean(data.failed[i])) : data.paths.map(() => false)
  route.computedFor = route.weights ? routeKey(route) : null
 }
 return route
}

/** Plain data for storage: coordinates rounded to about 0.1 m. A result
 * with failed legs is not kept, so it is computed again next time. */
export function serializeRoute(route, {results = true, failed = false} = {}) {
 const data = {
  id: route.id, name: route.name, group: route.group, points: route.points.map(p => p.map(round)),
  weights: route.weights, preset: route.preset, style: {...route.style}, visible: route.visible,
 }
 if (hasLegCosts(route)) data.legCosts = legCosts(route).map(copyCost)
 if (results && route.paths && (failed || !route.failed?.some(Boolean)) && route.computedFor === routeKey(route)) {
  data.paths = route.paths.map(path => path.map(p => p.map(round)))
  data.heights = route.heights
  data.failed = route.failed
 }
 return data
}

/** The same route in the opposite direction, including its computed result. */
export function reversedRoute(route) {
 const flip = list => list.slice().reverse()
 const next = {...route, points: flip(route.points).map(p => p.slice())}
 if (route.paths) {
  next.paths = flip(route.paths).map(flip)
  next.heights = route.heights ? flip(route.heights).map(flip) : null
  next.failed = route.failed ? flip(route.failed) : null
  next.computedFor = null
 }
 next.legCosts = flip(legCosts(route))
 if (route.paths && route.computedFor === routeKey(route)) next.computedFor = routeKey(next)
 return next
}

/** The drawn track as one line: [lon, lat, height|null] per point. */
export function routeTrack(route) {
 const track = []
 route.paths?.forEach((path, leg) => path.forEach((point, i) => {
  if (leg && !i) return
  track.push([point[0], point[1], route.heights?.[leg]?.[i] ?? null])
 }))
 return track
}

/** Distance, ascent and descent (3 m reversal threshold), and the profile. */
export function routeSummary(route) {
 const track = routeTrack(route)
 const distance = [0]
 for (let i = 1; i < track.length; i++) distance.push(distance[i - 1] + groundDistance(track[i - 1], track[i]))
 const known = track.map((p, i) => [distance[i], p[2]]).filter(([, h]) => Number.isFinite(h))
 let ascent = 0, descent = 0
 if (known.length) {
  let reference = known[0][1], direction = 0
  for (const [, h] of known) {
   if (direction >= 0 && h > reference) { ascent += h - reference; reference = h; direction = 1 }
   else if (direction <= 0 && h < reference) { descent += reference - h; reference = h; direction = -1 }
   else if (Math.abs(h - reference) >= 3) {
    if (h > reference) ascent += h - reference; else descent += reference - h
    direction = h > reference ? 1 : -1; reference = h
   }
  }
 }
 const complete = known.length > 1 && known.length >= track.length * 0.9
 return {
  distance: distance.at(-1) || 0, ascent, descent, track, cumulative: distance,
  profile: complete ? {distance_m: known.map(([d]) => d), elevation_m: known.map(([, h]) => h)} : null,
  minimum: known.length ? Math.min(...known.map(([, h]) => h)) : null,
  maximum: known.length ? Math.max(...known.map(([, h]) => h)) : null,
 }
}

const escapeXML = value => String(value).replace(/[<>&"']/g, c => ({'<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;'}[c]))
export function routesGPX(routes) {
 const tracks = routes.map(route => {
  const points = routeTrack(route).map(([lon, lat, h]) => `<trkpt lat="${round(lat)}" lon="${round(lon)}">${Number.isFinite(h) ? `<ele>${h}</ele>` : ''}</trkpt>`).join('')
  const waypoints = route.points.map(([lon, lat], i) => `<rtept lat="${round(lat)}" lon="${round(lon)}"><name>${i + 1}</name></rtept>`).join('')
  return {track: `<trk><name>${escapeXML(route.name)}</name><trkseg>${points}</trkseg></trk>`, route: `<rte><name>${escapeXML(route.name)} · waypoints</name>${waypoints}</rte>`}
 })
 return `<?xml version="1.0" encoding="UTF-8"?><gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="Frostmapper">${tracks.map(t => t.route).join('')}${tracks.map(t => t.track).join('')}</gpx>`
}

export class RouteCollection {
 constructor(routes = []) {
  this.routes = routes.map(normalizeRoute)
  this.listeners = new Set()
 }
 /** listener(change): change = {type, id, route?}. Returns an unsubscribe function. */
 subscribe(listener) {
  this.listeners.add(listener)
  return () => this.listeners.delete(listener)
 }
 emit(type, id) {
  const change = {type, id, route: this.get(id)}
  for (const listener of this.listeners) listener(change)
 }
 get(id) { return this.routes.find(route => route.id === id) }
 list() { return this.routes }
 groups() {
  const groups = new Map()
  for (const route of this.routes) {
   if (!groups.has(route.group)) groups.set(route.group, [])
   groups.get(route.group).push(route)
  }
  return groups
 }
 nextColor() {
  const used = new Map(ROUTE_COLORS.map(color => [color, 0]))
  for (const route of this.routes) if (used.has(route.style.color)) used.set(route.style.color, used.get(route.style.color) + 1)
  return [...used].sort((a, b) => a[1] - b[1])[0][0]
 }
 uniqueName(base) {
  const names = new Set(this.routes.map(route => route.name))
  if (!names.has(base)) return base
  for (let n = 2; ; n++) if (!names.has(`${base} (${n})`)) return `${base} (${n})`
 }
 add(data, {after = null} = {}) {
  const route = normalizeRoute({style: {color: this.nextColor()}, name: this.uniqueName(`Route ${this.routes.length + 1}`), ...data}, this.routes.length)
  if (this.get(route.id)) route.id = newRouteId()
  const index = after ? this.routes.findIndex(r => r.id === after) : -1
  if (index >= 0) this.routes.splice(index + 1, 0, route)
  else this.routes.push(route)
  this.emit('add', route.id)
  return route
 }
 remove(id) {
  const index = this.routes.findIndex(route => route.id === id)
  if (index < 0) return null
  const [route] = this.routes.splice(index, 1)
  this.emit('remove', id)
  return route
 }
 /** Replaces fields; a change of points or weights keeps the old result
  * until a new one is stored with setResult. */
 update(id, changes) {
  const route = this.get(id)
  if (!route) return null
  Object.assign(route, changes)
  this.emit(changes.points || changes.weights || changes.legCosts ? 'geometry' : 'update', id)
  return route
 }
 rename(id, name) {
  name = String(name).trim()
  return name ? this.update(id, {name}) : null
 }
 setStyle(id, style) {
  const route = this.get(id)
  return route ? this.update(id, {style: normalizeRoute({style: {...route.style, ...style}}).style}) : null
 }
 setVisible(id, visible) { return this.update(id, {visible}) }
 setResult(id, {paths, heights, failed, computedFor}) {
  const route = this.get(id)
  if (!route) return null
  Object.assign(route, {paths, heights, failed, computedFor})
  this.emit('result', id)
  return route
 }
 reverse(id) {
  const route = this.get(id)
  if (!route) return null
  Object.assign(route, reversedRoute(route))
  this.emit('geometry', id)
  return route
 }
 duplicate(id) {
  const route = this.get(id)
  if (!route) return null
  const copy = normalizeRoute({...serializeRoute(route, {failed: true}), id: newRouteId(), name: this.uniqueName(`${route.name} (copy)`), visible: true})
  return this.add(copy, {after: id})
 }
 toJSON(options) { return this.routes.map(route => serializeRoute(route, options)) }
}
