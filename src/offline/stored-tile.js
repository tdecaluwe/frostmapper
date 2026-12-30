// Reads (or looks up) one downloaded offline tile (tile-store.js, 'bodies') by its URL,
// without the network: its bytes, or null.
const DATABASE='frostmapper-offline'
let database=null
function open(){
 return database??=new Promise((resolve,reject)=>{
  const request=indexedDB.open(DATABASE,1)
  request.onupgradeneeded=()=>{const db=request.result;if(!db.objectStoreNames.contains('tiles'))db.createObjectStore('tiles',{keyPath:'id'});if(!db.objectStoreNames.contains('bodies'))db.createObjectStore('bodies',{keyPath:'url'})}
  request.onsuccess=()=>{const db=request.result;db.onversionchange=()=>{db.close();database=null};resolve(db)}
  request.onerror=()=>{database=null;reject(request.error)}
 })
}
async function ask(query,fallback){
 if(!globalThis.indexedDB)return fallback
 try{
  const db=await open()
  return await new Promise((resolve,reject)=>{const request=query(db.transaction('bodies').objectStore('bodies'));request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)})
 }catch{return fallback}
}
export const readStoredTile=async url=>(await ask(store=>store.get(url),null))?.body??null
export const hasStoredTile=async url=>await ask(store=>store.getKey(url),undefined)!==undefined
