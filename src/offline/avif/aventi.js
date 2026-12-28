// Loader for aventi.wasm, the AVIF encoder of github.com/tdecaluwe/aventi
// (build 099e66d7), for 256×256 map tiles.
//
//   const encoder = await createEncoder(wasm)
//   const avif = encoder.encodeTile(imageData.data, {decibels: 36, speed: 0.75})
//
// decibels is the PSNR to come close to: a few blocks of the tile tell the
// price of a bit that gives it. speed runs from 1 (quickest) to -1. Alpha is
// kept exactly.
const SIDE=256,ALPHA_LOSSLESS=2

export async function createEncoder(url){
 const response=await fetch(url)
 if(!response.ok)throw new Error(`aventi: WASM request failed (HTTP ${response.status})`)
 const module=await WebAssembly.compile(await response.arrayBuffer())
 let exports=new WebAssembly.Instance(module).exports
 return {
  encodeTile(rgba,{decibels,speed}){
   if(rgba.byteLength!==SIDE*SIDE*4)throw new Error('aventi: expected a 256×256 RGBA tile')
   const x=exports
   try{
    const input=x.fm_alloc(rgba.byteLength)
    if(!input)throw new Error('aventi: pixel buffer allocation failed')
    new Uint8Array(x.memory.buffer,input,rgba.byteLength).set(rgba)
    x.fm_grey_mono(0)
    x.fm_effort(speed,0)
    x.fm_aim(input,SIDE,SIDE,1)
    const price=x.fm_price(decibels,speed)
    const size=x.fm_encode_db(input,SIDE,SIDE,price,price,ALPHA_LOSSLESS,speed)
    if(size<=0)throw new Error('aventi: encode failed')
    const file=new Uint8Array(x.memory.buffer,x.fm_result(),size).slice()
    x.fm_release()
    return file
   }catch(error){
    exports=new WebAssembly.Instance(module).exports // a trap leaves the instance unusable
    throw error
   }
  }
 }
}
