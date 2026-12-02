import Feature from 'ol/Feature.js'
import LineString from 'ol/geom/LineString.js'
import Point from 'ol/geom/Point.js'
import Overlay from 'ol/Overlay.js'
import Translate from 'ol/interaction/Translate.js'
import {primaryAction} from 'ol/events/condition.js'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import Style from 'ol/style/Style.js'
import CircleStyle from 'ol/style/Circle.js'
import Fill from 'ol/style/Fill.js'
import Stroke from 'ol/style/Stroke.js'
import {boundingExtent} from 'ol/extent.js'
import {fromLonLat, toLonLat, transformExtent} from 'ol/proj.js'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import {registerMapInspection} from '../controls/map-inspection.js?v=seasonal-inspect-v1'
import {persist, savedState} from '../state/persisted.js?v=app-state-v1'
import {createMapView} from '../projections/view.js?v=viewport-model'
import {RouteDetailsPanel} from '../layers/route-details.js?v=route-collection-v1'
import {directLeg, groundDistance} from './routing.js?v=terrain-routing-v2'
import {RouteCollection, DASHES, routeKey, legCosts, legWeights, hasLegCosts, insertWaypoint, removeWaypoint, routeSummary, routesGPX, normalizeRoute} from './routes.js?v=route-collection-v2'
import {RouteList} from './route-list.js?v=route-collection-v2'
import {PRESETS, PRESET_LABELS, trackSensitivity, terrainSensitivity, doublingGrade, doublingAngle, isDirect} from './cost.js?v=route-collection-v1'
import {workerPool} from '../../workers/pool.js?v=responsive-v7'
import {elevationTiles} from '../terrain/elevation-level.js?v=responsive-v7'
import {registerStorageOwner} from '../storage/layers.js?v=tile-owners-v1'

// Route planning's storage: the elevation tiles its jobs use (owner
// 'routing'), listed in the storage overview.
let routingRegistered = false
function routingStorage() {
 const level = elevationTiles(workerPool())
 if (!routingRegistered) { routingRegistered = true; level.setPolicy('routing', {maximum: 400}); registerStorageOwner({id: 'routing', label: 'Route planning', levels: [level]}) }
}
const ROUTE_JOB = new URL('./route-job.js?v=route-collection-v2', import.meta.url).href
const SEED_URL = new URL('../../../data/ski-trek/planner-routes.json?v=route-collection-v1', import.meta.url).href
export const SEED_GROUP = 'Tafjord ski trek'

const PRESET_ICONS = [
 ['direct', 'M3 18 21 6M3 15v3h3m12-12h3v3'],
 ['traverse', 'm2 18 6-10 4 5 3-4 7 9M4 16h16'],
 ['hiking', 'M11 11V8l2-2 3 4h3m-8 1 3 3 1 6m-4-9-2 5-3 4m13-8v8M9 8l-2 1v4h3M14 4a1.5 1.5 0 1 0-3 0 1.5 1.5 0 0 0 3 0'],
 ['crosscountry', 'm12 7 3 4 4 1m-7-5-4 4m4-4-1 7 4 3m-4-3-4 3m-4 3 16-3 2-2M8 11l-2 7m13-6-1 4m-3-12a1.5 1.5 0 1 0-3 0 1.5 1.5 0 0 0 3 0'],
 ['skitour', 'M3 20 20 9M5 22 22 11M14 4a1.5 1.5 0 1 0-3 0 1.5 1.5 0 0 0 3 0M12 7l-3 4 3 2-1 4m1-10 3 3 3-1'],
]
const format = new Intl.NumberFormat(undefined, {maximumFractionDigits: 1})
const COST_CONTROLS = [
 ['elevation', 'Elevation change', 100, value => value ? `${value < 0.1 ? '<0.1' : format.format(value)} m per vertical m` : 'Off'],
 ['track', 'Track steepness', trackSensitivity(5), value => value ? `Doubles at ${format.format(doublingGrade(value))}%` : 'Off'],
 ['terrain', 'Terrain steepness', terrainSensitivity(5), value => value ? `Doubles at ${format.format(doublingAngle(value))}°` : 'Off'],
]
const metres = value => `${Math.round(value).toLocaleString()} m`
export const kilometres = value => `${(value / 1000).toFixed(value < 10000 ? 2 : 1)} km`

const rgba = (hex, alpha) => [1, 3, 5].map(n => parseInt(hex.slice(n, n + 2), 16)).concat(alpha)
const styleCache = new Map()
function lineStyle({color, width, dash}, {state = 'done', emphasis = false, selected = false} = {}) {
 const key = [color, width, dash, state, emphasis, selected].join('|')
 if (styleCache.has(key)) return styleCache.get(key)
 const own = DASHES[dash]
 // Pending and failed legs: a distinct dash, so a dashed route still shows them.
 const lineDash = state === 'done' ? own : own ? [2, 5] : [7, 5]
 const alpha = state === 'pending' ? .6 : 1
 const w = width + (emphasis ? 1.5 : 0)
 const style = [
  new Style({stroke: new Stroke({color: [255, 255, 255, alpha * .95], width: w + 3, lineDash: own && state === 'done' ? undefined : lineDash}), zIndex: emphasis ? 2 : 0}),
  new Style({stroke: new Stroke({color: rgba(color, alpha), width: w, lineDash, lineCap: own ? 'butt' : 'round'}), zIndex: emphasis ? 3 : 1}),
 ]
 // The segment whose costs are being set: a wide translucent band beneath.
 if (selected) style.unshift(new Style({stroke: new Stroke({color: rgba(color, .3), width: w + 14, lineCap: 'round'}), zIndex: emphasis ? 2 : 0}))
 styleCache.set(key, style)
 return style
}
function pinStyle(color, kind) {
 const key = `pin|${color}|${kind}`
 if (!styleCache.has(key)) styleCache.set(key, new Style({image: new CircleStyle({
  radius: kind === 'end' ? 8 : 6.5, fill: new Fill({color: kind === 'start' ? '#fff' : color}), stroke: new Stroke({color: kind === 'start' ? color : '#fff', width: kind === 'start' ? 3 : 2}),
 })}))
 return styleCache.get(key)
}
const endpointStyle = color => {
 const key = `end|${color}`
 if (!styleCache.has(key)) styleCache.set(key, new Style({image: new CircleStyle({radius: 3.5, fill: new Fill({color: '#fff'}), stroke: new Stroke({color, width: 2})}), zIndex: 4}))
 return styleCache.get(key)
}

function element(tag, text, className) {
 const node = document.createElement(tag)
 if (text) node.textContent = text
 if (className) node.className = className
 return node
}
function button(text, action) {
 const node = element('button', text)
 node.type = 'button'
 node.addEventListener('click', action)
 return node
}

export class RoutePlanner {
 constructor(map, {routeActionsTarget = document.body, setRouteEditing = () => {}} = {}) {
  this.routeActionsTarget = routeActionsTarget
  this.setRouteEditing = setRouteEditing
  this.map = map
  this.routes = new RouteCollection()
  this.history = new Map()
  this.jobs = new Map()
  this.preview = null
  this.activeId = null
  this.inspectedId = null
  this.editing = false
  this.defaultPreset = 'hiking'
  this.lineSource = new VectorSource({wrapX: false, attributions: 'Elevation data · Mapzen Terrain Tiles'})
  this.pointSource = new VectorSource({wrapX: false})
  this.lines = new VectorLayer({source: this.lineSource, zIndex: 60, properties: {name: 'routes'}})
  this.pins = new VectorLayer({source: this.pointSource, zIndex: 61})
  map.addLayer(this.lines)
  map.addLayer(this.pins)
  this.markerElement = element('div', null, 'route-profile-marker')
  this.marker = new Overlay({element: this.markerElement, positioning: 'center-center', stopEvent: false})
  map.addOverlay(this.marker)

  const translate = new Translate({layers: [this.pins], hitTolerance: 8, condition: primaryAction})
  translate.setActive(false)
  map.addInteraction(translate)
  this.translate = translate
  translate.on('translatestart', () => {
   this.dragging = true
   clearTimeout(this.timer)
  })
  translate.on('translating', event => {
   const route = this.active
   const feature = event.features.item(0)
   const coordinates = this.lonLat(feature.getGeometry().getCoordinates())
   if (!route || !coordinates) return
   const points = route.points.slice()
   points[feature.get('index')] = coordinates
   this.preview = {id: route.id, paths: this.directPaths(points)}
   this.drawLines()
  })
  translate.on('translateend', event => {
   this.dragging = false
   this.preview = null
   const route = this.active
   const feature = event.features.item(0)
   const index = feature.get('index'), coordinates = this.lonLat(feature.getGeometry().getCoordinates())
   if (!route || event.mapBrowserEvent.defaultPrevented || event.mapBrowserEvent.originalEvent.type === 'pointercancel' || !coordinates || groundDistance(route.points[index], coordinates) < 0.05) {
    this.redraw()
    return
   }
   const points = route.points.slice()
   points[index] = coordinates
   this.commit({points})
  })
  map.on('singleclick', event => {
   if (!this.editing) return
   this.editAt(event)
   return false
  })
  map.on('change:view', () => this.redraw())
  map.on('moveend', () => {
   const world = this.worldWidth()
   const center = map.getView().getCenter()?.[0]
   if (world && Number.isFinite(center) && Math.abs(center - this.drawCenter) > world / 2) this.redraw()
  })
  map.on('pointermove', event => {
   if (event.dragging || event.originalEvent.pointerType === 'touch' || this.editing) return
   this.pointer = event.pixel
   if (this.hoverFrame) return
   this.hoverFrame = requestAnimationFrame(() => {
    this.hoverFrame = null
    const hit = map.forEachFeatureAtPixel(this.pointer, f => Boolean(f.get('routeId')), {layerFilter: layer => layer === this.lines, hitTolerance: 6})
    map.getViewport().style.cursor = hit ? 'pointer' : ''
   })
  })

  this.panel = new RouteDetailsPanel({
   onChoose: id => this.inspect(id, this.hitIds),
   onClose: () => { this.inspectedId = null; this.marker.setPosition(undefined); this.revokeDownload(); this.drawLines() },
   onFit: id => this.fitRoute(id),
   onEdit: id => { this.panel.hide(); this.edit(id) },
   onDistance: distance => this.showDistance(distance),
  })
  registerMapInspection(map, {root: this.panel.root, close: () => this.panel.hide(), inspect: event => this.inspectAt(event)})

  this.controls()
  this.routes.subscribe(change => this.changed(change))
  this.load()
 }

 // ── Routes: loading, saving, computing ──

 load() {
  const saved = savedState('routes')
  this.save = persist('routes', {read: () => this.routes.toJSON()})
  if (Array.isArray(saved)) {
   saved.forEach((data, i) => this.routes.routes.push(normalizeRoute(data, i)))
   this.afterLoad()
  } else {
   this.seed().catch(error => console.warn('Ski trek routes unavailable:', error)).finally(() => this.afterLoad())
  }
 }
 afterLoad() {
  this.list.render()
  this.redraw()
  for (const route of this.routes.list()) this.ensureComputed(route)
 }
 async seedRoutes() {
  this.seedData ??= fetch(SEED_URL).then(response => {
   if (!response.ok) throw Error(`HTTP ${response.status}`)
   return response.json()
  })
  return (await this.seedData).routes
 }
 /** Adds the ski trek routes that are missing; on first start, with the
  * routes shown by the former ski trek layer still shown. */
 async seed({all = false} = {}) {
  const seeds = await this.seedRoutes()
  const legacy = all ? null : savedState('layer:ski-trek')
  for (const data of seeds) {
   if (this.routes.get(data.id)) continue
   const id = data.id.replace(/^ski-trek-/, '')
   const visible = !legacy ? data.visible : legacy.visible !== false && (!Array.isArray(legacy.routes) || legacy.routes.includes(id))
   this.routes.routes.push(normalizeRoute({...data, visible}, this.routes.routes.length))
  }
  this.save()
 }
 async restoreSeeds() {
  await this.seed({all: true})
  this.afterLoad()
 }
 async missingSeeds() {
  try { return (await this.seedRoutes()).filter(data => !this.routes.get(data.id)).length } catch { return 0 }
 }
 changed({type, id, route}) {
  this.save()
  if (type === 'remove') {
   this.jobs.get(id)?.job.cancel()
   this.jobs.delete(id)
   this.history.delete(id)
   if (this.activeId === id) this.setEditing(false)
   if (this.inspectedId === id) this.panel.hide()
  }
  if (type === 'geometry') this.ensureComputed(route, {interactive: id === this.activeId})
  if (type === 'update' && id === this.inspectedId) this.inspect(id, this.hitIds)
  if (type === 'result' && id === this.inspectedId) this.inspect(id, this.hitIds)
  if (type === 'result' && id === this.activeId) this.updateStatus()
  this.list.update(type, id)
  if (type === 'add' || type === 'remove' || type === 'update' || type === 'geometry' || type === 'result') this.redraw()
 }
 get active() {
  return this.activeId ? this.routes.get(this.activeId) : null
 }
 directPaths(points) {
  return points.slice(1).map((point, index) => directLeg(points[index], point).points)
 }
 isPending(route) {
  return this.jobs.has(route.id)
 }
 /** Starts a terrain job unless the stored result matches the waypoints and weights. */
 ensureComputed(route, {interactive = false} = {}) {
  if (!route) return
  route.weights ??= {...PRESETS[this.defaultPreset]}
  const key = routeKey(route), weights = legWeights(route)
  // Any job for earlier waypoints is obsolete (undo can restore a result).
  const previous = this.jobs.get(route.id)
  previous?.job?.cancel()
  clearTimeout(previous?.timer)
  this.jobs.delete(route.id)
  if (route.computedFor === key) return
  if (route.points.length < 2) {
   const paths = this.directPaths(route.points)
   this.routes.setResult(route.id, {paths, heights: paths.map(path => path.map(() => null)), failed: paths.map(() => false), computedFor: key})
   return
  }
  // Until the terrain route arrives, legs with moved ends show as direct lines.
  const same = (a, b) => a && b && a[0] === b[0] && a[1] === b[1]
  const legs = route.points.slice(1).map((point, i) => {
   const old = route.paths?.find(path => same(path[0], route.points[i]) && same(path.at(-1), point))
   const index = old ? route.paths.indexOf(old) : -1
   return index >= 0
    ? {path: old, heights: route.heights?.[index] ?? old.map(() => null)}
    : {path: directLeg(route.points[i], point).points, heights: null}
  })
  Object.assign(route, {
   paths: legs.map(leg => leg.path),
   heights: legs.map(leg => leg.heights ?? leg.path.map(() => null)),
   failed: legs.map(() => false),
  })
  const entry = {}
  this.jobs.set(route.id, entry)
  entry.timer = setTimeout(() => {
   routingStorage()
   const job = entry.job = workerPool().submit({
    module: ROUTE_JOB, payload: {points: route.points, weights}, priority: interactive ? 'interactive' : 'background', affinity: 'route',
   })
   job.promise.then(({paths, heights, failed}) => {
    if (this.jobs.get(route.id) !== entry) return
    this.jobs.delete(route.id)
    this.routes.setResult(route.id, {paths, heights, failed, computedFor: key})
   }, error => {
    if (error?.name === 'AbortError' || this.jobs.get(route.id) !== entry) return
    this.jobs.delete(route.id)
    const paths = this.directPaths(route.points)
    this.routes.setResult(route.id, {paths, heights: paths.map(path => path.map(() => null)), failed: weights.map(w => !isDirect(w)), computedFor: null})
   })
  }, interactive ? 150 : 0)
  this.redraw()
  if (route.id === this.activeId) this.updateStatus()
 }

 // ── Editing ──

 newRoute() {
  const route = this.routes.add({points: [], weights: {...PRESETS[this.defaultPreset]}, preset: this.defaultPreset})
  this.edit(route.id)
 }
 edit(id) {
  if (!this.routes.get(id)) return
  if (this.editing && this.activeId !== id) this.finishEditing()
  this.activeId = id
  this.routes.get(id).visible || this.routes.setVisible(id, true)
  this.setEditing(true)
 }
 finishEditing() {
  const route = this.active
  this.activeId = null
  // An empty route is not kept.
  if (route && !route.points.length) this.routes.remove(route.id)
 }
 setEditing(editing) {
  if (!editing) this.finishEditing()
  this.editing = editing && Boolean(this.active)
  if (!this.editing) this.activeId = null
  this.selectedLeg = null
  this.translate.setActive(this.editing)
  this.options.hidden = !this.editing
  this.toolbar.hidden = !this.editing
  this.setRouteEditing(this.editing)
  if (this.editing) {
   this.editingTitle.textContent = `Editing · ${this.active.name}`
   this.syncOptions()
   this.panel.root.hidden || this.panel.hide()
   this.list.root.closest('details')?.removeAttribute('open')
   this.map.getViewport().style.cursor = ''
  }
  this.list.update('editing')
  this.updateHistory()
  this.updateStatus()
  this.redraw()
 }
 historyOf(id) {
  if (!this.history.has(id)) this.history.set(id, {undo: [], redo: []})
  return this.history.get(id)
 }
 snapshot(route) {
  // With its result, so undo and redo need no new terrain job.
  const {points, weights, preset, legCosts, paths, heights, failed, computedFor} = route
  return {points, weights, preset, legCosts, paths, heights, failed, computedFor}
 }
 commit(changes) {
  const route = this.active
  if (!route) return
  const history = this.historyOf(route.id)
  history.undo.push(this.snapshot(route))
  if (history.undo.length > 100) history.undo.shift()
  history.redo.length = 0
  this.routes.update(route.id, changes)
  this.clampSegment()
  this.updateHistory()
 }
 /** The selected segment (its costs shown and set), or null for the route. */
 selectSegment(leg) {
  const route = this.active
  this.selectedLeg = route && Number.isInteger(leg) && leg >= 0 && leg < route.points.length - 1 ? leg : null
  this.syncOptions()
  this.drawLines()
 }
 clampSegment() {
  const route = this.active
  if (this.selectedLeg != null && (!route || this.selectedLeg >= route.points.length - 1)) this.selectedLeg = null
  this.syncOptions?.()
 }
 restore(direction) {
  const route = this.active
  if (!route || this.dragging) return
  const history = this.historyOf(route.id)
  const [from, to] = direction === 'undo' ? [history.undo, history.redo] : [history.redo, history.undo]
  if (!from.length) return
  to.push(this.snapshot(route))
  this.routes.update(route.id, from.pop())
  this.clampSegment()
  this.updateHistory()
 }
 updateHistory() {
  const history = this.activeId ? this.historyOf(this.activeId) : {undo: [], redo: []}
  this.undoButton.disabled = !history.undo.length
  this.redoButton.disabled = !history.redo.length
 }
 lonLat(coordinate) {
  try {
   const point = toLonLat(coordinate, this.map.getView().getProjection())
   if (point.every(Number.isFinite) && Math.abs(point[1]) <= 90) return point
  } catch {}
  return null
 }
 editAt(event) {
  const route = this.active
  if (!route) return
  const pin = this.map.forEachFeatureAtPixel(event.pixel, feature => feature, {
   layerFilter: layer => layer === this.pins, hitTolerance: 8,
  })
  if (pin) {
   this.commit(removeWaypoint(route, pin.get('index')))
   return
  }
  const line = this.map.forEachFeatureAtPixel(event.pixel, feature => feature.get('routeId') === route.id ? feature : undefined, {
   layerFilter: layer => layer === this.lines, hitTolerance: 8,
  })
  // Shift- or Alt-click on a segment selects it, for its own costs.
  const keys = event.originalEvent
  if (line && (keys?.shiftKey || keys?.altKey)) {
   this.selectSegment(this.selectedLeg === line.get('leg') ? null : line.get('leg'))
   return
  }
  const coordinate = line ? line.getGeometry().getClosestPoint(event.coordinate) : event.coordinate
  const point = this.lonLat(coordinate)
  if (!point) return
  this.commit(insertWaypoint(route, line ? line.get('leg') + 1 : route.points.length, point))
 }
 /** Costs of the selected segment, or of the route (and its segments without their own). */
 setWeights(weights, preset) {
  const route = this.active
  if (!route) return
  if (this.selectedLeg != null) {
   const costs = legCosts(route)
   costs[this.selectedLeg] = {weights, preset}
   this.commit({legCosts: costs})
  } else {
   this.defaultPreset = preset ?? this.defaultPreset
   this.commit({weights, preset})
  }
  this.syncOptions()
 }
 resetSegment() {
  const route = this.active
  if (!route || this.selectedLeg == null) return
  const costs = legCosts(route)
  costs[this.selectedLeg] = null
  this.commit({legCosts: costs})
 }

 // ── Map ──

 worldWidth() {
  const projection = this.map.getView().getProjection()
  const extent = projection.getExtent()
  return projection.canWrapX() && extent ? extent[2] - extent[0] : 0
 }
 project(point, reference) {
  const projected = fromLonLat(point, this.map.getView().getProjection())
  const world = this.worldWidth()
  if (world && Number.isFinite(reference)) projected[0] += Math.round((reference - projected[0]) / world) * world
  return projected
 }
 redraw() {
  this.drawCenter = this.map.getView().getCenter()?.[0]
  this.pointSource.clear()
  const route = this.editing ? this.active : null
  route?.points.forEach((point, index) => {
   const projected = this.project(point, this.drawCenter)
   const kind = index === 0 ? 'start' : index === route.points.length - 1 ? 'end' : 'via'
   if (!projected.every(Number.isFinite)) return
   const feature = new Feature({geometry: new Point(projected), index})
   feature.setStyle(pinStyle(route.style.color, kind))
   this.pointSource.addFeature(feature)
  })
  this.drawLines()
 }
 drawLines() {
  this.lineSource.clear()
  for (const route of this.routes.list()) {
   if (!route.visible && route.id !== this.activeId) continue
   const preview = this.preview?.id === route.id ? this.preview : null
   const paths = preview?.paths ?? route.paths ?? []
   const pending = Boolean(preview) || this.isPending(route)
   const emphasis = route.id === this.activeId || route.id === this.inspectedId
   paths.forEach((path, leg) => {
    let previous = this.drawCenter, part = []
    const state = pending ? 'pending' : route.failed?.[leg] ? 'failed' : 'done'
    const selected = route.id === this.activeId && leg === this.selectedLeg
    const flush = () => {
     if (part.length > 1) {
      const feature = new Feature({geometry: new LineString(part), leg, routeId: route.id})
      feature.setStyle(lineStyle(route.style, {state, emphasis, selected}))
      this.lineSource.addFeature(feature)
     }
     part = []
    }
    for (const point of path) {
     const projected = this.project(point, previous)
     if (projected.every(Number.isFinite)) {
      part.push(projected)
      previous = projected[0]
     } else flush()
    }
    flush()
   })
   // Endpoints of routes that are not being edited.
   if (route.id !== this.activeId && route.points.length > 1) for (const point of [route.points[0], route.points.at(-1)]) {
    const projected = this.project(point, this.drawCenter)
    if (!projected.every(Number.isFinite)) continue
    const feature = new Feature({geometry: new Point(projected), routeId: route.id})
    feature.setStyle(endpointStyle(route.style.color))
    this.lineSource.addFeature(feature)
   }
  }
 }

 // ── Details ──

 inspectAt(event) {
  if (this.editing) return false
  const ids = []
  this.map.forEachFeatureAtPixel(event.pixel, feature => {
   const id = feature.get('routeId')
   if (id && !ids.includes(id)) ids.push(id)
  }, {layerFilter: layer => layer === this.lines, hitTolerance: matchMedia('(pointer:coarse)').matches ? 12 : 7})
  if (!ids.length) return false
  this.inspect(ids.includes(this.inspectedId) ? this.inspectedId : ids[0], ids)
  return true
 }
 revokeDownload() {
  if (this.downloadURL) URL.revokeObjectURL(this.downloadURL)
  this.downloadURL = null
 }
 gpxURL(routes) {
  return URL.createObjectURL(new Blob([routesGPX(routes)], {type: 'application/gpx+xml'}))
 }
 inspect(id, hitIds = [id]) {
  const route = this.routes.get(id)
  if (!route) return
  this.inspectedId = id
  this.hitIds = hitIds.filter(other => this.routes.get(other))
  this.summary = routeSummary(route)
  const s = this.summary
  this.revokeDownload()
  this.downloadURL = this.gpxURL([route])
  const pending = this.isPending(route), failed = route.failed?.some(Boolean)
  const metrics = [['Distance', kilometres(s.distance)]]
  if (s.profile) metrics.push(['Ascent', metres(s.ascent)], ['Descent', metres(s.descent)], ['Highest', metres(s.maximum)], ['Lowest', metres(s.minimum)])
  metrics.push(['Waypoints', String(route.points.length)])
  this.panel.show({
   id, title: route.name, color: route.style.color,
   description: [route.group, this.costsLabel(route), pending ? 'calculating terrain route…' : failed ? 'terrain route unavailable on dashed legs' : ''].filter(Boolean).join(' · '),
   metrics, profile: s.profile, url: this.downloadURL, filename: `frostmapper-${route.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'route'}.gpx`,
   note: 'Terrain routes and heights from Mapzen Terrain Tiles (Terrarium); ascent and descent count changes of at least 3 m.',
   choices: this.hitIds.map(other => ({id: other, label: this.routes.get(other).name})),
  })
  this.drawLines()
 }
 costsLabel(route) {
  const label = cost => PRESET_LABELS[cost?.preset] ?? 'custom costs'
  const own = legCosts(route).filter(Boolean)
  if (!own.length) return PRESET_LABELS[route.preset] ?? 'Custom costs'
  const counts = new Map()
  for (const cost of own) counts.set(label(cost), (counts.get(label(cost)) ?? 0) + 1)
  return `${PRESET_LABELS[route.preset] ?? 'Custom costs'}; ` + [...counts].map(([name, n]) => `${name.toLowerCase()} on ${n} segment${n > 1 ? 's' : ''}`).join(', ')
 }
 showDistance(value) {
  const s = this.summary
  if (value === null || !this.inspectedId || !s || s.track.length < 2) {
   this.marker.setPosition(undefined)
   return
  }
  // Profile distances index the points with known heights; map back to the track.
  const d = s.cumulative
  const target = Math.max(0, Math.min(d.at(-1), value))
  let lo = 0, hi = d.length - 1
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (d[mid] < target) lo = mid; else hi = mid }
  const fraction = (target - d[lo]) / (d[hi] - d[lo] || 1)
  const a = s.track[lo], b = s.track[hi]
  const point = [a[0] + (b[0] - a[0]) * fraction, a[1] + (b[1] - a[1]) * fraction]
  this.markerElement.style.backgroundColor = this.routes.get(this.inspectedId)?.style.color ?? '#673ab7'
  this.marker.setPosition(this.project(point, this.drawCenter))
 }
 extentOf(routes) {
  const points = routes.flatMap(route => route.paths?.flat() ?? route.points).filter(p => p.every(Number.isFinite))
  return points.length ? boundingExtent(points) : null
 }
 fitRoute(id) {
  const route = this.routes.get(id)
  if (route) this.fitRoutes([route])
 }
 fitRoutes(routes) {
  let extent = this.extentOf(routes)
  if (!extent) return
  // Polar stereographic cannot show these routes well: switch to Web Mercator.
  if (this.map.getView().getProjection().getCode() === 'EPSG:3031') {
   this.map.setView(createMapView('EPSG:3857', [(extent[0] + extent[2]) / 2, (extent[1] + extent[3]) / 2], 10))
   const select = document.querySelector('#projection')
   if (select) select.value = 'EPSG:3857'
  }
  extent = transformExtent(extent, 'EPSG:4326', this.map.getView().getProjection(), 16)
  const bottom = this.panel.root.hidden ? 40 : (this.panel.root.closest('.map-inspection') ?? this.panel.root).getBoundingClientRect().height + 20
  this.map.getView().fit(extent, {size: this.map.getSize(), padding: [50, 65, bottom, 35], maxZoom: 15, duration: 250})
 }

 // ── Controls ──

 controls() {
  const container = element('section', null, 'route-planner')
  this.list = new RouteList(this)
  this.options = element('div', null, 'route-options')
  this.editingTitle = element('h3', null, 'route-editing-title')
  const presets = element('div', null, 'route-presets')
  presets.setAttribute('role', 'group')
  presets.setAttribute('aria-label', 'Route presets')
  const presetButtons = new Map()
  const inputs = new Map()
  const traverseHint = element('small', 'Follows waypoint elevations, with distance as a tie-breaker.')
  // Which costs the controls show and set: the route's or one segment's.
  const scope = element('div', null, 'route-scope')
  const scopeLabel = element('label', null, 'route-scope-label')
  const segment = element('select')
  segment.setAttribute('aria-label', 'Costs for')
  segment.addEventListener('change', () => this.selectSegment(segment.value === '' ? null : Number(segment.value)))
  scopeLabel.append(element('span', 'Costs for'), segment)
  const reset = button('Use route costs', () => this.resetSegment())
  reset.className = 'route-link'
  const scopeHint = element('small', 'Shift-click a segment on the map to select it.', 'route-scope-hint')
  scope.append(scopeLabel, reset, scopeHint)
  this.currentCosts = () => {
   const route = this.active
   if (!route) return null
   const own = this.selectedLeg != null ? legCosts(route)[this.selectedLeg] : null
   return own ?? {weights: route.weights ?? PRESETS[this.defaultPreset], preset: route.preset}
  }
  this.syncOptions = () => {
   const route = this.active
   if (!route) return
   const costs = legCosts(route), {weights, preset} = this.currentCosts()
   this.editingTitle.textContent = `Editing · ${route.name}`
   const label = cost => PRESET_LABELS[cost?.preset] ?? 'Custom'
   segment.replaceChildren(new Option(`Whole route · ${label(route)}`, ''), ...costs.map((cost, i) =>
    new Option(`Segment ${i + 1} (waypoints ${i + 1}–${i + 2}) · ${cost ? label(cost) : 'route costs'}`, String(i))))
   segment.value = this.selectedLeg == null ? '' : String(this.selectedLeg)
   segment.disabled = costs.length < 1
   reset.hidden = this.selectedLeg == null || !costs[this.selectedLeg]
   for (const [key, control] of presetButtons) control.setAttribute('aria-pressed', String(preset === key))
   for (const [key, {input, output, display, toSlider}] of inputs) {
    input.value = toSlider(weights[key])
    output.value = display(weights[key])
    input.setAttribute('aria-valuetext', output.value)
   }
   traverseHint.hidden = !weights.traverse
  }
  for (const [key, path] of PRESET_ICONS) {
   const label = PRESET_LABELS[key]
   const control = button('', () => this.setWeights({...PRESETS[key]}, key))
   control.title = label
   control.setAttribute('aria-label', label)
   control.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`
   presetButtons.set(key, control)
   presets.append(control)
  }
  this.options.append(this.editingTitle, scope, presets, traverseHint)
  for (const [key, label, max, display] of COST_CONTROLS) {
   const steepness = key !== 'elevation'
   // Steepness uses log inverse grade. Elevation cost grows quadratically
   // with slider travel, so half travel is one quarter of the maximum.
   const toSlider = steepness ? value => Math.log1p(100 / doublingGrade(value)) : Math.sqrt
   const fromSlider = steepness ? value => {
    const inverseGrade = Math.expm1(value)
    return inverseGrade / Math.hypot(1, inverseGrade)
   } : value => Math.min(max, value ** 2)
   const row = element('label', null, 'route-cost')
   const caption = element('span', label)
   const output = element('output')
   const input = element('input')
   Object.assign(input, {type: 'range', min: '0', max: String(toSlider(max)), step: 'any'})
   input.setAttribute('aria-label', label)
   // Slider moves preview; the change is one undo step when released.
   input.addEventListener('input', () => {
    const route = this.active
    if (!route) return
    output.value = display(fromSlider(input.valueAsNumber))
   })
   input.addEventListener('change', () => {
    const route = this.active
    if (!route) return
    this.setWeights({...this.currentCosts().weights, [key]: fromSlider(input.valueAsNumber), traverse: false}, null)
   })
   inputs.set(key, {input, output, display, toSlider})
   row.append(caption, output, input)
   this.options.append(row)
  }
  container.append(this.options, this.list.root)
  layerMenu('routes')?.append(container)

  this.toolbar = element('div', null, 'route-planner-toolbar')
  this.toolbar.setAttribute('role', 'group')
  this.toolbar.setAttribute('aria-label', 'Route editing')
  this.undoButton = button('Undo', () => this.restore('undo'))
  this.redoButton = button('Redo', () => this.restore('redo'))
  this.status = element('small', null, 'route-planner-status')
  this.status.setAttribute('role', 'status')
  const done = button('Done', () => {
   this.setEditing(false)
   this.map.getTargetElement()?.focus({preventScroll: true})
  })
  for (const [control, icon] of [[this.undoButton, '↶'], [this.redoButton, '↷'], [done, '✓']]) {
   control.title = control.textContent
   control.setAttribute('aria-label', control.title)
   control.textContent = icon
  }
  this.toolbar.append(this.undoButton, this.redoButton, done, this.status)
  this.routeActionsTarget.append(this.toolbar)
  this.options.hidden = true
  this.toolbar.hidden = true
 }
 updateStatus() {
  const route = this.active
  if (!this.editing || !route) return
  const distance = route.points.length > 1 ? ` · ${kilometres(routeSummary(route).distance)}` : ''
  this.status.textContent = `${route.name}: ` + (this.isPending(route) ? 'calculating terrain route…' : route.failed?.includes(true)
   ? `terrain route unavailable on dashed sections${distance}`
   : !route.points.length ? 'tap the map to add a waypoint' : `${route.points.length} waypoints${distance}`)
 }
}
