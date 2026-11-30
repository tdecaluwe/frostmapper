import {elevation} from './elevation.js?v=planner-v1'
import {paintWinterSun, SUN_TILE_SIZE, winterSunTile} from './winter-sun.js?v=winter-sun-v1'

async function render({id,z,x,y}){
 try{
  const minutes=await winterSunTile(z,x,y,elevation)
  const samples=new OffscreenCanvas(SUN_TILE_SIZE,SUN_TILE_SIZE)
  samples.getContext('2d').putImageData(new ImageData(paintWinterSun(minutes),SUN_TILE_SIZE,SUN_TILE_SIZE),0,0)
  const canvas=new OffscreenCanvas(256,256),context=canvas.getContext('2d')
  context.imageSmoothingEnabled=false
  context.drawImage(samples,0,0,256,256)
  self.postMessage({id,blob:await canvas.convertToBlob({type:'image/png'})})
 }catch(error){self.postMessage({id,error:error.message})}
}

// Share the elevation cache and keep one tile's ray plan in memory at a time.
let queue=Promise.resolve()
self.onmessage=({data})=>{queue=queue.then(()=>render(data))}
