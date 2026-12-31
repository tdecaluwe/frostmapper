// Page side of the shared smoothed terrain (terrain-field.js): the options
// from the URL, and the provider that computes tiles on the page for the
// 'page' context, with heights from the page's elevation level.
//   ?terrainDevice=auto|gpu|cpu    which hardware smooths a missing tile
//   ?terrainContext=worker|page    where that runs
//   ?terrainSoftware=1             allow a software WebGPU adapter (tests)
import {terrainFields} from './terrain-field.js?v=route-compulsory-cut-resample-aligned-release-v1'
import {createElevationLoader} from './elevation.js?v=route-compulsory-cut-resample-aligned-release-v1'
import {elevationTiles} from './elevation-level.js?v=route-compulsory-cut-global-source-release-active-v1'

export function terrainOptions(){
 const params=new URL(location.href).searchParams,pick=(name,values)=>values.includes(params.get(name))?params.get(name):values[0]
 return {device:pick('terrainDevice',['auto','gpu','cpu']),context:pick('terrainContext',['worker','page']),allowSoftware:params.get('terrainSoftware')==='1'}
}
let elevation=null
/** The smoothed terrain level (for storageLevels), answering 'page' requests on `pool`. */
export function sharedTerrain(pool){
 const level=elevationTiles(pool)
 elevation??=createElevationLoader({cacheSize:32,maxConcurrent:8,fetchSource:(z,x,y,owner)=>level.source(z,x,y,{owner})})
 return terrainFields(pool,{elevationLevel:level,elevation})
}
