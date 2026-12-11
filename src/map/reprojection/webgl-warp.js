import {createCanvasContext2D} from 'ol/dom.js'
import {canvasPool} from 'ol/reproj.js'
import {createEmpty,extend,getHeight,getWidth} from 'ol/extent.js'
import {createGpuWarp,createGpuWorkerWarp} from './webgpu-warp.js?v=warp-worker-v10'

// Draws a reprojected tile with WebGL: the same inputs as OpenLayers' canvas
// warp (ol/reproj.js render(): source images, the triangulation computed on
// the CPU, resolutions and extents), all triangles in one draw call per source
// image. The canvas warp clips and draws once per triangle, and Safari pays
// for each at the next frame: on an iPhone a 768² tile cost 13 ms with 2
// triangles and 33 ms with 288. No projection maths runs on the GPU:
// positions are the triangulation's.
//
// Source images are not stitched: each is a texture of its own, kept in a
// cache (TEXTURE_BUDGET), so the target tiles sharing a source tile upload it
// once. Each source image is drawn through all triangles, and a pixel takes it
// from the source image under it. (A stitched 2D canvas had to be read back
// from the GPU to be uploaded: about 8 ms per tile on an iPhone.)
//
// One WebGL2 context serves every tile (iOS allows few contexts). Its result
// becomes the tile image as an ImageBitmap (an OffscreenCanvas hands over its
// drawing without a copy); without OffscreenCanvas it is copied into a 2D
// canvas from OpenLayers' pool, which waits for the GPU.
//
// Returns null when it cannot draw (no WebGL2, a lost context, an image larger
// than a texture, a cross-origin image without CORS, debug edges): the caller
// then uses OpenLayers' canvas warp. ?warp=canvas always uses it (to compare).
//
// Pictures agree except along triangle edges (the canvas warp clips each
// triangle with antialiasing and adds the overlaps; here each pixel belongs to
// one triangle) and along source tile edges (the stitch blends neighbouring
// tiles' pixels; here each tile's edge pixels are clamped).
const FORCE_CANVAS=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('warp')==='canvas'
const MAX_LOSSES=3,TEXTURE_BUDGET=64*1024*1024
let state=null,losses=0,disabled=FORCE_CANVAS
/** Tiles drawn here and handed back to the canvas warp, and time per step (for the benchmark). */
export const warpStats={webgl:0,canvas:0,reasons:{},uploads:0,reused:0,ms:{prepare:0,upload:0,draw:0,copy:0}}
const lap=(name,since)=>{const now=performance.now();warpStats.ms[name]+=now-since;return now}
let reason=''

const VERTEX=`#version 300 es
in vec2 a_position;in vec2 a_texCoord;uniform vec2 u_size;out vec2 v_texCoord;
void main(){v_texCoord=a_texCoord;gl_Position=vec4(a_position.x/u_size.x*2.0-1.0,1.0-a_position.y/u_size.y*2.0,0.0,1.0);}`
// v_texCoord: the position in the sources' common extent (0–1, top down).
// u_rect: this source image's extent in it; u_clip: its clip extent; u_inner:
// the image without its gutter. Pixels outside the image are left as they are.
const FRAGMENT=`#version 300 es
precision highp float;in vec2 v_texCoord;uniform sampler2D u_texture;uniform vec4 u_rect;uniform vec4 u_clip;uniform vec4 u_inner;out vec4 color;
void main(){
 vec2 local=(v_texCoord-u_rect.xy)/(u_rect.zw-u_rect.xy);
 if(any(lessThan(local,vec2(0.0)))||any(greaterThanEqual(local,vec2(1.0)))||any(lessThan(v_texCoord,u_clip.xy))||any(greaterThan(v_texCoord,u_clip.zw)))discard;
 color=texture(u_texture,u_inner.xy+local*u_inner.zw);
}`

function setup(){
 if(disabled||typeof document==='undefined')return null
 if(state)return state
 const offscreen=typeof OffscreenCanvas==='function'&&'transferToImageBitmap' in OffscreenCanvas.prototype
 const canvas=offscreen?new OffscreenCanvas(1,1):document.createElement('canvas');canvas.width=canvas.height=1
 const gl=canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,preserveDrawingBuffer:!offscreen,antialias:false,depth:false,stencil:false})
 if(!gl){disabled=true;return null}
 const shader=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);return s}
 const program=gl.createProgram()
 gl.attachShader(program,shader(gl.VERTEX_SHADER,VERTEX));gl.attachShader(program,shader(gl.FRAGMENT_SHADER,FRAGMENT));gl.linkProgram(program)
 if(!gl.getProgramParameter(program,gl.LINK_STATUS)){disabled=true;return null}
 const buffer=gl.createBuffer(),vao=gl.createVertexArray()
 gl.bindVertexArray(vao);gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
 for(const [name,offset] of [['a_position',0],['a_texCoord',8]]){const l=gl.getAttribLocation(program,name);gl.enableVertexAttribArray(l);gl.vertexAttribPointer(l,2,gl.FLOAT,false,16,offset)}
 gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true)
 gl.useProgram(program);gl.uniform1i(gl.getUniformLocation(program,'u_texture'),0)
 // A lost context is dropped with its textures; the next tile makes a new one
 // (up to a few times).
 canvas.addEventListener('webglcontextlost',event=>{event.preventDefault();if(state?.canvas===canvas)state=null;if(++losses>=MAX_LOSSES)disabled=true})
 const uniform=name=>gl.getUniformLocation(program,name)
 state={canvas,gl,offscreen,program,buffer,vao,size:uniform('u_size'),rect:uniform('u_rect'),clip:uniform('u_clip'),inner:uniform('u_inner'),
  maxTexture:gl.getParameter(gl.MAX_TEXTURE_SIZE),textures:new Map(),textureBytes:0}
 return state
}

// The texture of a source image, uploaded once while it stays in the cache
// (least recently used out). An image element is uploaded again if its source
// changed; any image after forgetImage().
const imageVersion=image=>image.currentSrc||image.src||''
function textureOf(s,image,smooth){
 const {gl,textures}=s
 let entry=textures.get(image)
 if(entry&&entry.version!==imageVersion(image)){dropTexture(s,image);entry=null}
 if(entry){textures.delete(image);textures.set(image,entry);warpStats.reused++}
 else{
  const texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
  try{gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image)}catch(error){gl.deleteTexture(texture);throw error}
  entry={texture,version:imageVersion(image),mipmaps:false,bytes:image.width*image.height*4}
  textures.set(image,entry);s.textureBytes+=entry.bytes;warpStats.uploads++
 }
 gl.bindTexture(gl.TEXTURE_2D,entry.texture)
 // Smoothed: mipmaps, so an image finer than the tile is averaged when
 // scaled down (as the canvas warp's 'high' quality does). Else nearest.
 if(smooth&&!entry.mipmaps){gl.generateMipmap(gl.TEXTURE_2D);entry.mipmaps=true;s.textureBytes+=entry.bytes/3;entry.bytes*=4/3}
 gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,smooth?gl.LINEAR_MIPMAP_LINEAR:gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,smooth?gl.LINEAR:gl.NEAREST)
 return entry
}
function dropTexture(s,image){
 const entry=s.textures.get(image);if(!entry)return
 s.gl.deleteTexture(entry.texture);s.textureBytes-=entry.bytes;s.textures.delete(image)
}
function trimTextures(s,keep){
 for(const image of s.textures.keys()){if(s.textureBytes<=TEXTURE_BUDGET)break;if(!keep.has(image))dropTexture(s,image)}
}
/** Forgets an image's texture (its pixels changed: a source tile refreshed). */
export function forgetImage(image){if(state&&image)dropTexture(state,image);gpu?.forget(image)}

/**
 * OpenLayers' render() arguments (ol/reproj.js, 10.6.1); the tile as an
 * ImageBitmap (or a 2D canvas), or null to use OpenLayers' canvas warp.
 */
export function warpTile(...args){
 reason='';const canvas=warp(false,...args)
 warpStats[canvas?'webgl':'canvas']++
 if(!canvas)warpStats.reasons[reason||'other']=(warpStats.reasons[reason||'other']??0)+1
 return canvas
}
function warp(deferred,width,height,pixelRatio,sourceResolution,sourceExtent,targetResolution,targetExtent,triangulation,sources,gutter,renderEdges,interpolate){
 if(renderEdges||!sources.length){reason='options';return null}
 const smooth=interpolate!==false
 const triangles=triangulation.getTriangles()
 const w=Math.round(pixelRatio*width),h=Math.round(pixelRatio*height)
 if(!(w>0&&h>0))return null
 const s=setup();if(!s){reason='unavailable';return null}
 const {gl,canvas}=s
 if(gl.isContextLost()){state=null;reason='lost';return null}
 const images=sources.filter(src=>src.image&&src.image.width>0&&src.image.height>0)
 if(w>s.maxTexture||h>s.maxTexture||images.some(({image})=>image.width>s.maxTexture||image.height>s.maxTexture)){reason='size';return null}
 let t=performance.now()
 try{
  // Vertices: target pixels (rounded to pixel boundaries, as the canvas warp
  // does), and their position in the sources' common extent (computed here in
  // double precision: source coordinates are too large for the GPU's floats).
  const extent=createEmpty();for(const src of sources)extend(extent,src.extent)
  const left=targetExtent[0],top=targetExtent[3],x0=extent[0],y1=extent[3],sw=getWidth(extent),sh=getHeight(extent)
  const data=new Float32Array(triangles.length*12);let i=0
  for(const {source,target} of triangles)for(let k=0;k<3;k++){
   data[i++]=Math.round((target[k][0]-left)/targetResolution*pixelRatio);data[i++]=Math.round((top-target[k][1])/targetResolution*pixelRatio)
   data[i++]=(source[k][0]-x0)/sw;data[i++]=(y1-source[k][1])/sh
  }
  // Offscreen: the canvas is the tile (its whole drawing becomes the bitmap).
  if(s.offscreen){if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h}
  else{if(canvas.width<w)canvas.width=w;if(canvas.height<h)canvas.height=h}
  gl.useProgram(s.program);gl.bindVertexArray(s.vao);gl.activeTexture(gl.TEXTURE0)
  gl.bindBuffer(gl.ARRAY_BUFFER,s.buffer);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STREAM_DRAW)
  // The tile in the canvas's top-left corner (WebGL's y axis points up).
  gl.viewport(0,canvas.height-h,w,h);gl.uniform2f(s.size,w,h)
  gl.disable(gl.SCISSOR_TEST);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT)
  t=lap('prepare',t)
  const rect=e=>[(e[0]-x0)/sw,(y1-e[3])/sh,(e[2]-x0)/sw,(y1-e[1])/sh]
  let upload=0
  for(const {image,extent:e,clipExtent} of images){
   const u=performance.now();textureOf(s,image,smooth);upload+=performance.now()-u
   gl.uniform4f(s.rect,...rect(e))
   if(clipExtent)gl.uniform4f(s.clip,...rect(clipExtent));else gl.uniform4f(s.clip,-1e9,-1e9,1e9,1e9)
   gl.uniform4f(s.inner,gutter/image.width,gutter/image.height,1-2*gutter/image.width,1-2*gutter/image.height)
   gl.drawArrays(gl.TRIANGLES,0,triangles.length*3)
  }
  trimTextures(s,new Set(images.map(({image})=>image)))
  if(gl.isContextLost()){reason='lost';return null}
  warpStats.ms.upload+=upload;warpStats.ms.draw-=upload;t=lap('draw',t)
  if(s.offscreen&&deferred){
   // The draw is queued on the GPU; the manager takes the bitmap once a fence after it has passed.
   gl.flush();const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0)
   if(fence)return {fence,since:t}
  }
  if(s.offscreen){const bitmap=canvas.transferToImageBitmap();lap('copy',t);return bitmap}
  const output=createCanvasContext2D(w,h,canvasPool)
  output.drawImage(canvas,0,0,w,h,0,0,w,h);lap('copy',t)
  return output.canvas
 }catch(error){
  // E.g. a cross-origin image without CORS (WebGL refuses it; a 2D canvas
  // only becomes tainted): OpenLayers' canvas warp draws this tile.
  reason=error?.name||'error'
  return null
 }
}

/**
 * The warp manager: a queue that draws one tile at a time on the shared canvas
 * without making the main thread wait for the GPU. A tile is drawn, a fence is
 * placed after it, and the fence is polled every millisecond or so; once it has
 * passed, the bitmap is taken (no wait left) and the next tile is drawn. The
 * most urgent queued tile goes first (its demand(), tile-demand.js).
 *
 * warpTileAsync(args,{demand,cancelled}) is a promise of what warpTile()
 * returns (an ImageBitmap, or null: use OpenLayers' canvas warp), or CANCELLED
 * if cancelled() was true when the tile's turn came. It returns null itself
 * when the queue cannot be used (no OffscreenCanvas or WebGL2): the caller then
 * calls warpTile().
 */
export const CANCELLED=Symbol('cancelled')
/** Off: warpTileAsync() returns null and tiles warp at once (to compare; the benchmark's switch). */
export const warpQueue={enabled:true,gpu:true,ring:true,worker:true,dummy:false}
const queue=[]
let busy=false
const FENCE_LIMIT_MS=250
let fencesWork=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('fences')!=='0' // ?fences=0: as on iOS, where none signals
export const warpState=()=>({busy,waiting:queue.length})
warpStats.gpu=0;warpStats.gpuError='';warpStats.workerError='';warpStats.gpuWorker=false;warpStats.fenceTimeouts=0;warpStats.queued=0;warpStats.maxQueued=0;warpStats.ms.wait=0
export function warpTileAsync(args,{demand=()=>0,cancelled=()=>false}={}){
 if(!warpQueue.enabled)return null
 startGpu()
 const useGpu=!!gpu
 // Without WebGPU: queued too, with or without fences (see pump: no fence means a time-sliced drain).
 if(!useGpu){const s=setup();if(!s||!s.offscreen)return null}
 return new Promise(resolve=>{queue.push({args,demand,cancelled,resolve});warpStats.queued++;warpStats.maxQueued=Math.max(warpStats.maxQueued,queue.length);pump()})
}
const settle=(entry,canvas)=>{
 warpStats[canvas?'webgl':'canvas']++
 if(!canvas)warpStats.reasons[reason||'other']=(warpStats.reasons[reason||'other']??0)+1
 entry.resolve(canvas)
}
// WebGPU, when there is any: its GPU wait is a promise, so the manager needs no fence. Tiles
// asked for before it is ready use WebGL; if it fails, WebGL again.
let gpu=null,gpuStarted=false
function startGpu(){
 if(gpuStarted)return;gpuStarted=true
 const params=new URL(globalThis.location?.href??'http://localhost/').searchParams
 if(FORCE_CANVAS||params.get('gpu')==='0')return
 // In a worker if it can: WebGPU if asked for (warpQueue.gpu), else WebGL (waiting for the GPU there
 // costs the page nothing). No worker, or none with that API: WebGPU on the main thread, else the
 // WebGL below (a fence, or a budget per frame).
 const api=warpQueue.gpu?'gpu':'gl',worker=warpQueue.worker&&params.get('gpuworker')!=='0'
 const main=()=>api==='gpu'?createGpuWarp(warpStats.ms):null
 ;(worker?createGpuWorkerWarp(warpStats.ms,api).catch(error=>{warpStats.workerError=String(error?.message??error);return main()}):Promise.resolve(main()))
  .then(g=>{if(g){gpu=g;warpStats.gpuWorker=!!g.worker;warpStats.api=g.worker?g.api:'gpu'}},error=>{warpStats.gpuError=String(error?.message??error)})
}
// Tiles warped at once (no fence: iOS Safari never signals one) get a budget per frame, shared by
// every call (tiles come in one at a time, as their images load, so a budget per call limits
// nothing): SLICE_MS of warping in each 16 ms, the rest waits for the next animation frame. All of
// them in one frame made 100 ms of it (a tile's read back is about 3 ms there).
const SLICE_MS=6,WINDOW_MS=16
let windowStart=0,spent=0,tickPending=false
const later=cb=>typeof requestAnimationFrame==='function'?requestAnimationFrame(cb):setTimeout(cb,16)
function defer(){if(tickPending)return;tickPending=true;later(()=>{tickPending=false;windowStart=performance.now();spent=0;pump()})}
function pump(){
 if(tickPending)return
 while(!busy&&queue.length){
  const onGpu=!!gpu
  if(!onGpu){const now=performance.now();if(now-windowStart>=WINDOW_MS){windowStart=now;spent=0}if(spent>=SLICE_MS){defer();return}}
  let best=0;for(let i=1;i<queue.length;i++)if(queue[i].demand()<queue[best].demand())best=i
  const entry=queue.splice(best,1)[0]
  if(entry.cancelled()){entry.resolve(CANCELLED);continue}
  if(gpu){
   busy=true;const since=performance.now(),g=gpu;g.useRing=warpQueue.ring;g.dummy=warpQueue.dummy
   g.warp(...entry.args).then(bitmap=>{
    busy=false;warpStats.ms.wait+=performance.now()-since;reason=g.reason
    if(bitmap)warpStats.gpu++
    settle(entry,bitmap);pump()
   },error=>{busy=false;gpu=null;warpStats.gpuError=String(error?.message??error);queue.unshift(entry);pump()})
   return
  }
  reason='';const began=performance.now(),drawn=warp(fencesWork,...entry.args)
  {const d=performance.now()-began;spent+=d;const f=warpStats.frame??={ms:0,n:0,max:0};f.ms+=d;f.n++;f.max=Math.max(f.max,d)} // warpStats.frame: since the benchmark last reset it, once a frame
  if(!drawn||!drawn.fence){settle(entry,drawn);continue}
  busy=true;let polls=0
  const poll=()=>{
   const gl=state?.gl
   if(!gl||gl.isContextLost()){busy=false;reason='lost';settle(entry,null);pump();return}
   let status=gl.clientWaitSync(drawn.fence,0,0)
   // A fence that never reports (Safari on iOS never signals one on an offscreen canvas): take the
   // bitmap anyway, which waits for the GPU, and stop queueing: tiles warp at once from now on.
   if(status===gl.TIMEOUT_EXPIRED&&performance.now()-drawn.since>FENCE_LIMIT_MS){warpStats.fenceTimeouts++;fencesWork=false;status=gl.ALREADY_SIGNALED}
   if(status===gl.TIMEOUT_EXPIRED){if(++polls<4){channel.port2.postMessage(0);waiting=poll}else if(typeof requestAnimationFrame==='function')requestAnimationFrame(poll);else setTimeout(poll,1);return}
   gl.deleteSync(drawn.fence);const now=performance.now();warpStats.ms.wait+=now-drawn.since
   let bitmap=null
   if(status!==gl.WAIT_FAILED){bitmap=state.canvas.transferToImageBitmap()}else reason='fence'
   lap('copy',now);busy=false;settle(entry,bitmap);pump()
  }
  poll()
 }
}
// A message port wakes sooner than a timer (which waits at least 4 ms after a few rounds).
let waiting=null
const channel=typeof MessageChannel==='function'?new MessageChannel():{port1:{},port2:{postMessage(){setTimeout(()=>{const f=waiting;waiting=null;f?.()},0)}}}
channel.port1.onmessage=()=>{const f=waiting;waiting=null;f?.()}
