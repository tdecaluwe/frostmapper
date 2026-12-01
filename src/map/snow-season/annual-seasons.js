import {NestedIntervalCodec} from './interval-codec.js?v=snow-serial-v6'
import {depthIndex} from './depths.js?v=snow-serial-v6'
const DAY=86400000,REFERENCE=Date.UTC(2001,8,1)
export const seasonStart=year=>Date.UTC(year-1,8,1)
export const seasonDays=year=>(Date.UTC(year,8,1)-seasonStart(year))/DAY
const codecs=new Map()
export function yearCodec(year){
 const boundaries=seasonDays(year)+1
 if(!codecs.has(boundaries)){
  const codec=new NestedIntervalCodec(5,boundaries)
  if(codec.bitLength!==64)throw new Error('Annual snow intervals must occupy exactly eight bytes')
  codecs.set(boundaries,codec)
 }
 return codecs.get(boundaries)
}
function longest(bands,offset,first,last,level,possible){
 let start=first,end=first,begin=-1
 for(let d=first;d<=last;d++){
  const v=bands[offset+d]??7,snow=d<last&&(v===7?possible:v===6?(level===0||possible):v>level)
  if(snow&&begin<0)begin=d
  if(!snow&&begin>=0){if(d-begin>end-start){start=begin;end=d}begin=-1}
 }
 return [start,end]
}
/** Main positive-snow season, then longest deeper runs within its parent.
 * Unknown days are tested both bare and covered. Matching winners establish an
 * exact interval for every intermediate assignment, including the tie rule.
 */
export function estimateAnnualSeasons({startDate,bands},cohort){
 if(!(bands instanceof Uint8Array))throw new TypeError('Expected depth bands')
 const source=Date.parse(`${startDate}T00:00:00Z`),years=cohort.years
 const data=new Uint8Array(years*8),known=new Uint8Array(years)
 for(let y=0;y<years;y++){
  const year=cohort.firstEndYear+y,offset=(seasonStart(year)-source)/DAY
  let parent=[0,seasonDays(year)],certain=0
  const intervals=[]
  for(let level=0;level<5;level++){
   if(certain!==level){intervals.push([parent[0],parent[0]]);continue}
   const lower=longest(bands,offset,...parent,level,false),upper=longest(bands,offset,...parent,level,true)
   if(lower[0]!==upper[0]||lower[1]!==upper[1]){intervals.push([parent[0],parent[0]]);continue}
   parent=lower;intervals.push(parent);certain++
  }
  data.set(yearCodec(year).encode(intervals),y*8);known[y]=certain
 }
 return {data,known}
}
const md=index=>index>=0&&index<365?new Date(REFERENCE+index*DAY).toISOString().slice(5,10):null
function calendar(ms,start){
 const d=new Date(ms),m=d.getUTCMonth(),day=d.getUTCDate()
 if(m===1&&day===29)return start?181:180 // March 1 / February 28.
 return (Date.UTC(m>=8?2001:2002,m,day)-REFERENCE)/DAY
}
function actual(index,year){const d=new Date(REFERENCE+index*DAY),m=d.getUTCMonth();return Date.UTC(m>=8?year-1:year,m,d.getUTCDate())}
// A winter's run at one depth as calendar indices (0 = Sep 1, 364 = Aug 31);
// {s:365, e:-1} for no run.
function calendarRun(year,[s,e]){return s===e?{s:365,e:-1}:{s:calendar(seasonStart(year)+s*DAY,true),e:calendar(seasonStart(year)+(e-1)*DAY,false)}}

/** One winter's runs at every depth for `cells` cells of 8-byte words, as
 * calendar indices: start and end Int16Arrays indexed cell*5+depth level
 * (start 365, end -1 for no run). Statistics at any depth then need no
 * decoding (summarizeSeasonRuns). */
export function decodeWinterRuns(data,year,cells=data.length/8){
 const codec=yearCodec(year),start=new Int16Array(cells*5),end=new Int16Array(cells*5)
 for(let cell=0;cell<cells;cell++){
  const intervals=codec.decode(data.subarray(cell*8,cell*8+8))
  for(let level=0;level<5;level++){const run=calendarRun(year,intervals[level]);start[cell*5+level]=run.s;end[cell*5+level]=run.e}
 }
 return {start,end}
}

/** Independent 95% endpoint quantiles, derived entirely from annual words. */
export function summarizeAnnualSeasons({data,known},cohort,minimumDepth=0,completedYears=null){
 const level=depthIndex(minimumDepth),runs=[]
 let loadedYears=0,unknownYears=0
 for(let y=0;y<cohort.years;y++){
  if(completedYears!==null&&!(completedYears&(1<<y))){runs.push(null);continue}
  loadedYears++
  if(known[y]<=level){unknownYears++;runs.push(null);continue}
  const year=cohort.firstEndYear+y
  runs.push(calendarRun(year,yearCodec(year).decode(data.subarray(y*8,y*8+8))[level]))
 }
 return summarizeSeasonRuns(runs,cohort,minimumDepth,loadedYears,unknownYears)
}

/** The statistics of summarizeAnnualSeasons from each winter's run ({s, e}
 * calendar indices; null for a winter not loaded or of unknown depth). */
export function summarizeSeasonRuns(runs,cohort,minimumDepth,loadedYears,unknownYears){
 const starts=[],ends=[]
 for(const run of runs)if(run){starts.push(run.s);ends.push(run.e)}
 const provisional=loadedYears<cohort.years,missing=cohort.years-starts.length
 const required=n=>Math.ceil(.95*n-1e-12)
 const quantile=(a,fill,index)=>a.concat(Array(missing).fill(fill)).sort((a,b)=>a-b)[index]
 const upperRank=required(cohort.years)-1,lowerRank=cohort.years-required(cohort.years)
 const startLo=quantile(starts,0,upperRank),startHi=quantile(starts,365,upperRank)
 const endLo=quantile(ends,-1,lowerRank),endHi=quantile(ends,364,lowerRank)
 const lengthBounds={minimum:Math.max(0,endLo-startHi+1),maximum:Math.max(0,endHi-startLo+1)}
 const common={status:provisional?'provisional':unknownYears?'bounded':'complete',minimumDepth,loadedYears,unknownYears,lengthBounds,start:null,end:null,days:null,wholeYears:null}
 let start=startLo,end=endLo
 if(provisional){
  // The inverse empirical CDF estimates the same endpoint quantiles on the
  // available winters. Keep real snow-free winters in both distributions.
  const n=starts.length
  if(!n)return common
  start=starts.sort((a,b)=>a-b)[required(n)-1]
  end=ends.sort((a,b)=>a-b)[n-required(n)]
 }else{
  if(!lengthBounds.maximum)return {...common,days:0}
  if(startLo!==startHi||endLo!==endHi)return common
 }
 if(end<start)return {...common,days:0}
 let total=0,whole=0
 for(let y=0;y<cohort.years;y++){
  const year=cohort.firstEndYear+y
  total+=(actual(end,year)-actual(start,year))/DAY+1
  if(runs[y]&&runs[y].s<=start&&runs[y].e>=end)whole++
 }
 return {...common,start:md(start),end:md(end),days:total/cohort.years,wholeYears:{minimum:whole,maximum:whole+missing}}
}
