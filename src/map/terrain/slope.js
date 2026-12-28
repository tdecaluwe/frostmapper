import {drain,smoothingMargin,smoothingSteps} from './smoothing.js?v=route-normal-rolling64default-v1'
// HSV: blue-green (165°) to purple (285°), decreasing hue via green/yellow/red.
export const SLOPE_BANDS=Array.from({length:7},(_,i)=>{
 const hue=(165-i*40+360)%360,saturation=.9,value=.9,c=value*saturation
 const h=hue/60,x=c*(1-Math.abs(h%2-1)),m=value-c
 const rgb=h<1?[c,x,0]:h<2?[x,c,0]:h<3?[0,c,x]:h<4?[0,x,c]:h<5?[x,0,c]:[c,0,x]
 return {minimum:15+i*5,label:i===6?'45°+':`${15+i*5}–${20+i*5}°`,color:rgb.map(v=>Math.round((v+m)*255))}
})
export function slopeBand(degrees){return degrees<15?-1:Math.min(6,Math.floor((degrees-15)/5))}
export function terrariumElevation(r,g,b){return r*256+g+b/256-32768}
const EARTH_RADIUS=6378137
export function groundSpacing(z,row){
 const world=2*Math.PI*EARTH_RADIUS,pixelResolution=world/(256*2**z)
 const mercatorY=world/2-(row+.5)*pixelResolution
 return pixelResolution/Math.cosh(mercatorY/EARTH_RADIUS)
}
export function slopeDegrees(left,right,up,down,spacing){
 return Math.atan(Math.hypot(right-left,down-up)/(2*spacing))*180/Math.PI
}
// Elevation tile with a halo of `halo` pixels from its eight neighbours
// ([nw,n,ne,w,centre,e,sw,s,se], row-major), as one (256+2·halo)² grid, so
// adjacent tiles calculate the same derivatives and smoothing near the edges.
// A missing neighbour (null) repeats the centre tile's nearest edge pixels.
export function padHeights(tiles,halo=SLOPE_HALO){
 if(tiles.length!==9||!tiles[4]||halo<0||halo>256)throw Error('padHeights: nine tiles (the centre present) and a halo of at most 256')
 const size=256+2*halo,out=new Float32Array(size*size),centre=tiles[4]
 const clamp=v=>v<0?0:v>255?255:v
 for(let y=0;y<size;y++){
  const sy=y-halo,ty=sy<0?0:sy<256?1:2,row=(sy+256)%256*256,o=y*size
  for(let tx=0;tx<3;tx++){
   const from=tx?tx===1?0:0:256-halo,to=tx===1?256:tx?halo:256,at=o+(tx?tx===1?halo:halo+256:0)
   if(to<=from)continue
   const tile=tiles[ty*3+tx]
   if(tile)out.set(tile.subarray(row+from,row+to),at)
   else{const cy=clamp(sy)*256;for(let i=from;i<to;i++)out[at+i-from]=centre[cy+clamp(i+(tx-1)*256)]}
  }
 }
 return out
}
// Halo for feature-preserving smoothing (smoothing.js) and the Horn
// gradient of the smoothed heights.
export const SLOPE_HALO=smoothingMargin()+1
const rowSpacing=(z,tileY,size,halo)=>Float32Array.from({length:size},(_,y)=>groundSpacing(z,tileY*256+y-halo))
/** Smoothed heights and slope (tangent, rise over run) of a 256×256
 * elevation tile row `tileY` at zoom z, from padHeights(…, SLOPE_HALO). */
export const slopeField=(padded,z,tileY)=>drain(slopeFieldSteps(padded,z,tileY))
/** slopeField in synchronous chunks (smoothingSteps); returns {heights, grades}. */
export function* slopeFieldSteps(padded,z,tileY){
 const halo=SLOPE_HALO,n=256+2*halo,spacing=rowSpacing(z,tileY,n,halo)
 const smoothed=yield* smoothingSteps(padded,n,spacing),heights=new Float32Array(65536),grades=new Float32Array(65536)
 for(let y=0;y<256;y++){
  const scale=1/(8*spacing[y+halo])
  for(let x=0;x<256;x++){
   const c=(y+halo)*n+x+halo,i=y*256+x
   const a=smoothed[c-n-1],b=smoothed[c-n],d=smoothed[c-n+1],l=smoothed[c-1],r=smoothed[c+1],e=smoothed[c+n-1],f=smoothed[c+n],g=smoothed[c+n+1]
   heights[i]=smoothed[c]
   grades[i]=Math.hypot((d+2*r+g)-(a+2*l+e),(e+2*f+g)-(a+2*b+d))*scale
  }
 }
 return {heights,grades}
}
export function bandColors(grades){
 const output=new Uint8ClampedArray(grades.length*4)
 for(let i=0;i<grades.length;i++){
  const grade=grades[i];if(!(grade>=0))continue
  const band=slopeBand(Math.atan(grade)*180/Math.PI)
  if(band<0)continue
  output.set(SLOPE_BANDS[band].color,i*4);output[i*4+3]=255
 }
 return output
}
// Band colours (RGBA) of an elevation tile from padHeights(…, SLOPE_HALO).
export function shadeSlope(padded,z,tileY){return bandColors(slopeField(padded,z,tileY).grades)}
