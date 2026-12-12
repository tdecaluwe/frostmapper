// Hosted page only: a heartbeat saved to the artifact's database (collection
// benchLog, one document per page load, rewritten every second) so a run that
// hangs or dies on a device can be read afterwards: what the panel said, the
// spline entries, errors and rejections, the longest main-thread block since
// the last write, and queue sizes. A frozen page writes nothing more, so the
// last document shows where it stopped.
export async function startLog(frost,panel){
 const db=await globalThis.claude?.use?.('db').catch(()=>null);if(!db)return
 const {map,contourReprojection:manager}=frost,started=performance.now(),session=new Date().toISOString().replace(/[^0-9]/g,'').slice(0,14)+'-'+Math.random().toString(36).slice(2,6)
 const events=[],push=(kind,value)=>{events.push([Math.round(performance.now()-started),kind,String(value).slice(0,300)]);if(events.length>80)events.shift()}
 addEventListener('error',e=>push('error',`${e.message} ${e.filename}:${e.lineno}`))
 addEventListener('unhandledrejection',e=>push('rejection',e.reason?.stack??e.reason))
 for(const level of ['error','warn']){const original=console[level];console[level]=(...args)=>{try{push(level,args.map(a=>a?.stack??a?.message??a).join(' '))}catch{}return original.apply(console,args)}}
 const progress=panel.progress;panel.progress=function(text){push('panel',text);return progress.call(this,text)}
 let last=performance.now(),worst=0,writes=0
 setInterval(()=>{const now=performance.now();worst=Math.max(worst,now-last-100);last=now},100)
 const doc=db.collection('benchLog').doc(session)
 const snapshot=()=>{
  const view=map.getView(),entries=[...(manager?.zoomSupervisor?.entries?.values?.()??[])].map(e=>`${e.sourceCode}→${e.targetCode}: ${e.status}${e.anticipated?' (wanted)':''}${e.error?' '+(e.error.message??e.error):''}`)
  const queue=map.tileQueue_
  return {session,seconds:Math.round((performance.now()-started)/1000),writes,href:location.href.slice(0,200),agent:navigator.userAgent,
   projection:view.getProjection().getCode(),zoom:+view.getZoom()?.toFixed?.(2),center:view.getCenter()?.map(v=>+v.toFixed(1)),signature:manager?.signature,entries,
   warp:{...globalThis.__warpModule?.warpStats,...globalThis.__warpModule?.warpState?.(),tileWorker:globalThis.__tileWorkerStats},tilesLoading:queue?.getTilesLoading?.(),tilesQueued:queue?.getCount?.(),blockedMs:Math.round(worst),events}
 }
 let busy=false
 const write=async()=>{if(busy)return;busy=true;try{const data=snapshot();worst=0;writes++;await doc.set(data)}catch(error){push('log write failed',error?.message??error)}busy=false}
 setInterval(write,1000);write()
}
