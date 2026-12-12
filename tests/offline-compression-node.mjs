import test from 'node:test'
import assert from 'node:assert/strict'
import {TileJobs} from '../src/offline/tile-jobs.js'
import {tileProvider,supportsTileCompression} from '../src/offline/tile-providers.js'
import {OUTSIDE,PARTIAL} from '../src/offline/tile-region.js'

const topo='https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/16/0/0.png'
const bas='https://tiles.arcgis.com/tiles/tPxy1hrFDhJfZ0Mf/arcgis/rest/services/Antarctica_and_the_Southern_Ocean/MapServer/tile/8/1/1'
const terrain='https://tiles.mapterhorn.com/15/0/0.webp'
const original=new Blob(['source'],{type:'image/png'})
const avif=new Blob(['av'],{type:'image/avif'})

test('offline compression is restricted to the two raster products',()=>{
 for(const url of [topo,bas])assert.equal(supportsTileCompression(tileProvider(url),url),true)
 for(const url of [terrain,topo.replace('/topo/','/toporaster/'),bas.replace('_Ocean','_Imagery')]){
  assert.equal(supportsTileCompression(tileProvider(url),url),false)
 }
})

test('offline download stores AVIF by the original URL and falls back to the source',async()=>{
 const stored=[]
 const store={put:(...args)=>stored.push(args)}
 let calls=0
 const jobs=new TileJobs({fetchImpl:async()=>new Response(original),compression:{
  encode:async()=>++calls===1?avif:null
 }})
 const signal=new AbortController().signal
 for(const url of [topo,bas,terrain]){
  assert.equal(await jobs.fetchInto(store,url,[16,0,0],tileProvider(url),signal),true)
 }
 assert.deepEqual(stored.map(([url,blob,type])=>[url,blob.size,type]),[
  [topo,avif.size,'image/avif'],[bas,original.size,'image/png'],[terrain,original.size,'image/png']
 ])
 assert.equal(calls,2)
})

test('downloads stop at zoom 16 even when passed a deeper tile region',async()=>{
 const fetched=[]
 const jobs=new TileJobs({fetchImpl:async url=>{fetched.push(url);return new Response(original)},compression:{encode:async()=>null}})
 const store={load:async()=>{},flush:async()=>{},has:()=>false,adopt:async()=>false,put:async()=>{}}
 const range={minX:0,maxX:0,minY:0,maxY:0,containsXY:(x,y)=>x===0&&y===0}
 const region={minZoom:15,maxZoom:18,rangeAt:()=>range,classify:(_z,x,y)=>x===0&&y===0?PARTIAL:OUTSIDE}
 const tiles={extraUrls:[],provider:tileProvider(terrain),url:(z,x,y)=>`https://tiles.mapterhorn.com/${z}/${x}/${y}.webp`}
 await jobs.download('terrain',{tiles,region,store,total:2})
 assert.deepEqual(fetched,['https://tiles.mapterhorn.com/15/0/0.webp','https://tiles.mapterhorn.com/16/0/0.webp'])
})
