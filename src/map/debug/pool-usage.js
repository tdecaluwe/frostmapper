// Worker pool readout (src/workers/pool.js): per worker, the job modules it has loaded, by file and version tag,
// with their running jobs; replaced versions (hot swap, src/workers/hot-swap.js) are marked, and the count of
// retired workers. Written every two seconds into `output` (the bug menu's readout) while debug mode is on, and
// kept on window.__poolUsage for the console. Returns a function that stops it.
export function enablePoolUsageReadout(pool,output){
 const describe=({path,url,running,replaced})=>{
  let tag='';try{tag=new URL(url).searchParams.get('v')??''}catch{}
  return `${path.split('/').pop()}${tag?` ?v=${tag}`:''}${running?` ·${running} running`:''}${replaced?' (replaced)':''}`
 }
 const measure=()=>{
  const usage=pool.usage();globalThis.__poolUsage=usage
  const lines=usage.map(worker=>`worker ${worker.id}${worker.active?' busy':''}${worker.jobs?` · ${worker.jobs} jobs`:''}: ${worker.modules.map(describe).join(', ')||'no jobs yet'}`)
  output.textContent=[`Worker pool ${usage.length}/${pool.size} · ${pool.stats.retired} retired · ${pool.swapped.size} swapped`,...lines].join('\n')
 }
 measure();const timer=setInterval(measure,2000)
 return ()=>{clearInterval(timer);output.textContent=''}
}
