import {createEncoder} from './avif/aventi.js?v=aventi-v1'

let encoder,checkedDecoder=false
const wasm=new URL('./avif/aventi.wasm?v=aventi-v1',import.meta.url)
const DECIBELS=36
let canvas

// Hot swap (src/workers/hot-swap.js): a newer version of this module replaces
// it in running workers only with the same protocol. Raise it whenever the
// payload, the result, the requests or notifications to the page, or a
// storage format the page also reads or writes changes.
export const protocol=1
export async function run({blob,speed},ctx){
 let image,codec
 try{
  encoder??=createEncoder(wasm)
  codec=await ctx.wait(encoder)
 }catch{return {result:{unsupported:true}}}
 try{
  image=await ctx.wait(createImageBitmap(blob))
  if(image.width!==256||image.height!==256)return {result:{}}
  canvas??=new OffscreenCanvas(256,256).getContext('2d',{willReadFrequently:true})
  canvas.clearRect(0,0,256,256)
  canvas.drawImage(image,0,0)
  const {data}=canvas.getImageData(0,0,256,256)
  // The page's effort, 20 to 50, spans the encoder's speeds 1 down to 0.5.
  const encoded=codec.encodeTile(data,{decibels:DECIBELS,speed:1-(speed-20)/60})
  if(encoded.byteLength*2>=blob.size)return {result:{}}
  const compressed=new Blob([encoded],{type:'image/avif'})
  if(!checkedDecoder){
   try{(await ctx.wait(createImageBitmap(compressed))).close()}
   catch{return {result:{unsupported:true}}}
   checkedDecoder=true
  }
  return {result:{blob:compressed}}
 }finally{image?.close()}
}
