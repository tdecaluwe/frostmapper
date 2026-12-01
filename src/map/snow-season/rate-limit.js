// Pacing and backoff for NVE archive downloads, shared by every tab: a small
// record in localStorage (persists across reloads; other tabs see changes).
// Downloads themselves are serialised across tabs by a Web Lock in the
// collection job (collect-job.js); this decides when the next may start.
//
//   until     no download before this (cooldown after failures)
//   next      no download before this (spacing between downloads)
//   failures  consecutive transient failures
import {abortableWait} from './download-gate.js?v=snow-serial-v6'

const KEY='frostmapper.snow.rate'

export class SnowRateLimit{
 constructor({storage=globalThis.localStorage,now=Date.now,wait=abortableWait,random=Math.random,spacingMs=250}={}){
  Object.assign(this,{storage,now,wait,random,spacingMs});this.memory={until:0,next:0,failures:0}
 }
 read(){
  try{const value=JSON.parse(this.storage?.getItem(KEY)??'null');if(value&&typeof value==='object')this.memory={until:+value.until||0,next:+value.next||0,failures:+value.failures||0}}catch{/* Unavailable storage: this tab's record. */}
  return {...this.memory}
 }
 write(value){
  this.memory={until:value.until||0,next:value.next||0,failures:value.failures||0}
  try{this.storage?.setItem(KEY,JSON.stringify(this.memory))}catch{/* Memory only. */}
 }
 /** Resolves when a download may start, and reserves the spacing after it. */
 async slot(signal){
  for(;;){
   const state=this.read(),delay=Math.max(state.until,state.next)-this.now()
   if(delay<=0){this.write({...state,next:this.now()+this.spacingMs});return}
   // Re-read after at most a minute: another tab may have changed the record.
   await this.wait(Math.min(delay,60000),signal)
  }
 }
 /** A download's outcome: {ok} or {ok:false, transient, status, retryAfter}. */
 record({ok,transient=false,status=null,retryAfter=null}){
  const state=this.read()
  if(ok){this.write({...state,until:0,failures:0});return}
  if(!transient)return
  const failures=state.failures+1,base=status===429?30000:status>=500?5000:1000
  const delay=retryAfter??Math.min(300000,base*2**Math.min(5,failures-1))
  this.write({...state,failures,until:Math.max(state.until,this.now()+delay+this.random()*Math.min(1000,delay*.1))})
 }
 /** Milliseconds until downloads may resume (0 when they may now). */
 cooldown(){return Math.max(0,this.read().until-this.now())}
}
