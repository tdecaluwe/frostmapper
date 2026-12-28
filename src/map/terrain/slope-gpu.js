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

fn hornGradient(c:i32,n:i32)->vec2f{
 let a=current[c-n-1];let b=current[c-n];let d=current[c-n+1];let l=current[c-1];let r=current[c+1];let e=current[c+n-1];let f=current[c+n];let g=current[c+n+1];
 return vec2f((d+2.0*r+g)-(a+2.0*l+e),(e+2.0*f+g)-(a+2.0*b+d));
}
fn inside(id:vec3u,margin:u32)->bool{return id.x>=margin&&id.y>=margin&&id.x<P.n-margin&&id.y<P.n-margin;}

// 1. Unit normals of the Horn gradient (heights are in 'current' too).
@compute @workgroup_size(${GROUP},${GROUP}) fn surfaceNormals(@builtin(global_invocation_id) id:vec3u){
 if(!inside(id,1u)){return;}
 let n=i32(P.n);let c=i32(id.y)*n+i32(id.x);
 let g=hornGradient(c,n)/(8.0*spacing[id.y]);
 normals[c]=vec4f(normalize(vec3f(-g,1.0)),1.0);
}
// 2. Thresholded, weighted average of the normals in the window.
@compute @workgroup_size(${GROUP},${GROUP}) fn smoothNormals(@builtin(global_invocation_id) id:vec3u){
 if(!inside(id,u32(P.radius)+1u)){return;}
 let n=i32(P.n);let c=i32(id.y)*n+i32(id.x);let a=normals[c].xyz;
 var sum=vec3f(0.0);
 for(var j=-P.radius;j<=P.radius;j++){
  for(var i=-P.radius;i<=P.radius;i++){
   let b=normals[c+j*n+i].xyz;let similarity=dot(a,b);
   if(similarity>P.cosThreshold){let w=(similarity-P.cosThreshold)*(similarity-P.cosThreshold);sum+=w*b;}
  }
 }
 smoothed[c]=vec4f(normalize(sum),1.0);
}
// 3. One height update: the mean of the neighbours' planes (current → updated).
@compute @workgroup_size(${GROUP},${GROUP}) fn updateHeights(@builtin(global_invocation_id) id:vec3u){
 if(!inside(id,u32(P.radius)+2u)){return;}
 let n=i32(P.n);let c=i32(id.y)*n+i32(id.x);let s=smoothed[c].xyz;
 var sum=0.0;var count=0.0;
 for(var j=-1;j<=1;j++){
  for(var i=-1;i<=1;i++){
   if(i==0&&j==0){continue;}
   let d=c+j*n+i;let t=smoothed[d].xyz;
   if(dot(s,t)<=P.cosThreshold){continue;}
   let rise=-t.xy/t.z*spacing[i32(id.y)+j];
   sum+=current[d]-rise.x*f32(i)-rise.y*f32(j);count+=1.0;
  }
 }
 let h=heights[c];
 updated[c]=select(current[c],clamp(sum/max(count,1.0),h-P.maxChange,h+P.maxChange),count>0.0);
}
// 4. The smoothed heights ('current') and their Horn slope, rise over run:
// heights first, then slopes, 256² each.
@compute @workgroup_size(${GROUP},${GROUP}) fn output(@builtin(global_invocation_id) id:vec3u){
 if(id.x>=256u||id.y>=256u){return;}
 let n=i32(P.n);let y=id.y+P.halo;let c=i32(y)*n+i32(id.x+P.halo);let i=id.y*256u+id.x;
 fields[i]=current[c];
 fields[65536u+i]=length(hornGradient(c,n))/(8.0*spacing[y]);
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
   storage('storage'),storage('storage'),storage('storage'),storage('storage'),storage('storage')].map((entry,binding)=>({binding,visibility:C,...entry}))})
  const pipelineLayout=device.createPipelineLayout({bindGroupLayouts:[layout]})
  const pipelines=Object.fromEntries(await Promise.all(['surfaceNormals','smoothNormals','updateHeights','output'].map(async entryPoint=>
   [entryPoint,await device.createComputePipelineAsync({layout:pipelineLayout,compute:{module,entryPoint}})])))
  return renderer(device,layout,pipelines,options)
 }catch(error){
  device?.destroy()
  throw new SlopeGpuUnavailable('WebGPU could not start: '+error.message)
 }
}

function renderer(device,layout,pipelines,{window,threshold,iterations,maxChange}){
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
   fields:buffer(2*65536*4,U.STORAGE|U.COPY_SRC),readback:buffer(2*65536*4,U.COPY_DST|U.MAP_READ)}
  const group=(source,target)=>device.createBindGroup({layout,entries:[params,set.heights,set.spacing,set.normals,set.smoothed,source,target,set.fields]
   .map((buffer,binding)=>({binding,resource:{buffer}}))})
  set.forward=group(set.a,set.b);set.backward=group(set.b,set.a)
  return set
 }
 const groups=size=>Math.ceil(size/GROUP)
 async function field(padded,z,tileY){
  if(lost)throw new SlopeGpuUnavailable('The GPU was lost.')
  if(padded.length!==PIXELS)throw Error(`slope-gpu: expected a ${SIZE}² tile`)
  for(let i=0;i<PIXELS;i++)if(padded[i]!==padded[i])throw new SlopeGpuUnavailable('Missing heights: use the CPU.')
  const set=buffers(),spacing=Float32Array.from({length:SIZE},(_,y)=>groundSpacing(z,tileY*256+y-SLOPE_HALO))
  device.queue.writeBuffer(set.heights,0,padded);device.queue.writeBuffer(set.a,0,padded);device.queue.writeBuffer(set.b,0,padded)
  device.queue.writeBuffer(set.spacing,0,spacing)
  const encoder=device.createCommandEncoder(),pass=encoder.beginComputePass()
  const run=(pipeline,group,size)=>{pass.setPipeline(pipelines[pipeline]);pass.setBindGroup(0,group);pass.dispatchWorkgroups(groups(size),groups(size))}
  run('surfaceNormals',set.forward,SIZE)
  run('smoothNormals',set.forward,SIZE)
  for(let i=0;i<iterations;i++)run('updateHeights',i%2?set.backward:set.forward,SIZE)
  run('output',iterations%2?set.backward:set.forward,256)
  pass.end()
  encoder.copyBufferToBuffer(set.fields,0,set.readback,0,2*65536*4)
  device.queue.submit([encoder.finish()])
  try{
   await set.readback.mapAsync(GPUMapMode.READ)
   const values=new Float32Array(set.readback.getMappedRange().slice(0))
   set.readback.unmap()
   free.push(set)
   return {heights:values.subarray(0,65536),grades:values.subarray(65536)}
  }catch(error){
   if(lost)throw new SlopeGpuUnavailable('The GPU was lost.')
   throw error
  }
 }
 const shade=async(padded,z,tileY)=>bandColors((await field(padded,z,tileY)).grades)
 return {field,shade,device,get lost(){return lost},destroy:()=>device.destroy()}
}
