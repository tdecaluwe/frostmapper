// Pool job (src/workers/pool.js): collects one winter of one chunk from the
// NVE seNorge archive. It downloads the winter's daily snow depth (and snow
// water equivalent for days of unknown depth, as the archive source does),
// estimates each cell's nested snow intervals, and returns them for the
// winter tile ({endpoints, quality}, levels.js).
//
// The page paces downloads (rate-limit.js): before each one the job asks for
// a slot (ctx.request 'snow-slot') and afterwards reports the outcome
// ('snow-download'). Downloads hold a Web Lock across tabs for the whole
// response body and release the worker while they run (ctx.wait). The
// winter is collected under a per-winter lock, after asking the page whether
// another tab has stored it meanwhile ('snow-winter-stored').
import {fourMonthWindows,archiveUrl,parseArchiveArray,PackedSnowDepthHistory,transientSnowError} from './archive-source.js?v=snow-serial-v6'
import {retryAfterMs} from './download-gate.js?v=snow-serial-v6'
import {snowFetchBlock} from './area-grid.js?v=snow-serial-v6'
import {snowDepthBand} from './depths.js?v=snow-serial-v6'
import {estimateWinterIntervals,SNOW_RANGES} from './annual-seasons.js?v=snow-levels-v2'
import {CHUNK_SIZE,CHUNK_CELLS} from './chunk-grid.js?v=chunk-grid-v1'

const DAY=86400000,DOWNLOAD_LOCK='frostmapper:senorge:download',ATTEMPTS=3,PROGRESS_MS=1000
const dayNumber=date=>Date.parse(`${date}T00:00:00Z`)/DAY

/** One chunk-winter: {endpoints: start0, end0, ... per chunk cell, quality:
 * known depths per chunk cell}; cells outside the model stay zero.
 * download(url) → ArrayBuffer of an archive response. `pause` (a pool
 * job's ctx.yield) ends a step between chunks of the work. */
const DAYS_PER_STEP=8,ROWS_PER_STEP=256
export async function collectWinter(cx,cy,year,{download,pause=async()=>{}}){
 const block=snowFetchBlock(cx,cy),startDate=`${year-1}-09-01`,endDate=`${year}-08-31`,start=dayNumber(startDate)
 const windows=fourMonthWindows(startDate,endDate),days=dayNumber(endDate)-start+1
 const history=new PackedSnowDepthHistory({cells:block.cells,days,indices:Array.from({length:block.cells},(_,i)=>i)})
 const consume=async(buffer,window,theme)=>{
  await pause()
  const array=parseArchiveArray(buffer,{days:window.days,width:block.width,height:block.height},theme==='sd'?'snow_depth':'snow_water_equivalent')
  for(let t=0;t<window.days;t++){
   if(t&&t%DAYS_PER_STEP===0)await pause()
   const day=window.offset+t
   // Archive rows run south to north; cells here are north first.
   for(let south=0;south<block.height;south++)for(let col=0;col<block.width;col++){
    const row=(block.height-1-south)*block.width+col,value=array.view.getFloat32(array.offset+4*(t*block.cells+south*block.width+col))
    if(theme==='sd'){history.set(row,day,snowDepthBand(value));continue}
    // Positive snow water equivalent establishes snow of unknown depth.
    if(history.get(row,day)===7&&Number.isFinite(value)&&value>0&&value!==65535)history.set(row,day,6)
   }
  }
 }
 for(const window of windows)await consume(await download(archiveUrl('sd',window,block)),window,'sd')
 // As the archive source: snow water equivalent for cells with 1-8 unknown
 // days, fetched in runs of consecutive dates within a calendar year.
 const dates=new Set()
 await pause()
 for(let row=0;row<block.cells;row++){
  if(row&&row%ROWS_PER_STEP===0)await pause()
  if(history.unknown[row]>0&&history.unknown[row]<=8)for(let d=0;d<days;d++)if(history.get(row,d)===7)dates.add(d)
 }
 const groups=[]
 for(const offset of [...dates].sort((a,b)=>a-b)){
  const first=start+offset,calendarYear=new Date(first*DAY).getUTCFullYear(),last=groups.at(-1)
  if(last&&last.last+1===first&&last.year===calendarYear&&last.days<123){last.last=first;last.lastIndex++;last.days++}
  else groups.push({year:calendarYear,first,last:first,offset,days:1,firstIndex:first-Date.UTC(calendarYear,0,1)/DAY,lastIndex:first-Date.UTC(calendarYear,0,1)/DAY})
 }
 for(const window of groups)await consume(await download(archiveUrl('swe',window,block)),window,'swe')
 const endpoints=new Uint16Array(CHUNK_CELLS*2*SNOW_RANGES),quality=new Uint8Array(CHUNK_CELLS)
 for(let row=0;row<block.cells;row++){
  if(row%ROWS_PER_STEP===0)await pause()
  const index=Math.floor(row/block.width)*CHUNK_SIZE+row%block.width
  quality[index]=estimateWinterIntervals(history.bands(row),0,year,endpoints,index*2*SNOW_RANGES)
 }
 return {endpoints,quality}
}

// Holds a Web Lock until release() (none where Web Locks are unavailable).
function acquire(locks,name,signal){
 if(!locks?.request)return Promise.resolve(()=>{})
 return new Promise((resolve,reject)=>{locks.request(name,{signal},()=>new Promise(release=>resolve(release))).catch(reject)})
}

/** The job's run(payload, ctx) with the given fetch and locks (tests). */
export function collectionJob({fetchImpl=(...args)=>fetch(...args),locks=globalThis.navigator?.locks}={}){
 return async function run({cx,cy,year},ctx){
  let reported=0
  const progress=()=>{const now=Date.now();if(now-reported>=PROGRESS_MS){reported=now;ctx.notify('snow-progress',{cx,cy,year})}}
  // One archive response under the download lock, its body included.
  const fetchLocked=async url=>{
   const release=await acquire(locks,DOWNLOAD_LOCK,ctx.signal)
   try{
    const response=await fetchImpl(url,{signal:AbortSignal.any([ctx.signal,AbortSignal.timeout(120000)]),cache:'no-store'})
    if(!response.ok){
     const error=new Error(`Snow archive: HTTP ${response.status}`);error.status=response.status;error.retryAfter=retryAfterMs(response.headers?.get?.('Retry-After'))
     response.body?.cancel?.().catch(()=>{});throw error
    }
    if(!response.body)return await response.arrayBuffer()
    return await new Response(response.body.pipeThrough(new TransformStream({transform(chunk,controller){progress();controller.enqueue(chunk)}}))).arrayBuffer()
   }finally{release()}
  }
  const download=async url=>{
   for(let attempt=1;;attempt++){
    await ctx.request('snow-slot')
    try{const buffer=await ctx.wait(fetchLocked(url));ctx.notify('snow-download',{ok:true});progress();return buffer}
    catch(error){
     if(ctx.signal.aborted)throw error
     const transient=transientSnowError(error)
     ctx.notify('snow-download',{ok:false,transient,status:error.status??null,retryAfter:error.retryAfter??null})
     if(!transient||attempt>=ATTEMPTS)throw error
    }
   }
  }
  const release=await ctx.wait(acquire(locks,`frostmapper:senorge:winter:${cx}/${cy}/${year}`,ctx.signal))
  try{
   if(await ctx.request('snow-winter-stored',{cx,cy,year}))return {result:{stored:true}}
   const winter=await collectWinter(cx,cy,year,{download,pause:ctx.yield})
   return {result:winter,transfer:[winter.endpoints.buffer,winter.quality.buffer]}
  }catch(error){
   if(ctx.signal.aborted)throw error
   // A failure the page can act on (not a crash of the job).
   return {result:{error:error.message||String(error),transient:transientSnowError(error),status:error.status??null}}
  }finally{release()}
 }
}

// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
// Short steps: the work yields between chunks of days and of cells.
export const steps='short'
export const run=collectionJob()
