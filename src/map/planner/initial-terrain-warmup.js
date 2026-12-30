import {directLeg, makeCorridor} from './routing.js?v=route-scorer-combined-v1'
import {terrainGrid, planNativeRows, MAX_PREFIX_ROWS, STREAM_COARSE} from './terrain-grid.js?v=route-compulsory-cut-coarse-page-wave-v1'
import {TERRAIN_VERSION} from '../terrain/terrain-field.js?v=route-compulsory-cut-gpu-exact-refine-recovery-v1'

// The solver loads its first eight coarse fields together.
const COARSE_WAVE = 8

export function initialTerrainWave(a, b) {
 if (a[0] > b[0] || (a[0] === b[0] && a[1] > b[1])) [a, b] = [b, a]
 const length = directLeg(a,b,1).length
 if (!Number.isFinite(length) || length < 1) return null
 const corridor = makeCorridor(a,b)
 const {z, tiles} = terrainGrid(corridor,undefined,false)
 if (z<3 || !tiles.size) return null
 return {z, fields: [...tiles.values()].slice(0,COARSE_WAVE)}
}

export async function startInitialTerrain(a,b,store,level,signal) {
 const plan = initialTerrainWave(a,b)
 if (!plan || signal.aborted) return []
 const {z,fields} = plan
 const records = await Promise.all(fields.map(({tx,ty})=>store.get(`${z}/${tx}/${ty}`)))
 if (signal.aborted) return []
 const missing=fields.filter((_,index)=>records[index]?.version!==TERRAIN_VERSION)
 const rows=planNativeRows(z,missing,true)
 const tiles=[]
 for(const [key,count] of rows) {
  if(STREAM_COARSE && count<=MAX_PREFIX_ROWS)continue
  const [,x,y]=key.split('/').map(Number)
  tiles.push([x*2,y*2])
 }
 return level.warmRouteSources(z,tiles,()=>0,signal)
}
