// Sample the mask at two pixels per data pixel to keep the diagonal visible
// inside an enlarged native cell. The phase is shared across adjacent tiles.
export const BAND_SCALE=2
const PERIOD=6*BAND_SCALE
export function applySnowOpacityBands(pixels,size,x,y){
 const bands=pixels.bands
 if(!bands)return pixels
 const width=size*BAND_SCALE,result=new Uint8ClampedArray(width*width*4)
 const phase=(((x+y)*width)%PERIOD+PERIOD)%PERIOD
 for(let row=0;row<width;row++){
  const sourceRow=Math.floor(row/BAND_SCALE)*size
  for(let col=0;col<width;col++){
   const i=sourceRow+Math.floor(col/BAND_SCALE),out=(row*width+col)*4,src=i*4
   const thirds=bands[i*2],dim=thirds&&(col+row+phase)%PERIOD>=thirds*PERIOD/3
   result[out]=pixels[src];result[out+1]=pixels[src+1];result[out+2]=pixels[src+2]
   result[out+3]=dim?bands[i*2+1]:pixels[src+3]
  }
 }
 return result
}
