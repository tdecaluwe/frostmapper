import {bandSpans} from './band-mask.js?v=band-reprojection-v1'

// Plans tile band masks synchronously, on demand, while a tile is built, from
// the distortion spline (band-mask.js), so a tile is always built from its
// final mask. Masks are cached (LRU) by key. A tile with no valued pixel has
// no mask (null): the caller reprojects it as a whole.
export class BandPlanner {
 constructor({cacheSize=8192}={}){this.cache=new Map();this.cacheSize=cacheSize}
 /** Packed spans [x,y,width,band,…] of a tile, or null; `key` names the spline and the tile. */
 plan(spline,key,{extent,width,height,steps}){
  if(this.cache.has(key)){const spans=this.cache.get(key);this.cache.delete(key);this.cache.set(key,spans);return spans}
  let spans=null
  try{spans=bandSpans(spline,extent,width,height,steps)}catch(error){console.error('Band plan failed:',error)}
  this.cache.set(key,spans)
  while(this.cache.size>this.cacheSize)this.cache.delete(this.cache.keys().next().value)
  return spans
 }
}
