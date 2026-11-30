import {shadeSlope} from './slope.js?v=palette-v2'

import {elevation} from './elevation.js?v=planner-v1'

async function render({id,z,x,y}){
 try{
  const heights=await Promise.all([[x,y],[x-1,y],[x+1,y],[x,y-1],[x,y+1]].map(([tx,ty])=>elevation(z,tx,ty)))
  const pixels=shadeSlope(...heights,z,y),canvas=new OffscreenCanvas(256,256),ctx=canvas.getContext('2d')
  ctx.putImageData(new ImageData(pixels,256,256),0,0)
  self.postMessage({id,blob:await canvas.convertToBlob({type:'image/png'})})
 }catch(error){self.postMessage({id,error:error.message})}
}
// One active render bounds decoded working memory and concurrent terrain fetches.
let queue=Promise.resolve()
self.onmessage=({data})=>{queue=queue.then(()=>render(data))}
