import {NestedIntervalCodec} from './interval-codec.js?v=interval-rank-v1'
import {depthIndex,SNOW_DEPTHS_CM} from './depths.js?v=snow-serial-v6'
const DAY=86400000,REFERENCE=Date.UTC(2001,8,1)
export const seasonStart=year=>Date.UTC(year-1,8,1)
export const seasonDays=year=>(Date.UTC(year,8,1)-seasonStart(year))/DAY
/** Nested ranges per winter and cell: one per snow depth. */
export const SNOW_RANGES=SNOW_DEPTHS_CM.length
const codecs=new Map()
/** The stored codec of a winter's `ranges` nested intervals (they depend on
 * the winter's length). */
export function yearCodec(year,ranges=SNOW_RANGES){
 const boundaries=seasonDays(year)+1,key=`${ranges}/${boundaries}`
 if(!codecs.has(key))codecs.set(key,new NestedIntervalCodec(ranges,boundaries))
 return codecs.get(key)
}
/** Bytes per cell and winter for `ranges` nested intervals, the same for
 * every winter (a shorter code is padded). Eight for the five depths. */
export function winterWordBytes(ranges=SNOW_RANGES){return Math.max(yearCodec(2001,ranges).byteLength,yearCodec(2004,ranges).byteLength)}
function longest(bands,offset,first,last,level,possible){
 let start=first,end=first,begin=-1
 for(let d=first;d<=last;d++){
  const v=bands[offset+d]??7,snow=d<last&&(v===7?possible:v===6?(level===0||possible):v>level)
  if(snow&&begin<0)begin=d
  if(!snow&&begin>=0){if(d-begin>end-start){start=begin;end=d}begin=-1}
 }
 return [start,end]
}
/** One winter's nested snow intervals at every depth, from daily depth
 * bands (bands[offset] is Sep 1 of the winter): the main positive-snow
 * season, then the longest deeper run within its parent. Unknown days are
 * tested both bare and covered; matching winners establish an exact
 * interval for every intermediate assignment, including the tie rule.
 * Writes [start, end) offsets from Sep 1 into endpoints[at ...] as start0,
 * end0, start1, end1, ... (equal for none) and returns the number of depths
 * established (the rest are unknown).
 */
export function estimateWinterIntervals(bands,offset,year,endpoints,at=0){
 let parent=[0,seasonDays(year)],certain=0
 for(let level=0;level<SNOW_RANGES;level++){
  let interval=[parent[0],parent[0]]
  if(certain===level){
   const lower=longest(bands,offset,...parent,level,false),upper=longest(bands,offset,...parent,level,true)
   if(lower[0]===upper[0]&&lower[1]===upper[1]){parent=interval=lower;certain++}
  }
  endpoints[at+2*level]=interval[0];endpoints[at+2*level+1]=interval[1]
 }
 return certain
}
/** The same for every winter of a cohort, as codec words (the snow
 * worker's chunks; see interval-codec.js). */
export function estimateAnnualSeasons({startDate,bands},cohort){
 if(!(bands instanceof Uint8Array))throw new TypeError('Expected depth bands')
 const source=Date.parse(`${startDate}T00:00:00Z`),years=cohort.years,bytes=winterWordBytes()
 const data=new Uint8Array(years*bytes),known=new Uint8Array(years),endpoints=new Uint16Array(2*SNOW_RANGES)
 for(let y=0;y<years;y++){
  const year=cohort.firstEndYear+y
  known[y]=estimateWinterIntervals(bands,(seasonStart(year)-source)/DAY,year,endpoints)
  data.set(yearCodec(year).encode(Array.from({length:SNOW_RANGES},(_,r)=>[endpoints[2*r],endpoints[2*r+1]])),y*bytes)
 }
 return {data,known}
}
const md=index=>index>=0&&index<365?new Date(REFERENCE+index*DAY).toISOString().slice(5,10):null
function calendar(ms,start){
 const d=new Date(ms),m=d.getUTCMonth(),day=d.getUTCDate()
 if(m===1&&day===29)return start?181:180 // March 1 / February 28.
 return (Date.UTC(m>=8?2001:2002,m,day)-REFERENCE)/DAY
}
const FEBRUARY_28=180,isLeap=year=>year%4===0&&(year%100!==0||year%400===0)

const tables=new Map()
/** For one winter, each endpoint offset (days from Sep 1 of that winter, as
 * the codec stores them) as a calendar index (0 = Sep 1 ... 364 = Aug 31 of
 * a 365-day reference year): start[s] for a run starting at s, end[e] for a
 * run ending before e. Feb 29 starts round to Mar 1, ends to Feb 28. */
export function calendarTables(year){
 if(!tables.has(year)){
  const days=seasonDays(year),start=new Int16Array(days+1),end=new Int16Array(days+1)
  for(let offset=0;offset<=days;offset++){start[offset]=calendar(seasonStart(year)+offset*DAY,true);end[offset]=offset?calendar(seasonStart(year)+(offset-1)*DAY,false):-1}
  tables.set(year,{start,end})
 }
 return tables.get(year)
}

/** Independent 95% endpoint quantiles, derived entirely from annual words. */
export function summarizeAnnualSeasons({data,known},cohort,minimumDepth=0,completedYears=null){
 const level=depthIndex(minimumDepth),starts=new Int16Array(cohort.years),ends=new Int16Array(cohort.years),bytes=winterWordBytes()
 let n=0,loadedYears=0,unknownYears=0
 for(let y=0;y<cohort.years;y++){
  if(completedYears!==null&&!(completedYears&(1<<y)))continue
  loadedYears++
  if(known[y]<=level){unknownYears++;continue}
  const year=cohort.firstEndYear+y,[s,e]=yearCodec(year).decode(data.subarray(y*bytes,y*bytes+bytes))[level],table=calendarTables(year)
  starts[n]=s===e?365:table.start[s];ends[n]=s===e?-1:table.end[e];n++
 }
 const result=seasonStatistics(starts,ends,n,cohort,loadedYears)
 const common={status:loadedYears<cohort.years?'provisional':unknownYears?'bounded':'complete',minimumDepth,loadedYears,unknownYears,lengthBounds:{minimum:result.minimum,maximum:result.maximum},start:null,end:null,days:null,wholeYears:null}
 if(result.days===null||result.days===0)return {...common,days:result.days}
 return {...common,start:md(result.start),end:md(result.end),days:result.days,wholeYears:{minimum:result.whole,maximum:result.whole+cohort.years-n}}
}

const required=n=>Math.ceil(.95*n-1e-12)
let sortedStarts=new Int16Array(32),sortedEnds=new Int16Array(32)
const leapCounts=new Map()
/** The statistics of summarizeAnnualSeasons from the n winters with a known
 * run at the depth: starts[i]/ends[i] its calendar indices (365/-1 for no
 * run). Winters of the window not among them are missing (not loaded, or
 * of unknown depth). → {days (null: undetermined, 0: no common season),
 * start, end, minimum, maximum (length bounds), whole (winters covering the
 * whole period, of those known)}. Numeric throughout, for summaries of
 * whole chunks; `result` may be reused between calls. */
export function seasonStatistics(starts,ends,n,{firstEndYear,years},loadedYears,result={}){
 if(sortedStarts.length<n){sortedStarts=new Int16Array(n);sortedEnds=new Int16Array(n)}
 const S=sortedStarts.subarray(0,n),E=sortedEnds.subarray(0,n)
 S.set(starts.subarray(0,n));E.set(ends.subarray(0,n));S.sort();E.sort()
 const missing=years-n,upperRank=required(years)-1,lowerRank=years-required(years)
 // Quantiles with the missing winters filled in at the bottom (0, -1) or
 // the top (365, 364).
 const startLo=upperRank<missing?0:S[upperRank-missing],startHi=upperRank<n?S[upperRank]:365
 const endLo=lowerRank<missing?-1:E[lowerRank-missing],endHi=lowerRank<n?E[lowerRank]:364
 result.days=null;result.start=null;result.end=null;result.whole=0
 result.minimum=Math.max(0,endLo-startHi+1);result.maximum=Math.max(0,endHi-startLo+1)
 let start=startLo,end=endLo
 if(loadedYears<years){
  // The inverse empirical CDF estimates the same endpoint quantiles on the
  // available winters. Keep real snow-free winters in both distributions.
  if(!n)return result
  start=S[required(n)-1];end=E[n-required(n)]
 }else{
  if(!result.maximum){result.days=0;return result}
  if(startLo!==startHi||endLo!==endHi)return result
 }
 if(end<start){result.days=0;return result}
 // Each winter's period from start to end, in its own calendar: one day more
 // in leap winters when it spans the end of February.
 const key=`${firstEndYear}/${years}`
 if(!leapCounts.has(key)){let count=0;for(let y=0;y<years;y++)count+=isLeap(firstEndYear+y);leapCounts.set(key,count)}
 const total=years*(end-start+1)+(start<=FEBRUARY_28&&end>FEBRUARY_28?leapCounts.get(key):0)
 let whole=0
 for(let i=0;i<n;i++)if(starts[i]<=start&&ends[i]>=end)whole++
 result.days=total/years;result.start=start;result.end=end;result.whole=whole
 return result
}
