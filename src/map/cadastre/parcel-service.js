import WFS from 'ol/format/WFS.js'
import proj4 from 'proj4'
import {register} from 'ol/proj/proj4.js'
export const PARCEL_PROJECTION='EPSG:25833'
export const PARCEL_WMS='https://wms.geonorge.no/skwms1/wms.matrikkelkart'
const WFS_URL='https://wfs.geonorge.no/skwms1/wfs.matrikkelen-eiendomskart-teig'
const APP_NS='http://skjema.geonorge.no/SOSI/produktspesifikasjon/Matrikkelen-Eiendomskart-Teig/20211101'
proj4.defs(PARCEL_PROJECTION,'+proj=utm +zone=33 +ellps=GRS80 +units=m +no_defs');register(proj4)
export function parcelQuery(coordinate){
 if(coordinate.length!==2||!coordinate.every(Number.isFinite))throw new RangeError('Invalid parcel position')
 // Name the polygon explicitly: the feature also contains a representative
 // point, whose location must not determine whether a parcel is selected.
 const filter=`<fes:Filter xmlns:fes="http://www.opengis.net/fes/2.0" xmlns:gml="http://www.opengis.net/gml/3.2" xmlns:app="${APP_NS}"><fes:Intersects><fes:ValueReference>app:område</fes:ValueReference><gml:Point srsName="urn:ogc:def:crs:EPSG::25833"><gml:pos>${coordinate.join(' ')}</gml:pos></gml:Point></fes:Intersects></fes:Filter>`
 const url=new URL(WFS_URL);url.search=new URLSearchParams({service:'WFS',version:'2.0.0',request:'GetFeature',typenames:'app:Teig',srsName:'urn:ogc:def:crs:EPSG::25833',count:'100',filter});return url.href
}
/** Native geometries are kept in a small session LRU, independent of the view. */
export class ParcelService{
 constructor({fetchImpl=(...args)=>fetch(...args),maximum=24}={}){this.fetch=fetchImpl;this.maximum=maximum;this.cache=new Map();this.format=new WFS({version:'2.0.0'})}
 async at(coordinate,{signal}={}){
  for(const [key,features] of this.cache){
   const hit=features.filter(f=>f.getGeometry().intersectsCoordinate(coordinate))
   if(hit.length){this.cache.delete(key);this.cache.set(key,features);return hit}
  }
  const response=await this.fetch(parcelQuery(coordinate),{signal:AbortSignal.any([signal,AbortSignal.timeout(20000)].filter(Boolean))})
  if(!response.ok)throw new Error(`Parcel service: HTTP ${response.status}`)
  const xml=new DOMParser().parseFromString(await response.text(),'application/xml')
  if(xml.getElementsByTagName('parsererror').length)throw new Error('Invalid parcel response')
  if(xml.getElementsByTagNameNS('*','ExceptionText').length||xml.getElementsByTagNameNS('*','ServiceException').length)throw new Error('Parcel service could not complete the query')
  if(xml.documentElement.localName!=='FeatureCollection')throw new Error('Unexpected parcel response')
  const features=this.format.readFeatures(xml,{dataProjection:PARCEL_PROJECTION,featureProjection:PARCEL_PROJECTION}).filter(f=>{
   const polygon=f.get('område');if(!polygon||!['Polygon','MultiPolygon'].includes(polygon.getType?.()))return false
   f.setGeometryName('område');return polygon.intersectsCoordinate(coordinate)
  })
  signal?.throwIfAborted()
  if(features.length){this.cache.set(coordinate.join('/'),features);while(this.cache.size>this.maximum)this.cache.delete(this.cache.keys().next().value)}
  return features
 }
}
export function parcelDetails(feature){
 const p=feature.getProperties(),units=Array.isArray(p.matrikkelenhet)?p.matrikkelenhet:[p.matrikkelenhet],area=Number(p.teigareal?.Areal?.lagretBeregnetAreal??p.teigareal?.lagretBeregnetAreal)
 return {number:p.matrikkelnummerTekst||'Parcel',municipality:[p.kommunenavn,p.kommunenummer].filter(Boolean).join(' · '),
  names:units.map(u=>u?.Matrikkelenhet?.bruksnavn??u?.bruksnavn).filter(v=>typeof v==='string'&&v.trim()).join(', '),
  area:Number.isFinite(area)&&area>0?area:null,quality:p.noyaktighetsklasseTeig||null,disputed:p.tvist===true||p.tvist==='true',id:p.uuidTeig||p.identTeig?.IdentTeig?.teigId||feature.getId()}
}
