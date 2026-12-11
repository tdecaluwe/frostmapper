// The WebGPU counterpart of webgl-warp.js: the same inputs and the same picture
// (all triangles in one draw per source image, a texture per source image, no
// blending), but the GPU wait is a promise. WebGL's fence never signals on
// Safari for iOS, so there the wait blocked the main thread; here the draw is
// submitted, queue.onSubmittedWorkDone() resolves when it has finished, and only
// then is the result taken from the canvas as an ImageBitmap (no wait left).
//
// createGpuWarp() resolves to {warp, forget} or rejects (no WebGPU, no
// OffscreenCanvas, no adapter, a canvas that cannot hand over a bitmap). The
// manager in webgl-warp.js then keeps using WebGL. warp() resolves to an
// ImageBitmap, or null for a tile it cannot draw (reason in gpu.reason), and
// rejects when the device or canvas is unusable (the manager drops WebGPU).
//
// Differences from the WebGL warp: no mipmaps (WebGPU has no generateMipmap), so
// an image finer than its tile is sampled bilinearly, not averaged.
import {createEmpty,extend,getHeight,getWidth} from 'ol/extent.js'

const TRANSFER=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('gpucopy')==='transfer'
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
@fragment fn fs(v:V)->@location(0) vec4f{
 let local=(v.t-u.rect.xy)/(u.rect.zw-u.rect.xy);
 if(any(local<vec2f(0.0))||any(local>=vec2f(1.0))||any(v.t<u.clip.xy)||any(v.t>u.clip.zw)){discard;}
 return textureSampleLevel(tex,samp,u.inner.xy+local*u.inner.zw,0.0);
}`

export async function createGpuWarp(ms={prepare:0,upload:0,draw:0,copy:0}){
 if(typeof navigator==='undefined'||!navigator.gpu)throw new Error('no WebGPU')
 if(typeof OffscreenCanvas!=='function'||!('transferToImageBitmap' in OffscreenCanvas.prototype))throw new Error('no OffscreenCanvas')
 const adapter=await navigator.gpu.requestAdapter()
 if(!adapter)throw new Error('no adapter')
 const device=await adapter.requestDevice()
 const canvas=new OffscreenCanvas(1,1),context=canvas.getContext('webgpu')
 if(!context)throw new Error('no WebGPU canvas context')
 const format=navigator.gpu.getPreferredCanvasFormat()
 context.configure({device,format,alphaMode:'premultiplied'})
 const gpu={reason:'',error:null,warp,forget}
 let dead=false
 device.lost.then(info=>{dead=true;gpu.error='lost: '+info.message})
 device.addEventListener?.('uncapturederror',event=>{gpu.error=String(event.error?.message??event.error).slice(0,300)})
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
 const textures=new Map();let textureBytes=0

 const version=image=>image.currentSrc||image.src||''
 function textureOf(image){
  let entry=textures.get(image)
  if(entry&&entry.version!==version(image)){drop(image);entry=null}
  if(entry){textures.delete(image);textures.set(image,entry);return entry}
  const width=image.width,height=image.height
  const texture=device.createTexture({size:[width,height],format:'rgba8unorm',usage:GPUTextureUsage.TEXTURE_BINDING|GPUTextureUsage.COPY_DST|GPUTextureUsage.RENDER_ATTACHMENT})
  try{device.queue.copyExternalImageToTexture({source:image},{texture,premultipliedAlpha:true},[width,height])}catch(error){texture.destroy();throw error}
  entry={texture,view:texture.createView(),version:version(image),bytes:width*height*4}
  textures.set(image,entry);textureBytes+=entry.bytes
  return entry
 }
 function drop(image){const entry=textures.get(image);if(!entry)return;entry.texture.destroy();textureBytes-=entry.bytes;textures.delete(image)}
 function forget(image){if(image)drop(image)}

 async function warp(width,height,pixelRatio,sourceResolution,sourceExtent,targetResolution,targetExtent,triangulation,sources,gutter,renderEdges,interpolate){
  if(dead)throw new Error(gpu.error||'device lost')
  gpu.reason='';let t=performance.now()
  const lap=name=>{const now=performance.now();ms[name]+=now-t;t=now}
  if(renderEdges||!sources.length){gpu.reason='options';return null}
  const smooth=interpolate!==false,triangles=triangulation.getTriangles()
  const w=Math.round(pixelRatio*width),h=Math.round(pixelRatio*height)
  const limit=device.limits.maxTextureDimension2D
  const images=sources.filter(src=>src.image&&src.image.width>0&&src.image.height>0)
  if(!(w>0&&h>0)||w>limit||h>limit||images.length>MAX_IMAGES||images.some(({image})=>image.width>limit||image.height>limit)){gpu.reason='size';return null}
  // Vertices: target pixels (rounded as the canvas warp does) and their position in
  // the sources' common extent (double precision here: source coordinates are too large for floats).
  const extent=createEmpty();for(const src of sources)extend(extent,src.extent)
  const left=targetExtent[0],top=targetExtent[3],x0=extent[0],y1=extent[3],sw=getWidth(extent),sh=getHeight(extent)
  const data=new Float32Array(triangles.length*12);let i=0
  for(const {source,target} of triangles)for(let k=0;k<3;k++){
   data[i++]=Math.round((target[k][0]-left)/targetResolution*pixelRatio);data[i++]=Math.round((top-target[k][1])/targetResolution*pixelRatio)
   data[i++]=(source[k][0]-x0)/sw;data[i++]=(y1-source[k][1])/sh
  }
  const rect=e=>[(e[0]-x0)/sw,(y1-e[3])/sh,(e[2]-x0)/sw,(y1-e[1])/sh]
  lap('prepare')
  let entries
  try{entries=images.map(({image})=>textureOf(image))}catch(error){gpu.reason=error?.name||'error';return null}
  lap('upload')
  if(data.byteLength>vertices.size){vertices.destroy();vertices=device.createBuffer({size:Math.max(data.byteLength,vertices.size*2),usage:GPUBufferUsage.VERTEX|GPUBufferUsage.COPY_DST})}
  device.queue.writeBuffer(vertices,0,data)
  const slots=new Float32Array(SLOT/4*images.length)
  images.forEach(({image,extent:e,clipExtent},n)=>{
   const o=SLOT/4*n,clip=clipExtent?rect(clipExtent):[-1e9,-1e9,1e9,1e9]
   slots.set([w,h],o);slots.set(rect(e),o+4);slots.set(clip,o+8)
   slots.set([gutter/image.width,gutter/image.height,1-2*gutter/image.width,1-2*gutter/image.height],o+12)
  })
  device.queue.writeBuffer(uniforms,0,slots)
  if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h
  device.pushErrorScope('validation')
  const encoder=device.createCommandEncoder()
  const pass=encoder.beginRenderPass({colorAttachments:[{view:context.getCurrentTexture().createView(),clearValue:{r:0,g:0,b:0,a:0},loadOp:'clear',storeOp:'store'}]})
  pass.setPipeline(pipeline);pass.setVertexBuffer(0,vertices)
  entries.forEach((entry,n)=>{
   const group=device.createBindGroup({layout,entries:[{binding:0,resource:{buffer:uniforms,size:64}},{binding:1,resource:entry.view},{binding:2,resource:samplers[smooth]}]})
   pass.setBindGroup(0,group,[n*SLOT]);pass.draw(triangles.length*3)
  })
  pass.end();device.queue.submit([encoder.finish()])
  // Least recently used textures out (not those this tile draws).
  const keep=new Set(images.map(({image})=>image))
  for(const image of textures.keys()){if(textureBytes<=TEXTURE_BUDGET)break;if(!keep.has(image))drop(image)}
  // createImageBitmap() snapshots the canvas at once and resolves when the GPU has finished, without
  // making the caller wait (transferToImageBitmap() costs about 12 ms of main thread per tile on an
  // iPhone; ?gpucopy=transfer uses it, after the wait).
  lap('draw')
  let pending=null
  if(!TRANSFER){t=performance.now();pending=createImageBitmap(canvas);lap('copy')}
  const invalid=await device.popErrorScope()
  if(invalid){pending?.then(b=>b.close(),()=>{});throw new Error('draw: '+invalid.message)}
  await device.queue.onSubmittedWorkDone()
  if(dead)throw new Error(gpu.error||'device lost')
  if(TRANSFER){t=performance.now();const bitmap=canvas.transferToImageBitmap();lap('copy');return bitmap}
  return pending
 }
 return gpu
}
