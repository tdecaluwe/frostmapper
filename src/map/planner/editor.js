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
import {directLeg, groundDistance} from './routing.js?v=planner-v1'

const PRESETS = {
 balanced: {distance: 1, gain: 8, steepness: 32},
 direct: {distance: 1, gain: 0, steepness: 0},
 contour: {distance: 0, gain: 0, steepness: 1},
}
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
  this.routeActionsTarget = routeActionsTarget
  this.setRouteEditing = setRouteEditing
  this.map = map
  this.points = []
  this.paths = []
  this.failed = []
  this.undoStack = []
  this.redoStack = []
  this.weights = {...PRESETS.balanced}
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
  const preset = element('select')
  const presetLabel = element('label', 'Routing mode')
  presetLabel.append(preset)
  for (const [key, label] of Object.entries({balanced: 'Balanced', direct: 'Crow flight', contour: 'Follow elevation', custom: 'Custom'})) {
   const option = element('option', label)
   option.value = key
   preset.append(option)
  }
  this.options.append(presetLabel)
  const inputs = {}
  for (const [key, label, step] of [
   ['distance', 'Distance', 0.25], ['gain', 'Height gain', 0.5], ['steepness', 'Steepness', 1],
  ]) {
   const row = element('label', label)
   const input = element('input')
   Object.assign(input, {type: 'number', min: '0', max: '1000', step: String(step), value: String(this.weights[key])})
   inputs[key] = input
   input.addEventListener('change', () => {
    input.value = String(Math.max(0, Math.min(1000, input.valueAsNumber || 0)))
    this.weights[key] = Number(input.value)
    preset.value = 'custom'
    this.calculate()
   })
   this.options.append(row)
   row.append(input)
  }
  preset.addEventListener('change', () => {
   if (preset.value === 'custom') return
   this.weights = {...PRESETS[preset.value]}
   for (const key of Object.keys(inputs)) inputs[key].value = String(this.weights[key])
   this.calculate()
  })
  this.options.append(element('small', 'Steepness penalizes grades along the route in both directions.'))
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
  return this.weights.gain === 0 && this.weights.steepness === 0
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
  // A new message also cancels obsolete terrain work if the route is now direct.
  if (!this.pending) {
   this.worker?.postMessage({id, points: [], weights: this.weights})
   return
  }
  this.timer = setTimeout(() => {
   try {
    if (!this.worker) {
     this.worker = new Worker(new URL('./route-worker.js?v=planner-v1', import.meta.url), {type: 'module'})
     this.worker.onmessage = ({data}) => {
      if (data.id !== this.revision || !this.pending) return
      this.pending = false
      if (data.error) this.failed = this.paths.map(() => true)
      else { this.paths = data.paths; this.failed = data.failed }
      this.redraw()
      this.updateStatus()
     }
     this.worker.onerror = () => {
      this.worker?.terminate()
      this.worker = null
      if (this.pending) this.showFallback()
     }
    }
    this.worker.postMessage({id, points: this.points, weights: this.weights})
   } catch { this.showFallback() }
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
