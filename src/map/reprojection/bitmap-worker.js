// Turns a tile's pixels (RGBA, straight alpha) into an ImageBitmap off the main thread: the
// browser's snapshot in createImageBitmap(ImageData) costs about 12 ms a tile on an iPhone.
// The bitmap is transferred back, not copied. Used by webgpu-warp.js.
onmessage=async({data:{id,pixels,w,h}})=>{
 try{
  const bitmap=await createImageBitmap(new ImageData(new Uint8ClampedArray(pixels),w,h),{premultiplyAlpha:'premultiply'})
  postMessage({id,bitmap},[bitmap])
 }catch(error){postMessage({id,error:String(error?.message??error)})}
}
