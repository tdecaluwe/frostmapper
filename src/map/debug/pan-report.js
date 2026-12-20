// Panning readout for the bug menu: while the map moves (drags, flings, zooms), the intervals between
// animation frames, the map's own render time per frame, and each layer's render time. Safari has no
// long-task API: slow frames show here as long intervals, and the render times say which layers
// spend the main thread's time. Kept for the last MAX frames; costs two timestamps per layer per frame.
const MAX=3000
const state={frames:[],compose:[],layers:new Map()}
const push=(list,value)=>{list.push(value);if(list.length>MAX)list.splice(0,list.length-MAX)}
const label=layer=>layer.get('storageLabel')??layer.get('name')??layer.get('title')??layer.constructor.name

/** Starts recording `map`'s frames while it moves. */
export function recordPanning(map){
 const watched=new WeakSet()
 let moving=false,last=0,composeStart=0
 const watch=layer=>{
  if(watched.has(layer))return
  watched.add(layer)
  let start=0
  layer.on('prerender',()=>{if(moving)start=performance.now()})
  layer.on('postrender',()=>{
   if(!moving||!start)return
   const name=label(layer);if(!state.layers.has(name))state.layers.set(name,[])
   push(state.layers.get(name),performance.now()-start);start=0
  })
 }
 const tick=now=>{if(!moving)return;if(last)push(state.frames,now-last);last=now;requestAnimationFrame(tick)}
 map.on('movestart',()=>{for(const layer of map.getAllLayers())watch(layer);moving=true;last=0;requestAnimationFrame(tick)})
 map.on('moveend',()=>{moving=false})
 map.on('precompose',()=>{if(moving)composeStart=performance.now()})
 map.on('postcompose',()=>{if(moving&&composeStart){push(state.compose,performance.now()-composeStart);composeStart=0}})
}

const quantile=(list,q)=>{if(!list.length)return null;const sorted=[...list].sort((a,b)=>a-b);return Math.round(sorted[Math.floor(q*(sorted.length-1))])}

/** One line on panning so far. */
export function panningSummary(){
 const {frames,compose,layers}=state
 if(!frames.length)return 'panning now: no frames while moving yet'
 const slow=limit=>frames.filter(ms=>ms>limit).length
 const perLayer=[...layers].map(([name,list])=>({name,median:quantile(list,.5),p90:quantile(list,.9),frames:list.length}))
  .sort((a,b)=>b.p90-a.p90).slice(0,8).map(({name,median,p90,frames})=>`${name} ${median}/${p90} (${frames})`)
 return `panning now: ${frames.length} frames while moving · interval median ${quantile(frames,.5)} · p90 ${quantile(frames,.9)} · p99 ${quantile(frames,.99)} · ${slow(33.4)} over 33 ms · ${slow(50)} over 50 ms · map render median ${quantile(compose,.5)} · p90 ${quantile(compose,.9)} · layers median/p90 (frames): ${perLayer.join(' · ')||'-'}`
}
