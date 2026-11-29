import {transform} from 'ol/proj.js'
import {CanonicalZoom} from '../projections/canonical-zoom.js'
import {persist,savedState} from './persisted.js?v=app-state-v1'
// The view: the URL (?loc=@lat,lon,zoomz) when given, otherwise the view
// saved at the last visit (persisted.js), so the app reopens where it was.
export function readState() {
 const url=new URL(location.href), m=url.searchParams.get('loc')?.match(/^@(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)z$/)
 if(!m) return savedView()
 const lat=+m[1],lon=+m[2],zoom=+m[3],rotation=Number(localStorage.getItem('frostmapper.rotation')||0)
 if(Math.abs(lat)>90||Math.abs(lon)>180||zoom< -10||zoom>28||!Number.isFinite(rotation)) return null
 return {center:[lon,lat],zoom,rotation,projection:localStorage.getItem('frostmapper.projection')||'EPSG:3857'}
}
function savedView(){
 const v=savedState('view')
 if(!v||!Array.isArray(v.center)||!v.center.every(Number.isFinite)||Math.abs(v.center[1])>90||!Number.isFinite(v.zoom)||typeof v.projection!=='string')return null
 return {center:v.center,zoom:v.zoom,rotation:Number.isFinite(v.rotation)?v.rotation:0,projection:v.projection}
}
export function syncUrl(map, apply) {
 let restoring=false,current=null
 const saveView=persist('view',{read:()=>current??undefined})
 const write=(push=false)=>{if(restoring)return; const view=map.getView(), c=transform(view.getCenter(),view.getProjection(),'EPSG:4326'), zoom=CanonicalZoom.fromView(view,map.getSize()); if(!c.every(Number.isFinite)||!Number.isFinite(zoom))return; const longitude=((c[0]+180)%360+360)%360-180; const u=new URL(location.href); u.searchParams.set('loc',`@${c[1].toFixed(6)},${longitude.toFixed(6)},${zoom.toFixed(2)}z`); localStorage.setItem('frostmapper.projection',view.getProjection().getCode()); localStorage.setItem('frostmapper.rotation',view.getRotation().toFixed(4)); current={center:[+longitude.toFixed(6),+c[1].toFixed(6)],zoom:+zoom.toFixed(2),rotation:+view.getRotation().toFixed(4),projection:view.getProjection().getCode()}; saveView(); history[push?'pushState':'replaceState'](null,'',u)}
 map.on('moveend',()=>write(true)); window.addEventListener('popstate',()=>{const s=readState();if(s){restoring=true;apply(s);restoring=false}}); write()
}
