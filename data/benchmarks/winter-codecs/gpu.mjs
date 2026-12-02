// gpu.html: loads the 20 Sunnmøre winters from winters/ (collect.mjs) and
// runs the benchmark (gpu-core.mjs).
import {runGpuBenchmark} from './gpu-core.mjs'
const params=new URL(location.href).searchParams,DIR=params.get('dir')??'./winters/',cx=+(params.get('cx')??1),cy=+(params.get('cy')??9)
const reps=+(params.get('reps')??20),YEARS=Array.from({length:20},(_,i)=>2006+i)
const winters=await Promise.all(YEARS.map(async year=>({year,ranges:5,packed:new Uint32Array(await (await fetch(`${DIR}${cx}-${cy}-${year}.bin`)).arrayBuffer())})))
const result=await runGpuBenchmark({winters,cx,cy,reps,progress:m=>console.log(m)})
document.body.append('\n'+JSON.stringify(result,null,1))
window.result=result
