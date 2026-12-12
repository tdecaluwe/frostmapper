import {workerPool} from '../workers/pool.js?v=responsive-v7'

const module=new URL('./tile-compression-worker.js?v=offline-avif-v1',import.meta.url).href
const MIN_SPEED=20,MAX_SPEED=50,MAX_PENDING=4

export function canCompressTiles(){
 return typeof Worker==='function'&&typeof OffscreenCanvas==='function'&&typeof createImageBitmap==='function'&&typeof WebAssembly==='object'
}

/** One background encoder. Adjust its effort to the arrival rate and fall
 * back to the original if encoding would hold up the download queue. */
export class TileCompression{
 constructor({submit=options=>workerPool().submit(options)}={}){
  this.submit=submit;this.pending=0;this.speed=35;this.interval=null;this.previous=null;this.available=canCompressTiles()
 }
 async encode(blob,provider,signal){
  if(!this.available||signal.aborted||this.pending>=MAX_PENDING)return null

  const now=performance.now(),providerInterval=1000/provider.rate
  if(this.previous!==null){
   const interval=Math.min(providerInterval,now-this.previous)
   this.interval=this.interval===null?interval:.8*this.interval+.2*interval
  }
  this.previous=now
  const target=Math.max(15,.75*(this.interval??providerInterval))
  const speed=Math.max(MIN_SPEED,this.speed-5*this.pending)
  const budget=Math.max(100,target*2)
  let job,timer,abort
  this.pending++
  try{
   job=this.submit({module,payload:{blob,speed},affinity:'offline-avif',pinned:true})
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
    this.speed=MIN_SPEED
    return null
   }
   const elapsed=performance.now()-now
   // Effort changes logarithmically along the encoder's speed scale.
   const adjustment=10*Math.log2(target/Math.max(elapsed,1))
   this.speed=Math.round(Math.max(MIN_SPEED,Math.min(MAX_SPEED,this.speed+Math.max(-8,Math.min(4,adjustment)))))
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
