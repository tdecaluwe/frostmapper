// Snow-season data as tile levels (src/tiles/graph.js):
//
//   years     root: one winter of one chunk, as collected. Key "cx/cy/year"
//             (the winter's end year). In memory as 12-byte cells
//             (packed-winter.js), so summaries at any depth read intervals
//             without decoding; stored as the same bytes, deflate-compressed
//             (about 30–45 KB a winter, under a millisecond to load).
//   summary   one chunk's statistics over a set of winters at one depth. Key
//             "cx/cy/depth/<summary key>" (summaryKey below). Per cell what
//             summarizeAnnualSeasons gives.
//   cells     1 km display data of one chunk (zoom 4): per pixel sums and
//             counts of one metric. Key "depth/metric/4/cx/cy". Computed from
//             the summary of the chunk's collected winters; cheap, so kept in
//             memory only.
//   pyramid   zooms 0–3, each tile from its 4 children's sums and counts, so
//             averages stay exact. Key "depth/metric/z/x/y".
//
// renderSnowAggregate turns a cells or pyramid tile into display pixels, and
// summaryRecord reads one cell of a summary for inspection.
import {TileGraph} from '../../tiles/graph.js?v=responsive-v7'
import {CHUNK_SIZE,CHUNK_CELLS} from './chunk-grid.js?v=chunk-grid-v1'
import {calendarTables,seasonStatistics} from './annual-seasons.js?v=snow-levels-v2'
import {packWinter,winterLayout} from './packed-winter.js?v=winter-bytes-v1'
import {SNOW_DEPTHS_CM,depthIndex} from './depths.js?v=snow-serial-v6'
import {nativeCell,inSnowDomain,SNOW_RESOLUTIONS,CHUNK_METRES} from './chunk-grid.js?v=chunk-grid-v1'
import {SNOW_EXTENT,snowColor} from './grid.js?v=snow-serial-v6'

export const METRICS=Object.freeze(['length','start','end'])
export const CHUNK_ZOOM=SNOW_RESOLUTIONS.length-1
// Chunks across and down the model extent.
export const CHUNK_COLUMNS=Math.ceil((SNOW_EXTENT[2]-SNOW_EXTENT[0])/CHUNK_METRES),CHUNK_ROWS=Math.ceil((SNOW_EXTENT[3]-SNOW_EXTENT[1])/CHUNK_METRES)
const MAX_WINDOW=112

// ---- Summary keys --------------------------------------------------------
// 128 bits as 32 hex digits: 16 bits for the end year of the newest included
// winter (included by definition, so its bit is implicit), then 112 bits
// where bit k means winter year-1-k is included, and a sentinel 1 at bit N-1
// marks the window length N. A summary depends only on which winters it
// includes and N, so equal keys always mean equal statistics.

/** Key for `included` winters (end years) of a window of `window` winters
 * ending at `newest`; null when none is included. */
export function summaryKey(included,window){
 if(!Number.isInteger(window)||window<1||window>MAX_WINDOW)throw new RangeError(`A summary window holds 1–${MAX_WINDOW} winters`)
 if(!included.length)return null
 const newest=Math.max(...included)
 let bits=1n<<BigInt(window-1)
 for(const year of included){
  const k=newest-1-year
  if(year===newest)continue
  if(!Number.isInteger(year)||k<0||k>=window-1)throw new RangeError('Winter outside the summary window')
  bits|=1n<<BigInt(k)
 }
 return newest.toString(16).padStart(4,'0')+bits.toString(16).padStart(28,'0')
}
/** {newest, window, included:[end years, oldest first]} */
export function parseSummaryKey(key){
 if(!/^[0-9a-f]{32}$/.test(key))throw new RangeError('Invalid summary key')
 const newest=parseInt(key.slice(0,4),16),bits=BigInt('0x'+key.slice(4))
 if(!bits)throw new RangeError('Invalid summary key')
 const window=bits.toString(2).length,included=[]
 for(let k=window-2;k>=0;k--)if(bits&(1n<<BigInt(k)))included.push(newest-1-k)
 included.push(newest)
 return {newest,window,included}
}

// ---- Computations (pure; may run on a pool worker) ------------------------

// Bytes through a compression stream, as an ArrayBuffer.
const transform=(bytes,stream)=>new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer()

/** A collected winter in memory form: {year, ranges, packed}. winter:
 * {endpoints, quality} per cell (estimateWinterIntervals). */
export function collectedWinter(year,winter,ranges=SNOW_DEPTHS_CM.length){return {year,ranges,packed:packWinter(winter,{cells:CHUNK_CELLS,ranges})}}
/** Statistics of one chunk over the included winters at `minimumDepth`, as
 * summarizeAnnualSeasons gives them per cell. winters: [{year, ranges,
 * packed}] in any order. */
export function computeSummary(cx,cy,minimumDepth,key,winters){
 const level=depthIndex(minimumDepth),{newest,window,included}=parseSummaryKey(key)
 const cohort={firstEndYear:newest-window+1,years:window}
 const byYear=new Map(winters.map(winter=>[winter.year,winter]))
 if(included.some(year=>!byYear.has(year)))throw new Error('Missing winter for summary')
 const packed=included.map(year=>byYear.get(year).packed),tables=included.map(year=>calendarTables(year)),count=included.length
 const ranges=byYear.get(newest).ranges
 if(winters.some(winter=>winter.ranges!==ranges)||level>=ranges)throw new Error('Winters with different depth ranges')
 const summary={cx,cy,minimumDepth,key,window,loadedYears:count,
  state:new Uint8Array(CHUNK_CELLS),start:new Uint16Array(CHUNK_CELLS),end:new Uint16Array(CHUNK_CELLS),total:new Uint16Array(CHUNK_CELLS),unknown:new Uint8Array(CHUNK_CELLS),
  minimum:new Uint16Array(CHUNK_CELLS),maximum:new Uint16Array(CHUNK_CELLS),wholeMin:new Uint8Array(CHUNK_CELLS),wholeMax:new Uint8Array(CHUNK_CELLS)}
 // This depth's fields (packed-winter.js).
 const layout=winterLayout(ranges),bytes=layout.bytes,fields=layout.fields
 const {qualityByte,qualityShift,qualityMask}=layout,qualityWide=qualityShift+layout.qualityBits>8
 // an endpoint is its low byte and one bit of the cell's tail
 const startField=layout.start[level],endField=layout.end[level]
 const startHigh=fields+(startField>>>3),startBit=startField&7,endHigh=fields+(endField>>>3),endBit=endField&7
 const starts=new Int16Array(count),ends=new Int16Array(count),record={}
 // Cells inside the model extent (a chunk at its east or south edge is cut).
 const columns=Math.min(CHUNK_SIZE,(SNOW_EXTENT[2]-SNOW_EXTENT[0])/1000-cx*CHUNK_SIZE),rows=Math.min(CHUNK_SIZE,(SNOW_EXTENT[3]-SNOW_EXTENT[1])/1000-cy*CHUNK_SIZE)
 for(let index=0;index<CHUNK_CELLS;index++){
  if(index%CHUNK_SIZE>=columns||index>=rows*CHUNK_SIZE)continue
  const at=index*bytes
  let n=0,unknown=0
  for(let w=0;w<count;w++){
   const p=packed[w],qi=at+qualityByte
   if(((qualityWide?p[qi]|p[qi+1]<<8:p[qi])>>>qualityShift&qualityMask)<=level){unknown++;continue}
   const s=p[at+startField]|(p[at+startHigh]>>>startBit&1)<<8
   const e=p[at+endField]|(p[at+endHigh]>>>endBit&1)<<8
   if(s===e){starts[n]=365;ends[n]=-1}else{starts[n]=tables[w].start[s];ends[n]=tables[w].end[e]}
   n++
  }
  seasonStatistics(starts,ends,n,cohort,count,record)
  summary.state[index]=record.days===null?3:record.days===0?2:1
  summary.unknown[index]=unknown;summary.minimum[index]=record.minimum;summary.maximum[index]=record.maximum
  if(record.days){
   summary.start[index]=record.start;summary.end[index]=record.end;summary.total[index]=Math.round(record.days*window)
   summary.wholeMin[index]=record.whole;summary.wholeMax[index]=record.whole+window-n
  }
 }
 return summary
}

function summaryValue(summary,index,metric){
 const state=summary.state[index]
 if(!state||state===3)return null
 if(state===2)return metric==='length'?0:null
 return metric==='length'?summary.total[index]/summary.window:summary[metric][index]
}

/** One cell of a summary as the inspection record (null: nothing collected). */
export function summaryRecord(summary,index){
 if(!summary||!summary.state[index])return null
 const state=summary.state[index],unknownYears=summary.unknown[index],years=summary.window
 const date=n=>new Date(Date.UTC(2001,8,1)+n*86400000).toISOString().slice(5,10)
 return {status:summary.loadedYears<years?'provisional':unknownYears?'bounded':'complete',minimumDepth:summary.minimumDepth,loadedYears:summary.loadedYears,totalYears:years,unknownYears,
  lengthBounds:{minimum:summary.minimum[index],maximum:summary.maximum[index]},
  days:state===3?null:state===2?0:summary.total[index]/years,
  start:state===1?date(summary.start[index]):null,end:state===1?date(summary.end[index]):null,
  wholeYears:state===1?{minimum:summary.wholeMin[index],maximum:summary.wholeMax[index]}:null}
}

/** Per-pixel sums and counts of a display tile. `partial` counts values from
 * provisional cells, `completion` sums their fraction of winters loaded. */
export function emptyAggregate(){return {sums:new Float64Array(CHUNK_CELLS),counts:new Uint16Array(CHUNK_CELLS),partial:new Uint16Array(CHUNK_CELLS),completion:new Float64Array(CHUNK_CELLS)}}

// Stored forms of summaries and display aggregates: their per-cell arrays
// back to back (wider types first, so each starts aligned), deflate-
// compressed, with the scalars alongside.
const SUMMARY_ARRAYS=[['start',Uint16Array],['end',Uint16Array],['total',Uint16Array],['minimum',Uint16Array],['maximum',Uint16Array],['state',Uint8Array],['unknown',Uint8Array],['wholeMin',Uint8Array],['wholeMax',Uint8Array]]
const AGGREGATE_ARRAYS=[['sums',Float64Array],['completion',Float64Array],['counts',Uint16Array],['partial',Uint16Array]]
async function packArrays(value,arrays,meta={}){
 const bytes=new Uint8Array(arrays.reduce((sum,[name])=>sum+value[name].byteLength,0));let offset=0
 for(const [name] of arrays){const array=value[name];bytes.set(new Uint8Array(array.buffer,array.byteOffset,array.byteLength),offset);offset+=array.byteLength}
 return globalThis.CompressionStream?{format:'deflate',meta,data:await transform(bytes,new CompressionStream('deflate-raw'))}:{format:'raw',meta,data:bytes.buffer}
}
async function unpackArrays(stored,arrays){
 if(!['deflate','raw'].includes(stored?.format))throw new Error('Unknown stored format')
 const buffer=stored.format==='raw'?stored.data:await transform(new Uint8Array(stored.data),new DecompressionStream('deflate-raw'))
 if(buffer.byteLength!==CHUNK_CELLS*arrays.reduce((sum,[,Type])=>sum+Type.BYTES_PER_ELEMENT,0))throw new Error('Stored tile has the wrong size')
 const value={...stored.meta};let offset=0
 for(const [name,Type] of arrays){value[name]=new Type(buffer,offset,CHUNK_CELLS);offset+=CHUNK_CELLS*Type.BYTES_PER_ELEMENT}
 return value
}

/** Zoom-4 aggregate of one chunk (null summary: nothing collected). */
export function aggregateSummary(summary,metric){
 const result=emptyAggregate()
 if(!summary)return result
 const provisional=summary.loadedYears<summary.window,fraction=summary.loadedYears/summary.window
 for(let index=0;index<CHUNK_CELLS;index++){
  const value=summaryValue(summary,index,metric)
  if(value===null||!Number.isFinite(value))continue
  result.sums[index]+=value;result.counts[index]++
  if(provisional){result.partial[index]++;result.completion[index]+=fraction}
 }
 return result
}

/** A coarser tile from its children [top-left, top-right, bottom-left,
 * bottom-right] (null for a child outside the grid). */
export function mergeAggregates(children){
 const result=emptyAggregate()
 children.forEach((child,quadrant)=>{
  if(!child)return
  const left=(quadrant&1)*CHUNK_SIZE,top=(quadrant>>1)*CHUNK_SIZE
  for(let row=0;row<CHUNK_SIZE;row++)for(let col=0;col<CHUNK_SIZE;col++){
   const from=row*CHUNK_SIZE+col,to=((top+row)>>1)*CHUNK_SIZE+((left+col)>>1)
   if(!child.counts[from])continue
   result.sums[to]+=child.sums[from];result.counts[to]+=child.counts[from]
   result.partial[to]+=child.partial[from];result.completion[to]+=child.completion[from]
  }
 })
 return result
}

/** Display pixels (RGBA) of an aggregate at zoom z, with the season lengths
 * from `lengths` (the length aggregate of the same tile) and opacity bands
 * for provisional pixels, as the snow worker's renderer gave them. */
export function renderSnowAggregate(aggregate,lengths,metric,z){
 const scale=SNOW_RESOLUTIONS[z]/1000,area=scale*scale,pixels=new Uint8ClampedArray(CHUNK_CELLS*4)
 let bands
 for(let i=0;i<CHUNK_CELLS;i++){
  const count=aggregate.counts[i];if(!count)continue
  const value=aggregate.sums[i]/count
  pixels.set(snowColor({days:metric==='start'?365-value:value},'length'),i*4);pixels[i*4+3]=Math.max(1,Math.round(255*count/area))
  const partial=aggregate.partial[i]
  if(partial){
   bands??=new Uint8Array(CHUNK_CELLS*2)
   const completeCount=count-partial
   bands[i*2]=completeCount+aggregate.completion[i]>count/2+1e-9?2:1
   bands[i*2+1]=Math.round(255*(completeCount+partial/2)/area)
  }
 }
 if(lengths){pixels.seasonLengths=new Float32Array(CHUNK_CELLS).fill(NaN);for(let i=0;i<CHUNK_CELLS;i++)if(lengths.counts[i])pixels.seasonLengths[i]=lengths.sums[i]/lengths.counts[i]}
 if(bands)pixels.bands=bands
 return pixels
}

// ---- Levels ----------------------------------------------------------------

const chunkOf=key=>key.split('/').slice(0,2).join('/')
const aggregateBytes=()=>CHUNK_CELLS*20

/** Collected winters. Tiles are put by collection; a missing one is
 * collected on demand through `collect(cx, cy, year, {signal})` → {endpoints,
 * quality}, if given. */
export class SnowYears extends TileGraph(){
 constructor({store=null,collect=null,ranges=SNOW_DEPTHS_CM.length,broadcast}={}){
  super();this.collect=collect;this.ranges=ranges;this.available=new Map()
  this.initGraph({name:'snow winters',store,memory:48,size:stored=>stored?.data?.byteLength??0,...(broadcast!==undefined?{broadcast}:{})})
 }
 async encodeTile({ranges,packed}){
  const bytes=new Uint8Array(packed.buffer,packed.byteOffset,packed.byteLength)
  return globalThis.CompressionStream?{format:'bytes-deflate',ranges,data:await transform(bytes,new CompressionStream('deflate-raw'))}:{format:'bytes',ranges,data:bytes.slice().buffer}
 }
 async decodeTile(stored,key){
  // Winters stored before as 9-bit fields in words ('packed', 'packed-deflate') are not read: they were discarded.
  if(stored?.ranges!==this.ranges||!['bytes','bytes-deflate'].includes(stored.format))throw new Error('Unknown stored winter format')
  const bytes=stored.format==='bytes'?stored.data:await transform(new Uint8Array(stored.data),new DecompressionStream('deflate-raw'))
  const packed=new Uint8Array(bytes)
  if(packed.length!==CHUNK_CELLS*winterLayout(this.ranges).bytes)throw new Error('Stored winter has the wrong size')
  return {year:Number(key.split('/')[2]),ranges:this.ranges,packed}
 }
 /** Winters another tab stored: known from now on, and everything derived
 * from them updates. */
 async tilesStoredElsewhere(keys){
  for(const key of keys)(await this.collected(chunkOf(key))).add(Number(key.split('/')[2]))
  this.invalidateTiles(keys)
 }
 /** Stores a collected winter: {endpoints, quality} per cell, as
 * estimateWinterIntervals gives them. */
 putWinter(cx,cy,year,winter,{owner}={}){return this.putTile(`${cx}/${cy}/${year}`,collectedWinter(year,winter,this.ranges),undefined,{owner})}
 /** Deleted winters are no longer collected. */
 async tilesRemoved(keys){
  for(const key of keys)(await this.collected(chunkOf(key))).delete(Number(key.split('/')[2]))
  super.tilesRemoved(keys)
 }
 /** End years of the winters collected for a chunk, in order. */
 async availableYears(cx,cy){return [...await this.collected(`${cx}/${cy}`)].sort((a,b)=>a-b)}
 // The set of a chunk's collected years, listed from the store once.
 collected(chunk){
  if(!this.available.has(chunk))this.available.set(chunk,(async()=>new Set(this.graph.store?(await this.graph.store.keys(`${chunk}/`)).map(key=>Number(key.split('/')[2])):[]))())
  return this.available.get(chunk)
 }
 async computeTile(key,values,{signal}){
  if(!this.collect)throw new Error(`Winter ${key} is not collected`)
  const [cx,cy,year]=key.split('/').map(Number)
  return collectedWinter(year,await this.collect(cx,cy,year,{signal}),this.ranges)
 }
 async putTile(key,value,version,options){
  ;(await this.collected(chunkOf(key))).add(Number(key.split('/')[2]))
  return super.putTile(key,value,version,options)
 }
 async clearStorage(){this.available.clear();return super.clearStorage()}
}

/** Statistics per chunk, depth and set of winters. */
export class SnowSummaries extends TileGraph(){
 constructor(years,{store=null,compute=computeSummary}={}){
  super();this.years=years;this.compute=compute
  this.initGraph({name:'snow summaries',store,memory:24,inputLevels:[years],size:stored=>stored?.data?.byteLength??0})
 }
 encodeTile(summary){const {cx,cy,minimumDepth,key,window,loadedYears}=summary;return packArrays(summary,SUMMARY_ARRAYS,{cx,cy,minimumDepth,key,window,loadedYears})}
 decodeTile(stored){return unpackArrays(stored,SUMMARY_ARRAYS)}
 // A chunk's summary at a depth replaces the one over fewer winters: once
 // stored, the chunk's other summaries at that depth are deleted.
 async storeTile(key,value,version,owner){
  await super.storeTile(key,value,version,owner)
  const store=this.graph.store,chunkDepth=key.split('/').slice(0,3).join('/')+'/'
  for(const other of await store.keys?.(chunkDepth)??[])if(other!==key)await store.delete(other)
 }
 tileInputs(key){
  const [cx,cy,,summary]=key.split('/')
  return parseSummaryKey(summary).included.map(year=>({level:this.years,key:`${cx}/${cy}/${year}`}))
 }
 async computeTile(key,winters,{signal}){
  const [cx,cy,depth,summary]=key.split('/'),{included}=parseSummaryKey(summary)
  return this.compute(Number(cx),Number(cy),Number(depth),summary,winters.map((winter,i)=>({year:included[i],...winter})),{signal})
 }
 // A rewritten winter changes the summaries that include it.
 dependentTiles(level,keys){
  const affected=new Set(),known=new Set([...this.graph.versions.keys(),...this.graph.memory.keys()])
  for(const changed of keys){
   const [cx,cy,year]=changed.split('/')
   for(const key of known){const [x,y,,summary]=key.split('/');if(x===cx&&y===cy&&parseSummaryKey(summary).included.includes(Number(year)))affected.add(key)}
  }
  return [...affected]
 }
}

/** Ancestors (zooms 0–3) of zoom-4 chunk tiles, for every depth and metric
 * given. */
function pyramidKeys(chunks,depths,metrics){
 const keys=new Set()
 for(const [cx,cy] of chunks)for(const depth of depths)for(const metric of metrics)for(let z=CHUNK_ZOOM-1;z>=0;z--){const shift=CHUNK_ZOOM-z;keys.add(`${depth}/${metric}/${z}/${cx>>shift}/${cy>>shift}`)}
 return [...keys]
}

/** Zoom-4 display aggregates, from the summary of each chunk's collected
 * winters within the window. */
export class SnowChunkTiles extends TileGraph(){
 constructor(years,summaries,{window=20,lastEndYear}){
  super();Object.assign(this,{years,summaries,window,lastEndYear})
  this.initGraph({name:'snow display (1 km)',memory:64,inputLevels:[summaries,years],root:false,size:aggregateBytes})
 }
 async summaryKey(cx,cy){
  const first=this.lastEndYear-this.window+1
  const included=(await this.years.availableYears(cx,cy)).filter(year=>year>=first&&year<=this.lastEndYear)
  return summaryKey(included,this.window)
 }
 async tileInputs(key){
  const [depth,,,cx,cy]=key.split('/'),summary=await this.summaryKey(Number(cx),Number(cy))
  return summary?[{level:this.summaries,key:`${cx}/${cy}/${depth}/${summary}`}]:[]
 }
 computeTile(key,[summary]){return aggregateSummary(summary??null,key.split('/')[1])}
 dependentTiles(level,keys){
  // A summary changes its own depth; a new winter, every depth.
  const depths=level===this.summaries?null:SNOW_DEPTHS_CM,result=[]
  for(const key of keys){
   const [cx,cy,depth]=key.split('/')
   for(const d of depths??[Number(depth)])for(const metric of METRICS)result.push(`${d}/${metric}/${CHUNK_ZOOM}/${cx}/${cy}`)
  }
  return [...new Set(result)]
 }
}

/** Display aggregates at zooms 0–3, from their children. */
export class SnowPyramid extends TileGraph(){
 constructor(chunkTiles,{store=null}={}){
  super();this.chunkTiles=chunkTiles
  this.initGraph({name:'snow display (overview)',store,memory:32,inputLevels:[chunkTiles],root:false,size:stored=>stored?.data?.byteLength??0})
 }
 encodeTile(aggregate){return packArrays(aggregate,AGGREGATE_ARRAYS)}
 decodeTile(stored){return unpackArrays(stored,AGGREGATE_ARRAYS)}
 tileInputs(key){
  const [depth,metric,z,x,y]=key.split('/'),level=Number(z)+1===CHUNK_ZOOM?this.chunkTiles:this
  const shift=CHUNK_ZOOM-Number(z)-1,inputs=[]
  for(let quadrant=0;quadrant<4;quadrant++){
   const cx=2*Number(x)+(quadrant&1),cy=2*Number(y)+(quadrant>>1)
   if(cx<<shift<CHUNK_COLUMNS&&cy<<shift<CHUNK_ROWS)inputs.push({level,key:`${depth}/${metric}/${Number(z)+1}/${cx}/${cy}`,quadrant})
  }
  return inputs
 }
 async computeTile(key,values){
  const inputs=this.tileInputs(key),children=[null,null,null,null]
  inputs.forEach((input,i)=>{children[input.quadrant]=values[i]})
  return mergeAggregates(children)
 }
 dependentTiles(level,keys){
  const byKind=new Map()
  for(const key of keys){const [depth,metric,,cx,cy]=key.split('/');const kind=`${depth}/${metric}`;if(!byKind.has(kind))byKind.set(kind,[]);byKind.get(kind).push([Number(cx),Number(cy)])}
  const result=[]
  for(const [kind,chunks] of byKind){const [depth,metric]=kind.split('/');result.push(...pyramidKeys(chunks,[depth],[metric]))}
  return result
 }
}

/** The snow levels over the given stores: {years, summaries, chunkTiles,
 * pyramid, tile(depth, metric, z, x, y), inspect(cx, cy, index, depth),
 * owner}. Tiles are used and stored for `owner` (the snow layer). */
export function snowLevels({stores={},window=20,lastEndYear,collect=null,computeSummary:compute,broadcast,owner}={}){
 const years=new SnowYears({store:stores.years,collect,broadcast})
 const summaries=new SnowSummaries(years,{store:stores.summaries,...(compute?{compute}:{})})
 const chunkTiles=new SnowChunkTiles(years,summaries,{window,lastEndYear})
 const pyramid=new SnowPyramid(chunkTiles,{store:stores.pyramid})
 const aggregate=(depth,metric,z,x,y,options)=>(z===CHUNK_ZOOM?chunkTiles:pyramid).fetchTile(`${depth}/${metric}/${z}/${x}/${y}`,{owner,...options})
 return {years,summaries,chunkTiles,pyramid,aggregate,owner,
  /** Display pixels of one tile, as the snow worker rendered them. */
  async tile(depth,metric,z,x,y,options){
   const [values,lengths]=await Promise.all([aggregate(depth,metric,z,x,y,options),metric==='length'?null:aggregate(depth,'length',z,x,y,options)])
   return renderSnowAggregate(values,lengths??values,metric,z)
  },
  /** The inspection record of one cell. */
  async inspect(cx,cy,index,depth,options){
   const key=await chunkTiles.summaryKey(cx,cy)
   if(!key||!inSnowDomain(nativeCell(cx,cy,index)))return null
   return summaryRecord(await summaries.fetchTile(`${cx}/${cy}/${depth}/${key}`,{owner,...options}),index)
  }}
}
