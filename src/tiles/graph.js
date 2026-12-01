// A graph of cached tile levels. A level's tiles are computed from tiles of
// other levels (its inputs) and kept in memory and, optionally, in a
// persistent store. A stored tile records its version; a derived tile's
// version is a hash of its inputs' versions, so a stored record is valid
// exactly while its inputs are unchanged. Nothing is ever marked dirty:
// changing a tile changes its version, which makes everything derived from it
// stale. Storage use is reported by walking the graph (graphStorage).
//
// TileGraph(Base) is a mixin, so drawn levels (OpenLayers sources) and data
// levels share it. Its methods are named for tiles (fetchTile, putTile,
// invalidateTiles...), clear of OpenLayers' own get/changed/load. A level
// defines:
//
//   tileInputs(key)        → [{level, key}] (or a promise of it): the tiles
//                            this one is computed from (none for a root level;
//                            a derived tile may also have none, e.g. an empty
//                            area). May depend on other levels' state, as long
//                            as those levels report changes to it through
//                            dependentTiles.
//   computeTile(key, values, {signal}) → value, from the inputs' values in
//                            order (a root level computes or loads its tiles
//                            itself; putTile stores one obtained otherwise)
//   dependentTiles(level, keys) → keys of this level that use those tiles of
//                            `level`. Required for every level with inputs:
//                            it is how changes reach memoized versions and
//                            cached values.
//
// and may override:
//
//   encodeTile(value, key) → the stored form of a value, and
//   decodeTile(stored, key) → the in-memory form back (default: the same),
//                            e.g. compact in storage, decoded for use. Either
//                            may return a promise.
//
// and calls initGraph(options) in its constructor:
//   name         shown in storage reports
//   store        persistent records (stores.js); none keeps memory only
//   memory       tiles kept in memory (0 for none, e.g. an OpenLayers source
//                whose layer caches tiles itself)
//   inputLevels  the levels this one reads, for the graph walk
//   root         whether tiles are original data, versioned when stored
//                (default: a level without inputLevels)
//   size(stored) bytes of a stored value, for storage reports (default:
//                estimated)

const cancelled=()=>Object.assign(new Error('Tile request cancelled'),{name:'AbortError'})

export function TileGraph(Base=class{}){
 return class extends Base{
  initGraph({name,store=null,memory=64,inputLevels=[],root=!inputLevels.length,size=estimateBytes}={}){
   this.graph={name:name??this.constructor.name,store,memoryLimit:memory,inputLevels,root,size,
    memory:new Map(),pending:new Map(),versions:new Map(),dependents:new Set(),listeners:new Set()}
   for(const level of inputLevels)level.graph.dependents.add(this)
  }
  tileInputs(){return []}
  dependentTiles(){return []}
  encodeTile(value){return value}
  decodeTile(stored){return stored}

  /** A root tile's own version (assigned when stored or computed), or for a
   * derived tile a hash of its inputs' versions; memoized until a change. */
  async tileVersion(key){
   const {versions}=this.graph
   if(versions.has(key))return versions.get(key)
   let version
   if(this.graph.root)version=(await this.graph.store?.get(key))?.version??null
   else version=await inputsVersion(await this.tileInputs(key))
   if(version!==null)versions.set(key,version)
   return version
  }

  /** The tile's value: from memory, the store (while valid) or computed.
   * Requests for one tile share one computation, cancelled only when every
   * caller has given up. */
  fetchTile(key,{signal}={}){
   if(signal?.aborted)return Promise.reject(cancelled())
   const {memory,pending}=this.graph
   if(memory.has(key)){const entry=memory.get(key);memory.delete(key);memory.set(key,entry);return Promise.resolve(entry.value)}
   let shared=pending.get(key)
   if(!shared){
    const controller=new AbortController()
    shared={controller,callers:0}
    shared.promise=this.loadTile(key,controller.signal).finally(()=>{if(pending.get(key)===shared)pending.delete(key)})
    shared.promise.catch(()=>{})
    pending.set(key,shared)
   }
   shared.callers++
   return new Promise((resolve,reject)=>{
    let settled=false
    const settle=()=>{if(settled)return false;settled=true;signal?.removeEventListener('abort',abort);shared.callers--;return true}
    const abort=()=>{if(!settle())return;reject(cancelled());if(shared.callers===0&&pending.get(key)===shared){pending.delete(key);shared.controller.abort()}}
    signal?.addEventListener('abort',abort,{once:true})
    shared.promise.then(value=>{if(settle())resolve(value)},error=>{if(settle())reject(error)})
   })
  }
  async loadTile(key,signal){
   const inputs=this.graph.root?[]:await this.tileInputs(key),{store}=this.graph
   if(store){
    const record=await store.get(key)
    if(record){const version=await this.tileVersion(key);if(version!==null&&record.version===version){const value=await this.decodeTile(record.value,key);this.rememberTile(key,value);return value}}
   }
   if(signal.aborted)throw cancelled()
   const values=await Promise.all(inputs.map(({level,key:input})=>level.fetchTile(input,{signal})))
   if(signal.aborted)throw cancelled()
   const value=await this.computeTile(key,values,{signal})
   if(signal.aborted)throw cancelled()
   // The version of the inputs just used (they may have been computed now);
   // a root tile computed here gets a new version of its own.
   const version=this.graph.root?newVersion():await inputsVersion(inputs)
   this.graph.versions.set(key,version)
   if(store)await this.storeTile(key,value,version)
   this.rememberTile(key,value)
   return value
  }
  rememberTile(key,value){
   const {memory,memoryLimit}=this.graph
   if(!memoryLimit)return
   memory.delete(key);memory.set(key,{value})
   while(memory.size>memoryLimit)memory.delete(memory.keys().next().value)
  }

  /** A root level stores a new value for a tile; everything derived from it
   * becomes stale. */
  async storeTile(key,value,version){
   const stored=await this.encodeTile(value,key)
   return this.graph.store.put(key,{version,value:stored,bytes:this.graph.size(stored)})
  }
  async putTile(key,value,version=newVersion()){
   if(this.graph.store)await this.storeTile(key,value,version)
   this.graph.versions.set(key,version)
   this.rememberTile(key,value)
   this.invalidateTiles([key],{keepVersions:true})
  }
  /** Tiles of this level changed: drop them from memory (and derived
   * versions), notify listeners, and pass the change on to dependents. */
  invalidateTiles(keys,{keepVersions=false}={}){
   if(!keys.length)return
   // putTile has already set these tiles' new values and versions.
   if(!keepVersions)for(const key of keys){this.graph.memory.delete(key);this.graph.versions.delete(key)}
   this.tilesChanged(keys)
   for(const dependent of this.graph.dependents){
    const affected=dependent.dependentTiles(this,keys)
    if(affected.length)dependent.invalidateTiles(affected)
   }
  }
  /** Override to react (an OpenLayers source refreshes); listeners by default. */
  tilesChanged(keys){for(const listener of this.graph.listeners)listener(keys)}
  onTilesChanged(listener){this.graph.listeners.add(listener);return ()=>this.graph.listeners.delete(listener)}

  /** {bytes,entries} this level keeps persistently. */
  async storageUsage(){return this.graph.store?await this.graph.store.usage():{bytes:0,entries:0}}
  async clearStorage(){this.graph.memory.clear();this.graph.versions.clear();await this.graph.store?.clear()}
 }
}

async function inputsVersion(inputs){
 return hash((await Promise.all(inputs.map(async ({level,key})=>`${level.graph.name}:${key}@${await level.tileVersion(key)}`))).join('|'))
}

/** The levels reachable from `roots` through their inputs, each once. */
export function reachableLevels(roots){
 const seen=new Set(),order=[]
 const visit=level=>{if(seen.has(level))return;seen.add(level);order.push(level);for(const input of level.graph.inputLevels)visit(input)}
 for(const root of roots)visit(root)
 return order
}

/** Storage by owner (e.g. a map layer): each owner's row sums the levels it
 * reaches, a level reached by several owners is marked shared, and the total
 * counts every level once. owners: [{id, levels:[roots]}]. */
export async function graphStorage(owners){
 const reached=new Map()
 for(const owner of owners)for(const level of reachableLevels(owner.levels)){if(!reached.has(level))reached.set(level,new Set());reached.get(level).add(owner.id)}
 const usage=new Map(await Promise.all([...reached.keys()].map(async level=>{try{return [level,await level.storageUsage()]}catch{return [level,null]}})))
 const rows=owners.map(owner=>{
  let bytes=0,entries=0,known=true;const levels=[]
  for(const level of reachableLevels(owner.levels)){
   const used=usage.get(level),shared=reached.get(level).size>1
   if(!used){known=false;levels.push({name:level.graph.name,bytes:null,entries:null,shared});continue}
   bytes+=used.bytes;entries+=used.entries;levels.push({name:level.graph.name,...used,shared})
  }
  return {id:owner.id,bytes:known?bytes:null,entries:known?entries:null,levels}
 })
 let total=0,complete=true
 for(const used of usage.values()){if(!used){complete=false;continue}total+=used.bytes}
 return {rows,total:complete?total:null}
}

export function estimateBytes(value){
 if(value==null)return 0
 if(value instanceof ArrayBuffer||ArrayBuffer.isView(value))return value.byteLength
 if(typeof Blob!=='undefined'&&value instanceof Blob)return value.size
 if(Array.isArray(value))return value.reduce((sum,item)=>sum+estimateBytes(item),0)
 if(typeof value==='object')return Object.values(value).reduce((sum,item)=>sum+estimateBytes(item),0)
 return typeof value==='string'?value.length*2:8
}

let versionCounter=0
// A version for a root tile, unique within and across sessions.
function newVersion(){return `${Date.now().toString(36)}.${(++versionCounter).toString(36)}.${Math.random().toString(36).slice(2,8)}`}
// 64-bit FNV-1a style hash of a string as 16 hex digits: input signatures
// stay short however deep the graph is.
export function hash(text){
 let h1=0x811c9dc5,h2=0x01000193
 for(let i=0;i<text.length;i++){const c=text.charCodeAt(i);h1=Math.imul(h1^c,0x01000193);h2=Math.imul(h2^c^(h1>>>16),0x01000193)}
 return (h1>>>0).toString(16).padStart(8,'0')+(h2>>>0).toString(16).padStart(8,'0')
}
