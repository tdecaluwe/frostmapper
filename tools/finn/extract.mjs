// FINN's public React Router hydration data. Parse JSON references, never eval JS.
export function hydrationTables(html){
 const tables=[]
 for(const match of html.matchAll(/streamController\.enqueue\(("(?:\\.|[^"\\])*")\)/g)){
  try{const value=JSON.parse(JSON.parse(match[1]));if(Array.isArray(value))tables.push(value)}catch{}
 }
 if(!tables.length)throw new Error('FINN hydration format changed: no data table')
 return tables
}
export function objects(html){
 const result=[]
 for(const table of hydrationTables(html)){
  const memo=new Map()
  function read(index,depth=0){
   if(!Number.isInteger(index)||index<0||index>=table.length||depth>60)return null
   if(memo.has(index))return memo.get(index)
   const v=table[index]
   if(v===null||typeof v!=='object')return v
   if(Array.isArray(v)){
    if(typeof v[0]==='string')return null // Tagged objects are not listing data.
    const out=[];memo.set(index,out);for(const i of v)out.push(read(i,depth+1));return out
   }
   const out=Object.create(null);memo.set(index,out)
   for(const [key,i] of Object.entries(v))if(/^_\d+$/.test(key)&&typeof table[Number(key.slice(1))]==='string')out[table[Number(key.slice(1))]]=read(i,depth+1)
   return out
  }
  for(let i=0;i<table.length;i++)if(table[i]&&typeof table[i]==='object'&&!Array.isArray(table[i]))result.push(read(i))
 }
 return result
}
export function searchPage(html){
 const all=objects(html),ads=new Map()
 for(const ad of all)if(ad?.canonical_url&&typeof ad.heading==='string'&&/^\d+$/.test(String(ad.id)))ads.set(String(ad.id),ad)
 const meta=all.find(x=>x?.result_size&&x.paging)
 if(!meta||!Number.isFinite(meta.result_size.match_count))throw new Error('FINN search metadata missing')
 if(meta.result_size.match_count&&!ads.size)throw new Error('FINN search has results but no readable listings')
 return {ads:[...ads.values()],count:meta.result_size.match_count,pages:meta.paging.last??1,page:meta.paging.current??1}
}
const clean=value=>String(value??'').replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/g,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim()
const number=value=>(typeof value==='number'||typeof value==='string'&&value.trim()!=='')&&Number.isFinite(Number(value))?Number(value):null
export function positionCoordinates(position){
 const lon=number(position?.lng??position?.lon),lat=number(position?.lat)
 // This is the domestic Bolig search. Zero is FINN's missing-location sentinel,
 // not a valid Norwegian property location. Reject empty strings as well.
 return lon!==null&&lat!==null&&lon!==0&&lat!==0&&lon>=-180&&lon<=180&&lat>=-90&&lat<=90?[lon,lat]:null
}
export function precisePositionCoordinates(position){
 if(Number(position?.accuracy)===5)return null // FINN's area-level location.
 if(position?.mapImage)try{if(new URL(position.mapImage).searchParams.get('showPin')==='false')return null}catch{}
 return positionCoordinates(position)
}
export function featureCoordinates(feature){
 const c=feature?.geometry?.type==='Point'?feature.geometry.coordinates:null
 return c?.length===2?(feature.properties?.locationEstimated?positionCoordinates:precisePositionCoordinates)({lon:c[0],lat:c[1],accuracy:feature.properties?.coordinateAccuracy}):null
}
function listingUrl(ad,id){
 try {
  const url = new URL(ad.canonical_url, 'https://www.finn.no')
  const isAdPage = /^\/realestate\/(?:homes|leisuresale|plots|leisureplots|businesssale|businessplots|abroad|project|newbuildings)\/ad[.]html$/.test(url.pathname)
  if (url.origin === 'https://www.finn.no' && !url.username && !url.password && isAdPage && url.searchParams.get('finnkode') === id) return url.href
 } catch {}
 return `https://www.finn.no/realestate/homes/ad.html?finnkode=${id}`
}
const TYPES={Tomt:'Residential plot',Hyttetomt:'Cabin plot',Næringstomt:'Commercial plot','Gårdsbruk/Småbruk':'Farm or smallholding',Enebolig:'Detached house',Leilighet:'Apartment',Rekkehus:'Terraced house',Tomannsbolig:'Semi-detached house',Gårdsbruk:'Farm',Småbruk:'Smallholding',Hytte:'Cabin',Fritidsbolig:'Holiday home'}
export function englishDescription(p){
 const parts=[`${TYPES[p.propertyType]??p.propertyType??'Property'} in ${p.address||'Norway'}.`]
 if(p.plotAreaM2)parts.push(`Advertised plot: ${(p.plotAreaM2/10000).toLocaleString('en',{maximumFractionDigits:2})} ha${p.plotOwned===true?' (owned)':p.plotOwned===false?' (leasehold)':''}.`)
 if(p.livingAreaM2)parts.push(`Floor area: ${p.livingAreaM2} m².`)
 if(p.bedrooms)parts.push(`${p.bedrooms} bedrooms.`)
 if(p.builtYear)parts.push(`Built in ${p.builtYear}.`)
 if(p.askingPriceNok)parts.push(`Asking price: NOK ${p.askingPriceNok.toLocaleString('en')}.`)
 if(p.propertyType==='Leilighet'||p.sectionNumber>0)parts.push('The advertised plot may be shared with other units.')
 return parts.join(' ')
}
export function listing(ad,detail=null,previous=null,recovered=null){
 const detailPoint=precisePositionCoordinates(detail?.location?.position),searchPoint=precisePositionCoordinates(ad.coordinates),oldPoint=featureCoordinates(previous)
 const useOldDetail=!detailPoint&&oldPoint&&previous?.properties?.detailFetchedAt&&!previous.properties.locationEstimated
 const coordinates=detailPoint??recovered?.coordinates??(useOldDetail?oldPoint:null)??searchPoint??oldPoint
 const locationSource=detailPoint?'finn-detail':recovered?recovered.source:useOldDetail?(previous.properties.locationSource??'finn-detail'):searchPoint?'finn-search':oldPoint?(previous.properties.locationSource??'finn-cache'):null
 const fromOld=!detailPoint&&!recovered&&Boolean(useOldDetail||!searchPoint&&oldPoint)
 const position=detailPoint?detail.location.position:fromOld?null:ad.coordinates
 const id=String(ad.id),cadastres=detail?.cadastres??[],plotAreaM2=number(detail?.plot?.area??ad.area_plot?.size)
 const url=listingUrl(ad,id),searchCategories=ad.searchCategories??[]
 const isAbroad=searchCategories.includes('abroad')||new URL(url).pathname.startsWith('/realestate/abroad/')
 // FINN's search cards can show a converted NOK amount while overseas
 // detail pages quote local currency. Read only amounts identified as NOK.
 const detailPrice=detail?.price
 const nokDetail=detailPrice?.currency==='NOK'||(!isAbroad&&!detailPrice?.currency)?detailPrice:null
 const cardNok=price=>price?.currency_code==='NOK'||(!isAbroad&&!price?.currency_code)?price?.amount:null
 const p={source:'finn',sourceId:id,url,searchCategories,isAbroad,
  title:clean(ad.heading),address:clean(ad.location),propertyType:detail?.propertyType??ad.property_type_description,
  plotAreaM2,plotOwned:detail?.plot?.owned??null,plotMayBeShared:(detail?.propertyType??ad.property_type_description)==='Leilighet'||cadastres.some(c=>c.sectionNumber>0),
  livingAreaM2:number(detail?.size?.usable??ad.area_range?.size_from),bedrooms:number(detail?.bedrooms??ad.number_of_bedrooms),rooms:number(detail?.rooms),builtYear:number(detail?.constructionYear),
  askingPriceNok:number(nokDetail?.suggestion??cardNok(ad.price_suggestion)),totalPriceNok:number(nokDetail?.total??cardNok(ad.price_total)),
  ownershipType:detail?.ownershipType??ad.owner_type_description,broker:ad.organisation_name??null,localArea:ad.local_area_name??null,
  coordinateAccuracy:recovered?null:position?.accuracy??(fromOld?previous?.properties?.coordinateAccuracy:null)??null,
  locationSource,locationStatus:coordinates?'located':'unavailable',locationEstimated:Boolean(locationSource?.startsWith('kartverket-')),locationRecovered:!searchPoint&&Boolean(coordinates),
  locationNote:recovered?.note??(fromOld?previous?.properties.locationNote:null)??(detail&&!coordinates?(isAbroad?'FINN did not provide a precise pin.':'No reliable FINN pin or unambiguous registry match.'):null),locationEvidence:recovered?.evidence??(fromOld?previous?.properties.locationEvidence:null)??null,
  postalCode:detail?.location?.postalCode??previous?.properties?.postalCode??null,cadastres,facilities:detail?.facilities??[],energyLabel:detail?.energyLabel??null,
  floor:number(detail?.floor),annualMunicipalFeesNok:number(nokDetail?.municipalFees),sharedDebtNok:number(nokDetail?.collectiveDebt),
  descriptionLanguage:'en',descriptionKind:'structured-facts-summary',description:null,
  // Keep a short original excerpt and source link, not a mirror of the advert.
  originalExcerpt:clean(detail?.summaryUnsafe).split(/\s+/).slice(0,Math.max(0,25-clean(ad.heading).split(/\s+/).length)).join(' '),
  preview:previous?.properties?.preview??null,imageUrl:detail?.images?.[0]?.uri??ad.image_urls?.[0]??ad.image?.url??null,
  listedUpdatedAt:Number.isFinite(ad.timestamp)?new Date(ad.timestamp).toISOString():null,
  locationCheckedAt:detail?new Date().toISOString():previous?.properties?.locationCheckedAt??null,
  detailFetchedAt:detail?new Date().toISOString():previous?.properties?.detailFetchedAt??null}
 p.description=englishDescription(p)
 return {type:'Feature',id:`finn:${id}`,geometry:coordinates?{type:'Point',coordinates}:null,properties:p}
}
export function adDetails(html){
 const ad=objects(html).find(x=>x?.location&&x.propertyType&&(x.plot||x.price))
 if(!ad)throw new Error('FINN detail format changed: property facts missing')
 return ad
}
