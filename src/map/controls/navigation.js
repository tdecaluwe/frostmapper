import Zoom from 'ol/control/Zoom.js'
import Rotate from 'ol/control/Rotate.js'
import Attribution from 'ol/control/Attribution.js'
import {StorageUsageControl} from './storage-usage.js?v=route-compulsory-cut-terminal-idle-release-active-v1'
import {attachLayerMenus} from './layer-menus.js?v=layer-menus-v1'
import {GeolocateControl} from './geolocate.js?v=geolocate-watch-v1'

export function attachNavigation(map) {
 const toolbar = document.querySelector('#navigation')
 const mapControls = document.querySelector('#map-controls') ?? document.createElement('div')
 if (!mapControls.isConnected) {
  mapControls.id = 'map-controls'
  document.body.append(mapControls)
 }

 const viewing = document.createElement('div')
 viewing.className = 'toolbar-viewing'
 viewing.setAttribute('role', 'group')
 viewing.setAttribute('aria-label', 'Viewing controls')
 const editing = document.createElement('div')
 editing.className = 'toolbar-editing'
 editing.hidden = true
 toolbar.prepend(document.querySelector('aside'))
 toolbar.append(viewing, editing)

 map.getControls().clear()
 map.addControl(new Rotate({target: mapControls, autoHide: false, label: '↑', tipLabel: 'Reset rotation to north'}))
 map.addControl(new Zoom({target: mapControls}))
 map.addControl(new GeolocateControl({target: mapControls}))
 const attribution = new Attribution({
  target: viewing, collapsible: true, collapsed: true, label: '©', collapseLabel: '©', tipLabel: 'Map credits',
 })

 const menus = attachLayerMenus(() => {
  if (storage.opened) storage.close(false)
  attribution.setCollapsed(true)
 })
 const storage = new StorageUsageControl({
  target: viewing, map, onOpen: () => {
   menus.close()
   attribution.setCollapsed(true)
  },
 })
 map.addControl(attribution)
 attribution.element.querySelector('button').addEventListener('click', () => {
  if (attribution.getCollapsed()) return
  menus.close()
  if (storage.opened) storage.close(false)
 })

 for (const target of [viewing, mapControls]) {
  for (const button of target.querySelectorAll('button[title]')) button.setAttribute('aria-label', button.title)
 }
 return {
  routeActionsTarget: editing,
  setRouteEditing(active) {
   if (active) {
    if (storage.opened) storage.close(false)
    attribution.setCollapsed(true)
   }
   viewing.hidden = active
   editing.hidden = !active
  },
 }
}
