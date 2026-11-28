import {multiply} from 'ol/transform.js'

/** Full-resolution projected paths, independent of the current viewport.
 * Keep world-copy paths until their visible range changes. A local origin
 * avoids putting large absolute map coordinates into the canvas path. */
export class BorderClip{
 constructor(geometries,extent,worldWidth=0){
  this.worldWidth=worldWidth;this.extent=extent
  this.origin=extent?[(extent[0]+extent[2])/2,(extent[1]+extent[3])/2]:[0,0]
  this.path=new Path2D();this.first=this.last=null;this.visiblePath=null
  for(const geometry of geometries){
   const polygons=geometry.getType()==='Polygon'?[geometry.getCoordinates()]:geometry.getCoordinates()
   for(const polygon of polygons)for(const ring of polygon){
    ring.forEach(([x,y],i)=>{if(i===0)this.path.moveTo(x-this.origin[0],y-this.origin[1]);else this.path.lineTo(x-this.origin[0],y-this.origin[1])})
    this.path.closePath()
   }
  }
 }
 pathForExtent(frameExtent){
  const first=this.worldWidth&&this.extent?Math.ceil((frameExtent[0]-this.extent[2])/this.worldWidth):0
  const last=this.worldWidth&&this.extent?Math.floor((frameExtent[2]-this.extent[0])/this.worldWidth):0
  this.copyOffset=first*this.worldWidth
  if(first===last)return this.path
  if(first!==this.first||last!==this.last){
   const path=new Path2D()
   for(let world=first;world<=last;world++)path.addPath(this.path,new DOMMatrix([1,0,0,1,(world-first)*this.worldWidth,0]))
   this.visiblePath=path;this.first=first;this.last=last
  }
  return this.visiblePath
 }
 apply(event){
  const ctx=event.context,path=this.pathForExtent(event.frameState.extent)
  const transform=multiply(event.inversePixelTransform.slice(),event.frameState.coordinateToPixelTransform)
  // Preserve OL's drawing transform while leaving the clip active until the
  // layer's postrender restore. Holes and world copies use one even-odd fill.
  const x=this.origin[0]+this.copyOffset,y=this.origin[1]
  transform[4]+=transform[0]*x+transform[2]*y
  transform[5]+=transform[1]*x+transform[3]*y
  const drawingTransform=ctx.getTransform()
  ctx.save()
  ctx.transform(...transform);ctx.clip(path,'evenodd')
  ctx.setTransform(drawingTransform)
 }
}
