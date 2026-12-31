import {defaultSize,workerPool} from '../workers/pool.js?v=route-compulsory-cut-terminal-idle-release-active-v1'

const module=new URL('./tile-compression-worker.js?v=aventi-7a5b2e9e',import.meta.url).href
// Encoder speeds (aventi): lower is slower and gives smaller files. About
// DOUBLING less speed doubles the encode time.
const SLOWEST=.4,FASTEST=.8,DOUBLING=.2,MAX_PENDING=8

export function canCompressTiles(){
 return typeof Worker==='function'&&typeof OffscreenCanvas==='function'&&typeof createImageBitmap==='function'&&typeof WebAssembly==='object'
}

/** Encoding in the background on any free pool workers (their priority puts
 * other work first), as slow as the arrival rate allows. Falls back to the
 * original if encoding would hold up the download queue. */
export class TileCompression{
 constructor({submit=options=>workerPool().submit(options),lanes=Math.min(4,defaultSize())}={}){
  this.lanes=lanes
  this.submit=submit;this.pending=0;this.speed=SLOWEST;this.interval=null;this.previous=null;this.available=canCompressTiles()
 }
 async encode(blob,provider,signal){
  if(!this.available||signal.aborted||this.pending>=MAX_PENDING)return null

  const now=performance.now(),providerInterval=1000/provider.rate
  if(this.previous!==null){
   const interval=Math.min(providerInterval,now-this.previous)
   this.interval=this.interval===null?interval:.8*this.interval+.2*interval
  }
  this.previous=now
  const target=Math.max(15,.9*this.lanes*(this.interval??providerInterval))
  // One tile waiting is normal; only a longer queue than that calls for more speed.
  const speed=Math.min(FASTEST,this.speed+.08*Math.max(0,this.pending-this.lanes))
  const budget=Math.max(500,target*4)
  let job,timer,abort
  this.pending++
  try{
   job=this.submit({module,payload:{blob,speed,decibels:provider.decibels}})
   const result=await Promise.race([
    job.promise,
    new Promise(resolve=>{
     abort=()=>resolve(null)
     signal.addEventListener('abort',abort,{once:true})
     timer=setTimeout(abort,budget)
    })
   ])
   if(result?.unsupported)this.available=false
   if(!result){
    if(!signal.aborted)this.speed=Math.min(FASTEST,this.speed+DOUBLING)
    return null
   }
   const elapsed=performance.now()-now
   // Encode time grows exponentially as the speed falls.
   const change=DOUBLING*Math.log2(Math.max(elapsed,1)/target)
   this.speed=Math.max(SLOWEST,Math.min(FASTEST,this.speed+Math.max(-.15,Math.min(.15,change))))
   return result.blob??null
  }catch{
   return null
  }finally{
   clearTimeout(timer)
   if(abort)signal.removeEventListener('abort',abort)
   job?.cancel()
   this.pending--
  }
 }
}
