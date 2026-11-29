import Zoom from 'ol/control/Zoom.js'
import Rotate from 'ol/control/Rotate.js'
import Attribution from 'ol/control/Attribution.js'
import {StorageUsageControl} from './storage-usage.js?v=offline-v4'
import {attachLayerMenus} from './layer-menus.js?v=layer-menus-v1'

export function attachNavigation(map){
 const target=document.querySelector('#navigation')
 map.getControls().clear()
 target.prepend(document.querySelector('aside'))
 const attribution=new Attribution({target,collapsible:true,collapsed:true,label:'©',collapseLabel:'©',tipLabel:'Map credits'});map.addControl(attribution)
 map.addControl(new Rotate({target,autoHide:false,label:'↑',tipLabel:'Reset rotation to north'}))
 map.addControl(new Zoom({target}))
 // Opening a layer menu closes the cache overview, and the other way round.
 let storage=null
 const menus=attachLayerMenus(()=>{if(storage?.opened)storage.close(false)})
 storage=new StorageUsageControl({target,map,onOpen:()=>{menus.close();attribution.setCollapsed(true)}})
 for(const button of target.querySelectorAll('button'))button.setAttribute('aria-label',button.title)
}
