// Smoothed terrain on the GPU (WebGPU compute): the feature-preserving
// smoothing of smoothing.js, then the Horn slope of the smoothed heights, as
// slopeField in slope.js. Same steps and thresholds, in 32-bit floats.
//
// createSlopeGpu() → {field(padded, z, tileY) → Promise<{heights, grades}>
// (Float32Arrays, 256², grades as rise over run), shade(…) (its band colours),
// device, lost, destroy()}, or throws SlopeGpuUnavailable. `padded` is
// padHeights(…, SLOPE_HALO); tiles with missing heights (NaN) are left to the
// CPU (field() rejects with SlopeGpuUnavailable). Several calls may be in
// flight: each takes a set of buffers from a free list.
import {FEATURE_SMOOTHING} from './smoothing.js?v=route-normal-rolling64default-v1'
import {SLOPE_HALO,bandColors,groundSpacing} from './slope.js?v=route-normal-rolling64default-v1'

export class SlopeGpuUnavailable extends Error {}

const SIZE=256+2*SLOPE_HALO,PIXELS=SIZE*SIZE,GROUP=16
const PAD_GROUPS=Math.ceil(SIZE/GROUP),OUT_GROUPS=256/GROUP
const OUT_OFFSET=PAD_GROUPS**2
const OUTPUT_COUNT=OUT_OFFSET+OUT_GROUPS**2
const MASK_WORDS=OUTPUT_COUNT+1

export function slopeMask(blocks){
 const padded=new Uint8Array(OUT_OFFSET), output=new Uint8Array(OUT_GROUPS**2)
 for(const block of blocks){
  const x=(block%8)*32, y=(block>>3)*32
  const x0=x/GROUP, y0=y/GROUP
  for(let j=0;j<2;j++)for(let i=0;i<2;i++)output[(y0+j)*OUT_GROUPS+x0+i]=1
  // Output is inset by the halo. Expanding its dependency cone by the
  // same amount reaches raw coordinates x..x+31+2*halo inclusive.
  for(let j=y0;j<=Math.floor((y+31+2*SLOPE_HALO)/GROUP);j++){
   for(let i=x0;i<=Math.floor((x+31+2*SLOPE_HALO)/GROUP);i++)padded[j*PAD_GROUPS+i]=1
  }
 }
 const words=new Uint32Array(MASK_WORDS)
 let paddedCount=0,outputCount=0
 for(const [i,active] of padded.entries())if(active)words[paddedCount++]=i
 const offsets=new Int32Array(OUT_GROUPS**2).fill(-1)
 for(const [i,active] of output.entries())if(active){
  offsets[i]=outputCount*GROUP**2
  words[OUT_OFFSET+outputCount++]=i
 }
 words[OUTPUT_COUNT]=outputCount
 return {words,paddedCount,outputCount,offsets}
}


const SHADER=/* wgsl */`
struct Params{n:u32,radius:i32,cosThreshold:f32,maxChange:f32,halo:u32}
@group(0) @binding(0) var<uniform> P:Params;
@group(0) @binding(1) var<storage,read> heights:array<f32>;
@group(0) @binding(2) var<storage,read> spacing:array<f32>;
@group(0) @binding(3) var<storage,read_write> normals:array<vec4f>;
@group(0) @binding(4) var<storage,read_write> smoothed:array<vec4f>;
@group(0) @binding(5) var<storage,read_write> current:array<f32>;
@group(0) @binding(6) var<storage,read_write> updated:array<f32>;
@group(0) @binding(7) var<storage,read_write> fields:array<f32>;
@group(0) @binding(8) var<storage,read> activeGroups:array<u32>;
override useMask:bool=false;

fn dispatchPosition(originalId:vec3u,group:vec3u,local:vec3u,emitOutput:bool)->vec3u{
 if(!useMask){return originalId;}
 let offset=select(0u,${OUT_OFFSET}u,emitOutput);
 let pitch=select(${PAD_GROUPS}u,${OUT_GROUPS}u,emitOutput);
 let tile=activeGroups[offset+group.x];
 return vec3u((tile%pitch)*${GROUP}u+local.x,(tile/pitch)*${GROUP}u+local.y,0u);
}

fn hornGradient(c:i32,n:i32)->vec2f{
 let a=current[c-n-1];let b=current[c-n];let d=current[c-n+1];let l=current[c-1];let r=current[c+1];let e=current[c+n-1];let f=current[c+n];let g=current[c+n+1];
 return vec2f((d+2.0*r+g)-(a+2.0*l+e),(e+2.0*f+g)-(a+2.0*b+d));
}
fn inside(id:vec3u,margin:u32)->bool{return id.x>=margin&&id.y>=margin&&id.x<P.n-margin&&id.y<P.n-margin;}

// 1. Unit normals of the Horn gradient (heights are in 'current' too).
@compute @workgroup_size(${GROUP},${GROUP}) fn surfaceNormals(@builtin(global_invocation_id) originalId:vec3u,@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u){
 let id=dispatchPosition(originalId,group,local,false);
 if(!inside(id,1u)){return;}
 let n=i32(P.n);let c=i32(id.y)*n+i32(id.x);
 let g=hornGradient(c,n)/(8.0*spacing[id.y]);
 normals[c]=vec4f(normalize(vec3f(-g,1.0)),1.0);
}
// 2. Thresholded, weighted average of the normals in the window.
@compute @workgroup_size(${GROUP},${GROUP}) fn smoothNormals(@builtin(global_invocation_id) originalId:vec3u,@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u){
 let id=dispatchPosition(originalId,group,local,false);
 if(!inside(id,u32(P.radius)+1u)){return;}
 let n=i32(P.n);let c=i32(id.y)*n+i32(id.x);let a=normals[c].xyz;
 var sum=vec3f(0.0);
 for(var j=-P.radius;j<=P.radius;j++){
  for(var i=-P.radius;i<=P.radius;i++){
   let b=normals[c+j*n+i].xyz;let similarity=dot(a,b);
   let weight=(similarity-P.cosThreshold)*(similarity-P.cosThreshold);
   sum=select(sum,sum+weight*b,similarity>P.cosThreshold);
  }
 }
 smoothed[c]=vec4f(normalize(sum),1.0);
}
// Visit planes in stencil order. A rejected plane leaves the current
// Float32 sum untouched, even when adding zero would change its sign.
fn addPlane(total:vec2f,centre:vec3f,index:i32,dx:i32,dy:i32,row:i32)->vec2f{
 let normal=smoothed[index].xyz;
 let accepted=!(dot(centre,normal)<=P.cosThreshold);
 let rise=-normal.xy/normal.z*spacing[row];
 let prediction=current[index]-rise.x*f32(dx)-rise.y*f32(dy);
 return select(total,total+vec2f(prediction,1.0),accepted);
}

// 3. One height update: the mean of the neighbours' planes (current → updated).
@compute @workgroup_size(${GROUP},${GROUP}) fn updateHeights(@builtin(global_invocation_id) originalId:vec3u,@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u){
 let id=dispatchPosition(originalId,group,local,false);
 if(!inside(id,u32(P.radius)+2u)){return;}
 let n=i32(P.n);let c=i32(id.y)*n+i32(id.x);let s=smoothed[c].xyz;
 let row=i32(id.y);
 var total=vec2f(0.0);
 total=addPlane(total,s,c-n-1,-1,-1,row-1);
 total=addPlane(total,s,c-n,0,-1,row-1);
 total=addPlane(total,s,c-n+1,1,-1,row-1);
 total=addPlane(total,s,c-1,-1,0,row);
 total=addPlane(total,s,c+1,1,0,row);
 total=addPlane(total,s,c+n-1,-1,1,row+1);
 total=addPlane(total,s,c+n,0,1,row+1);
 total=addPlane(total,s,c+n+1,1,1,row+1);
 let sum=total.x;let count=total.y;
 let h=heights[c];
 updated[c]=select(current[c],clamp(sum/max(count,1.0),h-P.maxChange,h+P.maxChange),count>0.0);
}
// 4. The smoothed heights ('current') and their Horn slope, rise over run:
// heights first, then slopes, 256² each.
@compute @workgroup_size(${GROUP},${GROUP}) fn output(@builtin(global_invocation_id) originalId:vec3u,@builtin(workgroup_id) group:vec3u,@builtin(local_invocation_id) local:vec3u){
 let id=dispatchPosition(originalId,group,local,true);
 if(id.x>=256u||id.y>=256u){return;}
 let n=i32(P.n);let y=id.y+P.halo;let c=i32(y)*n+i32(id.x+P.halo);
 let i=select(id.y*256u+id.x,group.x*${GROUP**2}u+local.y*${GROUP}u+local.x,useMask);
 let gradeOffset=select(65536u,activeGroups[${OUTPUT_COUNT}u]*${GROUP**2}u,useMask);
 fields[i]=current[c];
 fields[gradeOffset+i]=length(hornGradient(c,n))/(8.0*spacing[y]);
}`

export async function createSlopeGpu({options=FEATURE_SMOOTHING,allowFallbackAdapter=false}={}){
 const gpu=globalThis.navigator?.gpu
 if(!gpu)throw new SlopeGpuUnavailable('WebGPU is not available here.')
 let device
 try{
  const adapter=await gpu.requestAdapter({powerPreference:'high-performance'})
  if(!adapter)throw Error('No WebGPU adapter.')
  if(!allowFallbackAdapter&&(adapter.info?.isFallbackAdapter||adapter.isFallbackAdapter))throw Error('Only a software adapter.')
  device=await adapter.requestDevice()
  const module=device.createShaderModule({code:SHADER})
  const errors=(await module.getCompilationInfo()).messages.filter(m=>m.type==='error')
  if(errors.length)throw Error('shader: '+errors.map(m=>`${m.lineNum}:${m.linePos} ${m.message}`).join('; '))
  const storage=type=>({buffer:{type}}),C=GPUShaderStage.COMPUTE
  const layout=device.createBindGroupLayout({entries:[{buffer:{type:'uniform'}},storage('read-only-storage'),storage('read-only-storage'),
   storage('storage'),storage('storage'),storage('storage'),storage('storage'),storage('storage'),storage('read-only-storage')].map((entry,binding)=>({binding,visibility:C,...entry}))})
  const pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]})
  const compile=async useMask=>Object.fromEntries(await Promise.all(['surfaceNormals','smoothNormals','updateHeights','output'].map(async entryPoint=>
   [entryPoint,await device.createComputePipelineAsync({layout:pipelineLayout,compute:{module,entryPoint,constants:{useMask}}})])))
  const pipelines=await compile(false)
  let masked
  return renderer(device,layout,pipelines,()=>masked??=compile(true),options)
 }catch(error){
  device?.destroy()
  throw new SlopeGpuUnavailable('WebGPU could not start: '+error.message)
 }
}

function renderer(device,layout,pipelines,maskedPipelines,{window,threshold,iterations,maxChange}){
 const U=GPUBufferUsage,buffer=(size,usage)=>device.createBuffer({size,usage})
 const params=buffer(32,U.UNIFORM|U.COPY_DST),values=new ArrayBuffer(32)
 new Uint32Array(values,0,1)[0]=SIZE;new Int32Array(values,4,1)[0]=window>>1
 new Float32Array(values,8,2).set([Math.cos(threshold*Math.PI/180),maxChange]);new Uint32Array(values,16,1)[0]=SLOPE_HALO
 device.queue.writeBuffer(params,0,values)
 const free=[];let lost=false
 device.lost.then(()=>{lost=true})
 function buffers(){
  if(free.length)return free.pop()
  const set={heights:buffer(PIXELS*4,U.STORAGE|U.COPY_DST),spacing:buffer(SIZE*4,U.STORAGE|U.COPY_DST),
   normals:buffer(PIXELS*16,U.STORAGE),smoothed:buffer(PIXELS*16,U.STORAGE),
   a:buffer(PIXELS*4,U.STORAGE|U.COPY_DST),b:buffer(PIXELS*4,U.STORAGE|U.COPY_DST),
   fields:buffer(2*65536*4,U.STORAGE|U.COPY_SRC),mask:buffer(MASK_WORDS*4,U.STORAGE|U.COPY_DST),readback:buffer(2*65536*4,U.COPY_DST|U.MAP_READ)}
  const group=(source,target)=>device.createBindGroup({layout,entries:[params,set.heights,set.spacing,set.normals,set.smoothed,source,target,set.fields,set.mask]
   .map((buffer,binding)=>({binding,resource:{buffer}}))})
  set.forward=group(set.a,set.b);set.backward=group(set.b,set.a)
  return set
 }
 const groups=size=>Math.ceil(size/GROUP)
 async function field(padded,z,tileY,mask){
  if(lost)throw new SlopeGpuUnavailable('The GPU was lost.')
  if(padded.length!==PIXELS)throw Error(`slope-gpu: expected a ${SIZE}² tile`)
  for(let i=0;i<PIXELS;i++)if(padded[i]!==padded[i])throw new SlopeGpuUnavailable('Missing heights: use the CPU.')
  if(mask&&(!Number.isInteger(iterations)||iterations<1||(window>>1)+iterations+2>SLOPE_HALO)){
   throw new SlopeGpuUnavailable('Masked smoothing needs its full dependency halo.')
  }
  const active=mask ? await maskedPipelines() : pipelines
  if(lost)throw new SlopeGpuUnavailable('The GPU was lost.')
  const set=buffers(),spacing=Float32Array.from({length:SIZE},(_,y)=>groundSpacing(z,tileY*256+y-SLOPE_HALO))
  device.queue.writeBuffer(set.heights,0,padded);device.queue.writeBuffer(set.a,0,padded);device.queue.writeBuffer(set.b,0,padded)
  device.queue.writeBuffer(set.spacing,0,spacing)
  if(mask)device.queue.writeBuffer(set.mask,0,mask.words)
  const encoder=device.createCommandEncoder(),pass=encoder.beginComputePass()
  const run=(pipeline,group,size)=>{
   pass.setPipeline(active[pipeline])
   pass.setBindGroup(0,group)
   if(mask)pass.dispatchWorkgroups(size===256?mask.outputCount:mask.paddedCount)
   else pass.dispatchWorkgroups(groups(size),groups(size))
  }
  run('surfaceNormals',set.forward,SIZE)
  run('smoothNormals',set.forward,SIZE)
  for(let i=0;i<iterations;i++)run('updateHeights',i%2?set.backward:set.forward,SIZE)
  run('output',iterations%2?set.backward:set.forward,256)
  pass.end()
  const samples=mask?mask.outputCount*GROUP**2:65536
  const bytes=2*samples*4
  encoder.copyBufferToBuffer(set.fields,0,set.readback,0,bytes)
  device.queue.submit([encoder.finish()])
  try{
   await set.readback.mapAsync(GPUMapMode.READ,0,bytes)
   const values=new Float32Array(set.readback.getMappedRange(0,bytes).slice(0))
   set.readback.unmap()
   free.push(set)
   return {heights:values.subarray(0,samples),grades:values.subarray(samples),offsets:mask?.offsets}
  }catch(error){
   if(lost)throw new SlopeGpuUnavailable('The GPU was lost.')
   throw error
  }
 }
 const shade=async(padded,z,tileY)=>bandColors((await field(padded,z,tileY)).grades)
 return {field,shade,device,get lost(){return lost},destroy:()=>device.destroy()}
}
