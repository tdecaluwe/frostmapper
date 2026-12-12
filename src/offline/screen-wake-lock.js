// All active downloads share a screen lock. Downloads continue if the browser
// refuses or revokes it, and the storage overview reports the current status.
export function downloadWakeLock(api=globalThis.navigator?.wakeLock,doc=globalThis.document){
 const controller=new EventTarget()
 controller.status='idle'
 let active=0,lock=null,pending=false,recheck=false,retried=false
 const visible=()=>active>0&&doc?.visibilityState==='visible'
 const setStatus=next=>{
  if(controller.status===next)return
  controller.status=next
  controller.dispatchEvent(new Event('change'))
 }
 const release=async sentinel=>{
  try{if(sentinel&&!sentinel.released)await sentinel.release()}catch{/* The browser controls the lock. */}
 }
 const visibilityChanged=()=>{
  retried=false
  void update()
 }
 async function update(){
  if(!visible()){
   const previous=lock
   lock=null
   setStatus('idle')
   await release(previous)
   return
  }
  if(!api?.request){setStatus('unavailable');return}
  if(lock&&!lock.released)return
  if(pending){recheck=true;return}
  pending=true
  setStatus('requesting')
  try{
   const acquired=await api.request('screen')
   if(!visible()){await release(acquired);return}
   if(acquired.released){setStatus('unavailable');return}
   lock=acquired
   acquired.addEventListener('release',()=>{
    if(lock!==acquired)return
    lock=null
    // Try once during this visible period. A browser that keeps revoking
    // the lock must not cause a request/release loop.
    if(visible()&&!retried){retried=true;void update()}
    else setStatus(visible()?'unavailable':'idle')
   },{once:true})
   setStatus('held')
  }catch{
   if(visible())setStatus('unavailable')
  }finally{
   pending=false
   if(recheck){recheck=false;void update()}
  }
 }

 return Object.assign(controller,{
  hold(){
   if(++active===1){
    retried=false
    doc?.addEventListener('visibilitychange',visibilityChanged)
   }
   void update()
   let ended=false
   return ()=>{
    if(ended)return
    ended=true
    if(--active===0){
     doc?.removeEventListener('visibilitychange',visibilityChanged)
     void update()
    }
   }
  }
 })
}
