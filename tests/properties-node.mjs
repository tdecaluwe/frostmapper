import {waitForBranchPages} from '../tools/wait-for-branch-pages.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {searchPage,listing,adDetails} from '../tools/finn/extract.mjs'
import {FinnCollector} from '../tools/finn/collect.mjs'
import {mergeProperties} from '../tools/properties-merge.mjs'
import {filterProperty,hectaresFromSlider} from '../src/map/properties/filters.js'
import {renderSnowTile} from '../src/map/snow-season/tile-renderer.js'
import {SnowRenderQueue} from '../src/map/snow-season/render-queue.js'
function html(object){
 const table=[]
 function write(v){if(v===undefined)return -7;const i=table.length;table.push(null);if(v&&typeof v==='object'){if(Array.isArray(v))table[i]=v.map(write);else{const out={};for(const [key,value]of Object.entries(v))out[`_${write(key)}`]=write(value);table[i]=out}}else table[i]=v;return i}
 write(object);return `<script>window.__reactRouterContext.streamController.enqueue(${JSON.stringify(JSON.stringify(table))})</script>`
}
const ad=id=>({id:String(id),canonical_url:`https://www.finn.no/realestate/homes/ad.html?finnkode=${id}`,coordinates:{lat:62,lon:7},heading:'Smallholding',location:'Example, Norway',property_type_description:'Småbruk',area_plot:{size:50000},price_suggestion:{amount:1500000},image_urls:['https://images.finncdn.no/dynamic/default/example.jpg']})
const search=ads=>html({result_size:{match_count:ads.length},paging:{current:1,last:1},ads})
const detail={plot:{area:50000,owned:true},location:{position:{lat:62,lng:7}},size:{usable:100},propertyType:'Småbruk',constructionYear:1950,bedrooms:3,price:{suggestion:1500000},cadastres:[],images:[{uri:'https://images.finncdn.no/dynamic/default/example.jpg'}],summaryUnsafe:'<b>A small example.</b>'}
test('safe hydration parsing finds structured listings and fails closed on schema drift',()=>{
 assert.equal(searchPage(search([ad(1)])).ads[0].id,'1');assert.equal(adDetails(html({ad:detail})).plot.area,50000)
 assert.throws(()=>searchPage('<script>alert(1)</script>'));assert.throws(()=>searchPage(html({result_size:{match_count:1},paging:{last:1},ads:[]})))
 const f=listing(ad(1),detail);assert.equal(f.id,'finn:1');assert.match(f.properties.description,/5 ha/);assert.match(f.properties.description,/Smallholding/);assert.equal(f.properties.plotAreaM2,50000)
})
test('logarithmic minimum land area and snow filters include exact boundaries',()=>{
 assert.equal(hectaresFromSlider(0),1);assert.equal(hectaresFromSlider(100),10);assert.equal(hectaresFromSlider(300),1000)
 const p={plotAreaM2:10000};assert.equal(filterProperty(p,{minimumHa:1}),true);assert.equal(filterProperty(p,{minimumHa:1.001}),false)
 assert.equal(filterProperty(p,{minimumDays:100},{days:100}),true);assert.equal(filterProperty(p,{minimumDays:100},{days:99}),false);assert.equal(filterProperty(p,{minimumDays:100}),false);assert.equal(filterProperty(p,{minimumDays:100,includeUnknown:true}),true)

})
test('collector resumes detail enrichment, embeds thumbnails, and merger cleans source files',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'property-test-'));let details=0,active=0,maximum=0
 const fetchImpl=async url=>{url=new URL(url);active++;maximum=Math.max(maximum,active);await Promise.resolve();active--
  if(url.hostname==='images.finncdn.no')return new Response(new Uint8Array([1,2,3]),{headers:{'Content-Type':'image/webp'}})
  if(url.pathname.endsWith('search.html'))return new Response(search([ad(1),ad(2)]))
  details++;return new Response(html({ad:detail}))
 }
 try{
  const stateFile=path.join(dir,'cache/finn.json'),output=path.join(dir,'properties.d/finn.geojson'),options={fetchImpl,spacingMs:0,stateFile,output}
  const first=await new FinnCollector({...options,detailLimit:1}).run();assert.equal(first.features.length,2);assert.equal(first.metadata.embeddedPreviews,1);assert.equal(details,1)
  const second=await new FinnCollector({...options,detailLimit:2}).run();assert.equal(second.metadata.embeddedPreviews,2);assert.equal(details,2);assert.equal(maximum,1)
  assert.match(second.features[0].properties.preview.dataUrl,/^data:image\/webp;base64,/)
  const result=await mergeProperties(path.dirname(output),path.join(dir,'site/properties.geojson'));assert.equal(result.features.length,2);await assert.rejects(fs.stat(path.dirname(output)));assert.ok((await fs.stat(path.join(dir,'site/properties.geojson.gz'))).size>0)
 }finally{await fs.rm(dir,{recursive:true,force:true})}
})
test('merger namespaces source IDs and refuses invalid/incomplete feeds without deleting input',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'property-merge-'))
 try{
  const f=listing(ad(1)),data={type:'FeatureCollection',metadata:{source:'finn',inventoryComplete:false},features:[f]};await fs.writeFile(path.join(dir,'finn.json'),JSON.stringify(data));await assert.rejects(mergeProperties(dir,path.join(dir,'out.json')),/Incomplete/);assert.ok(await fs.stat(path.join(dir,'finn.json')))
  data.metadata.inventoryComplete=true;await fs.writeFile(path.join(dir,'finn.json'),JSON.stringify(data));const hemnet=structuredClone(data);hemnet.metadata.source='hemnet';hemnet.features[0].properties.source='hemnet';await fs.writeFile(path.join(dir,'hemnet.json'),JSON.stringify(hemnet));const out=path.join(os.tmpdir(),`merged-${Date.now()}.json`),merged=await mergeProperties(dir,out);assert.deepEqual(merged.features.map(f=>f.id),['finn:1','hemnet:1']);await fs.rm(out);await fs.rm(`${out}.gz`)
 }finally{await fs.rm(dir,{recursive:true,force:true})}
})

test('artifact publishing waits for automatic branch deployment and skips Actions-only sites',async()=>{
 let reads=0,waits=0
 await waitForBranchPages({repository:'a/b',sha:'abc',token:'test',event:'push',wait:async()=>{waits++},fetchImpl:async url=>new Response(JSON.stringify(url.endsWith('/pages')?{build_type:'legacy'}:{workflow_runs:[{path:'dynamic/pages/pages-build-deployment',status:++reads<2?'in_progress':'completed'}]}))})
 assert.equal(waits,1);assert.equal(reads,2)
 await waitForBranchPages({event:'schedule',fetchImpl:()=>{throw new Error('unexpected request')}})
 await waitForBranchPages({repository:'a/b',sha:'abc',token:'test',event:'push',fetchImpl:async()=>new Response(JSON.stringify({build_type:'workflow'}))})
})
test('existing snow tiles retain numeric season-length pixels independently of their display metric',async()=>{
 const known=new Uint8Array(Math.ceil(111*111/8));known[0]=1
 const store={getChunk:async()=>({known}),value:(chunk,index,metric)=>metric==='length'?123.5:90}
 for(const metric of ['length','start','end']){
  const pixels=await renderSnowTile(store,{z:4,x:0,y:0,metric,includeSeasonLengths:true})
  assert.equal(pixels.seasonLengths.length,111*111);assert.equal(pixels.seasonLengths[0],123.5);assert.equal(Number.isNaN(pixels.seasonLengths[1]),true)
 }
 assert.equal((await renderSnowTile(store,{z:4,x:0,y:0,metric:'length'})).seasonLengths,undefined)
})
test('coalesced tile replies own their numeric pixel buffers',async()=>{
 const queue=new SnowRenderQueue(async()=>{const pixels=new Uint8ClampedArray(4);pixels.seasonLengths=new Float32Array([120]);return pixels}),request={z:4,x:0,y:0,metric:'length',includeSeasonLengths:true}
 const [a,b]=await Promise.all([queue.request(request),queue.request(request)])
 assert.equal(a.seasonLengths[0],120);assert.equal(b.seasonLengths[0],120);assert.notEqual(a.seasonLengths.buffer,b.seasonLengths.buffer)
})
