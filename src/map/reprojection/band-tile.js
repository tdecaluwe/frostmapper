import Tile from 'ol/Tile.js'
import TileState from 'ol/TileState.js'

// A reprojected target tile assembled in target space, band by band, from
// ordinary reprojected tiles (OpenLayers' ReprojTile, untouched except for
// the source zoom it is given).
//
// The tile's band plan (spans of target pixels per distortion band, from a
// target-coordinate contour atlas) says which source zoom each pixel needs.
// The lowest zoom is reprojected for the whole tile. Each higher zoom uses
// child target tiles (finer target levels, so each child's source footprint
// stays small) covering only that band's pixels, drawn through its mask.
// The tile is drawn once every layer is ready; its children are then
// released, unless one failed and may still refresh (it redraws the tile).
const MAX_CHILDREN=16

export class BandTile extends Tile{
 /**
  * @param {Array<number>} coord Requested tile coordinate.
  * @param {Object} options extent (of coord), resolution, width, height (plan
  *   pixels), pixelRatio, spans (packed x,y,w,band), zoomOf(band), targetGrid,
  *   steps (target levels per source zoom), reprojected(z,x,y,sourceZoom,pixelRatio),
  *   onRefresh().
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
   if(!layer){layer={zoom,spans:[],minX:Infinity,minY:Infinity,maxX:-Infinity,maxY:-Infinity};byZoom.set(zoom,layer)}
   const x=spans[i],y=spans[i+1],w=spans[i+2];layer.spans.push(x,y,w)
   layer.minX=Math.min(layer.minX,x);layer.maxX=Math.max(layer.maxX,x+w);layer.minY=Math.min(layer.minY,y);layer.maxY=Math.max(layer.maxY,y+1)
  }
  return [...byZoom.values()].sort((a,b)=>a.zoom-b.zoom)
 }
 // Children of a layer: the lowest is this tile itself; higher ones are
 // target tiles of a finer level over the layer's pixel box.
 children(layer,base){
  const [z,x,y]=this.tileCoord,grid=this.targetGrid
  if(layer===base)return [{coord:[z,x,y],tile:this.reprojected(z,x,y,layer.zoom,this.pixelRatio)}]
  const [left,,,top]=this.extent,res=this.resolution,inset=res*1e-3
  const box=[left+layer.minX*res+inset,top-layer.maxY*res+inset,left+layer.maxX*res-inset,top-layer.minY*res-inset]
  // One source zoom per level of detail: a band one zoom above the base fits
  // the whole tile (as one reprojection at that zoom); each further zoom
  // halves the children, keeping each child's source footprint small.
  for(let level=Math.min(grid.getMaxZoom(),z+Math.max(0,layer.zoom-base.zoom-1)*this.steps);level>=z;level--){
   const range=grid.getTileRangeForExtentAndZ(box,level)
   if(level>z&&(range.maxX-range.minX+1)*(range.maxY-range.minY+1)>MAX_CHILDREN)continue
   // Same pixel density as this tile's canvas.
   const ratio=this.pixelRatio*grid.getResolution(level)/res,children=[]
   for(let cx=range.minX;cx<=range.maxX;cx++)for(let cy=range.minY;cy<=range.maxY;cy++){
    // Only children holding pixels of this band (a ring's box is most of the tile).
    const e=grid.getTileCoordExtent([level,cx,cy]),x0=(e[0]-left)/res,x1=(e[2]-left)/res,y0=(top-e[3])/res,y1=(top-e[1])/res
    if(!this.spansMeet(layer.spans,x0,y0,x1,y1))continue
    children.push({coord:[level,cx,cy],tile:this.reprojected(level,cx,cy,layer.zoom,ratio)})
   }
   return children
  }
  return []
 }
 spansMeet(spans,x0,y0,x1,y1){for(let i=0;i<spans.length;i+=3){const y=spans[i+1];if(y+1>y0&&y<y1&&spans[i]<x1&&spans[i]+spans[i+2]>x0)return true}return false}
 load(){
  if(this.state!==TileState.IDLE)return
  if(!this.layers.length){this.state=TileState.EMPTY;this.changed();return}
  this.state=TileState.LOADING;this.changed()
  const base=this.layers[0]
  for(const layer of this.layers){
   layer.children=this.children(layer,base)
   for(const {tile} of layer.children){
    if(!tile)continue
    const listener=()=>this.update();tile.addEventListener('change',listener);this.listeners.push([tile,listener])
    if(tile.getState()===TileState.IDLE)tile.load()
   }
  }
  this.update()
 }
 update(){
  const tiles=this.layers.flatMap(layer=>layer.children??[]).map(({tile})=>tile).filter(Boolean)
  if(this.state===TileState.LOADING){
   if(tiles.some(tile=>tile.getState()===TileState.IDLE||tile.getState()===TileState.LOADING))return
   const base=this.layers[0].children?.[0]?.tile
   if(!base||base.getState()!==TileState.LOADED){this.state=base?.getState()===TileState.EMPTY?TileState.EMPTY:TileState.ERROR;this.changed();return}
   this.composite();this.state=TileState.LOADED;this.changed()
   // Children are only needed again if one may still refresh (a failed source).
   if(!tiles.some(tile=>tile.getState()===TileState.ERROR))this.releaseChildren()
   return
  }
  // A child refreshed after loading (e.g. a retried source image).
  if(this.state===TileState.LOADED){this.composite();this.onRefresh?.()}
 }
 composite(){
  const ratio=this.pixelRatio,width=Math.round(this.width*ratio),height=Math.round(this.height*ratio)
  const canvas=this.canvas??document.createElement('canvas')
  if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height}
  const ctx=canvas.getContext('2d');ctx.clearRect(0,0,width,height)
  const [left,,,top]=this.extent,scale=ratio/this.resolution
  this.layers.forEach((layer,index)=>{
   ctx.save()
   if(index>0){ctx.beginPath();for(let i=0;i<layer.spans.length;i+=3)ctx.rect(layer.spans[i]*ratio,layer.spans[i+1]*ratio,layer.spans[i+2]*ratio,ratio);ctx.clip()}
   for(const {coord,tile} of layer.children??[]){
    if(!tile||tile.getState()!==TileState.LOADED)continue
    const image=tile.getImage();if(!image)continue
    const e=this.targetGrid.getTileCoordExtent(coord)
    ctx.drawImage(image,(e[0]-left)*scale,(top-e[3])*scale,(e[2]-e[0])*scale,(e[3]-e[1])*scale)
   }
   ctx.restore()
  })
  this.canvas=canvas
 }
 releaseChildren(){
  for(const [tile,listener] of this.listeners)tile.removeEventListener('change',listener)
  this.listeners=[]
  for(const layer of this.layers){for(const {tile} of layer.children??[])tile?.release();layer.children=[]}
 }
 release(){
  this.releaseChildren()
  if(this.canvas){this.canvas.width=0;this.canvas.height=0;this.canvas=null}
  super.release()
 }
}
