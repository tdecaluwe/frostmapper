import Tile from 'ol/Tile.js'
import TileState from 'ol/TileState.js'

// A reprojected target tile assembled in target space, band by band, from
// ordinary reprojected tiles (OpenLayers' ReprojTile; the reprojection guard
// only chooses their source zoom and culls their triangles).
//
// The tile's band plan (spans of target pixels per distortion band, from a
// target-coordinate contour atlas) says which source zoom each pixel needs.
// Each zoom present is one reprojection of this tile at that zoom, culled to
// the triangles touching its pixels: it draws, fetches and stitches only its
// own region, so a narrow band two zooms up stays cheap. The layers are drawn
// through their masks once all are ready; they are then released unless one
// failed and may still refresh (it redraws the tile).
// Band edges are anti-aliased: each layer above the base is drawn through a
// softened mask (FEATHER: about two canvas pixels), over a lower layer that
// reaches EXTEND pixels into the higher bands so there is something to blend
// with. Layers are reprojected with a margin covering that.
const EXTEND=3,FEATHER=2,MARGIN=EXTEND+2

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
  *   spans (packed x,y,w,band),
  *   zoomOf(band), reprojected(sourceZoom,keepTriangle), onRefresh().
  */
 constructor(coord,options,tileOptions){
  super(coord,TileState.IDLE,{...tileOptions,transition:0})
  Object.assign(this,options);this.canvas=null;this.listeners=[];this.layers=this.planLayers()
 }
 getImage(){return this.canvas}
 planLayers(){
  const byZoom=new Map(),spans=this.spans
  for(let i=0;i<spans.length;i+=4){
   const zoom=this.zoomOf(spans[i+3]);let layer=byZoom.get(zoom)
   if(!layer){layer={zoom,spans:[],rows:new Map()};byZoom.set(zoom,layer)}
   const x=spans[i],y=spans[i+1],w=spans[i+2];layer.spans.push(x,y,w)
   let row=layer.rows.get(y);if(!row){row=[];layer.rows.set(y,row)}row.push(x,x+w)
  }
  return [...byZoom.values()].sort((a,b)=>a.zoom-b.zoom)
 }
 // Whether a target triangle touches the layer's pixels (box test, with a
 // margin so the warp covers the mask edge).
 keep(layer){
  const [left,,,top]=this.extent,res=this.resolution
  return target=>{
   const xs=target.map(p=>(p[0]-left)/res),ys=target.map(p=>(top-p[1])/res)
   const x0=Math.min(...xs)-MARGIN,x1=Math.max(...xs)+MARGIN,y0=Math.max(0,Math.floor(Math.min(...ys)-MARGIN)),y1=Math.min(this.height-1,Math.ceil(Math.max(...ys)+MARGIN))
   for(let y=y0;y<=y1;y++){const row=layer.rows.get(y);if(row)for(let i=0;i<row.length;i+=2)if(row[i]<x1&&row[i+1]>x0)return true}
   return false
  }
 }
 load(){
  if(this.state!==TileState.IDLE)return
  if(!this.layers.length){this.state=TileState.EMPTY;this.changed();return}
  this.state=TileState.LOADING;this.changed()
  for(const layer of this.layers){
   layer.tile=this.reprojected(layer.zoom,this.keep(layer))
   const tile=layer.tile;if(!tile)continue
   const listener=()=>this.update();tile.addEventListener('change',listener);this.listeners.push([tile,listener])
   if(tile.getState()===TileState.IDLE)tile.load()
  }
  this.update()
 }
 update(){
  const tiles=this.layers.map(layer=>layer.tile).filter(Boolean)
  if(this.state===TileState.LOADING){
   if(tiles.some(tile=>tile.getState()===TileState.IDLE||tile.getState()===TileState.LOADING))return
   if(!tiles.some(tile=>tile.getState()===TileState.LOADED)){this.state=tiles.some(tile=>tile.getState()===TileState.ERROR)?TileState.ERROR:TileState.EMPTY;this.changed();return}
   // Layers are released unless one failed (it may still refresh): then
   // the base layer's canvas can become this tile's, instead of a copy.
   const release=!tiles.some(tile=>tile.getState()===TileState.ERROR)
   this.composite(release);this.state=TileState.LOADED;this.changed()
   if(release)this.releaseLayers()
   return
  }
  if(this.state===TileState.LOADED){this.composite();this.onRefresh?.()}
 }
 composite(adopt=false){
  const width=this.width,height=this.height,base=this.layers[0]?.tile
  if(adopt&&!this.canvas&&base?.takeImage&&base.getState()===TileState.LOADED){
   const image=base.getImage()
   if(image?.width===width&&image.height===height){
    // OpenLayers leaves its reprojection context scaled by the pixel ratio
    // and blending additively ('lighter'): reset before drawing on it.
    this.canvas=base.takeImage();const ctx=this.canvas.getContext('2d')
    ctx.setTransform(1,0,0,1,0,0);ctx.globalCompositeOperation='source-over';ctx.globalAlpha=1;ctx.imageSmoothingEnabled=true;ctx.imageSmoothingQuality='low'
    this.drawLayers(ctx,1);return
   }
  }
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
   // Only this layer's surroundings: its spans dilated by EXTEND, padded for
   // the softening. A higher band rarely covers much of the tile.
   const spans=layer.spans;let x0=Infinity,y0=Infinity,x1=-Infinity,y1=-Infinity
   for(let i=0;i<spans.length;i+=3){x0=Math.min(x0,spans[i]);x1=Math.max(x1,spans[i]+spans[i+2]);y0=Math.min(y0,spans[i+1]);y1=Math.max(y1,spans[i+1]+1)}
   const pad=EXTEND+FEATHER,bx=Math.max(0,x0-pad),by=Math.max(0,y0-pad),bw=Math.min(width,x1+pad)-bx,bh=Math.min(height,y1+pad)-by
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
   // The layer through the mask, in place: no separate layer canvas.
   const sx=image.width/width,sy=image.height/height
   m.globalCompositeOperation='source-in';m.drawImage(image,bx*sx,by*sy,bw*sx,bh*sy,0,0,bw,bh)
   ctx.drawImage(mask,bx,by)
  })
 }
 releaseLayers(){
  for(const [tile,listener] of this.listeners)tile.removeEventListener('change',listener)
  this.listeners=[]
  for(const layer of this.layers){layer.tile?.release();layer.tile=null}
 }
 release(){
  this.releaseLayers()
  if(this.canvas){this.canvas.width=0;this.canvas.height=0;this.canvas=null}
  super.release()
 }
}
