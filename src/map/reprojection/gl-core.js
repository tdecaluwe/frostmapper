// The WebGL counterpart of gpu-core.js: the same job in, the same picture out (an ImageBitmap),
// drawn with WebGL2 on an OffscreenCanvas (no mipmaps, as in gpu-core.js: an image finer than its tile is
// sampled bilinearly, not averaged; generating them cost a GPU pass per uploaded source). It has no imports
// and runs in the worker (gpu-worker.js), where waiting for the GPU (transferToImageBitmap)
// blocks only the worker: no fence, no slicing. See gpu-core.js for the job.
//
// The job is a list of passes drawn in order into one picture: {w,h,smooth,passes:[{data,images,mask}]}.
// A pass is one source zoom's triangles; the first overwrites, the others (with a mask: the layer's soft
// mask, built here from the plan's spans: warp-mask.js) are blended over what is drawn, as the page's
// compositing of separate layer canvases was.
import {rasterMask} from './warp-mask.js?v=warp-mask-v1'
const TEXTURE_BUDGET=64*1024*1024
const VERTEX=`#version 300 es
in vec2 a_position;in vec2 a_texCoord;uniform vec2 u_size;out vec2 v_texCoord;
void main(){v_texCoord=a_texCoord;gl_Position=vec4(a_position.x/u_size.x*2.0-1.0,1.0-a_position.y/u_size.y*2.0,0.0,1.0);}`
const FRAGMENT=`#version 300 es
precision highp float;in vec2 v_texCoord;uniform sampler2D u_texture;uniform sampler2D u_mask;uniform vec4 u_rect;uniform vec4 u_clip;uniform vec4 u_inner;uniform vec4 u_box;uniform vec2 u_size;uniform int u_masked;out vec4 color;
void main(){
 vec2 local=(v_texCoord-u_rect.xy)/(u_rect.zw-u_rect.xy);
 if(any(lessThan(local,vec2(0.0)))||any(greaterThanEqual(local,vec2(1.0)))||any(lessThan(v_texCoord,u_clip.xy))||any(greaterThan(v_texCoord,u_clip.zw)))discard;
 color=texture(u_texture,u_inner.xy+local*u_inner.zw);
 if(u_masked!=0){
  vec2 pixel=vec2(gl_FragCoord.x,u_size.y-gl_FragCoord.y);
  vec2 at=(pixel-u_box.xy)/(u_box.zw-u_box.xy);
  if(any(lessThan(at,vec2(0.0)))||any(greaterThan(at,vec2(1.0))))discard;
  color*=texture(u_mask,at).r;
 }
}`

export async function createGlCore(ms){
 if(typeof OffscreenCanvas!=='function'||!('transferToImageBitmap' in OffscreenCanvas.prototype))throw new Error('no OffscreenCanvas')
 const canvas=new OffscreenCanvas(1,1)
 const gl=canvas.getContext('webgl2',{alpha:true,premultipliedAlpha:true,antialias:false,depth:false,stencil:false})
 if(!gl)throw new Error('no WebGL2')
 const core={reason:'',error:null,draw,forget,takeEvicted,get dead(){return dead}}
 let dead=false
 canvas.addEventListener('webglcontextlost',event=>{event.preventDefault();dead=true;core.error='context lost'})
 const shader=(type,source)=>{const s=gl.createShader(type);gl.shaderSource(s,source);gl.compileShader(s);if(!gl.getShaderParameter(s,gl.COMPILE_STATUS))throw new Error('shader: '+gl.getShaderInfoLog(s));return s}
 const program=gl.createProgram()
 gl.attachShader(program,shader(gl.VERTEX_SHADER,VERTEX));gl.attachShader(program,shader(gl.FRAGMENT_SHADER,FRAGMENT));gl.linkProgram(program)
 if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw new Error('link: '+gl.getProgramInfoLog(program))
 const buffer=gl.createBuffer(),vao=gl.createVertexArray()
 gl.bindVertexArray(vao);gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
 for(const [name,offset] of [['a_position',0],['a_texCoord',8]]){const l=gl.getAttribLocation(program,name);gl.enableVertexAttribArray(l);gl.vertexAttribPointer(l,2,gl.FLOAT,false,16,offset)}
 gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true)
 gl.useProgram(program);gl.uniform1i(gl.getUniformLocation(program,'u_texture'),0)
 const u={size:gl.getUniformLocation(program,'u_size'),rect:gl.getUniformLocation(program,'u_rect'),clip:gl.getUniformLocation(program,'u_clip'),inner:gl.getUniformLocation(program,'u_inner'),box:gl.getUniformLocation(program,'u_box'),masked:gl.getUniformLocation(program,'u_masked')}
 gl.uniform1i(gl.getUniformLocation(program,'u_mask'),1)
 const maxTexture=gl.getParameter(gl.MAX_TEXTURE_SIZE)
 const textures=new Map();let textureBytes=0,evicted=[]

 function textureOf({key,version,width,height,image},smooth){
  let entry=textures.get(key)
  if(entry&&entry.version!==version){drop(key);entry=null}
  if(entry){textures.delete(key);textures.set(key,entry)}
  else{
   if(!image)return null
   const texture=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,texture)
   gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
   gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image)
   const error=gl.getError();if(error!==gl.NO_ERROR){gl.deleteTexture(texture);throw new Error('texture: '+error)}
   entry={texture,version,bytes:width*height*4};ms.nUpload=(ms.nUpload??0)+1;ms.mbUpload=(ms.mbUpload??0)+entry.bytes/1048576
   textures.set(key,entry);textureBytes+=entry.bytes
  }
  gl.bindTexture(gl.TEXTURE_2D,entry.texture)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,smooth?gl.LINEAR:gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,smooth?gl.LINEAR:gl.NEAREST)
  return entry
 }
 function drop(key){const entry=textures.get(key);if(!entry)return;gl.deleteTexture(entry.texture);textureBytes-=entry.bytes;textures.delete(key)}
 function forget(key){drop(key)}
 function takeEvicted(){const list=evicted;evicted=[];return list}

 // A pass's mask as a half-size R8 texture, linearly filtered (deleted after the job).
 function maskTexture(mask){
  const {width,height,data}=rasterMask(mask)
  const texture=gl.createTexture();gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,texture)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR)
  gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);gl.texImage2D(gl.TEXTURE_2D,0,gl.R8,width,height,0,gl.RED,gl.UNSIGNED_BYTE,data);gl.pixelStorei(gl.UNPACK_ALIGNMENT,4)
  gl.activeTexture(gl.TEXTURE0)
  return texture
 }

 async function draw({w,h,smooth,passes,diag}){
  if(dead||gl.isContextLost())throw new Error(core.error||'context lost')
  core.reason='';let t=performance.now()
  const lap=name=>{const now=performance.now();ms[name]=(ms[name]??0)+now-t;t=now}
  const images=passes.flatMap(pass=>pass.images)
  if(!(w>0&&h>0)||w>maxTexture||h>maxTexture||images.some(({width,height})=>width>maxTexture||height>maxTexture)){core.reason='size';return null}
  if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h
  gl.viewport(0,0,w,h);gl.disable(gl.SCISSOR_TEST);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT)
  gl.useProgram(program);gl.bindVertexArray(vao);gl.activeTexture(gl.TEXTURE0)
  const entries=new Map(),missing=[]
  for(const image of images){const entry=textureOf(image,smooth);if(entry)entries.set(image.key,entry);else missing.push(image.key)}
  if(missing.length)return {missing}
  const masks=[]
  try{
   for(const pass of passes)masks.push(pass.mask?maskTexture(pass.mask):null)
   lap('upload')
   gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.uniform2f(u.size,w,h)
   passes.forEach((pass,n)=>{
    const masked=masks[n]!==null
    // The base pass overwrites; a masked one is laid over it (premultiplied alpha).
    if(masked){gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA);const {x,y,width,height}=pass.mask.box;gl.uniform4f(u.box,x,y,x+width,y+height);gl.activeTexture(gl.TEXTURE1);gl.bindTexture(gl.TEXTURE_2D,masks[n]);gl.activeTexture(gl.TEXTURE0)}
    else gl.disable(gl.BLEND)
    gl.uniform1i(u.masked,masked?1:0)
    gl.bufferData(gl.ARRAY_BUFFER,pass.data,gl.STREAM_DRAW)
    for(const {key,uniform} of pass.images){
     gl.bindTexture(gl.TEXTURE_2D,entries.get(key).texture)
     gl.uniform4f(u.rect,uniform[4],uniform[5],uniform[6],uniform[7]);gl.uniform4f(u.clip,uniform[8],uniform[9],uniform[10],uniform[11]);gl.uniform4f(u.inner,uniform[12],uniform[13],uniform[14],uniform[15])
     if(diag!=='nodraw')gl.drawArrays(gl.TRIANGLES,0,pass.data.length/4)
    }
   })
  }finally{for(const texture of masks)if(texture)gl.deleteTexture(texture);gl.disable(gl.BLEND)}
  // Least recently used textures out (not those this tile draws).
  const keep=new Set(images.map(({key})=>key))
  for(const key of textures.keys()){if(textureBytes<=TEXTURE_BUDGET)break;if(!keep.has(key)){drop(key);evicted.push(key);ms.nEvict=(ms.nEvict??0)+1}}
  if(gl.isContextLost()){dead=true;throw new Error('context lost')}
  lap('draw')
  const bitmap=canvas.transferToImageBitmap();lap('copy')  // waits for the GPU: in the worker
  return bitmap
 }
 return core
}
