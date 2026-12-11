import Tile from 'ol/Tile.js'
import TileState from 'ol/TileState.js'
import {tileDemand,layerDemand,demandViewId,IN_VIEW} from './tile-demand.js?v=layer-demand-v2'

// A reprojected target tile assembled in target space, band by band, from
// ordinary reprojected tiles (OpenLayers' ReprojTile; the reprojection guard
// only chooses their source zoom and culls their triangles).
//
// The tile's band plan (spans of target pixels per distortion band, from a
// target-coordinate distortion spline) says which source zoom each pixel needs.
// Each zoom present is one reprojection of this tile at that zoom (all from
// the same triangulation), culled to the triangles touching its pixels: it draws, fetches and stitches only its
// own region, so a narrow band two zooms up stays cheap. The layers are drawn
// through their masks once all are ready; they are then released unless one
// failed and may still refresh (it redraws the tile).
// A layer is as urgent as its own pixels' place in the view: the finest bands
// round a singular point can lie in the part of a tile beyond the view's
// edge. The tile is shown once the layers with pixels in the view are ready;
// the others follow behind all visible work and redraw it (and are dropped
// with the tile if it is released first). The coarser layer under them
// covers those pixels meanwhile.
// Band edges are anti-aliased: each layer above the base is drawn through a
// softened mask (FEATHER: about two canvas pixels), over a lower layer that
// reaches EXTEND pixels into the higher bands so there is something to blend
// with. Layers are reprojected with a margin covering that.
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
const MIN_LAYER_SHARE=Number(new URL(globalThis.location?.href??'http://localhost/').searchParams.get('minBandShare')??.01)

// Scratch canvases shared by every band tile (compositing is synchronous),
// resized to each layer box: whole-canvas draws, so the softening clamps at
// the box edges instead of bleeding in transparent pixels from beyond them.
let scratchMask=null,scratchHalf=null
function scratch(width,height){
 scratchMask??=document.createElement('canvas');scratchHalf??=document.createElement('canvas')
 const fit=(canvas,w,h)=>{if(canvas.width!==w||canvas.height!==h){canvas.width=w;canvas.height=h}}
 fit(scratchMask,width,height);fit(scratchHalf,Math.max(1,Math.ceil(width/2)),Math.max(1,Math.ceil(height/2)))
 return {mask:scratchMask,half:scratchHalf}
}

export class BandTile extends Tile{
 /**
  * @param {Array<number>} coord Requested tile coordinate.
  * @param {Object} options extent (of the wrapped coordinate), width, height
  *   (canvas pixels, also those of the plan), resolution (per canvas pixel),
  *   spans (packed x,y,w,band) or, while they are being planned,
  *   plan(signal,demand) (a promise of the spans, or of null: no valued
  *   pixel, the tile is reprojected as a whole), zoomOf(band), areas (the spline's areaAtMost table) and steps,
  *   reprojected(sourceZoom,box,keep) (box: canvas pixels, or none for the
  *   whole tile; keep(targetTriangle): the triangles to keep), onRefresh().
  */
 constructor(coord,options,tileOptions){
  super(coord,TileState.IDLE,{...tileOptions,transition:0})
  Object.assign(this,options);this.canvas=null;this.listeners=[];this.planning=null
  this.layers=this.spans?this.planLayers():[]
 }
 getImage(){return this.canvas}
 /** How soon this tile is needed (tile-demand.js); its layers' source tiles inherit it. */
 demand(){return tileDemand(this.extent)}
 // The finest band worth a layer (bands count up as the zoom falls): from the
 // bands below it the spline, over its whole domain, has too few pixels at this
 // resolution to show (no more than a layer's minimum share of a tile, a bound
 // the spline's own patches give). A property of the band and the zoom, not of
 // the tile, so neighbouring tiles agree on it (no notch at an edge); the finer
 // bands draw at its zoom. Without the spline's table: no limit.
 finestBand(){
  const {areas,steps}=this,spans=this.spans
  if(!areas||!(steps>0)||!spans.length)return -Infinity
  const limit=this.width*this.height*MIN_LAYER_SHARE*this.resolution*this.resolution,{lo,hi,area}=areas,n=area.length-1
  const bound=band=>{const v=(band+1)/steps;return v<lo?0:v>=hi?area[n]:area[Math.min(n,Math.ceil((v-lo)/(hi-lo)*n))]}
  let top=-Infinity,bottom=Infinity;for(let i=3;i<spans.length;i+=4){if(spans[i]>top)top=spans[i];if(spans[i]<bottom)bottom=spans[i]}
  let band=bottom;while(band<top&&!(bound(band)>=limit))band++
  return band
 }
 planLayers(){
  const byZoom=new Map(),spans=this.spans
  const floor=this.finestBand()
  for(let i=0;i<spans.length;i+=4){
   const zoom=this.zoomOf(Math.max(spans[i+3],floor));let layer=byZoom.get(zoom)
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
 load(){
  if(this.state!==TileState.IDLE)return
  if(!this.spans&&this.plan){
   // The plan first (the spline's worker): the tile is loading meanwhile, and
   // releasing it drops the request if it is still queued.
   this.state=TileState.LOADING;this.changed()
   const planning=this.planning=new AbortController()
   this.plan(planning.signal,()=>this.demand()).then(spans=>{
    if(planning.signal.aborted||this.state!==TileState.LOADING)return
    this.planning=null;this.spans=spans
    // No valued pixel: one reprojection of the whole tile at OpenLayers' choice of zoom.
    this.layers=spans?this.planLayers():[{zoom:null,whole:true,spans:[],rows:new Map(),pixels:0}]
    this.loadLayers()
   },error=>{
    if(planning.signal.aborted||this.state!==TileState.LOADING)return
    this.planning=null;console.error('Band tile not planned:',error);this.state=TileState.ERROR;this.changed()
   })
   return
  }
  if(!this.layers.length){this.state=TileState.EMPTY;this.changed();return}
  this.state=TileState.LOADING;this.changed()
  this.loadLayers()
 }
 loadLayers(){
  if(!this.layers.length){this.state=TileState.EMPTY;this.changed();return}
  // The base layer over the whole tile, the others over their own box.
  for(const layer of this.layers){
   layer.tile=this.reprojected(layer.zoom,layer.box&&layer.box.width>0&&layer.box.height>0?layer.box:null,layer.whole?null:this.keep(layer))
   const tile=layer.tile;if(!tile)continue
   tile.owner={demand:()=>this.layerDemand(layer)}
   const listener=()=>this.update();tile.addEventListener('change',listener);this.listeners.push([tile,listener])
   if(tile.getState()===TileState.IDLE)tile.load()
  }
  this.update()
 }
 update(){
  const layers=this.layers,tiles=layers.map(layer=>layer.tile).filter(Boolean)
  const settled=tile=>tile.getState()!==TileState.IDLE&&tile.getState()!==TileState.LOADING
  if(this.state===TileState.LOADING){
   if(layers.some((layer,i)=>layer.tile&&!settled(layer.tile)&&this.wanted(layer,i)))return
   if(!tiles.some(tile=>tile.getState()===TileState.LOADED)){
    if(!tiles.every(settled))return
    this.state=tiles.some(tile=>tile.getState()===TileState.ERROR)?TileState.ERROR:TileState.EMPTY;this.changed();return
   }
   // Layers are released once all are settled, unless one failed (it may
   // still refresh): then the base layer's canvas can become this tile's,
   // instead of a copy.
   const release=tiles.every(tile=>tile.getState()===TileState.LOADED||tile.getState()===TileState.EMPTY)
   this.composite(release);this.state=TileState.LOADED;this.changed()
   if(release)this.releaseLayers()
   return
  }
  if(this.state===TileState.LOADED){
   this.composite();this.onRefresh?.()
   if(tiles.length&&tiles.every(tile=>tile.getState()===TileState.LOADED||tile.getState()===TileState.EMPTY))this.releaseLayers()
  }
 }
 composite(adopt=false){
  const width=this.width,height=this.height,base=this.layers[0]?.tile
  if(adopt&&!this.canvas&&base?.takeImage&&base.getState()===TileState.LOADED){
   const image=base.getImage()
   // A single layer drawn by the WebGL warp (an ImageBitmap): it is the tile.
   if(image&&!image.getContext&&!image.gpu&&this.layers.length===1&&image.width===width&&image.height===height){this.canvas=base.takeImage();return}
   // (A ring canvas of the WebGPU warp is not adopted: it cannot be drawn on, and its slot is freed with the layers.)
   if(image?.getContext&&!image.gpu&&image.width===width&&image.height===height){
    // OpenLayers leaves its reprojection context scaled by the pixel ratio
    // and blending additively ('lighter'): reset before drawing on it.
    this.canvas=base.takeImage();const ctx=this.canvas.getContext('2d')
    ctx.setTransform(1,0,0,1,0,0);ctx.globalCompositeOperation='source-over';ctx.globalAlpha=1;ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='low'
    this.drawLayers(ctx,1);return
   }
  }
  // An adopted bitmap cannot be drawn on: a canvas replaces it.
  if(this.canvas&&!this.canvas.getContext){this.canvas.close?.();this.canvas=null}
  const canvas=this.canvas??document.createElement('canvas')
  if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
  const ctx=canvas.getContext('2d');ctx.clearRect(0,0,width,height)
  this.drawLayers(ctx,0)
  this.canvas=canvas
 }
 // Draws layers from `first` up: the base (index 0) in full, the others
 // through their softened masks.
 drawLayers(ctx,first){
  const width=this.width,height=this.height
  this.layers.forEach((layer,index)=>{
   if(index<first)return
   const image=layer.tile?.getState()===TileState.LOADED?layer.tile.getImage():null;if(!image)return
   if(index===0){ctx.drawImage(image,0,0,width,height);return}
   // Only this layer's surroundings (its box, see planLayers). A higher band
   // rarely covers much of the tile.
   const spans=layer.spans,{x:bx,y:by,width:bw,height:bh}=layer.box
   if(bw<=0||bh<=0)return
   const {mask,half}=scratch(bw,bh),m=mask.getContext('2d')
   m.setTransform(1,0,0,1,-bx,-by);m.globalCompositeOperation='source-over';m.clearRect(bx,by,bw,bh);m.fillStyle='#000'
   // This band and the higher ones, within EXTEND pixels of this band.
   m.beginPath();for(let k=index;k<this.layers.length;k++){const s=this.layers[k].spans;for(let i=0;i<s.length;i+=3)if(s[i+1]>=by&&s[i+1]<by+bh)m.rect(s[i],s[i+1],s[i+2],1)}m.fill()
   if(index<this.layers.length-1){m.globalCompositeOperation='destination-in';m.beginPath();for(let i=0;i<spans.length;i+=3)m.rect(spans[i]-EXTEND,spans[i+1]-EXTEND,spans[i+2]+2*EXTEND,1+2*EXTEND);m.fill()}
   m.setTransform(1,0,0,1,0,0)
   // Soften: down to half size and back with (bilinear) smoothing.
   const h=half.getContext('2d')
   h.globalCompositeOperation='copy';h.imageSmoothingEnabled=true;h.drawImage(mask,0,0,half.width,half.height)
   m.globalCompositeOperation='copy';m.imageSmoothingEnabled=true;m.drawImage(half,0,0,bw,bh)
   // The layer through the mask, in place: no separate layer canvas. Its
   // canvas is exactly the box.
   m.globalCompositeOperation='source-in';m.drawImage(image,0,0,bw,bh,0,0,bw,bh)
   ctx.drawImage(mask,bx,by)
  })
 }
 releaseLayers(){
  for(const [tile,listener] of this.listeners)tile.removeEventListener('change',listener)
  this.listeners=[]
  for(const layer of this.layers){layer.tile?.release();layer.tile=null}
 }
 release(){
  this.planning?.abort();this.planning=null
  this.releaseLayers()
  if(this.canvas?.getContext){this.canvas.width=0;this.canvas.height=0}else this.canvas?.close?.()
  this.canvas=null
  super.release()
 }
}
