/** Cooperative refreshes for already-loaded tiles. This queue does no network
 * loading; initial loads remain in OL's tile queue. Images are staged until a
 * batch is ready, with a bounded temporary canvas budget. */
export class TileRefreshQueue{
 constructor({budgetMs=4,maximumStagedBytes=32*1024*1024,onUpdate=()=>{},onError=()=>{},schedule=fn=>setTimeout(fn,0),cancel=id=>clearTimeout(id),now=()=>performance.now()}={}){
  Object.assign(this,{budgetMs,maximumStagedBytes,onUpdate,onError,schedule,cancel,now})
  this.jobs=new Set();this.prepared=new Set();this.inflight=0;this.generation=0;this.timer=null;this.notification=null;this.enabled=true;this.paused=false;this.disposed=false
 }
 get runnable(){return this.enabled&&!this.paused&&!this.disposed}
 accepts(tile){return this.runnable&&tile.refreshGeneration===this.generation&&!tile.disposed}
 enqueue(tile){if(!this.accepts(tile)||!tile.needsRefresh())return;this.jobs.add(tile);this.start()}
 dirty(tile){
  if(!this.accepts(tile)||this.notification!==null)return
  this.notification=this.schedule(()=>{this.notification=null;if(this.runnable)this.onUpdate()})
 }
 start(){if(this.runnable&&this.timer===null&&this.jobs.size)this.timer=this.schedule(()=>{this.timer=null;this.drain()})}
 drain(){
  if(!this.runnable)return
  const started=this.now()
  do{
   const tile=this.jobs.values().next().value;if(!tile)break
   this.jobs.delete(tile)
   if(!this.accepts(tile)||!tile.needsRefresh())continue
   try{const staged=tile.prepareRefresh();if(typeof staged?.then==='function')this.await(tile,staged);else if(staged)this.prepared.add(tile)}catch(error){this.onError(error)}
   if(this.stagedBytes()>=this.maximumStagedBytes)this.publish()
  }while(this.jobs.size&&this.now()-started<this.budgetMs)
  if(!this.jobs.size&&!this.inflight)this.publish()
  this.start()
 }
 // A refresh whose warp runs elsewhere: staged when it arrives (or discarded, if the queue moved on); the batch is published once none is left.
 await(tile,pending){
  this.inflight++
  pending.then(staged=>{if(!this.accepts(tile))tile.discardRefresh();else if(staged)this.prepared.add(tile)},error=>this.onError(error)).then(()=>{
   this.inflight--
   if(this.stagedBytes()>=this.maximumStagedBytes||(!this.jobs.size&&!this.inflight))this.publish()
   this.start()
  })
 }
 stagedBytes(){let bytes=0;for(const tile of this.prepared)bytes+=tile.stagedBytes;return bytes}
 publish(){
  let changed=false
  for(const tile of [...this.prepared]){
   if(!this.accepts(tile)){tile.discardRefresh();this.prepared.delete(tile);continue}
   // A source changed again while this batch was being prepared. Rebuild that
   // tile before committing it; never label an old image as the new revision.
   if(tile.needsRefresh()){this.jobs.add(tile);continue}
   changed=tile.publishRefresh()||changed;this.prepared.delete(tile)
  }
  if(changed)this.onUpdate()
 }
 remove(tile){this.jobs.delete(tile);if(this.prepared.delete(tile))tile.discardRefresh()}
 clearWork(){
  if(this.timer!==null)this.cancel(this.timer);if(this.notification!==null)this.cancel(this.notification)
  this.timer=this.notification=null
  for(const tile of this.prepared)tile.discardRefresh()
  this.prepared.clear();this.jobs.clear()
 }
 setEnabled(enabled){this.enabled=enabled;if(!enabled)this.clearWork()}
 setPaused(paused){this.paused=paused;if(paused)this.clearWork()}
 reset(){this.clearWork();this.generation++}
 dispose(){this.disposed=true;this.reset()}
}
