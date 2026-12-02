import {createCanvasContext2D,releaseCanvas} from 'ol/dom.js'
import {canvasPool} from 'ol/reproj.js'
import {createEmpty,extend,getHeight,getWidth} from 'ol/extent.js'

// Draws a reprojected tile with WebGL: the same inputs as OpenLayers' canvas
// warp (ol/reproj.js render(): source images, the triangulation computed on
// the CPU, resolutions and extents), the same stitch, but all triangles in one
// draw call. The canvas warp clips and draws once per triangle, and Safari
// pays for each at the next frame: on an iPhone a 768² tile cost 13 ms with 2
// triangles and 33 ms with 288, against under 4 ms here at any count. No
// projection maths runs on the GPU: positions are the triangulation's.
//
// One WebGL2 context serves every tile (iOS allows few contexts). Its result
// becomes the tile image as an ImageBitmap (an OffscreenCanvas hands over its
// drawing without a copy); without OffscreenCanvas it is copied into a 2D
// canvas from OpenLayers' pool, which waits for the GPU. Returns null when it cannot draw (no WebGL2, a lost context, a
// stitch larger than a texture, debug edges): the caller
// then uses OpenLayers' canvas warp. ?warp=canvas always uses it (to compare).
// A cross-origin image without CORS cannot be uploaded, so tiles of such
// sources use the canvas warp too.
//
// Pictures agree except along triangle edges: the canvas warp clips each
// triangle with antialiasing and adds the overlaps ('lighter'); here each
// pixel belongs to exactly one triangle.
const FORCE_CANVAS=new URL(globalThis.location?.href??'http://localhost/').searchParams.get('warp')==='canvas'
const MAX_LOSSES=3
let state=null,losses=0,disabled=FORCE_CANVAS
/** Tiles drawn here and handed back to the canvas warp (for the benchmark). */
export const warpStats={webgl:0,canvas:0,reasons:{},ms:{stitch:0,upload:0,draw:0,copy:0}}
const lap=(name,since)=>{const now=performance.now();warpStats.ms[name]+=now-since;return now}
let reason=''

const VERTEX=`#version 300 es
in vec2 a_position;in vec2 a_texCoord;uniform vec2 u_size;out vec2 v_texCoord;
void main(){v_texCoord=a_texCoord;gl_Position=vec4(a_position.x/u_size.x*2.0-1.0,1.0-a_position.y/u_size.y*2.0,0.0,1.0);}`
const FRAGMENT=`#version 300 es
precision highp float;in vec2 v_texCoord;uniform sampler2D u_texture;out vec4 color;
// Outside the stitched images: transparent, as the canvas warp leaves it.
void main(){color=any(lessThan(v_texCoord,vec2(0.0)))||any(greaterThan(v_texCoord,vec2(1.0)))?vec4(0.0):texture(u_texture,v_texCoord);}`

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
 const buffer=gl.createBuffer(),texture=gl.createTexture(),vao=gl.createVertexArray()
 gl.bindVertexArray(vao);gl.bindBuffer(gl.ARRAY_BUFFER,buffer)
 for(const [name,offset] of [['a_position',0],['a_texCoord',8]]){const l=gl.getAttribLocation(program,name);gl.enableVertexAttribArray(l);gl.vertexAttribPointer(l,2,gl.FLOAT,false,16,offset)}
 gl.bindTexture(gl.TEXTURE_2D,texture)
 gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE)
 gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,true)
 gl.useProgram(program);gl.uniform1i(gl.getUniformLocation(program,'u_texture'),0)
 // A lost context is dropped; the next tile makes a new one (up to a few times).
 canvas.addEventListener('webglcontextlost',event=>{event.preventDefault();if(state?.canvas===canvas)state=null;if(++losses>=MAX_LOSSES)disabled=true})
 state={canvas,gl,offscreen,program,buffer,texture,vao,size:gl.getUniformLocation(program,'u_size'),maxTexture:gl.getParameter(gl.MAX_TEXTURE_SIZE)}
 return state
}

// The source images as one image from the top left of `extent`, `scale`
// pixels per source unit (OpenLayers' stitch: its canvas is rounded to whole
// pixels, the images are not), or the single image itself.
// Unsmoothed (interpolate false, e.g. classified data) as OpenLayers does
// it: no smoothing and images on whole pixels.
function stitch(sources,gutter,pixelRatio,sourceResolution,smooth){
 const extent=createEmpty();for(const src of sources)extend(extent,src.extent)
 if(sources.length===1&&!gutter&&!sources[0].clipExtent){const image=sources[0].image;return {extent,image,context:null,scaleX:image.width/getWidth(extent),scaleY:image.height/getHeight(extent)}}
 const scale=pixelRatio/sourceResolution
 const context=createCanvasContext2D(Math.round(getWidth(extent)*scale),Math.round(getHeight(extent)*scale),canvasPool)
 if(smooth)context.imageSmoothingQuality='high';else context.imageSmoothingEnabled=false
 const snap=(start,size)=>smooth?[start,size]:[Math.round(start),Math.round(start+size)-Math.round(start)]
 for(const src of sources){
  const image=src.image;if(!(image.width>0&&image.height>0))continue
  if(src.clipExtent){
   context.save();context.beginPath()
   context.rect((src.clipExtent[0]-extent[0])*scale,(extent[3]-src.clipExtent[3])*scale,getWidth(src.clipExtent)*scale,getHeight(src.clipExtent)*scale);context.clip()
  }
  const [x,width]=snap((src.extent[0]-extent[0])*scale,getWidth(src.extent)*scale),[y,height]=snap((extent[3]-src.extent[3])*scale,getHeight(src.extent)*scale)
  context.drawImage(image,gutter,gutter,image.width-2*gutter,image.height-2*gutter,x,y,width,height)
  if(src.clipExtent)context.restore()
 }
 return {extent,image:context.canvas,context,scaleX:scale,scaleY:scale}
}

/**
 * OpenLayers' render() arguments (ol/reproj.js, 10.6.1); the tile as an
 * ImageBitmap (or a 2D canvas), or null to use OpenLayers' canvas warp.
 */
export function warpTile(...args){
 reason='';const canvas=warp(...args)
 warpStats[canvas?'webgl':'canvas']++
 if(!canvas)warpStats.reasons[reason||'other']=(warpStats.reasons[reason||'other']??0)+1
 return canvas
}
function warp(width,height,pixelRatio,sourceResolution,sourceExtent,targetResolution,targetExtent,triangulation,sources,gutter,renderEdges,interpolate){
 if(renderEdges||!sources.length){reason='options';return null}
 const smooth=interpolate!==false
 const triangles=triangulation.getTriangles()
 const w=Math.round(pixelRatio*width),h=Math.round(pixelRatio*height)
 if(!(w>0&&h>0))return null
 const gl3=setup();if(!gl3){reason='unavailable';return null}
 const {gl,canvas}=gl3
 if(gl.isContextLost()){state=null;reason='lost';return null}
 let t=performance.now()
 const {extent,image,context,scaleX,scaleY}=stitch(sources,gutter,pixelRatio,sourceResolution,smooth)
 try{
  if(!(image.width>0&&image.height>0)||image.width>gl3.maxTexture||image.height>gl3.maxTexture||w>gl3.maxTexture||h>gl3.maxTexture){reason='size';return null}
  t=lap('stitch',t)
  // Vertices: target pixels (rounded to pixel boundaries, as the canvas warp
  // does), and where they sample the stitched image.
  const left=targetExtent[0],top=targetExtent[3],x0=extent[0],y1=extent[3],sw=image.width/scaleX,sh=image.height/scaleY
  const data=new Float32Array(triangles.length*12);let i=0
  for(const {source,target} of triangles)for(let k=0;k<3;k++){
   data[i++]=Math.round((target[k][0]-left)/targetResolution*pixelRatio);data[i++]=Math.round((top-target[k][1])/targetResolution*pixelRatio)
   data[i++]=(source[k][0]-x0)/sw;data[i++]=(y1-source[k][1])/sh
  }
  // Offscreen: the canvas is the tile (its whole drawing becomes the bitmap).
  if(gl3.offscreen){if(canvas.width!==w)canvas.width=w;if(canvas.height!==h)canvas.height=h}
  else{if(canvas.width<w)canvas.width=w;if(canvas.height<h)canvas.height=h}
  gl.useProgram(gl3.program);gl.bindVertexArray(gl3.vao)
  gl.activeTexture(gl.TEXTURE0);gl.bindTexture(gl.TEXTURE_2D,gl3.texture)
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,image)
  // Smoothed: mipmaps, so a stitch finer than the tile is averaged when
  // scaled down (as the canvas warp's 'high' quality does). Else nearest.
  if(smooth)gl.generateMipmap(gl.TEXTURE_2D)
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,smooth?gl.LINEAR_MIPMAP_LINEAR:gl.NEAREST);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,smooth?gl.LINEAR:gl.NEAREST)
  t=lap('upload',t)
  gl.bindBuffer(gl.ARRAY_BUFFER,gl3.buffer);gl.bufferData(gl.ARRAY_BUFFER,data,gl.STREAM_DRAW)
  // The tile in the canvas's top-left corner (WebGL's y axis points up).
  gl.viewport(0,canvas.height-h,w,h);gl.uniform2f(gl3.size,w,h)
  gl.disable(gl.SCISSOR_TEST);gl.clearColor(0,0,0,0);gl.clear(gl.COLOR_BUFFER_BIT)
  gl.drawArrays(gl.TRIANGLES,0,triangles.length*3)
  if(gl.isContextLost()){reason='lost';return null}
  t=lap('draw',t)
  if(gl3.offscreen){const bitmap=canvas.transferToImageBitmap();lap('copy',t);return bitmap}
  const output=createCanvasContext2D(w,h,canvasPool)
  output.drawImage(canvas,0,0,w,h,0,0,w,h);lap('copy',t)
  return output.canvas
 }catch(error){
  reason=error?.name||'error'
  // E.g. a cross-origin image without CORS (WebGL refuses it; a 2D canvas
  // only becomes tainted): OpenLayers' canvas warp draws this tile.
  return null
 }finally{
  if(context){releaseCanvas(context);canvasPool.push(context.canvas)}
 }
}
