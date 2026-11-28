import {positionCoordinates} from './extract.mjs'
const normalize=value=>String(value??'').normalize('NFKC').toLocaleLowerCase('nb').replace(/[\s.,-]+/g,'')
/** Only unique exact-address or cadastral-main-parcel matches. Never guess a
 * location from the postcode/town centre, or average disjoint parcels. */
export async function resolveLocation(detail,getJson,{onError=()=>{}}={}){
 const address=detail?.location,street=address?.streetAddress,postcode=String(address?.postalCode??''),house=/^(.+?)\s+(\d+)\s*([a-zæøå]?)$/i.exec(street??'')
 if(house&&/^\d{4}$/.test(postcode)){
  const url=new URL('https://ws.geonorge.no/adresser/v1/sok');url.search=new URLSearchParams({sok:`${street}, ${postcode}`,fuzzy:'false',treffPerSide:'50',utkoordsys:'4258'})
  try{
   const data=await getJson(url),candidates=(data.adresser??[]).filter(a=>a.postnummer===postcode&&Number(a.nummer)===Number(house[2])&&normalize(a.bokstav)===normalize(house[3])&&normalize(a.adressenavn)===normalize(house[1]))
   if(candidates.length===1&&Number(data.metadata?.totaltAntallTreff??0)<=50){
    const a=candidates[0],coordinates=positionCoordinates(a.representasjonspunkt)
    if(coordinates)return {coordinates,source:'kartverket-address',note:'Estimated from an exact official address match.',evidence:{addressId:a.adresseid,address:a.adressetekst,postcode,verified:a.stedfestingverifisert??null}}
   }
  }catch(e){onError(e)}
 }
 const keys=new Map()
 for(const c of detail?.cadastres??[]){
  if(!Number.isInteger(c.municipalityNumber)||c.municipalityNumber<=0||!Number.isInteger(c.landNumber)||c.landNumber<=0||!Number.isInteger(c.titleNumber)||c.titleNumber<=0)continue
  const key={kommunenummer:String(c.municipalityNumber).padStart(4,'0'),gardsnummer:String(c.landNumber),bruksnummer:String(c.titleNumber),festenummer:String(c.leaseNumber??0),seksjonsnummer:String(c.sectionNumber??0)}
  keys.set(JSON.stringify(key),key)
 }
 if(keys.size===1){
  const key=[...keys.values()][0],url=new URL('https://api.kartverket.no/eiendom/v1/geokoding');url.search=new URLSearchParams({...key,utkoordsys:'4258'})
  try{
   const data=await getJson(url),features=(data.features??[]).filter(f=>f.geometry?.type==='Point'&&f.geometry.coordinates?.length===2&&String(f.properties?.kommunenummer)===key.kommunenummer&&Number(f.properties?.gardsnummer)===Number(key.gardsnummer)&&Number(f.properties?.bruksnummer)===Number(key.bruksnummer)&&Number(f.properties?.festenummer??0)===Number(key.festenummer)&&Number(f.properties?.seksjonsnummer??0)===Number(key.seksjonsnummer)),main=features.filter(f=>f.properties['hovedområde']===true),selected=features.length===1?features[0]:main.length===1?main[0]:null
   if(selected){
    const coordinates=positionCoordinates({lon:selected.geometry.coordinates[0],lat:selected.geometry.coordinates[1]})
    if(coordinates)return {coordinates,source:'kartverket-parcel',note:'Estimated from the registered property’s main parcel; not necessarily the building location.',evidence:{...key,parcelId:selected.properties.lokalid,boundaryQuality:selected.properties['nøyaktighetsklasseteig']??null,parcelCount:features.length}}
   }
  }catch(e){onError(e)}
 }
 return null
}
