import {getTransform} from 'ol/proj.js'
import {getIntersection,getWidth,isEmpty,wrapAndSliceX} from 'ol/extent.js'
import {tileProvider} from './tile-providers.js?v=offline-maps-v1'

// The source tiles of one layer that overlap the current view, at every zoom
// from the layer's minimum to its maximum, and the estimated download size.
// Planning stops once the estimate exceeds `budgetBytes` (the download is
// then offered only after zooming in).
//
// The view is sampled into the layer's own projection, so reprojected views
// (e.g. Grieger) select the source tiles they actually draw from. A layer can
// set `offlineTiles` to {url(z,x,y), margin} when its tiles come from another
// service (steepness: AWS elevation tiles plus a one-tile border), and
// `offlineExtraUrls` for files it needs at startup (e.g. WMTS capabilities).
export const DOWNLOAD_BUDGET_BYTES=300*1024**2

/** `averageBytes`: measured tile size for this layer, if known. */
export function tilePlan(layer,map,{averageBytes,budgetBytes=DOWNLOAD_BUDGET_BYTES}={}){
 const source=layer.getSource?.(),grid=source?.getTileGrid?.(),projection=source?.getProjection?.()
 if(!grid||!projection)return null
 const custom=layer.get('offlineTiles'),urlFunction=source.getTileUrlFunction?.()
 const urlFor=custom?.url??((z,x,y)=>{const coord=source.getTileCoordForTileUrlFunction([z,x,y],projection);return coord?urlFunction?.(coord,1,projection):undefined})
 const probe=urlFor(grid.getMinZoom(),0,0)??urlFor(grid.getMinZoom(),0,-1)
 const provider=probe&&tileProvider(probe)
 if(!provider)return null
 const minZoom=grid.getMinZoom(),maxZoom=grid.getMaxZoom(),margin=custom?.margin??0,tileBytes=averageBytes||provider.averageBytes
 const parts=viewParts(map,projection,grid)
 const plan={provider,minZoom,maxZoom,parts,extraUrls:layer.get('offlineExtraUrls')??[],total:0,tileBytes,estimatedBytes:0,budgetBytes,tooLarge:false,urls:null}
 if(!parts.length){plan.urls=[...plan.extraUrls];plan.total=plan.urls.length;plan.estimatedBytes=plan.total*tileBytes;return plan}
 const urls=new Set(plan.extraUrls),limit=Math.floor(budgetBytes/tileBytes)
 const tooLarge=total=>{plan.tooLarge=true;plan.total=total;plan.estimatedBytes=total*tileBytes;return plan}
 if(margin){
  // Bordered tiles (steepness): every tile of the view's ranges plus margin.
  let estimate=0
  for(let z=minZoom;z<=maxZoom;z++)for(const part of parts){const r=grid.getTileRangeForExtentAndZ(part,z);estimate+=(r.maxX-r.minX+1+2*margin)*(r.maxY-r.minY+1+2*margin)}
  if(estimate>limit*1.5)return tooLarge(estimate)
  for(let z=minZoom;z<=maxZoom;z++)for(const part of parts){
   const r=grid.getTileRangeForExtentAndZ(part,z)
   for(let x=r.minX-margin;x<=r.maxX+margin;x++)for(let y=r.minY-margin;y<=r.maxY+margin;y++){const url=urlFor(z,x,y);if(url)urls.add(url)}
  }
 }else{
  // Quadtree descent: only children of tiles that exist (the source may skip
  // tiles, e.g. national layers outside their border), stopping past the limit.
  // A layer whose tiles end before its deepest zoom does not reach the view
  // (e.g. a country layer elsewhere, matched only by world-scale tiles).
  let parents=null
  for(let z=minZoom;z<=maxZoom;z++){
   const ranges=parts.map(part=>grid.getTileRangeForExtentAndZ(part,z)),found=new Map()
   const visit=(x,y)=>{const key=`${x}/${y}`;if(found.has(key)||!ranges.some(r=>r.containsXY(x,y)))return;const url=urlFor(z,x,y);if(url){urls.add(url);found.set(key,[x,y])}}
   if(!parents){for(const r of ranges)for(let x=r.minX;x<=r.maxX;x++)for(let y=r.minY;y<=r.maxY;y++)visit(x,y)}
   else for(const [px,py] of parents){const r=grid.getTileRangeForTileCoordAndZ([z-1,px,py],z);if(r)for(let x=r.minX;x<=r.maxX;x++)for(let y=r.minY;y<=r.maxY;y++)visit(x,y)}
   if(urls.size>limit)return tooLarge(urls.size)
   if(!found.size&&parents){plan.urls=[];plan.total=0;return plan}
   parents=[...found.values()]
  }
 }
 plan.urls=[...urls];plan.total=plan.urls.length;plan.estimatedBytes=plan.total*tileBytes;plan.tooLarge=plan.estimatedBytes>budgetBytes
 return plan
}

// The view's footprint in `projection`, as extents within the tile grid
// (split at the antimeridian for wrapping sources).
function viewParts(map,projection,grid,samples=24){
 const view=map.getView(),size=map.getSize()
 if(!size)return []
 const extent=view.calculateExtent(size),transform=getTransform(view.getProjection(),projection),xs=[],ys=[]
 for(let i=0;i<=samples;i++)for(let j=0;j<=samples;j++){
  let point
  try{point=transform([extent[0]+(extent[2]-extent[0])*i/samples,extent[1]+(extent[3]-extent[1])*j/samples])}catch{continue}
  if(point.every(Number.isFinite)){xs.push(point[0]);ys.push(point[1])}
 }
 if(!xs.length)return []
 let footprint=[Math.min(...xs),Math.min(...ys),Math.max(...xs),Math.max(...ys)]
 const world=projection.getExtent()
 if(projection.canWrapX()&&world){
  // A view across the antimeridian samples both ends of the world; the
  // shorter of the two spans is the real footprint.
  const width=getWidth(world),shifted=xs.map(x=>x<world[0]+width/2?x+width:x)
  if(Math.max(...shifted)-Math.min(...shifted)<footprint[2]-footprint[0])footprint=[Math.min(...shifted),footprint[1],Math.max(...shifted),footprint[3]]
  return wrapAndSliceX(footprint.slice(),projection,true).map(part=>getIntersection(part,grid.getExtent()??world)).filter(part=>!isEmpty(part))
 }
 const clipped=getIntersection(footprint,grid.getExtent()??world??footprint)
 return isEmpty(clipped)?[]:[clipped]
}
