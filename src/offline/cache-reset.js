// Empties the app's Cache Storage once ('frostmapper-*' caches: the app
// files of the service worker and the offline tiles of versions before
// 2026-12-19, which are now kept in IndexedDB, src/offline/tile-store.js).
//
// On an iPhone with ~1 GB of offline tiles in Cache Storage, Cache Storage
// stopped answering at all: the service worker's lookups never returned, and
// its saves never finished, which kept every update of the worker waiting.
// Emptying it once is meant to let it answer again; the service worker then
// stores the app's files afresh. The old offline tiles are deleted, not
// copied: those regions are downloaded again.
//
// Runs from the page, not the worker. Each step is recorded as it answers
// ('frostmapper.cacheReset', shown in the startup report), and every start
// tries again until it is done: a step that never answers shows where.
export const CACHE_RESET_KEY='frostmapper.cacheReset'

export function emptyCachesOnce({legacy=globalThis.caches,storage=globalThis.localStorage,now=()=>new Date().toISOString()}={}){
 if(!legacy||!storage)return Promise.resolve(null)
 let record;try{record=JSON.parse(storage.getItem(CACHE_RESET_KEY))}catch{record=null}
 record??={attempts:0,deleted:{}}
 if(record.done)return Promise.resolve(record)
 const save=()=>{try{storage.setItem(CACHE_RESET_KEY,JSON.stringify(record))}catch{}}
 record.attempts++;record.started=now();delete record.listed;delete record.error;save()
 return (async()=>{
  const names=(await legacy.keys()).filter(name=>name.startsWith('frostmapper-'))
  record.listed={at:now(),caches:names.length};save()
  for(const name of names){await legacy.delete(name);record.deleted[name]=now();save()}
  record.done=now();save()
  return {...record,justDone:true}
 })().catch(error=>{record.error=String(error?.message??error);save();return record})
}
