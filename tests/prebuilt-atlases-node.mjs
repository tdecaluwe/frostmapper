// Run with --experimental-loader ./tests/node-real-ol-loader.mjs.
// The shipped atlases (data/atlases) must match the current projection
// definitions and atlas settings, or the app would ignore them and build in
// the worker. Rebuild with tools/build-atlases.mjs.
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {PROJECTION_STRINGS} from '../src/map/projections/worker-index.js'
import {MAX_SOURCE_ZOOM} from '../src/map/reprojection/contour-atlas-config.js'
import {atlasDefinition,PREBUILT,prebuiltFile} from '../src/map/reprojection/atlas-definitions.js'
import {ContourAtlas} from '../src/map/reprojection/contour-atlas-index.js'
for(const [targetCode,sourceCode,coordinate,steps] of PREBUILT){
 const file=prebuiltFile(targetCode,sourceCode,coordinate,steps),data=JSON.parse(await readFile(new URL(`../data/atlases/${file}`,import.meta.url),'utf8'))
 const stale=`${file} is stale: run tools/build-atlases.mjs`
 assert.equal(data.version,3,stale);assert.equal(data.target,targetCode,stale);assert.equal(data.source,sourceCode,stale);assert.equal(data.steps,steps,stale)
 assert.equal(data.coordinateProjection,coordinate==='source'?sourceCode:targetCode,stale)
 assert.equal(data.targetDefinition,atlasDefinition(PROJECTION_STRINGS,targetCode),stale)
 assert.equal(data.sourceDefinition,atlasDefinition(PROJECTION_STRINGS,sourceCode),stale)
 assert.equal(data.highestSourceZoom,MAX_SOURCE_ZOOM,stale)
 assert.ok(data.paths.length>0&&new ContourAtlas(data),file)
 console.log(`${file}: ${data.paths.length} paths, current`)
}
