// Norway's border with its territorial sea, and offline regions that leave
// out tiles hidden under an opaque bordered layer above.
// Run: node --loader ./tests/node-real-ol-loader.mjs tests/occlusion-node.mjs
// (after `npm install --prefix tests/node-deps`).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {createXYZ} from 'ol/tilegrid.js'
import {get as getProjection,transformExtent,fromLonLat} from 'ol/proj.js'
import {buffer,getWidth} from 'ol/extent.js'
import {createCoverageIndex} from '../src/map/layers/coverage.js'
import {tileRegion} from '../src/offline/tile-region.js'
import {Occluder,ALL_STORED,CLIP_MARGIN_PIXELS} from '../src/map/layers/occluder.js'
import {prepareOccluders} from '../src/offline/layer-tiles.js'
import {countTiles,regionTiles,countStored} from '../src/offline/tile-walk.js'
import {StoredTileIndex} from '../src/offline/tile-index.js'

const mercator=getProjection('EPSG:3857')
const grid=createXYZ({extent:mercator.getExtent(),maxZoom:18})
const norway=JSON.parse(fs.readFileSync(new URL('../data/no.geojson',import.meta.url)))
const coverage=createCoverageIndex(norway,mercator,grid)
const tileAt=(lon,lat,z)=>grid.getTileCoordForCoordAndZ(fromLonLat([lon,lat]),z)

test('Norway coverage: land, territorial sea, open sea, Svalbard and the Swedish border',()=>{
 const cases=[
  ['Oslo, inland',10.75,59.91,10,2],
  ['Hardangervidda',7.5,60.1,8,2],
  ['sea off Stad, 8 km out (outside the old coastline border)',5.0,62.2,12,2],
  ['Vestfjorden, between Lofoten and the mainland',14.5,68.0,11,2],
  ['Norwegian Sea, 50 km offshore',3.5,61.5,10,0],
  ['Svalbard (Kartverket topo has no tiles there)',15.6,78.22,8,0],
  ['Jan Mayen',-8.3,71.0,8,0],
  ['Swedish border near Storlien',12.1,63.32,9,1],
 ]
 for(const [name,lon,lat,z,expected] of cases)assert.equal(coverage.classify(tileAt(lon,lat,z)),expected,name)
 // The old border stopped at the coast: the outer skerries and the sea
 // within 12 nautical miles are now inside.
 assert.equal(coverage.classify(tileAt(4.75,61.0,13)),2,'sea west of Solund')
 // One ring, no Svalbard or Jan Mayen.
 assert.equal(norway.features.length,1)
})

const tiles=(extra={})=>({grid,projection:mercator,minZoom:0,maxZoom:14,coverage:null,margin:0,...extra})
// Norway as an offline occluder of Web Mercator tiles (all its tiles stored unless given).
const lowerTiles={grid,projection:mercator}
const offlineOccluder=({coverage:c=coverage,projection=mercator,...options},lower)=>new Occluder({coverage:c,projection}).offline(lower,{grid,stored:ALL_STORED,...options})
const occluder=(options={})=>offlineOccluder(options,lowerTiles)
async function collect(region){const out=new Set();for await (const [z,x,y] of regionTiles(region))out.add(`${z}/${x}/${y}`);return out}
// Brute force: tiles overlapping the view, minus those whose padded extent
// lies inside the border (at a zoom the occluder serves).
function bruteForce(extent,{maxZoom,minHidden=0,maxHidden=Infinity,stored=()=>true}){
 const result=new Set()
 for(let z=0;z<=maxZoom;z++){
  const range=grid.getTileRangeForExtentAndZ(extent,z)
  for(let x=range.minX;x<=range.maxX;x++)for(let y=range.minY;y<=range.maxY;y++){
   const e=grid.getTileCoordExtent([z,x,y])
   if(!(e[0]<extent[2]&&e[2]>extent[0]&&e[1]<extent[3]&&e[3]>extent[1]))continue
   if(z>=minHidden&&z<=maxHidden&&stored(z,x,y)&&coverage.classifyExtent(buffer(e,CLIP_MARGIN_PIXELS*getWidth(e)/256))===2)continue
   result.add(`${z}/${x}/${y}`)
  }
 }
 return result
}

test('offline: tiles under an opaque bordered layer are left out, exactly',async()=>{
 // A view across the coast near Ålesund: land, territorial sea and open sea.
 const extent=transformExtent([5.2,62.25,6.6,62.65],'EPSG:4326','EPSG:3857')
 const snapshot={extent,projection:mercator,resolution:20}
 const plain=tileRegion(tiles({maxZoom:12}),snapshot)
 const region=tileRegion(tiles({maxZoom:12,occluders:[occluder()]}),snapshot)
 const expected=bruteForce(extent,{maxZoom:12}),listed=await collect(region),{total,exact}=await countTiles(region)
 assert.deepEqual([...listed].sort(),[...expected].sort())
 assert.equal(exact,true);assert.equal(total,expected.size)
 const all=await countTiles(plain)
 assert.ok(total<all.total*0.5,`most tiles are hidden: ${total} of ${all.total}`)
 // Clearing sees every tile of the view.
 const clearing=tileRegion(tiles({maxZoom:12,occluders:[occluder()]}),snapshot,{occlusion:false})
 assert.equal((await countTiles(clearing)).total,all.total)
})

test('offline: an occluder hides only at the zooms it draws',async()=>{
 const extent=transformExtent([9.5,60.8,10.5,61.2],'EPSG:4326','EPSG:3857'),snapshot={extent,projection:mercator,resolution:20}
 const from8=tileRegion(tiles({maxZoom:11,occluders:[occluder({minZoom:8})]}),snapshot)
 assert.deepEqual([...await collect(from8)].sort(),[...bruteForce(extent,{maxZoom:11,minHidden:8})].sort())
 // An occluder whose tiles end at zoom 10: this layer's zoom 11 is needed there.
 const short=tileRegion(tiles({maxZoom:11,occluders:[occluder({maxZoom:10})]}),snapshot)
 const expected=bruteForce(extent,{maxZoom:11,maxHidden:10}),listed=await collect(short)
 assert.deepEqual([...listed].sort(),[...expected].sort())
 assert.equal((await countTiles(short)).total,expected.size)
})

test('offline: where the occluder\'s tiles are not stored (download failed), this layer\'s tiles are needed',async()=>{
 const extent=transformExtent([9.5,60.8,10.5,61.2],'EPSG:4326','EPSG:3857'),snapshot={extent,projection:mercator,resolution:20}
 const plain=tileRegion(tiles({maxZoom:11}),snapshot),all=await collect(plain)
 // Nothing stored: nothing hidden.
 assert.equal((await countTiles(tileRegion(tiles({maxZoom:11,occluders:[occluder({stored:new StoredTileIndex()})]}),snapshot))).total,all.size)
 // Through the layer: an occluder needs its store loaded; without one it is left out.
 const layer={offlineOccluder:(lower,stored)=>offlineOccluder({coverage,grid,projection:mercator,stored},lower)}
 const withoutStore=await prepareOccluders({...tiles({maxZoom:11}),occluderLayers:[{layer,store:null}]})
 assert.deepEqual(withoutStore.occluders,[])
 const loaded=await prepareOccluders({...tiles({maxZoom:11}),occluderLayers:[{layer,store:{load:async()=>{},index:new StoredTileIndex()}}]})
 assert.equal(loaded.occluders.length,1)
 // The occluder's view downloaded to zoom 11 except one failed tile at zoom 9
 // and everything at zoom 7: hidden everywhere else.
 const stored=new StoredTileIndex()
 const region=tileRegion(tiles({maxZoom:11}),snapshot)
 let failed=null
 for await (const [z,x,y] of regionTiles(region)){
  if(z===7)continue
  if(z===9&&!failed&&coverage.classifyExtent(grid.getTileCoordExtent([z,x,y]))===2){failed=[z,x,y];continue}
  stored.add(z,x,y)
 }
 const occluded=tileRegion(tiles({maxZoom:11,occluders:[occluder({stored,grid:createXYZ({extent:mercator.getExtent(),maxZoom:11})})]}),snapshot)
 const expected=bruteForce(extent,{maxZoom:11,stored:(z,x,y)=>z!==7&&!(failed&&z===failed[0]&&x===failed[1]&&y===failed[2])})
 const listed=await collect(occluded)
 assert.deepEqual([...listed].sort(),[...expected].sort())
 assert.ok(listed.has(failed.join('/')),'the tile under the failed occluder tile is needed')
 assert.ok([...listed].some(k=>k.startsWith('7/')),'zoom 7 needed: the occluder has none stored')
 assert.equal((await countTiles(occluded)).total,expected.size)
 // The occluder's grid goes deeper than this layer (zoom 12, not stored): this
 // layer's last zoom is drawn scaled up there, so it is needed.
 const deeper=tileRegion(tiles({maxZoom:11,occluders:[occluder({stored,grid:createXYZ({extent:mercator.getExtent(),maxZoom:12})})]}),snapshot)
 assert.ok((await collect(deeper)).size>expected.size)
})

test('offline: stored hidden tiles are not counted as offline here',async()=>{
 const extent=transformExtent([10.6,59.85,10.9,59.97],'EPSG:4326','EPSG:3857'),snapshot={extent,projection:mercator,resolution:20}
 const region=tileRegion(tiles({maxZoom:10,occluders:[occluder()]}),snapshot)
 const all=tileRegion(tiles({maxZoom:10}),snapshot)
 const index=new StoredTileIndex()
 for await (const [z,x,y] of regionTiles(all))index.add(z,x,y)
 const needed=(await countTiles(region)).total
 assert.equal(await countStored(region,index),needed)
 assert.ok(needed<(await countTiles(all)).total)
})

test('offline: an occluder in another tile grid (512 px tiles) is mapped by resolution',async()=>{
 const extent=transformExtent([9.5,60.8,10.5,61.2],'EPSG:4326','EPSG:3857'),snapshot={extent,projection:mercator,resolution:20}
 // 512 px tiles: the zoom with this layer's resolution at level l is l-1.
 const grid512=createXYZ({extent:mercator.getExtent(),maxZoom:10,tileSize:512}),coverage512=createCoverageIndex(norway,mercator,grid512)
 // Its tiles over Norway stored at zooms 0–9, not 10.
 const stored=new StoredTileIndex()
 for(let z=0;z<=9;z++){const r=grid512.getTileRangeForExtentAndZ(coverage.extent,z);for(let x=r.minX;x<=r.maxX;x++)for(let y=r.minY;y<=r.maxY;y++)stored.add(z,x,y)}
 const o=offlineOccluder({coverage:coverage512,grid:grid512,projection:mercator,stored},lowerTiles)
 const region=tileRegion(tiles({maxZoom:11,occluders:[o]}),snapshot)
 // Levels up to 10 (its zooms up to 9) are hidden; level 11 needs its zoom 10.
 const expected=bruteForce(extent,{maxZoom:11,maxHidden:10}),listed=await collect(region)
 assert.deepEqual([...listed].sort(),[...expected].sort())
 assert.equal((await countTiles(region)).total,expected.size)
})

test('offline: an occluder in another projection (EPSG:4326 grid and border)',async()=>{
 const extent=transformExtent([5.2,62.25,6.6,62.65],'EPSG:4326','EPSG:3857'),snapshot={extent,projection:mercator,resolution:20}
 const geographic=getProjection('EPSG:4326'),grid4326=createXYZ({extent:[-180,-90,180,90],maxZoom:18})
 const o=offlineOccluder({coverage:createCoverageIndex(norway,geographic,grid4326),grid:grid4326,projection:geographic,stored:ALL_STORED},lowerTiles)
 const inGeographic=await collect(tileRegion(tiles({maxZoom:12,occluders:[o]}),snapshot))
 const inMercator=await collect(tileRegion(tiles({maxZoom:12,occluders:[occluder()]}),snapshot))
 const all=await collect(tileRegion(tiles({maxZoom:12}),snapshot))
 // The same tiles, up to the border's straight edges in the other projection.
 const differ=[...inGeographic].filter(k=>!inMercator.has(k)).length+[...inMercator].filter(k=>!inGeographic.has(k)).length
 assert.ok(differ<=inMercator.size*0.05,`${differ} of ${inMercator.size} differ`)
 assert.ok(inGeographic.size<all.size*0.5)
})
