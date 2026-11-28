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
 for(const ad of all)if(ad?.canonical_url&&ad.coordinates&&/^\d+$/.test(String(ad.id)))ads.set(String(ad.id),ad)
 const meta=all.find(x=>x?.result_size&&x.paging)
 if(!meta||!Number.isFinite(meta.result_size.match_count))throw new Error('FINN search metadata missing')
 if(meta.result_size.match_count&&!ads.size)throw new Error('FINN search has results but no readable listings')
 return {ads:[...ads.values()],count:meta.result_size.match_count,pages:meta.paging.last??1,page:meta.paging.current??1}
}
const clean=value=>String(value??'').replace(/<[^>]*>/g,' ').replace(/&nbsp;|&#160;/g,' ').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim()
const number=value=>Number.isFinite(Number(value))&&value!==null?Number(value):null
const TYPES={Enebolig:'Detached house',Leilighet:'Apartment',Rekkehus:'Terraced house',Tomannsbolig:'Semi-detached house',Gårdsbruk:'Farm',Småbruk:'Smallholding',Hytte:'Cabin',Fritidsbolig:'Holiday home'}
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
export function listing(ad,detail=null,previous=null){
 const position=detail?.location?.position??ad.coordinates,lon=number(position?.lng??position?.lon),lat=number(position?.lat)
 if(lon===null||lat===null||lon< -180||lon>180||lat< -90||lat>90)return null
 const id=String(ad.id),cadastres=detail?.cadastres??[],plotAreaM2=number(detail?.plot?.area??ad.area_plot?.size)
 const p={source:'finn',sourceId:id,url:`https://www.finn.no/realestate/homes/ad.html?finnkode=${id}`,
  title:clean(ad.heading),address:clean(ad.location),propertyType:detail?.propertyType??ad.property_type_description,
  plotAreaM2,plotOwned:detail?.plot?.owned??null,plotMayBeShared:(detail?.propertyType??ad.property_type_description)==='Leilighet'||cadastres.some(c=>c.sectionNumber>0),
  livingAreaM2:number(detail?.size?.usable??ad.area_range?.size_from),bedrooms:number(detail?.bedrooms??ad.number_of_bedrooms),rooms:number(detail?.rooms),builtYear:number(detail?.constructionYear),
  askingPriceNok:number(detail?.price?.suggestion??ad.price_suggestion?.amount),totalPriceNok:number(detail?.price?.total??ad.price_total?.amount),
  ownershipType:detail?.ownershipType??ad.owner_type_description,broker:ad.organisation_name??null,localArea:ad.local_area_name??null,
  coordinateAccuracy:position?.accuracy??null,cadastres,facilities:detail?.facilities??[],energyLabel:detail?.energyLabel??null,
  floor:number(detail?.floor),annualMunicipalFeesNok:number(detail?.price?.municipalFees),sharedDebtNok:number(detail?.price?.collectiveDebt),
  descriptionLanguage:'en',descriptionKind:'structured-facts-summary',description:null,
  // Keep a short original excerpt and source link, not a mirror of the advert.
  originalExcerpt:clean(detail?.summaryUnsafe).split(/\s+/).slice(0,Math.max(0,25-clean(ad.heading).split(/\s+/).length)).join(' '),
  preview:previous?.properties?.preview??null,imageUrl:detail?.images?.[0]?.uri??ad.image_urls?.[0]??ad.image?.url??null,
  listedUpdatedAt:Number.isFinite(ad.timestamp)?new Date(ad.timestamp).toISOString():null,
  detailFetchedAt:detail?new Date().toISOString():previous?.properties?.detailFetchedAt??null}
 p.description=englishDescription(p)
 return {type:'Feature',id:`finn:${id}`,geometry:{type:'Point',coordinates:[lon,lat]},properties:p}
}
export function adDetails(html){
 const ad=objects(html).find(x=>x?.plot&&x.location&&x.propertyType&&x.size)
 if(!ad)throw new Error('FINN detail format changed: property facts missing')
 return ad
}
