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
const EXTEND=3,MARGIN=EXTEND+2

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
   this.composite();this.state=TileState.LOADED;this.changed()
   if(!tiles.some(tile=>tile.getState()===TileState.ERROR))this.releaseLayers()
   return
  }
  if(this.state===TileState.LOADED){this.composite();this.onRefresh?.()}
 }
 composite(){
  const width=this.width,height=this.height
  const canvas=this.canvas??document.createElement('canvas')
  if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
  const ctx=canvas.getContext('2d');ctx.clearRect(0,0,width,height)
  const loaded=this.layers.map(layer=>layer.tile?.getState()===TileState.LOADED?layer.tile.getImage():null)
  // Scratch canvases for masks, freed after compositing.
  const scratch=()=>{const c=document.createElement('canvas');c.width=width;c.height=height;return c}
  let mask=null,half=null,layerCanvas=null
  this.layers.forEach((layer,index)=>{
   const image=loaded[index];if(!image)return
   if(index===0){ctx.drawImage(image,0,0,width,height);return}
   mask??=scratch();layerCanvas??=scratch()
   if(!half){half=document.createElement('canvas');half.width=Math.max(1,Math.ceil(width/2));half.height=Math.max(1,Math.ceil(height/2))}
   const m=mask.getContext('2d');m.globalCompositeOperation='source-over';m.clearRect(0,0,width,height);m.fillStyle='#000'
   // This band and the higher ones, within EXTEND pixels of this band.
   m.beginPath();for(let k=index;k<this.layers.length;k++){const spans=this.layers[k].spans;for(let i=0;i<spans.length;i+=3)m.rect(spans[i],spans[i+1],spans[i+2],1)}m.fill()
   if(index<this.layers.length-1){m.globalCompositeOperation='destination-in';m.beginPath();const spans=layer.spans;for(let i=0;i<spans.length;i+=3)m.rect(spans[i]-EXTEND,spans[i+1]-EXTEND,spans[i+2]+2*EXTEND,1+2*EXTEND);m.fill()}
   // Soften: down to half size and back with smoothing.
   const h=half.getContext('2d');h.clearRect(0,0,half.width,half.height);h.imageSmoothingEnabled=true;h.drawImage(mask,0,0,half.width,half.height)
   m.globalCompositeOperation='copy';m.imageSmoothingEnabled=true;m.drawImage(half,0,0,width,height)
   const l=layerCanvas.getContext('2d');l.globalCompositeOperation='copy';l.drawImage(image,0,0,width,height)
   l.globalCompositeOperation='destination-in';l.drawImage(mask,0,0);l.globalCompositeOperation='source-over'
   ctx.drawImage(layerCanvas,0,0)
  })
  for(const c of [mask,half,layerCanvas])if(c){c.width=0;c.height=0}
  this.canvas=canvas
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
