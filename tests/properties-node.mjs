import {waitForBranchPages} from '../tools/wait-for-branch-pages.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {searchPage,listing,adDetails,positionCoordinates,precisePositionCoordinates} from '../tools/finn/extract.mjs'
import {resolveLocation} from '../tools/finn/locations.mjs'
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
test('missing and area-only locations stay unknown; detail pins and verified cached pins take priority',()=>{
 for(const position of [{lat:0,lon:0},{lat:62,lon:''},{lat:null,lon:7},{lat:NaN,lon:7}])assert.equal(positionCoordinates(position),null)
 assert.equal(precisePositionCoordinates({lat:62,lon:7,accuracy:5}),null)
 const missing={...ad(1),coordinates:undefined};assert.equal(searchPage(search([missing])).ads.length,1);assert.equal(listing(missing).geometry,null)
 const known=listing(missing,detail);assert.deepEqual(known.geometry.coordinates,[7,62]);assert.equal(known.properties.locationRecovered,true)
 const cached=listing({...ad(1),coordinates:{lat:61,lon:8}},null,known);assert.deepEqual(cached.geometry.coordinates,[7,62])
 const noSize={...detail};delete noSize.size;assert.equal(adDetails(html({ad:noSize})).plot.area,50000)
})
test('location recovery accepts an exact unique address, not fuzzy or ambiguous matches',async()=>{
 const d={location:{streetAddress:'Exampleveien 9A',postalCode:'1234'}},address={postnummer:'1234',nummer:9,bokstav:'A',adressenavn:'Exampleveien',adresseid:'a1',adressetekst:'Exampleveien 9A',representasjonspunkt:{lat:62,lon:7}}
 const recovered=await resolveLocation(d,async()=>({metadata:{totaltAntallTreff:1},adresser:[address]}));assert.equal(recovered.source,'kartverket-address');assert.deepEqual(recovered.coordinates,[7,62])
 assert.equal(await resolveLocation(d,async()=>({metadata:{totaltAntallTreff:2},adresser:[address,address]})),null)
 assert.equal(await resolveLocation(d,async()=>({metadata:{totaltAntallTreff:1},adresser:[{...address,nummer:10}]})),null)
 const feature=listing({...ad(1),coordinates:null},null,null,recovered);assert.equal(feature.properties.locationEstimated,true);assert.equal(feature.properties.locationSource,'kartverket-address')
})
test('cadastral fallback uses a single identified main parcel, never an average of ambiguous parcels',async()=>{
 const d={cadastres:[{municipalityNumber:1875,landNumber:35,titleNumber:17}]},properties={kommunenummer:'1875',gardsnummer:35,bruksnummer:17,festenummer:0,seksjonsnummer:0,'hovedområde':true,lokalid:123},feature={type:'Feature',properties,geometry:{type:'Point',coordinates:[15.5,68.1]}}
 const recovered=await resolveLocation(d,async()=>({features:[feature]}));assert.equal(recovered.source,'kartverket-parcel');assert.deepEqual(recovered.coordinates,[15.5,68.1])
 assert.equal(await resolveLocation(d,async()=>({features:[feature,feature]})),null)
 assert.equal(await resolveLocation(d,async()=>({features:[{...feature,properties:{...properties,bruksnummer:18}}]})),null)
 assert.equal(await resolveLocation({cadastres:[...d.cadastres,{municipalityNumber:1875,landNumber:35,titleNumber:18}]},async()=>{throw new Error('must not guess among property IDs')}),null)
})
test('missing locations are enriched first, unresolved listings remain null geometry and are not retried every run',async()=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'location-test-')),stateFile=path.join(dir,'cache/finn.json'),output=path.join(dir,'properties.d/finn.geojson');let calls=[]
 const missing={...ad(2),coordinates:{lat:0,lon:0,accuracy:5}},normal={...ad(1),area_plot:{size:1000000}}
 try{
  const fetchImpl=async url=>{url=new URL(url);if(url.hostname==='images.finncdn.no')return new Response(new Uint8Array([1]),{headers:{'Content-Type':'image/webp'}});if(url.pathname.endsWith('search.html'))return new Response(search([normal,missing]));calls.push(url.searchParams.get('finnkode'));return new Response(html({ad:detail}))}
  const first=await new FinnCollector({fetchImpl,spacingMs:0,detailLimit:1,stateFile,output}).run();assert.deepEqual(calls,['2']);assert.equal(first.metadata.recoveredLocations,1);assert.equal(first.features.find(f=>f.properties.sourceId==='2').properties.locationSource,'finn-detail')
  const unresolved={...ad(3),coordinates:null},coarse={...detail,location:{position:{lat:62,lng:7,accuracy:5}},cadastres:[]};calls=[]
  const fetchMissing=async url=>{url=new URL(url);if(url.hostname==='images.finncdn.no')return new Response(new Uint8Array([1]),{headers:{'Content-Type':'image/webp'}});if(url.pathname.endsWith('search.html'))return new Response(search([unresolved]));calls.push('detail');return new Response(html({ad:coarse}))}
  const options={fetchImpl:fetchMissing,spacingMs:0,detailLimit:1,stateFile,output},second=await new FinnCollector(options).run();assert.equal(second.features[0].geometry,null);assert.equal(second.metadata.unlocated,1)
  await new FinnCollector(options).run();assert.equal(calls.length,1)
  const merged=await mergeProperties(path.dirname(output),path.join(dir,'site/out.geojson'));assert.equal(merged.features[0].geometry,null)
 }finally{await fs.rm(dir,{recursive:true,force:true})}
})
test('logarithmic minimum land area and snow filters include exact boundaries',()=>{
 assert.equal(hectaresFromSlider(0),1);assert.equal(hectaresFromSlider(100),10);assert.equal(hectaresFromSlider(300),1000)
 const p={plotAreaM2:10000};assert.equal(filterProperty(p,{minimumHa:1}),true);assert.equal(filterProperty(p,{minimumHa:1.001}),false)
 assert.equal(filterProperty(p,{minimumDays:100},{days:100}),true);assert.equal(filterProperty(p,{minimumDays:100},{days:99}),false);assert.equal(filterProperty(p,{minimumDays:100}),false);assert.equal(filterProperty(p,{minimumDays:100,includeUnknown:true}),true)

})
test('collector includes eligible sale categories, deduplicates and keeps their detail URLs',async()=>{
 const requests=[]
 const cabin={...ad(2),canonical_url:'https://www.finn.no/realestate/leisuresale/ad.html?finnkode=2'}
 const plot={...ad(3),canonical_url:'https://www.finn.no/realestate/plots/ad.html?finnkode=3'}
 const farm={...ad(4),canonical_url:'https://www.finn.no/realestate/businesssale/ad.html?finnkode=4',area_plot:{size:10000}}
 const abroad={...ad(8),canonical_url:'https://www.finn.no/realestate/abroad/ad.html?finnkode=8',price_suggestion:{amount:800000,currency_code:'NOK'}}
 const categoryAds={abroad:[abroad],homes:[ad(1)],leisuresale:[cabin],plots:[plot],leisureplots:[plot],businessplots:[ad(5)],businesssale:[farm,{...ad(6),area_plot:{size:9999}},{...ad(7),area_plot:null}]}
 const collector=new FinnCollector({spacingMs:0,fetchImpl:async url=>{
  requests.push(url)
  const category=url.pathname.split('/')[2]
  return new Response(search(categoryAds[category]))
 }})
 const {ads,searches}=await collector.inventory()
 assert.equal(requests.length,7)
 assert.ok(requests.slice(0,-1).every(url=>url.searchParams.get('plot_area_from')==='10000'))
 assert.equal(requests.at(-1).searchParams.has('plot_area_from'),false)
 assert.deepEqual(ads.map(ad=>ad.id),['1','2','3','5','8','4'])
 assert.deepEqual(listing(ads[2]).properties.searchCategories,['plots','leisureplots'])
 assert.equal(listing(ads[1]).properties.url,cabin.canonical_url)
 assert.equal(listing(ads.at(-1)).properties.url,farm.canonical_url)
 const cabinAbroad=listing(ads.find(ad=>ad.id==='8'),{...detail,price:{suggestion:72000,total:75000,currency:'EUR'}})
 assert.equal(cabinAbroad.properties.isAbroad,true)
 assert.equal(cabinAbroad.properties.url,abroad.canonical_url)
 assert.equal(cabinAbroad.properties.askingPriceNok,800000)
 assert.equal(cabinAbroad.properties.totalPriceNok,null)
 assert.equal(searches.at(-1).unknownAreaCount,1)
 assert.equal(listing({...cabin,canonical_url:'https://example.com/'}).properties.url,ad(2).canonical_url)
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
