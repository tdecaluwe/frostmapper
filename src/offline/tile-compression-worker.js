import {createEncoder} from './avif/fmavif.js?v=offline-avif-v1'

let encoder,checkedDecoder=false
const wasm=new URL('./avif/tiny-cpp.wasm?v=offline-avif-v1',import.meta.url)
let canvas

// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
export async function run({blob,speed},ctx){
 let image,codec
 try{
  encoder??=createEncoder(wasm,{variant:'tiny-cpp'})
  codec=await ctx.wait(encoder)
 }catch{return {result:{unsupported:true}}}
 try{
  image=await ctx.wait(createImageBitmap(blob))
  if(image.width!==256||image.height!==256)return {result:{}}
  canvas??=new OffscreenCanvas(256,256).getContext('2d',{willReadFrequently:true})
  canvas.clearRect(0,0,256,256)
  canvas.drawImage(image,0,0)
  const {data}=canvas.getImageData(0,0,256,256)
  const encoded=await codec.encodeTile(data,{quality:70,speedTune:(100-speed)/99,
   greyMono:false,originalBytes:blob.size,keepRatio:50})
  if(!encoded||encoded.byteLength*2>=blob.size)return {result:{}}
  const compressed=new Blob([encoded],{type:'image/avif'})
  if(!checkedDecoder){
   try{(await ctx.wait(createImageBitmap(compressed))).close()}
   catch{return {result:{unsupported:true}}}
   checkedDecoder=true
  }
  return {result:{blob:compressed}}
 }finally{image?.close()}
}
