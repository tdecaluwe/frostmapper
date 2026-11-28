import {estimateAnnualSeasons} from './annual-seasons.js?v=snow-incremental-v1'
import {countCompletedYears,setChunkYearCell,finishChunkCells} from './annual-chunk-codec.js?v=snow-incremental-v1'
import {pendingBlockCells} from './collection-queue.js?v=snow-incremental-v1'

const yieldTask=()=>new Promise(resolve=>setTimeout(resolve,0))

// Every chunk uses the same shuffled cohort. This avoids loading consecutive
// years first and gives neighbouring chunks the same samples at equal progress.
function yearOrder({firstEndYear,years}){
 const order=Array.from({length:years},(_,i)=>i)
 let seed=firstEndYear
 for(let i=years-1;i>0;i--){
  seed=(Math.imul(seed,1664525)+1013904223)>>>0
  const j=Math.floor(seed/2**32*(i+1))
  ;[order[i],order[j]]=[order[j],order[i]]
 }
 return order
}

export class SnowChunkCollector{
 constructor({source,store,cohort,gate,onProcessing=()=>{}}){
  if(cohort.years<1||cohort.years>31)throw new RangeError('Annual checkpoints support 1–31 years')
  Object.assign(this,{source,store,cohort,gate,onProcessing});this.order=yearOrder(cohort)
 }
 async collectYear(area){
  const {bx:cx,by:cy}=area,{cohort,store,source}=this
  return this.gate.region(`${store.namespace}/${cx}/${cy}`,async()=>{
   const cached=await store.reloadChunk(cx,cy),cells=pendingBlockCells(area,cached)
   if(!cells.length){store.onChange({cx,cy,key:area.key});return 0}
   const y=this.order.find(index=>!(cached.completedYears&(1<<index)))
   if(y===undefined){
    const chunk={...cached,known:cached.known.slice(),summary:null}
    finishChunkCells(chunk,cells.map(cell=>cell.index))
    await store.saveChunk(chunk,{notify:true});return 0
   }
   const year=cohort.firstEndYear+y,annualCohort={firstEndYear:year,years:1,startDate:`${year-1}-09-01`,endDate:`${year}-08-31`}
   const loaded=await source.load({...area,cells},annualCohort);let saved=false
   this.onProcessing(area.key,true)
   try{
    // Publish a new snapshot so a yielding render sees one checkpoint throughout.
    const chunk={...cached,data:cached.data.slice(),quality:cached.quality.slice(),known:cached.known.slice(),summary:null}
    let slice=performance.now()
    for(const cell of cells){
     const annual=estimateAnnualSeasons(loaded.inputForCell(cell.localIndex),annualCohort)
     setChunkYearCell(chunk,cell.index,y,annual)
     if(performance.now()-slice>=6){await yieldTask();slice=performance.now()}
    }
    chunk.completedYears|=1<<y
    const missing=cohort.years-countCompletedYears(chunk.completedYears)
    if(!missing)finishChunkCells(chunk,cells.map(cell=>cell.index))
    this.onProcessing(area.key,false)
    await store.saveChunk(chunk,{notify:true});saved=true
    return missing
   }finally{this.onProcessing(area.key,false);source.release(loaded.key,{keep:!saved})}
  })
 }
}
