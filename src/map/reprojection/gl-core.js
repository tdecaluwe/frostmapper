// The WebGL counterpart of gpu-core.js: the same job in, the same picture out (an ImageBitmap),
// drawn with WebGL2 on an OffscreenCanvas (webgl-warp.js's shader and mipmaps). It has no imports
// and runs in the worker (gpu-worker.js), where waiting for the GPU (transferToImageBitmap)
// blocks only the worker: no fence, no slicing. See gpu-core.js for the job.
const TEXTURE_BUDGET=64*1024*1024
const VERTEX=`#version 300 es
in vec2 a_position;in vec2 a_texCoord;uniform vec2 u_size;out vec2 v_texCoord;
void main(){v_texCoord=a_texCoord;gl_Position=vec4(a_position.x/u_size.x*2.0-1.0,1.0-a_position.y/u_size.y*2.0,0.0,1.0);}`
const FRAGMENT=`#version 300 es
precision highp float;in vec2 v_texCoord;uniform sampler2D u_texture;uniform vec4 u_rect;uniform vec4 u_clip;uniform vec4 u_inner;out vec4 color;
void main(){
 vec2 local=(v_texCoord-u_rect.xy)/(u_rect.zw-u_rect.xy);
 if(any(lessThan(local,vec2(0.0)))||any(greaterThanEqual(local,vec2(1.0)))||any(lessThan(v_texCoord,u_clip.xy))||any(greaterThan(v_texCoord,u_clip.zw)))discard;
 color=texture(u_texture,u_inner.xy+local*u_inner.zw);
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
 const u={size:gl.getUniformLocation(program,'u_size'),rect:gl.getUniformLocation(program,'u_rect'),clip:gl.getUniformLocation(program,'u_clip'),inner:gl.getUniformLocation(program,'u_inner')}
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
   entry={texture,version,mipmaps:false,bytes:width*height*4}
   textures.set(key,entry);textureBytes+=entry.bytes
  }
  gl.bindTexture(gl.TEXTURE_2D,entry.texture)
  // Smoothed: mipmaps, so an image finer than the tile is averaged when scaled down. Else nearest.
  if(smooth&&!entry.mipmaps){gl.generateMipmap(gl.TEXTURE_2D);entry.mipmaps=true;textureBytes+=entry.bytes/3;entry.bytes*=4/3}
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,smooth?gl.LINEAR_MIPMAP_LINEAR:gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,smooth?gl.LINEAR:gl.NEAREST)
  return entry
 }
 function drop(key){const entry=textures.get(key);if(!entry)return;gl.deleteTexture(entry.texture);textureBytes-=entry.bytes;textures.delete(key)}
 function forget(key){drop(key)}
 function takeEvicted(){const list=evicted;evicted=[];return list}

 async function draw({w,h,data,smooth,images,mode}){
  if(dead||gl.isContextLost())throw new Error(core.error||'context lost')
  core.reason='';let t=performance.now()
  const lap=name=>{const now=performance.now();ms[name]=(ms[name]??0)+now-t;t=now}
  if(!(w>0&&h>0)||w>maxTexture||h>maxTexture||images.some(({width,height})=>width>maxTexture||height>maxTexture)){core.reason='size';return null}
  if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h
  gl.viewport(0,0,w,h);gl.disable(gl.SCISSOR_TEST);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT)
  if(mode==='dummy'){const bitmap=canvas.transferToImageBitmap();lap('copy');return bitmap} // a test: no drawing
  gl.useProgram(program);gl.bindVertexArray(vao);gl.activeTexture(gl.TEXTURE0)
  const entries=[],missing=[]
  for(const image of images){const entry=textureOf(image,smooth);if(entry)entries.push(entry);else missing.push(image.key)}
  if(missing.length)return {missing}
  lap('upload')
  gl.bindBuffer(gl.ARRAY_BUFFER,buffer);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STREAM_DRAW);gl.uniform2f(u.size,w,h)
  images.forEach(({key,uniform},n)=>{
   gl.bindTexture(gl.TEXTURE_2D,entries[n].texture)
   gl.uniform4f(u.rect,uniform[4],uniform[5],uniform[6],uniform[7]);gl.uniform4f(u.clip,uniform[8],uniform[9],uniform[10],uniform[11]);gl.uniform4f(u.inner,uniform[12],uniform[13],uniform[14],uniform[15])
   gl.drawArrays(gl.TRIANGLES,0,data.length/4)
  })
  // Least recently used textures out (not those this tile draws).
  const keep=new Set(images.map(({key})=>key))
  for(const key of textures.keys()){if(textureBytes<=TEXTURE_BUDGET)break;if(!keep.has(key)){drop(key);evicted.push(key)}}
  if(gl.isContextLost()){dead=true;throw new Error('context lost')}
  lap('draw')
  const bitmap=canvas.transferToImageBitmap();lap('copy')  // waits for the GPU: in the worker
  return bitmap
 }
 return core
}
