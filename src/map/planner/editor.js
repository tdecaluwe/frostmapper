import Feature from 'ol/Feature.js'
import LineString from 'ol/geom/LineString.js'
import Point from 'ol/geom/Point.js'
import Translate from 'ol/interaction/Translate.js'
import {primaryAction} from 'ol/events/condition.js'
import VectorLayer from 'ol/layer/Vector.js'
import VectorSource from 'ol/source/Vector.js'
import Style from 'ol/style/Style.js'
import CircleStyle from 'ol/style/Circle.js'
import Fill from 'ol/style/Fill.js'
import Stroke from 'ol/style/Stroke.js'
import {fromLonLat, toLonLat} from 'ol/proj.js'
import {layerMenu} from '../controls/layer-menus.js?v=layer-menus-v1'
import {directLeg, groundDistance} from './routing.js?v=terrain-routing-v2'

import {PRESETS, trackSensitivity, terrainSensitivity, doublingGrade, doublingAngle, isDirect} from './cost.js?v=terrain-routing-v1'
import {workerPool} from '../../workers/pool.js?v=tile-owners-v1'
import {elevationTiles} from '../terrain/elevation-level.js?v=tile-owners-v1'
import {registerStorageOwner} from '../storage/layers.js?v=tile-owners-v1'

// Route planning's storage: the elevation tiles its jobs use (owner
// 'routing'), listed in the storage overview.
let routingRegistered=false
function routingStorage(){
 const level=elevationTiles(workerPool())
 if(!routingRegistered){routingRegistered=true;level.setPolicy('routing',{maximum:400});registerStorageOwner({id:'routing',label:'Route planning',levels:[level]})}
}
const ROUTE_JOB = new URL('./route-job.js?v=tile-owners-v1', import.meta.url).href

const PRESET_ICONS = [
 ['direct', 'Crow fly', 'M3 18 21 6M3 15v3h3m12-12h3v3'],
 ['traverse', 'Traverse', 'm2 18 6-10 4 5 3-4 7 9M4 16h16'],
 ['hiking', 'Hiking', 'M11 11V8l2-2 3 4h3m-8 1 3 3 1 6m-4-9-2 5-3 4m13-8v8M9 8l-2 1v4h3M14 4a1.5 1.5 0 1 0-3 0 1.5 1.5 0 0 0 3 0'],
 ['crosscountry', 'Crosscountry', 'm12 7 3 4 4 1m-7-5-4 4m4-4-1 7 4 3m-4-3-4 3m-4 3 16-3 2-2M8 11l-2 7m13-6-1 4m-3-12a1.5 1.5 0 1 0-3 0 1.5 1.5 0 0 0 3 0'],
]
const format = new Intl.NumberFormat(undefined, {maximumFractionDigits: 1})
const COST_CONTROLS = [
 ['elevation', 'Elevation change', 100, value => value ? `${value < 0.1 ? '<0.1' : format.format(value)} m per vertical m` : 'Off'],
 ['track', 'Track steepness', trackSensitivity(5), value => value ? `Doubles at ${format.format(doublingGrade(value))}%` : 'Off'],
 ['terrain', 'Terrain steepness', terrainSensitivity(5), value => value ? `Doubles at ${format.format(doublingAngle(value))}°` : 'Off'],
]
const pointStyle = new Style({image: new CircleStyle({
 radius: 7, fill: new Fill({color: '#673ab7'}), stroke: new Stroke({color: 'white', width: 2}),
})})
const routeStyle = dashed => [
 new Style({stroke: new Stroke({color: '#fff', width: 6})}),
 new Style({stroke: new Stroke({color: '#673ab7', width: 3, lineDash: dashed ? [7, 5] : undefined})}),
]
const styles = [routeStyle(false), routeStyle(true)]

function element(tag, text) {
 const node = document.createElement(tag)
 if (text) node.textContent = text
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
  routingStorage()
  this.routeActionsTarget = routeActionsTarget
  this.setRouteEditing = setRouteEditing
  this.map = map
  this.points = []
  this.paths = []
  this.failed = []
  this.undoStack = []
  this.redoStack = []
  this.activePreset = 'hiking'
  this.weights = {...PRESETS.hiking}
  this.revision = 0
  this.editing = false
  this.lineSource = new VectorSource({wrapX: false, attributions: 'Elevation data · Mapzen Terrain Tiles'})
  this.pointSource = new VectorSource({wrapX: false})
  this.lines = new VectorLayer({source: this.lineSource, zIndex: 60, visible: false})
  this.pins = new VectorLayer({source: this.pointSource, style: pointStyle, zIndex: 61})
  map.addLayer(this.lines)
  map.addLayer(this.pins)
  const translate = new Translate({layers: [this.pins], hitTolerance: 8, condition: primaryAction})
  translate.setActive(false)
  map.addInteraction(translate)
  this.translate = translate
  translate.on('translatestart', () => {
   this.dragging = true
   clearTimeout(this.timer)
   this.revision++
  })
  translate.on('translating', event => {
   const feature = event.features.item(0)
   const geometry = feature.getGeometry()
   const coordinates = this.lonLat(geometry.getCoordinates())
   if (!coordinates) return
   const points = this.points.slice()
   points[feature.get('index')] = coordinates
   this.drawLines(this.directPaths(points), [], !this.directMode)
  })
  translate.on('translateend', event => {
   this.dragging = false
   const feature = event.features.item(0)
   const points = this.points.slice()
   const index = feature.get('index'), coordinates = this.lonLat(feature.getGeometry().getCoordinates())
   if (event.mapBrowserEvent.defaultPrevented || event.mapBrowserEvent.originalEvent.type === 'pointercancel' || !coordinates || groundDistance(points[index], coordinates) < 0.05) {
    this.redraw()
    this.calculate()
    return
   }
   points[index] = coordinates
   this.commit(points)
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
  this.controls()
 }
 controls() {
  const container = element('section')
  container.className = 'route-planner'
  this.editButton = button('Plan a route', () => this.setEditing(!this.editing))
  this.options = element('div')
  const presets = element('div')
  presets.className = 'route-presets'
  presets.setAttribute('role', 'group')
  presets.setAttribute('aria-label', 'Route presets')
  const presetButtons = new Map()
  const inputs = new Map()
  const traverseHint = element('small', 'Follows waypoint elevations, with distance as a tie-breaker.')
  const syncOptions = () => {
   for (const [key, control] of presetButtons) control.setAttribute('aria-pressed', String(this.activePreset === key))
   for (const [key, {input, output, display, toSlider}] of inputs) {
    input.value = toSlider(this.weights[key])
    output.value = display(this.weights[key])
    input.setAttribute('aria-valuetext', output.value)
   }
   traverseHint.hidden = !this.weights.traverse
  }
  for (const [key, label, path] of PRESET_ICONS) {
   const control = button('', () => {
    this.activePreset = key
    this.weights = {...PRESETS[key]}
    syncOptions()
    this.calculate()
   })
   control.title = label
   control.setAttribute('aria-label', label)
   control.innerHTML = `<svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`
   presetButtons.set(key, control)
   presets.append(control)
  }
  this.options.append(presets, traverseHint)
  for (const [key, label, max, display] of COST_CONTROLS) {
   const steepness = key !== 'elevation'
   // Steepness uses log inverse grade. Elevation cost grows quadratically
   // with slider travel, so half travel is one quarter of the maximum.
   const toSlider = steepness ? value => Math.log1p(100 / doublingGrade(value)) : Math.sqrt
   const fromSlider = steepness ? value => {
    const inverseGrade = Math.expm1(value)
    return inverseGrade / Math.hypot(1, inverseGrade)
   } : value => Math.min(max, value ** 2)
   const row = element('label')
   row.className = 'route-cost'
   const caption = element('span', label)
   const output = element('output')
   const input = element('input')
   Object.assign(input, {type: 'range', min: '0', max: String(toSlider(max)), step: 'any'})
   input.setAttribute('aria-label', label)
   input.addEventListener('input', () => {
    this.weights = {...this.weights, [key]: fromSlider(input.valueAsNumber), traverse: false}
    this.activePreset = null
    syncOptions()
    this.calculate()
   })
   inputs.set(key, {input, output, display, toSlider})
   row.append(caption, output, input)
   this.options.append(row)
  }
  syncOptions()
  container.append(this.editButton, this.options)
  layerMenu('routes')?.append(container)
  this.toolbar = element('div')
  this.toolbar.className = 'route-planner-toolbar'
  this.toolbar.setAttribute('role', 'group')
  this.toolbar.setAttribute('aria-label', 'Route editing')
  this.undoButton = button('Undo', () => this.restore(this.undoStack, this.redoStack))
  this.redoButton = button('Redo', () => this.restore(this.redoStack, this.undoStack))
  this.status = element('small')
  this.status.setAttribute('role', 'status')
  const done = button('Done', () => {
   this.setEditing(false)
   if (this.editButton.closest('details')?.open) this.editButton.focus()
   else this.map.getTargetElement()?.focus({preventScroll: true})
  })
  for (const [control, icon] of [[this.undoButton, '↶'], [this.redoButton, '↷'], [done, '✓']]) {
   control.title = control.textContent
   control.setAttribute('aria-label', control.title)
   control.textContent = icon
  }
  this.status.className = 'route-planner-status'
  this.toolbar.append(this.undoButton, this.redoButton, done, this.status)
  this.routeActionsTarget.append(this.toolbar)
  this.setEditing(false)
 }
 setEditing(editing) {
  this.editing = editing
  this.translate.setActive(editing)
  this.editButton.textContent = editing ? 'Finish editing' : this.points.length ? 'Edit route' : 'Plan a route'
  this.options.hidden = !editing
  this.toolbar.hidden = !editing
  this.setRouteEditing(editing)
  if (editing) this.editButton.closest('details')?.removeAttribute('open')
  this.updateHistory()
  this.updateStatus()
 }
 updateHistory() {
  this.undoButton.disabled = !this.undoStack.length
  this.redoButton.disabled = !this.redoStack.length
 }
 commit(points) {
  this.undoStack.push(this.points)
  if (this.undoStack.length > 100) this.undoStack.shift()
  this.redoStack.length = 0
  this.setPoints(points)
 }
 restore(from, to) {
  if (!from.length || this.dragging) return
  to.push(this.points)
  this.setPoints(from.pop())
 }
 setPoints(points) {
  this.points = points
  this.updateHistory()
  this.calculate()
 }
 lonLat(coordinate) {
  try {
   const point = toLonLat(coordinate, this.map.getView().getProjection())
   if (point.every(Number.isFinite) && Math.abs(point[1]) <= 90) return point
  } catch {}
  return null
 }
 editAt(event) {
  const pin = this.map.forEachFeatureAtPixel(event.pixel, feature => feature, {
   layerFilter: layer => layer === this.pins, hitTolerance: 8,
  })
  if (pin) {
   this.commit(this.points.filter((_, index) => index !== pin.get('index')))
   return
  }
  const line = this.map.forEachFeatureAtPixel(event.pixel, feature => feature, {
   layerFilter: layer => layer === this.lines, hitTolerance: 8,
  })
  const coordinate = line ? line.getGeometry().getClosestPoint(event.coordinate) : event.coordinate
  const point = this.lonLat(coordinate)
  if (!point) return
  const index = line ? line.get('leg') + 1 : this.points.length
  const points = this.points.slice()
  points.splice(index, 0, point)
  this.commit(points)
 }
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
  this.points.forEach((point, index) => {
   const projected = this.project(point, this.drawCenter)
   if (projected.every(Number.isFinite)) this.pointSource.addFeature(new Feature({geometry: new Point(projected), index}))
  })
  this.drawLines(this.paths, this.failed, this.pending)
 }
 drawLines(paths, failed, pending) {
  this.lineSource.clear()
  this.lines.setVisible(paths.length > 0)
  paths.forEach((path, leg) => {
   let previous = this.drawCenter, part = []
   const flush = () => {
    if (part.length > 1) {
     const feature = new Feature({geometry: new LineString(part), leg})
     feature.setStyle(styles[pending || failed[leg] ? 1 : 0])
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
 }
 get directMode() {
  return isDirect(this.weights)
 }
 directPaths(points) {
  return points.slice(1).map((point, index) => directLeg(points[index], point).points)
 }
 calculate() {
  clearTimeout(this.timer)
  const id = ++this.revision
  this.paths = this.directPaths(this.points)
  this.failed = []
  this.pending = !this.directMode && this.points.length > 1
  this.redraw()
  this.updateStatus()
  // A newer route (or a direct one) cancels obsolete terrain work.
  this.job?.cancel()
  this.job = null
  if (!this.pending) return
  this.timer = setTimeout(() => {
   // Route jobs take elevation from the shared level, as its 'routing' owner.
   routingStorage()
   const job = this.job = workerPool().submit({module: ROUTE_JOB, payload: {points: this.points, weights: this.weights}, priority: 'interactive', affinity: 'route'})
   job.promise.then(({paths, failed}) => {
    if (id !== this.revision || !this.pending) return
    this.pending = false
    this.paths = paths
    this.failed = failed
    this.redraw()
    this.updateStatus()
   }, error => {
    if (error?.name === 'AbortError' || id !== this.revision || !this.pending) return
    this.showFallback()
   })
  }, 150)
 }
 showFallback() {
  this.pending = false
  this.failed = this.paths.map(() => true)
  this.redraw()
  this.updateStatus()
 }
 updateStatus() {
  const meters = this.paths.reduce((total, path) => total + path.slice(1)
   .reduce((sum, point, i) => sum + groundDistance(path[i], point), 0), 0)
  const distance = meters ? ` · ${(meters / 1000).toFixed(2)} km` : ''
  this.status.textContent = this.pending ? 'Calculating terrain route…' : this.failed.includes(true)
   ? `Terrain route unavailable on dashed sections${distance}`
   : !this.points.length ? 'Tap the map to add a waypoint' : `${this.points.length} waypoints${distance}`
 }
}
