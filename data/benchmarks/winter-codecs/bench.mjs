// Sizes and CPU times of each format (cpu-core.mjs) on the sample winters,
// in Node with zlib (level 6, as CompressionStream).
// Usage: node bench.mjs [regex of format names]
import fs from 'node:fs';import zlib from 'node:zlib'
import {runCpuBenchmark} from './cpu-core.mjs'
import {SAMPLE} from './winters.mjs'
const DIR=new URL('./winters/',import.meta.url).pathname
const files=SAMPLE.map(([cx,cy,,year])=>`${cx}-${cy}-${year}.bin`)
if(files.some(f=>!fs.existsSync(DIR+f)))throw new Error('Run collect.mjs first')
const winters=files.map(f=>{const b=fs.readFileSync(DIR+f);return {name:f,year:+f.split('-')[2].slice(0,4),packed:new Uint32Array(b.buffer.slice(b.byteOffset,b.byteOffset+b.length))}})
const rows=await runCpuBenchmark({winters,reps:3,only:process.argv[2]?new RegExp(process.argv[2]):null,
  deflate:b=>zlib.deflateRawSync(b),inflate:b=>new Uint8Array(zlib.inflateRawSync(b)),
  onRow:r=>{
    if(!r.exact)throw new Error(`${r.name}: round trip failed`)
    console.log(r.name.padEnd(30),String(r.size).padStart(8),String(r.dsize).padStart(8),'| enc',r.te.toFixed(2),'dec',r.td.toFixed(2),'| +deflate enc',r.tde.toFixed(2),'dec',r.tdd.toFixed(2))
  }})
fs.writeFileSync(new URL('./results.json',import.meta.url),JSON.stringify(rows,null,1))
