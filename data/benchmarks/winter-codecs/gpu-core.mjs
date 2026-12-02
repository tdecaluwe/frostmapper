// GPU prototype: (1) WebGPU compute decoders of the shader-friendly formats,
// checked bit for bit against the packed words; (2) a WebGL2 fragment shader
// computing a chunk's 20-winter statistics straight from the stored winters
// (three input formats), checked against levels.js computeSummary.
// runGpuBenchmark({winters: [{year, ranges, packed}] × 20, cx, cy, reps,
// progress(message)}) → results (gpu.html, and the hosted page).
import {CELLS,N} from './model.mjs'
import * as en from './enumerative.mjs'
import * as blk from './block.mjs'
import * as S from './shaders.mjs'
import {computeSummary,summaryKey} from '../../../src/map/snow-season/levels.js'
import {calendarTables} from '../../../src/map/snow-season/annual-seasons.js?v=snow-levels-v2'
import {winterLayout} from '../../../src/map/snow-season/packed-winter.js?v=snow-levels-v1'
const ms=(t0)=>+(performance.now()-t0).toFixed(3)
const frame=()=>new Promise(r=>setTimeout(r,0))

export async function runGpuBenchmark({winters,cx,cy,reps=20,progress=()=>{}}){
const YEARS=winters.map(w=>w.year),CX=cx,CY=cy
if(winters.length!==20)throw new Error('The benchmark needs a chunk\'s 20 cohort winters')
const result={adapter:null,cpu:{},webgl:{},webgpu:{},reps}
// ---- CPU references ------------------------------------------------------
progress('Timing the CPU: inflate and computeSummary');await frame()
const key=summaryKey(YEARS,20)
const deflated=await Promise.all(winters.map(w=>new Response(new Blob([w.packed]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer()))
{
  let t=performance.now();for(let r=0;r<reps;r++)await Promise.all(deflated.map(d=>new Response(new Blob([d]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()))
  result.cpu.inflate20=+(ms(t)/reps).toFixed(3)
}
const references={}
for(const depth of [0,10,20]){
  const t=performance.now();for(let r=0;r<reps;r++)references[depth]=computeSummary(CX,CY,depth,key,winters)
  result.cpu[`summary${depth}cm`]=+(ms(t)/reps).toFixed(3)
}
const enc={enumerative:winters.map(w=>en.encode(w.packed)),block:winters.map(w=>blk.encode(w.packed,{B:8}))}
result.bytes={packed:winters[0].packed.byteLength*20,enumerative:enc.enumerative.reduce((a,b)=>a+b.length,0),block:enc.block.reduce((a,b)=>a+b.length,0)}

// ---- WebGL2: statistics in a fragment shader -------------------------------
progress('WebGL2: statistics shader');await frame()
const gl=new OffscreenCanvas(N,N).getContext('webgl2')
if(!gl)result.webgl=null
else{
  const debug=gl.getExtension('WEBGL_debug_renderer_info');result.webgl.renderer=gl.getParameter(debug?debug.UNMASKED_RENDERER_WEBGL:gl.RENDERER)
  const shader=(type,src)=>{const s=gl.createShader(type);gl.shaderSource(s,src);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error(gl.getShaderInfoLog(s));return s}
  const program=src=>{const p=gl.createProgram();gl.attachShader(p,shader(gl.VERTEX_SHADER,S.GLSL_VERTEX));gl.attachShader(p,shader(gl.FRAGMENT_SHADER,src));gl.linkProgram(p);if(!gl.getProgramParameter(p,gl.LINK_STATUS))throw new Error(gl.getProgramInfoLog(p));return p}
  const texture=(unit,target,setup)=>{gl.activeTexture(gl.TEXTURE0+unit);const t=gl.createTexture();gl.bindTexture(target,t);gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,gl.NEAREST);gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,gl.NEAREST);setup();return t}
  // calendar tables: unit 0
  const cal=new Int32Array(367*40);winters.forEach((w,i)=>{const t=calendarTables(w.year);cal.set(t.start,2*i*367);cal.set(t.end,(2*i+1)*367)})
  texture(0,gl.TEXTURE_2D,()=>gl.texImage2D(gl.TEXTURE_2D,0,gl.R32I,367,40,0,gl.RED_INTEGER,gl.INT,cal))
  const leap=YEARS.filter(y=>y%4===0&&(y%100!==0||y%400===0)).length
  // packed words: unit 1
  const packedData=new Uint32Array(CELLS*4*20);winters.forEach((w,i)=>{for(let c=0;c<CELLS;c++)for(let k=0;k<3;k++)packedData[(i*CELLS+c)*4+k]=w.packed[c*3+k]})
  texture(1,gl.TEXTURE_2D_ARRAY,()=>gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA32UI,N,N,20,0,gl.RGBA_INTEGER,gl.UNSIGNED_INT,packedData))
  // enumerative records: unit 2, binomials: unit 3
  const recs=new Uint32Array(CELLS*4*20);enc.enumerative.forEach((b,i)=>{const w=en.recordWords(b);for(let c=0;c<CELLS;c++){recs[(i*CELLS+c)*4]=w[2*c];recs[(i*CELLS+c)*4+1]=w[2*c+1];recs[(i*CELLS+c)*4+2]=(b[8*CELLS+(c>>1)]>>((c&1)*4))&15}})
  texture(2,gl.TEXTURE_2D_ARRAY,()=>gl.texImage3D(gl.TEXTURE_2D_ARRAY,0,gl.RGBA32UI,N,N,20,0,gl.RGBA_INTEGER,gl.UNSIGNED_INT,recs))
  const binom=new Uint32Array(376*10*2);for(let i=0;i<376*10;i++){binom[2*i]=en.BINOM_HI[i];binom[2*i+1]=en.BINOM_LO[i]}
  texture(3,gl.TEXTURE_2D,()=>gl.texImage2D(gl.TEXTURE_2D,0,gl.RG32UI,376,10,0,gl.RG_INTEGER,gl.UNSIGNED_INT,binom))
  // block streams: unit 4
  const bases=[],parts=[];let words=0
  for(const b of enc.block){const u=new Uint32Array(b.buffer.slice(b.byteOffset+4,b.byteOffset+b.length));bases.push(words);parts.push(u);words+=u.length}
  const rows=Math.ceil(words/2048),stream=new Uint32Array(rows*2048+2);let at=0;for(const p of parts){stream.set(p,at);at+=p.length}
  texture(4,gl.TEXTURE_2D,()=>gl.texImage2D(gl.TEXTURE_2D,0,gl.R32UI,2048,rows,0,gl.RED_INTEGER,gl.UNSIGNED_INT,stream.subarray(0,rows*2048)))
  // target
  const fb=gl.createFramebuffer(),target=gl.createRenderbuffer();gl.bindRenderbuffer(gl.RENDERBUFFER,target);gl.renderbufferStorage(gl.RENDERBUFFER,gl.RGBA32I,N,N)
  gl.bindFramebuffer(gl.FRAMEBUFFER,fb);gl.framebufferRenderbuffer(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.RENDERBUFFER,target);gl.viewport(0,0,N,N)
  const layout=winterLayout(5),out=new Int32Array(CELLS*4)
  const variants={packed:S.GLSL_PACKED,enumerative:S.GLSL_ENUMERATIVE,block:S.GLSL_BLOCK}
  for(const [name,src] of Object.entries(variants)){
    const p=program(src);gl.useProgram(p);const u=n=>gl.getUniformLocation(p,n)
    gl.uniform1i(u('calendar'),0);gl.uniform1i(u('years'),20);gl.uniform1i(u('required'),Math.ceil(.95*20-1e-12));gl.uniform1i(u('leap'),leap)
    gl.uniform1i(u('words'),1);gl.uniform1i(u('records'),2);gl.uniform1i(u('binomials'),3);gl.uniform1i(u('stream'),4);gl.uniform1iv(u('base'),bases)
    const entry=result.webgl[name]={};progress(`WebGL2: statistics from ${name} winters`);await frame()
    for(const depth of [0,10,20]){
      const level=[0,5,10,15,20].indexOf(depth),f=x=>{const bit=3+9*x;return [bit>>>5,bit&31]}
      gl.uniform1i(u('level'),level);gl.uniform2i(u('startField'),...f(level));gl.uniform2i(u('endField'),...f(9-level))
      gl.drawArrays(gl.TRIANGLES,0,3);gl.readPixels(0,0,N,N,gl.RGBA_INTEGER,gl.INT,out)
      // check against computeSummary
      const ref=references[depth];let bad=0
      for(let c=0;c<CELLS;c++){
        const st=ref.state[c],o=c*4
        if(out[o]!==st||(st===1&&(out[o+1]!==ref.start[c]||out[o+2]!==ref.end[c]||out[o+3]!==ref.total[c])))bad++
      }
      const t=performance.now();for(let r=0;r<reps;r++){gl.drawArrays(gl.TRIANGLES,0,3)}gl.readPixels(0,0,N,N,gl.RGBA_INTEGER,gl.INT,out)
      entry[`${depth}cm`]={mismatches:bad,ms:+(ms(t)/reps).toFixed(3)}
    }
  }
}

// ---- WebGPU: decode every winter to packed words ---------------------------
const adapter=navigator.gpu?await navigator.gpu.requestAdapter():null
if(!adapter)result.webgpu=null
else{
  const device=await adapter.requestDevice()
  result.adapter=adapter.info?{vendor:adapter.info.vendor,architecture:adapter.info.architecture,description:adapter.info.description}:null
  const buffer=(data,usage)=>{const b=device.createBuffer({size:Math.ceil(data.byteLength/4)*4,usage,mappedAtCreation:true});new Uint8Array(b.getMappedRange()).set(new Uint8Array(data.buffer,data.byteOffset,data.byteLength));b.unmap();return b}
  const STORAGE=GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST,total=CELLS*20
  const outBuf=device.createBuffer({size:total*12,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC}),readBuf=device.createBuffer({size:total*12,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})
  const expected=new Uint32Array(total*3);winters.forEach((w,i)=>expected.set(w.packed,i*CELLS*3))
  const run=async(name,code,inputs,wordsPerWinter)=>{
    progress(`WebGPU: decoding ${name} winters`);await frame()
    const module=device.createShaderModule({code}),info=await module.getCompilationInfo();if(info.messages.some(m=>m.type==='error'))throw new Error(info.messages.map(m=>m.message).join('\n'))
    const pipeline=device.createComputePipeline({layout:'auto',compute:{module,entryPoint:'main'}})
    const dims=buffer(new Uint32Array([CELLS,20,wordsPerWinter,0]),GPUBufferUsage.UNIFORM)
    const group=device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[...inputs.map((b,i)=>({binding:i,resource:{buffer:b}})),{binding:2,resource:{buffer:outBuf}},{binding:3,resource:{buffer:dims}}]})
    const dispatch=()=>{const e=device.createCommandEncoder(),p=e.beginComputePass();p.setPipeline(pipeline);p.setBindGroup(0,group);p.dispatchWorkgroups(Math.ceil(total/64));p.end();return e}
    const e=dispatch();e.copyBufferToBuffer(outBuf,0,readBuf,0,total*12);device.queue.submit([e.finish()])
    await readBuf.mapAsync(GPUMapMode.READ);const got=new Uint32Array(readBuf.getMappedRange().slice(0));readBuf.unmap()
    let bad=0;for(let i=0;i<got.length;i++)if(got[i]!==expected[i])bad++
    await device.queue.onSubmittedWorkDone()
    let t=performance.now();for(let r=0;r<reps;r++)device.queue.submit([dispatch().finish()]);await device.queue.onSubmittedWorkDone();const compute=ms(t)/reps
    // including the read back to the CPU, as a decoder for CPU code would need
    t=performance.now();for(let r=0;r<reps;r++){const e=dispatch();e.copyBufferToBuffer(outBuf,0,readBuf,0,total*12);device.queue.submit([e.finish()]);await readBuf.mapAsync(GPUMapMode.READ);readBuf.getMappedRange();readBuf.unmap()}
    result.webgpu[name]={mismatchedWords:bad,ms:+compute.toFixed(3),withReadback:+(ms(t)/reps).toFixed(3)}
  }
  // enumerative: per winter 2*CELLS record words + quality nibbles, padded
  const ew=2*CELLS+Math.ceil(((CELLS+1)>>1)/4),erec=new Uint32Array(ew*20)
  enc.enumerative.forEach((b,i)=>{const padded=new Uint8Array(ew*4);padded.set(b.subarray(8*CELLS),8*CELLS);const u=new Uint32Array(padded.buffer);u.set(en.recordWords(b));erec.set(u,i*ew)})
  const binom=new Uint32Array(376*10*2);for(let i=0;i<376*10;i++){binom[2*i]=en.BINOM_HI[i];binom[2*i+1]=en.BINOM_LO[i]}
  await run('enumerative',S.WGSL_ENUMERATIVE,[buffer(erec,STORAGE),buffer(binom,STORAGE)],ew)
  const bases=[],parts=[];let words=0
  for(const b of enc.block){const u=new Uint32Array(b.buffer.slice(b.byteOffset+4,b.byteOffset+b.length));bases.push(words);parts.push(u);words+=u.length}
  const stream=new Uint32Array(words+2);let at=0;for(const p of parts){stream.set(p,at);at+=p.length}
  await run('block',S.WGSL_BLOCK,[buffer(stream,STORAGE),buffer(new Uint32Array(bases),STORAGE)],0)
}
return result
}
