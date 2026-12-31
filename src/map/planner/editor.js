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
import {directLeg, groundDistance} from './routing.js?v=route-scorer-combined-v1'
import {RouteCollection, DASHES, routeKey, legCosts, legWeights, insertWaypoint, removeWaypoint, routeSummary, routesGPX, normalizeRoute} from './routes.js?v=route-scorer-combined-v1'
import {RouteList} from './route-list.js?v=route-scorer-combined-v1'
import {PRESETS, PRESET_LABELS, trackSensitivity, terrainSensitivity, doublingGrade, doublingAngle, isDirect} from './cost.js?v=route-scorer-combined-v1'
import {workerPool} from '../../workers/pool.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {elevationTiles} from '../terrain/elevation-level.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {startInitialTerrain} from './initial-terrain-warmup.js?v=route-compulsory-cut-resample-aligned-release-v1'
import {terrainStore} from '../terrain/terrain-field.js?v=route-compulsory-cut-resample-aligned-release-v1'
import {sharedTerrain, terrainOptions} from '../terrain/terrain-page.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {registerStorageOwner} from '../storage/layers.js?v=spline-v2'

// Route planning's storage: the smoothed terrain and elevation tiles its
// jobs use (owner 'routing'), listed in the storage overview.
let routingRegistered = false
function routingStorage() {
 const pool = workerPool(), level = elevationTiles(pool), terrain = sharedTerrain(pool)
 if (!routingRegistered) {
  routingRegistered = true
  pool.provideJob('route-first-fine-preview', FIRST_FINE_PREVIEW_JOB, {
   avoidParentWorker:true,deferToDemand:true,
  })
  pool.provideJob('route-smoothing', ROUTE_SMOOTHING_JOB, {
   avoidParentWorker: true,
   payloadTransfers: ({input}) => [input.buffer],
   resultTransfers: ({heights, grades, blockOffsets}) => [heights.buffer, grades.buffer, ...(blockOffsets ? [blockOffsets.buffer] : [])],
  })
  pool.provideJob('route-source-decode', ROUTE_DECODE_JOB, {
   resultTransfers: ({pixels}) => [pixels.heights.buffer],
  })
  pool.provideJob('route-terminal-source-decode', ROUTE_DECODE_JOB, {
   deferToDemand: true,
   resultTransfers: ({pixels}) => [pixels.heights.buffer],
  })
  level.setPolicy('routing', {maximum: 400})
  terrain.setPolicy('routing', {maximum: 256})
  registerStorageOwner({id: 'routing', label: 'Route planning', levels: [terrain]})
 }
}
const ROUTE_JOB = new URL('./route-job.js?v=route-compulsory-cut-first-fine-preview-release-v1', import.meta.url).href
const FIRST_FINE_PREVIEW_JOB = new URL('./first-fine-preview-job.js?v=route-compulsory-cut-first-fine-preview-release-v1', import.meta.url).href
const ROUTE_SMOOTHING_JOB = new URL('./routing-smoothing-job.js?v=route-compulsory-cut-terminal-idle-release-active-v1', import.meta.url).href
const ROUTE_DECODE_JOB = new URL('./routing-decode-job.js?v=route-compulsory-cut-resample-aligned-release-v1', import.meta.url).href
const ROUTES_RESET = 1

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
function lineStyle({color, width, dash}, {state = 'done', emphasis = false} = {}) {
 const key = [color, width, dash, state, emphasis].join('|')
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
  this.previewSequence = 0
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
  // One-time reset (December 2026): saved routes, planned before the smoothed
  // terrain and the new refinement, are dropped once per browser (the Tafjord
  // ski trek routes once seeded here among them). A new browser starts empty.
  const reset = savedState('routes-reset') !== ROUTES_RESET
  persist('routes-reset', {read: () => ROUTES_RESET})
  const saved = reset ? [] : savedState('routes')
  this.save = persist('routes', {read: () => this.routes.toJSON()})
  if (reset) this.save()
  if (Array.isArray(saved)) saved.forEach((data, i) => this.routes.routes.push(normalizeRoute(data, i)))
  this.afterLoad()
 }
 afterLoad() {
  this.list.render()
  this.redraw()
  for (const route of this.routes.list()) this.ensureComputed(route)
 }
 changed({type, id, route}) {
  this.save()
  if (type === 'remove') {
   const entry = this.jobs.get(id)
   entry?.job?.cancel()
   clearTimeout(entry?.timer)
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
  if (previous && previous.key === key) return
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
  const entry = {key, revision: ++this.previewSequence, drafts: new Map()}
  this.jobs.set(route.id, entry)
  const dispatch = () => {
   if (this.jobs.get(route.id) !== entry) return
   routingStorage()
   const pool = workerPool()
   if (this.previewPool !== pool) {
    this.previewPool = pool
    pool.provide('route-draft', ({id, revision, leg, path}) => {
     const active = this.jobs.get(id)
     if (active?.revision !== revision) return
     active.drafts.set(leg, path)
     this.drawLines()
     if (this.activeId === id) this.updateStatus()
    })
   }
   const job = entry.job = pool.submit({
    module: ROUTE_JOB, payload: {points: route.points, weights, terrain: terrainOptions(), preview: {id: route.id, revision: entry.revision}},
    priority: interactive ? 'responsive' : 'visual-soon', affinity: 'route',
   })
   if(interactive && route.points.length>=2 && !isDirect(weights[0]) &&
      (globalThis.navigator?.hardwareConcurrency ?? 2)>=3) {
    const warmup = new AbortController()
    job.promise.then(()=>warmup.abort(),()=>warmup.abort())
    void startInitialTerrain(route.points[0],route.points[1],terrainStore(),elevationTiles(),warmup.signal).then(keys=>{
     if(keys.length)console.log('Router timeline page initial terrain '+JSON.stringify(keys))
    }).catch(()=>{})
   }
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
  }
  // Start committed edits after this update. Debounce replacements while
  // an earlier calculation is still pending.
  if (interactive && !previous) queueMicrotask(dispatch)
  else entry.timer = setTimeout(dispatch, interactive ? 150 : 0)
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
  // With its result, so undo and redo need no new terrain job. The active
  // costs are not part of it: undo restores segments, not the panel.
  const {points, paths, heights, failed, computedFor} = route
  return {points, legCosts: this.ownCosts(route), paths, heights, failed, computedFor}
 }
 /** Every segment's costs, those without their own taking the route's. */
 ownCosts(route) {
  return legCosts(route).map(cost => cost ?? {weights: route.weights, preset: route.preset})
 }
 commit(changes) {
  const route = this.active
  if (!route) return
  const history = this.historyOf(route.id)
  history.undo.push(this.snapshot(route))
  if (history.undo.length > 100) history.undo.shift()
  history.redo.length = 0
  this.routes.update(route.id, changes)
  this.updateHistory()
 }
 restore(direction) {
  const route = this.active
  if (!route || this.dragging) return
  const history = this.historyOf(route.id)
  const [from, to] = direction === 'undo' ? [history.undo, history.redo] : [history.redo, history.undo]
  if (!from.length) return
  to.push(this.snapshot(route))
  this.routes.update(route.id, from.pop())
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
  const coordinate = line ? line.getGeometry().getClosestPoint(event.coordinate) : event.coordinate
  const point = this.lonLat(coordinate)
  if (!point) return
  const active = {weights: route.weights, preset: route.preset}
  this.commit(insertWaypoint({...route, legCosts: this.ownCosts(route)}, line ? line.get('leg') + 1 : route.points.length, point, active))
 }
 /** The active costs: the panel's, given to segments that adds create.
  * Existing segments keep theirs, so nothing is computed again. */
 setWeights(weights, preset) {
  const route = this.active
  if (!route) return
  this.defaultPreset = preset ?? this.defaultPreset
  this.routes.update(route.id, {weights, preset, legCosts: this.ownCosts(route)})
  this.syncOptions()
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
   const drafts = this.jobs.get(route.id)?.drafts
   const paths = preview?.paths ?? route.paths?.map((path, leg) => drafts?.get(leg) ?? path) ?? []
   const pending = Boolean(preview) || this.isPending(route)
   const emphasis = route.id === this.activeId || route.id === this.inspectedId
   paths.forEach((path, leg) => {
    let previous = this.drawCenter, part = []
    const state = pending ? 'pending' : route.failed?.[leg] ? 'failed' : 'done'
    const flush = () => {
     if (part.length > 1) {
      const feature = new Feature({geometry: new LineString(part), leg, routeId: route.id})
      feature.setStyle(lineStyle(route.style, {state, emphasis}))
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
  const counts = new Map()
  for (const cost of this.ownCosts(route)) {
   const name = PRESET_LABELS[cost.preset] ?? 'Custom costs'
   counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  if (counts.size < 2) return [...counts.keys()][0] ?? PRESET_LABELS[route.preset] ?? 'Custom costs'
  return [...counts].map(([name, n]) => `${name} ×${n}`).join(', ')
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
  const addHint = element('small', 'New segments use these costs.', 'route-add-hint')
  this.syncOptions = () => {
   const route = this.active
   if (!route) return
   const weights = route.weights ?? PRESETS[this.defaultPreset], preset = route.preset
   this.editingTitle.textContent = `Editing · ${route.name}`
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
  this.options.append(this.editingTitle, addHint, presets, traverseHint)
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
    this.setWeights({...route.weights, [key]: fromSlider(input.valueAsNumber), traverse: false}, null)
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
  const job = this.jobs.get(route.id)
  this.status.textContent = `${route.name}: ` + (job ? job.drafts.size ? 'refining terrain route…' : 'calculating terrain route…' : route.failed?.includes(true)
   ? `terrain route unavailable on dashed sections${distance}`
   : !route.points.length ? 'tap the map to add a waypoint' : `${route.points.length} waypoints${distance}`)
 }
}
