import TileState from 'ol/TileState.js'
import {setTileBlob} from '../reprojection/worker-tile-load.js?v=warp-worker-v25'

const COVERAGE_BLOCK=16,CACHE_ENTRIES=128

// Esri responds with a JPEG placeholder and HTTP 200 for missing imagery.
// Its tilemap endpoint reports coverage in blocks of tiles at a given zoom.
export function imageryTileLoad(service){
 const coverage=new Map(),images=new Map()
 function remember(cache,key,load){
  const previous=cache.get(key)
  cache.delete(key)
  const entry=previous??load().catch(error=>{
   if(cache.get(key)===entry)cache.delete(key)
   throw error
  })
  cache.set(key,entry)
  if(cache.size>CACHE_ENTRIES)cache.delete(cache.keys().next().value)
  return entry
 }
 async function available(z,x,y){
  const size=Math.min(COVERAGE_BLOCK,2**z),left=Math.floor(x/size)*size,top=Math.floor(y/size)*size
  const key=`${z}/${top}/${left}/${size}/${size}`
  try{
   const {data,location,valid}=await remember(coverage,key,async()=>{
    const response=await fetch(`${service}/tilemap/${key}?f=json`)
    if(!response.ok)throw Error(`Imagery coverage HTTP ${response.status}`)
    return response.json()
   })
   if(!valid||!location||!Array.isArray(data))return true
   const col=x-location.left,row=y-location.top
   return !(col>=0&&col<location.width&&row>=0&&row<location.height&&data[row*location.width+col]===0)
  }catch{return true}
 }

 return async(tile,src)=>{
  // Use the canonical coordinates from the URL, including for wrapped worlds.
  const [,zoom,row,col]=new URL(src).pathname.match(/\/tile\/(\d+)\/(\d+)\/(\d+)$/)??[]
  const z=Number(zoom),x=Number(col),y=Number(row)
  try{
   for(let level=z;level>=0;level--){
    const scale=2**(z-level),px=Math.floor(x/scale),py=Math.floor(y/scale)
    if(!await available(level,px,py)){if(tile.disposed)return;continue}
    if(tile.disposed)return
    const url=`${service}/tile/${level}/${py}/${px}`
    const blob=await remember(images,url,async()=>{
     const response=await fetch(url)
     if(response.status===404||response.status===204)return null
     if(!response.ok)throw Error(`Imagery tile HTTP ${response.status}`)
     return response.blob()
    })
    if(tile.disposed)return
    if(!blob)continue
    if(level===z){setTileBlob(tile,blob);return}
    const bitmap=await createImageBitmap(blob)
    try{
     if(tile.disposed)return
     const canvas=document.createElement('canvas')
     canvas.width=bitmap.width;canvas.height=bitmap.height
     const width=bitmap.width/scale,height=bitmap.height/scale
     canvas.getContext('2d').drawImage(bitmap,(x%scale)*width,(y%scale)*height,width,height,0,0,canvas.width,canvas.height)
     tile.setImage(canvas)
    }finally{bitmap.close()}
    return
   }
   if(!tile.disposed)tile.setState(TileState.EMPTY)
  }catch{
   if(!tile.disposed)tile.setState(TileState.ERROR)
  }
 }
}
