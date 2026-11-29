import '../src/map/projections/index.js?v=grieger-wrap'
import XYZ from 'ol/source/XYZ.js'
import TileState from 'ol/TileState.js'
import {get} from 'ol/proj.js'
import {guardReprojection} from '../src/map/layers/reprojection-budget.js?v=contour-bands'
import {ContourReprojection} from '../src/map/reprojection/contour-reprojection.js?v=progressive-reproj-v1'
import {AssembledZoomTile} from '../src/map/reprojection/source-assembler.js?v=progressive-reproj-v1'

const errors=[],projection=get('FROST:TRIPTYCHIAL'),sourceProjection=get('EPSG:3857')
let activeProjection=projection
const map={on(){},getView(){return {getProjection:()=>activeProjection,getResolution:()=>1,calculateExtent:()=>projection.getExtent()}},getSize(){return [0,0]}}
const source=new XYZ({projection:'EPSG:3857',tileUrlFunction:([z])=>`data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect width="256" height="256" fill="hsl(${z*24} 80% 50%)"/></svg>`)}`,maxZoom:14,crossOrigin:'anonymous'})
guardReprojection(source)
const manager=new ContourReprojection(map)
const sourceData=await(await fetch('./fixtures/contours/source-frost-triptychial.json')).json()
manager.sourceAtlases.set(projection.getCode(),sourceData)
manager.planner.register(`${projection.getCode()}:source`,sourceData)
manager.addSource(source)
const grid=source.getTileGridForProjection(projection),sourceGrid=source.getTileGridForProjection(sourceProjection),coord=[5,7,0],extent=grid.getTileCoordExtent(coord),size=grid.getTileSize(coord[0]),width=typeof size==='number'?size:size[0],height=typeof size==='number'?size:size[1],field=manager.field(projection,sourceProjection)
const incrementalExtent=sourceGrid.getTileCoordExtent([5,15,16]),incrementalKey='incremental-source-mask'
const incremental=manager.sourcePlan(source,projection.getCode(),incrementalKey,incrementalExtent,512,512,-36)
if(!incremental?.complete)errors.push('source mask was not planned synchronously')
let reprojection=source.getTile(...coord,1,projection)
reprojection.release()
reprojection=source.getTile(...coord,1,projection)
reprojection.release()
reprojection=source.getTile(...coord,1,projection)
const assembled=reprojection.sourceTiles_?.filter(({tile})=>tile instanceof AssembledZoomTile)||[]
if(!assembled.length)errors.push('ReprojTile did not receive assembled source tiles')
if(reprojection.getState()===TileState.ERROR)errors.push('the planned reprojection failed')
reprojection.release()
map.setTarget?.(undefined)
document.querySelector('#results').textContent=errors.length?errors.join('\n'):'Passed synchronous contour and source assembler integration checks'
if(errors.length)throw Error(errors.join('\n'))
