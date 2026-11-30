import assert from 'node:assert/strict'
import {createXYZ} from 'ol/tilegrid.js'
import {StepTileGrid} from '../src/map/reprojection/step-tile-grid.js'
import {ZoomLevelSupervisor} from '../src/map/reprojection/zoom-level-supervisor.js'

globalThis.Image=class {}
const base=createXYZ({maxZoom:4}),grid=new StepTileGrid(base,4)
for(let z=0;z<16;z++){
 assert.equal(grid.getResolution(z),base.getResolution(Math.floor(z/4)))
 assert.deepEqual(grid.getTileCoordExtent([z,1,1]),base.getTileCoordExtent([Math.floor(z/4),1,1]))
 assert.equal(grid.getZForResolution(base.getResolution(0)*2**(-(z+.01)/4)),z)
}
// Repeated levels cover exactly the same coordinate range, including fallback.
assert.deepEqual(grid.getTileRangeForTileCoordAndZ([7,1,1],6),grid.getTileRangeForTileCoordAndZ([7,1,1],7))
const supervisor=new ZoomLevelSupervisor({preparer:{},steps:4})
assert.equal(supervisor.sourceZoomForBand('t','s',1,10.25,1,0,20),10)
assert.equal(supervisor.sourceZoomForBand('t','s',2,10.75,1,0,20),11)
console.log('Step grid geometry and quarter-step zoom choice passed')
