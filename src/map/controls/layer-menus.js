// The layer menus in the navigation bar: map layers (with the projection),
// data layers, property layers, and routes. Each layer module adds its
// controls to its menu's list; pages without the menus (tests) use #layers.
export const LAYER_MENUS=['map','data','property','routes']
export function layerMenu(kind){return document.querySelector(`#layers-${kind}`)??document.querySelector('#layers')}
/** Keeps one menu open at a time; `onOpen` runs when any menu opens. */
export function attachLayerMenus(onOpen=()=>{}){
 const menus=[...document.querySelectorAll('.layer-menu')]
 for(const menu of menus)menu.addEventListener('toggle',()=>{if(!menu.open)return;for(const other of menus)if(other!==menu)other.open=false;onOpen(menu)})
 return {menus,close(){for(const menu of menus)menu.open=false}}
}
