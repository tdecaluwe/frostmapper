import {getTransform} from 'ol/proj.js'
import {getIntersection,getWidth,isEmpty,wrapAndSliceX} from 'ol/extent.js'
import {tileProvider} from './tile-providers.js?v=offline-maps-v1'

// The source tiles of one layer that overlap the current view, at every zoom
// from the layer's minimum to its maximum, and the estimated download size.
//
// The view is sampled into the layer's own projection, so reprojected views
// (e.g. Grieger) select the source tiles they actually draw from. A layer can
// set `offlineTiles` to {url(z,x,y), margin} when its tiles come from another
// service (steepness: AWS elevation tiles plus a one-tile border), and
// `offlineExtraUrls` for files it needs at startup (e.g. WMTS capabilities).
//
// Tiles are visited zoom by zoom, quadtree-style: only children of tiles that
// exist (national layers have none outside their border). Plans up to
// `exactLimit` tiles list every tile; larger plans are estimated (the visit
// stops there and extrapolates) and produce their tiles lazily when downloaded.
export const EXACT_LIMIT=50000

/** `averageBytes`: measured tile size for this layer, if known. */
export function tilePlan(layer,map,{averageBytes,exactLimit=EXACT_LIMIT}={}){
 const source=layer.getSource?.(),grid=source?.getTileGrid?.(),projection=source?.getProjection?.()
 if(!grid||!projection)return null
 const custom=layer.get('offlineTiles'),urlFunction=source.getTileUrlFunction?.()
 const urlFor=custom?.url??((z,x,y)=>{const coord=source.getTileCoordForTileUrlFunction([z,x,y],projection);return coord?urlFunction?.(coord,1,projection):undefined})
 const probe=urlFor(grid.getMinZoom(),0,0)??urlFor(grid.getMinZoom(),0,-1)
 const provider=probe&&tileProvider(probe)
 if(!provider)return null
 const minZoom=grid.getMinZoom(),maxZoom=grid.getMaxZoom(),margin=custom?.margin??0,tileBytes=averageBytes||provider.averageBytes
 const parts=viewParts(map,projection,grid),extraUrls=layer.get('offlineExtraUrls')??[]
 const ranges=z=>parts.map(part=>{const r=grid.getTileRangeForExtentAndZ(part,z);return {minX:r.minX-margin,maxX:r.maxX+margin,minY:r.minY-margin,maxY:r.maxY+margin}})
 const plan={provider,minZoom,maxZoom,tileBytes,exact:true,total:0,estimatedBytes:0,tiles:null,
  /** Whether stored tile z/x/y belongs to this view (for availability). */
  contains:(z,x,y)=>z>=minZoom&&z<=maxZoom&&ranges(z).some(r=>x>=r.minX&&x<=r.maxX&&y>=r.minY&&y<=r.maxY),
  /** All tiles as {url,coord}, generated lazily for estimated plans. */
  *entries(){if(plan.tiles){yield*plan.tiles;return}yield*extraUrls.map(url=>({url,coord:null}));yield*walk(Infinity)}
 }
 if(!parts.length){plan.tiles=extraUrls.map(url=>({url,coord:null}));plan.total=plan.tiles.length;plan.estimatedBytes=plan.total*tileBytes;return plan}
 // Visit zoom levels; children only of found tiles (no margin), or every
 // tile of the bordered ranges (margin layers, whose border tiles have no
 // parents in the view). `stats` records the last level for extrapolation.
 const stats={found:0,candidates:0,complete:0,z:minZoom-1,stopped:false}
 function*walk(limit){
  let parents=null,count=0
  for(let z=minZoom;z<=maxZoom;z++){
   const levelRanges=ranges(z),seen=new Set(),found=[]
   let candidates=0
   const visit=function*(x,y){
    const key=`${x}/${y}`;if(seen.has(key))return;seen.add(key)
    if(!levelRanges.some(r=>x>=r.minX&&x<=r.maxX&&y>=r.minY&&y<=r.maxY))return
    candidates++
    const url=urlFor(z,x,y);if(!url)return
    found.push([x,y]);count++;yield {url,coord:[z,x,y]}
   }
   if(!parents||margin){for(const r of levelRanges)for(let x=r.minX;x<=r.maxX;x++)for(let y=r.minY;y<=r.maxY;y++){yield*visit(x,y);if(count>limit){stats.stopped=true;return}}}
   else for(const [px,py] of parents){const r=grid.getTileRangeForTileCoordAndZ([z-1,px,py],z);if(r)for(let x=r.minX;x<=r.maxX;x++)for(let y=r.minY;y<=r.maxY;y++){yield*visit(x,y);if(count>limit){stats.stopped=true;return}}}
   Object.assign(stats,{found:found.length,candidates,complete:count,z})
   // A layer whose tiles end before its deepest zoom inside the view does not
   // reach the view (e.g. a country layer elsewhere, matched only by
   // world-scale tiles): it has nothing to offer here.
   if(!found.length&&parents&&!margin){stats.ended=true;return}
   parents=found
  }
 }
 const tiles=[...extraUrls.map(url=>({url,coord:null}))]
 for(const entry of walk(exactLimit))tiles.push(entry)
 if(stats.ended){plan.tiles=[];plan.total=0;return plan}
 if(!stats.stopped){plan.tiles=tiles;plan.total=tiles.length;plan.estimatedBytes=plan.total*tileBytes;return plan}
 // Estimate: tiles of the completed levels, then each deeper level as four
 // times the last complete level (children per tile), or for bordered layers
 // the full ranges, scaled by the share of candidates that existed.
 const share=stats.candidates?stats.found/stats.candidates:1
 let estimate=extraUrls.length+stats.complete,level=stats.found
 for(let z=stats.z+1;z<=maxZoom;z++){
  // Never more than the tiles the view spans at that zoom (a view smaller
  // than a tile keeps one tile per level until it spans several).
  const spanned=ranges(z).reduce((n,r)=>n+(r.maxX-r.minX+1)*(r.maxY-r.minY+1),0)*share
  level=margin||!level?spanned:Math.min(level*4,spanned)
  estimate+=level
 }
 plan.exact=false;plan.total=Math.round(estimate);plan.estimatedBytes=plan.total*tileBytes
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
