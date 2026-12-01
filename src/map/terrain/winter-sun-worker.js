import {createElevationLoader} from './elevation.js?v=terrain-merge-v1'
import {paintWinterSun, SUN_TILE_SIZE, winterSunTile} from './winter-sun.js?v=seasonal-sun-v1'

const elevation=createElevationLoader({cacheSize:64,maxConcurrent:8})

async function render({id,z,x,y}){
 try{
  const values=await winterSunTile(z,x,y,elevation)
  const samples=new OffscreenCanvas(SUN_TILE_SIZE,SUN_TILE_SIZE)
  samples.getContext('2d').putImageData(new ImageData(paintWinterSun(values),SUN_TILE_SIZE,SUN_TILE_SIZE),0,0)
  const canvas=new OffscreenCanvas(256,256),context=canvas.getContext('2d')
  context.imageSmoothingEnabled=false
  context.drawImage(samples,0,0,256,256)
  self.postMessage({id,blob:await canvas.convertToBlob({type:'image/png'})})
 }catch(error){self.postMessage({id,error:error.message})}
}

// Overlap terrain I/O while bounding the number of ray plans in memory.
const MAX_ACTIVE_JOBS=2
const jobs=[]
let activeJobs=0
function startJobs(){
 while(activeJobs<MAX_ACTIVE_JOBS&&jobs.length){
  activeJobs++
  render(jobs.shift()).finally(()=>{
   activeJobs--
   startJobs()
  })
 }
}
self.onmessage=({data})=>{jobs.push(data);startJobs()}
