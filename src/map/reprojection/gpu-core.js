// The part of the WebGPU warp that talks to the device: textures, one draw per source image,
// and the result in one of three forms. It has no imports, so it runs on the main thread
// (webgpu-warp.js) or in a worker (gpu-worker.js), where its GPU waits cost the page nothing.
//
// A job: {w,h,data,smooth,images,mode}. data holds the triangles (target pixel x, y and the
// position in the sources' common extent, four floats a vertex); images[i] is {key,version,width,
// height,image?,uniform}: image is the pixels, only needed when the key is not known yet (a miss
// returns {missing:[keys]}), and uniform is sixteen floats: size, rect, clip, inner.
// mode: 'ring' (a canvas, kept until its close()), 'transfer' (an ImageBitmap of one canvas) or
// 'readback' (the pixels, straight alpha: {buffer,w,h}).
const TEXTURE_BUDGET=64*1024*1024,SLOT=256,MAX_IMAGES=64,RING=20
const SHADER=`
struct U{size:vec2f,rect:vec4f,clip:vec4f,inner:vec4f}
@group(0)@binding(0) var<uniform> u:U;
@group(0)@binding(1) var tex:texture_2d<f32>;
@group(0)@binding(2) var samp:sampler;
struct V{@builtin(position) p:vec4f,@location(0) t:vec2f}
@vertex fn vs(@location(0) pos:vec2f,@location(1) t:vec2f)->V{
 var o:V;o.p=vec4f(pos.x/u.size.x*2.0-1.0,1.0-pos.y/u.size.y*2.0,0.0,1.0);o.t=t;return o;
}
@fragment fn fs(v:V)->@location(0) vec4f{
 let local=(v.t-u.rect.xy)/(u.rect.zw-u.rect.xy);
 if(any(local<vec2f(0.0))||any(local>=vec2f(1.0))||any(v.t<u.clip.xy)||any(v.t>u.clip.zw)){discard;}
 let c=textureSampleLevel(tex,samp,u.inner.xy+local*u.inner.zw,0.0);
 return vec4f(c.rgb/max(c.a,0.0001),c.a);
}
// For a canvas (premultiplied alpha): the sampled colour as it is.
@fragment fn fsRing(v:V)->@location(0) vec4f{
 let local=(v.t-u.rect.xy)/(u.rect.zw-u.rect.xy);
 if(any(local<vec2f(0.0))||any(local>=vec2f(1.0))||any(v.t<u.clip.xy)||any(v.t>u.clip.zw)){discard;}
 return textureSampleLevel(tex,samp,u.inner.xy+local*u.inner.zw,0.0);
}`


export async function createGpuCore(ms){
 if(typeof navigator==='undefined'||!navigator.gpu)throw new Error('no WebGPU')
 const adapter=await navigator.gpu.requestAdapter()
 if(!adapter)throw new Error('no adapter')
 const device=await adapter.requestDevice()
 const format='rgba8unorm'
 const core={reason:'',error:null,draw,forget,takeEvicted,get dead(){return dead}}
 let dead=false
 device.lost.then(info=>{dead=true;core.error='lost: '+info.message})
 device.addEventListener?.('uncapturederror',event=>{core.error=String(event.error?.message??event.error).slice(0,300)})
 const module=device.createShaderModule({code:SHADER})
 const problems=(await module.getCompilationInfo()).messages.filter(m=>m.type==='error')
 if(problems.length)throw new Error('shader: '+problems[0].message)
 const layout=device.createBindGroupLayout({entries:[
  {binding:0,visibility:GPUShaderStage.VERTEX|GPUShaderStage.FRAGMENT,buffer:{type:'uniform',hasDynamicOffset:true}},
  {binding:1,visibility:GPUShaderStage.FRAGMENT,texture:{sampleType:'float'}},
  {binding:2,visibility:GPUShaderStage.FRAGMENT,sampler:{type:'filtering'}}]})
 const makePipeline=entryPoint=>device.createRenderPipelineAsync({
  layout:device.createPipelineLayout({bindGroupLayouts:[layout]}),
  vertex:{module,entryPoint:'vs',buffers:[{arrayStride:16,attributes:[{shaderLocation:0,offset:0,format:'float32x2'},{shaderLocation:1,offset:8,format:'float32x2'}]}]},
  fragment:{module,entryPoint,targets:[{format}]},
  primitive:{topology:'triangle-list'}})
 const [pipeline,ringPipeline]=await Promise.all([makePipeline('fs'),makePipeline('fsRing')])
 const samplers={true:device.createSampler({magFilter:'linear',minFilter:'linear',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'}),
  false:device.createSampler({magFilter:'nearest',minFilter:'nearest',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'})}
 const uniforms=device.createBuffer({size:SLOT*MAX_IMAGES,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})
 let vertices=device.createBuffer({size:1<<16,usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST})
 const textures=new Map();let textureBytes=0,evicted=[]
 const ring=[];let single=null
 function takeSlot(){
  let slot=ring.find(slot=>!slot.busy)
  if(!slot){
   if(ring.length>=RING)return null
   const canvas=new OffscreenCanvas(1,1),context=canvas.getContext('webgpu')
   if(!context)return null
   context.configure({device,format,alphaMode:'premultiplied'})
   slot={canvas,context,busy:false};canvas.gpu=true;canvas.close=()=>{slot.busy=false};ring.push(slot)
  }
  slot.busy=true;return slot
 }
 function oneCanvas(){
  if(!single){
   const canvas=new OffscreenCanvas(1,1),context=canvas.getContext('webgpu')
   if(!context)return null
   context.configure({device,format,alphaMode:'premultiplied'});single={canvas,context}
  }
  return single
 }
 let target=null,readback=null // the tile's texture and its mappable copy, reused while the size stays
 function textureOf({key,version,width,height,image}){
  let entry=textures.get(key)
  if(entry&&entry.version!==version){drop(key);entry=null}
  if(entry){textures.delete(key);textures.set(key,entry);return entry}
  if(!image)return null
  const texture=device.createTexture({size:[width,height],format:'rgba8unorm',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT})
  try{device.queue.copyExternalImageToTexture({source:image},{texture,premultipliedAlpha:true},[width,height])}catch(error){texture.destroy();throw error}
  entry={texture,view:texture.createView(),version,bytes:width*height*4}
  textures.set(key,entry);textureBytes+=entry.bytes
  return entry
 }
 function drop(key){const entry=textures.get(key);if(!entry)return;entry.texture.destroy();textureBytes-=entry.bytes;textures.delete(key)}
 function forget(key){drop(key)}
 function takeEvicted(){const list=evicted;evicted=[];return list}

 async function draw({w,h,data,smooth,images,mode}){
  if(dead)throw new Error(core.error||'device lost')
  core.reason='';let t=performance.now()
  // A test: no GPU work at all, a blank tile (what the GPU's share of the dropped frames is).
  if(mode==='dummy'){const canvas=new OffscreenCanvas(w,h);canvas.getContext('2d');return canvas.transferToImageBitmap()}
  const lap=name=>{const now=performance.now();ms[name]=(ms[name]??0)+now-t;t=now}
  const limit=device.limits.maxTextureDimension2D
  if(!(w>0&&h>0)||w>limit||h>limit||images.length>MAX_IMAGES||images.some(({width,height})=>width>limit||height>limit)){core.reason='size';return null}
  const entries=[],missing=[]
  try{for(const image of images){const entry=textureOf(image);if(entry)entries.push(entry);else missing.push(image.key)}}catch(error){core.reason=error?.name||'error';return null}
  if(missing.length)return {missing}
  lap('upload')
  if(data.byteLength>vertices.size){vertices.destroy();vertices=device.createBuffer({size:Math.max(data.byteLength,vertices.size*2),usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST})}
  device.queue.writeBuffer(vertices,0,data)
  const slots=new Float32Array(SLOT/4*images.length)
  images.forEach(({uniform},n)=>slots.set(uniform,SLOT/4*n))
  device.queue.writeBuffer(uniforms,0,slots)
  const slot=mode==='ring'?takeSlot():mode==='transfer'?oneCanvas():null
  ms.ring??=0;ms.ringFull??=0;if(slot&&mode==='ring')ms.ring++;else if(mode==='ring')ms.ringFull++
  const canvasOut=!!slot
  const row=Math.ceil(w*4/256)*256
  if(!canvasOut&&(!target||target.width!==w||target.height!==h)){target?.destroy();target=device.createTexture({size:[w,h],format,usage:GPUTextureUsage.RENDER_ATTACHMENT|GPUTextureUsage.COPY_SRC})}
  if(!canvasOut&&(!readback||readback.size<row*h)){readback?.destroy();readback=device.createBuffer({size:row*h,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST})}
  device.pushErrorScope('validation')
  const encoder=device.createCommandEncoder()
  if(slot){slot.canvas.width=w;slot.canvas.height=h}
  const pass=encoder.beginRenderPass({colorAttachments:[{view:slot?slot.context.getCurrentTexture().createView():target.createView(),clearValue:{r:0,g:0,b:0,a:0},loadOp:'clear',storeOp:'store'}]})
  pass.setPipeline(slot?ringPipeline:pipeline);pass.setVertexBuffer(0,vertices)
  entries.forEach((entry,n)=>{
   const group=device.createBindGroup({layout,entries:[{binding:0,resource:{buffer:uniforms,size:64}},{binding:1,resource:entry.view},{binding:2,resource:samplers[smooth]}]})
   pass.setBindGroup(0,group,[n*SLOT]);pass.draw(data.length/4)
  })
  pass.end();if(!canvasOut)encoder.copyTextureToBuffer({texture:target},{buffer:readback,bytesPerRow:row},[w,h]);device.queue.submit([encoder.finish()])
  // Least recently used textures out (not those this tile draws).
  const keep=new Set(images.map(({key})=>key))
  for(const key of textures.keys()){if(textureBytes<=TEXTURE_BUDGET)break;if(!keep.has(key)){drop(key);evicted.push(key)}}
  lap('draw')
  const invalid=await device.popErrorScope()
  if(invalid){if(mode==='ring')slot?.canvas.close();throw new Error('draw: '+invalid.message)}
  if(slot){
   // Done on the GPU before the tile is called loaded, so using it later does not wait.
   await device.queue.onSubmittedWorkDone()
   if(dead){if(mode==='ring')slot.canvas.close();throw new Error(core.error||'device lost')}
   if(mode==='ring')return slot.canvas
   const bitmap=slot.canvas.transferToImageBitmap();lap('copy');return bitmap
  }
  await readback.mapAsync(GPUMapMode.READ)
  if(dead)throw new Error(core.error||'device lost')
  t=performance.now()
  // One copy of the mapped pixels (the buffer cannot be transferred), without row padding.
  const mapped=new Uint8Array(readback.getMappedRange(0,row*h))
  let buffer
  if(row===w*4)buffer=mapped.slice().buffer
  else{const pixels=new Uint8Array(w*h*4);for(let y=0;y<h;y++)pixels.set(mapped.subarray(y*row,y*row+w*4),y*w*4);buffer=pixels.buffer}
  readback.unmap()
  lap('copy')
  return {buffer,w,h}
 }
 return core
}
