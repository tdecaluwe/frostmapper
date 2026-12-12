// All active downloads share a screen lock. A browser can refuse or revoke it
// (for example in low-power mode), so downloads never wait for it.
export function downloadWakeLock(api=globalThis.navigator?.wakeLock,doc=globalThis.document){
 let active=0,lock=null,pending=false,recheck=false
 const visible=()=>active>0&&doc.visibilityState==='visible'
 const release=async sentinel=>{
  try{if(sentinel&&!sentinel.released)await sentinel.release()}catch{/* The browser controls the lock. */}
 }
 async function update(){
  if(!visible()){
   const previous=lock
   lock=null
   await release(previous)
   return
  }
  if(lock&&!lock.released)return
  if(pending){recheck=true;return}
  pending=true
  try{
   const acquired=await api.request('screen')
   if(visible())lock=acquired
   else await release(acquired)
  }catch{/* A denied lock does not affect the download. */}
  finally{
   pending=false
   if(recheck){recheck=false;void update()}
  }
 }
 return {
  hold(){
   if(!api?.request||!doc)return ()=>{}
   if(++active===1)doc.addEventListener('visibilitychange',update)
   void update()
   let ended=false
   return ()=>{
    if(ended)return
    ended=true
    if(--active===0){
     doc.removeEventListener('visibilitychange',update)
     void update()
    }
   }
  }
 }
}
