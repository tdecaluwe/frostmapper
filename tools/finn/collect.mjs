import fs from 'node:fs/promises'
import path from 'node:path'
import {pathToFileURL} from 'node:url'
import {searchPage,adDetails,listing,precisePositionCoordinates,featureCoordinates} from './extract.mjs'
import {resolveLocation} from './locations.mjs'
const FILTERED_CATEGORIES = ['homes', 'leisuresale', 'plots', 'leisureplots', 'businessplots', 'abroad']
const INVENTORY_SCHEMA_VERSION = 3
const wait=ms=>new Promise(r=>setTimeout(r,ms))
/** Serial requests, bounded retries, and an independent state cache. */
export class FinnCollector{
 constructor({fetchImpl=fetch,spacingMs=900,detailLimit=200,minimumArea=10000,stateFile='.cache/properties/finn.json',output='properties.d/finn.geojson'}={}){Object.assign(this,{fetch:fetchImpl,spacingMs,detailLimit,minimumArea,stateFile,output});if(!Number.isInteger(detailLimit)||detailLimit<0||detailLimit>10000||!Number.isFinite(spacingMs)||spacingMs<0)throw new RangeError('Invalid FINN collector limits');this.lastRequest=0;this.state={};this.errors=[]}
 async request(url,{image=false}={}){
  for(let attempt=0;;attempt++){
   await wait(Math.max(0,this.lastRequest+this.spacingMs-Date.now()));this.lastRequest=Date.now()
   let r
   try{r=await this.fetch(url,{headers:{'User-Agent':'Frostmapper property collector (+https://github.com/tdecaluwe/frostmapper)',...(image?{Accept:'image/webp,image/jpeg'}:{})},signal:AbortSignal.timeout(45000)})}catch(e){if(attempt>=2)throw e;await wait(2000*2**attempt);continue}
   if(r.ok)return r
   if(![408,429,500,502,503,504].includes(r.status)||attempt>=2)throw new Error(`FINN HTTP ${r.status}`)
   const header=r.headers.get('Retry-After'),seconds=header===null?NaN:Number(header),date=Date.parse(header??'')
   await r.body?.cancel();await wait(Number.isFinite(seconds)?seconds*1000:Number.isFinite(date)?Math.max(0,date-Date.now()):Math.min(120000,5000*2**attempt))
  }
 }
 async inventory(){
  const found = new Map(), searches = []
  for (const category of [...FILTERED_CATEGORIES, 'businesssale']) {
   const supportsAreaFilter = category !== 'businesssale'
   const ranges = [[this.minimumArea, null]]
   while (ranges.length) {
    const [minimum, maximum] = ranges.shift()
    const url = new URL(`https://www.finn.no/realestate/${category}/search.html`)
    if (supportsAreaFilter) {
     url.searchParams.set('plot_area_from', minimum)
     if (maximum !== null) url.searchParams.set('plot_area_to', maximum)
    }

    const first = searchPage(await (await this.request(url)).text())
    // FINN caps paging at 50. Split searches with a supported area filter
    // into overlapping bands so exact boundary values remain eligible.
    if (first.count > first.pages * 50) {
     const midpoint = maximum === null ? minimum * 10 : Math.floor(Math.sqrt(minimum * maximum))
     if (!supportsAreaFilter || midpoint <= minimum || midpoint === maximum)
      throw new Error(`FINN ${category} search exceeds supported pagination`)
     ranges.unshift([minimum, midpoint], [midpoint, maximum])
     continue
    }

    const search = {category, url: url.href, reportedCount: first.count, eligibleCount: 0, unknownAreaCount: 0}
    const seen = new Set()
    const addPage = page => {
     for (const ad of page.ads) {
      const id = String(ad.id)
      if (seen.has(id)) continue
      seen.add(id)
      const area = ad.area_plot?.size
      if (!Number.isFinite(area) || area <= 0) search.unknownAreaCount++
      if (!Number.isFinite(area) || area < this.minimumArea) continue
      search.eligibleCount++
      const existing = found.get(id)
      if (!existing) {
       found.set(id, {...ad, searchCategories: [category]})
      } else if (!existing.searchCategories.includes(category)) {
       existing.searchCategories.push(category)
      }
     }
    }
    addPage(first)
    for (let page = 2; page <= first.pages; page++) {
     if (page % 10 === 0) console.log(`FINN ${category} page ${page}/${first.pages}`)
     url.searchParams.set('page', page)
     const next = searchPage(await (await this.request(url)).text())
     if (Number(next.page) !== page || !next.ads.length)
      throw new Error(`Incomplete FINN ${category} search at page ${page}`)
     addPage(next)
    }
    searches.push(search)
   }
  }
  if(!found.size)throw new Error('Refusing to replace listings with an empty inventory')
  return {ads:[...found.values()],searches}
 }
 async preview(url){
  if(!url)return null
  const image=new URL(url);if(image.hostname!=='images.finncdn.no')return null
  image.pathname=image.pathname.replace(/^\/dynamic\/[^/]+\//,'/dynamic/240w/')
  const r=await this.request(image,{image:true}),type=r.headers.get('Content-Type')?.split(';')[0]
  if(!['image/jpeg','image/png','image/webp'].includes(type))throw new Error('Unexpected preview format')
  const bytes=Buffer.from(await r.arrayBuffer());if(bytes.length>100000)throw new Error('Preview exceeds 100 kB budget')
  return {dataUrl:`data:${type};base64,${bytes.toString('base64')}`,width:240,sourceUrl:image.href}
 }
 async run(){
  try{this.state=JSON.parse(await fs.readFile(this.stateFile,'utf8'))}catch{}
  const {ads,searches}=await this.inventory(),ids=new Set(ads.map(a=>String(a.id)))
  for(const id of Object.keys(this.state))if(!ids.has(id))delete this.state[id]
  // Recover missing search locations before spending the batch on previews.
  const unlocated=ad=>!precisePositionCoordinates(ad.coordinates)&&!featureCoordinates(this.state[ad.id])
  ads.sort((a,b)=>Number(unlocated(b))-Number(unlocated(a))||Number(Boolean(this.state[a.id]?.properties.detailFetchedAt))-Number(Boolean(this.state[b.id]?.properties.detailFetchedAt))||Number(b.area_plot?.size??0)-Number(a.area_plot?.size??0))
  let attempts=0
  for(const ad of ads){
   const old=this.state[ad.id],stale=!old?.properties.detailFetchedAt||old.properties.listedUpdatedAt!==(Number.isFinite(ad.timestamp)?new Date(ad.timestamp).toISOString():null)||Date.now()-Date.parse(old.properties.detailFetchedAt)>7*86400000
   let feature=listing(ad,null,old)
   if(old?.properties.detailFetchedAt){const fresh=feature.properties;feature={...feature,properties:{...old.properties,url:fresh.url,searchCategories:fresh.searchCategories,isAbroad:fresh.isAbroad,title:fresh.title,askingPriceNok:fresh.askingPriceNok,totalPriceNok:fresh.totalPriceNok,locationSource:fresh.locationSource,locationStatus:fresh.locationStatus,locationEstimated:fresh.locationEstimated,locationRecovered:fresh.locationRecovered,locationNote:fresh.locationNote,locationEvidence:fresh.locationEvidence,coordinateAccuracy:fresh.coordinateAccuracy,locationCheckedAt:fresh.locationCheckedAt}}}
   const needsLocation=!feature.geometry&&(!old?.properties.locationCheckedAt||stale),needsPreview=Boolean(feature.geometry&&feature.properties.imageUrl&&!old?.properties.preview)
   if((needsLocation||stale||needsPreview)&&attempts<this.detailLimit){
    attempts++
    try{
     const detail=adDetails(await (await this.request(feature.properties.url)).text());feature=listing(ad,detail,old)
     if(!feature.geometry&&!feature.properties.isAbroad){const recovered=await resolveLocation(detail,async url=>(await this.request(url)).json(),{onError:e=>this.errors.push({id:String(ad.id),message:`Location lookup: ${e.message}`})});feature=listing(ad,detail,old,recovered)}
     if(!feature.properties.preview||old?.properties.imageUrl!==feature.properties.imageUrl)feature.properties.preview=await this.preview(feature.properties.imageUrl)
    }catch(e){this.errors.push({id:String(ad.id),message:e.message});console.warn(ad.id,e.message)}
   }
   this.state[ad.id]=feature
   if(attempts&&attempts%20===0&&this.savedAttempts!==attempts){await this.saveState();this.savedAttempts=attempts;console.log(`FINN detail attempts: ${attempts}/${this.detailLimit}`)}
  }
  await this.saveState()
  const features=Object.values(this.state),collection={type:'FeatureCollection',metadata:{source:'finn',generatedAt:new Date().toISOString(),minimumSourceAreaM2:this.minimumArea,searches,inventoryComplete:true,inventorySchemaVersion:INVENTORY_SCHEMA_VERSION,locationSchemaVersion:1,count:features.length,unlocated:features.filter(f=>!f.geometry).length,recoveredLocations:features.filter(f=>f.properties.locationRecovered).length,estimatedLocations:features.filter(f=>f.properties.locationEstimated).length,enriched:features.filter(f=>f.properties.detailFetchedAt).length,embeddedPreviews:features.filter(f=>f.properties.preview).length,errors:this.errors},features}
  await fs.mkdir(path.dirname(this.output),{recursive:true});await fs.writeFile(this.output,JSON.stringify(collection));await fs.writeFile(path.join(path.dirname(this.stateFile),'finn-source.geojson'),JSON.stringify(collection));console.log(JSON.stringify({...collection.metadata,errors:this.errors.length}));return collection
 }
 async saveState(){await fs.mkdir(path.dirname(this.stateFile),{recursive:true});await fs.writeFile(`${this.stateFile}.tmp`,JSON.stringify(this.state));await fs.rename(`${this.stateFile}.tmp`,this.stateFile)}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href)new FinnCollector({detailLimit:Number(process.env.FINN_DETAIL_LIMIT??200)}).run().catch(e=>{console.error(e);process.exitCode=1})
