// The route overview in the routes menu: routes by group, each with its
// visibility, name and length, and a menu to edit, rename, reverse,
// duplicate, style, export or delete it.
import {ROUTE_COLORS, WIDTHS, DASHES, routeSummary} from './routes.js?v=route-collection-v1'

const SEED_GROUP = 'Tafjord ski trek'
function element(tag, text, className) {
 const node = document.createElement(tag)
 if (text) node.textContent = text
 if (className) node.className = className
 return node
}
function button(text, action, className) {
 const node = element('button', text, className)
 node.type = 'button'
 node.addEventListener('click', action)
 return node
}
const kilometres = value => `${(value / 1000).toFixed(value < 10000 ? 2 : 1)} km`
const DASH_LABELS = {solid: 'Solid', dashed: 'Dashed', dotted: 'Dotted'}

export class RouteList {
 constructor(planner) {
  this.planner = planner
  this.openMenu = null
  this.renaming = null
  this.confirming = null
  this.collapsed = new Set()
  this.root = element('div', null, 'route-list')
  const header = element('div', null, 'route-list-header')
  this.newButton = button('New route', () => planner.newRoute(), 'route-new')
  this.showAll = button('', () => this.toggleAll())
  this.showAll.className = 'route-link'
  this.exportLink = element('a', 'GPX of shown routes', 'route-link')
  this.exportLink.href = '#'
  this.exportLink.download = 'frostmapper-routes.gpx'
  this.exportLink.addEventListener('click', event => {
   const shown = planner.routes.list().filter(route => route.visible && route.points.length > 1)
   if (!shown.length) { event.preventDefault(); return }
   if (this.exportURL) URL.revokeObjectURL(this.exportURL)
   this.exportURL = this.exportLink.href = planner.gpxURL(shown)
  })
  header.append(this.newButton, this.showAll, this.exportLink)
  this.groups = element('div', null, 'route-groups')
  this.restore = button('', () => planner.restoreSeeds(), 'route-link route-restore')
  this.restore.hidden = true
  this.empty = element('p', 'No routes yet. Use “New route” and tap the map to add waypoints.', 'route-empty')
  this.root.append(header, this.groups, this.empty, this.restore)
  document.addEventListener('click', event => {
   if (this.openMenu && !event.target.closest?.('.route-item-menu')) this.closeMenu()
  })
 }
 closeMenu() {
  this.openMenu = null
  this.confirming = null
  for (const menu of this.groups.querySelectorAll('.route-item-menu[open]')) menu.open = false
 }
 toggleAll() {
  const routes = this.planner.routes.list()
  const show = !routes.some(route => route.visible)
  for (const route of routes) if (route.visible !== show) this.planner.routes.setVisible(route.id, show)
 }
 /** type: a collection change ('add', 'remove', 'update', 'geometry', 'result') or 'editing'. */
 update(type, id) {
  if (type === 'result') {
   const row = this.rows?.get(id)
   if (row) row.querySelector('.route-length').textContent = this.lengthText(this.planner.routes.get(id))
   return
  }
  this.render()
 }
 lengthText(route) {
  if (!route || route.points.length < 2) return route?.points.length ? '1 point' : 'empty'
  return (this.planner.isPending(route) ? '≈ ' : '') + kilometres(routeSummary(route).distance)
 }
 render() {
  const {routes} = this.planner
  this.rows = new Map()
  const groups = routes.groups()
  this.groups.replaceChildren()
  const order = [...groups.keys()].sort((a, b) => (a === null ? -1 : b === null ? 1 : 0))
  for (const group of order) {
   const list = groups.get(group)
   const section = element('section', null, 'route-group')
   const heading = element('div', null, 'route-group-heading')
   const name = group ?? 'My routes'
   const collapse = button(name, () => {
    this.collapsed.has(name) ? this.collapsed.delete(name) : this.collapsed.add(name)
    this.render()
   }, 'route-group-name')
   collapse.setAttribute('aria-expanded', String(!this.collapsed.has(name)))
   const visibility = element('input')
   visibility.type = 'checkbox'
   visibility.checked = list.every(route => route.visible)
   visibility.indeterminate = !visibility.checked && list.some(route => route.visible)
   visibility.setAttribute('aria-label', `Show ${name}`)
   visibility.addEventListener('change', () => {
    for (const route of list) if (route.visible !== visibility.checked) routes.setVisible(route.id, visibility.checked)
   })
   const fit = button('↗', () => this.planner.fitRoutes(list), 'route-icon')
   fit.title = `Show ${name} on the map`
   fit.setAttribute('aria-label', fit.title)
   heading.append(visibility, collapse, fit)
   section.append(heading)
   if (!this.collapsed.has(name)) {
    const items = element('ul', null, 'route-items')
    for (const route of list) items.append(this.row(route))
    section.append(items)
   }
   this.groups.append(section)
  }
  const all = routes.list()
  this.empty.hidden = all.length > 0
  this.showAll.textContent = all.some(route => route.visible) ? 'Hide all' : 'Show all'
  this.showAll.hidden = !all.length
  this.planner.missingSeeds().then(count => {
   this.restore.hidden = !count
   this.restore.textContent = `Add ${SEED_GROUP} routes (${count})`
  })
 }
 row(route) {
  const {routes} = this.planner
  const item = element('li', null, 'route-item')
  item.style.setProperty('--route-color', route.style.color)
  if (route.id === this.planner.activeId) item.classList.add('route-item-active')
  this.rows.set(route.id, item)
  const visible = element('input')
  visible.type = 'checkbox'
  visible.checked = route.visible
  visible.setAttribute('aria-label', `Show ${route.name}`)
  visible.addEventListener('change', () => routes.setVisible(route.id, visible.checked))

  let label
  if (this.renaming === route.id) {
   label = element('input', null, 'route-rename')
   label.value = route.name
   label.setAttribute('aria-label', 'Route name')
   const finish = commit => {
    if (this.renaming !== route.id) return
    this.renaming = null
    if (commit && label.value.trim() && label.value.trim() !== route.name) routes.rename(route.id, label.value)
    else this.render()
   }
   label.addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); finish(true) }
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); finish(false) }
   })
   label.addEventListener('blur', () => finish(true))
   queueMicrotask(() => { label.focus(); label.select() })
  } else {
   label = button('', () => {
    this.planner.inspect(route.id)
    this.planner.fitRoute(route.id)
    this.root.closest('details')?.removeAttribute('open')
   }, 'route-name')
   label.append(element('span', route.name, 'route-title'), element('span', this.lengthText(route), 'route-length'))
   label.title = `Details of ${route.name}`
   label.addEventListener('dblclick', () => { this.renaming = route.id; this.render() })
  }

  const menu = element('details', null, 'route-item-menu')
  const summary = element('summary', '⋯')
  summary.title = `Actions for ${route.name}`
  summary.setAttribute('aria-label', summary.title)
  menu.append(summary)
  menu.open = this.openMenu === route.id
  menu.addEventListener('toggle', () => {
   if (!menu.isConnected) return
   if (menu.open) {
    for (const other of this.groups.querySelectorAll('.route-item-menu[open]')) if (other !== menu) other.open = false
    this.openMenu = route.id
   } else if (this.openMenu === route.id) { this.openMenu = null; this.confirming = null }
  })
  const actions = element('div', null, 'route-actions')
  const act = (text, action) => button(text, action, 'route-action')
  actions.append(
   act('Edit', () => { this.closeMenu(); this.planner.edit(route.id) }),
   act('Rename', () => { this.closeMenu(); this.renaming = route.id; this.render() }),
   act('Reverse', () => routes.reverse(route.id)),
   act('Duplicate', () => { const copy = routes.duplicate(route.id); this.openMenu = null; if (copy) { this.renaming = copy.id; this.render() } }),
  )
  const gpx = element('a', 'GPX', 'route-action')
  gpx.href = '#'
  gpx.addEventListener('click', event => {
   if (route.points.length < 2) { event.preventDefault(); return }
   if (this.gpxURL) URL.revokeObjectURL(this.gpxURL)
   this.gpxURL = gpx.href = this.planner.gpxURL([route])
   gpx.download = `frostmapper-${route.name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'route'}.gpx`
  })
  const remove = act(this.confirming === route.id ? 'Confirm delete' : 'Delete', () => {
   if (this.confirming === route.id) { this.closeMenu(); routes.remove(route.id); return }
   this.confirming = route.id
   remove.textContent = 'Confirm delete'
   remove.classList.add('route-danger-armed')
  })
  remove.classList.add('route-danger')
  actions.append(gpx, remove)

  // Style: palette, custom colour, width and dash.
  const style = element('div', null, 'route-style')
  const swatches = element('div', null, 'route-swatches')
  swatches.setAttribute('role', 'group')
  swatches.setAttribute('aria-label', 'Colour')
  for (const color of ROUTE_COLORS) {
   const swatch = button('', () => routes.setStyle(route.id, {color}), 'route-swatch')
   swatch.style.background = color
   swatch.setAttribute('aria-label', `Colour ${color}`)
   swatch.setAttribute('aria-pressed', String(route.style.color === color))
   swatches.append(swatch)
  }
  const custom = element('input', null, 'route-color')
  custom.type = 'color'
  custom.value = route.style.color
  custom.setAttribute('aria-label', 'Custom colour')
  custom.addEventListener('change', () => routes.setStyle(route.id, {color: custom.value}))
  swatches.append(custom)
  const width = element('select')
  width.setAttribute('aria-label', 'Line width')
  for (const value of WIDTHS) {
   const option = element('option', `${value} px`)
   option.value = value
   width.append(option)
  }
  width.value = route.style.width
  width.addEventListener('change', () => routes.setStyle(route.id, {width: Number(width.value)}))
  const dash = element('select')
  dash.setAttribute('aria-label', 'Line pattern')
  for (const key of Object.keys(DASHES)) {
   const option = element('option', DASH_LABELS[key])
   option.value = key
   dash.append(option)
  }
  dash.value = route.style.dash
  dash.addEventListener('change', () => routes.setStyle(route.id, {dash: dash.value}))
  const lines = element('div', null, 'route-line-style')
  lines.append(width, dash)
  style.append(swatches, lines)

  const panel = element('div', null, 'route-menu-panel')
  panel.append(actions, style)
  menu.append(panel)
  item.append(visible, label, menu)
  return item
 }
}
