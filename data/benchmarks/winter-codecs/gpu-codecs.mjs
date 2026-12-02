// GPU (WebGPU) duals of the CPU formats in cpu-core.mjs: each encodes a
// batch of winters to the same bytes as the CPU encoder and decodes them back
// to the same packed words. runGpuCodecs times both, with and without the
// transfers to and from the GPU, and checks every byte.
import * as K from './gpu-codecs-wgsl.mjs'
import {FORMATS} from './cpu-core.mjs'
import * as en from './enumerative.mjs'
import {seasonDays} from '../../../src/map/snow-season/annual-seasons.js?v=snow-levels-v2'
import {ArithmeticIntervalCodec} from '../../../src/map/snow-season/arithmetic-interval-codec.js'
const CELLS=12321,N=111

class Gpu{
  constructor(device){this.device=device;this.pipelines=new Map();this.buffers=[]}
  async pipeline(code){
    if(!this.pipelines.has(code)){
      const module=this.device.createShaderModule({code}),info=await module.getCompilationInfo()
      const errors=info.messages.filter(m=>m.type==='error')
      if(errors.length)throw new Error('WGSL: '+errors.map(m=>`${m.lineNum}:${m.linePos} ${m.message}`).join('; '))
      this.pipelines.set(code,await this.device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'main'}}))
    }
    return this.pipelines.get(code)
  }
  buffer(data,usage=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST|GPUBufferUsage.COPY_SRC){
    const size=Math.max(16,Math.ceil((typeof data==='number'?data:data.byteLength)/16)*16)
    const b=this.device.createBuffer({size,usage});this.buffers.push(b)
    if(typeof data!=='number')this.device.queue.writeBuffer(b,0,data.buffer??data,data.byteOffset??0,Math.ceil(data.byteLength/4)*4)
    return b
  }
  uniform(...values){return this.buffer(new Uint32Array([...values,0,0,0,0].slice(0,4)),GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST)}
  // A pass: {code, bind: {binding: buffer}, threads, size}
  async prepare(passes){
    return Promise.all(passes.map(async p=>{
      const pipeline=await this.pipeline(p.code),groups=Math.ceil(p.threads/p.size)
      const group=this.device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:Object.entries(p.bind).map(([binding,buffer])=>({binding:+binding,resource:{buffer}}))})
      return {pipeline,group,x:Math.min(groups,65535),y:Math.ceil(groups/65535)}
    }))
  }
  // One command buffer per pass, so no single submission runs long (mobile
  // GPUs abort command buffers that exceed a time limit).
  submit(clears,prepared){
    prepared.forEach((p,i)=>{
      const encoder=this.device.createCommandEncoder()
      if(i===0)for(const b of clears)encoder.clearBuffer(b)
      const pass=encoder.beginComputePass();pass.setPipeline(p.pipeline);pass.setBindGroup(0,p.group);pass.dispatchWorkgroups(p.x,p.y);pass.end()
      this.device.queue.submit([encoder.finish()])
    })
  }
  async read(buffer,size){
    const staging=this.device.createBuffer({size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})
    const e=this.device.createCommandEncoder();e.copyBufferToBuffer(buffer,0,staging,0,size);this.device.queue.submit([e.finish()])
    await staging.mapAsync(GPUMapMode.READ);const out=new Uint8Array(staging.getMappedRange().slice(0));staging.unmap();staging.destroy()
    return out
  }
  destroy(){for(const b of this.buffers)b.destroy();this.buffers=[]}
}

// Segments of the CPU-encoded bytes: fixed stride, or packed back to back
// (each at a 4-byte boundary) with their base words.
function segments(list,stride=null){
  const bases=[];let words=0
  for(const b of list){bases.push(words);words+=stride?stride/4:Math.ceil(b.length/4)}
  const bytes=new Uint8Array(words*4+16);list.forEach((b,i)=>bytes.set(b,bases[i]*4))
  return {bytes,bases:Uint32Array.from(bases)}
}

// ---- the formats ---------------------------------------------------------------
// Each returns {decode, encode}: {clears, passes, input: {buffer, bytes},
// output buffer and how to read it back as per-winter bytes}.
const fixed=(stride,decodeCode,encodeCode,extra=()=>({}))=>async(gpu,ctx)=>{
  const {W,packedBuf,decodedBuf,cpu}=ctx,seg=segments(cpu,stride),inBuf=gpu.buffer(seg.bytes),outBuf=gpu.buffer(stride*W+16),P=gpu.uniform(W),x=extra(gpu,ctx)
  return {
    decode:{input:{buffer:inBuf,bytes:seg.bytes},clears:[],passes:[{code:decodeCode,bind:{...x.decodeBind,...x.bind?.(inBuf,decodedBuf,P)},threads:W*CELLS,size:64}]},
    encode:{input:{buffer:packedBuf,bytes:ctx.packedBytes},clears:[outBuf],passes:[{code:encodeCode,bind:{...x.encodeBind,...x.bindEncode?.(packedBuf,outBuf,P)},threads:W*CELLS,size:64}],
      output:outBuf,outputBytes:stride*W,segmentsOf:bytes=>cpu.map((b,w)=>bytes.subarray(w*stride,w*stride+b.length))}
  }
}
const SPECS={
  'packed (current)':async(gpu,{W,packedBuf,decodedBuf,cpu,packedBytes})=>{
    const seg=segments(cpu),inBuf=gpu.buffer(seg.bytes),outBuf=gpu.buffer(seg.bytes.length),P=gpu.uniform(W*CELLS*3)
    return {
      decode:{input:{buffer:inBuf,bytes:seg.bytes},clears:[],passes:[{code:K.COPY,bind:{0:inBuf,1:decodedBuf,2:P},threads:W*CELLS*3,size:256}]},
      encode:{input:{buffer:packedBuf,bytes:packedBytes},clears:[],passes:[{code:K.COPY,bind:{0:packedBuf,1:outBuf,2:P},threads:W*CELLS*3,size:256}],
        output:outBuf,outputBytes:W*CELLS*12,segmentsOf:bytes=>cpu.map((b,w)=>bytes.subarray(w*CELLS*12,(w+1)*CELLS*12))}
    }
  },
  'planar u16 fields':fixed(K.PLANAR_SEGMENT_BYTES,K.PLANAR_DECODE,K.PLANAR_ENCODE,()=>({
    bind:(i,o,P)=>({0:i,1:o,2:P}),bindEncode:(i,o,P)=>({0:i,1:o,2:P})})),
  'AC f64 (reference codec)':fixed(K.AC_SEGMENT_BYTES,K.AC_DECODE,K.AC_ENCODE,(gpu,{winters})=>{
    const params=gpu.buffer(Uint32Array.from(winters.flatMap(w=>{const c=new ArithmeticIntervalCodec(5,seasonDays(w.year)+1);if(c.bitLength!==64)throw new Error('Unexpected record length');return [c.days,c.tail]})))
    return {bind:(i,o,P)=>({0:i,1:o,2:params,3:P}),bindEncode:(i,o,P)=>({0:i,1:o,2:params,3:P})}
  }),
  'enumerative u64 (integer AC)':fixed(K.ENUM_SEGMENT_BYTES,K.ENUM_DECODE,K.ENUM_ENCODE,gpu=>{
    const binom=new Uint32Array(376*10*2);for(let i=0;i<376*10;i++){binom[2*i]=en.BINOM_HI[i];binom[2*i+1]=en.BINOM_LO[i]}
    const b=gpu.buffer(binom)
    return {bind:(i,o,P)=>({0:i,1:b,2:o,3:P}),bindEncode:(i,o,P)=>({0:i,1:b,2:o,3:P})}
  }),
  'block 8x8 (random access)':(gpu,ctx)=>blocks(gpu,ctx,8),
  'block 4x4 (random access)':(gpu,ctx)=>blocks(gpu,ctx,4),
}
async function blocks(gpu,{W,packedBuf,decodedBuf,cpu,packedBytes},B){
  const NB=Math.ceil(N/B),seg=segments(cpu),inBuf=gpu.buffer(seg.bytes),segBuf=gpu.buffer(seg.bases),P=gpu.uniform(W,B,NB)
  // encode: generous output (raw packed size per winter), block info, layout
  const outBytes=W*(CELLS*12+4*(1+NB*NB))+64,outBuf=gpu.buffer(outBytes),info=gpu.buffer(W*NB*NB*12*4),layout=gpu.buffer((2*W+W*NB*NB)*4)
  return {
    decode:{input:{buffer:inBuf,bytes:seg.bytes},clears:[],passes:[{code:K.BLOCK_DECODE,bind:{0:inBuf,1:segBuf,2:decodedBuf,3:P},threads:W*CELLS,size:64}]},
    encode:{input:{buffer:packedBuf,bytes:packedBytes},clears:[outBuf],passes:[
      {code:K.BLOCK_MEASURE,bind:{0:packedBuf,1:info,3:P},threads:W*NB*NB,size:64},
      {code:K.BLOCK_LAYOUT,bind:{1:info,2:layout,3:P},threads:1,size:1},
      {code:K.BLOCK_WRITE,bind:{0:packedBuf,1:info,2:layout,3:P,4:outBuf},threads:W*NB*NB,size:64}],
      output:outBuf,outputBytes:outBytes,lengths:layout,
      segmentsOf:(bytes,lay)=>cpu.map((b,w)=>bytes.subarray(lay[2*w]*4,lay[2*w]*4+lay[2*w+1]))}
  }
}
// context model: strips per winter, coder
function context(S,rans){return async(gpu,{W,packedBuf,decodedBuf,cpu,packedBytes})=>{
  const seg=segments(cpu),inBuf=gpu.buffer(seg.bytes),segBuf=gpu.buffer(seg.bases),threads=W*S
  const rowsMax=Math.max(...Array.from({length:S},(_,k)=>Math.floor((k+1)*N/S)-Math.floor(k*N/S)))
  const slotWords=Math.ceil(rowsMax*N*K.SLOT_BYTES_PER_CELL/4),decisions=Math.ceil(rowsMax*N*K.RANS_DECISIONS_PER_CELL/2)*2
  const model=gpu.buffer(threads*K.CONTEXT_MODELS*4),slot=gpu.buffer(threads*slotWords*4),info=gpu.buffer(threads*16),lay=gpu.buffer((2*W+threads)*4)
  const outBytes=W*(4*S+slotWords*4*S)+64,outBuf=gpu.buffer(outBytes),dec=rans?gpu.buffer(threads*decisions*2):null
  const P=gpu.uniform(W,S,slotWords,decisions),state=gpu.buffer(threads*32)
  // Chunks of rows, each its own dispatch; the coder state carries over.
  const ROWS=8,chunks=Array.from({length:Math.ceil(rowsMax/ROWS)},(_,c)=>gpu.uniform(c,ROWS,0)),finish=gpu.uniform(0,ROWS,1)
  return {
    decode:{input:{buffer:inBuf,bytes:seg.bytes},clears:[],passes:chunks.map(C=>({code:rans?K.CONTEXT_DECODE_RANS:K.CONTEXT_DECODE_RC,bind:{0:inBuf,1:segBuf,2:decodedBuf,3:model,4:P,5:state,6:C},threads,size:64}))},
    encode:{input:{buffer:packedBuf,bytes:packedBytes},clears:[slot,outBuf],passes:[
      ...[...chunks,finish].map(C=>({code:rans?K.CONTEXT_ENCODE_RANS:K.CONTEXT_ENCODE_RC,bind:{0:packedBuf,1:model,2:slot,...(rans?{3:dec}:{}),4:info,5:P,8:state,9:C},threads,size:64})),
      {code:K.CONTEXT_LAYOUT,bind:{4:info,5:P,6:lay,7:outBuf},threads:1,size:1},
      {code:K.CONTEXT_COPY,bind:{2:slot,4:info,5:P,6:lay,7:outBuf},threads:threads*slotWords*2,size:256}],
      output:outBuf,outputBytes:outBytes,lengths:lay,
      segmentsOf:(bytes,l)=>cpu.map((b,w)=>bytes.subarray(l[2*w]*4,l[2*w]*4+l[2*w+1]))}
  }
}}
SPECS['context + range coder']=context(1,false)
SPECS['context + rANS']=context(1,true)
SPECS['context + rANS, 8 strips']=context(8,true)
SPECS['context + rANS, 37 strips']=context(37,true)
export const GPU_FORMATS=()=>Object.keys(SPECS)
export function addGpuFormat(name,spec){SPECS[name]=spec}

/** winters: [{year, packed}]; requestDevice: async () → GPUDevice (called
 * again if a device is lost). → {format name: {encode: {ms, withTransfers,
 * exact} or {error}, decode: likewise} or {error}}: ms per batch of all
 * winters. A format that fails or takes over `timeoutMs` is recorded with
 * its error, and the next format gets a fresh device if needed. */
export async function runGpuCodecs({requestDevice,winters,reps=10,only=null,timeoutMs=180000,progress=()=>{},onFormat=()=>{}}){
  const W=winters.length,results={}
  const packedBytes=new Uint8Array(W*CELLS*12);winters.forEach((w,i)=>packedBytes.set(new Uint8Array(w.packed.buffer,w.packed.byteOffset,w.packed.byteLength),i*CELLS*12))
  const packedWords=new Uint32Array(packedBytes.buffer)
  let device=null,gpu=null,lost=null,stale=false,packedBuf,decodedBuf
  const fresh=async()=>{
    gpu?.destroy();device?.destroy?.()
    device=await requestDevice();lost=null;stale=false;device.lost.then(info=>{lost=info})
    gpu=new Gpu(device);packedBuf=gpu.buffer(packedBytes);decodedBuf=gpu.buffer(W*CELLS*12)
  }
  const message=e=>e?.message||e?.name||String(e)||'unknown error'
  const withTimeout=(promise,what)=>Promise.race([promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error(`${what} took over ${timeoutMs/1000} s`)),timeoutMs))])
  // Mean of up to n runs after a warm-up; slow runs are repeated less
  // (about 2 s of runs at most).
  const time=async(run,n)=>{
    let t=performance.now();await run();await device.queue.onSubmittedWorkDone()
    n=Math.max(1,Math.min(n,Math.floor(2000/(performance.now()-t))))
    t=performance.now();for(let i=0;i<n;i++)await run();await device.queue.onSubmittedWorkDone()
    return (performance.now()-t)/n
  }
  // Runs one stage and reports GPU errors (validation, memory, lost device).
  const stage=async(what,body)=>{
    device.pushErrorScope('validation');device.pushErrorScope('out-of-memory');device.pushErrorScope('internal')
    let result,thrown=null
    try{result=await withTimeout(body(),what)}catch(e){thrown=e}
    const scoped=[]
    for(let i=0;i<3;i++){try{const e=await withTimeout(device.popErrorScope(),'error check');if(e)scoped.push(e.message||e.constructor?.name)}catch{}}
    if(lost)return {error:`${what}: GPU device lost (${lost.reason}${lost.message?': '+lost.message:''})`}
    if(scoped.length)return {error:`${what}: ${scoped.join('; ')}`}
    if(thrown){if(/took over/.test(message(thrown)))stale=true;return {error:`${what}: ${message(thrown)}`}}
    return result
  }
  for(const [name,fmt] of FORMATS){
    if(!SPECS[name]||(only&&!only.test(name)))continue
    progress(`GPU codecs: ${name}`);await new Promise(r=>setTimeout(r,0))
    const row={}
    try{
      if(!device||lost||stale)await fresh()
      const cpu=winters.map(w=>fmt.encode(w.packed,w))
      const spec=await SPECS[name](gpu,{W,winters,packedBuf,decodedBuf,cpu,packedBytes})
      row.decode=await stage('decode',async()=>{
        const d=spec.decode,prepared=await gpu.prepare(d.passes),run=()=>gpu.submit(d.clears,prepared)
        run();const got=new Uint32Array((await gpu.read(decodedBuf,W*CELLS*12)).buffer)
        let bad=0;for(let i=0;i<got.length;i++)if(got[i]!==packedWords[i])bad++
        const ms=await time(async()=>run(),reps)
        const withTransfers=await time(async()=>{device.queue.writeBuffer(d.input.buffer,0,d.input.bytes.buffer,d.input.bytes.byteOffset,Math.floor(d.input.bytes.byteLength/4)*4);run();await gpu.read(decodedBuf,W*CELLS*12)},Math.max(1,Math.ceil(reps/2)))
        return {ms,withTransfers,exact:bad===0,mismatchedWords:bad}
      })
      if(lost||stale)await fresh()
      const spec2=row.decode.error?await SPECS[name](gpu,{W,winters,packedBuf,decodedBuf,cpu,packedBytes}):spec
      row.encode=await stage('encode',async()=>{
        const e=spec2.encode,prepared=await gpu.prepare(e.passes),run=()=>gpu.submit(e.clears,prepared)
        const readOut=async()=>{const bytes=await gpu.read(e.output,Math.ceil(e.outputBytes/4)*4);const lay=e.lengths?new Uint32Array((await gpu.read(e.lengths,e.lengths.size)).buffer):null;return e.segmentsOf(bytes,lay)}
        run();const segs=await readOut()
        let bad=0;segs.forEach((s,w)=>{const c=cpu[w];if(s.length!==c.length||s.some((x,i)=>x!==c[i]))bad++})
        const ms=await time(async()=>run(),reps)
        const withTransfers=await time(async()=>{device.queue.writeBuffer(packedBuf,0,packedBytes);run();await readOut()},Math.max(1,Math.ceil(reps/2)))
        return {ms,withTransfers,exact:bad===0,mismatchedWinters:bad}
      })
    }catch(error){row.error=message(error)}
    // buffers of this format are no longer needed
    if(gpu&&!lost){const keep=new Set([packedBuf,decodedBuf]);for(const b of gpu.buffers)if(!keep.has(b))b.destroy();gpu.buffers=[...keep]}
    results[name]=row;onFormat(name,row)
  }
  gpu?.destroy();device?.destroy?.()
  return results
}
