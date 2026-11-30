// Builds the prebuilt contour atlases (data/atlases) with the worker's own
// options and metadata (contour-atlas-worker.js). Run from the repository root:
//   node --experimental-loader ./tests/node-real-ol-loader.mjs tools/build-atlases.mjs
// Rerun whenever the atlas format (ATLAS_VERSION), a projection definition
// or the builder changes; tests/prebuilt-atlases-node.mjs checks they match.
import {mkdir,writeFile} from 'node:fs/promises'
import {get,PROJECTION_STRINGS} from '../src/map/projections/worker-index.js'
import {MAX_SOURCE_ZOOM} from '../src/map/reprojection/contour-atlas-config.js'
import {BoundedProjectionContourAtlas} from '../src/map/reprojection/bounded-contour-atlas-builder.js'
import {atlasDefinition,GROUND,PREBUILT,prebuiltFile} from '../src/map/reprojection/atlas-definitions.js'

const directory=new URL('../data/atlases/',import.meta.url)
await mkdir(directory,{recursive:true})
// Normalised coordinates to 1e-10 (sub-millimetre on any world): halves the
// file without changing a rendered pixel.
const round=value=>typeof value==='number'?Math.round(value*1e10)/1e10:value
for(const [targetCode,sourceCode,coordinate,steps] of PREBUILT){
 const start=performance.now()
 const target=get(targetCode),source=sourceCode===GROUND?GROUND:get(sourceCode),coordinateProjection=coordinate==='source'&&source!==GROUND?source:target
 const atlas=new BoundedProjectionContourAtlas(target,source,{coordinateProjection,steps,minZoom:-MAX_SOURCE_ZOOM,maxZoom:MAX_SOURCE_ZOOM})
 while(!atlas.complete)atlas.refineBlock()
 const data=atlas.data
 Object.assign(data,{targetDefinition:atlasDefinition(PROJECTION_STRINGS,targetCode),sourceDefinition:atlasDefinition(PROJECTION_STRINGS,sourceCode),highestSourceZoom:MAX_SOURCE_ZOOM})
 for(const path of data.paths)path.curves=path.curves.map(curve=>curve.map(round))
 const file=prebuiltFile(targetCode,sourceCode,coordinate,steps),json=JSON.stringify(data)
 await writeFile(new URL(file,directory),json)
 atlas.dispose()
 console.log(`${file}: ${data.paths.length} paths, ${(json.length/1024).toFixed(0)} KB, ${((performance.now()-start)/1000).toFixed(1)} s`)
}
