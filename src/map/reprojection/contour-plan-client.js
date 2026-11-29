// Cache contour masks prepared off-thread. Keep partial row batches private
// until a whole tile mask is complete, then notify only the tiles that were
// built without it, in a short batch. Only a few plans are in the worker at a
// time, so a burst of requests cannot build a long worker-side backlog.
export class ContourPlanClient {
 constructor({cacheSize=8192,refreshDelay=64,maxInFlight=8}={}){
  this.maxInFlight=maxInFlight;this.inFlight=0
  this.cache=new Map();this.completed=new Set();this.pending=new Set();this.jobs=new Map();this.records=new Map();this.atlases=new Set();this.watchers=new Map();this.finished=new Set();this.waiters=[];this.cacheSize=cacheSize;this.refreshDelay=refreshDelay;this.timer=null;this.pumpTimer=null
  try{
   this.worker=new Worker(new URL('./contour-plan-worker.js?v=antarctica-v1',import.meta.url),{type:'module'})
   this.worker.onmessage=event=>this.receive(event.data)
   this.worker.onerror=()=>this.fail()
  }catch{this.worker=null}
 }
 register(id,data){
  if(!this.worker)return
  this.atlases.add(id);this.worker.postMessage({type:'atlas',id,data})
 }
 peek(atlas,key){
  const fullKey=`${atlas}|${key}`
  if(this.cache.has(fullKey)){
   const spans=this.cache.get(fullKey);this.cache.delete(fullKey);this.cache.set(fullKey,spans)
   return {ready:!!spans,complete:this.completed.has(fullKey),spans}
  }
  if(this.pending.has(fullKey)){
   const record=this.records.get(fullKey),spans=this.partialSpans(record)
   return {ready:!!spans,complete:false,spans}
  }
  return null
 }
 whenIdle(){
  if(!this.pending.size&&!this.jobs.size&&this.timer===null)return Promise.resolve()
  return new Promise(resolve=>this.waiters.push(resolve))
 }
 enqueue(atlas,key,makeRequest,makeChildren=null){
  const fullKey=`${atlas}|${key}`,cached=this.peek(atlas,key);if(cached)return cached
  if(!this.worker){this.cache.set(fullKey,null);return {ready:false,complete:false,spans:null}}
  if(!this.pending.has(fullKey)){
   this.pending.add(fullKey);this.records.set(fullKey,{atlas,makeChildren,depth:0,partialPacked:new Int32Array(0),partialLength:0});this.jobs.set(fullKey,{atlas,key:fullKey,makeRequest,depth:0});this.schedulePump()
  }
  return {ready:false,complete:false,spans:null}
 }
 /** Calls `callback` once any of `keys` (atlas|key) finishes. Returns an
  * unsubscribe function. Notifications are batched by `refreshDelay`. */
 watch(keys,callback){
  for(const key of keys){let set=this.watchers.get(key);if(!set){set=new Set();this.watchers.set(key,set)}set.add(callback)}
  return ()=>{for(const key of keys){const set=this.watchers.get(key);if(set?.delete(callback)&&!set.size)this.watchers.delete(key)}}
 }
 notify(keys){
  const callbacks=new Set()
  for(const key of keys){const set=this.watchers.get(key);if(!set)continue;this.watchers.delete(key);for(const callback of set)callbacks.add(callback)}
  for(const callback of callbacks)callback()
 }
 schedulePump(){
  if(this.pumpTimer!==null||!this.jobs.size||this.inFlight>=this.maxInFlight)return
  this.pumpTimer=setTimeout(()=>{
   this.pumpTimer=null
   while(this.inFlight<this.maxInFlight){
    const job=this.jobs.values().next().value;if(!job)break
    this.jobs.delete(job.key)
    try{this.worker.postMessage({type:'plan',atlas:job.atlas,key:job.key,depth:job.depth,...job.makeRequest()});this.inFlight++}
    catch{this.finish(job.key,null,false)}
   }
  },0)
 }
 // Each posted plan ends with exactly one split, complete or failed message.
 settled(){this.inFlight=Math.max(0,this.inFlight-1);this.schedulePump()}
 scheduleRefresh(){
  if(this.timer!==null)return
  this.timer=setTimeout(()=>{
   this.timer=null
   const keys=[...this.finished];this.finished.clear()
   this.notify(keys)
   if(!this.pending.size&&!this.jobs.size){for(const resolve of this.waiters)resolve();this.waiters=[]}
  },this.refreshDelay)
 }
 receive(message){
  if(message.type==='atlas-error'){console.error('Contour atlas worker rejected data:',message.error);return}
  if(message.type==='chunk'){
   const record=this.records.get(message.key)
   if(!record)return
   this.appendPartial(record,message.spans)
   return
  }
  if(message.type==='split'||message.type==='complete'||message.type==='failed')this.settled()
  if(message.type==='split'){
   const record=this.records.get(message.key),children=record?.makeChildren?.()
   if(!record||record.depth>=4||!children?.length){this.finish(message.key,this.partialSpans(record),false);return}
   record.partialPacked=new Int32Array(0);record.partialLength=0
   record.children=new Array(children.length);record.offsets=children.map(child=>child.offset);record.remaining=children.length;record.failed=false
   for(let i=0;i<children.length;i++){
    const child=children[i],childKey=`${message.key}/split-${i}`
    this.pending.add(childKey);this.records.set(childKey,{atlas:record.atlas,parent:message.key,index:i,offset:child.offset,makeChildren:child.makeChildren,depth:record.depth+1,partialPacked:new Int32Array(0),partialLength:0})
    this.jobs.set(childKey,{atlas:record.atlas,key:childKey,depth:record.depth+1,makeRequest:()=>child.request})
   }
   this.schedulePump();return
  }
  if(message.type==='complete'){
   const record=this.records.get(message.key)
   this.complete(message.key,this.partialSpans(record),true);return
  }
  if(message.type==='failed'){
   const record=this.records.get(message.key)
   this.complete(message.key,this.partialSpans(record),false)
  }
 }
 complete(key,spans,complete){
  const record=this.records.get(key)
  if(record?.parent){
   this.pending.delete(key);this.records.delete(key)
   const parent=this.records.get(record.parent)
   if(parent){
    parent.children[record.index]=spans
    if(!complete)parent.failed=true
    parent.remaining--
    if(parent.remaining===0){
     const packed=[]
     for(let i=0;i<parent.children.length;i++){
      const child=parent.children[i],offset=parent.offsets[i]
      if(!child)continue
      for(let j=0;j<child.length;j+=4)packed.push(child[j]+offset[0],child[j+1]+offset[1],child[j+2],child[j+3])
     }
     const merged=packed.length?Int32Array.from(packed):null
     this.complete(record.parent,merged,!parent.failed)
    }else if(parent.parent&&spans){
     const translated=this.translate(spans,record.offset)
     this.appendPartial(parent,translated)
    }else if(!parent.parent&&spans){
     const translated=this.translate(spans,record.offset)
     this.appendPartial(parent,translated)
    }
   }
   return
  }
  this.finish(key,spans,complete)
 }
 translate(spans,offset){
  const result=new Int32Array(spans.length)
  for(let i=0;i<spans.length;i+=4){result[i]=spans[i]+offset[0];result[i+1]=spans[i+1]+offset[1];result[i+2]=spans[i+2];result[i+3]=spans[i+3]}
  return result
 }
 appendPartial(record,chunk){
  const required=record.partialLength+chunk.length
  if(record.partialPacked.length<required){
   const capacity=Math.max(required,record.partialPacked.length?record.partialPacked.length*2:256),packed=new Int32Array(capacity)
   packed.set(record.partialPacked.subarray(0,record.partialLength));record.partialPacked=packed
  }
  record.partialPacked.set(chunk,record.partialLength);record.partialLength=required
 }
 partialSpans(record){
  return record?.partialLength?record.partialPacked.subarray(0,record.partialLength):null
 }
 finish(key,spans,complete){
  if(!this.pending.delete(key))return
  // A partial plan is useful while it is progressing, but an exhausted or
  // failed plan must return to ordinary reprojection instead of caching a
  // permanently incomplete mask.
  if(!complete)spans=null
  this.records.delete(key);this.cache.set(key,spans)
  if(complete)this.completed.add(key);else this.completed.delete(key)
  while(this.cache.size>this.cacheSize){const oldest=this.cache.keys().next().value;this.cache.delete(oldest);this.completed.delete(oldest)}
  this.finished.add(key);this.scheduleRefresh()
 }
 fail(){
  if(!this.worker)return
  this.worker.terminate();this.worker=null;this.jobs.clear();this.records.clear();clearTimeout(this.pumpTimer);this.pumpTimer=null;this.inFlight=0
  for(const key of this.pending){this.cache.set(key,null);this.completed.delete(key)}
  this.pending.clear()
  clearTimeout(this.timer);this.timer=null;this.finished.clear()
  this.notify([...this.watchers.keys()])
  for(const resolve of this.waiters)resolve();this.waiters=[]
 }
}
