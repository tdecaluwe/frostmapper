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
export function padHeights(tiles,halo=1){
 if(tiles.length!==9||halo<0||halo>256)throw Error('padHeights: nine tiles and a halo of at most 256')
 const size=256+2*halo,out=new Float32Array(size*size)
 for(let y=0;y<size;y++){
  const sy=y-halo,ty=sy<0?0:sy<256?1:2,row=(sy+256)%256*256,o=y*size
  const [west,centre,east]=[tiles[ty*3],tiles[ty*3+1],tiles[ty*3+2]]
  if(halo)out.set(west.subarray(row+256-halo,row+256),o)
  out.set(centre.subarray(row,row+256),o+halo)
  if(halo)out.set(east.subarray(row,row+halo),o+halo+256)
 }
 return out
}
export const SLOPE_HALO=1
// `heights`: padHeights(…, SLOPE_HALO) of elevation tile row `tileY` at zoom z.
export function shadeSlope(heights,z,tileY){
 const output=new Uint8ClampedArray(256*256*4),stride=256+2*SLOPE_HALO
 for(let y=0;y<256;y++){
  const spacing=groundSpacing(z,tileY*256+y)
  for(let x=0;x<256;x++){
   const i=y*256+x,c=(y+SLOPE_HALO)*stride+x+SLOPE_HALO
   const left=heights[c-1],right=heights[c+1],up=heights[c-stride],down=heights[c+stride]
   if(![left,right,up,down].every(Number.isFinite))continue
   const band=slopeBand(slopeDegrees(left,right,up,down,spacing))
   if(band<0)continue
   output.set(SLOPE_BANDS[band].color,i*4);output[i*4+3]=255
  }
 }
 return output
}
