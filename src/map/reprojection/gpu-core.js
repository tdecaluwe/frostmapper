// The part of the WebGPU warp that talks to the device: textures, one draw per source image, and the
// result as an ImageBitmap. It has no imports and runs in the worker (gpu-worker.js), where its wait for
// the GPU costs the page nothing.
//
// A job: {w,h,smooth,passes:[{data,images}]}, one pass here. data holds the triangles (target pixel x, y and the position in the
// sources' common extent, four floats a vertex); images[i] is {key,version,width,height,image?,uniform}:
// image is the pixels, only needed when the key is not known yet (a miss returns {missing:[keys]}), and
// uniform is sixteen floats: size, rect, clip, inner. The result: an ImageBitmap, or null (reason).
//
// Differences from the WebGL core (gl-core.js): no mipmaps (WebGPU has no generateMipmap), so an image
// finer than its tile is sampled bilinearly, not averaged.
const TEXTURE_BUDGET=64*1024*1024,SLOT=256,MAX_IMAGES=64
const SHADER=`
struct U{size:vec2f,rect:vec4f,clip:vec4f,inner:vec4f}
@group(0)@binding(0) var<uniform> u:U;
@group(0)@binding(1) var tex:texture_2d<f32>;
@group(0)@binding(2) var samp:sampler;
struct V{@builtin(position) p:vec4f,@location(0) t:vec2f}
@vertex fn vs(@location(0) pos:vec2f,@location(1) t:vec2f)->V{
 var o:V;o.p=vec4f(pos.x/u.size.x*2.0-1.0,1.0-pos.y/u.size.y*2.0,0.0,1.0);o.t=t;return o;
}
// The canvas is premultiplied: the sampled colour as it is.
@fragment fn fs(v:V)->@location(0) vec4f{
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
 const pipeline=await device.createRenderPipelineAsync({
  layout:device.createPipelineLayout({bindGroupLayouts:[layout]}),
  vertex:{module,entryPoint:'vs',buffers:[{arrayStride:16,attributes:[{shaderLocation:0,offset:0,format:'float32x2'},{shaderLocation:1,offset:8,format:'float32x2'}]}]},
  fragment:{module,entryPoint:'fs',targets:[{format}]},
  primitive:{topology:'triangle-list'}})
 const samplers={true:device.createSampler({magFilter:'linear',minFilter:'linear',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'}),
  false:device.createSampler({magFilter:'nearest',minFilter:'nearest',addressModeU:'clamp-to-edge',addressModeV:'clamp-to-edge'})}
 const uniforms=device.createBuffer({size:SLOT*MAX_IMAGES,usage:GPUBufferUsage.UNIFORM|GPUBufferUsage.COPY_DST})
 let vertices=device.createBuffer({size:1<<16,usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST})
 const textures=new Map();let textureBytes=0,evicted=[]
 let single=null
 function oneCanvas(){
  if(!single){
   const canvas=new OffscreenCanvas(1,1),context=canvas.getContext('webgpu')
   if(!context)return null
   context.configure({device,format,alphaMode:'premultiplied'});single={canvas,context}
  }
  return single
 }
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

 // One pass without a mask only (several passes are the WebGL core's: gl-core.js).
 async function draw({w,h,smooth,passes}){
  if(passes.length!==1||passes[0].mask){core.reason='passes';return null}
  const {data,images}=passes[0]
  if(dead)throw new Error(core.error||'device lost')
  core.reason='';let t=performance.now()
  const lap=name=>{const now=performance.now();ms[name]=(ms[name]??0)+now-t;t=now}
  const limit=device.limits.maxTextureDimension2D
  if(!(w>0&&h>0)||w>limit||h>limit||images.length>MAX_IMAGES||images.some(({width,height})=>width>limit||height>limit)){core.reason='size';return null}
  const entries=[],missing=[]
  try{for(const image of images){const entry=textureOf(image);if(entry)entries.push(entry);else missing.push(image.key)}}catch(error){core.reason=error?.name||'error';return null}
  if(missing.length)return {missing}
  lap('upload')
  const out=oneCanvas();if(!out){core.reason='canvas';return null}
  if(data.byteLength>vertices.size){vertices.destroy();vertices=device.createBuffer({size:Math.max(data.byteLength,vertices.size*2),usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST})}
  device.queue.writeBuffer(vertices,0,data)
  const slots=new Float32Array(SLOT/4*images.length)
  images.forEach(({uniform},n)=>slots.set(uniform,SLOT/4*n))
  device.queue.writeBuffer(uniforms,0,slots)
  device.pushErrorScope('validation')
  const encoder=device.createCommandEncoder()
  out.canvas.width=w;out.canvas.height=h
  const pass=encoder.beginRenderPass({colorAttachments:[{view:out.context.getCurrentTexture().createView(),clearValue:{r:0,g:0,b:0,a:0},loadOp:'clear',storeOp:'store'}]})
  pass.setPipeline(pipeline);pass.setVertexBuffer(0,vertices)
  entries.forEach((entry,n)=>{
   const group=device.createBindGroup({layout,entries:[{binding:0,resource:{buffer:uniforms,size:64}},{binding:1,resource:entry.view},{binding:2,resource:samplers[smooth]}]})
   pass.setBindGroup(0,group,[n*SLOT]);pass.draw(data.length/4)
  })
  pass.end();device.queue.submit([encoder.finish()])
  // Least recently used textures out (not those this tile draws).
  const keep=new Set(images.map(({key})=>key))
  for(const key of textures.keys()){if(textureBytes<=TEXTURE_BUDGET)break;if(!keep.has(key)){drop(key);evicted.push(key)}}
  lap('draw')
  const invalid=await device.popErrorScope()
  if(invalid)throw new Error('draw: '+invalid.message)
  // Done on the GPU before the bitmap is taken, so using it later does not wait.
  await device.queue.onSubmittedWorkDone()
  if(dead)throw new Error(core.error||'device lost')
  const bitmap=out.canvas.transferToImageBitmap();lap('copy');return bitmap
 }
 return core
}
