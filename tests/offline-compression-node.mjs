import test from 'node:test'
import assert from 'node:assert/strict'
import {TileCompression} from '../src/offline/tile-compression.js'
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

test('encoding starts slowest, speeds up when it falls behind, and stays within 0.4 to 0.8',async()=>{
 let delay=0;const speeds=[]
 const compression=new TileCompression({lanes:1,submit:({payload})=>{
  speeds.push(payload.speed)
  return {promise:new Promise(resolve=>setTimeout(()=>resolve({blob:avif}),delay)),cancel(){}}
 }})
 compression.available=true
 const encode=()=>compression.encode(original,{rate:20},new AbortController().signal)
 await encode()
 delay=120;for(let i=0;i<5;i++)await encode()
 delay=0;for(let i=0;i<8;i++)await encode()
 assert.equal(speeds[0],.4)
 assert.equal(speeds[6],.8)
 assert.equal(speeds.at(-1),.4)
 assert.ok(speeds.every(speed=>speed>=.4&&speed<=.8))
})

test('encodes are free to run on any worker, each allowed the time of all lanes',async()=>{
 const jobs=[]
 const compression=new TileCompression({lanes:2,submit:job=>{
  jobs.push(job)
  return {promise:new Promise(resolve=>setTimeout(()=>resolve({blob:avif}),70)),cancel(){}}
 }})
 compression.available=true
 for(let i=0;i<4;i++)await compression.encode(original,{rate:20},new AbortController().signal)
 assert.ok(jobs.every(job=>!job.pinned&&!job.affinity&&job.payload.speed===.4))
})

test('each provider names the PSNR its tiles are encoded for',async()=>{
 const asked=[]
 const compression=new TileCompression({lanes:1,submit:({payload})=>{asked.push(payload.decibels);return {promise:Promise.resolve({blob:avif}),cancel(){}}}})
 compression.available=true
 for(const url of [topo,bas])await compression.encode(original,tileProvider(url),new AbortController().signal)
 assert.deepEqual(asked,[36,36])
})
