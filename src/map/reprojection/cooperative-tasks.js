/** Runs deduplicated main-thread jobs in short time slices, so a burst of
 * work (e.g. many tiles rebuilt after their contour plans complete) cannot
 * block a frame. Jobs added while a slice runs wait for the next slice. */
export class CooperativeTasks{
 constructor({run,onError=()=>{},budgetMs=4,schedule=fn=>setTimeout(fn,0),cancel=id=>clearTimeout(id),now=()=>performance.now()}){
  Object.assign(this,{run,onError,budgetMs,schedule,cancel,now})
  this.jobs=new Set();this.timer=null
 }
 add(job){this.jobs.add(job);this.start()}
 delete(job){this.jobs.delete(job)}
 start(){if(this.timer===null&&this.jobs.size)this.timer=this.schedule(()=>{this.timer=null;this.drain()})}
 drain(){
  const started=this.now()
  while(this.jobs.size&&this.now()-started<this.budgetMs){
   const job=this.jobs.values().next().value;this.jobs.delete(job)
   try{this.run(job)}catch(error){this.onError(error)}
  }
  this.start()
 }
 clear(){if(this.timer!==null)this.cancel(this.timer);this.timer=null;this.jobs.clear()}
}
