// Smooth only the terrain cells a fine routing corridor can sample. Each
// block carries the same halo as a full smoothed tile, including at seams.
import {smoothingSteps} from '../terrain/smoothing.js?v=route-normal-rolling64default-v1'
import {groundSpacing, padHeights, SLOPE_HALO} from '../terrain/slope.js?v=route-normal-rolling64default-v1'
import {decodeTerrarium, elevationFromSource, sourceKeyOf} from '../terrain/elevation.js?v=route-compulsory-cut-resample-aligned-release-v1'

import {ROUTING_BLOCK, STREAM_COARSE, MAX_PREFIX_ROWS, planNativeRows} from './terrain-grid.js?v=route-compulsory-cut-coarse-page-wave-v1'

export {ROUTING_BLOCK}
const TILE = 256
const BLOCKS = TILE / ROUTING_BLOCK
const BLOCK_SHIFT = Math.log2(ROUTING_BLOCK)
const BLOCK_MASK = ROUTING_BLOCK - 1
const BLOCK_AREA = ROUTING_BLOCK ** 2
const HALO = SLOPE_HALO
const PREFETCH_SOURCES = 8
const neighbours = [-1, 0, 1].flatMap(dy => [-1, 0, 1].map(dx => [dx, dy]))

// Keep the source image shared while its four elevation quadrants and their
// halos are being requested. Each route owns its in-flight loads.
export function createRoutingElevation(ctx, {pooled = false} = {}) {
 const sources = new Map(), pending = new Map(), heights = new Map()
 const prefetched = new Map(), warmed = new Set()
 const prefixWarm=new Map(), heightRows=new Map()
 let plannedRows = new Map(), phase=0, priorFineZoom=null
 let coveredWarmSources=new Set()
 let budgetedSources=false
 let sourceBytes=0,prefixBytes=0

 function discardSource(key){
  const value=sources.get(key)
  if(!value)return
  sources.delete(key)
  if(!budgetedSources)return
  const bytes=value.pixels.heights.byteLength
  sourceBytes-=bytes
  if(value.pixels.validRows)prefixBytes-=bytes
 }
 function trimSources(){
  if(!budgetedSources){
   while(sources.size>16)sources.delete(sources.keys().next().value)
   return
  }
  while(sourceBytes>SOURCE_BYTE_LIMIT||sources.size>48){
   let key=sources.keys().next().value
   // Whole images are normally available again through the raw tile cache.
   // Keep small prefixes when doing so stays within the protected budget.
   if(PREFIX_RESERVE&&prefixBytes<=PREFIX_RESERVE){
    for(const [candidate,value] of sources){
     if(value.pixels.validRows)continue
     key=candidate
     break
    }
   }
   discardSource(key)
  }
 }
 function rememberSource(key,value){
  if(!budgetedSources)return remember(sources,key,value,16)
  if(sources.get(key)===value){
   sources.delete(key)
   sources.set(key,value)
   return value
  }
  discardSource(key)
  sources.set(key,value)
  const bytes=value.pixels.heights.byteLength
  sourceBytes+=bytes
  if(value.pixels.validRows)prefixBytes+=bytes
  trimSources()
  return value
 }
 function setSourceBudget(enabled){
  if(budgetedSources===enabled)return
  budgetedSources=enabled
  sourceBytes=0
  prefixBytes=0
  if(enabled)for(const value of sources.values()){
   const bytes=value.pixels.heights.byteLength
   sourceBytes+=bytes
   if(value.pixels.validRows)prefixBytes+=bytes
  }
  trimSources()
 }
 const terminalDecoded=new Map()
 let terminalPort=null
 function closeTerminalPort(){
  terminalPort?.close()
  terminalPort=null
 }
 function clearTerminalDecoded(){
  closeTerminalPort()
  terminalDecoded.clear()
 }
 ctx.signal?.addEventListener('abort',clearTerminalDecoded,{once:true})
 const decodedWarm=new Map()
 const assignedWarm=new Set()
 let readyPort=null
 let prefixRefill=null
 function clearDecodeWarm(){
  readyPort?.close()
  prefixRefill=null
  readyPort=null
  decodedWarm.clear()
  assignedWarm.clear()
 }
 ctx.signal?.addEventListener('abort',clearDecodeWarm,{once:true})
 function queuePrefix(key,rows){
  if(!ctx.send||ctx.signal.aborted||coveredWarmSources.has(key)||prefixSlots()>=PREFIX_WARM_LIMIT||
     prefixWarm.has(key)||sources.has(key)||pending.has(key)||prefetched.has(key))return
  const [z,x,y]=key.split('/').map(Number)
  const promise=ctx.send('route-source-decode',{z:z+1,x:x*2,y:y*2,rows}).catch(()=>null)
  prefixWarm.set(key,{rows,promise})
 }
 const prefixSlots=()=>prefixWarm.size+(prefixRefill?.claimed??0)
 // Once an offered prefix is consumed, refill the slot after its decoder
 // settles. A claim alone does not expand the active decoder budget.
 function refillPrefixes(state){
  if(prefixRefill!==state||!pooled||ctx.signal.aborted)return
  while(prefixSlots()<PREFIX_WARM_LIMIT){
   const next=state.entries.next()
   if(next.done)break
   const [key,rows]=next.value
   queuePrefix(key,rows)
  }
 }
 const remember = (cache, key, value, limit) => {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > limit) cache.delete(cache.keys().next().value)
  return value
 }
 async function loadSource(z, x, y) {
  if (pooled) {
   try {
    const rows = plannedRows.get(sourceKeyOf(z,x,y))
    const tile = rows === undefined ? {z, x, y} : {z, x, y, rows}
    return await ctx.request('route-source-decode', tile)
   } catch {
    ctx.signal.throwIfAborted()
    pooled = false
   }
  }
  const {png, key: resolved} = await ctx.request('elevation-tile', {z, x, y, owner: 'routing'})
  return {pixels: await decodeTerrarium(png, {wait: ctx.wait}), resolved}
 }
 async function source(key, z, x, y) {
  if(sources.has(key))return rememberSource(key,sources.get(key))
  let loading = pending.get(key)
  if (!loading) {
   const decoded=decodedWarm.get(key)
   const warmedPrefix=prefixWarm.get(key)
   const terminal=terminalDecoded.get(key)
   const early = terminal?.promise??prefetched.get(key)??warmedPrefix?.promise??decoded
   terminalDecoded.delete(key)
   prefetched.delete(key)
   prefixWarm.delete(key)
   decodedWarm.delete(key)
   const requested = early ? ctx.wait(early).then(result=>result&&(!result.pixels.validRows||
       result.pixels.validRows>=(plannedRows.get(key)??512)) ? result : loadSource(z,x,y)) : loadSource(z,x,y)
   loading = requested.then(result => rememberSource(key,result))
    .finally(() => pending.delete(key))
   pending.set(key, loading)
   if(warmedPrefix&&prefixRefill){
    const state=prefixRefill
    state.claimed++
    void warmedPrefix.promise.then(()=>{
     state.claimed--
     refillPrefixes(state)
    })
   }
  }
  return loading
 }
 const load = async (z, x, y) => {
  const width = 2 ** z
  x = ((x % width) + width) % width
  y = Math.max(0, Math.min(width - 1, y))
  const key = `${z}/${x}/${y}`
  if (heights.has(key)) return remember(heights, key, heights.get(key), 64)
  const requestKey=sourceKeyOf(z,x,y)
  if(readyPort)assignedWarm.add(requestKey)
  const {pixels, resolved} = await source(requestKey,z,x,y)
  const cached = heights.get(key)
  if(cached)return cached
  // Decoded Terrarium pixels are finite on the native lattice or NaN.
  // Check a source once, when a quadrant can first copy aligned rows.
  if(z>0&&resolved===requestKey&&pixels.size===512&&pixels.opaqueSource===undefined)
   pixels.opaqueSource=!pixels.heights.includes(NaN)
  const field=remember(heights,key,elevationFromSource(pixels,resolved,z,x,y),64)
  if(pixels.validRows)heightRows.set(key,{key:requestKey,rows:pixels.validRows})
  else heightRows.delete(key)
  if(heightRows.size>64)for(const entry of heightRows.keys())if(!heights.has(entry))heightRows.delete(entry)
  return field
 }
 load.needsSource = key => !sources.has(key) && !pending.has(key) && !prefetched.has(key) &&
  !prefixWarm.has(key) && !decodedWarm.has(key) && !terminalDecoded.has(key)
 load.finishWarm=()=>{
  clearDecodeWarm()
  clearTerminalDecoded()
 }
 // Start the raw lookup for known fields while their decoder jobs queue.
 load.warmRaw = (z, tiles) => {
  if (!pooled || !ctx.send || ctx.signal.aborted) return
  const additions=[]
  for(const [x,y] of tiles){
   const key=sourceKeyOf(z,x,y)
   if(coveredWarmSources.has(key))continue
   if(plannedRows.has(key)){
    if(PREFIX_WARM_LIMIT)queuePrefix(key,plannedRows.get(key))
    continue
   }
   if(warmed.has(key)||sources.has(key)||pending.has(key)||prefetched.has(key)||decodedWarm.has(key)||terminalDecoded.has(key))continue
   warmed.add(key)
   additions.push([x,y])
  }
  if(additions.length)ctx.send('route-warm-raw',{z,tiles:additions}).catch(()=>{})
 }
 // The coarse path predicts the beginning of the final fine corridor.
 // Leave speculative work in the route's job group, with its own bounded
 // cache so it cannot evict the current pass's decoded source tiles.
 load.prefetch = (path, z, finer) => {
  if (!pooled || !ctx.send || ctx.signal.aborted) return
  const width = 2 ** z, side = width / 2
  const offers=new Map()
  for (const [lon, lat] of path) {
   if (prefetched.size+offers.size >= PREFETCH_SOURCES) break
   if (Math.abs(lat) > 85.05112878) continue
   const col = Math.floor((lon + 180) / 360 * width)
   const x = ((col % width) + width) % width
   const row = Math.floor((1 - Math.asinh(Math.tan(lat * Math.PI / 180)) / Math.PI) * width / 2)
   const y = Math.max(0, Math.min(width - 1, row))
   const key = sourceKeyOf(z, x, y)
   if (offers.has(key) || prefetched.has(key) || pending.has(key) || sources.has(key) || decodedWarm.has(key)) continue
   offers.set(key,{x,y,source:(y>>1)*side+(x>>1)})
  }
  const compulsory=finer?new Set(centrelineSourceForecast(finer,z,[...offers.values()].map(tile=>tile.source))):null
  for(const [key,{x,y,source}] of offers){
   if(compulsory&&!compulsory.has(source))continue
   prefetched.set(key,ctx.send('route-source-decode',{z,x,y}).catch(()=>null))
  }
  if(finer && KEEP_TERMINAL_WARM)return ()=>{
   const tiles=terminalSourceForecast(path,finer,z)
   if(tiles.length&&!ctx.signal.aborted)ctx.send('route-warm-terminal',{z,tiles}).catch(()=>{})
   if(priorFineZoom!==14||z!==15||ctx.signal.aborted)return
   const currentPhase=phase
   void ctx.send('route-terminal-admissible',null).then(canWarm=>{
    if(!canWarm||priorFineZoom!==14||phase!==currentPhase||ctx.signal.aborted)return
    const ordinary=new Set(tiles.map(([x,y])=>sourceKeyOf(z,x,y)))
    const selected=globalCompulsorySources(finer,z)
     .filter(key=>!ordinary.has(key)&&load.needsSource(key)).slice(-4).reverse()
    if(!selected.length)return
    const request={z,tiles:selected.map(key=>{
     const [,x,y]=key.split('/').map(Number)
     return [x*2,y*2]
    })}
    if(!globalThis.MessageChannel){
     void ctx.send('route-warm-terminal',request).catch(()=>{})
     return
    }
    closeTerminalPort()
    const {port1,port2}=new MessageChannel()
    terminalPort=port1
    const expected=new Set(selected),ready=[]
    let running=0
    function pump(){
     while(terminalPort===port1&&ready.length&&running<TERMINAL_DECODE_LIMIT&&!ctx.signal.aborted){
      const key=ready.shift()
      if(!load.needsSource(key))continue
      const [zoom,x,y]=key.split('/').map(Number)
      const entry={ready:false,promise:null}
      running++
      entry.promise=ctx.send('route-terminal-source-decode',{z:zoom+1,x:x*2,y:y*2}).then(result=>{
       if(result?.resolved!==key||result.pixels?.size!==512||result.pixels.validRows||
         !(result.pixels.heights instanceof Float32Array)||result.pixels.heights.length!==512*512)return null
       entry.ready=true
       return result
      }).catch(()=>null).finally(()=>{running--;pump()})
      terminalDecoded.set(key,entry)
     }
    }
    port1.onmessage=({data:key})=>{
     if(terminalPort!==port1||!expected.delete(key))return
     ready.push(key)
     pump()
    }
    request.readyPort=port2
    void ctx.send('route-warm-terminal',request,[port2]).catch(()=>{
     if(terminalPort===port1)closeTerminalPort()
    })
   }).catch(()=>{})
  }
 }
 load.clearRows=()=>{
  clearTerminalDecoded()
  for(const key of heightRows.keys())heights.delete(key)
  heightRows.clear()
  clearDecodeWarm()
  for(const [key,value] of sources)if(value.pixels.validRows)discardSource(key)
  setSourceBudget(false)
  plannedRows=new Map()
  priorFineZoom=null
  coveredWarmSources.clear()
  prefixWarm.clear()
 }
 load.restoreHaloRows=(key,rows)=>{
  if(rows<=MAX_PREFIX_ROWS)plannedRows.set(key,rows)
 }
 load.planRows=(z,requests,coarse=false,denseFine=false,exact)=>{
  clearDecodeWarm()
  const plan=pooled&&(coarse ? STREAM_COARSE&&z>=3 : z>=14) ? exact??planNativeRows(z,requests,coarse) : new Map()
  const next=new Map([...plan].filter(([,rows])=>rows<=MAX_PREFIX_ROWS))
  if(!coarse){
   closeTerminalPort()
   for(const [key,entry] of terminalDecoded)
    if(z!==15||priorFineZoom!==14||!plan.has(key)||next.has(key)||(!JOIN_TERMINAL_DECODE&&!entry.ready))
     terminalDecoded.delete(key)
  }
  // Reuse a decoded partial source and the same derived quadrant objects
  // when the next pass can read all its own stencils from those rows.
  for(const [coord,dep] of heightRows){
   if(dep.rows>=(next.get(dep.key)??512))continue
   heights.delete(coord)
   heightRows.delete(coord)
  }
  for(const [key,value] of sources){
   if(!value.pixels.validRows||value.pixels.validRows>=(next.get(key)??512))continue
   discardSource(key)
  }
  for(const [key,old] of prefixWarm){
   if(!next.has(key)||old.rows<next.get(key))prefixWarm.delete(key)
  }
  const sameFineZoom=!coarse&&priorFineZoom===z
  setSourceBudget(denseFine ? z>=14 : !coarse&&z===15&&(priorFineZoom===null||sameFineZoom))
  plannedRows=next
  coveredWarmSources=new Set()
  if(!coarse&&priorFineZoom===z){
   const width=2**z,uncovered=new Set()
   for(const {tx,ty,blocks} of requests){
    const edge=requiredHalo(blocks)
    for(const [i,[dx,dy]] of neighbours.entries()){
     const y=ty+dy
     if(((dx||dy)&&!edge.has(i))||y<0||y>=width)continue
     const x=(tx+dx+width)%width
     if(!heights.has(z+'/'+x+'/'+y))uncovered.add(sourceKeyOf(z,x,y))
    }
   }
   // This pass only touches cached quadrants. It won't insert a field
   // that could evict one of the inputs before a later field accesses it.
   if(!uncovered.size)coveredWarmSources=new Set(plan.keys())
  }
  const canPrimeDecoders=z===14||(z===15&&priorFineZoom===14)
  // In a final pass at a new zoom, every planned field has fresh native inputs.
  // Stop consuming offers if the active fine plan changes or is cancelled.
  if(!coarse&&z===15&&priorFineZoom===14&&plannedRows.size>PREFIX_WARM_LIMIT)
   prefixRefill={entries:plannedRows.entries(),claimed:0}
  if(!coarse)priorFineZoom=z
  if(!coarse&&PREFIX_WARM_LIMIT){
   if(prefixRefill)refillPrefixes(prefixRefill)
   else for(const [key,rows] of plannedRows)queuePrefix(key,rows)
  }
  if(!coarse&&FULL_WARM_LIMIT&&ctx.send){
   const keys=[...plan.keys()].filter(key=>!coveredWarmSources.has(key)&&!plannedRows.has(key)&&load.needsSource(key))
   if(keys.length){
    const request={keys,limit:FULL_WARM_LIMIT,phase:++phase}
    if(canPrimeDecoders&&globalThis.MessageChannel){
     const {port1,port2}=new MessageChannel()
     readyPort=port1
     const expected=new Set(keys)
     let offered=0
     port1.onmessage=({data:key})=>{
      if(key===null){port1.close();return}
      if(port1!==readyPort||ctx.signal.aborted||offered>=READY_LIMIT||!expected.has(key)||assignedWarm.has(key)||!load.needsSource(key))return
      const [zoom,x,y]=key.split('/').map(Number)
      const promise=ctx.send('route-source-decode',{z:zoom+1,x:x*2,y:y*2}).catch(()=>null)
      decodedWarm.set(key,promise)
      offered++
     }
     request.readyPort=port2
     ctx.send('route-warm-plan',request,[port2]).catch(()=>port1.close())
    }else ctx.send('route-warm-plan',request).catch(()=>{})
   }
  }
 }
 return load
}

export function collectRoutingBlocks(tiles, samples, spacing, size) {
 // Cover each segment between adjacent nodes and the pixels needed by
 // bilinear interpolation. This also gives the route smoother some room.
 for (const sample of samples) {
  if (!sample) continue
  const pad = Math.ceil(1.5 * spacing / sample.metersPerPixel) + 2
  const {left, top} = sample
  for (let y = Math.max(0, Math.floor((top - pad) / ROUTING_BLOCK));
   y <= Math.min(size / ROUTING_BLOCK - 1, Math.floor((top + pad) / ROUTING_BLOCK)); y++) {
   for (let x = Math.floor((left - pad) / ROUTING_BLOCK);
    x <= Math.floor((left + pad) / ROUTING_BLOCK); x++) {
    const wx = ((x * ROUTING_BLOCK) % size + size) % size
    const py = y * ROUTING_BLOCK
    const tile = tiles.get(`${Math.floor(wx / TILE)}/${Math.floor(py / TILE)}`)
    if (tile) (tile.blocks ??= new Set()).add((y % BLOCKS) * BLOCKS + (wx % TILE) / ROUTING_BLOCK)
   }
  }
 }
}

// Packed fields keep one consecutive array range per requested block.
export function fieldSampleIndex(field, index) {
 const offsets = field?.blockOffsets
 if (!offsets) return index
 const col = index & 255, row = index >> 8
 const offset = offsets[(row >> BLOCK_SHIFT) * BLOCKS + (col >> BLOCK_SHIFT)]
 return offset < 0 ? -1 : offset + ((row & BLOCK_MASK) << BLOCK_SHIFT) + (col & BLOCK_MASK)
}

function createRoutingField(blocks, packed) {
 const blockOffsets = packed ? new Int32Array(BLOCKS * BLOCKS).fill(-1) : null
 let sampleCount = TILE * TILE
 if (blockOffsets) {
  let start = 0
  for (const block of blocks) {
   blockOffsets[block] = start
   start += BLOCK_AREA
  }
  sampleCount = start
 }
 return {
  heights: blockOffsets ? new Float32Array(sampleCount) : new Float32Array(sampleCount).fill(NaN),
  grades: blockOffsets ? new Float32Array(sampleCount) : new Float32Array(sampleCount).fill(NaN),
  ...(blockOffsets ? {blockOffsets} : {}),
 }
}

function copyRoutingBlocks(destination, source, blocks) {
 for (const block of blocks) {
  if (destination.blockOffsets && source.blockOffsets) {
   const from = source.blockOffsets[block], to = destination.blockOffsets[block]
   const end = from + BLOCK_AREA
   destination.heights.set(source.heights.subarray(from, end), to)
   destination.grades.set(source.grades.subarray(from, end), to)
   continue
  }
  const left = block % BLOCKS * ROUTING_BLOCK, top = Math.floor(block / BLOCKS) * ROUTING_BLOCK
  for (let row = top; row < top + ROUTING_BLOCK; row++) {
   const pixel = row * TILE + left
   const from = fieldSampleIndex(source, pixel), to = fieldSampleIndex(destination, pixel)
   destination.heights.set(source.heights.subarray(from, from + ROUTING_BLOCK), to)
   destination.grades.set(source.grades.subarray(from, from + ROUTING_BLOCK), to)
  }
 }
}

// The halo only touches neighbours of blocks at the tile's edges.
function usesNeighbour(block, dx, dy) {
 const col = block % BLOCKS, row = Math.floor(block / BLOCKS)
 return (!dx || col === (dx < 0 ? 0 : BLOCKS - 1)) && (!dy || row === (dy < 0 ? 0 : BLOCKS - 1))
}

function requiredHalo(blocks) {
 const edge = new Set()
 for (const block of blocks) {
  for (const [dx, dy] of neighbours) {
   if (usesNeighbour(block, dx, dy)) edge.add((dy + 1) * 3 + dx + 1)
  }
 }
 return edge
}

// In passes waiting for several waves of source tiles, start fields with more
// untouched sources first. Keep small passes in order to favor nearby overlap.
export function fineFieldAdmission(z, requests, needsSource) {
 const width = 2 ** z
 const untouched = new Set()
 const remaining = requests.map(tile => {
  const edge = tile.halo ?? requiredHalo(tile.blocks ?? [])
  const keys = new Set([sourceKeyOf(z, tile.tx, tile.ty)])
  for (const [i, [dx, dy]] of neighbours.entries()) {
   const y = tile.ty + dy
   if ((dx || dy) && edge.has(i) && y >= 0 && y < width) {
    keys.add(sourceKeyOf(z, tile.tx + dx, y))
   }
  }
  for (const key of keys) if (needsSource(key)) untouched.add(key)
  return {tile, keys, bypasses: 0}
 })
 if (untouched.size <= 3 * PREFETCH_SOURCES) return null
 return () => {
  if (!remaining.length) return null
  // Bound lookahead and the number of times the oldest field can be bypassed.
  if (remaining[0].bypasses >= 12) return remaining.shift().tile
  let mostSources = -1, chosen = 0
  const count = Math.min(remaining.length, 24)
  for (let i = 0; i < count; i++) {
   let sources = 0
   for (const key of remaining[i].keys) if (needsSource(key)) sources++
   if (sources > mostSources) {
    mostSources = sources
    chosen = i
   }
  }
  for (let i = 0; i < chosen; i++) remaining[i].bypasses++
  return remaining.splice(chosen, 1)[0].tile
 }
}

export async function routingField(z, x, y, blocks, loadTile, pause, schedule, previousPass, retain = false, packed = false, crop) {
 const edge = crop?.halo ?? requiredHalo(blocks)
 loadTile.warmRaw?.(z, [[x,y],...neighbours.filter(([dx,dy],i)=>edge.has(i)&&(dx||dy)&&y+dy>=0&&y+dy<2**z)
  .map(([dx,dy])=>[x+dx,y+dy])])
 const tiles = await Promise.all(neighbours.map(([dx, dy], i) => {
  if (!dx && !dy) return loadTile(z, x, y)
  if (!edge.has(i) || y + dy < 0 || y + dy >= 2 ** z) return null
  return loadTile(z, x + dx, y + dy).catch(error => {
   if (error?.name === 'AbortError') throw error
   return null
  })
 }))
 const compute = async (selected, windows = null, direct = false) => {
  const prepare=()=>direct?packRecoveryWindows(tiles,windows):padHeights(tiles)
  const padded=prepare()
  const scheduled=await schedule?.(padded,z,y,selected,packed,windows,direct)
  return scheduled??computeRoutingField(padded.byteLength?padded:prepare(),z,y,selected,pause,packed,windows,direct)
 }
 if(crop){
  const {windows,omitted,rows}=crop
  const output=await compute(blocks,windows,true)
  const covered=new Uint32Array(2048)
  const done=new Set()
  function merge(rects,data){
   for(const rect of rects)for(let by=rect.top;by<rect.bottom;by++)for(let bx=rect.left;bx<rect.right;bx++){
    const block=by*8+bx,offset=output.blockOffsets[block]
    if(offset<0)continue
    const left=Math.max(rect.x0,bx*32),right=Math.min(rect.x1,bx*32+32)
    const top=Math.max(rect.y0,by*32),bottom=Math.min(rect.y1,by*32+32)
    if(left>=right||top>=bottom)continue
    const lo=left-bx*32,hi=right-bx*32
    const mask=(-1<<lo)&(-1>>>(32-hi))
    for(let row=top;row<bottom;row++){
     covered[row*8+bx]|=mask
     if(data){
      const start=offset+(row-by*32)*32+lo,end=start+hi-lo
      const src=data.blockOffsets[block]+(row-by*32)*32+lo,srcEnd=src+end-start
      output.heights.set(data.heights.subarray(src,srcEnd),start)
      output.grades.set(data.grades.subarray(src,srcEnd),start)
     }
    }
   }
  }
  async function inputs(rects){
   await Promise.all((omitted??[]).map(async ([dx,dy])=>{
    const pos=(dy+1)*3+dx+1
    if(done.has(pos)||!rects.some(rect=>rect.x0-HALO<(dx+1)*TILE&&rect.x1+HALO>dx*TILE&&
      rect.y0-HALO<(dy+1)*TILE&&rect.y1+HALO>dy*TILE))return
    const key=sourceKeyOf(z,x+dx,y+dy)
    loadTile.restoreHaloRows(key,rows.get(key))
    try{tiles[pos]=await loadTile(z,x+dx,y+dy)}
    catch(error){if(error?.name==='AbortError')throw error}
    done.add(pos)
   }))
  }
  merge(windows)
  if([...blocks].every(block=>{
   const left=block%8,top=Math.floor(block/8)*32
   for(let y=top;y<top+32;y++)if(covered[y*8+left]!==0xffffffff)return false
   return true
  }))return output
  return Object.assign(output,{covered,
   async fill(needed){
    const rects=routingWindows(blocks,needed,true)
    if(!rects.length)return
    await inputs(rects)
    const touched=new Set()
    for(const rect of rects)for(let by=rect.top;by<rect.bottom;by++)for(let bx=rect.left;bx<rect.right;bx++){
     const block=by*8+bx
     if(blocks.has(block)&&bx*32<rect.x1&&(bx+1)*32>rect.x0&&by*32<rect.y1&&(by+1)*32>rect.y0)touched.add(block)
    }
    const data=await compute(touched,rects,true)
    merge(rects,data)
   },
   async restore(){
    const rects=routingWindows(blocks,null)
    await inputs(rects)
    const full=await compute(blocks)
    output.heights.set(full.heights)
    output.grades.set(full.grades)
    covered.fill(0xffffffff)
   },
  })
 }
 if (!previousPass) return compute(blocks)
 const centre = tiles[4]
 if (retain) {
  const output = await compute(blocks)
  // The cache follows the decoded centre's lifetime. The halo references
  // verify reuse without keeping decoded neighbours alive beyond their LRU.
  const inputs = tiles.map((tile, i) => i !== 4 && tile ? new WeakRef(tile) : null)
  previousPass.set(centre, {z, y, blocks, output, inputs})
  return output
 }
 const previous = previousPass.get(centre)
 previousPass.delete(centre)
 if (previous?.z !== z || previous.y !== y) return compute(blocks)
 const unchanged = tiles.map((tile, i) => i === 4 ||
  (previous.inputs[i] ? previous.inputs[i].deref() === tile : !tile))
 const reused = new Set()
 const remaining = new Set()
 for (const block of blocks) {
  const matches = previous.blocks.has(block) && neighbours.every(([dx, dy], i) =>
   unchanged[i] || !usesNeighbour(block, dx, dy))
  if (matches) reused.add(block)
  else remaining.add(block)
 }
 if (!reused.size) return compute(blocks)
 if (!remaining.size && previous.blocks.size === blocks.size) return previous.output
 const partial = remaining.size ? await compute(remaining) : null
 const output = packed ? createRoutingField(blocks, true) : partial ?? createRoutingField(blocks, false)
 if (packed && partial) copyRoutingBlocks(output, partial, remaining)
 copyRoutingBlocks(output, previous.output, reused)
 return output
}

// Minimize the number of padded pixels by recursively splitting the block
// grid along rows or columns. A window can include gaps when sharing a halo
// costs less than computing separate windows.
function windowCover(blocks) {
 if (blocks.size <= 1) return [...blocks].map(block => ({
  left: block % BLOCKS, right: block % BLOCKS + 1,
  top: Math.floor(block / BLOCKS), bottom: Math.floor(block / BLOCKS) + 1,
 }))
 const side = BLOCKS + 1
 const sums = new Uint16Array(side * side)
 for (let y = 1; y < side; y++) for (let x = 1; x < side; x++) {
  const cell = y * side + x
  sums[cell] = sums[cell - 1] + sums[cell - side] - sums[cell - side - 1] +
   Number(blocks.has((y - 1) * BLOCKS + x - 1))
 }
 const totals = new Int32Array(BLOCKS ** 4).fill(-1)
 const cuts = new Int16Array(totals.length)
 const key = (left, right, top, bottom) =>
  (((bottom - 1) * BLOCKS + top) * BLOCKS + right - 1) * BLOCKS + left
 const cost = (left, right, top, bottom) => {
  const id = key(left, right, top, bottom)
  if (totals[id] >= 0) return totals[id]
  const n = sums[bottom * side + right] - sums[bottom * side + left] -
   sums[top * side + right] + sums[top * side + left]
  if (!n) return totals[id] = 0
  const w = (right - left) * ROUTING_BLOCK + 2 * HALO
  const h = (bottom - top) * ROUTING_BLOCK + 2 * HALO
  // Weight the interior normal and height-update work more than padding.
  let best = 2 * (w - 2) * (h - 2) + 28 * (w - 8) * (h - 8) + 20 * (w - 10) * (h - 10)
  for (let x = left + 1; x < right; x++) {
   const split = cost(left, x, top, bottom) + cost(x, right, top, bottom)
   if (split < best) {
    best = split
    cuts[id] = x
   }
  }
  for (let y = top + 1; y < bottom; y++) {
   const split = cost(left, right, top, y) + cost(left, right, y, bottom)
   if (split < best) {
    best = split
    cuts[id] = -y
   }
  }
  return totals[id] = best
 }
 const result = []
 const trace = (left, right, top, bottom) => {
  const id = key(left, right, top, bottom)
  if (!totals[id]) return
  const cut = cuts[id]
  if (cut > 0) {
   trace(left, cut, top, bottom)
   trace(cut, right, top, bottom)
  } else if (cut < 0) {
   trace(left, right, top, -cut)
   trace(left, right, -cut, bottom)
  } else {
   result.push({left, right, top, bottom})
  }
 }
 cost(0, BLOCKS, 0, BLOCKS)
 trace(0, BLOCKS, 0, BLOCKS)
 return result
}

// An edge's sampled coordinates stay between its two computed pixel
// endpoints. Save a rectangle of possible bilinear corners in each block.
export function collectSampleBounds(corridor,tiles,size,samples){
 const mask=size-1,clampY=y=>Math.max(0,Math.min(mask,y))
 const points=samples?samples.map((sample,i)=>sample&&[
  sample.left>=0?sample.left+sample.fx:((corridor.nodes[i][0]+180)/360)*size-.5,
  sample.top+sample.fy,
 ]):
  corridor.nodes.map(([lon,lat])=>Math.abs(lat)>85.05112878?null:
   [((lon+180)/360)*size-.5,clampY((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*size/2-.5)])

 const keyed=new Map()
 for(const tile of tiles.values()){
  tile.bounds=new Int16Array(64*4).fill(-1)
  keyed.set(tile.ty*65536+tile.tx,tile)
 }
 const mark=(left,right,top,bottom)=>{
  for(let row=top>>5;row<=bottom>>5;row++)for(let col=left>>5;col<=right>>5;col++){
   const bx=col<<5,by=row<<5,x=bx&mask
   const tile=keyed.get((by>>8)*65536+(x>>8))
   const block=((by&255)>>5)*8+((x&255)>>5)
   if(!tile?.blocks?.has(block))continue
   const dx=x&255,dy=by&255,i=4*block,bounds=tile.bounds
   const l=dx+Math.max(0,left-bx),r=dx+Math.min(32,right-bx+1)
   const t=dy+Math.max(0,top-by),b=dy+Math.min(32,bottom-by+1)
   if(bounds[i]<0){
    bounds[i]=l;bounds[i+1]=r;bounds[i+2]=t;bounds[i+3]=b
   }else{
    bounds[i]=Math.min(bounds[i],l);bounds[i+1]=Math.max(bounds[i+1],r)
    bounds[i+2]=Math.min(bounds[i+2],t);bounds[i+3]=Math.max(bounds[i+3],b)
   }
  }
 }
 const {gridIndices,indexByCell,rows,columns}=corridor
 for(let i=0;i<points.length;i++){
  const a=points[i]
  if(!a)continue
  const x=Math.floor(a[0]),y=Math.floor(a[1])
  mark(x,x+1,y,clampY(y+1))
  const cell=gridIndices?.[i]??i,col=Math.floor(cell/rows),row=cell%rows
  for(let dc=0;dc<=1;dc++)for(let dr=dc?-1:1;dr<=1;dr++){
   if(col+dc>=columns||row+dr<0||row+dr>=rows)continue
   const next=cell+dc*rows+dr,b=points[indexByCell?indexByCell.get(next):next]
   if(!b)continue
   const dy=b[1]-a[1],ay=b[1]-dy,by=a[1]+dy
   const lowY=Math.floor(Math.min(a[1],b[1],ay,by))
   const highY=clampY(Math.floor(Math.max(a[1],b[1],ay,by))+1)
   let dx=b[0]-a[0]
   if(Math.abs(dx)<=size/2){
    // The rounded reverse endpoint can differ from the forward start.
    const ax=b[0]-dx,bx=a[0]+dx
    mark(Math.floor(Math.min(a[0],b[0],ax,bx)),Math.floor(Math.max(a[0],b[0],ax,bx))+1,lowY,highY)
   }else{
    // Keep both reference coordinates when crossing the world seam.
    dx+=dx>0?-size:size
    const ax=b[0]-dx,bx=a[0]+dx
    mark(Math.floor(Math.min(a[0],bx)),Math.floor(Math.max(a[0],bx))+1,lowY,highY)
    mark(Math.floor(Math.min(b[0],ax)),Math.floor(Math.max(b[0],ax))+1,lowY,highY)
   }
  }
 }
}

const clipArea=rect=>rect?(rect.x1-rect.x0+2*HALO)*(rect.y1-rect.y0+2*HALO):0
function clipRect(rect,bounds){
 let x0=TILE,y0=TILE,x1=0,y1=0
 for(let y=rect.top;y<rect.bottom;y++)for(let x=rect.left;x<rect.right;x++){
  const index=4*(y*BLOCKS+x)
  if(bounds[index]<0)continue
  x0=Math.min(x0,bounds[index]);x1=Math.max(x1,bounds[index+1])
  y0=Math.min(y0,bounds[index+2]);y1=Math.max(y1,bounds[index+3])
 }
 if(x0>=x1||y0>=y1)return null
 // Keep the rectangular smoother on its standard-sized path even for a
 // one-pixel output. The additional pixel stays inside the original window.
 if(x1-x0===1){
  if(x1<rect.right*ROUTING_BLOCK)x1++
  else x0--
 }
 if(y1-y0===1){
  if(y1<rect.bottom*ROUTING_BLOCK)y1++
  else y0--
 }
 return {...rect,x0,y0,x1,y1}
}

export function routingWindows(blocks,bounds,split=false){
 const plan=windowCover(blocks)
 if(!bounds)return plan.map(rect=>({...rect,x0:rect.left*ROUTING_BLOCK,x1:rect.right*ROUTING_BLOCK,
  y0:rect.top*ROUTING_BLOCK,y1:rect.bottom*ROUTING_BLOCK}))
 const clipped=[]
 for(const rect of plan){
  const initial=clipRect(rect,bounds)
  if(!initial)continue
  let best=[initial],cost=clipArea(initial)
  if(split){
   const compare=(a,b)=>{
    a=clipRect(a,bounds);b=clipRect(b,bounds)
    const work=clipArea(a)+clipArea(b)
    if(work<cost){best=[a,b].filter(Boolean);cost=work}
   }
   for(let x=rect.left+1;x<rect.right;x++)compare({...rect,right:x},{...rect,left:x})
   for(let y=rect.top+1;y<rect.bottom;y++)compare({...rect,bottom:y},{...rect,top:y})
  }
  clipped.push(...best)
 }
 return clipped
}

// Keep exactly the original available halo inputs that these padded
// windows intersect. Several such routing quarters share one native image.
function windowHalo(blocks,windows) {
 const full=requiredHalo(blocks),needed=new Set([4])
 for(const i of full){
  const [dx,dy]=neighbours[i]
  if(windows.some(rect=>rect.x0-HALO<(dx+1)*TILE&&rect.x1+HALO>dx*TILE&&
   rect.y0-HALO<(dy+1)*TILE&&rect.y1+HALO>dy*TILE))needed.add(i)
 }
 return needed
}

export function clippedNativePlan(z,requests,skipUnused) {
 const native=new Map(),width=2**z
 for(const tile of requests){
  const {tx,ty,blocks,windows}=tile
  tile.halo=skipUnused?windowHalo(blocks,windows):requiredHalo(blocks)
  for(const i of tile.halo){
   const [dx,dy]=neighbours[i]
   if(ty+dy<0||ty+dy>=width)continue
   let bottom=-Infinity
   for(const rect of windows){
    if(rect.x0-HALO>=(dx+1)*TILE||rect.x1+HALO<=dx*TILE||
       rect.y0-HALO>=(dy+1)*TILE||rect.y1+HALO<=dy*TILE)continue
    bottom=Math.max(bottom,Math.min((dy+1)*TILE,rect.y1+HALO))
   }
   const nativeTop=((ty+dy)%2-dy)*TILE
   // The aligned native resampler also reads the next source row.
   const rows=Math.min(512,nativeTop+bottom+1)
   const key=sourceKeyOf(z,tx+dx,ty+dy)
   if(rows>0)native.set(key,Math.max(native.get(key)??0,rows))
  }
 }
 const full=planNativeRows(z,requests,false)
 // Envelope windows can include gaps. They add no input dependency beyond
 // the original plan. Retained nonessential inputs keep the ordinary rows.
 for(const key of native.keys())if(!full.has(key))native.delete(key)
 for(const [key,rows] of full){
  if(native.has(key))native.set(key,Math.min(rows,native.get(key)))
  else if(!skipUnused)native.set(key,rows)
 }
 return native
}


// Retained inputs keep their original row counts, including the rows
// potentially read after search. Only a wholly unused native key is deferred.
export function finalHaloPlan(z,requests) {
 const needed=clippedNativePlan(z,requests,true)
 const full=planNativeRows(z,requests,false)
 const retained=new Map([...full].filter(([key])=>needed.has(key)))
 for(const tile of requests){
  const {tx,ty,blocks}=tile
  const edge=requiredHalo(blocks),omitted=[]
  for(const i of edge){
   const [dx,dy]=neighbours[i]
   if(i!==4&&ty+dy>=0&&ty+dy<2**z&&!needed.has(sourceKeyOf(z,tx+dx,ty+dy))){
    edge.delete(i)
    omitted.push([dx,dy])
   }
  }
  tile.halo=edge
  if(omitted.length)tile.omitted=omitted
 }
 return retained
}

// Concatenate the required padded rectangles, with the same edge fallback
// as padHeights. Every rectangle is an independent smoother input.
export function packRecoveryWindows(tiles,rects){
 const count=rects.reduce((total,r)=>total+(r.x1-r.x0+2*HALO)*(r.y1-r.y0+2*HALO),0)
 const input=new Float32Array(count),centre=tiles[4]
 let offset=0
 for(const {x0,x1,y0,y1} of rects){
  const left=x0-HALO,top=y0-HALO,right=x1+HALO,width=right-left
  for(let y=top;y<y1+HALO;y++){
   const ty=y<0?-1:y>=TILE?1:0
   const rawY=(y-ty*TILE)*TILE
   const centreY=Math.min(TILE-1,Math.max(0,y))*TILE
   for(let x=left;x<right;){
    const tx=x<0?-1:x>=TILE?1:0
    const end=Math.min(right,(tx+1)*TILE),raw=tiles[(ty+1)*3+tx+1]
    const destination=offset+(y-top)*width+x-left
    if(raw){
     const first=rawY+x-tx*TILE
     input.set(raw.subarray(first,first+end-x),destination)
    }else if(tx){
     input.fill(centre[centreY+(tx<0?0:TILE-1)],destination,destination+end-x)
    }else input.set(centre.subarray(centreY+x,centreY+end),destination)
    x=end
   }
  }
  offset+=width*(y1-y0+2*HALO)
 }
 return input
}

async function computeWholeRoutingField(input, z, y, blocks, pause, packed = false) {
 const stride = TILE + 2 * HALO
 const output = createRoutingField(blocks, packed)
 const {heights, grades, blockOffsets} = output
 const spacing = Float32Array.from({length: stride}, (_, row) => groundSpacing(z, y * TILE + row - HALO))
 let nextYield = performance.now() + 10
 for (const rect of windowCover(blocks)) {
  const left = rect.left * ROUTING_BLOCK, top = rect.top * ROUTING_BLOCK
  const width = (rect.right - rect.left) * ROUTING_BLOCK + 2 * HALO
  const height = (rect.bottom - rect.top) * ROUTING_BLOCK + 2 * HALO
  const window = new Float32Array(width * height)
  for (let row = 0; row < height; row++) {
   const offset = (top + row) * stride + left
   window.set(input.subarray(offset, offset + width), row * width)
  }
  const generator = smoothingSteps(window, width, spacing.subarray(top, top + height), undefined, height)
  let step = generator.next()
  while (!step.done) {
   if (pause && performance.now() >= nextYield) {
    await pause()
    nextYield = performance.now() + 10
   }
   step = generator.next()
  }
  const smoothed = step.value
  // The halo covers the full stencil dependency, so each requested pixel
  // is identical to its value in a standalone block. Keep gaps unavailable
  // to the router even when the window included them.
  for (let by = rect.top; by < rect.bottom; by++) for (let bx = rect.left; bx < rect.right; bx++) {
   const block = by * BLOCKS + bx
   if (!blocks.has(block)) continue
   const offsetX = bx * ROUTING_BLOCK, offsetY = by * ROUTING_BLOCK
   for (let row = offsetY; row < offsetY + ROUTING_BLOCK; row++) {
    const scale = 1 / (8 * spacing[row + HALO])
    for (let col = offsetX; col < offsetX + ROUTING_BLOCK; col++) {
     const i = blockOffsets ? blockOffsets[block] + (row - offsetY) * ROUTING_BLOCK + col - offsetX : row * TILE + col
     const p = (row - top + HALO) * width + col - left + HALO
     const a = smoothed[p-width-1], b = smoothed[p-width], c = smoothed[p-width+1]
     const d = smoothed[p-1], e = smoothed[p+1]
     const f = smoothed[p+width-1], g = smoothed[p+width], h = smoothed[p+width+1]
     heights[i] = smoothed[p]
     grades[i] = Math.hypot((c+2*e+h)-(a+2*d+f), (f+2*g+h)-(a+2*b+c)) * scale
    }
   }
  }
 }
 return output
}

// An original-grid vertex on the winning path is retained by refinement.
// Test only the blocks containing its four bilinear corners. Extra block
// padding in the final pass can only increase this required row count.
export async function computeRoutingField(input,z,y,blocks,pause,packed=false,windows=null,direct=false) {
 if(!windows)return computeWholeRoutingField(input,z,y,blocks,pause,packed)
 return computeClippedRoutingField(input,z,y,blocks,pause,packed,windows,direct)
}

async function computeClippedRoutingField(input,z,y,blocks,pause,packed,windows,direct) {
 const stride = TILE + 2 * HALO
 const output = createRoutingField(blocks, packed)
 const {heights, grades, blockOffsets} = output
 if(blockOffsets){heights.fill(NaN);grades.fill(NaN)}
 const spacing = Float32Array.from({length: stride}, (_, row) => groundSpacing(z, y * TILE + row - HALO))
 let nextYield = performance.now() + 10
 let nextInput=0
 for (const rect of windows) {
  const left=rect.x0,top=rect.y0
  const width=rect.x1-left+2*HALO,height=rect.y1-top+2*HALO
  const window=direct?input.subarray(nextInput,nextInput+width*height):new Float32Array(width*height)
  if(direct)nextInput+=width*height
  else for(let row=0;row<height;row++){
   const offset=(top+row)*stride+left
   window.set(input.subarray(offset,offset+width),row*width)
  }
  const generator = smoothingSteps(window, width, spacing.subarray(top, top + height), undefined, height)
  let step = generator.next()
  while (!step.done) {
   if (pause && performance.now() >= nextYield) {
    await pause()
    nextYield = performance.now() + 10
   }
   step = generator.next()
  }
  const smoothed = step.value
  // The halo covers the full stencil dependency, so each requested pixel
  // is identical to its value in a standalone block. Keep gaps unavailable
  // to the router even when the window included them.
  for (let by = rect.top; by < rect.bottom; by++) for (let bx = rect.left; bx < rect.right; bx++) {
   const block = by * BLOCKS + bx
   if (!blocks.has(block)) continue
   const offsetX = bx * ROUTING_BLOCK, offsetY = by * ROUTING_BLOCK
   const endRow=Math.min(rect.y1,offsetY+ROUTING_BLOCK),endCol=Math.min(rect.x1,offsetX+ROUTING_BLOCK)
   for (let row=Math.max(top,offsetY);row<endRow;row++) {
    const scale=1/(8*spacing[row+HALO])
    for (let col=Math.max(left,offsetX);col<endCol;col++) {
     const i = blockOffsets ? blockOffsets[block] + (row - offsetY) * ROUTING_BLOCK + col - offsetX : row * TILE + col
     const p = (row - top + HALO) * width + col - left + HALO
     const a = smoothed[p-width-1], b = smoothed[p-width], c = smoothed[p-width+1]
     const d = smoothed[p-1], e = smoothed[p+1]
     const f = smoothed[p+width-1], g = smoothed[p+width], h = smoothed[p+width+1]
     heights[i] = smoothed[p]
     grades[i] = Math.hypot((c+2*e+h)-(a+2*d+f), (f+2*g+h)-(a+2*b+c)) * scale
    }
   }
  }
 }
 return output
}

// An original-grid vertex on the winning path is retained by refinement.
// Test only the blocks containing its four bilinear corners. Extra block
// padding in the final pass can only increase this required row count.
function cutDeepSourceTiles([lon,lat],z,emit){
 if(!Number.isFinite(lon)||!Number.isFinite(lat)||Math.abs(lat)>85.05112878)return
 const side=2**(z-1),size=512*side
 const x=(lon+180)/360*size-.5
 const y=Math.max(0,Math.min(size-1,(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*size/2-.5))
 const left=Math.floor(x),top=Math.floor(y)
 const x0=Math.floor(left/ROUTING_BLOCK),x1=Math.floor((left+1)/ROUTING_BLOCK)
 const y0=Math.floor(top/ROUTING_BLOCK),y1=Math.floor(Math.min(size-1,top+1)/ROUTING_BLOCK)
 for(let by=y0;by<=y1;by++){
  const first=Math.max(0,by*ROUTING_BLOCK-HALO)
  const bottom=Math.min(size,(by+1)*ROUTING_BLOCK+HALO)
  for(let sy=Math.floor(first/512);sy<Math.ceil(bottom/512);sy++){
   if(bottom-sy*512+1<=MAX_PREFIX_ROWS)continue
   for(let bx=x0;bx<=x1;bx++){
    const lo=Math.floor((bx*ROUTING_BLOCK-HALO)/512)
    const hi=Math.ceil(((bx+1)*ROUTING_BLOCK+HALO)/512)
    for(let sx=lo;sx<hi;sx++)emit(sy*side+((sx+side)%side))
   }
  }
 }
}

// Work backwards from the destination. A path from the start must cross the
// terminal boundary because every graph edge advances at most one column.
export function terminalSourceForecast(path,grid,z){
 const side=2**(z-1)
 const candidates=new Map()
 for(let i=path.length-1;i>=0&&candidates.size<6;i--){
  const [lon,lat]=path[i]
  if(!Number.isFinite(lon)||!Number.isFinite(lat)||Math.abs(lat)>85.05112878)continue
  const x=Math.floor((lon+180)/360*side)&(side-1)
  const y=Math.max(0,Math.min(side-1,Math.floor((1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*side/2)))
  const key=y*side+x
  if(!candidates.has(key))candidates.set(key,1<<candidates.size)
 }
 return deepSourcesAtEnd(grid,z,candidates,grid.end,grid.start)
  .map(key=>[(key%side)*2,Math.floor(key/side)*2])
}

// At the starting end of the same graph, use the identical cut test with
// the traversal reversed. Uncertified hints wait for the exact row plan.
export function centrelineSourceForecast(grid,z,sources){
 const candidates=new Map(sources.map((key,index)=>[key,1<<index]))
 return deepSourcesAtEnd(grid,z,candidates,grid.start,grid.end)
}

function deepSourcesAtEnd(grid,z,candidates,anchor,far){
 if(!candidates.size)return []
 const {nodes,rows,columns,gridIndices,indexByCell}=grid
 const anchorCol=Math.floor(gridIndices[anchor]/rows),farCol=Math.floor(gridIndices[far]/rows)
 const direction=Math.sign(anchorCol-farCol),span=Math.min(96,Math.floor(Math.abs(anchorCol-farCol)/3))
 if(span<2)return []
 const boundary=anchorCol-span*direction
 const masks=new Uint8Array(nodes.length)
 for(let i=0;i<nodes.length;i++){
  const col=Math.floor(gridIndices[i]/rows)
  if((col-boundary)*direction<=0)continue
  cutDeepSourceTiles(nodes[i],z,key=>{masks[i]|=candidates.get(key)??0})
 }
 const visited=new Uint8Array(nodes.length),stack=new Int32Array(nodes.length),result=[]
 for(const [key,mask] of candidates){
  let length=0,crossed=false
  if(!(masks[anchor]&mask)){
   stack[length++]=anchor
   visited[anchor]=mask
  }
  while(length&&!crossed){
   const cell=gridIndices[stack[--length]]
   const col=Math.floor(cell/rows),row=cell%rows
   for(let dx=-1;dx<=1&&!crossed;dx++)for(let dy=-1;dy<=1;dy++){
    if((!dx&&!dy)||col+dx<0||col+dx>=columns||row+dy<0||row+dy>=rows)continue
    const next=indexByCell.get(cell+dx*rows+dy)
    if(next===undefined||visited[next]===mask||(masks[next]&mask))continue
    if(col+dx===boundary){crossed=true;break}
    visited[next]=mask
    stack[length++]=next
   }
  }
  if(!crossed)result.push(key)
 }
 return result
}

const PREFIX_WARM_LIMIT=8
const FULL_WARM_LIMIT=8
const READY_LIMIT=6
const KEEP_TERMINAL_WARM=true

const SOURCE_BYTE_LIMIT=16*1024*1024
const PREFIX_RESERVE=8388608

const NATIVE_TILE=512

// Each bit represents reachability while forbidding one native image.
// The graph and its neighbour order are the same as the first fine search.
function avoidingSources(grid, forbidden, candidates) {
 const {nodes,gridIndices,indexByCell,rows,columns,start,end}=grid
 const reachable=new Uint32Array(nodes.length)
 const dirty=new Uint8Array(nodes.length),queue=new Int32Array(nodes.length)
 let head=0,tail=0,length=0
 function queueNode(node){
  if(dirty[node])return
  dirty[node]=1
  queue[tail]=node
  tail=(tail+1)%queue.length
  length++
 }
 reachable[start]=(candidates&~forbidden[start])>>>0
 queueNode(start)
 while(length){
  const node=queue[head]
  head=(head+1)%queue.length
  length--
  dirty[node]=0
  const nextBits=reachable[node]
  if(!nextBits)continue
  if(reachable[end]===candidates)break
  const cell=gridIndices[node],col=Math.floor(cell/rows),row=cell%rows
  for(let dc=-1;dc<=1;dc++)for(let dr=-1;dr<=1;dr++){
   if(!(dc||dr)||col+dc<0||col+dc>=columns||row+dr<0||row+dr>=rows)continue
   const next=indexByCell.get(cell+dc*rows+dr)
   if(next===undefined)continue
   const previous=reachable[next]
   const value=(previous|(nextBits&~forbidden[next]))>>>0
   if(value===previous)continue
   reachable[next]=value
   queueNode(next)
  }
 }
 return (candidates&~reachable[end])>>>0
}

function deepNodeSources([lon,lat],z,emit){
 if(!Number.isFinite(lon)||!Number.isFinite(lat)||Math.abs(lat)>85.05112878)return
 const width=2**(z-1),size=NATIVE_TILE*width
 const x=Math.floor((lon+180)/360*size-.5)
 const y=Math.floor(Math.max(0,Math.min(size-1,(1-Math.asinh(Math.tan(lat*Math.PI/180))/Math.PI)*size/2-.5)))
 const bottom=Math.min(size-1,y+1+HALO)
 for(let row=Math.floor(Math.max(0,y-HALO)/NATIVE_TILE);row<=Math.floor(bottom/NATIVE_TILE);row++){
  const required=Math.min(NATIVE_TILE,bottom-row*NATIVE_TILE+2)
  if(required<=MAX_PREFIX_ROWS)continue
  for(let col=Math.floor((x-HALO)/NATIVE_TILE);col<=Math.floor((x+1+HALO)/NATIVE_TILE);col++){
   emit(row*width+((col+width)%width))
  }
 }
}

function globalCompulsorySources(grid,z){
 const width=2**(z-1),sets=new Map(),flat=[]
 const offsets=new Int32Array(grid.nodes.length+1)
 for(const [node,point] of grid.nodes.entries()){
  deepNodeSources(point,z,key=>{
   if(!sets.has(key))sets.set(key,sets.size)
   flat.push(sets.get(key))
  })
  offsets[node+1]=flat.length
 }
 if(sets.size>64)return []
 const keys=[...sets.keys()],mandatory=[]
 for(let begin=0;begin<keys.length;begin+=32){
  const end=Math.min(keys.length,begin+32),forbidden=new Uint32Array(grid.nodes.length)
  const mask=(0xffffffff>>>(32-(end-begin)))>>>0
  for(let i=0;i<forbidden.length;i++)for(let k=offsets[i];k<offsets[i+1];k++){
   const id=flat[k]
   if(id>=begin&&id<end)forbidden[i]|=1<<(id-begin)
  }
  const required=avoidingSources(grid,forbidden,mask)
  for(let index=begin;index<end;index++)if(required&(1<<(index-begin))){
   const key=keys[index]
   mandatory.push((z-1)+'/'+(key%width)+'/'+Math.floor(key/width))
  }
 }
 return mandatory
}

const TERMINAL_DECODE_LIMIT=1,JOIN_TERMINAL_DECODE=false
