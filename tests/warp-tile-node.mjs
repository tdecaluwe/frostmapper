// WarpTile's plan against OpenLayers' own ReprojTile: the same source zoom,
// and the source tiles OpenLayers lists that meet a triangle (the rest of its
// bounding box is never needed), wrap offsets included;
// keep and the zoom asked for.
import assert from 'node:assert/strict'
globalThis.Image??=class{}
import XYZ from 'ol/source/XYZ.js'
import ReprojTile from 'ol/reproj/Tile.js'
import TileState from 'ol/TileState.js'
import {get as getProjection} from 'ol/proj.js'
import {register} from 'ol/proj/proj4.js'
import proj4 from 'proj4'
import {planReprojection,reprojectTile} from '../src/map/layers/reprojection-budget.js?v=stored-tiles-v1'
import {WarpTile,meetsTriangle} from '../src/map/reprojection/warp-tile.js?v=stored-tiles-v1'

proj4.defs('EPSG:3031','+proj=stere +lat_0=-90 +lat_ts=-71 +lon_0=0 +k=1 +x_0=0 +y_0=0 +datum=WGS84 +units=m +no_defs')
register(proj4)
const polar=getProjection('EPSG:3031');polar.setExtent([-4194304,-4194304,4194304,4194304])
const fake=(z,x,y)=>({tileCoord:[z,x,y],getState:()=>TileState.LOADED,getImage:()=>({width:256,height:256}),addEventListener(){},removeEventListener(){},retain(){},drop(){}})
const source=new XYZ({url:'x/{z}/{x}/{y}',wrapX:true,tileSize:256,maxZoom:8})
const target=getProjection('EPSG:4326'),sourceProjection=source.getProjection()
const sourceGrid=source.getTileGridForProjection(sourceProjection),targetGrid=source.getTileGridForProjection(target)
let compared=0
for(const [z,x,y] of [[2,0,1],[2,7,1],[3,0,3],[3,15,4],[4,5,6],[1,0,0],[1,3,1],[5,63,12],[5,0,10]]){
 const tile=reprojectTile(source,{z,x,y,pixelRatio:1,projection:target,sourceTile:(tz,tx,ty)=>fake(tz,tx,ty)})
 const coord=source.getTileCoordForTileUrlFunction([z,x,y],target)
 const reference=new ReprojTile(sourceProjection,sourceGrid,target,targetGrid,[z,x,y],coord,1,source.getGutter(),(tz,tx,ty)=>fake(tz,tx,ty),source.reprojectionErrorThreshold_,source.renderReprojectionEdges_,source.tileOptions)
 if(reference.getState()===TileState.EMPTY){assert.equal(tile.getState(),TileState.EMPTY,`${coord}: empty as OpenLayers' tile`);continue}
 assert.ok(tile instanceof WarpTile,`${coord}: a WarpTile`)
 assert.equal(tile.passes[0].sourceZ,reference.sourceZ_,`${coord}: source zoom`)
 const triangles=reference.triangulation_.getTriangles()
 assert.equal(tile.passes[0].triangles.length,triangles.length,`${coord}: triangles`)
 const wanted=reference.sourceTiles_.filter(({tile:t,offset})=>{const [x0,y0,x1,y1]=sourceGrid.getTileCoordExtent(t.tileCoord);return triangles.some(({source:[a,b,c]})=>meetsTriangle(x0+offset,y0,x1+offset,y1,a,b,c))})
 const name=({tile:t,offset})=>`${t.tileCoord}@${offset}`
 assert.deepEqual(tile.passes[0].sources.map(name).sort(),wanted.map(name).sort(),`${coord}: source tiles`)
 assert.deepEqual(tile.frame.extent,targetGrid.getTileCoordExtent(coord));assert.equal(tile.frame.width,256)
 compared++;tile.release()
}
assert.ok(compared>=6,`compared ${compared} tiles`)

// keep culls the triangles; a pass of a zoom asked for is at that zoom; none kept: empty.
{
 const plan=(options)=>planReprojection(source,{z:3,x:3,y:3,pixelRatio:2,projection:target,sourceTile:(a,b,c)=>fake(a,b,c),...options})
 const whole=plan({}),some=plan({keep:target=>target[0][0]<(whole.frame.extent[0]+whole.frame.extent[2])/2}),coarse=plan({zoom:2})
 assert.ok(some.passes[0].triangles.length>0&&some.passes[0].triangles.length<whole.passes[0].triangles.length,'keep culls triangles')
 assert.equal(coarse.passes[0].sourceZ,2,'the zoom asked for')
 assert.equal(plan({keep:()=>false}),null,'no kept triangle: empty')
 assert.deepEqual(whole.frame.extent,targetGrid.getTileCoordExtent([3,3,3]))
}
// The triangulation is shared: the same triangles for the same tile.
{
 const a=reprojectTile(source,{z:3,x:2,y:3,pixelRatio:1,projection:target,sourceTile:fake}),b=reprojectTile(source,{z:3,x:2,y:3,pixelRatio:1,projection:target,sourceTile:fake})
 assert.equal(a.passes[0].triangles,b.passes[0].triangles);a.release();b.release()
}
console.log(`warp tile: ${compared} tiles plan the same source zoom, triangles and source tiles as OpenLayers' ReprojTile; keep culls, a zoom asked for is used`)
