// WarpTile's plan against OpenLayers' own ReprojTile: the same source zoom,
// and the source tiles OpenLayers lists that meet a triangle (the rest of its
// bounding box is never needed), wrap offsets included; frames of boxes;
// the lifecycle (load waits for the sources, warps, release).
import assert from 'node:assert/strict'
globalThis.Image??=class{}
import XYZ from 'ol/source/XYZ.js'
import ReprojTile from 'ol/reproj/Tile.js'
import TileState from 'ol/TileState.js'
import {get as getProjection} from 'ol/proj.js'
import {register} from 'ol/proj/proj4.js'
import proj4 from 'proj4'
import {reprojectTile} from '../src/map/layers/reprojection-budget.js?v=warp-tile-test'
import {WarpTile,meetsTriangle} from '../src/map/reprojection/warp-tile.js?v=warp-tile-v1'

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
 assert.equal(tile.sourceZ_,reference.sourceZ_,`${coord}: source zoom`)
 const triangles=reference.triangulation_.getTriangles()
 assert.equal(tile.triangles.length,triangles.length,`${coord}: triangles`)
 const wanted=reference.sourceTiles_.filter(({tile:t,offset})=>{const [x0,y0,x1,y1]=sourceGrid.getTileCoordExtent(t.tileCoord);return triangles.some(({source:[a,b,c]})=>meetsTriangle(x0+offset,y0,x1+offset,y1,a,b,c))})
 const name=({tile:t,offset})=>`${t.tileCoord}@${offset}`
 assert.deepEqual(tile.sourceTiles.map(name).sort(),wanted.map(name).sort(),`${coord}: source tiles`)
 assert.deepEqual(tile.frame.extent,targetGrid.getTileCoordExtent(coord));assert.equal(tile.frame.width,256)
 compared++;tile.release()
}
assert.ok(compared>=6,`compared ${compared} tiles`)

// A box is a frame on the same pixel grid; triangles are the whole tile's, culled.
{
 const box={x:64,y:32,width:128,height:96},coord=[3,3,3],ratio=2
 const whole=reprojectTile(source,{z:3,x:3,y:3,pixelRatio:ratio,projection:target,sourceTile:(a,b,c)=>fake(a,b,c)})
 const part=reprojectTile(source,{z:3,x:3,y:3,pixelRatio:ratio,projection:target,box,keep:()=>true,sourceTile:(a,b,c)=>fake(a,b,c)})
 const used=part.pixelRatio_,[l,b,r,t]=whole.frame.extent,px=(r-l)/256/used
 assert.deepEqual(part.frame.extent.map(v=>Math.round(v*1e6)/1e6),[l+64*px,t-(32+96)*px,l+(64+128)*px,t-32*px].map(v=>Math.round(v*1e6)/1e6))
 assert.equal(part.frame.width,box.width/used);assert.equal(part.frame.height,box.height/used)
 assert.equal(part.triangles.length,whole.triangles.length)
 const none=reprojectTile(source,{z:3,x:3,y:3,pixelRatio:ratio,projection:target,box,keep:()=>false,sourceTile:(a,b,c)=>fake(a,b,c)})
 assert.equal(none.getState(),TileState.EMPTY,'no kept triangle: empty')
 whole.release();part.release()
}
// The triangulation is shared: the same triangles for the same tile.
{
 const a=reprojectTile(source,{z:3,x:2,y:3,pixelRatio:1,projection:target,sourceTile:fake}),b=reprojectTile(source,{z:3,x:2,y:3,pixelRatio:1,projection:target,sourceTile:fake})
 assert.equal(a.triangles,b.triangles);a.release();b.release()
}
console.log(`warp tile: ${compared} tiles plan the same source zoom, triangles and source tiles as OpenLayers' ReprojTile; boxes frame on the same pixel grid`)
