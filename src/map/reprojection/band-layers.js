import {layerDemand,demandViewId,IN_VIEW} from './tile-demand.js?v=layer-demand-v2'

// The layers of a band plan: which source zoom each pixel of a tile needs, as
// layers of pixels per zoom (the tile's plan: spans of target pixels per
// distortion band, from a target-coordinate distortion spline, and zoomOf(band)).
// Each zoom present is one pass of the tile's warp (warp-tile.js) at that
// zoom, culled to the triangles touching its pixels: it draws and fetches only
// its own region, so a narrow band two zooms up stays cheap.
// A layer is as urgent as its own pixels' place in the view: the finest bands
// round a singular point can lie in the part of a tile beyond the view's
// edge. The tile is shown once the layers with pixels in the view are ready;
// the others follow behind all visible work and redraw it. The coarser layer
// under them covers those pixels meanwhile.
// Band edges are anti-aliased: each layer above the base is drawn through a
// softened mask (FEATHER: about two canvas pixels), over a lower layer that
// reaches EXTEND pixels into the higher bands so there is something to blend
// with. Layers are planned with a margin covering that.
const EXTEND=3,FEATHER=2,MARGIN=EXTEND+2
const FOOTPRINT_ROWS=16
// The polygon `poly` clipped to the rectangle (Sutherland-Hodgman).
function clipToRect(poly,x0,y0,x1,y1){
 const sides=[p=>p[0]-x0,p=>x1-p[0],p=>p[1]-y0,p=>y1-p[1]]
 for(const side of sides){
  const out=[]
  for(let i=0;i<poly.length;i++){
   const p=poly[i],q=poly[(i+1)%poly.length],dp=side(p),dq=side(q)
   if(dp>=0)out.push(p)
   if((dp>=0)!==(dq>=0)){const t=dp/(dp-dq);out.push([p[0]+t*(q[0]-p[0]),p[1]+t*(q[1]-p[1])])}
  }
  poly=out;if(!poly.length)break
 }
 return poly
}
// A band covering less than this share of the tile's pixels is drawn at the
// next coarser layer's zoom instead of as a layer of its own. Next to a
// projection's singular point the zoom a band calls for grows without bound
// while its area shrinks fourfold per zoom: a tile there can hold nine zooms,
// the finest few over a few dozen pixels, each a whole reprojection.
// ?minBandShare=<share> overrides it (0: every band its own layer, to compare).
export const MIN_LAYER_SHARE=Number(new URL(globalThis.location?.href??'http://localhost/').searchParams.get('minBandShare')??.01)


export class BandLayers{
 /** extent, resolution (per canvas pixel), width, height (canvas pixels, also those of the plan), spans (packed x,y,w,band), zoomOf(band). */
 constructor(options){Object.assign(this,options);this.layers=this.planLayers()}
 planLayers(){
  const byZoom=new Map(),spans=this.spans
  for(let i=0;i<spans.length;i+=4){
   const zoom=this.zoomOf(spans[i+3]);let layer=byZoom.get(zoom)
   if(!layer){layer={zoom,spans:[],rows:new Map(),pixels:0};byZoom.set(zoom,layer)}
   const x=spans[i],y=spans[i+1],w=spans[i+2];layer.spans.push(x,y,w);layer.pixels+=w
   let row=layer.rows.get(y);if(!row){row=[];layer.rows.set(y,row)}row.push(x,x+w)
  }
  const layers=[...byZoom.values()].sort((a,b)=>a.zoom-b.zoom)
  // Tiny bands join the next coarser layer (the coarsest joins the next finer).
  const merge=(from,into)=>{
   into.spans.push(...from.spans);into.pixels+=from.pixels
   for(const [y,row] of from.rows){const target=into.rows.get(y);if(target)target.push(...row);else into.rows.set(y,row)}
  }
  // A band reaching the tile's border goes on into the neighbouring tile,
  // where it may be large and get its own layer: merged here, it would end at
  // the tile edge in a step (a notch of the coarser zoom). Only bands inside
  // the tile (the rings round a singular point) are merged.
  const minimum=this.width*this.height*MIN_LAYER_SHARE,width=this.width,height=this.height
  const inside=layer=>{const s=layer.spans;for(let i=0;i<s.length;i+=3)if(s[i]===0||s[i]+s[i+2]>=width||s[i+1]===0||s[i+1]===height-1)return false;return true}
  const tiny=layer=>layer.pixels<minimum&&inside(layer)
  for(let i=layers.length-1;i>0;i--)if(tiny(layers[i])){merge(layers[i],layers[i-1]);layers.splice(i,1)}
  if(layers.length>1&&tiny(layers[0])){merge(layers[0],layers[1]);layers.shift()}
  // Layers above the base are drawn through a mask over their own surroundings
  // only (spans dilated by EXTEND, padded for the softening): they are also
  // reprojected over just that box.
  for(const layer of layers.slice(1)){
   const s=layer.spans;let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity
   for(let i=0;i<s.length;i+=3){x0=Math.min(x0,s[i]);x1=Math.max(x1,s[i]+s[i+2]);y0=Math.min(y0,s[i+1]);y1=Math.max(y1,s[i+1]+1)}
   const pad=EXTEND+FEATHER,x=Math.max(0,x0-pad),y=Math.max(0,y0-pad)
   layer.box={x,y,width:Math.min(this.width,x1+pad)-x,height:Math.min(this.height,y1+pad)-y}
  }
  return layers
 }
 /** How soon a layer is needed: by its own pixels in the view (tile-demand.js; the base layer draws the whole tile). */
 layerDemand(layer){
  const id=demandViewId();if(layer.demandOf?.id===id)return layer.demandOf.value
  const value=layerDemand(this.extent,this.resolution,layer===this.layers[0]?null:layer.spans)
  layer.demandOf={id,value};return value
 }
 // Whether the tile waits for the layer: the base, and those with pixels in the view.
 wanted(layer,index){return index===0||this.layerDemand(layer)<IN_VIEW}
 // Whether a target triangle touches the layer's pixels (box test, with a
 // margin so the warp covers the mask edge).
 keep(layer){
  const [left,,,top]=this.extent,res=this.resolution
  const test=target=>{
   const xs=target.map(p=>(p[0]-left)/res),ys=target.map(p=>(top-p[1])/res)
   const x0=Math.min(...xs)-MARGIN,x1=Math.max(...xs)+MARGIN,y0=Math.max(0,Math.floor(Math.min(...ys)-MARGIN)),y1=Math.min(this.height-1,Math.ceil(Math.max(...ys)+MARGIN))
   for(let y=y0;y<=y1;y++){const row=layer.rows.get(y);if(row)for(let i=0;i<row.length;i+=2)if(row[i]<x1&&row[i+1]>x0)return true}
   return false
  }
  test.footprint=triangle=>this.footprint(layer,triangle)
  return test
 }
 // Where in the source a kept triangle's part of the layer lies: boxes (source
 // coordinates) of the triangle clipped to the layer's pixel rows (grown by the
 // margin, as keep()), one per FOOTPRINT_ROWS rows. Source tiles under none of
 // them are not needed: a triangle with a vertex at a singular point touches
 // every tile meeting there, though its pixels in this layer lie in a few.
 footprint(layer,{source,target}){
  const [left,,,top]=this.extent,res=this.resolution
  const tri=target.map(p=>[(p[0]-left)/res,(top-p[1])/res]),[[ax,ay],[bx,by],[cx,cy]]=tri
  const det=(bx-ax)*(cy-ay)-(cx-ax)*(by-ay)
  if(!det)return [[Math.min(...source.map(p=>p[0])),Math.min(...source.map(p=>p[1])),Math.max(...source.map(p=>p[0])),Math.max(...source.map(p=>p[1]))]]
  const [[sx,sy],[ux,uy],[vx,vy]]=source
  const y0=Math.max(0,Math.floor(Math.min(ay,by,cy)-MARGIN)),y1=Math.min(this.height-1,Math.ceil(Math.max(ay,by,cy)+MARGIN))
  const boxes=[]
  for(let from=y0;from<=y1;from+=FOOTPRINT_ROWS){
   let box=null
   for(let y=from;y<=y1&&y<from+FOOTPRINT_ROWS;y++){
    const row=layer.rows.get(y);if(!row)continue
    for(let i=0;i<row.length;i+=2)for(const [x,z] of clipToRect(tri,row[i]-MARGIN,y-MARGIN,row[i+1]+MARGIN,y+1+MARGIN)){
     const u=((x-ax)*(cy-ay)-(cx-ax)*(z-ay))/det,v=((bx-ax)*(z-ay)-(x-ax)*(by-ay))/det
     const X=sx+u*(ux-sx)+v*(vx-sx),Y=sy+u*(uy-sy)+v*(vy-sy)
     if(!box)box=[X,Y,X,Y];else{if(X<box[0])box[0]=X;if(Y<box[1])box[1]=Y;if(X>box[2])box[2]=X;if(Y>box[3])box[3]=Y}
    }
   }
   if(box)boxes.push(box)
  }
  return boxes
 }

 /** The warp's mask of layer `index` (warp-mask.js): the layer and the higher ones, within EXTEND of the layer's own pixels (none above the top layer). */
 mask(index){
  const layer=this.layers[index],last=index===this.layers.length-1,lists=this.layers.slice(index).map(l=>l.spans)
  const cover=new Int32Array(lists.reduce((n,l)=>n+l.length,0));let at=0
  for(const list of lists){cover.set(list,at);at+=list.length}
  return {box:layer.box,cover,own:last?null:Int32Array.from(layer.spans),extend:EXTEND}
 }
}
