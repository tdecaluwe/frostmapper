// Offline tile geometry: regions, walkers and the stored-tile index against
// brute force. Run: node --loader ./tests/node-real-ol-loader.mjs tests/offline-tiles-node.mjs
// (after `npm install --prefix tests/node-deps`).
import test from 'node:test'
import assert from 'node:assert/strict'
import {createXYZ} from 'ol/tilegrid.js'
import {get as getProjection,transformExtent} from 'ol/proj.js'
import {getWidth,buffer} from 'ol/extent.js'
import {tileRegion,OUTSIDE,INSIDE,PARTIAL} from '../src/offline/tile-region.js'
import {countTiles,regionTiles,countStored,storedTiles} from '../src/offline/tile-walk.js'
import {BitPlane,StoredTileIndex} from '../src/offline/tile-index.js'

const mercator=getProjection('EPSG:3857'),grid=createXYZ({extent:mercator.getExtent(),maxZoom:12})
const tiles=(extra={})=>({grid,projection:mercator,minZoom:0,maxZoom:12,coverage:null,margin:0,...extra})
const overlaps=(a,b)=>a[0]<b[2]&&a[2]>b[0]&&a[1]<b[3]&&a[3]>b[1]

// Brute force: every tile at every zoom whose (buffered) extent overlaps `extent`.
function bruteForce(extent,{maxZoom=12,margin=0,accept=()=>true}={}){
 const result=new Set()
 for(let z=0;z<=maxZoom;z++){
  const range=grid.getTileRangeForExtentAndZ(buffer(extent,margin*getWidth(grid.getTileCoordExtent([z,0,0]))),z),full=grid.getFullTileRange(z)
  for(let x=Math.max(range.minX,full.minX);x<=Math.min(range.maxX,full.maxX);x++)for(let y=Math.max(range.minY,full.minY);y<=Math.min(range.maxY,full.maxY);y++){
   let e=grid.getTileCoordExtent([z,x,y]);if(margin)e=buffer(e,margin*getWidth(e))
   if(overlaps(e,extent)&&accept(z,x,y))result.add(`${z}/${x}/${y}`)
  }
 }
 return result
}
async function collect(region){const out=new Set();for await (const [z,x,y] of regionTiles(region))out.add(`${z}/${x}/${y}`);return out}

test('a Web Mercator view: exact count and tiles match brute force',async()=>{
 const extent=transformExtent([9.1,61.2,9.6,61.45],'EPSG:4326','EPSG:3857')
 const region=tileRegion(tiles(),{extent,projection:mercator,resolution:20})
 const expected=bruteForce(extent),{total,exact}=await countTiles(region)
 assert.equal(exact,true);assert.equal(total,expected.size)
 assert.deepEqual([...await collect(region)].sort(),[...expected].sort())
})

test('a geographic view is triangulated into the Mercator grid',async()=>{
 const geographic=getProjection('EPSG:4326'),view=[9.1,61.2,9.6,61.45]
 const region=tileRegion(tiles(),{extent:view,projection:geographic,resolution:0.0002})
 // Lon/lat rectangles are rectangles in Web Mercator too.
 const expected=bruteForce(transformExtent(view,'EPSG:4326','EPSG:3857')),{total}=await countTiles(region),listed=await collect(region)
 const missing=[...expected].filter(k=>!listed.has(k)),extra=[...listed].filter(k=>!expected.has(k))
 assert.ok(missing.length+extra.length<=expected.size*0.002,`missing ${missing.length}, extra ${extra.length} of ${expected.size}`)
 assert.equal(total,listed.size)
})

test('a view across the antimeridian wraps into both ends of the grid',async()=>{
 const left=transformExtent([179.5,60,180,60.3],'EPSG:4326','EPSG:3857'),width=getWidth(mercator.getExtent())
 const extent=[left[0],left[1],left[2]+(left[2]-left[0]),left[3]]
 const region=tileRegion(tiles({maxZoom:9}),{extent,projection:mercator,resolution:50})
 const expected=new Set([...bruteForce([left[0],left[1],left[2],left[3]],{maxZoom:9}),...bruteForce([left[0]-width+(left[2]-left[0]),left[1],left[2]-width+(left[2]-left[0]),left[3]],{maxZoom:9})])
 assert.deepEqual([...await collect(region)].sort(),[...expected].sort())
})

test('coverage: tiles where view and border meet',async()=>{
 // A disc as coverage: OUTSIDE/PARTIAL/INSIDE by tile extent.
 const centre=[1e6,8.6e6],radius=4e4
 const classify=([z,x,y])=>{const [a,b,c,d]=grid.getTileCoordExtent([z,x,y]),dx=Math.max(a-centre[0],0,centre[0]-c),dy=Math.max(b-centre[1],0,centre[1]-d);if(Math.hypot(dx,dy)>=radius)return OUTSIDE;const far=Math.max(...[[a,b],[a,d],[c,b],[c,d]].map(([x,y])=>Math.hypot(x-centre[0],y-centre[1])));return far<radius?INSIDE:PARTIAL}
 const classifyExtent=([a,b,c,d])=>{const dx=Math.max(a-centre[0],0,centre[0]-c),dy=Math.max(b-centre[1],0,centre[1]-d);if(Math.hypot(dx,dy)>=radius)return OUTSIDE;return Math.max(...[[a,b],[a,d],[c,b],[c,d]].map(([x,y])=>Math.hypot(x-centre[0],y-centre[1])))<radius?INSIDE:PARTIAL}
 const extent=[centre[0]-3e4,centre[1]-6e4,centre[0]+8e4,centre[1]+2e4]
 const region=tileRegion(tiles({coverage:{classify,classifyExtent}}),{extent,projection:mercator,resolution:20})
 // Used where tile, view and disc meet: the disc reaches tile ∩ view.
 const expected=bruteForce(extent,{accept:(z,x,y)=>{const t=grid.getTileCoordExtent([z,x,y]),a=Math.max(t[0],extent[0]),b=Math.max(t[1],extent[1]),c=Math.min(t[2],extent[2]),d=Math.min(t[3],extent[3]);return Math.hypot(Math.max(a-centre[0],0,centre[0]-c),Math.max(b-centre[1],0,centre[1]-d))<radius}})
 assert.equal((await countTiles(region)).total,expected.size)
 assert.deepEqual([...await collect(region)].sort(),[...expected].sort())
})

test('a margin adds the neighbours of every tile (steepness)',async()=>{
 const extent=transformExtent([9.1,61.2,9.3,61.3],'EPSG:4326','EPSG:3857')
 const region=tileRegion(tiles({margin:1,maxZoom:11}),{extent,projection:mercator,resolution:20})
 const expected=bruteForce(extent,{margin:1,maxZoom:11})
 assert.deepEqual([...await collect(region)].sort(),[...expected].sort())
})

test('large regions are estimated close to the exact count',async()=>{
 const extent=transformExtent([5,58,12,63],'EPSG:4326','EPSG:3857')
 const centre=[9e5,8.3e6],radius=2.5e5
 const classify=([z,x,y])=>{const [a,b,c,d]=grid.getTileCoordExtent([z,x,y]),dx=Math.max(a-centre[0],0,centre[0]-c),dy=Math.max(b-centre[1],0,centre[1]-d);if(Math.hypot(dx,dy)>=radius)return OUTSIDE;const far=Math.max(...[[a,b],[a,d],[c,b],[c,d]].map(([x,y])=>Math.hypot(x-centre[0],y-centre[1])));return far<radius?INSIDE:PARTIAL}
 const classifyExtent=([a,b,c,d])=>{const dx=Math.max(a-centre[0],0,centre[0]-c),dy=Math.max(b-centre[1],0,centre[1]-d);if(Math.hypot(dx,dy)>=radius)return OUTSIDE;return Math.max(...[[a,b],[a,d],[c,b],[c,d]].map(([x,y])=>Math.hypot(x-centre[0],y-centre[1])))<radius?INSIDE:PARTIAL}
 const region=tileRegion(tiles({coverage:{classify,classifyExtent}}),{extent,projection:mercator,resolution:200})
 const exact=await countTiles(region,{budget:Infinity}),estimate=await countTiles(region,{budget:150})
 assert.equal(exact.exact,true);assert.equal(estimate.exact,false)
 assert.ok(Math.abs(estimate.total-exact.total)<=exact.total*0.05,`estimate ${estimate.total} vs ${exact.total}`)
})

test('bit planes count and list rectangles like brute force',()=>{
 const plane=new BitPlane(),bits=new Set();let seed=7;const random=()=>(seed=(seed*16807)%2147483647)/2147483647
 for(let i=0;i<3000;i++){const x=Math.floor(random()*700)-100,y=Math.floor(random()*600);plane.set(x,y);bits.add(`${x}/${y}`)}
 for(let i=0;i<200;i++){
  const minX=Math.floor(random()*800)-150,minY=Math.floor(random()*700)-50,maxX=minX+Math.floor(random()*400),maxY=minY+Math.floor(random()*300)
  const expected=[...bits].filter(k=>{const [x,y]=k.split('/').map(Number);return x>=minX&&x<=maxX&&y>=minY&&y<=maxY})
  assert.equal(plane.countRect(minX,minY,maxX,maxY),expected.length)
  assert.deepEqual([...plane.tilesInRect(minX,minY,maxX,maxY)].map(p=>p.join('/')).sort(),expected.sort())
 }
})

test('stored tiles of a region: counted and listed via the index; persisted masks round-trip',async()=>{
 const extent=transformExtent([9.1,61.2,9.6,61.45],'EPSG:4326','EPSG:3857')
 const region=tileRegion(tiles(),{extent,projection:mercator,resolution:20})
 const index=new StoredTileIndex(),inRegion=[]
 let seed=3;const random=()=>(seed=(seed*16807)%2147483647)/2147483647
 // Stored tiles: part of the region, plus tiles elsewhere.
 for await (const coord of regionTiles(region))if(random()<0.3){index.add(...coord);inRegion.push(coord.join('/'))}
 for(let i=0;i<500;i++){const z=Math.floor(random()*13),n=2**z;index.add(z,Math.floor(random()*n),Math.floor(random()*n))}
 const expected=[...bruteForce(extent)].filter(k=>index.has(...k.split('/').map(Number)))
 assert.ok(expected.length>=inRegion.length)
 assert.equal(await countStored(region,index),expected.length)
 const listed=[];for await (const c of storedTiles(region,index))listed.push(c.join('/'))
 assert.deepEqual(listed.sort(),expected.sort())
 const restored=StoredTileIndex.fromBlocks(index.blockKeys().map(key=>[key,index.block(key).slice().buffer]))
 assert.equal(restored.count,index.count)
 assert.equal(await countStored(region,restored),expected.length)
})
